import React, { useEffect, useMemo, useState } from "react";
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
  ArrowRight,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Image as ImageIcon,
  Pencil,
  Play,
  Quote,
  Terminal,
  Wrench,
} from "lucide-react-native";
import {
  DESIGN_METRICS,
  analyzeUserMessageCollapse,
  mergeUserMessageSkills,
  parseUserMessageSkillReferences,
  type PendingAskQuestion,
  type SessionSummary,
  type ThemePaletteTokens,
  type TimelineTurn,
  type UiCopy,
} from "@localmcp/client-core";
import { A2uiCardView, hasValidA2uiSurface, looksLikeA2uiPayload } from "../A2uiCardView";
import { BottomSheet } from "../BottomSheet";
import { BrandMonoText } from "../BrandMonoText";
import { EngineBrandIcon } from "../EngineBrandIcon";
import { LmcpBridge } from "../../native/bridge";

const ASCII_ONLY_RE = /^[\x00-\x7F]*$/;

function stripAnsi(raw: string): string {
  return String(raw || "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

function renderInlineCode(text: string, tokens: ThemePaletteTokens) {
  const parts = String(text || "").split(/(`[^`]+`)/g);
  return parts.map((p, idx) => {
    if (p.startsWith("`") && p.endsWith("`") && p.length > 2) {
      return (
        <Text key={idx} style={[styles.inlineCode, { backgroundColor: tokens.bgApp, color: tokens.accentText }]}>
          {p.slice(1, -1)}
        </Text>
      );
    }
    return p;
  });
}

function formatSemanticToolStep(step: Record<string, unknown>, copy: UiCopy): {
  readonly label: string;
  readonly addN: number;
  readonly delN: number;
} {
  const verbs = copy.session.toolVerbs as unknown as Record<string, string>;
  const rawName = String(step.toolName || step.name || step.category || step.variant || "").toLowerCase();
  const rawKind = String(step.stepKind || step.kind || "").toLowerCase();
  let cat = "others";
  if (/ask|request_user_input|confirm|verify/.test(rawName) || /ask/.test(rawKind)) cat = "ask";
  else if (/apply_patch|edit|patch|replace|str_replace/.test(rawName)) cat = "edit";
  else if (/write|create_file/.test(rawName)) cat = "write";
  else if (/shell|bash|exec_command|run_command|powershell|terminal|cmd/.test(rawName)) cat = "bash";
  else if (/read|view_file|cat/.test(rawName)) cat = "read";
  else if (/search|grep|glob|find|list/.test(rawName)) cat = "search";
  else if (/image|screenshot|photo/.test(rawName)) cat = "image";
  else if (/web|fetch|browse|http/.test(rawName)) cat = "web";
  else if (/subagent|agent|collab/.test(rawName) || rawKind === "collab") cat = "agent";
  else if (/todo|plan/.test(rawName)) cat = "todo";

  const verb = verbs[cat] || copy.session.runningTool;
  const ds = (step.diffStats && typeof step.diffStats === "object"
    ? step.diffStats
    : null) as Record<string, unknown> | null;
  let addN = Number(ds?.additions ?? ds?.added ?? ds?.diffAdded ?? step.diffAdded ?? step.additions ?? step.added ?? 0) || 0;
  let delN = Number(ds?.deletions ?? ds?.removed ?? ds?.diffRemoved ?? step.diffRemoved ?? step.deletions ?? step.removed ?? 0) || 0;

  let detail = String(
    step.target || step.filePath || step.path || step.command || step.headline || step.title || step.summary || ""
  ).trim();
  const rawIn = String(step.inputPreview || step.input || step.arguments || "");
  if (!detail && rawIn) {
    if (cat === "edit") {
      const m = rawIn.match(/\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*([^\r\n]+)/i);
      if (m) detail = m[1]!.trim();
    } else if (cat === "bash") {
      try {
        const parsed = JSON.parse(rawIn) as Record<string, unknown>;
        detail = String(parsed.cmd || parsed.command || "").trim();
      } catch {
        detail = rawIn.split(/\r?\n/)[0] || "";
      }
    } else if (cat === "ask") {
      try {
        const parsed = JSON.parse(rawIn) as Record<string, unknown>;
        const qs = Array.isArray(parsed.questions) ? (parsed.questions as Record<string, unknown>[]) : [];
        detail = String(qs[0]?.question || qs[0]?.header || "");
      } catch {}
    }
  }
  if (cat === "edit" && addN === 0 && delN === 0 && rawIn.includes("@@")) {
    for (const ln of rawIn.split(/\r?\n/)) {
      if (ln.startsWith("+") && !ln.startsWith("+++")) addN += 1;
      else if (ln.startsWith("-") && !ln.startsWith("---")) delN += 1;
    }
  }
  if (detail.toLowerCase() === rawName || /^(exec_command|apply_patch|request_user_input|custom_tool_call)$/i.test(detail)) {
    detail = "";
  }
  if (detail.length > 48) detail = `${detail.slice(0, 45)}...`;
  return { label: detail ? `${verb} · ${detail}` : verb, addN, delN };
}

export function UserMessageBubble({
  text,
  structuredSkills,
  tokens,
  copy,
  errorText,
  children,
}: {
  readonly text: string;
  readonly structuredSkills?: readonly (
    | string
    | { readonly name: string; readonly description?: string; readonly path?: string }
  )[];
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly errorText?: string;
  readonly children?: React.ReactNode;
}) {
  const parsed = useMemo(() => parseUserMessageSkillReferences(text), [text]);
  const allSkills = useMemo(
    () =>
      mergeUserMessageSkills(
        parsed.skills,
        (structuredSkills || []).map((s) =>
          typeof s === "string"
            ? { name: s, description: "", path: "" }
            : {
                name: s.name,
                description: s.description || "",
                path: s.path || "",
              }
        )
      ),
    [parsed.skills, structuredSkills]
  );
  const [expandedLong, setExpandedLong] = useState(false);
  const [showSkillsDetail, setShowSkillsDetail] = useState(false);

  const clean = parsed.cleanText || (allSkills.length > 0 ? "" : text);
  const collapse = useMemo(() => analyzeUserMessageCollapse(clean), [clean]);
  const isLong = collapse.shouldCollapse;
  const display =
    !isLong || expandedLong
      ? clean
      : `${clean.split("\n").slice(0, 6).join("\n").slice(0, 320)}...`;

  return (
    <View
      style={[
        styles.userBubble,
        {
          backgroundColor: tokens.bgSecondary,
          borderRightColor: tokens.accent,
        },
      ]}
    >
      {display ? (
        <Text style={[styles.userText, { color: tokens.textPrimary }]} selectable>
          {renderInlineCode(display, tokens)}
        </Text>
      ) : null}

      {isLong ? (
        <Pressable onPress={() => setExpandedLong((v) => !v)} style={styles.inlineToggle}>
          <Text style={[styles.inlineToggleText, { color: tokens.accentText }]}>
            {expandedLong ? copy.session.collapseUserMessage : copy.session.expandUserMessage}
          </Text>
        </Pressable>
      ) : null}

      {allSkills.length > 0 ? (
        <View style={styles.skillChipWrap}>
          {allSkills.map((sk) => (
            <Pressable
              key={sk.name}
              onPress={() => setShowSkillsDetail((v) => !v)}
              style={[styles.skillChip, { backgroundColor: tokens.accentSoftBg }]}
            >
              <Text style={[styles.skillChipText, { color: tokens.accentText }]} numberOfLines={1}>
                {`/${sk.name}`}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {showSkillsDetail && allSkills.length > 0 ? (
        <View style={[styles.skillDetailBox, { borderLeftColor: tokens.accentBorder, backgroundColor: tokens.bgApp }]}>
          {allSkills.map((sk) => (
            <Text key={sk.name} style={[styles.metaText, { color: tokens.textSecondary }]}>
              {`${sk.name}${sk.description ? ` - ${sk.description}` : ""}`}
            </Text>
          ))}
        </View>
      ) : null}

      {errorText ? (
        <Text style={[styles.metaText, { color: tokens.statusError }]}>{errorText}</Text>
      ) : null}
      {children}
    </View>
  );
}

export function HandoffDividerRow({
  turn,
  tokens,
  copy,
}: {
  readonly turn: TimelineTurn;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
}) {
  const fromEng = String(turn.fromEngine || turn.prevEngine || "");
  const toEng = String(turn.toEngine || turn.engine || "");
  const label = String(turn.label || turn.text || copy.workbench.rooms.botSwitchEngineBtn);
  return (
    <View style={styles.handoffRow}>
      <View style={[styles.handoffLine, { backgroundColor: tokens.border }]} />
      <View style={[styles.handoffPill, { backgroundColor: tokens.bgSecondary }]}>
        {fromEng ? <EngineBrandIcon engine={fromEng} size={13} monoColor={tokens.textSecondary} /> : null}
        <ArrowRight size={12} color={tokens.accentText} />
        {toEng ? <EngineBrandIcon engine={toEng} size={13} monoColor={tokens.textSecondary} /> : null}
        <Text style={[styles.metaText, { color: tokens.accentText }]} numberOfLines={1}>
          {label}
        </Text>
      </View>
      <View style={[styles.handoffLine, { backgroundColor: tokens.border }]} />
    </View>
  );
}

export function CollabNodeCard({
  step,
  tokens,
  copy,
  onJumpSession,
  onOpenDetail,
}: {
  readonly step: Record<string, unknown>;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onJumpSession?: (sessionId: string) => void;
  readonly onOpenDetail?: (step: Record<string, unknown>) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const c = (step.collab && typeof step.collab === "object" ? step.collab : {}) as Record<string, unknown>;
  const peerEngine = String(c.peerEngine || "");
  const fromEngine = String(c.fromEngine || "");
  const peerTitle = String(c.peerTitle || step.target || step.summary || "Agent");
  const fromTitle = String(c.fromTitle || "");
  const promptPreview = String(c.promptPreview || c.inboundPreview || "").trim();
  const replyPreview = String(c.replyPreview || "").trim();
  const status = String(c.status || step.status || "ok").toLowerCase();
  const peerId = String(c.peerId || (c.peerEngine && c.peerSessionId ? `${c.peerEngine}:${c.peerSessionId}` : ""));
  const stColor =
    status === "error" ? tokens.statusError : status === "running" ? tokens.statusRunning : status === "waiting" ? tokens.statusWaiting : tokens.accentText;

  return (
    <Pressable
      onPress={() => {
        if (onOpenDetail && step.hasDetail) onOpenDetail(step);
        else setExpanded((v) => !v);
      }}
      style={[styles.collabCard, { backgroundColor: tokens.bgSecondary, borderLeftColor: stColor }]}
    >
      <View style={styles.collabHead}>
        {fromEngine ? <EngineBrandIcon engine={fromEngine} size={14} monoColor={tokens.textSecondary} /> : null}
        {fromTitle ? (
          <Text style={[styles.metaText, { color: tokens.textSecondary }]} numberOfLines={1}>
            {fromTitle}
          </Text>
        ) : null}
        <ArrowRight size={12} color={tokens.accentText} />
        {peerEngine ? <EngineBrandIcon engine={peerEngine} size={14} monoColor={tokens.textSecondary} /> : null}
        <Text style={[styles.collabTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
          {peerTitle}
        </Text>
        <View style={styles.flex} />
        {peerId && onJumpSession ? (
          <Pressable
            onPress={(e) => {
              e.stopPropagation();
              onJumpSession(peerId);
            }}
            style={styles.collabJump}
            hitSlop={6}
          >
            <Text style={[styles.metaText, { color: tokens.accentText }]}>
              {copy.session.bgTasks.openSubagent}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {promptPreview ? (
        <Text style={[styles.metaText, { color: tokens.textSecondary }]} numberOfLines={expanded ? 12 : 2}>
          {promptPreview}
        </Text>
      ) : null}
      {replyPreview ? (
        <Text style={[styles.metaText, { color: tokens.textPrimary }]} numberOfLines={expanded ? 12 : 1}>
          {`\u21B3 ${replyPreview}`}
        </Text>
      ) : null}
    </Pressable>
  );
}

function renderStepIcon(step: Record<string, unknown>, tokens: ThemePaletteTokens) {
  const kind = String(step.stepKind || step.kind || step.toolName || "").toLowerCase();
  if (/think|reason/.test(kind)) return <Brain size={14} color={tokens.accentText} strokeWidth={1.75} />;
  if (/shell|bash|cmd|exec|run|terminal/.test(kind)) return <Terminal size={14} color={tokens.textSecondary} strokeWidth={1.75} />;
  if (/read|view|list|glob|grep|search/.test(kind)) return <FileText size={14} color={tokens.textSecondary} strokeWidth={1.75} />;
  if (/edit|write|patch|replace|create/.test(kind)) return <Pencil size={14} color={tokens.accentText} strokeWidth={1.75} />;
  if (/image|media|screenshot|photo/.test(kind)) return <ImageIcon size={14} color={tokens.textSecondary} strokeWidth={1.75} />;
  return <Wrench size={14} color={tokens.textSecondary} strokeWidth={1.75} />;
}

export function ProcessGroupCard({
  turn,
  latestSummary,
  expanded,
  tokens,
  copy,
  onToggle,
  onOpenStepDetail,
  onJumpSession,
}: {
  readonly turn: TimelineTurn;
  readonly latestSummary?: unknown;
  readonly expanded: boolean;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onToggle: () => void;
  readonly onOpenStepDetail: (step: Record<string, unknown>) => void;
  readonly onJumpSession?: (sessionId: string) => void;
}) {
  const rawSteps = Array.isArray(turn.steps)
    ? (turn.steps as readonly Record<string, unknown>[])
    : Array.isArray(turn.tools)
      ? (turn.tools as readonly Record<string, unknown>[])
      : [];
  const latestSum = (latestSummary ?? turn.latestSummary) as { text?: string; toolName?: string } | undefined;
  const summaryLine = String(latestSum?.text || turn.text || "").trim();
  const stepCount = Number(turn.stepCount ?? turn.count ?? rawSteps.length) || 0;
  const durationMs = Number(turn.durationMs ?? 0) || 0;
  const isRunning = Boolean(turn.active);
  const isFailed = Boolean(turn.unrecoveredError);
  const stateLabel = isRunning
    ? copy.session.processRunning
    : isFailed
      ? copy.session.processFailed
      : copy.session.processCompleted;
  const durStr =
    durationMs >= 60000
      ? `${Math.max(1, Math.round(durationMs / 60000))}m`
      : durationMs >= 1000
        ? `${(durationMs / 1000).toFixed(1)}s`
        : "";

  const [openReasoning, setOpenReasoning] = useState<Set<number>>(() => new Set());

  return (
    <View style={[styles.processRail, { borderLeftColor: isFailed ? tokens.statusError : tokens.accentBorder }]}>
      <Pressable onPress={onToggle} style={styles.processHeader}>
        {expanded ? (
          <ChevronDown size={14} color={tokens.textSecondary} />
        ) : (
          <ChevronRight size={14} color={tokens.textSecondary} />
        )}
        <Text style={[styles.processTitle, { color: isFailed ? tokens.statusError : tokens.textSecondary }]} numberOfLines={1}>
          {`${stateLabel}${stepCount > 0 ? ` · ${stepCount} ${copy.session.processStepUnit}` : ""}`}
        </Text>
        {durStr ? (
          <BrandMonoText weight="medium" style={[styles.processDur, { color: tokens.textSecondary }]}>
            {durStr}
          </BrandMonoText>
        ) : null}
      </Pressable>

      {expanded && rawSteps.length > 0 ? (
        <View style={styles.stepList}>
          {rawSteps.slice(0, 48).map((step, sIdx) => {
            const sKind = String(step.stepKind || step.kind || "").toLowerCase();
            if (sKind === "collab") {
              return (
                <CollabNodeCard
                  key={`co_${sIdx}`}
                  step={step}
                  tokens={tokens}
                  copy={copy}
                  onJumpSession={onJumpSession}
                  onOpenDetail={onOpenStepDetail}
                />
              );
            }
            const isThinking = /think|reason/.test(sKind);
            const semantic = formatSemanticToolStep(step, copy);
            const title = semantic.label;
            const preview = String(step.preview || step.outputPreview || step.text || "").trim();
            const addN = semantic.addN;
            const delN = semantic.delN;
            const st = String(step.status || "").toLowerCase();
            const reasonOpen = openReasoning.has(sIdx);

            if (isThinking) {
              return (
                <Pressable
                  key={`th_${sIdx}`}
                  onPress={() =>
                    setOpenReasoning((prev) => {
                      const next = new Set(prev);
                      if (next.has(sIdx)) next.delete(sIdx);
                      else next.add(sIdx);
                      return next;
                    })
                  }
                  style={styles.stepRow}
                >
                  {renderStepIcon(step, tokens)}
                  <View style={styles.flex}>
                    <Text style={[styles.metaText, { color: tokens.accentText }]} numberOfLines={1}>
                      {copy.session.thinkingTitle}
                    </Text>
                    {preview ? (
                      <Text style={[styles.metaText, { color: tokens.textSecondary }]} numberOfLines={reasonOpen ? 24 : 1}>
                        {stripAnsi(preview)}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              );
            }

            return (
              <Pressable key={`st_${sIdx}`} onPress={() => onOpenStepDetail(step)} style={styles.stepRow}>
                {renderStepIcon(step, tokens)}
                <Text
                  style={[
                    styles.stepTitle,
                    { color: st === "error" ? tokens.statusError : tokens.textPrimary },
                  ]}
                  numberOfLines={1}
                >
                  {title}
                </Text>
                {addN > 0 || delN > 0 ? (
                  <View style={styles.diffCounts}>
                    {addN > 0 ? (
                      <BrandMonoText weight="semibold" style={[styles.diffAdd, { color: tokens.statusRunning }]}>
                        {`+${addN}`}
                      </BrandMonoText>
                    ) : null}
                    {delN > 0 ? (
                      <BrandMonoText weight="semibold" style={[styles.diffDel, { color: tokens.statusError }]}>
                        {`-${delN}`}
                      </BrandMonoText>
                    ) : null}
                  </View>
                ) : null}
                <ChevronRight size={13} color={tokens.textSecondary} />
              </Pressable>
            );
          })}
        </View>
      ) : summaryLine ? (
        <Text style={[styles.metaText, { color: tokens.textSecondary }]} numberOfLines={expanded ? 12 : 1}>
          {stripAnsi(summaryLine)}
        </Text>
      ) : null}

      {isRunning ? (
        <View style={styles.runningLiveRow}>
          <View style={[styles.livePulseDot, { backgroundColor: tokens.accent }]} />
          <Text style={[styles.metaText, { color: tokens.accentText }]} numberOfLines={1}>
            {`${copy.session.runningTool}${latestSum?.toolName ? ` [${latestSum.toolName}]` : ""}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export function StepDetailSheet({
  visible,
  step,
  sessionId,
  tokens,
  copy,
  fetchDetail,
  onFillDraft,
  onNotice,
  onClose,
}: {
  readonly visible: boolean;
  readonly step: Record<string, unknown> | null;
  readonly sessionId: string;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly fetchDetail: (sid: string, stepId: string) => Promise<Record<string, unknown> | null>;
  readonly onFillDraft?: (draftText: string) => void;
  readonly onNotice?: (msg: string, tone: "info" | "ok" | "warn" | "error") => void;
  readonly onClose: () => void;
}) {
  const [loading, setLoading] = useState(false);
  const [remote, setRemote] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    if (!visible || !step || !sessionId) {
      setRemote(null);
      return;
    }
    const stepId = String(step.stepId || step.id || "");
    if (!stepId) {
      setRemote(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void fetchDetail(sessionId, stepId)
      .then((d) => {
        if (!cancelled) setRemote(d);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, step, sessionId, fetchDetail]);

  if (!step) return null;
  const merged = { ...step, ...(remote || {}) } as Record<string, unknown>;
  const semantic = formatSemanticToolStep(merged, copy);
  const title = semantic.label;
  const rawInputVal = merged.inputPreview ?? merged.input ?? merged.arguments ?? merged.command ?? "";
  const rawInputStr = typeof rawInputVal === "string" ? rawInputVal : rawInputVal ? JSON.stringify(rawInputVal, null, 2) : "";
  const explicitDiff = String(merged.diff ?? merged.patch ?? "");
  const looksLikeDiff =
    Boolean(merged.isDiff) ||
    /^\*\*\* Begin Patch|^diff --git |^@@ /m.test(rawInputStr);
  const diffStr = explicitDiff || (looksLikeDiff ? rawInputStr : "");
  const inputStr = looksLikeDiff && !explicitDiff ? "" : rawInputStr;
  const outputStr = stripAnsi(String(merged.outputPreview ?? merged.output ?? merged.result ?? merged.preview ?? ""));
  const durMs = Number(merged.durationMs ?? 0) || 0;

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker="STEP // DETAIL"
      title={title}
      closeLabel={copy.workbench.closePopover}
      maxHeight="86%"
    >
      <ScrollView contentContainerStyle={styles.sheetScroll}>
        {durMs > 0 ? (
          <BrandMonoText weight="medium" style={[styles.metaText, { color: tokens.textSecondary }]}>
            {`${(durMs / 1000).toFixed(2)}s`}
          </BrandMonoText>
        ) : null}
        {loading ? <ActivityIndicator size="small" color={tokens.accentText} /> : null}
        {inputStr ? (
          <View style={styles.detailSection}>
            <View style={styles.detailHead}>
              <Text style={[styles.sectionLabel, { color: tokens.textSecondary }]}>
                {copy.session.toolInputLabel}
              </Text>
              <Pressable onPress={() => void LmcpBridge.copyToClipboard(inputStr)} hitSlop={6}>
                <Copy size={13} color={tokens.textSecondary} />
              </Pressable>
            </View>
            <ScrollView horizontal nestedScrollEnabled style={[styles.preBox, { backgroundColor: tokens.bgApp, borderColor: tokens.border }]}>
              <Text style={[styles.preText, { color: tokens.textPrimary }]} selectable>
                {inputStr}
              </Text>
            </ScrollView>
          </View>
        ) : null}
        {diffStr ? (
          <View style={styles.detailSection}>
            <Text style={[styles.sectionLabel, { color: tokens.textSecondary }]}>{copy.workbench.tabDiff}</Text>
            <ScrollView horizontal nestedScrollEnabled style={[styles.preBox, { backgroundColor: tokens.bgApp, borderColor: tokens.border }]}>
              <View>
                {diffStr.split(/\r?\n/).slice(0, 300).map((ln, idx) => {
                  const color =
                    ln.startsWith("+") && !ln.startsWith("+++")
                      ? tokens.statusRunning
                      : ln.startsWith("-") && !ln.startsWith("---")
                        ? tokens.statusError
                        : ln.startsWith("@@")
                          ? tokens.accentText
                          : tokens.textPrimary;
                  return (
                    <Text key={idx} style={[styles.preText, { color }]}>
                      {ln || " "}
                    </Text>
                  );
                })}
              </View>
            </ScrollView>
          </View>
        ) : null}
        {outputStr ? (
          <View style={styles.detailSection}>
            <View style={styles.detailHead}>
              <Text style={[styles.sectionLabel, { color: tokens.textSecondary }]}>{copy.session.toolOutputLabel}</Text>
              <Pressable onPress={() => void LmcpBridge.copyToClipboard(outputStr)} hitSlop={6}>
                <Copy size={13} color={tokens.textSecondary} />
              </Pressable>
            </View>
            {looksLikeA2uiPayload(outputStr) && hasValidA2uiSurface(outputStr) ? (
              <A2uiCardView
                rawJson={outputStr}
                tokens={tokens}
                labels={copy.session.a2ui}
                onFillDraft={onFillDraft}
                onNotice={onNotice}
              />
            ) : (
              <ScrollView horizontal nestedScrollEnabled style={[styles.preBox, { backgroundColor: tokens.bgApp, borderColor: tokens.border }]}>
                <Text style={[styles.preText, { color: tokens.textPrimary }]} selectable>
                  {outputStr.slice(0, 12000)}
                </Text>
              </ScrollView>
            )}
          </View>
        ) : null}
      </ScrollView>
    </BottomSheet>
  );
}

export function AssistantTurnFooter({
  turn,
  tokens,
  copy,
  onCopy,
  onQuote,
}: {
  readonly turn: TimelineTurn;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onCopy: () => void;
  readonly onQuote: () => void;
}) {
  const model = String(turn.model || "").trim();
  const durMs = Number(turn.durationMs ?? 0) || 0;
  const durText = durMs >= 1000 ? `${(durMs / 1000).toFixed(1)}s` : "";

  return (
    <View style={styles.turnFooter}>
      {model ? (
        ASCII_ONLY_RE.test(model) ? (
          <BrandMonoText weight="medium" style={[styles.footerMeta, { color: tokens.textSecondary }]} numberOfLines={1}>
            {model}
          </BrandMonoText>
        ) : (
          <Text style={[styles.footerMeta, { color: tokens.textSecondary }]} numberOfLines={1}>
            {model}
          </Text>
        )
      ) : null}
      {durText ? (
        <BrandMonoText weight="medium" style={[styles.footerMeta, { color: tokens.textSecondary }]}>
          {durText}
        </BrandMonoText>
      ) : null}
      <View style={styles.flex} />
      <Pressable onPress={onCopy} style={styles.footerBtn} hitSlop={6}>
        <Copy size={13} color={tokens.textSecondary} strokeWidth={1.75} />
        <Text style={[styles.footerMeta, { color: tokens.textSecondary }]}>{copy.session.copyText}</Text>
      </Pressable>
      <Pressable onPress={onQuote} style={styles.footerBtn} hitSlop={6}>
        <Quote size={13} color={tokens.accentText} strokeWidth={1.75} />
        <Text style={[styles.footerMeta, { color: tokens.accentText }]}>{copy.workbench.quoteAppend}</Text>
      </Pressable>
    </View>
  );
}

export function QuoteSnippetSheet({
  visible,
  text,
  tokens,
  copy,
  onClose,
  onPickSnippet,
}: {
  readonly visible: boolean;
  readonly text: string;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onClose: () => void;
  readonly onPickSnippet: (snippetText: string) => void;
}) {
  const [draft, setDraft] = useState("");
  useEffect(() => {
    if (visible) setDraft(text.trim());
  }, [visible, text]);

  const paragraphs = useMemo(
    () =>
      text
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter((p) => p.length > 0)
        .slice(0, 8),
    [text]
  );

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker="QUOTE // SNIPPET"
      title={copy.workbench.quoteAppend}
      closeLabel={copy.workbench.closePopover}
      footer={
        <Pressable
          onPress={() => {
            if (!draft.trim()) return;
            onPickSnippet(draft.trim());
            onClose();
          }}
          style={[styles.btnFullPrimary, { backgroundColor: tokens.accent }]}
        >
          <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
            {copy.workbench.quoteAppend}
          </Text>
        </Pressable>
      }
    >
      <ScrollView contentContainerStyle={styles.sheetScroll} keyboardShouldPersistTaps="handled">
        {paragraphs.length > 1 ? (
          <View style={styles.chipWrap}>
            {paragraphs.map((p, i) => (
              <Pressable
                key={i}
                onPress={() => setDraft(p)}
                style={[styles.paraChip, { backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
              >
                <Text style={[styles.metaText, { color: tokens.textPrimary }]} numberOfLines={2}>
                  {p}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
        <TextInput
          value={draft}
          onChangeText={setDraft}
          multiline
          placeholderTextColor={tokens.textSecondary}
          style={[styles.quoteInput, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
        />
      </ScrollView>
    </BottomSheet>
  );
}

export function InlinePermissionCard({
  session,
  tokens,
  copy,
  onRespond,
}: {
  readonly session: SessionSummary;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onRespond: (payload: Readonly<Record<string, unknown>>) => Promise<boolean>;
}) {
  const [denyDraft, setDenyDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const perm = (session.pendingPermission && typeof session.pendingPermission === "object"
    ? session.pendingPermission
    : null) as Record<string, unknown> | null;
  if (!perm) return null;

  const rawOpts = Array.isArray(perm.options) ? (perm.options as Record<string, unknown>[]) : [];
  const basePayload: Record<string, unknown> = {
    taskId: String((session as unknown as Record<string, unknown>).activeTaskId || perm.taskId || ""),
    requestId: String(perm.requestId || perm.id || ""),
    interactionType: String(perm.interactionType || ""),
    trajectoryId: String(perm.trajectoryId || ""),
    stepIndex: perm.stepIndex,
    absolutePathUri: String(perm.absolutePathUri || ""),
    proposedCommandLine: String(perm.proposedCommandLine || ""),
  };

  const send = async (patch: Record<string, unknown>) => {
    if (busy) return;
    setBusy(true);
    await onRespond({ ...basePayload, ...patch });
    setBusy(false);
  };

  return (
    <View style={[styles.inlineCard, { borderLeftColor: tokens.statusWaiting, backgroundColor: tokens.bgSecondary }]}>
      <Text style={[styles.inlineCardTitle, { color: tokens.textPrimary }]}>
        {String(perm.title || perm.toolName || copy.session.permissionTitle)}
      </Text>
      {perm.command || perm.description ? (
        <Text style={[styles.metaText, { color: tokens.textSecondary }]} numberOfLines={3}>
          {String(perm.command || perm.description)}
        </Text>
      ) : null}
      {perm.allowDenyInstruction ? (
        <TextInput
          value={denyDraft}
          onChangeText={setDenyDraft}
          placeholder={copy.session.agDenyPlaceholder}
          placeholderTextColor={tokens.textSecondary}
          style={[styles.cardInput, { color: tokens.textPrimary, backgroundColor: tokens.bgApp, borderColor: tokens.border }]}
        />
      ) : null}
      <View style={styles.chipWrap}>
        {rawOpts.length > 0 ? (
          rawOpts.map((opt, idx) => {
            const optionId = String(opt.optionId || opt.id || `opt_${idx}`);
            const kind = String(opt.kind || "");
            const isAllow = typeof opt.allow === "boolean" ? opt.allow : kind.startsWith("allow");
            const isReject = kind.startsWith("reject") || opt.allow === false;
            const labelKey = typeof opt.labelKey === "string" ? opt.labelKey : "";
            const labelVal = labelKey ? (copy.session as unknown as Record<string, unknown>)[labelKey] : "";
            const label = (typeof labelVal === "string" && labelVal) || String(opt.name || opt.label || optionId);
            return (
              <Pressable
                key={optionId}
                disabled={busy}
                onPress={() =>
                  void send({
                    optionId,
                    ...(typeof opt.allow === "boolean" ? { allow: opt.allow } : {}),
                    ...(opt.scope ? { scope: String(opt.scope) } : {}),
                    cancelled: false,
                    ...(opt.allow === false && denyDraft.trim() ? { userDenyInstruction: denyDraft.trim() } : {}),
                  })
                }
                style={[
                  styles.actionBtn,
                  isAllow && !isReject
                    ? { backgroundColor: tokens.accent }
                    : isReject
                      ? { borderWidth: StyleSheet.hairlineWidth, borderColor: tokens.statusError }
                      : { borderWidth: StyleSheet.hairlineWidth, borderColor: tokens.border },
                ]}
              >
                <Text
                  style={[
                    styles.actionBtnText,
                    { color: isAllow && !isReject ? tokens.accentForeground : isReject ? tokens.statusError : tokens.textPrimary },
                  ]}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })
        ) : (
          <>
            <Pressable
              disabled={busy}
              onPress={() => void send({ optionId: "allow_once", allow: true, scope: "once", cancelled: false })}
              style={[styles.actionBtn, { backgroundColor: tokens.accent }]}
            >
              <Text style={[styles.actionBtnText, { color: tokens.accentForeground }]}>
                {copy.session.agAllowOnce}
              </Text>
            </Pressable>
            <Pressable
              disabled={busy}
              onPress={() => void send({ optionId: "allow_session", allow: true, scope: "session", cancelled: false })}
              style={[styles.actionBtn, { borderWidth: StyleSheet.hairlineWidth, borderColor: tokens.accentBorder }]}
            >
              <Text style={[styles.actionBtnText, { color: tokens.accentText }]}>
                {copy.session.agAllowConversation}
              </Text>
            </Pressable>
            <Pressable
              disabled={busy}
              onPress={() =>
                void send({
                  optionId: "deny",
                  allow: false,
                  scope: "once",
                  cancelled: false,
                  ...(denyDraft.trim() ? { userDenyInstruction: denyDraft.trim() } : {}),
                })
              }
              style={[styles.actionBtn, { borderWidth: StyleSheet.hairlineWidth, borderColor: tokens.statusError }]}
            >
              <Text style={[styles.actionBtnText, { color: tokens.statusError }]}>
                {copy.session.agDeny}
              </Text>
            </Pressable>
          </>
        )}
      </View>
    </View>
  );
}

export function InlineAskQuestionCard({
  session,
  tokens,
  copy,
  onSubmit,
  onFillInput,
}: {
  readonly session: SessionSummary;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onSubmit: (input: {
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
  }) => Promise<boolean>;
  readonly onFillInput?: (text: string) => void;
}) {
  const pq = (session.pendingQuestion && typeof session.pendingQuestion === "object"
    ? session.pendingQuestion
    : null) as Record<string, unknown> | null;
  const isVerify = Boolean(pq?.resultVerification);
  const rawQuestions = useMemo(() => {
    if (!pq || isVerify) return [] as Record<string, unknown>[];
    if (Array.isArray(pq.questions) && pq.questions.length > 0) {
      return pq.questions as Record<string, unknown>[];
    }
    return [
      {
        id: String(pq.id || pq.requestId || session.id),
        header: String(pq.header || ""),
        question: String(pq.question || pq.title || copy.session.waitingUserInput),
        multiSelect: Boolean(pq.multiSelect || pq.isMultiSelect),
        options: Array.isArray(pq.options) ? pq.options : [],
      },
    ];
  }, [pq, isVerify, session.id, copy.session.waitingUserInput]);

  const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>({});
  const [writeIns, setWriteIns] = useState<Record<string, string>>({});
  const [verifyDraft, setVerifyDraft] = useState("");
  const [busy, setBusy] = useState(false);

  if (!pq) return null;

  if (isVerify) {
    const canVerify = Boolean(verifyDraft.trim()) && !busy;
    return (
      <View style={[styles.askCardFrame, { borderColor: tokens.accentBorder, backgroundColor: tokens.bgSecondary }]}>
        <View style={styles.askHeadRow}>
          <View style={[styles.askDot, { backgroundColor: tokens.accent }]} />
          <Text style={[styles.askHeadTitle, { color: tokens.accentText }]}>
            {copy.session.askCardTitle}
          </Text>
        </View>
        <Text style={[styles.inlineCardTitle, { color: tokens.textPrimary }]}>
          {String(pq.question || pq.title || copy.session.verifyResultQuestion)}
        </Text>
        <TextInput
          value={verifyDraft}
          onChangeText={setVerifyDraft}
          multiline
          placeholder={copy.session.askCustomPlaceholder}
          placeholderTextColor={tokens.textSecondary}
          style={[styles.cardInput, { color: tokens.textPrimary, backgroundColor: tokens.bgApp, borderColor: tokens.border }]}
        />
        <Pressable
          disabled={!canVerify}
          onPress={() => {
            if (!canVerify) return;
            setBusy(true);
            void onSubmit({ answers: [], verifyText: verifyDraft.trim() }).then((ok) => {
              setBusy(false);
              if (ok) setVerifyDraft("");
            });
          }}
          style={[styles.btnFullPrimary, { backgroundColor: tokens.accent, opacity: canVerify ? 1 : 0.45 }]}
        >
          <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
            {copy.session.verifyResultSend}
          </Text>
        </Pressable>
      </View>
    );
  }

  if (rawQuestions.length === 0) return null;

  const canSend = rawQuestions.some((q, idx) => {
    const qid = String(q.id || `q_${idx}`);
    return (selectedMap[qid] || []).length > 0 || Boolean((writeIns[qid] || "").trim());
  });

  const buildSummaryText = () =>
    rawQuestions
      .map((q, idx) => {
        const qid = String(q.id || `q_${idx}`);
        const opts = (Array.isArray(q.options) ? q.options : []).map((o, oi) => {
          if (typeof o === "string") return { id: String(oi), text: o };
          const rec = o as Record<string, unknown>;
          return { id: String(rec.id || rec.label || oi), text: String(rec.label || rec.text || rec.value || oi) };
        });
        const selIds = selectedMap[qid] || [];
        const parts = opts.filter((o) => selIds.includes(o.id)).map((o) => o.text);
        if ((writeIns[qid] || "").trim()) parts.push((writeIns[qid] || "").trim());
        return parts.join(", ");
      })
      .filter(Boolean)
      .join("\n");

  const handleSend = async () => {
    if (!canSend || busy) return;
    setBusy(true);
    const answers = rawQuestions.map((q, idx) => {
      const qid = String(q.id || `q_${idx}`);
      const opts = (Array.isArray(q.options) ? q.options : []).map((o, oi) => {
        if (typeof o === "string") return { id: String(oi), text: o };
        const rec = o as Record<string, unknown>;
        return { id: String(rec.id || rec.label || oi), text: String(rec.label || rec.text || rec.value || oi) };
      });
      const selIds = selectedMap[qid] || [];
      const selLabels = opts.filter((o) => selIds.includes(o.id)).map((o) => o.text);
      return {
        questionId: qid,
        question: String(q.question || q.title || ""),
        options: opts,
        isMultiSelect: Boolean(q.multiSelect || q.isMultiSelect),
        selectedOptionIds: selIds,
        selectedLabels: selLabels,
        writeIn: (writeIns[qid] || "").trim(),
      };
    });
    const ok = await onSubmit({ answers });
    setBusy(false);
    if (ok) {
      setSelectedMap({});
      setWriteIns({});
    }
  };

  return (
    <View style={[styles.askCardFrame, { borderColor: tokens.accentBorder, backgroundColor: tokens.bgSecondary }]}>
      <View style={styles.askHeadRow}>
        <View style={[styles.askDot, { backgroundColor: tokens.accent }]} />
        <Text style={[styles.askHeadTitle, { color: tokens.accentText }]}>
          {copy.session.askCardTitle}
        </Text>
      </View>
      {rawQuestions.map((q, idx) => {
        const qid = String(q.id || `q_${idx}`);
        const headerTag = String(q.header || "").trim();
        const isMulti = Boolean(q.multiSelect || q.isMultiSelect);
        const opts = (Array.isArray(q.options) ? q.options : []).map((o, oi) => {
          if (typeof o === "string") return { id: String(oi), text: o, description: "" };
          const rec = o as Record<string, unknown>;
          return {
            id: String(rec.id || rec.label || oi),
            text: String(rec.label || rec.text || rec.value || oi),
            description: String(rec.description || ""),
          };
        });
        const chosen = selectedMap[qid] || [];
        return (
          <View key={qid} style={styles.qBlock}>
            <View style={styles.askMetaRow}>
              {headerTag ? (
                <View style={[styles.askBadge, { backgroundColor: tokens.bgApp, borderColor: tokens.border }]}>
                  <Text style={[styles.askBadgeText, { color: tokens.textPrimary }]}>{headerTag}</Text>
                </View>
              ) : null}
              <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
                {isMulti ? copy.session.askMultiHint : copy.session.askSingleHint}
              </Text>
            </View>
            <Text style={[styles.inlineCardTitle, { color: tokens.textPrimary }]}>
              {String(q.question || q.title || copy.session.waitingUserInput)}
            </Text>
            {opts.length > 0 ? (
              <View style={styles.askOptList}>
                {opts.map((opt, oi) => {
                  const active = chosen.includes(opt.id);
                  return (
                    <Pressable
                      key={opt.id}
                      onPress={() =>
                        setSelectedMap((prev) => {
                          const cur = prev[qid] || [];
                          if (isMulti) {
                            return { ...prev, [qid]: active ? cur.filter((x) => x !== opt.id) : [...cur, opt.id] };
                          }
                          return { ...prev, [qid]: active ? [] : [opt.id] };
                        })
                      }
                      style={[
                        styles.askOptCard,
                        {
                          borderColor: active ? tokens.accentBorder : tokens.border,
                          backgroundColor: active ? tokens.accentSoftBg : tokens.bgApp,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.askCheckBox,
                          {
                            borderRadius: isMulti ? 3 : 999,
                            borderColor: active ? tokens.accentBorder : tokens.textSecondary,
                            backgroundColor: active ? tokens.accent : "transparent",
                          },
                        ]}
                      >
                        {active ? <Check size={12} color={tokens.accentForeground} strokeWidth={2.6} /> : null}
                      </View>
                      <View style={styles.flex}>
                        <Text style={[styles.askOptTitle, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                          {`${oi + 1}. ${opt.text}`}
                        </Text>
                        {opt.description ? (
                          <Text style={[styles.metaText, { color: tokens.textSecondary }]} numberOfLines={2}>
                            {opt.description}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
            <View style={[styles.askOptCard, { borderColor: tokens.border, backgroundColor: tokens.bgApp }]}>
              <View style={styles.flex}>
                <Text style={[styles.askOptTitle, { color: tokens.textPrimary }]}>
                  {copy.session.askOtherOption}
                </Text>
                <TextInput
                  value={writeIns[qid] || ""}
                  onChangeText={(val) => setWriteIns((prev) => ({ ...prev, [qid]: val }))}
                  placeholder={copy.session.askOtherPlaceholder}
                  placeholderTextColor={tokens.textSecondary}
                  style={[styles.cardInput, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
                />
              </View>
            </View>
          </View>
        );
      })}
      <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
        {copy.session.askReplyHint}
      </Text>
      <View style={styles.askFooterRow}>
        <Pressable
          disabled={!canSend || busy}
          onPress={() => void handleSend()}
          style={[
            styles.btnFullPrimary,
            styles.flex,
            { backgroundColor: tokens.accent, opacity: canSend && !busy ? 1 : 0.48 },
          ]}
        >
          <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
            {copy.session.askSendReply}
          </Text>
        </Pressable>
        {onFillInput ? (
          <Pressable
            onPress={() => {
              const summary = buildSummaryText();
              onFillInput(summary || copy.session.askOtherPlaceholder);
            }}
            style={[styles.btnSecondary, { borderColor: tokens.border, backgroundColor: tokens.bgApp }]}
          >
            <Text style={[styles.actionBtnText, { color: tokens.textPrimary }]}>
              {copy.session.askFillInput}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export function InlinePersistedQuestionCard({
  question,
  tokens,
  copy,
  onAnswer,
  onDismiss,
}: {
  readonly question: PendingAskQuestion;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onAnswer: (questionId: string, payload: { selectedOptions: string[]; freeText: string }) => Promise<boolean>;
  readonly onDismiss: (questionId: string) => Promise<boolean>;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [freeText, setFreeText] = useState("");
  const [busy, setBusy] = useState(false);
  const qRec = question as unknown as Record<string, unknown>;
  const qid = String(qRec.id || qRec.questionId || "");
  const title = String(qRec.title || qRec.question || copy.session.askCardTitle);
  const summary = String(qRec.contextSummary || "");
  const opts = Array.isArray(qRec.options) ? (qRec.options as unknown[]).map((o) => String(o || "")).filter(Boolean) : [];
  const isMulti = Boolean(qRec.multiSelect || qRec.isMultiSelect);
  const canSend = (selected.length > 0 || Boolean(freeText.trim())) && !busy;

  return (
    <View style={[styles.askCardFrame, { borderColor: tokens.accentBorder, backgroundColor: tokens.bgSecondary }]}>
      <View style={styles.askHeadRow}>
        <View style={[styles.askDot, { backgroundColor: tokens.accent }]} />
        <Text style={[styles.askHeadTitle, { color: tokens.accentText }]}>
          {copy.workbench.rooms.askPendingBadge}
        </Text>
        <View style={styles.flex} />
        <Pressable disabled={busy} onPress={() => void onDismiss(qid)} hitSlop={6}>
          <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
            {copy.workbench.rooms.askDismissBtn}
          </Text>
        </Pressable>
      </View>
      <Text style={[styles.inlineCardTitle, { color: tokens.textPrimary }]}>{title}</Text>
      {summary ? (
        <Text style={[styles.metaText, { color: tokens.textSecondary }]}>{summary}</Text>
      ) : null}
      {opts.length > 0 ? (
        <View style={styles.chipWrap}>
          {opts.map((opt) => {
            const active = selected.includes(opt);
            return (
              <Pressable
                key={opt}
                onPress={() =>
                  setSelected((prev) =>
                    isMulti ? (active ? prev.filter((x) => x !== opt) : [...prev, opt]) : active ? [] : [opt]
                  )
                }
                style={[
                  styles.actionBtn,
                  active
                    ? { backgroundColor: tokens.accent }
                    : { backgroundColor: tokens.bgApp, borderWidth: StyleSheet.hairlineWidth, borderColor: tokens.border },
                ]}
              >
                <Text style={[styles.actionBtnText, { color: active ? tokens.accentForeground : tokens.textPrimary }]}>
                  {opt}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      <TextInput
        value={freeText}
        onChangeText={setFreeText}
        placeholder={copy.workbench.rooms.askFreeTextPlaceholder}
        placeholderTextColor={tokens.textSecondary}
        style={[styles.cardInput, { color: tokens.textPrimary, backgroundColor: tokens.bgApp, borderColor: tokens.border }]}
      />
      <Pressable
        disabled={!canSend}
        onPress={() => {
          if (!canSend) return;
          setBusy(true);
          void onAnswer(qid, { selectedOptions: selected, freeText: freeText.trim() }).then((ok) => {
            setBusy(false);
            if (ok) {
              setSelected([]);
              setFreeText("");
            }
          });
        }}
        style={[styles.btnFullPrimary, { backgroundColor: tokens.accent, opacity: canSend ? 1 : 0.48 }]}
      >
        <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
          {copy.workbench.rooms.askSubmitBtn}
        </Text>
      </Pressable>
    </View>
  );
}

export function ReadonlyLaunchBanner({
  engine,
  engineLabel,
  launching,
  tokens,
  copy,
  onLaunch,
}: {
  readonly engine: string;
  readonly engineLabel: string;
  readonly launching: boolean;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onLaunch: () => void;
}) {
  const hint = copy.workbench.rooms.readonlyNotRunningHint.replace("{engine}", engineLabel);
  const btnText = launching
    ? copy.workbench.rooms.launchingEngineBtn
    : copy.workbench.rooms.launchEngineFullBtn.replace("{engine}", engineLabel);

  return (
    <View style={[styles.launchBanner, { backgroundColor: tokens.bgSecondary, borderTopColor: tokens.border }]}>
      <EngineBrandIcon engine={engine} size={18} monoColor={tokens.textSecondary} />
      <Text style={[styles.metaText, styles.flex, { color: tokens.textSecondary }]} numberOfLines={2}>
        {hint}
      </Text>
      <Pressable
        disabled={launching}
        onPress={onLaunch}
        style={[styles.actionBtn, styles.launchBtn, { backgroundColor: tokens.accent, opacity: launching ? 0.6 : 1 }]}
      >
        {launching ? (
          <ActivityIndicator size="small" color={tokens.accentForeground} />
        ) : (
          <Play size={13} color={tokens.accentForeground} />
        )}
        <Text style={[styles.actionBtnText, { color: tokens.accentForeground }]}>{btnText}</Text>
      </Pressable>
    </View>
  );
}

export function BotEmptySuggestionsCard({
  botName,
  tokens,
  copy,
  onPickPrompt,
}: {
  readonly botName: string;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly onPickPrompt: (prompt: string) => void;
}) {
  const r = copy.workbench.rooms;
  const suggestions = [
    {
      label: r.botFirstRunSuggestTemplateLabel.replace("{name}", botName),
      prompt: r.botFirstRunSuggestTemplatePrompt.replace("{name}", botName),
    },
    { label: r.botFirstRunSuggestChangesLabel, prompt: r.botFirstRunSuggestChangesPrompt },
    { label: r.botFirstRunSuggestRisksLabel, prompt: r.botFirstRunSuggestRisksPrompt },
  ];

  return (
    <View style={styles.emptySuggestWrap}>
      <Text style={[styles.emptySuggestTitle, { color: tokens.textPrimary }]}>{botName}</Text>
      <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
        {copy.session.selectHint}
      </Text>
      <View style={styles.chipWrap}>
        {suggestions.map((sg, idx) => (
          <Pressable
            key={idx}
            onPress={() => onPickPrompt(sg.prompt)}
            style={[styles.paraChip, { backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
          >
            <Text style={[styles.metaText, { color: tokens.accentText }]}>{sg.label}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  userBubble: {
    alignSelf: "flex-end",
    maxWidth: "86%",
    borderRadius: 3,
    borderRightWidth: 3,
    paddingHorizontal: 11,
    paddingVertical: 9,
    marginBottom: 8,
    gap: 5,
  },
  userText: {
    fontSize: 14,
    lineHeight: 20,
  },
  inlineCode: {
    fontFamily: "monospace",
    fontSize: DESIGN_METRICS.minFontSizePx,
    paddingHorizontal: 3,
    borderRadius: 2,
  },
  inlineToggle: {
    alignSelf: "flex-start",
    paddingTop: 2,
  },
  inlineToggleText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  skillChipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
    marginTop: 2,
  },
  skillChip: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 2,
  },
  skillChipText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  skillDetailBox: {
    borderLeftWidth: 2,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 2,
    gap: 2,
  },
  metaText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    lineHeight: 18,
  },
  handoffRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginVertical: 10,
  },
  handoffLine: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  handoffPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  processRail: {
    borderLeftWidth: 1.5,
    paddingLeft: 10,
    paddingVertical: 3,
    marginBottom: 8,
    gap: 4,
  },
  processHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  processTitle: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
    flexShrink: 1,
  },
  processDur: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  stepList: {
    gap: 3,
    paddingTop: 2,
  },
  stepRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingVertical: 5,
  },
  stepTitle: {
    flex: 1,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  diffCounts: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  diffAdd: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  diffDel: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  runningLiveRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingTop: 2,
  },
  livePulseDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  collabCard: {
    alignSelf: "center",
    width: "96%",
    borderLeftWidth: 2,
    borderRadius: 3,
    paddingHorizontal: 10,
    paddingVertical: 7,
    marginVertical: 4,
    gap: 3,
  },
  collabHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  collabTitle: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
    flexShrink: 1,
  },
  collabJump: {
    paddingHorizontal: 4,
  },
  turnFooter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingTop: 4,
  },
  footerMeta: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  footerBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  sheetScroll: {
    paddingHorizontal: 14,
    paddingTop: 8,
    paddingBottom: 16,
    gap: 10,
  },
  detailSection: {
    gap: 4,
  },
  detailHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  sectionLabel: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  preBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    padding: 8,
    maxHeight: 260,
  },
  preText: {
    fontFamily: "monospace",
    fontSize: DESIGN_METRICS.minFontSizePx,
    lineHeight: 18,
  },
  chipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  paraChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    maxWidth: "100%",
  },
  quoteInput: {
    minHeight: 96,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    fontSize: 14,
    textAlignVertical: "top",
  },
  inlineCard: {
    borderLeftWidth: 2.5,
    borderRadius: 3,
    padding: 10,
    marginVertical: 6,
    gap: 8,
  },
  inlineCardTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  qBlock: {
    gap: 6,
  },
  cardInput: {
    minHeight: 38,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 14,
  },
  actionBtn: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 3,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  actionBtnText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  btnFullPrimary: {
    height: 40,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  btnPrimaryText: {
    fontSize: 14,
    fontWeight: "700",
  },
  launchBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  launchBtn: {
    paddingHorizontal: 12,
  },
  emptySuggestWrap: {
    paddingVertical: 32,
    paddingHorizontal: 16,
    alignItems: "center",
    gap: 10,
  },
  emptySuggestTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  askCardFrame: {
    borderWidth: 1,
    borderRadius: 3,
    padding: 12,
    marginVertical: 8,
    gap: 8,
  },
  askHeadRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  askDot: {
    width: 8,
    height: 8,
    borderRadius: 999,
  },
  askHeadTitle: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "700",
  },
  askMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  askBadge: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  askBadgeText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  askOptList: {
    gap: 6,
  },
  askOptCard: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 9,
    borderWidth: 1,
    borderRadius: 3,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  askCheckBox: {
    width: 18,
    height: 18,
    marginTop: 2,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  askOptTitle: {
    fontSize: 14,
    fontWeight: "600",
    lineHeight: 20,
  },
  askFooterRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingTop: 2,
  },
  btnSecondary: {
    height: 40,
    paddingHorizontal: 14,
    borderWidth: 1,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
});
