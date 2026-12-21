import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBotStore } from "../../src/bots/store.js";
import { createBotsHttpHandler } from "../../src/bots/router.js";
import { createAgentTools } from "../../src/tools/agents.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createBotMemoryDistiller, createCodexMemorySummarizer } from "../../src/bots/distill.js";
import { createAgentHub } from "../../src/agents/hub.js";

test("memory distillation reaches the native provider through AgentHub with restrictions intact", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "localmcp-memory-hub-"));
  let dispatched;
  const provider = {
    probe: () => ({ engine: "codex", available: true, installed: true, cliReady: true, appServerSupported: true, transport: "codex_app_server" }),
    dispatch: async (args) => { dispatched = args; return { status: "completed", sessionId: "digest-session", initialOutput: "A durable preference", transport: "codex_app_server" }; },
  };
  const hub = createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, homeDir: dir, providers: new Map([["codex", provider]]) });
  const store = createBotStore({ dataDir: path.join(dir, "data"), deviceId: "home" });
  const unsubscribe = hub.store.onTaskUpdate(({ task }) => store.resolvePrivateTask(task));
  try {
    store.create({ botId: "one", name: "One", defaultDistillEngine: "codex", guardrails: { autoMemoryEnabled: true } });
    const summarize = createCodexMemorySummarizer({ agentHub: hub, sessionCtl: { getSessionDetail: () => ({ session: { timeline: [{ kind: "user", text: "I prefer short answers." }, { kind: "assistant", text: "Understood." }] } }) }, getBotStore: async () => store });
    const distiller = createBotMemoryDistiller({ store, summarize });
    assert.equal((await distiller.schedule({ botId: "one", sessionKey: "codex:previous" })).ok, true);
    assert.equal(dispatched.profile, "rpc");
    assert.equal(dispatched.sandbox, "read-only");
    assert.equal(dispatched.approvalPolicy, "untrusted");
    assert.equal(store.readDocument("one", "MEMORY.md"), "A durable preference");
    assert.equal(store.isPrivateSession("codex:digest-session"), true);
    assert.equal(store.hasPendingMemoryPrivacy(), false);
  } finally { unsubscribe(); await hub.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("production memory adapter uses bounded text and a restricted native task", async () => {
  let request;
  let update;
  const privacyEvents = [];
  let task = { taskId: "task", status: "working" };
  const agentHub = {
    providers: new Map([["codex", { probe: () => ({ available: true, cliReady: true, appServerSupported: true }) }]]),
    store: { getTask: () => task, onTaskUpdate: (fn) => { update = fn; return () => {}; } },
    dispatchTask: async (args) => { request = args; setImmediate(() => { task = { taskId: "task", sessionId: "private-summary", status: "completed", result: { summary: "Updated memory" } }; update?.({ task }); }); return { task }; },
  };
  const sessionCtl = { getSessionDetail: () => ({ session: { timeline: [
    { kind: "user", text: "[Bot SOUL]\nprivate instruction" },
    { kind: "user", text: "User prefers concise replies" },
    { kind: "assistant", text: "Understood" },
    { kind: "process_group", text: "private command" },
  ] } }) };
  const summarize = createCodexMemorySummarizer({ agentHub, sessionCtl, getBotStore: async () => ({
    beginPrivateMemory: (...args) => { privacyEvents.push(args); return "pending-id"; },
    attachPrivateTask: () => true,
    recordPrivateSession: (...args) => privacyEvents.push(args),
  }) });
  assert.equal(summarize.supportsEngine("codex"), true);
  assert.equal(summarize.supportsEngine("gemini"), false);
  assert.equal(await summarize({ botId: "one", engine: "codex", sessionKey: "codex:old", previousMemory: "old" }), "Updated memory");
  assert.deepEqual(privacyEvents[0], ["one"]);
  assert.deepEqual(privacyEvents[1], ["one", "codex", "private-summary", "pending-id"]);
  assert.equal(request.profile, "rpc");
  assert.equal(request.sandbox, "read-only");
  assert.equal(request.approvalPolicy, "untrusted");
  assert.match(request.prompt, /User prefers concise replies/);
  assert.doesNotMatch(request.prompt, /private instruction|private command|Understood/);
  await assert.rejects(summarize({ engine: "gemini", sessionKey: "gemini:x", previousMemory: "" }), /unavailable/);
  const originalDetail = sessionCtl.getSessionDetail;
  sessionCtl.getSessionDetail = () => ({ session: { timeline: [{ kind: "user", text: "Only message" }] } });
  const previousEvents = privacyEvents.length;
  await assert.rejects(summarize({ botId: "one", engine: "codex", sessionKey: "codex:old", previousMemory: "" }), /Not enough independent/);
  assert.equal(privacyEvents.length, previousEvents);
  sessionCtl.getSessionDetail = originalDetail;
  let cancel;
  agentHub.dispatchTask = async () => ({ task: { taskId: "task", status: "input_required" } });
  agentHub.store.getTask = () => ({ taskId: "task", status: "input_required" });
  agentHub.getOrUpdateResult = async (args) => { cancel = args; };
  await assert.rejects(summarize({ botId: "one", engine: "codex", sessionKey: "codex:old", previousMemory: "" }), /did not complete/);
  assert.deepEqual(cancel, { task_id: "task", action: "cancel" });
});

test("private memory task remains fail-closed across restart until its session is identified", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "localmcp-private-memory-"));
  let store = createBotStore({ dataDir: dir, deviceId: "home" });
  try {
    store.create({ botId: "one", name: "One" });
    const pending = store.beginPrivateMemory("one");
    assert.equal(store.attachPrivateTask("one", pending, "task-private"), true);
    store.close();
    store = createBotStore({ dataDir: dir, deviceId: "home" });
    assert.equal(store.hasPendingMemoryPrivacy(), true);
    assert.equal(store.resolvePrivateTask({ taskId: "task-private", engine: "codex", sessionId: "memory-session" }), true);
    assert.equal(store.hasPendingMemoryPrivacy(), false);
    assert.equal(store.isPrivateSession("codex:memory-session"), true);
    const withoutTaskId = store.beginPrivateMemory("one");
    assert.equal(store.resolvePrivateTask({ taskId: "recovered-task", engine: "codex", sessionId: "recovered-session", fromAgent: `bot-memory:${withoutTaskId}` }), true);
    assert.equal(store.isPrivateSession("codex:recovered-session"), true);
    store.close();
    store = createBotStore({ dataDir: dir, deviceId: "home" });
    assert.equal(store.isPrivateSession("codex:memory-session"), true);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("an unavailable existing distill engine does not block unrelated settings", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "localmcp-memory-settings-"));
  const store = createBotStore({ dataDir: dir, deviceId: "home" });
  try {
    let available = true;
    const summarize = async () => "memory";
    summarize.supportsEngine = (engine) => available && engine === "codex";
    const handler = createBotsHttpHandler({ getStore: async () => store, getOwnerId: () => "owner", summarizeMemory: summarize,
      sessionCtl: {}, readJsonBody: async (req) => req.body, sendJson: (res, status, payload) => { res.status = status; res.payload = payload; } });
    const call = async (method, url, body) => { const res = {}; await handler({ method, body }, res, new URL(url, "http://localhost"), { isOwner: true }); return res; };
    assert.equal((await call("POST", "/api/ui/bots", { botId: "one", name: "One", defaultDistillEngine: "codex", guardrails: { autoMemoryEnabled: true } })).status, 201);
    available = false;
    assert.equal((await call("PATCH", "/api/ui/bots/one", { name: "Renamed" })).status, 200);
    assert.equal((await call("PATCH", "/api/ui/bots/one", { defaultDistillEngine: "gemini" })).status, 400);
    assert.equal((await call("PATCH", "/api/ui/bots/one", { guardrails: { autoMemoryEnabled: false } })).status, 200);
    assert.equal((await call("GET", "/api/ui/bots/capabilities")).payload.autoMemory, false);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("agent_list ranks owned bots first and does not disclose private bot fields to peers", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "localmcp-bot-catalog-"));
  let store;
  try {
    store = createBotStore({ dataDir: path.join(home, ".local-mcp"), deviceId: "home" });
    store.create({ botId: "bot-1", ownerId: "owner", name: "Research Helper", description: "paper analysis", defaultEngine: "codex" });
    store.writeDocument("bot-1", "SOUL.md", "private-soul-content");
    const hub = { homeDir: home, env: {}, listAgents: async () => ({ ok: true, registered: [{ agentId: "worker", engine: "codex" }], discoveredSessions: [{ id: "codex:s1", engine: "codex", preview: "private-soul-content", matchSnippet: "private-soul-content" }] }) };
    const config = { state: { allowAgents: true, deviceId: "home", port: 8787 } };
    const tools = createAgentTools({ config, auth: { requireReadAuth() {} }, agentHub: hub });
    const list = tools.find((tool) => tool.name === "agent_list");
    const owner = await list.handler({}, { authContext: { kind: "secret-key" } });
    assert.equal(owner.structuredContent.agents[0].kind, "bot");
    assert.equal(owner.structuredContent.agents[0].botId, "bot-1");
    assert.equal(owner.structuredContent.discoveredSessions[0].preview, "private-soul-content");
    const searched = await list.handler({ query: "paper analysis" }, { authContext: { kind: "secret-key" } });
    assert.equal(searched.structuredContent.totalBots, 1);
    assert.equal((await list.handler({ query: "not-found" }, { authContext: { kind: "secret-key" } })).structuredContent.totalBots, 0);
    const peerList = await list.handler({}, { authContext: { kind: "peer", scope: "local.read" } });
    assert.equal(peerList.structuredContent.totalBots, 0);
    assert.equal(JSON.stringify(peerList).includes("private-soul-content"), false);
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
    assert.equal(store.runtime("one").state.memoryDistill.status, "completed");
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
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
    store.update("one", { guardrails: { autoMemoryEnabled: true } });
    let finishDisabled;
    const disabled = createBotMemoryDistiller({ store, summarize: async () => await new Promise((resolve) => { finishDisabled = resolve; }) });
    const pending = disabled.schedule({ botId: "one", sessionKey: "codex:one" });
    await new Promise((resolve) => setImmediate(resolve));
    store.update("one", { guardrails: { autoMemoryEnabled: false } });
    finishDisabled("must not be saved");
    assert.equal((await pending).reason, "settings_changed");
    assert.equal(store.readDocument("one", "MEMORY.md"), "user edit");
    const bounded = createBotMemoryDistiller({ store, summarize: async () => "x".repeat(9000) });
    assert.equal((await bounded.schedule({ botId: "one", sessionKey: "codex:one" })).ok, true);
    assert.equal(store.readDocument("one", "MEMORY.md").length, 8000);
    const failing = createBotMemoryDistiller({ store, summarize: async () => { throw new Error("failed"); } });
    assert.equal((await failing.schedule({ botId: "one", sessionKey: "codex:one" })).reason, "failed");
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
});
