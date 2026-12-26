import React, { useMemo } from "react";
import { Image, View } from "react-native";
import { SvgXml } from "react-native-svg";
import { getEngineIconSpec, parseCallerSource, renderCallerSourceIconSvg } from "@localmcp/client-core";

export function CallerSourceIcon({
  source,
  size = 13,
  color = "#9e988e",
}: {
  readonly source?: unknown;
  readonly size?: number;
  readonly color?: string;
}) {
  const parsed = useMemo(() => parseCallerSource(source), [source]);
  const pngUri = useMemo(() => {
    if (parsed.iconKind === "engine" && parsed.engineId) {
      return getEngineIconSpec(parsed.engineId).pngDataUri || "";
    }
    return "";
  }, [parsed]);
  const xml = useMemo(
    () => (pngUri ? "" : renderCallerSourceIconSvg(parsed, { color })),
    [parsed, pngUri, color]
  );

  if (pngUri) {
    return (
      <Image
        source={{ uri: pngUri }}
        style={{ width: size, height: size, borderRadius: 2 }}
        resizeMode="contain"
      />
    );
  }
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <SvgXml xml={xml} width={size} height={size} />
    </View>
  );
}
