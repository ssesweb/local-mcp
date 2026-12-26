import React from "react";
import { MessageSquare, Users, Link2, Settings } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { NavTab } from "@/state/store";

export interface MobileBottomTabsProps {
  activeNav: NavTab;
  onSelectNav: (nav: NavTab) => void;
  pendingCount: number;
  connected: boolean;
  hasUpdate: boolean;
}

export function MobileBottomTabs({
  activeNav,
  onSelectNav,
  pendingCount,
  connected,
  hasUpdate,
}: MobileBottomTabsProps) {
  const { copy } = useI18n();

  const tabs: Array<{ id: NavTab; label: string; icon: React.ReactNode }> = [
    {
      id: "messages",
      label: copy.workbench.rooms.tabMessages,
      icon: <MessageSquare className="size-5" strokeWidth={1.75} />,
    },
    {
      id: "contacts",
      label: copy.workbench.rooms.tabContacts,
      icon: <Users className="size-5" strokeWidth={1.75} />,
    },
    {
      id: "connect",
      label: copy.desktop.nav.connectRail,
      icon: <Link2 className="size-5" strokeWidth={1.75} />,
    },
    {
      id: "settings",
      label: copy.desktop.nav.settingsRail,
      icon: <Settings className="size-5" strokeWidth={1.75} />,
    },
  ];

  return (
    <nav
      aria-label={copy.desktop.nav.ariaLabel}
      className="flex shrink-0 items-stretch border-t border-(--worktree-sidebar-border) bg-(--worktree-sidebar) pb-safe-tabs"
    >
      {tabs.map((tab) => {
        const active = activeNav === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            data-testid={`nav-tab-${tab.id}`}
            onClick={() => onSelectNav(tab.id)}
            aria-current={active ? "page" : undefined}
            className={`relative flex min-h-[52px] flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors ${
              active
                ? "text-(--worktree-sidebar-foreground)"
                : "text-(--worktree-sidebar-foreground)/58"
            }`}
          >
            <span className="relative inline-flex items-center justify-center">
              {tab.icon}
              {tab.id === "messages" && pendingCount > 0 ? (
                <span className="tabular-nums absolute -right-2.5 -top-1 flex min-w-[16px] h-[16px] items-center justify-center rounded-full bg-[#ea580c] px-1 text-[10px] font-semibold leading-none text-white">
                  {pendingCount > 99 ? "99+" : pendingCount}
                </span>
              ) : null}
              {tab.id === "connect" ? (
                <span
                  className={`absolute -right-1 top-0 size-2 rounded-full ring-2 ring-(--worktree-sidebar) ${
                    connected ? "bg-status-success" : "bg-status-warning"
                  }`}
                />
              ) : null}
              {tab.id === "settings" && hasUpdate ? (
                <span className="absolute -right-1 top-0 size-2 rounded-full bg-destructive ring-2 ring-(--worktree-sidebar)" />
              ) : null}
            </span>
            <span className="truncate">{tab.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
