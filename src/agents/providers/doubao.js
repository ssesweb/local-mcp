import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applyAvailabilityToProbe,
  evaluateEngineAvailability,
  inspectDoubaoAuth,
} from "../availability.js";
import { normalizeEffortToken, resolveEngineDispatchDefaults } from "../model-catalog.js";
import { resolveDoubaoPermissionArgs } from "../permission-modes.js";
import {
  exportDoubaoSessionViaCli,
  fetchDoubaoSessionsViaCli,
  findDoubaoSessionCwd,
  normalizeDoubaoConversationId,
  scanDoubaoSessions,
} from "../../ui/sessions/doubao.js";
import {
  createBinResolver,
  findBundledDoubaoCandidates,
  guardMacAppQuarantine,
  resolveCwdPath,
  resolveDoubaoDataDir,
} from "./bin-resolve.js";
import {
  createCliProcessCanceller,
  createCliProcessInspector,
  execCliCommand,
  spawnAsyncCli,
} from "./cli-runner.js";

export const DOUBAO_VALID_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function normalizeDoubaoEffort(raw) {
  const norm = normalizeEffortToken(raw);
  if (!norm) return "";
  if (norm === "off") return "none";
  if (norm === "ultra") return "max";
  return DOUBAO_VALID_EFFORTS.has(norm) ? norm : "";
}

export function parseDoubaoConversationId(rawId) {
  return normalizeDoubaoConversationId(rawId);
}

function sanitizePromptArg(rawPrompt) {
  const text = String(rawPrompt ?? "");
  // Doubao CLI treats literal "-p -" as reading the prompt from piped stdin.
  return text.trim() === "-" ? " -" : text;
}

export function checkDoubaoErrorText(rawText, state) {
  const text = String(rawText || "").trim();
  if (!text) return;
  if (
    /login_required|auth_unavailable|当前未登录|请运行\s*[`'"]?doubao login[`'"]?|not logged in|session expired/i.test(text)
  ) {
    state.abortError = "Doubao CLI is not logged in or session expired. Run `doubao login` first.";
    return;
  }
  if (/interaction_required|user input is required/i.test(text)) {
    state.abortError = `Doubao CLI requires interactive approval: ${text}`;
    return;
  }
  if (/invalid_arguments|not_found|message_too_long/i.test(text)) {
    state.abortError = text;
    return;
  }
  if (/\b429\b|rate[ _-]?limit|too many requests/i.test(text)) {
    state.rateLimitCount = (state.rateLimitCount || 0) + 1;
    if (state.rateLimitCount >= 3) {
      state.abortError = "Doubao CLI hit upstream rate limit (429).";
    }
  }
}

function extractResultText(resultField) {
  if (typeof resultField === "string") return resultField;
  if (resultField && typeof resultField === "object") {
    if (typeof resultField.content === "string") return resultField.content;
    if (typeof resultField.text === "string") return resultField.text;
  }
  return "";
}

/**
 * Parse a single JSONL or text line emitted by `doubao -p ... --output-format stream-json|json`.
 */
export function parseDoubaoLine(line, state, stream = "stdout") {
  const trimmed = String(line || "").trim();
  if (!trimmed) return;

  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      const sid = obj.session_id || obj.sessionId || obj.conversationId;
      if (sid !== undefined && sid !== null && String(sid).trim()) {
        state.sessionId = String(sid).trim();
      }

      if (obj.type === "system" && obj.subtype === "init") {
        return;
      }

      if (obj.type === "stream_event" && obj.event?.type === "content_block_delta") {
        const deltaText = obj.event?.delta?.text;
        if (typeof deltaText === "string" && deltaText.length > 0) {
          const msgId = String(obj.message_id || "");
          if (msgId && state._streamMsgId && state._streamMsgId !== msgId) {
            state._streamText = "";
          }
          state._streamMsgId = msgId;
          state._streamText = `${state._streamText || ""}${deltaText}`;
          state.finalMessage = state._streamText;
        }
        return;
      }

      if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
        const textParts = obj.message.content
          .filter((b) => b?.type === "text" && typeof b.text === "string" && b.text.length > 0)
          .map((b) => b.text);
        if (textParts.length > 0) {
          const combined = textParts.join("\n");
          state._streamMsgId = String(obj.message?.id || "");
          state._streamText = combined;
          state.finalMessage = combined;
        }
        return;
      }

      if (obj.type === "result") {
        if (obj.is_error === true || obj.subtype === "error_during_execution") {
          const errCode = String(obj.error?.code || "").trim();
          const firstErr = Array.isArray(obj.errors) && obj.errors.length > 0 ? String(obj.errors[0]) : "";
          const errSummary = firstErr || errCode || "Doubao CLI execution failed";
          checkDoubaoErrorText(errCode ? `${errCode}: ${errSummary}` : errSummary, state);
          if (!state.abortError) {
            state.abortError = errSummary;
          }
          return;
        }
        const text = extractResultText(obj.result);
        if (text) {
          state.finalMessage = text;
        }
        return;
      }

      if (obj.type === "session" && obj.session_id) {
        return;
      }

      if (obj.type === "error" || obj.error) {
        const errMsg =
          typeof obj.error === "string"
            ? obj.error
            : obj.error?.message || obj.error?.code || obj.message || JSON.stringify(obj.error || obj);
        checkDoubaoErrorText(errMsg, state);
        return;
      }
      return;
    } catch {
      // Fall through to plain-text error check.
    }
  }

  if (stream === "stderr" || /^(?:login_required|auth_unavailable|invalid_arguments|not_found|Error:)/i.test(trimmed)) {
    checkDoubaoErrorText(trimmed, state);
  }
}

export const DOUBAO_SESSION_LIST_TTL_MS = 30 * 60 * 1000;
const SESSION_LIST_CACHE_TTL_MS = DOUBAO_SESSION_LIST_TTL_MS;

export function createDoubaoAdapter({
  findBin: findBinOverride,
  spawnCli: spawnCliOverride,
  execCli: execCliOverride,
  authStatusFn,
  checkQuarantine,
  env: envOverride,
  homeDir: homeDirOverride,
  platform: platformOverride,
  acpManager = null,
  now: nowFn = () => Date.now(),
} = {}) {
  const effectiveEnv = envOverride || process.env;
  const effectiveHome = homeDirOverride || os.homedir();
  const effectivePlatform = platformOverride || os.platform();
  const resolveDoubaoBin = createBinResolver({
    findBinOverride,
    names: ["doubao"],
    extraCandidates: () =>
      findBundledDoubaoCandidates({
        platform: effectivePlatform,
        home: effectiveHome,
        env: effectiveEnv,
      }),
    env: effectiveEnv,
    home: effectiveHome,
  });
  const findBin = () => resolveDoubaoBin().path;
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;
  const runExecCli = typeof execCliOverride === "function" ? execCliOverride : execCliCommand;
  const hasCustomSpawn = typeof spawnCliOverride === "function";
  const hasCustomExec = typeof execCliOverride === "function";

  let cachedCliSessions = { at: 0, sessions: [] };
  let inflightListRefresh = null;

  const checkAuth = (bin, { skipLive = true } = {}) =>
    inspectDoubaoAuth({
      bin,
      home: effectiveHome,
      env: effectiveEnv,
      platform: effectivePlatform,
      authStatusFn,
      skipLiveAuthCommand: typeof authStatusFn === "function" ? false : skipLive,
    });

  const mergeSessionSources = (limit = 80) => {
    const bySid = new Map();
    const diskSessions = scanDoubaoSessions(effectiveHome, "", {
      env: effectiveEnv,
      platform: effectivePlatform,
    });
    for (const s of diskSessions) {
      if (s?.sessionId) bySid.set(s.sessionId, s);
    }
    for (const s of cachedCliSessions.sessions || []) {
      if (!s?.sessionId) continue;
      const prev = bySid.get(s.sessionId);
      bySid.set(
        s.sessionId,
        prev
          ? {
              ...prev,
              ...s,
              cwd: s.cwd || prev.cwd || "",
              title: s.title || prev.title || "",
              mtimeMs: Math.max(prev.mtimeMs || 0, s.mtimeMs || 0),
            }
          : s
      );
    }
    const acpSessions = acpManager ? acpManager.listKnownSessions({ engine: "doubao" }) : [];
    for (const s of acpSessions) {
      if (!s?.sessionId) continue;
      const convId = parseDoubaoConversationId(s.sessionId);
      const key = convId || s.sessionId;
      const prev = bySid.get(key);
      bySid.set(
        key,
        prev
          ? {
              ...prev,
              ...s,
              sessionId: key,
              cwd: s.cwd || prev.cwd || "",
              title: prev.title || s.title || "",
              mtimeMs: Math.max(prev.mtimeMs || 0, Date.parse(s.updatedAt || "") || 0),
            }
          : {
              ...s,
              sessionId: key,
              mtimeMs: Date.parse(s.updatedAt || "") || Date.now(),
            }
      );
    }
    return Array.from(bySid.values())
      .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))
      .slice(0, limit);
  };

  return {
    name: "doubao",
    supportsPush: true,
    usesCustomSpawnCli: hasCustomSpawn,
    async refreshProbe(opts = {}) {
      if (opts?.fast || (!hasCustomExec && (hasCustomSpawn || typeof findBinOverride === "function"))) {
        return;
      }
      const bin = findBin();
      if (!bin) return;
      const auth = checkAuth(bin, { skipLive: true });
      if (!auth?.loggedIn) return;
      if (inflightListRefresh) {
        return inflightListRefresh;
      }
      if (!opts?.force && cachedCliSessions.at > 0 && nowFn() - cachedCliSessions.at < SESSION_LIST_CACHE_TTL_MS) {
        return;
      }
      inflightListRefresh = (async () => {
        try {
          const res = await fetchDoubaoSessionsViaCli({
            bin,
            limit: 50,
            env: effectiveEnv,
            timeoutMs: 6000,
            execCli: runExecCli,
          });
          cachedCliSessions = { at: nowFn(), sessions: res.sessions || [] };
        } catch {
          cachedCliSessions = { at: nowFn(), sessions: cachedCliSessions.sessions || [] };
        } finally {
          inflightListRefresh = null;
        }
      })();
      return inflightListRefresh;
    },
    listSessions({ limit = 80 } = {}) {
      return mergeSessionSources(limit);
    },
    async exportSession(sessionId, { cwd } = {}) {
      const bin = findBin();
      if (!bin) return null;
      return await exportDoubaoSessionViaCli({
        bin,
        sessionId,
        cwd,
        env: effectiveEnv,
        execCli: runExecCli,
      });
    },
    resolveSessionCwd(sessionId) {
      const cleanSid = String(sessionId || "").trim();
      if (!cleanSid) return "";
      const convId = parseDoubaoConversationId(cleanSid);
      const cachedHit = (cachedCliSessions.sessions || []).find(
        (s) => s.sessionId === cleanSid || (convId && s.sessionId === convId)
      );
      if (cachedHit?.cwd) return cachedHit.cwd;
      return findDoubaoSessionCwd(effectiveHome, cleanSid, {
        env: effectiveEnv,
        platform: effectivePlatform,
      });
    },
    probe() {
      const binRes = resolveDoubaoBin();
      const bin = binRes.path;
      const dataDir = resolveDoubaoDataDir({
        platform: effectivePlatform,
        home: effectiveHome,
        env: effectiveEnv,
      });
      const doubaoAuth = bin ? checkAuth(bin, { skipLive: true }) : undefined;
      const cliReady = Boolean(bin && doubaoAuth?.loggedIn);
      const transport = bin ? "doubao_cli" : "none";
      const baseProbe = {
        engine: "doubao",
        label: "Doubao CLI",
        available: Boolean(bin),
        installed: Boolean(bin),
        running: false,
        cliInstalled: Boolean(bin),
        cliReady,
        desktopInstalled: false,
        desktopRunning: false,
        desktopExecutable: "",
        supportsPush: Boolean(bin),
        foregroundPush: false,
        queueSupported: false,
        bundledBin: Boolean(bin),
        windowDetected: false,
        transport,
        foregroundHint: cliReady
          ? "Background resume via doubao --resume (or ACP via doubao acp serve)"
          : "Install @bytedance/doubao-cli and run doubao login",
        executable: bin || "",
        dataDir: existsSync(dataDir) ? dataDir : "",
        detail: bin
          ? `Doubao CLI detected (${path.basename(bin)})`
          : "Doubao CLI not installed (npm install -g @bytedance/doubao-cli)",
      };
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: bin ? binRes.onPath : true,
        cliEntry: bin,
        home: effectiveHome,
        env: effectiveEnv,
        platform: effectivePlatform,
        doubaoAuth,
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },
    async dispatch({ prompt, cwd, model, effort = "", mode = "", taskId, store }) {
      const bin = findBin();
      if (!bin) {
        throw new Error("Doubao CLI is not installed on this machine (npm install -g @bytedance/doubao-cli).");
      }
      await guardMacAppQuarantine({ engine: "doubao", bin, checkQuarantine, allowCuaFallback: false });
      const targetCwd = resolveCwdPath(cwd);
      const { model: effectiveModel, effort: resolvedEffort } = resolveEngineDispatchDefaults("doubao", {
        model,
        effort,
        homeDir: effectiveHome,
        env: effectiveEnv,
        allowNativeFallback: true,
      });
      const args = [];
      if (targetCwd && existsSync(targetCwd)) {
        args.push("-C", targetCwd);
      }
      args.push("-p", sanitizePromptArg(prompt), "--output-format", "stream-json");
      if (effectiveModel) args.push("--model", effectiveModel);
      const cleanEffort = normalizeDoubaoEffort(resolvedEffort);
      if (cleanEffort) args.push("--effort", cleanEffort);
      args.push(...resolveDoubaoPermissionArgs(mode));

      const child = runSpawnCli({
        bin,
        args,
        cwd: targetCwd || cwd,
        env: { ...effectiveEnv, DOUBAO_CLI_NO_UPDATE_CHECK: "1" },
        taskId,
        store,
        parseLine: parseDoubaoLine,
        parseStderr: true,
      });
      return {
        pid: child.pid || null,
        status: "working",
        statusMessage: "Doubao CLI task started",
        remoteStopSupported: true,
        transport: "doubao_cli",
        foregroundVisible: false,
      };
    },
    async steer() {
      return { supported: false, reason: "doubao_cli_oneshot_no_steer" };
    },
    async pushMessage({ targetId = "", message, cwd, model, effort = "", mode = "", taskId, store }) {
      const bin = findBin();
      if (!bin) {
        throw new Error("Doubao CLI is not installed on this machine (npm install -g @bytedance/doubao-cli).");
      }
      await guardMacAppQuarantine({ engine: "doubao", bin, checkQuarantine, allowCuaFallback: false });
      const cleanTarget = String(targetId || "").trim();
      const convId = parseDoubaoConversationId(cleanTarget);
      if (cleanTarget && !convId) {
        throw new Error(
          `Doubao CLI --resume requires a numeric conversation ID (got '${cleanTarget}'). Use profile='acp' for ACP session IDs.`
        );
      }
      const effectiveCwd =
        resolveCwdPath(cwd) ||
        resolveCwdPath(cleanTarget ? this.resolveSessionCwd(cleanTarget) : "") ||
        cwd;

      const args = [];
      if (effectiveCwd && existsSync(effectiveCwd)) {
        args.push("-C", effectiveCwd);
      }
      if (convId) {
        args.push("--resume", convId);
      } else {
        args.push("-c");
      }
      args.push("-p", sanitizePromptArg(message), "--output-format", "stream-json");
      if (model) args.push("--model", model);
      const cleanEffort = normalizeDoubaoEffort(effort);
      if (cleanEffort) args.push("--effort", cleanEffort);
      args.push(...resolveDoubaoPermissionArgs(mode));

      const child = runSpawnCli({
        bin,
        args,
        cwd: effectiveCwd,
        env: { ...effectiveEnv, DOUBAO_CLI_NO_UPDATE_CHECK: "1" },
        taskId,
        store,
        parseLine: parseDoubaoLine,
        parseStderr: true,
      });
      return {
        delivered: true,
        transport: "doubao_cli",
        foregroundVisible: false,
        pid: child.pid || null,
      };
    },
    inspect: createCliProcessInspector("Doubao CLI process"),
    cancel: createCliProcessCanceller({ remoteStopFromPid: false }),
  };
}
