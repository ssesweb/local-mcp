import { NativeEventEmitter, NativeModules, Platform } from "react-native";
import type { UiCopy } from "@localmcp/client-core";

export interface DualStoreSnapshotRaw {
  readonly nativeSecureDevicesJson: string;
  readonly nativeActiveDeviceJson: string;
  readonly flutterPrefs: Readonly<Record<string, unknown>>;
}

export interface DisplayInfo {
  readonly refreshRate: number;
  readonly width: number;
  readonly height: number;
  readonly supportedRates: readonly number[];
}

export interface AppVersionInfo {
  readonly versionName: string;
  readonly versionCode: number;
  readonly channel: string;
  readonly packageName: string;
}

export interface SharedFileItem {
  readonly ok: boolean;
  readonly path?: string;
  readonly name?: string;
  readonly mime?: string;
  readonly size?: number;
}

export interface InitialIntentPayload {
  readonly deepLink: string;
  readonly sessionId: string;
  readonly shareText: string;
  readonly shareFiles?: readonly SharedFileItem[];
}

export interface PickedFileResult {
  readonly ok: boolean;
  readonly path?: string;
  readonly name?: string;
  readonly mime?: string;
  readonly size?: number;
  readonly code?: string;
  readonly error?: string;
}

interface LmcpNativeInterface {
  logBenchmark(tag: string, message: string): void;
  getDisplayInfo(): Promise<DisplayInfo>;
  getInitialIntentPayload(): Promise<string>;
  readDualStoreSnapshot(): Promise<string>;
  upsertDevice(recordJson: string, setActive: boolean, preserveExistingMeta: boolean): Promise<boolean>;
  selectDevice(deviceId: string, preferredOrigin: string): Promise<boolean>;
  removeDevice(deviceId: string): Promise<boolean>;
  updateRenewedToken(deviceId: string, renewedToken: string): Promise<boolean>;
  syncPreferencesMirror(
    theme: string,
    locale: string,
    sessionView: string,
    notifMode: string,
    devicesJson: string,
    activeDeviceId: string
  ): Promise<boolean>;
  setRoutePreference(pref: string): Promise<boolean>;
  setActiveWorkspaceSession(
    origin: string,
    bearerToken: string,
    peerToken: string,
    deviceId: string
  ): void;
  clearWorkspaceSession(): void;
  prewarmWorkspace(theme: string, copyJson: string): void;
  updateWorkspaceContext(contextJson: string): void;
  startQrScan(): Promise<string>;
  startLanDiscovery(): Promise<boolean>;
  stopLanDiscovery(): Promise<boolean>;
  getLanPeersJson(): Promise<string>;
  getStandaloneNodeStatusJson(): Promise<string>;
  getAccessibilityStatus(): Promise<string>;
  setStandaloneNodeEnabled(enabled: boolean, tunnelMode: string): Promise<boolean>;
  setStandaloneNodePaused(paused: boolean): Promise<boolean>;
  setStandaloneNodeTunnelMode(mode: string): Promise<boolean>;
  setStandaloneNodePermission(perm: string): Promise<boolean>;
  setStandaloneNodeSensitiveGuard(enabled: boolean): Promise<boolean>;
  setStandaloneNodeShowOverlay(enabled: boolean): Promise<boolean>;
  setStandaloneNodePasswordGuard(enabled: boolean): Promise<boolean>;
  setStandaloneNodeCfConfig(hostname: string, token: string): Promise<boolean>;
  resetStandaloneNodeCfAuth(): Promise<boolean>;
  rotateStandaloneNodeSecret(): Promise<boolean>;
  pickAndUploadBotAvatar(
    origin: string,
    bearerToken: string,
    peerToken: string,
    deviceId: string
  ): Promise<string>;
  openSystemSetting(target: string): Promise<boolean>;
  getAppVersionInfo(): Promise<string>;
  getAppUpdateStateJson(): Promise<string>;
  setUpdateChannel(channel: string): Promise<boolean>;
  checkForAppUpdate(manual: boolean): Promise<boolean>;
  startAppUpdate(): Promise<boolean>;
  dismissAppUpdate(): Promise<boolean>;
  showTaskNotification(title: string, body: string, sessionId: string, kind: string): void;
  copyToClipboard(text: string): Promise<boolean>;
  openExternalUrl(url: string): Promise<boolean>;
  pickFile(): Promise<string>;
  capturePhoto(): Promise<string>;
  uploadFileChunked(
    origin: string,
    bearerToken: string,
    peerToken: string,
    deviceId: string,
    filePath: string,
    fileName: string,
    mimeType: string,
    sessionId: string,
    cwd: string
  ): Promise<string>;
  downloadToDownloads(
    url: string,
    rawName: string,
    token: string,
    peerToken: string,
    deviceId: string,
    trustedOrigin: string
  ): Promise<boolean>;
}

const nativeMod = (NativeModules.LmcpNative ?? null) as LmcpNativeInterface | null;

export const lmcpEventEmitter =
  Platform.OS === "android" && nativeMod ? new NativeEventEmitter(nativeMod as never) : null;

export function buildWorkspaceCopyDict(copy: UiCopy): Record<string, string> {
  const wb = copy.workbench;
  const s = copy.session;
  const lib = copy.desktop.library;
  return {
    tab_files: wb.tabFiles,
    tab_git: wb.tabDiff,
    tab_shell: wb.tabShell,
    tab_browser: s.toolCategories.web,
    tab_subagents: wb.tabSubagents,
    branches: wb.diffTabBranches,
    maximize: wb.bExpand,
    restore: wb.bRestore,
    openExternal: wb.bExt,
    closeTab: wb.closeTab,
    modePreview: wb.modePreview,
    modeSource: wb.modeSource,
    modeEdit: wb.modeEdit,
    editFile: wb.filesEdit,
    filesDownload: wb.filesDownload,
    filesDownloadOriginal: wb.filesDownloadOriginal,
    filesViewOriginal: wb.filesViewOriginal,
    filesRawLoading: wb.filesRawLoading,
    filesLoadAbove: wb.filesLoadAbove,
    filesLoadBelow: wb.filesLoadBelow,
    filesLoadBelowMore: wb.filesLoadBelowMore,
    filesJumpPlaceholder: wb.filesJumpPlaceholder,
    filesJumpGo: wb.filesJumpGo,
    filesSliceRange: wb.filesSliceRange,
    filesSliceRangeApprox: wb.filesSliceRangeApprox,
    csvEmpty: wb.csvEmpty,
    svgError: wb.svgError,
    diffClean: wb.diffClean,
    shellCopy: wb.shellCopy,
    shellCopied: wb.shellCopied,
    parentBack: copy.nav.backToList,
    refresh: wb.filesRefresh,
    close: wb.closePopover,
    back: wb.backLabel,
    cite: wb.filesInsertRef,
    save: wb.filesSave,
    saved: wb.filesSavedToast,
    saveFailed: wb.filesSaveFailed,
    newFile: wb.filesNewFile,
    newFolder: wb.filesNewFolder,
    namePlaceholder: wb.filesCreateFilePlaceholder,
    confirm: wb.filesCreateConfirm,
    cancel: wb.filesCancel,
    delete: wb.filesDelete,
    deleted: wb.filesDeletedToast,
    deleteFailed: wb.filesDeleteFailed,
    createdFile: wb.filesCreatedFileToast,
    createdFolder: wb.filesCreatedFolderToast,
    createFailed: wb.filesCreateFailed,
    noWorkspace: wb.filesNoCwd,
    loading: wb.filesLoading,
    emptyDir: wb.filesEmpty,
    parentDir: wb.filesUp,
    folder: wb.filesKindFolder,
    pathPlaceholder: wb.filesPathPlaceholder,
    go: wb.filesPathGo,
    loadFailed: wb.fileOpenFailed,
    binaryPreview: wb.filesBinaryHint,
    notGitRepo: wb.diffNotGit,
    changes: wb.diffTabChanges,
    staged: wb.diffStaged,
    unstaged: wb.diffUnstaged,
    untracked: wb.diffUntracked,
    commits: wb.diffTabCommits,
    commitLoading: wb.diffCommitLoading,
    commitEmpty: wb.diffCommitEmpty,
    newShell: wb.shellNew,
    noShell: wb.shellDisabled,
    shellFailed: wb.errorGeneric,
    shellPlaceholder: wb.shellPlaceholder,
    run: wb.shellSend,
    clear: wb.shellClear,
    noSubagents: wb.subagentsEmpty,
    open: s.bgTasks.openSubagent,
    noBridge: wb.errorNetwork,
    status_running: lib.statusRunning,
    status_waiting: s.runningWaiting,
    status_ready: lib.statusReady,
    status_completed: s.processCompleted,
    status_stopped: s.processStopped,
    status_error: s.processFailed,
    errNoDevice: wb.filesNoCwd,
    errBlockedPath: wb.errorPermission,
    errCrossOrigin: wb.errorPermission,
    errNetwork: wb.errorNetwork,
    errHttp: wb.errorGeneric,
  };
}

export const LmcpBridge = {
  isAvailable(): boolean {
    return Boolean(nativeMod);
  },
  logBenchmark(tag: string, message: string): void {
    nativeMod?.logBenchmark(tag, message);
  },
  async getDisplayInfo(): Promise<DisplayInfo> {
    if (!nativeMod) {
      return { refreshRate: 60, width: 0, height: 0, supportedRates: [60] };
    }
    return nativeMod.getDisplayInfo();
  },
  async getInitialIntentPayload(): Promise<InitialIntentPayload> {
    if (!nativeMod) return { deepLink: "", sessionId: "", shareText: "", shareFiles: [] };
    try {
      return JSON.parse(await nativeMod.getInitialIntentPayload()) as InitialIntentPayload;
    } catch {
      return { deepLink: "", sessionId: "", shareText: "", shareFiles: [] };
    }
  },
  async readDualStoreSnapshot(): Promise<DualStoreSnapshotRaw> {
    if (!nativeMod) {
      return { nativeSecureDevicesJson: "[]", nativeActiveDeviceJson: "", flutterPrefs: {} };
    }
    try {
      return JSON.parse(await nativeMod.readDualStoreSnapshot()) as DualStoreSnapshotRaw;
    } catch {
      return { nativeSecureDevicesJson: "[]", nativeActiveDeviceJson: "", flutterPrefs: {} };
    }
  },
  async upsertDevice(
    recordJson: string,
    setActive: boolean,
    preserveExistingMeta = true
  ): Promise<boolean> {
    return nativeMod ? nativeMod.upsertDevice(recordJson, setActive, preserveExistingMeta) : false;
  },
  async selectDevice(deviceId: string, preferredOrigin = ""): Promise<boolean> {
    return nativeMod ? nativeMod.selectDevice(deviceId, preferredOrigin) : false;
  },
  async removeDevice(deviceId: string): Promise<boolean> {
    return nativeMod ? nativeMod.removeDevice(deviceId) : false;
  },
  async updateRenewedToken(deviceId: string, token: string): Promise<boolean> {
    return nativeMod ? nativeMod.updateRenewedToken(deviceId, token) : false;
  },
  async syncPreferencesMirror(
    theme: string,
    locale: string,
    sessionView: string,
    notifMode: string,
    devicesJson: string,
    activeDeviceId: string
  ): Promise<boolean> {
    return nativeMod
      ? nativeMod.syncPreferencesMirror(theme, locale, sessionView, notifMode, devicesJson, activeDeviceId)
      : false;
  },
  async setRoutePreference(pref: string): Promise<boolean> {
    return nativeMod ? nativeMod.setRoutePreference(pref) : false;
  },
  setActiveWorkspaceSession(
    origin: string,
    bearerToken: string,
    peerToken: string,
    deviceId: string
  ): void {
    nativeMod?.setActiveWorkspaceSession(origin, bearerToken, peerToken, deviceId);
  },
  clearWorkspaceSession(): void {
    nativeMod?.clearWorkspaceSession();
  },
  prewarmWorkspace(theme: "light" | "dark", copy: UiCopy): void {
    nativeMod?.prewarmWorkspace(theme, JSON.stringify(buildWorkspaceCopyDict(copy)));
  },
  updateWorkspaceContext(payload: Readonly<Record<string, unknown>>): void {
    nativeMod?.updateWorkspaceContext(JSON.stringify(payload));
  },
  async startQrScan(): Promise<string> {
    return nativeMod ? nativeMod.startQrScan() : "";
  },
  async startLanDiscovery(): Promise<boolean> {
    return nativeMod ? nativeMod.startLanDiscovery() : false;
  },
  async stopLanDiscovery(): Promise<boolean> {
    return nativeMod ? nativeMod.stopLanDiscovery() : false;
  },
  async getLanPeersJson(): Promise<string> {
    return nativeMod ? nativeMod.getLanPeersJson() : "[]";
  },
  async getStandaloneNodeStatusJson(): Promise<string> {
    return nativeMod ? nativeMod.getStandaloneNodeStatusJson() : "{}";
  },
  async getAccessibilityStatus(): Promise<string> {
    return nativeMod ? nativeMod.getAccessibilityStatus() : "";
  },
  async setStandaloneNodeEnabled(enabled: boolean, tunnelMode = ""): Promise<boolean> {
    return nativeMod ? nativeMod.setStandaloneNodeEnabled(enabled, tunnelMode) : false;
  },
  async setStandaloneNodePaused(paused: boolean): Promise<boolean> {
    return nativeMod ? nativeMod.setStandaloneNodePaused(paused) : false;
  },
  async setStandaloneNodeTunnelMode(mode: string): Promise<boolean> {
    return nativeMod ? nativeMod.setStandaloneNodeTunnelMode(mode) : false;
  },
  async setStandaloneNodePermission(perm: string): Promise<boolean> {
    return nativeMod ? nativeMod.setStandaloneNodePermission(perm) : false;
  },
  async setStandaloneNodeSensitiveGuard(enabled: boolean): Promise<boolean> {
    return nativeMod ? nativeMod.setStandaloneNodeSensitiveGuard(enabled) : false;
  },
  async setStandaloneNodeShowOverlay(enabled: boolean): Promise<boolean> {
    return nativeMod ? nativeMod.setStandaloneNodeShowOverlay(enabled) : false;
  },
  async setStandaloneNodePasswordGuard(enabled: boolean): Promise<boolean> {
    return nativeMod ? nativeMod.setStandaloneNodePasswordGuard(enabled) : false;
  },
  async setStandaloneNodeCfConfig(hostname: string, token = ""): Promise<boolean> {
    return nativeMod ? nativeMod.setStandaloneNodeCfConfig(hostname, token) : false;
  },
  async resetStandaloneNodeCfAuth(): Promise<boolean> {
    return nativeMod ? nativeMod.resetStandaloneNodeCfAuth() : false;
  },
  async rotateStandaloneNodeSecret(): Promise<boolean> {
    return nativeMod ? nativeMod.rotateStandaloneNodeSecret() : false;
  },
  async pickAndUploadBotAvatar(params: {
    origin: string;
    bearerToken: string;
    peerToken: string;
    deviceId: string;
  }): Promise<{ ok: boolean; url?: string; error?: string }> {
    if (!nativeMod) return { ok: false, error: "NO_NATIVE_MODULE" };
    try {
      return JSON.parse(
        await nativeMod.pickAndUploadBotAvatar(
          params.origin,
          params.bearerToken,
          params.peerToken,
          params.deviceId
        )
      ) as { ok: boolean; url?: string; error?: string };
    } catch {
      return { ok: false, error: "UPLOAD_FAILED" };
    }
  },
  async openSystemSetting(target: string): Promise<boolean> {
    return nativeMod ? nativeMod.openSystemSetting(target) : false;
  },
  async getAppVersionInfo(): Promise<AppVersionInfo> {
    if (!nativeMod) {
      return { versionName: "0.3.1-beta.34", versionCode: 605034, channel: "preview", packageName: "net.localmcp.mobile" };
    }
    try {
      return JSON.parse(await nativeMod.getAppVersionInfo()) as AppVersionInfo;
    } catch {
      return { versionName: "0.3.1-beta.34", versionCode: 605034, channel: "preview", packageName: "net.localmcp.mobile" };
    }
  },
  async getAppUpdateStateJson(): Promise<string> {
    return nativeMod ? nativeMod.getAppUpdateStateJson() : "{}";
  },
  async setUpdateChannel(channel: string): Promise<boolean> {
    return nativeMod ? nativeMod.setUpdateChannel(channel) : false;
  },
  async checkForAppUpdate(manual = true): Promise<boolean> {
    return nativeMod ? nativeMod.checkForAppUpdate(manual) : false;
  },
  async startAppUpdate(): Promise<boolean> {
    return nativeMod ? nativeMod.startAppUpdate() : false;
  },
  async dismissAppUpdate(): Promise<boolean> {
    return nativeMod ? nativeMod.dismissAppUpdate() : false;
  },
  async copyToClipboard(text: string): Promise<boolean> {
    return nativeMod ? nativeMod.copyToClipboard(text) : false;
  },
  async openExternalUrl(url: string): Promise<boolean> {
    return nativeMod ? nativeMod.openExternalUrl(url) : false;
  },
  async pickFile(): Promise<PickedFileResult> {
    if (!nativeMod) return { ok: false };
    try {
      return JSON.parse(await nativeMod.pickFile()) as PickedFileResult;
    } catch {
      return { ok: false };
    }
  },
  async capturePhoto(): Promise<PickedFileResult> {
    if (!nativeMod) return { ok: false };
    try {
      return JSON.parse(await nativeMod.capturePhoto()) as PickedFileResult;
    } catch {
      return { ok: false };
    }
  },
  async uploadFileChunked(params: {
    origin: string;
    bearerToken: string;
    peerToken: string;
    deviceId: string;
    filePath: string;
    fileName: string;
    mimeType: string;
    sessionId: string;
    cwd?: string;
  }): Promise<Record<string, unknown>> {
    if (!nativeMod) return { ok: false };
    try {
      return JSON.parse(
        await nativeMod.uploadFileChunked(
          params.origin,
          params.bearerToken,
          params.peerToken,
          params.deviceId,
          params.filePath,
          params.fileName,
          params.mimeType,
          params.sessionId,
          params.cwd || ""
        )
      ) as Record<string, unknown>;
    } catch {
      return { ok: false };
    }
  },
  onUploadProgress(
    cb: (ev: { filePath: string; fileName: string; uploadedBytes: number; totalBytes: number; pct: number }) => void
  ): () => void {
    if (!lmcpEventEmitter) return () => {};
    const sub = lmcpEventEmitter.addListener("lmcpUploadProgress", (raw: unknown) => {
      try {
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (parsed && typeof parsed === "object") {
          const rec = parsed as Record<string, unknown>;
          cb({
            filePath: String(rec.filePath || ""),
            fileName: String(rec.fileName || ""),
            uploadedBytes: Number(rec.uploadedBytes || 0),
            totalBytes: Number(rec.totalBytes || 0),
            pct: Number(rec.pct || 0),
          });
        }
      } catch {}
    });
    return () => sub.remove();
  },
  async downloadToDownloads(
    url: string,
    rawName: string,
    token: string,
    peerToken: string,
    deviceId: string,
    trustedOrigin: string
  ): Promise<boolean> {
    return nativeMod
      ? nativeMod.downloadToDownloads(url, rawName, token, peerToken, deviceId, trustedOrigin)
      : false;
  },
};
