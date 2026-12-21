import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBotStore, BOT_MEMORY_LIMIT } from "../../src/bots/store.js";
import { createBotsHttpHandler } from "../../src/bots/router.js";
import { createGroupMeshRepository, initGroupMeshTables } from "../../src/rooms/db.js";
import { createRoomInviteRepository } from "../../src/rooms/invites.js";
import { createAgentTools } from "../../src/tools/agents.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createBotMemoryDistiller } from "../../src/bots/distill.js";
import { evaluateBotTrigger } from "../../src/rooms/triggers.js";
import { createRoomService } from "../../src/rooms/service.js";

test("room Bot membership validates stable identity and never falls back to an old session", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "localmcp-room-bot-"));
  const store = createBotStore({ dataDir: dir, deviceId: "home" });
  const calls = [];
  const service = createRoomService({ config: { state: { deviceId: "home", serverName: "Home" } }, agentHub: { dispatchTask: async (args) => { calls.push(args); return { task: {} }; } }, getBotStore: async () => store, enableScheduleTimer: false });
  try {
    store.create({ botId: "helper", name: "Helper", defaultEngine: "codex" });
    store.switchPointer("helper", { deviceId: "home", engine: "codex", sessionId: "active" }, 0);
    const room = service.createRoom({ title: "Test" }).room;
    assert.throws(() => service.bindExistingSessionMember(room.id, { botId: "helper", sessionId: "spoof" }), /validated Bot identity/);
    const member = await service.bindBotMember(room.id, { botId: "helper", sessionId: "spoof", engine: "fake", deviceId: "other" });
    assert.equal(member.botId, "helper");
    assert.equal(member.sessionKey, "codex:active");
    await assert.rejects(service.bindBotMember(room.id, { botId: "helper" }), /already a member/);
    assert.throws(() => service.updateMember(room.id, member.id, { botId: "" }), /cannot be changed/);
    store.switchPointer("helper", { deviceId: "home", engine: "gemini", sessionId: "new" }, 1);
    const result = await service.dispatchRoomFromMcp({ roomId: room.id, prompt: "hello", target: member.alias });
    assert.equal(result.ok, false);
    assert.deepEqual(calls, []);
  } finally { service.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("agent_list ranks owned bots first and does not disclose private bot fields to peers", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "localmcp-bot-catalog-"));
  let store;
  try {
    store = createBotStore({ dataDir: path.join(home, ".local-mcp"), deviceId: "home" });
    store.create({ botId: "bot-1", ownerId: "owner", name: "Research Helper", description: "paper analysis", defaultEngine: "codex" });
    store.writeDocument("bot-1", "SOUL.md", "private-soul-content");
    const hub = { homeDir: home, env: {}, listAgents: async () => ({ ok: true, registered: [{ agentId: "worker", engine: "codex" }], discoveredSessions: [{ id: "codex:s1", engine: "codex" }] }) };
    const config = { state: { allowAgents: true, deviceId: "home", port: 8787 } };
    const tools = createAgentTools({ config, auth: { requireReadAuth() {} }, agentHub: hub });
    const list = tools.find((tool) => tool.name === "agent_list");
    const owner = await list.handler({}, { authContext: { kind: "secret-key" } });
    assert.equal(owner.structuredContent.agents[0].kind, "bot");
    assert.equal(owner.structuredContent.agents[0].botId, "bot-1");
    assert.equal(JSON.stringify(owner).includes("private-soul-content"), false);
    const searched = await list.handler({ query: "paper analysis" }, { authContext: { kind: "secret-key" } });
    assert.equal(searched.structuredContent.totalBots, 1);
    assert.equal((await list.handler({ query: "not-found" }, { authContext: { kind: "secret-key" } })).structuredContent.totalBots, 0);
    assert.equal((await list.handler({}, { authContext: { kind: "peer", scope: "local.read" } })).structuredContent.totalBots, 0);
    const invalidHome = path.join(home, "invalid-home");
    mkdirSync(path.join(invalidHome, ".local-mcp"), { recursive: true });
    writeFileSync(path.join(invalidHome, ".local-mcp", "bots"), "not a directory");
    hub.homeDir = invalidHome;
    const degraded = await list.handler({}, { authContext: { kind: "secret-key" } });
    assert.equal(degraded.structuredContent.botDiscoveryUnavailable, true);
    assert.equal(degraded.structuredContent.agents[0].kind, "agent");
  } finally { store?.close(); rmSync(home, { recursive: true, force: true }); }
});

test("agent_list through the MCP registry returns sanitized owned bots without adding tools", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "localmcp-bot-mcp-"));
  let store;
  try {
    store = createBotStore({ dataDir: path.join(home, ".local-mcp"), deviceId: "home" });
    store.create({ botId: "bot-1", name: "Alpha helper", defaultEngine: "codex" });
    store.writeDocument("bot-1", "MEMORY.md", "private-memory-value");
    const config = createRuntimeConfig({ cwd: home, env: { SECRET_KEY: "bot-mcp-test", ALLOW_AGENTS: "1", LOCALMCP_INSTANCE_ID: "bot-mcp-test" } });
    const audit = createAuditLogger({ auditDir: config.state.auditDir });
    const auth = createAuthService({ config });
    const hub = { homeDir: home, env: {}, listAgents: async () => ({ ok: true, registered: [], discoveredSessions: [] }) };
    const registry = createToolRegistry({ config, auth, audit, agentHub: hub, cwd: home });
    assert.ok(registry.descriptorsFor({ kind: "secret-key" }).length <= 30);
    assert.ok(Buffer.byteLength(JSON.stringify(registry.descriptorsFor({ kind: "secret-key" })), "utf8") < 15800);
    const result = await registry.callTool({ params: { name: "agent_list", arguments: { query: "alpha" } } }, { kind: "secret-key" });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.agents[0].botId, "bot-1");
    assert.equal(JSON.stringify(result).includes("private-memory-value"), false);
    const peer = await registry.callTool({ params: { name: "agent_list", arguments: {} } }, { kind: "peer", permission: "readonly", scope: "local.read" });
    assert.equal(peer.structuredContent.totalBots, 0);
  } finally { store?.close(); rmSync(home, { recursive: true, force: true }); }
});

test("bot routes require owner and expose real storage and engine options", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "localmcp-bot-http-"));
  let store;
  try {
    let opens = 0;
    const sent = [];
    const createdSessions = [];
    const handoffs = [];
    let livePermission = true;
    let taskStatus = "completed";
    let sendError = false;
    const handler = createBotsHttpHandler({
      getStore: async () => { opens++; return store ||= createBotStore({ dataDir, deviceId: "home" }); },
      getOwnerId: () => "owner-1",
      sessionCtl: {
        getPermissionMode: async ({ engine }) => ({ engine, available: true, live: livePermission, mode: "on-request", options: [{ id: "on-request" }] }),
        resolveSessionTarget: (key) => ({ session: key === "codex:known" ? { engine: "codex", sessionId: "known", status: "ready" } : null }),
        getSessionDetail: (key) => ({ session: { id: key, title: "Existing" } }),
        sendToSession: async (args) => { sent.push(args); if (sendError) throw new Error("transport lost"); return { ok: true, taskId: `task-${sent.length}` }; },
        createNewSession: async (args) => { createdSessions.push(args); return { ok: true, task: { taskId: "created-task", engine: args.engine, sessionId: "created-session", status: "completed" } }; },
        handoffSession: async (args) => { handoffs.push(args); return { ok: true, task: { taskId: "handoff-task", engine: args.targetEngine, sessionId: "next-session", status: "completed" } }; },
      },
      getTask: () => ({ status: taskStatus }),
      readJsonBody: async (req) => req.body,
      sendJson: (res, status, payload) => { res.status = status; res.payload = payload; },
    });
    const call = async (method, pathName, body, isOwner = true) => {
      const res = {};
      assert.equal(await handler({ method, body }, res, new URL(pathName, "http://localhost"), { isOwner }), true);
      return res;
    };
    assert.equal((await call("GET", "/api/ui/bots", null, false)).status, 403);
    assert.equal(opens, 0);
    assert.equal((await call("GET", "/api/ui/bots/capabilities")).payload.autoMemory, false);
    assert.equal((await call("GET", "/api/ui/bots/permission-options?engine=codex")).payload.options[0].id, "on-request");
    assert.equal(opens, 0);
    const created = await call("POST", "/api/ui/bots", { botId: "one", name: "One", ownerId: "spoof" });
    assert.equal(created.status, 201);
    assert.equal(created.payload.bot.ownerId, "owner-1");
    assert.equal((await call("PATCH", "/api/ui/bots/one", { defaultDistillEngine: "codex", guardrails: { autoMemoryEnabled: true } })).status, 400);
    const createSecond = await call("POST", "/api/ui/bots", { botId: "two", name: "Two", defaultEngine: "codex", defaultModel: "model-test", defaultEffort: "high", permissions: { engineModes: { codex: "on-request" } } });
    assert.equal(createSecond.status, 201);
    await call("PUT", "/api/ui/bots/two/documents", { name: "SOUL.md", content: "identity" });
    assert.equal((await call("PUT", "/api/ui/bots/two/documents", { name: "AGENTS.md", content: "Use concise answers." })).status, 200);
    assert.equal((await call("GET", "/api/ui/bots/two")).payload.agents, "Use concise answers.");
    const newSession = await call("POST", "/api/ui/bots/two/session", { content: "Start", deliveryId: "create1" });
    assert.equal(newSession.payload.runtime.sessionId, "created-session");
    assert.equal(createdSessions[0].model, "model-test");
    assert.equal(createdSessions[0].effort, "high");
    assert.equal(createdSessions[0].mode, "on-request");
    assert.ok(createdSessions[0].prompt.includes("[Bot SOUL]\nidentity"));
    assert.ok(createdSessions[0].prompt.includes("[Bot AGENTS]\nUse concise answers."));
    assert.equal((await call("POST", "/api/ui/bots/two/session", { content: "Start", deliveryId: "create1" })).payload.deduplicated, true);
    assert.equal((await call("PATCH", "/api/ui/bots/two", { permissions: { engineModes: { codex: "on-request", gemini: "on-request" } } })).status, 200);
    const handoff = await call("POST", "/api/ui/bots/two/handoff", { content: "Continue", deliveryId: "handoff1", targetEngine: "gemini", model: "g-model", effort: "high", pointerRevision: 1 });
    assert.equal(handoff.payload.runtime.engine, "gemini");
    assert.equal(handoff.payload.runtime.pointerRevision, 2);
    assert.equal(handoffs[0].targetModel, "g-model");
    assert.equal(handoffs[0].mode, "on-request");
    assert.ok(handoffs[0].prompt.includes("[Bot AGENTS]\nUse concise answers."));
    assert.equal(store.bindCreatedTask({ taskId: "created-task", engine: "codex", sessionId: "old-session" }), null);
    assert.equal(store.runtime("two").engine, "gemini");
    assert.equal((await call("POST", "/api/ui/bots/two/handoff", { content: "Continue", deliveryId: "handoff1", targetEngine: "gemini", model: "g-model", effort: "high", pointerRevision: 1 })).payload.deduplicated, true);
    assert.equal((await call("PUT", "/api/ui/bots/one/documents", { name: "MEMORY.md", content: "x".repeat(9000) })).payload.content.length, 8000);
    assert.equal((await call("GET", "/api/ui/bots/one")).payload.memory.length, 8000);
    assert.equal((await call("GET", "/api/ui/bots/one", null, false)).status, 403);
    assert.equal((await call("POST", "/api/ui/bots/one/bind", { sessionKey: "codex:unknown", pointerRevision: 0 })).status, 400);
    assert.equal((await call("POST", "/api/ui/bots/one/bind", { sessionKey: "codex:known", pointerRevision: 0 })).payload.runtime.pointerRevision, 1);
    assert.equal((await call("GET", "/api/ui/bots/one/session")).payload.session.id, "codex:known");
    assert.equal((await call("POST", "/api/ui/bots/one/bind", { sessionKey: "codex:known", pointerRevision: 0 })).status, 400);
    assert.equal((await call("PATCH", "/api/ui/bots/one", { permissions: { engineModes: { codex: "yolo" } } })).status, 400);
    assert.equal((await call("PATCH", "/api/ui/bots/one", { defaultEngine: "codex", defaultModel: "model-test", defaultEffort: "high", permissions: { engineModes: { codex: "on-request" } } })).status, 200);
    assert.equal((await call("PUT", "/api/ui/bots/one/documents", { name: "SOUL.md", content: "careful" })).status, 200);
    assert.equal((await call("POST", "/api/ui/bots/one/messages", { content: "hello", deliveryId: "delivery1" })).payload.status, "completed");
    assert.equal(sent[0].mode, "on-request");
    assert.equal(sent[0].model, "model-test");
    assert.equal(sent[0].effort, "high");
    assert.ok(sent[0].prompt.includes("[Bot SOUL]\ncareful"));
    assert.ok(sent[0].prompt.includes("[Bot MEMORY]"));
    assert.equal((await call("POST", "/api/ui/bots/one/messages", { content: "hello", deliveryId: "delivery1" })).payload.deduplicated, true);
    assert.equal((await call("POST", "/api/ui/bots/one/messages", { content: "changed", deliveryId: "delivery1" })).status, 400);
    assert.equal((await call("POST", "/api/ui/bots/one/messages", { content: "again", deliveryId: "delivery2" })).status, 200);
    assert.equal(sent[1].prompt, "again");
    await call("PUT", "/api/ui/bots/one/documents", { name: "SOUL.md", content: "revised" });
    assert.equal((await call("POST", "/api/ui/bots/one/messages", { content: "third", deliveryId: "delivery3" })).status, 200);
    assert.ok(sent[2].prompt.includes("[Bot SOUL]\nrevised"));
    livePermission = false;
    assert.equal((await call("POST", "/api/ui/bots/one/messages", { content: "blocked", deliveryId: "delivery-blocked" })).status, 400);
    assert.equal(sent.length, 3);
    livePermission = true;
    sendError = true;
    const uncertain = await call("POST", "/api/ui/bots/one/messages", { content: "ambiguous", deliveryId: "delivery4" });
    assert.equal(uncertain.status, 202);
    assert.equal((await call("POST", "/api/ui/bots/one/messages", { content: "ambiguous", deliveryId: "delivery4" })).payload.status, "uncertain");
    assert.equal(sent.length, 4);
    assert.equal((await call("POST", "/api/ui/bots/one/bind", { sessionKey: "codex:known", pointerRevision: 1 })).status, 400);
  } finally { store?.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("handoff schedules an injected memory adapter without blocking the main route", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "localmcp-bot-distill-route-"));
  let store;
  try {
    store = createBotStore({ dataDir: root, deviceId: "home" });
    store.create({ botId: "one", name: "One", defaultDistillEngine: "codex", guardrails: { autoMemoryEnabled: true }, permissions: { engineModes: { gemini: "mode1" } } });
    store.switchPointer("one", { deviceId: "home", engine: "codex", sessionId: "old" }, 0);
    let finish;
    let started;
    const startedPromise = new Promise((resolve) => { started = resolve; });
    const handler = createBotsHttpHandler({
      getStore: async () => store,
      getOwnerId: () => "owner",
      summarizeMemory: async ({ engine, sessionKey }) => { assert.equal(engine, "codex"); assert.equal(sessionKey, "codex:old"); started(); return await new Promise((resolve) => { finish = resolve; }); },
      sessionCtl: { getPermissionMode: async () => ({ available: true, options: [{ id: "mode1" }] }), handoffSession: async () => ({ ok: true, task: { taskId: "task", engine: "gemini", sessionId: "new", status: "completed" } }) },
      readJsonBody: async (req) => req.body,
      sendJson: (res, status, payload) => { res.status = status; res.payload = payload; },
    });
    const res = {};
    await handler({ method: "POST", body: { content: "Continue", deliveryId: "d1", targetEngine: "gemini", pointerRevision: 1 } }, res, new URL("/api/ui/bots/one/handoff", "http://localhost"), { isOwner: true });
    assert.equal(res.status, 200);
    await startedPromise;
    finish("incremental memory");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.readDocument("one", "MEMORY.md"), "incremental memory");
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
});

test("room schema preserves stable bot ids across updates and initializes invitation tables", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const repo = createGroupMeshRepository(db);
    initGroupMeshTables(db);
    const room = repo.createRoom({ title: "Room" });
    const member = repo.addMember({ roomId: room.id, alias: "bot", botId: "bot-1" });
    assert.equal(member.botId, "bot-1");
    assert.equal(repo.updateMember(member.id, { status: "running" }).botId, "bot-1");
    assert.equal(repo.updateMember(member.id, { botId: "bot-2" }).botId, "bot-2");
    for (const name of ["room_invites", "guest_identities", "room_join_requests"]) {
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    }
    const columns = db.prepare("PRAGMA table_info(room_invites)").all().map((c) => c.name);
    assert.ok(columns.includes("credential_digest"));
    assert.ok(!columns.includes("credential"));
  } finally { db.close(); }
});

test("invitation stores a digest and enforces approval, limit, expiry and revocation", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const rooms = createGroupMeshRepository(db);
    const room = rooms.createRoom({ title: "Room" });
    let time = 100;
    const invites = createRoomInviteRepository(db, { now: () => time });
    const invite = invites.create({ roomId: room.id, expiresAt: 200, maxUses: 1 });
    assert.notEqual(invites.get(invite.id).credential_digest, invite.credential);
    const first = invites.requestJoin({ credential: invite.credential, identityId: "guest-1" });
    const second = invites.requestJoin({ credential: invite.credential, identityId: "guest-2" });
    assert.equal(first.status, "pending");
    assert.equal(invites.resolve(first.requestId, true).status, "approved");
    assert.equal(invites.requestJoin({ credential: invite.credential, identityId: "guest-1" }).requestId, first.requestId);
    assert.throws(() => invites.resolve(second.requestId, true), /unavailable/);
    const revoked = invites.create({ roomId: room.id, expiresAt: 200 });
    assert.equal(invites.revoke(revoked.id), true);
    assert.throws(() => invites.requestJoin({ credential: revoked.credential, identityId: "guest-3" }), /unavailable/);
    const expired = invites.create({ roomId: room.id, expiresAt: 200 });
    time = 200;
    assert.throws(() => invites.requestJoin({ credential: expired.credential, identityId: "guest-3" }), /unavailable/);
  } finally { db.close(); }
});

test("bot documents are bounded, unchanged writes are skipped, and ownership moves explicitly", () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "localmcp-bot-"));
  let store;
  try {
    store = createBotStore({ dataDir, deviceId: "home", now: () => 123 });
    store.create({ id: "test", name: "Test" });
    assert.throws(() => store.update("test", { permissions: null }), /Invalid engine permission/);
    assert.throws(() => store.update("test", { permissions: [] }), /Invalid engine permission/);
    assert.throws(() => store.update("test", { permissions: { mode: "full_access" } }), /Invalid engine permission/);
    store.update("test", { permissions: { engineModes: { codex: "on-request", gemini: "auto_edit" } } });
    assert.deepEqual(store.get("test").permissions.engineModes, { codex: "on-request", gemini: "auto_edit" });
    store.writeDocument("test", "MEMORY.md", "x".repeat(BOT_MEMORY_LIMIT + 100));
    const target = path.join(dataDir, "bots", "test", "MEMORY.md");
    assert.equal(readFileSync(target, "utf8").length, BOT_MEMORY_LIMIT);
    const before = statSync(target).mtimeMs;
    assert.equal(store.writeDocument("test", "MEMORY.md", "x".repeat(BOT_MEMORY_LIMIT)), false);
    assert.equal(statSync(target).mtimeMs, before);
    const pointer = { deviceId: "home", engine: "codex", sessionId: "one" };
    assert.equal(store.switchPointer("test", pointer, 0).pointerRevision, 1);
    const oldContextGeneration = store.runtime("test").contextGeneration;
    store.writeDocument("test", "SOUL.md", "new context");
    assert.equal(store.markContextInjected("test", 1, oldContextGeneration), false);
    assert.throws(() => store.switchPointer("test", pointer, 0), /Stale pointer/);
    assert.deepEqual(store.pointerHistory("test"), [{ pointer, pointerRevision: 1, changedAt: 123 }]);
    assert.equal(store.enqueueDelivery("test", { deliveryId: "d1", sourceRoomId: "room1", replyTo: "reply1" }).inserted, true);
    assert.equal(store.enqueueDelivery("test", { deliveryId: "d1", sourceRoomId: "room2" }).inserted, false);
    assert.equal(store.claimDelivery("test", "d1", "task1"), true);
    store.enqueueDelivery("test", { deliveryId: "d2" });
    assert.throws(() => store.claimDelivery("test", "d2", "task2"));
    store.switchPointer("test", { ...pointer, sessionId: "two" }, 1);
    store.close();
    store = createBotStore({ dataDir, deviceId: "home", now: () => 123 });
    assert.equal(store.getDelivery("test", "d1").source_room_id, "room1");
    assert.equal(store.getDelivery("test", "d1").pointer_revision, 1);
    assert.equal(store.completeDelivery("test", "d1"), true);
    assert.equal(store.runtime("test").sessionId, "two");
    assert.equal(store.claimDelivery("test", "d2", "task2"), true);
    assert.throws(() => store.migrateHomeDevice("test", "other"), /pending deliveries/);
    assert.equal(store.completeDelivery("test", "d2"), true);
    store.migrateHomeDevice("test", "other");
    assert.throws(() => store.writeDocument("test", "SOUL.md", "no"), /home device/);
    assert.throws(() => store.enqueueDelivery("test", { deliveryId: "d3" }), /home device/);
    assert.throws(() => store.completeDelivery("test", "d2"), /home device/);
    assert.throws(() => store.get("../escape"), /Invalid bot id/);
  } finally { store?.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("delivery reservation remains serialized after restart and stores no prompt", () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "localmcp-delivery-"));
  let store;
  try {
    store = createBotStore({ dataDir, deviceId: "home", now: () => 100 });
    store.create({ botId: "worker", name: "Worker" });
    store.switchPointer("worker", { deviceId: "home", engine: "codex", sessionId: "one" }, 0);
    store.enqueueDelivery("worker", { deliveryId: "first", sourceRoomId: "room", binding: { memberId: "m1", prompt: "private transcript" } });
    store.enqueueDelivery("worker", { deliveryId: "second", sourceRoomId: "room" });
    assert.equal(store.reserveNextDelivery("worker").delivery_id, "first");
    assert.equal(store.reserveNextDelivery("worker"), null);
    store.close();
    store = createBotStore({ dataDir, deviceId: "home", now: () => 101 });
    assert.equal(store.reserveNextDelivery("worker"), null);
    assert.equal(store.getDelivery("worker", "first").binding_json.includes("private transcript"), false);
    assert.equal(store.attachDeliveryTask("worker", "first", "task-1"), true);
    assert.equal(store.attachDeliveryTask("worker", "first", "task-2"), false);
    store.completeDelivery("worker", "first");
    assert.equal(store.reserveNextDelivery("worker").delivery_id, "second");
  } finally { store?.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("offline device proposals do not change authority and merge idempotently on home", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "localmcp-peer-bot-"));
  let home;
  let peer;
  try {
    home = createBotStore({ dataDir: path.join(root, "home"), deviceId: "home" });
    peer = createBotStore({ dataDir: path.join(root, "peer"), deviceId: "peer" });
    const bot = home.create({ botId: "assistant", name: "Assistant" });
    home.writeDocument("assistant", "MEMORY.md", "base");
    peer.cacheSnapshot({ bot, memory: "base" });
    assert.throws(() => peer.update("assistant", { permissions: { engineModes: { codex: "never" } } }), /home device/);
    assert.throws(() => peer.switchPointer("assistant", { deviceId: "peer", engine: "codex", sessionId: "x" }, 0), /home device/);
    const proposal = peer.queueMemoryProposal("assistant", "base + update");
    assert.equal(peer.listMemoryProposals("assistant").length, 1);
    assert.equal(home.mergeMemoryProposal(proposal).merged, true);
    assert.equal(home.readDocument("assistant", "MEMORY.md"), "base + update");
    assert.equal(home.mergeMemoryProposal(proposal).duplicate, true);
    assert.throws(() => home.mergeMemoryProposal({ ...proposal, memory: "other" }), /reused/);
    const conflict = peer.queueMemoryProposal("assistant", "stale change");
    assert.throws(() => home.mergeMemoryProposal(conflict), /conflict/);
  } finally { home?.close(); peer?.close(); rmSync(root, { recursive: true, force: true }); }
});

test("bot share grants are scoped, expire, revoke, and store only a digest", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "localmcp-bot-share-"));
  let store;
  let db;
  try {
    let time = 1000;
    store = createBotStore({ dataDir: root, deviceId: "home", now: () => time });
    store.create({ botId: "one", name: "One" });
    const grant = store.createShare("one", { expiresAt: 5000 });
    assert.equal(grant.scope, "message");
    assert.equal(store.verifyShare(grant.shareId, grant.token).botId, "one");
    assert.equal(store.verifyShare(grant.shareId, "x".repeat(43)), null);
    db = new DatabaseSync(path.join(root, "bots.sqlite"));
    const row = db.prepare("SELECT token_digest FROM bot_shares WHERE share_id = ?").get(grant.shareId);
    assert.notEqual(row.token_digest, grant.token);
    assert.equal(JSON.stringify(store.listShares("one")).includes(grant.token), false);
    assert.throws(() => store.createShare("one", { expiresAt: 5000, scope: "device_control" }), /scope/);
    assert.equal(store.revokeShare("one", grant.shareId), true);
    assert.equal(store.verifyShare(grant.shareId, grant.token), null);
    const expiring = store.createShare("one", { expiresAt: 2000 });
    time = 2000;
    assert.equal(store.verifyShare(expiring.shareId, expiring.token), null);
  } finally { db?.close(); store?.close(); rmSync(root, { recursive: true, force: true }); }
});

test("memory distillation is optional, asynchronous, bounded, and does not overwrite concurrent edits", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "localmcp-bot-distill-"));
  let store;
  try {
    store = createBotStore({ dataDir: root, deviceId: "home" });
    store.create({ botId: "one", name: "One", defaultDistillEngine: "codex" });
    store.writeDocument("one", "MEMORY.md", "original");
    assert.equal((await createBotMemoryDistiller({ store }).schedule({ botId: "one", sessionKey: "codex:one" })).reason, "unavailable");
    let finish;
    let started;
    const startedPromise = new Promise((resolve) => { started = resolve; });
    const distiller = createBotMemoryDistiller({ store, summarize: async ({ engine }) => {
      assert.equal(engine, "codex");
      started();
      return await new Promise((resolve) => { finish = resolve; });
    } });
    const job = distiller.schedule({ botId: "one", sessionKey: "codex:one" });
    assert.equal(distiller.schedule({ botId: "one", sessionKey: "codex:one" }), job);
    await startedPromise;
    store.writeDocument("one", "MEMORY.md", "user edit");
    finish("model result");
    assert.equal((await job).reason, "memory_changed");
    assert.equal(store.readDocument("one", "MEMORY.md"), "user edit");
    const bounded = createBotMemoryDistiller({ store, summarize: async () => "x".repeat(9000) });
    assert.equal((await bounded.schedule({ botId: "one", sessionKey: "codex:one" })).ok, true);
    assert.equal(store.readDocument("one", "MEMORY.md").length, 8000);
    const failing = createBotMemoryDistiller({ store, summarize: async () => { throw new Error("failed"); } });
    assert.equal((await failing.schedule({ botId: "one", sessionKey: "codex:one" })).reason, "failed");
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
});

test("bot trigger evaluates guardrails before running its probe", async () => {
  const day = 86400000;
  const now = () => 20 * day;
  const trigger = { enabled: true, triggerType: "schedule_probe", interactive: true, createdAt: 20 * day, dailyWakeLimit: 2, config: { probeCommand: "probe" } };
  let probes = 0;
  const execProbeFn = async () => { probes++; return { exitCode: 0, stdout: "ok" }; };
  const evalWith = (state, change = {}) => evaluateBotTrigger({ ...trigger, ...change }, state, { now, execProbeFn });
  assert.equal((await evalWith({ lastInteractionAt: 6 * day })).reason, "idle_pause");
  assert.equal((await evalWith({ lastInteractionAt: 13 * day, lastWakeAt: 20 * day - 1 })).reason, "idle_throttle");
  assert.equal((await evalWith({ lastInteractionAt: 18 * day }, { guardrails: { idlePauseDays: 2 } })).reason, "idle_pause");
  assert.equal((await evalWith({ permissionBlockedAt: 19 * day })).reason, "permission_timeout");
  assert.equal((await evalWith({}, { expiresAt: 20 * day })).reason, "expired");
  assert.equal((await evalWith({}, { expiresAt: new Date(20 * day).toISOString() })).reason, "expired");
  assert.equal((await evalWith({}, { expiresAt: "invalid" })).reason, "invalid_expiry");
  assert.equal((await evalWith({}, { createdAt: null })).reason, "missing_interaction_baseline");
  assert.equal((await evalWith({ wakeDay: new Date(now()).toISOString().slice(0, 10), wakeCount: 2 })).reason, "daily_limit");
  assert.equal(probes, 0);
  assert.equal((await evalWith({ lastInteractionAt: 20 * day })).shouldWake, true);
  assert.equal(probes, 1);
  assert.equal((await evaluateBotTrigger(trigger, {}, { now, execProbeFn: async () => ({ exitCode: 1 }) })).shouldWake, false);
  assert.equal((await evalWith({}, { triggerType: "webhook" })).shouldWake, true);
  assert.equal(probes, 2);
});
