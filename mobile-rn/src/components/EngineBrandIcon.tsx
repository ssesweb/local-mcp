import React, { useMemo } from "react";
import { Image, StyleSheet, View } from "react-native";
import { SvgXml } from "react-native-svg";
import { getEngineIconSpec, renderEngineIconSvg } from "@localmcp/client-core";

function isDarkHexColor(color: string): boolean {
  const clean = String(color || "").trim().replace(/^#/, "");
  if (!/^[0-9a-f]{3}([0-9a-f]{3})?$/i.test(clean)) return false;
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum < 0.52;
}

const WHITE_CARD_ENGINE_RE = /<rect\b[^>]*fill="#(?:fff|ffffff|fbfbfb|f8f9fa|f5f5f5)"[^>]*>/i;
const WHITE_ONLY_FILL_RE = /fill="(?:#fff|#ffffff|white|#fbfbfb)"/i;
const DARK_OR_COLOR_FILL_RE = /fill="(?!(?:#fff|#ffffff|white|#fbfbfb|none)\b)[^"]+"/i;

export function EngineBrandIcon({
  engine,
  size = 18,
  monoColor = "#9e988e",
  isLight,
}: {
  readonly engine?: string | null;
  readonly size?: number;
  readonly monoColor?: string;
  readonly isLight?: boolean;
}) {
  const lightSurface = isLight ?? isDarkHexColor(monoColor);
  const spec = useMemo(() => getEngineIconSpec(engine), [engine]);
  const { svgXml, needsLightFrame } = useMemo(() => {
    if (spec.pngDataUri) return { svgXml: "", needsLightFrame: false };
    let xml = renderEngineIconSvg(spec.id, { color: monoColor });
    let frame = false;
    if (lightSurface && !spec.isMono) {
      const hasWhiteBg = WHITE_CARD_ENGINE_RE.test(xml) || spec.id === "codex" || spec.id === "dsh";
      const hasGradient = /<(?:linearGradient|radialGradient)\b/i.test(xml);
      const hasColorFill = DARK_OR_COLOR_FILL_RE.test(xml);
      if (hasWhiteBg) {
        frame = true;
      } else if (WHITE_ONLY_FILL_RE.test(xml) && !hasGradient && !hasColorFill) {
        xml = xml.replace(/fill="(?:#fff|#ffffff|white|#fbfbfb)"/gi, `fill="${monoColor}"`);
      }
    }
    return { svgXml: xml, needsLightFrame: frame };
  }, [spec.id, spec.pngDataUri, spec.isMono, monoColor, lightSurface]);

  if (spec.pngDataUri) {
    return (
      <Image
        source={{ uri: spec.pngDataUri }}
        style={{ width: size, height: size, borderRadius: 2 }}
        resizeMode="contain"
      />
    );
  }

  return (
    <View
      style={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: needsLightFrame ? 3 : 0,
        borderWidth: needsLightFrame ? StyleSheet.hairlineWidth : 0,
        borderColor: needsLightFrame ? "rgba(25,24,21,0.18)" : "transparent",
        overflow: needsLightFrame ? "hidden" : "visible",
      }}
    >
      <SvgXml xml={svgXml} width={size} height={size} />
    </View>
  );
}
