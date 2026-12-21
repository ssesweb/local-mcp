import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createBotStore } from "../../src/bots/store.js";
import { createBotsHttpHandler } from "../../src/bots/router.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createPeerStore } from "../../src/peers/store.js";
import { createUiRouter } from "../../src/ui/api.js";

test("bot routes validate owner, inject context, forward settings, and deduplicate", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "localmcp-bot-api-"));
  let store;
  try {
    const sent = [];
    const createdSessions = [];
    let live = true;
    const handler = createBotsHttpHandler({
      getStore: async () => store ||= createBotStore({ dataDir: root, deviceId: "home" }),
      getOwnerId: () => "owner-1",
      sessionCtl: {
        getPermissionMode: async ({ engine }) => ({ engine, available: engine !== "stale", live, mode: "on-request", options: [{ id: "on-request" }] }),
        resolveSessionTarget: (key) => ({ session: key === "codex:known" ? { engine: "codex", sessionId: "known", status: "ready" } : null }),
        getSessionDetail: (key) => ({ session: { id: key } }),
        sendToSession: async (args) => { sent.push(args); return { ok: true, taskId: `task-${sent.length}` }; },
        createNewSession: async (args) => { createdSessions.push(args); return { ok: true, task: { taskId: "created-task", engine: args.engine, sessionId: "created-session", status: "completed" } }; },
      },
      getTask: () => ({ status: "completed" }),
      readJsonBody: async (req) => req.body,
      sendJson: (res, status, payload) => { res.status = status; res.payload = payload; },
    });
    const call = async (method, uri, body, isOwner = true) => {
      const res = {};
      assert.equal(await handler({ method, body }, res, new URL(uri, "http://localhost"), { isOwner }), true);
      return res;
    };
    assert.equal((await call("GET", "/api/ui/bots", null, false)).status, 403);
    const created = await call("POST", "/api/ui/bots", { botId: "one", name: "One", ownerId: "spoof", defaultEngine: "codex", defaultModel: "model-test", defaultEffort: "high", permissions: { engineModes: { codex: "on-request" } } });
    assert.equal(created.payload.bot.ownerId, "owner-1");
    store.update("one", { permissions: { engineModes: { codex: "on-request", stale: "old-mode" } } });
    const retained = await call("PATCH", "/api/ui/bots/one", { name: "Renamed", permissions: { engineModes: { codex: "on-request", stale: "old-mode" } } });
    assert.equal(retained.status, 200);
    assert.equal(retained.payload.bot.permissions.engineModes.stale, "old-mode");
    assert.equal((await call("PATCH", "/api/ui/bots/one", { permissions: { engineModes: { codex: "on-request", stale: "changed" } } })).status, 400);
    assert.equal((await call("PATCH", "/api/ui/bots/one", { permissions: { engineModes: { codex: "on-request" } } })).status, 200);
    assert.equal((await call("PUT", "/api/ui/bots/one/documents", { name: "MEMORY.md", content: "x".repeat(9000) })).payload.content.length, 8000);
    await call("PUT", "/api/ui/bots/one/documents", { name: "SOUL.md", content: "identity" });
    const started = await call("POST", "/api/ui/bots/one/session", { content: "Start", deliveryId: "create1" });
    assert.equal(started.payload.runtime.sessionId, "created-session");
    assert.equal(createdSessions[0].model, "model-test");
    assert.equal(createdSessions[0].effort, "high");
    assert.equal(createdSessions[0].mode, "on-request");
    assert.match(createdSessions[0].prompt, /\[Bot SOUL\]\nidentity/);
    assert.equal((await call("POST", "/api/ui/bots/one/session", { content: "Start", deliveryId: "create1" })).payload.deduplicated, true);
    assert.equal((await call("GET", "/api/ui/bots/one", null, false)).status, 403);
    assert.equal((await call("POST", "/api/ui/bots", { botId: "two", name: "Two", permissions: { engineModes: { codex: "on-request" } } })).status, 201);
    assert.equal((await call("POST", "/api/ui/bots/two/bind", { sessionKey: "codex:known", pointerRevision: 0 })).status, 200);
    live = false;
    assert.equal((await call("POST", "/api/ui/bots/two/messages", { content: "blocked", deliveryId: "d1" })).status, 400);
    assert.equal(sent.length, 0);
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
});

test("bot HTTP API permits the owner and blocks peer access to private documents", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "localmcp-bot-owner-"));
  let router;
  let server;
  try {
    const config = createRuntimeConfig({ cwd: root, env: { SECRET_KEY: "bot-test-secret", ALLOW_AGENTS: "1", LOCALMCP_INSTANCE_ID: "bot-api-test" } });
    const peerStore = createPeerStore({ config, artifactDir: path.join(root, ".mcp-artifacts") });
    peerStore.upsertPeer({ deviceId: "external", contactType: "contact", alias: "External" });
    const auth = createAuthService({ config, peerStore });
    const audit = createAuditLogger({ auditDir: config.state.auditDir });
    router = createUiRouter({ config, auth, audit, agentHub: {}, peerStore, homeDir: root, botDataDir: path.join(root, "bots-data"), dbPath: "", enableRoomScheduleTimer: false });
    server = http.createServer((req, res) => {
      const peer = req.headers["x-test-peer"] ? { peerDeviceId: "external", permission: "readonly", localRecord: peerStore.getPeer("external") } : null;
      void router.handle(req, res, new URL(req.url, "http://localhost"), { peerContext: peer }).catch(() => res.writeHead(500).end());
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const created = await fetch(`${base}/api/ui/bots`, { method: "POST", headers: { "x-secret-key": "bot-test-secret", "content-type": "application/json" }, body: JSON.stringify({ botId: "private", name: "Private" }) });
    assert.equal(created.status, 201);
    const denied = await fetch(`${base}/api/ui/bots/private`, { headers: { "x-test-peer": "external" } });
    assert.equal(denied.status, 403);
    router.sessionCtl.resolveSessionTarget = () => ({ session: { engine: "codex", sessionId: "active" } });
    const ownerHeaders = { "x-secret-key": "bot-test-secret", "content-type": "application/json" };
    const bound = await fetch(`${base}/api/ui/bots/private/bind`, { method: "POST", headers: ownerHeaders, body: JSON.stringify({ sessionKey: "codex:active", pointerRevision: 0 }) });
    assert.equal(bound.status, 200);
    const roomResponse = await fetch(`${base}/api/ui/rooms`, { method: "POST", headers: ownerHeaders, body: JSON.stringify({ title: "Test room" }) });
    assert.equal(roomResponse.status, 201);
    const room = (await roomResponse.json()).room;
    const memberResponse = await fetch(`${base}/api/ui/rooms/${room.id}/members`, { method: "POST", headers: ownerHeaders, body: JSON.stringify({ botId: "private", engine: "spoof", sessionId: "wrong" }) });
    assert.equal(memberResponse.status, 201);
    const member = (await memberResponse.json()).member;
    assert.equal(member.botId, "private");
    assert.equal(member.sessionKey, "codex:active");
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    router?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("UI restart reconciles a pending private memory task before permitting shares", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "localmcp-bot-recovery-"));
  const dataDir = path.join(root, "bot-data");
  const config = createRuntimeConfig({ cwd: root, env: { SECRET_KEY: "bot-recovery-secret", ALLOW_AGENTS: "1", LOCALMCP_INSTANCE_ID: "bot-recovery" } });
  let bots = createBotStore({ dataDir, deviceId: config.state.deviceId || "local" });
  let router;
  let server;
  try {
    bots.create({ botId: "one", name: "One" });
    const pending = bots.beginPrivateMemory("one");
    bots.attachPrivateTask("one", pending, "task-recovered");
    bots.close();
    bots = null;
    const agentHub = { store: { getTask: (id) => id === "task-recovered" ? { taskId: id, engine: "codex", sessionId: "private-after-restart", status: "completed" } : null, onTaskUpdate: () => () => {} } };
    router = createUiRouter({ config, auth: createAuthService({ config }), audit: createAuditLogger({ auditDir: config.state.auditDir }), agentHub, homeDir: root, botDataDir: dataDir, dbPath: "", enableRoomScheduleTimer: false });
    server = http.createServer((req, res) => { void router.handle(req, res, new URL(req.url, "http://localhost")).catch(() => res.writeHead(500).end()); });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/ui/bots/privacy`, { headers: { "x-secret-key": "bot-recovery-secret" } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).publicSharingBlocked, false);
    const check = createBotStore({ dataDir, deviceId: config.state.deviceId || "local" });
    try { assert.equal(check.isPrivateSession("codex:private-after-restart"), true); } finally { check.close(); }
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    router?.close();
    bots?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
