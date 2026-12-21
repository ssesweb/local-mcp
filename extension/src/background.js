/**
 * LocalMCP Web Planner - MV3 service worker.
 *
 * Owns pairing-code redemption, token storage and the loopback WebSocket.
 * The popup and content scripts only talk to this worker over extension
 * messaging; they never touch the token themselves.
 */

const DEFAULT_ENDPOINT = "http://127.0.0.1:20549";
const PORT_NAME = "localmcp-web-planner";
const ALARM_NAME = "web-planner-reconnect";
const STORAGE_KEYS = { endpoint: "webPlannerEndpoint", token: "webPlannerToken" };
const MAX_RECONNECT_ATTEMPTS = 5;

let socket = null;
let phase = "disconnected"; // disconnected | connecting | connected | error
let lastError = "";
let reconnectAttempt = 0;
let reconnectTimer = null;
let manualDisconnect = false;
const ports = new Set();
const promptCache = new Map();
const filePromptCache = new Map();

function getStateSnapshot() {
  return { connected: phase === "connected", phase, lastError, reconnectAttempt };
}

function stateMessage() {
  return { type: "web-planner:state", ...getStateSnapshot() };
}

function sendRuntimeMessage(message) {
  try {
    const pending = chrome.runtime.sendMessage(message);
    if (pending && typeof pending.catch === "function") pending.catch(() => {});
  } catch {}
}

function broadcast(message) {
  for (const port of ports) {
    try {
      port.postMessage(message);
    } catch {}
  }
  sendRuntimeMessage(message);
}

function broadcastState() {
  broadcast(stateMessage());
}

function rememberPromptMessage(message) {
  if (!message || message.type !== "web-planner:prompt") return;
  const runId = String(message.runId || "");
  if (!runId || typeof message.prompt !== "string" || !message.prompt) return;
  promptCache.set(runId, message);
  while (promptCache.size > 20) promptCache.delete(promptCache.keys().next().value);
}

function rememberFilePromptMessage(message) {
  if (!message || message.type !== "web-planner:file-prompt") return;
  const runId = String(message.runId || "");
  if (!runId) return;
  filePromptCache.set(runId, message);
  while (filePromptCache.size > 5) filePromptCache.delete(filePromptCache.keys().next().value);
}

function relayPlannerReply(message) {
  const runId = String(message?.runId || "");
  const text = typeof message?.text === "string" ? message.text : "";
  if (!runId || !text.trim()) return { ok: false, error: "invalid_reply" };
  return sendWsMessage({ type: "web-planner:reply", runId, text });
}

function sendWsMessage(payload) {
  if (!socket || socket.readyState !== 1) return { ok: false, error: "not_connected" };
  try {
    socket.send(JSON.stringify(payload));
    return { ok: true };
  } catch {
    return { ok: false, error: "send_failed" };
  }
}

function normalizeEndpoint(raw) {
  try {
    const url = new URL(String(raw || "").trim());
    if (url.protocol !== "http:") return "";
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return "";
    return url.origin;
  } catch {
    return "";
  }
}

function buildWebSocketUrl(endpoint, token) {
  const url = new URL(endpoint);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/api/web-planner/ws";
  url.search = `?token=${encodeURIComponent(token)}`;
  return url.toString();
}

async function loadSettings() {
  const stored = await chrome.storage.local.get({
    [STORAGE_KEYS.endpoint]: DEFAULT_ENDPOINT,
    [STORAGE_KEYS.token]: "",
  });
  return {
    endpoint: String(stored[STORAGE_KEYS.endpoint] || DEFAULT_ENDPOINT),
    token: String(stored[STORAGE_KEYS.token] || ""),
  };
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (manualDisconnect || reconnectTimer) return;
  if (reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
    phase = "error";
    lastError = "reconnect_failed";
    broadcastState();
    return;
  }
  const delayMs = Math.min(30000, 1000 * 2 ** reconnectAttempt);
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delayMs);
}

async function connect() {
  const { endpoint, token } = await loadSettings();
  if (!token) {
    phase = "disconnected";
    lastError = "not_paired";
    broadcastState();
    return { ok: false, error: "not_paired", ...getStateSnapshot() };
  }

  const cleanEndpoint = normalizeEndpoint(endpoint);
  if (!cleanEndpoint) {
    phase = "error";
    lastError = "endpoint_invalid";
    broadcastState();
    return { ok: false, error: "endpoint_invalid", ...getStateSnapshot() };
  }

  if (socket && socket.readyState <= 1) {
    return { ok: true, ...getStateSnapshot() };
  }

  clearReconnectTimer();
  manualDisconnect = false;
  phase = "connecting";
  lastError = "";
  broadcastState();

  let ws = null;
  try {
    ws = new WebSocket(buildWebSocketUrl(cleanEndpoint, token));
  } catch (error) {
    phase = "error";
    lastError = String(error?.message || error);
    broadcastState();
    return { ok: false, error: lastError, ...getStateSnapshot() };
  }
  socket = ws;

  ws.addEventListener("open", () => {
    if (socket !== ws) return;
    phase = "connected";
    lastError = "";
    reconnectAttempt = 0;
    broadcastState();
  });
  ws.addEventListener("message", event => {
    if (socket !== ws) return;
    let message = null;
    try {
      message = JSON.parse(String(event.data || ""));
    } catch {
      return;
    }
    rememberPromptMessage(message);
    rememberFilePromptMessage(message);
    if (message?.type === "web-planner:run-state") promptCache.delete(String(message.runId || ""));
    if (message?.type === "web-planner:file-state") filePromptCache.delete(String(message.runId || ""));
    broadcast({ type: "web-planner:server-message", message });
    if (message?.type === "web-planner:prompt") broadcast(message);
  });
  ws.addEventListener("close", () => {
    if (socket !== ws) return;
    socket = null;
    phase = "disconnected";
    broadcastState();
    scheduleReconnect();
  });
  ws.addEventListener("error", () => {
    if (socket !== ws) return;
    lastError = "socket_error";
  });

  return { ok: true, ...getStateSnapshot() };
}

function disconnect() {
  manualDisconnect = true;
  clearReconnectTimer();
  const ws = socket;
  socket = null;
  if (ws) {
    try {
      ws.close();
    } catch {}
  }
  phase = "disconnected";
  lastError = "";
  reconnectAttempt = 0;
  broadcastState();
  return { ok: true, ...getStateSnapshot() };
}

async function pairWithCode(endpoint, code) {
  const cleanEndpoint = normalizeEndpoint(endpoint);
  if (!cleanEndpoint) return { ok: false, error: "endpoint_invalid" };
  const cleanCode = String(code || "").trim();
  if (!/^\d{6}$/.test(cleanCode)) return { ok: false, error: "code_invalid" };

  let response = null;
  try {
    response = await fetch(`${cleanEndpoint}/api/web-planner/pair/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: cleanCode }),
      cache: "no-store",
    });
  } catch {
    return { ok: false, error: "fetch_failed" };
  }

  let result = null;
  try {
    result = await response.json();
  } catch {}
  if (!response.ok || !result?.ok || !result?.token) {
    return { ok: false, error: String(result?.error || "redeem_failed") };
  }

  await chrome.storage.local.set({
    [STORAGE_KEYS.endpoint]: cleanEndpoint,
    [STORAGE_KEYS.token]: String(result.token),
  });

  if (socket) {
    try {
      socket.close();
    } catch {}
    socket = null;
  }
  clearReconnectTimer();
  reconnectAttempt = 0;
  await connect();
  return {
    ok: true,
    ...getStateSnapshot(),
    expiresInMs: Number(result.expiresInMs) || 0,
  };
}

async function requestFileRunAction(runId, action) {
  const cleanRunId = String(runId || "").trim();
  if (!cleanRunId) return { ok: false, error: "run_id_required" };
  const { endpoint } = await loadSettings();
  const cleanEndpoint = normalizeEndpoint(endpoint);
  if (!cleanEndpoint) return { ok: false, error: "endpoint_invalid" };

  let response = null;
  try {
    response = await fetch(
      `${cleanEndpoint}/api/web-planner/file-runs/${encodeURIComponent(cleanRunId)}/${action}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        cache: "no-store",
      }
    );
  } catch {
    return { ok: false, error: "fetch_failed" };
  }

  let result = null;
  try {
    result = await response.json();
  } catch {}
  if (!response.ok || !result?.ok) {
    return {
      ok: false,
      error: String(result?.errorCode || result?.error || "retry_failed"),
      state: result?.state || null,
    };
  }
  return { ok: true, state: result?.state || null };
}

function retryFileRun(runId) {
  return requestFileRunAction(runId, "retry");
}

function stopFileRun(runId) {
  return requestFileRunAction(runId, "stop");
}

async function stopAllFileRuns() {
  const { endpoint } = await loadSettings();
  const cleanEndpoint = normalizeEndpoint(endpoint);
  if (!cleanEndpoint) return { ok: false, error: "endpoint_invalid" };

  let response = null;
  try {
    response = await fetch(`${cleanEndpoint}/api/web-planner/file-runs/stop-all`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      cache: "no-store",
    });
  } catch {
    return { ok: false, error: "fetch_failed" };
  }

  let result = null;
  try {
    result = await response.json();
  } catch {}
  if (!response.ok || !result?.ok) {
    return { ok: false, error: String(result?.errorCode || result?.error || "stop_all_failed") };
  }
  return { ok: true, stopped: Array.isArray(result?.stopped) ? result.stopped.map(String) : [] };
}

async function requestWebPlannerJson(pathname, init = {}) {
  const { endpoint } = await loadSettings();
  const cleanEndpoint = normalizeEndpoint(endpoint);
  if (!cleanEndpoint) return { ok: false, error: "endpoint_invalid" };

  let response = null;
  try {
    response = await fetch(`${cleanEndpoint}${pathname}`, { cache: "no-store", ...init });
  } catch {
    return { ok: false, error: "fetch_failed" };
  }

  let result = null;
  try {
    result = await response.json();
  } catch {}
  if (!response.ok || !result?.ok) {
    return { ok: false, error: String(result?.error || "mcp_request_failed"), status: response.status };
  }
  return result;
}

async function readMcpWritePolicy() {
  try {
    const stored = await chrome.storage.local.get({ webPlannerMcpWrites: false });
    return Boolean(stored.webPlannerMcpWrites);
  } catch {
    return false;
  }
}

async function getMcpTools() {
  const allowWrites = await readMcpWritePolicy();
  return requestWebPlannerJson(`/api/web-planner/mcp/tools${allowWrites ? "?writes=1" : ""}`);
}

async function callMcpTool(name, args) {
  const cleanName = String(name || "").trim();
  if (!cleanName) return { ok: false, error: "tool_name_required" };
  const cleanArgs = args === undefined || args === null ? {} : args;
  if (typeof cleanArgs !== "object" || Array.isArray(cleanArgs)) {
    return { ok: false, error: "arguments_must_be_object" };
  }
  const allowWrites = await readMcpWritePolicy();
  return requestWebPlannerJson("/api/web-planner/mcp/call", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: cleanName, arguments: cleanArgs, allowWrites }),
  });
}

async function getMcpStatus() {
  return requestWebPlannerJson("/api/web-planner/mcp/status");
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== PORT_NAME) return;
  ports.add(port);
  port.onDisconnect.addListener(() => ports.delete(port));
  port.onMessage.addListener(message => {
    if (message?.type === "web-planner:content-ready") {
      try {
        port.postMessage(stateMessage());
      } catch {}
    }
  });
  try {
    port.postMessage(stateMessage());
    for (const promptMessage of promptCache.values()) port.postMessage(promptMessage);
    for (const filePromptMessage of filePromptCache.values()) port.postMessage(filePromptMessage);
  } catch {}
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "web-planner:pair") {
    pairWithCode(message.endpoint, message.code).then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:connect") {
    connect().then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:disconnect") {
    sendResponse(disconnect());
    return false;
  }
  if (message?.type === "web-planner:get-state") {
    sendResponse({ ok: true, ...getStateSnapshot() });
    return false;
  }
  if (message?.type === "web-planner:planner-reply") {
    sendResponse(relayPlannerReply(message));
    return false;
  }
  if (message?.type === "web-planner:file-reply") {
    const runId = String(message.runId || "");
    if (!runId) {
      sendResponse({ ok: false, error: "invalid_reply" });
      return false;
    }
    sendResponse(
      sendWsMessage({
        type: "web-planner:file-reply",
        runId,
        ok: message.ok !== false,
        text: typeof message.text === "string" ? message.text : "",
        error: typeof message.error === "string" ? message.error : "",
      })
    );
    return false;
  }
  if (message?.type === "web-planner:start-run") {
    const goal = String(message.goal || "").trim();
    if (!goal) {
      sendResponse({ ok: false, error: "goal_required" });
      return false;
    }
    sendResponse(sendWsMessage({ type: "web-planner:create-run", goal, maxRounds: message.maxRounds }));
    return false;
  }
  if (message?.type === "web-planner:start-file-run") {
    const prompt = String(message.prompt || "").trim();
    const inputPath = String(message.inputPath || "").trim();
    const outputPath = String(message.outputPath || "").trim();
    if (!prompt) {
      sendResponse({ ok: false, error: "prompt_required" });
      return false;
    }
    if (!inputPath) {
      sendResponse({ ok: false, error: "input_path_required" });
      return false;
    }
    sendResponse(sendWsMessage({ type: "web-planner:create-file-run", prompt, inputPath, outputPath }));
    return false;
  }
  if (message?.type === "web-planner:retry-file-run") {
    retryFileRun(message.runId).then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:stop-file-run") {
    stopFileRun(message.runId).then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:stop-all-file-runs") {
    stopAllFileRuns().then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:mcp-tools") {
    getMcpTools().then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:mcp-call") {
    callMcpTool(message.name, message.arguments).then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:mcp-status") {
    getMcpStatus().then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:inject-file-failure") {
    const count = Math.max(0, Math.floor(Number(message.count) || 0));
    for (const port of ports) {
      try {
        port.postMessage({ type: "web-planner:inject-file-failure", count });
      } catch {}
    }
    sendRuntimeMessage({ type: "web-planner:inject-file-failure", count });
    sendResponse({ ok: true, count });
    return false;
  }
  return false;
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm?.name !== ALARM_NAME) return;
  if (manualDisconnect) return;
  if (phase === "connected" || phase === "connecting") return;
  void connect();
});

async function bootstrap() {
  try {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  } catch {}
  const { token } = await loadSettings();
  if (token) void connect();
}

if (chrome.runtime.onInstalled) chrome.runtime.onInstalled.addListener(() => void bootstrap());
if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(() => void bootstrap());
void bootstrap();
