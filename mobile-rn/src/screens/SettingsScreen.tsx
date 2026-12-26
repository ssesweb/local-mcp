import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  BackHandler,
  Easing,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  Globe,
  LogOut,
  QrCode,
  RefreshCw,
  Shield,
  Sliders,
  Trash2,
} from "lucide-react-native";
import { SvgXml } from "react-native-svg";
import {
  DESIGN_METRICS,
  SUPPORTED_LOCALE_CODES,
  formatCleanDeviceName,
  localizePermDescription,
  pickLocalizedNotes,
  pickLocalizedSummary,
  type NotificationMode,
  type PendingAskQuestion,
  type ThemePreference,
  type UiLocalePreference,
} from "@localmcp/client-core";
import { BottomSheet } from "../components/BottomSheet";
import { BrandMonoText } from "../components/BrandMonoText";
import { QuotaSheet, WorkspaceFilePickerSheet } from "../components/chat/ChatSheets";
import { PendingQuestionsSheet } from "../components/messages/MessagesCoreSheets";
import { LmcpBridge, type AppVersionInfo } from "../native/bridge";
import { useAppStore, type TempFileShareRecord } from "../state/AppStore";
import { buildReportIssueUrl, buildSanitizedDiagnostics } from "../utils/diagnostics";

function isPendingAsk(q: PendingAskQuestion): boolean {
  return !q.status || q.status === "pending";
}

type SettingsSubview =
  | "root"
  | "policy"
  | "devices"
  | "automation"
  | "temp-files"
  | "perms"
  | "general"
  | "language"
  | "network"
  | "about";

const PARENT_MAP: Readonly<Record<SettingsSubview, SettingsSubview>> = {
  root: "root",
  policy: "root",
  devices: "policy",
  automation: "policy",
  "temp-files": "root",
  perms: "root",
  general: "root",
  language: "general",
  network: "general",
  about: "root",
};

const TTL_OPTIONS = ["15m", "1h", "6h", "24h"] as const;
const IDLE_OPTIONS = [0, 30, 60, 120] as const;

function fmtBytes(raw: number | undefined): string {
  const v = Math.max(0, Number(raw) || 0);
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function shortMime(raw: string | undefined): string {
  const clean = String(raw || "application/octet-stream").split(";")[0].trim();
  const idx = clean.indexOf("/");
  if (idx < 0) return clean.toUpperCase();
  const sub = clean.slice(idx + 1).replace(/^vnd\./i, "").replace(/^x-/i, "");
  return (sub.length > 14 ? clean.slice(0, idx) : sub).toUpperCase();
}

export function SettingsScreen() {
  const {
    copy,
    tokens,
    devices,
    activeDevice,
    sessions,
    pendingQuestions,
    answerQuestion,
    dismissQuestion,
    respondSessionPermission,
    replySessionPendingQuestion,
    openSession,
    capabilities,
    allowedRoots,
    quotaTelemetry,
    quotaEngines,
    engines,
    refreshQuota,
    fetchWorkspaceFiles,
    themePref,
    setThemePref,
    localePref,
    setLocalePref,
    notifMode,
    setNotifMode,
    displayInfo,
    liveMode,
    lastRttMs,
    routePref,
    probeConnection,
    reconnectNow,
    globalPolicy,
    fetchGlobalPolicy,
    saveGlobalPolicy,
    publicShareStats,
    fetchPublicShareStats,
    setPublicShareEnabled,
    revokeAllPublicShares,
    runningSendMode,
    agentIdleStopMinutes,
    botMemoryEnabled,
    updateServerPreferences,
    listTempFileShares,
    createTempFileShare,
    fetchTempFileShareQr,
    extendTempFileShare,
    revokeTempFileShare,
    hostUpdateStatus,
    checkHostUpdate,
    appUpdateState,
    disconnectCurrentDevice,
    setActiveTab,
    showToast,
  } = useAppStore();

  const rooms = copy.workbench.rooms;
  const ds = copy.desktop.settings;
  const permsCopy = copy.permsModal;

  const [subview, setSubview] = useState<SettingsSubview>("root");
  const slideAnim = useRef(new Animated.Value(0)).current;
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [quotaOpen, setQuotaOpen] = useState(false);
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [questionsSheetOpen, setQuestionsSheetOpen] = useState(false);

  const [ver, setVer] = useState<AppVersionInfo>({
    versionName: "0.3.1-beta.34",
    versionCode: 605034,
    channel: "preview",
    packageName: "net.localmcp.mobile",
  });
  const [channel, setChannel] = useState<"preview" | "stable">("preview");
  const [notesExpanded, setNotesExpanded] = useState(false);
  const [checkingHost, setCheckingHost] = useState(false);

  const [policyDraft, setPolicyDraft] = useState(globalPolicy.policyMd);
  const [sandboxDraft, setSandboxDraft] = useState(globalPolicy.defaultRestrictedSandbox);
  const [policySaving, setPolicySaving] = useState(false);
  const [revokeAllBusy, setRevokeAllBusy] = useState(false);

  const [tempEnabled, setTempEnabled] = useState(true);
  const [tempShares, setTempShares] = useState<readonly TempFileShareRecord[]>([]);
  const [tempLoading, setTempLoading] = useState(false);
  const [tempPath, setTempPath] = useState("");
  const [tempTtl, setTempTtl] = useState<(typeof TTL_OPTIONS)[number]>("1h");
  const [tempOneTime, setTempOneTime] = useState(false);
  const [tempCreating, setTempCreating] = useState(false);
  const [openQrId, setOpenQrId] = useState("");
  const [qrSvgMap, setQrSvgMap] = useState<Readonly<Record<string, string>>>({});
  const [probingNet, setProbingNet] = useState(false);

  const navigate = useCallback(
    (next: SettingsSubview) => {
      const goingBack = next === PARENT_MAP[subview] && next !== subview;
      slideAnim.setValue(goingBack ? -12 : 12);
      setSubview(next);
      Animated.timing(slideAnim, {
        toValue: 0,
        duration: 180,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start();
    },
    [slideAnim, subview]
  );

  useEffect(() => {
    if (subview === "root") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      navigate(PARENT_MAP[subview]);
      return true;
    });
    return () => sub.remove();
  }, [subview, navigate]);

  useEffect(() => {
    void LmcpBridge.getAppVersionInfo().then((info) => {
      setVer(info);
      setChannel(info.channel === "stable" ? "stable" : "preview");
    });
  }, []);

  const loadTempFiles = useCallback(async () => {
    setTempLoading(true);
    const res = await listTempFileShares();
    setTempLoading(false);
    setTempEnabled(res.enabled);
    setTempShares(res.shares);
  }, [listTempFileShares]);

  useEffect(() => {
    if (subview === "temp-files") {
      void loadTempFiles();
    } else if (subview === "policy") {
      void fetchGlobalPolicy().then((p) => {
        setPolicyDraft(p.policyMd);
        setSandboxDraft(p.defaultRestrictedSandbox);
      });
      void fetchPublicShareStats();
    } else if (subview === "root") {
      void loadTempFiles();
    }
  }, [subview, loadTempFiles, fetchGlobalPolicy, fetchPublicShareStats]);

  const pickerCwd = allowedRoots[0] || "";

  const handleSavePolicy = async (rotateToken = false) => {
    setPolicySaving(true);
    const res = await saveGlobalPolicy({
      policyMd: policyDraft,
      defaultRestrictedSandbox: sandboxDraft,
      rotateToken,
    });
    setPolicySaving(false);
    if (res.ok) {
      if (res.policy) {
        setPolicyDraft(res.policy.policyMd);
        setSandboxDraft(res.policy.defaultRestrictedSandbox);
      }
      showToast(rooms.mePolicySavedToast, "ok");
    } else if (res.error) {
      showToast(res.error, "error");
    }
  };

  const handleCreateTempShare = async () => {
    const clean = tempPath.trim();
    if (!clean) {
      showToast(rooms.tempFilesPathPlaceholder, "warn");
      return;
    }
    setTempCreating(true);
    const res = await createTempFileShare({
      filePath: clean,
      ttlKey: tempTtl,
      oneTime: tempOneTime,
    });
    setTempCreating(false);
    if (res.ok) {
      setTempPath("");
      if (res.share?.shareId && res.qrSvg) {
        setQrSvgMap((prev) => ({ ...prev, [res.share!.shareId]: res.qrSvg! }));
      }
      showToast(rooms.tempFilesCreatedToast, "ok");
      void loadTempFiles();
    } else if (res.error) {
      showToast(res.error, "error");
    }
  };

  const handleToggleQr = async (shareId: string) => {
    if (openQrId === shareId) {
      setOpenQrId("");
      return;
    }
    setOpenQrId(shareId);
    if (qrSvgMap[shareId]) return;
    const svg = await fetchTempFileShareQr(shareId);
    if (svg) {
      setQrSvgMap((prev) => ({ ...prev, [shareId]: svg }));
    }
  };

  const switchChannel = async (next: "preview" | "stable") => {
    setChannel(next);
    await LmcpBridge.setUpdateChannel(next);
    showToast(
      `${copy.workbench.appUpdateChannelSwitched}${
        next === "preview" ? copy.workbench.appUpdateChannelPreview : copy.workbench.appUpdateChannelStable
      }`,
      "ok"
    );
  };

  const formatTtl = (item: TempFileShareRecord): string => {
    const expMs = Number(item.expiresAtMs || Date.parse(String(item.expiresAt || "")));
    if (!Number.isFinite(expMs)) return "--";
    const diffSec = Math.max(0, Math.floor((expMs - Date.now()) / 1000));
    if (diffSec <= 0) return rooms.tempFilesExpiredTag;
    const days = Math.floor(diffSec / 86400);
    const hours = Math.floor((diffSec % 86400) / 3600);
    const mins = Math.floor((diffSec % 3600) / 60);
    const raw =
      days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${mins}m` : mins > 0 ? `${mins}m` : `${diffSec}s`;
    return rooms.tempFilesRemainingTpl.replace("{ttl}", raw);
  };

  const transportLabel = (t: string | undefined): string => {
    if (t === "lan") return rooms.tempFilesTransportLan;
    if (t === "p2p") return rooms.tempFilesTransportP2p;
    if (t === "tunnel") return rooms.tempFilesTransportTunnel;
    return rooms.tempFilesTransportReady;
  };

  const hasNativeUpdate = appUpdateState.status === "available";
  const hostUpdateAvailable = Boolean(
    hostUpdateStatus?.state === "available" && hostUpdateStatus?.updateInfo?.latestVersion
  );
  const hostUpdateInfo = hostUpdateStatus?.updateInfo;
  const hostSummaryText = useMemo(
    () => (hostUpdateInfo ? pickLocalizedSummary(hostUpdateInfo, localePref) : ""),
    [hostUpdateInfo, localePref]
  );
  const hostNotesList = useMemo(
    () => (hostUpdateInfo ? pickLocalizedNotes(hostUpdateInfo, localePref) : []),
    [hostUpdateInfo, localePref]
  );
  const aboutBadgeText = hasNativeUpdate && appUpdateState.latestVersion
    ? `${appUpdateState.latestVersion}`
    : hostUpdateAvailable && hostUpdateStatus?.updateInfo?.latestVersion
      ? `${hostUpdateStatus.updateInfo.latestVersion}`
      : `v${ver.versionName}`;

  const renderSubHeader = (title: string, parentLabel: string, parentView: SettingsSubview) => (
    <View style={[styles.subHeader, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
      <Pressable
        onPress={() => navigate(parentView)}
        style={styles.backBtn}
        accessibilityLabel={rooms.meBackLabel}
      >
        <ChevronLeft size={18} color={tokens.textPrimary} strokeWidth={1.75} />
        <Text style={[styles.crumbParent, { color: tokens.textSecondary }]}>{parentLabel}</Text>
      </Pressable>
      <Text style={[styles.crumbSep, { color: tokens.textSecondary }]}>/</Text>
      <Text style={[styles.subTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
        {title}
      </Text>
    </View>
  );

  const renderRoot = () => {
    const pendingCount = pendingQuestions.filter(isPendingAsk).length;
    return (
      <ScrollView contentContainerStyle={styles.content}>
        <View style={[styles.topHeader, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
          <Text style={[styles.headerTitle, { color: tokens.textPrimary }]}>{rooms.meSettingsTitle}</Text>
        </View>

        <View style={[styles.panel, styles.groupSpacer, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
          <Pressable
            onPress={() => navigate("policy")}
            style={[styles.flatRow, { borderBottomColor: tokens.border }]}
          >
            <Sliders size={17} color={tokens.accentText} strokeWidth={1.75} />
            <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]}>
              {rooms.mePolicyTag}
            </Text>
            {pendingCount > 0 ? (
              <View style={[styles.badge, { backgroundColor: tokens.accent }]}>
                <Text style={[styles.badgeText, { color: tokens.accentForeground }]}>
                  {pendingCount > 99 ? "99+" : String(pendingCount)}
                </Text>
              </View>
            ) : (
              <Text style={[styles.rowVal, { color: tokens.textSecondary }]}>
                {globalPolicy.defaultRestrictedSandbox
                  ? rooms.meRestrictedSandboxTag
                  : rooms.meFullCapabilityTag}
              </Text>
            )}
            <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
          </Pressable>

          <Pressable
            onPress={() => navigate("temp-files")}
            style={[styles.flatRow, { borderBottomColor: tokens.border }]}
          >
            <FileText size={17} color={tokens.accentText} strokeWidth={1.75} />
            <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]}>
              {rooms.meTempFilesRow}
            </Text>
            {tempShares.length > 0 ? (
              <View style={[styles.badge, { backgroundColor: tokens.accentSoftBg }]}>
                <Text style={[styles.badgeText, { color: tokens.accentText }]}>
                  {tempShares.length > 99 ? "99+" : String(tempShares.length)}
                </Text>
              </View>
            ) : null}
            <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
          </Pressable>

          <Pressable
            onPress={() => navigate("perms")}
            style={[styles.flatRow, { borderBottomColor: "transparent" }]}
          >
            <Shield size={17} color={tokens.accentText} strokeWidth={1.75} />
            <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]}>
              {rooms.mePermsRow}
            </Text>
            <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
          </Pressable>
        </View>

        <View style={[styles.panel, styles.groupSpacer, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
          <Pressable
            onPress={() => navigate("general")}
            style={[styles.flatRow, { borderBottomColor: tokens.border }]}
          >
            <Globe size={17} color={tokens.accentText} strokeWidth={1.75} />
            <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]}>
              {rooms.meGeneralTag}
            </Text>
            <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
          </Pressable>

          <Pressable
            onPress={() => navigate("about")}
            style={[styles.flatRow, { borderBottomColor: "transparent" }]}
          >
            <Download size={17} color={tokens.accentText} strokeWidth={1.75} />
            <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]}>
              {rooms.meAboutTag}
            </Text>
            <Text
              style={[
                styles.rowVal,
                { color: hasNativeUpdate || hostUpdateAvailable ? tokens.accentText : tokens.textSecondary },
              ]}
            >
              {aboutBadgeText}
            </Text>
            <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
          </Pressable>
        </View>

        <View style={[styles.panel, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
          <Pressable
            onPress={() => setLogoutConfirmOpen(true)}
            style={[styles.flatRow, { borderBottomColor: "transparent" }]}
          >
            <LogOut size={17} color={tokens.statusError} strokeWidth={1.75} />
            <Text style={[styles.rowLabel, styles.flex, { color: tokens.statusError }]}>
              {copy.auth.logout}
            </Text>
          </Pressable>
        </View>
      </ScrollView>
    );
  };

  const renderPolicy = () => {
    const pendingCount = pendingQuestions.filter(isPendingAsk).length;
    return (
      <>
        {renderSubHeader(rooms.mePolicyTag, rooms.meSettingsTitle, "root")}
        <ScrollView contentContainerStyle={styles.content}>
          <View style={[styles.panel, styles.groupSpacer, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
            <Pressable
              onPress={() => navigate("devices")}
              style={[styles.flatRow, { borderBottomColor: tokens.border }]}
            >
              <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]}>
                {rooms.meDevicesRow}
              </Text>
              <Text style={[styles.rowVal, { color: tokens.textSecondary }]}>{String(devices.length)}</Text>
              <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
            <Pressable
              onPress={() => navigate("automation")}
              style={[styles.flatRow, { borderBottomColor: tokens.border }]}
            >
              <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]}>
                {rooms.meAutomationRow}
              </Text>
              <Text style={[styles.rowVal, { color: pendingCount > 0 ? tokens.accentText : tokens.textSecondary }]}>
                {String(pendingCount)}
              </Text>
              <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
            <Pressable
              onPress={() => setQuotaOpen(true)}
              style={[styles.flatRow, { borderBottomColor: "transparent" }]}
            >
              <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]}>
                {rooms.meQuotaRow}
              </Text>
              <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
          </View>

          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <Text style={[styles.groupTitle, { color: tokens.accentText }]}>
              {rooms.mePolicyRulesTitle}
            </Text>
            <View style={styles.betweenRow}>
              <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]}>
                {rooms.meRestrictedSandboxLabel}
              </Text>
              <Switch
                value={sandboxDraft}
                onValueChange={setSandboxDraft}
                trackColor={{ false: tokens.border, true: tokens.accent }}
                thumbColor={tokens.bgPanel}
              />
            </View>
            <TextInput
              value={policyDraft}
              onChangeText={setPolicyDraft}
              multiline
              textAlignVertical="top"
              style={[
                styles.textarea,
                { borderColor: tokens.border, backgroundColor: tokens.bgPanel, color: tokens.textPrimary },
              ]}
            />
            <View style={styles.betweenRow}>
              <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
                {rooms.mePolicyTokenLabel}
              </Text>
              <Text style={[styles.metaText, { color: tokens.accentText }]}>
                {globalPolicy.policyAckToken ? permsCopy.enabled : "--"}
              </Text>
            </View>
            <View style={styles.btnPair}>
              <Pressable
                disabled={policySaving}
                onPress={() => void handleSavePolicy(false)}
                style={[styles.primaryBtn, { flex: 1, backgroundColor: tokens.accent, opacity: policySaving ? 0.6 : 1 }]}
              >
                <Text style={[styles.primaryBtnText, { color: tokens.accentForeground }]}>
                  {rooms.mePolicySaveBtn}
                </Text>
              </Pressable>
              <Pressable
                disabled={policySaving}
                onPress={() => void handleSavePolicy(true)}
                style={[styles.secondaryBtn, { borderColor: tokens.accentBorder, backgroundColor: tokens.accentSoftBg }]}
              >
                <Text style={[styles.smallBtnText, { color: tokens.accentText }]}>
                  {rooms.mePolicyRotateBtn}
                </Text>
              </Pressable>
            </View>
          </View>

          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <View style={styles.betweenRow}>
              <View style={styles.flex}>
                <Text style={[styles.rowLabel, { color: tokens.textPrimary }]}>{ds.publicShareLabel}</Text>
                <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
                  {`${ds.publicShareActive}: ${publicShareStats.activeCount}`}
                </Text>
              </View>
              <Switch
                value={publicShareStats.enabled}
                onValueChange={async (v) => {
                  const res = await setPublicShareEnabled(v);
                  if (res.ok) showToast(v ? ds.publicShareOnToast : ds.publicShareOffToast, "ok");
                }}
                trackColor={{ false: tokens.border, true: tokens.accent }}
                thumbColor={tokens.bgPanel}
              />
            </View>
            <Pressable
              disabled={revokeAllBusy}
              onPress={async () => {
                setRevokeAllBusy(true);
                const res = await revokeAllPublicShares();
                setRevokeAllBusy(false);
                if (res.ok) {
                  showToast(
                    ds.publicShareRevokedToast.replace("{n}", String(res.revokedCount ?? 0)),
                    "ok"
                  );
                }
              }}
              style={[styles.secondaryBtn, { borderColor: tokens.border, backgroundColor: tokens.bgPanel }]}
            >
              <Text style={[styles.smallBtnText, { color: tokens.statusError }]}>
                {ds.publicShareRevokeAll}
              </Text>
            </Pressable>
          </View>

          <View style={styles.section}>
            <Text style={[styles.groupTitle, { color: tokens.accentText }]}>
              {rooms.mePolicyRuntimeTitle}
            </Text>
            <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
              {rooms.meRunningSendTag}
            </Text>
            <View style={styles.segRow}>
              {(["steer", "queue"] as const).map((mode) => {
                const active = runningSendMode === mode;
                return (
                  <Pressable
                    key={mode}
                    onPress={() => void updateServerPreferences({ runningSendMode: mode })}
                    style={[
                      styles.segBtn,
                      {
                        borderColor: active ? tokens.accentBorder : tokens.border,
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgPanel,
                      },
                    ]}
                  >
                    <Text style={[styles.smallBtnText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                      {mode === "steer" ? rooms.meRunningSendSteer : rooms.meRunningSendQueue}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Text style={[styles.metaText, { color: tokens.textSecondary }]}>{rooms.meIdleStopTag}</Text>
            <View style={styles.segRow}>
              {IDLE_OPTIONS.map((mins) => {
                const active = agentIdleStopMinutes === mins;
                const label =
                  mins === 0
                    ? rooms.meIdleStopOff
                    : mins === 30
                      ? rooms.meIdleStop30m
                      : mins === 60
                        ? rooms.meIdleStop60m
                        : rooms.meIdleStop120m;
                return (
                  <Pressable
                    key={mins}
                    onPress={() => void updateServerPreferences({ agentIdleStopMinutes: mins })}
                    style={[
                      styles.segBtn,
                      {
                        borderColor: active ? tokens.accentBorder : tokens.border,
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgPanel,
                      },
                    ]}
                  >
                    <Text style={[styles.smallBtnText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={styles.betweenRow}>
              <View style={styles.flex}>
                <Text style={[styles.rowLabel, { color: tokens.textPrimary }]}>{rooms.meBotMemoryTag}</Text>
                <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
                  {rooms.meBotMemoryHint}
                </Text>
              </View>
              <Switch
                value={botMemoryEnabled}
                onValueChange={(v) => void updateServerPreferences({ botMemoryEnabled: v })}
                trackColor={{ false: tokens.border, true: tokens.accent }}
                thumbColor={tokens.bgPanel}
              />
            </View>
          </View>
        </ScrollView>
      </>
    );
  };

  const renderTempFiles = () => (
    <>
      {renderSubHeader(rooms.meTempFilesRow, rooms.meSettingsTitle, "root")}
      <ScrollView contentContainerStyle={styles.content}>
        <View style={[styles.section, { borderBottomColor: tokens.border }]}>
          <Text style={[styles.metaText, { color: tokens.textSecondary }]}>{rooms.tempFilesHint}</Text>
          {!tempEnabled ? (
            <View style={[styles.warnBox, { backgroundColor: tokens.accentSoftBg }]}>
              <Text style={[styles.metaText, { color: tokens.accentText }]}>
                {rooms.tempFilesDisabledMsg}
              </Text>
            </View>
          ) : (
            <>
              <View style={styles.inlineRow}>
                <TextInput
                  value={tempPath}
                  onChangeText={setTempPath}
                  placeholder={rooms.tempFilesPathPlaceholder}
                  placeholderTextColor={tokens.textSecondary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    styles.flex,
                    { borderColor: tokens.border, backgroundColor: tokens.bgPanel, color: tokens.textPrimary },
                  ]}
                />
                {pickerCwd ? (
                  <Pressable
                    onPress={() => setFilePickerOpen(true)}
                    style={[
                      styles.iconSquareBtn,
                      { borderColor: tokens.border, backgroundColor: tokens.bgPanel },
                    ]}
                    accessibilityLabel={rooms.meTempFilesRow}
                  >
                    <FolderOpen size={17} color={tokens.accentText} strokeWidth={1.75} />
                  </Pressable>
                ) : null}
              </View>
              <View style={styles.segRow}>
                {TTL_OPTIONS.map((ttl) => {
                  const active = tempTtl === ttl;
                  return (
                    <Pressable
                      key={ttl}
                      onPress={() => setTempTtl(ttl)}
                      style={[
                        styles.segBtn,
                        {
                          borderColor: active ? tokens.accentBorder : tokens.border,
                          backgroundColor: active ? tokens.accentSoftBg : tokens.bgPanel,
                        },
                      ]}
                    >
                      <BrandMonoText
                        weight="medium"
                        style={[styles.ttlMonoText, { color: active ? tokens.accentText : tokens.textPrimary }]}
                      >
                        {ttl}
                      </BrandMonoText>
                    </Pressable>
                  );
                })}
              </View>
              <View style={styles.betweenRow}>
                <View style={styles.inlineRow}>
                  <Switch
                    value={tempOneTime}
                    onValueChange={setTempOneTime}
                    trackColor={{ false: tokens.border, true: tokens.accent }}
                    thumbColor={tokens.bgPanel}
                  />
                  <Text style={[styles.rowVal, { color: tokens.textPrimary }]}>
                    {rooms.tempFilesOneTimeLabel}
                  </Text>
                </View>
                <Pressable
                  disabled={tempCreating || tempLoading}
                  onPress={() => void handleCreateTempShare()}
                  style={[
                    styles.primaryBtn,
                    {
                      backgroundColor: tokens.accent,
                      opacity: tempCreating || tempLoading ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.primaryBtnText, { color: tokens.accentForeground }]}>
                    {tempCreating ? rooms.tempFilesCreatingBtn : rooms.tempFilesCreateBtn}
                  </Text>
                </Pressable>
              </View>
            </>
          )}
        </View>

        <View style={styles.section}>
          {tempLoading && tempShares.length === 0 ? (
            <ActivityIndicator size="small" color={tokens.accentText} />
          ) : tempShares.length === 0 ? (
            <Text style={[styles.metaText, { color: tokens.textSecondary }]}>{rooms.tempFilesEmpty}</Text>
          ) : (
            tempShares.map((item) => {
              const sid = item.shareId;
              const shareUrl = item.url || (item.path ? `${activeDevice?.origin || ""}${item.path}` : "");
              const dlText =
                item.maxDownloads !== null && item.maxDownloads !== undefined
                  ? rooms.tempFilesDownloadsCapTpl
                      .replace("{count}", String(item.downloadCount || 0))
                      .replace("{max}", String(item.maxDownloads))
                  : rooms.tempFilesDownloadsTpl.replace("{count}", String(item.downloadCount || 0));
              const isQrOpen = openQrId === sid;
              const qrSvg = isQrOpen ? qrSvgMap[sid] || "" : "";

              return (
                <View
                  key={sid}
                  style={[styles.shareCard, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}
                >
                  <View style={styles.betweenRow}>
                    <View style={styles.flex}>
                      <Text style={[styles.rowLabel, { color: tokens.textPrimary }]} numberOfLines={1}>
                        {item.name || sid}
                      </Text>
                      <Text style={[styles.metaText, { color: tokens.textSecondary }]} numberOfLines={1}>
                        {[
                          fmtBytes(item.size),
                          shortMime(item.mime),
                          formatTtl(item),
                          item.exhausted ? rooms.tempFilesExhaustedTag : dlText,
                        ].join(" · ")}
                      </Text>
                    </View>
                    <View style={[styles.badge, { backgroundColor: tokens.accentSoftBg }]}>
                      <Text style={[styles.badgeText, { color: tokens.accentText }]}>
                        {transportLabel(item.lastTransport)}
                      </Text>
                    </View>
                  </View>

                  <View style={styles.actionRow}>
                    <Pressable
                      onPress={() => {
                        if (!shareUrl) return;
                        void LmcpBridge.copyToClipboard(shareUrl);
                        showToast(rooms.tempFilesCopiedToast, "ok");
                      }}
                      style={[styles.actBtn, { borderColor: tokens.border }]}
                    >
                      <Copy size={13} color={tokens.textPrimary} strokeWidth={1.75} />
                      <Text style={[styles.actBtnText, { color: tokens.textPrimary }]}>
                        {rooms.tempFilesCopyBtn}
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={() => void handleToggleQr(sid)}
                      style={[
                        styles.actBtn,
                        {
                          borderColor: isQrOpen ? tokens.accentBorder : tokens.border,
                          backgroundColor: isQrOpen ? tokens.accentSoftBg : "transparent",
                        },
                      ]}
                    >
                      <QrCode size={13} color={isQrOpen ? tokens.accentText : tokens.textPrimary} strokeWidth={1.75} />
                      <Text style={[styles.actBtnText, { color: isQrOpen ? tokens.accentText : tokens.textPrimary }]}>
                        {rooms.tempFilesQrBtn}
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={async () => {
                        const res = await extendTempFileShare(sid, 60);
                        if (res.ok) {
                          showToast(rooms.tempFilesExtendedToast, "ok");
                          void loadTempFiles();
                        }
                      }}
                      style={[styles.actBtn, { borderColor: tokens.border }]}
                    >
                      <RefreshCw size={13} color={tokens.textPrimary} strokeWidth={1.75} />
                      <Text style={[styles.actBtnText, { color: tokens.textPrimary }]}>
                        {rooms.tempFilesExtendBtn}
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={async () => {
                        const ok = await revokeTempFileShare(sid);
                        if (ok) {
                          showToast(rooms.tempFilesRevokedToast, "ok");
                          void loadTempFiles();
                        }
                      }}
                      style={[styles.actBtn, { borderColor: tokens.border }]}
                    >
                      <Trash2 size={13} color={tokens.statusError} strokeWidth={1.75} />
                      <Text style={[styles.actBtnText, { color: tokens.statusError }]}>
                        {rooms.tempFilesRevokeBtn}
                      </Text>
                    </Pressable>
                  </View>

                  {isQrOpen ? (
                    <View style={[styles.qrWrap, { backgroundColor: "#ffffff" }]}>
                      {qrSvg ? (
                        <SvgXml xml={qrSvg} width={168} height={168} />
                      ) : (
                        <ActivityIndicator size="small" color={tokens.accentText} />
                      )}
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </View>
      </ScrollView>
    </>
  );

  const renderPerms = () => {
    const capMap = capabilities as unknown as Record<string, boolean | undefined>;
    const capRows = [
      { key: "writes", label: permsCopy.writes, on: Boolean(capMap.writes) },
      { key: "shell", label: permsCopy.shell, on: Boolean(capMap.shell) },
      { key: "screenshot", label: permsCopy.screenshot, on: Boolean(capMap.screenshot) },
      { key: "open", label: permsCopy.open, on: Boolean(capMap.open) },
      { key: "gui", label: permsCopy.gui, on: Boolean(capMap.gui) },
      { key: "agents", label: permsCopy.agents, on: Boolean(capMap.agents) },
    ];

    return (
      <>
        {renderSubHeader(rooms.mePermsRow, rooms.meSettingsTitle, "root")}
        <ScrollView contentContainerStyle={styles.content}>
          <View style={[styles.panel, styles.groupSpacer, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
            {capRows.map((row, idx) => (
              <View
                key={row.key}
                style={[
                  styles.permRow,
                  { borderBottomColor: idx === capRows.length - 1 ? "transparent" : tokens.border },
                ]}
              >
                <View style={styles.flex}>
                  <Text style={[styles.rowLabel, { color: tokens.textPrimary }]}>{row.label}</Text>
                  <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
                    {localizePermDescription(row.key, copy)}
                  </Text>
                </View>
                <View
                  style={[
                    styles.badge,
                    { backgroundColor: row.on ? tokens.accentSoftBg : tokens.bgSecondary },
                  ]}
                >
                  <Text style={[styles.badgeText, { color: row.on ? tokens.accentText : tokens.textSecondary }]}>
                    {row.on ? permsCopy.enabled : permsCopy.disabled}
                  </Text>
                </View>
              </View>
            ))}
          </View>

          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <Text style={[styles.groupTitle, { color: tokens.accentText }]}>
              {permsCopy.runningSendLabel}
            </Text>
            <View style={styles.segRow}>
              {(["steer", "queue"] as const).map((mode) => {
                const active = runningSendMode === mode;
                return (
                  <Pressable
                    key={mode}
                    onPress={() => void updateServerPreferences({ runningSendMode: mode })}
                    style={[
                      styles.segBtn,
                      {
                        borderColor: active ? tokens.accentBorder : tokens.border,
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgPanel,
                      },
                    ]}
                  >
                    <Text style={[styles.smallBtnText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                      {mode === "steer" ? permsCopy.runningSendSteer : permsCopy.runningSendQueue}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={[styles.groupTitle, { color: tokens.accentText }]}>
              {permsCopy.idleStopLabel}
            </Text>
            <View style={styles.segRow}>
              {IDLE_OPTIONS.map((mins) => {
                const active = agentIdleStopMinutes === mins;
                const label =
                  mins === 0
                    ? permsCopy.idleStopOff
                    : mins === 30
                      ? permsCopy.idleStop30m
                      : mins === 60
                        ? permsCopy.idleStop60m
                        : permsCopy.idleStop120m;
                return (
                  <Pressable
                    key={mins}
                    onPress={() => void updateServerPreferences({ agentIdleStopMinutes: mins })}
                    style={[
                      styles.segBtn,
                      {
                        borderColor: active ? tokens.accentBorder : tokens.border,
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgPanel,
                      },
                    ]}
                  >
                    <Text style={[styles.smallBtnText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {allowedRoots.length > 0 ? (
            <View style={styles.section}>
              {allowedRoots.map((root) => (
                <BrandMonoText key={root} style={[styles.metaText, { color: tokens.textSecondary }]}>
                  {root}
                </BrandMonoText>
              ))}
            </View>
          ) : null}
        </ScrollView>
      </>
    );
  };

  const renderGeneral = () => {
    const themeOptions: readonly { id: ThemePreference; label: string }[] = [
      { id: "auto", label: copy.theme.auto },
      { id: "light", label: copy.theme.light },
      { id: "dark", label: copy.theme.dark },
    ];
    const notifOptions: readonly { id: NotificationMode; label: string }[] = [
      { id: "all", label: rooms.meNotifAllShort },
      { id: "action_only", label: rooms.meNotifActionShort },
      { id: "off", label: rooms.meNotifOffShort },
    ];

    return (
      <>
        {renderSubHeader(rooms.meGeneralTag, rooms.meSettingsTitle, "root")}
        <ScrollView contentContainerStyle={styles.content}>
          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <Text style={[styles.groupTitle, { color: tokens.accentText }]}>{rooms.meAppearanceTag}</Text>
            <View style={styles.segRow}>
              {themeOptions.map((opt) => {
                const active = themePref === opt.id;
                return (
                  <Pressable
                    key={opt.id}
                    onPress={() => setThemePref(opt.id)}
                    style={[
                      styles.segBtn,
                      {
                        borderColor: active ? tokens.accentBorder : tokens.border,
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgPanel,
                      },
                    ]}
                  >
                    <Text style={[styles.smallBtnText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={[styles.panel, styles.groupSpacer, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
            <Pressable
              onPress={() => navigate("language")}
              style={[styles.flatRow, { borderBottomColor: tokens.border }]}
            >
              <Globe size={16} color={tokens.textSecondary} strokeWidth={1.75} />
              <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]}>
                {rooms.meLanguageTag}
              </Text>
              <Text style={[styles.rowVal, { color: tokens.textSecondary }]}>
                {copy.lang[localePref]}
              </Text>
              <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
            <Pressable
              onPress={() => navigate("network")}
              style={[styles.flatRow, { borderBottomColor: "transparent" }]}
            >
              <Activity size={16} color={tokens.textSecondary} strokeWidth={1.75} />
              <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]}>
                {rooms.meNetworkRow}
              </Text>
              <BrandMonoText style={[styles.rowVal, { color: tokens.textSecondary }]}>
                {liveMode === "ws" ? "WS" : liveMode === "sse" ? "SSE" : "--"}
              </BrandMonoText>
              <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
          </View>

          <View style={styles.section}>
            <Text style={[styles.groupTitle, { color: tokens.accentText }]}>{rooms.meNotifTag}</Text>
            <View style={styles.segRow}>
              {notifOptions.map((opt) => {
                const active = notifMode === opt.id;
                return (
                  <Pressable
                    key={opt.id}
                    onPress={() => setNotifMode(opt.id)}
                    style={[
                      styles.segBtn,
                      {
                        borderColor: active ? tokens.accentBorder : tokens.border,
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgPanel,
                      },
                    ]}
                  >
                    <Text style={[styles.smallBtnText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </ScrollView>
      </>
    );
  };

  const renderLanguage = () => {
    const localeOptions: readonly UiLocalePreference[] = ["auto", ...SUPPORTED_LOCALE_CODES];
    return (
      <>
        {renderSubHeader(rooms.meLanguageTag, rooms.meGeneralTag, "general")}
        <ScrollView contentContainerStyle={styles.content}>
          <View style={[styles.panel, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
            {localeOptions.map((code, idx) => {
              const active = localePref === code;
              return (
                <Pressable
                  key={code}
                  onPress={() => {
                    setLocalePref(code);
                    navigate("general");
                  }}
                  style={[
                    styles.flatRow,
                    { borderBottomColor: idx === localeOptions.length - 1 ? "transparent" : tokens.border },
                  ]}
                >
                  <Text style={[styles.rowLabel, styles.flex, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                    {copy.lang[code]}
                  </Text>
                  {active ? <View style={[styles.activeDot, { backgroundColor: tokens.accent }]} /> : null}
                </Pressable>
              );
            })}
          </View>
        </ScrollView>
      </>
    );
  };

  const renderNetwork = () => {
    const routeOptions: readonly { id: "auto" | "p2p_prefer" | "relay_only"; label: string; desc: string }[] = [
      { id: "auto", label: rooms.meRouteAutoLabel, desc: rooms.meRouteAutoDesc },
      { id: "p2p_prefer", label: rooms.meRouteP2pPreferLabel, desc: rooms.meRouteP2pPreferDesc },
      { id: "relay_only", label: rooms.meRouteRelayOnlyLabel, desc: rooms.meRouteRelayOnlyDesc },
    ];
    return (
      <>
        {renderSubHeader(rooms.meNetworkRow, rooms.meGeneralTag, "general")}
        <ScrollView contentContainerStyle={styles.content}>
          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <Text style={[styles.groupTitle, { color: tokens.accentText }]}>{rooms.meNetworkDiagTag}</Text>
            <View style={styles.betweenRow}>
              <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
                {`${copy.workbench.rttModeLabel}: ${liveMode === "ws" ? "WS" : liveMode === "sse" ? "SSE" : copy.workbench.rttOffline}`}
              </Text>
              <BrandMonoText weight="medium" style={[styles.rowVal, { color: tokens.accentText }]}>
                {lastRttMs !== null ? `${lastRttMs}ms` : "--"}
              </BrandMonoText>
            </View>
            <View style={styles.btnPair}>
              <Pressable
                onPress={async () => {
                  setProbingNet(true);
                  await probeConnection();
                  setProbingNet(false);
                }}
                style={[styles.secondaryBtn, { flex: 1, borderColor: tokens.accentBorder, backgroundColor: tokens.accentSoftBg }]}
              >
                {probingNet ? (
                  <ActivityIndicator size="small" color={tokens.accentText} />
                ) : (
                  <Text style={[styles.smallBtnText, { color: tokens.accentText }]}>
                    {copy.workbench.rttTestBtn}
                  </Text>
                )}
              </Pressable>
              <Pressable
                onPress={() => reconnectNow()}
                style={[styles.primaryBtn, { flex: 1, backgroundColor: tokens.accent }]}
              >
                <Text style={[styles.primaryBtnText, { color: tokens.accentForeground }]}>
                  {copy.nav.refresh}
                </Text>
              </Pressable>
            </View>
          </View>

          <View style={styles.section}>
            <Text style={[styles.groupTitle, { color: tokens.accentText }]}>{rooms.meNetworkPrefTag}</Text>
            {routeOptions.map((opt) => {
              const active = routePref === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  onPress={() => void updateServerPreferences({ routePref: opt.id })}
                  style={[
                    styles.routeOption,
                    {
                      borderColor: active ? tokens.accentBorder : tokens.border,
                      backgroundColor: active ? tokens.accentSoftBg : tokens.bgPanel,
                    },
                  ]}
                >
                  <Text style={[styles.rowLabel, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                    {opt.label}
                  </Text>
                  <Text style={[styles.metaText, { color: tokens.textSecondary }]}>{opt.desc}</Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>
      </>
    );
  };

  const renderAbout = () => {
    const updateInfo = hostUpdateInfo;
    const summaryText = hostSummaryText;
    const notesList = hostNotesList;

    const diagnosticsPayload = buildSanitizedDiagnostics({
      version: ver.versionName,
      platform: "android",
      channel,
      transport: liveMode === "ws" || liveMode === "sse" ? "relay" : "local",
      latencyMs: lastRttMs,
      lang: copy.langCode,
    });

    const nativeStatusText = (() => {
      const st = String(appUpdateState.status || "").toLowerCase();
      if (st === "checking") return copy.workbench.appUpdateChecking;
      if (st === "downloading") {
        return `${copy.workbench.appUpdateDownloading} ${Math.round(Number(appUpdateState.progress || 0))}%`;
      }
      if (st === "verifying") return copy.workbench.appUpdateVerifying;
      if (st === "installing") return copy.workbench.appUpdateInstalling;
      if (st === "available" && appUpdateState.latestVersion) {
        return `${copy.workbench.appUpdateAvailable}: ${appUpdateState.latestVersion}`;
      }
      if (st === "up_to_date") return copy.workbench.appUpdateUpToDate;
      if (st === "error") return appUpdateState.error || copy.workbench.appUpdateFailed;
      return "";
    })();

    return (
      <>
        {renderSubHeader(rooms.meAboutTag, rooms.meSettingsTitle, "root")}
        <ScrollView contentContainerStyle={styles.content}>
          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <Text style={[styles.groupTitle, { color: tokens.textSecondary }]}>{rooms.meVersionRow}</Text>
            <BrandMonoText weight="medium" style={[styles.valueText, { color: tokens.textPrimary }]}>
              {`LocalMCP v${ver.versionName} (${ver.versionCode}) · ${Math.round(displayInfo.refreshRate)} Hz`}
            </BrandMonoText>
            <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
              {copy.workbench.appUpdateChannelLabel}
            </Text>
            <View style={styles.segRow}>
              {(["preview", "stable"] as const).map((ch) => {
                const active = channel === ch;
                return (
                  <Pressable
                    key={ch}
                    onPress={() => void switchChannel(ch)}
                    style={[
                      styles.segBtn,
                      {
                        borderColor: active ? tokens.accentBorder : tokens.border,
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgPanel,
                      },
                    ]}
                  >
                    <Text style={[styles.smallBtnText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                      {ch === "preview"
                        ? copy.workbench.appUpdateChannelPreview
                        : copy.workbench.appUpdateChannelStable}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            {nativeStatusText ? (
              <Text style={[styles.metaText, { color: tokens.accentText }]}>{nativeStatusText}</Text>
            ) : null}
            <Pressable
              onPress={() => {
                if (hasNativeUpdate) {
                  void LmcpBridge.startAppUpdate();
                } else {
                  void LmcpBridge.checkForAppUpdate(true);
                  showToast(copy.workbench.appUpdateChecking, "info");
                }
              }}
              style={[styles.primaryBtn, { backgroundColor: tokens.accent }]}
            >
              <Text style={[styles.primaryBtnText, { color: tokens.accentForeground }]}>
                {hasNativeUpdate ? copy.workbench.appUpdateNow : copy.workbench.appUpdateCheck}
              </Text>
            </Pressable>
          </View>

          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <View style={styles.betweenRow}>
              <Text style={[styles.groupTitle, { color: tokens.accentText }]}>{rooms.meWhatsNewTag}</Text>
              <Pressable
                disabled={checkingHost}
                onPress={async () => {
                  setCheckingHost(true);
                  const res = await checkHostUpdate();
                  setCheckingHost(false);
                  if (res.ok) {
                    const hasUpdate =
                      res.status?.state === "available" ||
                      Boolean(
                        res.status?.updateInfo?.latestVersion &&
                          res.status?.currentVersion &&
                          res.status.updateInfo.latestVersion !== res.status.currentVersion
                      );
                    showToast(
                      hasUpdate ? copy.workbench.appUpdateAvailable : rooms.meUpToDate,
                      "ok"
                    );
                  } else {
                    showToast(res.error || copy.workbench.hostUpdateCheckFailedToast, "error");
                  }
                }}
              >
                <Text style={[styles.metaText, { color: tokens.accentText }]}>
                  {checkingHost ? copy.workbench.appUpdateChecking : copy.workbench.appUpdateCheck}
                </Text>
              </Pressable>
            </View>
            {updateInfo?.latestVersion ? (
              <View style={styles.inlineRow}>
                <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
                  {copy.workbench.hostUpdateTag}
                </Text>
                <BrandMonoText weight="medium" style={[styles.rowVal, { color: tokens.textPrimary }]}>
                  {`v${updateInfo.latestVersion}`}
                </BrandMonoText>
              </View>
            ) : null}
            {summaryText ? (
              <Text style={[styles.metaText, { color: tokens.textSecondary }]}>{summaryText}</Text>
            ) : null}
            {notesList.length > 0 ? (
              <>
                {(notesExpanded ? notesList : notesList.slice(0, 3)).map((note, idx) => (
                  <Text key={idx} style={[styles.metaText, { color: tokens.textPrimary }]}>
                    {`· ${note}`}
                  </Text>
                ))}
                {notesList.length > 3 ? (
                  <Pressable onPress={() => setNotesExpanded((v) => !v)}>
                    <Text style={[styles.metaText, { color: tokens.accentText }]}>
                      {notesExpanded ? rooms.releaseNotesCollapse : rooms.releaseNotesExpand}
                    </Text>
                  </Pressable>
                ) : null}
              </>
            ) : (
              <Text style={[styles.metaText, { color: tokens.textSecondary }]}>{rooms.meUpToDate}</Text>
            )}
          </View>

          <View style={[styles.panel, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
            <Pressable
              onPress={() => {
                void LmcpBridge.copyToClipboard(diagnosticsPayload).then((ok) => {
                  showToast(
                    ok ? rooms.meCopiedDiagnosticsToast : rooms.meCopyDiagnosticsFailedToast,
                    ok ? "ok" : "error"
                  );
                });
              }}
              style={[styles.flatRow, { borderBottomColor: tokens.border }]}
            >
              <Copy size={16} color={tokens.textSecondary} strokeWidth={1.75} />
              <View style={styles.flex}>
                <Text style={[styles.rowLabel, { color: tokens.textPrimary }]}>
                  {rooms.meCopyDiagnosticsTitle}
                </Text>
                <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
                  {rooms.meCopyDiagnosticsSub}
                </Text>
              </View>
              <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
            <Pressable
              onPress={() => void LmcpBridge.openExternalUrl(buildReportIssueUrl(diagnosticsPayload))}
              style={[styles.flatRow, { borderBottomColor: "transparent" }]}
            >
              <ExternalLink size={16} color={tokens.textSecondary} strokeWidth={1.75} />
              <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]}>
                {rooms.meReportIssueTitle}
              </Text>
              <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
          </View>
        </ScrollView>
      </>
    );
  };

  const renderDevicesSub = () => (
    <>
      {renderSubHeader(rooms.meDevicesRow, rooms.mePolicyTag, "policy")}
      <ScrollView contentContainerStyle={styles.content}>
        <View style={[styles.panel, styles.groupSpacer, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
          {devices.map((dev, idx) => (
            <Pressable
              key={dev.deviceId}
              onPress={() => setActiveTab("connect")}
              style={[
                styles.flatRow,
                { borderBottomColor: idx === devices.length - 1 ? "transparent" : tokens.border },
              ]}
            >
              <Text style={[styles.rowLabel, styles.flex, { color: tokens.textPrimary }]} numberOfLines={1}>
                {formatCleanDeviceName(dev.alias || dev.deviceId, dev.deviceId)}
              </Text>
              {dev.deviceId === activeDevice?.deviceId ? (
                <Text style={[styles.rowVal, { color: tokens.accentText }]}>
                  {rooms.connectActiveBadge}
                </Text>
              ) : null}
              <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
          ))}
        </View>
      </ScrollView>
    </>
  );

  const renderAutomationSub = () => {
    const pending = pendingQuestions.filter(isPendingAsk);
    return (
      <>
        {renderSubHeader(rooms.meAutomationRow, rooms.mePolicyTag, "policy")}
        <ScrollView contentContainerStyle={styles.content}>
          <View style={styles.section}>
            <Text style={[styles.groupTitle, { color: tokens.accentText }]}>{rooms.askInboxTag}</Text>
            {pending.length === 0 ? (
              <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
                {rooms.askInboxEmpty}
              </Text>
            ) : (
              pending.map((q, idx) => {
                const qid = String(q.id || q.questionId || `q_${idx}`);
                const qTitle = String(q.title || q.question || "");
                const qDesc = String(q.contextSummary || q.question || "");
                return (
                  <Pressable
                    key={qid}
                    onPress={() => setQuestionsSheetOpen(true)}
                    style={[styles.shareCard, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}
                  >
                    <View style={styles.betweenRow}>
                      <View style={styles.flex}>
                        <Text style={[styles.rowLabel, { color: tokens.textPrimary }]}>
                          {qTitle}
                        </Text>
                        <Text style={[styles.metaText, { color: tokens.textSecondary }]}>
                          {qDesc}
                        </Text>
                      </View>
                      <ChevronRight size={16} color={tokens.textSecondary} strokeWidth={1.75} />
                    </View>
                  </Pressable>
                );
              })
            )}
          </View>
        </ScrollView>
      </>
    );
  };

  const aboutUpdateNode = subview === "about" ? renderAbout() : null;

  return (
    <Animated.View
      style={[
        styles.root,
        { backgroundColor: tokens.bgApp, transform: [{ translateX: slideAnim }] },
      ]}
    >
      {subview === "root"
        ? renderRoot()
        : subview === "policy"
          ? renderPolicy()
          : subview === "devices"
            ? renderDevicesSub()
            : subview === "automation"
              ? renderAutomationSub()
              : subview === "temp-files"
                ? renderTempFiles()
                : subview === "perms"
                  ? renderPerms()
                  : subview === "general"
                    ? renderGeneral()
                    : subview === "language"
                      ? renderLanguage()
                      : subview === "network"
                        ? renderNetwork()
                        : aboutUpdateNode}

      <BottomSheet
        visible={logoutConfirmOpen}
        onClose={() => setLogoutConfirmOpen(false)}
        tokens={tokens}
        title={copy.auth.logout}
        closeLabel={copy.protocolPair.closeLabel}
      >
        <View style={styles.sheetBody}>
          <View style={styles.btnPair}>
            <Pressable
              onPress={() => setLogoutConfirmOpen(false)}
              style={[styles.secondaryBtn, { flex: 1, borderColor: tokens.border, backgroundColor: tokens.bgPanel }]}
            >
              <Text style={[styles.smallBtnText, { color: tokens.textPrimary }]}>{copy.protocolPair.cancelBtn}</Text>
            </Pressable>
            <Pressable
              onPress={async () => {
                setLogoutConfirmOpen(false);
                await disconnectCurrentDevice();
              }}
              style={[styles.primaryBtn, { flex: 1, backgroundColor: tokens.statusError }]}
            >
              <Text style={[styles.primaryBtnText, { color: tokens.bgPanel }]}>{copy.protocolPair.confirmBtn}</Text>
            </Pressable>
          </View>
        </View>
      </BottomSheet>

      <QuotaSheet
        visible={quotaOpen}
        onClose={() => setQuotaOpen(false)}
        tokens={tokens}
        copy={copy}
        quotaTelemetry={quotaTelemetry}
        quotaEngines={quotaEngines}
        engines={engines}
        onRefresh={refreshQuota}
      />

      <WorkspaceFilePickerSheet
        visible={filePickerOpen}
        cwd={pickerCwd}
        tokens={tokens}
        copy={copy}
        fetchFiles={fetchWorkspaceFiles}
        onPickFile={(relPath) => {
          const full = pickerCwd
            ? `${pickerCwd.replace(/[\\/]+$/, "")}/${relPath.replace(/^[\\/]+/, "")}`
            : relPath;
          setTempPath(full);
          setFilePickerOpen(false);
        }}
        onClose={() => setFilePickerOpen(false)}
      />

      <PendingQuestionsSheet
        visible={questionsSheetOpen}
        onClose={() => setQuestionsSheetOpen(false)}
        tokens={tokens}
        copy={copy}
        pendingQuestions={pendingQuestions}
        waitingSessions={sessions.filter((s) => s.status === "waiting" || Boolean(s.pendingPermission) || Boolean(s.pendingQuestion))}
        onAnswer={answerQuestion}
        onDismiss={dismissQuestion}
        onRespondPermission={respondSessionPermission}
        onReplySessionQuestion={replySessionPendingQuestion}
        onOpenSession={(sid, did) => {
          setQuestionsSheetOpen(false);
          void openSession(sid, did);
        }}
      />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  content: {
    paddingBottom: 24,
  },
  topHeader: {
    height: 48,
    paddingHorizontal: 14,
    justifyContent: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  subHeader: {
    height: 48,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingVertical: 6,
    paddingRight: 4,
  },
  crumbParent: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  crumbSep: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  subTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: "600",
  },
  groupSpacer: {
    marginBottom: 10,
  },
  panel: {
    paddingHorizontal: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  flatRow: {
    minHeight: 50,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  permRow: {
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  section: {
    paddingHorizontal: 14,
    paddingVertical: 14,
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  groupTitle: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  rowLabel: {
    fontSize: 14,
    fontWeight: "600",
  },
  rowVal: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  valueText: {
    fontSize: 14,
  },
  metaText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  badgeText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  activeDot: {
    width: 8,
    height: 8,
    borderRadius: 999,
  },
  segRow: {
    flexDirection: "row",
    gap: 6,
  },
  segBtn: {
    flex: 1,
    height: 36,
    borderWidth: 1,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 4,
  },
  btnPair: {
    flexDirection: "row",
    gap: 8,
  },
  primaryBtn: {
    height: 38,
    borderRadius: 3,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  secondaryBtn: {
    height: 38,
    borderWidth: 1,
    borderRadius: 3,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  smallBtnText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  input: {
    height: 40,
    borderWidth: 1,
    borderRadius: 3,
    paddingHorizontal: 10,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  textarea: {
    minHeight: 110,
    borderWidth: 1,
    borderRadius: 3,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  iconSquareBtn: {
    width: 40,
    height: 40,
    borderWidth: 1,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  warnBox: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 3,
  },
  shareCard: {
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderRadius: 3,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  actBtn: {
    height: 32,
    borderWidth: 1,
    borderRadius: 3,
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  actBtnText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  qrWrap: {
    alignSelf: "center",
    padding: 10,
    borderRadius: 3,
  },
  routeOption: {
    padding: 10,
    borderWidth: 1,
    borderRadius: 3,
    gap: 4,
  },
  inlineRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  betweenRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  sheetBody: {
    paddingHorizontal: 16,
    paddingBottom: 18,
    gap: 12,
  },
  flex: {
    flex: 1,
    minWidth: 0,
  },
  ttlMonoText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
});
