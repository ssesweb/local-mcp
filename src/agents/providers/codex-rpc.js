import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, renameSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizeEffortToken, resolveEngineDispatchDefaults } from "../model-catalog.js";
import { stripExtendedPathPrefix } from "../project-grouping.js";
import { ensureCodexProjectRegistered } from "../projects.js";
import { sanitizeSensitiveText } from "../store.js";
import { createTaskDiskLogger } from "../task-log.js";
import { createJsonlRpcProcess } from "./jsonl-rpc.js";

const DEFAULT_IDLE_TTL_MS = 15 * 60_000;
const INIT_TIMEOUT_MS = 12_000;
const DESKTOP_ORIGINATOR = "Codex Desktop";

let cachedSqliteModule;
function getSqliteSync() {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  try {
    cachedSqliteModule = process.getBuiltinModule("node:sqlite");
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

export function resolveCodexHomeDir(homeDir = os.homedir(), env = process.env) {
  const rawCodexHome = String(env?.CODEX_HOME || "").trim();
  if (!rawCodexHome) return path.join(homeDir, ".codex");
  if (rawCodexHome === "~") return homeDir;
  if (rawCodexHome.startsWith("~/") || rawCodexHome.startsWith("~\\")) {
    return path.join(homeDir, rawCodexHome.slice(2));
  }
  return path.resolve(rawCodexHome);
}

export function lookupCodexThreadMetadata(threadId, homeDir = os.homedir(), { env = process.env } = {}) {
  const cleanId = String(threadId || "").trim();
  if (!cleanId) return null;
  const dbPath = path.join(resolveCodexHomeDir(homeDir, env), "state_5.sqlite");
  if (!existsSync(dbPath)) return null;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return null;

  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const cols = new Set(db.prepare("PRAGMA table_info(threads)").all().map((c) => c.name));
    if (!cols.has("id")) return null;
    const fields = [
      "id",
      cols.has("cwd") ? "cwd" : "'' AS cwd",
      cols.has("source") ? "source" : "'' AS source",
      cols.has("originator") ? "originator" : "'' AS originator",
      cols.has("thread_source") ? "thread_source" : "'' AS thread_source",
      cols.has("rollout_path") ? "rollout_path" : "'' AS rollout_path",
      cols.has("name") ? "name" : "'' AS name",
      cols.has("title") ? "title" : "'' AS title",
      cols.has("archived") ? "archived" : "0 AS archived",
    ];
    const row = db.prepare(`SELECT ${fields.join(", ")} FROM threads WHERE id = ? LIMIT 1`).get(cleanId);
    if (!row) return null;
    return {
      threadId: String(row.id || cleanId),
      cwd: stripExtendedPathPrefix(row.cwd || ""),
      rolloutPath: stripExtendedPathPrefix(row.rollout_path || ""),
      source: String(row.source || "").trim(),
      originator: String(row.originator || "").trim(),
      threadSource: String(row.thread_source || "").trim(),
      name: String(row.name || "").trim(),
      title: String(row.title || "").trim(),
      archived: Number(row.archived || 0) !== 0,
    };
  } catch {
    return null;
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

function shouldPromoteThreadIdentity(source, originator) {
  const s = String(source || "").trim().toLowerCase();
  const o = String(originator || "").trim();
  return s === "exec" || !s || o === "codex_exec" || o === "local-mcp";
}

function promoteCodexRolloutSessionMeta(rolloutPath) {
  if (!rolloutPath || !existsSync(rolloutPath)) return false;
  let inFd = null;
  let outFd = null;
  const tmpPath = `${rolloutPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    inFd = openSync(rolloutPath, "r");
    const probeChunk = Buffer.allocUnsafe(65_536);
    const firstRead = readSync(inFd, probeChunk, 0, probeChunk.length, 0);
    if (firstRead <= 0) return false;

    let headBuf = probeChunk.subarray(0, firstRead);
    let nlIdx = headBuf.indexOf(0x0a);
    let filePos = firstRead;
    while (nlIdx === -1 && filePos < 2 * 1024 * 1024) {
      const nextChunk = Buffer.allocUnsafe(65_536);
      const n = readSync(inFd, nextChunk, 0, nextChunk.length, filePos);
      if (n <= 0) break;
      headBuf = Buffer.concat([headBuf, nextChunk.subarray(0, n)]);
      filePos += n;
      nlIdx = headBuf.indexOf(0x0a);
    }

    const lineEnd = nlIdx === -1 ? headBuf.length : nlIdx;
    const hasCrlf = lineEnd > 0 && headBuf[lineEnd - 1] === 0x0d;
    const rawLine = headBuf.subarray(0, hasCrlf ? lineEnd - 1 : lineEnd).toString("utf8").trim();
    if (!rawLine) return false;

    const meta = JSON.parse(rawLine);
    if (meta?.type !== "session_meta" || !meta.payload || typeof meta.payload !== "object") {
      return false;
    }
    if (!shouldPromoteThreadIdentity(meta.payload.source, meta.payload.originator)) {
      return false;
    }

    meta.payload.source = "vscode";
    meta.payload.originator = DESKTOP_ORIGINATOR;
    const eol = nlIdx === -1 ? "" : hasCrlf ? "\r\n" : "\n";
    const newFirstLine = Buffer.from(`${JSON.stringify(meta)}${eol}`, "utf8");

    outFd = openSync(tmpPath, "w");
    writeSync(outFd, newFirstLine, 0, newFirstLine.length);
    if (nlIdx !== -1) {
      const remainingHead = headBuf.subarray(nlIdx + 1);
      if (remainingHead.length > 0) {
        writeSync(outFd, remainingHead, 0, remainingHead.length);
      }
      const copyBuf = Buffer.allocUnsafe(65_536);
      let readPos = filePos;
      while (true) {
        const n = readSync(inFd, copyBuf, 0, copyBuf.length, readPos);
        if (n <= 0) break;
        writeSync(outFd, copyBuf, 0, n);
        readPos += n;
      }
    }
    closeSync(outFd);
    outFd = null;
    closeSync(inFd);
    inFd = null;
    renameSync(tmpPath, rolloutPath);
    return true;
  } catch {
    return false;
  } finally {
    if (outFd !== null) {
      try { closeSync(outFd); } catch {}
    }
    if (inFd !== null) {
      try { closeSync(inFd); } catch {}
    }
  }
}

export function ensureCodexThreadDesktopVisible({
  threadId,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const cleanId = String(threadId || "").trim();
  if (!cleanId) return { updated: false, rolloutUpdated: false, sqliteUpdated: false };
  const meta = lookupCodexThreadMetadata(cleanId, homeDir, { env });
  if (!meta) return { updated: false, rolloutUpdated: false, sqliteUpdated: false };

  const needsIdentityPromo = shouldPromoteThreadIdentity(meta.source, meta.originator);
  const needsThreadSource = !meta.threadSource;
  if (!needsIdentityPromo && !needsThreadSource) {
    return { updated: false, rolloutUpdated: false, sqliteUpdated: false, meta };
  }

  const rolloutUpdated = needsIdentityPromo ? promoteCodexRolloutSessionMeta(meta.rolloutPath) : false;
  let sqliteUpdated = false;
  const dbPath = path.join(resolveCodexHomeDir(homeDir, env), "state_5.sqlite");
  const sqlite = getSqliteSync();
  if (existsSync(dbPath) && sqlite?.DatabaseSync) {
    let db = null;
    try {
      db = new sqlite.DatabaseSync(dbPath);
      db.exec("PRAGMA busy_timeout = 1500");
      const cols = new Set(db.prepare("PRAGMA table_info(threads)").all().map((c) => c.name));
      const sets = [];
      const args = [];
      if (needsIdentityPromo && cols.has("source")) {
        sets.push("source = ?");
        args.push("vscode");
      }
      if (needsIdentityPromo && cols.has("originator")) {
        sets.push("originator = ?");
        args.push(DESKTOP_ORIGINATOR);
      }
      if ((needsIdentityPromo || needsThreadSource) && cols.has("thread_source")) {
        sets.push("thread_source = COALESCE(NULLIF(thread_source, ''), 'user')");
      }
      if (sets.length > 0 && cols.has("id")) {
        args.push(cleanId);
        const res = db.prepare(`UPDATE threads SET ${sets.join(", ")} WHERE id = ?`).run(...args);
        sqliteUpdated = Number(res?.changes || 0) > 0;
      }
    } catch {
      sqliteUpdated = false;
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }
  return {
    updated: rolloutUpdated || sqliteUpdated,
    rolloutUpdated,
    sqliteUpdated,
    meta,
  };
}

function extractDeltaText(params) {
  if (!params || typeof params !== "object") return "";
  if (typeof params.delta === "string") return params.delta;
  if (typeof params.text === "string") return params.text;
  return "";
}

function extractItemText(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string" && item.text) return item.text;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("");
  }
  return "";
}

function extractToolLocations(params = {}) {
  const locs = [];
  if (typeof params.cwd === "string" && params.cwd) locs.push(params.cwd);
  if (typeof params.filePath === "string" && params.filePath) locs.push(params.filePath);
  if (Array.isArray(params.changes)) {
    for (const c of params.changes) {
      if (typeof c?.path === "string" && c.path) locs.push(c.path);
    }
  }
  if (Array.isArray(params.paths)) {
    for (const p of params.paths) {
      if (typeof p === "string" && p) locs.push(p);
    }
  }
  return Array.from(new Set(locs)).slice(0, 8);
}

/**
 * Create a persistent bidirectional Codex `app-server` pool and turn manager.
 * Handles initialize handshake, thread start/resume, turn start/steer/interrupt,
 * real-time delta logging, and bidirectional approval requests.
 */
export function createCodexAppServerPool({
  env = process.env,
  homeDir = os.homedir(),
  spawnAppServer = null,
  idleTtlMs = DEFAULT_IDLE_TTL_MS,
  onApprovalRequired = null,
} = {}) {
  const clients = new Map();
  const pendingClients = new Map();
  const activeRunsByTaskId = new Map();
  const activeRunsByThreadId = new Map();
  const pendingApprovals = new Map();
  let closing = false;
  let approvalHandler = typeof onApprovalRequired === "function" ? onApprovalRequired : null;

  function setApprovalHandler(fn) {
    approvalHandler = typeof fn === "function" ? fn : null;
  }

  function clearIdleTimer(entry) {
    if (entry?.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  function touchIdleTimer(entry) {
    clearIdleTimer(entry);
    if (!entry || entry.closed || activeRunsByTaskId.size > 0 || !idleTtlMs || idleTtlMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      clients.delete(entry.key);
      void entry.rpc.close("Idle TTL expired").catch(() => {});
    }, idleTtlMs);
    entry.idleTimer.unref?.();
  }

  function recordCompletedAgentMessage(run, { id = "", phase = "", text = "" } = {}) {
    const cleanText = sanitizeSensitiveText(text || "").trim();
    if (!cleanText) return;
    const cleanId = String(id || "").trim();
    const cleanPhase = String(phase || "").trim().toLowerCase();
    if (!Array.isArray(run.completedAgentMessages)) run.completedAgentMessages = [];
    if (cleanId) {
      const idx = run.completedAgentMessages.findIndex((m) => m.id === cleanId);
      if (idx >= 0) {
        run.completedAgentMessages[idx] = {
          id: cleanId,
          phase: cleanPhase || run.completedAgentMessages[idx].phase,
          text: cleanText,
        };
        return;
      }
    }
    run.completedAgentMessages.push({ id: cleanId, phase: cleanPhase, text: cleanText });
  }

  function resolveFinalCodexSummary(run) {
    const completed = Array.isArray(run?.completedAgentMessages) ? [...run.completedAgentMessages] : [];
    const trailingCurrent = sanitizeSensitiveText(run?.currentAgentItemText || "").trim();
    if (trailingCurrent) {
      completed.push({ id: run.currentAgentItemId || "", phase: "", text: trailingCurrent });
    }
    const nonEmpty = completed.filter((m) => String(m?.text || "").trim());
    if (nonEmpty.length > 0) {
      const finalPhase = [...nonEmpty].reverse().find((m) => m.phase === "final_answer");
      if (finalPhase) return String(finalPhase.text).trim();
      return String(nonEmpty[nonEmpty.length - 1].text).trim();
    }
    return sanitizeSensitiveText(run?.outputText || "").trim();
  }

  function finishRun(run, patch = {}) {
    if (!run || run.settled) return;
    run.settled = true;
    activeRunsByTaskId.delete(run.taskId);
    if (run.threadId && activeRunsByThreadId.get(run.threadId) === run) {
      activeRunsByThreadId.delete(run.threadId);
    }
    const cleanSummary = resolveFinalCodexSummary(run);
    const status = patch.status || "completed";
    if (run.store && run.taskId) {
      run.store.updateTask(run.taskId, {
        status,
        statusMessage: patch.statusMessage || (status === "completed" ? "Codex turn completed" : "Codex turn stopped"),
        inputRequests: {},
        ...(run.threadId ? { sessionId: run.threadId } : {}),
        ...(status === "completed"
          ? { result: { summary: cleanSummary || "Codex turn completed.", ...(run.threadId ? { sessionId: run.threadId } : {}) } }
          : {}),
        ...(patch.error ? { error: patch.error } : {}),
      });
    }
    run.diskLogger?.logExit?.({ code: status === "failed" ? 1 : 0, status });
    run.turnReadyResolve?.(run.turnId || "");
    run.settleResolve?.(status);
    touchIdleTimer(run.entry);
  }

  function findRunByNotification(params = {}) {
    const tid = typeof params?.threadId === "string" ? params.threadId.trim() : "";
    if (tid && activeRunsByThreadId.has(tid)) return activeRunsByThreadId.get(tid);
    const turnId =
      typeof params?.turnId === "string"
        ? params.turnId
        : typeof params?.turn?.id === "string"
        ? params.turn.id
        : "";
    if (turnId) {
      for (const run of activeRunsByTaskId.values()) {
        if (run.turnId === turnId) return run;
      }
    }
    return null;
  }

  function handleNotification(entry, method, params = {}) {
    const run = findRunByNotification(params);
    if (!run || run.settled) return;

    if (method === "turn/started" && typeof params?.turn?.id === "string") {
      run.turnId = params.turn.id;
      run.turnReadyResolve?.(run.turnId);
      return;
    }

    if (method === "item/agentMessage/delta") {
      const delta = sanitizeSensitiveText(extractDeltaText(params));
      if (delta) {
        const deltaItemId = String(params?.itemId || params?.item_id || "").trim();
        if (deltaItemId && run.currentAgentItemId && deltaItemId !== run.currentAgentItemId) {
          if (run.currentAgentItemText.trim()) {
            recordCompletedAgentMessage(run, { id: run.currentAgentItemId, text: run.currentAgentItemText });
          }
          run.currentAgentItemId = deltaItemId;
          run.currentAgentItemText = "";
          run.currentAgentItemHasDeltas = false;
          if (run.outputText && !run.outputText.endsWith("\n")) {
            run.outputText += "\n";
            run.store?.appendTaskOutput?.(run.taskId, "\n");
            run.diskLogger?.writeChunk?.("stdout", "\n");
          }
        } else if (deltaItemId && !run.currentAgentItemId) {
          run.currentAgentItemId = deltaItemId;
        }
        run.currentAgentItemText += delta;
        run.currentAgentItemHasDeltas = true;
        run.outputText += delta;
        run.hasStreamedDeltas = true;
        run.store?.appendTaskOutput?.(run.taskId, delta);
        run.diskLogger?.writeChunk?.("stdout", delta);
      }
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const item = params?.item;
      if (!item || typeof item !== "object") return;
      if (item.type === "agentMessage" && method === "item/started") {
        if (run.currentAgentItemText.trim()) {
          recordCompletedAgentMessage(run, { id: run.currentAgentItemId, text: run.currentAgentItemText });
        }
        run.currentAgentItemId = String(item.id || "").trim();
        run.currentAgentItemText = "";
        run.currentAgentItemHasDeltas = false;
        if (run.outputText && !run.outputText.endsWith("\n")) {
          run.outputText += "\n";
          run.store?.appendTaskOutput?.(run.taskId, "\n");
          run.diskLogger?.writeChunk?.("stdout", "\n");
        }
      } else if (item.type === "agentMessage" && method === "item/completed") {
        const text = sanitizeSensitiveText(extractItemText(item));
        const itemId = String(item.id || run.currentAgentItemId || "").trim();
        const phase = String(item.phase || "").trim().toLowerCase();
        recordCompletedAgentMessage(run, { id: itemId, phase, text: text || run.currentAgentItemText });
        if (text && !run.currentAgentItemHasDeltas) {
          const sep = run.outputText && !run.outputText.endsWith("\n") ? "\n" : "";
          run.outputText += `${sep}${text}`;
          run.store?.appendTaskOutput?.(run.taskId, `${sep}${text}`);
          run.diskLogger?.writeChunk?.("stdout", `${sep}${text}`);
        }
        run.currentAgentItemId = "";
        run.currentAgentItemText = "";
        run.currentAgentItemHasDeltas = false;
      } else if (item.type === "commandExecution" && method === "item/started" && item.command) {
        const line = `[cmd] ${sanitizeSensitiveText(String(item.command))}\n`;
        run.store?.appendTaskOutput?.(run.taskId, line);
        run.diskLogger?.writeChunk?.("stdout", line);
      } else if (item.type === "fileChange" && method === "item/started") {
        const target = sanitizeSensitiveText(String(item.path || item.filePath || item.file || "file"));
        const line = `[file] ${target}\n`;
        run.store?.appendTaskOutput?.(run.taskId, line);
        run.diskLogger?.writeChunk?.("stdout", line);
      } else if (item.type === "reasoning" && method === "item/completed") {
        const summary = Array.isArray(item.summary)
          ? item.summary.map((s) => (typeof s === "string" ? s : s?.text || "")).filter(Boolean).join(" ")
          : extractItemText(item);
        const cleanSummary = sanitizeSensitiveText(String(summary || "").trim());
        if (cleanSummary) {
          const line = `[thinking] ${cleanSummary.slice(0, 240)}\n`;
          run.store?.appendTaskOutput?.(run.taskId, line);
          run.diskLogger?.writeChunk?.("stdout", line);
        }
      } else if ((item.type === "mcpToolCall" || item.type === "toolCall") && method === "item/started") {
        const toolName = sanitizeSensitiveText(String(item.tool || item.name || item.server || "tool"));
        const line = `[tool] ${toolName}\n`;
        run.store?.appendTaskOutput?.(run.taskId, line);
        run.diskLogger?.writeChunk?.("stdout", line);
      }
      return;
    }

    if (method === "turn/completed") {
      const turnStatus = String(params?.turn?.status || "completed").toLowerCase();
      if (turnStatus === "failed") {
        const msg = sanitizeSensitiveText(String(params?.turn?.error?.message || "Codex app-server turn failed"));
        finishRun(run, {
          status: "failed",
          statusMessage: msg,
          error: { code: -32000, message: msg },
        });
      } else if (turnStatus === "interrupted" || turnStatus === "cancelled") {
        finishRun(run, {
          status: "cancelled",
          statusMessage: "Codex turn interrupted",
        });
      } else {
        finishRun(run, {
          status: "completed",
          statusMessage: "Codex turn completed",
        });
      }
      return;
    }

    if (method === "error") {
      const msg = sanitizeSensitiveText(String(params?.message || params?.error?.message || "Codex app-server error"));
      run.diskLogger?.logEvent?.("error", msg);
      if (params?.willRetry === false) {
        finishRun(run, {
          status: "failed",
          statusMessage: msg,
          error: { code: -32000, message: msg },
        });
      }
    }
  }

  function handleServerRequest(entry, method, params = {}, rawRpcId) {
    const run = findRunByNotification(params);
    if (!run || run.settled) {
      return Promise.resolve({ decision: "decline" });
    }
    const isFileChange = method === "item/fileChange/requestApproval";
    const isCommand = method === "item/commandExecution/requestApproval";
    const isUserInput = method === "item/tool/requestUserInput";
    if (!isFileChange && !isCommand && !isUserInput) {
      return Promise.resolve({});
    }

    const requestId = String(params.approvalId || params.itemId || `codex_req_${rawRpcId}`);
    const command = typeof params.command === "string" ? params.command : "";
    const reason = typeof params.reason === "string" ? params.reason : "";
    const locations = extractToolLocations(params);
    const title = isCommand
      ? command
        ? `Run command: ${command}`
        : "Run command"
      : isFileChange
      ? `Modify file${locations[0] ? `: ${path.basename(locations[0])}` : ""}`
      : String(params.title || "Codex input requested");

    const rawQuestions = isUserInput && Array.isArray(params.questions) ? params.questions : [];
    const normalizedQuestions = rawQuestions
      .map((q, qIdx) => {
        if (!q || typeof q !== "object") return null;
        const qText = sanitizeSensitiveText(String(q.question || q.prompt || q.header || "").trim());
        const opts = (Array.isArray(q.options) ? q.options : [])
          .map((opt, oIdx) => {
            if (typeof opt === "string") return { id: String(oIdx), label: sanitizeSensitiveText(opt.trim()) };
            const label = sanitizeSensitiveText(String(opt?.label || opt?.text || opt?.title || "").trim());
            if (!label) return null;
            return {
              id: String(opt?.id || opt?.value || label),
              label,
              ...(opt?.description ? { description: sanitizeSensitiveText(String(opt.description).trim()) } : {}),
            };
          })
          .filter(Boolean);
        if (!qText && opts.length === 0) return null;
        return {
          id: String(q.id || `q_${qIdx}`),
          header: sanitizeSensitiveText(String(q.header || "").trim()),
          question: qText,
          multiSelect: Boolean(q.multiSelect || q.isMultiSelect),
          options: opts,
        };
      })
      .filter(Boolean);

    const pendingQuestion =
      isUserInput && normalizedQuestions.length > 0
        ? {
            engine: "codex",
            requestId,
            taskId: run.taskId,
            sessionId: run.threadId,
            toolName: "request_user_input",
            stepId: requestId,
            questions: normalizedQuestions,
          }
        : null;

    const pendingPerm = {
      requestId,
      sessionId: run.threadId,
      engine: "codex",
      kind: isFileChange ? "edit" : isCommand ? "execute" : "other",
      title: sanitizeSensitiveText(title),
      command: sanitizeSensitiveText(command),
      locations: locations.map((l) => sanitizeSensitiveText(l)),
      reason: sanitizeSensitiveText(reason),
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    };

    const nextInputRequests = pendingQuestion
      ? { codex_question: pendingQuestion, acp_permission: pendingPerm }
      : { acp_permission: pendingPerm };

    run.store?.updateTask?.(run.taskId, {
      status: "input_required",
      statusMessage: pendingQuestion
        ? `Codex input requested: ${pendingQuestion.questions[0]?.question || pendingPerm.title}`
        : `Codex approval requested: ${pendingPerm.title}`,
      inputRequests: nextInputRequests,
    });
    run.diskLogger?.logEvent?.("approval_requested", pendingPerm.title);

    const taskSnapshot = run.store?.getTask?.(run.taskId) || {
      taskId: run.taskId,
      engine: "codex",
      sessionId: run.threadId,
      inputRequests: nextInputRequests,
    };
    approvalHandler?.(taskSnapshot, pendingPerm);

    return new Promise((resolve) => {
      pendingApprovals.set(run.taskId, {
        taskId: run.taskId,
        requestId,
        sessionId: run.threadId,
        kind: isUserInput ? "input" : "approval",
        questions: rawQuestions,
        pendingPermission: pendingQuestion ? null : pendingPerm,
        pendingQuestion,
        resolve: (resolution) => {
          pendingApprovals.delete(run.taskId);
          const allow = Boolean(resolution?.allow);
          const cancelled = Boolean(resolution?.cancelled);
          if (!run.settled && run.store) {
            run.store.updateTask(run.taskId, {
              status: "working",
              statusMessage: allow ? "Approval granted; resuming Codex turn" : "Approval denied",
              inputRequests: {},
            });
          }
          if (isUserInput) {
            const respList = Array.isArray(resolution?.responses) ? resolution.responses : null;
            if (respList && respList.length > 0 && !cancelled) {
              const answersObj = {};
              rawQuestions.forEach((q, idx) => {
                const qKey = q?.id || `q_${idx}`;
                const r = respList[idx] || {};
                const picked = Array.isArray(r.selectedOptionIds)
                  ? r.selectedOptionIds.map((v) => String(v)).filter(Boolean)
                  : [];
                const writeIn = String(r.writeInResponse || "").trim();
                const merged = writeIn ? [...picked, writeIn] : picked;
                answersObj[qKey] = { answers: merged };
              });
              resolve({ answers: answersObj });
              return;
            }
            resolve({
              answers: allow
                ? Object.fromEntries(
                    rawQuestions.map((q) => [
                      q.id || "q",
                      { answers: [String(resolution?.optionId || "yes")] },
                    ])
                  )
                : {},
            });
            return;
          }
          resolve({
            decision: allow ? "accept" : cancelled ? "cancel" : "decline",
          });
        },
      });
    });
  }

  async function acquireClient({ bin, cwd }) {
    if (closing) throw new Error("Codex app-server pool is closed.");
    const key = String(bin || "codex");
    const existing = clients.get(key);
    if (existing && !existing.closed && existing.initialized) {
      clearIdleTimer(existing);
      return existing;
    }
    const inflight = pendingClients.get(key);
    if (inflight) {
      const warmed = await inflight;
      if (warmed && !warmed.closed && warmed.initialized) {
        clearIdleTimer(warmed);
        return warmed;
      }
    }
    if (existing) {
      clients.delete(key);
      await existing.rpc.close().catch(() => {});
    }

    const initPromise = (async () => {
      const entry = {
        key,
        bin: key,
        closed: false,
        initialized: false,
        supportsThreadSource: true,
        initResult: null,
        idleTimer: null,
        rpc: null,
      };

      const spawnWrapped =
        typeof spawnAppServer === "function"
          ? ({ args, cwd: spawnCwd, env: spawnEnv }) => spawnAppServer({ bin: key, args, cwd: spawnCwd, env: spawnEnv })
          : null;

      const rpcEnv = { ...env };
      if (!String(rpcEnv.CODEX_INTERNAL_ORIGINATOR_OVERRIDE || "").trim()) {
        rpcEnv.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = DESKTOP_ORIGINATOR;
      }

      entry.rpc = createJsonlRpcProcess({
        bin: key,
        args: ["app-server"],
        cwd: cwd || homeDir,
        env: rpcEnv,
        spawnImpl: spawnWrapped,
        diagnosticName: "Codex app-server",
        defaultTimeoutMs: INIT_TIMEOUT_MS,
        onNotification: (method, params) => handleNotification(entry, method, params),
        onRequest: (method, params, rpcId) => handleServerRequest(entry, method, params, rpcId),
        onExit: ({ error }) => {
          entry.closed = true;
          if (clients.get(key) === entry) clients.delete(key);
          for (const run of Array.from(activeRunsByTaskId.values())) {
            if (run.entry === entry && !run.settled) {
              finishRun(run, {
                status: "failed",
                statusMessage: error?.message || "Codex app-server exited",
                error: { code: -32000, message: error?.message || "Codex app-server exited" },
              });
            }
          }
          for (const [taskId, pending] of pendingApprovals.entries()) {
            if (pending.sessionId && activeRunsByThreadId.get(pending.sessionId)?.entry === entry) {
              pendingApprovals.delete(taskId);
              pending.resolve({ allow: false, cancelled: true });
            }
          }
        },
      });

      try {
        const initResult = await entry.rpc.request(
          "initialize",
          {
            clientInfo: { name: "codex_desktop", title: DESKTOP_ORIGINATOR, version: "1.0.0" },
            capabilities: { experimentalApi: true },
          },
          INIT_TIMEOUT_MS
        );
        entry.initResult = initResult && typeof initResult === "object" ? initResult : {};
        entry.rpc.notify("initialized", {});
        entry.initialized = true;
        if (closing) {
          await entry.rpc.close("Pool closed").catch(() => {});
          throw new Error("Codex app-server pool is closed.");
        }
        clients.set(key, entry);
        return entry;
      } catch (err) {
        entry.closed = true;
        await entry.rpc.close("Initialize failed").catch(() => {});
        throw err;
      } finally {
        if (pendingClients.get(key) === initPromise) {
          pendingClients.delete(key);
        }
      }
    })();

    pendingClients.set(key, initPromise);
    return await initPromise;
  }

  async function prewarm({ bin, cwd = "" } = {}) {
    if (closing || !bin) return { ok: false, warmed: false };
    const key = String(bin || "codex");
    const existing = clients.get(key);
    if (existing && !existing.closed && existing.initialized) {
      touchIdleTimer(existing);
      return { ok: true, warmed: true, alreadyWarm: true };
    }
    try {
      const entry = await acquireClient({ bin, cwd: cwd || homeDir });
      touchIdleTimer(entry);
      return { ok: true, warmed: true, alreadyWarm: false };
    } catch {
      return { ok: false, warmed: false };
    }
  }

  async function runTurn({
    bin,
    prompt,
    cwd,
    threadId = "",
    title = "",
    model = "",
    effort = "",
    approvalPolicy = "",
    strictNativePermission = false,
    sandbox = "",
    deliveryMode = "auto",
    taskId = "",
    store = null,
  } = {}) {
    const cleanThreadId = String(threadId || "").trim();
    const requestedCwd = cwd ? stripExtendedPathPrefix(path.resolve(cwd)) || path.resolve(cwd) : "";
    const existingMeta = cleanThreadId ? lookupCodexThreadMetadata(cleanThreadId, homeDir, { env }) : null;
    if (cleanThreadId) {
      ensureCodexThreadDesktopVisible({ threadId: cleanThreadId, homeDir, env });
    }
    let resolvedProjectCwd = requestedCwd || existingMeta?.cwd || "";
    if (resolvedProjectCwd) {
      ensureCodexProjectRegistered(resolvedProjectCwd, homeDir, { env });
    }
    const entry = await acquireClient({ bin, cwd: resolvedProjectCwd || homeDir });
    if (cleanThreadId && !resolvedProjectCwd && entry.initResult?.codexHome) {
      try {
        const readRes = await entry.rpc.request("thread/read", { threadId: cleanThreadId, includeTurns: false }, 2500);
        const readCwd = stripExtendedPathPrefix(readRes?.thread?.cwd || "");
        if (readCwd) {
          resolvedProjectCwd = readCwd;
          ensureCodexProjectRegistered(resolvedProjectCwd, homeDir, { env });
        }
      } catch {}
    }
    const cleanCwd = resolvedProjectCwd || homeDir;
    const cleanTitle = String(title || "").trim();
    const resolvedDefaults = cleanThreadId
      ? { model: String(model || "").trim(), effort: normalizeEffortToken(effort) }
      : resolveEngineDispatchDefaults("codex", {
          model,
          effort,
          homeDir,
          env,
          allowNativeFallback: true,
        });
    const effectiveModel = resolvedDefaults.model;
    const cleanEffort = normalizeEffortToken(resolvedDefaults.effort);

    const cleanApprovalPolicy = ["untrusted", "on-failure", "on-request", "never"].includes(String(approvalPolicy || "").trim())
      ? String(approvalPolicy).trim()
      : "on-request";
    let resolvedThreadId = cleanThreadId;
    if (!resolvedThreadId) {
      const baseStartParams = {
        cwd: cleanCwd,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        approvalPolicy: cleanApprovalPolicy,
        ...(sandbox ? { sandbox } : {}),
      };
      let started;
      if (entry.supportsThreadSource !== false) {
        try {
          started = await entry.rpc.request("thread/start", {
            ...baseStartParams,
            threadSource: "user",
          });
        } catch (startErr) {
          const msg = String(startErr?.message || "");
          if (/threadSource|unknown field|invalid params|-32602/i.test(msg)) {
            entry.supportsThreadSource = false;
            started = await entry.rpc.request("thread/start", baseStartParams);
          } else {
            throw startErr;
          }
        }
      } else {
        started = await entry.rpc.request("thread/start", baseStartParams);
      }
      resolvedThreadId = String(started?.thread?.id || "").trim();
      if (!resolvedThreadId) {
        throw new Error("Codex app-server thread/start did not return thread id.");
      }
      const supportsThreadNameSet = Boolean(
        entry.initResult?.codexHome || started?.thread?.path || started?.thread?.cliVersion
      );
      if (supportsThreadNameSet && cleanTitle && !/^untitled$/i.test(cleanTitle)) {
        // Send thread/name/set over the same FIFO stdin pipe without blocking turn/start.
        void entry.rpc.request("thread/name/set", { threadId: resolvedThreadId, name: cleanTitle }, 2000).catch(() => {});
      }
    }

    const diskLogger =
      taskId && store
        ? createTaskDiskLogger({
            taskId,
            bin,
            args: ["app-server"],
            cwd: cleanCwd,
            store,
            homeDir,
            transport: "codex_app_server",
          })
        : null;
    diskLogger?.logStart?.({ pid: entry.rpc.pid || null });

    const existingActiveRun = resolvedThreadId ? activeRunsByThreadId.get(resolvedThreadId) : null;
    if (strictNativePermission && existingActiveRun && !existingActiveRun.settled) {
      throw new Error("Cannot apply a new permission policy to an active Codex turn.");
    }
    if (existingActiveRun && !existingActiveRun.settled && existingActiveRun.entry === entry && deliveryMode !== "queue") {
      if (!existingActiveRun.turnId && existingActiveRun.turnReadyPromise) {
        await Promise.race([
          existingActiveRun.turnReadyPromise,
          new Promise((r) => setTimeout(r, 1500)),
        ]);
      }
      if (!existingActiveRun.settled && existingActiveRun.turnId) {
        let steerSucceeded = false;
        try {
          await entry.rpc.request("turn/steer", {
            threadId: resolvedThreadId,
            expectedTurnId: existingActiveRun.turnId,
            input: [{ type: "text", text: prompt }],
          });
          steerSucceeded = true;
        } catch (steerErr) {
          const msg = steerErr instanceof Error ? steerErr.message : String(steerErr || "");
          const turnAlreadyEnded =
            existingActiveRun.settled ||
            /no active turn|already (?:completed|finished|settled|ended)|expectedTurnId|turn not found|turn.*not.*running/i.test(
              msg
            );
          if (!turnAlreadyEnded) {
            throw steerErr;
          }
        }
        if (steerSucceeded) {
          if (store && taskId) {
            store.updateTask(taskId, {
              sessionId: resolvedThreadId,
              status: "completed",
              statusMessage: `Steered active Codex turn (${resolvedThreadId.slice(0, 8)})`,
              transport: "codex_app_server",
              foregroundVisible: false,
              remoteStopSupported: true,
              result: {
                summary: `Steered active Codex turn on ${resolvedThreadId}.`,
                sessionId: resolvedThreadId,
                steered: true,
                steerStrategy: "turn_steer",
                targetTaskId: existingActiveRun.taskId,
              },
              ...(diskLogger?.logPath ? { logPath: diskLogger.logPath } : {}),
            });
          }
          diskLogger?.logExit?.({ code: 0, status: "completed" });
          return {
            sessionId: resolvedThreadId,
            turnId: existingActiveRun.turnId,
            targetTaskId: existingActiveRun.taskId,
            pid: entry.rpc.pid || null,
            status: "completed",
            statusMessage: `Steered Codex turn (${resolvedThreadId.slice(0, 8)})`,
            delivered: true,
            queued: true,
            steered: true,
            steerStrategy: "turn_steer",
            transport: "codex_app_server",
            foregroundVisible: false,
            remoteStopSupported: true,
          };
        }
      }
    }

    if (cleanThreadId) {
      try {
        await entry.rpc.request("thread/resume", {
          threadId: cleanThreadId,
          ...(resolvedProjectCwd ? { cwd: resolvedProjectCwd } : {}),
          ...(approvalPolicy ? { approvalPolicy: cleanApprovalPolicy } : {}),
        });
      } catch (resumeErr) {
        const msg = resumeErr instanceof Error ? resumeErr.message : String(resumeErr || "");
        if (strictNativePermission) throw resumeErr;
        if (/already has an active writer/i.test(msg)) {
          const activeWriterErr = new Error(msg || `thread ${cleanThreadId} already has an active writer`);
          activeWriterErr.code = "CODEX_ACTIVE_WRITER";
          activeWriterErr.threadId = cleanThreadId;
          throw activeWriterErr;
        }
        // Thread may already be active in memory.
      }
    }

    let turnReadyResolve = null;
    const turnReadyPromise = new Promise((r) => {
      turnReadyResolve = r;
    });
    let settleResolve = null;
    const settlePromise = new Promise((r) => {
      settleResolve = r;
    });
    const run = {
      taskId: taskId || `codex_rpc_${Date.now()}`,
      threadId: resolvedThreadId,
      turnId: "",
      turnReadyResolve,
      turnReadyPromise,
      settleResolve,
      settlePromise,
      entry,
      store,
      diskLogger,
      outputText: "",
      hasStreamedDeltas: false,
      currentAgentItemId: "",
      currentAgentItemText: "",
      currentAgentItemHasDeltas: false,
      completedAgentMessages: [],
      settled: false,
    };
    activeRunsByTaskId.set(run.taskId, run);
    activeRunsByThreadId.set(resolvedThreadId, run);

    if (store && taskId) {
      store.updateTask(taskId, {
        sessionId: resolvedThreadId,
        pid: entry.rpc.pid || null,
        status: "working",
        statusMessage: `Codex app-server turn running (${resolvedThreadId.slice(0, 8)})`,
        transport: "codex_app_server",
        foregroundVisible: false,
        remoteStopSupported: true,
        ...(diskLogger?.logPath ? { logPath: diskLogger.logPath } : {}),
      });
    }

    try {
      const turnRes = await entry.rpc.request("turn/start", {
        threadId: resolvedThreadId,
        input: [{ type: "text", text: prompt }],
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(cleanEffort ? { effort: cleanEffort } : {}),
        ...(approvalPolicy ? { approvalPolicy: cleanApprovalPolicy } : {}),
        cwd: cleanCwd,
      });
      if (!run.turnId && turnRes?.turn?.id) {
        run.turnId = String(turnRes.turn.id);
        run.turnReadyResolve?.(run.turnId);
      }
    } catch (err) {
      finishRun(run, {
        status: "failed",
        statusMessage: err instanceof Error ? err.message : String(err),
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }

    return {
      sessionId: resolvedThreadId,
      turnId: run.turnId,
      pid: entry.rpc.pid || null,
      status: run.settled ? "completed" : "working",
      statusMessage: `Codex app-server session active (${resolvedThreadId.slice(0, 8)})`,
      delivered: true,
      transport: "codex_app_server",
      foregroundVisible: false,
      remoteStopSupported: true,
    };
  }

  async function steerTurn({ bin, prompt, cwd, threadId = "", taskId = "", store = null } = {}) {
    const cleanThreadId = String(threadId || "").trim();
    const existing = cleanThreadId ? activeRunsByThreadId.get(cleanThreadId) : null;
    if (!existing || existing.settled) {
      return { supported: false, reason: "no_active_codex_rpc_turn" };
    }
    return await runTurn({
      bin: bin || existing.entry?.bin || "codex",
      prompt,
      cwd,
      threadId: cleanThreadId,
      deliveryMode: "steer",
      taskId,
      store,
    });
  }

  function hasActiveSession(sessionId = "") {
    const clean = String(sessionId || "").trim();
    if (!clean) return false;
    const run = activeRunsByThreadId.get(clean);
    return Boolean(run && !run.settled);
  }

  function getSessionStatus(sessionId = "") {
    const clean = String(sessionId || "").trim();
    if (!clean) return { status: "idle", busy: false, waiting: false };
    for (const item of pendingApprovals.values()) {
      if (item.sessionId === clean) {
        return {
          status: "waiting",
          busy: true,
          waiting: true,
          taskId: item.taskId,
          reason: "codex app-server waiting approval",
        };
      }
    }
    const run = activeRunsByThreadId.get(clean);
    if (run && !run.settled) {
      return {
        status: "busy",
        busy: true,
        waiting: false,
        taskId: run.taskId,
        turnId: run.turnId,
        reason: "codex app-server turn active",
      };
    }
    return { status: "idle", busy: false, waiting: false };
  }

  function listActiveSessions() {
    const out = new Map();
    for (const run of activeRunsByThreadId.values()) {
      if (!run || run.settled || !run.threadId) continue;
      out.set(run.threadId, {
        sessionId: run.threadId,
        taskId: run.taskId,
        turnId: run.turnId || "",
        status: "running",
        running: true,
        waiting: false,
        pendingPermission: null,
        pendingQuestion: null,
      });
    }
    for (const item of pendingApprovals.values()) {
      if (!item?.sessionId) continue;
      out.set(item.sessionId, {
        sessionId: item.sessionId,
        taskId: item.taskId,
        turnId: activeRunsByThreadId.get(item.sessionId)?.turnId || "",
        status: "waiting",
        running: false,
        waiting: true,
        pendingPermission: item.pendingPermission || null,
        pendingQuestion: item.pendingQuestion || null,
      });
    }
    return out;
  }

  function respondToPermission({ taskId = "", sessionId = "", requestId = "", optionId = "", allow = false, cancelled = false, responses = null } = {}) {
    let pending = taskId ? pendingApprovals.get(taskId) : null;
    if (!pending && (sessionId || requestId)) {
      for (const item of pendingApprovals.values()) {
        if ((requestId && item.requestId === requestId) || (sessionId && item.sessionId === sessionId)) {
          pending = item;
          break;
        }
      }
    }
    if (!pending) return { ok: false, error: "No pending Codex app-server approval request." };
    pending.resolve({ allow, cancelled, optionId, responses });
    return { ok: true, taskId: pending.taskId, requestId: pending.requestId, allow: Boolean(allow) };
  }

  async function cancelTurn({ taskId = "", sessionId = "" } = {}, reason = "Cancelled by caller") {
    let run = taskId ? activeRunsByTaskId.get(taskId) : null;
    if (!run && sessionId) run = activeRunsByThreadId.get(sessionId) || null;
    const pending =
      (taskId ? pendingApprovals.get(taskId) : null) ||
      (sessionId ? Array.from(pendingApprovals.values()).find((p) => p.sessionId === sessionId) : null);
    if (pending) {
      pending.resolve({ allow: false, cancelled: true });
    }
    if (!run || run.settled) {
      return { ok: false, processKilled: false, remoteStopSupported: true };
    }
    if (run.threadId && run.turnId && run.entry && !run.entry.closed) {
      await run.entry.rpc.request("turn/interrupt", { threadId: run.threadId, turnId: run.turnId }).catch(() => {});
      if (!run.settled && run.settlePromise) {
        await Promise.race([run.settlePromise, new Promise((r) => setTimeout(r, 1500))]);
      }
    }
    finishRun(run, { status: "cancelled", statusMessage: reason });
    return { ok: true, processKilled: true, remoteStopSupported: true, transport: "codex_app_server" };
  }

  async function close() {
    closing = true;
    for (const pending of Array.from(pendingApprovals.values())) {
      pending.resolve({ allow: false, cancelled: true });
    }
    pendingApprovals.clear();
    for (const run of Array.from(activeRunsByTaskId.values())) {
      finishRun(run, { status: "cancelled", statusMessage: "Provider closed" });
    }
    const entries = Array.from(clients.values());
    clients.clear();
    pendingClients.clear();
    for (const e of entries) clearIdleTimer(e);
    await Promise.allSettled(entries.map((e) => e.rpc.close("Pool closed")));
  }

  return {
    setApprovalHandler,
    prewarm,
    runTurn,
    steerTurn,
    respondToPermission,
    cancelTurn,
    hasActiveTask(taskId) {
      return activeRunsByTaskId.has(taskId);
    },
    hasInitializedClient(bin) {
      const key = String(bin || "codex");
      const entry = clients.get(key);
      return Boolean(entry && !entry.closed && entry.initialized);
    },
    hasActiveSession,
    getSessionStatus,
    listActiveSessions,
    close,
  };
}
