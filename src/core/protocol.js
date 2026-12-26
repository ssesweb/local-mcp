import { gzip as gzipAsync, gzipSync } from "node:zlib";
import { buildServerIcons } from "./favicon.js";

const PROTOCOL_GZIP_MIN_BYTES = 4096;
export const MCP_SERVER_WEBSITE_URL = "https://github.com/ssesweb/local-mcp";
export const MCP_SERVER_ISSUES_URL = `${MCP_SERVER_WEBSITE_URL}/issues`;

export function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, x-secret-key, X-LocalMCP-Caller",
    "Access-Control-Expose-Headers": "Mcp-Session-Id",
  };
}

export function sendJson(res, statusCode, payload, extraHeaders = {}, req = null) {
  const jsonBuf = Buffer.from(JSON.stringify(payload), "utf8");
  const acceptEnc = String(req?.headers?.["accept-encoding"] || "").toLowerCase();
  if (jsonBuf.length >= PROTOCOL_GZIP_MIN_BYTES && /\bgzip\b/.test(acceptEnc)) {
    const finish = (err, compressed) => {
      if (res.writableEnded || res.destroyed) return;
      if (!err && compressed && compressed.length < jsonBuf.length) {
        res.writeHead(statusCode, {
          ...corsHeaders(),
          "content-type": "application/json; charset=utf-8",
          "content-encoding": "gzip",
          vary: "Accept-Encoding",
          "content-length": String(compressed.length),
          ...extraHeaders,
        });
        res.end(compressed);
        return;
      }
      res.writeHead(statusCode, {
        ...corsHeaders(),
        "content-type": "application/json; charset=utf-8",
        "content-length": String(jsonBuf.length),
        ...extraHeaders,
      });
      res.end(jsonBuf);
    };
    // A small descriptor list should not wait behind large I/O jobs in libuv.
    // Keep all unbounded tool results on the asynchronous compression path.
    if (Array.isArray(payload?.result?.tools) && jsonBuf.length <= 32 * 1024) {
      let compressed;
      try { compressed = gzipSync(jsonBuf, { level: 4 }); } catch {}
      finish(null, compressed);
    } else {
      gzipAsync(jsonBuf, { level: 4 }, finish);
    }
    return;
  }
  res.writeHead(statusCode, {
    ...corsHeaders(),
    "content-type": "application/json; charset=utf-8",
    "content-length": String(jsonBuf.length),
    ...extraHeaders,
  });
  res.end(jsonBuf);
}

export function extractMcpSessionId(req) {
  const raw = req?.headers?.["mcp-session-id"];
  const sid = String(Array.isArray(raw) ? raw[0] : raw || "").trim();
  if (!sid || /[\r\n\0]/.test(sid)) return "";
  return sid;
}

export function buildMcpSessionEchoHeaders(req, res) {
  const sid = extractMcpSessionId(req);
  if (!sid || res?.hasHeader?.("mcp-session-id")) return {};
  return { "Mcp-Session-Id": sid };
}

export function truncateText(text, maxChars = 20000) {
  const str = String(text ?? "");
  if (str.length <= maxChars) {
    return { text: str, truncated: false, originalLength: str.length };
  }
  return {
    text: `${str.slice(0, maxChars)}\n... [truncated ${str.length - maxChars} chars]`,
    truncated: true,
    originalLength: str.length,
  };
}

export function okResult(text, structuredContent = undefined) {
  return {
    content: [{ type: "text", text: String(text ?? "") }],
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  };
}

export function errorResult(error) {
  const message = error instanceof Error ? error.message : String(error);
  const issue = error && typeof error === "object" && error.issue ? String(error.issue) : "";
  const nextStep = error && typeof error === "object" && error.nextStep ? String(error.nextStep) : "";
  const engine = error && typeof error === "object" && error.engine ? String(error.engine) : "";
  const candidates =
    error && typeof error === "object" && Array.isArray(error.candidates) && error.candidates.length > 0
      ? error.candidates
      : null;
  if (issue || nextStep || candidates) {
    const text = nextStep && !message.includes(nextStep) ? `${message}\n${nextStep}` : message;
    return {
      isError: true,
      content: [{ type: "text", text }],
      structuredContent: {
        ok: false,
        error: message,
        ...(engine ? { engine } : {}),
        ...(issue ? { issue } : {}),
        ...(error?.quota && typeof error.quota === "object" ? { quota: error.quota } : {}),
        ...(candidates ? { candidates } : {}),
        ...(nextStep ? { nextStep } : {}),
      },
    };
  }
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

export function toolMeta(invoking, invoked, securitySchemes = undefined) {
  return {
    "openai/toolInvocation/invoking": invoking,
    "openai/toolInvocation/invoked": invoked,
    ...(securitySchemes ? { securitySchemes } : {}),
  };
}

export const CONTROL_SECURITY_SCHEMES = [
  { type: "noauth" },
  { type: "oauth2", scopes: ["local.control"] },
];

export async function readJsonBody(req, maxBytes = 65536) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new RangeError("Request payload too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

export async function readRpcBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 4 * 1024 * 1024) throw new RangeError("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const MODERN = "2026-07-28";
const CLASSIC_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const supportedVersions = [MODERN, ...CLASSIC_VERSIONS];

export async function handleModernRpc(req, res, body, registry, authContext, state) {
  const meta = body?.params?._meta;
  const version = meta?.["io.modelcontextprotocol/protocolVersion"];
  const headers = req.headers;
  if (version === undefined && !headers["mcp-method"] && headers["mcp-protocol-version"] !== MODERN && body?.method !== "server/discover") return false;
  const sessionHeaders = body?.method === "initialize" ? {} : buildMcpSessionEchoHeaders(req, res);
  const fail = (status, code, message, data) => {
    sendJson(res, status, { jsonrpc: "2.0", id: body?.id ?? null, error: { code, message, data } }, sessionHeaders);
    return true;
  };
  if (body?.jsonrpc !== "2.0" || !["number", "string"].includes(typeof body.id) || typeof body.method !== "string") {
    return fail(400, -32600, "Invalid request");
  }
  const nameHeader = headers["mcp-name"];
  const encoded = /^=\?base64\?([A-Za-z0-9+/]+={0,2})\?=$/.exec(nameHeader || "");
  const name = encoded ? Buffer.from(encoded[1], "base64").toString("utf8") : nameHeader;
  if (!version || headers["mcp-protocol-version"] !== version || headers["mcp-method"] !== body.method ||
      (body.method === "tools/call" && (!body.params.name || name !== body.params.name))) {
    return fail(400, -32020, "Invalid request headers");
  }
  if (version !== MODERN) return fail(400, -32022, "Unsupported protocol version", { supported: supportedVersions, requested: version });
  const caps = meta["io.modelcontextprotocol/clientCapabilities"];
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) return fail(400, -32602, "Missing client capabilities");
  let result;
  switch (body.method) {
    case "server/discover":
      result = {
        supportedVersions,
        capabilities: { tools: { listChanged: true } },
        instructions: registry.getInstructions(authContext, {
          clientInfo: body.params?.clientInfo || null,
          userAgent: req.headers?.["user-agent"] || "",
        }),
      };
      break;
    case "tools/list":
      // 2026-07-28 协议把 tools/list 列为可缓存结果：客户端（ZCode 等）按
      // ListToolsResultSchema 强校验，缺 ttlMs（int >= 0）和 cacheScope 会报
      // "Invalid result for tools/list: ... path: [ttlMs]" 拒绝整条连接。
      // 工具表按 authContext 过滤，且不缓存（ttlMs: 0），所以标记 private。
      result = { ttlMs: 0, cacheScope: "private", tools: registry.descriptorsFor ? registry.descriptorsFor(authContext) : registry.descriptors };
      break;
    case "tools/call":
      result = await registry.callTool(body, authContext);
      break;
    default:
      return fail(200, -32601, "Method not found");
  }
  result._meta = {
    ...result._meta,
    "io.modelcontextprotocol/serverInfo": {
      name: state.serverName,
      version: state.version,
      websiteUrl: MCP_SERVER_WEBSITE_URL,
      icons: buildServerIcons(state),
    },
  };
  // 2026-07-28 协议的客户端（ZCode 等）要求每个 result 顶层带 resultType；
  // 缺了会报 missing required resultType 并拒绝整条连接（2026-12-18 实测）。
  result.resultType = "complete";
  sendJson(res, 200, { jsonrpc: "2.0", id: body.id, result }, sessionHeaders, req);
  return true;
}

export async function handleClassicStatelessRpc(req, res, body, registry, authContext, state, auth = null) {
  if (!body || typeof body !== "object" || Array.isArray(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return false;
  }

  // Notifications have no id and return 202 Accepted per MCP Streamable HTTP spec
  if (body.id === undefined) {
    if (body.method.startsWith("notifications/")) {
      res.writeHead(202, { ...corsHeaders(), ...buildMcpSessionEchoHeaders(req, res) }).end();
      return true;
    }
    return false;
  }

  const accept = String(req.headers.accept || "");
  if (accept && !accept.includes("application/json") && !accept.includes("*/*")) {
    return false;
  }

  switch (body.method) {
    case "initialize": {
      const requested = String(body.params?.protocolVersion || "");
      const protocolVersion = CLASSIC_VERSIONS.includes(requested) ? requested : CLASSIC_VERSIONS[0];
      const sessionId = auth?.registerMcpSession?.(body.params?.clientInfo || {}, { req, authContext });
      sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: true } },
            serverInfo: {
              name: state.serverName,
              version: state.version,
              websiteUrl: MCP_SERVER_WEBSITE_URL,
              icons: buildServerIcons(state),
            },
            instructions: registry.getInstructions(authContext, {
              clientInfo: body.params?.clientInfo || null,
              userAgent: req.headers?.["user-agent"] || "",
            }),
          },
        },
        sessionId ? { "Mcp-Session-Id": sessionId } : {}
      );
      return true;
    }
    case "ping": {
      sendJson(res, 200, { jsonrpc: "2.0", id: body.id, result: {} }, buildMcpSessionEchoHeaders(req, res));
      return true;
    }
    case "tools/list": {
      sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: registry.descriptorsFor(authContext) },
        },
        buildMcpSessionEchoHeaders(req, res),
        req
      );
      return true;
    }
    case "tools/call": {
      const result = await registry.callTool(body, authContext);
      sendJson(res, 200, { jsonrpc: "2.0", id: body.id, result }, buildMcpSessionEchoHeaders(req, res), req);
      return true;
    }
    default:
      return false;
  }
}
