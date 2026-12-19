/**
 * LocalMCP Web Planner - MV3 service worker skeleton.
 *
 * Owns the loopback WebSocket to LocalMCP. Content scripts own DOM work only.
 * Storage keys are deliberately small and local to this extension.
 */

const DEFAULT_ENDPOINT = "http://127.0.0.1:20549";
const PORT_NAME = "localmcp-web-planner";
const STORAGE_KEYS = { endpoint: "webPlannerEndpoint", token: "webPlannerToken" };

let socket = null;
let lastError = "";
const ports = new Set();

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

function buildWebSocketUrl(endpoint, token) {
  const url = new URL(endpoint);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/api/web-planner/ws";
  url.search = `?token=${encodeURIComponent(token)}`;
  return url.toString();
}

function broadcast(message) {
  for (const port of ports) {
    try {
      port.postMessage(message);
    } catch {}
  }
}

async function connect() {
  const { endpoint, token } = await loadSettings();
  if (!token) return { ok: false, error: "not_paired" };

  if (socket) {
    try {
      socket.close();
    } catch {}
    socket = null;
  }

  try {
    socket = new WebSocket(buildWebSocketUrl(endpoint, token));
  } catch (error) {
    lastError = String(error?.message || error);
    return { ok: false, error: lastError };
  }

  socket.addEventListener("open", () => {
    lastError = "";
    broadcast({ type: "web-planner:state", connected: true });
  });
  socket.addEventListener("message", event => {
    let message = null;
    try {
      message = JSON.parse(String(event.data || ""));
    } catch {
      return;
    }
    broadcast({ type: "web-planner:server-message", message });
  });
  socket.addEventListener("close", () => {
    broadcast({ type: "web-planner:state", connected: false });
  });
  socket.addEventListener("error", () => {
    lastError = "socket_error";
  });

  return { ok: true };
}

function disconnect() {
  if (socket) {
    try {
      socket.close();
    } catch {}
    socket = null;
  }
  broadcast({ type: "web-planner:state", connected: false });
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== PORT_NAME) return;
  ports.add(port);
  port.onDisconnect.addListener(() => ports.delete(port));
  port.onMessage.addListener(message => {
    if (message?.type === "web-planner:content-ready") {
      port.postMessage({ type: "web-planner:state", connected: Boolean(socket && socket.readyState === 1) });
    }
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "web-planner:connect") {
    connect().then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:disconnect") {
    disconnect();
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "web-planner:get-state") {
    sendResponse({
      connected: Boolean(socket && socket.readyState === 1),
      lastError,
    });
    return false;
  }
  return false;
});
