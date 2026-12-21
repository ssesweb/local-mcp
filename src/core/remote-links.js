export function normalizeHttpOrigin(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  try {
    const u = new URL(clean);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (!u.host || !u.origin || u.origin === "null") return "";
    if (u.username || u.password) return "";
    return u.origin;
  } catch {
    return "";
  }
}

export function extractRequestOrigin(req, fallbackPort = 8787, config = null) {
  const headers = req?.headers || {};
  const configured = normalizeHttpOrigin(config?.state?.publicMcpUrl || "");
  const forwarded = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "cf-connecting-ip", "forwarded"]
    .some((name) => Boolean(headers[name]));
  const port = Number(fallbackPort || 8787) || 8787;
  const fallback = `http://127.0.0.1:${port}`;
  if (forwarded) return configured || fallback;

  const proto = req?.socket?.encrypted ? "https" : "http";
  const rawHost = String(headers.host || "").trim();
  const origin = normalizeHttpOrigin(`${proto}://${rawHost}`);
  if (origin && configured && origin === configured) return configured;
  try {
    const parsed = new URL(origin);
    const address = String(req?.socket?.localAddress || "").replace(/^::ffff:/, "").toLowerCase();
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const localPort = Number(req?.socket?.localPort || port);
    const actualPort = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    const loopbackAddress = address === "127.0.0.1" || address === "::1";
    const matchesAddress = address && (hostname === address || (loopbackAddress && (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1")));
    if (matchesAddress && actualPort === localPort) return origin;
  } catch {
    // Fall back to the configured public address or local loopback.
  }
  return configured || fallback;
}

function isLoopbackOriginUrl(originStr) {
  try {
    const host = new URL(originStr).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function resolveWorkbenchOrigin({ config, authContext = null } = {}) {
  const reqOrigin = normalizeHttpOrigin(authContext?.requestOrigin || "");
  if (reqOrigin && !isLoopbackOriginUrl(reqOrigin)) return reqOrigin;
  const publicOrigin = normalizeHttpOrigin(config?.state?.publicMcpUrl || "");
  if (publicOrigin) {
    return publicOrigin;
  }
  if (reqOrigin) {
    return reqOrigin;
  }
  const port = Number(config?.state?.port || 8787) || 8787;
  return `http://127.0.0.1:${port}`;
}

export function buildRemoteWorkbenchLinks({ config, authContext = null } = {}) {
  const publicOrigin = resolveWorkbenchOrigin({ config, authContext });
  const deviceId = String(config?.state?.deviceId || "").trim();
  const portalUrl = `${publicOrigin}/`;
  const workbenchUrl = deviceId ? `${publicOrigin}/remote/chat/${encodeURIComponent(deviceId)}` : `${publicOrigin}/remote/chat`;
  const sessionUrlTemplate = `${workbenchUrl}/{engine}/session/{sessionId}`;
  return {
    publicOrigin,
    deviceId,
    portalUrl,
    workbenchUrl,
    sessionUrlTemplate,
  };
}

export function buildRemoteSessionUrl({ config, authContext = null, engine = "", sessionId = "" } = {}) {
  const cleanEngine = String(engine || "").trim().toLowerCase();
  const cleanSessionId = String(sessionId || "").trim();
  if (!cleanEngine || !cleanSessionId) return "";
  const { workbenchUrl } = buildRemoteWorkbenchLinks({ config, authContext });
  return `${workbenchUrl}/${encodeURIComponent(cleanEngine)}/session/${encodeURIComponent(cleanSessionId)}`;
}
