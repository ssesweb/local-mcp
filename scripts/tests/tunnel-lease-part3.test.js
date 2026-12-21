import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { PassThrough, Readable } from "node:stream";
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
  isCloudflaredClientCancelNoise,
  isCloudflaredProxyCancelBurstEvent,
  isCloudflaredFakeIpLog,
  classifyLogLineLevel,
  probeLoopbackHttpHealth,
  readLastNonEmptyLogLine,
} from "../../desktop/runtime-manager.cjs";
import {
  extractCpuTag,
  extractGpuTag,
  extractHardwareTag,
  extractCleanHostnameSlug,
  sanitizeTunnelSubdomainPrefix,
  detectLocalGpuNames,
} from "../../desktop/tunnel-subdomain.cjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import frp from "../../desktop/frp-helper.cjs";
import tsfunnel from "../../desktop/tsfunnel-helper.cjs";
import { root, temporary } from "./backend-test-helpers.mjs";

test("frp-helper clears macOS quarantine xattr and Windows Zone.Identifier safely", async t => {
  const dir = await temporary(t);
  const sample = path.join(dir, "frpc-bin");
  await writeFile(sample, "binary", "utf8");

  assert.doesNotThrow(() => frp.clearWindowsZoneIdentifier(sample, "win32"));
  assert.doesNotThrow(() => frp.clearWindowsZoneIdentifier(sample, "linux"));

  const calls = [];
  frp.clearMacQuarantine(
    sample,
    (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
    },
    "darwin"
  );
  assert.deepEqual(calls.map((c) => [c.cmd, c.args]), [
    ["/usr/bin/xattr", ["-d", "com.apple.quarantine", sample]],
  ]);

  assert.doesNotThrow(() =>
    frp.clearMacQuarantine(
      sample,
      () => {
        throw new Error("No such xattr: com.apple.quarantine");
      },
      "darwin"
    )
  );
});

test("tsfunnel-helper resolves assets, downloads with SHA-256 verification, rejects mismatch and removes binary", async t => {
  const dir = await temporary(t);
  const dataDir = path.join(dir, "data");
  const stateDir = path.join(dir, "tsfunnel-state");
  await mkdir(dataDir, { recursive: true });

  const macAsset = tsfunnel.getTsfunnelReleaseAssetInfo({
    platform: "darwin",
    arch: "arm64",
    baseUrl: "https://example.test/releases/latest/download",
  });
  assert.equal(macAsset.filename, "localmcp-tsfunnel-mac-arm64");
  assert.equal(macAsset.exeName, "localmcp-tsfunnel");

  assert.equal(
    tsfunnel.buildDefaultTsfunnelHostname({ deviceId: "win_A1b2_c3d4!" }),
    "localmcp-win-a1b2-c3d4"
  );

  const payload = Buffer.alloc(2048, 0x54);
  const expectedHash = createHash("sha256").update(payload).digest("hex");
  const winAsset = tsfunnel.getTsfunnelReleaseAssetInfo({
    platform: "win32",
    arch: "x64",
    baseUrl: "http://127.0.0.1",
  });
  let serveBadChecksum = false;

  const server = createHttpServer((req, res) => {
    if (req.url === `/${winAsset.filename}` || req.url === `/${macAsset.filename}`) {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(payload.length),
      });
      res.end(payload);
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      const digest = serveBadChecksum ? "0".repeat(64) : expectedHash;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${digest}  ${winAsset.filename}\n${digest}  ${macAsset.filename}\n`);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  serveBadChecksum = true;
  await assert.rejects(
    tsfunnel.ensureTsfunnelBinary({
      dataDir,
      baseUrl,
      platform: "win32",
      arch: "x64",
    }),
    /SHA-256/
  );
  assert.equal(
    tsfunnel.resolveTsfunnelBinary({ dataDir, platform: "win32" }),
    ""
  );

  serveBadChecksum = false;
  const stages = [];
  const xattrCalls = [];
  const installedMac = await tsfunnel.ensureTsfunnelBinary({
    dataDir,
    baseUrl,
    platform: "darwin",
    arch: "arm64",
    onProgress: (p) => stages.push(p.stage),
    execFileSyncFn: (cmd, args) => {
      xattrCalls.push([cmd, args]);
    },
  });
  assert.ok(existsSync(installedMac));
  assert.ok(stages.includes("downloading") && stages.includes("verifying") && stages.includes("ready"));
  assert.deepEqual(xattrCalls, [
    ["/usr/bin/xattr", ["-d", "com.apple.quarantine", installedMac]],
  ]);

  const overrideBin = path.join(dir, "custom-tsfunnel");
  await writeFile(overrideBin, "override", "utf8");
  const envStatus = tsfunnel.getTsfunnelStatus({
    dataDir,
    stateDir,
    platform: "darwin",
    env: { LOCAL_MCP_TSFUNNEL_BIN: overrideBin },
  });
  assert.equal(envStatus.installed, true);
  assert.equal(envStatus.source, "env");
  assert.equal(envStatus.path, overrideBin);

  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(stateDir, "tailscaled.state"), "state-bytes", "utf8");
  assert.equal(tsfunnel.hasTsfunnelAuthState(stateDir), true);

  const removed = tsfunnel.removeTsfunnelBinary({
    dataDir,
    platform: "darwin",
    removeState: true,
    stateDir,
  });
  assert.equal(removed.removed, true);
  assert.equal(existsSync(installedMac), false);
  assert.equal(existsSync(stateDir), false);
});

test("RuntimeManager tailscale_funnel routes smart auto order, guided events and non-destructive warmup recheck", async t => {
  const dir = await temporary(t);
  const stateDir = path.join(dir, "tsfunnel-state");
  const fakeBin = path.join(dir, process.platform === "win32" ? "localmcp-tsfunnel.exe" : "localmcp-tsfunnel");
  await writeFile(fakeBin, "fake-tsfunnel", "utf8");

  let mockChild = null;
  let spawnCount = 0;
  let spawnedEnv = null;
  let probeIdx = 0;
  let recheckTriggered = false;

  const manager = new RuntimeManager(root, {
    dataDir: dir,
    tsfunnelStateDir: stateDir,
    tsfunnelBin: fakeBin,
    tsfunnelWarmupTimeoutMs: 120,
    tsfunnelWarmupPollMs: 20,
    tsfunnelStartupTimeoutMs: 5000,
    tsfunnelProbeFn: async () => {
      probeIdx += 1;
      if (recheckTriggered) {
        return { ok: true, status: 200 };
      }
      if (probeIdx === 1) {
        const err = new Error("fetch failed");
        err.cause = Object.assign(new Error("getaddrinfo ENOTFOUND localmcp-test.tailnet.ts.net"), { code: "ENOTFOUND" });
        throw err;
      }
      const err = new Error("fetch failed");
      err.cause = new Error("tls handshake failure");
      throw err;
    },
    spawnFn: (_bin, _args, opts) => {
      spawnCount += 1;
      spawnedEnv = opts?.env || {};
      const child = new EventEmitter();
      child.pid = 99000 + spawnCount;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {
        if (child.exitCode === null) {
          child.exitCode = 0;
          child.stdout.end();
          child.stderr.end();
          child.emit("exit", 0, null);
        }
        return true;
      };
      mockChild = child;
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({ event: "auth_url", url: "https://login.tailscale.com/a/abc123" })}\n`);
      });
      return child;
    },
  });
  t.after(async () => {
    await manager.dispose();
  });
  manager.nodeBinary = process.execPath;

  // Off by default until installed + enabled + (stateExists || authKey)
  assert.deepEqual(manager.getAutoProviderOrder(false), ["localhost_run", "cloudflare_quick", "tunnl_gg"]);
  manager.saveSettings({ tailscaleEnabled: true });
  assert.deepEqual(manager.getAutoProviderOrder(false), ["localhost_run", "cloudflare_quick", "tunnl_gg"]);

  await mkdir(stateDir, { recursive: true });
  const stateFile = path.join(stateDir, "tailscaled.state");
  await writeFile(stateFile, "saved-node-state", "utf8");
  assert.deepEqual(manager.getAutoProviderOrder(false), [
    "tailscale_funnel",
    "localhost_run",
    "cloudflare_quick",
    "tunnl_gg",
  ]);

  manager.saveSettings({
    connectionMode: "tunnel",
    tunnelProvider: "tailscale_funnel",
    tailscaleHostname: "Custom Box!",
    tailscaleAuthKey: "tskey-auth-test",
  });
  assert.equal(manager.getEffectiveTsfunnelHostname(), "custom-box");

  const observedSteps = [];
  manager.on("state", (snap) => {
    const step = snap?.tailscaleFunnel?.step;
    if (step && observedSteps[observedSteps.length - 1] !== step) {
      observedSteps.push(step);
    }
  });

  manager.generation += 1;
  const gen = manager.generation;
  const originPromise = manager.spawnTailscaleFunnelTunnel(gen, 18799, {
    interactiveGuide: true,
    warmupTimeoutMs: 120,
    pollIntervalMs: 20,
  });

  const waitUntil = async (pred, timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return;
      await delay(15);
    }
    throw new Error("Timed out waiting for expected Tailscale state");
  };

  await waitUntil(() => manager.tailscaleState.step === "auth_login");
  assert.equal(manager.tailscaleState.authUrl, "https://login.tailscale.com/a/abc123");
  assert.equal(manager.tailscaleState.guidanceActive, true);
  assert.equal(spawnedEnv?.TS_AUTHKEY, "tskey-auth-test");

  mockChild.stdout.write(`${JSON.stringify({ event: "error", code: "https_disabled", message: "https must be enabled" })}\n`);
  await waitUntil(() => manager.tailscaleState.step === "enable_https");

  mockChild.stdout.write(`${JSON.stringify({ event: "error", code: "funnel_disabled", message: "funnel disabled" })}\n`);
  await waitUntil(() => manager.tailscaleState.step === "enable_funnel");

  mockChild.stdout.write(
    `${JSON.stringify({ event: "connected", fqdn: "custom-box.tailnet.ts.net.", tailscaleIPs: ["100.64.0.9"] })}\n`
  );
  mockChild.stdout.write(
    `${JSON.stringify({ event: "ready", url: "https://custom-box.tailnet.ts.net", funnel: true })}\n`
  );

  await waitUntil(() => manager.tailscaleState.step === "cert_pending");
  assert.equal(existsSync(stateFile), true, "cert_pending must preserve tailscaled.state");
  assert.equal(await readFile(stateFile, "utf8"), "saved-node-state");

  recheckTriggered = true;
  manager.recheckTailscaleFunnel();
  const origin = await originPromise;
  assert.equal(origin, "https://custom-box.tailnet.ts.net");
  assert.equal(manager.tailscaleState.step, "ready");
  assert.equal(manager.settings.tailscaleLastFqdn, "custom-box.tailnet.ts.net");
  assert.ok(observedSteps.includes("auth_login"));
  assert.ok(observedSteps.includes("enable_https"));
  assert.ok(observedSteps.includes("enable_funnel"));
  assert.ok(observedSteps.includes("dns_provisioning"));
  assert.ok(observedSteps.includes("cert_provisioning"));
  assert.ok(observedSteps.includes("cert_pending"));
  assert.ok(observedSteps.includes("ready"));

  await manager.stopSession();
  assert.equal(manager.tailscaleState.guidanceActive, false);
});

test("Multi-instance desktop isolation, port conflict classification, and fixed-tunnel anti-hijack leases", async t => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const coord = require("../../src/core/instance-coordination.cjs");
  const { startTunnel } = await import("../../src/cli/tunnel.js");

  const tmpRoot = await temporary(t);
  const coordDir = path.join(tmpRoot, "coord-locks");
  const profilesDir = path.join(tmpRoot, "profiles");

  // 1. Multi-instance argv / Ctrl modifier parsing & auto slot allocation with dead-lock reclaim
  assert.deepEqual(coord.parseDesktopMultiInstanceArgs(["--profile=Work_Alpha"], {}), {
    profileSlug: "work_alpha",
    wantsNewInstance: false,
    explicitMulti: true,
  });
  assert.deepEqual(coord.parseDesktopMultiInstanceArgs(["--new-instance"], {}), {
    profileSlug: "",
    wantsNewInstance: true,
    explicitMulti: true,
  });
  assert.equal(coord.detectCtrlLaunchModifier({ platform: "linux", argv: ["--ctrl-multi"], env: {} }), true);
  assert.equal(coord.detectCtrlLaunchModifier({ platform: "linux", argv: [], env: { LOCAL_MCP_CTRL_LAUNCH: "1" } }), true);

  // Use a separate live child pid as slot owner so isInstanceLockAlive stays true
  const holderProc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  t.after(() => {
    try { holderProc.kill("SIGKILL"); } catch {}
  });
  await new Promise((resolve) => setTimeout(resolve, 60));

  const slotA = coord.allocateAutoInstanceSlot({ baseProfilesDir: profilesDir, ownerPid: holderProc.pid });
  assert.equal(slotA.slotName, "instance-2");
  const slotB = coord.allocateAutoInstanceSlot({ baseProfilesDir: profilesDir, ownerPid: process.pid });
  assert.equal(slotB.slotName, "instance-3");
  assert.notEqual(slotA.dataDir, slotB.dataDir);
  coord.releaseInstanceLockFile({ dataDir: slotB.dataDir, pid: process.pid });

  // Dead PID slot must be reclaimable cleanly
  await writeFile(
    path.join(profilesDir, "instance-2", "instance.lock.json"),
    JSON.stringify({ pid: 9999999, instanceId: "desktop:instance-2" }),
    "utf8"
  );
  const reclaimed = coord.allocateAutoInstanceSlot({ baseProfilesDir: profilesDir, ownerPid: process.pid });
  assert.equal(reclaimed.slotName, "instance-2");
  coord.releaseInstanceLockFile({ dataDir: reclaimed.dataDir, pid: process.pid });

  // 2. RuntimeManager isolated instances: separate artifactDir, deviceId, secretKey & port conflict owner detection
  const dirA = path.join(tmpRoot, "deskA");
  const dirB = path.join(tmpRoot, "deskB");
  const rmA = new RuntimeManager(root, {
    dataDir: dirA,
    homedir: tmpRoot,
    coordDir,
    instanceId: "desktop:default",
    nodeBinary: process.execPath,
    allowQuickFallbackOnConflict: false,
  });
  const rmB = new RuntimeManager(root, {
    dataDir: dirB,
    homedir: tmpRoot,
    coordDir,
    instanceId: "desktop:work",
    isIsolatedInstance: true,
    nodeBinary: process.execPath,
    allowQuickFallbackOnConflict: false,
  });
  rmA.settings.allowedRoots = [dirA];
  rmB.settings.allowedRoots = [dirB];
  t.after(async () => {
    await rmB.dispose().catch(() => {});
    await rmA.dispose().catch(() => {});
  });

  await rmA.initialize();
  await rmB.initialize();
  assert.ok(rmA._deviceId && rmB._deviceId);
  assert.notEqual(rmA._deviceId, rmB._deviceId, "Isolated instances must have distinct deviceIds");
  assert.notEqual(rmA.artifactDir, rmB.artifactDir);
  assert.notEqual(rmA.tsfunnelStateDir, rmB.tsfunnelStateDir);

  // Occupy a sticky port with a real HTTP server claiming /health (simulating another LocalMCP instance)
  const netMod = await import("node:net");
  const extConns = new Set();
  const extSock = netMod.createServer((s) => {
    extConns.add(s);
    s.on("close", () => extConns.delete(s));
  });
  await new Promise((resolve) => extSock.listen(0, "127.0.0.1", resolve));
  const extPort = extSock.address().port;
  t.after(() => {
    for (const s of extConns) {
      try { s.destroy(); } catch {}
    }
    return new Promise((resolve) => extSock.close(resolve));
  });

  // Pick a port inside 20000..45000 for external socket test & localmcp registry test
  const probeFree = await coord.pickAvailablePort({ min: 25000, max: 35000, coordDir });
  const occupiedPort = probeFree.port;
  const occSrv = createHttpServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "local-mcp", deviceId: rmA._deviceId, mcpPath: "/mcp" }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => occSrv.listen(occupiedPort, "127.0.0.1", resolve));
  t.after(() => {
    occSrv.closeAllConnections?.();
    return new Promise((resolve) => occSrv.close(resolve));
  });

  coord.registerActiveInstancePort({
    coordDir,
    instanceKey: dirA,
    pid: holderProc.pid,
    mode: "desktop",
    instanceId: "desktop:default",
    deviceId: rmA._deviceId,
    dataDir: dirA,
    port: occupiedPort,
  });
  const localConflict = await coord.inspectPortConflict({
    port: occupiedPort,
    coordDir,
    selfPid: process.pid,
    selfDataDir: dirB,
  });
  assert.equal(localConflict.ok, false);
  assert.equal(localConflict.ownerKind, "localmcp-instance");
  assert.equal(localConflict.ownerInfo?.instanceId, "desktop:default");

  const extConflict = await coord.inspectPortConflict({
    port: extPort,
    coordDir,
    selfPid: process.pid,
    selfDataDir: dirB,
  });
  assert.equal(extConflict.ok, false);
  assert.equal(extConflict.ownerKind, "external");

  // Force rmB preferredLocalPort = occupiedPort -> emits local-port-changed & switches cleanly
  let portChangedEvent = null;
  rmB.on("local-port-changed", (ev) => { portChangedEvent = ev; });
  rmB.settings.preferredLocalPort = occupiedPort;
  const resolvedPortB = await rmB.resolveStickyLocalPort();
  assert.notEqual(resolvedPortB, occupiedPort);
  assert.ok(portChangedEvent && portChangedEvent.ownerKind === "localmcp-instance");
  assert.equal(portChangedEvent.previousPort, occupiedPort);
  assert.equal(portChangedEvent.nextPort, resolvedPortB);

  // 3. Fixed-tunnel anti-hijack leases across cloudflare_auth, frp_custom, and tailscale_funnel
  for (const scenario of [
    {
      provider: "cloudflare_auth",
      keysMeta: coord.buildFixedTunnelResourceKeys({
        provider: "cloudflare_auth",
        hostname: "fixed.example.com",
        cfTunnelId: "11111111-2222-3333-4444-555555555555",
      }),
      setupSettings: (rm) => {
        rm.settings.tunnelProvider = "cloudflare_auth";
        rm.settings.cfAuthHostname = "fixed.example.com";
        rm.settings.cfAuthTunnelName = "mcp-fixed";
      },
      cliCfg: { tunnel: "cloudflare_auth", cfToken: "tok", cfHostname: "fixed.example.com" },
    },
    {
      provider: "frp_custom",
      keysMeta: coord.buildFixedTunnelResourceKeys({
        provider: "frp_custom",
        frpServerAddr: "frp.example.com",
        frpServerPort: 7000,
        frpProxyType: "http",
        frpCustomDomain: "frp-mcp.example.com",
        frpPublicUrl: "https://frp-mcp.example.com",
      }),
      setupSettings: (rm) => {
        rm.settings.tunnelProvider = "frp_custom";
        rm.settings.frpServerAddr = "frp.example.com";
        rm.settings.frpServerPort = 7000;
        rm.settings.frpProxyType = "http";
        rm.settings.frpCustomDomain = "frp-mcp.example.com";
        rm.settings.frpPublicUrl = "https://frp-mcp.example.com";
      },
      cliCfg: { tunnel: "frp_custom", frpServer: "frp.example.com", frpPort: 7000, frpDomain: "frp-mcp.example.com" },
    },
    {
      provider: "tailscale_funnel",
      keysMeta: coord.buildFixedTunnelResourceKeys({
        provider: "tailscale_funnel",
        tsHostname: "shared-ts-node",
        tsStateDir: rmB.tsfunnelStateDir,
      }),
      setupSettings: (rm) => {
        rm.settings.tunnelProvider = "tailscale_funnel";
        rm.settings.tailscaleHostname = "shared-ts-node";
      },
      cliCfg: { tunnel: "tailscale_funnel", tsHostname: "shared-ts-node" },
    },
  ]) {
    // Active holder process holds fixed tunnel lease
    const holderLeaseRes = coord.acquireTunnelLease({
      coordDir,
      provider: scenario.provider,
      displayTarget: scenario.keysMeta.displayTarget,
      keys: scenario.keysMeta.keys,
      owner: {
        pid: holderProc.pid,
        instanceId: "desktop:default",
        deviceId: rmA._deviceId,
        dataDir: dirA,
        port: occupiedPort,
        mode: "desktop",
      },
    });
    assert.equal(holderLeaseRes.ok, true);

    // Instance B (Desktop) refuses to steal and downgrades cleanly to local mode with conflict notice
    rmB.sessionForcedLocal = false;
    rmB.tunnelConflictNotice = null;
    scenario.setupSettings(rmB);
    rmB.generation += 1;
    let downgradedEv = null;
    const onDown = (ev) => { downgradedEv = ev; };
    rmB.once("tunnel-conflict-downgrade", onDown);
    const fallbackOrigin = await rmB.connectAndVerifyTunnel(scenario.provider, rmB.generation, resolvedPortB, "sec-123");
    assert.equal(fallbackOrigin, `http://127.0.0.1:${resolvedPortB}`);
    assert.equal(rmB.activeProvider, "local");
    assert.equal(rmB.isSessionLocalMode(), true);
    assert.ok(downgradedEv && downgradedEv.provider === scenario.provider && downgradedEv.downgradedTo === "local");
    assert.equal(rmB.getSnapshot().tunnelConflict?.holderPid, holderProc.pid);
    // Original holder lease must still exist on disk untouched!
    assert.equal(existsSync(holderLeaseRes.lease.files[0]), true);

    // CLI startTunnel also refuses to steal and degrades safely to local
    const cliNotes = [];
    const cliTunnel = await startTunnel(
      { ...scenario.cliCfg, coordDir, quickFallback: false, onStatus: (m) => cliNotes.push(m) },
      resolvedPortB,
      dirB
    );
    assert.equal(cliTunnel.provider, "local");
    assert.equal(cliTunnel.downgradedFrom, scenario.provider);
    assert.ok(cliNotes.some((n) => n.includes(String(holderProc.pid))));

    holderLeaseRes.lease.release();
  }

  // 4. Stale lease from dead PID is automatically cleared & re-acquired
  const staleMeta = coord.buildFixedTunnelResourceKeys({
    provider: "frp_custom",
    frpServerAddr: "frp.example.com",
    frpServerPort: 7000,
    frpCustomDomain: "stale.example.com",
  });
  const staleLease = coord.acquireTunnelLease({
    coordDir,
    provider: "frp_custom",
    displayTarget: "stale.example.com",
    keys: staleMeta.keys,
    owner: { pid: 9999999, instanceId: "dead-inst", dataDir: path.join(tmpRoot, "dead") },
  });
  assert.equal(staleLease.ok, true);
  const takeover = coord.acquireTunnelLease({
    coordDir,
    provider: "frp_custom",
    displayTarget: "stale.example.com",
    keys: staleMeta.keys,
    owner: { pid: process.pid, instanceId: "desktop:work", dataDir: dirB },
  });
  assert.equal(takeover.ok, true, "Dead-PID lease must be reclaimable cleanly");
  takeover.lease.release();
});

test("TUN watchdog preserves hairpin loopback skip without burst, self-heals on Fake-IP cancel burst with cooldown/cap, and downgrades isolated cancel noise", async (t) => {
  // 1. Log noise classification & paired event counting
  const cancelPair1 =
    '2026-12-18T04:56:51.288Z 2026-12-18T04:56:51Z ERR error="Incoming request ended abruptly: context canceled" connIndex=0 event=1 ingressRule=0 originService=http://127.0.0.1:24892';
  const cancelPair2 =
    '2026-12-18T04:56:51.470Z 2026-12-18T04:56:51Z ERR failed to proxy HTTP: Incoming request ended abruptly: context canceled';
  const cancelSimple =
    '2026-12-18T04:57:52.323Z 2026-12-18T04:57:52Z ERR failed to proxy HTTP: context canceled';
  const realErr =
    '2026-12-18T04:57:52.323Z 2026-12-18T04:57:52Z ERR Failed to serve tunnel connection error="connection reset by peer"';
  const fakeIpReg =
    '2026-12-18T04:57:32.772Z 2026-12-18T04:57:32Z INF Registered tunnel connection connIndex=0 event=0 ip=198.18.0.179 location=hkg10 protocol=http2';

  assert.equal(isCloudflaredClientCancelNoise(cancelPair1), true);
  assert.equal(isCloudflaredClientCancelNoise(cancelPair2), true);
  assert.equal(isCloudflaredClientCancelNoise(cancelSimple), true);
  assert.equal(isCloudflaredClientCancelNoise(realErr), false);
  assert.equal(isCloudflaredProxyCancelBurstEvent(cancelPair1), false, "Paired error= line must not double-count");
  assert.equal(isCloudflaredProxyCancelBurstEvent(cancelPair2), true);
  assert.equal(isCloudflaredProxyCancelBurstEvent(cancelSimple), true);
  assert.equal(isCloudflaredFakeIpLog(fakeIpReg), true);
  assert.equal(isCloudflaredFakeIpLog("ip=198.41.192.77"), false);

  assert.equal(classifyLogLineLevel("tunnel", cancelPair1), "info");
  assert.equal(classifyLogLineLevel("tunnel", cancelPair2), "info");
  assert.equal(classifyLogLineLevel("tunnel", realErr), "error");
  assert.equal(classifyLogLineLevel("main", cancelPair2), "error", "Non-tunnel sources keep ERR as error");

  const startTestServer = (handler) =>
    new Promise((resolve, reject) => {
      const srv = createHttpServer(handler);
      srv.on("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        t.after(() => new Promise((r) => srv.close(() => r())));
        resolve({ srv, port: addr.port, origin: `http://127.0.0.1:${addr.port}` });
      });
    });

  let publicMode = "hang"; // "hang" | "200"
  const localSrv = await startTestServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });
  const metricsSrv = await startTestServer((req, res) => {
    if (req.url === "/ready") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: 200, readyConnections: 2 }));
      return;
    }
    res.writeHead(404).end();
  });
  const pubSrv = await startTestServer((req, res) => {
    if (req.url !== "/health") {
      res.writeHead(404).end();
      return;
    }
    if (publicMode === "hang") {
      return; // hang past probeTimeoutMs to simulate TUN hairpin or zombie tunnel timeout
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  const dir = await temporary(t);
  const mgr = new RuntimeManager(root, {
    dataDir: dir,
    hasActiveTunInterface: () => true,
    tunnelWatchdogIntervalMs: 8000,
    tunnelWatchdogFastRetryDelaysMs: [30, 40],
    tunnelWatchdogProbeTimeoutMs: 120,
    tunnelWatchdogMetricsTimeoutMs: 250,
    tunnelCancelBurstWindowMs: 5000,
    tunnelCancelBurstThreshold: 4,
    tunnelCancelBurstActiveTtlMs: 4000,
    tunnelCancelBurstCooldownMs: 250,
    tunnelCancelBurstMaxReconnects: 2,
    tunnelCancelBurstCapWindowMs: 60000,
  });
  t.after(() => mgr.dispose());

  // Verify readLogsPage downgrades isolated cancel lines in tunnelLogPath
  await writeFile(mgr.tunnelLogPath, `${cancelPair1}\n${cancelPair2}\n${realErr}\n`, "utf8");
  const parsedLogs = mgr.readLogs("tunnel", 20);
  assert.equal(parsedLogs.length, 3);
  assert.equal(parsedLogs[0].level, "info");
  assert.equal(parsedLogs[1].level, "info");
  assert.equal(parsedLogs[2].level, "error");

  const makeFakeChild = () => {
    const child = new EventEmitter();
    child.pid = 999999;
    child.exitCode = null;
    child.signalCode = null;
    child._cfMetricsOrigin = metricsSrv.origin;
    child._cfFakeIpDetected = true;
    return child;
  };

  let reconnects = [];
  mgr.killTunnelOnly = async () => {
    mgr.tunnelChild = null;
  };
  mgr.scheduleTunnelReconnect = (_gen, provider, label) => {
    reconnects.push({ provider, label });
  };

  let child1 = makeFakeChild();
  mgr.tunnelChild = child1;
  mgr.settings.connectionMode = "tunnel";
  mgr.settings.tunnelProvider = "cloudflare_auth";
  mgr.activeProvider = "cloudflare_auth";
  mgr.phase = "connected";
  mgr.publicOrigin = pubSrv.origin;
  mgr.sessionPort = localSrv.port;

  // 2. Pure TUN hairpin timeout (even with sub-threshold 3 cancels) MUST keep tunLoopbackSkipped & zero reconnects
  const t0 = Date.now();
  for (let i = 0; i < 3; i += 1) {
    const res = mgr.recordTunnelProxyCancelEvent(child1, cancelPair2, t0 + i * 10);
    assert.equal(res.triggered, false);
  }
  const pureTunRes = await mgr.triggerTunnelHealthCheck("periodic");
  assert.equal(pureTunRes.ok, true);
  assert.equal(pureTunRes.tunLoopbackSkipped, true);
  assert.equal(pureTunRes.reason, "tun_transport_error_skipped");
  assert.equal(reconnects.length, 0);

  // 3. Burst reaching threshold while public probe returns 200 OK -> clears burst without reconnecting
  publicMode = "200";
  const healthyBurst = mgr.recordTunnelProxyCancelEvent(child1, cancelPair2, t0 + 50);
  assert.equal(healthyBurst.triggered, true);
  await delay(200);
  assert.equal(reconnects.length, 0);
  assert.equal(mgr.isTunnelProxyCancelBurstActive(child1), false, "Healthy 200 probe must clear active burst state");

  // Wait past cooldown, then simulate real half-open zombie tunnel under TUN + Fake-IP burst
  await delay(300);
  publicMode = "hang";
  const t1 = Date.now();
  for (let i = 0; i < 4; i += 1) {
    mgr.recordTunnelProxyCancelEvent(child1, cancelPair2, t1 + i * 5);
  }
  const deadline = Date.now() + 4000;
  while (reconnects.length < 1 && Date.now() < deadline) {
    await delay(30);
  }
  assert.equal(reconnects.length, 1, "TUN + Fake-IP cancel burst + 3-strike timeout must trigger self-heal reconnect");
  assert.match(reconnects[0].label, /tun_fakeip_cancel_burst_timeout/);
  const tunnelLogAfterHeal = await readFile(mgr.tunnelLogPath, "utf8");
  assert.match(tunnelLogAfterHeal, /\[ERROR\].*半开僵死/);

  // 4. Immediately after burst reconnect (inside 250ms cooldown), another burst MUST NOT reconnect (anti-oscillation)
  const child2 = makeFakeChild();
  mgr.tunnelChild = child2;
  const tCooldown = Date.now();
  let lastCooldownRes = null;
  for (let i = 0; i < 4; i += 1) {
    lastCooldownRes = mgr.recordTunnelProxyCancelEvent(child2, cancelPair2, tCooldown + i * 5);
  }
  assert.equal(lastCooldownRes.triggered, false);
  assert.equal(lastCooldownRes.reason, "cooldown");
  const probeInCooldown = await mgr.triggerTunnelHealthCheck("periodic");
  assert.equal(probeInCooldown.ok, true);
  assert.equal(probeInCooldown.tunLoopbackSkipped, true);
  assert.equal(reconnects.length, 1);

  // 5. After cooldown, 2nd burst reconnect succeeds, then 3rd burst is blocked by maxReconnects cap (2)
  await delay(300);
  const t2 = Date.now();
  for (let i = 0; i < 4; i += 1) {
    mgr.recordTunnelProxyCancelEvent(child2, cancelPair2, t2 + i * 5);
  }
  const deadline2 = Date.now() + 4000;
  while (reconnects.length < 2 && Date.now() < deadline2) {
    await delay(30);
  }
  assert.equal(reconnects.length, 2);

  await delay(300);
  const child3 = makeFakeChild();
  mgr.tunnelChild = child3;
  const t3 = Date.now();
  let capRes = null;
  for (let i = 0; i < 4; i += 1) {
    capRes = mgr.recordTunnelProxyCancelEvent(child3, cancelPair2, t3 + i * 5);
  }
  assert.equal(capRes.triggered, false);
  assert.equal(capRes.reason, "reconnect_cap");
  assert.equal(reconnects.length, 2, "Cap must stop burst reconnect oscillation");
});

test("Windows recycled PIDs do not pin a lease and handoff cannot take another profile", async (t) => {
  const coord = (await import("../../src/core/instance-coordination.cjs")).default;
  const ref = Date.now() - 60_000;
  const record = { ownerPid: process.pid, acquiredAt: new Date(ref).toISOString() };
  assert.equal(coord.isTunnelLeaseRecordAlive(record, () => Date.now()), false);
  assert.equal(coord.isTunnelLeaseRecordAlive(record, () => ref - 1), true);
  assert.equal(coord.isTunnelLeaseRecordAlive(record, () => 0), true);
  const dir = await temporary(t);
  const opts = { coordDir: dir, provider: "cloudflare_auth", keys: ["unit:host", "unit:tunnel"] };
  const owner = { pid: 9999999, childPid: process.pid, instanceId: "unit", dataDir: dir };
  const old = coord.acquireTunnelLease({ ...opts, owner });
  assert.ok(old.ok);
  const handoff = { pid: process.pid, ownerPid: owner.pid, token: old.lease.token };
  const next = { pid: process.pid, instanceId: "unit", dataDir: dir, handoff };
  assert.equal(coord.acquireTunnelLease({ ...opts, owner: { ...next, dataDir: path.join(dir, "other") } }).ok, false);
  assert.equal(coord.acquireTunnelLease({ ...opts, owner: { ...next, handoff: null } }).ok, false);
  const claimed = coord.acquireTunnelLease({ ...opts, owner: next });
  assert.ok(claimed.ok);
  old.lease.release();
  assert.ok(claimed.lease.files.every((file) => existsSync(file)));
  claimed.lease.release();
});

test("fixed tunnel lease rejects PID reuse (magpie-bun / mismatched startTime), recognizes Linux MainThread/nodejs owners, reclaims same-instance orphan cloudflared, and protects live cross-instance tunnels", async (t) => {
  const coordMod = await import("../../src/core/instance-coordination.cjs");
  const coord = coordMod.default || coordMod;
  const tmpRoot = await temporary(t);
  const coordDir = path.join(tmpRoot, "coord");
  const dirDefault = path.join(tmpRoot, "data-default");
  const dirWork = path.join(tmpRoot, "data-work");
  const { startTunnel } = await import("../../src/cli/tunnel.js");
  assert.equal(typeof startTunnel, "function");

  const cfMeta = coord.buildFixedTunnelResourceKeys({
    provider: "cloudflare_auth",
    hostname: "mcp.example.test",
    cfTunnelId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  });

  // Helper dummy process whose OS PID is genuinely alive during the test
  const aliveProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => {
    try { aliveProc.kill(); } catch {}
  });

  // Case 1: Dead ownerPid + ownerChildPid reused by unrelated process (e.g. magpie-bun started after lease)
  const staleChildLeasePath = coord.buildTunnelLeaseFilePath(coordDir, cfMeta.keys[0]);
  await mkdir(path.dirname(staleChildLeasePath), { recursive: true });
  const acquiredAtMs = Date.now() - 3_600_000; // 1 hour ago
  await writeFile(
    staleChildLeasePath,
    JSON.stringify({
      resourceKey: cfMeta.keys[0],
      provider: "cloudflare_auth",
      displayTarget: "mcp.example.test",
      ownerPid: 9999998,
      ownerProcName: "localmcp",
      ownerChildPid: aliveProc.pid,
      ownerChildAssignedAtMs: acquiredAtMs + 500,
      ownerInstanceId: "desktop:default",
      ownerMode: "desktop",
      ownerDataDir: dirDefault,
      token: "old-tok-1",
      acquiredAt: new Date(acquiredAtMs).toISOString(),
      heartbeatAt: new Date(acquiredAtMs + 500).toISOString(),
    }),
    "utf8"
  );

  const livenessReusedChild = coord.evaluateTunnelLeaseLiveness(
    JSON.parse(await readFile(staleChildLeasePath, "utf8")),
    {
      inspectProcessFn: (pid) =>
        pid === aliveProc.pid
          ? { alive: true, name: "magpie-bun", startTimeMs: acquiredAtMs + 600_000 }
          : { alive: false, name: "", startTimeMs: 0 },
    }
  );
  assert.equal(livenessReusedChild.alive, false, "Reused unrelated child PID (magpie-bun) must not hold tunnel lease");
  assert.equal(livenessReusedChild.reason, "child_pid_reused_name");

  const reclaimedReusedChild = coord.acquireTunnelLease({
    coordDir,
    provider: "cloudflare_auth",
    displayTarget: "mcp.example.test",
    keys: cfMeta.keys,
    owner: { pid: process.pid, instanceId: "desktop:default", dataDir: dirDefault, mode: "desktop" },
    inspectProcessFn: (pid) =>
      pid === aliveProc.pid
        ? { alive: true, name: "magpie-bun", startTimeMs: acquiredAtMs + 600_000 }
        : { alive: true, name: "localmcp", startTimeMs: Date.now() - 5000 },
  });
  assert.equal(reclaimedReusedChild.ok, true, "New instance must reclaim lease whose child PID was reused by unrelated process");
  reclaimedReusedChild.lease.release();

  // Case 2: ownerPid alive at OS level, but reused by another process (or same name started >60s after lease)
  await writeFile(
    staleChildLeasePath,
    JSON.stringify({
      resourceKey: cfMeta.keys[0],
      provider: "cloudflare_auth",
      displayTarget: "mcp.example.test",
      ownerPid: aliveProc.pid,
      ownerProcName: "localmcp",
      ownerStartTimeMs: acquiredAtMs - 1000,
      ownerChildPid: 0,
      ownerInstanceId: "desktop:default",
      ownerMode: "desktop",
      ownerDataDir: dirDefault,
      token: "old-tok-2",
      acquiredAt: new Date(acquiredAtMs).toISOString(),
      heartbeatAt: new Date(acquiredAtMs).toISOString(),
    }),
    "utf8"
  );
  const reclaimedReusedOwner = coord.acquireTunnelLease({
    coordDir,
    provider: "cloudflare_auth",
    displayTarget: "mcp.example.test",
    keys: cfMeta.keys,
    owner: { pid: process.pid, instanceId: "desktop:default", dataDir: dirDefault, mode: "desktop" },
    inspectProcessFn: (pid) =>
      pid === aliveProc.pid
        ? { alive: true, name: "localmcp", startTimeMs: acquiredAtMs + 500_000 }
        : { alive: true, name: "localmcp", startTimeMs: Date.now() - 5000 },
  });
  assert.equal(reclaimedReusedOwner.ok, true, "Lease whose ownerPid was recycled after lease creation must be reclaimable");
  reclaimedReusedOwner.lease.release();

  // Case 3: Dead ownerPid + genuine orphaned cloudflared child belonging to SAME instance -> kill orphan and self-heal
  await writeFile(
    staleChildLeasePath,
    JSON.stringify({
      resourceKey: cfMeta.keys[0],
      provider: "cloudflare_auth",
      displayTarget: "mcp.example.test",
      ownerPid: 9999997,
      ownerProcName: "localmcp",
      ownerChildPid: aliveProc.pid,
      ownerChildProcName: "cloudflared",
      ownerChildAssignedAtMs: acquiredAtMs + 500,
      ownerInstanceId: "desktop:default",
      ownerMode: "desktop",
      ownerDataDir: dirDefault,
      token: "old-tok-3",
      acquiredAt: new Date(acquiredAtMs).toISOString(),
      heartbeatAt: new Date(acquiredAtMs + 500).toISOString(),
    }),
    "utf8"
  );
  const killedOrphans = [];
  const selfHealed = coord.acquireTunnelLease({
    coordDir,
    provider: "cloudflare_auth",
    displayTarget: "mcp.example.test",
    keys: cfMeta.keys,
    owner: { pid: process.pid, instanceId: "desktop:default", dataDir: dirDefault, mode: "desktop" },
    inspectProcessFn: (pid) =>
      pid === aliveProc.pid
        ? { alive: true, name: "cloudflared", startTimeMs: acquiredAtMs + 400 }
        : { alive: false, name: "", startTimeMs: 0 },
    killOrphanedChildFn: (pid) => {
      killedOrphans.push(pid);
      return true;
    },
  });
  assert.equal(selfHealed.ok, true, "Same instance must self-heal dead owner + orphaned cloudflared child");
  assert.deepEqual(killedOrphans, [aliveProc.pid]);
  selfHealed.lease.release();

  // Case 4: Dead ownerPid + genuine live cloudflared child belonging to ANOTHER instance -> refuse hijack
  await writeFile(
    staleChildLeasePath,
    JSON.stringify({
      resourceKey: cfMeta.keys[0],
      provider: "cloudflare_auth",
      displayTarget: "mcp.example.test",
      ownerPid: 9999996,
      ownerProcName: "localmcp",
      ownerChildPid: aliveProc.pid,
      ownerChildProcName: "cloudflared",
      ownerChildAssignedAtMs: acquiredAtMs + 500,
      ownerInstanceId: "desktop:default",
      ownerMode: "desktop",
      ownerDataDir: dirDefault,
      token: "old-tok-4",
      acquiredAt: new Date(acquiredAtMs).toISOString(),
      heartbeatAt: new Date(acquiredAtMs + 500).toISOString(),
    }),
    "utf8"
  );
  const otherKilled = [];
  const blockedCrossInstance = coord.acquireTunnelLease({
    coordDir,
    provider: "cloudflare_auth",
    displayTarget: "mcp.example.test",
    keys: cfMeta.keys,
    owner: { pid: process.pid, instanceId: "desktop:work", dataDir: dirWork, mode: "desktop" },
    inspectProcessFn: (pid) =>
      pid === aliveProc.pid
        ? { alive: true, name: "cloudflared", startTimeMs: acquiredAtMs + 400 }
        : { alive: false, name: "", startTimeMs: 0 },
    killOrphanedChildFn: (pid) => {
      otherKilled.push(pid);
      return true;
    },
  });
  assert.equal(blockedCrossInstance.ok, false, "Different instance must still be blocked when another instance's cloudflared is alive");
  assert.equal(blockedCrossInstance.error?.code, "TUNNEL_LEASE_CONFLICT");
  assert.deepEqual(otherKilled, []);

  // Case 5: Verify desktop/main.cjs releases tunnel & lease before spawning external updater (unless cfHandoff preserved it)
  const mainSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.match(mainSrc, /releaseTunnelBeforeUpdater/);
  const fastUpdaterIdx = mainSrc.indexOf("launchWindowsFastUpdater({");
  const releaseBeforeFastIdx = mainSrc.lastIndexOf("await releaseTunnelBeforeUpdater();", fastUpdaterIdx);
  assert.ok(releaseBeforeFastIdx > 0 && releaseBeforeFastIdx < fastUpdaterIdx, "main.cjs must release tunnel lease before launching fast updater");
  const handoffIdx = mainSrc.lastIndexOf("prepareCloudflareHandoff", fastUpdaterIdx);
  assert.ok(handoffIdx > 0 && handoffIdx < releaseBeforeFastIdx, "main.cjs must attempt prepareCloudflareHandoff before tearing down tunnel");

  // Case 6: Linux Node.js thread comm names (MainThread / nodejs) remain recognized as live owners
  for (const linuxComm of ["MainThread", "nodejs"]) {
    const liveLinux = coord.evaluateTunnelLeaseLiveness(
      {
        provider: "cloudflare_auth",
        ownerPid: process.pid,
        ownerMode: "desktop",
        acquiredAt: new Date(Date.now() - 5_000).toISOString(),
      },
      {
        inspectProcessFn: () => ({ alive: true, name: linuxComm.toLowerCase(), startTimeMs: Date.now() - 10_000 }),
      }
    );
    assert.equal(liveLinux.alive, true, `Linux comm ${linuxComm} must be recognized as live owner`);
    assert.equal(liveLinux.ownerAlive, true);
  }
});
