import { isSameEndpointOrigin, normalizeEndpointOrigin } from "@localmcp/client-core";

const SAFE_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const SAFE_IMAGE_PROTOCOLS = new Set(["http:", "https:"]);
const SAFE_BROWSER_PROTOCOLS = new Set(["http:", "https:"]);

const SAFE_INLINE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i;
const RELATIVE_BACKEND_PATH_RE = /^\/(?:api\/(?:ui|peers|file-share|mobile)\/|f\/|s\/)/i;

function stripControlChars(raw: string): string {
  return String(raw || "")
    .replace(/[\u0000-\u001f\u007f]+/g, "")
    .trim();
}

function resolveCurrentWindowOrigin(explicitCurrentOrigin?: string): string {
  if (explicitCurrentOrigin !== undefined) return explicitCurrentOrigin;
  if (typeof window !== "undefined" && window.location?.origin) {
    return window.location.origin;
  }
  return "";
}

export function resolveBackendUrl(
  raw: string,
  baseOrigin?: string,
  currentOrigin?: string
): string {
  const cleaned = stripControlChars(raw);
  if (!cleaned || cleaned.startsWith("//")) return "";
  if (cleaned.startsWith("/")) {
    if (!RELATIVE_BACKEND_PATH_RE.test(cleaned)) return "";
    const normBase = baseOrigin ? normalizeEndpointOrigin(baseOrigin) : null;
    const winOrigin = resolveCurrentWindowOrigin(currentOrigin);
    if (normBase && (!winOrigin || normBase.toLowerCase() !== winOrigin.toLowerCase())) {
      return `${normBase}${cleaned}`;
    }
    return cleaned;
  }
  try {
    const parsed = new URL(cleaned);
    const proto = parsed.protocol.toLowerCase();
    if ((proto !== "http:" && proto !== "https:") || !parsed.hostname) return "";
    return parsed.href;
  } catch {
    return "";
  }
}

export function safeLinkUrl(raw: string, baseOrigin?: string, currentOrigin?: string): string {
  const cleaned = stripControlChars(raw);
  if (!cleaned || cleaned.startsWith("//")) return "";
  if (cleaned.startsWith("/")) {
    return resolveBackendUrl(cleaned, baseOrigin, currentOrigin);
  }
  try {
    const parsed = new URL(cleaned);
    return SAFE_LINK_PROTOCOLS.has(parsed.protocol.toLowerCase()) ? parsed.href : "";
  } catch {
    return "";
  }
}

export function safeImageUrl(raw: string, baseOrigin?: string, currentOrigin?: string): string {
  const cleaned = stripControlChars(raw);
  if (!cleaned || cleaned.startsWith("//")) return "";
  if (SAFE_INLINE_DATA_IMAGE_RE.test(cleaned)) {
    return cleaned;
  }
  if (/^blob:https?:\/\//i.test(cleaned)) {
    return cleaned;
  }
  if (cleaned.startsWith("/")) {
    return resolveBackendUrl(cleaned, baseOrigin, currentOrigin);
  }
  try {
    const parsed = new URL(cleaned);
    return SAFE_IMAGE_PROTOCOLS.has(parsed.protocol.toLowerCase()) ? parsed.href : "";
  } catch {
    return "";
  }
}

export function safeBrowserUrl(raw: string): string {
  const cleaned = stripControlChars(raw);
  if (!cleaned || cleaned.startsWith("//")) return "";
  try {
    const parsed = new URL(cleaned);
    return SAFE_BROWSER_PROTOCOLS.has(parsed.protocol.toLowerCase()) ? parsed.href : "";
  } catch {
    return "";
  }
}

export function needsAuthenticatedImageFetch(
  resolvedUrl: string,
  apiOrigin?: string,
  isCrossOriginShell?: boolean
): boolean {
  const clean = stripControlChars(resolvedUrl);
  if (!clean || clean.startsWith("data:") || clean.startsWith("blob:")) return false;
  const normApi = apiOrigin ? normalizeEndpointOrigin(apiOrigin) : null;
  if (!normApi) return false;
  const winOrigin = resolveCurrentWindowOrigin();
  const crossOrigin =
    isCrossOriginShell ?? Boolean(winOrigin && normApi.toLowerCase() !== winOrigin.toLowerCase());
  if (!crossOrigin) return false;
  if (clean.startsWith("/")) {
    return RELATIVE_BACKEND_PATH_RE.test(clean);
  }
  return isSameEndpointOrigin(clean, normApi);
}
