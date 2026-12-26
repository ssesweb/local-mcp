import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { childEnvironment } from "../../core/config.js";
import { mapEffortForAgy, resolveAntigravityModelAndEffort } from "../model-catalog.js";
import { isPidAlive } from "../process-utils.js";
import { sanitizeSensitiveText } from "../store.js";
import { UUID_FIND_RE } from "./bin-resolve.js";

export const DEFAULT_STALE_REPLY_WAIT_WINDOW_MS = 120_000;
export const BACKGROUND_TASK_STALE_TIMEOUT_MS = 30 * 60_000;
export const SUBAGENT_WAKEUP_GRACE_MS = 8_000;
const MAX_TURN_LOOKBACK_LINES = 400;

const BG_TASK_LAUNCH_RE = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/i;
const BG_TASK_DESC_RE = /^Task Description:\s*(.+)$/m;
const BG_TASK_CANCEL_RE = /\bTask\s+"([^"]+)"\s+(?:cancelled|canceled|killed|stopped)\b/gi;
const BG_TASK_STATUS_DONE_RE = /\bTask:\s*([^\s\r\n]+)\r?\nStatus:\s*(?:DONE|COMPLETED|ERROR|FAILED|CANCELED|CANCELLED|KILLED)\b/gi;
const BG_TASK_SYS_FINISHED_RE = /\bTask id\s+"([^"]+)"\s+(?:finished|failed|cancelled|canceled|exited|completed|timed out|killed)\b/gi;
const BG_TASK_STILL_RUNNING_RE = /^Background command is still running\b/i;
const BG_TASK_RESTART_NOTICE_RE = /\[Notice\]\s+(?:All your background tasks have been stopped|All running|Background tasks)/i;
const SUBAGENT_RESTART_NOTICE_RE = /\[Notice\]\s+(?:All your subagents|Interrupted subagents)/i;
const SUBAGENT_CREATED_RE = /Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;
const SYS_MSG_ENVELOPE_RE = /^\[Message\]\s+timestamp=[^\n]*?\bsender=([^\s\n]+)\s+priority=[^\s\n]+\s+content=([\s\S]*)$/m;
const BG_TASK_SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const BG_TASK_ID_VALID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export function isDaemonToolArg(val) {
  if (val === true || val === 1) return true;
  const clean = String(val ?? "").replace(/^"+|"+$/g, "").trim().toLowerCase();
  return clean === "true" || clean === "1";
}

function parseToolArgsObject(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) return rawArgs;
  try {
    const parsed = JSON.parse(String(rawArgs));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function unquoteScalarArg(val) {
  return String(val ?? "").replace(/^"+|"+$/g, "").trim();
}

function parseConversationIdList(rawVal) {
  if (Array.isArray(rawVal)) {
    return rawVal.map((v) => unquoteScalarArg(v)).filter(Boolean);
  }
  const str = String(rawVal ?? "").trim();
  if (!str) return [];
  try {
    const parsed = JSON.parse(str);
    if (Array.isArray(parsed)) {
      return parsed.map((v) => unquoteScalarArg(v)).filter(Boolean);
    }
  } catch {
    // Fall through to regex UUID extraction.
  }
  return Array.from(str.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi), (m) => m[0]);
}

function isTurnBoundaryUserEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  const isUser = entry.source === "USER" || entry.source === "USER_EXPLICIT" || entry.type === "USER_INPUT";
  if (!isUser) return false;
  const content = String(entry.content || "").trim();
  if (BG_TASK_RESTART_NOTICE_RE.test(content) || SUBAGENT_RESTART_NOTICE_RE.test(content)) {
    return false;
  }
  return true;
}

export function createBackgroundTaskTracker() {
  return {
    activeTasks: new Map(),
    pendingSubagents: new Map(),
    pendingToolQueue: [],
  };
}

export function feedBackgroundTaskTracker(tracker, entry) {
  if (!tracker || !entry || typeof entry !== "object") return;
  if (isTurnBoundaryUserEntry(entry)) {
    tracker.activeTasks.clear();
    tracker.pendingSubagents.clear();
    tracker.pendingToolQueue = [];
    return;
  }
  if (entry.type === "TASK_COMPLETE") {
    tracker.activeTasks.clear();
    tracker.pendingSubagents.clear();
    tracker.pendingToolQueue = [];
    return;
  }
  if (entry.type === "PLANNER_RESPONSE") {
    const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
    tracker.pendingToolQueue = toolCalls.map((tc) => {
      const args = parseToolArgsObject(tc?.args ?? tc?.arguments);
      const name = String(tc?.name || tc?.tool_name || "").trim().toLowerCase();
      const action = unquoteScalarArg(args.Action ?? args.action).toLowerCase();
      return {
        name,
        isDaemon: isDaemonToolArg(args.IsDaemon ?? args.isDaemon),
        role: unquoteScalarArg(args.Role ?? args.role),
        typeName: unquoteScalarArg(args.TypeName ?? args.typeName).toLowerCase(),
        toolSummary: unquoteScalarArg(args.toolSummary ?? args.ToolSummary),
        commandLine: unquoteScalarArg(args.CommandLine ?? args.commandLine ?? args.command),
        action,
        conversationIds:
          name === "manage_subagents"
            ? parseConversationIdList(args.ConversationIds ?? args.conversationIds)
            : [],
      };
    });
    return;
  }
  if (entry.type === "SYSTEM_MESSAGE" || entry.source === "SYSTEM") {
    const raw = String(entry.content || "");
    if (!raw) return;
    if (BG_TASK_RESTART_NOTICE_RE.test(raw)) {
      tracker.activeTasks.clear();
    }
    if (SUBAGENT_RESTART_NOTICE_RE.test(raw)) {
      tracker.pendingSubagents.clear();
    }
    const innerMatch = raw.match(/<SYSTEM_MESSAGE>\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/i);
    const body = innerMatch ? innerMatch[1] : raw;
    const msgMatch = body.match(SYS_MSG_ENVELOPE_RE);
    const sender = msgMatch ? String(msgMatch[1] || "").trim() : "";
    const msgContent = msgMatch ? String(msgMatch[2] || "").trim() : body.trim();
    const isStillRunningHeartbeat = BG_TASK_STILL_RUNNING_RE.test(msgContent);
    if (sender && !isStillRunningHeartbeat) {
      tracker.activeTasks.delete(sender);
      tracker.pendingSubagents.delete(sender);
    }
    if (!isStillRunningHeartbeat) {
      for (const m of msgContent.matchAll(BG_TASK_SYS_FINISHED_RE)) {
        if (m[1]) tracker.activeTasks.delete(m[1].trim());
      }
    }
    return;
  }
  if (entry.type === "GENERIC" || entry.type === "TOOL_RESPONSE" || entry.source === "TOOL") {
    const matchedTool = tracker.pendingToolQueue.length > 0 ? tracker.pendingToolQueue.shift() : null;
    const content = String(entry.content ?? entry.output ?? "");
    const statusStr = String(entry.status || "").trim();
    const isRunning = /^(?:running|pending|in_progress)$/i.test(statusStr);
    const launchMatch = content.match(BG_TASK_LAUNCH_RE);
    if (launchMatch && isRunning) {
      const taskId = String(launchMatch[1] || "").trim();
      if (taskId && !matchedTool?.isDaemon) {
        const descMatch = content.match(BG_TASK_DESC_RE);
        const description = descMatch ? sanitizeSensitiveText(descMatch[1]).trim().slice(0, 240) : "";
        const toolSummary = matchedTool?.toolSummary ? sanitizeSensitiveText(matchedTool.toolSummary).trim().slice(0, 160) : "";
        const commandLine = matchedTool?.commandLine ? sanitizeSensitiveText(matchedTool.commandLine).trim().slice(0, 240) : "";
        const startedAt = String(entry.created_at || entry.timestamp || "").trim();
        tracker.activeTasks.set(taskId, {
          taskId,
          kind: matchedTool?.name || "background_task",
          summary: toolSummary || description || commandLine || taskId,
          toolSummary,
          commandLine,
          description,
          startedAt,
          createdAt: startedAt,
        });
      }
    }
    for (const m of content.matchAll(BG_TASK_CANCEL_RE)) {
      if (m[1]) tracker.activeTasks.delete(m[1].trim());
    }
    for (const m of content.matchAll(BG_TASK_STATUS_DONE_RE)) {
      if (m[1]) tracker.activeTasks.delete(m[1].trim());
    }
    const subMatch = content.match(SUBAGENT_CREATED_RE);
    if (subMatch && subMatch[1]) {
      const subId = subMatch[1].trim();
      const startedAt = String(entry.created_at || entry.timestamp || "").trim();
      tracker.pendingSubagents.set(subId, {
        conversationId: subId,
        role: matchedTool?.role || "",
        typeName: matchedTool?.typeName || "",
        startedAt,
        createdAt: startedAt,
      });
    }
    if (matchedTool?.name === "manage_subagents") {
      if (matchedTool.action === "kill_all") {
        tracker.pendingSubagents.clear();
      } else if (matchedTool.action === "kill") {
        for (const id of matchedTool.conversationIds) {
          tracker.pendingSubagents.delete(id);
        }
      }
    }
  }
}

export function collectPendingAsyncWork(entries) {
  const tracker = createBackgroundTaskTracker();
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      feedBackgroundTaskTracker(tracker, entry);
    }
  }
  return {
    activeBackgroundTasks: Array.from(tracker.activeTasks.values()),
    pendingSubagents: Array.from(tracker.pendingSubagents.values()),
  };
}

export function resolveAntigravityDaemonDir(homeDir = os.homedir()) {
  return path.join(homeDir || os.homedir(), ".gemini", "antigravity", "daemon");
}

export function resolveAntigravityBrainDir(homeDir = os.homedir()) {
  return path.join(homeDir || os.homedir(), ".gemini", "antigravity", "brain");
}

export function resolveAntigravityCliBrainDir(homeDir = os.homedir()) {
  return path.join(homeDir || os.homedir(), ".gemini", "antigravity-cli", "brain");
}

export function resolveAntigravityBrainDirs(homeDir = os.homedir()) {
  return [
    { storage: "desktop", dir: resolveAntigravityBrainDir(homeDir) },
    { storage: "cli", dir: resolveAntigravityCliBrainDir(homeDir) },
  ];
}

export function detectAntigravityStorageFromPath(filePath = "") {
  const norm = String(filePath || "").replace(/\\/g, "/").toLowerCase();
  return norm.includes("/.gemini/antigravity-cli/brain/") || norm.endsWith("/.gemini/antigravity-cli/brain")
    ? "cli"
    : "desktop";
}

export function preferFullAntigravityTranscriptPath(filePath = "") {
  const clean = String(filePath || "").trim();
  if (!clean) return "";
  if (path.basename(clean) === "transcript.jsonl") {
    const fullPath = path.join(path.dirname(clean), "transcript_full.jsonl");
    if (existsSync(fullPath)) return fullPath;
  }
  return clean;
}

export function findAntigravityTranscriptLocation(conversationId, { homeDir = os.homedir(), brainDir = "" } = {}) {
  const cleanId = String(conversationId || "").trim();
  if (!cleanId) return null;
  const candidates = brainDir
    ? [{ storage: detectAntigravityStorageFromPath(brainDir), dir: brainDir }]
    : resolveAntigravityBrainDirs(homeDir);
  for (const cand of candidates) {
    const base = path.join(cand.dir, cleanId, ".system_generated", "logs");
    const fullPath = path.join(base, "transcript_full.jsonl");
    if (existsSync(fullPath)) {
      return { filePath: fullPath, brainDir: cand.dir, storage: cand.storage };
    }
    const compactPath = path.join(base, "transcript.jsonl");
    if (existsSync(compactPath)) {
      return { filePath: compactPath, brainDir: cand.dir, storage: cand.storage };
    }
  }
  return null;
}

export function normalizeAntigravityBgTaskSessionId(rawSessionId) {
  const raw = String(rawSessionId || "").trim();
  if (!raw || raw.includes("\0")) return "";
  let clean = raw;
  const colonIdx = raw.indexOf(":");
  if (colonIdx > 0) {
    const prefix = raw.slice(0, colonIdx).toLowerCase();
    if (prefix !== "antigravity" && prefix !== "ag") return "";
    clean = raw.slice(colonIdx + 1).trim();
  }
  if (!clean || clean.includes("..") || clean.includes("/") || clean.includes("\\")) return "";
  return BG_TASK_SESSION_ID_RE.test(clean) ? clean : "";
}

export function normalizeAntigravityBgTaskId(rawTaskId) {
  const clean = String(rawTaskId || "").trim();
  if (!clean || clean.includes("\0") || clean.includes("..") || clean.includes("/") || clean.includes("\\")) {
    return "";
  }
  return BG_TASK_ID_VALID_RE.test(clean) ? clean : "";
}

export function readAntigravityBgTaskLogTail(
  rawSessionId,
  rawTaskId,
  { homeDir = os.homedir(), brainDir = "", lines = 80, maxBytes = 32768 } = {}
) {
  const sessionId = normalizeAntigravityBgTaskSessionId(rawSessionId);
  if (!sessionId) {
    return { ok: false, status: 400, error: "Invalid sessionId" };
  }
  const taskId = normalizeAntigravityBgTaskId(rawTaskId);
  if (!taskId) {
    return { ok: false, status: 400, error: "Invalid taskId" };
  }
  const clampedLines = Math.max(1, Math.min(400, Number(lines) || 80));
  const clampedMaxBytes = Math.max(1024, Math.min(262144, Number(maxBytes) || 32768));
  const candidates = brainDir
    ? [{ storage: detectAntigravityStorageFromPath(brainDir), dir: brainDir }]
    : resolveAntigravityBrainDirs(homeDir);

  for (const cand of candidates) {
    const tasksDir = path.resolve(cand.dir, sessionId, ".system_generated", "tasks");
    const expectedName = `${taskId}.log`;
    const targetPath = path.resolve(tasksDir, expectedName);
    const rel = path.relative(tasksDir, targetPath);
    if (!rel || rel !== expectedName || rel.startsWith("..") || path.isAbsolute(rel)) {
      return { ok: false, status: 400, error: "Invalid log path" };
    }
    if (!existsSync(targetPath)) continue;
    let realTasksDir = "";
    let realTarget = "";
    try {
      realTasksDir = realpathSync(tasksDir);
      realTarget = realpathSync(targetPath);
    } catch {
      continue;
    }
    const realRel = path.relative(realTasksDir, realTarget);
    if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
      return { ok: false, status: 403, error: "Log path outside allowed directory" };
    }
    let st;
    try {
      st = statSync(realTarget);
    } catch {
      continue;
    }
    if (!st.isFile()) {
      return { ok: false, status: 400, error: "Target is not a regular file" };
    }
    const totalBytes = Number(st.size || 0);
    const readStart = Math.max(0, totalBytes - clampedMaxBytes);
    const readLen = totalBytes - readStart;
    let rawText = "";
    if (readLen > 0) {
      let fd = null;
      try {
        fd = openSync(realTarget, "r");
        const buf = Buffer.allocUnsafe(readLen);
        const bytesRead = readSync(fd, buf, 0, readLen, readStart);
        rawText = buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        if (fd !== null) {
          try { closeSync(fd); } catch {}
        }
      }
    }
    let truncated = readStart > 0;
    if (truncated) {
      const nlIdx = rawText.indexOf("\n");
      if (nlIdx >= 0) rawText = rawText.slice(nlIdx + 1);
    }
    const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const allLines = normalized.length > 0 ? normalized.split("\n") : [];
    if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
      allLines.pop();
    }
    if (allLines.length > clampedLines) {
      truncated = true;
    }
    const tailLines = allLines.slice(-clampedLines);
    const text = sanitizeSensitiveText(tailLines.join("\n"));
    return {
      ok: true,
      exists: true,
      sessionId,
      taskId,
      text,
      lineCount: tailLines.length,
      totalBytes,
      updatedAt: st.mtimeMs ? new Date(st.mtimeMs).toISOString() : "",
      truncated,
    };
  }

  return {
    ok: true,
    exists: false,
    sessionId,
    taskId,
    text: "",
    lineCount: 0,
    totalBytes: 0,
    updatedAt: "",
    truncated: false,
  };
}

export function readAntigravityDefaultPlanModel(homeDir = os.homedir()) {
  const statePath = path.join(homeDir, ".gemini", "antigravity", "antigravity_state.pbtxt");
  if (!existsSync(statePath)) return "";
  try {
    const raw = readFileSync(statePath, "utf8");
    const match = raw.match(/^\s*last_selected_agent_model\s*:\s*(MODEL_[A-Z0-9_]+)\s*$/m);
    return match ? match[1].trim() : "";
  } catch {
    return "";
  }
}

export function findActiveAntigravityHub(daemonDirOverride = "") {
  const daemonDir = daemonDirOverride || resolveAntigravityDaemonDir();
  if (!existsSync(daemonDir)) return null;
  let files = [];
  try {
    files = readdirSync(daemonDir)
      .filter((name) => /^hub_.*\.json$/i.test(name))
      .map((name) => {
        const full = path.join(daemonDir, name);
        return { full, mtimeMs: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return null;
  }

  for (const item of files) {
    try {
      const data = JSON.parse(readFileSync(item.full, "utf8"));
      const pid = Number(data?.pid);
      const httpPort = Number(data?.httpPort);
      const csrfToken = String(data?.csrfToken || "");
      if (isPidAlive(pid) && httpPort > 0 && csrfToken) {
        return { pid, httpPort, csrfToken };
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function buildAgentApiEnv(hub) {
  const env = childEnvironment();
  for (const key of Object.keys(env)) {
    if (/^ANTIGRAVITY_/i.test(key)) {
      delete env[key];
    }
  }
  env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${hub.httpPort}`;
  env.ANTIGRAVITY_CSRF_TOKEN = hub.csrfToken;
  return env;
}

export function fingerprintTranscriptEntry(entry) {
  if (!entry || typeof entry !== "object") return "";
  return JSON.stringify({
    type: entry.type || "",
    status: entry.status || "",
    timestamp: entry.timestamp || entry.created_at || entry.time || "",
    content: sanitizeSensitiveText(entry.content || ""),
    toolCalls: Array.isArray(entry.tool_calls)
      ? entry.tool_calls.map((tc) => ({ id: tc?.id || "", name: tc?.name || "" }))
      : [],
  });
}

export function readTranscriptTail(conversationId, maxLines = 12, brainDir = "") {
  const loc = findAntigravityTranscriptLocation(conversationId, {
    ...(brainDir ? { brainDir } : {}),
  });
  const target = loc?.filePath || "";
  if (!target) {
    return {
      entries: [],
      mtimeMs: 0,
      size: 0,
      lineCount: 0,
      tailFingerprint: "",
      plannerLineIndex: -1,
      plannerFingerprint: "",
      activeBackgroundTasks: [],
      pendingSubagents: [],
    };
  }

  try {
    const st = statSync(target);
    const raw = readFileSync(target, "utf8");
    const allLines = raw.split(/\r?\n/).filter(Boolean);
    const lineCount = allLines.length;
    const startIdx = Math.max(0, lineCount - maxLines);
    const lines = allLines.slice(startIdx);
    const entries = [];
    let plannerLineIndex = -1;
    let plannerEntry = null;
    let skippedLines = 0;
    for (let i = 0; i < lines.length; i += 1) {
      try {
        const parsed = JSON.parse(lines[i]);
        entries.push(parsed);
        if (parsed?.type === "PLANNER_RESPONSE" || parsed?.type === "CORTEX_STEP_TYPE_ASK_QUESTION") {
          plannerLineIndex = startIdx + i;
          plannerEntry = parsed;
        }
      } catch {
        skippedLines += 1;
        continue;
      }
    }
    const lookbackFloor = Math.max(0, lineCount - Math.max(maxLines, MAX_TURN_LOOKBACK_LINES));
    let turnStartIdx = lookbackFloor;
    let roomTaskId = "";
    for (let i = lineCount - 1; i >= lookbackFloor; i -= 1) {
      const rawLine = allLines[i];
      if (!rawLine.includes("USER_INPUT") && !rawLine.includes('"USER_EXPLICIT"') && !rawLine.includes('"USER"')) {
        continue;
      }
      try {
        const parsed = JSON.parse(rawLine);
        if (isTurnBoundaryUserEntry(parsed)) {
          turnStartIdx = i;
          if (parsed.type === "USER_INPUT" && typeof parsed.content === "string") {
            roomTaskId = /^(?:<USER_REQUEST>\s*)?\[LocalMCP room task (tsk_[a-f0-9]{16})\]\r?\n/.exec(parsed.content)?.[1] || "";
          }
          break;
        }
      } catch {
        continue;
      }
    }
    const bgTracker = createBackgroundTaskTracker();
    for (let i = turnStartIdx; i < lineCount; i += 1) {
      if (i >= startIdx) {
        break;
      }
      try {
        feedBackgroundTaskTracker(bgTracker, JSON.parse(allLines[i]));
      } catch {
        roomTaskId = "";
        continue;
      }
    }
    for (const entry of entries) {
      feedBackgroundTaskTracker(bgTracker, entry);
    }
    const lastEntry = entries.length ? entries[entries.length - 1] : null;
    return {
      entries,
      mtimeMs: st.mtimeMs,
      size: st.size,
      lineCount,
      skippedLines,
      roomTaskId,
      tailFingerprint: fingerprintTranscriptEntry(lastEntry),
      plannerLineIndex,
      plannerFingerprint: fingerprintTranscriptEntry(plannerEntry),
      activeBackgroundTasks: Array.from(bgTracker.activeTasks.values()),
      pendingSubagents: Array.from(bgTracker.pendingSubagents.values()),
    };
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.error(`[AntigravityTranscript] Failed to read ${target}:`, err instanceof Error ? err.message : String(err));
    }
    return {
      entries: [],
      mtimeMs: 0,
      size: 0,
      lineCount: 0,
      skippedLines: 0,
      tailFingerprint: "",
      plannerLineIndex: -1,
      plannerFingerprint: "",
      activeBackgroundTasks: [],
      pendingSubagents: [],
      ...(err?.code !== "ENOENT" ? { error: err instanceof Error ? err.message : String(err) } : {}),
    };
  }
}

function extractAskSummary(entry, rawArgs, fallback = "") {
  const args =
    typeof rawArgs === "string"
      ? (() => {
          try {
            return JSON.parse(rawArgs);
          } catch {
            return {};
          }
        })()
      : rawArgs && typeof rawArgs === "object"
      ? rawArgs
      : {};
  const q0 = Array.isArray(args.questions) ? args.questions[0]?.question : "";
  const cand = q0 || args.question || args.prompt || entry?.content || fallback || "";
  return sanitizeSensitiveText(String(cand || "")).trim().slice(0, 600);
}

function isWaitingToolStatus(status) {
  return /(?:wait|pending_confirmation|requires_confirmation|pending_approval|approval)/i.test(String(status || ""));
}

export function inferAntigravityState(entries, mtimeMs, nowMs = Date.now(), options = {}) {
  if (!entries.length) {
    return { status: "working", summary: "", inputRequests: null };
  }
  const last = entries[entries.length - 1];
  const ageMs = nowMs - mtimeMs;
  const lastUserIndex = entries.findLastIndex((e) => isTurnBoundaryUserEntry(e));
  const currentTurn = entries.slice(lastUserIndex + 1);
  const lastPlanner = [...currentTurn].reverse().find((e) => e.type === "PLANNER_RESPONSE");
  const contentPreview = sanitizeSensitiveText(lastPlanner?.content || "").trim();
  const activeBackgroundTasks = Array.isArray(options?.activeBackgroundTasks)
    ? options.activeBackgroundTasks
    : collectPendingAsyncWork(entries).activeBackgroundTasks;
  const bgTimeoutMs = Number.isFinite(options?.backgroundTaskTimeoutMs)
    ? Number(options.backgroundTaskTimeoutMs)
    : BACKGROUND_TASK_STALE_TIMEOUT_MS;
  const hasActiveBackgroundTasks =
    activeBackgroundTasks.length > 0 && (mtimeMs <= 0 || ageMs <= bgTimeoutMs);

  if (last.type === "TASK_COMPLETE") {
    return {
      status: contentPreview ? "completed" : "failed",
      summary: contentPreview.slice(0, 2000),
      inputRequests: null,
    };
  }

  if (last.type === "CORTEX_STEP_TYPE_ASK_QUESTION") {
    const stepStatus = String(last.status || "").trim();
    if (!/^(?:cancel(?:led|ed)?|error|failed|done|completed)$/i.test(stepStatus)) {
      const reqId = String(last.id || last.step_id || "").trim();
      const promptText = extractAskSummary(last, last.args ?? last.arguments ?? last.ask_question ?? last.payload, contentPreview);
      return {
        status: "input_required",
        summary: promptText || "Waiting for user input via ask_question.",
        inputRequests: {
          ask_question: {
            kind: "question",
            ...(reqId ? { requestId: reqId } : {}),
            prompt: promptText || "Agent requested user input.",
          },
        },
      };
    }
  }

  if (last.type === "PLANNER_RESPONSE") {
    const toolCalls = Array.isArray(last.tool_calls) ? last.tool_calls : [];
    const askCall = toolCalls.find((tc) => tc?.name === "ask_question" && !/^(?:cancel(?:led|ed)?|error|failed)$/i.test(String(tc?.status || "")));
    if (askCall) {
      const reqId = String(askCall.id || "").trim();
      const promptText = extractAskSummary(last, askCall.args ?? askCall.arguments, contentPreview) || contentPreview.slice(0, 600);
      return {
        status: "input_required",
        summary: promptText || "Waiting for user input via ask_question.",
        inputRequests: {
          ask_question: {
            kind: "question",
            ...(reqId ? { requestId: reqId } : {}),
            prompt: promptText || "Agent requested user input.",
          },
        },
      };
    }
    const waitingCall = toolCalls.find((tc) => isWaitingToolStatus(tc?.status));
    if (waitingCall) {
      const args = waitingCall.args && typeof waitingCall.args === "object" ? waitingCall.args : {};
      const cmd = sanitizeSensitiveText(String(args.CommandLine || args.command || args.Path || args.TargetFile || "")).trim();
      const reqId = String(waitingCall.id || "").trim();
      const title = sanitizeSensitiveText(String(waitingCall.name || "tool")).trim();
      const summary = cmd ? `${title}: ${cmd}` : contentPreview.slice(0, 400) || `Waiting approval for ${title}`;
      return {
        status: "input_required",
        summary,
        inputRequests: {
          approval: {
            kind: "approval",
            ...(reqId ? { requestId: reqId } : {}),
            toolName: title,
            ...(cmd ? { command: cmd } : {}),
            summary,
          },
        },
      };
    }
    if (toolCalls.length === 0 && last.status === "DONE") {
      if (hasActiveBackgroundTasks) {
        return {
          status: "working",
          summary:
            contentPreview.slice(0, 600) ||
            `Waiting for background task (${activeBackgroundTasks[0].taskId})`,
          inputRequests: null,
          activeBackgroundTasks,
          hasActiveBackgroundTasks: true,
        };
      }
      return {
        status: contentPreview ? "completed" : "failed",
        summary: contentPreview.slice(0, 2000),
        inputRequests: null,
      };
    }
  }

  if (isWaitingToolStatus(last.status)) {
    const summary = contentPreview.slice(0, 600) || `Waiting confirmation (${last.type || "step"})`;
    return {
      status: "input_required",
      summary,
      inputRequests: {
        approval: {
          kind: "approval",
          ...(last.id ? { requestId: String(last.id) } : {}),
          summary,
        },
      },
    };
  }

  if (
    !hasActiveBackgroundTasks &&
    ageMs > 180_000 &&
    lastPlanner &&
    (!Array.isArray(lastPlanner.tool_calls) || lastPlanner.tool_calls.length === 0)
  ) {
    return {
      status: contentPreview ? "completed" : "failed",
      summary: contentPreview.slice(0, 2000),
      inputRequests: null,
    };
  }

  return {
    status: "working",
    summary: contentPreview.slice(0, 600) || `Last step: ${last.type || "running"}`,
    inputRequests: null,
    ...(hasActiveBackgroundTasks ? { activeBackgroundTasks, hasActiveBackgroundTasks: true } : {}),
  };
}

export function captureTranscriptBaseline(conversationId, brainDir = resolveAntigravityBrainDir(), nowMs = Date.now()) {
  if (!conversationId) {
    return {
      dispatchedAtMs: nowMs,
      baselineMtimeMs: 0,
      baselineSize: 0,
      baselineLineCount: 0,
      baselineSummary: "",
      baselineTailFingerprint: "",
      baselinePlannerLineIndex: -1,
      baselinePlannerFingerprint: "",
    };
  }
  const tail = readTranscriptTail(conversationId, 16, brainDir);
  const inferred = inferAntigravityState(tail.entries, tail.mtimeMs, nowMs);
  return {
    dispatchedAtMs: nowMs,
    baselineMtimeMs: tail.mtimeMs,
    baselineSize: tail.size,
    baselineLineCount: tail.lineCount,
    baselineSummary: inferred.summary || "",
    baselineTailFingerprint: tail.tailFingerprint || "",
    baselinePlannerLineIndex: tail.plannerLineIndex,
    baselinePlannerFingerprint: tail.plannerFingerprint || "",
  };
}

export function hasDispatchBaseline(task) {
  if (!task || typeof task !== "object") return false;
  return (
    Number.isFinite(task.dispatchedAtMs) ||
    Number.isFinite(task.baselineMtimeMs) ||
    Number.isFinite(task.baselineLineCount) ||
    typeof task.baselineSummary === "string" ||
    typeof task.baselineTailFingerprint === "string" ||
    typeof task.baselinePlannerFingerprint === "string"
  );
}

export function isTranscriptStillAtBaseline(tail, inferred, task, nowMs, waitWindowMs = DEFAULT_STALE_REPLY_WAIT_WINDOW_MS) {
  if (!hasDispatchBaseline(task)) return false;

  const baselineMtimeMs = Number.isFinite(task.baselineMtimeMs) ? Number(task.baselineMtimeMs) : 0;
  const baselineSize = Number.isFinite(task.baselineSize) ? Number(task.baselineSize) : 0;
  const baselineLineCount = Number.isFinite(task.baselineLineCount) ? Number(task.baselineLineCount) : 0;
  const baselineSummary = typeof task.baselineSummary === "string" ? task.baselineSummary : "";
  const baselineTailFingerprint =
    typeof task.baselineTailFingerprint === "string" ? task.baselineTailFingerprint : "";
  const baselinePlannerFingerprint =
    typeof task.baselinePlannerFingerprint === "string" ? task.baselinePlannerFingerprint : "";
  const dispatchedAtMs = Number.isFinite(task.dispatchedAtMs)
    ? Number(task.dispatchedAtMs)
    : Date.parse(task.createdAt || "") || 0;

  const hadExistingTranscript =
    baselineMtimeMs > 0 ||
    baselineLineCount > 0 ||
    baselineSize > 0 ||
    Boolean(baselineTailFingerprint) ||
    Boolean(baselinePlannerFingerprint) ||
    Boolean(baselineSummary);

  if (!hadExistingTranscript) {
    return tail.entries.length === 0;
  }

  if (tail.entries.length === 0) {
    return true;
  }

  const hasNewPlannerLine = baselineLineCount > 0 && tail.plannerLineIndex >= baselineLineCount;
  const tailChanged = Boolean(baselineTailFingerprint) && tail.tailFingerprint !== baselineTailFingerprint;
  const plannerChanged =
    Boolean(baselinePlannerFingerprint) && tail.plannerFingerprint !== baselinePlannerFingerprint;
  const summaryChanged = Boolean(baselineSummary) && inferred.summary !== baselineSummary;

  if (hasNewPlannerLine) {
    return false;
  }

  if (
    inferred?.status === "input_required" &&
    (tail.lineCount > baselineLineCount || tailChanged || (tail.mtimeMs > baselineMtimeMs && summaryChanged))
  ) {
    return false;
  }

  if (baselineLineCount > 0 && tail.lineCount > baselineLineCount && !hasNewPlannerLine) {
    return true;
  }

  const exactContentUnchanged =
    baselineLineCount > 0 &&
    tail.lineCount === baselineLineCount &&
    (baselineSize <= 0 || tail.size === baselineSize) &&
    (!baselineTailFingerprint || !tailChanged) &&
    (!baselinePlannerFingerprint || !plannerChanged) &&
    (!baselineSummary || !summaryChanged);

  if (exactContentUnchanged) {
    return true;
  }

  if (tail.mtimeMs <= baselineMtimeMs && !plannerChanged && !summaryChanged && !tailChanged) {
    return true;
  }

  const elapsedMs = dispatchedAtMs > 0 ? Math.max(0, nowMs - dispatchedAtMs) : 0;
  const replyUnchanged =
    (!baselinePlannerFingerprint || !plannerChanged) &&
    (!baselineTailFingerprint || !tailChanged) &&
    (!baselineSummary || !summaryChanged);

  if (replyUnchanged && elapsedMs < waitWindowMs) {
    return true;
  }

  return false;
}

export function parseAgyStreamLine(line, state) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return;
  try {
    const obj = JSON.parse(trimmed);
    const sid =
      obj.conversation_id ||
      obj.conversationId ||
      obj.session_id ||
      obj.sessionId ||
      obj.result?.conversation_id ||
      obj.step_update?.conversation_id;
    if (typeof sid === "string" && sid.trim()) {
      state.sessionId = sid.trim();
    }
    if (typeof obj.result === "string" && obj.result.trim()) {
      state.finalMessage = obj.result;
    } else if (typeof obj.result?.response === "string" && obj.result.response.trim()) {
      state.finalMessage = obj.result.response;
    } else if (typeof obj.step_update?.text_delta === "string" && obj.step_update.text_delta) {
      state.finalMessage = `${state.finalMessage || ""}${obj.step_update.text_delta}`;
    } else if (typeof obj.text === "string" && obj.text) {
      state.finalMessage = obj.type === "delta" ? `${state.finalMessage}${obj.text}` : obj.text;
    } else if (typeof obj.delta === "string" && obj.delta) {
      state.finalMessage = `${state.finalMessage}${obj.delta}`;
    } else if (typeof obj.message?.content === "string" && obj.message.content) {
      state.finalMessage = obj.message.content;
    } else if (Array.isArray(obj.message?.content)) {
      const joined = obj.message.content
        .map((item) => (typeof item === "string" ? item : item?.text || ""))
        .filter(Boolean)
        .join("\n");
      if (joined) state.finalMessage = joined;
    }
  } catch {
    const uuidHit = trimmed.match(UUID_FIND_RE);
    if (uuidHit && !state.sessionId) state.sessionId = uuidHit[0];
    if (!state.finalMessage) state.finalMessage = trimmed;
  }
}

export function buildAgyArgs({ prompt, model = "", effort = "", profile = "", mode = "", conversationId = "", cwd = "" }) {
  const resolvedMode = ["accept-edits", "plan"].includes(mode)
    ? mode
    : ["accept-edits", "plan"].includes(profile)
    ? profile
    : "accept-edits";
  const resolved = model
    ? resolveAntigravityModelAndEffort({ model, effort, allowDefaultFallback: false })
    : { slugModel: "", effort: mapEffortForAgy(effort) };
  const effectiveModel = resolved.slugModel || (String(model || "").trim() && !/^MODEL_[A-Z0-9_]+$/i.test(String(model).trim()) ? String(model).trim() : "");
  const effectiveEffort = resolved.effort || mapEffortForAgy(effort);
  const args = ["--output-format", "stream-json", "--mode", resolvedMode];
  if (resolvedMode !== "plan") {
    args.push("--dangerously-skip-permissions");
  }
  if (cwd && !conversationId) args.push("--add-dir", cwd);
  if (effectiveModel) args.push("--model", effectiveModel);
  if (effectiveEffort) args.push("--effort", effectiveEffort);
  if (conversationId) args.push("--conversation", conversationId);
  args.push("-p", prompt);
  return args;
}
