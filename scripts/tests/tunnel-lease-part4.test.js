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

test("Cloudflare QUIC fast pre-registration fallback probe, http2 preference memory (7d TTL), and bidirectional self-healing", async (t) => {
  const dir = await temporary(t);
  const manager1 = new RuntimeManager(root, { dataDir: dir, cfAutoProbeTimeoutMs: 180 });
  try {
    // 1. Fresh environment defaults to auto and exposes a 6-8s (7000ms) default fast probe window
    const defaultProbeMgr = new RuntimeManager(root, { dataDir: await temporary(t) });
    try {
      assert.ok(
        defaultProbeMgr.cfAutoProbeTimeoutMs >= 6000 && defaultProbeMgr.cfAutoProbeTimeoutMs <= 8000,
        `Expected default cfAutoProbeTimeoutMs in [6000, 8000], got ${defaultProbeMgr.cfAutoProbeTimeoutMs}`
      );
      assert.equal(defaultProbeMgr.getPreferredCloudflareProtocol(), "auto");
    } finally {
      await defaultProbeMgr.dispose();
    }

    // 2. auto fails pre-registration with QUIC stall (using tightened registerTimeoutMs <= 180ms) -> falls back to http2 -> remembers http2 (7d TTL)
    const attempts1 = [];
    manager1.spawnTunnelByProvider = async (_provider, _gen, _port, opts = {}) => {
      attempts1.push({ protocol: opts.protocol, registerTimeoutMs: opts.registerTimeoutMs });
      if (opts.protocol === "auto") {
        const err = new Error("Cloudflare 授权隧道注册超时");
        err.cfTimeout = true;
        err.cfQuicFailure = true;
        err.cfTunnelRegistered = false;
        throw err;
      }
      return "https://fast-http2.example.com";
    };
    manager1.verifyPublicEndpoint = async () => true;

    const origin1 = await manager1.connectAndVerifyTunnel("cloudflare_auth", manager1.generation, 14201, "secret-1");
    assert.equal(origin1, "https://fast-http2.example.com");
    assert.equal(attempts1.length, 2);
    assert.equal(attempts1[0].protocol, "auto");
    assert.equal(attempts1[0].registerTimeoutMs, 180);
    assert.equal(attempts1[1].protocol, "http2");
    assert.equal(attempts1[1].registerTimeoutMs, undefined);

    const savedState = JSON.parse(await readFile(manager1.tunnelStatePath, "utf8"));
    assert.equal(savedState.preferredCloudflareProtocol, "http2");
    assert.equal(savedState.expiresAt - savedState.updatedAt, 7 * 24 * 60 * 60 * 1000);
    assert.equal(manager1.getPreferredCloudflareProtocol(savedState.updatedAt + 1000), "http2");
    assert.equal(manager1.getPreferredCloudflareProtocol(savedState.expiresAt + 1), "auto");
    // Expired read should self-clean stale state file
    assert.equal(existsSync(manager1.tunnelStatePath), false);

    // Re-seed preference to test fresh process restart reuse
    assert.equal(manager1.rememberCloudflareProtocolPreference("http2", { reason: "test_restart" }), true);
  } finally {
    await manager1.dispose();
  }

  // 3. Restarted RuntimeManager remembers http2 and connects directly via http2 without auto probe delay
  const manager2 = new RuntimeManager(root, { dataDir: dir, cfAutoProbeTimeoutMs: 180 });
  try {
    assert.equal(manager2.getPreferredCloudflareProtocol(), "http2");
    const attempts2 = [];
    manager2.spawnTunnelByProvider = async (_provider, _gen, _port, opts = {}) => {
      attempts2.push({ protocol: opts.protocol, registerTimeoutMs: opts.registerTimeoutMs });
      return "https://remembered-http2.example.com";
    };
    manager2.verifyPublicEndpoint = async () => true;

    const origin2 = await manager2.connectAndVerifyTunnel("cloudflare_quick", manager2.generation, 14202, "secret-2");
    assert.equal(origin2, "https://remembered-http2.example.com");
    assert.deepEqual(attempts2.map((a) => a.protocol), ["http2"]);

    // 4. Bidirectional self-healing: when remembered http2 itself fails, clear preference and fall back to auto
    const attempts3 = [];
    manager2.spawnTunnelByProvider = async (_provider, _gen, _port, opts = {}) => {
      attempts3.push({ protocol: opts.protocol, registerTimeoutMs: opts.registerTimeoutMs });
      if (opts.protocol === "http2") {
        throw new Error("TLS handshake with edge error: EOF");
      }
      return "https://healed-auto.example.com";
    };
    const origin3 = await manager2.connectAndVerifyTunnel("cloudflare_auth", manager2.generation, 14203, "secret-3");
    assert.equal(origin3, "https://healed-auto.example.com");
    assert.deepEqual(attempts3.map((a) => a.protocol), ["http2", "auto"]);
    assert.equal(attempts3[1].registerTimeoutMs, undefined, "Fallback from failed http2 to auto uses full register timeout");
    assert.equal(existsSync(manager2.tunnelStatePath), false, "Failed http2 preference must be cleared");
    assert.equal(manager2.getPreferredCloudflareProtocol(), "auto");

    // 5. verifyPublicEndpoint aborts unregistered QUIC stall quickly, while preserving full deadline once registered
    delete manager2.verifyPublicEndpoint;
    let fakeProbeCalls = 0;
    const mockTransportMod = {
      StreamableHTTPClientTransport: class {
        constructor() {}
      },
    };
    const mockFailClientMod = {
      Client: class {
        async connect() {
          fakeProbeCalls += 1;
          throw new Error("530 Origin DNS Error");
        }
        async close() {}
      },
    };
    const unregisteredChild = {
      exitCode: null,
      signalCode: null,
      _tunnelRegistered: false,
      _cfQuicFailure: true,
    };
    const fastStart = Date.now();
    await assert.rejects(
      () =>
        manager2.verifyPublicEndpoint(manager2.generation, "https://unregistered-stall.trycloudflare.com/mcp", "s", {
          tunActive: false,
          localPort: 0,
          tunnelChild: unregisteredChild,
          tunnelStartedAt: fastStart - 250,
          unregisteredProbeTimeoutMs: 200,
          probeIntervalMs: 10,
          maxDurationMs: 15000,
          clientMod: mockFailClientMod,
          transportMod: mockTransportMod,
        }),
      (err) => err?.cfTimeout === true && err?.cfQuicFailure === true && err?.cfTunnelRegistered === false
    );
    assert.ok(Date.now() - fastStart < 3000, "Unregistered QUIC failure should abort verifyPublicEndpoint immediately");
    assert.equal(fakeProbeCalls, 1);

    // Once _tunnelRegistered is true, verifyPublicEndpoint does not abort early via unregisteredProbeTimeoutMs
    let registeredProbeCalls = 0;
    const registeredChild = {
      exitCode: null,
      signalCode: null,
      _tunnelRegistered: true,
      _cfQuicFailure: false,
    };
    const ok = await manager2.verifyPublicEndpoint(
      manager2.generation,
      "https://registered-slow-dns.trycloudflare.com/mcp",
      "s",
      {
        tunActive: false,
        localPort: 0,
        tunnelChild: registeredChild,
        tunnelStartedAt: Date.now() - 1000,
        unregisteredProbeTimeoutMs: 100,
        probeIntervalMs: 10,
        maxDurationMs: 3000,
        clientMod: {
          Client: class {
            async connect() {
              registeredProbeCalls += 1;
              if (registeredProbeCalls < 2) throw new Error("530 temporary DNS");
            }
            async listTools() {
              return { tools: [{ name: "computer_status" }] };
            }
            async close() {}
          },
        },
        transportMod: mockTransportMod,
      }
    );
    assert.equal(ok, true);
    assert.equal(registeredProbeCalls, 2);

    // 6. Verify desktop/main.cjs activates Windows foreground via restore cycle without setAlwaysOnTop(true)
    const mainCjsSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
    const showMainIdx = mainCjsSrc.indexOf("  showMainWindow() {");
    assert.ok(showMainIdx > 0, "showMainWindow() definition must exist in desktop/main.cjs");
    const showMainSnippet = mainCjsSrc.slice(showMainIdx, showMainIdx + 700);
    assert.match(showMainSnippet, /_activateWinWindow\(win\)/);
    assert.doesNotMatch(showMainSnippet, /setAlwaysOnTop\(true\)/);

    const activateIdx = mainCjsSrc.indexOf("function activateWindowsForegroundWindow(");
    assert.ok(activateIdx > 0, "activateWindowsForegroundWindow() definition must exist in desktop/main.cjs");
    const activateSnippet = mainCjsSrc.slice(activateIdx, activateIdx + 1600);
    assert.match(activateSnippet, /win\.minimize\(\)/);
    assert.match(activateSnippet, /win\.restore\(\)/);
    assert.match(activateSnippet, /win\.moveTop\?\.\(\)/);
    assert.match(activateSnippet, /win\.focus\(\)/);
    assert.doesNotMatch(activateSnippet, /setAlwaysOnTop\(true\)/);

    const mainMod = await import("../../desktop/main.cjs");
    const activateWindowsForegroundWindow =
      mainMod.activateWindowsForegroundWindow || mainMod.default?.activateWindowsForegroundWindow;
    assert.equal(typeof activateWindowsForegroundWindow, "function");
    const makeMockWin = (initial = {}) => {
      const calls = [];
      const state = {
        destroyed: false,
        alwaysOnTop: false,
        fullScreen: false,
        visible: false,
        minimized: false,
        maximized: false,
        focused: false,
        focusBlockedUntilRestore: false,
        ...initial,
      };
      let restoredOnce = false;
      return {
        calls,
        state,
        isDestroyed: () => state.destroyed,
        isAlwaysOnTop: () => state.alwaysOnTop,
        setAlwaysOnTop: (flag) => {
          calls.push(`top:${flag}`);
          state.alwaysOnTop = Boolean(flag);
        },
        isFullScreen: () => state.fullScreen,
        isVisible: () => state.visible,
        isMinimized: () => state.minimized,
        isMaximized: () => state.maximized,
        isFocused: () => state.focused,
        minimize: () => {
          calls.push("minimize");
          state.minimized = true;
          state.maximized = false;
          state.focused = false;
        },
        restore: () => {
          calls.push("restore");
          state.minimized = false;
          state.visible = true;
          restoredOnce = true;
        },
        maximize: () => {
          calls.push("maximize");
          state.maximized = true;
          state.minimized = false;
          state.visible = true;
        },
        show: () => {
          calls.push("show");
          state.visible = true;
        },
        moveTop: () => {
          calls.push("moveTop");
        },
        focus: () => {
          calls.push("focus");
          if (!state.focusBlockedUntilRestore || restoredOnce) {
            state.focused = true;
          }
        },
      };
    };

    // 6a. Cold/restart hidden normal window -> minimize -> restore -> show -> moveTop -> focus, alwaysOnTop cleared
    const coldNormal = makeMockWin({ visible: false, alwaysOnTop: true });
    const coldNormalRes = activateWindowsForegroundWindow(coldNormal, { maximize: false });
    assert.deepEqual(coldNormalRes, { activated: true, usedRestoreCycle: true });
    assert.deepEqual(coldNormal.calls, ["top:false", "minimize", "restore", "show", "moveTop", "focus"]);
    assert.equal(coldNormal.state.alwaysOnTop, false);
    assert.equal(coldNormal.state.focused, true);

    // 6b. Cold/restart hidden maximized window -> preserves maximized state
    const coldMax = makeMockWin({ visible: false });
    const coldMaxRes = activateWindowsForegroundWindow(coldMax, { maximize: true });
    assert.deepEqual(coldMaxRes, { activated: true, usedRestoreCycle: true });
    assert.deepEqual(coldMax.calls, ["minimize", "restore", "maximize", "moveTop", "focus"]);
    assert.equal(coldMax.state.maximized, true);
    assert.equal(coldMax.state.focused, true);

    // 6c. Already visible & focused -> no minimize/restore flicker
    const visFocused = makeMockWin({ visible: true, focused: true });
    const visFocusedRes = activateWindowsForegroundWindow(visFocused);
    assert.deepEqual(visFocusedRes, { activated: true, usedRestoreCycle: false });
    assert.deepEqual(visFocused.calls, ["moveTop", "focus"]);

    // 6d. Visible behind another window, Explorer granted foreground -> direct show + moveTop + focus without minimize
    const visDirect = makeMockWin({ visible: true, focused: false, focusBlockedUntilRestore: false });
    const visDirectRes = activateWindowsForegroundWindow(visDirect);
    assert.deepEqual(visDirectRes, { activated: true, usedRestoreCycle: false });
    assert.deepEqual(visDirect.calls, ["show", "moveTop", "focus"]);

    // 6e. Visible behind another window, blocked by Windows Foreground Lock -> falls back to restore cycle & keeps maximized
    const visBlocked = makeMockWin({ visible: true, maximized: true, focused: false, focusBlockedUntilRestore: true });
    const visBlockedRes = activateWindowsForegroundWindow(visBlocked);
    assert.deepEqual(visBlockedRes, { activated: true, usedRestoreCycle: true });
    assert.deepEqual(visBlocked.calls, ["show", "moveTop", "focus", "minimize", "restore", "maximize", "moveTop", "focus"]);
    assert.equal(visBlocked.state.maximized, true);
    assert.equal(visBlocked.state.focused, true);
  } finally {
    await manager2.dispose();
  }
});

test("sticky high local port persists in 20000-45000, reuses silently, and emits conflict event on EADDRINUSE", async (t) => {
  const dir = await temporary(t);
  const {
    STICKY_PORT_MIN,
    STICKY_PORT_MAX,
    isExcludedStickyPort,
    normalizePreferredLocalPort,
  } = await import("../../desktop/runtime-manager.cjs");
  const { getUiCopy } = await import("../../src/ui/copy.js");

  // 1. Validate range & exclusion helpers
  assert.equal(STICKY_PORT_MIN, 20000);
  assert.equal(STICKY_PORT_MAX, 45000);
  assert.equal(isExcludedStickyPort(22083), true);
  assert.equal(isExcludedStickyPort(20241), true);
  assert.equal(isExcludedStickyPort(20249), true);
  assert.equal(isExcludedStickyPort(25000), false);
  assert.equal(normalizePreferredLocalPort(null), null);
  assert.equal(normalizePreferredLocalPort(0), null);
  assert.equal(normalizePreferredLocalPort(8787), null);
  assert.equal(normalizePreferredLocalPort(22083), null);
  assert.equal(normalizePreferredLocalPort(20245), null);
  assert.equal(normalizePreferredLocalPort(50000), null);
  assert.equal(normalizePreferredLocalPort(28123), 28123);

  // 2. Tri-lingual notification copy exists with placeholders
  for (const loc of ["zh", "en", "ja"]) {
    const notice = getUiCopy(loc).desktop.localPortChangedNotice;
    assert.ok(notice?.title);
    assert.ok(notice?.body?.includes("{previousPort}"));
    assert.ok(notice?.body?.includes("{nextPort}"));
  }

  // 3. First launch silently initializes preferredLocalPort in 20000-45000 without event
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({ connectionMode: "local", preferredLocalPort: 8787 });
  const events = [];
  manager.on("local-port-changed", (ev) => events.push(ev));

  try {
    const s1 = await manager.startSession();
    assert.equal(s1.phase, "connected", s1.errorMessage);
    const firstPort = s1.sessionPort;
    assert.ok(firstPort >= 20000 && firstPort <= 45000);
    assert.equal(isExcludedStickyPort(firstPort), false);
    assert.equal(manager.loadSettings().preferredLocalPort, firstPort);
    assert.equal(events.length, 0);
    await manager.stopSession();

    // 4. Subsequent launch reuses exact same preferredLocalPort silently
    const s2 = await manager.startSession();
    assert.equal(s2.phase, "connected", s2.errorMessage);
    assert.equal(s2.sessionPort, firstPort);
    assert.equal(events.length, 0);
    await manager.stopSession();

    // 5. Conflict on persisted preferredLocalPort rotates port and emits local-port-changed
    const blocker = createHttpServer((_req, res) => res.end("busy"));
    await new Promise((resolve) => blocker.listen(firstPort, "127.0.0.1", resolve));
    try {
      const s3 = await manager.startSession();
      assert.equal(s3.phase, "connected", s3.errorMessage);
      assert.notEqual(s3.sessionPort, firstPort);
      assert.ok(s3.sessionPort >= 20000 && s3.sessionPort <= 45000);
      assert.equal(isExcludedStickyPort(s3.sessionPort), false);
      assert.equal(manager.loadSettings().preferredLocalPort, s3.sessionPort);
      assert.equal(events.length, 1);
      assert.equal(events[0].previousPort, firstPort);
      assert.equal(events[0].nextPort, s3.sessionPort);
      assert.equal(events[0].reason, "EADDRINUSE");
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  } finally {
    await manager.dispose();
  }
});

test("TUN detection, auto-route port-22 avoidance, proxy env stripping, and verifyPublicEndpoint TUN loopback bypass", async (t) => {
  const dir = await temporary(t);
  const {
    hasActiveTunInterface,
    buildCleanTunnelEnv,
    isTunnelTransportError,
  } = await import("../../desktop/runtime-manager.cjs");

  // 1. Cross-platform TUN adapter detection
  assert.equal(
    hasActiveTunInterface({
      Ethernet: [{ address: "192.168.1.10", family: "IPv4", internal: false }],
      utun0: [{ address: "fe80::1", family: "IPv6", internal: false }],
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    }),
    false
  );
  assert.equal(
    hasActiveTunInterface({
      Mihomo: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
    }),
    true
  );
  assert.equal(
    hasActiveTunInterface({
      WinTun: [{ address: "10.0.0.2", family: "IPv4", internal: false }],
    }),
    true
  );
  assert.equal(
    hasActiveTunInterface({
      utun4: [{ address: "198.19.0.1", family: "IPv4", internal: false }],
    }),
    true
  );

  // 2. Proxy env stripping keeps NO_PROXY loopback safe
  const cleanEnv = buildCleanTunnelEnv({
    HTTP_PROXY: "http://127.0.0.1:7890",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    ALL_PROXY: "socks5://127.0.0.1:7891",
    http_proxy: "http://127.0.0.1:7890",
    https_proxy: "http://127.0.0.1:7890",
    all_proxy: "socks5://127.0.0.1:7891",
    NO_PROXY: "example.com",
    PATH: "/usr/bin",
  });
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    assert.equal(cleanEnv[k], undefined);
  }
  assert.ok(cleanEnv.NO_PROXY.includes("example.com"));
  assert.ok(cleanEnv.NO_PROXY.includes("127.0.0.1"));
  assert.ok(cleanEnv.NO_PROXY.includes("localhost"));
  assert.ok(cleanEnv.NO_PROXY.includes("::1"));

  // 3. Transport error vs HTTP status error classification
  const resetErr = new TypeError("fetch failed");
  resetErr.cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  assert.equal(isTunnelTransportError(resetErr), true);
  assert.equal(isTunnelTransportError(Object.assign(new Error("Timeout"), { name: "TimeoutError" })), true);
  assert.equal(isTunnelTransportError(Object.assign(new Error("Error POSTing to endpoint (HTTP 502): Bad Gateway"), { code: 502 })), false);
  assert.equal(isTunnelTransportError(Object.assign(new Error("HTTP 530"), { status: 530 })), false);

  // 4. RuntimeManager auto order skips tunnl_gg under TUN and puts tunnl_gg last without TUN
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({ connectionMode: "tunnel" });
  assert.deepEqual(manager.getAutoProviderOrder(true), ["localhost_run", "cloudflare_quick"]);
  assert.deepEqual(manager.getAutoProviderOrder(false), ["localhost_run", "cloudflare_quick", "tunnl_gg"]);

  // 5. verifyPublicEndpoint under TUN bypasses after 3 transport resets when local /health is 200 and tunnel registered
  const healthServer = createHttpServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => healthServer.listen(0, "127.0.0.1", resolve));
  const healthPort = healthServer.address().port;

  try {
    manager.sessionPort = healthPort;
    const fakeTunnelChild = { exitCode: null, signalCode: null, _tunnelRegistered: true };
    let attempts = 0;
    const mockTransportMod = {
      StreamableHTTPClientTransport: class {
        constructor() {}
      },
    };
    const mockResetClientMod = {
      Client: class {
        async connect() {
          attempts += 1;
          const e = new TypeError("fetch failed");
          e.cause = Object.assign(new Error("socket disconnected"), { code: "UND_ERR_SOCKET" });
          throw e;
        }
        async close() {}
      },
    };

    const ok = await manager.verifyPublicEndpoint(
      manager.generation,
      "https://tun-bypass.trycloudflare.com/mcp",
      "secret-123",
      {
        tunActive: true,
        localPort: healthPort,
        tunnelChild: fakeTunnelChild,
        probeIntervalMs: 10,
        maxDurationMs: 5000,
        clientMod: mockResetClientMod,
        transportMod: mockTransportMod,
      }
    );
    assert.equal(ok, true);
    assert.equal(attempts, 3);
    const appLog = await readFile(manager.mainLogPath, "utf8");
    assert.match(appLog, /TUN/);

    // Real HTTP 502 must NOT bypass even with TUN active
    const mockHttp502ClientMod = {
      Client: class {
        async connect() {
          throw Object.assign(new Error("Error POSTing to endpoint (HTTP 502): Bad Gateway"), { code: 502 });
        }
        async close() {}
      },
    };
    await assert.rejects(
      manager.verifyPublicEndpoint(
        manager.generation,
        "https://tun-http502.trycloudflare.com/mcp",
        "secret-123",
        {
          tunActive: true,
          localPort: healthPort,
          tunnelChild: fakeTunnelChild,
          probeIntervalMs: 10,
          maxDurationMs: 120,
          clientMod: mockHttp502ClientMod,
          transportMod: mockTransportMod,
        }
      ),
      /HTTP 502/
    );

    // Non-TUN environment must NOT bypass on transport errors
    await assert.rejects(
      manager.verifyPublicEndpoint(
        manager.generation,
        "https://non-tun.trycloudflare.com/mcp",
        "secret-123",
        {
          tunActive: false,
          localPort: healthPort,
          tunnelChild: fakeTunnelChild,
          probeIntervalMs: 10,
          maxDurationMs: 120,
          clientMod: mockResetClientMod,
          transportMod: mockTransportMod,
        }
      ),
      /fetch failed/
    );

    // Unhealthy local /health must NOT bypass even with TUN active and tunnel registered
    await new Promise((resolve) => healthServer.close(resolve));
    await assert.rejects(
      manager.verifyPublicEndpoint(
        manager.generation,
        "https://unhealthy-local.trycloudflare.com/mcp",
        "secret-123",
        {
          tunActive: true,
          localPort: healthPort,
          tunnelChild: fakeTunnelChild,
          probeIntervalMs: 10,
          maxDurationMs: 120,
          clientMod: mockResetClientMod,
          transportMod: mockTransportMod,
        }
      ),
      /fetch failed/
    );
  } finally {
    if (healthServer.listening) {
      await new Promise((resolve) => healthServer.close(resolve));
    }
    await manager.dispose();
  }
});

test("Tunnel Watchdog: tiered policy, metrics parser, 3-strike recovery vs self-heal, free tunnel 429/jitter protection, power_resume, and generation race safety", async (t) => {
  const waitUntil = async (fn, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fn()) return true;
      await delay(15);
    }
    return Boolean(await fn());
  };

  const startTestHttpServer = async (handler) => {
    const srv = createHttpServer(handler);
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    const origin = `http://127.0.0.1:${addr.port}`;
    t.after(async () => {
      try { srv.closeAllConnections?.(); } catch {}
      await new Promise((r) => srv.close(r));
    });
    return { srv, origin, port: addr.port };
  };

  const isPidAlive = (pid) => {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  // 1. Metrics origin parser + tiered policy assertions
  assert.equal(parseCloudflaredMetricsOrigin("2026-12-10T10:00:00Z INF Starting metrics server on 127.0.0.1:20241/metrics"), "http://127.0.0.1:20241");
  assert.equal(parseCloudflaredMetricsOrigin("INF Starting metrics server on localhost:20242/metrics"), "http://127.0.0.1:20242");
  assert.equal(parseCloudflaredMetricsOrigin("INF Starting metrics server on [::1]:20243/metrics"), "http://[::1]:20243");
  assert.equal(parseCloudflaredMetricsOrigin("INF Starting metrics server on 0.0.0.0:20244/metrics"), "http://127.0.0.1:20244");

  const policyDir = await temporary(t);
  const policyMgr = new RuntimeManager(root, { dataDir: policyDir });
  t.after(() => policyMgr.dispose());
  const authPol = policyMgr.getTunnelWatchdogPolicy("cloudflare_auth");
  const frpPol = policyMgr.getTunnelWatchdogPolicy("frp_custom");
  const quickPol = policyMgr.getTunnelWatchdogPolicy("cloudflare_quick");
  const tunnlPol = policyMgr.getTunnelWatchdogPolicy("tunnl_gg");
  const lhrPol = policyMgr.getTunnelWatchdogPolicy("localhost_run");
  assert.equal(authPol.tier, "fixed");
  assert.equal(authPol.intervalMs, 45000);
  assert.deepEqual(authPol.fastRetryDelaysMs, [2000, 4000]);
  assert.equal(frpPol.tier, "fixed");
  assert.equal(frpPol.intervalMs, 45000);
  assert.deepEqual(frpPol.fastRetryDelaysMs, [2000, 4000]);
  assert.equal(quickPol.tier, "free_ephemeral");
  assert.equal(quickPol.intervalMs, 60000);
  assert.deepEqual(quickPol.fastRetryDelaysMs, [3000, 6000]);
  assert.equal(tunnlPol.tier, "free_ssh");
  assert.equal(tunnlPol.intervalMs, 150000);
  assert.deepEqual(tunnlPol.fastRetryDelaysMs, [3000, 6000]);
  assert.equal(tunnlPol.allowUnlockScreenTrigger, false);
  assert.equal(lhrPol.tier, "free_ssh");
  assert.equal(lhrPol.intervalMs, 150000);
  assert.deepEqual(policyMgr.reconnectDelaysMs, [2000, 4000, 8000, 16000, 30000, 60000]);
  assert.equal(policyMgr.reconnectJitterRatio, 0.2);

  // Local mode must never arm Watchdog
  policyMgr.settings.connectionMode = "local";
  policyMgr.phase = "connected";
  policyMgr.publicOrigin = "http://127.0.0.1:1";
  policyMgr.startTunnelWatchdog(policyMgr.generation);
  assert.equal(policyMgr.tunnelWatchdogTimer, null);
  const localSkip = await policyMgr.triggerTunnelHealthCheck("power_resume");
  assert.equal(localSkip.checked, false);
  assert.equal(localSkip.reason, "not_connected");

  // 2. Normal health check + 2-fail-then-3rd-recover (3-strike avoids false kill)
  let publicStatusList = [200, 530, 530, 200];
  let metricsReadyCount = 4;
  let publicHits = 0;
  let metricsHits = 0;
  const pubSrvA = await startTestHttpServer((req, res) => {
    if (req.url === "/health") {
      publicHits += 1;
      const code = publicStatusList.length > 0 ? publicStatusList.shift() : 200;
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: code === 200 }));
      return;
    }
    res.writeHead(404).end();
  });
  const metricsSrvA = await startTestHttpServer((req, res) => {
    if (req.url === "/ready") {
      metricsHits += 1;
      res.writeHead(metricsReadyCount > 0 ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: metricsReadyCount > 0 ? 200 : 503, readyConnections: metricsReadyCount }));
      return;
    }
    res.writeHead(404).end();
  });

  const dirA = await temporary(t);
  const mgrA = new RuntimeManager(root, {
    dataDir: dirA,
    tunnelWatchdogIntervalMs: 6000,
    tunnelWatchdogFastRetryDelaysMs: [40, 50],
    tunnelWatchdogProbeTimeoutMs: 500,
    tunnelWatchdogMetricsTimeoutMs: 500,
    hasActiveTunInterface: () => false,
  });
  t.after(() => mgrA.dispose());
  let reconnectCallsA = 0;
  mgrA.scheduleTunnelReconnect = () => {
    reconnectCallsA += 1;
  };
  const sleeperScript = "setInterval(() => {}, 1000);";
  const childA = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
  t.after(() => { try { if (isPidAlive(childA.pid)) childA.kill("SIGKILL"); } catch {} });
  childA._cfMetricsOrigin = metricsSrvA.origin;
  mgrA._registerTunnelChild(childA);
  mgrA.settings.connectionMode = "tunnel";
  mgrA.settings.tunnelProvider = "cloudflare_auth";
  mgrA.activeProvider = "cloudflare_auth";
  mgrA.phase = "connected";
  mgrA.publicOrigin = pubSrvA.origin;
  mgrA.sessionPort = pubSrvA.port;
  mgrA.sessionSecret = "test-secret";

  const emittedSnapshotsA = [];
  mgrA.on("state", (snap) => emittedSnapshotsA.push(snap));

  const healthyRes = await mgrA.triggerTunnelHealthCheck("periodic");
  assert.equal(healthyRes.ok, true);
  assert.equal(mgrA.tunnelWatchdogConsecutiveFailures, 0);
  assert.equal(mgrA.computeTrayLevel(), "healthy");
  assert.ok(metricsHits >= 1 && publicHits >= 1);

  // Trigger 1st fail (530) -> keeps LINK ACTIVE (healthy tray, 0 state flicker) -> schedules fast recheck 2 (530 -> SYNCING/partial) -> schedules fast recheck 3 (200 -> recovers back to LINK ACTIVE/healthy)
  const firstFailRes = await mgrA.triggerTunnelHealthCheck("periodic");
  assert.equal(firstFailRes.ok, false);
  assert.equal(firstFailRes.strike, 1);
  assert.equal(firstFailRes.action, "recheck_scheduled");
  assert.equal(firstFailRes.nextDelayMs, 40);
  assert.equal(mgrA.computeTrayLevel(), "healthy", "1st transient failure must keep LINK ACTIVE without flicker");
  assert.equal(emittedSnapshotsA.length, 0, "1st failure must not emit SYNCING state flicker");

  const recoveredOk = await waitUntil(
    () => publicHits >= 4 && mgrA.tunnelWatchdogConsecutiveFailures === 0 && mgrA.tunnelWatchdogLastResult === "healthy",
    3000
  );
  assert.equal(recoveredOk, true, "3rd check recovery must reset failure count to 0");
  assert.equal(reconnectCallsA, 0, "Recovery on 3rd check must not trigger reconnect");
  assert.equal(isPidAlive(childA.pid), true, "Healthy recovery must not kill tunnel child");
  assert.equal(mgrA.computeTrayLevel(), "healthy");
  assert.ok(
    emittedSnapshotsA.some((s) => s.phase === "connected" && s.tunnelWatchdog?.consecutiveFailures === 2 && s.trayLevel === "partial"),
    "2nd failure must surface SYNCING/partial tray state before 3rd check"
  );
  const lastSnapA = emittedSnapshotsA[emittedSnapshotsA.length - 1];
  assert.equal(lastSnapA.tunnelWatchdog?.consecutiveFailures, 0);
  assert.equal(lastSnapA.trayLevel, "healthy");
  const mainLogA = await readFile(mgrA.mainLogPath, "utf8");
  assert.match(mainLogA, /Tunnel check #1\/3 failed/);
  assert.match(mainLogA, /Tunnel check #2\/3 failed/);
  assert.match(mainLogA, /Tunnel recovered on check #3/);

  // 3. Zombie HTTP/2 returning 530 despite live process & readyConnections=4 -> 3 consecutive strikes -> kill & reconnect!
  let zombieStatus = 530;
  const pubSrvB = await startTestHttpServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(zombieStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: zombieStatus === 200 }));
      return;
    }
    res.writeHead(404).end();
  });
  const dirB = await temporary(t);
  const mgrB = new RuntimeManager(root, {
    dataDir: dirB,
    tunnelWatchdogIntervalMs: 5000,
    tunnelWatchdogFastRetryDelaysMs: [35, 45],
    tunnelWatchdogProbeTimeoutMs: 400,
    tunnelWatchdogMetricsTimeoutMs: 400,
    reconnectDelaysMs: [30, 60],
    hasActiveTunInterface: () => false,
  });
  t.after(() => mgrB.dispose());

  const staleChildB = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
  t.after(() => { try { if (isPidAlive(staleChildB.pid)) staleChildB.kill("SIGKILL"); } catch {} });
  staleChildB._cfMetricsOrigin = metricsSrvA.origin;
  mgrB._registerTunnelChild(staleChildB);
  mgrB.settings.connectionMode = "tunnel";
  mgrB.settings.tunnelProvider = "cloudflare_auth";
  mgrB.activeProvider = "cloudflare_auth";
  mgrB.phase = "connected";
  mgrB.publicOrigin = pubSrvB.origin;
  mgrB.sessionPort = pubSrvB.port;
  mgrB.sessionSecret = "secret-b";

  let rebuildCountB = 0;
  mgrB.connectAndVerifyTunnel = async (_provider, gen) => {
    rebuildCountB += 1;
    zombieStatus = 200;
    const freshChild = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
    t.after(() => { try { if (isPidAlive(freshChild.pid)) freshChild.kill("SIGKILL"); } catch {} });
    freshChild._cfMetricsOrigin = metricsSrvA.origin;
    if (mgrB.generation === gen) {
      mgrB._registerTunnelChild(freshChild);
    }
    return pubSrvB.origin;
  };
  mgrB.notifyBackendReload = async () => true;

  await mgrB.triggerTunnelHealthCheck("power_resume");
  assert.equal(await waitUntil(() => !isPidAlive(staleChildB.pid), 4000), true, "Stale zombie child must be killed after 3 strikes");
  assert.equal(
    await waitUntil(() => rebuildCountB >= 1 && mgrB.phase === "connected" && Boolean(mgrB.tunnelWatchdogTimer), 4000),
    true,
    "Self-heal reconnect must restore connected phase and re-arm watchdog"
  );
  const mainLogB = await readFile(mgrB.mainLogPath, "utf8");
  assert.match(mainLogB, /trigger=power_resume/);
  assert.match(mainLogB, /Tunnel confirmed dead after 3\/3 consecutive checks/);

  // 4. Free temporary tunnel protection (cloudflare_quick & tunnl_gg): 429 & transient timeout/jitter never mis-kill;
  //    only readyConnections===0 or 3 consecutive 530 triggers conservative rebuild.
  let quickMetricsReady = 2;
  let quickPublicMode = "429"; // "429" | "timeout" | "502" | "530" | "200"
  const quickMetricsSrv = await startTestHttpServer((req, res) => {
    if (req.url === "/ready") {
      res.writeHead(quickMetricsReady > 0 ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: quickMetricsReady > 0 ? 200 : 503, readyConnections: quickMetricsReady }));
      return;
    }
    res.writeHead(404).end();
  });
  const quickPubSrv = await startTestHttpServer((req, res) => {
    if (req.url !== "/health") {
      res.writeHead(404).end();
      return;
    }
    if (quickPublicMode === "timeout") {
      return; // intentionally hang past probeTimeoutMs
    }
    const statusMap = { "429": 429, "502": 502, "530": 530, "200": 200 };
    const code = statusMap[quickPublicMode] || 200;
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: code === 200 }));
  });

  const dirQ = await temporary(t);
  const mgrQ = new RuntimeManager(root, {
    dataDir: dirQ,
    tunnelWatchdogQuickIntervalMs: 8000,
    tunnelWatchdogQuickFastRetryDelaysMs: [50, 60],
    tunnelWatchdogProbeTimeoutMs: 120,
    tunnelWatchdogMetricsTimeoutMs: 250,
    hasActiveTunInterface: () => false,
  });
  t.after(() => mgrQ.dispose());
  let quickReconnects = 0;
  mgrQ.scheduleTunnelReconnect = () => {
    quickReconnects += 1;
  };
  const quickChild = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
  t.after(() => { try { if (isPidAlive(quickChild.pid)) quickChild.kill("SIGKILL"); } catch {} });
  quickChild._cfMetricsOrigin = quickMetricsSrv.origin;
  mgrQ._registerTunnelChild(quickChild);
  mgrQ.settings.connectionMode = "tunnel";
  mgrQ.settings.tunnelProvider = "cloudflare_quick";
  mgrQ.activeProvider = "cloudflare_quick";
  mgrQ.phase = "connected";
  mgrQ.publicOrigin = quickPubSrv.origin;

  // 429 ignored
  const q429 = await mgrQ.triggerTunnelHealthCheck("periodic");
  assert.equal(q429.ok, true);
  assert.equal(q429.rateLimited, true);
  assert.equal(mgrQ.tunnelWatchdogConsecutiveFailures, 0);

  // Timeout ignored while readyConnections > 0
  quickPublicMode = "timeout";
  const qTimeout = await mgrQ.triggerTunnelHealthCheck("periodic");
  assert.equal(qTimeout.ok, true);
  assert.equal(qTimeout.jitterIgnored, true);
  assert.equal(mgrQ.tunnelWatchdogConsecutiveFailures, 0);

  // Transient 502 ignored while readyConnections > 0
  quickPublicMode = "502";
  const q502 = await mgrQ.triggerTunnelHealthCheck("periodic");
  assert.equal(q502.ok, true);
  assert.equal(q502.jitterIgnored, true);
  assert.equal(quickReconnects, 0);
  assert.equal(isPidAlive(quickChild.pid), true);

  // Metrics readyConnections === 0 across 3 conservative checks -> triggers kill & reconnect!
  quickMetricsReady = 0;
  const qZero1 = await mgrQ.triggerTunnelHealthCheck("periodic");
  assert.equal(qZero1.ok, false);
  assert.equal(qZero1.nextDelayMs, 50);
  assert.equal(await waitUntil(() => quickReconnects === 1 && !isPidAlive(quickChild.pid), 4000), true);

  // Free SSH tunnel (tunnl_gg / localhost_run): 429 exempt, unlock_screen skipped, power_resume 3-strike heals
  let sshStatus = 429;
  const sshSrv = await startTestHttpServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(sshStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: sshStatus === 200 }));
      return;
    }
    res.writeHead(404).end();
  });
  const dirS = await temporary(t);
  const mgrS = new RuntimeManager(root, {
    dataDir: dirS,
    tunnelWatchdogSshIntervalMs: 12000,
    tunnelWatchdogQuickFastRetryDelaysMs: [40, 50],
    tunnelWatchdogProbeTimeoutMs: 300,
    hasActiveTunInterface: () => false,
  });
  t.after(() => mgrS.dispose());
  let sshReconnects = 0;
  mgrS.scheduleTunnelReconnect = () => {
    sshReconnects += 1;
  };
  const sshChild = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
  t.after(() => { try { if (isPidAlive(sshChild.pid)) sshChild.kill("SIGKILL"); } catch {} });
  mgrS._registerTunnelChild(sshChild);
  mgrS.settings.connectionMode = "tunnel";
  mgrS.settings.tunnelProvider = "tunnl_gg";
  mgrS.activeProvider = "tunnl_gg";
  mgrS.phase = "connected";
  mgrS.publicOrigin = sshSrv.origin;

  const sshUnlock = await mgrS.triggerTunnelHealthCheck("unlock_screen");
  assert.equal(sshUnlock.checked, false);
  assert.equal(sshUnlock.reason, "unlock_screen_skipped_for_free_ssh");

  const ssh429 = await mgrS.triggerTunnelHealthCheck("power_resume");
  assert.equal(ssh429.ok, true);
  assert.equal(ssh429.rateLimited, true);
  assert.equal(sshReconnects, 0);

  sshStatus = 502;
  await mgrS.triggerTunnelHealthCheck("power_resume");
  assert.equal(await waitUntil(() => sshReconnects === 1 && !isPidAlive(sshChild.pid), 4000), true);

  // 5. Generation switch / stopSession mid-recheck prevents stale reconnect & clears timers
  const dirG = await temporary(t);
  const mgrG = new RuntimeManager(root, {
    dataDir: dirG,
    tunnelWatchdogIntervalMs: 5000,
    tunnelWatchdogFastRetryDelaysMs: [60, 60],
    tunnelWatchdogProbeTimeoutMs: 300,
    hasActiveTunInterface: () => false,
  });
  t.after(() => mgrG.dispose());
  let staleReconnects = 0;
  mgrG.scheduleTunnelReconnect = () => {
    staleReconnects += 1;
  };
  mgrG.settings.connectionMode = "tunnel";
  mgrG.settings.tunnelProvider = "frp_custom";
  mgrG.activeProvider = "frp_custom";
  mgrG.phase = "connected";
  mgrG.publicOrigin = pubSrvB.origin;
  zombieStatus = 530;

  const gRes1 = await mgrG.triggerTunnelHealthCheck("periodic");
  assert.equal(gRes1.ok, false);
  assert.equal(gRes1.action, "recheck_scheduled");
  await mgrG.stopSession();
  await delay(200);
  assert.equal(staleReconnects, 0, "stopSession/generation bump must cancel pending fast rechecks");
  assert.equal(mgrG.tunnelWatchdogTimer, null);

  // 6. Exponential backoff with +-20% jitter, exhaustion -> FAULT (error), and power_resume reset
  const dirJ = await temporary(t);
  const mgrJ = new RuntimeManager(root, {
    dataDir: dirJ,
    reconnectDelaysMs: [100, 200, 400],
    reconnectJitterRatio: 0.2,
  });
  t.after(() => mgrJ.dispose());
  mgrJ.settings.connectionMode = "tunnel";
  mgrJ.settings.tunnelProvider = "cloudflare_auth";
  mgrJ.activeProvider = "cloudflare_auth";
  mgrJ.sessionPort = pubSrvB.port;
  mgrJ.sessionSecret = "secret-j";
  mgrJ.generation = 1;

  const origSetTimeout = globalThis.setTimeout;
  mgrJ.scheduleTunnelReconnect(1, "cloudflare_auth", "jitter test");
  assert.equal(mgrJ.phase, "connecting");
  assert.equal(mgrJ.reconnectAttempt, 1);
  assert.equal(mgrJ.getSnapshot().reconnectState?.maxAttempts, 3);
  clearTimeout(mgrJ.reconnectTimer);
  mgrJ.reconnectTimer = null;

  // Verify handlePowerResume resets high backoff attempt (3 -> 0 -> 1) when waiting on reconnectTimer
  mgrJ.reconnectAttempt = 4;
  mgrJ.reconnectTimer = origSetTimeout(() => {}, 60000);
  mgrJ.reconnectTimer.unref?.();
  const wakeReset = await mgrJ.handlePowerResume("power_resume");
  assert.equal(wakeReset.resetBackoff, true);
  assert.equal(mgrJ.reconnectAttempt, 1);
  clearTimeout(mgrJ.reconnectTimer);
  mgrJ.reconnectTimer = null;

  // Verify +-20% jitter stays within bounds across samples and exhausting attempts transitions to FAULT ("error")
  const realRandom = Math.random;
  try {
    Math.random = () => 0; // -20%
    mgrJ.reconnectAttempt = 0;
    mgrJ.scheduleTunnelReconnect(1, "cloudflare_auth", "min jitter");
    const minLog = await readFile(mgrJ.mainLogPath, "utf8");
    assert.match(minLog, /base=100ms, wait=80ms/);
    clearTimeout(mgrJ.reconnectTimer);
    mgrJ.reconnectTimer = null;

    Math.random = () => 1; // +20%
    mgrJ.reconnectAttempt = 1;
    mgrJ.scheduleTunnelReconnect(1, "cloudflare_auth", "max jitter");
    const maxLog = await readFile(mgrJ.mainLogPath, "utf8");
    assert.match(maxLog, /base=200ms, wait=240ms/);
    clearTimeout(mgrJ.reconnectTimer);
    mgrJ.reconnectTimer = null;

    mgrJ.reconnectAttempt = 3;
    mgrJ.scheduleTunnelReconnect(1, "cloudflare_auth", "exhausted");
    assert.equal(mgrJ.phase, "error");
    assert.equal(mgrJ.computeTrayLevel(), "error");
    assert.equal(mgrJ.reconnectAttempt, 0);
    assert.equal(mgrJ.autoRecoverableError, true);
    assert.ok(mgrJ.errorRecoveryTimer, "exhausting reconnect attempts must arm low-frequency errorRecoveryTimer");
    mgrJ.clearErrorRecovery();
  } finally {
    Math.random = realRandom;
  }

  // 6b. Low-frequency auto-recovery after exhaustion (router reboot recovery), wake self-healing, and stopSession cancellation
  const dirR = await temporary(t);
  const mgrR = new RuntimeManager(root, {
    dataDir: dirR,
    reconnectDelaysMs: [20, 40],
    reconnectJitterRatio: 0,
    errorRecoveryIntervalMs: 35,
  });
  t.after(() => mgrR.dispose());
  mgrR.settings.connectionMode = "tunnel";
  mgrR.settings.tunnelProvider = "cloudflare_auth";
  mgrR.activeProvider = "cloudflare_auth";
  mgrR.sessionPort = pubSrvB.port;
  mgrR.sessionSecret = "secret-r";
  mgrR.generation = 1;

  let autoRecoverCalls = 0;
  let shouldRecover = false;
  mgrR.startSession = async (opts = {}) => {
    assert.equal(opts._autoRecover, true);
    autoRecoverCalls += 1;
    if (shouldRecover) {
      mgrR.clearErrorRecovery();
      mgrR.phase = "connected";
      mgrR.errorMessage = "";
    } else {
      mgrR.phase = "error";
      mgrR.errorMessage = "router still offline";
    }
    return mgrR.getSnapshot();
  };

  // Exhaust reconnect -> arms low-frequency timer -> first attempt fails and reschedules -> second succeeds
  mgrR.reconnectAttempt = 2;
  mgrR.scheduleTunnelReconnect(1, "cloudflare_auth", "router reboot");
  assert.equal(mgrR.phase, "error");
  assert.equal(mgrR.autoRecoverableError, true);
  await delay(65);
  assert.ok(autoRecoverCalls >= 1, "low-frequency timer should trigger startSession");
  assert.equal(mgrR.phase, "error");
  assert.equal(mgrR.autoRecoverableError, true);
  assert.ok(mgrR.errorRecoveryTimer, "failed auto-recovery must reschedule low-frequency timer");

  shouldRecover = true;
  await delay(65);
  assert.equal(mgrR.phase, "connected");
  assert.equal(mgrR.autoRecoverableError, false);
  assert.equal(mgrR.errorRecoveryTimer, null);

  // Wake / unlock_screen triggers immediate recovery from recoverable error without waiting for timer
  const dirW = await temporary(t);
  const mgrW = new RuntimeManager(root, {
    dataDir: dirW,
    reconnectDelaysMs: [20],
    reconnectJitterRatio: 0,
    errorRecoveryIntervalMs: 60000,
  });
  t.after(() => mgrW.dispose());
  mgrW.settings.connectionMode = "tunnel";
  mgrW.settings.tunnelProvider = "cloudflare_auth";
  mgrW.activeProvider = "cloudflare_auth";
  mgrW.sessionPort = pubSrvB.port;
  mgrW.sessionSecret = "secret-w";
  mgrW.generation = 1;
  let wakeRecoverCalls = 0;
  mgrW.startSession = async (opts = {}) => {
    assert.equal(opts._autoRecover, true);
    wakeRecoverCalls += 1;
    mgrW.clearErrorRecovery();
    mgrW.phase = "connected";
    return mgrW.getSnapshot();
  };
  mgrW.reconnectAttempt = 1;
  mgrW.scheduleTunnelReconnect(1, "cloudflare_auth", "overnight disconnect");
  assert.equal(mgrW.phase, "error");
  assert.equal(mgrW.autoRecoverableError, true);
  const unlockRes = await mgrW.handlePowerResume("unlock_screen");
  assert.equal(unlockRes.handled, true);
  assert.equal(unlockRes.recoveredFromError, true);
  assert.equal(wakeRecoverCalls, 1);
  assert.equal(mgrW.phase, "connected");
  assert.equal(mgrW.autoRecoverableError, false);

  // Manual stopSession must cancel low-frequency recovery so wake never restarts a user-stopped session
  mgrW.phase = "connecting";
  mgrW.reconnectAttempt = 1;
  mgrW.scheduleTunnelReconnect(1, "cloudflare_auth", "before manual stop");
  assert.equal(mgrW.autoRecoverableError, true);
  await mgrW.stopSession();
  assert.equal(mgrW.phase, "idle");
  assert.equal(mgrW.autoRecoverableError, false);
  assert.equal(mgrW.errorRecoveryTimer, null);
  const afterStopWake = await mgrW.handlePowerResume("power_resume");
  assert.equal(afterStopWake.handled, false);
  assert.equal(wakeRecoverCalls, 1);

  // 7. Verify desktop/main.cjs powerMonitor hooks, localhost_run ServerAliveCountMax, DESIGN.md tri-state UI, and copy.js zh/en/ja
  const mainSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.match(mainSrc, /\bpowerMonitor\b/);
  assert.match(mainSrc, /powerMonitor\.on\(["']resume["']/);
  assert.match(mainSrc, /powerMonitor\.on\(["']unlock-screen["']/);
  assert.match(mainSrc, /handlePowerResume/);
  assert.match(mainSrc, /isRecoverableError/);
  assert.match(mainSrc, /cleanupPowerMonitorEvents/);

  const rmSrc = await readFile(path.join(root, "desktop", "runtime-manager.cjs"), "utf8");
  assert.match(rmSrc, /"ServerAliveCountMax=3"/);

  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /isWatchdogSyncing/);
  assert.match(appSrc, /--hg-warn/);
  assert.match(appSrc, /--hg-err/);
  assert.match(appSrc, /dCopy\.connect\.watchdogRecheck/);
  assert.match(appSrc, /dCopy\.connect\.reconnecting/);

  const { getUiCopy } = await import("../../src/ui/copy.js");
  for (const lang of ["zh", "en", "ja"]) {
    const c = getUiCopy(lang);
    assert.ok(c.desktop.connect.watchdogRecheck.includes("{strike}"));
    assert.ok(c.desktop.connect.reconnecting.includes("{attempt}"));
    assert.ok(c.desktop.connect.reconnectExhausted.includes("{max}"));
  }
});
