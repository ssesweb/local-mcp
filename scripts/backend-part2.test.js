import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import net from "node:net";
import { existsSync, writeFileSync } from "node:fs";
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
  URL_FULL_MASK,
  normalizeUrlMaskMode,
  formatMaskedPublicUrl,
} from "../desktop/runtime-manager.cjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { migrateLegacyUserData } from "../desktop/migration.cjs";
import hotUpdater from "../desktop/hot-updater.cjs";
import { createAgentHub } from "../src/agents/hub.js";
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
} from "../src/agents/providers.js";
import { createToolRegistry } from "../src/tools/registry.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { createAuthService } from "../src/core/auth.js";
import { createAuditLogger } from "../src/core/audit.js";
import { root, temporary } from "./tests/backend-test-helpers.mjs";

test("community prompt ignores 1st/2nd launch with 0-4 calls, triggers strictly at 5/50/200/1000 call milestones, snoozes 3 days, and generates 36-char UUID secrets", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  try {
    // Default random secret is now a standard 36-char UUID
    assert.match(manager.settings.persistedSecretKey, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    await manager.initialize();
    assert.equal(manager.getCommunityPromptState(1000).shouldShow, false);

    // Connecting and relaunching with < 5 calls must NOT show prompt
    manager.saveSettings({ everConnected: true, totalToolCalls: 4 });
    assert.equal(manager.getCommunityPromptState(1000).shouldShow, false);
    await manager.initialize();
    assert.equal(manager.getCommunityPromptState(1000).shouldShow, false);

    // 1st milestone: 5 calls
    manager.saveSettings({ totalToolCalls: 5 });
    const at5 = manager.getCommunityPromptState(1000);
    assert.equal(at5.shouldShow, true);
    assert.equal(at5.milestone, 5);
    assert.equal(at5.qqGroup, "801123215");

    manager.respondCommunityPrompt("snooze", 1000);
    const threeDays = 3 * 24 * 60 * 60 * 1000;
    assert.equal(manager.getCommunityPromptState(1000 + threeDays - 1).shouldShow, false);
    assert.equal(manager.getCommunityPromptState(1000 + threeDays).shouldShow, true);
    manager.respondCommunityPrompt("snooze", 1000 + threeDays);

    // 2nd milestone: 50 calls breaks through active snooze immediately
    manager.saveSettings({ totalToolCalls: 50 });
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 1000).shouldShow, true);
    manager.respondCommunityPrompt("snooze", 1000 + threeDays + 1000);
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 2000).shouldShow, false);

    // 3rd milestone: 200 calls breaks through active snooze immediately
    manager.saveSettings({ totalToolCalls: 200 });
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 3000).shouldShow, true);
    manager.respondCommunityPrompt("snooze", 1000 + threeDays + 3000);
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 4000).shouldShow, false);

    // 4th milestone: 1000 calls breaks through active snooze immediately
    manager.saveSettings({ totalToolCalls: 1000 });
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 5000).shouldShow, true);

    // Dismissing hides permanently even across higher call counts & relaunches
    manager.respondCommunityPrompt("dismiss", 1000 + threeDays + 5000);
    manager.saveSettings({ totalToolCalls: 5000 });
    await manager.initialize();
    assert.equal(manager.getCommunityPromptState(1000 + threeDays * 20).shouldShow, false);
  } finally {
    await manager.dispose();
  }
});

test("localmcp_info & computer_status expose mcpRuntime code hashes, reloadRequired, upgradeInfo, and auto_update policy guards", async (t) => {
  const tempRoot = await temporary(t);
  const appCopy = path.join(tempRoot, "app");
  const dataDir = path.join(tempRoot, "data");
  await mkdir(dataDir, { recursive: true });
  await cp(path.join(root, "src"), path.join(appCopy, "src"), { recursive: true });
  await cp(path.join(root, "package.json"), path.join(appCopy, "package.json"));

  const config = createRuntimeConfig({
    cwd: dataDir,
    codeRootDir: appCopy,
    env: { SECRET_KEY: "self-update-policy-test-key", CONNECTION_MODE: "local", UI_LANGUAGE: "en" },
  });
  const auth = createAuthService({ config });
  const registry = createToolRegistry({
    config,
    auth,
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dataDir, "tasks"), defaultCwd: dataDir, providers: new Map() }),
  });

  // 1. Initial mcpRuntime has matching loadedCodeHash & diskCodeHash, reloadRequired === false
  const authCtx = { kind: "secret-key", caller: { id: "codex:unit-test", clientName: "codex" } };
  const status0 = (await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)).structuredContent;
  assert.ok(status0.mcpRuntime);
  assert.equal(status0.mcpRuntime.version, config.state.version);
  assert.ok(status0.mcpRuntime.loadedAt);
  assert.ok(status0.mcpRuntime.loadedCodeHash.length === 16);
  assert.equal(status0.mcpRuntime.diskCodeHash, status0.mcpRuntime.loadedCodeHash);
  assert.equal(status0.mcpRuntime.reloadRequired, false);
  assert.ok(status0.mcpRuntime.toolCount >= 23);
  assert.ok(status0.mcpRuntime.toolsHash.length === 16);
  assert.equal(status0.update.autoUpdate, true);
  assert.equal(status0.update.hasUpdate, false);

  // 2. Default localmcp_info action returns action="info", mcpRuntime + upgradeInfo + key-free links without network
  const selfStatus0 = (await registry.callTool({ params: { name: "localmcp_info", arguments: {} } }, authCtx)).structuredContent;
  assert.equal(selfStatus0.action, "info");
  assert.equal(selfStatus0.mcpRuntime.reloadRequired, false);
  assert.equal(selfStatus0.upgradeInfo.autoUpdate, true);
  assert.equal(selfStatus0.upgradeInfo.currentVersion, config.state.version);
  assert.ok(selfStatus0.workbenchUrl.includes("/remote/chat"));
  assert.ok(selfStatus0.sessionUrlTemplate.includes("/{engine}/session/{sessionId}"));

  // 3. Modifying src/ on disk flips diskCodeHash & reloadRequired === true immediately
  await writeFile(
    path.join(appCopy, "src", "core", "protocol.js"),
    (await readFile(path.join(appCopy, "src", "core", "protocol.js"), "utf8")) + "\n// disk modification marker\n"
  );
  const statusDirty = (await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)).structuredContent;
  assert.notEqual(statusDirty.mcpRuntime.diskCodeHash, statusDirty.mcpRuntime.loadedCodeHash);
  assert.equal(statusDirty.mcpRuntime.reloadRequired, true);

  // 4. Persisting auto_update=false in standalone mode survives info & computer_status
  const cfgRes = (
    await registry.callTool({ params: { name: "localmcp_info", arguments: { action: "configure", auto_update: false } } }, authCtx)
  ).structuredContent;
  assert.equal(cfgRes.ok, true);
  assert.equal(cfgRes.configured, true);
  assert.equal(cfgRes.autoUpdate, false);
  assert.equal(cfgRes.upgradeInfo.autoUpdate, false);

  const statusAfterDisable = (await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)).structuredContent;
  assert.equal(statusAfterDisable.update.autoUpdate, false);

  // 5. Desktop Supervisor IPC: check surfaces i18n notes & hot mode/bytes, configure persists desktop-settings.json, and guards block silent/unforced apply
  const fakeBinBytes = Buffer.alloc(128 * 1024, 0x55);
  const fakeSha = createHash("sha256").update(fakeBinBytes).digest("hex");

  let mockOrigin = "";
  const mockSrv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "9.8.7",
          notes: ["中文更新说明"],
          notesI18n: {
            zh: ["中文更新说明"],
            en: ["English release notes"],
            ja: ["日本語リリースノート"],
          },
          releasePage: `${mockOrigin}/release`,
          downloads: {
            winSetup: `${mockOrigin}/LocalMCP-9.8.7-win-x64.msi`,
            macZip: `${mockOrigin}/LocalMCP-9.8.7-mac-arm64.zip`,
            linuxAppImage: `${mockOrigin}/LocalMCP-9.8.7-linux-x64.AppImage`,
            linuxArm64AppImage: `${mockOrigin}/LocalMCP-9.8.7-linux-x64.AppImage`,
            checksums: `${mockOrigin}/SHA256SUMS.txt`,
          },
        })
      );
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${fakeSha}  LocalMCP-9.8.7-win-x64.msi\n${fakeSha}  LocalMCP-9.8.7-mac-arm64.zip\n${fakeSha}  LocalMCP-9.8.7-linux-x64.AppImage\n`);
      return;
    }
    if (
      req.url === "/LocalMCP-9.8.7-win-x64.msi" ||
      req.url === "/LocalMCP-9.8.7-mac-arm64.zip" ||
      req.url === "/LocalMCP-9.8.7-linux-x64.AppImage"
    ) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(fakeBinBytes.length) });
      if (req.method === "HEAD") res.end();
      else res.end(fakeBinBytes);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
  t.after(() => {
    mockSrv.closeAllConnections?.();
    mockSrv.close();
  });
  mockOrigin = `http://127.0.0.1:${mockSrv.address().port}`;

  const desktopDataDir = path.join(tempRoot, "desktop-data");
  const fakeHome = path.join(tempRoot, "home");
  await mkdir(fakeHome, { recursive: true });
  const manager = new RuntimeManager(appCopy, {
    dataDir: desktopDataDir,
    homedir: fakeHome,
    isBundled: true,
    mode: "installed",
    updateSources: [`${mockOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
  });
  await symlink(path.join(root, "node_modules"), path.join(appCopy, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  manager.nodeBinary = process.execPath;
  manager.saveSettings({ connectionMode: "local", language: "en", allowedRoots: [desktopDataDir] });

  const autoUpdateEvents = [];
  manager.on("auto-update-changed", (val) => autoUpdateEvents.push(val));

  try {
    const state = await manager.startSession();
    assert.equal(state.phase, "connected", state.errorMessage);
    const mcpUrl = `http://127.0.0.1:${state.sessionPort}/mcp`;
    const postMcp = async (method, params = {}) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return await res.json();
    };

    const checkBody = (await postMcp("tools/call", { name: "localmcp_info", arguments: { action: "check" } })).result.structuredContent;
    assert.equal(checkBody.upgradeInfo.latestVersion, "9.8.7");
    assert.equal(checkBody.upgradeInfo.hasUpdate, true);
    assert.equal(checkBody.upgradeInfo.updateMode, "full");
    assert.equal(checkBody.upgradeInfo.expectedBytes, fakeBinBytes.length);
    assert.deepEqual(checkBody.upgradeInfo.notes, ["English release notes"]);
    assert.deepEqual(checkBody.upgradeInfo.notesI18n.ja, ["日本語リリースノート"]);
    assert.equal(checkBody.upgradeInfo.autoUpdate, true);

    // Non-blocking info & computer_status reflect cached update without hitting mockSrv again
    const cachedStatus = (await postMcp("tools/call", { name: "localmcp_info", arguments: {} })).result.structuredContent;
    assert.equal(cachedStatus.action, "info");
    assert.equal(cachedStatus.upgradeInfo.latestVersion, "9.8.7");
    const csCached = (await postMcp("tools/call", { name: "computer_status", arguments: {} })).result.structuredContent;
    assert.equal(csCached.update.hasUpdate, true);
    assert.equal(csCached.update.latestVersion, "9.8.7");
    assert.deepEqual(csCached.update.notes, ["English release notes"]);

    // Disable auto_update via localmcp_info(configure)
    const disableRes = (
      await postMcp("tools/call", { name: "localmcp_info", arguments: { action: "configure", auto_update: false } })
    ).result.structuredContent;
    assert.equal(disableRes.configured, true);
    assert.equal(disableRes.autoUpdate, false);
    assert.equal(manager.settings.autoUpdate, false);
    assert.deepEqual(autoUpdateEvents, [false]);
    const persistedSettings = JSON.parse(await readFile(manager.settingsPath, "utf8"));
    assert.equal(persistedSettings.autoUpdate, false);

    // Silent background prepare is skipped when autoUpdate=false
    const silentSkip = await manager.prepareFullUpdateIfCompatible({ silent: true });
    assert.equal(silentSkip.mode, "skipped");
    assert.equal(silentSkip.reason, "auto_update_disabled");

    // Unforced apply is blocked when autoUpdate=false
    const blockedApply = (
      await postMcp("tools/call", { name: "localmcp_info", arguments: { action: "apply" } })
    ).result.structuredContent;
    assert.equal(blockedApply.ok, false);
    assert.equal(blockedApply.blocked, true);
    assert.equal(blockedApply.requiresForce, true);
    assert.equal(blockedApply.reason, "auto_update_disabled");

    // Re-enable auto_update, then modify disk src/ -> silent stage & unforced apply are blocked by local_code_modified guard
    await postMcp("tools/call", { name: "localmcp_info", arguments: { action: "configure", auto_update: true } });
    assert.equal(manager.settings.autoUpdate, true);
    await writeFile(
      path.join(appCopy, "src", "core", "protocol.js"),
      (await readFile(path.join(appCopy, "src", "core", "protocol.js"), "utf8")) + "\n// local custom patch\n"
    );
    const silentLocalSkip = await manager.prepareFullUpdateIfCompatible({ silent: true });
    assert.equal(silentLocalSkip.mode, "skipped");
    assert.equal(silentLocalSkip.reason, "local_code_modified");

    const blockedLocalApply = (
      await postMcp("tools/call", { name: "localmcp_info", arguments: { action: "apply" } })
    ).result.structuredContent;
    assert.equal(blockedLocalApply.ok, false);
    assert.equal(blockedLocalApply.blocked, true);
    assert.equal(blockedLocalApply.requiresForce, true);
    assert.equal(blockedLocalApply.reason, "local_code_modified_reload_required");
  } finally {
    await manager.dispose();
  }
});

test("localmcp_info(action='reload') preserves tunnel & port, refreshes localmcp-mesh, declares tools.listChanged, and pushes SSE notification", async (t) => {
  const tempRoot = await temporary(t);
  const appCopy = path.join(tempRoot, "app");
  const dataDir = path.join(tempRoot, "data");
  const fakeHome = path.join(tempRoot, "home");
  await mkdir(dataDir, { recursive: true });
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await cp(path.join(root, "src"), path.join(appCopy, "src"), { recursive: true });
  await cp(path.join(root, "package.json"), path.join(appCopy, "package.json"));
  await symlink(path.join(root, "node_modules"), path.join(appCopy, "node_modules"), process.platform === "win32" ? "junction" : "dir");

  const manager = new RuntimeManager(appCopy, {
    dataDir,
    homedir: fakeHome,
    isBundled: true,
    mode: "installed",
  });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({
    connectionMode: "tunnel",
    language: "zh",
    primarySkillDir: path.join(fakeHome, ".agents", "skills"),
    allowedRoots: [dataDir],
  });
  const port = await manager.pickFreePort();
  manager.sessionPort = port;
  manager.sessionSecret = manager.settings.persistedSecretKey;
  manager.publicOrigin = "https://reload-tunnel-preserved.trycloudflare.com";
  manager.phase = "connected";
  manager.writeSessionEnvFile(port, manager.sessionSecret);

  try {
    await manager.spawnBackend(manager.generation, port);
    const oldPid = manager.backendChild?.pid;
    assert.ok(oldPid);
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;
    const baseHeaders = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };

    // 1. initialize declares capabilities.tools.listChanged: true and returns Mcp-Session-Id
    const initRes = await fetch(mcpUrl, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "ReloadTester", version: "1.0.0", sessionId: "reload-sse-1" },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get("mcp-session-id");
    assert.ok(sid);
    const initJson = await initRes.json();
    assert.equal(initJson.result.capabilities?.tools?.listChanged, true);

    // Also verify modern server/discover declares listChanged: true
    const discoverRes = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "server/discover",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
      }),
    });
    assert.equal(discoverRes.status, 200);
    assert.equal((await discoverRes.json()).result.capabilities?.tools?.listChanged, true);

    // 2. GET /mcp without Mcp-Session-Id still returns 405; with valid Mcp-Session-Id opens SSE stream
    assert.equal((await fetch(mcpUrl, { headers: baseHeaders })).status, 405);
    const sseCtrl = new AbortController();
    t.after(() => sseCtrl.abort());
    const sseRes = await fetch(mcpUrl, {
      method: "GET",
      headers: {
        "x-secret-key": manager.sessionSecret,
        accept: "text/event-stream",
        "mcp-session-id": sid,
      },
      signal: sseCtrl.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(String(sseRes.headers.get("content-type") || "").includes("text/event-stream"));

    const sseNotifications = [];
    const sseReader = sseRes.body.pipeThrough(new TextDecoderStream()).getReader();
    const readSseLoop = (async () => {
      let buf = "";
      try {
        while (true) {
          const { value, done } = await sseReader.read();
          if (done) break;
          buf += value;
          const frames = buf.split(/\r?\n\r?\n/);
          buf = frames.pop() || "";
          for (const frame of frames) {
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith("data:")) {
                try {
                  sseNotifications.push(JSON.parse(line.slice(5).trim()));
                } catch {}
              }
            }
          }
        }
      } catch {}
    })();

    // 3. Modify disk src/ -> reloadRequired becomes true
    await writeFile(
      path.join(appCopy, "src", "tools", "system.js"),
      (await readFile(path.join(appCopy, "src", "tools", "system.js"), "utf8")) + "\n// hot reload marker\n"
    );
    const preReloadRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { ...baseHeaders, "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "localmcp_info", arguments: { action: "info" } } }),
    });
    const preReload = (await preReloadRes.json()).result.structuredContent;
    assert.equal(preReload.mcpRuntime.reloadRequired, true);
    assert.equal(preReload.mcpRuntime.callerIdentity.id, "ReloadTester:reload-sse-1");

    // 4. Call localmcp_info(action="reload") -> returns reloading: true immediately, sends notifications/tools/list_changed, restarts child on same port & tunnel, refreshes localmcp-mesh
    const reloadCallRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { ...baseHeaders, "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "localmcp_info", arguments: { action: "reload" } } }),
    });
    assert.equal(reloadCallRes.status, 200);
    const reloadBody = (await reloadCallRes.json()).result.structuredContent;
    assert.equal(reloadBody.ok, true);
    assert.equal(reloadBody.reloading, true);
    assert.equal(reloadBody.tunnelPreserved, true);
    assert.equal(reloadBody.connectorUrlUnchanged, true);
    assert.equal(reloadBody.port, port);

    // Wait for SSE notification and child process swap
    const deadline = Date.now() + 25000;
    let postReload = null;
    while (Date.now() < deadline) {
      await delay(150);
      if (manager.backendChild?.pid && manager.backendChild.pid !== oldPid && !manager.backendHotSwapping) {
        try {
          const r = await fetch(mcpUrl, {
            method: "POST",
            headers: { ...baseHeaders, "mcp-session-id": sid },
            body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "localmcp_info", arguments: { action: "info" } } }),
          });
          if (r.ok) {
            postReload = (await r.json()).result.structuredContent;
            if (postReload?.mcpRuntime?.reloadRequired === false) break;
          }
        } catch {}
      }
    }

    assert.ok(sseNotifications.some((n) => n.method === "notifications/tools/list_changed"), "SSE stream must receive notifications/tools/list_changed");
    assert.ok(postReload, "New backend should be reachable on the same port after reload");
    assert.notEqual(manager.backendChild?.pid, oldPid);
    assert.equal(postReload.mcpRuntime.reloadRequired, false);
    assert.equal(postReload.mcpRuntime.callerIdentity.id, "ReloadTester:reload-sse-1");
    assert.equal(manager.sessionPort, port);
    assert.equal(manager.publicOrigin, "https://reload-tunnel-preserved.trycloudflare.com");

    // Verify localmcp-mesh SKILL.md & agents/openai.yaml were refreshed
    const meshSkillMd = await readFile(path.join(fakeHome, ".agents", "skills", "localmcp-mesh", "SKILL.md"), "utf8");
    const meshYaml = await readFile(path.join(fakeHome, ".agents", "skills", "localmcp-mesh", "agents", "openai.yaml"), "utf8");
    assert.ok(meshSkillMd.includes("localmcp-mesh"));
    assert.ok(meshYaml.includes(`http://127.0.0.1:${port}/mcp`));

    sseCtrl.abort();
    await readSseLoop;
  } finally {
    await manager.dispose();
  }
});

test("desktop performance profile: hardware detection, GPU crash fallback guard, liteUiMode persistence, and zero-motion static invariants", async (t) => {
  const perfProfile = (await import("../desktop/perf-profile.cjs")).default;
  const { RuntimeManager } = (await import("../desktop/runtime-manager.cjs")).default;

  const capable = perfProfile.detectHardwareProfile({
    cpus: 16,
    totalmem: 24 * 1024 ** 3,
    env: { SESSIONNAME: "Console" },
    platform: "win32",
    gpuFallbackActive: false,
    gpuFeatureStatus: { gpu_compositing: "enabled" },
  });
  assert.equal(capable.autoLiteRecommended, false);
  assert.equal(capable.hardwareAccelerated, true);
  assert.deepEqual(capable.reasons, []);
  assert.equal(perfProfile.resolveEffectiveLiteMode("auto", capable), false);
  assert.equal(perfProfile.resolveEffectiveLiteMode("on", capable), true);
  assert.equal(perfProfile.resolveEffectiveLiteMode("off", capable), false);

  const lowCpuMemRdp = perfProfile.detectHardwareProfile({
    cpus: 4,
    totalmem: 8 * 1024 ** 3,
    env: { SESSIONNAME: "RDP-Tcp#2" },
    platform: "win32",
    gpuFallbackActive: false,
    gpuFeatureStatus: { gpu_compositing: "disabled_software" },
  });
  assert.equal(lowCpuMemRdp.autoLiteRecommended, true);
  assert.equal(lowCpuMemRdp.hardwareAccelerated, false);
  assert.deepEqual(lowCpuMemRdp.reasons, ["low_cpu", "low_mem", "rdp", "gpu_fallback"]);
  assert.equal(perfProfile.resolveEffectiveLiteMode("auto", lowCpuMemRdp), true);
  assert.equal(perfProfile.resolveEffectiveLiteMode("off", lowCpuMemRdp), false);

  const tmpDir = await temporary(t);
  const gpuStatePath = perfProfile.getGpuFallbackStatePath(tmpDir);
  const t0 = 1_700_000_000_000;
  assert.equal(perfProfile.readGpuFallbackState(gpuStatePath, t0).fallbackActive, false);
  const firstCrash = perfProfile.recordGpuCrash(gpuStatePath, { reason: "crashed" }, t0);
  assert.equal(firstCrash.fallbackActive, false);
  assert.equal(firstCrash.crashes.length, 1);
  const secondCrash = perfProfile.recordGpuCrash(gpuStatePath, { reason: "crashed" }, t0 + 5000);
  assert.equal(secondCrash.fallbackActive, true);
  assert.equal(perfProfile.readGpuFallbackState(gpuStatePath, t0 + 10000).fallbackActive, true);
  assert.equal(
    perfProfile.readGpuFallbackState(gpuStatePath, t0 + perfProfile.GPU_FALLBACK_EXPIRY_MS + 60_000).fallbackActive,
    false
  );
  perfProfile.clearGpuCrashState(gpuStatePath);
  assert.equal(perfProfile.readGpuFallbackState(gpuStatePath, t0 + 10000).fallbackActive, false);

  const rmDir = await temporary(t);
  const rm = new RuntimeManager(root, { bundledAppDir: root, dataDir: rmDir, mode: "dev" });
  rm.setPerformanceContext(capable);
  assert.equal(rm.getSnapshot().settings.liteUiMode, "auto");
  assert.equal(rm.getSnapshot().performance.liteEffective, false);
  rm.saveSettings({ liteUiMode: "on" });
  assert.equal(rm.getSnapshot().settings.liteUiMode, "on");
  assert.equal(rm.getSnapshot().performance.liteEffective, true);
  rm.setPerformanceContext(lowCpuMemRdp);
  rm.saveSettings({ liteUiMode: "auto" });
  assert.equal(rm.getSnapshot().performance.liteEffective, true);
  await rm.dispose();

  assert.equal(perfProfile.computeAdaptiveZoomFactor(880, 560), 1);
  assert.equal(perfProfile.computeAdaptiveZoomFactor(1280, 760), 1);
  assert.equal(perfProfile.computeAdaptiveZoomFactor(1920, 1032), 1);
  assert.equal(perfProfile.computeAdaptiveZoomFactor(2048, 1104), 1);
  assert.equal(perfProfile.computeAdaptiveZoomFactor(2560, 1392), 1.05);
  assert.equal(perfProfile.computeAdaptiveZoomFactor(3440, 1392), 1.05);
  assert.equal(perfProfile.computeAdaptiveZoomFactor(3840, 2112), 1.15);
  assert.deepEqual(perfProfile.normalizeWindowBounds({ x: 100.4, y: 50.6, width: 1024, height: 700 }), {
    x: 100,
    y: 51,
    width: 1024,
    height: 700,
  });
  assert.equal(perfProfile.normalizeWindowBounds({ x: 0, y: 0, width: 300, height: 200 }), null);

  const winStateDir = await temporary(t);
  const rmWin = new RuntimeManager(root, { bundledAppDir: root, dataDir: winStateDir, mode: "dev" });
  rmWin.saveSettings({
    windowMaximized: true,
    windowBounds: { x: 120, y: 80, width: 1100, height: 720 },
  });
  await rmWin.dispose();
  const rmWinReloaded = new RuntimeManager(root, { bundledAppDir: root, dataDir: winStateDir, mode: "dev" });
  assert.equal(rmWinReloaded.settings.windowMaximized, true);
  assert.deepEqual(rmWinReloaded.settings.windowBounds, { x: 120, y: 80, width: 1100, height: 720 });
  await rmWinReloaded.dispose();

  const mainSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.doesNotMatch(mainSrc, /^\s*app\.disableHardwareAcceleration\(\);/m);
  const startupSwitchIdx = mainSrc.indexOf("applyChromiumStartupSwitches(app,");
  const whenReadyIdx = mainSrc.indexOf("app.whenReady()");
  assert.ok(startupSwitchIdx > 0 && whenReadyIdx > startupSwitchIdx, "applyChromiumStartupSwitches must run before app.whenReady()");
  assert.doesNotMatch(mainSrc, /win\.on\(["']will-move["']/);
  assert.doesNotMatch(mainSrc, /hookWindowMessage\(0x0231/);
  assert.match(mainSrc, /win\.on\(["']maximize["']/);
  assert.match(mainSrc, /win\.on\(["']unmaximize["']/);
  assert.match(mainSrc, /win\.on\(["']moved["']/);
  assert.match(mainSrc, /setZoomFactor\(/);
  assert.match(mainSrc, /persistWindowState/);
  assert.match(perfProfile.DISABLED_CHROMIUM_FEATURES, /CalculateNativeWinOcclusion/);
  assert.match(mainSrc, /titleBarStyle:\s*isMac\s*\?\s*["']hiddenInset["']\s*:\s*["']hidden["']/);
  assert.match(mainSrc, /transparent:\s*false/);
  assert.match(mainSrc, /spellcheck:\s*false/);
  assert.match(mainSrc, /reclaimMemoryAfterWindowClosed/);
  assert.match(mainSrc, /child-process-gone/);

  const createSwitchStubApp = () => {
    const switches = [];
    let hwDisabled = false;
    return {
      switches,
      get hwDisabled() {
        return hwDisabled;
      },
      disableHardwareAcceleration() {
        hwDisabled = true;
      },
      commandLine: {
        appendSwitch(name, value) {
          switches.push(value === undefined ? [name] : [name, value]);
        },
      },
    };
  };

  const winDefaultApp = createSwitchStubApp();
  const winDefaultPerf = perfProfile.applyChromiumStartupSwitches(winDefaultApp, {
    userDataDir: tmpDir,
    env: {},
    platform: "win32",
  });
  assert.equal(winDefaultPerf.directCompositionDisabled, true);
  assert.equal(winDefaultApp.hwDisabled, false);
  assert.ok(winDefaultApp.switches.some(([k]) => k === "disable-direct-composition"));
  assert.ok(winDefaultApp.switches.some(([k]) => k === "enable-gpu-rasterization"));

  const winOverrideApp = createSwitchStubApp();
  const winOverridePerf = perfProfile.applyChromiumStartupSwitches(winOverrideApp, {
    userDataDir: tmpDir,
    env: { LOCAL_MCP_ENABLE_DIRECT_COMPOSITION: "1" },
    platform: "win32",
  });
  assert.equal(winOverridePerf.directCompositionDisabled, false);
  assert.equal(winOverrideApp.hwDisabled, false);
  assert.equal(winOverrideApp.switches.some(([k]) => k === "disable-direct-composition"), false);

  for (const nonWin of ["darwin", "linux"]) {
    const nonWinApp = createSwitchStubApp();
    const nonWinPerf = perfProfile.applyChromiumStartupSwitches(nonWinApp, {
      userDataDir: tmpDir,
      env: {},
      platform: nonWin,
    });
    assert.equal(nonWinPerf.directCompositionDisabled, false);
    assert.equal(nonWinApp.switches.some(([k]) => k === "disable-direct-composition"), false);
  }

  for (const rel of [
    "desktop/renderer-src/App.jsx",
    "desktop/renderer-src/QuickGuideModal.jsx",
    "desktop/renderer-src/components/ui/dialog.jsx",
  ]) {
    const src = await readFile(path.join(root, rel), "utf8");
    assert.doesNotMatch(src, /framer-motion/, `${rel} must not import framer-motion`);
    assert.doesNotMatch(src, /backdrop-blur/, `${rel} must not use backdrop-blur`);
  }

  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(
    appSrc,
    /state\.updateInfo\?\.hasUpdate[\s\S]{0,160}(?:localizedUpdateHighlights\.length\s*>\s*0|localizedNotes\.length\s*>\s*0)/
  );
  assert.match(appSrc, /function PerfHud/);
  assert.match(appSrc, /localmcp:perf-pause/);
  assert.match(appSrc, /classList\.toggle\(["']perf-hidden["'],\s*!visible\)/);
  const sessionClockBlock = appSrc.match(/const SessionClock = React\.memo\([\s\S]*?\n\}\);/)?.[0] || "";
  assert.ok(sessionClockBlock.length > 0, "SessionClock definition should exist");
  assert.match(sessionClockBlock, /perf-hidden/);
  assert.match(sessionClockBlock, /e\?\.detail\?\.visible/);
  assert.doesNotMatch(sessionClockBlock, /perf-paused|e\?\.detail\?\.paused/);
  assert.doesNotMatch(appSrc, /setProperty\(["']--sx["']/);

  const cssSrc = await readFile(path.join(root, "desktop", "renderer-src", "styles.css"), "utf8");
  assert.doesNotMatch(cssSrc, /#root\s*\{[^}]*app-region:\s*no-drag/s);
  assert.doesNotMatch(cssSrc, /\bwill-change\s*:/);
  assert.match(cssSrc, /\.win-dragbar\s*\{[^}]*order:\s*-1/s);
  assert.match(cssSrc, /--hg-core-size:\s*clamp\(/);
  assert.match(cssSrc, /\.hg-page-flow\s*\{/);

  const hotUpdater = (await import("../desktop/hot-updater.cjs")).default;
  const dupRoot = await temporary(t);
  const fakeLocalAppData = path.join(dupRoot, "Local");
  const fakeExeDir = path.join(fakeLocalAppData, "Programs", "LocalMCP");
  const fakeExe = path.join(fakeExeDir, "LocalMCP.exe");
  const fakeDesktop = path.join(dupRoot, "Desktop");
  const fakeStart = path.join(dupRoot, "StartMenu");
  await mkdir(fakeExeDir, { recursive: true });
  await mkdir(fakeDesktop, { recursive: true });
  await mkdir(fakeStart, { recursive: true });
  await writeFile(fakeExe, "stub", "utf8");
  const validLnk = path.join(fakeDesktop, "LocalMCP.lnk");
  const legacyLnk = path.join(fakeDesktop, "本地智控.lnk");
  const dupLnk = path.join(fakeDesktop, "本地智控 (2).lnk");
  const otherLnk = path.join(fakeDesktop, "OtherApp (2).lnk");
  await writeFile(validLnk, "valid", "utf8");
  await writeFile(legacyLnk, "legacy", "utf8");
  await writeFile(dupLnk, "dup-msi", "utf8");
  await writeFile(otherLnk, "other", "utf8");
  const fakeShell = {
    readShortcutLink(p) {
      if (p === validLnk || p === legacyLnk) return { target: fakeExe };
      if (p === dupLnk) return { target: "" };
      return { target: "C:\\Windows\\notepad.exe" };
    },
    writeShortcutLink(p) {
      return Boolean(p);
    },
  };
  const healRes = hotUpdater.healWindowsInstalledShortcuts({
    execPath: fakeExe,
    platform: "win32",
    env: { LOCALAPPDATA: fakeLocalAppData, USERPROFILE: dupRoot, APPDATA: dupRoot },
    shellApi: fakeShell,
    dirs: { userDesktopDir: fakeDesktop, userProgramsDir: fakeStart, publicDesktopDir: path.join(dupRoot, "PubD"), publicProgramsDir: path.join(dupRoot, "PubS") },
  });
  assert.equal(healRes.healed, true);
  assert.equal(healRes.removedDuplicates.includes(dupLnk), true);
  assert.equal(healRes.removedDuplicates.includes(legacyLnk), true);
  assert.equal(existsSync(dupLnk), false);
  assert.equal(existsSync(legacyLnk), false);
  assert.equal(existsSync(validLnk), true);
  assert.equal(existsSync(otherLnk), true);
});
