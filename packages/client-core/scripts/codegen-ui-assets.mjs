import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ENGINE_ICON_ALIASES,
  ENGINE_ICON_DEFS,
  buildEngineIconSpriteMarkup,
  getEngineIconSpec,
} from "../../../src/ui/public/engine-icons.js";
import {
  BOT_AVATAR_DEFAULT_COLORS,
  BOT_AVATAR_GALLERY,
  BOT_AVATAR_PALETTE,
  BOT_AVATAR_STATES,
} from "../../../src/ui/public/bot-avatar-gallery.js";
import { renderAvatarSvg } from "../../../src/ui/public/bot-avatar-runtime.js";
import { getCustomCallerIconSpec } from "../../../src/ui/public/caller-source.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(SCRIPT_DIR, "..");
const REPO_ROOT = path.resolve(PKG_ROOT, "..", "..");
const CHECK_ONLY = process.argv.includes("--check");

const OUT_ENGINE_ICONS = path.join(PKG_ROOT, "src", "assets", "generated-engine-icons.ts");
const OUT_BOT_AVATARS = path.join(PKG_ROOT, "src", "assets", "generated-bot-avatars.ts");
const OUT_MSG_COLLAPSE = path.join(PKG_ROOT, "src", "orchestration", "generated-user-message-collapse.ts");

function normalizeLf(text) {
  return String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function sha256Lf(text) {
  return createHash("sha256").update(normalizeLf(text), "utf8").digest("hex").slice(0, 16);
}

function syncFile(filePath, content) {
  const normalized = normalizeLf(content);
  const existing = existsSync(filePath) ? normalizeLf(readFileSync(filePath, "utf8")) : null;
  if (CHECK_ONLY) {
    if (existing !== normalized) {
      throw new Error(
        `Generated UI asset is out of sync: ${path.relative(REPO_ROOT, filePath)} (run: npm run client-core:codegen)`
      );
    }
    return false;
  }
  if (existing === normalized) return false;
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, normalized, "utf8");
  return true;
}

function stripSvgNoise(rawSvg) {
  let out = normalizeLf(rawSvg).trim();
  // Remove XML prolog, comments, and <title> nodes (react-native-svg skips/warns on them)
  out = out.replace(/<\?xml[\s\S]*?\?>/gi, "");
  out = out.replace(/<!--[\s\S]*?-->/g, "");
  out = out.replace(/<title[^>]*>[\s\S]*?<\/title>/gi, "");
  // Strip display-p3 style overrides that break react-native-svg getStyle() color parsing
  out = out.replace(/\sstyle="([^"]*)"/gi, (_m, styleStr) => {
    const cleaned = String(styleStr)
      .split(";")
      .map((s) => s.trim())
      .filter((s) => {
        if (!s) return false;
        const low = s.toLowerCase();
        if (low.includes("color(display-p3")) return false;
        if (low.startsWith("mask-type:")) return false;
        return true;
      })
      .join(";");
    return cleaned ? ` style="${cleaned}"` : "";
  });
  // Normalize class/xml attributes that are irrelevant on RN SvgXml
  out = out.replace(/\s(?:focusable|aria-hidden|data-[a-z-]+)="[^"]*"/gi, "");
  out = out.replace(/\sxmlns:xlink="[^"]*"/gi, "");
  out = out.replace(/\sxlink:href=/gi, " href=");
  return out.trim();
}

function parseDefsMap(defsRaw) {
  const map = new Map();
  const re = /<(linearGradient|radialGradient|filter|mask|clipPath|pattern)\b[^>]*\bid="([^"]+)"[^>]*>[\s\S]*?<\/\1>/gi;
  for (const m of String(defsRaw || "").matchAll(re)) {
    const id = m[2];
    map.set(id, stripSvgNoise(m[0]));
  }
  return map;
}

function collectReferencedDefs(bodyMarkup, defsMap) {
  const needed = new Set();
  const queue = [String(bodyMarkup || "")];
  while (queue.length > 0) {
    const chunk = queue.shift();
    for (const m of chunk.matchAll(/url\(#([^)\s'"]+)\)/g)) {
      const id = m[1];
      if (!needed.has(id) && defsMap.has(id)) {
        needed.add(id);
        queue.push(defsMap.get(id));
      }
    }
    for (const m of chunk.matchAll(/\bhref="#([^"\s]+)"/g)) {
      const id = m[1];
      if (!needed.has(id) && defsMap.has(id)) {
        needed.add(id);
        queue.push(defsMap.get(id));
      }
    }
  }
  if (needed.size === 0) return "";
  const parts = [];
  for (const [id, markup] of defsMap.entries()) {
    if (needed.has(id)) parts.push(markup);
  }
  return parts.join("");
}

function ensureSvgXmlns(svgText) {
  const clean = stripSvgNoise(svgText);
  if (!/^<svg\b/i.test(clean)) return clean;
  if (/\bxmlns=/.test(clean.slice(0, clean.indexOf(">") + 1))) return clean;
  return clean.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
}

function unwrapEmbeddedSvgImage(bodyMarkup, iconId) {
  const m = bodyMarkup.match(/^\s*<image\b[^>]*\bhref="data:image\/svg\+xml;base64,([^"]+)"[^>]*\/?>(?:<\/image>)?\s*$/i);
  if (!m) return null;
  const decoded = Buffer.from(m[1], "base64").toString("utf8");
  let clean = ensureSvgXmlns(decoded);
  // Namespace embedded defs IDs per engine so multiple icons on the same screen never collide
  const idMap = new Map();
  for (const idMatch of clean.matchAll(/\bid="([^"]+)"/g)) {
    const oldId = idMatch[1];
    if (!idMap.has(oldId)) {
      idMap.set(oldId, `eng_${iconId.replace(/[^a-z0-9]/gi, "_")}_${oldId}`);
    }
  }
  for (const [oldId, newId] of idMap.entries()) {
    const escId = oldId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    clean = clean.replace(new RegExp(`\\bid="${escId}"`, "g"), `id="${newId}"`);
    clean = clean.replace(new RegExp(`url\\(#${escId}\\)`, "g"), `url(#${newId})`);
    clean = clean.replace(new RegExp(`href="#${escId}"`, "g"), `href="#${newId}"`);
  }
  // Remove fixed huge width/height attributes while preserving viewBox
  clean = clean.replace(/^(<svg\b[^>]*?)\swidth="[^"]*"/i, "$1");
  clean = clean.replace(/^(<svg\b[^>]*?)\sheight="[^"]*"/i, "$1");
  return clean;
}

function extractEmbeddedPngUri(bodyMarkup) {
  const m = bodyMarkup.match(/^\s*<image\b[^>]*\bhref="(data:image\/(?:png|webp|jpeg);base64,[^"]+)"[^>]*\/?>(?:<\/image>)?\s*$/i);
  return m ? m[1] : "";
}

const STRIP_SVG_FILTER_ENGINE_IDS = new Set(["dsh", "amp", "aider", "workbuddy"]);

function stripSvgFilters(svgMarkup) {
  let out = String(svgMarkup || "").replace(/\sfilter="url\(#[^)"]+\)"/gi, "");
  out = out.replace(/<filter\b[^>]*>[\s\S]*?<\/filter>/gi, "");
  out = out.replace(/<defs>\s*<\/defs>/gi, "");
  return out;
}

function buildStandaloneEngineSvg(id, viewBox, rawBody, defsMap) {
  const cleanBody = stripSvgNoise(rawBody);
  const unwrappedSvg = unwrapEmbeddedSvgImage(cleanBody, id);
  if (unwrappedSvg && /^<svg\b/i.test(unwrappedSvg)) {
    const finalSvg = STRIP_SVG_FILTER_ENGINE_IDS.has(id) ? stripSvgFilters(unwrappedSvg) : unwrappedSvg;
    return {
      svg: finalSvg,
      pngDataUri: "",
      viewBox: (finalSvg.match(/\bviewBox="([^"]+)"/i)?.[1]) || viewBox || "0 0 24 24",
    };
  }
  const pngUri = extractEmbeddedPngUri(cleanBody);
  const bodyForSvg = STRIP_SVG_FILTER_ENGINE_IDS.has(id) ? stripSvgFilters(cleanBody) : cleanBody;
  const usedDefs = collectReferencedDefs(bodyForSvg, defsMap);
  const defsBlock = usedDefs ? `<defs>${usedDefs}</defs>` : "";
  const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox || "0 0 24 24"}">${defsBlock}${bodyForSvg}</svg>`;
  return {
    svg: STRIP_SVG_FILTER_ENGINE_IDS.has(id) ? stripSvgFilters(rawSvg) : rawSvg,
    pngDataUri: pngUri,
    viewBox: viewBox || "0 0 24 24",
  };
}

function generateEngineIconsTs() {
  const srcPath = path.join(REPO_ROOT, "src", "ui", "public", "engine-icons.js");
  const srcHash = sha256Lf(readFileSync(srcPath, "utf8"));
  const defsMap = parseDefsMap(ENGINE_ICON_DEFS);
  const sprite = buildEngineIconSpriteMarkup();
  const symMatches = [...sprite.matchAll(/<symbol id="lmcp-eng-([^"]+)" viewBox="([^"]+)">([\s\S]*?)<\/symbol>/g)];
  const entries = {};
  for (const m of symMatches) {
    const id = m[1];
    const vb = m[2];
    const rawBody = m[3];
    const spec = id === "fallback" ? getEngineIconSpec("fallback") : getEngineIconSpec(id);
    const built = buildStandaloneEngineSvg(id, vb, rawBody, defsMap);
    const entry = {
      id,
      viewBox: built.viewBox,
      isMono: Boolean(spec.isMono),
      svg: built.svg,
    };
    if (built.pngDataUri) {
      entry.pngDataUri = built.pngDataUri;
    }
    entries[id] = entry;
  }

  return normalizeLf(`// AUTO-GENERATED by packages/client-core/scripts/codegen-ui-assets.mjs.
// Do not edit by hand. Source: src/ui/public/engine-icons.js (${srcHash}).

export interface EngineIconAsset {
  readonly id: string;
  readonly viewBox: string;
  readonly isMono: boolean;
  readonly svg: string;
  readonly pngDataUri?: string;
}

export const ENGINE_ICON_ASSETS: Readonly<Record<string, EngineIconAsset>> = Object.freeze(${JSON.stringify(entries)});

export const ENGINE_ICON_ALIASES: Readonly<Record<string, string>> = Object.freeze(${JSON.stringify(ENGINE_ICON_ALIASES)});

export const ENGINE_ICON_COUNT = ${Object.keys(entries).filter((k) => k !== "fallback").length} as const;

export function resolveEngineIconId(rawEngine?: string | null): string {
  const clean = String(rawEngine || "").trim().toLowerCase();
  if (!clean || clean === "all" || clean === "auto" || clean === "custom" || clean === "agents") {
    return "fallback";
  }
  if (Object.prototype.hasOwnProperty.call(ENGINE_ICON_ASSETS, clean)) {
    return clean;
  }
  if (Object.prototype.hasOwnProperty.call(ENGINE_ICON_ALIASES, clean)) {
    return ENGINE_ICON_ALIASES[clean] ?? "fallback";
  }
  const hyphen = clean.replace(/[\\s_]+/g, "-");
  if (Object.prototype.hasOwnProperty.call(ENGINE_ICON_ASSETS, hyphen)) {
    return hyphen;
  }
  if (Object.prototype.hasOwnProperty.call(ENGINE_ICON_ALIASES, hyphen)) {
    return ENGINE_ICON_ALIASES[hyphen] ?? "fallback";
  }
  const compact = hyphen.replace(/-/g, "");
  if (Object.prototype.hasOwnProperty.call(ENGINE_ICON_ASSETS, compact)) {
    return compact;
  }
  if (Object.prototype.hasOwnProperty.call(ENGINE_ICON_ALIASES, compact)) {
    return ENGINE_ICON_ALIASES[compact] ?? "fallback";
  }
  return "fallback";
}

export function hasKnownEngineIcon(rawEngine?: string | null): boolean {
  return resolveEngineIconId(rawEngine) !== "fallback";
}

export function getEngineIconSpec(rawEngine?: string | null): EngineIconAsset & { readonly isKnown: boolean } {
  const id = resolveEngineIconId(rawEngine);
  const asset = ENGINE_ICON_ASSETS[id] ?? ENGINE_ICON_ASSETS.fallback!;
  return {
    ...asset,
    isKnown: id !== "fallback",
  };
}

export function renderEngineIconSvg(
  rawEngine?: string | null,
  options: { readonly color?: string } = {}
): string {
  const spec = getEngineIconSpec(rawEngine);
  let svg = spec.svg;
  if (spec.isMono && options.color) {
    svg = svg.replace(/currentColor/g, options.color);
  }
  return svg;
}
`);
}

function expandOpenBotAvatarSvg(rawSvg, stateColorSentinel) {
  let svg = stripSvgNoise(rawSvg);
  // Extract <path id="..."> from defs and inline <use href="#..."/> so react-native-svg never loses cross-ref clip/mask fills
  const pathDefs = new Map();
  for (const m of svg.matchAll(/<path\b[^>]*\bid="([^"]+)"[^>]*\/?>(?:<\/path>)?/gi)) {
    pathDefs.set(m[1], m[0]);
  }
  const inlinedIds = new Set();
  svg = svg.replace(/<use\b[^>]*\bhref="#([^"]+)"([^>]*)\/?>(?:<\/use>)?/gi, (_m, refId, restAttrs) => {
    const def = pathDefs.get(refId);
    if (!def) return _m;
    const dMatch = def.match(/\bd="([^"]+)"/i);
    if (!dMatch) return _m;
    inlinedIds.add(refId);
    const cleanedRest = String(restAttrs || "").replace(/\s*\/\s*$/, "").trim();
    return `<path d="${dMatch[1]}"${cleanedRest ? ` ${cleanedRest}` : ""}/>`;
  });
  // Drop inlined <path id="..."> defs that have no remaining url(#id) or href="#id" references
  for (const id of inlinedIds) {
    const escId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const stillReferenced =
      new RegExp(`url\\(#${escId}\\)`).test(svg) || new RegExp(`href="#${escId}"`).test(svg);
    if (!stillReferenced) {
      svg = svg.replace(new RegExp(`<path\\b[^>]*\\bid="${escId}"[^>]*\\/?>(?:<\\/path>)?`, "gi"), "");
    }
  }
  svg = svg.replace(/<defs\b[^>]*>\s*<\/defs>/gi, "");
  // Normalize sentinel body fill color into placeholder so callers can tint any palette hex cleanly
  if (stateColorSentinel) {
    const escHex = stateColorSentinel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    svg = svg.replace(new RegExp(escHex, "gi"), "__BOT_COLOR__");
  }
  return ensureSvgXmlns(svg);
}

function extractDeviceAndOsSvgs() {
  const tabsSrc = readFileSync(path.join(REPO_ROOT, "src", "ui", "public", "mobile-tabs-module.js"), "utf8");
  const attrMatch = tabsSrc.match(/const\s+DEVICE_ICON_SVG_ATTR\s*=\s*'([^']+)';/);
  const svgAttr = attrMatch ? attrMatch[1] : 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  const osBlock = tabsSrc.match(/const\s+OS_BRAND_SVGS\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\);/);
  const devBlock = tabsSrc.match(/const\s+DEVICE_ICON_FALLBACK_SVGS\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\);/);
  if (!osBlock || !devBlock) {
    throw new Error("Could not locate OS_BRAND_SVGS / DEVICE_ICON_FALLBACK_SVGS in mobile-tabs-module.js");
  }
  const parseEntries = (block) => {
    const out = {};
    for (const m of block.matchAll(/([a-z0-9_]+)\s*:\s*['`](<svg[\s\S]*?<\/svg>)['`]/gi)) {
      const expanded = m[2].replace(/\$\{DEVICE_ICON_SVG_ATTR\}/g, svgAttr);
      out[m[1]] = ensureSvgXmlns(expanded);
    }
    return out;
  };
  const osSvgs = parseEntries(osBlock[1]);
  const deviceSvgs = parseEntries(devBlock[1]);
  if (!osSvgs.ios && osSvgs.macos) {
    osSvgs.ios = osSvgs.macos;
  }
  if (!osSvgs.other && deviceSvgs.monitor) {
    osSvgs.other = deviceSvgs.monitor;
  }
  return { osSvgs, deviceSvgs };
}

function generateBotAvatarsTs() {
  const gallerySrc = readFileSync(path.join(REPO_ROOT, "src", "ui", "public", "bot-avatar-gallery.js"), "utf8");
  const iconSvgRaw = normalizeLf(readFileSync(path.join(REPO_ROOT, "src", "ui", "public", "icon.svg"), "utf8"));
  const brandLogoSvg = ensureSvgXmlns(iconSvgRaw);
  const { osSvgs, deviceSvgs } = extractDeviceAndOsSvgs();

  const SENTINEL = "#12ab34";
  const templates = {};
  for (const shape of BOT_AVATAR_GALLERY) {
    const perState = {};
    for (const st of BOT_AVATAR_STATES) {
      const rendered = renderAvatarSvg(shape, {
        color: SENTINEL,
        state: st,
        size: 64,
      });
      perState[st] = expandOpenBotAvatarSvg(rendered, SENTINEL);
    }
    templates[shape.id] = perState;
  }

  const customCallerKeys = ["muse", "mesh", "bot", "local", "client", "unknown"];
  const customCallers = {};
  for (const key of customCallerKeys) {
    const spec = getCustomCallerIconSpec(key);
    customCallers[key] = ensureSvgXmlns(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${spec.viewBox}">${spec.body}</svg>`
    );
  }

  const hash = sha256Lf(gallerySrc + iconSvgRaw);

  return normalizeLf(`// AUTO-GENERATED by packages/client-core/scripts/codegen-ui-assets.mjs.
// Do not edit by hand. Source: bot-avatar-gallery.js, bot-avatar-runtime.js, caller-source.js, icon.svg (${hash}).
import type { BotAvatarState } from "../types/domain.js";
import { resolveEngineIconId, renderEngineIconSvg } from "./generated-engine-icons.js";

export interface BotAvatarDefinition {
  readonly version: number;
  readonly id: string;
  readonly name: string;
  readonly body: { readonly path: string };
  readonly eyes: { readonly x: number; readonly y: number; readonly spacing: number; readonly scale: number };
}

export interface BotAvatarConfig {
  readonly kind: "open-bot-avatar" | "image";
  readonly definition?: BotAvatarDefinition;
  readonly color?: string;
  readonly material?: string;
  readonly url?: string;
}

export interface BotPaletteEntry {
  readonly value: string;
  readonly name: string;
}

export const LOCALMCP_BRAND_LOGO_SVG = ${JSON.stringify(brandLogoSvg)} as const;

export const BOT_AVATAR_GALLERY: readonly BotAvatarDefinition[] = Object.freeze(${JSON.stringify(BOT_AVATAR_GALLERY)});

export const BOT_AVATAR_PALETTE: readonly BotPaletteEntry[] = Object.freeze(${JSON.stringify(BOT_AVATAR_PALETTE)});

export const BOT_AVATAR_DEFAULT_COLORS: Readonly<Record<string, string>> = Object.freeze(${JSON.stringify(BOT_AVATAR_DEFAULT_COLORS)});

export const BOT_AVATAR_STATES: readonly BotAvatarState[] = Object.freeze(${JSON.stringify(BOT_AVATAR_STATES)}) as readonly BotAvatarState[];

export const BOT_AVATAR_SVG_TEMPLATES: Readonly<Record<string, Readonly<Record<BotAvatarState, string>>>> = Object.freeze(${JSON.stringify(templates)});

export const DEVICE_OS_SVGS: Readonly<Record<string, string>> = Object.freeze(${JSON.stringify({ ...deviceSvgs, ...osSvgs })});

export const CUSTOM_CALLER_SVGS: Readonly<Record<string, string>> = Object.freeze(${JSON.stringify(customCallers)});

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const LOCAL_AVATAR_PATH_RE = /^\\/api\\/ui\\/bots\\/avatars\\/[a-f0-9]{16,64}\\.(?:png|webp|jpg|jpeg)$/i;
const BRIGHT_COLORS = BOT_AVATAR_PALETTE.filter((s) => s.value !== "#f4f4f4" && s.value !== "#7a7a7a").map((s) => s.value);

export function hashBotAvatarSeed(seed: string): number {
  const text = String(seed || "bot").trim() || "bot";
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function getGalleryAvatarById(id: string): BotAvatarDefinition | null {
  const clean = String(id || "").trim().toLowerCase();
  return BOT_AVATAR_GALLERY.find((item) => item.id === clean) ?? null;
}

export function defaultColorForShape(id: string, seed = ""): string {
  const listed = BOT_AVATAR_DEFAULT_COLORS[String(id || "").trim().toLowerCase()];
  if (listed) return listed;
  return BRIGHT_COLORS[hashBotAvatarSeed(seed || id) % BRIGHT_COLORS.length] ?? "#dfb053";
}

export function seedBotAvatar(seedName: string): BotAvatarConfig {
  const hash = hashBotAvatarSeed(seedName);
  const shape = BOT_AVATAR_GALLERY[hash % BOT_AVATAR_GALLERY.length] ?? BOT_AVATAR_GALLERY[0]!;
  const color = BRIGHT_COLORS[((hash >>> 8) + (hash % 7)) % BRIGHT_COLORS.length] ?? defaultColorForShape(shape.id);
  return {
    kind: "open-bot-avatar",
    definition: shape,
    color,
    material: "flat",
  };
}

export function safeAvatarImageUrl(value: unknown, options: { readonly allowLocalPath?: boolean } = {}): string {
  const allowLocalPath = options.allowLocalPath !== false;
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (LOCAL_AVATAR_PATH_RE.test(raw)) return allowLocalPath ? raw : "";
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.href : "";
  } catch {
    return "";
  }
}

export function resolveBotAvatarConfig(
  avatar: unknown,
  seedName = "Bot",
  options: { readonly allowLocalPath?: boolean } = {}
): BotAvatarConfig {
  if (typeof avatar === "string") {
    const trimmed = avatar.trim();
    if (trimmed.startsWith("{")) {
      try {
        return resolveBotAvatarConfig(JSON.parse(trimmed), seedName, options);
      } catch {
        // ignore invalid json
      }
    }
    const imgUrl = safeAvatarImageUrl(trimmed, options);
    if (imgUrl) {
      return { kind: "image", url: imgUrl };
    }
    return seedBotAvatar(seedName);
  }
  if (avatar && typeof avatar === "object" && !Array.isArray(avatar)) {
    const rec = avatar as Record<string, unknown>;
    const defCandidate = (rec.kind === "open-bot-avatar" ? rec.definition : rec) as Record<string, unknown> | undefined;
    const rawId = String(defCandidate?.id || "").trim().toLowerCase();
    const galleryDef = getGalleryAvatarById(rawId);
    const rawColor = String(rec.color || "").trim();
    if (galleryDef) {
      return {
        kind: "open-bot-avatar",
        definition: galleryDef,
        color: HEX_COLOR_RE.test(rawColor) ? rawColor.toLowerCase() : defaultColorForShape(galleryDef.id, seedName),
        material: String(rec.material || "flat"),
      };
    }
    if (defCandidate && typeof defCandidate.body === "object" && defCandidate.body && typeof (defCandidate.body as { path?: unknown }).path === "string") {
      return {
        kind: "open-bot-avatar",
        definition: defCandidate as unknown as BotAvatarDefinition,
        color: HEX_COLOR_RE.test(rawColor) ? rawColor.toLowerCase() : defaultColorForShape(rawId || "egg", seedName),
        material: String(rec.material || "flat"),
      };
    }
  }
  return seedBotAvatar(seedName);
}

export function renderBotAvatarSvg(options: {
  readonly shapeId?: string;
  readonly avatar?: unknown;
  readonly seedName?: string;
  readonly state?: BotAvatarState;
  readonly color?: string;
}): string {
  const cfg = options.shapeId
    ? {
        kind: "open-bot-avatar" as const,
        definition: getGalleryAvatarById(options.shapeId) ?? BOT_AVATAR_GALLERY[0]!,
        color: options.color && HEX_COLOR_RE.test(options.color) ? options.color.toLowerCase() : defaultColorForShape(options.shapeId, options.seedName || options.shapeId),
      }
    : resolveBotAvatarConfig(options.avatar, options.seedName || "Bot");
  const shapeId = cfg.definition?.id || "egg";
  const safeState: BotAvatarState = BOT_AVATAR_STATES.includes(options.state ?? "idle") ? (options.state ?? "idle") : "idle";
  const shapeTemplates = BOT_AVATAR_SVG_TEMPLATES[shapeId] ?? BOT_AVATAR_SVG_TEMPLATES.egg!;
  const tpl = shapeTemplates[safeState] ?? shapeTemplates.idle;
  const fill = (options.color && HEX_COLOR_RE.test(options.color) ? options.color : cfg.color) || defaultColorForShape(shapeId, options.seedName || shapeId);
  return tpl.replace(/__BOT_COLOR__/g, fill);
}

export function formatCleanDeviceName(rawLabel: unknown, fallback = "LocalMCP"): string {
  let text = String(rawLabel || "").trim();
  if (!text) return fallback;
  const wrapped = text.match(/^LocalMCP\\s*[(\\uFF08]\\s*(.+?)\\s*[)\\uFF09]$/i);
  if (wrapped && wrapped[1] && wrapped[1].trim()) {
    text = wrapped[1].trim();
  }
  const withoutLocal = text.replace(/\\.local$/i, "").trim();
  return withoutLocal || text || fallback;
}

export type DeviceOsKey = "windows" | "macos" | "linux" | "android" | "ios" | "other";
export type DeviceIconKind = "monitor" | "laptop" | "smartphone" | "server" | "user";

export const DEVICE_OS_ORDER: readonly DeviceOsKey[] = Object.freeze(["windows", "macos", "linux", "android", "ios", "other"]);

const MOBILE_NAME_RE = /android|iphone|ipad|smartphone|(?:^|[\\s._\\-/()[\\]])(?:pixel|galaxy|oneplus|xiaomi|redmi|huawei|oppo|vivo|honor|mobile|phone)(?=$|[\\s._\\-/()[\\]0-9])|\\u624b\\u673a|\\u5b89\\u5353/i;
const DESKTOP_MAC_NAME_RE = /(?:^|[\\s._\\-/()[\\]])(?:imac|mac[\\s._-]?mini|mac[\\s._-]?studio|mac[\\s._-]?pro)(?=$|[\\s._\\-/()[\\]0-9])/i;
const LAPTOP_NAME_RE = /macbook|thinkpad|ideapad|matebook|zenbook|vivobook|chromebook|ultrabook|elitebook|probook|omnibook|zbook|(?:^|[\\s._\\-/()[\\]])(?:mbp|mba|xps|latitude|inspiron|spectre|envy|surface|legion|rog|gram|yoga|laptop|notebook|mac|macos)(?=$|[\\s._\\-/()[\\]0-9])|\\u7b14\\u8bb0\\u672c/i;
const SERVER_NAME_RE = /(?:^|[\\s._\\-/()[\\]])(?:server|vps|nas|cloud|ecs|rack|docker|k8s|cluster|ubuntu|debian|centos|alpine|fedora|homelab)(?=$|[\\s._\\-/()[\\]0-9])|\\u670d\\u52a1\\u5668|\\u4e91\\u4e3b\\u673a/i;
const DESKTOP_PC_NAME_RE = /(?:^|[\\s._\\-/()[\\]])(?:desktop|workstation|tower|windows|win10|win11|win32|win|pc)(?=$|[\\s._\\-/()[\\]0-9])|\\u53f0\\u5f0f|\\u5de5\\u4f5c\\u7ad9/i;

export function resolveDeviceIconKind(device: Record<string, unknown> | string | null | undefined, fallback: DeviceIconKind = "monitor"): DeviceIconKind {
  if (!device) return fallback;
  const dev = typeof device === "string" ? { deviceId: device, alias: device } : device;
  if (dev.isAccount || dev.isHuman || dev.isUser) return "user";
  const explicitKind = String(dev.iconKind || dev.deviceType || dev.kind || dev.type || dev.role || "").trim().toLowerCase();
  if (explicitKind) {
    if (/^(?:user|account|human|contact|member|person)$/.test(explicitKind)) return "user";
    if (/^(?:phone|mobile|smartphone|android|ios|iphone|ipad|tablet)$/.test(explicitKind)) return "smartphone";
    if (/^(?:laptop|notebook|macbook|portable)$/.test(explicitKind)) return "laptop";
    if (/^(?:desktop|monitor|pc|workstation|imac|windows|win|win32)$/.test(explicitKind)) return "monitor";
    if (/^(?:server|cloud|vps|nas|docker|container|rack|linux|node)$/.test(explicitKind)) return "server";
  }
  const deviceId = String(dev.deviceId || dev.hubId || dev.id || "").trim();
  if (/^(?:android|and|ios|mobile|phone)[_-]/i.test(deviceId)) return "smartphone";
  if (/^(?:user|usr|acct|account|human)[_-]/i.test(deviceId)) return "user";
  const labels = [dev.hostname, dev.alias, dev.name, dev.serverName, dev.displayName, dev.model].map((v) => String(v || "").trim()).filter(Boolean);
  if (labels.some((s) => MOBILE_NAME_RE.test(s))) return "smartphone";
  if (labels.some((s) => DESKTOP_MAC_NAME_RE.test(s))) return "monitor";
  if (labels.some((s) => LAPTOP_NAME_RE.test(s))) return "laptop";
  if (labels.some((s) => SERVER_NAME_RE.test(s))) return "server";
  if (labels.some((s) => DESKTOP_PC_NAME_RE.test(s))) return "monitor";
  if (/^(?:mac|darwin|osx)[_-]/i.test(deviceId)) return "laptop";
  if (/^(?:win|windows|pc)[_-]/i.test(deviceId)) return "monitor";
  if (/^(?:lnx|linux|srv|server|vps|cloud)[_-]/i.test(deviceId)) return "server";
  return fallback;
}

export function resolveDeviceOsKey(device: Record<string, unknown> | string | null | undefined): DeviceOsKey {
  if (!device) return "other";
  if (typeof device === "string") {
    const k = device.trim().toLowerCase();
    if (k === "windows" || k === "macos" || k === "linux" || k === "android" || k === "ios" || k === "other") return k;
    return resolveDeviceOsKey({ platform: device, deviceId: device, alias: device });
  }
  const osFields = [device.platform, device.os, device.osLabel].map((v) => String(v || "").trim()).filter(Boolean);
  if (osFields.some((s) => /win32|win64|windows|\\bwin\\b/i.test(s))) return "windows";
  if (osFields.some((s) => /darwin|macos|mac\\s*os|osx/i.test(s))) return "macos";
  if (osFields.some((s) => /android/i.test(s))) return "android";
  if (osFields.some((s) => /ios|iphoneos|ipados/i.test(s))) return "ios";
  if (osFields.some((s) => /linux|ubuntu|debian|centos|alpine|fedora|freebsd/i.test(s))) return "linux";
  const labels = [device.hostname, device.alias, device.name, device.displayName, device.model].map((v) => String(v || "").trim()).filter(Boolean);
  if (labels.some((s) => /iphone|ipad|ios/i.test(s))) return "ios";
  if (labels.some((s) => /android|pixel|galaxy|oneplus|xiaomi|redmi|huawei|oppo|vivo|honor/i.test(s))) return "android";
  if (labels.some((s) => /macbook|imac|mac[\\s._-]?(?:mini|studio|pro)|\\b(?:mac|mbp|mba)\\b/i.test(s))) return "macos";
  if (labels.some((s) => /ubuntu|debian|centos|alpine|fedora|linux|vps|server|nas|docker|k8s/i.test(s))) return "linux";
  if (labels.some((s) => /windows|win10|win11|win32|desktop|pc/i.test(s))) return "windows";
  const iconKind = resolveDeviceIconKind(device);
  if (iconKind === "laptop") return "macos";
  if (iconKind === "server") return "linux";
  if (iconKind === "smartphone") return "android";
  if (iconKind === "monitor") return "windows";
  return "other";
}

export function getDeviceOsLabel(deviceOrOsKey: Record<string, unknown> | string | null | undefined): string {
  const key = resolveDeviceOsKey(deviceOrOsKey);
  if (key === "windows") return "Windows";
  if (key === "macos") return "macOS";
  if (key === "linux") return "Linux";
  if (key === "android") return "Android";
  if (key === "ios") return "iOS";
  return "Other";
}

export function renderDeviceOsIconSvg(
  deviceOrKey: Record<string, unknown> | string | null | undefined,
  options: { readonly color?: string; readonly preferOsBrand?: boolean } = {}
): string {
  const preferBrand = options.preferOsBrand !== false;
  const osKey = resolveDeviceOsKey(deviceOrKey);
  const kind = resolveDeviceIconKind(deviceOrKey);
  let svg = (preferBrand && DEVICE_OS_SVGS[osKey]) || DEVICE_OS_SVGS[kind] || DEVICE_OS_SVGS.monitor!;
  if (options.color) {
    svg = svg.replace(/currentColor/g, options.color);
  }
  return svg;
}

export function groupDevicesByOs<T extends Record<string, unknown>>(devices: readonly T[]): readonly { readonly kind: DeviceOsKey; readonly label: string; readonly items: readonly T[] }[] {
  const buckets = new Map<DeviceOsKey, T[]>();
  for (const key of DEVICE_OS_ORDER) buckets.set(key, []);
  for (const dev of devices) {
    const key = resolveDeviceOsKey(dev);
    buckets.get(key)!.push(dev);
  }
  const out: { kind: DeviceOsKey; label: string; items: T[] }[] = [];
  for (const key of DEVICE_OS_ORDER) {
    const items = buckets.get(key)!;
    if (items.length > 0) {
      out.push({ kind: key, label: getDeviceOsLabel(key), items });
    }
  }
  return out;
}

export interface ParsedCallerSource {
  readonly key: string;
  readonly label: string;
  readonly raw: string;
  readonly iconKind: "engine" | "custom";
  readonly engineId: string;
  readonly customId: string;
  readonly isUnknown: boolean;
  readonly isMuted: boolean;
}

const CALLER_LABELS: Readonly<Record<string, string>> = Object.freeze({
  gemini: "Gemini",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
  claude: "Claude",
  opencode: "OpenCode",
  mimo: "MiMo",
  openclaw: "OpenClaw",
  hermes: "Hermes",
  workbuddy: "WorkBuddy",
  zcode: "ZCode",
  codebuddy: "CodeBuddy",
  windsurf: "Windsurf",
  copilot: "Copilot",
  kiro: "Kiro",
  trae: "Trae",
  kimi: "Kimi",
  qwen: "Qwen",
  qoder: "Qoder",
  factory: "Factory",
  grok: "Grok",
  dsh: "DSH",
  doubao: "Doubao",
  pi: "Pi",
  amp: "Amp",
  devin: "Devin",
  roocode: "Roo",
  kilocode: "Kilo",
  openhands: "OpenHands",
  mistral: "Mistral",
  muse: "Muse",
  grokbot: "Grok Bot",
  mesh: "Mesh",
  bot: "Bot",
});

const CALLER_PREFIX_RULES: readonly { readonly re: RegExp; readonly engineId?: string; readonly customId?: string }[] = Object.freeze([
  { re: /^(?:google[-_\\s]?)?gemini(?:[\\s/:_-]|$)/i, engineId: "gemini" },
  { re: /^(?:openai[-_\\s]?)?codex(?:[\\s/:_-]|$)/i, engineId: "codex" },
  { re: /^(?:cursor|grok[-_\\s]?build)(?:[\\s/:_-]|$)/i, engineId: "cursor" },
  { re: /^(?:xai[-_\\s]?)?grok[-_\\s]?bot(?:[\\s/:_-]|$)/i, engineId: "grokbot" },
  { re: /^(?:xai[-_\\s]?)?grok(?:[\\s/:_-]|$)/i, engineId: "grok" },
  { re: /^(?:bytedance[-_\\s]?)?(?:doubao|\\u8c46\\u5305)(?:[\\s/:_-]|$)/i, engineId: "doubao" },
  { re: /^(?:antigravity|agy|ag)(?:[\\s/:_-]|$)/i, engineId: "antigravity" },
  { re: /^(?:anthropic[-_\\s]?)?claude(?:[\\s/:_-]|$)/i, engineId: "claude" },
  { re: /^(?:xiaomi[-_\\s]?)?mimo(?:[-_\\s]?code)?(?:[\\s/:_-]|$)/i, engineId: "mimo" },
  { re: /^(?:muse[-_\\s]?custom[-_\\s]?connector|muse)(?:[\\s/:_-]|$)/i, customId: "muse" },
  { re: /^(?:localmcp[-_\\s]?mesh|mesh)(?:[\\s/:_-]|$)/i, customId: "mesh" },
  { re: /^(?:localmcp[-_\\s]?bot|bot)(?:[\\s/:_-]|$)/i, customId: "bot" },
]);

const CALLER_LOOPBACK_RE = /^(?:loopback|localhost|127\\.0\\.0\\.1|\\[?::1\\]?|local(?:[-_:]|$)|curl|node|python3?|pwsh|powershell|script|bash|sh|cli(?:-script)?)(?:[\\s/:_-]|$)/i;

function titleCaseToken(token: string): string {
  const clean = String(token || "").trim();
  if (!clean) return "";
  if (clean.length <= 3) return clean.toUpperCase();
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

export function parseCallerSource(rawCaller: unknown, labels?: { readonly unknown?: string; readonly local?: string }): ParsedCallerSource {
  const raw = rawCaller == null ? "" : String(rawCaller).trim();
  const unknownLabel = labels?.unknown || "Unknown";
  const localLabel = labels?.local || "Local";
  if (!raw) {
    return { key: "unknown", label: unknownLabel, raw: "", iconKind: "custom", engineId: "", customId: "unknown", isUnknown: true, isMuted: true };
  }
  for (const rule of CALLER_PREFIX_RULES) {
    if (rule.re.test(raw)) {
      if (rule.engineId) {
        return { key: rule.engineId, label: CALLER_LABELS[rule.engineId] ?? titleCaseToken(rule.engineId), raw, iconKind: "engine", engineId: rule.engineId, customId: "", isUnknown: false, isMuted: false };
      }
      const cid = rule.customId || "client";
      return { key: cid, label: CALLER_LABELS[cid] ?? titleCaseToken(cid), raw, iconKind: "custom", engineId: "", customId: cid, isUnknown: false, isMuted: false };
    }
  }
  if (CALLER_LOOPBACK_RE.test(raw)) {
    return { key: "local", label: localLabel, raw, iconKind: "custom", engineId: "", customId: "local", isUnknown: false, isMuted: false };
  }
  const headToken = raw.split(/[\\s/:@|()]+/)[0] || raw;
  const resolved = resolveEngineIconId(headToken);
  if (resolved !== "fallback") {
    return { key: resolved, label: CALLER_LABELS[resolved] ?? titleCaseToken(resolved), raw, iconKind: "engine", engineId: resolved, customId: "", isUnknown: false, isMuted: false };
  }
  const shortHead = headToken.length > 12 ? \`\${headToken.slice(0, 11)}...\` : headToken;
  return { key: "client", label: shortHead || unknownLabel, raw, iconKind: "custom", engineId: "", customId: "client", isUnknown: false, isMuted: false };
}

export function renderCallerSourceIconSvg(
  source: ParsedCallerSource | unknown,
  options: { readonly color?: string } = {}
): string {
  const info: ParsedCallerSource =
    source && typeof source === "object" && "iconKind" in source
      ? (source as ParsedCallerSource)
      : parseCallerSource(source);
  if (info.iconKind === "engine" && info.engineId) {
    return renderEngineIconSvg(info.engineId, options);
  }
  let svg = CUSTOM_CALLER_SVGS[info.customId] ?? CUSTOM_CALLER_SVGS.unknown!;
  if (options.color) {
    svg = svg.replace(/currentColor/g, options.color);
  }
  return svg;
}
`);
}

function generateUserMessageCollapseTs() {
  const srcPath = path.join(REPO_ROOT, "src", "ui", "public", "user-message-collapse.js");
  const srcHash = sha256Lf(readFileSync(srcPath, "utf8"));
  return normalizeLf(`// AUTO-GENERATED by packages/client-core/scripts/codegen-ui-assets.mjs.
// Do not edit by hand. Source: src/ui/public/user-message-collapse.js (${srcHash}).

export const USER_MSG_COLLAPSE_MAX_LINES = 10 as const;
export const USER_MSG_COLLAPSE_MAX_CHARS = 480 as const;
export const INBOUND_COLLAB_COLLAPSE_MAX_LINES = 3 as const;
export const INBOUND_COLLAB_COLLAPSE_MAX_CHARS = 160 as const;

export interface MessageCollapseAnalysis {
  readonly shouldCollapse: boolean;
  readonly lineCount: number;
  readonly charCount: number;
}

export interface ParsedSkillRef {
  readonly name: string;
  readonly path: string;
  readonly description: string;
}

export interface InlineTriggerMatch {
  readonly query: string;
  readonly token: string;
  readonly prefixChar: string;
  readonly index: number;
}

export function analyzeMessageCollapse(
  text: unknown,
  options: { readonly maxLines?: number; readonly maxChars?: number } = {}
): MessageCollapseAnalysis {
  const maxLines = options.maxLines ?? USER_MSG_COLLAPSE_MAX_LINES;
  const maxChars = options.maxChars ?? USER_MSG_COLLAPSE_MAX_CHARS;
  const normalized = String(text ?? "").replace(/\\r\\n?/g, "\\n").replace(/\\n+$/, "");
  if (!normalized) {
    return { shouldCollapse: false, lineCount: 0, charCount: 0 };
  }
  const lineCount = normalized.split("\\n").length;
  const charCount = normalized.length;
  return {
    shouldCollapse: lineCount > maxLines || charCount > maxChars,
    lineCount,
    charCount,
  };
}

export function analyzeUserMessageCollapse(text: unknown): MessageCollapseAnalysis {
  return analyzeMessageCollapse(text, {
    maxLines: USER_MSG_COLLAPSE_MAX_LINES,
    maxChars: USER_MSG_COLLAPSE_MAX_CHARS,
  });
}

export function analyzeInboundCollabCollapse(text: unknown): MessageCollapseAnalysis {
  return analyzeMessageCollapse(text, {
    maxLines: INBOUND_COLLAB_COLLAPSE_MAX_LINES,
    maxChars: INBOUND_COLLAB_COLLAPSE_MAX_CHARS,
  });
}

export function shouldCollapseUserMessage(
  text: unknown,
  options: { readonly isInboundCollab?: boolean } = {}
): boolean {
  if (options.isInboundCollab) {
    return analyzeInboundCollabCollapse(text).shouldCollapse;
  }
  return analyzeUserMessageCollapse(text).shouldCollapse;
}

export function getUserMessageCollapseKey(
  scopeId: string,
  item: { readonly seq?: number | string | null; readonly _optimisticId?: string } | null | undefined,
  idx = 0
): string {
  const scope = String(scopeId || "session");
  if (item && item.seq !== undefined && item.seq !== null && String(item.seq).trim() !== "") {
    return \`\${scope}::u::\${String(item.seq).trim()}\`;
  }
  if (item && item._optimisticId) {
    return \`\${scope}::uopt::\${String(item._optimisticId)}\`;
  }
  return \`\${scope}::uidx::\${Number.isFinite(Number(idx)) ? Number(idx) : 0}\`;
}

function parseSkillBulletLine(rawBody: string): ParsedSkillRef | null {
  const body = String(rawBody || "").trim();
  if (!body) return null;
  const withPath = body.match(/^([^(:]+?)\\s*\\(([^)\\n]+)\\)(?:\\s*:\\s*([\\s\\S]*))?$/);
  if (withPath && withPath[1]) {
    const name = withPath[1].trim();
    const skillPath = String(withPath[2] || "").trim();
    const description = String(withPath[3] || "").trim();
    if (name) return { name, path: skillPath, description };
  }
  const withDesc = body.match(/^([^:\\n]+?)\\s*:\\s*([\\s\\S]+)$/);
  if (withDesc && withDesc[1]) {
    const name = withDesc[1].trim();
    const description = String(withDesc[2] || "").trim();
    if (name && name.length <= 80 && !/\\s{2,}/.test(name)) {
      return { name, path: "", description };
    }
  }
  return { name: body, path: "", description: "" };
}

export function parseUserMessageSkillReferences(rawText: unknown): {
  readonly cleanText: string;
  readonly skills: readonly ParsedSkillRef[];
} {
  const text = String(rawText ?? "");
  if (!text || !text.includes("[SKILL REFERENCES]")) {
    return { cleanText: text, skills: [] };
  }
  const lines = text.replace(/\\r\\n?/g, "\\n").split("\\n");
  const skills: ParsedSkillRef[] = [];
  const seen = new Set<string>();
  const keptLines: string[] = [];
  let i = 0;

  while (i < lines.length) {
    if ((lines[i] ?? "").trim() !== "[SKILL REFERENCES]") {
      keptLines.push(lines[i] ?? "");
      i += 1;
      continue;
    }
    let j = i + 1;
    let sawHeader = false;
    if (j < lines.length && /^Read and follow\\b.*SKILL\\.md\\b/i.test((lines[j] ?? "").trim())) {
      sawHeader = true;
      j += 1;
    }
    const blockItems: ParsedSkillRef[] = [];
    while (j < lines.length) {
      const trimmed = (lines[j] ?? "").trim();
      if (!trimmed) break;
      if (!trimmed.startsWith("- ")) break;
      const parsed = parseSkillBulletLine(trimmed.slice(2));
      if (parsed) blockItems.push(parsed);
      j += 1;
    }
    if (sawHeader || blockItems.length > 0) {
      for (const item of blockItems) {
        const key = \`\${item.name.toLowerCase()}\\0\${item.path}\`;
        if (!seen.has(key)) {
          seen.add(key);
          skills.push(item);
        }
      }
      while (j < lines.length && !(lines[j] ?? "").trim()) {
        j += 1;
      }
      i = j;
      continue;
    }
    keptLines.push(lines[i] ?? "");
    i += 1;
  }
  return {
    cleanText: keptLines.join("\\n").replace(/^\\s*\\n+|\\n+\\s*$/g, ""),
    skills,
  };
}

export function mergeUserMessageSkills(
  parsedSkills: readonly (string | ParsedSkillRef)[] = [],
  structuredSkills: readonly (string | ParsedSkillRef)[] = []
): readonly ParsedSkillRef[] {
  const out: ParsedSkillRef[] = [];
  const byName = new Map<string, { name: string; path: string; description: string }>();
  const addItem = (raw: string | ParsedSkillRef | null | undefined) => {
    if (!raw) return;
    const item =
      typeof raw === "string"
        ? { name: raw.trim(), path: "", description: "" }
        : {
            name: String(raw.name || "").trim(),
            path: String(raw.path || "").trim(),
            description: String(raw.description || "").trim(),
          };
    if (!item.name) return;
    const key = item.name.toLowerCase();
    const existing = byName.get(key);
    if (existing) {
      if (!existing.path && item.path) existing.path = item.path;
      if (!existing.description && item.description) existing.description = item.description;
      return;
    }
    byName.set(key, item);
    out.push(item);
  };
  for (const s of parsedSkills) addItem(s);
  for (const s of structuredSkills) addItem(s);
  return out;
}

const INLINE_SLASH_TRIGGER_RE = /(^|[\\s\\n,;!?(\\[{<"'\\\`]|[^\\x00-\\x7F])(\\/([^\\s/]{0,64}))$/;
const INLINE_AT_TRIGGER_RE = /(^|[\\s\\n,;!?(\\[{<"'\\\`]|[^\\x00-\\x7F])(@([^\\s@]{0,48}))$/;
const INLINE_SKILL_TOKEN_RE = /(?:^|[\\s\\n,;!?(\\[{<"'\\\`]|[^\\x00-\\x7F])\\/([a-z0-9][a-z0-9_:-]{0,63})(?=$|[^a-z0-9_:/\\\\-])/gi;
const OPENING_NO_SPACE_BEFORE_RE = /[\\s\\n(\\[{<"'\\\`(\\u3010\\u300c\\u300e\\u300a\\uff08]$/;
const NO_SPACE_AFTER_RE = /^[\\s\\n,.;:!?\\)\\]}>"'\\\`\\uff0c\\u3002\\u3001\\uff1b\\uff1a\\uff01\\uff1f\\uff09\\u3011\\u300d\\u300f\\u300b]/;

export function matchInlineSlashTrigger(textBeforeCaret: string): (InlineTriggerMatch & { readonly slashIndex: number }) | null {
  const before = String(textBeforeCaret ?? "");
  const m = before.match(INLINE_SLASH_TRIGGER_RE);
  if (!m) return null;
  const prefixChar = m[1] ?? "";
  const token = m[2] ?? "/";
  const query = m[3] ?? "";
  const slashIndex = before.length - token.length;
  return { query, token, prefixChar, index: slashIndex, slashIndex };
}

export function matchInlineAtTrigger(textBeforeCaret: string): (InlineTriggerMatch & { readonly atIndex: number }) | null {
  const before = String(textBeforeCaret ?? "");
  const m = before.match(INLINE_AT_TRIGGER_RE);
  if (!m) return null;
  const prefixChar = m[1] ?? "";
  const token = m[2] ?? "@";
  const query = m[3] ?? "";
  const atIndex = before.length - token.length;
  return { query, token, prefixChar, index: atIndex, atIndex };
}

export function insertInlineToken(
  text: string,
  caretPos: number,
  prefix: "/" | "@",
  tokenName: string
): { readonly text: string; readonly caret: number } {
  const raw = String(text ?? "");
  const pos = Math.max(0, Math.min(raw.length, Number.isFinite(Number(caretPos)) ? Number(caretPos) : raw.length));
  const cleanName = String(tokenName || "").trim().replace(prefix === "/" ? /^\\/+/ : /^@+/, "");
  if (!cleanName) return { text: raw, caret: pos };
  const before = raw.slice(0, pos);
  const after = raw.slice(pos);
  const token = \`\${prefix}\${cleanName}\`;
  let baseBefore = before;
  const hit = prefix === "/" ? matchInlineSlashTrigger(before) : matchInlineAtTrigger(before);
  if (hit) {
    baseBefore = before.slice(0, hit.index);
  } else if (!after && before.trim() === prefix) {
    baseBefore = "";
  }
  const leadSpace = baseBefore && !OPENING_NO_SPACE_BEFORE_RE.test(baseBefore) ? " " : "";
  if (after.startsWith(" ")) {
    const nextBefore = \`\${baseBefore}\${leadSpace}\${token}\`;
    return { text: \`\${nextBefore}\${after}\`, caret: nextBefore.length + 1 };
  }
  const trailSpace = !after || !NO_SPACE_AFTER_RE.test(after) ? " " : "";
  const nextBefore = \`\${baseBefore}\${leadSpace}\${token}\${trailSpace}\`;
  return { text: \`\${nextBefore}\${after}\`, caret: nextBefore.length };
}

export function insertInlineSkillToken(
  text: string,
  caretPos: number,
  skillName: string,
  options: { readonly replaceSlashToken?: boolean } = {}
): { readonly text: string; readonly caret: number } {
  if (options.replaceSlashToken === false) {
    const raw = String(text ?? "");
    const pos = Math.max(0, Math.min(raw.length, Number.isFinite(Number(caretPos)) ? Number(caretPos) : raw.length));
    const before = raw.slice(0, pos);
    const after = raw.slice(pos);
    const token = \`/\${String(skillName || "").trim().replace(/^\\/+/, "")}\`;
    const leadSpace = before && !OPENING_NO_SPACE_BEFORE_RE.test(before) ? " " : "";
    const trailSpace = !after || !NO_SPACE_AFTER_RE.test(after) ? " " : "";
    const nextBefore = \`\${before}\${leadSpace}\${token}\${trailSpace}\`;
    return { text: \`\${nextBefore}\${after}\`, caret: nextBefore.length };
  }
  return insertInlineToken(text, caretPos, "/", skillName);
}

export function extractInlineSkillNames(
  text: string,
  availableSkills: readonly (string | { readonly name?: string })[] = []
): readonly string[] {
  const raw = String(text ?? "");
  if (!raw || !raw.includes("/")) return [];
  const byLower = new Map<string, string>();
  for (const item of availableSkills) {
    const name = typeof item === "string" ? item.trim() : String(item?.name || "").trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (!byLower.has(key)) byLower.set(key, name);
  }
  if (byLower.size === 0) return [];
  const stripped = raw.replace(/\`\`\`[\\s\\S]*?\`\`\`/g, "\\n");
  const out: string[] = [];
  const seen = new Set<string>();
  const re = new RegExp(INLINE_SKILL_TOKEN_RE.source, "gi");
  let match: RegExpExecArray | null = null;
  while ((match = re.exec(stripped)) !== null) {
    const key = String(match[1] || "").trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    const canonical = byLower.get(key);
    if (!canonical) continue;
    seen.add(key);
    out.push(canonical);
  }
  return out;
}
`);
}

const c1 = syncFile(OUT_ENGINE_ICONS, generateEngineIconsTs());
const c2 = syncFile(OUT_BOT_AVATARS, generateBotAvatarsTs());
const c3 = syncFile(OUT_MSG_COLLAPSE, generateUserMessageCollapseTs());

if (CHECK_ONLY) {
  console.log("client-core UI assets codegen check OK (zero drift)");
} else {
  console.log(
    `client-core UI assets codegen complete: engine-icons=${c1 ? "updated" : "unchanged"}, bot-avatars=${c2 ? "updated" : "unchanged"}, message-collapse=${c3 ? "updated" : "unchanged"}`
  );
}
