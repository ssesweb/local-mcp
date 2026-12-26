import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  AppState,
  BackHandler,
  Easing,
  Platform,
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
  KeyRound,
  Link2,
  Plus,
  QrCode,
  Radar,
  RefreshCw,
  Shield,
  Sliders,
  Trash2,
} from "lucide-react-native";
import {
  DESIGN_METRICS,
  formatCleanDeviceName,
  groupDevicesByOs,
  resolveDeviceOsKey,
} from "@localmcp/client-core";
import { BottomSheet } from "../components/BottomSheet";
import { BrandMonoText } from "../components/BrandMonoText";
import { DeviceOsIcon } from "../components/DeviceOsIcon";
import { LmcpBridge, lmcpEventEmitter } from "../native/bridge";
import { useAppStore, type PeerDeviceEntry } from "../state/AppStore";

interface LanPeer {
  readonly deviceId?: string;
  readonly name?: string;
  readonly origin?: string;
  readonly platform?: string;
}

interface StandaloneNodeStatus {
  readonly enabled?: boolean;
  readonly running?: boolean;
  readonly paused?: boolean;
  readonly port?: number;
  readonly mcpUrl?: string;
  readonly lanUrl?: string;
  readonly tunnelMode?: string;
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly permission?: string;
  readonly accessibility?: boolean;
  readonly accessibilityConfigured?: boolean;
  readonly batteryIgnored?: boolean;
  readonly notificationsEnabled?: boolean;
  readonly storageGranted?: boolean;
  readonly shizukuInstalled?: boolean;
  readonly sensitiveGuardEnabled?: boolean;
  readonly showOverlayEnabled?: boolean;
  readonly passwordGuardEnabled?: boolean;
  readonly cfHostname?: string;
  readonly cfAuthorized?: boolean;
  readonly cfTokenSet?: boolean;
  readonly authUrl?: string;
  readonly lastError?: string;
}

interface MergedDeviceItem {
  readonly rowId: string;
  readonly deviceId: string;
  readonly alias: string;
  readonly note: string;
  readonly origin: string;
  readonly publicUrl: string;
  readonly platform: string;
  readonly osLabel: string;
  readonly online: boolean;
  readonly isSelf: boolean;
  readonly isLocalNode: boolean;
  readonly isPeerManaged: boolean;
  readonly isSaved: boolean;
  readonly permission: "full" | "readonly";
  readonly ownerAccess: boolean;
  readonly rttMs: number | null;
  readonly secretKey?: string;
  readonly raw: Record<string, unknown>;
}

type ConnectSubview =
  | { readonly kind: "root" }
  | { readonly kind: "device"; readonly deviceId: string }
  | { readonly kind: "node" };

function normalizeTunnelMode(raw: string | undefined): string {
  const mode = String(raw || "none").trim().toLowerCase() || "none";
  if (mode === "cloudflare_token") return "cloudflare_auth";
  if (mode === "frp") return "frp_custom";
  return mode;
}

function maskHost(rawUrl: string): string {
  return String(rawUrl || "").trim().replace(/^https?:\/\//i, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
}

function isSafeAuthUrl(raw: string): boolean {
  return /^https:\/\/(?:(?:login\.)?tailscale\.com|dash\.cloudflare\.com)\/[^\s"'<>]+$/i.test(
    String(raw || "").trim()
  );
}

export function ConnectScreen() {
  const {
    copy,
    tokens,
    devices,
    peerDevices,
    activeDevice,
    connectionState,
    liveMode,
    lastRttMs,
    refreshPeers,
    switchDevice,
    removeDevice,
    removePeerDevice,
    updateSavedDeviceMeta,
    updatePeerDevice,
    pingDeviceLatency,
    pairDevice,
    probeConnection,
    pendingDeepLinkPair,
    consumePendingDeepLinkPair,
    showToast,
  } = useAppStore();
  const rooms = copy.workbench.rooms;
  const pCopy = copy.workbench.peers;

  const [subview, setSubview] = useState<ConnectSubview>({ kind: "root" });
  const slideAnim = useRef(new Animated.Value(0)).current;
  const [lanPeers, setLanPeers] = useState<readonly LanPeer[]>([]);
  const [nodeStatus, setNodeStatus] = useState<StandaloneNodeStatus>({});
  const [tunnelSheetOpen, setTunnelSheetOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [manualUrl, setManualUrl] = useState("");
  const [manualKey, setManualKey] = useState("");
  const [manualKeyOpen, setManualKeyOpen] = useState(false);
  const [manualBusy, setManualBusy] = useState(false);
  const [connectError, setConnectError] = useState("");
  const [probing, setProbing] = useState(false);
  const [probingId, setProbingId] = useState("");
  const [probeMap, setProbeMap] = useState<Readonly<Record<string, number>>>({});
  const [cfHostname, setCfHostname] = useState("");
  const [cfTokenOpen, setCfTokenOpen] = useState(false);
  const [cfToken, setCfToken] = useState("");
  const [cfBusy, setCfBusy] = useState(false);

  const [nameDraft, setNameDraft] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [metaSaving, setMetaSaving] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<MergedDeviceItem | null>(null);
  const [removing, setRemoving] = useState(false);
  const [rotateConfirmOpen, setRotateConfirmOpen] = useState(false);

  const refreshNodeStatus = useCallback(async () => {
    try {
      const raw = await LmcpBridge.getStandaloneNodeStatusJson();
      const parsed = JSON.parse(raw || "{}") as StandaloneNodeStatus;
      setNodeStatus(parsed || {});
      setCfHostname((prev) => (prev ? prev : String(parsed?.cfHostname || "")));
    } catch {
      // ignore parse failure
    }
  }, []);

  const navigateSubview = useCallback(
    (next: ConnectSubview) => {
      slideAnim.setValue(next.kind === "root" ? -12 : 12);
      setSubview(next);
      Animated.timing(slideAnim, {
        toValue: 0,
        duration: 180,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start();
    },
    [slideAnim]
  );

  useEffect(() => {
    if (subview.kind === "root") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      navigateSubview({ kind: "root" });
      return true;
    });
    return () => sub.remove();
  }, [subview.kind, navigateSubview]);

  useEffect(() => {
    if (!pendingDeepLinkPair) return;
    const raw = consumePendingDeepLinkPair();
    if (raw) {
      setManualUrl(raw);
      setAddOpen(true);
      navigateSubview({ kind: "root" });
    }
  }, [pendingDeepLinkPair, consumePendingDeepLinkPair, navigateSubview]);

  useEffect(() => {
    void refreshNodeStatus();
    void refreshPeers();
    void LmcpBridge.startLanDiscovery();
    const peerSub = lmcpEventEmitter?.addListener("lmcpLanPeersChanged", (raw: unknown) => {
      try {
        const list = JSON.parse(String(raw ?? ""));
        if (Array.isArray(list)) setLanPeers(list as LanPeer[]);
      } catch {
        // ignore parse failure
      }
    });
    const appSub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void refreshNodeStatus();
      }
    });
    return () => {
      peerSub?.remove();
      appSub.remove();
      void LmcpBridge.stopLanDiscovery();
    };
  }, [refreshNodeStatus, refreshPeers]);

  const tunnelGroups = useMemo(
    () => [
      {
        label: rooms.nodeTunnelGroupTemp,
        options: [
          { id: "auto", label: rooms.nodeTunnelAuto },
          { id: "cloudflare_quick", label: rooms.nodeTunnelCf },
          { id: "tunnl_gg", label: "Tunnl.gg" },
          { id: "localhost_run", label: "localhost.run" },
        ],
      },
      {
        label: rooms.nodeTunnelGroupFixed,
        options: [
          { id: "cloudflare_auth", label: rooms.nodeTunnelCfAuth },
          { id: "tailscale_funnel", label: rooms.nodeTunnelFunnel },
          { id: "frp_custom", label: rooms.nodeTunnelFrp },
        ],
      },
      {
        label: rooms.nodeTunnelGroupLocal,
        options: [{ id: "none", label: rooms.nodeTunnelLocal }],
      },
    ],
    [rooms]
  );

  const normalizedMode = normalizeTunnelMode(nodeStatus.tunnelMode);
  const currentTunnelLabel = useMemo(() => {
    for (const grp of tunnelGroups) {
      const hit = grp.options.find((opt) => opt.id === normalizedMode);
      if (hit) return hit.label;
    }
    return rooms.nodeTunnelLocal;
  }, [tunnelGroups, normalizedMode, rooms.nodeTunnelLocal]);

  const nodeEnabled = Boolean(nodeStatus.enabled);
  const nodeRunning = Boolean(nodeStatus.running);
  const nodePaused = Boolean(nodeStatus.paused);
  const nodeUrl = String(nodeStatus.mcpUrl || "").trim();
  const nodeLanUrl = String(nodeStatus.lanUrl || "").trim();
  const isNodeLanMode =
    !normalizedMode || normalizedMode === "none" || normalizedMode === "local" || normalizedMode === "off";
  const nodeDisplayUrl = nodeUrl || (isNodeLanMode ? nodeLanUrl : "");
  const nodeDeviceId = String(nodeStatus.deviceId || "").trim();
  const nodeIsOnline = Boolean(nodeEnabled && (nodeUrl || (nodeRunning && isNodeLanMode)));
  const nodePerm = nodeStatus.permission === "readwrite" ? "readwrite" : "readonly";
  const nodeA11y = Boolean(nodeStatus.accessibility);
  const nodeA11yConfigured = Boolean(nodeStatus.accessibilityConfigured);
  const nodeBatteryOk = Boolean(nodeStatus.batteryIgnored);
  const nodeNotifOk = Boolean(nodeStatus.notificationsEnabled);
  const nodeStorageOk = Boolean(nodeStatus.storageGranted);
  const nodeShizukuInstalled = Boolean(nodeStatus.shizukuInstalled);
  const nodeSensitiveGuard = nodeStatus.sensitiveGuardEnabled !== false;
  const nodeShowOverlay = nodeStatus.showOverlayEnabled !== false;
  const nodePasswordGuard = nodeStatus.passwordGuardEnabled !== false;
  const nodeAuthUrl = String(nodeStatus.authUrl || "").trim();
  const hasAuthLink = nodeEnabled && isSafeAuthUrl(nodeAuthUrl);
  const isCfAuth = hasAuthLink && /^https:\/\/dash\.cloudflare\.com\//i.test(nodeAuthUrl);
  const rawNodeErr = String(nodeStatus.lastError || "").trim();
  const nodeErr = useMemo(() => {
    if (!rawNodeErr) return "";
    if (/netlinkrib|route ip\+net.*permission denied|network interface lookup/i.test(rawNodeErr)) {
      return rooms.nodeNetlinkErrorHint;
    }
    if (/https must be enabled|magicdns|enable https/i.test(rawNodeErr)) {
      return rooms.nodeFunnelHttpsHint;
    }
    if (/funnel.*not available|funnel.*node attribute|funnel acl/i.test(rawNodeErr)) {
      return rooms.nodeFunnelAclHint;
    }
    return rawNodeErr;
  }, [rawNodeErr, rooms]);

  const nodeNeedsAttention =
    nodeEnabled && (nodePaused || !nodeA11y || !nodeBatteryOk || !nodeStorageOk);

  const nodeStateLabel = nodeErr
    ? rooms.nodeStateError
    : !nodeEnabled
      ? rooms.nodeStateOff
      : nodePaused
        ? rooms.nodeStatePaused
        : hasAuthLink
          ? isCfAuth
            ? rooms.nodeCfLoginRequired
            : rooms.nodeLoginRequired
          : nodeIsOnline
            ? rooms.nodeStateOnline
            : rooms.nodeStateStarting;

  const nodeDotColor = nodeErr
    ? tokens.statusError
    : nodeEnabled && nodePaused
      ? tokens.statusWaiting
      : hasAuthLink
        ? tokens.accent
        : nodeIsOnline
          ? tokens.statusRunning
          : nodeEnabled
            ? tokens.accent
            : tokens.textSecondary;

  const mergedDevices = useMemo<readonly MergedDeviceItem[]>(() => {
    const map = new Map<string, MergedDeviceItem>();
    for (const dev of devices) {
      const id = String(dev.deviceId || "").trim();
      if (!id) continue;
      const raw = dev as unknown as Record<string, unknown>;
      const isActive = id === activeDevice?.deviceId;
      const probed = probeMap[id];
      const rtt =
        typeof probed === "number"
          ? probed
          : isActive && lastRttMs !== null
            ? lastRttMs
            : null;
      map.set(id, {
        rowId: id,
        deviceId: id,
        alias: String(dev.alias || id),
        note: String((raw.note as string) || ""),
        origin: String(dev.origin || ""),
        publicUrl: String((raw.publicUrl as string) || ""),
        platform: String(dev.platform || ""),
        osLabel: String(dev.platform || ""),
        online: isActive ? connectionState === "online" : Boolean(raw.online ?? true),
        isSelf: false,
        isLocalNode: Boolean(nodeDeviceId && id === nodeDeviceId),
        isPeerManaged: false,
        isSaved: true,
        permission: "full",
        ownerAccess: false,
        rttMs: rtt,
        secretKey: String(dev.token || ""),
        raw,
      });
    }

    for (const peer of peerDevices as readonly PeerDeviceEntry[]) {
      if (!peer || peer.contactType === "contact") continue;
      const id = String(peer.deviceId || "").trim();
      if (!id) continue;
      const existing = map.get(id);
      const probed = probeMap[id];
      const peerRtt =
        typeof probed === "number"
          ? probed
          : typeof peer.rttMs === "number"
            ? peer.rttMs
            : typeof peer.lastRttMs === "number"
              ? peer.lastRttMs
              : existing?.rttMs ?? null;
      map.set(id, {
        rowId: id,
        deviceId: id,
        alias: String(peer.alias || peer.name || peer.hostname || existing?.alias || id),
        note: String(peer.note || peer.contactProfile?.note || existing?.note || ""),
        origin: String(peer.origin || peer.publicUrl || existing?.origin || ""),
        publicUrl: String(peer.publicUrl || existing?.publicUrl || ""),
        platform: String(peer.platform || peer.osLabel || existing?.platform || ""),
        osLabel: String(peer.osLabel || peer.platform || existing?.osLabel || ""),
        online: Boolean(peer.online || peer.status === "online" || existing?.online),
        isSelf: Boolean(peer.isSelf),
        isLocalNode: Boolean(existing?.isLocalNode || (nodeDeviceId && id === nodeDeviceId)),
        isPeerManaged: !peer.isSelf,
        isSaved: Boolean(existing?.isSaved),
        permission: peer.permission === "readonly" ? "readonly" : "full",
        ownerAccess: Boolean(peer.ownerAccess),
        rttMs: peerRtt,
        secretKey: existing?.secretKey,
        raw: { ...(existing?.raw || {}), ...(peer as unknown as Record<string, unknown>) },
      });
    }

    if (nodeDeviceId && !map.has(nodeDeviceId)) {
      map.set(nodeDeviceId, {
        rowId: nodeDeviceId,
        deviceId: nodeDeviceId,
        alias: String(nodeStatus.deviceName || rooms.nodeCardTitle),
        note: "",
        origin: nodeDisplayUrl,
        publicUrl: nodeUrl,
        platform: "android",
        osLabel: "Android",
        online: nodeIsOnline,
        isSelf: true,
        isLocalNode: true,
        isPeerManaged: false,
        isSaved: false,
        permission: nodePerm === "readwrite" ? "full" : "readonly",
        ownerAccess: false,
        rttMs: null,
        raw: { deviceId: nodeDeviceId, platform: "android", alias: nodeStatus.deviceName || "" },
      });
    }

    return Array.from(map.values());
  }, [
    devices,
    peerDevices,
    activeDevice?.deviceId,
    probeMap,
    lastRttMs,
    connectionState,
    nodeDeviceId,
    nodeStatus.deviceName,
    nodeDisplayUrl,
    nodeUrl,
    nodeIsOnline,
    nodePerm,
    rooms.nodeCardTitle,
  ]);

  const deviceGroups = useMemo(() => {
    const rawList = mergedDevices.map((d) => ({
      ...d.raw,
      __item: d,
      platform: d.platform || d.osLabel || resolveDeviceOsKey(d.raw),
    }));
    return groupDevicesByOs(rawList);
  }, [mergedDevices]);

  const activeDetailDev = useMemo(() => {
    if (subview.kind !== "device") return null;
    return mergedDevices.find((d) => d.deviceId === subview.deviceId) || null;
  }, [subview, mergedDevices]);

  useEffect(() => {
    if (!activeDetailDev) return;
    setNameDraft(activeDetailDev.alias);
    setNoteDraft(activeDetailDev.note);
  }, [activeDetailDev?.deviceId, activeDetailDev?.alias, activeDetailDev?.note]);

  const handleScan = async () => {
    const res = await LmcpBridge.startQrScan();
    if (!res) return;
    const paired = await pairDevice(res);
    if (!paired.ok && paired.error) {
      setConnectError(paired.error);
      setAddOpen(true);
      showToast(paired.error, "error");
    } else if (paired.ok) {
      setConnectError("");
      showToast(rooms.connectPairSuccess, "ok");
    }
  };

  const handleManualPair = async () => {
    if (!manualUrl.trim()) {
      setConnectError(rooms.connectInvalidInput);
      showToast(rooms.connectInvalidInput, "warn");
      return;
    }
    setManualBusy(true);
    setConnectError("");
    const res = await pairDevice(manualUrl.trim(), manualKey.trim());
    setManualBusy(false);
    if (res.ok) {
      setManualUrl("");
      setManualKey("");
      setManualKeyOpen(false);
      setAddOpen(false);
      showToast(rooms.connectPairSuccess, "ok");
    } else {
      const msg = res.error || rooms.connectInvalidInput;
      setConnectError(msg);
      showToast(msg, "error");
    }
  };

  const handleProbeRoot = async () => {
    setProbing(true);
    await Promise.all([probeConnection(), refreshPeers(), refreshNodeStatus()]);
    setProbing(false);
  };

  const handlePingDevice = async (devId: string) => {
    setProbingId(devId);
    const ms = await pingDeviceLatency(devId);
    setProbingId("");
    if (typeof ms === "number") {
      setProbeMap((prev) => ({ ...prev, [devId]: ms }));
      showToast(copy.workbench.rttGood.replace("{ms}", String(ms)), "ok");
    } else {
      showToast(copy.workbench.rttOffline, "warn");
    }
  };

  const handleSaveMeta = async () => {
    if (!activeDetailDev) return;
    setMetaSaving(true);
    const trimmedAlias = nameDraft.trim();
    const trimmedNote = noteDraft.trim();
    let ok = false;
    if (activeDetailDev.isSaved) {
      ok = await updateSavedDeviceMeta(activeDetailDev.deviceId, {
        alias: trimmedAlias || activeDetailDev.alias,
        note: trimmedNote,
      });
    }
    if (activeDetailDev.isPeerManaged) {
      const peerRes = await updatePeerDevice(activeDetailDev.deviceId, {
        alias: trimmedAlias || activeDetailDev.alias,
        note: trimmedNote,
      });
      ok = ok || peerRes.ok;
    }
    setMetaSaving(false);
    if (ok) showToast(rooms.connectSavedToast, "ok");
  };

  const handleToggleNodeEnabled = async (next: boolean) => {
    const ok = await LmcpBridge.setStandaloneNodeEnabled(next, normalizedMode);
    if (!ok && next) showToast(rooms.nodeStartFailedTip, "error");
    setTimeout(() => void refreshNodeStatus(), 350);
  };

  const handleSelectTunnelMode = async (mode: string) => {
    setTunnelSheetOpen(false);
    await LmcpBridge.setStandaloneNodeTunnelMode(mode);
    setTimeout(() => void refreshNodeStatus(), 350);
  };

  const handleToggleNodePaused = async (nextPaused: boolean) => {
    const ok = await LmcpBridge.setStandaloneNodePaused(nextPaused);
    if (ok) {
      showToast(nextPaused ? rooms.nodePausedTip : rooms.nodeResumedTip, "ok");
    } else {
      showToast(rooms.nodePauseFailedTip, "error");
    }
    void refreshNodeStatus();
  };

  const handleSaveCf = async () => {
    setCfBusy(true);
    const ok = await LmcpBridge.setStandaloneNodeCfConfig(cfHostname.trim(), cfToken.trim());
    setCfBusy(false);
    if (ok) {
      setCfToken("");
      setCfTokenOpen(false);
      showToast(rooms.nodeCfSavedToast, "ok");
      void refreshNodeStatus();
    }
  };

  const handleResetCf = async () => {
    setCfBusy(true);
    const ok = await LmcpBridge.resetStandaloneNodeCfAuth();
    setCfBusy(false);
    if (ok) {
      setCfHostname("");
      setCfToken("");
      showToast(rooms.nodeCfResetToast, "ok");
      void refreshNodeStatus();
    }
  };

  const handleConfirmRemove = async () => {
    if (!removeTarget) return;
    setRemoving(true);
    let ok = false;
    if (removeTarget.isPeerManaged) {
      const res = await removePeerDevice(removeTarget.deviceId);
      ok = res.ok;
    }
    if (removeTarget.isSaved && devices.length > 1) {
      await removeDevice(removeTarget.deviceId);
      ok = true;
    }
    setRemoving(false);
    setRemoveTarget(null);
    if (ok) {
      showToast(rooms.connectDeviceRemoved, "ok");
      navigateSubview({ kind: "root" });
    }
  };

  const handleConfirmRotateNodeSecret = async () => {
    setRotateConfirmOpen(false);
    const ok = await LmcpBridge.rotateStandaloneNodeSecret();
    if (ok) {
      showToast(rooms.nodeSecretRotatedTip, "ok");
      void refreshNodeStatus();
    }
  };

  const renderDeviceRow = (item: MergedDeviceItem) => {
    const isActive = item.deviceId === activeDevice?.deviceId;
    const cleanName = formatCleanDeviceName(item.alias || item.deviceId, item.deviceId);
    const statusLabel = item.online
      ? item.rttMs !== null
        ? copy.workbench.rttGood.replace("{ms}", String(item.rttMs))
        : rooms.contactsOnlineTag
      : rooms.contactsOfflineTag;
    const hostShort = maskHost(item.origin || item.publicUrl);
    const subParts = item.note
      ? [item.note, ...(item.online && item.rttMs !== null ? [statusLabel] : [])]
      : [statusLabel, ...(hostShort ? [hostShort] : [])];

    return (
      <Pressable
        key={item.rowId}
        onPress={() => navigateSubview({ kind: "device", deviceId: item.deviceId })}
        style={[
          styles.deviceRow,
          {
            borderBottomColor: tokens.border,
            backgroundColor: isActive ? tokens.bgSecondary : "transparent",
          },
        ]}
      >
        {isActive ? <View style={[styles.activeRail, { backgroundColor: tokens.accent }]} /> : null}
        <DeviceOsIcon
          device={item.raw}
          size={18}
          color={isActive ? tokens.accentText : tokens.textSecondary}
        />
        <View style={styles.flex}>
          <Text style={[styles.rowTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
            {cleanName}
          </Text>
          <Text style={[styles.rowMeta, { color: tokens.textSecondary }]} numberOfLines={1}>
            {subParts.join(" · ")}
          </Text>
        </View>
        {isActive ? (
          <View style={[styles.activeBadge, { backgroundColor: tokens.accentSoftBg }]}>
            <Text style={[styles.badgeText, { color: tokens.accentText }]}>
              {rooms.connectActiveBadge}
            </Text>
          </View>
        ) : (
          <View
            style={[
              styles.stateDot,
              { backgroundColor: item.online ? tokens.statusRunning : tokens.textSecondary },
            ]}
          />
        )}
        <ChevronRight size={15} color={tokens.textSecondary} strokeWidth={1.75} />
      </Pressable>
    );
  };

  if (subview.kind === "node") {
    const sysRows = [
      {
        target: "accessibility",
        label: rooms.nodeA11yLabel,
        ok: nodeA11y,
        okText: rooms.nodeStatusOn,
        offText: nodeA11yConfigured ? rooms.nodeStatusUnbound : rooms.nodeStatusNeedSetup,
      },
      {
        target: "battery",
        label: rooms.nodeBatteryLabel,
        ok: nodeBatteryOk,
        okText: rooms.nodeStatusExempt,
        offText: rooms.nodeStatusNeedSetup,
      },
      {
        target: "notifications",
        label: rooms.nodeNotifLabel,
        ok: nodeNotifOk,
        okText: rooms.nodeStatusOn,
        offText: rooms.nodeStatusOff,
      },
      {
        target: "storage",
        label: rooms.nodeStorageLabel,
        ok: nodeStorageOk,
        okText: rooms.nodeStatusOn,
        offText: rooms.nodeStatusNeedSetup,
      },
    ];

    return (
      <Animated.View
        style={[
          styles.root,
          { backgroundColor: tokens.bgApp, transform: [{ translateX: slideAnim }] },
        ]}
      >
        <View style={[styles.subHeader, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
          <Pressable
            onPress={() => navigateSubview({ kind: "root" })}
            style={styles.backBtn}
            accessibilityLabel={rooms.meBackLabel}
          >
            <ChevronLeft size={18} color={tokens.textPrimary} strokeWidth={1.75} />
            <Text style={[styles.crumbParent, { color: tokens.textSecondary }]}>{rooms.tabConnect}</Text>
          </Pressable>
          <Text style={[styles.crumbSep, { color: tokens.textSecondary }]}>/</Text>
          <Text style={[styles.subTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
            {rooms.nodePermStatusRow}
          </Text>
        </View>

        <ScrollView contentContainerStyle={styles.content}>
          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <Text style={[styles.sectionTitle, { color: tokens.accentText }]}>
              {rooms.nodeControlStateLabel}
            </Text>
            <View style={styles.betweenRow}>
              <View style={styles.inlineRow}>
                <View style={[styles.stateDot, { backgroundColor: nodeDotColor }]} />
                <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>
                  {nodeEnabled && !nodePaused ? rooms.nodeControlActive : nodeStateLabel}
                </Text>
              </View>
              {nodeEnabled ? (
                <Pressable
                  onPress={() => void handleToggleNodePaused(!nodePaused)}
                  style={[
                    styles.smallBtn,
                    {
                      backgroundColor: nodePaused ? tokens.accent : tokens.bgSecondary,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.smallBtnText,
                      { color: nodePaused ? tokens.accentForeground : tokens.textPrimary },
                    ]}
                  >
                    {nodePaused ? rooms.nodeResumeBtn : rooms.nodePauseBtn}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <Text style={[styles.rowMeta, { color: tokens.textSecondary }]}>{rooms.nodePermLabel}</Text>
            <View style={styles.segRow}>
              {(["readonly", "readwrite"] as const).map((perm) => {
                const active = nodePerm === perm;
                return (
                  <Pressable
                    key={perm}
                    onPress={async () => {
                      await LmcpBridge.setStandaloneNodePermission(perm);
                      void refreshNodeStatus();
                    }}
                    style={[
                      styles.segBtn,
                      {
                        borderColor: active ? tokens.accentBorder : tokens.border,
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgPanel,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.smallBtnText,
                        { color: active ? tokens.accentText : tokens.textPrimary },
                      ]}
                    >
                      {perm === "readwrite" ? rooms.nodePermReadwrite : rooms.nodePermReadonly}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <Text style={[styles.sectionTitle, { color: tokens.accentText }]}>
              {rooms.nodeGuardSectionLabel}
            </Text>
            {[
              {
                key: "sensitive",
                label: rooms.nodeSensitiveGuardLabel,
                desc: rooms.nodeSensitiveGuardDesc,
                val: nodeSensitiveGuard,
                onChange: (v: boolean) => LmcpBridge.setStandaloneNodeSensitiveGuard(v),
              },
              {
                key: "overlay",
                label: rooms.nodeShowOverlayLabel,
                desc: rooms.nodeShowOverlayDesc,
                val: nodeShowOverlay,
                onChange: (v: boolean) => LmcpBridge.setStandaloneNodeShowOverlay(v),
              },
              {
                key: "password",
                label: rooms.nodePasswordGuardLabel,
                desc: rooms.nodePasswordGuardDesc,
                val: nodePasswordGuard,
                onChange: (v: boolean) => LmcpBridge.setStandaloneNodePasswordGuard(v),
              },
            ].map((item) => (
              <View key={item.key} style={[styles.toggleRow, { borderBottomColor: tokens.border }]}>
                <View style={styles.flex}>
                  <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>{item.label}</Text>
                  <Text style={[styles.rowMeta, { color: tokens.textSecondary }]}>{item.desc}</Text>
                </View>
                <Switch
                  value={item.val}
                  onValueChange={async (v) => {
                    await item.onChange(v);
                    void refreshNodeStatus();
                  }}
                  trackColor={{ false: tokens.border, true: tokens.accent }}
                  thumbColor={tokens.bgPanel}
                />
              </View>
            ))}
          </View>

          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <Text style={[styles.sectionTitle, { color: tokens.accentText }]}>
              {rooms.nodeSysPermsTag}
            </Text>
            {sysRows.map((row) => (
              <Pressable
                key={row.target}
                onPress={() => void LmcpBridge.openSystemSetting(row.target)}
                style={[styles.deviceRow, { borderBottomColor: tokens.border }]}
              >
                <Text style={[styles.rowTitle, styles.flex, { color: tokens.textPrimary }]}>
                  {row.label}
                </Text>
                <View style={styles.inlineRow}>
                  <View
                    style={[
                      styles.stateDot,
                      { backgroundColor: row.ok ? tokens.statusRunning : tokens.accent },
                    ]}
                  />
                  <Text
                    style={[
                      styles.rowMeta,
                      { color: row.ok ? tokens.statusRunning : tokens.accentText },
                    ]}
                  >
                    {row.ok ? row.okText : row.offText}
                  </Text>
                </View>
                <ChevronRight size={15} color={tokens.textSecondary} strokeWidth={1.75} />
              </Pressable>
            ))}
          </View>

          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: tokens.textSecondary }]}>
              {rooms.nodeAdbTag}
            </Text>
            <Pressable
              onPress={() => void LmcpBridge.openSystemSetting("shizuku")}
              style={[styles.deviceRow, { borderBottomColor: tokens.border }]}
            >
              <Text style={[styles.rowTitle, styles.flex, { color: tokens.textPrimary }]}>
                {rooms.nodeShizukuLabel}
              </Text>
              <Text style={[styles.rowMeta, { color: tokens.textSecondary }]}>
                {nodeShizukuInstalled ? rooms.nodeInstalled : rooms.nodeNotInstalled}
              </Text>
              <ChevronRight size={15} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
            <Pressable
              onPress={() => void LmcpBridge.openSystemSetting("wireless_adb")}
              style={[styles.deviceRow, { borderBottomColor: tokens.border }]}
            >
              <Text style={[styles.rowTitle, styles.flex, { color: tokens.textPrimary }]}>
                {rooms.nodeWirelessAdbLabel}
              </Text>
              <ChevronRight size={15} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
          </View>
        </ScrollView>
      </Animated.View>
    );
  }

  if (subview.kind === "device" && activeDetailDev) {
    const isActive = activeDetailDev.deviceId === activeDevice?.deviceId;
    const displayName = formatCleanDeviceName(activeDetailDev.alias || activeDetailDev.deviceId, activeDetailDev.deviceId);
    const canRemove =
      (activeDetailDev.isPeerManaged && !activeDetailDev.isSelf) ||
      (activeDetailDev.isSaved && devices.length > 1);
    const displayOrigin = activeDetailDev.origin || activeDetailDev.publicUrl;

    return (
      <Animated.View
        style={[
          styles.root,
          { backgroundColor: tokens.bgApp, transform: [{ translateX: slideAnim }] },
        ]}
      >
        <View style={[styles.subHeader, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
          <Pressable
            onPress={() => navigateSubview({ kind: "root" })}
            style={styles.backBtn}
            accessibilityLabel={rooms.meBackLabel}
          >
            <ChevronLeft size={18} color={tokens.textPrimary} strokeWidth={1.75} />
            <Text style={[styles.crumbParent, { color: tokens.textSecondary }]}>{rooms.tabConnect}</Text>
          </Pressable>
          <Text style={[styles.crumbSep, { color: tokens.textSecondary }]}>/</Text>
          <Text style={[styles.subTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
            {displayName}
          </Text>
        </View>

        <ScrollView contentContainerStyle={styles.content}>
          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <View style={styles.detailHeroRow}>
              <View style={[styles.detailIconBox, { backgroundColor: tokens.bgSecondary }]}>
                <DeviceOsIcon
                  device={activeDetailDev.raw}
                  size={24}
                  color={isActive ? tokens.accentText : tokens.textPrimary}
                />
              </View>
              <View style={styles.flex}>
                <Text style={[styles.detailTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
                  {displayName}
                </Text>
                <View style={styles.inlineRow}>
                  <View
                    style={[
                      styles.stateDot,
                      { backgroundColor: activeDetailDev.online ? tokens.statusRunning : tokens.textSecondary },
                    ]}
                  />
                  <Text style={[styles.rowMeta, { color: tokens.textSecondary }]}>
                    {activeDetailDev.online ? rooms.contactsOnlineTag : rooms.contactsOfflineTag}
                  </Text>
                  {activeDetailDev.rttMs !== null ? (
                    <BrandMonoText weight="medium" style={[styles.rowMeta, { color: tokens.accentText }]}>
                      {`${activeDetailDev.rttMs}ms`}
                    </BrandMonoText>
                  ) : null}
                </View>
              </View>
            </View>
            <View style={styles.btnPair}>
              {activeDetailDev.isSaved && !isActive ? (
                <Pressable
                  onPress={async () => {
                    await switchDevice(activeDetailDev.deviceId);
                    showToast(rooms.connectActiveBadge, "ok");
                  }}
                  style={[styles.primaryBtn, { flex: 1, backgroundColor: tokens.accent }]}
                >
                  <Text style={[styles.primaryBtnText, { color: tokens.accentForeground }]}>
                    {rooms.connectSwitchBtn}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={() => void handlePingDevice(activeDetailDev.deviceId)}
                disabled={probingId === activeDetailDev.deviceId}
                style={[
                  styles.secondaryBtn,
                  {
                    flex: activeDetailDev.isSaved && !isActive ? 0 : 1,
                    borderColor: tokens.accentBorder,
                    backgroundColor: tokens.accentSoftBg,
                  },
                ]}
              >
                {probingId === activeDetailDev.deviceId ? (
                  <ActivityIndicator size="small" color={tokens.accentText} />
                ) : (
                  <RefreshCw size={14} color={tokens.accentText} strokeWidth={1.75} />
                )}
                <Text style={[styles.smallBtnText, { color: tokens.accentText }]}>
                  {rooms.latencyProbeBtn}
                </Text>
              </Pressable>
            </View>
          </View>

          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <Text style={[styles.sectionTitle, { color: tokens.accentText }]}>
              {rooms.connectDeviceInfoTag}
            </Text>
            <Text style={[styles.rowMeta, { color: tokens.textSecondary }]}>
              {rooms.connectDeviceNameLabel}
            </Text>
            <TextInput
              value={nameDraft}
              onChangeText={setNameDraft}
              placeholder={rooms.connectDeviceNamePlaceholder}
              placeholderTextColor={tokens.textSecondary}
              style={[
                styles.input,
                { borderColor: tokens.border, backgroundColor: tokens.bgPanel, color: tokens.textPrimary },
              ]}
            />
            <Text style={[styles.rowMeta, { color: tokens.textSecondary }]}>
              {rooms.connectDeviceNoteLabel}
            </Text>
            <TextInput
              value={noteDraft}
              onChangeText={setNoteDraft}
              placeholder={rooms.connectDeviceNotePlaceholder}
              placeholderTextColor={tokens.textSecondary}
              style={[
                styles.input,
                { borderColor: tokens.border, backgroundColor: tokens.bgPanel, color: tokens.textPrimary },
              ]}
            />
            {!activeDetailDev.isPeerManaged ? (
              <Text style={[styles.rowMeta, { color: tokens.textSecondary }]}>
                {rooms.connectSaveLocalOnlyHint}
              </Text>
            ) : null}
            <Pressable
              disabled={metaSaving}
              onPress={() => void handleSaveMeta()}
              style={[styles.primaryBtn, { backgroundColor: tokens.accent, opacity: metaSaving ? 0.6 : 1 }]}
            >
              <Text style={[styles.primaryBtnText, { color: tokens.accentForeground }]}>
                {rooms.connectSaveBtn}
              </Text>
            </Pressable>
          </View>

          <View style={[styles.section, { borderBottomColor: tokens.border }]}>
            <Text style={[styles.sectionTitle, { color: tokens.accentText }]}>
              {rooms.connectKeysSectionTag}
            </Text>
            {displayOrigin ? (
              <Pressable
                onPress={() => {
                  void LmcpBridge.copyToClipboard(displayOrigin);
                  showToast(rooms.connectCopied, "ok");
                }}
                style={[styles.deviceRow, { borderBottomColor: tokens.border }]}
              >
                <Copy size={15} color={tokens.textSecondary} strokeWidth={1.75} />
                <View style={styles.flex}>
                  <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>
                    {rooms.connectCopyUrlBtn}
                  </Text>
                  <BrandMonoText style={[styles.rowMeta, { color: tokens.textSecondary }]} numberOfLines={1}>
                    {maskHost(displayOrigin)}
                  </BrandMonoText>
                </View>
                <ChevronRight size={15} color={tokens.textSecondary} strokeWidth={1.75} />
              </Pressable>
            ) : null}
            {activeDetailDev.secretKey ? (
              <Pressable
                onPress={() => {
                  void LmcpBridge.copyToClipboard(activeDetailDev.secretKey || "");
                  showToast(rooms.connectCopied, "ok");
                }}
                style={[styles.deviceRow, { borderBottomColor: tokens.border }]}
              >
                <KeyRound size={15} color={tokens.textSecondary} strokeWidth={1.75} />
                <Text style={[styles.rowTitle, styles.flex, { color: tokens.textPrimary }]}>
                  {rooms.connectCopyKeyBtn}
                </Text>
                <ChevronRight size={15} color={tokens.textSecondary} strokeWidth={1.75} />
              </Pressable>
            ) : null}
            {activeDetailDev.isLocalNode ? (
              <Pressable
                onPress={() => setRotateConfirmOpen(true)}
                style={[styles.deviceRow, { borderBottomColor: tokens.border }]}
              >
                <RefreshCw size={15} color={tokens.accentText} strokeWidth={1.75} />
                <Text style={[styles.rowTitle, styles.flex, { color: tokens.textPrimary }]}>
                  {rooms.nodeSecretRotateBtn}
                </Text>
                <ChevronRight size={15} color={tokens.textSecondary} strokeWidth={1.75} />
              </Pressable>
            ) : null}
          </View>

          {activeDetailDev.isPeerManaged || canRemove ? (
            <View style={styles.section}>
              <Text style={[styles.sectionTitle, { color: tokens.textSecondary }]}>
                {rooms.connectManageSectionTag}
              </Text>
              {activeDetailDev.isPeerManaged ? (
                <>
                  <Pressable
                    onPress={async () => {
                      const nextPerm = activeDetailDev.permission === "readonly" ? "full" : "readonly";
                      const res = await updatePeerDevice(activeDetailDev.deviceId, { permission: nextPerm });
                      if (res.ok) showToast(rooms.connectSavedToast, "ok");
                    }}
                    style={[styles.deviceRow, { borderBottomColor: tokens.border }]}
                  >
                    <Shield size={15} color={tokens.textSecondary} strokeWidth={1.75} />
                    <Text style={[styles.rowTitle, styles.flex, { color: tokens.textPrimary }]}>
                      {rooms.connectPermissionLabel}
                    </Text>
                    <Text style={[styles.rowMeta, { color: tokens.accentText }]}>
                      {activeDetailDev.permission === "readonly"
                        ? rooms.connectPermReadonly
                        : rooms.connectPermFull}
                    </Text>
                    <ChevronRight size={15} color={tokens.textSecondary} strokeWidth={1.75} />
                  </Pressable>
                  <Pressable
                    onPress={async () => {
                      const res = await updatePeerDevice(activeDetailDev.deviceId, {
                        ownerAccess: !activeDetailDev.ownerAccess,
                      });
                      if (res.ok) showToast(rooms.connectSavedToast, "ok");
                    }}
                    style={[styles.deviceRow, { borderBottomColor: tokens.border }]}
                  >
                    <KeyRound size={15} color={tokens.textSecondary} strokeWidth={1.75} />
                    <Text style={[styles.rowTitle, styles.flex, { color: tokens.textPrimary }]}>
                      {activeDetailDev.ownerAccess ? rooms.connectOwnerRevoke : rooms.connectOwnerAllow}
                    </Text>
                    <ChevronRight size={15} color={tokens.textSecondary} strokeWidth={1.75} />
                  </Pressable>
                </>
              ) : null}
              {canRemove ? (
                <Pressable
                  onPress={() => setRemoveTarget(activeDetailDev)}
                  style={[styles.deviceRow, { borderBottomColor: tokens.border }]}
                >
                  <Trash2 size={15} color={tokens.statusError} strokeWidth={1.75} />
                  <Text style={[styles.rowTitle, styles.flex, { color: tokens.statusError }]}>
                    {rooms.connectRemoveDeviceBtn}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </ScrollView>

        <BottomSheet
          visible={Boolean(removeTarget)}
          onClose={() => setRemoveTarget(null)}
          tokens={tokens}
          title={rooms.connectRemoveDeviceBtn}
          closeLabel={copy.protocolPair.closeLabel}
        >
          <View style={styles.sheetBody}>
            <Text style={[styles.rowMeta, { color: tokens.textSecondary }]}>
              {removeTarget ? formatCleanDeviceName(removeTarget.alias, removeTarget.deviceId) : ""}
            </Text>
            <View style={styles.btnPair}>
              <Pressable
                onPress={() => setRemoveTarget(null)}
                style={[styles.secondaryBtn, { flex: 1, borderColor: tokens.border, backgroundColor: tokens.bgPanel }]}
              >
                <Text style={[styles.smallBtnText, { color: tokens.textPrimary }]}>{copy.protocolPair.cancelBtn}</Text>
              </Pressable>
              <Pressable
                disabled={removing}
                onPress={() => void handleConfirmRemove()}
                style={[styles.primaryBtn, { flex: 1, backgroundColor: tokens.statusError, opacity: removing ? 0.6 : 1 }]}
              >
                <Text style={[styles.primaryBtnText, { color: tokens.bgPanel }]}>{copy.protocolPair.confirmBtn}</Text>
              </Pressable>
            </View>
          </View>
        </BottomSheet>

        <BottomSheet
          visible={rotateConfirmOpen}
          onClose={() => setRotateConfirmOpen(false)}
          tokens={tokens}
          title={rooms.nodeSecretRotateBtn}
          closeLabel={copy.protocolPair.closeLabel}
        >
          <View style={styles.sheetBody}>
            <View style={styles.btnPair}>
              <Pressable
                onPress={() => setRotateConfirmOpen(false)}
                style={[styles.secondaryBtn, { flex: 1, borderColor: tokens.border, backgroundColor: tokens.bgPanel }]}
              >
                <Text style={[styles.smallBtnText, { color: tokens.textPrimary }]}>{copy.protocolPair.cancelBtn}</Text>
              </Pressable>
              <Pressable
                onPress={() => void handleConfirmRotateNodeSecret()}
                style={[styles.primaryBtn, { flex: 1, backgroundColor: tokens.accent }]}
              >
                <Text style={[styles.primaryBtnText, { color: tokens.accentForeground }]}>
                  {copy.protocolPair.confirmBtn}
                </Text>
              </Pressable>
            </View>
          </View>
        </BottomSheet>
      </Animated.View>
    );
  }

  return (
    <Animated.View
      style={[
        styles.root,
        { backgroundColor: tokens.bgApp, transform: [{ translateX: slideAnim }] },
      ]}
    >
      <View style={[styles.topHeader, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
        <Text style={[styles.headerTitle, { color: tokens.textPrimary }]}>{rooms.tabConnect}</Text>
        <View style={styles.inlineRow}>
          <Pressable
            onPress={() => void handleProbeRoot()}
            style={styles.iconBtn}
            accessibilityLabel={rooms.connectNetworkBtn}
          >
            {probing ? (
              <ActivityIndicator size="small" color={tokens.accentText} />
            ) : (
              <Activity size={18} color={tokens.textSecondary} strokeWidth={1.75} />
            )}
          </Pressable>
          <Pressable
            onPress={() => setAddOpen((v) => !v)}
            style={styles.iconBtn}
            accessibilityLabel={rooms.nodeAddShortBtn}
          >
            <Plus size={18} color={tokens.accentText} strokeWidth={1.75} />
          </Pressable>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        <View style={[styles.nodeHero, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
          <View style={styles.betweenRow}>
            <View style={styles.inlineRow}>
              <View style={[styles.stateDot, { backgroundColor: nodeDotColor }]} />
              <Text style={[styles.detailTitle, { color: tokens.textPrimary }]}>
                {rooms.nodeCardTitle}
              </Text>
              <Text
                style={[
                  styles.rowMeta,
                  { color: nodeErr ? tokens.statusError : nodeEnabled && nodePaused ? tokens.statusWaiting : tokens.textSecondary },
                ]}
              >
                {nodeStateLabel}
              </Text>
            </View>
            {Platform.OS === "android" ? (
              <Switch
                value={nodeEnabled}
                onValueChange={(v) => void handleToggleNodeEnabled(v)}
                trackColor={{ false: tokens.border, true: tokens.accent }}
                thumbColor={tokens.bgPanel}
              />
            ) : null}
          </View>

          {nodeEnabled && nodePaused ? (
            <View style={[styles.pausedBanner, { backgroundColor: tokens.accentSoftBg }]}>
              <Text style={[styles.rowMeta, styles.flex, { color: tokens.accentText }]}>
                {rooms.nodePausedBanner}
              </Text>
              <Pressable
                onPress={() => void handleToggleNodePaused(false)}
                style={[styles.smallBtn, { backgroundColor: tokens.accent }]}
              >
                <Text style={[styles.smallBtnText, { color: tokens.accentForeground }]}>
                  {rooms.nodeResumeBtn}
                </Text>
              </Pressable>
            </View>
          ) : null}

          <Pressable
            onPress={() => setTunnelSheetOpen(true)}
            style={[styles.tunnelRow, { borderColor: tokens.border, backgroundColor: tokens.bgApp }]}
          >
            <Text style={[styles.rowMeta, { color: tokens.textSecondary }]}>{rooms.nodeTunnelLabel}</Text>
            <View style={styles.inlineRow}>
              <Text style={[styles.smallBtnText, { color: tokens.textPrimary }]}>{currentTunnelLabel}</Text>
              <ChevronRight size={14} color={tokens.textSecondary} strokeWidth={1.75} />
            </View>
          </Pressable>

          {normalizedMode === "cloudflare_auth" ? (
            <View style={styles.cfBox}>
              <View style={styles.inlineRow}>
                <TextInput
                  value={cfHostname}
                  onChangeText={setCfHostname}
                  placeholder={rooms.nodeCfHostnamePlaceholder}
                  placeholderTextColor={tokens.textSecondary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    styles.flex,
                    { borderColor: tokens.border, backgroundColor: tokens.bgApp, color: tokens.textPrimary },
                  ]}
                />
                <Pressable
                  disabled={cfBusy}
                  onPress={() => void handleSaveCf()}
                  style={[styles.smallBtn, { backgroundColor: tokens.accent, opacity: cfBusy ? 0.6 : 1 }]}
                >
                  <Text style={[styles.smallBtnText, { color: tokens.accentForeground }]}>
                    {rooms.nodeCfSaveBtn}
                  </Text>
                </Pressable>
              </View>
              <View style={styles.betweenRow}>
                <Pressable onPress={() => setCfTokenOpen((v) => !v)}>
                  <Text style={[styles.rowMeta, { color: tokens.accentText }]}>
                    {rooms.nodeCfTokenToggle}
                    {nodeStatus.cfTokenSet ? ` · ${rooms.nodeCfTokenSavedTag}` : ""}
                  </Text>
                </Pressable>
                {nodeStatus.cfAuthorized || nodeStatus.cfTokenSet ? (
                  <Pressable onPress={() => void handleResetCf()}>
                    <Text style={[styles.rowMeta, { color: tokens.statusError }]}>
                      {rooms.nodeCfResetBtn}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              {cfTokenOpen ? (
                <TextInput
                  value={cfToken}
                  onChangeText={setCfToken}
                  placeholder={rooms.nodeCfTokenPlaceholder}
                  placeholderTextColor={tokens.textSecondary}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    { borderColor: tokens.border, backgroundColor: tokens.bgApp, color: tokens.textPrimary },
                  ]}
                />
              ) : null}
            </View>
          ) : null}

          {hasAuthLink ? (
            <Pressable
              onPress={() => void LmcpBridge.openExternalUrl(nodeAuthUrl)}
              style={[styles.primaryBtn, { backgroundColor: tokens.accent }]}
            >
              <Text style={[styles.primaryBtnText, { color: tokens.accentForeground }]}>
                {isCfAuth ? rooms.nodeCfLoginBtn : rooms.nodeLoginBtn}
              </Text>
            </Pressable>
          ) : nodeEnabled && nodeDisplayUrl ? (
            <View style={styles.nodeUrlBox}>
              <BrandMonoText style={[styles.rowMeta, { color: tokens.textSecondary }]} numberOfLines={1}>
                {maskHost(nodeDisplayUrl)}
              </BrandMonoText>
              <Pressable
                onPress={() => {
                  void LmcpBridge.copyToClipboard(nodeDisplayUrl);
                  showToast(rooms.nodeCopiedTip, "ok");
                }}
                style={[styles.primaryBtn, { backgroundColor: tokens.accent }]}
              >
                <Copy size={15} color={tokens.accentForeground} strokeWidth={1.75} />
                <Text style={[styles.primaryBtnText, { color: tokens.accentForeground }]}>
                  {rooms.nodeCopyMcpUrlBtn}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {nodeErr ? (
            <Text style={[styles.rowMeta, { color: tokens.statusError }]}>{nodeErr}</Text>
          ) : null}

          <Pressable
            onPress={() => navigateSubview({ kind: "node" })}
            style={[styles.permEntryRow, { borderTopColor: tokens.border }]}
          >
            <Sliders size={15} color={tokens.textSecondary} strokeWidth={1.75} />
            <Text style={[styles.rowTitle, styles.flex, { color: tokens.textPrimary }]}>
              {rooms.nodePermStatusRow}
            </Text>
            {nodeNeedsAttention ? (
              <View style={[styles.stateDot, { backgroundColor: tokens.accent }]} />
            ) : null}
            <Text style={[styles.rowMeta, { color: tokens.textSecondary }]}>
              {nodeEnabled && nodePaused
                ? rooms.nodeStatePaused
                : nodePerm === "readwrite"
                  ? rooms.nodePermReadwrite
                  : rooms.nodePermReadonly}
            </Text>
            <ChevronRight size={15} color={tokens.textSecondary} strokeWidth={1.75} />
          </Pressable>
        </View>

        <View style={[styles.section, { borderBottomColor: tokens.border }]}>
          <View style={styles.betweenRow}>
            <BrandMonoText weight="semibold" style={[styles.sectionTitleMono, { color: tokens.textSecondary }]}>
              {`${rooms.connectDevicesTag} · ${mergedDevices.length}`}
            </BrandMonoText>
            <Text style={[styles.rowMeta, { color: tokens.textSecondary }]}>
              {liveMode === "ws" ? "WS" : liveMode === "sse" ? "SSE" : pCopy.statusReconnecting}
            </Text>
          </View>
          {deviceGroups.length >= 2
            ? deviceGroups.map((grp) => (
                <View key={grp.kind} style={styles.groupBlock}>
                  <View style={styles.groupHead}>
                    <DeviceOsIcon device={grp.kind} size={14} color={tokens.textSecondary} />
                    <Text style={[styles.groupHeadText, { color: tokens.textSecondary }]}>
                      {grp.label}
                    </Text>
                  </View>
                  {grp.items.map((entry) =>
                    renderDeviceRow((entry as unknown as { __item: MergedDeviceItem }).__item)
                  )}
                </View>
              ))
            : mergedDevices.map(renderDeviceRow)}
        </View>

        <View style={[styles.section, { borderBottomColor: tokens.border }]}>
          <View style={styles.inlineRow}>
            <Radar size={15} color={tokens.accentText} strokeWidth={1.75} />
            <Text style={[styles.sectionTitle, { color: tokens.textSecondary }]}>
              {rooms.connectNearbyTag}
            </Text>
          </View>
          {lanPeers.length === 0 ? (
            <Text style={[styles.rowMeta, { color: tokens.textSecondary }]}>{rooms.connectLanEmpty}</Text>
          ) : (
            lanPeers.map((peer, idx) => (
              <View key={peer.deviceId || `${idx}`} style={[styles.deviceRow, { borderBottomColor: tokens.border }]}>
                <DeviceOsIcon device={peer as unknown as Record<string, unknown>} size={18} color={tokens.textSecondary} />
                <View style={styles.flex}>
                  <Text style={[styles.rowTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
                    {formatCleanDeviceName(peer.name || peer.deviceId || peer.origin, "LocalMCP")}
                  </Text>
                  <Text style={[styles.rowMeta, { color: tokens.textSecondary }]} numberOfLines={1}>
                    {maskHost(peer.origin || "")}
                  </Text>
                </View>
                <Pressable
                  onPress={() => {
                    if (!peer.origin) return;
                    void pairDevice(peer.origin).then((res) => {
                      if (!res.ok && res.error) showToast(res.error, "error");
                    });
                  }}
                  style={[styles.smallBtn, { backgroundColor: tokens.accent }]}
                >
                  <Text style={[styles.smallBtnText, { color: tokens.accentForeground }]}>
                    {rooms.connectLanDirectBtn}
                  </Text>
                </Pressable>
              </View>
            ))
          )}
        </View>

        <View style={styles.section}>
          <View style={styles.btnPair}>
            <Pressable
              onPress={() => void handleScan()}
              style={[styles.primaryBtn, { flex: 1, backgroundColor: tokens.accent }]}
            >
              <QrCode size={16} color={tokens.accentForeground} strokeWidth={1.75} />
              <Text style={[styles.primaryBtnText, { color: tokens.accentForeground }]}>
                {rooms.connectScanBtn}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setAddOpen((v) => !v)}
              style={[
                styles.secondaryBtn,
                { borderColor: tokens.accentBorder, backgroundColor: tokens.accentSoftBg },
              ]}
            >
              <Link2 size={15} color={tokens.accentText} strokeWidth={1.75} />
              <Text style={[styles.smallBtnText, { color: tokens.accentText }]}>
                {rooms.connectManualSummary}
              </Text>
            </Pressable>
          </View>
          {addOpen || connectError ? (
            <View style={[styles.manualForm, { borderTopColor: tokens.border }]}>
              <TextInput
                value={manualUrl}
                onChangeText={(t) => {
                  setManualUrl(t);
                  if (connectError) setConnectError("");
                }}
                placeholder={rooms.connectEndpointPlaceholder}
                placeholderTextColor={tokens.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.input,
                  { borderColor: tokens.border, backgroundColor: tokens.bgPanel, color: tokens.textPrimary },
                ]}
              />
              <Pressable onPress={() => setManualKeyOpen((v) => !v)}>
                <Text style={[styles.rowMeta, { color: tokens.accentText }]}>
                  {rooms.connectKeyPlaceholder}
                </Text>
              </Pressable>
              {manualKeyOpen ? (
                <TextInput
                  value={manualKey}
                  onChangeText={setManualKey}
                  placeholder={rooms.connectKeyPlaceholder}
                  placeholderTextColor={tokens.textSecondary}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    { borderColor: tokens.border, backgroundColor: tokens.bgPanel, color: tokens.textPrimary },
                  ]}
                />
              ) : null}
              {connectError ? (
                <Text style={[styles.rowMeta, { color: tokens.statusError }]}>{connectError}</Text>
              ) : null}
              <Pressable
                disabled={manualBusy}
                onPress={() => void handleManualPair()}
                style={[styles.primaryBtn, { backgroundColor: tokens.accent, opacity: manualBusy ? 0.6 : 1 }]}
              >
                <Link2 size={15} color={tokens.accentForeground} strokeWidth={1.75} />
                <Text style={[styles.primaryBtnText, { color: tokens.accentForeground }]}>
                  {manualBusy ? rooms.connectConnectingBtn : rooms.connectSubmitBtn}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      </ScrollView>

      <BottomSheet
        visible={tunnelSheetOpen}
        onClose={() => setTunnelSheetOpen(false)}
        tokens={tokens}
        title={rooms.nodeTunnelLabel}
        closeLabel={copy.protocolPair.closeLabel}
      >
        <ScrollView contentContainerStyle={styles.sheetBody}>
          {tunnelGroups.map((grp) => (
            <View key={grp.label} style={styles.groupBlock}>
              <Text style={[styles.sectionTitle, { color: tokens.accentText }]}>{grp.label}</Text>
              {grp.options.map((opt) => {
                const active = opt.id === normalizedMode;
                return (
                  <Pressable
                    key={opt.id}
                    onPress={() => void handleSelectTunnelMode(opt.id)}
                    style={[
                      styles.deviceRow,
                      {
                        borderBottomColor: tokens.border,
                        backgroundColor: active ? tokens.accentSoftBg : "transparent",
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.rowTitle,
                        styles.flex,
                        { color: active ? tokens.accentText : tokens.textPrimary },
                      ]}
                    >
                      {opt.label}
                    </Text>
                    {active ? (
                      <View style={[styles.stateDot, { backgroundColor: tokens.accent }]} />
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ))}
        </ScrollView>
      </BottomSheet>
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
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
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
  nodeHero: {
    paddingHorizontal: 14,
    paddingTop: 14,
    paddingBottom: 6,
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  pausedBanner: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 3,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  tunnelRow: {
    height: 40,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderRadius: 3,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  cfBox: {
    gap: 8,
  },
  nodeUrlBox: {
    gap: 8,
  },
  permEntryRow: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  section: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sectionTitle: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  groupBlock: {
    gap: 2,
  },
  groupHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingTop: 8,
    paddingBottom: 4,
  },
  groupHeadText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  deviceRow: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 11,
    paddingHorizontal: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  toggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  activeRail: {
    position: "absolute",
    left: 0,
    top: 8,
    bottom: 8,
    width: 2,
    borderRadius: 1,
  },
  activeBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 3,
  },
  badgeText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  stateDot: {
    width: 8,
    height: 8,
    borderRadius: 999,
  },
  inlineRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  betweenRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  detailHeroRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  detailIconBox: {
    width: 46,
    height: 46,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  detailTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  segRow: {
    flexDirection: "row",
    gap: 8,
  },
  segBtn: {
    flex: 1,
    height: 36,
    borderWidth: 1,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  btnPair: {
    flexDirection: "row",
    gap: 8,
  },
  primaryBtn: {
    height: 40,
    borderRadius: 3,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 12,
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  secondaryBtn: {
    height: 40,
    borderRadius: 3,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 12,
  },
  smallBtn: {
    height: 32,
    borderRadius: 3,
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  smallBtnText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  manualForm: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
    gap: 8,
  },
  input: {
    height: 40,
    borderWidth: 1,
    borderRadius: 3,
    paddingHorizontal: 10,
    fontSize: DESIGN_METRICS.minFontSizePx,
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
  rowTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  rowMeta: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  iconBtn: {
    width: 34,
    height: 34,
    alignItems: "center",
    justifyContent: "center",
  },
  sectionTitleMono: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
});
