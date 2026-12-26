import React from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  AtSign,
  Camera,
  ChevronRight,
  Cpu,
  FileText,
  Folder,
  KeyRound,
  Sparkles,
  Upload,
  X,
} from "lucide-react-native";
import {
  DESIGN_METRICS,
  type BackgroundTaskSummary,
  type LocalSkillEntry,
  type PlusMenuItemId,
  type ThemePaletteTokens,
  type UiCopy,
} from "@localmcp/client-core";
import type { WorkspaceFileEntry } from "../../state/AppStore";

export interface DetectedSecretCandidate {
  readonly key: string;
  readonly value: string;
  readonly rawLine: string;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(sk-[A-Za-z0-9_-]{20,})\b/,
  /\b(ghp_[A-Za-z0-9]{20,})\b/,
  /\b(gho_[A-Za-z0-9]{20,})\b/,
  /\b(github_pat_[A-Za-z0-9_]{24,})\b/,
  /\b(AKIA[0-9A-Z]{16})\b/,
  /\b(AIza[0-9A-Za-z_-]{24,})\b/,
  /\bBearer\s+([A-Za-z0-9._-]{24,})\b/i,
  /(-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]{10,})/,
];

const ENV_ASSIGN_RE = /^(?:export\s+)?([A-Z][A-Z0-9_]{2,})\s*=\s*["']?([^\s"']{12,})["']?$/m;

export function detectPotentialSecret(draft: string): DetectedSecretCandidate | null {
  const clean = String(draft || "");
  if (clean.length < 16) return null;
  const assign = clean.match(ENV_ASSIGN_RE);
  if (assign && /(?:KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL|AUTH)/i.test(assign[1]!)) {
    return { key: assign[1]!, value: assign[2]!, rawLine: assign[0]! };
  }
  for (const re of SECRET_PATTERNS) {
    const m = clean.match(re);
    if (m && m[1]) {
      const val = m[1].trim();
      const guessedKey = val.startsWith("sk-")
        ? "OPENAI_API_KEY"
        : val.startsWith("ghp_") || val.startsWith("gho_") || val.startsWith("github_pat_")
          ? "GITHUB_TOKEN"
          : val.startsWith("AKIA")
            ? "AWS_ACCESS_KEY_ID"
            : val.startsWith("AIza")
              ? "GEMINI_API_KEY"
              : "API_SECRET";
      return { key: guessedKey, value: val, rawLine: m[0]! };
    }
  }
  return null;
}

export function ComposerPlusGrid({
  menuOrder,
  hasCwd,
  toolsCount,
  tokens,
  copy,
  onClose,
  onSelect,
}: {
  readonly menuOrder: readonly PlusMenuItemId[];
  readonly hasCwd: boolean;
  readonly toolsCount: number;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onClose: () => void;
  readonly onSelect: (id: PlusMenuItemId) => void;
}) {
  const renderMeta = (id: PlusMenuItemId) => {
    switch (id) {
      case "upload-file":
        return {
          label: copy.workbench.plusUploadFile,
          disabled: false,
          badge: 0,
          icon: <Upload size={20} color={tokens.accentText} strokeWidth={1.8} />,
        };
      case "take-photo":
        return {
          label: copy.workbench.plusTakePhoto,
          disabled: false,
          badge: 0,
          icon: <Camera size={20} color={tokens.accentText} strokeWidth={1.8} />,
        };
      case "mention-file":
        return {
          label: copy.workbench.plusMentionFile,
          disabled: !hasCwd,
          badge: 0,
          icon: <AtSign size={20} color={hasCwd ? tokens.accentText : tokens.textSecondary} strokeWidth={1.8} />,
        };
      case "skills":
        return {
          label: copy.workbench.plusSkills,
          disabled: false,
          badge: toolsCount,
          icon: <Sparkles size={20} color={tokens.accentText} strokeWidth={1.8} />,
        };
      case "save-env-secret":
      default:
        return {
          label: copy.workbench.plusSaveEnvSecret,
          disabled: !hasCwd,
          badge: 0,
          icon: <KeyRound size={20} color={hasCwd ? tokens.accentText : tokens.textSecondary} strokeWidth={1.8} />,
        };
    }
  };

  return (
    <View style={[styles.plusPanel, { backgroundColor: tokens.bgPanel, borderColor: tokens.border }]}>
      <View style={[styles.plusHead, { borderBottomColor: tokens.border }]}>
        <Text style={[styles.plusHeadText, { color: tokens.textSecondary }]}>
          {copy.workbench.plusMenuTitle}
        </Text>
        <Pressable onPress={onClose} accessibilityLabel={copy.workbench.closePopover} hitSlop={8}>
          <X size={16} color={tokens.textSecondary} />
        </Pressable>
      </View>
      <View style={styles.plusGrid}>
        {menuOrder.map((id) => {
          const meta = renderMeta(id);
          return (
            <Pressable
              key={id}
              disabled={meta.disabled}
              onPress={() => onSelect(id)}
              style={[
                styles.plusTile,
                {
                  backgroundColor: tokens.bgSecondary,
                  opacity: meta.disabled ? 0.45 : 1,
                },
              ]}
            >
              <View style={[styles.plusIconBox, { backgroundColor: tokens.accentSoftBg }]}>
                {meta.icon}
                {meta.badge > 0 ? (
                  <View style={[styles.plusBadge, { backgroundColor: tokens.accent }]}>
                    <Text style={[styles.plusBadgeText, { color: tokens.accentForeground }]}>
                      {String(meta.badge)}
                    </Text>
                  </View>
                ) : null}
              </View>
              <Text style={[styles.plusTileLabel, { color: tokens.textPrimary }]} numberOfLines={2}>
                {meta.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function SecretSniffBanner({
  tokens,
  copy,
  onSave,
  onIgnore,
}: {
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onSave: () => void;
  readonly onIgnore: () => void;
}) {
  return (
    <View style={[styles.stripBar, { backgroundColor: tokens.bgSecondary, borderLeftColor: tokens.statusWaiting }]}>
      <KeyRound size={15} color={tokens.statusWaiting} strokeWidth={1.8} />
      <Text style={[styles.stripText, { color: tokens.textPrimary }]} numberOfLines={2}>
        {copy.workbench.secretSniffPrompt}
      </Text>
      <Pressable onPress={onSave} style={[styles.miniBtnPrimary, { backgroundColor: tokens.accent }]}>
        <Text style={[styles.miniBtnPrimaryText, { color: tokens.accentForeground }]}>
          {copy.workbench.secretSniffSaveBtn}
        </Text>
      </Pressable>
      <Pressable onPress={onIgnore} style={styles.miniBtnGhost}>
        <Text style={[styles.miniBtnGhostText, { color: tokens.textSecondary }]}>
          {copy.workbench.secretSniffIgnoreBtn}
        </Text>
      </Pressable>
    </View>
  );
}

export function BgTasksLiveBar({
  tasks,
  subagentCount,
  tokens,
  copy,
  onOpen,
}: {
  readonly tasks: readonly BackgroundTaskSummary[];
  readonly subagentCount: number;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onOpen: () => void;
}) {
  if (tasks.length === 0 && subagentCount === 0) return null;
  const parts: string[] = [];
  if (tasks.length > 0) parts.push(copy.session.bgTasks.taskCount.replace("{n}", String(tasks.length)));
  if (subagentCount > 0) parts.push(copy.session.bgTasks.subagentCount.replace("{n}", String(subagentCount)));

  return (
    <Pressable
      onPress={onOpen}
      style={[styles.stripBar, { backgroundColor: tokens.bgSecondary, borderLeftColor: tokens.statusRunning }]}
    >
      <Cpu size={14} color={tokens.statusRunning} strokeWidth={1.8} />
      <Text style={[styles.stripText, { color: tokens.textPrimary }]} numberOfLines={1}>
        {`${copy.session.bgTasks.runningPrefix} · ${parts.join(" · ")}`}
      </Text>
      <ChevronRight size={15} color={tokens.textSecondary} />
    </Pressable>
  );
}

export function QueueManageBar({
  queuedItems,
  canSteer,
  busy,
  tokens,
  copy,
  onSteer,
  onEdit,
  onClear,
}: {
  readonly queuedItems: readonly Record<string, unknown>[];
  readonly canSteer: boolean;
  readonly busy: boolean;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onSteer: (entryId: string) => void;
  readonly onEdit: (entryId: string) => void;
  readonly onClear: () => void;
}) {
  if (queuedItems.length === 0) return null;
  return (
    <View style={[styles.queueBox, { backgroundColor: tokens.bgSecondary, borderLeftColor: tokens.accentBorder }]}>
      <View style={styles.queueHead}>
        <Text style={[styles.queueBadge, { color: tokens.accentText }]}>
          {`${copy.session.queuedBadge} · ${copy.session.queuedSummary.replace("{count}", String(queuedItems.length))}`}
        </Text>
        <View style={styles.flex} />
        <Pressable disabled={busy} onPress={onClear} style={styles.miniBtnGhost}>
          <Text style={[styles.miniBtnGhostText, { color: tokens.textSecondary }]}>
            {copy.session.clearQueue}
          </Text>
        </Pressable>
      </View>
      {queuedItems.slice(0, 4).map((it, idx) => {
        const entryId = String(it.id || it.entryId || "");
        return (
          <View key={entryId || String(idx)} style={styles.queueHead}>
            <Text style={[styles.queuePreview, styles.flex, { color: tokens.textSecondary }]} numberOfLines={1}>
              {`${idx + 1}. ${String(it.prompt || it.text || "").replace(/\s+/g, " ").trim()}`}
            </Text>
            {entryId ? (
              <Pressable disabled={busy} onPress={() => onEdit(entryId)} style={styles.miniBtnGhost}>
                <Text style={[styles.miniBtnGhostText, { color: tokens.textPrimary }]}>
                  {copy.session.editQueueBtn}
                </Text>
              </Pressable>
            ) : null}
            {canSteer && entryId ? (
              <Pressable disabled={busy} onPress={() => onSteer(entryId)} style={[styles.miniBtnPrimary, { backgroundColor: tokens.accent }]}>
                <Text style={[styles.miniBtnPrimaryText, { color: tokens.accentForeground }]}>
                  {copy.session.steerQueueBtn}
                </Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

export function InlineCompletionOverlay({
  mode,
  query = "",
  hintText = "",
  closeLabel = "",
  skills,
  files,
  tokens,
  onClose,
  onPickSkill,
  onPickFile,
}: {
  readonly mode: "slash" | "at" | null;
  readonly query?: string;
  readonly hintText?: string;
  readonly closeLabel?: string;
  readonly skills: readonly LocalSkillEntry[];
  readonly files: readonly WorkspaceFileEntry[];
  readonly tokens: ThemePaletteTokens;
  readonly onClose?: () => void;
  readonly onPickSkill: (skillName: string) => void;
  readonly onPickFile: (relPath: string, isDir: boolean) => void;
}) {
  if (!mode) return null;
  if (mode === "slash" && skills.length === 0) return null;
  if (mode === "at" && files.length === 0) return null;

  return (
    <View style={[styles.completeBox, { backgroundColor: tokens.bgOverlay, borderColor: tokens.border }]}>
      <View style={[styles.completeHead, { borderBottomColor: tokens.border }]}>
        <Text style={[styles.completeHeadQuery, { color: tokens.accentText }]} numberOfLines={1}>
          {`${mode === "slash" ? "/" : "@"}${query}`}
        </Text>
        {hintText ? (
          <Text style={[styles.completeHeadHint, { color: tokens.textSecondary }]} numberOfLines={1}>
            {hintText}
          </Text>
        ) : (
          <View style={styles.flex} />
        )}
        {onClose ? (
          <Pressable
            onPress={onClose}
            accessibilityLabel={closeLabel || undefined}
            hitSlop={6}
            style={styles.completeCloseBtn}
          >
            <X size={15} color={tokens.textSecondary} />
          </Pressable>
        ) : null}
      </View>
      <ScrollView style={styles.completeScroll} keyboardShouldPersistTaps="handled">
        {mode === "slash"
          ? skills.slice(0, 6).map((sk) => (
              <Pressable
                key={sk.name}
                onPress={() => onPickSkill(sk.name)}
                style={[styles.completeRow, { borderBottomColor: tokens.border }]}
              >
                <Sparkles size={14} color={tokens.accentText} />
                <View style={styles.flex}>
                  <Text style={[styles.completeTitle, { color: tokens.accentText }]} numberOfLines={1}>
                    {`/${sk.name}`}
                  </Text>
                  {sk.description ? (
                    <Text style={[styles.completeDesc, { color: tokens.textSecondary }]} numberOfLines={1}>
                      {sk.description}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            ))
          : files.slice(0, 8).map((f) => {
              const isDir = f.kind === "dir";
              return (
                <Pressable
                  key={f.path}
                  onPress={() => onPickFile(f.relPath || f.name, isDir)}
                  style={[styles.completeRow, { borderBottomColor: tokens.border }]}
                >
                  {isDir ? (
                    <Folder size={14} color={tokens.accentText} />
                  ) : (
                    <FileText size={14} color={tokens.textSecondary} />
                  )}
                  <Text style={[styles.completeTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
                    {f.relPath || f.name}
                  </Text>
                </Pressable>
              );
            })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  plusPanel: {
    marginHorizontal: 10,
    marginBottom: 6,
    borderWidth: 1,
    borderRadius: 3,
    overflow: "hidden",
  },
  plusHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  plusHeadText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  plusGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    padding: 8,
    gap: 6,
  },
  plusTile: {
    width: "31.5%",
    flexGrow: 1,
    maxWidth: "33.2%",
    alignItems: "center",
    paddingVertical: 11,
    paddingHorizontal: 3,
    borderRadius: 3,
    gap: 6,
  },
  plusIconBox: {
    width: 40,
    height: 40,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  plusBadge: {
    position: "absolute",
    top: -4,
    right: -4,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  plusBadgeText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "700",
  },
  plusTileLabel: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "500",
    textAlign: "center",
    lineHeight: 17,
  },
  stripBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginHorizontal: 10,
    marginBottom: 5,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderLeftWidth: 2.5,
    borderRadius: 3,
  },
  stripText: {
    flex: 1,
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "500",
  },
  miniBtnPrimary: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 3,
  },
  miniBtnPrimaryText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "700",
  },
  miniBtnGhost: {
    paddingHorizontal: 6,
    paddingVertical: 5,
  },
  miniBtnGhostText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "500",
  },
  queueBox: {
    marginHorizontal: 10,
    marginBottom: 5,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderLeftWidth: 2.5,
    borderRadius: 3,
    gap: 4,
  },
  queueHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  queueBadge: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  queuePreview: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  completeBox: {
    marginHorizontal: 10,
    marginBottom: 6,
    borderWidth: 1,
    borderRadius: 3,
    overflow: "hidden",
  },
  completeHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  completeHeadQuery: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
    maxWidth: 110,
  },
  completeHeadHint: {
    flex: 1,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  completeCloseBtn: {
    width: 26,
    height: 26,
    alignItems: "center",
    justifyContent: "center",
  },
  completeScroll: {
    maxHeight: 186,
  },
  completeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  completeTitle: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  completeDesc: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
});
