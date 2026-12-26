import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  SUPPORTED_LOCALE_CODES,
  getTypedUiCopy,
  scanUiSourceForI18nViolations,
} from "../../client-core/dist/i18n/runtime.js";
import {
  filterWsUpgradeResponseHeaders,
  resolveStaticTarget,
  sanitizeWsTargetPath,
  scrubJsonValue,
  scrubStringSecrets,
  scrubWsTextPayload,
  startProxyServer,
  validateLocalRequest,
} from "../scripts/preview-live.mjs";
import {
  needsAuthenticatedImageFetch,
  resolveBackendUrl,
  safeBrowserUrl,
  safeImageUrl,
  safeLinkUrl,
} from "../src/lib/url-safety.ts";
import {
  checkNativeAppUpdate,
  consumeNativeRoute,
  consumeNativeShare,
  downloadViaNative,
  getNativeAppVersion,
  getNativeUpdateState,
  getStandaloneNodeStatus,
  hasOpenBackOverlay,
  isEmbeddedAndroidShell,
  listMobileDevices,
  openNativeConnectScreen,
  parseRouteFromPathname,
  persistRenewedToken,
  popTopBackOverlay,
  pushBackOverlay,
  readActiveMobileDevice,
  resolveEndpointCandidates,
  runNativeBackPriorityStack,
  selectMobileDevice,
  startNativeAppUpdate,
  syncNativeTheme,
} from "../src/lib/mobile-shell.ts";
import { resolveAndroidUiMode, syncAndroidAssets } from "../../../scripts/sync-android-assets.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function httpGetRaw({ host = "127.0.0.1", port, path: reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host, port, path: reqPath, method: "GET", headers, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function rawUpgradeAttempt({ port, reqPath, headers }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let innerTimer = null;
    const sock = net.connect(port, "127.0.0.1", () => {
      const lines = [`GET ${reqPath} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`${k}: ${v}`);
      }
      lines.push("", "");
      sock.write(lines.join("\r\n"));
    });
    let data = Buffer.alloc(0);
    const cleanup = () => {
      clearTimeout(timer);
      if (innerTimer) clearTimeout(innerTimer);
    };
    const finish = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      resolve(val);
    };
    const timer = setTimeout(() => finish(data), 1000);
    timer.unref?.();
    sock.on("data", (c) => {
      data = Buffer.concat([data, c]);
      if (data.length > 0 && data.toString("latin1").includes("\r\n\r\n")) {
        if (/^HTTP\/1\.1 101/i.test(data.toString("latin1"))) {
          if (!innerTimer) {
            innerTimer = setTimeout(() => finish(data), 120);
            innerTimer.unref?.();
          }
        } else {
          finish(data);
        }
      }
    });
    sock.on("close", () => finish(data));
    sock.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(err);
    });
  });
}

function buildUnmaskedTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const hdr = Buffer.allocUnsafe(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

test("Orca CSS tokens preserve MIT attribution and exact palette values", () => {
  const css = fs.readFileSync(path.join(pkgRoot, "src/styles/orca-tokens.css"), "utf8");
  assert.match(css, /Copyright \(c\) 2026 Lovecast Inc\./);
  assert.match(css, /stablyai\/orca/);
  for (const token of [
    "#2a2a2a",
    "#0a0a0a",
    "#171717",
    "#f5f5f5",
    "#ffffff",
    "--shell-frame",
    "--chat-user-surface",
    "--chat-composer-surface",
  ]) {
    assert.ok(css.includes(token), `Missing Orca token ${token}`);
  }
});

test("THIRD_PARTY_NOTICES.md covers both Orca MIT and Vercel Geist OFL-1.1", () => {
  const notices = fs.readFileSync(path.join(pkgRoot, "THIRD_PARTY_NOTICES.md"), "utf8");
  assert.match(notices, /stablyai\/orca/);
  assert.match(notices, /Copyright \(c\) 2026 Lovecast Inc\./);
  assert.match(notices, /Geist/);
  assert.match(notices, /SIL Open Font License/);
  assert.match(notices, /Vercel/);
  assert.match(notices, /Reserved Font Name/);
  assert.match(notices, /null and void/);
  assert.match(notices, /may be bundled,\s+redistributed and\/or sold with any software/);
  assert.match(notices, /OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT/);
});

test("All 9 locales load cleanly with typed copy", () => {
  assert.equal(SUPPORTED_LOCALE_CODES.length, 9);
  for (const code of SUPPORTED_LOCALE_CODES) {
    const copy = getTypedUiCopy(code);
    assert.equal(copy.langCode, code);
    assert.ok(copy.workbench.rooms.tabMessages.length > 0);
    assert.ok(copy.desktop.nav.settingsRail.length > 0);
  }
});

test("Zero i18n violations across packages/unified-ui/src", () => {
  const files = walkFiles(path.join(pkgRoot, "src"));
  assert.ok(files.length >= 10);
  const violations = [];
  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    const rel = path.relative(pkgRoot, file).replace(/\\/g, "/");
    if (typeof scanUiSourceForI18nViolations === "function") {
      const hits = scanUiSourceForI18nViolations(content, rel);
      for (const h of hits) violations.push({ file: rel, ...h });
    }
    assert.ok(!/\bisZh\s*\?/.test(content), `Binary isZh ternary forbidden in ${rel}`);
    assert.ok(!/locale\s*===\s*["']zh["']/.test(content), `Binary locale ternary forbidden in ${rel}`);
  }
  assert.equal(violations.length, 0, JSON.stringify(violations, null, 2));
});

test("preview-live secret scrubber strips all sensitive fields and tokens", () => {
  const raw = {
    secretKey: "super-secret-value",
    persistedSecretKey: "abc123",
    token: "tok-1",
    shareToken: "st-2",
    inviteToken: "it-3",
    accessToken: "at-4",
    refreshToken: "rt-5",
    password: "pw-6",
    apiKey: "ak-7",
    shareUri: "localmcp://share?token=sh-8",
    url: "https://example.test/mcp?secret-key=hello#k=world",
    note: "token lmcp_ui_v3.payload.sig and Bearer abcdefghijklmno",
    nested: { peerToken: "xyz", renewedToken: "rn-9" },
    safeTitle: "Orca Unified UI",
  };
  const clean = scrubJsonValue(raw);
  for (const key of [
    "secretKey",
    "persistedSecretKey",
    "token",
    "shareToken",
    "inviteToken",
    "accessToken",
    "refreshToken",
    "password",
    "apiKey",
    "shareUri",
  ]) {
    assert.equal(clean[key], "[REDACTED]", `${key} must be redacted`);
  }
  assert.equal(clean.nested.peerToken, "[REDACTED]");
  assert.equal(clean.nested.renewedToken, "[REDACTED]");
  assert.equal(clean.safeTitle, "Orca Unified UI");
  const serialized = JSON.stringify(clean);
  for (const leak of ["super-secret-value", "tok-1", "st-2", "it-3", "at-4", "rt-5", "pw-6", "ak-7", "sh-8", "rn-9", "lmcp_ui_v3.payload"]) {
    assert.ok(!serialized.includes(leak), `Leaked ${leak}`);
  }
  assert.ok(!scrubStringSecrets("?secret-key=abc&ok=1").includes("abc"));
});

test("preview-live validates Host/Origin/Sec-Fetch-Site and sanitizes WS paths/headers", () => {
  assert.equal(validateLocalRequest({ headers: { host: "127.0.0.1:24988", origin: "http://127.0.0.1:24988" } }, 24988).ok, true);
  assert.equal(validateLocalRequest({ headers: { host: "evil.com:24988" } }, 24988).ok, false);
  assert.equal(validateLocalRequest({ headers: { host: "127.0.0.1:24988", origin: "https://evil.com" } }, 24988).ok, false);
  assert.equal(validateLocalRequest({ headers: { host: "127.0.0.1:24988", "sec-fetch-site": "cross-site" } }, 24988).ok, false);
  assert.equal(
    sanitizeWsTargetPath("/api/ui/ws?sessionId=s1&clientId=c1&ticket=proxy-managed&secret-key=boom"),
    "/api/ui/ws?sessionId=s1&clientId=c1"
  );
  const filtered = filterWsUpgradeResponseHeaders(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nSet-Cookie: sid=abc\r\nX-LocalMCP-Renewed-Token: secret\r\nSec-WebSocket-Accept: xyz"
  );
  assert.ok(!/set-cookie/i.test(filtered));
  assert.ok(!/x-localmcp-renewed-token/i.test(filtered));
  assert.ok(/Sec-WebSocket-Accept: xyz/i.test(filtered));
});

test("preview-live static path resolver prevents traversal and malformed encoding", () => {
  const base = path.join(os.tmpdir(), "lmcp-dist-test");
  assert.equal(resolveStaticTarget(base, "/%E0%A4%A").status, 400);
  assert.equal(resolveStaticTarget(base, "/../package.json").status, 403);
  assert.equal(resolveStaticTarget(base, "/../../etc/passwd").status, 403);
  assert.equal(resolveStaticTarget(base, "/index.html").status, 200);
});

test("preview-live HTTP + WS integration blocks CSRF/CSWSH and scrubs leaks", async () => {
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-ui-dist-"));
  fs.writeFileSync(path.join(tmpDist, "index.html"), "<!doctype html><html>ok</html>", "utf8");
  let upstreamSawWsPath = "";
  let upstreamWsHits = 0;
  const upstreamSockets = new Set();

  const upstream = http.createServer((req, res) => {
    if (req.url === "/api/ui/bootstrap") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": "lmcp_session=should_strip",
        "X-LocalMCP-Renewed-Token": "should_strip_renew",
        Location: "/ok?token=leakloc",
      });
      res.end(JSON.stringify({ ok: true, token: "leak-tok", shareUri: "localmcp://x?token=leak-uri", safe: 1 }));
      return;
    }
    if (req.url === "/api/ui/plain") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Bearer supersecretbearertoken123");
      return;
    }
    if (req.url === "/api/ui/html") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<a href='https://x.test?secret-key=htmlleak'>x</a>");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  upstream.on("upgrade", (req, socket) => {
    upstreamSockets.add(socket);
    socket.on("close", () => upstreamSockets.delete(socket));
    upstreamWsHits += 1;
    upstreamSawWsPath = req.url || "";
    const key = String(req.headers["sec-websocket-key"] || "");
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC5B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "Set-Cookie: ws_cookie=nope",
        "X-LocalMCP-Renewed-Token: ws_renew_secret",
        "",
        "",
      ].join("\r\n")
    );
    socket.write(
      buildUnmaskedTextFrame(
        JSON.stringify({ type: "connected", renewedToken: "leak_in_ws_frame", expiresAt: 1999999999, safe: "hello" })
      )
    );
  });

  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const proxy = startProxyServer({
    distDir: tmpDist,
    upstreamHost: "127.0.0.1",
    upstreamPort: upPort,
    getBearerToken: async () => "mock-owner-bearer",
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const pxPort = proxy.address().port;

  try {
    const evilOrigin = await httpGetRaw({
      port: pxPort,
      path: "/api/ui/bootstrap",
      headers: { Host: `127.0.0.1:${pxPort}`, Origin: "https://evil.com" },
    });
    assert.equal(evilOrigin.status, 403);

    const badHost = await httpGetRaw({
      port: pxPort,
      path: "/api/ui/bootstrap",
      headers: { Host: `evil.com:${pxPort}` },
    });
    assert.equal(badHost.status, 403);

    const crossSite = await httpGetRaw({
      port: pxPort,
      path: "/api/ui/bootstrap",
      headers: { Host: `127.0.0.1:${pxPort}`, "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(crossSite.status, 403);

    const okJson = await httpGetRaw({
      port: pxPort,
      path: "/api/ui/bootstrap",
      headers: { Host: `127.0.0.1:${pxPort}`, Origin: `http://127.0.0.1:${pxPort}` },
    });
    assert.equal(okJson.status, 200);
    assert.equal(okJson.headers["set-cookie"], undefined);
    assert.equal(okJson.headers["x-localmcp-renewed-token"], undefined);
    assert.ok(!String(okJson.headers.location || "").includes("leakloc"));
    assert.ok(!okJson.body.includes("leak-tok"));
    assert.ok(!okJson.body.includes("leak-uri"));
    assert.equal(JSON.parse(okJson.body).safe, 1);

    const okPlain = await httpGetRaw({
      port: pxPort,
      path: "/api/ui/plain",
      headers: { Host: `127.0.0.1:${pxPort}` },
    });
    assert.ok(!okPlain.body.includes("supersecretbearertoken123"));

    const okHtml = await httpGetRaw({
      port: pxPort,
      path: "/api/ui/html",
      headers: { Host: `127.0.0.1:${pxPort}` },
    });
    assert.ok(!okHtml.body.includes("htmlleak"));

    const badStatic = await httpGetRaw({
      port: pxPort,
      path: "/%E0%A4%A",
      headers: { Host: `127.0.0.1:${pxPort}` },
    });
    assert.equal(badStatic.status, 400);

    const traversal = await httpGetRaw({
      port: pxPort,
      path: "/../package.json",
      headers: { Host: `127.0.0.1:${pxPort}` },
    });
    assert.equal(traversal.status, 403);

    const evilWs = await rawUpgradeAttempt({
      port: pxPort,
      reqPath: "/api/ui/ws?sessionId=s1&ticket=proxy-managed",
      headers: {
        Host: `127.0.0.1:${pxPort}`,
        Origin: "https://evil.com",
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
      },
    });
    assert.match(evilWs.toString("latin1"), /403 Forbidden/);
    assert.equal(upstreamWsHits, 0);

    const okWs = await rawUpgradeAttempt({
      port: pxPort,
      reqPath: "/api/ui/ws?sessionId=s42&clientId=c9&ticket=proxy-managed",
      headers: {
        Host: `127.0.0.1:${pxPort}`,
        Origin: `http://127.0.0.1:${pxPort}`,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
      },
    });
    const wsUnitParsed = JSON.parse(
      scrubWsTextPayload(JSON.stringify({ type: "connected", renewedToken: "tok", expiresAt: 12345, safe: "ok" }))
    );
    assert.equal("renewedToken" in wsUnitParsed, false);
    assert.equal("expiresAt" in wsUnitParsed, false);
    assert.equal(wsUnitParsed.safe, "ok");

    const okWsText = okWs.toString("utf8");
    assert.match(okWsText, /HTTP\/1\.1 101/);
    assert.ok(!/set-cookie/i.test(okWsText));
    assert.ok(!/ws_renew_secret/i.test(okWsText));
    assert.ok(!okWsText.includes("leak_in_ws_frame"));
    const headerEnd = okWs.indexOf("\r\n\r\n");
    assert.ok(headerEnd >= 0);
    const frameBuf = okWs.subarray(headerEnd + 4);
    assert.ok(frameBuf.length >= 2);
    const payloadLenByte = frameBuf[1] & 0x7f;
    const payloadStart = payloadLenByte === 126 ? 4 : payloadLenByte === 127 ? 10 : 2;
    const payloadLen = payloadLenByte === 126 ? frameBuf.readUInt16BE(2) : payloadLenByte;
    const parsedWsFrame = JSON.parse(frameBuf.subarray(payloadStart, payloadStart + payloadLen).toString("utf8"));
    assert.equal("renewedToken" in parsedWsFrame, false);
    assert.equal("expiresAt" in parsedWsFrame, false);
    assert.equal(parsedWsFrame.safe, "hello");
    assert.equal(upstreamSawWsPath, "/api/ui/ws?sessionId=s42&clientId=c9");
  } finally {
    for (const s of upstreamSockets) {
      try {
        s.destroy();
      } catch {}
    }
    upstreamSockets.clear();
    proxy.closeAllConnections?.();
    upstream.closeAllConnections?.();
    await Promise.all([
      new Promise((r) => proxy.close(r)),
      new Promise((r) => upstream.close(r)),
    ]);
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }
});

test("URL safety guards block javascript:, data:, vbscript: and protocol-relative URIs", () => {
  assert.equal(safeLinkUrl("javascript:alert(1)"), "");
  assert.equal(safeLinkUrl("data:text/html,<script>alert(1)</script>"), "");
  assert.equal(safeLinkUrl("vbscript:msgbox(1)"), "");
  assert.equal(safeLinkUrl("https://example.com/doc"), "https://example.com/doc");
  assert.equal(safeLinkUrl("mailto:test@example.com"), "mailto:test@example.com");

  assert.equal(safeImageUrl("javascript:alert(1)"), "");
  assert.equal(safeImageUrl("data:image/svg+xml,<svg onload=alert(1)>"), "");
  assert.equal(safeImageUrl("//evil.com/x.png"), "");
  assert.equal(safeImageUrl("/api/ui/workspace/file?path=a.png"), "/api/ui/workspace/file?path=a.png");
  assert.equal(safeImageUrl("https://cdn.example.com/a.png"), "https://cdn.example.com/a.png");

  assert.equal(safeBrowserUrl("javascript:alert(1)"), "");
  assert.equal(safeBrowserUrl("data:text/html,hi"), "");
  assert.equal(safeBrowserUrl("http://127.0.0.1:3000/"), "http://127.0.0.1:3000/");

  // Cross-origin relative backend URL resolution for embedded Android shell
  assert.equal(
    resolveBackendUrl("/api/ui/attachments/file?id=att1", "http://192.168.1.50:24892", "https://appassets.androidplatform.net"),
    "http://192.168.1.50:24892/api/ui/attachments/file?id=att1"
  );
  assert.equal(
    safeImageUrl("/api/ui/bots/bot_1/avatar", "https://pc.example.com", "https://appassets.androidplatform.net"),
    "https://pc.example.com/api/ui/bots/bot_1/avatar"
  );
  assert.equal(
    safeLinkUrl("/f/share123", "https://pc.example.com", "https://appassets.androidplatform.net"),
    "https://pc.example.com/f/share123"
  );
  assert.equal(
    safeImageUrl("/api/ui/workspace/file-raw?path=a.png", "http://127.0.0.1:24892", "http://127.0.0.1:24892"),
    "/api/ui/workspace/file-raw?path=a.png"
  );
  assert.equal(
    safeImageUrl("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  );
  assert.equal(safeImageUrl("vbscript:msgbox(1)", "http://192.168.1.50:24892"), "");
  assert.equal(safeImageUrl("//192.168.1.50:24892/api/ui/x.png", "http://192.168.1.50:24892"), "");

  assert.equal(
    needsAuthenticatedImageFetch("http://192.168.1.50:24892/api/ui/bots/b1/avatar", "http://192.168.1.50:24892", true),
    true
  );
  assert.equal(
    needsAuthenticatedImageFetch("https://cdn.example.com/public.png", "http://192.168.1.50:24892", true),
    false
  );
  assert.equal(
    needsAuthenticatedImageFetch("http://127.0.0.1:24892/api/ui/bots/b1/avatar", "http://127.0.0.1:24892", false),
    false
  );
});

test("mobile-shell bridge contract, endpoint candidates deduplication, and theme/token/share/route helpers", () => {
  assert.equal(isEmbeddedAndroidShell(null), false);
  assert.equal(
    isEmbeddedAndroidShell({ location: { hostname: "localhost" }, mcpMobile: {} }),
    false
  );
  assert.equal(
    isEmbeddedAndroidShell({ location: { hostname: "appassets.androidplatform.net" }, mcpMobile: null }),
    false
  );
  assert.equal(
    isEmbeddedAndroidShell({ location: { hostname: "APPASSETS.ANDROIDPLATFORM.NET" }, mcpMobile: {} }),
    true
  );

  assert.deepEqual(
    resolveEndpointCandidates({
      lastWorkingOrigin: "http://192.168.1.10:24892/",
      origin: "https://tunnel.example.com",
      lanCandidates: ["http://192.168.1.10:24892", "http://10.0.0.8:24892"],
      publicUrl: "https://tunnel.example.com/",
    }),
    [
      "http://192.168.1.10:24892",
      "https://tunnel.example.com",
      "http://10.0.0.8:24892",
    ]
  );

  const calls = [];
  const mockWin = {
    location: {
      hostname: "appassets.androidplatform.net",
      pathname: "/remote/chat/dev_1/codex/session/sess_9",
      search: "",
      assign: (u) => calls.push(["assign", u]),
    },
    mcpMobile: {
      getActiveDeviceJson: () =>
        JSON.stringify({
          deviceId: "dev_1",
          alias: "Studio Workstation",
          origin: "http://192.168.1.20:24892",
          lastWorkingOrigin: "http://127.0.0.1:24997",
          token: "tok_abc",
          peerToken: "peer_xyz",
        }),
      listDevicesJson: () =>
        JSON.stringify([
          {
            deviceId: "dev_1",
            alias: "Studio Workstation",
            origin: "http://192.168.1.20:24892",
            token: "tok_abc",
          },
          {
            deviceId: "dev_2",
            alias: "MacBook",
            origin: "https://mac.example.com",
            token: "tok_def",
          },
        ]),
      selectDevice: (id, origin) => {
        calls.push(["selectDevice", id, origin]);
        return true;
      },
      openConnectScreen: (reason) => calls.push(["openConnectScreen", reason]),
      syncTheme: (mode, isDark, hex) => calls.push(["syncTheme", mode, isDark, hex]),
      onTokenRenewedForDevice: (id, tok, exp) => {
        calls.push(["renewForDevice", id, tok, exp]);
        return true;
      },
      downloadUrl: (url, name, mime) => {
        calls.push(["downloadUrl", url, name, mime]);
        return true;
      },
      consumePendingNativeShareJson: () =>
        JSON.stringify({
          batchId: "abcd1234abcd1234",
          files: [{ name: "shot.png", mimeType: "image/png", size: 512, shareUrl: "https://appassets.androidplatform.net/__lmcp_share/abcd1234abcd1234/0_shot.png" }],
          texts: ["Hello from Android Share"],
        }),
      consumePendingRouteJson: () => "",
      getAppVersion: () => "0.3.1-beta.36",
      getAppUpdateStateJson: () => JSON.stringify({ status: "available", latestVersionName: "0.3.1-beta.37" }),
      checkForAppUpdate: (manual) => calls.push(["checkUpdate", manual]),
      startAppUpdate: () => calls.push(["startUpdate"]),
      getStandaloneNodeStatusJson: () => JSON.stringify({ running: true, port: 35100 }),
    },
  };

  const active = readActiveMobileDevice(mockWin);
  assert.equal(active?.deviceId, "dev_1");
  assert.equal(active?.lastWorkingOrigin, "http://127.0.0.1:24997");
  assert.equal(listMobileDevices(mockWin).length, 2);
  assert.equal(selectMobileDevice("dev_2", "https://mac.example.com/", mockWin), true);
  openNativeConnectScreen("initial_pair", mockWin);
  syncNativeTheme("dark", true, mockWin);
  syncNativeTheme("light", false, mockWin);
  assert.equal(persistRenewedToken("dev_1", "renewed_tok_99", 1800000000, mockWin), true);
  assert.equal(downloadViaNative("http://127.0.0.1:24997/f/1", "a.zip", "application/zip", mockWin), true);

  const share = consumeNativeShare(mockWin);
  assert.equal(share?.batchId, "abcd1234abcd1234");
  assert.equal(share?.files.length, 1);
  assert.deepEqual(share?.texts, ["Hello from Android Share"]);

  const route = consumeNativeRoute(mockWin);
  assert.deepEqual(route, {
    deviceId: "dev_1",
    engine: "codex",
    sessionId: "sess_9",
    path: "/remote/chat/dev_1/codex/session/sess_9",
  });
  assert.deepEqual(parseRouteFromPathname("/remote/chat", "?session=claude%3As1"), {
    deviceId: "",
    engine: "",
    sessionId: "claude:s1",
    path: "/remote/chat",
  });

  assert.equal(getNativeAppVersion(mockWin), "0.3.1-beta.36");
  assert.equal(getNativeUpdateState(mockWin)?.latestVersionName, "0.3.1-beta.37");
  checkNativeAppUpdate(true, mockWin);
  startNativeAppUpdate(mockWin);
  assert.equal(getStandaloneNodeStatus(mockWin)?.running, true);

  assert.deepEqual(calls, [
    ["selectDevice", "dev_2", "https://mac.example.com"],
    ["openConnectScreen", "initial_pair"],
    ["syncTheme", "dark", true, "#151515"],
    ["syncTheme", "light", false, "#FFFFFF"],
    ["renewForDevice", "dev_1", "renewed_tok_99", 1800000000],
    ["downloadUrl", "http://127.0.0.1:24997/f/1", "a.zip", "application/zip"],
    ["checkUpdate", true],
    ["startUpdate"],
  ]);
});

test("Hardware back stack enforces strict 6-level priority and LIFO overlay dismissal", () => {
  const closedOrder = [];
  const disposeA = pushBackOverlay(() => closedOrder.push("modalA"));
  const disposeB = pushBackOverlay(() => closedOrder.push("sheetB"));
  assert.equal(hasOpenBackOverlay(), true);

  const trace = [];
  const actions = {
    closeTopOverlay: () => {
      popTopBackOverlay();
      trace.push("overlay");
    },
    closeSettingsSubpage: () => trace.push("settings_subpage"),
    closeWorkbench: () => trace.push("workbench"),
    closeMobileChat: () => trace.push("mobile_chat"),
    goMessagesTab: () => trace.push("go_messages"),
  };

  // Level 1: LIFO overlays win even when settings subpage, workbench, and chat are all open
  assert.equal(
    runNativeBackPriorityStack(
      {
        hasOpenOverlay: hasOpenBackOverlay(),
        activeNav: "settings",
        settingsSubpageOpen: true,
        isMobile: true,
        workbenchOpen: true,
        mobileChatOpen: true,
      },
      actions
    ),
    true
  );
  assert.deepEqual(closedOrder, ["sheetB"]);

  assert.equal(
    runNativeBackPriorityStack(
      {
        hasOpenOverlay: hasOpenBackOverlay(),
        activeNav: "settings",
        settingsSubpageOpen: true,
        isMobile: true,
        workbenchOpen: true,
        mobileChatOpen: true,
      },
      actions
    ),
    true
  );
  assert.deepEqual(closedOrder, ["sheetB", "modalA"]);
  assert.equal(hasOpenBackOverlay(), false);
  disposeA();
  disposeB();

  // Level 2: Settings secondary subpage -> primary settings list
  assert.equal(
    runNativeBackPriorityStack(
      {
        hasOpenOverlay: false,
        activeNav: "settings",
        settingsSubpageOpen: true,
        isMobile: true,
        workbenchOpen: true,
        mobileChatOpen: true,
      },
      actions
    ),
    true
  );

  // Level 3: Mobile Workbench drawer closes before exiting mobile chat
  assert.equal(
    runNativeBackPriorityStack(
      {
        hasOpenOverlay: false,
        activeNav: "messages",
        settingsSubpageOpen: false,
        isMobile: true,
        workbenchOpen: true,
        mobileChatOpen: true,
      },
      actions
    ),
    true
  );

  // Level 4: Mobile chat detail returns to messages list
  assert.equal(
    runNativeBackPriorityStack(
      {
        hasOpenOverlay: false,
        activeNav: "messages",
        settingsSubpageOpen: false,
        isMobile: true,
        workbenchOpen: false,
        mobileChatOpen: true,
      },
      actions
    ),
    true
  );

  // Level 5: Non-messages tab returns to messages tab
  assert.equal(
    runNativeBackPriorityStack(
      {
        hasOpenOverlay: false,
        activeNav: "connect",
        settingsSubpageOpen: false,
        isMobile: true,
        workbenchOpen: false,
        mobileChatOpen: false,
      },
      actions
    ),
    true
  );

  // Level 6: Already at messages list root -> returns false for native double-tap exit prompt
  assert.equal(
    runNativeBackPriorityStack(
      {
        hasOpenOverlay: false,
        activeNav: "messages",
        settingsSubpageOpen: false,
        isMobile: true,
        workbenchOpen: false,
        mobileChatOpen: false,
      },
      actions
    ),
    false
  );

  assert.deepEqual(trace, [
    "overlay",
    "overlay",
    "settings_subpage",
    "workbench",
    "mobile_chat",
    "go_messages",
  ]);
});

test("sync-android-assets.mjs --ui unified packages unified-ui dist + connect.html + static dependencies in temp root", async () => {
  assert.equal(resolveAndroidUiMode(["--ui", "unified"], {}), "unified");
  assert.equal(resolveAndroidUiMode(["--ui=unified"], {}), "unified");
  assert.equal(resolveAndroidUiMode([], { LOCALMCP_ANDROID_UI: "unified" }), "unified");
  assert.equal(resolveAndroidUiMode([], {}), "legacy");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-sync-unified-test-"));
  try {
    const unifiedDist = path.join(tmpRoot, "packages", "unified-ui", "dist");
    const publicDir = path.join(tmpRoot, "src", "ui", "public");
    const shellDir = path.join(tmpRoot, "android", "shell-src");
    fs.mkdirSync(path.join(unifiedDist, "assets"), { recursive: true });
    fs.mkdirSync(path.join(publicDir, "fonts"), { recursive: true });
    fs.mkdirSync(shellDir, { recursive: true });

    fs.writeFileSync(
      path.join(unifiedDist, "index.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="./assets/index-abc.css"><script type="module" src="./assets/index-abc.js"></script></head><body><div id="root"></div></body></html>',
      "utf8"
    );
    fs.writeFileSync(path.join(unifiedDist, "assets", "index-abc.js"), "console.log('unified');", "utf8");
    fs.writeFileSync(path.join(unifiedDist, "assets", "index-abc.css"), "body{background:#151515}", "utf8");
    fs.writeFileSync(path.join(unifiedDist, "assets", "Geist-Variable.woff2"), "geist-font", "utf8");

    fs.writeFileSync(
      path.join(shellDir, "connect.html"),
      '<!doctype html>\n<html>\n  <head><script src="/assets/theme-init.js"></script></head>\n  <body>Connect</body>\n</html>\n',
      "utf8"
    );
    for (const rel of [
      "theme-init.js",
      "fonts/chakra-petch-500.woff2",
      "fonts/chakra-petch-600.woff2",
      "fonts/chakra-petch-700.woff2",
      "icon.svg",
      "favicon.png",
      "favicon.ico",
    ]) {
      fs.writeFileSync(path.join(publicDir, rel), `static:${rel}`, "utf8");
    }

    const res = await syncAndroidAssets({
      rootDir: tmpRoot,
      autoBuild: false,
      silent: true,
      uiMode: "unified",
    });

    assert.equal(res.uiMode, "unified");
    const outWeb = path.join(tmpRoot, "android", "app", "src", "main", "assets", "web");
    const stagedIndex = fs.readFileSync(path.join(outWeb, "index.html"), "utf8");
    assert.ok(stagedIndex.includes('href="/assets/index-abc.css"'));
    assert.ok(stagedIndex.includes('src="/assets/index-abc.js"'));
    assert.ok(!stagedIndex.includes("./assets/"));
    assert.ok(fs.existsSync(path.join(outWeb, "connect.html")));
    assert.equal(fs.readFileSync(path.join(outWeb, "assets", "index-abc.js"), "utf8"), "console.log('unified');");
    assert.equal(fs.readFileSync(path.join(outWeb, "assets", "Geist-Variable.woff2"), "utf8"), "geist-font");
    assert.equal(fs.readFileSync(path.join(outWeb, "assets", "theme-init.js"), "utf8"), "static:theme-init.js");
    assert.equal(fs.readFileSync(path.join(outWeb, "assets", "fonts", "chakra-petch-600.woff2"), "utf8"), "static:fonts/chakra-petch-600.woff2");
    assert.equal(fs.readFileSync(path.join(outWeb, "assets", "icon.svg"), "utf8"), "static:icon.svg");
    assert.equal(fs.readFileSync(path.join(outWeb, "assets", "favicon.png"), "utf8"), "static:favicon.png");
    assert.equal(fs.readFileSync(path.join(outWeb, "assets", "favicon.ico"), "utf8"), "static:favicon.ico");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Core backend payload contracts match src/ui/api.js and legacy routes are gone", () => {
  const store = fs.readFileSync(path.join(pkgRoot, "src/state/store.tsx"), "utf8");
  const envModal = fs.readFileSync(path.join(pkgRoot, "src/components/composer/EnvSecretModal.tsx"), "utf8");
  const modals = fs.readFileSync(path.join(pkgRoot, "src/components/modals/CoreModals.tsx"), "utf8");
  const wb = fs.readFileSync(path.join(pkgRoot, "src/components/workbench/WorkbenchPane.tsx"), "utf8");
  const comp = fs.readFileSync(path.join(pkgRoot, "src/components/composer/OrcaComposer.tsx"), "utf8");
  const contacts = fs.readFileSync(path.join(pkgRoot, "src/components/views/ContactsView.tsx"), "utf8");
  const settings = fs.readFileSync(path.join(pkgRoot, "src/components/views/SettingsView.tsx"), "utf8");
  const connect = fs.readFileSync(path.join(pkgRoot, "src/components/views/ConnectDevicesView.tsx"), "utf8");

  assert.match(store, /prompt:\s*clean/);
  assert.match(store, /\/api\/ui\/sessions\/create/);
  assert.match(store, /selectedOptions/);
  assert.match(store, /freeText/);
  assert.match(store, /\/api\/ui\/skills"/);
  assert.ok(!store.includes("/api/ui/skills-catalog"));
  assert.match(store, /\/api\/ui\/shared-bot-contacts/);
  assert.match(store, /d\.path\s*\?\s*String\(d\.path\)\s*:\s*f\.absPath/);
  assert.match(store, /payload\.scope\s*\?\?/);
  assert.match(store, /updateSubscription/);

  assert.match(envModal, /JSON\.stringify\(\{\s*cwd,\s*items:\s*clean\s*\}\)/);
  assert.match(modals, /\/api\/ui\/shares"/);
  assert.ok(!modals.includes("/api/ui/sessions/share"));
  assert.match(modals, /res\.data\.share\?\.url/);

  assert.match(wb, /activeTab\.absPath\s*\|\|\s*activeTab\.path/);
  assert.match(wb, /res\.data\.shell\?\.id/);
  assert.match(wb, /data:\s*`\$\{text\}\\n`/);
  assert.match(wb, /res\.data\.chunks/);
  assert.match(wb, /latestSeq/);
  assert.ok(!wb.includes("allow-scripts allow-same-origin"));

  assert.match(comp, /\/api\/ui\/attachments\/upload/);
  assert.ok(!comp.includes("/api/ui/sessions/model"));
  assert.ok(!comp.includes('"/api/ui/attachments"'));
  assert.match(comp, /GET|\/api\/ui\/sessions\/permission-mode/);
  assert.match(comp, /usageRec\?\.contextTokens/);

  assert.match(contacts, /\/documents`/);
  assert.match(contacts, /\/shares`/);
  assert.match(contacts, /\/api\/ui\/bots\/import\/sources/);
  assert.match(contacts, /\/api\/ui\/engines\/stop/);

  assert.match(settings, /\/api\/ui\/preferences/);
  assert.ok(!settings.includes("/api/ui/settings"));
  assert.match(connect, /\/api\/ui\/endpoints/);

  // Android embedded WebView CORS preflight contract: cross-origin Bearer fetches MUST use credentials: "omit" and redirect: "error"
  const authImg = fs.readFileSync(path.join(pkgRoot, "src/components/common/AuthImage.tsx"), "utf8");
  const appShell = fs.readFileSync(path.join(pkgRoot, "src/components/shell/AppShell.tsx"), "utf8");
  assert.match(store, /isAndroidShell\s*\?\s*\{\s*\.\.\.init,\s*credentials:\s*"omit",\s*redirect:\s*"error"\s*\}/);
  assert.match(store, /credentials:\s*isAndroidShell\s*\?\s*"omit"\s*:\s*"include"/);
  assert.match(store, /redirect:\s*isAndroidShell\s*\?\s*"error"\s*:\s*"follow"/);
  assert.match(store, /window\.history\.replaceState\(null,\s*"",\s*"\/remote\/chat"\)/);
  assert.match(store, /const prevDeviceId = activeMobileDeviceRef\.current\?\.deviceId;\s*const \{ active \} = syncMobileDeviceSnapshot\(\);\s*if \(active && active\.deviceId !== prevDeviceId\)/);
  assert.match(store, /skipNextOriginEffectForRef\.current = candidateOrigin;/);
  assert.match(authImg, /credentials:\s*isCrossOrigin\s*\?\s*"omit"\s*:\s*"include"/);
  assert.match(authImg, /redirect:\s*"error"/);
  assert.match(authImg, /setBlobUrl\(""\);/);
  assert.match(authImg, /\}, \[api, isCrossOrigin, requiresAuth, resolvedSrc\]\);/);
  assert.match(appShell, /if \(app\.authRequired\) return false;/);
  assert.match(appShell, /mobileChatOpen:\s*app\.mobileChatOpen && Boolean\(app\.activeSessionId\)/);
});
