import React, { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { ChevronDown, ChevronRight, Link2, Moon, QrCode, Radar, Sun } from "lucide-react-native";
import { DESIGN_METRICS, formatCleanDeviceName } from "@localmcp/client-core";
import { BrandMonoText } from "../components/BrandMonoText";
import { DeviceOsIcon } from "../components/DeviceOsIcon";
import { LocalMcpLogo } from "../components/LocalMcpLogo";
import { LmcpBridge, lmcpEventEmitter } from "../native/bridge";
import { useAppStore } from "../state/AppStore";

interface LanPeerItem {
  readonly deviceId?: string;
  readonly name?: string;
  readonly origin?: string;
}

export function ConnectGateScreen() {
  const {
    tokens,
    copy,
    resolvedTheme,
    setThemePref,
    pairDevice,
    pendingDeepLinkPair,
    consumePendingDeepLinkPair,
  } = useAppStore();
  const [manualOpen, setManualOpen] = useState(false);
  const [keyOpen, setKeyOpen] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [lanPeers, setLanPeers] = useState<readonly LanPeerItem[]>([]);
  const rooms = copy.workbench.rooms;

  useEffect(() => {
    if (!pendingDeepLinkPair) return;
    const raw = consumePendingDeepLinkPair();
    if (raw) {
      setEndpoint(raw);
      setManualOpen(true);
    }
  }, [pendingDeepLinkPair, consumePendingDeepLinkPair]);

  useEffect(() => {
    void LmcpBridge.startLanDiscovery();
    const sub = lmcpEventEmitter?.addListener("lmcpLanPeersChanged", (raw: unknown) => {
      try {
        const list = JSON.parse(String(raw ?? ""));
        if (Array.isArray(list)) setLanPeers(list as LanPeerItem[]);
      } catch {
        // ignore parse failure
      }
    });
    return () => {
      sub?.remove();
      void LmcpBridge.stopLanDiscovery();
    };
  }, []);

  const submit = async (overrideInput?: string) => {
    const target = (overrideInput ?? endpoint).trim();
    if (!target) {
      setErr(rooms.connectInvalidInput);
      setManualOpen(true);
      return;
    }
    setBusy(true);
    setErr("");
    const res = await pairDevice(target, secret.trim());
    setBusy(false);
    if (!res.ok) {
      setErr(res.error || rooms.connectInvalidInput);
      setManualOpen(true);
    }
  };

  const handleScan = async () => {
    const scanned = await LmcpBridge.startQrScan();
    if (scanned) {
      setEndpoint(scanned);
      await submit(scanned);
    }
  };

  return (
    <View style={[styles.root, { backgroundColor: tokens.bgApp }]}>
      <View style={[styles.topBar, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
        <View style={styles.brandRow}>
          <LocalMcpLogo size={24} />
          <Text style={[styles.brandName, { color: tokens.textPrimary }]}>{copy.brand.name}</Text>
          <BrandMonoText weight="medium" style={[styles.modeTag, { color: tokens.textSecondary }]}>
            {resolvedTheme === "light" ? "// ZENITH" : "// ECLIPSE"}
          </BrandMonoText>
        </View>
        <Pressable
          onPress={() => setThemePref(resolvedTheme === "light" ? "dark" : "light")}
          style={styles.iconBtn}
          accessibilityLabel={copy.theme.label}
        >
          {resolvedTheme === "light" ? (
            <Moon size={18} color={tokens.textPrimary} strokeWidth={1.75} />
          ) : (
            <Sun size={18} color={tokens.accentText} strokeWidth={1.75} />
          )}
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
        <View
          style={[
            styles.card,
            { backgroundColor: tokens.bgPanel, borderColor: tokens.border, borderTopColor: tokens.accent },
          ]}
        >
          <View style={styles.heroCenter}>
            <LocalMcpLogo size={42} />
            <Text style={[styles.title, { color: tokens.textPrimary }]}>{rooms.connectAddComputerBtn}</Text>
          </View>

          <Pressable onPress={() => void handleScan()} style={[styles.scanBtn, { backgroundColor: tokens.accent }]}>
            <QrCode size={18} color={tokens.accentForeground} strokeWidth={1.75} />
            <Text style={[styles.scanBtnText, { color: tokens.accentForeground }]}>{rooms.connectScanBtn}</Text>
          </Pressable>

          <View style={[styles.divider, { backgroundColor: tokens.border }]} />

          <Pressable
            onPress={() => setManualOpen((v) => !v)}
            style={styles.foldHeader}
          >
            {manualOpen ? (
              <ChevronDown size={16} color={tokens.accentText} />
            ) : (
              <ChevronRight size={16} color={tokens.textSecondary} />
            )}
            <Text style={[styles.foldLabel, { color: manualOpen ? tokens.accentText : tokens.textSecondary }]}>
              {rooms.connectManualSummary}
            </Text>
          </Pressable>

          {manualOpen ? (
            <View style={styles.manualForm}>
              <View style={styles.singleRow}>
                <TextInput
                  value={endpoint}
                  onChangeText={setEndpoint}
                  placeholder={rooms.connectEndpointPlaceholder}
                  placeholderTextColor={tokens.textSecondary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.singleInput,
                    { backgroundColor: tokens.bgApp, borderColor: tokens.border, color: tokens.textPrimary },
                  ]}
                />
                <Pressable
                  disabled={busy}
                  onPress={() => void submit()}
                  style={[styles.inlineSubmitBtn, { backgroundColor: tokens.accent, opacity: busy ? 0.6 : 1 }]}
                >
                  {busy ? (
                    <ActivityIndicator size="small" color={tokens.accentForeground} />
                  ) : (
                    <Link2 size={15} color={tokens.accentForeground} strokeWidth={1.9} />
                  )}
                  <Text style={[styles.inlineSubmitText, { color: tokens.accentForeground }]}>
                    {busy ? rooms.connectConnectingBtn : rooms.connectSubmitBtn}
                  </Text>
                </Pressable>
              </View>

              <Pressable onPress={() => setKeyOpen((v) => !v)} style={styles.keyFoldBtn}>
                <Text style={[styles.keyFoldText, { color: tokens.textSecondary }]}>
                  {rooms.connectKeyPlaceholder}
                </Text>
              </Pressable>

              {keyOpen ? (
                <TextInput
                  value={secret}
                  onChangeText={setSecret}
                  placeholder={rooms.connectKeyPlaceholder}
                  placeholderTextColor={tokens.textSecondary}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    { backgroundColor: tokens.bgApp, borderColor: tokens.border, color: tokens.textPrimary },
                  ]}
                />
              ) : null}

              {err ? <Text style={[styles.errText, { color: tokens.statusError }]}>{err}</Text> : null}
            </View>
          ) : null}
        </View>

        <View style={[styles.cardPlain, { backgroundColor: tokens.bgPanel, borderColor: tokens.border }]}>
          <View style={[styles.lanHead, { borderBottomColor: tokens.border }]}>
            <View style={styles.brandRow}>
              <Radar size={15} color={tokens.accentText} strokeWidth={1.75} />
              <Text style={[styles.foldLabel, { color: tokens.textPrimary }]}>{rooms.connectNearbyTag}</Text>
            </View>
            <View style={[styles.scanBadge, { backgroundColor: tokens.bgSecondary }]}>
              <View style={[styles.greenDot, { backgroundColor: tokens.statusRunning }]} />
              <Text style={[styles.scanBadgeText, { color: tokens.statusRunning }]}>{rooms.connectLanScanning}</Text>
            </View>
          </View>
          {lanPeers.length === 0 ? (
            <View style={styles.lanEmpty}>
              <Text style={[styles.keyFoldText, { color: tokens.textSecondary }]}>{rooms.connectLanEmpty}</Text>
            </View>
          ) : (
            lanPeers.map((peer, idx) => (
              <View
                key={peer.deviceId || `${idx}`}
                style={[styles.lanRow, { borderBottomColor: tokens.border }]}
              >
                <DeviceOsIcon device={peer as unknown as Record<string, unknown>} size={18} color={tokens.textPrimary} />
                <View style={styles.flex}>
                  <Text style={[styles.lanName, { color: tokens.textPrimary }]} numberOfLines={1}>
                    {formatCleanDeviceName(peer.name || peer.deviceId || peer.origin, "LocalMCP")}
                  </Text>
                  <Text style={[styles.keyFoldText, { color: tokens.textSecondary }]} numberOfLines={1}>
                    {peer.origin || ""}
                  </Text>
                </View>
                <Pressable
                  onPress={() => peer.origin && void submit(peer.origin)}
                  style={[styles.directBtn, { backgroundColor: tokens.accent }]}
                >
                  <Text style={[styles.inlineSubmitText, { color: tokens.accentForeground }]}>
                    {rooms.connectSubmitBtn}
                  </Text>
                </Pressable>
              </View>
            ))
          )}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1, minWidth: 0 },
  topBar: {
    height: 48,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  brandRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  brandName: { fontSize: 15, fontWeight: "600" },
  iconBtn: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  container: { flexGrow: 1, justifyContent: "center", padding: 16, gap: 14 },
  card: { borderWidth: 1, borderTopWidth: 2, borderRadius: 3, padding: 16, gap: 12 },
  cardPlain: { borderWidth: 1, borderRadius: 3, overflow: "hidden" },
  heroCenter: { alignItems: "center", gap: 8, paddingVertical: 6 },
  title: { fontSize: 18, fontWeight: "600" },
  scanBtn: {
    height: 44,
    borderRadius: 3,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  scanBtnText: { fontSize: 14, fontWeight: "600" },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: 2 },
  foldHeader: { flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 4 },
  foldLabel: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  manualForm: { gap: 8 },
  singleRow: { flexDirection: "row", gap: 8, alignItems: "center" },
  singleInput: {
    flex: 1,
    height: 40,
    borderWidth: 1,
    borderRadius: 3,
    paddingHorizontal: 10,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  inlineSubmitBtn: {
    height: 40,
    paddingHorizontal: 12,
    borderRadius: 3,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  inlineSubmitText: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  keyFoldBtn: { paddingVertical: 2 },
  keyFoldText: { fontSize: DESIGN_METRICS.minFontSizePx },
  input: {
    height: 40,
    borderWidth: 1,
    borderRadius: 3,
    paddingHorizontal: 10,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  errText: { fontSize: DESIGN_METRICS.minFontSizePx },
  lanHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  scanBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 2,
  },
  greenDot: { width: 6, height: 6, borderRadius: 999 },
  scanBadgeText: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  lanEmpty: { paddingHorizontal: 14, paddingVertical: 14 },
  lanRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  lanName: { fontSize: 14, fontWeight: "600" },
  directBtn: { height: 32, paddingHorizontal: 12, borderRadius: 3, justifyContent: "center" },
  modeTag: { fontSize: DESIGN_METRICS.minFontSizePx },
});
