/*
 * Adapted from stablyai/orca (src/renderer/src/components/app-rail/AppRail.tsx).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useState } from "react";
import {
  MessageSquare,
  Users,
  Link2,
  Settings,
  Sun,
  Moon,
  Globe,
  Check,
} from "lucide-react";
import { useI18n, SUPPORTED_LOCALE_CODES, type UiLocalePreference } from "@/lib/i18n";
import type { NavTab } from "@/state/store";

export interface OrcaAppRailProps {
  activeNav: NavTab;
  onSelectNav: (nav: NavTab) => void;
  pendingCount: number;
  connected: boolean;
  rttMs: number | null;
  hasUpdate: boolean;
  theme: "light" | "dark" | "auto";
  resolvedDark: boolean;
  onToggleTheme: () => void;
}

export function OrcaAppRail({
  activeNav,
  onSelectNav,
  pendingCount,
  connected,
  rttMs,
  hasUpdate,
  resolvedDark,
  onToggleTheme,
}: OrcaAppRailProps) {
  const { copy, preference, setPreference } = useI18n();
  const [langOpen, setLangOpen] = useState(false);

  const items: Array<{ id: NavTab; label: string; icon: React.ReactNode; badge?: number; dot?: "ok" | "warn" | "update" }> = [
    {
      id: "messages",
      label: copy.workbench.rooms.tabMessages,
      icon: <MessageSquare className="size-[15px]" strokeWidth={1.75} />,
      badge: pendingCount > 0 ? pendingCount : undefined,
    },
    {
      id: "contacts",
      label: copy.workbench.rooms.tabContacts,
      icon: <Users className="size-[15px]" strokeWidth={1.75} />,
    },
    {
      id: "connect",
      label: copy.desktop.nav.connectRail,
      icon: <Link2 className="size-[15px]" strokeWidth={1.75} />,
      dot: connected ? "ok" : "warn",
    },
    {
      id: "settings",
      label: copy.desktop.nav.settingsRail,
      icon: <Settings className="size-[15px]" strokeWidth={1.75} />,
      dot: hasUpdate ? "update" : undefined,
    },
  ];

  const langOptions: Array<{ code: UiLocalePreference; label: string }> = [
    { code: "auto", label: copy.lang.auto },
    ...SUPPORTED_LOCALE_CODES.map((code) => ({
      code: code as UiLocalePreference,
      label: (copy.lang as unknown as Record<string, string>)[code] || code,
    })),
  ];

  return (
    <nav
      aria-label={copy.desktop.nav.ariaLabel}
      className="relative flex h-full w-10 shrink-0 flex-col items-center justify-between bg-(--worktree-sidebar) py-2 select-none"
    >
      <div className="flex flex-col items-center gap-1.5">
        <div
          className="mb-1 flex size-7 items-center justify-center rounded-md bg-(--worktree-sidebar-foreground)/10 text-[11px] font-bold tracking-tight text-(--worktree-sidebar-foreground)"
          title={copy.brand.name}
        >
          LM
        </div>
        {items.map((item) => {
          const active = activeNav === item.id;
          return (
            <button
              key={item.id}
              type="button"
              data-testid={`nav-rail-${item.id}`}
              onClick={() => onSelectNav(item.id)}
              title={item.label}
              aria-label={item.label}
              aria-current={active ? "page" : undefined}
              className={`relative flex size-7 items-center justify-center rounded-md transition-colors ${
                active
                  ? "bg-(--worktree-sidebar-foreground)/12 text-(--worktree-sidebar-foreground)"
                  : "text-(--worktree-sidebar-foreground)/62 hover:bg-(--worktree-sidebar-accent) hover:text-(--worktree-sidebar-foreground)"
              }`}
            >
              {item.icon}
              {item.badge ? (
                <span className="tabular-nums absolute -right-1 -top-1 flex min-w-[14px] h-[14px] items-center justify-center rounded-full bg-[#ea580c] px-1 text-[9.5px] font-semibold leading-none text-white">
                  {item.badge > 99 ? "99+" : item.badge}
                </span>
              ) : null}
              {item.dot === "ok" ? (
                <span className="absolute bottom-0.5 right-0.5 size-1.5 rounded-full bg-status-success" />
              ) : null}
              {item.dot === "warn" ? (
                <span className="absolute bottom-0.5 right-0.5 size-1.5 rounded-full bg-status-warning" />
              ) : null}
              {item.dot === "update" ? (
                <span className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-destructive" />
              ) : null}
            </button>
          );
        })}
      </div>

      <div className="relative flex flex-col items-center gap-1.5">
        <span
          className={`size-2 rounded-full ${connected ? "bg-status-success" : "bg-status-warning"}`}
          title={
            connected
              ? rttMs !== null
                ? `${copy.connection.connected} · ${rttMs} ms`
                : copy.connection.connected
              : copy.connection.connecting
          }
        />
        <button
          type="button"
          onClick={() => setLangOpen((v) => !v)}
          title={copy.lang.label}
          aria-label={copy.lang.label}
          className="flex size-7 items-center justify-center rounded-md text-(--worktree-sidebar-foreground)/65 transition-colors hover:bg-(--worktree-sidebar-accent) hover:text-(--worktree-sidebar-foreground)"
        >
          <Globe className="size-[14px]" strokeWidth={1.75} />
        </button>
        <button
          type="button"
          onClick={onToggleTheme}
          title={copy.theme.switchTip}
          aria-label={copy.theme.label}
          className="flex size-7 items-center justify-center rounded-md text-(--worktree-sidebar-foreground)/65 transition-colors hover:bg-(--worktree-sidebar-accent) hover:text-(--worktree-sidebar-foreground)"
        >
          {resolvedDark ? (
            <Sun className="size-[14px]" strokeWidth={1.75} />
          ) : (
            <Moon className="size-[14px]" strokeWidth={1.75} />
          )}
        </button>

        {langOpen ? (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setLangOpen(false)} />
            <div className="orca-popover-animate absolute bottom-0 left-11 z-50 w-40 rounded-lg border border-(--floating-border-default) bg-popover p-1 text-popover-foreground orca-floating">
              {langOptions.map((opt) => (
                <button
                  key={opt.code}
                  type="button"
                  onClick={() => {
                    setPreference(opt.code);
                    setLangOpen(false);
                  }}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-accent"
                >
                  <span className="truncate">{opt.label}</span>
                  {preference === opt.code ? <Check className="size-3.5 text-foreground" /> : null}
                </button>
              ))}
            </div>
          </>
        ) : null}
      </div>
    </nav>
  );
}
