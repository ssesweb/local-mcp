import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { signUiSessionToken } from "../../../src/core/auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIST_DIR = path.resolve(__dirname, "../dist");

const DEFAULT_LISTEN_HOST = "127.0.0.1";
const DEFAULT_LISTEN_PORT = Number(process.env.PREVIEW_PORT || 24988);
const DEFAULT_UPSTREAM_HOST = process.env.UPSTREAM_HOST || "127.0.0.1";
const DEFAULT_UPSTREAM_PORT = Number(process.env.UPSTREAM_PORT || 24892);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon",
};

const SENSITIVE_FIELD_RE =
  /^(?:secretKey|persistedSecretKey|outboundToken|inboundToken|peerToken|renewedToken|bearerToken|csrfToken|sessionToken|rawSecret|apiSecret|token|shareToken|inviteToken|accessToken|refreshToken|password|apiKey|shareUri)$/i;

const SAFE_WS_QUERY_KEYS = new Set([
  "sessionId",
  "clientId",
  "device",
  "version",
  "terminalId",
  "workspaceCwd",
  "channels",
  "since",
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "x-localmcp-renewed-token",
  "x-localmcp-token-expires-at",
  "content-length",
  "content-encoding",
  "transfer-encoding",
]);

const STRIPPED_WS_UPGRADE_HEADERS = new Set([
  "set-cookie",
  "x-localmcp-renewed-token",
  "x-localmcp-token-expires-at",
  "sec-websocket-extensions",
]);

export function scrubStringSecrets(input) {
  return String(input)
    .replace(
      /([?&#](?:secret-key|token|ticket|peerToken|shareToken|inviteToken|access_token|refresh_token|apiKey|k)=)[^&#\s"'<>]+/gi,
      "$1[REDACTED]"
    )
    .replace(/localmcp:\/\/[^\s"'<>]+/gi, (uri) => {
      if (/(?:token|secret|key|invite)=/i.test(uri)) {
        return uri.replace(
          /([?&#](?:token|secret|secret-key|key|invite|shareToken)=)[^&#\s"'<>]+/gi,
          "$1[REDACTED]"
        );
      }
      return uri;
    })
    .replace(/lmcp_ui_v3\.[A-Za-z0-9_.-]+/g, "[REDACTED]")
    .replace(/lmcp-bearer\.[A-Za-z0-9_.-]+/g, "[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]");
}

export function scrubJsonValue(value) {
  if (typeof value === "string") return scrubStringSecrets(value);
  if (Array.isArray(value)) return value.map(scrubJsonValue);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_FIELD_RE.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = scrubJsonValue(v);
    }
  }
  return out;
}

export function scrubWsJsonValue(value) {
  if (typeof value === "string") return scrubStringSecrets(value);
  if (Array.isArray(value)) return value.map(scrubWsJsonValue);
  if (!value || typeof value !== "object") return value;
  const hasRenewed = Object.keys(value).some((k) => /^renewedToken$/i.test(k));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/^renewedToken$/i.test(k)) {
      continue;
    }
    if (hasRenewed && /^expiresAt$/i.test(k)) {
      continue;
    }
    if (SENSITIVE_FIELD_RE.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = scrubWsJsonValue(v);
    }
  }
  return out;
}

export function scrubWsTextPayload(rawText) {
  const text = String(rawText ?? "");
  try {
    return JSON.stringify(scrubWsJsonValue(JSON.parse(text)));
  } catch {
    return scrubStringSecrets(text);
  }
}

export function validateLocalRequest(req, listenPort) {
  const port = Number(listenPort);
  if (!Number.isFinite(port) || port <= 0) {
    return { ok: false, reason: "invalid_port" };
  }
  const hostHeader = String(req?.headers?.host || "").trim().toLowerCase();
  const allowedHosts = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);
  if (!allowedHosts.has(hostHeader)) {
    return { ok: false, reason: "invalid_host" };
  }

  const secFetchSite = String(req?.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    return { ok: false, reason: "cross_site_fetch" };
  }

  const rawOrigin = String(req?.headers?.origin || "").trim().toLowerCase();
  if (rawOrigin) {
    const allowedOrigins = new Set([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      `http://[::1]:${port}`,
    ]);
    if (!allowedOrigins.has(rawOrigin)) {
      return { ok: false, reason: "invalid_origin" };
    }
  }

  return { ok: true, reason: "" };
}

export function sanitizeWsTargetPath(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "/api/ui/ws"), "http://127.0.0.1");
  } catch {
    return "/api/ui/ws";
  }
  const safeParams = new URLSearchParams();
  for (const [key, value] of parsed.searchParams.entries()) {
    if (SAFE_WS_QUERY_KEYS.has(key)) {
      safeParams.append(key, value);
    }
  }
  const qs = safeParams.toString();
  return qs ? `/api/ui/ws?${qs}` : "/api/ui/ws";
}

export function filterWsUpgradeResponseHeaders(rawHeaderText) {
  const lines = String(rawHeaderText || "").split("\r\n");
  if (lines.length === 0) return "";
  const statusLine = lines[0];
  const kept = [statusLine];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const name = line.slice(0, colonIdx).trim().toLowerCase();
    if (STRIPPED_WS_UPGRADE_HEADERS.has(name)) continue;
    kept.push(line);
  }
  return `${kept.join("\r\n")}\r\n\r\n`;
}

function encodeWsFrame(opcode, payload, fin = true) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const len = body.length;
  if (len < 126) {
    const header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = len;
    return Buffer.concat([header, body]);
  }
  if (len < 65536) {
    const header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, body]);
  }
  const header = Buffer.allocUnsafe(10);
  header[0] = firstByte;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, body]);
}

function createWsServerFrameScrubber(socket) {
  let buf = Buffer.alloc(0);
  let collectingText = false;
  let textParts = [];

  const flushChunk = (chunk) => {
    if (!chunk || chunk.length === 0) return;
    buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);

    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        const bigLen = buf.readBigUInt64BE(2);
        if (bigLen > BigInt(16 * 1024 * 1024)) {
          socket.destroy();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (buf.length < totalLen) return;

      const rawFrame = buf.subarray(0, totalLen);
      let payload = buf.subarray(offset + maskLen, totalLen);
      if (masked) {
        const maskKey = buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payload.length);
        for (let i = 0; i < payload.length; i += 1) {
          unmasked[i] = payload[i] ^ maskKey[i & 3];
        }
        payload = unmasked;
      }
      buf = buf.subarray(totalLen);

      if (opcode === 0x1) {
        if (fin && !collectingText) {
          const safeText = scrubWsTextPayload(payload.toString("utf8"));
          socket.write(encodeWsFrame(0x1, Buffer.from(safeText, "utf8"), true));
        } else {
          collectingText = true;
          textParts.push(Buffer.from(payload));
          if (fin) {
            const combined = Buffer.concat(textParts).toString("utf8");
            collectingText = false;
            textParts = [];
            const safeText = scrubWsTextPayload(combined);
            socket.write(encodeWsFrame(0x1, Buffer.from(safeText, "utf8"), true));
          }
        }
      } else if (opcode === 0x0 && collectingText) {
        textParts.push(Buffer.from(payload));
        if (fin) {
          const combined = Buffer.concat(textParts).toString("utf8");
          collectingText = false;
          textParts = [];
          const safeText = scrubWsTextPayload(combined);
          socket.write(encodeWsFrame(0x1, Buffer.from(safeText, "utf8"), true));
        }
      } else {
        socket.write(rawFrame);
      }
    }
  };

  return { push: flushChunk };
}

function parseEnvSecret(raw) {
  const m = String(raw || "").match(/^\s*SECRET_KEY\s*=\s*["']?([^"'\r\n]+)["']?/m);
  return m ? m[1].trim() : "";
}

function collectCandidateSecretKeys() {
  const candidates = [];
  const push = (val) => {
    const clean = String(val || "").trim();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };

  if (process.env.PREVIEW_UPSTREAM_SECRET) push(process.env.PREVIEW_UPSTREAM_SECRET);

  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const dataDirs = [
    process.env.PREVIEW_DATA_DIR,
    path.join(appData, "local-mcp"),
    path.join(os.homedir(), ".local-mcp"),
  ].filter(Boolean);

  for (const dir of dataDirs) {
    try {
      const quickEnv = path.join(dir, ".mcp-artifacts", "quick-session.env");
      if (fs.existsSync(quickEnv)) push(parseEnvSecret(fs.readFileSync(quickEnv, "utf8")));
    } catch {}
    try {
      const keyFile = path.join(dir, ".mcp-artifacts", "secret-key.txt");
      if (fs.existsSync(keyFile)) push(fs.readFileSync(keyFile, "utf8"));
    } catch {}
    try {
      const settingsPath = path.join(dir, "desktop-settings.json");
      if (fs.existsSync(settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
        if (parsed && parsed.persistedSecretKey) push(parsed.persistedSecretKey);
      }
    } catch {}
    try {
      const envPath = path.join(dir, ".env");
      if (fs.existsSync(envPath)) push(parseEnvSecret(fs.readFileSync(envPath, "utf8")));
    } catch {}
  }

  return candidates;
}

function probeToken(token, upstreamHost, upstreamPort, upstreamOrigin) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: upstreamHost,
        port: upstreamPort,
        path: "/api/ui/session-check",
        method: "GET",
        headers: {
          Host: `${upstreamHost}:${upstreamPort}`,
          Origin: upstreamOrigin,
          Authorization: `Bearer ${token}`,
        },
        timeout: 2500,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

function isProxyPath(urlPath) {
  return (
    urlPath.startsWith("/api/") ||
    urlPath === "/ws" ||
    urlPath.startsWith("/ws?") ||
    urlPath.startsWith("/s/") ||
    urlPath.startsWith("/f/") ||
    urlPath === "/health"
  );
}

export function resolveStaticTarget(distDir, rawUrlPath) {
  const baseDir = path.resolve(distDir);
  const pathPart = String(rawUrlPath || "/").split("?")[0] || "/";
  let decoded;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return { status: 400, target: "" };
  }
  if (decoded.includes("\0")) {
    return { status: 403, target: "" };
  }
  const trimmed = decoded.replace(/\\/g, "/").replace(/^\/+/, "");
  const resolved = path.resolve(baseDir, trimmed === "" ? "index.html" : trimmed);
  if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) {
    return { status: 403, target: "" };
  }
  return { status: 200, target: resolved };
}

function serveStatic(distDir, req, res, rawUrl) {
  const result = resolveStaticTarget(distDir, rawUrl);
  if (result.status !== 200) {
    res.writeHead(result.status, {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(result.status === 400 ? "Bad Request" : "Forbidden");
    return;
  }
  const baseDir = path.resolve(distDir);
  let target = result.target;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    target = path.join(baseDir, "index.html");
  }
  if (!fs.existsSync(target)) {
    res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Build output missing. Run npm run build first.");
    return;
  }
  const ext = path.extname(target).toLowerCase();
  const mime = MIME_TYPES[ext] || "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": mime,
    "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=300",
    "X-Content-Type-Options": "nosniff",
  });
  fs.createReadStream(target).pipe(res);
}

function stripResponseHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
    if (v === undefined) continue;
    if (lower === "location" || lower === "refresh") {
      out[k] = Array.isArray(v)
        ? v.map((entry) => scrubStringSecrets(entry))
        : scrubStringSecrets(v);
      continue;
    }
    out[k] = v;
  }
  return out;
}

function rejectForbidden(res, reason) {
  res.writeHead(403, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify({ ok: false, error: reason || "forbidden_origin" }));
}

function startProxyServer(options = {}) {
  const distDir = path.resolve(options.distDir || DEFAULT_DIST_DIR);
  const upstreamHost = options.upstreamHost || DEFAULT_UPSTREAM_HOST;
  const upstreamPort = Number(options.upstreamPort || DEFAULT_UPSTREAM_PORT);
  const upstreamOrigin = `http://${upstreamHost}:${upstreamPort}`;
  const getListenPort = () => {
    const addr = server.address();
    if (addr && typeof addr === "object" && addr.port) return addr.port;
    return Number(options.listenPort || DEFAULT_LISTEN_PORT);
  };

  let cachedAuthToken = "";
  let resolvingTokenPromise = null;
  const activeWsSockets = new Set();

  async function resolveUpstreamBearerToken(forceRefresh = false) {
    if (typeof options.getBearerToken === "function") {
      return await options.getBearerToken(forceRefresh);
    }
    if (cachedAuthToken && !forceRefresh) return cachedAuthToken;
    if (resolvingTokenPromise) return resolvingTokenPromise;
    resolvingTokenPromise = (async () => {
      const keys = collectCandidateSecretKeys();
      for (const secretKey of keys) {
        const minted = signUiSessionToken({ secretKey });
        if (!minted?.token) continue;
        const ok = await probeToken(minted.token, upstreamHost, upstreamPort, upstreamOrigin);
        if (ok) {
          cachedAuthToken = minted.token;
          return cachedAuthToken;
        }
      }
      return "";
    })();
    try {
      return await resolvingTokenPromise;
    } finally {
      resolvingTokenPromise = null;
    }
  }

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url || "/";
    const urlPath = rawUrl.split("?")[0] || "/";
    const check = validateLocalRequest(req, getListenPort());

    if (isProxyPath(urlPath) || urlPath === "/api/ui/ws-ticket") {
      if (!check.ok) {
        rejectForbidden(res, check.reason);
        return;
      }
    }

    if (urlPath === "/api/ui/ws-ticket") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(JSON.stringify({ ok: true, ticket: "proxy-managed" }));
      return;
    }

    if (!isProxyPath(urlPath)) {
      if (!check.ok && check.reason === "invalid_host") {
        rejectForbidden(res, check.reason);
        return;
      }
      serveStatic(distDir, req, res, rawUrl);
      return;
    }

    const token = await resolveUpstreamBearerToken();
    const outHeaders = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      const lower = k.toLowerCase();
      if (
        lower === "host" ||
        lower === "origin" ||
        lower === "cookie" ||
        lower === "authorization" ||
        lower === "accept-encoding"
      ) {
        continue;
      }
      if (v !== undefined) outHeaders[k] = v;
    }
    outHeaders.Host = `${upstreamHost}:${upstreamPort}`;
    outHeaders.Origin = upstreamOrigin;
    if (token) outHeaders.Authorization = `Bearer ${token}`;

    const upstreamReq = http.request(
      {
        host: upstreamHost,
        port: upstreamPort,
        path: rawUrl,
        method: req.method,
        headers: outHeaders,
      },
      (upstreamRes) => {
        const ctype = String(upstreamRes.headers["content-type"] || "").toLowerCase();
        if (upstreamRes.statusCode === 401 && cachedAuthToken) {
          cachedAuthToken = "";
        }
        const safeHeaders = stripResponseHeaders(upstreamRes.headers);
        safeHeaders["X-Content-Type-Options"] = "nosniff";

        if (ctype.includes("text/event-stream")) {
          res.writeHead(upstreamRes.statusCode || 200, safeHeaders);
          let lineBuf = "";
          upstreamRes.on("data", (chunk) => {
            lineBuf += chunk.toString("utf8");
            const parts = lineBuf.split("\n");
            lineBuf = parts.pop() || "";
            if (parts.length > 0) {
              res.write(`${parts.map((line) => scrubStringSecrets(line)).join("\n")}\n`);
            }
          });
          upstreamRes.on("end", () => {
            if (lineBuf) res.write(scrubStringSecrets(lineBuf));
            res.end();
          });
          return;
        }

        if (
          ctype.includes("application/json") ||
          ctype.includes("text/plain") ||
          ctype.includes("text/html")
        ) {
          const chunks = [];
          upstreamRes.on("data", (c) => chunks.push(c));
          upstreamRes.on("end", () => {
            const rawText = Buffer.concat(chunks).toString("utf8");
            let bodyText = "";
            if (ctype.includes("application/json")) {
              try {
                bodyText = JSON.stringify(scrubJsonValue(JSON.parse(rawText)));
              } catch {
                bodyText = scrubStringSecrets(rawText);
              }
              safeHeaders["Content-Type"] = "application/json; charset=utf-8";
            } else {
              bodyText = scrubStringSecrets(rawText);
            }
            safeHeaders["Content-Length"] = String(Buffer.byteLength(bodyText, "utf8"));
            res.writeHead(upstreamRes.statusCode || 200, safeHeaders);
            res.end(bodyText);
          });
          return;
        }

        res.writeHead(upstreamRes.statusCode || 200, safeHeaders);
        upstreamRes.pipe(res);
      }
    );

    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ ok: false, error: "upstream_unavailable" }));
      }
    });

    req.pipe(upstreamReq);
  });

  server.on("upgrade", async (req, socket, head) => {
    const rawUrl = req.url || "/";
    const urlPath = rawUrl.split("?")[0] || "/";
    if (urlPath !== "/api/ui/ws" && urlPath !== "/ws") {
      socket.destroy();
      return;
    }
    const check = validateLocalRequest(req, getListenPort());
    if (!check.ok) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const token = await resolveUpstreamBearerToken();
    const targetPath = sanitizeWsTargetPath(rawUrl);
    activeWsSockets.add(socket);
    socket.on("close", () => activeWsSockets.delete(socket));
    const upstream = net.connect(upstreamPort, upstreamHost, () => {
      const key = String(req.headers["sec-websocket-key"] || "");
      const version = String(req.headers["sec-websocket-version"] || "13");
      const lines = [
        `GET ${targetPath} HTTP/1.1`,
        `Host: ${upstreamHost}:${upstreamPort}`,
        `Origin: ${upstreamOrigin}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        `Sec-WebSocket-Key: ${key}`,
        `Sec-WebSocket-Version: ${version}`,
      ];
      if (token) lines.push(`Authorization: Bearer ${token}`);
      lines.push("", "");
      upstream.write(lines.join("\r\n"));
      if (head && head.length > 0) upstream.write(head);
    });
    activeWsSockets.add(upstream);
    upstream.on("close", () => {
      activeWsSockets.delete(upstream);
      socket.destroy();
    });
    socket.on("close", () => {
      upstream.destroy();
    });

    let handshakeDone = false;
    let headerBuf = Buffer.alloc(0);
    const scrubber = createWsServerFrameScrubber(socket);

    upstream.on("data", (chunk) => {
      if (handshakeDone) {
        scrubber.push(chunk);
        return;
      }
      headerBuf = headerBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([headerBuf, chunk]);
      const markerIdx = headerBuf.indexOf("\r\n\r\n");
      if (markerIdx === -1) {
        if (headerBuf.length > 16384) {
          socket.destroy();
          upstream.destroy();
        }
        return;
      }
      const rawHeader = headerBuf.subarray(0, markerIdx).toString("latin1");
      const rest = headerBuf.subarray(markerIdx + 4);
      headerBuf = Buffer.alloc(0);
      if (!/^HTTP\/1\.1 101\b/i.test(rawHeader)) {
        socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        socket.destroy();
        upstream.destroy();
        return;
      }
      handshakeDone = true;
      socket.write(filterWsUpgradeResponseHeaders(rawHeader));
      if (rest.length > 0) {
        scrubber.push(rest);
      }
      socket.pipe(upstream);
    });

    upstream.on("end", () => socket.end());
    socket.on("end", () => upstream.end());
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });

  server.on("close", () => {
    for (const s of activeWsSockets) {
      try {
        s.destroy();
      } catch {}
    }
    activeWsSockets.clear();
  });

  server.resolveUpstreamBearerToken = resolveUpstreamBearerToken;
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const srv = startProxyServer({
    listenPort: DEFAULT_LISTEN_PORT,
    upstreamHost: DEFAULT_UPSTREAM_HOST,
    upstreamPort: DEFAULT_UPSTREAM_PORT,
  });
  srv.listen(DEFAULT_LISTEN_PORT, DEFAULT_LISTEN_HOST, async () => {
    const ok = Boolean(await srv.resolveUpstreamBearerToken());
    console.log(
      `[unified-ui preview-live] listening http://${DEFAULT_LISTEN_HOST}:${DEFAULT_LISTEN_PORT} -> http://${DEFAULT_UPSTREAM_HOST}:${DEFAULT_UPSTREAM_PORT} (auth=${ok ? "ready" : "missing"})`
    );
  });
}

export { startProxyServer };
