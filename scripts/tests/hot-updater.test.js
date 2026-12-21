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

test("hot-updater safely cleans legacy hot-update junctions without harming targets, respects idle/stale-task window, and reloadBackendInPlace preserves tunnel", async t => {
  const dataDir = await temporary(t);
  const bundledAppDir = await temporary(t);
  const realModules = path.join(bundledAppDir, "node_modules");
  await mkdir(path.join(realModules, "dotenv"), { recursive: true });
  await writeFile(path.join(realModules, "dotenv", "package.json"), JSON.stringify({ name: "dotenv", keep: true }));

  const legacyHotDir = hotUpdater.getHotUpdatePaths(dataDir).baseDir;
  const legacyVerDir = path.join(legacyHotDir, "versions", "v0.1.9");
  await mkdir(legacyVerDir, { recursive: true });
  await writeFile(path.join(legacyVerDir, "marker.txt"), "legacy");
  await symlink(realModules, path.join(legacyVerDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");

  const clean1 = hotUpdater.cleanupLegacyHotUpdateArtifacts(dataDir);
  assert.equal(clean1.cleaned, true);
  assert.equal(existsSync(legacyHotDir), false);
  const intact = JSON.parse(await readFile(path.join(realModules, "dotenv", "package.json"), "utf8"));
  assert.equal(intact.keep, true);
  assert.equal(hotUpdater.cleanupLegacyHotUpdateArtifacts(dataDir).cleaned, false);

  const tenMinAgo = Date.now() - 10 * 60 * 1000;
  const activeWinCheck = hotUpdater.isSafeIdleWindow({ dataDir, startedAtMs: tenMinAgo, isWindowActive: true });
  assert.equal(activeWinCheck.safe, false);
  assert.equal(activeWinCheck.reason, "window_active");
  const offPeakNow = new Date(2026, 11, 5, 3, 30, 0);
  const recentBlurCheck = hotUpdater.isSafeIdleWindow({
    dataDir,
    startedAtMs: offPeakNow.getTime() - 10 * 60 * 1000,
    isWindowActive: false,
    lastWindowActiveAtMs: offPeakNow.getTime() - 30 * 1000,
    now: offPeakNow,
  });
  assert.equal(recentBlurCheck.safe, false);
  assert.equal(recentBlurCheck.reason, "window_recently_active");
  assert.equal(
    hotUpdater.isSafeIdleWindow({
      dataDir,
      startedAtMs: offPeakNow.getTime() - 10 * 60 * 1000,
      isWindowActive: false,
      lastWindowActiveAtMs: offPeakNow.getTime() - 3 * 60 * 1000,
      now: offPeakNow,
    }).safe,
    true
  );

  const tasksDir = path.join(dataDir, ".mcp-artifacts", "tasks");
  await mkdir(tasksDir, { recursive: true });
  const freshTaskFile = path.join(tasksDir, "fresh.json");
  await writeFile(freshTaskFile, JSON.stringify({ status: "working", updatedAt: offPeakNow.toISOString() }));
  assert.equal(
    hotUpdater.isSafeIdleWindow({
      dataDir,
      startedAtMs: offPeakNow.getTime() - 20 * 60 * 1000,
      isWindowActive: false,
      now: offPeakNow,
    }).reason,
    "active_agent_task"
  );
  await writeFile(
    freshTaskFile,
    JSON.stringify({ status: "working", updatedAt: new Date(offPeakNow.getTime() - 7 * 60 * 60 * 1000).toISOString() })
  );
  assert.equal(
    hotUpdater.isSafeIdleWindow({
      dataDir,
      startedAtMs: offPeakNow.getTime() - 20 * 60 * 1000,
      isWindowActive: false,
      now: offPeakNow,
    }).safe,
    true
  );

  const auditDir = path.join(dataDir, ".mcp-audit");
  await mkdir(auditDir, { recursive: true });
  await writeFile(path.join(auditDir, "actions.jsonl"), '{"tool":"read_file"}\n');
  assert.equal(
    hotUpdater.isSafeIdleWindow({
      dataDir,
      startedAtMs: Date.now() - 30 * 60 * 1000,
      isWindowActive: false,
    }).safe,
    false
  );

  const manager = new RuntimeManager(root, { dataDir });
  assert.equal(manager.settings.rotateKeyEachSession, false);
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dataDir];
  const port = await manager.pickFreePort();
  manager.sessionPort = port;
  manager.sessionSecret = manager.settings.persistedSecretKey;
  manager.publicOrigin = "https://keep-same-temp-domain.trycloudflare.com";
  manager.activeProvider = "cloudflare_quick";
  manager.phase = "connected";
  manager.writeSessionEnvFile(port, manager.sessionSecret);

  try {
    await manager.spawnBackend(manager.generation, port);
    const snapAfterSwap = await manager.reloadBackendInPlace();
    assert.equal(snapAfterSwap.phase, "connected");
    assert.equal(snapAfterSwap.publicOrigin, "https://keep-same-temp-domain.trycloudflare.com");
    assert.equal(snapAfterSwap.sessionPort, port);
    assert.equal(snapAfterSwap.connectorUrl, `https://keep-same-temp-domain.trycloudflare.com/mcp?secret-key=${manager.sessionSecret}`);

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.ok, true);
  } finally {
    await manager.dispose();
  }
});

test("silent single-user updater handoff covers Windows /S user-dir, legacy takeover, and macOS .app.zip swap", async t => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const hu = req("../../desktop/hot-updater.cjs");

  assert.equal(hu.isLegacyProgramFilesInstall("C:\\Program Files\\LocalMCP\\LocalMCP.exe", "win32", { ProgramFiles: "C:\\Program Files" }), true);
  assert.equal(hu.isLegacyProgramFilesInstall("C:\\Users\\alice\\AppData\\Local\\Programs\\LocalMCP\\LocalMCP.exe", "win32", { ProgramFiles: "C:\\Program Files" }), false);
  assert.equal(hu.resolveMacAppBundlePath("/Applications/本地智控.app/Contents/MacOS/本地智控"), "/Applications/本地智控.app");
  assert.equal(hu.resolveMacAppBundlePath("/usr/local/bin/node"), "");

  assert.equal(hu.consumeReconnectMarker(dir), false);
  hu.writeReconnectMarker(dir);
  assert.equal(hu.consumeReconnectMarker(dir), true);
  assert.equal(hu.consumeReconnectMarker(dir), false);

  const spawned = [];
  const fakeSpawn = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts });
    return { unref() {} };
  };

  const winRes = hu.launchWindowsSilentInstaller({
    installerPath: path.join(dir, "setup.bin"),
    currentPid: 42424,
    relaunchArgs: ["--silent", "--reconnect-once"],
    env: { LOCALAPPDATA: path.join(dir, "LocalAppData"), LOCAL_MCP_HOT_OVERRIDE_ACTIVE: "0.1.19" },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.ok(winRes.targetExe.endsWith(path.join("Programs", "LocalMCP", "LocalMCP.exe")));
  assert.equal(spawned[0].cmd, "wscript.exe");
  assert.equal(spawned[0].opts.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE, undefined);
  assert.ok((await stat(winRes.vbsPath)).isFile());
  assert.match(await readFile(winRes.scriptPath, "utf8"), /-WindowStyle Normal/);
  hu.writePostUpdateMarker(dir, { targetVersion: "0.2.7", showWindow: true });
  const postMarker = hu.consumePostUpdateMarker(dir);
  assert.equal(postMarker?.targetVersion, "0.2.7");
  assert.equal(postMarker?.showWindow, true);
  assert.equal(hu.consumePostUpdateMarker(dir), null);
  const { getUiCopy } = await import("../../src/ui/copy.js");
  for (const locale of ["zh", "en", "ja"]) {
    const notice = getUiCopy(locale).desktop.updateSystemNotice;
    assert.ok(notice?.startingTitle?.includes("{ver}"));
    assert.ok(notice?.completedTitle?.includes("{ver}"));
  }
  const winMsiRes = hu.launchWindowsSilentInstaller({
    installerPath: path.join(dir, "LocalMCP-win-x64.msi"),
    currentPid: 42425,
    relaunchArgs: [],
    env: { LOCALAPPDATA: path.join(dir, "LocalAppData") },
    spawnFn: () => ({ unref() {} }),
    tmpDir: dir,
  });
  assert.ok(winMsiRes.targetExe.endsWith(path.join("Programs", "LocalMCP", "LocalMCP.exe")));
  const canonicalAppDir = path.join(dir, "LocalAppData", "Programs", "LocalMCP", "resources", "app");
  const legacyLowerAppDir = path.join(dir, "LocalAppData", "Programs", "local-mcp", "resources", "app");
  await mkdir(canonicalAppDir, { recursive: true });
  await mkdir(legacyLowerAppDir, { recursive: true });
  await writeFile(path.join(canonicalAppDir, "package.json"), JSON.stringify({ version: "0.2.3" }), "utf8");
  await writeFile(path.join(legacyLowerAppDir, "package.json"), JSON.stringify({ version: "0.1.12" }), "utf8");
  const nsisClean = hu.cleanupLegacyNsisUserInstall({
    execPath: winMsiRes.targetExe,
    dataDir: dir,
    platform: "win32",
    env: { LOCALAPPDATA: path.join(dir, "LocalAppData") },
    spawnFn: () => ({ unref() {} }),
    tmpDir: dir,
  });
  assert.equal(nsisClean.triggered, true);
  // Safety guard: never delete lowercase dir if its version is somehow newer than current
  await writeFile(path.join(legacyLowerAppDir, "package.json"), JSON.stringify({ version: "9.9.9" }), "utf8");
  const nsisRefuseNewer = hu.cleanupLegacyNsisUserInstall({
    execPath: winMsiRes.targetExe,
    dataDir: dir,
    platform: "win32",
    env: { LOCALAPPDATA: path.join(dir, "LocalAppData") },
    spawnFn: () => ({ unref() {} }),
    tmpDir: dir,
  });
  assert.equal(nsisRefuseNewer.triggered, false);
  assert.equal(nsisRefuseNewer.reason, "legacy_dir_has_newer_version");

  const winScript = await readFile(winRes.scriptPath, "utf8");
  assert.ok(winScript.includes("'@('/S')'") === false && winScript.includes("@('/S')"));
  assert.ok(winScript.includes("win-updater.log"));
  assert.equal(spawned[0].opts.env.__MCP_UPD_PID, "42424");
  assert.ok(spawned[0].opts.env.__MCP_UPD_ARGS_JSON.includes("--reconnect-once"));

  const fakePfRoot = path.join(dir, "FakeProgramFiles");
  const fakeLegacyDir = path.join(fakePfRoot, "LocalMCP");
  await mkdir(fakeLegacyDir, { recursive: true });
  await writeFile(path.join(fakeLegacyDir, "Uninstall LocalMCP.exe"), "stub");
  const clean1 = hu.cleanupLegacyProgramFilesInstall({
    execPath: winRes.targetExe,
    dataDir: dir,
    platform: "win32",
    env: { ProgramFiles: fakePfRoot },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(clean1.triggered, true);
  assert.equal(spawned[1].cmd, "wscript.exe");
  const clean2 = hu.cleanupLegacyProgramFilesInstall({
    execPath: winRes.targetExe,
    dataDir: dir,
    platform: "win32",
    env: { ProgramFiles: fakePfRoot },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(clean2.triggered, false);
  assert.equal(clean2.reason, "already_attempted");

  const macRes = hu.launchMacSilentInstaller({
    zipPath: path.join(dir, "LocalMCP-mac-arm64.zip"),
    currentPid: 51515,
    appBundlePath: "/Applications/本地智控.app",
    relaunchArgs: ["--reconnect-once"],
    env: {
      LOCAL_MCP_HOT_OVERRIDE_ACTIVE: "0.2.2",
      LOCAL_MCP_BUNDLED_APP_DIR: "/Applications/LocalMCP.app/Contents/Resources/app",
    },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  const macScript = await readFile(macRes.scriptPath, "utf8");
  assert.ok(macScript.includes("/usr/bin/ditto -x -k"));
  assert.ok(macScript.includes("/usr/bin/xattr -cr"));
  assert.equal(spawned[2].opts.env.__MCP_UPD_APP, "/Applications/本地智控.app");
  assert.equal(spawned[2].opts.env.__MCP_UPD_RECONNECT, "1");
  assert.equal(spawned[2].opts.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE, undefined);
  assert.equal(spawned[2].opts.env.LOCAL_MCP_BUNDLED_APP_DIR, undefined);
});

test("RuntimeManager constructor safely cleans legacy hot-update junctions and desktop UI guards against shrink/undef regressions", async t => {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const { getHotUpdatePaths } = req("../../desktop/hot-updater.cjs");

  const baseDir = await realpath(await temporary(t));
  const dataDir = await realpath(await temporary(t));
  const bundledAppDir = path.join(baseDir, "bundled-app");
  const realModules = path.join(bundledAppDir, "node_modules");
  await mkdir(path.join(realModules, "@modelcontextprotocol"), { recursive: true });
  await mkdir(path.join(realModules, "dotenv"), { recursive: true });
  await writeFile(path.join(realModules, "dotenv", "package.json"), JSON.stringify({ name: "dotenv", version: "16.0.0" }));
  await writeFile(path.join(bundledAppDir, "package.json"), JSON.stringify({ name: "local-mcp", version: "0.1.0" }));

  const { versionsDir, stagedFile } = getHotUpdatePaths(dataDir);
  const vDir = path.join(versionsDir, "v0.1.3");
  await mkdir(vDir, { recursive: true });
  await writeFile(stagedFile, JSON.stringify({ version: "0.1.3", appDir: vDir }));
  await symlink(realModules, path.join(vDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");

  const manager = new RuntimeManager(bundledAppDir, { dataDir });
  try {
    assert.equal(existsSync(getHotUpdatePaths(dataDir).baseDir), false);
    const dotenvPkg = JSON.parse(await readFile(path.join(realModules, "dotenv", "package.json"), "utf8"));
    assert.equal(dotenvPkg.name, "dotenv");
  } finally {
    await manager.dispose();
  }

  // Verify App.jsx does not reference undefined uiLocale={uiLocale} and all 9 settings/policy blocks + 3 about blocks carry shrink-0
  const appJsx = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.equal(appJsx.includes("uiLocale={uiLocale}"), false);
  assert.equal(appJsx.includes("uiLocale={resolvedLang}"), true);
  const configStart = appJsx.indexOf("[ SYS // CONFIG ]");
  const aboutStart = appJsx.indexOf("[ SYS // ABOUT ]");
  assert.ok(configStart > 0 && aboutStart > configStart);
  const settingsSlice = appJsx.slice(configStart, aboutStart);
  const settingsPanels = settingsSlice.match(/className="hg-panel[^"]*"/g) || [];
  // 9 个原有设置区块 + Web Planner 区块。
  assert.equal(settingsPanels.length, 10);
  for (const panel of settingsPanels) {
    assert.ok(panel.includes("shrink-0"), `Settings panel missing shrink-0: ${panel}`);
  }
  const aboutSlice = appJsx.slice(aboutStart, appJsx.indexOf("</section>", aboutStart));
  const aboutPanels = aboutSlice.match(/className="hg-panel[^"]*"/g) || [];
  assert.equal(aboutPanels.length, 3);
  for (const panel of aboutPanels) {
    assert.ok(panel.includes("shrink-0"), `About panel missing shrink-0: ${panel}`);
  }
  assert.equal(appJsx.includes("hasUpdate || state.updateInfo?.needsFullInstaller"), true);
});

test("update downloader resumes via HTTP Range 206 after disconnects, prunes stale packages, and probes hot vs full mode", async t => {
  const dir = await temporary(t);
  const legacyDir = await temporary(t);
  const payload = Buffer.alloc(128 * 1024);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = (i * 31 + 17) & 0xff;
  }

  let getCount = 0;
  const observedRanges = [];
  const observedIfRanges = [];
  let srvOrigin = "";

  const probeManager = new RuntimeManager(root, {
    dataDir: dir,
    isBundled: true,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    downloadRetryDelaysMs: [15, 15, 15, 15, 15],
    downloadStallTimeoutMs: 5000,
  });
  t.after(() => probeManager.dispose());
  const currentAbi = probeManager.getRuntimeAbi();

  const payloadSha = createHash("sha256").update(payload).digest("hex");
  const resumeAssetName =
    process.platform === "darwin"
      ? "LocalMCP-99.2.0-mac-arm64.zip"
      : process.platform === "linux"
      ? "LocalMCP-99.2.0-linux-x64.AppImage"
      : "LocalMCP-99.2.0-win-x64.msi";
  const resumeExt =
    process.platform === "darwin" ? ".zip" : process.platform === "linux" ? ".appimage" : ".msi";

  const srv = createHttpServer((req, res) => {
    if (req.url === `/${resumeAssetName}`) {
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "content-length": String(payload.length),
          etag: '"msi-etag-v1"',
        });
        res.end();
        return;
      }
      getCount += 1;
      const rangeHeader = String(req.headers.range || "");
      observedRanges.push(rangeHeader);
      observedIfRanges.push(String(req.headers["if-range"] || ""));

      if (getCount === 1) {
        res.writeHead(200, {
          "content-length": String(payload.length),
          "accept-ranges": "bytes",
          etag: '"msi-etag-v1"',
        });
        res.write(payload.subarray(0, 40960), () => {
          setTimeout(() => req.socket.destroy(), 40);
        });
        return;
      }

      const m = rangeHeader.match(/^bytes=(\d+)-$/);
      const start = m ? Number(m[1]) : 0;
      if (getCount === 2) {
        const endChunk = Math.min(payload.length, start + 40960);
        res.writeHead(206, {
          "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
          "content-length": String(payload.length - start),
          etag: '"msi-etag-v1"',
        });
        res.write(payload.subarray(start, endChunk), () => {
          setTimeout(() => req.socket.destroy(), 40);
        });
        return;
      }

      res.writeHead(206, {
        "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
        "content-length": String(payload.length - start),
        etag: '"msi-etag-v1"',
      });
      res.end(payload.subarray(start));
      return;
    }

    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${payloadSha}  ${resumeAssetName}\n`);
      return;
    }

    if (req.url === "/full-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "99.3.0",
          notes: ["全量更新测试"],
          notesI18n: { zh: ["全量更新测试"], en: ["Full update test"], ja: ["フル更新テスト"] },
          releasePage: srvOrigin + "/releases",
          downloads: {
            winSetup: srvOrigin + "/LocalMCP-99.3.0-win-x64.msi",
            macZip: srvOrigin + "/LocalMCP-99.3.0-mac-arm64.zip",
            linuxAppImage: srvOrigin + "/LocalMCP-99.3.0-linux-x64.AppImage",
            linuxArm64AppImage: srvOrigin + "/LocalMCP-99.3.0-linux-x64.AppImage",
          },
        })
      );
      return;
    }

    if (
      req.url === "/LocalMCP-99.3.0-win-x64.msi" ||
      req.url === "/LocalMCP-99.3.0-mac-arm64.zip" ||
      req.url === "/LocalMCP-99.3.0-linux-x64.AppImage"
    ) {
      res.writeHead(200, { "content-length": "155189248" });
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
  srvOrigin = ["http", "://127.0.0.1:", String(srv.address().port)].join("");

  probeManager.updateSources = [srvOrigin + "/full-version.json"];
  const fullUpd = await probeManager.checkForUpdates({ silent: false });
  assert.equal(fullUpd.hasUpdate, true);
  assert.equal(fullUpd.updateMode, "full");
  assert.equal(fullUpd.expectedBytes, 155189248);

  // 3. downloadAndPrepareUpdate resumes across two disconnects via HTTP Range 206 and verifies SHA-256 fail-closed
  const sawRetrying = [];
  probeManager.on("state", (snap) => {
    if (snap?.updateInfo?.retrying) sawRetrying.push(snap.updateInfo.downloadedBytes);
  });
  probeManager.updateInfo.downloadUrl = `${srvOrigin}/${resumeAssetName}`;
  probeManager.updateInfo.checksumsUrl = `${srvOrigin}/SHA256SUMS.txt`;
  probeManager.updateInfo.updateMode = "full";
  probeManager.updateInfo.expectedBytes = payload.length;

  const dlRes = await probeManager.downloadAndPrepareUpdate();
  assert.equal(dlRes.ok, true);
  assert.equal(dlRes.ext, resumeExt);
  assert.equal(dlRes.sha256, payloadSha);
  assert.equal(path.dirname(dlRes.installerPath), probeManager.downloadsDir);
  assert.equal(getCount, 3);
  assert.equal(observedRanges[0], "");
  const r1 = Number(observedRanges[1]?.match(/^bytes=(\d+)-$/)?.[1] || 0);
  const r2 = Number(observedRanges[2]?.match(/^bytes=(\d+)-$/)?.[1] || 0);
  assert.ok(r1 > 0 && r1 <= 40960, `unexpected first resume range: ${observedRanges[1]}`);
  assert.equal(observedIfRanges[1], '"msi-etag-v1"');
  assert.ok(r2 > r1 && r2 <= 81920, `unexpected second resume range: ${observedRanges[2]}`);
  assert.ok(sawRetrying.length >= 2);

  const downloadedBuf = await readFile(dlRes.installerPath);
  assert.ok(downloadedBuf.equals(payload));
  await assert.rejects(() => stat(`${dlRes.installerPath}.part`));
  await assert.rejects(() => stat(`${dlRes.installerPath}.part.meta.json`));
  assert.equal(probeManager.updateInfo.downloading, false);
  assert.equal(probeManager.updateInfo.retrying, false);
  assert.equal(probeManager.updateInfo.downloadProgress, 100);
  assert.equal(probeManager.updateInfo.downloadedBytes, payload.length);
  assert.equal(probeManager.updateInfo.totalBytes, payload.length);

  // Second call reuses existing verified installer without issuing another GET,
  // and flips stale hot-update badge metadata to full mode when falling back
  probeManager.updateInfo = { ...probeManager.updateInfo, updateMode: "hot", expectedBytes: 512 };
  const reuseRes = await probeManager.downloadAndPrepareUpdate();
  assert.equal(reuseRes.reused, true);
  assert.equal(getCount, 3);
  assert.equal(probeManager.updateInfo.updateMode, "full");
  assert.equal(probeManager.updateInfo.expectedBytes, payload.length);

  // 4. pruneDownloadedUpdates removes outdated/expired packages and preserves newer .part + meta
  const outdatedMsi = path.join(probeManager.downloadsDir, "LocalMCP-0.0.1-win-x64.msi");
  const currentPart = path.join(probeManager.downloadsDir, `LocalMCP-${probeManager.appVersion}-win-x64.msi.part`);
  const expiredPart = path.join(probeManager.downloadsDir, "LocalMCP-99.9.9-win-x64.msi.part");
  const keepPart = path.join(probeManager.downloadsDir, "LocalMCP-99.8.8-win-x64.msi.part");
  const keepMeta = `${keepPart}.meta.json`;
  const legacyOldExe = path.join(legacyDir, "LocalMCP-0.0.2-win-x64-setup.exe");
  const unrelatedFile = path.join(probeManager.downloadsDir, "unrelated-notes.txt");

  await writeFile(outdatedMsi, "old");
  await writeFile(currentPart, "cur");
  await writeFile(expiredPart, "expired");
  await writeFile(keepPart, "partial-new");
  await writeFile(keepMeta, JSON.stringify({ url: "https://example.invalid/a.msi", totalBytes: 999 }));
  await writeFile(legacyOldExe, "legacy");
  await writeFile(unrelatedFile, "keep-me");

  const oldDate = new Date(Date.now() - 50 * 60 * 60 * 1000);
  await utimes(expiredPart, oldDate, oldDate);

  const pruneRes = probeManager.pruneDownloadedUpdates({
    scanDirs: [probeManager.downloadsDir, legacyDir],
  });
  assert.ok(pruneRes.removed.includes(outdatedMsi));
  assert.ok(pruneRes.removed.includes(currentPart));
  assert.ok(pruneRes.removed.includes(expiredPart));
  assert.ok(pruneRes.removed.includes(legacyOldExe));
  await assert.rejects(() => stat(outdatedMsi));
  await assert.rejects(() => stat(currentPart));
  await assert.rejects(() => stat(expiredPart));
  await assert.rejects(() => stat(legacyOldExe));
  assert.ok((await stat(keepPart)).isFile());
  assert.ok((await stat(keepMeta)).isFile());
  assert.ok((await stat(unrelatedFile)).isFile());

  // 4b. pruneDownloadedUpdates parses SemVer prerelease tags, removes superseded packages & orphan .verified.json, and cleanupLegacyElectronUpdaterCache removes %LOCALAPPDATA%\local-mcp-updater
  const prevAppVer = probeManager.appVersion;
  try {
    probeManager.appVersion = "0.3.0-beta.21";
    const oldBetaZip = path.join(probeManager.downloadsDir, "LocalMCP-0.3.0-beta.16-win-x64-portable.zip");
    const oldBetaVerified = `${oldBetaZip}.verified.json`;
    const orphanVerified = path.join(probeManager.downloadsDir, "LocalMCP-0.3.0-beta.2-win-x64-portable.zip.verified.json");
    const supersededAppZip = path.join(probeManager.downloadsDir, "LocalMCP-0.3.0-beta.22-app.zip");
    const newestAppZip = path.join(probeManager.downloadsDir, "LocalMCP-0.3.0-beta.24-app.zip");
    const newestAppVerified = `${newestAppZip}.verified.json`;

    await writeFile(oldBetaZip, "old-beta");
    await writeFile(oldBetaVerified, "{}");
    await writeFile(orphanVerified, "{}");
    await writeFile(supersededAppZip, "superseded");
    await writeFile(newestAppZip, "latest-beta");
    await writeFile(newestAppVerified, "{}");

    const betaPrune = probeManager.pruneDownloadedUpdates({
      scanDirs: [probeManager.downloadsDir],
    });
    assert.ok(betaPrune.removed.includes(oldBetaZip));
    assert.ok(betaPrune.removed.includes(oldBetaVerified));
    assert.ok(betaPrune.removed.includes(orphanVerified));
    assert.ok(betaPrune.removed.includes(supersededAppZip));
    assert.ok((await stat(newestAppZip)).isFile());
    assert.ok((await stat(newestAppVerified)).isFile());
  } finally {
    probeManager.appVersion = prevAppVer;
  }

  const fakeLocalAppData = path.join(dir, "FakeLocalAppData");
  const fakeXdgCache = path.join(dir, "FakeXdgCache");
  const legacyUpdaterDir =
    process.platform === "win32"
      ? path.join(fakeLocalAppData, "local-mcp-updater")
      : process.platform === "darwin"
      ? path.join(dir, "Library", "Caches", "local-mcp-updater")
      : path.join(fakeXdgCache, "local-mcp-updater");
  await mkdir(legacyUpdaterDir, { recursive: true });
  await writeFile(path.join(legacyUpdaterDir, "installer.exe"), "legacy-nsis-128mb");
  const updClean = hotUpdater.cleanupLegacyElectronUpdaterCache({
    platform: process.platform,
    env: { LOCALAPPDATA: fakeLocalAppData, XDG_CACHE_HOME: fakeXdgCache },
    homeDir: dir,
  });
  assert.equal(updClean.cleaned, true);
  await assert.rejects(() => stat(legacyUpdaterDir));

  // 5. MSI silent update script forces overwrite of modified unversioned files (REINSTALLMODE=amus) and cleans leftover NSIS entries
  const winSilentScript = hotUpdater.buildWindowsSilentUpdateScript();
  assert.ok(winSilentScript.includes("msiexec.exe") && winSilentScript.includes("'REINSTALLMODE=amus'") && winSilentScript.includes("'/qn'"));
  assert.ok(winSilentScript.includes("Uninstall *.exe"));
  assert.ok(winSilentScript.includes("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall"));
  assert.ok(winSilentScript.includes("WindowsInstaller -ne 1"));
  const installPs1 = await readFile(path.join(root, "scripts", "install.ps1"), "utf8");
  assert.ok(installPs1.includes("'REINSTALLMODE=amus'"));
});

test("macOS DMG guide generator, auto-eject, DMG run detection, and Downloads cert.pem adoption", async t => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const dmgGen = req("../../desktop/build/dmg-guide-gen.cjs");
  const hu = req("../../desktop/hot-updater.cjs");
  const { adoptDownloadedCloudflareCert } = req("../../desktop/runtime-manager.cjs");

  // 1. DMG background PNG header & dimensions
  const pngBuf = dmgGen.createMacDmgBackgroundPng({ width: 540, height: 380 });
  assert.ok(Buffer.isBuffer(pngBuf) && pngBuf.length > 100);
  assert.equal(pngBuf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(pngBuf.subarray(12, 16).toString("ascii"), "IHDR");
  assert.equal(pngBuf.readUInt32BE(16), 540);
  assert.equal(pngBuf.readUInt32BE(20), 380);

  // 2. Offline DMG Install Helper HTML includes zh/en/ja copy, xattr -cr, hdiutil detach, and install.sh fallback
  const helperHtml = dmgGen.createMacDmgInstallHelperHtml({ version: "0.1.10" });
  assert.ok(helperHtml.includes("简体中文"));
  assert.ok(helperHtml.includes("English"));
  assert.ok(helperHtml.includes("日本語"));
  assert.ok(helperHtml.includes("已复制！请打开终端 Command+V 回车"));
  assert.ok(helperHtml.includes("Copied! Open Terminal"));
  assert.ok(helperHtml.includes("コピー完了！ターミナルで"));
  assert.ok(helperHtml.includes('xattr -cr "/Applications/LocalMCP.app"'));
  assert.ok(helperHtml.includes('hdiutil detach "$VOL" -quiet'));
  assert.ok(helperHtml.includes("复制给 AI 助手"));
  assert.ok(helperHtml.includes("https://raw.githubusercontent.com/ssesweb/local-mcp/main/scripts/install.sh"));

  // 3. isRunningFromMacDmgVolume & ejectMountedLocalMcpDmgs
  assert.equal(
    hu.isRunningFromMacDmgVolume("/Volumes/本地智控 v0.1.10/本地智控.app/Contents/MacOS/本地智控", "darwin"),
    true
  );
  assert.equal(
    hu.isRunningFromMacDmgVolume("/Applications/本地智控.app/Contents/MacOS/本地智控", "darwin"),
    false
  );
  assert.equal(
    hu.isRunningFromMacDmgVolume("/Volumes/本地智控 v0.1.10/本地智控.app/Contents/MacOS/本地智控", "win32"),
    false
  );

  const fakeVolumes = path.join(dir, "Volumes");
  await mkdir(path.join(fakeVolumes, "Macintosh HD"), { recursive: true });
  await mkdir(path.join(fakeVolumes, "本地智控 v0.1.9"), { recursive: true });
  await mkdir(path.join(fakeVolumes, "本地智控 v0.1.10"), { recursive: true });
  await mkdir(path.join(fakeVolumes, "LocalMCP 0.1.8"), { recursive: true });
  await mkdir(path.join(fakeVolumes, "OtherDisk"), { recursive: true });

  const detachCalls = [];
  const fakeSpawn = (cmd, args, opts) => {
    detachCalls.push({ cmd, args, opts });
    return { unref() {} };
  };

  const skipWin = hu.ejectMountedLocalMcpDmgs({
    execPath: "/Applications/本地智控.app/Contents/MacOS/本地智控",
    platform: "win32",
    volumesDir: fakeVolumes,
    spawnFn: fakeSpawn,
  });
  assert.equal(skipWin.skipped, true);
  assert.equal(detachCalls.length, 0);

  const ejectRes = hu.ejectMountedLocalMcpDmgs({
    execPath: "/Volumes/本地智控 v0.1.10/本地智控.app/Contents/MacOS/本地智控",
    platform: "darwin",
    volumesDir: fakeVolumes,
    spawnFn: fakeSpawn,
  });
  assert.equal(ejectRes.skipped, false);
  assert.deepEqual(ejectRes.skippedVolumes, ["本地智控 v0.1.10"]);
  assert.equal(detachCalls.length, 2);
  for (const call of detachCalls) {
    assert.equal(call.cmd, "/usr/bin/hdiutil");
    assert.equal(call.args[0], "detach");
    assert.equal(call.args[2], "-quiet");
    assert.equal(call.opts.detached, true);
    assert.equal(call.opts.stdio, "ignore");
  }
  const detachedNames = detachCalls.map(c => path.basename(c.args[1])).sort();
  assert.deepEqual(detachedNames, ["LocalMCP 0.1.8", "本地智控 v0.1.9"]);

  const macUpdateScript = hu.buildMacSilentUpdateScript();
  assert.ok(macUpdateScript.includes("/usr/bin/hdiutil detach"));
  const macMoveScript = hu.buildMacMoveFromDmgScript();
  assert.ok(macMoveScript.includes("/usr/bin/ditto"));
  assert.ok(macMoveScript.includes("/usr/bin/xattr -cr"));
  assert.ok(macMoveScript.includes("/usr/bin/hdiutil detach"));

  // 4. Downloads/cert.pem fallback adoption
  const fakeHome = path.join(dir, "fake-home");
  const fakeDownloads = path.join(fakeHome, "Downloads");
  await mkdir(fakeDownloads, { recursive: true });
  const dlCert = path.join(fakeDownloads, "cert.pem");
  const targetCert = path.join(fakeHome, ".cloudflared", "cert.pem");
  const sessionStart = Date.now();

  // Stale cert should be ignored
  await writeFile(dlCert, "-----BEGIN ARGO TUNNEL TOKEN-----\nabc\n-----END ARGO TUNNEL TOKEN-----\n");
  const staleTime = new Date(sessionStart - 10_000);
  await utimes(dlCert, staleTime, staleTime);
  const staleRes = adoptDownloadedCloudflareCert({ startedAt: sessionStart, homeDir: fakeHome });
  assert.equal(staleRes.adopted, false);
  assert.equal(staleRes.reason, "stale");

  // Invalid content should be ignored
  await writeFile(dlCert, "not a cloudflare tunnel token");
  const freshTime = new Date(sessionStart + 500);
  await utimes(dlCert, freshTime, freshTime);
  const badRes = adoptDownloadedCloudflareCert({ startedAt: sessionStart, homeDir: fakeHome });
  assert.equal(badRes.adopted, false);
  assert.equal(badRes.reason, "invalid_token");

  // Valid fresh cert should be moved into ~/.cloudflared/cert.pem
  const validCert = "-----BEGIN ARGO TUNNEL TOKEN-----\nVALIDTOKEN==\n-----END ARGO TUNNEL TOKEN-----\n";
  await writeFile(dlCert, validCert);
  await utimes(dlCert, freshTime, freshTime);
  const okRes = adoptDownloadedCloudflareCert({ startedAt: sessionStart, homeDir: fakeHome });
  assert.equal(okRes.adopted, true);
  assert.equal(await readFile(targetCert, "utf8"), validCert);
  await assert.rejects(() => stat(dlCert));
});

test("injectWixUninstallCleanup injects non-upgrade WiX CustomAction and win-uninstall-cleanup.ps1 passes PowerShell AST check", async t => {
  const { injectWixUninstallCleanup } = await import("../../desktop/build/build-release.cjs");

  const sampleWithSeq = `<?xml version="1.0" encoding="UTF-8"?>
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Product Id="*" Name="本地智控" UpgradeCode="00000000-0000-0000-0000-000000000000" Version="0.1.10" Manufacturer="Test">
    <MajorUpgrade AllowDowngrades="no"/>
    <UI>
      <Publish Dialog="WelcomeDlg" Control="Next" Event="NewDialog" Value="InstallScopeDlg" Order="2">NOT Installed</Publish>
    </UI>
    <CustomAction Id="runAfterFinish" FileKey="mainExecutable" ExeCommand="" Execute="immediate" Impersonate="yes" Return="asyncNoWait"/>
    <InstallExecuteSequence>
      <Custom Action="runAfterFinish" After="InstallFinalize">NOT Installed AND UILevel >= 4</Custom>
    </InstallExecuteSequence>
  </Product>
</Wix>`;

  const patched = injectWixUninstallCleanup(sampleWithSeq, { streamlineWizard: true });
  assert.ok(patched.includes('Schedule="afterInstallInitialize"'));
  assert.ok(patched.includes('AllowSameVersionUpgrades="yes"'));
  assert.ok(patched.includes('IgnoreRemoveFailure="yes"'));
  assert.ok(patched.includes('Property="ALLUSERS" Value="{}"'));
  assert.ok(patched.includes('Event="DoAction" Value="FindRelatedProducts"'));
  assert.ok(patched.includes('Id="cleanupOnUninstall"'));
  assert.ok(patched.includes("win-uninstall-cleanup.ps1"));
  assert.ok(patched.includes('<Custom Action="cleanupOnUninstall" After="InstallInitialize"><![CDATA[REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE]]></Custom>'));
  assert.equal(injectWixUninstallCleanup(patched, { streamlineWizard: true }), patched, "injection must be idempotent");

  const sampleNoSeq = `<?xml version="1.0" encoding="UTF-8"?>
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Product Id="*" Name="本地智控" UpgradeCode="00000000-0000-0000-0000-000000000000" Version="0.1.10" Manufacturer="Test">
  </Product>
</Wix>`;
  const patchedNoSeq = injectWixUninstallCleanup(sampleNoSeq);
  assert.ok(patchedNoSeq.includes("<InstallExecuteSequence>"));
  assert.ok(patchedNoSeq.includes('Id="cleanupOnUninstall"'));
  assert.ok(patchedNoSeq.includes('REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE'));

  if (process.platform === "win32") {
    const ps1Path = path.join(root, "desktop", "win-uninstall-cleanup.ps1");
    const astCheck = (filePath) => {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:PS1_PATH, [ref]$null, [ref]$errors); if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 } else { Write-Output 'AST_OK' }`,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, PS1_PATH: filePath },
        }
      );
      assert.ok(out.includes("AST_OK"));
    };
    astCheck(ps1Path);

    const dir = await temporary(t);
    const tmpUninst = path.join(dir, "win-uninst-check.ps1");
    await writeFile(tmpUninst, "\uFEFF" + hotUpdater.buildWindowsUninstallScript() + "\r\n", "utf8");
    astCheck(tmpUninst);
  }
});

test("Windows portable updater script preserves data and portable.flag, and macOS updater migrates legacy bundle name", async t => {
  const outDir = await temporary(t);
  const psScript = hotUpdater.buildWindowsPortableUpdateScript();
  assert.ok(psScript.includes("portable.flag"));
  assert.ok(psScript.includes("ZipFile]::OpenRead"));
  assert.ok(psScript.includes("Zip Slip"));
  assert.ok(psScript.includes("Invoke-SmokeTestExe"));
  assert.ok(psScript.includes("LOCAL_MCP_SMOKE_DATA_DIR"));
  assert.ok(psScript.includes("__MCP_UPD_INSTALL_DIR"));
  const zipPath = path.join(outDir, "LocalMCP-0.2.5-win-x64-portable.zip");
  const installDir = path.join(outDir, "LocalMCP-Portable");
  const spawnedPortable = [];
  hotUpdater.launchWindowsPortableUpdater({
    zipPath,
    installDir,
    currentPid: 99999,
    relaunchArgs: ["--hot-relaunch", "--silent"],
    spawnFn: (cmd, args, opts) => {
      spawnedPortable.push({ cmd, args, opts });
      return { unref() {} };
    },
    tmpDir: outDir,
  });
  assert.equal(spawnedPortable.length, 1);
  assert.equal(spawnedPortable[0].opts.env.__MCP_UPD_ZIP, zipPath);
  assert.equal(spawnedPortable[0].opts.env.__MCP_UPD_INSTALL_DIR, installDir);

  // macOS DMG move defaults to /Applications/LocalMCP.app and silent updater migrates 本地智控.app -> LocalMCP.app
  const dmgMoveRes = hotUpdater.launchMacDmgMoveToApplications({
    currentAppPath: "/Volumes/LocalMCP v0.1.15/LocalMCP.app",
    volumePath: "/Volumes/LocalMCP v0.1.15",
    currentPid: 99999,
    spawnFn: () => ({ unref() {} }),
    tmpDir: outDir,
  });
  assert.equal(dmgMoveRes.targetAppPath, "/Applications/LocalMCP.app");
  const dmgScript = await readFile(dmgMoveRes.scriptPath, "utf8");
  assert.ok(dmgScript.includes('"/Applications/本地智控.app"'));

  const macUpdScript = hotUpdater.buildMacSilentUpdateScript();
  assert.ok(macUpdScript.includes('OLD_BASE" = "本地智控.app"'));
  assert.ok(macUpdScript.includes('TARGET_APP="${APP_PARENT}/LocalMCP.app"'));
  assert.ok(macUpdScript.includes('/usr/bin/xattr -cr "$TARGET_APP"'));
  assert.ok(macUpdScript.includes('"$LAUNCH_APP"'));
});

test("cleanCachesAndInjections cleans legacy hot-update junctions safely and protects target node_modules", async t => {
  const hotUpdater = (await import("../../desktop/hot-updater.cjs")).default;
  const { RuntimeManager } = (await import("../../desktop/runtime-manager.cjs")).default;
  const mainSource = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  const relaunchCalls = [...mainSource.matchAll(/(?:app\.relaunch|launchMacAppRelaunch)\(/g)];
  assert.ok(relaunchCalls.length >= 2, "expected relaunch calls in desktop/main.cjs");
  for (const m of relaunchCalls) {
    const windowBefore = mainSource.slice(Math.max(0, m.index - 600), m.index);
    assert.match(windowBefore, /delete process\.env\.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;/);
    assert.match(windowBefore, /delete process\.env\.LOCAL_MCP_BUNDLED_APP_DIR;/);
  }

  const sandbox = await temporary(t);
  const cleanDataDir = path.join(sandbox, "data");
  const fakeHome = path.join(sandbox, "home");
  const bundledAppDir = path.join(sandbox, "bundled");
  const bundledModules = path.join(bundledAppDir, "node_modules");
  await mkdir(path.join(bundledModules, "@modelcontextprotocol"), { recursive: true });
  await mkdir(path.join(bundledModules, "dotenv"), { recursive: true });
  await writeFile(path.join(bundledModules, "dotenv", "package.json"), "{\"name\":\"dotenv\"}", "utf8");
  await mkdir(fakeHome, { recursive: true });

  const hotPaths = hotUpdater.getHotUpdatePaths(cleanDataDir);
  const oldVerDir = path.join(hotPaths.versionsDir, "v0.1.17");
  await mkdir(path.join(oldVerDir, "desktop"), { recursive: true });
  await writeFile(path.join(oldVerDir, "desktop", "main.cjs"), "// stub", "utf8");
  await symlink(bundledModules, path.join(oldVerDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(hotPaths.activeFile, JSON.stringify({ version: "0.1.19", appDir: oldVerDir }, null, 2), "utf8");

  const rmgr = new RuntimeManager(root, { dataDir: cleanDataDir, binDir: path.join(sandbox, "bin") });
  const res = await rmgr.cleanCachesAndInjections({ homedir: fakeHome });
  assert.equal(res.ok, true);
  assert.equal(existsSync(hotPaths.baseDir), false);
  assert.ok((await stat(path.join(bundledModules, "dotenv", "package.json"))).isFile());
});

test("release E2E gates verify renderer-dist integrity, mainProcessHash split-brain detection, and real wscript detached survival", async t => {
  const hotUpdater = (await import("../../desktop/hot-updater.cjs")).default;
  const { verifyRendererDistIntegrity, verifyWindowsDetachedSurvival } = await import("../verify-release-e2e.mjs");

  verifyRendererDistIntegrity(root, "repo-root");

  const fakeApp = await temporary(t);
  await mkdir(path.join(fakeApp, "desktop"), { recursive: true });
  await writeFile(path.join(fakeApp, "desktop", "main.cjs"), "// v1\r\n", "utf8");
  await writeFile(path.join(fakeApp, "desktop", "preload.cjs"), "// p1\n", "utf8");
  await writeFile(path.join(fakeApp, "desktop", "hot-updater.cjs"), "// h1\n", "utf8");
  const h1 = hotUpdater.computeMainProcessHash(fakeApp);
  assert.ok(h1.length === 16);
  // CRLF vs LF normalization must produce identical hash across Windows & Unix
  await writeFile(path.join(fakeApp, "desktop", "main.cjs"), "// v1\n", "utf8");
  assert.equal(hotUpdater.computeMainProcessHash(fakeApp), h1);
  // Real main-process code change must change mainProcessHash (including runtime-manager & device-icon)
  await writeFile(path.join(fakeApp, "desktop", "main.cjs"), "// v2-new-ipc\n", "utf8");
  const h2 = hotUpdater.computeMainProcessHash(fakeApp);
  assert.notEqual(h2, h1);
  await writeFile(path.join(fakeApp, "desktop", "runtime-manager.cjs"), "// rm-v1\n", "utf8");
  const h3 = hotUpdater.computeMainProcessHash(fakeApp);
  assert.notEqual(h3, h2);
  await writeFile(path.join(fakeApp, "desktop", "runtime-manager.cjs"), "// rm-v2-readLogsPage\n", "utf8");
  assert.notEqual(hotUpdater.computeMainProcessHash(fakeApp), h3);

  // Every top-level desktop/*.cjs module must be packaged in both Windows and macOS release builders
  const winReleaseSrc = await readFile(path.join(root, "desktop", "build", "build-release.cjs"), "utf8");
  const macReleaseSrc = await readFile(path.join(root, "desktop", "build", "build-release-mac.cjs"), "utf8");
  const desktopEntries = await readdir(path.join(root, "desktop"), { withFileTypes: true });
  for (const ent of desktopEntries) {
    if (!ent.isFile() || !ent.name.endsWith(".cjs")) continue;
    const rel = `desktop/${ent.name}`;
    assert.ok(winReleaseSrc.includes(`"${rel}"`), `${rel} must be packaged in desktop/build/build-release.cjs`);
    assert.ok(macReleaseSrc.includes(`"${rel}"`), `${rel} must be packaged in desktop/build/build-release-mac.cjs`);
  }

  if (process.platform === "win32") {
    await verifyWindowsDetachedSurvival();
  }
});

test("healWindowsInstalledShortcuts cleans dead Program Files public links, repairs empty AppsFolder user shortcuts, and preserves intentional desktop deletion", async (t) => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const hu = req("../../desktop/hot-updater.cjs");

  const localAppData = path.join(dir, "LocalAppData");
  const canonicalDir = path.join(localAppData, "Programs", "LocalMCP");
  const canonicalExe = path.join(canonicalDir, "LocalMCP.exe");
  await mkdir(canonicalDir, { recursive: true });
  await writeFile(canonicalExe, "MZ-stub", "utf8");

  const userDesktopDir = path.join(dir, "UserDesktop");
  const userProgramsDir = path.join(dir, "UserStartMenu");
  const publicDesktopDir = path.join(dir, "PublicDesktop");
  const publicProgramsDir = path.join(dir, "PublicStartMenu");
  for (const d of [userDesktopDir, userProgramsDir, publicDesktopDir, publicProgramsDir]) {
    await mkdir(d, { recursive: true });
  }

  const fakeLinks = new Map();
  const fakeShell = {
    readShortcutLink(lnkPath) {
      const raw = fakeLinks.get(lnkPath);
      if (raw === "THROW_APPSFOLDER") {
        throw new Error("Failed to read shortcut link");
      }
      return raw || { target: "" };
    },
    writeShortcutLink(lnkPath, _op, details) {
      fakeLinks.set(lnkPath, { ...details });
      writeFileSync(lnkPath, JSON.stringify(details), "utf8");
      return true;
    },
  };

  const pubDeskLnk = path.join(publicDesktopDir, "本地智控.lnk");
  const pubSmLnk = path.join(publicProgramsDir, "本地智控.lnk");
  const legacyUserDeskLnk = path.join(userDesktopDir, "本地智控.lnk");
  const userDeskLnk = path.join(userDesktopDir, "LocalMCP.lnk");
  const userSmLnk = path.join(userProgramsDir, "LocalMCP.lnk");

  // Case 1: Dead legacy Public shortcuts + broken legacy user desktop .lnk + missing user Start Menu .lnk -> cleanly migrates to LocalMCP.lnk
  await writeFile(pubDeskLnk, "dead-pub-desk", "utf8");
  fakeLinks.set(pubDeskLnk, { target: path.join(dir, "Program Files", "LocalMCP", "LocalMCP.exe") });
  await writeFile(pubSmLnk, "dead-pub-sm", "utf8");
  fakeLinks.set(pubSmLnk, { target: path.join(dir, "Program Files", "LocalMCP", "LocalMCP.exe") });
  await writeFile(legacyUserDeskLnk, "appsfolder-pidl", "utf8");
  fakeLinks.set(legacyUserDeskLnk, "THROW_APPSFOLDER");

  const res1 = hu.healWindowsInstalledShortcuts({
    execPath: canonicalExe,
    platform: "win32",
    env: { LOCALAPPDATA: localAppData },
    shellApi: fakeShell,
    dirs: { userDesktopDir, userProgramsDir, publicDesktopDir, publicProgramsDir },
  });

  assert.equal(res1.healed, true);
  assert.equal(existsSync(pubDeskLnk), false);
  assert.equal(existsSync(pubSmLnk), false);
  assert.equal(existsSync(legacyUserDeskLnk), false);
  assert.equal(existsSync(userSmLnk), true);
  assert.equal(existsSync(userDeskLnk), true);
  assert.equal(fakeLinks.get(userSmLnk).target, canonicalExe);
  assert.equal(fakeLinks.get(userDeskLnk).target, canonicalExe);

  // Case 2: Subsequent boot with healthy shortcuts is a no-op; if user intentionally deletes healthy desktop shortcut, do not recreate it
  const res2 = hu.healWindowsInstalledShortcuts({
    execPath: canonicalExe,
    platform: "win32",
    env: { LOCALAPPDATA: localAppData },
    shellApi: fakeShell,
    dirs: { userDesktopDir, userProgramsDir, publicDesktopDir, publicProgramsDir },
  });
  assert.equal(res2.healed, false);

  await rm(userDeskLnk, { force: true });
  fakeLinks.delete(userDeskLnk);
  const res3 = hu.healWindowsInstalledShortcuts({
    execPath: canonicalExe,
    platform: "win32",
    env: { LOCALAPPDATA: localAppData },
    shellApi: fakeShell,
    dirs: { userDesktopDir, userProgramsDir, publicDesktopDir, publicProgramsDir },
  });
  assert.equal(res3.healed, false);
  assert.equal(existsSync(userDeskLnk), false);
  assert.equal(existsSync(userSmLnk), true);
});

test("security hardening: path guards, Zip Slip blocking, fail-closed SHA-256, rollout/killSwitch/circuit, and LKG rollback", async t => {
  const dir = await temporary(t);
  const { verifyBinaryHeader } = await import("../../desktop/build/release-bins.cjs").then((m) => m.default || m);

  // 1. Path guards block roots, shallow paths, user Downloads/Desktop/AppData, and symlink dirs
  const fakeHome = path.join(dir, "Users", "alice");
  const fakeDownloads = path.join(fakeHome, "Downloads");
  const fakeDesktop = path.join(fakeHome, "Desktop");
  const fakeAppData = path.join(fakeHome, "AppData", "Roaming");
  await mkdir(fakeDownloads, { recursive: true });
  await mkdir(fakeDesktop, { recursive: true });
  await mkdir(fakeAppData, { recursive: true });

  assert.equal(hotUpdater.isProtectedSystemOrUserRoot("C:\\", { platform: "win32", homedir: fakeHome }), true);
  assert.equal(hotUpdater.isProtectedSystemOrUserRoot("/", { platform: "darwin", homedir: "/Users/alice" }), true);
  assert.equal(hotUpdater.isProtectedSystemOrUserRoot("/Applications", { platform: "darwin", homedir: "/Users/alice" }), true);
  assert.equal(hotUpdater.isProtectedSystemOrUserRoot(fakeDownloads, { platform: "win32", homedir: fakeHome }), true);
  assert.equal(hotUpdater.isProtectedSystemOrUserRoot(fakeDesktop, { platform: "win32", homedir: fakeHome }), true);
  assert.equal(hotUpdater.isProtectedSystemOrUserRoot(fakeAppData, { platform: "win32", homedir: fakeHome }), true);

  assert.equal(
    hotUpdater.validateSafeInstallDir(fakeDownloads, { expectedMode: "portable", platform: "win32", homedir: fakeHome }).ok,
    false
  );
  const badPortableDir = path.join(dir, "RandomUserProject");
  await mkdir(badPortableDir, { recursive: true });
  const badPortableCheck = hotUpdater.validateSafeInstallDir(badPortableDir, {
    expectedMode: "portable",
    requireExistingMarkers: true,
    platform: "win32",
    homedir: fakeHome,
  });
  assert.equal(badPortableCheck.ok, false);
  assert.equal(badPortableCheck.reason, "missing_portable_markers");
  const goodPortableDir = path.join(dir, "Apps", "LocalMCP-Portable");
  await mkdir(path.join(goodPortableDir, "resources", "app"), { recursive: true });
  await writeFile(path.join(goodPortableDir, "portable.flag"), "portable=1\n");
  await writeFile(path.join(goodPortableDir, "LocalMCP.exe"), "MZ");
  await writeFile(path.join(goodPortableDir, "resources", "app", "package.json"), "{}");
  assert.equal(
    hotUpdater.validateSafeInstallDir(goodPortableDir, {
      expectedMode: "portable",
      requireExistingMarkers: true,
      platform: "win32",
      homedir: fakeHome,
    }).ok,
    true
  );

  assert.equal(hotUpdater.validateSafeDataDir(fakeAppData, { platform: "win32", homedir: fakeHome }).ok, false);
  assert.equal(hotUpdater.validateSafeDataDir(path.join(dir, "MyRepo"), { platform: "win32", homedir: fakeHome }).ok, false);
  assert.equal(
    hotUpdater.validateSafeDataDir(path.join(fakeAppData, "local-mcp"), { platform: "win32", homedir: fakeHome }).ok,
    true
  );
  assert.equal(
    hotUpdater.validateSafeDataDir(path.join(goodPortableDir, "data"), {
      requireExistingMarkers: true,
      platform: "win32",
      homedir: fakeHome,
    }).ok,
    true
  );
  const macAppDir = path.join(dir, "Apps", "LocalMCP.app");
  await mkdir(path.join(macAppDir, "Contents", "MacOS"), { recursive: true });
  assert.equal(hotUpdater.validateSafeMacAppBundle("/Applications", { homedir: "/Users/alice" }).ok, false);
  assert.equal(hotUpdater.validateSafeMacAppBundle("/Applications/LocalMCP.app", { homedir: "/Users/alice" }).ok, true);
  assert.equal(hotUpdater.validateSafeMacAppBundle(macAppDir, { homedir: fakeHome, requireExisting: true }).ok, true);

  assert.throws(
    () =>
      hotUpdater.launchWindowsPortableUpdater({
        zipPath: path.join(dir, "u.zip"),
        installDir: fakeDownloads,
        env: { USERPROFILE: fakeHome },
        spawnFn: () => ({ unref() {} }),
        tmpDir: dir,
      }),
    /unsafe portable installDir/i
  );
  assert.throws(
    () =>
      hotUpdater.launchWindowsUninstallScript({
        installDir: goodPortableDir,
        dataDir: fakeAppData,
        purgeAllData: true,
        env: { USERPROFILE: fakeHome, APPDATA: fakeAppData },
        spawnFn: () => ({ unref() {} }),
        tmpDir: dir,
      }),
    /unsafe uninstall dataDir/i
  );
  assert.throws(
    () =>
      hotUpdater.launchMacUninstallScript({
        appBundlePath: "/Applications",
        dataDir: "/Users/alice",
        purgeAllData: true,
        spawnFn: () => ({ unref() {} }),
        tmpDir: dir,
      }),
    /unsafe macOS uninstall appBundlePath/i
  );

  // 2. Zip Slip & absolute/drive entry validation
  const stageRoot = path.join(dir, "stage");
  assert.equal(hotUpdater.validateArchiveEntryPath("../../evil.txt", stageRoot).ok, false);
  assert.equal(hotUpdater.validateArchiveEntryPath("sub/../../evil.txt", stageRoot).ok, false);
  assert.equal(hotUpdater.validateArchiveEntryPath("/etc/passwd", stageRoot).ok, false);
  assert.equal(hotUpdater.validateArchiveEntryPath("C:\\Windows\\system.ini", stageRoot).ok, false);
  assert.equal(hotUpdater.validateArchiveEntryPath("a\0b.txt", stageRoot).ok, false);
  assert.equal(hotUpdater.validateArchiveEntryPath("LocalMCP/resources/app/package.json", stageRoot).ok, true);

  // 3. Fail-closed SHA-256 verification, sha256Map preservation across sources, rollout & killSwitch, circuit breaker
  const payload = Buffer.alloc(64 * 1024, 0x5a);
  const validSha = createHash("sha256").update(payload).digest("hex");
  const platAsset =
    process.platform === "darwin"
      ? "LocalMCP-8.8.8-mac-arm64.zip"
      : process.platform === "linux"
      ? "LocalMCP-8.8.8-linux-x64.AppImage"
      : "LocalMCP-8.8.8-win-x64.msi";
  let mode = "no_sums";
  let srvOrigin = "";
  const srv = createHttpServer((req, res) => {
    if (req.url === "/gh-release") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          tag_name: "v8.8.8",
          html_url: srvOrigin + "/release",
          body: "- release note",
          assets: [
            {
              name: platAsset,
              browser_download_url: `${srvOrigin}/${platAsset}`,
              size: payload.length,
              digest: `sha256:${validSha}`,
            },
          ],
        })
      );
      return;
    }
    if (req.url === "/manifest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "8.8.8",
          ...(mode === "kill_switch" ? { killSwitch: true } : {}),
          ...(mode === "rollout_zero" ? { rolloutPercent: 0 } : {}),
          ...(mode === "blocked_ver" ? { blockedVersions: ["8.8.8"] } : {}),
          notesI18n: { zh: ["中文"], en: ["EN"], ja: ["JA"] },
          releasePage: srvOrigin + "/release",
          downloads: {
            winSetup: `${srvOrigin}/LocalMCP-8.8.8-win-x64.msi`,
            macZip: `${srvOrigin}/LocalMCP-8.8.8-mac-arm64.zip`,
            linuxAppImage: `${srvOrigin}/LocalMCP-8.8.8-linux-x64.AppImage`,
            linuxArm64AppImage: `${srvOrigin}/LocalMCP-8.8.8-linux-x64.AppImage`,
          },
        })
      );
      return;
    }
    if (req.url === `/${platAsset}`) {
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": String(payload.length) }).end();
        return;
      }
      res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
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

  const failClosedDir = path.join(dir, "fail-closed-data");
  const mgrNoSums = new RuntimeManager(root, {
    dataDir: failClosedDir,
    isBundled: true,
    mode: "installed",
    updateSources: [srvOrigin + "/manifest.json"],
    allowLoopbackPatchForTests: true,
  });
  t.after(() => mgrNoSums.dispose());
  await mgrNoSums.checkForUpdates({ silent: false });
  await assert.rejects(() => mgrNoSums.downloadAndPrepareUpdate(), /SHA-256/);
  assert.equal(existsSync(path.join(mgrNoSums.downloadsDir, platAsset)), false);

  // When GitHub release + manifest.json merge, sha256Map from gh-release must NOT be wiped by manifest.json
  mgrNoSums.updateSources = [srvOrigin + "/gh-release", srvOrigin + "/manifest.json"];
  const mergedUpd = await mgrNoSums.checkForUpdates({ silent: false });
  assert.equal(mergedUpd.sha256Map[platAsset], validSha);
  const dlOk = await mgrNoSums.downloadAndPrepareUpdate();
  assert.equal(dlOk.sha256, validSha);

  // Stale .verified.json lacking expectedShaVerified: true must be rejected by hasVerifiedFullInstaller
  const verifiedJsonPath = path.join(mgrNoSums.downloadsDir, `${platAsset}.verified.json`);
  const parsedV = JSON.parse(await readFile(verifiedJsonPath, "utf8"));
  delete parsedV.expectedShaVerified;
  await writeFile(verifiedJsonPath, JSON.stringify(parsedV), "utf8");
  assert.equal(mgrNoSums.hasVerifiedFullInstaller("8.8.8", `${srvOrigin}/${platAsset}`, mergedUpd.sha256Map), false);

  // Kill Switch & rollout & circuit breaker gates
  mode = "kill_switch";
  const killed = await mgrNoSums.checkForUpdates({ silent: false });
  assert.equal(killed.killSwitch, true);
  assert.equal(killed.hasUpdate, false);
  assert.equal(killed.readyToApply, false);

  mode = "rollout_zero";
  const zeroRoll = await mgrNoSums.checkForUpdates({ silent: false });
  assert.equal(zeroRoll.hasUpdate, true);
  assert.equal(zeroRoll.rolloutAllowed, false);
  const skippedRoll = await mgrNoSums.prepareFullUpdateIfCompatible({ silent: true });
  assert.equal(skippedRoll.mode, "skipped");

  mode = "blocked_ver";
  const blockedVer = await mgrNoSums.checkForUpdates({ silent: false });
  assert.equal(blockedVer.hasUpdate, false);

  // Circuit breaker backoff & 3-strike open
  const circuitDir = path.join(dir, "circuit-data");
  assert.equal(hotUpdater.isUpdateBlockedByCircuit(circuitDir, "9.0.0").blocked, false);
  const f1 = hotUpdater.recordUpdateApplyFailure(circuitDir, "9.0.0", "err1", { nowMs: 1_000_000 });
  assert.equal(f1.circuitOpen, false);
  assert.equal(hotUpdater.isUpdateBlockedByCircuit(circuitDir, "9.0.0", { nowMs: 1_001_000 }).blocked, true);
  hotUpdater.recordUpdateApplyFailure(circuitDir, "9.0.0", "err2", { nowMs: 2_000_000 });
  const f3 = hotUpdater.recordUpdateApplyFailure(circuitDir, "9.0.0", "err3", { nowMs: 3_000_000 });
  assert.equal(f3.circuitOpen, true);
  assert.equal(hotUpdater.isUpdateBlockedByCircuit(circuitDir, "9.0.0", { nowMs: 9_999_999_999 }).circuitOpen, true);
  hotUpdater.recordUpdateApplySuccess(circuitDir, "9.0.0");
  assert.equal(hotUpdater.isUpdateBlockedByCircuit(circuitDir, "9.0.0").blocked, false);

  // Binary format header validator rejects junk/HTML payloads and accepts PE x64
  const badBin = path.join(dir, "bad.exe");
  await writeFile(badBin, "<html>502 Bad Gateway</html>");
  assert.equal(verifyBinaryHeader(badBin, "win32", "x64"), false);
  const peHeader = Buffer.alloc(128, 0);
  peHeader[0] = 0x4d;
  peHeader[1] = 0x5a;
  peHeader.writeUInt32LE(64, 0x3c);
  peHeader.write("PE\0\0", 64, "ascii");
  peHeader.writeUInt16LE(0x8664, 68);
  const goodPe = path.join(dir, "good.exe");
  await writeFile(goodPe, peHeader);
  assert.equal(verifyBinaryHeader(goodPe, "win32", "x64"), true);
  assert.equal(verifyBinaryHeader(goodPe, "win32", "arm64"), false);

  // 4. Windows fault-injection tests: AST check, Zip Slip rejection, Junction safety, & LKG rollback simulation
  if (process.platform === "win32") {
    const astCmd = "$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile($env:F,[ref]$null,[ref]$e);if($e.Count -gt 0){$e|ForEach-Object{Write-Error ($_.Message)};exit 1}";
    for (const [name, src] of [
      ["winSilent", hotUpdater.buildWindowsSilentUpdateScript()],
      ["winPortable", hotUpdater.buildWindowsPortableUpdateScript()],
      ["winFastSwap", hotUpdater.buildWindowsFastSwapScript()],
      ["winOverlay", hotUpdater.buildWinCutoverOverlayPs()],
      ["winUninstall", hotUpdater.buildWindowsUninstallScript()],
    ]) {
      const f = path.join(dir, `ast-${name}.ps1`);
      await writeFile(f, "\uFEFF" + src + "\r\n", "utf8");
      execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", astCmd], {
        env: { ...process.env, F: f },
      });
    }

    // Fault-injection A: Real PowerShell Zip Slip detection blocks ../../evil.txt
    const zipSlipFile = path.join(dir, "slip.zip");
    const escapeSentinel = path.join(dir, "escaped-sentinel.txt");
    await writeFile(
      zipSlipFile,
      buildRawTestZipBuffer([
        { name: "../../escaped-sentinel.txt", data: "PWNED" },
        { name: "LocalMCP.exe", data: "MZ" },
      ])
    );
    const slipStage = path.join(dir, "slip-stage");
    const slipScript = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      `$stageDir = '${slipStage.replace(/'/g, "''")}'`,
      `$zipPath = '${zipSlipFile.replace(/'/g, "''")}'`,
      "New-Item -ItemType Directory -Force -Path $stageDir | Out-Null",
      "$stagePrefix = [System.IO.Path]::GetFullPath($stageDir).TrimEnd('\\') + '\\'",
      "$zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)",
      "try {",
      "  foreach ($entry in $zip.Entries) {",
      "    $rawName = [string]$entry.FullName",
      "    if ($rawName.Contains('..') -or $rawName.StartsWith('/') -or $rawName.StartsWith('\\') -or ($rawName -match '^[A-Za-z]:')) { throw \"ZIP_SLIP_BLOCKED:$rawName\" }",
      "    $destFile = [System.IO.Path]::GetFullPath((Join-Path $stageDir ($rawName.Replace('/', '\\').TrimStart('\\'))))",
      "    if (-not $destFile.StartsWith($stagePrefix, [StringComparison]::OrdinalIgnoreCase)) { throw \"ZIP_SLIP_BLOCKED:$rawName\" }",
      "  }",
      "} finally { $zip.Dispose() }",
    ].join("\r\n");
    const slipPs1 = path.join(dir, "slip-check.ps1");
    await writeFile(slipPs1, "\uFEFF" + slipScript + "\r\n", "utf8");
    assert.throws(
      () => execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", slipPs1], { stdio: "pipe" }),
      /ZIP_SLIP_BLOCKED/
    );
    assert.equal(existsSync(escapeSentinel), false);

    // Fault-injection B: win-uninstall-cleanup.ps1 Remove-SafeDirectoryTree preserves junction targets
    const jTarget = path.join(dir, "junction-target");
    const jDataRoot = path.join(dir, "fake-appdata", "local-mcp");
    const jHotDir = path.join(jDataRoot, ".mcp-artifacts", "hot-update", "v0.1.0");
    await mkdir(jTarget, { recursive: true });
    await writeFile(path.join(jTarget, "important.txt"), "MUST_SURVIVE", "utf8");
    await mkdir(jHotDir, { recursive: true });
    await symlink(jTarget, path.join(jHotDir, "node_modules"), "junction");

    const cleanupSrc = await readFile(path.join(root, "desktop", "win-uninstall-cleanup.ps1"), "utf8");
    const funcExtract = cleanupSrc.slice(
      cleanupSrc.indexOf("function Remove-ReparseDir"),
      cleanupSrc.indexOf("$appData = [Environment]")
    );
    const jTestPs1 = path.join(dir, "jtest.ps1");
    await writeFile(
      jTestPs1,
      "\uFEFF" +
        funcExtract +
        `\r\nRemove-SafeDirectoryTree -TargetPath '${path.join(jDataRoot, ".mcp-artifacts", "hot-update").replace(/'/g, "''")}' -ExpectedParent '${jDataRoot.replace(/'/g, "''")}'\r\n`,
      "utf8"
    );
    execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", jTestPs1]);
    assert.equal(existsSync(path.join(jDataRoot, ".mcp-artifacts", "hot-update")), false);
    assert.equal(await readFile(path.join(jTarget, "important.txt"), "utf8"), "MUST_SURVIVE");

    // Fault-injection C: Portable LKG rollback restores working app when staged LocalMCP.exe fails --smoke-test
    const portDir = path.join(dir, "InstalledPortable", "LocalMCP");
    await mkdir(path.join(portDir, "resources", "app", "desktop"), { recursive: true });
    await mkdir(path.join(portDir, "data", ".mcp-artifacts"), { recursive: true });
    await writeFile(path.join(portDir, "portable.flag"), "portable=1\n");
    await writeFile(path.join(portDir, "resources", "app", "package.json"), JSON.stringify({ version: "0.2.6" }));
    await writeFile(path.join(portDir, "resources", "app", "desktop", "main.cjs"), "// LKG");
    await writeFile(path.join(portDir, "data", "user-note.txt"), "KEEP_USER_DATA");
    await writeFile(path.join(portDir, "LocalMCP.exe"), "LKG_BINARY_CONTENT");
    const badZipPath = path.join(dir, "bad-portable.zip");
    const nodeExeBytes = await readFile(process.execPath);
    await writeFile(
      badZipPath,
      buildRawTestZipBuffer([
        { name: "LocalMCP.exe", data: nodeExeBytes },
        { name: "portable.flag", data: "portable=1\n" },
        { name: "resources/app/package.json", data: '{"version":"9.9.9"}' },
        { name: "resources/app/desktop/main.cjs", data: "throw new Error('broken');" },
      ])
    );
    const cleanBaseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("__MCP_UPD_") && k !== "LOCAL_MCP_HOT_OVERRIDE_ACTIVE")
    );
    const portUpdPs1 = path.join(dir, "run-port-lkg.ps1");
    await writeFile(portUpdPs1, "\uFEFF" + hotUpdater.buildWindowsPortableUpdateScript() + "\r\n", "utf8");
    execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", portUpdPs1], {
      env: {
        ...cleanBaseEnv,
        __MCP_UPD_PID: "0",
        __MCP_UPD_ZIP: badZipPath,
        __MCP_UPD_INSTALL_DIR: portDir,
        __MCP_UPD_VERSION: "9.9.9",
        __MCP_UPD_ARGS_JSON: "[]",
        __MCP_UPD_SKIP_RELAUNCH: "1",
      },
    });
    assert.equal(await readFile(path.join(portDir, "LocalMCP.exe"), "utf8"), "LKG_BINARY_CONTENT");
    assert.equal(await readFile(path.join(portDir, "data", "user-note.txt"), "utf8"), "KEEP_USER_DATA");
    const circAfterLkg = hotUpdater.readUpdateCircuitState(path.join(portDir, "data"));
    assert.equal(circAfterLkg.versions["9.0.0"]?.failedAttempts || 0, 0);
    assert.equal(circAfterLkg.versions["9.9.9"]?.failedAttempts, 1);

    // Fault-injection D: Portable updater refuses to wipe a directory missing portable.flag (e.g., flat Downloads extraction)
    const unsafeUserDir = path.join(dir, "FlatUserFolder", "ExtractedHere");
    await mkdir(path.join(unsafeUserDir, "resources", "app"), { recursive: true });
    await writeFile(path.join(unsafeUserDir, "LocalMCP.exe"), "EXE");
    await writeFile(path.join(unsafeUserDir, "resources", "app", "package.json"), "{}");
    await writeFile(path.join(unsafeUserDir, "important-tax-return.pdf"), "USER_PERSONAL_FILE");
    await writeFile(badZipPath, buildRawTestZipBuffer([{ name: "LocalMCP.exe", data: nodeExeBytes }]));
    await writeFile(portUpdPs1, "\uFEFF" + hotUpdater.buildWindowsPortableUpdateScript() + "\r\n", "utf8");
    execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", portUpdPs1], {
      env: {
        ...cleanBaseEnv,
        __MCP_UPD_PID: "0",
        __MCP_UPD_ZIP: badZipPath,
        __MCP_UPD_INSTALL_DIR: unsafeUserDir,
        __MCP_UPD_VERSION: "9.9.10",
        __MCP_UPD_ARGS_JSON: "[]",
        __MCP_UPD_SKIP_RELAUNCH: "1",
      },
    });
    assert.equal(await readFile(path.join(unsafeUserDir, "important-tax-return.pdf"), "utf8"), "USER_PERSONAL_FILE");
  }
});
