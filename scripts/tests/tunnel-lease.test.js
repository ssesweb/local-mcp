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

test("FRP configuration round trips with ephemeral credentials", () => {
  const settings = { frpServerAddr: "localhost", frpPublicUrl: "https://example.invalid", frpProxyType: "tcp", frpRemotePort: 9000, frpAuthToken: randomUUID() + ' #"\\\\', frpProtocol: "quic", frpTlsEnable: true };
  assert.ok(frp.isFrpConfigReady(settings));
  const parsed = frp.parseSimpleFrpToml(frp.buildFrpcToml(settings, 8787));
  assert.ok(parsed.authToken === settings.frpAuthToken);
  assert.equal(parsed.protocol, "quic");
  assert.equal(parsed.tlsEnable, true);
  assert.equal(parsed.proxyType, "tcp");
  assert.equal(parsed.remotePort, "9000");
  assert.throws(() => frp.buildFrpcToml(settings, 65536));
  assert.equal(frp.isFrpConfigReady({ ...settings, frpRemotePort: -1 }), false);

  const httpToml = [
    'serverAddr = "1.2.3.4"',
    "serverPort = 7000",
    "[auth]",
    'method = "token"',
    'token = "tok123"',
    "[[proxies]]",
    'name = "mcp"',
    'type = "http"',
    'customDomains = ["mcp.example.com"]',
  ].join("\n");
  const parsedHttp = frp.parseSimpleFrpToml(httpToml);
  assert.equal(parsedHttp.proxyType, "http");
  assert.equal(parsedHttp.customDomain, "mcp.example.com");
  assert.equal(parsedHttp.publicUrl, "https://mcp.example.com");

  const commentOverrideToml = [
    "# publicUrl = https://custom.example.com:8443/mcp",
    'serverAddr = "1.2.3.4"',
    "[[proxies]]",
    'type = "tcp"',
    "remotePort = 18787",
  ].join("\n");
  const parsedComment = frp.parseSimpleFrpToml(commentOverrideToml);
  assert.equal(parsedComment.proxyType, "tcp");
  assert.equal(parsedComment.remotePort, "18787");
  assert.equal(parsedComment.publicUrl, "https://custom.example.com:8443");
});

test("expose_port proxies local HTTP, redirects, and WebSocket through LocalMCP tunnel with strict guards", async t => {
  const dir = await temporary(t);
  const upstream = createHttpServer((req, res) => {
    if (req.url.startsWith("/hello")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        url: req.url,
        host: req.headers.host,
        secretHeader: req.headers["x-secret-key"] || null,
      }));
      return;
    }
    if (req.url === "/echo" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(Buffer.concat(chunks));
      });
      return;
    }
    if (req.url === "/redir") {
      res.writeHead(302, { location: "/done?from=redir" });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  upstream.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key || req.url !== "/ws") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.on("data", (buf) => {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode !== 0x1) return;
      const masked = (buf[1] & 0x80) !== 0;
      const len = buf[1] & 0x7f;
      const offset = masked ? 6 : 2;
      const payload = Buffer.alloc(len);
      if (masked) {
        const mask = buf.subarray(2, 6);
        for (let i = 0; i < len; i += 1) payload[i] = buf[offset + i] ^ mask[i % 4];
      } else {
        buf.copy(payload, 0, offset, offset + len);
      }
      const reply = Buffer.from("echo:" + payload.toString("utf8"));
      const frame = Buffer.concat([Buffer.from([0x81, reply.length]), reply]);
      socket.write(frame);
    });
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;
  t.after(() => new Promise((resolve) => { upstream.closeAllConnections?.(); upstream.close(resolve); }));

  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_OPEN = true;
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = ["http", "://127.0.0.1:", String(port)].join("");
    const wsOrigin = ["ws", "://127.0.0.1:", String(port)].join("");
    const headers = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const callTool = async (name, args) => {
      const res = await fetch(origin + "/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };

    // 1. Open tunnel and verify idempotent reuse on same port
    const opened = await callTool("expose_port", { action: "open", port: upstreamPort, ttlMinutes: 10, label: "demo" });
    assert.equal(opened.isError, undefined);
    const { token, pathPrefix } = opened.structuredContent;
    assert.ok(token && token.length >= 16);
    assert.equal(pathPrefix, `/p/${token}/`);

    const reopened = await callTool("expose_port", { action: "open", port: upstreamPort });
    assert.equal(reopened.structuredContent.token, token);

    // 2. List active tunnels
    const listed = await callTool("expose_port", { action: "list" });
    assert.equal(listed.structuredContent.count, 1);
    assert.equal(listed.structuredContent.tunnels[0].port, upstreamPort);

    // 3. Bare /p/<token> redirects to /p/<token>/
    const bareRes = await fetch(`${origin}/p/${token}`, { redirect: "manual" });
    assert.equal(bareRes.status, 302);
    assert.equal(bareRes.headers.get("location"), `/p/${token}/`);

    // 4. Proxied GET strips x-secret-key and adds x-robots-tag
    const helloRes = await fetch(`${origin}/p/${token}/hello?x=1`, {
      headers: { "x-secret-key": manager.sessionSecret },
    });
    assert.equal(helloRes.status, 200);
    assert.equal(helloRes.headers.get("x-robots-tag"), "noindex, nofollow");
    const helloJson = await helloRes.json();
    assert.equal(helloJson.url, "/hello?x=1");
    assert.equal(helloJson.secretHeader, null);

    // 5. Proxied POST preserves body
    const echoRes = await fetch(`${origin}/p/${token}/echo`, { method: "POST", body: "hello-tunnel" });
    assert.equal(echoRes.status, 200);
    assert.equal(await echoRes.text(), "hello-tunnel");

    // 6. Upstream relative Location redirect is rewritten under /p/<token>/
    const redirRes = await fetch(`${origin}/p/${token}/redir`, { redirect: "manual" });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get("location"), `/p/${token}/done?from=redir`);

    // 7. WebSocket upgrade passthrough works end-to-end
    const wsReply = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsOrigin}/p/${token}/ws`);
      const timer = setTimeout(() => reject(new Error("WebSocket echo timed out")), 5000);
      ws.addEventListener("open", () => ws.send("ping-tunnel"));
      ws.addEventListener("message", (ev) => {
        clearTimeout(timer);
        ws.close();
        resolve(String(ev.data));
      });
      ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(wsReply, "echo:ping-tunnel");

    // 8. Guard: cannot expose LocalMCP's own port
    const selfBlocked = await callTool("expose_port", { action: "open", port });
    assert.equal(selfBlocked.isError, true);

    // 9. Close tunnel and verify immediate 404
    const closed = await callTool("expose_port", { action: "close", token });
    assert.equal(closed.structuredContent.removedCount, 1);
    const afterClose = await fetch(`${origin}/p/${token}/hello`);
    assert.equal(afterClose.status, 404);

    // 10. Guard: ALLOW_OPEN=false blocks open while list still works
    manager.settings.permissions.ALLOW_OPEN = false;
    manager.writeSessionEnvFile(port, manager.sessionSecret);
    assert.equal((await fetch(origin + "/__local_admin/reload", { method: "POST", headers })).status, 200);
    const blockedByPerm = await callTool("expose_port", { action: "open", port: upstreamPort });
    assert.equal(blockedByPerm.isError, true);
    const listStillWorks = await callTool("expose_port", { action: "list" });
    assert.equal(listStillWorks.isError, undefined);
    assert.equal(listStillWorks.structuredContent.count, 0);
  } finally {
    await manager.dispose();
  }
});

test("expose_port mode='reverse' relays HTTP over authenticated WebSocket from remote sandbox", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_OPEN = true;
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = ["http", "://127.0.0.1:", String(port)].join("");
    const headers = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const callTool = async (name, args) => {
      const res = await fetch(origin + "/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };

    // 1. Open reverse relay without specifying a local port
    const opened = await callTool("expose_port", { action: "open", mode: "reverse", ttlMinutes: 10, label: "linux-sandbox" });
    assert.equal(opened.isError, undefined);
    const { token, relayUrl, relayKey, connected } = opened.structuredContent;
    assert.ok(token && token.length >= 16);
    assert.ok(relayKey && relayKey.length >= 16);
    assert.ok(relayUrl.includes(`/r/${token}?key=`));
    assert.equal(connected, false);

    // 2. Before client connects, preview returns 502
    const beforeConn = await fetch(`${origin}/p/${token}/`);
    assert.equal(beforeConn.status, 502);

    // 3. list() must not expose relayKey
    const listedBefore = await callTool("expose_port", { action: "list" });
    assert.equal(listedBefore.structuredContent.tunnels[0].relayKey, undefined);
    assert.equal(listedBefore.structuredContent.tunnels[0].connected, false);

    // 4. Wrong relay key is rejected
    const badWsRejected = await new Promise((resolve) => {
      const badWs = new WebSocket(relayUrl.replace(relayKey, "wrong-key"));
      badWs.addEventListener("open", () => { badWs.close(); resolve(false); });
      badWs.addEventListener("error", () => resolve(true));
      badWs.addEventListener("close", () => resolve(true));
    });
    assert.equal(badWsRejected, true);

    // 5. Connect authenticated reverse relay client
    const ws = new WebSocket(relayUrl);
    t.after(() => { try { ws.close(); } catch {} });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("relay ready timed out")), 5000);
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === "ready") {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.addEventListener("error", (err) => { clearTimeout(timer); reject(err); });
    });

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type !== "http_req") return;
      if (msg.path === "/redir") {
        ws.send(JSON.stringify({
          type: "http_res",
          id: msg.id,
          status: 302,
          headers: { location: "/target" },
          bodyBase64: "",
        }));
        return;
      }
      const reqBody = msg.bodyBase64 ? Buffer.from(msg.bodyBase64, "base64").toString("utf8") : "";
      const out = JSON.stringify({ method: msg.method, path: msg.path, body: reqBody, secretHeader: msg.headers["x-secret-key"] || null });
      ws.send(JSON.stringify({
        type: "http_res",
        id: msg.id,
        status: 200,
        headers: { "content-type": "application/json" },
        bodyBase64: Buffer.from(out, "utf8").toString("base64"),
      }));
    });

    const listedConnected = await callTool("expose_port", { action: "list" });
    assert.equal(listedConnected.structuredContent.tunnels[0].connected, true);

    // 6. GET, POST, and relative redirect all work end-to-end
    const getRes = await fetch(`${origin}/p/${token}/index.html?v=1`, { headers: { "x-secret-key": manager.sessionSecret } });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("x-robots-tag"), "noindex, nofollow");
    const getJson = await getRes.json();
    assert.equal(getJson.path, "/index.html?v=1");
    assert.equal(getJson.secretHeader, null);

    const postRes = await fetch(`${origin}/p/${token}/echo`, { method: "POST", body: "from-browser" });
    assert.equal(postRes.status, 200);
    assert.equal((await postRes.json()).body, "from-browser");

    const redirRes = await fetch(`${origin}/p/${token}/redir`, { redirect: "manual" });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get("location"), `/p/${token}/target`);

    // 7. Close tears down relay and returns 404
    const closed = await callTool("expose_port", { action: "close", token });
    assert.equal(closed.structuredContent.removedCount, 1);
    const afterClose = await fetch(`${origin}/p/${token}/`);
    assert.equal(afterClose.status, 404);
    try { ws.close(); } catch {}
  } finally {
    await manager.dispose();
  }
});

test("expose_port mode='reverse' relays HTTP over HTTPS long-poll + POST fallback", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_OPEN = true;
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = ["http", "://127.0.0.1:", String(port)].join("");
    const headers = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const callTool = async (name, args) => {
      const res = await fetch(origin + "/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };

    const opened = await callTool("expose_port", { action: "open", mode: "reverse", ttlMinutes: 10, label: "poll-sandbox" });
    assert.equal(opened.isError, undefined);
    const { token, relayHttpUrl, relayKey } = opened.structuredContent;
    assert.ok(relayHttpUrl && relayHttpUrl.includes(`/r/${token}?key=`));

    // Wrong key rejected with 403
    const badPoll = await fetch(relayHttpUrl.replace(relayKey, "bad-key"));
    assert.equal(badPoll.status, 403);

    // Start one long-poll GET, then fire browser request and submit POST response
    const pollPromise = fetch(relayHttpUrl);
    await delay(50);

    const listed = await callTool("expose_port", { action: "list" });
    assert.equal(listed.structuredContent.tunnels[0].connected, true);

    const browserPromise = fetch(`${origin}/p/${token}/hello?via=poll`, {
      method: "POST",
      body: "ping-poll",
    });

    const pollRes = await pollPromise;
    assert.equal(pollRes.status, 200);
    const reqMsg = await pollRes.json();
    assert.equal(reqMsg.type, "http_req");
    assert.equal(reqMsg.path, "/hello?via=poll");
    assert.equal(Buffer.from(reqMsg.bodyBase64, "base64").toString("utf8"), "ping-poll");

    const postRes = await fetch(relayHttpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "http_res",
        id: reqMsg.id,
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
        bodyBase64: Buffer.from("pong-poll", "utf8").toString("base64"),
      }),
    });
    assert.equal(postRes.status, 200);

    const browserRes = await browserPromise;
    assert.equal(browserRes.status, 200);
    assert.equal(browserRes.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(await browserRes.text(), "pong-poll");

    await callTool("expose_port", { action: "close", token });
    assert.equal((await fetch(relayHttpUrl)).status, 404);
  } finally {
    await manager.dispose();
  }
});

test("tunnel subdomain naming prioritizes short hardware tags and falls back cleanly on noisy/default hostnames", () => {
  const validDnsLabelRe = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
  assert.equal(MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH, 32);

  // 1. Hardware tag extraction: Apple Silicon / Intel Mac / discrete GPUs / CPUs
  assert.equal(extractCpuTag([{ model: "Apple M1 Pro" }], "darwin"), "m1");
  assert.equal(extractCpuTag([{ model: "Apple M2" }], "darwin"), "m2");
  assert.equal(extractCpuTag([{ model: "Apple M3 Max" }], "darwin"), "m3");
  assert.equal(extractCpuTag([{ model: "Apple M4" }], "darwin"), "m4");
  assert.equal(extractCpuTag([{ model: "Intel(R) Core(TM) i9-9880H CPU @ 2.30GHz" }], "darwin"), "intel");
  assert.equal(extractCpuTag([{ model: "Intel(R) Core(TM) i7-13700H" }], "win32"), "i7");
  assert.equal(extractCpuTag([{ model: "Intel(R) Core(TM) Ultra 7 155H" }], "win32"), "ultra7");
  assert.equal(extractCpuTag([{ model: "AMD Ryzen 9 7950X 16-Core Processor" }], "linux"), "ryzen");

  assert.equal(
    extractGpuTag([
      "Intel(R) UHD Graphics",
      "OrayIddDriver Device",
      "GameViewer Virtual Display Adapter",
      "NVIDIA GeForce RTX 4060 Laptop GPU",
    ]),
    "4060"
  );
  assert.equal(extractGpuTag(["NVIDIA GeForce RTX 3090 Ti"]), "3090");
  assert.equal(extractGpuTag(["AMD Radeon RX 7900 XTX"]), "rx7900");
  assert.equal(extractGpuTag(["Intel(R) Arc(TM) A770 Graphics"]), "a770");
  assert.equal(extractGpuTag(["NVIDIA A100-SXM4-80GB"]), "a100");
  assert.equal(extractGpuTag(["Microsoft Basic Display Adapter", "Intel(R) Iris(R) Xe Graphics"]), "");

  // Preferred short hardware-based prefixes
  const macM1 = generateTunnelSubdomainPrefix({
    hostname: "tonglideMacBook-Air.local",
    platform: "darwin",
    cpus: [{ model: "Apple M1" }],
    gpuNames: [],
    randomSuffix: "a3f2",
  });
  assert.equal(macM1, "mcp-m1-a3f2");
  assert.match(macM1, validDnsLabelRe);

  const win4060 = generateTunnelSubdomainPrefix({
    hostname: "DESKTOP-9F8A7B6C",
    platform: "win32",
    cpus: [{ model: "Intel(R) Core(TM) i7-13700H" }],
    gpuNames: ["Intel(R) UHD Graphics", "NVIDIA GeForce RTX 4060 Laptop GPU"],
    randomSuffix: "k9c1",
  });
  assert.equal(win4060, "mcp-4060-k9c1");
  assert.match(win4060, validDnsLabelRe);

  const winCpuFallback = generateTunnelSubdomainPrefix({
    hostname: "DESKTOP-9F8A7B6C",
    platform: "win32",
    cpus: [{ model: "Intel(R) Core(TM) i7-13700H" }],
    gpuNames: ["Intel(R) UHD Graphics"],
    randomSuffix: "8b2d",
  });
  assert.equal(winCpuFallback, "mcp-i7-8b2d");

  const linuxRyzen = generateTunnelSubdomainPrefix({
    hostname: "ubuntu",
    platform: "linux",
    cpus: [{ model: "AMD Ryzen 7 7840HS" }],
    gpuNames: [],
    randomSuffix: "4d8e",
  });
  assert.equal(linuxRyzen, "mcp-ryzen-4d8e");

  assert.equal(
    extractHardwareTag({
      platform: "linux",
      cpus: [{ model: "QEMU Virtual CPU version 2.5+" }],
      gpuNames: [],
      detectGpu: false,
    }),
    ""
  );
  assert.deepEqual(detectLocalGpuNames({ platform: "freebsd", useCache: false }), []);
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "DESKTOP-9F8A7B6C",
      platform: "win32",
      cpus: [{ model: "Unknown Virtual CPU" }],
      detectGpu: false,
      randomSuffix: "q7m2",
    }),
    "mcp-win-q7m2"
  );

  // 2. Noisy/default/Chinese/symbol hostnames reject cleanly and fall back to platform when hardware unavailable
  for (const noisyHost of [
    "",
    "   ",
    "localhost",
    "localhost.localdomain",
    "mcp",
    "DESKTOP-9F8A7B6C",
    "LAPTOP-AB12CD34",
    "tonglideMacBook-Air.local",
    "MacBook-Pro.local",
    "同力的主力电脑",
    "张三的电脑1",
    "我的主力机a2",
    "___---!!!@@@$$$",
    "🔥🔥🔥",
    "ubuntu",
    "ip-172-31-10-5",
    "iZ2ze8a9b0cZ",
    "9f8a7b6c5d4e",
  ]) {
    assert.equal(extractCleanHostnameSlug(noisyHost), "", `expected noisy hostname to be rejected: ${noisyHost}`);
  }

  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "tonglideMacBook-Air.local",
      platform: "darwin",
      cpus: [],
      gpuNames: [],
      randomSuffix: "7b2e",
    }),
    "mcp-mac-7b2e"
  );
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "DESKTOP-9F8A7B6C",
      platform: "win32",
      cpus: [],
      gpuNames: [],
      randomSuffix: "9x4q",
    }),
    "mcp-win-9x4q"
  );
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "同力的主力电脑",
      platform: "linux",
      cpus: [],
      gpuNames: [],
      randomSuffix: "3p9x",
    }),
    "mcp-linux-3p9x"
  );
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "",
      platform: "",
      cpus: [],
      gpuNames: [],
      randomSuffix: "9j0k",
    }),
    "mcp-9j0k"
  );

  // 3. Meaningful custom hostnames are cleaned (accents, symbols, leading mcp- dedupe) and truncated <=32 cleanly
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "mcp-office-box",
      platform: "linux",
      cpus: [],
      gpuNames: [],
      randomSuffix: "4d8e",
    }),
    "mcp-office-box-4d8e"
  );
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "---Café---München___Lab---",
      platform: "linux",
      cpus: [],
      gpuNames: [],
      randomSuffix: "ab12",
    }),
    "mcp-cafe-munchen-lab-ab12"
  );

  const overlong = generateTunnelSubdomainPrefix({
    hostname: "engineering-workstation-0123456789-shenzhen-office.local",
    platform: "linux",
    cpus: [],
    gpuNames: [],
    randomSuffix: "a7f2",
  });
  assert.ok(overlong.length <= 32, `expected <=32 chars, got ${overlong.length}: ${overlong}`);
  assert.match(overlong, validDnsLabelRe);
  assert.ok(!overlong.includes("--"), `unexpected double hyphen: ${overlong}`);
  assert.ok(overlong.endsWith("-a7f2"), `random suffix must be preserved: ${overlong}`);

  // Truncation boundary landing right on a hyphen must strip the trailing hyphen cleanly
  const hyphenBoundary = generateTunnelSubdomainPrefix({
    hostname: "abcdefghijklmnopqrstuv-wxyz-0123456",
    platform: "win32",
    cpus: [],
    gpuNames: [],
    randomSuffix: "a7f2",
  });
  assert.equal(hyphenBoundary, "mcp-abcdefghijklmnopqrstuv-a7f2");
  assert.ok(hyphenBoundary.length <= 32);
  assert.ok(!hyphenBoundary.includes("--"));
  assert.ok(!hyphenBoundary.endsWith("-"));

  // 4. Manual prefix sanitization enforces <=32 chars, lowercase, [a-z0-9-], collapsed/trimmed hyphens
  assert.equal(sanitizeDnsLabel(`${"a".repeat(31)}-tail`, 32), "a".repeat(31));
  assert.equal(sanitizeTunnelSubdomainPrefix(""), "");
  assert.equal(sanitizeTunnelSubdomainPrefix("  ---My_Dev..Box---2026!!!  "), "my-dev-box-2026");
  assert.equal(sanitizeTunnelSubdomainPrefix("我的电脑🔥"), "");
  const manualLong = sanitizeCfAuthPrefixInput(`Dev_Team--${"x".repeat(30)}-end`);
  assert.ok(manualLong.length <= 32);
  assert.match(manualLong, validDnsLabelRe);
  assert.ok(!manualLong.endsWith("-"));
  assert.ok(!manualLong.includes("--"));

  // 5. Multi-device collision avoidance: repeated calls on identical hardware/hostname generate distinct suffixes
  const samples = new Set();
  for (let i = 0; i < 20; i += 1) {
    const p = generateTunnelSubdomainPrefix({
      hostname: "MacBook-Pro.local",
      platform: "darwin",
      cpus: [{ model: "Apple M3" }],
      gpuNames: [],
    });
    assert.ok(p.length <= 32);
    assert.match(p, validDnsLabelRe);
    assert.ok(p.startsWith("mcp-m3-"));
    assert.ok(!p.includes("--"));
    samples.add(p);
  }
  assert.ok(samples.size >= 18, `expected mostly unique prefixes, got ${samples.size}/20`);
});

test("RuntimeManager uses conflict-safe default CF prefix, validates manual input <=32, and preserves saved custom domains", async (t) => {
  const dir = await temporary(t);
  const freshDataDir = path.join(dir, "fresh");
  const legacyDataDir = path.join(dir, "legacy");
  await mkdir(freshDataDir, { recursive: true });
  await mkdir(legacyDataDir, { recursive: true });

  const validDnsLabelRe = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

  // 1. Fresh instance generates a stable, non-bare-mcp default prefix <=32 chars
  const freshMgr = new RuntimeManager(root, { dataDir: freshDataDir });
  t.after(() => freshMgr.dispose());
  const snap1 = freshMgr.getSnapshot();
  const snap2 = freshMgr.getSnapshot();
  assert.notEqual(snap1.settings.cfAuthPrefix, "mcp");
  assert.ok(snap1.settings.cfAuthPrefix.startsWith("mcp-"));
  assert.ok(snap1.settings.cfAuthPrefix.length <= 32);
  assert.match(snap1.settings.cfAuthPrefix, validDnsLabelRe);
  assert.equal(snap1.settings.cfAuthPrefix, snap2.settings.cfAuthPrefix);
  assert.equal(snap1.settings.defaultCfAuthPrefix, snap2.settings.defaultCfAuthPrefix);
  assert.equal(snap1.settings.cfAuthPrefixMaxLength, 32);

  // 2. First Cloudflare zone resolution binds <generated-prefix>.<zone>, not bare mcp.<zone>
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let mockZone = { id: "zone-1", name: "example.com" };
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ result: { name: mockZone.name } }),
  });
  freshMgr.readCloudflareCertMeta = () => ({
    zoneID: mockZone.id,
    accountID: "acct-1",
    apiToken: "tok-1",
  });

  const resolved = await freshMgr.resolveCloudflareZoneInfo({ force: true });
  assert.equal(resolved.zoneName, "example.com");
  assert.equal(resolved.hostname, `${snap1.settings.cfAuthPrefix}.example.com`);
  assert.notEqual(resolved.hostname, "mcp.example.com");

  // 3. Manual custom prefix input is sanitized, truncated <=32 without trailing hyphen, and rejects all-invalid input
  freshMgr.saveSettings({ cfAuthPrefix: "  My_Office--Node!!  " });
  assert.equal(freshMgr.settings.cfAuthPrefix, "my-office-node");
  assert.equal(freshMgr.settings.cfAuthHostname, "my-office-node.example.com");

  freshMgr.saveSettings({ cfAuthPrefix: `${"a".repeat(31)}-overflow-suffix` });
  assert.equal(freshMgr.settings.cfAuthPrefix, "a".repeat(31));
  assert.equal(freshMgr.settings.cfAuthHostname, `${"a".repeat(31)}.example.com`);

  assert.throws(
    () => freshMgr.saveSettings({ cfAuthPrefix: "我的中文电脑!!!" }),
    /32/
  );
  // Explicit empty string still allows binding root zone domain
  freshMgr.saveSettings({ cfAuthPrefix: "" });
  assert.equal(freshMgr.settings.cfAuthPrefix, "");
  assert.equal(freshMgr.settings.cfAuthHostname, "example.com");

  // 4. Randomizing prefix updates cfAuthPrefix and synced cfAuthHostname cleanly
  const beforeRand = freshMgr.settings.cfAuthPrefix;
  freshMgr.saveSettings({ randomizeCfAuthPrefix: true });
  const afterRand = freshMgr.settings.cfAuthPrefix;
  assert.notEqual(afterRand, beforeRand);
  assert.ok(afterRand.length <= 32);
  assert.match(afterRand, validDnsLabelRe);
  assert.equal(freshMgr.settings.cfAuthHostname, `${afterRand}.example.com`);

  // 5. Resetting settings generates a fresh conflict-safe default prefix (never bare "mcp")
  const resetSnap = freshMgr.resetSettingsToDefaults();
  assert.notEqual(resetSnap.settings.cfAuthPrefix, "mcp");
  assert.ok(resetSnap.settings.cfAuthPrefix.startsWith("mcp-"));
  assert.ok(resetSnap.settings.cfAuthPrefix.length <= 32);
  assert.match(resetSnap.settings.cfAuthPrefix, validDnsLabelRe);

  // 6. Backward compatibility: pre-existing saved custom hostname/prefix (including legacy mcp.<zone>) is never overwritten
  const legacyArtifactDir = path.join(legacyDataDir, ".mcp-artifacts");
  await mkdir(legacyArtifactDir, { recursive: true });
  await writeFile(
    path.join(legacyArtifactDir, "desktop-settings.json"),
    JSON.stringify(
      {
        cfAuthHostname: "my-custom.example.com",
        cfAuthZoneName: "example.com",
        cfAuthZoneId: "zone-1",
        cfAuthPrefix: "my-custom",
      },
      null,
      2
    ),
    "utf8"
  );

  const legacyMgr = new RuntimeManager(root, { dataDir: legacyDataDir });
  t.after(() => legacyMgr.dispose());
  assert.equal(legacyMgr.settings.cfAuthHostname, "my-custom.example.com");
  assert.equal(legacyMgr.settings.cfAuthPrefix, "my-custom");
  assert.equal(legacyMgr.getSnapshot().settings.cfAuthPrefix, "my-custom");

  // Re-authorizing the same zone must keep user's saved custom hostname intact
  legacyMgr.readCloudflareCertMeta = () => ({
    zoneID: "zone-1",
    accountID: "acct-1",
    apiToken: "tok-1",
  });
  const sameZoneRes = await legacyMgr.resolveCloudflareZoneInfo({ force: true });
  assert.equal(sameZoneRes.hostname, "my-custom.example.com");
  assert.equal(legacyMgr.settings.cfAuthHostname, "my-custom.example.com");

  // Switching to a brand-new zone composes with the user's saved prefix
  mockZone = { id: "zone-2", name: "other-zone.org" };
  legacyMgr.readCloudflareCertMeta = () => ({
    zoneID: "zone-2",
    accountID: "acct-1",
    apiToken: "tok-2",
  });
  const newZoneRes = await legacyMgr.resolveCloudflareZoneInfo({ force: true });
  assert.equal(newZoneRes.hostname, "my-custom.other-zone.org");

  // Legacy bare mcp.<zone> saved by an existing user is also preserved without forced overwrite
  const legacyMcpDir = path.join(dir, "legacy-mcp");
  const legacyMcpArtifactDir = path.join(legacyMcpDir, ".mcp-artifacts");
  await mkdir(legacyMcpArtifactDir, { recursive: true });
  await writeFile(
    path.join(legacyMcpArtifactDir, "desktop-settings.json"),
    JSON.stringify(
      {
        cfAuthHostname: "mcp.example.com",
        cfAuthZoneName: "example.com",
        cfAuthZoneId: "zone-1",
        cfAuthPrefix: "mcp",
      },
      null,
      2
    ),
    "utf8"
  );
  const legacyMcpMgr = new RuntimeManager(root, { dataDir: legacyMcpDir });
  t.after(() => legacyMcpMgr.dispose());
  assert.equal(legacyMcpMgr.settings.cfAuthHostname, "mcp.example.com");
  assert.equal(legacyMcpMgr.settings.cfAuthPrefix, "mcp");
  mockZone = { id: "zone-1", name: "example.com" };
  legacyMcpMgr.readCloudflareCertMeta = () => ({
    zoneID: "zone-1",
    accountID: "acct-1",
    apiToken: "tok-1",
  });
  const legacyMcpRes = await legacyMcpMgr.resolveCloudflareZoneInfo({ force: true });
  assert.equal(legacyMcpRes.hostname, "mcp.example.com");
  assert.equal(legacyMcpMgr.settings.cfAuthHostname, "mcp.example.com");
});
