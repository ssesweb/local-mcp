import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { getStandardSkillCandidates } from "./context-discovery.js";
import { resolveOrCreateDeviceId } from "./device-id.js";
import { normalizeDefaultShell } from "./shell-resolve.js";
import { resolveBotDataDir } from "../bots/catalog.js";
import { tryResolveTempSessionRelativePath } from "./temp-sessions.js";
import { normalizeBackupOrigins, normalizeHttpOrigin } from "./remote-links.js";
import { normalizeTurnConfig } from "./endpoints.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(MODULE_DIR, "..", "..");

const srcTreeHashCache = new Map();
const MAX_SRC_TREE_HASH_CACHE = 32;

export function computeSrcCodeHash(rootDir = PROJECT_ROOT) {
  const srcDir = path.join(String(rootDir || PROJECT_ROOT), "src");
  if (!existsSync(srcDir)) return "";
  const relFiles = [];
  const statParts = [];
  const walk = (dirPath, prefix = "") => {
    let entries = [];
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const name = entry.name;
      if (!name || name === ".DS_Store" || name === "Thumbs.db" || name.endsWith(".tmp") || name.endsWith(".bak")) {
        continue;
      }
      const fullPath = path.join(dirPath, name);
      const relPosix = prefix ? `${prefix}/${name}` : name;
      if (entry.isDirectory()) {
        walk(fullPath, relPosix);
      } else if (entry.isFile()) {
        relFiles.push({ relPosix, fullPath });
        try {
          const st = statSync(fullPath, { bigint: true });
          statParts.push(`${relPosix}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`);
        } catch {
          statParts.push(`${relPosix}:err`);
        }
      }
    }
  };
  walk(srcDir);
  if (relFiles.length === 0) return "";
  const treeSig = statParts.join("|");
  const cached = srcTreeHashCache.get(srcDir);
  if (cached && cached.sig === treeSig) {
    return cached.hashHex;
  }
  const hash = createHash("sha256");
  for (const item of relFiles) {
    hash.update(item.relPosix);
    hash.update("\0");
    hash.update(readFileSync(item.fullPath));
    hash.update("\0");
  }
  const hashHex = hash.digest("hex").slice(0, 16);
  if (srcTreeHashCache.size >= MAX_SRC_TREE_HASH_CACHE) {
    const oldest = srcTreeHashCache.keys().next().value;
    if (oldest !== undefined) srcTreeHashCache.delete(oldest);
  }
  srcTreeHashCache.set(srcDir, { sig: treeSig, hashHex });
  return hashHex;
}

export function parseMacAppleLanguagesOutput(rawOutput) {
  const text = String(rawOutput || "");
  const quoted = text.match(/"([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)"/);
  if (quoted?.[1]) return quoted[1];
  const bare = text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^[,(\s]+|[),\s]+$/g, ""))
    .find((l) => /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*$/.test(l));
  return bare || "";
}

export function ensureMacSystemLocaleEnv(env = process.env) {
  if (!env || process.platform !== "darwin") return "";
  const existing = String(env.LOCAL_MCP_SYSTEM_LOCALE || "").trim();
  if (existing && !/^(?:c|posix)(?:\.|$)/i.test(existing)) return existing;
  const posixLang = String(env.LC_ALL || env.LC_MESSAGES || env.LANG || "").trim();
  if (posixLang && !/^(?:c|posix)(?:\.|$)/i.test(posixLang)) return posixLang;
  try {
    const out = execFileSync("/usr/bin/defaults", ["read", "-g", "AppleLanguages"], {
      encoding: "utf8",
      timeout: 800,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const parsed = parseMacAppleLanguagesOutput(out);
    if (parsed) {
      env.LOCAL_MCP_SYSTEM_LOCALE = parsed;
      return parsed;
    }
  } catch {}
  return "";
}

ensureMacSystemLocaleEnv();

const READ_ONLY_SENSITIVE_DIR_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".kube",
  ".gnupg",
  ".azure",
  ".gcloud",
  ".local-mcp",
]);

const READ_ONLY_SENSITIVE_FILENAMES = new Set([
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".netrc",
  "_netrc",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_ed25519_sk",
  "id_ecdsa_sk",
  "credentials.json",
  "application_default_credentials.json",
]);

const READ_ONLY_SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".kdbx",
  ".jks",
  ".keystore",
]);

const READ_ONLY_SENSITIVE_HOME_PREFIXES = [
  "appdata/roaming/local-mcp",
  "appdata/roaming/mcp 本地控制",
  "appdata/roaming/microsoft/protect",
  "appdata/roaming/microsoft/credentials",
  "appdata/local/microsoft/credentials",
  "library/keychains",
  "library/application support/local-mcp",
  "library/application support/mcp 本地控制",
];

const READ_ONLY_BROWSER_CREDENTIAL_FILES = new Set([
  "login data",
  "login data for account",
  "cookies",
  "local state",
  "web data",
  "key4.db",
  "logins.json",
  "cookies.sqlite",
  "cert9.db",
]);

const READ_ONLY_BROWSER_DIR_MARKERS = new Set([
  "user data",
  "chrome",
  "google chrome",
  "chromium",
  "edge",
  "microsoft edge",
  "brave-browser",
  "brave",
  "firefox",
  "profiles",
  "safari",
]);

export function isSensitiveReadOnlyPath(candidate, { homeDir = os.homedir() } = {}) {
  const raw = String(candidate || "").trim();
  if (!raw) return false;
  const normalized = raw.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  const lowerSegments = segments.map((s) => s.toLowerCase());
  const baseName = lowerSegments[lowerSegments.length - 1];

  // 1. Sensitive directories anywhere in path
  for (const seg of lowerSegments) {
    if (READ_ONLY_SENSITIVE_DIR_SEGMENTS.has(seg)) {
      return true;
    }
  }

  // 2. Specific sensitive file names & key/certificate extensions
  if (READ_ONLY_SENSITIVE_FILENAMES.has(baseName)) {
    return true;
  }
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx > 0 && READ_ONLY_SENSITIVE_EXTENSIONS.has(baseName.slice(dotIdx))) {
    return true;
  }

  // 3. Nested sensitive config files (e.g. .docker/config.json)
  if (lowerSegments.length >= 2) {
    const parent = lowerSegments[lowerSegments.length - 2];
    if (parent === ".docker" && baseName === "config.json") {
      return true;
    }
  }

  // 4. Browser credential stores
  if (
    READ_ONLY_BROWSER_CREDENTIAL_FILES.has(baseName) &&
    lowerSegments.slice(0, -1).some((seg) => READ_ONLY_BROWSER_DIR_MARKERS.has(seg))
  ) {
    return true;
  }

  // 5. OS & LocalMCP credential directories under user home
  if (homeDir) {
    const homeNorm = String(homeDir).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const candLower = normalized.toLowerCase();
    if (candLower === homeNorm || candLower.startsWith(`${homeNorm}/`)) {
      const rel = candLower.slice(homeNorm.length).replace(/^\/+/, "");
      if (
        rel &&
        READ_ONLY_SENSITIVE_HOME_PREFIXES.some(
          (prefix) => rel === prefix || rel.startsWith(`${prefix}/`)
        )
      ) {
        return true;
      }
    }
  }

  return false;
}

const DEFAULT_SAFE_EXECUTABLES = [
  "pwd",
  "ls",
  "find",
  "cat",
  "head",
  "tail",
  "wc",
  "du",
  "df",
  "ps",
  "whoami",
  "hostname",
  "git",
  "git.exe",
  "node",
  "node.exe",
  "npm",
  "npm.cmd",
  "npx",
  "npx.cmd",
  "python",
  "python.exe",
  "python3",
  "python3.exe",
  "rg",
  "rg.exe",
  "sed",
  "where",
  "where.exe",
  "ipconfig",
  "tasklist",
];

export const SILENT_CLI_ENV_DEFAULTS = Object.freeze({
  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  NO_UPDATE_NOTIFIER: "1",
});

export function childEnvironment(baseEnv = process.env) {
  const env = { ...(baseEnv || process.env) };
  for (const key of Object.keys(env)) {
    if (/^(SECRET_KEY|LOCAL_CONTROL_PIN|MCP_GUIDE_FILE|DOTENV_CONFIG_PATH|LOCALMCP_HOST_SECRET_KEY|LOCALMCP_SESSION_ENV_FILE|ELECTRON_RUN_AS_NODE|NODE_CHANNEL_FD|NODE_CHANNEL_SERIALIZATION_MODE)$/i.test(key)) delete env[key];
  }
  return env;
}

export function buildSilentCliEnv(baseEnv = process.env) {
  const env = childEnvironment(baseEnv);
  for (const [key, value] of Object.entries(SILENT_CLI_ENV_DEFAULTS)) {
    if (env[key] === undefined || env[key] === "") {
      env[key] = value;
    }
  }
  return env;
}

export function platformLabel(platform = process.platform) {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  if (platform === "android") return "Android";
  return platform;
}

export function stripWindowsVerbatimPrefix(inputPath) {
  const raw = typeof inputPath === "string" ? inputPath : String(inputPath ?? "");
  if (!raw) return raw;
  if (/^\\\\\?\\UNC\\/i.test(raw)) {
    return `\\\\${raw.slice(8)}`;
  }
  if (/^\\\\\?\\[A-Za-z]:(?:\\|\/|$)/.test(raw)) {
    return raw.slice(4);
  }
  return raw;
}

export function normalizeWslPathForHost(
  inputPath,
  { platform = process.platform, existsSyncFn = existsSync, allowedRoots = [] } = {}
) {
  const cleaned = stripWindowsVerbatimPrefix(inputPath);
  if (!cleaned || typeof cleaned !== "string" || platform !== "win32") return cleaned;
  const trimmed = cleaned.trim();
  const mntMatch = trimmed.match(/^\/mnt\/([a-z])(?:\/(.*))?$/i);
  if (mntMatch) {
    let literalExists = false;
    try {
      literalExists = Boolean(existsSyncFn(path.win32.resolve(trimmed)));
    } catch {}
    if (!literalExists) {
      const drive = mntMatch[1].toUpperCase();
      const rest = (mntMatch[2] || "").replace(/\//g, "\\");
      return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
    }
  }
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && Array.isArray(allowedRoots) && allowedRoots.length > 0) {
    for (const root of allowedRoots) {
      const rootStr = stripWindowsVerbatimPrefix(String(root || "").trim());
      const uncMatch = rootStr.match(/^(\\\\(?:wsl\.localhost|wsl\$)\\[^\\/]+)/i);
      if (!uncMatch) continue;
      const mapped = `${uncMatch[1]}${trimmed.replace(/\//g, "\\")}`;
      const winRoot = path.win32.resolve(rootStr).toLowerCase();
      const winMapped = path.win32.resolve(mapped).toLowerCase();
      const winRel = path.win32.relative(winRoot, winMapped);
      if (winRel === "" || (winRel !== ".." && !winRel.startsWith("..\\") && !path.win32.isAbsolute(winRel))) {
        return mapped;
      }
    }
  }
  return cleaned;
}

export function expandHome(inputPath) {
  if (!inputPath) return inputPath;
  const cleaned = stripWindowsVerbatimPrefix(inputPath);
  if (cleaned === "~") return os.homedir();
  if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    return path.join(os.homedir(), cleaned.slice(2));
  }
  return normalizeWslPathForHost(cleaned);
}

export function readPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
    return String(pkg.version || "0.0.10").trim() || "0.0.10";
  } catch {
    return "0.0.10";
  }
}

export function resolveDefaultServerName(platform = process.platform) {
  const host = String(os.hostname() || "").trim();
  if (host) return `LocalMCP (${host})`;
  return `LocalMCP (${platformLabel(platform)})`;
}

export function resolveServerName(rawValue, platform = process.platform) {
  const custom = String(rawValue || "").trim();
  return custom ? custom.slice(0, 80) : resolveDefaultServerName(platform);
}

export function isPathInside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

export function normalizeRunningSendMode(raw) {
  return String(raw || "").trim().toLowerCase() === "queue" ? "queue" : "steer";
}

export function isAntigravityOfficialAcpOnly(env = process.env, config = null) {
  if (config && typeof config === "object") {
    const cfgState = config.state || config;
    if (typeof cfgState.antigravityOfficialAcpOnly === "boolean") {
      return cfgState.antigravityOfficialAcpOnly;
    }
  }
  const raw = String(env?.LOCALMCP_AGY_OFFICIAL_ACP_ONLY ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function parseEnvFlag(value, defaultValue = false) {
  if (value === undefined || value === null || String(value).trim() === "") return defaultValue;
  return /^(?:1|true|yes|on)$/i.test(String(value).trim());
}

export function isQuickTunnelMode(rawMode) {
  const mode = String(rawMode ?? "").trim().toLowerCase();
  return mode === "cloudflare" || mode === "cloudflare_quick" || mode === "tunnl_gg" || mode === "localhost_run";
}

export function createRuntimeConfig({ cwd = process.cwd(), env = process.env, codeRootDir = "" } = {}) {
  const platform = process.platform;
  const envFilePath = env.DOTENV_CONFIG_PATH
    ? path.resolve(cwd, env.DOTENV_CONFIG_PATH)
    : path.join(cwd, ".env");

  if (existsSync(envFilePath)) {
    env = { ...dotenv.parse(readFileSync(envFilePath)), ...env };
  }

  const runtimeDir = env.LOCALMCP_RUNTIME_DIR || cwd;
  const artifactDir = path.join(runtimeDir, ".mcp-artifacts");
  const auditDir = path.join(runtimeDir, ".mcp-audit");
  const guideFilePath = String(env.MCP_GUIDE_FILE || "").trim() || path.join(cwd, "GUIDE.md");
  const resolvedCodeRoot = codeRootDir ? path.resolve(cwd, codeRootDir) : PROJECT_ROOT;
  const loadedCodeHash = computeSrcCodeHash(resolvedCodeRoot);
  const version = readPackageVersion();

  const resolveOrCreateSecretKey = () => {
    const fromEnv = String(env.SECRET_KEY || "").trim();
    if (fromEnv) return fromEnv;
    const keyFile = path.join(artifactDir, "secret-key.txt");
    if (existsSync(keyFile)) {
      const stored = readFileSync(keyFile, "utf8").trim();
      if (stored) return stored;
    }
    const generated = randomBytes(24).toString("hex");
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(keyFile, generated, { mode: 0o600 });
    return generated;
  };

  const parseRoots = (rawValue) => {
    const raw = String(rawValue ?? cwd);
    const items = raw
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => path.resolve(cwd, expandHome(entry)));
    return Array.from(new Set(items));
  };

  const parseSafeExecutables = (rawValue) => {
    const source = rawValue ? String(rawValue).split(",") : DEFAULT_SAFE_EXECUTABLES;
    return new Set(source.map((item) => item.trim()).filter(Boolean));
  };

  const DEFAULT_MODEL_ENV_KEY_RE =
    /^(?:(?:LOCALMCP_)?DEFAULT_AGENT_(?:MODELS|EFFORTS)|(?:LOCALMCP_)?[A-Z0-9_]+_DEFAULT_(?:MODEL|EFFORT))$/;

  const extractDefaultModelEnv = (primarySource, fallbackSource = {}) => {
    const out = {};
    const mergedKeys = new Set([
      ...Object.keys(fallbackSource || {}),
      ...Object.keys(primarySource || {}),
    ]);
    for (const key of mergedKeys) {
      if (!DEFAULT_MODEL_ENV_KEY_RE.test(key)) continue;
      const val = Object.prototype.hasOwnProperty.call(primarySource || {}, key)
        ? primarySource[key]
        : fallbackSource?.[key];
      const clean = String(val ?? "").trim();
      if (clean) out[key] = clean;
    }
    return out;
  };

  const rawInstanceId = String(env.LOCALMCP_INSTANCE_ID || "").trim();
  const instanceId = rawInstanceId && rawInstanceId !== "default" ? rawInstanceId : "";
  const deviceIdentity = resolveOrCreateDeviceId({ artifactDir, platform, instanceId });

  const state = {
    cwd,
    codeRootDir: resolvedCodeRoot,
    loadedCodeHash,
    platform,
    instanceId,
    deviceId: deviceIdentity.deviceId,
    version,
    startedAt: new Date(),
    envFilePath,
    botDataDir: String(env.LOCAL_MCP_DATA_DIR || env.LOCALMCP_RUNTIME_DIR || ""),
    artifactDir,
    auditDir,
    guideFilePath,
    port: Number(env.PORT ?? 8787),
    connectionMode: env.CONNECTION_MODE === "local" ? "local" : "tunnel",
    primarySkillDir: expandHome(env.PRIMARY_SKILL_DIR || ""),
    disabledSkills: String(env.DISABLED_SKILLS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    pinnedSkills: String(env.PINNED_SKILLS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 10),
    disabledSessionEngines: String(env.DISABLED_SESSION_ENGINES || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    host: env.CONNECTION_MODE === "local" ? "127.0.0.1" : String(env.HOST ?? "127.0.0.1").trim() || "127.0.0.1",
    mcpPath: String(env.MCP_PATH ?? "/mcp").trim() || "/mcp",
    secretKey: resolveOrCreateSecretKey(),
    publicMcpUrl: String(env.PUBLIC_MCP_URL ?? "").trim(),
    publicMcpBackupUrls: normalizeBackupOrigins(env.PUBLIC_MCP_BACKUP_URLS ?? "", {
      primaryOrigin: normalizeHttpOrigin(env.PUBLIC_MCP_URL ?? ""),
    }),
    turnConfig: normalizeTurnConfig({
      urls: env.LOCAL_MCP_TURN_URLS ?? "",
      username: env.LOCAL_MCP_TURN_USERNAME ?? "",
      credential: env.LOCAL_MCP_TURN_CREDENTIAL ?? "",
    }),
    customIconPath: expandHome(String(env.LOCAL_MCP_CUSTOM_ICON ?? "").trim()),
    tunnelMode: String(env.TUNNEL_MODE || "").trim().toLowerCase(),
    frpProxyType: String(env.FRP_PROXY_TYPE || "http").trim().toLowerCase() || "http",
    quickTunnel: env.CONNECTION_MODE !== "local" && isQuickTunnelMode(env.TUNNEL_MODE),
    serverName: resolveServerName(env.MCP_SERVER_NAME, platform),
    uiLanguage: String(env.UI_LANGUAGE || "auto").trim().toLowerCase() || "auto",
    defaultShell: normalizeDefaultShell(env.DEFAULT_SHELL),
    runningSendMode: normalizeRunningSendMode(env.RUNNING_SEND_MODE || "steer"),
    guideSourceMode: String(env.GUIDE_SOURCE_MODE || "").trim().toLowerCase(),
    guideSourceFile: expandHome(String(env.GUIDE_SOURCE_FILE || "").trim()),
    allowedRoots: parseRoots(env.LOCAL_CONTROL_ROOTS),
    allowWrites: env.ALLOW_WRITES === "1",
    allowShell: env.ALLOW_SHELL === "1",
    allowUnsafeShell: env.ALLOW_UNSAFE_SHELL === "1",
    allowScreenshot: env.ALLOW_SCREENSHOT === "1",
    allowOpen: env.ALLOW_OPEN === "1",
    allowAppleScript: (env.ALLOW_APPLESCRIPT ?? (platform === "darwin" ? "1" : "0")) === "1",
    allowGui: env.ALLOW_GUI === "1",
    linuxDesktop: String(env.LOCALMCP_LINUX_DESKTOP ?? "").trim(),
    linuxHyprlandTools: String(env.LOCALMCP_HYPRLAND_TOOLS ?? "").trim(),
    allowAgents: (env.ALLOW_AGENTS ?? "1") === "1",
    workbenchRoomsEnabled: env.LOCALMCP_WORKBENCH_ROOMS_ENABLED === "1",
    relaxToolAnnotations: parseEnvFlag(env.LOCALMCP_RELAX_TOOL_ANNOTATIONS),
    sensitivePathGuard: (env.SENSITIVE_PATH_GUARD ?? "1") !== "0",
    allowPublicShare: (env.ALLOW_PUBLIC_SHARE ?? "1") === "1",
    antigravityOfficialAcpOnly: isAntigravityOfficialAcpOnly(env),
    controlPin: String(env.LOCAL_CONTROL_PIN ?? ""),
    requireOAuthApprovalPin: env.OAUTH_REQUIRE_APPROVAL_PIN === "1",
    oauthTokenTtlSeconds: Number(env.OAUTH_TOKEN_TTL_SECONDS ?? 2592000),
    maxCommandOutputChars: Number(env.MAX_COMMAND_OUTPUT_CHARS ?? 20000),
    maxReadBytes: Number(env.MAX_READ_BYTES ?? 262144),
    maxDirectoryEntries: Number(env.MAX_DIRECTORY_ENTRIES ?? 500),
    commandTimeoutMs: Number(env.COMMAND_TIMEOUT_MS ?? 15000),
    safeExecutables: parseSafeExecutables(env.SAFE_EXECUTABLES),
    defaultModelEnv: extractDefaultModelEnv(env),
  };

  let lastEnvMtimeMs = -1;
  let lastEnvSize = -1;
  let lastReloadCheckAt = 0;
  let runtimeRelaxOverride = null;
  const secretRotatedListeners = new Set();
  state.configGeneration = 1;

  function setRelaxToolAnnotations(enabled) {
    const next = Boolean(enabled);
    runtimeRelaxOverride = next;
    const changed = state.relaxToolAnnotations !== next;
    state.relaxToolAnnotations = next;
    return changed;
  }

  function onSecretRotated(listener) {
    if (typeof listener !== "function") return () => {};
    secretRotatedListeners.add(listener);
    return () => secretRotatedListeners.delete(listener);
  }

  function reload({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - lastReloadCheckAt < 500) return false;
    lastReloadCheckAt = now;
    try {
      if (!existsSync(state.envFilePath)) return false;
      const st = statSync(state.envFilePath);
      if (!force && st.mtimeMs === lastEnvMtimeMs && st.size === lastEnvSize) return false;
      const parsed = dotenv.parse(readFileSync(state.envFilePath, "utf8"));
      lastEnvMtimeMs = st.mtimeMs;
      lastEnvSize = st.size;
      const prevSecret = state.secretKey;
      const prevPin = state.controlPin;

      const pick = (key) => (Object.prototype.hasOwnProperty.call(parsed, key) ? parsed[key] : env[key]);
      state.allowWrites = pick("ALLOW_WRITES") === "1";
      state.allowShell = pick("ALLOW_SHELL") === "1";
      state.allowUnsafeShell = pick("ALLOW_UNSAFE_SHELL") === "1";
      state.allowScreenshot = pick("ALLOW_SCREENSHOT") === "1";
      state.allowOpen = pick("ALLOW_OPEN") === "1";
      state.allowAppleScript = (pick("ALLOW_APPLESCRIPT") ?? (platform === "darwin" ? "1" : "0")) === "1";
      state.allowGui = pick("ALLOW_GUI") === "1";
      state.linuxDesktop = String(pick("LOCALMCP_LINUX_DESKTOP") ?? "").trim();
      state.linuxHyprlandTools = String(pick("LOCALMCP_HYPRLAND_TOOLS") ?? "").trim();
      state.allowAgents = (pick("ALLOW_AGENTS") ?? "1") === "1";
      state.workbenchRoomsEnabled = pick("LOCALMCP_WORKBENCH_ROOMS_ENABLED") === "1";
      if (Object.prototype.hasOwnProperty.call(parsed, "LOCALMCP_RELAX_TOOL_ANNOTATIONS")) {
        runtimeRelaxOverride = null;
        state.relaxToolAnnotations = parseEnvFlag(parsed.LOCALMCP_RELAX_TOOL_ANNOTATIONS);
      } else if (runtimeRelaxOverride !== null) {
        state.relaxToolAnnotations = runtimeRelaxOverride;
      } else {
        state.relaxToolAnnotations = parseEnvFlag(env.LOCALMCP_RELAX_TOOL_ANNOTATIONS);
      }
      state.sensitivePathGuard = (pick("SENSITIVE_PATH_GUARD") ?? "1") !== "0";
      state.allowPublicShare = (pick("ALLOW_PUBLIC_SHARE") ?? "1") === "1";
      state.antigravityOfficialAcpOnly = isAntigravityOfficialAcpOnly({
        LOCALMCP_AGY_OFFICIAL_ACP_ONLY: pick("LOCALMCP_AGY_OFFICIAL_ACP_ONLY"),
      });
      state.controlPin = String(pick("LOCAL_CONTROL_PIN") ?? "");
      state.requireOAuthApprovalPin = pick("OAUTH_REQUIRE_APPROVAL_PIN") === "1";
      state.publicMcpUrl = String(pick("PUBLIC_MCP_URL") ?? "").trim();
      state.publicMcpBackupUrls = normalizeBackupOrigins(pick("PUBLIC_MCP_BACKUP_URLS") ?? "", {
        primaryOrigin: normalizeHttpOrigin(state.publicMcpUrl),
      });
      state.turnConfig = normalizeTurnConfig({
        urls: pick("LOCAL_MCP_TURN_URLS") ?? "",
        username: pick("LOCAL_MCP_TURN_USERNAME") ?? "",
        credential: pick("LOCAL_MCP_TURN_CREDENTIAL") ?? "",
      });
      state.customIconPath = expandHome(String(pick("LOCAL_MCP_CUSTOM_ICON") ?? "").trim());
      state.primarySkillDir = expandHome(pick("PRIMARY_SKILL_DIR") || "");
      state.disabledSkills = String(pick("DISABLED_SKILLS") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      state.pinnedSkills = String(pick("PINNED_SKILLS") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 10);
      state.disabledSessionEngines = String(pick("DISABLED_SESSION_ENGINES") || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      state.secretKey = pick("SECRET_KEY") || state.secretKey;
      state.tunnelMode = String(pick("TUNNEL_MODE") || "").trim().toLowerCase();
      state.frpProxyType = String(pick("FRP_PROXY_TYPE") || "http").trim().toLowerCase() || "http";
      state.quickTunnel = state.connectionMode !== "local" && isQuickTunnelMode(pick("TUNNEL_MODE"));
      state.serverName = resolveServerName(pick("MCP_SERVER_NAME"), platform);
      state.uiLanguage = String(pick("UI_LANGUAGE") || "auto").trim().toLowerCase() || "auto";
      state.defaultShell = normalizeDefaultShell(pick("DEFAULT_SHELL"));
      if (pick("RUNNING_SEND_MODE") !== undefined) {
        state.runningSendMode = normalizeRunningSendMode(pick("RUNNING_SEND_MODE"));
      }
      state.guideSourceMode = String(pick("GUIDE_SOURCE_MODE") || "").trim().toLowerCase();
      state.guideSourceFile = expandHome(String(pick("GUIDE_SOURCE_FILE") || "").trim());

      if (pick("LOCAL_CONTROL_ROOTS") !== undefined) {
        state.allowedRoots = parseRoots(pick("LOCAL_CONTROL_ROOTS"));
      }
      if (pick("SAFE_EXECUTABLES")) {
        state.safeExecutables = parseSafeExecutables(pick("SAFE_EXECUTABLES"));
      }
      state.defaultModelEnv = extractDefaultModelEnv(parsed, env);
      state.configGeneration += 1;
      if (prevSecret !== state.secretKey || prevPin !== state.controlPin) {
        for (const listener of secretRotatedListeners) {
          try {
            listener({
              prevSecret,
              nextSecret: state.secretKey,
              prevPin,
              nextPin: state.controlPin,
            });
          } catch {}
        }
      }
      state.lastReloadError = null;
      return true;
    } catch (err) {
      state.lastReloadError = err instanceof Error ? err.message : String(err);
      console.error("[local-mcp] Failed to reload .env:", state.lastReloadError);
      return false;
    }
  }

  function hasConfiguredControlPin() {
    return Boolean(state.controlPin && state.controlPin !== "change-me-to-a-long-random-secret");
  }

  function isReadOnlyMode() {
    return !state.allowWrites && !state.allowShell && !state.allowUnsafeShell;
  }

  function getCapabilities() {
    const readOnlyMode = isReadOnlyMode();
    return {
      readOnlyMode,
      sensitivePathGuard: readOnlyMode || state.sensitivePathGuard,
      writes: state.allowWrites,
      shell: state.allowShell,
      unsafeShell: state.allowUnsafeShell,
      screenshot: state.allowScreenshot,
      open: state.allowOpen,
      appleScript: state.allowAppleScript,
      gui: state.allowGui,
      agents: state.allowAgents,
      publicShare: state.allowPublicShare,
      powerShell: platform === "win32",
      readToolsRequireAuth: state.connectionMode !== "local",
      oauth: state.connectionMode !== "local" && !state.quickTunnel,
      pinFallbackForControl: hasConfiguredControlPin(),
    };
  }

  async function canonicalizeGuidePath() {
    if (!state.guideFilePath) return "";
    try {
      const parentReal = await realpath(path.dirname(state.guideFilePath));
      return path.join(parentReal, path.basename(state.guideFilePath));
    } catch {
      return path.resolve(state.guideFilePath);
    }
  }

  let cachedExtraReadRoots = { at: 0, primarySkillDir: "", roots: [] };

  function getCachedExtraReadRoots() {
    const now = Date.now();
    const primary = String(state.primarySkillDir || "");
    if (now - cachedExtraReadRoots.at < 60_000 && cachedExtraReadRoots.primarySkillDir === primary) {
      return cachedExtraReadRoots.roots;
    }
    const roots = [...getStandardSkillCandidates(), { dir: primary }]
      .map((item) => item.dir)
      .filter((dir) => dir && existsSync(dir));
    cachedExtraReadRoots = { at: now, primarySkillDir: primary, roots };
    return roots;
  }

  async function assertAllowedRealPath(candidateRealPath, { accessMode = "write" } = {}) {
    const guideReal = await canonicalizeGuidePath();
    if (guideReal && path.relative(guideReal, candidateRealPath) === "") {
      return;
    }

    const extraReadRoots = accessMode === "read" ? getCachedExtraReadRoots() : [];

    const resolvedRoots = await Promise.all(
      [...state.allowedRoots, ...extraReadRoots].map(async (root) => {
        try {
          return stripWindowsVerbatimPrefix(await realpath(root));
        } catch {
          return stripWindowsVerbatimPrefix(root);
        }
      })
    );
    const normalizedCandidate = stripWindowsVerbatimPrefix(candidateRealPath);
    if (!resolvedRoots.some((root) => isPathInside(root, normalizedCandidate))) {
      throw new Error(`Path "${normalizedCandidate}" is outside LOCAL_CONTROL_ROOTS.`);
    }
  }

  function canonicalizeExistingPrefix(targetPath) {
    const resolved = path.resolve(targetPath);
    try {
      let existing = resolved;
      while (!existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
      return path.join(stripWindowsVerbatimPrefix(realpathSync(existing)), path.relative(existing, resolved));
    } catch {
      return stripWindowsVerbatimPrefix(resolved);
    }
  }
  const botDataRoot = path.resolve(resolveBotDataDir({ config: { state }, env }));
  const realBotDataRoot = canonicalizeExistingPrefix(botDataRoot);
  const botDataRoots = [...new Set([botDataRoot, realBotDataRoot])];
  const privateBotEntries = new Set(["bots", "bot-pending", "bots.sqlite", "bots.sqlite-wal", "bots.sqlite-shm", "bots.sqlite-journal"]);
  function assertPublicPath(candidate, { homeDir = "" } = {}) {
    const realCandidate = canonicalizeExistingPrefix(candidate);
    const candidates = [...new Set([candidate, realCandidate])];
    const parts = realCandidate.split(path.sep);
    const rawParts = candidate.split(path.sep);
    const privateBotData = botDataRoots.some((root) =>
      candidates.some((item) => {
        const relative = path.relative(root, item);
        return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) && privateBotEntries.has(relative.split(path.sep)[0].toLowerCase());
      })
    );
    const isEnvFile = candidates.some((item) => path.relative(state.envFilePath, item) === "");
    if (parts.some(part => /^(?:\.env(?:\..*)?|\.mcp-(?:audit|artifacts|logs)|localmcp-botauthority(?:-test-[a-f0-9]{32})?|\.localmcp-bot-authority(?:-test-[a-f0-9]{32})?)$/i.test(part)) ||
        rawParts.some(part => /^(?:\.env(?:\..*)?|\.mcp-(?:audit|artifacts|logs)|localmcp-botauthority(?:-test-[a-f0-9]{32})?|\.localmcp-bot-authority(?:-test-[a-f0-9]{32})?)$/i.test(part)) ||
        privateBotData ||
        isEnvFile) {
      throw new Error("Private runtime path.");
    }
    if (isReadOnlyMode() || state.sensitivePathGuard) {
      const sensitiveHit = candidates.some((item) => {
        const relUnderTempSessions = tryResolveTempSessionRelativePath(item, {
          config: { state },
          homeDir,
          env,
        });
        return relUnderTempSessions
          ? isSensitiveReadOnlyPath(relUnderTempSessions, { homeDir: "" })
          : isSensitiveReadOnlyPath(item);
      });
      if (sensitiveHit) {
        throw new Error("Sensitive path blocked by sensitive path guard.");
      }
    }
  }

  async function resolveAllowedPath(inputPath, { mustExist = true, accessMode = "write", homeDir = "" } = {}) {
    const normalizedInput = normalizeWslPathForHost(expandHome(inputPath || "."), {
      platform,
      existsSyncFn: existsSync,
      allowedRoots: state.allowedRoots,
    });
    const candidate = path.resolve(cwd, normalizedInput);
    assertPublicPath(candidate, { homeDir });
    if (mustExist) {
      const real = stripWindowsVerbatimPrefix(await realpath(candidate));
      assertPublicPath(real, { homeDir });
      await assertAllowedRealPath(real, { accessMode });
      return real;
    }

    let probe = candidate;
    while (!(await lstat(probe).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    }))) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const realBase = stripWindowsVerbatimPrefix(await realpath(probe));
    const finalPath = path.join(realBase, path.relative(probe, candidate));
    assertPublicPath(finalPath, { homeDir });
    await assertAllowedRealPath(finalPath, { accessMode });
    return finalPath;
  }

  reload({ force: true });

  return {
    state,
    reload,
    setRelaxToolAnnotations,
    onSecretRotated,
    hasConfiguredControlPin,
    isReadOnlyMode,
    getCapabilities,
    resolveAllowedPath,
    assertPublicPath,
  };
}
