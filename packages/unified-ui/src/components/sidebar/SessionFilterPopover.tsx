import React, { useMemo, useState } from "react";
import { Check, ChevronsDownUp, ChevronsUpDown, Plus, Search } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { DeviceOsIcon, EngineIcon, formatCleanDeviceName } from "@/lib/assets-bridge";
import type { DeviceRecord } from "@localmcp/client-core";
import { AdaptiveOverlay } from "@/components/shell/AdaptiveOverlay";

export interface SessionFilterPopoverProps {
  open: boolean;
  onClose: () => void;
  isMobile: boolean;
  sessionView: "projects" | "recent";
  onChangeSessionView: (mode: "projects" | "recent") => void;
  runningOnly: boolean;
  onToggleRunningOnly: () => void;
  devices: readonly DeviceRecord[];
  deviceFilters: readonly string[];
  onToggleDeviceFilter: (id: string) => void;
  engines: readonly string[];
  engineFilters: readonly string[];
  onToggleEngineFilter: (id: string) => void;
  projects: readonly { key: string; name: string }[];
  projectFilters: readonly string[];
  onToggleProjectFilter: (key: string) => void;
  onCollapseAll: () => void;
  onExpandAll: () => void;
  onClearAll: () => void;
  onAddDevice: () => void;
}

export function SessionFilterPopover({
  open,
  onClose,
  isMobile,
  sessionView,
  onChangeSessionView,
  runningOnly,
  onToggleRunningOnly,
  devices,
  deviceFilters,
  onToggleDeviceFilter,
  engines,
  engineFilters,
  onToggleEngineFilter,
  projects,
  projectFilters,
  onToggleProjectFilter,
  onCollapseAll,
  onExpandAll,
  onClearAll,
  onAddDevice,
}: SessionFilterPopoverProps) {
  const { copy, engineLabel } = useI18n();
  const [engineQuery, setEngineQuery] = useState("");
  const [projQuery, setProjQuery] = useState("");

  const filteredEngines = useMemo(() => {
    const q = engineQuery.trim().toLowerCase();
    if (!q) return engines;
    return engines.filter((id) => id.toLowerCase().includes(q) || engineLabel(id).toLowerCase().includes(q));
  }, [engineLabel, engineQuery, engines]);

  const filteredProjects = useMemo(() => {
    const q = projQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) => p.name.toLowerCase().includes(q) || p.key.toLowerCase().includes(q));
  }, [projQuery, projects]);

  return (
    <AdaptiveOverlay
      open={open}
      onClose={onClose}
      isMobile={isMobile}
      kind="popover"
      placement="bottom"
      align="right"
      widthClass="w-[320px]"
      title={copy.workbench.filterToggleLabel}
      closeLabel={copy.workbench.closePopover}
    >
      <div className="orca-scrollbar max-h-[68vh] space-y-3 overflow-y-auto p-3 text-[12.5px]">
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-0.5">
          {(
            [
              ["projects", copy.workbench.viewByProject],
              ["recent", copy.workbench.viewByRecent],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => onChangeSessionView(mode)}
              className={`rounded-md px-2 py-1.5 text-[12px] font-medium transition-colors ${
                sessionView === mode
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onToggleRunningOnly}
            className={`flex flex-1 items-center justify-between rounded-md border px-2.5 py-1.5 text-[12px] ${
              runningOnly
                ? "border-primary bg-primary/10 text-foreground"
                : "border-border text-muted-foreground hover:bg-accent"
            }`}
          >
            <span>{copy.nav.runningOnly}</span>
            {runningOnly ? <Check className="size-3.5" /> : null}
          </button>
          <button
            type="button"
            onClick={onCollapseAll}
            title={copy.workbench.collapseAllProjects}
            className="inline-flex size-8 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ChevronsDownUp className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={onExpandAll}
            title={copy.workbench.expandAllProjects}
            className="inline-flex size-8 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ChevronsUpDown className="size-3.5" />
          </button>
        </div>

        {devices.length > 0 ? (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                {copy.workbench.peers.deviceFilterLabel}
              </span>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onAddDevice();
                }}
                className="inline-flex items-center gap-1 text-[11px] text-callout-note hover:underline"
              >
                <Plus className="size-3" />
                {copy.workbench.peers.addDeviceBtn}
              </button>
            </div>
            <div className="flex flex-wrap gap-1">
              {devices.map((dev) => {
                const id = dev.deviceId || dev.id || "";
                const selected = deviceFilters.includes(id);
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => onToggleDeviceFilter(id)}
                    className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11.5px] ${
                      selected
                        ? "border-primary bg-primary/12 text-foreground"
                        : "border-border text-muted-foreground hover:bg-accent"
                    }`}
                  >
                    <DeviceOsIcon device={dev} size={12} />
                    <span className="max-w-[120px] truncate">
                      {formatCleanDeviceName(dev.alias || dev.name || dev.hostname || id)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            {copy.workbench.engineFilterLabel}
          </span>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              value={engineQuery}
              onChange={(e) => setEngineQuery(e.target.value)}
              placeholder={copy.workbench.engineSearchPlaceholder}
              className="w-full rounded-md border border-border bg-background py-1 pl-7 pr-2 text-[12px] outline-none focus:border-ring"
            />
          </div>
          <div className="orca-scrollbar flex max-h-36 flex-wrap gap-1 overflow-y-auto">
            {filteredEngines.map((id) => {
              const selected = engineFilters.includes(id);
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onToggleEngineFilter(id)}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11.5px] ${
                    selected
                      ? "border-primary bg-primary/12 text-foreground"
                      : "border-border text-muted-foreground hover:bg-accent"
                  }`}
                >
                  <EngineIcon engine={id} size={13} />
                  <span>{engineLabel(id)}</span>
                </button>
              );
            })}
          </div>
        </div>

        {projects.length > 0 ? (
          <div className="space-y-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              {copy.session.projectFilterLabel}
            </span>
            <input
              type="text"
              value={projQuery}
              onChange={(e) => setProjQuery(e.target.value)}
              placeholder={copy.workbench.projectSearchPlaceholder}
              className="w-full rounded-md border border-border bg-background px-2 py-1 text-[12px] outline-none focus:border-ring"
            />
            <div className="orca-scrollbar max-h-32 space-y-0.5 overflow-y-auto">
              {filteredProjects.map((p) => {
                const selected = projectFilters.includes(p.key);
                return (
                  <button
                    key={p.key}
                    type="button"
                    onClick={() => onToggleProjectFilter(p.key)}
                    className={`flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[12px] ${
                      selected ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60"
                    }`}
                  >
                    <span className="truncate">{p.name}</span>
                    {selected ? <Check className="size-3.5 shrink-0" /> : null}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="flex items-center justify-end border-t border-border pt-2">
          <button
            type="button"
            onClick={onClearAll}
            className="rounded-md px-2.5 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {copy.session.clearFilter}
          </button>
        </div>
      </div>
    </AdaptiveOverlay>
  );
}
