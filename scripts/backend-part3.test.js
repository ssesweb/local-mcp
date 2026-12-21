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

test("localmcp_info info/stats/report_issue and agent_* tools return sanitized diagnostics and key-free sessionUrl links", async (t) => {
  const dir = await temporary(t);
  const convId = "11111111-2222-3333-4444-555555555555";
  const cfg = createRuntimeConfig({
    cwd: dir,
    env: {
      SECRET_KEY: "super-secret-live-key",
      CONNECTION_MODE: "tunnel",
      PUBLIC_MCP_URL: "https://fallback.example.com/mcp?secret-key=SHOULD_NOT_LEAK",
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
    },
  });
  const auth = createAuthService({ config: cfg });
  const audit = createAuditLogger({ auditDir: cfg.state.auditDir });

  const agAdapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54999, csrfToken: "csrf-link" }),
    brainDir: path.join(dir, "brain"),
    execAgentApi: async (_file, args) => {
      if (args[1] === "new-conversation") {
        return { stdout: JSON.stringify({ response: { newConversation: { conversationId: convId } } }), stderr: "" };
      }
      return { stdout: "ok", stderr: "" };
    },
  });
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", agAdapter]]),
  });
  const registry = createToolRegistry({ config: cfg, auth, audit, agentHub: hub });

  // Legacy self_update is completely absent from registered tools
  const tools = registry.descriptorsFor({ kind: "secret-key" });
  assert.equal(tools.some((item) => item.name === "self_update"), false);
  assert.equal(tools.some((item) => item.name === "localmcp_info"), true);

  // Forwarded headers cannot replace the configured public origin.
  const reqOriginCtx = auth.authenticateRequest(
    {
      headers: {
        "x-secret-key": "super-secret-live-key",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "mcp-win.example.com",
      },
      socket: { remoteAddress: "127.0.0.1" },
    },
    new URL("https://mcp-win.example.com/mcp")
  );
  assert.equal(reqOriginCtx.requestOrigin, "https://fallback.example.com");

  const infoRes = (await registry.callTool({ params: { name: "localmcp_info", arguments: { action: "info" } } }, reqOriginCtx)).structuredContent;
  assert.equal(infoRes.action, "info");
  assert.equal(infoRes.publicOrigin, "https://fallback.example.com");
  assert.equal(infoRes.portalUrl, "https://fallback.example.com/");
  assert.ok(infoRes.workbenchUrl.startsWith("https://fallback.example.com/remote/chat/"));
  assert.equal(infoRes.sessionUrlTemplate, `${infoRes.workbenchUrl}/{engine}/session/{sessionId}`);
  assert.equal(infoRes.license, "Apache-2.0");
  assert.equal(infoRes.portalUrl.includes("secret-key"), false);
  assert.equal(infoRes.workbenchUrl.includes("secret-key"), false);
  assert.equal(infoRes.sessionUrlTemplate.includes("secret-key"), false);
  assert.equal(JSON.stringify(infoRes).includes("super-secret-live-key"), false);

  // agent_dispatch & agent_result include exact key-free sessionUrl
  const disp = (
    await registry.callTool(
      { params: { name: "agent_dispatch", arguments: { engine: "antigravity", prompt: "Verify preview link" } } },
      reqOriginCtx
    )
  ).structuredContent;
  const expectedUrl = `${infoRes.workbenchUrl}/antigravity/session/${convId}`;
  assert.equal(disp.sessionUrl, expectedUrl);
  assert.equal(disp.task.sessionUrl, expectedUrl);
  assert.equal(disp.sessionUrl.includes("secret-key"), false);

  const poll = (
    await registry.callTool({ params: { name: "agent_result", arguments: { task_id: disp.task.taskId } } }, reqOriginCtx)
  ).structuredContent;
  assert.equal(poll.sessionUrl, expectedUrl);
  assert.equal(poll.task.sessionUrl, expectedUrl);

  // agent_list exposes top-level workbenchUrl & sessionUrlTemplate without duplicating URLs inside every array entry
  const listed = (
    await registry.callTool({ params: { name: "agent_list", arguments: { include_sessions: true } } }, reqOriginCtx)
  ).structuredContent;
  assert.equal(listed.workbenchUrl, infoRes.workbenchUrl);
  assert.equal(listed.sessionUrlTemplate, infoRes.sessionUrlTemplate);
  assert.ok((listed.recentTasks || []).every((rt) => rt.sessionUrl === undefined));

  // Trigger a failure call and verify stats & sanitized report_issue
  await registry.callTool({ params: { name: "edit_file", arguments: { path: "notes.txt", dry_run: true } } }, reqOriginCtx);
  const stats = (await registry.callTool({ params: { name: "localmcp_info", arguments: { action: "stats" } } }, reqOriginCtx)).structuredContent;
  assert.equal(stats.action, "stats");
  assert.ok(stats.totalCalls >= 4);
  assert.ok(stats.failCount >= 1);
  assert.ok(Array.isArray(stats.byTool) && stats.byTool.some((b) => b.tool === "agent_dispatch"));

  const report = (
    await registry.callTool(
      {
        params: {
          name: "localmcp_info",
          arguments: {
            action: "report_issue",
            issue_title: `Bug at ${os.homedir()}\\proj`,
            issue_summary: "Leak check secret-key=super-secret-live-key user@private-corp.org https://internal-secret.example.org/hook",
          },
        },
      },
      reqOriginCtx
    )
  ).structuredContent;
  assert.equal(report.action, "report_issue");
  assert.equal(report.networkSent, false);
  assert.ok(report.reportUrl.startsWith("https://github.com/ssesweb/local-mcp/issues/new?"));
  const serializedReport = JSON.stringify(report);
  assert.equal(serializedReport.includes("super-secret-live-key"), false);
  assert.equal(serializedReport.includes("user@private-corp.org"), false);
  assert.equal(serializedReport.includes("internal-secret.example.org"), false);
  if (os.homedir().length > 3) {
    assert.equal(serializedReport.toLowerCase().includes(os.homedir().toLowerCase()), false);
  }
});

test("runtime-manager loopback health probe ignores proxy env vars and spawnBackend appends quick-server.log tail", async (t) => {
  const healthSrv = createHttpServer((req, res) => {
    res.writeHead(req.url === "/health" ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: req.url === "/health" }));
  });
  await new Promise((resolve) => healthSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => healthSrv.close(() => resolve())));
  const port = healthSrv.address().port;

  const prevProxy = process.env.HTTP_PROXY;
  const prevHttps = process.env.HTTPS_PROXY;
  const prevAll = process.env.ALL_PROXY;
  process.env.HTTP_PROXY = "http://127.0.0.1:1";
  process.env.HTTPS_PROXY = "http://127.0.0.1:1";
  process.env.ALL_PROXY = "socks5://127.0.0.1:1";
  t.after(() => {
    if (prevProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevProxy;
    if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttps;
    if (prevAll === undefined) delete process.env.ALL_PROXY;
    else process.env.ALL_PROXY = prevAll;
  });

  const ok = await probeLoopbackHttpHealth(`http://127.0.0.1:${port}/health`, 1000);
  assert.equal(ok, true, "loopback health probe must connect directly even with unreachable proxy env vars");

  const dir = await temporary(t);
  const fakeRoot = path.join(dir, "fake-root");
  await mkdir(path.join(fakeRoot, "src"), { recursive: true });
  await mkdir(path.join(dir, "logs"), { recursive: true });
  await writeFile(path.join(fakeRoot, "src", "server.js"), 'console.error("EADDRINUSE fake bind crash on 127.0.0.1"); process.exit(1);\n', "utf8");
  const mgr = new RuntimeManager(fakeRoot, { dataDir: dir });
  mgr.nodeBinary = process.execPath;
  try {
    await assert.rejects(
      () => mgr.spawnBackend(mgr.generation, port + 100),
      (err) => {
        assert.match(err.message, /本地 MCP 服务启动/);
        assert.match(err.message, /EADDRINUSE fake bind crash/);
        return true;
      }
    );
    assert.match(readLastNonEmptyLogLine(mgr.serverLogPath), /EADDRINUSE fake bind crash/);
    assert.equal(await mgr.isLocalBackendHealthy(port, 1000), true);
  } finally {
    await mgr.dispose();
  }
});

test("server keepAliveTimeout/headersTimeout survive >5.5s idle keep-alive socket and POST /mcp echoes Mcp-Session-Id without altering tools/list", async (t) => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);

  const readHttp11Response = (socket, state) =>
    new Promise((resolve, reject) => {
      const tryParse = () => {
        const headerEnd = state.buf.indexOf("\r\n\r\n");
        if (headerEnd === -1) return false;
        const headerText = state.buf.subarray(0, headerEnd).toString("latin1");
        const lines = headerText.split("\r\n");
        const statusLine = lines[0] || "";
        const headers = {};
        for (const line of lines.slice(1)) {
          const idx = line.indexOf(":");
          if (idx > 0) {
            headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
          }
        }
        const bodyStart = headerEnd + 4;
        const isChunked = String(headers["transfer-encoding"] || "").toLowerCase().includes("chunked");
        let body = "";
        let nextOffset = bodyStart;
        if (isChunked) {
          const parts = [];
          let cursor = bodyStart;
          while (true) {
            const sizeEnd = state.buf.indexOf("\r\n", cursor);
            if (sizeEnd === -1) return false;
            const sizeHex = state.buf.subarray(cursor, sizeEnd).toString("latin1").split(";")[0].trim();
            const chunkSize = Number.parseInt(sizeHex, 16);
            if (!Number.isFinite(chunkSize) || chunkSize < 0) {
              cleanup();
              reject(new Error(`Invalid chunk size: ${sizeHex}`));
              return true;
            }
            const dataStart = sizeEnd + 2;
            if (chunkSize === 0) {
              if (state.buf.length < dataStart + 2) return false;
              nextOffset = dataStart + 2;
              break;
            }
            if (state.buf.length < dataStart + chunkSize + 2) return false;
            parts.push(state.buf.subarray(dataStart, dataStart + chunkSize));
            cursor = dataStart + chunkSize + 2;
          }
          body = Buffer.concat(parts).toString("utf8");
        } else {
          const contentLength = Number(headers["content-length"] || 0);
          if (state.buf.length < bodyStart + contentLength) return false;
          body = state.buf.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
          nextOffset = bodyStart + contentLength;
        }
        state.buf = state.buf.subarray(nextOffset);
        cleanup();
        resolve({ statusLine, headers, body });
        return true;
      };
      const onData = (chunk) => {
        state.buf = Buffer.concat([state.buf, chunk]);
        tryParse();
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Keep-alive TCP socket closed unexpectedly before response completed"));
      };
      const cleanup = () => {
        socket.off("data", onData);
        socket.off("error", onError);
        socket.off("close", onClose);
      };
      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);
      tryParse();
    });

  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = `http://127.0.0.1:${port}`;
    const adminHeaders = { "x-secret-key": manager.sessionSecret };

    // 1. Verify httpServer timeout settings on initial start and after live /__local_admin/reload
    const stateRes = await fetch(`${origin}/__local_admin/state`, { headers: adminHeaders });
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.keepAliveTimeout, 120000);
    assert.equal(stateJson.headersTimeout, 125000);

    const reloadRes = await fetch(`${origin}/__local_admin/reload`, { method: "POST", headers: adminHeaders });
    assert.equal(reloadRes.status, 200);
    const reloadJson = await reloadRes.json();
    assert.equal(reloadJson.keepAliveTimeout, 120000);
    assert.equal(reloadJson.headersTimeout, 125000);

    // 2. Same node:net TCP socket idle > 5500ms between two GET /health requests must return 200 twice with zero ECONNRESET
    const socket = net.connect(port, "127.0.0.1");
    t.after(() => socket.destroy());
    await once(socket, "connect");
    const socketErrors = [];
    let socketClosedEarly = false;
    socket.on("error", (err) => socketErrors.push(err));
    socket.on("close", () => {
      socketClosedEarly = true;
    });
    const readerState = { buf: Buffer.alloc(0) };
    const reqBytes = `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`;

    const firstPromise = readHttp11Response(socket, readerState);
    socket.write(reqBytes);
    const first = await firstPromise;
    assert.match(first.statusLine, /^HTTP\/1\.1 200\b/);
    assert.equal(JSON.parse(first.body).ok, true);

    await delay(5600);
    assert.equal(socketClosedEarly, false, "origin must keep idle keep-alive socket open past 5.5s");
    assert.equal(socketErrors.length, 0, "origin must not emit ECONNRESET during 5.6s idle wait");

    const secondPromise = readHttp11Response(socket, readerState);
    socket.write(reqBytes);
    const second = await secondPromise;
    assert.match(second.statusLine, /^HTTP\/1\.1 200\b/);
    assert.equal(JSON.parse(second.body).ok, true);
    assert.equal(socketErrors.length, 0);
    socket.destroy();

    // 3. POST /mcp Mcp-Session-Id semantics across initialize, classic RPC, modern RPC, and stateless transport fallback
    const baseHeaders = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const postMcp = (body, extraHeaders = {}) =>
      fetch(`${origin}/mcp`, {
        method: "POST",
        headers: { ...baseHeaders, ...extraHeaders },
        body: JSON.stringify(body),
      });

    // 3a. initialize issues a new authoritative Mcp-Session-Id (even if client sent an unknown stale header)
    const initRes = await postMcp(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "keepalive-test", version: "1.0" } },
      },
      { "Mcp-Session-Id": "stale-unregistered-sid" }
    );
    assert.equal(initRes.status, 200);
    const issuedSid = initRes.headers.get("mcp-session-id");
    assert.ok(issuedSid && issuedSid.startsWith("lmcp_sid_"), `Expected newly issued lmcp_sid_*, got ${issuedSid}`);
    assert.notEqual(issuedSid, "stale-unregistered-sid");

    // 3b. Classic tools/list without Mcp-Session-Id vs with Mcp-Session-Id -> echoes header & zero JSON structure diff
    const listNoSidRes = await postMcp({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    assert.equal(listNoSidRes.status, 200);
    assert.equal(listNoSidRes.headers.get("mcp-session-id"), null);
    const listNoSidText = await listNoSidRes.text();
    const listNoSidJson = JSON.parse(listNoSidText);

    const listWithSidRes = await postMcp(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { "Mcp-Session-Id": issuedSid }
    );
    assert.equal(listWithSidRes.status, 200);
    assert.equal(listWithSidRes.headers.get("mcp-session-id"), issuedSid);
    const listWithSidText = await listWithSidRes.text();
    assert.equal(listWithSidText, listNoSidText, "tools/list JSON payload must be byte-for-byte identical with or without Mcp-Session-Id");
    assert.ok(Array.isArray(listNoSidJson.result?.tools) && listNoSidJson.result.tools.length > 0);

    // Whitespace-only Mcp-Session-Id must not be echoed
    const listBlankSidRes = await postMcp(
      { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
      { "Mcp-Session-Id": "   " }
    );
    assert.equal(listBlankSidRes.status, 200);
    assert.equal(listBlankSidRes.headers.get("mcp-session-id"), null);

    // 3c. Classic tools/call, ping, and notifications/initialized echo Mcp-Session-Id
    const callRes = await postMcp(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "computer_status", arguments: {} } },
      { "Mcp-Session-Id": issuedSid }
    );
    assert.equal(callRes.status, 200);
    assert.equal(callRes.headers.get("mcp-session-id"), issuedSid);
    const callJson = await callRes.json();
    assert.equal(callJson.result.structuredContent.platform, process.platform);

    const pingRes = await postMcp(
      { jsonrpc: "2.0", id: 5, method: "ping", params: {} },
      { "Mcp-Session-Id": issuedSid }
    );
    assert.equal(pingRes.status, 200);
    assert.equal(pingRes.headers.get("mcp-session-id"), issuedSid);

    const notifRes = await postMcp(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { "Mcp-Session-Id": issuedSid }
    );
    assert.equal(notifRes.status, 202);
    assert.equal(notifRes.headers.get("mcp-session-id"), issuedSid);

    // 3d. Modern RPC (2026-07-28) tools/list and tools/call echo Mcp-Session-Id and keep tools schema unchanged
    const modernMeta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
    const modernListRes = await postMcp(
      { jsonrpc: "2.0", id: 6, method: "tools/list", params: { _meta: modernMeta } },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list", "Mcp-Session-Id": issuedSid }
    );
    assert.equal(modernListRes.status, 200);
    assert.equal(modernListRes.headers.get("mcp-session-id"), issuedSid);
    const modernListJson = await modernListRes.json();
    assert.equal(JSON.stringify(modernListJson.result.tools), JSON.stringify(listNoSidJson.result.tools));

    const modernCallRes = await postMcp(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "computer_status", arguments: {}, _meta: modernMeta } },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "computer_status", "Mcp-Session-Id": issuedSid }
    );
    assert.equal(modernCallRes.status, 200);
    assert.equal(modernCallRes.headers.get("mcp-session-id"), issuedSid);

    // 3e. Stateless StreamableHTTPServerTransport fallback path echoes Mcp-Session-Id on non-initialize requests
    const fallbackRes = await postMcp(
      { jsonrpc: "2.0", id: 8, method: "resources/list", params: {} },
      { "Mcp-Session-Id": issuedSid }
    );
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.headers.get("mcp-session-id"), issuedSid);
  } finally {
    await manager.dispose();
  }
});

test("desktop urlMaskMode: masks public connector and workbench URLs across secret/prefix/full modes and persists settings", async (t) => {
  assert.equal(normalizeUrlMaskMode("full"), "full");
  assert.equal(normalizeUrlMaskMode(" PREFIX "), "prefix");
  assert.equal(normalizeUrlMaskMode("secret"), "secret");
  assert.equal(normalizeUrlMaskMode("invalid"), "secret");
  assert.equal(normalizeUrlMaskMode(null), "secret");

  const fixedOrigin = "https://mcp-4060-29bh.localmcp.net";
  assert.equal(
    formatMaskedPublicUrl(fixedOrigin, { kind: "mcp", mode: "secret" }),
    "https://mcp-4060-29bh.localmcp.net/mcp?secret-key=••••••••"
  );
  assert.equal(
    formatMaskedPublicUrl(fixedOrigin, { kind: "mcp", mode: "prefix" }),
    "https://mcp-4060-29bh.••••••••"
  );
  assert.equal(
    formatMaskedPublicUrl(fixedOrigin, { kind: "mcp", mode: "full" }),
    URL_FULL_MASK
  );
  assert.equal(
    formatMaskedPublicUrl(fixedOrigin, { kind: "webui", mode: "secret" }),
    "https://mcp-4060-29bh.localmcp.net/remote/chat#k=••••••••"
  );
  assert.equal(
    formatMaskedPublicUrl(fixedOrigin, { kind: "webui", mode: "prefix" }),
    "https://mcp-4060-29bh.••••••••"
  );
  assert.equal(
    formatMaskedPublicUrl(fixedOrigin, { kind: "webui", mode: "full" }),
    URL_FULL_MASK
  );

  // Apex domains, short domains, IPv4, and IPv6 should not expose full host in prefix mode
  assert.equal(formatMaskedPublicUrl("https://localmcp.net", { mode: "prefix" }), "https://loca••••••");
  assert.equal(formatMaskedPublicUrl("https://my.io", { mode: "prefix" }), "https://m••••••");
  assert.equal(formatMaskedPublicUrl("http://203.0.113.10:18080", { mode: "prefix" }), "http://203.••••••");
  assert.equal(formatMaskedPublicUrl("http://[2001:db8::1]:8443", { mode: "prefix" }), "http://[2001:••••••]");

  const dataDir = await temporary(t);
  const rm = new RuntimeManager(root, { bundledAppDir: root, dataDir, mode: "dev" });
  try {
    rm.phase = "connected";
    rm.publicOrigin = fixedOrigin;
    rm.sessionSecret = "sec-fixed-domain-test-1234";
    rm.sessionPort = 20549;
    rm.settings.connectionMode = "tunnel";

    assert.equal(rm.getSnapshot().settings.urlMaskMode, "secret");
    assert.equal(rm.getConnectorUrl({ masked: true }), `${fixedOrigin}/mcp?secret-key=••••••••`);
    assert.equal(rm.getConnectorUrl({ masked: false }), `${fixedOrigin}/mcp?secret-key=sec-fixed-domain-test-1234`);
    assert.equal(rm.getWebUiEndpoints().public.maskedUrl, `${fixedOrigin}/remote/chat#k=••••••••`);

    rm.saveSettings({ urlMaskMode: "prefix" });
    assert.equal(rm.getSnapshot().settings.urlMaskMode, "prefix");
    assert.equal(rm.getConnectorUrl({ masked: true }), "https://mcp-4060-29bh.••••••••");
    assert.equal(rm.getWebUiUrl({ masked: true }), "https://mcp-4060-29bh.••••••••");
    assert.equal(rm.getWebUiEndpoints().public.maskedUrl, "https://mcp-4060-29bh.••••••••");
    assert.equal(rm.getConnectorUrl({ masked: false }), `${fixedOrigin}/mcp?secret-key=sec-fixed-domain-test-1234`);

    rm.saveSettings({ urlMaskMode: "full" });
    assert.equal(rm.getSnapshot().settings.urlMaskMode, "full");
    assert.equal(rm.getConnectorUrl({ masked: true }), URL_FULL_MASK);
    assert.equal(rm.getWebUiUrl({ masked: true }), URL_FULL_MASK);
    assert.equal(rm.getWebUiEndpoints().public.maskedUrl, URL_FULL_MASK);
    assert.equal(rm.getConnectorUrl({ masked: false }), `${fixedOrigin}/mcp?secret-key=sec-fixed-domain-test-1234`);

    // Persists across reload and supports hot disk sync
    const rmReloaded = new RuntimeManager(root, { bundledAppDir: root, dataDir, mode: "dev" });
    try {
      assert.equal(rmReloaded.getSnapshot().settings.urlMaskMode, "full");
      const rawSettings = JSON.parse(await readFile(rmReloaded.settingsPath, "utf8"));
      rawSettings.urlMaskMode = "prefix";
      await writeFile(rmReloaded.settingsPath, JSON.stringify(rawSettings, null, 2), "utf8");
      const futureTime = new Date(Date.now() + 2000);
      await utimes(rmReloaded.settingsPath, futureTime, futureTime);
      assert.equal(rmReloaded.syncSettingsFromDiskIfChanged({ emit: false }), true);
      assert.equal(rmReloaded.getSnapshot().settings.urlMaskMode, "prefix");
    } finally {
      await rmReloaded.dispose();
    }
  } finally {
    await rm.dispose();
  }
});
