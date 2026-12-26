import type {
  BackgroundTaskSummary,
  BotRecord,
  ClientCapabilities,
  EngineCatalogEntry,
  HandoffCandidate,
  LocalSkillEntry,
  ModelOption,
  OptimisticHandoffMeta,
  PermModeState,
  QuotaTelemetry,
  RunningSendMode,
  SessionAttachment,
  SessionDetail,
  SessionPinScope,
  SessionSnippet,
  StopMode,
  SubagentSummary,
} from "../types/domain.js";
import { BOT_DRAFT_SESSION_PREFIX, getSessionPinScope } from "../orchestration/home-list.js";

export type ChatHeaderKind = "empty" | "active-session" | "bot-draft" | "new-draft" | "room";

export type ChatTopbarActionId =
  | "net-alert"
  | "subagents"
  | "share"
  | "stop"
  | "workspace"
  | "new-session"
  | "bot-edit"
  | "more-or-pin";

export const PHONE_TOPBAR_ACTION_ORDER: readonly ChatTopbarActionId[] = Object.freeze([
  "net-alert",
  "subagents",
  "share",
  "stop",
  "workspace",
  "new-session",
  "more-or-pin",
]);

export interface TopbarActionDescriptor {
  readonly id: ChatTopbarActionId;
  readonly visible: boolean;
  readonly active?: boolean;
  readonly disabled?: boolean;
  readonly icon: "alert" | "users" | "share" | "stop" | "panel-right" | "plus" | "settings" | "pin" | "more";
  readonly badgeText?: string;
  readonly hasRunning?: boolean;
  readonly stopMode?: StopMode;
  readonly pinScope?: SessionPinScope;
}

export interface ChatTopbarInput {
  readonly kind?: ChatHeaderKind;
  readonly detail?: SessionDetail | null;
  readonly linkedBot?: BotRecord | null;
  readonly roomTitle?: string;
  readonly roomId?: string;
  readonly draftProjectLabel?: string;
  readonly isPhoneViewport?: boolean;
  readonly isRemoteDeviceSelected?: boolean;
  readonly rightPanelOpen?: boolean;
  readonly rightTab?: string;
  readonly stopping?: boolean;
  readonly hasNetAlert?: boolean;
  readonly capabilities?: ClientCapabilities;
  readonly externalBotCapsAvailable?: boolean;
  readonly subagents?: readonly SubagentSummary[];
  readonly sessionReturnParentId?: string;
  readonly sessionReturnParentTitle?: string;
}

export interface ChatTopbarState {
  readonly kind: ChatHeaderKind;
  readonly leftSlots: {
    readonly showBack: boolean;
    readonly showBotAvatar: boolean;
    readonly botAvatarInteractive: boolean;
    readonly botId: string;
    readonly hierarchyParentId: string;
    readonly hierarchyParentTitle: string;
    readonly title: string;
    readonly engine: string;
    readonly showStatusPill: boolean;
    readonly statusPillKind: "" | "running" | "waiting" | "error" | "stopping";
    readonly shortCwd: string;
  };
  readonly rightActions: readonly TopbarActionDescriptor[];
  readonly visibleRightActionIds: readonly ChatTopbarActionId[];
}

export type ComposerMode = "agents-disabled" | "readonly-launchable" | "readonly" | "editable";
export type ComposerComboKind = "" | "plus" | "mention" | "skills" | "draft-engine" | "draft-project" | "composer-model" | "composer-ag-perm";
export type PlusMenuItemId = "upload-file" | "take-photo" | "mention-file" | "skills" | "save-env-secret";
export type ComposerRightControlId = "dual-ring-quota" | "perm-shield" | "draft-engine" | "model-pill" | "primary-action";
export type PrimaryActionKind = "send" | "queue-send" | "sending" | "stop-hard" | "stop-queue" | "stop-unsupported";

export const PLUS_MENU_ORDER: readonly PlusMenuItemId[] = Object.freeze([
  "upload-file",
  "take-photo",
  "mention-file",
  "skills",
  "save-env-secret",
]);

export const COMPOSER_RIGHT_CONTROL_ORDER: readonly ComposerRightControlId[] = Object.freeze([
  "dual-ring-quota",
  "perm-shield",
  "draft-engine",
  "model-pill",
  "primary-action",
]);

export const FULL_AUTO_PERM_MODES: ReadonlySet<string> = new Set([
  "turbo",
  "bypassPermissions",
  "never",
  "yolo",
  "danger-full-access",
  "auto_approve",
]);

export interface ComposerRightControlDescriptor {
  readonly id: ComposerRightControlId;
  readonly visible: boolean;
  readonly active?: boolean;
  readonly disabled?: boolean;
  readonly label?: string;
  readonly primaryKind?: PrimaryActionKind;
  readonly isFullAutoPerm?: boolean;
  readonly handoffArmed?: boolean;
  readonly quota?: QuotaTelemetry | null;
}

export interface ChatComposerInput {
  readonly detail: SessionDetail | null;
  readonly draft?: string;
  readonly capabilities?: ClientCapabilities;
  readonly engines?: readonly EngineCatalogEntry[];
  readonly launchingEngines?: ReadonlySet<string> | readonly string[];
  readonly openCombo?: ComposerComboKind;
  readonly selectedSkills?: readonly string[];
  readonly selectedCapabilities?: readonly string[];
  readonly selectedPresets?: readonly string[];
  readonly attachments?: readonly SessionAttachment[];
  readonly snippets?: readonly SessionSnippet[];
  readonly sending?: boolean;
  readonly stopping?: boolean;
  readonly inflightSend?: boolean;
  readonly runningSendMode?: RunningSendMode;
  readonly pendingHandoff?: OptimisticHandoffMeta | null;
  readonly hasActiveWorkspaceCwd?: boolean;
  readonly permMode?: PermModeState | null;
  readonly selectedModel?: string;
  readonly selectedEffort?: string;
  readonly engineCatalog?: EngineCatalogEntry | null;
  readonly handoffCandidates?: readonly HandoffCandidate[];
  readonly quotaTelemetry?: QuotaTelemetry | null;
  readonly backgroundTasks?: readonly BackgroundTaskSummary[];
  readonly secretWarningDetected?: boolean;
}

export interface ChatComposerState {
  readonly mode: ComposerMode;
  readonly launchableEngine: string;
  readonly isLaunchingEngine: boolean;
  readonly backgroundTasksCount: number;
  readonly queuedCount: number;
  readonly willQueueOnSend: boolean;
  readonly showModeHint: boolean;
  readonly showSecretBanner: boolean;
  readonly attachedToolCount: number;
  readonly plusButton: {
    readonly isOpen: boolean;
    readonly icon: "plus" | "close";
    readonly hasGoldDot: boolean;
    readonly menuOrder: readonly PlusMenuItemId[];
    readonly disabledMenuItems: readonly PlusMenuItemId[];
  };
  readonly hasElasticSpacer: true;
  readonly rightControls: readonly ComposerRightControlDescriptor[];
  readonly visibleRightControlIds: readonly ComposerRightControlId[];
  readonly primaryActionKind: PrimaryActionKind;
  readonly modelDisplayText: string;
  readonly modelFamilies: readonly ModelFamilyItem[];
}

export interface ModelFamilyItem {
  readonly id: string;
  readonly familyKey: string;
  readonly label: string;
  readonly isActive: boolean;
  readonly isDefault: boolean;
  readonly tag?: string;
}

export interface InlineTriggerMatch {
  readonly triggerChar: "/" | "@";
  readonly triggerIndex: number;
  readonly query: string;
}

export function shortWorkspacePath(rawPath: string | undefined): string {
  const clean = String(rawPath || "").trim().replace(/[\\/]+$/, "");
  if (!clean) return "";
  const parts = clean.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return parts.join("/");
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

export function isBotDraftSessionId(id: string | undefined): boolean {
  return String(id || "").startsWith(BOT_DRAFT_SESSION_PREFIX);
}

export function isDraftSessionDetail(detail: SessionDetail | null | undefined): boolean {
  if (!detail) return false;
  return detail.id === "__draft__" || String(detail.id || "").startsWith("__draft__:");
}

export function isBotDraftSessionDetail(detail: SessionDetail | null | undefined): boolean {
  if (!detail) return false;
  return isBotDraftSessionId(detail.id) || Boolean(detail.botId && !detail.sessionId);
}

export function isExternalBotDetail(
  detail: SessionDetail | null | undefined,
  linkedBot?: BotRecord | null
): boolean {
  if (!detail) return false;
  return detail.runtimeKind === "external" || linkedBot?.runtimeKind === "external";
}

export function resolveClientStopCapability(detail: SessionDetail | null | undefined): {
  readonly stopMode: StopMode;
  readonly remoteStopSupported: boolean;
  readonly canStop: boolean;
} {
  if (!detail) {
    return { stopMode: "unsupported", remoteStopSupported: false, canStop: false };
  }
  const explicit = detail.stopMode;
  if (explicit === "hard" || explicit === "queue_only" || explicit === "unsupported") {
    return {
      stopMode: explicit,
      remoteStopSupported:
        typeof detail.remoteStopSupported === "boolean"
          ? detail.remoteStopSupported
          : explicit === "hard",
      canStop: explicit === "hard" ? Boolean(detail.canStop) : explicit === "queue_only",
    };
  }
  if (detail.canStop) {
    return { stopMode: "hard", remoteStopSupported: true, canStop: true };
  }
  if (Number(detail.queuedCount ?? 0) > 0) {
    return { stopMode: "queue_only", remoteStopSupported: false, canStop: true };
  }
  return { stopMode: "unsupported", remoteStopSupported: false, canStop: false };
}

function stripAntigravityTierId(rawId: string): string {
  return rawId
    .trim()
    .replace(/-tiered-/gi, "-")
    .replace(/-(max|xhigh|high|medium|low|none)$/i, "");
}

function stripAntigravityTierLabel(rawLabel: string): string {
  return rawLabel.trim().replace(/\s*\((max|xhigh|high|medium|low|none)\)\s*$/i, "").trim();
}

export function collapseModelOptionsForPicker(
  engine: string,
  models: readonly ModelOption[],
  activeModel: string,
  defaultModel: string
): ModelFamilyItem[] {
  const normEngine = String(engine || "").trim().toLowerCase();
  const activeLow = activeModel.trim().toLowerCase();
  const defaultLow = defaultModel.trim().toLowerCase();

  if (normEngine !== "antigravity") {
    return models.map((m) => ({
      id: m.id,
      familyKey: m.id.toLowerCase(),
      label: m.label || m.id,
      isActive: Boolean(activeLow && m.id.toLowerCase() === activeLow),
      isDefault: Boolean(defaultLow && m.id.toLowerCase() === defaultLow),
      ...(m.tag ? { tag: m.tag } : {}),
    }));
  }

  const activeFamLow = activeModel ? stripAntigravityTierId(activeModel).toLowerCase() : "";
  const defaultFamLow = defaultModel ? stripAntigravityTierId(defaultModel).toLowerCase() : "";
  const groups = new Map<string, ModelFamilyItem & { _prio: number }>();

  for (const m of models) {
    const famId = stripAntigravityTierId(m.id);
    const famKey = famId.toLowerCase();
    const isExactActive = Boolean(activeLow && m.id.toLowerCase() === activeLow);
    const isExactDefault = Boolean(defaultLow && m.id.toLowerCase() === defaultLow);
    const prio = isExactActive ? 3 : isExactDefault ? 2 : /-medium$/i.test(m.id) ? 1 : 0;
    const baseLabel = stripAntigravityTierLabel(m.label || m.id) || m.label || m.id;
    const existing = groups.get(famKey);
    if (!existing) {
      groups.set(famKey, {
        id: m.id,
        familyKey: famKey,
        label: baseLabel,
        isActive: isExactActive || Boolean(activeFamLow && activeFamLow === famKey),
        isDefault: isExactDefault || Boolean(defaultFamLow && defaultFamLow === famKey),
        ...(m.tag ? { tag: m.tag } : {}),
        _prio: prio,
      });
    } else {
      const next: ModelFamilyItem & { _prio: number } = {
        ...existing,
        id: prio > existing._prio ? m.id : existing.id,
        _prio: Math.max(prio, existing._prio),
        isActive: existing.isActive || isExactActive,
        isDefault: existing.isDefault || isExactDefault,
        ...(existing.tag || m.tag ? { tag: existing.tag || m.tag } : {}),
      };
      groups.set(famKey, next);
    }
  }

  return [...groups.values()].map(({ _prio: _ignored, ...item }) => item);
}

/**
 * Resolves the 1:1 topbar slot & button order contract matching 390x844 mobile and desktop layouts.
 */
export function resolveChatTopbarState(input: ChatTopbarInput): ChatTopbarState {
  const detail = input.detail ?? null;
  const isPhone = Boolean(input.isPhoneViewport);
  const isRemote = Boolean(input.isRemoteDeviceSelected);
  const rightOpen = Boolean(input.rightPanelOpen);
  const agentsAllowed = Boolean(input.capabilities?.agents);
  const publicShareAllowed = input.capabilities?.publicShare !== false;
  const workspaceAction: TopbarActionDescriptor = {
    id: "workspace",
    visible: true,
    active: rightOpen,
    icon: "panel-right",
  };

  if (input.kind === "room" || input.roomId) {
    return {
      kind: "room",
      leftSlots: {
        showBack: isPhone,
        showBotAvatar: false,
        botAvatarInteractive: false,
        botId: "",
        hierarchyParentId: "",
        hierarchyParentTitle: "",
        title: input.roomTitle || input.roomId || "",
        engine: "room",
        showStatusPill: false,
        statusPillKind: "",
        shortCwd: "",
      },
      rightActions: [workspaceAction],
      visibleRightActionIds: ["workspace"],
    };
  }

  if (!detail || input.kind === "empty") {
    return {
      kind: "empty",
      leftSlots: {
        showBack: false,
        showBotAvatar: false,
        botAvatarInteractive: false,
        botId: "",
        hierarchyParentId: "",
        hierarchyParentTitle: "",
        title: "",
        engine: "",
        showStatusPill: false,
        statusPillKind: "",
        shortCwd: "",
      },
      rightActions: [workspaceAction],
      visibleRightActionIds: ["workspace"],
    };
  }

  if (input.kind === "bot-draft" || isBotDraftSessionDetail(detail)) {
    const botId = String(detail.botId || input.linkedBot?.botId || "");
    const external = isExternalBotDetail(detail, input.linkedBot);
    const botActions: TopbarActionDescriptor[] = [];
    if (!isRemote && !external) {
      botActions.push(
        { id: "share", visible: true, icon: "share" },
        { id: "bot-edit", visible: true, icon: "settings" }
      );
    } else if (!isRemote && external && input.externalBotCapsAvailable) {
      botActions.push({ id: "bot-edit", visible: true, icon: "settings" });
    }
    botActions.push(workspaceAction);
    return {
      kind: "bot-draft",
      leftSlots: {
        showBack: isPhone,
        showBotAvatar: true,
        botAvatarInteractive: !isRemote,
        botId,
        hierarchyParentId: "",
        hierarchyParentTitle: "",
        title: detail.title || input.linkedBot?.name || botId,
        engine: external ? String(input.linkedBot?.source || detail.source || "external") : String(detail.engine || ""),
        showStatusPill: false,
        statusPillKind: "",
        shortCwd: shortWorkspacePath(detail.cwd),
      },
      rightActions: botActions,
      visibleRightActionIds: botActions.filter((a) => a.visible).map((a) => a.id),
    };
  }

  if (input.kind === "new-draft" || isDraftSessionDetail(detail)) {
    return {
      kind: "new-draft",
      leftSlots: {
        showBack: isPhone,
        showBotAvatar: false,
        botAvatarInteractive: false,
        botId: "",
        hierarchyParentId: "",
        hierarchyParentTitle: "",
        title: detail.title || "",
        engine: detail.engine,
        showStatusPill: false,
        statusPillKind: "",
        shortCwd: input.draftProjectLabel || shortWorkspacePath(detail.cwd),
      },
      rightActions: [workspaceAction],
      visibleRightActionIds: ["workspace"],
    };
  }

  const st = String(detail.status || "ready").toLowerCase();
  const isStopping = Boolean(input.stopping);
  const statusPillKind: "" | "running" | "waiting" | "error" | "stopping" = isStopping
    ? "stopping"
    : st === "running" || st === "waiting" || st === "error"
      ? st
      : "";

  const subagents = input.subagents ?? detail.activeSubagents ?? [];
  const runningSubCount = subagents.filter((c) => c.status === "running" || c.status === "waiting").length;
  const stopCap = resolveClientStopCapability(detail);
  const isStoppable = st === "running" || st === "waiting";
  const showStop =
    agentsAllowed &&
    ((stopCap.stopMode === "hard" && stopCap.canStop && isStoppable) ||
      (stopCap.stopMode === "queue_only" && Number(detail.queuedCount ?? 0) > 0) ||
      (st === "running" && stopCap.stopMode === "unsupported"));

  const pinScope = getSessionPinScope(detail);
  const linkedBotId = String(input.linkedBot?.botId || detail.botId || "");
  const hierarchyParentId =
    (detail.isSubagent && detail.parentSessionId) ||
    (input.sessionReturnParentId && input.sessionReturnParentId !== detail.id ? input.sessionReturnParentId : "");
  const hierarchyParentTitle =
    (detail.isSubagent && detail.parentTitle) || input.sessionReturnParentTitle || "";

  // Locked right-side action ordering matching 390x844 mobile viewport contract:
  // net-alert -> subagents(N) -> share -> stop -> workspace -> new-session -> more-or-pin
  const rightActions: TopbarActionDescriptor[] = [
    {
      id: "net-alert",
      visible: Boolean(input.hasNetAlert),
      icon: "alert",
    },
    {
      id: "subagents",
      visible: subagents.length > 0,
      active: rightOpen && input.rightTab === "subagents",
      icon: "users",
      badgeText: runningSubCount > 0 ? `${runningSubCount}/${subagents.length}` : String(subagents.length),
      hasRunning: runningSubCount > 0,
    },
    {
      id: "share",
      visible: publicShareAllowed,
      icon: "share",
    },
    {
      id: "stop",
      visible: showStop,
      disabled: isStopping || stopCap.stopMode === "unsupported",
      icon: "stop",
      stopMode: stopCap.stopMode,
    },
    workspaceAction,
    {
      id: "new-session",
      visible: isPhone && agentsAllowed,
      icon: "plus",
    },
    {
      id: "more-or-pin",
      visible: true,
      active: Boolean(pinScope),
      icon: pinScope ? "pin" : "more",
      pinScope,
    },
  ];

  return {
    kind: "active-session",
    leftSlots: {
      showBack: isPhone,
      showBotAvatar: Boolean(linkedBotId),
      botAvatarInteractive: Boolean(linkedBotId && !isRemote),
      botId: linkedBotId,
      hierarchyParentId,
      hierarchyParentTitle,
      title: detail.title || input.linkedBot?.name || detail.id,
      engine: detail.engine,
      showStatusPill: Boolean(statusPillKind),
      statusPillKind,
      shortCwd: shortWorkspacePath(detail.cwd),
    },
    rightActions,
    visibleRightActionIds: rightActions.filter((a) => a.visible).map((a) => a.id),
  };
}

function isFullAutoPermissionMode(engine: string, mode: string): boolean {
  if (FULL_AUTO_PERM_MODES.has(mode)) return true;
  const eng = engine.trim().toLowerCase();
  return mode === "auto" && (eng === "opencode" || eng === "mimo" || eng === "pi");
}

/**
 * Resolves the 1:1 two-row composer state machine & locked control order:
 * left '+' (morphs to 'x' when open, shows gold dot when extras attached)
 * -> elastic spacer
 * -> right [dual-ring-quota][perm-shield][draft-engine?][model-pill][send/stop]
 */
export function resolveChatComposerState(input: ChatComposerInput): ChatComposerState {
  const detail = input.detail;
  const draft = String(input.draft || "");
  const agentsAllowed = Boolean(input.capabilities?.agents);
  const backgroundTasksCount = (input.backgroundTasks ?? detail?.activeBackgroundTasks ?? []).length;
  const queuedCount = Number(detail?.queuedCount ?? 0);
  const attachedToolCount =
    (input.selectedSkills?.length ?? 0) +
    (input.selectedCapabilities?.length ?? 0) +
    (input.selectedPresets?.length ?? 0) +
    (input.attachments?.length ?? 0) +
    (input.snippets?.length ?? 0);

  const openCombo = input.openCombo ?? "";
  const plusOpen = openCombo === "plus" || openCombo === "mention" || openCombo === "skills";
  const hasCwd = Boolean(input.hasActiveWorkspaceCwd ?? detail?.cwd);
  const disabledMenuItems: PlusMenuItemId[] = hasCwd ? [] : ["mention-file", "save-env-secret"];

  const launchingSet = input.launchingEngines instanceof Set
    ? input.launchingEngines
    : new Set(input.launchingEngines ?? []);

  if (!agentsAllowed || !detail) {
    return {
      mode: "agents-disabled",
      launchableEngine: "",
      isLaunchingEngine: false,
      backgroundTasksCount,
      queuedCount,
      willQueueOnSend: false,
      showModeHint: false,
      showSecretBanner: false,
      attachedToolCount,
      plusButton: {
        isOpen: false,
        icon: "plus",
        hasGoldDot: attachedToolCount > 0,
        menuOrder: PLUS_MENU_ORDER,
        disabledMenuItems,
      },
      hasElasticSpacer: true,
      rightControls: [],
      visibleRightControlIds: [],
      primaryActionKind: "send",
      modelDisplayText: "",
      modelFamilies: [],
    };
  }

  if (detail.canReply === false) {
    const detailEng = String(detail.engine || "").trim().toLowerCase();
    const engMeta = (input.engines ?? []).find((e) => e.engine.toLowerCase() === detailEng);
    const launchable = Boolean(engMeta && !engMeta.available && engMeta.canLaunch);
    return {
      mode: launchable ? "readonly-launchable" : "readonly",
      launchableEngine: launchable ? detailEng : "",
      isLaunchingEngine: launchable && launchingSet.has(detailEng),
      backgroundTasksCount,
      queuedCount,
      willQueueOnSend: false,
      showModeHint: false,
      showSecretBanner: false,
      attachedToolCount,
      plusButton: {
        isOpen: false,
        icon: "plus",
        hasGoldDot: attachedToolCount > 0,
        menuOrder: PLUS_MENU_ORDER,
        disabledMenuItems,
      },
      hasElasticSpacer: true,
      rightControls: [],
      visibleRightControlIds: [],
      primaryActionKind: "send",
      modelDisplayText: "",
      modelFamilies: [],
    };
  }

  const isDraft = isDraftSessionDetail(detail);
  const isBotDraft = isBotDraftSessionDetail(detail);
  const isExternal = isExternalBotDetail(detail);
  const isRunning = String(detail.status || "ready").toLowerCase() === "running";
  const isStoppable = isRunning || String(detail.status || "").toLowerCase() === "waiting";
  const hasArmedHandoff = Boolean(input.pendingHandoff);
  const sendMode = input.runningSendMode ?? "queue";
  const willQueueOnSend = isRunning && !hasArmedHandoff && sendMode !== "steer";
  const hasPayload = Boolean(draft.trim()) || (input.attachments?.length ?? 0) > 0 || (input.snippets?.length ?? 0) > 0;
  const stopCap = resolveClientStopCapability(detail);

  let primaryActionKind: PrimaryActionKind;
  if (input.sending || input.inflightSend) {
    primaryActionKind = "sending";
  } else if (isStoppable && detail.canStop && !hasPayload) {
    primaryActionKind = stopCap.stopMode === "queue_only" && queuedCount > 0 ? "stop-queue" : "stop-hard";
  } else if (!hasPayload && stopCap.stopMode === "queue_only" && queuedCount > 0) {
    primaryActionKind = "stop-queue";
  } else if (!hasPayload && isRunning && stopCap.stopMode === "unsupported") {
    primaryActionKind = "stop-unsupported";
  } else if (willQueueOnSend) {
    primaryActionKind = "queue-send";
  } else {
    primaryActionKind = "send";
  }

  const showDualRing = !isDraft && !isBotDraft;
  const showPermShield = !isBotDraft && Boolean(input.permMode?.supported);
  const permModeId = input.permMode?.mode ?? "";
  const isFullAutoPerm = showPermShield && isFullAutoPermissionMode(detail.engine, permModeId);

  const catalogModels = input.engineCatalog?.models ?? [];
  const defaultModel = detail.usage?.model || input.engineCatalog?.defaultModel || "";
  const selectedModel = String(input.selectedModel || "");
  const effectiveModel = selectedModel || defaultModel;
  const modelFamilies = collapseModelOptionsForPicker(detail.engine, catalogModels, selectedModel, defaultModel);
  const hasEffort = (input.engineCatalog?.efforts?.length ?? 0) > 0;
  const hasHandoff = (input.handoffCandidates?.length ?? 0) > 0;
  const showModelPill = Boolean(detail.engine) && !isExternal && (modelFamilies.length > 0 || hasEffort || hasHandoff);
  const activeFam = modelFamilies.find((f) => f.isActive) ?? null;
  const modelDisplayText = hasArmedHandoff
    ? `${input.pendingHandoff?.toEngine || ""}${input.pendingHandoff?.toModel ? ` · ${input.pendingHandoff.toModel}` : ""}`
    : activeFam?.label || effectiveModel || detail.engine;

  const rightControls: ComposerRightControlDescriptor[] = [
    {
      id: "dual-ring-quota",
      visible: showDualRing,
      quota: input.quotaTelemetry ?? null,
    },
    {
      id: "perm-shield",
      visible: showPermShield,
      active: openCombo === "composer-ag-perm",
      label: permModeId,
      isFullAutoPerm,
    },
    {
      id: "draft-engine",
      visible: isDraft && Boolean(detail.engine),
      active: openCombo === "draft-engine",
      label: detail.engine,
    },
    {
      id: "model-pill",
      visible: showModelPill,
      active: openCombo === "composer-model" || Boolean(hasArmedHandoff || selectedModel || input.selectedEffort),
      handoffArmed: hasArmedHandoff,
      label: modelDisplayText,
    },
    {
      id: "primary-action",
      visible: true,
      disabled: primaryActionKind === "sending" || primaryActionKind === "stop-unsupported" || (Boolean(input.stopping) && primaryActionKind.startsWith("stop-")),
      primaryKind: primaryActionKind,
    },
  ];

  return {
    mode: "editable",
    launchableEngine: "",
    isLaunchingEngine: false,
    backgroundTasksCount,
    queuedCount,
    willQueueOnSend,
    showModeHint: Boolean(draft.trim()),
    showSecretBanner: Boolean(input.secretWarningDetected),
    attachedToolCount,
    plusButton: {
      isOpen: plusOpen,
      icon: plusOpen ? "close" : "plus",
      hasGoldDot: attachedToolCount > 0,
      menuOrder: PLUS_MENU_ORDER,
      disabledMenuItems,
    },
    hasElasticSpacer: true,
    rightControls,
    visibleRightControlIds: rightControls.filter((c) => c.visible).map((c) => c.id),
    primaryActionKind,
    modelDisplayText,
    modelFamilies,
  };
}

import {
  matchInlineAtTrigger as matchInlineAtTriggerCore,
  matchInlineSlashTrigger as matchInlineSlashTriggerCore,
} from "../orchestration/generated-user-message-collapse.js";

export function matchInlineSlashTrigger(textBeforeCaret: string): InlineTriggerMatch | null {
  const hit = matchInlineSlashTriggerCore(textBeforeCaret);
  if (!hit) return null;
  return { triggerChar: "/", triggerIndex: hit.slashIndex, query: hit.query };
}

export function matchInlineAtTrigger(textBeforeCaret: string): InlineTriggerMatch | null {
  const hit = matchInlineAtTriggerCore(textBeforeCaret);
  if (!hit) return null;
  return { triggerChar: "@", triggerIndex: hit.atIndex, query: hit.query };
}

export function rankLocalSkills(
  skills: readonly LocalSkillEntry[],
  rawQuery: string
): LocalSkillEntry[] {
  const q = String(rawQuery || "").trim().toLowerCase();
  const scored: Array<{ item: LocalSkillEntry; score: number }> = [];
  for (const s of skills) {
    const nameLow = s.name.toLowerCase();
    const labelLow = (s.localizedLabel || "").toLowerCase();
    const descLow = (s.localizedDescription || s.description || "").toLowerCase();
    if (!q) {
      scored.push({ item: s, score: s.pinned ? 10 : 1 });
      continue;
    }
    let score = 0;
    if (nameLow === q) score = 100;
    else if (nameLow.startsWith(q)) score = 80;
    else if (nameLow.includes(q)) score = 60;
    else if (labelLow.includes(q)) score = 40;
    else if (descLow.includes(q)) score = 20;
    if (score > 0) {
      scored.push({ item: s, score: score + (s.pinned ? 5 : 0) });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
  return scored.map((entry) => entry.item);
}
