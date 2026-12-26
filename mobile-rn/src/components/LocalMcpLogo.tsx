import React from "react";
import { View } from "react-native";
import { SvgXml } from "react-native-svg";
import { LOCALMCP_BRAND_LOGO_SVG } from "@localmcp/client-core";

export function LocalMcpLogo({ size = 24 }: { readonly size?: number }) {
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <SvgXml xml={LOCALMCP_BRAND_LOGO_SVG} width={size} height={size} />
    </View>
  );
}
