import React from "react";
import type { BotAvatarState, ThemePaletteTokens } from "@localmcp/client-core";
import { BotAvatar, type BotAvatarAuth } from "./BotAvatar";

export function BotAvatarCard({
  name,
  botId,
  avatar,
  state = "idle",
  size = 28,
  tokens,
  auth,
}: {
  readonly name: string;
  readonly botId: string;
  readonly avatar?: unknown;
  readonly state?: BotAvatarState;
  readonly size?: number;
  readonly tokens: ThemePaletteTokens;
  readonly auth?: BotAvatarAuth | null;
}) {
  return (
    <BotAvatar
      avatar={avatar}
      seedName={name || botId}
      state={state}
      size={size}
      tokens={tokens}
      auth={auth}
    />
  );
}
