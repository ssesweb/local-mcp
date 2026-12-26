import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { X } from "lucide-react-native";
import { DESIGN_METRICS, type ThemePaletteTokens } from "@localmcp/client-core";

export type ToastTone = "info" | "ok" | "warn" | "error";

export interface ToastItem {
  readonly id: string;
  readonly text: string;
  readonly tone: ToastTone;
}

export function ToastStack({
  toasts,
  tokens,
  onDismiss,
  closeLabel,
  topOffset = 56,
}: {
  readonly toasts: readonly ToastItem[];
  readonly tokens: ThemePaletteTokens;
  readonly onDismiss: (id: string) => void;
  readonly closeLabel?: string;
  readonly topOffset?: number;
}) {
  if (!toasts || toasts.length === 0) return null;
  const visible = toasts.slice(-3);

  const toneColor = (tone: ToastTone) => {
    if (tone === "error") return tokens.statusError;
    if (tone === "warn") return tokens.statusWaiting;
    if (tone === "ok") return tokens.statusRunning;
    return tokens.accent;
  };

  return (
    <View pointerEvents="box-none" style={[styles.stack, { top: topOffset }]}>
      {visible.map((item) => {
        const sem = toneColor(item.tone);
        return (
          <Pressable
            key={item.id}
            onPress={() => onDismiss(item.id)}
            accessibilityRole="alert"
            style={[
              styles.card,
              {
                backgroundColor: tokens.bgOverlay,
                borderColor: tokens.border,
                borderLeftColor: sem,
              },
            ]}
          >
            <View style={[styles.dot, { backgroundColor: sem }]} />
            <Text style={[styles.msg, { color: tokens.textPrimary }]} numberOfLines={3}>
              {item.text}
            </Text>
            <Pressable
              onPress={() => onDismiss(item.id)}
              hitSlop={8}
              accessibilityLabel={closeLabel}
              style={styles.closeBtn}
            >
              <X size={13} color={tokens.textSecondary} strokeWidth={DESIGN_METRICS.iconStroke} />
            </Pressable>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: {
    position: "absolute",
    left: 12,
    right: 12,
    zIndex: 120,
    alignItems: "center",
    gap: 6,
  },
  card: {
    maxWidth: "100%",
    minHeight: 34,
    paddingVertical: 7,
    paddingLeft: 11,
    paddingRight: 9,
    borderRadius: 3,
    borderWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 2.5,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    elevation: 10,
    shadowColor: "#000000",
    shadowOpacity: 0.36,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 999,
    flexShrink: 0,
  },
  msg: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "500",
    lineHeight: 18,
    flexShrink: 1,
  },
  closeBtn: {
    alignItems: "center",
    justifyContent: "center",
    opacity: 0.72,
    flexShrink: 0,
  },
});
