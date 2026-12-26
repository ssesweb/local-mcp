import type { UiLocaleCode, UiLocalePreference } from "../i18n/generated.js";

export type ThemePreference = "auto" | "light" | "dark";
export type ResolvedThemeMode = "light" | "dark";
export type SessionViewMode = "projects" | "recent";
export type ListScope = "all" | "groups" | "direct";
export type MobileTabId = "messages" | "contacts" | "connect" | "me";
export type SessionPinScope = "" | "global" | "project";
export type SessionStatus = "ready" | "running" | "waiting" | "error" | string;
export type StatusFilter = "" | "active" | "running" | "waiting" | "ready" | "error";
export type RunningSendMode = "steer" | "queue";
export type StopMode = "hard" | "queue_only" | "unsupported";
export type BotAvatarState = "idle" | "working" | "thinking" | "waiting" | "blocked" | "done";
export type NotificationMode = "all" | "action_only" | "off";

export interface DeviceRecord {
  readonly deviceId: string;
  readonly id?: string;
  readonly alias: string;
  readonly name?: string;
  readonly hostname?: string;
  readonly origin: string;
  readonly publicUrl?: string;
  readonly lanCandidates?: readonly string[];
  readonly token?: string;
  readonly peerToken?: string;
  readonly lastActiveAt?: number;
  readonly lastWorkingOrigin?: string;
  readonly publicEndpointsJson?: string;
  readonly pathStatsJson?: string;
  readonly punchHintsJson?: string;
  readonly platform?: string;
  readonly iconKind?: string;
  readonly isSelf?: boolean;
  readonly online?: boolean;
}

export interface MigratedPreferences {
  readonly theme: ThemePreference;
  readonly locale: UiLocalePreference;
  readonly sessionView: SessionViewMode;
  readonly notificationMode: NotificationMode;
}

export interface SessionAttachment {
  readonly localId?: string;
  readonly id?: string;
  readonly name: string;
  readonly kind?: "image" | "video" | "file" | string;
  readonly size?: number;
  readonly path?: string;
  readonly url?: string;
  readonly previewUrl?: string;
  readonly mime?: string;
  readonly isVideo?: boolean;
  readonly uploading?: boolean;
  readonly failed?: boolean;
  readonly uploadProgress?: number;
  readonly phase?: string;
  readonly errorMessage?: string;
}

export interface SessionSnippet {
  readonly id: string;
  readonly label?: string;
  readonly text: string;
  readonly chars?: number;
  readonly lines?: number;
  readonly expanded?: boolean;
}

export interface CollabNode {
  readonly target?: string;
  readonly label?: string;
}

export interface PendingPermission {
  readonly id?: string;
  readonly stepId?: string;
  readonly toolName?: string;
  readonly description?: string;
  readonly [key: string]: unknown;
}

export interface PendingAskQuestion {
  readonly id?: string;
  readonly stepId?: string;
  readonly sessionKey?: string;
  readonly roomId?: string;
  readonly question?: string;
  readonly status?: "pending" | "answered" | string;
  readonly options?: readonly unknown[];
  readonly createdAt?: number | string;
  readonly [key: string]: unknown;
}

export interface SubagentSummary {
  readonly conversationId?: string;
  readonly id?: string;
  readonly title?: string;
  readonly status?: SessionStatus;
  readonly role?: string;
  readonly [key: string]: unknown;
}

export interface BackgroundTaskSummary {
  readonly taskId: string;
  readonly title?: string;
  readonly status?: string;
  readonly [key: string]: unknown;
}

export interface SessionSummary {
  readonly id: string;
  readonly compositeId?: string;
  readonly sessionId?: string;
  readonly engine: string;
  readonly title?: string;
  readonly originalTitle?: string;
  readonly status?: SessionStatus;
  readonly cwd?: string;
  readonly projectKey?: string;
  readonly rawProjectKey?: string;
  readonly projectPath?: string;
  readonly projectName?: string;
  readonly worktreeName?: string;
  readonly hostLabel?: string;
  readonly preview?: string;
  readonly matchSnippet?: string;
  readonly matchSource?: "title" | "content" | "both" | string;
  readonly updatedAt?: number | string;
  readonly archived?: boolean;
  readonly archivedAt?: number | string;
  readonly pinned?: boolean;
  readonly pinScope?: "global" | "project" | string;
  readonly pinnedAt?: number;
  readonly queuedCount?: number;
  readonly canStop?: boolean;
  readonly canReply?: boolean;
  readonly stopMode?: StopMode;
  readonly remoteStopSupported?: boolean;
  readonly sourceDeviceId?: string;
  readonly sourceDeviceName?: string;
  readonly sourceDeviceType?: string;
  readonly sourceDevicePlatform?: string;
  readonly sourceDeviceIsSelf?: boolean;
  readonly collabNodes?: readonly CollabNode[];
  readonly pendingPermission?: PendingPermission | null;
  readonly pendingQuestion?: PendingAskQuestion | null;
}

export interface TimelineTurn {
  readonly seq?: number;
  readonly kind: "user" | "assistant" | "process_group" | "tool_group" | "handoff_divider" | string;
  readonly text?: string;
  readonly time?: string;
  readonly clientMsgId?: string;
  readonly handoffId?: string;
  readonly shortId?: string;
  readonly handoffShortId?: string;
  readonly attachments?: readonly SessionAttachment[];
  readonly skills?: readonly string[];
  readonly _optimistic?: boolean;
  readonly _optimisticId?: string;
  readonly _optimisticStatus?: string;
  readonly _optimisticAnswered?: boolean;
  readonly _optimisticError?: string;
  readonly [key: string]: unknown;
}

export interface OptimisticHandoffMeta {
  readonly shortId?: string;
  readonly stage?: string;
  readonly dividerConfirmed?: boolean;
  readonly toEngine?: string;
  readonly toModel?: string;
}

export interface OptimisticTurn {
  readonly id: string;
  readonly clientMsgId?: string;
  readonly text: string;
  readonly normText?: string;
  readonly baseLastSeq?: number;
  readonly createdAtMs: number;
  readonly status: "sending" | "failed" | "confirmed";
  readonly errorMessage?: string;
  readonly taskId?: string;
  readonly hasAttachments?: boolean;
  readonly attachments?: readonly SessionAttachment[];
  readonly afterHandoffDivider?: boolean;
  readonly handoffShortId?: string;
  readonly handoff?: OptimisticHandoffMeta;
}

export interface SessionDetail extends SessionSummary {
  readonly version?: string;
  readonly totalTurns?: number;
  readonly oldestSeq?: number;
  readonly newestSeq?: number;
  readonly hasOlder?: boolean;
  readonly olderCount?: number;
  readonly lastError?: string;
  readonly lastErrorTaskId?: string;
  readonly activeTaskId?: string;
  readonly timeline: readonly TimelineTurn[];
  readonly queuedItems?: readonly unknown[];
  readonly activeBackgroundTasks?: readonly BackgroundTaskSummary[];
  readonly activeSubagents?: readonly SubagentSummary[];
  readonly isSubagent?: boolean;
  readonly parentSessionId?: string;
  readonly parentTitle?: string;
  readonly botId?: string;
  readonly botName?: string;
  readonly avatar?: string;
  readonly source?: string;
  readonly runtimeKind?: "local" | "external" | string;
  readonly usage?: {
    readonly model?: string;
    readonly contextTokens?: number;
    readonly contextWindow?: number;
    readonly [key: string]: unknown;
  };
  readonly _coldDeepLinkPending?: boolean;
  readonly _optimisticHandoff?: OptimisticHandoffMeta | null;
}

export interface BotRuntimeInfo {
  readonly engine?: string;
  readonly sessionId?: string;
  readonly status?: string;
  readonly lastInteraction?: number;
  readonly [key: string]: unknown;
}

export interface BotRecord {
  readonly botId: string;
  readonly name?: string;
  readonly description?: string;
  readonly purpose?: string;
  readonly avatar?: string;
  readonly source?: string;
  readonly runtimeKind?: "local" | "external" | string;
  readonly defaultEngine?: string;
  readonly defaultCwd?: string;
  readonly folderId?: string;
  readonly sortOrder?: number;
  readonly skills?: readonly string[];
  readonly guardrails?: Readonly<{
    readonly notificationsEnabled?: boolean;
    readonly autoMemoryEnabled?: boolean;
    readonly [key: string]: unknown;
  }>;
  readonly status?: string;
  readonly enabled?: boolean;
  readonly lastActiveAt?: number;
  readonly updatedAt?: number;
  readonly createdAt?: number;
  readonly runtime?: BotRuntimeInfo | null;
}

export interface BotFolder {
  readonly id: string;
  readonly name: string;
  readonly collapsed?: boolean;
}

export interface SharedBotContact {
  readonly contactId: string;
  readonly remoteBotId?: string;
  readonly name?: string;
  readonly avatar?: string;
  readonly sourceHost?: string;
  readonly endpointOrigin?: string;
  readonly shareLabel?: string;
  readonly status?: string;
}

export interface RoomLastMessage {
  readonly kind?: string;
  readonly summary?: string;
  readonly mentions?: readonly string[];
}

export interface RoomSummary {
  readonly id: string;
  readonly title?: string;
  readonly status?: string;
  readonly memberCount?: number;
  readonly runningCount?: number;
  readonly masterAlias?: string;
  readonly pinned?: boolean;
  readonly muted?: boolean;
  readonly updatedAt?: number | string;
  readonly lastMessage?: RoomLastMessage | null;
}

export interface ProjectGroupSummary {
  readonly key: string;
  readonly name?: string;
  readonly path?: string;
  readonly rawPath?: string;
  readonly totalCount: number;
  readonly runningCount?: number;
  readonly waitingCount?: number;
  readonly activeCount?: number;
  readonly isUngrouped?: boolean;
  readonly isTempSessions?: boolean;
  readonly sourceDeviceId?: string;
  readonly sourceDeviceName?: string;
  readonly sourceDeviceType?: string;
  readonly sourceDevicePlatform?: string;
  readonly sourceDeviceIsSelf?: boolean;
}

export interface StatusCounts {
  readonly all: number;
  readonly running: number;
  readonly waiting: number;
  readonly active: number;
  readonly ready: number;
  readonly error: number;
}

export interface SessionStats {
  readonly totalCount?: number;
  readonly filteredTotal?: number;
  readonly engineCounts?: Readonly<Record<string, number>>;
  readonly statusCounts?: StatusCounts;
  readonly projectGroups?: readonly ProjectGroupSummary[];
}

export interface ModelOption {
  readonly id: string;
  readonly label?: string;
  readonly description?: string;
  readonly tag?: string;
  readonly efforts?: readonly string[];
}

export interface EngineCatalogEntry {
  readonly engine: string;
  readonly label?: string;
  readonly available?: boolean;
  readonly installed?: boolean;
  readonly canLaunch?: boolean;
  readonly canStopDesktop?: boolean;
  readonly remoteLaunched?: boolean;
  readonly acpCapable?: boolean;
  readonly acpRegistryId?: string;
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  readonly models?: readonly ModelOption[];
  readonly efforts?: readonly string[];
}

export interface PermOption {
  readonly id: string;
  readonly label?: string;
}

export interface PermModeState {
  readonly mode: string;
  readonly options: readonly PermOption[];
  readonly supported: boolean;
  readonly loadedAt?: number;
}

export interface QuotaTelemetry {
  readonly ctxTokens: number;
  readonly ctxWindow: number;
  readonly ctxPct: number | null;
  readonly quotaPct: number | null;
  readonly quotaStatusText: string;
}

export interface HandoffCandidate {
  readonly engine: string;
  readonly label: string;
  readonly defaultModel?: string;
  readonly defaultModelLabel?: string;
  readonly quotaPct?: string;
}

export interface LocalSkillEntry {
  readonly name: string;
  readonly description?: string;
  readonly localizedLabel?: string;
  readonly localizedDescription?: string;
  readonly pinned?: boolean;
}

export interface ClientCapabilities {
  readonly agents?: boolean;
  readonly publicShare?: boolean;
  readonly writes?: boolean;
  readonly shell?: boolean;
  readonly [key: string]: unknown;
}

export interface SessionDeltaPayload {
  readonly type?: "session_delta";
  readonly sessionId: string;
  readonly deviceId?: string;
  readonly status?: SessionStatus;
  readonly version?: string;
  readonly updatedAt?: number | string;
  readonly clientMsgId?: string;
  readonly clientMsgIds?: readonly string[];
  readonly tailItems?: readonly TimelineTurn[];
  readonly totalTurns?: number;
  readonly oldestSeq?: number;
  readonly newestSeq?: number;
  readonly lastError?: string;
  readonly lastErrorTaskId?: string;
  readonly activeTaskId?: string;
  readonly canReply?: boolean;
  readonly canStop?: boolean;
  readonly stopMode?: StopMode;
  readonly remoteStopSupported?: boolean;
  readonly pendingPermission?: PendingPermission | null;
  readonly pendingQuestion?: PendingAskQuestion | null;
  readonly activeBackgroundTasks?: readonly BackgroundTaskSummary[];
  readonly activeSubagents?: readonly SubagentSummary[];
  readonly queuedCount?: number;
  readonly queuedItems?: readonly unknown[];
}

export interface LiveServerEvent {
  readonly type?: string;
  readonly kind?: string;
  readonly clientId?: string;
  readonly transport?: "ws" | "sse";
  readonly uiVersion?: string;
  readonly renewedToken?: string;
  readonly expiresAt?: number;
  readonly sessionId?: string;
  readonly terminalId?: string;
  readonly workspaceCwd?: string;
  readonly ts?: number | string;
  readonly [key: string]: unknown;
}

export interface BootLocaleSnapshot {
  readonly preference: UiLocalePreference;
  readonly resolved: UiLocaleCode;
}
