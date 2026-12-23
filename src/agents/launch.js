import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const AGENT_IDLE_STOP_PRESETS = Object.freeze([0, 30, 60, 120]);

const PROTECTED_STOP_PROCESS_NAMES = new Set([
  "localmcp",
  "node",
  "electron",
  "cmd",
  "powershell",
  "pwsh",
  "explorer",
  "finder",
  "windowserver",
  "loginwindow",
  "system",
  "svchost",
  "dwm",
  "csrss",
  "wininit",
  "winlogon",
  "services",
  "lsass",
]);

export function normalizeAgentIdleStopMinutes(raw, fallback = 0) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(1440, Math.round(n));
}

import { createStructuredError, ISSUE_CODES } from "./availability.js";
import { scanAgentEcosystem, scanDesktopShortcuts } from "./ecosystem-discovery.js";
import { findBundledAppExecutable } from "./providers/bin-resolve.js";
import { resolveLinuxDisplayEnv } from "../tools/linux-desktop.js";

function cleanEngineId(raw) {
  return String(raw || "").trim().toLowerCase();
}

const PLATFORM = process.platform;

const PROJECT_WINDOWED_IDE_ENGINES = new Set([
  "cursor",
  "windsurf",
  "antigravity",
  "traecli",
  "qoder",
  "kiro",
]);

const CORE_SHORTCUT_PATTERNS = Object.freeze({
  antigravity: [/^antigravity$/i],
  codex: [/^codex$/i, /^chatgpt$/i],
  claude: [/^claude$/i],
  dsh: [/^deepseek\s*harness$/i, /^dsh$/i],
  workbuddy: [/^workbuddy$/i],
  zcode: [/^zcode$/i],
  cursor: [/^cursor$/i, /^grok\s*build$/i],
  windsurf: [/^windsurf$/i],
  opencode: [/^opencode(?:\s*desktop|-desktop)?$/i],
  gemini: [/^gemini$/i, /^google\s+gemini$/i],
  accio: [/^accio$/i],
  "factory-droid": [/^factory(?:\s+desktop)?$/i],
  grokbot: [/^grok\s*bot$/i],
  cherrystudio: [/^cherry\s*studio$/i],
  traecli: [/^trae(?:\s+solo)?(?:\s+cn)?$/i],
  qoder: [/^qoder(?:\s+ide)?$/i],
  kiro: [/^kiro$/i],
});

const WINDOWS_GUI_CANDIDATES = Object.freeze({
  cursor: (localAppData, progFiles) => [
    path.win32.join(localAppData, "Programs", "cursor", "Cursor.exe"),
    path.win32.join(localAppData, "Programs", "Grok Build", "Grok Build.exe"),
    path.win32.join(progFiles, "Cursor", "Cursor.exe"),
    path.win32.join(progFiles, "Grok Build", "Grok Build.exe"),
  ],
  windsurf: (localAppData, progFiles) => [
    path.win32.join(localAppData, "Programs", "Windsurf", "Windsurf.exe"),
    path.win32.join(progFiles, "Windsurf", "Windsurf.exe"),
  ],
  antigravity: (localAppData, progFiles) => [
    path.win32.join(localAppData, "Programs", "antigravity", "Antigravity.exe"),
    path.win32.join(progFiles, "Antigravity", "Antigravity.exe"),
  ],
  gemini: (localAppData, progFiles) => [
    path.win32.join(localAppData, "Google", "Gemini", "Gemini.exe"),
    path.win32.join(localAppData, "Programs", "Google", "Gemini", "Gemini.exe"),
    path.win32.join(progFiles, "Google", "Gemini", "Gemini.exe"),
  ],
  opencode: (localAppData, progFiles) => [
    path.win32.join(localAppData, "Programs", "@opencode-aidesktop", "opencode-desktop.exe"),
    path.win32.join(localAppData, "Programs", "OpenCode", "OpenCode.exe"),
    path.win32.join(progFiles, "OpenCode", "OpenCode.exe"),
  ],
});

const MAC_GUI_CANDIDATES = Object.freeze({
  cursor: ["/Applications/Grok Build.app", "/Applications/Cursor.app"],
  windsurf: ["/Applications/Windsurf.app"],
  antigravity: ["/Applications/Antigravity.app"],
  gemini: ["/Applications/Google Gemini.app", "/Applications/Gemini.app"],
});

const HEADLESS_ONLY_BASENAMES = new Set([
  "language_server",
  "language_server.exe",
  "node",
  "node.exe",
  "python",
  "python.exe",
  "claude",
  "claude.cmd",
  "codex",
  "codex.exe",
  "codex.cmd",
  "gemini",
  "gemini.cmd",
  "opencode",
  "opencode.exe",
  "opencode.cmd",
  "opencode-cli",
  "opencode-cli.exe",
  "opencode-cli.cmd",
  "pi",
  "pi.cmd",
  "dsh",
  "dsh.cmd",
  "codebuddy",
  "codebuddy.cmd",
  "zcode.cjs",
  "droid",
  "droid.exe",
  "hermes",
  "hermes.exe",
  "agy",
  "agy.cmd",
  "doubao",
  "doubao.exe",
  "doubao.cmd",
  "mimo",
  "mimo.exe",
  "mimo.cmd",
]);

/**
 * Strip Electron/Node runtime flags inherited from LocalMCP's server child process
 * so GUI desktop apps (especially Electron apps) launch as real GUI windows.
 */
export function buildCleanGuiLaunchEnv(env = process.env) {
  const clean = { ...(env || {}) };
  delete clean.ELECTRON_RUN_AS_NODE;
  delete clean.ELECTRON_NO_ASAR;
  delete clean.ELECTRON_ENABLE_LOGGING;
  delete clean.ELECTRON_NO_ATTACH_CONSOLE;
  delete clean.LOCAL_MCP_BUNDLED_APP_DIR;
  delete clean.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
  delete clean.NODE_OPTIONS;
  return clean;
}

/**
 * Collapse a binary inside a macOS .app bundle back to the enclosing .app bundle path.
 */
export function collapseMacAppBundle(rawPath = "") {
  const p = String(rawPath || "").trim();
  if (!p) return "";
  const m = p.match(/^(.+?\.app)(?:\/|$)/i);
  return m ? m[1] : p;
}

export function isGuiLaunchablePath(filePath, { platform = PLATFORM } = {}) {
  const raw = String(filePath || "").trim();
  if (!raw) return false;
  const base = path.basename(raw).toLowerCase();
  if (HEADLESS_ONLY_BASENAMES.has(base)) return false;
  if (/\.cjs$|\.mjs$|\.js$/i.test(base)) return false;
  if (platform === "darwin") {
    return /\.app(?:\/|$)/i.test(raw) || !/\.(?:cmd|bat|ps1)$/i.test(base);
  }
  if (platform === "win32") {
    return /\.(?:exe|lnk|cmd|bat)$/i.test(base);
  }
  return Boolean(base);
}

/**
 * Fast O(1) purity check determining whether a probed engine should surface
 * a one-click "Launch" action in mobile/web/desktop UIs.
 */
export function computeEngineCanLaunch(probe) {
  if (!probe || probe.available) return false;
  if (!probe.installed) return false;
  const hasDesktop = Boolean(probe.desktopExecutable || probe.desktopInstalled);
  if (!hasDesktop) return false;
  return (
    probe.issue === ISSUE_CODES.NOT_RUNNING ||
    probe.activationMode === "needs_desktop_open" ||
    Boolean(probe.desktopExecutable)
  );
}

function findMatchingShortcut(engine, { platform, homeDir, env, scanShortcutsFn, existsSyncFn }) {
  const patterns = CORE_SHORTCUT_PATTERNS[engine];
  if (!patterns || patterns.length === 0) return null;
  let shortcuts = [];
  try {
    shortcuts = scanShortcutsFn({ platform, home: homeDir, env }) || [];
  } catch {
    return null;
  }
  for (const sc of shortcuts) {
    const name = String(sc?.name || "").trim();
    if (!name || !patterns.some((re) => re.test(name))) continue;
    const scPath = String(sc?.shortcutPath || "").trim();
    const validTarget = (Array.isArray(sc?.targets) ? sc.targets : []).find((t) => t && existsSyncFn(t));
    if (platform === "win32" && scPath && existsSyncFn(scPath)) {
      return {
        kind: "shortcut",
        path: scPath,
        targetPath: validTarget || "",
      };
    }
    if (validTarget) {
      return {
        kind: "desktop_app",
        path: platform === "darwin" ? collapseMacAppBundle(validTarget) : validTarget,
        targetPath: validTarget,
      };
    }
    if (platform === "linux" && scPath && existsSyncFn(scPath)) {
      return {
        kind: "shortcut",
        path: scPath,
        targetPath: "",
      };
    }
  }
  return null;
}

/**
 * Resolve the concrete GUI desktop executable / bundle / shortcut to launch for an engine.
 * Never accepts arbitrary user paths; only resolves known LocalMCP provider/catalog targets.
 */
export function resolveEngineLaunchTarget(
  engine,
  {
    probe = null,
    homeDir = os.homedir(),
    env = process.env,
    platform = PLATFORM,
    existsSyncFn = existsSync,
    findBundledFn = findBundledAppExecutable,
    scanEcosystemFn = scanAgentEcosystem,
    scanShortcutsFn = scanDesktopShortcuts,
  } = {}
) {
  const cleanEngine = cleanEngineId(engine);
  if (!cleanEngine) return null;
  const passCwd = PROJECT_WINDOWED_IDE_ENGINES.has(cleanEngine);

  const acceptCandidate = (candidatePath, kind = "desktop_app") => {
    const raw = String(candidatePath || "").trim();
    if (!raw) return null;
    const normalized = platform === "darwin" ? collapseMacAppBundle(raw) : raw;
    if (!isGuiLaunchablePath(normalized, { platform })) return null;
    if (!existsSyncFn(normalized)) return null;
    // On Windows, executables inside WindowsApps are MSIX-sandboxed; prefer a Start Menu .lnk shortcut if available
    if (platform === "win32" && /[\\/]WindowsApps[\\/]/i.test(normalized)) {
      const sc = findMatchingShortcut(cleanEngine, { platform, homeDir, env, scanShortcutsFn, existsSyncFn });
      if (sc) {
        return { ...sc, engine: cleanEngine, passCwd, useShellOpen: true };
      }
      return { kind: "desktop_app", path: normalized, engine: cleanEngine, passCwd, useShellOpen: true };
    }
    return {
      kind,
      path: normalized,
      engine: cleanEngine,
      passCwd,
      useShellOpen: platform === "win32" && /\.lnk$/i.test(normalized),
    };
  };

  // 1. Engine-specific pure GUI candidates first (e.g. Cursor.exe over cursor.cmd, Antigravity.exe over language_server.exe)
  if (platform === "win32" && WINDOWS_GUI_CANDIDATES[cleanEngine]) {
    const localAppData = env?.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
    const progFiles = env?.ProgramFiles || "C:\\Program Files";
    for (const cand of WINDOWS_GUI_CANDIDATES[cleanEngine](localAppData, progFiles)) {
      const hit = acceptCandidate(cand);
      if (hit) return hit;
    }
  } else if (platform === "darwin" && MAC_GUI_CANDIDATES[cleanEngine]) {
    for (const cand of MAC_GUI_CANDIDATES[cleanEngine]) {
      const hit = acceptCandidate(cand);
      if (hit) return hit;
    }
  }

  // 2. Provider probe's explicit desktopExecutable (fastest, respects test overrides)
  if (probe?.desktopExecutable) {
    const hit = acceptCandidate(probe.desktopExecutable);
    if (hit) return hit;
  }

  // 3. Bundled app catalog lookup
  try {
    const bundled = findBundledFn(cleanEngine, { platform, home: homeDir, env });
    if (bundled) {
      // If bundled is a Windows .cmd IDE shim (e.g. cursor.cmd), check sibling GUI .exe first
      if (platform === "win32" && /\.(?:cmd|bat)$/i.test(bundled)) {
        const up3 = path.win32.resolve(path.win32.dirname(bundled), "..", "..", "..");
        for (const guiName of ["Cursor.exe", "Grok Build.exe", "Windsurf.exe", "Antigravity.exe"]) {
          const sib = path.win32.join(up3, guiName);
          const sibHit = acceptCandidate(sib);
          if (sibHit) return sibHit;
        }
      }
      const hit = acceptCandidate(bundled);
      if (hit) return hit;
    }
  } catch {}

  // 4. Ecosystem discovery (covers Accio, Factory, Grok Bot, TRAE, Cherry Studio, Qoder, Kiro, Claw apps)
  try {
    const eco = scanEcosystemFn({ platform, home: homeDir, env });
    const entry = eco?.byEngine?.get?.(cleanEngine);
    if (entry) {
      if (entry.desktopExecutable) {
        const hit = acceptCandidate(entry.desktopExecutable);
        if (hit) return hit;
      }
      for (const sc of entry.shortcuts || []) {
        if (platform === "win32" && sc?.shortcutPath && existsSyncFn(sc.shortcutPath)) {
          return {
            kind: "shortcut",
            path: sc.shortcutPath,
            targetPath: (sc.targets || []).find((t) => t && existsSyncFn(t)) || "",
            engine: cleanEngine,
            passCwd,
            useShellOpen: true,
          };
        }
        for (const t of sc?.targets || []) {
          const hit = acceptCandidate(t);
          if (hit) return hit;
        }
      }
      for (const exe of entry.executables || []) {
        const hit = acceptCandidate(exe);
        if (hit) return hit;
      }
    }
  } catch {}

  // 5. Desktop / Start Menu shortcuts for core engines
  const scHit = findMatchingShortcut(cleanEngine, { platform, homeDir, env, scanShortcutsFn, existsSyncFn });
  if (scHit) {
    return {
      ...scHit,
      engine: cleanEngine,
      passCwd,
      useShellOpen: platform === "win32" && (scHit.kind === "shortcut" || /\.lnk$/i.test(scHit.path)),
    };
  }

  // 6. Fallback to probe.executable if it is a launchable GUI target
  if (probe?.executable) {
    const hit = acceptCandidate(probe.executable);
    if (hit) return hit;
  }

  return null;
}

/**
 * Spawn a resolved desktop app target detached in the user's GUI session.
 */
export async function launchDesktopTarget(
  target,
  {
    cwd = "",
    platform = PLATFORM,
    env = process.env,
    spawnFn = spawn,
    existsSyncFn = existsSync,
    resolveLinuxDisplayEnvFn = resolveLinuxDisplayEnv,
  } = {}
) {
  if (!target?.path) {
    throw new Error("Missing launch target path.");
  }
  const cleanEnv = buildCleanGuiLaunchEnv(env);
  const validCwd =
    target.passCwd && cwd && existsSyncFn(cwd) ? path.resolve(cwd) : "";
  const launchArgs = validCwd ? [validCwd] : [];

  if (platform === "darwin") {
    const isAppBundle = /\.app$/i.test(target.path);
    const cmd = isAppBundle ? "open" : target.path;
    const args = isAppBundle ? ["-a", target.path, ...launchArgs] : launchArgs;
    const child = spawnFn(cmd, args, {
      detached: true,
      stdio: "ignore",
      env: cleanEnv,
    });
    child?.unref?.();
    return { launched: true, pid: child?.pid || null, command: cmd, args };
  }

  if (platform === "win32") {
    if (target.useShellOpen || /\.lnk$/i.test(target.path)) {
      const psCmd =
        "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:LOCAL_MCP_LAUNCH_TARGET -WindowStyle Normal";
      const child = spawnFn(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psCmd],
        {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: {
            ...cleanEnv,
            LOCAL_MCP_LAUNCH_TARGET: target.path,
          },
        }
      );
      child?.unref?.();
      return { launched: true, pid: child?.pid || null, command: "powershell.exe", via: "start_process" };
    }
    if (/\.(?:cmd|bat)$/i.test(target.path)) {
      const child = spawnFn("cmd.exe", ["/c", target.path, ...launchArgs], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: cleanEnv,
      });
      child?.unref?.();
      return { launched: true, pid: child?.pid || null, command: target.path, args: launchArgs, via: "cmd" };
    }
    const child = spawnFn(target.path, launchArgs, {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      env: cleanEnv,
    });
    child?.unref?.();
    return { launched: true, pid: child?.pid || null, command: target.path, args: launchArgs, via: "direct" };
  }

  // Linux / POSIX desktop
  let linuxEnv = cleanEnv;
  if (platform === "linux" && typeof resolveLinuxDisplayEnvFn === "function") {
    try {
      const disp = await resolveLinuxDisplayEnvFn();
      if (disp && typeof disp === "object") {
        linuxEnv = { ...cleanEnv, ...disp };
      }
    } catch {}
  }
  if (/\.desktop$/i.test(target.path)) {
    const desktopId = path.basename(target.path, ".desktop");
    const child = spawnFn("gtk-launch", [desktopId], {
      detached: true,
      stdio: "ignore",
      env: linuxEnv,
    });
    child?.unref?.();
    return { launched: true, pid: child?.pid || null, command: "gtk-launch", args: [desktopId], via: "desktop_entry" };
  }
  const child = spawnFn(target.path, launchArgs, {
    detached: true,
    stdio: "ignore",
    env: linuxEnv,
  });
  child?.unref?.();
  return { launched: true, pid: child?.pid || null, command: target.path, args: launchArgs, via: "direct" };
}

function isProbeReadyAfterLaunch(probe) {
  return Boolean(probe?.available || probe?.desktopRunning || probe?.windowDetected || probe?.gatewayRunning);
}

/**
 * End-to-end engine launcher:
 * 1. Re-probes engine; returns immediately if already running/available.
 * 2. Resolves verified local desktop executable/bundle/shortcut.
 * 3. Spawns detached GUI app with clean env (stripping ELECTRON_RUN_AS_NODE).
 * 4. Polls readiness up to waitReadyMs; if still booting, monitors in background.
 */
export async function launchAgentEngine({
  engine,
  provider = null,
  homeDir = os.homedir(),
  env = process.env,
  platform = PLATFORM,
  cwd = "",
  waitReadyMs = 7000,
  pollIntervalMs = 500,
  backgroundCheckDelaysMs = [3000, 7000, 12000, 20000],
  spawnFn = spawn,
  existsSyncFn = existsSync,
  resolveTargetFn = resolveEngineLaunchTarget,
  launchTargetFn = launchDesktopTarget,
  onStatusChange = null,
  registerTimer = null,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const cleanEngine = cleanEngineId(engine);
  if (!cleanEngine) {
    throw createStructuredError("Missing target engine.", { issue: ISSUE_CODES.NOT_INSTALLED });
  }

  if (provider && typeof provider.refreshProbe === "function") {
    await provider.refreshProbe({ force: true }).catch(() => {});
  }
  let probe = typeof provider?.probe === "function" ? provider.probe() : null;
  if (probe?.available) {
    return {
      ok: true,
      engine: cleanEngine,
      alreadyRunning: true,
      launched: false,
      ready: true,
      probe,
    };
  }

  const target = resolveTargetFn(cleanEngine, {
    probe,
    homeDir,
    env,
    platform,
    existsSyncFn,
  });
  if (!target) {
    throw createStructuredError(`Engine '${cleanEngine}' has no launchable desktop application on this machine.`, {
      engine: cleanEngine,
      issue: probe?.issue || ISSUE_CODES.NOT_INSTALLED,
      nextStep: probe?.nextStep || "",
    });
  }

  const launchRes = await launchTargetFn(target, {
    cwd,
    platform,
    env,
    spawnFn,
    existsSyncFn,
  });

  const maxWait = Math.max(0, Math.min(Number(waitReadyMs) || 0, 20000));
  const stepMs = Math.max(50, Math.min(Number(pollIntervalMs) || 500, 2000));
  const deadline = Date.now() + maxWait;
  let ready = false;

  if (provider && maxWait > 0) {
    while (Date.now() < deadline) {
      const waitSlice = Math.min(stepMs, Math.max(0, deadline - Date.now()));
      if (waitSlice > 0) await sleepFn(waitSlice);
      if (typeof provider.refreshProbe === "function") {
        await provider.refreshProbe({ force: true }).catch(() => {});
      }
      probe = typeof provider.probe === "function" ? provider.probe() : probe;
      if (isProbeReadyAfterLaunch(probe)) {
        ready = true;
        break;
      }
    }
  }

  if (!ready && provider && typeof onStatusChange === "function" && Array.isArray(backgroundCheckDelaysMs)) {
    let settled = false;
    for (const delay of backgroundCheckDelaysMs) {
      const delayMs = Number(delay);
      if (!Number.isFinite(delayMs) || delayMs <= 0) continue;
      const timer = setTimeout(async () => {
        if (settled) return;
        try {
          if (typeof provider.refreshProbe === "function") {
            await provider.refreshProbe({ force: true }).catch(() => {});
          }
          const nextProbe = typeof provider.probe === "function" ? provider.probe() : null;
          if (!settled && isProbeReadyAfterLaunch(nextProbe)) {
            settled = true;
            onStatusChange({
              type: "engine_status_changed",
              engine: cleanEngine,
              ready: true,
              available: Boolean(nextProbe?.available),
            });
          }
        } catch {}
      }, delayMs);
      timer.unref?.();
      if (typeof registerTimer === "function") registerTimer(timer);
    }
  }

  return {
    ok: true,
    engine: cleanEngine,
    alreadyRunning: false,
    launched: Boolean(launchRes?.launched !== false),
    ready,
    pid: launchRes?.pid || null,
    targetPath: target.path,
    targetLabel: path.basename(target.path),
    targetKind: target.kind || "desktop_app",
    probe,
  };
}

function resolveGracefulStopDescriptor(target, launchRecord = null, { platform = PLATFORM } = {}) {
  const rawPath = String(target?.targetPath || target?.path || launchRecord?.targetPath || "").trim();
  const pid = Number(launchRecord?.pid) > 0 ? Number(launchRecord.pid) : null;
  if (platform === "darwin") {
    const bundle = collapseMacAppBundle(rawPath);
    const appName = /\.app$/i.test(bundle) ? path.basename(bundle, ".app") : "";
    if (appName && !PROTECTED_STOP_PROCESS_NAMES.has(appName.toLowerCase())) {
      return { appName, procName: appName, pid, targetPath: bundle || rawPath };
    }
    return pid ? { appName: "", procName: "", pid, targetPath: rawPath } : null;
  }
  if (platform === "win32") {
    let exePath = rawPath;
    if (/\.lnk$/i.test(exePath) && target?.targetPath) {
      exePath = target.targetPath;
    }
    const base = exePath ? path.basename(exePath, path.extname(exePath)) : "";
    const lower = base.toLowerCase();
    const safeProcName =
      base &&
      /\.(?:exe)$/i.test(exePath) &&
      !PROTECTED_STOP_PROCESS_NAMES.has(lower)
        ? base
        : "";
    if (!safeProcName && !pid) return null;
    return { appName: safeProcName, procName: safeProcName, pid, targetPath: exePath };
  }
  return pid ? { appName: "", procName: "", pid, targetPath: rawPath } : null;
}

/**
 * Gracefully close a desktop agent window/app (WM_CLOSE / AppleScript quit / SIGTERM).
 * Never force-kills so editors and chat clients can persist state cleanly.
 */
export async function stopDesktopTarget(
  descriptor,
  {
    platform = PLATFORM,
    env = process.env,
    execFileFn = execFileAsync,
    killFn = process.kill,
  } = {}
) {
  if (!descriptor || (!descriptor.appName && !descriptor.procName && !descriptor.pid)) {
    return { requested: false, closedCount: 0, method: "none" };
  }
  const cleanEnv = buildCleanGuiLaunchEnv(env);

  if (platform === "darwin") {
    if (descriptor.appName) {
      try {
        await execFileFn(
          "osascript",
          ["-e", "on run argv", "-e", "tell application (item 1 of argv) to quit", "-e", "end run", "--", descriptor.appName],
          { timeout: 6000, env: cleanEnv }
        );
        return { requested: true, closedCount: 1, method: "osascript_quit" };
      } catch {}
    }
    if (descriptor.pid) {
      try {
        killFn(descriptor.pid, "SIGTERM");
        return { requested: true, closedCount: 1, method: "sigterm" };
      } catch {}
    }
    return { requested: false, closedCount: 0, method: "none" };
  }

  if (platform === "win32") {
    const psScript = [
      "$ErrorActionPreference = 'SilentlyContinue';",
      "$name = [string]$env:LOCAL_MCP_STOP_PROC_NAME;",
      "$pidStr = [string]$env:LOCAL_MCP_STOP_PID;",
      "$selfPid = $PID;",
      "$targets = New-Object System.Collections.Generic.List[System.Diagnostics.Process];",
      "$seen = New-Object System.Collections.Generic.HashSet[int];",
      "if ($name) {",
      "  foreach ($p in @(Get-Process -Name $name -ErrorAction SilentlyContinue)) {",
      "    if ($p -and $p.Id -ne $selfPid -and $p.MainWindowHandle -ne 0 -and $seen.Add($p.Id)) { $targets.Add($p) }",
      "  }",
      "}",
      "if ($targets.Count -eq 0 -and $pidStr) {",
      "  $parsed = 0;",
      "  if ([int]::TryParse($pidStr, [ref]$parsed) -and $parsed -gt 4 -and $parsed -ne $selfPid) {",
      "    $p = Get-Process -Id $parsed -ErrorAction SilentlyContinue;",
      "    if ($p -and $p.MainWindowHandle -ne 0 -and $seen.Add($p.Id)) { $targets.Add($p) }",
      "  }",
      "}",
      "$closed = 0;",
      "foreach ($p in $targets) {",
      "  if ($p.CloseMainWindow()) { $closed += 1 }",
      "}",
      "Write-Output $closed;",
    ].join(" ");
    try {
      const { stdout } = await execFileFn(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
        {
          timeout: 8000,
          windowsHide: true,
          env: {
            ...cleanEnv,
            LOCAL_MCP_STOP_PROC_NAME: String(descriptor.procName || ""),
            LOCAL_MCP_STOP_PID: descriptor.pid ? String(descriptor.pid) : "",
          },
        }
      );
      const closedCount = Number.parseInt(String(stdout || "").trim(), 10) || 0;
      return { requested: closedCount > 0, closedCount, method: "win_wm_close" };
    } catch {
      return { requested: false, closedCount: 0, method: "win_wm_close" };
    }
  }

  if (descriptor.pid) {
    try {
      killFn(descriptor.pid, "SIGTERM");
      return { requested: true, closedCount: 1, method: "sigterm" };
    } catch {}
  }
  return { requested: false, closedCount: 0, method: "none" };
}

/**
 * Gracefully stop a running desktop agent app and refresh its availability probe.
 */
export async function stopAgentEngine({
  engine,
  provider = null,
  launchRecord = null,
  homeDir = os.homedir(),
  env = process.env,
  platform = PLATFORM,
  waitStopMs = 4000,
  pollIntervalMs = 400,
  existsSyncFn = existsSync,
  resolveTargetFn = resolveEngineLaunchTarget,
  stopTargetFn = stopDesktopTarget,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const cleanEngine = cleanEngineId(engine);
  if (!cleanEngine) {
    throw createStructuredError("Missing target engine.", { issue: ISSUE_CODES.NOT_INSTALLED });
  }
  if (provider && typeof provider.refreshProbe === "function") {
    await provider.refreshProbe({ force: true }).catch(() => {});
  }
  let probe = typeof provider?.probe === "function" ? provider.probe() : null;
  if (probe && !probe.desktopRunning && !probe.windowDetected && !probe.gatewayRunning) {
    return {
      ok: true,
      engine: cleanEngine,
      stopped: true,
      alreadyStopped: true,
      probe,
    };
  }

  const target = resolveTargetFn(cleanEngine, {
    probe,
    homeDir,
    env,
    platform,
    existsSyncFn,
  });
  const descriptor = resolveGracefulStopDescriptor(target, launchRecord, { platform });
  if (!descriptor) {
    throw createStructuredError(`Engine '${cleanEngine}' cannot be gracefully stopped automatically.`, {
      engine: cleanEngine,
      issue: probe?.issue || null,
    });
  }

  const stopRes = await stopTargetFn(descriptor, { platform, env });
  const maxWait = Math.max(0, Math.min(Number(waitStopMs) || 0, 12000));
  const stepMs = Math.max(50, Math.min(Number(pollIntervalMs) || 400, 1500));
  const deadline = Date.now() + maxWait;
  let stopped = false;

  if (provider && maxWait > 0) {
    while (Date.now() < deadline) {
      const waitSlice = Math.min(stepMs, Math.max(0, deadline - Date.now()));
      if (waitSlice > 0) await sleepFn(waitSlice);
      if (typeof provider.refreshProbe === "function") {
        await provider.refreshProbe({ force: true }).catch(() => {});
      }
      probe = typeof provider.probe === "function" ? provider.probe() : probe;
      if (!probe?.desktopRunning && !probe?.windowDetected) {
        stopped = true;
        break;
      }
    }
  } else {
    stopped = Boolean(stopRes?.requested);
  }

  return {
    ok: true,
    engine: cleanEngine,
    stopped,
    requested: Boolean(stopRes?.requested),
    alreadyStopped: false,
    method: stopRes?.method || "none",
    probe,
  };
}
