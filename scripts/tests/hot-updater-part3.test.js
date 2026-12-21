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

test("runStagedExecutableSmokeTest passes isolated APPDATA/LOCALAPPDATA and main.cjs --smoke-test survives missing appData profile", async (t) => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const dir = await temporary(t);
  const captured = [];
  await hotUpdater.runStagedExecutableSmokeTest(process.execPath, {
    cwd: dir,
    spawnFn: (exe, args, opts) => {
      captured.push({ exe, args, env: opts?.env });
      const emitter = new EventEmitter();
      emitter.stdout = new PassThrough();
      emitter.stderr = new PassThrough();
      emitter.kill = () => {};
      process.nextTick(() => {
        emitter.stdout.end('MCP_DESKTOP_SMOKE_OK:{"phase":"idle"}\n');
        emitter.emit("exit", 0);
      });
      return emitter;
    },
  });
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0].args, ["--smoke-test"]);
  assert.equal(path.dirname(captured[0].env.LOCAL_MCP_SMOKE_DATA_DIR), path.dirname(captured[0].env.HOME));
  assert.equal(captured[0].env.USERPROFILE, captured[0].env.HOME);
  assert.equal(captured[0].env.APPDATA, path.join(captured[0].env.HOME, "AppData", "Roaming"));
  assert.equal(captured[0].env.LOCALAPPDATA, path.join(captured[0].env.HOME, "AppData", "Local"));
  assert.equal(captured[0].env.XDG_CONFIG_HOME, path.join(captured[0].env.HOME, ".config"));

  await t.test("real Electron --smoke-test survives missing appData profile", async (sub) => {
    const electronBin =
      process.platform === "win32"
        ? path.join(root, "node_modules", "electron", "dist", "electron.exe")
        : process.platform === "darwin"
          ? path.join(root, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron")
          : path.join(root, "node_modules", "electron", "dist", "electron");
    if (!existsSync(electronBin)) {
      sub.skip("Local dev Electron binary is not installed under node_modules/electron/dist");
      return;
    }
    if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      sub.skip("No X11/Wayland display available for headless Linux Electron --smoke-test");
      return;
    }

    // Simulate legacy v0.2.10 runStagedExecutableSmokeTest (USERPROFILE overridden to empty dir WITHOUT APPDATA/AppData)
    const legacyHome = path.join(dir, "legacy-empty-home");
    const legacySmokeData = path.join(dir, "legacy-smoke-data");
    await mkdir(legacyHome, { recursive: true });
    await mkdir(legacySmokeData, { recursive: true });
    const legacyEnv = {
      ...process.env,
      HOME: legacyHome,
      USERPROFILE: legacyHome,
      LOCAL_MCP_SMOKE_DATA_DIR: legacySmokeData,
    };
    delete legacyEnv.APPDATA;
    delete legacyEnv.LOCALAPPDATA;
    delete legacyEnv.ELECTRON_RUN_AS_NODE;
    delete legacyEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
    delete legacyEnv.LOCAL_MCP_BUNDLED_APP_DIR;

    const { execFile: execFileCb } = await import("node:child_process");
    const smokeRes = await new Promise((resolve) => {
      execFileCb(electronBin, [path.join(root, "desktop", "main.cjs"), "--smoke-test"], {
        cwd: root,
        env: legacyEnv,
        timeout: 25000,
        windowsHide: true,
      }, (error, stdout, stderr) => {
        resolve({ code: error ? error.code ?? 1 : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
      });
    });
    if (
      process.platform === "linux" &&
      smokeRes.code !== 0 &&
      /setuid_sandbox_host|chrome-sandbox/i.test(smokeRes.stderr)
    ) {
      sub.skip("Linux Electron chrome-sandbox lacks SUID root permissions in this environment");
      return;
    }
    assert.equal(smokeRes.code, 0, `Expected Electron --smoke-test to survive blank USERPROFILE:\n${smokeRes.stderr}`);
    assert.match(smokeRes.stdout, /MCP_DESKTOP_SMOKE_OK:/);
  });
});

test("Windows fast-swap updater detaches CWD to tempDir so installDir is never self-locked during Directory.Move", async (t) => {
  const dir = await temporary(t);
  const installDir = path.join(dir, "Programs", "LocalMCP");
  const stagedDir = path.join(dir, "Programs", ".LocalMCP-stage", "LocalMCP-portable");
  const tmpDir = path.join(dir, "tmp-upd");
  await mkdir(path.join(installDir, "resources", "app", "desktop"), { recursive: true });
  await mkdir(path.join(stagedDir, "resources", "app", "desktop"), { recursive: true });
  await mkdir(tmpDir, { recursive: true });
  await writeFile(path.join(installDir, "LocalMCP.exe"), "old");
  await writeFile(path.join(stagedDir, "LocalMCP.exe"), "new");
  await writeFile(path.join(stagedDir, "resources", "app", "desktop", "main.cjs"), "// ok");

  let capturedOpts = null;
  const launched = hotUpdater.launchWindowsFastUpdater({
    swapMode: "installed_zip",
    installDir,
    stagedRoot: stagedDir,
    targetVersion: "0.3.0-beta.5",
    tmpDir,
    forceSilent: false,
    spawnFn: (_exe, _args, opts) => {
      capturedOpts = opts;
      return { unref() {} };
    },
  });

  assert.equal(path.resolve(capturedOpts.cwd), path.resolve(tmpDir));
  const vbsSrc = await readFile(launched.vbsPath, "utf8");
  assert.ok(vbsSrc.includes("sh.CurrentDirectory"), "VBS launcher must explicitly set sh.CurrentDirectory outside installDir");
  const psSrc = await readFile(launched.scriptPath, "utf8");
  assert.ok(psSrc.includes("Set-Location -LiteralPath $tempRoot"));
  assert.ok(psSrc.includes("[System.Environment]::CurrentDirectory = $tempRoot"));
  assert.ok(psSrc.includes("-WorkingDirectory $tempRoot"));
  const overlaySrc = await readFile(launched.overlayScriptPath, "utf8");
  assert.ok(overlaySrc.includes("[System.Environment]::CurrentDirectory = $tempRoot"));

  const stopFnStart = psSrc.indexOf("function Stop-LocalMcpProcessesInPrefix([string]$dirPath)");
  const stopFnEnd = psSrc.indexOf("function ConvertFrom-JsonFlatStringArray", stopFnStart);
  assert.ok(stopFnStart > 0 && stopFnEnd > stopFnStart, "Expected Stop-LocalMcpProcessesInPrefix helper in generated PowerShell script");
  const stopFnSrc = psSrc.slice(stopFnStart, stopFnEnd);
  assert.ok(stopFnSrc.includes("Get-CimInstance Win32_Process"), "Primary path must enumerate Win32_Process via Get-CimInstance");
  assert.ok(stopFnSrc.includes("ExecutablePath"), "Primary path must match ExecutablePath against $normPrefix");
  assert.ok(stopFnSrc.includes("$_.ProcessId -ne $PID"), "Primary path must exclude current updater $PID");
  assert.ok(stopFnSrc.includes("$_.Id -ne $PID"), "Fallback path must exclude current updater $PID");
  assert.ok(stopFnSrc.includes("'cua-driver-uia'"), "Fallback list must include cua-driver-uia");
  assert.ok(stopFnSrc.includes("'localmcp-tsfunnel'"), "Fallback list must include localmcp-tsfunnel");
  assert.ok(stopFnSrc.includes("'ssh'"), "Fallback list must include ssh");
});

test("reused downloaded archive resets verifying state cleanly when pre-staging fails and allows subsequent retry", async (t) => {
  const dir = await temporary(t);
  const zipPayload = buildRawTestZipBuffer([
    { name: "LocalMCP-portable/LocalMCP.exe", data: "MZ-fake-exe" },
    { name: "LocalMCP-portable/resources/app/desktop/main.cjs", data: "// main" },
  ]);
  const zipSha = createHash("sha256").update(zipPayload).digest("hex");
  const assetName = "LocalMCP-9.9.8-win-x64-portable.zip";

  let zipGetCount = 0;
  let srvOrigin = "";
  const srv = createHttpServer((req, res) => {
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(`${zipSha}  ${assetName}\n`);
    }
    if (req.url === `/${assetName}`) {
      if (req.method === "HEAD") {
        return res.writeHead(200, { "content-length": String(zipPayload.length) }).end();
      }
      zipGetCount += 1;
      return res.writeHead(200, {
        "content-type": "application/zip",
        "content-length": String(zipPayload.length),
      }).end(zipPayload);
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv.closeAllConnections?.();
    srv.close();
  });
  srvOrigin = `http://127.0.0.1:${srv.address().port}`;

  let prestageCalls = 0;
  const rtDir = path.join(dir, "rt-data");
  const mgr = new RuntimeManager(root, {
    dataDir: rtDir,
    isBundled: true,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    enableWinPrestage: true,
    enableMacPrestage: false,
    winInstallDir: path.join(dir, "install"),
    prestageWinZipFn: async ({ stageDir }) => {
      prestageCalls += 1;
      assert.equal(mgr.updateInfo.verifying, true, "verifying must be true while pre-staging");
      if (prestageCalls <= 2) {
        throw new Error("win_pre_swap_smoke_failed: staged --smoke-test timed out");
      }
      await mkdir(path.join(stageDir, "resources", "app", "desktop"), { recursive: true });
      await writeFile(path.join(stageDir, "LocalMCP.exe"), "MZ-staged");
      await writeFile(path.join(stageDir, "resources", "app", "desktop", "main.cjs"), "// staged");
      return {
        ok: true,
        stageDir,
        stagedRoot: stageDir,
        stagedExePath: path.join(stageDir, "LocalMCP.exe"),
      };
    },
  });
  mgr.getTrustedReleaseHostRegex = () => /^http:\/\/127\.0\.0\.1:\d+\//;
  mgr.updateInfo = {
    ...mgr.updateInfo,
    hasUpdate: true,
    latestVersion: "9.9.8",
    updateMode: "full",
    expectedBytes: zipPayload.length,
    downloadUrl: `${srvOrigin}/${assetName}`,
    checksumsUrl: `${srvOrigin}/SHA256SUMS.txt`,
    sha256Map: { [assetName]: zipSha },
  };

  const cachedZipPath = path.join(mgr.downloadsDir, assetName);
  const verifiedPath = `${cachedZipPath}.verified.json`;
  try {
    // 1. Fresh download fails during pre-staging
    await assert.rejects(() => mgr.downloadAndPrepareUpdate({ force: true }), /win_pre_swap_smoke_failed/);
    assert.equal(zipGetCount, 1);
    assert.equal(mgr.updateInfo.verifying, false);
    assert.equal(mgr.updateInfo.downloading, false);
    assert.equal(mgr.updateInfo.readyToApply, false);
    assert.equal(existsSync(cachedZipPath), true);
    assert.equal(existsSync(verifiedPath), false);

    // 2. Reusing cached zip fails during pre-staging; must still enter catch block and reset verifying
    await assert.rejects(() => mgr.downloadAndPrepareUpdate({ force: true }), /win_pre_swap_smoke_failed/);
    assert.equal(zipGetCount, 1, "second attempt must reuse cached zip without re-downloading");
    assert.equal(mgr.updateInfo.verifying, false, "verifying must reset to false after reused-archive failure");
    assert.equal(mgr.updateInfo.downloading, false);
    assert.equal(mgr.updateInfo.readyToApply, false);
    assert.ok(mgr.updateInfo.error.includes("win_pre_swap_smoke_failed"));
    assert.equal(existsSync(verifiedPath), false);

    const logContent = await readFile(mgr.mainLogPath, "utf8");
    const matches = logContent.match(/Update prepare\/verify failed: win_pre_swap_smoke_failed/g) || [];
    assert.ok(matches.length >= 2, `expected at least 2 logged failures, got ${matches.length}`);

    // 3. Subsequent retry is not deadlocked by stale verifying=true and succeeds reusing the cached zip
    const okRes = await mgr.downloadAndPrepareUpdate({ force: true });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.reused, true);
    assert.equal(zipGetCount, 1);
    assert.equal(mgr.updateInfo.verifying, false);
    assert.equal(mgr.updateInfo.readyToApply, true);
    assert.equal(mgr.updateInfo.error, "");
  } finally {
    await mgr.dispose();
  }
});

test("ensureAppDeltaPrestaged prefers bundled Electron process.execPath over host system Node binary", async (t) => {
  const dir = await temporary(t);
  const fakeNodePath = path.join(dir, "fake-node-22.exe");
  const dummyZip = path.join(dir, "LocalMCP-9.9.9-app.zip");
  await writeFile(fakeNodePath, "fake-node-22");
  await writeFile(dummyZip, "dummy-delta-zip");

  let receivedNodeBinary = "";
  const mgr = new RuntimeManager(root, {
    dataDir: path.join(dir, "rt-bundled"),
    isBundled: true,
    mode: "installed",
    enableAppDeltaPrestage: true,
    prestageAppDeltaFn: async ({ stageDir, nodeBinary }) => {
      receivedNodeBinary = nodeBinary;
      await mkdir(path.join(stageDir, "desktop"), { recursive: true });
      await mkdir(path.join(stageDir, "src"), { recursive: true });
      await writeFile(path.join(stageDir, "package.json"), JSON.stringify({ version: "9.9.9" }));
      await writeFile(path.join(stageDir, "desktop", "main.cjs"), "// delta");
      await writeFile(path.join(stageDir, "src", "server.js"), "// srv");
      return { ok: true, stageDir, stagedAppDir: stageDir };
    },
  });
  const devMgr = new RuntimeManager(root, {
    dataDir: path.join(dir, "rt-dev"),
    isBundled: false,
    mode: "dev",
  });

  const prevElectronDesc = Object.getOwnPropertyDescriptor(process.versions, "electron");
  try {
    mgr.nodeBinary = fakeNodePath;
    assert.equal(
      mgr.resolveSmokeNodeBinary({ electronVersion: "45.6.0", execPath: "/mock/LocalMCP.exe" }),
      "/mock/LocalMCP.exe"
    );

    devMgr.nodeBinary = process.execPath;
    assert.equal(
      devMgr.resolveSmokeNodeBinary({ electronVersion: "45.6.0", execPath: "/mock/Electron.exe" }),
      process.execPath
    );
    devMgr.nodeBinary = fakeNodePath;
    assert.equal(
      devMgr.resolveSmokeNodeBinary({ electronVersion: "45.6.0", execPath: "/mock/Electron.exe" }),
      "/mock/Electron.exe"
    );
    devMgr.nodeBinary = path.join(dir, "missing-node.exe");
    assert.equal(
      devMgr.resolveSmokeNodeBinary({ electronVersion: "45.6.0", execPath: "/mock/Electron.exe" }),
      "/mock/Electron.exe"
    );

    Object.defineProperty(process.versions, "electron", { value: "45.6.0", configurable: true });
    const stagedDir = await mgr.ensureAppDeltaPrestaged({
      zipPath: dummyZip,
      version: "9.9.9",
    });
    assert.ok(stagedDir);
    assert.equal(receivedNodeBinary, process.execPath);
    assert.notEqual(receivedNodeBinary, fakeNodePath);
  } finally {
    if (prevElectronDesc) {
      Object.defineProperty(process.versions, "electron", prevElectronDesc);
    } else {
      delete process.versions.electron;
    }
    await mgr.dispose();
    await devMgr.dispose();
  }
});

test("verifyStagedAppDirSmoke syntax-checks src/server.js without executing top-level server handles and enforces execFile timeouts", async t => {
  const stageDir = await temporary(t);
  await mkdir(path.join(stageDir, "desktop"), { recursive: true });
  await mkdir(path.join(stageDir, "src", "core"), { recursive: true });
  await writeFile(path.join(stageDir, "package.json"), JSON.stringify({ name: "local-mcp", version: "0.2.11", type: "module" }));
  await writeFile(path.join(stageDir, "desktop", "main.cjs"), "module.exports = { ok: true };\n");
  await writeFile(path.join(stageDir, "desktop", "hot-updater.cjs"), "module.exports = { ok: true };\n");
  await writeFile(path.join(stageDir, "desktop", "runtime-manager.cjs"), "module.exports = { ok: true };\n");
  await writeFile(path.join(stageDir, "src", "core", "update-state.cjs"), "module.exports = { ok: true };\n");
  // Simulate production src/server.js: importing it would keep an active interval alive forever and write a sentinel file.
  const sentinelPath = path.join(stageDir, "server-should-not-execute.flag");
  await writeFile(
    path.join(stageDir, "src", "server.js"),
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(sentinelPath)}, "executed");\nsetInterval(() => {}, 60000);\n`
  );

  const recordedCalls = [];
  const wrappedExecFile = async (bin, args, opts) => {
    recordedCalls.push({ bin, args, timeout: opts?.timeout });
    return await new Promise((resolve, reject) => {
      execFile(bin, args, opts, (err, stdout, stderr) => {
        if (err) reject(err);
        else resolve({ stdout, stderr });
      });
    });
  };

  const t0 = Date.now();
  await hotUpdater.verifyStagedAppDirSmoke(stageDir, {
    nodeBinary: process.execPath,
    timeoutMs: 8000,
    execFileFn: wrappedExecFile,
  });
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 8000, `verifyStagedAppDirSmoke should finish quickly, took ${elapsedMs}ms`);
  assert.equal(existsSync(sentinelPath), false, "verifyStagedAppDirSmoke must never execute src/server.js");
  assert.ok(recordedCalls.length >= 5, "should syntax-check all 4 entry files + CJS smoke require");
  for (const call of recordedCalls) {
    assert.equal(call.timeout, 8000, "every smoke execFile call must receive explicit timeout");
  }
  assert.ok(
    recordedCalls.some((c) => c.args[0] === "--check" && String(c.args[1] || "").endsWith(path.join("src", "server.js"))),
    "src/server.js must be validated with --check"
  );

  // Broken ESM syntax in src/server.js must still be caught and rejected
  await writeFile(path.join(stageDir, "src", "server.js"), "import { broken from 'node:fs';\n");
  await assert.rejects(
    () =>
      hotUpdater.verifyStagedAppDirSmoke(stageDir, {
        nodeBinary: process.execPath,
        timeoutMs: 8000,
      }),
    /SyntaxError|Command failed/i
  );
});

test("RuntimeManager verifying watchdog aborts hung prestage, clears verifying state, and unblocks subsequent updates", async t => {
  const dir = await temporary(t);
  const zipBuf = buildRawTestZipBuffer([
    { name: "package.json", content: JSON.stringify({ name: "local-mcp", version: "0.2.11" }) },
    { name: "desktop/main.cjs", content: "module.exports = {};\n" },
    { name: "src/server.js", content: "export {};\n" },
  ]);
  const zipSha = createHash("sha256").update(zipBuf).digest("hex");
  const deltaName = "LocalMCP-9.9.8-app.zip";
  const runtimeAbi = "abi-e45-test-verify";

  const srv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          version: "9.9.8",
          channel: "preview",
          downloads: {
            winPortableZip: `${srvOrigin}/${deltaName}`,
            macZip: `${srvOrigin}/${deltaName}`,
          },
          appDeltaUrl: `${srvOrigin}/${deltaName}`,
          appManifestUrl: `${srvOrigin}/LocalMCP-app-manifest.json`,
          sha256Map: { [deltaName]: zipSha },
        })
      );
      return;
    }
    if (req.url === "/LocalMCP-app-manifest.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          version: "9.9.8",
          runtimeAbi,
          assetName: deltaName,
          sha256: zipSha,
          size: zipBuf.length,
        })
      );
      return;
    }
    if (req.url === `/${deltaName}`) {
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": String(zipBuf.length) });
      res.end(zipBuf);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const srvOrigin = `http://127.0.0.1:${srv.address().port}`;
  t.after(() => srv.close());

  let prestageCalls = 0;
  let abortedFirstPrestage = false;
  const mgr = new RuntimeManager(root, {
    dataDir: path.join(dir, "rt-verify-wd"),
    isBundled: true,
    mode: "installed",
    winInstallDir: path.join(dir, "install-root"),
    updateSources: [`${srvOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
    enableAppDeltaPrestage: true,
    verifyingTimeoutMs: 250,
    prestageAppDeltaFn: async ({ stageDir, signal }) => {
      prestageCalls += 1;
      if (prestageCalls === 1) {
        // Simulate hung smoke check that ignores completion until aborted by verifying watchdog
        return await new Promise((_, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              abortedFirstPrestage = true;
              reject(new Error("aborted_by_watchdog"));
            },
            { once: true }
          );
        });
      }
      await mkdir(path.join(stageDir, "desktop"), { recursive: true });
      await mkdir(path.join(stageDir, "src"), { recursive: true });
      await writeFile(path.join(stageDir, "package.json"), JSON.stringify({ version: "9.9.8" }));
      await writeFile(path.join(stageDir, "desktop", "main.cjs"), "// ok");
      await writeFile(path.join(stageDir, "src", "server.js"), "// ok");
      return { ok: true, stageDir, stagedAppDir: stageDir };
    },
  });
  mgr.runtimeAbi = runtimeAbi;
  mgr.appVersion = "9.9.7";

  try {
    mgr.updateInfo = {
      ...mgr.updateInfo,
      hasUpdate: true,
      latestVersion: "9.9.8",
      updateMode: "hot",
      downloadUrl: `${srvOrigin}/${deltaName}`,
      appDeltaUrl: `${srvOrigin}/${deltaName}`,
      appDeltaSha256: zipSha,
      expectedBytes: zipBuf.length,
      sha256Map: { [deltaName]: zipSha },
    };

    await assert.rejects(() => mgr.downloadAndPrepareUpdate({ force: true }), /超时/);
    assert.equal(abortedFirstPrestage, true, "hung prestage signal must be aborted on verifying timeout");
    assert.equal(mgr.updateInfo.verifying, false, "verifying flag must reset to false after timeout");
    assert.equal(mgr.updateInfo.downloading, false, "downloading flag must reset to false after timeout");
    assert.equal(mgr.isDownloadActive(), false, "isDownloadActive must return false after verifying timeout");

    // Subsequent retry must succeed cleanly without getting stuck
    const retryRes = await mgr.downloadAndPrepareUpdate({ force: true });
    assert.equal(retryRes.ok, true);
    assert.equal(mgr.updateInfo.readyToApply, true);
    assert.equal(mgr.updateInfo.verifying, false);

    // Belt-and-suspenders: stale stuck verifying state recovers automatically in isDownloadActive()
    mgr.updateInfo = { ...mgr.updateInfo, verifying: true, readyToApply: false };
    mgr._verifyingStartedAt = Date.now() - 10_000;
    assert.equal(mgr.isDownloadActive(), false);
    assert.equal(mgr.updateInfo.verifying, false);
  } finally {
    await mgr.dispose();
  }
});

test("cleanupStaleLkgArtifacts preserves active/ready staging dirs and extractWinZipWithTarOrPs falls back when tar produces empty dir", async (t) => {
  const dir = await temporary(t);

  // 1. Verify cleanupStaleLkgArtifacts respects skipStageDirs and preservePaths (including nested child paths)
  if (process.platform === "win32") {
    const localApp = path.join(dir, "StageGuardLocalApp");
    const programsDir = path.join(localApp, "Programs");
    const installDir = path.join(programsDir, "LocalMCP");
    const resDir = path.join(installDir, "resources");
    const lkgDir = path.join(programsDir, "LocalMCP.lkg");
    const appLkgDir = path.join(resDir, "app.lkg");
    const activeDeltaStage = path.join(resDir, ".app-stage-0.3.0-beta.25");
    const nestedStagedApp = path.join(activeDeltaStage, "app-inner");
    const staleDeltaStage = path.join(resDir, ".app-stage-0.3.0-beta.20");
    const activeFullStage = path.join(programsDir, ".LocalMCP-stage-0.3.0-beta.25");
    const staleFullStage = path.join(programsDir, ".LocalMCP-stage-0.3.0-beta.20");

    for (const p of [
      installDir,
      lkgDir,
      appLkgDir,
      path.join(nestedStagedApp, "desktop"),
      staleDeltaStage,
      activeFullStage,
      staleFullStage,
    ]) {
      await mkdir(p, { recursive: true });
    }
    await writeFile(path.join(installDir, "LocalMCP.exe"), "bin");
    await writeFile(path.join(nestedStagedApp, "desktop", "main.cjs"), "// active stage");
    await writeFile(path.join(lkgDir, "old.txt"), "lkg");
    await writeFile(path.join(appLkgDir, "old.txt"), "app-lkg");

    const fakeEnv = { ...process.env, LOCALAPPDATA: localApp };

    // Case A: skipStageDirs=true cleans LKG backups while leaving ALL stage dirs untouched (active extraction)
    const resSkip = hotUpdater.cleanupStaleLkgArtifacts({
      execPath: path.join(installDir, "LocalMCP.exe"),
      mode: "installed",
      env: fakeEnv,
      skipStageDirs: true,
    });
    assert.equal(existsSync(lkgDir), false, "LocalMCP.lkg should still be cleaned when skipStageDirs=true");
    assert.equal(existsSync(appLkgDir), false, "app.lkg should still be cleaned when skipStageDirs=true");
    assert.equal(existsSync(activeDeltaStage), true, "active .app-stage dir must survive when skipStageDirs=true");
    assert.equal(existsSync(staleDeltaStage), true, "all .app-stage dirs are skipped when skipStageDirs=true");
    assert.equal(existsSync(activeFullStage), true, "active .LocalMCP-stage dir must survive when skipStageDirs=true");
    assert.ok(resSkip.cleaned.length >= 2);

    // Case B: preservePaths protects exact and ancestor stage dirs while cleaning older stale stage dirs
    hotUpdater.cleanupStaleLkgArtifacts({
      execPath: path.join(installDir, "LocalMCP.exe"),
      mode: "installed",
      env: fakeEnv,
      skipStageDirs: false,
      preservePaths: [nestedStagedApp, activeFullStage],
    });
    assert.equal(existsSync(path.join(nestedStagedApp, "desktop", "main.cjs")), true, "preserved nested .app-stage must survive");
    assert.equal(existsSync(activeFullStage), true, "preserved .LocalMCP-stage must survive");
    assert.equal(existsSync(staleDeltaStage), false, "unpreserved stale .app-stage must be cleaned");
    assert.equal(existsSync(staleFullStage), false, "unpreserved stale .LocalMCP-stage must be cleaned");
  }

  // 2. Verify extractWinZipWithTarOrPs falls back to PowerShell when tar.exe exits 0 with empty stageDir
  const zipPath = path.join(dir, "delta-empty-tar.zip");
  const stageDir = path.join(dir, "stage-out");
  await writeFile(
    zipPath,
    buildRawTestZipBuffer([
      { name: "package.json", data: JSON.stringify({ name: "local-mcp", version: "9.9.9" }) },
      { name: "desktop/main.cjs", data: "// ok\n" },
    ])
  );
  const calls = [];
  await hotUpdater.extractWinZipWithTarOrPs(zipPath, stageDir, {
    execFileFn: async (bin, args) => {
      calls.push(bin);
      if (bin === "tar.exe") {
        // Simulate tar.exe returning 0 without populating stageDir
        return { stdout: "", stderr: "" };
      }
      if (bin === "powershell.exe") {
        await mkdir(path.join(stageDir, "desktop"), { recursive: true });
        await writeFile(path.join(stageDir, "desktop", "main.cjs"), "// extracted by ps\n");
        return { stdout: "", stderr: "" };
      }
      throw new Error(`unexpected binary: ${bin} ${args.join(" ")}`);
    },
  });
  assert.deepEqual(calls, ["tar.exe", "powershell.exe"]);
  assert.equal(existsSync(path.join(stageDir, "desktop", "main.cjs")), true);

  // 3. Static contract: desktop/main.cjs passes skipStageDirs and preservePaths to cleanupStaleLkgArtifacts
  const mainSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.match(mainSrc, /cleanupStaleLkgArtifacts\(\{[\s\S]{0,400}skipStageDirs[\s\S]{0,200}preservePaths/);
});

test("manifest minHotFromVersion forces older clients to full installer and hot failure recommends forceFull recovery", async (t) => {
  // 1. resolveMinHotFromVersion defaults for 0.3.0-beta.25+ and stays empty for 0.2.11 stable
  assert.equal(resolveMinHotFromVersion("0.3.0-beta.27", ""), "0.3.0-beta.25");
  assert.equal(resolveMinHotFromVersion("0.3.0", ""), "0.3.0-beta.25");
  assert.equal(resolveMinHotFromVersion("0.2.11", ""), "");
  assert.equal(resolveMinHotFromVersion("0.3.0-beta.27", "0.3.0-beta.26"), "0.3.0-beta.26");
  assert.equal(resolveMinHotFromVersion("0.3.0-beta.27", "none"), "");

  // 2. RuntimeManager respects minHotFromVersion and flags hotFallbackRecommended on hot prestage failure
  // Use a synthetic future prerelease (99.5.0-beta.27) so preview feed discovery never collides with real GitHub/R2 releases.
  const targetVer = "99.5.0-beta.27";
  const minHotVer = "99.5.0-beta.25";
  const dir = await temporary(t);
  const deltaBuf = buildRawTestZipBuffer([
    { name: "package.json", data: JSON.stringify({ name: "local-mcp", version: targetVer }) },
    { name: "desktop/main.cjs", data: "// main\n" },
    { name: "src/server.js", data: "export {};\n" },
  ]);
  const deltaSha = createHash("sha256").update(deltaBuf).digest("hex");
  const fullExt =
    process.platform === "darwin"
      ? "mac-arm64.zip"
      : process.platform === "linux"
      ? "linux-x64.AppImage"
      : "win-x64.msi";
  const fullName = `LocalMCP-${targetVer}-${fullExt}`;
  const fullBuf =
    process.platform === "darwin"
      ? buildRawTestZipBuffer([{ name: "LocalMCP.app/Contents/Info.plist", data: "<plist/>" }])
      : Buffer.from("MSI_FULL_FALLBACK_PAYLOAD_" + "x".repeat(512));
  const fullSha = createHash("sha256").update(fullBuf).digest("hex");
  const deltaName = `LocalMCP-${targetVer}-app.zip`;
  let servedAbi = "";
  let srvOrigin = "";

  const srv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          version: targetVer,
          channel: "preview",
          downloads: {
            winSetup: `${srvOrigin}/${fullName}`,
            winPortable: `${srvOrigin}/${fullName}`,
            macZip: `${srvOrigin}/${fullName}`,
            linuxAppImage: `${srvOrigin}/${fullName}`,
            linuxArm64AppImage: `${srvOrigin}/${fullName}`,
            appDeltaZip: `${srvOrigin}/${deltaName}`,
            appManifest: `${srvOrigin}/LocalMCP-app-manifest.json`,
            checksums: `${srvOrigin}/SHA256SUMS.txt`,
          },
          sha256Map: { [deltaName]: deltaSha, [fullName]: fullSha },
        })
      );
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`${deltaSha}  ${deltaName}\n${fullSha}  ${fullName}\n`);
      return;
    }
    if (req.url === "/LocalMCP-app-manifest.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          version: targetVer,
          runtimeAbi: servedAbi,
          minHotFromVersion: minHotVer,
          assetName: deltaName,
          sha256: deltaSha,
          size: deltaBuf.length,
        })
      );
      return;
    }
    if (req.url === `/${deltaName}`) {
      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Length": String(deltaBuf.length) });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": String(deltaBuf.length) });
      res.end(deltaBuf);
      return;
    }
    if (req.url === `/${fullName}`) {
      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Length": String(fullBuf.length) });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(fullBuf.length) });
      res.end(fullBuf);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  srvOrigin = `http://127.0.0.1:${srv.address().port}`;
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });

  // 2a. Old client (99.5.0-beta.23 < minHotFromVersion 99.5.0-beta.25) auto-downgrades to full installer even with matching ABI
  const oldMgr = new RuntimeManager(root, {
    dataDir: path.join(dir, "rt-old-minhot"),
    isBundled: true,
    mode: "installed",
    updateSources: [`${srvOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
  });
  servedAbi = oldMgr.getRuntimeAbi();
  oldMgr.appVersion = "99.5.0-beta.23";
  oldMgr.settings.updateChannel = "preview";
  try {
    const oldCheck = await oldMgr.checkForUpdates({ silent: true, force: true });
    assert.equal(oldCheck.hasUpdate, true);
    assert.equal(oldCheck.updateMode, "full", "client below minHotFromVersion must switch to full installer");
  } finally {
    await oldMgr.dispose();
  }

  // 2b. Eligible client (99.5.0-beta.26 >= minHotFromVersion) picks hot; on hot prestage error it recommends forceFull,
  //     and forceFull download switches cleanly to full installer and clears hotFallbackRecommended.
  const eligibleMgr = new RuntimeManager(root, {
    dataDir: path.join(dir, "rt-hot-fallback"),
    isBundled: true,
    mode: "installed",
    winInstallDir: path.join(dir, "install-root"),
    updateSources: [`${srvOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
    enableAppDeltaPrestage: true,
    enableMacPrestage: false,
    prestageAppDeltaFn: async () => {
      throw new Error("simulated_delta_smoke_failure");
    },
  });
  servedAbi = eligibleMgr.getRuntimeAbi();
  eligibleMgr.appVersion = "99.5.0-beta.26";
  eligibleMgr.settings.updateChannel = "preview";
  try {
    const check = await eligibleMgr.checkForUpdates({ silent: true, force: true });
    assert.equal(check.updateMode, "hot");
    await assert.rejects(() => eligibleMgr.downloadAndPrepareUpdate({ force: true }), /simulated_delta_smoke_failure/);
    assert.equal(eligibleMgr.updateInfo.hotFallbackRecommended, true);
    assert.equal(eligibleMgr.getSnapshot().updateInfo.hotFallbackRecommended, true);

    const fullPrep = await eligibleMgr.downloadAndPrepareUpdate({ force: true, forceFull: true });
    assert.equal(fullPrep.ok, true);
    assert.equal(fullPrep.updateMode, "full");
    assert.equal(eligibleMgr.updateInfo.readyToApply, true);
    assert.equal(eligibleMgr.updateInfo.hotFallbackRecommended, false);
    assert.equal(eligibleMgr.getSnapshot().updateInfo.hotFallbackRecommended, false);
  } finally {
    await eligibleMgr.dispose();
  }
});

test("readPackagedBinVersions includes tsfunnel, probeUpdateModeAndSize uses mirror failover and logs hotSkipReason, and cached hot mode survives reload", async (t) => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const releaseBins = req("../../desktop/build/release-bins.cjs");

  // 1. Repo fallback readPackagedBinVersions({}, root) MUST match getPackagedBinVersions() (including tsfunnel)
  const expectedBins = releaseBins.getPackagedBinVersions();
  assert.ok(expectedBins.tsfunnel, "getPackagedBinVersions must include tsfunnel");
  const fallbackBins = hotUpdater.readPackagedBinVersions({}, root);
  assert.deepEqual(fallbackBins, expectedBins);
  const repoAbi = hotUpdater.computeRuntimeAbi({}, "45.6.0", fallbackBins);
  const packagedAbi = hotUpdater.computeRuntimeAbi({ localmcpRuntime: { bins: expectedBins } }, "45.6.0");
  assert.equal(repoAbi, packagedAbi);

  // 2. Mirror failover: when primary manifest origin fails (HTTP 503), probeUpdateModeAndSize falls back to mirror candidate
  const targetVer = "99.6.0-beta.31";
  const deltaBuf = buildRawTestZipBuffer([
    { name: "package.json", data: JSON.stringify({ name: "local-mcp", version: targetVer }) },
    { name: "desktop/main.cjs", data: "// main\n" },
    { name: "src/server.js", data: "export {};\n" },
  ]);
  const deltaSha = createHash("sha256").update(deltaBuf).digest("hex");
  const fullBuf = Buffer.from("FULL_PORTABLE_ZIP_" + "x".repeat(1024));
  const deltaName = `LocalMCP-${targetVer}-app.zip`;
  const fullName = `LocalMCP-${targetVer}-win-x64-portable.zip`;
  let servedAbi = "";
  let mirrorManifestMode = "ok";
  let primaryManifestHits = 0;
  let mirrorManifestHits = 0;

  const primarySrv = createHttpServer((req, res) => {
    if (req.url === `/releases/download/v${targetVer}/LocalMCP-app-manifest.json`) {
      primaryManifestHits += 1;
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("upstream unavailable");
      return;
    }
    if (req.url === `/releases/download/v${targetVer}/${fullName}`) {
      res.writeHead(200, { "Content-Length": String(fullBuf.length) });
      res.end(req.method === "HEAD" ? undefined : fullBuf);
      return;
    }
    res.writeHead(404).end();
  });
  const mirrorSrv = createHttpServer((req, res) => {
    if (req.url === `/releases/download/v${targetVer}/LocalMCP-app-manifest.json`) {
      mirrorManifestHits += 1;
      if (mirrorManifestMode === "fail") {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("bad gateway");
        return;
      }
      if (mirrorManifestMode === "abi_mismatch") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: targetVer, runtimeAbi: "abi-e45-b6-0000000000000000", sha256: deltaSha, size: deltaBuf.length }));
        return;
      }
      if (mirrorManifestMode === "version_mismatch") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "99.6.0-beta.29", runtimeAbi: servedAbi, sha256: deltaSha, size: deltaBuf.length }));
        return;
      }
      if (mirrorManifestMode === "min_hot") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: targetVer, runtimeAbi: servedAbi, minHotFromVersion: "99.6.0-beta.25", sha256: deltaSha, size: deltaBuf.length }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ version: targetVer, runtimeAbi: servedAbi, minHotFromVersion: "0.2.0", sha256: deltaSha, size: deltaBuf.length }));
      return;
    }
    if (req.url === `/releases/download/v${targetVer}/${fullName}`) {
      res.writeHead(200, { "Content-Length": String(fullBuf.length) });
      res.end(req.method === "HEAD" ? undefined : fullBuf);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => primarySrv.listen(0, "127.0.0.1", r));
  await new Promise((r) => mirrorSrv.listen(0, "127.0.0.1", r));
  t.after(() => {
    primarySrv.closeAllConnections?.();
    primarySrv.close();
    mirrorSrv.closeAllConnections?.();
    mirrorSrv.close();
  });
  const primaryOrigin = `http://127.0.0.1:${primarySrv.address().port}`;
  const mirrorOrigin = `http://127.0.0.1:${mirrorSrv.address().port}`;

  const dataDir = path.join(dir, "rt-mirror-probe");
  const mgr = new RuntimeManager(root, {
    dataDir,
    isBundled: true,
    mode: "portable",
    allowLoopbackPatchForTests: true,
    hotRetryDelaysMs: [10],
    buildDownloadCandidatesFn: (u) => [u.replace(primaryOrigin, mirrorOrigin), u],
  });
  t.after(() => mgr.dispose());
  servedAbi = mgr.getRuntimeAbi();
  mgr.appVersion = "99.6.0-beta.30";

  const baseCand = {
    latestVersion: targetVer,
    downloadUrl: `${primaryOrigin}/releases/download/v${targetVer}/${fullName}`,
    appDeltaZip: `${primaryOrigin}/releases/download/v${targetVer}/${deltaName}`,
    appManifestUrl: `${primaryOrigin}/releases/download/v${targetVer}/LocalMCP-app-manifest.json`,
    releasePage: `${primaryOrigin}/releases/tag/v${targetVer}`,
  };

  // 2a. Mirror-first hits mirrorSrv (primary is 503) and resolves updateMode=hot
  const hotProbe = await mgr.probeUpdateModeAndSize(baseCand);
  assert.equal(hotProbe.updateMode, "hot");
  assert.equal(hotProbe.expectedBytes, deltaBuf.length);
  assert.equal(hotProbe.hotSkipReason, "");
  assert.equal(mirrorManifestHits, 1);
  assert.equal(primaryManifestHits, 0);

  // 2b. Verify all structured hotSkipReason codes and log observability
  const logPath = path.join(dataDir, ".mcp-logs", "desktop-main.log");

  mirrorManifestMode = "abi_mismatch";
  const abiProbe = await mgr.probeUpdateModeAndSize(baseCand);
  assert.equal(abiProbe.updateMode, "full");
  assert.equal(abiProbe.hotSkipReason, "abi_mismatch");
  assert.equal(abiProbe.expectedBytes, fullBuf.length);

  mirrorManifestMode = "version_mismatch";
  const verProbe = await mgr.probeUpdateModeAndSize(baseCand);
  assert.equal(verProbe.updateMode, "full");
  assert.equal(verProbe.hotSkipReason, "version_mismatch");

  mirrorManifestMode = "fail";
  const failProbe = await mgr.probeUpdateModeAndSize(baseCand);
  assert.equal(failProbe.updateMode, "full");
  assert.equal(failProbe.hotSkipReason, "manifest_fetch_failed");
  assert.ok(primaryManifestHits >= 1, "when mirror fails, probe must still fail over to primary origin");

  mgr.appVersion = "99.6.0-beta.20";
  mirrorManifestMode = "min_hot";
  const minHotProbe = await mgr.probeUpdateModeAndSize(baseCand);
  assert.equal(minHotProbe.updateMode, "full");
  assert.equal(minHotProbe.hotSkipReason, "min_hot_version");

  const logText = await readFile(logPath, "utf8");
  assert.match(logText, /abi_mismatch/);
  assert.match(logText, /version_mismatch/);
  assert.match(logText, /manifest_fetch_failed/);
  assert.match(logText, /minHotFromVersion/);

  // 3. Cached update state preserves updateMode=hot + appDeltaUrl across restart and exposes hotSkipReason on full fallback
  mgr.appVersion = "99.6.0-beta.30";
  mgr.settings.updateChannel = "preview";
  mgr.updateInfo = {
    ...mgr.updateInfo,
    latestVersion: targetVer,
    hasUpdate: true,
    updateMode: "hot",
    expectedBytes: deltaBuf.length,
    downloadUrl: baseCand.downloadUrl,
    appDeltaUrl: baseCand.appDeltaZip,
    appDeltaSha256: deltaSha,
    appManifestUrl: baseCand.appManifestUrl,
    hotSkipReason: "",
    checkedAt: new Date().toISOString(),
  };
  mgr.saveCachedUpdateState();
  const reloadedHot = new RuntimeManager(root, { dataDir, isBundled: true, mode: "portable" });
  t.after(() => reloadedHot.dispose());
  reloadedHot.appVersion = "99.6.0-beta.30";
  reloadedHot.settings.updateChannel = "preview";
  reloadedHot.loadCachedUpdateState();
  assert.equal(reloadedHot.updateInfo.updateMode, "hot");
  assert.equal(reloadedHot.updateInfo.appDeltaUrl, baseCand.appDeltaZip);
  assert.equal(reloadedHot.updateInfo.appDeltaSha256, deltaSha);
  assert.equal(reloadedHot.updateInfo.hotSkipReason, "");
  assert.equal(reloadedHot.getSnapshot().updateInfo.updateMode, "hot");

  mgr.updateInfo = {
    ...mgr.updateInfo,
    updateMode: "full",
    expectedBytes: fullBuf.length,
    hotSkipReason: "abi_mismatch",
  };
  mgr.saveCachedUpdateState();
  const reloadedFull = new RuntimeManager(root, { dataDir, isBundled: true, mode: "portable" });
  t.after(() => reloadedFull.dispose());
  reloadedFull.appVersion = "99.6.0-beta.30";
  reloadedFull.settings.updateChannel = "preview";
  reloadedFull.loadCachedUpdateState();
  assert.equal(reloadedFull.updateInfo.updateMode, "full");
  assert.equal(reloadedFull.updateInfo.hotSkipReason, "abi_mismatch");
  assert.equal(reloadedFull.getSnapshot().updateInfo.hotSkipReason, "abi_mismatch");
});

test("Windows app delta preserves only the current fixed connector until its replacement registers", async (t) => {
  const mgr = new RuntimeManager(root, { dataDir: await temporary(t) });
  const child = Object.assign(new EventEmitter(), {
    pid: 7311, _tunnelRegistered: true, _cfAuthTunnelInfo: { hostname: "unit.example" },
  });
  const released = [];
  mgr.phase = "connected";
  mgr.activeProvider = "cloudflare_auth";
  mgr.sessionPort = 24892;
  mgr.activeTunnelLease = { token: "a".repeat(24), release() { released.push("old"); } };
  mgr._registerTunnelChild(child);
  child._cfEdgeRelay = {};
  assert.equal(mgr.getCloudflareHandoff(), null);
  child._cfEdgeRelay = null;
  const handoff = mgr.getCloudflareHandoff();
  assert.equal(handoff.pid, child.pid);
  mgr.outgoingCfHandoff = { ...handoff, pid: 7344 };
  mgr.parkCloudflareForUpdate();
  assert.equal(mgr.tunnelChild, child);
  mgr.outgoingCfHandoff = handoff;
  mgr.parkCloudflareForUpdate();
  await mgr.killTunnelOnly();
  assert.equal(mgr.tunnelChild, null);
  assert.equal(mgr.trackedTunnelChildren.size, 0);
  assert.deepEqual(released, []);
  const script = hotUpdater.buildWindowsFastSwapScript();
  assert.match(script, /ParentProcessId -eq \$targetPid/);
  assert.match(script, /\$info\.CommandLine\.Contains\(\$cfg\)/);
  assert.ok(script.indexOf("$keepConnectorPid = $p.Id") < script.indexOf("Stop-LocalMcpProcessesInPrefix $installDir"));
  assert.ok(script.indexOf("$connector.Kill()") > script.indexOf("Test-Path -LiteralPath $readyFile"));
  await mgr.dispose();
});

test("Preview pins both app assets to the same archive even when GitHub returns rolling aliases", async (t) => {
  const version = "0.3.0-beta.39";
  const prefix = "https://github.com/ssesweb/local-mcp/releases/download/";
  const mgr = new RuntimeManager(root, { dataDir: await temporary(t) });
  mgr.appVersion = "0.3.0-beta.38";
  const sha256 = "d".repeat(64);
  const manifest = { version, sha256, size: 6675187, runtimeAbi: mgr.getRuntimeAbi() };
  mgr.probeAppManifestFn = async (url) => {
    assert.equal(url, prefix + "v" + version + "/LocalMCP-app-manifest.json");
    return manifest;
  };
  const candidate = {
    latestVersion: version,
    appManifestUrl: prefix + "preview/LocalMCP-app-manifest.json",
    appDeltaZip: prefix + "preview/LocalMCP-app.zip",
    expectedBytes: 197701745,
  };
  const result = await mgr.probeUpdateModeAndSize(candidate);
  assert.equal(result.updateMode, "hot");
  assert.equal(result.expectedBytes, 6675187);
  assert.equal(result.appDeltaUrl, prefix + "v" + version + "/LocalMCP-" + version + "-app.zip");
  assert.equal(result.sha256Extra["LocalMCP-" + version + "-app.zip"], sha256);
  manifest.runtimeAbi = "unrelated";
  assert.equal((await mgr.probeUpdateModeAndSize(candidate)).hotSkipReason, "abi_mismatch");
  await mgr.dispose();
});

test("Windows app delta keeps serving tools/list until the new backend is ready", {
  skip: process.platform !== "win32",
}, async (t) => {
  const dataDir = await temporary(t);
  const mgr = new RuntimeManager(root, { dataDir });
  mgr.nodeBinary = process.execPath;
  mgr.settings.allowedRoots = [dataDir];
  mgr.sessionPort = await mgr.pickFreePort();
  mgr.sessionSecret = mgr.settings.persistedSecretKey;
  mgr.phase = "connected";
  mgr.activeProvider = "cloudflare_auth";
  mgr.writeSessionEnvFile(mgr.sessionPort, mgr.sessionSecret);
  t.after(() => mgr.dispose());
  await mgr.spawnBackend(mgr.generation, mgr.sessionPort);
  const old = mgr.backendChild;
  const exited = once(old, "exit");
  let stderr = "";
  old.stderr.on("data", (chunk) => { stderr += chunk; });
  mgr.activeTunnelLease = { token: "a".repeat(24), release() {} };
  mgr._registerTunnelChild(Object.assign(new EventEmitter(), {
    pid: 7311, _tunnelRegistered: true, _cfAuthTunnelInfo: { hostname: "unit.example" },
  }));
  const origin = await mgr.startCloudflareOrigin(mgr.sessionPort);
  mgr.tunnelChild._origin = origin;
  t.after(() => { if (origin.connected) origin.send("stop"); });
  const h = await mgr.prepareCloudflareHandoff(root);
  assert.equal(h.originPid, origin.pid);
  assert.equal(h.backendPid, old.pid);
  mgr.outgoingCfHandoff = h;
  mgr.parkCloudflareForUpdate();
  old.disconnect();
  let count = 0;
  const list = async () => {
    const r = await fetch("http://127.0.0.1:" + origin.originPort + "/mcp", {
      method: "POST",
      headers: { "x-secret-key": mgr.sessionSecret, "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++count, method: "tools/list" }),
      signal: AbortSignal.timeout(5000),
    });
    assert.ok((await r.json()).result.tools.length);
  };
  await list();
  let done = false;
  const start = mgr.spawnBackend(mgr.generation, mgr.sessionPort, h.key).finally(() => { done = true; });
  await Promise.all([start, (async () => {
    while (!done) {
      await list();
      await delay(25);
    }
  })()]);
  assert.equal(mgr.backendChild._listenerReady, true);
  await list();
  assert.ok(count > 2);
  assert.equal((await exited)[0], 0, stderr.slice(-800));
  const local = await fetch("http://127.0.0.1:" + mgr.sessionPort + "/health");
  assert.equal((await local.json()).ok, true);
  assert.equal(mgr.phase, "connected");
  t.diagnostic("Successful tools/list calls spanning port transfer: " + count);
});
