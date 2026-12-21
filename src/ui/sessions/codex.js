import { existsSync, statSync } from "node:fs";
import path from "node:path";

import { sanitizeSensitiveText } from "../../agents/store.js";
import { stripWindowsVerbatimPrefix } from "../../core/config.js";
import { parseCodexRateLimits } from "../engine-quota.js";
import {
  isCodexInternalDir,
  isCodexSubagentSource,
  listAllCodexRolloutFiles,
  loadCodexThreadHistoryItems,
  readCodexArchivedSessionIds,
  readCodexSqliteThreads,
  readCodexNativeTitles,
  cleanCodexTitle,
  codexHome,
} from "../session-index.js";
import { isFallbackSessionTitle } from "../ui-db.js";
import {
  enrichToolStepWithOutput,
  extractAskQuestionsPayload,
  extractCollabHintsFromCall,
  parseInboundCollabHeader,
} from "../tool-normalizer.js";
import {
  ACTIVE_MTIME_WINDOW_MS,
  DAY_MS,
  DEFAULT_DETAIL_PAGE_LIMIT,
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  extractAttachmentsFromContentBlocks,
  extractAttachmentsFromTextMetadata,
  extractContentText,
  foldTimelineItems,
  loadJsonlSessionOptimized,
  mergeNormalizedAttachments,
  normalizeToolStep,
  readByteSlice,
  streamJsonLines,
  stripInjectedXml,
  summarizeTitle,
  withSummaryCache,
} from "./io-cache.js";

function unwrapCodexToolOutput(rawOut) {
  if (typeof rawOut === "string") return rawOut;
  if (rawOut == null) return "";
  return extractContentText(rawOut) || JSON.stringify(rawOut);
}

function isCodexAskToolName(rawName) {
  const low = String(rawName || "").trim().toLowerCase();
  return (
    low === "request_user_input" ||
    low === "request_user_input_async" ||
    low === "ask_user" ||
    low === "ask_user_question" ||
    low === "ask_question" ||
    low === "askuserquestion"
  );
}

function createCodexState({ filePath, sessionId, cwd = "", needFull = false, collabCtx = null, headMeta = null, existingMeta = null } = {}) {
  return {
    filePath,
    sessionId: headMeta?.sessionId || sessionId,
    cwd: stripWindowsVerbatimPrefix(headMeta?.cwd || cwd || existingMeta?.cwd || ""),
    needFull,
    collabCtx,
    existingMeta,
    title: cleanCodexTitle(headMeta?.title),
    inboundCollabHint: headMeta?.inboundCollabHint || null,
    lastMeaningfulType: "",
    preview: "",
    model: "",
    contextTokens: 0,
    contextWindow: 0,
    quotaPct: null,
    quotaLabel: "",
    rateLimits: undefined,
    rawItems: [],
    callMap: new Map(),
    pendingCallIds: new Set(),
    pendingAskCall: null,
    outboundCollabHints: [],
    seenOutRefs: new Set(),
    hasActivity: false,
  };
}

function processCodexLine(line, state) {
  if (!line) return;
  let obj;
  try { obj = JSON.parse(line); } catch { return; }
  const time = obj.timestamp || "";
  if (obj.type === "session_meta" && obj.payload) {
    if (!state.sessionId && obj.payload.id) state.sessionId = String(obj.payload.id);
    if (!state.cwd && obj.payload.cwd) state.cwd = stripWindowsVerbatimPrefix(String(obj.payload.cwd));
  } else if (obj.type === "event_msg" && obj.payload?.type === "user_message" && obj.payload?.message) {
    if (String(obj.payload.message || "").trim()) state.hasActivity = true;
    if (!state.inboundCollabHint) state.inboundCollabHint = parseInboundCollabHeader(obj.payload.message);
    const cand = cleanCodexTitle(obj.payload.message);
    if (cand && !state.title) state.title = cand;
  } else if (obj.type === "turn_context" && obj.payload) {
    const m = obj.payload.model || obj.payload.collaboration_mode?.settings?.model;
    if (m) state.model = String(m);
  } else if (obj.type === "event_msg" && obj.payload?.type === "token_count") {
    const info = obj.payload.info;
    const lastU = info?.last_token_usage || info?.total_token_usage;
    if (lastU && Number.isFinite(Number(lastU.total_tokens))) {
      state.contextTokens = Number(lastU.total_tokens);
    } else if (lastU && Number.isFinite(Number(lastU.input_tokens))) {
      state.contextTokens = Number(lastU.input_tokens) + Number(lastU.cached_input_tokens || 0);
    }
    if (state.contextTokens > 0) state.hasActivity = true;
    if (Number.isFinite(Number(info?.model_context_window)) && Number(info.model_context_window) > 0) {
      state.contextWindow = Number(info.model_context_window);
    }
    const parsedRl = parseCodexRateLimits(obj.payload.rate_limits);
    if (parsedRl) {
      state.quotaPct = parsedRl.quotaPct;
      state.quotaLabel = parsedRl.quotaLabel;
      state.rateLimits = parsedRl.rateLimits;
    }
  } else if (obj.type === "event_msg" && (obj.payload?.type === "task_started" || obj.payload?.type === "turn_started")) {
    state.hasActivity = true;
    state.lastMeaningfulType = "task_started";
    state.pendingCallIds.clear();
    state.pendingAskCall = null;
  } else if (obj.type === "event_msg" && (obj.payload?.type === "task_complete" || obj.payload?.type === "turn_completed")) {
    state.hasActivity = true;
    state.lastMeaningfulType = "task_complete";
    state.pendingCallIds.clear();
    state.pendingAskCall = null;
    if (obj.payload.last_agent_message) {
      state.preview = stripInjectedXml(obj.payload.last_agent_message).replace(/\s+/g, " ").slice(0, 140);
    }
  } else if (
    obj.type === "event_msg" &&
    (obj.payload?.type === "turn_aborted" || obj.payload?.type === "turn_cancelled" || obj.payload?.type === "turn_canceled")
  ) {
    state.hasActivity = true;
    state.lastMeaningfulType = "turn_aborted";
    state.pendingCallIds.clear();
    state.pendingAskCall = null;
  } else if (obj.type === "response_item" && obj.payload) {
    const p = obj.payload;
    if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
      const txt = extractContentText(p.content);
      const clean = stripInjectedXml(txt);
      const userAttachments =
        p.role === "user"
          ? mergeNormalizedAttachments(
              extractAttachmentsFromContentBlocks(p.content),
              extractAttachmentsFromContentBlocks(p.images || p.local_images),
              extractAttachmentsFromTextMetadata(txt)
            )
          : [];
      if (clean || userAttachments.length > 0) {
        state.hasActivity = true;
        if (p.role === "user") {
          state.lastMeaningfulType = "user_message";
          state.pendingCallIds.clear();
          state.pendingAskCall = null;
        } else {
          state.lastMeaningfulType = p.phase === "commentary" ? "assistant_commentary" : "assistant_message";
          if (state.pendingAskCall?.isAsync && p.phase === "final_answer") {
            state.pendingAskCall = null;
          }
        }
        state.preview = (clean || userAttachments.map((a) => a.name).join(", ")).replace(/\s+/g, " ").slice(0, 140);
        if (p.role === "user" && !state.inboundCollabHint) state.inboundCollabHint = parseInboundCollabHeader(clean);
        if (!state.title && p.role === "user") {
          state.title = summarizeTitle(clean, userAttachments.length > 0 ? userAttachments.map((a) => a.name).join(", ") : "");
        }
        if (state.needFull) {
          state.rawItems.push({
            kind: p.role,
            text: clean,
            ...(userAttachments.length > 0 ? { attachments: userAttachments } : {}),
            isStageReply: p.phase === "commentary",
            time,
          });
        }
      }
    } else if (p.type === "reasoning") {
      state.hasActivity = true;
      state.lastMeaningfulType = "reasoning";
      if (state.pendingAskCall?.isAsync) {
        state.pendingAskCall = null;
      }
      if (state.needFull && Array.isArray(p.summary)) {
        const sTxt = p.summary
          .map((s) => (typeof s?.text === "string" ? s.text : ""))
          .filter(Boolean)
          .join("\n");
        if (sTxt) state.rawItems.push({ kind: "thinking", text: sTxt, time });
      }
    } else if (
      p.type === "custom_tool_call" ||
      p.type === "function_call" ||
      p.type === "local_shell_call" ||
      p.type === "web_search_call" ||
      p.type === "mcp_call" ||
      p.type === "mcp_tool_call" ||
      p.type === "tool_call" ||
      p.type === "tool_use" ||
      p.type === "computer_call" ||
      p.type === "code_interpreter_call" ||
      p.type === "file_search_call" ||
      p.type === "image_generation_call" ||
      (typeof p.type === "string" &&
        !p.type.endsWith("_output") &&
        !p.type.endsWith("_result") &&
        /(?:_call|_tool_use|tool_call|function_call)$/i.test(p.type))
    ) {
      state.hasActivity = true;
      state.lastMeaningfulType = "tool_call";
      const toolName =
        p.name ||
        p.tool_name ||
        p.tool ||
        p.function?.name ||
        (p.type === "local_shell_call"
          ? "local_shell_call"
          : p.type === "web_search_call"
          ? "web_search"
          : p.type || "tool");
      const argsVal =
        p.arguments ??
        p.args ??
        p.input ??
        p.parameters ??
        p.function?.arguments ??
        (p.action?.command ? { command: p.action.command, workdir: p.action.working_directory } : p.action || "");
      const callId = String(p.call_id || p.tool_use_id || p.id || "").trim();
      if (callId && p.output === undefined && p.result === undefined) {
        state.pendingCallIds.add(callId);
      }
      if (isCodexAskToolName(toolName)) {
        const lowAsk = String(toolName).trim().toLowerCase();
        state.pendingAskCall = {
          id: callId,
          name: String(toolName),
          args: argsVal,
          isAsync: lowAsk === "request_user_input_async",
          time,
        };
      } else if (state.pendingAskCall?.isAsync) {
        state.pendingAskCall = null;
      }
      if (state.outboundCollabHints.length < 12) {
        for (const cHint of extractCollabHintsFromCall(toolName, argsVal)) {
          if (state.outboundCollabHints.length >= 12) break;
          if (cHint?.targetRef && !state.seenOutRefs.has(cHint.targetRef)) {
            state.seenOutRefs.add(cHint.targetRef);
            state.outboundCollabHints.push(cHint);
          }
        }
      }
      if (state.needFull) {
        const step = normalizeToolStep(
          {
            id: callId,
            name: toolName,
            arguments: argsVal,
            output: unwrapCodexToolOutput(p.output ?? p.result ?? ""),
            isError: Boolean(p.is_error || p.error),
            time,
          },
          state.cwd
        );
        const toolItem = { kind: "tool", ...step };
        state.rawItems.push(toolItem);
        if (toolItem.id) state.callMap.set(toolItem.id, toolItem);
      }
    } else if (
      p.type === "custom_tool_call_output" ||
      p.type === "function_call_output" ||
      p.type === "local_shell_call_output" ||
      p.type === "mcp_call_output" ||
      p.type === "mcp_tool_call_output" ||
      p.type === "tool_call_output" ||
      p.type === "tool_result" ||
      p.type === "computer_call_output" ||
      (typeof p.type === "string" && /(?:_call_output|_tool_result|tool_result)$/i.test(p.type))
    ) {
      const callId = String(p.call_id || p.tool_use_id || p.id || "").trim();
      state.hasActivity = true;
      state.lastMeaningfulType = "tool_output";
      if (callId) {
        state.pendingCallIds.delete(callId);
        if (state.pendingAskCall && !state.pendingAskCall.isAsync && (!state.pendingAskCall.id || state.pendingAskCall.id === callId)) {
          state.pendingAskCall = null;
        }
      } else if (state.pendingAskCall && !state.pendingAskCall.isAsync && !state.pendingAskCall.id) {
        state.pendingAskCall = null;
      }
      if (state.needFull) {
        const target = state.callMap.get(callId);
        if (target) {
          enrichToolStepWithOutput(target, unwrapCodexToolOutput(p.output ?? p.result ?? p.content ?? ""), {
            isError: Boolean(p.is_error || p.error),
            sanitize: sanitizeSensitiveText,
          });
        }
      }
    }
  }
}

function resolveCodexStatus(state, mtimeMs) {
  const ageMs = Date.now() - mtimeMs;
  const codexTerminalDone = state.lastMeaningfulType === "task_complete" || state.lastMeaningfulType === "turn_aborted";
  let status = "ready";
  let pendingQuestion = null;

  if (state.pendingAskCall && !codexTerminalDone && ageMs < DAY_MS) {
    const parsedAsk = extractAskQuestionsPayload(state.pendingAskCall.args, {
      sanitize: sanitizeSensitiveText,
    });
    if (parsedAsk && parsedAsk.questions.length > 0) {
      status = "waiting";
      pendingQuestion = {
        engine: "codex",
        toolName: state.pendingAskCall.name || "request_user_input",
        stepId: state.pendingAskCall.id || "",
        time: state.pendingAskCall.time || "",
        questions: parsedAsk.questions,
      };
      if (!state.preview) {
        const firstQ = parsedAsk.questions[0]?.question || "";
        if (firstQ) state.preview = firstQ.replace(/\s+/g, " ").trim().slice(0, 140);
      }
    }
  } else if (!codexTerminalDone && state.pendingCallIds.size > 0 && ageMs < 180_000) {
    status = "running";
  } else if (!codexTerminalDone && state.lastMeaningfulType && ageMs < ACTIVE_MTIME_WINDOW_MS) {
    status = "running";
  }
  return { status, codexTerminalDone, pendingQuestion };
}

function pickPreferredCodexTitle(existingTitle, parsedTitle) {
  const existingClean = cleanCodexTitle(existingTitle);
  const parsedClean = cleanCodexTitle(parsedTitle);
  if (/^\[ATTACHED FILES\]/i.test(existingClean) && parsedClean && !/^\[ATTACHED FILES\]/i.test(parsedClean)) return parsedClean;
  if (existingClean && !isFallbackSessionTitle(existingClean)) {
    return existingClean;
  }
  if (parsedClean && !isFallbackSessionTitle(parsedClean)) {
    return parsedClean;
  }
  return existingClean || parsedClean;
}

function finalizeCodexState(state, { mtimeMs, size = 0, foldedTimeline } = {}) {
  const fullId = `codex:${state.sessionId}`;
  const { status, codexTerminalDone, pendingQuestion } = resolveCodexStatus(state, mtimeMs);
  const title =
    pickPreferredCodexTitle(state.existingMeta?.title, state.title) ||
    (state.cwd ? `${path.basename(state.cwd)} · ${state.sessionId.slice(0, 8)}` : `Codex ${state.sessionId.slice(0, 8)}`);

  const effModel = state.model || state.existingMeta?.usage?.model || "";
  const effCtx = state.contextTokens || state.existingMeta?.usage?.contextTokens || 0;
  const effWin = state.contextWindow || state.existingMeta?.usage?.contextWindow || 0;
  const effQuotaPct = state.quotaPct !== null ? state.quotaPct : (state.existingMeta?.usage?.quotaPct ?? null);
  const effQuotaLabel = state.quotaLabel || state.existingMeta?.usage?.quotaLabel || "";
  const effRateLimits = state.rateLimits || state.existingMeta?.usage?.rateLimits;

  const usage =
    effModel || effCtx > 0 || effWin > 0 || effQuotaPct !== null
      ? {
          ...(effModel ? { model: effModel } : {}),
          ...(effCtx > 0 ? { contextTokens: effCtx } : {}),
          ...(effWin > 0 ? { contextWindow: effWin } : {}),
          ...(effQuotaPct !== null ? { quotaPct: effQuotaPct, quotaLabel: effQuotaLabel } : {}),
          ...(effRateLimits ? { rateLimits: effRateLimits } : {}),
        }
      : undefined;

  return buildSessionSummary({
    engine: "codex",
    sessionId: state.sessionId,
    title,
    cwd: state.cwd,
    status,
    mtimeMs,
    sourcePath: state.filePath,
    sourceMtimeMs: mtimeMs,
    sourceSize: size,
    preview: state.preview,
    usage,
    canReply: true,
    canStop: status === "running" || status === "waiting",
    timeline: state.needFull
      ? foldedTimeline !== undefined
        ? foldedTimeline
        : foldTimelineItems(state.rawItems, {
            maxItems: 0,
            sessionStatus: status,
            cwd: state.cwd,
            collabCtx: state.collabCtx,
            currentSessionId: fullId,
          })
      : undefined,
    extra: {
      rolloutPath: state.filePath,
      _hasActivity: Boolean(state.hasActivity),
      ...(pendingQuestion ? { pendingQuestion } : {}),
      ...(codexTerminalDone ? { _logTerminalDone: true } : {}),
      ...(state.inboundCollabHint?.fromRef ? { inboundCollabHint: state.inboundCollabHint } : {}),
      ...(state.outboundCollabHints.length > 0 ? { outboundCollabHints: state.outboundCollabHints } : {}),
    },
  });
}

export function listRecentCodexFiles(codexRoot, limit = MAX_SESSIONS_PER_ENGINE) {
  return listAllCodexRolloutFiles(codexRoot).slice(0, limit);
}

export function extractCodexHeadMeta(filePath, fileName) {
  const slice = readByteSlice(filePath, 0, 4096).text;
  const sidMatch = slice.match(/"session_id"\s*:\s*"([^"]+)"/) || slice.match(/"id"\s*:\s*"([0-9a-f-]{36})"/i);
  const cwdMatch = slice.match(/"cwd"\s*:\s*"((?:\\.|[^"\\])*)"/);
  let cwd = "";
  if (cwdMatch) {
    try { cwd = stripWindowsVerbatimPrefix(JSON.parse(`"${cwdMatch[1]}"`)); } catch { cwd = stripWindowsVerbatimPrefix(cwdMatch[1]); }
  }
  let isSubagent = false;
  const firstNl = slice.indexOf("\n");
  const firstLine = (firstNl >= 0 ? slice.slice(0, firstNl) : slice).trim();
  if (firstLine.startsWith("{")) {
    try {
      const headObj = JSON.parse(firstLine);
      if (headObj?.type === "session_meta" && isCodexSubagentSource(headObj?.payload?.source)) {
        isSubagent = true;
      }
    } catch {
      if (/"source"\s*:\s*\{\s*"subagent"\s*:/i.test(firstLine)) isSubagent = true;
    }
  }
  const fnUuid = fileName.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  const sessionId = sidMatch ? sidMatch[1] : fnUuid ? fnUuid[1] : fileName.replace(/\.jsonl$/i, "");
  return { sessionId, cwd, isSubagent };
}

export function parseCodexRolloutFile(fileInfo, { sessionId, cwd, needFull = false, collabCtx = null } = {}) {
  return withSummaryCache(`codex:${fileInfo.full}`, fileInfo.mtimeMs, needFull, () => {
    const state = createCodexState({ filePath: fileInfo.full, sessionId, cwd, needFull, collabCtx });
    let resolvedSize = Number(fileInfo.size) || 0;
    let resolvedMtime = Number(fileInfo.mtimeMs) || 0;

    if (needFull) {
      const st = streamJsonLines(fileInfo.full, (line) => processCodexLine(line, state));
      if (st.mtimeMs) resolvedMtime = st.mtimeMs;
      if (st.size >= 0) resolvedSize = st.size;
    } else {
      const headChunk = readByteSlice(fileInfo.full, 0, 229376).text;
      const headLines = headChunk.split(/\r?\n/);
      headLines.pop();
      const tailSlice = readByteSlice(fileInfo.full, -65536, 65536);
      if (tailSlice.size >= 0) resolvedSize = tailSlice.size;
      if (tailSlice.mtimeMs) resolvedMtime = tailSlice.mtimeMs;
      const tailLines = tailSlice.text.split(/\r?\n/);
      if (tailSlice.truncatedHead) tailLines.shift();

      for (let idx = 1; idx < headLines.length; idx++) {
        const line = headLines[idx];
        if (!line) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.type === "event_msg" && obj.payload?.type === "user_message" && obj.payload?.message) {
            if (String(obj.payload.message || "").trim()) state.hasActivity = true;
            if (!state.inboundCollabHint) state.inboundCollabHint = parseInboundCollabHeader(obj.payload.message);
            const cand = summarizeTitle(obj.payload.message);
            if (cand) { state.title = cand; break; }
          }
          if (obj.type === "response_item" && obj.payload?.type === "message" && obj.payload?.role === "user") {
            const msgTxt = extractContentText(obj.payload.content);
            const cleanTxt = stripInjectedXml(msgTxt);
            const attachments = mergeNormalizedAttachments(
              extractAttachmentsFromContentBlocks(obj.payload.content),
              extractAttachmentsFromContentBlocks(obj.payload.images || obj.payload.local_images),
              extractAttachmentsFromTextMetadata(msgTxt)
            );
            if (cleanTxt || attachments.length > 0) {
              state.hasActivity = true;
              if (!state.inboundCollabHint) state.inboundCollabHint = parseInboundCollabHeader(msgTxt);
              const cand = summarizeTitle(msgTxt);
              if (cand) { state.title = cand; break; }
            }
          }
          if (
            (obj.type === "event_msg" &&
              (obj.payload?.type === "task_started" ||
                obj.payload?.type === "turn_started" ||
                obj.payload?.type === "task_complete" ||
                obj.payload?.type === "turn_completed" ||
                obj.payload?.type === "turn_aborted" ||
                obj.payload?.type === "turn_cancelled" ||
                obj.payload?.type === "turn_canceled")) ||
            (obj.type === "event_msg" &&
              obj.payload?.type === "token_count" &&
              Number(
                obj.payload?.info?.last_token_usage?.total_tokens ||
                  obj.payload?.info?.total_token_usage?.total_tokens ||
                  0
              ) > 0) ||
            (obj.type === "response_item" &&
              obj.payload &&
              ((obj.payload.type === "message" &&
                obj.payload.role === "assistant" &&
                Boolean(stripInjectedXml(extractContentText(obj.payload.content)))) ||
                obj.payload.type === "reasoning" ||
                (typeof obj.payload.type === "string" &&
                  /(?:_call|_call_output|_tool_use|_tool_result|tool_call|tool_result|function_call)$/i.test(obj.payload.type))))
          ) {
            state.hasActivity = true;
          }
        } catch {}
      }
      for (const line of tailLines) {
        processCodexLine(line, state);
      }
    }

    return finalizeCodexState(state, { mtimeMs: resolvedMtime, size: resolvedSize });
  });
}

export function loadCodexSessionDetail(
  homeDir,
  sessionId,
  existingMeta = null,
  { collabCtx = null, tailOnly = false, tailLimit = DEFAULT_DETAIL_PAGE_LIMIT, allowIncremental = true } = {}
) {
  let rolloutPath = existingMeta?.rolloutPath || existingMeta?.sourcePath || "";
  if (rolloutPath && !existsSync(rolloutPath)) rolloutPath = "";
  if (!rolloutPath) {
    const codexRoot = path.join(codexHome(homeDir), "sessions");
    const files = listAllCodexRolloutFiles(codexRoot);
    const match = files.find((f) => f.name.includes(sessionId)) || files.find((f) => extractCodexHeadMeta(f.full, f.name).sessionId === sessionId);
    if (match) rolloutPath = match.full;
  }

  if (rolloutPath && existsSync(rolloutPath)) {
    try {
      const parsed = loadJsonlSessionOptimized({
        cacheKey: `codex:${rolloutPath}`,
        filePath: rolloutPath,
        tailOnly,
        tailLimit,
        allowIncremental,
        headBytes: 262144,
        createHeadMeta: () => ({
          sessionId: existingMeta?.sessionId || sessionId,
          cwd: existingMeta?.cwd || "",
          title: "",
          inboundCollabHint: null,
          done: false,
        }),
        extractHeadLine: (line, headMeta) => {
          try {
            const obj = JSON.parse(line);
            if (obj.type === "session_meta" && obj.payload) {
              if (obj.payload.id) headMeta.sessionId = String(obj.payload.id);
              if (!headMeta.cwd && obj.payload.cwd) headMeta.cwd = stripWindowsVerbatimPrefix(String(obj.payload.cwd));
            } else if (!headMeta.title && obj.type === "event_msg" && obj.payload?.type === "user_message" && obj.payload?.message) {
              if (!headMeta.inboundCollabHint) headMeta.inboundCollabHint = parseInboundCollabHeader(obj.payload.message);
              const cand = cleanCodexTitle(obj.payload.message);
              if (cand) headMeta.title = cand;
            } else if (!headMeta.title && obj.type === "response_item" && obj.payload?.type === "message" && obj.payload?.role === "user") {
              const msgTxt = extractContentText(obj.payload.content);
              if (!headMeta.inboundCollabHint) headMeta.inboundCollabHint = parseInboundCollabHeader(msgTxt);
              const cand = cleanCodexTitle(msgTxt);
              if (cand) headMeta.title = cand;
            }
            if (headMeta.cwd && headMeta.title) headMeta.done = true;
          } catch {}
        },
        createParserState: (headMeta) =>
          createCodexState({
            filePath: rolloutPath,
            sessionId: headMeta?.sessionId || sessionId,
            cwd: headMeta?.cwd || existingMeta?.cwd || "",
            needFull: true,
            collabCtx,
            headMeta,
            existingMeta,
          }),
        processLine: processCodexLine,
        resolveStatus: (state, st) => resolveCodexStatus(state, st.mtimeMs).status,
        getFoldOptions: (state, status) => ({
          sessionStatus: status,
          cwd: state.cwd,
          collabCtx,
          currentSessionId: `codex:${state.sessionId}`,
        }),
        finalizeSession: (state, { st, foldedTimeline }) =>
          finalizeCodexState(state, { mtimeMs: st.mtimeMs, size: st.size, foldedTimeline }),
      });
      if (parsed) {
        return {
          ...(existingMeta || {}),
          ...parsed,
          title: readCodexNativeTitles(homeDir).get(sessionId) || pickPreferredCodexTitle(existingMeta?.title, parsed.title),
        };
      }
    } catch {}
  }

  const base = existingMeta || readCodexSqliteThreads(homeDir, { limit: MAX_SESSIONS_PER_ENGINE }).find((r) => r.sessionId === sessionId);
  if (!base) return null;
  const rawItems = loadCodexThreadHistoryItems(homeDir, sessionId, base.cwd || "", {
    limit: 0,
    sanitize: sanitizeSensitiveText,
    stripInjectedXml,
  });
  return {
    ...base,
    title: readCodexNativeTitles(homeDir).get(sessionId) || cleanCodexTitle(base.title),
    timeline: Array.isArray(rawItems)
      ? foldTimelineItems(rawItems, {
          maxItems: 0,
          sessionStatus: base.status || "ready",
          cwd: base.cwd || "",
          collabCtx,
          currentSessionId: `codex:${sessionId}`,
        })
      : [],
  };
}

export function scanCodexSessions(homeDir, detailTargetId = "") {
  const codexRoot = path.join(codexHome(homeDir), "sessions");
  const nativeTitles = readCodexNativeTitles(homeDir);
  const archivedIds = readCodexArchivedSessionIds(homeDir);
  const sqliteRows = readCodexSqliteThreads(homeDir, { limit: MAX_SESSIONS_PER_ENGINE });
  const files = listRecentCodexFiles(codexRoot, MAX_SESSIONS_PER_ENGINE);

  const bySid = new Map();
  for (const row of sqliteRows) {
    bySid.set(row.sessionId, row);
  }

  const hasSqlite = sqliteRows.length > 0;
  const eagerParseCount = hasSqlite ? 24 : files.length;

  const nowMs = Date.now();
  for (let idx = 0; idx < files.length; idx += 1) {
    const f = files[idx];
    const fnUuid = f.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    const quickSid = fnUuid ? fnUuid[1] : "";
    const existing = quickSid ? bySid.get(quickSid) : null;
    const fullId = quickSid ? `codex:${quickSid}` : "";
    const needFull = Boolean(detailTargetId && fullId && detailTargetId === fullId);
    const recentlyActive = nowMs - (Number(f.mtimeMs) || 0) < DAY_MS;

    if (needFull || !existing || idx < eagerParseCount || recentlyActive) {
      const { sessionId, cwd, isSubagent } = extractCodexHeadMeta(f.full, f.name);
      const effCwd = cwd || existing?.cwd || "";
      const targetFull = `codex:${sessionId}`;
      const isTarget = detailTargetId === targetFull;
      if ((isSubagent || isCodexInternalDir(effCwd) || archivedIds.has(sessionId)) && !needFull && !isTarget) {
        if (existing) bySid.delete(sessionId);
        continue;
      }
      const parsed = parseCodexRolloutFile(f, { sessionId, cwd: effCwd, needFull: isTarget });
      if (parsed) {
        const hasNativeTitle = nativeTitles.has(sessionId);
        const existingHasContent = Boolean(
          existing &&
            (existing.preview ||
              (existing.usage?.contextTokens || 0) > 0 ||
              (existing.title && !isFallbackSessionTitle(existing.title)))
        );
        if (!isTarget && !parsed._hasActivity && !hasNativeTitle && !existingHasContent) {
          if (existing) bySid.delete(sessionId);
          continue;
        }
        const merged = existing
          ? {
              ...existing,
              ...parsed,
              title: pickPreferredCodexTitle(existing.title, parsed.title),
              preview: parsed.preview || existing.preview,
              mtimeMs: Math.max(existing.mtimeMs || 0, parsed.mtimeMs || 0),
              updatedAt: new Date(Math.max(existing.mtimeMs || 0, parsed.mtimeMs || 0)).toISOString(),
            }
          : parsed;
        bySid.set(sessionId, merged);
      }
    } else if (existing) {
      if (f.mtimeMs > (existing.mtimeMs || 0)) {
        existing.mtimeMs = f.mtimeMs;
        existing.updatedAt = new Date(f.mtimeMs).toISOString();
      }
      if (!existing.rolloutPath) existing.rolloutPath = f.full;
      if (!existing.sourcePath) existing.sourcePath = f.full;
      if (f.mtimeMs > 0 && (!existing.sourceMtimeMs || f.mtimeMs > existing.sourceMtimeMs)) {
        existing.sourceMtimeMs = f.mtimeMs;
      }
      if (f.size > 0 && !existing.sourceSize) {
        existing.sourceSize = f.size;
      }
    }
  }

  const out = Array.from(bySid.values()).map((session) => ({ ...session, title: nativeTitles.get(session.sessionId) || cleanCodexTitle(session.title) })).sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  if (detailTargetId && detailTargetId.startsWith("codex:")) {
    const targetSid = detailTargetId.slice("codex:".length);
    const idx = out.findIndex((x) => x.sessionId === targetSid);
    if (idx >= 0 && !out[idx].timeline) {
      const detailed = loadCodexSessionDetail(homeDir, targetSid, out[idx]);
      if (detailed) out[idx] = detailed;
    }
  }
  return out.slice(0, MAX_SESSIONS_PER_ENGINE);
}

export function scanCodexSessionIds(homeDir, maxItems) {
  const codexRoot = path.join(codexHome(homeDir), "sessions");
  return listRecentCodexFiles(codexRoot, maxItems)
    .map((f) => {
      const { sessionId } = extractCodexHeadMeta(f.full, f.name);
      return sessionId ? { engine: "codex", sessionId, updatedAt: new Date(f.mtimeMs).toISOString() } : null;
    })
    .filter(Boolean);
}
