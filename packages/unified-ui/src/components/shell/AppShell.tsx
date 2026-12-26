/*
 * Adapted from stablyai/orca (src/renderer/src/app-shell/AppWorkspaceShell.tsx).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useEffect, useRef, useState } from "react";
import { KeyRound, Link2, Loader2, QrCode } from "lucide-react";
import type { SessionSummary } from "@localmcp/client-core";
import { useI18n } from "@/lib/i18n";
import {
  hasOpenBackOverlay,
  popTopBackOverlay,
  runNativeBackPriorityStack,
} from "@/lib/mobile-shell";
import { formatCleanDeviceName } from "@/lib/assets-bridge";
import { useApp } from "@/state/store";
import { OrcaAppRail } from "./OrcaAppRail";
import { MobileBottomTabs } from "./MobileBottomTabs";
import { OrcaSidebar } from "@/components/sidebar/OrcaSidebar";
import { OrcaTabStrip } from "@/components/chat/OrcaTabStrip";
import { ChatStage } from "@/components/chat/ChatStage";
import { OrcaComposer } from "@/components/composer/OrcaComposer";
import { EnvSecretModal } from "@/components/composer/EnvSecretModal";
import { WorkbenchPane } from "@/components/workbench/WorkbenchPane";
import { ContactsView } from "@/components/views/ContactsView";
import { ConnectDevicesView } from "@/components/views/ConnectDevicesView";
import { SettingsView } from "@/components/views/SettingsView";
import {
  CmdKSearchModal,
  NewSessionModal,
  RenameSessionModal,
  ShareSessionModal,
} from "@/components/modals/CoreModals";

export function AppShell() {
  const { copy } = useI18n();
  const app = useApp();

  const [sidebarWidth, setSidebarWidth] = useState(284);
  const [workbenchWidth, setWorkbenchWidth] = useState(460);
  const [searchOpen, setSearchOpen] = useState(false);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [newSessionCwd, setNewSessionCwd] = useState<string | undefined>(undefined);
  const [renameTarget, setRenameTarget] = useState<SessionSummary | null>(null);
  const [shareTarget, setShareTarget] = useState<SessionSummary | null>(null);
  const [authKeyInput, setAuthKeyInput] = useState("");
  const [authSubmitting, setAuthSubmitting] = useState(false);

  const sidebarDragRef = useRef<{ startX: number; startW: number } | null>(null);
  const wbDragRef = useRef<{ startX: number; startW: number } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    window.__lmcpHandleNativeBack = () => {
      if (app.authRequired) return false;
      return runNativeBackPriorityStack(
        {
          hasOpenOverlay: hasOpenBackOverlay(),
          activeNav: app.activeNav,
          settingsSubpageOpen: app.settingsSubpageOpen,
          isMobile: app.viewport.isMobile,
          workbenchOpen: app.workbenchOpen,
          mobileChatOpen: app.mobileChatOpen && Boolean(app.activeSessionId),
        },
        {
          closeTopOverlay: () => {
            popTopBackOverlay();
          },
          closeSettingsSubpage: () => app.setSettingsSubpageOpen(false),
          closeWorkbench: () => app.setWorkbenchOpen(false),
          closeMobileChat: () => app.setMobileChatOpen(false),
          goMessagesTab: () => app.setActiveNav("messages"),
        }
      );
    };
    return () => {
      delete window.__lmcpHandleNativeBack;
    };
  }, [
    app.activeNav,
    app.activeSessionId,
    app.authRequired,
    app.mobileChatOpen,
    app.setActiveNav,
    app.setMobileChatOpen,
    app.setSettingsSubpageOpen,
    app.setWorkbenchOpen,
    app.settingsSubpageOpen,
    app.viewport.isMobile,
    app.workbenchOpen,
  ]);

  if (app.authRequired) {
    const otherPairedDevices = app.isAndroidShell
      ? app.pairedMobileDevices.filter((d) => d.deviceId !== app.activeMobileDevice?.deviceId)
      : [];
    return (
      <div className="flex h-full w-full items-center justify-center bg-(--shell-frame) p-4">
        <div className="w-full max-w-sm space-y-4 rounded-xl border border-border bg-card p-6 shadow-lg">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!authKeyInput.trim()) return;
              setAuthSubmitting(true);
              void app.loginWithKey(authKeyInput.trim()).finally(() => setAuthSubmitting(false));
            }}
            className="space-y-3.5"
          >
            <div className="flex items-center gap-2 text-[15px] font-semibold text-foreground">
              <KeyRound className="size-4" />
              <span>{copy.auth.title}</span>
            </div>
            {app.isAndroidShell && app.activeMobileDevice ? (
              <div className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-[12px]">
                <div className="truncate font-medium text-foreground">
                  {formatCleanDeviceName(app.activeMobileDevice.alias || app.activeMobileDevice.deviceId)}
                </div>
                <div className="truncate font-mono text-[11px] text-muted-foreground">
                  {app.api.getOrigin()}
                </div>
              </div>
            ) : null}
            <input
              type="password"
              value={authKeyInput}
              onChange={(e) => setAuthKeyInput(e.target.value)}
              placeholder={copy.auth.placeholder}
              className="h-9 w-full rounded-lg border border-input bg-background px-3 text-[13.5px] outline-none focus:border-ring"
            />
            <button
              type="submit"
              disabled={authSubmitting}
              className="inline-flex h-9 w-full items-center justify-center gap-2 rounded-lg bg-primary text-[13px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {authSubmitting ? <Loader2 className="size-4 animate-spin" /> : null}
              <span>{authSubmitting ? copy.auth.submitting : copy.auth.submit}</span>
            </button>
          </form>

          {app.isAndroidShell ? (
            <div className="space-y-2.5 border-t border-border pt-3.5">
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => app.triggerNativeQrScan()}
                  className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-border px-2.5 text-[12.5px] font-medium text-foreground hover:bg-accent"
                >
                  <QrCode className="size-3.5" />
                  <span className="truncate">{copy.workbench.rooms.connectScanBtn}</span>
                </button>
                <button
                  type="button"
                  onClick={() => app.openNativePairing("auth_expired")}
                  className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-border px-2.5 text-[12.5px] font-medium text-foreground hover:bg-accent"
                >
                  <Link2 className="size-3.5" />
                  <span className="truncate">{copy.workbench.rooms.connectAddComputerBtn}</span>
                </button>
              </div>
              {otherPairedDevices.length > 0 ? (
                <div className="space-y-1.5 pt-1">
                  {otherPairedDevices.slice(0, 4).map((dev) => (
                    <button
                      key={dev.deviceId}
                      type="button"
                      onClick={() => void app.switchMobileDevice(dev.deviceId)}
                      className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2 text-left text-[12.5px] hover:bg-accent"
                    >
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                        {formatCleanDeviceName(dev.alias || dev.deviceId)}
                      </span>
                      <span className="shrink-0 text-[11.5px] text-callout-note">
                        {copy.workbench.rooms.connectSwitchBtn}
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  const pendingCount = app.pendingQuestions.length;
  const updateStatusObj = (app.bootstrap as Record<string, unknown> | null)?.updateStatus as
    | { updateInfo?: { latestVersion?: string } }
    | undefined;
  const hasUpdate = Boolean(
    updateStatusObj?.updateInfo?.latestVersion || app.bootstrap?.updateAvailable?.version
  );
  const openNewSession = (cwd?: string) => {
    setNewSessionCwd(cwd);
    setNewSessionOpen(true);
  };

  const activeSessionSummary =
    app.sessions.find((s) => (s.compositeId || s.id) === app.activeSessionId) ||
    app.activeSessionDetail ||
    null;

  // Mobile (< 768px): Single-handed extension using identical Orca tokens
  if (app.viewport.isMobile) {
    const insideMobileChat = app.activeNav === "messages" && app.mobileChatOpen && Boolean(app.activeSessionId);
    return (
      <div className="flex h-full w-full flex-col overflow-hidden bg-(--shell-frame)">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {app.activeNav === "messages" ? (
            insideMobileChat ? (
              <>
                <OrcaTabStrip
                  isMobile
                  onBackMobile={() => app.setMobileChatOpen(false)}
                  onOpenNewInProject={() => openNewSession(app.activeSessionDetail?.cwd)}
                  onOpenShare={() => activeSessionSummary && setShareTarget(activeSessionSummary)}
                  onOpenRename={() => activeSessionSummary && setRenameTarget(activeSessionSummary)}
                  onOpenBotProfile={() => app.setActiveNav("contacts")}
                />
                <ChatStage onOpenNewSession={() => openNewSession()} />
                <OrcaComposer />
                <WorkbenchPane isMobile />
              </>
            ) : (
              <OrcaSidebar
                isMobile
                onOpenNewSession={openNewSession}
                onOpenSearch={() => setSearchOpen(true)}
                onOpenBotProfile={() => app.setActiveNav("contacts")}
                onOpenShareSession={(s) => setShareTarget(s)}
                onOpenRenameSession={(s) => setRenameTarget(s)}
              />
            )
          ) : app.activeNav === "contacts" ? (
            <ContactsView />
          ) : app.activeNav === "connect" ? (
            <ConnectDevicesView />
          ) : (
            <SettingsView />
          )}
        </div>

        {!insideMobileChat ? (
          <MobileBottomTabs
            activeNav={app.activeNav}
            onSelectNav={(nav) => {
              app.setActiveNav(nav);
              if (nav !== "messages") app.setMobileChatOpen(false);
            }}
            pendingCount={pendingCount}
            connected={app.connected}
            hasUpdate={hasUpdate}
          />
        ) : null}

        <CmdKSearchModal open={searchOpen} onClose={() => setSearchOpen(false)} />
        <NewSessionModal open={newSessionOpen} initialCwd={newSessionCwd} onClose={() => setNewSessionOpen(false)} />
        <RenameSessionModal session={renameTarget} onClose={() => setRenameTarget(null)} />
        <ShareSessionModal session={shareTarget} onClose={() => setShareTarget(null)} />
        <EnvSecretModal />
        <ToastStack />
      </div>
    );
  }

  // Desktop & Tablet (>= 768px): 1:1 Orca Shell Frame + Docked Rail + Floating Workspace Card
  return (
    <div className="app-shell-frame">
      <OrcaAppRail
        activeNav={app.activeNav}
        onSelectNav={app.setActiveNav}
        pendingCount={pendingCount}
        connected={app.connected}
        rttMs={app.rttMs}
        hasUpdate={hasUpdate}
        theme={app.theme}
        resolvedDark={app.resolvedDark}
        onToggleTheme={app.toggleTheme}
      />

      {app.activeNav === "messages" ? (
        <>
          <OrcaSidebar
            width={sidebarWidth}
            isMobile={false}
            onOpenNewSession={openNewSession}
            onOpenSearch={() => setSearchOpen(true)}
            onOpenBotProfile={() => app.setActiveNav("contacts")}
            onOpenShareSession={(s) => setShareTarget(s)}
            onOpenRenameSession={(s) => setRenameTarget(s)}
          />
          <div
            className="orca-resize-handle"
            onPointerDown={(e) => {
              sidebarDragRef.current = { startX: e.clientX, startW: sidebarWidth };
              (e.currentTarget as HTMLElement).setAttribute("data-dragging", "true");
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              if (!sidebarDragRef.current) return;
              const next = Math.max(220, Math.min(420, sidebarDragRef.current.startW + (e.clientX - sidebarDragRef.current.startX)));
              setSidebarWidth(next);
            }}
            onPointerUp={(e) => {
              sidebarDragRef.current = null;
              (e.currentTarget as HTMLElement).removeAttribute("data-dragging");
            }}
            onPointerCancel={(e) => {
              sidebarDragRef.current = null;
              (e.currentTarget as HTMLElement).removeAttribute("data-dragging");
            }}
          />
          <main className="orca-shell-card" data-workspace-shell-content="true">
            {!app.workbenchMaximized ? (
              <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                <OrcaTabStrip
                  isMobile={false}
                  onBackMobile={() => {}}
                  onOpenNewInProject={() => openNewSession(app.activeSessionDetail?.cwd)}
                  onOpenShare={() => activeSessionSummary && setShareTarget(activeSessionSummary)}
                  onOpenRename={() => activeSessionSummary && setRenameTarget(activeSessionSummary)}
                  onOpenBotProfile={() => app.setActiveNav("contacts")}
                />
                <ChatStage onOpenNewSession={() => openNewSession()} />
                <OrcaComposer />
              </div>
            ) : null}

            {app.workbenchOpen && !app.workbenchMaximized ? (
              <div
                className="orca-resize-handle !w-[4px] !flex-[0_0_4px]"
                onPointerDown={(e) => {
                  wbDragRef.current = { startX: e.clientX, startW: workbenchWidth };
                  (e.currentTarget as HTMLElement).setAttribute("data-dragging", "true");
                  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  if (!wbDragRef.current) return;
                  const next = Math.max(320, Math.min(780, wbDragRef.current.startW - (e.clientX - wbDragRef.current.startX)));
                  setWorkbenchWidth(next);
                }}
                onPointerUp={(e) => {
                  wbDragRef.current = null;
                  (e.currentTarget as HTMLElement).removeAttribute("data-dragging");
                }}
                onPointerCancel={(e) => {
                  wbDragRef.current = null;
                  (e.currentTarget as HTMLElement).removeAttribute("data-dragging");
                }}
              />
            ) : null}
            <WorkbenchPane width={workbenchWidth} isMobile={false} />
          </main>
        </>
      ) : app.activeNav === "settings" ? (
        <main className="flex min-w-0 flex-1 overflow-hidden">
          <SettingsView />
        </main>
      ) : (
        <main className="orca-shell-card" data-workspace-shell-content="true">
          {app.activeNav === "contacts" ? <ContactsView /> : <ConnectDevicesView />}
        </main>
      )}

      <CmdKSearchModal open={searchOpen} onClose={() => setSearchOpen(false)} />
      <NewSessionModal open={newSessionOpen} initialCwd={newSessionCwd} onClose={() => setNewSessionOpen(false)} />
      <RenameSessionModal session={renameTarget} onClose={() => setRenameTarget(null)} />
      <ShareSessionModal session={shareTarget} onClose={() => setShareTarget(null)} />
      <EnvSecretModal />
      <ToastStack />
    </div>
  );
}

function ToastStack() {
  const app = useApp();
  if (app.toasts.length === 0) return null;
  return (
    <div className="pointer-events-none fixed bottom-5 right-5 z-[60] flex flex-col gap-2">
      {app.toasts.map((toast) => (
        <div
          key={toast.id}
          className={`orca-popover-animate rounded-lg border px-3 py-2 text-[12.5px] font-medium shadow-lg ${
            toast.tone === "error"
              ? "border-destructive/40 bg-card text-destructive"
              : toast.tone === "success"
                ? "border-status-success-border bg-card text-status-success"
                : toast.tone === "warn"
                  ? "border-status-warning-border bg-card text-status-warning-text"
                  : "border-border bg-card text-foreground"
          }`}
        >
          {toast.text}
        </div>
      ))}
    </div>
  );
}
