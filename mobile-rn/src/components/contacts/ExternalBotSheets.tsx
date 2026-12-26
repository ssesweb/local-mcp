import React, { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Copy, Link2, Share2 } from "lucide-react-native";
import {
  BOT_AVATAR_GALLERY,
  BOT_AVATAR_PALETTE,
  DESIGN_METRICS,
  getGalleryAvatarById,
  type ThemePaletteTokens,
  type UiCopy,
} from "@localmcp/client-core";
import { BotAvatar } from "../BotAvatar";
import { BottomSheet } from "../BottomSheet";
import { BrandMonoText } from "../BrandMonoText";
import { LmcpBridge } from "../../native/bridge";

const SOURCE_PRESETS = ["Muse", "Grok Bot", "Doubao", "Gemini Agent", "Claude", "ChatGPT", "OpenClaw"];

export function ExternalBotEnrollSheet({
  visible,
  onClose,
  tokens,
  copy,
  fetchCapabilities,
  onEnroll,
  showToast,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly fetchCapabilities: () => Promise<Record<string, unknown> | null>;
  readonly onEnroll: (
    payload: Readonly<Record<string, unknown>>
  ) => Promise<{ ok: boolean; guide?: string; expiresAt?: number; error?: string }>;
  readonly showToast: (text: string, tone?: "info" | "ok" | "warn" | "error") => void;
}) {
  const rooms = copy.workbench.rooms;
  const [loadingCaps, setLoadingCaps] = useState(false);
  const [capsEnabled, setCapsEnabled] = useState(true);
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  const [description, setDescription] = useState("");
  const [soul, setSoul] = useState("");
  const [shapeId, setShapeId] = useState(BOT_AVATAR_GALLERY[1]?.id || "blob");
  const [color, setColor] = useState<string>(BOT_AVATAR_PALETTE[0]?.value || "#dfb053");
  const [saving, setSaving] = useState(false);
  const [guideText, setGuideText] = useState("");
  const [guideHint, setGuideHint] = useState("");

  useEffect(() => {
    if (!visible) return;
    setName("");
    setSource("");
    setDescription("");
    setSoul("");
    setGuideText("");
    setGuideHint("");
    setLoadingCaps(true);
    let cancelled = false;
    void fetchCapabilities()
      .then((caps) => {
        if (cancelled) return;
        setCapsEnabled(caps?.enabled !== false);
      })
      .finally(() => {
        if (!cancelled) setLoadingCaps(false);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, fetchCapabilities]);

  const handleCreate = async () => {
    if (!name.trim() || saving) return;
    setSaving(true);
    const requestId = `ext_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const res = await onEnroll({
      requestId,
      name: name.trim(),
      source: source.trim() || undefined,
      description: description.trim(),
      soul: soul.trim() || undefined,
      avatar: {
        kind: "open-bot-avatar",
        definition: getGalleryAvatarById(shapeId) ?? BOT_AVATAR_GALLERY[0],
        color,
      },
      transports: [{ type: "signal_poll" }],
    });
    setSaving(false);
    if (res.ok) {
      setGuideText(res.guide || "");
      setGuideHint(rooms.externalBotGuideWarning);
      showToast(rooms.botSaved, "ok");
    } else {
      showToast(res.error || rooms.externalBotError, "error");
    }
  };

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker="EXTERNAL // BOT"
      title={rooms.externalBotCreate}
      closeLabel={copy.workbench.closePopover}
      maxHeight="88%"
      footer={
        guideText ? (
          <Pressable
            onPress={() => {
              void LmcpBridge.copyToClipboard(guideText);
              showToast(rooms.externalBotCopyGuide, "ok");
            }}
            style={[styles.btnPrimary, { backgroundColor: tokens.accent }]}
          >
            <Copy size={15} color={tokens.accentForeground} />
            <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
              {rooms.externalBotCopyGuide}
            </Text>
          </Pressable>
        ) : (
          <Pressable
            disabled={!name.trim() || saving || !capsEnabled}
            onPress={() => void handleCreate()}
            style={[
              styles.btnPrimary,
              { backgroundColor: tokens.accent, opacity: !name.trim() || saving || !capsEnabled ? 0.5 : 1 },
            ]}
          >
            {saving ? (
              <ActivityIndicator size="small" color={tokens.accentForeground} />
            ) : (
              <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
                {rooms.externalBotCreate}
              </Text>
            )}
          </Pressable>
        )
      }
    >
      <ScrollView contentContainerStyle={styles.scrollBody} keyboardShouldPersistTaps="handled">
        {loadingCaps ? <ActivityIndicator size="small" color={tokens.accentText} /> : null}
        {!capsEnabled ? (
          <Text style={[styles.hint, { color: tokens.statusError }]}>{rooms.externalBotDisabled}</Text>
        ) : null}

        {guideText ? (
          <View style={styles.section}>
            <Text style={[styles.label, { color: tokens.accentText }]}>{rooms.externalBotGuide}</Text>
            {guideHint ? <Text style={[styles.hint, { color: tokens.statusWaiting }]}>{guideHint}</Text> : null}
            <View style={[styles.guideBox, { backgroundColor: tokens.bgSecondary, borderColor: tokens.accentBorder }]}>
              <Text style={[styles.guideText, { color: tokens.textPrimary }]} selectable>
                {guideText}
              </Text>
            </View>
          </View>
        ) : (
          <>
            <View style={styles.avatarRow}>
              <BotAvatar shapeId={shapeId} color={color} size={46} showStateDot={false} tokens={tokens} />
              <View style={styles.flex}>
                <Text style={[styles.label, { color: tokens.textSecondary }]}>{rooms.botName}</Text>
                <TextInput
                  value={name}
                  onChangeText={setName}
                  placeholder={rooms.externalBotExternal}
                  placeholderTextColor={tokens.textSecondary}
                  style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
                />
              </View>
            </View>

            <Text style={[styles.label, { color: tokens.textSecondary }]}>{rooms.externalBotSource}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
              {SOURCE_PRESETS.map((preset) => {
                const active = source.toLowerCase() === preset.toLowerCase();
                return (
                  <Pressable
                    key={preset}
                    onPress={() => setSource(preset)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                        borderColor: active ? tokens.accentBorder : tokens.border,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                      {preset}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
            <TextInput
              value={source}
              onChangeText={setSource}
              placeholder={rooms.externalBotSourcePlaceholder}
              placeholderTextColor={tokens.textSecondary}
              style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
            />

            <Text style={[styles.label, { color: tokens.textSecondary }]}>{rooms.botAvatarShape}</Text>
            <View style={styles.shapeGrid}>
              {BOT_AVATAR_GALLERY.slice(0, 16).map((item) => {
                const active = shapeId === item.id;
                return (
                  <Pressable
                    key={item.id}
                    onPress={() => setShapeId(item.id)}
                    style={[
                      styles.shapeCell,
                      {
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                        borderColor: active ? tokens.accentBorder : "transparent",
                      },
                    ]}
                  >
                    <BotAvatar shapeId={item.id} color={color} size={26} showStateDot={false} tokens={tokens} />
                  </Pressable>
                );
              })}
            </View>

            <Text style={[styles.label, { color: tokens.textSecondary }]}>{rooms.externalBotAdapters}</Text>
            <View style={[styles.transportRow, { backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}>
              <Text style={[styles.chipText, { color: tokens.accentText }]}>{rooms.externalBotSignal}</Text>
            </View>

            <Text style={[styles.label, { color: tokens.textSecondary }]}>{rooms.externalBotDescription}</Text>
            <TextInput
              value={description}
              onChangeText={setDescription}
              placeholder={rooms.botPurposePlaceholder}
              placeholderTextColor={tokens.textSecondary}
              style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
            />

            <Text style={[styles.label, { color: tokens.textSecondary }]}>{rooms.botSoul}</Text>
            <TextInput
              value={soul}
              onChangeText={setSoul}
              multiline
              placeholder={rooms.botPurposePlaceholder}
              placeholderTextColor={tokens.textSecondary}
              style={[styles.inputMulti, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
            />
          </>
        )}
      </ScrollView>
    </BottomSheet>
  );
}

export function ExternalContactInviteSheet({
  visible,
  onClose,
  tokens,
  copy,
  initialMode = "invite",
  onCreateInvite,
  onJoinInvite,
  showToast,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly initialMode?: "invite" | "join";
  readonly onCreateInvite: (
    permission: "full" | "readonly"
  ) => Promise<{ ok: boolean; uri?: string; shortCode?: string; error?: string }>;
  readonly onJoinInvite: (uri: string) => Promise<{ ok: boolean; error?: string }>;
  readonly showToast: (text: string, tone?: "info" | "ok" | "warn" | "error") => void;
}) {
  const rooms = copy.workbench.rooms;
  const [perm, setPerm] = useState<"full" | "readonly">("readonly");
  const [inviteUri, setInviteUri] = useState("");
  const [shortCode, setShortCode] = useState("");
  const [joinInput, setJoinInput] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setJoinInput("");
    if (initialMode === "invite") {
      setInviteUri("");
      setShortCode("");
    }
  }, [visible, initialMode]);

  const handleGenerate = async () => {
    setBusy(true);
    const res = await onCreateInvite(perm);
    setBusy(false);
    if (res.ok && res.uri) {
      setInviteUri(res.uri);
      setShortCode(res.shortCode || "");
      void LmcpBridge.copyToClipboard(res.uri);
      showToast(rooms.externalContactInviteCopiedBtn, "ok");
    } else {
      showToast(res.error || copy.workbench.errorGeneric, "error");
    }
  };

  const handleJoin = async () => {
    if (!joinInput.trim() || busy) return;
    setBusy(true);
    const res = await onJoinInvite(joinInput.trim());
    setBusy(false);
    if (res.ok) {
      showToast(rooms.botSaved, "ok");
      onClose();
    } else {
      showToast(res.error || copy.workbench.errorGeneric, "error");
    }
  };

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker="PEER // INVITE"
      title={rooms.externalContactShareInviteBtn}
      closeLabel={copy.workbench.closePopover}
    >
      <ScrollView contentContainerStyle={styles.scrollBody} keyboardShouldPersistTaps="handled">
        <Text style={[styles.label, { color: tokens.accentText }]}>{rooms.connectPermissionLabel}</Text>
        <View style={styles.chipRow}>
          {(["readonly", "full"] as const).map((p) => {
            const active = perm === p;
            return (
              <Pressable
                key={p}
                onPress={() => setPerm(p)}
                style={[
                  styles.chip,
                  {
                    backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                    borderColor: active ? tokens.accentBorder : tokens.border,
                  },
                ]}
              >
                <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                  {p === "readonly" ? rooms.connectPermReadonly : rooms.connectPermFull}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <Pressable
          disabled={busy}
          onPress={() => void handleGenerate()}
          style={[styles.btnPrimary, { backgroundColor: tokens.accent, opacity: busy ? 0.6 : 1 }]}
        >
          <Share2 size={15} color={tokens.accentForeground} />
          <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
            {rooms.externalContactShareInviteBtn}
          </Text>
        </Pressable>

        {inviteUri ? (
          <View style={[styles.guideBox, { backgroundColor: tokens.bgSecondary, borderColor: tokens.accentBorder }]}>
            <BrandMonoText weight="medium" style={[styles.guideText, { color: tokens.textPrimary }]}>
              {inviteUri}
            </BrandMonoText>
            {shortCode ? (
              <BrandMonoText weight="semibold" style={[styles.hint, { color: tokens.accentText }]}>
                {shortCode}
              </BrandMonoText>
            ) : null}
          </View>
        ) : null}

        <View style={[styles.divider, { backgroundColor: tokens.border }]} />
        <Text style={[styles.label, { color: tokens.textSecondary }]}>{rooms.connectEndpointPlaceholder}</Text>
        <TextInput
          value={joinInput}
          onChangeText={setJoinInput}
          placeholder="localmcp://..."
          placeholderTextColor={tokens.textSecondary}
          autoCapitalize="none"
          autoCorrect={false}
          style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
        />
        <Pressable
          disabled={busy || !joinInput.trim()}
          onPress={() => void handleJoin()}
          style={[
            styles.btnGhost,
            { borderColor: tokens.accentBorder, backgroundColor: tokens.accentSoftBg, opacity: !joinInput.trim() ? 0.5 : 1 },
          ]}
        >
          <Link2 size={15} color={tokens.accentText} />
          <Text style={[styles.chipText, { color: tokens.accentText }]}>{rooms.connectSubmitBtn}</Text>
        </Pressable>
      </ScrollView>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  scrollBody: { paddingHorizontal: 14, paddingVertical: 12, gap: 10 },
  section: { gap: 8 },
  avatarRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  label: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  input: { height: 40, borderWidth: 1, borderRadius: 3, paddingHorizontal: 10, fontSize: 14 },
  inputMulti: { height: 82, borderWidth: 1, borderRadius: 3, padding: 10, fontSize: 14, textAlignVertical: "top" },
  chipRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: { paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderRadius: 3 },
  chipText: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  shapeGrid: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  shapeCell: { width: 42, height: 42, borderRadius: 3, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  transportRow: { paddingHorizontal: 10, paddingVertical: 8, borderRadius: 3, borderWidth: StyleSheet.hairlineWidth },
  guideBox: { padding: 10, borderWidth: 1, borderRadius: 3, gap: 6 },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: 4 },
  btnPrimary: {
    height: 40,
    borderRadius: 3,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  btnPrimaryText: { fontSize: 14, fontWeight: "600" },
  btnGhost: {
    height: 40,
    borderRadius: 3,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  hint: { fontSize: DESIGN_METRICS.minFontSizePx, lineHeight: 18 },
  guideText: { fontSize: DESIGN_METRICS.minFontSizePx, lineHeight: 19 },
});
