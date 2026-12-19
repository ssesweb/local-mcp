/**
 * Loopback HTTP + WebSocket surface for the Web Planner extension.
 *
 * Routes (all local-only):
 *   POST /api/web-planner/pair/issue    -> { ok, code, expiresInMs }
 *   POST /api/web-planner/pair/redeem   -> { ok, token, expiresInMs }   body: { code }
 *   GET  /api/web-planner/pair/verify?token=... -> { ok, valid }
 *   GET  /api/web-planner/status        -> { ok, protocol, connections }
 *   POST /api/web-planner/runs          -> create a run + first planner prompt
 *   GET  /api/web-planner/runs          -> list run snapshots
 *   GET  /api/web-planner/runs/:id      -> run snapshot
 *   POST /api/web-planner/runs/:id/reply   -> parse a planner reply (and dispatch)
 *   POST /api/web-planner/runs/:id/answer  -> answer an ask_user question
 *   POST /api/web-planner/runs/:id/result  -> report a delegate result
 *   POST /api/web-planner/runs/:id/stop    -> emergency stop
 *   WS   /api/web-planner/ws?token=...
 */

import { acceptWebSocketUpgrade } from "../../core/ws-server.js";
import { sendJson } from "../../core/protocol.js";
import { PLANNER_PROTOCOL_VERSION } from "./protocol.js";
import { createPairingStore, PAIR_CODE_TTL_MS, PAIR_TOKEN_TTL_MS } from "./pairing.js";

const WEB_PLANNER_PREFIX = "/api/web-planner/";
const MAX_JSON_BODY_BYTES = 8 * 1024;

let bridgeState = createBridgeState();

function createBridgeState() {
  return { pairing: createPairingStore(), sockets: new Set() };
}

export function getWebPlannerBridgeState() {
  return bridgeState;
}

export function resetWebPlannerBridgeForTests() {
  bridgeState = createBridgeState();
}

function isLoopbackOnly(req, auth) {
  if (!auth?.isDirectLoopback?.(req) || !auth?.isLoopbackHostHeader?.(req)) return false;
  const origin = String(req.headers?.origin || "").trim().toLowerCase();
  if (origin.startsWith("chrome-extension://")) return true;
  return !auth?.hasCrossSiteWebOrigin?.(req);
}

function readJsonBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0;
    let finished = false;

    req.on("data", chunk => {
      if (finished) return;
      size += chunk.length;
      if (size > MAX_JSON_BODY_BYTES) {
        finished = true;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (finished) return;
      finished = true;
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => {
      if (!finished) {
        finished = true;
        resolve(null);
      }
    });
  });
}

function parseWebPlannerRunPath(pathname) {
  if (pathname === "/api/web-planner/runs") return { runId: "", action: "" };
  const prefix = "/api/web-planner/runs/";
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  const [rawId, action = ""] = rest.split("/");
  if (!rawId) return null;
  if (action && !["reply", "answer", "result", "stop"].includes(action)) return null;
  let runId = "";
  try {
    runId = decodeURIComponent(rawId);
  } catch {
    return null;
  }
  return { runId, action };
}

function rejectUpgrade(socket, statusLine) {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  } catch {}
}

/**
 * Handle /api/web-planner/* HTTP requests. Returns true when handled.
 */
export async function handleWebPlannerRequest(req, res, url, { auth, orchestrator } = {}) {
  if (!url.pathname.startsWith(WEB_PLANNER_PREFIX)) return false;

  if (!isLoopbackOnly(req, auth)) {
    sendJson(res, 403, { ok: false, error: "loopback_only" });
    return true;
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": String(req.headers?.origin || "*"),
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
    });
    res.end();
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/web-planner/pair/issue") {
    const code = bridgeState.pairing.issueCode();
    sendJson(res, 200, { ok: true, code, expiresInMs: PAIR_CODE_TTL_MS });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/web-planner/pair/redeem") {
    const body = await readJsonBody(req);
    const code = body && typeof body.code === "string" ? body.code.trim() : "";
    if (!code) {
      sendJson(res, 400, { ok: false, error: "code_required" });
      return true;
    }
    const token = bridgeState.pairing.redeem(code);
    if (!token) {
      sendJson(res, 400, { ok: false, error: "invalid_or_expired_code" });
      return true;
    }
    sendJson(res, 200, { ok: true, token, expiresInMs: PAIR_TOKEN_TTL_MS });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/web-planner/pair/verify") {
    const token = url.searchParams.get("token") || "";
    sendJson(res, 200, { ok: true, valid: bridgeState.pairing.verify(token) });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/web-planner/status") {
    sendJson(res, 200, {
      ok: true,
      protocol: PLANNER_PROTOCOL_VERSION,
      connections: bridgeState.sockets.size,
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/web-planner/runs/stop-all") {
    if (!orchestrator) {
      sendJson(res, 503, { ok: false, error: "orchestrator_unavailable" });
      return true;
    }
    const body = await readJsonBody(req);
    sendJson(res, 200, await orchestrator.stopAll(body?.reason || "user_stop"));
    return true;
  }

  const runPath = parseWebPlannerRunPath(url.pathname);
  if (runPath) {
    if (!orchestrator) {
      sendJson(res, 503, { ok: false, error: "orchestrator_unavailable" });
      return true;
    }

    if (!runPath.runId && req.method === "GET") {
      sendJson(res, 200, { ok: true, runs: orchestrator.listRuns() });
      return true;
    }

    if (!runPath.runId && req.method === "POST") {
      const body = await readJsonBody(req);
      const goal = typeof body?.goal === "string" ? body.goal.trim() : "";
      if (!goal) {
        sendJson(res, 400, { ok: false, error: "goal_required" });
        return true;
      }
      sendJson(
        res,
        200,
        orchestrator.createRun({
          goal,
          aliases: body?.aliases,
          maxRounds: body?.maxRounds,
        })
      );
      return true;
    }

    if (!runPath.runId) {
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return true;
    }

    if (req.method === "GET" && !runPath.action) {
      const run = orchestrator.getRun(runPath.runId);
      if (!run) {
        sendJson(res, 404, { ok: false, errorCode: "RUN_NOT_FOUND" });
        return true;
      }
      sendJson(res, 200, { ok: true, state: run });
      return true;
    }

    if (req.method === "POST" && runPath.action) {
      const body = await readJsonBody(req);
      let result = null;
      if (runPath.action === "reply") {
        const text = typeof body?.text === "string" ? body.text : "";
        if (!text.trim()) {
          sendJson(res, 400, { ok: false, error: "text_required" });
          return true;
        }
        result = await orchestrator.handleReply(runPath.runId, text);
      } else if (runPath.action === "answer") {
        const answer = typeof body?.answer === "string" ? body.answer : body?.text;
        if (typeof answer !== "string" || !answer.trim()) {
          sendJson(res, 400, { ok: false, error: "answer_required" });
          return true;
        }
        result = orchestrator.answerUser(runPath.runId, answer);
      } else if (runPath.action === "result") {
        result = orchestrator.completeDelegate(runPath.runId, {
          ok: body?.ok !== false,
          summary: body?.summary,
          error: body?.error,
        });
      } else if (runPath.action === "stop") {
        result = await orchestrator.stop(runPath.runId, body?.reason || "user_stop");
      }
      if (!result) {
        sendJson(res, 404, { ok: false, error: "not_found" });
        return true;
      }
      sendJson(res, result.errorCode === "RUN_NOT_FOUND" ? 404 : 200, result);
      return true;
    }

    sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    return true;
  }

  sendJson(res, 404, { ok: false, error: "not_found" });
  return true;
}

/**
 * Handle the /api/web-planner/ws upgrade. Returns true when the path matched.
 */
export function handleWebPlannerUpgrade(req, socket, head, url, { auth, orchestrator } = {}) {
  if (url.pathname !== "/api/web-planner/ws") return false;

  if (!isLoopbackOnly(req, auth)) {
    rejectUpgrade(socket, "403 Forbidden");
    return true;
  }

  const token = url.searchParams.get("token") || "";
  if (!bridgeState.pairing.verify(token)) {
    rejectUpgrade(socket, "401 Unauthorized");
    return true;
  }

  const connection = acceptWebSocketUpgrade(req, socket, head, {
    onText(text, api) {
      let message = null;
      try {
        message = JSON.parse(String(text || ""));
      } catch {
        api.sendJson({ type: "error", error: "invalid_json" });
        return;
      }
      if (message?.type === "ping") {
        api.sendJson({ type: "pong", now: Date.now() });
        return;
      }
      if (message?.type === "hello") {
        api.sendJson({ type: "hello-ack", protocol: PLANNER_PROTOCOL_VERSION });
        return;
      }
      if (message?.type === "web-planner:stop") {
        if (!orchestrator) {
          api.sendJson({ type: "error", error: "orchestrator_unavailable" });
          return;
        }
        void orchestrator.stopAll(String(message.reason || "user_stop")).then(result => {
          api.sendJson({ type: "web-planner:stopped", ...result });
        });
        return;
      }
      api.sendJson({ type: "ack", echoType: String(message?.type || "") });
    },
    onClose() {
      bridgeState.sockets.delete(connection);
    },
  });

  if (!connection) return true;
  bridgeState.sockets.add(connection);
  connection.sendJson({ type: "hello", protocol: PLANNER_PROTOCOL_VERSION });
  return true;
}

export function broadcastWebPlannerMessage(message) {
  const text = JSON.stringify(message);
  for (const connection of bridgeState.sockets) connection.sendText(text);
}
