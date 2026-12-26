import React, { useEffect, useRef } from "react";
import { Animated, StyleSheet, View } from "react-native";
import type { ThemePaletteTokens } from "@localmcp/client-core";

const ROWS = [0.72, 0.56, 0.84, 0.62, 0.78, 0.48, 0.68, 0.6];

export function SessionListSkeleton({ tokens }: { readonly tokens: ThemePaletteTokens }) {
  const pulse = useRef(new Animated.Value(0.42)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.85, duration: 750, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0.42, duration: 750, useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [pulse]);

  return (
    <View style={styles.wrap}>
      {ROWS.map((titleRatio, idx) => (
        <View key={idx} style={[styles.row, { borderBottomColor: tokens.border }]}>
          <Animated.View style={[styles.icon, { backgroundColor: tokens.bgSecondary, opacity: pulse }]} />
          <View style={styles.body}>
            <Animated.View
              style={[
                styles.titleBar,
                { width: `${Math.round(titleRatio * 100)}%`, backgroundColor: tokens.bgSecondary, opacity: pulse },
              ]}
            />
            <Animated.View
              style={[
                styles.metaBar,
                { width: `${Math.round((titleRatio * 0.65) * 100)}%`, backgroundColor: tokens.bgSecondary, opacity: pulse },
              ]}
            />
          </View>
          <Animated.View style={[styles.timeBar, { backgroundColor: tokens.bgSecondary, opacity: pulse }]} />
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    paddingHorizontal: 10,
    paddingTop: 6,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  icon: {
    width: 18,
    height: 18,
    borderRadius: 3,
  },
  body: {
    flex: 1,
    gap: 6,
  },
  titleBar: {
    height: 13,
    borderRadius: 2,
  },
  metaBar: {
    height: 10,
    borderRadius: 2,
  },
  timeBar: {
    width: 28,
    height: 10,
    borderRadius: 2,
  },
});
