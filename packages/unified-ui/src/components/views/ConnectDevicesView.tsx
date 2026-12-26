import React, { useEffect, useMemo, useState } from "react";
import { Check, ChevronRight, Copy, Plus, QrCode, RefreshCw, Smartphone, Trash2, Wifi } from "lucide-react";
import type { DeviceRecord } from "@localmcp/client-core";
import { useI18n } from "@/lib/i18n";
import {
  getStandaloneNodeStatus,
  writeClipboardSafe,
  type StandaloneNodeStatus,
} from "@/lib/mobile-shell";
import { useApp } from "@/state/store";
import {
  DeviceOsIcon,
  QrCodeSvg,
  formatCleanDeviceName,
  groupDevicesByOs,
} from "@/lib/assets-bridge";
import { AdaptiveOverlay } from "@/components/shell/AdaptiveOverlay";

export function ConnectDevicesView() {
  const { copy } = useI18n();
  const app = useApp();
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [selectedDevice, setSelectedDevice] = useState<DeviceRecord | null>(null);
  const [probing, setProbing] = useState(false);
  const [endpointUrl, setEndpointUrl] = useState("");
  const [nodeStatus, setNodeStatus] = useState<StandaloneNodeStatus | null>(() =>
    app.isAndroidShell ? getStandaloneNodeStatus() : null
  );

  const loadEndpoints = async () => {
    const res = await app.api.requestJson<{
      endpoints?: {
        publicHttpUrl?: string;
        publicEndpoints?: Array<{ url?: string } | string>;
        lanAddresses?: string[];
      };
    }>("/api/ui/endpoints");
    if (res.ok && res.data?.endpoints) {
      const ep = res.data.endpoints;
      const firstPub = ep.publicEndpoints?.[0];
      const pubUrl =
        ep.publicHttpUrl ||
        (typeof firstPub === "string" ? firstPub : firstPub?.url || "");
      if (pubUrl) {
        setEndpointUrl(pubUrl.endsWith("/mcp") ? pubUrl : `${pubUrl.replace(/\/$/, "")}/mcp`);
      }
    }
  };

  useEffect(() => {
    void loadEndpoints();
    if (app.isAndroidShell) {
      setNodeStatus(getStandaloneNodeStatus());
    }
  }, [app.api, app.isAndroidShell]);

  const mcpEndpoint = String(
    endpointUrl ||
      app.bootstrap?.publicMcpUrl ||
      app.bootstrap?.lanUrl ||
      app.bootstrap?.localUrl ||
      `${app.api.getOrigin()}/mcp`
  );

  const grouped = useMemo(() => groupDevicesByOs(app.devices), [app.devices]);

  const handleCopyUrl = async () => {
    if (await writeClipboardSafe(mcpEndpoint)) {
      setCopiedUrl(true);
      app.pushToast(copy.remoteModal.copiedLink, "success");
      setTimeout(() => setCopiedUrl(false), 1600);
    }
  };

  const handleProbe = async () => {
    setProbing(true);
    try {
      await app.testRtt();
      await app.refreshPeers();
      await loadEndpoints();
      if (app.isAndroidShell) {
        setNodeStatus(getStandaloneNodeStatus());
      }
    } finally {
      setProbing(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <h1 className="text-[16px] font-semibold text-foreground">
            {copy.desktop.nav.connect}
          </h1>
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
              app.connected
                ? "bg-status-success-background text-status-success"
                : "bg-status-warning-background text-status-warning-text"
            }`}
          >
            <span className={`size-1.5 rounded-full ${app.connected ? "bg-status-success" : "bg-status-warning"}`} />
            {app.connected ? copy.desktop.peers.statusOnline : copy.connection.connecting}
          </span>
          {app.rttMs !== null ? (
            <span className="tabular-nums font-mono text-[11.5px] text-muted-foreground">
              {app.rttMs} ms
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => void handleProbe()}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[12px] hover:bg-accent"
        >
          <RefreshCw className={`size-3.5 ${probing ? "animate-spin" : ""}`} />
          <span>{copy.workbench.rttTestBtn}</span>
        </button>
      </header>

      <div className="orca-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-4xl space-y-5">
          {/* Android Shell Top Paired Computers & This Phone Card */}
          {app.isAndroidShell ? (
            <section
              data-testid="android-paired-devices-card"
              className="space-y-3 rounded-xl border border-border bg-card p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-foreground">
                  <span>{copy.workbench.peers.pairedDevicesSettingsRow}</span>
                  <span className="text-muted-foreground">·</span>
                  <span>{copy.workbench.rooms.connectNodeTag}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="android-scan-qr-btn"
                    onClick={() => app.triggerNativeQrScan()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-[12px] font-medium text-foreground hover:bg-accent"
                  >
                    <QrCode className="size-3.5" />
                    <span>{copy.workbench.rooms.connectScanBtn}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="android-open-connect-btn"
                    onClick={() => app.openNativePairing("manage_devices")}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-2.5 text-[12px] font-medium text-primary-foreground hover:opacity-90"
                  >
                    <Plus className="size-3.5" />
                    <span>{copy.workbench.rooms.connectAddComputerBtn}</span>
                  </button>
                </div>
              </div>

              {app.pairedMobileDevices.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border py-5 text-center text-[12.5px] text-muted-foreground">
                  {copy.workbench.peers.pairedEmpty}
                </div>
              ) : (
                <div className="space-y-2">
                  {app.pairedMobileDevices.map((dev) => {
                    const isCurrent = dev.deviceId === app.activeMobileDevice?.deviceId;
                    const displayOrigin = dev.lastWorkingOrigin || dev.origin;
                    return (
                      <div
                        key={dev.deviceId}
                        className={`flex items-center gap-3 rounded-lg border p-3 transition-colors ${
                          isCurrent ? "border-primary bg-primary/5" : "border-border bg-background/60"
                        }`}
                      >
                        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
                          <DeviceOsIcon device={dev} size={18} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[13.5px] font-medium text-foreground">
                              {formatCleanDeviceName(dev.alias || dev.deviceId)}
                            </span>
                            {isCurrent ? (
                              <span className="rounded bg-status-success-background px-1.5 py-px text-[10.5px] font-medium text-status-success">
                                {copy.workbench.rooms.connectActiveBadge}
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11.5px] text-muted-foreground">
                            {displayOrigin}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {!isCurrent ? (
                            <button
                              type="button"
                              onClick={() => void app.switchMobileDevice(dev.deviceId)}
                              className="inline-flex h-8 items-center rounded-md bg-primary px-3 text-[12px] font-medium text-primary-foreground hover:opacity-90"
                            >
                              {copy.workbench.rooms.connectSwitchBtn}
                            </button>
                          ) : null}
                          {app.pairedMobileDevices.length > 1 ? (
                            <button
                              type="button"
                              aria-label={copy.workbench.rooms.connectRemoveDeviceBtn}
                              onClick={() => void app.removePairedMobileDevice(dev.deviceId)}
                              className="inline-flex size-8 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ) : null}

          {/* Quick MCP Connect & QR Card */}
          <section className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4 sm:flex-row sm:items-center">
            <QrCodeSvg text={mcpEndpoint} size={136} className="shrink-0 self-center border border-border" />
            <div className="min-w-0 flex-1 space-y-2.5">
              <div className="text-[13px] font-semibold text-foreground">
                {copy.workbench.rooms.connectLinkTag}
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  value={mcpEndpoint}
                  className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-muted px-3 font-mono text-[12.5px] text-foreground"
                />
                <button
                  type="button"
                  onClick={() => void handleCopyUrl()}
                  className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-[12.5px] font-medium text-primary-foreground hover:opacity-90"
                >
                  {copiedUrl ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  <span>{copiedUrl ? copy.remoteModal.copiedLink : copy.remoteModal.copyLink}</span>
                </button>
              </div>
              <p className="text-[12px] text-muted-foreground">
                {app.bootstrap?.publicMcpUrl ? copy.remoteModal.hintTunnel : copy.remoteModal.hintLocal}
              </p>
            </div>
          </section>

          {/* OS-Grouped Own Devices */}
          <section className="space-y-3">
            <div className="text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
              {copy.workbench.rooms.connectDevicesTag}
            </div>
            {grouped.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border py-10 text-center text-[13px] text-muted-foreground">
                {copy.desktop.peers.emptyPeersHint}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {grouped.map((grp) => (
                  <div key={grp.kind} className="space-y-1.5 rounded-xl border border-border bg-card p-3">
                    <div className="flex items-center gap-1.5 px-1 text-[12px] font-medium text-muted-foreground">
                      <DeviceOsIcon osKey={grp.kind} size={14} />
                      <span>{grp.label}</span>
                      <span className="tabular-nums opacity-65">{grp.items.length}</span>
                    </div>
                    <div className="space-y-2">
                      {grp.items.map((rawDev: unknown) => {
                        const dev = rawDev as DeviceRecord;
                        const id = dev.deviceId || dev.id || "";
                        const active = app.targetDeviceId === id || (!app.targetDeviceId && dev.isSelf);
                        const online = Boolean(dev.isSelf || dev.online);
                        return (
                          <button
                            key={id}
                            type="button"
                            onClick={() => setSelectedDevice(dev)}
                            className={`flex w-full items-center gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-accent/60 ${
                              active ? "border-primary bg-primary/5" : "border-border bg-background/60"
                            }`}
                          >
                            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
                              <DeviceOsIcon device={dev} size={18} />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-[13.5px] font-medium text-foreground">
                                  {formatCleanDeviceName(dev.alias || dev.name || dev.hostname || id)}
                                </span>
                                {dev.isSelf ? (
                                  <span className="rounded bg-muted px-1.5 py-px text-[10px] text-muted-foreground">
                                    {copy.desktop.peers.thisDeviceTag}
                                  </span>
                                ) : null}
                              </div>
                              <div className="mt-0.5 flex items-center gap-2 text-[11.5px] text-muted-foreground">
                                <span
                                  className={`inline-flex items-center gap-1 ${
                                    online ? "text-status-success" : "text-muted-foreground"
                                  }`}
                                >
                                  <span className={`size-1.5 rounded-full ${online ? "bg-status-success" : "bg-muted-foreground/40"}`} />
                                  {online ? copy.desktop.peers.statusOnline : copy.desktop.peers.statusReconnecting}
                                </span>
                                {dev.origin ? <span className="truncate font-mono">{dev.origin}</span> : null}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Android Local Node Extension / Native Node Entry */}
          {app.isAndroidShell ? (
            <button
              type="button"
              data-testid="android-local-node-card"
              onClick={() => app.openNativePairing("local_node")}
              className="flex w-full items-center gap-3 rounded-xl border border-border bg-card p-4 text-left transition-colors hover:bg-accent/60"
            >
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
                <Smartphone className="size-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-[13.5px] font-medium text-foreground">
                    {copy.workbench.rooms.connectNodeAndroidTitle}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                      nodeStatus?.running
                        ? "bg-status-success-background text-status-success"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {nodeStatus?.running
                      ? copy.workbench.rooms.nodeStatusOn
                      : copy.workbench.rooms.connectCapReady}
                  </span>
                </div>
                <div className="mt-0.5 truncate text-[12px] text-muted-foreground">
                  {nodeStatus?.mcpUrl || nodeStatus?.lanUrl || copy.workbench.rooms.connectNodeTag}
                </div>
              </div>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground/60" />
            </button>
          ) : (
            <section className="flex items-center gap-3 rounded-xl border border-border bg-card p-4">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
                <Smartphone className="size-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-foreground">
                  {copy.workbench.rooms.connectNodeAndroidTitle}
                </div>
                <div className="text-[12px] text-muted-foreground">
                  {copy.workbench.rooms.connectCapPlanned}
                </div>
              </div>
              <Wifi className="size-4 shrink-0 text-muted-foreground/50" />
            </section>
          )}
        </div>
      </div>

      {/* Device Detail Drawer / Dialog */}
      <AdaptiveOverlay
        open={Boolean(selectedDevice)}
        onClose={() => setSelectedDevice(null)}
        isMobile={app.viewport.isMobile}
        kind="dialog"
        widthClass="w-[460px]"
        title={copy.desktop.peers.detailTitle}
        closeLabel={copy.workbench.closePopover}
      >
        {selectedDevice ? (
          <div className="space-y-4 p-4 text-[13px]">
            <div className="flex items-center gap-3">
              <div className="flex size-10 items-center justify-center rounded-xl bg-muted">
                <DeviceOsIcon device={selectedDevice} size={20} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[15px] font-semibold text-foreground">
                  {formatCleanDeviceName(
                    selectedDevice.alias || selectedDevice.name || selectedDevice.hostname || selectedDevice.deviceId
                  )}
                </div>
                <div className="truncate font-mono text-[11.5px] text-muted-foreground">
                  {selectedDevice.deviceId}
                </div>
              </div>
            </div>
            {selectedDevice.origin ? (
              <div className="space-y-1">
                <div className="text-[11.5px] font-medium text-muted-foreground">
                  {copy.workbench.rooms.connectLinkTag}
                </div>
                <div className="rounded-lg border border-border bg-muted px-3 py-2 font-mono text-[12px] break-all">
                  {selectedDevice.origin}
                </div>
              </div>
            ) : null}
            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              <button
                type="button"
                onClick={() => {
                  app.setTargetDeviceId(selectedDevice.isSelf ? "" : selectedDevice.deviceId);
                  app.pushToast(copy.workbench.peers.switchedToast, "success");
                  setSelectedDevice(null);
                }}
                className="h-8 rounded-md bg-primary px-3.5 text-[12.5px] font-medium text-primary-foreground"
              >
                {copy.workbench.rooms.connectSwitchBtn}
              </button>
            </div>
          </div>
        ) : null}
      </AdaptiveOverlay>
    </div>
  );
}
