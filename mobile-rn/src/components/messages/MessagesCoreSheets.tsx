import React, { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  FileText,
  Hash,
  Link2,
  Pin,
  Plus,
  RefreshCw,
  Share2,
  Smartphone,
  Square,
  Trash2,
} from "lucide-react-native";
import {
  DESIGN_METRICS,
  TEMP_SESSION_PROJECT_KEY,
  UNGROUPED_PROJECT_KEY,
  getDeviceOsLabel,
  groupDevicesByOs,
  type BotRecord,
  type DeviceRecord,
  type EngineCatalogEntry,
  type PendingAskQuestion,
  type ProjectGroupSummary,
  type SessionSummary,
  type SessionViewMode,
  type ThemePaletteTokens,
  type UiCopy,
} from "@localmcp/client-core";
import type {
  PendingShareIntake,
  ProjectCatalogEntry,
  SessionShareRecord,
  SessionSharesListResult,
} from "../../state/AppStore";
import { LmcpBridge } from "../../native/bridge";
import { BotAvatar, type BotAvatarAuth } from "../BotAvatar";
import { BottomSheet } from "../BottomSheet";
import { BrandMonoText } from "../BrandMonoText";
import { DeviceOsIcon } from "../DeviceOsIcon";
import { EngineBrandIcon } from "../EngineBrandIcon";

function extractOptionLabel(opt: unknown): string {
  if (typeof opt === "string") return opt;
  if (opt && typeof opt === "object") {
    const rec = opt as Record<string, unknown>;
    return String(rec.label || rec.text || rec.value || rec.id || "");
  }
  return String(opt ?? "");
}

function isMultiSelectQuestion(q: PendingAskQuestion): boolean {
  const rec = q as Record<string, unknown>;
  return Boolean(rec.multiSelect || rec.multiple || rec.allowMultiple || rec.mode === "multi");
}

export function CreateSessionSheet({
  visible,
  onClose,
  initialCwd,
  tokens,
  copy,
  engines,
  projects,
  allowedRoots,
  tempSessionsRoot,
  onCreate,
  showToast,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly initialCwd: string;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly engines: readonly EngineCatalogEntry[];
  readonly projects: readonly ProjectCatalogEntry[];
  readonly allowedRoots: readonly string[];
  readonly tempSessionsRoot: string;
  readonly onCreate: (input: {
    engine: string;
    cwd?: string;
    prompt?: string;
  }) => Promise<{ ok: boolean; sessionId?: string; error?: string }>;
  readonly showToast: (text: string, tone?: "info" | "ok" | "warn" | "error") => void;
}) {
  const availEngines = useMemo(() => engines.filter((e) => e.available !== false), [engines]);
  const [engine, setEngine] = useState("");
  const [cwd, setCwd] = useState("");
  const [prompt, setPrompt] = useState("");
  const [creating, setCreating] = useState(false);

  const projectOptions = useMemo(() => {
    const normPath = (raw: string) => raw.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const seenPaths = new Set<string>();
    const seenLabels = new Set<string>();
    const out: Array<{ key: string; label: string; path: string }> = [];
    if (tempSessionsRoot) {
      seenPaths.add(normPath(tempSessionsRoot));
      out.push({ key: "__temp__", label: copy.workbench.tempSessionsProject, path: tempSessionsRoot });
    }
    for (const root of allowedRoots) {
      const clean = String(root || "").trim();
      const norm = normPath(clean);
      if (!clean || seenPaths.has(norm)) continue;
      seenPaths.add(norm);
      const label = clean.split(/[\\/]/).filter(Boolean).pop() || clean;
      seenLabels.add(label.toLowerCase());
      out.push({
        key: norm,
        label,
        path: clean,
      });
    }
    for (const p of projects) {
      const pPath = String(p.path || p.rawPath || "").trim();
      const norm = normPath(pPath);
      const label = (p.name || pPath.split(/[\\/]/).filter(Boolean).pop() || pPath).trim();
      if (!pPath || seenPaths.has(norm) || (label && seenLabels.has(label.toLowerCase()))) continue;
      seenPaths.add(norm);
      if (label) seenLabels.add(label.toLowerCase());
      out.push({
        key: norm,
        label,
        path: pPath,
      });
    }
    return out;
  }, [projects, allowedRoots, tempSessionsRoot, copy]);

  useEffect(() => {
    if (!visible) return;
    setEngine(availEngines[0]?.engine || engines[0]?.engine || "codex");
    setCwd(initialCwd || projectOptions[0]?.path || "");
    setPrompt("");
  }, [visible, initialCwd, availEngines, engines, projectOptions]);

  const handleSubmit = async () => {
    if (creating) return;
    const chosenEngine = engine || availEngines[0]?.engine || "codex";
    setCreating(true);
    const res = await onCreate({
      engine: chosenEngine,
      ...(cwd ? { cwd } : {}),
      ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
    });
    setCreating(false);
    if (res.ok) {
      onClose();
    } else {
      showToast(res.error || copy.session.createFailed, "error");
    }
  };

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker={copy.createModal.tag}
      title={copy.createModal.title}
      closeLabel={copy.workbench.closePopover}
      maxHeight="86%"
      footer={
        <View style={styles.footerRow}>
          <Pressable
            onPress={onClose}
            style={[styles.btnGhost, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
          >
            <Text style={[styles.btnText, { color: tokens.textSecondary }]}>{copy.createModal.cancel}</Text>
          </Pressable>
          <Pressable
            disabled={creating || availEngines.length === 0}
            onPress={() => void handleSubmit()}
            style={[
              styles.btnPrimary,
              { backgroundColor: tokens.accent, opacity: creating || availEngines.length === 0 ? 0.5 : 1 },
            ]}
          >
            {creating ? (
              <ActivityIndicator size="small" color={tokens.accentForeground} />
            ) : (
              <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>{copy.createModal.submit}</Text>
            )}
          </Pressable>
        </View>
      }
    >
      <ScrollView contentContainerStyle={styles.scrollBody} keyboardShouldPersistTaps="handled">
        <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.createModal.engineLabel}</Text>
        {availEngines.length === 0 ? (
          <Text style={[styles.mutedText, { color: tokens.textSecondary }]}>
            {copy.createModal.noEngineAvailable}
          </Text>
        ) : (
          <View style={styles.chipWrap}>
            {availEngines.map((eng) => {
              const active = engine === eng.engine;
              return (
                <Pressable
                  key={eng.engine}
                  onPress={() => setEngine(eng.engine)}
                  style={[
                    styles.chipIcon,
                    {
                      backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                      borderColor: active ? tokens.accentBorder : tokens.border,
                    },
                  ]}
                >
                  <EngineBrandIcon engine={eng.engine} size={16} monoColor={active ? tokens.accentText : tokens.textSecondary} />
                  <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                    {eng.label || eng.engine}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}

        <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.createModal.projectLabel}</Text>
        <View style={styles.chipWrap}>
          {projectOptions.map((opt) => {
            const active = cwd === opt.path;
            return (
              <Pressable
                key={opt.key}
                onPress={() => setCwd(opt.path)}
                style={[
                  styles.chip,
                  {
                    backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                    borderColor: active ? tokens.accentBorder : tokens.border,
                  },
                ]}
              >
                <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]} numberOfLines={1}>
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.createModal.promptLabel}</Text>
        <TextInput
          value={prompt}
          onChangeText={setPrompt}
          multiline
          placeholder={copy.createModal.promptPlaceholder}
          placeholderTextColor={tokens.textSecondary}
          style={[
            styles.inputMulti,
            { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border },
          ]}
        />
      </ScrollView>
    </BottomSheet>
  );
}

export function FunnelFilterSheet({
  visible,
  onClose,
  tokens,
  copy,
  devices,
  activeDeviceId,
  deviceFilters,
  onToggleDevice,
  onClearDevices,
  onAddDevice,
  engineIds,
  engineCounts,
  engineFilters,
  onToggleEngine,
  onClearEngines,
  projectGroups,
  projectFilters,
  onToggleProject,
  onClearProjects,
  runningOnly,
  onToggleRunningOnly,
  sessionView,
  onChangeView,
  showArchived,
  onToggleArchived,
  archivedCount,
  onCollapseAll,
  onExpandAll,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly devices: readonly DeviceRecord[];
  readonly activeDeviceId: string;
  readonly deviceFilters: readonly string[];
  readonly onToggleDevice: (id: string) => void;
  readonly onClearDevices: () => void;
  readonly onAddDevice: () => void;
  readonly engineIds: readonly string[];
  readonly engineCounts: Readonly<Record<string, number>>;
  readonly engineFilters: readonly string[];
  readonly onToggleEngine: (id: string) => void;
  readonly onClearEngines: () => void;
  readonly projectGroups: readonly ProjectGroupSummary[];
  readonly projectFilters: readonly string[];
  readonly onToggleProject: (key: string) => void;
  readonly onClearProjects: () => void;
  readonly runningOnly: boolean;
  readonly onToggleRunningOnly: (val: boolean) => void;
  readonly sessionView: SessionViewMode;
  readonly onChangeView: (view: SessionViewMode) => void;
  readonly showArchived: boolean;
  readonly onToggleArchived: (val: boolean) => void;
  readonly archivedCount: number;
  readonly onCollapseAll: () => void;
  readonly onExpandAll: () => void;
}) {
  const osGroups = useMemo(() => groupDevicesByOs(devices as unknown as Record<string, unknown>[]), [devices]);

  const labelForProject = (g: ProjectGroupSummary) => {
    if (g.isTempSessions || g.key === TEMP_SESSION_PROJECT_KEY || g.rawPath === TEMP_SESSION_PROJECT_KEY) {
      return copy.workbench.tempSessionsProject;
    }
    if (g.isUngrouped || g.key === UNGROUPED_PROJECT_KEY || g.rawPath === UNGROUPED_PROJECT_KEY) {
      return copy.workbench.ungroupedProject;
    }
    return g.name || g.key;
  };

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      title={copy.workbench.filterToggleLabel}
      closeLabel={copy.workbench.closePopover}
      maxHeight="86%"
      headerRight={
        deviceFilters.length > 0 || engineFilters.length > 0 || projectFilters.length > 0 || runningOnly ? (
          <Pressable
            onPress={() => {
              onClearDevices();
              onClearEngines();
              onClearProjects();
              if (runningOnly) onToggleRunningOnly(false);
            }}
          >
            <Text style={[styles.actionLink, { color: tokens.accentText }]}>{copy.session.clearFilter}</Text>
          </Pressable>
        ) : null
      }
    >
      <ScrollView contentContainerStyle={styles.scrollBody}>
        {/* Devices section grouped by OS */}
        <View style={styles.sectionHeadRow}>
          <Text style={[styles.label, { color: tokens.textSecondary }]}>
            {copy.workbench.peers.deviceFilterLabel}
          </Text>
          <Pressable onPress={() => { onClose(); onAddDevice(); }} style={styles.inlineLinkBtn}>
            <Plus size={14} color={tokens.accentText} />
            <Text style={[styles.actionLink, { color: tokens.accentText }]}>
              {copy.workbench.peers.addDeviceBtn}
            </Text>
          </Pressable>
        </View>
        <View style={styles.chipWrap}>
          <Pressable
            onPress={onClearDevices}
            style={[
              styles.chip,
              {
                backgroundColor: deviceFilters.length === 0 ? tokens.accentSoftBg : tokens.bgSecondary,
                borderColor: deviceFilters.length === 0 ? tokens.accentBorder : tokens.border,
              },
            ]}
          >
            <Text style={[styles.chipText, { color: deviceFilters.length === 0 ? tokens.accentText : tokens.textPrimary }]}>
              {copy.workbench.peers.allDevicesLabel}
            </Text>
          </Pressable>
        </View>
        {osGroups.map((group) => (
          <View key={group.kind} style={styles.osGroup}>
            <Text style={[styles.osGroupTitle, { color: tokens.textSecondary }]}>
              {group.label || getDeviceOsLabel(group.kind)}
            </Text>
            <View style={styles.chipWrap}>
              {group.items.map((devRaw) => {
                const dev = devRaw as unknown as DeviceRecord;
                const devId = String(dev.deviceId || dev.id || "");
                const selected = deviceFilters.includes(devId);
                const isOnline = dev.online !== false || devId === activeDeviceId;
                return (
                  <Pressable
                    key={devId}
                    onPress={() => onToggleDevice(devId)}
                    style={[
                      styles.chipIcon,
                      {
                        backgroundColor: selected ? tokens.accentSoftBg : tokens.bgSecondary,
                        borderColor: selected ? tokens.accentBorder : tokens.border,
                      },
                    ]}
                  >
                    <DeviceOsIcon device={dev as unknown as Record<string, unknown>} size={14} color={selected ? tokens.accentText : tokens.textSecondary} />
                    <View
                      style={[
                        styles.onlineDot,
                        { backgroundColor: isOnline ? tokens.statusRunning : tokens.textSecondary },
                      ]}
                    />
                    <Text style={[styles.chipText, { color: selected ? tokens.accentText : tokens.textPrimary }]} numberOfLines={1}>
                      {dev.alias || dev.name || dev.hostname || devId}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ))}

        {/* Engines multi-select */}
        <View style={[styles.sectionHeadRow, styles.sectionDivider, { borderTopColor: tokens.border }]}>
          <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.createModal.engineLabel}</Text>
          {engineFilters.length > 0 ? (
            <Pressable onPress={onClearEngines}>
              <Text style={[styles.actionLink, { color: tokens.accentText }]}>{copy.session.clearFilter}</Text>
            </Pressable>
          ) : null}
        </View>
        <View style={styles.chipWrap}>
          {engineIds.map((engId) => {
            const active = engineFilters.includes(engId);
            const cnt = engineCounts[engId] || 0;
            const engLabel = (copy.engines as Record<string, string>)[engId] || engId;
            return (
              <Pressable
                key={engId}
                onPress={() => onToggleEngine(engId)}
                style={[
                  styles.chipIcon,
                  {
                    backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                    borderColor: active ? tokens.accentBorder : tokens.border,
                  },
                ]}
              >
                <EngineBrandIcon engine={engId} size={15} monoColor={active ? tokens.accentText : tokens.textSecondary} />
                <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                  {engLabel}
                </Text>
                {cnt > 0 ? (
                  <BrandMonoText weight="medium" style={[styles.countText, { color: tokens.textSecondary }]}>
                    {String(cnt)}
                  </BrandMonoText>
                ) : null}
              </Pressable>
            );
          })}
        </View>

        {/* Projects multi-select */}
        {projectGroups.length > 0 ? (
          <>
            <View style={[styles.sectionHeadRow, styles.sectionDivider, { borderTopColor: tokens.border }]}>
              <Text style={[styles.label, { color: tokens.textSecondary }]}>
                {copy.session.projectFilterLabel}
              </Text>
              {projectFilters.length > 0 ? (
                <Pressable onPress={onClearProjects}>
                  <Text style={[styles.actionLink, { color: tokens.accentText }]}>{copy.session.clearFilter}</Text>
                </Pressable>
              ) : null}
            </View>
            <View style={styles.chipWrap}>
              {projectGroups.slice(0, 24).map((g) => {
                const active = projectFilters.includes(g.key);
                return (
                  <Pressable
                    key={g.key}
                    onPress={() => onToggleProject(g.key)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                        borderColor: active ? tokens.accentBorder : tokens.border,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]} numberOfLines={1}>
                      {labelForProject(g)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </>
        ) : null}

        {/* Running-only, View mode, Archived, Collapse/Expand */}
        <View style={[styles.toggleRow, styles.sectionDivider, { borderTopColor: tokens.border }]}>
          <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>{copy.nav.runningOnly}</Text>
          <Switch
            value={runningOnly}
            onValueChange={onToggleRunningOnly}
            trackColor={{ false: tokens.border, true: tokens.accent }}
          />
        </View>

        <View style={styles.viewSwitchRow}>
          <Pressable
            onPress={() => onChangeView("projects")}
            style={[
              styles.segBtn,
              {
                backgroundColor: sessionView === "projects" ? tokens.accentSoftBg : tokens.bgSecondary,
                borderColor: sessionView === "projects" ? tokens.accentBorder : tokens.border,
              },
            ]}
          >
            <Text style={[styles.chipText, { color: sessionView === "projects" ? tokens.accentText : tokens.textPrimary }]}>
              {copy.workbench.viewByProject}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => onChangeView("recent")}
            style={[
              styles.segBtn,
              {
                backgroundColor: sessionView === "recent" ? tokens.accentSoftBg : tokens.bgSecondary,
                borderColor: sessionView === "recent" ? tokens.accentBorder : tokens.border,
              },
            ]}
          >
            <Text style={[styles.chipText, { color: sessionView === "recent" ? tokens.accentText : tokens.textPrimary }]}>
              {copy.workbench.viewByRecent}
            </Text>
          </Pressable>
        </View>

        {sessionView === "projects" ? (
          <View style={styles.viewSwitchRow}>
            <Pressable
              onPress={onCollapseAll}
              style={[styles.segBtn, { backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
            >
              <Text style={[styles.chipText, { color: tokens.textPrimary }]}>
                {copy.workbench.collapseAllProjects}
              </Text>
            </Pressable>
            <Pressable
              onPress={onExpandAll}
              style={[styles.segBtn, { backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
            >
              <Text style={[styles.chipText, { color: tokens.textPrimary }]}>
                {copy.workbench.expandAllProjects}
              </Text>
            </Pressable>
          </View>
        ) : null}

        <Pressable
          onPress={() => {
            onToggleArchived(!showArchived);
            onClose();
          }}
          style={[styles.toggleRow, styles.sectionDivider, { borderTopColor: tokens.border }]}
        >
          <View style={styles.inlineLinkBtn}>
            <Archive size={16} color={showArchived ? tokens.accentText : tokens.textSecondary} />
            <Text style={[styles.rowTitle, { color: showArchived ? tokens.accentText : tokens.textPrimary }]}>
              {showArchived
                ? copy.session.archivedBack
                : copy.session.archivedToggle.replace("{n}", String(archivedCount))}
            </Text>
          </View>
        </Pressable>
      </ScrollView>
    </BottomSheet>
  );
}

export function PendingQuestionsSheet({
  visible,
  onClose,
  tokens,
  copy,
  pendingQuestions,
  waitingSessions,
  onAnswer,
  onDismiss,
  onRespondPermission,
  onReplySessionQuestion,
  onOpenSession,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly pendingQuestions: readonly PendingAskQuestion[];
  readonly waitingSessions: readonly SessionSummary[];
  readonly onAnswer: (
    questionId: string,
    payload: string | { readonly freeText?: string; readonly selectedOptions?: readonly string[] }
  ) => Promise<boolean>;
  readonly onDismiss: (questionId: string) => Promise<boolean>;
  readonly onRespondPermission: (
    sessionId: string,
    payload: Readonly<Record<string, unknown>>,
    deviceId?: string
  ) => Promise<boolean>;
  readonly onReplySessionQuestion: (
    session: SessionSummary,
    input: {
      readonly answers: readonly {
        readonly questionId: string;
        readonly question: string;
        readonly options: readonly { readonly id: string; readonly text: string }[];
        readonly isMultiSelect: boolean;
        readonly selectedOptionIds: readonly string[];
        readonly selectedLabels: readonly string[];
        readonly writeIn: string;
      }[];
      readonly verifyText?: string;
    }
  ) => Promise<boolean>;
  readonly onOpenSession: (sessionId: string, deviceId?: string) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>({});
  const [denyDrafts, setDenyDrafts] = useState<Record<string, string>>({});

  const toggleOpt = (qid: string, key: string, multi: boolean) => {
    setSelectedMap((prev) => {
      const cur = prev[qid] || [];
      if (!multi) {
        return { ...prev, [qid]: cur.includes(key) ? [] : [key] };
      }
      return { ...prev, [qid]: cur.includes(key) ? cur.filter((x) => x !== key) : [...cur, key] };
    });
  };

  const permSessions = waitingSessions.filter((s) => Boolean(s.pendingPermission));
  const askSessions = waitingSessions.filter((s) => Boolean(s.pendingQuestion) && !s.pendingPermission);
  const plainWaitingSessions = waitingSessions.filter((s) => !s.pendingPermission && !s.pendingQuestion);

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker={copy.workbench.rooms.askInboxTag}
      title={copy.session.waitingUserInput}
      closeLabel={copy.workbench.closePopover}
      maxHeight="86%"
    >
      <ScrollView contentContainerStyle={styles.scrollBody} keyboardShouldPersistTaps="handled">
        {permSessions.map((sess) => {
          const perm = sess.pendingPermission as Record<string, unknown>;
          const isAg = perm.engine === "antigravity";
          const rawOpts = Array.isArray(perm.options) ? (perm.options as Record<string, unknown>[]) : [];
          const denyText = (denyDrafts[sess.id] || "").trim();
          const basePayload: Record<string, unknown> = {
            taskId: String((sess as unknown as Record<string, unknown>).activeTaskId || perm.taskId || ""),
            requestId: String(perm.requestId || perm.id || ""),
            interactionType: String(perm.interactionType || ""),
            trajectoryId: String(perm.trajectoryId || ""),
            stepIndex: perm.stepIndex,
            absolutePathUri: String(perm.absolutePathUri || ""),
            proposedCommandLine: String(perm.proposedCommandLine || ""),
          };
          const permTitle = String(perm.title || perm.toolName || copy.session.permissionTitle);
          const permDesc = String(perm.command || perm.description || "");
          return (
            <View key={`perm_${sess.id}`} style={[styles.pendingCard, { borderLeftColor: tokens.statusWaiting, backgroundColor: tokens.bgSecondary }]}>
              <Text style={[styles.rowTitle, { color: tokens.textPrimary }]} numberOfLines={2}>
                {permTitle}
              </Text>
              {permDesc ? (
                <Text style={[styles.mutedText, { color: tokens.textSecondary }]} numberOfLines={3}>
                  {permDesc}
                </Text>
              ) : null}
              {perm.allowDenyInstruction ? (
                <TextInput
                  value={denyDrafts[sess.id] || ""}
                  onChangeText={(val) => setDenyDrafts((prev) => ({ ...prev, [sess.id]: val }))}
                  placeholder={copy.session.agDenyPlaceholder}
                  placeholderTextColor={tokens.textSecondary}
                  style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgPanel, borderColor: tokens.border }]}
                />
              ) : null}
              <View style={styles.chipWrap}>
                {rawOpts.length > 0 ? (
                  rawOpts.map((opt, idx) => {
                    const kind = String(opt.kind || "");
                    const isAllow = typeof opt.allow === "boolean" ? opt.allow : kind.startsWith("allow");
                    const isReject = kind.startsWith("reject") || opt.allow === false;
                    const optionId = String(opt.optionId || opt.id || `opt_${idx}`);
                    const labelKey = typeof opt.labelKey === "string" ? opt.labelKey : "";
                    const labelVal = labelKey ? (copy.session as unknown as Record<string, unknown>)[labelKey] : "";
                    const label = (typeof labelVal === "string" && labelVal) || String(opt.name || opt.label || optionId);
                    return (
                      <Pressable
                        key={optionId}
                        onPress={() => {
                          void onRespondPermission(
                            sess.id,
                            {
                              ...basePayload,
                              optionId,
                              ...(typeof opt.allow === "boolean" ? { allow: opt.allow } : {}),
                              ...(opt.scope ? { scope: String(opt.scope) } : {}),
                              cancelled: false,
                              ...(opt.allow === false && denyText ? { userDenyInstruction: denyText } : {}),
                            },
                            sess.sourceDeviceId
                          );
                        }}
                        style={
                          isAllow
                            ? [styles.btnSmallPrimary, { backgroundColor: tokens.accent }]
                            : [styles.btnSmallGhost, { borderColor: isReject ? tokens.statusError : tokens.border }]
                        }
                      >
                        <Text
                          style={
                            isAllow
                              ? [styles.btnSmallPrimaryText, { color: tokens.accentForeground }]
                              : [styles.btnSmallText, { color: isReject ? tokens.statusError : tokens.textPrimary }]
                          }
                        >
                          {label}
                        </Text>
                      </Pressable>
                    );
                  })
                ) : (
                  <>
                    <Pressable
                      onPress={() => {
                        void onRespondPermission(
                          sess.id,
                          { ...basePayload, optionId: "allow_once", allow: true, scope: "once", cancelled: false },
                          sess.sourceDeviceId
                        );
                      }}
                      style={[styles.btnSmallPrimary, { backgroundColor: tokens.accent }]}
                    >
                      <Text style={[styles.btnSmallPrimaryText, { color: tokens.accentForeground }]}>
                        {copy.session.agAllowOnce}
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={() => {
                        void onRespondPermission(
                          sess.id,
                          { ...basePayload, optionId: "allow_session", allow: true, scope: "session", cancelled: false },
                          sess.sourceDeviceId
                        );
                      }}
                      style={[styles.btnSmallGhost, { borderColor: tokens.accentBorder, backgroundColor: tokens.accentSoftBg }]}
                    >
                      <Text style={[styles.btnSmallText, { color: tokens.accentText }]}>
                        {copy.session.agAllowConversation}
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={() => {
                        void onRespondPermission(
                          sess.id,
                          {
                            ...basePayload,
                            optionId: "deny",
                            allow: false,
                            scope: "once",
                            cancelled: false,
                            ...(denyText ? { userDenyInstruction: denyText } : {}),
                          },
                          sess.sourceDeviceId
                        );
                      }}
                      style={[styles.btnSmallGhost, { borderColor: tokens.statusError }]}
                    >
                      <Text style={[styles.btnSmallText, { color: tokens.statusError }]}>
                        {copy.session.agDeny}
                      </Text>
                    </Pressable>
                  </>
                )}
                {!isAg && perm.remoteReplySupported !== false ? (
                  <Pressable
                    onPress={() => {
                      void onRespondPermission(
                        sess.id,
                        { ...basePayload, optionId: "", cancelled: true },
                        sess.sourceDeviceId
                      );
                    }}
                    style={[styles.btnSmallGhost, { borderColor: tokens.border }]}
                  >
                    <Text style={[styles.btnSmallText, { color: tokens.textSecondary }]}>
                      {copy.session.permissionCancel}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          );
        })}

        {pendingQuestions.map((q) => {
          const qRec = q as Record<string, unknown>;
          const qid = String(q.id || q.stepId || "");
          const titleText = String(qRec.title || q.question || "");
          const contextText = String(qRec.contextSummary || "");
          const multi = isMultiSelectQuestion(q);
          const opts = Array.isArray(q.options) ? q.options.map(extractOptionLabel).filter(Boolean) : [];
          const chosen = selectedMap[qid] || [];
          const textDraft = drafts[qid] || "";
          return (
            <View key={qid} style={[styles.pendingCard, { borderLeftColor: tokens.accent, backgroundColor: tokens.bgSecondary }]}>
              <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>{titleText}</Text>
              {contextText ? (
                <Text style={[styles.mutedText, { color: tokens.textSecondary }]} numberOfLines={3}>
                  {contextText}
                </Text>
              ) : null}
              {opts.length > 0 ? (
                <>
                  <Text style={[styles.osGroupTitle, { color: tokens.textSecondary }]}>
                    {multi ? copy.session.askMultiHint : copy.session.askSingleHint}
                  </Text>
                  <View style={styles.chipWrap}>
                    {opts.map((optLabel) => {
                      const active = chosen.includes(optLabel);
                      return (
                        <Pressable
                          key={optLabel}
                          onPress={() => toggleOpt(qid, optLabel, multi)}
                          style={[
                            styles.chip,
                            {
                              backgroundColor: active ? tokens.accentSoftBg : tokens.bgPanel,
                              borderColor: active ? tokens.accentBorder : tokens.border,
                            },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                            {optLabel}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </>
              ) : null}
              <TextInput
                value={textDraft}
                onChangeText={(val) => setDrafts((prev) => ({ ...prev, [qid]: val }))}
                placeholder={copy.workbench.rooms.askFreeTextPlaceholder}
                placeholderTextColor={tokens.textSecondary}
                style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgPanel, borderColor: tokens.border }]}
              />
              <View style={styles.footerRow}>
                <Pressable
                  onPress={() => void onDismiss(qid)}
                  style={[styles.btnGhost, { borderColor: tokens.border }]}
                >
                  <Text style={[styles.btnText, { color: tokens.textSecondary }]}>
                    {copy.workbench.rooms.askDismissBtn}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={!textDraft.trim() && chosen.length === 0}
                  onPress={() => {
                    void onAnswer(qid, { selectedOptions: chosen, freeText: textDraft.trim() }).then((ok) => {
                      if (ok) {
                        setDrafts((prev) => ({ ...prev, [qid]: "" }));
                        setSelectedMap((prev) => ({ ...prev, [qid]: [] }));
                      }
                    });
                  }}
                  style={[
                    styles.btnPrimary,
                    { backgroundColor: tokens.accent, opacity: !textDraft.trim() && chosen.length === 0 ? 0.5 : 1 },
                  ]}
                >
                  <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
                    {copy.workbench.rooms.askSubmitBtn}
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        })}

        {askSessions.map((sess) => {
          const pq = (sess.pendingQuestion || {}) as Record<string, unknown>;
          const rawQs = Array.isArray(pq.questions)
            ? (pq.questions as Record<string, unknown>[])
            : [
                {
                  id: String(pq.id || pq.requestId || sess.id),
                  question: String(pq.title || pq.question || sess.title || copy.session.askCardTitle),
                  multiSelect: Boolean(pq.multiSelect),
                  options: Array.isArray(pq.options) ? pq.options : [],
                },
              ];
          const isVerify = Boolean(pq.resultVerification);
          const verifyKey = `verify:${sess.id}`;
          const verifyDraft = drafts[verifyKey] || "";
          const canSubmit = isVerify
            ? Boolean(verifyDraft.trim())
            : rawQs.some((qObj, qIdx) => {
                const key = `sess:${sess.id}:${qIdx}`;
                return (selectedMap[key] || []).length > 0 || Boolean((drafts[key] || "").trim());
              });
          return (
            <View key={`ask_${sess.id}`} style={[styles.pendingCard, { borderLeftColor: tokens.accent, backgroundColor: tokens.bgSecondary }]}>
              <Pressable
                onPress={() => {
                  onClose();
                  onOpenSession(sess.id, sess.sourceDeviceId);
                }}
                style={styles.sectionHeadRow}
              >
                <View style={styles.inlineLinkBtn}>
                  <EngineBrandIcon engine={sess.engine} size={16} monoColor={tokens.textSecondary} />
                  <Text style={[styles.osGroupTitle, { color: tokens.textSecondary }]} numberOfLines={1}>
                    {sess.title || copy.session.untitled}
                  </Text>
                </View>
                <ChevronRight size={15} color={tokens.textSecondary} />
              </Pressable>
              {isVerify ? (
                <>
                  <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>
                    {String(pq.title || pq.question || copy.session.verifyResultQuestion)}
                  </Text>
                  <TextInput
                    value={verifyDraft}
                    onChangeText={(val) => setDrafts((prev) => ({ ...prev, [verifyKey]: val }))}
                    placeholder={copy.workbench.rooms.askFreeTextPlaceholder}
                    placeholderTextColor={tokens.textSecondary}
                    style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgPanel, borderColor: tokens.border }]}
                  />
                </>
              ) : (
                rawQs.map((qObj, qIdx) => {
                  const qKey = `sess:${sess.id}:${qIdx}`;
                  const multi = Boolean(qObj.multiSelect || qObj.multiple);
                  const rawOpts = Array.isArray(qObj.options) ? qObj.options : [];
                  const chosen = selectedMap[qKey] || [];
                  const writeIn = drafts[qKey] || "";
                  return (
                    <View key={qKey} style={styles.askSubBlock}>
                      <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>
                        {String(qObj.question || qObj.title || "")}
                      </Text>
                      {rawOpts.length > 0 ? (
                        <>
                          <Text style={[styles.osGroupTitle, { color: tokens.textSecondary }]}>
                            {multi ? copy.session.askMultiHint : copy.session.askSingleHint}
                          </Text>
                          <View style={styles.chipWrap}>
                            {rawOpts.map((opt, oIdx) => {
                              const optId =
                                opt && typeof opt === "object" && (opt as Record<string, unknown>).id !== undefined
                                  ? String((opt as Record<string, unknown>).id)
                                  : String(oIdx);
                              const optLabel = extractOptionLabel(opt);
                              const active = chosen.includes(optId);
                              return (
                                <Pressable
                                  key={optId}
                                  onPress={() => toggleOpt(qKey, optId, multi)}
                                  style={[
                                    styles.chip,
                                    {
                                      backgroundColor: active ? tokens.accentSoftBg : tokens.bgPanel,
                                      borderColor: active ? tokens.accentBorder : tokens.border,
                                    },
                                  ]}
                                >
                                  <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                                    {optLabel}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        </>
                      ) : null}
                      <TextInput
                        value={writeIn}
                        onChangeText={(val) => setDrafts((prev) => ({ ...prev, [qKey]: val }))}
                        placeholder={copy.workbench.rooms.askFreeTextPlaceholder}
                        placeholderTextColor={tokens.textSecondary}
                        style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgPanel, borderColor: tokens.border }]}
                      />
                    </View>
                  );
                })
              )}
              <Pressable
                disabled={!canSubmit}
                onPress={() => {
                  const answers = rawQs.map((qObj, qIdx) => {
                    const qKey = `sess:${sess.id}:${qIdx}`;
                    const rawOpts = Array.isArray(qObj.options) ? qObj.options : [];
                    const mappedOpts = rawOpts.map((opt, oIdx) => ({
                      id:
                        opt && typeof opt === "object" && (opt as Record<string, unknown>).id !== undefined
                          ? String((opt as Record<string, unknown>).id)
                          : String(oIdx),
                      text: extractOptionLabel(opt),
                    }));
                    const chosenIds = selectedMap[qKey] || [];
                    const chosenLabels = mappedOpts.filter((o) => chosenIds.includes(o.id)).map((o) => o.text);
                    return {
                      questionId: String(qObj.id || `q_${qIdx}`),
                      question: String(qObj.question || qObj.title || ""),
                      options: mappedOpts,
                      isMultiSelect: Boolean(qObj.multiSelect || qObj.multiple),
                      selectedOptionIds: chosenIds,
                      selectedLabels: chosenLabels,
                      writeIn: (drafts[qKey] || "").trim(),
                    };
                  });
                  void onReplySessionQuestion(sess, { answers, verifyText: verifyDraft.trim() }).then((ok) => {
                    if (ok) {
                      setDrafts((prev) => {
                        const next = { ...prev, [verifyKey]: "" };
                        rawQs.forEach((_q, qIdx) => {
                          next[`sess:${sess.id}:${qIdx}`] = "";
                        });
                        return next;
                      });
                      setSelectedMap((prev) => {
                        const next = { ...prev };
                        rawQs.forEach((_q, qIdx) => {
                          next[`sess:${sess.id}:${qIdx}`] = [];
                        });
                        return next;
                      });
                    }
                  });
                }}
                style={[styles.btnFullPrimary, { backgroundColor: tokens.accent, opacity: canSubmit ? 1 : 0.5 }]}
              >
                <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
                  {isVerify ? copy.session.verifyResultSend : copy.session.askSendReply}
                </Text>
              </Pressable>
            </View>
          );
        })}

        {plainWaitingSessions.map((s) => (
          <Pressable
            key={s.id}
            onPress={() => {
              onClose();
              onOpenSession(s.id, s.sourceDeviceId);
            }}
            style={[styles.listRow, { borderBottomColor: tokens.border }]}
          >
            <EngineBrandIcon engine={s.engine} size={18} monoColor={tokens.textSecondary} />
            <Text style={[styles.rowTitle, styles.flex, { color: tokens.textPrimary }]} numberOfLines={1}>
              {s.title || copy.session.untitled}
            </Text>
            <ChevronRight size={16} color={tokens.textSecondary} />
          </Pressable>
        ))}

        {pendingQuestions.length === 0 && waitingSessions.length === 0 ? (
          <Text style={[styles.mutedText, { color: tokens.textSecondary }]}>
            {copy.workbench.rooms.askInboxEmpty}
          </Text>
        ) : null}
      </ScrollView>
    </BottomSheet>
  );
}

export function SessionActionSheet({
  visible,
  onClose,
  session,
  origin,
  tokens,
  copy,
  onPin,
  onRename,
  onShare,
  onStop,
  onArchive,
  showToast,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly session: SessionSummary | null;
  readonly origin: string;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onPin: (sessionId: string, scope: "" | "global" | "project") => void;
  readonly onRename: (session: SessionSummary) => void;
  readonly onShare: (session: SessionSummary) => void;
  readonly onStop: (sessionId: string) => void;
  readonly onArchive: (sessionId: string, archived: boolean) => void;
  readonly showToast: (text: string, tone?: "info" | "ok" | "warn" | "error") => void;
}) {
  const [copyExpanded, setCopyExpanded] = useState(false);

  useEffect(() => {
    if (visible) setCopyExpanded(false);
  }, [visible, session?.id]);

  if (!session) return null;

  const pinScope = session.pinned ? (session.pinScope === "project" ? "project" : "global") : "";
  const isRunning = session.status === "running";
  const webLink = origin
    ? `${origin.replace(/\/+$/, "")}/remote/chat?session=${encodeURIComponent(session.id)}`
    : session.id;
  const deepLink = `localmcp://session/${encodeURIComponent(session.id)}`;

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      title={session.title || copy.session.untitled}
      closeLabel={copy.workbench.closePopover}
    >
      <View style={styles.actionList}>
        <Pressable
          onPress={() => {
            onClose();
            onPin(session.id, pinScope === "global" ? "" : "global");
          }}
          style={[styles.menuRow, { borderBottomColor: tokens.border }]}
        >
          <Pin size={16} color={pinScope === "global" ? tokens.accentText : tokens.textPrimary} />
          <Text style={[styles.menuText, { color: tokens.textPrimary }]}>
            {pinScope === "global"
              ? copy.session.unpinGlobal
              : pinScope === "project"
                ? copy.session.switchToGlobalPin
                : copy.session.pinGlobal}
          </Text>
        </Pressable>

        <Pressable
          onPress={() => {
            onClose();
            onPin(session.id, pinScope === "project" ? "" : "project");
          }}
          style={[styles.menuRow, { borderBottomColor: tokens.border }]}
        >
          <Pin size={16} color={pinScope === "project" ? tokens.accentText : tokens.textSecondary} />
          <Text style={[styles.menuText, { color: tokens.textPrimary }]}>
            {pinScope === "project"
              ? copy.session.unpinProject
              : pinScope === "global"
                ? copy.session.switchToProjectPin
                : copy.session.pinProject}
          </Text>
        </Pressable>

        <Pressable
          onPress={() => {
            onClose();
            onRename(session);
          }}
          style={[styles.menuRow, { borderBottomColor: tokens.border }]}
        >
          <Edit3 size={16} color={tokens.textPrimary} />
          <Text style={[styles.menuText, { color: tokens.textPrimary }]}>{copy.session.rename}</Text>
        </Pressable>

        <Pressable
          onPress={() => {
            onClose();
            onShare(session);
          }}
          style={[styles.menuRow, { borderBottomColor: tokens.border }]}
        >
          <Share2 size={16} color={tokens.accentText} />
          <Text style={[styles.menuText, { color: tokens.textPrimary }]}>{copy.share.btn}</Text>
        </Pressable>

        {isRunning ? (
          <Pressable
            onPress={() => {
              onClose();
              onStop(session.id);
            }}
            style={[styles.menuRow, { borderBottomColor: tokens.border }]}
          >
            <Square size={15} color={tokens.statusError} />
            <Text style={[styles.menuText, { color: tokens.statusError }]}>{copy.session.stop}</Text>
          </Pressable>
        ) : null}

        <Pressable
          onPress={() => setCopyExpanded((v) => !v)}
          style={[styles.menuRow, { borderBottomColor: tokens.border }]}
        >
          <Copy size={16} color={tokens.textPrimary} />
          <Text style={[styles.menuText, styles.flex, { color: tokens.textPrimary }]}>
            {copy.session.copyMenu}
          </Text>
          {copyExpanded ? (
            <ChevronDown size={15} color={tokens.textSecondary} />
          ) : (
            <ChevronRight size={15} color={tokens.textSecondary} />
          )}
        </Pressable>

        {copyExpanded ? (
          <View style={[styles.submenuBox, { backgroundColor: tokens.bgSecondary }]}>
            <Pressable
              onPress={() => {
                onClose();
                void LmcpBridge.copyToClipboard(session.title || copy.session.untitled);
                showToast(copy.session.titleCopied, "ok");
              }}
              style={[styles.submenuRow, { borderBottomColor: tokens.border }]}
            >
              <FileText size={14} color={tokens.textSecondary} />
              <Text style={[styles.submenuText, { color: tokens.textPrimary }]}>{copy.session.copyTitle}</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                onClose();
                void LmcpBridge.copyToClipboard(session.id);
                showToast(copy.session.sessionIdCopied, "ok");
              }}
              style={[styles.submenuRow, { borderBottomColor: tokens.border }]}
            >
              <Hash size={14} color={tokens.textSecondary} />
              <Text style={[styles.submenuText, { color: tokens.textPrimary }]}>{copy.session.copySessionId}</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                onClose();
                void LmcpBridge.copyToClipboard(webLink);
                showToast(copy.session.webLinkCopied, "ok");
              }}
              style={[styles.submenuRow, { borderBottomColor: tokens.border }]}
            >
              <Link2 size={14} color={tokens.textSecondary} />
              <Text style={[styles.submenuText, { color: tokens.textPrimary }]}>{copy.session.copyWebLink}</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                onClose();
                void LmcpBridge.copyToClipboard(deepLink);
                showToast(copy.session.deepLinkCopied, "ok");
              }}
              style={styles.submenuRowLast}
            >
              <Smartphone size={14} color={tokens.textSecondary} />
              <Text style={[styles.submenuText, { color: tokens.textPrimary }]}>{copy.session.copyDeepLink}</Text>
            </Pressable>
          </View>
        ) : null}

        <Pressable
          onPress={() => {
            onClose();
            onArchive(session.id, !session.archived);
          }}
          style={styles.menuRowLast}
        >
          <Archive size={16} color={tokens.textSecondary} />
          <Text style={[styles.menuText, { color: tokens.textPrimary }]}>
            {session.archived ? copy.session.unarchive : copy.session.archive}
          </Text>
        </Pressable>
      </View>
    </BottomSheet>
  );
}

export function RenameSessionSheet({
  visible,
  onClose,
  session,
  tokens,
  copy,
  onRename,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly session: SessionSummary | null;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onRename: (sessionId: string, title: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (visible && session) setText(session.title || "");
  }, [visible, session]);

  if (!session) return null;

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      title={copy.session.rename}
      closeLabel={copy.workbench.closePopover}
      footer={
        <View style={styles.footerRow}>
          <Pressable
            onPress={onClose}
            style={[styles.btnGhost, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
          >
            <Text style={[styles.btnText, { color: tokens.textSecondary }]}>{copy.session.renameCancel}</Text>
          </Pressable>
          <Pressable
            disabled={saving || !text.trim()}
            onPress={() => {
              setSaving(true);
              void onRename(session.id, text.trim()).then((ok) => {
                setSaving(false);
                if (ok) onClose();
              });
            }}
            style={[styles.btnPrimary, { backgroundColor: tokens.accent, opacity: saving || !text.trim() ? 0.5 : 1 }]}
          >
            <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>{copy.session.renameSave}</Text>
          </Pressable>
        </View>
      }
    >
      <View style={styles.scrollBody}>
        <TextInput
          value={text}
          onChangeText={setText}
          autoFocus
          placeholder={copy.session.renamePlaceholder}
          placeholderTextColor={tokens.textSecondary}
          style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
        />
      </View>
    </BottomSheet>
  );
}

export function ShareSessionSheet({
  visible,
  onClose,
  session,
  origin,
  auth,
  tokens,
  copy,
  listShares,
  createShare,
  refreshShare,
  revokeShare,
  showToast,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly session: SessionSummary | null;
  readonly origin: string;
  readonly auth: BotAvatarAuth | null;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly listShares: (sessionId: string, deviceId?: string) => Promise<SessionSharesListResult>;
  readonly createShare: (
    payload: {
      sessionId: string;
      mode: "snapshot" | "live";
      ttlKey: string;
      allowDownload: boolean;
    },
    deviceId?: string
  ) => Promise<{ ok: boolean; share?: SessionShareRecord; error?: string }>;
  readonly refreshShare: (
    shareId: string,
    sessionId: string,
    deviceId?: string
  ) => Promise<{ ok: boolean; share?: SessionShareRecord; error?: string }>;
  readonly revokeShare: (shareId: string, deviceId?: string) => Promise<boolean>;
  readonly showToast: (text: string, tone?: "info" | "ok" | "warn" | "error") => void;
}) {
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [shares, setShares] = useState<readonly SessionShareRecord[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [mode, setMode] = useState<"snapshot" | "live">("snapshot");
  const [ttlKey, setTtlKey] = useState("7d");
  const [allowDownload, setAllowDownload] = useState(false);

  const ttlOptions = useMemo(
    () => [
      { key: "3d", label: copy.share.ttl3d },
      { key: "7d", label: copy.share.ttl7d },
      { key: "30d", label: copy.share.ttl30d },
      { key: "never", label: copy.share.ttlNever },
    ],
    [copy]
  );

  const reload = async (sid: string, did?: string) => {
    setLoading(true);
    setLoadError("");
    const res = await listShares(sid, did);
    setLoading(false);
    if (!res.ok) {
      setLoadError(res.error || copy.share.loadFailed);
      return;
    }
    setEnabled(res.enabled);
    setShares(res.shares);
  };

  useEffect(() => {
    if (!visible || !session) return;
    void reload(session.id, session.sourceDeviceId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, session?.id]);

  if (!session) return null;

  const resolveShareUrl = (rec: SessionShareRecord): string => {
    if (rec.url) return rec.url;
    const p = rec.path || `/s/${rec.shareId}`;
    return origin ? `${origin.replace(/\/+$/, "")}${p.startsWith("/") ? p : `/${p}`}` : p;
  };

  const handleExportHtml = () => {
    if (exporting || !origin) return;
    setExporting(true);
    const active = shares[0];
    const query = active
      ? `shareId=${encodeURIComponent(active.shareId)}`
      : `sessionId=${encodeURIComponent(session.id)}`;
    const exportUrl = `${origin.replace(/\/+$/, "")}/api/ui/shares/export?${query}`;
    const fname = `localmcp-${(session.id || "session").replace(/[^a-zA-Z0-9_-]/g, "_")}.html`;
    void LmcpBridge.downloadToDownloads(
      exportUrl,
      fname,
      auth?.bearer || "",
      auth?.peer || "",
      auth?.deviceId || "",
      origin
    ).then((ok) => {
      setExporting(false);
      showToast(ok ? copy.share.exportHtmlBtn : copy.workbench.errorGeneric, ok ? "ok" : "error");
    });
  };

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker={copy.share.modalKicker}
      title={copy.share.modalTitle}
      closeLabel={copy.workbench.closePopover}
      maxHeight="86%"
      footer={
        <View style={styles.footerRow}>
          <Pressable
            disabled={exporting || !origin}
            onPress={handleExportHtml}
            style={[styles.btnGhost, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary, opacity: exporting || !origin ? 0.5 : 1 }]}
          >
            <Download size={14} color={tokens.textPrimary} />
            <Text style={[styles.btnText, { color: tokens.textPrimary }]} numberOfLines={1}>
              {copy.share.exportHtmlBtn}
            </Text>
          </Pressable>
          <Pressable
            disabled={creating || !enabled}
            onPress={() => {
              setCreating(true);
              void createShare({ sessionId: session.id, mode, ttlKey, allowDownload }, session.sourceDeviceId).then((res) => {
                setCreating(false);
                if (res.ok && res.share) {
                  setShares((prev) => [res.share!, ...prev.filter((s) => s.shareId !== res.share!.shareId)]);
                  showToast(copy.share.createdToast, "ok");
                } else {
                  showToast(res.error || copy.share.loadFailed, "error");
                }
              });
            }}
            style={[styles.btnPrimary, { backgroundColor: tokens.accent, opacity: creating || !enabled ? 0.55 : 1 }]}
          >
            {creating ? (
              <ActivityIndicator size="small" color={tokens.accentForeground} />
            ) : (
              <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]} numberOfLines={1}>
                {copy.share.createBtn}
              </Text>
            )}
          </Pressable>
        </View>
      }
    >
      <ScrollView contentContainerStyle={styles.scrollBody}>
        {!enabled ? (
          <Text style={[styles.mutedText, { color: tokens.statusWaiting }]}>{copy.share.disabledHint}</Text>
        ) : null}

        <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.share.modeLabel}</Text>
        <View style={styles.viewSwitchRow}>
          <Pressable
            onPress={() => setMode("snapshot")}
            style={[
              styles.segBtn,
              {
                backgroundColor: mode === "snapshot" ? tokens.accent : tokens.bgSecondary,
                borderColor: mode === "snapshot" ? tokens.accent : tokens.border,
              },
            ]}
          >
            <Text style={[styles.chipText, { color: mode === "snapshot" ? tokens.accentForeground : tokens.textPrimary, fontWeight: mode === "snapshot" ? "700" : "500" }]}>
              {copy.share.modeSnapshot}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setMode("live")}
            style={[
              styles.segBtn,
              {
                backgroundColor: mode === "live" ? tokens.accent : tokens.bgSecondary,
                borderColor: mode === "live" ? tokens.accent : tokens.border,
              },
            ]}
          >
            <Text style={[styles.chipText, { color: mode === "live" ? tokens.accentForeground : tokens.textPrimary, fontWeight: mode === "live" ? "700" : "500" }]}>
              {copy.share.modeLive}
            </Text>
          </Pressable>
        </View>

        <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.share.ttlLabel}</Text>
        <View style={styles.chipWrap}>
          {ttlOptions.map((opt) => {
            const active = ttlKey === opt.key;
            return (
              <Pressable
                key={opt.key}
                onPress={() => setTtlKey(opt.key)}
                style={[
                  styles.chip,
                  {
                    backgroundColor: active ? tokens.accent : tokens.bgSecondary,
                    borderColor: active ? tokens.accent : tokens.border,
                  },
                ]}
              >
                <Text style={[styles.chipText, { color: active ? tokens.accentForeground : tokens.textPrimary, fontWeight: active ? "700" : "500" }]}>
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.toggleRow}>
          <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>{copy.share.allowDownloadLabel}</Text>
          <Switch
            value={allowDownload}
            onValueChange={setAllowDownload}
            trackColor={{ false: tokens.border, true: tokens.accent }}
            thumbColor={allowDownload ? tokens.accentForeground : tokens.textSecondary}
          />
        </View>

        {loading ? (
          <ActivityIndicator size="small" color={tokens.accentText} style={styles.loaderPad} />
        ) : loadError ? (
          <Text style={[styles.mutedText, { color: tokens.statusError }]}>{loadError}</Text>
        ) : (
          shares.map((rec) => {
            const url = resolveShareUrl(rec);
            return (
              <View key={rec.shareId} style={[styles.pendingCard, { borderLeftColor: tokens.accent, backgroundColor: tokens.bgSecondary }]}>
                <View style={styles.sectionHeadRow}>
                  <Text style={[styles.chipText, { color: tokens.accentText, fontWeight: "600" }]}>
                    {rec.mode === "live" ? copy.share.liveBadge : copy.share.activeBadge}
                  </Text>
                  <Text style={[styles.osGroupTitle, { color: tokens.textSecondary }]}>
                    {rec.expiresAt ? copy.share.metaExpires.replace("{time}", String(rec.expiresAt).slice(0, 10)) : copy.share.metaNeverExpires}
                  </Text>
                </View>
                <View style={styles.urlLine}>
                  <Link2 size={14} color={tokens.textSecondary} />
                  <BrandMonoText weight="medium" style={[styles.urlText, { color: tokens.textPrimary }]} numberOfLines={1}>
                    {url}
                  </BrandMonoText>
                </View>
                <View style={styles.chipWrap}>
                  <Pressable
                    onPress={() => {
                      void LmcpBridge.copyToClipboard(url);
                      showToast(copy.share.copiedToast, "ok");
                    }}
                    style={[styles.btnSmallPrimary, { backgroundColor: tokens.accent }]}
                  >
                    <Copy size={13} color={tokens.accentForeground} />
                    <Text style={[styles.btnSmallPrimaryText, { color: tokens.accentForeground }]}>
                      {copy.share.copyLinkBtn}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => void LmcpBridge.openExternalUrl(url)}
                    style={[styles.btnSmallGhost, { borderColor: tokens.border }]}
                  >
                    <ExternalLink size={13} color={tokens.textPrimary} />
                    <Text style={[styles.btnSmallText, { color: tokens.textPrimary }]}>{copy.share.openLinkBtn}</Text>
                  </Pressable>
                  {rec.mode !== "live" ? (
                    <Pressable
                      onPress={() => {
                        void refreshShare(rec.shareId, session.id, session.sourceDeviceId).then((res) => {
                          if (res.ok) showToast(copy.share.updatedToast, "ok");
                          else showToast(res.error || copy.share.loadFailed, "error");
                        });
                      }}
                      style={[styles.btnSmallGhost, { borderColor: tokens.border }]}
                    >
                      <RefreshCw size={13} color={tokens.textPrimary} />
                      <Text style={[styles.btnSmallText, { color: tokens.textPrimary }]}>
                        {copy.share.updateSnapshotBtn}
                      </Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    onPress={() => {
                      void revokeShare(rec.shareId, session.sourceDeviceId).then((ok) => {
                        if (ok) {
                          setShares((prev) => prev.filter((s) => s.shareId !== rec.shareId));
                          showToast(copy.share.revokedToast, "ok");
                        }
                      });
                    }}
                    style={[styles.btnSmallGhost, { borderColor: tokens.statusError }]}
                  >
                    <Trash2 size={13} color={tokens.statusError} />
                    <Text style={[styles.btnSmallText, { color: tokens.statusError }]}>
                      {copy.share.revokeBtn}
                    </Text>
                  </Pressable>
                </View>
              </View>
            );
          })
        )}
      </ScrollView>
    </BottomSheet>
  );
}

export function ShareIntakePickerSheet({
  intake,
  onDismiss,
  tokens,
  copy,
  sessions,
  bots,
  auth,
  onPickNewSession,
  onPickSession,
  onPickBot,
}: {
  readonly intake: PendingShareIntake | null;
  readonly onDismiss: () => void;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly sessions: readonly SessionSummary[];
  readonly bots: readonly BotRecord[];
  readonly auth: BotAvatarAuth | null;
  readonly onPickNewSession: () => void;
  readonly onPickSession: (session: SessionSummary) => void;
  readonly onPickBot: (bot: BotRecord) => void;
}) {
  const [query, setQuery] = useState("");
  const visible = Boolean(intake);

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions
      .filter((s) => !s.archived)
      .filter((s) => !q || String(s.title || s.id).toLowerCase().includes(q) || String(s.engine).toLowerCase().includes(q))
      .slice(0, 20);
  }, [sessions, query]);

  const filteredBots = useMemo(() => {
    const q = query.trim().toLowerCase();
    return bots
      .filter((b) => !q || String(b.name || b.botId).toLowerCase().includes(q) || String(b.defaultEngine || "").toLowerCase().includes(q))
      .slice(0, 8);
  }, [bots, query]);

  if (!intake) return null;

  return (
    <BottomSheet
      visible={visible}
      onClose={onDismiss}
      tokens={tokens}
      kicker={copy.workbench.sharePickerTag}
      title={copy.workbench.sharePickerTitle}
      closeLabel={copy.workbench.closePopover}
      maxHeight="84%"
    >
      <View style={styles.filterHeader}>
        {intake.text ? (
          <View style={[styles.intakeQuote, { borderLeftColor: tokens.accent, backgroundColor: tokens.accentSoftBg }]}>
            <Text style={[styles.intakeQuoteText, { color: tokens.textPrimary }]} numberOfLines={3}>
              {intake.text}
            </Text>
          </View>
        ) : null}
        {intake.files.length > 0 ? (
          <Text style={[styles.osGroupTitle, { color: tokens.accentText }]}>
            {`${copy.workbench.attachmentKindFile} · ${intake.files.length}`}
          </Text>
        ) : null}
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={copy.workbench.dropPickerSearchPlaceholder}
          placeholderTextColor={tokens.textSecondary}
          style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
        />
      </View>
      <ScrollView contentContainerStyle={styles.scrollBody}>
        <Pressable
          onPress={onPickNewSession}
          style={[styles.listRow, { borderBottomColor: tokens.border }]}
        >
          <Plus size={18} color={tokens.accentText} />
          <Text style={[styles.rowTitle, { color: tokens.accentText }]}>
            {copy.workbench.sharePickerNewSession}
          </Text>
        </Pressable>

        {filteredBots.map((bot) => (
          <Pressable
            key={`bot_${bot.botId}`}
            onPress={() => onPickBot(bot)}
            style={[styles.listRow, { borderBottomColor: tokens.border }]}
          >
            <BotAvatar avatar={bot.avatar} seedName={bot.name || bot.botId} size={24} showStateDot={false} tokens={tokens} auth={auth} />
            <Text style={[styles.rowTitle, styles.flex, { color: tokens.textPrimary }]} numberOfLines={1}>
              {bot.name || bot.botId}
            </Text>
          </Pressable>
        ))}

        {filteredSessions.length === 0 ? (
          <Text style={[styles.mutedText, { color: tokens.textSecondary }]}>
            {copy.workbench.dropPickerNoSessions}
          </Text>
        ) : (
          filteredSessions.map((sess) => (
            <Pressable
              key={sess.id}
              onPress={() => onPickSession(sess)}
              style={[styles.listRow, { borderBottomColor: tokens.border }]}
            >
              <EngineBrandIcon engine={sess.engine} size={18} monoColor={tokens.textSecondary} />
              <Text style={[styles.rowTitle, styles.flex, { color: tokens.textPrimary }]} numberOfLines={1}>
                {sess.title || copy.session.untitled}
              </Text>
            </Pressable>
          ))
        )}
      </ScrollView>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  filterHeader: {
    paddingHorizontal: 14,
    paddingTop: 8,
    paddingBottom: 6,
    gap: 8,
  },
  scrollBody: {
    paddingHorizontal: 14,
    paddingTop: 8,
    paddingBottom: 18,
    gap: 10,
  },
  actionList: {
    paddingHorizontal: 14,
    paddingBottom: 14,
  },
  loaderPad: { paddingVertical: 16 },
  sectionHeadRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  sectionDivider: {
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  inlineLinkBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  osGroup: { gap: 4 },
  osGroupTitle: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "500",
  },
  label: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  actionLink: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  mutedText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    lineHeight: 19,
  },
  chipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chipRow: {
    gap: 6,
    paddingVertical: 2,
  },
  chip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
  },
  chipIcon: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    maxWidth: 200,
  },
  chipText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "500",
  },
  countText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  onlineDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  toggleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 8,
  },
  viewSwitchRow: {
    flexDirection: "row",
    gap: 8,
  },
  segBtn: {
    flex: 1,
    height: 36,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  input: {
    height: 38,
    paddingHorizontal: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  inputMulti: {
    minHeight: 74,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    fontSize: DESIGN_METRICS.minFontSizePx,
    textAlignVertical: "top",
  },
  listRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  pendingCard: {
    padding: 10,
    borderLeftWidth: 2.5,
    borderRadius: 2,
    gap: 8,
  },
  urlLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  urlText: {
    flex: 1,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  menuRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  menuRowLast: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 12,
  },
  menuText: {
    fontSize: 14,
    fontWeight: "500",
  },
  submenuBox: {
    borderRadius: 3,
    marginVertical: 4,
    paddingHorizontal: 12,
  },
  submenuRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  submenuRowLast: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 10,
  },
  submenuText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  askSubBlock: {
    gap: 6,
  },
  intakeQuote: {
    borderLeftWidth: 2.5,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 2,
  },
  intakeQuoteText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    lineHeight: 19,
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
    flexDirection: "row",
    gap: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  btnPrimary: {
    flex: 1.5,
    height: 40,
    borderRadius: 3,
    flexDirection: "row",
    gap: 6,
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
  btnSmallPrimary: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 32,
    paddingHorizontal: 10,
    borderRadius: 3,
  },
  btnSmallPrimaryText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "700",
  },
  btnSmallGhost: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 32,
    paddingHorizontal: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
  },
  btnSmallText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "500",
  },
});
