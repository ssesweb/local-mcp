import React, { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { FlashList } from "@shopify/flash-list";
import {
  ChevronDown,
  ChevronRight,
  Download,
  LayoutTemplate,
  Play,
  Plus,
  Settings,
  Share2,
  Square,
  Trash2,
  UserPlus,
} from "lucide-react-native";
import {
  DESIGN_METRICS,
  formatCleanDeviceName,
  resolveBotAvatarState,
  sortBotsByRecent,
  type BotRecord,
  type EngineCatalogEntry,
  type SharedBotContact,
} from "@localmcp/client-core";
import { AnchoredPopover } from "../components/AnchoredPopover";
import { BotAvatarCard } from "../components/BotAvatarCard";
import { BottomSheet } from "../components/BottomSheet";
import { BotShareSheet } from "../components/chat/ChatSheets";
import {
  ExternalBotEnrollSheet,
  ExternalContactInviteSheet,
} from "../components/contacts/ExternalBotSheets";
import { EngineBrandIcon } from "../components/EngineBrandIcon";
import {
  BotCreateSheet,
  BotImportSheet,
  BotProfileSheet,
  BotTemplatesSheet,
} from "../components/messages/BotSheets";
import { useAppStore, type BotTemplateItem, type PeerDeviceEntry } from "../state/AppStore";

type ContactItem =
  | {
      readonly key: string;
      readonly kind: "section";
      readonly label: string;
      readonly countText: string;
      readonly actionKind?: "bots" | "shared" | "external";
    }
  | { readonly key: string; readonly kind: "invite-cta" }
  | { readonly key: string; readonly kind: "bot"; readonly bot: BotRecord }
  | { readonly key: string; readonly kind: "shared"; readonly contact: SharedBotContact }
  | { readonly key: string; readonly kind: "peer-contact"; readonly peer: PeerDeviceEntry }
  | { readonly key: string; readonly kind: "engine-ready"; readonly eng: EngineCatalogEntry }
  | { readonly key: string; readonly kind: "engine-stopped"; readonly eng: EngineCatalogEntry }
  | { readonly key: string; readonly kind: "uninstalled-toggle"; readonly count: number }
  | { readonly key: string; readonly kind: "engine-uninstalled"; readonly eng: EngineCatalogEntry }
  | { readonly key: string; readonly kind: "empty"; readonly label: string };

export function ContactsScreen() {
  const {
    copy,
    tokens,
    bots,
    botFolders,
    sharedBotContacts,
    peerDevices,
    engines,
    projects,
    capabilities,
    openBotChat,
    openSharedBotChat,
    createNewSession,
    launchEngine,
    stopEngine,
    previewSharedBot,
    addSharedBot,
    createLocalBot,
    fetchBotTemplates,
    fetchBotProfile,
    updateLocalBot,
    saveBotDocument,
    deleteBot,
    fetchBotImportSources,
    applyBotImport,
    pickAndUploadBotAvatar,
    fetchExternalBotCapabilities,
    enrollExternalBot,
    listBotShares,
    createBotShare,
    revokeBotShare,
    refreshPeers,
    createPeerInvite,
    joinPeerInvite,
    removePeerDevice,
    pendingDeepLinkBotShare,
    consumePendingDeepLinkBotShare,
    getActiveCredentials,
    showToast,
  } = useAppStore();

  const rooms = copy.workbench.rooms;
  const creds = getActiveCredentials();

  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [addSharedOpen, setAddSharedOpen] = useState(false);
  const [shareInput, setShareInput] = useState("");
  const [originInput, setOriginInput] = useState("");
  const [noteInput, setNoteInput] = useState("");
  const [previewInfo, setPreviewInfo] = useState("");
  const [busy, setBusy] = useState(false);

  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createTemplate, setCreateTemplate] = useState<BotTemplateItem | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [enrollOpen, setEnrollOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteMode, setInviteMode] = useState<"invite" | "join">("invite");
  const [profileBotId, setProfileBotId] = useState("");
  const [shareBotId, setShareBotId] = useState("");
  const [uninstalledOpen, setUninstalledOpen] = useState(false);
  const [launchingSet, setLaunchingSet] = useState<Set<string>>(() => new Set());
  const [stoppingSet, setStoppingSet] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    void refreshPeers();
  }, [refreshPeers]);

  useEffect(() => {
    if (!pendingDeepLinkBotShare) return;
    const raw = consumePendingDeepLinkBotShare();
    if (raw) {
      setShareInput(raw);
      setAddSharedOpen(true);
    }
  }, [pendingDeepLinkBotShare, consumePendingDeepLinkBotShare]);

  const profileBot = useMemo(
    () => (profileBotId ? bots.find((b) => b.botId === profileBotId) ?? null : null),
    [bots, profileBotId]
  );

  const externalContacts = useMemo(
    () => peerDevices.filter((d) => d.contactType === "contact"),
    [peerDevices]
  );

  const { readyEngines, stoppedEngines, uninstalledEngines } = useMemo(() => {
    const ready: EngineCatalogEntry[] = [];
    const stopped: EngineCatalogEntry[] = [];
    const uninstalled: EngineCatalogEntry[] = [];
    for (const eng of engines) {
      if (eng.available) ready.push(eng);
      else if (eng.installed) stopped.push(eng);
      else uninstalled.push(eng);
    }
    return { readyEngines: ready, stoppedEngines: stopped, uninstalledEngines: uninstalled };
  }, [engines]);

  const items = useMemo<ContactItem[]>(() => {
    const out: ContactItem[] = [];
    const sortedBots = sortBotsByRecent(bots);

    out.push({
      key: "sec_bots",
      kind: "section",
      label: rooms.contactsMyBotsTag,
      countText: String(sortedBots.length),
      actionKind: "bots",
    });
    if (sortedBots.length === 0) {
      out.push({ key: "e_bots", kind: "empty", label: copy.session.emptyTitle });
    } else {
      for (const bot of sortedBots) out.push({ key: `b_${bot.botId}`, kind: "bot", bot });
    }

    out.push({
      key: "sec_shared",
      kind: "section",
      label: rooms.contactsSharedBotsTag,
      countText: String(sharedBotContacts.length),
      actionKind: "shared",
    });
    if (sharedBotContacts.length === 0) {
      out.push({ key: "e_shared", kind: "empty", label: rooms.sharedBotEmptyList });
    } else {
      for (const c of sharedBotContacts) {
        out.push({ key: `s_${c.contactId || c.remoteBotId || c.name || ""}`, kind: "shared", contact: c });
      }
    }

    out.push({
      key: "sec_external",
      kind: "section",
      label: rooms.contactsExternalTag,
      countText: String(externalContacts.length),
      actionKind: "external",
    });
    out.push({ key: "invite_cta", kind: "invite-cta" });
    if (externalContacts.length === 0) {
      out.push({ key: "e_ext", kind: "empty", label: rooms.emptyExternalContacts });
    } else {
      for (const peer of externalContacts) {
        out.push({ key: `ext_${peer.deviceId}`, kind: "peer-contact", peer });
      }
    }

    const activeCount = readyEngines.length + stoppedEngines.length;
    const totalCount = activeCount + uninstalledEngines.length;
    out.push({
      key: "sec_engines",
      kind: "section",
      label: rooms.contactsBotsTag,
      countText: totalCount > activeCount ? `${activeCount} / ${totalCount}` : String(activeCount),
    });
    if (activeCount === 0) {
      out.push({ key: "e_eng", kind: "empty", label: rooms.noInstalledEnginesHint });
    } else {
      for (const eng of readyEngines) out.push({ key: `er_${eng.engine}`, kind: "engine-ready", eng });
      for (const eng of stoppedEngines) out.push({ key: `es_${eng.engine}`, kind: "engine-stopped", eng });
    }
    if (uninstalledEngines.length > 0) {
      out.push({ key: "uninstalled_toggle", kind: "uninstalled-toggle", count: uninstalledEngines.length });
      if (uninstalledOpen) {
        for (const eng of uninstalledEngines) {
          out.push({ key: `eu_${eng.engine}`, kind: "engine-uninstalled", eng });
        }
      }
    }
    return out;
  }, [
    bots,
    sharedBotContacts,
    externalContacts,
    readyEngines,
    stoppedEngines,
    uninstalledEngines,
    uninstalledOpen,
    rooms,
    copy.session.emptyTitle,
  ]);

  const resolveEngineName = (eng: EngineCatalogEntry) => {
    const map = copy.engines as Record<string, string>;
    return map[eng.engine] || eng.label || eng.engine;
  };

  const handleLaunchEngine = async (eng: EngineCatalogEntry) => {
    const id = eng.engine;
    setLaunchingSet((prev) => new Set([...prev, id]));
    const res = await launchEngine(id);
    setLaunchingSet((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    if (res.ok) showToast(copy.desktop.library.statusReady, "ok");
    else showToast(res.error || copy.workbench.errorGeneric, "error");
  };

  const handleStopEngine = async (eng: EngineCatalogEntry) => {
    const id = eng.engine;
    setStoppingSet((prev) => new Set([...prev, id]));
    const res = await stopEngine(id);
    setStoppingSet((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    const label = resolveEngineName(eng);
    if (res.ok) {
      showToast(
        (res.alreadyStopped ? rooms.engineAlreadyStoppedToast : rooms.engineStoppedToast).replace("{engine}", label),
        "ok"
      );
    } else {
      showToast(res.error || rooms.engineStopFailedToast.replace("{engine}", label), "error");
    }
  };

  const handlePreviewShared = async () => {
    if (!shareInput.trim()) return;
    setBusy(true);
    const res = await previewSharedBot(shareInput, originInput);
    setBusy(false);
    if (res && (res.name || res.botName || (res.preview as { name?: string } | undefined)?.name)) {
      setPreviewInfo(String(res.name || res.botName || (res.preview as { name?: string } | undefined)?.name || ""));
    } else {
      setPreviewInfo(String(res?.error || copy.workbench.errorGeneric));
    }
  };

  const handleConfirmAddShared = async () => {
    if (!shareInput.trim()) return;
    setBusy(true);
    const res = await addSharedBot(shareInput, originInput, noteInput);
    setBusy(false);
    if (res.ok) {
      setAddSharedOpen(false);
      setShareInput("");
      setOriginInput("");
      setNoteInput("");
      setPreviewInfo("");
      showToast(rooms.botSaved, "ok");
    } else if (res.error) {
      showToast(res.error, "error");
    }
  };

  return (
    <View style={[styles.root, { backgroundColor: tokens.bgApp }]}>
      <View style={[styles.topBar, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
        <Text style={[styles.title, { color: tokens.textPrimary }]}>{rooms.tabContacts}</Text>
        <View style={styles.topActions}>
          <Pressable
            onPress={() => setTemplatesOpen(true)}
            style={styles.iconBtn}
            accessibilityLabel={rooms.templatesTitle}
          >
            <LayoutTemplate size={18} color={tokens.textPrimary} strokeWidth={1.75} />
          </Pressable>
          <Pressable
            onPress={() => setMoreMenuOpen(true)}
            style={styles.iconBtn}
            accessibilityLabel={rooms.botImportTitle}
          >
            <Download size={18} color={tokens.textPrimary} strokeWidth={1.75} />
          </Pressable>
          <Pressable
            onPress={() => {
              setCreateTemplate(null);
              setCreateOpen(true);
            }}
            style={[styles.goldChipBtn, { backgroundColor: tokens.accent }]}
          >
            <Plus size={14} color={tokens.accentForeground} strokeWidth={2} />
            <Text style={[styles.goldChipText, { color: tokens.accentForeground }]}>{rooms.botCreate}</Text>
          </Pressable>
        </View>
      </View>

      <FlashList
        data={items}
        keyExtractor={(it) => it.key}
        getItemType={(it) => it.kind}
        contentContainerStyle={styles.list}
        renderItem={({ item }) => {
          if (item.kind === "section") {
            return (
              <View style={[styles.sectionHeader, { borderBottomColor: tokens.border, backgroundColor: tokens.bgApp }]}>
                <Text style={[styles.sectionLabel, { color: tokens.textSecondary }]}>
                  {`[ ${item.label} · ${item.countText} ]`}
                </Text>
                {item.actionKind === "bots" ? (
                  <Pressable
                    onPress={() => {
                      setCreateTemplate(null);
                      setCreateOpen(true);
                    }}
                    style={styles.secAction}
                  >
                    <Plus size={13} color={tokens.accentText} />
                    <Text style={[styles.secActionText, { color: tokens.accentText }]}>{rooms.botCreate}</Text>
                  </Pressable>
                ) : item.actionKind === "shared" ? (
                  <Pressable onPress={() => setAddSharedOpen(true)} style={styles.secAction}>
                    <Plus size={13} color={tokens.accentText} />
                    <Text style={[styles.secActionText, { color: tokens.accentText }]}>{rooms.sharedBotAddBtn}</Text>
                  </Pressable>
                ) : item.actionKind === "external" ? (
                  <Pressable
                    onPress={() => {
                      setInviteMode("join");
                      setInviteOpen(true);
                    }}
                    style={styles.secAction}
                  >
                    <Plus size={13} color={tokens.accentText} />
                    <Text style={[styles.secActionText, { color: tokens.accentText }]}>{rooms.addExternalContactBtn}</Text>
                  </Pressable>
                ) : null}
              </View>
            );
          }

          if (item.kind === "invite-cta") {
            return (
              <Pressable
                onPress={() => {
                  setInviteMode("invite");
                  setInviteOpen(true);
                }}
                style={[styles.inviteCta, { backgroundColor: tokens.accentSoftBg, borderBottomColor: tokens.border }]}
              >
                <Share2 size={15} color={tokens.accentText} strokeWidth={1.8} />
                <Text style={[styles.inviteCtaText, { color: tokens.accentText }]}>
                  {rooms.externalContactShareInviteBtn}
                </Text>
                <ChevronRight size={15} color={tokens.accentText} />
              </Pressable>
            );
          }

          if (item.kind === "empty") {
            return (
              <View style={styles.empty}>
                <Text style={[styles.meta, { color: tokens.textSecondary }]}>{item.label}</Text>
              </View>
            );
          }

          if (item.kind === "bot") {
            const b = item.bot;
            const isExt = b.runtimeKind === "external";
            const eng = b.defaultEngine || b.runtime?.engine || "";
            const engName = (copy.engines as Record<string, string>)[eng] || eng;
            const metaText = isExt
              ? b.source || rooms.externalBotExternal
              : b.enabled === false
                ? rooms.botUnavailable
                : engName || rooms.contactsReadyTag;
            return (
              <View style={[styles.card, { borderBottomColor: tokens.border }]}>
                <Pressable onPress={() => setProfileBotId(b.botId)} style={styles.rowMain}>
                  <BotAvatarCard
                    name={b.name || b.botId}
                    botId={b.botId}
                    avatar={b.avatar}
                    state={resolveBotAvatarState(b)}
                    size={34}
                    tokens={tokens}
                    auth={creds}
                  />
                  <View style={styles.body}>
                    <Text style={[styles.name, { color: tokens.textPrimary }]} numberOfLines={1}>
                      {b.name || b.botId}
                    </Text>
                    <View style={styles.engRow}>
                      {!isExt && eng ? <EngineBrandIcon engine={eng} size={13} monoColor={tokens.textSecondary} /> : null}
                      <Text style={[styles.meta, { color: tokens.textSecondary }]} numberOfLines={1}>
                        {metaText}
                      </Text>
                    </View>
                  </View>
                </Pressable>
                <Pressable
                  onPress={() => setProfileBotId(b.botId)}
                  style={styles.iconBtn}
                  accessibilityLabel={rooms.botEdit}
                >
                  <Settings size={15} color={tokens.textSecondary} strokeWidth={1.75} />
                </Pressable>
                <Pressable
                  disabled={b.enabled === false}
                  onPress={() => void openBotChat(b)}
                  style={[styles.goldMiniBtn, { backgroundColor: tokens.accent, opacity: b.enabled === false ? 0.45 : 1 }]}
                >
                  <Text style={[styles.goldMiniText, { color: tokens.accentForeground }]}>{rooms.botChat}</Text>
                </Pressable>
              </View>
            );
          }

          if (item.kind === "shared") {
            const c = item.contact;
            const name = c.name || c.remoteBotId || c.contactId || "";
            return (
              <View style={[styles.card, { borderBottomColor: tokens.border }]}>
                <Pressable onPress={() => void openSharedBotChat(c)} style={styles.rowMain}>
                  <BotAvatarCard name={name} botId={c.contactId || name} avatar={c.avatar} size={34} tokens={tokens} />
                  <View style={styles.body}>
                    <Text style={[styles.name, { color: tokens.textPrimary }]} numberOfLines={1}>
                      {name}
                    </Text>
                    <Text style={[styles.meta, { color: tokens.textSecondary }]} numberOfLines={1}>
                      {`${rooms.sharedBotBadge}${c.sourceHost ? ` · ${c.sourceHost}` : ""}`}
                    </Text>
                  </View>
                </Pressable>
                <Pressable
                  onPress={() => void openSharedBotChat(c)}
                  style={[styles.goldMiniBtn, { backgroundColor: tokens.accent }]}
                >
                  <Text style={[styles.goldMiniText, { color: tokens.accentForeground }]}>{rooms.botChat}</Text>
                </Pressable>
              </View>
            );
          }

          if (item.kind === "peer-contact") {
            const p = item.peer;
            const name = formatCleanDeviceName(p.alias || p.name || p.hostname || p.deviceId, "Agent");
            const online = Boolean(p.online || p.status === "online");
            const meta = [online ? rooms.contactsOnlineTag : rooms.contactsOfflineTag, p.contactProfile?.ownerLabel || ""]
              .filter(Boolean)
              .join(" · ");
            return (
              <View style={[styles.card, { borderBottomColor: tokens.border }]}>
                <View style={styles.rowMain}>
                  <View style={[styles.peerDot, { backgroundColor: online ? tokens.statusRunning : tokens.textSecondary }]} />
                  <View style={styles.body}>
                    <Text style={[styles.name, { color: tokens.textPrimary }]} numberOfLines={1}>
                      {name}
                    </Text>
                    <Text style={[styles.meta, { color: tokens.textSecondary }]} numberOfLines={1}>
                      {meta}
                    </Text>
                  </View>
                </View>
                <Pressable
                  onPress={() => {
                    void removePeerDevice(p.deviceId).then((res) => {
                      if (!res.ok && res.error) showToast(res.error, "error");
                    });
                  }}
                  style={styles.iconBtn}
                  accessibilityLabel={copy.workbench.peers.removeBtn}
                >
                  <Trash2 size={15} color={tokens.statusError} />
                </Pressable>
              </View>
            );
          }

          if (item.kind === "engine-ready") {
            const eng = item.eng;
            const name = resolveEngineName(eng);
            const showStop = Boolean(capabilities.agents && (eng.canStopDesktop || eng.remoteLaunched));
            const isStopping = stoppingSet.has(eng.engine);
            return (
              <View style={[styles.card, { borderBottomColor: tokens.border }]}>
                <Pressable
                  onPress={() => void createNewSession({ engine: eng.engine })}
                  style={styles.rowMain}
                >
                  <EngineBrandIcon engine={eng.engine} size={22} monoColor={tokens.textPrimary} />
                  <View style={styles.body}>
                    <Text style={[styles.name, { color: tokens.textPrimary }]} numberOfLines={1}>
                      {name}
                    </Text>
                    <Text style={[styles.meta, { color: tokens.statusRunning }]} numberOfLines={1}>
                      {eng.remoteLaunched ? rooms.remoteLaunchedMeta : rooms.contactsReadyTag}
                    </Text>
                  </View>
                </Pressable>
                {showStop ? (
                  <Pressable
                    disabled={isStopping}
                    onPress={() => void handleStopEngine(eng)}
                    style={[styles.ghostMiniBtn, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
                  >
                    {isStopping ? (
                      <ActivityIndicator size="small" color={tokens.textPrimary} />
                    ) : (
                      <Square size={12} color={tokens.statusError} />
                    )}
                    <Text style={[styles.ghostMiniText, { color: tokens.textPrimary }]}>{rooms.stopEngineBtn}</Text>
                  </Pressable>
                ) : null}
                <Pressable
                  onPress={() => void createNewSession({ engine: eng.engine })}
                  style={[styles.goldMiniBtn, { backgroundColor: tokens.accent }]}
                >
                  <Text style={[styles.goldMiniText, { color: tokens.accentForeground }]}>{rooms.startDirectBtn}</Text>
                </Pressable>
              </View>
            );
          }

          if (item.kind === "engine-stopped") {
            const eng = item.eng;
            const name = resolveEngineName(eng);
            const isLaunching = launchingSet.has(eng.engine);
            const canLaunch = Boolean(capabilities.agents && eng.canLaunch !== false);
            return (
              <View style={[styles.card, { borderBottomColor: tokens.border }]}>
                <View style={styles.rowMain}>
                  <EngineBrandIcon engine={eng.engine} size={22} monoColor={tokens.textSecondary} />
                  <View style={styles.body}>
                    <Text style={[styles.name, { color: tokens.textPrimary }]} numberOfLines={1}>
                      {name}
                    </Text>
                    <Text style={[styles.meta, { color: tokens.statusWaiting }]} numberOfLines={1}>
                      {isLaunching ? rooms.launchingEngineBtn : rooms.installedNotRunningTag}
                    </Text>
                  </View>
                </View>
                <Pressable
                  disabled={isLaunching}
                  onPress={() => (canLaunch ? void handleLaunchEngine(eng) : void createNewSession({ engine: eng.engine }))}
                  style={[styles.goldMiniBtn, { backgroundColor: canLaunch ? tokens.accent : tokens.bgSecondary }]}
                >
                  {isLaunching ? (
                    <ActivityIndicator size="small" color={tokens.accentForeground} />
                  ) : canLaunch ? (
                    <Play size={12} color={tokens.accentForeground} />
                  ) : null}
                  <Text style={[styles.goldMiniText, { color: canLaunch ? tokens.accentForeground : tokens.textPrimary }]}>
                    {isLaunching ? rooms.launchingEngineBtn : rooms.launchEngineBtn}
                  </Text>
                </Pressable>
              </View>
            );
          }

          if (item.kind === "uninstalled-toggle") {
            return (
              <Pressable
                onPress={() => setUninstalledOpen((v) => !v)}
                style={[styles.collapseRow, { borderBottomColor: tokens.border }]}
              >
                {uninstalledOpen ? (
                  <ChevronDown size={15} color={tokens.textSecondary} />
                ) : (
                  <ChevronRight size={15} color={tokens.textSecondary} />
                )}
                <Text style={[styles.meta, { color: tokens.textSecondary }]}>
                  {rooms.uninstalledEnginesLabel.replace("{n}", String(item.count))}
                </Text>
              </Pressable>
            );
          }

          const eng = item.eng;
          return (
            <View style={[styles.card, { borderBottomColor: tokens.border, opacity: 0.72 }]}>
              <View style={styles.rowMain}>
                <EngineBrandIcon engine={eng.engine} size={20} monoColor={tokens.textSecondary} />
                <View style={styles.body}>
                  <Text style={[styles.name, { color: tokens.textPrimary }]} numberOfLines={1}>
                    {resolveEngineName(eng)}
                  </Text>
                  <Text style={[styles.meta, { color: tokens.textSecondary }]} numberOfLines={1}>
                    {rooms.engineNotInstalledTag}
                  </Text>
                </View>
              </View>
              {eng.acpCapable || eng.acpRegistryId ? (
                <Text style={[styles.acpTag, { color: tokens.accentText, backgroundColor: tokens.accentSoftBg }]}>
                  {rooms.engineProtocolAcp}
                </Text>
              ) : null}
            </View>
          );
        }}
      />

      <AnchoredPopover
        visible={moreMenuOpen}
        onClose={() => setMoreMenuOpen(false)}
        tokens={tokens}
        anchor={{ top: 52, right: 10, minWidth: 196 }}
      >
        <Pressable
          onPress={() => {
            setMoreMenuOpen(false);
            setImportOpen(true);
          }}
          style={[styles.popRow, { borderBottomColor: tokens.border }]}
        >
          <Download size={15} color={tokens.accentText} />
          <Text style={[styles.popText, { color: tokens.textPrimary }]}>{rooms.botImportTitle}</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setMoreMenuOpen(false);
            setEnrollOpen(true);
          }}
          style={[styles.popRow, { borderBottomColor: tokens.border }]}
        >
          <UserPlus size={15} color={tokens.accentText} />
          <Text style={[styles.popText, { color: tokens.textPrimary }]}>{rooms.externalBotCreate}</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setMoreMenuOpen(false);
            setTemplatesOpen(true);
          }}
          style={[styles.popRow, { borderBottomColor: "transparent" }]}
        >
          <LayoutTemplate size={15} color={tokens.textPrimary} />
          <Text style={[styles.popText, { color: tokens.textPrimary }]}>{rooms.templatesTitle}</Text>
        </Pressable>
      </AnchoredPopover>

      <BottomSheet
        visible={addSharedOpen}
        onClose={() => setAddSharedOpen(false)}
        tokens={tokens}
        title={rooms.sharedBotAddTitle}
        closeLabel={copy.workbench.closePopover}
      >
        <View style={styles.sheetBody}>
          <TextInput
            value={shareInput}
            onChangeText={setShareInput}
            placeholder={rooms.sharedBotInputPlaceholder}
            placeholderTextColor={tokens.textSecondary}
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.input, { borderColor: tokens.border, backgroundColor: tokens.bgApp, color: tokens.textPrimary }]}
          />
          <TextInput
            value={originInput}
            onChangeText={setOriginInput}
            placeholder={rooms.sharedBotOriginOptionalLabel}
            placeholderTextColor={tokens.textSecondary}
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.input, { borderColor: tokens.border, backgroundColor: tokens.bgApp, color: tokens.textPrimary }]}
          />
          <TextInput
            value={noteInput}
            onChangeText={setNoteInput}
            placeholder={rooms.sharedBotNoteLabel}
            placeholderTextColor={tokens.textSecondary}
            style={[styles.input, { borderColor: tokens.border, backgroundColor: tokens.bgApp, color: tokens.textPrimary }]}
          />
          {previewInfo ? <Text style={[styles.meta, { color: tokens.accentText }]}>{previewInfo}</Text> : null}
          <View style={styles.modalActions}>
            <Pressable
              disabled={busy}
              onPress={() => void handlePreviewShared()}
              style={[styles.modalBtn, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
            >
              <Text style={[styles.secActionText, { color: tokens.textPrimary }]}>{rooms.sharedBotPreviewBtn}</Text>
            </Pressable>
            <Pressable
              disabled={busy}
              onPress={() => void handleConfirmAddShared()}
              style={[styles.modalBtn, { borderColor: tokens.accent, backgroundColor: tokens.accent }]}
            >
              <Text style={[styles.secActionText, { color: tokens.accentForeground }]}>{rooms.sharedBotConfirmAddBtn}</Text>
            </Pressable>
          </View>
        </View>
      </BottomSheet>

      <BotTemplatesSheet
        visible={templatesOpen}
        onClose={() => setTemplatesOpen(false)}
        tokens={tokens}
        copy={copy}
        fetchTemplates={fetchBotTemplates}
        onSelectTemplate={(tpl) => {
          setTemplatesOpen(false);
          setCreateTemplate(tpl);
          setCreateOpen(true);
        }}
      />

      <BotCreateSheet
        visible={createOpen}
        onClose={() => {
          setCreateOpen(false);
          setCreateTemplate(null);
        }}
        tokens={tokens}
        copy={copy}
        engines={engines}
        folders={botFolders}
        projects={projects}
        auth={creds}
        initialTemplate={createTemplate}
        onCreate={createLocalBot}
        onUploadAvatar={() => pickAndUploadBotAvatar()}
        showToast={showToast}
      />

      <BotImportSheet
        visible={importOpen}
        onClose={() => setImportOpen(false)}
        tokens={tokens}
        copy={copy}
        fetchSources={fetchBotImportSources}
        applyImport={applyBotImport}
        showToast={showToast}
      />

      <ExternalBotEnrollSheet
        visible={enrollOpen}
        onClose={() => setEnrollOpen(false)}
        tokens={tokens}
        copy={copy}
        fetchCapabilities={fetchExternalBotCapabilities}
        onEnroll={enrollExternalBot}
        showToast={showToast}
      />

      <ExternalContactInviteSheet
        visible={inviteOpen}
        onClose={() => setInviteOpen(false)}
        tokens={tokens}
        copy={copy}
        initialMode={inviteMode}
        onCreateInvite={createPeerInvite}
        onJoinInvite={(uri) => joinPeerInvite(uri, { contactType: "contact" })}
        showToast={showToast}
      />

      <BotProfileSheet
        visible={Boolean(profileBot)}
        onClose={() => setProfileBotId("")}
        bot={profileBot}
        auth={creds}
        tokens={tokens}
        copy={copy}
        folders={botFolders}
        engines={engines}
        projects={projects}
        fetchProfile={fetchBotProfile}
        onUpdate={updateLocalBot}
        onSaveDocument={saveBotDocument}
        onDelete={deleteBot}
        onOpenChat={(b) => void openBotChat(b)}
        onOpenShare={(b) => setShareBotId(b.botId)}
        showToast={showToast}
      />

      <BotShareSheet
        visible={Boolean(shareBotId)}
        botId={shareBotId}
        tokens={tokens}
        copy={copy}
        listShares={listBotShares}
        createShare={createBotShare}
        revokeShare={revokeBotShare}
        showToast={showToast}
        onClose={() => setShareBotId("")}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    height: 48,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { fontSize: 16, fontWeight: "600" },
  topActions: { flexDirection: "row", alignItems: "center", gap: 4 },
  iconBtn: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  goldChipBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    height: 30,
    borderRadius: 3,
  },
  goldChipText: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  list: { paddingBottom: 18 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingTop: 12,
    paddingBottom: 6,
    paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sectionLabel: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  secAction: { flexDirection: "row", alignItems: "center", gap: 3, paddingVertical: 2 },
  secActionText: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  inviteCta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  inviteCtaText: { flex: 1, fontSize: 14, fontWeight: "600" },
  card: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowMain: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10, minWidth: 0 },
  body: { flex: 1, gap: 2, minWidth: 0 },
  engRow: { flexDirection: "row", alignItems: "center", gap: 5 },
  name: { fontSize: 14, fontWeight: "600" },
  meta: { fontSize: DESIGN_METRICS.minFontSizePx },
  peerDot: { width: 9, height: 9, borderRadius: 999, marginHorizontal: 6 },
  goldMiniBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    height: 30,
    borderRadius: 3,
  },
  goldMiniText: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  ghostMiniBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 9,
    height: 30,
    borderWidth: 1,
    borderRadius: 3,
  },
  ghostMiniText: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  collapseRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  acpTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 2,
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  empty: { paddingVertical: 14, alignItems: "center" },
  popRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  popText: { fontSize: 14, fontWeight: "500" },
  sheetBody: { paddingHorizontal: 14, paddingVertical: 12, gap: 10 },
  input: {
    height: 40,
    borderWidth: 1,
    borderRadius: 3,
    paddingHorizontal: 10,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  modalActions: { flexDirection: "row", gap: 8 },
  modalBtn: {
    flex: 1,
    height: 38,
    borderWidth: 1,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
});
