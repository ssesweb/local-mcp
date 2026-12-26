import React, { useMemo, useState } from "react";
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  AlertTriangle,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  Copy,
  Flame,
  Info,
  Lightbulb,
  Square,
} from "lucide-react-native";
import { DESIGN_METRICS, isSameEndpointOrigin, type ThemePaletteTokens } from "@localmcp/client-core";
import { A2uiCardView, isA2uiFenceLang, type A2uiLabels } from "./A2uiCardView";
import { BrandMonoText } from "./BrandMonoText";
import { LmcpBridge } from "../native/bridge";

export interface MediaAuthContext {
  readonly origin: string;
  readonly bearer: string;
  readonly peer: string;
  readonly deviceId: string;
}

type Block =
  | { readonly kind: "code"; readonly content: string; readonly lang: string }
  | { readonly kind: "carousel"; readonly slides: readonly string[] }
  | { readonly kind: "a2ui"; readonly rawJson: string }
  | { readonly kind: "heading"; readonly level: number; readonly content: string }
  | { readonly kind: "hr" }
  | { readonly kind: "table"; readonly headers: readonly string[]; readonly rows: readonly (readonly string[])[] }
  | { readonly kind: "list"; readonly items: readonly ListItem[] }
  | { readonly kind: "blockquote"; readonly content: string; readonly alertKind?: "note" | "tip" | "important" | "warning" | "caution" }
  | { readonly kind: "text"; readonly content: string };

interface ListItem {
  readonly indent: number;
  readonly ordered: boolean;
  readonly marker: string;
  readonly checked?: boolean;
  readonly content: string;
}

const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+|$)/i;
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/;
const LIST_ITEM_RE = /^(\s*)([-*+]|\d+\.)\s+(?:\[([ xX])\]\s+)?(.*)$/;
const MAX_CAROUSEL_DEPTH = 2;
const INLINE_TOKEN_RE =
  /(!\[[^\]]*\]\((?:https?:\/\/|\/(?!\/))[^)\s]+\)|\[[^\]]+\]\([^)\s]+\)|\*\*[^*]+\*\*|~~[^~]+~~|(?<!\*)\*[^*\n]+\*(?!\*)|`[^`]+`)/g;
const FILE_REF_RE = /^(?:[a-zA-Z]:[\\/]|[./])?[A-Za-z0-9_.\-/\\]+\.[A-Za-z0-9]{1,10}(?::(\d+)(?:-(\d+))?)?$/;

const CODE_KEYWORDS = new Set([
  "const", "let", "var", "function", "return", "if", "else", "for", "while", "switch", "case",
  "break", "continue", "import", "export", "from", "default", "class", "extends", "interface",
  "type", "enum", "async", "await", "try", "catch", "finally", "throw", "new", "true", "false",
  "null", "undefined", "void", "readonly", "public", "private", "protected", "static", "def",
  "elif", "pass", "lambda", "with", "as", "None", "True", "False", "SELECT", "FROM", "WHERE",
  "INSERT", "UPDATE", "DELETE", "CREATE", "TABLE", "INDEX", "AND", "OR", "NOT", "JOIN", "ON",
  "fun", "val", "object", "when", "package", "struct", "impl", "fn", "pub", "mut", "match",
]);

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function parseBlocks(raw: string): Block[] {
  const lines = String(raw || "").split(/\r?\n/);
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const fenceMarker = fenceMatch[1]!;
      const fenceChar = fenceMarker[0]!;
      const fenceLen = fenceMarker.length;
      const lang = (fenceMatch[2] || "").trim();
      const closeRe = new RegExp(`^\\s*${fenceChar === "~" ? "~" : "`"}{${fenceLen},}\\s*$`);
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        buf.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const body = buf.join("\n");
      if (/^carousel$/i.test(lang)) {
        const slides = body
          .split(/^\s*<!--\s*slide\s*-->\s*$/im)
          .map((s) => s.trim())
          .filter(Boolean);
        if (slides.length > 0) {
          blocks.push({ kind: "carousel", slides });
          continue;
        }
      }
      if (isA2uiFenceLang(lang)) {
        blocks.push({ kind: "a2ui", rawJson: body });
        continue;
      }
      blocks.push({ kind: "code", content: body, lang });
      continue;
    }

    if (/^(?:---|\*\*\*|___)\s*$/.test(trimmed)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      blocks.push({ kind: "heading", level: headingMatch[1]!.length, content: headingMatch[2]!.trim() });
      i += 1;
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|")) {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    if (trimmed.startsWith(">")) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      const first = qLines[0] || "";
      const alertMatch = first.match(ALERT_RE);
      if (alertMatch) {
        const alertKind = alertMatch[1]!.toLowerCase() as "note" | "tip" | "important" | "warning" | "caution";
        const restFirst = first.slice(alertMatch[0].length).trim();
        const bodyLines = restFirst ? [restFirst, ...qLines.slice(1)] : qLines.slice(1);
        blocks.push({ kind: "blockquote", alertKind, content: bodyLines.join("\n").trim() });
      } else {
        blocks.push({ kind: "blockquote", content: qLines.join("\n").trim() });
      }
      continue;
    }

    if (LIST_ITEM_RE.test(line)) {
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = lines[i]!.match(LIST_ITEM_RE);
        if (!m) break;
        const spaces = m[1]!.length;
        const rawMarker = m[2]!;
        const ordered = /\d+\./.test(rawMarker);
        const checked = m[3] ? m[3].toLowerCase() === "x" : undefined;
        items.push({
          indent: Math.min(3, Math.floor(spaces / 2)),
          ordered,
          marker: ordered ? rawMarker : "-",
          checked,
          content: m[4] || "",
        });
        i += 1;
      }
      blocks.push({ kind: "list", items });
      continue;
    }

    const pBuf: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const nxt = lines[i]!;
      const nxtTrim = nxt.trim();
      if (
        !nxtTrim ||
        /^(`{3,}|~{3,})/.test(nxtTrim) ||
        nxtTrim.startsWith(">") ||
        /^#{1,6}\s+/.test(nxt) ||
        /^(?:---|\*\*\*|___)\s*$/.test(nxtTrim) ||
        LIST_ITEM_RE.test(nxt) ||
        (nxt.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!))
      ) {
        break;
      }
      pBuf.push(nxt);
      i += 1;
    }
    blocks.push({ kind: "text", content: pBuf.join("\n") });
  }
  return blocks;
}

function isSafeHttpUrl(raw: string): boolean {
  return /^https?:\/\/[^\s"'<>]+$/i.test(String(raw || "").trim());
}

function resolveMediaSource(
  rawUrl: string,
  auth?: MediaAuthContext | null
): { uri: string; headers?: Record<string, string> } | null {
  const clean = String(rawUrl || "").trim();
  if (!clean || clean.startsWith("//")) return null;
  const origin = String(auth?.origin || "").trim().replace(/\/+$/, "");
  const abs = clean.startsWith("/") ? (origin ? `${origin}${clean}` : "") : clean;
  if (!abs || !isSafeHttpUrl(abs)) return null;
  const sameOrigin = Boolean(origin && isSameEndpointOrigin(abs, origin));
  if (!sameOrigin) return { uri: abs };
  const headers: Record<string, string> = { "X-LocalMCP-Client": "mobile-rn" };
  if (auth?.bearer) headers.Authorization = `Bearer ${auth.bearer}`;
  if (auth?.peer) headers["x-peer-token"] = auth.peer;
  if (auth?.deviceId) headers["X-LocalMCP-Device"] = auth.deviceId;
  return { uri: abs, headers };
}

function renderCodeLine(line: string, lineIdx: number, tokens: ThemePaletteTokens) {
  const isLight = tokens.mode === "light";
  const cComment = isLight ? "#7a7368" : "#7e786e";
  const cString = isLight ? "#2a6f45" : "#8bc37f";
  const cKeyword = isLight ? "#9a5d10" : "#dfb053";
  const cNum = isLight ? "#1b5ea8" : "#7bb5f0";

  const trimmed = line.trimStart();
  if (trimmed.startsWith("//") || trimmed.startsWith("# ") || trimmed.startsWith("/*")) {
    return (
      <Text key={`ln_${lineIdx}`} style={[styles.codeLine, { color: cComment }]}>
        {line || " "}
      </Text>
    );
  }
  const re = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
  const parts = line.split(re);
  if (!line) {
    return (
      <Text key={`ln_${lineIdx}`} style={[styles.codeLine, { color: tokens.textPrimary }]}>
        {" "}
      </Text>
    );
  }
  return (
    <Text key={`ln_${lineIdx}`} style={[styles.codeLine, { color: tokens.textPrimary }]}>
      {parts.map((tok, ti) => {
        if (!tok) return null;
        if ((tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) && tok.length >= 2) {
          return (
            <Text key={ti} style={{ color: cString }}>
              {tok}
            </Text>
          );
        }
        if (/^\d+(?:\.\d+)?$/.test(tok)) {
          return (
            <Text key={ti} style={{ color: cNum }}>
              {tok}
            </Text>
          );
        }
        if (CODE_KEYWORDS.has(tok)) {
          return (
            <Text key={ti} style={{ color: cKeyword }}>
              {tok}
            </Text>
          );
        }
        return tok;
      })}
    </Text>
  );
}

function renderInlineSegments(
  text: string,
  tokens: ThemePaletteTokens,
  keyPrefix: string,
  onOpenUrl?: (url: string) => void,
  onOpenFileRef?: (filePath: string, line?: number) => void,
  onPreviewImage?: (url: string) => void
) {
  const parts = String(text || "").split(INLINE_TOKEN_RE);
  return parts.map((part, idx) => {
    if (!part) return null;
    if (part.startsWith("![") && part.includes("](") && part.endsWith(")")) {
      const m = part.match(/^!\[([^\]]*)\]\(((?:https?:\/\/|\/)[^)\s]+)\)$/);
      if (m) {
        return (
          <Text
            key={`${keyPrefix}_img_${idx}`}
            style={[styles.linkText, { color: tokens.accentText }]}
            onPress={() => (onPreviewImage ? onPreviewImage(m[2]!) : onOpenUrl?.(m[2]!))}
          >
            {m[1] || m[2]}
          </Text>
        );
      }
    }
    if (part.startsWith("[") && part.includes("](") && part.endsWith(")")) {
      const m = part.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      if (m) {
        const label = m[1]!;
        const url = m[2]!;
        const isHttp = /^https?:\/\//i.test(url);
        const urlFileMatch = onOpenFileRef && !isHttp ? url.trim().match(FILE_REF_RE) : null;
        const labelFileMatch = onOpenFileRef && !isHttp ? label.trim().match(FILE_REF_RE) : null;
        const fileMatch = urlFileMatch || labelFileMatch;
        if (fileMatch) {
          const rawTarget = urlFileMatch ? url.trim() : label.trim();
          const cleanPath = rawTarget.replace(/:\d+(?:-\d+)?$/, "");
          const lineNum = fileMatch[1] ? Number(fileMatch[1]) : undefined;
          return (
            <Text
              key={`${keyPrefix}_fl_${idx}`}
              style={[styles.inlineCode, styles.linkText, { backgroundColor: tokens.bgSecondary, color: tokens.accentText }]}
              onPress={() => onOpenFileRef?.(cleanPath, lineNum)}
            >
              {label}
            </Text>
          );
        }
        return (
          <Text
            key={`${keyPrefix}_lnk_${idx}`}
            style={[styles.linkText, { color: tokens.accentText }]}
            onPress={() => onOpenUrl?.(url)}
          >
            {label}
          </Text>
        );
      }
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <Text key={`${keyPrefix}_b_${idx}`} style={[styles.bold, { color: tokens.textPrimary }]}>
          {part.slice(2, -2)}
        </Text>
      );
    }
    if (part.startsWith("~~") && part.endsWith("~~") && part.length > 4) {
      return (
        <Text key={`${keyPrefix}_s_${idx}`} style={[styles.strike, { color: tokens.textSecondary }]}>
          {part.slice(2, -2)}
        </Text>
      );
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return (
        <Text key={`${keyPrefix}_em_${idx}`} style={styles.italic}>
          {part.slice(1, -1)}
        </Text>
      );
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      const inner = part.slice(1, -1);
      const refMatch = onOpenFileRef && !inner.includes(" ") ? inner.trim().match(FILE_REF_RE) : null;
      if (refMatch) {
        const cleanPath = inner.trim().replace(/:\d+(?:-\d+)?$/, "");
        const startLine = refMatch[1] ? Number(refMatch[1]) : undefined;
        return (
          <Text
            key={`${keyPrefix}_f_${idx}`}
            onPress={() => onOpenFileRef?.(cleanPath, startLine)}
            style={[styles.inlineCode, styles.linkText, { backgroundColor: tokens.bgSecondary, color: tokens.accentText }]}
          >
            {inner}
          </Text>
        );
      }
      return (
        <Text
          key={`${keyPrefix}_i_${idx}`}
          style={[styles.inlineCode, { backgroundColor: tokens.bgSecondary, color: tokens.accentText }]}
        >
          {inner}
        </Text>
      );
    }
    return part;
  });
}

function extractImageUrls(raw: string): readonly { alt: string; url: string }[] {
  const out: { alt: string; url: string }[] = [];
  const re = /!\[([^\]]*)\]\(((?:https?:\/\/|\/(?!\/))[^)\s]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(String(raw || ""))) !== null && out.length < 6) {
    out.push({ alt: match[1] || "", url: match[2]! });
  }
  return out;
}

function CarouselBlockView({
  slides,
  tokens,
  copyLabel,
  codeLabel,
  mediaAuth,
  untrustedExternal,
  untrustedNoticeText,
  a2uiLabels,
  onCopied,
  onOpenFileRef,
  onPreviewImage,
  onFillDraft,
  onNotice,
  carouselDepth = 0,
}: {
  readonly slides: readonly string[];
  readonly tokens: ThemePaletteTokens;
  readonly copyLabel: string;
  readonly codeLabel: string;
  readonly mediaAuth?: MediaAuthContext | null;
  readonly untrustedExternal?: boolean;
  readonly untrustedNoticeText?: string;
  readonly a2uiLabels?: A2uiLabels;
  readonly onCopied?: () => void;
  readonly onOpenFileRef?: (filePath: string, line?: number) => void;
  readonly onPreviewImage?: (absUrl: string) => void;
  readonly onFillDraft?: (draftText: string) => void;
  readonly onNotice?: (msg: string, tone: "info" | "ok" | "warn" | "error") => void;
  readonly carouselDepth?: number;
}) {
  const [idx, setIdx] = useState(0);
  const safeIdx = Math.max(0, Math.min(slides.length - 1, idx));
  const num = String(safeIdx + 1).padStart(2, "0");
  const total = String(slides.length).padStart(2, "0");
  return (
    <View style={[styles.codeCard, { backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}>
      <View style={[styles.codeHeader, { borderBottomColor: tokens.border, backgroundColor: tokens.bgPanel }]}>
        <BrandMonoText weight="semibold" style={[styles.codeLang, { color: tokens.accentText }]}>
          {`${num} / ${total}`}
        </BrandMonoText>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Pressable
            disabled={safeIdx <= 0}
            onPress={() => setIdx((n) => Math.max(0, n - 1))}
            hitSlop={6}
            style={{ opacity: safeIdx <= 0 ? 0.35 : 1, paddingHorizontal: 4 }}
          >
            <ChevronLeft size={16} color={tokens.textPrimary} />
          </Pressable>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            {slides.map((_, si) => (
              <View
                key={si}
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  backgroundColor: si === safeIdx ? tokens.accent : tokens.border,
                }}
              />
            ))}
          </View>
          <Pressable
            disabled={safeIdx >= slides.length - 1}
            onPress={() => setIdx((n) => Math.min(slides.length - 1, n + 1))}
            hitSlop={6}
            style={{ opacity: safeIdx >= slides.length - 1 ? 0.35 : 1, paddingHorizontal: 4 }}
          >
            <ChevronRight size={16} color={tokens.textPrimary} />
          </Pressable>
        </View>
      </View>
      <View style={{ padding: 10 }}>
        <MarkdownView
          text={slides[safeIdx] || ""}
          tokens={tokens}
          copyLabel={copyLabel}
          codeLabel={codeLabel}
          mediaAuth={mediaAuth}
          untrustedExternal={untrustedExternal}
          untrustedNoticeText={untrustedNoticeText}
          a2uiLabels={a2uiLabels}
          onCopied={onCopied}
          onOpenFileRef={onOpenFileRef}
          onPreviewImage={onPreviewImage}
          onFillDraft={onFillDraft}
          onNotice={onNotice}
          carouselDepth={carouselDepth + 1}
        />
      </View>
    </View>
  );
}

export function MarkdownView({
  text,
  tokens,
  copyLabel,
  codeLabel,
  mediaAuth,
  isStreaming = false,
  untrustedExternal = false,
  untrustedNoticeText = "",
  a2uiLabels,
  onCopied,
  onOpenFileRef,
  onPreviewImage,
  onFillDraft,
  onNotice,
  carouselDepth = 0,
}: {
  readonly text: string;
  readonly tokens: ThemePaletteTokens;
  readonly copyLabel: string;
  readonly codeLabel: string;
  readonly mediaAuth?: MediaAuthContext | null;
  readonly isStreaming?: boolean;
  readonly untrustedExternal?: boolean;
  readonly untrustedNoticeText?: string;
  readonly a2uiLabels?: A2uiLabels;
  readonly onCopied?: () => void;
  readonly onOpenFileRef?: (filePath: string, line?: number) => void;
  readonly onPreviewImage?: (absUrl: string) => void;
  readonly onFillDraft?: (draftText: string) => void;
  readonly onNotice?: (msg: string, tone: "info" | "ok" | "warn" | "error") => void;
  readonly carouselDepth?: number;
}) {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  const images = useMemo(() => (untrustedExternal ? [] : extractImageUrls(text)), [text, untrustedExternal]);

  const handleOpenUrl = (url: string) => {
    const clean = String(url || "").trim();
    if (isSafeHttpUrl(clean)) {
      void LmcpBridge.openExternalUrl(clean);
    }
  };

  const handlePreviewImg = (rawUrl: string) => {
    const src = resolveMediaSource(rawUrl, mediaAuth);
    if (!src) return;
    if (onPreviewImage) onPreviewImage(src.uri);
    else void LmcpBridge.openExternalUrl(src.uri);
  };

  const renderAlertIcon = (kind: string) => {
    const color =
      kind === "warning" || kind === "caution"
        ? tokens.statusWaiting
        : kind === "important"
          ? tokens.accentText
          : kind === "tip"
            ? tokens.statusRunning
            : kind === "note"
              ? "#4b83f0"
              : tokens.textSecondary;
    if (kind === "tip") return <Lightbulb size={14} color={color} strokeWidth={1.75} />;
    if (kind === "warning") return <AlertTriangle size={14} color={color} strokeWidth={1.75} />;
    if (kind === "caution") return <Flame size={14} color={color} strokeWidth={1.75} />;
    return <Info size={14} color={color} strokeWidth={1.75} />;
  };

  const alertBorderColor = (kind?: string) => {
    if (kind === "warning" || kind === "caution") return tokens.statusWaiting;
    if (kind === "important") return tokens.accentBorder;
    if (kind === "tip") return tokens.statusRunning;
    if (kind === "note") return "#4b83f0";
    return tokens.border;
  };

  return (
    <View style={styles.root}>
      {untrustedExternal && untrustedNoticeText ? (
        <View style={[styles.warnStrip, { borderLeftColor: tokens.statusWaiting, backgroundColor: tokens.bgSecondary }]}>
          <AlertTriangle size={13} color={tokens.statusWaiting} strokeWidth={1.75} />
          <Text style={[styles.warnText, { color: tokens.textSecondary }]} numberOfLines={2}>
            {untrustedNoticeText}
          </Text>
        </View>
      ) : null}

      {blocks.map((block, idx) => {
        const isLast = idx === blocks.length - 1;
        if (block.kind === "carousel") {
          if (carouselDepth >= MAX_CAROUSEL_DEPTH) {
            return (
              <View
                key={`car_fb_${idx}`}
                style={[styles.codeCard, { backgroundColor: tokens.bgApp, borderColor: tokens.border }]}
              >
                <View style={[styles.codeHeader, { borderBottomColor: tokens.border, backgroundColor: tokens.bgSecondary }]}>
                  <Text style={[styles.codeLang, { color: tokens.textSecondary }]}>{codeLabel}</Text>
                </View>
                <View style={styles.codeScroll}>
                  <Text style={[styles.codeLine, { color: tokens.textPrimary }]} selectable>
                    {block.slides.join("\n---\n")}
                  </Text>
                </View>
              </View>
            );
          }
          return (
            <CarouselBlockView
              key={`car_${idx}`}
              slides={block.slides}
              tokens={tokens}
              copyLabel={copyLabel}
              codeLabel={codeLabel}
              mediaAuth={mediaAuth}
              untrustedExternal={untrustedExternal}
              untrustedNoticeText={untrustedNoticeText}
              a2uiLabels={a2uiLabels}
              onCopied={onCopied}
              onOpenFileRef={onOpenFileRef}
              onPreviewImage={onPreviewImage}
              onFillDraft={onFillDraft}
              onNotice={onNotice}
              carouselDepth={carouselDepth}
            />
          );
        }
        if (block.kind === "a2ui") {
          if (!a2uiLabels) return null;
          return (
            <A2uiCardView
              key={`a2ui_${idx}`}
              rawJson={block.rawJson}
              tokens={tokens}
              labels={a2uiLabels}
              onFillDraft={onFillDraft}
              onNotice={onNotice}
            />
          );
        }
        if (block.kind === "code") {
          const codeLines = block.content.split(/\r?\n/);
          return (
            <View
              key={`c_${idx}`}
              style={[styles.codeCard, { backgroundColor: tokens.bgApp, borderColor: tokens.border }]}
            >
              <View style={[styles.codeHeader, { borderBottomColor: tokens.border, backgroundColor: tokens.bgSecondary }]}>
                <Text style={[styles.codeLang, { color: tokens.textSecondary }]}>
                  {block.lang || codeLabel}
                </Text>
                <Pressable
                  onPress={() => {
                    void LmcpBridge.copyToClipboard(block.content);
                    onCopied?.();
                  }}
                  style={styles.copyBtn}
                  hitSlop={6}
                >
                  <Copy size={13} color={tokens.textSecondary} strokeWidth={1.75} />
                  <Text style={[styles.copyText, { color: tokens.textSecondary }]}>{copyLabel}</Text>
                </Pressable>
              </View>
              <ScrollView horizontal showsHorizontalScrollIndicator nestedScrollEnabled contentContainerStyle={styles.codeScroll}>
                <View>
                  {codeLines.map((ln, li) => renderCodeLine(ln, li, tokens))}
                </View>
              </ScrollView>
            </View>
          );
        }

        if (block.kind === "hr") {
          return <View key={`hr_${idx}`} style={[styles.hr, { backgroundColor: tokens.border }]} />;
        }

        if (block.kind === "heading") {
          const size = block.level === 1 ? 18 : block.level === 2 ? 16 : block.level === 3 ? 15 : block.level === 4 ? 14 : 13;
          return (
            <Text key={`h_${idx}`} style={[styles.heading, { fontSize: size, color: tokens.textPrimary }]} selectable>
              {renderInlineSegments(block.content, tokens, `h_${idx}`, handleOpenUrl, untrustedExternal ? undefined : onOpenFileRef, handlePreviewImg)}
            </Text>
          );
        }

        if (block.kind === "blockquote") {
          const bColor = alertBorderColor(block.alertKind);
          const alertTintBg =
            block.alertKind === "note"
              ? "rgba(75,131,240,0.10)"
              : block.alertKind === "warning" || block.alertKind === "caution"
                ? "rgba(229,153,52,0.11)"
                : block.alertKind === "tip"
                  ? "rgba(63,185,132,0.10)"
                  : block.alertKind === "important"
                    ? tokens.accentSoftBg
                    : "transparent";
          const alertOutline = block.alertKind
            ? block.alertKind === "note"
              ? "rgba(75,131,240,0.28)"
              : block.alertKind === "warning" || block.alertKind === "caution"
                ? "rgba(229,153,52,0.28)"
                : block.alertKind === "tip"
                  ? "rgba(63,185,132,0.26)"
                  : tokens.accentBorder
            : "transparent";
          return (
            <View
              key={`q_${idx}`}
              style={[
                styles.quoteBlock,
                {
                  borderLeftColor: bColor,
                  backgroundColor: alertTintBg,
                  borderColor: alertOutline,
                  borderWidth: block.alertKind ? StyleSheet.hairlineWidth : 0,
                  borderLeftWidth: 3,
                },
              ]}
            >
              {block.alertKind ? (
                <View style={styles.alertTitleRow}>
                  {renderAlertIcon(block.alertKind)}
                  <Text style={[styles.alertTitle, { color: bColor }]}>
                    {block.alertKind.toUpperCase()}
                  </Text>
                </View>
              ) : null}
              <Text style={[styles.quoteBody, { color: block.alertKind ? tokens.textPrimary : tokens.textSecondary }]} selectable>
                {renderInlineSegments(block.content, tokens, `q_${idx}`, handleOpenUrl, untrustedExternal ? undefined : onOpenFileRef, handlePreviewImg)}
              </Text>
            </View>
          );
        }

        if (block.kind === "table") {
          return (
            <ScrollView
              key={`tb_${idx}`}
              horizontal
              showsHorizontalScrollIndicator
              nestedScrollEnabled
              style={styles.tableScroll}
            >
              <View style={[styles.table, { borderColor: tokens.border }]}>
                <View style={[styles.tableRow, { backgroundColor: tokens.bgSecondary, borderBottomColor: tokens.border }]}>
                  {block.headers.map((h, hi) => (
                    <View key={hi} style={[styles.tableCell, { borderRightColor: tokens.border, borderRightWidth: hi < block.headers.length - 1 ? StyleSheet.hairlineWidth : 0 }]}>
                      <Text style={[styles.tableHeadText, { color: tokens.textPrimary }]}>{h}</Text>
                    </View>
                  ))}
                </View>
                {block.rows.map((row, ri) => (
                  <View key={ri} style={[styles.tableRow, { borderBottomColor: tokens.border, borderBottomWidth: ri < block.rows.length - 1 ? StyleSheet.hairlineWidth : 0 }]}>
                    {block.headers.map((_, ci) => (
                      <View key={ci} style={[styles.tableCell, { borderRightColor: tokens.border, borderRightWidth: ci < block.headers.length - 1 ? StyleSheet.hairlineWidth : 0 }]}>
                        <Text style={[styles.tableBodyText, { color: tokens.textPrimary }]}>
                          {renderInlineSegments(row[ci] || "", tokens, `tb_${idx}_${ri}_${ci}`, handleOpenUrl, untrustedExternal ? undefined : onOpenFileRef, handlePreviewImg)}
                        </Text>
                      </View>
                    ))}
                  </View>
                ))}
              </View>
            </ScrollView>
          );
        }

        if (block.kind === "list") {
          return (
            <View key={`l_${idx}`} style={styles.list}>
              {block.items.map((it, ii) => (
                <View key={ii} style={[styles.listRow, { paddingLeft: it.indent * 14 }]}>
                  {it.checked !== undefined ? (
                    it.checked ? (
                      <CheckSquare size={14} color={tokens.accentText} strokeWidth={1.75} style={styles.listIcon} />
                    ) : (
                      <Square size={14} color={tokens.textSecondary} strokeWidth={1.75} style={styles.listIcon} />
                    )
                  ) : (
                    <Text style={[styles.listMarker, { color: it.ordered ? tokens.accentText : tokens.textSecondary }]}>
                      {it.ordered ? it.marker : "\u2022"}
                    </Text>
                  )}
                  <Text style={[styles.body, styles.flex, { color: tokens.textPrimary }]} selectable>
                    {renderInlineSegments(it.content, tokens, `l_${idx}_${ii}`, handleOpenUrl, untrustedExternal ? undefined : onOpenFileRef, handlePreviewImg)}
                  </Text>
                </View>
              ))}
            </View>
          );
        }

        return (
          <Text key={`t_${idx}`} style={[styles.body, { color: tokens.textPrimary }]} selectable>
            {renderInlineSegments(block.content, tokens, `t_${idx}`, handleOpenUrl, untrustedExternal ? undefined : onOpenFileRef, handlePreviewImg)}
            {isStreaming && isLast ? (
              <Text style={{ color: tokens.accentText }}>{" \u258B"}</Text>
            ) : null}
          </Text>
        );
      })}

      {isStreaming && blocks.length === 0 ? (
        <Text style={[styles.body, { color: tokens.accentText }]}>{"\u258B"}</Text>
      ) : null}

      {images.length > 0 ? (
        <View style={styles.imgRow}>
          {images.map((img, i) => {
            const src = resolveMediaSource(img.url, mediaAuth);
            if (!src) return null;
            return (
              <Pressable
                key={`img_${i}`}
                onPress={() => handlePreviewImg(img.url)}
                style={[styles.imgCard, { borderColor: tokens.border, backgroundColor: tokens.bgApp }]}
              >
                <Image source={src} style={styles.imgThumb} resizeMode="cover" />
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 6,
  },
  flex: {
    flex: 1,
  },
  warnStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderLeftWidth: 2,
    borderRadius: 2,
  },
  warnText: {
    flex: 1,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  heading: {
    fontWeight: "700",
    lineHeight: 23,
    marginTop: 4,
  },
  body: {
    fontSize: 14,
    lineHeight: 21,
  },
  bold: {
    fontWeight: "700",
  },
  italic: {
    fontStyle: "italic",
  },
  strike: {
    textDecorationLine: "line-through",
  },
  inlineCode: {
    fontFamily: "monospace",
    fontSize: DESIGN_METRICS.minFontSizePx,
    paddingHorizontal: 3,
    borderRadius: 2,
  },
  linkText: {
    textDecorationLine: "underline",
  },
  hr: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 4,
  },
  quoteBlock: {
    borderLeftWidth: 2.5,
    paddingLeft: 10,
    paddingRight: 8,
    paddingVertical: 5,
    borderRadius: 2,
    gap: 3,
  },
  alertTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  alertTitle: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "700",
  },
  quoteBody: {
    fontSize: 14,
    lineHeight: 20,
  },
  list: {
    gap: 3,
  },
  listRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  listIcon: {
    marginTop: 3,
  },
  listMarker: {
    minWidth: 14,
    fontSize: 14,
    lineHeight: 21,
    fontWeight: "600",
  },
  tableScroll: {
    marginVertical: 2,
  },
  table: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    overflow: "hidden",
  },
  tableRow: {
    flexDirection: "row",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tableCell: {
    minWidth: 88,
    maxWidth: 220,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  tableHeadText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "700",
  },
  tableBodyText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    lineHeight: 19,
  },
  codeCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    overflow: "hidden",
    marginVertical: 2,
  },
  codeHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  codeLang: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontFamily: "monospace",
  },
  copyBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  copyText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "500",
  },
  codeScroll: {
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  codeLine: {
    fontFamily: "monospace",
    fontSize: DESIGN_METRICS.minFontSizePx,
    lineHeight: 19,
  },
  imgRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginTop: 4,
  },
  imgCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    overflow: "hidden",
  },
  imgThumb: {
    width: 112,
    height: 84,
  },
});
