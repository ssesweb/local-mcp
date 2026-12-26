import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { MessageSquare, Power, SlidersHorizontal, Users } from "lucide-react-native";
import { DESIGN_METRICS, MOBILE_TAB_ORDER, type MobileTabId } from "@localmcp/client-core";
import { BrandMonoText } from "./BrandMonoText";
import { useAppStore } from "../state/AppStore";

export function BottomTabBar() {
  const {
    activeTab,
    setActiveTab,
    tokens,
    copy,
    pendingQuestions,
    connectionState,
    appUpdateState,
  } = useAppStore();

  const pendingBadgeCount = pendingQuestions.filter((q) => !q.status || q.status === "pending").length;
  const hasUpdateAvailable = String(appUpdateState.status || "").toLowerCase() === "available";
  const connectDotColor =
    connectionState === "online"
      ? tokens.statusRunning
      : connectionState === "connecting"
        ? tokens.statusWaiting
        : connectionState === "error"
          ? tokens.statusError
          : "";

  const labelFor = (tab: MobileTabId): string => {
    const rooms = copy.workbench.rooms;
    switch (tab) {
      case "messages":
        return rooms.tabMessages;
      case "contacts":
        return rooms.tabContacts;
      case "connect":
        return rooms.tabConnect;
      case "me":
        return rooms.tabMe;
    }
  };

  const renderIcon = (tab: MobileTabId, color: string) => {
    const size = 20;
    const stroke = 1.7;
    switch (tab) {
      case "messages":
        return <MessageSquare size={size} color={color} strokeWidth={stroke} />;
      case "contacts":
        return <Users size={size} color={color} strokeWidth={stroke} />;
      case "connect":
        return <Power size={size} color={color} strokeWidth={stroke} />;
      case "me":
        return <SlidersHorizontal size={size} color={color} strokeWidth={stroke} />;
    }
  };

  return (
    <View style={[styles.bar, { backgroundColor: tokens.bgRail, borderTopColor: tokens.border }]}>
      {MOBILE_TAB_ORDER.map((tab) => {
        const active = activeTab === tab;
        const color = active ? tokens.accentText : tokens.textSecondary;
        const showMsgBadge = tab === "messages" && pendingBadgeCount > 0;
        const showConnDot = tab === "connect" && Boolean(connectDotColor);
        const showUpdateDot = tab === "me" && hasUpdateAvailable;

        return (
          <Pressable
            key={tab}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => setActiveTab(tab)}
            style={styles.tabItem}
          >
            <View style={styles.iconWrap}>
              {renderIcon(tab, color)}
              {showMsgBadge ? (
                <View style={[styles.badge, { backgroundColor: tokens.statusError }]}>
                  <BrandMonoText weight="bold" style={styles.badgeText}>
                    {pendingBadgeCount > 99 ? "99+" : String(pendingBadgeCount)}
                  </BrandMonoText>
                </View>
              ) : showConnDot ? (
                <View style={[styles.dot, { backgroundColor: connectDotColor }]} />
              ) : showUpdateDot ? (
                <View style={[styles.dot, { backgroundColor: tokens.statusError }]} />
              ) : null}
            </View>
            <Text style={[styles.label, { color, fontWeight: active ? "600" : "500" }]} numberOfLines={1}>
              {labelFor(tab)}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    minHeight: 54,
    paddingTop: 4,
    paddingBottom: 6,
    paddingHorizontal: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  tabItem: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
    paddingHorizontal: 4,
  },
  iconWrap: {
    position: "relative",
    width: 24,
    height: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  badge: {
    position: "absolute",
    top: -4,
    right: -14,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    color: "#ffffff",
    lineHeight: 16,
  },
  dot: {
    position: "absolute",
    top: -2,
    right: -6,
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  label: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    lineHeight: 15,
  },
});
