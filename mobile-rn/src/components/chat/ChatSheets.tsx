import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileText,
  Folder,
  Pin,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react-native";
import {
  DESIGN_METRICS,
  formatQuotaResetLocalized,
  type BackgroundTaskSummary,
  type EngineCatalogEntry,
  type LocalSkillEntry,
  type ModelFamilyItem,
  type PermModeState,
  type QuotaTelemetry,
  type ThemePaletteTokens,
  type UiCopy,
} from "@localmcp/client-core";
import { BottomSheet } from "../BottomSheet";
import { BrandMonoText } from "../BrandMonoText";
import { EngineBrandIcon } from "../EngineBrandIcon";
import { LmcpBridge } from "../../native/bridge";
import type { BotShareRecord, WorkspaceFileEntry } from "../../state/AppStore";

interface EnvRow {
  readonly id: string;
  readonly key: string;
  readonly value: string;
  readonly note: string;
  readonly reveal: boolean;
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ASCII_ONLY_RE = /^[\x00-\x7F]*$/;

let envRowSeq = 1;
function makeEnvRow(key = "", value = "", note = ""): EnvRow {
  envRowSeq += 1;
  return { id: `env_${envRowSeq}`, key, value, note, reveal: false };
}

function parseEnvPasteLines(raw: string): Array<{ key: string; value: string }> {
  const lines = String(raw || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  if (lines.length < 2) return [];
  const parsed: Array<{ key: string; value: string }> = [];
  for (const line of lines) {
    const clean = line.replace(/^export\s+/, "");
    const eq = clean.indexOf("=");
    if (eq <= 0) return [];
    const k = clean.slice(0, eq).trim();
    if (!ENV_KEY_RE.test(k)) return [];
    let v = clean.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    parsed.push({ key: k, value: v });
  }
  return parsed;
}

export function isFullAutoPermMode(mode: string, engine: string): boolean {
  const m = String(mode || "").trim();
  const e = String(engine || "").trim().toLowerCase();
  if (["turbo", "bypassPermissions", "never", "yolo", "danger-full-access", "auto_approve"].includes(m)) {
    return true;
  }
  return m === "auto" && ["opencode", "mimo", "pi"].includes(e);
}

export function EnvSecretSheet({
  visible,
  onClose,
  cwd,
  initialRows,
  tokens,
  copy,
  fetchKeys,
  saveSecrets,
  onSavedKeys,
  showToast,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly cwd: string;
  readonly initialRows?: readonly { readonly key: string; readonly value: string }[];
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly fetchKeys: (cwd: string) => Promise<{ readonly ok: boolean; readonly keys: readonly string[] }>;
  readonly saveSecrets: (
    cwd: string,
    items: readonly { readonly key: string; readonly value: string; readonly note?: string }[]
  ) => Promise<{ ok: boolean; error?: string }>;
  readonly onSavedKeys?: (keys: readonly string[]) => void;
  readonly showToast: (text: string, tone?: "info" | "ok" | "warn" | "error") => void;
}) {
  const [rows, setRows] = useState<EnvRow[]>(() => [makeEnvRow()]);
  const [existingKeys, setExistingKeys] = useState<readonly string[]>([]);
  const [loadingKeys, setLoadingKeys] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const fetchKeysRef = useRef(fetchKeys);
  fetchKeysRef.current = fetchKeys;
  const wasVisibleRef = useRef(false);

  useEffect(() => {
    if (!visible) {
      wasVisibleRef.current = false;
      return;
    }
    const justOpened = !wasVisibleRef.current;
    wasVisibleRef.current = true;
    if (justOpened) {
      setErrorMsg("");
      if (initialRows && initialRows.length > 0) {
        setRows(initialRows.map((it) => makeEnvRow(it.key, it.value)));
      } else {
        setRows([makeEnvRow()]);
      }
    }
    let cancelled = false;
    setLoadingKeys(true);
    void fetchKeysRef
      .current(cwd)
      .then((res) => {
        if (!cancelled && res.ok) setExistingKeys(res.keys);
      })
      .finally(() => {
        if (!cancelled) setLoadingKeys(false);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, cwd, initialRows]);

  const updateRow = (id: string, patch: Partial<EnvRow>) => {
    setErrorMsg("");
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const handleKeyChange = (id: string, next: string) => {
    const multi = parseEnvPasteLines(next);
    if (multi.length >= 2) {
      setRows((prev) => {
        const idx = prev.findIndex((r) => r.id === id);
        if (idx < 0) return prev;
        const created = multi.map((m) => makeEnvRow(m.key, m.value));
        return [...prev.slice(0, idx), ...created, ...prev.slice(idx + 1)];
      });
      showToast(copy.workbench.envSecretPasteParsedToast.replace("{count}", String(multi.length)), "ok");
      return;
    }
    updateRow(id, { key: next });
  };

  const handleSubmit = async () => {
    if (saving) return;
    const filled = rows.filter((r) => r.key.trim() || r.value.trim());
    if (filled.length === 0) {
      setErrorMsg(copy.workbench.envSecretEmptyBatch);
      return;
    }
    const seen = new Set<string>();
    const payload: Array<{ key: string; value: string; note?: string }> = [];
    for (const r of filled) {
      const k = r.key.trim();
      if (!ENV_KEY_RE.test(k)) {
        setErrorMsg(copy.workbench.envSecretInvalidKey);
        return;
      }
      if (seen.has(k)) {
        setErrorMsg(copy.workbench.envSecretDuplicateKey.replace("{key}", k));
        return;
      }
      seen.add(k);
      payload.push({ key: k, value: r.value, ...(r.note.trim() ? { note: r.note.trim() } : {}) });
    }
    setSaving(true);
    setErrorMsg("");
    const res = await saveSecrets(cwd, payload);
    setSaving(false);
    if (!res.ok) {
      setErrorMsg(res.error || copy.workbench.envSecretSaveFailed);
      return;
    }
    const existingSet = new Set(existingKeys);
    let created = 0;
    let updated = 0;
    for (const item of payload) {
      if (existingSet.has(item.key)) updated += 1;
      else created += 1;
    }
    if (payload.length === 1) {
      const tpl = updated > 0 ? copy.workbench.envSecretUpdatedToast : copy.workbench.envSecretSavedToast;
      showToast(tpl.replace("{key}", payload[0]!.key), "ok");
    } else {
      showToast(
        copy.workbench.envSecretBatchSavedToast
          .replace("{created}", String(created))
          .replace("{updated}", String(updated)),
        "ok"
      );
    }
    onSavedKeys?.(payload.map((p) => p.key));
    onClose();
  };

  const validCount = rows.filter((r) => r.key.trim() && r.value.length > 0).length;

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker={copy.workbench.envSecretModalTag}
      title={copy.workbench.envSecretModalTitle}
      closeLabel={copy.workbench.closePopover}
      footer={
        <View style={styles.footerRow}>
          <Pressable
            onPress={onClose}
            style={[styles.btnGhost, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
          >
            <Text style={[styles.btnText, { color: tokens.textSecondary }]}>{copy.workbench.envSecretCancel}</Text>
          </Pressable>
          <Pressable
            disabled={saving}
            onPress={() => void handleSubmit()}
            style={[styles.btnPrimary, { backgroundColor: tokens.accent, opacity: saving ? 0.65 : 1 }]}
          >
            {saving ? (
              <ActivityIndicator size="small" color={tokens.accentForeground} />
            ) : (
              <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
                {validCount > 1
                  ? copy.workbench.envSecretSubmitCount.replace("{count}", String(validCount))
                  : copy.workbench.envSecretSubmit}
              </Text>
            )}
          </Pressable>
        </View>
      }
    >
      <ScrollView contentContainerStyle={styles.sheetScroll} keyboardShouldPersistTaps="handled">
        <View style={styles.existingSection}>
          <Text style={[styles.sectionLabel, { color: tokens.textSecondary }]}>
            {copy.workbench.envSecretExistingLabel}
          </Text>
          {loadingKeys ? (
            <ActivityIndicator size="small" color={tokens.accentText} style={styles.leftAlign} />
          ) : existingKeys.length > 0 ? (
            <View style={styles.keyChipWrap}>
              {existingKeys.map((k) => (
                <View key={k} style={[styles.keyChip, { backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}>
                  <BrandMonoText weight="medium" style={[styles.keyChipText, { color: tokens.textPrimary }]}>
                    {k}
                  </BrandMonoText>
                </View>
              ))}
            </View>
          ) : (
            <Text style={[styles.hintText, { color: tokens.textSecondary }]}>
              {copy.workbench.envSecretExistingEmpty}
            </Text>
          )}
        </View>

        {rows.map((row) => (
          <View key={row.id} style={[styles.envRowBlock, { borderTopColor: tokens.border }]}>
            <View style={styles.envRowTop}>
              <TextInput
                value={row.key}
                onChangeText={(v) => handleKeyChange(row.id, v)}
                placeholder={copy.workbench.envSecretKeyLabel}
                placeholderTextColor={tokens.textSecondary}
                autoCapitalize="characters"
                autoCorrect={false}
                style={[
                  styles.input,
                  styles.flex,
                  { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border },
                ]}
              />
              {rows.length > 1 ? (
                <Pressable
                  onPress={() => setRows((prev) => prev.filter((r) => r.id !== row.id))}
                  accessibilityLabel={copy.workbench.envSecretRemoveRow}
                  style={styles.iconAction}
                >
                  <Trash2 size={16} color={tokens.statusError} strokeWidth={1.75} />
                </Pressable>
              ) : null}
            </View>
            <View style={styles.envRowTop}>
              <TextInput
                value={row.value}
                onChangeText={(v) => updateRow(row.id, { value: v })}
                placeholder={copy.workbench.envSecretValuePlaceholder}
                placeholderTextColor={tokens.textSecondary}
                secureTextEntry={!row.reveal}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.input,
                  styles.flex,
                  { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border },
                ]}
              />
              <Pressable
                onPress={() => updateRow(row.id, { reveal: !row.reveal })}
                accessibilityLabel={row.reveal ? copy.workbench.envSecretHide : copy.workbench.envSecretShow}
                style={styles.iconAction}
              >
                {row.reveal ? (
                  <EyeOff size={16} color={tokens.textSecondary} strokeWidth={1.75} />
                ) : (
                  <Eye size={16} color={tokens.textSecondary} strokeWidth={1.75} />
                )}
              </Pressable>
            </View>
            <TextInput
              value={row.note}
              onChangeText={(v) => updateRow(row.id, { note: v })}
              placeholder={copy.workbench.envSecretNotePlaceholder}
              placeholderTextColor={tokens.textSecondary}
              style={[
                styles.input,
                { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border },
              ]}
            />
          </View>
        ))}

        <Pressable
          onPress={() => setRows((prev) => [...prev, makeEnvRow()])}
          style={[styles.addRowBtn, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
        >
          <Plus size={15} color={tokens.accentText} strokeWidth={2} />
          <Text style={[styles.addRowText, { color: tokens.accentText }]}>{copy.workbench.envSecretAddRow}</Text>
        </Pressable>

        {errorMsg ? (
          <Text style={[styles.errorText, { color: tokens.statusError }]}>{errorMsg}</Text>
        ) : null}

        <Text style={[styles.hintText, { color: tokens.textSecondary }]}>
          {copy.workbench.envSecretGitignoreNote}
        </Text>
      </ScrollView>
    </BottomSheet>
  );
}

interface QuotaWindowItem {
  readonly label?: string;
  readonly window?: string;
  readonly remainingPct?: number | null;
  readonly remainingFraction?: number | null;
  readonly remaining_fraction?: number | null;
  readonly usedPct?: number | null;
  readonly usedPercent?: number | null;
  readonly resetAt?: string | number;
  readonly resetsAt?: string | number;
  readonly resetIn?: string;
}

interface QuotaGroupItem {
  readonly id?: string;
  readonly name?: string;
  readonly label?: string;
  readonly buckets?: readonly QuotaWindowItem[];
}

interface QuotaEngineRowItem {
  readonly engine?: string;
  readonly quotaPct?: number | null;
  readonly remainingPct?: number | null;
  readonly usedPct?: number | null;
  readonly statusText?: string;
  readonly quotaStatus?: string;
  readonly status?: string;
  readonly error?: string;
  readonly groups?: readonly QuotaGroupItem[];
  readonly tiers?: readonly QuotaWindowItem[];
  readonly windows?: readonly QuotaWindowItem[];
  readonly buckets?: readonly QuotaWindowItem[];
  readonly providers?: readonly { readonly name?: string; readonly id?: string; readonly quotaText?: string; readonly buckets?: readonly QuotaWindowItem[] }[];
  readonly usage?: { readonly sessionCount?: number; readonly latestModel?: string; readonly latestContextTokens?: number; readonly contextWindow?: number };
}

function extractWindowPct(w: QuotaWindowItem): number | null {
  const frac = w.remainingFraction ?? w.remaining_fraction;
  if (typeof frac === "number" && Number.isFinite(frac)) {
    return Math.max(0, Math.min(100, Math.round(frac <= 1 ? frac * 100 : frac)));
  }
  if (typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)) {
    return Math.max(0, Math.min(100, Math.round(w.remainingPct)));
  }
  const used = w.usedPct ?? w.usedPercent;
  if (typeof used === "number" && Number.isFinite(used)) {
    return Math.max(0, Math.min(100, Math.round(100 - used)));
  }
  return null;
}

export function formatEngineDisplayName(
  engineId: string,
  engines?: readonly EngineCatalogEntry[]
): string {
  const clean = String(engineId || "").trim().toLowerCase();
  if (!clean) return "";
  const hit = engines?.find((e) => String(e.engine || "").toLowerCase() === clean);
  if (hit?.label && hit.label.toLowerCase() !== clean) return hit.label;
  const known: Record<string, string> = {
    antigravity: "Antigravity",
    codex: "Codex",
    claude: "Claude Code",
    "claude-code": "Claude Code",
    gemini: "Gemini",
    dsh: "DSH",
    zcode: "ZCode",
    opencode: "OpenCode",
    mimo: "MiMo",
    cursor: "Cursor",
  };
  return known[clean] || hit?.label || engineId;
}

export function formatModelDisplayName(
  modelId: string,
  catalogModels?: readonly { readonly id: string; readonly label?: string }[]
): string {
  const clean = String(modelId || "").trim();
  if (!clean) return "";
  const hit = catalogModels?.find((m) => m.id === clean);
  if (hit?.label && hit.label !== clean) return hit.label;
  const lower = clean.toLowerCase();
  if (lower === "gpt-5.4-codex") return "GPT-5.4 Codex";
  if (lower === "gpt-5.3-codex") return "GPT-5.3 Codex";
  if (lower.startsWith("gpt-")) {
    return clean
      .split("-")
      .map((part) => (part === "gpt" ? "GPT" : part.charAt(0).toUpperCase() + part.slice(1)))
      .join("-");
  }
  return clean;
}

export function QuotaSheet({
  visible,
  onClose,
  tokens,
  copy,
  quotaTelemetry,
  quotaEngines,
  engines,
  onRefresh,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly quotaTelemetry: QuotaTelemetry | null;
  readonly quotaEngines: readonly QuotaEngineRowItem[];
  readonly engines?: readonly EngineCatalogEntry[];
  readonly onRefresh?: () => Promise<boolean>;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const ctxPct =
    quotaTelemetry?.ctxPct !== null && quotaTelemetry?.ctxPct !== undefined
      ? Math.max(0, Math.min(100, Math.round(quotaTelemetry.ctxPct)))
      : null;
  const qPct =
    quotaTelemetry?.quotaPct !== null && quotaTelemetry?.quotaPct !== undefined
      ? Math.max(0, Math.min(100, Math.round(quotaTelemetry.quotaPct)))
      : null;

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker={copy.session.quotaTag}
      title={copy.session.quotaTitle}
      closeLabel={copy.workbench.closePopover}
    >
      <ScrollView contentContainerStyle={styles.sheetScroll}>
        {onRefresh ? (
          <View style={styles.quotaTopActions}>
            <Pressable
              disabled={refreshing}
              onPress={() => {
                setRefreshing(true);
                void onRefresh().finally(() => setRefreshing(false));
              }}
              style={[styles.quotaRefreshBtn, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary, opacity: refreshing ? 0.6 : 1 }]}
            >
              <RefreshCw size={13} color={tokens.accentText} strokeWidth={1.9} />
              <Text style={[styles.quotaRefreshText, { color: tokens.textPrimary }]}>
                {refreshing ? copy.session.quotaRefreshing : copy.session.quotaRefresh}
              </Text>
            </Pressable>
          </View>
        ) : null}
        <View style={[styles.gaugeBlock, { borderBottomColor: tokens.border }]}>
          <View style={styles.gaugeRow}>
            <Text style={[styles.gaugeLabel, { color: tokens.textPrimary }]}>
              {copy.workbench.ringContextLabel}
            </Text>
            <BrandMonoText weight="bold" style={[styles.gaugeValue, { color: tokens.accentText }]}>
              {ctxPct !== null ? `${ctxPct}%` : "--"}
            </BrandMonoText>
          </View>
          <View style={[styles.barTrack, { backgroundColor: tokens.bgSecondary }]}>
            <View style={[styles.barFill, { width: `${ctxPct ?? 0}%`, backgroundColor: tokens.accent }]} />
          </View>
          {quotaTelemetry?.ctxWindow ? (
            <BrandMonoText weight="medium" style={[styles.metaMono, { color: tokens.textSecondary }]}>
              {`${quotaTelemetry.ctxTokens} / ${quotaTelemetry.ctxWindow}`}
            </BrandMonoText>
          ) : null}

          <View style={[styles.gaugeRow, styles.rowSpacingTop]}>
            <Text style={[styles.gaugeLabel, { color: tokens.textPrimary }]}>
              {copy.workbench.ringQuotaLabel}
            </Text>
            <BrandMonoText weight="bold" style={[styles.gaugeValue, { color: tokens.statusRunning }]}>
              {qPct !== null ? `${qPct}%` : "--"}
            </BrandMonoText>
          </View>
          <View style={[styles.barTrack, { backgroundColor: tokens.bgSecondary }]}>
            <View style={[styles.barFill, { width: `${qPct ?? 0}%`, backgroundColor: tokens.statusRunning }]} />
          </View>
          {quotaTelemetry?.quotaStatusText ? (
            <Text style={[styles.hintText, { color: tokens.textSecondary }]}>
              {quotaTelemetry.quotaStatusText}
            </Text>
          ) : null}
        </View>

        {quotaEngines.length > 0 ? (
          <View style={styles.engineList}>
            <Text style={[styles.sectionLabel, { color: tokens.textSecondary }]}>
              {copy.session.quotaProvidersTitle}
            </Text>
            {quotaEngines.map((item, idx) => {
              const id = String(item.engine || `eng-${idx}`);
              const rawPct =
                typeof item.remainingPct === "number"
                  ? item.remainingPct
                  : typeof item.quotaPct === "number"
                    ? item.quotaPct
                    : typeof item.usedPct === "number"
                      ? Math.max(0, 100 - item.usedPct)
                      : null;
              const pct = rawPct !== null && Number.isFinite(rawPct) ? Math.max(0, Math.min(100, Math.round(rawPct))) : null;
              const statusRaw = String(item.statusText || item.quotaStatus || item.status || "").trim().toLowerCase();
              const groups = Array.isArray(item.groups) ? item.groups.filter((g) => Array.isArray(g?.buckets) && g.buckets.length > 0) : [];
              const flatBuckets: QuotaWindowItem[] = [
                ...(Array.isArray(item.windows) ? item.windows : []),
                ...(Array.isArray(item.buckets) ? item.buckets : []),
                ...(Array.isArray(item.tiers) ? item.tiers : []),
                ...((Array.isArray(item.providers) ? item.providers : []).flatMap((p) =>
                  Array.isArray(p?.buckets) ? p.buckets : []
                )),
              ];
              const hasLiveBuckets = groups.length > 0 || flatBuckets.length > 0 || pct !== null;
              const badgeText = hasLiveBuckets
                ? copy.session.quotaBadgeLive
                : statusRaw === "unauthenticated" || statusRaw === "missing" || statusRaw === "signed_out"
                  ? copy.session.quotaUnauthenticated
                  : statusRaw === "ok" || statusRaw === "authenticated"
                    ? copy.session.quotaLoggedInUnexposed
                    : item.statusText || item.quotaStatus || copy.session.quotaUnauthenticated;
              const renderWindowRow = (w: QuotaWindowItem, wi: number) => {
                const wp = extractWindowPct(w);
                const wKey = String(w.window || "").toLowerCase();
                const wLbl = String(
                  w.label ||
                    (wKey.includes("week") || wKey === "7d"
                      ? copy.session.quotaWindows?.weekly || "weekly"
                      : w.window || (wi === 0 ? "5h" : copy.session.quotaWindows?.weekly || "weekly"))
                );
                const reset = w.resetIn || formatQuotaResetLocalized(w.resetAt || w.resetsAt, copy);
                return (
                  <View key={wi} style={styles.windowItem}>
                    <View style={styles.gaugeRow}>
                      <Text style={[styles.hintText, { color: tokens.textSecondary }]} numberOfLines={1}>
                        {reset ? `${wLbl} · ${copy.session.quotaResetAt} ${reset}` : wLbl}
                      </Text>
                      <Text style={[styles.metaMono, { color: wp !== null && wp < 20 ? tokens.statusError : tokens.accentText }]}>
                        {wp !== null ? `${wp}% ${copy.session.quotaRemaining}` : "--"}
                      </Text>
                    </View>
                    {wp !== null ? (
                      <View style={[styles.barTrackThin, { backgroundColor: tokens.bgSecondary }]}>
                        <View style={[styles.barFill, { width: `${wp}%`, backgroundColor: wp < 20 ? tokens.statusError : tokens.accent }]} />
                      </View>
                    ) : null}
                  </View>
                );
              };
              const usageCount = Number(item.usage?.sessionCount ?? 0) || 0;
              const latestModel = String(item.usage?.latestModel || "").trim();
              return (
                <View key={id} style={[styles.engineRow, { borderBottomColor: tokens.border }]}>
                  <View style={styles.engineRowTop}>
                    <EngineBrandIcon engine={id} size={18} monoColor={tokens.textPrimary} />
                    <Text style={[styles.engineName, { color: tokens.textPrimary, fontWeight: "600" }]}>
                      {formatEngineDisplayName(id, engines)}
                    </Text>
                    <View style={styles.flex} />
                    <View
                      style={[
                        styles.quotaBadgePill,
                        {
                          backgroundColor: hasLiveBuckets ? tokens.accentSoftBg : tokens.bgSecondary,
                          borderColor: hasLiveBuckets ? tokens.accentBorder : tokens.border,
                        },
                      ]}
                    >
                      <Text style={[styles.quotaBadgeText, { color: hasLiveBuckets ? tokens.accentText : tokens.textSecondary }]}>
                        {badgeText}
                      </Text>
                    </View>
                  </View>
                  {groups.length > 0 ? (
                    <View style={styles.windowList}>
                      {groups.slice(0, 4).map((grp, gi) => {
                        const gKey = String(grp.id || grp.name || "").toLowerCase();
                        const gTitle =
                          (copy.session.quotaGroups as Record<string, string>)[gKey] ||
                          String(grp.label || grp.name || grp.id || "");
                        return (
                          <View key={gi} style={styles.windowList}>
                            {gTitle ? (
                              <Text style={[styles.quotaGroupTitle, { color: tokens.textPrimary }]}>{gTitle}</Text>
                            ) : null}
                            {(grp.buckets || []).slice(0, 3).map((b: QuotaWindowItem, bi: number) => renderWindowRow(b, bi))}
                          </View>
                        );
                      })}
                    </View>
                  ) : flatBuckets.length > 0 ? (
                    <View style={styles.windowList}>
                      {flatBuckets.slice(0, 4).map((w, wi) => renderWindowRow(w, wi))}
                    </View>
                  ) : pct !== null ? (
                    <View style={[styles.barTrackThin, { backgroundColor: tokens.bgSecondary }]}>
                      <View
                        style={[
                          styles.barFill,
                          { width: `${pct}%`, backgroundColor: pct < 20 ? tokens.statusError : tokens.accent },
                        ]}
                      />
                    </View>
                  ) : null}
                  {usageCount > 0 || latestModel ? (
                    <View style={styles.quotaKvRow}>
                      <Text style={[styles.hintText, { color: tokens.textSecondary }]}>
                        {`${copy.session.quotaRecentSessions}: ${usageCount}`}
                      </Text>
                      {latestModel ? (
                        <Text style={[styles.hintText, { color: tokens.textSecondary }]} numberOfLines={1}>
                          {`${copy.session.quotaLatestModel}: ${formatModelDisplayName(latestModel)}`}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : (
          <Text style={[styles.hintText, { color: tokens.textSecondary }]}>
            {copy.workbench.ringQuotaNoDataHint}
          </Text>
        )}
      </ScrollView>
    </BottomSheet>
  );
}

export function BgTaskLogSheet({
  visible,
  sessionId,
  tasks,
  tokens,
  copy,
  fetchLog,
  onClose,
}: {
  readonly visible: boolean;
  readonly sessionId: string;
  readonly tasks: readonly BackgroundTaskSummary[];
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly fetchLog: (sessionId: string, taskId: string, lines?: number) => Promise<{ ok: boolean; text: string; error?: string; meta?: string }>;
  readonly onClose: () => void;
}) {
  const [selectedId, setSelectedId] = useState("");
  const [loading, setLoading] = useState(false);
  const [logText, setLogText] = useState("");
  const [logErr, setLogErr] = useState("");

  const loadTask = async (tid: string) => {
    if (!tid || !sessionId) return;
    setSelectedId(tid);
    setLoading(true);
    setLogErr("");
    const res = await fetchLog(sessionId, tid, 120);
    setLoading(false);
    if (res.ok) setLogText(res.text);
    else setLogErr(res.error || copy.session.bgTasks.logLoadFailed);
  };

  useEffect(() => {
    if (!visible) return;
    const first = tasks[0]?.taskId || "";
    if (first) void loadTask(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, sessionId, tasks.length]);

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker="BG // TASKS"
      title={copy.session.bgTasks.tasksSection}
      closeLabel={copy.workbench.closePopover}
      maxHeight="84%"
    >
      <ScrollView contentContainerStyle={styles.sheetScroll}>
        <View style={styles.keyChipWrap}>
          {tasks.map((t) => {
            const active = t.taskId === selectedId;
            return (
              <Pressable
                key={t.taskId}
                onPress={() => void loadTask(t.taskId)}
                style={[
                  styles.chipBtn,
                  {
                    backgroundColor: active ? tokens.accent : tokens.bgSecondary,
                    borderColor: active ? tokens.accent : tokens.border,
                  },
                ]}
              >
                <Text style={[styles.chipBtnText, { color: active ? tokens.accentForeground : tokens.textPrimary }]} numberOfLines={1}>
                  {t.title || t.taskId}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {selectedId ? (
          <View style={styles.logBoxWrap}>
            <View style={styles.gaugeRow}>
              <BrandMonoText weight="medium" style={[styles.metaMono, { color: tokens.textSecondary }]}>
                {selectedId}
              </BrandMonoText>
              <Pressable onPress={() => void loadTask(selectedId)} style={styles.inlineIconBtn}>
                <RefreshCw size={14} color={tokens.accentText} />
                <Text style={[styles.hintText, { color: tokens.accentText }]}>
                  {copy.session.bgTasks.refreshLog}
                </Text>
              </Pressable>
            </View>
            {loading ? (
              <ActivityIndicator size="small" color={tokens.accentText} />
            ) : logErr ? (
              <Text style={[styles.errorText, { color: tokens.statusError }]}>{logErr}</Text>
            ) : logText ? (
              <ScrollView horizontal nestedScrollEnabled style={[styles.logPre, { backgroundColor: tokens.bgApp, borderColor: tokens.border }]}>
                <Text style={[styles.logPreText, { color: tokens.textPrimary }]} selectable>
                  {logText}
                </Text>
              </ScrollView>
            ) : (
              <Text style={[styles.hintText, { color: tokens.textSecondary }]}>
                {copy.session.bgTasks.emptyLog}
              </Text>
            )}
          </View>
        ) : null}
      </ScrollView>
    </BottomSheet>
  );
}

export function PermModeSheet({
  visible,
  engine,
  permState,
  tokens,
  copy,
  onSelect,
  onClose,
}: {
  readonly visible: boolean;
  readonly engine: string;
  readonly permState: PermModeState | null;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onSelect: (modeId: string) => void;
  readonly onClose: () => void;
}) {
  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker="SEC // MODE"
      title={copy.session.permissionTitle}
      closeLabel={copy.workbench.closePopover}
    >
      <ScrollView contentContainerStyle={styles.sheetScroll}>
        {permState && permState.options.length > 0 ? (
          permState.options.map((opt) => {
            const active = opt.id === permState.mode;
            const fullAuto = isFullAutoPermMode(opt.id, engine);
            const desc = (opt as { description?: string }).description || "";
            return (
              <Pressable
                key={opt.id}
                onPress={() => onSelect(opt.id)}
                style={[
                  styles.permRow,
                  {
                    borderBottomColor: tokens.border,
                    backgroundColor: active ? tokens.accentSoftBg : "transparent",
                  },
                ]}
              >
                {fullAuto ? (
                  <ShieldAlert size={17} color={tokens.statusError} strokeWidth={1.8} />
                ) : (
                  <ShieldCheck size={17} color={active ? tokens.accentText : tokens.textSecondary} strokeWidth={1.8} />
                )}
                <View style={styles.flex}>
                  <Text
                    style={[
                      styles.permLabel,
                      { color: fullAuto ? tokens.statusError : active ? tokens.accentText : tokens.textPrimary },
                    ]}
                  >
                    {opt.label || opt.id}
                  </Text>
                  {desc ? (
                    <Text style={[styles.hintText, { color: tokens.textSecondary }]} numberOfLines={2}>
                      {desc}
                    </Text>
                  ) : null}
                </View>
                {active ? <Check size={16} color={tokens.accentText} /> : null}
              </Pressable>
            );
          })
        ) : (
          <Text style={[styles.hintText, { color: tokens.textSecondary }]}>
            {copy.workbench.rooms.botPermissionsUnavailable}
          </Text>
        )}
      </ScrollView>
    </BottomSheet>
  );
}

export function ModelPickerSheet({
  visible,
  activeEngine,
  activeModelLabel,
  engines,
  engineCatalog,
  modelFamilies,
  selectedModel,
  selectedEffort,
  tokens,
  copy,
  onSelectModel,
  onSelectEffort,
  onSelectEngine,
  onClose,
}: {
  readonly visible: boolean;
  readonly activeEngine: string;
  readonly activeModelLabel?: string;
  readonly engines: readonly EngineCatalogEntry[];
  readonly engineCatalog: EngineCatalogEntry | null;
  readonly modelFamilies: readonly ModelFamilyItem[];
  readonly selectedModel: string;
  readonly selectedEffort: string;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onSelectModel: (modelId: string) => void;
  readonly onSelectEffort: (effort: string) => void;
  readonly onSelectEngine: (engine: string) => void;
  readonly onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (visible) setQuery("");
  }, [visible]);

  const q = query.trim().toLowerCase();
  const catalogModels = engineCatalog?.models || [];
  const displayModels = useMemo(() => {
    const merged: Array<{ id: string; label: string; description: string; tag: string; isActive: boolean }> = [];
    const seen = new Set<string>();
    for (const fam of modelFamilies) {
      const cat = catalogModels.find((m) => m.id === fam.id);
      seen.add(fam.id);
      merged.push({
        id: fam.id,
        label: fam.label || cat?.label || fam.id,
        description: String(cat?.description || ""),
        tag: String(cat?.tag || ""),
        isActive: selectedModel ? selectedModel === fam.id : fam.isActive,
      });
    }
    for (const m of catalogModels) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      merged.push({
        id: m.id,
        label: m.label || m.id,
        description: String(m.description || ""),
        tag: String(m.tag || ""),
        isActive: selectedModel === m.id,
      });
    }
    if (merged.length === 0 && activeModelLabel) {
      merged.push({
        id: selectedModel || "",
        label: `${copy.session.quotaDefaultTag} · ${formatModelDisplayName(activeModelLabel, catalogModels)}`,
        description: "",
        tag: "",
        isActive: true,
      });
    }
    if (!q) return merged;
    return merged.filter((m) => `${m.id} ${m.label} ${m.description}`.toLowerCase().includes(q));
  }, [modelFamilies, catalogModels, selectedModel, activeModelLabel, copy.session.quotaDefaultTag, q]);

  const allAvailableEngines = useMemo(() => {
    const list = engines.filter((e) => e.available !== false);
    if (!q) return list;
    return list.filter((e) => `${e.engine} ${e.label || ""}`.toLowerCase().includes(q));
  }, [engines, q]);

  const efforts = engineCatalog?.efforts || [];

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker="MODEL // HANDOFF"
      title={copy.session.modelLabel}
      closeLabel={copy.workbench.closePopover}
      maxHeight="84%"
    >
      <View style={styles.searchBarWrap}>
        <View style={[styles.searchInputRow, { backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}>
          <Search size={15} color={tokens.textSecondary} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={copy.session.modelSearchPlaceholder}
            placeholderTextColor={tokens.textSecondary}
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.searchInput, { color: tokens.textPrimary }]}
          />
        </View>
      </View>
      <ScrollView contentContainerStyle={styles.sheetScroll} keyboardShouldPersistTaps="handled">
        {displayModels.length > 0 ? (
          <View style={styles.sectionBlock}>
            <Text style={[styles.sectionLabel, { color: tokens.textSecondary }]}>
              {copy.session.modelLabel}
            </Text>
            {displayModels.map((m) => (
              <Pressable
                key={m.id}
                onPress={() => onSelectModel(m.id)}
                style={[
                  styles.listItemRow,
                  {
                    borderBottomColor: tokens.border,
                    backgroundColor: m.isActive ? tokens.accentSoftBg : "transparent",
                  },
                ]}
              >
                <View style={styles.flex}>
                  <View style={styles.engineRowTop}>
                    <Text style={[styles.permLabel, { color: m.isActive ? tokens.accentText : tokens.textPrimary }]} numberOfLines={1}>
                      {m.label}
                    </Text>
                    {m.tag ? (
                      <View style={[styles.tagPill, { backgroundColor: tokens.accent }]}>
                        <Text style={[styles.tagPillText, { color: tokens.accentForeground }]}>
                          {m.tag}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  {m.description ? (
                    <Text style={[styles.hintText, { color: tokens.textSecondary }]} numberOfLines={2}>
                      {m.description}
                    </Text>
                  ) : null}
                </View>
                {m.isActive ? <Check size={16} color={tokens.accentText} /> : null}
              </Pressable>
            ))}
          </View>
        ) : null}

        {efforts.length > 0 ? (
          <View style={styles.sectionBlock}>
            <Text style={[styles.sectionLabel, { color: tokens.textSecondary }]}>
              {copy.session.effortLabel}
            </Text>
            <View style={styles.segRow}>
              <Pressable
                onPress={() => onSelectEffort("")}
                style={[
                  styles.segBtn,
                  { backgroundColor: !selectedEffort ? tokens.accent : tokens.bgSecondary, borderColor: tokens.border },
                ]}
              >
                <Text style={[styles.segText, { color: !selectedEffort ? tokens.accentForeground : tokens.textPrimary }]}>
                  {copy.session.effortDefault || copy.session.effortLabel}
                </Text>
              </Pressable>
              {efforts.map((eff) => {
                const active = selectedEffort === eff;
                const shortLbl = (copy.session.effortLabelsShort as Record<string, string>)[eff] || eff;
                return (
                  <Pressable
                    key={eff}
                    onPress={() => onSelectEffort(eff)}
                    style={[
                      styles.segBtn,
                      { backgroundColor: active ? tokens.accent : tokens.bgSecondary, borderColor: tokens.border },
                    ]}
                  >
                    <Text style={[styles.segText, { color: active ? tokens.accentForeground : tokens.textPrimary }]}>
                      {shortLbl}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: tokens.textSecondary }]}>
            {copy.workbench.rooms.botSwitchEngineBtn}
          </Text>
          {allAvailableEngines.map((eng) => {
            const active = activeEngine === eng.engine;
            return (
              <Pressable
                key={eng.engine}
                onPress={() => onSelectEngine(eng.engine)}
                style={[
                  styles.listItemRow,
                  {
                    borderBottomColor: tokens.border,
                    backgroundColor: active ? tokens.accentSoftBg : "transparent",
                  },
                ]}
              >
                <EngineBrandIcon engine={eng.engine} size={18} monoColor={tokens.textSecondary} />
                <Text style={[styles.permLabel, styles.flex, { color: active ? tokens.accentText : tokens.textPrimary }]} numberOfLines={1}>
                  {eng.label || eng.engine}
                </Text>
                {active ? <Check size={16} color={tokens.accentText} /> : null}
              </Pressable>
            );
          })}
        </View>
      </ScrollView>
    </BottomSheet>
  );
}

export function WorkspaceFilePickerSheet({
  visible,
  cwd,
  tokens,
  copy,
  fetchFiles,
  onPickFile,
  onClose,
}: {
  readonly visible: boolean;
  readonly cwd: string;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly fetchFiles: (cwd: string, sub?: string) => Promise<{ ok: boolean; entries: readonly WorkspaceFileEntry[]; cwd: string; error?: string }>;
  readonly onPickFile: (relPath: string) => void;
  readonly onClose: () => void;
}) {
  const [sub, setSub] = useState("");
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<readonly WorkspaceFileEntry[]>([]);
  const [loading, setLoading] = useState(false);

  const loadDir = async (nextSub: string) => {
    setSub(nextSub);
    setLoading(true);
    const res = await fetchFiles(cwd, nextSub);
    setLoading(false);
    if (res.ok) setEntries(res.entries);
  };

  useEffect(() => {
    if (!visible) return;
    setQuery("");
    void loadDir("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, cwd]);

  const q = query.trim().toLowerCase();
  const visibleEntries = useMemo(
    () => (q ? entries.filter((e) => `${e.name} ${e.relPath}`.toLowerCase().includes(q)) : entries),
    [entries, q]
  );

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker="FILES // CITE"
      title={copy.workbench.plusMentionFile}
      closeLabel={copy.workbench.closePopover}
      maxHeight="80%"
    >
      <View style={styles.searchBarWrap}>
        <View style={[styles.searchInputRow, { backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}>
          <Search size={15} color={tokens.textSecondary} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={copy.workbench.mentionSearchPlaceholder}
            placeholderTextColor={tokens.textSecondary}
            autoCapitalize="none"
            style={[styles.searchInput, { color: tokens.textPrimary }]}
          />
        </View>
      </View>
      <ScrollView contentContainerStyle={styles.sheetScroll} keyboardShouldPersistTaps="handled">
        {sub ? (
          <Pressable
            onPress={() => {
              const parent = sub.includes("/") ? sub.slice(0, sub.lastIndexOf("/")) : "";
              void loadDir(parent);
            }}
            style={[styles.listItemRow, { borderBottomColor: tokens.border }]}
          >
            <Folder size={16} color={tokens.accentText} />
            <Text style={[styles.permLabel, { color: tokens.accentText }]}>..</Text>
          </Pressable>
        ) : null}
        {loading ? (
          <ActivityIndicator size="small" color={tokens.accentText} />
        ) : (
          visibleEntries.map((ent) => {
            const isDir = ent.kind === "dir";
            return (
              <Pressable
                key={ent.path}
                onPress={() => {
                  if (isDir) void loadDir(ent.relPath || ent.name);
                  else {
                    onPickFile(ent.relPath || ent.name);
                    onClose();
                  }
                }}
                style={[styles.listItemRow, { borderBottomColor: tokens.border }]}
              >
                {isDir ? (
                  <Folder size={16} color={tokens.accentText} />
                ) : (
                  <FileText size={16} color={tokens.textSecondary} />
                )}
                <Text style={[styles.permLabel, styles.flex, { color: tokens.textPrimary }]} numberOfLines={1}>
                  {ent.name}
                </Text>
                {isDir ? <ChevronRight size={15} color={tokens.textSecondary} /> : null}
              </Pressable>
            );
          })
        )}
      </ScrollView>
    </BottomSheet>
  );
}

export function SkillsPickerSheet({
  visible,
  skills,
  selectedSkills,
  tokens,
  copy,
  onToggleSkill,
  onClose,
}: {
  readonly visible: boolean;
  readonly skills: readonly LocalSkillEntry[];
  readonly selectedSkills: readonly string[];
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onToggleSkill: (skillName: string) => void;
  readonly onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (visible) setQuery("");
  }, [visible]);

  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      q
        ? skills.filter((s) => `${s.name} ${s.description || ""} ${s.localizedLabel || ""}`.toLowerCase().includes(q))
        : skills,
    [skills, q]
  );

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker="SKILLS // PICK"
      title={copy.workbench.plusSkills}
      closeLabel={copy.workbench.closePopover}
      maxHeight="80%"
    >
      <View style={styles.searchBarWrap}>
        <View style={[styles.searchInputRow, { backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}>
          <Search size={15} color={tokens.textSecondary} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={copy.workbench.skillSearchPlaceholder}
            placeholderTextColor={tokens.textSecondary}
            autoCapitalize="none"
            style={[styles.searchInput, { color: tokens.textPrimary }]}
          />
        </View>
      </View>
      <ScrollView contentContainerStyle={styles.sheetScroll} keyboardShouldPersistTaps="handled">
        {filtered.map((sk) => {
          const active = selectedSkills.includes(sk.name);
          return (
            <Pressable
              key={sk.name}
              onPress={() => onToggleSkill(sk.name)}
              style={[
                styles.listItemRow,
                {
                  borderBottomColor: tokens.border,
                  backgroundColor: active ? tokens.accentSoftBg : "transparent",
                },
              ]}
            >
              <Sparkles size={15} color={active ? tokens.accentText : tokens.textSecondary} />
              <View style={styles.flex}>
                <View style={styles.engineRowTop}>
                  <Text style={[styles.permLabel, { color: active ? tokens.accentText : tokens.textPrimary }]} numberOfLines={1}>
                    {`/${sk.name}`}
                  </Text>
                  {sk.pinned ? <Pin size={12} color={tokens.accentText} /> : null}
                </View>
                {sk.description ? (
                  <Text style={[styles.hintText, { color: tokens.textSecondary }]} numberOfLines={2}>
                    {sk.description}
                  </Text>
                ) : null}
              </View>
              {active ? <Check size={16} color={tokens.accentText} /> : null}
            </Pressable>
          );
        })}
      </ScrollView>
    </BottomSheet>
  );
}

export function BotShareSheet({
  visible,
  botId,
  tokens,
  copy,
  listShares,
  createShare,
  revokeShare,
  showToast,
  onClose,
}: {
  readonly visible: boolean;
  readonly botId: string;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly listShares: (botId: string) => Promise<{ ok: boolean; shares: readonly BotShareRecord[]; error?: string }>;
  readonly createShare: (botId: string, payload: Readonly<Record<string, unknown>>) => Promise<{ ok: boolean; share?: BotShareRecord; token?: string; error?: string }>;
  readonly revokeShare: (botId: string, shareId: string) => Promise<boolean>;
  readonly showToast: (text: string, tone?: "info" | "ok" | "warn" | "error") => void;
  readonly onClose: () => void;
}) {
  const [shares, setShares] = useState<readonly BotShareRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [onceToken, setOnceToken] = useState("");
  const [label, setLabel] = useState("mobile");
  const [ttlHours, setTtlHours] = useState("168");
  const [riskAccepted, setRiskAccepted] = useState(false);

  const reload = async () => {
    if (!botId) return;
    setLoading(true);
    const res = await listShares(botId);
    setLoading(false);
    if (res.ok) setShares(res.shares);
  };

  useEffect(() => {
    if (!visible) return;
    setOnceToken("");
    setRiskAccepted(false);
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, botId]);

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker="BOT // SHARE"
      title={copy.workbench.rooms.botShareTitle}
      closeLabel={copy.workbench.closePopover}
      footer={
        <Pressable
          disabled={creating}
          onPress={() => {
            if (!riskAccepted) {
              showToast(copy.workbench.rooms.botShareRiskRequired, "warn");
              return;
            }
            const parsedTtl = Number(String(ttlHours).trim());
            const cleanTtl =
              Number.isFinite(parsedTtl) && parsedTtl > 0
                ? Math.max(1, Math.min(720, Math.round(parsedTtl)))
                : 168;
            setCreating(true);
            void createShare(botId, {
              label: label.trim() || "mobile",
              ttlHours: cleanTtl,
              riskAccepted: true,
            }).then((res) => {
              setCreating(false);
              if (res.ok) {
                if (res.token) setOnceToken(res.token);
                showToast(copy.share.createdToast, "ok");
                void reload();
              } else {
                showToast(res.error || copy.workbench.errorGeneric, "error");
              }
            });
          }}
          style={[styles.btnFullPrimary, { backgroundColor: tokens.accent, opacity: creating ? 0.6 : 1 }]}
        >
          <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
            {copy.workbench.rooms.botShareCreateBtn}
          </Text>
        </Pressable>
      }
    >
      <ScrollView contentContainerStyle={styles.sheetScroll} keyboardShouldPersistTaps="handled">
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: tokens.textSecondary }]}>
            {copy.workbench.rooms.botShareLabel}
          </Text>
          <TextInput
            value={label}
            onChangeText={setLabel}
            placeholder={copy.workbench.rooms.botShareLabelPlaceholder}
            placeholderTextColor={tokens.textSecondary}
            style={[styles.cardInputLike, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
          />
          <Text style={[styles.sectionLabel, { color: tokens.textSecondary }]}>
            {copy.workbench.rooms.botShareExpiry}
          </Text>
          <TextInput
            value={ttlHours}
            onChangeText={setTtlHours}
            keyboardType="number-pad"
            placeholder="168"
            placeholderTextColor={tokens.textSecondary}
            style={[styles.cardInputLike, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
          />
          <Pressable
            onPress={() => setRiskAccepted((v) => !v)}
            style={[
              styles.riskAckRow,
              { borderColor: riskAccepted ? tokens.accentBorder : tokens.border, backgroundColor: riskAccepted ? tokens.accentSoftBg : tokens.bgSecondary },
            ]}
          >
            <View
              style={[
                styles.riskBox,
                { borderColor: riskAccepted ? tokens.accentBorder : tokens.textSecondary, backgroundColor: riskAccepted ? tokens.accent : "transparent" },
              ]}
            >
              {riskAccepted ? <Check size={12} color={tokens.accentForeground} strokeWidth={2.6} /> : null}
            </View>
            <Text style={[styles.hintText, styles.flex, { color: tokens.textPrimary }]}>
              {copy.workbench.rooms.botShareRiskAck}
            </Text>
          </Pressable>
        </View>
        {onceToken ? (
          <View style={[styles.onceBox, { borderLeftColor: tokens.accent, backgroundColor: tokens.bgSecondary }]}>
            <Text style={[styles.hintText, { color: tokens.accentText }]}>
              {copy.workbench.rooms.botShareCreatedOnce}
            </Text>
            <Pressable
              onPress={() => {
                void LmcpBridge.copyToClipboard(onceToken);
                showToast(copy.session.copiedText, "ok");
              }}
              style={styles.inlineIconBtn}
            >
              <Copy size={14} color={tokens.textPrimary} />
              <Text style={[styles.permLabel, { color: tokens.textPrimary }]}>{copy.session.copyText}</Text>
            </Pressable>
          </View>
        ) : null}
        {loading ? (
          <ActivityIndicator size="small" color={tokens.accentText} />
        ) : (
          shares.map((sh) => {
            const isRevoked = Boolean(sh.revoked || sh.status === "revoked");
            return (
              <View key={sh.shareId} style={[styles.listItemRow, { borderBottomColor: tokens.border }]}>
                <View style={styles.flex}>
                  <Text style={[styles.permLabel, { color: tokens.textPrimary }]} numberOfLines={1}>
                    {sh.label || sh.shareId}
                  </Text>
                  {isRevoked ? (
                    <Text style={[styles.hintText, { color: tokens.statusError }]}>
                      {copy.workbench.rooms.botShareRevoked}
                    </Text>
                  ) : null}
                </View>
                {!isRevoked ? (
                  <Pressable
                    onPress={() => {
                      void revokeShare(botId, sh.shareId).then((ok) => {
                        if (ok) {
                          showToast(copy.workbench.rooms.botShareRevoked, "ok");
                          void reload();
                        }
                      });
                    }}
                  >
                    <Text style={[styles.hintText, { color: tokens.statusError }]}>
                      {copy.workbench.rooms.botShareRevokeBtn}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })
        )}
      </ScrollView>
    </BottomSheet>
  );
}

export function DraftProjectPickerSheet({
  visible,
  currentCwd,
  projects,
  allowedRoots,
  tempSessionsRoot,
  tokens,
  copy,
  onPick,
  onClose,
}: {
  readonly visible: boolean;
  readonly currentCwd: string;
  readonly projects: readonly { readonly path?: string; readonly rawPath?: string; readonly name?: string }[];
  readonly allowedRoots: readonly string[];
  readonly tempSessionsRoot: string;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onPick: (cwd: string) => void;
  readonly onClose: () => void;
}) {
  const options = useMemo(() => {
    const norm = (s: string) => s.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const seen = new Set<string>();
    const out: Array<{ label: string; path: string }> = [];
    if (tempSessionsRoot) {
      seen.add(norm(tempSessionsRoot));
      out.push({ label: copy.workbench.tempSessionsProject, path: tempSessionsRoot });
    }
    for (const r of allowedRoots) {
      const k = norm(r);
      if (!r.trim() || seen.has(k)) continue;
      seen.add(k);
      out.push({ label: r.split(/[\\/]/).filter(Boolean).pop() || r, path: r });
    }
    for (const p of projects) {
      const pp = String(p.path || p.rawPath || "").trim();
      const k = norm(pp);
      if (!pp || seen.has(k)) continue;
      seen.add(k);
      out.push({ label: p.name || pp.split(/[\\/]/).filter(Boolean).pop() || pp, path: pp });
    }
    return out;
  }, [tempSessionsRoot, allowedRoots, projects, copy.workbench.tempSessionsProject]);

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker="CWD // PICK"
      title={copy.createModal.projectLabel}
      closeLabel={copy.workbench.closePopover}
    >
      <ScrollView contentContainerStyle={styles.sheetScroll}>
        {options.map((opt) => {
          const active = opt.path === currentCwd;
          return (
            <Pressable
              key={opt.path}
              onPress={() => {
                onPick(opt.path);
                onClose();
              }}
              style={[
                styles.listItemRow,
                {
                  borderBottomColor: tokens.border,
                  backgroundColor: active ? tokens.accentSoftBg : "transparent",
                },
              ]}
            >
              <Folder size={16} color={active ? tokens.accentText : tokens.textSecondary} />
              <Text style={[styles.permLabel, styles.flex, { color: active ? tokens.accentText : tokens.textPrimary }]} numberOfLines={1}>
                {opt.label}
              </Text>
              {active ? <Check size={16} color={tokens.accentText} /> : null}
            </Pressable>
          );
        })}
      </ScrollView>
    </BottomSheet>
  );
}

export function LargeFileConfirmSheet({
  visible,
  fileName,
  sizeBytes,
  tokens,
  copy,
  onConfirm,
  onClose,
}: {
  readonly visible: boolean;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}) {
  const mb = (sizeBytes / 1048576).toFixed(1);
  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker="UPLOAD // LARGE"
      title={copy.workbench.plusUploadFile}
      closeLabel={copy.workbench.closePopover}
      footer={
        <View style={styles.footerRow}>
          <Pressable onPress={onClose} style={[styles.btnGhost, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}>
            <Text style={[styles.btnText, { color: tokens.textSecondary }]}>{copy.workbench.filesCancel}</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              onConfirm();
              onClose();
            }}
            style={[styles.btnPrimary, { backgroundColor: tokens.accent }]}
          >
            <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
              {copy.workbench.filesCreateConfirm}
            </Text>
          </Pressable>
        </View>
      }
    >
      <View style={styles.sheetScroll}>
        <View style={styles.engineRowTop}>
          <AlertTriangle size={18} color={tokens.statusWaiting} />
          <Text style={[styles.permLabel, styles.flex, { color: tokens.textPrimary }]} numberOfLines={2}>
            {`${fileName} (${mb} MB)`}
          </Text>
        </View>
        <Text style={[styles.hintText, { color: tokens.textSecondary }]}>
          {copy.workbench.filesLargeHint}
        </Text>
      </View>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  leftAlign: { alignSelf: "flex-start" },
  searchBarWrap: {
    paddingHorizontal: 14,
    paddingTop: 8,
  },
  searchInputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    height: 38,
    paddingHorizontal: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 0,
  },
  sheetScroll: {
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 16,
    gap: 10,
  },
  existingSection: {
    gap: 6,
  },
  sectionBlock: {
    gap: 4,
  },
  sectionLabel: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  keyChipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  keyChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
  },
  keyChipText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  chipBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
  },
  chipBtnText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  envRowBlock: {
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  envRowTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  input: {
    height: 38,
    paddingHorizontal: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  iconAction: {
    width: 34,
    height: 34,
    alignItems: "center",
    justifyContent: "center",
  },
  addRowBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    height: 36,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
  },
  addRowText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  errorText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  hintText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    lineHeight: 18,
  },
  footerRow: {
    flexDirection: "row",
    gap: 8,
  },
  btnGhost: {
    flex: 1,
    height: 40,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  btnPrimary: {
    flex: 2,
    height: 40,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  btnFullPrimary: {
    height: 40,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  btnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  btnPrimaryText: {
    fontSize: 14,
    fontWeight: "700",
  },
  gaugeBlock: {
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 5,
  },
  rowSpacingTop: {
    marginTop: 8,
  },
  gaugeRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  gaugeLabel: {
    fontSize: 14,
    fontWeight: "600",
  },
  gaugeValue: {
    fontSize: 14,
  },
  barTrack: {
    height: 6,
    borderRadius: 2,
    overflow: "hidden",
  },
  barTrackThin: {
    height: 4,
    borderRadius: 2,
    overflow: "hidden",
  },
  barFill: {
    height: "100%",
    borderRadius: 2,
  },
  metaMono: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  engineList: {
    gap: 6,
  },
  engineRow: {
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 5,
  },
  engineRowTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  engineName: {
    fontSize: 14,
  },
  enginePct: {
    fontSize: 14,
  },
  windowList: {
    gap: 5,
    paddingTop: 2,
  },
  windowItem: {
    gap: 3,
  },
  quotaBadgePill: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  quotaBadgeText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  quotaGroupTitle: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
    paddingTop: 2,
  },
  quotaKvRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 2,
  },
  quotaTopActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
  },
  quotaRefreshBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 32,
    paddingHorizontal: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
  },
  quotaRefreshText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  cardInputLike: {
    minHeight: 38,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 14,
  },
  riskAckRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 9,
    padding: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    marginTop: 4,
  },
  riskBox: {
    width: 18,
    height: 18,
    marginTop: 2,
    borderWidth: 1.5,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  logBoxWrap: {
    gap: 6,
  },
  inlineIconBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  logPre: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    padding: 8,
    maxHeight: 320,
  },
  logPreText: {
    fontFamily: "monospace",
    fontSize: DESIGN_METRICS.minFontSizePx,
    lineHeight: 18,
  },
  permRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 8,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  listItemRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 6,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  permLabel: {
    fontSize: 14,
    fontWeight: "600",
  },
  tagPill: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 2,
  },
  tagPillText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "700",
  },
  segRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  segBtn: {
    flexGrow: 1,
    minWidth: 56,
    height: 34,
    paddingHorizontal: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  segText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  onceBox: {
    borderLeftWidth: 2.5,
    padding: 10,
    borderRadius: 3,
    gap: 6,
  },
});
