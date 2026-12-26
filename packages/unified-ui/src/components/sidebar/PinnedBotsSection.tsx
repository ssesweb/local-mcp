/*
 * Adapted from stablyai/orca (src/renderer/src/components/bots/sidebar/rows/BotRow.tsx).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useState } from "react";
import { ChevronDown, ChevronRight, Folder, Plus, Sparkles } from "lucide-react";
import type { PinnedBotsSectionModel, SidebarBotRow } from "@localmcp/client-core/home-list";
import { useI18n } from "@/lib/i18n";
import { BotAvatar, EngineIcon } from "@/lib/assets-bridge";

export interface PinnedBotsSectionProps {
  model: PinnedBotsSectionModel;
  isMobile: boolean;
  onSelectBot: (row: SidebarBotRow) => void;
  onOpenBotProfile: (row: SidebarBotRow) => void;
  onOpenTemplates: () => void;
  onCreateBot: () => void;
  collapsedSection: boolean;
  onToggleSection: () => void;
}

export function PinnedBotsSection({
  model,
  isMobile,
  onSelectBot,
  onOpenBotProfile,
  onOpenTemplates,
  onCreateBot,
  collapsedSection,
  onToggleSection,
}: PinnedBotsSectionProps) {
  const { copy, engineLabel } = useI18n();
  const [closedFolders, setClosedFolders] = useState<Record<string, boolean>>({});
  const avatarSize = isMobile ? 30 : 22;

  const toggleFolder = (folderId: string) => {
    setClosedFolders((prev) => ({ ...prev, [folderId]: !prev[folderId] }));
  };

  const renderBotRow = (row: SidebarBotRow) => {
    const stateLabel =
      row.state === "working" || row.state === "thinking"
        ? copy.workbench.rooms.botStateWorking
        : row.state === "waiting"
          ? copy.workbench.rooms.botStateWaiting
          : row.state === "blocked"
            ? copy.workbench.rooms.botStateBlocked
            : row.state === "done"
              ? copy.workbench.rooms.botStateDone
              : "";
    return (
      <div
        key={row.botId}
        role="button"
        tabIndex={0}
        onClick={() => onSelectBot(row)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectBot(row);
          }
        }}
        className={`group flex w-full cursor-pointer items-center gap-2 rounded-md px-2 ${
          isMobile ? "min-h-[46px] py-1.5" : "h-[30px]"
        } text-left text-[13px] transition-colors ${
          row.selected
            ? "bg-(--worktree-sidebar-foreground)/11 font-medium text-(--worktree-sidebar-foreground)"
            : "text-(--worktree-sidebar-foreground)/86 hover:bg-(--worktree-sidebar-accent)"
        }`}
      >
        <BotAvatar
          avatar={row.bot.avatar}
          seedName={row.name}
          state={row.state}
          size={avatarSize}
          showStateDot
          externalBadge={row.isExternal ? "E" : ""}
          title={copy.workbench.rooms.botEdit}
          ariaLabel={copy.workbench.rooms.botEdit}
          onClick={(e) => {
            e.stopPropagation();
            onOpenBotProfile(row);
          }}
        />
        <span className="min-w-0 flex-1 truncate">{row.name}</span>
        {row.isPending ? (
          <span className="size-2 shrink-0 rounded-full bg-agent-question" />
        ) : stateLabel ? (
          <span className="shrink-0 text-[11px] text-(--worktree-sidebar-foreground)/55">
            {stateLabel}
          </span>
        ) : row.engine ? (
          <EngineIcon
            engine={row.engine}
            size={13}
            title={engineLabel(row.engine)}
            className="opacity-70 group-hover:opacity-100"
          />
        ) : null}
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between px-2.5 py-1">
        <button
          type="button"
          onClick={onToggleSection}
          className="flex min-w-0 items-center gap-1 text-[11px] font-medium uppercase tracking-wider text-(--worktree-sidebar-foreground)/55 hover:text-(--worktree-sidebar-foreground)"
        >
          {collapsedSection ? (
            <ChevronRight className="size-3 shrink-0" />
          ) : (
            <ChevronDown className="size-3 shrink-0" />
          )}
          <span className="truncate">{copy.workbench.rooms.pinnedBotsTag}</span>
          <span className="tabular-nums text-[10.5px] opacity-70">{model.totalBotCount}</span>
          {model.pendingCount > 0 ? (
            <span className="tabular-nums ml-1 rounded-full bg-[#ea580c] px-1.5 text-[10px] font-semibold leading-4 text-white">
              {model.pendingCount}
            </span>
          ) : null}
        </button>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={onOpenTemplates}
            title={copy.workbench.rooms.botBrowseTemplates}
            aria-label={copy.workbench.rooms.botBrowseTemplates}
            className="inline-flex size-6 items-center justify-center rounded text-(--worktree-sidebar-foreground)/60 hover:bg-(--worktree-sidebar-accent) hover:text-(--worktree-sidebar-foreground)"
          >
            <Sparkles className="size-3" />
          </button>
          <button
            type="button"
            onClick={onCreateBot}
            title={copy.workbench.rooms.botCreate}
            aria-label={copy.workbench.rooms.botCreate}
            className="inline-flex size-6 items-center justify-center rounded text-(--worktree-sidebar-foreground)/60 hover:bg-(--worktree-sidebar-accent) hover:text-(--worktree-sidebar-foreground)"
          >
            <Plus className="size-3.5" />
          </button>
        </div>
      </div>

      {!collapsedSection ? (
        <div className="orca-sidebar-scrollbar min-h-0 flex-1 space-y-0.5 overflow-y-auto px-1.5 pb-1.5">
          {model.folders.map((folder) => {
            const isClosed = closedFolders[folder.id] ?? folder.collapsed;
            return (
              <div key={folder.id} className="space-y-0.5">
                <button
                  type="button"
                  onClick={() => toggleFolder(folder.id)}
                  className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-[11.5px] font-medium text-(--worktree-sidebar-foreground)/60 hover:bg-(--worktree-sidebar-accent) hover:text-(--worktree-sidebar-foreground)"
                >
                  {isClosed ? (
                    <ChevronRight className="size-3 shrink-0" />
                  ) : (
                    <ChevronDown className="size-3 shrink-0" />
                  )}
                  <Folder className="size-3 shrink-0 opacity-75" />
                  <span className="min-w-0 flex-1 truncate text-left">{folder.name}</span>
                  <span className="tabular-nums text-[10.5px] opacity-65">{folder.totalCount}</span>
                </button>
                {!isClosed ? (
                  <div className="pl-2 space-y-0.5">{folder.bots.map(renderBotRow)}</div>
                ) : null}
              </div>
            );
          })}
          {model.unfiledBots.map(renderBotRow)}
        </div>
      ) : null}
    </div>
  );
}
