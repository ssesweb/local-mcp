import React, { useEffect, useState } from "react";
import { Eye, EyeOff, KeyRound, Plus, Trash2 } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useApp } from "@/state/store";
import { isValidEnvKey, parseEnvBatchPaste, sanitizeEnvNote } from "@/lib/assets-bridge";
import { AdaptiveOverlay } from "@/components/shell/AdaptiveOverlay";

interface DraftEntry {
  key: string;
  value: string;
  note: string;
  reveal?: boolean;
}

export function EnvSecretModal() {
  const { copy, fmt } = useI18n();
  const app = useApp();
  const [existingKeys, setExistingKeys] = useState<Array<{ key: string; note?: string }>>([]);
  const [entries, setEntries] = useState<DraftEntry[]>([{ key: "", value: "", note: "" }]);
  const [saving, setSaving] = useState(false);

  const cwd = app.activeSessionDetail?.cwd || app.bootstrap?.allowedRoots?.[0] || "";

  useEffect(() => {
    if (!app.envSecretModalOpen) return;
    setEntries([
      {
        key: app.envSecretPrefillKey || "",
        value: app.envSecretPrefillValue || "",
        note: "",
      },
    ]);
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    void app.api
      .requestJson<{ keys?: Array<string | { key: string; note?: string }>; entries?: Array<{ key: string; note?: string }> }>(
        `/api/ui/workspace/env-secret${qs}`
      )
      .then((res) => {
        if (res.ok && res.data) {
          const list = Array.isArray(res.data.entries)
            ? res.data.entries
            : Array.isArray(res.data.keys)
              ? res.data.keys.map((k) => (typeof k === "string" ? { key: k } : k))
              : [];
          setExistingKeys(list);
        }
      });
  }, [app.api, app.envSecretModalOpen, app.envSecretPrefillKey, app.envSecretPrefillValue, cwd]);

  const handlePasteValue = (idx: number, e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData("text");
    const parsed = parseEnvBatchPaste(pasted, { allowSingleLine: true });
    if (parsed.length > 0) {
      e.preventDefault();
      setEntries((prev) => {
        const next = [...prev];
        next.splice(
          idx,
          1,
          ...parsed.map((item) => ({ key: item.key, value: item.value, note: item.note }))
        );
        return next;
      });
      app.pushToast(fmt(copy.workbench.envSecretPasteParsedToast, { count: parsed.length }), "info");
    }
  };

  const handleSave = async () => {
    const clean = entries
      .map((item) => ({
        key: item.key.trim(),
        value: item.value,
        note: sanitizeEnvNote(item.note),
      }))
      .filter((item) => item.key || item.value);
    if (clean.length === 0) {
      app.pushToast(copy.workbench.envSecretEmptyBatch, "warn");
      return;
    }
    const invalid = clean.find((item) => !isValidEnvKey(item.key));
    if (invalid) {
      app.pushToast(copy.workbench.envSecretInvalidKey, "error");
      return;
    }
    setSaving(true);
    try {
      const res = await app.api.requestJson("/api/ui/workspace/env-secret", {
        method: "POST",
        body: JSON.stringify({ cwd, items: clean }),
      });
      if (res.ok) {
        app.pushToast(
          clean.length > 1
            ? fmt(copy.workbench.envSecretBatchSavedToast, { count: clean.length })
            : fmt(copy.workbench.envSecretSavedToast, { key: clean[0]!.key }),
          "success"
        );
        app.closeEnvSecretModal();
      } else {
        app.pushToast(copy.workbench.envSecretSaveFailed, "error");
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <AdaptiveOverlay
      open={app.envSecretModalOpen}
      onClose={app.closeEnvSecretModal}
      isMobile={app.viewport.isMobile}
      kind="dialog"
      widthClass="w-[540px]"
      title={copy.workbench.envSecretModalTitle}
      closeLabel={copy.workbench.closePopover}
    >
      <div className="space-y-4 p-4 text-[13px]">
        <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/45 px-3 py-2 text-[12px] text-muted-foreground">
          <KeyRound className="mt-0.5 size-3.5 shrink-0 text-status-success" />
          <span>{copy.workbench.envSecretGitignoreNote}</span>
        </div>

        <div className="space-y-2.5">
          {entries.map((entry, idx) => (
            <div key={idx} className="space-y-1.5 rounded-lg border border-border p-2.5">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={entry.key}
                  onChange={(e) =>
                    setEntries((prev) =>
                      prev.map((row, i) => (i === idx ? { ...row, key: e.target.value } : row))
                    )
                  }
                  placeholder={copy.workbench.envSecretKeyLabel}
                  className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 font-mono text-[12.5px] outline-none focus:border-ring"
                />
                {entries.length > 1 ? (
                  <button
                    type="button"
                    aria-label={copy.workbench.envSecretRemoveRow}
                    onClick={() => setEntries((prev) => prev.filter((_, i) => i !== idx))}
                    className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type={entry.reveal ? "text" : "password"}
                  value={entry.value}
                  onPaste={(e) => handlePasteValue(idx, e)}
                  onChange={(e) =>
                    setEntries((prev) =>
                      prev.map((row, i) => (i === idx ? { ...row, value: e.target.value } : row))
                    )
                  }
                  placeholder={copy.workbench.envSecretValuePlaceholder}
                  className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 font-mono text-[12.5px] outline-none focus:border-ring"
                />
                <button
                  type="button"
                  onClick={() =>
                    setEntries((prev) =>
                      prev.map((row, i) => (i === idx ? { ...row, reveal: !row.reveal } : row))
                    )
                  }
                  aria-label={entry.reveal ? copy.workbench.envSecretHide : copy.workbench.envSecretShow}
                  className="inline-flex size-8 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-accent"
                >
                  {entry.reveal ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </button>
              </div>
              <input
                type="text"
                value={entry.note}
                onChange={(e) =>
                  setEntries((prev) =>
                    prev.map((row, i) => (i === idx ? { ...row, note: e.target.value } : row))
                  )
                }
                placeholder={copy.workbench.envSecretNotePlaceholder}
                className="h-7 w-full rounded-md border border-border bg-transparent px-2 text-[12px] text-muted-foreground outline-none focus:border-ring"
              />
            </div>
          ))}
          <button
            type="button"
            onClick={() => setEntries((prev) => [...prev, { key: "", value: "", note: "" }])}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-dashed border-border px-3 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Plus className="size-3.5" />
            <span>{copy.workbench.envSecretAddRow}</span>
          </button>
        </div>

        <div className="space-y-1.5">
          <div className="text-[11.5px] font-medium text-muted-foreground">
            {copy.workbench.envSecretExistingLabel}
          </div>
          {existingKeys.length === 0 ? (
            <div className="text-[12px] text-muted-foreground">{copy.workbench.envSecretExistingEmpty}</div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {existingKeys.map((item) => (
                <span
                  key={item.key}
                  className="rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-[11.5px] text-foreground"
                >
                  {item.key}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          <button
            type="button"
            onClick={app.closeEnvSecretModal}
            className="h-8 rounded-md border border-border px-3 text-[12.5px] hover:bg-accent"
          >
            {copy.workbench.envSecretCancel}
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="h-8 rounded-md bg-primary px-3.5 text-[12.5px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {saving
              ? copy.workbench.envSecretSaving
              : entries.length > 1
                ? fmt(copy.workbench.envSecretSubmitCount, { count: entries.length })
                : copy.workbench.envSecretSubmit}
          </button>
        </div>
      </div>
    </AdaptiveOverlay>
  );
}
