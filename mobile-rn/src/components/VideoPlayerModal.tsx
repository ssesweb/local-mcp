import React, { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Download, RotateCcw, Volume2, VolumeX } from "lucide-react-native";
import { DESIGN_METRICS } from "@localmcp/client-core";
import { VideoNativeView } from "../native/VideoNativeView";
import { LmcpBridge } from "../native/bridge";
import { useAppStore } from "../state/AppStore";
import { BottomSheet } from "./BottomSheet";
import { BrandMonoText } from "./BrandMonoText";

const SPEEDS = [1, 1.5, 2] as const;

export function VideoPlayerModal({
  visible,
  sourceUri,
  title,
  onClose,
}: {
  readonly visible: boolean;
  readonly sourceUri: string;
  readonly title: string;
  readonly onClose: () => void;
}) {
  const { tokens, copy, getActiveCredentials, showToast } = useAppStore();
  const creds = getActiveCredentials();
  const [muted, setMuted] = useState(false);
  const [speedIdx, setSpeedIdx] = useState(0);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    if (visible) {
      setErrorMsg("");
      setReloadSeq((n) => n + 1);
    }
  }, [visible, sourceUri]);

  const speed = SPEEDS[speedIdx] ?? 1;

  const handleDownload = async () => {
    if (!sourceUri) return;
    const ok = await LmcpBridge.downloadToDownloads(
      sourceUri,
      title || "video.mp4",
      creds.bearer,
      creds.peer,
      creds.deviceId,
      creds.origin
    );
    showToast(ok ? copy.workbench.filesDownload : copy.workbench.errorGeneric, ok ? "ok" : "error");
  };

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      title={title || copy.workbench.attachmentKindVideo}
      closeLabel={copy.workbench.closePopover}
      headerRight={
        <View style={styles.headerActions}>
          <Pressable
            onPress={() => setMuted((v) => !v)}
            accessibilityLabel={copy.workbench.rooms.muteChatLabel}
            style={[styles.ctrlBtn, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
          >
            {muted ? (
              <VolumeX size={15} color={tokens.textSecondary} strokeWidth={1.75} />
            ) : (
              <Volume2 size={15} color={tokens.accentText} strokeWidth={1.75} />
            )}
          </Pressable>
          <Pressable
            onPress={() => setSpeedIdx((i) => (i + 1) % SPEEDS.length)}
            style={[styles.speedBtn, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
          >
            <BrandMonoText weight="bold" style={[styles.speedText, { color: tokens.textPrimary }]}>
              {`${speed}x`}
            </BrandMonoText>
          </Pressable>
          <Pressable
            onPress={() => void handleDownload()}
            accessibilityLabel={copy.workbench.filesDownload}
            style={[styles.ctrlBtn, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
          >
            <Download size={15} color={tokens.textPrimary} strokeWidth={1.75} />
          </Pressable>
        </View>
      }
    >
      <View style={styles.playerWrap}>
        {visible && sourceUri ? (
          <VideoNativeView
            sourceUri={sourceUri}
            trustedOrigin={creds.origin}
            bearerToken={creds.bearer}
            peerToken={creds.peer}
            deviceId={creds.deviceId}
            muted={muted}
            playbackRate={speed}
            reloadSeq={reloadSeq}
            onVideoError={(ev) => {
              setErrorMsg(ev.nativeEvent.message || copy.workbench.errorNetwork);
            }}
            style={styles.player}
          />
        ) : null}
      </View>
      {errorMsg ? (
        <View style={[styles.errorBar, { borderTopColor: tokens.border, backgroundColor: tokens.bgSecondary }]}>
          <Text style={[styles.errorText, { color: tokens.statusError }]} numberOfLines={2}>
            {errorMsg}
          </Text>
          <Pressable
            onPress={() => {
              setErrorMsg("");
              setReloadSeq((n) => n + 1);
            }}
            style={[styles.retryBtn, { borderColor: tokens.accentBorder, backgroundColor: tokens.accentSoftBg }]}
          >
            <RotateCcw size={13} color={tokens.accentText} strokeWidth={1.75} />
            <Text style={[styles.retryText, { color: tokens.accentText }]}>
              {copy.workbench.retrySendBtn}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  ctrlBtn: {
    width: 30,
    height: 30,
    borderRadius: 3,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  speedBtn: {
    height: 30,
    paddingHorizontal: 8,
    borderRadius: 3,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  speedText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  retryText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  playerWrap: {
    height: 300,
    backgroundColor: "#000000",
  },
  player: {
    flex: 1,
  },
  errorBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  errorText: {
    flex: 1,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  retryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    height: 30,
    borderWidth: 1,
    borderRadius: 3,
  },
});
