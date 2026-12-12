"use strict";

const { execFile, execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const { countActiveAgentTasks } = require("../src/core/update-state.cjs");

const execFileAsync = promisify(execFile);

function compareSemver(a, b) {
  const pa = String(a || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) {
      return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
    }
  }
  return 0;
}

function computeRuntimeAbi(pkg, electronVersion) {
  const electronMajor = String(electronVersion || "")
    .replace(/^[^\d]*/, "")
    .split(".")[0] || "0";
  const deps = Object.entries((pkg && pkg.dependencies) || {})
    .filter(([k]) => k !== "cloudflared")
    .sort(([a], [b]) => a.localeCompare(b));
  const digest = crypto.createHash("sha256").update(JSON.stringify(deps)).digest("hex").slice(0, 16);
  return `abi-e${electronMajor}-b4-${digest}`;
}

function computeMainProcessHash(appDir) {
  if (!appDir) return "";
  const h = crypto.createHash("sha256");
  for (const rel of ["desktop/main.cjs", "desktop/preload.cjs", "desktop/hot-updater.cjs"]) {
    const fp = path.join(appDir, rel);
    if (!fs.existsSync(fp)) return "";
    const norm = fs.readFileSync(fp, "utf8").replace(/\r\n/g, "\n");
    h.update(`${rel}:${norm.length}\n`);
    h.update(norm);
    h.update("\n");
  }
  for (const optRel of ["desktop/perf-profile.cjs", "desktop/runtime-manager.cjs", "desktop/device-icon.cjs", "desktop/mac-menu.cjs"]) {
    const optFile = path.join(appDir, optRel);
    if (fs.existsSync(optFile)) {
      const norm = fs.readFileSync(optFile, "utf8").replace(/\r\n/g, "\n");
      h.update(`${optRel}:${norm.length}\n`);
      h.update(norm);
      h.update("\n");
    }
  }
  return h.digest("hex").slice(0, 16);
}

function getHotUpdatePaths(dataDir) {
  const baseDir = path.join(dataDir, ".mcp-artifacts", "hot-update");
  return {
    baseDir,
    versionsDir: path.join(baseDir, "versions"),
    stagedFile: path.join(baseDir, "staged.json"),
    activeFile: path.join(baseDir, "active.json"),
  };
}

function hasRequiredRuntimePackages(modulesDir) {
  return (
    fs.existsSync(path.join(modulesDir, "@modelcontextprotocol")) &&
    fs.existsSync(path.join(modulesDir, "dotenv", "package.json"))
  );
}

function unlinkJunctionOrSymlink(linkPath) {
  try {
    fs.unlinkSync(linkPath);
  } catch (unlinkErr) {
    try {
      fs.rmdirSync(linkPath);
    } catch {
      throw unlinkErr;
    }
  }
}

function detachNestedSymlinks(dirPath) {
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    return;
  }
  for (const name of entries) {
    const childPath = path.join(dirPath, name);
    let st;
    try {
      st = fs.lstatSync(childPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      unlinkJunctionOrSymlink(childPath);
    } else if (st.isDirectory()) {
      detachNestedSymlinks(childPath);
    }
  }
}

function removeTreeSafe(targetPath) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    unlinkJunctionOrSymlink(targetPath);
    return;
  }
  if (st.isDirectory()) {
    detachNestedSymlinks(targetPath);
  }
  fs.rmSync(targetPath, { recursive: true, force: true });
}

function removeLinkOrDir(targetPath) {
  try {
    removeTreeSafe(targetPath);
  } catch {}
}

function safeRemoveDirSync(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return true;
  try {
    removeTreeSafe(dirPath);
    return !fs.existsSync(dirPath);
  } catch {
    return false;
  }
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function cleanupLegacyHotUpdateArtifacts(dataDir) {
  if (!dataDir) return { cleaned: false, removedPath: "" };
  const { baseDir } = getHotUpdatePaths(dataDir);
  if (!baseDir || !fs.existsSync(baseDir)) {
    return { cleaned: false, removedPath: "" };
  }
  const ok = safeRemoveDirSync(baseDir);
  return { cleaned: Boolean(ok), removedPath: baseDir };
}

function normalizeCmpPath(p, platform = process.platform) {
  if (!p) return "";
  const resolved = platform === "win32" ? path.win32.resolve(String(p)) : path.posix.resolve(String(p));
  const trimmed = resolved.replace(/[\\/]+$/, "");
  const clean = trimmed || resolved;
  return platform === "win32" ? clean.toLowerCase() : clean;
}

function isProtectedSystemOrUserRoot(
  targetPath,
  { platform = process.platform, env = process.env, homedir = os.homedir() } = {}
) {
  const raw = String(targetPath || "").trim();
  if (!raw || raw.includes("\0")) return true;
  if (/^\\\\[^\\]+\\[^\\]+[\\/]*$/.test(raw)) return true;

  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const resolved = pathApi.resolve(raw);
  const norm = normalizeCmpPath(resolved, platform);

  if (platform === "win32") {
    if (/^[a-z]:(?:\\)?$/i.test(resolved)) return true;
    const withoutDrive = resolved.replace(/^[a-z]:[\\/]?/i, "");
    const segs = withoutDrive.split(/[\\/]+/).filter(Boolean);
    if (segs.length < 2) {
      // Allow C:\Tools\... only at depth >= 2; reject C:\, C:\Users, C:\Windows, etc.
      return true;
    }
  } else {
    if (resolved === "/") return true;
    const segs = resolved.split("/").filter(Boolean);
    if (segs.length < 2) return true;
  }

  const protectedPaths = new Set();
  const addProtected = (p) => {
    if (!p) return;
    protectedPaths.add(normalizeCmpPath(p, platform));
  };

  const homeBases = Array.from(
    new Set([homedir, env.USERPROFILE, env.HOME].map((v) => String(v || "").trim()).filter(Boolean))
  );
  for (const hBase of homeBases) {
    addProtected(hBase);
    for (const sub of ["Desktop", "Downloads", "Documents", "Pictures", "Videos", "Music", "OneDrive", "Library"]) {
      addProtected(pathApi.join(hBase, sub));
    }
    if (platform === "win32") {
      addProtected(pathApi.join(hBase, "AppData"));
      addProtected(pathApi.join(hBase, "AppData", "Local"));
      addProtected(pathApi.join(hBase, "AppData", "Roaming"));
      addProtected(pathApi.join(hBase, "AppData", "Local", "Programs"));
    } else if (platform === "darwin") {
      addProtected(pathApi.join(hBase, "Applications"));
      addProtected(pathApi.join(hBase, "Library", "Application Support"));
    }
  }

  if (platform === "win32") {
    for (const envPath of [
      env.USERPROFILE,
      env.APPDATA,
      env.LOCALAPPDATA,
      env.ProgramFiles,
      env["ProgramFiles(x86)"],
      env.ProgramData,
      env.SystemRoot,
      env.TEMP,
      env.TMP,
      "C:\\Windows",
      "C:\\Program Files",
      "C:\\Program Files (x86)",
      "C:\\Users",
      "C:\\Users\\Public",
      "C:\\ProgramData",
    ]) {
      addProtected(envPath);
    }
    if (env.LOCALAPPDATA) {
      addProtected(pathApi.join(env.LOCALAPPDATA, "Programs"));
    }
  } else {
    for (const sysPath of [
      "/Applications",
      "/System",
      "/Library",
      "/Library/Application Support",
      "/Users",
      "/home",
      "/usr",
      "/bin",
      "/sbin",
      "/etc",
      "/var",
      "/tmp",
      env.TMPDIR,
    ]) {
      addProtected(sysPath);
    }
  }

  return protectedPaths.has(norm);
}

function validateSafeInstallDir(
  dirPath,
  {
    expectedMode = "installed",
    requireExistingMarkers = false,
    platform = process.platform,
    env = process.env,
    homedir = os.homedir(),
  } = {}
) {
  const raw = String(dirPath || "").trim();
  if (!raw) return { ok: false, reason: "empty_install_dir", resolved: "" };
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const resolved = pathApi.resolve(raw);
  if (isProtectedSystemOrUserRoot(resolved, { platform, env, homedir })) {
    return { ok: false, reason: "protected_or_shallow_path", resolved };
  }
  const fsPath = platform === process.platform ? resolved : path.resolve(raw);
  if (fs.existsSync(fsPath)) {
    try {
      const st = fs.lstatSync(fsPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, reason: "install_dir_not_real_directory", resolved };
      }
    } catch {
      return { ok: false, reason: "install_dir_stat_failed", resolved };
    }
  } else if (requireExistingMarkers) {
    return { ok: false, reason: "install_dir_missing", resolved };
  }
  if (requireExistingMarkers && expectedMode === "portable") {
    const hasFlag = fs.existsSync(path.join(fsPath, "portable.flag"));
    const hasExe = fs.existsSync(path.join(fsPath, "LocalMCP.exe"));
    const hasAppPkg = fs.existsSync(path.join(fsPath, "resources", "app", "package.json"));
    if (!hasFlag || !hasExe || !hasAppPkg) {
      return { ok: false, reason: "missing_portable_markers", resolved };
    }
  }
  return { ok: true, reason: "ok", resolved };
}

function validateSafeDataDir(
  dirPath,
  {
    requireExistingMarkers = false,
    platform = process.platform,
    env = process.env,
    homedir = os.homedir(),
  } = {}
) {
  const raw = String(dirPath || "").trim();
  if (!raw) return { ok: false, reason: "empty_data_dir", resolved: "" };
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const resolved = pathApi.resolve(raw);
  if (isProtectedSystemOrUserRoot(resolved, { platform, env, homedir })) {
    return { ok: false, reason: "protected_or_shallow_data_dir", resolved };
  }
  const fsPath = platform === process.platform ? resolved : path.resolve(raw);
  const base = pathApi.basename(resolved).toLowerCase();
  if (base !== "local-mcp" && base !== "data") {
    return { ok: false, reason: "unexpected_data_dir_name", resolved };
  }
  if (base === "data") {
    const parent = pathApi.dirname(resolved);
    const parentSafe = !isProtectedSystemOrUserRoot(parent, { platform, env, homedir });
    if (!parentSafe) {
      return { ok: false, reason: "portable_data_parent_protected", resolved };
    }
    const fsParent = platform === process.platform ? parent : path.dirname(fsPath);
    if (
      requireExistingMarkers &&
      !fs.existsSync(path.join(fsParent, "portable.flag")) &&
      !fs.existsSync(path.join(fsParent, "LocalMCP.exe"))
    ) {
      return { ok: false, reason: "portable_data_missing_parent_markers", resolved };
    }
  }
  if (fs.existsSync(fsPath)) {
    try {
      const st = fs.lstatSync(fsPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, reason: "data_dir_not_real_directory", resolved };
      }
    } catch {
      return { ok: false, reason: "data_dir_stat_failed", resolved };
    }
  }
  return { ok: true, reason: "ok", resolved };
}

function validateSafeMacAppBundle(appPath, { homedir = os.homedir(), requireExisting = false } = {}) {
  const raw = String(appPath || "").trim();
  if (!raw || raw.includes("\0")) return { ok: false, reason: "empty_app_path", resolved: "" };
  const resolved = path.posix.resolve(raw.replace(/\\/g, "/"));
  if (!resolved.endsWith(".app")) {
    return { ok: false, reason: "not_dot_app_bundle", resolved };
  }
  if (isProtectedSystemOrUserRoot(resolved, { platform: "darwin", env: {}, homedir })) {
    return { ok: false, reason: "protected_app_path", resolved };
  }
  if (requireExisting) {
    const fsPath = process.platform === "darwin" ? resolved : path.resolve(raw);
    if (!fs.existsSync(fsPath)) return { ok: false, reason: "app_bundle_missing", resolved };
    const st = fs.lstatSync(fsPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, reason: "app_bundle_not_real_directory", resolved };
    }
    if (!fs.existsSync(path.join(fsPath, "Contents", "MacOS"))) {
      return { ok: false, reason: "missing_contents_macos", resolved };
    }
  }
  return { ok: true, reason: "ok", resolved };
}

function validateArchiveEntryPath(entryName, destRoot) {
  const raw = String(entryName || "");
  if (!raw || raw.includes("\0")) {
    return { ok: false, reason: "empty_or_null_entry" };
  }
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, reason: "absolute_entry_path" };
  }
  const segs = raw.split(/[\\/]+/).filter(Boolean);
  if (segs.includes("..")) {
    return { ok: false, reason: "dotdot_traversal" };
  }
  const resolvedRoot = path.resolve(String(destRoot || "."));
  const resolvedDest = path.resolve(resolvedRoot, segs.join(path.sep));
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  const cmpDest = process.platform === "win32" ? resolvedDest.toLowerCase() : resolvedDest;
  const cmpPrefix = process.platform === "win32" ? prefix.toLowerCase() : prefix;
  if (cmpDest !== (process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot) && !cmpDest.startsWith(cmpPrefix)) {
    return { ok: false, reason: "escaped_destination" };
  }
  return { ok: true, resolvedDest };
}

function getUpdateCircuitPath(dataDir) {
  return dataDir ? path.join(dataDir, ".mcp-artifacts", "update-circuit.json") : "";
}

function readUpdateCircuitState(dataDir) {
  const fp = getUpdateCircuitPath(dataDir);
  const raw = fp ? readJsonSafe(fp) : null;
  if (!raw || typeof raw !== "object") {
    return { versions: {} };
  }
  return {
    versions: raw.versions && typeof raw.versions === "object" ? raw.versions : {},
  };
}

function writeJsonAtomicSafe(filePath, payload) {
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
  } catch {}
}

const UPDATE_BACKOFF_DELAYS_MS = [15 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000];

function recordUpdateApplyFailure(dataDir, version, reason = "", { nowMs = Date.now(), maxFailures = 3 } = {}) {
  const ver = String(version || "").replace(/^v/i, "").trim();
  if (!dataDir || !ver) return null;
  const state = readUpdateCircuitState(dataDir);
  const prev = state.versions[ver] || {};
  const failedAttempts = (Number(prev.failedAttempts) || 0) + 1;
  const circuitOpen = failedAttempts >= maxFailures;
  const delayMs = circuitOpen
    ? 24 * 60 * 60 * 1000
    : UPDATE_BACKOFF_DELAYS_MS[Math.min(failedAttempts - 1, UPDATE_BACKOFF_DELAYS_MS.length - 1)];
  const entry = {
    failedAttempts,
    lastFailedAt: nowMs,
    nextRetryAfter: circuitOpen ? Number.MAX_SAFE_INTEGER : nowMs + delayMs,
    lastReason: String(reason || "apply_failed"),
    circuitOpen,
  };
  state.versions[ver] = entry;
  writeJsonAtomicSafe(getUpdateCircuitPath(dataDir), state);
  return entry;
}

function recordUpdateApplySuccess(dataDir, version, { nowMs = Date.now() } = {}) {
  const ver = String(version || "").replace(/^v/i, "").trim();
  if (!dataDir) return;
  const state = readUpdateCircuitState(dataDir);
  if (ver && state.versions[ver]) {
    delete state.versions[ver];
  }
  state.lastSuccessVersion = ver || state.lastSuccessVersion || "";
  state.lastSuccessAt = nowMs;
  writeJsonAtomicSafe(getUpdateCircuitPath(dataDir), state);
}

function isUpdateBlockedByCircuit(dataDir, version, { nowMs = Date.now() } = {}) {
  const ver = String(version || "").replace(/^v/i, "").trim();
  if (!dataDir || !ver) return { blocked: false, reason: "" };
  const state = readUpdateCircuitState(dataDir);
  const entry = state.versions[ver];
  if (!entry || typeof entry !== "object") {
    return { blocked: false, reason: "" };
  }
  if (entry.circuitOpen) {
    return {
      blocked: true,
      circuitOpen: true,
      failedAttempts: Number(entry.failedAttempts) || 0,
      reason: `circuit_open:${entry.lastReason || "repeated_failure"}`,
    };
  }
  const nextRetry = Number(entry.nextRetryAfter) || 0;
  if (nextRetry > nowMs) {
    return {
      blocked: true,
      circuitOpen: false,
      failedAttempts: Number(entry.failedAttempts) || 0,
      nextRetryAfter: nextRetry,
      reason: `backoff_active:${entry.lastReason || "recent_failure"}`,
    };
  }
  return { blocked: false, reason: "" };
}

function computeDeterministicBucket(seed, targetVersion) {
  const input = `${String(seed || "localmcp-default")}:${String(targetVersion || "").trim()}`;
  const digest = crypto.createHash("sha256").update(input).digest();
  return digest.readUInt32BE(0) % 100;
}

function evaluateRolloutGate({
  targetVersion = "",
  rolloutPercent = 100,
  killSwitch = false,
  autoUpdateHalted = false,
  blockedVersions = [],
  bucketSeed = "localmcp-default",
  isManual = false,
} = {}) {
  const cleanVer = String(targetVersion || "").replace(/^v/i, "").trim();
  if (Boolean(killSwitch) || Boolean(autoUpdateHalted)) {
    return { allowed: false, reason: "kill_switch_active", bucket: null };
  }
  const blockedList = Array.isArray(blockedVersions)
    ? blockedVersions.map((v) => String(v || "").replace(/^v/i, "").trim()).filter(Boolean)
    : [];
  if (cleanVer && blockedList.includes(cleanVer)) {
    return { allowed: false, reason: "version_blocked", bucket: null };
  }
  if (isManual) {
    return { allowed: true, reason: "manual_override", bucket: null };
  }
  const pct =
    rolloutPercent === undefined || rolloutPercent === null || rolloutPercent === ""
      ? 100
      : Math.max(0, Math.min(100, Number(rolloutPercent)));
  if (!Number.isFinite(pct) || pct <= 0) {
    return { allowed: false, reason: "rollout_paused", bucket: null };
  }
  if (pct >= 100) {
    return { allowed: true, reason: "full_rollout", bucket: 0 };
  }
  const bucket = computeDeterministicBucket(bucketSeed, cleanVer);
  return {
    allowed: bucket < pct,
    reason: bucket < pct ? "in_rollout_cohort" : "outside_rollout_cohort",
    bucket,
    rolloutPercent: pct,
  };
}

function getBootHealthPath(dataDir) {
  return dataDir ? path.join(dataDir, ".mcp-artifacts", "boot-health.json") : "";
}

function recordBootAttempt(dataDir, version, { isHotRelaunch = false, nowMs = Date.now() } = {}) {
  const fp = getBootHealthPath(dataDir);
  if (!fp) return { consecutiveCrashes: 0 };
  const prev = readJsonSafe(fp) || {};
  const prevHealthy = prev.healthy !== false;
  const consecutiveCrashes = prevHealthy ? 0 : (Number(prev.consecutiveCrashes) || 0) + 1;
  const next = {
    version: String(version || ""),
    isHotRelaunch: Boolean(isHotRelaunch),
    healthy: false,
    startedAt: nowMs,
    consecutiveCrashes,
  };
  writeJsonAtomicSafe(fp, next);
  return next;
}

function markBootHealthy(dataDir, version, { nowMs = Date.now() } = {}) {
  const fp = getBootHealthPath(dataDir);
  if (!fp) return;
  const next = {
    version: String(version || ""),
    healthy: true,
    healthyAt: nowMs,
    consecutiveCrashes: 0,
  };
  writeJsonAtomicSafe(fp, next);
}

function isSafeIdleWindow({
  dataDir,
  startedAtMs,
  isWindowActive,
  now = new Date(),
  staleTaskMaxAgeMs = 6 * 60 * 60 * 1000,
}) {
  if (isWindowActive) {
    return { safe: false, reason: "window_active" };
  }
  const nowMs = now.getTime();
  if (nowMs - startedAtMs < 3 * 60 * 1000) {
    return { safe: false, reason: "recently_started" };
  }

  // Never interrupt fresh running or waiting cross-agent tasks; ignore zombie tasks older than staleTaskMaxAgeMs.
  const { activeTaskCount } = countActiveAgentTasks({
    dataDir,
    nowMs,
    staleTaskMaxAgeMs,
  });
  if (activeTaskCount > 0) {
    return { safe: false, reason: "active_agent_task", activeTaskCount };
  }

  // Require longer quiet window during daytime (20m) and shorter during off-peak night 01:00-06:59 (5m).
  const hour = now.getHours();
  const isOffPeak = hour >= 1 && hour < 7;
  const requiredQuietMs = isOffPeak ? 5 * 60 * 1000 : 20 * 60 * 1000;

  const auditFile = path.join(dataDir, ".mcp-audit", "actions.jsonl");
  try {
    if (fs.existsSync(auditFile)) {
      const mtimeMs = fs.statSync(auditFile).mtimeMs || 0;
      if (nowMs - mtimeMs < requiredQuietMs) {
        return { safe: false, reason: "recent_mcp_activity" };
      }
    }
  } catch {}

  return { safe: true, isOffPeak };
}

function isLegacyProgramFilesInstall(execPath = process.execPath, platform = process.platform, env = process.env) {
  if (platform !== "win32" || !execPath) return false;
  const norm = path.win32.normalize(String(execPath)).toLowerCase();
  const pfCandidates = [env.ProgramFiles, env["ProgramFiles(x86)"], "C:\\Program Files", "C:\\Program Files (x86)"]
    .filter(Boolean)
    .map((p) => {
      const clean = path.win32.normalize(String(p)).toLowerCase();
      return clean.endsWith("\\") ? clean : `${clean}\\`;
    });
  return pfCandidates.some((prefix) => norm.startsWith(prefix));
}

function resolveMacAppBundlePath(execPath = process.execPath) {
  if (!execPath) return "";
  const normalized = String(execPath).replace(/\\/g, "/");
  const idx = normalized.lastIndexOf(".app/Contents/MacOS/");
  if (idx <= 0) return "";
  return normalized.slice(0, idx + 4);
}

function isRunningFromMacDmgVolume(execPath = process.execPath, platform = process.platform) {
  if (platform !== "darwin" || !execPath) return false;
  const normalized = String(execPath).replace(/\\/g, "/");
  return normalized.startsWith("/Volumes/") && normalized.includes(".app/Contents/MacOS/");
}

function resolveMacDmgVolumePath(execPath = process.execPath, volumesDir = "/Volumes") {
  if (!execPath) return "";
  const normalized = String(execPath).replace(/\\/g, "/");
  const normRoot = String(volumesDir || "/Volumes").replace(/\\/g, "/").replace(/\/+$/, "");
  for (const prefix of [normRoot, "/Volumes"]) {
    if (prefix && normalized.startsWith(`${prefix}/`)) {
      const rest = normalized.slice(prefix.length + 1);
      const volName = rest.split("/")[0];
      if (volName) {
        return prefix === "/Volumes" ? `/Volumes/${volName}` : path.join(volumesDir, volName);
      }
    }
  }
  return "";
}

function ejectMountedLocalMcpDmgs({
  execPath = process.execPath,
  platform = process.platform,
  volumesDir = "/Volumes",
  spawnFn = spawn,
} = {}) {
  if (platform !== "darwin") {
    return { skipped: true, reason: "not_darwin", ejected: [] };
  }
  if (!volumesDir || !fs.existsSync(volumesDir)) {
    return { skipped: true, reason: "volumes_dir_missing", ejected: [] };
  }

  const runningVolPath = resolveMacDmgVolumePath(execPath, volumesDir);
  const runningVolName = runningVolPath ? path.basename(runningVolPath.replace(/\\/g, "/")) : "";
  const volumeNameRe = /^(本地智控|LocalMCP)(\s|$)/i;
  const ejected = [];
  const skippedVolumes = [];

  let entries = [];
  try {
    entries = fs.readdirSync(volumesDir, { withFileTypes: true });
  } catch {
    return { skipped: true, reason: "read_failed", ejected: [] };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!volumeNameRe.test(entry.name)) continue;
    if (runningVolName && entry.name === runningVolName) {
      skippedVolumes.push(entry.name);
      continue;
    }
    const volPath = volumesDir === "/Volumes" ? `/Volumes/${entry.name}` : path.join(volumesDir, entry.name);
    try {
      const child = spawnFn("/usr/bin/hdiutil", ["detach", volPath, "-quiet"], {
        stdio: "ignore",
        detached: true,
      });
      child?.unref?.();
      ejected.push(volPath);
    } catch {}
  }

  return { skipped: false, ejected, skippedVolumes };
}

function buildMacMoveFromDmgScript() {
  return [
    "#!/bin/sh",
    "i=0",
    "while [ \"$i\" -lt 120 ]; do",
    "  if ! kill -0 \"$__MCP_DMG_PID\" 2>/dev/null; then",
    "    break",
    "  fi",
    "  sleep 0.25",
    "  i=$((i + 1))",
    "done",
    "if [ -n \"$__MCP_DMG_SRC_APP\" ] && [ -d \"$__MCP_DMG_SRC_APP\" ] && [ -n \"$__MCP_DMG_TARGET_APP\" ]; then",
    "  case \"$__MCP_DMG_TARGET_APP\" in",
    "    /|/Applications|/System*|/Library*|\"$HOME\"|\"$HOME/Applications\"|\"\") exit 1 ;;",
    "    *.app) ;;",
    "    *) exit 1 ;;",
    "  esac",
    "  STAGE_APP=\"${__MCP_DMG_TARGET_APP}.staging.$$\"",
    "  BACKUP_APP=\"${__MCP_DMG_TARGET_APP}.bak.$$\"",
    "  rm -rf \"$STAGE_APP\" \"$BACKUP_APP\"",
    "  if /usr/bin/ditto \"$__MCP_DMG_SRC_APP\" \"$STAGE_APP\" && [ -d \"$STAGE_APP/Contents/MacOS\" ]; then",
    "    /usr/bin/xattr -cr \"$STAGE_APP\" 2>/dev/null || true",
    "    HAD_OLD=0",
    "    if [ -e \"$__MCP_DMG_TARGET_APP\" ]; then",
    "      if mv \"$__MCP_DMG_TARGET_APP\" \"$BACKUP_APP\"; then",
    "        HAD_OLD=1",
    "      else",
    "        rm -rf \"$STAGE_APP\"",
    "        exit 1",
    "      fi",
    "    fi",
    "    if mv \"$STAGE_APP\" \"$__MCP_DMG_TARGET_APP\"; then",
    "      rm -rf \"$BACKUP_APP\"",
    "      if [ \"$__MCP_DMG_TARGET_APP\" = \"/Applications/LocalMCP.app\" ] && [ -d \"/Applications/本地智控.app\" ]; then",
    "        rm -rf \"/Applications/本地智控.app\"",
    "      fi",
    "    else",
    "      rm -rf \"$__MCP_DMG_TARGET_APP\" \"$STAGE_APP\"",
    "      if [ \"$HAD_OLD\" = \"1\" ] && [ -d \"$BACKUP_APP\" ]; then",
    "        mv \"$BACKUP_APP\" \"$__MCP_DMG_TARGET_APP\"",
    "      fi",
    "    fi",
    "  else",
    "    rm -rf \"$STAGE_APP\"",
    "  fi",
    "fi",
    "if [ -n \"$__MCP_DMG_VOL\" ] && [ -d \"$__MCP_DMG_VOL\" ]; then",
    "  /usr/bin/hdiutil detach \"$__MCP_DMG_VOL\" -quiet 2>/dev/null || true",
    "fi",
    "if [ -d \"$__MCP_DMG_TARGET_APP\" ]; then",
    "  /usr/bin/open -n \"$__MCP_DMG_TARGET_APP\"",
    "fi",
    "rm -f \"$0\"",
  ].join("\n");
}

function launchMacDmgMoveToApplications({
  currentAppPath,
  volumePath,
  targetAppPath = "/Applications/LocalMCP.app",
  currentPid = process.pid,
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
} = {}) {
  if (!currentAppPath) {
    throw new Error("Unable to resolve current macOS .app path inside DMG.");
  }
  const safeTarget = validateSafeMacAppBundle(targetAppPath);
  if (!safeTarget.ok) {
    throw new Error(`Refusing unsafe macOS move target (${safeTarget.reason}): ${targetAppPath}`);
  }
  const scriptPath = path.join(tmpDir, `localmcp-dmg-move-${Date.now()}.sh`);
  fs.writeFileSync(scriptPath, buildMacMoveFromDmgScript() + "\n", { encoding: "utf8", mode: 0o700 });
  fs.chmodSync(scriptPath, 0o700);
  const child = spawnFn("/bin/sh", [scriptPath], {
    detached: true,
    stdio: "ignore",
    env: {
      ...env,
      __MCP_DMG_PID: String(currentPid),
      __MCP_DMG_SRC_APP: currentAppPath,
      __MCP_DMG_TARGET_APP: safeTarget.resolved,
      __MCP_DMG_VOL: volumePath || "",
    },
  });
  child?.unref?.();
  return { scriptPath, currentAppPath, targetAppPath: safeTarget.resolved, volumePath: volumePath || "" };
}

function getReconnectMarkerPath(dataDir) {
  return path.join(dataDir, ".mcp-artifacts", "reconnect-after-update.json");
}

function writeReconnectMarker(dataDir) {
  if (!dataDir) return;
  try {
    const markerPath = getReconnectMarkerPath(dataDir);
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify({ createdAt: Date.now() }), "utf8");
  } catch {}
}

function consumeReconnectMarker(dataDir, maxAgeMs = 180_000) {
  if (!dataDir) return false;
  const markerPath = getReconnectMarkerPath(dataDir);
  try {
    if (!fs.existsSync(markerPath)) return false;
    const raw = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    fs.rmSync(markerPath, { force: true });
    const ts = Number(raw?.createdAt) || 0;
    return ts > 0 && Date.now() - ts <= maxAgeMs;
  } catch {
    try { fs.rmSync(markerPath, { force: true }); } catch {}
    return false;
  }
}

function getPostUpdateMarkerPath(dataDir) {
  return path.join(dataDir, ".mcp-artifacts", "post-update-state.json");
}

function writePostUpdateMarker(
  dataDir,
  {
    targetVersion = "",
    previousVersion = "",
    summary = "",
    highlights = [],
    releaseUrl = "",
    showWindow = false,
  } = {}
) {
  if (!dataDir) return;
  try {
    const markerPath = getPostUpdateMarkerPath(dataDir);
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        targetVersion: String(targetVersion || "").trim(),
        previousVersion: String(previousVersion || "").trim(),
        summary: String(summary || "").trim(),
        highlights: Array.isArray(highlights) ? highlights.map(String).slice(0, 3) : [],
        releaseUrl: String(releaseUrl || "").trim(),
        showWindow: Boolean(showWindow),
        createdAt: Date.now(),
      }),
      "utf8"
    );
  } catch {}
}

function consumePostUpdateMarker(dataDir, maxAgeMs = 600_000) {
  if (!dataDir) return null;
  const markerPath = getPostUpdateMarkerPath(dataDir);
  try {
    if (!fs.existsSync(markerPath)) return null;
    const raw = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    fs.rmSync(markerPath, { force: true });
    const ts = Number(raw?.createdAt) || 0;
    if (ts <= 0 || Date.now() - ts > maxAgeMs) return null;
    return {
      targetVersion: String(raw?.targetVersion || "").trim(),
      previousVersion: String(raw?.previousVersion || "").trim(),
      summary: String(raw?.summary || "").trim(),
      highlights: Array.isArray(raw?.highlights) ? raw.highlights.map(String).slice(0, 3) : [],
      releaseUrl: String(raw?.releaseUrl || "").trim(),
      showWindow: Boolean(raw?.showWindow),
      createdAt: ts,
    };
  } catch {
    try { fs.rmSync(markerPath, { force: true }); } catch {}
    return null;
  }
}

function buildPsUpdaterSafetyHelpers() {
  return [
    "function Get-SafeEnvOrFolder([string]$envVal, [string]$specialFolder) {",
    "  if ($envVal -and $envVal.Trim()) { return $envVal.Trim().TrimEnd('\\') }",
    "  try { return ([Environment]::GetFolderPath($specialFolder)).TrimEnd('\\') } catch { return '' }",
    "}",
    "function Test-UnsafeRootPath([string]$p) {",
    "  if (-not $p -or -not $p.Trim()) { return $true }",
    "  try { $full = [System.IO.Path]::GetFullPath($p).TrimEnd('\\') } catch { return $true }",
    "  if ($full -match '^[A-Za-z]:$' -or $full -match '^\\\\\\\\[^\\\\]+\\\\[^\\\\]+$') { return $true }",
    "  $noDrive = $full -replace '^[A-Za-z]:\\\\?', ''",
    "  $segs = @($noDrive -split '[\\\\/]+' | Where-Object { $_ })",
    "  if ($segs.Count -lt 2) { return $true }",
    "  $protected = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)",
    "  $userProf = Get-SafeEnvOrFolder $env:USERPROFILE 'UserProfile'",
    "  if ($userProf) {",
    "    [void]$protected.Add($userProf)",
    "    foreach ($sub in @('Desktop','Downloads','Documents','Pictures','Videos','Music','OneDrive','AppData','AppData\\Local','AppData\\Roaming','AppData\\Local\\Programs')) {",
    "      [void]$protected.Add((Join-Path $userProf $sub))",
    "    }",
    "  }",
    "  foreach ($sf in @('Desktop','MyDocuments','ApplicationData','LocalApplicationData','ProgramFiles','ProgramFilesX86','CommonApplicationData','Windows')) {",
    "    $v = Get-SafeEnvOrFolder '' $sf",
    "    if ($v) { [void]$protected.Add($v) }",
    "  }",
    "  foreach ($ep in @($env:APPDATA, $env:LOCALAPPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData, $env:SystemRoot, $env:TEMP, $env:TMP)) {",
    "    if ($ep -and $ep.Trim()) { [void]$protected.Add($ep.Trim().TrimEnd('\\')) }",
    "  }",
    "  $la = Get-SafeEnvOrFolder $env:LOCALAPPDATA 'LocalApplicationData'",
    "  if ($la) { [void]$protected.Add((Join-Path $la 'Programs')) }",
    "  return $protected.Contains($full)",
    "}",
    "function Remove-SafeReparseOrTree([string]$targetPath) {",
    "  if (-not $targetPath -or (Test-UnsafeRootPath $targetPath)) { return }",
    "  if (-not (Test-Path -LiteralPath $targetPath)) { return }",
    "  $item = Get-Item -LiteralPath $targetPath -Force -ErrorAction SilentlyContinue",
    "  if (-not $item) { return }",
    "  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {",
    "    try {",
    "      if ($item.Attributes -band [IO.FileAttributes]::Directory) { [System.IO.Directory]::Delete($targetPath, $false) }",
    "      else { [System.IO.File]::Delete($targetPath) }",
    "    } catch {}",
    "    return",
    "  }",
    "  if ($item.PSIsContainer) {",
    "    Get-ChildItem -LiteralPath $targetPath -Force -ErrorAction SilentlyContinue | ForEach-Object {",
    "      Remove-SafeReparseOrTree $_.FullName",
    "    }",
    "    Remove-Item -LiteralPath $targetPath -Force -ErrorAction SilentlyContinue",
    "  } else {",
    "    Remove-Item -LiteralPath $targetPath -Force -ErrorAction SilentlyContinue",
    "  }",
    "}",
    "function Stop-LocalMcpProcessesInPrefix([string]$dirPath) {",
    "  if (-not $dirPath) { return }",
    "  $normPrefix = $dirPath.TrimEnd('\\').ToLowerInvariant() + '\\'",
    "  foreach ($procName in @('LocalMCP', 'cloudflared', 'frpc', 'Everything', 'cua-driver', 'node')) {",
    "    Get-Process -Name $procName -ErrorAction SilentlyContinue | ForEach-Object {",
    "      $procPath = ''",
    "      try { $procPath = [string]$_.Path } catch {}",
    "      if ($procPath -and $procPath.ToLowerInvariant().StartsWith($normPrefix)) {",
    "        Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue",
    "      }",
    "    }",
    "  }",
    "}",
    "function Invoke-SmokeTestExe([string]$exePath, [string]$tempRoot) {",
    "  if (-not $exePath -or -not (Test-Path -LiteralPath $exePath)) { return $false }",
    "  $smokeDir = Join-Path $tempRoot ('localmcp-smoke-' + [DateTime]::UtcNow.Ticks)",
    "  New-Item -ItemType Directory -Force -Path $smokeDir | Out-Null",
    "  try {",
    "    $psi = New-Object System.Diagnostics.ProcessStartInfo",
    "    $psi.FileName = $exePath",
    "    $psi.Arguments = '--smoke-test'",
    "    $psi.UseShellExecute = $false",
    "    $psi.RedirectStandardOutput = $true",
    "    $psi.RedirectStandardError = $true",
    "    $psi.CreateNoWindow = $true",
    "    $psi.EnvironmentVariables['LOCAL_MCP_SMOKE_DATA_DIR'] = $smokeDir",
    "    $p = [System.Diagnostics.Process]::Start($psi)",
    "    if (-not $p) { return $false }",
    "    $outTask = $p.StandardOutput.ReadToEndAsync()",
    "    $errTask = $p.StandardError.ReadToEndAsync()",
    "    if (-not $p.WaitForExit(25000)) {",
    "      try { $p.Kill() } catch {}",
    "      return $false",
    "    }",
    "    $p.WaitForExit()",
    "    $out = $outTask.Result",
    "    return ($p.ExitCode -eq 0 -and $out -and $out.Contains('MCP_DESKTOP_SMOKE_OK:'))",
    "  } catch {",
    "    return $false",
    "  } finally {",
    "    Remove-SafeReparseOrTree $smokeDir",
    "  }",
    "}",
    "function Write-CircuitFailure([string]$dataDir, [string]$ver, [string]$reason) {",
    "  if (-not $dataDir -or -not $ver) { return }",
    "  try {",
    "    $artDir = Join-Path $dataDir '.mcp-artifacts'",
    "    New-Item -ItemType Directory -Force -Path $artDir | Out-Null",
    "    $postMarker = Join-Path $artDir 'post-update-state.json'",
    "    if (Test-Path -LiteralPath $postMarker) { Remove-Item -LiteralPath $postMarker -Force -ErrorAction SilentlyContinue }",
    "    $cFile = Join-Path $artDir 'update-circuit.json'",
    "    $doc = @{ versions = @{} }",
    "    if (Test-Path -LiteralPath $cFile) {",
    "      try {",
    "        $parsed = Get-Content -LiteralPath $cFile -Raw -Encoding UTF8 | ConvertFrom-Json",
    "        if ($parsed -and $parsed.versions) {",
    "          foreach ($prop in $parsed.versions.PSObject.Properties) {",
    "            $doc.versions[$prop.Name] = @{",
    "              failedAttempts = [int]$prop.Value.failedAttempts;",
    "              lastFailedAt = [int64]$prop.Value.lastFailedAt;",
    "              nextRetryAfter = [int64]$prop.Value.nextRetryAfter;",
    "              lastReason = [string]$prop.Value.lastReason;",
    "              circuitOpen = [bool]$prop.Value.circuitOpen",
    "            }",
    "          }",
    "        }",
    "      } catch {}",
    "    }",
    "    $prev = $doc.versions[$ver]",
    "    $attempts = if ($prev) { [int]$prev.failedAttempts + 1 } else { 1 }",
    "    $open = $attempts -ge 3",
    "    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()",
    "    $delays = @(900000, 3600000, 21600000)",
    "    $dMs = if ($open) { 86400000 } else { $delays[[Math]::Min($attempts - 1, $delays.Length - 1)] }",
    "    $doc.versions[$ver] = @{",
    "      failedAttempts = $attempts;",
    "      lastFailedAt = $nowMs;",
    "      nextRetryAfter = if ($open) { [int64]9007199254740991 } else { $nowMs + $dMs };",
    "      lastReason = [string]$reason;",
    "      circuitOpen = $open",
    "    }",
    "    $tmp = \"$cFile.tmp\"",
    "    $jsonOut = [string]($doc | ConvertTo-Json -Depth 6)",
    "    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)",
    "    [System.IO.File]::WriteAllText($tmp, $jsonOut, $utf8NoBom)",
    "    Move-Item -LiteralPath $tmp -Destination $cFile -Force",
    "  } catch {}",
    "}",
  ];
}

function buildWindowsSilentUpdateScript() {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$targetPid = [int]$env:__MCP_UPD_PID",
    "$installer = $env:__MCP_UPD_INSTALLER",
    "$targetExe = $env:__MCP_UPD_TARGET_EXE",
    "$argsJson = $env:__MCP_UPD_ARGS_JSON",
    "$targetVer = ([string]$env:__MCP_UPD_VERSION).Trim()",
    ...buildPsUpdaterSafetyHelpers(),
    "$appData = Get-SafeEnvOrFolder $env:APPDATA 'ApplicationData'",
    "$localAppData = Get-SafeEnvOrFolder $env:LOCALAPPDATA 'LocalApplicationData'",
    "$tempRoot = if ($env:TEMP -and $env:TEMP.Trim()) { $env:TEMP.Trim() } else { [System.IO.Path]::GetTempPath() }",
    "$dataDir = if ($env:__MCP_UPD_DATA_DIR -and $env:__MCP_UPD_DATA_DIR.Trim()) { $env:__MCP_UPD_DATA_DIR.Trim() } elseif ($appData) { Join-Path $appData 'local-mcp' } else { '' }",
    "$logDir = if ($dataDir) { Join-Path $dataDir '.mcp-logs' } else { $tempRoot }",
    "New-Item -ItemType Directory -Force -Path $logDir | Out-Null",
    "$logFile = Join-Path $logDir 'win-updater.log'",
    "function Write-UpdLog([string]$msg) {",
    "  Add-Content -LiteralPath $logFile -Value (\"$([DateTime]::UtcNow.ToString('o')) $msg\") -Encoding UTF8 -ErrorAction SilentlyContinue",
    "}",
    "function Get-AppPkgVer([string]$dir) {",
    "  $pkgPath = Join-Path $dir 'resources\\app\\package.json'",
    "  if (-not (Test-Path -LiteralPath $pkgPath)) { return [version]'0.0.0' }",
    "  try {",
    "    $raw = (Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json).version",
    "    return [version](([string]$raw) -replace '^[^0-9]*', '')",
    "  } catch { return [version]'0.0.0' }",
    "}",
    "function Restore-LkgBackup([string]$lkgPath, [string]$destDir) {",
    "  if (-not $lkgPath -or -not (Test-Path -LiteralPath (Join-Path $lkgPath 'LocalMCP.exe')) -or (Test-UnsafeRootPath $destDir)) { return $false }",
    "  try {",
    "    Stop-LocalMcpProcessesInPrefix $destDir",
    "    Remove-SafeReparseOrTree $destDir",
    "    New-Item -ItemType Directory -Force -Path $destDir | Out-Null",
    "    Get-ChildItem -LiteralPath $lkgPath -Force | ForEach-Object {",
    "      Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $destDir $_.Name) -Recurse -Force -ErrorAction Stop",
    "    }",
    "    return (Test-Path -LiteralPath (Join-Path $destDir 'LocalMCP.exe'))",
    "  } catch { return $false }",
    "}",
    "Write-UpdLog \"[start] waiting for pid=$targetPid installer=$installer ver=$targetVer\"",
    "for ($i = 0; $i -lt 120; $i++) {",
    "  if ($targetPid -le 0 -or -not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }",
    "  Start-Sleep -Milliseconds 250",
    "}",
    "if ($installer -and (Test-Path -LiteralPath $installer) -and $localAppData) {",
    "  $canonicalDir = Join-Path $localAppData 'Programs\\LocalMCP'",
    "  $legacyLowerDir = Join-Path $localAppData 'Programs\\local-mcp'",
    "  $lkgDir = Join-Path $tempRoot ('localmcp-msi-lkg-' + [DateTime]::UtcNow.Ticks)",
    "  $hasLkg = $false",
    "  if ($installer -match '\\.msi$') {",
    "    if ((Test-Path -LiteralPath (Join-Path $canonicalDir 'LocalMCP.exe')) -and -not (Test-UnsafeRootPath $canonicalDir)) {",
    "      try {",
    "        New-Item -ItemType Directory -Force -Path $lkgDir | Out-Null",
    "        Get-ChildItem -LiteralPath $canonicalDir -Force | ForEach-Object {",
    "          Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $lkgDir $_.Name) -Recurse -Force -ErrorAction Stop",
    "        }",
    "        $hasLkg = Test-Path -LiteralPath (Join-Path $lkgDir 'LocalMCP.exe')",
    "      } catch { $hasLkg = $false }",
    "    }",
    "    Stop-LocalMcpProcessesInPrefix $canonicalDir",
    "    Stop-LocalMcpProcessesInPrefix $legacyLowerDir",
    "    $msiProc = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', $installer, 'REINSTALLMODE=amus', '/qn', '/norestart') -Wait -PassThru -WindowStyle Hidden",
    "    $msiCode = if ($msiProc) { [int]$msiProc.ExitCode } else { -1 }",
    "    Write-UpdLog \"[msiexec] finished exitCode=$msiCode\"",
    "    $canonExe = Join-Path $canonicalDir 'LocalMCP.exe'",
    "    $lowerExe = Join-Path $legacyLowerDir 'LocalMCP.exe'",
    "    $canonVer = Get-AppPkgVer $canonicalDir",
    "    $lowerVer = Get-AppPkgVer $legacyLowerDir",
    "    if ((Test-Path -LiteralPath $canonExe) -and ($canonVer -ge $lowerVer)) {",
    "      $installDir = $canonicalDir",
    "      $targetExe = $canonExe",
    "    } elseif (Test-Path -LiteralPath $lowerExe) {",
    "      $installDir = $legacyLowerDir",
    "      $targetExe = $lowerExe",
    "    } else {",
    "      $installDir = $canonicalDir",
    "      $targetExe = $canonExe",
    "    }",
    "    $installOk = ($msiCode -eq 0 -or $msiCode -eq 3010) -and (Test-Path -LiteralPath $targetExe)",
    "    if ($installOk) {",
    "      $smokeOk = Invoke-SmokeTestExe $targetExe $tempRoot",
    "      if (-not $smokeOk) {",
    "        Write-UpdLog \"[error] post-MSI smoke test failed for $targetExe\"",
    "        $installOk = $false",
    "        if ($hasLkg -and (Restore-LkgBackup $lkgDir $canonicalDir)) {",
    "          $installDir = $canonicalDir",
    "          $targetExe = $canonExe",
    "          Write-UpdLog \"[rollback] restored LKG snapshot to $canonicalDir\"",
    "        }",
    "        Write-CircuitFailure $dataDir $targetVer 'msi_smoke_test_failed'",
    "      }",
    "    } else {",
    "      Write-UpdLog \"[error] msiexec failed (exitCode=$msiCode); keeping/restoring LKG\"",
    "      if ($hasLkg -and (-not (Test-Path -LiteralPath $canonExe))) {",
    "        [void](Restore-LkgBackup $lkgDir $canonicalDir)",
    "        $installDir = $canonicalDir",
    "        $targetExe = $canonExe",
    "      }",
    "      Write-CircuitFailure $dataDir $targetVer \"msiexec_exit_$msiCode\"",
    "    }",
    "    if ($hasLkg) { Remove-SafeReparseOrTree $lkgDir }",
    "    if ($installOk) {",
    "      foreach ($candDir in @($canonicalDir, $legacyLowerDir)) {",
    "        if ($candDir -and (Test-Path -LiteralPath $candDir)) {",
    "          Get-ChildItem -LiteralPath $candDir -Filter 'Uninstall *.exe' -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue",
    "          $normDir = $candDir.TrimEnd('\\').ToLowerInvariant()",
    "          Get-ChildItem -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' -ErrorAction SilentlyContinue | ForEach-Object {",
    "            $props = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue",
    "            if ($props -and $props.WindowsInstaller -ne 1) {",
    "              $loc = ([string]$props.InstallLocation).Trim().Trim('\"').TrimEnd('\\').ToLowerInvariant()",
    "              $uninst = ([string]$props.UninstallString).Trim()",
    "              $isMsi = $uninst -match '(?i)msiexec'",
    "              if (-not $isMsi -and ($loc -eq $normDir -or ($uninst -and $uninst.ToLowerInvariant().Contains($normDir)))) {",
    "                Remove-Item -LiteralPath $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue",
    "              }",
    "            }",
    "          }",
    "        }",
    "      }",
    "      if ($targetExe -and (Test-Path -LiteralPath $targetExe)) {",
    "        try {",
    "          $wsh = New-Object -ComObject WScript.Shell",
    "          $hadDeadPubDesk = $false",
    "          foreach ($pubLnk in @('C:\\Users\\Public\\Desktop\\本地智控.lnk', 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\本地智控.lnk')) {",
    "            if (Test-Path -LiteralPath $pubLnk) {",
    "              $psc = $wsh.CreateShortcut($pubLnk)",
    "              $ptp = [string]$psc.TargetPath",
    "              if (-not $ptp -or -not (Test-Path -LiteralPath $ptp) -or ($ptp -ne $targetExe)) {",
    "                if ($pubLnk -like '*Desktop*') { $hadDeadPubDesk = $true }",
    "                Remove-Item -LiteralPath $pubLnk -Force -ErrorAction SilentlyContinue",
    "              }",
    "            }",
    "          }",
    "          $smLnk = Join-Path ([Environment]::GetFolderPath('Programs')) '本地智控.lnk'",
    "          $smSc = if (Test-Path -LiteralPath $smLnk) { $wsh.CreateShortcut($smLnk) } else { $null }",
    "          if (-not $smSc -or -not $smSc.TargetPath -or -not (Test-Path -LiteralPath $smSc.TargetPath) -or ($smSc.TargetPath -ne $targetExe)) {",
    "            if (Test-Path -LiteralPath $smLnk) { Remove-Item -LiteralPath $smLnk -Force -ErrorAction SilentlyContinue }",
    "            $nsc = $wsh.CreateShortcut($smLnk)",
    "            $nsc.TargetPath = $targetExe",
    "            $nsc.WorkingDirectory = $installDir",
    "            $nsc.IconLocation = \"$targetExe,0\"",
    "            $nsc.Save()",
    "          }",
    "          $dkLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) '本地智控.lnk'",
    "          $dkExists = Test-Path -LiteralPath $dkLnk",
    "          $dkTp = if ($dkExists) { [string]($wsh.CreateShortcut($dkLnk).TargetPath) } else { '' }",
    "          if (($dkExists -and (-not $dkTp -or -not (Test-Path -LiteralPath $dkTp) -or ($dkTp -ne $targetExe))) -or (-not $dkExists -and $hadDeadPubDesk)) {",
    "            if ($dkExists) { Remove-Item -LiteralPath $dkLnk -Force -ErrorAction SilentlyContinue }",
    "            $dsc = $wsh.CreateShortcut($dkLnk)",
    "            $dsc.TargetPath = $targetExe",
    "            $dsc.WorkingDirectory = $installDir",
    "            $dsc.IconLocation = \"$targetExe,0\"",
    "            $dsc.Save()",
    "          }",
    "        } catch {}",
    "      }",
    "      if (($installDir -eq $canonicalDir) -and (Test-Path -LiteralPath $legacyLowerDir) -and (Test-Path -LiteralPath $lowerExe) -and ($canonVer -ge $lowerVer) -and -not (Test-UnsafeRootPath $legacyLowerDir)) {",
    "        try {",
    "          Add-Type -AssemblyName Microsoft.VisualBasic -ErrorAction Stop",
    "          [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($legacyLowerDir, 'OnlyErrorDialogs', 'SendToRecycleBin')",
    "        } catch {",
    "          Remove-SafeReparseOrTree $legacyLowerDir",
    "        }",
    "        Write-UpdLog \"[cleanup] moved legacy lowercase dir to Recycle Bin: $legacyLowerDir\"",
    "      }",
    "    }",
    "  } else {",
    "    $exeProc = Start-Process -FilePath $installer -ArgumentList @('/S') -Wait -PassThru -WindowStyle Hidden",
    "    Write-UpdLog \"[nsis] finished exitCode=$($exeProc.ExitCode)\"",
    "  }",
    "  Start-Sleep -Milliseconds 400",
    "  if ($targetExe -and (Test-Path -LiteralPath $targetExe) -and ($env:__MCP_UPD_SKIP_RELAUNCH -ne '1')) {",
    "    $normInstPrefix = (Split-Path -Parent $targetExe).TrimEnd('\\').ToLowerInvariant() + '\\'",
    "    $running = Get-Process -Name 'LocalMCP' -ErrorAction SilentlyContinue | Where-Object {",
    "      $p = ''; try { $p = [string]$_.Path } catch {}; $p -and $p.ToLowerInvariant().StartsWith($normInstPrefix)",
    "    }",
    "    if (-not $running) {",
    "      $relaunchArgs = @()",
    "      if ($argsJson) { $relaunchArgs = @($argsJson | ConvertFrom-Json) }",
    "      if ($relaunchArgs.Count -gt 0) {",
    "        Start-Process -FilePath $targetExe -ArgumentList $relaunchArgs -WindowStyle Normal",
    "      } else {",
    "        Start-Process -FilePath $targetExe -WindowStyle Normal",
    "      }",
    "      Write-UpdLog \"[relaunch] launched $targetExe args=$($relaunchArgs -join ' ')\"",
    "    } else {",
    "      Write-UpdLog \"[relaunch] skipped because LocalMCP in $normInstPrefix is already running\"",
    "    }",
    "  } else {",
    "    Write-UpdLog \"[error] targetExe missing after install: $targetExe\"",
    "  }",
    "  Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue",
    "}",
    "if ($env:__MCP_UPD_VBS) { Remove-Item -LiteralPath $env:__MCP_UPD_VBS -Force -ErrorAction SilentlyContinue }",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
  ].join("\r\n");
}

function spawnDetachedWindowsPsScript({ scriptPath, env = process.env, spawnFn = spawn }) {
  const vbsPath = `${scriptPath}.vbs`;
  const vbsBody = [
    'Set sh = CreateObject("WScript.Shell")',
    'sh.Run "powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & WScript.Arguments(0) & """", 0, False',
  ].join("\r\n") + "\r\n";
  fs.writeFileSync(vbsPath, vbsBody, "ascii");
  const childEnv = { ...env, __MCP_UPD_VBS: vbsPath };
  delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
  delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;
  const child = spawnFn("wscript.exe", ["//B", "//NoLogo", vbsPath, scriptPath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: childEnv,
  });
  child?.unref?.();
  return { vbsPath, child };
}

function launchWindowsSilentInstaller({
  installerPath,
  currentPid = process.pid,
  relaunchArgs = [],
  targetVersion = "",
  dataDir = "",
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const targetExe = path.join(localAppData, "Programs", "LocalMCP", "LocalMCP.exe");
  const scriptPath = path.join(tmpDir, `localmcp-win-update-${Date.now()}.ps1`);
  fs.writeFileSync(scriptPath, "\uFEFF" + buildWindowsSilentUpdateScript() + "\r\n", "utf8");
  const { vbsPath } = spawnDetachedWindowsPsScript({
    scriptPath,
    spawnFn,
    env: {
      ...env,
      __MCP_UPD_PID: String(currentPid),
      __MCP_UPD_INSTALLER: installerPath,
      __MCP_UPD_TARGET_EXE: targetExe,
      __MCP_UPD_VERSION: String(targetVersion || ""),
      __MCP_UPD_DATA_DIR: String(dataDir || ""),
      __MCP_UPD_ARGS_JSON: JSON.stringify(Array.isArray(relaunchArgs) ? relaunchArgs : []),
    },
  });
  return { scriptPath, vbsPath, targetExe };
}

function buildWindowsPortableUpdateScript() {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$targetPid = [int]$env:__MCP_UPD_PID",
    "$zipPath = $env:__MCP_UPD_ZIP",
    "$installDir = ([string]$env:__MCP_UPD_INSTALL_DIR).Trim().TrimEnd('\\')",
    "$argsJson = $env:__MCP_UPD_ARGS_JSON",
    "$targetVer = ([string]$env:__MCP_UPD_VERSION).Trim()",
    ...buildPsUpdaterSafetyHelpers(),
    "$tempRoot = if ($env:TEMP -and $env:TEMP.Trim()) { $env:TEMP.Trim() } else { [System.IO.Path]::GetTempPath() }",
    "$stageDir = Join-Path $tempRoot (\"localmcp-portable-stage-\" + [DateTime]::UtcNow.Ticks)",
    "$backupDir = Join-Path $tempRoot (\"localmcp-portable-bak-\" + [DateTime]::UtcNow.Ticks)",
    "$dataDir = if ($installDir) { Join-Path $installDir 'data' } else { '' }",
    "$logDir = if ($dataDir) { Join-Path $dataDir '.mcp-logs' } else { $tempRoot }",
    "New-Item -ItemType Directory -Force -Path $logDir | Out-Null",
    "$logFile = Join-Path $logDir 'win-updater.log'",
    "function Write-UpdLog([string]$msg) {",
    "  Add-Content -LiteralPath $logFile -Value (\"$([DateTime]::UtcNow.ToString('o')) $msg\") -Encoding UTF8 -ErrorAction SilentlyContinue",
    "}",
    "Write-UpdLog \"[portable] waiting for pid=$targetPid zip=$zipPath ver=$targetVer\"",
    "for ($i = 0; $i -lt 120; $i++) {",
    "  if ($targetPid -le 0 -or -not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }",
    "  Start-Sleep -Milliseconds 250",
    "}",
    "$guardOk = $false",
    "if ($installDir -and -not (Test-UnsafeRootPath $installDir)) {",
    "  $instItem = Get-Item -LiteralPath $installDir -Force -ErrorAction SilentlyContinue",
    "  if ($instItem -and $instItem.PSIsContainer -and -not ($instItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {",
    "    if ((Test-Path -LiteralPath (Join-Path $installDir 'portable.flag')) -and (Test-Path -LiteralPath (Join-Path $installDir 'LocalMCP.exe')) -and (Test-Path -LiteralPath (Join-Path $installDir 'resources\\app\\package.json'))) {",
    "      $guardOk = $true",
    "    }",
    "  }",
    "}",
    "if (-not $guardOk) {",
    "  Write-UpdLog \"[portable][error] installDir failed safety/marker validation: $installDir\"",
    "  Write-CircuitFailure $dataDir $targetVer 'portable_install_dir_unsafe'",
    "} elseif ($zipPath -and (Test-Path -LiteralPath $zipPath)) {",
    "  $hadBackup = $false",
    "  try {",
    "    Add-Type -AssemblyName System.IO.Compression.FileSystem",
    "    New-Item -ItemType Directory -Force -Path $stageDir | Out-Null",
    "    $stagePrefix = [System.IO.Path]::GetFullPath($stageDir).TrimEnd('\\') + '\\'",
    "    $zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)",
    "    try {",
    "      foreach ($entry in $zip.Entries) {",
    "        $rawName = [string]$entry.FullName",
    "        if (-not $rawName) { continue }",
    "        if ($rawName.Contains('..') -or $rawName.StartsWith('/') -or $rawName.StartsWith('\\') -or ($rawName -match '^[A-Za-z]:')) {",
    "          throw \"Zip Slip entry rejected: $rawName\"",
    "        }",
    "        $unixMode = ([int64]$entry.ExternalAttributes -shr 16) -band 0xF000",
    "        if ($unixMode -eq 0xA000) {",
    "          throw \"Symlink entry rejected in portable zip: $rawName\"",
    "        }",
    "        $rel = $rawName.Replace('/', '\\').TrimStart('\\')",
    "        if (-not $rel) { continue }",
    "        $destFile = [System.IO.Path]::GetFullPath((Join-Path $stageDir $rel))",
    "        if (-not $destFile.StartsWith($stagePrefix, [StringComparison]::OrdinalIgnoreCase)) {",
    "          throw \"Zip Slip resolved path escaped stageDir: $rawName\"",
    "        }",
    "        if ($rawName.EndsWith('/') -or $rawName.EndsWith('\\')) {",
    "          New-Item -ItemType Directory -Force -Path $destFile | Out-Null",
    "        } else {",
    "          $parentDir = [System.IO.Path]::GetDirectoryName($destFile)",
    "          if ($parentDir) { New-Item -ItemType Directory -Force -Path $parentDir | Out-Null }",
    "          [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destFile, $true)",
    "        }",
    "      }",
    "    } finally {",
    "      $zip.Dispose()",
    "    }",
    "    $srcRoot = $stageDir",
    "    if (-not (Test-Path -LiteralPath (Join-Path $srcRoot 'LocalMCP.exe'))) {",
    "      $subExe = Get-ChildItem -LiteralPath $stageDir -Filter 'LocalMCP.exe' -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1",
    "      if ($subExe) { $srcRoot = $subExe.DirectoryName }",
    "    }",
    "    $stagedExe = Join-Path $srcRoot 'LocalMCP.exe'",
    "    $stagedMain = Join-Path $srcRoot 'resources\\app\\desktop\\main.cjs'",
    "    if (-not (Test-Path -LiteralPath $stagedExe) -or -not (Test-Path -LiteralPath $stagedMain)) {",
    "      throw 'Missing LocalMCP.exe or resources/app/desktop/main.cjs in staged archive'",
    "    }",
    "    if (-not (Invoke-SmokeTestExe $stagedExe $tempRoot)) {",
    "      throw 'Pre-swap smoke test failed on staged portable executable'",
    "    }",
    "    Stop-LocalMcpProcessesInPrefix $installDir",
    "    Start-Sleep -Milliseconds 300",
    "    New-Item -ItemType Directory -Force -Path $backupDir | Out-Null",
    "    Get-ChildItem -LiteralPath $installDir -Force -ErrorAction Stop | ForEach-Object {",
    "      if ($_.Name -ne 'data' -and $_.Name -ne 'portable.flag') {",
    "        if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) {",
    "          Remove-SafeReparseOrTree $_.FullName",
    "        } else {",
    "          Move-Item -LiteralPath $_.FullName -Destination (Join-Path $backupDir $_.Name) -Force -ErrorAction Stop",
    "        }",
    "      }",
    "    }",
    "    $hadBackup = $true",
    "    Get-ChildItem -LiteralPath $srcRoot -Force -ErrorAction Stop | ForEach-Object {",
    "      if ($_.Name -ne 'data') {",
    "        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $installDir $_.Name) -Recurse -Force -ErrorAction Stop",
    "      }",
    "    }",
    "    $flagPath = Join-Path $installDir 'portable.flag'",
    "    if (-not (Test-Path -LiteralPath $flagPath)) { Set-Content -LiteralPath $flagPath -Value \"portable=1`n\" -Encoding UTF8 }",
    "    $installedExe = Join-Path $installDir 'LocalMCP.exe'",
    "    if (-not (Invoke-SmokeTestExe $installedExe $tempRoot)) {",
    "      throw 'Post-copy smoke test failed on portable executable'",
    "    }",
    "    Write-UpdLog \"[portable] replaced app files preserving data/ and verified smoke test in $installDir\"",
    "  } catch {",
    "    Write-UpdLog \"[portable] update failed: $($_.Exception.Message)\"",
    "    if ($hadBackup -and (Test-Path -LiteralPath $backupDir)) {",
    "      Stop-LocalMcpProcessesInPrefix $installDir",
    "      Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue | ForEach-Object {",
    "        if ($_.Name -ne 'data' -and $_.Name -ne 'portable.flag') {",
    "          Remove-SafeReparseOrTree $_.FullName",
    "        }",
    "      }",
    "      Get-ChildItem -LiteralPath $backupDir -Force -ErrorAction SilentlyContinue | ForEach-Object {",
    "        Move-Item -LiteralPath $_.FullName -Destination (Join-Path $installDir $_.Name) -Force -ErrorAction SilentlyContinue",
    "      }",
    "      Write-UpdLog \"[portable][rollback] restored LKG backup into $installDir\"",
    "    }",
    "    Write-CircuitFailure $dataDir $targetVer $_.Exception.Message",
    "  }",
    "  Remove-SafeReparseOrTree $backupDir",
    "  Remove-SafeReparseOrTree $stageDir",
    "  Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue",
    "}",
    "$targetExe = Join-Path $installDir 'LocalMCP.exe'",
    "if ((Test-Path -LiteralPath $targetExe) -and ($env:__MCP_UPD_SKIP_RELAUNCH -ne '1')) {",
    "  $relaunchArgs = @()",
    "  if ($argsJson) { $relaunchArgs = @($argsJson | ConvertFrom-Json) }",
    "  if ($relaunchArgs.Count -gt 0) {",
    "    Start-Process -FilePath $targetExe -ArgumentList $relaunchArgs -WindowStyle Normal",
    "  } else {",
    "    Start-Process -FilePath $targetExe -WindowStyle Normal",
    "  }",
    "}",
    "if ($env:__MCP_UPD_VBS) { Remove-Item -LiteralPath $env:__MCP_UPD_VBS -Force -ErrorAction SilentlyContinue }",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
  ].join("\r\n");
}

function launchWindowsPortableUpdater({
  zipPath,
  currentPid = process.pid,
  installDir,
  relaunchArgs = [],
  targetVersion = "",
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (!zipPath || !installDir) {
    throw new Error("Missing zipPath or installDir for portable update.");
  }
  const safeCheck = validateSafeInstallDir(installDir, { expectedMode: "portable", env });
  if (!safeCheck.ok) {
    throw new Error(`Refusing unsafe portable installDir (${safeCheck.reason}): ${installDir}`);
  }
  const scriptPath = path.join(tmpDir, `localmcp-win-portable-update-${Date.now()}.ps1`);
  fs.writeFileSync(scriptPath, "\uFEFF" + buildWindowsPortableUpdateScript() + "\r\n", "utf8");
  const { vbsPath } = spawnDetachedWindowsPsScript({
    scriptPath,
    spawnFn,
    env: {
      ...env,
      __MCP_UPD_PID: String(currentPid),
      __MCP_UPD_ZIP: zipPath,
      __MCP_UPD_INSTALL_DIR: safeCheck.resolved,
      __MCP_UPD_VERSION: String(targetVersion || ""),
      __MCP_UPD_ARGS_JSON: JSON.stringify(Array.isArray(relaunchArgs) ? relaunchArgs : []),
    },
  });
  return { scriptPath, vbsPath, installDir: safeCheck.resolved, targetExe: path.join(safeCheck.resolved, "LocalMCP.exe") };
}

function healWindowsInstalledShortcuts({
  execPath = process.execPath,
  platform = process.platform,
  env = process.env,
  shellApi = null,
  dirs = {},
} = {}) {
  if (platform !== "win32" || !execPath || !shellApi || typeof shellApi.writeShortcutLink !== "function") {
    return { healed: false, reason: "unsupported" };
  }
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const canonicalDir = path.win32.normalize(path.join(localAppData, "Programs", "LocalMCP"));
  const normExec = path.win32.normalize(String(execPath));
  if (
    !normExec.toLowerCase().startsWith(`${canonicalDir.toLowerCase()}\\`) ||
    path.win32.basename(normExec).toLowerCase() !== "localmcp.exe" ||
    !fs.existsSync(execPath)
  ) {
    return { healed: false, reason: "not_canonical_installed_exe" };
  }

  const userProfile = env.USERPROFILE || os.homedir();
  const appData = env.APPDATA || path.join(userProfile, "AppData", "Roaming");
  const publicRoot = env.PUBLIC || "C:\\Users\\Public";
  const programData = env.ProgramData || "C:\\ProgramData";

  const userDesktopDir = dirs.userDesktopDir || path.join(userProfile, "Desktop");
  const userProgramsDir =
    dirs.userProgramsDir || path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs");
  const publicDesktopDir = dirs.publicDesktopDir || path.join(publicRoot, "Desktop");
  const publicProgramsDir =
    dirs.publicProgramsDir || path.join(programData, "Microsoft", "Windows", "Start Menu", "Programs");

  const shortcutFile = "本地智控.lnk";
  const userDesktopLnk = path.join(userDesktopDir, shortcutFile);
  const userStartMenuLnk = path.join(userProgramsDir, shortcutFile);
  const publicDesktopLnk = path.join(publicDesktopDir, shortcutFile);
  const publicStartMenuLnk = path.join(publicProgramsDir, shortcutFile);

  const inspectLnk = (lnkPath) => {
    if (!lnkPath || !fs.existsSync(lnkPath)) {
      return { exists: false, valid: false, target: "" };
    }
    try {
      const info = shellApi.readShortcutLink(lnkPath);
      const target = String(info?.target || "").trim();
      if (!target || !fs.existsSync(target)) {
        return { exists: true, valid: false, target };
      }
      const valid = path.win32.normalize(target).toLowerCase() === normExec.toLowerCase();
      return { exists: true, valid, target };
    } catch {
      return { exists: true, valid: false, target: "" };
    }
  };

  const workDir = path.dirname(execPath);
  const details = {
    target: execPath,
    cwd: workDir,
    icon: execPath,
    iconIndex: 0,
    description: "本地智控 (LocalMCP)",
    appUserModelId: "dev.localmcp.desktop",
  };

  const writeFreshShortcut = (lnkPath) => {
    fs.mkdirSync(path.dirname(lnkPath), { recursive: true });
    if (fs.existsSync(lnkPath)) {
      try {
        fs.unlinkSync(lnkPath);
      } catch {}
    }
    const ok = shellApi.writeShortcutLink(lnkPath, "create", details);
    return Boolean(ok);
  };

  const removedPublic = [];
  const removedDuplicates = [];
  const repaired = [];
  let hadBrokenPublicDesktop = false;

  for (const pubLnk of [publicDesktopLnk, publicStartMenuLnk]) {
    const st = inspectLnk(pubLnk);
    if (st.exists && !st.valid) {
      if (pubLnk === publicDesktopLnk) hadBrokenPublicDesktop = true;
      try {
        fs.unlinkSync(pubLnk);
        removedPublic.push(pubLnk);
      } catch {
        try {
          if (shellApi.writeShortcutLink(pubLnk, "replace", details)) {
            repaired.push(pubLnk);
            if (pubLnk === publicDesktopLnk) hadBrokenPublicDesktop = false;
          }
        } catch {}
      }
    }
  }

  let hadDuplicateUserDesktop = false;
  const duplicateRe = /^(?:本地智控|LocalMCP)\s*\(\d+\)\.lnk$/i;
  for (const dirPath of [userDesktopDir, userProgramsDir]) {
    if (!dirPath || !fs.existsSync(dirPath)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dirPath);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!duplicateRe.test(name)) continue;
      const dupPath = path.join(dirPath, name);
      const st = inspectLnk(dupPath);
      const isOwnedOrBroken =
        !st.target ||
        !fs.existsSync(st.target) ||
        st.valid ||
        /localmcp\.exe$/i.test(path.win32.basename(st.target));
      if (!isOwnedOrBroken) continue;
      try {
        fs.unlinkSync(dupPath);
        removedDuplicates.push(dupPath);
        if (dirPath === userDesktopDir) hadDuplicateUserDesktop = true;
      } catch {}
    }
  }

  const smState = inspectLnk(userStartMenuLnk);
  if (!smState.exists || !smState.valid) {
    try {
      if (writeFreshShortcut(userStartMenuLnk)) {
        repaired.push(userStartMenuLnk);
      }
    } catch {}
  }

  const dkState = inspectLnk(userDesktopLnk);
  if (
    (dkState.exists && !dkState.valid) ||
    (!dkState.exists && (hadBrokenPublicDesktop || hadDuplicateUserDesktop))
  ) {
    try {
      if (writeFreshShortcut(userDesktopLnk)) {
        repaired.push(userDesktopLnk);
      }
    } catch {}
  }

  return {
    healed: repaired.length > 0 || removedPublic.length > 0 || removedDuplicates.length > 0,
    repaired,
    removedPublic,
    removedDuplicates,
  };
}

function cleanupLegacyProgramFilesInstall({
  execPath = process.execPath,
  dataDir,
  platform = process.platform,
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (platform !== "win32" || !dataDir) return { triggered: false, reason: "non_win32" };
  if (isLegacyProgramFilesInstall(execPath, platform, env)) {
    return { triggered: false, reason: "still_running_in_program_files" };
  }
  const flagPath = path.join(dataDir, ".mcp-artifacts", "legacy-pf-cleanup-attempted.flag");
  if (fs.existsSync(flagPath)) {
    return { triggered: false, reason: "already_attempted" };
  }
  const pfDir = path.join(env.ProgramFiles || "C:\\Program Files", "LocalMCP");
  const legacyUninstaller = path.join(pfDir, "Uninstall LocalMCP.exe");
  const legacyExe = path.join(pfDir, "LocalMCP.exe");
  if (!fs.existsSync(legacyUninstaller) && !fs.existsSync(legacyExe)) {
    return { triggered: false, reason: "no_legacy_uninstaller" };
  }

  fs.mkdirSync(path.dirname(flagPath), { recursive: true });
  fs.writeFileSync(flagPath, `${new Date().toISOString()}\n`, "utf8");

  const psLines = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$uninst = $env:__MCP_LEGACY_UNINST",
    "$currentExe = $env:__MCP_CURRENT_EXE",
    "$flagFile = $env:__MCP_CLEANUP_FLAG",
    "if ($uninst -and (Test-Path -LiteralPath $uninst)) {",
    "  try { Start-Process -FilePath $uninst -ArgumentList @('/S') -Wait -WindowStyle Hidden -ErrorAction Stop } catch {}",
    "}",
    "if ($currentExe -and (Test-Path -LiteralPath $currentExe)) {",
    "  $wsh = New-Object -ComObject WScript.Shell",
    "  $userLnks = @(",
    "    (Join-Path ([Environment]::GetFolderPath('Desktop')) '本地智控.lnk'),",
    "    (Join-Path ([Environment]::GetFolderPath('Programs')) '本地智控.lnk'),",
    "    'C:\\Users\\Public\\Desktop\\本地智控.lnk',",
    "    'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\本地智控.lnk'",
    "  )",
    "  foreach ($lnk in $userLnks) {",
    "    if (Test-Path -LiteralPath $lnk) {",
    "      $sc = $wsh.CreateShortcut($lnk)",
    "      if ($sc.TargetPath -match 'Program Files\\\\LocalMCP') {",
    "        try {",
    "          $sc.TargetPath = $currentExe",
    "          $sc.WorkingDirectory = Split-Path -Parent $currentExe",
    "          $sc.Save()",
    "        } catch {}",
    "      }",
    "    }",
    "  }",
    "  $userDeskLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) '本地智控.lnk'",
    "  if (-not (Test-Path -LiteralPath $userDeskLnk) -and -not (Test-Path -LiteralPath 'C:\\Users\\Public\\Desktop\\本地智控.lnk')) {",
    "    try {",
    "      $sc = $wsh.CreateShortcut($userDeskLnk)",
    "      $sc.TargetPath = $currentExe",
    "      $sc.WorkingDirectory = Split-Path -Parent $currentExe",
    "      $sc.Save()",
    "    } catch {}",
    "  }",
    "}",
    "if ($flagFile -and (-not $uninst -or -not (Test-Path -LiteralPath $uninst))) {",
    "  Set-Content -LiteralPath $flagFile -Value ([DateTime]::UtcNow.ToString('o')) -Encoding UTF8 -ErrorAction SilentlyContinue",
    "}",
    "if ($env:__MCP_UPD_VBS) { Remove-Item -LiteralPath $env:__MCP_UPD_VBS -Force -ErrorAction SilentlyContinue }",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
  ].join("\r\n");

  const scriptPath = path.join(tmpDir, `localmcp-legacy-cleanup-${Date.now()}.ps1`);
  fs.writeFileSync(scriptPath, "\uFEFF" + psLines + "\r\n", "utf8");
  const { vbsPath } = spawnDetachedWindowsPsScript({
    scriptPath,
    spawnFn,
    env: {
      ...env,
      __MCP_LEGACY_UNINST: legacyUninstaller,
      __MCP_CURRENT_EXE: execPath,
      __MCP_CLEANUP_FLAG: flagPath,
    },
  });
  return { triggered: true, scriptPath, vbsPath, legacyUninstaller };
}

function cleanupLegacyNsisUserInstall({
  execPath = process.execPath,
  dataDir,
  platform = process.platform,
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (platform !== "win32" || !dataDir || !execPath) return { triggered: false, reason: "non_win32" };
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const canonicalDirHost = path.join(localAppData, "Programs", "LocalMCP");
  const canonicalDirWin = path.win32.normalize(canonicalDirHost);
  const legacyLowerHost = path.join(localAppData, "Programs", "local-mcp");
  const legacyLowerWin = path.win32.normalize(legacyLowerHost);
  const normExec = path.win32.normalize(String(execPath)).toLowerCase();
  if (!normExec.startsWith(`${canonicalDirWin.toLowerCase()}\\`)) {
    return { triggered: false, reason: "not_running_in_canonical_dir" };
  }
  if (!fs.existsSync(legacyLowerHost) && !fs.existsSync(legacyLowerWin)) {
    return { triggered: false, reason: "no_legacy_lowercase_user_dir" };
  }
  try {
    const curPkg = JSON.parse(fs.readFileSync(path.join(canonicalDirHost, "resources", "app", "package.json"), "utf8"));
    const legPkg = JSON.parse(fs.readFileSync(path.join(legacyLowerHost, "resources", "app", "package.json"), "utf8"));
    if (curPkg?.version && legPkg?.version && compareSemver(legPkg.version, curPkg.version) > 0) {
      return { triggered: false, reason: "legacy_dir_has_newer_version" };
    }
  } catch {}

  const psLines = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$legacyDir = $env:__MCP_LEGACY_NSIS_DIR",
    "$currentExe = $env:__MCP_CURRENT_EXE",
    "if ($legacyDir -and (Test-Path -LiteralPath $legacyDir)) {",
    "  $normDir = $legacyDir.TrimEnd('\\').ToLowerInvariant()",
    "  Get-ChildItem -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' -ErrorAction SilentlyContinue | ForEach-Object {",
    "    $props = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue",
    "    if ($props -and $props.WindowsInstaller -ne 1) {",
    "      $loc = ([string]$props.InstallLocation).Trim().Trim('\"').TrimEnd('\\').ToLowerInvariant()",
    "      $uninst = ([string]$props.UninstallString).Trim()",
    "      $isMsi = $uninst -match '(?i)msiexec'",
    "      if (-not $isMsi -and ($loc -eq $normDir -or ($uninst -and $uninst.ToLowerInvariant().Contains($normDir)))) {",
    "        Remove-Item -LiteralPath $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue",
    "      }",
    "    }",
    "  }",
    "  if ($currentExe -and (Test-Path -LiteralPath $currentExe)) {",
    "    try {",
    "      $wsh = New-Object -ComObject WScript.Shell",
    "      foreach ($lnk in @((Join-Path ([Environment]::GetFolderPath('Desktop')) '本地智控.lnk'), (Join-Path ([Environment]::GetFolderPath('Programs')) '本地智控.lnk'))) {",
    "        if (Test-Path -LiteralPath $lnk) {",
    "          $sc = $wsh.CreateShortcut($lnk)",
    "          if ($sc.TargetPath -match '(?i)Programs\\\\local-mcp\\\\LocalMCP\\.exe$') {",
    "            $sc.TargetPath = $currentExe",
    "            $sc.WorkingDirectory = Split-Path -Parent $currentExe",
    "            $sc.Save()",
    "          }",
    "        }",
    "      }",
    "    } catch {}",
    "  }",
    "  try {",
    "    Add-Type -AssemblyName Microsoft.VisualBasic -ErrorAction Stop",
    "    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($legacyDir, 'OnlyErrorDialogs', 'SendToRecycleBin')",
    "  } catch {",
    "    Remove-Item -LiteralPath $legacyDir -Recurse -Force -ErrorAction SilentlyContinue",
    "  }",
    "}",
    "if ($env:__MCP_UPD_VBS) { Remove-Item -LiteralPath $env:__MCP_UPD_VBS -Force -ErrorAction SilentlyContinue }",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
  ].join("\r\n");

  const scriptPath = path.join(tmpDir, `localmcp-legacy-nsis-cleanup-${Date.now()}.ps1`);
  fs.writeFileSync(scriptPath, "\uFEFF" + psLines + "\r\n", "utf8");
  const { vbsPath } = spawnDetachedWindowsPsScript({
    scriptPath,
    spawnFn,
    env: {
      ...env,
      __MCP_LEGACY_NSIS_DIR: legacyLowerWin,
      __MCP_CURRENT_EXE: execPath,
    },
  });
  return { triggered: true, scriptPath, vbsPath, legacyDir: legacyLowerWin };
}

function isInsideBoundaryPath(rootReal, candidatePath) {
  const cmpRoot = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
  const cmpCand = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
  const sep = path.sep;
  const prefix = cmpRoot.endsWith(sep) ? cmpRoot : cmpRoot + sep;
  return cmpCand === cmpRoot || cmpCand.startsWith(prefix);
}

/**
 * Recursively verify with native Node fs.promises lstat/realpath that no symlink escapes rootDir.
 */
async function assertNoEscapingSymlinks(rootDir) {
  const rootReal = await fs.promises.realpath(rootDir);
  const stack = [rootDir];
  while (stack.length > 0) {
    const curDir = stack.pop();
    const entries = await fs.promises.readdir(curDir);
    for (const name of entries) {
      const fullPath = path.join(curDir, name);
      const st = await fs.promises.lstat(fullPath);
      if (st.isSymbolicLink()) {
        let linkTarget = "";
        try {
          linkTarget = await fs.promises.readlink(fullPath);
        } catch (err) {
          throw new Error(`mac_invalid_bundle_or_symlink: unable to inspect symlink (${err?.message || err})`);
        }
        const syntacticTarget = path.resolve(path.dirname(fullPath), linkTarget);
        if (!isInsideBoundaryPath(rootDir, syntacticTarget) && !isInsideBoundaryPath(rootReal, syntacticTarget)) {
          throw new Error(`mac_invalid_bundle_or_symlink: symlink target escapes staging root (${name} -> ${linkTarget})`);
        }
        try {
          const resolvedTarget = await fs.promises.realpath(fullPath);
          if (!isInsideBoundaryPath(rootReal, resolvedTarget)) {
            throw new Error(`mac_invalid_bundle_or_symlink: resolved symlink escapes staging root (${name})`);
          }
        } catch (err) {
          if (err?.message?.startsWith("mac_invalid_bundle_or_symlink:")) throw err;
          throw new Error(`mac_invalid_bundle_or_symlink: dangling or invalid symlink (${name})`);
        }
      } else if (st.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
}

async function findStagedMacAppBundle(stageDir) {
  const queue = [{ dir: stageDir, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    const entries = await fs.promises.readdir(dir);
    for (const name of entries) {
      const fullPath = path.join(dir, name);
      const st = await fs.promises.lstat(fullPath);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (name.endsWith(".app") && depth <= 2) {
        return fullPath;
      }
      if (depth < 2) {
        queue.push({ dir: fullPath, depth: depth + 1 });
      }
    }
  }
  return "";
}

async function runMacStagedBundleSmokeTest(appBundlePath, { signal = null, spawnFn = spawn, timeoutMs = 25000 } = {}) {
  const macOsDir = path.join(appBundlePath, "Contents", "MacOS");
  if (!fs.existsSync(macOsDir) || !fs.existsSync(path.join(appBundlePath, "Contents", "Resources", "app", "desktop", "main.cjs"))) {
    throw new Error("mac_invalid_bundle_or_symlink: missing Contents/MacOS or Contents/Resources/app/desktop/main.cjs");
  }
  const bins = (await fs.promises.readdir(macOsDir)).filter((name) => {
    try {
      const p = path.join(macOsDir, name);
      const st = fs.lstatSync(p);
      if (!st.isFile() || st.isSymbolicLink()) return false;
      return process.platform === "win32" || Boolean(st.mode & 0o111);
    } catch {
      return false;
    }
  });
  if (bins.length === 0) {
    throw new Error("mac_invalid_bundle_or_symlink: no executable binary inside Contents/MacOS");
  }
  const smokeExe = path.join(macOsDir, bins[0]);
  const smokeTmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "localmcp-mac-smoke-"));
  const smokeDataDir = path.join(smokeTmp, "data");
  const smokeHomeDir = path.join(smokeTmp, "home");
  await fs.promises.mkdir(smokeDataDir, { recursive: true });
  await fs.promises.mkdir(smokeHomeDir, { recursive: true });

  const childEnv = {
    ...process.env,
    LOCAL_MCP_SMOKE_DATA_DIR: smokeDataDir,
    HOME: smokeHomeDir,
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
  delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;

  let stdoutBuf = "";
  let stderrBuf = "";
  try {
    const exitCode = await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const child = spawnFn(smokeExe, ["--smoke-test"], {
        cwd: macOsDir,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let timer = null;
      const onAbort = () => {
        if (timer) clearTimeout(timer);
        try {
          child.kill("SIGKILL");
        } catch {}
        reject(new Error("aborted"));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        try {
          child.kill("SIGKILL");
        } catch {}
        reject(new Error("mac_pre_swap_smoke_failed: staged --smoke-test timed out"));
      }, timeoutMs);
      timer.unref?.();
      child.stdout?.on("data", (c) => {
        stdoutBuf += String(c);
      });
      child.stderr?.on("data", (c) => {
        stderrBuf += String(c);
      });
      child.once("error", (err) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(err);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(code ?? 1);
      });
    });
    if (exitCode !== 0 || !stdoutBuf.includes("MCP_DESKTOP_SMOKE_OK:")) {
      const detail = (stderrBuf || stdoutBuf || "").trim().split(/\r?\n/).pop() || `exit=${exitCode}`;
      throw new Error(`mac_pre_swap_smoke_failed: ${detail}`);
    }
  } finally {
    safeRemoveDirSync(smokeTmp);
  }
}

/**
 * In-process Stage 1 macOS pre-staging: extract .zip with ditto, validate symlink containment with native lstat/realpath,
 * strip quarantine with xattr, validate bundle layout, and run staged --smoke-test while live app stays running.
 */
async function prestageMacZipUpdate({
  zipPath,
  stageDir,
  runSmokeCheck = true,
  signal = null,
  execFileFn = execFileAsync,
  spawnFn = spawn,
  smokeCheckFn = null,
} = {}) {
  if (!zipPath || !fs.existsSync(zipPath)) {
    throw new Error("mac_zip_missing: update archive not found for pre-staging");
  }
  if (!stageDir) {
    throw new Error("mac_stage_dir_missing: stageDir is required");
  }

  // 1. Optional zipinfo Zip Slip precheck when zipinfo binary is available
  try {
    const zipRes = await execFileFn("zipinfo", ["-1", zipPath], { signal, maxBuffer: 8 * 1024 * 1024 });
    const lines = String(zipRes?.stdout || "").split(/\r?\n/).filter(Boolean);
    for (const entry of lines) {
      const check = validateArchiveEntryPath(entry, stageDir);
      if (!check.ok) {
        throw new Error(`mac_zip_slip_or_extract_failed: unsafe archive entry (${entry}: ${check.reason})`);
      }
    }
  } catch (err) {
    if (err?.message?.startsWith("mac_zip_slip") || signal?.aborted) throw err;
  }

  safeRemoveDirSync(stageDir);
  await fs.promises.mkdir(stageDir, { recursive: true });

  try {
    await execFileFn("/usr/bin/ditto", ["-x", "-k", zipPath, stageDir], {
      signal,
      maxBuffer: 8 * 1024 * 1024,
    });
    await assertNoEscapingSymlinks(stageDir);

    const stagedAppBundlePath = await findStagedMacAppBundle(stageDir);
    if (
      !stagedAppBundlePath ||
      !fs.existsSync(path.join(stagedAppBundlePath, "Contents", "MacOS")) ||
      !fs.existsSync(path.join(stagedAppBundlePath, "Contents", "Resources", "app", "desktop", "main.cjs"))
    ) {
      throw new Error("mac_invalid_bundle_or_symlink: incomplete .app bundle in archive");
    }

    try {
      await execFileFn("/usr/bin/xattr", ["-cr", stagedAppBundlePath], { signal });
    } catch {}

    if (runSmokeCheck) {
      if (typeof smokeCheckFn === "function") {
        await smokeCheckFn(stagedAppBundlePath, { signal });
      } else {
        await runMacStagedBundleSmokeTest(stagedAppBundlePath, { signal, spawnFn });
      }
    }
    return { ok: true, stageDir, stagedAppBundlePath };
  } catch (err) {
    safeRemoveDirSync(stageDir);
    throw err;
  }
}

/**
 * Single-flight re-entrancy guard for applying prepared full updates.
 * Releases lock if aborted/cancelled/failed before spawning external updater; preserves lock once updater runs until exit.
 */
async function applyPreparedFullUpdateLocked(lockTarget, runApply) {
  if (!lockTarget || typeof lockTarget !== "object") {
    throw new Error("lockTarget is required");
  }
  if (lockTarget._applyingUpdate) {
    return { ok: false, skipped: true, reason: "apply_in_progress" };
  }
  lockTarget._applyingUpdate = true;
  let keepLockUntilQuit = false;
  try {
    const res = await runApply(() => {
      keepLockUntilQuit = true;
    });
    if (res && res.launchedInstaller) {
      keepLockUntilQuit = true;
    }
    return res;
  } finally {
    if (!keepLockUntilQuit) {
      lockTarget._applyingUpdate = false;
    }
  }
}

function buildMacSilentUpdateScript() {
  return [
    "#!/bin/sh",
    "mac_log() {",
    "  if [ -n \"$__MCP_UPD_DATA_DIR\" ]; then",
    "    mkdir -p \"$__MCP_UPD_DATA_DIR/.mcp-logs\" 2>/dev/null || true",
    "    TS=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf 'unknown-time')",
    "    printf '%s %s\\n' \"$TS\" \"$1\" >> \"$__MCP_UPD_DATA_DIR/.mcp-logs/mac-updater.log\" 2>/dev/null || true",
    "  fi",
    "}",
    "mac_log \"updater_started pid=${__MCP_UPD_PID:-0} app=${__MCP_UPD_APP:-none} staged=${__MCP_UPD_STAGED_APP:-none} ver=${__MCP_UPD_VERSION:-unknown}\"",
    "i=0",
    "while [ \"$i\" -lt 120 ]; do",
    "  if [ -z \"$__MCP_UPD_PID\" ] || ! kill -0 \"$__MCP_UPD_PID\" 2>/dev/null; then",
    "    break",
    "  fi",
    "  sleep 0.25",
    "  i=$((i + 1))",
    "done",
    "mac_log \"parent_exited pid=${__MCP_UPD_PID:-0}\"",
    "mac_record_failure() {",
    "  REASON=\"$1\"",
    "  mac_log \"failure reason=$REASON target=$__MCP_UPD_APP staged=${__MCP_UPD_STAGED_APP:-none}\"",
    "  if [ -n \"$__MCP_UPD_DATA_DIR\" ]; then",
    "    rm -f \"$__MCP_UPD_DATA_DIR/.mcp-artifacts/post-update-state.json\"",
    "    mkdir -p \"$__MCP_UPD_DATA_DIR/.mcp-artifacts\"",
    "    /usr/bin/perl -MJSON::PP -e '",
    "      my ($cfile, $ver, $reason) = @ARGV;",
    "      exit 0 unless $ver;",
    "      my $doc = { versions => {} };",
    "      if (-f $cfile && open my $fh, \"<:raw\", $cfile) {",
    "        local $/; my $txt = <$fh>; close $fh;",
    "        eval { my $p = decode_json($txt); $doc = $p if ref($p) eq \"HASH\" && ref($p->{versions}) eq \"HASH\"; };",
    "      }",
    "      my $prev = $doc->{versions}{$ver} || {};",
    "      my $attempts = ($prev->{failedAttempts} || 0) + 1;",
    "      my $open = $attempts >= 3 ? JSON::PP::true : JSON::PP::false;",
    "      my $now = time() * 1000;",
    "      my @delays = (900000, 3600000, 21600000);",
    "      my $d = $attempts >= 3 ? 86400000 : $delays[$attempts - 1];",
    "      $doc->{versions}{$ver} = {",
    "        failedAttempts => $attempts + 0,",
    "        lastFailedAt => $now,",
    "        nextRetryAfter => ($attempts >= 3 ? 9007199254740991 : $now + $d),",
    "        lastReason => $reason,",
    "        circuitOpen => $open,",
    "      };",
    "      if (open my $out, \">:raw\", \"$cfile.tmp\") {",
    "        print $out encode_json($doc); close $out; rename \"$cfile.tmp\", $cfile;",
    "      }",
    "    ' \"$__MCP_UPD_DATA_DIR/.mcp-artifacts/update-circuit.json\" \"$__MCP_UPD_VERSION\" \"$REASON\" 2>/dev/null || true",
    "  fi",
    "}",
    "mac_check_symlinks() {",
    "  CHK_ROOT=\"$1\"",
    "  [ -d \"$CHK_ROOT\" ] || return 1",
    "  find \"$CHK_ROOT\" -type l -print0 2>/dev/null | /usr/bin/perl -MCwd=abs_path -e 'my $r=abs_path($ARGV[0]); exit 1 unless defined $r; local $/=\"\\0\"; while(my $l=<STDIN>){chomp $l; next unless length $l; my $t=abs_path($l); if(!defined $t || ($t ne $r && index($t, $r.\"/\")!=0)){exit 2;}} exit 0;' \"$CHK_ROOT\"",
    "}",
    "mac_smoke_check() {",
    "  APP_PATH=\"$1\"",
    "  SMOKE_BIN=$(find \"$APP_PATH/Contents/MacOS\" -maxdepth 1 -type f -perm -100 2>/dev/null | head -n 1)",
    "  [ -n \"$SMOKE_BIN\" ] || return 1",
    "  [ -f \"$APP_PATH/Contents/Resources/app/desktop/main.cjs\" ] || return 1",
    "  SMOKE_TMP=$(mktemp -d \"${TMPDIR:-/tmp}/localmcp-mac-smoke.XXXXXX\") || return 1",
    "  LOCAL_MCP_SMOKE_DATA_DIR=\"$SMOKE_TMP/data\" HOME=\"$SMOKE_TMP/home\" \"$SMOKE_BIN\" --smoke-test > \"$SMOKE_TMP/out.txt\" 2>\"$SMOKE_TMP/err.txt\" &",
    "  SPID=$!",
    "  t=0",
    "  while kill -0 \"$SPID\" 2>/dev/null && [ \"$t\" -lt 100 ]; do",
    "    sleep 0.25",
    "    t=$((t + 1))",
    "  done",
    "  if kill -0 \"$SPID\" 2>/dev/null; then",
    "    kill -9 \"$SPID\" 2>/dev/null || true",
    "    wait \"$SPID\" 2>/dev/null || true",
    "    rm -rf \"$SMOKE_TMP\"",
    "    return 1",
    "  fi",
    "  wait \"$SPID\"",
    "  RC=$?",
    "  OUT_OK=0",
    "  if [ \"$RC\" = \"0\" ] && grep -q 'MCP_DESKTOP_SMOKE_OK:' \"$SMOKE_TMP/out.txt\" 2>/dev/null; then",
    "    OUT_OK=1",
    "  fi",
    "  rm -rf \"$SMOKE_TMP\"",
    "  [ \"$OUT_OK\" = \"1\" ]",
    "}",
    "rm -rf \"$__MCP_UPD_STAGE\"",
    "LAUNCH_APP=\"$__MCP_UPD_APP\"",
    "APP_PARENT=$(dirname \"$__MCP_UPD_APP\")",
    "case \"$__MCP_UPD_APP\" in",
    "  /|/Applications|/System*|/Library*|\"$HOME\"|\"$HOME/Applications\"|\"\") mac_record_failure \"unsafe_app_path\"; rm -rf \"$__MCP_UPD_STAGE\" \"$__MCP_UPD_ZIP\"; rm -f \"$0\"; exit 1 ;;",
    "  *.app) ;;",
    "  *) mac_record_failure \"invalid_app_suffix\"; rm -rf \"$__MCP_UPD_STAGE\" \"$__MCP_UPD_ZIP\"; rm -f \"$0\"; exit 1 ;;",
    "esac",
    "if [ ! -w \"$APP_PARENT\" ] || { [ -e \"$__MCP_UPD_APP\" ] && [ ! -w \"$__MCP_UPD_APP\" ]; }; then",
    "  mac_record_failure \"macos_app_not_writable\"",
    "  rm -rf \"$__MCP_UPD_STAGE\" \"$__MCP_UPD_ZIP\"",
    "  if [ -d \"$LAUNCH_APP\" ] && [ \"${__MCP_UPD_SKIP_RELAUNCH:-0}\" != \"1\" ]; then /usr/bin/open -n -a \"$LAUNCH_APP\" --args --hot-relaunch; fi",
    "  rm -f \"$0\"",
    "  exit 0",
    "fi",
    "PRESTAGED_OK=0",
    "READY_TO_SWAP=0",
    "NEW_APP=\"\"",
    "if [ -n \"${__MCP_UPD_STAGED_APP:-}\" ] && [ -d \"$__MCP_UPD_STAGED_APP\" ] && [ ! -L \"$__MCP_UPD_STAGED_APP\" ] && [ -d \"$__MCP_UPD_STAGED_APP/Contents/MacOS\" ] && [ -f \"$__MCP_UPD_STAGED_APP/Contents/Resources/app/desktop/main.cjs\" ]; then",
    "  if mac_check_symlinks \"$__MCP_UPD_STAGED_APP\"; then",
    "    PRESTAGED_OK=1",
    "    READY_TO_SWAP=1",
    "    NEW_APP=\"$__MCP_UPD_STAGED_APP\"",
    "    mac_log \"using_prestaged_app path=$NEW_APP\"",
    "  else",
    "    mac_log \"prestaged_symlink_check_failed path=$__MCP_UPD_STAGED_APP\"",
    "    rm -rf \"$__MCP_UPD_STAGED_APP\"",
    "  fi",
    "fi",
    "if [ \"$READY_TO_SWAP\" != \"1\" ]; then",
    "  mkdir -p \"$__MCP_UPD_STAGE\"",
    "  ZIP_SAFE=1",
    "  if [ -z \"$__MCP_UPD_ZIP\" ] || [ ! -f \"$__MCP_UPD_ZIP\" ]; then",
    "    ZIP_SAFE=0",
    "  elif command -v zipinfo >/dev/null 2>&1; then",
    "    if zipinfo -1 \"$__MCP_UPD_ZIP\" 2>/dev/null | grep -Eq '(^|[\\/])\\.\\.([\\/]|$)|^/|\\\\|^[A-Za-z]:'; then",
    "      ZIP_SAFE=0",
    "    fi",
    "  fi",
    "  if [ \"$ZIP_SAFE\" = \"1\" ] && /usr/bin/ditto -x -k \"$__MCP_UPD_ZIP\" \"$__MCP_UPD_STAGE\"; then",
    "    mac_log \"fallback_extract_zip_ok stage=$__MCP_UPD_STAGE\"",
    "    SYMLINK_SAFE=1",
    "    if ! mac_check_symlinks \"$__MCP_UPD_STAGE\"; then",
    "      SYMLINK_SAFE=0",
    "    fi",
    "    NEW_APP=$(find \"$__MCP_UPD_STAGE\" -maxdepth 2 -name '*.app' -type d | head -n 1)",
    "    if [ \"$SYMLINK_SAFE\" = \"1\" ] && [ -n \"$NEW_APP\" ] && [ -d \"$NEW_APP/Contents/MacOS\" ] && [ -f \"$NEW_APP/Contents/Resources/app/desktop/main.cjs\" ]; then",
    "      /usr/bin/xattr -cr \"$NEW_APP\" 2>/dev/null || true",
    "      if ! mac_smoke_check \"$NEW_APP\"; then",
    "        mac_record_failure \"mac_pre_swap_smoke_failed\"",
    "      else",
    "        READY_TO_SWAP=1",
    "      fi",
    "    else",
    "      mac_record_failure \"mac_invalid_bundle_or_symlink\"",
    "    fi",
    "  else",
    "    mac_record_failure \"mac_zip_slip_or_extract_failed\"",
    "  fi",
    "fi",
    "if [ \"$READY_TO_SWAP\" = \"1\" ]; then",
    "  TARGET_APP=\"$__MCP_UPD_APP\"",
    "  NEW_BASE=$(basename \"$NEW_APP\")",
    "  OLD_BASE=$(basename \"$__MCP_UPD_APP\")",
    "  if [ \"$OLD_BASE\" = \"本地智控.app\" ] && [ \"$NEW_BASE\" = \"LocalMCP.app\" ]; then",
    "    TARGET_APP=\"${APP_PARENT}/LocalMCP.app\"",
    "  fi",
    "  BACKUP_OLD=\"${__MCP_UPD_APP}.bak.$$\"",
    "  BACKUP_TGT=\"\"",
    "  OLD_MOVED=0",
    "  TGT_MOVED=0",
    "  rm -rf \"$BACKUP_OLD\"",
    "  mac_log \"swap_begin new=$NEW_APP target=$TARGET_APP prestaged=$PRESTAGED_OK\"",
    "  if [ ! -e \"$__MCP_UPD_APP\" ] || mv \"$__MCP_UPD_APP\" \"$BACKUP_OLD\"; then",
    "    [ -d \"$BACKUP_OLD\" ] && OLD_MOVED=1",
    "    if [ \"$TARGET_APP\" != \"$__MCP_UPD_APP\" ] && [ -e \"$TARGET_APP\" ]; then",
    "      BACKUP_TGT=\"${TARGET_APP}.bak.$$\"",
    "      rm -rf \"$BACKUP_TGT\"",
    "      if mv \"$TARGET_APP\" \"$BACKUP_TGT\"; then",
    "        TGT_MOVED=1",
    "      fi",
    "    fi",
    "    SWAP_OK=0",
    "    if { mv \"$NEW_APP\" \"$TARGET_APP\" 2>/dev/null || /usr/bin/ditto \"$NEW_APP\" \"$TARGET_APP\"; } && [ -d \"$TARGET_APP/Contents/MacOS\" ] && [ -f \"$TARGET_APP/Contents/Resources/app/desktop/main.cjs\" ]; then",
    "      if [ \"$PRESTAGED_OK\" = \"1\" ] && [ \"${__MCP_UPD_POST_SWAP_SMOKE:-0}\" != \"1\" ]; then",
    "        SWAP_OK=1",
    "      elif mac_smoke_check \"$TARGET_APP\"; then",
    "        SWAP_OK=1",
    "      fi",
    "    fi",
    "    if [ \"$SWAP_OK\" = \"1\" ]; then",
    "      /usr/bin/xattr -cr \"$TARGET_APP\" 2>/dev/null || true",
    "      rm -rf \"$BACKUP_OLD\"",
    "      [ -n \"$BACKUP_TGT\" ] && rm -rf \"$BACKUP_TGT\"",
    "      LAUNCH_APP=\"$TARGET_APP\"",
    "      mac_log \"swap_ok target=$LAUNCH_APP\"",
    "    else",
    "      mac_log \"swap_failed_rollback target=$TARGET_APP old=$__MCP_UPD_APP\"",
    "      rm -rf \"$TARGET_APP\"",
    "      if [ \"$TGT_MOVED\" = \"1\" ] && [ -d \"$BACKUP_TGT\" ]; then",
    "        mv \"$BACKUP_TGT\" \"$TARGET_APP\"",
    "      fi",
    "      if [ \"$OLD_MOVED\" = \"1\" ] && [ -d \"$BACKUP_OLD\" ]; then",
    "        mv \"$BACKUP_OLD\" \"$__MCP_UPD_APP\"",
    "      fi",
    "      LAUNCH_APP=\"$__MCP_UPD_APP\"",
    "      mac_record_failure \"mac_swap_or_post_smoke_failed\"",
    "    fi",
    "  else",
    "    mac_record_failure \"mac_backup_move_failed\"",
    "  fi",
    "fi",
    "rm -rf \"$__MCP_UPD_STAGE\" \"$__MCP_UPD_ZIP\"",
    "if [ -n \"$__MCP_UPD_DATA_DIR\" ] && [ -d \"$__MCP_UPD_DATA_DIR/.mcp-artifacts/staged-mac-update\" ]; then",
    "  rm -rf \"$__MCP_UPD_DATA_DIR/.mcp-artifacts/staged-mac-update\"",
    "fi",
    "if [ -d \"$LAUNCH_APP\" ] && [ \"${__MCP_UPD_SKIP_RELAUNCH:-0}\" != \"1\" ]; then",
    "  mac_log \"relaunch target=$LAUNCH_APP silent=${__MCP_UPD_SILENT:-0} reconnect=${__MCP_UPD_RECONNECT:-0}\"",
    "  if [ \"$__MCP_UPD_SILENT\" = \"1\" ] && [ \"$__MCP_UPD_RECONNECT\" = \"1\" ]; then",
    "    /usr/bin/open -n -g -j -a \"$LAUNCH_APP\" --args --hot-relaunch --silent --reconnect-once",
    "  elif [ \"$__MCP_UPD_SILENT\" = \"1\" ]; then",
    "    /usr/bin/open -n -g -j -a \"$LAUNCH_APP\" --args --hot-relaunch --silent",
    "  elif [ \"$__MCP_UPD_RECONNECT\" = \"1\" ]; then",
    "    /usr/bin/open -n -a \"$LAUNCH_APP\" --args --hot-relaunch --show-window --reconnect-once",
    "  else",
    "    /usr/bin/open -n -a \"$LAUNCH_APP\" --args --hot-relaunch --show-window",
    "  fi",
    "fi",
    "for v in /Volumes/本地智控* /Volumes/LocalMCP*; do",
    "  if [ -d \"$v\" ]; then",
    "    case \"$LAUNCH_APP\" in",
    "      \"$v\"/*) continue ;;",
    "    esac",
    "    /usr/bin/hdiutil detach \"$v\" -quiet 2>/dev/null || true",
    "  fi",
    "done",
    "rm -f \"$0\"",
  ].join("\n");
}

function launchMacSilentInstaller({
  zipPath,
  stagedAppPath = "",
  currentPid = process.pid,
  appBundlePath,
  relaunchArgs = [],
  targetVersion = "",
  dataDir = "",
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (!appBundlePath) {
    throw new Error("Unable to resolve current macOS .app bundle path.");
  }
  const safeBundle = validateSafeMacAppBundle(appBundlePath);
  if (!safeBundle.ok) {
    throw new Error(`Refusing unsafe macOS appBundlePath (${safeBundle.reason}): ${appBundlePath}`);
  }
  let safeStagedApp = "";
  if (stagedAppPath) {
    const checkStaged = validateSafeMacAppBundle(stagedAppPath, { requireExisting: true });
    if (checkStaged.ok && fs.existsSync(path.join(stagedAppPath, "Contents", "Resources", "app", "desktop", "main.cjs"))) {
      safeStagedApp = process.platform === "darwin" ? checkStaged.resolved : path.resolve(stagedAppPath);
    }
  }
  const scriptPath = path.join(tmpDir, `localmcp-mac-update-${Date.now()}.sh`);
  const stageDir = path.join(tmpDir, `localmcp-mac-stage-${Date.now()}`);
  fs.writeFileSync(scriptPath, buildMacSilentUpdateScript() + "\n", { encoding: "utf8", mode: 0o700 });
  fs.chmodSync(scriptPath, 0o700);
  const args = Array.isArray(relaunchArgs) ? relaunchArgs : [];
  const childEnv = {
    ...env,
    __MCP_UPD_PID: String(currentPid),
    __MCP_UPD_ZIP: String(zipPath || ""),
    __MCP_UPD_STAGED_APP: safeStagedApp,
    __MCP_UPD_APP: safeBundle.resolved,
    __MCP_UPD_STAGE: stageDir,
    __MCP_UPD_VERSION: String(targetVersion || ""),
    __MCP_UPD_DATA_DIR: String(dataDir || ""),
    __MCP_UPD_SILENT: args.includes("--silent") ? "1" : "0",
    __MCP_UPD_RECONNECT: args.includes("--reconnect-once") ? "1" : "0",
  };
  delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
  delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;
  const child = spawnFn("/bin/sh", [scriptPath], {
    detached: true,
    stdio: "ignore",
    env: childEnv,
  });
  child?.unref?.();
  return { scriptPath, stageDir, stagedAppPath: safeStagedApp, appBundlePath: safeBundle.resolved };
}

function buildMacAppRelaunchScript() {
  return [
    "#!/bin/sh",
    "i=0",
    "while [ \"$i\" -lt 80 ]; do",
    "  if ! kill -0 \"$__MCP_REL_PID\" 2>/dev/null; then",
    "    break",
    "  fi",
    "  sleep 0.15",
    "  i=$((i + 1))",
    "done",
    "sleep 0.2",
    "if [ -d \"$__MCP_REL_APP\" ]; then",
    "  if [ \"$__MCP_REL_SILENT\" = \"1\" ] && [ \"$__MCP_REL_RECONNECT\" = \"1\" ]; then",
    "    /usr/bin/open -n -g -j -a \"$__MCP_REL_APP\" --args --hot-relaunch --silent --reconnect-once",
    "  elif [ \"$__MCP_REL_SILENT\" = \"1\" ]; then",
    "    /usr/bin/open -n -g -j -a \"$__MCP_REL_APP\" --args --hot-relaunch --silent",
    "  elif [ \"$__MCP_REL_RECONNECT\" = \"1\" ]; then",
    "    /usr/bin/open -n -a \"$__MCP_REL_APP\" --args --hot-relaunch --show-window --reconnect-once",
    "  else",
    "    /usr/bin/open -n -a \"$__MCP_REL_APP\" --args --hot-relaunch --show-window",
    "  fi",
    "fi",
    "rm -f \"$0\"",
  ].join("\n");
}

function launchMacAppRelaunch({
  currentPid = process.pid,
  appBundlePath,
  relaunchArgs = [],
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (!appBundlePath) {
    throw new Error("Unable to resolve current macOS .app bundle path.");
  }
  const scriptPath = path.join(tmpDir, `localmcp-mac-relaunch-${Date.now()}.sh`);
  fs.writeFileSync(scriptPath, buildMacAppRelaunchScript() + "\n", { encoding: "utf8", mode: 0o700 });
  fs.chmodSync(scriptPath, 0o700);
  const args = Array.isArray(relaunchArgs) ? relaunchArgs : [];
  const childEnv = {
    ...env,
    __MCP_REL_PID: String(currentPid),
    __MCP_REL_APP: appBundlePath,
    __MCP_REL_SILENT: args.includes("--silent") ? "1" : "0",
    __MCP_REL_RECONNECT: args.includes("--reconnect-once") ? "1" : "0",
  };
  delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
  delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;
  const child = spawnFn("/bin/sh", [scriptPath], {
    detached: true,
    stdio: "ignore",
    env: childEnv,
  });
  child?.unref?.();
  return { scriptPath, appBundlePath };
}

function buildWindowsUninstallScript() {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$targetPid = [int]$env:__MCP_UNINST_PID",
    "$installDir = ([string]$env:__MCP_UNINST_INSTALL_DIR).Trim().TrimEnd('\\')",
    "$dataDir = ([string]$env:__MCP_UNINST_DATA_DIR).Trim().TrimEnd('\\')",
    "$uninstMode = ([string]$env:__MCP_UNINST_MODE).Trim().ToLowerInvariant()",
    "$purgeAll = $env:__MCP_UNINST_PURGE -eq '1'",
    ...buildPsUpdaterSafetyHelpers(),
    "for ($i = 0; $i -lt 120; $i++) {",
    "  if ($targetPid -le 0 -or -not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }",
    "  Start-Sleep -Milliseconds 250",
    "}",
    "if ($installDir -and -not (Test-UnsafeRootPath $installDir)) {",
    "  Stop-LocalMcpProcessesInPrefix $installDir",
    "}",
    "Start-Sleep -Milliseconds 300",
    "function Test-SafeDataDirForPurge([string]$d) {",
    "  if (-not $d -or (Test-UnsafeRootPath $d)) { return $false }",
    "  if (-not (Test-Path -LiteralPath $d)) { return $false }",
    "  $item = Get-Item -LiteralPath $d -Force -ErrorAction SilentlyContinue",
    "  if (-not $item -or -not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }",
    "  $leaf = [System.IO.Path]::GetFileName($d).ToLowerInvariant()",
    "  if ($leaf -eq 'local-mcp') { return $true }",
    "  if ($leaf -eq 'data') {",
    "    $par = [System.IO.Path]::GetDirectoryName($d)",
    "    if ($par -and ((Test-Path -LiteralPath (Join-Path $par 'portable.flag')) -or (Test-Path -LiteralPath (Join-Path $par 'LocalMCP.exe')))) { return $true }",
    "  }",
    "  return $false",
    "}",
    "$uninstallSucceeded = $false",
    "if ($uninstMode -eq 'portable') {",
    "  if ($installDir -and -not (Test-UnsafeRootPath $installDir) -and (Test-Path -LiteralPath (Join-Path $installDir 'portable.flag')) -and (Test-Path -LiteralPath (Join-Path $installDir 'LocalMCP.exe'))) {",
    "    Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue | ForEach-Object {",
    "      if ($_.Name -ne 'data') { Remove-SafeReparseOrTree $_.FullName }",
    "    }",
    "    $uninstallSucceeded = $true",
    "  }",
    "} else {",
    "  $msiCode = ''",
    "  $regRoots = @(",
    "    'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',",
    "    'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',",
    "    'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'",
    "  )",
    "  $normInstall = $installDir.ToLowerInvariant()",
    "  foreach ($root in $regRoots) {",
    "    if ($msiCode) { break }",
    "    Get-ChildItem -Path $root -ErrorAction SilentlyContinue | ForEach-Object {",
    "      if ($msiCode) { return }",
    "      $props = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue",
    "      if (-not $props) { return }",
    "      $loc = ([string]$props.InstallLocation).Trim().Trim('\"').TrimEnd('\\').ToLowerInvariant()",
    "      $disp = ([string]$props.DisplayName).Trim()",
    "      $uninst = ([string]$props.UninstallString).Trim()",
    "      $matched = ($normInstall -and $loc -eq $normInstall) -or ($disp -eq '本地智控') -or ($disp -eq 'LocalMCP')",
    "      if (-not $matched) { return }",
    "      $isMsi = ($props.WindowsInstaller -eq 1) -or ($uninst -match '(?i)msiexec')",
    "      if (-not $isMsi) { return }",
    "      if ($_.PSChildName -match '^\\{[0-9A-Fa-f-]+\\}$') {",
    "        $msiCode = $_.PSChildName",
    "      } elseif ($uninst -match '(\\{[0-9A-Fa-f-]+\\})') {",
    "        $msiCode = $Matches[1]",
    "      }",
    "    }",
    "  }",
    "  if ($msiCode) {",
    "    $mProc = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/x', $msiCode, '/qb-', '/norestart') -Wait -PassThru",
    "    if ($mProc -and ($mProc.ExitCode -eq 0 -or $mProc.ExitCode -eq 3010)) { $uninstallSucceeded = $true }",
    "  } elseif ($installDir -and -not (Test-UnsafeRootPath $installDir) -and (Test-Path -LiteralPath $installDir)) {",
    "    $nsisUninst = Get-ChildItem -LiteralPath $installDir -Filter 'Uninstall *.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 1",
    "    if ($nsisUninst) {",
    "      $nProc = Start-Process -FilePath $nsisUninst.FullName -ArgumentList @('/S') -Wait -PassThru -WindowStyle Hidden",
    "      if ($nProc -and ($nProc.ExitCode -eq 0 -or $nProc.ExitCode -eq 3010)) { $uninstallSucceeded = $true }",
    "    }",
    "  }",
    "}",
    "if ($purgeAll -and $uninstallSucceeded -and (Test-SafeDataDirForPurge $dataDir)) {",
    "  Remove-SafeReparseOrTree $dataDir",
    "}",
    "if ($uninstMode -eq 'portable' -and $purgeAll -and $uninstallSucceeded -and $installDir -and -not (Test-UnsafeRootPath $installDir)) {",
    "  $rem = @(Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue)",
    "  if ($rem.Count -eq 0) { Remove-Item -LiteralPath $installDir -Force -ErrorAction SilentlyContinue }",
    "}",
    "if ($env:__MCP_UPD_VBS) { Remove-Item -LiteralPath $env:__MCP_UPD_VBS -Force -ErrorAction SilentlyContinue }",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
  ].join("\r\n");
}

function launchWindowsUninstallScript({
  currentPid = process.pid,
  installDir = "",
  dataDir = "",
  mode = "installed",
  purgeAllData = false,
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (installDir) {
    const chkInst = validateSafeInstallDir(installDir, { env });
    if (!chkInst.ok) {
      throw new Error(`Refusing unsafe uninstall installDir (${chkInst.reason}): ${installDir}`);
    }
  }
  if (purgeAllData && dataDir) {
    const chkData = validateSafeDataDir(dataDir, { env });
    if (!chkData.ok) {
      throw new Error(`Refusing unsafe uninstall dataDir (${chkData.reason}): ${dataDir}`);
    }
  }
  const scriptPath = path.join(tmpDir, `localmcp-win-uninstall-${Date.now()}.ps1`);
  fs.writeFileSync(scriptPath, "\uFEFF" + buildWindowsUninstallScript() + "\r\n", "utf8");
  const { vbsPath } = spawnDetachedWindowsPsScript({
    scriptPath,
    spawnFn,
    env: {
      ...env,
      __MCP_UNINST_PID: String(currentPid),
      __MCP_UNINST_INSTALL_DIR: String(installDir || ""),
      __MCP_UNINST_DATA_DIR: String(dataDir || ""),
      __MCP_UNINST_MODE: String(mode || "installed"),
      __MCP_UNINST_PURGE: purgeAllData ? "1" : "0",
    },
  });
  return { scriptPath, vbsPath, installDir, dataDir, purgeAllData: Boolean(purgeAllData) };
}

function buildMacUninstallScript() {
  return [
    "#!/bin/sh",
    "i=0",
    "while [ \"$i\" -lt 120 ]; do",
    "  if [ -z \"$__MCP_UNINST_PID\" ] || ! kill -0 \"$__MCP_UNINST_PID\" 2>/dev/null; then",
    "    break",
    "  fi",
    "  sleep 0.25",
    "  i=$((i + 1))",
    "done",
    "APP_MOVED=1",
    "if [ -n \"$__MCP_UNINST_APP\" ] && [ -d \"$__MCP_UNINST_APP\" ] && [ ! -L \"$__MCP_UNINST_APP\" ]; then",
    "  case \"$__MCP_UNINST_APP\" in",
    "    /|/Applications|/System*|/Library*|\"$HOME\"|\"$HOME/Applications\") APP_MOVED=0 ;;",
    "    *.app)",
    "      if [ -d \"$__MCP_UNINST_APP/Contents/MacOS\" ]; then",
    "        mkdir -p \"$HOME/.Trash\"",
    "        APP_BASE=$(basename \"$__MCP_UNINST_APP\")",
    "        TRASH_DEST=\"$HOME/.Trash/$APP_BASE\"",
    "        if [ -e \"$TRASH_DEST\" ]; then",
    "          STAMP=$(date +%Y%m%d%H%M%S)",
    "          STEM=${APP_BASE%.app}",
    "          TRASH_DEST=\"$HOME/.Trash/${STEM}-${STAMP}.app\"",
    "        fi",
    "        mv \"$__MCP_UNINST_APP\" \"$TRASH_DEST\" 2>/dev/null || APP_MOVED=0",
    "      fi",
    "      ;;",
    "    *) APP_MOVED=0 ;;",
    "  esac",
    "fi",
    "if [ \"$__MCP_UNINST_PURGE\" = \"1\" ] && [ \"$APP_MOVED\" = \"1\" ] && [ -n \"$__MCP_UNINST_DATA_DIR\" ] && [ -d \"$__MCP_UNINST_DATA_DIR\" ] && [ ! -L \"$__MCP_UNINST_DATA_DIR\" ]; then",
    "  DATA_BASE=$(basename \"$__MCP_UNINST_DATA_DIR\")",
    "  case \"$__MCP_UNINST_DATA_DIR\" in",
    "    /|\"$HOME\"|\"$HOME/Library\"|\"$HOME/Library/Application Support\"|/Applications*|/System*) ;;",
    "    *)",
    "      if [ \"$DATA_BASE\" = \"local-mcp\" ] || [ \"$DATA_BASE\" = \"data\" ]; then",
    "        rm -rf \"$__MCP_UNINST_DATA_DIR\"",
    "      fi",
    "      ;;",
    "  esac",
    "fi",
    "for v in /Volumes/本地智控* /Volumes/LocalMCP*; do",
    "  if [ -d \"$v\" ]; then",
    "    /usr/bin/hdiutil detach \"$v\" -quiet 2>/dev/null || true",
    "  fi",
    "done",
    "rm -f \"$0\"",
  ].join("\n");
}

function launchMacUninstallScript({
  currentPid = process.pid,
  appBundlePath,
  dataDir = "",
  purgeAllData = false,
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (!appBundlePath) {
    throw new Error("Unable to resolve current macOS .app bundle path.");
  }
  const safeApp = validateSafeMacAppBundle(appBundlePath);
  if (!safeApp.ok) {
    throw new Error(`Refusing unsafe macOS uninstall appBundlePath (${safeApp.reason}): ${appBundlePath}`);
  }
  if (purgeAllData && dataDir) {
    const safeData = validateSafeDataDir(dataDir, { platform: "darwin", env });
    if (!safeData.ok) {
      throw new Error(`Refusing unsafe macOS uninstall dataDir (${safeData.reason}): ${dataDir}`);
    }
  }
  const scriptPath = path.join(tmpDir, `localmcp-mac-uninstall-${Date.now()}.sh`);
  fs.writeFileSync(scriptPath, buildMacUninstallScript() + "\n", { encoding: "utf8", mode: 0o700 });
  fs.chmodSync(scriptPath, 0o700);
  const child = spawnFn("/bin/sh", [scriptPath], {
    detached: true,
    stdio: "ignore",
    env: {
      ...env,
      __MCP_UNINST_PID: String(currentPid),
      __MCP_UNINST_APP: safeApp.resolved,
      __MCP_UNINST_DATA_DIR: String(dataDir || ""),
      __MCP_UNINST_PURGE: purgeAllData ? "1" : "0",
    },
  });
  child?.unref?.();
  return { scriptPath, appBundlePath: safeApp.resolved, dataDir, purgeAllData: Boolean(purgeAllData) };
}

module.exports = {
  compareSemver,
  computeRuntimeAbi,
  computeMainProcessHash,
  getHotUpdatePaths,
  safeRemoveDirSync,
  removeLinkOrDir,
  removeTreeSafe,
  unlinkJunctionOrSymlink,
  detachNestedSymlinks,
  cleanupLegacyHotUpdateArtifacts,
  isProtectedSystemOrUserRoot,
  validateSafeInstallDir,
  validateSafeDataDir,
  validateSafeMacAppBundle,
  validateArchiveEntryPath,
  getUpdateCircuitPath,
  readUpdateCircuitState,
  recordUpdateApplyFailure,
  recordUpdateApplySuccess,
  isUpdateBlockedByCircuit,
  computeDeterministicBucket,
  evaluateRolloutGate,
  getBootHealthPath,
  recordBootAttempt,
  markBootHealthy,
  isSafeIdleWindow,
  isLegacyProgramFilesInstall,
  resolveMacAppBundlePath,
  isRunningFromMacDmgVolume,
  resolveMacDmgVolumePath,
  ejectMountedLocalMcpDmgs,
  buildMacMoveFromDmgScript,
  launchMacDmgMoveToApplications,
  writeReconnectMarker,
  consumeReconnectMarker,
  writePostUpdateMarker,
  consumePostUpdateMarker,
  spawnDetachedWindowsPsScript,
  buildWindowsSilentUpdateScript,
  launchWindowsSilentInstaller,
  buildWindowsPortableUpdateScript,
  launchWindowsPortableUpdater,
  healWindowsInstalledShortcuts,
  cleanupLegacyProgramFilesInstall,
  cleanupLegacyNsisUserInstall,
  buildMacSilentUpdateScript,
  launchMacSilentInstaller,
  buildMacAppRelaunchScript,
  launchMacAppRelaunch,
  buildWindowsUninstallScript,
  launchWindowsUninstallScript,
  buildMacUninstallScript,
  launchMacUninstallScript,
  assertNoEscapingSymlinks,
  prestageMacZipUpdate,
  applyPreparedFullUpdateLocked,
};
