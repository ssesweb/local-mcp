import React, { useEffect, useRef, useState } from "react";
import {
  Animated,
  Dimensions,
  Easing,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
  type DimensionValue,
} from "react-native";
import { X } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DESIGN_METRICS, type ThemePaletteTokens } from "@localmcp/client-core";
import { BrandMonoText } from "./BrandMonoText";

export interface BottomSheetProps {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly tokens: ThemePaletteTokens;
  readonly title?: string;
  readonly kicker?: string;
  readonly closeLabel?: string;
  readonly maxHeight?: DimensionValue;
  readonly headerRight?: React.ReactNode;
  readonly footer?: React.ReactNode;
  readonly children: React.ReactNode;
}

export function BottomSheet({
  visible,
  onClose,
  tokens,
  title,
  kicker,
  closeLabel,
  maxHeight = "88%",
  headerRight,
  footer,
  children,
}: BottomSheetProps) {
  const insets = useSafeAreaInsets();
  const [rendered, setRendered] = useState(visible);
  const translateY = useRef(new Animated.Value(Dimensions.get("window").height * 0.65)).current;
  const backdropOpacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (visible) {
      setRendered(true);
      Animated.parallel([
        Animated.timing(backdropOpacity, {
          toValue: 1,
          duration: 180,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.spring(translateY, {
          toValue: 0,
          damping: 26,
          stiffness: 320,
          mass: 0.9,
          useNativeDriver: true,
        }),
      ]).start();
    } else if (rendered) {
      Animated.parallel([
        Animated.timing(backdropOpacity, {
          toValue: 0,
          duration: 150,
          easing: Easing.in(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(translateY, {
          toValue: Dimensions.get("window").height * 0.65,
          duration: 160,
          easing: Easing.in(Easing.cubic),
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        if (finished) setRendered(false);
      });
    }
  }, [visible, rendered, translateY, backdropOpacity]);

  if (!rendered) return null;

  return (
    <Modal visible={rendered} transparent animationType="none" statusBarTranslucent onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.root}
        behavior="padding"
      >
        <Animated.View style={[styles.backdrop, { opacity: backdropOpacity }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        </Animated.View>
        <Animated.View
          style={[
            styles.sheet,
            {
              maxHeight,
              backgroundColor: tokens.bgOverlay,
              borderColor: tokens.border,
              paddingBottom: Math.max(insets.bottom, 8),
              transform: [{ translateY }],
            },
          ]}
        >
          <View style={styles.handleWrap}>
            <View style={[styles.handleBar, { backgroundColor: tokens.border }]} />
          </View>
          {title || kicker || headerRight ? (
            <View style={[styles.header, { borderBottomColor: tokens.border }]}>
              <View style={styles.headerMeta}>
                {kicker ? (
                  !/[^\x00-\x7F]/.test(kicker) ? (
                    <BrandMonoText weight="semibold" style={[styles.kicker, { color: tokens.accentText }]} numberOfLines={1}>
                      {`[ ${kicker} ]`}
                    </BrandMonoText>
                  ) : (
                    <Text style={[styles.kickerSans, { color: tokens.accentText }]} numberOfLines={1}>
                      {`[ ${kicker} ]`}
                    </Text>
                  )
                ) : null}
                {title ? (
                  <Text style={[styles.title, { color: tokens.textPrimary }]} numberOfLines={1}>
                    {title}
                  </Text>
                ) : null}
              </View>
              <View style={styles.headerRight}>
                {headerRight}
                <Pressable
                  onPress={onClose}
                  hitSlop={8}
                  accessibilityLabel={closeLabel}
                  style={styles.closeBtn}
                >
                  <X size={16} color={tokens.textSecondary} strokeWidth={DESIGN_METRICS.iconStroke} />
                </Pressable>
              </View>
            </View>
          ) : null}
          <View style={styles.body}>{children}</View>
          {footer ? <View style={[styles.footer, { borderTopColor: tokens.border }]}>{footer}</View> : null}
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: "flex-end",
  },
  backdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "rgba(0,0,0,0.58)",
  },
  sheet: {
    width: "100%",
    borderTopWidth: 1,
    borderTopLeftRadius: 3,
    borderTopRightRadius: 3,
    overflow: "hidden",
  },
  handleWrap: {
    alignItems: "center",
    paddingTop: 8,
    paddingBottom: 4,
  },
  handleBar: {
    width: 34,
    height: 3,
    borderRadius: 999,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingTop: 6,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  headerMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  kicker: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    letterSpacing: 0.4,
  },
  kickerSans: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
    letterSpacing: 0.3,
  },
  title: {
    fontSize: 15,
    fontWeight: "600",
  },
  headerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  closeBtn: {
    width: 30,
    height: 30,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 3,
  },
  body: {
    flexShrink: 1,
  },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
});
