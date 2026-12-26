import React, { useEffect, useRef, useState } from "react";
import {
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type ImageSourcePropType,
} from "react-native";
import { Download, RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react-native";
import { DESIGN_METRICS } from "@localmcp/client-core";
import { BrandMonoText } from "./BrandMonoText";

export function ImageLightbox({
  visible,
  source,
  closeLabel,
  downloadLabel,
  onDownload,
  onClose,
}: {
  readonly visible: boolean;
  readonly source: ImageSourcePropType | null;
  readonly closeLabel?: string;
  readonly downloadLabel?: string;
  readonly onDownload?: () => void;
  readonly onClose: () => void;
}) {
  const { width: winW, height: winH } = useWindowDimensions();
  const baseW = Math.max(240, winW - 24);
  const baseH = Math.max(260, winH - 140);
  const [scale, setScale] = useState(1);
  const lastTapRef = useRef(0);

  useEffect(() => {
    if (visible) setScale(1);
  }, [visible, source]);

  if (!visible || !source) return null;

  const handleTapImage = () => {
    const now = Date.now();
    if (now - lastTapRef.current < 280) {
      setScale((s) => (s > 1.1 ? 1 : 2.2));
    }
    lastTapRef.current = now;
  };

  return (
    <Modal visible={visible} transparent animationType="none" statusBarTranslucent onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <ScrollView
          style={styles.scrollOuter}
          contentContainerStyle={styles.scrollContent}
          maximumZoomScale={4}
          minimumZoomScale={1}
          centerContent
          showsVerticalScrollIndicator={false}
        >
          <ScrollView
            horizontal
            contentContainerStyle={styles.scrollInner}
            showsHorizontalScrollIndicator={false}
            bounces={false}
          >
            <Pressable
              onPress={handleTapImage}
              style={{
                width: Math.round(baseW * scale),
                height: Math.round(baseH * scale),
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Image source={source} style={styles.image} resizeMode="contain" />
            </Pressable>
          </ScrollView>
        </ScrollView>

        <View style={styles.topBar}>
          <View style={styles.zoomGroup}>
            <Pressable onPress={() => setScale((s) => Math.max(1, Number((s - 0.5).toFixed(1))))} style={styles.ctrlBtn}>
              <ZoomOut size={18} color="#f2efe9" strokeWidth={DESIGN_METRICS.iconStroke} />
            </Pressable>
            <BrandMonoText weight="semibold" style={styles.zoomText}>
              {`${scale.toFixed(1)}x`}
            </BrandMonoText>
            <Pressable onPress={() => setScale((s) => Math.min(3.5, Number((s + 0.5).toFixed(1))))} style={styles.ctrlBtn}>
              <ZoomIn size={18} color="#f2efe9" strokeWidth={DESIGN_METRICS.iconStroke} />
            </Pressable>
            {scale > 1 ? (
              <Pressable onPress={() => setScale(1)} style={styles.ctrlBtn}>
                <RotateCcw size={16} color="#dfb053" strokeWidth={DESIGN_METRICS.iconStroke} />
              </Pressable>
            ) : null}
          </View>
          <View style={styles.rightBtns}>
            {onDownload ? (
              <Pressable
                onPress={onDownload}
                accessibilityLabel={downloadLabel}
                style={styles.ctrlBtn}
              >
                <Download size={18} color="#f2efe9" strokeWidth={DESIGN_METRICS.iconStroke} />
              </Pressable>
            ) : null}
            <Pressable onPress={onClose} accessibilityLabel={closeLabel} style={styles.closeBtn}>
              <X size={20} color="#f2efe9" strokeWidth={DESIGN_METRICS.iconStroke} />
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.92)",
  },
  scrollOuter: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 12,
  },
  scrollInner: {
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  image: {
    width: "100%",
    height: "100%",
  },
  topBar: {
    position: "absolute",
    top: 40,
    left: 14,
    right: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  zoomGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(25,24,21,0.82)",
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  rightBtns: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  zoomText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    color: "#f2efe9",
    minWidth: 36,
    textAlign: "center",
  },
  ctrlBtn: {
    width: 34,
    height: 34,
    borderRadius: 999,
    backgroundColor: "rgba(25,24,21,0.82)",
    alignItems: "center",
    justifyContent: "center",
  },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 999,
    backgroundColor: "rgba(25,24,21,0.82)",
    alignItems: "center",
    justifyContent: "center",
  },
});
