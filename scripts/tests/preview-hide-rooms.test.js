import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomInt, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";

import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { buildServerInstructions } from "../../src/core/context-discovery.js";
import { createExternalBotAuthority } from "../../src/bots/external-authority.js";
import { createPrivateExternalBotAdapter } from "../../src/bots/private-external-adapter.js";
import { createAgentTools } from "../../src/tools/agents.js";
import { createUiRouter } from "../../src/ui/api.js";
import { openUiDb } from "../../src/ui/ui-db.js";
import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";

async function reservePort() {
  for (let i = 0; i < 40; i += 1) {
    const port = randomInt(40000, 60000);
    const server = http.createServer();
    const ok = await new Promise((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (ok) {
      await new Promise((resolve) => server.close(resolve));
      return port;
    }
  }
  throw new Error("No free test port");
}

test("preview disables room HTTP routes and MCP room actions while preserving src/rooms, existing data, templates, ask_user, and external bot email wake", async () => {
  for (const rel of ["src/rooms/db.js", "src/rooms/invites.js", "src/rooms/router.js", "src/rooms/service.js", "src/rooms/triggers.js", "src/rooms/arbitration.js"]) {
    assert.equal(existsSync(path.resolve(rel)), true, `${rel} must remain intact`);
  }

  const dir = mkdtempSync(path.join(os.tmpdir(), "lmcp-hide-rooms-backend-"));
  const dbPath = path.join(dir, "ui-cache.sqlite");
  let seedDb = openUiDb(dbPath);
  const seededRoom = seedDb.rooms.createRoom({ title: "Preserved Legacy Room", cwd: dir });
  seedDb.close();
  seedDb = null;

  const secret = "preview-hide-rooms-secret";
  const config = createRuntimeConfig({
    cwd: dir,
    env: {
      HOME: dir,
      USERPROFILE: dir,
      LOCALMCP_RUNTIME_DIR: dir,
      LOCAL_CONTROL_ROOTS: dir,
      SECRET_KEY: secret,
      ALLOW_AGENTS: "1",
      LOCALMCP_INSTANCE_ID: `hide-rooms-${randomUUID()}`,
    },
  });
  config.state.publicMcpUrl = "https://localmcp.example/mcp";
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const agentHub = {
    homeDir: dir,
    probeEngines: () => [],
    store: {
      listRegistered: () => [],
      listTasks: () => [],
      getTask: () => null,
      onTaskUpdate: () => () => {},
    },
    listAgents: async () => ({ ok: true, registered: [], discoveredSessions: [] }),
    dispatchTask: async () => ({ ok: true, taskId: "t1" }),
    notifyOrInbox: async () => ({ ok: true }),
    setRoomService(rs) { this.roomService = rs; },
  };
  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub,
    homeDir: dir,
    dbPath,
    botDataDir: path.join(dir, "bots-data"),
    enableRoomScheduleTimer: false,
  });
  const server = http.createServer((req, res) => {
    void router.handle(req, res, new URL(req.url, "http://127.0.0.1")).catch(() => res.writeHead(500).end());
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { "x-secret-key": secret, "content-type": "application/json" };

    // Existing room row in SQLite must never be deleted
    assert.equal(router.roomService.getRoomDetail(seededRoom.id)?.room?.title, "Preserved Legacy Room");

    // Room HTTP endpoints must be disconnected (404)
    assert.equal((await fetch(`${base}/api/ui/rooms`, { headers })).status, 404);
    assert.equal((await fetch(`${base}/api/ui/rooms`, { method: "POST", headers, body: JSON.stringify({ title: "New" }) })).status, 404);
    assert.equal((await fetch(`${base}/api/ui/rooms/${encodeURIComponent(seededRoom.id)}`, { headers })).status, 404);
    assert.equal((await fetch(`${base}/api/ui/rooms/${encodeURIComponent(seededRoom.id)}/messages`, { method: "POST", headers, body: JSON.stringify({ content: "hi" }) })).status, 404);
    assert.equal((await fetch(`${base}/api/ui/rooms/${encodeURIComponent(seededRoom.id)}/webhooks/trig1`, { method: "POST", body: "{}" })).status, 401);

    // Non-room routes mounted alongside rooms router remain functional
    assert.equal((await fetch(`${base}/api/ui/bot-templates`, { headers })).status, 200);
    assert.equal((await fetch(`${base}/api/ui/questions`, { headers })).status, 200);
    assert.equal((await fetch(`${base}/api/ui/policy`, { headers })).status, 200);

    // Bootstrap returns empty rooms array
    const bootRes = await fetch(`${base}/api/ui/bootstrap`, { headers });
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.deepEqual(boot.rooms, []);
    assert.ok(Array.isArray(boot.botTemplates));

    // MCP instructions must not advertise Collab Rooms
    const instructions = buildServerInstructions({ config, roomService: router.roomService });
    assert.doesNotMatch(instructions, /协同群|Collab Rooms|コラボルーム|room_post/);
    assert.match(instructions, /ask_user/);

    // MCP tools block room_post / room_id dispatch / non-handoff room_read
    const tools = createAgentTools({ config, auth, agentHub, ensureRoomService: async () => router.roomService });
    const listTool = tools.find((t) => t.name === "agent_list");
    const dispatchTool = tools.find((t) => t.name === "agent_dispatch");
    const notifyTool = tools.find((t) => t.name === "agent_notify");

    const listed = await listTool.handler({}, { authContext: { kind: "secret-key" } });
    assert.equal(listed.structuredContent.rooms, undefined);
    await assert.rejects(listTool.handler({ room_id: seededRoom.id }, { authContext: { kind: "secret-key" } }), /disabled/i);
    await assert.rejects(dispatchTool.handler({ room_id: seededRoom.id, prompt: "hi" }, { authContext: { kind: "secret-key" } }), /disabled/i);
    await assert.rejects(notifyTool.handler({ action: "room_post", room_id: seededRoom.id, message: "hi" }, { authContext: { kind: "secret-key" } }), /disabled/i);
    await assert.rejects(notifyTool.handler({ action: "room_read", room_id: seededRoom.id }, { authContext: { kind: "secret-key" } }), /disabled/i);

    const askRes = await notifyTool.handler({ action: "ask_user", title: "Confirm?" }, { authContext: { kind: "secret-key" } });
    assert.equal(askRes.structuredContent.ok, true);

    // External bot email wake trigger still works end-to-end
    const authDb = new DatabaseSync(":memory:");
    const privateStore = { db: authDb, verify() {}, seal: (v) => `s:${v}`, unseal: (v) => v.slice(2) };
    const authority = createExternalBotAuthority(privateStore);
    const mailed = [];
    const adapter = createPrivateExternalBotAdapter({
      authority,
      config,
      getOwnerId: () => "owner-1",
      getDeviceId: () => "dev-1",
      getBotStore: async () => ({
        get: () => null,
        create: (x) => ({ ...x, runtimeKind: "external" }),
      }),
      isCurrentMember: () => true,
      projectMessage: async () => {},
      sendMail: async (payload) => { mailed.push(payload); return { ok: true }; },
    });
    try {
      assert.equal(adapter.capabilities().transports.find((t) => t.type === "email")?.available, true);
      const enrolled = await adapter.createReferenceEnrollment({
        requestId: "mail-req-1",
        name: "MailBot",
        transports: [{ type: "email", address: "bot-wake@example.com" }],
      });
      const reg = JSON.parse(enrolled.guide.split("\n").find((l) => l.startsWith("{")));
      await adapter.enroll(reg);
      adapter.setMember({ roomId: seededRoom.id, botId: enrolled.bot.botId, memberId: "m1", alias: "mailbot", enabled: true });
      const wakeRes = await adapter.wakeInbox({
        botId: enrolled.bot.botId,
        roomId: seededRoom.id,
        memberId: "m1",
        deliveryId: "deliv-mail-1",
        content: "wake via email",
      });
      assert.equal(wakeRes.ok, true);
      assert.equal(wakeRes.transport, "email");
      assert.equal(mailed.length, 1);
      assert.equal(mailed[0].to, "bot-wake@example.com");
      assert.equal(mailed[0].text, "deliv-mail-1");
    } finally {
      adapter.close();
      authDb.close();
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    router.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

async function startWorkbench(t, { enableRooms = false, width = 1440, height = 900 } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lmcp-hide-rooms-ui-"));
  const port = await reservePort();
  const key = `test-${randomUUID()}`;
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    LOCALMCP_RUNTIME_DIR: dir,
    LOCAL_CONTROL_ROOTS: dir,
    LOCALMCP_UI_DB_PATH: path.join(dir, "ui-cache.sqlite"),
    HOST: "127.0.0.1",
    PORT: String(port),
    SECRET_KEY: key,
    CONNECTION_MODE: "tunnel",
    ALLOW_AGENTS: "1",
    LOCALMCP_WORKBENCH_ROOMS_ENABLED: enableRooms ? "1" : "0",
    LOCALMCP_INSTANCE_ID: `ui-hide-rooms-${randomUUID()}`,
  };
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [path.resolve("src/server.js")], {
    cwd: dir,
    env,
    stdio: "ignore",
    windowsHide: true,
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => {
        child.once("close", resolve);
        setTimeout(resolve, 3000).unref?.();
      });
      child.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  });
  const origin = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${origin}/health`)).ok) { ready = true; break; }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(ready, "isolated server started");
  const login = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";", 1)[0].split("=");

  for (const channel of ["msedge", "chrome", undefined]) {
    try {
      browser = await chromium.launch({ ...(channel ? { channel } : {}), headless: true });
      break;
    } catch {}
  }
  if (!browser) return skipOrFailPlaywright(t, "Chromium unavailable");

  const context = await browser.newContext({ locale: "zh-CN", viewport: { width, height } });
  await context.addInitScript(() => localStorage.setItem("lmcp_ui_lang", "zh"));
  await context.addCookies([{ name: cookie[0], value: cookie.slice(1).join("="), url: origin }]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(msg.text()); });

  return { page, origin, errors };
}

test("UI hides all room entries across desktop & mobile, keeps Bot pinned at top of agents & 1-on-1 chat working", { timeout: 120000 }, async (t) => {
  const workbench = await startWorkbench(t);
  if (!workbench) return;
  const { page, origin, errors } = workbench;

  let botSent = null;
  let botRuntime = {};
  await page.route("**/api/ui/bots**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === "/api/ui/bots/external/capabilities") return route.fulfill({ json: { ok: true, enabled: false } });
    if (url.pathname === "/api/ui/bots/permission-options") return route.fulfill({ json: { ok: true, available: true, live: true, mode: "on-request", options: [{ id: "on-request", label: "On Request" }] } });
    if (url.pathname === "/api/ui/bots" && req.method() === "GET") {
      return route.fulfill({ json: { ok: true, bots: [{ botId: "pinned-bot-1", name: "置顶助手 Bot", defaultEngine: "codex", enabled: true, runtime: botRuntime }] } });
    }
    if (url.pathname === "/api/ui/bots/pinned-bot-1" && req.method() === "GET") {
      return route.fulfill({ json: { ok: true, bot: { botId: "pinned-bot-1", name: "置顶助手 Bot", defaultEngine: "codex", enabled: true, permissions: { engineModes: { codex: "on-request" } } }, runtime: botRuntime, soul: "You are helpful", memory: "" } });
    }
    if (url.pathname === "/api/ui/bots/pinned-bot-1/session" && req.method() === "POST") {
      botSent = req.postDataJSON();
      botRuntime = { engine: "codex", sessionId: "s-bot-1" };
      return route.fulfill({ json: { ok: true, status: "running", runtime: botRuntime } });
    }
    if (url.pathname.startsWith("/api/ui/bots/pinned-bot-1/deliveries/")) {
      return route.fulfill({ json: { ok: true, status: "completed" } });
    }
    if (url.pathname === "/api/ui/bots/pinned-bot-1/session" && req.method() === "GET") {
      return route.fulfill({ json: { ok: true, session: { timeline: [{ kind: "assistant", text: "Bot 1-on-1 reply ok" }] } } });
    }
    return route.continue();
  });

  await page.route("**/api/ui/bootstrap?*", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.engines = [
      { engine: "codex", installed: true, available: true },
      { engine: "claude", installed: true, available: true },
    ];
    await route.fulfill({ res, json: body });
  });

  await page.goto(`${origin}/remote/chat`, { waitUntil: "networkidle" });

  // Verify Chats view has no group scope bar / room section / quick-new-room
  assert.equal(await page.locator("#room-scope-strip").count(), 0);
  assert.equal(await page.locator('[data-room-section="1"]').count(), 0);
  assert.equal(await page.locator('[data-action="room-return-from-drilldown"]').count(), 0);
  const chatsText = await page.locator("body").innerText();
  for (const forbidden of ["协同群", "新建群", "返回群聊", "新建协同群"]) {
    assert.equal(chatsText.includes(forbidden), false, `Chats UI must not contain "${forbidden}"`);
  }

  // Switch to Contacts tab on Desktop (1440x900)
  await page.locator('[data-action="mobile-switch-tab"][data-mobile-tab="contacts"]').first().click();
  await page.locator('[data-contact-key="bot:pinned-bot-1"]').waitFor({ state: "visible" });

  const contactsAudit = await page.evaluate(() => {
    const panel = document.querySelector('[data-tab-panel="contacts"]');
    const rows = Array.from(panel.querySelectorAll(".mobile-contact-row")).map((el) => el.dataset.contactKey || "");
    const text = panel.innerText || "";
    const hasCreateRoom = document.querySelectorAll('[data-action="room-open-create-modal"]').length;
    const hasAddToRoom = document.querySelectorAll('[data-action="contact-add-to-room"]').length;
    const hasRoomSelect = document.querySelectorAll('[data-action="room-select"]').length;
    return { rows, text, hasCreateRoom, hasAddToRoom, hasRoomSelect };
  });
  assert.equal(contactsAudit.hasCreateRoom, 0);
  assert.equal(contactsAudit.hasAddToRoom, 0);
  assert.equal(contactsAudit.hasRoomSelect, 0);
  for (const forbidden of ["协同群", "新建群", "建群", "返回群聊", "拉进群", "进入群聊", "暂无协同群"]) {
    assert.equal(contactsAudit.text.includes(forbidden), false, `Contacts UI must not contain "${forbidden}"`);
  }
  const botIdx = contactsAudit.rows.indexOf("bot:pinned-bot-1");
  const firstEngineIdx = contactsAudit.rows.findIndex((k) => k.startsWith("engine:"));
  assert.ok(botIdx >= 0 && (firstEngineIdx === -1 || firstEngineIdx > botIdx), `Bot must be pinned above engines: ${JSON.stringify(contactsAudit.rows)}`);

  const shotDir = process.env.LMCP_PREVIEW_SHOT_DIR ? path.resolve(process.env.LMCP_PREVIEW_SHOT_DIR) : "";
  if (shotDir) {
    mkdirSync(shotDir, { recursive: true });
    await page.locator('[data-contact-key="bot:pinned-bot-1"]').click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(shotDir, "contacts-desktop-1440x900.png"), fullPage: false });
    await page.locator('[data-action="mobile-switch-tab"][data-mobile-tab="messages"]').first().click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(shotDir, "chats-desktop-1440x900.png"), fullPage: false });
    await page.locator('[data-action="mobile-switch-tab"][data-mobile-tab="contacts"]').first().click();
    await page.locator('[data-contact-key="bot:pinned-bot-1"]').waitFor({ state: "visible" });
  }

  // Test Bot 1-on-1 direct chat works (no modal popup since 56d2b1a)
  await page.locator('[data-contact-key="bot:pinned-bot-1"]').click();
  await page.locator('#detail-pane-region [data-action="chat-bot"][data-bot-id="pinned-bot-1"]').click();
  await page.locator("#composer-input").waitFor({ state: "visible", timeout: 5000 });
  assert.equal(await page.locator("#bot-manager-modal").count(), 0);
  assert.equal(await page.locator("#bot-chat-form").count(), 0);
  await page.locator("#composer-input").fill("Hello pinned Bot");
  const botReq = page.waitForResponse((r) => r.url().endsWith("/api/ui/bots/pinned-bot-1/session") && r.request().method() === "POST");
  await page.locator('#composer-form button[type="submit"]').click();
  await botReq;
  assert.equal(botSent?.content, "Hello pinned Bot");
  // Navigate back to Contacts for mobile screenshot
  await page.locator('[data-action="mobile-switch-tab"][data-mobile-tab="contacts"]').first().click();
  await page.locator('[data-contact-key="bot:pinned-bot-1"]').waitFor({ state: "visible" });

  // Check Mobile viewport (375x812) Contacts
  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForTimeout(200);
  if (shotDir) {
    await page.screenshot({ path: path.join(shotDir, "contacts-mobile-375x812.png"), fullPage: false });
  }
  const mobileText = await page.locator('[data-tab-panel="contacts"]').innerText();
  for (const forbidden of ["协同群", "新建群", "建群", "返回群聊", "拉进群", "进入群聊"]) {
    assert.equal(mobileText.includes(forbidden), false, `Mobile Contacts must not contain "${forbidden}"`);
  }
  assert.equal(errors.length, 0, `Unexpected browser errors: ${errors.join(" | ")}`);
});

test("owner tablet creates a local Antigravity and Codex group and reopens it after reload", { timeout: 120000 }, async (t) => {
  const workbench = await startWorkbench(t, { enableRooms: true, width: 768, height: 1024 });
  if (!workbench) return;
  const { page, origin, errors } = workbench;
  await page.route("**/api/ui/bootstrap?*", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    assert.equal(body.capabilities.workbenchRooms, true);
    body.engines = ["antigravity", "codex"].map((engine) => ({ engine, installed: true, available: true }));
    await route.fulfill({ response: res, json: body });
  });
  const createUrl = origin + "/api/ui/rooms";
  const unauthorized = await fetch(createUrl, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "unauthorized" }),
  });
  assert.equal(unauthorized.status, 401);
  let posts = 0;
  page.on("request", (req) => { if (req.method() === "POST" && req.url() === createUrl) posts++; });
  await page.goto(origin + "/remote/chat");
  await page.locator('#room-scope-strip').waitFor({ state: "attached" });
  const drawer = page.locator('[data-action="toggle-tablet-drawer"]:visible').first();
  if (!await page.locator('[data-action="room-set-scope"][data-scope="groups"]').isVisible() && await drawer.isVisible()) await drawer.click();
  await page.locator('[data-action="room-set-scope"][data-scope="groups"]').click({timeout: 6000});
  await page.locator('[data-action="room-open-create-modal"]:visible').first().click();
  const form = page.locator("#room-create-form");
  for (const engine of ["antigravity", "codex"]) {
    await form.locator('input[name="memberKey"][data-engine="' + engine + '"]').check();
  }
  for (const [width, height] of [[375, 812], [768, 1024], [1024, 768], [1180, 820], [1440, 900], [2560, 1080], [812, 375]]) {
    await page.setViewportSize({ width, height });
    const fits = await form.evaluate((el) => {
      const rect = el.closest(".room-modal-card").getBoundingClientRect();
      return rect.left >= -1 && rect.right <= innerWidth + 1 && rect.top >= -1 && rect.bottom <= innerHeight + 1
        && document.documentElement.scrollWidth <= innerWidth + 1;
    });
    assert.ok(fits, `group picker fits ${width} × ${height}`);
  }
  await page.setViewportSize({ width: 768, height: 1024 });
  const [created] = await Promise.all([
    page.waitForResponse((res) => res.url() === createUrl && res.request().method() === "POST"),
    form.locator('button[type="submit"]').click(),
  ]);
  assert.equal(created.status(), 201);
  const { room, members } = await created.json();
  assert.match(room.title, /antigravity/i);
  assert.match(room.title, /codex/i);
  assert.deepEqual(members.filter((m) => m.kind !== "human").map((m) => m.engine).sort(), ["antigravity", "codex"]);
  const header = page.locator('#detail-header-region[data-room-id="' + room.id + '"]');
  await header.waitFor({ state: "visible" });
  await page.reload();
  const row = page.locator('[data-action="room-select"][data-room-id="' + room.id + '"]');
  await row.click();
  await header.waitFor({ state: "visible" });
  assert.equal(posts, 1);
  assert.deepEqual(errors, []);
});

test("local workbench groups remain private to the owner when enabled", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lmcp-owner-rooms-"));
  const config = createRuntimeConfig({ cwd: dir, env: {
    LOCALMCP_RUNTIME_DIR: dir, SECRET_KEY: "private-room-fixture", LOCAL_CONTROL_ROOTS: dir,
    ALLOW_AGENTS: "1",
    LOCALMCP_WORKBENCH_ROOMS_ENABLED: "1",
  } });
  const router = createUiRouter({
    config, auth: createAuthService({ config }), audit: createAuditLogger({ auditDir: config.state.auditDir }),
    homeDir: dir, dbPath: path.join(dir, "ui.sqlite"), agentHub: {}, enableRoomScheduleTimer: false,
  });
  const roomCwd = path.join(dir, "owner-room-workspace");
  mkdirSync(roomCwd, { recursive: true });
  const room = router.roomService.createRoom({ title: "Owner group", cwd: roomCwd }).room;
  const server = http.createServer((req, res) => {
    const permission = req.headers["x-test-peer"];
    const peerContext = permission ? { deviceId: "fixture-peer", permission, localRecord: { contactType: "device" } } : null;
    void router.handle(req, res, new URL(req.url, "http://localhost"), { peerContext })
      .catch(() => res.writeHead(500).end());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    router.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api/ui/rooms`;
  for (const permission of ["readonly", "full"]) {
    const headers = { "x-test-peer": permission, "content-type": "application/json" };
    assert.equal((await fetch(base + "/" + room.id, { headers })).status, 404);
    const create = await fetch(base, { method: "POST", headers, body: '{"title":"unauthorized"}' });
    assert.equal(create.status, permission === "readonly" ? 403 : 404);
  }
  assert.equal(router.roomService.listRooms().length, 1);

  const uploadUrl = `http://127.0.0.1:${server.address().port}/api/ui/attachments/upload`;
  const roomUpload = {
    sessionId: `room:${room.id}`,
    name: "room-note.txt",
    mimeType: "text/plain",
    dataBase64: Buffer.from("owner room attachment").toString("base64"),
  };
  const peerUpload = await fetch(uploadUrl, {
    method: "POST",
    headers: { "x-test-peer": "full", "content-type": "application/json" },
    body: JSON.stringify(roomUpload),
  });
  assert.equal(peerUpload.status, 403);

  const ownerUpload = await fetch(uploadUrl, {
    method: "POST",
    headers: { "x-secret-key": "private-room-fixture", "content-type": "application/json" },
    body: JSON.stringify(roomUpload),
  });
  assert.equal(ownerUpload.status, 200);
  const ownerUploadResult = await ownerUpload.json();
  assert.equal(realpathSync.native(ownerUploadResult.attachment.workspaceDir), realpathSync.native(roomCwd));
  const ownerHeaders = { "x-secret-key": "private-room-fixture" };
  config.state.workbenchRoomsEnabled = false;
  assert.equal((await fetch(base, { headers: ownerHeaders })).status, 404);
  config.state.workbenchRoomsEnabled = true;
  assert.equal((await fetch(base, { headers: ownerHeaders })).status, 200);
});
