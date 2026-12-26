import { redactSecretsFromText } from "@localmcp/client-core";

const DEFAULT_ISSUE_BASE_URL = "https://github.com/ssesweb/local-mcp/issues/new";

const SAFE_PLATFORMS = new Set(["desktop", "android", "web"]);
const SAFE_CHANNELS = new Set(["preview", "stable"]);
const SAFE_TRANSPORTS = new Set(["p2p", "relay", "local", "lan"]);
const SAFE_LANGS = new Set(["zh", "zh-Hant", "en", "ja", "es", "ko", "fr", "de", "pt"]);

export function sanitizeDiagnosticText(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  if (/timeout|timed out/i.test(text)) return "timeout";
  if (/unauthorized|authentication|401/i.test(text)) return "authentication error";
  if (/permission denied|forbidden|403/i.test(text)) return "permission error";
  if (/network|connection|econnrefused|enotfound/i.test(text)) return "connection error";
  return "error";
}

export function scrubSecretsFromText(raw: string, maxLength = 600): string {
  let text = redactSecretsFromText(String(raw ?? ""));
  if (!text) return "";
  text = text.replace(/(https?|wss?):\/\/[^/\s@:]+:[^/\s@]+@/gi, "$1://[REDACTED]@");
  text = text.replace(/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]");
  text = text.replace(
    /(["']?authorization["']?\s*[:=]\s*["'])(?:(?:bearer|basic|token|digest|api-?key)\s+)?[^"'\r\n]+(["'])/gi,
    "$1[REDACTED]$2"
  );
  text = text.replace(
    /\b(authorization\s*:\s*)(?:(?:bearer|basic|token|digest|api-?key)\s+)?[^\r\n,;]+/gi,
    "$1[REDACTED]"
  );
  text = text.replace(
    /(["'](?:x-peer-token|x-api-key|x-auth-token|x-localmcp-secret|x-localmcp-renewed-token|secret[-_]?key|peer[-_]?token|access[-_]?token|refresh[-_]?token|share[-_]?token|invite[-_]?token|api[-_]?key|token|password|passwd)["']\s*:\s*["'])[^"'\r\n]+(["'])/gi,
    "$1[REDACTED]$2"
  );
  text = text.replace(
    /\b((?:x-peer-token|x-api-key|x-auth-token|x-localmcp-secret|x-localmcp-renewed-token|secret[-_]?key|peer[-_]?token|access[-_]?token|refresh[-_]?token|share[-_]?token|invite[-_]?token|api[-_]?key|token|password|passwd)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}\r\n]+)/gi,
    "$1[REDACTED]"
  );
  text = text.replace(
    /([?&#](?:secret[-_]?key|k|token|access[-_]?token|refresh[-_]?token|peer[-_]?token|cf[-_]?token|api[-_]?key|key|code|auth|password|passwd|pin|sig)=)[^&#\s"'`)>\]]+/gi,
    "$1[REDACTED]"
  );
  text = text.replace(
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b|\bgithub_pat_[A-Za-z0-9_]{10,}\b|\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{10,}\b|\btskey-[A-Za-z0-9_-]{8,}\b|\blmcp_ui_v\d+\.[A-Za-z0-9._-]{10,}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g,
    "[REDACTED]"
  );
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

export function buildSanitizedDiagnostics(input: {
  readonly version?: string;
  readonly platform?: string;
  readonly channel?: string;
  readonly transport?: string;
  readonly latencyMs?: number | null;
  readonly lang?: string;
  readonly errors?: readonly string[];
}): string {
  const versionRaw = String(input.version || "").trim().replace(/^v/i, "");
  const cleanVer = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(versionRaw) ? versionRaw : "";
  const platRaw = String(input.platform || "android").trim().toLowerCase();
  const cleanPlatform = SAFE_PLATFORMS.has(platRaw) ? platRaw : "android";
  const chanRaw = String(input.channel || "").trim().toLowerCase();
  const cleanChannel = SAFE_CHANNELS.has(chanRaw)
    ? chanRaw
    : /^(?:beta|alpha|rc|canary)$/.test(chanRaw)
      ? "preview"
      : "unknown";
  const trRaw = String(input.transport || "").trim().toLowerCase();
  const cleanTransport =
    trRaw === "ws" || trRaw === "sse"
      ? "relay"
      : SAFE_TRANSPORTS.has(trRaw)
        ? trRaw
        : "unknown";
  const cleanLatency =
    typeof input.latencyMs === "number" && Number.isFinite(input.latencyMs) && input.latencyMs >= 0
      ? `${Math.round(input.latencyMs)}ms`
      : "--";
  const langRaw = String(input.lang || "en").trim();
  const cleanLang = SAFE_LANGS.has(langRaw) ? langRaw : "en";
  const cleanErrors = (input.errors || [])
    .map((e) => sanitizeDiagnosticText(scrubSecretsFromText(e, 140)))
    .filter(Boolean)
    .slice(0, 2);

  return [
    "LocalMCP Diagnostics",
    `- Version: ${cleanVer ? `v${cleanVer}` : "unknown"}`,
    `- Platform: ${cleanPlatform}`,
    `- Channel: ${cleanChannel}`,
    `- Transport: ${cleanTransport}`,
    `- Latency: ${cleanLatency}`,
    `- Lang: ${cleanLang}`,
    cleanErrors.length > 0 ? `- Errors: ${cleanErrors.join(" | ")}` : "- Errors: none",
  ].join("\n");
}

export function buildReportIssueUrl(diagnosticsText: string): string {
  const safeBody = encodeURIComponent(scrubSecretsFromText(diagnosticsText, 1200));
  return `${DEFAULT_ISSUE_BASE_URL}?body=${safeBody}`;
}
