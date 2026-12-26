import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMMAND_I18N_CATALOG,
  PERM_I18N_DESCRIPTIONS,
  SUPPORTED_UI_LOCALES,
  TOOL_I18N_CATALOG,
  UI_LOCALES,
} from "../../../src/ui/copy.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(SCRIPT_DIR, "..");
const REPO_ROOT = path.resolve(PKG_ROOT, "..", "..");
const COPY_SOURCE_PATH = path.join(REPO_ROOT, "src", "ui", "copy.js");
const OUT_DIR = path.join(PKG_ROOT, "src", "i18n");
const GENERATED_TS_PATH = path.join(OUT_DIR, "generated.ts");
const BRIDGE_DTS_PATH = path.join(OUT_DIR, "copy-bridge.d.ts");

const CHECK_ONLY = process.argv.includes("--check");
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;
const IDENT_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

function normalizeLf(text) {
  return String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function sha256Lf(text) {
  return createHash("sha256").update(normalizeLf(text), "utf8").digest("hex");
}

function extractPlaceholders(raw) {
  const names = new Set();
  for (const m of String(raw || "").matchAll(PLACEHOLDER_RE)) {
    if (m[1]) names.add(m[1]);
  }
  return [...names].sort();
}

function propKey(key) {
  return IDENT_RE.test(key) ? key : JSON.stringify(key);
}

function walkLeafMap(node, prefix = "", out = new Map()) {
  if (typeof node === "string") {
    out.set(prefix, { kind: "string", value: node, placeholders: extractPlaceholders(node) });
    return out;
  }
  if (Array.isArray(node)) {
    out.set(prefix, {
      kind: "array",
      length: node.length,
      items: node.map((item) => (typeof item === "string" ? item : JSON.stringify(item))),
    });
    node.forEach((item, idx) => {
      if (typeof item === "string") {
        out.set(`${prefix}[${idx}]`, { kind: "string", value: item, placeholders: extractPlaceholders(item) });
      }
    });
    return out;
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      walkLeafMap(v, prefix ? `${prefix}.${k}` : k, out);
    }
  }
  return out;
}

function assertNineLocaleParity() {
  const zh = UI_LOCALES.zh;
  if (!zh) throw new Error("UI_LOCALES.zh is missing in src/ui/copy.js");
  const zhMap = walkLeafMap(zh);
  const zhKeys = [...zhMap.keys()].sort();
  for (const locale of SUPPORTED_UI_LOCALES) {
    const dict = UI_LOCALES[locale];
    if (!dict) throw new Error(`UI_LOCALES[${locale}] is missing`);
    const locMap = walkLeafMap(dict);
    const locKeys = [...locMap.keys()].sort();
    if (locKeys.length !== zhKeys.length) {
      const missing = zhKeys.filter((k) => !locMap.has(k));
      const extra = locKeys.filter((k) => !zhMap.has(k));
      throw new Error(
        `Locale parity mismatch for ${locale}: missing=[${missing.slice(0, 10).join(", ")}] extra=[${extra.slice(0, 10).join(", ")}]`
      );
    }
    for (const key of zhKeys) {
      const ref = zhMap.get(key);
      const cur = locMap.get(key);
      if (!cur || cur.kind !== ref.kind) {
        throw new Error(`Locale shape mismatch for ${locale}.${key}`);
      }
      if (ref.kind === "array" && cur.length !== ref.length) {
        throw new Error(`Locale array length mismatch for ${locale}.${key}: ${cur.length} !== ${ref.length}`);
      }
      if (ref.kind === "string" && key !== "langCode" && !key.includes("[")) {
        const refPh = ref.placeholders.join(",");
        const curPh = cur.placeholders.join(",");
        if (refPh !== curPh) {
          throw new Error(`Placeholder mismatch for ${locale}.${key}: expected {${refPh}} got {${curPh}}`);
        }
      }
    }
  }
  return zhMap;
}

function emitTsTypeForNode(node, indent = 2, pathPrefix = "") {
  const pad = " ".repeat(indent);
  const innerPad = " ".repeat(indent + 2);
  if (typeof node === "string") {
    return "string";
  }
  if (Array.isArray(node)) {
    return "readonly string[]";
  }
  if (node && typeof node === "object") {
    const entries = Object.entries(node);
    const lines = entries.map(([k, v]) => {
      const nextPath = pathPrefix ? `${pathPrefix}.${k}` : k;
      if (k === "langCode" && pathPrefix === "") {
        return `${innerPad}readonly ${propKey(k)}: UiLocaleCode;`;
      }
      const valueType = emitTsTypeForNode(v, indent + 2, nextPath);
      return `${innerPad}readonly ${propKey(k)}: ${valueType};`;
    });
    return `{\n${lines.join("\n")}\n${pad}}`;
  }
  return "unknown";
}

function emitStringUnion(keys) {
  if (keys.length === 0) return "never";
  return keys.map((k) => `\n  | ${JSON.stringify(k)}`).join("");
}

function collectTypedKeyBuckets(zhMap) {
  const plainKeys = [];
  const templateEntries = [];
  const arrayKeys = [];
  for (const [key, meta] of [...zhMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (key.includes("[")) continue;
    if (meta.kind === "array") {
      arrayKeys.push(key);
      continue;
    }
    if (meta.kind === "string") {
      if (meta.placeholders.length === 0) {
        plainKeys.push(key);
      } else {
        templateEntries.push([key, meta.placeholders]);
      }
    }
  }
  return { plainKeys, templateEntries, arrayKeys };
}

function buildGeneratedTs() {
  const copySource = readFileSync(COPY_SOURCE_PATH, "utf8");
  const sourceHash = sha256Lf(copySource);
  const zhMap = assertNineLocaleParity();
  const { plainKeys, templateEntries, arrayKeys } = collectTypedKeyBuckets(zhMap);

  const localeLiteral = SUPPORTED_UI_LOCALES.map((loc) => JSON.stringify(loc)).join(", ");
  const toolKeys = Object.keys(TOOL_I18N_CATALOG).sort();
  const commandKeys = Object.keys(COMMAND_I18N_CATALOG).sort();
  const permKeys = Object.keys(PERM_I18N_DESCRIPTIONS).sort();

  const uiCopyInterfaceBody = emitTsTypeForNode(UI_LOCALES.zh, 0, "");
  const templateInterfaceLines = templateEntries.map(([key, placeholders]) => {
    const paramsType = placeholders.map((p) => `readonly ${propKey(p)}: string | number`).join("; ");
    return `  readonly ${JSON.stringify(key)}: { ${paramsType} };`;
  });

  const leafCount = plainKeys.length + templateEntries.length + arrayKeys.length;

  return normalizeLf(`// AUTO-GENERATED by packages/client-core/scripts/generate-i18n.mjs.
// Do not edit by hand. Source of truth: src/ui/copy.js (SHA-256: ${sourceHash}).

export const SUPPORTED_LOCALE_CODES = [${localeLiteral}] as const;

export type UiLocaleCode = (typeof SUPPORTED_LOCALE_CODES)[number];

export type UiLocalePreference = "auto" | UiLocaleCode;

export const COPY_SOURCE_SHA256 = ${JSON.stringify(sourceHash)} as const;

export const UI_COPY_LEAF_COUNT = ${leafCount} as const;

export const UI_COPY_PLAIN_KEY_COUNT = ${plainKeys.length} as const;

export const UI_COPY_TEMPLATE_KEY_COUNT = ${templateEntries.length} as const;

export interface UiCopy ${uiCopyInterfaceBody}

export type UiCopyPlainKey =${emitStringUnion(plainKeys)};

export interface UiCopyTemplateParams {
${templateInterfaceLines.join("\n")}
}

export type UiCopyTemplateKey = keyof UiCopyTemplateParams;

export type UiCopyArrayKey =${emitStringUnion(arrayKeys)};

export type UiCopyKey = UiCopyPlainKey | UiCopyTemplateKey;

export type ToolCatalogKey =${emitStringUnion(toolKeys)};

export type CommandCatalogKey =${emitStringUnion(commandKeys)};

export type PermCatalogKey =${emitStringUnion(permKeys)};

export type UiLocalesMap = Readonly<Record<UiLocaleCode, UiCopy>>;

export interface LocalizedUpdatePayload {
  readonly notes?: readonly string[];
  readonly notesI18n?: Partial<Record<UiLocaleCode, readonly string[]>>;
  readonly summary?: string;
  readonly summaryI18n?: Partial<Record<UiLocaleCode, string>>;
  readonly highlights?: readonly string[];
}

export interface LocalizedToolMeta {
  readonly id: string;
  readonly raw: string;
  readonly name: string;
  readonly description: string;
  readonly known: boolean;
}

export interface LocalizedCommandMeta {
  readonly id: string;
  readonly raw: string;
  readonly label: string;
  readonly description: string;
  readonly localized: boolean;
}

export interface AgentAvailabilityHintInput {
  readonly engine?: string;
  readonly label?: string;
  readonly agentIssue?: string;
  readonly issue?: string;
  readonly agentActivationMode?: string;
  readonly activationMode?: string;
  readonly agentNextStep?: string;
  readonly nextStep?: string;
  readonly executable?: string;
  readonly acpCommand?: string;
  readonly hostLabel?: string;
}
`);
}

function buildBridgeDts() {
  return normalizeLf(`// AUTO-GENERATED by packages/client-core/scripts/generate-i18n.mjs.
import type {
  AgentAvailabilityHintInput,
  CommandCatalogKey,
  LocalizedCommandMeta,
  LocalizedToolMeta,
  LocalizedUpdatePayload,
  PermCatalogKey,
  ToolCatalogKey,
  UiCopy,
  UiLocaleCode,
  UiLocalePreference,
  UiLocalesMap,
} from "./generated.js";

export const SUPPORTED_UI_LOCALES: readonly UiLocaleCode[];
export const UI_LOCALES: UiLocalesMap;
export const UI_COPY: UiCopy;
export const TOOL_I18N_CATALOG: Readonly<Record<ToolCatalogKey, Readonly<Record<UiLocaleCode, readonly [string, string]>>>>;
export const COMMAND_I18N_CATALOG: Readonly<Record<CommandCatalogKey, Readonly<Record<UiLocaleCode, readonly [string, string]>>>>;
export const PERM_I18N_DESCRIPTIONS: Readonly<Record<PermCatalogKey, Readonly<Record<UiLocaleCode, string>>>>;

export function normalizeUiLocale(raw?: string, fallback?: string): UiLocaleCode | "";
export function resolveUiLocale(pref?: UiLocalePreference | string, systemLocale?: string): UiLocaleCode;
export function getUiCopy(pref?: UiLocalePreference | string, systemLocale?: string): UiCopy;
export function pickLocalizedNotes(updateInfo: LocalizedUpdatePayload | null | undefined, pref?: UiLocalePreference | string, systemLocale?: string): readonly string[];
export function pickLocalizedSummary(updateInfo: LocalizedUpdatePayload | null | undefined, pref?: UiLocalePreference | string, systemLocale?: string): string;
export function pickLocalizedHighlights(updateInfo: LocalizedUpdatePayload | null | undefined, pref?: UiLocalePreference | string, systemLocale?: string, limit?: number): readonly string[];
export function detectSystemLocale(): string;
export function resolveRuntimeLocale(pref?: UiLocalePreference | string, explicitSystemLocale?: string): UiLocaleCode;
export function localizeRuntimeStatusText(
  rawText: string,
  options?: { readonly copy?: UiCopy | null; readonly locale?: string; readonly engine?: string; readonly engineLabel?: string }
): string;
export function resolveTimelineEmptyHint(detail: unknown, copyOrLocale?: UiCopy | string | null): string;
export function isPlaceholderModelName(raw?: string): boolean;
export function localizeQuotaGroupName(raw?: string, copyOrLocale?: UiCopy | string | null): string;
export function localizeQuotaWindowLabel(raw?: string, copyOrLocale?: UiCopy | string | null): string;
export function localizeQuotaBucketLabel(
  bucket: Readonly<Record<string, unknown>>,
  copyOrLocale?: UiCopy | string | null,
  options?: { readonly includeGroup?: boolean; readonly groupName?: string }
): string;
export function localizePlanType(raw?: string, copyOrLocale?: UiCopy | string | null): string;
export function formatCreditsBalance(raw: unknown, copyOrLocale?: UiCopy | string | null): string;
export function formatQuotaResetLocalized(raw: unknown, copyOrLocale?: UiCopy | string | null): string;
export function resolveAgentAvailabilityHint(row?: AgentAvailabilityHintInput, copyOrLocale?: UiCopy | string | null): string;
export function normalizeToolLookupId(rawName?: string): string;
export function localizeToolMeta(rawToolName?: string, copyOrLocale?: UiCopy | string | null): LocalizedToolMeta;
export function localizeCommandOrSkillMeta(rawName?: string, fallbackDesc?: string, copyOrLocale?: UiCopy | string | null): LocalizedCommandMeta;
export function localizePermDescription(permKey?: string, copyOrLocale?: UiCopy | string | null): string;
`);
}

function syncFile(filePath, content) {
  const existing = existsSync(filePath) ? normalizeLf(readFileSync(filePath, "utf8")) : null;
  if (CHECK_ONLY) {
    if (existing !== content) {
      throw new Error(
        `Generated i18n file is out of sync: ${path.relative(REPO_ROOT, filePath)} (run: npm run client-core:codegen)`
      );
    }
    return false;
  }
  if (existing === content) return false;
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  return true;
}

const generatedTs = buildGeneratedTs();
const bridgeDts = buildBridgeDts();

const changedA = syncFile(GENERATED_TS_PATH, generatedTs);
const changedB = syncFile(BRIDGE_DTS_PATH, bridgeDts);

if (CHECK_ONLY) {
  console.log("client-core i18n codegen check OK (9 locales, zero drift)");
} else {
  console.log(
    `client-core i18n codegen complete: generated.ts=${changedA ? "updated" : "unchanged"}, copy-bridge.d.ts=${changedB ? "updated" : "unchanged"}`
  );
}

execFileSync(
  process.execPath,
  [path.join(SCRIPT_DIR, "codegen-ui-assets.mjs"), ...(CHECK_ONLY ? ["--check"] : [])],
  { cwd: REPO_ROOT, stdio: "inherit" }
);
