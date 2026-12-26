import React, { useMemo } from "react";
import { View } from "react-native";
import { SvgXml } from "react-native-svg";
import { renderDeviceOsIconSvg } from "@localmcp/client-core";

export function DeviceOsIcon({
  device,
  size = 15,
  color = "#9e988e",
  preferOsBrand = true,
}: {
  readonly device?: Record<string, unknown> | string | null;
  readonly size?: number;
  readonly color?: string;
  readonly preferOsBrand?: boolean;
}) {
  const xml = useMemo(
    () => renderDeviceOsIconSvg(device, { color, preferOsBrand }),
    [device, color, preferOsBrand]
  );
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <SvgXml xml={xml} width={size} height={size} />
    </View>
  );
}
