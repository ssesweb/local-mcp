/*
 * Asset bridge reusing LocalMCP's real offline SVGs and pure helper modules:
 * - 67+ official color/adaptive AI engine SVGs (src/ui/public/engine-icons.js)
 * - 16-shape x palette x 6-state open-bot-avatar (src/ui/public/bot-avatar.js)
 * - 24 localized stablyai/orca Bot templates (src/ui/public/bot-templates-catalog.js)
 * - OS brand vector icons (from src/ui/public/mobile-tabs-module.js & device-types.js)
 * - Pure QR SVG generator (src/ui/qr.js), GFM AST parser (src/ui/markdown-src/index.js)
 * - Skill stripping, inline / & @ matching, .env secret sniffing helpers
 */

import React, { useEffect, useMemo, useRef } from "react";
import { AuthImage } from "@/components/common/AuthImage";
import {
  ensureEngineIconSprite,
  getEngineIconSpec,
  resolveEngineIconId,
  hasKnownEngineIcon,
} from "../../../../src/ui/public/engine-icons.js";
import {
  BOT_AVATAR_GALLERY,
  BOT_AVATAR_MATERIALS,
  BOT_AVATAR_PALETTE,
  BOT_AVATAR_STATES,
  getGalleryAvatarById,
  randomBotAvatar,
  resolveAvatarStateFromRuntime,
  resolveBotAvatarConfig,
  resolveBotStateLabel,
  safeAvatarImageUrl,
  seedBotAvatar,
} from "../../../../src/ui/public/bot-avatar.js";
import { mountAvatar, renderAvatarSvg } from "../../../../src/ui/public/bot-avatar-runtime.js";
export interface MdastNode {
  type: string;
  depth?: number;
  value?: string;
  lang?: string | null;
  meta?: string | null;
  url?: string;
  alt?: string | null;
  title?: string | null;
  ordered?: boolean | null;
  start?: number | null;
  checked?: boolean | null;
  align?: Array<"left" | "right" | "center" | null> | null;
  children?: MdastNode[];
}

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
  readonly schedules?: readonly { id: string; when: string; what: string; rrule: string; prompt: string; enabled: boolean }[];
  readonly events?: readonly { id: string; name: string; source: string; event: string; prompt: string; enabled: boolean }[];
  readonly skills?: readonly string[];
  readonly example?: readonly string[];
}

import {
  BOT_TEMPLATE_CATEGORIES,
  BOT_TEMPLATES,
  localizeBotTemplate,
} from "../../../../src/ui/public/bot-templates-catalog.js";
import {
  DEVICE_OS_ORDER,
  formatCleanDeviceName,
  getDeviceOsIconKind,
  getDeviceOsLabel,
  getDeviceTypeLabel,
  groupDevicesByOs,
  resolveDeviceIconKind,
  resolveDeviceOsKey,
  sortDevicesByOs,
} from "../../../../src/ui/public/device-types.js";
import { parseCallerSource } from "../../../../src/ui/public/caller-source.js";
import {
  analyzeInboundCollabCollapse,
  analyzeUserMessageCollapse,
  extractInlineSkillNames,
  insertInlineSkillToken,
  matchInlineAtTrigger,
  matchInlineSlashTrigger,
  parseUserMessageSkillReferences,
  shouldCollapseUserMessage,
} from "../../../../src/ui/public/user-message-collapse.js";
import {
  buildEnvSafeReplacement,
  detectPotentialSecret,
  isValidEnvKey,
  parseEnvBatchPaste,
  sanitizeEnvNote,
} from "../../../../src/ui/public/secret-env-helpers.js";
import { renderQrSvg } from "../../../../src/ui/qr.js";
import {
  isExplicitFilePath,
  normalizeUri,
  parseFileLink,
  parseMarkdown,
} from "../../../../src/ui/markdown-src/index.js";

export {
  BOT_AVATAR_GALLERY,
  BOT_AVATAR_MATERIALS,
  BOT_AVATAR_PALETTE,
  BOT_AVATAR_STATES,
  BOT_TEMPLATE_CATEGORIES,
  BOT_TEMPLATES,
  DEVICE_OS_ORDER,
  analyzeInboundCollabCollapse,
  analyzeUserMessageCollapse,
  buildEnvSafeReplacement,
  detectPotentialSecret,
  extractInlineSkillNames,
  formatCleanDeviceName,
  getDeviceOsIconKind,
  getDeviceOsLabel,
  getDeviceTypeLabel,
  getGalleryAvatarById,
  groupDevicesByOs,
  hasKnownEngineIcon,
  insertInlineSkillToken,
  isExplicitFilePath,
  isValidEnvKey,
  localizeBotTemplate,
  matchInlineAtTrigger,
  matchInlineSlashTrigger,
  normalizeUri,
  parseCallerSource,
  parseEnvBatchPaste,
  parseFileLink,
  parseMarkdown,
  parseUserMessageSkillReferences,
  randomBotAvatar,
  renderQrSvg,
  resolveAvatarStateFromRuntime,
  resolveBotAvatarConfig,
  resolveBotStateLabel,
  resolveDeviceIconKind,
  resolveDeviceOsKey,
  resolveEngineIconId,
  safeAvatarImageUrl,
  sanitizeEnvNote,
  seedBotAvatar,
  shouldCollapseUserMessage,
  sortDevicesByOs,
};



export function EngineSpriteHost(): null {
  useEffect(() => {
    ensureEngineIconSprite(document);
  }, []);
  return null;
}

export interface EngineIconProps {
  engine?: string;
  size?: number;
  className?: string;
  title?: string;
}

export function EngineIcon({ engine = "", size = 16, className = "", title }: EngineIconProps) {
  const spec = useMemo(() => getEngineIconSpec(engine), [engine]);
  useEffect(() => {
    ensureEngineIconSprite(document);
  }, []);
  return (
    <span
      className={`engine-brand-icon${spec.isMono ? " is-mono" : ""}${spec.isKnown ? "" : " is-fallback"}${className ? ` ${className}` : ""}`}
      data-engine-icon={spec.id}
      title={title}
      aria-hidden={title ? undefined : true}
    >
      <svg viewBox={spec.viewBox} width={size} height={size} focusable="false" aria-hidden="true">
        <use href={`#lmcp-eng-${spec.id}`} />
      </svg>
    </span>
  );
}

const STATE_DOT_COLORS: Record<string, string> = {
  working: "bg-[#eab308]",
  thinking: "bg-[#eab308]",
  waiting: "bg-[#f97316]",
  blocked: "bg-[#ef4444]",
  done: "bg-[#22c55e]",
  idle: "",
};

export interface BotAvatarProps {
  avatar?: unknown;
  seedName?: string;
  state?: string;
  size?: number;
  className?: string;
  showStateDot?: boolean;
  animated?: boolean;
  externalBadge?: string;
  onClick?: (e: React.MouseEvent) => void;
  title?: string;
  ariaLabel?: string;
}

export function BotAvatar({
  avatar,
  seedName = "Bot",
  state = "idle",
  size = 24,
  className = "",
  showStateDot = false,
  animated = false,
  externalBadge = "",
  onClick,
  title,
  ariaLabel,
}: BotAvatarProps) {
  const cfg = useMemo(() => resolveBotAvatarConfig(avatar, seedName), [avatar, seedName]);
  const hostRef = useRef<HTMLSpanElement | null>(null);

  const staticSvg = useMemo(() => {
    if (cfg.kind === "image" || !cfg.definition) return "";
    return renderAvatarSvg(cfg.definition, {
      color: cfg.color || "#1f7cf2",
      size,
      state: BOT_AVATAR_STATES.includes(state) ? state : "idle",
    });
  }, [cfg, size, state]);

  useEffect(() => {
    if (!animated || cfg.kind === "image" || !cfg.definition || !hostRef.current) return;
    const host = hostRef.current;
    host.innerHTML = "";
    let instance: { update: (n: Record<string, unknown>) => void; destroy: () => void } | null = null;
    try {
      instance = mountAvatar(host, {
        definition: cfg.definition,
        color: cfg.color || "#1f7cf2",
        material: cfg.material || "flat",
        state: BOT_AVATAR_STATES.includes(state) ? state : "idle",
        followPointer: false,
        still: false,
        reducedMotion: "system",
        label: "",
      });
    } catch {
      host.innerHTML = staticSvg;
    }
    return () => {
      try {
        instance?.destroy();
      } catch {}
    };
  }, [animated, cfg, state, staticSvg]);

  const dotCls = STATE_DOT_COLORS[state] || "";
  const inner =
    cfg.kind === "image" && cfg.url ? (
      <AuthImage
        src={cfg.url}
        alt={ariaLabel || seedName}
        width={size}
        height={size}
        className="rounded-full object-cover"
        style={{ width: size, height: size }}
      />
    ) : animated ? (
      <span ref={hostRef} className="inline-flex items-center justify-center" style={{ width: size, height: size }} />
    ) : (
      <span
        className="inline-flex items-center justify-center"
        style={{ width: size, height: size }}
        dangerouslySetInnerHTML={{ __html: staticSvg }}
      />
    );

  const badgeSize = Math.max(7, Math.round(size * 0.3));
  const content = (
    <span
      className={`bot-avatar-shell${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      title={title}
    >
      {inner}
      {showStateDot && dotCls ? (
        <span
          className={`absolute -bottom-0.5 -right-0.5 rounded-full ring-2 ring-(--worktree-sidebar) ${dotCls}`}
          style={{ width: badgeSize, height: badgeSize }}
        />
      ) : null}
      {externalBadge ? (
        <span
          className="absolute -bottom-0.5 -right-0.5 flex items-center justify-center rounded-full bg-card text-muted-foreground ring-1 ring-border"
          style={{ width: Math.max(11, Math.round(size * 0.44)), height: Math.max(11, Math.round(size * 0.44)) }}
        >
          <svg viewBox="0 0 16 16" width={Math.max(7, Math.round(size * 0.28))} height={Math.max(7, Math.round(size * 0.28))} fill="none" stroke="currentColor" strokeWidth={1.6} aria-hidden="true">
            <circle cx="8" cy="8" r="5.5" />
            <path d="M2.5 8h11M8 2.5a8 8 0 0 1 0 11M8 2.5a8 8 0 0 0 0 11" />
          </svg>
        </span>
      ) : null}
    </span>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={ariaLabel || title || seedName}
        title={title || ariaLabel || seedName}
        className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {content}
      </button>
    );
  }
  return content;
}

const OS_BRAND_PATHS: Record<string, string> = {
  windows: "M3 5.5L10.9 4.4V11.6H3V5.5ZM11.8 4.2L21 2.9V11.6H11.8V4.2ZM3 12.5H10.9V19.6L3 18.5V12.5ZM11.8 12.5H21V21.1L11.8 19.8V12.5Z",
  macos: "M16.36 12.54c.02 2.26 1.98 3.01 2 3.02-.02.05-.31 1.08-1.03 2.13-.62.91-1.27 1.81-2.29 1.83-1 .02-1.32-.59-2.46-.59s-1.5.57-2.45.61c-.98.04-1.73-.98-2.36-1.88-1.28-1.85-2.26-5.23-.95-7.51.65-1.13 1.82-1.85 3.09-1.87.96-.02 1.87.65 2.46.65.59 0 1.69-.8 2.85-.68.49.02 1.85.2 2.72 1.48-.07.04-1.62.95-1.6 2.81zM14.49 6.95c.52-.63.87-1.51.78-2.38-.75.03-1.66.5-2.2 1.13-.48.56-.9 1.45-.79 2.31.84.07 1.69-.43 2.21-1.06z",
  linux: "M12 2c-2.1 0-3.3 1.8-3.3 4.2 0 1.1.1 1.9-.2 2.7-.6 1.5-2.1 3.3-2.5 5.4-.3 1.4.2 2.7 1 3.4-.5.4-.9.9-.9 1.5 0 1.1 1.6 1.7 3.2 1.7 1 0 1.9-.2 2.7-.7.8.5 1.7.7 2.7.7 1.6 0 3.2-.6 3.2-1.7 0-.6-.4-1.1-.9-1.5.8-.7 1.3-2 1-3.4-.4-2.1-1.9-3.9-2.5-5.4-.3-.8-.2-1.6-.2-2.7C15.3 3.8 14.1 2 12 2zm-1.4 3.4a.75.75 0 110 1.5.75.75 0 010-1.5zm2.8 0a.75.75 0 110 1.5.75.75 0 010-1.5zM12 7.6c.8 0 1.8.4 1.8.9 0 .4-.9 1-1.8 1s-1.8-.6-1.8-1c0-.5 1-.9 1.8-.9zm0 3.3c1.6 0 3.1 2.2 3.1 4.4 0 1.5-.8 2.8-2 3.1h-2.2c-1.2-.3-2-1.6-2-3.1 0-2.2 1.5-4.4 3.1-4.4z",
  android: "M17.523 9.046l1.42-2.46a.45.45 0 10-.78-.45l-1.44 2.494a8.92 8.92 0 00-9.446 0L5.837 6.136a.45.45 0 10-.78.45l1.42 2.46A7.68 7.68 0 003.2 15.2h17.6a7.68 7.68 0 00-3.277-6.154zM8.4 13.2a.9.9 0 110-1.8.9.9 0 010 1.8zm7.2 0a.9.9 0 110-1.8.9.9 0 010 1.8zM4.6 16.4h14.8v2.2a2.4 2.4 0 01-2.4 2.4H7a2.4 2.4 0 01-2.4-2.4v-2.2z",
};

export interface DeviceOsIconProps {
  device?: unknown;
  osKey?: string;
  size?: number;
  className?: string;
}

export function DeviceOsIcon({ device, osKey, size = 15, className = "" }: DeviceOsIconProps) {
  const key = (osKey || resolveDeviceOsKey(device) || "other").toLowerCase();
  const brandPath = OS_BRAND_PATHS[key];
  if (brandPath) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        className={`shrink-0 ${className}`}
      >
        <path d={brandPath} />
      </svg>
    );
  }
  const kind = resolveDeviceIconKind(device);
  if (kind === "smartphone") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`shrink-0 ${className}`}>
        <rect width="14" height="20" x="5" y="2" rx="2" ry="2" />
        <path d="M12 18h.01" />
      </svg>
    );
  }
  if (kind === "laptop") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`shrink-0 ${className}`}>
        <path d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16" />
      </svg>
    );
  }
  if (kind === "server") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`shrink-0 ${className}`}>
        <rect width="20" height="8" x="2" y="2" rx="2" ry="2" />
        <rect width="20" height="8" x="2" y="14" rx="2" ry="2" />
        <line x1="6" x2="6.01" y1="6" y2="6" />
        <line x1="6" x2="6.01" y1="18" y2="18" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`shrink-0 ${className}`}>
      <rect width="20" height="14" x="2" y="3" rx="2" />
      <line x1="8" x2="16" y1="21" y2="21" />
      <line x1="12" x2="12" y1="17" y2="21" />
    </svg>
  );
}

export function QrCodeSvg({ text, size = 180, className = "" }: { text: string; size?: number; className?: string }) {
  const svgMarkup = useMemo(() => {
    try {
      return renderQrSvg(text || "https://localmcp.net", {
        size,
        margin: 2,
        dark: "#0a0a0a",
        light: "#ffffff",
      });
    } catch {
      return "";
    }
  }, [text, size]);
  if (!svgMarkup) {
    return (
      <div
        className={`orca-qr-frame flex items-center justify-center rounded-lg border border-border bg-muted p-2 text-center font-mono text-[11px] text-muted-foreground ${className}`}
        style={{ width: size, height: size }}
      >
        QR
      </div>
    );
  }
  return (
    <div
      className={`orca-qr-frame overflow-hidden rounded-lg bg-white p-2 ${className}`}
      style={{ width: size, height: size }}
      dangerouslySetInnerHTML={{ __html: svgMarkup }}
    />
  );
}
