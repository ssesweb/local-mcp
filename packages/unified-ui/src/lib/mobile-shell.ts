import { useEffect, useRef } from "react";
import {
  normalizeEndpointOrigin,
  parseDevicesJsonArray,
  type DeviceRecord,
} from "@localmcp/client-core";

export const EMBEDDED_ANDROID_HOST = "appassets.androidplatform.net";

export interface McpMobileBridge {
  getPlatform?: () => string;
  getAppVersion?: () => string;
  getAppVersionCode?: () => number;
  getUpdateChannel?: () => string;
  setUpdateChannel?: (channel: string) => string;
  getAppUpdateStateJson?: () => string;
  checkForAppUpdate?: (manual: boolean) => void;
  startAppUpdate?: () => void;
  dismissAppUpdate?: () => void;
  getApiBaseUrl?: () => string;
  getAuthToken?: () => string;
  listDevicesJson?: () => string;
  getActiveDeviceJson?: () => string;
  saveAndConnectDevice?: (recordJson: string) => boolean;
  upsertStandbyDevice?: (recordJson: string) => boolean;
  selectDevice?: (deviceId: string, preferredOrigin: string) => boolean;
  removeDevice?: (deviceId: string) => boolean;
  onTokenRenewed?: (renewedToken: string, expiresAt: number) => boolean;
  onTokenRenewedForDevice?: (deviceId: string, renewedToken: string, expiresAt: number) => boolean;
  updateDeviceEndpoints?: (
    deviceId: string,
    publicEndpointsJson: string,
    lanCandidatesJson: string,
    lastWorkingOrigin: string
  ) => boolean;
  openConnectScreen?: (reason: string) => void;
  startQrScan?: () => void;
  consumePendingDeepLink?: () => string;
  consumePendingRouteJson?: () => string;
  peekPendingRouteJson?: () => string;
  setPendingRouteJson?: (routeJson: string) => void;
  consumePendingNativeShareJson?: () => string;
  releaseNativeShareBatch?: (batchId: string) => void;
  downloadUrl?: (url: string, fileName: string, mimeType: string) => boolean;
  saveBase64Download?: (base64Data: string, fileName: string, mimeType: string) => boolean;
  syncTheme?: (mode: string, isDark: boolean, bgHex: string) => void;
  hapticTick?: () => void;
  writeClipboardText?: (text: string) => boolean;
  getStandaloneNodeStatusJson?: () => string;
}

export interface MobilePairedDevice extends DeviceRecord {
  deviceId: string;
  alias: string;
  origin: string;
  publicUrl?: string;
  lanCandidates?: string[];
  token?: string;
  peerToken?: string;
  lastActiveAt?: number;
  lastWorkingOrigin?: string;
  publicEndpointsJson?: string;
}

export interface NativeShareFileItem {
  name: string;
  mimeType: string;
  size: number;
  shareUrl: string;
}

export interface NativeSharePayload {
  batchId: string;
  source?: string;
  files: NativeShareFileItem[];
  texts: string[];
  skippedLarge?: number;
  skippedCount?: number;
}

export interface NativePendingRoute {
  origin?: string;
  deviceId?: string;
  engine?: string;
  sessionId?: string;
  path?: string;
  url?: string;
}

export interface NativeUpdateState {
  status: string;
  channel?: string;
  buildChannel?: string;
  currentVersionName?: string;
  currentVersionCode?: number;
  latestVersionName?: string;
  latestVersionCode?: number;
  apkName?: string;
  sizeBytes?: number;
  downloadedBytes?: number;
  progress?: number;
  dismissed?: boolean;
  manual?: boolean;
  errorCode?: string;
  errorMessage?: string;
  releasePage?: string;
  summary?: string;
}

export interface StandaloneNodeStatus {
  running?: boolean;
  enabled?: boolean;
  paused?: boolean;
  deviceId?: string;
  deviceName?: string;
  port?: number;
  lanUrl?: string;
  mcpUrl?: string;
  tunnelMode?: string;
  permission?: string;
  lastError?: string;
  [key: string]: unknown;
}

declare global {
  interface Window {
    mcpMobile?: McpMobileBridge;
    __lmcpHandleNativeBack?: () => boolean;
    __lmcpOpenSession?: (sessionId: string) => void;
    __lmcpOpenSessionById?: (sessionId: string) => void;
    __lmcpPendingSessionId?: string;
    __lmcpApplyPendingRoute?: (routeJson?: string) => void;
    __lmcpOpenRemoteChatUrl?: (routeJson: string) => void;
    __lmcpPendingRemoteChatUrl?: string;
    __lmcpOnQrScanned?: (rawText: string) => void;
    __lmcpOnDeepLink?: (rawUri: string) => void;
    __lmcpOnNativeShareReady?: () => void;
    __lmcpPendingNativeShare?: boolean;
    __lmcpOnAppUpdateState?: (stateJson: string) => void;
    __lmcpOnBrandHomeTap?: () => void;
  }
}

export interface WindowShellCandidate {
  location?: { hostname?: string; pathname?: string; search?: string; assign?: (url: string) => void };
  mcpMobile?: McpMobileBridge | null;
}

function getBridge(win?: WindowShellCandidate | null): McpMobileBridge | null {
  const target = win ?? (typeof window !== "undefined" ? window : null);
  if (!target || !target.mcpMobile || typeof target.mcpMobile !== "object") return null;
  return target.mcpMobile;
}

export function isEmbeddedAndroidShell(win?: WindowShellCandidate | null): boolean {
  const target = win ?? (typeof window !== "undefined" ? window : null);
  if (!target) return false;
  const hostname = String(target.location?.hostname || "").trim().toLowerCase();
  return hostname === EMBEDDED_ANDROID_HOST && Boolean(target.mcpMobile && typeof target.mcpMobile === "object");
}

export function resolveEndpointCandidates(
  device:
    | {
        lastWorkingOrigin?: string | null;
        origin?: string | null;
        lanCandidates?: readonly string[] | null;
        publicUrl?: string | null;
      }
    | null
    | undefined
): string[] {
  if (!device) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string | null | undefined) => {
    const norm = normalizeEndpointOrigin(String(raw || ""));
    if (!norm) return;
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(norm);
  };
  push(device.lastWorkingOrigin);
  push(device.origin);
  if (Array.isArray(device.lanCandidates)) {
    for (const item of device.lanCandidates) {
      push(item);
    }
  }
  push(device.publicUrl);
  return out;
}

function toMobilePairedDevice(rec: DeviceRecord): MobilePairedDevice | null {
  const origin = normalizeEndpointOrigin(String(rec.origin || ""));
  const deviceId = String(rec.deviceId || rec.id || "").trim();
  if (!origin || !deviceId) return null;
  const lastWorking = rec.lastWorkingOrigin
    ? normalizeEndpointOrigin(String(rec.lastWorkingOrigin)) || undefined
    : undefined;
  const pub = rec.publicUrl ? normalizeEndpointOrigin(String(rec.publicUrl)) || "" : "";
  return {
    ...rec,
    deviceId,
    alias: String(rec.alias || rec.name || deviceId).trim() || deviceId,
    origin,
    publicUrl: pub,
    lanCandidates: Array.isArray(rec.lanCandidates)
      ? rec.lanCandidates
          .map((c) => normalizeEndpointOrigin(String(c || "")))
          .filter((x): x is string => Boolean(x))
      : [],
    token: String(rec.token || "").trim(),
    peerToken: String(rec.peerToken || "").trim(),
    ...(lastWorking ? { lastWorkingOrigin: lastWorking } : {}),
  };
}

export function readActiveMobileDevice(win?: WindowShellCandidate | null): MobilePairedDevice | null {
  const bridge = getBridge(win);
  if (!bridge?.getActiveDeviceJson) return null;
  try {
    const raw = String(bridge.getActiveDeviceJson() || "").trim();
    if (!raw) return null;
    const list = parseDevicesJsonArray(`[${raw}]`);
    return list[0] ? toMobilePairedDevice(list[0]) : null;
  } catch {
    return null;
  }
}

export function listMobileDevices(win?: WindowShellCandidate | null): MobilePairedDevice[] {
  const bridge = getBridge(win);
  if (!bridge?.listDevicesJson) return [];
  try {
    const raw = String(bridge.listDevicesJson() || "").trim();
    if (!raw) return [];
    return parseDevicesJsonArray(raw)
      .map(toMobilePairedDevice)
      .filter((x): x is MobilePairedDevice => x !== null);
  } catch {
    return [];
  }
}

export function selectMobileDevice(
  deviceId: string,
  preferredOrigin = "",
  win?: WindowShellCandidate | null
): boolean {
  const cleanId = String(deviceId || "").trim();
  if (!cleanId) return false;
  const bridge = getBridge(win);
  if (!bridge?.selectDevice) return false;
  const normOrigin = preferredOrigin ? normalizeEndpointOrigin(preferredOrigin) || "" : "";
  try {
    return Boolean(bridge.selectDevice(cleanId, normOrigin));
  } catch {
    return false;
  }
}

export function updateMobileDeviceWorkingOrigin(
  device: MobilePairedDevice,
  workingOrigin: string,
  win?: WindowShellCandidate | null
): boolean {
  const bridge = getBridge(win);
  if (!bridge?.updateDeviceEndpoints) return false;
  const norm = normalizeEndpointOrigin(workingOrigin);
  if (!norm) return false;
  try {
    return Boolean(
      bridge.updateDeviceEndpoints(
        device.deviceId,
        device.publicEndpointsJson || "",
        JSON.stringify(device.lanCandidates || []),
        norm
      )
    );
  } catch {
    return false;
  }
}

export function saveAndConnectMobileDevice(
  record: Partial<MobilePairedDevice> & { deviceId: string; origin: string },
  win?: WindowShellCandidate | null
): boolean {
  const bridge = getBridge(win);
  if (!bridge?.saveAndConnectDevice) return false;
  const normOrigin = normalizeEndpointOrigin(record.origin);
  if (!normOrigin || !record.deviceId) return false;
  try {
    return Boolean(
      bridge.saveAndConnectDevice(
        JSON.stringify({
          ...record,
          origin: normOrigin,
          alias: record.alias || record.deviceId,
        })
      )
    );
  } catch {
    return false;
  }
}

export function removeMobileDevice(deviceId: string, win?: WindowShellCandidate | null): boolean {
  const cleanId = String(deviceId || "").trim();
  if (!cleanId) return false;
  const bridge = getBridge(win);
  if (!bridge?.removeDevice) return false;
  try {
    return Boolean(bridge.removeDevice(cleanId));
  } catch {
    return false;
  }
}

export function openNativeConnectScreen(reason = "", win?: WindowShellCandidate | null): void {
  const target = win ?? (typeof window !== "undefined" ? window : null);
  const bridge = getBridge(target);
  const cleanReason = String(reason || "").trim();
  if (bridge?.openConnectScreen) {
    try {
      bridge.openConnectScreen(cleanReason);
      return;
    } catch {}
  }
  if (target?.location?.assign && isEmbeddedAndroidShell(target)) {
    const suffix = cleanReason ? `?reason=${encodeURIComponent(cleanReason)}` : "";
    target.location.assign(`/connect.html${suffix}`);
  }
}

export function startNativeQrScan(win?: WindowShellCandidate | null): void {
  const bridge = getBridge(win);
  try {
    bridge?.startQrScan?.();
  } catch {}
}

export function syncNativeTheme(
  mode: "light" | "dark" | "auto",
  isDark: boolean,
  win?: WindowShellCandidate | null
): void {
  const bridge = getBridge(win);
  if (!bridge?.syncTheme) return;
  const bgHex = isDark ? "#151515" : "#FFFFFF";
  try {
    bridge.syncTheme(mode, Boolean(isDark), bgHex);
  } catch {}
}

export function persistRenewedToken(
  deviceId: string,
  renewedToken: string,
  expiresAt = 0,
  win?: WindowShellCandidate | null
): boolean {
  const cleanToken = String(renewedToken || "").trim();
  if (!cleanToken) return false;
  const bridge = getBridge(win);
  if (!bridge) return false;
  const cleanId = String(deviceId || "").trim();
  const safeExp = Number.isFinite(expiresAt) && expiresAt > 0 ? Math.floor(expiresAt) : 0;
  try {
    if (cleanId && bridge.onTokenRenewedForDevice) {
      return Boolean(bridge.onTokenRenewedForDevice(cleanId, cleanToken, safeExp));
    }
    if (bridge.onTokenRenewed) {
      return Boolean(bridge.onTokenRenewed(cleanToken, safeExp));
    }
  } catch {}
  return false;
}

export function downloadViaNative(
  url: string,
  fileName = "",
  mimeType = "",
  win?: WindowShellCandidate | null
): boolean {
  const cleanUrl = String(url || "").trim();
  if (!cleanUrl) return false;
  const bridge = getBridge(win);
  if (!bridge?.downloadUrl) return false;
  try {
    return Boolean(bridge.downloadUrl(cleanUrl, String(fileName || ""), String(mimeType || "")));
  } catch {
    return false;
  }
}

export function consumeNativeShare(win?: WindowShellCandidate | null): NativeSharePayload | null {
  const bridge = getBridge(win);
  if (!bridge?.consumePendingNativeShareJson) return null;
  try {
    const raw = String(bridge.consumePendingNativeShareJson() || "").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const rawFiles = Array.isArray(parsed.files) ? parsed.files : [];
    const files: NativeShareFileItem[] = rawFiles
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const rec = item as Record<string, unknown>;
        const shareUrl = String(rec.shareUrl || "").trim();
        if (!shareUrl) return null;
        return {
          name: String(rec.name || "shared-file").trim() || "shared-file",
          mimeType: String(rec.mimeType || "application/octet-stream").trim(),
          size: Number(rec.size || 0) || 0,
          shareUrl,
        };
      })
      .filter((x): x is NativeShareFileItem => x !== null);
    const texts = (Array.isArray(parsed.texts) ? parsed.texts : [])
      .map((t) => String(t || "").trim())
      .filter(Boolean);
    if (files.length === 0 && texts.length === 0) return null;
    return {
      batchId: String(parsed.batchId || "").trim(),
      source: typeof parsed.source === "string" ? parsed.source : undefined,
      files,
      texts,
      skippedLarge: Number(parsed.skippedLarge || 0) || 0,
      skippedCount: Number(parsed.skippedCount || 0) || 0,
    };
  } catch {
    return null;
  }
}

export function releaseNativeShareBatch(batchId: string, win?: WindowShellCandidate | null): void {
  const clean = String(batchId || "").trim();
  if (!clean) return;
  const bridge = getBridge(win);
  try {
    bridge?.releaseNativeShareBatch?.(clean);
  } catch {}
}

export function parseRouteFromPathname(pathname: string, search = ""): NativePendingRoute | null {
  const cleanPath = String(pathname || "").trim().replace(/\/+$/, "");
  const params = new URLSearchParams(String(search || ""));
  const qSession = String(params.get("session") || params.get("sessionId") || "").trim();
  const qEngine = String(params.get("engine") || "").trim();
  const qDevice = String(params.get("deviceId") || "").trim();

  const fullMatch = cleanPath.match(/^\/remote\/chat\/([^/]+)\/([^/]+)\/session\/([^/]+)$/i);
  if (fullMatch) {
    return {
      deviceId: decodeURIComponent(fullMatch[1]!),
      engine: decodeURIComponent(fullMatch[2]!),
      sessionId: decodeURIComponent(fullMatch[3]!),
      path: cleanPath,
    };
  }
  const engSessionMatch = cleanPath.match(/^\/remote\/chat\/([^/]+)\/session\/([^/]+)$/i);
  if (engSessionMatch) {
    return {
      deviceId: qDevice,
      engine: decodeURIComponent(engSessionMatch[1]!),
      sessionId: decodeURIComponent(engSessionMatch[2]!),
      path: cleanPath,
    };
  }
  const devMatch = cleanPath.match(/^\/remote\/chat\/([^/]+)$/i);
  if (devMatch) {
    return {
      deviceId: decodeURIComponent(devMatch[1]!),
      engine: qEngine,
      sessionId: qSession,
      path: cleanPath,
    };
  }
  if (qSession || qDevice) {
    return {
      deviceId: qDevice,
      engine: qEngine,
      sessionId: qSession,
      path: cleanPath || "/remote/chat",
    };
  }
  return null;
}

export function parseNativeRoutePayload(rawJson: string): NativePendingRoute | null {
  const clean = String(rawJson || "").trim();
  if (!clean) return null;
  try {
    const parsed = JSON.parse(clean) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const origin = parsed.origin ? normalizeEndpointOrigin(String(parsed.origin)) || "" : "";
    const deviceId = String(parsed.deviceId || "").trim();
    const engine = String(parsed.engine || "").trim();
    const sessionId = String(parsed.sessionId || "").trim();
    const path = String(parsed.path || "").trim();
    const url = String(parsed.url || "").trim();
    if (!origin && !deviceId && !sessionId && !path) return null;
    return { origin, deviceId, engine, sessionId, path, url };
  } catch {
    return null;
  }
}

export function consumeNativeRoute(win?: WindowShellCandidate | null): NativePendingRoute | null {
  const target = win ?? (typeof window !== "undefined" ? window : null);
  const bridge = getBridge(target);
  if (bridge?.consumePendingRouteJson) {
    try {
      const raw = String(bridge.consumePendingRouteJson() || "").trim();
      const parsed = parseNativeRoutePayload(raw);
      if (parsed) return parsed;
    } catch {}
  }
  if (typeof window !== "undefined" && window.__lmcpPendingRemoteChatUrl) {
    const pending = window.__lmcpPendingRemoteChatUrl;
    window.__lmcpPendingRemoteChatUrl = "";
    const parsed = parseNativeRoutePayload(pending);
    if (parsed) return parsed;
  }
  if (target?.location?.pathname) {
    return parseRouteFromPathname(target.location.pathname, target.location.search || "");
  }
  return null;
}

export function getNativeAppVersion(win?: WindowShellCandidate | null): string {
  const bridge = getBridge(win);
  try {
    return String(bridge?.getAppVersion?.() || "").trim();
  } catch {
    return "";
  }
}

export function getNativeAppVersionCode(win?: WindowShellCandidate | null): number {
  const bridge = getBridge(win);
  try {
    const code = Number(bridge?.getAppVersionCode?.() || 0);
    return Number.isFinite(code) && code > 0 ? code : 0;
  } catch {
    return 0;
  }
}

export function getNativeUpdateState(win?: WindowShellCandidate | null): NativeUpdateState | null {
  const bridge = getBridge(win);
  if (!bridge?.getAppUpdateStateJson) return null;
  try {
    const raw = String(bridge.getAppUpdateStateJson() || "").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as NativeUpdateState;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function checkNativeAppUpdate(manual = true, win?: WindowShellCandidate | null): void {
  const bridge = getBridge(win);
  try {
    bridge?.checkForAppUpdate?.(Boolean(manual));
  } catch {}
}

export function startNativeAppUpdate(win?: WindowShellCandidate | null): void {
  const bridge = getBridge(win);
  try {
    bridge?.startAppUpdate?.();
  } catch {}
}

export function getStandaloneNodeStatus(win?: WindowShellCandidate | null): StandaloneNodeStatus | null {
  const bridge = getBridge(win);
  if (!bridge?.getStandaloneNodeStatusJson) return null;
  try {
    const raw = String(bridge.getStandaloneNodeStatusJson() || "").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StandaloneNodeStatus;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeClipboardSafe(text: string): Promise<boolean> {
  const val = String(text ?? "");
  const bridge = getBridge();
  if (bridge?.writeClipboardText) {
    try {
      if (bridge.writeClipboardText(val)) return true;
    } catch {}
  }
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(val);
      return true;
    }
  } catch {}
  return false;
}

// LIFO Overlay Dismiss Stack for Hardware Back Priority 1
interface OverlayStackEntry {
  id: number;
  close: () => void;
}

let nextOverlayId = 1;
const overlayStack: OverlayStackEntry[] = [];

export function pushBackOverlay(closeFn: () => void): () => void {
  const id = nextOverlayId++;
  overlayStack.push({ id, close: closeFn });
  return () => {
    const idx = overlayStack.findIndex((item) => item.id === id);
    if (idx >= 0) overlayStack.splice(idx, 1);
  };
}

export function hasOpenBackOverlay(): boolean {
  return overlayStack.length > 0;
}

export function popTopBackOverlay(): boolean {
  const top = overlayStack.pop();
  if (!top) return false;
  top.close();
  return true;
}

export function useBackDismiss(open: boolean, onClose: () => void): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    return pushBackOverlay(() => closeRef.current());
  }, [open]);
}

export interface NativeBackStackState {
  hasOpenOverlay: boolean;
  activeNav: "messages" | "contacts" | "connect" | "settings";
  settingsSubpageOpen: boolean;
  isMobile: boolean;
  workbenchOpen: boolean;
  mobileChatOpen: boolean;
}

export interface NativeBackStackActions {
  closeTopOverlay: () => void;
  closeSettingsSubpage: () => void;
  closeWorkbench: () => void;
  closeMobileChat: () => void;
  goMessagesTab: () => void;
}

/**
 * Strict 6-level Android hardware back button priority stack:
 * 1) Close open Modal / Sheet / Popover
 * 2) SettingsView secondary subpage -> primary settings list
 * 3) Close mobile WorkbenchPane drawer
 * 4) Chat detail mobileChatOpen -> messages list
 * 5) Non-messages tab -> messages tab
 * 6) Return false to let MainActivity trigger double-press exit prompt
 */
export function runNativeBackPriorityStack(
  state: NativeBackStackState,
  actions: NativeBackStackActions
): boolean {
  if (state.hasOpenOverlay) {
    actions.closeTopOverlay();
    return true;
  }
  if (state.activeNav === "settings" && state.settingsSubpageOpen) {
    actions.closeSettingsSubpage();
    return true;
  }
  if (state.isMobile && state.workbenchOpen) {
    actions.closeWorkbench();
    return true;
  }
  if (state.activeNav === "messages" && state.mobileChatOpen) {
    actions.closeMobileChat();
    return true;
  }
  if (state.activeNav !== "messages") {
    actions.goMessagesTab();
    return true;
  }
  return false;
}
