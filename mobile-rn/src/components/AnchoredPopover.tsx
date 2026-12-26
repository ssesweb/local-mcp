import React from "react";
import { Modal, Pressable, StyleSheet, View, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ThemePaletteTokens } from "@localmcp/client-core";

export interface PopoverAnchor {
  readonly top?: number;
  readonly right?: number;
  readonly left?: number;
  readonly minWidth?: number;
}

export function AnchoredPopover({
  visible,
  onClose,
  tokens,
  anchor = { top: 48, right: 10, minWidth: 196 },
  children,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly tokens: ThemePaletteTokens;
  readonly anchor?: PopoverAnchor;
  readonly children: React.ReactNode;
}) {
  const insets = useSafeAreaInsets();
  if (!visible) return null;

  const posStyle: ViewStyle = {
    top: (anchor.top ?? 48) + insets.top,
    minWidth: anchor.minWidth ?? 196,
    ...(anchor.left !== undefined ? { left: anchor.left } : { right: anchor.right ?? 10 }),
  };

  return (
    <Modal visible={visible} transparent animationType="none" statusBarTranslucent onRequestClose={onClose}>
      <View style={styles.root}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <View
          style={[
            styles.card,
            posStyle,
            {
              backgroundColor: tokens.bgOverlay,
              borderColor: tokens.border,
            },
          ]}
        >
          {children}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  card: {
    position: "absolute",
    borderWidth: 1,
    borderRadius: 3,
    paddingVertical: 4,
    maxWidth: 260,
    elevation: 12,
    shadowColor: "#000000",
    shadowOpacity: 0.36,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
  },
});
