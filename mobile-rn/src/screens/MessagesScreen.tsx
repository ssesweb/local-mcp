import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { FlashList } from "@shopify/flash-list";
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  EyeOff,
  Filter,
  Folder,
  FolderPlus,
  GitBranch,
  HelpCircle,
  Layers,
  MoreHorizontal,
  Pause,
  Pin,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react-native";
import {
  DESIGN_METRICS,
  TEMP_SESSION_PROJECT_KEY,
  UNGROUPED_PROJECT_KEY,
  orchestrateHomeSessionList,
  parseUserMessageSkillReferences,
  type BotFolder,
  type BotRecord,
  type OrchestratedSessionRow,
  type ProjectGroupSummary,
  type SessionSummary,
  type SharedBotContact,
  type SidebarBotFolderSection,
  type SidebarBotRow,
} from "@localmcp/client-core";
import { AnchoredPopover } from "../components/AnchoredPopover";
import { BotAvatar } from "../components/BotAvatar";
import { BrandMonoText } from "../components/BrandMonoText";
import { CallerSourceIcon } from "../components/CallerSourceIcon";
import { DeviceOsIcon } from "../components/DeviceOsIcon";
import { EngineBrandIcon } from "../components/EngineBrandIcon";
import { LocalMcpLogo } from "../components/LocalMcpLogo";
import { RunningSpinnerArc } from "../components/RunningSpinnerArc";
import {
  BotCreateSheet,
  BotFolderSheet,
  BotImportSheet,
  BotProfileSheet,
  BotTemplatesSheet,
} from "../components/messages/BotSheets";
import {
  CreateSessionSheet,
  FunnelFilterSheet,
  PendingQuestionsSheet,
  RenameSessionSheet,
  SessionActionSheet,
  ShareIntakePickerSheet,
  ShareSessionSheet,
} from "../components/messages/MessagesCoreSheets";
import { SessionListSkeleton } from "../components/messages/SessionListSkeleton";
import { LmcpBridge } from "../native/bridge";
import { useAppStore, type BotTemplateItem } from "../state/AppStore";

type FeedItem =
  | { readonly key: string; readonly kind: "pinned_header"; readonly total: number; readonly pending: number; readonly collapsed: boolean }
  | { readonly key: string; readonly kind: "bot_folder"; readonly folder: SidebarBotFolderSection }
  | { readonly key: string; readonly kind: "bot_row"; readonly botRow: SidebarBotRow; readonly indented: boolean }
  | { readonly key: string; readonly kind: "section_header"; readonly label: string; readonly count: number }
  | { readonly key: string; readonly kind: "shared_bot"; readonly contact: SharedBotContact }
  | {
      readonly key: string;
      readonly kind: "project_header";
      readonly groupKey: string;
      readonly group: ProjectGroupSummary;
      readonly title: string;
      readonly total: number;
      readonly runningCount: number;
      readonly waitingCount: number;
      readonly pinnedCount: number;
      readonly isOpen: boolean;
      readonly isPinned: boolean;
      readonly isCrossDevice: boolean;
      readonly cwdPath: string;
    }
  | { readonly key: string; readonly kind: "session"; readonly row: OrchestratedSessionRow }
  | { readonly key: string; readonly kind: "project_more"; readonly groupKey: string; readonly remaining: number }
  | { readonly key: string; readonly kind: "empty"; readonly label: string };

function formatRelativeCompact(raw: number | string | undefined, nowMs: number, justNow: string): string {
  const num = typeof raw === "number" ? raw : raw ? Date.parse(raw) : 0;
  if (!Number.isFinite(num) || num <= 0) return "";
  const diffMin = Math.floor(Math.max(0, nowMs - num) / 60000);
  if (diffMin < 1) return justNow;
  if (diffMin < 60) return `${diffMin}m`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `${diffH}h`;
  return `${Math.floor(diffH / 24)}d`;
}

export function MessagesScreen() {
  const {
    copy,
    tokens,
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
    engines,
    devices,
    activeDevice,
    hostDeviceId,
    sessionView,
    setSessionView,
    setActiveTab,
    loadingBoot,
    listRefreshPaused,
    toggleListRefreshPaused,
    refreshAll,
    searchSessionsServer,
    pinnedBotsCollapsed,
    togglePinnedBots,
    collapsedFolderIds,
    toggleBotFolder,
    expandedProjects,
    toggleProjectGroup,
    setAllProjectGroupsOpen,
    openSession,
    createNewSession,
    openBotChat,
    openSharedBotChat,
    renameSession,
    pinSession,
    archiveSession,
    stopSessionById,
    answerQuestion,
    dismissQuestion,
    respondSessionPermission,
    replySessionPendingQuestion,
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
    selectedSessionId,
    pendingShareIntake,
    consumePendingShareIntake,
    pairDevice,
    getActiveCredentials,
    getCredentialsForDevice,
    showToast,
  } = useAppStore();

  const [searchQuery, setSearchQuery] = useState("");
  const [serverSearchQuery, setServerSearchQuery] = useState("");
  const [serverSearchResults, setServerSearchResults] = useState<readonly SessionSummary[] | null>(null);
  const [runningOnly, setRunningOnly] = useState(false);
  const [deviceFilters, setDeviceFilters] = useState<string[]>([]);
  const [engineFilters, setEngineFilters] = useState<string[]>([]);
  const [projectFilters, setProjectFilters] = useState<string[]>([]);
  const [showArchived, setShowArchived] = useState(false);
  const [projectItemWindow, setProjectItemWindow] = useState<Map<string, number>>(() => new Map());

  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [searchMenuOpen, setSearchMenuOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [questionsOpen, setQuestionsOpen] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [createInitialCwd, setCreateInitialCwd] = useState("");

  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [botCreateOpen, setBotCreateOpen] = useState(false);
  const [botCreateTemplate, setBotCreateTemplate] = useState<BotTemplateItem | null>(null);
  const [botFolderOpen, setBotFolderOpen] = useState(false);
  const [editingFolder, setEditingFolder] = useState<BotFolder | null>(null);
  const [botImportOpen, setBotImportOpen] = useState(false);
  const [profileBotId, setProfileBotId] = useState("");

  const [batchMode, setBatchMode] = useState(false);
  const [selectedBatchIds, setSelectedBatchIds] = useState<Set<string>>(() => new Set());
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(() => new Set());

  const [menuSession, setMenuSession] = useState<SessionSummary | null>(null);
  const [renameTarget, setRenameTarget] = useState<SessionSummary | null>(null);
  const [shareTarget, setShareTarget] = useState<SessionSummary | null>(null);

  const [scrollFrozen, setScrollFrozen] = useState(false);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frozenSessionsRef = useRef<readonly SessionSummary[]>(sessions);
  if (!scrollFrozen) frozenSessionsRef.current = sessions;
  const effectiveBaseSessions = scrollFrozen ? frozenSessionsRef.current : sessions;

  const creds = getActiveCredentials();
  const botAuth = useMemo(
    () => (creds.origin ? { origin: creds.origin, bearer: creds.bearer, peer: creds.peer, deviceId: creds.deviceId } : null),
    [creds.origin, creds.bearer, creds.peer, creds.deviceId]
  );

  // B1: Debounced server-side ?q= search so message body FTS matches are never dropped locally.
  useEffect(() => {
    const clean = searchQuery.trim();
    if (!clean) {
      setServerSearchQuery("");
      setServerSearchResults(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void searchSessionsServer(clean).then((rows) => {
        if (cancelled) return;
        setServerSearchQuery(clean);
        setServerSearchResults(rows);
      });
    }, 260);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery, searchSessionsServer]);

  useEffect(() => {
    return () => {
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    };
  }, []);

  const serverSearchActive = Boolean(
    searchQuery.trim() && serverSearchQuery === searchQuery.trim() && serverSearchResults !== null
  );

  const botsById = useMemo(() => {
    const map = new Map<string, BotRecord>();
    for (const b of bots) map.set(b.botId, b);
    return map;
  }, [bots]);

  const profileBot = useMemo(
    () => (profileBotId ? botsById.get(profileBotId) ?? null : null),
    [profileBotId, botsById]
  );

  const model = useMemo(
    () =>
      orchestrateHomeSessionList({
        sessions: serverSearchActive && serverSearchResults ? serverSearchResults : effectiveBaseSessions,
        bots,
        botFolders,
        pinnedBotsCollapsed,
        sharedBotContacts,
        rooms,
        roomsEnabled: false,
        pendingQuestions,
        stats,
        hostDeviceId,
        deviceFilters,
        engineFilters,
        projectFilters,
        runningOnly,
        searchQuery,
        serverSearchActive,
        sessionView,
        showArchived,
        hiddenSessionIds: hiddenIds,
        selectedSessionId,
        expandedProjects,
        projectItemWindow,
        isPhoneViewport: true,
        batchMode,
        selectedBatchIds,
      }),
    [
      serverSearchActive,
      serverSearchResults,
      effectiveBaseSessions,
      bots,
      botFolders,
      pinnedBotsCollapsed,
      sharedBotContacts,
      rooms,
      pendingQuestions,
      stats,
      hostDeviceId,
      deviceFilters,
      engineFilters,
      projectFilters,
      runningOnly,
      searchQuery,
      sessionView,
      showArchived,
      hiddenIds,
      selectedSessionId,
      expandedProjects,
      projectItemWindow,
      batchMode,
      selectedBatchIds,
    ]
  );

  const localizeGroupTitle = (g: ProjectGroupSummary): string => {
    if (g.isTempSessions || g.key === TEMP_SESSION_PROJECT_KEY || g.rawPath === TEMP_SESSION_PROJECT_KEY) {
      return copy.workbench.tempSessionsProject;
    }
    if (g.isUngrouped || g.key === UNGROUPED_PROJECT_KEY || g.rawPath === UNGROUPED_PROJECT_KEY) {
      return copy.workbench.ungroupedProject;
    }
    return g.name || g.key;
  };

  const nowMs = Date.now();
  const feedItems = useMemo<FeedItem[]>(() => {
    const items: FeedItem[] = [];

    if (!showArchived && model.pinnedBotsSection.visible) {
      items.push({
        key: "pinned_bots_header",
        kind: "pinned_header",
        total: model.pinnedBotsSection.totalBotCount,
        pending: model.pinnedBotsSection.pendingCount,
        collapsed: model.pinnedBotsSection.collapsed,
      });
      if (!model.pinnedBotsSection.collapsed) {
        for (const folder of model.pinnedBotsSection.folders) {
          const isCollapsed = collapsedFolderIds.has(folder.id);
          items.push({ key: `bf_${folder.id}`, kind: "bot_folder", folder: { ...folder, collapsed: isCollapsed } });
          if (!isCollapsed) {
            for (const botRow of folder.bots) {
              items.push({ key: `br_${botRow.botId}`, kind: "bot_row", botRow, indented: true });
            }
          }
        }
        for (const botRow of model.pinnedBotsSection.unfiledBots) {
          items.push({ key: `br_${botRow.botId}`, kind: "bot_row", botRow, indented: false });
        }
      }
    }

    if (!showArchived && model.sharedBotsSection.visible) {
      items.push({
        key: "shared_bots_hdr",
        kind: "section_header",
        label: copy.workbench.rooms.contactsSharedBotsTag,
        count: model.sharedBotsSection.contacts.length,
      });
      for (const contact of model.sharedBotsSection.contacts) {
        items.push({ key: `sb_${contact.contactId}`, kind: "shared_bot", contact });
      }
    }

    if (model.mode === "archived") {
      if (model.archivedItems.length === 0) {
        items.push({ key: "empty_arch", kind: "empty", label: copy.session.archivedEmpty });
      } else {
        for (const row of model.archivedItems) items.push({ key: `arch_${row.id}`, kind: "session", row });
      }
    } else if (model.mode === "projects") {
      if (model.globalPinnedSection) {
        const gp = model.globalPinnedSection;
        items.push({
          key: "grp_global_pin",
          kind: "project_header",
          groupKey: gp.key,
          group: gp.group,
          title: copy.session.pinnedSection,
          total: gp.effectiveTotal,
          runningCount: gp.runningCount,
          waitingCount: gp.waitingCount,
          pinnedCount: gp.projectPinnedCount,
          isOpen: gp.isOpen,
          isPinned: true,
          isCrossDevice: false,
          cwdPath: "",
        });
        if (gp.isOpen) {
          for (const row of gp.items) items.push({ key: `gp_${row.id}`, kind: "session", row });
        }
      }
      for (const sec of model.projectSections) {
        const srcDev = sec.group.sourceDeviceId || "";
        const isCross = Boolean(srcDev && hostDeviceId && srcDev !== hostDeviceId && !sec.group.sourceDeviceIsSelf);
        items.push({
          key: `grp_${sec.key}`,
          kind: "project_header",
          groupKey: sec.key,
          group: sec.group,
          title: localizeGroupTitle(sec.group),
          total: sec.effectiveTotal,
          runningCount: sec.runningCount,
          waitingCount: sec.waitingCount,
          pinnedCount: sec.projectPinnedCount,
          isOpen: sec.isOpen,
          isPinned: false,
          isCrossDevice: isCross,
          cwdPath: sec.group.path || sec.group.rawPath || "",
        });
        if (sec.isOpen) {
          for (const row of sec.items) items.push({ key: `p_${sec.key}_${row.id}`, kind: "session", row });
          if (sec.remainingCount > 0) {
            items.push({
              key: `more_${sec.key}`,
              kind: "project_more",
              groupKey: sec.key,
              remaining: sec.remainingCount,
            });
          }
        }
      }
      if (items.length === 0) {
        items.push({
          key: "empty_proj",
          kind: "empty",
          label: model.hasActiveFilter ? copy.session.noMatchTitle : copy.session.emptyTitle,
        });
      }
    } else {
      if (model.recentItems.length === 0) {
        items.push({
          key: "empty_rec",
          kind: "empty",
          label: model.hasActiveFilter ? copy.session.noMatchTitle : copy.session.emptyTitle,
        });
      } else {
        for (const row of model.recentItems) items.push({ key: `rec_${row.id}`, kind: "session", row });
      }
    }

    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, showArchived, collapsedFolderIds, hostDeviceId, copy]);

  const visibleSessionIds = useMemo(
    () => feedItems.filter((it): it is Extract<FeedItem, { kind: "session" }> => it.kind === "session").map((it) => it.row.id),
    [feedItems]
  );

  const toggleBatchItem = (id: string) => {
    setSelectedBatchIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleInArray = (setter: React.Dispatch<React.SetStateAction<string[]>>, value: string) => {
    setter((prev) => (prev.includes(value) ? prev.filter((x) => x !== value) : [...prev, value]));
  };

  const openQuickCreate = (cwd = "") => {
    setCreateInitialCwd(cwd);
    setCreateOpen(true);
  };

  const handleScanQr = () => {
    void LmcpBridge.startQrScan().then((raw) => {
      if (!raw) return;
      void pairDevice(raw).then((res) => {
        if (!res.ok && res.error) showToast(res.error, "error");
      });
    });
  };

  const allProjectKeys = useMemo(() => model.projectSections.map((s) => s.key), [model.projectSections]);
  const filterActiveCount = deviceFilters.length + engineFilters.length + projectFilters.length + (runningOnly ? 1 : 0);

  const renderItem = ({ item }: { item: FeedItem }) => {
    if (item.kind === "pinned_header") {
      return (
        <View style={[styles.orcaHeader, { borderBottomColor: tokens.border }]}>
          <Pressable onPress={togglePinnedBots} style={styles.orcaHeaderLeft}>
            {item.collapsed ? (
              <ChevronRight size={14} color={tokens.textSecondary} />
            ) : (
              <ChevronDown size={14} color={tokens.textSecondary} />
            )}
            <Text style={[styles.sectionHeaderText, { color: tokens.textSecondary }]}>
              {copy.workbench.rooms.pinnedBotsTag}
            </Text>
            <BrandMonoText weight="medium" style={[styles.countChipText, { color: tokens.textSecondary }]}>
              {String(item.total)}
            </BrandMonoText>
            {item.pending > 0 ? (
              <View style={[styles.pendingMiniDot, { backgroundColor: tokens.statusWaiting }]} />
            ) : null}
          </Pressable>
          <View style={styles.orcaActions}>
            <Pressable
              onPress={() => {
                setEditingFolder(null);
                setBotFolderOpen(true);
              }}
              hitSlop={6}
              accessibilityLabel={copy.workbench.rooms.botFolderNew}
              style={styles.iconActionBtn}
            >
              <FolderPlus size={15} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
            <Pressable
              onPress={() => setBotImportOpen(true)}
              hitSlop={6}
              accessibilityLabel={copy.workbench.rooms.botImportBtn}
              style={styles.iconActionBtn}
            >
              <Download size={15} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
            <Pressable
              onPress={() => {
                setBotCreateTemplate(null);
                setBotCreateOpen(true);
              }}
              hitSlop={6}
              accessibilityLabel={copy.workbench.rooms.botCreate}
              style={styles.iconActionBtn}
            >
              <Plus size={16} color={tokens.accentText} strokeWidth={2} />
            </Pressable>
          </View>
        </View>
      );
    }

    if (item.kind === "bot_folder") {
      return (
        <View style={styles.folderRow}>
          <Pressable onPress={() => toggleBotFolder(item.folder.id)} style={styles.folderMain}>
            {item.folder.collapsed ? (
              <ChevronRight size={13} color={tokens.textSecondary} />
            ) : (
              <ChevronDown size={13} color={tokens.textSecondary} />
            )}
            <Folder size={13} color={tokens.textSecondary} />
            <Text style={[styles.folderText, { color: tokens.textSecondary }]} numberOfLines={1}>
              {item.folder.name}
            </Text>
            <BrandMonoText weight="medium" style={[styles.countChipText, { color: tokens.textSecondary }]}>
              {String(item.folder.totalCount)}
            </BrandMonoText>
          </Pressable>
          <Pressable
            onPress={() => {
              setEditingFolder(item.folder.folder);
              setBotFolderOpen(true);
            }}
            hitSlop={6}
            style={styles.iconActionBtn}
          >
            <MoreHorizontal size={14} color={tokens.textSecondary} />
          </Pressable>
        </View>
      );
    }

    if (item.kind === "bot_row") {
      const { botRow, indented } = item;
      const relTime = formatRelativeCompact(botRow.lastActiveAt, nowMs, copy.time.justNow);
      return (
        <Pressable
          onPress={() => void openBotChat(botRow.bot)}
          style={[
            styles.botRow,
            indented ? styles.indented : null,
            botRow.selected ? { backgroundColor: tokens.bgSecondary } : null,
          ]}
        >
          {botRow.selected ? <View style={[styles.selectedRail, { backgroundColor: tokens.accent }]} /> : null}
          <Pressable
            onPress={(e) => {
              e.stopPropagation();
              setProfileBotId(botRow.bot.botId);
            }}
            accessibilityLabel={copy.workbench.rooms.botProfileTitle}
            hitSlop={4}
          >
            <BotAvatar
              avatar={botRow.bot.avatar}
              seedName={botRow.name}
              state={botRow.state}
              size={24}
              tokens={tokens}
              auth={botAuth}
            />
          </Pressable>
          <View style={styles.rowBody}>
            <View style={styles.rowTopLine}>
              <Pin size={12} color={tokens.accentText} />
              <Text style={[styles.rowTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
                {botRow.name}
              </Text>
              <EngineBrandIcon engine={botRow.engine} size={13} monoColor={tokens.textSecondary} />
              <Text style={[styles.subtleTag, { color: tokens.textSecondary }]} numberOfLines={1}>
                {(copy.engines as Record<string, string>)[botRow.engine] || botRow.engine}
              </Text>
            </View>
          </View>
          {botRow.isPending ? <View style={[styles.pendingMiniDot, { backgroundColor: tokens.statusWaiting }]} /> : null}
          {relTime ? (
            !/[^\x00-\x7F]/.test(relTime) ? (
              <BrandMonoText weight="medium" style={[styles.timeText, { color: tokens.textSecondary }]}>
                {relTime}
              </BrandMonoText>
            ) : (
              <Text style={[styles.timeText, { color: tokens.textSecondary }]}>{relTime}</Text>
            )
          ) : null}
        </Pressable>
      );
    }

    if (item.kind === "section_header") {
      return (
        <View style={[styles.orcaHeader, { borderBottomColor: tokens.border }]}>
          <Text style={[styles.sectionHeaderText, { color: tokens.textSecondary }]}>{item.label}</Text>
          <BrandMonoText weight="medium" style={[styles.countChipText, { color: tokens.textSecondary }]}>
            {String(item.count)}
          </BrandMonoText>
        </View>
      );
    }

    if (item.kind === "shared_bot") {
      return (
        <Pressable
          onPress={() => void openSharedBotChat(item.contact)}
          style={styles.botRow}
        >
          <BotAvatar
            avatar={item.contact.avatar}
            seedName={item.contact.name || item.contact.contactId}
            size={24}
            showStateDot={false}
            tokens={tokens}
            auth={botAuth}
          />
          <View style={styles.rowBody}>
            <Text style={[styles.rowTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
              {item.contact.name || item.contact.remoteBotId}
            </Text>
            <Text style={[styles.metaText, { color: tokens.textSecondary }]} numberOfLines={1}>
              {item.contact.sourceHost || item.contact.endpointOrigin || ""}
            </Text>
          </View>
        </Pressable>
      );
    }

    if (item.kind === "project_header") {
      return (
        <View style={[styles.projectHeader, { borderTopColor: tokens.border }]}>
          <Pressable
            onPress={() => {
              if (!item.isPinned) toggleProjectGroup(item.groupKey);
            }}
            style={styles.projectHeaderMain}
          >
            {item.isPinned ? (
              <Pin size={13} color={tokens.accentText} />
            ) : item.isOpen ? (
              <ChevronDown size={14} color={tokens.textSecondary} />
            ) : (
              <ChevronRight size={14} color={tokens.textSecondary} />
            )}
            {!item.isPinned ? <Folder size={13} color={tokens.textSecondary} /> : null}
            <Text
              style={[styles.projectTitle, { color: item.isPinned ? tokens.accentText : tokens.textPrimary }]}
              numberOfLines={1}
            >
              {item.title}
            </Text>
            {item.isCrossDevice ? (
              <DeviceOsIcon
                device={
                  item.group.sourceDevicePlatform ||
                  item.group.sourceDeviceName ||
                  item.group.sourceDeviceId ||
                  item.group.sourceDeviceType
                }
                size={13}
                color={tokens.textSecondary}
              />
            ) : null}
            {item.runningCount > 0 ? (
              <View style={styles.dotCount}>
                <View style={[styles.miniDot, { backgroundColor: tokens.statusRunning }]} />
                <BrandMonoText weight="semibold" style={[styles.dotCountText, { color: tokens.statusRunning }]}>
                  {String(item.runningCount)}
                </BrandMonoText>
              </View>
            ) : null}
            {item.waitingCount > 0 ? (
              <View style={styles.dotCount}>
                <View style={[styles.miniDot, { backgroundColor: tokens.statusWaiting }]} />
                <BrandMonoText weight="semibold" style={[styles.dotCountText, { color: tokens.statusWaiting }]}>
                  {String(item.waitingCount)}
                </BrandMonoText>
              </View>
            ) : null}
            {item.pinnedCount > 0 && !item.isPinned ? (
              <Pin size={12} color={tokens.accentText} />
            ) : null}
          </Pressable>
          <View style={styles.projectHeaderRight}>
            {!item.isPinned ? (
              <Pressable
                onPress={() => openQuickCreate(item.cwdPath)}
                hitSlop={6}
                accessibilityLabel={copy.workbench.newInProject}
                style={styles.iconActionBtn}
              >
                <Plus size={15} color={tokens.textSecondary} strokeWidth={1.85} />
              </Pressable>
            ) : null}
            <BrandMonoText weight="medium" style={[styles.countChipText, { color: tokens.textSecondary }]}>
              {String(item.total)}
            </BrandMonoText>
          </View>
        </View>
      );
    }

    if (item.kind === "project_more") {
      return (
        <Pressable
          onPress={() => {
            setProjectItemWindow((prev) => {
              const next = new Map(prev);
              next.set(item.groupKey, (next.get(item.groupKey) || 20) + 25);
              return next;
            });
          }}
          style={styles.moreRow}
        >
          <Text style={[styles.moreText, { color: tokens.accentText }]}>
            {copy.workbench.remainingCount.replace("{n}", String(item.remaining))}
          </Text>
        </Pressable>
      );
    }

    if (item.kind === "empty") {
      return (
        <View style={styles.emptyBox}>
          <Text style={[styles.metaText, { color: tokens.textSecondary }]}>{item.label}</Text>
        </View>
      );
    }

    const { row } = item;
    const s = row.session;
    const isRunning = s.status === "running";
    const isWaiting = s.status === "waiting" || row.hasPendingQuestion;
    const isError = s.status === "error";
    const linkedBot = row.linkedBotId ? botsById.get(row.linkedBotId) : null;
    const relTime = formatRelativeCompact(s.updatedAt, nowMs, copy.time.justNow);
    const engineLabel = (copy.engines as Record<string, string>)[s.engine] || s.engine;
    const isCrossDevice = Boolean(s.sourceDeviceId && hostDeviceId && s.sourceDeviceId !== hostDeviceId && !s.sourceDeviceIsSelf);
    const rawPreview = String(s.matchSnippet || s.preview || "");
    const cleanPreview = rawPreview ? parseUserMessageSkillReferences(rawPreview).cleanText.replace(/\s+/g, " ").trim() : "";
    const callerSource = (s as unknown as Record<string, unknown>).callerSource || (s as unknown as Record<string, unknown>).source;
    const collabCount = Array.isArray(s.collabNodes) ? s.collabNodes.length : 0;

    return (
      <Pressable
        onPress={() => {
          if (batchMode) toggleBatchItem(row.id);
          else void openSession(row.id, row.deviceId || s.sourceDeviceId);
        }}
        onLongPress={() => {
          if (!batchMode) setMenuSession(s);
        }}
        style={[
          styles.sessionRow,
          row.selected || row.checked ? { backgroundColor: tokens.bgSecondary } : null,
        ]}
      >
        {row.selected ? <View style={[styles.selectedRail, { backgroundColor: tokens.accent }]} /> : null}
        {batchMode ? (
          <View
            style={[
              styles.checkbox,
              {
                borderColor: row.checked ? tokens.accent : tokens.border,
                backgroundColor: row.checked ? tokens.accent : "transparent",
              },
            ]}
          >
            {row.checked ? <Check size={12} color={tokens.accentForeground} strokeWidth={2.5} /> : null}
          </View>
        ) : (
          <View style={styles.leadIconWrap}>
            {linkedBot ? (
              <BotAvatar
                avatar={linkedBot.avatar}
                seedName={linkedBot.name || linkedBot.botId}
                size={18}
                showStateDot={false}
                tokens={tokens}
                auth={botAuth}
              />
            ) : (
              <EngineBrandIcon engine={s.engine} size={18} monoColor={tokens.textSecondary} />
            )}
            {isRunning ? (
              <View style={styles.spinnerBadge}>
                <RunningSpinnerArc size={11} color={tokens.accent} />
              </View>
            ) : null}
          </View>
        )}

        <View style={styles.rowBody}>
          <View style={styles.rowTopLine}>
            {row.pinScope ? <Pin size={12} color={tokens.accentText} /> : null}
            <Text style={[styles.rowTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
              {s.title || copy.session.untitled}
            </Text>
            {(s.queuedCount || 0) > 0 ? (
              <BrandMonoText weight="bold" style={[styles.queueBadge, { color: tokens.accentText }]}>
                {`+${s.queuedCount}`}
              </BrandMonoText>
            ) : null}
            {isWaiting ? (
              <HelpCircle size={13} color={tokens.statusWaiting} strokeWidth={2} />
            ) : null}
            {isError ? <View style={[styles.pendingMiniDot, { backgroundColor: tokens.statusError }]} /> : null}
            {relTime ? (
              !/[^\x00-\x7F]/.test(relTime) ? (
                <BrandMonoText weight="medium" style={[styles.timeText, { color: tokens.textSecondary }]}>
                  {relTime}
                </BrandMonoText>
              ) : (
                <Text style={[styles.timeText, { color: tokens.textSecondary }]}>{relTime}</Text>
              )
            ) : null}
            {!batchMode ? (
              <Pressable
                onPress={(e) => {
                  e.stopPropagation();
                  setMenuSession(s);
                }}
                hitSlop={8}
                accessibilityLabel={copy.session.moreActions}
                style={styles.rowMoreBtn}
              >
                <MoreHorizontal size={15} color={tokens.textSecondary} />
              </Pressable>
            ) : null}
          </View>

          <View style={styles.rowMetaLine}>
            <Text style={[styles.metaEngine, { color: tokens.textSecondary }]} numberOfLines={1}>
              {engineLabel}
            </Text>
            {isCrossDevice ? (
              <View style={styles.inlineMetaChip}>
                <DeviceOsIcon
                  device={s.sourceDevicePlatform || s.sourceDeviceName || s.sourceDeviceId || s.sourceDeviceType}
                  size={12}
                  color={tokens.textSecondary}
                />
                <Text style={[styles.metaText, { color: tokens.textSecondary }]} numberOfLines={1}>
                  {s.sourceDeviceName || ""}
                </Text>
              </View>
            ) : null}
            {s.worktreeName ? (
              <View style={styles.inlineMetaChip}>
                <GitBranch size={12} color={tokens.textSecondary} />
                <BrandMonoText weight="medium" style={[styles.metaText, { color: tokens.textSecondary }]} numberOfLines={1}>
                  {s.worktreeName}
                </BrandMonoText>
              </View>
            ) : null}
            {callerSource ? <CallerSourceIcon source={callerSource} size={13} color={tokens.textSecondary} /> : null}
            {collabCount > 0 ? (
              <BrandMonoText weight="semibold" style={[styles.collabBadge, { color: tokens.accentText }]}>
                {`\u21B3 ${collabCount}`}
              </BrandMonoText>
            ) : null}
            {cleanPreview ? (
              <Text style={[styles.metaPreview, { color: tokens.textSecondary }]} numberOfLines={1}>
                {`\u00B7 ${cleanPreview}`}
              </Text>
            ) : null}
          </View>
        </View>
      </Pressable>
    );
  };

  return (
    <View style={[styles.root, { backgroundColor: tokens.bgApp }]}>
      {/* B3: 1:1 topbar with Logo + BrandMonoText on left, gold + quick-add on right */}
      <View style={[styles.topbar, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
        <View style={styles.brandRow}>
          <LocalMcpLogo size={22} />
          <BrandMonoText weight="bold" style={[styles.brandText, { color: tokens.textPrimary }]}>
            LocalMCP
          </BrandMonoText>
        </View>
        <View style={styles.topbarRight}>
          {batchMode ? (
            <Pressable
              onPress={() => {
                setBatchMode(false);
                setSelectedBatchIds(new Set());
              }}
              style={styles.textBtn}
            >
              <Text style={[styles.actionLink, { color: tokens.accentText }]}>{copy.session.batchDone}</Text>
            </Pressable>
          ) : (
            <Pressable
              onPress={() => setPlusMenuOpen(true)}
              hitSlop={8}
              accessibilityLabel={copy.workbench.rooms.quickAddTitle}
              style={styles.goldPlusBtn}
            >
              <Plus size={21} color={tokens.accentText} strokeWidth={2.2} />
            </Pressable>
          )}
        </View>
      </View>

      {/* B1/B4: Compact search row + borderless funnel filter & overflow icons */}
      <View style={[styles.searchRow, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
        <View style={[styles.searchBox, { backgroundColor: tokens.bgSecondary }]}>
          <Search size={15} color={tokens.textSecondary} />
          <TextInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder={copy.nav.searchPlaceholder}
            placeholderTextColor={tokens.textSecondary}
            style={[styles.searchInput, { color: tokens.textPrimary }]}
          />
          {searchQuery ? (
            <Pressable onPress={() => setSearchQuery("")} hitSlop={8} accessibilityLabel={copy.nav.clearSearch}>
              <X size={15} color={tokens.textSecondary} />
            </Pressable>
          ) : null}
        </View>
        <Pressable
          onPress={() => setFilterOpen(true)}
          hitSlop={6}
          accessibilityLabel={copy.workbench.filterToggleLabel}
          style={styles.searchIconBtn}
        >
          <Filter
            size={18}
            color={filterActiveCount > 0 ? tokens.accentText : tokens.textSecondary}
            strokeWidth={1.85}
          />
          {deviceFilters.length > 0 ? (
            <View style={[styles.filterBadge, { backgroundColor: tokens.accent }]}>
              <BrandMonoText weight="bold" style={[styles.filterBadgeText, { color: tokens.accentForeground }]}>
                {String(deviceFilters.length)}
              </BrandMonoText>
            </View>
          ) : filterActiveCount > 0 ? (
            <View style={[styles.filterDot, { backgroundColor: tokens.accent }]} />
          ) : null}
        </Pressable>
        <Pressable
          onPress={() => setSearchMenuOpen(true)}
          hitSlop={6}
          accessibilityLabel={copy.workbench.moreMenuLabel}
          style={styles.searchIconBtn}
        >
          <MoreHorizontal size={19} color={tokens.textSecondary} strokeWidth={1.85} />
        </Pressable>
      </View>

      {/* B2: Pinned waiting/question banner */}
      {model.waitingBanner.visible ? (
        <Pressable
          onPress={() => setQuestionsOpen(true)}
          style={[styles.waitingBanner, { backgroundColor: tokens.accentSoftBg, borderBottomColor: tokens.accentBorder }]}
        >
          <View style={[styles.miniDot, { backgroundColor: tokens.statusWaiting }]} />
          <Text style={[styles.waitingText, { color: tokens.textPrimary }]} numberOfLines={1}>
            {`${copy.session.waitingUserInput} · ${model.waitingBanner.count}`}
          </Text>
          <ChevronRight size={15} color={tokens.accentText} />
        </Pressable>
      ) : null}

      {/* Archived mode banner */}
      {showArchived ? (
        <Pressable
          onPress={() => setShowArchived(false)}
          style={[styles.waitingBanner, { backgroundColor: tokens.bgSecondary, borderBottomColor: tokens.border }]}
        >
          <Archive size={14} color={tokens.accentText} />
          <Text style={[styles.waitingText, { color: tokens.textPrimary }]}>{copy.session.archivedHeader}</Text>
          <Text style={[styles.actionLink, { color: tokens.accentText }]}>{copy.session.archivedBack}</Text>
        </Pressable>
      ) : null}

      {/* B11: Skeleton during initial boot */}
      {loadingBoot && sessions.length === 0 ? (
        <SessionListSkeleton tokens={tokens} />
      ) : (
        <FlashList
          data={feedItems}
          keyExtractor={(it) => it.key}
          renderItem={renderItem}
          onScrollBeginDrag={() => {
            if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
            setScrollFrozen(true);
          }}
          onScrollEndDrag={() => {
            if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
            scrollTimerRef.current = setTimeout(() => setScrollFrozen(false), 320);
          }}
          onMomentumScrollEnd={() => {
            if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
            scrollTimerRef.current = setTimeout(() => setScrollFrozen(false), 180);
          }}
          refreshControl={
            <RefreshControl
              refreshing={loadingBoot}
              onRefresh={() => void refreshAll(true)}
              tintColor={tokens.accent}
              colors={[tokens.accent]}
            />
          }
          contentContainerStyle={styles.listContent}
        />
      )}

      {/* B9: Batch management bottom bar */}
      {batchMode ? (
        <View style={[styles.batchBar, { backgroundColor: tokens.bgPanel, borderTopColor: tokens.border }]}>
          <Text style={[styles.batchCount, { color: tokens.textPrimary }]}>
            {copy.session.batchSelectedCount.replace("{count}", String(selectedBatchIds.size))}
          </Text>
          <View style={styles.batchActions}>
            <Pressable
              onPress={() => setSelectedBatchIds(new Set(visibleSessionIds))}
              style={styles.batchBtn}
            >
              <Text style={[styles.actionLink, { color: tokens.accentText }]}>{copy.session.batchSelectAll}</Text>
            </Pressable>
            <Pressable onPress={() => setSelectedBatchIds(new Set())} style={styles.batchBtn}>
              <Text style={[styles.actionLink, { color: tokens.textSecondary }]}>{copy.session.batchClearSel}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copy.session.batchCopyLinks}
              disabled={selectedBatchIds.size === 0}
              onPress={() => {
                const lines = [...selectedBatchIds].map((id) =>
                  creds.origin ? `${creds.origin.replace(/\/+$/, "")}/remote/chat?session=${encodeURIComponent(id)}` : id
                );
                void LmcpBridge.copyToClipboard(lines.join("\n"));
                showToast(
                  copy.session.batchCopiedToast.replace("{count}", String(selectedBatchIds.size)),
                  "ok"
                );
              }}
              style={styles.batchIconBtn}
            >
              <Copy size={16} color={selectedBatchIds.size > 0 ? tokens.textPrimary : tokens.textSecondary} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copy.session.batchHide}
              disabled={selectedBatchIds.size === 0}
              onPress={() => {
                setHiddenIds((prev) => new Set([...prev, ...selectedBatchIds]));
                setSelectedBatchIds(new Set());
                setBatchMode(false);
                showToast(
                  copy.session.batchHiddenToast.replace("{count}", String(selectedBatchIds.size)),
                  "ok"
                );
              }}
              style={styles.batchIconBtn}
            >
              <EyeOff size={16} color={selectedBatchIds.size > 0 ? tokens.statusWaiting : tokens.textSecondary} />
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* B3: Topbar + AnchoredPopover */}
      <AnchoredPopover
        visible={plusMenuOpen}
        onClose={() => setPlusMenuOpen(false)}
        tokens={tokens}
        anchor={{ top: 48, right: 10, minWidth: 208 }}
      >
        <Pressable
          onPress={() => {
            setPlusMenuOpen(false);
            openQuickCreate("");
          }}
          style={styles.popRow}
        >
          <Plus size={15} color={tokens.accentText} />
          <Text style={[styles.popText, { color: tokens.textPrimary }]}>{copy.workbench.rooms.quickNewDirect}</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setPlusMenuOpen(false);
            handleScanQr();
          }}
          style={styles.popRow}
        >
          <QrCode size={15} color={tokens.textPrimary} />
          <Text style={[styles.popText, { color: tokens.textPrimary }]}>{copy.workbench.rooms.quickScanDevice}</Text>
        </Pressable>
        <View style={[styles.popDivider, { backgroundColor: tokens.border }]} />
        <Pressable
          onPress={() => {
            setPlusMenuOpen(false);
            setTemplatesOpen(true);
          }}
          style={styles.popRow}
        >
          <Layers size={15} color={tokens.textPrimary} />
          <Text style={[styles.popText, { color: tokens.textPrimary }]}>{copy.workbench.rooms.templatesTitle}</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setPlusMenuOpen(false);
            setBatchMode(true);
          }}
          style={styles.popRow}
        >
          <Check size={15} color={tokens.textPrimary} />
          <Text style={[styles.popText, { color: tokens.textPrimary }]}>{copy.workbench.rooms.quickBatchManage}</Text>
        </Pressable>
      </AnchoredPopover>

      {/* B4: Search row ... AnchoredPopover */}
      <AnchoredPopover
        visible={searchMenuOpen}
        onClose={() => setSearchMenuOpen(false)}
        tokens={tokens}
        anchor={{ top: 96, right: 10, minWidth: 208 }}
      >
        <Pressable
          onPress={() => {
            setSearchMenuOpen(false);
            void refreshAll(true);
          }}
          style={styles.popRow}
        >
          <RefreshCw size={15} color={tokens.textPrimary} />
          <Text style={[styles.popText, { color: tokens.textPrimary }]}>{copy.nav.refresh}</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setSearchMenuOpen(false);
            toggleListRefreshPaused();
          }}
          style={styles.popRow}
        >
          {listRefreshPaused ? <Play size={15} color={tokens.accentText} /> : <Pause size={15} color={tokens.textPrimary} />}
          <Text style={[styles.popText, { color: tokens.textPrimary }]}>
            {listRefreshPaused ? copy.session.resumeRefresh : copy.session.pauseRefresh}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setSearchMenuOpen(false);
            setTemplatesOpen(true);
          }}
          style={styles.popRow}
        >
          <Layers size={15} color={tokens.textPrimary} />
          <Text style={[styles.popText, { color: tokens.textPrimary }]}>{copy.workbench.rooms.templatesTitle}</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setSearchMenuOpen(false);
            setBatchMode(true);
          }}
          style={styles.popRow}
        >
          <Check size={15} color={tokens.textPrimary} />
          <Text style={[styles.popText, { color: tokens.textPrimary }]}>{copy.session.batchSelect}</Text>
        </Pressable>
        {hiddenIds.size > 0 ? (
          <Pressable
            onPress={() => {
              setSearchMenuOpen(false);
              setHiddenIds(new Set());
              showToast(copy.session.batchRestoredToast, "ok");
            }}
            style={styles.popRow}
          >
            <RotateCcw size={15} color={tokens.accentText} />
            <Text style={[styles.popText, { color: tokens.textPrimary }]}>{copy.session.batchUnhideAll}</Text>
          </Pressable>
        ) : null}
      </AnchoredPopover>

      {/* Sheets */}
      <CreateSessionSheet
        visible={createOpen}
        onClose={() => setCreateOpen(false)}
        initialCwd={createInitialCwd}
        tokens={tokens}
        copy={copy}
        engines={engines}
        projects={projects}
        allowedRoots={allowedRoots}
        tempSessionsRoot={tempSessionsRoot}
        onCreate={createNewSession}
        showToast={showToast}
      />

      <FunnelFilterSheet
        visible={filterOpen}
        onClose={() => setFilterOpen(false)}
        tokens={tokens}
        copy={copy}
        devices={devices}
        activeDeviceId={activeDevice?.deviceId || hostDeviceId}
        deviceFilters={deviceFilters}
        onToggleDevice={(id) => toggleInArray(setDeviceFilters, id)}
        onClearDevices={() => setDeviceFilters([])}
        onAddDevice={() => setActiveTab("connect")}
        engineIds={model.engineFilterIds}
        engineCounts={stats?.engineCounts || {}}
        engineFilters={engineFilters}
        onToggleEngine={(id) => toggleInArray(setEngineFilters, id)}
        onClearEngines={() => setEngineFilters([])}
        projectGroups={stats?.projectGroups || []}
        projectFilters={projectFilters}
        onToggleProject={(k) => toggleInArray(setProjectFilters, k)}
        onClearProjects={() => setProjectFilters([])}
        runningOnly={runningOnly}
        onToggleRunningOnly={setRunningOnly}
        sessionView={sessionView}
        onChangeView={setSessionView}
        showArchived={showArchived}
        onToggleArchived={setShowArchived}
        archivedCount={model.archivedCount}
        onCollapseAll={() => setAllProjectGroupsOpen(false, allProjectKeys)}
        onExpandAll={() => setAllProjectGroupsOpen(true, allProjectKeys)}
      />

      <PendingQuestionsSheet
        visible={questionsOpen}
        onClose={() => setQuestionsOpen(false)}
        tokens={tokens}
        copy={copy}
        pendingQuestions={pendingQuestions}
        waitingSessions={model.waitingBanner.sessions}
        onAnswer={answerQuestion}
        onDismiss={dismissQuestion}
        onRespondPermission={respondSessionPermission}
        onReplySessionQuestion={replySessionPendingQuestion}
        onOpenSession={(sid, did) => void openSession(sid, did)}
      />

      <SessionActionSheet
        visible={Boolean(menuSession)}
        onClose={() => setMenuSession(null)}
        session={menuSession}
        origin={creds.origin}
        tokens={tokens}
        copy={copy}
        onPin={(sid, scope) => void pinSession(sid, scope, menuSession?.sourceDeviceId)}
        onRename={(s) => setRenameTarget(s)}
        onShare={(s) => setShareTarget(s)}
        onStop={(sid) => void stopSessionById(sid, menuSession?.sourceDeviceId)}
        onArchive={(sid, archived) => void archiveSession(sid, archived, menuSession?.sourceDeviceId)}
        showToast={showToast}
      />

      <RenameSessionSheet
        visible={Boolean(renameTarget)}
        onClose={() => setRenameTarget(null)}
        session={renameTarget}
        tokens={tokens}
        copy={copy}
        onRename={(sid, title) => renameSession(sid, title, renameTarget?.sourceDeviceId)}
      />

      <ShareSessionSheet
        visible={Boolean(shareTarget)}
        onClose={() => setShareTarget(null)}
        session={shareTarget}
        origin={(shareTarget ? getCredentialsForDevice(shareTarget.sourceDeviceId) : creds).origin}
        auth={shareTarget ? getCredentialsForDevice(shareTarget.sourceDeviceId) : botAuth}
        tokens={tokens}
        copy={copy}
        listShares={listSessionShares}
        createShare={createSessionShare}
        refreshShare={refreshSessionShare}
        revokeShare={revokeSessionShare}
        showToast={showToast}
      />

      <BotTemplatesSheet
        visible={templatesOpen}
        onClose={() => setTemplatesOpen(false)}
        tokens={tokens}
        copy={copy}
        fetchTemplates={fetchBotTemplates}
        onSelectTemplate={(tpl) => {
          setTemplatesOpen(false);
          setBotCreateTemplate(tpl);
          setBotCreateOpen(true);
        }}
      />

      <BotCreateSheet
        visible={botCreateOpen}
        onClose={() => setBotCreateOpen(false)}
        tokens={tokens}
        copy={copy}
        engines={engines}
        folders={botFolders}
        initialTemplate={botCreateTemplate}
        onCreate={createLocalBot}
        showToast={showToast}
      />

      <BotFolderSheet
        visible={botFolderOpen}
        onClose={() => setBotFolderOpen(false)}
        tokens={tokens}
        copy={copy}
        editingFolder={editingFolder}
        onCreate={createBotFolder}
        onUpdate={updateBotFolder}
        onDelete={deleteBotFolder}
      />

      <BotImportSheet
        visible={botImportOpen}
        onClose={() => setBotImportOpen(false)}
        tokens={tokens}
        copy={copy}
        fetchSources={fetchBotImportSources}
        applyImport={applyBotImport}
        showToast={showToast}
      />

      <BotProfileSheet
        visible={Boolean(profileBot)}
        onClose={() => setProfileBotId("")}
        bot={profileBot}
        auth={botAuth}
        tokens={tokens}
        copy={copy}
        folders={botFolders}
        fetchProfile={fetchBotProfile}
        onUpdate={updateLocalBot}
        onSaveDocument={saveBotDocument}
        onDelete={deleteBot}
        onOpenChat={(b) => void openBotChat(b)}
        showToast={showToast}
      />

      {/* B12: Auto-open share intake target picker when on home */}
      <ShareIntakePickerSheet
        intake={!selectedSessionId && !createOpen ? pendingShareIntake : null}
        onDismiss={() => void consumePendingShareIntake()}
        tokens={tokens}
        copy={copy}
        sessions={sessions}
        bots={bots}
        auth={botAuth}
        onPickNewSession={() => {
          openQuickCreate("");
        }}
        onPickSession={(s) => {
          void openSession(s.id, s.sourceDeviceId);
        }}
        onPickBot={(b) => {
          void openBotChat(b);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  topbar: {
    height: 46,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  brandRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  brandText: {
    fontSize: 16,
    letterSpacing: 0.4,
  },
  topbarRight: {
    flexDirection: "row",
    alignItems: "center",
  },
  goldPlusBtn: {
    width: 34,
    height: 34,
    alignItems: "center",
    justifyContent: "center",
  },
  textBtn: {
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchBox: {
    flex: 1,
    height: 34,
    borderRadius: 3,
    paddingHorizontal: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  searchInput: {
    flex: 1,
    fontSize: DESIGN_METRICS.minFontSizePx,
    padding: 0,
  },
  searchIconBtn: {
    width: 32,
    height: 34,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  filterDot: {
    position: "absolute",
    top: 6,
    right: 5,
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  filterBadge: {
    position: "absolute",
    top: 2,
    right: 0,
    minWidth: 16,
    height: 16,
    paddingHorizontal: 3,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  filterBadgeText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    lineHeight: 15,
  },
  waitingBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  waitingText: {
    flex: 1,
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  listContent: {
    paddingBottom: 16,
  },
  orcaHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  orcaHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flex: 1,
    minWidth: 0,
  },
  orcaActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  iconActionBtn: {
    width: 28,
    height: 26,
    alignItems: "center",
    justifyContent: "center",
  },
  sectionHeaderText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
    letterSpacing: 0.3,
  },
  countChipText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  folderRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 18,
    paddingRight: 8,
    paddingVertical: 5,
  },
  folderMain: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  folderText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "500",
    flexShrink: 1,
  },
  botRow: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  indented: {
    paddingLeft: 28,
  },
  selectedRail: {
    position: "absolute",
    left: 0,
    top: 6,
    bottom: 6,
    width: 2,
    borderRadius: 1,
  },
  projectHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingTop: 9,
    paddingBottom: 5,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  projectHeaderMain: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  projectHeaderRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  projectTitle: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
    flexShrink: 1,
  },
  dotCount: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  miniDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  dotCountText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  pendingMiniDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
  sessionRow: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    marginHorizontal: 4,
    borderRadius: 3,
  },
  checkbox: {
    width: 18,
    height: 18,
    borderWidth: 1.5,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  leadIconWrap: {
    width: 22,
    height: 22,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  spinnerBadge: {
    position: "absolute",
    right: -3,
    bottom: -2,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  rowTopLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  rowTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 14,
    fontWeight: "600",
  },
  subtleTag: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  queueBadge: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  timeText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  rowMoreBtn: {
    paddingLeft: 2,
    paddingVertical: 2,
  },
  rowMetaLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  metaEngine: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    flexShrink: 0,
  },
  inlineMetaChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
  },
  metaText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  collabBadge: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    flexShrink: 0,
  },
  metaPreview: {
    flex: 1,
    minWidth: 0,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  moreRow: {
    paddingHorizontal: 38,
    paddingVertical: 8,
  },
  moreText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  emptyBox: {
    paddingHorizontal: 16,
    paddingVertical: 28,
    alignItems: "center",
  },
  actionLink: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  batchBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  batchCount: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  batchActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  batchBtn: {
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  batchIconBtn: {
    width: 30,
    height: 30,
    alignItems: "center",
    justifyContent: "center",
  },
  popRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  popText: {
    fontSize: 14,
    fontWeight: "500",
  },
  popDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 3,
  },
});
