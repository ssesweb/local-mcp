import React, { useMemo } from "react";
import { Image, StyleSheet, View } from "react-native";
import { SvgXml } from "react-native-svg";
import {
  isSameEndpointOrigin,
  renderBotAvatarSvg,
  resolveBotAvatarConfig,
  type BotAvatarState,
  type ThemePaletteTokens,
} from "@localmcp/client-core";

export interface BotAvatarAuth {
  readonly origin: string;
  readonly bearer: string;
  readonly peer: string;
  readonly deviceId: string;
}

export function BotAvatar({
  avatar,
  shapeId,
  color,
  seedName = "Bot",
  state = "idle",
  size = 24,
  showStateDot = true,
  tokens,
  auth,
}: {
  readonly avatar?: unknown;
  readonly shapeId?: string;
  readonly color?: string;
  readonly seedName?: string;
  readonly state?: BotAvatarState;
  readonly size?: number;
  readonly showStateDot?: boolean;
  readonly tokens: ThemePaletteTokens;
  readonly auth?: BotAvatarAuth | null;
}) {
  const cfg = useMemo(
    () => (shapeId ? null : resolveBotAvatarConfig(avatar, seedName, { allowLocalPath: true })),
    [avatar, shapeId, seedName]
  );

  const svgXml = useMemo(() => {
    if (!shapeId && cfg?.kind === "image") return "";
    const raw = renderBotAvatarSvg({
      ...(shapeId ? { shapeId } : { avatar }),
      ...(color ? { color } : {}),
      seedName,
      state,
    });
    if (tokens.mode !== "light") return raw;
    // Give very light avatar bodies (e.g. #f4f4f4 Ghost / Egg) a crisp subtle contour on ZENITH light bg.
    return raw.replace(
      /fill="(#(?:f[0-9a-f]|e[8-9a-f])[0-9a-f]{4})"/gi,
      'fill="$1" stroke="rgba(22,21,19,0.28)" stroke-width="2.2" stroke-linejoin="round"'
    );
  }, [shapeId, cfg, avatar, color, seedName, state, tokens.mode]);

  const imgSource = useMemo(() => {
    if (shapeId || cfg?.kind !== "image" || !cfg.url) return null;
    const rawUrl = cfg.url;
    const isAbs = /^https?:\/\//i.test(rawUrl);
    const origin = (auth?.origin || "").replace(/\/+$/, "");
    const absUrl = isAbs ? rawUrl : origin ? `${origin}${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}` : "";
    if (!absUrl) return null;
    const isSameOrigin = Boolean(origin && isSameEndpointOrigin(absUrl, origin));
    if (!isSameOrigin || !auth) {
      return { uri: absUrl };
    }
    const headers: Record<string, string> = {};
    if (auth.bearer) headers.Authorization = `Bearer ${auth.bearer}`;
    if (auth.peer) headers["x-peer-token"] = auth.peer;
    if (auth.deviceId) headers["X-LocalMCP-Device"] = auth.deviceId;
    return Object.keys(headers).length > 0 ? { uri: absUrl, headers } : { uri: absUrl };
  }, [shapeId, cfg, auth]);

  const dotSize = Math.max(7, Math.min(11, Math.round(size * 0.3)));
  const dotColor =
    state === "working" || state === "thinking"
      ? tokens.accent
      : state === "waiting"
        ? tokens.statusWaiting
        : state === "blocked"
          ? tokens.statusError
          : state === "done"
            ? tokens.statusRunning
            : tokens.textSecondary;

  return (
    <View style={[styles.wrap, { width: size, height: size }]}>
      {imgSource ? (
        <Image
          source={imgSource}
          style={{ width: size, height: size, borderRadius: 999, backgroundColor: tokens.bgSecondary }}
          resizeMode="cover"
        />
      ) : (
        <SvgXml xml={svgXml} width={size} height={size} />
      )}
      {showStateDot ? (
        <View
          style={[
            styles.dot,
            {
              width: dotSize,
              height: dotSize,
              borderRadius: 999,
              backgroundColor: dotColor,
              borderColor: tokens.bgPanel,
            },
          ]}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  dot: {
    position: "absolute",
    right: -1,
    bottom: -1,
    borderWidth: 1.5,
  },
});
