/*
 * Adapted from stablyai/orca (src/renderer/src/components/sidebar/index.tsx).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Archive,
  ArrowLeft,
  ListFilter,
  Plus,
  Search,
  X,
} from "lucide-react";
import { orchestrateHomeSessionList } from "@localmcp/client-core/home-list";
import type { SessionSummary } from "@localmcp/client-core";
import { useI18n } from "@/lib/i18n";
import { writeClipboardSafe } from "@/lib/mobile-shell";
import { useApp } from "@/state/store";
import { PinnedBotsSection } from "./PinnedBotsSection";
import { ProjectWorktreeTree } from "./ProjectWorktreeTree";
import { SessionFilterPopover } from "./SessionFilterPopover";

export interface OrcaSidebarProps {
  width?: number;
  isMobile: boolean;
  onOpenNewSession: (cwd?: string) => void;
  onOpenSearch: () => void;
  onOpenBotProfile: (botId: string) => void;
  onOpenShareSession: (session: SessionSummary) => void;
  onOpenRenameSession: (session: SessionSummary) => void;
}

export function OrcaSidebar({
  width,
  isMobile,
  onOpenNewSession,
  onOpenSearch,
  onOpenBotProfile,
  onOpenShareSession,
  onOpenRenameSession,
}: OrcaSidebarProps) {
  const { copy, fmt, engineLabel } = useI18n();
  const app = useApp();

  const [sessionView, setSessionView] = useState<"projects" | "recent">("projects");
  const [showArchived, setShowArchived] = useState(false);
  const [runningOnly, setRunningOnly] = useState(false);
  const [inlineQuery, setInlineQuery] = useState("");
  const [deviceFilters, setDeviceFilters] = useState<string[]>([]);
  const [engineFilters, setEngineFilters] = useState<string[]>([]);
  const [projectFilters, setProjectFilters] = useState<string[]>([]);
  const [filterOpen, setFilterOpen] = useState(false);
  const [botsCollapsed, setBotsCollapsed] = useState(false);
  const [botsSplitPx, setBotsSplitPx] = useState<number>(210);
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [projectWindows, setProjectWindows] = useState<Record<string, number>>({});

  const splitDragRef = useRef<{ startY: number; startH: number } | null>(null);

  const engineIds = useMemo(() => {
    const set = new Set<string>();
    for (const s of app.sessions) {
      if (s.engine) set.add(s.engine.toLowerCase());
    }
    for (const e of app.engines) {
      if (e.id) set.add(e.id.toLowerCase());
    }
    return Array.from(set).sort();
  }, [app.engines, app.sessions]);

  const projectOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of app.sessions) {
      const key = s.projectKey || s.rawProjectKey || "";
      if (!key) continue;
      if (!map.has(key)) map.set(key, s.projectName || key);
    }
    return Array.from(map.entries()).map(([key, name]) => ({ key, name }));
  }, [app.sessions]);

  const model = useMemo(
    () =>
      orchestrateHomeSessionList({
        sessions: app.sessions,
        bots: app.bots,
        botFolders: app.botFolders,
        pinnedBotsCollapsed: botsCollapsed,
        sharedBotContacts: app.sharedBotContacts,
        rooms: app.rooms,
        roomsEnabled: false,
        pendingQuestions: app.pendingQuestions,
        hostDeviceId: String(app.bootstrap?.hostDeviceId || app.bootstrap?.deviceId || ""),
        deviceFilters,
        engineFilters,
        projectFilters,
        runningOnly,
        searchQuery: inlineQuery,
        sessionView,
        showArchived,
        selectedSessionId: app.activeSessionId,
        expandedProjects,
        projectItemWindow: projectWindows,
        visibleProjectGroupLimit: 40,
        visibleRecentLimit: 80,
        isPhoneViewport: isMobile,
      }),
    [
      app.activeSessionId,
      app.bootstrap?.hostDeviceId,
      app.botFolders,
      app.bots,
      app.pendingQuestions,
      app.rooms,
      app.sessions,
      app.sharedBotContacts,
      botsCollapsed,
      deviceFilters,
      engineFilters,
      expandedProjects,
      inlineQuery,
      isMobile,
      projectFilters,
      projectWindows,
      runningOnly,
      sessionView,
      showArchived,
    ]
  );

  const activeFilterCount =
    deviceFilters.length + engineFilters.length + projectFilters.length + (runningOnly ? 1 : 0);

  const handleToggleFilter = (
    setter: React.Dispatch<React.SetStateAction<string[]>>,
    val: string
  ) => {
    setter((prev) => (prev.includes(val) ? prev.filter((item) => item !== val) : [...prev, val]));
  };

  const handleSessionAction = async (
    action:
      | "pin-global"
      | "pin-project"
      | "unpin"
      | "rename"
      | "share"
      | "copy-id"
      | "copy-title"
      | "copy-link"
      | "copy-deeplink"
      | "archive"
      | "unarchive",
    session: SessionSummary
  ) => {
    const id = session.compositeId || session.id;
    if (action === "rename") {
      onOpenRenameSession(session);
      return;
    }
    if (action === "share") {
      onOpenShareSession(session);
      return;
    }
    if (action === "copy-id") {
      await writeClipboardSafe(id);
      app.pushToast(copy.session.sessionIdCopied, "success");
      return;
    }
    if (action === "copy-title") {
      await writeClipboardSafe(session.title || session.originalTitle || "");
      app.pushToast(copy.session.titleCopied, "success");
      return;
    }
    if (action === "copy-link") {
      const baseOrigin = app.api.getOrigin() || window.location.origin;
      const url = `${baseOrigin}/remote/chat?session=${encodeURIComponent(id)}`;
      await writeClipboardSafe(url);
      app.pushToast(copy.session.webLinkCopied, "success");
      return;
    }
    if (action === "copy-deeplink") {
      await writeClipboardSafe(`localmcp://session/${encodeURIComponent(id)}`);
      app.pushToast(copy.session.deepLinkCopied, "success");
      return;
    }
    if (action === "pin-global" || action === "pin-project" || action === "unpin") {
      const pinScope = action === "pin-global" ? "global" : action === "pin-project" ? "project" : "";
      const res = await app.api.requestJson("/api/ui/sessions/pin", {
        method: "POST",
        body: JSON.stringify({ id, sessionId: id, pinned: Boolean(pinScope), pinScope }),
      });
      if (res.ok) {
        app.pushToast(
          action === "pin-global"
            ? copy.session.pinnedGlobalToast
            : action === "pin-project"
              ? copy.session.pinnedProjectToast
              : copy.session.unpinnedToast,
          "success"
        );
        void app.refreshBootstrap();
      } else {
        app.pushToast(copy.session.pinFailed, "error");
      }
      return;
    }
    if (action === "archive" || action === "unarchive") {
      const res = await app.api.requestJson("/api/ui/sessions/archive", {
        method: "POST",
        body: JSON.stringify({ id, sessionId: id, archived: action === "archive" }),
      });
      if (res.ok) {
        app.pushToast(
          action === "archive" ? copy.session.archivedToast : copy.session.unarchivedToast,
          "success"
        );
        void app.refreshBootstrap();
      } else {
        app.pushToast(copy.session.archiveFailed, "error");
      }
    }
  };

  const handleToggleProject = (key: string) => {
    setExpandedProjects((prev) => ({ ...prev, [key]: !(prev[key] ?? true) }));
  };

  const handleCollapseAll = () => {
    const next: Record<string, boolean> = {};
    for (const sec of model.projectSections) next[sec.key] = false;
    setExpandedProjects(next);
  };

  const handleExpandAll = () => {
    const next: Record<string, boolean> = {};
    for (const sec of model.projectSections) next[sec.key] = true;
    setExpandedProjects(next);
  };

  const pendingAttentionCount = model.waitingBanner.count;
  const firstPendingSession = model.waitingBanner.sessions[0];

  return (
    <aside
      style={isMobile ? undefined : { width: width || 284 }}
      className={`flex h-full shrink-0 flex-col overflow-hidden bg-(--worktree-sidebar) text-(--worktree-sidebar-foreground) ${
        isMobile ? "w-full" : ""
      }`}
    >
      {/* Top Compact Toolbar */}
      <div className="relative flex shrink-0 items-center gap-1.5 px-2 pb-1.5 pt-2">
        {showArchived ? (
          <button
            type="button"
            onClick={() => setShowArchived(false)}
            className="flex h-8 flex-1 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium hover:bg-(--worktree-sidebar-accent)"
          >
            <ArrowLeft className="size-3.5" />
            <span className="truncate">{copy.session.archivedHeader}</span>
          </button>
        ) : (
          <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-(--worktree-sidebar-border) bg-(--worktree-sidebar-foreground)/5 px-2">
            <Search className="size-3.5 shrink-0 text-(--worktree-sidebar-foreground)/48" />
            <input
              type="text"
              value={inlineQuery}
              onChange={(e) => setInlineQuery(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
                  e.preventDefault();
                  onOpenSearch();
                }
              }}
              placeholder={copy.nav.searchPlaceholder}
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-(--worktree-sidebar-foreground) placeholder:text-(--worktree-sidebar-foreground)/42 outline-none"
            />
            {inlineQuery ? (
              <button
                type="button"
                onClick={() => setInlineQuery("")}
                aria-label={copy.nav.clearSearch}
                className="text-(--worktree-sidebar-foreground)/50 hover:text-(--worktree-sidebar-foreground)"
              >
                <X className="size-3" />
              </button>
            ) : (
              <button
                type="button"
                onClick={onOpenSearch}
                className="hidden shrink-0 rounded bg-(--worktree-sidebar-foreground)/8 px-1.5 py-0.5 text-[10px] font-mono text-(--worktree-sidebar-foreground)/55 sm:inline"
              >
                Ctrl+K
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          onClick={() => setFilterOpen((v) => !v)}
          aria-label={copy.workbench.filterToggleLabel}
          title={copy.workbench.filterToggleLabel}
          className={`relative inline-flex ${isMobile ? "size-9" : "size-8"} shrink-0 items-center justify-center rounded-md border transition-colors ${
            filterOpen || activeFilterCount > 0
              ? "border-(--worktree-sidebar-foreground)/28 bg-(--worktree-sidebar-accent) text-(--worktree-sidebar-foreground)"
              : "border-transparent text-(--worktree-sidebar-foreground)/68 hover:bg-(--worktree-sidebar-accent)"
          }`}
        >
          <ListFilter className="size-4" />
          {activeFilterCount > 0 ? (
            <span className="tabular-nums absolute -right-0.5 -top-0.5 flex size-4 items-center justify-center rounded-full bg-primary text-[9.5px] font-semibold text-primary-foreground">
              {activeFilterCount}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          onClick={() => onOpenNewSession()}
          aria-label={copy.nav.newSession}
          title={copy.nav.newSession}
          className={`inline-flex ${isMobile ? "size-9" : "size-8"} shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground transition-opacity hover:opacity-90`}
        >
          <Plus className="size-4" />
        </button>

        <SessionFilterPopover
          open={filterOpen}
          onClose={() => setFilterOpen(false)}
          isMobile={isMobile}
          sessionView={sessionView}
          onChangeSessionView={setSessionView}
          runningOnly={runningOnly}
          onToggleRunningOnly={() => setRunningOnly((v) => !v)}
          devices={app.devices}
          deviceFilters={deviceFilters}
          onToggleDeviceFilter={(id) => handleToggleFilter(setDeviceFilters, id)}
          engines={engineIds}
          engineFilters={engineFilters}
          onToggleEngineFilter={(id) => handleToggleFilter(setEngineFilters, id)}
          projects={projectOptions}
          projectFilters={projectFilters}
          onToggleProjectFilter={(k) => handleToggleFilter(setProjectFilters, k)}
          onCollapseAll={handleCollapseAll}
          onExpandAll={handleExpandAll}
          onClearAll={() => {
            setDeviceFilters([]);
            setEngineFilters([]);
            setProjectFilters([]);
            setRunningOnly(false);
          }}
          onAddDevice={() => app.setActiveNav("connect")}
        />
      </div>

      {/* Pending Ask / Permission Attention Banner */}
      {pendingAttentionCount > 0 ? (
        <button
          type="button"
          onClick={() => {
            if (firstPendingSession) {
              app.selectSession(firstPendingSession.compositeId || firstPendingSession.id, {
                openMobile: true,
              });
            }
          }}
          className="mx-2 mb-1.5 flex shrink-0 items-center gap-2 rounded-lg border border-[#f97316]/35 bg-[#f97316]/12 px-2.5 py-1.5 text-left text-[12px] font-medium text-(--worktree-sidebar-foreground) transition-colors hover:bg-[#f97316]/18"
        >
          <AlertCircle className="size-3.5 shrink-0 text-[#f97316]" />
          <span className="min-w-0 flex-1 truncate">
            {fmt(copy.session.waitingApproval, {
              engine: firstPendingSession ? engineLabel(firstPendingSession.engine) : copy.brand.name,
            })}
          </span>
          <span className="tabular-nums rounded-full bg-[#ea580c] px-1.5 text-[10.5px] font-semibold leading-4 text-white">
            {pendingAttentionCount}
          </span>
        </button>
      ) : null}

      {/* Pinned Bots Split Pane */}
      {model.pinnedBotsSection.visible && !showArchived ? (
        <>
          <div
            className="flex min-h-0 shrink-0 flex-col overflow-hidden"
            style={{
              maxHeight: botsCollapsed ? "30px" : `${botsSplitPx}px`,
            }}
          >
            <PinnedBotsSection
              model={model.pinnedBotsSection}
              isMobile={isMobile}
              collapsedSection={botsCollapsed}
              onToggleSection={() => setBotsCollapsed((v) => !v)}
              onSelectBot={(row) => {
                const target = row.boundSessionId || row.draftSessionId;
                if (target) {
                  app.selectSession(target, { openMobile: true, botId: row.botId });
                } else {
                  onOpenBotProfile(row.botId);
                }
              }}
              onOpenBotProfile={(row) => onOpenBotProfile(row.botId)}
              onOpenTemplates={() => app.setActiveNav("contacts")}
              onCreateBot={() => app.setActiveNav("contacts")}
            />
          </div>
          {!botsCollapsed ? (
            <div
              className="orca-row-resize-handle px-2"
              onPointerDown={(e) => {
                splitDragRef.current = { startY: e.clientY, startH: botsSplitPx };
                (e.currentTarget as HTMLElement).setAttribute("data-dragging", "true");
                (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                if (!splitDragRef.current) return;
                const next = Math.max(96, Math.min(420, splitDragRef.current.startH + (e.clientY - splitDragRef.current.startY)));
                setBotsSplitPx(next);
              }}
              onPointerUp={(e) => {
                splitDragRef.current = null;
                (e.currentTarget as HTMLElement).removeAttribute("data-dragging");
              }}
              onPointerCancel={(e) => {
                splitDragRef.current = null;
                (e.currentTarget as HTMLElement).removeAttribute("data-dragging");
              }}
            />
          ) : (
            <div className="mx-2 my-1 h-px shrink-0 bg-(--worktree-sidebar-section-divider)" />
          )}
        </>
      ) : null}

      {/* Worktree / Project Session Tree */}
      <div className="orca-sidebar-scrollbar min-h-0 flex-1 overflow-y-auto pt-1">
        <ProjectWorktreeTree
          mode={model.mode}
          globalPinnedSection={model.globalPinnedSection}
          projectSections={model.projectSections}
          recentItems={model.recentItems}
          archivedItems={model.archivedItems}
          isMobile={isMobile}
          onSelectSession={(id) => app.selectSession(id, { openMobile: true })}
          onToggleProject={handleToggleProject}
          onLoadMoreInProject={(key) =>
            setProjectWindows((prev) => ({ ...prev, [key]: (prev[key] || 12) + 20 }))
          }
          onNewInProject={(cwd) => onOpenNewSession(cwd)}
          onSessionAction={(act, s) => void handleSessionAction(act, s)}
        />
      </div>

      {/* Subtle Footer Archive Toggle */}
      {model.archivedCount > 0 || showArchived ? (
        <div className="shrink-0 border-t border-(--worktree-sidebar-border) px-2 py-1.5">
          <button
            type="button"
            onClick={() => setShowArchived((v) => !v)}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-[12px] text-(--worktree-sidebar-foreground)/60 hover:bg-(--worktree-sidebar-accent) hover:text-(--worktree-sidebar-foreground)"
          >
            <Archive className="size-3.5" />
            <span className="truncate flex-1 text-left">
              {showArchived
                ? copy.session.archivedBack
                : fmt(copy.session.archivedToggle, { n: model.archivedCount })}
            </span>
          </button>
        </div>
      ) : null}
    </aside>
  );
}
