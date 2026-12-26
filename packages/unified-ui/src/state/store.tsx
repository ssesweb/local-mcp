import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  LmcpApiClient,
  LmcpLiveTransport,
  applySessionDeltaPure,
  parsePairInput,
  reconcileOptimisticTimeline,
  type BotFolder,
  type BotRecord,
  type DeviceRecord,
  type LiveServerEvent,
  type OptimisticTurn,
  type PendingAskQuestion,
  type RoomSummary,
  type SessionDetail,
  type SessionSummary,
  type SharedBotContact,
  type TimelineTurn,
} from "@localmcp/client-core";
import { useI18n } from "@/lib/i18n";
import {
  consumeNativeRoute,
  isEmbeddedAndroidShell,
  listMobileDevices,
  openNativeConnectScreen,
  parseNativeRoutePayload,
  persistRenewedToken,
  readActiveMobileDevice,
  removeMobileDevice,
  resolveEndpointCandidates,
  saveAndConnectMobileDevice,
  selectMobileDevice,
  startNativeQrScan,
  syncNativeTheme,
  updateMobileDeviceWorkingOrigin,
  type MobilePairedDevice,
  type NativePendingRoute,
} from "@/lib/mobile-shell";

export type NavTab = "messages" | "contacts" | "connect" | "settings";
export type WorkbenchKind = "editor" | "diff" | "terminal" | "browser" | "subagents";
export type ThemePref = "light" | "dark" | "auto";

export interface EngineInfo {
  id: string;
  name?: string;
  label?: string;
  available?: boolean;
  installed?: boolean;
  loggedIn?: boolean;
  running?: boolean;
  version?: string;
  path?: string;
  protocol?: string;
  vendor?: string;
  models?: Array<string | { id: string; label?: string; isDefault?: boolean; isNew?: boolean }>;
  efforts?: string[];
  reason?: string;
  installHint?: string;
  loginHint?: string;
  [key: string]: unknown;
}

export interface OpenFileTab {
  path: string;
  absPath?: string;
  name: string;
  content: string;
  loading: boolean;
  error: string;
  language: string;
  highlightLine?: number;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated?: boolean;
  isBinary?: boolean;
  isImage?: boolean;
  imageUrl?: string;
  previewMode: "source" | "preview" | "edit";
  dirtyContent?: string;
}

export interface OpenSessionTab {
  sessionId: string;
  title: string;
  engine: string;
  botId?: string;
}

export interface ToastItem {
  id: string;
  text: string;
  tone: "info" | "success" | "warn" | "error";
}

export interface SkillCatalogItem {
  name: string;
  description?: string;
  path?: string;
  pinned?: boolean;
  disabled?: boolean;
}

export interface BootstrapPayload {
  sessions?: SessionSummary[];
  bots?: BotRecord[];
  botFolders?: BotFolder[];
  rooms?: RoomSummary[];
  sharedBotContacts?: SharedBotContact[];
  engines?: EngineInfo[];
  availableEngines?: string[];
  devices?: DeviceRecord[];
  peers?: DeviceRecord[];
  pendingQuestions?: PendingAskQuestion[];
  capabilities?: Record<string, boolean>;
  config?: Record<string, unknown>;
  hostDeviceId?: string;
  serverName?: string;
  version?: string;
  publicMcpUrl?: string;
  lanUrl?: string;
  localUrl?: string;
  allowedRoots?: string[];
  uiLanguage?: string;
  runningSendMode?: "steer" | "queue";
  idleStopMinutes?: number;
  agentIdleStopMinutes?: number;
  updateAvailable?: { version?: string; [key: string]: unknown } | null;
  [key: string]: unknown;
}

export interface QuotaPayload {
  engines?: Record<string, unknown>;
  providers?: Array<Record<string, unknown>>;
  generatedAt?: string | number;
  [key: string]: unknown;
}

const THEME_STORAGE_KEY = "lmcp.unified.theme";
const PLACEHOLDER_API_ORIGIN = "http://127.0.0.1:24892";

function readInitialTheme(): ThemePref {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "auto") return raw;
  } catch {}
  return "dark";
}

function resolveIsDark(pref: ThemePref): boolean {
  if (pref === "dark") return true;
  if (pref === "light") return false;
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return true;
}

export function useViewport() {
  const [width, setWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440
  );
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize, { passive: true });
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return {
    width,
    isMobile: width < 768,
    isTablet: width >= 768 && width < 1024,
    isDesktop: width >= 1024,
  };
}

export interface AppContextValue {
  api: LmcpApiClient;
  viewport: { width: number; isMobile: boolean; isTablet: boolean; isDesktop: boolean };
  theme: ThemePref;
  resolvedDark: boolean;
  setTheme: (next: ThemePref) => void;
  toggleTheme: () => void;

  isAndroidShell: boolean;
  pairedMobileDevices: MobilePairedDevice[];
  activeMobileDevice: MobilePairedDevice | null;
  switchMobileDevice: (deviceId: string, origin?: string) => Promise<void>;
  removePairedMobileDevice: (deviceId: string) => Promise<void>;
  openNativePairing: (reason?: string) => void;
  triggerNativeQrScan: () => void;

  activeNav: NavTab;
  setActiveNav: (nav: NavTab) => void;
  mobileChatOpen: boolean;
  setMobileChatOpen: (open: boolean) => void;
  settingsSubpageOpen: boolean;
  setSettingsSubpageOpen: (open: boolean) => void;

  loading: boolean;
  connected: boolean;
  transportMode: "ws" | "sse" | "closed";
  rttMs: number | null;
  authRequired: boolean;
  loginWithKey: (secretKey: string) => Promise<boolean>;

  bootstrap: BootstrapPayload | null;
  sessions: SessionSummary[];
  bots: BotRecord[];
  botFolders: BotFolder[];
  rooms: RoomSummary[];
  sharedBotContacts: SharedBotContact[];
  engines: EngineInfo[];
  devices: DeviceRecord[];
  pendingQuestions: PendingAskQuestion[];
  capabilities: Record<string, boolean>;
  skillsCatalog: SkillCatalogItem[];
  quota: QuotaPayload | null;
  quotaLoading: boolean;
  refreshBootstrap: () => Promise<void>;
  refreshQuota: () => Promise<void>;
  refreshSkills: () => Promise<void>;
  refreshPeers: () => Promise<void>;
  testRtt: () => Promise<number | null>;

  openTabs: OpenSessionTab[];
  activeSessionId: string;
  activeSessionDetail: SessionDetail | null;
  activeDetailLoading: boolean;
  activeTimeline: TimelineTurn[];
  optimisticTurns: OptimisticTurn[];
  selectSession: (sessionId: string, opts?: { openMobile?: boolean; botId?: string }) => void;
  closeSessionTab: (sessionId: string) => void;
  reloadActiveSession: (opts?: { force?: boolean }) => Promise<void>;

  targetDeviceId: string;
  setTargetDeviceId: (deviceId: string) => void;

  workbenchOpen: boolean;
  workbenchMaximized: boolean;
  workbenchKind: WorkbenchKind;
  openFiles: OpenFileTab[];
  activeFilePath: string;
  browserUrl: string;
  setWorkbenchOpen: (open: boolean) => void;
  setWorkbenchMaximized: (max: boolean) => void;
  setWorkbenchKind: (kind: WorkbenchKind) => void;
  setBrowserUrl: (url: string) => void;
  openFileInWorkbench: (
    filePath: string,
    opts?: { line?: number; previewMode?: "source" | "preview" | "edit" }
  ) => Promise<void>;
  closeFileTab: (filePath: string) => void;
  setActiveFilePath: (filePath: string) => void;
  updateFileTab: (filePath: string, patch: Partial<OpenFileTab>) => void;

  composerDraft: string;
  setComposerDraft: (text: string) => void;
  appendQuoteToComposer: (quoted: string) => void;
  envSecretModalOpen: boolean;
  envSecretPrefillKey: string;
  envSecretPrefillValue: string;
  openEnvSecretModal: (prefill?: { key?: string; value?: string }) => void;
  closeEnvSecretModal: () => void;

  sendMessage: (
    text: string,
    opts?: {
      attachments?: Array<{ id?: string; name: string; path?: string; kind?: string; size?: number; mime?: string }>;
      skills?: string[];
      mode?: string;
      model?: string;
      effort?: string;
    }
  ) => Promise<boolean>;
  stopActiveSession: () => Promise<boolean>;
  answerQuestion: (
    questionId: string,
    answer: { selectedOptions: string[]; freeText: string } | string,
    sessionId?: string
  ) => Promise<boolean>;
  respondPermission: (decision: string, payload?: Record<string, unknown>) => Promise<boolean>;
  createNewSession: (payload: {
    engine: string;
    cwd?: string;
    prompt?: string;
    model?: string;
    effort?: string;
    botId?: string;
  }) => Promise<string | null>;

  toasts: ToastItem[];
  pushToast: (text: string, tone?: ToastItem["tone"]) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: React.ReactNode }) {
  const { copy, setPreference: setLocalePref } = useI18n();
  const viewport = useViewport();
  const isAndroidShell = useMemo(() => isEmbeddedAndroidShell(), []);

  const [theme, setThemeState] = useState<ThemePref>(() => readInitialTheme());
  const [systemDark, setSystemDark] = useState<boolean>(() => resolveIsDark("auto"));
  const resolvedDark = theme === "auto" ? systemDark : theme === "dark";

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", resolvedDark);
    document.documentElement.classList.toggle("light", !resolvedDark);
    if (isAndroidShell) {
      syncNativeTheme(theme, resolvedDark);
    }
  }, [isAndroidShell, resolvedDark, theme]);

  const setTheme = useCallback((next: ThemePref) => {
    setThemeState(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {}
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme(resolvedDark ? "light" : "dark");
  }, [resolvedDark, setTheme]);

  const initialMobileDevice = useMemo<MobilePairedDevice | null>(
    () => (isAndroidShell ? readActiveMobileDevice() : null),
    [isAndroidShell]
  );
  const [pairedMobileDevices, setPairedMobileDevices] = useState<MobilePairedDevice[]>(() =>
    isAndroidShell ? listMobileDevices() : []
  );
  const [activeMobileDevice, setActiveMobileDevice] = useState<MobilePairedDevice | null>(initialMobileDevice);
  const activeMobileDeviceRef = useRef<MobilePairedDevice | null>(initialMobileDevice);
  activeMobileDeviceRef.current = activeMobileDevice;

  const initialActiveOrigin = useMemo(() => {
    if (!isAndroidShell) return window.location.origin;
    const candidates = resolveEndpointCandidates(initialMobileDevice);
    return candidates[0] || "";
  }, [initialMobileDevice, isAndroidShell]);

  const [activeOrigin, setActiveOrigin] = useState<string>(initialActiveOrigin);
  const activeOriginRef = useRef<string>(initialActiveOrigin);
  activeOriginRef.current = activeOrigin;
  const skipNextOriginEffectForRef = useRef<string>("");
  const initialRouteConsumedRef = useRef<boolean>(false);

  const transportRef = useRef<LmcpLiveTransport | null>(null);

  const handleTokenRenewedInPlace = useCallback(
    (renewedToken: string, expiresAt: number) => {
      const cleanTok = String(renewedToken || "").trim();
      if (!cleanTok) return;
      apiRef.current?.setBearerToken(cleanTok);
      transportRef.current?.setBearerToken(cleanTok);
      if (isAndroidShell) {
        const curDev = activeMobileDeviceRef.current;
        persistRenewedToken(curDev?.deviceId || "", cleanTok, expiresAt);
        if (curDev) {
          activeMobileDeviceRef.current = { ...curDev, token: cleanTok };
        }
      }
    },
    [isAndroidShell]
  );

  const buildApiClient = useCallback(
    (origin: string, dev: MobilePairedDevice | null) =>
      new LmcpApiClient({
        baseOrigin: origin || PLACEHOLDER_API_ORIGIN,
        clientName: isAndroidShell ? "mobile-android" : "localmcp-unified-orca",
        bearerToken: isAndroidShell ? dev?.token || "" : "",
        peerToken: isAndroidShell ? dev?.peerToken || "" : "",
        timeoutMs: 25_000,
        fetchImpl: (input, init) =>
          window.fetch(input, isAndroidShell ? { ...init, credentials: "omit", redirect: "error" } : init),
        onTokenRenewed: handleTokenRenewedInPlace,
      }),
    [handleTokenRenewedInPlace, isAndroidShell]
  );

  const apiRef = useRef<LmcpApiClient | null>(null);
  const [apiInstance, setApiInstance] = useState<LmcpApiClient>(() => {
    const client = buildApiClient(initialActiveOrigin, initialMobileDevice);
    apiRef.current = client;
    return client;
  });
  apiRef.current = apiInstance;
  const api = apiInstance;

  const [activeNav, setActiveNavState] = useState<NavTab>("messages");
  const [mobileChatOpen, setMobileChatOpen] = useState(false);
  const [settingsSubpageOpen, setSettingsSubpageOpen] = useState(false);

  const setActiveNav = useCallback((nav: NavTab) => {
    setActiveNavState(nav);
    if (nav !== "settings") {
      setSettingsSubpageOpen(false);
    }
  }, []);

  const [loading, setLoading] = useState(true);
  const [transportMode, setTransportMode] = useState<"ws" | "sse" | "closed">("closed");
  const [connected, setConnected] = useState(false);
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [authRequired, setAuthRequired] = useState(false);

  const [bootstrap, setBootstrap] = useState<BootstrapPayload | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [bots, setBots] = useState<BotRecord[]>([]);
  const [botFolders, setBotFolders] = useState<BotFolder[]>([]);
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [sharedBotContacts, setSharedBotContacts] = useState<SharedBotContact[]>([]);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<PendingAskQuestion[]>([]);
  const [capabilities, setCapabilities] = useState<Record<string, boolean>>({});
  const [skillsCatalog, setSkillsCatalog] = useState<SkillCatalogItem[]>([]);
  const [quota, setQuota] = useState<QuotaPayload | null>(null);
  const [quotaLoading, setQuotaLoading] = useState(false);

  const [targetDeviceId, setTargetDeviceIdState] = useState("");
  const setTargetDeviceId = useCallback(
    (deviceId: string) => {
      setTargetDeviceIdState(deviceId);
      apiRef.current?.setTargetDeviceId(deviceId);
    },
    []
  );

  const [openTabs, setOpenTabs] = useState<OpenSessionTab[]>([]);
  const [activeSessionId, setActiveSessionId] = useState("");
  const [activeSessionDetail, setActiveSessionDetail] = useState<SessionDetail | null>(null);
  const [activeDetailLoading, setActiveDetailLoading] = useState(false);
  const [optimisticTurns, setOptimisticTurns] = useState<OptimisticTurn[]>([]);

  const [workbenchOpen, setWorkbenchOpen] = useState<boolean>(() => window.innerWidth >= 1180);
  const [workbenchMaximized, setWorkbenchMaximized] = useState(false);
  const [workbenchKind, setWorkbenchKind] = useState<WorkbenchKind>("editor");
  const [openFiles, setOpenFiles] = useState<OpenFileTab[]>([]);
  const [activeFilePath, setActiveFilePath] = useState("");
  const [browserUrl, setBrowserUrl] = useState("");

  const [composerDraft, setComposerDraft] = useState("");
  const [envSecretModalOpen, setEnvSecretModalOpen] = useState(false);
  const [envSecretPrefillKey, setEnvSecretPrefillKey] = useState("");
  const [envSecretPrefillValue, setEnvSecretPrefillValue] = useState("");

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const pushToast = useCallback((text: string, tone: ToastItem["tone"] = "info") => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { id, text, tone }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 3200);
  }, []);

  const detailAbortRef = useRef<AbortController | null>(null);
  const fileAbortRef = useRef<AbortController | null>(null);
  const draftMetaRef = useRef<
    Record<string, { engine: string; cwd?: string; model?: string; effort?: string; botId?: string }>
  >({});
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  const syncMobileDeviceSnapshot = useCallback(() => {
    if (!isAndroidShell) return { active: null, list: [] as MobilePairedDevice[] };
    const nextList = listMobileDevices();
    const nextActive = readActiveMobileDevice();
    setPairedMobileDevices(nextList);
    setActiveMobileDevice(nextActive);
    activeMobileDeviceRef.current = nextActive;
    return { active: nextActive, list: nextList };
  }, [isAndroidShell]);

  const normalizeBootstrap = useCallback(
    (data: BootstrapPayload) => {
      setBootstrap(data);
      const list = Array.isArray(data.sessions) ? data.sessions : [];
      setSessions(list);
      if (Array.isArray(data.bots) && data.bots.length > 0) setBots(data.bots);
      if (Array.isArray(data.botFolders) && data.botFolders.length > 0) setBotFolders(data.botFolders);
      setRooms(Array.isArray(data.rooms) ? data.rooms : []);
      setSharedBotContacts(Array.isArray(data.sharedBotContacts) ? data.sharedBotContacts : []);
      const rawEngines = Array.isArray(data.engines) ? data.engines : [];
      const modelsMap =
        data.modelsByEngine && typeof data.modelsByEngine === "object"
          ? (data.modelsByEngine as Record<string, { models?: EngineInfo["models"]; efforts?: string[] }>)
          : {};
      const normalizedEngines: EngineInfo[] = rawEngines
        .map((entry) => {
          const rec = entry as Record<string, unknown>;
          const id = String(rec.id || rec.engine || "").trim();
          if (!id) return null;
          const catalog = modelsMap[id];
          return {
            ...entry,
            id,
            label: String(rec.label || rec.name || id),
            models: Array.isArray(rec.models)
              ? (rec.models as EngineInfo["models"])
              : Array.isArray(catalog?.models)
                ? catalog.models
                : [],
            efforts: Array.isArray(rec.efforts)
              ? (rec.efforts as string[])
              : Array.isArray(catalog?.efforts)
                ? catalog.efforts
                : [],
          } as EngineInfo;
        })
        .filter((x): x is EngineInfo => x !== null);
      setEngines(normalizedEngines);
      const rawDevices = Array.isArray(data.devices)
        ? data.devices
        : Array.isArray(data.peers)
          ? data.peers
          : [];
      if (rawDevices.length > 0) setDevices(rawDevices);
      const rawPending = Array.isArray(data.pendingQuestions) ? data.pendingQuestions : [];
      setPendingQuestions(rawPending);
      setCapabilities(
        (data.capabilities && typeof data.capabilities === "object"
          ? data.capabilities
          : {}) as Record<string, boolean>
      );
      if (data.quota && typeof data.quota === "object") {
        setQuota(data.quota as QuotaPayload);
      }
      const langVal = data.uiLanguage || (data as Record<string, unknown>).language;
      if (langVal && !localStorage.getItem("lmcp.unified.locale")) {
        const lang = String(langVal);
        setLocalePref((lang === "auto" ? "auto" : lang) as Parameters<typeof setLocalePref>[0]);
      }
      return list;
    },
    [setLocalePref]
  );

  const probeEndpointCandidate = useCallback(
    async (candidateOrigin: string): Promise<boolean> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4_500);
      try {
        const res = await window.fetch(`${candidateOrigin}/api/ui/session-check`, {
          method: "GET",
          headers: api.buildHeaders(),
          credentials: isAndroidShell ? "omit" : "include",
          redirect: isAndroidShell ? "error" : "follow",
          signal: ctrl.signal,
        });
        if (!res.ok) return false;
        const json = (await res.json()) as { ok?: boolean } | null;
        return Boolean(json && json.ok === true);
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
    [api, isAndroidShell]
  );

  const refreshBootstrap = useCallback(async () => {
    if (isAndroidShell) {
      const dev = activeMobileDeviceRef.current;
      if (!dev?.origin || !activeOriginRef.current) {
        setLoading(false);
        openNativeConnectScreen("initial_pair");
        return;
      }
    }

    let [res, botsRes, sharedRes] = await Promise.all([
      api.requestJson<BootstrapPayload>("/api/ui/bootstrap"),
      api.requestJson<{ bots?: BotRecord[]; folders?: BotFolder[]; botFolders?: BotFolder[] }>("/api/ui/bots"),
      api.requestJson<{ contacts?: SharedBotContact[] }>("/api/ui/shared-bot-contacts"),
    ]);

    if (res.status === 401 || res.status === 403) {
      setAuthRequired(true);
      setConnected(false);
      setLoading(false);
      return;
    }

    // Multi-endpoint failover for Android shell when current origin fails due to network/timeout (non-401/403)
    if (!res.ok && isAndroidShell && activeMobileDeviceRef.current) {
      const dev = activeMobileDeviceRef.current;
      const currentOrigin = api.getOrigin().toLowerCase();
      const alternates = resolveEndpointCandidates(dev).filter((cand) => cand.toLowerCase() !== currentOrigin);
      for (const candidateOrigin of alternates) {
        const alive = await probeEndpointCandidate(candidateOrigin);
        if (!alive) continue;
        api.setOrigin(candidateOrigin);
        selectMobileDevice(dev.deviceId, candidateOrigin);
        updateMobileDeviceWorkingOrigin(dev, candidateOrigin);
        skipNextOriginEffectForRef.current = candidateOrigin;
        setActiveOrigin(candidateOrigin);
        activeOriginRef.current = candidateOrigin;
        syncMobileDeviceSnapshot();
        [res, botsRes, sharedRes] = await Promise.all([
          api.requestJson<BootstrapPayload>("/api/ui/bootstrap"),
          api.requestJson<{ bots?: BotRecord[]; folders?: BotFolder[]; botFolders?: BotFolder[] }>("/api/ui/bots"),
          api.requestJson<{ contacts?: SharedBotContact[] }>("/api/ui/shared-bot-contacts"),
        ]);
        break;
      }
      if (res.status === 401 || res.status === 403) {
        setAuthRequired(true);
        setConnected(false);
        setLoading(false);
        return;
      }
    }

    if (botsRes.ok && botsRes.data) {
      if (Array.isArray(botsRes.data.bots)) setBots(botsRes.data.bots);
      const fld = Array.isArray(botsRes.data.folders)
        ? botsRes.data.folders
        : Array.isArray(botsRes.data.botFolders)
          ? botsRes.data.botFolders
          : [];
      if (fld.length > 0) setBotFolders(fld);
    }
    if (sharedRes.ok && sharedRes.data && Array.isArray(sharedRes.data.contacts)) {
      setSharedBotContacts(sharedRes.data.contacts);
    }
    if (res.ok && res.data) {
      setAuthRequired(false);
      setConnected(true);
      if (isAndroidShell && activeMobileDeviceRef.current) {
        updateMobileDeviceWorkingOrigin(activeMobileDeviceRef.current, api.getOrigin());
      }
      const list = normalizeBootstrap(res.data);
      setLoading(false);
      if (!activeSessionIdRef.current && list.length > 0 && window.innerWidth >= 768) {
        const first = list.find((s) => !s.archived) || list[0]!;
        const id = first.compositeId || first.id;
        if (id) {
          setActiveSessionId(id);
          setOpenTabs([
            { sessionId: id, title: first.title || first.originalTitle || "", engine: first.engine || "" },
          ]);
        }
      }
    } else {
      setConnected(false);
      setLoading(false);
    }
  }, [api, isAndroidShell, normalizeBootstrap, probeEndpointCandidate, syncMobileDeviceSnapshot]);

  const refreshQuota = useCallback(async () => {
    if (isAndroidShell && !activeOriginRef.current) return;
    setQuotaLoading(true);
    try {
      const res = await api.requestJson<QuotaPayload>("/api/ui/quota");
      if (res.ok && res.data) {
        setQuota(res.data);
      }
    } finally {
      setQuotaLoading(false);
    }
  }, [api, isAndroidShell]);

  const refreshSkills = useCallback(async () => {
    if (isAndroidShell && !activeOriginRef.current) return;
    const res = await api.requestJson<{ skills?: SkillCatalogItem[]; items?: SkillCatalogItem[] }>("/api/ui/skills");
    if (res.ok && res.data) {
      const items = Array.isArray(res.data.skills)
        ? res.data.skills
        : Array.isArray(res.data.items)
          ? res.data.items
          : [];
      setSkillsCatalog(items);
    }
  }, [api, isAndroidShell]);

  const refreshPeers = useCallback(async () => {
    if (isAndroidShell && !activeOriginRef.current) return;
    const res = await api.requestJson<{ self?: DeviceRecord; peers?: DeviceRecord[]; devices?: DeviceRecord[] }>(
      "/api/ui/peers"
    );
    if (res.ok && res.data) {
      const list = Array.isArray(res.data.peers)
        ? res.data.peers
        : Array.isArray(res.data.devices)
          ? res.data.devices
          : [];
      const merged = res.data.self
        ? [res.data.self, ...list.filter((d) => d.deviceId !== res.data!.self!.deviceId)]
        : list;
      if (merged.length > 0) setDevices(merged);
    }
  }, [api, isAndroidShell]);

  const testRtt = useCallback(async (): Promise<number | null> => {
    if (isAndroidShell && !activeOriginRef.current) return null;
    const start = performance.now();
    const res = await api.requestJson<{ ok?: boolean }>("/api/ui/session-check");
    if (res.ok && res.data?.ok !== false) {
      const ms = Math.max(1, Math.round(performance.now() - start));
      setRttMs(ms);
      setConnected(true);
      return ms;
    }
    return null;
  }, [api, isAndroidShell]);

  const loginWithKey = useCallback(
    async (secretKey: string): Promise<boolean> => {
      const res = await api.requestJson<{
        ok?: boolean;
        token?: string;
        expiresAt?: number;
        serverName?: string;
      }>("/api/ui/login", {
        method: "POST",
        body: JSON.stringify({ key: secretKey }),
      });
      if (res.ok && res.data?.ok !== false) {
        const issuedToken = String(res.data?.token || "").trim();
        if (issuedToken) {
          api.setBearerToken(issuedToken);
          transportRef.current?.setBearerToken(issuedToken);
          if (isAndroidShell && activeMobileDeviceRef.current) {
            const dev = activeMobileDeviceRef.current;
            const workingOrigin = api.getOrigin();
            saveAndConnectMobileDevice({
              ...dev,
              alias: res.data?.serverName || dev.alias || dev.deviceId,
              origin: workingOrigin,
              lastWorkingOrigin: workingOrigin,
              token: issuedToken,
            });
            syncMobileDeviceSnapshot();
          }
        }
        setAuthRequired(false);
        await refreshBootstrap();
        return true;
      }
      pushToast(copy.auth.invalidKey, "error");
      return false;
    },
    [api, copy.auth.invalidKey, isAndroidShell, pushToast, refreshBootstrap, syncMobileDeviceSnapshot]
  );

  const switchMobileDevice = useCallback(
    async (deviceId: string, preferredOrigin?: string) => {
      if (!isAndroidShell) return;
      const ok = selectMobileDevice(deviceId, preferredOrigin || "");
      const { active } = syncMobileDeviceSnapshot();
      if (!ok || !active?.origin) {
        openNativeConnectScreen("switch_missing");
        return;
      }
      const candidates = resolveEndpointCandidates(active);
      const nextOrigin = preferredOrigin || candidates[0] || active.origin;
      setAuthRequired(false);
      setConnected(false);
      setRttMs(null);
      setLoading(true);
      setActiveSessionId("");
      setActiveSessionDetail(null);
      setOpenTabs([]);
      setTargetDeviceIdState("");
      skipNextOriginEffectForRef.current = "";
      setActiveOrigin(nextOrigin);
      activeOriginRef.current = nextOrigin;
      const nextClient = buildApiClient(nextOrigin, active);
      apiRef.current = nextClient;
      setApiInstance(nextClient);
      pushToast(copy.workbench.peers.switchedToast.replace("{name}", active.alias || active.deviceId), "success");
    },
    [buildApiClient, copy.workbench.peers.switchedToast, isAndroidShell, pushToast, syncMobileDeviceSnapshot]
  );

  const removePairedMobileDevice = useCallback(
    async (deviceId: string) => {
      if (!isAndroidShell) return;
      removeMobileDevice(deviceId);
      const { active } = syncMobileDeviceSnapshot();
      if (!active?.origin) {
        setActiveOrigin("");
        activeOriginRef.current = "";
        openNativeConnectScreen("all_removed");
        return;
      }
      if (active.deviceId !== activeMobileDevice?.deviceId) {
        await switchMobileDevice(active.deviceId);
      }
    },
    [activeMobileDevice?.deviceId, isAndroidShell, switchMobileDevice, syncMobileDeviceSnapshot]
  );

  const openNativePairing = useCallback((reason = "user_open") => {
    openNativeConnectScreen(reason);
  }, []);

  const triggerNativeQrScan = useCallback(() => {
    startNativeQrScan();
  }, []);

  const loadSessionDetail = useCallback(
    async (sessionId: string, opts?: { force?: boolean }) => {
      if (!sessionId || sessionId.startsWith("__bot_draft__:") || sessionId.startsWith("__draft__:")) {
        const meta = draftMetaRef.current[sessionId];
        if (meta && sessionId.startsWith("__draft__:")) {
          setActiveSessionDetail({
            id: sessionId,
            engine: meta.engine,
            cwd: meta.cwd,
            timeline: [],
            canReply: true,
          } as unknown as SessionDetail);
        } else {
          setActiveSessionDetail(null);
        }
        setActiveDetailLoading(false);
        return;
      }
      detailAbortRef.current?.abort();
      const ctrl = new AbortController();
      detailAbortRef.current = ctrl;
      if (!opts?.force) {
        setActiveDetailLoading(true);
      }
      try {
        const res = await api.requestJson<Record<string, unknown>>(
          `/api/ui/sessions?detail=${encodeURIComponent(sessionId)}`,
          { signal: ctrl.signal }
        );
        if (ctrl.signal.aborted) return;
        if (res.ok && res.data) {
          const payload = res.data;
          const nested =
            payload.session && typeof payload.session === "object"
              ? (payload.session as Record<string, unknown>)
              : payload;
          const rawTimeline = Array.isArray(payload.timeline)
            ? payload.timeline
            : Array.isArray(nested.timeline)
              ? nested.timeline
              : [];
          const detail = {
            ...nested,
            timeline: rawTimeline,
            id: String(nested.id || payload.id || sessionId),
            engine: String(nested.engine || payload.engine || ""),
          } as SessionDetail;
          setActiveSessionDetail(detail);
          setOpenTabs((prev) =>
            prev.map((tab) =>
              tab.sessionId === sessionId
                ? {
                    ...tab,
                    title: detail.title || detail.originalTitle || tab.title,
                    engine: detail.engine || tab.engine,
                  }
                : tab
            )
          );
          setOptimisticTurns((prev) => {
            if (prev.length === 0) return prev;
            const tl = rawTimeline as TimelineTurn[];
            return prev.filter((opt) => {
              if (!opt.clientMsgId) return false;
              return !tl.some((turn) => turn.clientMsgId === opt.clientMsgId);
            });
          });
        }
      } catch (err) {
        if ((err as Error)?.name === "AbortError") return;
      } finally {
        if (!ctrl.signal.aborted) {
          setActiveDetailLoading(false);
        }
      }
    },
    [api, isAndroidShell]
  );

  useEffect(() => {
    if (isAndroidShell && !activeOrigin) {
      setLoading(false);
      openNativeConnectScreen("initial_pair");
      return;
    }
    if (skipNextOriginEffectForRef.current && skipNextOriginEffectForRef.current === activeOrigin) {
      skipNextOriginEffectForRef.current = "";
    } else {
      void refreshBootstrap();
    }
    void refreshQuota();
    void refreshSkills();
    void refreshPeers();
    void testRtt();
  }, [activeOrigin, isAndroidShell, refreshBootstrap, refreshQuota, refreshSkills, refreshPeers, testRtt]);

  useEffect(() => {
    if (activeSessionId) {
      void loadSessionDetail(activeSessionId);
    } else {
      setActiveSessionDetail(null);
    }
  }, [activeSessionId, loadSessionDetail]);

  // Live WebSocket / SSE transport (never uses window.location.origin in Android shell; never torn down on token renewal)
  useEffect(() => {
    if (authRequired) return;
    if (isAndroidShell && !activeOrigin) return;
    const streamOrigin = isAndroidShell ? activeOrigin : window.location.origin;
    if (!streamOrigin) return;

    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleBootstrapRefresh = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void refreshBootstrap();
      }, 320);
    };

    const transport = new LmcpLiveTransport({
      origin: streamOrigin,
      bearerToken: isAndroidShell ? activeMobileDeviceRef.current?.token || "" : undefined,
      wsFactory: (url, protocols) =>
        new WebSocket(url, protocols) as unknown as import("@localmcp/client-core").WebSocketLike,
      sseFactory: (url) =>
        new EventSource(url) as unknown as import("@localmcp/client-core").EventSourceLike,
      ticketProvider: async () => {
        const res = await api.requestJson<{ ticket?: string }>("/api/ui/ws-ticket", {
          method: "POST",
        });
        return res.ok && res.data?.ticket ? String(res.data.ticket) : "";
      },
      onTokenRenewed: handleTokenRenewedInPlace,
      onRttMs: (ms) => setRttMs(ms),
      onModeChange: (mode) => {
        setTransportMode(mode);
        if (mode === "ws" || mode === "sse") setConnected(true);
      },
      onEvent: (evt: LiveServerEvent) => {
        const type = String((evt as Record<string, unknown>)?.type || "");
        if (type === "session_delta") {
          const payload = (evt as Record<string, unknown>).payload || evt;
          const sid = String((payload as Record<string, unknown>).sessionId || "");
          if (sid && sid === activeSessionIdRef.current) {
            setActiveSessionDetail((prev) => {
              if (!prev) return prev;
              const next = applySessionDeltaPure(prev, payload as Parameters<typeof applySessionDeltaPure>[1]);
              if (next.needsFullCatchup) {
                void loadSessionDetail(sid, { force: true });
                return prev;
              }
              return next.detail || prev;
            });
          } else {
            scheduleBootstrapRefresh();
          }
          return;
        }
        if (
          type === "sessions_changed" ||
          type === "bots_changed" ||
          type === "questions_changed" ||
          type === "permissions_changed" ||
          type === "rooms_changed"
        ) {
          scheduleBootstrapRefresh();
          if (activeSessionIdRef.current && type !== "bots_changed") {
            void loadSessionDetail(activeSessionIdRef.current, { force: true });
          }
        }
      },
      onAuthRevoked: () => {
        setAuthRequired(true);
      },
    });
    transportRef.current = transport;
    transport.start({
      sessionId:
        activeSessionIdRef.current && !activeSessionIdRef.current.startsWith("__")
          ? activeSessionIdRef.current
          : undefined,
    });
    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      transportRef.current = null;
      transport.stop();
    };
  }, [activeOrigin, api, authRequired, handleTokenRenewedInPlace, isAndroidShell, loadSessionDetail, refreshBootstrap]);

  useEffect(() => {
    const clean = activeSessionId && !activeSessionId.startsWith("__") ? activeSessionId : undefined;
    transportRef.current?.updateSubscription({ sessionId: clean });
  }, [activeSessionId]);

  const selectSession = useCallback(
    (sessionId: string, opts?: { openMobile?: boolean; botId?: string }) => {
      const cleanId = String(sessionId || "").trim();
      if (!cleanId) return;
      setActiveNav("messages");
      setActiveSessionId(cleanId);
      setOptimisticTurns([]);
      if (opts?.openMobile !== false && viewport.isMobile) {
        setMobileChatOpen(true);
      }
      setOpenTabs((prev) => {
        if (prev.some((tab) => tab.sessionId === cleanId)) return prev;
        const found = sessions.find((s) => (s.compositeId || s.id) === cleanId);
        const bot = opts?.botId ? bots.find((b) => b.botId === opts.botId) : undefined;
        const nextTab: OpenSessionTab = {
          sessionId: cleanId,
          title: found?.title || found?.originalTitle || bot?.name || "",
          engine: found?.engine || String(bot?.defaultEngine || ""),
          botId: opts?.botId,
        };
        return [...prev.slice(-7), nextTab];
      });
    },
    [bots, sessions, setActiveNav, viewport.isMobile]
  );

  // Android Native Lifecycle, Network & Global Route/QR/Share/Update Hooks
  const applyRouteObject = useCallback(
    (route: NativePendingRoute | null) => {
      if (!route) return;
      if (isAndroidShell && route.deviceId) {
        const list = listMobileDevices();
        const matchedPaired = list.find((d) => d.deviceId === route.deviceId);
        if (matchedPaired && matchedPaired.deviceId !== activeMobileDeviceRef.current?.deviceId) {
          void switchMobileDevice(matchedPaired.deviceId, route.origin || undefined);
        } else if (!matchedPaired) {
          setTargetDeviceId(route.deviceId);
        }
      }
      if (route.sessionId) {
        const sid =
          route.engine && !route.sessionId.includes(":")
            ? `${route.engine}:${route.sessionId}`
            : route.sessionId;
        selectSession(sid, { openMobile: true });
      }
    },
    [isAndroidShell, selectSession, setTargetDeviceId, switchMobileDevice]
  );

  const handleNativeQrOrDeepLink = useCallback(
    async (rawInput: string) => {
      const clean = String(rawInput || "").trim();
      if (!clean) return;
      const parsed = parsePairInput(clean);
      if (parsed.origin && parsed.secretOrToken) {
        try {
          const tempClient = new LmcpApiClient({
            baseOrigin: parsed.origin,
            clientName: "mobile-android",
            timeoutMs: 12_000,
            fetchImpl: (input, init) =>
              window.fetch(input, { ...init, credentials: "omit", redirect: "error" }),
          });
          const loginRes = await tempClient.requestJson<{
            ok?: boolean;
            token?: string;
            serverName?: string;
            hostDeviceId?: string;
          }>("/api/ui/login", {
            method: "POST",
            body: JSON.stringify({ key: parsed.secretOrToken }),
          });
          if (loginRes.ok && loginRes.data?.token) {
            const devId =
              parsed.deviceId ||
              loginRes.data.hostDeviceId ||
              `dev_${new URL(parsed.origin).hostname.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
            saveAndConnectMobileDevice({
              deviceId: devId,
              alias: loginRes.data.serverName || new URL(parsed.origin).host || devId,
              origin: parsed.origin,
              lastWorkingOrigin: parsed.origin,
              publicUrl: parsed.origin.startsWith("https://") ? parsed.origin : "",
              lanCandidates: parsed.origin.startsWith("http://") ? [parsed.origin] : [],
              token: loginRes.data.token,
            });
            await switchMobileDevice(devId, parsed.origin);
            if (parsed.sessionId) {
              const sid =
                parsed.engine && !parsed.sessionId.includes(":")
                  ? `${parsed.engine}:${parsed.sessionId}`
                  : parsed.sessionId;
              selectSession(sid, { openMobile: true });
            }
            return;
          }
        } catch {}
      }
      if (parsed.origin) {
        const existing = listMobileDevices().find(
          (d) =>
            d.deviceId === parsed.deviceId ||
            resolveEndpointCandidates(d).some((c) => c.toLowerCase() === parsed.origin!.toLowerCase())
        );
        if (existing) {
          await switchMobileDevice(existing.deviceId, parsed.origin);
          if (parsed.sessionId) {
            const sid =
              parsed.engine && !parsed.sessionId.includes(":")
                ? `${parsed.engine}:${parsed.sessionId}`
                : parsed.sessionId;
            selectSession(sid, { openMobile: true });
          }
          return;
        }
      }
      if (clean.startsWith("localmcp://") || parsed.origin) {
        if (parsed.origin || parsed.sessionId) {
          try {
            window.mcpMobile?.setPendingRouteJson?.(
              JSON.stringify({
                origin: parsed.origin || "",
                deviceId: parsed.deviceId || "",
                engine: parsed.engine || "",
                sessionId: parsed.sessionId || "",
              })
            );
          } catch {}
        }
        openNativeConnectScreen("qr_pair");
      }
    },
    [ selectSession, switchMobileDevice ]
  );

  useEffect(() => {
    const onAppResume = () => {
      if (isAndroidShell) {
        const prevDeviceId = activeMobileDeviceRef.current?.deviceId;
        const { active } = syncMobileDeviceSnapshot();
        if (active && active.deviceId !== prevDeviceId) {
          void switchMobileDevice(active.deviceId);
          return;
        }
      }
      void refreshBootstrap();
      if (activeSessionIdRef.current) {
        void loadSessionDetail(activeSessionIdRef.current, { force: true });
      }
      void testRtt();
    };

    const onNetworkChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ online?: boolean }>).detail;
      if (detail && detail.online === false) {
        setConnected(false);
        return;
      }
      void refreshBootstrap();
      void testRtt();
    };

    const openSessionHandler = (rawSid: string) => {
      const cleanSid = String(rawSid || "").trim();
      if (cleanSid) selectSession(cleanSid, { openMobile: true });
    };

    const applyPendingRouteHandler = (rawRouteJson?: string) => {
      const route = rawRouteJson ? parseNativeRoutePayload(rawRouteJson) : consumeNativeRoute();
      applyRouteObject(route);
    };

    const onQrScanned = (raw: string) => {
      void handleNativeQrOrDeepLink(raw);
    };

    const onNativeShareReady = () => {
      window.dispatchEvent(new CustomEvent("localmcp:native-share"));
    };

    const onAppUpdateState = (stateJson: string) => {
      window.dispatchEvent(new CustomEvent("localmcp:app-update-state", { detail: stateJson }));
    };

    window.addEventListener("localmcp:app-resume", onAppResume);
    window.addEventListener("localmcp:network-changed", onNetworkChanged);
    window.__lmcpOpenSession = openSessionHandler;
    window.__lmcpOpenSessionById = openSessionHandler;
    window.__lmcpApplyPendingRoute = applyPendingRouteHandler;
    window.__lmcpOpenRemoteChatUrl = applyPendingRouteHandler;
    window.__lmcpOnQrScanned = onQrScanned;
    window.__lmcpOnDeepLink = onQrScanned;
    window.__lmcpOnNativeShareReady = onNativeShareReady;
    window.__lmcpOnAppUpdateState = onAppUpdateState;

    if (!initialRouteConsumedRef.current) {
      initialRouteConsumedRef.current = true;
      if (window.__lmcpPendingSessionId) {
        const pendingSid = window.__lmcpPendingSessionId;
        window.__lmcpPendingSessionId = "";
        openSessionHandler(pendingSid);
      }
      const initialRoute = consumeNativeRoute();
      if (initialRoute) {
        applyRouteObject(initialRoute);
        try {
          window.history.replaceState(null, "", "/remote/chat");
        } catch {}
      }
      if (window.__lmcpPendingNativeShare) {
        window.__lmcpPendingNativeShare = false;
        onNativeShareReady();
      }
    }

    return () => {
      window.removeEventListener("localmcp:app-resume", onAppResume);
      window.removeEventListener("localmcp:network-changed", onNetworkChanged);
    };
  }, [
    applyRouteObject,
    handleNativeQrOrDeepLink,
    isAndroidShell,
    loadSessionDetail,
    refreshBootstrap,
    selectSession,
    switchMobileDevice,
    syncMobileDeviceSnapshot,
    testRtt,
  ]);

  const closeSessionTab = useCallback((sessionId: string) => {
    setOpenTabs((prev) => {
      const next = prev.filter((t) => t.sessionId !== sessionId);
      if (activeSessionIdRef.current === sessionId) {
        const fallback = next[next.length - 1]?.sessionId || "";
        setActiveSessionId(fallback);
        if (!fallback) setMobileChatOpen(false);
      }
      return next;
    });
  }, []);

  const reloadActiveSession = useCallback(
    async (opts?: { force?: boolean }) => {
      if (activeSessionIdRef.current) {
        await loadSessionDetail(activeSessionIdRef.current, opts);
      }
    },
    [loadSessionDetail]
  );

  const activeTimeline = useMemo<TimelineTurn[]>(() => {
    if (!activeSessionDetail) return [];
    const base = Array.isArray(activeSessionDetail.timeline) ? activeSessionDetail.timeline : [];
    if (optimisticTurns.length === 0) return [...base];
    return [
      ...reconcileOptimisticTimeline({ ...activeSessionDetail, timeline: base }, optimisticTurns).detail.timeline,
    ];
  }, [activeSessionDetail, optimisticTurns]);

  const openFileInWorkbench = useCallback(
    async (filePath: string, opts?: { line?: number; previewMode?: "source" | "preview" | "edit" }) => {
      const cleanPath = String(filePath || "").trim();
      if (!cleanPath) return;
      setWorkbenchOpen(true);
      setWorkbenchKind("editor");
      setActiveFilePath(cleanPath);
      const fileName = cleanPath.split(/[\\/]/).pop() || cleanPath;
      const ext = fileName.includes(".") ? fileName.split(".").pop()?.toLowerCase() || "" : "";
      const isImage = ["png", "jpg", "jpeg", "webp", "gif", "svg"].includes(ext);

      setOpenFiles((prev) => {
        const exists = prev.find((f) => f.path === cleanPath);
        if (exists) {
          return prev.map((f) =>
            f.path === cleanPath
              ? {
                  ...f,
                  highlightLine: opts?.line ?? f.highlightLine,
                  previewMode: opts?.previewMode ?? f.previewMode,
                  loading: f.content ? false : true,
                }
              : f
          );
        }
        return [
          ...prev.slice(-7),
          {
            path: cleanPath,
            name: fileName,
            content: "",
            loading: true,
            error: "",
            language: ext || "text",
            highlightLine: opts?.line,
            startLine: 1,
            endLine: 0,
            totalLines: 0,
            isImage,
            previewMode:
              opts?.previewMode || (ext === "md" || ext === "svg" || ext === "csv" ? "preview" : "source"),
          },
        ];
      });

      fileAbortRef.current?.abort();
      const ctrl = new AbortController();
      fileAbortRef.current = ctrl;
      try {
        const cwd = activeSessionDetail?.cwd || bootstrap?.allowedRoots?.[0] || "";
        const params = new URLSearchParams({ path: cleanPath, windowed: "1" });
        if (cwd) params.set("cwd", cwd);
        if (opts?.line && opts.line > 0) params.set("line", String(opts.line));
        const res = await api.requestJson<Record<string, unknown>>(
          `/api/ui/workspace/file?${params.toString()}`,
          { signal: ctrl.signal }
        );
        if (ctrl.signal.aborted) return;
        if (res.ok && res.data) {
          const d = res.data;
          setOpenFiles((prev) =>
            prev.map((f) =>
              f.path === cleanPath
                ? {
                    ...f,
                    loading: false,
                    error: "",
                    absPath: d.path ? String(d.path) : f.absPath,
                    content: String(d.content ?? d.text ?? ""),
                    startLine: Number(d.startLine || 1),
                    endLine: Number(d.endLine || 0),
                    totalLines: Number(d.totalLines || 0),
                    truncated: Boolean(d.truncated),
                    isBinary: Boolean(d.isBinary),
                    isImage: Boolean(d.isImage || f.isImage),
                    imageUrl: d.previewUrl
                      ? String(d.previewUrl)
                      : d.rawUrl
                        ? String(d.rawUrl)
                        : f.imageUrl,
                  }
                : f
            )
          );
        } else {
          setOpenFiles((prev) =>
            prev.map((f) =>
              f.path === cleanPath
                ? { ...f, loading: false, error: res.error || copy.workbench.fileOpenFailed }
                : f
            )
          );
        }
      } catch (err) {
        if ((err as Error)?.name === "AbortError") return;
        setOpenFiles((prev) =>
          prev.map((f) =>
            f.path === cleanPath ? { ...f, loading: false, error: copy.workbench.fileOpenFailed } : f
          )
        );
      }
    },
    [activeSessionDetail?.cwd, api, bootstrap?.allowedRoots, copy.workbench.fileOpenFailed]
  );

  const closeFileTab = useCallback((filePath: string) => {
    setOpenFiles((prev) => {
      const next = prev.filter((f) => f.path !== filePath);
      setActiveFilePath((curr) => (curr === filePath ? next[next.length - 1]?.path || "" : curr));
      return next;
    });
  }, []);

  const updateFileTab = useCallback((filePath: string, patch: Partial<OpenFileTab>) => {
    setOpenFiles((prev) => prev.map((f) => (f.path === filePath ? { ...f, ...patch } : f)));
  }, []);

  const appendQuoteToComposer = useCallback(
    (quoted: string) => {
      const clean = String(quoted || "").trim();
      if (!clean) return;
      const formatted = clean
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      setComposerDraft((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${formatted}\n` : `${formatted}\n`));
      pushToast(copy.workbench.quotedToast, "success");
    },
    [copy.workbench.quotedToast, pushToast]
  );

  const openEnvSecretModal = useCallback((prefill?: { key?: string; value?: string }) => {
    setEnvSecretPrefillKey(prefill?.key || "");
    setEnvSecretPrefillValue(prefill?.value || "");
    setEnvSecretModalOpen(true);
  }, []);

  const closeEnvSecretModal = useCallback(() => {
    setEnvSecretModalOpen(false);
    setEnvSecretPrefillKey("");
    setEnvSecretPrefillValue("");
  }, []);

  const sendMessage = useCallback(
    async (
      text: string,
      opts?: {
        attachments?: Array<{ id?: string; name: string; path?: string; kind?: string; size?: number; mime?: string }>;
        skills?: string[];
        mode?: string;
        model?: string;
        effort?: string;
      }
    ): Promise<boolean> => {
      const sid = activeSessionIdRef.current;
      const clean = String(text || "").trim();
      if (!sid || (!clean && (!opts?.attachments || opts.attachments.length === 0))) return false;
      const clientMsgId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const optTurn: OptimisticTurn = {
        id: clientMsgId,
        clientMsgId,
        text: clean,
        createdAtMs: Date.now(),
        status: "sending",
        hasAttachments: Boolean(opts?.attachments?.length),
        attachments: opts?.attachments,
      };
      setOptimisticTurns((prev) => [...prev, optTurn]);

      if (sid.startsWith("__bot_draft__:")) {
        const botId = sid.slice("__bot_draft__:".length);
        const bot = bots.find((b) => b.botId === botId);
        const res = await api.requestJson<{ ok?: boolean; runtime?: { engine?: string; sessionId?: string } }>(
          `/api/ui/bots/${encodeURIComponent(botId)}/session`,
          {
            method: "POST",
            body: JSON.stringify({
              content: clean,
              deliveryId: clientMsgId,
              cwd: bot?.defaultCwd || bootstrap?.allowedRoots?.[0] || "",
            }),
          }
        );
        if (res.ok) {
          setOptimisticTurns((prev) =>
            prev.map((t) => (t.id === clientMsgId ? { ...t, status: "confirmed" } : t))
          );
          const createdKey =
            res.data?.runtime?.engine && res.data?.runtime?.sessionId
              ? `${res.data.runtime.engine}:${res.data.runtime.sessionId}`
              : "";
          await refreshBootstrap();
          if (createdKey) {
            setOpenTabs((prev) =>
              prev.map((tab) => (tab.sessionId === sid ? { ...tab, sessionId: createdKey } : tab))
            );
            setActiveSessionId(createdKey);
          }
          return true;
        }
        setOptimisticTurns((prev) =>
          prev.map((t) =>
            t.id === clientMsgId ? { ...t, status: "failed", errorMessage: res.error } : t
          )
        );
        pushToast(copy.session.sendFailed, "error");
        return false;
      }

      if (sid.startsWith("__draft__:")) {
        const meta = draftMetaRef.current[sid];
        const res = await api.requestJson<{
          session?: SessionSummary;
          sessionKey?: string;
          id?: string;
          sessionId?: string;
          task?: { sessionKey?: string; engine?: string; sessionId?: string };
        }>("/api/ui/sessions/create", {
          method: "POST",
          body: JSON.stringify({
            engine: meta?.engine || "codex",
            cwd: meta?.cwd || bootstrap?.allowedRoots?.[0] || "",
            prompt: clean,
            model: opts?.model || meta?.model || undefined,
            effort: opts?.effort || meta?.effort || undefined,
            mode: opts?.mode || undefined,
            attachments: opts?.attachments || [],
            skills: opts?.skills || [],
            clientMsgId,
          }),
        });
        if (res.ok && res.data) {
          const newId = String(
            res.data.session?.compositeId ||
              res.data.session?.id ||
              res.data.sessionKey ||
              res.data.task?.sessionKey ||
              (res.data.task?.engine && res.data.task?.sessionId
                ? `${res.data.task.engine}:${res.data.task.sessionId}`
                : "") ||
              res.data.sessionId ||
              res.data.id ||
              ""
          );
          delete draftMetaRef.current[sid];
          setOptimisticTurns((prev) =>
            prev.map((t) => (t.id === clientMsgId ? { ...t, status: "confirmed" } : t))
          );
          await refreshBootstrap();
          if (newId) {
            setOpenTabs((prev) =>
              prev.map((tab) => (tab.sessionId === sid ? { ...tab, sessionId: newId } : tab))
            );
            setActiveSessionId(newId);
            void loadSessionDetail(newId, { force: true });
          }
          return true;
        }
        setOptimisticTurns((prev) =>
          prev.map((t) =>
            t.id === clientMsgId ? { ...t, status: "failed", errorMessage: res.error } : t
          )
        );
        pushToast(copy.session.createFailed, "error");
        return false;
      }

      const res = await api.requestJson("/api/ui/sessions/send", {
        method: "POST",
        body: JSON.stringify({
          id: sid,
          sessionId: sid,
          prompt: clean,
          clientMsgId,
          attachments: opts?.attachments || [],
          skills: opts?.skills || [],
          mode: opts?.mode || undefined,
          model: opts?.model || undefined,
          effort: opts?.effort || undefined,
        }),
      });
      if (res.ok) {
        setOptimisticTurns((prev) =>
          prev.map((t) => (t.id === clientMsgId ? { ...t, status: "confirmed" } : t))
        );
        void loadSessionDetail(sid, { force: true });
        void refreshBootstrap();
        return true;
      }
      setOptimisticTurns((prev) =>
        prev.map((t) =>
          t.id === clientMsgId ? { ...t, status: "failed", errorMessage: res.error } : t
        )
      );
      pushToast(copy.session.sendFailed, "error");
      return false;
    },
    [
      api,
      bootstrap?.allowedRoots,
      bots,
      copy.session.createFailed,
      copy.session.sendFailed,
      loadSessionDetail,
      pushToast,
      refreshBootstrap,
    ]
  );

  const stopActiveSession = useCallback(async (): Promise<boolean> => {
    const sid = activeSessionIdRef.current;
    if (!sid) return false;
    const res = await api.requestJson("/api/ui/sessions/stop", {
      method: "POST",
      body: JSON.stringify({ id: sid, sessionId: sid }),
    });
    if (res.ok) {
      pushToast(copy.session.stoppedToast, "info");
      void loadSessionDetail(sid, { force: true });
      return true;
    }
    pushToast(copy.session.stopFailed, "error");
    return false;
  }, [api, copy.session.stopFailed, copy.session.stoppedToast, loadSessionDetail, pushToast]);

  const answerQuestion = useCallback(
    async (
      questionId: string,
      answer: { selectedOptions: string[]; freeText: string } | string,
      sessionId?: string
    ): Promise<boolean> => {
      const targetSid = sessionId || activeSessionIdRef.current;
      const bodyPayload =
        typeof answer === "string"
          ? { selectedOptions: [], freeText: answer }
          : {
              selectedOptions: Array.isArray(answer?.selectedOptions) ? answer.selectedOptions : [],
              freeText: String(answer?.freeText || ""),
            };
      const res = await api.requestJson(`/api/ui/questions/${encodeURIComponent(questionId)}/answer`, {
        method: "POST",
        body: JSON.stringify(bodyPayload),
      });
      if (res.ok) {
        setPendingQuestions((prev) => prev.filter((q) => q.id !== questionId));
        if (targetSid) void loadSessionDetail(targetSid, { force: true });
        void refreshBootstrap();
        return true;
      }
      pushToast(copy.session.verifyResultFailed, "error");
      return false;
    },
    [api, copy.session.verifyResultFailed, loadSessionDetail, pushToast, refreshBootstrap]
  );

  const respondPermission = useCallback(
    async (decision: string, payload: Record<string, unknown> = {}): Promise<boolean> => {
      const sid = String(payload.id || payload.sessionId || activeSessionIdRef.current || "");
      const isDeny = decision === "deny";
      const reqBody: Record<string, unknown> = {
        id: sid,
        taskId: String(payload.taskId || ""),
        requestId: String(payload.requestId || payload.permissionId || ""),
        optionId: String(payload.optionId || decision || ""),
        allow: typeof payload.allow === "boolean" ? payload.allow : !isDeny,
        cancelled: typeof payload.cancelled === "boolean" ? payload.cancelled : isDeny,
        interactionType: String(payload.interactionType || ""),
        trajectoryId: String(payload.trajectoryId || ""),
        stepIndex: payload.stepIndex !== undefined ? Number(payload.stepIndex) : undefined,
        scope: String(
          payload.scope ?? (decision === "allow_conversation" ? "session" : decision === "deny" ? "" : "once")
        ),
        userDenyInstruction: String(payload.userDenyInstruction || ""),
        absolutePathUri: String(payload.absolutePathUri || ""),
        proposedCommandLine: String(payload.proposedCommandLine || ""),
        responses: Array.isArray(payload.responses) ? payload.responses : null,
      };
      const res = await api.requestJson("/api/ui/sessions/permission", {
        method: "POST",
        body: JSON.stringify(reqBody),
      });
      if (res.ok) {
        if (sid) void loadSessionDetail(sid, { force: true });
        void refreshBootstrap();
        return true;
      }
      pushToast(copy.session.permissionFailed, "error");
      return false;
    },
    [api, copy.session.permissionFailed, loadSessionDetail, pushToast, refreshBootstrap]
  );

  const createNewSession = useCallback(
    async (payload: {
      engine: string;
      cwd?: string;
      prompt?: string;
      model?: string;
      effort?: string;
      botId?: string;
    }): Promise<string | null> => {
      const cleanPrompt = String(payload.prompt || "").trim();
      if (!cleanPrompt) {
        const draftId = `__draft__:${payload.engine}:${Date.now()}`;
        draftMetaRef.current[draftId] = {
          engine: payload.engine,
          cwd: payload.cwd,
          model: payload.model,
          effort: payload.effort,
          botId: payload.botId,
        };
        setActiveNav("messages");
        setActiveSessionId(draftId);
        setActiveSessionDetail({
          id: draftId,
          engine: payload.engine,
          cwd: payload.cwd,
          timeline: [],
          canReply: true,
        } as unknown as SessionDetail);
        setOpenTabs((prev) => [
          ...prev.slice(-7),
          {
            sessionId: draftId,
            title: copy.session.untitled,
            engine: payload.engine,
            botId: payload.botId,
          },
        ]);
        if (viewport.isMobile) setMobileChatOpen(true);
        return draftId;
      }
      const res = await api.requestJson<{
        session?: SessionSummary;
        sessionKey?: string;
        id?: string;
        sessionId?: string;
        task?: { sessionKey?: string; engine?: string; sessionId?: string };
      }>("/api/ui/sessions/create", {
        method: "POST",
        body: JSON.stringify({
          engine: payload.engine,
          cwd: payload.cwd,
          prompt: cleanPrompt,
          model: payload.model,
          effort: payload.effort,
        }),
      });
      if (res.ok && res.data) {
        const newId = String(
          res.data.session?.compositeId ||
            res.data.session?.id ||
            res.data.sessionKey ||
            res.data.task?.sessionKey ||
            (res.data.task?.engine && res.data.task?.sessionId
              ? `${res.data.task.engine}:${res.data.task.sessionId}`
              : "") ||
            res.data.sessionId ||
            res.data.id ||
            ""
        );
        await refreshBootstrap();
        if (newId) {
          selectSession(newId, { openMobile: true, botId: payload.botId });
          return newId;
        }
      }
      pushToast(copy.session.createFailed, "error");
      return null;
    },
    [
      api,
      copy.session.createFailed,
      copy.session.untitled,
      pushToast,
      refreshBootstrap,
      selectSession,
      setActiveNav,
      viewport.isMobile,
    ]
  );

  const value = useMemo<AppContextValue>(
    () => ({
      api,
      viewport,
      theme,
      resolvedDark,
      setTheme,
      toggleTheme,
      isAndroidShell,
      pairedMobileDevices,
      activeMobileDevice,
      switchMobileDevice,
      removePairedMobileDevice,
      openNativePairing,
      triggerNativeQrScan,
      activeNav,
      setActiveNav,
      mobileChatOpen,
      setMobileChatOpen,
      settingsSubpageOpen,
      setSettingsSubpageOpen,
      loading,
      connected,
      transportMode,
      rttMs,
      authRequired,
      loginWithKey,
      bootstrap,
      sessions,
      bots,
      botFolders,
      rooms,
      sharedBotContacts,
      engines,
      devices,
      pendingQuestions,
      capabilities,
      skillsCatalog,
      quota,
      quotaLoading,
      refreshBootstrap,
      refreshQuota,
      refreshSkills,
      refreshPeers,
      testRtt,
      openTabs,
      activeSessionId,
      activeSessionDetail,
      activeDetailLoading,
      activeTimeline,
      optimisticTurns,
      selectSession,
      closeSessionTab,
      reloadActiveSession,
      targetDeviceId,
      setTargetDeviceId,
      workbenchOpen,
      workbenchMaximized,
      workbenchKind,
      openFiles,
      activeFilePath,
      browserUrl,
      setWorkbenchOpen,
      setWorkbenchMaximized,
      setWorkbenchKind,
      setBrowserUrl,
      openFileInWorkbench,
      closeFileTab,
      setActiveFilePath,
      updateFileTab,
      composerDraft,
      setComposerDraft,
      appendQuoteToComposer,
      envSecretModalOpen,
      envSecretPrefillKey,
      envSecretPrefillValue,
      openEnvSecretModal,
      closeEnvSecretModal,
      sendMessage,
      stopActiveSession,
      answerQuestion,
      respondPermission,
      createNewSession,
      toasts,
      pushToast,
    }),
    [
      api,
      viewport,
      theme,
      resolvedDark,
      setTheme,
      toggleTheme,
      isAndroidShell,
      pairedMobileDevices,
      activeMobileDevice,
      switchMobileDevice,
      removePairedMobileDevice,
      openNativePairing,
      triggerNativeQrScan,
      activeNav,
      setActiveNav,
      mobileChatOpen,
      settingsSubpageOpen,
      loading,
      connected,
      transportMode,
      rttMs,
      authRequired,
      loginWithKey,
      bootstrap,
      sessions,
      bots,
      botFolders,
      rooms,
      sharedBotContacts,
      engines,
      devices,
      pendingQuestions,
      capabilities,
      skillsCatalog,
      quota,
      quotaLoading,
      refreshBootstrap,
      refreshQuota,
      refreshSkills,
      refreshPeers,
      testRtt,
      openTabs,
      activeSessionId,
      activeSessionDetail,
      activeDetailLoading,
      activeTimeline,
      optimisticTurns,
      selectSession,
      closeSessionTab,
      reloadActiveSession,
      targetDeviceId,
      setTargetDeviceId,
      workbenchOpen,
      workbenchMaximized,
      workbenchKind,
      openFiles,
      activeFilePath,
      browserUrl,
      openFileInWorkbench,
      closeFileTab,
      updateFileTab,
      composerDraft,
      appendQuoteToComposer,
      envSecretModalOpen,
      envSecretPrefillKey,
      envSecretPrefillValue,
      openEnvSecretModal,
      closeEnvSecretModal,
      sendMessage,
      stopActiveSession,
      answerQuestion,
      respondPermission,
      createNewSession,
      toasts,
      pushToast,
    ]
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useOptionalApp(): AppContextValue | null {
  return useContext(AppContext);
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used inside AppProvider");
  return ctx;
}
