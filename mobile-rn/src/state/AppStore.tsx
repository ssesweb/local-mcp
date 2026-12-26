import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useColorScheme } from "react-native";
import {
  ENGINE_ICON_ASSETS,
  LmcpApiClient,
  LmcpLiveTransport,
  applySessionDeltaPure,
  createFrameCoalescer,
  formatCleanDeviceName,
  getThemeTokens,
  getTypedUiCopy,
  mergeDualReadDeviceStores,
  normalizeEndpointOrigin,
  parsePairInput,
  reconcileOptimisticTimeline,
  resolveDeviceIconKind,
  type BotFolder,
  type BotRecord,
  type ClientCapabilities,
  type DeviceRecord,
  type EngineCatalogEntry,
  type EventSourceLike,
  type LocalSkillEntry,
  type MobileTabId,
  type NotificationMode,
  type OptimisticTurn,
  type PendingAskQuestion,
  type PermModeState,
  type ProjectGroupSummary,
  type QuotaTelemetry,
  type ResolvedThemeMode,
  type RoomSummary,
  type SessionAttachment,
  type SessionDeltaPayload,
  type SessionDetail,
  type SessionStats,
  type SessionSummary,
  type SessionViewMode,
  type SharedBotContact,
  type ThemePaletteTokens,
  type ThemePreference,
  type TimelineTurn,
  type UiCopy,
  type UiLocalePreference,
} from "@localmcp/client-core";
import type { ToastItem, ToastTone } from "../components/ToastStack";
import {
  LmcpBridge,
  buildWorkspaceCopyDict,
  lmcpEventEmitter,
  type DisplayInfo,
  type SharedFileItem,
} from "../native/bridge";
import type { BotShareDeliveryRecord } from "../utils/botShare";

export const BOT_EXTERNAL_PREFIX = "__bot_external__:";
export const ROOM_SESSION_PREFIX = "__room__:";
export const SHARED_BOT_PREFIX = "__shared_bot__:";

export interface WorkspaceDrawerState {
  readonly open: boolean;
  readonly tab: "files" | "git" | "shell" | "browser" | "subagents";
  readonly openFilePath?: string;
  readonly openFileLine?: number;
  readonly maximized?: boolean;
  readonly browserUrl?: string;
}

export interface WorkspaceFileEntry {
  readonly name: string;
  readonly path: string;
  readonly relPath: string;
  readonly kind: "dir" | "file" | string;
  readonly size?: number;
}

export interface BotShareRecord {
  readonly shareId: string;
  readonly label?: string;
  readonly url?: string;
  readonly path?: string;
  readonly previewPath?: string;
  readonly revoked?: boolean;
  readonly status?: string;
  readonly shareToken?: string;
  readonly shareUri?: string;
  readonly ttlHours?: number;
  readonly createdAt?: number | string;
  readonly expiresAt?: number | string;
  readonly [key: string]: unknown;
}

export interface PendingShareIntake {
  readonly text: string;
  readonly files: readonly SharedFileItem[];
}

export interface AppUpdateSnapshot {
  readonly status?: string;
  readonly latestVersion?: string;
  readonly progress?: number;
  readonly error?: string;
  readonly channel?: string;
  readonly [key: string]: unknown;
}

interface QuotaBucketRaw {
  readonly remainingFraction?: number | null;
  readonly remaining_fraction?: number | null;
  readonly remainingPercent?: number | null;
  readonly remainingPct?: number | null;
  readonly usedPercent?: number | null;
  readonly usedPct?: number | null;
}

interface QuotaEngineRaw {
  readonly engine?: string;
  readonly quotaPct?: number | null;
  readonly usedPct?: number | null;
  readonly remainingPct?: number | null;
  readonly statusText?: string;
  readonly quotaStatus?: string;
  readonly status?: string;
  readonly groups?: readonly { readonly buckets?: readonly QuotaBucketRaw[] }[];
  readonly buckets?: readonly QuotaBucketRaw[];
  readonly tiers?: readonly QuotaBucketRaw[];
  readonly providers?: readonly { readonly buckets?: readonly QuotaBucketRaw[]; readonly quotaText?: string; readonly name?: string; readonly id?: string }[];
  readonly windows?: readonly QuotaBucketRaw[];
}

interface QuotaApiPayload {
  readonly ok?: boolean;
  readonly engines?: readonly QuotaEngineRaw[];
}

export interface SessionShareRecord {
  readonly shareId: string;
  readonly path?: string;
  readonly url?: string;
  readonly mode?: "snapshot" | "live" | string;
  readonly ttlKey?: string;
  readonly expiresAt?: number | string | null;
  readonly allowDownload?: boolean;
  readonly artifactCount?: number;
  readonly snapshotArtifactBytes?: number;
}

export interface SessionSharesListResult {
  readonly ok: boolean;
  readonly enabled: boolean;
  readonly publicSharingBlocked?: boolean;
  readonly shares: readonly SessionShareRecord[];
  readonly error?: string;
}

export interface BotTemplateItem {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly line?: string;
  readonly watches?: string;
  readonly does?: string;
  readonly reports?: string;
  readonly category?: string;
  readonly defaultEngine?: string;
  readonly avatar?: unknown;
  readonly soul?: string;
  readonly skills?: readonly string[];
}

export interface ProjectCatalogEntry {
  readonly name?: string;
  readonly path?: string;
  readonly rawPath?: string;
  readonly sessionCount?: number;
  readonly branch?: string;
  readonly sourceDeviceId?: string;
}

export interface PeerDeviceEntry {
  readonly deviceId: string;
  readonly alias?: string;
  readonly name?: string;
  readonly hostname?: string;
  readonly note?: string;
  readonly origin?: string;
  readonly publicUrl?: string;
  readonly osLabel?: string;
  readonly platform?: string;
  readonly online?: boolean;
  readonly status?: string;
  readonly isSelf?: boolean;
  readonly permission?: "full" | "readonly" | string;
  readonly ownerAccess?: boolean;
  readonly contactType?: string;
  readonly contactProfile?: {
    readonly note?: string;
    readonly ownerLabel?: string;
    readonly defaultEngine?: string;
  };
  readonly rttMs?: number;
  readonly lastRttMs?: number;
}

export interface GlobalPolicyRecord {
  readonly policyMd: string;
  readonly policyAckToken: string;
  readonly defaultRestrictedSandbox: boolean;
}

export interface PublicShareStatsRecord {
  readonly enabled: boolean;
  readonly activeCount: number;
}

export interface TempFileShareRecord {
  readonly shareId: string;
  readonly name?: string;
  readonly path?: string;
  readonly url?: string;
  readonly mime?: string;
  readonly size?: number;
  readonly expiresAt?: string;
  readonly expiresAtMs?: number;
  readonly downloadCount?: number;
  readonly maxDownloads?: number | null;
  readonly exhausted?: boolean;
  readonly lastTransport?: string;
}

export interface HostUpdateStatusRecord {
  readonly state?: string;
  readonly channel?: string;
  readonly policy?: string;
  readonly currentVersion?: string;
  readonly latestVersion?: string;
  readonly checked?: boolean;
  readonly canApply?: boolean;
  readonly applying?: boolean;
  readonly updateInfo?: {
    readonly currentVersion?: string;
    readonly latestVersion?: string;
    readonly releaseUrl?: string;
    readonly summary?: string;
    readonly summaryI18n?: Readonly<Record<string, string>>;
    readonly notes?: readonly string[];
    readonly highlights?: readonly string[];
    readonly notesI18n?: Readonly<Record<string, readonly string[]>>;
  };
}

export interface AppStoreValue {
  readonly ready: boolean;
  readonly copy: UiCopy;
  readonly themePref: ThemePreference;
  readonly resolvedTheme: ResolvedThemeMode;
  readonly tokens: ThemePaletteTokens;
  readonly localePref: UiLocalePreference;
  readonly sessionView: SessionViewMode;
  readonly notifMode: NotificationMode;
  readonly displayInfo: DisplayInfo;
  readonly devices: readonly DeviceRecord[];
  readonly activeDevice: DeviceRecord | null;
  readonly hostDeviceId: string;
  readonly activeTab: MobileTabId;
  readonly loadingBoot: boolean;
  readonly listRefreshPaused: boolean;
  readonly authError: string;
  readonly connectionState: "idle" | "connecting" | "online" | "error";
  readonly liveMode: "ws" | "sse" | "closed";
  readonly lastRttMs: number | null;
  readonly sessions: readonly SessionSummary[];
  readonly bots: readonly BotRecord[];
  readonly botFolders: readonly BotFolder[];
  readonly sharedBotContacts: readonly SharedBotContact[];
  readonly rooms: readonly RoomSummary[];
  readonly pendingQuestions: readonly PendingAskQuestion[];
  readonly stats: SessionStats | null;
  readonly projects: readonly ProjectCatalogEntry[];
  readonly allowedRoots: readonly string[];
  readonly tempSessionsRoot: string;
  readonly engines: readonly EngineCatalogEntry[];
  readonly skills: readonly LocalSkillEntry[];
  readonly capabilities: ClientCapabilities;
  readonly quotaTelemetry: QuotaTelemetry | null;
  readonly quotaEngines: readonly QuotaEngineRaw[];
  readonly appUpdateState: AppUpdateSnapshot;
  readonly hostUpdateStatus: HostUpdateStatusRecord | null;
  readonly peerDevices: readonly PeerDeviceEntry[];
  readonly globalPolicy: GlobalPolicyRecord;
  readonly publicShareStats: PublicShareStatsRecord;
  readonly runningSendMode: "steer" | "queue";
  readonly agentIdleStopMinutes: number;
  readonly botMemoryEnabled: boolean;
  readonly routePref: "auto" | "p2p_prefer" | "relay_only";
  readonly pinnedBotsCollapsed: boolean;
  readonly collapsedFolderIds: ReadonlySet<string>;
  readonly expandedProjects: ReadonlyMap<string, boolean>;
  readonly selectedSessionId: string;
  readonly activeDetailDeviceId: string;
  readonly activeDetail: SessionDetail | null;
  readonly loadingDetail: boolean;
  readonly loadingOlder: boolean;
  readonly sending: boolean;
  readonly stopping: boolean;
  readonly workspace: WorkspaceDrawerState;
  readonly pendingCitePath: string;
  readonly pendingShareIntake: PendingShareIntake | null;
  readonly pendingDeepLinkPair: string;
  readonly pendingDeepLinkBotShare: string;
  readonly botShareDeliveries: ReadonlyMap<string, ReadonlyMap<string, BotShareDeliveryRecord>>;
  readonly toastText: string;
  readonly toasts: readonly ToastItem[];
  readonly setActiveTab: (tab: MobileTabId) => void;
  readonly setThemePref: (pref: ThemePreference) => void;
  readonly setLocalePref: (pref: UiLocalePreference) => void;
  readonly setSessionView: (view: SessionViewMode) => void;
  readonly setNotifMode: (mode: NotificationMode) => void;
  readonly toggleListRefreshPaused: () => void;
  readonly togglePinnedBots: () => void;
  readonly toggleBotFolder: (folderId: string) => void;
  readonly toggleProjectGroup: (projectKey: string) => void;
  readonly setAllProjectGroupsOpen: (open: boolean, keys: readonly string[]) => void;
  readonly refreshAll: (force?: boolean) => Promise<void>;
  readonly searchSessionsServer: (query: string) => Promise<readonly SessionSummary[] | null>;
  readonly openSession: (sessionId: string, deviceId?: string) => Promise<void>;
  readonly loadOlderTurns: () => Promise<void>;
  readonly closeActiveSession: () => void;
  readonly createNewSession: (input: {
    engine: string;
    cwd?: string;
    prompt?: string;
    model?: string;
    effort?: string;
    deviceId?: string;
  }) => Promise<{ ok: boolean; sessionId?: string; error?: string }>;
  readonly openBotChat: (bot: BotRecord) => Promise<void>;
  readonly openRoomChat: (room: RoomSummary) => Promise<void>;
  readonly openSharedBotChat: (contact: SharedBotContact) => Promise<void>;
  readonly sendMessage: (
    text: string,
    opts?: {
      model?: string;
      effort?: string;
      targetEngine?: string;
      skills?: readonly string[];
      attachments?: readonly SessionAttachment[];
    }
  ) => Promise<boolean>;
  readonly stopActiveSession: () => Promise<void>;
  readonly stopSessionById: (sessionId: string, deviceId?: string) => Promise<boolean>;
  readonly getPermissionMode: (sessionId: string, engine: string, deviceId?: string) => Promise<PermModeState | null>;
  readonly setPermissionMode: (sessionId: string, engine: string, mode: string, deviceId?: string) => Promise<boolean>;
  readonly respondSessionPermission: (
    sessionId: string,
    payload: Readonly<Record<string, unknown>>,
    deviceId?: string
  ) => Promise<boolean>;
  readonly replySessionPendingQuestion: (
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
  readonly renameSession: (sessionId: string, title: string, deviceId?: string) => Promise<boolean>;
  readonly pinSession: (sessionId: string, scope: "" | "global" | "project", deviceId?: string) => Promise<boolean>;
  readonly archiveSession: (sessionId: string, archived: boolean, deviceId?: string) => Promise<boolean>;
  readonly answerQuestion: (
    questionId: string,
    answerOrPayload:
      | string
      | { readonly freeText?: string; readonly answerText?: string; readonly selectedOptions?: readonly string[] }
  ) => Promise<boolean>;
  readonly dismissQuestion: (questionId: string) => Promise<boolean>;
  readonly listSessionShares: (sessionId: string, deviceId?: string) => Promise<SessionSharesListResult>;
  readonly createSessionShare: (
    payload: {
      sessionId: string;
      mode: "snapshot" | "live";
      ttlKey: string;
      allowDownload: boolean;
    },
    deviceId?: string
  ) => Promise<{ ok: boolean; share?: SessionShareRecord; error?: string }>;
  readonly refreshSessionShare: (
    shareId: string,
    sessionId: string,
    deviceId?: string
  ) => Promise<{ ok: boolean; share?: SessionShareRecord; error?: string }>;
  readonly revokeSessionShare: (shareId: string, deviceId?: string) => Promise<boolean>;
  readonly createBotFolder: (name: string) => Promise<boolean>;
  readonly updateBotFolder: (folderId: string, patch: { name?: string; collapsed?: boolean }) => Promise<boolean>;
  readonly deleteBotFolder: (folderId: string) => Promise<boolean>;
  readonly fetchBotTemplates: (category?: string, query?: string) => Promise<readonly BotTemplateItem[]>;
  readonly createLocalBot: (payload: Readonly<Record<string, unknown>>) => Promise<{ ok: boolean; bot?: BotRecord; error?: string }>;
  readonly fetchBotProfile: (botId: string) => Promise<Record<string, unknown> | null>;
  readonly updateLocalBot: (botId: string, patch: Readonly<Record<string, unknown>>) => Promise<boolean>;
  readonly saveBotDocument: (botId: string, name: "SOUL.md" | "MEMORY.md" | "AGENTS.md", content: string) => Promise<boolean>;
  readonly deleteBot: (botId: string) => Promise<boolean>;
  readonly fetchBotImportSources: () => Promise<{ readonly sources: readonly Record<string, unknown>[]; readonly exportPrompt: string }>;
  readonly applyBotImport: (payload: Readonly<Record<string, unknown>>) => Promise<{ ok: boolean; error?: string }>;
  readonly fetchWorkspaceEnvKeys: (
    cwd: string,
    deviceId?: string
  ) => Promise<{ readonly ok: boolean; readonly keys: readonly string[]; readonly entries: readonly Record<string, unknown>[] }>;
  readonly saveWorkspaceEnvSecrets: (
    cwd: string,
    items: readonly { readonly key: string; readonly value: string; readonly note?: string }[],
    deviceId?: string
  ) => Promise<{ ok: boolean; error?: string }>;
  readonly previewSharedBot: (input: string, origin?: string) => Promise<Record<string, unknown> | null>;
  readonly addSharedBot: (input: string, origin?: string, note?: string) => Promise<{ ok: boolean; error?: string }>;
  readonly pairDevice: (rawInput: string, rawSecret?: string) => Promise<{ ok: boolean; error?: string }>;
  readonly switchDevice: (deviceId: string) => Promise<void>;
  readonly removeDevice: (deviceId: string) => Promise<void>;
  readonly reconnectNow: () => void;
  readonly clearAuthError: () => void;
  readonly probeConnection: () => Promise<number | null>;
  readonly openWorkspace: (tab?: WorkspaceDrawerState["tab"], openFilePath?: string, openFileLine?: number) => void;
  readonly closeWorkspace: () => void;
  readonly setWorkspaceTab: (tab: WorkspaceDrawerState["tab"]) => void;
  readonly toggleWorkspaceMaximized: () => void;
  readonly setWorkspaceBrowserUrl: (url: string) => void;
  readonly updateDraftCwd: (cwd: string) => void;
  readonly updateDraftEngine: (engine: string) => void;
  readonly refreshQuota: () => Promise<boolean>;
  readonly fetchSessionStepDetail: (sessionId: string, stepId: string, deviceId?: string) => Promise<Record<string, unknown> | null>;
  readonly fetchBgTaskLog: (sessionId: string, taskId: string, lines?: number, deviceId?: string) => Promise<{ ok: boolean; text: string; error?: string; meta?: string }>;
  readonly steerQueuedItem: (sessionId: string, entryId: string, deviceId?: string) => Promise<boolean>;
  readonly removeQueuedItem: (sessionId: string, entryId: string, deviceId?: string) => Promise<{ ok: boolean; prompt?: string }>;
  readonly clearSessionQueue: (sessionId: string, deviceId?: string) => Promise<boolean>;
  readonly launchEngine: (engine: string, cwd?: string, deviceId?: string) => Promise<{ ok: boolean; alreadyRunning?: boolean; error?: string }>;
  readonly stopEngine: (engine: string, deviceId?: string) => Promise<{ ok: boolean; alreadyStopped?: boolean; error?: string }>;
  readonly pickAndUploadBotAvatar: (deviceId?: string) => Promise<{ ok: boolean; url?: string; error?: string }>;
  readonly fetchExternalBotCapabilities: () => Promise<Record<string, unknown> | null>;
  readonly enrollExternalBot: (payload: Readonly<Record<string, unknown>>) => Promise<{ ok: boolean; bot?: BotRecord; guide?: string; expiresAt?: number; error?: string }>;
  readonly refreshPeers: () => Promise<readonly PeerDeviceEntry[]>;
  readonly createPeerInvite: (permission?: "full" | "readonly") => Promise<{ ok: boolean; uri?: string; shortCode?: string; pairingCode?: string; expiresAt?: number; error?: string }>;
  readonly joinPeerInvite: (uri: string, opts?: { readonly contactType?: "contact" | "device" }) => Promise<{ ok: boolean; peer?: PeerDeviceEntry; error?: string }>;
  readonly updatePeerDevice: (deviceId: string, patch: Readonly<Record<string, unknown>>) => Promise<{ ok: boolean; error?: string }>;
  readonly updateSavedDeviceMeta: (deviceId: string, patch: { alias?: string; note?: string }) => Promise<boolean>;
  readonly removePeerDevice: (deviceId: string) => Promise<{ ok: boolean; error?: string }>;
  readonly pingDeviceLatency: (deviceId: string) => Promise<number | null>;
  readonly fetchGlobalPolicy: () => Promise<GlobalPolicyRecord>;
  readonly saveGlobalPolicy: (patch: { policyMd: string; defaultRestrictedSandbox: boolean; rotateToken?: boolean }) => Promise<{ ok: boolean; policy?: GlobalPolicyRecord; error?: string }>;
  readonly fetchPublicShareStats: () => Promise<PublicShareStatsRecord>;
  readonly setPublicShareEnabled: (enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
  readonly revokeAllPublicShares: () => Promise<{ ok: boolean; revokedCount?: number; error?: string }>;
  readonly updateServerPreferences: (patch: { runningSendMode?: "steer" | "queue"; agentIdleStopMinutes?: number; botMemoryEnabled?: boolean; routePref?: "auto" | "p2p_prefer" | "relay_only" }) => Promise<boolean>;
  readonly listTempFileShares: () => Promise<{ ok: boolean; enabled: boolean; shares: readonly TempFileShareRecord[] }>;
  readonly createTempFileShare: (input: { filePath: string; ttlKey: "15m" | "1h" | "6h" | "24h"; oneTime?: boolean }) => Promise<{ ok: boolean; share?: TempFileShareRecord; qrSvg?: string; error?: string }>;
  readonly fetchTempFileShareQr: (shareId: string) => Promise<string>;
  readonly extendTempFileShare: (shareId: string, addMinutes?: number) => Promise<{ ok: boolean; share?: TempFileShareRecord; error?: string }>;
  readonly revokeTempFileShare: (shareId: string) => Promise<boolean>;
  readonly checkHostUpdate: () => Promise<{ ok: boolean; status?: HostUpdateStatusRecord; error?: string }>;
  readonly disconnectCurrentDevice: () => Promise<void>;
  readonly fetchWorkspaceFiles: (cwd: string, sub?: string, deviceId?: string) => Promise<{ ok: boolean; entries: readonly WorkspaceFileEntry[]; cwd: string; error?: string }>;
  readonly listBotShares: (botId: string) => Promise<{ ok: boolean; shares: readonly BotShareRecord[]; error?: string }>;
  readonly createBotShare: (botId: string, payload: Readonly<Record<string, unknown>>) => Promise<{ ok: boolean; share?: BotShareRecord; token?: string; error?: string }>;
  readonly revokeBotShare: (botId: string, shareId: string) => Promise<boolean>;
  readonly consumePendingCitePath: () => string;
  readonly consumePendingShareIntake: () => PendingShareIntake | null;
  readonly consumePendingDeepLinkPair: () => string;
  readonly consumePendingDeepLinkBotShare: () => string;
  readonly ensureBotShareDelivery: (botId: string, deliveryId?: string) => Promise<void>;
  readonly getDraft: (sessionKey: string) => string;
  readonly setDraft: (sessionKey: string, value: string) => void;
  readonly showToast: (text: string, tone?: ToastTone) => void;
  readonly dismissToast: (id: string) => void;
  readonly getActiveApiClient: () => LmcpApiClient | null;
  readonly getActiveCredentials: () => { origin: string; bearer: string; peer: string; deviceId: string };
  readonly getCredentialsForDevice: (deviceId?: string) => { origin: string; bearer: string; peer: string; deviceId: string };
}

const AppStoreContext = createContext<AppStoreValue | null>(null);

const DEFAULT_CAPS: ClientCapabilities = {
  writes: true,
  agents: true,
  publicShare: true,
  shell: true,
};

function makeClientMsgId(prefix = "rn"): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function resolveQuotaBucketFraction(bucket: QuotaBucketRaw | null | undefined): number | null {
  if (!bucket || typeof bucket !== "object") return null;
  const rawFrac = bucket.remainingFraction ?? bucket.remaining_fraction;
  if (rawFrac !== undefined && rawFrac !== null && Number.isFinite(Number(rawFrac))) {
    return Math.max(0, Math.min(1, Number(rawFrac)));
  }
  const rawRemPct = bucket.remainingPercent ?? bucket.remainingPct;
  if (rawRemPct !== undefined && rawRemPct !== null && Number.isFinite(Number(rawRemPct))) {
    return Math.max(0, Math.min(1, Number(rawRemPct) / 100));
  }
  const rawUsedPct = bucket.usedPercent ?? bucket.usedPct;
  if (rawUsedPct !== undefined && rawUsedPct !== null && Number.isFinite(Number(rawUsedPct))) {
    return Math.max(0, Math.min(1, 1 - Number(rawUsedPct) / 100));
  }
  return null;
}

function mergeModelsByEngineIntoEngines(
  engines: readonly EngineCatalogEntry[],
  modelsByEngine: Readonly<Record<string, unknown>> | null
): readonly EngineCatalogEntry[] {
  if (!modelsByEngine || typeof modelsByEngine !== "object") return engines;
  return engines.map((entry) => {
    const rawCat = modelsByEngine[entry.engine] as Record<string, unknown> | undefined;
    if (!rawCat || typeof rawCat !== "object") return entry;
    const catModels = Array.isArray(rawCat.models) ? rawCat.models : null;
    const catEfforts = Array.isArray(rawCat.efforts)
      ? rawCat.efforts.map((e) => String(e)).filter(Boolean)
      : entry.efforts;
    const defaultModel = typeof rawCat.defaultModel === "string" && rawCat.defaultModel
      ? rawCat.defaultModel
      : entry.defaultModel;
    const defaultEffort = typeof rawCat.defaultEffort === "string" && rawCat.defaultEffort
      ? rawCat.defaultEffort
      : entry.defaultEffort;
    const models = catModels
      ? catModels
          .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object" && (m as Record<string, unknown>).id))
          .map((m) => ({
            id: String(m.id),
            ...(m.label ? { label: String(m.label) } : {}),
            ...(m.description ? { description: String(m.description) } : {}),
            ...(m.tag ? { tag: String(m.tag) } : {}),
            ...(Array.isArray(m.efforts) ? { efforts: m.efforts.map((ef) => String(ef)).filter(Boolean) } : {}),
          }))
      : entry.models;
    return {
      ...entry,
      ...(defaultModel ? { defaultModel } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(models ? { models } : {}),
      ...(catEfforts ? { efforts: catEfforts } : {}),
    };
  });
}

function computeQuotaTelemetry(
  detail: SessionDetail | null,
  quotaPayload: QuotaApiPayload | null
): QuotaTelemetry | null {
  const usage = detail?.usage;
  const ctxTokens = Number(usage?.contextTokens ?? 0) || 0;
  const ctxWindow = Number(usage?.contextWindow ?? 0) || 0;
  const ctxPct = ctxWindow > 0 ? Math.min(100, Math.max(0, Math.round((ctxTokens / ctxWindow) * 100))) : null;

  let quotaPct: number | null = null;
  let quotaStatusText = "";
  const targetEng = String(detail?.engine || "").trim().toLowerCase();
  const item = (quotaPayload?.engines ?? []).find(
    (e) => String(e?.engine || "").trim().toLowerCase() === targetEng
  ) ?? null;

  if (item) {
    if (Array.isArray(item.groups) && item.groups.length > 0) {
      for (const grp of item.groups) {
        for (const b of grp?.buckets ?? []) {
          const frac = resolveQuotaBucketFraction(b);
          if (frac === null) continue;
          const pct = Math.round(frac * 100);
          if (quotaPct === null || pct < quotaPct) quotaPct = pct;
        }
      }
    } else if (Array.isArray(item.buckets) && item.buckets.length > 0) {
      for (const b of item.buckets) {
        const frac = resolveQuotaBucketFraction(b);
        if (frac === null) continue;
        quotaPct = Math.round(frac * 100);
        break;
      }
    } else if (Array.isArray(item.tiers) && item.tiers.length > 0) {
      for (const t of item.tiers) {
        const frac = resolveQuotaBucketFraction(t);
        if (frac === null) continue;
        const pct = Math.round(frac * 100);
        if (quotaPct === null || pct < quotaPct) quotaPct = pct;
      }
    } else if (Array.isArray(item.providers) && item.providers.length > 0) {
      const surfaced = item.providers.find((p) => Array.isArray(p?.buckets) && p.buckets.length > 0);
      if (surfaced?.buckets) {
        for (const b of surfaced.buckets) {
          const frac = resolveQuotaBucketFraction(b);
          if (frac === null) continue;
          quotaPct = Math.round(frac * 100);
          break;
        }
      } else if (item.providers[0]?.quotaText) {
        quotaStatusText = String(item.providers[0].quotaText);
      }
    }
    if (quotaPct === null) {
      if (typeof item.remainingPct === "number" && Number.isFinite(item.remainingPct)) {
        quotaPct = Math.min(100, Math.max(0, Math.round(item.remainingPct)));
      } else if (typeof item.usedPct === "number" && Number.isFinite(item.usedPct)) {
        quotaPct = Math.min(100, Math.max(0, Math.round(100 - item.usedPct)));
      } else if (typeof item.quotaPct === "number" && Number.isFinite(item.quotaPct)) {
        quotaPct = Math.min(100, Math.max(0, Math.round(item.quotaPct)));
      } else if (Array.isArray(item.windows) && item.windows.length > 0) {
        const frac = resolveQuotaBucketFraction(item.windows[0]);
        if (frac !== null) quotaPct = Math.round(frac * 100);
      }
    }
    if (!quotaStatusText) quotaStatusText = String(item.statusText || "");
  }

  if (quotaPct === null) {
    const directUsagePct = Number((usage as { quotaPct?: unknown } | undefined)?.quotaPct);
    if (Number.isFinite(directUsagePct) && directUsagePct >= 0) {
      quotaPct = Math.min(100, Math.max(0, Math.round(directUsagePct)));
    }
  }
  if (ctxPct === null && quotaPct === null && !quotaStatusText) return null;
  return { ctxTokens, ctxWindow, ctxPct, quotaPct, quotaStatusText };
}

function createRnEventSource(url: string, bearerToken: string, peerToken = ""): EventSourceLike {
  let closed = false;
  let lastOffset = 0;
  let remainder = "";
  const xhr = new XMLHttpRequest();

  const adapter: EventSourceLike = {
    readyState: 0,
    onopen: null,
    onmessage: null,
    onerror: null,
    close() {
      if (closed) return;
      closed = true;
      (adapter as { readyState: number }).readyState = 2;
      try {
        xhr.abort();
      } catch {}
    },
  };

  xhr.onreadystatechange = () => {
    if (closed) return;
    if (xhr.readyState === XMLHttpRequest.HEADERS_RECEIVED) {
      if (xhr.status >= 200 && xhr.status < 300) {
        (adapter as { readyState: number }).readyState = 1;
        adapter.onopen?.();
      } else {
        (adapter as { readyState: number }).readyState = 2;
        adapter.onerror?.({ status: xhr.status });
      }
    }
  };

  xhr.onprogress = () => {
    if (closed || xhr.status < 200 || xhr.status >= 300) return;
    const text = xhr.responseText || "";
    if (text.length <= lastOffset) return;
    const chunk = remainder + text.slice(lastOffset);
    lastOffset = text.length;
    const frames = chunk.split(/\r?\n\r?\n/);
    remainder = frames.pop() ?? "";
    for (const frame of frames) {
      const dataLines = frame
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart());
      if (dataLines.length > 0) {
        adapter.onmessage?.({ data: dataLines.join("\n") });
      }
    }
  };

  xhr.onerror = () => {
    if (closed) return;
    (adapter as { readyState: number }).readyState = 2;
    adapter.onerror?.({ status: xhr.status || 0 });
  };

  xhr.onloadend = () => {
    if (closed) return;
    (adapter as { readyState: number }).readyState = 2;
    adapter.onerror?.({ status: xhr.status || 0 });
  };

  xhr.open("GET", url, true);
  xhr.setRequestHeader("Accept", "text/event-stream");
  xhr.setRequestHeader("X-LocalMCP-Client", "mobile-rn");
  if (bearerToken) {
    xhr.setRequestHeader("Authorization", `Bearer ${bearerToken}`);
  }
  if (peerToken) {
    xhr.setRequestHeader("x-peer-token", peerToken);
  }
  xhr.send();
  return adapter;
}

function mapRawMessagesToTimeline(messages: readonly Record<string, unknown>[]): TimelineTurn[] {
  return messages.map((m, idx) => {
    const role = String(m.role || m.senderRole || m.senderType || m.direction || "").toLowerCase();
    const isUser =
      role === "user" ||
      role === "human" ||
      role === "outbound" ||
      role === "out" ||
      m.fromUser === true;
    const senderName = String(m.senderLabel || m.senderName || m.alias || m.botName || "").trim();
    const body = String(m.content ?? m.text ?? m.message ?? "");
    const text = !isUser && senderName && !body.startsWith(`**${senderName}**`) ? `**${senderName}**\n${body}` : body;
    return {
      seq: Number(m.seq ?? idx + 1) || idx + 1,
      kind: isUser ? "user" : "assistant",
      text,
      time: m.createdAt ? String(m.createdAt) : m.ts ? String(m.ts) : undefined,
      clientMsgId: m.clientMsgId ? String(m.clientMsgId) : m.deliveryId ? String(m.deliveryId) : undefined,
    };
  });
}

export function AppStoreProvider({ children }: { readonly children: React.ReactNode }) {
  const systemScheme = useColorScheme();
  const [ready, setReady] = useState(false);
  const [themePref, setThemePrefState] = useState<ThemePreference>("dark");
  const [localePref, setLocalePrefState] = useState<UiLocalePreference>("auto");
  const [sessionView, setSessionViewState] = useState<SessionViewMode>("projects");
  const [notifMode, setNotifModeState] = useState<NotificationMode>("action_only");
  const [displayInfo, setDisplayInfo] = useState<DisplayInfo>({ refreshRate: 60, width: 0, height: 0, supportedRates: [60] });
  const [devices, setDevices] = useState<readonly DeviceRecord[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState("");
  const [activeTab, setActiveTab] = useState<MobileTabId>("messages");
  const [reconnectEpoch, setReconnectEpoch] = useState(0);

  const [loadingBoot, setLoadingBoot] = useState(false);
  const [listRefreshPaused, setListRefreshPaused] = useState(false);
  const [hostDeviceId, setHostDeviceId] = useState("");
  const [authError, setAuthError] = useState("");
  const [connectionState, setConnectionState] = useState<"idle" | "connecting" | "online" | "error">("idle");
  const [liveMode, setLiveMode] = useState<"ws" | "sse" | "closed">("closed");
  const [lastRttMs, setLastRttMs] = useState<number | null>(null);
  const [sessions, setSessions] = useState<readonly SessionSummary[]>([]);
  const [bots, setBots] = useState<readonly BotRecord[]>([]);
  const [botFolders, setBotFolders] = useState<readonly BotFolder[]>([]);
  const [sharedBotContacts, setSharedBotContacts] = useState<readonly SharedBotContact[]>([]);
  const [rooms, setRooms] = useState<readonly RoomSummary[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<readonly PendingAskQuestion[]>([]);
  const [stats, setStats] = useState<SessionStats | null>(null);
  const [projects, setProjects] = useState<readonly ProjectCatalogEntry[]>([]);
  const [allowedRoots, setAllowedRoots] = useState<readonly string[]>([]);
  const [tempSessionsRoot, setTempSessionsRoot] = useState("");
  const [engines, setEngines] = useState<readonly EngineCatalogEntry[]>([]);
  const [modelsByEngine, setModelsByEngine] = useState<Readonly<Record<string, unknown>> | null>(null);
  const [skills, setSkills] = useState<readonly LocalSkillEntry[]>([]);
  const [capabilities, setCapabilities] = useState<ClientCapabilities>(DEFAULT_CAPS);
  const [quotaApiData, setQuotaApiData] = useState<QuotaApiPayload | null>(null);
  const [appUpdateState, setAppUpdateState] = useState<AppUpdateSnapshot>({});
  const [hostUpdateStatus, setHostUpdateStatus] = useState<HostUpdateStatusRecord | null>(null);
  const [peerDevices, setPeerDevices] = useState<readonly PeerDeviceEntry[]>([]);
  const [globalPolicy, setGlobalPolicy] = useState<GlobalPolicyRecord>({
    policyMd: "",
    policyAckToken: "",
    defaultRestrictedSandbox: false,
  });
  const [publicShareStats, setPublicShareStats] = useState<PublicShareStatsRecord>({
    enabled: true,
    activeCount: 0,
  });
  const [runningSendMode, setRunningSendMode] = useState<"steer" | "queue">("steer");
  const [agentIdleStopMinutes, setAgentIdleStopMinutes] = useState<number>(0);
  const [botMemoryEnabled, setBotMemoryEnabled] = useState<boolean>(true);
  const [routePref, setRoutePref] = useState<"auto" | "p2p_prefer" | "relay_only">("auto");
  const [botShareDeliveries, setBotShareDeliveries] = useState<
    ReadonlyMap<string, ReadonlyMap<string, BotShareDeliveryRecord>>
  >(() => new Map());

  const [pinnedBotsCollapsed, setPinnedBotsCollapsed] = useState(false);
  const [collapsedFolderIds, setCollapsedFolderIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedProjects, setExpandedProjects] = useState<ReadonlyMap<string, boolean>>(() => new Map());

  const [selectedSessionId, setSelectedSessionId] = useState("");
  const [activeDetailDeviceId, setActiveDetailDeviceId] = useState("");
  const [activeDetail, setActiveDetail] = useState<SessionDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [workspace, setWorkspace] = useState<WorkspaceDrawerState>({ open: false, tab: "files" });
  const [pendingCitePath, setPendingCitePath] = useState("");
  const [pendingShareIntake, setPendingShareIntake] = useState<PendingShareIntake | null>(null);
  const [pendingDeepLinkPair, setPendingDeepLinkPair] = useState("");
  const [pendingDeepLinkBotShare, setPendingDeepLinkBotShare] = useState("");
  const [toasts, setToasts] = useState<readonly ToastItem[]>([]);

  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const listRefreshPausedRef = useRef(false);
  listRefreshPausedRef.current = listRefreshPaused;
  const devicesRef = useRef<readonly DeviceRecord[]>([]);
  devicesRef.current = devices;
  const apiRef = useRef<LmcpApiClient | null>(null);
  const refreshAllRef = useRef<((force?: boolean) => Promise<void>) | null>(null);
  const refreshSeqRef = useRef(0);
  const peerClientsRef = useRef<Map<string, { sig: string; client: LmcpApiClient }>>(new Map());
  const activeDetailDeviceIdRef = useRef("");
  activeDetailDeviceIdRef.current = activeDetailDeviceId;

  const getClientForDevice = useCallback((deviceId = ""): LmcpApiClient | null => {
    const cleanId = String(deviceId || "").trim();
    const curHost = activeDeviceRef.current?.deviceId || "";
    if (!cleanId || !curHost || cleanId === curHost) return apiRef.current;
    const targetDev = devicesRef.current.find((d) => d.deviceId === cleanId);
    if (!targetDev || !targetDev.origin) return apiRef.current;
    const baseOrigin = targetDev.lastWorkingOrigin || targetDev.origin;
    const sig = `${baseOrigin}|${targetDev.token || ""}|${targetDev.peerToken || ""}`;
    const cached = peerClientsRef.current.get(cleanId);
    if (cached && cached.sig === sig) return cached.client;
    const client = new LmcpApiClient({
      baseOrigin,
      bearerToken: targetDev.token || "",
      peerToken: targetDev.peerToken || "",
      clientName: "mobile-rn",
      timeoutMs: 12000,
    });
    peerClientsRef.current.set(cleanId, { sig, client });
    return client;
  }, []);
  const liveRef = useRef<LmcpLiveTransport | null>(null);
  const activeDeviceRef = useRef<DeviceRecord | null>(null);
  const selectedSessionRef = useRef("");
  const activeDetailRef = useRef<SessionDetail | null>(null);
  const detailReqSeqRef = useRef(0);
  const botShareInflightRef = useRef<Set<string>>(new Set());
  const botShareProbedRef = useRef<Set<string>>(new Set());
  const optimisticMapRef = useRef<Map<string, OptimisticTurn[]>>(new Map());
  const draftsMapRef = useRef<Map<string, string>>(new Map());
  const pendingJobsRef = useRef<Array<() => void>>([]);
  const coalescerRef = useRef(
    createFrameCoalescer(
      () => {
        const jobs = pendingJobsRef.current.splice(0, pendingJobsRef.current.length);
        for (const fn of jobs) fn();
      },
      { minIntervalMs: 16 }
    )
  );

  const activeDevice = useMemo(
    () => devices.find((d) => d.deviceId === activeDeviceId) ?? devices[0] ?? null,
    [devices, activeDeviceId]
  );

  const resolvedTheme: ResolvedThemeMode = useMemo(() => {
    if (themePref === "light" || themePref === "dark") return themePref;
    return systemScheme === "light" ? "light" : "dark";
  }, [themePref, systemScheme]);

  const tokens = useMemo(() => getThemeTokens(resolvedTheme), [resolvedTheme]);
  const copy = useMemo(() => getTypedUiCopy(localePref), [localePref]);

  const quotaTelemetry = useMemo(
    () => computeQuotaTelemetry(activeDetail, quotaApiData),
    [activeDetail, quotaApiData]
  );

  const mergedEngines = useMemo(() => {
    const base = mergeModelsByEngineIntoEngines(engines, modelsByEngine);
    const seen = new Set(base.map((e) => String(e.engine || "").trim().toLowerCase()));
    const extra: EngineCatalogEntry[] = [];
    for (const key of Object.keys(ENGINE_ICON_ASSETS)) {
      const clean = key.trim().toLowerCase();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      extra.push({
        engine: clean,
        label: key,
        available: false,
        installed: false,
        canLaunch: false,
      });
    }
    return extra.length > 0 ? [...base, ...extra] : base;
  }, [engines, modelsByEngine]);

  activeDeviceRef.current = activeDevice;
  selectedSessionRef.current = selectedSessionId;
  activeDetailRef.current = activeDetail;

  useEffect(() => {
    const coalescer = coalescerRef.current;
    const timers = toastTimersRef.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      coalescer.dispose();
    };
  }, []);

  const dismissToast = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const showToast = useCallback((text: string, tone: ToastTone = "info") => {
    const clean = String(text || "").trim();
    if (!clean) return;
    const id = makeClientMsgId("toast");
    setToasts((prev) => [...prev.slice(-2), { id, text: clean, tone }]);
    const durationMs = tone === "error" ? 4500 : 2800;
    const timer = setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, durationMs);
    toastTimersRef.current.set(id, timer);
  }, []);

  const toastText = toasts.length > 0 ? (toasts[toasts.length - 1]?.text ?? "") : "";

  const syncMirror = useCallback(
    (
      nextTheme: ThemePreference,
      nextLocale: UiLocalePreference,
      nextView: SessionViewMode,
      nextNotif: NotificationMode,
      nextDevices: readonly DeviceRecord[],
      nextActiveId: string
    ) => {
      void LmcpBridge.syncPreferencesMirror(
        nextTheme,
        nextLocale,
        nextView,
        nextNotif,
        JSON.stringify(nextDevices),
        nextActiveId
      );
    },
    []
  );

  const applyBootData = useCallback((payload: Readonly<Record<string, unknown>>) => {
    const devId = String(payload.deviceId || activeDeviceRef.current?.deviceId || "").trim();
    if (devId) setHostDeviceId(devId);
    const devName = formatCleanDeviceName(
      payload.serverName || activeDeviceRef.current?.alias || devId || "LocalMCP",
      "LocalMCP"
    );
    const devPlatform = String(payload.platform || activeDeviceRef.current?.platform || "").trim();
    const devType = resolveDeviceIconKind({
      deviceId: devId,
      alias: devName,
      platform: devPlatform,
    });
    if (Array.isArray(payload.sessions)) {
      const tagged = (payload.sessions as SessionSummary[]).map((s) => ({
        ...s,
        sourceDeviceId: s.sourceDeviceId || devId,
        sourceDeviceName: s.sourceDeviceName || devName,
        sourceDeviceType: s.sourceDeviceType || devType,
        sourceDevicePlatform: s.sourceDevicePlatform || devPlatform,
        sourceDeviceIsSelf: s.sourceDeviceIsSelf !== false,
      }));
      setSessions(tagged);
    }
    if (Array.isArray(payload.bots)) setBots(payload.bots as BotRecord[]);
    if (Array.isArray(payload.botFolders)) {
      const nextFolders = payload.botFolders as BotFolder[];
      setBotFolders(nextFolders);
      setCollapsedFolderIds(new Set(nextFolders.filter((f) => f.collapsed).map((f) => f.id)));
    }
    if (Array.isArray(payload.rooms)) setRooms(payload.rooms as RoomSummary[]);
    if (Array.isArray(payload.projects)) setProjects(payload.projects as ProjectCatalogEntry[]);
    if (Array.isArray(payload.allowedRoots)) setAllowedRoots(payload.allowedRoots.map((r) => String(r)));
    if (typeof payload.tempSessionsRoot === "string") setTempSessionsRoot(payload.tempSessionsRoot);
    if (Array.isArray(payload.engines)) setEngines(payload.engines as EngineCatalogEntry[]);
    if (payload.modelsByEngine && typeof payload.modelsByEngine === "object") {
      setModelsByEngine(payload.modelsByEngine as Readonly<Record<string, unknown>>);
    }
    if (Array.isArray(payload.pendingQuestions)) {
      setPendingQuestions(payload.pendingQuestions as PendingAskQuestion[]);
    }
    if (payload.stats && typeof payload.stats === "object") {
      const rawStats = payload.stats as SessionStats;
      const taggedGroups = Array.isArray(rawStats.projectGroups)
        ? rawStats.projectGroups.map((g: ProjectGroupSummary) => ({
            ...g,
            sourceDeviceId: g.sourceDeviceId || devId,
            sourceDeviceName: g.sourceDeviceName || devName,
            sourceDeviceType: g.sourceDeviceType || devType,
            sourceDevicePlatform: g.sourceDevicePlatform || devPlatform,
            sourceDeviceIsSelf: g.sourceDeviceIsSelf !== false,
          }))
        : undefined;
      setStats(taggedGroups ? { ...rawStats, projectGroups: taggedGroups } : rawStats);
    }
    if (payload.capabilities && typeof payload.capabilities === "object") {
      setCapabilities(payload.capabilities as ClientCapabilities);
    }
    if (payload.quota && typeof payload.quota === "object") {
      setQuotaApiData(payload.quota as QuotaApiPayload);
    }
    if (payload.updateStatus && typeof payload.updateStatus === "object") {
      setHostUpdateStatus(payload.updateStatus as HostUpdateStatusRecord);
    }
    const prefs =
      payload.preferences && typeof payload.preferences === "object"
        ? (payload.preferences as Record<string, unknown>)
        : {};
    const bootSendMode = payload.runningSendMode ?? prefs.runningSendMode;
    if (bootSendMode === "queue" || bootSendMode === "steer") {
      setRunningSendMode(bootSendMode);
    }
    const bootIdleStop = payload.agentIdleStopMinutes ?? prefs.agentIdleStopMinutes;
    if (typeof bootIdleStop === "number" && Number.isFinite(bootIdleStop)) {
      setAgentIdleStopMinutes(bootIdleStop);
    }
    const bootBotMemory = payload.botMemoryEnabled ?? prefs.botMemoryEnabled;
    if (typeof bootBotMemory === "boolean") {
      setBotMemoryEnabled(bootBotMemory);
    }
    if (payload.globalPolicy && typeof payload.globalPolicy === "object") {
      const gp = payload.globalPolicy as Record<string, unknown>;
      setGlobalPolicy({
        policyMd: typeof gp.policyMd === "string" ? gp.policyMd : "",
        policyAckToken: typeof gp.policyAckToken === "string" ? gp.policyAckToken : "",
        defaultRestrictedSandbox: Boolean(gp.defaultRestrictedSandbox),
      });
    }
    if (Array.isArray(payload.peers)) {
      setPeerDevices(payload.peers as PeerDeviceEntry[]);
    }
    const initDetail = (payload.initialDetail ?? payload.detail) as SessionDetail | undefined;
    if (initDetail && typeof initDetail === "object" && !selectedSessionRef.current) {
      if (!activeDetailRef.current) {
        activeDetailRef.current = initDetail;
        setActiveDetail(initDetail);
      }
    }
  }, []);

  const cacheBotShareDeliveriesList = useCallback((botId: string, list: unknown) => {
    const id = String(botId || "").trim();
    if (!id || !Array.isArray(list)) return;
    const inner = new Map<string, BotShareDeliveryRecord>();
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as BotShareDeliveryRecord;
      if (item.deliveryId) inner.set(String(item.deliveryId), item);
    }
    setBotShareDeliveries((prev) => {
      const next = new Map(prev);
      next.set(id, inner);
      return next;
    });
  }, []);

  const ensureBotShareDelivery = useCallback(
    async (botId: string, deliveryId = "") => {
      const client = apiRef.current;
      const id = String(botId || "").trim();
      if (!client || !id || botShareInflightRef.current.has(id)) return;
      const probeKey = deliveryId ? `${id}:${deliveryId}` : `${id}:*`;
      if (botShareProbedRef.current.has(probeKey)) return;
      botShareProbedRef.current.add(probeKey);
      if (botShareProbedRef.current.size > 1024) botShareProbedRef.current.clear();
      botShareInflightRef.current.add(id);
      try {
        const res = await client.requestJson<Record<string, unknown>>(
          `/api/ui/bots/${encodeURIComponent(id)}/session`
        );
        if (res.ok && Array.isArray(res.data?.shareDeliveries)) {
          cacheBotShareDeliveriesList(id, res.data.shareDeliveries);
        }
      } finally {
        botShareInflightRef.current.delete(id);
      }
    },
    [cacheBotShareDeliveriesList]
  );

  const resetSessionData = useCallback(() => {
    detailReqSeqRef.current += 1;
    optimisticMapRef.current.clear();
    botShareInflightRef.current.clear();
    botShareProbedRef.current.clear();
    activeDetailRef.current = null;
    setSessions([]);
    setBots([]);
    setBotFolders([]);
    setSharedBotContacts([]);
    setRooms([]);
    setPendingQuestions([]);
    setStats(null);
    setProjects([]);
    setAllowedRoots([]);
    setTempSessionsRoot("");
    setEngines([]);
    setModelsByEngine(null);
    setBotShareDeliveries(new Map());
    setSkills([]);
    setQuotaApiData(null);
    setSelectedSessionId("");
    setActiveDetail(null);
    setLoadingDetail(false);
    setLoadingOlder(false);
    setAuthError("");
    setPendingCitePath("");
    setWorkspace({ open: false, tab: "files" });
    LmcpBridge.clearWorkspaceSession();
    LmcpBridge.updateWorkspaceContext({
      reset: true,
      visible: false,
      cwd: "",
      subagents: [],
    });
  }, []);

  const openSessionInternal = useCallback(
    async (sessionId: string, opts?: { silent?: boolean; deviceId?: string }) => {
      const curHost = activeDeviceRef.current?.deviceId || "";
      const targetDeviceId = String(opts?.deviceId || activeDetailDeviceIdRef.current || curHost || "").trim();
      const isRemote = Boolean(targetDeviceId && curHost && targetDeviceId !== curHost);
      const client = getClientForDevice(targetDeviceId);
      if (!client || !sessionId) return;
      const reqSeq = ++detailReqSeqRef.current;
      activeDetailDeviceIdRef.current = targetDeviceId;
      setActiveDetailDeviceId(targetDeviceId);
      setSelectedSessionId(sessionId);
      if (!opts?.silent) setLoadingDetail(true);
      if (!isRemote) {
        liveRef.current?.updateSubscription({ sessionId });
      }
      const res = await client.fetchSessionDetail(sessionId, { limit: 120, force: true });
      if (reqSeq !== detailReqSeqRef.current) return;
      if (res.ok && res.data) {
        const raw = (res.data.session ?? res.data) as SessionDetail;
        const tagged: SessionDetail = {
          ...raw,
          sourceDeviceId: raw.sourceDeviceId || (isRemote ? targetDeviceId : curHost || undefined),
        };
        const optsList = optimisticMapRef.current.get(sessionId) ?? [];
        const nextDetail =
          optsList.length > 0
            ? reconcileOptimisticTimeline(tagged, optsList).detail
            : tagged;
        if (!isRemote && nextDetail.botId && Array.isArray((res.data as Record<string, unknown>).shareDeliveries)) {
          cacheBotShareDeliveriesList(nextDetail.botId, (res.data as Record<string, unknown>).shareDeliveries);
        }
        activeDetailRef.current = nextDetail;
        setActiveDetail(nextDetail);
      } else if (!isRemote && (res.status === 401 || res.status === 403)) {
        setAuthError(copy.auth.sessionExpired);
      }
      if (!opts?.silent) setLoadingDetail(false);
    },
    [cacheBotShareDeliveriesList, copy.auth.sessionExpired, getClientForDevice]
  );

  const openSession = useCallback(
    async (sessionId: string, deviceId = "") => {
      await openSessionInternal(sessionId, { deviceId });
    },
    [openSessionInternal]
  );

  const createNewSession = useCallback(
    async (input: {
      engine: string;
      cwd?: string;
      prompt?: string;
      model?: string;
      effort?: string;
      deviceId?: string;
    }): Promise<{ ok: boolean; sessionId?: string; error?: string }> => {
      const client = apiRef.current;
      const engine = String(input.engine || "").trim() || "codex";
      const cwd = String(input.cwd || "").trim();
      const prompt = String(input.prompt || "").trim();
      if (!prompt) {
        const draftId = `__draft__:${engine}:${Date.now().toString(36)}`;
        const draftDetail: SessionDetail = {
          id: draftId,
          engine,
          title: "",
          cwd,
          status: "ready",
          canReply: true,
          timeline: [],
        };
        activeDetailRef.current = draftDetail;
        setSelectedSessionId(draftId);
        setActiveDetail(draftDetail);
        return { ok: true, sessionId: draftId };
      }
      if (!client) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{
        readonly ok?: boolean;
        readonly id?: string;
        readonly sessionId?: string;
        readonly sessionKey?: string;
        readonly session?: SessionDetail;
        readonly error?: string;
      }>(
        "/api/ui/sessions/create",
        {
          method: "POST",
          body: JSON.stringify({
            engine,
            cwd: cwd || undefined,
            prompt,
            ...(input.model ? { model: input.model } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
          }),
        }
      );
      if (res.ok && res.data) {
        const createdId = String(res.data.id || res.data.sessionId || res.data.sessionKey || res.data.session?.id || "");
        void refreshAllRef.current?.(false);
        if (createdId) {
          await openSessionInternal(createdId);
          return { ok: true, sessionId: createdId };
        }
        return { ok: true };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork, openSessionInternal]
  );

  const openBotChat = useCallback(
    async (bot: BotRecord) => {
      const client = apiRef.current;
      if (bot.runtimeKind === "external") {
        const extKey = `${BOT_EXTERNAL_PREFIX}${bot.botId}`;
        const reqSeq = ++detailReqSeqRef.current;
        setSelectedSessionId(extKey);
        setLoadingDetail(true);
        const placeholder: SessionDetail = {
          id: extKey,
          engine: "external",
          title: bot.name || bot.botId,
          botId: bot.botId,
          cwd: "",
          runtimeKind: "external",
          status: "ready",
          timeline: [],
        };
        setActiveDetail(placeholder);
        if (client) {
          const res = await client.requestJson<{ readonly messages?: readonly Record<string, unknown>[] }>(
            `/api/ui/bots/${encodeURIComponent(bot.botId)}/messages`
          );
          if (reqSeq !== detailReqSeqRef.current) return;
          if (res.ok && Array.isArray(res.data?.messages)) {
            setActiveDetail({
              ...placeholder,
              timeline: mapRawMessagesToTimeline(res.data.messages),
            });
          }
        }
        setLoadingDetail(false);
        return;
      }

      const boundSid = String(bot.runtime?.sessionId || "").trim();
      const boundEng = String(bot.runtime?.engine || bot.defaultEngine || "").trim();
      if (boundSid && boundEng) {
        const compositeKey = boundSid.includes(":") ? boundSid : `${boundEng}:${boundSid}`;
        await openSessionInternal(compositeKey);
        return;
      }
      if (client) {
        const reqSeq = ++detailReqSeqRef.current;
        const botSesRes = await client.requestJson<Record<string, unknown>>(
          `/api/ui/bots/${encodeURIComponent(bot.botId)}/session`
        );
        if (reqSeq !== detailReqSeqRef.current) return;
        if (botSesRes.ok && Array.isArray(botSesRes.data?.shareDeliveries)) {
          cacheBotShareDeliveriesList(bot.botId, botSesRes.data.shareDeliveries);
        }
        const sk = String(botSesRes.data?.sessionKey || "");
        if (botSesRes.ok && sk) {
          await openSessionInternal(sk);
          return;
        }
      }
      const draftId = `__bot_draft__:${bot.botId}`;
      setSelectedSessionId(draftId);
      const draftDetail: SessionDetail = {
        id: draftId,
        engine: bot.defaultEngine || bot.runtime?.engine || "codex",
        title: bot.name || bot.botId,
        botId: bot.botId,
        cwd: bot.defaultCwd || "",
        runtimeKind: bot.runtimeKind || "local",
        status: "ready",
        timeline: [],
      };
      activeDetailRef.current = draftDetail;
      setActiveDetail(draftDetail);
    },
    [cacheBotShareDeliveriesList, openSessionInternal]
  );

  const openRoomChat = useCallback(async (room: RoomSummary) => {
    const client = apiRef.current;
    if (!client) return;
    const roomKey = `${ROOM_SESSION_PREFIX}${room.id}`;
    const reqSeq = ++detailReqSeqRef.current;
    setSelectedSessionId(roomKey);
    setLoadingDetail(true);
    const baseDetail: SessionDetail = {
      id: roomKey,
      engine: "room",
      title: room.title || room.id,
      status: room.status || "ready",
      timeline: [],
    };
    setActiveDetail(baseDetail);
    const res = await client.requestJson<{ readonly messages?: readonly Record<string, unknown>[]; readonly room?: RoomSummary }>(
      `/api/ui/rooms/${encodeURIComponent(room.id)}?limit=120`
    );
    if (reqSeq !== detailReqSeqRef.current) return;
    if (res.ok && res.data) {
      const msgs = Array.isArray(res.data.messages) ? mapRawMessagesToTimeline(res.data.messages) : [];
      setActiveDetail({
        ...baseDetail,
        title: res.data.room?.title || baseDetail.title,
        timeline: msgs,
      });
    }
    setLoadingDetail(false);
  }, []);

  const openSharedBotChat = useCallback(async (contact: SharedBotContact) => {
    const client = apiRef.current;
    if (!client || !contact.contactId) return;
    const key = `${SHARED_BOT_PREFIX}${contact.contactId}`;
    const reqSeq = ++detailReqSeqRef.current;
    setSelectedSessionId(key);
    setLoadingDetail(true);
    const baseDetail: SessionDetail = {
      id: key,
      engine: "shared-bot",
      title: contact.name || contact.remoteBotId || contact.contactId,
      runtimeKind: "external",
      status: contact.status || "ready",
      timeline: [],
    };
    setActiveDetail(baseDetail);
    const res = await client.requestJson<{ readonly messages?: readonly Record<string, unknown>[] }>(
      `/api/ui/shared-bot-contacts/${encodeURIComponent(contact.contactId)}/messages?limit=100`
    );
    if (reqSeq !== detailReqSeqRef.current) return;
    if (res.ok && Array.isArray(res.data?.messages)) {
      setActiveDetail({
        ...baseDetail,
        timeline: mapRawMessagesToTimeline(res.data.messages),
      });
    }
    setLoadingDetail(false);
  }, []);

  const refreshAll = useCallback(
    async (force = false) => {
      const client = apiRef.current;
      if (!client) return;
      const reqSeq = ++refreshSeqRef.current;
      setLoadingBoot(true);
      setConnectionState("connecting");
      const [bootRes, botsRes, sharedRes, qRes] = await Promise.all([
        client.fetchBoot({ limit: 2000, force }),
        client.fetchBots(),
        client.fetchSharedBotContacts(),
        client.fetchPendingQuestions(50),
      ]);
      if (reqSeq !== refreshSeqRef.current) return;
      if (bootRes.ok && bootRes.data) {
        applyBootData(bootRes.data as unknown as Record<string, unknown>);
        setAuthError("");
        setConnectionState("online");
        // Parallel multi-device session aggregation across other paired devices
        const bootRec = bootRes.data as Record<string, unknown>;
        const primaryId = String(bootRec.deviceId || activeDeviceRef.current?.deviceId || "").trim();
        const primaryPlatform = String(bootRec.platform || activeDeviceRef.current?.platform || "").trim();
        const extraDevices = devicesRef.current.filter((d) => d.deviceId && d.deviceId !== primaryId && d.origin);
        if (extraDevices.length > 0 && Array.isArray(bootRes.data.sessions)) {
          const primaryName = formatCleanDeviceName(
            bootRec.serverName || activeDeviceRef.current?.alias || primaryId,
            "LocalMCP"
          );
          const primaryType = resolveDeviceIconKind({ deviceId: primaryId, alias: primaryName, platform: primaryPlatform });
          const primaryTagged = (bootRes.data.sessions as SessionSummary[]).map((s) => ({
            ...s,
            sourceDeviceId: s.sourceDeviceId || primaryId,
            sourceDeviceName: s.sourceDeviceName || primaryName,
            sourceDeviceType: s.sourceDeviceType || primaryType,
            sourceDevicePlatform: s.sourceDevicePlatform || primaryPlatform,
            sourceDeviceIsSelf: true,
          }));
          void Promise.all(
            extraDevices.slice(0, 6).map(async (dev) => {
              try {
                const peerClient = getClientForDevice(dev.deviceId);
                if (!peerClient) return { dev, sessions: [] as SessionSummary[] };
                const pr = await peerClient.fetchSessions("limit=120");
                if (!pr.ok || !Array.isArray(pr.data?.sessions)) return { dev, sessions: [] as SessionSummary[] };
                const devLabel = formatCleanDeviceName(dev.alias || dev.name || dev.hostname || dev.deviceId, dev.deviceId);
                const devPlatform = String(dev.platform || "").trim();
                const devKind = resolveDeviceIconKind({ deviceId: dev.deviceId, alias: devLabel, platform: devPlatform });
                const tagged = pr.data.sessions.map((s) => {
                  const rawProjKey = s.rawProjectKey || s.projectKey || "__ungrouped__";
                  return {
                    ...s,
                    compositeId: `${dev.deviceId}::${s.id}`,
                    rawProjectKey: rawProjKey,
                    projectKey: `${dev.deviceId}::${rawProjKey}`,
                    sourceDeviceId: dev.deviceId,
                    sourceDeviceName: devLabel,
                    sourceDeviceType: devKind,
                    sourceDevicePlatform: devPlatform,
                    sourceDeviceIsSelf: false,
                  };
                });
                return { dev, sessions: tagged };
              } catch {
                return { dev, sessions: [] as SessionSummary[] };
              }
            })
          ).then((batches) => {
            if (reqSeq !== refreshSeqRef.current) return;
            const extras = batches.flatMap((b) => b.sessions);
            if (extras.length === 0) return;
            const seen = new Set<string>();
            const merged: SessionSummary[] = [];
            for (const s of [...primaryTagged, ...extras]) {
              const k = s.compositeId || `${s.sourceDeviceId || ""}::${s.id}`;
              if (seen.has(k)) continue;
              seen.add(k);
              merged.push(s);
            }
            setSessions(merged);
            // Merge peer engineCounts and projectGroups into stats
            setStats((prev) => {
              const base = prev || {};
              const engineCounts: Record<string, number> = { ...(base.engineCounts || {}) };
              const groupMap = new Map<string, ProjectGroupSummary>();
              for (const g of base.projectGroups || []) groupMap.set(g.key, g);
              for (const s of extras) {
                if (s.archived) continue;
                if (s.engine) engineCounts[s.engine] = (engineCounts[s.engine] || 0) + 1;
                const rawProjKey = s.rawProjectKey || s.projectKey || "__ungrouped__";
                const gKey = s.projectKey || `${s.sourceDeviceId}::${rawProjKey}`;
                const existing = groupMap.get(gKey);
                if (existing) {
                  groupMap.set(gKey, {
                    ...existing,
                    totalCount: existing.totalCount + 1,
                    runningCount: (existing.runningCount || 0) + (s.status === "running" ? 1 : 0),
                    waitingCount: (existing.waitingCount || 0) + (s.status === "waiting" ? 1 : 0),
                  });
                } else {
                  groupMap.set(gKey, {
                    key: gKey,
                    rawPath: s.cwd || rawProjKey,
                    path: s.cwd || "",
                    name: s.projectName || (s.cwd ? s.cwd.split(/[\\/]/).filter(Boolean).pop() : "") || rawProjKey,
                    totalCount: 1,
                    runningCount: s.status === "running" ? 1 : 0,
                    waitingCount: s.status === "waiting" ? 1 : 0,
                    sourceDeviceId: s.sourceDeviceId,
                    sourceDeviceName: s.sourceDeviceName,
                    sourceDeviceType: s.sourceDeviceType,
                    sourceDevicePlatform: s.sourceDevicePlatform,
                    sourceDeviceIsSelf: false,
                  });
                }
              }
              return {
                ...base,
                engineCounts,
                projectGroups: [...groupMap.values()],
              };
            });
          });
        }
      } else if (bootRes.status === 401 || bootRes.status === 403) {
        setAuthError(copy.auth.sessionExpired);
        setConnectionState("error");
      } else if (!bootRes.ok) {
        setConnectionState("error");
      }
      if (botsRes.ok && botsRes.data) {
        if (Array.isArray(botsRes.data.bots)) setBots(botsRes.data.bots);
        if (Array.isArray(botsRes.data.folders)) setBotFolders(botsRes.data.folders);
      }
      if (sharedRes.ok && sharedRes.data && Array.isArray(sharedRes.data.contacts)) {
        setSharedBotContacts(sharedRes.data.contacts);
      }
      if (qRes.ok && qRes.data && Array.isArray(qRes.data.questions)) {
        setPendingQuestions(qRes.data.questions);
      }
      void client.requestJson<{ readonly skills?: readonly LocalSkillEntry[] }>("/api/ui/skills").then((res) => {
        if (reqSeq !== refreshSeqRef.current) return;
        if (res.ok && res.data && Array.isArray(res.data.skills)) setSkills(res.data.skills);
      });
      void client.requestJson<QuotaApiPayload>("/api/ui/quota").then((res) => {
        if (reqSeq !== refreshSeqRef.current) return;
        if (res.ok && res.data) setQuotaApiData(res.data);
      });
      setLoadingBoot(false);
    },
    [applyBootData, copy.auth.sessionExpired, getClientForDevice]
  );
  refreshAllRef.current = refreshAll;

  const searchSessionsServer = useCallback(async (query: string): Promise<readonly SessionSummary[] | null> => {
    const client = apiRef.current;
    const clean = query.trim();
    if (!client || !clean) return null;
    const res = await client.fetchSessions(`q=${encodeURIComponent(clean)}&limit=200`);
    if (res.ok && Array.isArray(res.data?.sessions)) {
      return res.data.sessions;
    }
    return null;
  }, []);

  const wireDeviceClient = useCallback(
    (device: DeviceRecord | null) => {
      liveRef.current?.stop();
      liveRef.current = null;
      apiRef.current = null;
      setLiveMode("closed");
      if (!device) {
        setConnectionState("idle");
        LmcpBridge.clearWorkspaceSession();
        return;
      }
      const origin = device.lastWorkingOrigin || device.origin;
      // Direct single-device connections must never send origin/host as X-LocalMCP-Device.
      const forwardDeviceId = "";
      const client = new LmcpApiClient({
        baseOrigin: origin,
        bearerToken: device.token || "",
        peerToken: device.peerToken || "",
        targetDeviceId: forwardDeviceId,
        clientName: "mobile-rn",
        onTokenRenewed: (newTok) => {
          if (activeDeviceRef.current?.deviceId === device.deviceId) {
            activeDeviceRef.current = { ...activeDeviceRef.current, token: newTok };
          }
          liveRef.current?.setBearerToken(newTok);
          void LmcpBridge.updateRenewedToken(device.deviceId, newTok);
          LmcpBridge.setActiveWorkspaceSession(origin, newTok, device.peerToken || "", forwardDeviceId);
          setDevices((prev) =>
            prev.map((d) => (d.deviceId === device.deviceId ? { ...d, token: newTok } : d))
          );
        },
      });
      apiRef.current = client;
      LmcpBridge.setActiveWorkspaceSession(origin, device.token || "", device.peerToken || "", forwardDeviceId);

      const live = new LmcpLiveTransport({
        origin,
        bearerToken: device.token || "",
        wsFactory: (url, protocols) => new WebSocket(url, protocols) as unknown as never,
        sseFactory: (url) =>
          createRnEventSource(
            url,
            activeDeviceRef.current?.token || "",
            activeDeviceRef.current?.peerToken || ""
          ),
        subscribeSsePost: async (clientId, sub) => {
          await client.requestJson("/api/ui/stream/subscribe", {
            method: "POST",
            body: JSON.stringify({ clientId, ...sub }),
          });
        },
        ticketProvider: async () => {
          const res = await client.issueWsTicket();
          return res.ok && res.data?.ticket ? res.data.ticket : "";
        },
        onRttMs: (ms) => {
          setLastRttMs(ms);
        },
        onTokenRenewed: (newTok) => {
          if (activeDeviceRef.current?.deviceId === device.deviceId) {
            activeDeviceRef.current = { ...activeDeviceRef.current, token: newTok };
          }
          client.setBearerToken(newTok);
          void LmcpBridge.updateRenewedToken(device.deviceId, newTok);
          LmcpBridge.setActiveWorkspaceSession(origin, newTok, device.peerToken || "", forwardDeviceId);
          setDevices((prev) =>
            prev.map((d) => (d.deviceId === device.deviceId ? { ...d, token: newTok } : d))
          );
        },
        onAuthRevoked: () => {
          setAuthError(copy.auth.sessionExpired);
          setConnectionState("error");
        },
        onModeChange: (mode) => {
          setLiveMode(mode);
          if (mode === "ws" || mode === "sse") setConnectionState("online");
        },
        onEvent: (evt) => {
          pendingJobsRef.current.push(() => {
            if (!evt || typeof evt !== "object") return;
            const kind = String(evt.type || "");
            if (kind === "sessions_updated" || kind === "bots_updated" || kind === "rooms_updated") {
              if (listRefreshPausedRef.current && kind === "sessions_updated") return;
              void refreshAll(false);
              return;
            }
            const curSid = selectedSessionRef.current;
            if (kind === "session_delta" && evt.sessionId === curSid) {
              const prev = activeDetailRef.current;
              if (!prev || prev.id !== curSid) return;
              const applied = applySessionDeltaPure(
                prev,
                evt as unknown as SessionDeltaPayload,
                { optimisticTurns: optimisticMapRef.current.get(curSid) ?? [] }
              );
              if (applied.remainingOptimistic.length > 0) {
                optimisticMapRef.current.set(curSid, [...applied.remainingOptimistic]);
              } else {
                optimisticMapRef.current.delete(curSid);
              }
              if (applied.needsFullCatchup) {
                void openSessionInternal(curSid, { silent: true });
                return;
              }
              activeDetailRef.current = applied.detail;
              setActiveDetail(applied.detail);
            }
          });
          coalescerRef.current.schedule();
        },
      });
      liveRef.current = live;
      live.start(selectedSessionRef.current ? { sessionId: selectedSessionRef.current } : {});
    },
    [copy.auth.sessionExpired, openSessionInternal, refreshAll]
  );

  // Dual-read lossless OTA migration at cold launch
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [snapshot, disp, updateRaw] = await Promise.all([
          LmcpBridge.readDualStoreSnapshot(),
          LmcpBridge.getDisplayInfo(),
          LmcpBridge.getAppUpdateStateJson(),
        ]);
        if (cancelled) return;
        setDisplayInfo(disp);
        try {
          const parsedUpd = JSON.parse(updateRaw) as AppUpdateSnapshot;
          if (parsedUpd && typeof parsedUpd === "object") setAppUpdateState(parsedUpd);
        } catch {}
        const migrated = mergeDualReadDeviceStores({
          nativeSecureDevicesJson: snapshot.nativeSecureDevicesJson,
          nativeActiveDeviceJson: snapshot.nativeActiveDeviceJson,
          flutterPrefs: snapshot.flutterPrefs,
        });
        setDevices(migrated.devices);
        setActiveDeviceId(migrated.activeDeviceId);
        setThemePrefState(migrated.preferences.theme);
        setLocalePrefState(migrated.preferences.locale);
        setSessionViewState(migrated.preferences.sessionView);
        setNotifModeState(migrated.preferences.notificationMode);
        const savedRoutePref = String(snapshot.flutterPrefs?.["flutter.lmcp_rn_route_pref_v1"] || "").trim().toLowerCase();
        if (savedRoutePref === "p2p_prefer" || savedRoutePref === "relay_only" || savedRoutePref === "auto") {
          setRoutePref(savedRoutePref);
        }
        LmcpBridge.logBenchmark(
          "OTA_MIGRATION_OK",
          `native=${migrated.sources.nativeCount} flutter=${migrated.sources.flutterCount} merged=${migrated.sources.mergedCount} theme=${migrated.preferences.theme} locale=${migrated.preferences.locale} notif=${migrated.preferences.notificationMode}`
        );
        if (migrated.sources.flutterCount > 0) {
          for (const dev of migrated.devices) {
            await LmcpBridge.upsertDevice(JSON.stringify(dev), dev.deviceId === migrated.activeDeviceId, true);
          }
        }
        syncMirror(
          migrated.preferences.theme,
          migrated.preferences.locale,
          migrated.preferences.sessionView,
          migrated.preferences.notificationMode,
          migrated.devices,
          migrated.activeDeviceId
        );
      } catch {
        // Keep safe defaults if native storage is temporarily unavailable.
      } finally {
        if (!cancelled) setReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [syncMirror]);

  const closeActiveSession = useCallback(() => {
    detailReqSeqRef.current += 1;
    activeDetailRef.current = null;
    activeDetailDeviceIdRef.current = "";
    setActiveDetailDeviceId("");
    setSelectedSessionId("");
    setActiveDetail(null);
    setWorkspace((prev) => ({ ...prev, open: false, openFilePath: undefined }));
    liveRef.current?.updateSubscription({ sessionId: "" });
  }, []);

  const handleDeepLink = useCallback(
    async (rawLink: string) => {
      const clean = String(rawLink || "").trim();
      if (!clean) return;
      if (clean.startsWith("localmcp://bot-share")) {
        closeActiveSession();
        setPendingDeepLinkBotShare(clean);
        setActiveTab("contacts");
        showToast(copy.workbench.rooms.sharedBotAddTitle);
        return;
      }
      if (clean.startsWith("localmcp://pair") || clean.includes("origin=")) {
        closeActiveSession();
        setPendingDeepLinkPair(clean);
        setActiveTab("connect");
        showToast(copy.workbench.rooms.connectScanBtn);
        return;
      }
      const m = clean.match(/sessionId=([^&]+)/);
      if (m && m[1]) {
        await openSessionInternal(decodeURIComponent(m[1]));
      }
    },
    [
      closeActiveSession,
      copy.workbench.rooms.connectScanBtn,
      copy.workbench.rooms.sharedBotAddTitle,
      openSessionInternal,
      showToast,
    ]
  );

  // Consume initial Android intent payload (deepLink, notification tap, ACTION_SEND share intake)
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    void LmcpBridge.getInitialIntentPayload().then((payload) => {
      if (cancelled) return;
      if (payload.deepLink) void handleDeepLink(payload.deepLink);
      if (payload.sessionId) void openSessionInternal(payload.sessionId);
      if (payload.shareText || (Array.isArray(payload.shareFiles) && payload.shareFiles.length > 0)) {
        setPendingShareIntake({
          text: payload.shareText || "",
          files: Array.isArray(payload.shareFiles) ? payload.shareFiles : [],
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [ready, handleDeepLink, openSessionInternal]);

  // Prewarm offline workspace WebView immediately once ready or theme/locale/context updates
  useEffect(() => {
    if (!ready) return;
    LmcpBridge.prewarmWorkspace(resolvedTheme, copy);
    if (workspace.open) {
      const targetDev = activeDetailDeviceIdRef.current;
      const curHost = activeDeviceRef.current?.deviceId || "";
      const devObj =
        targetDev && targetDev !== curHost
          ? devicesRef.current.find((d) => d.deviceId === targetDev) ?? activeDeviceRef.current
          : activeDeviceRef.current;
      if (devObj) {
        LmcpBridge.setActiveWorkspaceSession(
          devObj.lastWorkingOrigin || devObj.origin || "",
          devObj.token || "",
          devObj.peerToken || "",
          targetDev && targetDev !== curHost ? targetDev : ""
        );
      }
    }
    const subagentsList = activeDetail?.activeSubagents || [];
    const subEngineIcons: Record<string, string> = {};
    for (const sa of subagentsList) {
      const engKey = String((sa as unknown as Record<string, unknown>)?.engine || "").trim().toLowerCase();
      if (engKey && !subEngineIcons[engKey]) {
        const asset = ENGINE_ICON_ASSETS[engKey];
        if (asset?.svg) subEngineIcons[engKey] = asset.svg;
      }
    }
    LmcpBridge.updateWorkspaceContext({
      theme: resolvedTheme,
      visible: workspace.open,
      activeTab: workspace.tab,
      cwd: activeDetail?.cwd || "",
      subagents: subagentsList,
      engineIcons: subEngineIcons,
      parentSessionId: activeDetail?.parentSessionId || "",
      parentTitle: activeDetail?.parentTitle || "",
      maximized: Boolean(workspace.maximized),
      copy: buildWorkspaceCopyDict(copy),
      ...(workspace.openFilePath ? { openFilePath: workspace.openFilePath } : {}),
      ...(workspace.openFileLine && workspace.openFileLine > 0 ? { openFileLine: workspace.openFileLine } : {}),
    });
  }, [
    ready,
    resolvedTheme,
    copy,
    workspace.open,
    workspace.tab,
    workspace.openFilePath,
    workspace.openFileLine,
    workspace.maximized,
    activeDetail?.cwd,
    activeDetail?.activeSubagents,
    activeDetail?.parentSessionId,
    activeDetail?.parentTitle,
    activeDetailDeviceId,
  ]);

  // Connect active device once ready or switched
  useEffect(() => {
    if (!ready) return;
    wireDeviceClient(activeDevice);
    if (activeDevice) {
      void refreshAll(true);
    }
    return () => {
      liveRef.current?.stop();
    };
  }, [
    ready,
    activeDevice?.deviceId,
    activeDevice?.origin,
    activeDevice?.lastWorkingOrigin,
    reconnectEpoch,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  // Subscribe to native workspace, deep-link, notification, share-intake, and update events
  useEffect(() => {
    if (!lmcpEventEmitter) return;
    const subs = [
      lmcpEventEmitter.addListener("lmcpWorkspaceClose", () => {
        setWorkspace((prev) => ({ ...prev, open: false, openFilePath: undefined }));
      }),
      lmcpEventEmitter.addListener("lmcpWorkspaceCiteFile", (filePath: unknown) => {
        setPendingCitePath(String(filePath || ""));
        setWorkspace((prev) => ({ ...prev, open: false, openFilePath: undefined }));
      }),
      lmcpEventEmitter.addListener("lmcpWorkspaceOpenSubagent", (sid: unknown) => {
        const cleanSid = String(sid || "");
        if (cleanSid) {
          setWorkspace((prev) => ({ ...prev, open: false, openFilePath: undefined, openFileLine: undefined }));
          void openSessionInternal(cleanSid);
        }
      }),
      lmcpEventEmitter.addListener("lmcpWorkspaceMaximize", () => {
        setWorkspace((prev) => ({ ...prev, maximized: !prev.maximized }));
      }),
      lmcpEventEmitter.addListener("lmcpWorkspaceTab", (rawTab: unknown) => {
        const t = String(rawTab || "").trim() as WorkspaceDrawerState["tab"];
        if (t === "files" || t === "git" || t === "shell" || t === "browser" || t === "subagents") {
          setWorkspace((prev) => ({ ...prev, tab: t }));
        }
      }),
      lmcpEventEmitter.addListener("lmcpWorkspaceDownload", (raw: unknown) => {
        try {
          const parsed = JSON.parse(String(raw ?? "{}")) as { pathWithQuery?: string; fileName?: string };
          const pq = String(parsed.pathWithQuery || "").trim();
          const fname = String(parsed.fileName || "download").trim();
          if (!pq) return;
          const targetDevId = activeDetailDeviceIdRef.current;
          const curHost = activeDeviceRef.current?.deviceId || "";
          const dev =
            targetDevId && targetDevId !== curHost
              ? devicesRef.current.find((d) => d.deviceId === targetDevId) ?? activeDeviceRef.current
              : activeDeviceRef.current;
          const origin = String(dev?.lastWorkingOrigin || dev?.origin || "").replace(/\/+$/, "");
          if (!origin) return;
          const fullUrl = `${origin}${pq.startsWith("/") ? pq : `/${pq}`}`;
          void LmcpBridge.downloadToDownloads(
            fullUrl,
            fname,
            dev?.token || "",
            dev?.peerToken || "",
            targetDevId && targetDevId !== curHost ? targetDevId : "",
            origin
          ).then((ok) => {
            showToast(ok ? copy.workbench.filesDownload : copy.workbench.errorGeneric, ok ? "ok" : "error");
          });
        } catch {}
      }),
      lmcpEventEmitter.addListener("lmcpWorkspaceOpenExternal", (rawUrl: unknown) => {
        const u = String(rawUrl || "").trim();
        if (u) void LmcpBridge.openExternalUrl(u);
      }),
      lmcpEventEmitter.addListener("lmcpDeepLink", (link: unknown) => {
        void handleDeepLink(String(link || ""));
      }),
      lmcpEventEmitter.addListener("lmcpNotificationSessionTap", (sid: unknown) => {
        const cleanSid = String(sid || "");
        if (cleanSid) void openSessionInternal(cleanSid);
      }),
      lmcpEventEmitter.addListener("lmcpShareIntake", (raw: unknown) => {
        try {
          const parsed = JSON.parse(String(raw ?? "{}")) as { text?: string; files?: SharedFileItem[] };
          if (parsed.text || (Array.isArray(parsed.files) && parsed.files.length > 0)) {
            setPendingShareIntake({
              text: String(parsed.text || ""),
              files: Array.isArray(parsed.files) ? parsed.files : [],
            });
          }
        } catch {}
      }),
      lmcpEventEmitter.addListener("lmcpAppUpdateState", (raw: unknown) => {
        try {
          const parsed = JSON.parse(String(raw ?? "{}")) as AppUpdateSnapshot;
          if (parsed && typeof parsed === "object") setAppUpdateState(parsed);
        } catch {}
      }),
    ];
    return () => {
      subs.forEach((s) => s.remove());
    };
  }, [handleDeepLink, openSessionInternal]);

  const loadOlderTurns = useCallback(async () => {
    const detail = activeDetail;
    const client = getClientForDevice(detail?.sourceDeviceId || activeDetailDeviceIdRef.current);
    if (!client || !detail || loadingOlder || !detail.hasOlder || !detail.oldestSeq) return;
    if (
      detail.id.startsWith("__draft__:") ||
      detail.id.startsWith("__bot_draft__:") ||
      detail.id.startsWith(BOT_EXTERNAL_PREFIX) ||
      detail.id.startsWith(ROOM_SESSION_PREFIX) ||
      detail.id.startsWith(SHARED_BOT_PREFIX)
    ) {
      return;
    }
    setLoadingOlder(true);
    const reqSeq = detailReqSeqRef.current;
    const res = await client.fetchSessionDetail(detail.id, {
      limit: 80,
      before: detail.oldestSeq,
      force: true,
    });
    if (reqSeq !== detailReqSeqRef.current) {
      setLoadingOlder(false);
      return;
    }
    if (res.ok && res.data) {
      const older = (res.data.session ?? res.data) as SessionDetail;
      setActiveDetail((prev) => {
        if (!prev || prev.id !== detail.id) return prev;
        const merged = [...(older.timeline ?? []), ...(prev.timeline ?? [])];
        return {
          ...prev,
          timeline: merged,
          oldestSeq: older.oldestSeq ?? prev.oldestSeq,
          hasOlder: Boolean(older.hasOlder),
          olderCount: older.olderCount ?? 0,
        };
      });
    } else {
      showToast(copy.session.retryOlderTurns);
    }
    setLoadingOlder(false);
  }, [activeDetail, copy.session.retryOlderTurns, loadingOlder, showToast]);

  const sendMessage = useCallback(
    async (
      text: string,
      opts?: {
        model?: string;
        effort?: string;
        targetEngine?: string;
        skills?: readonly string[];
        attachments?: readonly SessionAttachment[];
      }
    ) => {
      const detail = activeDetail;
      const client = getClientForDevice(detail?.sourceDeviceId || activeDetailDeviceIdRef.current);
      const clean = text.trim();
      const hasAtt = Boolean(opts?.attachments && opts.attachments.length > 0);
      if (!client || !detail || (!clean && !hasAtt)) return false;

      const clientMsgId = makeClientMsgId("rn");
      const optTurn: OptimisticTurn = {
        id: clientMsgId,
        clientMsgId,
        text: clean,
        createdAtMs: Date.now(),
        status: "sending",
        hasAttachments: hasAtt,
        attachments: opts?.attachments,
      };
      const prevOpts = optimisticMapRef.current.get(detail.id) ?? [];
      optimisticMapRef.current.set(detail.id, [...prevOpts, optTurn]);
      setActiveDetail((prev) => {
        if (!prev || prev.id !== detail.id) return prev;
        return reconcileOptimisticTimeline(prev, optimisticMapRef.current.get(detail.id) ?? []).detail;
      });

      setSending(true);
      let ok = false;
      let botSessionPending = false;
      let nextTargetSession = "";

      if (detail.id.startsWith("__draft__:")) {
        const res = await client.requestJson<Record<string, unknown>>(
          "/api/ui/sessions/create",
          {
            method: "POST",
            headers: { "X-Idempotency-Key": clientMsgId },
            body: JSON.stringify({
              engine: opts?.targetEngine || detail.engine || "codex",
              ...(detail.cwd ? { cwd: detail.cwd } : {}),
              prompt: clean,
              clientMsgId,
              ...(opts?.model ? { model: opts.model } : {}),
              ...(opts?.effort ? { effort: opts.effort } : {}),
              ...(opts?.skills?.length ? { skills: opts.skills } : {}),
              ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
            }),
          }
        );
        ok = Boolean(res.ok && res.data?.ok !== false);
        const sessObj = res.data?.session as { id?: string } | undefined;
        nextTargetSession = String(res.data?.id || res.data?.sessionId || res.data?.sessionKey || sessObj?.id || "");
        if (ok && nextTargetSession) {
          void refreshAllRef.current?.(false);
        }
      } else if (detail.id.startsWith("__bot_draft__:")) {
        const botId = detail.id.slice("__bot_draft__:".length);
        const res = await client.requestJson<Record<string, unknown>>(
          `/api/ui/bots/${encodeURIComponent(botId)}/session`,
          {
            method: "POST",
            body: JSON.stringify({
              content: clean,
              deliveryId: clientMsgId,
              cwd: detail.cwd || "",
            }),
          }
        );
        const isUncertain = res.status === 202 || res.data?.status === "uncertain";
        const bodyOk = res.ok && res.data?.ok !== false;
        const isPending = isUncertain || (bodyOk && res.data?.sessionPending === true);
        ok = bodyOk || isUncertain;
        botSessionPending = isPending;
        const rt = res.data?.runtime as { engine?: string; sessionId?: string } | undefined;
        nextTargetSession = String(
          res.data?.nextSessionKey ||
            res.data?.sessionKey ||
            (rt?.engine && rt?.sessionId ? `${rt.engine}:${rt.sessionId}` : "")
        );
        if (isPending) {
          void refreshAll(false);
        }
      } else if (detail.id.startsWith(BOT_EXTERNAL_PREFIX)) {
        const botId = detail.id.slice(BOT_EXTERNAL_PREFIX.length);
        const res = await client.requestJson<Record<string, unknown>>(
          `/api/ui/bots/${encodeURIComponent(botId)}/messages`,
          {
            method: "POST",
            body: JSON.stringify({ content: clean, deliveryId: clientMsgId }),
          }
        );
        ok = res.ok;
        if (ok) {
          const botRec = bots.find((b) => b.botId === botId);
          if (botRec) {
            setSending(false);
            optimisticMapRef.current.delete(detail.id);
            await openBotChat(botRec);
            return true;
          }
        }
      } else if (detail.id.startsWith(ROOM_SESSION_PREFIX)) {
        const roomId = detail.id.slice(ROOM_SESSION_PREFIX.length);
        const res = await client.requestJson<{ readonly detail?: { readonly messages?: readonly Record<string, unknown>[] } }>(
          `/api/ui/rooms/${encodeURIComponent(roomId)}/messages`,
          {
            method: "POST",
            body: JSON.stringify({ content: clean, text: clean, clientMsgId }),
          }
        );
        ok = res.ok;
        if (ok && Array.isArray(res.data?.detail?.messages)) {
          optimisticMapRef.current.delete(detail.id);
          setActiveDetail((prev) =>
            prev && prev.id === detail.id
              ? { ...prev, timeline: mapRawMessagesToTimeline(res.data!.detail!.messages!) }
              : prev
          );
          setSending(false);
          return true;
        }
      } else if (detail.id.startsWith(SHARED_BOT_PREFIX)) {
        const contactId = detail.id.slice(SHARED_BOT_PREFIX.length);
        const res = await client.requestJson<Record<string, unknown>>(
          `/api/ui/shared-bot-contacts/${encodeURIComponent(contactId)}/messages`,
          {
            method: "POST",
            body: JSON.stringify({ content: clean, waitMs: 25000 }),
          }
        );
        ok = res.ok;
        if (ok) {
          const c = sharedBotContacts.find((x) => x.contactId === contactId);
          if (c) {
            optimisticMapRef.current.delete(detail.id);
            setSending(false);
            await openSharedBotChat(c);
            return true;
          }
        }
      } else {
        const res = await client.sendSessionMessage(
          detail.id,
          {
            prompt: clean,
            clientMsgId,
            ...(opts?.model ? { model: opts.model } : {}),
            ...(opts?.effort ? { effort: opts.effort } : {}),
            ...(opts?.targetEngine ? { targetEngine: opts.targetEngine } : {}),
            ...(opts?.skills?.length ? { skills: opts.skills } : {}),
            ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
          },
          { idempotencyKey: clientMsgId }
        );
        ok = res.ok;
        nextTargetSession = String(res.data?.nextSessionKey || res.data?.sessionKey || res.data?.sessionId || detail.id);
      }

      setSending(false);
      if (!ok) {
        const failed = (optimisticMapRef.current.get(detail.id) ?? []).map((t) =>
          t.id === clientMsgId ? { ...t, status: "failed" as const, errorMessage: copy.session.sendFailed } : t
        );
        optimisticMapRef.current.set(detail.id, failed);
        setActiveDetail((prev) =>
          prev && prev.id === detail.id
            ? reconcileOptimisticTimeline(prev, failed).detail
            : prev
        );
        showToast(copy.session.sendFailed);
        return false;
      }

      if (!botSessionPending) {
        optimisticMapRef.current.delete(detail.id);
      }
      if (nextTargetSession && !nextTargetSession.startsWith("__bot_draft__:") && !nextTargetSession.startsWith("__draft__:")) {
        optimisticMapRef.current.delete(detail.id);
        await openSessionInternal(nextTargetSession, { silent: true, deviceId: detail.sourceDeviceId || activeDetailDeviceIdRef.current });
      }
      return true;
    },
    [
      activeDetail,
      bots,
      copy.session.sendFailed,
      getClientForDevice,
      openBotChat,
      openSessionInternal,
      openSharedBotChat,
      refreshAll,
      sharedBotContacts,
      showToast,
    ]
  );

  const stopActiveSession = useCallback(async () => {
    const detail = activeDetail;
    const client = getClientForDevice(detail?.sourceDeviceId || activeDetailDeviceIdRef.current);
    if (!client || !detail) return;
    setStopping(true);
    const res = await client.stopSession(detail.id);
    setStopping(false);
    if (!res.ok) showToast(copy.session.stopFailed, "error");
    else showToast(copy.session.stoppedToast, "ok");
  }, [activeDetail, copy.session.stopFailed, copy.session.stoppedToast, getClientForDevice, showToast]);

  const stopSessionById = useCallback(
    async (sessionId: string, deviceId = ""): Promise<boolean> => {
      const client = getClientForDevice(deviceId);
      if (!client || !sessionId) return false;
      const res = await client.stopSession(sessionId);
      if (res.ok) {
        showToast(copy.session.stoppedToast, "ok");
        void refreshAll(false);
      } else {
        showToast(copy.session.stopFailed, "error");
      }
      return res.ok;
    },
    [copy.session.stopFailed, copy.session.stoppedToast, getClientForDevice, refreshAll, showToast]
  );

  const respondSessionPermission = useCallback(
    async (sessionId: string, payload: Readonly<Record<string, unknown>>, deviceId = ""): Promise<boolean> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      if (!client || !sessionId) return false;
      const body: Record<string, unknown> = {
        id: sessionId,
        taskId: String(payload.taskId || ""),
        requestId: String(payload.requestId || ""),
        optionId: String(payload.optionId || ""),
        cancelled: Boolean(payload.cancelled),
      };
      if (typeof payload.allow === "boolean") body.allow = payload.allow;
      if (payload.interactionType) body.interactionType = String(payload.interactionType);
      if (payload.trajectoryId) body.trajectoryId = String(payload.trajectoryId);
      if (
        payload.stepIndex !== undefined &&
        payload.stepIndex !== null &&
        payload.stepIndex !== "" &&
        Number.isInteger(Number(payload.stepIndex))
      ) {
        body.stepIndex = Number(payload.stepIndex);
      }
      if (payload.scope) body.scope = String(payload.scope);
      if (payload.absolutePathUri) body.absolutePathUri = String(payload.absolutePathUri);
      if (payload.proposedCommandLine) body.proposedCommandLine = String(payload.proposedCommandLine);
      if (payload.userDenyInstruction) body.userDenyInstruction = String(payload.userDenyInstruction);
      if (Array.isArray(payload.responses)) body.responses = payload.responses;
      const res = await client.requestJson("/api/ui/sessions/permission", {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (res.ok) {
        void refreshAll(false);
      } else {
        showToast(copy.session.permissionFailed || copy.workbench.errorGeneric, "error");
      }
      return res.ok;
    },
    [copy.session.permissionFailed, copy.workbench.errorGeneric, getClientForDevice, refreshAll, showToast]
  );

  const replySessionPendingQuestion = useCallback(
    async (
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
    ): Promise<boolean> => {
      const client = getClientForDevice(session.sourceDeviceId || activeDetailDeviceIdRef.current);
      if (!client || !session?.id) return false;
      const pq = (session.pendingQuestion || {}) as Record<string, unknown>;
      const clientMsgId = makeClientMsgId("rn_ask");
      let res: { ok: boolean; data?: Record<string, unknown> | null } = { ok: false };
      if (pq.resultVerification) {
        const resultText = String(input.verifyText || "").trim();
        if (!resultText) {
          showToast(copy.session.verifyResultRequired, "warn");
          return false;
        }
        res = await client.requestJson("/api/ui/sessions/verify-result", {
          method: "POST",
          body: JSON.stringify({
            id: session.id,
            taskId: String(pq.taskId || (session as unknown as Record<string, unknown>).activeTaskId || ""),
            requestId: String(pq.requestId || ""),
            resultText,
          }),
        });
      } else if (
        (session.engine === "antigravity" && pq.trajectoryId) ||
        (session.engine === "codex" && pq.requestId)
      ) {
        const responses = input.answers.map((a) => ({
          id: a.questionId,
          question: a.question,
          options: a.options,
          isMultiSelect: a.isMultiSelect,
          selectedOptionIds: a.selectedOptionIds,
          writeInResponse: a.writeIn,
          skipped: a.selectedOptionIds.length === 0 && !a.writeIn,
        }));
        const body: Record<string, unknown> = {
          id: session.id,
          clientMsgId,
          taskId: String(pq.taskId || (session as unknown as Record<string, unknown>).activeTaskId || ""),
          requestId: String(pq.requestId || ""),
          allow: true,
          interactionType: "ask_question",
          responses,
        };
        if (pq.trajectoryId) body.trajectoryId = String(pq.trajectoryId);
        if (pq.stepIndex !== undefined && pq.stepIndex !== null && Number.isInteger(Number(pq.stepIndex))) {
          body.stepIndex = Number(pq.stepIndex);
        }
        res = await client.requestJson("/api/ui/sessions/permission", {
          method: "POST",
          headers: { "X-Idempotency-Key": clientMsgId },
          body: JSON.stringify(body),
        });
      } else {
        const formatted = input.answers
          .map((a) => {
            const parts = [...a.selectedLabels];
            if (a.writeIn) parts.push(a.writeIn);
            return parts.length > 0 ? `${a.question}\n${parts.join(", ")}` : "";
          })
          .filter(Boolean)
          .join("\n\n");
        if (!formatted) return false;
        res = await client.sendSessionMessage(
          session.id,
          { prompt: formatted, clientMsgId },
          { idempotencyKey: clientMsgId }
        );
      }
      if (res.ok) {
        showToast(copy.workbench.rooms.askWokeToast, "ok");
        void refreshAll(false);
      } else {
        showToast(copy.workbench.errorGeneric, "error");
      }
      return res.ok;
    },
    [copy.session.verifyResultRequired, copy.workbench.errorGeneric, copy.workbench.rooms.askWokeToast, getClientForDevice, refreshAll, showToast]
  );

  const getPermissionMode = useCallback(async (sessionId: string, engine: string, deviceId = ""): Promise<PermModeState | null> => {
    const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
    if (!client || !sessionId) return null;
    const res = await client.requestJson<Record<string, unknown>>(
      `/api/ui/sessions/permission-mode?id=${encodeURIComponent(sessionId)}&engine=${encodeURIComponent(engine)}`
    );
    if (!res.ok || !res.data) return null;
    const d = res.data;
    return {
      mode: String(d.mode || ""),
      options: Array.isArray(d.options) ? (d.options as PermModeState["options"]) : [],
      supported: Boolean(d.available ?? d.supported),
      ...(typeof d.loadedAt === "number" ? { loadedAt: d.loadedAt } : {}),
    };
  }, [getClientForDevice]);

  const setPermissionMode = useCallback(
    async (sessionId: string, engine: string, mode: string, deviceId = ""): Promise<boolean> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      if (!client || !sessionId || !mode) return false;
      const res = await client.requestJson<PermModeState>("/api/ui/sessions/permission-mode", {
        method: "POST",
        body: JSON.stringify({ id: sessionId, engine, mode }),
      });
      if (!res.ok) showToast(copy.workbench.errorGeneric);
      return res.ok;
    },
    [copy.workbench.errorGeneric, getClientForDevice, showToast]
  );

  const renameSession = useCallback(
    async (sessionId: string, title: string, deviceId = ""): Promise<boolean> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      if (!client || !sessionId || !title.trim()) return false;
      const res = await client.requestJson("/api/ui/sessions/rename", {
        method: "POST",
        body: JSON.stringify({ id: sessionId, title: title.trim() }),
      });
      if (res.ok) void refreshAll(false);
      else showToast(copy.workbench.errorGeneric);
      return res.ok;
    },
    [copy.workbench.errorGeneric, getClientForDevice, refreshAll, showToast]
  );

  const pinSession = useCallback(
    async (sessionId: string, scope: "" | "global" | "project", deviceId = ""): Promise<boolean> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      if (!client || !sessionId) return false;
      const res = await client.requestJson("/api/ui/sessions/pin", {
        method: "POST",
        body: JSON.stringify({ id: sessionId, pinned: Boolean(scope), scope }),
      });
      if (res.ok) {
        const msg =
          scope === "project"
            ? copy.session.pinnedProjectToast
            : scope === "global"
              ? copy.session.pinnedGlobalToast
              : copy.session.unpinnedToast;
        showToast(msg, "ok");
        void refreshAll(false);
      } else {
        showToast(copy.workbench.errorGeneric, "error");
      }
      return res.ok;
    },
    [
      copy.session.pinnedGlobalToast,
      copy.session.pinnedProjectToast,
      copy.session.unpinnedToast,
      copy.workbench.errorGeneric,
      getClientForDevice,
      refreshAll,
      showToast,
    ]
  );

  const archiveSession = useCallback(
    async (sessionId: string, archived: boolean, deviceId = ""): Promise<boolean> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      if (!client || !sessionId) return false;
      const res = await client.requestJson("/api/ui/sessions/archive", {
        method: "POST",
        body: JSON.stringify({ id: sessionId, archived }),
      });
      if (res.ok) void refreshAll(false);
      else showToast(copy.workbench.errorGeneric);
      return res.ok;
    },
    [copy.workbench.errorGeneric, getClientForDevice, refreshAll, showToast]
  );

  const answerQuestion = useCallback(
    async (
      questionId: string,
      answerOrPayload:
        | string
        | { readonly freeText?: string; readonly answerText?: string; readonly selectedOptions?: readonly string[] }
    ): Promise<boolean> => {
      const client = apiRef.current;
      if (!client || !questionId) return false;
      const selectedOptions =
        typeof answerOrPayload === "string"
          ? []
          : [...(answerOrPayload.selectedOptions ?? [])].map((x) => String(x || "").trim()).filter(Boolean);
      const freeText =
        typeof answerOrPayload === "string"
          ? answerOrPayload.trim()
          : String(answerOrPayload.freeText ?? answerOrPayload.answerText ?? "").trim();
      const res = await client.requestJson(`/api/ui/questions/${encodeURIComponent(questionId)}/answer`, {
        method: "POST",
        body: JSON.stringify({ selectedOptions, freeText }),
      });
      if (res.ok) {
        showToast(copy.workbench.rooms.askWokeToast, "ok");
        void refreshAll(false);
      } else {
        showToast(copy.workbench.errorGeneric, "error");
      }
      return res.ok;
    },
    [copy.workbench.errorGeneric, copy.workbench.rooms.askWokeToast, refreshAll, showToast]
  );

  const dismissQuestion = useCallback(
    async (questionId: string): Promise<boolean> => {
      const client = apiRef.current;
      if (!client || !questionId) return false;
      const res = await client.requestJson(`/api/ui/questions/${encodeURIComponent(questionId)}/dismiss`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (res.ok) void refreshAll(false);
      else showToast(copy.workbench.errorGeneric, "error");
      return res.ok;
    },
    [copy.workbench.errorGeneric, refreshAll, showToast]
  );

  const listSessionShares = useCallback(async (sessionId: string, deviceId = ""): Promise<SessionSharesListResult> => {
    const client = getClientForDevice(deviceId);
    if (!client || !sessionId) return { ok: false, enabled: false, shares: [] };
    const res = await client.requestJson<Record<string, unknown>>(
      `/api/ui/shares?sessionId=${encodeURIComponent(sessionId)}`
    );
    if (!res.ok || !res.data) {
      return { ok: false, enabled: false, shares: [], error: String(res.data?.error || res.error) };
    }
    return {
      ok: true,
      enabled: res.data.enabled !== false,
      publicSharingBlocked: Boolean(res.data.publicSharingBlocked),
      shares: Array.isArray(res.data.shares) ? (res.data.shares as SessionShareRecord[]) : [],
    };
  }, [getClientForDevice]);

  const createSessionShare = useCallback(
    async (
      payload: {
        sessionId: string;
        mode: "snapshot" | "live";
        ttlKey: string;
        allowDownload: boolean;
      },
      deviceId = ""
    ): Promise<{ ok: boolean; share?: SessionShareRecord; error?: string }> => {
      const client = getClientForDevice(deviceId);
      if (!client) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{ readonly share?: SessionShareRecord; readonly error?: string }>(
        "/api/ui/shares",
        {
          method: "POST",
          body: JSON.stringify(payload),
        }
      );
      if (res.ok && res.data?.share) return { ok: true, share: res.data.share };
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork, getClientForDevice]
  );

  const refreshSessionShare = useCallback(
    async (
      shareId: string,
      sessionId: string,
      deviceId = ""
    ): Promise<{ ok: boolean; share?: SessionShareRecord; error?: string }> => {
      const client = getClientForDevice(deviceId);
      if (!client) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{ readonly share?: SessionShareRecord; readonly error?: string }>(
        "/api/ui/shares/refresh",
        {
          method: "POST",
          body: JSON.stringify({ shareId, sessionId }),
        }
      );
      if (res.ok && res.data?.share) return { ok: true, share: res.data.share };
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork, getClientForDevice]
  );

  const revokeSessionShare = useCallback(async (shareId: string, deviceId = ""): Promise<boolean> => {
    const client = getClientForDevice(deviceId);
    if (!client || !shareId) return false;
    const res = await client.requestJson("/api/ui/shares/revoke", {
      method: "POST",
      body: JSON.stringify({ shareId }),
    });
    return res.ok;
  }, [getClientForDevice]);

  const createBotFolder = useCallback(
    async (name: string): Promise<boolean> => {
      const client = apiRef.current;
      const clean = String(name || "").trim();
      if (!client || !clean) return false;
      const res = await client.requestJson<{ readonly folders?: readonly BotFolder[] }>("/api/ui/bots/folders", {
        method: "POST",
        body: JSON.stringify({ name: clean }),
      });
      if (res.ok && Array.isArray(res.data?.folders)) {
        setBotFolders(res.data.folders);
        return true;
      }
      showToast(copy.workbench.errorGeneric, "error");
      return false;
    },
    [copy.workbench.errorGeneric, showToast]
  );

  const updateBotFolder = useCallback(
    async (folderId: string, patch: { name?: string; collapsed?: boolean }): Promise<boolean> => {
      const client = apiRef.current;
      if (!client || !folderId) return false;
      const res = await client.requestJson<{ readonly folders?: readonly BotFolder[] }>(
        `/api/ui/bots/folders/${encodeURIComponent(folderId)}`,
        {
          method: "PATCH",
          body: JSON.stringify(patch),
        }
      );
      if (res.ok && Array.isArray(res.data?.folders)) {
        setBotFolders(res.data.folders);
        return true;
      }
      return false;
    },
    []
  );

  const deleteBotFolder = useCallback(
    async (folderId: string): Promise<boolean> => {
      const client = apiRef.current;
      if (!client || !folderId) return false;
      const res = await client.requestJson<{ readonly folders?: readonly BotFolder[] }>(
        `/api/ui/bots/folders/${encodeURIComponent(folderId)}`,
        { method: "DELETE" }
      );
      if (res.ok && Array.isArray(res.data?.folders)) {
        setBotFolders(res.data.folders);
        void refreshAll(false);
        return true;
      }
      showToast(copy.workbench.errorGeneric, "error");
      return false;
    },
    [copy.workbench.errorGeneric, refreshAll, showToast]
  );

  const fetchBotTemplates = useCallback(
    async (category = "", query = ""): Promise<readonly BotTemplateItem[]> => {
      const client = apiRef.current;
      if (!client) return [];
      const qs = new URLSearchParams();
      if (category && category !== "all") qs.set("category", category);
      if (query.trim()) qs.set("q", query.trim());
      qs.set("lang", copy.langCode || "zh");
      const res = await client.requestJson<{ readonly templates?: readonly BotTemplateItem[] }>(
        `/api/ui/bots/templates?${qs.toString()}`
      );
      return res.ok && Array.isArray(res.data?.templates) ? res.data.templates : [];
    },
    [copy.langCode]
  );

  const createLocalBot = useCallback(
    async (payload: Readonly<Record<string, unknown>>): Promise<{ ok: boolean; bot?: BotRecord; error?: string }> => {
      const client = apiRef.current;
      if (!client) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{ readonly bot?: BotRecord; readonly error?: string }>("/api/ui/bots", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (res.ok && res.data?.bot) {
        void refreshAll(false);
        return { ok: true, bot: res.data.bot };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork, refreshAll]
  );

  const fetchBotProfile = useCallback(async (botId: string): Promise<Record<string, unknown> | null> => {
    const client = apiRef.current;
    if (!client || !botId) return null;
    const res = await client.requestJson<Record<string, unknown>>(`/api/ui/bots/${encodeURIComponent(botId)}`);
    return res.ok && res.data ? res.data : null;
  }, []);

  const saveBotDocument = useCallback(
    async (botId: string, name: "SOUL.md" | "MEMORY.md" | "AGENTS.md", content: string): Promise<boolean> => {
      const client = apiRef.current;
      if (!client || !botId) return false;
      const res = await client.requestJson(`/api/ui/bots/${encodeURIComponent(botId)}/documents`, {
        method: "PUT",
        body: JSON.stringify({ name, content }),
      });
      if (res.ok) void refreshAll(false);
      return res.ok;
    },
    [refreshAll]
  );

  const updateLocalBot = useCallback(
    async (botId: string, patch: Readonly<Record<string, unknown>>): Promise<boolean> => {
      const client = apiRef.current;
      if (!client || !botId) return false;
      const { soul, ...rest } = patch as Record<string, unknown>;
      let ok = true;
      if (Object.keys(rest).length > 0) {
        const res = await client.requestJson(`/api/ui/bots/${encodeURIComponent(botId)}`, {
          method: "PATCH",
          body: JSON.stringify(rest),
        });
        ok = res.ok;
      }
      if (ok && typeof soul === "string") {
        ok = await saveBotDocument(botId, "SOUL.md", soul);
      } else if (ok) {
        void refreshAll(false);
      }
      return ok;
    },
    [refreshAll, saveBotDocument]
  );

  const deleteBot = useCallback(
    async (botId: string): Promise<boolean> => {
      const client = apiRef.current;
      if (!client || !botId) return false;
      const res = await client.requestJson(`/api/ui/bots/${encodeURIComponent(botId)}`, { method: "DELETE" });
      if (res.ok) void refreshAll(false);
      return res.ok;
    },
    [refreshAll]
  );

  const fetchBotImportSources = useCallback(async () => {
    const client = apiRef.current;
    if (!client) return { sources: [], exportPrompt: "" };
    const res = await client.requestJson<{ readonly sources?: readonly Record<string, unknown>[]; readonly exportPrompt?: string }>(
      "/api/ui/bots/import/sources"
    );
    return {
      sources: res.ok && Array.isArray(res.data?.sources) ? res.data.sources : [],
      exportPrompt: res.ok && typeof res.data?.exportPrompt === "string" ? res.data.exportPrompt : "",
    };
  }, []);

  const applyBotImport = useCallback(
    async (payload: Readonly<Record<string, unknown>>): Promise<{ ok: boolean; error?: string }> => {
      const client = apiRef.current;
      if (!client) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{ readonly error?: string }>("/api/ui/bots/import/apply", {
        method: "POST",
        body: JSON.stringify({ ...payload, confirmed: true }),
      });
      if (res.ok) {
        void refreshAll(false);
        return { ok: true };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork, refreshAll]
  );

  const fetchWorkspaceEnvKeys = useCallback(
    async (cwd: string, deviceId = "") => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      if (!client || !cwd.trim()) return { ok: false, keys: [], entries: [] };
      const res = await client.requestJson<{ readonly keys?: readonly string[]; readonly entries?: readonly Record<string, unknown>[] }>(
        `/api/ui/workspace/env-secret?cwd=${encodeURIComponent(cwd.trim())}`
      );
      if (!res.ok || !res.data) return { ok: false, keys: [], entries: [] };
      return {
        ok: true,
        keys: Array.isArray(res.data.keys) ? res.data.keys : [],
        entries: Array.isArray(res.data.entries) ? res.data.entries : [],
      };
    },
    [getClientForDevice]
  );

  const saveWorkspaceEnvSecrets = useCallback(
    async (
      cwd: string,
      items: readonly { readonly key: string; readonly value: string; readonly note?: string }[],
      deviceId = ""
    ): Promise<{ ok: boolean; error?: string }> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      if (!client || !cwd.trim()) return { ok: false, error: copy.workbench.errorGeneric };
      const res = await client.requestJson<{ readonly error?: string }>("/api/ui/workspace/env-secret", {
        method: "POST",
        body: JSON.stringify({ cwd: cwd.trim(), envFile: ".env", items }),
      });
      if (res.ok) return { ok: true };
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, getClientForDevice]
  );

  const previewSharedBot = useCallback(async (input: string, origin = "") => {
    const client = apiRef.current;
    if (!client || !input.trim()) return null;
    const res = await client.requestJson<Record<string, unknown>>("/api/ui/shared-bot-contacts/preview", {
      method: "POST",
      body: JSON.stringify({ input: input.trim(), endpointOrigin: origin.trim() }),
    });
    return res.ok && res.data ? res.data : null;
  }, []);

  const addSharedBot = useCallback(
    async (input: string, origin = "", note = ""): Promise<{ ok: boolean; error?: string }> => {
      const client = apiRef.current;
      if (!client || !input.trim()) return { ok: false, error: copy.workbench.errorGeneric };
      const res = await client.requestJson<Record<string, unknown>>("/api/ui/shared-bot-contacts", {
        method: "POST",
        body: JSON.stringify({ input: input.trim(), endpointOrigin: origin.trim(), note: note.trim() }),
      });
      if (res.ok) {
        void refreshAll(false);
        return { ok: true };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, refreshAll]
  );

  const pairDevice = useCallback(
    async (rawInput: string, rawSecret = ""): Promise<{ ok: boolean; error?: string }> => {
      const parsed = parsePairInput(rawInput);
      const origin = parsed.origin || normalizeEndpointOrigin(rawInput);
      const token = (rawSecret || parsed.secretOrToken || "").trim();
      if (!origin) return { ok: false, error: copy.workbench.rooms.connectInvalidInput };
      const tempClient = new LmcpApiClient({
        baseOrigin: origin,
        bearerToken: token,
        clientName: "mobile-rn",
      });
      if (token) {
        const loginRes = await tempClient.requestJson<{
          readonly token?: string;
          readonly deviceId?: string;
          readonly serverName?: string;
          readonly name?: string;
        }>("/api/ui/login", {
          method: "POST",
          body: JSON.stringify({ key: token }),
        });
        if (!loginRes.ok) {
          if (loginRes.status === 401) {
            const bootCheck = await tempClient.fetchBoot({ limit: 5, force: true });
            if (!bootCheck.ok) {
              return { ok: false, error: copy.auth.invalidKey };
            }
          } else {
            const errMsg = String((loginRes.data as { error?: string } | null)?.error || copy.auth.invalidKey);
            return { ok: false, error: errMsg };
          }
        }
        const effectiveToken = (loginRes.ok && loginRes.data?.token) || token;
        const deviceId = parsed.deviceId || (loginRes.ok && loginRes.data?.deviceId) || origin;
        const alias =
          (loginRes.ok && (loginRes.data?.serverName || loginRes.data?.name)) || deviceId;
        const rec: DeviceRecord = {
          deviceId,
          id: deviceId,
          alias,
          origin,
          token: effectiveToken,
          lastActiveAt: Date.now(),
        };
        await LmcpBridge.upsertDevice(JSON.stringify(rec), true, false);
        resetSessionData();
        const nextDevices = [rec, ...devices.filter((d) => d.deviceId !== rec.deviceId)];
        setDevices(nextDevices);
        setActiveDeviceId(rec.deviceId);
        setAuthError("");
        setReconnectEpoch((n) => n + 1);
        syncMirror(themePref, localePref, sessionView, notifMode, nextDevices, rec.deviceId);
        showToast(copy.workbench.rooms.connectPairSuccess);
        return { ok: true };
      }
      const bootRes = await tempClient.fetchBoot({ limit: 5, force: true });
      if (!bootRes.ok) return { ok: false, error: copy.workbench.rooms.connectNeedKeyHint };
      const serverName = String((bootRes.data as { serverName?: string } | null)?.serverName || "");
      const deviceId = parsed.deviceId || String((bootRes.data as { deviceId?: string } | null)?.deviceId || origin);
      const rec: DeviceRecord = {
        deviceId,
        id: deviceId,
        alias: serverName || deviceId,
        origin,
        token: "",
        lastActiveAt: Date.now(),
      };
      await LmcpBridge.upsertDevice(JSON.stringify(rec), true, false);
      resetSessionData();
      const nextDevices = [rec, ...devices.filter((d) => d.deviceId !== rec.deviceId)];
      setDevices(nextDevices);
      setActiveDeviceId(rec.deviceId);
      setAuthError("");
      setReconnectEpoch((n) => n + 1);
      syncMirror(themePref, localePref, sessionView, notifMode, nextDevices, rec.deviceId);
      return { ok: true };
    },
    [
      copy.auth.invalidKey,
      copy.workbench.rooms,
      devices,
      localePref,
      notifMode,
      resetSessionData,
      sessionView,
      showToast,
      syncMirror,
      themePref,
    ]
  );

  const switchDevice = useCallback(
    async (deviceId: string) => {
      await LmcpBridge.selectDevice(deviceId);
      resetSessionData();
      setLastRttMs(null);
      setActiveDeviceId(deviceId);
      syncMirror(themePref, localePref, sessionView, notifMode, devices, deviceId);
    },
    [devices, localePref, notifMode, resetSessionData, sessionView, syncMirror, themePref]
  );

  const removeDevice = useCallback(
    async (deviceId: string) => {
      await LmcpBridge.removeDevice(deviceId);
      const nextDevices = devices.filter((d) => d.deviceId !== deviceId);
      const nextActive = activeDeviceId === deviceId ? nextDevices[0]?.deviceId || "" : activeDeviceId;
      if (activeDeviceId === deviceId) {
        resetSessionData();
      }
      setDevices(nextDevices);
      setActiveDeviceId(nextActive);
      syncMirror(themePref, localePref, sessionView, notifMode, nextDevices, nextActive);
      showToast(copy.workbench.rooms.connectDeviceRemoved);
    },
    [
      activeDeviceId,
      copy.workbench.rooms.connectDeviceRemoved,
      devices,
      localePref,
      notifMode,
      resetSessionData,
      sessionView,
      showToast,
      syncMirror,
      themePref,
    ]
  );

  const reconnectNow = useCallback(() => {
    setAuthError("");
    setReconnectEpoch((n) => n + 1);
  }, []);

  const probeConnection = useCallback(async (): Promise<number | null> => {
    const client = apiRef.current;
    if (!client) return null;
    const t0 = Date.now();
    const res = await client.fetchPendingQuestions(1);
    if (res.ok) {
      const rtt = Math.max(1, Date.now() - t0);
      setLastRttMs(rtt);
      return rtt;
    }
    return null;
  }, []);

  const setThemePref = useCallback(
    (next: ThemePreference) => {
      setThemePrefState(next);
      syncMirror(next, localePref, sessionView, notifMode, devices, activeDeviceId);
    },
    [activeDeviceId, devices, localePref, notifMode, sessionView, syncMirror]
  );

  const setLocalePref = useCallback(
    (next: UiLocalePreference) => {
      setLocalePrefState(next);
      syncMirror(themePref, next, sessionView, notifMode, devices, activeDeviceId);
    },
    [activeDeviceId, devices, notifMode, sessionView, syncMirror, themePref]
  );

  const setSessionView = useCallback(
    (next: SessionViewMode) => {
      setSessionViewState(next);
      syncMirror(themePref, localePref, next, notifMode, devices, activeDeviceId);
    },
    [activeDeviceId, devices, localePref, notifMode, syncMirror, themePref]
  );

  const setNotifMode = useCallback(
    (next: NotificationMode) => {
      setNotifModeState(next);
      syncMirror(themePref, localePref, sessionView, next, devices, activeDeviceId);
    },
    [activeDeviceId, devices, localePref, sessionView, syncMirror, themePref]
  );

  const togglePinnedBots = useCallback(() => setPinnedBotsCollapsed((v) => !v), []);

  const toggleListRefreshPaused = useCallback(() => setListRefreshPaused((v) => !v), []);

  const toggleBotFolder = useCallback(
    (folderId: string) => {
      setCollapsedFolderIds((prev) => {
        const next = new Set(prev);
        const willCollapse = !next.has(folderId);
        if (willCollapse) next.add(folderId);
        else next.delete(folderId);
        void updateBotFolder(folderId, { collapsed: willCollapse });
        return next;
      });
    },
    [updateBotFolder]
  );

  const toggleProjectGroup = useCallback((projectKey: string) => {
    setExpandedProjects((prev) => {
      const next = new Map(prev);
      const cur = next.has(projectKey) ? Boolean(next.get(projectKey)) : true;
      next.set(projectKey, !cur);
      return next;
    });
  }, []);

  const setAllProjectGroupsOpen = useCallback((open: boolean, keys: readonly string[]) => {
    setExpandedProjects(() => {
      const next = new Map<string, boolean>();
      for (const k of keys) next.set(k, open);
      return next;
    });
  }, []);

  const openWorkspace = useCallback(
    (tab: WorkspaceDrawerState["tab"] = "files", openFilePath?: string, openFileLine?: number) => {
      const startMs = Date.now();
      setWorkspace((prev) => ({
        ...prev,
        open: true,
        tab,
        openFilePath: openFilePath || undefined,
        openFileLine: openFileLine && openFileLine > 0 ? openFileLine : undefined,
      }));
      LmcpBridge.logBenchmark("WORKSPACE_OPEN_REQ", `tab=${tab} t=${startMs}`);
    },
    []
  );

  const closeWorkspace = useCallback(() => {
    setWorkspace((prev) => ({ ...prev, open: false, openFilePath: undefined, openFileLine: undefined, maximized: false }));
  }, []);

  const setWorkspaceTab = useCallback((tab: WorkspaceDrawerState["tab"]) => {
    setWorkspace((prev) => ({ ...prev, tab }));
  }, []);

  const toggleWorkspaceMaximized = useCallback(() => {
    setWorkspace((prev) => ({ ...prev, maximized: !prev.maximized }));
  }, []);

  const setWorkspaceBrowserUrl = useCallback((url: string) => {
    setWorkspace((prev) => ({ ...prev, browserUrl: url }));
  }, []);

  const updateDraftCwd = useCallback((cwd: string) => {
    const clean = String(cwd || "").trim();
    setActiveDetail((prev) => {
      if (!prev || !prev.id.startsWith("__draft__:")) return prev;
      const next: SessionDetail = { ...prev, cwd: clean };
      activeDetailRef.current = next;
      return next;
    });
  }, []);

  const updateDraftEngine = useCallback((engine: string) => {
    const clean = String(engine || "").trim().toLowerCase();
    if (!clean) return;
    setActiveDetail((prev) => {
      if (!prev || !prev.id.startsWith("__draft__:")) return prev;
      const next: SessionDetail = { ...prev, engine: clean };
      activeDetailRef.current = next;
      return next;
    });
  }, []);

  const refreshQuota = useCallback(async (): Promise<boolean> => {
    const client = getClientForDevice(activeDetailDeviceIdRef.current) || apiRef.current;
    if (!client) return false;
    const res = await client.requestJson<QuotaApiPayload>("/api/ui/quota?refresh=1");
    if (res.ok && res.data) {
      setQuotaApiData(res.data);
      return true;
    }
    return false;
  }, [getClientForDevice]);

  const fetchSessionStepDetail = useCallback(
    async (sessionId: string, stepId: string, deviceId = ""): Promise<Record<string, unknown> | null> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      if (!client || !sessionId || !stepId) return null;
      const qs = `detail=${encodeURIComponent(sessionId)}&step=${encodeURIComponent(stepId)}`;
      const res = await client.requestJson<Record<string, unknown>>(`/api/ui/sessions?${qs}`);
      if (!res.ok || !res.data) return null;
      const unwrapped = (res.data.step && typeof res.data.step === "object"
        ? res.data.step
        : res.data) as Record<string, unknown>;
      return unwrapped;
    },
    [getClientForDevice]
  );

  const fetchBgTaskLog = useCallback(
    async (
      sessionId: string,
      taskId: string,
      lines = 80,
      deviceId = ""
    ): Promise<{ ok: boolean; text: string; error?: string; meta?: string }> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      if (!client || !sessionId || !taskId) {
        return { ok: false, text: "", error: copy.session.bgTasks.logLoadFailed };
      }
      const qs = `sessionId=${encodeURIComponent(sessionId)}&taskId=${encodeURIComponent(taskId)}&lines=${Math.max(20, Math.min(400, lines))}`;
      const res = await client.requestJson<Record<string, unknown>>(`/api/ui/sessions/bg-task-log?${qs}`);
      if (!res.ok || !res.data) {
        return { ok: false, text: "", error: String(res.data?.error || copy.session.bgTasks.logLoadFailed) };
      }
      const text = String(res.data.text ?? res.data.log ?? res.data.output ?? res.data.tail ?? "");
      const meta = String(res.data.status || res.data.path || "");
      return { ok: true, text, meta };
    },
    [copy.session.bgTasks.logLoadFailed, getClientForDevice]
  );

  const steerQueuedItem = useCallback(
    async (sessionId: string, entryId: string, deviceId = ""): Promise<boolean> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      if (!client || !sessionId || !entryId) return false;
      const res = await client.requestJson<{ readonly ok?: boolean; readonly restored?: boolean }>(
        "/api/ui/sessions/queue/steer",
        { method: "POST", body: JSON.stringify({ id: sessionId, entryId }) }
      );
      if (res.ok && res.data?.ok !== false) {
        showToast(copy.session.steeredQueueToast, "ok");
        await openSessionInternal(sessionId, { silent: true, deviceId: deviceId || activeDetailDeviceIdRef.current });
        return true;
      }
      showToast(copy.session.steerQueueFailedToast, "warn");
      return false;
    },
    [copy.session.steerQueueFailedToast, copy.session.steeredQueueToast, getClientForDevice, openSessionInternal, showToast]
  );

  const removeQueuedItem = useCallback(
    async (sessionId: string, entryId: string, deviceId = ""): Promise<{ ok: boolean; prompt?: string }> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      if (!client || !sessionId || !entryId) return { ok: false };
      const res = await client.requestJson<{ readonly ok?: boolean; readonly item?: { prompt?: string }; readonly prompt?: string }>(
        "/api/ui/sessions/queue/remove",
        { method: "POST", body: JSON.stringify({ id: sessionId, entryId }) }
      );
      if (res.ok && res.data?.ok !== false) {
        const prompt = String(res.data?.item?.prompt || res.data?.prompt || "");
        await openSessionInternal(sessionId, { silent: true, deviceId: deviceId || activeDetailDeviceIdRef.current });
        return { ok: true, prompt };
      }
      showToast(copy.session.editQueueFailedToast, "warn");
      return { ok: false };
    },
    [copy.session.editQueueFailedToast, getClientForDevice, openSessionInternal, showToast]
  );

  const clearSessionQueue = useCallback(
    async (sessionId: string, deviceId = ""): Promise<boolean> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      if (!client || !sessionId) return false;
      const res = await client.requestJson("/api/ui/sessions/clear-queue", {
        method: "POST",
        body: JSON.stringify({ id: sessionId }),
      });
      if (res.ok) {
        await openSessionInternal(sessionId, { silent: true, deviceId: deviceId || activeDetailDeviceIdRef.current });
        return true;
      }
      showToast(copy.workbench.errorGeneric, "error");
      return false;
    },
    [copy.workbench.errorGeneric, getClientForDevice, openSessionInternal, showToast]
  );

  const launchEngine = useCallback(
    async (engine: string, cwd = "", deviceId = ""): Promise<{ ok: boolean; alreadyRunning?: boolean; error?: string }> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      const clean = String(engine || "").trim().toLowerCase();
      if (!client || !clean) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{ readonly ok?: boolean; readonly alreadyRunning?: boolean; readonly error?: string }>(
        "/api/ui/engines/launch",
        {
          method: "POST",
          body: JSON.stringify({ engine: clean, cwd: cwd || undefined, waitReadyMs: 7000 }),
        }
      );
      if (res.ok && res.data?.ok !== false) {
        void refreshAllRef.current?.(false);
        return { ok: true, alreadyRunning: Boolean(res.data?.alreadyRunning) };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork, getClientForDevice]
  );

  const stopEngine = useCallback(
    async (engine: string, deviceId = ""): Promise<{ ok: boolean; alreadyStopped?: boolean; error?: string }> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      const clean = String(engine || "").trim().toLowerCase();
      if (!client || !clean) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{
        readonly ok?: boolean;
        readonly alreadyStopped?: boolean;
        readonly engines?: readonly EngineCatalogEntry[];
        readonly error?: string;
      }>("/api/ui/engines/stop", {
        method: "POST",
        body: JSON.stringify({ engine: clean, waitStopMs: 4000 }),
      });
      if (res.ok && res.data?.ok !== false) {
        if (Array.isArray(res.data?.engines)) setEngines(res.data.engines);
        void refreshAllRef.current?.(false);
        return { ok: true, alreadyStopped: Boolean(res.data?.alreadyStopped) };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork, getClientForDevice]
  );

  const pickAndUploadBotAvatar = useCallback(
    async (deviceId = ""): Promise<{ ok: boolean; url?: string; error?: string }> => {
      const cleanId = String(deviceId || "").trim();
      const target =
        cleanId && cleanId !== activeDeviceRef.current?.deviceId
          ? devicesRef.current.find((d) => d.deviceId === cleanId)
          : activeDeviceRef.current;
      const origin = target?.lastWorkingOrigin || target?.origin || "";
      if (!origin) return { ok: false, error: copy.workbench.errorNetwork };
      return LmcpBridge.pickAndUploadBotAvatar({
        origin,
        bearerToken: target?.token || "",
        peerToken: target?.peerToken || "",
        deviceId: cleanId && cleanId !== activeDeviceRef.current?.deviceId ? cleanId : "",
      });
    },
    [copy.workbench.errorNetwork]
  );

  const fetchExternalBotCapabilities = useCallback(async (): Promise<Record<string, unknown> | null> => {
    const client = apiRef.current;
    if (!client) return null;
    const res = await client.requestJson<Record<string, unknown>>("/api/ui/bots/external/capabilities");
    return res.ok && res.data ? res.data : null;
  }, []);

  const enrollExternalBot = useCallback(
    async (
      payload: Readonly<Record<string, unknown>>
    ): Promise<{ ok: boolean; bot?: BotRecord; guide?: string; expiresAt?: number; error?: string }> => {
      const client = apiRef.current;
      if (!client) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{
        readonly ok?: boolean;
        readonly bot?: BotRecord;
        readonly guide?: string;
        readonly expiresAt?: number;
        readonly error?: string;
      }>("/api/ui/bots/external/enrollments", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (res.ok && res.data?.ok && res.data.bot) {
        void refreshAllRef.current?.(false);
        return {
          ok: true,
          bot: res.data.bot,
          guide: typeof res.data.guide === "string" ? res.data.guide : "",
          expiresAt: Number(res.data.expiresAt || 0) || 0,
        };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork]
  );

  const refreshPeers = useCallback(async (): Promise<readonly PeerDeviceEntry[]> => {
    const client = apiRef.current;
    if (!client) return [];
    const res = await client.requestJson<{ readonly peers?: readonly PeerDeviceEntry[]; readonly devices?: readonly PeerDeviceEntry[] }>("/api/peers");
    if (res.ok && res.data) {
      const list = Array.isArray(res.data.peers)
        ? res.data.peers
        : Array.isArray(res.data.devices)
          ? res.data.devices
          : [];
      setPeerDevices(list);
      return list;
    }
    return [];
  }, []);

  const createPeerInvite = useCallback(
    async (
      permission: "full" | "readonly" = "full"
    ): Promise<{ ok: boolean; uri?: string; shortCode?: string; pairingCode?: string; expiresAt?: number; error?: string }> => {
      const client = apiRef.current;
      if (!client) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{
        readonly ok?: boolean;
        readonly uri?: string;
        readonly shortCode?: string;
        readonly pairingCode?: string;
        readonly expiresAt?: number;
        readonly error?: string;
      }>("/api/peers/invite", {
        method: "POST",
        body: JSON.stringify({ permission }),
      });
      if (res.ok && res.data?.ok && (res.data.uri || res.data.shortCode || res.data.pairingCode)) {
        return {
          ok: true,
          uri: res.data.uri || res.data.pairingCode || res.data.shortCode || "",
          shortCode: res.data.shortCode || "",
          pairingCode: res.data.pairingCode || "",
          expiresAt: Number(res.data.expiresAt || 0) || 0,
        };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork]
  );

  const joinPeerInvite = useCallback(
    async (
      uri: string,
      opts?: { readonly contactType?: "contact" | "device" }
    ): Promise<{ ok: boolean; peer?: PeerDeviceEntry; error?: string }> => {
      const client = apiRef.current;
      if (!client) return { ok: false, error: copy.workbench.errorNetwork };
      const bodyPayload: Record<string, unknown> = { uri: uri.trim() };
      if (opts?.contactType === "contact" || opts?.contactType === "device") {
        bodyPayload.contactType = opts.contactType;
      }
      const res = await client.requestJson<{ readonly ok?: boolean; readonly peer?: PeerDeviceEntry; readonly error?: string }>(
        "/api/peers/join",
        { method: "POST", body: JSON.stringify(bodyPayload) }
      );
      if (res.ok && res.data?.ok) {
        void refreshPeers();
        return { ok: true, peer: res.data.peer };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork, refreshPeers]
  );

  const updatePeerDevice = useCallback(
    async (deviceId: string, patch: Readonly<Record<string, unknown>>): Promise<{ ok: boolean; error?: string }> => {
      const client = apiRef.current;
      const cleanId = String(deviceId || "").trim();
      if (!client || !cleanId) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{ readonly ok?: boolean; readonly error?: string }>(
        `/api/peers/${encodeURIComponent(cleanId)}`,
        { method: "PATCH", body: JSON.stringify(patch) }
      );
      if (res.ok && res.data?.ok !== false) {
        void refreshPeers();
        return { ok: true };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork, refreshPeers]
  );

  const updateSavedDeviceMeta = useCallback(
    async (deviceId: string, patch: { alias?: string; note?: string }): Promise<boolean> => {
      const cleanId = String(deviceId || "").trim();
      const target = devicesRef.current.find((d) => d.deviceId === cleanId);
      if (!target) return false;
      const nextRec: DeviceRecord = {
        ...target,
        ...(patch.alias !== undefined ? { alias: patch.alias.trim() || target.alias } : {}),
        ...(patch.note !== undefined ? { note: patch.note.trim() } : {}),
      } as DeviceRecord;
      const ok = await LmcpBridge.upsertDevice(JSON.stringify(nextRec), cleanId === activeDeviceId, false);
      if (ok) {
        const nextDevices = devicesRef.current.map((d) => (d.deviceId === cleanId ? nextRec : d));
        setDevices(nextDevices);
        syncMirror(themePref, localePref, sessionView, notifMode, nextDevices, activeDeviceId);
      }
      return ok;
    },
    [activeDeviceId, localePref, notifMode, sessionView, syncMirror, themePref]
  );

  const removePeerDevice = useCallback(
    async (deviceId: string): Promise<{ ok: boolean; error?: string }> => {
      const client = apiRef.current;
      const cleanId = String(deviceId || "").trim();
      if (!client || !cleanId) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{ readonly ok?: boolean; readonly error?: string }>(
        `/api/peers/${encodeURIComponent(cleanId)}`,
        { method: "DELETE" }
      );
      if (res.ok && res.data?.ok !== false) {
        setPeerDevices((prev) => prev.filter((p) => p.deviceId !== cleanId));
        return { ok: true };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork]
  );

  const pingDeviceLatency = useCallback(
    async (deviceId: string): Promise<number | null> => {
      const cleanId = String(deviceId || "").trim();
      if (!cleanId || cleanId === hostDeviceId || cleanId === activeDeviceId) {
        return probeConnection();
      }
      const client = apiRef.current;
      if (!client) return null;
      const t0 = Date.now();
      const res = await client.requestJson<{ readonly rttMs?: number }>(
        `/api/peers/${encodeURIComponent(cleanId)}/ping`,
        { method: "POST", body: JSON.stringify({}) }
      );
      if (res.ok) {
        const rtt = typeof res.data?.rttMs === "number" ? Math.round(res.data.rttMs) : Math.max(1, Date.now() - t0);
        void refreshPeers();
        return rtt;
      }
      return null;
    },
    [activeDeviceId, hostDeviceId, probeConnection, refreshPeers]
  );

  const fetchGlobalPolicy = useCallback(async (): Promise<GlobalPolicyRecord> => {
    const client = apiRef.current;
    if (!client) return globalPolicy;
    const res = await client.requestJson<{ readonly policy?: GlobalPolicyRecord }>("/api/ui/policy");
    if (res.ok && res.data?.policy) {
      setGlobalPolicy(res.data.policy);
      return res.data.policy;
    }
    return globalPolicy;
  }, [globalPolicy]);

  const saveGlobalPolicy = useCallback(
    async (patch: {
      policyMd: string;
      defaultRestrictedSandbox: boolean;
      rotateToken?: boolean;
    }): Promise<{ ok: boolean; policy?: GlobalPolicyRecord; error?: string }> => {
      const client = apiRef.current;
      if (!client) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{ readonly ok?: boolean; readonly policy?: GlobalPolicyRecord; readonly error?: string }>(
        "/api/ui/policy",
        { method: "PUT", body: JSON.stringify(patch) }
      );
      if (res.ok && res.data?.policy) {
        setGlobalPolicy(res.data.policy);
        return { ok: true, policy: res.data.policy };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork]
  );

  const fetchPublicShareStats = useCallback(async (): Promise<PublicShareStatsRecord> => {
    const client = apiRef.current;
    if (!client) return publicShareStats;
    const res = await client.requestJson<{ readonly enabled?: boolean; readonly activeCount?: number }>(
      "/api/ui/shares"
    );
    if (res.ok && res.data) {
      const next = {
        enabled: res.data.enabled !== false,
        activeCount: Number(res.data.activeCount || 0) || 0,
      };
      setPublicShareStats(next);
      return next;
    }
    return publicShareStats;
  }, [publicShareStats]);

  const setPublicShareEnabled = useCallback(
    async (enabled: boolean): Promise<{ ok: boolean; error?: string }> => {
      const client = apiRef.current;
      if (!client) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{ readonly enabled?: boolean; readonly activeCount?: number; readonly error?: string }>(
        "/api/ui/shares/settings",
        { method: "POST", body: JSON.stringify({ allowPublicShare: enabled }) }
      );
      if (res.ok && res.data) {
        const nextEnabled = res.data.enabled !== false;
        setPublicShareStats((prev) => ({
          enabled: nextEnabled,
          activeCount: Number(res.data?.activeCount ?? prev.activeCount ?? 0) || 0,
        }));
        setCapabilities((prev) => ({ ...prev, publicShare: nextEnabled }));
        return { ok: true };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork]
  );

  const revokeAllPublicShares = useCallback(async (): Promise<{ ok: boolean; revokedCount?: number; error?: string }> => {
    const client = apiRef.current;
    if (!client) return { ok: false, error: copy.workbench.errorNetwork };
    const res = await client.requestJson<{ readonly ok?: boolean; readonly revokedCount?: number; readonly error?: string }>(
      "/api/ui/shares/revoke",
      { method: "POST", body: JSON.stringify({ all: true }) }
    );
    if (res.ok) {
      setPublicShareStats((prev) => ({ ...prev, activeCount: 0 }));
      return { ok: true, revokedCount: Number(res.data?.revokedCount || 0) || 0 };
    }
    return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
  }, [copy.workbench.errorGeneric, copy.workbench.errorNetwork]);

  const updateServerPreferences = useCallback(
    async (patch: {
      runningSendMode?: "steer" | "queue";
      agentIdleStopMinutes?: number;
      botMemoryEnabled?: boolean;
      routePref?: "auto" | "p2p_prefer" | "relay_only";
    }): Promise<boolean> => {
      if (patch.runningSendMode) setRunningSendMode(patch.runningSendMode);
      if (typeof patch.agentIdleStopMinutes === "number") setAgentIdleStopMinutes(patch.agentIdleStopMinutes);
      if (typeof patch.botMemoryEnabled === "boolean") setBotMemoryEnabled(patch.botMemoryEnabled);
      if (patch.routePref) {
        setRoutePref(patch.routePref);
        void LmcpBridge.setRoutePreference(patch.routePref);
      }
      const client = apiRef.current;
      if (!client) return true;
      const bodyPayload: Record<string, unknown> = {};
      if (patch.runningSendMode) bodyPayload.runningSendMode = patch.runningSendMode;
      if (typeof patch.agentIdleStopMinutes === "number") bodyPayload.agentIdleStopMinutes = patch.agentIdleStopMinutes;
      if (typeof patch.botMemoryEnabled === "boolean") bodyPayload.botMemoryEnabled = patch.botMemoryEnabled;
      if (Object.keys(bodyPayload).length === 0) return true;
      const res = await client.requestJson("/api/ui/preferences", {
        method: "POST",
        body: JSON.stringify(bodyPayload),
      });
      return res.ok;
    },
    []
  );

  const listTempFileShares = useCallback(async (): Promise<{
    ok: boolean;
    enabled: boolean;
    shares: readonly TempFileShareRecord[];
  }> => {
    const client = apiRef.current;
    if (!client) return { ok: false, enabled: true, shares: [] };
    const res = await client.requestJson<{ readonly enabled?: boolean; readonly shares?: readonly TempFileShareRecord[] }>(
      "/api/ui/file-shares"
    );
    if (res.ok && res.data) {
      return {
        ok: true,
        enabled: res.data.enabled !== false,
        shares: Array.isArray(res.data.shares) ? res.data.shares : [],
      };
    }
    return { ok: false, enabled: true, shares: [] };
  }, []);

  const createTempFileShare = useCallback(
    async (input: {
      filePath: string;
      ttlKey: "15m" | "1h" | "6h" | "24h";
      oneTime?: boolean;
    }): Promise<{ ok: boolean; share?: TempFileShareRecord; qrSvg?: string; error?: string }> => {
      const client = apiRef.current;
      if (!client) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{
        readonly ok?: boolean;
        readonly share?: TempFileShareRecord;
        readonly qrSvg?: string;
        readonly error?: string;
      }>("/api/ui/file-shares", {
        method: "POST",
        body: JSON.stringify({
          filePath: input.filePath.trim(),
          ttlKey: input.ttlKey,
          ...(input.oneTime ? { maxDownloads: 1 } : {}),
        }),
      });
      if (res.ok && res.data?.share) {
        return {
          ok: true,
          share: res.data.share,
          qrSvg: typeof res.data.qrSvg === "string" ? res.data.qrSvg : "",
        };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork]
  );

  const fetchTempFileShareQr = useCallback(async (shareId: string): Promise<string> => {
    const client = apiRef.current;
    if (!client || !shareId) return "";
    const res = await client.requestJson<{ readonly svg?: string }>(
      `/api/ui/file-shares/qr?shareId=${encodeURIComponent(shareId)}`
    );
    return res.ok && typeof res.data?.svg === "string" ? res.data.svg : "";
  }, []);

  const extendTempFileShare = useCallback(
    async (
      shareId: string,
      addMinutes = 60
    ): Promise<{ ok: boolean; share?: TempFileShareRecord; error?: string }> => {
      const client = apiRef.current;
      if (!client || !shareId) return { ok: false, error: copy.workbench.errorNetwork };
      const res = await client.requestJson<{ readonly share?: TempFileShareRecord; readonly error?: string }>(
        "/api/ui/file-shares/extend",
        { method: "POST", body: JSON.stringify({ shareId, addMinutes }) }
      );
      if (res.ok && res.data?.share) return { ok: true, share: res.data.share };
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric, copy.workbench.errorNetwork]
  );

  const revokeTempFileShare = useCallback(async (shareId: string): Promise<boolean> => {
    const client = apiRef.current;
    if (!client || !shareId) return false;
    const res = await client.requestJson("/api/ui/file-shares/revoke", {
      method: "POST",
      body: JSON.stringify({ shareId }),
    });
    return res.ok;
  }, []);

  const checkHostUpdate = useCallback(async (): Promise<{
    ok: boolean;
    status?: HostUpdateStatusRecord;
    error?: string;
  }> => {
    const client = apiRef.current;
    if (!client) return { ok: false, error: copy.workbench.errorNetwork };
    const res = await client.requestJson<
      HostUpdateStatusRecord & { readonly updateStatus?: HostUpdateStatusRecord; readonly error?: string }
    >("/api/ui/update/check", { method: "POST", body: JSON.stringify({}) });
    const raw = res.data;
    const st = raw?.updateStatus ?? (raw?.currentVersion || raw?.checked ? raw : null);
    if (res.ok && st) {
      setHostUpdateStatus(st);
      return { ok: true, status: st };
    }
    return { ok: false, error: String(raw?.error || copy.workbench.errorGeneric) };
  }, [copy.workbench.errorGeneric, copy.workbench.errorNetwork]);

  const disconnectCurrentDevice = useCallback(async () => {
    const curId = activeDeviceRef.current?.deviceId || activeDeviceId;
    resetSessionData();
    if (curId) {
      await removeDevice(curId);
    } else {
      setDevices([]);
      setActiveDeviceId("");
    }
  }, [activeDeviceId, removeDevice, resetSessionData]);

  const fetchWorkspaceFiles = useCallback(
    async (
      cwd: string,
      sub = "",
      deviceId = ""
    ): Promise<{ ok: boolean; entries: readonly WorkspaceFileEntry[]; cwd: string; error?: string }> => {
      const client = getClientForDevice(deviceId || activeDetailDeviceIdRef.current);
      const cleanCwd = String(cwd || "").trim();
      if (!client || !cleanCwd) return { ok: false, entries: [], cwd: cleanCwd, error: copy.workbench.filesNoCwd };
      let qs = `cwd=${encodeURIComponent(cleanCwd)}`;
      if (sub.trim()) qs += `&sub=${encodeURIComponent(sub.trim())}`;
      const res = await client.requestJson<{ readonly ok?: boolean; readonly cwd?: string; readonly entries?: readonly WorkspaceFileEntry[]; readonly error?: string }>(
        `/api/ui/workspace/files?${qs}`
      );
      if (res.ok && res.data && res.data.ok !== false) {
        return {
          ok: true,
          cwd: String(res.data.cwd || cleanCwd),
          entries: Array.isArray(res.data.entries) ? res.data.entries : [],
        };
      }
      return { ok: false, entries: [], cwd: cleanCwd, error: String(res.data?.error || copy.workbench.fileOpenFailed) };
    },
    [copy.workbench.fileOpenFailed, copy.workbench.filesNoCwd, getClientForDevice]
  );

  const listBotShares = useCallback(
    async (botId: string): Promise<{ ok: boolean; shares: readonly BotShareRecord[]; error?: string }> => {
      const client = apiRef.current;
      if (!client || !botId) return { ok: false, shares: [] };
      const res = await client.requestJson<{ readonly shares?: readonly BotShareRecord[]; readonly error?: string }>(
        `/api/ui/bots/${encodeURIComponent(botId)}/shares`
      );
      if (res.ok && res.data) {
        return { ok: true, shares: Array.isArray(res.data.shares) ? res.data.shares : [] };
      }
      return { ok: false, shares: [], error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric]
  );

  const createBotShare = useCallback(
    async (
      botId: string,
      payload: Readonly<Record<string, unknown>>
    ): Promise<{ ok: boolean; share?: BotShareRecord; token?: string; error?: string }> => {
      const client = apiRef.current;
      if (!client || !botId) return { ok: false };
      const res = await client.requestJson<{ readonly share?: BotShareRecord; readonly token?: string; readonly shareToken?: string; readonly error?: string }>(
        `/api/ui/bots/${encodeURIComponent(botId)}/shares`,
        { method: "POST", body: JSON.stringify(payload) }
      );
      if (res.ok && res.data) {
        const shareObj = (res.data.share && typeof res.data.share === "object"
          ? res.data.share
          : null) as Record<string, unknown> | null;
        return {
          ok: true,
          share: res.data.share,
          token: String(
            shareObj?.shareToken ||
              shareObj?.shareUri ||
              res.data.shareToken ||
              res.data.token ||
              ""
          ),
        };
      }
      return { ok: false, error: String(res.data?.error || copy.workbench.errorGeneric) };
    },
    [copy.workbench.errorGeneric]
  );

  const revokeBotShare = useCallback(async (botId: string, shareId: string): Promise<boolean> => {
    const client = apiRef.current;
    if (!client || !botId || !shareId) return false;
    const res = await client.requestJson(
      `/api/ui/bots/${encodeURIComponent(botId)}/shares/${encodeURIComponent(shareId)}/revoke`,
      { method: "POST", body: JSON.stringify({}) }
    );
    return res.ok;
  }, []);

  const consumePendingCitePath = useCallback(() => {
    const val = pendingCitePath;
    if (val) setPendingCitePath("");
    return val;
  }, [pendingCitePath]);

  const consumePendingShareIntake = useCallback(() => {
    const val = pendingShareIntake;
    if (val) setPendingShareIntake(null);
    return val;
  }, [pendingShareIntake]);

  const consumePendingDeepLinkPair = useCallback(() => {
    const val = pendingDeepLinkPair;
    if (val) setPendingDeepLinkPair("");
    return val;
  }, [pendingDeepLinkPair]);

  const consumePendingDeepLinkBotShare = useCallback(() => {
    const val = pendingDeepLinkBotShare;
    if (val) setPendingDeepLinkBotShare("");
    return val;
  }, [pendingDeepLinkBotShare]);

  const getDraft = useCallback((sessionKey: string) => draftsMapRef.current.get(sessionKey) ?? "", []);
  const setDraft = useCallback((sessionKey: string, value: string) => {
    if (!sessionKey) return;
    if (value) draftsMapRef.current.set(sessionKey, value);
    else draftsMapRef.current.delete(sessionKey);
  }, []);

  const value: AppStoreValue = useMemo(
    () => ({
      ready,
      copy,
      themePref,
      resolvedTheme,
      tokens,
      localePref,
      sessionView,
      notifMode,
      displayInfo,
      devices,
      activeDevice,
      hostDeviceId,
      activeTab,
      loadingBoot,
      listRefreshPaused,
      authError,
      connectionState,
      liveMode,
      lastRttMs,
      sessions,
      bots,
      botFolders,
      sharedBotContacts,
      rooms,
      pendingQuestions,
      stats,
      projects,
      allowedRoots,
      tempSessionsRoot,
      engines: mergedEngines,
      skills,
      capabilities,
      quotaTelemetry,
      quotaEngines: quotaApiData?.engines ?? [],
      appUpdateState,
      hostUpdateStatus,
      peerDevices,
      globalPolicy,
      publicShareStats,
      runningSendMode,
      agentIdleStopMinutes,
      botMemoryEnabled,
      routePref,
      pinnedBotsCollapsed,
      collapsedFolderIds,
      expandedProjects,
      selectedSessionId,
      activeDetailDeviceId,
      activeDetail,
      loadingDetail,
      loadingOlder,
      sending,
      stopping,
      workspace,
      pendingCitePath,
      pendingShareIntake,
      pendingDeepLinkPair,
      pendingDeepLinkBotShare,
      botShareDeliveries,
      toastText,
      toasts,
      setActiveTab,
      setThemePref,
      setLocalePref,
      setSessionView,
      setNotifMode,
      toggleListRefreshPaused,
      togglePinnedBots,
      toggleBotFolder,
      toggleProjectGroup,
      setAllProjectGroupsOpen,
      refreshAll,
      searchSessionsServer,
      openSession,
      loadOlderTurns,
      closeActiveSession,
      createNewSession,
      openBotChat,
      openRoomChat,
      openSharedBotChat,
      sendMessage,
      stopActiveSession,
      stopSessionById,
      getPermissionMode,
      setPermissionMode,
      respondSessionPermission,
      replySessionPendingQuestion,
      renameSession,
      pinSession,
      archiveSession,
      answerQuestion,
      dismissQuestion,
      listSessionShares,
      createSessionShare,
      refreshSessionShare,
      revokeSessionShare,
      createBotFolder,
      updateBotFolder,
      deleteBotFolder,
      fetchBotTemplates,
      createLocalBot,
      fetchBotProfile,
      updateLocalBot,
      saveBotDocument,
      deleteBot,
      fetchBotImportSources,
      applyBotImport,
      fetchWorkspaceEnvKeys,
      saveWorkspaceEnvSecrets,
      previewSharedBot,
      addSharedBot,
      pairDevice,
      switchDevice,
      removeDevice,
      reconnectNow,
      clearAuthError: () => setAuthError(""),
      probeConnection,
      openWorkspace,
      closeWorkspace,
      setWorkspaceTab,
      toggleWorkspaceMaximized,
      setWorkspaceBrowserUrl,
      updateDraftCwd,
      updateDraftEngine,
      refreshQuota,
      fetchSessionStepDetail,
      fetchBgTaskLog,
      steerQueuedItem,
      removeQueuedItem,
      clearSessionQueue,
      launchEngine,
      stopEngine,
      pickAndUploadBotAvatar,
      fetchExternalBotCapabilities,
      enrollExternalBot,
      refreshPeers,
      createPeerInvite,
      joinPeerInvite,
      updatePeerDevice,
      updateSavedDeviceMeta,
      removePeerDevice,
      pingDeviceLatency,
      fetchGlobalPolicy,
      saveGlobalPolicy,
      fetchPublicShareStats,
      setPublicShareEnabled,
      revokeAllPublicShares,
      updateServerPreferences,
      listTempFileShares,
      createTempFileShare,
      fetchTempFileShareQr,
      extendTempFileShare,
      revokeTempFileShare,
      checkHostUpdate,
      disconnectCurrentDevice,
      fetchWorkspaceFiles,
      listBotShares,
      createBotShare,
      revokeBotShare,
      consumePendingCitePath,
      consumePendingShareIntake,
      consumePendingDeepLinkPair,
      consumePendingDeepLinkBotShare,
      ensureBotShareDelivery,
      getDraft,
      setDraft,
      showToast,
      dismissToast,
      getActiveApiClient: () => apiRef.current,
      getActiveCredentials: () => ({
        origin: activeDeviceRef.current?.lastWorkingOrigin || activeDeviceRef.current?.origin || "",
        bearer: activeDeviceRef.current?.token || "",
        peer: activeDeviceRef.current?.peerToken || "",
        deviceId: "",
      }),
      getCredentialsForDevice: (deviceId = "") => {
        const cleanId = String(deviceId || "").trim();
        const curHost = activeDeviceRef.current?.deviceId || "";
        if (!cleanId || (curHost && cleanId === curHost)) {
          return {
            origin: activeDeviceRef.current?.lastWorkingOrigin || activeDeviceRef.current?.origin || "",
            bearer: activeDeviceRef.current?.token || "",
            peer: activeDeviceRef.current?.peerToken || "",
            deviceId: "",
          };
        }
        const target = devicesRef.current.find((d) => d.deviceId === cleanId);
        if (target && target.origin) {
          return {
            origin: target.lastWorkingOrigin || target.origin || "",
            bearer: target.token || "",
            peer: target.peerToken || "",
            deviceId: target.deviceId,
          };
        }
        return {
          origin: activeDeviceRef.current?.lastWorkingOrigin || activeDeviceRef.current?.origin || "",
          bearer: activeDeviceRef.current?.token || "",
          peer: activeDeviceRef.current?.peerToken || "",
          deviceId: "",
        };
      },
    }),
    [
      ready,
      copy,
      themePref,
      resolvedTheme,
      tokens,
      localePref,
      sessionView,
      notifMode,
      displayInfo,
      devices,
      activeDevice,
      hostDeviceId,
      activeTab,
      loadingBoot,
      listRefreshPaused,
      authError,
      connectionState,
      liveMode,
      lastRttMs,
      sessions,
      bots,
      botFolders,
      sharedBotContacts,
      rooms,
      pendingQuestions,
      stats,
      projects,
      allowedRoots,
      tempSessionsRoot,
      mergedEngines,
      skills,
      capabilities,
      quotaTelemetry,
      quotaApiData,
      appUpdateState,
      hostUpdateStatus,
      peerDevices,
      globalPolicy,
      publicShareStats,
      runningSendMode,
      agentIdleStopMinutes,
      botMemoryEnabled,
      routePref,
      pinnedBotsCollapsed,
      collapsedFolderIds,
      expandedProjects,
      selectedSessionId,
      activeDetailDeviceId,
      activeDetail,
      loadingDetail,
      loadingOlder,
      sending,
      stopping,
      workspace,
      pendingCitePath,
      pendingShareIntake,
      pendingDeepLinkPair,
      pendingDeepLinkBotShare,
      botShareDeliveries,
      toastText,
      toasts,
      setThemePref,
      setLocalePref,
      setSessionView,
      setNotifMode,
      toggleListRefreshPaused,
      togglePinnedBots,
      toggleBotFolder,
      toggleProjectGroup,
      setAllProjectGroupsOpen,
      refreshAll,
      searchSessionsServer,
      openSession,
      loadOlderTurns,
      closeActiveSession,
      createNewSession,
      openBotChat,
      openRoomChat,
      openSharedBotChat,
      sendMessage,
      stopActiveSession,
      stopSessionById,
      getPermissionMode,
      setPermissionMode,
      respondSessionPermission,
      replySessionPendingQuestion,
      renameSession,
      pinSession,
      archiveSession,
      answerQuestion,
      dismissQuestion,
      listSessionShares,
      createSessionShare,
      refreshSessionShare,
      revokeSessionShare,
      createBotFolder,
      updateBotFolder,
      deleteBotFolder,
      fetchBotTemplates,
      createLocalBot,
      fetchBotProfile,
      updateLocalBot,
      saveBotDocument,
      deleteBot,
      fetchBotImportSources,
      applyBotImport,
      fetchWorkspaceEnvKeys,
      saveWorkspaceEnvSecrets,
      previewSharedBot,
      addSharedBot,
      pairDevice,
      switchDevice,
      removeDevice,
      reconnectNow,
      probeConnection,
      openWorkspace,
      closeWorkspace,
      setWorkspaceTab,
      toggleWorkspaceMaximized,
      setWorkspaceBrowserUrl,
      updateDraftCwd,
      updateDraftEngine,
      refreshQuota,
      fetchSessionStepDetail,
      fetchBgTaskLog,
      steerQueuedItem,
      removeQueuedItem,
      clearSessionQueue,
      launchEngine,
      stopEngine,
      pickAndUploadBotAvatar,
      fetchExternalBotCapabilities,
      enrollExternalBot,
      refreshPeers,
      createPeerInvite,
      joinPeerInvite,
      updatePeerDevice,
      updateSavedDeviceMeta,
      removePeerDevice,
      pingDeviceLatency,
      fetchGlobalPolicy,
      saveGlobalPolicy,
      fetchPublicShareStats,
      setPublicShareEnabled,
      revokeAllPublicShares,
      updateServerPreferences,
      listTempFileShares,
      createTempFileShare,
      fetchTempFileShareQr,
      extendTempFileShare,
      revokeTempFileShare,
      checkHostUpdate,
      disconnectCurrentDevice,
      fetchWorkspaceFiles,
      listBotShares,
      createBotShare,
      revokeBotShare,
      consumePendingCitePath,
      consumePendingShareIntake,
      consumePendingDeepLinkPair,
      consumePendingDeepLinkBotShare,
      ensureBotShareDelivery,
      getDraft,
      setDraft,
      showToast,
      dismissToast,
    ]
  );

  return <AppStoreContext.Provider value={value}>{children}</AppStoreContext.Provider>;
}

export function useAppStore(): AppStoreValue {
  const ctx = useContext(AppStoreContext);
  if (!ctx) throw new Error("AppStoreProvider missing");
  return ctx;
}
