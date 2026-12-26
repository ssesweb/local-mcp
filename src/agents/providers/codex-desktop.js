import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { isResultVerificationOnlyTask, sanitizeSensitiveText } from "../store.js";
import { isUuid } from "./bin-resolve.js";
import { execCliCommand } from "./cli-runner.js";
import { createJsonlRpcProcess } from "./jsonl-rpc.js";

export const DESKTOP_WAKE = "codex_desktop_wake";
const CLAIM_TIMEOUT_MS = 90_000;
const VSCODE_WAKE_DELAY_MS = 15_000;
const VSCODE_WAKE_WINDOW_MS = 5_000;
const STOP_HINT = "The original Codex client owns this turn. Stop it there; LocalMCP cannot confirm remote interruption. Tracking continues.";
const PAUSED_QUEUE_HINT = "The original Codex client pauses queued follow-ups after an interrupted turn. Send a new message in that client first; opening the thread link alone does not resume the queue.";

async function desktopRunning(platform) {
  if (platform === "darwin") {
    const { stdout } = await execCliCommand("/bin/ps", ["-ax", "-o", "comm="]);
    return /\/(?:Codex|ChatGPT)\.app\/Contents\/MacOS\/(?:Codex|ChatGPT)$/m.test(stdout);
  }
  if (platform !== "win32") return false;
  const command = [
    "$session = (Get-Process -Id $PID).SessionId",
    "Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue |",
    "Where-Object { $_.SessionId -eq $session -and $_.Path -match '\\\\(?:OpenAI\\.Codex_[^\\\\]+\\\\app|Codex)\\\\(?:ChatGPT|Codex)\\.exe$' } |",
    "Select-Object -First 1 -ExpandProperty Id",
  ].join("\n");
  const { stdout } = await execCliCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { timeoutMs: 5000 });
  return /^\d+$/.test(stdout.trim());
}

async function vscodeCodexRunning(platform) {
  if (platform !== "win32") return false;
  const command = [
    "$session = (Get-Process -Id $PID).SessionId",
    "$extensionInstalled = @(Get-ChildItem (Join-Path $env:USERPROFILE '.vscode\\extensions') -Directory -Filter 'openai.chatgpt-*' -ErrorAction SilentlyContinue).Count -gt 0",
    "if (-not $extensionInstalled) { exit 0 }",
    "Get-Process -Name Code -ErrorAction SilentlyContinue |",
    "Where-Object { $_.SessionId -eq $session } |",
    "Select-Object -First 1 -ExpandProperty Id",
  ].join("\n");
  const { stdout } = await execCliCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { timeoutMs: 5000 });
  return /^\d+$/.test(stdout.trim());
}

export async function wakeDesktopThread(threadId, platform, config) {
  if (!isUuid(threadId)) throw new Error("Invalid Codex thread id");
  const target = "codex://threads/wake/" + threadId;
  if (platform === "darwin") return execCliCommand("/usr/bin/open", ["-g", target]);
  if (platform !== "win32") throw new Error("Unsupported desktop platform");
  const { openWin32TargetBackground } = await import("../../tools/window-capture.js");
  const { runPowerShell } = await import("../../tools/system.js");
  return openWin32TargetBackground({ target, isUrl: true, config, runPowerShellFn: runPowerShell });
}

async function openWindowsUrl(target, config) {
  const { openWin32TargetBackground } = await import("../../tools/window-capture.js");
  const { runPowerShell } = await import("../../tools/system.js");
  await openWin32TargetBackground({
    target,
    isUrl: true,
    config,
    runPowerShellFn: runPowerShell,
  });
}

export async function wakeVSCodeCodexThread(threadId, platform, config, {
  online = vscodeCodexRunning, open = openWindowsUrl,
} = {}) {
  if (!isUuid(threadId) || platform !== "win32" || !await online(platform)) return false;
  await open(`vscode://openai.chatgpt/local/${threadId}`, config);
  return true;
}

function history(home, read) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(path.join(home, "thread_history_1.sqlite"), { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

const ROLLOUT_RECEIPT_CACHE_LIMIT = 256;
const rolloutReceiptCache = new Map();

function cacheRolloutReceipt(cacheKey, receipt) {
  rolloutReceiptCache.delete(cacheKey);
  rolloutReceiptCache.set(cacheKey, receipt);
  while (rolloutReceiptCache.size > ROLLOUT_RECEIPT_CACHE_LIMIT) {
    rolloutReceiptCache.delete(rolloutReceiptCache.keys().next().value);
  }
}

function findRolloutFiles(home, threadId) {
  const root = path.join(home, "sessions");
  const archived = path.join(home, "archived_sessions");
  const needle = String(threadId || "").toLowerCase();
  const files = [];
  const walk = (dir, depth, maxDepth) => {
    if (!existsSync(dir)) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) walk(target, depth + 1, maxDepth);
      } else if (
        entry.isFile() &&
        /\.jsonl$/i.test(entry.name) &&
        (!needle || entry.name.toLowerCase().includes(needle))
      ) {
        files.push(target);
      }
    }
  };
  walk(root, 0, 3);
  walk(archived, 0, 0);
  return files;
}

function readDesktopTurnFromRollout(home, threadId, clientId) {
  for (const filePath of findRolloutFiles(home, threadId)) {
    let stat;
    try { stat = statSync(filePath); } catch { continue; }
    const cacheKey = `${filePath}:${stat.size}:${stat.mtimeMs}:${clientId}`;
    if (rolloutReceiptCache.has(cacheKey)) {
      const cached = rolloutReceiptCache.get(cacheKey);
      cacheRolloutReceipt(cacheKey, cached);
      if (cached) return cached;
      continue;
    }
    let matched = false;
    let matchedTurnId = "";
    let currentTurnId = "";
    let finalText = "";
    let receipt = null;
    try {
      const source = readFileSync(filePath, "utf8");
      for (const line of source.split("\n")) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const payload = row?.payload || {};
        if (row.type === "turn_context" && payload.turn_id) currentTurnId = String(payload.turn_id);
        if (payload.type === "task_started" && payload.turn_id) currentTurnId = String(payload.turn_id);
        if (payload.type === "user_message" && String(payload.client_id || "") === String(clientId)) {
          matched = true;
          matchedTurnId = String(payload.turn_id || currentTurnId || "");
          continue;
        }
        if (!matched) continue;
        const eventTurnId = String(payload.turn_id || payload.turn_attribution?.turn_id || "");
        if (matchedTurnId && eventTurnId && eventTurnId !== matchedTurnId) continue;
        if (payload.type === "task_complete") {
          receipt = {
            id: String(payload.turn_id || matchedTurnId || clientId),
            status: "completed",
            text: String(payload.last_agent_message || finalText || ""),
          };
          break;
        }
        if (payload.type === "task_aborted" || payload.type === "turn_aborted") {
          receipt = { id: String(payload.turn_id || matchedTurnId || clientId), status: "interrupted" };
          break;
        }
        if (payload.type === "agent_message" && payload.message) finalText = String(payload.message);
      }
      if (!receipt && matched) {
        receipt = { id: matchedTurnId || String(clientId), status: "inProgress" };
        if (finalText) receipt.text = finalText;
      }
    } catch {
      receipt = null;
    }
    cacheRolloutReceipt(cacheKey, receipt);
    if (receipt) return receipt;
  }
  return null;
}

export function readDesktopLatestTurn(home, threadId) {
  return history(home, (db) => db.prepare(
    "SELECT turn_id AS id, status FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1"
  ).get(threadId) || null);
}

// Another server's thread/turns/list can report "interrupted" for a live turn.
// Read the desktop's persisted turn and match our message, never the latest turn.
export function readDesktopTurn(home, threadId, clientId) {
  const persisted = history(home, (db) => {
    const row = db.prepare(
      "SELECT t.turn_id, t.status, t.error_json FROM thread_turns t JOIN thread_items i " +
      "ON t.thread_id=i.thread_id AND t.turn_id=i.turn_id WHERE i.thread_id=? AND i.item_type='userMessage' " +
      "AND json_extract(i.item_json, '$.clientId')=? LIMIT 1"
    ).get(threadId, clientId);
    if (!row) return null;
    const result = { id: row.turn_id, status: row.status };
    if (row.status === "failed" && row.error_json) result.error = JSON.parse(row.error_json)?.message;
    if (row.status === "completed") {
      const messages = db.prepare(
        "SELECT item_json FROM thread_items WHERE thread_id=? AND turn_id=? AND item_type='agentMessage' ORDER BY rollout_ordinal DESC"
      ).all(threadId, row.turn_id).map((item) => JSON.parse(item.item_json));
      result.text = (messages.find((item) => item.phase === "final_answer") || messages[0])?.text;
    }
    return result;
  });
  return persisted || readDesktopTurnFromRollout(home, threadId, clientId);
}

async function withServer(options, fn) {
  const rpc = createJsonlRpcProcess({ ...options, args: ["app-server"], defaultTimeoutMs: 12_000 });
  try {
    await rpc.request("initialize", {
      clientInfo: { name: "local_mcp_desktop", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    rpc.notify("initialized", {});
    return await fn(rpc);
  } finally {
    await rpc.close();
  }
}

async function supportsQueue(rpc) {
  // Intentionally omit all required parameters. This cannot enqueue a message.
  try {
    await rpc.request("thread/queue/add", {});
  } catch (err) {
    return [-32600, -32602].includes(err.code) && /missing field .threadId./i.test(err.message);
  }
  return false;
}

function failure(message) {
  const statusMessage = sanitizeSensitiveText(message);
  return { status: "failed", statusMessage, error: { code: -32000, message: statusMessage } };
}

export function createDesktopDispatch({
  config, env, homeDir, findBin, platform = process.platform, online = desktopRunning,
  wake = wakeDesktopThread, wakeVSCode = wakeVSCodeCodexThread, vscodeOnline = vscodeCodexRunning,
  server = withServer, read = readDesktopTurn,
  readLatest = readDesktopLatestTurn, now = Date.now,
}) {
  const home = path.resolve(homeDir, ".codex");
  const options = () => ({ bin: findBin(), cwd: homeDir, env });
  const active = new Map();
  let lastLiveStatusReadAt = -Infinity;
  const vscodeWakeAttempted = new Set();
  function queuePaused(threadId) {
    try {
      return readLatest(home, threadId)?.status === "interrupted";
    } catch {
      // Older clients may not expose the paginated history projection.
      return false;
    }
  }
  function track(task, taskId) {
    const until = task?.ttlMs && task.createdAt ? Date.parse(task.createdAt) + task.ttlMs : Infinity;
    active.set(task.sessionId, { taskId, until, messageId: task.desktopMessageId });
  }

  function untrack(task) {
    // An old task receipt must not clear a newer task in the same conversation.
    if (active.get(task.sessionId)?.taskId === task.taskId) active.delete(task.sessionId);
    vscodeWakeAttempted.delete(task.taskId || task.desktopMessageId);
  }

  function terminalReceipt(task, turn) {
    if (!turn || !["completed", "failed", "interrupted", "cancelled"].includes(turn.status)) return null;
    untrack(task);
    const receipt = { desktopTurnId: turn.id, desktopTurnStatus: turn.status, inputRequests: null, remoteStopSupported: false };
    if (turn.status === "interrupted" || turn.status === "cancelled") {
      return { ...receipt, status: "cancelled", statusMessage: "Interrupted in the original Codex client" };
    }
    if (turn.status === "failed") return { ...receipt, ...failure(turn.error || "Codex Desktop turn failed") };
    const summary = sanitizeSensitiveText(turn.text || "").trim();
    if (!summary) return { ...receipt, ...failure("Codex Desktop completed without an agent response") };
    return { ...receipt, status: "completed", statusMessage: "Codex Desktop completed", result: { summary, sessionId: task.sessionId } };
  }

  function sessions() {
    // A UI snapshot asks for live statuses once per conversation. Read SQLite
    // once per refresh window, not hundreds of times on the HTTP event loop.
    const checkedAt = now();
    if (checkedAt - lastLiveStatusReadAt < 1000) return active;
    lastLiveStatusReadAt = checkedAt;
    for (const [id, { until, messageId, taskId }] of active) {
      try {
        const turn = messageId ? read(home, id, messageId) : null;
        if (turn && ["completed", "failed", "interrupted", "cancelled"].includes(turn.status)) {
          active.delete(id);
          vscodeWakeAttempted.delete(taskId || messageId);
        } else if (!turn && now() >= until) {
          active.delete(id);
          vscodeWakeAttempted.delete(taskId || messageId);
        }
      } catch {
        if (now() >= until) {
          active.delete(id);
          vscodeWakeAttempted.delete(taskId || messageId);
        }
      }
    }
    return active;
  }

  async function enqueueAndWake({ threadId, opts, prompt, taskId, store, checkQueueSupport = false, vscodeOnly = false }) {
    const clientId = randomUUID();
    const meta = {
      sessionId: threadId, transport: DESKTOP_WAKE, foregroundVisible: false, remoteStopSupported: false,
      desktopMessageId: clientId, desktopQueuedAt: Date.now(),
      ...(vscodeOnly ? { desktopVSCodeWakeAttemptedAt: Date.now() } : {}),
    };
    let statusMessage = vscodeOnly ? "Waiting for the original thread's reply" : "Waiting for Codex Desktop";
    let submitted = false;
    let unsupported = false;
    try {
      await server(opts, async (rpc) => {
        if (checkQueueSupport && !await supportsQueue(rpc)) {
          unsupported = true;
          return;
        }
        // Once submission starts, neither exec nor turn/start is a safe fallback.
        store?.updateTask(taskId, meta);
        submitted = true;
        const { queuedSubmission } = await rpc.request("thread/queue/add", {
          threadId, clientUserMessageId: clientId, input: [{ type: "text", text: prompt }],
        });
        meta.desktopQueueId = queuedSubmission.id;
        store?.updateTask(taskId, { desktopQueueId: meta.desktopQueueId });
      });
    } catch (err) {
      if (!submitted || typeof err.code === "number") throw err;
      statusMessage = "Queue acknowledgement unknown. Tracking the original message without resending.";
    }
    if (unsupported) return { fallbackReason: "queue_unsupported" };
    track(store?.getTask?.(taskId) || meta, taskId);
    try {
      const requested = vscodeOnly
        ? await wakeVSCode(threadId, platform, config)
        : await wake(threadId, platform, config);
      if (vscodeOnly) {
        meta.desktopVSCodeWakeStatus = requested ? "requested" : "not_running";
        store?.updateTask(taskId, { desktopVSCodeWakeStatus: meta.desktopVSCodeWakeStatus });
        if (!requested) statusMessage = "Queued in the original thread; VS Code could not be opened. Waiting for its reply.";
      }
    } catch (err) {
      if (vscodeOnly) {
        meta.desktopVSCodeWakeStatus = "failed";
        meta.desktopVSCodeWakeError = sanitizeSensitiveText(String(err?.message || err)).slice(0, 500);
        store?.updateTask(taskId, {
          desktopVSCodeWakeStatus: meta.desktopVSCodeWakeStatus,
          desktopVSCodeWakeError: meta.desktopVSCodeWakeError,
        });
        statusMessage = "Queued in the original thread; VS Code wake failed. Waiting for its reply.";
      } else {
        statusMessage = sanitizeSensitiveText("Wake failed. Checking desktop queue: " + err.message);
      }
    }
    store?.updateTask(taskId, { status: "working", statusMessage });
    return { ...meta, delivered: Boolean(meta.desktopQueueId), queued: true, status: "working", statusMessage };
  }

  async function checkDesktopReady() {
    if (!["darwin", "win32"].includes(platform)) return "unsupported_platform";
    if (homeDir !== os.homedir() || (env.CODEX_HOME && path.resolve(env.CODEX_HOME) !== home)) {
      return "custom_codex_home";
    }
    if (!await online(platform).catch(() => false)) return "desktop_offline";
    try {
      read(home, randomUUID(), randomUUID());
    } catch {
      return "desktop_history_unavailable";
    }
    return "";
  }

  async function dispatch({ cwd, title, prompt, taskId, store }) {
    const notReady = await checkDesktopReady();
    if (notReady) return { fallbackReason: notReady };
    const opts = { ...options(), cwd: cwd || homeDir };
    // A loaded thread consumes its own queue. Close its creator before enqueueing.
    const threadId = await server(opts, async (rpc) => {
      if (!await supportsQueue(rpc)) return null;
      const { thread } = await rpc.request("thread/start", {
        cwd: opts.cwd, ephemeral: false, threadSource: "user", historyMode: "paginated",
      });
      if (!isUuid(thread?.id)) throw new Error("Invalid Codex desktop thread id");
      await rpc.request("thread/name/set", { threadId: thread.id, name: title.trim() || "LocalMCP" });
      return thread.id;
    });
    if (!threadId) return { fallbackReason: "queue_unsupported" };
    return enqueueAndWake({ threadId, opts, prompt, taskId, store, checkQueueSupport: false });
  }

  async function pushExisting({ threadId, cwd, prompt, taskId, store }) {
    if (!isUuid(threadId)) return { fallbackReason: "invalid_thread_id" };
    const notReady = await checkDesktopReady();
    let vscodeOnly = false;
    if (notReady === "desktop_offline") {
      if (platform !== "win32") return { fallbackReason: notReady };
      let vscodeAvailable = false;
      try { vscodeAvailable = await vscodeOnline(platform); } catch {}
      if (!vscodeAvailable) return { fallbackReason: notReady };
      try {
        read(home, randomUUID(), randomUUID());
      } catch {
        return { fallbackReason: "desktop_history_unavailable" };
      }
      vscodeOnly = true;
    } else if (notReady) {
      return { fallbackReason: notReady };
    }
    // The first-party queue intentionally pauses after an interrupted turn.
    // A deep link navigates but cannot acknowledge that pause. Fail before
    // enqueueing or opening another permission dialog, never replay via exec.
    if (queuePaused(threadId)) {
      throw Object.assign(new Error(PAUSED_QUEUE_HINT), {
        code: "CODEX_QUEUE_PAUSED_AFTER_INTERRUPT",
        issue: "session_input_required",
        nextStep: "Send a new message in the original Codex client, then retry this same session.",
      });
    }
    const opts = { ...options(), cwd: cwd || homeDir };
    return enqueueAndWake({ threadId, opts, prompt, taskId, store, checkQueueSupport: true, vscodeOnly });
  }

  async function inspect(task) {
    const elapsed = now() - task.desktopQueuedAt;
    const claimDeadline = Math.min(CLAIM_TIMEOUT_MS, (task.ttlMs || Infinity) / 2);
    const wakeKey = task.taskId || task.desktopMessageId;
    let turn;
    try {
      turn = read(home, task.sessionId, task.desktopMessageId);
    } catch (err) {
      if (elapsed < CLAIM_TIMEOUT_MS) return null;
      untrack(task);
      return failure("Cannot read Codex desktop history: " + err.message);
    }
    // Recover historical receipts before applying tracking timeouts. Exact native
    // completion is still valid after a reload or a stale UI verification marker.
    const settled = terminalReceipt(task, turn);
    if (settled) return settled;
    if (!turn && task.ttlMs && now() + 2000 >= Date.parse(task.createdAt) + task.ttlMs) {
      untrack(task);
      return failure("Desktop tracking timed out. Check the original thread before retrying.");
    }
    if (!turn && task.desktopQueueRemovalUnconfirmed) {
      return { statusMessage: "Queue removal outcome is unknown; do not resend this message yet." };
    }
    if (!turn && queuePaused(task.sessionId)) {
      if (task.desktopQueuePauseReason === "previous_turn_interrupted") return null;
      const cancelled = await cancel(task, { queueOnly: true });
      // A matching turn may have started while the queue was being checked.
      try {
        turn = read(home, task.sessionId, task.desktopMessageId);
      } catch {
        return {
          desktopQueuePauseReason: "queue_removal_unconfirmed",
          desktopQueueRemovalUnconfirmed: true,
          statusMessage: "Queue removal outcome is unknown; do not resend this message yet.",
        };
      }
      const completedDuringCheck = terminalReceipt(task, turn);
      if (completedDuringCheck) return completedDuringCheck;
      if (cancelled.ok && !turn) return failure(PAUSED_QUEUE_HINT + " This queued message was removed without sending.");
      if (!turn) {
        return {
          desktopQueuePauseReason: "previous_turn_interrupted",
          statusMessage: PAUSED_QUEUE_HINT + " Queue removal is unconfirmed; do not resend this message yet.",
        };
      }
    }
    let wakePatch = null;
    const wakeDelay = Math.min(VSCODE_WAKE_DELAY_MS, Math.max(0, claimDeadline - VSCODE_WAKE_WINDOW_MS));
    if (!turn && platform === "win32" && elapsed >= wakeDelay && elapsed + VSCODE_WAKE_WINDOW_MS <= claimDeadline &&
      !task.desktopVSCodeWakeAttemptedAt && !vscodeWakeAttempted.has(wakeKey)) {
      const desktopAvailable = await online(platform).catch(() => false);
      if (!desktopAvailable) {
        const vscodeAvailable = await vscodeOnline(platform).catch(() => false);
        if (vscodeAvailable) {
          vscodeWakeAttempted.add(wakeKey);
          wakePatch = { desktopVSCodeWakeAttemptedAt: now() };
          try {
            const requested = await wakeVSCode(task.sessionId, platform, config);
            wakePatch.desktopVSCodeWakeStatus = requested ? "requested" : "not_running";
            if (requested) wakePatch.statusMessage = "Waiting for the original Codex client; VS Code may require permission to open the thread link.";
          } catch (err) {
            wakePatch.desktopVSCodeWakeStatus = "failed";
            wakePatch.desktopVSCodeWakeError = sanitizeSensitiveText(String(err?.message || err)).slice(0, 500);
            wakePatch.statusMessage = "VS Code wake failed; still checking the original queued message.";
          }
        }
      }
    }
    if (!turn && elapsed < claimDeadline) return wakePatch;
    if (turn?.status === "inProgress") {
      track(task, task.taskId);
      if (isResultVerificationOnlyTask(task)) return {
        desktopTurnId: turn.id, desktopTurnStatus: turn.status, status: "working", inputRequests: null,
        statusMessage: "Running in the original Codex client", remoteStopSupported: false,
      };
      return task.desktopTurnId ? null : {
        desktopTurnId: turn.id, statusMessage: "Running in Codex Desktop", remoteStopSupported: false,
      };
    }
    untrack(task);
    if (!turn) {
      const cancelled = await cancel(task, { queueOnly: true });
      let claimed;
      try {
        claimed = read(home, task.sessionId, task.desktopMessageId);
      } catch {
        return {
          desktopQueueRemovalUnconfirmed: true,
          statusMessage: "Queue removal outcome is unknown; do not resend this message yet.",
        };
      }
      const completedDuringCheck = terminalReceipt(task, claimed);
      if (completedDuringCheck) return completedDuringCheck;
      if (claimed) { track(task, task.taskId); return null; }
      if (cancelled.ok) return failure("Desktop did not claim the queued message. Removed from queue.");
      return failure("Desktop did not acknowledge the message. Check the queue before retrying.");
    }
    return failure(turn.error || "Unknown Codex Desktop turn status");
  }

  async function cancel(task, { queueOnly = false } = {}) {
    const threadId = task.sessionId;
    const current = () => read(home, threadId, task.desktopMessageId);
    let stopped = false;
    try {
      if (["completed", "failed", "interrupted", "cancelled"].includes(current()?.status)) {
        untrack(task);
        return { ok: true, alreadySettled: true, processKilled: false, remoteStopSupported: false };
      }
      stopped = await server(options(), async (rpc) => {
        const turn = current();
        if (!turn && task.desktopMessageId) {
          const { data } = await rpc.request("thread/queue/list", { threadId });
          const queued = data.find((q) => q.clientUserMessageId === task.desktopMessageId);
          if (!queued || (task.desktopQueueId && queued.id !== task.desktopQueueId)) return false;
          const { deleted } = await rpc.request("thread/queue/delete", { threadId, queuedSubmissionId: queued.id });
          return deleted === true && !current();
        }
        if (queueOnly) return false;
        if (turn?.status === "inProgress") await rpc.request("turn/interrupt", { threadId, turnId: turn.id });
        return ["interrupted", "cancelled"].includes(current()?.status);
      });
    } catch {
      // An independent server may not own the desktop turn.
    }
    if (stopped) {
      untrack(task);
    }
    return { ok: stopped, processKilled: false, remoteStopSupported: false, ...(!stopped ? { warning: STOP_HINT } : {}) };
  }

  return { dispatch, pushExisting, inspect, cancel, sessions };
}
