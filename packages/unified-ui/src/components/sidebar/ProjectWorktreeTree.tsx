/*
 * Adapted from stablyai/orca (src/renderer/src/components/sidebar/workspace-card/).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useState } from "react";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Copy,
  Folder,
  FolderGit2,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Share2,
} from "lucide-react";
import type {
  OrchestratedSessionRow,
  ProjectSectionModel,
} from "@localmcp/client-core/home-list";
import {
  TEMP_SESSION_PROJECT_KEY,
  UNGROUPED_PROJECT_KEY,
} from "@localmcp/client-core/home-list";
import type { SessionSummary } from "@localmcp/client-core";
import { useI18n } from "@/lib/i18n";
import { useBackDismiss } from "@/lib/mobile-shell";
import {
  EngineIcon,
  parseCallerSource,
  parseUserMessageSkillReferences,
} from "@/lib/assets-bridge";

export interface ProjectWorktreeTreeProps {
  mode: "groups" | "archived" | "projects" | "recent";
  globalPinnedSection: ProjectSectionModel | null;
  projectSections: readonly ProjectSectionModel[];
  recentItems: readonly OrchestratedSessionRow[];
  archivedItems: readonly OrchestratedSessionRow[];
  isMobile: boolean;
  onSelectSession: (sessionId: string) => void;
  onToggleProject: (projectKey: string) => void;
  onLoadMoreInProject: (projectKey: string) => void;
  onNewInProject: (projectPath: string) => void;
  onSessionAction: (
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
  ) => void;
}

function statusDotClass(status?: string): string {
  const s = String(status || "").toLowerCase();
  if (s === "running") return "bg-[#eab308] animate-pulse";
  if (s === "waiting") return "bg-[#f97316]";
  if (s === "error") return "bg-destructive";
  return "";
}

function cleanSessionPreview(raw?: string): string {
  if (!raw) return "";
  const stripped = parseUserMessageSkillReferences(raw).cleanText;
  return stripped.replace(/\s+/g, " ").trim();
}

export function ProjectWorktreeTree({
  mode,
  globalPinnedSection,
  projectSections,
  recentItems,
  archivedItems,
  isMobile,
  onSelectSession,
  onToggleProject,
  onLoadMoreInProject,
  onNewInProject,
  onSessionAction,
}: ProjectWorktreeTreeProps) {
  const { copy, engineLabel, formatRelativeTime, fmt } = useI18n();
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [copySubOpen, setCopySubOpen] = useState(false);

  useBackDismiss(Boolean(menuSessionId), () => {
    setCopySubOpen(false);
    setMenuSessionId(null);
  });

  const resolveGroupTitle = (section: ProjectSectionModel): string => {
    if (section.isPinnedSection) return copy.session.pinnedSection;
    if (section.key === TEMP_SESSION_PROJECT_KEY) return copy.workbench.tempSessionsProject;
    if (section.key === UNGROUPED_PROJECT_KEY) return copy.workbench.ungroupedProject;
    return section.group.name || section.group.path || section.key;
  };

  const renderSessionRow = (row: OrchestratedSessionRow) => {
    const s = row.session;
    const id = row.id;
    const title = s.title || s.originalTitle || copy.session.untitled;
    const preview = cleanSessionPreview(s.matchSnippet || s.preview);
    const dotCls = statusDotClass(s.status);
    const menuOpen = menuSessionId === id;
    const caller = s.hostLabel ? parseCallerSource(s.hostLabel) : null;
    const relTime = formatRelativeTime(s.updatedAt);

    return (
      <div
        key={id}
        className={`group relative flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2 ${
          isMobile ? "min-h-[54px] py-2" : "py-1.5"
        } transition-colors ${
          row.selected
            ? "bg-(--worktree-sidebar-foreground)/11 text-(--worktree-sidebar-foreground)"
            : "text-(--worktree-sidebar-foreground)/86 hover:bg-(--worktree-sidebar-accent)"
        }`}
        role="button"
        tabIndex={0}
        onClick={() => onSelectSession(id)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectSession(id);
          }
        }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <EngineIcon engine={s.engine} size={isMobile ? 16 : 15} title={engineLabel(s.engine)} />
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium leading-tight">
            {title}
          </span>
          {dotCls ? <span className={`size-2 shrink-0 rounded-full ${dotCls}`} /> : row.hasPendingQuestion ? (
            <span className="size-2 shrink-0 rounded-full bg-[#f97316]" />
          ) : null}
          <span
            className={`tabular-nums shrink-0 text-[11px] text-(--worktree-sidebar-foreground)/50 ${
              isMobile ? "" : menuOpen ? "opacity-0" : "group-hover:opacity-0"
            }`}
          >
            {relTime}
          </span>
          <button
            type="button"
            aria-label={copy.session.moreActions}
            onClick={(e) => {
              e.stopPropagation();
              setCopySubOpen(false);
              setMenuSessionId((curr) => (curr === id ? null : id));
            }}
            className={
              isMobile
                ? "-mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded text-(--worktree-sidebar-foreground)/60 hover:bg-(--worktree-sidebar-foreground)/12 hover:text-(--worktree-sidebar-foreground)"
                : `absolute right-1.5 top-1.5 inline-flex size-6 items-center justify-center rounded text-(--worktree-sidebar-foreground)/70 hover:bg-(--worktree-sidebar-foreground)/12 hover:text-(--worktree-sidebar-foreground) ${
                    menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus:opacity-100"
                  }`
            }
          >
            <MoreHorizontal className="size-3.5" />
          </button>
        </div>

        {(preview || s.worktreeName || (!s.sourceDeviceIsSelf && s.sourceDeviceName) || caller) ? (
          <div className="flex min-w-0 items-center gap-1.5 pl-[21px] text-[11.5px] leading-snug text-(--worktree-sidebar-foreground)/56">
            {s.worktreeName ? (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-(--worktree-sidebar-foreground)/8 px-1 py-px text-[10.5px] font-mono">
                <FolderGit2 className="size-2.5" />
                {s.worktreeName}
              </span>
            ) : null}
            {!s.sourceDeviceIsSelf && s.sourceDeviceName ? (
              <span className="shrink-0 rounded bg-(--worktree-sidebar-foreground)/8 px-1 py-px text-[10.5px]">
                {s.sourceDeviceName}
              </span>
            ) : null}
            {preview ? <span className="min-w-0 flex-1 truncate">{preview}</span> : null}
          </div>
        ) : null}

        {menuOpen ? (
          <>
            <div
              className="fixed inset-0 z-40"
              onClick={(e) => {
                e.stopPropagation();
                setMenuSessionId(null);
                setCopySubOpen(false);
              }}
            />
            <div
              className="orca-popover-animate absolute right-1 top-7 z-50 w-48 rounded-lg border border-(--floating-border-default) bg-popover p-1 text-popover-foreground orca-floating"
              onClick={(e) => e.stopPropagation()}
            >
              {row.pinScope !== "global" ? (
                <button
                  type="button"
                  onClick={() => {
                    onSessionAction("pin-global", s);
                    setMenuSessionId(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-accent"
                >
                  <Pin className="size-3.5" />
                  <span className="truncate">{copy.session.pinGlobal}</span>
                </button>
              ) : null}
              {row.pinScope !== "project" && !s.archived ? (
                <button
                  type="button"
                  onClick={() => {
                    onSessionAction("pin-project", s);
                    setMenuSessionId(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-accent"
                >
                  <Pin className="size-3.5 opacity-70" />
                  <span className="truncate">{copy.session.pinProject}</span>
                </button>
              ) : null}
              {row.pinScope ? (
                <button
                  type="button"
                  onClick={() => {
                    onSessionAction("unpin", s);
                    setMenuSessionId(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-accent"
                >
                  <PinOff className="size-3.5" />
                  <span className="truncate">{copy.session.unpin}</span>
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => {
                  onSessionAction("rename", s);
                  setMenuSessionId(null);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-accent"
              >
                <Pencil className="size-3.5" />
                <span className="truncate">{copy.session.rename}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  onSessionAction("share", s);
                  setMenuSessionId(null);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-accent"
              >
                <Share2 className="size-3.5" />
                <span className="truncate">{copy.share.btn}</span>
              </button>
              <button
                type="button"
                onClick={() => setCopySubOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-accent"
              >
                <span className="flex items-center gap-2 truncate">
                  <Copy className="size-3.5" />
                  {copy.session.copyMenu}
                </span>
                <ChevronRight className={`size-3 transition-transform ${copySubOpen ? "rotate-90" : ""}`} />
              </button>
              {copySubOpen ? (
                <div className="my-0.5 ml-3 space-y-0.5 border-l border-border pl-2">
                  {(
                    [
                      ["copy-id", copy.session.copySessionId],
                      ["copy-title", copy.session.copyTitle],
                      ["copy-link", copy.session.copyWebLink],
                      ["copy-deeplink", copy.session.copyDeepLink],
                    ] as const
                  ).map(([act, label]) => (
                    <button
                      key={act}
                      type="button"
                      onClick={() => {
                        onSessionAction(act, s);
                        setMenuSessionId(null);
                        setCopySubOpen(false);
                      }}
                      className="flex w-full items-center rounded px-2 py-1 text-left text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      {label}
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="my-1 h-px bg-border" />
              <button
                type="button"
                onClick={() => {
                  onSessionAction(s.archived ? "unarchive" : "archive", s);
                  setMenuSessionId(null);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-accent"
              >
                <Archive className="size-3.5" />
                <span className="truncate">
                  {s.archived ? copy.session.unarchive : copy.session.archive}
                </span>
              </button>
            </div>
          </>
        ) : null}
      </div>
    );
  };

  if (mode === "archived") {
    return archivedItems.length === 0 ? (
      <div className="px-4 py-8 text-center text-[12.5px] text-(--worktree-sidebar-foreground)/50">
        {copy.session.archivedEmpty}
      </div>
    ) : (
      <div className="space-y-0.5 px-1.5 pb-3">{archivedItems.map(renderSessionRow)}</div>
    );
  }

  if (mode === "recent") {
    return recentItems.length === 0 ? (
      <div className="px-4 py-8 text-center text-[12.5px] text-(--worktree-sidebar-foreground)/50">
        {copy.session.emptyTitle}
      </div>
    ) : (
      <div className="space-y-0.5 px-1.5 pb-3">{recentItems.map(renderSessionRow)}</div>
    );
  }

  const allSections = [
    ...(globalPinnedSection ? [globalPinnedSection] : []),
    ...projectSections,
  ];

  if (allSections.length === 0) {
    return (
      <div className="px-4 py-8 text-center text-[12.5px] text-(--worktree-sidebar-foreground)/50">
        {copy.session.emptyTitle}
      </div>
    );
  }

  return (
    <div className="space-y-1.5 px-1.5 pb-3">
      {allSections.map((section) => {
        const groupTitle = resolveGroupTitle(section);
        const canCreate = !section.isPinnedSection && section.key !== TEMP_SESSION_PROJECT_KEY && section.key !== UNGROUPED_PROJECT_KEY;
        return (
          <div key={section.key} className="space-y-0.5">
            <div className="group flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] font-medium text-(--worktree-sidebar-foreground)/62 hover:bg-(--worktree-sidebar-accent)/60">
              <button
                type="button"
                onClick={() => onToggleProject(section.key)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                {section.isOpen ? (
                  <ChevronDown className="size-3 shrink-0" />
                ) : (
                  <ChevronRight className="size-3 shrink-0" />
                )}
                {section.isPinnedSection ? (
                  <Pin className="size-3 shrink-0 opacity-75" />
                ) : (
                  <Folder className="size-3 shrink-0 opacity-75" />
                )}
                <span className="truncate">{groupTitle}</span>
              </button>
              {section.runningCount > 0 ? (
                <span className="tabular-nums shrink-0 rounded-full bg-[#eab308]/18 px-1.5 text-[10.5px] font-medium text-[#eab308]">
                  {section.runningCount}
                </span>
              ) : null}
              <span className="tabular-nums shrink-0 text-[10.5px] opacity-55">
                {section.effectiveTotal}
              </span>
              {canCreate ? (
                <button
                  type="button"
                  title={copy.workbench.newInProject}
                  aria-label={copy.workbench.newInProject}
                  onClick={(e) => {
                    e.stopPropagation();
                    onNewInProject(section.group.path || "");
                  }}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded opacity-0 transition-opacity hover:bg-(--worktree-sidebar-foreground)/12 group-hover:opacity-100"
                >
                  <Plus className="size-3" />
                </button>
              ) : null}
            </div>
            {section.isOpen ? (
              <div className="space-y-0.5 pl-1.5">
                {section.items.map(renderSessionRow)}
                {section.remainingCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => onLoadMoreInProject(section.key)}
                    className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-[11.5px] text-(--worktree-sidebar-foreground)/55 hover:bg-(--worktree-sidebar-accent) hover:text-(--worktree-sidebar-foreground)"
                  >
                    <span>
                      {fmt(copy.workbench.remainingCount, { n: section.remainingCount })}
                    </span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
