import React from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import type { QuotaTelemetry, ThemePaletteTokens } from "@localmcp/client-core";

export function DualRingGauge({
  quota,
  tokens,
  onPress,
}: {
  readonly quota: QuotaTelemetry | null;
  readonly tokens: ThemePaletteTokens;
  readonly onPress?: () => void;
}) {
  const ctxPct = quota?.ctxPct;
  const quotaPct = quota?.quotaPct;
  const hasCtx = typeof ctxPct === "number" && Number.isFinite(ctxPct);
  const hasQuota = typeof quotaPct === "number" && Number.isFinite(quotaPct);
  const outerRatio = hasCtx ? Math.max(ctxPct > 0 ? 0.08 : 0, Math.min(1, ctxPct / 100)) : 0;
  const innerRatio = hasQuota ? Math.max(quotaPct > 0 ? 0.08 : 0, Math.min(1, quotaPct / 100)) : 0;
  const isLight = tokens.bgApp.toLowerCase() === "#f5f4f1";
  const trackColor = isLight ? "rgba(22,21,19,0.22)" : "rgba(242,239,233,0.24)";
  const innerColor = hasQuota && quotaPct < 20 ? tokens.statusError : tokens.statusRunning;
  const size = 26;
  const cx = size / 2;
  const rOuter = 10.5;
  const rInner = 6.3;
  const cOuter = 2 * Math.PI * rOuter;
  const cInner = 2 * Math.PI * rInner;

  return (
    <Pressable onPress={onPress} style={[styles.wrap, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}>
      <View style={styles.svgBox}>
        <Svg width={size} height={size}>
          <Circle cx={cx} cy={cx} r={rOuter} stroke={trackColor} strokeWidth={2.2} fill="none" />
          <Circle
            cx={cx}
            cy={cx}
            r={rOuter}
            stroke={tokens.accentBorder}
            strokeWidth={2.2}
            strokeLinecap="round"
            fill="none"
            strokeDasharray={`${cOuter} ${cOuter}`}
            strokeDashoffset={cOuter * (1 - outerRatio)}
            rotation={-90}
            origin={`${cx},${cx}`}
          />
          <Circle cx={cx} cy={cx} r={rInner} stroke={trackColor} strokeWidth={1.9} fill="none" />
          <Circle
            cx={cx}
            cy={cx}
            r={rInner}
            stroke={innerColor}
            strokeWidth={1.9}
            strokeLinecap="round"
            fill="none"
            strokeDasharray={`${cInner} ${cInner}`}
            strokeDashoffset={cInner * (1 - innerRatio)}
            rotation={-90}
            origin={`${cx},${cx}`}
          />
        </Svg>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: {
    width: 32,
    height: 32,
    borderRadius: 3,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  svgBox: {
    width: 26,
    height: 26,
  },
});
