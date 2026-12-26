import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  BackHandler,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FlashList, type FlashListRef } from "@shopify/flash-list";
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  Folder,
  MoreHorizontal,
  PanelRight,
  Paperclip,
  Pencil,
  Pin,
  Plus,
  RotateCcw,
  Settings,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Square,
  Terminal,
  Users,
  X,
} from "lucide-react-native";
import {
  DESIGN_METRICS,
  insertInlineSkillToken,
  isSameEndpointOrigin,
  matchInlineAtTrigger,
  matchInlineSlashTrigger,
  rankLocalSkills,
  resolveChatComposerState,
  resolveChatTopbarState,
  type BotAvatarState,
  type ChatTopbarActionId,
  type ComposerRightControlId,
  type PermModeState,
  type PlusMenuItemId,
  type SessionAttachment,
  type SessionSnippet,
  type TimelineTurn,
} from "@localmcp/client-core";
import { BotAvatarCard } from "../components/BotAvatarCard";
import { BottomSheet } from "../components/BottomSheet";
import {
  BgTaskLogSheet,
  BotShareSheet,
  DraftProjectPickerSheet,
  EnvSecretSheet,
  LargeFileConfirmSheet,
  ModelPickerSheet,
  PermModeSheet,
  QuotaSheet,
  SkillsPickerSheet,
  WorkspaceFilePickerSheet,
  formatEngineDisplayName,
  formatModelDisplayName,
  isFullAutoPermMode,
} from "../components/chat/ChatSheets";
import {
  AssistantTurnFooter,
  BotEmptySuggestionsCard,
  HandoffDividerRow,
  InlineAskQuestionCard,
  InlinePermissionCard,
  InlinePersistedQuestionCard,
  ProcessGroupCard,
  QuoteSnippetSheet,
  ReadonlyLaunchBanner,
  StepDetailSheet,
  UserMessageBubble,
} from "../components/chat/ChatTimelineCards";
import {
  BgTasksLiveBar,
  ComposerPlusGrid,
  InlineCompletionOverlay,
  QueueManageBar,
  SecretSniffBanner,
  detectPotentialSecret,
} from "../components/chat/ComposerPopovers";
import { DualRingGauge } from "../components/DualRingGauge";
import { EngineBrandIcon } from "../components/EngineBrandIcon";
import { ImageLightbox } from "../components/ImageLightbox";
import { MarkdownView } from "../components/MarkdownView";
import { BotProfileSheet } from "../components/messages/BotSheets";
import { RenameSessionSheet, ShareSessionSheet } from "../components/messages/MessagesCoreSheets";
import { VideoPlayerModal } from "../components/VideoPlayerModal";
import { WorkspaceDrawer } from "../components/WorkspaceDrawer";
import { LmcpBridge, type PickedFileResult } from "../native/bridge";
import { useAppStore, type WorkspaceFileEntry } from "../state/AppStore";
import { parseExternalBotShareEnvelope, peekExternalBotShareDeliveryId } from "../utils/botShare";

const LARGE_FILE_THRESHOLD_BYTES = 20 * 1024 * 1024;

interface PendingUploadItem {
  readonly localId: string;
  readonly localPath: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly pct?: number;
  readonly status: "uploading" | "done" | "error";
  readonly uploadedAttachment?: SessionAttachment;
}

function resolveAbsoluteMediaUrl(rawUrl: string, origin: string): string {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "";
  if (/^https?:\/\//i.test(clean)) return clean;
  if (clean.startsWith("/") && origin) {
    return `${origin.replace(/\/+$/, "")}${clean}`;
  }
  return clean;
}

function buildSameOriginImageSource(
  absUrl: string,
  creds: { origin: string; bearer: string; peer: string; deviceId: string }
): { uri: string; headers?: Record<string, string> } {
  const cleanUrl = String(absUrl || "").trim();
  const cleanOrigin = String(creds.origin || "").trim().replace(/\/+$/, "");
  const isSameOrigin = Boolean(cleanOrigin && isSameEndpointOrigin(cleanUrl, cleanOrigin));
  if (!isSameOrigin) return { uri: cleanUrl };
  const headers: Record<string, string> = {
    "X-LocalMCP-Client": "mobile-rn",
  };
  if (creds.bearer) headers.Authorization = `Bearer ${creds.bearer}`;
  if (creds.peer) headers["x-peer-token"] = creds.peer;
  if (creds.deviceId) headers["X-LocalMCP-Device"] = creds.deviceId;
  return { uri: cleanUrl, headers };
}

function mapBotState(status?: string): BotAvatarState {
  const s = String(status || "").toLowerCase();
  if (s === "running") return "working";
  if (s === "waiting") return "waiting";
  if (s === "error" || s === "failed") return "blocked";
  return "idle";
}

export function ChatScreen() {
  const {
    copy,
    tokens,
    activeDetail,
    activeDetailDeviceId,
    bots,
    botFolders,
    engines,
    skills,
    projects,
    allowedRoots,
    tempSessionsRoot,
    capabilities,
    quotaTelemetry,
    quotaEngines,
    refreshQuota,
    pendingQuestions,
    answerQuestion,
    dismissQuestion,
    fetchWorkspaceEnvKeys,
    saveWorkspaceEnvSecrets,
    fetchSessionStepDetail,
    fetchBgTaskLog,
    steerQueuedItem,
    removeQueuedItem,
    clearSessionQueue,
    launchEngine,
    fetchWorkspaceFiles,
    listSessionShares,
    createSessionShare,
    refreshSessionShare,
    revokeSessionShare,
    listBotShares,
    createBotShare,
    revokeBotShare,
    fetchBotProfile,
    updateLocalBot,
    saveBotDocument,
    deleteBot,
    openBotChat,
    createNewSession,
    updateDraftCwd,
    updateDraftEngine,
    botShareDeliveries,
    ensureBotShareDelivery,
    loadingOlder,
    sending,
    stopping,
    workspace,
    openWorkspace,
    openSession,
    closeActiveSession,
    loadOlderTurns,
    sendMessage,
    stopActiveSession,
    getPermissionMode,
    setPermissionMode,
    respondSessionPermission,
    replySessionPendingQuestion,
    pinSession,
    renameSession,
    archiveSession,
    pendingCitePath,
    consumePendingCitePath,
    pendingShareIntake,
    consumePendingShareIntake,
    getDraft,
    setDraft: persistDraft,
    getCredentialsForDevice,
    showToast,
  } = useAppStore();

  const insets = useSafeAreaInsets();
  const { width: screenWidth } = useWindowDimensions();
  const isNarrowPhone = screenWidth < 430;
  const sessionKey = activeDetail?.id || "";
  const isDraftSession = sessionKey.startsWith("__draft__:");
  const creds = getCredentialsForDevice(activeDetail?.sourceDeviceId || activeDetailDeviceId);

  const [draft, setDraftState] = useState(() => (sessionKey ? getDraft(sessionKey) : ""));
  const [caretPos, setCaretPos] = useState<number | null>(null);
  const [dismissedInlineKey, setDismissedInlineKey] = useState("");
  const [androidKbPad, setAndroidKbPad] = useState(0);
  const [plusOpen, setPlusOpen] = useState(false);
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [snippets, setSnippets] = useState<SessionSnippet[]>([]);
  const [selectedModel, setSelectedModel] = useState("");
  const [selectedEffort, setSelectedEffort] = useState("");
  const [selectedEngineOverride, setSelectedEngineOverride] = useState("");
  const [pendingUploads, setPendingUploads] = useState<PendingUploadItem[]>([]);
  const [toggledSteps, setToggledSteps] = useState<Map<string, boolean>>(() => new Map());
  const [moreOpen, setMoreOpen] = useState(false);
  const [permOpen, setPermOpen] = useState(false);
  const [permState, setPermState] = useState<PermModeState | null>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const [envSecretOpen, setEnvSecretOpen] = useState(false);
  const [envInitialRows, setEnvInitialRows] = useState<readonly { key: string; value: string }[] | undefined>(undefined);
  const [dismissedSecrets, setDismissedSecrets] = useState<Set<string>>(() => new Set());
  const [quotaOpen, setQuotaOpen] = useState(false);
  const [bgLogOpen, setBgLogOpen] = useState(false);
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [skillsPickerOpen, setSkillsPickerOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [botShareOpen, setBotShareOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [botProfileOpen, setBotProfileOpen] = useState(false);
  const [draftProjectOpen, setDraftProjectOpen] = useState(false);
  const [stepDetailTarget, setStepDetailTarget] = useState<Record<string, unknown> | null>(null);
  const [quoteSourceText, setQuoteSourceText] = useState("");
  const [largeFileCandidate, setLargeFileCandidate] = useState<PickedFileResult | null>(null);
  const [atFiles, setAtFiles] = useState<readonly WorkspaceFileEntry[]>([]);
  const [queueBusy, setQueueBusy] = useState(false);
  const [launchingEngine, setLaunchingEngine] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [hasNewWhileScrolled, setHasNewWhileScrolled] = useState(false);
  const [previewImgUrl, setPreviewImgUrl] = useState("");
  const [videoModal, setVideoModal] = useState<{ open: boolean; url: string; title: string }>({
    open: false,
    url: "",
    title: "",
  });

  const rootViewRef = useRef<React.ComponentRef<typeof View> | null>(null);
  const kbScreenYRef = useRef(0);
  const kbHeightRef = useRef(0);
  const listRef = useRef<FlashListRef<TimelineTurn> | null>(null);
  const scrolledSessionRef = useRef("");
  const nearBottomRef = useRef(true);
  const lastTurnCountRef = useRef(0);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const recomputeAndroidKeyboardPad = useCallback(() => {
    if (Platform.OS !== "android") return;
    if (kbHeightRef.current <= 0 && kbScreenYRef.current <= 0) {
      setAndroidKbPad(0);
      return;
    }
    const applyFallback = () => {
      setAndroidKbPad(Math.max(0, Math.ceil(kbHeightRef.current - insets.bottom)));
    };
    const node = rootViewRef.current;
    if (!node || typeof node.measureInWindow !== "function") {
      applyFallback();
      return;
    }
    node.measureInWindow((_x: number, winY: number, _w: number, winH: number) => {
      if (winH <= 0 || kbScreenYRef.current <= 0) {
        applyFallback();
        return;
      }
      const overlap = Math.ceil(winY + winH - kbScreenYRef.current);
      setAndroidKbPad(Math.max(0, overlap));
    });
  }, [insets.bottom]);

  useEffect(() => {
    if (Platform.OS !== "android") return;
    const onShow = Keyboard.addListener("keyboardDidShow", (ev) => {
      kbScreenYRef.current = Number(ev.endCoordinates?.screenY || 0);
      kbHeightRef.current = Number(ev.endCoordinates?.height || 0);
      recomputeAndroidKeyboardPad();
    });
    const onHide = Keyboard.addListener("keyboardDidHide", () => {
      kbScreenYRef.current = 0;
      kbHeightRef.current = 0;
      setAndroidKbPad(0);
    });
    return () => {
      onShow.remove();
      onHide.remove();
    };
  }, [recomputeAndroidKeyboardPad]);

  const setDraft = (next: string) => {
    setDraftState(next);
    if (sessionKey) persistDraft(sessionKey, next);
  };

  useEffect(() => {
    if (!sessionKey) return;
    setDraftState(getDraft(sessionKey));
    setSelectedModel("");
    setSelectedEffort("");
    setSelectedEngineOverride("");
    setSnippets([]);
    setToggledSteps(new Map());
    setShowScrollBottom(false);
    setHasNewWhileScrolled(false);
  }, [sessionKey, getDraft]);

  useEffect(() => {
    if (pendingCitePath) {
      const p = consumePendingCitePath();
      if (p) setDraft(draftRef.current ? `${draftRef.current} @${p} ` : `@${p} `);
    }
  }, [pendingCitePath, consumePendingCitePath]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const unsub = LmcpBridge.onUploadProgress((ev) => {
      if (!ev.filePath) return;
      setPendingUploads((prev) =>
        prev.map((x) =>
          x.status === "uploading" && x.localPath === ev.filePath ? { ...x, pct: ev.pct } : x
        )
      );
    });
    return unsub;
  }, []);

  const executeChunkUpload = async (picked: PickedFileResult) => {
    if (!picked.ok || !picked.path) return;
    const localId = `up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const item: PendingUploadItem = {
      localId,
      localPath: picked.path,
      name: picked.name || "file",
      mime: picked.mime || "application/octet-stream",
      size: Number(picked.size || 0),
      status: "uploading",
    };
    setPendingUploads((prev) => [...prev, item]);
    const res = await LmcpBridge.uploadFileChunked({
      origin: creds.origin,
      bearerToken: creds.bearer,
      peerToken: creds.peer,
      deviceId: creds.deviceId,
      filePath: picked.path,
      fileName: item.name,
      mimeType: item.mime,
      sessionId: activeDetail?.id || "",
      cwd: activeDetail?.cwd || "",
    });
    if (res.ok) {
      const saved = (res.attachment ?? res) as Record<string, unknown>;
      const att: SessionAttachment = {
        id: saved.id ? String(saved.id) : undefined,
        name: String(saved.name || item.name),
        path: saved.path ? String(saved.path) : undefined,
        url: saved.url ? String(saved.url) : undefined,
        mime: String(saved.mime || saved.mimeType || item.mime),
        size: Number(saved.size || item.size),
        kind: String(saved.kind || (item.mime.startsWith("image/") ? "image" : item.mime.startsWith("video/") ? "video" : "file")),
      };
      setPendingUploads((prev) =>
        prev.map((x) => (x.localId === localId ? { ...x, status: "done", uploadedAttachment: att } : x))
      );
      showToast(copy.workbench.fileUploaded, "ok");
    } else {
      setPendingUploads((prev) => prev.map((x) => (x.localId === localId ? { ...x, status: "error" } : x)));
      showToast(copy.workbench.uploadFailed, "error");
    }
  };

  const startChunkUpload = async (picked: PickedFileResult) => {
    if (!picked.ok || !picked.path) return;
    if (Number(picked.size || 0) > LARGE_FILE_THRESHOLD_BYTES) {
      setLargeFileCandidate(picked);
      return;
    }
    await executeChunkUpload(picked);
  };

  useEffect(() => {
    if (!pendingShareIntake) return;
    const shared = consumePendingShareIntake();
    if (!shared) return;
    if (shared.text) {
      setDraft(draftRef.current ? `${draftRef.current}\n${shared.text}` : shared.text);
    }
    if (Array.isArray(shared.files)) {
      for (const f of shared.files) {
        if (f.ok && f.path) {
          void startChunkUpload(f);
        }
      }
    }
  }, [pendingShareIntake, consumePendingShareIntake]); // eslint-disable-line react-hooks/exhaustive-deps

  // A9: edge-swipe PanResponder (left edge -> back to list, right edge -> open workspace).
  const edgeSwipeResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (evt, gs) => {
          if (workspace.open || moreOpen || permOpen || modelOpen || envSecretOpen || quotaOpen || stepDetailTarget) {
            return false;
          }
          const startX = evt.nativeEvent.pageX - gs.dx;
          const isLeftEdge = startX >= 18 && startX <= 56 && gs.dx > 14;
          const isRightEdge = startX <= screenWidth - 18 && startX >= screenWidth - 56 && gs.dx < -14;
          if (!isLeftEdge && !isRightEdge) return false;
          return Math.abs(gs.dx) > Math.abs(gs.dy) * 1.18;
        },
        onPanResponderRelease: (evt, gs) => {
          const startX = evt.nativeEvent.pageX - gs.dx;
          const isLeftEdge = startX >= 18 && startX <= 56;
          const isRightEdge = startX <= screenWidth - 18 && startX >= screenWidth - 56;
          if (isLeftEdge && gs.dx > 52 && Math.abs(gs.dx) > Math.abs(gs.dy) * 1.18) {
            closeActiveSession();
          } else if (isRightEdge && gs.dx < -52 && Math.abs(gs.dx) > Math.abs(gs.dy) * 1.18) {
            openWorkspace("files");
          }
        },
      }),
    [screenWidth, workspace.open, moreOpen, permOpen, modelOpen, envSecretOpen, quotaOpen, stepDetailTarget, closeActiveSession, openWorkspace]
  );

  // Tiered Android Back key handling inside ChatScreen.
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (videoModal.open) {
        setVideoModal({ open: false, url: "", title: "" });
        return true;
      }
      if (previewImgUrl) {
        setPreviewImgUrl("");
        return true;
      }
      if (stepDetailTarget) {
        setStepDetailTarget(null);
        return true;
      }
      if (quoteSourceText) {
        setQuoteSourceText("");
        return true;
      }
      if (bgLogOpen) {
        setBgLogOpen(false);
        return true;
      }
      if (filePickerOpen) {
        setFilePickerOpen(false);
        return true;
      }
      if (skillsPickerOpen) {
        setSkillsPickerOpen(false);
        return true;
      }
      if (shareOpen) {
        setShareOpen(false);
        return true;
      }
      if (botShareOpen) {
        setBotShareOpen(false);
        return true;
      }
      if (renameOpen) {
        setRenameOpen(false);
        return true;
      }
      if (botProfileOpen) {
        setBotProfileOpen(false);
        return true;
      }
      if (draftProjectOpen) {
        setDraftProjectOpen(false);
        return true;
      }
      if (modelOpen) {
        setModelOpen(false);
        return true;
      }
      if (permOpen) {
        setPermOpen(false);
        return true;
      }
      if (moreOpen) {
        setMoreOpen(false);
        return true;
      }
      if (plusOpen) {
        setPlusOpen(false);
        return true;
      }
      if (workspace.open) {
        return false;
      }
      closeActiveSession();
      return true;
    });
    return () => sub.remove();
  }, [
    videoModal.open,
    previewImgUrl,
    stepDetailTarget,
    quoteSourceText,
    bgLogOpen,
    filePickerOpen,
    skillsPickerOpen,
    shareOpen,
    botShareOpen,
    renameOpen,
    botProfileOpen,
    draftProjectOpen,
    modelOpen,
    permOpen,
    moreOpen,
    plusOpen,
    workspace.open,
    closeActiveSession,
  ]);

  const linkedBot = useMemo(
    () =>
      bots.find((b) => {
        if (b.botId === activeDetail?.botId) return true;
        const rtSid = String(b.runtime?.sessionId || "").trim();
        const rtEng = String(b.runtime?.engine || "").trim();
        if (!rtSid || !activeDetail?.id) return false;
        return rtSid === activeDetail.id || (Boolean(rtEng) && `${rtEng}:${rtSid}` === activeDetail.id);
      }) ?? null,
    [bots, activeDetail?.botId, activeDetail?.id]
  );

  const effectiveDetail = useMemo(
    () =>
      activeDetail && selectedEngineOverride
        ? { ...activeDetail, engine: selectedEngineOverride }
        : activeDetail,
    [activeDetail, selectedEngineOverride]
  );

  useEffect(() => {
    if (!activeDetail?.id) {
      setPermState(null);
      return;
    }
    let cancelled = false;
    void getPermissionMode(activeDetail.id, effectiveDetail?.engine || "").then((st) => {
      if (!cancelled) setPermState(st);
    });
    return () => {
      cancelled = true;
    };
  }, [activeDetail?.id, effectiveDetail?.engine, getPermissionMode]);

  const readyUploadedAttachments = useMemo(
    () =>
      pendingUploads
        .filter((u) => u.status === "done" && u.uploadedAttachment)
        .map((u) => u.uploadedAttachment!),
    [pendingUploads]
  );

  const handoffCandidates = useMemo(
    () =>
      engines
        .filter((e) => e.available !== false && e.engine !== effectiveDetail?.engine)
        .map((e) => ({
          engine: e.engine,
          label: e.label || e.engine,
          ...(e.defaultModel ? { defaultModel: e.defaultModel } : {}),
        })),
    [engines, effectiveDetail?.engine]
  );

  const engineCatalog = useMemo(
    () => engines.find((e) => e.engine === (selectedEngineOverride || activeDetail?.engine)) ?? null,
    [engines, selectedEngineOverride, activeDetail?.engine]
  );

  const topbar = useMemo(
    () =>
      resolveChatTopbarState({
        detail: effectiveDetail,
        linkedBot,
        isPhoneViewport: true,
        rightPanelOpen: workspace.open,
        rightTab: workspace.tab === "browser" ? "files" : workspace.tab,
        stopping,
        capabilities,
        subagents: effectiveDetail?.activeSubagents ?? [],
      }),
    [effectiveDetail, linkedBot, workspace.open, workspace.tab, stopping, capabilities]
  );

  const composer = useMemo(
    () =>
      resolveChatComposerState({
        detail: effectiveDetail,
        draft,
        capabilities,
        engines,
        openCombo: plusOpen ? "plus" : "",
        selectedSkills,
        attachments: readyUploadedAttachments,
        snippets,
        sending,
        stopping,
        hasActiveWorkspaceCwd: Boolean(effectiveDetail?.cwd),
        permMode: permState,
        selectedModel,
        selectedEffort,
        engineCatalog,
        handoffCandidates,
        quotaTelemetry,
      }),
    [
      effectiveDetail,
      draft,
      capabilities,
      engines,
      plusOpen,
      selectedSkills,
      readyUploadedAttachments,
      snippets,
      sending,
      stopping,
      permState,
      selectedModel,
      selectedEffort,
      engineCatalog,
      handoffCandidates,
      quotaTelemetry,
    ]
  );

  const inputDisabled =
    composer.mode === "readonly" ||
    composer.mode === "readonly-launchable" ||
    composer.mode === "agents-disabled";

  const effCaret = caretPos ?? draft.length;
  const slashMatch = useMemo(() => matchInlineSlashTrigger(draft.slice(0, effCaret)), [draft, effCaret]);
  const atMatch = useMemo(() => matchInlineAtTrigger(draft.slice(0, effCaret)), [draft, effCaret]);
  const slashMatches = useMemo(
    () => (slashMatch ? rankLocalSkills(skills, slashMatch.query).slice(0, 6) : []),
    [skills, slashMatch]
  );

  useEffect(() => {
    if (!atMatch || !activeDetail?.cwd) {
      setAtFiles([]);
      return;
    }
    let cancelled = false;
    const rawQ = String(atMatch.query || "").trim().replace(/\\/g, "/");
    const lastSlash = rawQ.lastIndexOf("/");
    const subDir = lastSlash >= 0 ? rawQ.slice(0, lastSlash) : "";
    const leafQ = (lastSlash >= 0 ? rawQ.slice(lastSlash + 1) : rawQ).toLowerCase();
    void fetchWorkspaceFiles(activeDetail.cwd, subDir).then((res) => {
      if (cancelled || !res.ok) return;
      const filtered = leafQ
        ? res.entries.filter((e) => `${e.name} ${e.relPath}`.toLowerCase().includes(leafQ))
        : res.entries;
      setAtFiles(filtered.slice(0, 8));
    });
    return () => {
      cancelled = true;
    };
  }, [atMatch, activeDetail?.cwd, fetchWorkspaceFiles]);

  const detectedSecret = useMemo(() => {
    if (!activeDetail?.cwd || inputDisabled) return null;
    const found = detectPotentialSecret(draft);
    if (!found || dismissedSecrets.has(found.value)) return null;
    return found;
  }, [draft, activeDetail?.cwd, inputDisabled, dismissedSecrets]);

  const turns = useMemo<readonly TimelineTurn[]>(() => activeDetail?.timeline ?? [], [activeDetail?.timeline]);
  const queuedItems = useMemo(
    () => (Array.isArray(activeDetail?.queuedItems) ? (activeDetail.queuedItems as readonly Record<string, unknown>[]) : []),
    [activeDetail?.queuedItems]
  );
  const bgTasks = useMemo(() => activeDetail?.activeBackgroundTasks ?? [], [activeDetail?.activeBackgroundTasks]);
  const activeSubagents = useMemo(() => activeDetail?.activeSubagents ?? [], [activeDetail?.activeSubagents]);

  useEffect(() => {
    if (!sessionKey || turns.length === 0) return;
    if (scrolledSessionRef.current !== sessionKey) {
      scrolledSessionRef.current = sessionKey;
      lastTurnCountRef.current = turns.length;
      const timer = setTimeout(() => {
        try {
          listRef.current?.scrollToEnd({ animated: false });
        } catch {}
      }, 60);
      return () => clearTimeout(timer);
    }
    if (turns.length > lastTurnCountRef.current) {
      lastTurnCountRef.current = turns.length;
      if (nearBottomRef.current) {
        try {
          listRef.current?.scrollToEnd({ animated: true });
        } catch {}
      } else {
        setHasNewWhileScrolled(true);
      }
    }
  }, [sessionKey, turns.length]);

  const handleScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
    const near = distFromBottom < 220;
    nearBottomRef.current = near;
    setShowScrollBottom(!near && turns.length > 2);
    if (near) setHasNewWhileScrolled(false);
  };

  const handleTopbarAction = (id: ChatTopbarActionId) => {
    switch (id) {
      case "workspace":
        openWorkspace("files");
        break;
      case "subagents":
        openWorkspace("subagents");
        break;
      case "new-session":
        void createNewSession({ engine: activeDetail?.engine || "codex", cwd: activeDetail?.cwd || "" });
        break;
      case "bot-edit":
        if (linkedBot) setBotProfileOpen(true);
        else setMoreOpen(true);
        break;
      case "stop":
        void stopActiveSession();
        break;
      case "share":
        if (linkedBot) setBotShareOpen(true);
        else setShareOpen(true);
        break;
      case "more-or-pin":
        setMoreOpen(true);
        break;
      default:
        setMoreOpen(true);
        break;
    }
  };

  const renderTopbarIcon = (actionId: ChatTopbarActionId) => {
    const desc = topbar.rightActions.find((a) => a.id === actionId);
    const color = desc?.active ? tokens.accentText : tokens.textPrimary;
    const size = 17;
    switch (actionId) {
      case "net-alert":
        return <AlertTriangle size={size} color={tokens.statusWaiting} strokeWidth={1.75} />;
      case "subagents":
        return <Users size={size} color={color} strokeWidth={1.75} />;
      case "share":
        return <Share2 size={size} color={color} strokeWidth={1.75} />;
      case "stop":
        return <Square size={14} color={tokens.statusError} strokeWidth={2} />;
      case "workspace":
        return <PanelRight size={size} color={color} strokeWidth={1.75} />;
      case "new-session":
        return <Plus size={size} color={color} strokeWidth={1.9} />;
      case "bot-edit":
        return <Settings size={size} color={color} strokeWidth={1.75} />;
      case "more-or-pin":
        return desc?.icon === "pin" ? (
          <Pin size={size} color={color} strokeWidth={1.75} />
        ) : (
          <MoreHorizontal size={size} color={color} strokeWidth={1.75} />
        );
    }
  };

  const displayedRightActionIds = useMemo(() => {
    const base = topbar.visibleRightActionIds.filter((id) =>
      !isNarrowPhone ? true : id === "net-alert" || id === "subagents" || id === "stop" || id === "workspace" || id === "new-session" || id === "more-or-pin"
    );
    return base;
  }, [isNarrowPhone, topbar.visibleRightActionIds]);

  const handlePrimaryAction = async () => {
    if (inputDisabled) return;
    if (composer.primaryActionKind === "stop-hard" || composer.primaryActionKind === "stop-queue") {
      await stopActiveSession();
      return;
    }
    const readyAtts = pendingUploads
      .filter((u) => u.status === "done" && u.uploadedAttachment)
      .map((u) => u.uploadedAttachment!);
    if (pendingUploads.some((u) => u.status === "uploading")) {
      showToast(copy.workbench.fileUploading);
      return;
    }
    const baseDraft = draftRef.current.trim();
    const snippetBlock = snippets.map((sn) => `> ${sn.text.replace(/\n/g, "\n> ")}`).join("\n\n");
    const combined = snippetBlock ? (baseDraft ? `${snippetBlock}\n\n${baseDraft}` : snippetBlock) : baseDraft;
    if (!combined && readyAtts.length === 0) return;
    const ok = await sendMessage(combined, {
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(selectedEffort ? { effort: selectedEffort } : {}),
      ...(selectedEngineOverride ? { targetEngine: selectedEngineOverride } : {}),
      ...(selectedSkills.length ? { skills: selectedSkills } : {}),
      ...(readyAtts.length ? { attachments: readyAtts } : {}),
    });
    if (ok) {
      if (draftRef.current.trim() === baseDraft) setDraft("");
      setSnippets([]);
      setSelectedSkills([]);
      setPendingUploads([]);
      setPlusOpen(false);
    }
  };

  const handlePlusSelect = (menuId: PlusMenuItemId) => {
    setPlusOpen(false);
    if (menuId === "mention-file") setFilePickerOpen(true);
    else if (menuId === "skills") setSkillsPickerOpen(true);
    else if (menuId === "upload-file") {
      void LmcpBridge.pickFile().then((res) => void startChunkUpload(res));
    } else if (menuId === "take-photo") {
      void LmcpBridge.capturePhoto().then((res) => void startChunkUpload(res));
    } else {
      setEnvInitialRows(undefined);
      setEnvSecretOpen(true);
    }
  };

  const activeEngineId = selectedEngineOverride || activeDetail?.engine || "codex";
  const permTargetEngine = effectiveDetail?.engine || activeEngineId;
  const openPermissionPicker = async () => {
    if (!activeDetail) return;
    setPermOpen(true);
    const st = await getPermissionMode(activeDetail.id, permTargetEngine);
    setPermState(st);
  };
  const handleFetchEnvKeys = useCallback(
    (cwd: string) => fetchWorkspaceEnvKeys(cwd, activeDetail?.sourceDeviceId || ""),
    [fetchWorkspaceEnvKeys, activeDetail?.sourceDeviceId]
  );
  const handleSaveEnvSecrets = useCallback(
    (cwd: string, items: readonly { readonly key: string; readonly value: string; readonly note?: string }[]) =>
      saveWorkspaceEnvSecrets(cwd, items, activeDetail?.sourceDeviceId || ""),
    [saveWorkspaceEnvSecrets, activeDetail?.sourceDeviceId]
  );
  const permIsFullAuto = Boolean(permState && isFullAutoPermMode(permState.mode, permTargetEngine));

  const renderComposerRightControl = (id: ComposerRightControlId) => {
    switch (id) {
      case "dual-ring-quota":
        return (
          <DualRingGauge
            key={id}
            quota={quotaTelemetry}
            tokens={tokens}
            onPress={() => setQuotaOpen(true)}
          />
        );
      case "perm-shield":
        return (
          <Pressable
            key={id}
            style={[
              styles.ctrlBtn,
              {
                borderColor: permIsFullAuto ? tokens.statusError : tokens.border,
                backgroundColor: permIsFullAuto ? "rgba(217,83,79,0.14)" : tokens.bgSecondary,
              },
            ]}
            onPress={() => void openPermissionPicker()}
          >
            {permIsFullAuto ? (
              <ShieldAlert size={15} color={tokens.statusError} strokeWidth={1.9} />
            ) : (
              <ShieldCheck size={15} color={tokens.accentText} strokeWidth={1.75} />
            )}
          </Pressable>
        );
      case "draft-engine":
        return (
          <Pressable
            key={id}
            onPress={() => setModelOpen(true)}
            style={[styles.modelPill, { borderColor: tokens.accentBorder, backgroundColor: tokens.accentSoftBg }]}
          >
            <EngineBrandIcon engine={activeEngineId} size={14} monoColor={tokens.accentText} />
            <Text style={[styles.modelText, { color: tokens.accentText }]} numberOfLines={1}>
              {formatEngineDisplayName(activeEngineId, engines)}
            </Text>
            <ChevronDown size={13} color={tokens.accentText} />
          </Pressable>
        );
      case "model-pill":
        return (
          <Pressable
            key={id}
            onPress={() => setModelOpen(true)}
            style={[styles.modelPill, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
          >
            <EngineBrandIcon engine={activeEngineId} size={14} monoColor={tokens.textSecondary} />
            <Text style={[styles.modelText, { color: tokens.textPrimary }]} numberOfLines={1}>
              {formatModelDisplayName(selectedModel || composer.modelDisplayText || activeEngineId, engineCatalog?.models)}
            </Text>
            <ChevronDown size={13} color={tokens.textSecondary} />
          </Pressable>
        );
      case "primary-action": {
        const isStop =
          (composer.primaryActionKind === "stop-hard" || composer.primaryActionKind === "stop-queue") &&
          !draft.trim() &&
          pendingUploads.length === 0;
        return (
          <Pressable
            key={id}
            disabled={!isStop && inputDisabled}
            accessibilityLabel={isStop ? copy.session.stop : copy.session.send}
            onPress={() => void handlePrimaryAction()}
            style={[
              styles.sendBtn,
              isStop
                ? {
                    backgroundColor: tokens.bgSecondary,
                    borderWidth: 1,
                    borderColor: tokens.statusError,
                  }
                : {
                    backgroundColor: tokens.accent,
                    opacity: inputDisabled ? 0.45 : 1,
                  },
            ]}
          >
            {isStop ? (
              <Square size={12} fill={tokens.statusError} color={tokens.statusError} strokeWidth={1.5} />
            ) : (
              <ArrowUp size={17} color={tokens.accentForeground} strokeWidth={2.2} />
            )}
          </Pressable>
        );
      }
    }
  };

  const renderTurn = ({ item, index }: { item: TimelineTurn; index: number }) => {
    if (item.kind === "handoff_divider") {
      return <HandoffDividerRow turn={item} tokens={tokens} copy={copy} />;
    }

    if (item.kind === "process_group" || item.kind === "tool_group") {
      const key = `${item.seq ?? index}`;
      const isRunningGroup = Boolean(item.active);
      const userOverride = toggledSteps.get(key);
      const expanded = userOverride !== undefined ? userOverride : isRunningGroup;
      return (
        <ProcessGroupCard
          turn={item}
          latestSummary={item.latestSummary}
          expanded={expanded}
          tokens={tokens}
          copy={copy}
          onToggle={() =>
            setToggledSteps((prev) => {
              const next = new Map(prev);
              next.set(key, !expanded);
              return next;
            })
          }
          onOpenStepDetail={(step) => setStepDetailTarget(step)}
          onJumpSession={(sid) => void openSession(sid, activeDetail?.sourceDeviceId || "")}
        />
      );
    }

    const isUser = item.kind === "user";
    const rawText = String(item.text || "");
    const shareLinkedBotId = String(linkedBot?.botId || activeDetail?.botId || "").trim();
    const shareMap = shareLinkedBotId ? botShareDeliveries.get(shareLinkedBotId) ?? null : null;
    const peekedDeliveryId =
      isUser && rawText.startsWith("[EXTERNAL_BOT_SHARE ") ? peekExternalBotShareDeliveryId(rawText) : "";
    if (isUser && shareLinkedBotId && peekedDeliveryId && (!shareMap || !shareMap.has(peekedDeliveryId))) {
      void ensureBotShareDelivery(shareLinkedBotId, peekedDeliveryId);
    }
    const botShareParsed =
      isUser && rawText.startsWith("[EXTERNAL_BOT_SHARE ")
        ? parseExternalBotShareEnvelope(rawText, shareMap)
        : { matched: false, verified: false, text: rawText };
    const displayText = botShareParsed.matched ? botShareParsed.text : rawText;

    const attachmentsNode =
      Array.isArray(item.attachments) && item.attachments.length > 0 ? (
        <View style={styles.attRow}>
          {item.attachments.map((att, i) => {
            const absUrl = resolveAbsoluteMediaUrl(att.url || att.previewUrl || "", creds.origin);
            const isVid = Boolean(att.isVideo || att.kind === "video");
            const isImg = att.kind === "image" || String(att.mime || "").startsWith("image/");
            return (
              <Pressable
                key={att.id || `${i}`}
                onPress={() => {
                  if (!absUrl) return;
                  if (isVid) {
                    setVideoModal({ open: true, url: absUrl, title: att.name });
                  } else if (isImg) {
                    setPreviewImgUrl(absUrl);
                  } else {
                    void LmcpBridge.downloadToDownloads(absUrl, att.name, creds.bearer, creds.peer, creds.deviceId, creds.origin).then((ok) => {
                      showToast(ok ? copy.workbench.filesDownload : copy.workbench.errorGeneric);
                    });
                  }
                }}
                style={[styles.attChip, { borderColor: tokens.border, backgroundColor: tokens.bgApp }]}
              >
                {isImg && absUrl ? (
                  <Image source={buildSameOriginImageSource(absUrl, creds)} style={styles.attThumb} />
                ) : (
                  <Paperclip size={12} color={tokens.textSecondary} />
                )}
                <Text style={[styles.attText, { color: tokens.textPrimary }]} numberOfLines={1}>
                  {att.name}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null;

    if (isUser) {
      return (
        <UserMessageBubble
          text={displayText}
          structuredSkills={item.skills}
          tokens={tokens}
          copy={copy}
          errorText={item._optimisticStatus === "failed" ? item._optimisticError || copy.session.sendFailed : undefined}
        >
          {attachmentsNode}
        </UserMessageBubble>
      );
    }

    const isLastAssistant = index === turns.length - 1 && activeDetail?.status === "running";
    return (
      <Pressable
        onLongPress={() => {
          if (displayText.trim()) setQuoteSourceText(displayText);
        }}
        style={styles.assistantBubble}
      >
        <MarkdownView
          text={displayText}
          tokens={tokens}
          copyLabel={copy.session.copyCode}
          codeLabel={copy.workbench.attachmentKindCode}
          mediaAuth={creds}
          isStreaming={isLastAssistant}
          untrustedExternal={activeDetail?.runtimeKind === "external"}
          untrustedNoticeText={copy.workbench.rooms.sharedBotLocalOnlyHint}
          a2uiLabels={copy.session.a2ui}
          onCopied={() => showToast(copy.session.copiedText, "ok")}
          onOpenFileRef={(filePath, lineNum) => openWorkspace("files", filePath, lineNum)}
          onPreviewImage={(absUrl) => setPreviewImgUrl(absUrl)}
          onFillDraft={(draftText) => setDraft(draftRef.current ? `${draftRef.current}\n${draftText}` : draftText)}
          onNotice={(msg, tone) => showToast(msg, tone)}
        />
        {attachmentsNode}
        {displayText.trim() ? (
          <AssistantTurnFooter
            turn={item}
            tokens={tokens}
            copy={copy}
            onCopy={() => {
              void LmcpBridge.copyToClipboard(displayText);
              showToast(copy.session.copiedText, "ok");
            }}
            onQuote={() => setQuoteSourceText(displayText)}
          />
        ) : null}
      </Pressable>
    );
  };

  const statusColor =
    topbar.leftSlots.statusPillKind === "running"
      ? tokens.statusRunning
      : topbar.leftSlots.statusPillKind === "waiting"
        ? tokens.statusWaiting
        : topbar.leftSlots.statusPillKind === "error"
          ? tokens.statusError
          : tokens.textSecondary;

  const activeBotAvatar = linkedBot?.avatar ?? activeDetail?.avatar;
  const activeEngineLabel = formatEngineDisplayName(effectiveDetail?.engine || activeEngineId, engines);
  const parentId = topbar.leftSlots.hierarchyParentId || activeDetail?.parentSessionId || "";
  const parentLabel = topbar.leftSlots.hierarchyParentTitle || activeDetail?.parentTitle || copy.nav.backToList;
  const sessionPersistedQuestions = useMemo(() => {
    if (!activeDetail?.id) return [];
    return pendingQuestions.filter((q) => {
      const rec = q as unknown as Record<string, unknown>;
      const status = String(rec.status || "pending").trim().toLowerCase();
      if (status !== "pending") return false;
      const qSid = String(rec.sessionId || rec.sessionKey || "");
      return qSid && (qSid === activeDetail.id || qSid.endsWith(`:${activeDetail.id}`));
    });
  }, [pendingQuestions, activeDetail?.id]);
  const activePlaceholder =
    composer.mode === "readonly" || composer.mode === "readonly-launchable"
      ? copy.session.readOnlyHint
      : composer.mode === "agents-disabled"
        ? copy.session.agentsDisabledHint
        : activeDetail?.status === "running"
          ? composer.primaryActionKind === "stop-queue"
            ? copy.session.queuePlaceholder
            : copy.session.steerPlaceholder
          : copy.session.inputPlaceholder;

  const rawCompletionMode = atMatch && atFiles.length > 0 ? "at" : slashMatches.length > 0 ? "slash" : null;
  const activeInlineKey =
    rawCompletionMode === "at" && atMatch
      ? `at:${atMatch.triggerIndex}:${atMatch.query}`
      : rawCompletionMode === "slash" && slashMatch
        ? `slash:${slashMatch.triggerIndex}:${slashMatch.query}`
        : "";
  const completionMode = activeInlineKey && activeInlineKey !== dismissedInlineKey ? rawCompletionMode : null;
  const inlineQuery =
    completionMode === "at" ? atMatch?.query || "" : completionMode === "slash" ? slashMatch?.query || "" : "";

  return (
    <View
      ref={rootViewRef}
      onLayout={recomputeAndroidKeyboardPad}
      style={[
        styles.root,
        {
          backgroundColor: tokens.bgApp,
          paddingBottom: Platform.OS === "android" ? androidKbPad : 0,
        },
      ]}
      {...edgeSwipeResponder.panHandlers}
    >
      <KeyboardAvoidingView
        style={styles.flex}
        enabled={Platform.OS === "ios"}
        behavior="padding"
        keyboardVerticalOffset={Platform.OS === "ios" ? insets.top : 0}
      >
        {/* C1-C3: Borderless topbar with parent breadcrumb, clickable Bot avatar, draft project chip */}
        <View style={[styles.topbar, { backgroundColor: tokens.bgPanel, borderBottomColor: tokens.border }]}>
          <Pressable
            onPress={closeActiveSession}
            accessibilityLabel={copy.nav.backToList}
            style={styles.iconBtn}
            hitSlop={6}
          >
            <ChevronLeft size={20} color={tokens.textPrimary} strokeWidth={2} />
          </Pressable>

          {parentId ? (
            <Pressable
              onPress={() => void openSession(parentId, activeDetail?.sourceDeviceId || "")}
              style={[styles.parentPill, { backgroundColor: tokens.bgSecondary }]}
              hitSlop={4}
            >
              <Text style={[styles.parentPillText, { color: tokens.accentText }]} numberOfLines={1}>
                {parentLabel}
              </Text>
            </Pressable>
          ) : null}

          {topbar.leftSlots.showBotAvatar ? (
            <Pressable onPress={() => linkedBot && setBotProfileOpen(true)} hitSlop={6}>
              <BotAvatarCard
                name={linkedBot?.name || topbar.leftSlots.title}
                botId={topbar.leftSlots.botId}
                avatar={activeBotAvatar}
                state={mapBotState(activeDetail?.status)}
                size={28}
                tokens={tokens}
                auth={creds.origin ? creds : null}
              />
            </Pressable>
          ) : (
            <EngineBrandIcon engine={activeEngineId} size={16} monoColor={tokens.textSecondary} />
          )}

          <View style={styles.titleBlock}>
            <Text style={[styles.titleText, { color: tokens.textPrimary }]} numberOfLines={1}>
              {topbar.leftSlots.title || copy.session.untitled}
            </Text>
            <View style={styles.subtitleRow}>
              {topbar.leftSlots.showStatusPill ? (
                <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
              ) : null}
              {isDraftSession ? (
                <Pressable onPress={() => setDraftProjectOpen(true)} style={styles.draftCwdChip}>
                  <Folder size={12} color={tokens.accentText} />
                  <Text style={[styles.subtitleText, { color: tokens.accentText }]} numberOfLines={1}>
                    {topbar.leftSlots.shortCwd || copy.workbench.tempSessionsProject}
                  </Text>
                  <ChevronDown size={12} color={tokens.accentText} />
                </Pressable>
              ) : (
                <Text style={[styles.subtitleText, { color: tokens.textSecondary }]} numberOfLines={1}>
                  {`${activeEngineLabel}${topbar.leftSlots.shortCwd ? ` · ${topbar.leftSlots.shortCwd}` : ""}`}
                </Text>
              )}
            </View>
          </View>

          <View style={styles.topbarActions}>
            {displayedRightActionIds.map((id) => {
              const desc = topbar.rightActions.find((a) => a.id === id);
              const showBadge = Boolean(desc?.badgeText);
              return (
                <Pressable
                  key={id}
                  onPress={() => handleTopbarAction(id)}
                  style={[
                    showBadge ? styles.iconBadgeBtn : styles.iconBtn,
                    desc?.active ? { backgroundColor: tokens.accentSoftBg } : null,
                  ]}
                  hitSlop={4}
                >
                  {renderTopbarIcon(id)}
                  {showBadge ? (
                    <Text style={[styles.badgeInline, { color: tokens.accentText }]}>{desc?.badgeText}</Text>
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={styles.flex}>
          <FlashList
            ref={listRef}
            data={turns}
            keyExtractor={(item, idx) => `${item.seq ?? idx}_${item.clientMsgId ?? item.kind}`}
            renderItem={renderTurn}
            getItemType={(item) => item.kind}
            contentContainerStyle={styles.timeline}
            onScroll={handleScroll}
            scrollEventThrottle={16}
            ListHeaderComponent={
              activeDetail?.hasOlder ? (
                <Pressable
                  onPress={() => void loadOlderTurns()}
                  disabled={loadingOlder}
                  style={[styles.olderBtn, { backgroundColor: tokens.bgSecondary }]}
                >
                  {loadingOlder ? (
                    <ActivityIndicator size="small" color={tokens.accentText} />
                  ) : (
                    <Text style={[styles.toolText, { color: tokens.accentText }]}>
                      {copy.session.loadOlderTurns.replace("{count}", String(activeDetail.olderCount ?? 0))}
                    </Text>
                  )}
                </Pressable>
              ) : null
            }
            ListEmptyComponent={
              linkedBot ? (
                <BotEmptySuggestionsCard
                  botName={linkedBot.name || linkedBot.botId}
                  tokens={tokens}
                  copy={copy}
                  onPickPrompt={(p) => setDraft(p)}
                />
              ) : null
            }
            ListFooterComponent={
              activeDetail ? (
                <>
                  {activeDetail.pendingPermission ? (
                    <InlinePermissionCard
                      session={activeDetail}
                      tokens={tokens}
                      copy={copy}
                      onRespond={(payload) =>
                        respondSessionPermission(activeDetail.id, payload, activeDetail.sourceDeviceId)
                      }
                    />
                  ) : null}
                  {activeDetail.pendingQuestion && !activeDetail.pendingPermission ? (
                    <InlineAskQuestionCard
                      session={activeDetail}
                      tokens={tokens}
                      copy={copy}
                      onSubmit={(input) => replySessionPendingQuestion(activeDetail, input)}
                      onFillInput={(txt) => setDraft(draftRef.current ? `${draftRef.current}\n${txt}` : txt)}
                    />
                  ) : null}
                  {sessionPersistedQuestions.map((pqItem, qi) => (
                    <InlinePersistedQuestionCard
                      key={String((pqItem as unknown as Record<string, unknown>).id || qi)}
                      question={pqItem}
                      tokens={tokens}
                      copy={copy}
                      onAnswer={(qid, payload) => answerQuestion(qid, payload)}
                      onDismiss={(qid) => dismissQuestion(qid)}
                    />
                  ))}
                </>
              ) : null
            }
          />

          {/* C13: Floating Scroll-to-Bottom pill (hidden during inline completion or plus grid) */}
          {showScrollBottom && !completionMode && !plusOpen ? (
            <Pressable
              onPress={() => {
                setHasNewWhileScrolled(false);
                try {
                  listRef.current?.scrollToEnd({ animated: true });
                } catch {}
              }}
              style={[
                styles.scrollBottomPill,
                { backgroundColor: tokens.bgOverlay, borderColor: tokens.border },
              ]}
            >
              {hasNewWhileScrolled ? <View style={[styles.newDot, { backgroundColor: tokens.accent }]} /> : null}
              <ArrowDown size={14} color={tokens.accentText} strokeWidth={2} />
              <Text style={[styles.scrollBottomText, { color: tokens.textPrimary }]}>
                {copy.nav.scrollToBottom}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* D2: Live background tasks & queue bars above composer */}
        <BgTasksLiveBar
          tasks={bgTasks}
          subagentCount={activeSubagents.length}
          tokens={tokens}
          copy={copy}
          onOpen={() => setBgLogOpen(true)}
        />
        <QueueManageBar
          queuedItems={queuedItems}
          canSteer={activeDetail?.status === "running"}
          busy={queueBusy}
          tokens={tokens}
          copy={copy}
          onSteer={(entryId) => {
            if (!activeDetail) return;
            setQueueBusy(true);
            void steerQueuedItem(activeDetail.id, entryId, activeDetail.sourceDeviceId).finally(() => setQueueBusy(false));
          }}
          onEdit={(entryId) => {
            if (!activeDetail) return;
            setQueueBusy(true);
            void removeQueuedItem(activeDetail.id, entryId, activeDetail.sourceDeviceId)
              .then((res) => {
                if (res.ok && res.prompt) {
                  setDraft(draftRef.current ? `${draftRef.current}\n${res.prompt}` : res.prompt);
                }
              })
              .finally(() => setQueueBusy(false));
          }}
          onClear={() => {
            if (!activeDetail) return;
            setQueueBusy(true);
            void clearSessionQueue(activeDetail.id, activeDetail.sourceDeviceId).finally(() => setQueueBusy(false));
          }}
        />
        {detectedSecret ? (
          <SecretSniffBanner
            tokens={tokens}
            copy={copy}
            onSave={() => {
              setEnvInitialRows([{ key: detectedSecret.key, value: detectedSecret.value }]);
              setEnvSecretOpen(true);
            }}
            onIgnore={() => setDismissedSecrets((prev) => new Set([...prev, detectedSecret.value]))}
          />
        ) : null}

        {/* D4: Inline caret-aware / and @ completion */}
        <InlineCompletionOverlay
          mode={completionMode}
          query={inlineQuery}
          hintText={copy.workbench.skillInlineHint}
          closeLabel={copy.workbench.closePopover}
          skills={slashMatches}
          files={atFiles}
          tokens={tokens}
          onClose={() => {
            if (activeInlineKey) setDismissedInlineKey(activeInlineKey);
          }}
          onPickSkill={(skillName) => {
            const inserted = insertInlineSkillToken(draft, caretPos ?? draft.length, skillName);
            setDraft(inserted.text);
            setCaretPos(inserted.caret);
            setDismissedInlineKey("");
          }}
          onPickFile={(relPath, isDir) => {
            if (isDir) {
              setFilePickerOpen(true);
              return;
            }
            if (atMatch) {
              const before = draft.slice(0, atMatch.triggerIndex);
              const after = draft.slice(caretPos ?? draft.length);
              const needSpace = before.length > 0 && !/\s$/.test(before) ? " " : "";
              const token = `${needSpace}@${relPath} `;
              setDraft(`${before}${token}${after}`);
              setCaretPos(before.length + token.length);
              setDismissedInlineKey("");
            }
          }}
        />

        {/* D3: 3-column warm-gold plus grid */}
        {plusOpen && !completionMode ? (
          <ComposerPlusGrid
            menuOrder={composer.plusButton.menuOrder}
            hasCwd={Boolean(activeDetail?.cwd)}
            toolsCount={selectedSkills.length + pendingUploads.length + snippets.length}
            tokens={tokens}
            copy={copy}
            onClose={() => setPlusOpen(false)}
            onSelect={handlePlusSelect}
          />
        ) : null}

        {composer.mode === "readonly-launchable" && activeDetail?.engine ? (
          <ReadonlyLaunchBanner
            engine={activeDetail.engine}
            engineLabel={activeEngineLabel}
            launching={launchingEngine}
            tokens={tokens}
            copy={copy}
            onLaunch={() => {
              setLaunchingEngine(true);
              void launchEngine(activeDetail.engine, activeDetail.cwd || "", activeDetail.sourceDeviceId).then((res) => {
                setLaunchingEngine(false);
                if (res.ok) showToast(copy.desktop.library.statusReady, "ok");
                else showToast(res.error || copy.workbench.errorGeneric, "error");
              });
            }}
          />
        ) : null}

        {/* D1: Floating two-row composer card */}
        <View style={[styles.composerCard, { backgroundColor: tokens.bgPanel, borderColor: tokens.border }]}>
          {snippets.length > 0 || selectedSkills.length > 0 || pendingUploads.length > 0 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.trayContent}>
              {snippets.map((sn) => (
                <Pressable
                  key={sn.id}
                  onPress={() => setSnippets((prev) => prev.filter((x) => x.id !== sn.id))}
                  style={[styles.trayChip, { borderColor: tokens.accentBorder, backgroundColor: tokens.accentSoftBg }]}
                >
                  <Text style={[styles.attText, { color: tokens.accentText }]} numberOfLines={1}>
                    {sn.label || sn.text.slice(0, 24)}
                  </Text>
                  <X size={12} color={tokens.accentText} />
                </Pressable>
              ))}
              {selectedSkills.map((sk) => (
                <Pressable
                  key={`sk_${sk}`}
                  onPress={() => setSelectedSkills((prev) => prev.filter((x) => x !== sk))}
                  style={[styles.trayChip, { borderColor: tokens.accentBorder, backgroundColor: tokens.accentSoftBg }]}
                >
                  <Text style={[styles.attText, { color: tokens.accentText }]}>{`/${sk}`}</Text>
                  <X size={12} color={tokens.accentText} />
                </Pressable>
              ))}
              {pendingUploads.map((up) => (
                <View
                  key={up.localId}
                  style={[
                    styles.trayChip,
                    { borderColor: up.status === "error" ? tokens.statusError : tokens.border, backgroundColor: tokens.bgApp },
                  ]}
                >
                  <Paperclip size={12} color={tokens.textSecondary} />
                  <Text style={[styles.attText, { color: tokens.textPrimary }]} numberOfLines={1}>
                    {up.name}
                  </Text>
                  {up.status === "uploading" ? (
                    <>
                      <ActivityIndicator size="small" color={tokens.accentText} />
                      {typeof up.pct === "number" ? (
                        <Text style={[styles.attText, { color: tokens.accentText }]}>{`${up.pct}%`}</Text>
                      ) : null}
                    </>
                  ) : null}
                  {up.status === "error" ? (
                    <Pressable
                      onPress={() => {
                        setPendingUploads((prev) => prev.filter((x) => x.localId !== up.localId));
                        void executeChunkUpload({ ok: true, path: up.localPath, name: up.name, mime: up.mime, size: up.size });
                      }}
                    >
                      <RotateCcw size={13} color={tokens.accentText} />
                    </Pressable>
                  ) : null}
                  <Pressable onPress={() => setPendingUploads((prev) => prev.filter((x) => x.localId !== up.localId))}>
                    <X size={12} color={tokens.textSecondary} />
                  </Pressable>
                </View>
              ))}
            </ScrollView>
          ) : null}

          <TextInput
            value={draft}
            editable={!inputDisabled}
            onFocus={() => setPlusOpen(false)}
            onChangeText={setDraft}
            onSelectionChange={(e) => setCaretPos(e.nativeEvent.selection.start)}
            multiline
            placeholder={activePlaceholder}
            placeholderTextColor={tokens.textSecondary}
            style={[styles.input, { color: tokens.textPrimary, opacity: inputDisabled ? 0.6 : 1 }]}
          />

          <View style={styles.composerRow2}>
            <Pressable
              disabled={inputDisabled}
              onPress={() => setPlusOpen((v) => !v)}
              style={[
                styles.ctrlBtn,
                {
                  borderColor: composer.plusButton.isOpen ? tokens.accentBorder : tokens.border,
                  backgroundColor: composer.plusButton.isOpen ? tokens.accentSoftBg : tokens.bgSecondary,
                },
              ]}
            >
              {composer.plusButton.icon === "close" ? (
                <X size={16} color={tokens.accentText} strokeWidth={2} />
              ) : (
                <Plus size={16} color={tokens.textPrimary} strokeWidth={2} />
              )}
              {composer.plusButton.hasGoldDot || pendingUploads.length > 0 || snippets.length > 0 ? (
                <View style={[styles.goldDot, { backgroundColor: tokens.accentBorder }]} />
              ) : null}
            </Pressable>
            <View style={styles.flex} />
            <View style={styles.rightControls}>
              {composer.visibleRightControlIds.map((id) => renderComposerRightControl(id))}
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>

      {/* C3: Complete Chat More BottomSheet */}
      <BottomSheet
        visible={moreOpen}
        onClose={() => setMoreOpen(false)}
        tokens={tokens}
        title={activeDetail?.title || copy.session.moreActions}
        closeLabel={copy.workbench.closePopover}
      >
        <View style={styles.sheetList}>
          {activeDetail && !isDraftSession ? (
            <>
              <Pressable
                onPress={() => {
                  setMoreOpen(false);
                  if (linkedBot) setBotShareOpen(true);
                  else setShareOpen(true);
                }}
                style={[styles.menuRow, { borderBottomColor: tokens.border }]}
              >
                <Share2 size={16} color={tokens.accentText} />
                <Text style={[styles.menuText, { color: tokens.textPrimary }]}>
                  {linkedBot ? copy.workbench.rooms.botShareTitle : copy.share.modalTitle}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  setMoreOpen(false);
                  void pinSession(activeDetail.id, activeDetail.pinScope === "global" ? "" : "global", activeDetail.sourceDeviceId);
                }}
                style={[styles.menuRow, { borderBottomColor: tokens.border }]}
              >
                <Pin size={16} color={tokens.accentText} />
                <Text style={[styles.menuText, { color: tokens.textPrimary }]}>
                  {activeDetail.pinScope === "global" ? copy.session.unpin : copy.session.pinGlobal}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  setMoreOpen(false);
                  void pinSession(activeDetail.id, activeDetail.pinScope === "project" ? "" : "project", activeDetail.sourceDeviceId);
                }}
                style={[styles.menuRow, { borderBottomColor: tokens.border }]}
              >
                <Folder size={16} color={tokens.textPrimary} />
                <Text style={[styles.menuText, { color: tokens.textPrimary }]}>
                  {activeDetail.pinScope === "project" ? copy.session.unpin : copy.session.pinProject}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  setMoreOpen(false);
                  setRenameOpen(true);
                }}
                style={[styles.menuRow, { borderBottomColor: tokens.border }]}
              >
                <Pencil size={16} color={tokens.textPrimary} />
                <Text style={[styles.menuText, { color: tokens.textPrimary }]}>{copy.session.rename}</Text>
              </Pressable>
            </>
          ) : null}
          <Pressable
            onPress={() => {
              setMoreOpen(false);
              openWorkspace("shell");
            }}
            style={[styles.menuRow, { borderBottomColor: tokens.border }]}
          >
            <Terminal size={16} color={tokens.textPrimary} />
            <Text style={[styles.menuText, { color: tokens.textPrimary }]}>{copy.workbench.tabShell}</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              setMoreOpen(false);
              openWorkspace("git");
            }}
            style={[styles.menuRow, { borderBottomColor: tokens.border }]}
          >
            <PanelRight size={16} color={tokens.textPrimary} />
            <Text style={[styles.menuText, { color: tokens.textPrimary }]}>{copy.workbench.tabDiff}</Text>
          </Pressable>
          {linkedBot ? (
            <Pressable
              onPress={() => {
                setMoreOpen(false);
                setBotProfileOpen(true);
              }}
              style={[styles.menuRow, { borderBottomColor: tokens.border }]}
            >
              <Settings size={16} color={tokens.textPrimary} />
              <Text style={[styles.menuText, { color: tokens.textPrimary }]}>{copy.workbench.rooms.botProfileEditBtn}</Text>
            </Pressable>
          ) : null}
          {activeDetail && activeDetail.status === "running" ? (
            <Pressable
              onPress={() => {
                setMoreOpen(false);
                void stopActiveSession();
              }}
              style={[styles.menuRow, { borderBottomColor: tokens.border }]}
            >
              <Square size={15} color={tokens.statusError} />
              <Text style={[styles.menuText, { color: tokens.statusError }]}>{copy.session.stop}</Text>
            </Pressable>
          ) : null}
          {activeDetail && !isDraftSession ? (
            <Pressable
              onPress={() => {
                setMoreOpen(false);
                void archiveSession(activeDetail.id, !activeDetail.archived, activeDetail.sourceDeviceId).then((ok) => {
                  if (ok) closeActiveSession();
                });
              }}
              style={[styles.menuRow, { borderBottomColor: "transparent" }]}
            >
              <Archive size={16} color={tokens.textSecondary} />
              <Text style={[styles.menuText, { color: tokens.textSecondary }]}>
                {activeDetail.archived ? copy.session.unarchive : copy.session.archive}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </BottomSheet>

      <PermModeSheet
        visible={permOpen}
        engine={permTargetEngine}
        permState={permState}
        tokens={tokens}
        copy={copy}
        onClose={() => setPermOpen(false)}
        onSelect={(modeId) => {
          if (!activeDetail) return;
          void setPermissionMode(activeDetail.id, effectiveDetail?.engine || activeEngineId, modeId).then((ok) => {
            if (ok && permState) {
              setPermState({ ...permState, mode: modeId });
              setPermOpen(false);
            }
          });
        }}
      />

      <ModelPickerSheet
        visible={modelOpen}
        activeEngine={activeEngineId}
        activeModelLabel={selectedModel || composer.modelDisplayText || ""}
        engines={engines}
        engineCatalog={engineCatalog}
        modelFamilies={composer.modelFamilies}
        selectedModel={selectedModel}
        selectedEffort={selectedEffort}
        tokens={tokens}
        copy={copy}
        onClose={() => setModelOpen(false)}
        onSelectModel={(id) => setSelectedModel(id)}
        onSelectEffort={(eff) => setSelectedEffort(eff)}
        onSelectEngine={(eng) => {
          if (isDraftSession) updateDraftEngine(eng);
          setSelectedEngineOverride(eng);
          setSelectedModel("");
        }}
      />

      <EnvSecretSheet
        visible={envSecretOpen}
        onClose={() => {
          setEnvSecretOpen(false);
          setEnvInitialRows(undefined);
        }}
        cwd={activeDetail?.cwd || ""}
        initialRows={envInitialRows}
        tokens={tokens}
        copy={copy}
        fetchKeys={handleFetchEnvKeys}
        saveSecrets={handleSaveEnvSecrets}
        onSavedKeys={() => {
          if (detectedSecret) {
            setDraft(draftRef.current.replace(detectedSecret.rawLine, "").trim());
          }
        }}
        showToast={showToast}
      />

      <QuotaSheet
        visible={quotaOpen}
        onClose={() => setQuotaOpen(false)}
        tokens={tokens}
        copy={copy}
        quotaTelemetry={quotaTelemetry}
        quotaEngines={quotaEngines}
        engines={engines}
        onRefresh={refreshQuota}
      />

      <BgTaskLogSheet
        visible={bgLogOpen}
        sessionId={activeDetail?.id || ""}
        tasks={bgTasks}
        tokens={tokens}
        copy={copy}
        fetchLog={fetchBgTaskLog}
        onClose={() => setBgLogOpen(false)}
      />

      <WorkspaceFilePickerSheet
        visible={filePickerOpen}
        cwd={activeDetail?.cwd || ""}
        tokens={tokens}
        copy={copy}
        fetchFiles={fetchWorkspaceFiles}
        onPickFile={(relPath) => setDraft(draftRef.current ? `${draftRef.current} @${relPath} ` : `@${relPath} `)}
        onClose={() => setFilePickerOpen(false)}
      />

      <SkillsPickerSheet
        visible={skillsPickerOpen}
        skills={skills}
        selectedSkills={selectedSkills}
        tokens={tokens}
        copy={copy}
        onToggleSkill={(name) =>
          setSelectedSkills((prev) => (prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name]))
        }
        onClose={() => setSkillsPickerOpen(false)}
      />

      <StepDetailSheet
        visible={Boolean(stepDetailTarget)}
        step={stepDetailTarget}
        sessionId={activeDetail?.id || ""}
        tokens={tokens}
        copy={copy}
        fetchDetail={fetchSessionStepDetail}
        onFillDraft={(draftText) => {
          setDraft(draftRef.current ? `${draftRef.current}\n${draftText}` : draftText);
          setStepDetailTarget(null);
        }}
        onNotice={(msg, tone) => showToast(msg, tone)}
        onClose={() => setStepDetailTarget(null)}
      />

      <QuoteSnippetSheet
        visible={Boolean(quoteSourceText)}
        text={quoteSourceText}
        tokens={tokens}
        copy={copy}
        onClose={() => setQuoteSourceText("")}
        onPickSnippet={(snippetText) => {
          setSnippets((prev) => [
            ...prev,
            { id: `sn_${Date.now().toString(36)}`, label: snippetText.slice(0, 26), text: snippetText },
          ]);
          showToast(copy.workbench.quotedToast, "ok");
        }}
      />

      <ShareSessionSheet
        visible={shareOpen}
        onClose={() => setShareOpen(false)}
        session={activeDetail}
        origin={creds.origin}
        auth={creds}
        tokens={tokens}
        copy={copy}
        listShares={listSessionShares}
        createShare={createSessionShare}
        refreshShare={refreshSessionShare}
        revokeShare={revokeSessionShare}
        showToast={showToast}
      />

      <BotShareSheet
        visible={botShareOpen}
        botId={linkedBot?.botId || ""}
        tokens={tokens}
        copy={copy}
        listShares={listBotShares}
        createShare={createBotShare}
        revokeShare={revokeBotShare}
        showToast={showToast}
        onClose={() => setBotShareOpen(false)}
      />

      <RenameSessionSheet
        visible={renameOpen}
        onClose={() => setRenameOpen(false)}
        session={activeDetail}
        tokens={tokens}
        copy={copy}
        onRename={(sid, title) => renameSession(sid, title, activeDetail?.sourceDeviceId)}
      />

      <BotProfileSheet
        visible={botProfileOpen}
        onClose={() => setBotProfileOpen(false)}
        bot={linkedBot}
        auth={creds.origin ? creds : null}
        tokens={tokens}
        copy={copy}
        folders={botFolders}
        fetchProfile={fetchBotProfile}
        onUpdate={updateLocalBot}
        onSaveDocument={saveBotDocument}
        onDelete={deleteBot}
        onOpenChat={(b) => void openBotChat(b)}
        showToast={showToast}
      />

      <DraftProjectPickerSheet
        visible={draftProjectOpen}
        currentCwd={activeDetail?.cwd || ""}
        projects={projects}
        allowedRoots={allowedRoots}
        tempSessionsRoot={tempSessionsRoot}
        tokens={tokens}
        copy={copy}
        onPick={(cwd) => updateDraftCwd(cwd)}
        onClose={() => setDraftProjectOpen(false)}
      />

      <LargeFileConfirmSheet
        visible={Boolean(largeFileCandidate)}
        fileName={largeFileCandidate?.name || ""}
        sizeBytes={Number(largeFileCandidate?.size || 0)}
        tokens={tokens}
        copy={copy}
        onConfirm={() => {
          if (largeFileCandidate) void executeChunkUpload(largeFileCandidate);
          setLargeFileCandidate(null);
        }}
        onClose={() => setLargeFileCandidate(null)}
      />

      <ImageLightbox
        visible={Boolean(previewImgUrl)}
        source={previewImgUrl ? buildSameOriginImageSource(previewImgUrl, creds) : null}
        closeLabel={copy.workbench.closePopover}
        downloadLabel={copy.workbench.filesDownloadOriginal}
        onDownload={() => {
          if (!previewImgUrl) return;
          const fname = previewImgUrl.split("/").pop()?.split("?")[0] || "image.png";
          void LmcpBridge.downloadToDownloads(previewImgUrl, fname, creds.bearer, creds.peer, creds.deviceId, creds.origin).then((ok) => {
            showToast(ok ? copy.workbench.filesDownload : copy.workbench.errorGeneric, ok ? "ok" : "error");
          });
        }}
        onClose={() => setPreviewImgUrl("")}
      />

      <WorkspaceDrawer mounted />

      <VideoPlayerModal
        visible={videoModal.open}
        sourceUri={videoModal.url}
        title={videoModal.title}
        onClose={() => setVideoModal({ open: false, url: "", title: "" })}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  flex: {
    flex: 1,
  },
  topbar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconBtn: {
    width: 30,
    height: 30,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  iconBadgeBtn: {
    height: 30,
    paddingHorizontal: 6,
    borderRadius: 3,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
  },
  parentPill: {
    maxWidth: 74,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 2,
  },
  parentPillText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  badgeInline: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  titleBlock: {
    flex: 1,
    minWidth: 80,
  },
  titleText: {
    fontSize: 14,
    fontWeight: "600",
  },
  subtitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  subtitleText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    flexShrink: 1,
  },
  draftCwdChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
  topbarActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  timeline: {
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  olderBtn: {
    alignSelf: "center",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 3,
    marginBottom: 8,
  },
  bubble: {
    borderRadius: 3,
    paddingVertical: 6,
    paddingHorizontal: 2,
    marginBottom: 8,
  },
  assistantBubble: {
    marginRight: 6,
    paddingHorizontal: 2,
    paddingVertical: 4,
    marginBottom: 10,
    backgroundColor: "transparent",
  },
  toolText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  attRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginTop: 6,
  },
  attChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
  },
  attThumb: {
    width: 24,
    height: 24,
    borderRadius: 2,
  },
  attText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    maxWidth: 140,
  },
  scrollBottomPill: {
    position: "absolute",
    right: 12,
    bottom: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
  },
  scrollBottomText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  newDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  trayContent: {
    alignItems: "center",
    gap: 6,
    paddingBottom: 6,
  },
  trayChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    height: 28,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
  },
  composerCard: {
    marginHorizontal: 10,
    marginBottom: 8,
    marginTop: 4,
    paddingHorizontal: 10,
    paddingTop: 8,
    paddingBottom: 8,
    borderWidth: 1,
    borderRadius: 3,
    gap: 6,
  },
  input: {
    minHeight: 38,
    maxHeight: 116,
    fontSize: 14,
    padding: 0,
  },
  composerRow2: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  ctrlBtn: {
    width: 32,
    height: 32,
    borderRadius: 3,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  goldDot: {
    position: "absolute",
    top: 3,
    right: 3,
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  rightControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  modelPill: {
    height: 32,
    maxWidth: 146,
    paddingHorizontal: 8,
    borderRadius: 3,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  modelText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
    flexShrink: 1,
  },
  sendBtn: {
    width: 32,
    height: 32,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  sheetList: {
    paddingHorizontal: 14,
    paddingBottom: 14,
  },
  menuRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  menuText: {
    fontSize: 14,
    fontWeight: "500",
  },
});
