import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  RuntimeManager,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
  parseCloudflaredMetricsOrigin,
  probeLoopbackHttpHealth,
  readLastNonEmptyLogLine,
} from "../../desktop/runtime-manager.cjs";
import { createAgentHub } from "../../src/agents/hub.js";
import {
  buildAgentApiEnv,
  createAntigravityAdapter,
  createClaudeAdapter,
  createCodexAdapter,
  createDefaultProviders,
  createDesktopIdeAdapter,
  createDshAdapter,
  createGeminiCliAdapter,
  createMacQuarantineError,
  createOpenCodeAdapter,
  createWorkBuddyAdapter,
  createZCodeAdapter,
  extractMacAppBundlePath,
  findBundledClaudeCandidates,
  findBundledCodexCandidates,
  findBundledDshCandidates,
  findBundledZCodeCandidates,
  inspectMacAppQuarantine,
  mintDshAuthCookie,
  readDshBrowserSessionSecret,
} from "../../src/agents/providers.js";
import { pushViaCua } from "../../src/agents/cua-push.js";
import { createSessionController, scanZCodeSessions } from "../../src/ui/sessions.js";
import { createUiRouter } from "../../src/ui/api.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { installMesh, uninstallMesh, meshInstalled } from "../../src/core/mesh.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { root, execFileAsync, temporary } from "./backend-test-helpers.mjs";

test("DSH L1 native HTTP RPC foreground push authenticates via HMAC cookie, queues prompts, inspects/cancels, and degrades cleanly", async t => {
  const dir = await temporary(t);
  const dshHome = path.join(dir, ".dsh");
  const wsDir = path.join(dir, "workspace");
  await mkdir(dshHome, { recursive: true });
  await mkdir(wsDir, { recursive: true });

  const b64u = (buf) =>
    Buffer.from(buf).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
  const secretBytes = Buffer.alloc(32, 0x4b);
  const secretStr = b64u(secretBytes);
  await writeFile(
    path.join(dshHome, ".credentials.yaml"),
    [
      "version: 1",
      "records:",
      "  client-connection/browser-session:",
      "    kind: grant",
      "    payload:",
      "      version: 1",
      `      secret: ${secretStr}`,
      "refs:",
      "  DEEPSEEK_API_KEY: test-key",
    ].join("\n"),
    "utf8"
  );

  const loadedSecret = readDshBrowserSessionSecret(dshHome);
  assert.ok(Buffer.isBuffer(loadedSecret));
  assert.equal(loadedSecret.equals(secretBytes), true);

  const rpcCalls = [];
  let serverOnline = true;
  let sessionRunning = true;
  let sessionPendingInput = [];
  const createdSessions = [{ sessionId: "session-aaaaaaaa-1111-2222-3333-444444444444", blank: false }];

  const server = createHttpServer(async (req, res) => {
    if (!serverOnline) {
      res.writeHead(503);
      res.end("offline");
      return;
    }
    const host = req.headers.host || "";
    const expectedCookieName = `dsh-auth-${b64u(createHash("sha256").update(host).digest())}`;
    const cookieHeader = String(req.headers.cookie || "");
    const pair = cookieHeader.split(";").map((s) => s.trim()).find((s) => s.startsWith(`${expectedCookieName}=`));
    if (!pair) {
      res.writeHead(401);
      res.end("missing auth cookie");
      return;
    }
    const tokenVal = pair.slice(expectedCookieName.length + 1);
    const [ver, bodyB64, sigB64] = tokenVal.split(".");
    const expectedSig = b64u(createHmac("sha256", secretBytes).update(bodyB64).digest());
    if (ver !== "v1" || sigB64 !== expectedSig) {
      res.writeHead(401);
      res.end("invalid signature");
      return;
    }

    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const envelope = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(envelope.type, "client-request");
    const method = req.url.replace(/^\/api\//, "");
    assert.equal(envelope.method, method);
    const args = envelope.payload?.args || {};
    rpcCalls.push({ method, args });

    const reply = (value) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "server-response", rpcId: envelope.rpcId, result: { ok: true, value } }));
    };

    if (method === "session/list") {
      assert.ok("_request" in args);
      return reply({ items: createdSessions });
    }
    if (method === "workspace/create") {
      const canonicalWs = realpathSync.native?.(wsDir) || wsDir;
      assert.equal(args.request.path, canonicalWs);
      return reply({ workspace: { workspaceId: "ws-001", path: canonicalWs }, created: true });
    }
    if (method === "session/create") {
      assert.equal(args.request.workspaceId, "ws-001");
      const sid = "session-bbbbbbbb-1111-2222-3333-444444444444";
      createdSessions.push({ sessionId: sid, blank: true });
      return reply({ sessionId: sid, agentPreset: "standard" });
    }
    if (method === "session/prompt") {
      assert.equal(args.request.mode, "queue");
      assert.ok(Array.isArray(args.request.content) && args.request.content[0].type === "text");
      return reply({ accepted: true });
    }
    if (method === "session/state") {
      return reply({ cursor: 4, active: true, running: sessionRunning, queue: [], pendingInput: sessionPendingInput });
    }
    if (method === "session/events") {
      return reply({
        records: [
          { type: "assistant/message", message: { role: "assistant", content: [{ type: "text", text: "DSH live done" }] } },
        ],
      });
    }
    if (method === "session/cancel") {
      sessionRunning = false;
      return reply({ accepted: true });
    }
    res.writeHead(404);
    res.end("unknown");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const serverUrl = `http://127.0.0.1:${port}`;

  // Verify mintDshAuthCookie directly
  const sampleCookie = mintDshAuthCookie(`127.0.0.1:${port}`, secretBytes);
  assert.ok(sampleCookie.includes("=v1."));

  const spawnCalls = [];
  const dsh = createDshAdapter({
    findBin: () => "dsh.cmd",
    dshHome,
    homeDir: dir,
    env: { DEEPSEEK_API_KEY: "sk-test-dsh-fixture" },
    serverUrls: [serverUrl],
    cuaClient: { callTool: async () => ({ content: [{ text: "[]" }] }) },
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  await dsh.refreshProbe();
  const onlineProbe = dsh.probe();
  assert.equal(onlineProbe.available, true);
  assert.equal(onlineProbe.running, true);
  assert.equal(onlineProbe.supportsPush, true);
  assert.equal(onlineProbe.foregroundPush, true);
  assert.equal(onlineProbe.queueSupported, true);
  assert.equal(onlineProbe.transport, "dsh_http");
  assert.match(onlineProbe.foregroundHint, /DSH HTTP RPC/);

  const dispatched = await dsh.dispatch({ prompt: "run foreground task", cwd: wsDir });
  assert.equal(dispatched.transport, "dsh_http");
  assert.equal(dispatched.foregroundVisible, true);
  assert.equal(dispatched.remoteStopSupported, true);
  assert.equal(dispatched.sessionId, "session-bbbbbbbb-1111-2222-3333-444444444444");

  // Bare UUID target resolves canonically to session-<uuid> from live session/list
  const pushed = await dsh.pushMessage({
    targetId: "aaaaaaaa-1111-2222-3333-444444444444",
    message: "follow up live",
    cwd: wsDir,
  });
  assert.equal(pushed.delivered, true);
  assert.equal(pushed.queued, true);
  assert.equal(pushed.transport, "dsh_http");
  assert.equal(pushed.foregroundVisible, true);
  assert.equal(pushed.sessionId, "session-aaaaaaaa-1111-2222-3333-444444444444");
  const lastPromptCall = rpcCalls.filter((c) => c.method === "session/prompt").pop();
  assert.equal(lastPromptCall.args.request.sessionId, "session-aaaaaaaa-1111-2222-3333-444444444444");

  sessionPendingInput = ["approval"];
  const inspectedWaiting = await dsh.inspect({ status: "working", transport: "dsh_http", sessionId: dispatched.sessionId });
  assert.equal(inspectedWaiting.status, "input_required");

  sessionPendingInput = [];
  sessionRunning = false;
  const inspectedDone = await dsh.inspect({ status: "working", transport: "dsh_http", sessionId: dispatched.sessionId });
  assert.equal(inspectedDone.status, "completed");
  assert.equal(inspectedDone.result.summary, "DSH live done");

  const cancelled = await dsh.cancel({ transport: "dsh_http", sessionId: dispatched.sessionId });
  assert.equal(cancelled.remoteStopSupported, true);
  assert.equal(cancelled.cancelled, true);

  // Degrade to L2 headless CLI when DSH HTTP server goes offline
  serverOnline = false;
  await dsh.refreshProbe();
  const offlineProbe = dsh.probe();
  assert.equal(offlineProbe.foregroundPush, false);
  assert.equal(offlineProbe.queueSupported, false);
  assert.equal(offlineProbe.transport, "dsh_cli");

  const fallbackPush = await dsh.pushMessage({
    targetId: "aaaaaaaa-1111-2222-3333-444444444444",
    message: "cli fallback",
    cwd: wsDir,
  });
  assert.equal(fallbackPush.transport, "dsh_cli");
  assert.equal(fallbackPush.foregroundVisible, false);
  assert.equal(spawnCalls.length, 1);
  assert.deepEqual(spawnCalls[0].args, ["--profile", "headless", "--session-id", "aaaaaaaa-1111-2222-3333-444444444444", "--json", "cli fallback"]);
});

test("ZCode adapter routes accurately between L2 CLI and L3 CUA and scanZCodeSessions discovers SQLite sessions", async t => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const zDbDir = path.join(homeDir, ".zcode", "cli", "db");
  await mkdir(zDbDir, { recursive: true });

  let zcodeWindowOpen = true;
  const cuaCalls = [];
  const mockCua = {
    async callTool(name, args) {
      cuaCalls.push({ name, args });
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: zcodeWindowOpen
              ? [{ window_id: 301, pid: 5001, app_name: "ZCode", title: "ZCode", bounds: { x: 0, y: 0, width: 1200, height: 800 }, is_on_screen: true, minimized: false, z_index: 5 }]
              : [],
          },
        };
      }
      if (name === "get_window_state") {
        return {
          structuredContent: {
            ui_tree_revision: 3,
            elements: [
              { element_token: "z001:1", role: "TextArea", name: "提出后续修改要求", frame: { x: 400, y: 700, width: 420, height: 60 } },
            ],
          },
        };
      }
      if (name === "clipboard_read") return { structuredContent: { text: "" } };
      return { structuredContent: { ok: true } };
    },
  };

  const spawnCalls = [];
  const zcode = createZCodeAdapter({
    findBin: () => "entry.cjs",
    homeDir,
    env: { ZHIPU_API_KEY: "sk-test-zhipu-fixture" },
    cuaClient: mockCua,
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  await zcode.refreshProbe();
  const winOpenProbe = zcode.probe();
  assert.equal(winOpenProbe.windowDetected, true);
  assert.equal(winOpenProbe.foregroundPush, true);
  assert.equal(winOpenProbe.queueSupported, false);
  assert.equal(winOpenProbe.cliReady, true);
  assert.equal(winOpenProbe.transport, "zcode_cli");
  assert.equal(winOpenProbe.activationMode, "cli_ready");

  // Foreground push uses CUA L3 when foreground=true
  const cuaPush = await zcode.pushMessage({ targetId: "sess_test_1", message: "hello zcode ui", foreground: true, cwd: dir });
  assert.equal(cuaPush.transport, "cua_ui");
  assert.equal(cuaPush.foregroundVisible, true);
  assert.ok(cuaCalls.some((c) => c.name === "type_text" && c.args.text === "hello zcode ui"));

  // Explicit targetId without foreground uses L2 CLI resume cleanly
  const cliPush = await zcode.pushMessage({ targetId: "sess_test_1", message: "resume zcode cli", cwd: dir });
  assert.equal(cliPush.transport, "zcode_cli");
  assert.equal(cliPush.foregroundVisible, false);
  assert.deepEqual(spawnCalls[0].args, ["--output-format", "stream-json", "--resume", "sess_test_1", "--cwd", realpathSync.native?.(dir) || dir, "-p", "resume zcode cli"]);

  zcodeWindowOpen = false;
  await zcode.refreshProbe({ force: true });
  const winClosedProbe = zcode.probe();
  assert.equal(winClosedProbe.windowDetected, false);
  assert.equal(winClosedProbe.foregroundPush, false);
  assert.equal(winClosedProbe.transport, "zcode_cli");

  // Test scanZCodeSessions if node:sqlite is supported on current Node runtime
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {}
  if (DatabaseSync) {
    const dbFile = path.join(zDbDir, "db.sqlite");
    const db = new DatabaseSync(dbFile);
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_deleted INTEGER, last_outcome TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER, data TEXT);
    `);
    const now = Date.now();
    db.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?, NULL, NULL, 'completed')").run(
      "sess_zcode_sqlite_1",
      dir,
      "ZCode SQLite Session",
      now - 5000,
      now
    );
    db.prepare("INSERT INTO message VALUES (?, ?, 1, ?)").run(
      "msg_u1",
      "sess_zcode_sqlite_1",
      JSON.stringify({ role: "user", time: { created: now - 4000 } })
    );
    db.prepare("INSERT INTO part VALUES (?, ?, ?, 0, ?)").run(
      "part_u1",
      "msg_u1",
      "sess_zcode_sqlite_1",
      JSON.stringify({ type: "text", text: "Check ZCode session discovery" })
    );
    db.prepare("INSERT INTO message VALUES (?, ?, 2, ?)").run(
      "msg_a1",
      "sess_zcode_sqlite_1",
      JSON.stringify({ role: "assistant", time: { created: now - 1000 } })
    );
    db.prepare("INSERT INTO part VALUES (?, ?, ?, 0, ?)").run(
      "part_a1",
      "msg_a1",
      "sess_zcode_sqlite_1",
      JSON.stringify({ type: "text", text: "ZCode timeline ready" })
    );
    db.close();

    const scanned = scanZCodeSessions(homeDir, "zcode:sess_zcode_sqlite_1");
    assert.equal(scanned.length, 1);
    assert.equal(scanned[0].id, "zcode:sess_zcode_sqlite_1");
    assert.equal(scanned[0].title, "ZCode SQLite Session");
    assert.equal(scanned[0].preview, "ZCode timeline ready");
    assert.ok(Array.isArray(scanned[0].timeline) && scanned[0].timeline.length === 2);

    const hub = createAgentHub({
      baseDir: path.join(dir, "hub"),
      defaultCwd: dir,
      homeDir,
      providers: new Map([["zcode", zcode]]),
    });
    const listed = await hub.listAgents({ include_sessions: true, limit: 10 });
    const found = listed.discoveredSessions.find((s) => s.engine === "zcode" && s.sessionId === "sess_zcode_sqlite_1");
    assert.ok(found);
    assert.equal(found.supportsPush, true);
    assert.equal(found.transport, "zcode_cli");
  }
});

test("ZCode zcode_inbox live wakeup arms watcher, delivers atomically, marks per-session inboxArmed, and degrades when unarmed/stale", async t => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const inboxRoot = path.join(homeDir, ".zcode", "mesh-inbox");
  const zDbDir = path.join(homeDir, ".zcode", "cli", "db");
  await mkdir(inboxRoot, { recursive: true });
  await mkdir(zDbDir, { recursive: true });

  const watchScript = path.join(root, "src", "agents", "zcode-inbox-watch.mjs");
  const sendScript = path.join(root, "src", "agents", "zcode-inbox-send.mjs");
  const armedSid = "sess_zcode_live_armed";
  const unarmedSid = "sess_zcode_unarmed";

  // 1. Unarmed send CLI exits with code 3
  const unarmedSend = await new Promise((resolve) => {
    execFile(
      process.execPath,
      [sendScript, "--to", `zcode:${armedSid}`, "--from", "test", "--title", "t", "--body", "hi", "--root", inboxRoot],
      { windowsHide: true },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr })
    );
  });
  assert.equal(unarmedSend.code, 3);
  assert.match(unarmedSend.stderr, /NOT_ARMED/);

  // 2. Spawn real zcode-inbox-watch.mjs and wait for armed.json
  const watcher = spawn(
    process.execPath,
    [watchScript, "--session", armedSid, "--root", inboxRoot, "--poll-ms", "80", "--batch-ms", "120"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  let watcherOut = "";
  watcher.stdout.on("data", (d) => { watcherOut += d.toString("utf8"); });
  const watcherDone = new Promise((resolve) => watcher.once("exit", (code) => resolve(code)));
  t.after(() => { try { watcher.kill(); } catch {} });

  const armedFile = path.join(inboxRoot, armedSid, "armed.json");
  for (let i = 0; i < 40; i += 1) {
    try {
      const txt = await readFile(armedFile, "utf8");
      if (JSON.parse(txt).pid === watcher.pid) break;
    } catch {}
    await delay(50);
  }

  const spawnCalls = [];
  const noCua = { async callTool() { return { structuredContent: { windows: [] } }; } };
  const zcode = createZCodeAdapter({
    findBin: () => "entry.cjs",
    homeDir,
    env: { ZHIPU_API_KEY: "sk-test-zhipu-fixture" },
    cuaClient: noCua,
    inboxRoot,
    inboxWaitMs: 3000,
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  // 3. Probe detects armed watcher -> zcode_inbox, foregroundPush=true, queueSupported=true
  const armedProbe = zcode.probe();
  assert.equal(armedProbe.transport, "zcode_inbox");
  assert.equal(armedProbe.foregroundPush, true);
  assert.equal(armedProbe.queueSupported, true);
  assert.equal(armedProbe.running, true);
  assert.deepEqual(armedProbe.armedSessions, [armedSid]);

  // 4. Verify per-session inboxArmed in AgentHub discoveredSessions (if node:sqlite available)
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {}
  if (DatabaseSync) {
    const db = new DatabaseSync(path.join(zDbDir, "db.sqlite"));
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_deleted INTEGER, last_outcome TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER, data TEXT);
    `);
    const now = Date.now();
    db.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?, NULL, NULL, 'completed')").run(armedSid, dir, "Armed Live Session", now - 2000, now);
    db.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?, NULL, NULL, 'completed')").run(unarmedSid, dir, "Unarmed Session", now - 4000, now - 1000);
    db.close();

    const hub = createAgentHub({
      baseDir: path.join(dir, "hub"),
      defaultCwd: dir,
      homeDir,
      providers: new Map([["zcode", zcode]]),
    });
    const listed = await hub.listAgents({ include_sessions: true, limit: 10 });
    const armedEntry = listed.discoveredSessions.find((s) => s.sessionId === armedSid);
    const unarmedEntry = listed.discoveredSessions.find((s) => s.sessionId === unarmedSid);
    assert.ok(armedEntry && unarmedEntry);
    assert.equal(armedEntry.inboxArmed, true);
    assert.equal(armedEntry.transport, "zcode_inbox");
    assert.equal(armedEntry.foregroundPush, true);
    assert.equal(armedEntry.queueSupported, true);
    assert.equal(unarmedEntry.inboxArmed, false);
    assert.equal(unarmedEntry.queueSupported, false);
    assert.equal(unarmedEntry.transport, "zcode_cli");
  }

  // 5. Push to armed session delivers via zcode_inbox and wakes watcher (exit 0)
  const pushed = await zcode.pushMessage({
    targetId: armedSid,
    message: "wake up zcode live",
    title: "Unit Wakeup",
    fromAgent: "antigravity:test",
    cwd: dir,
  });
  assert.equal(pushed.delivered, true);
  assert.equal(pushed.queued, true);
  assert.equal(pushed.transport, "zcode_inbox");
  assert.equal(pushed.foregroundVisible, true);
  assert.equal(pushed.sessionId, armedSid);
  assert.equal(await watcherDone, 0);
  assert.match(watcherOut, /ZCODE_INBOX_DELIVERY/);
  assert.match(watcherOut, /wake up zcode live/);

  // 6. After watcher exits (and with stale heartbeat), probe & push degrade cleanly to L2 zcode_cli
  await mkdir(path.join(inboxRoot, unarmedSid), { recursive: true });
  await writeFile(
    path.join(inboxRoot, unarmedSid, "armed.json"),
    JSON.stringify({ v: 1, session: unarmedSid, pid: process.pid, heartbeatAt: Date.now() - 60_000 }),
    "utf8"
  );
  const staleProbe = zcode.probe();
  assert.equal(staleProbe.transport, "zcode_cli");
  assert.equal(staleProbe.foregroundPush, false);
  assert.equal(staleProbe.queueSupported, false);

  const fallbackPush = await zcode.pushMessage({
    targetId: unarmedSid,
    message: "fallback cli resume",
    cwd: dir,
  });
  assert.equal(fallbackPush.transport, "zcode_cli");
  assert.equal(fallbackPush.foregroundVisible, false);
  assert.equal(spawnCalls.length, 1);

  // 7. installMesh bundles zcode-inbox-watch.mjs & zcode-inbox-send.mjs and documents ZCode arming
  const skillRoot = path.join(dir, "skills");
  installMesh(skillRoot, [], homeDir, "zh");
  const meshDir = path.join(skillRoot, "localmcp-mesh");
  const skillMd = await readFile(path.join(meshDir, "SKILL.md"), "utf8");
  assert.match(skillMd, /zcode_inbox/);
  assert.match(skillMd, /zcode-inbox-watch\.mjs/);
  assert.ok((await readFile(path.join(meshDir, "zcode-inbox-watch.mjs"), "utf8")).includes("ZCODE_INBOX_DELIVERY"));
  assert.ok((await readFile(path.join(meshDir, "zcode-inbox-send.mjs"), "utf8")).includes("NOT_ARMED"));
});

test("Option C: mesh.mjs skips dead desktop port, auto-starts headless CLI, falls back to direct zcode_inbox, and zcode_cli fast-fails on auth/429", async t => {
  const dir = await temporary(t);
  const fakeHome = path.join(dir, "home");
  const skillRoot = path.join(dir, "skills");
  await mkdir(path.join(fakeHome, ".local-mcp"), { recursive: true });
  await mkdir(path.join(fakeHome, "AppData", "Roaming", "local-mcp", ".mcp-artifacts"), { recursive: true });

  // Write a stale quick-session.env pointing to a guaranteed-dead ephemeral port
  const deadProbe = createHttpServer();
  await new Promise((resolve) => deadProbe.listen(0, "127.0.0.1", resolve));
  const deadPort = deadProbe.address().port;
  await new Promise((resolve) => deadProbe.close(resolve));
  await writeFile(
    path.join(fakeHome, "AppData", "Roaming", "local-mcp", ".mcp-artifacts", "quick-session.env"),
    `PORT=${deadPort}\nCONNECTION_MODE=local\nMCP_PATH=/mcp\n`,
    "utf8"
  );

  installMesh(skillRoot, [], fakeHome, "zh");
  const meshScript = path.join(skillRoot, "localmcp-mesh", "mesh.mjs");
  const watchScript = path.join(skillRoot, "localmcp-mesh", "zcode-inbox-watch.mjs");

  // 1. Auto-start headless CLI when dead quick-session.env is skipped
  const mcpServer = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { structuredContent: { ok: true, engines: [{ engine: "zcode", transport: "zcode_inbox" }], discoveredSessions: [] } },
      })
    );
  });
  await new Promise((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mcpServer.closeAllConnections?.();
    return new Promise((resolve) => mcpServer.close(resolve));
  });
  const mcpPort = mcpServer.address().port;

  const fakeCliJs = path.join(dir, "fake-localmcp-cli.mjs");
  await writeFile(
    fakeCliJs,
    [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import os from 'node:os';",
      "const args = process.argv.slice(2);",
      "if (!args.includes('--daemon') || !args.includes('--tunnel')) process.exit(2);",
      `const pidFile = path.join(os.homedir(), '.local-mcp', 'cli.pid.json');`,
      "fs.mkdirSync(path.dirname(pidFile), { recursive: true });",
      `const url = 'http://127.0.0.1:${mcpPort}/mcp';`,
      `fs.writeFileSync(pidFile, JSON.stringify({ pid: ${process.pid}, port: ${mcpPort}, key: '', url, provider: 'local' }), 'utf8');`,
      "console.log(url);",
    ].join("\n"),
    "utf8"
  );

  const autoStartEnv = {
    ...process.env,
    USERPROFILE: fakeHome,
    HOME: fakeHome,
    APPDATA: path.join(fakeHome, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(fakeHome, "AppData", "Local"),
    LOCALMCP_CLI_BIN: fakeCliJs,
  };
  delete autoStartEnv.LOCALMCP_URL;
  delete autoStartEnv.LOCALMCP_NO_AUTOSTART;

  const listRes = await execFileAsync(process.execPath, [meshScript, "list", "--engine", "zcode"], {
    env: autoStartEnv,
    timeout: 15_000,
    windowsHide: true,
  });
  const listJson = JSON.parse(listRes.stdout);
  assert.equal(listJson.ok, true);
  assert.equal(listJson.engines[0].engine, "zcode");

  // 2. Extreme fallback: no server + no CLI -> direct zcode-inbox-send.mjs delivery
  const inboxRoot = path.join(fakeHome, ".zcode", "mesh-inbox");
  const sid = "sess_direct_fallback";
  const watcher = spawn(
    process.execPath,
    [watchScript, "--session", sid, "--root", inboxRoot, "--poll-ms", "60", "--batch-ms", "80"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  const watcherDone = new Promise((resolve) => watcher.once("exit", (code) => resolve(code)));
  t.after(() => { try { watcher.kill(); } catch {} });

  const armedFile = path.join(inboxRoot, sid, "armed.json");
  for (let i = 0; i < 40; i += 1) {
    try {
      if (JSON.parse(await readFile(armedFile, "utf8")).pid === watcher.pid) break;
    } catch {}
    await delay(50);
  }

  const directEnv = {
    ...autoStartEnv,
    LOCALMCP_NO_AUTOSTART: "1",
    ZCODE_INBOX_ROOT: inboxRoot,
  };
  // Point cli.pid.json to dead port so all MCP servers are unreachable
  await writeFile(
    path.join(fakeHome, ".local-mcp", "cli.pid.json"),
    JSON.stringify({ pid: 999999, port: 59992, key: "", url: "http://127.0.0.1:59992/mcp", provider: "local" }),
    "utf8"
  );
  const directSend = await execFileAsync(
    process.execPath,
    [meshScript, "send", `zcode:${sid}`, "hello direct fallback", "--from", "test"],
    { env: directEnv, timeout: 15_000, windowsHide: true }
  );
  const directJson = JSON.parse(directSend.stdout);
  assert.equal(directJson.ok, true);
  assert.equal(directJson.transport, "zcode_inbox");
  assert.equal(directJson.directFallback, true);
  assert.equal(await watcherDone, 0);

  // 3. zcode_cli fast-fail on missing model / auth error and repeated 429 retries
  const unauthShim = path.join(dir, "zcode-unauth.cjs");
  await writeFile(
    unauthShim,
    [
      "console.error('Error: Select a model before sending a message');",
      "setTimeout(() => {}, 30000);",
    ].join("\n"),
    "utf8"
  );
  const zcodeUnauth = createZCodeAdapter({
    findBin: () => unauthShim,
    homeDir: fakeHome,
    env: { ZHIPU_API_KEY: "sk-test-zhipu-fixture" },
    inboxRoot: "",
  });
  const hubUnauth = createAgentHub({ baseDir: path.join(dir, "hub1"), defaultCwd: dir, providers: new Map([["zcode", zcodeUnauth]]) });
  const r1 = await hubUnauth.dispatchTask({ engine: "zcode", prompt: "hi", wait_seconds: 5 });
  assert.equal(r1.task.status, "failed");
  assert.match(r1.task.statusMessage, /zcode login bigmodel/i);

  const rateLimitShim = path.join(dir, "zcode-429.cjs");
  await writeFile(
    rateLimitShim,
    [
      "console.log(JSON.stringify({ type: 'error', message: 'HTTP 429 Too Many Requests retry 1' }));",
      "console.log(JSON.stringify({ type: 'error', message: 'HTTP 429 Too Many Requests retry 2' }));",
      "console.log(JSON.stringify({ type: 'error', message: 'HTTP 429 Too Many Requests retry 3' }));",
      "setTimeout(() => {}, 30000);",
    ].join("\n"),
    "utf8"
  );
  const zcode429 = createZCodeAdapter({
    findBin: () => rateLimitShim,
    homeDir: fakeHome,
    env: { ZHIPU_API_KEY: "sk-test-zhipu-fixture" },
    inboxRoot: "",
  });
  const hub429 = createAgentHub({ baseDir: path.join(dir, "hub2"), defaultCwd: dir, providers: new Map([["zcode", zcode429]]) });
  const r2 = await hub429.dispatchTask({ engine: "zcode", prompt: "hi", wait_seconds: 5 });
  assert.equal(r2.task.status, "failed");
  assert.match(r2.task.statusMessage, /429/);
  assert.match(r2.task.statusMessage, /zcode login bigmodel/i);
  await delay(250);
});

test("Claude Code live inbox wakeup (claude_inbox), per-session inboxArmed, mesh direct fallback, and stream-json fast-fail", async t => {
  const { buildMeshSkillFiles } = await import("../../src/core/mesh.js");
  const dir = await realpath(await temporary(t));
  const fakeHome = path.join(dir, "home");
  const skillDir = path.join(dir, "skill");
  const inboxRoot = path.join(fakeHome, ".local-mcp", "mesh-inbox", "claude");
  await mkdir(skillDir, { recursive: true });
  await mkdir(inboxRoot, { recursive: true });

  const skillFiles = buildMeshSkillFiles("zh", { skillDir });
  assert.ok(skillFiles["mesh-inbox-watch.mjs"]);
  assert.ok(skillFiles["mesh-inbox-send.mjs"]);
  assert.match(skillFiles["SKILL.md"], /claude_inbox/);
  for (const [name, content] of Object.entries(skillFiles)) {
    const outPath = path.join(skillDir, name);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, content, "utf8");
  }

  const watchScript = path.join(skillDir, "mesh-inbox-watch.mjs");
  const meshScript = path.join(skillDir, "mesh.mjs");
  const noCuaClient = { listWindows: async () => [], sendToWindow: async () => { throw new Error("no cua"); } };

  // Create a fake Claude session jsonl under fakeHome/.claude/projects/demo/
  const sidArmed = "11111111-2222-3333-4444-555555555555";
  const sidIdle = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const projDir = path.join(fakeHome, ".claude", "projects", "demo-proj");
  await mkdir(projDir, { recursive: true });
  await writeFile(
    path.join(projDir, `${sidArmed}.jsonl`),
    `${JSON.stringify({ type: "user", cwd: dir, timestamp: new Date().toISOString(), message: { content: "armed session" } })}\n`,
    "utf8"
  );
  await writeFile(
    path.join(projDir, `${sidIdle}.jsonl`),
    `${JSON.stringify({ type: "user", cwd: dir, timestamp: new Date().toISOString(), message: { content: "idle session" } })}\n`,
    "utf8"
  );

  // 1. Arm real mesh-inbox-watch.mjs --engine claude
  const watcher = spawn(
    process.execPath,
    [watchScript, "--engine", "claude", "--session", sidArmed, "--root", inboxRoot, "--cwd", dir, "--poll-ms", "60", "--batch-ms", "80"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  let watcherOut = "";
  watcher.stdout.on("data", (d) => { watcherOut += d.toString("utf8"); });
  const watcherDone = new Promise((resolve) => watcher.once("exit", (code) => resolve(code)));
  t.after(() => { try { watcher.kill(); } catch {} });

  const armedFile = path.join(inboxRoot, sidArmed, "armed.json");
  for (let i = 0; i < 40; i += 1) {
    try {
      if (JSON.parse(await readFile(armedFile, "utf8")).pid === watcher.pid) break;
    } catch {}
    await delay(50);
  }

  const claudeLive = createClaudeAdapter({
    findBin: () => "/fake/claude",
    cuaClient: noCuaClient,
    inboxRoot,
    inboxWaitMs: 5000,
  });
  const probe = claudeLive.probe();
  assert.equal(probe.available, true);
  assert.equal(probe.running, true);
  assert.equal(probe.foregroundPush, true);
  assert.equal(probe.queueSupported, true);
  assert.equal(probe.transport, "claude_inbox");
  assert.deepEqual(probe.armedSessions, [sidArmed]);

  // Verify per-session inboxArmed in AgentHub.listAgents
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub-live"),
    defaultCwd: dir,
    homeDir: fakeHome,
    providers: new Map([["claude", claudeLive]]),
  });
  const listed = await hub.listAgents({ engine: "claude" });
  const armedSession = listed.discoveredSessions.find((s) => s.sessionId === sidArmed);
  const idleSession = listed.discoveredSessions.find((s) => s.sessionId === sidIdle);
  assert.ok(armedSession);
  assert.equal(armedSession.inboxArmed, true);
  assert.equal(armedSession.transport, "claude_inbox");
  assert.equal(armedSession.foregroundPush, true);
  assert.equal(armedSession.queueSupported, true);
  assert.ok(idleSession);
  assert.equal(idleSession.inboxArmed, false);
  assert.equal(idleSession.transport, "claude_cli");
  assert.equal(idleSession.foregroundPush, false);

  // Deliver live message through claude_inbox
  const pushed = await claudeLive.pushMessage({
    targetId: sidArmed,
    message: "wake up claude live",
    title: "Test Ping",
    fromAgent: "tester",
  });
  assert.equal(pushed.delivered, true);
  assert.equal(pushed.transport, "claude_inbox");
  assert.equal(pushed.foregroundVisible, true);
  assert.equal(pushed.queueSupported, true);
  assert.equal(await watcherDone, 0);
  assert.match(watcherOut, /MESH_INBOX_DELIVERY/);
  assert.match(watcherOut, /wake up claude live/);

  // 2. Extreme mesh.mjs direct fallback for claude:<sid>
  const watcher2 = spawn(
    process.execPath,
    [watchScript, "--engine", "claude", "--session", sidArmed, "--root", inboxRoot, "--poll-ms", "60", "--batch-ms", "80"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  const watcher2Done = new Promise((resolve) => watcher2.once("exit", (code) => resolve(code)));
  t.after(() => { try { watcher2.kill(); } catch {} });
  for (let i = 0; i < 40; i += 1) {
    try {
      if (JSON.parse(await readFile(armedFile, "utf8")).pid === watcher2.pid) break;
    } catch {}
    await delay(50);
  }
  const directEnv = {
    ...process.env,
    USERPROFILE: fakeHome,
    HOME: fakeHome,
    APPDATA: path.join(fakeHome, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(fakeHome, "AppData", "Local"),
    LOCALMCP_NO_AUTOSTART: "1",
    LOCALMCP_MESH_INBOX_ROOT: path.join(fakeHome, ".local-mcp", "mesh-inbox"),
  };
  delete directEnv.LOCALMCP_URL;
  const directSend = await execFileAsync(
    process.execPath,
    [meshScript, "send", `claude:${sidArmed}`, "hello claude direct", "--from", "test"],
    { env: directEnv, timeout: 15_000, windowsHide: true }
  );
  const directJson = JSON.parse(directSend.stdout);
  assert.equal(directJson.ok, true);
  assert.equal(directJson.transport, "claude_inbox");
  assert.equal(directJson.directFallback, true);
  assert.equal(await watcher2Done, 0);

  // 3. Helper to create cross-platform mock claude CLI binary
  const makeMockBin = async (name, jsBody) => {
    const jsPath = path.join(dir, `${name}.mjs`);
    await writeFile(jsPath, jsBody, "utf8");
    if (process.platform === "win32") {
      const cmdPath = path.join(dir, `${name}.cmd`);
      await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
      return cmdPath;
    }
    const shPath = path.join(dir, `${name}.sh`);
    await writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, "utf8");
    await chmod(shPath, 0o755);
    return shPath;
  };

  // 3a. Harmless connectors warning on stderr must NOT abort a valid stream-json run
  const okBin = await makeMockBin(
    "claude-ok",
    [
      "console.error('Warning: claude.ai connectors are disabled because ANTHROPIC_API_KEY takes precedence.');",
      "console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-ok-1' }));",
      "console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'claude ok' }] } }));",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'claude ok' }));",
    ].join("\n")
  );
  const claudeOk = createClaudeAdapter({
    findBin: () => okBin,
    cuaClient: noCuaClient,
    homeDir: fakeHome,
    env: { ANTHROPIC_API_KEY: "sk-test-claude-fixture" },
  });
  const hubOk = createAgentHub({ baseDir: path.join(dir, "hub-ok"), defaultCwd: process.cwd(), providers: new Map([["claude", claudeOk]]) });
  const okRes = await hubOk.dispatchTask({ engine: "claude", prompt: "hi", wait_seconds: 5 });
  assert.equal(okRes.task.status, "completed");
  assert.equal(okRes.task.result?.summary, "claude ok");

  // 3b. Real auth error triggers fast-fail
  const unauthBin = await makeMockBin(
    "claude-unauth",
    [
      "console.error('Not logged in · Please run claude login');",
      "setTimeout(() => {}, 1500);",
    ].join("\n")
  );
  const claudeUnauth = createClaudeAdapter({
    findBin: () => unauthBin,
    cuaClient: noCuaClient,
    homeDir: fakeHome,
    env: { ANTHROPIC_API_KEY: "sk-test-claude-fixture" },
  });
  const hubUnauth = createAgentHub({ baseDir: path.join(dir, "hub-unauth"), defaultCwd: process.cwd(), providers: new Map([["claude", claudeUnauth]]) });
  const unauthRes = await hubUnauth.dispatchTask({ engine: "claude", prompt: "hi", wait_seconds: 5 });
  assert.equal(unauthRes.task.status, "failed");
  assert.match(unauthRes.task.statusMessage, /claude login/i);

  // 3c. Repeated 429 triggers fast-fail
  const rlBin = await makeMockBin(
    "claude-429",
    [
      "console.log(JSON.stringify({ type: 'error', error: { message: '429 rate_limit_error 1' } }));",
      "console.log(JSON.stringify({ type: 'error', error: { message: '429 rate_limit_error 2' } }));",
      "console.log(JSON.stringify({ type: 'error', error: { message: '429 rate_limit_error 3' } }));",
      "setTimeout(() => {}, 1500);",
    ].join("\n")
  );
  const claude429 = createClaudeAdapter({
    findBin: () => rlBin,
    cuaClient: noCuaClient,
    homeDir: fakeHome,
    env: { ANTHROPIC_API_KEY: "sk-test-claude-fixture" },
  });
  const hub429 = createAgentHub({ baseDir: path.join(dir, "hub-429"), defaultCwd: process.cwd(), providers: new Map([["claude", claude429]]) });
  const rlRes = await hub429.dispatchTask({ engine: "claude", prompt: "hi", wait_seconds: 5 });
  assert.equal(rlRes.task.status, "failed");
  assert.match(rlRes.task.statusMessage, /429/);

  await delay(450);
});

test("MCP availability hints (issue + nextStep) cover all issue categories for zcode and claude using isolated fixtures", async t => {
  const { buildMeshSkillFiles } = await import("../../src/core/mesh.js");
  const { resolveExecutableWithOrigin } = await import("../../src/agents/availability.js");
  const dir = await realpath(await temporary(t));
  const emptyPathDir = path.join(dir, "empty-path");
  const onPathDir = path.join(dir, "on-path");
  const offPathDir = path.join(dir, "off-path");
  await mkdir(emptyPathDir, { recursive: true });
  await mkdir(onPathDir, { recursive: true });
  await mkdir(offPathDir, { recursive: true });

  const noCuaClient = { listWindows: async () => [], sendToWindow: async () => { throw new Error("no cua"); } };
  const baseEnv = {
    PATH: emptyPathDir,
    LOCALAPPDATA: path.join(dir, "empty-localappdata"),
    APPDATA: path.join(dir, "empty-appdata"),
    ProgramFiles: path.join(dir, "empty-progfiles"),
    LOCALMCP_MACOS_APPS_DIR: path.join(dir, "empty-applications"),
    LOCALMCP_DISABLE_EVERYTHING_PROBE: "1",
  };

  // 1. ZCode: not_installed
  const zHomeEmpty = path.join(dir, "zhome-empty");
  await mkdir(zHomeEmpty, { recursive: true });
  const zNotInstalled = createZCodeAdapter({
    findBin: () => "",
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zHomeEmpty,
    inboxRoot: "",
  }).probe();
  assert.equal(zNotInstalled.installed, false);
  assert.equal(zNotInstalled.issue, "not_installed");
  assert.match(zNotInstalled.nextStep, /zcode\.bigmodel\.cn/i);

  // 2. ZCode: not_logged_in (entry.cjs exists, no provider_config.json)
  const zHomeUnauth = path.join(dir, "zhome-unauth");
  const zEntry = path.join(zHomeUnauth, ".zcode", "cli-shim", "entry.cjs");
  await mkdir(path.dirname(zEntry), { recursive: true });
  await writeFile(zEntry, "// fake entry\n", "utf8");
  const zNotLoggedIn = createZCodeAdapter({
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zHomeUnauth,
    inboxRoot: "",
  }).probe();
  assert.equal(zNotLoggedIn.installed, true);
  assert.equal(zNotLoggedIn.executable, zEntry);
  assert.equal(zNotLoggedIn.issue, "not_logged_in");
  assert.match(zNotLoggedIn.nextStep, /login bigmodel/i);
  assert.ok(zNotLoggedIn.nextStep.includes(zEntry));

  // 3. ZCode: not_configured (credentials present, missing defaultModelSelection)
  const zHomeNoModel = path.join(dir, "zhome-nomodel");
  const zEntry2 = path.join(zHomeNoModel, ".zcode", "cli-shim", "entry.cjs");
  const zCfgPath2 = path.join(zHomeNoModel, ".zcode", "cli", "provider_config.json");
  await mkdir(path.dirname(zEntry2), { recursive: true });
  await mkdir(path.dirname(zCfgPath2), { recursive: true });
  await writeFile(zEntry2, "// fake entry\n", "utf8");
  await writeFile(zCfgPath2, JSON.stringify({ providers: { bigmodel: { apiKey: "test-key" } } }), "utf8");
  const zNotConfigured = createZCodeAdapter({
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zHomeNoModel,
    inboxRoot: "",
  }).probe();
  assert.equal(zNotConfigured.issue, "not_configured");
  assert.match(zNotConfigured.nextStep, /defaultModelSelection/i);

  // 4. ZCode: not_on_path (logged in + configured, entry.cjs exists, zcode not on PATH)
  const zHomeReadyOffPath = path.join(dir, "zhome-offpath");
  const zEntry3 = path.join(zHomeReadyOffPath, ".zcode", "cli-shim", "entry.cjs");
  const zCfgPath3 = path.join(zHomeReadyOffPath, ".zcode", "cli", "provider_config.json");
  await mkdir(path.dirname(zEntry3), { recursive: true });
  await mkdir(path.dirname(zCfgPath3), { recursive: true });
  await writeFile(zEntry3, "// fake entry\n", "utf8");
  await writeFile(
    zCfgPath3,
    JSON.stringify({
      defaultModelSelection: { provider: "bigmodel", model: "glm-4.5" },
      providers: { bigmodel: { apiKey: "test-key" } },
    }),
    "utf8"
  );
  const zNotOnPath = createZCodeAdapter({
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zHomeReadyOffPath,
    inboxRoot: "",
  }).probe();
  assert.equal(zNotOnPath.issue, "not_on_path");
  assert.match(zNotOnPath.nextStep, /zcode\.cmd/i);
  assert.ok(zNotOnPath.nextStep.includes(zEntry3));

  // 5. ZCode: bare dataDir without binary -> not_installed; desktop app without CLI/window -> needs_desktop_open
  const zHomeNotRunning = path.join(dir, "zhome-notrunning");
  await mkdir(path.join(zHomeNotRunning, ".zcode"), { recursive: true });
  const zBareDataDir = createZCodeAdapter({
    findBin: () => "",
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zHomeNotRunning,
    inboxRoot: "",
  }).probe();
  assert.equal(zBareDataDir.installed, false);
  assert.equal(zBareDataDir.available, false);
  assert.equal(zBareDataDir.issue, "not_installed");
  assert.equal(zBareDataDir.activationMode, "not_installed");

  if (process.platform === "win32" || process.platform === "darwin") {
    const zDesktopBin =
      process.platform === "win32"
        ? path.join(baseEnv.LOCALAPPDATA, "Programs", "ZCode", "ZCode.exe")
        : "/Applications/ZCode.app";
    if (process.platform === "win32") {
      await mkdir(path.dirname(zDesktopBin), { recursive: true });
      await writeFile(zDesktopBin, "MZ", "utf8");
      const zNotRunning = createZCodeAdapter({
        cuaClient: noCuaClient,
        env: baseEnv,
        homeDir: zHomeNotRunning,
        inboxRoot: "",
      }).probe();
      assert.equal(zNotRunning.installed, true);
      assert.equal(zNotRunning.desktopInstalled, true);
      assert.equal(zNotRunning.cliInstalled, false);
      assert.equal(zNotRunning.available, false);
      assert.equal(zNotRunning.issue, "not_running");
      assert.equal(zNotRunning.activationMode, "needs_desktop_open");
      assert.match(zNotRunning.nextStep, /手动打开/);
    }
  }

  // 6. Claude: not_installed
  const cHomeEmpty = path.join(dir, "chome-empty");
  await mkdir(cHomeEmpty, { recursive: true });
  const cNotInstalled = createClaudeAdapter({
    findBin: () => "",
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: cHomeEmpty,
  }).probe();
  assert.equal(cNotInstalled.installed, false);
  assert.equal(cNotInstalled.issue, "not_installed");
  assert.match(cNotInstalled.nextStep, /@anthropic-ai\/claude-code/i);

  // 7. Claude: not_logged_in
  const binExt = process.platform === "win32" ? ".cmd" : "";
  const claudeOnPathBin = path.join(onPathDir, `claude${binExt}`);
  await writeFile(claudeOnPathBin, "echo ok\n", "utf8");
  const cNotLoggedIn = createClaudeAdapter({
    cuaClient: noCuaClient,
    env: { ...baseEnv, PATH: onPathDir },
    homeDir: cHomeEmpty,
    authStatusFn: () => ({ loggedIn: false }),
  }).probe();
  assert.equal(cNotLoggedIn.installed, true);
  assert.equal(cNotLoggedIn.issue, "not_logged_in");
  assert.match(cNotLoggedIn.nextStep, /claude login/i);

  // 8. Claude: not_on_path (discovered via NPM_CONFIG_PREFIX, logged in via env key)
  const claudeOffPathBin = path.join(offPathDir, `claude${binExt}`);
  await writeFile(claudeOffPathBin, "echo ok\n", "utf8");
  const cNotOnPath = createClaudeAdapter({
    cuaClient: noCuaClient,
    env: { ...baseEnv, NPM_CONFIG_PREFIX: offPathDir, ANTHROPIC_API_KEY: "sk-test-fixture" },
    homeDir: cHomeEmpty,
  }).probe();
  assert.equal(cNotOnPath.executable, claudeOffPathBin);
  assert.equal(cNotOnPath.issue, "not_on_path");
  assert.ok(cNotOnPath.nextStep.includes(offPathDir));

  // 9. Claude: ready (on PATH + logged in -> issue === null)
  const cReady = createClaudeAdapter({
    cuaClient: noCuaClient,
    env: { ...baseEnv, PATH: onPathDir, ANTHROPIC_API_KEY: "sk-test-fixture" },
    homeDir: cHomeEmpty,
  }).probe();
  assert.equal(cReady.issue, null);
  assert.equal(cReady.nextStep, "");

  // 10. resolveExecutableWithOrigin optional everything-search fallback (mocked)
  if (process.platform === "win32") {
    const evBin = path.join(dir, "ev-tool.exe");
    const evScript = path.join(dir, "fake-search.py");
    await writeFile(evBin, "MZ", "utf8");
    await writeFile(evScript, "# fake", "utf8");
    const evRes = resolveExecutableWithOrigin(["ev-tool"], [], {
      env: { PATH: emptyPathDir, LOCALMCP_EVERYTHING_SEARCH_SCRIPT: evScript },
      home: cHomeEmpty,
      allowEverything: true,
      execSyncFn: () => `${evBin}\n`,
    });
    assert.equal(evRes.path, evBin);
    assert.equal(evRes.onPath, false);
    assert.equal(evRes.source, "everything");
  }

  // 11. MCP tool response surfaces structured issue + nextStep on unavailable engine dispatch
  const stateDir = path.join(dir, "state");
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: path.join(stateDir, "tasks"),
    defaultCwd: dir,
    homeDir: cHomeEmpty,
    providers: new Map([
      [
        "claude",
        createClaudeAdapter({
          findBin: () => "",
          cuaClient: noCuaClient,
          env: baseEnv,
          homeDir: cHomeEmpty,
        }),
      ],
    ]),
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: path.join(stateDir, "audit") }),
    agentHub: hub,
  });
  const dispatchErr = await registry.callTool(
    { params: { name: "agent_dispatch", arguments: { engine: "claude", prompt: "hello" } } },
    { kind: "secret-key" }
  );
  assert.equal(dispatchErr.isError, true);
  assert.equal(dispatchErr.structuredContent?.issue, "not_installed");
  assert.match(dispatchErr.structuredContent?.nextStep || "", /@anthropic-ai\/claude-code/i);

  // 12. mesh.mjs returns non-zero exit + structured JSON { issue: "not_running", nextStep } when LocalMCP unreachable
  const skillDir = path.join(dir, "skill");
  await mkdir(skillDir, { recursive: true });
  const files = buildMeshSkillFiles("zh", { skillDir });
  for (const [name, content] of Object.entries(files)) {
    const outPath = path.join(skillDir, name);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, content, "utf8");
  }
  const meshEnv = {
    ...process.env,
    USERPROFILE: cHomeEmpty,
    HOME: cHomeEmpty,
    APPDATA: path.join(cHomeEmpty, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(cHomeEmpty, "AppData", "Local"),
    LOCALMCP_NO_AUTOSTART: "1",
  };
  delete meshEnv.LOCALMCP_URL;
  let meshErrObj = null;
  try {
    await execFileAsync(process.execPath, [path.join(skillDir, "mesh.mjs"), "list"], {
      env: meshEnv,
      timeout: 10_000,
      windowsHide: true,
    });
  } catch (err) {
    assert.notEqual(err.code, 0);
    meshErrObj = JSON.parse(String(err.stderr || "").trim());
  }
  assert.ok(meshErrObj);
  assert.equal(meshErrObj.ok, false);
  assert.equal(meshErrObj.issue, "not_running");
  assert.match(meshErrObj.nextStep, /localmcp|@local-mcp\/cli/i);
});

test("macOS safe probe: candidate paths avoid Contents/MacOS and probe() executes zero third-party binaries", async t => {
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  await mkdir(home, { recursive: true });

  // 1. Darwin bundled candidate lists never expose GUI Contents/MacOS entries.
  const darwinCodex = findBundledCodexCandidates({ platform: "darwin", home, env: {} });
  assert.ok(darwinCodex.includes("/Applications/Codex.app/Contents/Resources/codex"));
  assert.ok(!darwinCodex.some((p) => /Contents\/MacOS/i.test(p)));
  for (const list of [
    findBundledClaudeCandidates({ platform: "darwin", home, env: {} }),
    findBundledZCodeCandidates({ platform: "darwin", home, env: {} }),
    findBundledDshCandidates({ platform: "darwin", home, env: {} }),
  ]) {
    assert.ok(!list.some((p) => /Contents\/MacOS/i.test(p)));
  }

  // 2. Codex probe() never executes detectQueueSupport/probeQueue; only lazy-probes on pushMessage().
  let probeQueueCalls = 0;
  let spawnedCodex = 0;
  const codex = createCodexAdapter({
    findBin: () => "/Applications/Codex.app/Contents/Resources/codex",
    homeDir: home,
    env: { OPENAI_API_KEY: "sk-test-codex-fixture" },
    probeQueue: () => {
      probeQueueCalls += 1;
      return false;
    },
    spawnCli: () => {
      spawnedCodex += 1;
      return { pid: process.pid };
    },
    checkQuarantine: () => ({ quarantined: false }),
  });

  const initialProbe = codex.probe();
  assert.equal(probeQueueCalls, 0);
  assert.equal(initialProbe.available, true);
  assert.equal(initialProbe.queueSupported, true);
  assert.equal(initialProbe.foregroundPush, true);
  assert.equal(initialProbe.transport, "codex_queue");

  const pushed = await codex.pushMessage({ targetId: "019c0000-1111-2222-3333-444455556666", message: "ping" });
  assert.equal(probeQueueCalls, 1);
  assert.equal(spawnedCodex, 1);
  assert.equal(pushed.transport, "codex_exec_resume");

  const cachedProbe = codex.probe();
  assert.equal(probeQueueCalls, 1);
  assert.equal(cachedProbe.queueSupported, false);
  assert.equal(cachedProbe.transport, "codex_exec_resume");

  // 3. Claude probe() skips live `claude auth status` execution even without findBinOverride.
  const claudeProbeDir = path.join(dir, "claude-probe-bin");
  await mkdir(claudeProbeDir, { recursive: true });
  const markerFile = path.join(dir, "claude-executed.marker");
  const fakeClaudeScript = path.join(claudeProbeDir, "claude.js");
  await writeFile(
    fakeClaudeScript,
    `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran"); console.log(JSON.stringify({ loggedIn: true }));\n`,
    "utf8"
  );
  if (process.platform === "win32") {
    await writeFile(
      path.join(claudeProbeDir, "claude.cmd"),
      `@echo off\r\n"${process.execPath}" "${fakeClaudeScript}" %*\r\n`,
      "utf8"
    );
  } else {
    const shBin = path.join(claudeProbeDir, "claude");
    await writeFile(shBin, `#!/bin/sh\n"${process.execPath}" "${fakeClaudeScript}" "$@"\n`, "utf8");
    await chmod(shBin, 0o755);
  }
  const claude = createClaudeAdapter({
    env: { PATH: claudeProbeDir },
    homeDir: home,
  });
  const claudeProbe = claude.probe();
  assert.equal(claudeProbe.installed, true);
  await assert.rejects(() => stat(markerFile));
});

test("macOS quarantine helper and multi-engine dispatch/pushMessage gracefully degrade to CUA or surface structured remediation", async t => {
  const dir = await temporary(t);

  // 1. Generic helpers: extractMacAppBundlePath, inspectMacAppQuarantine, createMacQuarantineError
  assert.equal(extractMacAppBundlePath("/Applications/Codex.app/Contents/Resources/codex"), "/Applications/Codex.app");
  assert.equal(
    extractMacAppBundlePath("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"),
    "/Applications/DeepSeek Harness.app"
  );
  assert.equal(extractMacAppBundlePath("/opt/homebrew/bin/codex"), "");

  let xattrCalls = [];
  assert.deepEqual(
    inspectMacAppQuarantine("/Applications/Codex.app/Contents/Resources/codex", {
      platform: "win32",
      execFileSyncFn: () => {
        xattrCalls.push("called");
        return "0181;test";
      },
    }),
    { quarantined: false, appBundlePath: "", matchedPath: "", attrValue: "" }
  );
  assert.deepEqual(
    inspectMacAppQuarantine("/opt/homebrew/bin/codex", {
      platform: "darwin",
      execFileSyncFn: () => {
        xattrCalls.push("called");
        return "0181;test";
      },
    }),
    { quarantined: false, appBundlePath: "", matchedPath: "", attrValue: "" }
  );
  assert.equal(xattrCalls.length, 0);

  const rootQuarantined = inspectMacAppQuarantine("/Applications/Codex.app/Contents/Resources/codex", {
    platform: "darwin",
    execFileSyncFn: (cmd, args) => {
      xattrCalls.push({ cmd, args });
      if (args[2] === "/Applications/Codex.app") return "0181;65f00000;Chrome;uuid\n";
      throw new Error("No such xattr");
    },
  });
  assert.equal(rootQuarantined.quarantined, true);
  assert.equal(rootQuarantined.appBundlePath, "/Applications/Codex.app");
  assert.equal(rootQuarantined.matchedPath, "/Applications/Codex.app");
  assert.equal(xattrCalls[0].cmd, "/usr/bin/xattr");
  assert.deepEqual(xattrCalls[0].args, ["-p", "com.apple.quarantine", "/Applications/Codex.app"]);

  const binQuarantined = inspectMacAppQuarantine("/Applications/Codex.app/Contents/Resources/codex", {
    platform: "darwin",
    execFileSyncFn: (_cmd, args) => {
      if (args[2] === "/Applications/Codex.app/Contents/Resources/codex") return "0181;65f00000;Safari;uuid\n";
      throw new Error("No such xattr");
    },
  });
  assert.equal(binQuarantined.quarantined, true);
  assert.equal(binQuarantined.matchedPath, "/Applications/Codex.app/Contents/Resources/codex");

  const cleanBundle = inspectMacAppQuarantine("/Applications/Codex.app/Contents/Resources/codex", {
    platform: "darwin",
    execFileSyncFn: () => {
      throw new Error("No such xattr: com.apple.quarantine");
    },
  });
  assert.equal(cleanBundle.quarantined, false);

  const codexErr = createMacQuarantineError({
    engine: "codex",
    bin: "/Applications/Codex.app/Contents/Resources/codex",
  });
  assert.equal(codexErr.engine, "codex");
  assert.equal(codexErr.issue, "quarantined");
  assert.match(codexErr.nextStep, /xattr -r -d com\.apple\.quarantine \/Applications\/Codex\.app/);
  assert.match(codexErr.nextStep, /npm i -g @openai\/codex/);

  // 2. Codex pushMessage() with open Codex desktop window gracefully falls back to CUA without executing bin.
  let codexBinExecutions = 0;
  let cuaTyped = "";
  const openCodexCua = {
    async callTool(name, args) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 301, pid: 5001, app_name: "Codex", title: "Codex", bounds: { x: 0, y: 0, width: 1100, height: 760 }, is_on_screen: true, minimized: false, z_index: 5 },
            ],
          },
        };
      }
      if (name === "get_window_state") {
        return {
          structuredContent: {
            ui_tree_revision: 3,
            elements: [
              { element_token: "c1:1", role: "TextArea", name: "Ask Codex anything", frame: { x: 100, y: 650, width: 600, height: 60 } },
            ],
          },
        };
      }
      if (name === "type_text") cuaTyped = args.text;
      return { structuredContent: { ok: true } };
    },
  };
  const codexOpenWin = createCodexAdapter({
    findBin: () => "/Applications/Codex.app/Contents/Resources/codex",
    probeQueue: () => {
      codexBinExecutions += 1;
      return true;
    },
    execCli: async () => {
      codexBinExecutions += 1;
      return { stdout: "", stderr: "" };
    },
    spawnCli: () => {
      codexBinExecutions += 1;
      return { pid: process.pid };
    },
    cuaClient: openCodexCua,
    checkQuarantine: (bin) => ({
      quarantined: true,
      appBundlePath: extractMacAppBundlePath(bin),
    }),
  });
  const cuaFallbackRes = await codexOpenWin.pushMessage({
    targetId: "019c0000-1111-2222-3333-444455556666",
    message: "continue via cua",
  });
  assert.equal(cuaFallbackRes.transport, "cua_ui");
  assert.equal(cuaFallbackRes.foregroundVisible, true);
  assert.equal(cuaTyped, "continue via cua");
  assert.equal(codexBinExecutions, 0);

  // 3. Codex dispatch() and closed-window pushMessage() block execution and surface structured remediation via MCP tools.
  const closedCua = {
    async callTool(name) {
      if (name === "list_windows") return { structuredContent: { windows: [] } };
      return { structuredContent: { ok: true } };
    },
  };
  const quarantineChecker = (bin) => ({
    quarantined: true,
    appBundlePath: extractMacAppBundlePath(bin),
  });
  const codexClosed = createCodexAdapter({
    findBin: () => "/Applications/Codex.app/Contents/Resources/codex",
    homeDir: dir,
    env: { OPENAI_API_KEY: "sk-test-codex-fixture" },
    probeQueue: () => {
      codexBinExecutions += 1;
      return true;
    },
    execCli: async () => {
      codexBinExecutions += 1;
      return { stdout: "", stderr: "" };
    },
    spawnCli: () => {
      codexBinExecutions += 1;
      return { pid: process.pid };
    },
    cuaClient: closedCua,
    checkQuarantine: quarantineChecker,
  });

  await assert.rejects(
    () => codexClosed.pushMessage({ targetId: "019c0000-1111-2222-3333-444455556666", message: "blocked" }),
    (err) =>
      err.issue === "quarantined" &&
      err.engine === "codex" &&
      /xattr -r -d com\.apple\.quarantine \/Applications\/Codex\.app/.test(err.nextStep) &&
      /npm i -g @openai\/codex/.test(err.nextStep)
  );
  await assert.rejects(
    () => codexClosed.dispatch({ prompt: "run headless", cwd: dir }),
    (err) =>
      err.issue === "quarantined" &&
      err.engine === "codex" &&
      /xattr -r -d com\.apple\.quarantine \/Applications\/Codex\.app/.test(err.nextStep)
  );
  assert.equal(codexBinExecutions, 0);

  // 4. Multi-engine coverage: DSH (with space in .app path + CUA fallback), Claude, OpenCode
  let otherExecCount = 0;
  const dshOpenWin = createDshAdapter({
    findBin: () => "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    probeServer: async () => null,
    spawnCli: () => {
      otherExecCount += 1;
      return { pid: process.pid };
    },
    cuaClient: {
      async callTool(name) {
        if (name === "list_windows") {
          return {
            structuredContent: {
              windows: [
                { window_id: 302, pid: 5002, app_name: "DeepSeek Harness", title: "DeepSeek Harness", bounds: { x: 0, y: 0, width: 1100, height: 760 }, is_on_screen: true, minimized: false, z_index: 5 },
              ],
            },
          };
        }
        if (name === "get_window_state") {
          return {
            structuredContent: {
              ui_tree_revision: 1,
              elements: [{ element_token: "d1:1", role: "TextArea", name: "Prompt", frame: { x: 100, y: 650, width: 500, height: 60 } }],
            },
          };
        }
        return { structuredContent: { ok: true } };
      },
    },
    checkQuarantine: quarantineChecker,
  });
  const dshCua = await dshOpenWin.pushMessage({ targetId: "sess-dsh-1", message: "hello dsh" });
  assert.equal(dshCua.transport, "cua_ui");

  const dshClosed = createDshAdapter({
    findBin: () => "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    probeServer: async () => null,
    spawnCli: () => {
      otherExecCount += 1;
      return { pid: process.pid };
    },
    cuaClient: closedCua,
    checkQuarantine: quarantineChecker,
  });
  const claudeClosed = createClaudeAdapter({
    findBin: () => "/Applications/Claude.app/Contents/Resources/claude",
    spawnCli: () => {
      otherExecCount += 1;
      return { pid: process.pid };
    },
    cuaClient: closedCua,
    homeDir: dir,
    env: { ANTHROPIC_API_KEY: "sk-test" },
    checkQuarantine: quarantineChecker,
  });
  const opencodeClosed = createOpenCodeAdapter({
    findBin: () => "/Applications/OpenCode.app/Contents/Resources/bin/opencode",
    probeServer: async () => "",
    spawnCli: () => {
      otherExecCount += 1;
      return { pid: process.pid };
    },
    cuaClient: closedCua,
    checkQuarantine: quarantineChecker,
  });

  await assert.rejects(
    () => dshClosed.dispatch({ prompt: "hi", cwd: dir }),
    (err) =>
      err.issue === "quarantined" &&
      err.engine === "dsh" &&
      err.nextStep.includes('xattr -r -d com.apple.quarantine "/Applications/DeepSeek Harness.app"')
  );
  await assert.rejects(
    () => claudeClosed.dispatch({ prompt: "hi", cwd: dir }),
    (err) =>
      err.issue === "quarantined" &&
      err.engine === "claude" &&
      /xattr -r -d com\.apple\.quarantine \/Applications\/Claude\.app/.test(err.nextStep) &&
      /npm i -g @anthropic-ai\/claude-code/.test(err.nextStep)
  );
  await assert.rejects(
    () => opencodeClosed.pushMessage({ targetId: "ses_1", message: "hi", cwd: dir }),
    (err) =>
      err.issue === "quarantined" &&
      err.engine === "opencode" &&
      /xattr -r -d com\.apple\.quarantine \/Applications\/OpenCode\.app/.test(err.nextStep) &&
      /npm i -g opencode-ai/.test(err.nextStep)
  );
  assert.equal(otherExecCount, 0);

  // 5. MCP tool response and hub.dispatchTask(target: "codex:sid") preserve structured quarantine error.
  const stateDir = path.join(dir, "state");
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: path.join(stateDir, "tasks"),
    defaultCwd: dir,
    homeDir: dir,
    providers: new Map([["codex", codexClosed]]),
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: path.join(stateDir, "audit") }),
    agentHub: hub,
  });

  const dispatchToolErr = await registry.callTool(
    { params: { name: "agent_dispatch", arguments: { engine: "codex", prompt: "hello" } } },
    { kind: "secret-key" }
  );
  assert.equal(dispatchToolErr.isError, true);
  assert.equal(dispatchToolErr.structuredContent?.issue, "quarantined");
  assert.equal(dispatchToolErr.structuredContent?.engine, "codex");
  assert.match(dispatchToolErr.structuredContent?.nextStep || "", /xattr -r -d com\.apple\.quarantine \/Applications\/Codex\.app/);

  const sessionPushErr = await registry.callTool(
    { params: { name: "agent_dispatch", arguments: { target: "codex:019c0000-1111-2222-3333-444455556666", prompt: "follow-up" } } },
    { kind: "secret-key" }
  );
  assert.equal(sessionPushErr.isError, true);
  assert.equal(sessionPushErr.structuredContent?.issue, "quarantined");
  assert.equal(sessionPushErr.structuredContent?.engine, "codex");
  assert.match(sessionPushErr.structuredContent?.nextStep || "", /npm i -g @openai\/codex/);
});

test("Codex custom provider credentials make the CLI ready without executing auth commands", async t => {
  const { inspectCodexAuth } = await import("../../src/agents/availability.js");
  const home = await temporary(t);
  const codexHome = path.join(home, "custom-codex-home");
  await mkdir(codexHome, { recursive: true });
  await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: null }));
  const binDir = path.join(home, "bin");
  await mkdir(binDir);
  const bin = path.join(binDir, process.platform === "win32" ? "codex.cmd" : "codex");
  await writeFile(bin, "must never be executed");
  const env = { PATH: binDir, CODEX_HOME: codexHome, LOCALMCP_DISABLE_EVERYTHING_PROBE: "1" };
  const spawnCalls = [];
  const configPath = path.join(codexHome, "config.toml");
  const providerConfig = (fields) => `model_provider = "custom"\n[model_providers.custom]\n${fields}\n`;
  const cases = [
    ["inline bearer token", providerConfig('experimental_bearer_token = "fixture#token" # comment'), {}, true],
    ["provider env key", providerConfig('env_key = "CUSTOM_CODEX_KEY"'), { CUSTOM_CODEX_KEY: "fixture-key" }, true],
    ["missing provider env key", providerConfig('env_key = "CUSTOM_CODEX_KEY"'), {}, false],
    ["blank provider env key", providerConfig('env_key = "CUSTOM_CODEX_KEY"'), { CUSTOM_CODEX_KEY: "  " }, false],
    ["empty bearer token", providerConfig('experimental_bearer_token = "  "'), {}, false],
    ["URL is not a credential", providerConfig('base_url = "https://example.invalid/v1"'), {}, false],
    ["inactive provider token", 'model_provider = "other"\n[model_providers.custom]\nexperimental_bearer_token = "fixture"', {}, false],
    ["no selected provider", '[model_providers.custom]\nexperimental_bearer_token = "fixture"', {}, false],
    ["commented token", providerConfig('# experimental_bearer_token = "fixture"'), {}, false],
    ["nested table token", providerConfig('[model_providers.custom.http_headers]\nexperimental_bearer_token = "fixture"'), {}, false],
    ["quoted provider and literal string", "model_provider = 'custom.provider'\n[model_providers.'custom.provider']\nexperimental_bearer_token = 'fixture'", {}, true],
    ["selected profile", 'profile = "work"\n[profiles.work]\nmodel_provider = "custom"\n[model_providers.custom]\nexperimental_bearer_token = "fixture"', {}, true],
    ["profile overrides provider", 'profile = "work"\nmodel_provider = "custom"\n[profiles.work]\nmodel_provider = "other"\n[model_providers.custom]\nexperimental_bearer_token = "fixture"', {}, false],
    ["multiline text is not config", 'description = """\nmodel_provider = "custom"\n[model_providers.custom]\nexperimental_bearer_token = "fixture"\n"""', {}, false],
    ["auth.json API key", "", {}, true, { OPENAI_API_KEY: "fixture" }],
    ["auth.json OAuth token", "", {}, true, { tokens: { access_token: "fixture" } }],
    ["environment API key", "", { OPENAI_API_KEY: "fixture" }, true],
  ];
  for (const [label, config, extraEnv, expected, auth] of cases) {
    await writeFile(configPath, config);
    await writeFile(path.join(codexHome, "auth.json"), JSON.stringify(auth || { auth_mode: "apikey", OPENAI_API_KEY: null }));
    const probeEnv = { ...env, ...extraEnv };
    assert.equal(inspectCodexAuth({ home, env: probeEnv }).loggedIn, expected, label);
    const adapter = createCodexAdapter({
      findBin: () => bin,
      homeDir: home,
      env: probeEnv,
      probeQueue: () => { throw new Error("auth precheck must not execute the CLI"); },
      spawnCli: (opts) => { spawnCalls.push(opts); return { pid: process.pid }; },
    });
    const probe = adapter.probe();
    assert.equal(probe.available, expected, label);
    assert.equal(probe.cliReady, expected, label);
    assert.equal(probe.issue, expected ? null : "not_logged_in", label);
    if (label === "inline bearer token") {
      const hub = createAgentHub({
        baseDir: path.join(home, "hub"),
        defaultCwd: home,
        homeDir: home,
        providers: new Map([["codex", adapter]]),
      });
      try {
        const created = await hub.dispatchTask({ engine: "codex", prompt: "fixture", cwd: home });
        assert.equal(created.transport, "codex_exec");
        assert.equal(spawnCalls.length, 1);
        assert.ok(spawnCalls[0].args.includes("fixture"));
      } finally {
        await hub.close();
      }
    }
  }
});

test("PR #10 review: Codex TOML boundary cases (BOM, brackets, escapes, triple quotes, dotted/inline tables, [[array]]) and real dispatchTask env forwarding", async t => {
  const { inspectCodexAuth } = await import("../../src/agents/availability.js");
  const home = await temporary(t);
  const codexHome = path.join(home, "codex-edge-home");
  await mkdir(codexHome, { recursive: true });
  const configPath = path.join(codexHome, "config.toml");
  const authPath = path.join(codexHome, "auth.json");

  const boundaryCases = [
    ["UTF-8 BOM in config.toml", "\uFEFFmodel_provider = \"custom\"\n[model_providers.custom]\nexperimental_bearer_token = \"tok\"\n", {}, true],
    ["header trailing comment containing brackets", "model_provider = \"custom\"\n[model_providers.custom] # note [edge]\nexperimental_bearer_token = \"tok\"\n", {}, true],
    ["quoted provider name containing ]", "model_provider = \"my[p]\"\n[model_providers.\"my[p]\"]\nexperimental_bearer_token = \"tok\"\n", {}, true],
    ["literal tab and \\U escape in unrelated keys", "title = \"a\tb\"\nemoji = \"\\U0001F600\"\nmodel_provider = \"custom\"\n[model_providers.custom]\nexperimental_bearer_token = \"tok\"\n", {}, true],
    ["single-line triple quoted strings", "model_provider = \"\"\"custom\"\"\"\n[model_providers.custom]\nexperimental_bearer_token = '''tok'''\n", {}, true],
    ["escaped triple quotes inside multiline string cannot leak fake creds", "desc = \"\"\"\n\\\"\\\"\\\"\nmodel_provider = \"custom\"\n[model_providers.custom]\nexperimental_bearer_token = \"tok\"\n\"\"\"\n", {}, false],
    ["quoted key with # before multiline string cannot leak fake creds", "\"a#b\" = \"\"\"\nmodel_provider = \"custom\"\n[model_providers.custom]\nexperimental_bearer_token = \"tok\"\n\"\"\"\n", {}, false],
    ["dotted key inside [model_providers]", "model_provider = \"custom\"\n[model_providers]\ncustom.experimental_bearer_token = \"tok\"\n", {}, true],
    ["dotted key at root", "model_provider = \"custom\"\nmodel_providers.custom.experimental_bearer_token = \"tok\"\n", {}, true],
    ["quoted key on assignment", "\"model_provider\" = \"custom\"\n[model_providers.custom]\n\"experimental_bearer_token\" = \"tok\"\n", {}, true],
    ["array of tables before provider does not block", "model_provider = \"custom\"\n[[mcp_servers]]\nexperimental_bearer_token = \"wrong\"\n[model_providers.custom]\nenv_key = \"MY_KEY\"\n", { MY_KEY: "ok" }, true],
    ["array of tables with same provider path is ignored", "model_provider = \"custom\"\n[[model_providers.custom]]\nexperimental_bearer_token = \"wrong\"\n", {}, false],
    ["array of tables under provider is ignored", "model_provider = \"custom\"\n[model_providers.custom]\n[[model_providers.custom.endpoints]]\nexperimental_bearer_token = \"wrong\"\n", {}, false],
    ["inline table provider", "model_provider = \"custom\"\n[model_providers]\ncustom = { env_key = \"INLINE_KEY\" }\n", { INLINE_KEY: "ok" }, true],
    ["nested inline table headers isolated", "model_provider = \"custom\"\n[model_providers.custom]\nheaders = { experimental_bearer_token = \"wrong\" }\n", {}, false],
    ["multiline array containing bracket text", "model_provider = \"custom\"\narr = [\n  \"[model_providers.custom]\",\n]\n[model_providers.custom]\nexperimental_bearer_token = \"tok\"\n", {}, true],
    ["trailing unquoted garbage on assignment line rejected", "model_provider = \"custom\"\n[model_providers.custom]\nexperimental_bearer_token = \"tok\" invalid_tail\n", {}, false],
    ["malformed header/line elsewhere tolerated", "broken_line_without_equals\nbroken_unclosed = \"oops\nmodel_provider = \"custom\"\n[broken..header]\nbad_key = \"bad\"\n[model_providers.custom]\nexperimental_bearer_token = \"tok\"\n", {}, true],
    ["quoted profile with dot and hash", "profile = \"a.b#c\"\n[profiles.\"a.b#c\"]\nmodel_provider = \"p#1\"\n[model_providers.\"p#1\"]\nenv_key = \"P1_KEY\"\n", { P1_KEY: "v" }, true],
    ["empty and BOM-only files", "\uFEFF", {}, false],
    ["UTF-8 BOM in auth.json", "", {}, true, "\uFEFF{\"OPENAI_API_KEY\":\"fixture\"}"],
  ];

  for (const [label, config, extraEnv, expected, rawAuth] of boundaryCases) {
    await writeFile(configPath, config, "utf8");
    await writeFile(authPath, rawAuth || JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: null }), "utf8");
    assert.equal(inspectCodexAuth({ home, env: { ...extraEnv, CODEX_HOME: codexHome } }).loggedIn, expected, label);
  }

  // Real spawn path via hub.dispatchTask({ engine: "codex" }) forwards CODEX_HOME and provider env_key while stripping SECRET_KEY
  const workspaceDir = path.join(home, "work[app]");
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(
    configPath,
    'model_provider = "custom"\n[model_providers.custom]\nenv_key = "CUSTOM_CODEX_KEY"\n',
    "utf8"
  );
  await writeFile(authPath, JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: null }), "utf8");
  const envOutPath = path.join(home, "spawned-codex-env.json");
  const fakeCodexJs = path.join(home, "fake-codex-cli.mjs");
  await writeFile(
    fakeCodexJs,
    [
      'import fs from "node:fs";',
      "const args = process.argv.slice(2);",
      'if (args[0] === "queue") { console.log("queue unsupported"); process.exit(1); }',
      `fs.writeFileSync(${JSON.stringify(envOutPath)}, JSON.stringify({`,
      "  customKey: process.env.CUSTOM_CODEX_KEY || null,",
      "  codexHome: process.env.CODEX_HOME || null,",
      "  secretLeak: process.env.SECRET_KEY || null,",
      "  args,",
      "}));",
      'console.log(JSON.stringify({ thread_id: "019c0000-0000-7000-8000-000000000123" }));',
      'console.log(JSON.stringify({ item: { type: "agent_message", text: "ok" } }));',
    ].join("\n"),
    "utf8"
  );

  const realAdapter = createCodexAdapter({
    findBin: () => fakeCodexJs,
    homeDir: home,
    env: {
      PATH: process.env.PATH || "",
      CODEX_HOME: codexHome,
      CUSTOM_CODEX_KEY: "real-spawn-key",
      SECRET_KEY: "must-be-stripped",
      LOCALMCP_DISABLE_EVERYTHING_PROBE: "1",
    },
  });
  const hub = createAgentHub({
    baseDir: path.join(home, "hub-real"),
    defaultCwd: workspaceDir,
    homeDir: home,
    providers: new Map([["codex", realAdapter]]),
  });
  try {
    const dispatched = await hub.dispatchTask({
      engine: "codex",
      prompt: "verify custom env forwarding",
      cwd: workspaceDir,
      wait_seconds: 5,
    });
    assert.equal(dispatched.task.status, "completed");
    assert.equal(dispatched.transport, "codex_exec");
    const spawned = JSON.parse(await readFile(envOutPath, "utf8"));
    assert.equal(spawned.customKey, "real-spawn-key");
    assert.equal(spawned.codexHome, codexHome);
    assert.equal(spawned.secretLeak, null);
    const updatedConfig = await readFile(configPath, "utf8");
    assert.match(updatedConfig, /\[projects\./);
    // Ensure re-parsing config.toml after ensureCodexProjectRegistered appended [projects."...work[app]"] still keeps auth ready
    assert.equal(inspectCodexAuth({ home, env: { CUSTOM_CODEX_KEY: "real-spawn-key", CODEX_HOME: codexHome } }).loggedIn, true);
  } finally {
    await hub.close();
  }
});

test("Auth availability prechecks: ZCode v2/runner-home/cli priority, consistent available=false blocking in hub.dispatchTask, and zero-execution checks for DSH/Codex/WorkBuddy/OpenCode/Gemini", async t => {
  const {
    inspectZCodeCliAuth,
    inspectCodexAuth,
    inspectDshAuth,
    inspectWorkBuddyAuth,
    inspectOpenCodeAuth,
    inspectGeminiAuth,
  } = await import("../../src/agents/availability.js");
  const { getUiCopy } = await import("../../src/ui/copy.js");

  const dir = await realpath(await temporary(t));
  const emptyPathDir = path.join(dir, "empty-path");
  const onPathDir = path.join(dir, "on-path");
  await mkdir(emptyPathDir, { recursive: true });
  await mkdir(onPathDir, { recursive: true });

  const noCuaClient = { listWindows: async () => [], sendToWindow: async () => { throw new Error("no cua"); } };
  const baseEnv = {
    PATH: emptyPathDir,
    LOCALAPPDATA: path.join(dir, "empty-localappdata"),
    APPDATA: path.join(dir, "empty-appdata"),
    ProgramFiles: path.join(dir, "empty-progfiles"),
    LOCALMCP_MACOS_APPS_DIR: path.join(dir, "empty-applications"),
    LOCALMCP_DISABLE_EVERYTHING_PROBE: "1",
  };

  // 1. ZCode v2 credentials.json + provider_config.json (with modelConfigRules enabled, without defaultModelSelection)
  const zV2Home = path.join(dir, "zcode-v2-home");
  const zV2Entry = path.join(zV2Home, ".zcode", "cli-shim", "entry.cjs");
  const zV2Dir = path.join(zV2Home, ".zcode", "v2");
  await mkdir(path.dirname(zV2Entry), { recursive: true });
  await mkdir(zV2Dir, { recursive: true });
  await writeFile(zV2Entry, "// fake zcode entry\n", "utf8");
  await writeFile(
    path.join(zV2Dir, "provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerOrder: ["opencode-go-chat"],
        providerConfigRules: {
          providerRules: [
            {
              providerId: "opencode-go-chat",
              enabled: true,
              config: { access: { type: "api-key", apiKey: "sk-test-v2-fixture" } },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [
            { modelId: "glm-5.3", providerId: "opencode-go-chat", config: { enabled: true } },
          ],
        },
      },
    }),
    "utf8"
  );
  await writeFile(
    path.join(zV2Dir, "credentials.json"),
    JSON.stringify({ "oauth:bigmodel:access_token": "tok-test-v2-fixture" }),
    "utf8"
  );
  const v2Auth = inspectZCodeCliAuth({ home: zV2Home, env: baseEnv });
  assert.deepEqual(v2Auth, { configured: true, loggedIn: true, reason: "ok" });

  const zV2Probe = createZCodeAdapter({
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zV2Home,
    inboxRoot: "",
  }).probe();
  assert.equal(zV2Probe.available, true);
  assert.equal(zV2Probe.supportsPush, true);
  assert.equal(zV2Probe.issue, "not_on_path");

  // 2. ZCode v2 with only telemetry client id & no provider credentials -> not_logged_in AND available=false, supportsPush=false
  const zV2UnauthHome = path.join(dir, "zcode-v2-unauth");
  const zV2UnauthEntry = path.join(zV2UnauthHome, ".zcode", "cli-shim", "entry.cjs");
  await mkdir(path.dirname(zV2UnauthEntry), { recursive: true });
  await mkdir(path.join(zV2UnauthHome, ".zcode", "v2"), { recursive: true });
  await writeFile(zV2UnauthEntry, "// fake zcode entry\n", "utf8");
  await writeFile(
    path.join(zV2UnauthHome, ".zcode", "v2", "credentials.json"),
    JSON.stringify({ zcodefeedbackclientid: "device-only-id", "oauth:active_provider": "bigmodel" }),
    "utf8"
  );
  let spawnBlockedCount = 0;
  const zUnauthAdapter = createZCodeAdapter({
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zV2UnauthHome,
    inboxRoot: "",
    spawnCli: () => {
      spawnBlockedCount += 1;
      return { pid: process.pid };
    },
  });
  const zUnauthProbe = zUnauthAdapter.probe();
  assert.equal(zUnauthProbe.installed, true);
  assert.equal(zUnauthProbe.issue, "not_logged_in");
  assert.equal(zUnauthProbe.available, false);
  assert.equal(zUnauthProbe.supportsPush, false);
  assert.equal(zUnauthProbe.foregroundPush, false);
  assert.equal(zUnauthProbe.queueSupported, false);

  // 3. ZCode runner-home fallback when primary v2 lacks defaultModelSelection and modelConfigRules
  const zRunnerHome = path.join(dir, "zcode-runner-home");
  await mkdir(path.join(zRunnerHome, ".zcode", "v2"), { recursive: true });
  await mkdir(path.join(zRunnerHome, ".zcode", "runner-home", ".zcode", "v2"), { recursive: true });
  await writeFile(
    path.join(zRunnerHome, ".zcode", "v2", "credentials.json"),
    JSON.stringify({ "oauth:bigmodel:access_token": "tok-runner-fixture" }),
    "utf8"
  );
  await writeFile(
    path.join(zRunnerHome, ".zcode", "runner-home", ".zcode", "v2", "provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        defaultModelSelection: { providerId: "zai-coding", modelId: "glm-5.3-flash" },
      },
    }),
    "utf8"
  );
  assert.deepEqual(inspectZCodeCliAuth({ home: zRunnerHome, env: baseEnv }), {
    configured: true,
    loggedIn: true,
    reason: "ok",
  });

  // 4. ZCode v2 with credentials but NO models and NO defaultModelSelection -> not_configured + available=false
  const zNoModelHome = path.join(dir, "zcode-v2-nomodel");
  const zNoModelEntry = path.join(zNoModelHome, ".zcode", "cli-shim", "entry.cjs");
  await mkdir(path.dirname(zNoModelEntry), { recursive: true });
  await mkdir(path.join(zNoModelHome, ".zcode", "v2"), { recursive: true });
  await writeFile(zNoModelEntry, "// fake\n", "utf8");
  await writeFile(
    path.join(zNoModelHome, ".zcode", "v2", "provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: "bigmodel", enabled: true, config: { access: { type: "api-key", apiKey: "sk-only-key" } } },
          ],
        },
        modelConfigRules: { providerModelRules: [] },
      },
    }),
    "utf8"
  );
  const zNoModelAdapter = createZCodeAdapter({
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zNoModelHome,
    inboxRoot: "",
  });
  const zNoModelProbe = zNoModelAdapter.probe();
  assert.equal(zNoModelProbe.issue, "not_configured");
  assert.equal(zNoModelProbe.available, false);
  assert.equal(zNoModelProbe.supportsPush, false);

  // 5. ZCode with open Desktop window (cua_ui) remains available even when CLI is unauthenticated
  const openWinCua = {
    async callTool(name) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 901, pid: 7001, app_name: "ZCode", title: "ZCode", bounds: { x: 0, y: 0, width: 1000, height: 700 }, is_on_screen: true, minimized: false, z_index: 5 },
            ],
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const zOpenWin = createZCodeAdapter({
    cuaClient: openWinCua,
    env: baseEnv,
    homeDir: zV2UnauthHome,
    inboxRoot: "",
  });
  await zOpenWin.refreshProbe({ force: true });
  const zOpenWinProbe = zOpenWin.probe();
  assert.equal(zOpenWinProbe.transport, "cua_ui");
  assert.equal(zOpenWinProbe.available, true);
  assert.equal(zOpenWinProbe.supportsPush, true);
  assert.equal(zOpenWinProbe.issue, null);

  // 6. Helper to create canary executables that fail test if executed during probe() / listAgents()
  const execMarker = path.join(dir, "canary-executed.marker");
  const makeCanaryBin = async (name) => {
    const jsFile = path.join(dir, `${name}.canary.cjs`);
    await writeFile(jsFile, `require("node:fs").writeFileSync(${JSON.stringify(execMarker)}, "${name}");\n`, "utf8");
    if (process.platform === "win32") {
      const cmd = path.join(onPathDir, `${name}.cmd`);
      await writeFile(cmd, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, "utf8");
      return cmd;
    }
    const sh = path.join(onPathDir, name);
    await writeFile(sh, `#!/bin/sh\n"${process.execPath}" "${jsFile}" "$@"\n`, "utf8");
    await chmod(sh, 0o755);
    return sh;
  };
  const dshCanary = await makeCanaryBin("dsh");
  const codexCanary = await makeCanaryBin("codex");
  const cbCanary = await makeCanaryBin("codebuddy");
  const ocCanary = await makeCanaryBin("opencode");
  const gemCanary = await makeCanaryBin("gemini");
  const probeEnv = { ...baseEnv, PATH: onPathDir };

  // 7. DSH static auth precheck: unauth -> not_logged_in + available=false; .credentials.yaml / custom cordis.patch.yml -> available=true
  const dshEmptyHome = path.join(dir, "dsh-empty");
  await mkdir(path.join(dshEmptyHome, ".dsh"), { recursive: true });
  assert.equal(inspectDshAuth({ home: dshEmptyHome, env: probeEnv }).loggedIn, false);
  const dshUnauth = createDshAdapter({
    findBin: () => dshCanary,
    homeDir: dshEmptyHome,
    env: probeEnv,
    cuaClient: noCuaClient,
    spawnCli: () => { spawnBlockedCount += 1; return { pid: process.pid }; },
  });
  const dshUnauthProbe = dshUnauth.probe();
  assert.equal(dshUnauthProbe.issue, "not_logged_in");
  assert.equal(dshUnauthProbe.available, false);
  assert.equal(dshUnauthProbe.supportsPush, false);

  // 7a. DSH .credentials.yaml with deepseek-account-platform/default token
  const dshAcctHome = path.join(dir, "dsh-acct");
  await mkdir(path.join(dshAcctHome, ".dsh"), { recursive: true });
  await writeFile(
    path.join(dshAcctHome, ".dsh", ".credentials.yaml"),
    [
      "version: 1",
      "records:",
      "  client-connection/browser-session:",
      "    kind: secret",
      "    payload:",
      "      secret: browser-only",
      "  deepseek-account-platform/default:",
      "    kind: token",
      "    payload:",
      "      version: 1",
      "      token: dsh-grant-fixture",
    ].join("\n"),
    "utf8"
  );
  assert.equal(inspectDshAuth({ home: dshAcctHome, env: probeEnv }).loggedIn, true);

  // 7b. DSH custom apiKeyEnv declared in profiles/headless/cordis.patch.yml
  const dshCustomHome = path.join(dir, "dsh-custom-env");
  await mkdir(path.join(dshCustomHome, ".dsh", "profiles", "headless"), { recursive: true });
  await writeFile(
    path.join(dshCustomHome, ".dsh", "profiles", "headless", "cordis.patch.yml"),
    "- id: llm-pi-ai\n  config:\n    providers:\n      custom:\n        apiKeyEnv: MY_CUSTOM_DSH_KEY\n",
    "utf8"
  );
  assert.equal(inspectDshAuth({ home: dshCustomHome, env: probeEnv }).loggedIn, false);
  assert.equal(inspectDshAuth({ home: dshCustomHome, env: { ...probeEnv, MY_CUSTOM_DSH_KEY: "custom-val" } }).loggedIn, true);

  // 8. Codex static auth precheck: null tokens/key -> not_logged_in; tokens.access_token -> ready
  const codexEmptyHome = path.join(dir, "codex-empty");
  await mkdir(path.join(codexEmptyHome, ".codex"), { recursive: true });
  await writeFile(
    path.join(codexEmptyHome, ".codex", "auth.json"),
    JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: null }),
    "utf8"
  );
  assert.equal(inspectCodexAuth({ home: codexEmptyHome, env: probeEnv }).loggedIn, false);
  const codexUnauth = createCodexAdapter({
    findBin: () => codexCanary,
    homeDir: codexEmptyHome,
    env: probeEnv,
    cuaClient: noCuaClient,
    spawnCli: () => { spawnBlockedCount += 1; return { pid: process.pid }; },
  });
  assert.equal(codexUnauth.probe().issue, "not_logged_in");
  assert.equal(codexUnauth.probe().available, false);
  assert.equal(codexUnauth.probe().supportsPush, false);

  const codexReadyHome = path.join(dir, "codex-ready");
  await mkdir(path.join(codexReadyHome, ".codex"), { recursive: true });
  await writeFile(
    path.join(codexReadyHome, ".codex", "auth.json"),
    JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { access_token: "codex-tok-fixture" } }),
    "utf8"
  );
  assert.equal(inspectCodexAuth({ home: codexReadyHome, env: probeEnv }).loggedIn, true);

  // 9. WorkBuddy / CodeBuddy static auth precheck: CodeBuddyExtension/Data/Public/auth/*.info & .logged-out marker
  const wbHome = path.join(dir, "wb-home");
  const wbLocalAppData = path.join(dir, "wb-localappdata");
  const wbPlatform = process.platform;
  const wbAuthDir =
    wbPlatform === "win32"
      ? path.join(wbLocalAppData, "CodeBuddyExtension", "Data", "Public", "auth")
      : wbPlatform === "darwin"
      ? path.join(wbHome, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth")
      : path.join(wbHome, ".local", "share", "CodeBuddyExtension", "Data", "Public", "auth");
  await mkdir(wbAuthDir, { recursive: true });
  const wbEnv = { ...probeEnv, LOCALAPPDATA: wbLocalAppData };
  const wbInfoFile = path.join(wbAuthDir, "Tencent-Cloud.coding-copilot.info");
  assert.equal(inspectWorkBuddyAuth({ home: wbHome, env: wbEnv, platform: wbPlatform }).loggedIn, false);

  const wbUnauth = createWorkBuddyAdapter({
    findBin: () => cbCanary,
    homeDir: wbHome,
    env: wbEnv,
    cuaClient: noCuaClient,
    spawnCli: () => { spawnBlockedCount += 1; return { pid: process.pid }; },
  });
  assert.equal(wbUnauth.probe().issue, "not_logged_in");
  assert.equal(wbUnauth.probe().available, false);
  assert.equal(wbUnauth.probe().supportsPush, false);

  await writeFile(
    wbInfoFile,
    JSON.stringify({
      account: { uid: "u-fixture" },
      auth: { accessToken: { $wbEncrypted: 1, envelope: "enc-fixture" } },
      accounts: [{ uid: "u-fixture" }],
    }),
    "utf8"
  );
  assert.equal(inspectWorkBuddyAuth({ home: wbHome, env: wbEnv, platform: wbPlatform }).loggedIn, true);
  await writeFile(`${wbInfoFile}.logged-out`, "marker", "utf8");
  assert.equal(inspectWorkBuddyAuth({ home: wbHome, env: wbEnv, platform: wbPlatform }).loggedIn, false);

  // 10. OpenCode & Gemini CLI static auth prechecks (separate unauth vs ready homes)
  const ocUnauthHome = path.join(dir, "oc-unauth-home");
  const ocReadyHome = path.join(dir, "oc-ready-home");
  await mkdir(path.join(ocUnauthHome, ".local", "share", "opencode"), { recursive: true });
  await mkdir(path.join(ocReadyHome, ".local", "share", "opencode"), { recursive: true });
  assert.equal(inspectOpenCodeAuth({ home: ocUnauthHome, env: probeEnv }).loggedIn, false);
  const ocUnauth = createOpenCodeAdapter({
    findBin: () => ocCanary,
    homeDir: ocUnauthHome,
    env: probeEnv,
    probeServer: async () => "",
    cuaClient: noCuaClient,
    spawnCli: () => { spawnBlockedCount += 1; return { pid: process.pid }; },
  });
  assert.equal(ocUnauth.probe().issue, "not_logged_in");
  assert.equal(ocUnauth.probe().available, false);
  assert.equal(ocUnauth.probe().supportsPush, false);
  await writeFile(
    path.join(ocReadyHome, ".local", "share", "opencode", "auth.json"),
    JSON.stringify({ "opencode-go": { type: "api", key: "oc-key-fixture" } }),
    "utf8"
  );
  assert.equal(inspectOpenCodeAuth({ home: ocReadyHome, env: probeEnv }).loggedIn, true);

  const gemUnauthHome = path.join(dir, "gem-unauth-home");
  const gemReadyHome = path.join(dir, "gem-ready-home");
  await mkdir(path.join(gemUnauthHome, ".gemini"), { recursive: true });
  await mkdir(path.join(gemReadyHome, ".gemini"), { recursive: true });
  await writeFile(path.join(gemUnauthHome, ".gemini", "google_accounts.json"), JSON.stringify({ active: null }), "utf8");
  assert.equal(inspectGeminiAuth({ home: gemUnauthHome, env: probeEnv }).loggedIn, false);
  const gemUnauth = createGeminiCliAdapter({
    findBin: () => gemCanary,
    homeDir: gemUnauthHome,
    env: probeEnv,
    cuaClient: noCuaClient,
    spawnCli: () => { spawnBlockedCount += 1; return { pid: process.pid }; },
  });
  assert.equal(gemUnauth.probe().issue, "not_logged_in");
  assert.equal(gemUnauth.probe().available, false);
  assert.equal(gemUnauth.probe().supportsPush, false);
  await writeFile(
    path.join(gemReadyHome, ".gemini", "google_accounts.json"),
    JSON.stringify({ active: "dev@example.com" }),
    "utf8"
  );
  assert.equal(inspectGeminiAuth({ home: gemReadyHome, env: probeEnv }).loggedIn, true);

  // 11. Hub pre-dispatch blocks unauthenticated engines with structured error, skips them in pickAutoEngine, and forwards issue/nextStep to /ui
  const codexReady = createCodexAdapter({
    findBin: () => codexCanary,
    homeDir: codexReadyHome,
    env: probeEnv,
    cuaClient: noCuaClient,
  });
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub-auth"),
    defaultCwd: dir,
    homeDir: dir,
    providers: new Map([
      ["zcode", zUnauthAdapter],
      ["dsh", dshUnauth],
      ["workbuddy", wbUnauth],
      ["opencode", ocUnauth],
      ["gemini", gemUnauth],
      ["codex", codexReady],
    ]),
  });

  const listed = await hub.listAgents({ include_sessions: false });
  assert.equal(hub.pickAutoEngine(), "codex");
  for (const eng of ["zcode", "dsh", "workbuddy", "opencode", "gemini"]) {
    const rec = listed.engines.find((e) => e.engine === eng);
    assert.equal(rec.available, false);
    assert.equal(rec.supportsPush, false);
    assert.equal(rec.issue, "not_logged_in");
    await assert.rejects(
      () => hub.dispatchTask({ engine: eng, prompt: "should block before spawn", cwd: dir }),
      (err) => err.issue === "not_logged_in" && err.engine === eng && Boolean(err.nextStep)
    );
    await assert.rejects(
      () => hub.dispatchTask({ target: `${eng}:sess-blocked-1`, prompt: "should block session push", cwd: dir }),
      (err) => err.issue === "not_logged_in" && err.engine === eng && Boolean(err.nextStep)
    );
  }
  assert.equal(spawnBlockedCount, 0);
  await assert.rejects(() => stat(execMarker), "Zero binaries may be executed during probe()/listAgents()");

  // 12. /ui sessionController exposes issue & nextStep on engines, and zh/en/ja copy defines statusNotLoggedIn/statusNotConfigured
  const uiCfg = createRuntimeConfig({
    cwd: dir,
    env: { ALLOWED_ROOTS: dir, ALLOW_AGENTS: "true" },
  });
  const uiCtl = createSessionController({ config: uiCfg, agentHub: hub, homeDir: dir });
  t.after(() => uiCtl.close());
  const uiList = uiCtl.listSessions({});
  const uiZcode = uiList.engines.find((e) => e.engine === "zcode");
  assert.equal(uiZcode.available, false);
  assert.equal(uiZcode.issue, "not_logged_in");
  assert.ok(uiZcode.nextStep);

  for (const loc of ["zh", "en", "ja"]) {
    const copy = getUiCopy(loc);
    assert.ok(copy.desktop?.library?.statusNotLoggedIn);
    assert.ok(copy.desktop?.library?.statusNotConfigured);
    assert.ok(copy.desktop?.library?.statusNeedsDesktopOpen);
    assert.ok(copy.createModal?.issueLabels?.quarantined);
  }
});

test("Channel semantics alignment: no phantom dataDir installs, L1 > L2 > L3 routing priority, Gemini browser distinction, and activationMode enum", async t => {
  const { buildMeshSkillFiles } = await import("../../src/core/mesh.js");
  const dir = await realpath(await temporary(t));
  const emptyPathDir = path.join(dir, "empty-path");
  await mkdir(emptyPathDir, { recursive: true });
  const cleanEnv = {
    PATH: emptyPathDir,
    LOCALAPPDATA: path.join(dir, "empty-localappdata"),
    APPDATA: path.join(dir, "empty-appdata"),
    ProgramFiles: path.join(dir, "empty-progfiles"),
    LOCALMCP_DISABLE_EVERYTHING_PROBE: "1",
  };
  const noCuaClient = { listWindows: async () => [], sendToWindow: async () => { throw new Error("no cua"); } };

  // 1. Bare dataDir (e.g. ~/.cursor/skills, ~/.local/share/opencode, ~/.codex) must NOT report installed=true
  await mkdir(path.join(dir, ".cursor", "skills", "localmcp-mesh"), { recursive: true });
  await mkdir(path.join(dir, ".local", "share", "opencode"), { recursive: true });
  await mkdir(path.join(dir, ".codex"), { recursive: true });
  const cursorPhantom = createDesktopIdeAdapter({
    engine: "cursor",
    label: "Cursor",
    dataDir: path.join(dir, ".cursor"),
    cliNames: ["cursor-agent"],
    findCli: () => "",
    findBundled: () => "",
    cuaClient: noCuaClient,
    homeDir: dir,
    env: cleanEnv,
  }).probe();
  assert.equal(cursorPhantom.installed, false);
  assert.equal(cursorPhantom.desktopInstalled, false);
  assert.equal(cursorPhantom.cliInstalled, false);
  assert.equal(cursorPhantom.available, false);
  assert.equal(cursorPhantom.issue, "not_installed");
  assert.equal(cursorPhantom.activationMode, "not_installed");

  const ocPhantom = createOpenCodeAdapter({
    findBin: () => "",
    probeServer: async () => "",
    cuaClient: noCuaClient,
    homeDir: dir,
    env: cleanEnv,
  }).probe();
  assert.equal(ocPhantom.installed, false);
  assert.equal(ocPhantom.issue, "not_installed");
  assert.equal(ocPhantom.activationMode, "not_installed");

  // 2. Desktop-only installed (closed window, no CLI) -> needs_desktop_open + explicit nextStep
  const cursorDesktopOnly = createDesktopIdeAdapter({
    engine: "cursor",
    label: "Cursor",
    dataDir: path.join(dir, ".cursor"),
    cliNames: [],
    findCli: () => "",
    findBundled: () => "/Applications/Cursor.app",
    cuaClient: noCuaClient,
    homeDir: dir,
    env: cleanEnv,
  }).probe();
  assert.equal(cursorDesktopOnly.installed, true);
  assert.equal(cursorDesktopOnly.desktopInstalled, true);
  assert.equal(cursorDesktopOnly.desktopRunning, false);
  assert.equal(cursorDesktopOnly.cliInstalled, false);
  assert.equal(cursorDesktopOnly.available, false);
  assert.equal(cursorDesktopOnly.issue, "not_running");
  assert.equal(cursorDesktopOnly.activationMode, "needs_desktop_open");
  assert.match(cursorDesktopOnly.nextStep, /手动打开 Cursor 桌面版/);

  // 3. L2 ready CLI beats L3 open desktop window (no focus-stealing CUA by default) for Claude, ZCode, Codex
  const openAllWinCua = {
    async callTool(name) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 1, pid: 101, app_name: "Claude", title: "Claude", bounds: { x: 0, y: 0, width: 1000, height: 700 }, is_on_screen: true, minimized: false, z_index: 5 },
              { window_id: 2, pid: 102, app_name: "ZCode", title: "ZCode", bounds: { x: 0, y: 0, width: 1000, height: 700 }, is_on_screen: true, minimized: false, z_index: 5 },
              { window_id: 3, pid: 103, app_name: "Codex", title: "Codex", bounds: { x: 0, y: 0, width: 1000, height: 700 }, is_on_screen: true, minimized: false, z_index: 5 },
            ],
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const claudeReadyWithWin = createClaudeAdapter({
    findBin: () => "/fake/claude",
    homeDir: dir,
    env: { ...cleanEnv, ANTHROPIC_API_KEY: "sk-test" },
    cuaClient: openAllWinCua,
  });
  await claudeReadyWithWin.refreshProbe({ force: true });
  const cp = claudeReadyWithWin.probe();
  assert.equal(cp.cliReady, true);
  assert.equal(cp.desktopRunning, true);
  assert.equal(cp.transport, "claude_cli");
  assert.equal(cp.activationMode, "cli_ready");

  const zReadyHome = path.join(dir, "zready");
  await mkdir(path.join(zReadyHome, ".zcode", "v2"), { recursive: true });
  await writeFile(
    path.join(zReadyHome, ".zcode", "v2", "provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        defaultModelSelection: { providerId: "bigmodel", modelId: "glm-5.3" },
        providerConfigRules: {
          providerRules: [{ providerId: "bigmodel", enabled: true, config: { access: { type: "api-key", apiKey: "sk-z" } } }],
        },
      },
    }),
    "utf8"
  );
  const zReadyWithWin = createZCodeAdapter({
    findBin: () => "entry.cjs",
    homeDir: zReadyHome,
    env: cleanEnv,
    cuaClient: openAllWinCua,
    inboxRoot: "",
  });
  await zReadyWithWin.refreshProbe({ force: true });
  const zp = zReadyWithWin.probe();
  assert.equal(zp.cliReady, true);
  assert.equal(zp.desktopRunning, true);
  assert.equal(zp.transport, "zcode_cli");
  assert.equal(zp.activationMode, "cli_ready");

  // 4. Gemini window matching ignores IDE/terminal/arbitrary browser pages, and distinguishes Gemini browser tab vs CLI
  const ideAndDocsCua = {
    async callTool(name) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 11, pid: 201, app_name: "Code", title: "local-mcp - gemini.js", bounds: { x: 0, y: 0, width: 1200, height: 800 }, is_on_screen: true, minimized: false, z_index: 5 },
              { window_id: 12, pid: 202, app_name: "WindowsTerminal", title: "Gemini CLI Docs", bounds: { x: 0, y: 0, width: 1000, height: 700 }, is_on_screen: true, minimized: false, z_index: 4 },
              { window_id: 13, pid: 203, app_name: "Google Chrome", title: "GitHub - google-gemini/gemini-cli", bounds: { x: 0, y: 0, width: 1200, height: 800 }, is_on_screen: true, minimized: false, z_index: 3 },
            ],
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const gemNoMatch = createGeminiCliAdapter({
    findBin: () => "",
    homeDir: dir,
    env: cleanEnv,
    cuaClient: ideAndDocsCua,
  });
  await gemNoMatch.refreshProbe({ force: true });
  const gemNoMatchProbe = gemNoMatch.probe();
  assert.equal(gemNoMatchProbe.installed, false);
  assert.equal(gemNoMatchProbe.windowDetected, false);
  assert.equal(gemNoMatchProbe.available, false);
  assert.equal(gemNoMatchProbe.activationMode, "not_installed");

  const browserGeminiCua = {
    async callTool(name) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 14, pid: 204, app_name: "Google Chrome", title: "Google Gemini - Chrome", bounds: { x: 0, y: 0, width: 1200, height: 800 }, is_on_screen: true, minimized: false, z_index: 6 },
            ],
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const gemBrowser = createGeminiCliAdapter({
    findBin: () => "",
    homeDir: dir,
    env: cleanEnv,
    cuaClient: browserGeminiCua,
  });
  await gemBrowser.refreshProbe({ force: true });
  const gemBrowserProbe = gemBrowser.probe();
  assert.equal(gemBrowserProbe.installed, false);
  assert.equal(gemBrowserProbe.desktopInstalled, false);
  assert.equal(gemBrowserProbe.browserWindowDetected, true);
  assert.equal(gemBrowserProbe.available, true);
  assert.equal(gemBrowserProbe.transport, "cua_ui");
  assert.equal(gemBrowserProbe.activationMode, "desktop_ui_ready");
  assert.match(gemBrowserProbe.detail, /browser/i);

  // 4b. Native Windows Gemini.exe desktop client: closed -> needs_desktop_open with CUA guidance; open -> cua_ui push with lazy AXTree wake
  const gemDesktopClosed = createGeminiCliAdapter({
    findBin: () => "",
    findBundled: () => "C:\\Users\\test\\AppData\\Local\\Google\\Gemini\\Gemini.exe",
    homeDir: dir,
    env: cleanEnv,
    cuaClient: ideAndDocsCua,
  });
  await gemDesktopClosed.refreshProbe({ force: true });
  const gemClosedProbe = gemDesktopClosed.probe();
  assert.equal(gemClosedProbe.installed, true);
  assert.equal(gemClosedProbe.desktopInstalled, true);
  assert.equal(gemClosedProbe.desktopRunning, false);
  assert.equal(gemClosedProbe.available, false);
  assert.equal(gemClosedProbe.issue, "not_running");
  assert.equal(gemClosedProbe.activationMode, "needs_desktop_open");
  assert.equal(gemClosedProbe.canLaunch, true);
  assert.match(gemClosedProbe.nextStep, /CUA/);

  const gemDesktopCalls = [];
  let gemTreeReads = 0;
  let gemWinOpen = false;
  const nativeGeminiDesktopCua = {
    async callTool(name, args) {
      gemDesktopCalls.push({ name, args });
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: gemWinOpen
              ? [
                  {
                    window_id: 5899888,
                    pid: 2222,
                    app_name: "Antigravity.exe",
                    title: "local-mcp - Antigravity",
                    bounds: { x: 0, y: 0, width: 1600, height: 1000 },
                    is_on_screen: true,
                    minimized: false,
                    z_index: 9,
                  },
                  {
                    window_id: 14878376,
                    pid: 10340,
                    app_name: "Gemini.exe",
                    title: "Gemini",
                    bounds: { x: 480, y: 229, width: 1504, height: 921 },
                    is_on_screen: true,
                    minimized: false,
                    z_index: 7,
                  },
                ]
              : [
                  {
                    window_id: 5899888,
                    pid: 2222,
                    app_name: "Antigravity.exe",
                    title: "local-mcp - Antigravity",
                    bounds: { x: 0, y: 0, width: 1600, height: 1000 },
                    is_on_screen: true,
                    minimized: false,
                    z_index: 9,
                  },
                ],
          },
        };
      }
      if (name === "get_window_state") {
        gemTreeReads += 1;
        if (gemTreeReads <= 2) {
          return {
            structuredContent: {
              ui_tree_revision: 11,
              elements: [
                { element_token: "s1:0", role: "Button", label: "最小化", actions: ["invoke"], frame: { x: 1811, y: 230, w: 57, h: 44 } },
                { element_token: "s1:1", role: "Button", label: "最大化", actions: ["invoke"], frame: { x: 1868, y: 230, w: 58, h: 44 } },
                { element_token: "s1:2", role: "Button", label: "关闭", actions: ["invoke"], frame: { x: 1925, y: 230, w: 58, h: 44 } },
              ],
            },
          };
        }
        return {
          structuredContent: {
            ui_tree_revision: 12,
            elements: [
              { element_token: "s2:3", role: "Document", label: "Google Gemini", value: "https://gemini.google.com/agent", actions: ["set_value", "text", "scroll"], frame: { x: 480, y: 274, w: 1503, h: 875 } },
              { element_token: "s2:13", role: "Hyperlink", label: "发起新对话", value: "https://gemini.google.com/app", actions: ["invoke", "set_value"], frame: { x: 490, y: 389, w: 340, h: 40 } },
              { element_token: "s2:298", role: "Edit", label: "问问 Gemini", actions: ["set_value", "text"], frame: { x: 1069, y: 1064, w: 620, h: 30 } },
              { element_token: "s2:301", role: "Button", label: "发送消息", actions: ["invoke"], frame: { x: 1764, y: 1056, w: 45, h: 46 } },
            ],
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  };
  let gemLaunchedCount = 0;
  const gemDesktop = createGeminiCliAdapter({
    findBin: () => "/mock/unauth-gemini",
    findBundled: () => "C:\\Users\\test\\AppData\\Local\\Google\\Gemini\\Gemini.exe",
    homeDir: dir,
    env: cleanEnv,
    cuaClient: nativeGeminiDesktopCua,
    openWindowWaitMs: 900,
    sleepFn: async () => {},
    launchApp: async () => {
      gemLaunchedCount += 1;
      gemWinOpen = true;
      return true;
    },
  });
  const gemDispatchRes = await gemDesktop.dispatch({ prompt: "hello desktop gemini" });
  assert.equal(gemLaunchedCount, 1);
  assert.equal(gemDispatchRes.transport, "cua_ui");
  await gemDesktop.refreshProbe({ force: true });
  const gemOpenProbe = gemDesktop.probe();
  assert.equal(gemOpenProbe.desktopRunning, true);
  assert.equal(gemOpenProbe.browserWindowDetected, false);
  assert.equal(gemOpenProbe.transport, "cua_ui");
  assert.equal(gemOpenProbe.activationMode, "desktop_ui_ready");
  assert.ok(gemDesktopCalls.some((c) => c.name === "set_value" && c.args.element_token === "s2:298" && c.args.value === "hello desktop gemini" && c.args.delivery_mode === "background"));
  assert.ok(gemDesktopCalls.some((c) => c.name === "bring_to_front" && c.args.pid === 2222 && c.args.window_id === 5899888));
  assert.ok(gemDesktopCalls.some((c) => c.name === "click" && c.args.element_token === "s2:301" && c.args.delivery_mode === "background"));
  assert.equal(gemDispatchRes.foregroundVisible, false);

  // 4c. AgentHub CUA notify/dispatch appends MCP agent_notify callback guidance when reply_to is set, and buildServerInstructions documents the bidirectional loop
  gemDesktopCalls.length = 0;
  const cuaCallbackHub = createAgentHub({
    baseDir: path.join(dir, "gem-cua-hub"),
    homeDir: dir,
    env: cleanEnv,
    providers: new Map([["gemini", gemDesktop]]),
  });
  await cuaCallbackHub.listAgents({ include_sessions: false });
  const cuaNotifyRes = await cuaCallbackHub.notifyOrInbox({
    action: "send",
    to_agent: "gemini",
    from_agent: "ag:0c401567",
    reply_to: "ag:0c401567",
    message: "ping gemini via cua",
  });
  assert.equal(cuaNotifyRes.delivery, "push");
  assert.equal(cuaNotifyRes.transport, "cua_ui");
  assert.equal(cuaNotifyRes.foregroundVisible, false);
  const setValCall = gemDesktopCalls.find((c) => c.name === "set_value");
  assert.ok(setValCall, "expected pure background UIA set_value without clipboard or focus steal");
  assert.equal(gemDesktopCalls.some((c) => c.name === "clipboard_write" || c.name === "hotkey"), false);
  assert.match(setValCall.args.value, /\[from: ag:0c401567 \| reply_to: ag:0c401567\] ping gemini via cua/);
  assert.match(setValCall.args.value, /Stable \/ stable \/ 稳定/);
  assert.match(setValCall.args.value, /agent_notify\(to_agent="ag:0c401567"/);
  await cuaCallbackHub.dispose?.();

  const { buildServerInstructions } = await import("../../src/core/context-discovery.js");
  const serverInstrZh = buildServerInstructions({
    config: {
      state: {
        serverName: "LocalMCP",
        version: "0.2.11",
        platform: "win32",
        allowedRoots: [dir],
        guideFilePath: path.join(dir, "GUIDE.md"),
        primarySkillDir: path.join(dir, "skills"),
        uiLanguage: "zh",
        allowAgents: true,
      },
    },
  });
  assert.match(serverInstrZh, /双向 CUA 与 MCP 直回闭环/);
  assert.match(serverInstrZh, /Stable \/ stable \/ 稳定/);
  assert.match(serverInstrZh, /engine="gemini"/);
  assert.match(serverInstrZh, /agent_notify\(to_agent=/);

  // 5. localmcp-mesh SKILL.md documents activationMode and L1 > L2 > L3 routing
  const meshFiles = buildMeshSkillFiles("zh", { skillDir: dir });
  assert.ok(meshFiles["SKILL.md"].includes("activationMode"));
  assert.ok(meshFiles["SKILL.md"].includes("native_live"));
  assert.ok(meshFiles["SKILL.md"].includes("needs_desktop_open"));
});
