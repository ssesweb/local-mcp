import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { pathToFileURL } from "node:url";
import { createPeerStore } from "../../src/peers/store.js";
import { createRoomService } from "../../src/rooms/service.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createPeerMcpGateway } from "../../src/peers/mcp-gateway.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createUiRouter } from "../../src/ui/api.js";

test("peerStore locks external contacts to readonly and preserves Phase 2/3 metadata", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-ext-peer-"));
  try {
    const store = createPeerStore({
      stateDir: tmpDir,
      hostname: "test-host",
      platform: "win32",
    });

    const device = store.upsertPeer({
      deviceId: "dev_own_1",
      alias: "My Laptop",
      permission: "full",
    });
    assert.equal(device.contactType, "device");
    assert.equal(device.permission, "full");

    const contact = store.upsertPeer({
      deviceId: "dev_ext_1",
      alias: "Alice Agent",
      contactType: "contact",
      permission: "full",
      contactProfile: {
        ownerLabel: "Alice",
        defaultEngine: "codex",
        defaultSessionId: "sess_abc",
        allowedEngines: ["codex", "claude"],
        note: "Frontend helper",
      },
      authScheme: "ed25519",
      publicKey: "ed25519_pub_test",
      rateLimitPerMin: 20,
    });

    assert.equal(contact.contactType, "contact");
    assert.equal(contact.permission, "readonly");
    assert.equal(contact.contactProfile.ownerLabel, "Alice");
    assert.equal(contact.contactProfile.defaultEngine, "codex");
    assert.equal(contact.contactProfile.defaultSessionId, "sess_abc");
    assert.deepEqual(contact.allowedEngines, ["codex", "claude"]);
    assert.equal(contact.authScheme, "ed25519");
    assert.equal(contact.publicKey, "ed25519_pub_test");
    assert.equal(contact.rateLimitPerMin, 20);

    assert.throws(
      () => store.updatePeer("dev_ext_1", { permission: "full" }),
      /locked to 'readonly'/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("roomService isolates external_contact members, blocks master assignment, and scopes task envelopes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-ext-room-"));
  try {
    const peerStore = createPeerStore({
      stateDir: tmpDir,
      hostname: "host-a",
      platform: "win32",
    });
    peerStore.upsertPeer({
      deviceId: "peer_ext_bob",
      alias: "Bob Node",
      contactType: "contact",
      permission: "full",
    });

    const dispatched = [];
    const mockGateway = {
      async callTool(toolName, args) {
        dispatched.push({ toolName, args });
        return {
          structuredContent: { ok: true, status: "running", task: { taskId: "t_ext_1" } },
          content: [{ type: "text", text: JSON.stringify({ ok: true, status: "running", task: { taskId: "t_ext_1" } }) }],
        };
      },
      listPeers() {
        return peerStore.listPeers();
      },
    };

    const rs = createRoomService({
      peerStore,
      peerGateway: mockGateway,
      enableScheduleTimer: false,
      config: { state: { allowedRoots: [tmpDir], serverName: "HostA" } },
    });

    const created = rs.createRoom({
      title: "Cross-User Room",
      announcement: "Public sprint goal",
    });
    const roomId = created.room.id;

    assert.throws(
      () =>
        rs.bindExistingSessionMember(roomId, {
          deviceId: "peer_ext_bob",
          engine: "codex",
          alias: "bob-codex",
          setAsMaster: true,
        }),
      /cannot be assigned as room master/i
    );

    const extMember = rs.bindExistingSessionMember(roomId, {
      deviceId: "peer_ext_bob",
      engine: "codex",
      alias: "bob-codex",
    });
    assert.equal(extMember.memberOrigin, "external_contact");
    assert.equal(extMember.role, "worker");
    assert.equal(extMember.restrictedSandbox, true);
    assert.equal(extMember.cwd, "");

    assert.throws(
      () => rs.updateRoom(roomId, { masterMemberId: extMember.id }),
      /cannot be assigned as room master/i
    );

    await rs.dispatchRoomFromMcp({
      roomId,
      target: "bob-codex",
      prompt: "Review the API contract",
      fromAgent: "human",
    });

    assert.equal(dispatched.length, 1);
    const sentPrompt = String(dispatched[0]?.args?.prompt || "");
    assert.ok(sentPrompt.includes("[ROOM ANNOUNCEMENT]"));
    assert.ok(sentPrompt.includes("Public sprint goal"));
    assert.ok(sentPrompt.includes("[EXTERNAL CONTACT SCOPE]"));
    assert.ok(!sentPrompt.includes("[POLICY_ACK"));
    assert.ok(!sentPrompt.includes("[ORCHESTRATOR_ONLY"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Contacts tab and room picker separate own devices from external contacts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-ext-ui-"));
  try {
    const mdUrl = pathToFileURL(path.resolve("src/ui/public/markdown.js")).href;
    const rawTabs = fs.readFileSync(path.resolve("src/ui/public/mobile-tabs-module.js"), "utf8");
    const patchedTabs = rawTabs.replace('"/assets/markdown.js"', JSON.stringify(mdUrl));
    const tmpTabsMod = path.join(tmpDir, "mobile-tabs.mjs");
    fs.writeFileSync(tmpTabsMod, patchedTabs, "utf8");
    const { renderMobileContactsTabMarkup } = await import(pathToFileURL(tmpTabsMod).href);

    const rawSide = fs.readFileSync(path.resolve("src/ui/public/room-side-module.js"), "utf8");
    const patchedSide = rawSide.replace('"/assets/markdown.js"', JSON.stringify(mdUrl));
    const tmpSideMod = path.join(tmpDir, "room-side.mjs");
    fs.writeFileSync(tmpSideMod, patchedSide, "utf8");
    const { renderRoomModalsMarkup } = await import(pathToFileURL(tmpSideMod).href);

    const html = renderMobileContactsTabMarkup({
      devices: [
      { deviceId: "self_1", alias: "My PC", isSelf: true, online: true, contactType: "device" },
      {
        deviceId: "ext_1",
        alias: "Carol Agent",
        online: true,
        contactType: "contact",
        contactProfile: { ownerLabel: "Carol", defaultEngine: "claude" },
      },
    ],
    activeDeviceId: "self_1",
    rooms: [],
    engines: [{ engine: "codex", installed: true, available: true }],
    bots: [{ botId: "bot_1", name: "My assistant", defaultEngine: "codex" }, { botId: "bot_off", name: "Disabled assistant", enabled: false }],
    templates: [],
    copy: {
      contactsDevicesTag: "Connected Devices",
      contactsExternalTag: "External Agents",
      addExternalContactBtn: "Add",
      directChatBtn: "Chat",
      addToRoomBtn: "To Room",
    },
  });

  assert.ok(html.includes("open-add-external-contact-modal"));
  assert.ok(html.includes("Carol Agent"));
  assert.ok(html.includes("contact-direct-chat"));
  assert.ok(html.includes("contact-add-to-room"));
  assert.ok(html.includes("edit-external-contact"));
  assert.ok(html.indexOf("My assistant") < html.indexOf('data-engine="codex"'));
  assert.match(html, /data-action="chat-bot" data-bot-id="bot_off" disabled/);

  const templateHtml = renderRoomModalsMarkup({
    state: { roomModal: "templates", engines: [{ engine: "codex", installed: true }, { engine: "missing-engine", installed: false }] },
    modelOptions: () => [{ id: "model-a", label: "Model A" }],
    effortOptions: () => ["low", "high"],
  });
  assert.match(templateHtml, /<select id="tpl-model"/);
  assert.match(templateHtml, /Model A/);
  assert.match(templateHtml, /name="defaultEffort"/);
  assert.doesNotMatch(templateHtml, /missing-engine/);

  const pickerHtml = renderRoomModalsMarkup({
    state: {
      roomModal: "create-room",
      hostDeviceId: "self_1",
      engines: [{ engine: "codex", available: true }],
      peersDevices: [
        { deviceId: "self_1", alias: "My PC", isSelf: true, online: true, contactType: "device" },
        {
          deviceId: "ext_1",
          alias: "Carol Agent",
          online: true,
          contactType: "contact",
          allowedEngines: ["claude"],
        },
      ],
      roomPickerActiveDeviceId: "ext_1",
    },
    copy: { pickerDevicesHeading: "Devices", pickerContactsHeading: "Contacts" },
  });

  assert.ok(pickerHtml.includes("Carol Agent"));
  assert.ok(!pickerHtml.includes("No external contacts"));
  assert.ok(pickerHtml.includes('data-contact-type="contact"'));
  assert.ok(pickerHtml.includes('data-engine="claude"'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("peerGateway denies external contacts direct session control and local mutations", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-ext-gw-"));
  try {
    const cfg = createRuntimeConfig({
      cwd: tmpDir,
      env: {
        SECRET_KEY: "sec-ext-test",
        ALLOW_AGENTS: "1",
        ALLOW_WRITES: "1",
        ALLOW_SHELL: "1",
        LOCALMCP_INSTANCE_ID: "ext-gw-test",
      },
    });
    const peerStore = createPeerStore({ config: cfg, artifactDir: path.join(tmpDir, ".mcp-artifacts") });
    peerStore.upsertPeer({
      deviceId: "peer_ext_alice",
      alias: "Alice",
      contactType: "contact",
      permission: "full",
    });
    const auth = createAuthService({ config: cfg, peerStore });
    const audit = createAuditLogger({ auditDir: cfg.state.auditDir });
    const dispatched = [];
    const fakeHub = {
      async notifyOrInbox(args) {
        dispatched.push({ kind: "notify", args });
        return { ok: true, delivery: "push" };
      },
      async dispatchTask(args) {
        dispatched.push({ kind: "dispatch", args });
        return { ok: true, status: "completed", taskId: "tsk_ext_1" };
      },
    };
    const gateway = createPeerMcpGateway({ config: cfg, auth, audit, peerStore });
    const registry = createToolRegistry({ config: cfg, auth, audit, agentHub: fakeHub, peerGateway: gateway, cwd: tmpDir });
    gateway.attach({ registry });

    const writeDenied = await gateway.executeInboundToolCall({
      peerDeviceId: "peer_ext_alice",
      name: "write_file",
      arguments: { path: path.join(tmpDir, "evil.txt"), content: "nope" },
    });
    assert.equal(writeDenied?.structuredContent?.code, "PEER_PERMISSION_DENIED");

    const steerDenied = await gateway.executeInboundToolCall({
      peerDeviceId: "peer_ext_alice",
      name: "agent_notify",
      arguments: { action: "steer", to_agent: "codex", message: "hijack" },
    });
    assert.equal(steerDenied?.structuredContent?.code, "PEER_PERMISSION_DENIED");

    const notifyOk = await gateway.executeInboundToolCall({
      peerDeviceId: "peer_ext_alice",
      name: "agent_notify",
      arguments: { action: "send", to_agent: "codex", message: "hello", cwd: tmpDir },
    });
    assert.equal(notifyOk?.structuredContent?.code, "PEER_PERMISSION_DENIED");

    const dispatchOk = await gateway.executeInboundToolCall({
      peerDeviceId: "peer_ext_alice",
      name: "agent_dispatch",
      arguments: { engine: "codex", prompt: "summarize", cwd: tmpDir },
    });
    assert.equal(dispatchOk?.structuredContent?.code, "PEER_PERMISSION_DENIED");
    assert.deepEqual(dispatched, []);

    gateway.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("external room posts require the authenticated peer's own membership", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-ext-room-auth-"));
  let roomService;
  let gateway;
  try {
    const config = createRuntimeConfig({ cwd: tmpDir, env: { SECRET_KEY: "sec-ext-room-test", ALLOW_AGENTS: "1", LOCALMCP_INSTANCE_ID: "ext-room-test" } });
    const peerStore = createPeerStore({ config, artifactDir: path.join(tmpDir, ".mcp-artifacts") });
    for (const id of ["peer_alice", "peer_bob", "peer_other"]) peerStore.upsertPeer({ deviceId: id, alias: id, contactType: "contact" });
    const auth = createAuthService({ config, peerStore });
    const audit = createAuditLogger({ auditDir: config.state.auditDir });
    roomService = createRoomService({ config, peerStore, enableScheduleTimer: false });
    const room = roomService.createRoom({ title: "Room" }).room;
    const aliceMember = roomService.bindExistingSessionMember(room.id, { deviceId: "peer_alice", engine: "codex", alias: "alice" });
    roomService.bindExistingSessionMember(room.id, { deviceId: "peer_bob", engine: "codex", alias: "bob" });
    const hub = { roomService };
    gateway = createPeerMcpGateway({ config, auth, audit, peerStore });
    gateway.attach({ registry: createToolRegistry({ config, auth, audit, agentHub: hub, peerGateway: gateway, cwd: tmpDir }) });
    const post = (device, alias) => gateway.executeInboundToolCall({ peerDeviceId: device, name: "agent_notify", arguments: { action: "room_post", room_id: room.id, message: "hello", ...(alias ? { from_agent: alias } : {}) } });
    assert.equal((await post("peer_other", "alice")).isError, true);
    assert.equal((await post("peer_alice", "bob")).isError, true);
    const result = await post("peer_alice", "alice");
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.message.senderAlias, "alice");
    const read = (device, roomId) => gateway.executeInboundToolCall({ peerDeviceId: device, name: "agent_notify", arguments: { action: "room_read", room_id: roomId } });
    assert.equal((await read("peer_other", room.id)).isError, true);
    const roomView = await read("peer_alice", room.id);
    assert.equal(roomView.isError, undefined);
    assert.equal(roomView.structuredContent.room.id, room.id);
    assert.equal(Object.hasOwn(roomView.structuredContent.roster[0], "sessionKey"), false);
    gateway.attach({ registry: { callTool: async (_request, context) => ({ structuredContent: { permission: context.permission, scope: context.scope } }) } });
    const context = await post("peer_alice", "alice");
    assert.deepEqual(context.structuredContent, { permission: "readonly", scope: "local.read" });

    const artifactDir = config.state.artifactDir;
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(path.join(artifactDir, "peers.json"), JSON.stringify({ peers: [
      { deviceId: "peer_alice", contactType: "contact", permission: "full" },
      { deviceId: "peer_other", contactType: "contact", permission: "full" },
    ] }));
    const fallbackGateway = createPeerMcpGateway({ config, auth, audit });
    try {
      fallbackGateway.attach({ registry: createToolRegistry({ config, auth, audit, agentHub: hub, peerGateway: fallbackGateway, cwd: tmpDir }) });
      const fallbackPost = (device, alias) => fallbackGateway.executeInboundToolCall({ peerDeviceId: device, permission: "full", name: "agent_notify", arguments: { action: "room_post", room_id: room.id, message: "replay", from_agent: alias } });
      assert.equal((await fallbackPost("peer_other", "alice")).isError, true);
      assert.equal((await fallbackPost("peer_alice", "bob")).isError, true);
      assert.equal((await fallbackPost("peer_alice", "alice")).isError, undefined);
      assert.equal(roomService.removeMember(room.id, aliceMember.id), true);
      assert.equal((await fallbackPost("peer_alice", "alice")).isError, true, "replayed post must fail after membership removal");
      fallbackGateway.attach({ registry: { callTool: async (_request, ctx) => ({ structuredContent: { permission: ctx.permission, scope: ctx.scope } }) } });
      assert.deepEqual((await fallbackPost("peer_alice", "alice")).structuredContent, { permission: "readonly", scope: "local.read" });
    } finally { fallbackGateway.close(); }
  } finally {
    roomService?.close();
    gateway?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("readonly external room HTTP posts use authenticated membership without granting control", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-ext-http-"));
  let roomService;
  let router;
  let server;
  try {
    const config = createRuntimeConfig({ cwd: tmpDir, env: { SECRET_KEY: "sec-ext-http-test", ALLOW_AGENTS: "1", LOCALMCP_INSTANCE_ID: "ext-http-test" } });
    const peerStore = createPeerStore({ config, artifactDir: path.join(tmpDir, ".mcp-artifacts") });
    for (const id of ["peer_alice", "peer_other"]) peerStore.upsertPeer({ deviceId: id, alias: id, contactType: "contact" });
    const auth = createAuthService({ config, peerStore });
    const audit = createAuditLogger({ auditDir: config.state.auditDir });
    roomService = createRoomService({ config, peerStore, enableScheduleTimer: false });
    const room = roomService.createRoom({ title: "Room" }).room;
    roomService.bindExistingSessionMember(room.id, { deviceId: "peer_alice", engine: "codex", alias: "alice" });
    router = createUiRouter({ config, auth, audit, agentHub: {}, peerStore, roomService, homeDir: tmpDir, botDataDir: path.join(tmpDir, "bot-data"), dbPath: "", enableRoomScheduleTimer: false });
    server = http.createServer((req, res) => {
      const id = String(req.headers["x-test-peer"] || "");
      const context = id ? { peerDeviceId: id, permission: "readonly", localRecord: peerStore.getPeer(id) } : null;
      void router.handle(req, res, new URL(req.url, "http://localhost"), { peerContext: context }).catch(() => res.writeHead(500).end());
    });
    server.on("upgrade", (req, socket, head) => router.handleUpgrade(req, socket, head, new URL(req.url, "http://localhost"), {
      peerContext: { peerDeviceId: "peer_alice", permission: "readonly", localRecord: peerStore.getPeer("peer_alice") },
    }));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (id, url, body) => fetch(`${base}${url}`, { method: "POST", headers: { "x-test-peer": id, "content-type": "application/json" }, body: JSON.stringify(body) });
    const ok = await post("peer_alice", `/api/ui/rooms/${room.id}/messages`, { content: "hello", senderAlias: "alice" });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).message.senderAlias, "alice");
    assert.equal((await post("peer_other", `/api/ui/rooms/${room.id}/messages`, { content: "hello", senderAlias: "alice" })).status, 403);
    assert.equal((await post("peer_alice", "/api/ui/rooms", { title: "unauthorized" })).status, 403);
    const botCreated = await fetch(`${base}/api/ui/bots`, { method: "POST", headers: { "x-secret-key": "sec-ext-http-test", "content-type": "application/json" }, body: JSON.stringify({ botId: "private", name: "Private" }) });
    assert.equal(botCreated.status, 201);
    const privateBot = await fetch(`${base}/api/ui/bots/private`, { headers: { "x-test-peer": "peer_alice" } });
    assert.equal(privateBot.status, 403);
    for (const endpoint of ["/api/ui/bootstrap?autoDetail=1", "/api/ui/sessions", "/api/ui/sessions?detail=codex%3Aprivate", "/api/ui/sessions?query=secret", "/api/ui/attachments/file?path=secret", "/api/ui/workspace/file?path=secret", "/api/ui/stream", "/api/ui/shares/export?sessionId=codex%3Aprivate"]) {
      assert.equal((await fetch(`${base}${endpoint}`, { headers: { "x-test-peer": "peer_alice" } })).status, 403, endpoint);
    }
    const wsResponse = await new Promise((resolve, reject) => {
      const socket = net.connect(server.address().port, "127.0.0.1");
      let response = "";
      socket.on("connect", () => socket.write("GET /api/ui/ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: MDEyMzQ1Njc4OWFiY2RlZg==\r\n\r\n"));
      socket.on("data", (chunk) => { response += chunk.toString(); });
      socket.on("end", () => resolve(response));
      socket.on("error", reject);
    });
    assert.match(wsResponse, /^HTTP\/1\.1 403 /);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    router?.close();
    roomService?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
