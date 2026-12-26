/*
 * Adapted from stablyai/orca (src/renderer/src/components/settings/Settings.tsx).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useEffect, useState } from "react";
import {
  ArrowLeft,
  ChevronRight,
  Download,
  FolderLock,
  Info,
  Link2,
  Palette,
  RefreshCw,
  Shield,
  Sliders,
  Smartphone,
} from "lucide-react";
import { SUPPORTED_LOCALE_CODES, useI18n, type UiLocalePreference } from "@/lib/i18n";
import {
  checkNativeAppUpdate,
  getNativeAppVersion,
  getNativeUpdateState,
  startNativeAppUpdate,
  writeClipboardSafe,
  type NativeUpdateState,
} from "@/lib/mobile-shell";
import { useApp, type ThemePref } from "@/state/store";

type SettingsSection = "general" | "collab" | "perms" | "devices" | "shares" | "about";

export function SettingsView() {
  const { copy, preference, setPreference, fmt } = useI18n();
  const app = useApp();
  const [section, setSection] = useState<SettingsSection>("general");
  const mobilePushed = app.settingsSubpageOpen;
  const setMobilePushed = app.setSettingsSubpageOpen;

  const [nativeVersion] = useState<string>(() => (app.isAndroidShell ? getNativeAppVersion() : ""));
  const [nativeUpdate, setNativeUpdate] = useState<NativeUpdateState | null>(() =>
    app.isAndroidShell ? getNativeUpdateState() : null
  );

  useEffect(() => {
    if (!app.isAndroidShell) return;
    setNativeUpdate(getNativeUpdateState());
    const onStateEvent = (ev: Event) => {
      const raw = (ev as CustomEvent<string>).detail;
      if (typeof raw === "string" && raw.trim()) {
        try {
          const next = JSON.parse(raw) as NativeUpdateState;
          setNativeUpdate(next);
          if (next.manual && next.status === "up_to_date") {
            app.pushToast(copy.desktop.about.upToDateToast, "success");
          } else if (next.manual && next.status === "available" && next.latestVersionName) {
            app.pushToast(
              fmt(copy.desktop.about.foundUpdateToast, { ver: next.latestVersionName }),
              "info"
            );
          }
          return;
        } catch {}
      }
      setNativeUpdate(getNativeUpdateState());
    };
    window.addEventListener("localmcp:app-update-state", onStateEvent);
    return () => {
      window.removeEventListener("localmcp:app-update-state", onStateEvent);
    };
  }, [app.isAndroidShell, app.pushToast, copy.desktop.about.foundUpdateToast, copy.desktop.about.upToDateToast, fmt]);

  const items: Array<{ id: SettingsSection; label: string; icon: React.ReactNode }> = [
    { id: "general", label: copy.desktop.nav.settings, icon: <Palette className="size-4" /> },
    { id: "collab", label: copy.desktop.nav.policyNav, icon: <Sliders className="size-4" /> },
    { id: "perms", label: copy.desktop.nav.perms, icon: <Shield className="size-4" /> },
    { id: "devices", label: copy.workbench.rooms.connectDevicesTag, icon: <Link2 className="size-4" /> },
    { id: "shares", label: copy.desktop.settings.publicShareLabel, icon: <FolderLock className="size-4" /> },
    { id: "about", label: copy.desktop.nav.about, icon: <Info className="size-4" /> },
  ];

  const langOptions: Array<{ code: UiLocalePreference; label: string }> = [
    { code: "auto", label: copy.lang.auto },
    ...SUPPORTED_LOCALE_CODES.map((code) => ({
      code: code as UiLocalePreference,
      label: (copy.lang as unknown as Record<string, string>)[code] || code,
    })),
  ];

  const renderDetail = () => (
    <div className="mx-auto w-full max-w-[784px] space-y-4">
      {section === "general" ? (
        <section className="settings-card-surface divide-y divide-border overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
            <span className="text-[13.5px] font-medium text-foreground">
              {copy.desktop.settings.appearanceLabel}
            </span>
            <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-0.5 text-[12px]">
              {(
                [
                  ["light", copy.theme.light],
                  ["dark", copy.theme.dark],
                  ["auto", copy.theme.auto],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => app.setTheme(mode as ThemePref)}
                  className={`rounded-md px-3 py-1 font-medium transition-colors ${
                    app.theme === mode
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
            <span className="text-[13.5px] font-medium text-foreground">
              {copy.desktop.settings.languageLabel}
            </span>
            <select
              value={preference}
              onChange={(e) => {
                const next = e.target.value as UiLocalePreference;
                setPreference(next);
              }}
              className="h-8 rounded-md border border-input bg-background px-2.5 text-[12.5px] text-foreground outline-none focus:border-ring"
            >
              {langOptions.map((opt) => (
                <option key={opt.code} value={opt.code}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-3 px-4 py-3.5">
            <span className="text-[13.5px] font-medium text-foreground">
              {copy.workbench.rttTitle}
            </span>
            <div className="flex items-center gap-2">
              <span className="tabular-nums font-mono text-[12.5px] text-muted-foreground">
                {app.rttMs !== null ? `${app.rttMs} ms` : "-"}
              </span>
              <button
                type="button"
                onClick={() => void app.testRtt()}
                className="h-7 rounded-md border border-border px-2.5 text-[12px] hover:bg-accent"
              >
                {copy.workbench.rttTestBtn}
              </button>
            </div>
          </div>
        </section>
      ) : null}

      {section === "collab" ? (
        <section className="settings-card-surface divide-y divide-border overflow-hidden">
          <div className="flex items-center justify-between gap-3 px-4 py-3.5">
            <span className="text-[13.5px] font-medium text-foreground">
              {copy.permsModal.runningSendLabel}
            </span>
            <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-0.5 text-[12px]">
              {(
                [
                  ["steer", copy.permsModal.runningSendSteer],
                  ["queue", copy.permsModal.runningSendQueue],
                ] as const
              ).map(([mode, label]) => {
                const current = app.bootstrap?.runningSendMode === "queue" ? "queue" : "steer";
                return (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => {
                      void app.api
                        .requestJson("/api/ui/preferences", {
                          method: "POST",
                          body: JSON.stringify({ runningSendMode: mode }),
                        })
                        .then((r) => {
                          if (r.ok) void app.refreshBootstrap();
                        });
                    }}
                    className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                      current === mode
                        ? "bg-background text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex items-center justify-between gap-3 px-4 py-3.5">
            <span className="text-[13.5px] font-medium text-foreground">
              {copy.permsModal.idleStopLabel}
            </span>
            <span className="tabular-nums text-[12.5px] text-muted-foreground">
              {app.bootstrap?.agentIdleStopMinutes
                ? `${app.bootstrap.agentIdleStopMinutes}m`
                : app.bootstrap?.idleStopMinutes
                  ? `${app.bootstrap.idleStopMinutes}m`
                  : copy.permsModal.idleStopOff}
            </span>
          </div>
        </section>
      ) : null}

      {section === "perms" ? (
        <section className="settings-card-surface divide-y divide-border overflow-hidden">
          {(
            [
              ["writes", copy.permsModal.writes],
              ["shell", copy.permsModal.shell],
              ["screenshot", copy.permsModal.screenshot],
              ["open", copy.permsModal.open],
              ["gui", copy.permsModal.gui],
              ["agents", copy.permsModal.agents],
            ] as const
          ).map(([key, label]) => {
            const on = Boolean(app.capabilities[key]);
            return (
              <div key={key} className="flex items-center justify-between px-4 py-3">
                <span className="text-[13.5px] font-medium text-foreground">{label}</span>
                <span
                  className={`rounded-md px-2 py-0.5 text-[11.5px] font-medium ${
                    on
                      ? "bg-status-success-background text-status-success"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  {on ? copy.permsModal.enabled : copy.permsModal.disabled}
                </span>
              </div>
            );
          })}
          {(app.bootstrap?.allowedRoots || []).length > 0 ? (
            <div className="space-y-1.5 px-4 py-3">
              <div className="text-[12px] font-medium text-muted-foreground">
                {copy.desktop.nav.dirs}
              </div>
              {(app.bootstrap?.allowedRoots || []).map((root) => (
                <div key={root} className="truncate rounded bg-muted px-2.5 py-1.5 font-mono text-[12px]">
                  {root}
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {section === "devices" ? (
        <section className="settings-card-surface divide-y divide-border overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3.5">
            <span className="text-[13.5px] font-medium text-foreground">
              {copy.workbench.rooms.connectDevicesTag}
            </span>
            <span className="tabular-nums text-[12.5px] text-muted-foreground">
              {app.devices.length}
            </span>
          </div>
          <div className="px-4 py-3 text-[12.5px] text-muted-foreground">
            {copy.workbench.peers.pairedDevicesSettingsRow}
          </div>
        </section>
      ) : null}

      {section === "shares" ? (
        <section className="settings-card-surface divide-y divide-border overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3.5">
            <span className="text-[13.5px] font-medium text-foreground">
              {copy.desktop.settings.publicShareLabel}
            </span>
            <span
              className={`rounded-md px-2 py-0.5 text-[11.5px] font-medium ${
                app.capabilities.publicShare
                  ? "bg-status-success-background text-status-success"
                  : "bg-muted text-muted-foreground"
              }`}
            >
              {app.capabilities.publicShare ? copy.permsModal.enabled : copy.permsModal.disabled}
            </span>
          </div>
        </section>
      ) : null}

      {section === "about" ? (
        <section className="settings-card-surface divide-y divide-border overflow-hidden">
          {app.isAndroidShell ? (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="flex items-center gap-2">
                <Smartphone className="size-4 text-muted-foreground" />
                <span className="text-[13.5px] font-medium text-foreground">
                  {copy.brand.name} Android
                </span>
                {nativeVersion ? (
                  <span
                    data-testid="android-native-version"
                    className="tabular-nums rounded bg-muted px-2 py-0.5 font-mono text-[12px] text-foreground"
                  >
                    v{nativeVersion}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {nativeUpdate?.status === "available" ||
                nativeUpdate?.status === "permission_required" ? (
                  <button
                    type="button"
                    data-testid="android-start-update-btn"
                    onClick={() => startNativeAppUpdate()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-[12px] font-medium text-primary-foreground hover:opacity-90"
                  >
                    <Download className="size-3.5" />
                    <span>
                      {copy.desktop.about.updateNowBtn}
                      {nativeUpdate.latestVersionName ? ` (v${nativeUpdate.latestVersionName})` : ""}
                    </span>
                  </button>
                ) : null}
                <button
                  type="button"
                  data-testid="android-check-update-btn"
                  disabled={
                    nativeUpdate?.status === "checking" ||
                    nativeUpdate?.status === "downloading" ||
                    nativeUpdate?.status === "verifying"
                  }
                  onClick={() => checkNativeAppUpdate(true)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-[12px] hover:bg-accent disabled:opacity-60"
                >
                  <RefreshCw
                    className={`size-3.5 ${
                      nativeUpdate?.status === "checking" ||
                      nativeUpdate?.status === "downloading" ||
                      nativeUpdate?.status === "verifying"
                        ? "animate-spin"
                        : ""
                    }`}
                  />
                  <span>
                    {nativeUpdate?.status === "checking"
                      ? copy.desktop.about.checkingBtn
                      : nativeUpdate?.status === "downloading"
                        ? `${copy.desktop.about.downloadingPrefix}${nativeUpdate.progress ?? 0}%`
                        : copy.desktop.about.checkBtn}
                  </span>
                </button>
              </div>
            </div>
          ) : null}
          <div className="flex items-center justify-between px-4 py-3.5">
            <span className="text-[13.5px] font-medium text-foreground">{copy.brand.name}</span>
            <span className="tabular-nums font-mono text-[12.5px] text-muted-foreground">
              v{String(app.bootstrap?.version || nativeVersion || "0.3.0")}
            </span>
          </div>
          <div className="flex items-center justify-between px-4 py-3.5">
            <span className="text-[13px] text-muted-foreground">
              {copy.desktop.about.tagline}
            </span>
            <button
              type="button"
              onClick={() =>
                void app.api
                  .requestJson("/api/ui/diagnostics")
                  .then((r) => {
                    if (r.ok && r.data) {
                      void writeClipboardSafe(JSON.stringify(r.data, null, 2));
                      app.pushToast(copy.desktop.about.copiedDiagnosticsToast, "success");
                    }
                  })
              }
              className="h-7 shrink-0 rounded-md border border-border px-2.5 text-[12px] hover:bg-accent"
            >
              {copy.desktop.about.copyDiagnosticsBtn}
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );

  if (app.viewport.isMobile) {
    if (mobilePushed) {
      const current = items.find((i) => i.id === section);
      return (
        <div className="flex min-h-0 flex-1 flex-col bg-(--shell-frame)">
          <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-background px-2">
            <button
              type="button"
              onClick={() => setMobilePushed(false)}
              aria-label={copy.nav.backToList}
              className="orca-touch-target inline-flex items-center justify-center rounded-md hover:bg-accent"
            >
              <ArrowLeft className="size-5" />
            </button>
            <h1 className="truncate text-[15px] font-semibold text-foreground">{current?.label}</h1>
          </header>
          <div className="orca-scrollbar min-h-0 flex-1 overflow-y-auto p-3">{renderDetail()}</div>
        </div>
      );
    }

    return (
      <div className="flex min-h-0 flex-1 flex-col bg-(--shell-frame)">
        <header className="flex h-12 shrink-0 items-center border-b border-border bg-background px-4">
          <h1 className="text-[16px] font-semibold text-foreground">{copy.desktop.nav.settingsRail}</h1>
        </header>
        <div className="orca-scrollbar min-h-0 flex-1 overflow-y-auto p-3">
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-background">
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setSection(item.id);
                  setMobilePushed(true);
                }}
                className="flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left text-[14px] font-medium text-foreground hover:bg-accent/60"
              >
                <span className="text-muted-foreground">{item.icon}</span>
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                <ChevronRight className="size-4 text-muted-foreground/60" />
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="settings-view-shell">
      <nav className="w-[220px] shrink-0 space-y-0.5 bg-(--shell-frame) p-3">
        <div className="mb-2 px-2.5 text-[15px] font-semibold text-(--worktree-sidebar-foreground)">
          {copy.desktop.settings.heading}
        </div>
        {items.map((item) => {
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-[13px] transition-colors ${
                active
                  ? "bg-(--worktree-sidebar-foreground)/11 font-medium text-(--worktree-sidebar-foreground)"
                  : "text-(--worktree-sidebar-foreground)/72 hover:bg-(--worktree-sidebar-accent)"
              }`}
            >
              {item.icon}
              <span className="truncate">{item.label}</span>
            </button>
          );
        })}
      </nav>
      <div className="orca-scrollbar min-h-0 flex-1 overflow-y-auto p-6">{renderDetail()}</div>
    </div>
  );
}
