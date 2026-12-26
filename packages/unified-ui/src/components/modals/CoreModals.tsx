import React, { useEffect, useMemo, useState } from "react";
import { Check, Copy, Search, Share2 } from "lucide-react";
import type { SessionSummary } from "@localmcp/client-core";
import { useI18n } from "@/lib/i18n";
import { writeClipboardSafe } from "@/lib/mobile-shell";
import { useApp } from "@/state/store";
import { EngineIcon } from "@/lib/assets-bridge";
import { AdaptiveOverlay } from "@/components/shell/AdaptiveOverlay";

export function CmdKSearchModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { copy, engineLabel } = useI18n();
  const app = useApp();
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (open) setQuery("");
  }, [open]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    return app.sessions
      .filter((s) => {
        if (!q) return true;
        return (
          String(s.title || "").toLowerCase().includes(q) ||
          String(s.preview || "").toLowerCase().includes(q) ||
          String(s.projectName || "").toLowerCase().includes(q) ||
          String(s.engine || "").toLowerCase().includes(q)
        );
      })
      .slice(0, 20);
  }, [app.sessions, query]);

  return (
    <AdaptiveOverlay
      open={open}
      onClose={onClose}
      isMobile={app.viewport.isMobile}
      kind="dialog"
      widthClass="w-[560px]"
      title={copy.nav.searchPlaceholder}
      closeLabel={copy.workbench.closePopover}
    >
      <div className="flex max-h-[66vh] flex-col">
        <div className="relative border-b border-border px-3 py-2.5">
          <Search className="pointer-events-none absolute left-5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={copy.nav.searchPlaceholder}
            className="h-9 w-full rounded-lg border border-input bg-background pl-9 pr-3 text-[13.5px] outline-none focus:border-ring"
          />
        </div>
        <div className="orca-scrollbar min-h-0 flex-1 overflow-y-auto p-1.5">
          {results.length === 0 ? (
            <div className="py-10 text-center text-[12.5px] text-muted-foreground">
              {copy.session.noMatchTitle}
            </div>
          ) : (
            results.map((s) => {
              const id = s.compositeId || s.id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    app.selectSession(id, { openMobile: true });
                    onClose();
                  }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] hover:bg-accent"
                >
                  <EngineIcon engine={s.engine} size={16} title={engineLabel(s.engine)} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">
                      {s.title || s.originalTitle || copy.session.untitled}
                    </div>
                    <div className="truncate text-[11.5px] text-muted-foreground">
                      {s.projectName || s.cwd || ""}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </AdaptiveOverlay>
  );
}

export function NewSessionModal({
  open,
  initialCwd,
  onClose,
}: {
  open: boolean;
  initialCwd?: string;
  onClose: () => void;
}) {
  const { copy, engineLabel } = useI18n();
  const app = useApp();
  const availableEngines = useMemo(
    () => app.engines.filter((e) => e.available !== false && e.installed !== false),
    [app.engines]
  );
  const [engine, setEngine] = useState("");
  const [cwd, setCwd] = useState("");
  const [prompt, setPrompt] = useState("");
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!open) return;
    setEngine((curr) => curr || availableEngines[0]?.id || app.engines[0]?.id || "codex");
    setCwd(initialCwd || app.activeSessionDetail?.cwd || app.bootstrap?.allowedRoots?.[0] || "");
    setPrompt("");
  }, [open, initialCwd, availableEngines, app.engines, app.activeSessionDetail?.cwd, app.bootstrap?.allowedRoots]);

  const handleSubmit = async () => {
    if (!engine) return;
    setCreating(true);
    try {
      const id = await app.createNewSession({ engine, cwd, prompt: prompt.trim() || undefined });
      if (id) onClose();
    } finally {
      setCreating(false);
    }
  };

  return (
    <AdaptiveOverlay
      open={open}
      onClose={onClose}
      isMobile={app.viewport.isMobile}
      kind="dialog"
      widthClass="w-[500px]"
      title={copy.createModal.title}
      closeLabel={copy.workbench.closePopover}
    >
      <div className="space-y-3.5 p-4 text-[13px]">
        <div className="space-y-1.5">
          <label className="text-[12px] font-medium text-muted-foreground">
            {copy.createModal.engineLabel}
          </label>
          <div className="orca-scrollbar grid max-h-44 grid-cols-2 gap-1.5 overflow-y-auto sm:grid-cols-3">
            {(availableEngines.length > 0 ? availableEngines : app.engines).map((eng) => {
              const selected = engine === eng.id;
              return (
                <button
                  key={eng.id}
                  type="button"
                  onClick={() => setEngine(eng.id)}
                  className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-[12px] ${
                    selected
                      ? "border-primary bg-primary/10 font-medium text-foreground"
                      : "border-border text-muted-foreground hover:bg-accent"
                  }`}
                >
                  <EngineIcon engine={eng.id} size={15} />
                  <span className="truncate">{eng.label || engineLabel(eng.id)}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1">
          <label className="text-[12px] font-medium text-muted-foreground">
            {copy.createModal.cwdLabel}
          </label>
          <input
            type="text"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            placeholder={copy.createModal.projectPlaceholder}
            className="h-9 w-full rounded-lg border border-input bg-background px-3 font-mono text-[12.5px] outline-none focus:border-ring"
          />
        </div>

        <div className="space-y-1">
          <label className="text-[12px] font-medium text-muted-foreground">
            {copy.createModal.promptLabel}
          </label>
          <textarea
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={copy.createModal.promptPlaceholder}
            className="w-full resize-none rounded-lg border border-input bg-background p-2.5 text-[13px] outline-none focus:border-ring"
          />
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          <button
            type="button"
            onClick={onClose}
            className="h-8 rounded-md border border-border px-3 text-[12.5px] hover:bg-accent"
          >
            {copy.createModal.cancel}
          </button>
          <button
            type="button"
            disabled={creating || !engine}
            onClick={() => void handleSubmit()}
            className="h-8 rounded-md bg-primary px-4 text-[12.5px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {creating ? copy.createModal.creating : copy.createModal.submit}
          </button>
        </div>
      </div>
    </AdaptiveOverlay>
  );
}

export function RenameSessionModal({
  session,
  onClose,
}: {
  session: SessionSummary | null;
  onClose: () => void;
}) {
  const { copy } = useI18n();
  const app = useApp();
  const [title, setTitle] = useState("");

  useEffect(() => {
    if (session) setTitle(session.title || session.originalTitle || "");
  }, [session]);

  const handleSave = async () => {
    if (!session) return;
    const id = session.compositeId || session.id;
    const res = await app.api.requestJson("/api/ui/sessions/rename", {
      method: "POST",
      body: JSON.stringify({ id, sessionId: id, title: title.trim() }),
    });
    if (res.ok) {
      app.pushToast(copy.session.renameSaved, "success");
      await app.refreshBootstrap();
      await app.reloadActiveSession({ force: true });
      onClose();
    } else {
      app.pushToast(copy.session.renameFailed, "error");
    }
  };

  return (
    <AdaptiveOverlay
      open={Boolean(session)}
      onClose={onClose}
      isMobile={app.viewport.isMobile}
      kind="dialog"
      widthClass="w-[420px]"
      title={copy.session.rename}
      closeLabel={copy.workbench.closePopover}
    >
      <div className="space-y-3 p-4">
        <input
          type="text"
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={copy.session.renamePlaceholder}
          onKeyDown={(e) => {
            if (e.key === "Enter") void handleSave();
          }}
          className="h-9 w-full rounded-lg border border-input bg-background px-3 text-[13px] outline-none focus:border-ring"
        />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-8 rounded-md border border-border px-3 text-[12.5px] hover:bg-accent">
            {copy.session.renameCancel}
          </button>
          <button type="button" onClick={() => void handleSave()} className="h-8 rounded-md bg-primary px-3.5 text-[12.5px] font-medium text-primary-foreground">
            {copy.session.renameSave}
          </button>
        </div>
      </div>
    </AdaptiveOverlay>
  );
}

export function ShareSessionModal({
  session,
  onClose,
}: {
  session: SessionSummary | null;
  onClose: () => void;
}) {
  const { copy } = useI18n();
  const app = useApp();
  const [shareUrl, setShareUrl] = useState("");
  const [creating, setCreating] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setShareUrl("");
    setCopied(false);
  }, [session]);

  const createShare = async () => {
    if (!session) return;
    setCreating(true);
    try {
      const id = session.compositeId || session.id;
      const res = await app.api.requestJson<{
        share?: { url?: string; path?: string };
        url?: string;
        shareUrl?: string;
        path?: string;
      }>("/api/ui/shares", {
        method: "POST",
        body: JSON.stringify({ sessionId: id, mode: "snapshot" }),
      });
      if (res.ok && res.data) {
        const raw =
          res.data.share?.url ||
          res.data.share?.path ||
          res.data.shareUrl ||
          res.data.url ||
          res.data.path ||
          "";
        if (!raw) {
          app.pushToast(copy.share.loadFailed, "error");
          return;
        }
        const baseOrigin = app.api.getOrigin() || window.location.origin;
        const full = raw.startsWith("http")
          ? raw
          : `${baseOrigin}${raw.startsWith("/") ? "" : "/"}${raw}`;
        setShareUrl(full);
        app.pushToast(copy.share.createdToast, "success");
      } else {
        app.pushToast(copy.share.loadFailed, "error");
      }
    } finally {
      setCreating(false);
    }
  };

  return (
    <AdaptiveOverlay
      open={Boolean(session)}
      onClose={onClose}
      isMobile={app.viewport.isMobile}
      kind="dialog"
      widthClass="w-[460px]"
      title={copy.share.modalTitle}
      closeLabel={copy.workbench.closePopover}
    >
      <div className="space-y-3 p-4 text-[13px]">
        {!shareUrl ? (
          <button
            type="button"
            disabled={creating}
            onClick={() => void createShare()}
            className="inline-flex h-9 w-full items-center justify-center gap-2 rounded-lg bg-primary text-[13px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            <Share2 className="size-4" />
            <span>{creating ? copy.share.creatingBtn : copy.share.createBtn}</span>
          </button>
        ) : (
          <div className="flex items-center gap-2">
            <input
              type="text"
              readOnly
              value={shareUrl}
              className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-muted px-2.5 font-mono text-[12px]"
            />
            <button
              type="button"
              onClick={() => {
                void writeClipboardSafe(shareUrl);
                setCopied(true);
                app.pushToast(copy.share.copiedToast, "success");
              }}
              className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg bg-primary px-3 text-[12.5px] font-medium text-primary-foreground"
            >
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              <span>{copy.share.copyLinkBtn}</span>
            </button>
          </div>
        )}
      </div>
    </AdaptiveOverlay>
  );
}
