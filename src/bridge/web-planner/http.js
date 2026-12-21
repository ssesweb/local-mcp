/**
 * Loopback HTTP + WebSocket surface for the Web Planner extension.
 *
 * Routes (all local-only):
 *   POST /api/web-planner/pair/issue    -> { ok, code, expiresInMs }
 *   POST /api/web-planner/pair/redeem   -> { ok, token, expiresInMs }   body: { code }
 *   GET  /api/web-planner/pair/verify?token=... -> { ok, valid }
 *   GET  /api/web-planner/status        -> { ok, protocol, connections }
 *   GET  /api/web-planner/mcp/tools     -> compact LocalMCP tool catalog for page injection
 *   POST /api/web-planner/mcp/call      -> { name, arguments } -> registry.callTool(...)
 *   GET  /api/web-planner/mcp/status    -> tool counts + bridge stats
 *   POST /api/web-planner/runs          -> create a run + first planner prompt
 *   GET  /api/web-planner/runs          -> list run snapshots
 *   GET  /api/web-planner/runs/:id      -> run snapshot
 *   POST /api/web-planner/runs/:id/reply   -> parse a planner reply (and dispatch)
 *   POST /api/web-planner/runs/:id/answer  -> answer an ask_user question
 *   POST /api/web-planner/runs/:id/result  -> report a delegate result
 *   POST /api/web-planner/runs/:id/stop    -> emergency stop
 *   POST /api/web-planner/file-runs       -> create a local-file transfer run
 *   GET  /api/web-planner/file-runs       -> list file run snapshots
 *   GET  /api/web-planner/file-runs/:id   -> file run snapshot
 *   POST /api/web-planner/file-runs/:id/retry -> retry a failed file run
 *   POST /api/web-planner/file-runs/:id/stop -> stop a file run
 *   POST /api/web-planner/file-runs/stop-all -> stop all awaiting file runs
 *   WS   /api/web-planner/ws?token=...
 */

import { acceptWebSocketUpgrade } from "../../core/ws-server.js";
import { sendJson } from "../../core/protocol.js";
import { PLANNER_PROTOCOL_VERSION } from "./protocol.js";
import { createPairingStore, PAIR_CODE_TTL_MS, PAIR_TOKEN_TTL_MS } from "./pairing.js";

const WEB_PLANNER_PREFIX = "/api/web-planner/";
const MAX_JSON_BODY_BYTES = 8 * 1024;
const MAX_MCP_CALL_BODY_BYTES = 2 * 1024 * 1024;

let bridgeState = createBridgeState();

function createBridgeState() {
  return { pairing: createPairingStore(), sockets: new Set(), pendingPrompts: new Map() };
}

export function getWebPlannerBridgeState() {
  return bridgeState;
}

export function resetWebPlannerBridgeForTests() {
  bridgeState = createBridgeState();
}

function plannerPromptMessage(runId, prompt, round = 0, retry = false) {
  return {
    type: "web-planner:prompt",
    runId: String(runId || ""),
    prompt: String(prompt || ""),
    round: Number(round) || 0,
    ...(retry ? { retry: true } : {}),
  };
}

/**
 * Push every planner prompt the orchestrator hands back to the extension.
 * The content script is the only actor that can type into the page, so the
 * server never waits for the HTTP caller to forward the next prompt itself.
 */
export function broadcastWebPlannerRunResult(result) {
  if (!result || typeof result !== "object") return;
  const runId = String(result.runId || result.state?.runId || "");
  if (!runId) return;
  const state = result.state && typeof result.state === "object" ? result.state : null;
  const round = Number(state?.round || 0);

  if (typeof result.prompt === "string" && result.prompt) {
    bridgeState.pendingPrompts.set(runId, { prompt: result.prompt, round });
    broadcastWebPlannerMessage(plannerPromptMessage(runId, result.prompt, round, result.ok === false));
    return;
  }
  if (typeof result.feedback === "string" && result.feedback) {
    bridgeState.pendingPrompts.set(runId, { prompt: result.feedback, round });
    broadcastWebPlannerMessage(plannerPromptMessage(runId, result.feedback, round, true));
    return;
  }

  bridgeState.pendingPrompts.delete(runId);
  if (state) {
    broadcastWebPlannerMessage({
      type: "web-planner:run-state",
      runId,
      status: String(state.status || ""),
      round,
      summary: String(state.summary || "").slice(0, 500),
    });
  }
}

function isLoopbackOnly(req, auth) {
  if (!auth?.isDirectLoopback?.(req) || !auth?.isLoopbackHostHeader?.(req)) return false;
  const origin = String(req.headers?.origin || "").trim().toLowerCase();
  if (origin.startsWith("chrome-extension://")) return true;
  return !auth?.hasCrossSiteWebOrigin?.(req);
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0;
    let finished = false;

    req.on("data", chunk => {
      if (finished) return;
      size += chunk.length;
      if (size > maxBytes) {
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

function parseWebPlannerFileRunPath(pathname) {
  if (pathname === "/api/web-planner/file-runs") return { runId: "", action: "" };
  const prefix = "/api/web-planner/file-runs/";
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  const [rawId, action = ""] = rest.split("/");
  if (!rawId) return null;
  if (action && action !== "stop" && action !== "retry") return null;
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
export async function handleWebPlannerRequest(req, res, url, { auth, orchestrator, fileBridge, mcpBridge } = {}) {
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

  if (req.method === "GET" && url.pathname === "/api/web-planner/mcp/tools") {
    if (!mcpBridge) {
      sendJson(res, 503, { ok: false, error: "mcp_bridge_unavailable" });
      return true;
    }
    const includeWrites = url.searchParams.get("writes") === "1";
    sendJson(res, 200, mcpBridge.listTools({ includeWrites }));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/web-planner/mcp/status") {
    if (!mcpBridge) {
      sendJson(res, 503, { ok: false, error: "mcp_bridge_unavailable" });
      return true;
    }
    sendJson(res, 200, { ...mcpBridge.status(), connections: bridgeState.sockets.size });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/web-planner/mcp/call") {
    if (!mcpBridge) {
      sendJson(res, 503, { ok: false, error: "mcp_bridge_unavailable" });
      return true;
    }
    const body = await readJsonBody(req, MAX_MCP_CALL_BODY_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: "invalid_json" });
      return true;
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      sendJson(res, 400, { ok: false, error: "tool_name_required" });
      return true;
    }
    const args = body.arguments !== undefined ? body.arguments : body.args !== undefined ? body.args : {};
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      sendJson(res, 400, { ok: false, error: "arguments_must_be_object" });
      return true;
    }
    const allowWrites = body.allowWrites === true || url.searchParams.get("writes") === "1";
    const result = await mcpBridge.callTool(name, args, { allowWrites });
    if (result?.error === "write_tool_blocked") {
      sendJson(res, 403, result);
    } else if (result?.error === "unknown_tool") {
      sendJson(res, 404, result);
    } else {
      sendJson(res, result?.ok ? 200 : 400, result);
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/web-planner/runs/stop-all") {
    if (!orchestrator) {
      sendJson(res, 503, { ok: false, error: "orchestrator_unavailable" });
      return true;
    }
    const body = await readJsonBody(req);
    const result = await orchestrator.stopAll(body?.reason || "user_stop");
    sendJson(res, 200, result);
    for (const stoppedId of Array.isArray(result?.stopped) ? result.stopped : []) {
      const runId = String(stoppedId || "");
      if (!runId) continue;
      bridgeState.pendingPrompts.delete(runId);
      broadcastWebPlannerMessage({ type: "web-planner:run-state", runId, status: "stopped", round: 0 });
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/web-planner/file-runs/stop-all") {
    if (!fileBridge) {
      sendJson(res, 503, { ok: false, error: "file_bridge_unavailable" });
      return true;
    }
    const body = await readJsonBody(req);
    const result = fileBridge.stopAll(body?.reason || "user_stop");
    sendJson(res, 200, result);
    return true;
  }

  const fileRunPath = parseWebPlannerFileRunPath(url.pathname);
  if (fileRunPath) {
    if (!fileBridge) {
      sendJson(res, 503, { ok: false, error: "file_bridge_unavailable" });
      return true;
    }

    if (!fileRunPath.runId && req.method === "GET") {
      sendJson(res, 200, { ok: true, runs: fileBridge.listRuns() });
      return true;
    }

    if (!fileRunPath.runId && req.method === "POST") {
      const body = await readJsonBody(req);
      const result = await fileBridge.createRun({
        prompt: body?.prompt,
        inputPath: body?.inputPath,
        outputPath: body?.outputPath,
      });
      sendJson(res, result.ok ? 200 : 400, result);
      return true;
    }

    if (!fileRunPath.runId) {
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return true;
    }

    if (req.method === "GET" && !fileRunPath.action) {
      const state = fileBridge.getRun(fileRunPath.runId);
      if (!state) {
        sendJson(res, 404, { ok: false, errorCode: "RUN_NOT_FOUND" });
        return true;
      }
      sendJson(res, 200, { ok: true, state });
      return true;
    }

    if (req.method === "POST" && fileRunPath.action === "stop") {
      const result = fileBridge.stop(fileRunPath.runId, "user_stop");
      sendJson(res, result.errorCode === "RUN_NOT_FOUND" ? 404 : 200, result);
      return true;
    }

    if (req.method === "POST" && fileRunPath.action === "retry") {
      if (typeof fileBridge.retry !== "function") {
        sendJson(res, 503, { ok: false, error: "file_bridge_unavailable" });
        return true;
      }
      const result = fileBridge.retry(fileRunPath.runId);
      sendJson(res, result.errorCode === "RUN_NOT_FOUND" ? 404 : result.ok ? 200 : 400, result);
      return true;
    }

    sendJson(res, 405, { ok: false, error: "method_not_allowed" });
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
      const created = orchestrator.createRun({
        goal,
        aliases: body?.aliases,
        maxRounds: body?.maxRounds,
      });
      sendJson(res, 200, created);
      broadcastWebPlannerRunResult(created);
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
      broadcastWebPlannerRunResult(result);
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
export function handleWebPlannerUpgrade(req, socket, head, url, { auth, orchestrator, fileBridge } = {}) {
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
      if (message?.type === "web-planner:reply") {
        if (!orchestrator) {
          api.sendJson({ type: "error", error: "orchestrator_unavailable" });
          return;
        }
        const runId = String(message.runId || "");
        const text = typeof message.text === "string" ? message.text : "";
        if (!runId || !text.trim()) {
          api.sendJson({ type: "error", error: "invalid_reply" });
          return;
        }
        void orchestrator
          .handleReply(runId, text)
          .then(result => {
            api.sendJson({
              type: "web-planner:reply-ack",
              runId,
              ok: result?.ok === true,
              kind: String(result?.kind || ""),
              errorCode: String(result?.errorCode || ""),
            });
            broadcastWebPlannerRunResult(result);
          })
          .catch(error => {
            api.sendJson({ type: "error", error: String(error?.message || error) });
          });
        return;
      }
      if (message?.type === "web-planner:file-reply") {
        if (!fileBridge) {
          api.sendJson({ type: "error", error: "file_bridge_unavailable" });
          return;
        }
        const runId = String(message.runId || "");
        if (!runId) {
          api.sendJson({ type: "error", error: "invalid_file_reply" });
          return;
        }
        void fileBridge
          .handleReply(runId, {
            ok: message.ok !== false,
            text: typeof message.text === "string" ? message.text : "",
            error: typeof message.error === "string" ? message.error : "",
          })
          .then(result => {
            api.sendJson({
              type: "web-planner:file-reply-ack",
              runId,
              ok: result?.ok === true,
              errorCode: String(result?.errorCode || ""),
            });
          })
          .catch(error => {
            api.sendJson({ type: "error", error: String(error?.message || error) });
          });
        return;
      }
      if (message?.type === "web-planner:create-file-run") {
        if (!fileBridge) {
          api.sendJson({ type: "web-planner:file-run-ack", ok: false, errorCode: "file_bridge_unavailable" });
          return;
        }
        void fileBridge
          .createRun({
            prompt: typeof message.prompt === "string" ? message.prompt : "",
            inputPath: typeof message.inputPath === "string" ? message.inputPath : "",
            outputPath: typeof message.outputPath === "string" ? message.outputPath : "",
          })
          .then(result => {
            api.sendJson({
              type: "web-planner:file-run-ack",
              ok: result?.ok === true,
              runId: String(result?.runId || ""),
              errorCode: String(result?.errorCode || ""),
              error: String(result?.error || ""),
              state: result?.state || null,
            });
          })
          .catch(error => {
            api.sendJson({
              type: "web-planner:file-run-ack",
              ok: false,
              errorCode: "create_failed",
              error: String(error?.message || error),
            });
          });
        return;
      }
      if (message?.type === "web-planner:create-run") {
        if (!orchestrator) {
          api.sendJson({ type: "error", error: "orchestrator_unavailable" });
          return;
        }
        const goal = typeof message.goal === "string" ? message.goal.trim() : "";
        if (!goal) {
          api.sendJson({ type: "error", error: "goal_required" });
          return;
        }
        const created = orchestrator.createRun({ goal, maxRounds: message.maxRounds });
        api.sendJson({
          type: "web-planner:create-run-ack",
          ok: created?.ok === true,
          runId: String(created?.runId || ""),
        });
        broadcastWebPlannerRunResult(created);
        return;
      }
      if (message?.type === "web-planner:stop") {
        if (!orchestrator) {
          api.sendJson({ type: "error", error: "orchestrator_unavailable" });
          return;
        }
        void orchestrator.stopAll(String(message.reason || "user_stop")).then(result => {
          api.sendJson({ type: "web-planner:stopped", ...result });
          for (const stoppedId of Array.isArray(result?.stopped) ? result.stopped : []) {
            const runId = String(stoppedId || "");
            if (!runId) continue;
            bridgeState.pendingPrompts.delete(runId);
            broadcastWebPlannerMessage({ type: "web-planner:run-state", runId, status: "stopped", round: 0 });
          }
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
  for (const [runId, pending] of bridgeState.pendingPrompts) {
    connection.sendJson(plannerPromptMessage(runId, pending.prompt, pending.round, false));
  }
  if (typeof fileBridge?.pendingPromptMessages === "function") {
    for (const filePrompt of fileBridge.pendingPromptMessages()) {
      connection.sendJson(filePrompt);
    }
  }
  return true;
}

export function broadcastWebPlannerMessage(message) {
  const text = JSON.stringify(message);
  for (const connection of bridgeState.sockets) connection.sendText(text);
}
