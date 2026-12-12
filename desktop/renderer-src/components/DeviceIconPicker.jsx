import React, { useEffect, useState } from "react";
import { Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const COPY = {
  zh: {
    label: "设备图标",
    customBtn: "自定义",
    presets: {
      default: "默认",
      windows: "Win",
      mac: "Mac",
      linux: "Linux",
      server: "服务器",
    },
  },
  en: {
    label: "Device Icon",
    customBtn: "Custom",
    presets: {
      default: "Default",
      windows: "Win",
      mac: "Mac",
      linux: "Linux",
      server: "Server",
    },
  },
  ja: {
    label: "デバイスアイコン",
    customBtn: "カスタム",
    presets: {
      default: "既定",
      windows: "Win",
      mac: "Mac",
      linux: "Linux",
      server: "サーバー",
    },
  },
};

function resolveLang(langPref) {
  const raw = String(langPref || "auto").trim().toLowerCase();
  const check = raw === "auto" ? String(navigator?.language || "zh").toLowerCase() : raw;
  if (check.startsWith("ja")) return "ja";
  if (check.startsWith("en")) return "en";
  return "zh";
}

export function DeviceIconPicker({ lang = "auto" }) {
  const t = COPY[resolveLang(lang)] || COPY.zh;
  const [iconState, setIconState] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    window.mcpDesktop
      ?.invoke?.("getDeviceIcon")
      .then((res) => {
        if (active && res) setIconState(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  async function handlePreset(presetId) {
    if (busy) return;
    setBusy(true);
    try {
      const next = await window.mcpDesktop?.invoke?.("setDeviceIconPreset", { presetId });
      if (next) setIconState(next);
    } catch {
      // keep previous icon on error
    } finally {
      setBusy(false);
    }
  }

  async function handleUpload() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await window.mcpDesktop?.invoke?.("pickCustomDeviceIcon");
      if (res && !res.canceled && res.icon) {
        setIconState(res.icon);
      }
    } catch {
      // keep previous icon on error
    } finally {
      setBusy(false);
    }
  }

  const activeId = iconState?.presetId || "default";
  const presets = iconState?.presets || [];
  const isCustom = activeId === "custom";

  return (
    <div className="flex h-12 items-center justify-between gap-3">
      <span className="text-[14px] text-foreground">{t.label}</span>
      <div className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-[2px] border border-border bg-muted/40 p-0.5">
        {presets.map((p) => {
          const selected = activeId === p.id;
          const title = t.presets[p.id] || p.id;
          return (
            <button
              key={p.id}
              type="button"
              disabled={busy}
              title={title}
              aria-label={title}
              onClick={() => handlePreset(p.id)}
              className={cn(
                "flex h-full w-7 items-center justify-center rounded-[2px] transition-colors",
                selected
                  ? "bg-primary/20 ring-1 ring-inset ring-primary"
                  : "hover:bg-background/60"
              )}
            >
              <img
                src={p.previewDataUrl}
                alt={title}
                className="h-5 w-5 rounded-[2px] object-cover"
              />
            </button>
          );
        })}
        <Button
          type="button"
          variant={isCustom ? "default" : "ghost"}
          size="xs"
          disabled={busy}
          className="h-full gap-1 rounded-[2px] px-2"
          onClick={handleUpload}
        >
          {isCustom && iconState?.previewDataUrl ? (
            <img
              src={iconState.previewDataUrl}
              alt={t.customBtn}
              className="h-4 w-4 rounded-[2px] object-cover"
            />
          ) : (
            <Upload className="h-3 w-3" />
          )}
          <span>{t.customBtn}</span>
        </Button>
      </div>
    </div>
  );
}
