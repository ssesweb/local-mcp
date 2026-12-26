/*
 * Adapted from stablyai/orca (src/renderer/src/components/native-chat/messages/rows/NativeChatUserBubble.tsx).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileCode2,
  Loader2,
  Play,
  Quote,
  Sparkles,
  X,
} from "lucide-react";
import type { TimelineTurn } from "@localmcp/client-core";
import { useI18n, resolveTimelineEmptyHint } from "@/lib/i18n";
import { downloadViaNative, useBackDismiss, writeClipboardSafe } from "@/lib/mobile-shell";
import { useApp } from "@/state/store";
import { AuthImage } from "@/components/common/AuthImage";
import {
  BotAvatar,
  EngineIcon,
  parseUserMessageSkillReferences,
  shouldCollapseUserMessage,
} from "@/lib/assets-bridge";
import { safeImageUrl } from "@/lib/url-safety";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { ProcessToolStream, type ProcessStepItem } from "./ProcessToolStream";
import { InlineAskQuestionCard, InlinePermissionCard } from "./InlineCards";

function UserBubble({
  turn,
  isRunning,
  onPreviewImage,
}: {
  turn: TimelineTurn;
  isRunning: boolean;
  onPreviewImage: (url: string, alt?: string) => void;
}) {
  const { copy } = useI18n();
  const app = useApp();
  const parsed = useMemo(() => parseUserMessageSkillReferences(String(turn.text || "")), [turn.text]);
  const isCollab = Boolean(turn.isInboundCollab || turn.kind === "collab");
  const collapsible = useMemo(
    () => shouldCollapseUserMessage(parsed.cleanText, { isInboundCollab: isCollab }),
    [parsed.cleanText, isCollab]
  );
  const [expanded, setExpanded] = useState(!collapsible);
  const attachments = Array.isArray(turn.attachments) ? turn.attachments : [];

  return (
    <div className={`my-3 flex flex-col ${isCollab ? "items-center" : "items-end"}`}>
      <div
        className={`max-w-[85%] rounded-xl border px-3.5 py-2.5 text-[14px] leading-relaxed ${
          isCollab
            ? "w-full max-w-[92%] border-border bg-muted/45 text-muted-foreground"
            : "border-(--chat-user-border) bg-(--chat-user-surface) text-(--chat-foreground-strong)"
        }`}
      >
        <div
          className={`whitespace-pre-wrap break-words ${
            collapsible && !expanded ? "max-h-[210px] overflow-hidden" : ""
          }`}
        >
          {parsed.cleanText}
        </div>
        {collapsible ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="mt-1.5 inline-flex items-center gap-1 text-[12px] font-medium text-muted-foreground hover:text-foreground"
          >
            {expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            <span>{expanded ? copy.session.collapseUserMessage : copy.session.expandUserMessage}</span>
          </button>
        ) : null}
        {parsed.skills.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-1">
            {parsed.skills.map((sk) => (
              <span
                key={sk.name}
                title={sk.description || sk.path || sk.name}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
              >
                <Sparkles className="size-2.5" />
                /{sk.name}
              </span>
            ))}
          </div>
        ) : null}
        {attachments.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {attachments.map((att, idx) => {
              const attRec = att as unknown as Record<string, unknown>;
              const rawAttUrl = String(
                attRec.previewUrl ||
                  attRec.url ||
                  (att.kind === "image" && att.id
                    ? `/api/ui/attachments/file?id=${encodeURIComponent(String(att.id))}`
                    : "")
              );
              const imgSrc = rawAttUrl ? safeImageUrl(rawAttUrl, app.api.getOrigin()) : "";
              if (imgSrc && (att.kind === "image" || /\.(?:png|jpe?g|webp|gif)$/i.test(att.name || ""))) {
                return (
                  <button
                    key={att.id || att.localId || idx}
                    type="button"
                    onClick={() => onPreviewImage(imgSrc, att.name)}
                    className="overflow-hidden rounded-lg border border-border bg-background/60"
                  >
                    <AuthImage
                      src={imgSrc}
                      alt={att.name || ""}
                      className="max-h-32 max-w-[180px] object-cover"
                    />
                  </button>
                );
              }
              return (
                <span
                  key={att.id || att.localId || idx}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-background/60 px-2 py-0.5 text-[11.5px] text-muted-foreground"
                >
                  <FileCode2 className="size-3" />
                  <span className="max-w-[160px] truncate">{att.name}</span>
                </span>
              );
            })}
          </div>
        ) : null}
      </div>
      {turn._optimistic ? (
        <span className="mt-1 text-[11px] text-muted-foreground">
          {turn._optimisticStatus === "failed"
            ? copy.workbench.sendFailedStatus
            : isRunning
              ? copy.workbench.sendingStatus
              : copy.session.sending}
        </span>
      ) : null}
    </div>
  );
}

function AssistantTurn({
  turn,
  sessionId,
  streaming,
  onOpenFile,
  onPreviewImage,
}: {
  turn: TimelineTurn;
  sessionId: string;
  streaming: boolean;
  onOpenFile: (path: string, line?: number) => void;
  onPreviewImage: (url: string, alt?: string) => void;
}) {
  const { copy } = useI18n();
  const [copied, setCopied] = useState(false);
  const rawSteps = Array.isArray(turn.steps)
    ? (turn.steps as ProcessStepItem[])
    : Array.isArray(turn.tools)
      ? (turn.tools as ProcessStepItem[])
      : [];
  const thinkingText = typeof turn.thinking === "string" ? turn.thinking : "";
  const modelName = typeof turn.model === "string" ? turn.model : "";
  const durationMs = typeof turn.durationMs === "number" ? turn.durationMs : undefined;
  const bodyText = String(turn.text || turn.content || "");

  const handleCopy = async () => {
    if (await writeClipboardSafe(bodyText)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div className="group my-3.5 space-y-1.5">
      {rawSteps.length > 0 || thinkingText ? (
        <ProcessToolStream
          steps={rawSteps}
          thinking={thinkingText}
          running={streaming && !bodyText}
          durationMs={durationMs}
          sessionId={sessionId}
        />
      ) : null}
      {bodyText ? (
        <MarkdownRenderer
          text={bodyText}
          streaming={streaming}
          onOpenFile={onOpenFile}
          onPreviewImage={onPreviewImage}
        />
      ) : streaming ? (
        <div className="flex items-center gap-2 py-1 text-[13px] text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin text-agent-working-text" />
          <span>{copy.session.runningGenerating}</span>
        </div>
      ) : null}
      {bodyText && !streaming ? (
        <div className="flex items-center gap-2 pt-0.5 text-[11.5px] text-muted-foreground opacity-70 transition-opacity group-hover:opacity-100">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
          >
            {copied ? <Check className="size-3 text-status-success" /> : <Copy className="size-3" />}
            <span>{copied ? copy.session.copiedText : copy.session.copyText}</span>
          </button>
          {modelName ? <span className="font-mono text-[11px]">{modelName}</span> : null}
          {durationMs ? (
            <span className="tabular-nums text-[11px]">{(durationMs / 1000).toFixed(1)}s</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface ChatStageProps {
  onOpenNewSession: () => void;
}

export function ChatStage({ onOpenNewSession }: ChatStageProps) {
  const { copy, locale, engineLabel } = useI18n();
  const app = useApp();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [selectionQuote, setSelectionQuote] = useState<{ text: string; top: number; left: number } | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; alt: string } | null>(null);

  useBackDismiss(Boolean(lightbox), () => setLightbox(null));

  const detail = app.activeSessionDetail;
  const activeTab = app.openTabs.find((t) => t.sessionId === app.activeSessionId);
  const linkedBot = activeTab?.botId ? app.bots.find((b) => b.botId === activeTab.botId) : undefined;
  const isRunning = String(detail?.status || "").toLowerCase() === "running";
  const readonly = Boolean(detail && detail.canReply === false);

  const sessionPendingQuestions = useMemo(
    () =>
      app.pendingQuestions.filter((q) => {
        if (!q.sessionKey) return false;
        return q.sessionKey === app.activeSessionId || q.sessionKey === detail?.id;
      }),
    [app.activeSessionId, app.pendingQuestions, detail?.id]
  );

  const inlinePendingQuestion = detail?.pendingQuestion || sessionPendingQuestions[0] || null;
  const inlinePendingPermission = detail?.pendingPermission || null;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pinnedBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [app.activeTimeline.length, app.activeSessionId, inlinePendingQuestion, inlinePendingPermission]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const pinned = dist <= 48;
    pinnedBottomRef.current = pinned;
    setShowScrollBottom(!pinned && dist > 120);
  };

  const handleMouseUp = () => {
    const sel = window.getSelection();
    const txt = sel?.toString().trim() || "";
    if (!txt || txt.length < 3 || !scrollRef.current) {
      setSelectionQuote(null);
      return;
    }
    try {
      const range = sel!.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      setSelectionQuote({
        text: txt.slice(0, 600),
        top: Math.max(48, rect.top - 36),
        left: Math.min(window.innerWidth - 130, Math.max(16, rect.left + rect.width / 2 - 48)),
      });
    } catch {
      setSelectionQuote(null);
    }
  };

  const handleWakeEngine = async () => {
    const eng = detail?.engine || activeTab?.engine;
    if (!eng) return;
    const res = await app.api.requestJson("/api/ui/engines/launch", {
      method: "POST",
      body: JSON.stringify({ engine: eng, cwd: detail?.cwd }),
    });
    if (res.ok) {
      app.pushToast(copy.workbench.rooms.engineLaunchStartedToast, "success");
      void app.reloadActiveSession({ force: true });
    } else {
      app.pushToast(copy.workbench.rooms.engineLaunchFailedToast, "error");
    }
  };

  if (!app.activeSessionId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center bg-(--chat-canvas) p-8 text-center">
        <div className="mb-3 flex size-11 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground">
          <Sparkles className="size-5" />
        </div>
        <h2 className="text-[15px] font-semibold text-foreground">{copy.session.selectHint}</h2>
        <button
          type="button"
          onClick={onOpenNewSession}
          className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-4 text-[13px] font-medium text-primary-foreground hover:opacity-90"
        >
          <span>{copy.nav.newSession}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-(--chat-canvas)">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onMouseUp={handleMouseUp}
        className="orca-scrollbar min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-3 sm:px-6"
      >
        <div className="mx-auto w-full max-w-(--chat-content-max-width)">
          {app.activeDetailLoading && app.activeTimeline.length === 0 ? (
            <div className="flex items-center justify-center py-16 text-[13px] text-muted-foreground">
              <Loader2 className="mr-2 size-4 animate-spin" />
              <span>{copy.session.loadingDetail}</span>
            </div>
          ) : app.activeTimeline.length === 0 ? (
            <div className="flex flex-col items-center py-14 text-center">
              {linkedBot ? (
                <BotAvatar
                  avatar={linkedBot.avatar}
                  seedName={linkedBot.name}
                  size={52}
                  animated
                  className="mb-3"
                />
              ) : (
                <div className="mb-3">
                  <EngineIcon engine={detail?.engine || activeTab?.engine} size={34} />
                </div>
              )}
              <div className="text-[15px] font-semibold text-foreground">
                {linkedBot?.name || detail?.title || engineLabel(detail?.engine || activeTab?.engine)}
              </div>
              <p className="mt-1 max-w-md text-[13px] text-muted-foreground">
                {resolveTimelineEmptyHint(detail, copy) || copy.session.emptyTimelineHint}
              </p>
              {linkedBot ? (
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {[
                    copy.workbench.rooms.botFirstRunSuggestTemplatePrompt,
                    copy.workbench.capCodeReviewDesc,
                  ]
                    .filter(Boolean)
                    .map((sug, i) => (
                      <button
                        key={i}
                        type="button"
                        onClick={() => app.setComposerDraft(sug)}
                        className="rounded-lg border border-border bg-card px-3 py-1.5 text-[12.5px] text-foreground/88 hover:bg-accent"
                      >
                        {sug.slice(0, 48)}
                      </button>
                    ))}
                </div>
              ) : null}
            </div>
          ) : (
            app.activeTimeline.map((turn, idx) => {
              const isLast = idx === app.activeTimeline.length - 1;
              if (turn.kind === "user" || turn.kind === "collab") {
                return (
                  <UserBubble
                    key={turn._optimisticId || turn.clientMsgId || turn.seq || idx}
                    turn={turn}
                    isRunning={isRunning}
                    onPreviewImage={(url, alt) => {
                      const safeUrl = safeImageUrl(url, app.api.getOrigin());
                      if (safeUrl) setLightbox({ url: safeUrl, alt: alt || "" });
                    }}
                  />
                );
              }
              if (turn.kind === "handoff_divider") {
                return (
                  <div
                    key={turn.seq || idx}
                    className="my-4 flex items-center gap-2 text-[11.5px] text-muted-foreground"
                  >
                    <span className="h-px flex-1 bg-border" />
                    <span className="rounded-full border border-border bg-card px-2.5 py-0.5 font-mono">
                      {String(turn.text || turn.toEngine || copy.workbench.presetHandoff)}
                    </span>
                    <span className="h-px flex-1 bg-border" />
                  </div>
                );
              }
              if (turn.kind === "process_group" || turn.kind === "tool_group") {
                const steps = Array.isArray(turn.steps) ? (turn.steps as ProcessStepItem[]) : [];
                return (
                  <ProcessToolStream
                    key={turn.seq || idx}
                    steps={steps}
                    thinking={typeof turn.thinking === "string" ? turn.thinking : undefined}
                    running={isRunning && isLast}
                    durationMs={typeof turn.durationMs === "number" ? turn.durationMs : undefined}
                    sessionId={app.activeSessionId}
                  />
                );
              }
              return (
                <AssistantTurn
                  key={turn.seq || idx}
                  turn={turn}
                  sessionId={app.activeSessionId}
                  streaming={isRunning && isLast}
                  onOpenFile={(p, line) => void app.openFileInWorkbench(p, { line })}
                  onPreviewImage={(url, alt) => {
                    const safeUrl = safeImageUrl(url, app.api.getOrigin());
                    if (safeUrl) setLightbox({ url: safeUrl, alt: alt || "" });
                  }}
                />
              );
            })
          )}

          {inlinePendingPermission ? (
            <InlinePermissionCard
              permission={inlinePendingPermission}
              onRespond={(decision) => {
                const permRec = inlinePendingPermission as unknown as Record<string, unknown>;
                const isDeny = decision === "deny";
                const scope =
                  decision === "allow_conversation"
                    ? "session"
                    : decision === "allow_once"
                      ? "once"
                      : "";
                return app.respondPermission(decision, {
                  id: app.activeSessionId,
                  taskId: String(permRec.taskId || ""),
                  requestId: String(permRec.requestId || permRec.id || ""),
                  optionId: decision,
                  allow: !isDeny,
                  cancelled: isDeny,
                  interactionType: String(permRec.interactionType || ""),
                  trajectoryId: String(permRec.trajectoryId || ""),
                  stepIndex: permRec.stepIndex !== undefined ? Number(permRec.stepIndex) : undefined,
                  scope,
                  userDenyInstruction: "",
                  absolutePathUri: String(permRec.absolutePathUri || ""),
                  proposedCommandLine: String(permRec.proposedCommandLine || ""),
                  responses: null,
                });
              }}
            />
          ) : null}

          {inlinePendingQuestion ? (
            <InlineAskQuestionCard
              question={inlinePendingQuestion}
              onAnswer={(answer) => {
                const qRec = inlinePendingQuestion as unknown as Record<string, unknown>;
                if (detail?.pendingQuestion) {
                  const combined = [
                    ...answer.selectedOptions,
                    ...(answer.freeText ? [answer.freeText] : []),
                  ];
                  return app.respondPermission("answer", {
                    id: app.activeSessionId,
                    taskId: String(qRec.taskId || ""),
                    requestId: String(qRec.requestId || qRec.id || ""),
                    optionId: answer.selectedOptions[0] || "",
                    allow: true,
                    cancelled: false,
                    interactionType: String(qRec.interactionType || "question"),
                    trajectoryId: String(qRec.trajectoryId || ""),
                    stepIndex: qRec.stepIndex !== undefined ? Number(qRec.stepIndex) : undefined,
                    responses: combined.length > 0 ? combined : [answer.freeText],
                  });
                }
                return app.answerQuestion(
                  String(inlinePendingQuestion.id || "inline"),
                  answer,
                  app.activeSessionId
                );
              }}
            />
          ) : null}

          {readonly ? (
            <div className="my-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/50 px-3.5 py-2.5 text-[12.5px] text-muted-foreground">
              <span>{copy.workbench.rooms.readonlyNotRunningHint}</span>
              <button
                type="button"
                onClick={() => void handleWakeEngine()}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-[12px] font-medium text-primary-foreground hover:opacity-90"
              >
                <Play className="size-3" />
                <span>{copy.workbench.rooms.launchEngineBtn}</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {/* Floating Selection Quote Button */}
      {selectionQuote ? (
        <button
          type="button"
          style={{ top: selectionQuote.top, left: selectionQuote.left }}
          onMouseDown={(e) => {
            e.preventDefault();
            app.appendQuoteToComposer(selectionQuote.text);
            setSelectionQuote(null);
            window.getSelection()?.removeAllRanges();
          }}
          className="fixed z-50 inline-flex items-center gap-1.5 rounded-full border border-(--floating-border-default) bg-popover px-3 py-1 text-[12px] font-medium text-popover-foreground orca-floating hover:bg-accent"
        >
          <Quote className="size-3" />
          <span>{copy.workbench.quoteAppend}</span>
        </button>
      ) : null}

      {/* Floating Scroll to Bottom */}
      {showScrollBottom ? (
        <button
          type="button"
          onClick={() => {
            if (!scrollRef.current) return;
            pinnedBottomRef.current = true;
            scrollRef.current.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
          }}
          aria-label={copy.nav.scrollToBottom}
          className="absolute bottom-4 left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-popover/95 px-3 py-1.5 text-[12px] font-medium text-foreground shadow-md hover:bg-accent"
        >
          <ArrowDown className="size-3.5" />
          <span>{copy.nav.scrollToBottom}</span>
        </button>
      ) : null}

      {/* Image Lightbox */}
      {lightbox ? (
        <div
          className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/85 p-4"
          onClick={() => setLightbox(null)}
        >
          <div className="mb-3 flex w-full max-w-4xl items-center justify-between text-white">
            <span className="truncate text-[13px]">{lightbox.alt || copy.workbench.lightboxTitle}</span>
            <div className="flex items-center gap-2">
              <a
                href={lightbox.url}
                download
                onClick={(e) => {
                  e.stopPropagation();
                  if (app.isAndroidShell) {
                    e.preventDefault();
                    downloadViaNative(lightbox.url, lightbox.alt || "image");
                  }
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-white/15 px-3 text-[12px] hover:bg-white/25"
              >
                <Download className="size-3.5" />
                <span>{copy.workbench.filesDownload}</span>
              </a>
              <button
                type="button"
                onClick={() => setLightbox(null)}
                aria-label={copy.workbench.closePopover}
                className="inline-flex size-8 items-center justify-center rounded-md bg-white/15 hover:bg-white/25"
              >
                <X className="size-4" />
              </button>
            </div>
          </div>
          <AuthImage
            src={lightbox.url}
            alt={lightbox.alt}
            onClick={(e) => e.stopPropagation()}
            className="max-h-[80vh] max-w-full rounded-lg object-contain"
          />
        </div>
      ) : null}
    </div>
  );
}
