/*
 * Adapted from stablyai/orca (src/renderer/src/components/native-chat/composer/editor/NativeChatComposerField.tsx
 * and usage/NativeChatContextUsageRing.tsx).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  AtSign,
  Camera,
  Check,
  ChevronDown,
  FileCode2,
  KeyRound,
  Paperclip,
  Plus,
  Search,
  Shield,
  Slash,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  formatQuotaResetLocalized,
  localizeCommandOrSkillMeta,
  localizeQuotaGroupName,
  localizeQuotaWindowLabel,
  useI18n,
} from "@/lib/i18n";
import { consumeNativeShare, releaseNativeShareBatch } from "@/lib/mobile-shell";
import { useApp } from "@/state/store";
import {
  EngineIcon,
  buildEnvSafeReplacement,
  detectPotentialSecret,
  insertInlineSkillToken,
  matchInlineAtTrigger,
  matchInlineSlashTrigger,
} from "@/lib/assets-bridge";
import { AdaptiveOverlay } from "@/components/shell/AdaptiveOverlay";

interface PendingAttachment {
  id: string;
  name: string;
  size: number;
  kind: string;
  progress: number;
  uploading: boolean;
  path?: string;
}

function DualRingGauge({ contextPct, quotaPct }: { contextPct: number; quotaPct: number }) {
  const c1 = 2 * Math.PI * 10;
  const c2 = 2 * Math.PI * 6;
  const ctxOff = c1 * (1 - Math.max(0, Math.min(100, contextPct)) / 100);
  const qtOff = c2 * (1 - Math.max(0, Math.min(100, quotaPct)) / 100);
  const ctxColor = contextPct >= 85 ? "var(--destructive)" : contextPct >= 65 ? "var(--status-warning)" : "var(--status-success)";
  const qtColor = quotaPct >= 85 ? "var(--destructive)" : quotaPct >= 65 ? "var(--status-warning)" : "var(--callout-note)";
  const trackColor = "color-mix(in srgb, var(--foreground) 18%, transparent)";
  return (
    <svg width="24" height="24" viewBox="0 0 26 26" className="-rotate-90" aria-hidden="true">
      <circle cx="13" cy="13" r="10" fill="none" stroke={trackColor} strokeWidth="2.4" />
      <circle
        cx="13"
        cy="13"
        r="10"
        fill="none"
        stroke={ctxColor}
        strokeWidth="2.4"
        strokeDasharray={c1}
        strokeDashoffset={ctxOff}
        strokeLinecap="round"
      />
      <circle cx="13" cy="13" r="6" fill="none" stroke={trackColor} strokeWidth="2.4" />
      <circle
        cx="13"
        cy="13"
        r="6"
        fill="none"
        stroke={qtColor}
        strokeWidth="2.4"
        strokeDasharray={c2}
        strokeDashoffset={qtOff}
        strokeLinecap="round"
      />
    </svg>
  );
}

function formatBgTaskLabel(raw: Record<string, unknown> | undefined): string {
  if (!raw) return "";
  const title = String(raw.title || raw.command || "").trim();
  if (title) return title;
  const id = String(raw.taskId || raw.id || "").trim();
  if (!id) return "";
  if (id.length > 16 && /^[a-z]+-[a-f0-9-]{8,}$/i.test(id)) {
    return `${id.slice(0, 8)}...${id.slice(-4)}`;
  }
  return id;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error("read_failed"));
    reader.readAsDataURL(file);
  });
}

const EFFORT_OPTIONS = ["low", "medium", "high", "xhigh"] as const;

export function OrcaComposer() {
  const { copy, locale, engineLabel, fmt } = useI18n();
  const app = useApp();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  const [plusOpen, setPlusOpen] = useState(false);
  const [quotaOpen, setQuotaOpen] = useState(false);
  const [permOpen, setPermOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [selectedEffort, setSelectedEffort] = useState<string>("medium");
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [permMode, setPermMode] = useState<string>("default");
  const [secretIgnored, setSecretIgnored] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [caretPos, setCaretPos] = useState(0);
  const [fileSuggestions, setFileSuggestions] = useState<string[]>([]);

  const detail = app.activeSessionDetail;
  const activeTab = app.openTabs.find((t) => t.sessionId === app.activeSessionId);
  const isRunning = String(detail?.status || "").toLowerCase() === "running";
  const currentEngineId = String(detail?.engine || activeTab?.engine || "codex").toLowerCase();
  const currentEngineInfo = app.engines.find((e) => e.id.toLowerCase() === currentEngineId);
  const currentModel = String(
    selectedModel ||
      (detail as Record<string, unknown> | null)?.model ||
      copy.session.modelDefault
  );

  useEffect(() => {
    setSelectedModel("");
    if (!app.activeSessionId || app.activeSessionId.startsWith("__")) {
      setPermMode("default");
      return;
    }
    const qs = new URLSearchParams({ id: app.activeSessionId });
    if (currentEngineId) qs.set("engine", currentEngineId);
    void app.api
      .requestJson<{ mode?: string }>(`/api/ui/sessions/permission-mode?${qs.toString()}`)
      .then((res) => {
        if (res.ok && res.data?.mode) {
          setPermMode(String(res.data.mode));
        }
      });
  }, [app.api, app.activeSessionId, currentEngineId]);
  const bgTasks = Array.isArray(detail?.activeBackgroundTasks) ? detail.activeBackgroundTasks : [];
  const queuedItems = Array.isArray(detail?.queuedItems)
    ? (detail.queuedItems as Array<{ id?: string; text?: string }>)
    : [];

  const detectedSecret = useMemo(() => {
    if (secretIgnored || !app.composerDraft) return null;
    const hit = detectPotentialSecret(app.composerDraft);
    return hit.detected ? hit : null;
  }, [app.composerDraft, secretIgnored]);

  const slashMatch = useMemo(
    () => matchInlineSlashTrigger(app.composerDraft.slice(0, caretPos)),
    [app.composerDraft, caretPos]
  );

  const atMatch = useMemo(
    () => matchInlineAtTrigger(app.composerDraft.slice(0, caretPos)),
    [app.composerDraft, caretPos]
  );

  const matchedSkills = useMemo(() => {
    if (!slashMatch) return [];
    const q = slashMatch.query.toLowerCase();
    return app.skillsCatalog
      .filter((s) => !s.disabled && (!q || s.name.toLowerCase().includes(q) || String(s.description || "").toLowerCase().includes(q)))
      .slice(0, 8);
  }, [app.skillsCatalog, slashMatch]);

  const loadAtFiles = async (query: string) => {
    const cwd = detail?.cwd || app.bootstrap?.allowedRoots?.[0] || "";
    if (!cwd) return;
    const qs = new URLSearchParams({ cwd });
    const res = await app.api.requestJson<{
      entries?: Array<{ relPath?: string; path?: string; name?: string; kind?: string; type?: string; isDir?: boolean }>;
    }>(`/api/ui/workspace/files?${qs.toString()}`);
    if (res.ok && res.data?.entries) {
      const q = query.toLowerCase();
      setFileSuggestions(
        res.data.entries
          .filter((e) => e.kind !== "dir" && !e.isDir && e.type !== "directory")
          .map((e) => String(e.relPath || e.path || e.name || ""))
          .filter((p) => p && (!q || p.toLowerCase().includes(q)))
          .slice(0, 8)
      );
    }
  };

  // Compute context and quota ring numbers from real backend payloads
  const detailRec = detail as Record<string, unknown> | null;
  const usageRec = (detailRec?.usage && typeof detailRec.usage === "object"
    ? (detailRec.usage as Record<string, unknown>)
    : null);
  const contextTokens = Number(usageRec?.contextTokens ?? detailRec?.contextTokens ?? detailRec?.inputTokens ?? 0);
  const contextLimit = Number(usageRec?.contextWindow ?? detailRec?.contextLimit ?? 200_000);
  const contextPct = contextLimit > 0 ? Math.min(100, Math.round((contextTokens / contextLimit) * 100)) : 0;

  const quotaEntries = useMemo(() => {
    const rawEngines = app.quota?.engines;
    if (!rawEngines || typeof rawEngines !== "object") return [];
    return Object.entries(rawEngines).map(([engId, val]) => {
      const rec = (val && typeof val === "object" ? val : {}) as Record<string, unknown>;
      const windows = Array.isArray(rec.windows) ? (rec.windows as Array<Record<string, unknown>>) : [];
      return {
        engineId: engId,
        plan: typeof rec.plan === "string" ? rec.plan : "",
        windows,
      };
    });
  }, [app.quota]);

  const activeQuotaPct = useMemo(() => {
    const mine = quotaEntries.find((q) => q.engineId.toLowerCase() === currentEngineId);
    const first = mine?.windows[0] || quotaEntries[0]?.windows[0];
    if (!first) return 0;
    const used = Number(first.usedPercent ?? first.used_percent ?? 0);
    if (Number.isFinite(used) && used > 0) return Math.min(100, Math.round(used));
    const rem = Number(first.remainingPercent ?? first.remaining_percent);
    if (Number.isFinite(rem)) return Math.max(0, Math.min(100, Math.round(100 - rem)));
    return 0;
  }, [currentEngineId, quotaEntries]);

  const allModels = useMemo(() => {
    const raw = Array.isArray(currentEngineInfo?.models) ? currentEngineInfo.models : [];
    const normalized = raw.map((item) =>
      typeof item === "string" ? { id: item, label: item } : item
    );
    const q = modelSearch.trim().toLowerCase();
    if (!q) return normalized;
    return normalized.filter(
      (m) => m.id.toLowerCase().includes(q) || String(m.label || "").toLowerCase().includes(q)
    );
  }, [currentEngineInfo?.models, modelSearch]);

  const handleUploadFiles = async (fileList: FileList | File[] | null) => {
    if (!fileList || fileList.length === 0) return;
    const cwd = detail?.cwd || app.bootstrap?.allowedRoots?.[0] || "";
    for (const file of Array.from(fileList)) {
      const tempId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setAttachments((prev) => [
        ...prev,
        { id: tempId, name: file.name, size: file.size, kind: file.type.startsWith("image/") ? "image" : "file", progress: 25, uploading: true },
      ]);
      try {
        const dataBase64 = await readFileAsBase64(file);
        const res = await app.api.requestJson<{
          attachment?: { id?: string; path?: string; name?: string; size?: number; mimeType?: string };
        }>("/api/ui/attachments/upload", {
          method: "POST",
          body: JSON.stringify({
            sessionId: app.activeSessionId && !app.activeSessionId.startsWith("__") ? app.activeSessionId : "",
            cwd,
            name: file.name,
            mimeType: file.type || "application/octet-stream",
            dataBase64,
          }),
        });
        if (res.ok && res.data?.attachment?.id) {
          const saved = res.data.attachment;
          setAttachments((prev) =>
            prev.map((a) =>
              a.id === tempId
                ? {
                    ...a,
                    id: String(saved.id),
                    name: saved.name || a.name,
                    size: saved.size ?? a.size,
                    path: saved.path,
                    progress: 100,
                    uploading: false,
                  }
                : a
            )
          );
        } else {
          setAttachments((prev) => prev.filter((a) => a.id !== tempId));
          app.pushToast(copy.workbench.uploadFailed, "error");
        }
      } catch {
        setAttachments((prev) => prev.filter((a) => a.id !== tempId));
        app.pushToast(copy.workbench.uploadFailed, "error");
      }
    }
  };

  const uploadFilesRef = useRef(handleUploadFiles);
  uploadFilesRef.current = handleUploadFiles;
  const setDraftRef = useRef(app.setComposerDraft);
  setDraftRef.current = app.setComposerDraft;
  const draftValRef = useRef(app.composerDraft);
  draftValRef.current = app.composerDraft;

  useEffect(() => {
    if (!app.isAndroidShell) return;
    const pullIncomingShare = async () => {
      const payload = consumeNativeShare();
      if (!payload) return;
      if (payload.texts.length > 0) {
        const joined = payload.texts.join("\n").trim();
        if (joined) {
          const prev = draftValRef.current;
          setDraftRef.current(prev.trim() ? `${prev.trimEnd()}\n\n${joined}` : joined);
        }
      }
      if (payload.files.length > 0) {
        const stagedFiles: File[] = [];
        try {
          for (const item of payload.files) {
            const resp = await window.fetch(item.shareUrl);
            if (!resp.ok) continue;
            const blob = await resp.blob();
            stagedFiles.push(
              new File([blob], item.name, {
                type: item.mimeType || blob.type || "application/octet-stream",
              })
            );
          }
          if (stagedFiles.length > 0) {
            await uploadFilesRef.current(stagedFiles);
          }
        } finally {
          if (payload.batchId) {
            releaseNativeShareBatch(payload.batchId);
          }
        }
      }
    };

    void pullIncomingShare();
    const onShareEvent = () => {
      void pullIncomingShare();
    };
    window.addEventListener("localmcp:native-share", onShareEvent);
    return () => {
      window.removeEventListener("localmcp:native-share", onShareEvent);
    };
  }, [app.isAndroidShell]);

  const handleSubmit = async () => {
    const text = app.composerDraft.trim();
    if (!text && attachments.length === 0) {
      if (isRunning) await app.stopActiveSession();
      return;
    }
    const readyAtts = attachments.filter((a) => !a.uploading);
    app.setComposerDraft("");
    setAttachments([]);
    setSecretIgnored(false);
    await app.sendMessage(text, {
      attachments: readyAtts.map((a) => ({
        id: a.id,
        name: a.name,
        size: a.size,
        kind: a.kind,
        path: a.path,
      })),
      model: selectedModel || undefined,
      effort: selectedEffort || undefined,
    });
  };

  const handleSwitchPermissionMode = async (mode: string) => {
    setPermMode(mode);
    setPermOpen(false);
    if (!app.activeSessionId) return;
    const res = await app.api.requestJson("/api/ui/sessions/permission-mode", {
      method: "POST",
      body: JSON.stringify({ id: app.activeSessionId, sessionId: app.activeSessionId, mode }),
    });
    if (res.ok) {
      app.pushToast(copy.session.permModeUpdated, "success");
    } else {
      app.pushToast(copy.session.permModeFailed, "error");
    }
  };

  const handleHandoffEngine = async (targetEngineId: string) => {
    setModelOpen(false);
    if (!app.activeSessionId) return;
    const res = await app.api.requestJson<{ sessionId?: string; id?: string; nextSessionKey?: string }>("/api/ui/sessions/handoff", {
      method: "POST",
      body: JSON.stringify({
        fromSessionId: app.activeSessionId,
        id: app.activeSessionId,
        sessionId: app.activeSessionId,
        targetEngine: targetEngineId,
        targetModel: selectedModel || undefined,
        targetEffort: selectedEffort,
      }),
    });
    if (res.ok) {
      app.pushToast(engineLabel(targetEngineId), "success");
      const nextId = res.data?.nextSessionKey || res.data?.sessionId || res.data?.id;
      await app.refreshBootstrap();
      if (nextId) app.selectSession(String(nextId));
    } else {
      app.pushToast(copy.workbench.errorGeneric, "error");
    }
  };

  const permColorCls =
    permMode === "bypass"
      ? "text-destructive border-destructive/40 bg-destructive/10"
      : permMode === "acceptEdits"
        ? "text-status-warning-text border-status-warning-border bg-status-warning-background"
        : "text-muted-foreground border-border bg-transparent";

  const permLabel =
    permMode === "bypass"
      ? copy.session.permModeBypass
      : permMode === "acceptEdits"
        ? copy.session.permModeAcceptEdits
        : copy.session.permModeDefault;

  const placeholder = isRunning
    ? app.bootstrap?.runningSendMode === "queue"
      ? copy.session.queuePlaceholder
      : copy.session.steerPlaceholder
    : copy.session.inputPlaceholder;

  return (
    <div className="shrink-0 bg-(--chat-canvas) px-3 pt-1.5 pb-safe-composer sm:px-5">
      <div className="relative mx-auto w-full max-w-(--chat-content-max-width) space-y-1.5">
        {/* Top Docked Strip 1: Running Background Tasks */}
        {bgTasks.length > 0 ? (
          <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-[12px] text-muted-foreground">
            <span className="size-2 animate-pulse rounded-full bg-agent-working" />
            <span className="truncate font-medium text-foreground">
              {copy.session.bgTasks.tasksSection}: {bgTasks.length}
            </span>
            <span className="truncate font-mono text-[11.5px]">{formatBgTaskLabel(bgTasks[0] as Record<string, unknown> | undefined)}</span>
          </div>
        ) : null}

        {/* Top Docked Strip 2: Queued Messages */}
        {queuedItems.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-[12px]">
            <span className="font-medium text-foreground">
              {copy.session.queuedBadge} ({queuedItems.length})
            </span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {queuedItems[0]?.text}
            </span>
            <button
              type="button"
              onClick={() =>
                void app.api.requestJson("/api/ui/sessions/queue/steer", {
                  method: "POST",
                  body: JSON.stringify({ id: app.activeSessionId, sessionId: app.activeSessionId }),
                })
              }
              className="rounded border border-border px-2 py-0.5 text-[11.5px] hover:bg-accent"
            >
              {copy.session.steerQueueBtn}
            </button>
            <button
              type="button"
              onClick={() =>
                void app.api.requestJson("/api/ui/sessions/clear-queue", {
                  method: "POST",
                  body: JSON.stringify({ id: app.activeSessionId, sessionId: app.activeSessionId }),
                })
              }
              className="rounded px-1.5 py-0.5 text-muted-foreground hover:text-destructive"
              aria-label={copy.session.clearQueue}
            >
              <Trash2 className="size-3.5" />
            </button>
          </div>
        ) : null}

        {/* Top Docked Strip 3: Plaintext Secret Sniff Warning */}
        {detectedSecret ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-status-warning-border bg-status-warning-background px-3 py-1.5 text-[12px]">
            <KeyRound className="size-3.5 shrink-0 text-status-warning-text" />
            <span className="min-w-0 flex-1 truncate text-status-warning-text">
              {copy.workbench.secretSniffPrompt}
            </span>
            <button
              type="button"
              onClick={() => {
                app.openEnvSecretModal({
                  key: detectedSecret.suggestedKey,
                  value: detectedSecret.extractedValue,
                });
                const next = buildEnvSafeReplacement(
                  app.composerDraft,
                  detectedSecret,
                  detectedSecret.suggestedKey
                );
                app.setComposerDraft(next);
              }}
              className="rounded-md bg-primary px-2.5 py-1 text-[11.5px] font-medium text-primary-foreground hover:opacity-90"
            >
              {copy.workbench.secretSniffSaveBtn}
            </button>
            <button
              type="button"
              onClick={() => setSecretIgnored(true)}
              className="rounded-md px-2 py-1 text-[11.5px] text-muted-foreground hover:bg-accent"
            >
              {copy.workbench.secretSniffIgnoreBtn}
            </button>
          </div>
        ) : null}

        {/* Top Docked Strip 4: Attachments Tray */}
        {attachments.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {attachments.map((att) => (
              <div
                key={att.id}
                className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-2 py-1 text-[12px]"
              >
                <FileCode2 className="size-3.5 text-muted-foreground" />
                <span className="max-w-[160px] truncate">{att.name}</span>
                {att.uploading ? (
                  <span className="tabular-nums text-[11px] text-muted-foreground">{att.progress}%</span>
                ) : null}
                <button
                  type="button"
                  onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                  aria-label={copy.workbench.removeFileAttachment}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {/* Floating Inline / Skill & @ File Autocomplete */}
        {slashMatch && matchedSkills.length > 0 ? (
          <div className="orca-popover-animate absolute bottom-full left-0 z-40 mb-1.5 max-h-56 w-full max-w-md overflow-y-auto rounded-xl border border-(--floating-border-default) bg-popover p-1 orca-floating">
            {matchedSkills.map((sk) => {
              const meta = localizeCommandOrSkillMeta(sk.name, locale);
              return (
                <button
                  key={sk.name}
                  type="button"
                  onClick={() => {
                    const res = insertInlineSkillToken(app.composerDraft, caretPos, sk.name);
                    app.setComposerDraft(res.text);
                    setCaretPos(res.caret);
                    textareaRef.current?.focus();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] hover:bg-accent"
                >
                  <span className="font-mono font-medium text-foreground">/{sk.name}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                    {meta?.description || sk.description || ""}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}

        {atMatch && fileSuggestions.length > 0 ? (
          <div className="orca-popover-animate absolute bottom-full left-0 z-40 mb-1.5 max-h-56 w-full max-w-md overflow-y-auto rounded-xl border border-(--floating-border-default) bg-popover p-1 orca-floating">
            {fileSuggestions.map((fp) => (
              <button
                key={fp}
                type="button"
                onClick={() => {
                  const before = app.composerDraft.slice(0, atMatch.atIndex);
                  const after = app.composerDraft.slice(caretPos);
                  const next = `${before}@${fp} ${after}`;
                  app.setComposerDraft(next);
                  setFileSuggestions([]);
                  textareaRef.current?.focus();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-mono text-[12px] hover:bg-accent"
              >
                <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{fp}</span>
              </button>
            ))}
          </div>
        ) : null}

        {/* Hidden Native Inputs */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            void handleUploadFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          hidden
          onChange={(e) => {
            void handleUploadFiles(e.target.files);
            e.target.value = "";
          }}
        />

        {/* Orca Two-Row Floating Composer Island */}
        <div className="rounded-xl border border-(--chat-composer-border) bg-(--chat-composer-surface) p-1.5 shadow-xs focus-within:border-ring/70">
          <textarea
            ref={textareaRef}
            rows={1}
            value={app.composerDraft}
            placeholder={placeholder}
            onChange={(e) => {
              const val = e.target.value;
              const pos = e.target.selectionStart ?? val.length;
              app.setComposerDraft(val);
              setCaretPos(pos);
              const at = matchInlineAtTrigger(val.slice(0, pos));
              if (at) void loadAtFiles(at.query);
              else if (fileSuggestions.length > 0) setFileSuggestions([]);
            }}
            onClick={(e) => setCaretPos((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
            onKeyUp={(e) => setCaretPos((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            className="orca-scrollbar block max-h-44 min-h-[38px] w-full resize-none bg-transparent px-2.5 py-2 text-[14px] leading-snug text-foreground placeholder:text-muted-foreground outline-none"
          />

          <div className="relative flex items-center justify-between gap-1.5 px-1 pt-0.5">
            {/* Left [+] 3-Column Tool Grid Trigger */}
            <div className="relative flex items-center gap-1">
              <button
                type="button"
                data-testid="composer-plus-btn"
                aria-label={copy.workbench.plusMenuTitle}
                title={copy.workbench.plusMenuTitle}
                onClick={() => {
                  setPlusOpen((v) => !v);
                  setQuotaOpen(false);
                  setPermOpen(false);
                  setModelOpen(false);
                }}
                className={`inline-flex ${app.viewport.isMobile ? "size-9" : "size-8"} items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground`}
              >
                <Plus className="size-4" />
              </button>

              <AdaptiveOverlay
                open={plusOpen}
                onClose={() => setPlusOpen(false)}
                isMobile={app.viewport.isMobile}
                kind="popover"
                placement="top"
                align="left"
                widthClass="w-[392px]"
                title={copy.workbench.plusMenuTitle}
                closeLabel={copy.workbench.closePopover}
              >
                <div className="grid grid-cols-3 gap-2 p-2.5">
                  {[
                    {
                      icon: <Paperclip className="size-4" />,
                      label: copy.workbench.plusUploadFile,
                      onClick: () => {
                        setPlusOpen(false);
                        fileInputRef.current?.click();
                      },
                    },
                    {
                      icon: <Camera className="size-4" />,
                      label: copy.workbench.plusTakePhoto,
                      onClick: () => {
                        setPlusOpen(false);
                        cameraInputRef.current?.click();
                      },
                    },
                    {
                      icon: <AtSign className="size-4" />,
                      label: copy.workbench.plusMentionFile,
                      onClick: () => {
                        setPlusOpen(false);
                        const next = `${app.composerDraft}@`;
                        app.setComposerDraft(next);
                        setCaretPos(next.length);
                        void loadAtFiles("");
                        textareaRef.current?.focus();
                      },
                    },
                    {
                      icon: <Slash className="size-4" />,
                      label: copy.workbench.plusSkills,
                      onClick: () => {
                        setPlusOpen(false);
                        const next = `${app.composerDraft}/`;
                        app.setComposerDraft(next);
                        setCaretPos(next.length);
                        textareaRef.current?.focus();
                      },
                    },
                    {
                      icon: <KeyRound className="size-4 text-status-success" />,
                      label: copy.workbench.plusSaveEnvSecret,
                      onClick: () => {
                        setPlusOpen(false);
                        app.openEnvSecretModal();
                      },
                    },
                    {
                      icon: <Terminal className="size-4" />,
                      label: copy.workbench.tabShell,
                      onClick: () => {
                        setPlusOpen(false);
                        app.setWorkbenchOpen(true);
                        app.setWorkbenchKind("terminal");
                      },
                    },
                  ].map((item, i) => (
                    <button
                      key={i}
                      type="button"
                      onClick={item.onClick}
                      className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-border/60 bg-muted/35 px-2 py-3 text-center text-[11.5px] font-medium text-foreground transition-colors hover:bg-accent"
                    >
                      {item.icon}
                      <span className="whitespace-normal leading-tight">{item.label}</span>
                    </button>
                  ))}
                </div>
              </AdaptiveOverlay>
            </div>

            {/* Right Controls */}
            <div className="relative flex min-w-0 items-center gap-1">
              {/* Dual-Ring Context + Quota Gauge */}
              <div className="relative">
                <button
                  type="button"
                  data-testid="composer-quota-btn"
                  onClick={() => {
                    setQuotaOpen((v) => !v);
                    setPlusOpen(false);
                    setPermOpen(false);
                    setModelOpen(false);
                    if (!quotaOpen) void app.refreshQuota();
                  }}
                  title={copy.workbench.ringStatusTitle}
                  aria-label={copy.workbench.ringStatusTitle}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg hover:bg-accent"
                >
                  <DualRingGauge contextPct={contextPct} quotaPct={activeQuotaPct} />
                </button>

                <AdaptiveOverlay
                  open={quotaOpen}
                  onClose={() => setQuotaOpen(false)}
                  isMobile={app.viewport.isMobile}
                  kind="popover"
                  placement="top"
                  align="right"
                  widthClass="w-[330px]"
                  title={copy.session.quotaTitle}
                  closeLabel={copy.workbench.closePopover}
                >
                  <div className="orca-scrollbar max-h-[min(560px,74vh)] space-y-2 overflow-y-auto p-3 pb-3.5 pr-2 text-[12.5px]">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[12px]">
                        <span className="text-muted-foreground">{copy.workbench.ringContextLabel}</span>
                        <span className="tabular-nums font-mono font-medium">{contextPct}%</span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                        <div className="h-full rounded-full bg-status-success" style={{ width: `${contextPct}%` }} />
                      </div>
                    </div>

                    {quotaEntries.length === 0 ? (
                      <div className="text-[12px] text-muted-foreground">
                        {app.quotaLoading ? copy.workbench.ringQuotaLoading : copy.workbench.ringQuotaNoDataHint}
                      </div>
                    ) : (
                      quotaEntries.map((entry) => (
                        <div key={entry.engineId} className="space-y-1 border-t border-border pt-2">
                          <div className="flex items-center gap-1.5">
                            <EngineIcon engine={entry.engineId} size={14} />
                            <span className="font-medium text-foreground">{engineLabel(entry.engineId)}</span>
                            {entry.plan ? (
                              <span className="ml-auto rounded bg-muted px-1.5 py-px text-[10.5px] text-muted-foreground">
                                {entry.plan}
                              </span>
                            ) : null}
                          </div>
                          {entry.windows.map((win, idx) => {
                            const winKey = String(win.id || win.window || win.label || "");
                            const normalizedKey = winKey === "five_hour" ? "5h" : winKey === "weekly" ? "7d" : winKey;
                            const rem = Number(win.remainingPercent ?? win.remaining_percent);
                            const used = Number(win.usedPercent ?? win.used_percent ?? (Number.isFinite(rem) ? 100 - rem : 0));
                            const pctLeft = Math.max(0, Math.min(100, Math.round(Number.isFinite(rem) ? rem : 100 - used)));
                            const resetLabel = win.resetAt ? formatQuotaResetLocalized(String(win.resetAt), locale) : "";
                            return (
                              <div key={idx} className="space-y-0.5">
                                <div className="flex items-center justify-between text-[11.5px] text-muted-foreground">
                                  <span>{localizeQuotaWindowLabel(normalizedKey, locale) || localizeQuotaGroupName(winKey, locale) || winKey}</span>
                                  <span className="tabular-nums font-mono text-foreground">{pctLeft}%</span>
                                </div>
                                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                                  <div
                                    className={`h-full rounded-full ${
                                      pctLeft <= 15
                                        ? "bg-destructive"
                                        : pctLeft <= 35
                                          ? "bg-status-warning"
                                          : "bg-callout-note"
                                    }`}
                                    style={{ width: `${pctLeft}%` }}
                                  />
                                </div>
                                {resetLabel ? (
                                  <div className="text-[11px] text-muted-foreground">{resetLabel}</div>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      ))
                    )}
                  </div>
                </AdaptiveOverlay>
              </div>

              {/* Risk-Colored Permission Mode Pill */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => {
                    setPermOpen((v) => !v);
                    setPlusOpen(false);
                    setQuotaOpen(false);
                    setModelOpen(false);
                  }}
                  className={`inline-flex h-8 max-w-[110px] items-center gap-1 rounded-lg border px-2 text-[12px] font-medium transition-colors hover:bg-accent ${permColorCls}`}
                >
                  <Shield className="size-3.5 shrink-0" />
                  <span className="hidden truncate sm:inline">{permLabel}</span>
                </button>

                <AdaptiveOverlay
                  open={permOpen}
                  onClose={() => setPermOpen(false)}
                  isMobile={app.viewport.isMobile}
                  kind="popover"
                  placement="top"
                  align="right"
                  widthClass="w-[240px]"
                  title={copy.session.permissionTitle}
                  closeLabel={copy.workbench.closePopover}
                >
                  <div className="space-y-0.5 p-1.5 text-[12.5px]">
                    {[
                      ["default", copy.session.permModeDefault, ""],
                      ["acceptEdits", copy.session.permModeAcceptEdits, "text-status-warning-text"],
                      ["bypass", copy.session.permModeBypass, "text-destructive"],
                    ].map(([mode, label, tone]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => void handleSwitchPermissionMode(mode!)}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left hover:bg-accent"
                      >
                        <span className={tone}>{label}</span>
                        {permMode === mode ? <Check className="size-3.5" /> : null}
                      </button>
                    ))}
                  </div>
                </AdaptiveOverlay>
              </div>

              {/* Engine / Model Pill + Effort + Full Untruncated Cross-Engine Handoff */}
              <div className="relative min-w-0">
                <button
                  type="button"
                  data-testid="composer-model-btn"
                  onClick={() => {
                    setModelOpen((v) => !v);
                    setPlusOpen(false);
                    setQuotaOpen(false);
                    setPermOpen(false);
                  }}
                  className="inline-flex h-8 max-w-[175px] items-center gap-1.5 rounded-lg border border-border px-2 text-[12px] font-medium text-foreground transition-colors hover:bg-accent"
                >
                  <EngineIcon engine={currentEngineId} size={14} />
                  <span className="truncate">{currentModel}</span>
                  <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                </button>

                <AdaptiveOverlay
                  open={modelOpen}
                  onClose={() => setModelOpen(false)}
                  isMobile={app.viewport.isMobile}
                  kind="popover"
                  placement="top"
                  align="right"
                  widthClass="w-[340px]"
                  title={copy.session.modelLabel}
                  closeLabel={copy.workbench.closePopover}
                >
                  <div className="flex max-h-[68vh] flex-col p-2.5 text-[12.5px]">
                    <div className="relative mb-2 shrink-0">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                      <input
                        type="text"
                        value={modelSearch}
                        onChange={(e) => setModelSearch(e.target.value)}
                        placeholder={copy.session.modelSearchPlaceholder}
                        className="h-8 w-full rounded-lg border border-input bg-background pl-8 pr-2.5 text-[12.5px] outline-none focus:border-ring"
                      />
                    </div>

                    <div className="orca-scrollbar orca-scroll-fade min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-1">
                      <div className="space-y-0.5">
                        {allModels.length > 0 ? (
                          allModels.map((m) => (
                            <button
                              key={m.id}
                              type="button"
                              onClick={() => {
                                setSelectedModel(m.id);
                                setModelOpen(false);
                              }}
                              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left hover:bg-accent"
                            >
                              <span className="truncate font-mono text-[12px]">{m.label || m.id}</span>
                              {currentModel === m.id ? <Check className="size-3.5 shrink-0" /> : null}
                            </button>
                          ))
                        ) : (
                          <div className="px-2 py-1.5 text-[12px] text-muted-foreground">
                            {copy.session.modelDefault}
                          </div>
                        )}
                      </div>

                      {/* Untruncated Full Cross-Engine Handoff List */}
                      <div className="border-t border-border pt-2">
                        <div className="mb-1.5 px-1 text-[11px] font-medium tracking-wider text-muted-foreground">
                          {copy.workbench.presetHandoff.replace(/\s+\//, " / ")}
                        </div>
                        <div className="space-y-0.5">
                          {app.engines.map((eng) => (
                            <button
                              key={eng.id}
                              type="button"
                              onClick={() => void handleHandoffEngine(eng.id)}
                              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                            >
                              <EngineIcon engine={eng.id} size={14} />
                              <span className="min-w-0 flex-1 truncate">{eng.label || engineLabel(eng.id)}</span>
                              {eng.id.toLowerCase() === currentEngineId ? (
                                <Check className="size-3.5 shrink-0 text-status-success" />
                              ) : null}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>

                    {/* Effort Segmented Control */}
                    <div className="mt-2.5 shrink-0 border-t border-border pt-2">
                      <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                        {copy.session.effortLabel}
                      </div>
                      <div className="grid grid-cols-4 gap-1 rounded-lg bg-muted p-0.5">
                        {EFFORT_OPTIONS.map((ef) => {
                          const labelMap = copy.session.effortLabelsShort as unknown as Record<string, string>;
                          const label = labelMap?.[ef] || ef;
                          return (
                            <button
                              key={ef}
                              type="button"
                              onClick={() => setSelectedEffort(ef)}
                              className={`rounded-md py-1 text-[11.5px] font-medium transition-colors ${
                                selectedEffort === ef
                                  ? "bg-background text-foreground shadow-xs"
                                  : "text-muted-foreground hover:text-foreground"
                              }`}
                            >
                              {label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </AdaptiveOverlay>
              </div>

              {/* Primary Send / Stop Round Button */}
              <button
                type="button"
                aria-label={isRunning && !app.composerDraft.trim() ? copy.session.stop : copy.session.send}
                onClick={() => void handleSubmit()}
                className={`inline-flex ${
                  app.viewport.isMobile ? "size-10" : "size-8"
                } shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90`}
              >
                {isRunning && !app.composerDraft.trim() ? (
                  <Square className="size-3.5 fill-current" />
                ) : (
                  <ArrowUp className="size-4" strokeWidth={2.2} />
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
