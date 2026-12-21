import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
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
import hotUpdater from "../../desktop/hot-updater.cjs";
import { createAgentHub } from "../../src/agents/hub.js";
import { createUiRouter } from "../../src/ui/api.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { resolveMinHotFromVersion } from "../pack-app-delta.mjs";
import { root, temporary, buildRawTestZipBuffer } from "./backend-test-helpers.mjs";

test("unified update state machine, compact release digest, emit-once agent notice, active-task restart guard, and justUpdated receipt", async (t) => {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const updateState = req("../../src/core/update-state.cjs");
  const hu = req("../../desktop/hot-updater.cjs");
  const { writeCachedUpdateState } = await import("../../src/core/updater-client.js");

  // 1. State machine derivation covers all 8 states cleanly
  assert.equal(updateState.deriveUpdateState({ policy: "disabled", hasUpdate: true, readyToApply: true }), "disabled");
  assert.equal(updateState.deriveUpdateState({ policy: "auto_hot_notify_restart", verifying: true, downloading: true }), "verifying");
  assert.equal(updateState.deriveUpdateState({ policy: "auto_hot_notify_restart", downloading: true, checking: true }), "downloading");
  assert.equal(updateState.deriveUpdateState({ policy: "auto_hot_notify_restart", checking: true }), "checking");
  assert.equal(updateState.deriveUpdateState({ policy: "auto_hot_notify_restart", hasUpdate: true, readyToApply: true }), "ready_to_restart");
  assert.equal(updateState.deriveUpdateState({ policy: "auto_hot_notify_restart", error: "network fail" }), "error");
  assert.equal(updateState.deriveUpdateState({ policy: "notify_only", hasUpdate: true }), "available");
  assert.equal(updateState.deriveUpdateState({ policy: "auto_hot_notify_restart" }), "idle");

  // 2. Release digest strips install scripts / tables / SHA-256 and caps highlights at 3 with urgency detection
  const messyBody = [
    "| Platform | Download | Notes |",
    "| :--- | :--- | :--- |",
    "| Windows | [Setup](https://example.com/a.msi) | x64 |",
    "",
    "```powershell",
    "irm https://example.com/install.ps1 | iex",
    "```",
    "",
    "<details><summary><b>English — Release Notes</b></summary>",
    "",
    "- **Security fix (CVE-2026-9999)**: prevent path escape in archive extractors.",
    "- Feature 2: add unified update state machine across Desktop, Web UI, and MCP.",
    "- Feature 3: add active task guard before restart.",
    "- Feature 4: extra bullet that must be truncated beyond 3 highlights.",
    "- Feature 5: another extra bullet.",
    "",
    "</details>",
    "",
    "### SHA-256 Checksums",
    "deadbeef LocalMCP.msi",
  ].join("\n");

  const digest = updateState.extractReleaseDigest({
    rawBody: messyBody,
    publishedAt: "2026-12-11T00:00:00Z",
    releaseUrl: "https://github.com/ssesweb/local-mcp/releases/tag/v9.9.9",
    uiLanguage: "en",
  });
  assert.equal(digest.urgency, "security");
  assert.equal(digest.highlights.length, 3);
  assert.ok(digest.summary.length > 0 && digest.summary.length <= 140);
  assert.ok(!digest.highlights.some((h) => h.includes("irm ") || h.includes("deadbeef") || h.includes("Feature 4")));
  assert.equal(digest.publishedAt, "2026-12-11T00:00:00Z");
  assert.equal(digest.releaseUrl, "https://github.com/ssesweb/local-mcp/releases/tag/v9.9.9");

  // 3. Emit-once triple gate, higher-version re-trigger, and hard mute / disabled guards
  const sandbox = await temporary(t);
  const config = createRuntimeConfig({
    cwd: sandbox,
    env: {
      SECRET_KEY: "update-notice-test-secret",
      CONNECTION_MODE: "local",
      LOCAL_CONTROL_ROOTS: sandbox,
      UI_LANGUAGE: "en",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const agentHub = createAgentHub({
    baseDir: config.state.artifactDir,
    defaultCwd: sandbox,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c) => path.resolve(c || sandbox),
    providers: new Map(),
  });
  t.after(() => agentHub.close?.());
  const registry = createToolRegistry({ config, auth, audit, agentHub });
  const authCtx = { kind: "secret-key", caller: { id: "codex:notice-test" } };

  const sampleFile = path.join(sandbox, "hello.txt");
  await writeFile(sampleFile, "exact-raw-file-body", "utf8");

  // No update cached -> zero _updateNotice
  const cleanRead = await registry.callTool({ params: { name: "read_file", arguments: { path: sampleFile } } }, authCtx);
  assert.equal(cleanRead.content.length, 1);
  assert.equal(cleanRead.content[0].text, "exact-raw-file-body");
  assert.equal(cleanRead.structuredContent._updateNotice, undefined);

  // Publish v9.1.0 available -> first tool call (read_file) emits _updateNotice once without altering content[0].text
  const curVer = config.state.version;
  writeCachedUpdateState(config.state.artifactDir, {
    currentVersion: curVer,
    latestVersion: "9.1.0",
    hasUpdate: true,
    readyToApply: false,
    updateMode: "full",
    summary: "Compact update summary",
    highlights: ["Highlight A", "Highlight B"],
    urgency: "normal",
    publishedAt: "2026-12-11T01:00:00Z",
    releaseUrl: "https://github.com/ssesweb/local-mcp/releases/tag/v9.1.0",
    checkedAt: new Date().toISOString(),
  });

  const firstRead = await registry.callTool({ params: { name: "read_file", arguments: { path: sampleFile } } }, authCtx);
  assert.equal(firstRead.content[0].text, "exact-raw-file-body");
  assert.equal(firstRead.content.length, 2);
  assert.match(firstRead.content[1].text, /9\.1\.0/);
  assert.equal(firstRead.structuredContent._updateNotice.version, "9.1.0");
  assert.equal(firstRead.structuredContent._updateNotice.state, "available");

  // Second tool call in same OR brand-new registry instance -> NEVER emits again for 9.1.0
  const secondStatus = await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx);
  assert.equal(secondStatus.structuredContent._updateNotice, undefined);
  assert.equal(secondStatus.structuredContent.update.lastNotifiedVersion, "9.1.0");

  const freshRegistry = createToolRegistry({ config, auth, audit, agentHub });
  const newSessionCall = await freshRegistry.callTool({ params: { name: "localmcp_info", arguments: { action: "info" } } }, authCtx);
  assert.equal(newSessionCall.structuredContent._updateNotice, undefined);

  // Remote publishes higher version 9.2.0 -> re-triggers exactly once
  writeCachedUpdateState(config.state.artifactDir, {
    currentVersion: curVer,
    latestVersion: "9.2.0",
    hasUpdate: true,
    readyToApply: true,
    updateMode: "full",
    summary: "Security hotfix 9.2.0",
    highlights: ["Security fix"],
    urgency: "security",
    publishedAt: "2026-12-11T02:00:00Z",
    releaseUrl: "https://github.com/ssesweb/local-mcp/releases/tag/v9.2.0",
    checkedAt: new Date().toISOString(),
  });
  const bumpStatus = await freshRegistry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx);
  assert.equal(bumpStatus.structuredContent._updateNotice.version, "9.2.0");
  assert.equal(bumpStatus.structuredContent._updateNotice.state, "ready_to_restart");
  assert.equal(bumpStatus.structuredContent._updateNotice.urgency, "security");

  const afterBump = await freshRegistry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx);
  assert.equal(afterBump.structuredContent._updateNotice, undefined);

  // Mute notify_agent_on_update=false -> higher version 9.3.0 must NOT trigger _updateNotice
  const mutedRes = (
    await freshRegistry.callTool(
      { params: { name: "localmcp_info", arguments: { action: "configure", notify_agent_on_update: false } } },
      authCtx
    )
  ).structuredContent;
  assert.equal(mutedRes.notifyAgentOnUpdate, false);

  writeCachedUpdateState(config.state.artifactDir, {
    currentVersion: curVer,
    latestVersion: "9.3.0",
    hasUpdate: true,
    readyToApply: false,
    updateMode: "full",
    summary: "Feature 9.3.0",
    highlights: ["Item 1"],
  });
  const mutedCheck = await freshRegistry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx);
  assert.equal(mutedCheck.structuredContent._updateNotice, undefined);

  // policy=disabled -> blocks unforced check/apply, hides update in status and /api/ui/update-status
  const disabledCfg = (
    await freshRegistry.callTool(
      { params: { name: "localmcp_info", arguments: { action: "configure", policy: "disabled", notify_agent_on_update: true } } },
      authCtx
    )
  ).structuredContent;
  assert.equal(disabledCfg.policy, "disabled");
  assert.equal(disabledCfg.state, "disabled");
  assert.equal(disabledCfg._updateNotice, undefined);

  const disabledCheck = (
    await freshRegistry.callTool({ params: { name: "localmcp_info", arguments: { action: "check" } } }, authCtx)
  ).structuredContent;
  assert.equal(disabledCheck.blocked, true);
  assert.equal(disabledCheck.reason, "updates_disabled");
  assert.equal(disabledCheck._updateNotice, undefined);

  // Re-enable to notify_only and verify /api/ui/update-status + /api/ui/bootstrap
  await freshRegistry.callTool(
    { params: { name: "localmcp_info", arguments: { action: "configure", policy: "notify_only" } } },
    authCtx
  );
  const { createUiRouter } = await import("../../src/ui/api.js");
  const uiRouter = createUiRouter({
    config,
    auth,
    audit,
    agentHub,
    homeDir: sandbox,
    dbPath: path.join(sandbox, "ui-cache.sqlite"),
  });
  t.after(() => uiRouter.close());
  const uiSrv = createHttpServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void uiRouter.handle(req, res, u);
  });
  await new Promise((r) => uiSrv.listen(0, "127.0.0.1", r));
  t.after(() => {
    uiSrv.closeAllConnections?.();
    uiSrv.close();
  });
  const uiOrigin = `http://127.0.0.1:${uiSrv.address().port}`;
  const updApiRes = await fetch(`${uiOrigin}/api/ui/update-status`);
  assert.equal(updApiRes.status, 200);
  const updApiJson = await updApiRes.json();
  assert.equal(updApiJson.ok, true);
  assert.equal(updApiJson.policy, "notify_only");
  assert.equal(updApiJson.state, "available");
  assert.equal(updApiJson.updateInfo.latestVersion, "9.3.0");

  // When policy is disabled, /api/ui/bootstrap and /api/ui/update-status both reflect disabled with hasUpdate=false
  await freshRegistry.callTool(
    { params: { name: "localmcp_info", arguments: { action: "configure", policy: "disabled" } } },
    authCtx
  );
  const disabledUiRes = await fetch(`${uiOrigin}/api/ui/update-status`);
  const disabledUiJson = await disabledUiRes.json();
  assert.equal(disabledUiJson.policy, "disabled");
  assert.equal(disabledUiJson.state, "disabled");
  assert.equal(disabledUiJson.updateInfo.hasUpdate, false);
  const disabledBootJson = await (await fetch(`${uiOrigin}/api/ui/bootstrap`)).json();
  assert.equal(disabledBootJson.updateStatus.state, "disabled");

  // 4. Active task protection & RuntimeManager verifying -> ready_to_restart + post-update justUpdated receipt
  const payloadBytes = Buffer.alloc(128 * 1024, 0x33);
  const payloadSha = createHash("sha256").update(payloadBytes).digest("hex");
  const assetName =
    process.platform === "darwin"
      ? "LocalMCP-9.9.1-mac-arm64.zip"
      : process.platform === "linux"
      ? "LocalMCP-9.9.1-linux-x64.AppImage"
      : "LocalMCP-9.9.1-win-x64.msi";
  let srvOrigin = "";
  const mockSrv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "9.9.1",
          releasedAt: "2026-12-11T05:00:00Z",
          notes: ["Fix active task restart protection", "Compact release summary"],
          releasePage: `${srvOrigin}/release`,
          downloads: {
            winSetup: `${srvOrigin}/LocalMCP-9.9.1-win-x64.msi`,
            macZip: `${srvOrigin}/LocalMCP-9.9.1-mac-arm64.zip`,
            linuxAppImage: `${srvOrigin}/LocalMCP-9.9.1-linux-x64.AppImage`,
            linuxArm64AppImage: `${srvOrigin}/LocalMCP-9.9.1-linux-x64.AppImage`,
            checksums: `${srvOrigin}/SHA256SUMS.txt`,
          },
        })
      );
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(
        `${payloadSha}  LocalMCP-9.9.1-win-x64.msi\n${payloadSha}  LocalMCP-9.9.1-mac-arm64.zip\n${payloadSha}  LocalMCP-9.9.1-linux-x64.AppImage\n`
      );
      return;
    }
    if (req.url === `/${assetName}`) {
      if (req.method === "HEAD") return res.writeHead(200, { "content-length": String(payloadBytes.length) }).end();
      return res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(payloadBytes.length) }).end(payloadBytes);
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
  t.after(() => {
    mockSrv.closeAllConnections?.();
    mockSrv.close();
  });
  srvOrigin = `http://127.0.0.1:${mockSrv.address().port}`;

  const desktopDataDir = path.join(sandbox, "desktop-rt");
  const manager = new RuntimeManager(root, {
    dataDir: desktopDataDir,
    isBundled: true,
    mode: "installed",
    updateSources: [`${srvOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
  });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({ connectionMode: "local", language: "en", allowedRoots: [desktopDataDir] });

  const observedStates = [];
  manager.on("state", (snap) => {
    if (snap?.updateState && observedStates[observedStates.length - 1] !== snap.updateState) {
      observedStates.push(snap.updateState);
    }
  });
  const applyEvents = [];
  manager.on("request-full-apply", (prep) => applyEvents.push(prep));

  try {
    const rtState = await manager.startSession();
    assert.equal(rtState.phase, "connected", rtState.errorMessage);
    const mcpUrl = `http://127.0.0.1:${rtState.sessionPort}/mcp`;
    const callDesktopMcp = async (name, args = {}) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result.structuredContent;
    };

    // Create a running task in real agent-hub/tasks/<id>/meta.json
    const activeHub = createAgentHub({
      baseDir: manager.artifactDir,
      defaultCwd: desktopDataDir,
      providers: new Map(),
    });
    const activeTask = activeHub.store.createTask({
      engine: "antigravity",
      targetAgent: "ag:11111111-1111-1111-1111-111111111111",
      status: "working",
      statusMessage: "Running background task",
    });

    const offPeak = new Date(2026, 11, 11, 3, 30, 0);
    const idleCheck = hu.isSafeIdleWindow({
      dataDir: desktopDataDir,
      startedAtMs: offPeak.getTime() - 20 * 60 * 1000,
      isWindowActive: false,
      now: offPeak,
    });
    assert.equal(idleCheck.safe, false);
    assert.equal(idleCheck.reason, "active_agent_task");
    assert.equal(idleCheck.activeTaskCount, 1);

    // Unforced apply downloads & verifies, transitions through verifying -> ready_to_restart, then defers restart!
    const deferredApply = await callDesktopMcp("localmcp_info", { action: "apply" });
    assert.equal(deferredApply.deferred, true);
    assert.equal(deferredApply.reason, "active_agent_tasks_running");
    assert.equal(deferredApply.state, "ready_to_restart");
    assert.equal(deferredApply.activeTaskCount, 1);
    assert.equal(applyEvents.length, 0);
    assert.ok(observedStates.includes("checking"));
    assert.ok(observedStates.includes("downloading"));
    assert.ok(observedStates.includes("verifying"));
    assert.ok(observedStates.includes("ready_to_restart"));

    // Mark task completed -> activeTaskCount drops to 0 and apply succeeds
    activeHub.store.updateTask(activeTask.taskId, { status: "completed" });
    const postCompleteApply = await callDesktopMcp("localmcp_info", { action: "apply" });
    assert.equal(postCompleteApply.ok, true);
    assert.equal(postCompleteApply.mode, "full-installer");
    for (let i = 0; i < 30 && applyEvents.length === 0; i += 1) await delay(50);
    assert.equal(applyEvents.length, 1);

    // Post-update marker & once-per-version justUpdated receipt
    hu.writePostUpdateMarker(desktopDataDir, {
      targetVersion: manager.appVersion,
      previousVersion: "0.2.5",
      summary: "Upgraded cleanly",
      highlights: ["Highlight 1", "Highlight 2"],
      releaseUrl: "https://github.com/ssesweb/local-mcp/releases/latest",
    });
    const marker = hu.consumePostUpdateMarker(desktopDataDir);
    assert.ok(marker);
    manager.recordPostUpdateSuccess(marker);

    const firstReceiptStatus = await callDesktopMcp("computer_status", {});
    assert.equal(firstReceiptStatus.update.justUpdated.version, manager.appVersion);
    assert.equal(firstReceiptStatus.update.justUpdated.previousVersion, "0.2.5");
    assert.deepEqual(firstReceiptStatus.update.justUpdated.highlights, ["Highlight 1", "Highlight 2"]);

    const secondReceiptStatus = await callDesktopMcp("computer_status", {});
    assert.equal(secondReceiptStatus.update.justUpdated, null);
  } finally {
    await manager.dispose();
  }
});

test("downloadAndPrepareUpdate single-flight lock prevents dual-stream progress regression and mid-stream checkForUpdates clobbering", async t => {
  const dataDir = await temporary(t);
  const totalBytes = 256 * 1024;
  const payload = Buffer.alloc(totalBytes, 0x5a);
  const validSha = createHash("sha256").update(payload).digest("hex");
  const assetName =
    process.platform === "darwin"
      ? "LocalMCP-9.9.10-mac-arm64.zip"
      : process.platform === "linux"
      ? "LocalMCP-9.9.10-linux-x64.AppImage"
      : "LocalMCP-9.9.10-win-x64.msi";

  let srvOrigin = "";
  let installerGetCount = 0;
  let midStreamCheckStarted = false;
  let midStreamCheckPromise = null;
  let midStreamSilentPrepPromise = null;
  let managerRef = null;

  const srv = createHttpServer(async (req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "9.9.10",
          notes: ["Single-flight update download test"],
          notesI18n: { zh: ["并发锁测试"], en: ["Single-flight test"], ja: ["同時実行ロック試験"] },
          releasePage: `${srvOrigin}/release`,
          downloads: {
            winSetup: `${srvOrigin}/LocalMCP-9.9.10-win-x64.msi`,
            macZip: `${srvOrigin}/LocalMCP-9.9.10-mac-arm64.zip`,
            linuxAppImage: `${srvOrigin}/LocalMCP-9.9.10-linux-x64.AppImage`,
            linuxArm64AppImage: `${srvOrigin}/LocalMCP-9.9.10-linux-x64.AppImage`,
            checksums: `${srvOrigin}/SHA256SUMS.txt`,
          },
        })
      );
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(
        `${validSha}  LocalMCP-9.9.10-win-x64.msi\n${validSha}  LocalMCP-9.9.10-mac-arm64.zip\n${validSha}  LocalMCP-9.9.10-linux-x64.AppImage\n`
      );
      return;
    }
    if (req.url === `/${assetName}`) {
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": String(payload.length) }).end();
        return;
      }
      installerGetCount += 1;
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(payload.length),
        "accept-ranges": "bytes",
        etag: '"single-flight-v1"',
      });
      const chunkSize = 32 * 1024;
      for (let off = 0; off < payload.length; off += chunkSize) {
        if (res.destroyed) return;
        res.write(payload.subarray(off, Math.min(payload.length, off + chunkSize)));
        if (off >= chunkSize && !midStreamCheckStarted && managerRef) {
          midStreamCheckStarted = true;
          midStreamCheckPromise = managerRef.checkForUpdates({ silent: true });
          midStreamSilentPrepPromise = managerRef.prepareFullUpdateIfCompatible({ silent: true });
        }
        await delay(20);
      }
      res.end();
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv.closeAllConnections?.();
    srv.close();
  });
  srvOrigin = `http://127.0.0.1:${srv.address().port}`;

  const manager = new RuntimeManager(root, {
    dataDir,
    isBundled: true,
    mode: "installed",
    updateSources: [`${srvOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
  });
  managerRef = manager;
  t.after(() => manager.dispose());

  const observedBytes = [];
  const observedPct = [];
  manager.on("state", (snap) => {
    const info = snap?.updateInfo;
    if (info?.downloading) {
      observedBytes.push(Number(info.downloadedBytes) || 0);
      observedPct.push(Number(info.downloadProgress) || 0);
    }
  });

  await manager.checkForUpdates({ silent: false });
  const p1 = manager.downloadAndPrepareUpdate();
  const p2 = manager.downloadAndPrepareUpdate();
  assert.equal(p1, p2, "concurrent downloadAndPrepareUpdate calls must reuse single-flight promise");

  await delay(30);
  const p3 = manager.downloadAndPrepareUpdate();
  assert.equal(p3, p1, "mid-flight downloadAndPrepareUpdate call must reuse active promise");

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(r1.sha256, validSha);
  assert.equal(r2.installerPath, r1.installerPath);
  assert.equal(installerGetCount, 1, "must open exactly one HTTP download stream");

  assert.ok(midStreamCheckStarted, "expected mid-stream checkForUpdates trigger");
  await midStreamCheckPromise;
  const silentPrepRes = await midStreamSilentPrepPromise;
  assert.equal(silentPrepRes.mode, "skipped");
  assert.equal(silentPrepRes.reason, "download_in_progress");

  assert.ok(observedBytes.length >= 2, "expected multiple download progress snapshots");
  for (let i = 1; i < observedBytes.length; i += 1) {
    assert.ok(
      observedBytes[i] >= observedBytes[i - 1],
      `downloadedBytes regressed from ${observedBytes[i - 1]} to ${observedBytes[i]}`
    );
    assert.ok(
      observedPct[i] >= observedPct[i - 1],
      `downloadProgress regressed from ${observedPct[i - 1]}% to ${observedPct[i]}%`
    );
  }
  assert.equal(manager.isDownloadActive(), false);
  assert.equal(manager.updateInfo.readyToApply, true);
});

test("cancelUpdateDownload immediately aborts active stream and retry sleep, resets state cleanly, and retains .part for resume", async t => {
  const dataDir = await temporary(t);
  const totalBytes = 256 * 1024;
  const payload = Buffer.alloc(totalBytes, 0x6b);
  const validSha = createHash("sha256").update(payload).digest("hex");
  const assetName =
    process.platform === "darwin"
      ? "LocalMCP-9.9.11-mac-arm64.zip"
      : process.platform === "linux"
      ? "LocalMCP-9.9.11-linux-x64.AppImage"
      : "LocalMCP-9.9.11-win-x64.msi";

  let srvOrigin = "";
  let mode = "pause_after_64k";
  let signalPauseReached = null;
  const pauseReached = new Promise((resolve) => {
    signalPauseReached = resolve;
  });
  let releasePausedReq = null;
  const observedRanges = [];

  const srv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "9.9.11",
          notes: ["Cancel & resume test"],
          notesI18n: { zh: ["取消续传测试"], en: ["Cancel resume test"], ja: ["キャンセル再開試験"] },
          releasePage: `${srvOrigin}/release`,
          downloads: {
            winSetup: `${srvOrigin}/LocalMCP-9.9.11-win-x64.msi`,
            macZip: `${srvOrigin}/LocalMCP-9.9.11-mac-arm64.zip`,
            linuxAppImage: `${srvOrigin}/LocalMCP-9.9.11-linux-x64.AppImage`,
            linuxArm64AppImage: `${srvOrigin}/LocalMCP-9.9.11-linux-x64.AppImage`,
            checksums: `${srvOrigin}/SHA256SUMS.txt`,
          },
        })
      );
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(
        `${validSha}  LocalMCP-9.9.11-win-x64.msi\n${validSha}  LocalMCP-9.9.11-mac-arm64.zip\n${validSha}  LocalMCP-9.9.11-linux-x64.AppImage\n`
      );
      return;
    }
    if (req.url === `/${assetName}`) {
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": String(payload.length) }).end();
        return;
      }
      const rangeHeader = String(req.headers.range || "");
      observedRanges.push(rangeHeader);
      const m = rangeHeader.match(/^bytes=(\d+)-$/);
      const start = m ? Number(m[1]) : 0;

      if (mode === "pause_after_64k") {
        res.writeHead(start > 0 ? 206 : 200, {
          "content-type": "application/octet-stream",
          ...(start > 0
            ? {
                "content-length": String(payload.length - start),
                "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
              }
            : { "content-length": String(payload.length) }),
          "accept-ranges": "bytes",
          etag: '"cancel-etag-v1"',
        });
        res.write(payload.subarray(start, Math.min(payload.length, start + 64 * 1024)));
        signalPauseReached?.();
        releasePausedReq = () => {
          try {
            res.destroy();
          } catch {}
        };
        req.on("close", () => {
          releasePausedReq = null;
        });
        return;
      }

      if (mode === "drop_for_retry") {
        res.writeHead(start > 0 ? 206 : 200, {
          "content-type": "application/octet-stream",
          ...(start > 0
            ? {
                "content-length": String(payload.length - start),
                "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
              }
            : { "content-length": String(payload.length) }),
          "accept-ranges": "bytes",
          etag: '"cancel-etag-v1"',
        });
        res.write(payload.subarray(start, Math.min(payload.length, start + 32 * 1024)));
        setTimeout(() => res.destroy(), 15);
        return;
      }

      if (start > 0) {
        const slice = payload.subarray(start);
        res.writeHead(206, {
          "content-type": "application/octet-stream",
          "content-length": String(slice.length),
          "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
          "accept-ranges": "bytes",
          etag: '"cancel-etag-v1"',
        });
        res.end(slice);
        return;
      }

      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(payload.length),
        "accept-ranges": "bytes",
        etag: '"cancel-etag-v1"',
      });
      res.end(payload);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    releasePausedReq?.();
    srv.closeAllConnections?.();
    srv.close();
  });
  srvOrigin = `http://127.0.0.1:${srv.address().port}`;

  const manager = new RuntimeManager(root, {
    dataDir,
    isBundled: true,
    mode: "installed",
    updateSources: [`${srvOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
    downloadRetryDelaysMs: [15000],
  });
  t.after(() => manager.dispose());

  // Idle cancel is safe and idempotent
  const idleCancel = manager.cancelUpdateDownload();
  assert.equal(idleCancel.ok, true);
  assert.equal(idleCancel.cancelled, false);

  await manager.checkForUpdates({ silent: false });
  const destPath = path.join(manager.downloadsDir, assetName);
  const partPath = `${destPath}.part`;
  const metaPath = `${destPath}.part.meta.json`;

  // 1. Cancel mid-stream after >= 64KB written
  const dl1 = manager.downloadAndPrepareUpdate();
  await pauseReached;
  for (let i = 0; i < 40 && (!existsSync(partPath) || (await stat(partPath)).size < 64 * 1024); i++) {
    await delay(15);
  }

  let postCancelBadWrite = false;
  let recordingPostCancel = false;
  manager.on("state", (snap) => {
    if (!recordingPostCancel) return;
    const info = snap?.updateInfo;
    if (info?.downloading || info?.retrying || info?.verifying || info?.error) {
      postCancelBadWrite = true;
    }
  });

  const cancelRes = manager.cancelUpdateDownload();
  recordingPostCancel = true;
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.cancelled, true);
  assert.equal(manager.updateInfo.downloading, false);
  assert.equal(manager.updateInfo.retrying, false);
  assert.equal(manager.updateInfo.verifying, false);
  assert.equal(manager.updateInfo.error, "");
  assert.equal(manager.updateInfo.downloadProgress, 0);
  assert.equal(manager.updateInfo.downloadedBytes, 0);
  assert.equal(manager.getSnapshot().updateState, "available");

  const dl1Res = await dl1;
  assert.equal(dl1Res.ok, false);
  assert.equal(dl1Res.cancelled, true);
  await delay(40);
  assert.equal(postCancelBadWrite, false, "cancelled stream must not write stale state or error");
  assert.equal(existsSync(partPath), true, ".part file must be retained after cancel");
  assert.equal(existsSync(metaPath), true, ".part.meta.json must be retained after cancel");
  assert.equal(existsSync(destPath), false);
  const partSizeAfterCancel1 = (await stat(partPath)).size;
  assert.ok(partSizeAfterCancel1 >= 64 * 1024 && partSizeAfterCancel1 < payload.length);

  // 2. Cancel during 15s retry backoff sleep interrupts immediately
  mode = "drop_for_retry";
  recordingPostCancel = false;
  let sawRetryingResolve = null;
  const sawRetrying = new Promise((resolve) => {
    sawRetryingResolve = resolve;
  });
  const onRetryState = (snap) => {
    if (snap?.updateInfo?.retrying) {
      sawRetryingResolve?.();
    }
  };
  manager.on("state", onRetryState);
  const dl2 = manager.downloadAndPrepareUpdate();
  await sawRetrying;
  manager.off("state", onRetryState);

  const t0 = Date.now();
  const cancelRetryRes = manager.cancelUpdateDownload();
  const dl2Res = await dl2;
  const cancelElapsedMs = Date.now() - t0;
  assert.equal(cancelRetryRes.cancelled, true);
  assert.equal(dl2Res.cancelled, true);
  assert.ok(cancelElapsedMs < 2000, `retry sleep cancel took too long: ${cancelElapsedMs}ms`);
  assert.equal(manager.updateInfo.retrying, false);
  assert.equal(manager.updateInfo.downloading, false);
  assert.equal(manager.updateInfo.error, "");
  assert.equal(existsSync(partPath), true);
  const partSizeAfterCancel2 = (await stat(partPath)).size;
  assert.ok(partSizeAfterCancel2 >= partSizeAfterCancel1);

  // 3. Cancel immediately followed by new download cleanly hands off via prevSettled and completes via Range 206
  mode = "pause_after_64k";
  const dlQuickCancel = manager.downloadAndPrepareUpdate();
  await delay(20);
  assert.equal(manager.cancelUpdateDownload().cancelled, true);
  mode = "serve_rest";
  const dl3Res = await manager.downloadAndPrepareUpdate();
  const quickCancelRes = await dlQuickCancel;
  assert.equal(quickCancelRes.cancelled, true);
  assert.equal(dl3Res.ok, true);
  assert.equal(dl3Res.sha256, validSha);
  const lastRangeMatch = String(observedRanges[observedRanges.length - 1] || "").match(/^bytes=(\d+)-$/);
  assert.ok(lastRangeMatch && Number(lastRangeMatch[1]) >= partSizeAfterCancel2);
  const finalBuf = await readFile(dl3Res.installerPath);
  assert.ok(finalBuf.equals(payload));
  assert.equal(existsSync(partPath), false);
  assert.equal(existsSync(metaPath), false);

  // 4. Desktop IPC, preload, and About UI contracts for cancelUpdateDownload and 262px grid alignment
  const preloadSrc = await readFile(path.join(root, "desktop", "preload.cjs"), "utf8");
  const mainSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  const appJsxSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.ok(preloadSrc.includes("cancelUpdateDownload"));
  assert.ok(mainSrc.includes('case "cancelUpdateDownload"'));
  assert.ok(mainSrc.includes("if (prep?.cancelled)"));
  assert.ok(mainSrc.includes("this.runtime.isDownloadActive()"));
  assert.ok(appJsxSrc.includes("cancelUpdateDownload"));
  assert.ok(appJsxSrc.includes("dCopy.about.cancelDownloadBtn"));
  assert.ok(appJsxSrc.includes("if (res?.cancelled)"));
  assert.ok(appJsxSrc.includes("flex shrink-0 items-center gap-1.5"));
});

test("macOS in-process pre-staging rejects escaping symlinks/failed smoke without exiting, POSIX script syntax passes, and apply mutex blocks concurrent re-entry", async (t) => {
  const dir = await temporary(t);
  const outsideDir = await temporary(t);
  await writeFile(path.join(outsideDir, "secret.txt"), "do-not-escape", "utf8");

  // 1. assertNoEscapingSymlinks + prestageMacZipUpdate
  const fakeZip = path.join(dir, "LocalMCP-9.9.9-mac-arm64.zip");
  await writeFile(fakeZip, "PK-stub", "utf8");
  const stageGood = path.join(dir, "stage-good");
  const populateApp = async (targetDir, { withEscapingLink = false } = {}) => {
    const appDir = path.join(targetDir, "LocalMCP.app");
    await mkdir(path.join(appDir, "Contents", "MacOS"), { recursive: true });
    await mkdir(path.join(appDir, "Contents", "Resources", "app", "desktop"), { recursive: true });
    await writeFile(path.join(appDir, "Contents", "MacOS", "LocalMCP"), "#!/bin/sh\necho MCP_DESKTOP_SMOKE_OK:{\"version\":\"9.9.9\"}\n", "utf8");
    await writeFile(path.join(appDir, "Contents", "Resources", "app", "desktop", "main.cjs"), "// main\n", "utf8");
    if (withEscapingLink) {
      const linkDest = path.join(appDir, "Contents", "Resources", "escape-link");
      await symlink(outsideDir, linkDest, process.platform === "win32" ? "junction" : "dir");
    }
  };

  let xattrCalled = false;
  let smokeCalled = false;
  const goodRes = await hotUpdater.prestageMacZipUpdate({
    zipPath: fakeZip,
    stageDir: stageGood,
    execFileFn: async (bin, args) => {
      if (bin === "zipinfo") return { stdout: "LocalMCP.app/Contents/MacOS/LocalMCP\n" };
      if (bin === "/usr/bin/ditto") {
        await populateApp(args[args.length - 1], { withEscapingLink: false });
        return { stdout: "" };
      }
      if (bin === "/usr/bin/xattr") {
        xattrCalled = true;
        return { stdout: "" };
      }
      return { stdout: "" };
    },
    smokeCheckFn: async (appPath) => {
      smokeCalled = true;
      assert.ok(appPath.endsWith("LocalMCP.app"));
    },
  });
  assert.equal(goodRes.ok, true);
  assert.equal(xattrCalled, true);
  assert.equal(smokeCalled, true);
  assert.ok(existsSync(path.join(goodRes.stagedAppBundlePath, "Contents", "Resources", "app", "desktop", "main.cjs")));

  // Escaping symlink/junction must fail and clean staging dir
  const stageEscape = path.join(dir, "stage-escape");
  await assert.rejects(
    () =>
      hotUpdater.prestageMacZipUpdate({
        zipPath: fakeZip,
        stageDir: stageEscape,
        execFileFn: async (bin, args) => {
          if (bin === "zipinfo") return { stdout: "" };
          if (bin === "/usr/bin/ditto") {
            await populateApp(args[args.length - 1], { withEscapingLink: true });
          }
          return { stdout: "" };
        },
        smokeCheckFn: async () => {},
      }),
    /mac_invalid_bundle_or_symlink/
  );
  assert.equal(existsSync(stageEscape), false, "failed pre-staging must clean up staging folder");

  // 2. RuntimeManager keeps running on failed pre-staging, writes desktop-main.log + updateInfo.error, and preserves readyToApply=false
  let prestageShouldFail = true;
  let fakeZipBytes = Buffer.from("mac-update-zip-payload");
  let fakeZipSha = createHash("sha256").update(fakeZipBytes).digest("hex");
  const srv = createHttpServer((req, res) => {
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${fakeZipSha}  LocalMCP-9.9.9-mac-arm64.zip\n`);
      return;
    }
    res.writeHead(200, {
      "content-type": "application/zip",
      "content-length": String(fakeZipBytes.length),
    });
    res.end(fakeZipBytes);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => srv.close(() => resolve())));
  const srvOrigin = `http://127.0.0.1:${srv.address().port}`;

  const rtDir = path.join(dir, "rt-data");
  const mgr = new RuntimeManager(root, {
    dataDir: rtDir,
    enableMacPrestage: true,
    prestageMacZipFn: async ({ stageDir }) => {
      assert.equal(mgr.updateInfo.verifying, true, "verifying must remain true during in-process pre-staging");
      assert.equal(mgr.updateInfo.readyToApply, false, "readyToApply must stay false until pre-staging finishes");
      if (prestageShouldFail) {
        throw new Error("mac_pre_swap_smoke_failed: exit=1");
      }
      await populateApp(stageDir);
      return { ok: true, stageDir, stagedAppBundlePath: path.join(stageDir, "LocalMCP.app") };
    },
  });
  mgr.getTrustedReleaseHostRegex = () => /^http:\/\/127\.0\.0\.1:\d+\//;
  mgr.updateInfo = {
    ...mgr.updateInfo,
    hasUpdate: true,
    latestVersion: "9.9.9",
    updateMode: "full",
    expectedBytes: fakeZipBytes.length,
    downloadUrl: `${srvOrigin}/LocalMCP-9.9.9-mac-arm64.zip`,
    checksumsUrl: `${srvOrigin}/SHA256SUMS.txt`,
    sha256Map: { "LocalMCP-9.9.9-mac-arm64.zip": fakeZipSha },
  };
  try {
    await assert.rejects(() => mgr.downloadAndPrepareUpdate({ force: true }), /mac_pre_swap_smoke_failed/);
    assert.equal(mgr.disposed, false, "pre-staging failure must never shut down running app");
    assert.equal(mgr.updateInfo.readyToApply, false);
    assert.equal(mgr.updateInfo.verifying, false);
    assert.match(mgr.updateInfo.error, /mac_pre_swap_smoke_failed/);
    const mainLog = await readFile(mgr.mainLogPath, "utf8");
    assert.match(mainLog, /mac_pre_swap_smoke_failed/);

    prestageShouldFail = false;
    const okPrep = await mgr.downloadAndPrepareUpdate({ force: true });
    assert.equal(okPrep.ok, true);
    assert.equal(mgr.updateInfo.readyToApply, true);
    assert.ok(okPrep.stagedAppBundlePath.endsWith("LocalMCP.app"));
    assert.equal(mgr.updateInfo.stagedAppBundlePath, okPrep.stagedAppBundlePath);
  } finally {
    await mgr.dispose();
  }

  // 3. Re-entrancy mutex blocks concurrent invocation during async SHA-256 / launch window
  const mutexState = { _applyingUpdate: false };
  let launchCount = 0;
  const pA = hotUpdater.applyPreparedFullUpdateLocked(mutexState, async (markLaunched) => {
    await delay(40);
    markLaunched();
    launchCount += 1;
    return { ok: true, launchedInstaller: true };
  });
  const pB = hotUpdater.applyPreparedFullUpdateLocked(mutexState, async () => {
    launchCount += 1;
    return { ok: true, launchedInstaller: true };
  });
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, false);
  assert.equal(resB.skipped, true);
  assert.equal(resB.reason, "apply_in_progress");
  assert.equal(launchCount, 1);
  assert.equal(mutexState._applyingUpdate, true, "lock must persist once detached updater spawned until exit");

  const errState = { _applyingUpdate: false };
  await assert.rejects(
    () =>
      hotUpdater.applyPreparedFullUpdateLocked(errState, async () => {
        throw new Error("sha256_mismatch");
      }),
    /sha256_mismatch/
  );
  assert.equal(errState._applyingUpdate, false, "pre-launch failure must release lock cleanly");

  // 4. All 4 macOS updater scripts & install.sh must have zero Bashisms; real sh -n and POSIX script swap/rollback
  const macScript = hotUpdater.buildMacSilentUpdateScript();
  assert.ok(macScript.includes("mac-updater.log"));
  assert.match(macScript, /-print0(?:\s+2>\/dev\/null)?\s+\|\s+\/usr\/bin\/perl/);
  assert.doesNotMatch(macScript, /(?:^|[^=])(?:<\(|>\()|(?:^|\s)\[\[(?:\s|$)/);
  assert.doesNotMatch(await readFile(path.join(root, "scripts", "install.sh"), "utf8"), /(?:^|[^=])(?:<\(|>\()/);
});

test("10x Windows O(1) swap, App-Layer ABI delta, pre-staging, and foreground vs silent feedback", async (t) => {
  const dir = await temporary(t);
  const { getUiCopy } = await import("../../src/ui/copy.js");

  // 1. Trilingual fast swap copy & Goal 3 UI cutover overlay/progress assertions
  for (const locale of ["zh", "en", "ja"]) {
    const dCopy = getUiCopy(locale).desktop;
    assert.ok(dCopy.updateSystemNotice.startingBody.includes("2"));
    assert.doesNotMatch(dCopy.updateSystemNotice.startingBody, /30|60/);
    assert.ok(dCopy.about.precheckStatus);
    assert.ok(dCopy.about.applyingOverlayTitle.includes("{ver}"));
    assert.ok(dCopy.about.applyingOverlayHotTitle.includes("{ver}"));
    assert.ok(dCopy.about.cutoverMiniWindowTitle.includes("{ver}"));
    assert.ok(dCopy.about.postUpdateArrivedToast.includes("{ver}"));
  }
  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /data-cutover-overlay="true"/);
  assert.match(appSrc, /hg-progress-indeterminate/);
  assert.match(appSrc, /postUpdateArrivedToast/);

  // 2. MSI foreground (/qb-!) vs silent (/qn) + Windows fast updater overlay toggle
  const winSilentScript = hotUpdater.buildWindowsSilentUpdateScript();
  assert.ok(winSilentScript.includes("'/qb-!'") && winSilentScript.includes("'/qn'"));
  assert.ok(winSilentScript.includes("REINSTALLMODE=amus"));

  const spawnedCalls = [];
  const fakeSpawn = (cmd, args, opts) => {
    spawnedCalls.push({ cmd, args, opts });
    return { unref() {} };
  };
  const fgMsiRes = hotUpdater.launchWindowsSilentInstaller({
    installerPath: path.join(dir, "test.msi"),
    targetVersion: "9.9.5",
    forceSilent: false,
    relaunchArgs: ["--show-window"],
    env: { LOCALAPPDATA: path.join(dir, "LocalApp") },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(spawnedCalls[0].opts.env.__MCP_UPD_SILENT, "0");
  assert.ok(existsSync(fgMsiRes.scriptPath));

  const bgMsiRes = hotUpdater.launchWindowsSilentInstaller({
    installerPath: path.join(dir, "test.msi"),
    targetVersion: "9.9.5",
    forceSilent: true,
    relaunchArgs: ["--silent"],
    env: { LOCALAPPDATA: path.join(dir, "LocalApp") },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(spawnedCalls[1].opts.env.__MCP_UPD_SILENT, "1");
  assert.ok(existsSync(bgMsiRes.scriptPath));

  const fastInstDir = path.join(dir, "LocalAppFast", "Programs", "LocalMCP");
  await mkdir(path.join(fastInstDir, "resources", "app", "desktop"), { recursive: true });
  await writeFile(path.join(fastInstDir, "LocalMCP.exe"), "old-exe");
  await writeFile(path.join(fastInstDir, "resources", "app", "package.json"), JSON.stringify({ version: "0.2.8" }));
  await writeFile(path.join(fastInstDir, "resources", "app", "desktop", "main.cjs"), "// old");

  const fgFast = hotUpdater.launchWindowsFastUpdater({
    swapMode: "installed_zip",
    installDir: fastInstDir,
    stagedRoot: path.join(dir, "LocalAppFast", "Programs", ".LocalMCP-stage-9.9.5"),
    targetVersion: "9.9.5",
    forceSilent: false,
    overlayText: "LocalMCP · Launching v9.9.5...",
    env: { LOCALAPPDATA: path.join(dir, "LocalAppFast") },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.ok(fgFast.overlayScriptPath && existsSync(fgFast.overlayScriptPath), "Foreground update should stage WinForms overlay");
  assert.equal(spawnedCalls[2].opts.env.__MCP_UPD_SILENT, "0");
  assert.equal(spawnedCalls[2].opts.env.__MCP_UPD_UI_TEXT, "LocalMCP · Launching v9.9.5...");

  const bgFast = hotUpdater.launchWindowsFastUpdater({
    swapMode: "installed_zip",
    installDir: fastInstDir,
    stagedRoot: path.join(dir, "LocalAppFast", "Programs", ".LocalMCP-stage-9.9.5"),
    targetVersion: "9.9.5",
    forceSilent: true,
    env: { LOCALAPPDATA: path.join(dir, "LocalAppFast") },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(bgFast.overlayScriptPath, "", "Silent background update must NOT create overlay window");
  assert.equal(spawnedCalls[3].opts.env.__MCP_UPD_SILENT, "1");

  // 3. macOS JXA HUD & single-instance open (avoid -n after old exit)
  const macScript = hotUpdater.buildMacSilentUpdateScript();
  const macRelaunchScript = hotUpdater.buildMacAppRelaunchScript();
  const macDmgScript = hotUpdater.buildMacMoveFromDmgScript();
  for (const s of [macScript, macRelaunchScript]) {
    assert.ok(s.includes("NSApplicationActivationPolicyAccessory"));
    assert.ok(s.includes("NSVisualEffectView"));
    assert.ok(s.includes("NSAppearanceNameAqua"));
    assert.ok(s.includes("NSBoxCustom"));
    assert.ok(s.includes("rgba(223, 176, 83, 1)"));
    assert.ok(s.includes("rgba(212, 155, 53, 1)"));
    assert.ok(s.includes("if [ \"$HUD_SILENT\" = \"1\" ]"));
    assert.ok(s.includes("/usr/bin/open -g -j -a"));
    assert.ok(s.includes("OLD_ALIVE"));
  }
  const mainCjsSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.ok(mainCjsSrc.includes("const themeMode = this.isEffectiveDark() ? \"dark\" : \"light\";"));
  assert.ok(mainCjsSrc.includes("theme: this.isEffectiveDark() ? \"dark\" : \"light\","));
  assert.ok(macScript.includes("app_delta"));
  assert.ok(macDmgScript.includes("OLD_ALIVE"));

  // 4. Real Windows same-volume O(1) swap & cleanupStaleLkgArtifacts execution
  if (process.platform === "win32") {
    const swapParent = path.join(dir, "RealLocalApp", "Programs");
    const liveDir = path.join(swapParent, "LocalMCP");
    const stagedDir = path.join(swapParent, ".LocalMCP-stage-9.9.6");
    await mkdir(path.join(liveDir, "resources", "app", "desktop"), { recursive: true });
    await writeFile(path.join(liveDir, "LocalMCP.exe"), "old-bin");
    await writeFile(path.join(liveDir, "resources", "app", "package.json"), JSON.stringify({ version: "0.2.8" }));
    await writeFile(path.join(liveDir, "resources", "app", "desktop", "main.cjs"), "// old");

    await mkdir(path.join(stagedDir, "resources", "app", "desktop"), { recursive: true });
    await writeFile(path.join(stagedDir, "LocalMCP.exe"), "new-bin-v996");
    await writeFile(path.join(stagedDir, "resources", "app", "package.json"), JSON.stringify({ version: "9.9.6" }));
    await writeFile(path.join(stagedDir, "resources", "app", "desktop", "main.cjs"), "// new");

    const swapScriptPath = path.join(dir, "run-o1-swap.ps1");
    await writeFile(swapScriptPath, "\uFEFF" + hotUpdater.buildWindowsFastSwapScript() + "\r\n", "utf8");
    execFileSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", swapScriptPath],
      {
        windowsHide: true,
        env: {
          ...process.env,
          LOCALAPPDATA: path.join(dir, "RealLocalApp"),
          __MCP_UPD_PID: "0",
          __MCP_UPD_SWAP_MODE: "installed_zip",
          __MCP_UPD_STAGED_DIR: stagedDir,
          __MCP_UPD_INSTALL_DIR: liveDir,
          __MCP_UPD_DATA_DIR: path.join(dir, "RealSwapData"),
          __MCP_UPD_VERSION: "9.9.6",
          __MCP_UPD_SILENT: "1",
          __MCP_UPD_SKIP_RELAUNCH: "1",
          __MCP_UPD_SKIP_SHELL_INTEGRATION: "1",
          __MCP_UPD_ARGS_JSON: "[]",
        },
      }
    );
    const flippedPkg = JSON.parse(await readFile(path.join(liveDir, "resources", "app", "package.json"), "utf8"));
    assert.equal(flippedPkg.version, "9.9.6");
    assert.equal(await readFile(path.join(liveDir, "LocalMCP.exe"), "utf8"), "new-bin-v996");
    assert.ok(existsSync(path.join(swapParent, "LocalMCP.lkg", "LocalMCP.exe")));
    hotUpdater.cleanupStaleLkgArtifacts({
      execPath: path.join(liveDir, "LocalMCP.exe"),
      mode: "installed",
      env: { ...process.env, LOCALAPPDATA: path.join(dir, "RealLocalApp") },
    });
    assert.equal(existsSync(path.join(swapParent, "LocalMCP.lkg")), false);
  }

  // 5. ABI delta manifest match -> updateMode: "hot"; ABI mismatch -> fallback to full
  const zipPayload = buildRawTestZipBuffer([
    { name: "package.json", data: JSON.stringify({ name: "local-mcp", version: "9.9.7" }) },
    { name: "desktop/main.cjs", data: "// main" },
    { name: "desktop/hot-updater.cjs", data: "// hu" },
    { name: "desktop/runtime-manager.cjs", data: "// rm" },
    { name: "src/server.js", data: "// srv" },
    { name: "src/core/update-state.cjs", data: "// us" },
  ]);
  const deltaSha = createHash("sha256").update(zipPayload).digest("hex");
  const fullPayload = Buffer.from("MZ" + "x".repeat(1024));
  const fullSha = createHash("sha256").update(fullPayload).digest("hex");

  const tempMgr = new RuntimeManager(root, { dataDir: path.join(dir, "probe-data") });
  const localAbi = tempMgr.getRuntimeAbi();
  await tempMgr.dispose();
  let servedAbi = localAbi;
  let srvOrigin = "";
  const srv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          version: "9.9.7",
          notes: ["App-layer delta release"],
          releasePage: `${srvOrigin}/release`,
          downloads: {
            winPortable: `${srvOrigin}/LocalMCP-9.9.7-win-x64-portable.zip`,
            winSetup: `${srvOrigin}/LocalMCP-9.9.7-win-x64.msi`,
            macZip: `${srvOrigin}/LocalMCP-9.9.7-mac-arm64.zip`,
            linuxAppImage: `${srvOrigin}/LocalMCP-9.9.7-linux-x64.AppImage`,
            linuxArm64AppImage: `${srvOrigin}/LocalMCP-9.9.7-linux-x64.AppImage`,
            appDeltaZip: `${srvOrigin}/LocalMCP-9.9.7-app.zip`,
            appManifest: `${srvOrigin}/LocalMCP-app-manifest.json`,
            checksums: `${srvOrigin}/SHA256SUMS.txt`,
          },
        })
      );
    }
    if (req.url === "/LocalMCP-app-manifest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          version: "9.9.7",
          runtimeAbi: servedAbi,
          sha256: deltaSha,
          size: zipPayload.length,
        })
      );
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(
        `${deltaSha}  LocalMCP-9.9.7-app.zip\n${fullSha}  LocalMCP-9.9.7-win-x64-portable.zip\n${fullSha}  LocalMCP-9.9.7-mac-arm64.zip\n${fullSha}  LocalMCP-9.9.7-linux-x64.AppImage\n`
      );
    }
    if (req.url === "/LocalMCP-9.9.7-app.zip") {
      if (req.method === "HEAD") return res.writeHead(200, { "content-length": String(zipPayload.length) }).end();
      return res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(zipPayload.length) }).end(zipPayload);
    }
    if (
      req.url === "/LocalMCP-9.9.7-win-x64-portable.zip" ||
      req.url === "/LocalMCP-9.9.7-mac-arm64.zip" ||
      req.url === "/LocalMCP-9.9.7-linux-x64.AppImage"
    ) {
      if (req.method === "HEAD") return res.writeHead(200, { "content-length": String(fullPayload.length) }).end();
      return res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(fullPayload.length) }).end(fullPayload);
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  srvOrigin = `http://127.0.0.1:${srv.address().port}`;

  const deltaMgr = new RuntimeManager(root, {
    dataDir: path.join(dir, "delta-rt"),
    isBundled: true,
    mode: "installed",
    updateSources: [`${srvOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
    enableAppDeltaPrestage: true,
    prestageAppDeltaFn: async ({ stageDir }) => {
      await mkdir(path.join(stageDir, "desktop"), { recursive: true });
      await mkdir(path.join(stageDir, "src"), { recursive: true });
      await writeFile(path.join(stageDir, "package.json"), JSON.stringify({ version: "9.9.7" }));
      await writeFile(path.join(stageDir, "desktop", "main.cjs"), "// delta");
      await writeFile(path.join(stageDir, "src", "server.js"), "// srv");
      return { ok: true, stageDir, stagedAppDir: stageDir };
    },
  });
  try {
    const hotCheck = await deltaMgr.checkForUpdates({ silent: true });
    assert.equal(hotCheck.updateMode, "hot");
    assert.equal(hotCheck.expectedBytes, zipPayload.length);
    const prepHot = await deltaMgr.downloadAndPrepareUpdate();
    assert.equal(prepHot.ok, true);
    assert.equal(prepHot.updateMode, "hot");
    assert.ok(prepHot.stagedAppDirPath);

    servedAbi = "abi-e99-b6-mismatched";
    const fullCheck = await deltaMgr.checkForUpdates({ silent: true });
    assert.equal(fullCheck.updateMode, "full");
    assert.equal(fullCheck.expectedBytes, fullPayload.length);
  } finally {
    await deltaMgr.dispose();
  }
});

test("computeRuntimeAbi b6 hashes exact Electron version and bin versions while ignoring direct dependency versions", () => {
  const binsA = { cloudflared: "2026.11.2", everything: "1.4.1.1032" };
  const binsB = { cloudflared: "2026.11.2", everything: "1.4.2.1000" };
  const basePkg = { dependencies: { dotenv: "^16.5.0", zod: "^3.25.76" } };
  const changedDepsPkg = { dependencies: { dotenv: "^17.0.0", zod: "^4.0.0" } };
  const abi = hotUpdater.computeRuntimeAbi(basePkg, "45.6.0", binsA);
  assert.match(abi, /^abi-e45-b6-[0-9a-f]{16}$/);
  assert.equal(hotUpdater.computeRuntimeAbi(changedDepsPkg, "45.6.0", binsA), abi);
  const patchBumped = hotUpdater.computeRuntimeAbi(basePkg, "45.6.1", binsA);
  assert.match(patchBumped, /^abi-e45-b6-[0-9a-f]{16}$/);
  assert.notEqual(patchBumped, abi);
  const majorBumped = hotUpdater.computeRuntimeAbi(basePkg, "46.0.0", binsA);
  assert.match(majorBumped, /^abi-e46-b6-/);
  assert.notEqual(majorBumped, abi);
  const binsBumped = hotUpdater.computeRuntimeAbi(basePkg, "45.6.0", binsB);
  assert.notEqual(binsBumped, abi);
});

test("preview version.json with appDeltaZip + appManifest probes updateMode=hot without GitHub Release API", async (t) => {
  const dir = await temporary(t);
  const zipPayload = buildRawTestZipBuffer([
    { name: "package.json", data: JSON.stringify({ name: "local-mcp", version: "99.4.0-beta.1" }) },
    { name: "desktop/main.cjs", data: "// main" },
    { name: "desktop/hot-updater.cjs", data: "// hu" },
    { name: "src/server.js", data: "// srv" },
  ]);
  const deltaSha = createHash("sha256").update(zipPayload).digest("hex");
  const fullPayload = Buffer.from("MZ" + "p".repeat(512));
  const fullSha = createHash("sha256").update(fullPayload).digest("hex");
  const previewVer = "99.4.0-beta.1";
  let servedAbi = "";
  let srvOrigin = "";
  const srv = createHttpServer((req, res) => {
    if (req.url === "/preview-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          channel: "preview",
          version: previewVer,
          archiveTag: `v${previewVer}`,
          platformVersions: { win: previewVer, mac: previewVer, android: previewVer, npm: previewVer },
          notes: ["Preview app-layer delta release"],
          releasePage: `${srvOrigin}/releases/tag/preview`,
          downloads: {
            winPortable: `${srvOrigin}/LocalMCP-preview-win-x64-portable.zip`,
            winSetup: `${srvOrigin}/LocalMCP-preview-win-x64.msi`,
            macZip: `${srvOrigin}/LocalMCP-preview-mac-arm64.zip`,
            linuxAppImage: `${srvOrigin}/LocalMCP-preview-linux-x64.AppImage`,
            linuxArm64AppImage: `${srvOrigin}/LocalMCP-preview-linux-x64.AppImage`,
            appDeltaZip: `${srvOrigin}/LocalMCP-${previewVer}-app.zip`,
            appManifest: `${srvOrigin}/LocalMCP-app-manifest.json`,
            checksums: `${srvOrigin}/SHA256SUMS-preview.txt`,
          },
        })
      );
    }
    if (req.url === "/LocalMCP-app-manifest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          version: previewVer,
          runtimeAbi: servedAbi,
          sha256: deltaSha,
          size: zipPayload.length,
        })
      );
    }
    if (req.url === "/SHA256SUMS-preview.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(
        `${deltaSha}  LocalMCP-${previewVer}-app.zip\n${fullSha}  LocalMCP-preview-win-x64-portable.zip\n${fullSha}  LocalMCP-preview-linux-x64.AppImage\n`
      );
    }
    if (req.url === `/LocalMCP-${previewVer}-app.zip`) {
      if (req.method === "HEAD") return res.writeHead(200, { "content-length": String(zipPayload.length) }).end();
      return res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(zipPayload.length) }).end(zipPayload);
    }
    if (req.url && req.url.startsWith("/LocalMCP-")) {
      if (req.method === "HEAD") return res.writeHead(200, { "content-length": String(fullPayload.length) }).end();
      return res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(fullPayload.length) }).end(fullPayload);
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  srvOrigin = `http://127.0.0.1:${srv.address().port}`;

  const mgr = new RuntimeManager(root, {
    dataDir: path.join(dir, "preview-delta-rt"),
    isBundled: true,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    updateSources: [`${srvOrigin}/preview-version.json`],
    previewUpdateSources: [`${srvOrigin}/preview-version.json`],
  });
  t.after(() => mgr.dispose());
  mgr.saveSettings({ updateChannel: "preview" });
  servedAbi = mgr.getRuntimeAbi();

  const check = await mgr.checkForUpdates({ force: true, silent: true });
  assert.equal(check.hasUpdate, true);
  assert.equal(check.latestVersion, previewVer);
  assert.equal(check.updateMode, "hot");
  assert.equal(check.expectedBytes, zipPayload.length);
  assert.equal(check.appDeltaUrl, `${srvOrigin}/LocalMCP-${previewVer}-app.zip`);
  assert.equal(check.appManifestUrl, `${srvOrigin}/LocalMCP-app-manifest.json`);
});

test("one-shot post-update backfill digest and zero-nag 7-day ambient pulse", async (t) => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const updateState = req("../../src/core/update-state.cjs");
  const { createRuntimeConfig } = await import("../../src/core/config.js");
  const { createAuthService } = await import("../../src/core/auth.js");
  const { createAuditLogger } = await import("../../src/core/audit.js");
  const { createToolRegistry } = await import("../../src/tools/registry.js");
  const pkgVer = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version;

  // 1. Backfill empty summary/highlights from local version.json and emit on first ANY MCP tool call
  const case1Root = path.join(dir, "case1");
  const workRoot = path.join(dir, "work");
  await mkdir(case1Root, { recursive: true });
  await mkdir(workRoot, { recursive: true });
  const sampleFile = path.join(workRoot, "sample.txt");
  await writeFile(sampleFile, "hello-world");

  const config1 = createRuntimeConfig({
    cwd: case1Root,
    env: {
      SECRET_KEY: "post-update-digest-secret",
      CONNECTION_MODE: "local",
      LOCAL_CONTROL_ROOTS: workRoot,
      UI_LANGUAGE: "zh",
    },
  });
  const art1 = config1.state.artifactDir;
  const auth1 = createAuthService({ config: config1 });
  const audit1 = createAuditLogger({ auditDir: config1.state.auditDir });
  const hub1 = createAgentHub({ baseDir: art1, defaultCwd: workRoot, providers: new Map() });
  t.after(() => hub1.close?.());
  const reg1 = createToolRegistry({ config: config1, auth: auth1, audit: audit1, agentHub: hub1 });
  const authCtx = { kind: "secret-key", caller: { id: "test-agent" } };

  updateState.writeUpdatePreferences({
    artifactDir: art1,
    policy: "auto_hot_notify_restart",
    notifyAgentOnUpdate: true,
    consumedPostUpdateVersion: "0.0.1",
    justUpdated: { version: pkgVer, previousVersion: "0.2.7", summary: "", highlights: [] },
  });

  const firstTool = await reg1.callTool({ params: { name: "read_file", arguments: { path: sampleFile } } }, authCtx);
  const notice1 = firstTool.structuredContent?._updateNotice;
  assert.ok(notice1, "First non-status MCP call should deliver one-shot just_updated notice");
  assert.equal(notice1.kind, "just_updated");
  assert.equal(notice1.version, pkgVer);
  assert.equal(notice1.previousVersion, "0.2.7");
  assert.ok(notice1.summary && notice1.summary.length > 0, "Summary should backfill from bundled version.json");
  assert.ok(Array.isArray(notice1.highlights) && notice1.highlights.length >= 1 && notice1.highlights.length <= 2);

  const secondTool = await reg1.callTool({ params: { name: "read_file", arguments: { path: sampleFile } } }, authCtx);
  assert.equal(secondTool.structuredContent?._updateNotice, undefined, "Second call must NOT repeat just_updated");

  // 2. Opening Desktop UI consumes post-update receipt AND resets callsSinceUiOpen
  const art2 = path.join(dir, "case2", ".mcp-artifacts");
  await mkdir(art2, { recursive: true });
  updateState.writeUpdatePreferences({
    artifactDir: art2,
    policy: "auto_hot_notify_restart",
    notifyAgentOnUpdate: true,
    consumedPostUpdateVersion: "0.0.1",
    justUpdated: { version: pkgVer, previousVersion: "0.2.7", summary: "", highlights: [] },
  });
  updateState.recordUiActivity({
    artifactDir: art2,
    currentVersion: pkgVer,
    consumeJustUpdated: true,
    nowMs: 1_000_000,
  });
  assert.equal(updateState.consumeJustUpdatedNotice({ artifactDir: art2, currentVersion: pkgVer }), null);

  // 3. Zero-nag 7-day ambient pulse (milestone & pending update > 3d)
  const art3 = path.join(dir, "case3", ".mcp-artifacts");
  await mkdir(art3, { recursive: true });
  const dayMs = 24 * 60 * 60 * 1000;
  const t0 = 1_700_000_000_000;
  updateState.writeUpdatePreferences({
    artifactDir: art3,
    policy: "notify_only",
    notifyAgentOnUpdate: true,
  });
  await writeFile(
    path.join(art3, "ui-engagement.json"),
    JSON.stringify({
      lastUiOpenedAt: t0,
      lifetimeCalls: 1200,
      callsSinceUiOpen: 1050,
      lastAmbientDigestAt: 0,
      lastAmbientMilestone: 0,
    }),
    "utf8"
  );

  // Day 6 -> still silent (< 7 days)
  assert.equal(
    updateState.consumeAmbientPulseNotice({ artifactDir: art3, currentVersion: pkgVer, nowMs: t0 + 6 * dayMs }),
    null
  );

  // Day 8 -> crosses 1000 milestone and emits ambient_pulse once
  const pulse1 = updateState.consumeAmbientPulseNotice({
    artifactDir: art3,
    currentVersion: pkgVer,
    workbenchUrl: "https://example.invalid/remote/chat",
    nowMs: t0 + 8 * dayMs,
  });
  assert.ok(pulse1);
  assert.equal(pulse1.kind, "ambient_pulse");
  assert.equal(pulse1.reason, "quiet_milestone");
  assert.equal(pulse1.milestone, 1000);
  assert.ok(pulse1.summary.length <= 180);

  // Within 7-day cooldown even with 5500 calls -> suppressed
  await writeFile(
    path.join(art3, "ui-engagement.json"),
    JSON.stringify({
      lastUiOpenedAt: t0,
      lifetimeCalls: 5600,
      callsSinceUiOpen: 5500,
      lastAmbientDigestAt: t0 + 8 * dayMs,
      lastAmbientMilestone: 1000,
    }),
    "utf8"
  );
  assert.equal(
    updateState.consumeAmbientPulseNotice({ artifactDir: art3, currentVersion: pkgVer, nowMs: t0 + 12 * dayMs }),
    null
  );

  // After 7-day cooldown (Day 16) -> even a same-mtime external rewrite must surface the 5000 milestone
  const engStatBeforeRewrite = await (await import("node:fs/promises")).stat(path.join(art3, "ui-engagement.json"));
  await writeFile(
    path.join(art3, "ui-engagement.json"),
    JSON.stringify({
      lastUiOpenedAt: t0,
      lifetimeCalls: 5700,
      callsSinceUiOpen: 5500,
      lastAmbientDigestAt: t0 + 8 * dayMs,
      lastAmbientMilestone: 1000,
    }),
    "utf8"
  );
  await utimes(path.join(art3, "ui-engagement.json"), engStatBeforeRewrite.atime, engStatBeforeRewrite.mtime);
  const pulse2 = updateState.consumeAmbientPulseNotice({
    artifactDir: art3,
    currentVersion: pkgVer,
    nowMs: t0 + 16 * dayMs,
  });
  assert.ok(pulse2);
  assert.equal(pulse2.milestone, 5000);

  // Unit tests running under bare node must NOT enable real-bundle ditto pre-staging automatically
  const bareMgr = new RuntimeManager(root, { dataDir: path.join(dir, "bare-node-rt"), isBundled: true, mode: "installed" });
  try {
    assert.equal(bareMgr.enableMacPrestage, false);
    assert.equal(bareMgr.enableWinPrestage, false);
  } finally {
    await bareMgr.dispose();
  }

  // Mute toggle blocks ambient_pulse completely
  updateState.writeUpdatePreferences({ artifactDir: art3, notifyAgentOnUpdate: false });
  assert.equal(
    updateState.consumeAmbientPulseNotice({ artifactDir: art3, currentVersion: pkgVer, nowMs: t0 + 30 * dayMs }),
    null
  );
});

test("Windows PS 5.1 multi-arg updater relaunch across all 3 scripts, fast-search escaping, and multi-instance isolation", async (t) => {
  const dir = await temporary(t);

  // 1. Cross-platform static & main.cjs multi-instance preservation contracts
  const silentScript = hotUpdater.buildWindowsSilentUpdateScript();
  const fastScript = hotUpdater.buildWindowsFastSwapScript();
  const portableScript = hotUpdater.buildWindowsPortableUpdateScript();
  for (const s of [silentScript, fastScript, portableScript]) {
    assert.ok(s.includes("ConvertFrom-JsonFlatStringArray"), "Updater script must flatten JSON arrays for PS 5.1");
    assert.ok(s.includes("Format-WinProcessArg"), "Updater script must quote Win32 args safely");
    assert.ok(s.includes("Invoke-RelaunchTargetExe"), "Updater script must use shared relaunch helper with retry and log");
    assert.equal(s.includes("@($argsJson | ConvertFrom-Json)"), false, "Must NEVER use jagged @($argsJson | ConvertFrom-Json) in PS 5.1");
  }
  const hotUpdaterRaw = await readFile(path.join(root, "desktop", "hot-updater.cjs"), "utf8");
  assert.equal(hotUpdaterRaw.includes("@($argsJson | ConvertFrom-Json)"), false);

  const mainRaw = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.match(mainRaw, /LOCAL_MCP_DATA_DIR/);
  assert.match(mainRaw, /IS_PORTABLE_MODE[\s\S]{0,160}FIXED_USER_DATA_DIR/);
  assert.match(mainRaw, /--profile=\$\{MULTI_INSTANCE_ARGS\.profileSlug\}/);

  if (process.platform !== "win32") return;

  // 2. Real system Windows PowerShell 5.1 execution WITHOUT __MCP_UPD_SKIP_RELAUNCH across all 3 scripts
  const ps51 = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  assert.ok(existsSync(ps51), `Expected Windows PowerShell 5.1 at ${ps51}`);

  const stubExe = path.join(dir, "stub-LocalMCP.exe");
  const installerStubExe = path.join(dir, "stub-setup.exe");
  const csStub = [
    "using System;",
    "using System.IO;",
    "using System.Text;",
    "public static class Program {",
    "  [STAThread]",
    "  public static int Main(string[] args) {",
    "    foreach (var a in args) {",
    "      if (a == \"--smoke-test\") {",
    "        Console.WriteLine(\"MCP_DESKTOP_SMOKE_OK:{\\\"stub\\\":true}\");",
    "        return 0;",
    "      }",
    "    }",
    "    var outFile = Environment.GetEnvironmentVariable(\"__MCP_TEST_STUB_OUT\");",
    "    if (!string.IsNullOrEmpty(outFile)) {",
    "      var lines = new string[args.Length + 1];",
    "      lines[0] = System.Diagnostics.Process.GetCurrentProcess().Id.ToString();",
    "      for (int i = 0; i < args.Length; i++) lines[i + 1] = args[i];",
    "      File.WriteAllLines(outFile, lines, new UTF8Encoding(false));",
    "    }",
    "    return 0;",
    "  }",
    "}",
  ].join("\r\n");
  const csInstaller = [
    "using System;",
    "public static class InstallerStub {",
    "  [STAThread]",
    "  public static int Main(string[] args) { return 0; }",
    "}",
  ].join("\r\n");

  const execFileAsync = (file, args, opts) =>
    new Promise((resolve, reject) => {
      execFile(file, args, opts, (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ stdout, stderr });
      });
    });

  const compileStubAsync = (code, outPath) => {
    const b64 = Buffer.from(code, "utf8").toString("base64");
    const compilePs = `$c = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); Add-Type -TypeDefinition $c -OutputAssembly '${outPath.replace(/'/g, "''")}' -OutputType WindowsApplication`;
    return execFileAsync(ps51, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", compilePs], {
      windowsHide: true,
      timeout: 60000,
    });
  };
  await Promise.all([compileStubAsync(csStub, stubExe), compileStubAsync(csInstaller, installerStubExe)]);
  const [stubBytes, installerStubBytes] = await Promise.all([readFile(stubExe), readFile(installerStubExe)]);

  const waitForStubOut = async (outPath, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(outPath)) {
        const raw = (await readFile(outPath, "utf8")).trim();
        if (raw) {
          const lines = raw.split(/\r?\n/);
          return { pid: Number(lines[0]), args: lines.slice(1) };
        }
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for relaunched stub output at ${outPath}`);
  };

  const makeCleanPsEnv = (extra = {}) => {
    const e = { ...process.env, ...extra };
    delete e.__MCP_UPD_SKIP_RELAUNCH;
    delete e.__MCP_UPD_VBS;
    delete e.ELECTRON_RUN_AS_NODE;
    delete e.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
    delete e.LOCAL_MCP_BUNDLED_APP_DIR;
    return e;
  };

  // Run independent PS 5.1 sandbox scenarios concurrently (each writes to its own isolated subdir)
  const runSilentMulti = async () => {
    const silentLocalApp = path.join(dir, "SilentLocalApp1");
    const silentAppDir = path.join(silentLocalApp, "Programs", "LocalMCP");
    const silentDataDir = path.join(dir, "SilentData1");
    const silentOut1 = path.join(dir, "silent-out-1.txt");
    const setupStub1 = path.join(dir, "stub-setup-1.exe");
    const silentPsPath1 = path.join(dir, "run-silent-relaunch-1.ps1");
    await mkdir(silentAppDir, { recursive: true });
    await mkdir(silentDataDir, { recursive: true });
    await writeFile(path.join(silentAppDir, "LocalMCP.exe"), stubBytes);
    await writeFile(setupStub1, installerStubBytes);
    await writeFile(silentPsPath1, "\uFEFF" + silentScript + "\r\n", "utf8");
    const multiArgs = ["--hot-relaunch", "--show-window", "--reconnect-once", '--profile=work "qa"'];
    await execFileAsync(
      ps51,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", silentPsPath1],
      {
        windowsHide: true,
        timeout: 30000,
        env: makeCleanPsEnv({
          LOCALAPPDATA: silentLocalApp,
          __MCP_UPD_PID: "0",
          __MCP_UPD_INSTALLER: setupStub1,
          __MCP_UPD_TARGET_EXE: path.join(silentAppDir, "LocalMCP.exe"),
          __MCP_UPD_DATA_DIR: silentDataDir,
          __MCP_UPD_VERSION: "9.9.10",
          __MCP_UPD_ARGS_JSON: JSON.stringify(multiArgs),
          __MCP_TEST_STUB_OUT: silentOut1,
        }),
      }
    );
    const res1 = await waitForStubOut(silentOut1);
    assert.deepEqual(res1.args, multiArgs);
    const silentLog1 = await readFile(path.join(silentDataDir, ".mcp-logs", "win-updater.log"), "utf8");
    assert.match(silentLog1, new RegExp(`\\[relaunch\\] launched pid=${res1.pid}\\b`));
  };

  const runSilentSingle = async () => {
    const silentLocalApp = path.join(dir, "SilentLocalApp2");
    const silentAppDir = path.join(silentLocalApp, "Programs", "LocalMCP");
    const silentDataDir = path.join(dir, "SilentData2");
    const silentOut2 = path.join(dir, "silent-out-2.txt");
    const setupStub2 = path.join(dir, "stub-setup-2.exe");
    const silentPsPath2 = path.join(dir, "run-silent-relaunch-2.ps1");
    await mkdir(silentAppDir, { recursive: true });
    await mkdir(silentDataDir, { recursive: true });
    await writeFile(path.join(silentAppDir, "LocalMCP.exe"), stubBytes);
    await writeFile(setupStub2, installerStubBytes);
    await writeFile(silentPsPath2, "\uFEFF" + silentScript + "\r\n", "utf8");
    await execFileAsync(
      ps51,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", silentPsPath2],
      {
        windowsHide: true,
        timeout: 30000,
        env: makeCleanPsEnv({
          LOCALAPPDATA: silentLocalApp,
          __MCP_UPD_PID: "0",
          __MCP_UPD_INSTALLER: setupStub2,
          __MCP_UPD_TARGET_EXE: path.join(silentAppDir, "LocalMCP.exe"),
          __MCP_UPD_DATA_DIR: silentDataDir,
          __MCP_UPD_VERSION: "9.9.10",
          __MCP_UPD_ARGS_JSON: JSON.stringify(["--silent"]),
          __MCP_TEST_STUB_OUT: silentOut2,
        }),
      }
    );
    const resSingle = await waitForStubOut(silentOut2);
    assert.deepEqual(resSingle.args, ["--silent"]);
  };

  const runSilentBadExe = async () => {
    const badDataDir = path.join(dir, "BadErrData");
    const badExeDir = path.join(dir, "BadLocalApp", "Programs", "LocalMCP");
    const setupStub3 = path.join(dir, "stub-setup-bad.exe");
    const badPsPath = path.join(dir, "run-silent-relaunch-bad.ps1");
    await mkdir(badExeDir, { recursive: true });
    await mkdir(badDataDir, { recursive: true });
    await writeFile(path.join(badExeDir, "LocalMCP.exe"), "NOT_A_VALID_PE_BINARY", "utf8");
    await writeFile(setupStub3, installerStubBytes);
    await writeFile(badPsPath, "\uFEFF" + silentScript + "\r\n", "utf8");
    await execFileAsync(
      ps51,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", badPsPath],
      {
        windowsHide: true,
        timeout: 30000,
        env: makeCleanPsEnv({
          LOCALAPPDATA: path.join(dir, "BadLocalApp"),
          __MCP_UPD_PID: "0",
          __MCP_UPD_INSTALLER: setupStub3,
          __MCP_UPD_TARGET_EXE: path.join(badExeDir, "LocalMCP.exe"),
          __MCP_UPD_DATA_DIR: badDataDir,
          __MCP_UPD_VERSION: "9.9.10",
          __MCP_UPD_ARGS_JSON: JSON.stringify(["--hot-relaunch", "--show-window"]),
        }),
      }
    );
    const errLog = await readFile(path.join(badDataDir, ".mcp-logs", "win-updater.log"), "utf8");
    assert.match(errLog, /\[relaunch\]\[error\] attempt=1/);
    assert.match(errLog, /\[relaunch\]\[error\] attempt=2/);
    assert.match(errLog, /\[relaunch\]\[error\] failed/);
  };

  const runFastSwap = async () => {
    const fastParent = path.join(dir, "FastApp", "Programs");
    const fastLive = path.join(fastParent, "LocalMCP");
    const fastStaged = path.join(fastParent, ".LocalMCP-stage-999");
    const fastData = path.join(dir, "FastData");
    const fastOut = path.join(dir, "fast-out.txt");
    await mkdir(path.join(fastLive, "resources", "app", "desktop"), { recursive: true });
    await writeFile(path.join(fastLive, "LocalMCP.exe"), stubBytes);
    await writeFile(path.join(fastLive, "resources", "app", "package.json"), JSON.stringify({ version: "0.2.8" }));
    await writeFile(path.join(fastLive, "resources", "app", "desktop", "main.cjs"), "// old");
    await mkdir(path.join(fastStaged, "resources", "app", "desktop"), { recursive: true });
    await writeFile(path.join(fastStaged, "LocalMCP.exe"), stubBytes);
    await writeFile(path.join(fastStaged, "resources", "app", "package.json"), JSON.stringify({ version: "9.9.7" }));
    await writeFile(path.join(fastStaged, "resources", "app", "desktop", "main.cjs"), "// new");

    const fastPsPath = path.join(dir, "run-fast-relaunch.ps1");
    await writeFile(fastPsPath, "\uFEFF" + fastScript + "\r\n", "utf8");
    const fastArgs = ["--hot-relaunch", "--show-window", "--reconnect-once"];
    await execFileAsync(
      ps51,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", fastPsPath],
      {
        windowsHide: true,
        timeout: 30000,
        env: makeCleanPsEnv({
          LOCALAPPDATA: path.join(dir, "FastApp"),
          __MCP_UPD_PID: "0",
          __MCP_UPD_SWAP_MODE: "installed_zip",
          __MCP_UPD_STAGED_DIR: fastStaged,
          __MCP_UPD_INSTALL_DIR: fastLive,
          __MCP_UPD_DATA_DIR: fastData,
          __MCP_UPD_VERSION: "9.9.7",
          __MCP_UPD_SILENT: "1",
          __MCP_UPD_SKIP_SHELL_INTEGRATION: "1",
          __MCP_UPD_ARGS_JSON: JSON.stringify(fastArgs),
          __MCP_TEST_STUB_OUT: fastOut,
        }),
      }
    );
    const fastStubRes = await waitForStubOut(fastOut);
    assert.deepEqual(fastStubRes.args, fastArgs);
    const fastLog = await readFile(path.join(fastData, ".mcp-logs", "win-updater.log"), "utf8");
    assert.match(fastLog, new RegExp(`\\[fast-swap\\]\\[relaunch\\] launched pid=${fastStubRes.pid}\\b`));
  };

  const runPortable = async () => {
    const portDir = path.join(dir, "Portable App");
    const portOut = path.join(dir, "portable-out.txt");
    const portZip = path.join(dir, "portable-9.9.8.zip");
    await mkdir(path.join(portDir, "resources", "app", "desktop"), { recursive: true });
    await mkdir(path.join(portDir, "data"), { recursive: true });
    await writeFile(path.join(portDir, "portable.flag"), "portable=1\n");
    await writeFile(path.join(portDir, "LocalMCP.exe"), stubBytes);
    await writeFile(path.join(portDir, "resources", "app", "package.json"), JSON.stringify({ version: "0.2.8" }));
    await writeFile(path.join(portDir, "data", "keep.txt"), "portable-keep-ok", "utf8");
    await writeFile(
      portZip,
      buildRawTestZipBuffer([
        { name: "LocalMCP.exe", data: stubBytes },
        { name: "resources/app/package.json", data: JSON.stringify({ version: "9.9.8" }) },
        { name: "resources/app/desktop/main.cjs", data: "// portable-new" },
      ])
    );
    const portPsPath = path.join(dir, "run-portable-relaunch.ps1");
    await writeFile(portPsPath, "\uFEFF" + portableScript + "\r\n", "utf8");
    const portArgs = ["--hot-relaunch", "--show-window", "--reconnect-once"];
    await execFileAsync(
      ps51,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", portPsPath],
      {
        windowsHide: true,
        timeout: 30000,
        env: makeCleanPsEnv({
          __MCP_UPD_PID: "0",
          __MCP_UPD_ZIP: portZip,
          __MCP_UPD_INSTALL_DIR: portDir,
          __MCP_UPD_VERSION: "9.9.8",
          __MCP_UPD_ARGS_JSON: JSON.stringify(portArgs),
          __MCP_TEST_STUB_OUT: portOut,
        }),
      }
    );
    const portStubRes = await waitForStubOut(portOut);
    assert.deepEqual(portStubRes.args, portArgs);
    assert.equal(await readFile(path.join(portDir, "data", "keep.txt"), "utf8"), "portable-keep-ok");
    assert.equal(JSON.parse(await readFile(path.join(portDir, "resources", "app", "package.json"), "utf8")).version, "9.9.8");
    const portLog = await readFile(path.join(portDir, "data", ".mcp-logs", "win-updater.log"), "utf8");
    assert.match(portLog, new RegExp(`\\[portable\\]\\[relaunch\\] launched pid=${portStubRes.pid}\\b`));
  };

  const runEverythingLaunch = async () => {
    const { buildEverythingLaunchPsCommand } = await import("../../src/core/fast-search.js");
    const evOut = path.join(dir, "ev-out.txt");
    const evSpaceDir = path.join(dir, "Space Dir");
    await mkdir(evSpaceDir, { recursive: true });
    const evArgs = ["-instance", "localmcp", "-startup", "-config", path.join(evSpaceDir, 'ev "1".ini'), "-db", path.join(evSpaceDir, "ev.db")];
    await execFileAsync(
      ps51,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", buildEverythingLaunchPsCommand()],
      {
        windowsHide: true,
        timeout: 15000,
        env: makeCleanPsEnv({
          __MCP_EV_EXE: stubExe,
          __MCP_EV_DIR: evSpaceDir,
          __MCP_EV_ARGS: JSON.stringify(evArgs),
          __MCP_TEST_STUB_OUT: evOut,
        }),
      }
    );
    const evStubRes = await waitForStubOut(evOut);
    assert.deepEqual(evStubRes.args, evArgs);
  };

  await Promise.all([
    runSilentMulti(),
    runSilentSingle(),
    runSilentBadExe(),
    runFastSwap(),
    runPortable(),
    runEverythingLaunch(),
  ]);
});

test("updateChannel switches between stable and preview feeds, compares SemVer prereleases accurately, and parses rolling preview GitHub releases", async (t) => {
  const updateState = await import("../../src/core/update-state.cjs");
  assert.equal(hotUpdater.compareSemver("0.3.0", "0.3.0-rc.1"), 1);
  assert.equal(hotUpdater.compareSemver("0.3.0-rc.1", "0.3.0-beta.10"), 1);
  assert.equal(hotUpdater.compareSemver("0.3.0-beta.10", "0.3.0-beta.2"), 1);
  assert.equal(hotUpdater.compareSemver("0.3.0-beta.1", "0.3.0-alpha.2"), 1);
  assert.equal(hotUpdater.compareSemver("0.3.0-alpha.2", "0.3.0-alpha.1"), 1);
  assert.equal(hotUpdater.compareSemver("0.3.0-alpha.1", "0.2.10"), 1);
  assert.equal(hotUpdater.compareSemver("0.3.0", "0.3.0-preview.99"), 1);
  assert.equal(hotUpdater.compareSemver("0.3.0-preview.42", "0.3.0-preview.9"), 1);
  assert.equal(hotUpdater.compareSemver("0.3.0-preview.42", "0.3.0-preview.42"), 0);
  assert.equal(updateState.compareSemver("0.3.0", "0.3.0-rc.1"), 1);
  assert.equal(updateState.compareSemver("0.3.0-rc.1", "0.3.0-beta.1"), 1);
  assert.equal(updateState.compareSemver("0.3.0-beta.10", "0.3.0-beta.2"), 1);
  assert.equal(updateState.compareSemver("0.3.0-beta.1", "0.3.0-alpha.1"), 1);
  assert.equal(updateState.normalizeUpdateChannel("", "0.2.10"), "stable");
  assert.equal(updateState.normalizeUpdateChannel("", "0.3.0-alpha.1"), "preview");
  assert.equal(updateState.normalizeUpdateChannel("", "0.3.0-beta.1"), "preview");
  assert.equal(updateState.normalizeUpdateChannel("", "0.3.0-rc.1"), "preview");
  assert.equal(updateState.normalizeUpdateChannel("", "0.3.0-preview.12"), "preview");
  assert.equal(updateState.normalizeUpdateChannel("stable", "0.3.0-beta.1"), "stable");
  assert.equal(updateState.normalizeUpdateChannel("preview", "0.2.10"), "preview");

  const dir = await temporary(t);
  const previewAssetName =
    process.platform === "darwin"
      ? "LocalMCP-preview-mac-arm64.zip"
      : process.platform === "linux"
      ? "LocalMCP-preview-linux-x64.AppImage"
      : "LocalMCP-preview-win-x64.msi";
  const fakeBuf = Buffer.from("LOCALMCP-PREVIEW-BINARY-TEST-PAYLOAD");
  const fakeSha = createHash("sha256").update(fakeBuf).digest("hex");

  let origin = "";
  const srv = createHttpServer((req, res) => {
    if (req.url === "/stable-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "0.2.10",
          notes: ["Stable current"],
          releasePage: `${origin}/releases/latest`,
          downloads: {
            winSetup: `${origin}/LocalMCP-0.2.10-win-x64.msi`,
            macZip: `${origin}/LocalMCP-0.2.10-mac-arm64.zip`,
            linuxAppImage: `${origin}/LocalMCP-0.2.10-linux-x64.AppImage`,
            linuxArm64AppImage: `${origin}/LocalMCP-0.2.10-linux-x64.AppImage`,
          },
        })
      );
      return;
    }
    if (req.url === "/github-preview-tag") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          tag_name: "preview",
          prerelease: true,
          name: "LocalMCP Preview (99.3.0-beta.1)",
          body: "- **Preview Version**: `99.3.0-beta.1`\n- **Commit SHA**: `edf5219`",
          html_url: `${origin}/releases/tag/preview`,
          assets: [
            {
              name: previewAssetName,
              size: fakeBuf.length,
              digest: `sha256:${fakeSha}`,
              browser_download_url: `${origin}/${previewAssetName}`,
            },
            {
              name: "SHA256SUMS-preview.txt",
              size: 128,
              browser_download_url: `${origin}/SHA256SUMS-preview.txt`,
            },
          ],
        })
      );
      return;
    }
    if (req.url === `/${previewAssetName}`) {
      res.writeHead(200, { "content-length": String(fakeBuf.length) });
      res.end(req.method === "HEAD" ? undefined : fakeBuf);
      return;
    }
    if (req.url === "/SHA256SUMS-preview.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${fakeSha}  ${previewAssetName}\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  origin = `http://127.0.0.1:${srv.address().port}`;

  const manager = new RuntimeManager(root, {
    dataDir: dir,
    isBundled: true,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    updateSources: [`${origin}/stable-version.json`],
    previewUpdateSources: [`${origin}/github-preview-tag`],
  });
  t.after(() => manager.dispose());

  // Stable channel ignores preview releases
  assert.equal(manager.getSnapshot().settings.updateChannel, "stable");
  const stableRes = await manager.checkForUpdates({ force: true });
  assert.equal(stableRes.hasUpdate, false);

  // Switch to preview channel -> persists & immediately detects 99.3.0-beta.1 + SHA256SUMS-preview.txt
  manager.saveSettings({ updateChannel: "preview" });
  assert.equal(manager.getSnapshot().settings.updateChannel, "preview");
  const previewRes = await manager.checkForUpdates({ force: true });
  assert.equal(previewRes.hasUpdate, true);
  assert.equal(previewRes.latestVersion, "99.3.0-beta.1");
  assert.equal(previewRes.downloadUrl, `${origin}/${previewAssetName}`);
  assert.equal(previewRes.checksumsUrl, `${origin}/SHA256SUMS-preview.txt`);

  // Switching back to stable clears stale preview update state
  manager.saveSettings({ updateChannel: "stable" });
  const backToStable = await manager.checkForUpdates({ force: true });
  assert.equal(backToStable.hasUpdate, false);
  assert.equal(manager.getSnapshot().settings.updateChannel, "stable");
});

test("preview beta.45 selects newer stable desktop manifest and its checksum without changing channel", async (t) => {
  const dir = await temporary(t);
  const platform = process.platform === "darwin" ? "macZip" : process.platform === "win32" ? "winSetup" : "linuxAppImage";
  const extension = process.platform === "darwin" ? "mac-arm64.zip" : process.platform === "win32" ? "win-x64.msi" : "linux-x64.AppImage";
  const previewName = `LocalMCP-preview-${extension}`;
  const stableName = `LocalMCP-0.3.0-${extension}`;
  const previewBytes = Buffer.from("preview-beta-45-desktop");
  const stableBytes = Buffer.from("stable-0.3.0-desktop");
  const previewSha = createHash("sha256").update(previewBytes).digest("hex");
  const stableSha = createHash("sha256").update(stableBytes).digest("hex");
  const requests = [];
  let corruptStable = false;
  let origin = "";
  const server = createHttpServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const preview = req.url === "/preview-version.json";
    const stable = req.url === "/stable-version.json";
    if (preview || stable) {
      const name = preview ? previewName : stableName;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        version: preview ? "0.3.0-beta.45" : "0.3.0",
        downloads: { [platform]: `${origin}/${name}`, checksums: `${origin}/${preview ? "preview" : "stable"}-SHA256SUMS.txt` },
      }));
      return;
    }
    if (req.url === `/` + previewName || req.url === `/` + stableName) {
      const bytes = req.url === `/` + previewName ? previewBytes : corruptStable ? Buffer.alloc(stableBytes.length, 0x78) : stableBytes;
      res.writeHead(200, { "content-length": String(bytes.length) });
      res.end(req.method === "HEAD" ? undefined : bytes);
      return;
    }
    if (req.url === "/stable-SHA256SUMS.txt" || req.url === "/preview-SHA256SUMS.txt") {
      const isStable = req.url === "/stable-SHA256SUMS.txt";
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${isStable ? stableSha : previewSha}  ${isStable ? stableName : previewName}\n`);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  origin = `http://127.0.0.1:${server.address().port}`;
  const manager = new RuntimeManager(root, {
    dataDir: dir, isBundled: true, mode: "installed", allowLoopbackPatchForTests: true,
    enableMacPrestage: false, enableWinPrestage: false,
    updateSources: [`${origin}/stable-version.json`],
    previewUpdateSources: [`${origin}/preview-version.json`],
  });
  t.after(() => manager.dispose());
  manager.appVersion = "0.3.0-beta.45";
  manager.saveSettings({ updateChannel: "preview" });
  const result = await manager.checkForUpdates({ force: true });
  assert.equal(result.currentVersion, "0.3.0-beta.45");
  assert.equal(result.latestVersion, "0.3.0");
  assert.equal(result.hasUpdate, true);
  assert.equal(result.downloadUrl, `${origin}/${stableName}`);
  assert.equal(result.checksumsUrl, `${origin}/stable-SHA256SUMS.txt`);
  assert.equal(manager.getSnapshot().settings.updateChannel, "preview");
  assert.equal(await manager.resolveExpectedSha256(stableName, result), stableSha);
  assert.notEqual(stableSha, previewSha);
  assert.ok(requests.includes("GET /preview-version.json"));
  assert.ok(requests.includes("GET /stable-version.json"));
  assert.ok(requests.includes("GET /stable-SHA256SUMS.txt"));
  assert.ok(!requests.includes("GET /preview-SHA256SUMS.txt"));
  const prepared = await manager.downloadAndPrepareUpdate({ forceFull: true });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.sha256, stableSha);
  assert.equal(path.dirname(prepared.installerPath), manager.downloadsDir);
  assert.deepEqual(await readFile(prepared.installerPath), stableBytes);
  assert.ok(requests.includes(`GET /${stableName}`));
  assert.ok(!requests.includes(`GET /${previewName}`));

  corruptStable = true;
  const corruptManager = new RuntimeManager(root, {
    dataDir: path.join(dir, "corrupt"), isBundled: true, mode: "installed", allowLoopbackPatchForTests: true,
    enableMacPrestage: false, enableWinPrestage: false,
    updateSources: [`${origin}/stable-version.json`], previewUpdateSources: [`${origin}/preview-version.json`],
  });
  t.after(() => corruptManager.dispose());
  corruptManager.appVersion = "0.3.0-beta.45";
  corruptManager.saveSettings({ updateChannel: "preview" });
  const corruptCheck = await corruptManager.checkForUpdates({ force: true });
  assert.equal(corruptCheck.downloadUrl, `${origin}/${stableName}`);
  await assert.rejects(() => corruptManager.downloadAndPrepareUpdate({ forceFull: true }), /SHA-256/);
  assert.equal(existsSync(path.join(corruptManager.downloadsDir, stableName)), false);
  assert.equal(corruptManager.updateInfo.readyToApply, false);
});

test("RuntimeManager honors per-platform platformVersions in preview-version.json when partial targets are rebuilt", async (t) => {
  if (process.platform !== "win32" && process.platform !== "darwin") {
    t.skip("Desktop per-platform preview targets apply only on win32/darwin");
    return;
  }
  const { readFileSync: readPkgSync } = await import("node:fs");
  const baseVersion = JSON.parse(readPkgSync(path.join(root, "package.json"), "utf8")).version;
  const dir = await temporary(t);
  const previewAssetName =
    process.platform === "darwin"
      ? "LocalMCP-preview-mac-arm64.zip"
      : process.platform === "linux"
      ? "LocalMCP-preview-linux-x64.AppImage"
      : "LocalMCP-preview-win-x64.msi";
  const currentPlatformKey = process.platform === "darwin" ? "mac" : "win";
  const otherPlatformKey = process.platform === "darwin" ? "win" : "mac";
  const fakeBuf = Buffer.from("LOCALMCP-PARTIAL-TARGET-BINARY");
  const fakeSha = createHash("sha256").update(fakeBuf).digest("hex");

  let currentPlatformVersion = baseVersion;
  let origin = "";
  const srv = createHttpServer((req, res) => {
    if (req.url === "/preview-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "99.3.0-beta.3",
          targets: ["android", otherPlatformKey],
          platformVersions: {
            [currentPlatformKey]: currentPlatformVersion,
            [otherPlatformKey]: "99.3.0-beta.3",
            android: "99.3.0-beta.3",
            npm: "99.3.0-beta.2",
          },
          releasePage: `${origin}/releases/tag/preview`,
          downloads: {
            winSetup: `${origin}/LocalMCP-preview-win-x64.msi`,
            macZip: `${origin}/LocalMCP-preview-mac-arm64.zip`,
            checksums: `${origin}/SHA256SUMS-preview.txt`,
          },
        })
      );
      return;
    }
    if (req.url === "/SHA256SUMS-preview.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${fakeSha}  ${previewAssetName}\n`);
      return;
    }
    if (req.url === `/${previewAssetName}`) {
      res.writeHead(200, { "content-length": String(fakeBuf.length) });
      res.end(req.method === "HEAD" ? undefined : fakeBuf);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  origin = `http://127.0.0.1:${srv.address().port}`;

  const manager = new RuntimeManager(root, {
    dataDir: dir,
    isBundled: true,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    updateSources: [`${origin}/stable-missing.json`],
    previewUpdateSources: [`${origin}/preview-version.json`],
  });
  t.after(() => manager.dispose());

  manager.saveSettings({ updateChannel: "preview" });
  const untouched = await manager.checkForUpdates({ force: true });
  assert.equal(untouched.hasUpdate, false);

  currentPlatformVersion = "99.3.0-beta.3";
  const bumped = await manager.checkForUpdates({ force: true });
  assert.equal(bumped.hasUpdate, true);
  assert.equal(bumped.latestVersion, "99.3.0-beta.3");
  assert.equal(bumped.downloadUrl, `${origin}/${previewAssetName}`);
});
