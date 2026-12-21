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

test("Issue #6: cloudflare_auth verification failure, registration timeout, stale exit race, and pre-spawn config reaper leave zero orphan processes", async (t) => {
  const dir = await temporary(t);
  const cfDir = path.join(dir, ".cloudflared");
  await mkdir(cfDir, { recursive: true });
  const fakeTunnelId = "11111111-2222-4333-8444-555555555555";
  await writeFile(path.join(cfDir, "cert.pem"), "FAKE-CERT\n", "utf8");
  await writeFile(path.join(cfDir, `${fakeTunnelId}.json`), '{"TunnelID":"11111111-2222-4333-8444-555555555555"}\n', "utf8");

  const pidFile = path.join(dir, "fake-cf.pid");
  const preloadPath = path.join(dir, "fake-cf-preload.cjs");
  await writeFile(
    preloadPath,
    [
      '"use strict";',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const Module = require("node:module");',
      'if (path.basename(process.argv[1] || "") === "tunnel") {',
      "  const args = process.argv.slice(1);",
      "  Module.runMain = () => {",
      '    if (args[1] === "list") {',
      '      process.stdout.write(JSON.stringify([{ id: process.env.__FAKE_CF_TUNNEL_ID, name: "mcp-local-control" }]) + "\\n");',
      "      process.exit(0);",
      "    }",
      '    if (args[1] === "route") {',
      "      process.exit(0);",
      "    }",
      '    if (args.includes("run")) {',
      '      if (args[args.indexOf("--protocol") + 1] !== "auto") {',
      '        process.stderr.write("TLS handshake with edge error: EOF (HTTP/2 blocked)\\n");',
      '        process.exit(1);',
      '      }',
      "      if (process.env.__FAKE_CF_PID_FILE) {",
      '        fs.writeFileSync(process.env.__FAKE_CF_PID_FILE, String(process.pid), "utf8");',
      "      }",
      '      if (process.env.__FAKE_CF_MODE !== "hang") {',
      '        process.stderr.write("2026-12-09T10:00:00Z INF Registered tunnel connection connIndex=0\\n");',
      "      }",
      "      setInterval(() => {}, 1000);",
      "    }",
      "  };",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  const isPidAlive = (pid) => {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const waitForPidDead = async (pid, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return true;
      await delay(60);
    }
    return !isPidAlive(pid);
  };

  const prevNodeOptions = process.env.NODE_OPTIONS;
  const prevTunnelId = process.env.__FAKE_CF_TUNNEL_ID;
  const prevPidFile = process.env.__FAKE_CF_PID_FILE;
  const prevMode = process.env.__FAKE_CF_MODE;

  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.cfConfigDir = cfDir;
  manager.hasCloudflareCert = () => true;
  manager.resolveCloudflaredBinary = () => process.execPath;
  manager.settings.tunnelProvider = "cloudflare_auth";
  manager.settings.cfAuthHostname = "mcp-test.example.com";
  manager.settings.cfAuthTunnelName = "mcp-local-control";

  const extraChildren = [];
  try {
    const preloadOpt = `--require "${preloadPath.replace(/\\/g, "/")}"`;
    process.env.NODE_OPTIONS = prevNodeOptions ? `${prevNodeOptions} ${preloadOpt}` : preloadOpt;
    process.env.__FAKE_CF_TUNNEL_ID = fakeTunnelId;
    process.env.__FAKE_CF_PID_FILE = pidFile;

    // (1) Non-auto connectAndVerifyTunnel("cloudflare_auth", ...) kills spawned cloudflared on verifyPublicEndpoint failure
    process.env.__FAKE_CF_MODE = "register";
    await rm(pidFile, { force: true });
    manager.verifyPublicEndpoint = async () => {
      throw new Error("502 Bad Gateway from edge POP");
    };
    await assert.rejects(
      () => manager.connectAndVerifyTunnel("cloudflare_auth", manager.generation, 14078, "test-secret"),
      /502 Bad Gateway/
    );
    const tunnelConfig = await readFile(path.join(manager.artifactDir, "cf-auth-session.yml"), "utf8");
    assert.match(tunnelConfig, /^protocol: auto\r?$/m);
    assert.match(tunnelConfig, /^\s+originRequest:\r?$/m);
    assert.match(tunnelConfig, /^\s+connectTimeout: 10s\r?$/m);
    assert.match(tunnelConfig, /^\s+tcpKeepAlive: 30s\r?$/m);
    assert.match(tunnelConfig, /^\s+keepAliveTimeout: 90s\r?$/m);
    assert.match(tunnelConfig, /^\s+keepAliveConnections: 100\r?$/m);
    assert.doesNotMatch(tunnelConfig, /readTimeout|responseHeaderTimeout|writeTimeout/i);
    const failedVerifyPid = Number.parseInt(await readFile(pidFile, "utf8"), 10);
    assert.ok(Number.isFinite(failedVerifyPid) && failedVerifyPid > 0);
    assert.equal(await waitForPidDead(failedVerifyPid), true, "Orphan cloudflared must be killed when verifyPublicEndpoint fails");
    assert.equal(manager.tunnelChild, null);
    assert.equal(manager.trackedTunnelChildren.size, 0);

    // (2) Registration timeout kills hung cloudflared child instead of leaking it in background
    process.env.__FAKE_CF_MODE = "hang";
    manager.cfAuthRegisterTimeoutMs = 600;
    await rm(pidFile, { force: true });
    await assert.rejects(
      () => manager.spawnCloudflareAuthTunnel(manager.generation, 14079),
      /注册超时/
    );
    const hungPid = Number.parseInt(await readFile(pidFile, "utf8"), 10);
    assert.ok(Number.isFinite(hungPid) && hungPid > 0);
    assert.equal(await waitForPidDead(hungPid), true, "Hung cloudflared must be killed on registration timeout");
    assert.equal(manager.tunnelChild, null);
    assert.equal(manager.trackedTunnelChildren.size, 0);

    // (3) Late exit of superseded child1 does not null out newer child2 or schedule spurious reconnect
    process.env.NODE_OPTIONS = prevNodeOptions || "";
    if (!prevNodeOptions) delete process.env.NODE_OPTIONS;

    const sleeperScript = "setInterval(() => {}, 1000);";
    const child1 = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
    const child2 = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
    extraChildren.push(child1, child2);

    let reconnectScheduled = 0;
    const origSchedule = manager.scheduleTunnelReconnect.bind(manager);
    manager.scheduleTunnelReconnect = (...args) => {
      reconnectScheduled += 1;
      return origSchedule(...args);
    };

    const gen = manager.generation;
    manager._registerTunnelChild(child1);
    child1.once("exit", () => {
      const wasCurrent = manager.tunnelChild === child1;
      manager.trackedTunnelChildren?.delete(child1);
      if (wasCurrent) manager.tunnelChild = null;
      if (manager.generation !== gen) return;
      if (wasCurrent && manager.phase === "connected") {
        manager.scheduleTunnelReconnect(gen, "cloudflare_auth", "stale exit");
      }
    });

    manager._registerTunnelChild(child2);
    manager.phase = "connected";
    assert.equal(manager.tunnelChild, child2);

    const child1Exit = once(child1, "exit");
    child1.kill();
    await child1Exit;
    await delay(100);

    assert.equal(manager.tunnelChild, child2, "Late exit of old child must not clear active tunnelChild");
    assert.equal(reconnectScheduled, 0, "Late exit of old child must not trigger auto-reconnect");
    await manager.killTunnelOnly();
    assert.equal(await waitForPidDead(child2.pid), true);

    // (4) Pre-spawn OS-level reaper terminates untracked orphan holding cf-auth-session.yml without touching unrelated process
    const targetCfg = path.join(manager.artifactDir, "cf-auth-session.yml");
    const otherCfg = path.join(manager.artifactDir, "unrelated-other.yml");
    await writeFile(targetCfg, "tunnel: test\n", "utf8");
    await writeFile(otherCfg, "tunnel: other\n", "utf8");

    const orphanProc = spawn(process.execPath, ["-e", sleeperScript, "--", "--config", targetCfg], {
      stdio: "ignore",
      windowsHide: true,
    });
    const unrelatedProc = spawn(process.execPath, ["-e", sleeperScript, "--", "--config", otherCfg], {
      stdio: "ignore",
      windowsHide: true,
    });
    extraChildren.push(orphanProc, unrelatedProc);
    await delay(250);
    assert.equal(isPidAlive(orphanProc.pid), true);
    assert.equal(isPidAlive(unrelatedProc.pid), true);

    const reapedCount = await manager.reapStaleConfigProcesses(targetCfg);
    assert.ok(reapedCount >= 1, `Expected reapStaleConfigProcesses to reap at least 1 orphan, got ${reapedCount}`);
    assert.equal(await waitForPidDead(orphanProc.pid), true, "Untracked cf-auth-session.yml orphan must be terminated");
    assert.equal(isPidAlive(unrelatedProc.pid), true, "Unrelated process with different config must remain alive");
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    if (prevTunnelId === undefined) delete process.env.__FAKE_CF_TUNNEL_ID;
    else process.env.__FAKE_CF_TUNNEL_ID = prevTunnelId;
    if (prevPidFile === undefined) delete process.env.__FAKE_CF_PID_FILE;
    else process.env.__FAKE_CF_PID_FILE = prevPidFile;
    if (prevMode === undefined) delete process.env.__FAKE_CF_MODE;
    else process.env.__FAKE_CF_MODE = prevMode;

    for (const c of extraChildren) {
      try {
        if (c?.pid && isPidAlive(c.pid)) c.kill("SIGKILL");
      } catch {}
    }
    await manager.dispose();
  }
});

test("PR #8 review: Cloudflare auto protocol falls back once to http2 on pre-registration QUIC/timeout stalls without affecting 429 or post-registration 502", async (t) => {
  const dir = await temporary(t);
  const cfDir = path.join(dir, ".cloudflared");
  await mkdir(cfDir, { recursive: true });
  const fakeTunnelId = "22222222-3333-4444-8555-666666666666";
  await writeFile(path.join(cfDir, "cert.pem"), "-----BEGIN ARGO TUNNEL TOKEN-----\ntest\n-----END ARGO TUNNEL TOKEN-----\n", "utf8");
  await writeFile(path.join(cfDir, `${fakeTunnelId}.json`), `{"TunnelID":"${fakeTunnelId}"}\n`, "utf8");

  const pidLogPath = path.join(dir, "cf-pids.jsonl");
  const preloadPath = path.join(dir, "fake-cf-quic-preload.cjs");
  await writeFile(
    preloadPath,
    [
      '"use strict";',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const Module = require("node:module");',
      'if (path.basename(process.argv[1] || "") === "tunnel") {',
      "  const args = process.argv.slice(1);",
      "  Module.runMain = () => {",
      '    if (args[1] === "list") {',
      '      process.stdout.write(JSON.stringify([{ id: process.env.__FAKE_CF_TUNNEL_ID, name: "mcp-local-control" }]) + "\\n");',
      "      process.exit(0);",
      "    }",
      '    if (args[1] === "route") process.exit(0);',
      '    const protoIdx = args.indexOf("--protocol");',
      '    const proto = protoIdx >= 0 ? args[protoIdx + 1] : "";',
      '    if (process.env.__FAKE_CF_PID_LOG) {',
      '      fs.appendFileSync(process.env.__FAKE_CF_PID_LOG, JSON.stringify({ pid: process.pid, proto, mode: process.env.__FAKE_CF_QUIC_MODE }) + "\\n", "utf8");',
      "    }",
      '    if (process.env.__FAKE_CF_QUIC_MODE === "auth_quic_hang") {',
      '      if (proto === "auto") {',
      '        process.stderr.write("2026-12-10T10:00:00Z ERR Failed to dial a quic connection error=\\"timeout: handshake did not complete in time\\"\\n");',
      "        setInterval(() => {}, 1000);",
      "        return;",
      "      }",
      '      process.stderr.write("2026-12-10T10:00:01Z INF Registered tunnel connection connIndex=0\\n");',
      "      setInterval(() => {}, 1000);",
      "      return;",
      "    }",
      '    if (process.env.__FAKE_CF_QUIC_MODE === "quick_quic_fail") {',
      '      if (proto === "auto") {',
      '        process.stderr.write("https://quic-stall.trycloudflare.com\\n");',
      '        process.stderr.write("2026-12-10T10:00:00Z ERR Failed to dial a quic connection error=\\"failed to dial to edge with quic: timeout\\"\\n");',
      "        setInterval(() => {}, 1000);",
      "        return;",
      "      }",
      '      process.stderr.write("https://http2-ok.trycloudflare.com\\n");',
      '      process.stderr.write("2026-12-10T10:00:01Z INF Registered tunnel connection connIndex=0\\n");',
      "      setInterval(() => {}, 1000);",
      "      return;",
      "    }",
      '    if (process.env.__FAKE_CF_QUIC_MODE === "quick_429") {',
      '      process.stderr.write("429 Too Many Requests\\n");',
      "      process.exit(1);",
      "    }",
      "  };",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitForPidDead = async (pid, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return true;
      await delay(50);
    }
    return !isPidAlive(pid);
  };

  const prevNodeOptions = process.env.NODE_OPTIONS;
  const prevTunnelId = process.env.__FAKE_CF_TUNNEL_ID;
  const prevPidLog = process.env.__FAKE_CF_PID_LOG;
  const prevMode = process.env.__FAKE_CF_QUIC_MODE;

  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.cfConfigDir = cfDir;
  manager.hasCloudflareCert = () => true;
  manager.resolveCloudflaredBinary = () => process.execPath;
  manager.settings.cfAuthHostname = "mcp-quic-test.example.com";
  manager.settings.cfAuthTunnelName = "mcp-local-control";
  manager.cfAuthRegisterTimeoutMs = 1000;

  try {
    const preloadOpt = `--require "${preloadPath.replace(/\\/g, "/")}"`;
    process.env.NODE_OPTIONS = prevNodeOptions ? `${prevNodeOptions} ${preloadOpt}` : preloadOpt;
    process.env.__FAKE_CF_TUNNEL_ID = fakeTunnelId;
    process.env.__FAKE_CF_PID_LOG = pidLogPath;

    // 1. cloudflare_auth stalls on auto QUIC -> falls back once to http2 and succeeds
    process.env.__FAKE_CF_QUIC_MODE = "auth_quic_hang";
    manager.verifyPublicEndpoint = async () => true;
    const authOrigin = await manager.connectAndVerifyTunnel("cloudflare_auth", manager.generation, 14178, "test-secret");
    assert.equal(authOrigin, "https://mcp-quic-test.example.com");
    const cfgYml = await readFile(path.join(manager.artifactDir, "cf-auth-session.yml"), "utf8");
    assert.match(cfgYml, /^protocol: http2\r?$/m);
    const pidEntries1 = (await readFile(pidLogPath, "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(pidEntries1.map((e) => e.proto), ["auto", "http2"]);
    assert.equal(await waitForPidDead(pidEntries1[0].pid), true, "Stalled auto cloudflared must be terminated before http2 fallback");
    await manager.killTunnelOnly();
    assert.equal(await waitForPidDead(pidEntries1[1].pid), true);

    // 2. cloudflare_quick prints URL then stalls unregistered on QUIC -> verifyPublicEndpoint fails unregistered -> retries once with http2
    manager.clearCloudflareProtocolPreference();
    await rm(pidLogPath, { force: true });
    process.env.__FAKE_CF_QUIC_MODE = "quick_quic_fail";
    manager.verifyPublicEndpoint = async (_gen, endpointUrl) => {
      if (endpointUrl.includes("quic-stall.trycloudflare.com")) {
        throw new Error("隧道地址暂未就绪: timeout");
      }
      return true;
    };
    const quickOrigin = await manager.connectAndVerifyTunnel("cloudflare_quick", manager.generation, 14179, "test-secret");
    assert.equal(quickOrigin, "https://http2-ok.trycloudflare.com");
    const pidEntries2 = (await readFile(pidLogPath, "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(pidEntries2.map((e) => e.proto), ["auto", "http2"]);
    assert.equal(await waitForPidDead(pidEntries2[0].pid), true);
    await manager.killTunnelOnly();
    assert.equal(await waitForPidDead(pidEntries2[1].pid), true);

    // 3. cloudflare_quick rate limit (429) must NOT trigger http2 fallback retry
    manager.clearCloudflareProtocolPreference();
    await rm(pidLogPath, { force: true });
    process.env.__FAKE_CF_QUIC_MODE = "quick_429";
    await assert.rejects(
      () => manager.connectAndVerifyTunnel("cloudflare_quick", manager.generation, 14180, "test-secret"),
      /429/
    );
    const pidEntries3 = (await readFile(pidLogPath, "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(pidEntries3.map((e) => e.proto), ["auto"]);
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    if (prevTunnelId === undefined) delete process.env.__FAKE_CF_TUNNEL_ID;
    else process.env.__FAKE_CF_TUNNEL_ID = prevTunnelId;
    if (prevPidLog === undefined) delete process.env.__FAKE_CF_PID_LOG;
    else process.env.__FAKE_CF_PID_LOG = prevPidLog;
    if (prevMode === undefined) delete process.env.__FAKE_CF_QUIC_MODE;
    else process.env.__FAKE_CF_QUIC_MODE = prevMode;
    await manager.dispose();
  }
});
