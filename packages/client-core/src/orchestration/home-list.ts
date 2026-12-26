import type {
  BotAvatarState,
  BotFolder,
  BotRecord,
  ListScope,
  PendingAskQuestion,
  ProjectGroupSummary,
  RoomSummary,
  SessionPinScope,
  SessionStats,
  SessionSummary,
  SessionViewMode,
  SharedBotContact,
  StatusCounts,
  StatusFilter,
} from "../types/domain.js";

export const BOT_DRAFT_SESSION_PREFIX = "__bot_draft__:";
export const TEMP_SESSION_PROJECT_KEY = "__temp_sessions__";
export const UNGROUPED_PROJECT_KEY = "__ungrouped__";
export const GLOBAL_PINNED_PROJECT_KEY = "__pinned__";
export const DEVICE_KEY_SEP = "::";

export const PREFERRED_ENGINE_ORDER: readonly string[] = Object.freeze([
  "all",
  "antigravity",
  "codex",
  "claude",
  "dsh",
  "zcode",
  "opencode",
  "mimo",
  "workbuddy",
  "gemini",
  "doubao",
  "cursor",
  "kimi",
  "qwen-code",
  "accio",
  "factory-droid",
  "openclaw",
  "hermes",
  "moonclaw",
  "qoder",
  "copaw",
]);

export interface HomeListInput {
  readonly sessions: readonly SessionSummary[];
  readonly bots?: readonly BotRecord[];
  readonly botFolders?: readonly BotFolder[];
  readonly pinnedBotsCollapsed?: boolean;
  readonly sharedBotContacts?: readonly SharedBotContact[];
  readonly rooms?: readonly RoomSummary[];
  readonly roomsEnabled?: boolean;
  readonly pendingQuestions?: readonly PendingAskQuestion[];
  readonly stats?: SessionStats | null;
  readonly hostDeviceId?: string;
  readonly deviceFilters?: readonly string[];
  readonly engineFilters?: readonly string[];
  readonly projectFilters?: readonly string[];
  readonly statusFilter?: StatusFilter;
  readonly runningOnly?: boolean;
  readonly searchQuery?: string;
  /** When true, sessions were already filtered by server-side q= search (including body FTS). */
  readonly serverSearchActive?: boolean;
  readonly listScope?: ListScope;
  readonly sessionView?: SessionViewMode;
  readonly showArchived?: boolean;
  readonly hiddenSessionIds?: ReadonlySet<string> | readonly string[];
  readonly selectedSessionId?: string;
  readonly activeDetailDeviceId?: string;
  readonly activeRoomId?: string;
  readonly activeSharedContactId?: string;
  readonly expandedProjects?: ReadonlyMap<string, boolean> | Readonly<Record<string, boolean>>;
  readonly projectsDefaultCollapsed?: boolean;
  readonly projectItemWindow?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  readonly visibleProjectGroupLimit?: number;
  readonly visibleRecentLimit?: number;
  readonly isPhoneViewport?: boolean;
  readonly batchMode?: boolean;
  readonly selectedBatchIds?: ReadonlySet<string> | readonly string[];
  readonly anchoredProjectOrder?: readonly string[];
  readonly anchoredSessionOrder?: readonly string[];
  readonly restrictBotsToProjectFilters?: boolean;
}

export interface SidebarBotRow {
  readonly bot: BotRecord;
  readonly botId: string;
  readonly name: string;
  readonly isExternal: boolean;
  readonly state: BotAvatarState;
  readonly isPending: boolean;
  readonly selected: boolean;
  readonly boundSessionId: string;
  readonly draftSessionId: string;
  readonly engine: string;
  readonly lastActiveAt: number;
}

export interface SidebarBotFolderSection {
  readonly folder: BotFolder;
  readonly id: string;
  readonly name: string;
  readonly collapsed: boolean;
  readonly collapsedPendingCount: number;
  readonly totalCount: number;
  readonly bots: readonly SidebarBotRow[];
}

export interface PinnedBotsSectionModel {
  readonly visible: boolean;
  readonly collapsed: boolean;
  readonly autoExpandedByFilter: boolean;
  readonly totalBotCount: number;
  readonly pendingCount: number;
  readonly folders: readonly SidebarBotFolderSection[];
  readonly unfiledBots: readonly SidebarBotRow[];
}

export interface SharedBotsSectionModel {
  readonly visible: boolean;
  readonly contacts: readonly SharedBotContact[];
}

export interface RoomsSectionModel {
  readonly visible: boolean;
  readonly rooms: readonly RoomSummary[];
}

export interface WaitingBannerModel {
  readonly visible: boolean;
  readonly count: number;
  readonly active: boolean;
  readonly pendingQuestionCount: number;
  readonly sessions: readonly SessionSummary[];
}

export interface OrchestratedSessionRow {
  readonly session: SessionSummary;
  readonly id: string;
  readonly deviceId: string;
  readonly selected: boolean;
  readonly checked: boolean;
  readonly pinScope: SessionPinScope;
  readonly inProjectGroup: boolean;
  readonly linkedBotId: string;
  readonly hasPendingQuestion: boolean;
}

export interface ProjectSectionModel {
  readonly key: string;
  readonly group: ProjectGroupSummary;
  readonly isOpen: boolean;
  readonly isPinnedSection: boolean;
  readonly items: readonly OrchestratedSessionRow[];
  readonly effectiveTotal: number;
  readonly remainingCount: number;
  readonly projectPinnedCount: number;
  readonly dedupedBotSessionCount: number;
  readonly runningCount: number;
  readonly waitingCount: number;
}

export interface HomeListModel {
  readonly mode: "groups" | "archived" | "projects" | "recent";
  readonly pinnedBotsSection: PinnedBotsSectionModel;
  readonly sharedBotsSection: SharedBotsSectionModel;
  readonly roomsSection: RoomsSectionModel;
  readonly waitingBanner: WaitingBannerModel;
  readonly globalPinnedSection: ProjectSectionModel | null;
  readonly projectSections: readonly ProjectSectionModel[];
  readonly recentItems: readonly OrchestratedSessionRow[];
  readonly archivedItems: readonly OrchestratedSessionRow[];
  readonly archivedCount: number;
  readonly botBoundSessionIds: readonly string[];
  readonly hasActiveFilter: boolean;
  readonly hasMoreProjects: boolean;
  readonly hasMoreRecent: boolean;
  readonly statusCounts: StatusCounts;
  readonly engineFilterIds: readonly string[];
  readonly selectedBatchCount: number;
}

export function normalizeCanonicalPath(rawPath: string): string {
  return String(rawPath || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function parseDeviceProjectKey(rawKey: string): { readonly deviceId: string; readonly rawKey: string } {
  const clean = String(rawKey || "").trim();
  const sepIdx = clean.indexOf(DEVICE_KEY_SEP);
  if (sepIdx <= 0) return { deviceId: "", rawKey: clean };
  return { deviceId: clean.slice(0, sepIdx), rawKey: clean.slice(sepIdx + DEVICE_KEY_SEP.length) };
}

export function resolveSessionDeviceId(session: SessionSummary, hostDeviceId = ""): string {
  const src = String(session.sourceDeviceId || "").trim();
  if (src) return src;
  return String(hostDeviceId || "").trim();
}

export function getSessionPinScope(session: SessionSummary | null | undefined): SessionPinScope {
  if (!session || !session.pinned) return "";
  return session.pinScope === "project" ? "project" : "global";
}

export function sortSessionsByPinScope(
  sessions: readonly SessionSummary[],
  includeProjectScope = false
): SessionSummary[] {
  const list = [...sessions];
  if (list.length <= 1) return list;
  const rankOf = (s: SessionSummary): number => {
    const scope = getSessionPinScope(s);
    if (scope === "global") return 2;
    if (scope === "project" && includeProjectScope) return 1;
    return 0;
  };
  if (!list.some((s) => rankOf(s) > 0)) return list;
  return list.sort((a, b) => {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== rb) return rb - ra;
    if (ra > 0 && rb > 0) {
      return (Number(b.pinnedAt) || 0) - (Number(a.pinnedAt) || 0);
    }
    return 0;
  });
}

export function sortBotsByRecent(bots: readonly BotRecord[]): BotRecord[] {
  return [...bots].sort((a, b) => {
    const ta = Number(a.lastActiveAt || a.runtime?.lastInteraction || a.updatedAt || a.createdAt || 0);
    const tb = Number(b.lastActiveAt || b.runtime?.lastInteraction || b.updatedAt || b.createdAt || 0);
    if (tb !== ta) return tb - ta;
    const nameCmp = String(a.name || a.botId).localeCompare(String(b.name || b.botId));
    if (nameCmp !== 0) return nameCmp;
    return String(a.botId).localeCompare(String(b.botId));
  });
}

function sortFolderBots(bots: readonly BotRecord[]): BotRecord[] {
  return [...bots].sort((a, b) => {
    const oa = Number.isFinite(a.sortOrder) ? Number(a.sortOrder) : Number.MAX_SAFE_INTEGER;
    const ob = Number.isFinite(b.sortOrder) ? Number(b.sortOrder) : Number.MAX_SAFE_INTEGER;
    if (oa !== ob) return oa - ob;
    const ta = Number(a.lastActiveAt || a.runtime?.lastInteraction || a.updatedAt || a.createdAt || 0);
    const tb = Number(b.lastActiveAt || b.runtime?.lastInteraction || b.updatedAt || b.createdAt || 0);
    if (tb !== ta) return tb - ta;
    return String(a.name || a.botId).localeCompare(String(b.name || b.botId));
  });
}

export function resolveBotAvatarState(bot: BotRecord): BotAvatarState {
  const raw = String(bot.runtime?.status || bot.status || "idle").trim().toLowerCase();
  if (raw === "waiting" || raw === "pending" || raw === "needs_approval") return "waiting";
  if (raw === "working" || raw === "running" || raw === "busy" || raw === "streaming") return "working";
  if (raw === "thinking" || raw === "reasoning") return "thinking";
  if (raw === "blocked" || raw === "error" || raw === "failed" || raw === "offline") return "blocked";
  if (raw === "done" || raw === "completed") return "done";
  return "idle";
}

function isBotPendingState(state: BotAvatarState): boolean {
  return state === "waiting" || state === "working";
}

function matchBotStatusFilter(bot: BotRecord, statusFilter: StatusFilter, runningOnly: boolean): boolean {
  const botState = resolveBotAvatarState(bot);
  if (statusFilter) {
    if (statusFilter === "waiting") return botState === "waiting";
    if (statusFilter === "running") return botState === "working" || botState === "thinking";
    if (statusFilter === "active") return botState === "waiting" || botState === "working" || botState === "thinking";
    if (statusFilter === "error") return botState === "blocked";
    if (statusFilter === "ready") return botState === "idle" || botState === "done";
    return false;
  }
  if (runningOnly) {
    return botState === "waiting" || botState === "working" || botState === "thinking";
  }
  return true;
}

function matchSessionProjectFilter(session: SessionSummary, pf: string, hostDeviceId: string): boolean {
  const cleanPf = String(pf || "").trim();
  if (!cleanPf || cleanPf === "all") return true;
  if (cleanPf.includes(DEVICE_KEY_SEP)) {
    const { deviceId: targetDev, rawKey } = parseDeviceProjectKey(cleanPf);
    const sDev = resolveSessionDeviceId(session, hostDeviceId);
    if (targetDev && sDev && targetDev !== sDev) return false;
    const targetNorm = normalizeCanonicalPath(rawKey);
    const sRawKey = normalizeCanonicalPath(session.rawProjectKey || session.projectKey || "");
    const sPath = normalizeCanonicalPath(session.projectPath || "");
    const sCwd = normalizeCanonicalPath(session.cwd || "");
    return session.projectKey === cleanPf || sRawKey === targetNorm || sPath === targetNorm || sCwd === targetNorm;
  }
  const pfNorm = normalizeCanonicalPath(cleanPf);
  const sKey = normalizeCanonicalPath(session.rawProjectKey || session.projectKey || "");
  const sPath = normalizeCanonicalPath(session.projectPath || "");
  const sCwd = normalizeCanonicalPath(session.cwd || "");
  const sProj = String(session.projectName || "").trim().toLowerCase();
  return sKey === pfNorm || sPath === pfNorm || sCwd === pfNorm || sProj === pfNorm;
}

function toStringSet(raw?: ReadonlySet<string> | readonly string[]): Set<string> {
  if (!raw) return new Set<string>();
  if (raw instanceof Set) return new Set(raw);
  return new Set(raw);
}

function getBooleanMapEntry(
  map: ReadonlyMap<string, boolean> | Readonly<Record<string, boolean>> | undefined,
  key: string
): boolean | undefined {
  if (!map) return undefined;
  if (map instanceof Map) return map.has(key) ? map.get(key) : undefined;
  const rec = map as Readonly<Record<string, boolean>>;
  return Object.prototype.hasOwnProperty.call(rec, key) ? rec[key] : undefined;
}

function getNumberMapEntry(
  map: ReadonlyMap<string, number> | Readonly<Record<string, number>> | undefined,
  key: string
): number | undefined {
  if (!map) return undefined;
  if (map instanceof Map) return map.has(key) ? map.get(key) : undefined;
  const rec = map as Readonly<Record<string, number>>;
  return Object.prototype.hasOwnProperty.call(rec, key) ? rec[key] : undefined;
}

function anchorByKey<T>(items: readonly T[], order: readonly string[] | undefined, getKey: (item: T) => string): T[] {
  if (!order || order.length === 0 || items.length <= 1) return [...items];
  const rank = new Map<string, number>();
  order.forEach((k, idx) => {
    if (!rank.has(k)) rank.set(k, idx);
  });
  return [...items].sort((a, b) => {
    const ra = rank.get(getKey(a)) ?? Number.MAX_SAFE_INTEGER;
    const rb = rank.get(getKey(b)) ?? Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
}

function computeStatusCounts(
  sessions: readonly SessionSummary[],
  hiddenIds: ReadonlySet<string>,
  stats: SessionStats | null | undefined,
  showArchived: boolean
): StatusCounts {
  if (stats?.statusCounts && hiddenIds.size === 0 && !showArchived) {
    return stats.statusCounts;
  }
  let all = 0;
  let running = 0;
  let waiting = 0;
  let active = 0;
  let ready = 0;
  let error = 0;
  for (const s of sessions) {
    if (hiddenIds.has(s.id) || Boolean(s.archived)) continue;
    all += 1;
    const st = String(s.status || "ready").toLowerCase();
    if (st === "running") {
      running += 1;
      active += 1;
    } else if (st === "waiting") {
      waiting += 1;
      active += 1;
    } else if (st === "error") {
      error += 1;
    } else {
      ready += 1;
    }
  }
  return { all, running, waiting, active, ready, error };
}

function buildEngineFilterIds(
  sessions: readonly SessionSummary[],
  stats: SessionStats | null | undefined,
  engineFilters: readonly string[]
): string[] {
  const counts: Record<string, number> = stats?.engineCounts ? { ...stats.engineCounts } : { all: sessions.length };
  if (!stats?.engineCounts) {
    for (const s of sessions) {
      counts[s.engine] = (counts[s.engine] ?? 0) + 1;
    }
  }
  const selectedSet = new Set(engineFilters);
  const dynamicExtra = Object.keys(counts).filter(
    (eng) => !PREFERRED_ENGINE_ORDER.includes(eng) && ((counts[eng] ?? 0) > 0 || selectedSet.has(eng))
  );
  const candidates = [...PREFERRED_ENGINE_ORDER, ...dynamicExtra];
  const shown = candidates.filter((eng) => eng === "all" || (counts[eng] ?? 0) > 0 || selectedSet.has(eng));
  return shown.length > 1 ? shown : ["all", "dsh", "codex", "claude", "antigravity"];
}

/**
 * Pure list orchestrator shared by Mobile ("Messages" tab) and Desktop sidebar:
 * 1. Top collapsible Pinned Bots section (Orca-style grouped folders + pending counts + filter auto-expand)
 * 2. External Shared Bot contacts
 * 3. Collaborative Rooms (gated by roomsEnabled / listScope === "groups")
 * 4. Waiting / Pending Ask banner
 * 5. Global Pinned & Project / Recent / Archived sessions with strict Bot-bound session deduplication
 */
export function orchestrateHomeSessionList(input: HomeListInput): HomeListModel {
  const hostDeviceId = String(input.hostDeviceId || "").trim();
  const listScope: ListScope = input.listScope ?? "all";
  const sessionView: SessionViewMode = input.sessionView ?? "projects";
  const showArchived = Boolean(input.showArchived);
  const statusFilter: StatusFilter = input.statusFilter ?? "";
  const runningOnly = Boolean(input.runningOnly);
  const searchRaw = String(input.searchQuery || "").trim().toLowerCase();
  const searchTokens = searchRaw ? searchRaw.split(/\s+/).filter(Boolean) : [];
  const deviceFilters = (input.deviceFilters ?? []).filter((d) => d && d !== "all");
  const engineFilters = (input.engineFilters ?? []).filter((e) => e && e !== "all");
  const projectFilters = (input.projectFilters ?? []).filter((p) => p && p !== "all");
  const hiddenIds = toStringSet(input.hiddenSessionIds);
  const selectedBatchSet = toStringSet(input.selectedBatchIds);
  const selectedSessionId = String(input.selectedSessionId || "");
  const activeDetailDeviceId = String(input.activeDetailDeviceId || "");
  const projectsDefaultCollapsed = Boolean(input.projectsDefaultCollapsed);
  const isPhoneViewport = Boolean(input.isPhoneViewport);
  const batchMode = Boolean(input.batchMode);
  const restrictBotsToProjectFilters = Boolean(input.restrictBotsToProjectFilters);

  const allDevicesSelected = deviceFilters.length === 0;
  const allEnginesSelected = engineFilters.length === 0;
  const allProjectsSelected = projectFilters.length === 0;
  const devFilterSet = allDevicesSelected ? null : new Set(deviceFilters);
  const engFilterSet = allEnginesSelected ? null : new Set(engineFilters);
  const hostExcludedByDeviceFilter = Boolean(devFilterSet && hostDeviceId && !devFilterSet.has(hostDeviceId));
  const hasRemoteOnlySelection = Boolean(devFilterSet && hostDeviceId && !devFilterSet.has(hostDeviceId));

  const hasActiveFilter = Boolean(
    searchRaw ||
      statusFilter ||
      runningOnly ||
      !allEnginesSelected ||
      !allProjectsSelected ||
      !allDevicesSelected ||
      hiddenIds.size > 0
  );

  // Pending questions lookup by sessionKey
  const pendingQuestions = (input.pendingQuestions ?? []).filter((q) => q.status === "pending");
  const pendingQuestionSessionKeys = new Set<string>();
  for (const q of pendingQuestions) {
    if (q.sessionKey) pendingQuestionSessionKeys.add(q.sessionKey);
  }

  // 1. Pinned Bots section (always at the very top of Messages home, collapsible at section + folder levels)
  const rawBots = sortBotsByRecent(input.bots ?? []);
  const folders = input.botFolders ?? [];
  const botFilterActive = Boolean(
    searchRaw ||
      statusFilter ||
      runningOnly ||
      !allEnginesSelected ||
      (restrictBotsToProjectFilters && !allProjectsSelected)
  );
  const normalizedProjectFilterKeys =
    restrictBotsToProjectFilters && !allProjectsSelected
      ? projectFilters.map((p) => normalizeCanonicalPath(p)).filter(Boolean)
      : [];

  const filteredBots: BotRecord[] =
    listScope === "groups" || showArchived || hostExcludedByDeviceFilter
      ? []
      : rawBots.filter((bot) => {
          if (!bot.botId) return false;
          if (!matchBotStatusFilter(bot, statusFilter, runningOnly)) return false;
          const botEng = bot.runtimeKind === "external" ? "external" : String(bot.defaultEngine || "");
          if (engFilterSet && !engFilterSet.has(botEng)) return false;
          if (normalizedProjectFilterKeys.length > 0) {
            const botNorm = normalizeCanonicalPath(bot.defaultCwd || "");
            if (!botNorm || !normalizedProjectFilterKeys.some((pk) => botNorm === pk || botNorm.startsWith(`${pk}/`))) {
              return false;
            }
          }
          if (searchTokens.length === 0) return true;
          const hay = `${bot.name || ""}\n${bot.botId}\n${botEng}\n${bot.defaultCwd || ""}\n${bot.description || ""}`.toLowerCase();
          return searchTokens.every((tok) => hay.includes(tok));
        });

  const botBoundSessionMap = new Map<string, string>();
  const toBotRow = (bot: BotRecord): SidebarBotRow => {
    const botState = resolveBotAvatarState(bot);
    const boundSessionId =
      bot.runtime?.engine && bot.runtime?.sessionId
        ? `${bot.runtime.engine}:${bot.runtime.sessionId}`
        : "";
    if (boundSessionId && !botBoundSessionMap.has(boundSessionId)) {
      botBoundSessionMap.set(boundSessionId, bot.botId);
    }
    const draftSessionId = `${BOT_DRAFT_SESSION_PREFIX}${bot.botId}`;
    const selected = Boolean(
      selectedSessionId && (selectedSessionId === draftSessionId || (boundSessionId && selectedSessionId === boundSessionId))
    );
    const lastActiveAt = Number(bot.lastActiveAt || bot.runtime?.lastInteraction || bot.updatedAt || bot.createdAt || 0);
    return {
      bot,
      botId: bot.botId,
      name: bot.name || bot.botId,
      isExternal: bot.runtimeKind === "external",
      state: botState,
      isPending: isBotPendingState(botState),
      selected,
      boundSessionId,
      draftSessionId,
      engine: bot.runtimeKind === "external" ? String(bot.source || "external") : String(bot.defaultEngine || ""),
      lastActiveAt,
    };
  };

  const folderIdSet = new Set(folders.map((f) => f.id));
  const folderSections: SidebarBotFolderSection[] = [];
  for (const folder of folders) {
    const memberBots = sortFolderBots(filteredBots.filter((b) => b.folderId === folder.id));
    if (botFilterActive && memberBots.length === 0) continue;
    const memberRows = memberBots.map(toBotRow);
    const pendingCount = memberRows.reduce((sum, row) => sum + (row.isPending ? 1 : 0), 0);
    const collapsed = botFilterActive && memberRows.length > 0 ? false : Boolean(folder.collapsed);
    folderSections.push({
      folder,
      id: folder.id,
      name: folder.name,
      collapsed,
      collapsedPendingCount: collapsed ? pendingCount : 0,
      totalCount: memberRows.length,
      bots: memberRows,
    });
  }
  const unfiledBotRows = sortFolderBots(
    filteredBots.filter((b) => !b.folderId || !folderIdSet.has(b.folderId))
  ).map(toBotRow);

  const totalBotCount = filteredBots.length;
  const totalBotPendingCount =
    folderSections.reduce((sum, sec) => sum + sec.bots.reduce((s, r) => s + (r.isPending ? 1 : 0), 0), 0) +
    unfiledBotRows.reduce((sum, r) => sum + (r.isPending ? 1 : 0), 0);

  const pinnedBotsVisible =
    !hostExcludedByDeviceFilter &&
    listScope !== "groups" &&
    !showArchived &&
    (totalBotCount > 0 || (folderSections.length > 0 && !botFilterActive));
  const autoExpandedByFilter = Boolean(botFilterActive && totalBotCount > 0);
  const pinnedBotsCollapsed = autoExpandedByFilter ? false : Boolean(input.pinnedBotsCollapsed);

  const pinnedBotsSection: PinnedBotsSectionModel = {
    visible: pinnedBotsVisible,
    collapsed: pinnedBotsCollapsed,
    autoExpandedByFilter,
    totalBotCount,
    pendingCount: totalBotPendingCount,
    folders: folderSections,
    unfiledBots: unfiledBotRows,
  };

  // 2. Shared External Bot contacts
  const rawShared = input.sharedBotContacts ?? [];
  const filteredShared =
    !hasRemoteOnlySelection && listScope !== "groups" && !showArchived && rawShared.length > 0
      ? searchTokens.length > 0
        ? rawShared.filter((sb) => {
            const hay = `${sb.name || ""} ${sb.sourceHost || ""} ${sb.shareLabel || ""}`.toLowerCase();
            return searchTokens.every((tok) => hay.includes(tok));
          })
        : [...rawShared]
      : [];
  const sharedBotsSection: SharedBotsSectionModel = {
    visible: filteredShared.length > 0,
    contacts: filteredShared,
  };

  // 3. Rooms section (strictly hidden unless roomsEnabled is explicitly true)
  const roomsAllowed = Boolean(input.roomsEnabled === true);
  const filteredRooms =
    roomsAllowed && !hostExcludedByDeviceFilter && listScope !== "direct" && !showArchived
      ? (input.rooms ?? []).filter((r) => {
          if (searchTokens.length === 0) return true;
          const hay = `${r.title || ""} ${r.masterAlias || ""} ${r.id} ${r.lastMessage?.summary || ""}`.toLowerCase();
          return searchTokens.every((tok) => hay.includes(tok));
        })
      : [];
  const roomsSection: RoomsSectionModel = {
    visible: filteredRooms.length > 0,
    rooms: filteredRooms,
  };

  // 4. Status counts & waiting banner
  const statusCounts = computeStatusCounts(input.sessions, hiddenIds, input.stats, showArchived);
  const waitingSessions = input.sessions.filter(
    (s) => !hiddenIds.has(s.id) && !s.archived && String(s.status || "").toLowerCase() === "waiting"
  );
  const waitingBanner: WaitingBannerModel = {
    visible: statusCounts.waiting > 0 || statusFilter === "waiting",
    count: statusCounts.waiting,
    active: statusFilter === "waiting",
    pendingQuestionCount: pendingQuestions.length,
    sessions: waitingSessions,
  };

  const botBoundSessionIds = [...botBoundSessionMap.keys()];
  const botBoundSessionSet = new Set<string>(botBoundSessionIds);

  const toSessionRow = (s: SessionSummary, inProjectGroup: boolean): OrchestratedSessionRow => {
    const devId = resolveSessionDeviceId(s, hostDeviceId);
    const selected =
      s.id === selectedSessionId && (!devId || !activeDetailDeviceId || devId === activeDetailDeviceId);
    return {
      session: s,
      id: s.id,
      deviceId: devId,
      selected,
      checked: batchMode && selectedBatchSet.has(s.id),
      pinScope: getSessionPinScope(s),
      inProjectGroup,
      linkedBotId: botBoundSessionMap.get(s.id) ?? "",
      hasPendingQuestion: Boolean(s.pendingQuestion) || pendingQuestionSessionKeys.has(s.id),
    };
  };

  const archivedCount = input.sessions.reduce((sum, s) => sum + (s.archived ? 1 : 0), 0);
  const engineFilterIds = buildEngineFilterIds(input.sessions, input.stats, engineFilters);

  const filterSessions = (wantArchived: boolean, pinSortMode: "auto" | "global" | "all"): SessionSummary[] => {
    const matched = input.sessions.filter((s) => {
      if (hiddenIds.has(s.id)) return false;
      const devId = resolveSessionDeviceId(s, hostDeviceId);
      if (devFilterSet && !devFilterSet.has(devId)) return false;
      if (Boolean(s.archived) !== wantArchived) return false;
      if (!wantArchived) {
        const st = String(s.status || "ready").toLowerCase();
        if (statusFilter) {
          if (statusFilter === "active") {
            if (st !== "running" && st !== "waiting") return false;
          } else if (statusFilter === "ready") {
            if (st === "running" || st === "waiting" || st === "error") return false;
          } else if (st !== statusFilter) {
            return false;
          }
        } else if (runningOnly && st !== "running" && st !== "waiting") {
          return false;
        }
      }
      if (engFilterSet && !engFilterSet.has(s.engine)) return false;
      if (!allProjectsSelected && !projectFilters.some((pf) => matchSessionProjectFilter(s, pf, hostDeviceId))) {
        return false;
      }
      if (searchTokens.length === 0 || input.serverSearchActive) return true;
      if (s.matchSource === "content" || s.matchSource === "both") return true;
      const hay = `${s.title || ""}\n${s.cwd || ""}\n${s.projectName || ""}\n${s.worktreeName || ""}\n${s.preview || ""}\n${s.engine}\n${s.matchSnippet || ""}`.toLowerCase();
      return searchTokens.every((tok) => hay.includes(tok));
    });

    if (wantArchived) {
      return matched.sort(
        (a, b) => (Number(b.archivedAt) || Number(b.updatedAt) || 0) - (Number(a.archivedAt) || Number(a.updatedAt) || 0)
      );
    }
    const includeProjectScope =
      pinSortMode === "all" ? true : pinSortMode === "global" ? false : !allProjectsSelected || Boolean(searchRaw);
    return sortSessionsByPinScope(matched, includeProjectScope);
  };

  if (listScope === "groups") {
    return {
      mode: "groups",
      pinnedBotsSection,
      sharedBotsSection,
      roomsSection,
      waitingBanner,
      globalPinnedSection: null,
      projectSections: [],
      recentItems: [],
      archivedItems: [],
      archivedCount,
      botBoundSessionIds,
      hasActiveFilter,
      hasMoreProjects: false,
      hasMoreRecent: false,
      statusCounts,
      engineFilterIds,
      selectedBatchCount: selectedBatchSet.size,
    };
  }

  if (showArchived) {
    const archivedItems = filterSessions(true, "auto").map((s) => toSessionRow(s, false));
    return {
      mode: "archived",
      pinnedBotsSection,
      sharedBotsSection,
      roomsSection,
      waitingBanner,
      globalPinnedSection: null,
      projectSections: [],
      recentItems: [],
      archivedItems,
      archivedCount,
      botBoundSessionIds,
      hasActiveFilter,
      hasMoreProjects: false,
      hasMoreRecent: false,
      statusCounts,
      engineFilterIds,
      selectedBatchCount: selectedBatchSet.size,
    };
  }

  const canUseProjectSections =
    sessionView === "projects" &&
    allProjectsSelected &&
    !searchRaw &&
    Array.isArray(input.stats?.projectGroups) &&
    (input.stats?.projectGroups?.length ?? 0) > 0;

  if (canUseProjectSections && input.stats?.projectGroups) {
    const filtered = filterSessions(false, "global");
    // Deduplicate Bot-bound sessions out of Global Pinned and Project Groups.
    const globalPinnedSessions = filtered
      .filter((s) => getSessionPinScope(s) === "global" && !botBoundSessionSet.has(s.id))
      .sort((a, b) => (Number(b.pinnedAt) || 0) - (Number(a.pinnedAt) || 0));
    const globalPinnedIdSet = new Set(globalPinnedSessions.map((s) => s.id));
    const globalPinnedCountByGroup = new Map<string, number>();
    for (const s of globalPinnedSessions) {
      const k = s.projectKey || UNGROUPED_PROJECT_KEY;
      globalPinnedCountByGroup.set(k, (globalPinnedCountByGroup.get(k) ?? 0) + 1);
    }
    const archivedCountByGroup = new Map<string, number>();
    for (const s of input.sessions) {
      if (s.archived) {
        const k = s.projectKey || UNGROUPED_PROJECT_KEY;
        archivedCountByGroup.set(k, (archivedCountByGroup.get(k) ?? 0) + 1);
      }
    }
    const byGroup = new Map<string, SessionSummary[]>();
    const dedupedCountByGroup = new Map<string, number>();
    for (const s of filtered) {
      if (globalPinnedIdSet.has(s.id)) continue;
      const k = s.projectKey || UNGROUPED_PROJECT_KEY;
      if (botBoundSessionSet.has(s.id)) {
        dedupedCountByGroup.set(k, (dedupedCountByGroup.get(k) ?? 0) + 1);
        continue;
      }
      const list = byGroup.get(k);
      if (list) list.push(s);
      else byGroup.set(k, [s]);
    }
    for (const [k, list] of byGroup.entries()) {
      byGroup.set(k, sortSessionsByPinScope(list, true));
    }

    const hasClientFilter = !allEnginesSelected || runningOnly || Boolean(statusFilter) || hiddenIds.size > 0;
    const filteredGroups = input.stats.projectGroups.filter((g) => {
      if (g.totalCount <= 0) return false;
      const items = byGroup.get(g.key) ?? [];
      if (hasClientFilter) return items.length > 0;
      const lifted =
        (globalPinnedCountByGroup.get(g.key) ?? 0) +
        (archivedCountByGroup.get(g.key) ?? 0) +
        (dedupedCountByGroup.get(g.key) ?? 0);
      const effectiveTotal = Math.max(items.length, Math.max(0, g.totalCount - lifted));
      return effectiveTotal > 0;
    });

    const orderedGroups = anchorByKey(filteredGroups, input.anchoredProjectOrder, (g) => g.key);
    const groupLimit = Math.max(20, Number(input.visibleProjectGroupLimit ?? 20));
    const slicedGroups = orderedGroups.slice(0, groupLimit);

    const globalPinnedOpenPref = getBooleanMapEntry(input.expandedProjects, GLOBAL_PINNED_PROJECT_KEY);
    const globalPinnedSection: ProjectSectionModel | null =
      globalPinnedSessions.length > 0
        ? {
            key: GLOBAL_PINNED_PROJECT_KEY,
            group: {
              key: GLOBAL_PINNED_PROJECT_KEY,
              totalCount: globalPinnedSessions.length,
            },
            isOpen: globalPinnedOpenPref ?? !projectsDefaultCollapsed,
            isPinnedSection: true,
            items: globalPinnedSessions.map((s) => toSessionRow(s, false)),
            effectiveTotal: globalPinnedSessions.length,
            remainingCount: 0,
            projectPinnedCount: globalPinnedSessions.length,
            dedupedBotSessionCount: 0,
            runningCount: globalPinnedSessions.filter((s) => s.status === "running").length,
            waitingCount: globalPinnedSessions.filter((s) => s.status === "waiting").length,
          }
        : null;

    const projectSections: ProjectSectionModel[] = slicedGroups.map((g) => {
      const rawItems = byGroup.get(g.key) ?? [];
      const items =
        input.anchoredSessionOrder && input.anchoredSessionOrder.length > 0
          ? sortSessionsByPinScope(
              anchorByKey(rawItems, input.anchoredSessionOrder, (s) => s.id),
              true
            )
          : rawItems;
      const projectPinnedCount = items.reduce((acc, s) => acc + (getSessionPinScope(s) === "project" ? 1 : 0), 0);
      const defaultCap = g.isUngrouped
        ? isPhoneViewport
          ? 25
          : 20
        : isPhoneViewport
          ? 15
          : 12;
      const customCap = getNumberMapEntry(input.projectItemWindow, g.key) ?? defaultCap;
      const projCap = Math.max(defaultCap, projectPinnedCount, customCap);
      const visibleItems = items.slice(0, projCap);
      const runningCount = Number(g.runningCount ?? 0);
      const waitingCount = Number(g.waitingCount ?? 0);
      const activeCount = g.activeCount !== undefined ? Number(g.activeCount) : runningCount + waitingCount;
      const openPref = getBooleanMapEntry(input.expandedProjects, g.key);
      const defaultOpen = projectsDefaultCollapsed ? false : visibleItems.length > 0 || activeCount > 0;
      const dedupedCount = dedupedCountByGroup.get(g.key) ?? 0;
      const lifted = (globalPinnedCountByGroup.get(g.key) ?? 0) + (archivedCountByGroup.get(g.key) ?? 0) + dedupedCount;
      const effectiveTotal = hasClientFilter
        ? items.length
        : Math.max(items.length, Math.max(0, g.totalCount - lifted));
      return {
        key: g.key,
        group: g,
        isOpen: openPref ?? defaultOpen,
        isPinnedSection: false,
        items: visibleItems.map((s) => toSessionRow(s, !g.isUngrouped)),
        effectiveTotal,
        remainingCount: Math.max(0, effectiveTotal - visibleItems.length),
        projectPinnedCount,
        dedupedBotSessionCount: dedupedCount,
        runningCount,
        waitingCount,
      };
    });

    return {
      mode: "projects",
      pinnedBotsSection,
      sharedBotsSection,
      roomsSection,
      waitingBanner,
      globalPinnedSection,
      projectSections,
      recentItems: [],
      archivedItems: [],
      archivedCount,
      botBoundSessionIds,
      hasActiveFilter,
      hasMoreProjects: orderedGroups.length > slicedGroups.length,
      hasMoreRecent: false,
      statusCounts,
      engineFilterIds,
      selectedBatchCount: selectedBatchSet.size,
    };
  }

  // Recent flat view (also deduplicates Bot-bound sessions unless explicitly searching)
  const rawFiltered = filterSessions(false, "auto").filter((s) => searchRaw || !botBoundSessionSet.has(s.id));
  const orderedRecent =
    input.anchoredSessionOrder && input.anchoredSessionOrder.length > 0
      ? anchorByKey(rawFiltered, input.anchoredSessionOrder, (s) => s.id)
      : rawFiltered;
  const recentLimit = Math.max(40, Number(input.visibleRecentLimit ?? 40));
  const visibleRecent = orderedRecent.slice(0, recentLimit);

  return {
    mode: "recent",
    pinnedBotsSection,
    sharedBotsSection,
    roomsSection,
    waitingBanner,
    globalPinnedSection: null,
    projectSections: [],
    recentItems: visibleRecent.map((s) => toSessionRow(s, false)),
    archivedItems: [],
    archivedCount,
    botBoundSessionIds,
    hasActiveFilter,
    hasMoreProjects: false,
    hasMoreRecent: orderedRecent.length > visibleRecent.length,
    statusCounts,
    engineFilterIds,
    selectedBatchCount: selectedBatchSet.size,
  };
}
