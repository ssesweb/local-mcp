declare module "../../../../src/ui/public/engine-icons.js" {
  export const ENGINE_ICON_SPRITE_ID: string;
  export function resolveEngineIconId(rawEngine?: string): string;
  export function hasKnownEngineIcon(rawEngine?: string): boolean;
  export function getEngineIconSpec(rawEngine?: string): {
    id: string;
    isKnown: boolean;
    isMono: boolean;
    viewBox: string;
    body: string;
  };
  export function ensureEngineIconSprite(doc?: Document | null): boolean;
  export function renderEngineIconMarkup(
    rawEngine?: string,
    opts?: { size?: number; className?: string; inline?: boolean }
  ): string;
}

declare module "../../../../src/ui/public/bot-avatar.js" {
  export interface BotAvatarShape {
    id: string;
    name: string;
    body: { path: string; [key: string]: unknown };
    [key: string]: unknown;
  }
  export interface BotAvatarSwatch {
    name: string;
    value: string;
  }
  export interface BotAvatarConfig {
    kind: "image" | "open-bot-avatar";
    url?: string;
    definition?: BotAvatarShape;
    color?: string;
    material?: string;
  }
  export const BOT_AVATAR_GALLERY: readonly BotAvatarShape[];
  export const BOT_AVATAR_MATERIALS: readonly string[];
  export const BOT_AVATAR_PALETTE: readonly BotAvatarSwatch[];
  export const BOT_AVATAR_STATES: readonly string[];
  export function getGalleryAvatarById(id: string): BotAvatarShape | null;
  export function randomBotAvatar(seedName?: string): BotAvatarConfig;
  export function seedBotAvatar(seedName?: string): BotAvatarConfig;
  export function safeAvatarImageUrl(
    value?: string,
    opts?: { allowLocalPath?: boolean }
  ): string;
  export function resolveBotAvatarConfig(
    avatar: unknown,
    seedName?: string,
    opts?: { allowLocalPath?: boolean }
  ): BotAvatarConfig;
  export function resolveAvatarStateFromRuntime(opts?: Record<string, unknown>): string;
  export function resolveBotStateLabel(state?: string, copy?: Record<string, unknown>): string;
  export function renderBotAvatarMarkup(opts?: Record<string, unknown>): string;
  export function getPresetTemplateSpecs(copy?: Record<string, unknown>): Array<Record<string, unknown>>;
}

declare module "../../../../src/ui/public/bot-avatar-runtime.js" {
  export function renderAvatarSvg(
    definition: unknown,
    opts?: { color?: string; size?: number; state?: string; [key: string]: unknown }
  ): string;
  export function mountAvatar(
    el: HTMLElement,
    opts?: Record<string, unknown>
  ): { update: (next: Record<string, unknown>) => void; destroy: () => void };
  export function validateAvatar(def: unknown): { ok: boolean; value: { id: string; body: { path: string } } };
}

declare module "../../../../src/ui/public/bot-templates-catalog.js" {
  export interface BotTemplateRecord {
    readonly id: string;
    readonly category: string;
    readonly name: string;
    readonly line: string;
    readonly firstChat?: string;
    readonly watches?: string;
    readonly does?: string;
    readonly reports?: string;
    readonly displayName?: string;
    readonly displayLine?: string;
    readonly displayWatches?: string;
    readonly displayDoes?: string;
    readonly displayReports?: string;
    readonly avatar: unknown;
    readonly connectors?: readonly string[];
    readonly schedules?: readonly Array<{ id: string; when: string; what: string; rrule: string; prompt: string; enabled: boolean }>;
    readonly events?: readonly Array<{ id: string; name: string; source: string; event: string; prompt: string; enabled: boolean }>;
    readonly skills?: readonly string[];
    readonly example?: readonly string[];
  }
  export const BOT_TEMPLATE_CATEGORIES: readonly string[];
  export const BOT_TEMPLATES: readonly BotTemplateRecord[];
  export function localizeBotTemplate(tpl: BotTemplateRecord, locale?: string): BotTemplateRecord;
}

declare module "../../../../src/ui/public/device-types.js" {
  export const DEVICE_OS_ORDER: readonly string[];
  export function formatCleanDeviceName(rawLabel?: string, fallback?: string): string;
  export function resolveDeviceIconKind(device: unknown, opts?: { fallback?: string }): string;
  export function resolveDeviceOsKey(device: unknown): string;
  export function getDeviceOsLabel(deviceOrOsKey: unknown): string;
  export function getDeviceTypeLabel(deviceOrKind: unknown, peersCopy?: Record<string, unknown>): string;
  export function groupDevicesByOs<T = Record<string, unknown>>(devices?: readonly T[]): Array<{
    kind: string;
    iconKind: string;
    label: string;
    items: T[];
  }>;
  export function sortDevicesByOs<T = Record<string, unknown>>(devices?: readonly T[]): T[];
}

declare module "../../../../src/ui/public/caller-source.js" {
  export function parseCallerSource(
    rawCaller?: string,
    logsCopy?: Record<string, unknown>
  ): {
    key: string;
    label: string;
    raw: string;
    iconKind: string;
    engineId: string;
    customId: string;
    isUnknown: boolean;
  };
}

declare module "../../../../src/ui/public/user-message-collapse.js" {
  export interface ParsedSkillRef {
    name: string;
    path: string;
    description: string;
  }
  export function analyzeUserMessageCollapse(text?: string): {
    shouldCollapse: boolean;
    lineCount: number;
    charCount: number;
  };
  export function analyzeInboundCollabCollapse(text?: string): {
    shouldCollapse: boolean;
    lineCount: number;
    charCount: number;
  };
  export function shouldCollapseUserMessage(
    text?: string,
    options?: { isInboundCollab?: boolean }
  ): boolean;
  export function parseUserMessageSkillReferences(rawText?: string): {
    cleanText: string;
    skills: ParsedSkillRef[];
  };
  export function matchInlineSlashTrigger(textBeforeCaret?: string): {
    query: string;
    token: string;
    prefixChar: string;
    slashIndex: number;
  } | null;
  export function matchInlineAtTrigger(textBeforeCaret?: string): {
    query: string;
    token: string;
    prefixChar: string;
    atIndex: number;
  } | null;
  export function insertInlineSkillToken(
    text?: string,
    caretPos?: number,
    skillName?: string,
    opts?: { replaceSlashToken?: boolean }
  ): { text: string; caret: number };
  export function extractInlineSkillNames(text?: string, availableSkills?: readonly unknown[]): string[];
}

declare module "../../../../src/ui/public/secret-env-helpers.js" {
  export function isValidEnvKey(candidate?: string): boolean;
  export function sanitizeEnvNote(note?: string): string;
  export function parseEnvBatchPaste(
    text?: string,
    options?: { allowSingleLine?: boolean }
  ): Array<{ key: string; value: string; note: string }>;
  export function detectPotentialSecret(text?: string): {
    detected: boolean;
    suggestedKey: string;
    extractedValue: string;
    matchStart: number;
    matchEnd: number;
  };
  export function buildEnvSafeReplacement(
    text: string,
    detected: {
      detected: boolean;
      suggestedKey: string;
      extractedValue: string;
      matchStart: number;
      matchEnd: number;
    },
    envKey: string,
    envFile?: string,
    options?: { wholeText?: string; inlineRef?: string }
  ): string;
}

declare module "../../../../src/ui/qr.js" {
  export function renderQrSvg(
    text: string,
    options?: { size?: number; margin?: number; fg?: string; bg?: string; ecc?: string }
  ): string;
}

declare module "../../../../src/ui/markdown-src/index.js" {
  export interface MdastNode {
    type: string;
    depth?: number;
    value?: string;
    lang?: string | null;
    meta?: string | null;
    url?: string;
    alt?: string | null;
    title?: string | null;
    ordered?: boolean;
    start?: number | null;
    checked?: boolean | null;
    align?: Array<"left" | "right" | "center" | null> | null;
    children?: MdastNode[];
  }
  export function parseMarkdown(text?: string): MdastNode;
  export function normalizeUri(url: string): string;
  export function isExplicitFilePath(raw: string): boolean;
  export function parseFileLink(raw: string): {
    path: string;
    line?: number;
    column?: number;
    raw?: string;
  } | null;
}

declare module "../../../../src/ui/public/browser-pane.js" {
  export const DEFAULT_PREVIEW_URL: string;
}
