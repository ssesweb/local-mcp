/*
 * Adapted from stablyai/orca (src/renderer/src/components/tab-group/panel/TabGroupHeaderStrip.tsx).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useState } from "react";
import {
  ArrowLeft,
  Folder,
  MoreHorizontal,
  PanelRight,
  Plus,
  Share2,
  Users,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useBackDismiss } from "@/lib/mobile-shell";
import { useApp } from "@/state/store";
import { BotAvatar, EngineIcon } from "@/lib/assets-bridge";

export interface OrcaTabStripProps {
  isMobile: boolean;
  onBackMobile: () => void;
  onOpenNewInProject: () => void;
  onOpenShare: () => void;
  onOpenRename: () => void;
  onOpenBotProfile: (botId: string) => void;
}

export function OrcaTabStrip({
  isMobile,
  onBackMobile,
  onOpenNewInProject,
  onOpenShare,
  onOpenRename,
  onOpenBotProfile,
}: OrcaTabStripProps) {
  const { copy, engineLabel } = useI18n();
  const app = useApp();
  const [moreOpen, setMoreOpen] = useState(false);

  useBackDismiss(moreOpen, () => setMoreOpen(false));

  const detail = app.activeSessionDetail;
  const activeTab = app.openTabs.find((t) => t.sessionId === app.activeSessionId);
  const linkedBot = activeTab?.botId ? app.bots.find((b) => b.botId === activeTab.botId) : undefined;
  const cwd = detail?.cwd || "";
  const cwdShort = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() || cwd : "";
  const subagentsCount = Array.isArray(detail?.activeSubagents) ? detail.activeSubagents.length : 0;
  const parentId = String(detail?.parentSessionId || "");
  const isRunning = String(detail?.status || "").toLowerCase() === "running";

  if (isMobile) {
    return (
      <header className="relative flex h-12 shrink-0 items-center gap-1.5 border-b border-border bg-(--background) px-2">
        <button
          type="button"
          data-testid="mobile-back-btn"
          onClick={onBackMobile}
          aria-label={copy.nav.backToList}
          className="orca-touch-target inline-flex items-center justify-center rounded-md text-foreground hover:bg-accent"
        >
          <ArrowLeft className="size-5" />
        </button>

        {linkedBot ? (
          <BotAvatar
            avatar={linkedBot.avatar}
            seedName={linkedBot.name}
            size={24}
            onClick={() => onOpenBotProfile(linkedBot.botId)}
          />
        ) : (
          <EngineIcon engine={detail?.engine || activeTab?.engine} size={18} />
        )}

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold text-foreground">
              {detail?.title || detail?.originalTitle || activeTab?.title || copy.session.untitled}
            </span>
            {isRunning ? <span className="size-2 shrink-0 rounded-full bg-[#eab308] animate-pulse" /> : null}
          </div>
          {cwdShort ? (
            <span className="block truncate text-[11px] font-mono text-muted-foreground">{cwdShort}</span>
          ) : null}
        </div>

        <button
          type="button"
          data-testid="mobile-wb-toggle"
          onClick={() => app.setWorkbenchOpen(!app.workbenchOpen)}
          aria-label={copy.workbench.toolsBtn}
          className="orca-touch-target inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <PanelRight className="size-4" />
        </button>
        <button
          type="button"
          onClick={() => setMoreOpen((v) => !v)}
          aria-label={copy.session.moreActions}
          className="orca-touch-target inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <MoreHorizontal className="size-4" />
        </button>

        {moreOpen ? (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setMoreOpen(false)} />
            <div className="orca-popover-animate absolute right-2 top-11 z-50 w-44 rounded-lg border border-(--floating-border-default) bg-popover p-1 text-popover-foreground orca-floating">
              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false);
                  onOpenRename();
                }}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[13px] hover:bg-accent"
              >
                {copy.session.rename}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false);
                  onOpenShare();
                }}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[13px] hover:bg-accent"
              >
                {copy.share.btn}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false);
                  onOpenNewInProject();
                }}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[13px] hover:bg-accent"
              >
                {copy.workbench.newInProject}
              </button>
            </div>
          </>
        ) : null}
      </header>
    );
  }

  return (
    <header className="flex h-(--app-header-height) shrink-0 items-center justify-between gap-2 border-b border-(--strip-border) bg-(--tab-bar) px-1.5 select-none">
      {/* Left Orca Pill Tab Strip */}
      <div className="orca-scrollbar flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
        {parentId ? (
          <button
            type="button"
            onClick={() => app.selectSession(parentId)}
            className="mr-1 inline-flex h-(--pill-height) shrink-0 items-center gap-1 rounded-md border border-border px-2 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="size-3" />
            <span>{copy.workbench.subagentBackParent}</span>
          </button>
        ) : null}

        {app.openTabs.map((tab, idx) => {
          const isActive = tab.sessionId === app.activeSessionId;
          const prevActive = idx > 0 && app.openTabs[idx - 1]?.sessionId === app.activeSessionId;
          const tabBot = tab.botId ? app.bots.find((b) => b.botId === tab.botId) : undefined;
          return (
            <React.Fragment key={tab.sessionId}>
              {idx > 0 && !isActive && !prevActive ? (
                <span className="h-3.5 w-px shrink-0 bg-(--tab-strip-divider)" />
              ) : null}
              <div
                role="tab"
                tabIndex={0}
                aria-selected={isActive}
                onClick={() => app.selectSession(tab.sessionId, { botId: tab.botId })}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    app.selectSession(tab.sessionId, { botId: tab.botId });
                  }
                }}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    app.closeSessionTab(tab.sessionId);
                  }
                }}
                className={`group flex h-(--pill-height) max-w-[280px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[12.5px] transition-colors ${
                  isActive
                    ? "bg-(--tab-active) font-medium text-foreground shadow-2xs"
                    : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
                }`}
              >
                {tabBot ? (
                  <BotAvatar
                    avatar={tabBot.avatar}
                    seedName={tabBot.name}
                    size={16}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenBotProfile(tabBot.botId);
                    }}
                  />
                ) : (
                  <EngineIcon engine={tab.engine} size={14} title={engineLabel(tab.engine)} />
                )}
                <span className="truncate">{tab.title || copy.session.untitled}</span>
                {isActive && isRunning ? (
                  <span className="size-1.5 shrink-0 rounded-full bg-[#eab308] animate-pulse" />
                ) : null}
                <button
                  type="button"
                  aria-label={copy.workbench.closeTab}
                  onClick={(e) => {
                    e.stopPropagation();
                    app.closeSessionTab(tab.sessionId);
                  }}
                  className="ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded opacity-0 transition-opacity hover:bg-foreground/12 group-hover:opacity-100"
                >
                  <X className="size-2.5" />
                </button>
              </div>
            </React.Fragment>
          );
        })}

        <button
          type="button"
          onClick={onOpenNewInProject}
          title={copy.workbench.newInProject}
          aria-label={copy.workbench.newInProject}
          className="ml-0.5 inline-flex h-(--pill-height) w-(--pill-height) shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/6 hover:text-foreground"
        >
          <Plus className="size-3.5" />
        </button>
      </div>

      {/* Right Context Controls */}
      <div className="relative flex shrink-0 items-center gap-1">
        {cwdShort ? (
          <button
            type="button"
            onClick={() => {
              app.setWorkbenchOpen(true);
              app.setWorkbenchKind("editor");
            }}
            title={cwd}
            className="hidden h-(--pill-height) max-w-[160px] items-center gap-1 rounded-md border border-border px-2 text-[11.5px] font-mono text-muted-foreground hover:bg-accent hover:text-foreground lg:inline-flex"
          >
            <Folder className="size-3 shrink-0" />
            <span className="truncate">{cwdShort}</span>
          </button>
        ) : null}

        {subagentsCount > 0 ? (
          <button
            type="button"
            onClick={() => {
              app.setWorkbenchOpen(true);
              app.setWorkbenchKind("subagents");
            }}
            className="inline-flex h-(--pill-height) items-center gap-1 rounded-md border border-border px-2 text-[11.5px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Users className="size-3" />
            <span className="tabular-nums">{subagentsCount}</span>
          </button>
        ) : null}

        {app.activeSessionId ? (
          <button
            type="button"
            onClick={onOpenShare}
            title={copy.share.btn}
            aria-label={copy.share.btn}
            className="inline-flex h-(--pill-height) items-center gap-1 rounded-md px-2 text-[12px] text-muted-foreground hover:bg-foreground/6 hover:text-foreground"
          >
            <Share2 className="size-3.5" />
            <span className="hidden xl:inline">{copy.share.btn}</span>
          </button>
        ) : null}

        <button
          type="button"
          onClick={() => app.setWorkbenchOpen(!app.workbenchOpen)}
          title={copy.workbench.toolsBtn}
          aria-label={copy.workbench.toolsBtn}
          className={`inline-flex h-(--pill-height) w-(--pill-height) items-center justify-center rounded-md transition-colors ${
            app.workbenchOpen
              ? "bg-foreground/10 text-foreground"
              : "text-muted-foreground hover:bg-foreground/6 hover:text-foreground"
          }`}
        >
          <PanelRight className="size-3.5" />
        </button>

        {app.activeSessionId ? (
          <button
            type="button"
            onClick={() => setMoreOpen((v) => !v)}
            aria-label={copy.session.moreActions}
            className="inline-flex h-(--pill-height) w-(--pill-height) items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/6 hover:text-foreground"
          >
            <MoreHorizontal className="size-3.5" />
          </button>
        ) : null}

        {moreOpen ? (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setMoreOpen(false)} />
            <div className="orca-popover-animate absolute right-0 top-8 z-50 w-44 rounded-lg border border-(--floating-border-default) bg-popover p-1 text-popover-foreground orca-floating">
              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false);
                  onOpenRename();
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-accent"
              >
                {copy.session.rename}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false);
                  onOpenShare();
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-accent"
              >
                {copy.share.btn}
              </button>
            </div>
          </>
        ) : null}
      </div>
    </header>
  );
}
