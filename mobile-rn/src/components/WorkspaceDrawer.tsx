import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  BackHandler,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import {
  ExternalLink,
  Maximize2,
  Minimize2,
  RefreshCw,
  X,
} from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DESIGN_METRICS } from "@localmcp/client-core";
import { BrowserPreviewView } from "../native/BrowserPreviewView";
import { WorkspaceNativeView } from "../native/WorkspaceNativeView";
import { LmcpBridge } from "../native/bridge";
import { useAppStore, type WorkspaceDrawerState } from "../state/AppStore";

const PRIVATE_OR_LOOPBACK_INPUT_RE =
  /^(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[::1\])(?::\d+)?(?:\/|$)/i;

export function WorkspaceDrawer({ mounted }: { readonly mounted: boolean }) {
  const {
    workspace,
    closeWorkspace,
    setWorkspaceTab,
    toggleWorkspaceMaximized,
    setWorkspaceBrowserUrl,
    activeDetail,
    tokens,
    copy,
  } = useAppStore();
  const insets = useSafeAreaInsets();
  const { width: screenWidth } = useWindowDimensions();
  const drawerW = workspace.maximized
    ? Math.max(screenWidth, 280)
    : Math.min(Math.max(screenWidth, 280) * 0.92, 460);
  const translateX = useRef(new Animated.Value(drawerW)).current;
  const openStartRef = useRef(0);

  const [urlDraft, setUrlDraft] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);

  const activeBrowserUrl = workspace.browserUrl || "";

  const exposedUrls = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const re = /https?:\/\/[^\s"'`)>]+\/p\/[a-zA-Z0-9_-]+\/?/g;
    for (const turn of activeDetail?.timeline ?? []) {
      const txt = JSON.stringify(turn);
      for (const m of txt.matchAll(re)) {
        const u = m[0];
        if (!seen.has(u) && out.length < 4) {
          seen.add(u);
          out.push(u);
        }
      }
    }
    return out;
  }, [activeDetail?.timeline]);

  useEffect(() => {
    if (workspace.tab === "browser" && !urlDraft && activeBrowserUrl) {
      setUrlDraft(activeBrowserUrl);
    }
  }, [workspace.tab, activeBrowserUrl, urlDraft]);

  useEffect(() => {
    if (workspace.open) {
      openStartRef.current = Date.now();
      requestAnimationFrame(() => {
        LmcpBridge.logBenchmark("WORKSPACE_FIRST_FRAME", `ms=${Date.now() - openStartRef.current}`);
      });
    }
    Animated.timing(translateX, {
      toValue: workspace.open ? 0 : drawerW,
      duration: workspace.open ? 160 : 140,
      useNativeDriver: true,
    }).start();
  }, [workspace.open, drawerW, translateX]);

  useEffect(() => {
    if (!workspace.open) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      closeWorkspace();
      return true;
    });
    return () => sub.remove();
  }, [workspace.open, closeWorkspace]);

  const edgeCloseResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (evt, gs) => {
          if (!workspace.open) return false;
          const drawerLeft = screenWidth - drawerW;
          const startX = evt.nativeEvent.pageX - gs.dx;
          const minX = workspace.maximized ? drawerLeft + 18 : drawerLeft;
          const maxX = workspace.maximized ? drawerLeft + 56 : drawerLeft + 44;
          if (startX < minX || startX > maxX) return false;
          return gs.dx > 14 && Math.abs(gs.dx) > Math.abs(gs.dy) * 1.18;
        },
        onPanResponderRelease: (_evt, gs) => {
          if (gs.dx > 52 && Math.abs(gs.dx) > Math.abs(gs.dy) * 1.18) {
            closeWorkspace();
          }
        },
      }),
    [workspace.open, workspace.maximized, screenWidth, drawerW, closeWorkspace]
  );

  if (!mounted) return null;

  const isBrowser = workspace.tab === "browser";
  const tabDefs: Array<{ id: WorkspaceDrawerState["tab"]; label: string }> = [
    { id: "files", label: copy.workbench.tabFiles },
    { id: "git", label: copy.workbench.tabDiff },
    { id: "shell", label: copy.workbench.tabShell },
    { id: "browser", label: copy.session.toolCategories.web },
    { id: "subagents", label: copy.workbench.tabSubagents },
  ];

  const handleGoUrl = (rawOverride?: string) => {
    const clean = (rawOverride ?? urlDraft).trim();
    if (!clean) return;
    const normalized = /^https?:\/\//i.test(clean)
      ? clean
      : PRIVATE_OR_LOOPBACK_INPUT_RE.test(clean)
        ? `http://${clean}`
        : `https://${clean}`;
    setUrlDraft(normalized);
    setWorkspaceBrowserUrl(normalized);
    setReloadNonce((n) => n + 1);
  };

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents={workspace.open ? "auto" : "none"}>
      {workspace.open ? (
        <Pressable
          style={[styles.backdrop, { backgroundColor: "rgba(0,0,0,0.48)" }]}
          onPress={closeWorkspace}
        />
      ) : null}
      <Animated.View
        {...edgeCloseResponder.panHandlers}
        style={[
          styles.panel,
          {
          width: drawerW,
          backgroundColor: tokens.bgApp,
          borderLeftColor: tokens.border,
          paddingBottom: insets.bottom,
          transform: [{ translateX }],
        },
        ]}
      >
        <View style={[styles.nativeWebWrap, isBrowser ? styles.hidden : null]}>
          <WorkspaceNativeView active={workspace.open && !isBrowser} style={styles.webView} />
        </View>

        {isBrowser ? (
          <View style={[styles.browserPane, { backgroundColor: tokens.bgApp }]}>
            <View style={[styles.browserHeader, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
              <View style={styles.browserTabStrip}>
                {tabDefs.map((t) => {
                  const active = workspace.tab === t.id;
                  return (
                    <Pressable
                      key={t.id}
                      onPress={() => setWorkspaceTab(t.id)}
                      style={[
                        styles.browserTab,
                        active ? { borderBottomColor: tokens.accent } : null,
                      ]}
                    >
                      <Text style={[styles.browserTabText, { color: active ? tokens.accentText : tokens.textSecondary }]} numberOfLines={1}>
                        {t.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Pressable onPress={toggleWorkspaceMaximized} style={styles.iconBtn}>
                {workspace.maximized ? (
                  <Minimize2 size={16} color={tokens.textPrimary} />
                ) : (
                  <Maximize2 size={16} color={tokens.textPrimary} />
                )}
              </Pressable>
              <Pressable onPress={closeWorkspace} style={styles.iconBtn}>
                <X size={17} color={tokens.textPrimary} />
              </Pressable>
            </View>
            <View style={[styles.urlBar, { borderBottomColor: tokens.border, backgroundColor: tokens.bgPanel }]}>
              <TextInput
                value={urlDraft}
                onChangeText={setUrlDraft}
                onSubmitEditing={() => handleGoUrl()}
                placeholder={copy.workbench.bUrl}
                placeholderTextColor={tokens.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                style={[styles.urlInput, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
              />
              <Pressable onPress={() => handleGoUrl()} style={[styles.goBtn, { backgroundColor: tokens.accent }]}>
                <Text style={[styles.goBtnText, { color: tokens.accentForeground }]}>{copy.workbench.filesPathGo}</Text>
              </Pressable>
              <Pressable onPress={() => setReloadNonce((n) => n + 1)} style={styles.iconBtn}>
                <RefreshCw size={15} color={tokens.textPrimary} />
              </Pressable>
              <Pressable
                onPress={() => activeBrowserUrl && void LmcpBridge.openExternalUrl(activeBrowserUrl)}
                style={styles.iconBtn}
              >
                <ExternalLink size={15} color={tokens.textPrimary} />
              </Pressable>
            </View>
            {exposedUrls.length > 0 ? (
              <View style={[styles.quickPortRow, { borderBottomColor: tokens.border, backgroundColor: tokens.bgPanel }]}>
                {exposedUrls.map((u) => (
                  <Pressable
                    key={u}
                    onPress={() => handleGoUrl(u)}
                    style={[styles.quickPortChip, { borderColor: tokens.accentBorder, backgroundColor: tokens.accentSoftBg }]}
                  >
                    <Text style={[styles.quickPortText, { color: tokens.accentText }]} numberOfLines={1}>
                      {u.replace(/^https?:\/\/[^/]+/, "")}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
            <BrowserPreviewView
              url={activeBrowserUrl}
              reloadNonce={reloadNonce}
              style={styles.webView}
            />
          </View>
        ) : null}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  panel: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    borderLeftWidth: 1,
  },
  nativeWebWrap: {
    flex: 1,
  },
  hidden: {
    display: "none",
  },
  webView: {
    flex: 1,
  },
  browserPane: {
    flex: 1,
  },
  browserHeader: {
    flexDirection: "row",
    alignItems: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingRight: 4,
  },
  browserTabStrip: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
  },
  browserTab: {
    paddingHorizontal: 9,
    paddingVertical: 10,
    borderBottomWidth: 2,
    borderBottomColor: "transparent",
  },
  browserTabText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  urlBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  urlInput: {
    flex: 1,
    height: 34,
    paddingHorizontal: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  goBtn: {
    height: 34,
    paddingHorizontal: 10,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  goBtnText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "700",
  },
  iconBtn: {
    width: 30,
    height: 30,
    alignItems: "center",
    justifyContent: "center",
  },
  quickPortRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  quickPortChip: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    paddingHorizontal: 8,
    paddingVertical: 3,
    maxWidth: "100%",
  },
  quickPortText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
});
