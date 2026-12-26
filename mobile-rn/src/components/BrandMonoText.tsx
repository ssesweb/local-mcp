import React from "react";
import { Text, type StyleProp, type TextProps, type TextStyle } from "react-native";

export type BrandMonoWeight = "medium" | "semibold" | "bold";

const FONT_BY_WEIGHT: Readonly<Record<BrandMonoWeight, string>> = Object.freeze({
  medium: "ChakraPetch-Medium",
  semibold: "ChakraPetch-SemiBold",
  bold: "ChakraPetch-Bold",
});

export interface BrandMonoTextProps extends TextProps {
  readonly weight?: BrandMonoWeight;
  readonly style?: StyleProp<TextStyle>;
}

/**
 * Isolated typography wrapper for Latin identifiers, telemetry codes, and numeric counters.
 * Never binds fontWeight alongside custom ChakraPetch TTF faces on Android.
 */
export function BrandMonoText({ weight = "semibold", style, children, ...rest }: BrandMonoTextProps) {
  return (
    <Text
      {...rest}
      style={[
        {
          fontFamily: FONT_BY_WEIGHT[weight],
          fontVariant: ["tabular-nums"],
        },
        style,
      ]}
    >
      {children}
    </Text>
  );
}
