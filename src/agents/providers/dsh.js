import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import {
  applyAvailabilityToProbe,
  evaluateEngineAvailability,
  inspectDshAuth,
} from "../availability.js";
import { decompressZstdSync } from "../../core/zstd-utils.js";
import { pushViaCua, stopViaCua } from "../cua-push.js";
import { resolveEngineDispatchDefaults } from "../model-catalog.js";
import { resolveDshPermissionArgs } from "../permission-modes.js";
import { isPidAlive, killProcessTree } from "../process-utils.js";
import { detectQuotaSignal, formatQuotaSystemMessage } from "../quota-signal.js";
import { TERMINAL_TASK_STATUSES } from "../store.js";
import {
  ensureDshProjectRegistered,
  findMatchingDshWorkspaceId,
  normalizeProjectPathKey,
} from "../projects.js";
import {
  PLATFORM,
  createBinResolver,
  findBundledAppExecutable,
  findBundledDshCandidates,
  guardMacAppQuarantine,
  resolveCwdPath,
} from "./bin-resolve.js";
import { appendTaskLogEvent } from "../task-log.js";
import {
  createWindowProbeState,
  formatCuaDispatchResult,
  spawnAsyncCli,
} from "./cli-runner.js";

export function encodeBase64Url(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/g, "");
}

export function decodeBase64Url(value) {
  const str = String(value || "").trim();
  if (!/^[A-Za-z0-9_-]*$/.test(str) || str.length % 4 === 1) return null;
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const decoded = Buffer.from(str.replaceAll("-", "+").replaceAll("_", "/") + pad, "base64");
  return encodeBase64Url(decoded) === str ? decoded : null;
}

function dshEventFingerprint(record) {
  try {
    return createHash("sha256").update(JSON.stringify(record)).digest("hex");
  } catch {
    return "";
  }
}

function dshTextFingerprint(value) {
  const text = String(value || "").trim();
  return text ? createHash("sha256").update(text).digest("hex") : "";
}

function hashDshLiveStr(str) {
  let h = 2166136261;
  const clean = String(str || "");
  for (let i = 0; i < clean.length; i += 1) {
    h ^= clean.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${(h >>> 0).toString(36)}:${clean.length}`;
}

function computeDshLiveSig({ running, waiting, idle, pendingPermission, pendingQuestion, records }) {
  const permId = pendingPermission?.requestId || "";
  const askId = pendingQuestion?.requestId || "";
  const tail = Array.isArray(records) ? records.slice(-24) : [];
  const recSig = tail
    .map((r) => {
      if (!r || typeof r !== "object") return "";
      const tp = String(r.type || "");
      const tm = String(r.time || "");
      let rawJson = "";
      try {
        rawJson = JSON.stringify(r.data ?? "");
      } catch {
        rawJson = String(r.data ?? "");
      }
      return `${tp}:${tm}:${hashDshLiveStr(rawJson.slice(-256))}:${rawJson.length}`;
    })
    .join(",");
  return hashDshLiveStr(`${waiting ? 1 : 0}:${running ? 1 : 0}:${idle ? 1 : 0}:${permId}:${askId}|${recSig}`);
}

const DSH_EVENT_INITIAL_MAX_MESSAGES = 64;
const DSH_EVENT_WINDOW_STEPS = [128, 256, 512];
const DSH_EVENT_MAX_TOTAL_RECORDS = 8192;

function getDshEventSeq(record) {
  const seq = record?.event?.seq ?? record?.seq;
  return Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

function countDshDialogMessages(records) {
  let count = 0;
  for (const rec of records) {
    const type = rec?.event?.type || rec?.type;
    if (type === "user/message" || type === "assistant/message") count += 1;
  }
  return count;
}

async function readDshEventsForVerification(server, sessionId, task, runFetch) {
  const address = { kind: "session", sessionId };
  let initial;
  try {
    initial = await callDshRpc(
      server,
      "session/events",
      { request: { address, maxMessages: DSH_EVENT_INITIAL_MAX_MESSAGES } },
      runFetch
    );
  } catch {
    return null;
  }
  if (!Array.isArray(initial?.records)) return null;

  let records = initial.records;
  let pageCursor = Number.isSafeInteger(initial.cursor) && initial.cursor >= 0 ? initial.cursor : null;
  let hasMore = initial.hasMore;
  let prevBudget = DSH_EVENT_INITIAL_MAX_MESSAGES;

  for (const stepBudget of DSH_EVENT_WINDOW_STEPS) {
    const failureInfo = inspectVerifiedDshTurnFailure(records, task);
    const summary = failureInfo.failed ? "" : extractDshNewReply(records, task);
    if (failureInfo.failed || summary) {
      return { records, failureInfo, summary };
    }
    if (hasMore === false || records.length >= DSH_EVENT_MAX_TOTAL_RECORDS) {
      return { records, failureInfo, summary };
    }
    const shouldTryBackward = hasMore === true;
    const shouldTryProgressive = hasMore === undefined && countDshDialogMessages(records) >= prevBudget;
    if (!shouldTryBackward && !shouldTryProgressive) {
      return { records, failureInfo, summary };
    }

    const oldestSeq = records.length > 0 ? getDshEventSeq(records[0]) : null;
    const canUseBeforeSeq = shouldTryBackward && pageCursor !== null && oldestSeq !== null && oldestSeq > 0;
    let nextPage;
    try {
      const request = canUseBeforeSeq
        ? { address, throughSeq: pageCursor, beforeSeq: oldestSeq, maxMessages: stepBudget }
        : { address, maxMessages: stepBudget };
      nextPage = await callDshRpc(server, "session/events", { request }, runFetch);
    } catch {
      return null;
    }
    if (!Array.isArray(nextPage?.records)) return null;

    if (canUseBeforeSeq) {
      const older = nextPage.records.filter((rec) => {
        const seq = getDshEventSeq(rec);
        return seq !== null && seq < oldestSeq;
      });
      if (older.length === 0) {
        return { records, failureInfo, summary };
      }
      const newOldest = getDshEventSeq(older[0]);
      if (newOldest === null || newOldest >= oldestSeq) {
        return { records, failureInfo, summary };
      }
      records = [...older, ...records];
      hasMore = nextPage.hasMore;
      prevBudget = stepBudget;
    } else {
      if (nextPage.records.length <= records.length) {
        return { records, failureInfo, summary };
      }
      records = nextPage.records;
      hasMore = nextPage.hasMore;
      if (Number.isSafeInteger(nextPage.cursor) && nextPage.cursor >= 0) {
        pageCursor = nextPage.cursor;
      }
      prevBudget = stepBudget;
    }
  }

  const failureInfo = inspectVerifiedDshTurnFailure(records, task);
  const summary = failureInfo.failed ? "" : extractDshNewReply(records, task);
  return { records, failureInfo, summary };
}

async function captureDshEventBaseline(server, sessionId, prompt, runFetch) {
  const dshExpectedUserHash = dshTextFingerprint(prompt);
  try {
    const page = await callDshRpc(server, "session/events", {
      request: { address: { kind: "session", sessionId }, maxMessages: DSH_EVENT_INITIAL_MAX_MESSAGES },
    }, runFetch);
    if (!Array.isArray(page?.records)) return { dshBaselineKnown: false, dshBaselineHashes: [], dshExpectedUserHash };
    if (page.hasMore === true && page.records.length === 0) {
      return { dshBaselineKnown: false, dshBaselineHashes: [], dshExpectedUserHash };
    }
    const hashes = page.records.map(dshEventFingerprint);
    if (hashes.some((hash) => !hash)) return { dshBaselineKnown: false, dshBaselineHashes: [], dshExpectedUserHash };
    return { dshBaselineKnown: true, dshBaselineHashes: hashes, dshExpectedUserHash };
  } catch {
    return { dshBaselineKnown: false, dshBaselineHashes: [], dshExpectedUserHash };
  }
}

/**
 * Direct HTTP adapter compatibility note (R06 fail-closed contract):
 * DSH HTTP dispatch/pushMessage/steer require a valid persistent `taskId` and
 * `store` (`getTask`/`updateTask`) so the pre-send baseline and `dshRequestId`
 * are saved and read back before `session/prompt` is called. Direct callers
 * without `taskId`/`store` fail closed with `issue: "delivery_persistence_failed"`
 * before any prompt is transmitted.
 */
function persistDshBaseline(store, taskId, baseline, sessionId) {
  try {
    if (!taskId) throw new Error("Task identifier unavailable");
    if (typeof store?.updateTask !== "function" || typeof store?.getTask !== "function") throw new Error("Task store unavailable");
    const current = store.getTask(taskId);
    if (!current || current.taskId !== taskId || TERMINAL_TASK_STATUSES.has(current.status)) throw new Error("Task missing or finished");
    const written = store.updateTask(taskId, { ...baseline, sessionId, transport: "dsh_http" });
    const saved = store.getTask(taskId);
    const matches = (record) => record && record.taskId === taskId && !TERMINAL_TASK_STATUSES.has(record.status) &&
      record.sessionId === sessionId && record.transport === "dsh_http" && record.dshRequestId === baseline.dshRequestId &&
      record.dshBaselineKnown === baseline.dshBaselineKnown && record.dshExpectedUserHash === baseline.dshExpectedUserHash &&
      Array.isArray(record.dshBaselineHashes) && JSON.stringify(record.dshBaselineHashes) === JSON.stringify(baseline.dshBaselineHashes);
    if (!matches(written) || !matches(saved)) {
      throw new Error("Task delivery state could not be verified");
    }
  } catch (cause) {
    const error = new Error("Unable to persist DSH delivery state; message was not sent.");
    error.issue = "delivery_persistence_failed";
    error.cause = cause;
    throw error;
  }
}

export function extractDshNewReply(records, task) {
  if (!task?.dshBaselineKnown || !task?.dshExpectedUserHash || !task?.dshRequestId || !Array.isArray(task.dshBaselineHashes) || !Array.isArray(records)) return "";
  const baseline = new Set(task.dshBaselineHashes);
  const eventType = (rec) => rec?.event?.type || rec?.type;
  const eventMessage = (rec) => {
    const type = eventType(rec);
    const data = rec?.event?.data || rec?.data;
    return rec?.message || data?.message || (type === "user/message" && data ? data : rec);
  };
  const isContextMessage = (msg) => ["agent-instructions", "runtime-context", "skill-catalog", "time-context"].includes(String(msg?.source?.kind || ""));
  const messageText = (msg) => typeof msg?.content === "string" ? msg.content : (Array.isArray(msg?.content) ? msg.content : []).filter((part) => part?.type === "text" && part?.text).map((part) => part.text).join("\n");
  if (records.some((rec) => eventType(rec) === "turn/start")) {
    let matchingReply = null;
    for (let start = 0; start < records.length; start += 1) {
      if (eventType(records[start]) !== "turn/start") continue;
      let end = start + 1;
      while (end < records.length && eventType(records[end]) !== "turn/start") end += 1;
      const users = [];
      for (let i = start + 1; i < end; i += 1) {
        const msg = eventMessage(records[i]);
        if ((msg?.role === "user" || eventType(records[i]) === "user/message") && !isContextMessage(msg)) users.push({ index: i, msg });
      }
      const matching = users.filter(({ msg }) => msg?.source?.rpcId === task.dshRequestId);
      if (matching.length > 0) {
        if (matchingReply !== null || matching.length !== 1 || users.length !== 1) return "";
        const { index, msg } = matching[0];
        if (dshTextFingerprint(messageText(msg)) !== task.dshExpectedUserHash) return "";
        if (baseline.size > 0 && !records.slice(0, index).some((rec) => baseline.has(dshEventFingerprint(rec)))) return "";
        let reply = "";
        for (let i = index + 1; i < end; i += 1) {
          const msg = eventMessage(records[i]);
          if (msg?.role === "assistant" || eventType(records[i]) === "assistant/message") {
            const text = messageText(msg).trim();
            if (text) reply = text.slice(0, 1200);
          }
        }
        matchingReply = reply;
      }
      start = end - 1;
    }
    return matchingReply || "";
  }
  let candidate = "";
  let matchedUser = false;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    const fingerprint = dshEventFingerprint(rec);
    if (!fingerprint) return "";
    if (baseline.has(fingerprint)) {
      return matchedUser ? candidate : "";
    }
    const evtType = rec?.event?.type || rec?.type;
    const evtData = rec?.event?.data || rec?.data;
    const msg = rec?.message || evtData?.message || (evtType === "user/message" && evtData ? evtData : rec);
    if (msg?.role === "user" || evtType === "user/message") {
      if (isContextMessage(msg)) continue;
      const parts = Array.isArray(msg?.content) ? msg.content : [];
      const userText = typeof msg?.content === "string" ? msg.content : parts.filter((p) => p?.type === "text" && p?.text).map((p) => p.text).join("\n");
      if (matchedUser || msg?.source?.rpcId !== task.dshRequestId || dshTextFingerprint(userText) !== task.dshExpectedUserHash) return "";
      matchedUser = true;
      continue;
    }
    if (!matchedUser && !candidate && (msg?.role === "assistant" || evtType === "assistant/message")) {
      const parts = Array.isArray(msg?.content) ? msg.content : [];
      const textPart = typeof msg?.content === "string"
        ? msg.content.trim()
        : parts.filter((p) => p?.type === "text" && p?.text).map((p) => p.text).join("\n").trim();
      if (textPart) candidate = textPart.slice(0, 1200);
    }
  }
  // A successfully captured empty history has no anchor to encounter.
  return task.dshBaselineHashes.length === 0 && matchedUser ? candidate : "";
}

function inspectVerifiedDshTurnFailure(records, task) {
  if (!task?.dshBaselineKnown || !task?.dshRequestId || !task?.dshExpectedUserHash || !Array.isArray(task.dshBaselineHashes) || !Array.isArray(records)) {
    return { failed: false, errorPayload: null };
  }
  const baseline = new Set(task.dshBaselineHashes);
  const typeOf = (record) => record?.event?.type || record?.type;
  const dataOf = (record) => record?.event?.data || record?.data || {};
  let matchedFailure = null;
  let errorPayload = null;
  for (let start = 0; start < records.length; start += 1) {
    if (typeOf(records[start]) !== "turn/start") continue;
    let end = start + 1;
    while (end < records.length && typeOf(records[end]) !== "turn/start") end += 1;
    const users = [];
    for (let i = start + 1; i < end; i += 1) {
      const data = dataOf(records[i]);
      const message = records[i]?.message || data.message || data;
      const sourceKind = String(message?.source?.kind || "");
      if ((typeOf(records[i]) === "user/message" || message?.role === "user") && !["agent-instructions", "runtime-context", "skill-catalog", "time-context"].includes(sourceKind)) users.push({ index: i, message });
    }
    if (users.length === 1 && users[0].message?.source?.rpcId === task.dshRequestId) {
      if (matchedFailure !== null) return { failed: false, errorPayload: null };
      const { index, message } = users[0];
      const content = typeof message.content === "string" ? message.content : (Array.isArray(message.content) ? message.content : []).filter((part) => part?.type === "text" && part?.text).map((part) => part.text).join("\n");
      if (dshTextFingerprint(content) !== task.dshExpectedUserHash || baseline.has(dshEventFingerprint(records[index]))) return { failed: false, errorPayload: null };
      if (baseline.size > 0 && !records.slice(0, index).some((record) => baseline.has(dshEventFingerprint(record)))) return { failed: false, errorPayload: null };
      const turnSlice = records.slice(index + 1, end);
      const endErrRecord = turnSlice.find((record) => typeOf(record) === "turn/end" && dataOf(record)?.reason?.kind === "error");
      matchedFailure = Boolean(endErrRecord);
      if (matchedFailure) {
        const endData = dataOf(endErrRecord);
        const turnErrRecord = turnSlice.find((record) => /^(?:error|turn\/error)$/i.test(String(typeOf(record) || "")));
        errorPayload = endData?.error || endData?.reason || (turnErrRecord ? dataOf(turnErrRecord) : null) || endData;
      }
    }
    start = end - 1;
  }
  return { failed: matchedFailure === true, errorPayload };
}

function hasVerifiedDshTurnFailure(records, task) {
  return inspectVerifiedDshTurnFailure(records, task).failed;
}

function wrapDshHttpRpcFailure(err, { actionLabel = "dispatch", promptAttempted = false, model = "", taskId = null, store = null, explicitCuaFallbackOnHttpError = false } = {}) {
  const dshHttpError = err instanceof Error ? err : new Error(String(err || "DSH HTTP RPC failed."));
  if (taskId && store?.appendTaskOutput) {
    try { store.appendTaskOutput(taskId, `[dsh_http] ${actionLabel} RPC failed: ${dshHttpError.message}\n`); } catch {}
  }
  const quota = detectQuotaSignal(dshHttpError.message, { engine: "dsh", model, errorContext: true, nowMs: Date.now() });
  const quotaMsg = quota ? formatQuotaSystemMessage(quota) : "";
  if (quotaMsg && taskId && store?.appendTaskOutput) {
    try { store.appendTaskOutput(taskId, `\n[system] ${quotaMsg}\n`); } catch {}
  }
  if (!explicitCuaFallbackOnHttpError || dshHttpError.issue === "delivery_persistence_failed" || promptAttempted || quota) {
    const wrapped = new Error(quotaMsg && !promptAttempted ? quotaMsg : `DSH HTTP RPC failed: ${dshHttpError.message}`);
    wrapped.code = "DSH_HTTP_RPC_FAILED";
    wrapped.cause = dshHttpError;
    if (quota) wrapped.quota = quota;
    if (dshHttpError.issue === "delivery_persistence_failed") {
      wrapped.issue = dshHttpError.issue;
    } else if (promptAttempted) {
      wrapped.issue = "delivery_outcome_unknown";
      wrapped.nextStep = "Check the target session before retrying; the message may already be delivered.";
    } else if (quota) {
      wrapped.issue = "quota_exhausted";
      wrapped.nextStep = "请更换模型或等待恢复后重试。";
    }
    throw wrapped;
  }
  return dshHttpError;
}

export function resolveDshHome(dshHomeOverride, { env = process.env, home = os.homedir() } = {}) {
  return String(dshHomeOverride || env?.DSH_HOME || path.join(home, ".dsh")).trim();
}

export function readDshBrowserSessionSecret(dshHomeOverride) {
  const credPath = path.join(resolveDshHome(dshHomeOverride), ".credentials.yaml");
  if (!existsSync(credPath)) return null;
  try {
    const raw = readFileSync(credPath, "utf8");
    const marker = "client-connection/browser-session";
    const idx = raw.indexOf(marker);
    if (idx === -1) return null;
    const block = raw.slice(idx, idx + 500);
    const lines = block.split(/\r?\n/);
    let inPayload = false;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\s{2}[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\s*:/.test(line) || /^[A-Za-z0-9_.-]+\s*:/.test(line)) {
        break;
      }
      if (/^\s+payload\s*:/.test(line)) {
        inPayload = true;
        continue;
      }
      if (inPayload || /^\s+secret\s*:/.test(line)) {
        const m = line.match(/^\s+secret\s*:\s*["']?([A-Za-z0-9_-]{32,})["']?\s*(?:#.*)?$/);
        if (m) {
          const decoded = decodeBase64Url(m[1]);
          if (decoded && decoded.byteLength === 32) return decoded;
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

const DSH_COOKIE_CACHE = new Map();
const DSH_COOKIE_TTL_MS = 3600_000;
const DSH_COOKIE_REFRESH_MARGIN_MS = 5 * 60_000;

// The probe RPC must stay cheap regardless of how many sessions DSH holds, so it never
// enumerates `session/list` (which scales with the session count) unless the host build
// has no `workspace/list`. A slow probe is retried once instead of being swallowed.
const DSH_PROBE_METHOD = "workspace/list";
const DSH_PROBE_FALLBACK_METHOD = "session/list";
const DSH_PROBE_DEFAULT_TIMEOUT_MS = 2500;
const DSH_PROBE_POSITIVE_TTL_MS = 5000;
const DSH_PROBE_FAILURE_TTL_MS = 2000;
const DSH_PROBE_MISS_TTL_MS = 5000;

function getDshCookieCacheKey(authority, secretBuf) {
  const secretHash = createHash("sha256").update(secretBuf).digest("hex");
  return `${authority}\0${secretHash}`;
}

export function mintDshAuthCookie(authority, secretBuf, nowMs = Date.now()) {
  if (!authority || !Buffer.isBuffer(secretBuf) || secretBuf.byteLength !== 32) return "";
  const effectiveNow = Math.floor(nowMs);
  const cacheKey = getDshCookieCacheKey(authority, secretBuf);
  const cached = DSH_COOKIE_CACHE.get(cacheKey);
  if (
    cached &&
    effectiveNow >= cached.issuedAt &&
    effectiveNow < cached.expiresAt - DSH_COOKIE_REFRESH_MARGIN_MS
  ) {
    return cached.cookie;
  }
  const cookieName = `dsh-auth-${encodeBase64Url(createHash("sha256").update(authority).digest())}`;
  const issuedAt = Math.max(0, effectiveNow - 1000);
  const expiresAt = issuedAt + DSH_COOKIE_TTL_MS;
  const body = encodeBase64Url(
    Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), "utf8")
  );
  const sig = encodeBase64Url(createHmac("sha256", secretBuf).update(body).digest());
  const cookie = `${cookieName}=v1.${body}.${sig}`;
  if (DSH_COOKIE_CACHE.size > 32) DSH_COOKIE_CACHE.clear();
  DSH_COOKIE_CACHE.set(cacheKey, { cookie, issuedAt, expiresAt });
  return cookie;
}

const execProbe = promisify(execFile);

export async function discoverDshLoopbackUrls() {
  const urls = [];
  try {
    if (PLATFORM === "win32") {
      const { stdout: taskOut } = await execProbe(
        "tasklist",
        ["/fi", "imagename eq DeepSeek Harness.exe", "/fo", "csv", "/nh"],
        { encoding: "utf8", timeout: 2000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
      );
      const pids = new Set();
      for (const line of String(taskOut || "").split(/\r?\n/)) {
        const m = line.match(/^"[^"]+","(\d+)"/);
        if (m) pids.add(m[1]);
      }
      if (pids.size === 0) return [];
      const { stdout: netOut } = await execProbe("netstat", ["-ano", "-p", "tcp"], {
        encoding: "utf8",
        timeout: 2000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of String(netOut || "").split(/\r?\n/)) {
        const m = line.trim().match(/^TCP\s+(127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i);
        if (m && pids.has(m[3])) {
          urls.push(`http://127.0.0.1:${m[2]}`);
        }
      }
    } else {
      const { stdout: lsofOut } = await execProbe("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      for (const line of String(lsofOut || "").split(/\r?\n/)) {
        if (!/deepseek|dsh/i.test(line)) continue;
        const m = line.match(/(?:127\.0\.0\.1|localhost|\[::1\]|\*):(\d+)\s+\(LISTEN\)/i);
        if (m) {
          urls.push(`http://127.0.0.1:${m[1]}`);
        }
      }
    }
  } catch {
    return [];
  }
  return Array.from(new Set(urls));
}

export function findDshSessionCanonicalId(targetId, dshHome, liveItems = []) {
  const clean = String(targetId || "").trim();
  if (!clean) return "";
  if (Array.isArray(liveItems) && liveItems.length > 0) {
    const matched = liveItems.find(
      (item) =>
        item?.sessionId === clean ||
        item?.sessionId === `session-${clean}` ||
        `session-${item?.sessionId}` === clean
    );
    if (matched?.sessionId) return String(matched.sessionId);
  }
  if (clean.startsWith("session-")) return clean;
  const sessRoot = path.join(resolveDshHome(dshHome), "sessions");
  if (!existsSync(sessRoot)) return clean;
  try {
    for (const wsSlug of readdirSync(sessRoot)) {
      const wsDir = path.join(sessRoot, wsSlug);
      if (existsSync(path.join(wsDir, clean, "session.v4.jsonl.zstd"))) {
        return clean;
      }
      const prefixed = `session-${clean}`;
      if (existsSync(path.join(wsDir, prefixed, "session.v4.jsonl.zstd"))) {
        return prefixed;
      }
    }
  } catch {
    // Ignore filesystem scan errors.
  }
  return clean;
}

const DSH_PRESET_UNSUPPORTED_RE = /one-shot runner does not compose/i;
const DSH_PRESET_NAME_RE = /runs under agent preset "([^"]+)"/i;
const DSH_PRESET_SESSION_RE = /session "([^"]+)" runs under agent preset/i;

function formatDshDesktopRequiredMessage(preset = "", sessionId = "") {
  const cleanPreset = String(preset || "").trim();
  const cleanSid = String(sessionId || "").trim();
  const target = cleanSid ? `DSH session "${cleanSid}"` : "This DSH session";
  const presetDesc = cleanPreset ? `agent preset "${cleanPreset}"` : "a Desktop-only agent preset";
  return `${target} uses ${presetDesc}, which the headless CLI one-shot runner does not compose. Open or reconnect DeepSeek Harness Desktop to continue this session.`;
}

function createDshDesktopRequiredError(preset = "", sessionId = "") {
  const err = new Error(formatDshDesktopRequiredMessage(preset, sessionId));
  err.code = "DSH_DESKTOP_REQUIRED";
  err.issue = "dsh_desktop_required";
  if (preset) err.agentPreset = preset;
  err.nextStep = "Open or reconnect DeepSeek Harness Desktop and retry sending to this session.";
  return err;
}

function applyDshPresetError(rawText, state) {
  const text = String(rawText || "").trim();
  if (!text || !DSH_PRESET_UNSUPPORTED_RE.test(text)) return false;
  const preset = text.match(DSH_PRESET_NAME_RE)?.[1] || "";
  const sid = text.match(DSH_PRESET_SESSION_RE)?.[1] || state.sessionId || "";
  state.errorMessage = formatDshDesktopRequiredMessage(preset, sid);
  state.errorIssue = "dsh_desktop_required";
  return true;
}

function resolveDshSessionMeta(sessionId, dshHome, { includePreset = false } = {}) {
  const canonical = findDshSessionCanonicalId(sessionId, dshHome, []);
  if (!canonical) return { cwd: "", agentPreset: "" };
  const root = resolveDshHome(dshHome);
  const cacheRoot = path.join(root, "storages", "session_projcache", "sessions");
  let cwd = "";
  let agentPreset = "";
  for (const name of [`${canonical}.json`, `${String(sessionId || "").trim()}.json`]) {
    if (!name || name === ".json") continue;
    const cacheFile = path.join(cacheRoot, name);
    if (!existsSync(cacheFile)) continue;
    try {
      const meta = JSON.parse(readFileSync(cacheFile, "utf8"));
      if (!cwd) {
        const cachedCwd = String(meta?.record?.identity?.cwd || "").trim();
        if (cachedCwd) cwd = cachedCwd.replace(/^\\\\\?\\/, "");
      }
      if (includePreset && !agentPreset) {
        const cachedPreset = meta?.record?.rows?.agentPreset?.val;
        if (typeof cachedPreset === "string" && cachedPreset.trim()) {
          agentPreset = cachedPreset.trim();
        }
      }
      if (cwd && (!includePreset || agentPreset)) {
        return { cwd, agentPreset };
      }
    } catch {}
  }
  const sessRoot = path.join(root, "sessions");
  if (!existsSync(sessRoot) || typeof zlib.zstdDecompressSync !== "function") {
    return { cwd, agentPreset };
  }
  try {
    for (const wsSlug of readdirSync(sessRoot)) {
      const zf = path.join(sessRoot, wsSlug, canonical, "session.v4.jsonl.zstd");
      if (!existsSync(zf)) continue;
      const raw = decompressZstdSync(readFileSync(zf), { maxOutputLength: 8 * 1024 * 1024 }).toString("utf8");
      const lines = includePreset ? raw.split(/\r?\n/) : raw.split(/\r?\n/, 1);
      const firstLine = lines[0];
      if (!firstLine) continue;
      const header = JSON.parse(firstLine);
      if (!cwd && header?.cwd) cwd = String(header.cwd).replace(/^\\\\\?\\/, "");
      if (includePreset && !agentPreset) {
        if (typeof header?.agentPreset === "string" && header.agentPreset.trim()) {
          agentPreset = header.agentPreset.trim();
        }
        for (let i = 1; i < lines.length; i += 1) {
          const line = lines[i];
          if (!line || !line.includes("agent-preset/selected")) continue;
          try {
            const ev = JSON.parse(line);
            if (ev?.type === "agent-preset/selected" && typeof ev?.data?.agentPreset === "string" && ev.data.agentPreset.trim()) {
              agentPreset = ev.data.agentPreset.trim();
            }
          } catch {}
        }
      }
      break;
    }
  } catch {}
  return { cwd, agentPreset };
}

function resolveDshSessionCwd(sessionId, dshHome) {
  return resolveDshSessionMeta(sessionId, dshHome, { includePreset: false }).cwd;
}

function isDshRpcTimeout(err) {
  return err?.name === "AbortError" || err?.code === "ABORT_ERR" || err?.dshRpcTimeout === true;
}

export async function callDshRpc(server, method, args, runFetch, { timeoutMs = 8000 } = {}) {
  const canMint = !server.cookie && Buffer.isBuffer(server.secret) && server.secret.byteLength === 32 && Boolean(server.authority);
  const cacheKey = canMint ? getDshCookieCacheKey(server.authority, server.secret) : "";
  const existingCached = cacheKey ? DSH_COOKIE_CACHE.get(cacheKey) || null : null;
  const nowMs = Date.now();
  const usedCachedCookie = Boolean(
    existingCached &&
      nowMs >= existingCached.issuedAt &&
      nowMs < existingCached.expiresAt - DSH_COOKIE_REFRESH_MARGIN_MS
  );
  const initialCookie =
    server.cookie || (canMint ? mintDshAuthCookie(server.authority, server.secret, nowMs) : "");

  const sendOnce = async (cookie) => {
    const headers = {
      "content-type": "application/json",
      accept: "application/json",
      host: server.authority,
      ...(cookie ? { cookie } : {}),
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await runFetch(`${server.baseUrl}/api/${method}`, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          type: "client-request",
          rpcId: randomUUID(),
          method,
          payload: { args },
        }),
      });
    } catch (err) {
      if (!isDshRpcTimeout(err)) throw err;
      const timeoutError = new Error(`DSH HTTP RPC ${method} timed out after ${timeoutMs}ms`);
      timeoutError.code = "DSH_RPC_TIMEOUT";
      timeoutError.dshRpcTimeout = true;
      timeoutError.cause = err;
      throw timeoutError;
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await sendOnce(initialCookie);
  if ((res.status === 401 || res.status === 403) && cacheKey) {
    DSH_COOKIE_CACHE.delete(cacheKey);
    if (usedCachedCookie && method !== "session/prompt") {
      const retryNow = Math.max(Date.now(), (existingCached?.issuedAt || 0) + 1001);
      const freshCookie = mintDshAuthCookie(server.authority, server.secret, retryNow);
      res = await sendOnce(freshCookie);
      if (res.status === 401 || res.status === 403) {
        DSH_COOKIE_CACHE.delete(cacheKey);
      }
    }
  }
  if (!res.ok) {
    throw new Error(`DSH HTTP RPC ${method} returned HTTP ${res.status}`);
  }
  const json = await res.json().catch(() => null);
  if (!json || json.type !== "server-response" || !json.result) {
    throw new Error(`DSH HTTP RPC ${method} returned invalid envelope`);
  }
  if (!json.result.ok) {
    const code = json.result.error?.code || "dsh/rpc-error";
    const msg = json.result.error?.message || "DSH RPC failed";
    const error = new Error(`${code}: ${msg}`);
    error.dshRpcCode = code;
    throw error;
  }
  return json.result.value;
}

async function resolveOrCreateDshWorkspace(server, targetCwd, dshHome, runFetch) {
  const wsListRes = await callDshRpc(server, "workspace/list", { _request: {} }, runFetch).catch(() => null);
  const remoteWorkspaces = Array.isArray(wsListRes?.items)
    ? wsListRes.items
    : Array.isArray(wsListRes?.workspaces)
    ? wsListRes.workspaces
    : [];
  const existingId = findMatchingDshWorkspaceId(targetCwd, {
    dshHome,
    remoteWorkspaces,
  });
  if (existingId) {
    return { workspaceId: existingId, alreadyPresent: true, updated: false };
  }
  const wsRes = await callDshRpc(server, "workspace/create", { request: { path: targetCwd } }, runFetch).catch(() => null);
  const createdId = String(wsRes?.workspace?.workspaceId || "").trim();
  return { workspaceId: createdId, alreadyPresent: false, updated: Boolean(createdId) };
}

const DSH_HEADLESS_CREDS_PATCH_CONTENT = [
  "- id: credentials",
  "  disabled: false",
  "  config:",
  "    watch: false",
  "",
].join("\n");

export function resolveDshHeadlessCredsPatchArgs(dshHome, { skip = false } = {}) {
  if (skip) return [];
  const credPath = path.join(resolveDshHome(dshHome), ".credentials.yaml");
  if (!existsSync(credPath)) return [];
  try {
    const patchDir = path.join(os.tmpdir(), "localmcp-dsh-patches");
    mkdirSync(patchDir, { recursive: true });
    const patchPath = path.join(patchDir, "headless-creds.patch.yml");
    let current = "";
    try {
      current = readFileSync(patchPath, "utf8");
    } catch {}
    if (current !== DSH_HEADLESS_CREDS_PATCH_CONTENT) {
      writeFileSync(patchPath, DSH_HEADLESS_CREDS_PATCH_CONTENT, "utf8");
    }
    return ["--patch", patchPath];
  } catch {
    return [];
  }
}

function extractDshReasonError(reason) {
  if (!reason || typeof reason !== "object" || reason.kind !== "error") return "";
  const errObj = reason.error && typeof reason.error === "object" ? reason.error : reason;
  const code = typeof errObj.code === "string" ? errObj.code.trim() : "";
  const msg = typeof errObj.message === "string" ? errObj.message.trim() : "";
  if (code && msg) return `${code}: ${msg}`;
  return msg || code || "DSH turn failed";
}

export function parseDshLine(line, state, stream = "stdout") {
  const rawLine = String(line || "").trim();
  if (!rawLine) return;
  try {
    const obj = JSON.parse(rawLine);
    const sid = obj.session_id || obj.sessionId || obj.id;
    if (typeof sid === "string" && sid.trim()) state.sessionId = sid.trim();
    if (obj.type === "error") {
      const errText = String(obj.error?.message || obj.message || obj.error || "").trim();
      if (errText && !applyDshPresetError(errText, state)) {
        state.errorMessage = errText;
      }
      return;
    }
    if (obj.type === "status") {
      if (obj.phase === "turn_end") {
        const errText = extractDshReasonError(obj.reason);
        if (errText && !applyDshPresetError(errText, state)) {
          state.errorMessage = errText;
        }
      }
      return;
    }
    if (obj.type === "final") {
      const errText = extractDshReasonError(obj.reason);
      if (errText) {
        if (!applyDshPresetError(errText, state)) {
          state.errorMessage = errText;
        }
        return;
      }
      if (typeof obj.text === "string" && obj.text) {
        state.finalMessage = obj.text;
      }
      return;
    }
    if (obj.type === "tool_call" || obj.type === "tool_result" || obj.type === "thinking" || obj.type === "session") {
      return;
    }
    if (stream === "stderr") return;
    if (typeof obj.result === "string" && obj.result) {
      state.finalMessage = obj.result;
    } else if (typeof obj.content === "string" && obj.content) {
      state.finalMessage = obj.content;
    } else if (typeof obj.text === "string" && obj.text) {
      state.finalMessage = obj.text;
    } else if (typeof obj.message === "string" && obj.message) {
      state.finalMessage = obj.message;
    }
  } catch {
    applyDshPresetError(rawLine, state);
  }
}

function buildDshApprovalRequest(pendingList = [], records = []) {
  const first = pendingList[0];
  const obj = first && typeof first === "object" ? first : null;
  let requestId = String(obj?.requestId || obj?.id || obj?.approvalId || obj?.callId || "").trim();
  let toolName = String(obj?.toolName || obj?.tool || obj?.name || "").trim();
  let command = String(obj?.command || obj?.cmd || obj?.arguments?.command || obj?.arguments?.CommandLine || "").trim();
  let reason = String(obj?.reason || obj?.message || obj?.prompt || obj?.question || obj?.title || "").trim();
  const options = Array.isArray(obj?.options)
    ? obj.options.map((o) => (typeof o === "string" ? o : String(o?.optionId || o?.id || o?.label || ""))).filter(Boolean)
    : [];

  if (Array.isArray(records) && (!requestId || !toolName || !command || !reason)) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      const evtType = rec?.event?.type || rec?.type;
      const evtData = rec?.event?.data || rec?.data;
      if (evtType === "approval/asked" && evtData) {
        if (!requestId) requestId = String(evtData.id || evtData.callId || evtData.requestId || "").trim();
        if (!toolName) toolName = String(evtData.toolName || "").trim();
        if (!command) command = String(evtData.command || evtData.cmd || evtData.arguments?.command || "").trim();
        if (!reason) reason = String(evtData.reason || evtData.message || "").trim();
        break;
      }
    }
  }

  const label = typeof first === "string" ? first.trim() : "";
  const summaryParts = [
    toolName || (label && label !== "approval" ? label : ""),
    command || reason,
  ].filter(Boolean);
  const summary = summaryParts.join(": ") || "DSH waiting for approval or user answer";
  return {
    ...(requestId ? { requestId } : {}),
    kind: String(obj?.kind || obj?.type || (toolName || command ? "approval" : "input")).trim() || "approval",
    ...(toolName ? { toolName } : {}),
    ...(command ? { command } : {}),
    summary: summary.slice(0, 400),
    ...(options.length > 0 ? { options } : {}),
    pendingCount: pendingList.length,
  };
}

export function createDshAdapter({
  findBin: findBinOverride,
  spawnCli: spawnCliOverride,
  fetchImpl: fetchOverride,
  probeServer: probeServerOverride,
  serverUrls: serverUrlsOverride,
  probeTimeoutMs: probeTimeoutOverride,
  dshHome: dshHomeOverride,
  cuaClient,
  checkQuarantine,
  env: envOverride,
  homeDir: homeDirOverride,
} = {}) {
  const winState = createWindowProbeState("dsh", { cuaClient });
  const effectiveEnv = envOverride || process.env;
  const effectiveHome = homeDirOverride || os.homedir();
  const resolveDshBin = createBinResolver({
    findBinOverride,
    names: ["dsh"],
    extraCandidates: () => findBundledDshCandidates({ home: effectiveHome, env: effectiveEnv }),
    env: effectiveEnv,
    home: effectiveHome,
  });
  const findBin = () => resolveDshBin().path;
  const runFetch = typeof fetchOverride === "function" ? fetchOverride : fetch;
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;
  const resolvedDshHome = resolveDshHome(dshHomeOverride, { env: effectiveEnv, home: effectiveHome });
  const skipImplicitHostScan =
    typeof spawnCliOverride === "function" &&
    typeof fetchOverride !== "function" &&
    typeof probeServerOverride !== "function" &&
    !Array.isArray(serverUrlsOverride);

  let cachedServer = null;
  let cachedServerAt = 0;
  let cachedServerTtl = DSH_PROBE_POSITIVE_TTL_MS;
  // Last probe round that reached a live candidate but got no usable answer. Kept so the
  // headless CLI fallback can report why HTTP RPC was not used instead of degrading silently.
  let lastProbeFailure = null;
  const probeTimeoutMs =
    Number.isFinite(probeTimeoutOverride) && probeTimeoutOverride > 0
      ? Math.trunc(probeTimeoutOverride)
      : DSH_PROBE_DEFAULT_TIMEOUT_MS;

  const buildServerDescriptor = async (entry) => {
    const raw = typeof entry === "string" ? entry.trim() : String(entry?.url || entry?.baseUrl || "").trim();
    if (!raw) return null;
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    const baseUrl = `${parsed.protocol}//${parsed.host}`;
    const authority = parsed.host;
    let cookie = typeof entry === "object" && entry?.cookie ? String(entry.cookie) : "";
    const secret =
      typeof entry === "object" && Buffer.isBuffer(entry?.secret)
        ? entry.secret
        : readDshBrowserSessionSecret(resolvedDshHome);
    if (!cookie && parsed.searchParams.has("token")) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 800);
      try {
        const authRes = await runFetch(parsed.href, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: { host: authority },
        });
        const setCookie = authRes.headers?.get?.("set-cookie") || "";
        const m = setCookie.match(/(dsh-auth-[A-Za-z0-9_-]+=[^;\s]+)/);
        if (m) cookie = m[1];
      } catch {
        // Fall back to HMAC secret if token exchange fails.
      } finally {
        clearTimeout(timer);
      }
    }
    return { baseUrl, authority, secret, cookie };
  };

  const probeDshEndpoint = async (desc) => {
    const callOnce = (method) => callDshRpc(desc, method, { _request: {} }, runFetch, { timeoutMs: probeTimeoutMs });
    const callWithRetry = async (method) => {
      try {
        return await callOnce(method);
      } catch (err) {
        if (!isDshRpcTimeout(err)) throw err;
        // One immediate retry: the previous attempt may have raced a busy DSH host.
        return await callOnce(method);
      }
    };
    try {
      return await callWithRetry(DSH_PROBE_METHOD);
    } catch (err) {
      // Older DSH builds answer "unknown method" (RPC error or HTTP 404) for the cheap probe,
      // so fall back to the heavier listing instead of declaring the endpoint dead.
      const unsupported =
        !isDshRpcTimeout(err) &&
        (typeof err?.dshRpcCode === "string" || /\b404\b/.test(String(err?.message || "")));
      if (!unsupported) throw err;
      return await callWithRetry(DSH_PROBE_FALLBACK_METHOD);
    }
  };

  const probeDshServer = async ({ force = false } = {}) => {
    if (typeof probeServerOverride === "function") {
      const res = await probeServerOverride();
      cachedServer = res ? await buildServerDescriptor(res) : null;
      cachedServerAt = Date.now();
      return cachedServer;
    }
    if (skipImplicitHostScan) {
      cachedServer = null;
      cachedServerAt = Date.now();
      return null;
    }
    const now = Date.now();
    if (!force && now - cachedServerAt < cachedServerTtl) return cachedServer;

    const candidates = [];
    if (Array.isArray(serverUrlsOverride)) {
      candidates.push(...serverUrlsOverride.filter(Boolean));
    } else {
      const envUrl = String(effectiveEnv.DSH_WEB_URL || effectiveEnv.DSH_SERVER_URL || "").trim();
      if (envUrl) candidates.push(envUrl);
      candidates.push(...await discoverDshLoopbackUrls());
    }

    const failures = [];
    for (const candidate of candidates) {
      const desc = await buildServerDescriptor(candidate);
      if (!desc) continue;
      if (!desc.cookie && !desc.secret && !Array.isArray(serverUrlsOverride) && typeof fetchOverride !== "function") {
        continue;
      }
      try {
        await probeDshEndpoint(desc);
        cachedServer = desc;
        cachedServerAt = Date.now();
        cachedServerTtl = DSH_PROBE_POSITIVE_TTL_MS;
        lastProbeFailure = null;
        return cachedServer;
      } catch (err) {
        failures.push({ timedOut: isDshRpcTimeout(err), message: String(err?.message || err || "") });
      }
    }

    cachedServer = null;
    cachedServerAt = Date.now();
    // A known-live-but-slow host is retried quickly; a machine without any DSH endpoint keeps
    // the longer miss window so loopback discovery does not run on every call.
    cachedServerTtl = failures.length ? DSH_PROBE_FAILURE_TTL_MS : DSH_PROBE_MISS_TTL_MS;
    lastProbeFailure = failures.length
      ? {
          code: failures.some((item) => item.timedOut) ? "dsh_http_probe_timeout" : "dsh_http_probe_failed",
          message: failures.map((item) => item.message).filter(Boolean).join("; "),
          at: cachedServerAt,
        }
      : null;
    return null;
  };

  return {
    name: "dsh",
    supportsPush: true,
    async refreshProbe(opts) {
      await Promise.all([probeDshServer({ force: true }), winState.refresh(opts)]);
    },
    resolveSessionCwd(sessionId) {
      return resolveDshSessionCwd(sessionId, resolvedDshHome);
    },
    probe() {
      const binRes = resolveDshBin();
      const bin = binRes.path;
      const desktopExe =
        typeof findBinOverride === "function"
          ? ""
          : findBundledAppExecutable("dsh", { home: effectiveHome, env: effectiveEnv, cliBin: bin });
      const dataDir = path.join(resolvedDshHome, "sessions");
      const envUrl = skipImplicitHostScan
        ? ""
        : String(effectiveEnv.DSH_WEB_URL || effectiveEnv.DSH_SERVER_URL || "").trim();
      const activeUrl = cachedServer?.baseUrl || (cachedServerAt === 0 && envUrl ? envUrl.replace(/\/.*$/, "") : "");
      const win = winState.get();
      const windowDetected = Boolean(win.detected);
      const dshAuth = !activeUrl && bin ? inspectDshAuth({ home: effectiveHome, env: effectiveEnv, dshHome: resolvedDshHome }) : undefined;
      const cliReady = Boolean(bin && dshAuth?.loggedIn);
      const desktopInstalled = Boolean(desktopExe || activeUrl || windowDetected);
      const desktopRunning = Boolean(activeUrl || windowDetected);
      const transport = activeUrl
        ? "dsh_http"
        : cliReady
        ? "dsh_cli"
        : windowDetected
        ? "cua_ui"
        : bin
        ? "dsh_cli"
        : "none";
      const available = Boolean(activeUrl || cliReady || windowDetected || bin);
      const baseProbe = {
        engine: "dsh",
        available,
        installed: Boolean(activeUrl || bin || desktopExe || windowDetected),
        running: desktopRunning,
        cliInstalled: Boolean(bin),
        cliReady,
        desktopInstalled,
        desktopRunning,
        desktopExecutable: desktopExe || "",
        supportsPush: available,
        foregroundPush: desktopRunning,
        queueSupported: Boolean(activeUrl),
        steerSupported: Boolean(activeUrl || (!bin && windowDetected)),
        interruptSupported: Boolean(activeUrl || bin || windowDetected),
        bundledBin: Boolean(bin || desktopExe),
        windowDetected,
        transport,
        foregroundHint: activeUrl
          ? `Live foreground push & queue via DSH HTTP RPC (${activeUrl})`
          : cliReady
          ? "Headless CLI resume via dsh --profile headless --session-id (open DeepSeek Harness for live foreground push)"
          : windowDetected
          ? "DeepSeek Harness window open (CUA foreground push ready)"
          : desktopInstalled
          ? "Open DeepSeek Harness Desktop app"
          : "DSH CLI not installed",
        executable: bin || desktopExe || activeUrl || "",
        dataDir: existsSync(dataDir) ? dataDir : "",
        detail: activeUrl
          ? `DSH HTTP RPC active at ${activeUrl}`
          : transport === "cua_ui"
          ? "DeepSeek Harness window ready (CUA UI)"
          : bin
          ? `DSH CLI detected (${path.basename(bin)})${
              lastProbeFailure ? `; HTTP RPC unusable (${lastProbeFailure.message})` : ""
            }`
          : desktopExe
          ? "DeepSeek Harness Desktop installed (open window to enable HTTP RPC / CUA UI)"
          : "DSH CLI not installed",
      };
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: binRes.onPath,
        cliEntry: bin,
        home: effectiveHome,
        env: effectiveEnv,
        dshHome: resolvedDshHome,
        dshAuth,
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },
    async registerWorkspace(projectDir) {
      const targetCwd = projectDir ? path.resolve(projectDir) : "";
      if (!targetCwd) return null;
      const server = await probeDshServer();
      if (!server) return null;
      const ws = await resolveOrCreateDshWorkspace(server, targetCwd, resolvedDshHome, runFetch);
      return ws.workspaceId ? { ok: true, alreadyPresent: ws.alreadyPresent, updated: ws.updated, workspaceId: ws.workspaceId } : null;
    },
    async dispatch({ prompt, cwd, model = "", mode = "", title = "", foreground = false, headless = false, allowCuaFallback, taskId, store }) {
      const targetCwd = resolveCwdPath(cwd);
      const { model: cleanModel } = resolveEngineDispatchDefaults("dsh", {
        model,
        homeDir: effectiveHome,
        env: effectiveEnv,
        dshHome: resolvedDshHome,
        allowNativeFallback: true,
      });
      const canFallbackToCua = !headless && allowCuaFallback !== false;
      const explicitCuaFallbackOnHttpError = !headless && allowCuaFallback === true;
      const server = await probeDshServer();
      let dshHttpError = null;
      if (server) {
        let promptAttempted = false;
        try {
          let workspaceId = "";
          if (targetCwd) {
            const ws = await resolveOrCreateDshWorkspace(server, targetCwd, resolvedDshHome, runFetch);
            workspaceId = ws.workspaceId;
          }
          const createReq = {
            ...(workspaceId ? { workspaceId } : targetCwd ? { cwd: targetCwd } : {}),
            ...(cleanModel ? { model: cleanModel } : {}),
          };
          const created = await callDshRpc(server, "session/create", { request: createReq }, runFetch);
          const sessionId = String(created?.sessionId || "").trim();
          if (!sessionId) {
            throw new Error("DSH HTTP RPC session/create returned an empty sessionId.");
          }
          const baseline = { ...(await captureDshEventBaseline(server, sessionId, prompt, runFetch)), dshRequestId: randomUUID() };
          persistDshBaseline(store, taskId, baseline, sessionId);
          promptAttempted = true;
          await callDshRpc(
            server,
            "session/prompt",
            {
              request: {
                requestId: baseline.dshRequestId,
                sessionId,
                mode: "queue",
                ...(cleanModel ? { model: cleanModel } : {}),
                content: [{ type: "text", text: prompt }],
                clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
              },
            },
            runFetch
          );
          return {
            sessionId,
            status: "working",
            statusMessage: `DSH foreground session started (${sessionId.slice(0, 16)})`,
            remoteStopSupported: true,
            transport: "dsh_http",
            foregroundVisible: true,
            baseline,
          };
        } catch (err) {
          dshHttpError = wrapDshHttpRpcFailure(err, {
            actionLabel: "dispatch",
            promptAttempted,
            model: cleanModel,
            taskId,
            store,
            explicitCuaFallbackOnHttpError,
          });
        }
      }

      const bin = findBin();
      const cliAuthed = Boolean(bin && inspectDshAuth({ home: effectiveHome, env: effectiveEnv, dshHome: resolvedDshHome }).loggedIn);
      if (canFallbackToCua && (foreground || !bin || !cliAuthed)) {
        await winState.refresh();
        if (winState.get().detected) {
          const cuaRes = await pushViaCua({ engine: "dsh", message: prompt, title, cwd: targetCwd, newSession: true, cuaClient });
          const formatted = formatCuaDispatchResult(cuaRes);
          if (dshHttpError) {
            formatted.fallbackReason = `dsh_http_failed: ${dshHttpError.message}`;
            formatted.dshHttpError = dshHttpError.message;
          }
          return formatted;
        }
      }
      if (dshHttpError) {
        const wrapped = new Error(`DSH HTTP RPC failed: ${dshHttpError.message}`);
        wrapped.code = "DSH_HTTP_RPC_FAILED";
        wrapped.cause = dshHttpError;
        throw wrapped;
      }
      if (!bin) {
        throw new Error(
          canFallbackToCua
            ? "DSH CLI is not installed on this machine."
            : "DSH CLI is not installed on this machine and CUA fallback is disabled (headless/allowCuaFallback=false)."
        );
      }
      await guardMacAppQuarantine({ engine: "dsh", bin, checkQuarantine, allowCuaFallback: false });
      if (targetCwd && typeof spawnCliOverride !== "function") {
        ensureDshProjectRegistered(targetCwd, { homeDir: effectiveHome });
      }
      const permArgs = resolveDshPermissionArgs(mode);
      const patchArgs = resolveDshHeadlessCredsPatchArgs(resolvedDshHome, {
        skip: typeof spawnCliOverride === "function",
      });
      const args = [
        "--profile",
        "headless",
        ...patchArgs,
        ...permArgs,
        ...(targetCwd ? ["--add-dir", targetCwd] : []),
        "--json",
        prompt,
      ];
      const child = runSpawnCli({ bin, args, cwd: targetCwd || cwd, taskId, store, parseLine: parseDshLine });
      return {
        pid: child.pid || null,
        status: "working",
        statusMessage: "DSH headless task started",
        remoteStopSupported: true,
        transport: "dsh_cli",
        foregroundVisible: false,
        ...(lastProbeFailure
          ? { fallbackReason: `${lastProbeFailure.code}: ${lastProbeFailure.message}` }
          : {}),
      };
    },
    async steer({ targetId = "", message, title = "", cwd, model = "", taskId, store } = {}) {
      const server = await probeDshServer();
      if (server) {
        return await this.pushMessage({
          targetId,
          message,
          title,
          cwd,
          model,
          deliveryMode: "steer",
          taskId,
          store,
        });
      }
      const bin = findBin();
      if (!bin || !targetId) {
        await winState.refresh();
        if (winState.get().detected) {
          return await pushViaCua({ engine: "dsh", message, title, cwd, mode: "steer", cuaClient });
        }
      }
      return { supported: false, reason: "dsh_http_server_offline" };
    },
    async pushMessage({ targetId = "", message, title = "", cwd, model = "", mode = "", deliveryMode = "auto", foreground = false, headless = false, allowCuaFallback, taskId, store }) {
      const targetCwd = resolveCwdPath(cwd);
      const cleanModel = String(model || "").trim();
      const canFallbackToCua = !headless && allowCuaFallback !== false;
      const explicitCuaFallbackOnHttpError = !headless && allowCuaFallback === true;
      const server = await probeDshServer();
      let dshHttpError = null;
      if (server) {
        let promptAttempted = false;
        try {
          const listRes = await callDshRpc(server, "session/list", { _request: {} }, runFetch).catch(() => null);
          const liveItems = Array.isArray(listRes?.items) ? listRes.items : [];
          let sessionId = targetId ? findDshSessionCanonicalId(targetId, resolvedDshHome, liveItems) : "";
          if (!sessionId) {
            const targetKey = targetCwd ? normalizeProjectPathKey(targetCwd) : "";
            const recent = targetKey
              ? liveItems.find(
                  (item) =>
                    item?.sessionId &&
                    !item?.blank &&
                    normalizeProjectPathKey(item?.cwd || item?.workspacePath || "") === targetKey
                )
              : liveItems.find((item) => item?.sessionId && !item?.blank) || liveItems[0];
            if (recent?.sessionId) {
              sessionId = String(recent.sessionId);
            } else {
              let workspaceId = "";
              if (targetCwd) {
                const ws = await resolveOrCreateDshWorkspace(server, targetCwd, resolvedDshHome, runFetch);
                workspaceId = ws.workspaceId;
              }
              const createReq = {
                ...(workspaceId ? { workspaceId } : targetCwd ? { cwd: targetCwd } : {}),
                ...(cleanModel ? { model: cleanModel } : {}),
              };
              const created = await callDshRpc(
                server,
                "session/create",
                { request: createReq },
                runFetch
              );
              sessionId = String(created?.sessionId || "").trim();
            }
          }
          if (!sessionId) {
            throw new Error("DSH HTTP RPC session/create returned an empty sessionId.");
          }
          const baseline = { ...(await captureDshEventBaseline(server, sessionId, message, runFetch)), dshRequestId: randomUUID() };
          persistDshBaseline(store, taskId, baseline, sessionId);
          const wantSteer = deliveryMode === "steer";
          let usedSteer = false;
          let steerStrategy = "";
          promptAttempted = true;
          if (wantSteer) {
            await callDshRpc(
              server,
              "session/prompt",
              {
                request: {
                  requestId: baseline.dshRequestId,
                  sessionId,
                  mode: "steer",
                  ...(cleanModel ? { model: cleanModel } : {}),
                  content: [{ type: "text", text: message }],
                  clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
                },
              },
              runFetch
            );
            usedSteer = true;
            steerStrategy = "dsh_steer";
          } else {
            await callDshRpc(
              server,
              "session/prompt",
              {
                request: {
                  requestId: baseline.dshRequestId,
                  sessionId,
                  mode: "queue",
                  ...(cleanModel ? { model: cleanModel } : {}),
                  content: [{ type: "text", text: message }],
                  clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
                },
              },
              runFetch
            );
          }
          if (taskId && store) {
            store.updateTask(taskId, {
              status: "working",
              statusMessage: usedSteer
                ? "Steered active DSH foreground session"
                : "Queued message to DSH foreground session",
              remoteStopSupported: true,
            });
          }
          return {
            delivered: true,
            queued: !usedSteer,
            ...(usedSteer ? { steered: true } : {}),
            ...(steerStrategy ? { steerStrategy } : {}),
            sessionId,
            transport: "dsh_http",
            foregroundVisible: true,
            remoteStopSupported: true,
            baseline,
            output: usedSteer
              ? `Steered DSH foreground session ${sessionId}`
              : `Queued message for DSH foreground session ${sessionId}`,
          };
        } catch (err) {
          dshHttpError = wrapDshHttpRpcFailure(err, {
            actionLabel: "pushMessage",
            promptAttempted,
            model: cleanModel,
            taskId,
            store,
            explicitCuaFallbackOnHttpError,
          });
        }
      }

      const bin = findBin();
      if (canFallbackToCua && (foreground || !bin || !targetId)) {
        await winState.refresh();
        if (winState.get().detected && (foreground || !bin || !targetId)) {
          const cuaRes = await pushViaCua({
            engine: "dsh",
            message,
            title,
            cwd: targetCwd,
            mode: deliveryMode === "interrupt" ? "interrupt" : deliveryMode === "steer" ? "steer" : "send",
            cuaClient,
          });
          if (dshHttpError && cuaRes && typeof cuaRes === "object") {
            cuaRes.fallbackReason = `dsh_http_failed: ${dshHttpError.message}`;
            cuaRes.dshHttpError = dshHttpError.message;
          }
          return cuaRes;
        }
      }
      if (dshHttpError) {
        const wrapped = new Error(`DSH HTTP RPC failed: ${dshHttpError.message}`);
        wrapped.code = "DSH_HTTP_RPC_FAILED";
        wrapped.cause = dshHttpError;
        throw wrapped;
      }
      if (!bin) {
        throw new Error(
          canFallbackToCua
            ? "DSH CLI is not installed on this machine."
            : "DSH CLI is not installed on this machine and CUA fallback is disabled (headless/allowCuaFallback=false)."
        );
      }
      const guard = await guardMacAppQuarantine({
        engine: "dsh",
        bin,
        checkQuarantine,
        winState,
        cuaClient,
        message,
        title,
        allowCuaFallback: canFallbackToCua,
      });
      if (guard.cuaResult) return guard.cuaResult;
      const canonicalId = findDshSessionCanonicalId(targetId, resolvedDshHome, []);
      const sessionMeta = resolveDshSessionMeta(canonicalId, resolvedDshHome, { includePreset: true });
      if (sessionMeta.agentPreset) {
        throw createDshDesktopRequiredError(sessionMeta.agentPreset, canonicalId);
      }
      const effectiveCwd = targetCwd || resolveCwdPath(sessionMeta.cwd) || cwd;
      const permArgs = resolveDshPermissionArgs(mode);
      const patchArgs = resolveDshHeadlessCredsPatchArgs(resolvedDshHome, {
        skip: typeof spawnCliOverride === "function",
      });
      const args = [
        "--profile",
        "headless",
        ...patchArgs,
        "--session-id",
        canonicalId,
        ...permArgs,
        "--json",
        message,
      ];
      const child = runSpawnCli({
        bin,
        args,
        cwd: effectiveCwd,
        taskId,
        store,
        parseLine: parseDshLine,
        parseStderr: true,
      });
      return {
        delivered: true,
        transport: "dsh_cli",
        foregroundVisible: false,
        pid: child.pid || null,
      };
    },
    async inspect(task) {
      if ((task.status === "working" || (task.status === "input_required" && task.dshReplyUnverified)) && task.transport === "dsh_http" && task.sessionId) {
        const server = await probeDshServer();
        if (server) {
          try {
            const st = await callDshRpc(
              server,
              "session/state",
              { request: { sessionId: task.sessionId } },
              runFetch
            );
            if (Array.isArray(st?.pendingInput) && st.pendingInput.length > 0) {
              let records = [];
              const first = st.pendingInput[0];
              if (!first || typeof first !== "object" || (!first.command && !first.reason && !first.toolName)) {
                try {
                  const page = await callDshRpc(
                    server,
                    "session/events",
                    { request: { address: { kind: "session", sessionId: task.sessionId }, maxMessages: 16 } },
                    runFetch
                  );
                  records = Array.isArray(page?.records) ? page.records : [];
                } catch {}
              }
              const dshApproval = buildDshApprovalRequest(st.pendingInput, records);
              return {
                status: "input_required",
                statusMessage: dshApproval.summary || "DSH waiting for approval or user answer",
                dshReplyUnverified: false,
                inputRequests: { dsh_approval: dshApproval },
              };
            }
            if (st && !st.running && (!Array.isArray(st.queue) || st.queue.length === 0)) {
              const verified = await readDshEventsForVerification(server, task.sessionId, task, runFetch);
              if (!verified) return null;
              const { failureInfo, summary } = verified;
              if (failureInfo.failed) {
                const quota = failureInfo.errorPayload
                  ? detectQuotaSignal(failureInfo.errorPayload, { engine: "dsh", model: task.model, errorContext: true, nowMs: Date.now() })
                  : null;
                const message = quota ? formatQuotaSystemMessage(quota) : "DSH turn failed; inspect the target session for details.";
                return { status: "failed", statusMessage: message, dshReplyUnverified: false, error: { code: -32000, message, ...(quota ? { quota } : {}) } };
              }
              if (!summary) {
                return {
                  status: "input_required",
                  statusMessage: "DSH reply could not be verified; check the target session before retrying.",
                  dshReplyUnverified: true,
                };
              }
              return {
                status: "completed",
                statusMessage: summary,
                dshReplyUnverified: false,
                error: null,
                result: { summary, sessionId: task.sessionId },
              };
            }
          } catch {
            // Keep working if transient RPC error.
          }
        }
        return null;
      }
      if (task.status === "working" && task.pid && !isPidAlive(task.pid)) {
        return {
          status: "failed",
          statusMessage: "DSH process exited unexpectedly",
          error: { code: -32000, message: "DSH process is no longer running." },
        };
      }
      return null;
    },
    async getSessionStatus(sessionId) {
      const cleanSid = String(sessionId || "").trim();
      if (!cleanSid) return { status: "idle", busy: false, waiting: false };
      const server = await probeDshServer();
      if (!server) return { status: "idle", busy: false, waiting: false, authoritative: false };
      let rpcConfirmedIdle = false;
      try {
        const canonicalId = findDshSessionCanonicalId(cleanSid, resolvedDshHome, []);
        const st = await callDshRpc(server, "session/state", { request: { sessionId: canonicalId || cleanSid } }, runFetch);
        if (Array.isArray(st?.pendingInput) && st.pendingInput.length > 0) {
          return { status: "waiting", busy: true, waiting: true, reason: "DSH pendingInput waiting approval" };
        }
        if (st?.running || (Array.isArray(st?.queue) && st.queue.length > 0)) {
          return { status: "busy", busy: true, waiting: false, reason: "DSH RPC session active" };
        }
        rpcConfirmedIdle = true;
      } catch {
        // Ignore transient RPC lookup failure.
      }
      return { status: "idle", busy: false, waiting: false, authoritative: rpcConfirmedIdle };
    },
    async getLiveInteraction(sessionId, { includeLiveEvents = true } = {}) {
      const cleanSid = String(sessionId || "").trim();
      const empty = {
        sessionId: cleanSid,
        running: false,
        waiting: false,
        idle: false,
        pendingPermission: null,
        pendingQuestion: null,
        liveRecords: null,
        liveSig: "",
        lastModifiedMs: 0,
      };
      if (!cleanSid) return empty;
      const server = await probeDshServer();
      if (!server) return empty;
      try {
        const canonicalId = findDshSessionCanonicalId(cleanSid, resolvedDshHome, []) || cleanSid;
        const st = await callDshRpc(
          server,
          "session/state",
          { request: { sessionId: canonicalId } },
          runFetch,
          { timeoutMs: 2500 }
        );
        if (!st || typeof st !== "object") return empty;
        const waiting = Array.isArray(st.pendingInput) && st.pendingInput.length > 0;
        const running = !waiting && Boolean(st.running || (Array.isArray(st.queue) && st.queue.length > 0));
        const idle = !waiting && !running;
        let records = null;
        let pendingPermission = null;
        const pendingQuestion = null;

        if ((includeLiveEvents && (running || waiting)) || waiting) {
          try {
            const page = await callDshRpc(
              server,
              "session/events",
              { request: { address: { kind: "session", sessionId: canonicalId }, maxMessages: 64 } },
              runFetch,
              { timeoutMs: 2500 }
            );
            records = Array.isArray(page?.records) ? page.records : [];
          } catch {
            records = [];
          }
        }
        if (waiting) {
          const dshApproval = buildDshApprovalRequest(st.pendingInput, records || []);
          pendingPermission = {
            engine: "dsh",
            requestId: dshApproval.requestId || `dsh:${cleanSid}`,
            kind: dshApproval.kind || "permission",
            title: dshApproval.summary || "DSH waiting for approval or user answer",
            command: dshApproval.command || "",
            locations: Array.isArray(dshApproval.locations) ? dshApproval.locations : [],
            options: [
              { optionId: "allow_once", kind: "allow_once", allow: true, name: "Allow Once" },
              { optionId: "deny", kind: "reject_once", allow: false, name: "Reject" },
            ],
          };
        }
        let maxTimeMs = 0;
        for (const rec of records || []) {
          const ms = Number(rec?.time || 0) || (rec?.time ? Date.parse(String(rec.time)) : 0);
          if (Number.isFinite(ms) && ms > maxTimeMs) maxTimeMs = ms;
        }
        if (running && maxTimeMs === 0) maxTimeMs = Date.now();
        const outRecords = includeLiveEvents ? records : null;
        const liveSig = computeDshLiveSig({
          running,
          waiting,
          idle,
          pendingPermission,
          pendingQuestion,
          records: outRecords,
        });
        return {
          sessionId: cleanSid,
          running,
          waiting,
          idle,
          pendingPermission,
          pendingQuestion,
          liveRecords: outRecords,
          liveSig,
          lastModifiedMs: maxTimeMs,
        };
      } catch {
        return empty;
      }
    },
    async cancel(task, reason = "") {
      if (task?.logPath) {
        appendTaskLogEvent(task.logPath, "cancel", reason || "Cancelled by caller");
      }
      if (task?.sessionId && (task.transport === "dsh_http" || !task.pid)) {
        const server = await probeDshServer();
        if (server) {
          const canonicalId = findDshSessionCanonicalId(task.sessionId, resolvedDshHome, []);
          try {
            await callDshRpc(server, "session/cancel", { request: { sessionId: canonicalId || task.sessionId } }, runFetch);
            return { processKilled: false, remoteStopSupported: true, cancelled: true, transport: "dsh_http" };
          } catch {
            if (task.transport === "dsh_http") {
              return { processKilled: false, remoteStopSupported: true, cancelled: false, transport: "dsh_http" };
            }
          }
        }
      }
      if (task?.transport === "cua_ui") {
        return await stopViaCua({ engine: "dsh", cwd: task?.cwd || "", cuaClient });
      }
      const killed = task?.pid ? await killProcessTree(task.pid) : false;
      return { processKilled: killed, remoteStopSupported: true };
    },
  };
}
