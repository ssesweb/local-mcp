/*
 * Adapted from stablyai/orca (src/renderer/src/components/native-chat/markdown/native-chat-markdown.css).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useMemo, useState } from "react";
import { AlertTriangle, Check, Copy, FileCode2, Info, Lightbulb, ShieldAlert } from "lucide-react";
import {
  isExplicitFilePath,
  parseFileLink,
  parseMarkdown,
  type MdastNode,
} from "@/lib/assets-bridge";
import { downloadViaNative, writeClipboardSafe } from "@/lib/mobile-shell";
import { safeImageUrl, safeLinkUrl } from "@/lib/url-safety";
import { tokenizeCodeLine } from "@/lib/syntax";
import { useI18n } from "@/lib/i18n";
import { AuthImage } from "@/components/common/AuthImage";
import { useOptionalApp } from "@/state/store";

export interface MarkdownRendererProps {
  text: string;
  streaming?: boolean;
  onOpenFile?: (filePath: string, line?: number) => void;
  onPreviewImage?: (url: string, alt?: string) => void;
}

const CALLOUT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i;

const CALLOUT_STYLES: Record<string, { color: string; icon: React.ReactNode }> = {
  NOTE: { color: "var(--callout-note)", icon: <Info className="size-3.5" /> },
  TIP: { color: "var(--callout-tip)", icon: <Lightbulb className="size-3.5" /> },
  IMPORTANT: { color: "var(--callout-important)", icon: <Info className="size-3.5" /> },
  WARNING: { color: "var(--callout-warning)", icon: <AlertTriangle className="size-3.5" /> },
  CAUTION: { color: "var(--callout-caution)", icon: <ShieldAlert className="size-3.5" /> },
};

function CodeBlockView({ lang, value }: { lang: string; value: string }) {
  const { copy } = useI18n();
  const [copied, setCopied] = useState(false);
  const lines = useMemo(() => String(value ?? "").split("\n"), [value]);

  const handleCopy = async () => {
    if (await writeClipboardSafe(value)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div className="orca-code-block">
      <div className="orca-code-header">
        <span className="uppercase tracking-wide text-[11px]">{lang}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11.5px] text-muted-foreground hover:bg-foreground/8 hover:text-foreground"
        >
          {copied ? <Check className="size-3 text-status-success" /> : <Copy className="size-3" />}
          <span>{copied ? copy.session.copiedText : copy.session.copyCode}</span>
        </button>
      </div>
      <pre className="orca-code-pre orca-scrollbar">
        <code>
          {lines.map((line, i) => (
            <div key={i} className="min-h-[1.3em]">
              {tokenizeCodeLine(line, lang).map((tok, j) =>
                tok.cls ? (
                  <span key={j} className={tok.cls}>
                    {tok.text}
                  </span>
                ) : (
                  <React.Fragment key={j}>{tok.text}</React.Fragment>
                )
              )}
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
}

function extractPlainText(node: MdastNode): string {
  if (node.value) return node.value;
  if (!Array.isArray(node.children)) return "";
  return node.children.map(extractPlainText).join("");
}

export function MarkdownRenderer({
  text,
  streaming = false,
  onOpenFile,
  onPreviewImage,
}: MarkdownRendererProps) {
  const app = useOptionalApp();
  const apiOrigin = app?.api.getOrigin();
  const ast = useMemo(() => parseMarkdown(text), [text]);

  const renderNode = (node: MdastNode, key: string): React.ReactNode => {
    const kids: MdastNode[] = Array.isArray(node.children) ? node.children : [];
    switch (node.type) {
      case "root":
        return kids.map((child: MdastNode, idx: number) => renderNode(child, `${key}-${idx}`));

      case "paragraph":
        return (
          <p key={key}>
            {kids.map((child: MdastNode, idx: number) => renderNode(child, `${key}-${idx}`))}
          </p>
        );

      case "heading": {
        const d = Math.min(6, Math.max(1, node.depth || 2));
        const Tag = `h${d}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
        return (
          <Tag key={key}>
            {kids.map((child: MdastNode, idx: number) => renderNode(child, `${key}-${idx}`))}
          </Tag>
        );
      }

      case "text":
        return <React.Fragment key={key}>{node.value || ""}</React.Fragment>;

      case "strong":
        return (
          <strong key={key} className="font-semibold text-(--chat-foreground-strong)">
            {kids.map((child: MdastNode, idx: number) => renderNode(child, `${key}-${idx}`))}
          </strong>
        );

      case "emphasis":
        return (
          <em key={key}>
            {kids.map((child: MdastNode, idx: number) => renderNode(child, `${key}-${idx}`))}
          </em>
        );

      case "delete":
        return (
          <del key={key} className="opacity-70">
            {kids.map((child: MdastNode, idx: number) => renderNode(child, `${key}-${idx}`))}
          </del>
        );

      case "inlineCode": {
        const val = String(node.value || "");
        const fileHit = onOpenFile ? parseFileLink(val) : null;
        if (fileHit && isExplicitFilePath(fileHit.path)) {
          return (
            <button
              key={key}
              type="button"
              data-file-chip={fileHit.path}
              onClick={() => onOpenFile?.(fileHit.path, fileHit.line)}
              className="mx-0.5 inline-flex items-center gap-1 rounded border border-border bg-(--chat-inline-code-surface) px-1.5 py-px font-mono text-[12px] text-callout-note hover:bg-accent"
            >
              <FileCode2 className="size-3 shrink-0" />
              <span>{val}</span>
            </button>
          );
        }
        return <code key={key}>{val}</code>;
      }

      case "code":
        return <CodeBlockView key={key} lang={node.lang || ""} value={node.value || ""} />;

      case "link": {
        const rawUrl = String(node.url || "");
        const label = kids.map((child: MdastNode, idx: number) => renderNode(child, `${key}-${idx}`));
        const fileHit = parseFileLink(rawUrl);
        if (onOpenFile && fileHit && isExplicitFilePath(fileHit.path)) {
          return (
            <button
              key={key}
              type="button"
              onClick={() => onOpenFile(fileHit.path, fileHit.line)}
              className="inline-flex items-center gap-1 rounded border border-border bg-(--chat-inline-code-surface) px-1.5 py-px font-mono text-[12px] text-callout-note hover:bg-accent"
            >
              <FileCode2 className="size-3 shrink-0" />
              <span>{extractPlainText(node) || rawUrl}</span>
            </button>
          );
        }
        const safeHref = safeLinkUrl(rawUrl, apiOrigin);
        if (!safeHref) {
          return (
            <span key={key} className="underline decoration-dotted text-muted-foreground">
              {label}
            </span>
          );
        }
        const isDownloadRoute =
          app?.isAndroidShell &&
          /\/(?:f\/|api\/(?:ui\/(?:workspace\/download|workspace\/file-raw|attachments\/file)|file-share\/))/i.test(
            safeHref
          );
        return (
          <a
            key={key}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            onClick={
              isDownloadRoute
                ? (e) => {
                    e.preventDefault();
                    downloadViaNative(safeHref);
                  }
                : undefined
            }
          >
            {label}
          </a>
        );
      }

      case "image": {
        const safeSrc = safeImageUrl(String(node.url || ""), apiOrigin);
        if (!safeSrc) {
          return node.alt ? (
            <span key={key} className="text-[12px] text-muted-foreground">
              [{node.alt}]
            </span>
          ) : null;
        }
        return (
          <AuthImage
            key={key}
            src={safeSrc}
            alt={node.alt || ""}
            onClick={() => onPreviewImage?.(safeSrc, node.alt || "")}
            className="my-2 max-h-80 cursor-zoom-in rounded-lg border border-border object-contain"
          />
        );
      }

      case "blockquote": {
        const firstChild = node.children?.[0];
        const firstText = firstChild ? extractPlainText(firstChild) : "";
        const m = firstText.match(CALLOUT_RE);
        if (m) {
          const kind = m[1]!.toUpperCase();
          const style = CALLOUT_STYLES[kind] || CALLOUT_STYLES.NOTE!;
          const strippedBody = firstText.slice(m[0].length);
          return (
            <div
              key={key}
              className="orca-callout"
              style={{ ["--callout-color" as string]: style.color }}
            >
              <div className="orca-callout-title">
                {style.icon}
                <span>{kind}</span>
              </div>
              {strippedBody ? <p className="!my-0 text-[13.5px]">{strippedBody}</p> : null}
              {kids.slice(1).map((child: MdastNode, idx: number) => renderNode(child, `${key}-c-${idx}`))}
            </div>
          );
        }
        return (
          <blockquote key={key}>
            {kids.map((child: MdastNode, idx: number) => renderNode(child, `${key}-${idx}`))}
          </blockquote>
        );
      }

      case "list": {
        const Tag = node.ordered ? "ol" : "ul";
        return (
          <Tag key={key} start={node.start ?? undefined}>
            {kids.map((child: MdastNode, idx: number) => renderNode(child, `${key}-${idx}`))}
          </Tag>
        );
      }

      case "listItem":
        return (
          <li key={key} className={typeof node.checked === "boolean" ? "list-none -ml-4" : undefined}>
            {typeof node.checked === "boolean" ? (
              <input type="checkbox" checked={node.checked} readOnly />
            ) : null}
            {kids.map((child: MdastNode, idx: number) => renderNode(child, `${key}-${idx}`))}
          </li>
        );

      case "table": {
        const rows = kids;
        const headRow = rows[0];
        const bodyRows = rows.slice(1);
        return (
          <div key={key} className="orca-table-wrap orca-scrollbar">
            <table>
              {headRow ? (
                <thead>
                  <tr>
                    {(headRow.children || []).map((cell: MdastNode, cIdx: number) => (
                      <th key={`${key}-th-${cIdx}`}>
                        {(cell.children || []).map((child: MdastNode, idx: number) => renderNode(child, `${key}-th-${cIdx}-${idx}`))}
                      </th>
                    ))}
                  </tr>
                </thead>
              ) : null}
              <tbody>
                {bodyRows.map((row: MdastNode, rIdx: number) => (
                  <tr key={`${key}-tr-${rIdx}`}>
                    {(row.children || []).map((cell: MdastNode, cIdx: number) => (
                      <td key={`${key}-td-${rIdx}-${cIdx}`}>
                        {(cell.children || []).map((child: MdastNode, idx: number) =>
                          renderNode(child, `${key}-td-${rIdx}-${cIdx}-${idx}`)
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }

      case "thematicBreak":
        return <hr key={key} />;

      case "break":
        return <br key={key} />;

      default:
        if (Array.isArray(node.children)) {
          return (
            <React.Fragment key={key}>
              {kids.map((child: MdastNode, idx: number) => renderNode(child, `${key}-${idx}`))}
            </React.Fragment>
          );
        }
        return node.value ? <React.Fragment key={key}>{node.value}</React.Fragment> : null;
    }
  };

  return (
    <div className="orca-markdown">
      {renderNode(ast as unknown as MdastNode, "md")}
      {streaming ? <span className="orca-stream-cursor" aria-hidden="true" /> : null}
    </div>
  );
}
