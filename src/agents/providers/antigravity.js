import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { isAntigravityOfficialAcpOnly } from "../../core/config.js";
import {
  ISSUE_CODES,
  applyAvailabilityToProbe,
  createStructuredError,
  evaluateEngineAvailability,
  findExecutableOnPath,
} from "../availability.js";
import { pushViaCua } from "../cua-push.js";
import {
  fetchAgyHubModelConfigsCached,
  resolveAntigravityModelAndEffort,
} from "../model-catalog.js";
import { isPidAlive, killProcessTree } from "../process-utils.js";
import {
  ensureAntigravityConfigProjectRegistered,
  readAntigravityWorkspaceMap,
  resolveAntigravityProjectId,
  toAntigravityWorkspaceUri,
  toStandardFileUri,
} from "../projects.js";
import { sanitizeSensitiveText } from "../store.js";
import { detectQuotaSignal } from "../quota-signal.js";
import { randomUUID } from "node:crypto";
import {
  ANTIGRAVITY_PERMISSION_PRESETS,
  buildAntigravityInteractionPayload,
  extractAntigravityLiveInteraction,
  formatAntigravityRpcErrorMessage,
  isAntigravityInputNotRegisteredError,
  normalizeAntigravityPresetFromEnum,
  resolveAntigravityPresetToEnum,
} from "./antigravity-interactions.js";
import { appendTaskLogEvent } from "../task-log.js";
import {
  PLATFORM,
  UUID_FIND_RE,
  findBundledAppExecutable,
  findExecutable,
  guardMacAppQuarantine,
  isUuid,
  resolveCwdPath,
} from "./bin-resolve.js";
import { createWindowProbeState, formatCuaDispatchResult, spawnAsyncCli } from "./cli-runner.js";
import {
  BACKGROUND_TASK_STALE_TIMEOUT_MS,
  DEFAULT_STALE_REPLY_WAIT_WINDOW_MS,
  SUBAGENT_WAKEUP_GRACE_MS,
  buildAgentApiEnv,
  buildAgyArgs,
  captureTranscriptBaseline,
  detectAntigravityStorageFromPath,
  findActiveAntigravityHub,
  findAntigravityTranscriptLocation,
  inferAntigravityState,
  isTranscriptStillAtBaseline,
  parseAgyStreamLine,
  readAntigravityDefaultPlanModel,
  readTranscriptTail,
  resolveAntigravityBrainDir,
  resolveAntigravityBrainDirs,
  resolveAntigravityDaemonDir,
} from "./antigravity-transcript.js";

const execFileAsync = promisify(execFile);

const DEFAULT_MISSING_TRANSCRIPT_GRACE_MS = 90_000;
const UUID_CAPTURE_RE = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
const STRUCTURED_CONV_KEY_PATTERNS = [
  new RegExp(`"conversationId"\\s*:\\s*"${UUID_CAPTURE_RE}"`, "i"),
  new RegExp(`"cascadeId"\\s*:\\s*"${UUID_CAPTURE_RE}"`, "i"),
  new RegExp(`"conversation_id"\\s*:\\s*"${UUID_CAPTURE_RE}"`, "i"),
  new RegExp(`"conversation"\\s*:\\s*\\{\\s*"id"\\s*:\\s*"${UUID_CAPTURE_RE}"`, "i"),
];

function extractUuidFromRpcObject(obj) {
  if (!obj || typeof obj !== "object") return "";
  const candidates = [
    obj?.response?.newConversation?.conversationId,
    obj?.response?.sendMessage?.conversationId,
    obj?.newConversation?.conversationId,
    obj?.conversation?.id,
    obj?.conversationId,
    obj?.cascadeId,
    obj?.conversation_id,
  ];
  for (const cand of candidates) {
    const clean = String(cand || "").trim();
    if (isUuid(clean)) return clean;
  }
  return "";
}

function scanJsonObjectsInText(text) {
  const out = [];
  const src = String(text || "");
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== "{") continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < src.length; j += 1) {
      const ch = src[j];
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === "\\" && inStr) {
        esc = true;
        continue;
      }
      if (ch === '"') {
        inStr = !inStr;
        continue;
      }
      if (inStr) continue;
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const slice = src.slice(i, j + 1);
          try {
            const parsed = JSON.parse(slice);
            if (parsed && typeof parsed === "object") out.push(parsed);
          } catch {}
          i = j;
          break;
        }
      }
    }
  }
  return out;
}

export function isAntigravityRpcEnvelope(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;
  if (/^\s*\{\s*"response"\s*:\s*\{\s*"(?:newConversation|sendMessage|startCascade|sendUserCascadeMessage)"\b/i.test(trimmed)) {
    return true;
  }
  for (const obj of scanJsonObjectsInText(trimmed)) {
    if (
      obj?.response &&
      typeof obj.response === "object" &&
      ("newConversation" in obj.response ||
        "sendMessage" in obj.response ||
        "startCascade" in obj.response ||
        "sendUserCascadeMessage" in obj.response)
    ) {
      return true;
    }
  }
  return false;
}

export function extractAntigravityConversationId(stdout, stderr = "") {
  const rawOut = String(stdout || "").trim();
  const combined = `${rawOut}\n${String(stderr || "").trim()}`.trim();
  if (!combined) return "";

  for (const chunk of [rawOut, combined]) {
    if (!chunk) continue;
    try {
      const parsed = JSON.parse(chunk);
      const id = extractUuidFromRpcObject(parsed);
      if (id) return id;
    } catch {}
  }

  for (const chunk of [rawOut, combined]) {
    if (!chunk) continue;
    for (const line of chunk.split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(t);
        const id = extractUuidFromRpcObject(parsed);
        if (id) return id;
      } catch {}
    }
    for (const obj of scanJsonObjectsInText(chunk)) {
      const id = extractUuidFromRpcObject(obj);
      if (id) return id;
    }
  }

  for (const re of STRUCTURED_CONV_KEY_PATTERNS) {
    const m = combined.match(re);
    if (m && isUuid(m[1])) return m[1];
  }

  // Only fall back to bare UUID matching for plain non-JSON CLI text; never pull UUIDs out of echoed prompt/URL JSON payloads.
  if (!isAntigravityRpcEnvelope(combined) && !/"prompt"\s*:/.test(combined) && !combined.includes("{")) {
    const bare = combined.match(UUID_FIND_RE);
    if (bare && isUuid(bare[0])) return bare[0];
  }
  return "";
}

export function extractAntigravityPlanModelFromMetadata(meta) {
  if (!meta || typeof meta !== "object") return "";
  const convMeta = meta?.response?.conversationMetadata || meta?.conversationMetadata || meta;
  const staticCfg = convMeta?.metadata?.staticConfig || convMeta?.staticConfig || {};
  const candidates = [
    staticCfg?.builtinAgent?.model,
    staticCfg?.cascadeConfig?.plannerConfig?.planModel,
    convMeta?.metadata?.cascadeConfig?.plannerConfig?.planModel,
    convMeta?.cascadeConfig?.plannerConfig?.planModel,
  ];
  for (const val of candidates) {
    const clean = String(val || "").trim();
    if (clean) return clean;
  }
  return "";
}

function markRoomTurn(text, taskId, store) {
  if (!taskId || !store?.getTask?.(taskId)?.fromAgent?.startsWith("room:")) return text;
  return `[LocalMCP room task ${taskId}]\n${text}`;
}

export function createAntigravityAdapter({
  findLsExe: findLsExeOverride,
  findAgyCli: findAgyCliOverride,
  findActiveHub: findActiveHubOverride,
  brainDir: brainDirOverride,
  homeDir: homeDirOverride,
  env: envOverride,
  config = null,
  execAgentApi: execAgentApiOverride,
  fetchImpl: fetchOverride,
  spawnCli: spawnCliOverride,
  now: nowOverride,
  staleReplyWaitWindowMs = DEFAULT_STALE_REPLY_WAIT_WINDOW_MS,
  missingTranscriptGraceMs = DEFAULT_MISSING_TRANSCRIPT_GRACE_MS,
  cuaClient,
  checkQuarantine,
  hubConfigs: hubConfigsOverride = null,
  agyModels: agyModelsOverride = null,
  resolveLiveHubCatalog = typeof findActiveHubOverride !== "function" && typeof fetchOverride !== "function",
} = {}) {
  const winState = createWindowProbeState("antigravity", { cuaClient });
  const getNow = typeof nowOverride === "function" ? nowOverride : () => Date.now();
  const runFetch = typeof fetchOverride === "function" ? fetchOverride : fetch;
  const hasLiveRpcTransport = typeof execAgentApiOverride !== "function" || typeof fetchOverride === "function";
  const resolvedHomeDir = homeDirOverride || os.homedir();
  const effectiveEnv = envOverride || process.env;
  const isOfficialAcpOnly = () => isAntigravityOfficialAcpOnly(effectiveEnv, config);
  const resolveDaemonDir = () => resolveAntigravityDaemonDir(resolvedHomeDir);
  const resolveBrainDir = () => brainDirOverride || resolveAntigravityBrainDir(resolvedHomeDir);
  const resolveBrainDirs = () =>
    brainDirOverride ? [brainDirOverride] : resolveAntigravityBrainDirs(resolvedHomeDir).map((d) => d.dir);
  const resolveTranscriptBrainDir = (targetId = "") => {
    if (brainDirOverride) return brainDirOverride;
    const loc = targetId ? findAntigravityTranscriptLocation(targetId, { homeDir: resolvedHomeDir }) : null;
    return loc?.brainDir || resolveBrainDir();
  };
  const findActiveHub = () => {
    if (isOfficialAcpOnly()) return null;
    return typeof findActiveHubOverride === "function"
      ? findActiveHubOverride()
      : findActiveAntigravityHub(resolveDaemonDir());
  };
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;

  const resolveModelForCall = async ({ model = "", effort = "", activeHub = null, allowDefaultFallback = true } = {}) => {
    let resolved = resolveAntigravityModelAndEffort({
      model,
      effort,
      homeDir: resolvedHomeDir,
      env: effectiveEnv,
      hubConfigs: hubConfigsOverride,
      agyModels: agyModelsOverride,
      allowDefaultFallback,
    });
    const isShortAlias = ["pro", "flash", "flash_lite"].includes(String(resolved.slugModel || "").toLowerCase());
    const needsHubEnrich =
      Boolean(activeHub) &&
      Boolean(resolveLiveHubCatalog) &&
      !hubConfigsOverride &&
      ((!resolved.slugModel && !resolved.enumModel && allowDefaultFallback) ||
        (Boolean(resolved.enumModel) && !resolved.slugModel) ||
        (Boolean(resolved.slugModel) && !resolved.enumModel && !isShortAlias));
    if (needsHubEnrich && !isOfficialAcpOnly()) {
      const liveHubConfigs = await fetchAgyHubModelConfigsCached(resolvedHomeDir, {
        hub: activeHub,
        fetchImpl: runFetch,
        env: effectiveEnv,
        timeoutMs: 1500,
      }).catch(() => null);
      if (liveHubConfigs) {
        resolved = resolveAntigravityModelAndEffort({
          model,
          effort,
          homeDir: resolvedHomeDir,
          env: effectiveEnv,
          hubConfigs: liveHubConfigs,
          agyModels: agyModelsOverride,
          allowDefaultFallback,
        });
      }
    }
    return resolved;
  };

  const findLsExe = () => {
    if (typeof findLsExeOverride === "function") return findLsExeOverride();
    const home = os.homedir();
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const extras =
      PLATFORM === "win32"
        ? [path.join(localAppData, "Programs", "antigravity", "resources", "bin", "language_server.exe")]
        : PLATFORM === "darwin"
        ? [
            "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
            "/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server",
          ]
        : [
            "/opt/antigravity/resources/bin/language_server",
            "/opt/Antigravity/resources/bin/language_server",
            "/usr/lib/antigravity/resources/bin/language_server",
            "/usr/share/antigravity/resources/bin/language_server",
            "/usr/share/antigravity/resources/app/extensions/antigravity/bin/language_server",
          ];
    return findExecutable(["language_server"], extras);
  };

  const findAgyCli = () => {
    if (typeof findAgyCliOverride === "function") return findAgyCliOverride();
    const home = os.homedir();
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const extras = [
      process.env.AGY_BIN || "",
      ...(PLATFORM === "win32"
        ? [path.join(localAppData, "agy", "bin", "agy.exe")]
        : [path.join(home, ".local", "bin", "agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"]),
    ];
    return findExecutable(["agy"], extras);
  };

  // Recent Windows VS Code installs expose the hub through agy.exe without
  // shipping a separate language_server.exe beside it. Keep the native hub
  // transport in that case instead of treating the open VS Code session as
  // CLI-only.
  const findAgentApiExe = () => findLsExe() || (findActiveHub() ? findAgyCli() : "");

  // Bound decoded bytes, including compressed replies from older daemons.
  async function readProbeText(res) {
    if (!res.body?.[Symbol.asyncIterator]) return res.text();
    const chunks = [];
    let bytes = 0;
    for await (const chunk of res.body) {
      bytes += chunk.byteLength;
      if (bytes > 4 * 1024 * 1024) throw new RangeError("Antigravity status response too large");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, bytes).toString("utf8");
  }

  const postConnectRpc = async (hub, servicePath, csrfHeader, errorPrefix, method, payload = {}, timeoutMs = 15_000, probe = false) => {
    if (isOfficialAcpOnly()) {
      throw new Error("Antigravity ConnectRPC is disabled in Official ACP Only mode.");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await runFetch(`http://127.0.0.1:${hub.httpPort}/${servicePath}/${method}`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          [csrfHeader]: hub.csrfToken,
          "connect-protocol-version": "1",
        },
        body: JSON.stringify(payload || {}),
      });
      if (!res.ok) {
        const errBody = await (probe ? readProbeText(res) : res.text()).catch(() => "");
        throw new Error(`${errorPrefix} ${method} HTTP ${res.status}: ${errBody.slice(0, 200)}`);
      }
      if (typeof res.text === "function") {
        const rawText = probe ? await readProbeText(res) : await res.text();
        if (!rawText || !rawText.trim()) return {};
        try {
          return JSON.parse(rawText);
        } catch (err) {
          throw new Error(`${errorPrefix} ${method} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (typeof res.json === "function") {
        return await res.json();
      }
      return {};
    } finally {
      clearTimeout(timer);
    }
  };

  const callConnectRpc = (hub, method, payload = {}, timeoutMs = 15_000, probe = false) =>
    postConnectRpc(hub, "exa.language_server_pb.LanguageServerService", "x-codeium-csrf-token", "ConnectRPC", method, payload, timeoutMs, probe);

  // Queue checks, the live list and single-session views share concurrent reads.
  // Never retain raw trajectories or reuse a previous idle decision for dispatch.
  const probes = new Map();
  function shareProbe(key, read) {
    if (!probes.has(key)) {
      probes.set(key, Promise.resolve().then(read).finally(() => probes.delete(key)));
    }
    return probes.get(key);
  }

  function readSummaries(hub) {
    return shareProbe(hub.httpPort + ":summaries", async () => {
      const res = await callConnectRpc(hub, "GetAllCascadeTrajectories", {}, 2_500, true);
      return res?.trajectorySummaries || {};
    });
  }

  async function probeLive(hub, cascadeId, timeoutMs, { meta, busyOnly = false } = {}) {
    if (!meta) meta = (await readSummaries(hub).catch(() => ({})))[cascadeId];
    const status = String(meta?.status || "");
    const trajectoryId = meta?.trajectoryId;
    const count = Number(meta?.stepCount);
    const start = Number(meta?.lastUserInputStepIndex || 0);
    const running = /RUNNING|IN_PROGRESS/i.test(status);
    if (busyOnly && (running || /WAITING/i.test(status))) {
      return extractAntigravityLiveInteraction({ status, trajectory: { trajectoryId } }, cascadeId);
    }
    const key = [hub.httpPort, cascadeId, trajectoryId, status, count, meta?.lastModifiedTime].join(":");
    return shareProbe(key, async () => {
      if (trajectoryId && status && Number.isSafeInteger(count) && count > 0 &&
          Number.isSafeInteger(start) && start >= 0 && start < count) {
        // Running sessions need the latest interaction. On idle check the whole
        // current turn for still-running commands and outstanding subagents.
        const stepOffset = running ? Math.max(start, count - 16) : start;
        try {
          const result = await callConnectRpc(hub, "GetCascadeTrajectorySteps", { cascadeId, stepOffset }, timeoutMs, true);
          if (!Array.isArray(result?.steps)) throw new Error("Missing trajectory steps");
          return extractAntigravityLiveInteraction({
            status, trajectory: { trajectoryId, steps: result.steps },
          }, cascadeId, stepOffset);
        } catch (err) {
          if (!/HTTP (404|501)|unimplemented/i.test(err.message)) {
            if (running || /WAITING/i.test(status)) {
              return extractAntigravityLiveInteraction({ status, trajectory: { trajectoryId } }, cascadeId);
            }
            throw err;
          }
        }
      }
      // Older hubs lack step counts or the steps RPC. Apply the same byte limit.
      const full = await callConnectRpc(hub, "GetCascadeTrajectory", { cascadeId }, timeoutMs, true);
      return extractAntigravityLiveInteraction(full, cascadeId);
    });
  }

  const callConversationRpc = (hub, method, payload = {}, timeoutMs = 20_000) =>
    postConnectRpc(hub, "product.v1.ConversationService", "x-antigravity-csrf-token", "ConversationService", method, payload, timeoutMs);

  const runAgentApi = async (args, timeoutMs = 20_000) => {
    if (isOfficialAcpOnly()) {
      throw new Error("Antigravity agentapi is disabled in Official ACP Only mode.");
    }
    const lsExe = findAgentApiExe();
    if (!lsExe) {
      throw new Error("Antigravity Agent API executable not found on this machine.");
    }
    const hub = findActiveHub();
    if (!hub) {
      throw new Error("Antigravity is not running (no active daemon hub found).");
    }
    await guardMacAppQuarantine({ engine: "antigravity", bin: lsExe, checkQuarantine, allowCuaFallback: false });
    const env = buildAgentApiEnv(hub);
    const runner = execAgentApiOverride || ((file, execArgs, opts) => execFileAsync(file, execArgs, { windowsHide: true, ...(opts || {}) }));
    const { stdout, stderr } = await runner(lsExe, ["agentapi", ...args], {
      env,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    }).catch((err) => {
      const detail = sanitizeSensitiveText(String(err?.stderr || err?.stdout || err?.message || "").replaceAll(hub.csrfToken, "[REDACTED]"))
        .trim()
        .slice(0, 240);
      throw new Error(detail ? `Agent API request failed: ${detail}` : "Agent API request failed.");
    });
    return {
      stdout: sanitizeSensitiveText(String(stdout || "").replaceAll(hub.csrfToken, "[REDACTED]")),
      stderr: sanitizeSensitiveText(String(stderr || "").replaceAll(hub.csrfToken, "[REDACTED]")),
    };
  };

  return {
    name: "antigravity",
    supportsPush: true,
    usesCustomSpawnCli: typeof spawnCliOverride === "function",

    captureBaseline(targetId) {
      return captureTranscriptBaseline(targetId, resolveTranscriptBrainDir(targetId), getNow());
    },

    async refreshProbe(opts) {
      await winState.refresh(opts);
    },

    probe() {
      const agyCli = findAgyCli();
      if (isOfficialAcpOnly()) {
        const available = Boolean(agyCli);
        const baseProbe = {
          engine: "antigravity",
          available,
          installed: available,
          running: available,
          cliInstalled: available,
          cliReady: available,
          desktopInstalled: false,
          desktopRunning: false,
          desktopExecutable: "",
          supportsPush: available,
          foregroundPush: false,
          queueSupported: false,
          steerSupported: false,
          interruptSupported: available,
          bundledBin: available,
          windowDetected: false,
          hasAgyCli: available,
          executable: agyCli || "",
          dataDir: resolveDaemonDir(),
          transport: available ? "acp" : "none",
          foregroundHint: available
            ? "Official ACP mode via agy acp (desktop hub disabled)"
            : "Official ACP mode enabled; install agy CLI to use Antigravity",
          detail: available
            ? "Antigravity official ACP mode (agy acp)"
            : "Antigravity official ACP mode enabled, but agy CLI not installed",
        };
        const onPath = agyCli ? Boolean(findExecutableOnPath(["agy"])) : true;
        const availability = evaluateEngineAvailability(baseProbe, {
          onPath,
          cliEntry: agyCli || "",
        });
        return applyAvailabilityToProbe(baseProbe, availability);
      }
      const lsExe = findLsExe();
      const agentApiExe = findAgentApiExe();
      const guiExe = findBundledAppExecutable("antigravity");
      const desktopExe = lsExe || guiExe;
      const hub = agentApiExe ? findActiveHub() : null;
      const agentApiReady = Boolean(agentApiExe && hub);
      const win = winState.get();
      const windowDetected = Boolean(agentApiReady || win.detected);
      const desktopInstalled = Boolean(desktopExe || windowDetected);
      const desktopRunning = Boolean(hub || win.detected);
      const available = Boolean(agentApiReady || agyCli || windowDetected);
      const transport = agentApiReady ? "agentapi" : agyCli ? "agy_cli" : windowDetected ? "cua_ui" : "none";
      const baseProbe = {
        engine: "antigravity",
        available,
        installed: Boolean(desktopExe || agyCli || windowDetected),
        running: desktopRunning,
        cliInstalled: Boolean(agyCli),
        cliReady: Boolean(agyCli),
        desktopInstalled,
        desktopRunning,
        desktopExecutable: guiExe || "",
        supportsPush: available,
        foregroundPush: Boolean(agentApiReady || windowDetected),
        queueSupported: agentApiReady,
        steerSupported: Boolean(agentApiReady || (!agyCli && windowDetected)),
        interruptSupported: Boolean(agentApiReady || agyCli || windowDetected),
        bundledBin: Boolean(lsExe || agyCli),
        windowDetected,
        hasAgyCli: Boolean(agyCli),
        executable: agentApiReady ? agentApiExe : agyCli || desktopExe || "",
        dataDir: resolveDaemonDir(),
        transport,
        foregroundHint: agentApiReady
          ? "Live foreground push via Antigravity desktop agentapi"
          : agyCli
          ? "Background headless execution via agy CLI (desktop daemon not running)"
          : desktopInstalled
          ? "Antigravity installed; start desktop app to enable foreground push"
          : "Antigravity not installed",
        detail: agentApiReady && agyCli
          ? "Antigravity desktop agentapi (foreground) & agy CLI ready"
          : agentApiReady
          ? "Active Antigravity desktop daemon ready (agentapi)"
          : agyCli
          ? "Antigravity agy CLI ready (headless fallback)"
          : desktopInstalled
          ? "Antigravity installed but daemon not running"
          : "Antigravity not installed",
      };
      const onPath = agyCli ? Boolean(findExecutableOnPath(["agy"])) : true;
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath,
        cliEntry: agyCli || "",
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },

    listSessions({ limit = 10 } = {}) {
      const brainDirs = resolveBrainDirs();
      const officialAcpOnly = isOfficialAcpOnly();
      const agentApiReady = !officialAcpOnly && Boolean(findAgentApiExe() && findActiveHub());
      const agyCli = findAgyCli();
      const pushReady = Boolean(agentApiReady || agyCli);
      const maxDirs = Math.max(1, Math.min(Number(limit) || 10, 30));
      const dirById = new Map();
      for (const brainDir of brainDirs) {
        if (!existsSync(brainDir)) continue;
        try {
          for (const name of readdirSync(brainDir).filter((n) => isUuid(n))) {
            const full = path.join(brainDir, name);
            const st = statSync(full);
            if (!st.isDirectory()) continue;
            const prev = dirById.get(name);
            if (!prev || st.mtimeMs >= prev.mtimeMs) {
              dirById.set(name, {
                id: name,
                full,
                brainDir,
                storage: detectAntigravityStorageFromPath(brainDir),
                mtimeMs: st.mtimeMs,
              });
            }
          }
        } catch {
          continue;
        }
      }
      const dirs = [...dirById.values()]
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, maxDirs);
      if (dirs.length === 0) return [];

      const nowMs = getNow();
      const wsMapCache = new Map();
      return dirs.map((d) => {
        const wsRoot = path.dirname(d.brainDir);
        let wsMap = wsMapCache.get(wsRoot);
        if (!wsMap) {
          wsMap = readAntigravityWorkspaceMap(wsRoot);
          wsMapCache.set(wsRoot, wsMap);
        }
        const tail = readTranscriptTail(d.id, 8, d.brainDir);
        const { entries, mtimeMs } = tail;
        const inferred = inferAntigravityState(entries, mtimeMs || d.mtimeMs, nowMs, {
          activeBackgroundTasks: tail.activeBackgroundTasks,
        });
        const busyState = inferred.status === "working" ? "busy" : inferred.status === "input_required" ? "waiting" : "idle";
        const wsInfo = wsMap.get(d.id);
        const isDesktop = d.storage === "desktop";
        return {
          id: `antigravity:${d.id}`,
          agentId: `ag:${d.id.slice(0, 8)}`,
          sessionId: d.id,
          engine: "antigravity",
          antigravityStorage: d.storage,
          ...(wsInfo?.cwd ? { cwd: wsInfo.cwd, projectName: wsInfo.projectName } : {}),
          status: busyState,
          supportsPush: pushReady,
          foregroundPush: isDesktop ? agentApiReady : false,
          queueSupported: isDesktop ? agentApiReady : false,
          transport: isDesktop && agentApiReady ? "agentapi" : agyCli ? (officialAcpOnly || !isDesktop ? "acp" : "agy_cli") : "none",
          updatedAt: new Date(mtimeMs || d.mtimeMs).toISOString(),
          preview: inferred.summary.slice(0, 140),
        };
      });
    },

    listSessionIds({ limit = 200 } = {}) {
      const brainDirs = resolveBrainDirs();
      const maxItems = Math.max(1, Math.min(Number(limit) || 200, 500));
      const byId = new Map();
      for (const brainDir of brainDirs) {
        if (!existsSync(brainDir)) continue;
        try {
          for (const name of readdirSync(brainDir).filter((n) => isUuid(n))) {
            const full = path.join(brainDir, name);
            try {
              const st = statSync(full);
              if (!st.isDirectory()) continue;
              const prev = byId.get(name);
              if (!prev || st.mtimeMs >= prev.mtimeMs) {
                byId.set(name, {
                  id: `antigravity:${name}`,
                  sessionId: name,
                  engine: "antigravity",
                  updatedAt: new Date(st.mtimeMs).toISOString(),
                  mtimeMs: st.mtimeMs,
                });
              }
            } catch {
              continue;
            }
          }
        } catch {
          continue;
        }
      }
      return [...byId.values()]
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, maxItems)
        .map(({ mtimeMs: _ignored, ...rest }) => rest);
    },

    async registerWorkspace(projectDir) {
      if (!projectDir) return null;
      const resolvedDir = resolveCwdPath(projectDir);
      const configRes = ensureAntigravityConfigProjectRegistered(resolvedDir, resolvedHomeDir);
      const activeHub = findActiveHub();
      let rpcOk = false;
      if (activeHub) {
        const stdUri = toStandardFileUri(resolvedDir);
        rpcOk = await callConnectRpc(activeHub, "AddTrackedWorkspace", { workspace: resolvedDir })
          .then(() => true)
          .catch(() =>
            callConnectRpc(activeHub, "AddTrackedWorkspace", { workspace: stdUri })
              .then(() => true)
              .catch(() => false)
          );
      }
      if (!rpcOk && !configRes.updated && !configRes.alreadyPresent) return null;
      return {
        ok: true,
        workspace: resolvedDir,
        ...(configRes.projectId ? { projectId: configRes.projectId } : {}),
      };
    },

    async dispatch({
      prompt,
      cwd,
      strictProjectWindow,
      title = "MCP Agent Task",
      model = "",
      effort = "",
      profile = "",
      mode = "",
      headless = false,
      taskId,
      store,
    }) {
      prompt = markRoomTurn(prompt, taskId, store);
      const lsExe = findAgentApiExe();
      const activeHub = findActiveHub();
      const agentApiReady = Boolean(lsExe && activeHub);
      const agyCli = findAgyCli();
      const resolvedModel = await resolveModelForCall({
        model,
        effort,
        activeHub,
        allowDefaultFallback: true,
      });
      const shouldScopeWorkspace = Boolean(cwd) && strictProjectWindow !== false;
      const requireScopedWorkspace = strictProjectWindow === true && Boolean(cwd);

      const startProjectScopedForeground = async () => {
        if (cwd && activeHub) {
          const resolvedDir = resolveCwdPath(cwd);
          const agyUri = toAntigravityWorkspaceUri(resolvedDir);
          const stdUri = toStandardFileUri(resolvedDir);
          const projectId = resolveAntigravityProjectId(resolvedDir, resolvedHomeDir);
          let lastWorkspaceBindError = null;

          // Tier 1: Antigravity 2.0 official ConversationService/CreateConversation (binds projectId + model atomically).
          // When only an unmapped MODEL_PLACEHOLDER_* enum is known without a readable slug, route to Tier 2 so the exact enum is honored.
          if (projectId && (resolvedModel.slugModel || !resolvedModel.enumModel)) {
            const baseCreatePayload = {
              projectId,
              title: title || "MCP Agent Task",
              prompt: [{ text: prompt }],
            };
            const createPayload = resolvedModel.slugModel
              ? { ...baseCreatePayload, model: resolvedModel.slugModel }
              : baseCreatePayload;
            try {
              let convRes = null;
              try {
                convRes = await callConversationRpc(activeHub, "CreateConversation", createPayload, 20_000);
              } catch (firstErr) {
                const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
                if (createPayload.model && /\b(?:unknown model|invalid_argument)\b|HTTP 400\b/i.test(msg)) {
                  convRes = await callConversationRpc(activeHub, "CreateConversation", baseCreatePayload, 20_000);
                } else {
                  throw firstErr;
                }
              }
              const convId = String(convRes?.conversation?.id || "").trim();
              if (convId) {
                return {
                  sessionId: convId,
                  projectId,
                  workspaceUri: agyUri,
                  cwd: resolvedDir,
                  status: "working",
                  statusMessage: `Antigravity project conversation started (${convId.slice(0, 8)})`,
                  remoteStopSupported: true,
                  transport: "agentapi_connectrpc",
                  foregroundVisible: true,
                };
              }
            } catch (err) {
              lastWorkspaceBindError = err;
              // Fall through to StartCascade or agentapi CLI if ConversationService is unavailable.
            }
          }

          // Tier 2: StartCascade + SendUserCascadeMessage (or agentapi send-message when no enum planModel is available).
          // StartCascadeRequest.requestedModel is a proto enum string (e.g. "MODEL_PLACEHOLDER_M556"), not an object; omit when empty.
          // Never send bare SendUserCascadeMessage without plannerConfig.planModel because it returns async HTTP 200
          // and then fails executor construction 1ms later with "plan model not specified".
          const enumPlanModel =
            resolvedModel.enumModel ||
            (!String(model || "").trim() ? readAntigravityDefaultPlanModel(resolvedHomeDir) : "");

          if (shouldScopeWorkspace) {
            try {
              await callConnectRpc(activeHub, "AddTrackedWorkspace", { workspace: resolvedDir }).catch(() =>
                callConnectRpc(activeHub, "AddTrackedWorkspace", { workspace: stdUri }).catch(() => null)
              );
              const startPayload = {
                source: "CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE",
                workspaceUris: [agyUri],
                overrideWorkspaceUris: [agyUri],
                metadata: { ideName: "antigravity" },
                ...(enumPlanModel ? { requestedModel: enumPlanModel } : {}),
              };
              const startRes = await callConnectRpc(activeHub, "StartCascade", startPayload, 15_000);
              const cascadeId = String(startRes?.cascadeId || "").trim();
              if (cascadeId) {
                if (enumPlanModel) {
                  try {
                    await callConnectRpc(
                      activeHub,
                      "SendUserCascadeMessage",
                      {
                        cascadeId,
                        items: [{ text: prompt }],
                        metadata: { ideName: "antigravity" },
                        cascadeConfig: {
                          plannerConfig: {
                            planModel: enumPlanModel,
                          },
                        },
                      },
                      20_000
                    );
                  } catch {
                    const fallbackSendArgs = ["send-message", `--title=${title || "MCP Agent Task"}`];
                    if (resolvedModel.slugModel) fallbackSendArgs.push(`--model=${resolvedModel.slugModel}`);
                    fallbackSendArgs.push(cascadeId, prompt);
                    try {
                      await runAgentApi(fallbackSendArgs, 20_000);
                    } catch (sendErr) {
                      if (!resolvedModel.slugModel) throw sendErr;
                      await runAgentApi(
                        ["send-message", `--title=${title || "MCP Agent Task"}`, cascadeId, prompt],
                        20_000
                      );
                    }
                  }
                } else {
                  await runAgentApi(
                    ["send-message", `--title=${title || "MCP Agent Task"}`, cascadeId, prompt],
                    20_000
                  );
                }
                return {
                  sessionId: cascadeId,
                  ...(projectId ? { projectId } : {}),
                  workspaceUri: agyUri,
                  cwd: resolvedDir,
                  status: "working",
                  statusMessage: `Antigravity project conversation started (${cascadeId.slice(0, 8)})`,
                  remoteStopSupported: true,
                  transport: "agentapi_connectrpc",
                  foregroundVisible: true,
                };
              }
            } catch (err) {
              lastWorkspaceBindError = err;
              // Fall through unless explicit project/cwd requires workspace binding.
            }
          }

          if (requireScopedWorkspace) {
            const detail = lastWorkspaceBindError instanceof Error
              ? lastWorkspaceBindError.message
              : String(lastWorkspaceBindError || "workspace RPC did not return a session ID");
            throw createStructuredError(
              `Antigravity failed to bind requested workspace '${resolvedDir}' (${detail}).`,
              {
                engine: "antigravity",
                issue: "workspace_bind_failed",
                nextStep:
                  "Verify Antigravity desktop daemon is reachable and responsive, or dispatch with headless=true.",
              }
            );
          }
        }

        const args = ["new-conversation", `--title=${title || "MCP Agent Task"}`];
        if (resolvedModel.slugModel) args.push(`--model=${resolvedModel.slugModel}`);
        if (profile) args.push(`--profile=${profile}`);
        args.push(prompt);
        const { stdout, stderr } = await runAgentApi(args, 25_000);
        const combined = `${stdout}\n${stderr}`.trim();
        const sessionId = extractAntigravityConversationId(stdout, stderr);
        if (!sessionId) {
          throw new Error(`Antigravity new-conversation did not return a conversation ID: ${combined.slice(0, 240)}`);
        }
        return {
          sessionId,
          status: "working",
          statusMessage: `Antigravity foreground conversation started (${sessionId.slice(0, 8)})`,
          remoteStopSupported: Boolean(findActiveHub()),
          transport: "agentapi",
          foregroundVisible: true,
        };
      };

      if (!headless && agentApiReady) {
        try {
          return await startProjectScopedForeground();
        } catch (err) {
          if (!agyCli || !taskId || !store) throw err;
        }
      }

      // Keep a live desktop conversation in its native UI context. Falling back
      // to agy CLI here starts a separate process without the desktop MCP setup.
      if (!headless) {
        await winState.refresh();
        if (winState.get().detected) {
          const cuaRes = await pushViaCua({
            engine: "antigravity",
            message: prompt,
            title,
            cwd: cwd || "",
            strictProjectWindow: shouldScopeWorkspace,
            newSession: true,
            cuaClient,
          });
          return formatCuaDispatchResult(cuaRes);
        }
      }

      if (agyCli && taskId && store) {
        await guardMacAppQuarantine({ engine: "antigravity", bin: agyCli, checkQuarantine, allowCuaFallback: false });
        const targetCwd = cwd || process.cwd();
        const args = buildAgyArgs({
          prompt,
          model: resolvedModel.slugModel,
          effort: resolvedModel.effort,
          profile,
          mode,
          cwd: targetCwd,
        });
        const child = runSpawnCli({
          bin: agyCli,
          args,
          cwd: targetCwd,
          taskId,
          store,
          parseLine: parseAgyStreamLine,
        });
        return {
          pid: child.pid || null,
          status: "working",
          statusMessage: "Antigravity agy CLI task started",
          remoteStopSupported: true,
          transport: "agy_cli",
          foregroundVisible: false,
        };
      }

      if (!agentApiReady) {
        throw new Error("Antigravity desktop daemon is not running and agy CLI is unavailable.");
      }

      return await startProjectScopedForeground();
    },

    async inspect(task) {
      const unverifiedReply = (message = "Antigravity 已有回复，但无法确认是否属于此任务，请检查会话并回报核查结果。") => {
        return {
          status: "input_required",
          pid: null,
          statusMessage: message,
          inputRequests: { result_verification: { kind: "result_verification", requestId: randomUUID(), taskId: task.taskId, summary: message } },
        };
      };
      if (task.pid) {
        if (isPidAlive(task.pid)) {
          return { status: "working", statusMessage: "Antigravity agy CLI is running" };
        }
        const nowMs = getNow();
        const tail = task.sessionId ? readTranscriptTail(task.sessionId, 16, resolveTranscriptBrainDir(task.sessionId)) : { entries: [], mtimeMs: 0 };
        const inferred = inferAntigravityState(tail.entries || [], tail.mtimeMs || 0, nowMs);
        if (
          task.sessionId &&
          inferred.status === "completed" &&
          !isTranscriptStillAtBaseline(tail, inferred, task, nowMs, staleReplyWaitWindowMs)
        ) {
          return unverifiedReply();
        }
        return {
          status: "failed",
          pid: null,
          statusMessage: "Antigravity CLI process exited before completion",
          error: { code: -32000, message: "Antigravity CLI process is no longer running." },
        };
      }
      if (!task.sessionId) {
        return { status: task.status, statusMessage: task.statusMessage };
      }
      let unattributedQuota = null;
      const quotaTail = readTranscriptTail(task.sessionId, 16, resolveTranscriptBrainDir(task.sessionId));
      if (!quotaTail.skippedLines && quotaTail.lineCount > Number(task.baselineLineCount || 0)) {
        const newEntries = quotaTail.entries.slice(-Math.min(quotaTail.entries.length, quotaTail.lineCount - Number(task.baselineLineCount || 0)));
        const boundary = newEntries.findLastIndex((entry) => entry.type === "USER_INPUT");
        for (const entry of newEntries.slice(boundary + 1)) {
          if (!/error|failed/i.test(`${entry.type || ""} ${entry.status || ""}`)) continue;
          const signal = detectQuotaSignal(entry.content || "", { engine: "antigravity", errorContext: true });
          if (!signal) continue;
          unattributedQuota = signal;
          break;
        }
      }
      const inspected = await (async () => {
      const findRunningPendingSubagent = async (pendingIds, parentMtimeMs, activeHub, nowMs) => {
        const cleanIds = Array.from(new Set((pendingIds || []).map((id) => String(id || "").trim()).filter(isUuid))).slice(0, 6);
        if (cleanIds.length === 0) return null;
        for (const subId of cleanIds) {
          const subBrainDir = resolveTranscriptBrainDir(subId);
          let rpcChecked = false;
          if (activeHub) {
            try {
              const subLive = await probeLive(activeHub, subId, 2_500);
              rpcChecked = true;
              if (subLive.running || subLive.waiting) {
                return { subId, state: subLive.waiting ? "waiting" : "running" };
              }
              if (subLive.idle) {
                const subTail = readTranscriptTail(subId, 8, subBrainDir);
                if (
                  subTail.mtimeMs > 0 &&
                  nowMs - subTail.mtimeMs < SUBAGENT_WAKEUP_GRACE_MS &&
                  subTail.mtimeMs >= Number(parentMtimeMs || 0)
                ) {
                  return { subId, state: "waking_parent" };
                }
                continue;
              }
            } catch {
              // Fall through to transcript probe below.
            }
          }
          if (!rpcChecked) {
            const subTail = readTranscriptTail(subId, 16, subBrainDir);
            if (subTail.entries.length === 0) {
              const subDir = path.join(subBrainDir, subId);
              if (existsSync(subDir)) {
                try {
                  const st = statSync(subDir);
                  if (nowMs - st.mtimeMs < 30_000) {
                    return { subId, state: "starting" };
                  }
                } catch {
                  // Ignore stat race.
                }
              }
              continue;
            }
            const subInferred = inferAntigravityState(subTail.entries, subTail.mtimeMs, nowMs, {
              activeBackgroundTasks: subTail.activeBackgroundTasks,
            });
            if (
              subInferred.status === "input_required" ||
              (subInferred.status === "working" &&
                (subInferred.hasActiveBackgroundTasks || nowMs - subTail.mtimeMs < 180_000))
            ) {
              return { subId, state: subInferred.status };
            }
            if (
              subInferred.status === "completed" &&
              subTail.mtimeMs > 0 &&
              nowMs - subTail.mtimeMs < SUBAGENT_WAKEUP_GRACE_MS &&
              subTail.mtimeMs >= Number(parentMtimeMs || 0)
            ) {
              return { subId, state: "waking_parent" };
            }
          }
        }
        return null;
      };

      const activeHubForInspect = findActiveHub();
      let rpcConfirmedNoBackgroundTasks = false;
      let rpcConfirmedIdle = false;
      let rpcPendingSubagentIds = [];
      if (activeHubForInspect && hasLiveRpcTransport && isUuid(task.sessionId)) {
        try {
          const live = await probeLive(activeHubForInspect, task.sessionId, 5_000);
          if (live.waiting) {
            const summary =
              live.pendingPermission?.title ||
              live.pendingQuestion?.questions?.[0]?.question ||
              "Waiting for user confirmation";
            return {
              status: "input_required",
              statusMessage: summary.slice(0, 200),
              inputRequests: live.pendingPermission
                ? { antigravity_permission: live.pendingPermission }
                : live.pendingQuestion
                ? { antigravity_question: live.pendingQuestion }
                : { approval: { kind: "approval", summary } },
            };
          }
          if (live.running) {
            const tailRunning = readTranscriptTail(task.sessionId, 8, resolveTranscriptBrainDir(task.sessionId));
            const inferredRunning = inferAntigravityState(tailRunning.entries, tailRunning.mtimeMs, getNow(), {
              activeBackgroundTasks: tailRunning.activeBackgroundTasks,
            });
            const bgTitle = live.activeBackgroundTasks?.[0]?.title || "";
            return {
              status: "working",
              statusMessage:
                inferredRunning.summary.slice(0, 200) ||
                (bgTitle ? `Waiting for background task: ${bgTitle}`.slice(0, 200) : "Antigravity conversation is running"),
            };
          }
          if (live.idle) {
            rpcConfirmedIdle = true;
            rpcConfirmedNoBackgroundTasks = !Array.isArray(live.activeBackgroundTasks) || live.activeBackgroundTasks.length === 0;
            rpcPendingSubagentIds = Array.isArray(live.pendingSubagentIds) ? live.pendingSubagentIds : [];
          }
        } catch {
          // Fall through to metadata + transcript inspection.
        }
      }
      let metadataText = "";
      if (!isOfficialAcpOnly() && isUuid(task.sessionId)) {
        try {
          const { stdout } = await runAgentApi(["get-conversation-metadata", task.sessionId], 10_000);
          metadataText = stdout.trim();
        } catch {
          // Fallback purely to transcript if metadata call fails transiently.
        }
      }
      const nowMs = getNow();
      const tail = readTranscriptTail(task.sessionId, 16, resolveTranscriptBrainDir(task.sessionId));
      const inferred = inferAntigravityState(tail.entries, tail.mtimeMs, nowMs, {
        activeBackgroundTasks: rpcConfirmedNoBackgroundTasks ? [] : tail.activeBackgroundTasks,
      });
      const runningHint = /"running"\s*:\s*true|STATUS_RUNNING|in_progress/i.test(metadataText);
      const waitingMetaHint = /"status"\s*:\s*"(?:waiting|waiting_approval|input_required)"|WAITING_FOR_USER|STATUS_WAITING|"pending_?approval"\s*:\s*true/i.test(metadataText);
      const hadExistingTranscript = Boolean(
        (Number.isFinite(task.baselineMtimeMs) && Number(task.baselineMtimeMs) > 0) ||
          (Number.isFinite(task.baselineLineCount) && Number(task.baselineLineCount) > 0) ||
          (Number.isFinite(task.baselineSize) && Number(task.baselineSize) > 0) ||
          task.baselineTailFingerprint ||
          task.baselinePlannerFingerprint ||
          task.baselineSummary
      );
      if (!hadExistingTranscript && tail.entries.length === 0) {
        const dispatchedAtMs = Number.isFinite(task.dispatchedAtMs)
          ? Number(task.dispatchedAtMs)
          : Date.parse(task.createdAt || "") || 0;
        const elapsedMs = dispatchedAtMs > 0 ? Math.max(0, nowMs - dispatchedAtMs) : 0;
        const maxHardWaitMs = Math.max(missingTranscriptGraceMs * 4, 300_000);
        if ((!runningHint && !waitingMetaHint && elapsedMs >= missingTranscriptGraceMs) || elapsedMs >= maxHardWaitMs) {
          return {
            status: "failed",
            statusMessage: "Antigravity session did not start (no transcript found)",
            error: {
              code: -32000,
              message: "Antigravity conversation produced no transcript within the startup grace window.",
            },
          };
        }
      }

      const lastEntry = tail.entries[tail.entries.length - 1];
      const dispatchedAt = Number(task.dispatchedAtMs) || Date.parse(task.createdAt || "") || nowMs;
      const newTurnObserved = tail.lineCount > Number(task.baselineLineCount || 0) ||
        (!task.baselineLineCount && tail.mtimeMs > Number(task.baselineMtimeMs || 0));
      if (newTurnObserved && ((!unattributedQuota && inferred.status === "failed") || (rpcConfirmedIdle && lastEntry?.type === "USER_INPUT" && nowMs - dispatchedAt >= 15_000))) {
        return unverifiedReply("Antigravity 暂无可确认属于此任务的结果。请先检查会话，再回报核查结果或决定是否重试。");
      }

      if (isTranscriptStillAtBaseline(tail, inferred, task, nowMs, staleReplyWaitWindowMs)) {
        return {
          status: "working",
          statusMessage: "Waiting for Antigravity session to start new turn",
        };
      }

      let status = inferred.status;
      if (waitingMetaHint && status !== "completed") {
        status = "input_required";
      } else if (runningHint && status === "completed") {
        status = "working";
      }

      if (status === "completed") {
        const candidateSubagents = [
          ...rpcPendingSubagentIds,
          ...(Array.isArray(tail.pendingSubagents) ? tail.pendingSubagents.map((s) => s.conversationId) : []),
        ];
        if (candidateSubagents.length > 0) {
          const activeSub = await findRunningPendingSubagent(candidateSubagents, tail.mtimeMs, activeHubForInspect, nowMs);
          if (activeSub) {
            return {
              status: "working",
              statusMessage:
                inferred.summary.slice(0, 200) ||
                `Waiting for subagent ${activeSub.subId.slice(0, 8)}`,
            };
          }
        }
        if (!waitingMetaHint && !runningHint &&
            task.fromAgent?.startsWith("room:") && task.taskId && tail.roomTaskId === task.taskId &&
            ["agentapi", "agentapi_connectrpc"].includes(task.transport) &&
            !tail.skippedLines && lastEntry?.type === "PLANNER_RESPONSE" && lastEntry.source === "MODEL" &&
            lastEntry.status === "DONE" && !lastEntry.tool_calls?.length && typeof lastEntry.content === "string" && lastEntry.content.trim()) {
          return { status: "completed", statusMessage: "Antigravity room reply received",
            result: { summary: sanitizeSensitiveText(lastEntry.content.trim()) } };
        }
        return unverifiedReply();
      }
      if (status === "input_required") {
        return {
          status: "input_required",
          statusMessage: inferred.summary.slice(0, 200) || "Waiting for user input",
          inputRequests: inferred.inputRequests || {
            approval: {
              kind: "approval",
              summary: inferred.summary.slice(0, 200) || "Antigravity waiting for user confirmation",
            },
          },
        };
      }
      return {
        status: "working",
        statusMessage: inferred.summary.slice(0, 200) || "Antigravity conversation is running",
      };
      })();
      if (!unattributedQuota) return inspected;
      return {
        ...inspected,
        unattributedQuota,
        unattributedQuotaMessage: `会话中出现额度或限流提示，尚不能确认是否属于此任务，请检查会话。原始提示：${unattributedQuota.rawExcerpt}`,
      };
    },

    async getLiveInteraction(sessionId) {
      const cleanSid = String(sessionId || "").trim();
      if (!cleanSid || !isUuid(cleanSid)) {
        return {
          sessionId: cleanSid,
          trajectoryId: "",
          runStatus: "",
          running: false,
          waiting: false,
          stepIndex: -1,
          pendingPermission: null,
          pendingQuestion: null,
        };
      }
      const activeHub = findActiveHub();
      if (!activeHub || !hasLiveRpcTransport) {
        return {
          sessionId: cleanSid,
          trajectoryId: "",
          runStatus: "",
          running: false,
          waiting: false,
          stepIndex: -1,
          pendingPermission: null,
          pendingQuestion: null,
        };
      }
      return probeLive(activeHub, cleanSid, 5_000);
    },

    async getAllLiveStatuses({ maxDetailProbes = 12 } = {}) {
      const activeHub = findActiveHub();
      if (!activeHub || !hasLiveRpcTransport) return null;
      const summaries = await readSummaries(activeHub);
      const bySessionId = new Map();
      const activeCandidates = [];
      for (const [rawId, meta] of Object.entries(summaries)) {
        const sid = String(rawId || "").trim();
        if (!sid || !meta || typeof meta !== "object") continue;
        const runStatus = String(meta.status || "").trim();
        const isWaiting = /WAITING/i.test(runStatus);
        const isRunning = !isWaiting && /RUNNING|IN_PROGRESS/i.test(runStatus);
        const isIdle = !isWaiting && !isRunning && /IDLE|COMPLETED|DONE/i.test(runStatus);
        const lastModifiedMs = Date.parse(String(meta.lastModifiedTime || "")) || 0;
        const entry = {
          sessionId: sid,
          trajectoryId: String(meta.trajectoryId || "").trim(),
          runStatus,
          running: isRunning,
          waiting: isWaiting,
          idle: isIdle,
          lastModifiedMs,
          stepIndex: -1,
          pendingPermission: null,
          pendingQuestion: null,
        };
        bySessionId.set(sid, entry);
        if (isRunning || isWaiting) {
          activeCandidates.push(entry);
        }
      }
      if (activeCandidates.length > 0 && maxDetailProbes > 0) {
        activeCandidates.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));
        const toProbe = activeCandidates.slice(0, maxDetailProbes);
        await Promise.allSettled(
          toProbe.map(async (item) => {
            const live = await probeLive(activeHub, item.sessionId, 2_500, { meta: summaries[item.sessionId] });
            if (!live) return;
            bySessionId.set(item.sessionId, {
              ...item,
              ...live,
              lastModifiedMs: item.lastModifiedMs,
            });
          })
        );
      }
      return {
        fetchedAt: Date.now(),
        bySessionId,
      };
    },

    async respondToInteraction({
      sessionId,
      trajectoryId = "",
      stepIndex,
      interactionType = "",
      optionId = "",
      allow,
      scope = "",
      cancelled = false,
      userDenyInstruction = "",
      absolutePathUri = "",
      proposedCommandLine = "",
      responses = null,
    } = {}) {
      const cleanSid = String(sessionId || "").trim();
      if (!cleanSid || !isUuid(cleanSid)) {
        throw new Error("Invalid Antigravity session ID.");
      }
      const activeHub = findActiveHub();
      if (!activeHub) {
        throw new Error("Antigravity desktop daemon is not running.");
      }
      let resolvedTrajId = String(trajectoryId || "").trim();
      let resolvedStepIndex = Number.isInteger(Number(stepIndex)) ? Number(stepIndex) : -1;
      let resolvedType = String(interactionType || "").trim();
      let resolvedAbsUri = String(absolutePathUri || "").trim();
      let resolvedCmd = String(proposedCommandLine || "").trim();
      let resolvedResponses = responses;

      if (!resolvedTrajId || resolvedStepIndex < 0 || !resolvedType) {
        const trajRes = await callConnectRpc(activeHub, "GetCascadeTrajectory", { cascadeId: cleanSid }, 5_000);
        const live = extractAntigravityLiveInteraction(trajRes, cleanSid);
        if (!live.waiting) {
          return { ok: false, error: "当前会话没有待确认的 Antigravity 交互请求" };
        }
        resolvedTrajId = resolvedTrajId || live.trajectoryId;
        if (resolvedStepIndex < 0) resolvedStepIndex = live.stepIndex;
        if (!resolvedType) {
          resolvedType = live.pendingQuestion
            ? "ask_question"
            : live.pendingPermission?.interactionType || "permission";
        }
        if (!resolvedAbsUri && live.pendingPermission?.absolutePathUri) {
          resolvedAbsUri = live.pendingPermission.absolutePathUri;
        }
        if (!resolvedCmd && live.pendingPermission?.proposedCommandLine) {
          resolvedCmd = live.pendingPermission.proposedCommandLine;
        }
        if (resolvedType === "ask_question" && !Array.isArray(resolvedResponses) && live.pendingQuestion?.questions) {
          resolvedResponses = live.pendingQuestion.questions.map((q) => ({
            question: q.question,
            options: q.options,
            isMultiSelect: q.multiSelect,
            selectedOptionIds: [],
            writeInResponse: "",
            skipped: false,
          }));
        }
      }

      const interaction = buildAntigravityInteractionPayload({
        trajectoryId: resolvedTrajId,
        stepIndex: resolvedStepIndex,
        interactionType: resolvedType,
        optionId,
        allow,
        scope,
        cancelled,
        userDenyInstruction,
        absolutePathUri: resolvedAbsUri,
        proposedCommandLine: resolvedCmd,
        responses: resolvedResponses,
      });

      try {
        await callConnectRpc(
          activeHub,
          "HandleCascadeUserInteraction",
          {
            cascadeId: cleanSid,
            interaction,
          },
          15_000
        );
      } catch (err) {
        if (isAntigravityInputNotRegisteredError(err)) {
          const trajRes = await callConnectRpc(activeHub, "GetCascadeTrajectory", { cascadeId: cleanSid }, 5_000).catch(
            () => null
          );
          const steps = Array.isArray(trajRes?.trajectory?.steps) ? trajRes.trajectory.steps : [];
          const targetStep = resolvedStepIndex >= 0 && resolvedStepIndex < steps.length ? steps[resolvedStepIndex] : null;
          const targetStatus = String(targetStep?.status || "").trim().toUpperCase();
          const live = trajRes ? extractAntigravityLiveInteraction(trajRes, cleanSid) : null;

          if (targetStatus === "CORTEX_STEP_STATUS_DONE" || targetStatus === "CORTEX_STEP_STATUS_RUNNING") {
            return {
              ok: true,
              alreadyResolved: true,
              engine: "antigravity",
              sessionId: cleanSid,
              trajectoryId: resolvedTrajId,
              stepIndex: resolvedStepIndex,
              interactionType: resolvedType,
            };
          }

          const cleanOpt = String(optionId || "").trim().toLowerCase();
          const isDenyOrCancel =
            Boolean(cancelled) || allow === false || cleanOpt === "deny" || cleanOpt.startsWith("reject");

          if (targetStatus === "CORTEX_STEP_STATUS_WAITING" && isDenyOrCancel) {
            try {
              await callConnectRpc(activeHub, "CancelCascadeInvocation", { cascadeId: cleanSid }, 10_000);
              return {
                ok: true,
                cancelledViaFallback: true,
                engine: "antigravity",
                sessionId: cleanSid,
                trajectoryId: resolvedTrajId,
                stepIndex: resolvedStepIndex,
                interactionType: resolvedType,
              };
            } catch {
              // Fall through to stale error response below.
            }
          }

          if (
            targetStatus === "CORTEX_STEP_STATUS_CANCELED" ||
            targetStatus === "CORTEX_STEP_STATUS_ERROR" ||
            (live && !live.waiting)
          ) {
            return {
              ok: false,
              stale: true,
              code: "interaction_expired",
              error: "当前审批请求已失效或已被中断，已刷新会话状态",
            };
          }

          return {
            ok: false,
            stale: true,
            code: "input_not_registered",
            error: "该审批通道已在 Antigravity 中失效，请中断会话或在桌面端继续",
          };
        }
        throw new Error(formatAntigravityRpcErrorMessage(err, "Antigravity 交互审批失败"));
      }

      return {
        ok: true,
        engine: "antigravity",
        sessionId: cleanSid,
        trajectoryId: resolvedTrajId,
        stepIndex: resolvedStepIndex,
        interactionType: resolvedType,
      };
    },

    async getPermissionSettings() {
      const activeHub = findActiveHub();
      if (!activeHub) {
        return {
          available: false,
          preset: "",
          presetEnum: "",
          artifactReviewMode: "",
          presets: ANTIGRAVITY_PERMISSION_PRESETS.map((p) => p.id),
        };
      }
      const res = await callConnectRpc(activeHub, "GetPermissionSettings", {}, 5_000);
      const presetEnum = String(res?.globalPreset || "").trim();
      return {
        available: true,
        preset: normalizeAntigravityPresetFromEnum(presetEnum),
        presetEnum,
        artifactReviewMode: String(res?.globalArtifactReviewMode || "").trim(),
        presets: ANTIGRAVITY_PERMISSION_PRESETS.map((p) => p.id),
      };
    },

    async updatePermissionSettings({ preset = "" } = {}) {
      const presetEnum = resolveAntigravityPresetToEnum(preset);
      if (!presetEnum) {
        throw new Error(`Unsupported Antigravity permission preset: ${preset}`);
      }
      const activeHub = findActiveHub();
      if (!activeHub) {
        throw new Error("Antigravity desktop daemon is not running.");
      }
      await callConnectRpc(activeHub, "UpdatePermissionSettings", { preset: presetEnum }, 8_000);
      return {
        ok: true,
        preset: normalizeAntigravityPresetFromEnum(presetEnum),
        presetEnum,
      };
    },

    async getSessionStatus(sessionId, { busyOnly = false } = {}) {
      const cleanSid = String(sessionId || "").trim();
      if (!cleanSid || !isUuid(cleanSid)) {
        return { status: "idle", busy: false, waiting: false };
      }
      let metaRunning = false;
      let metaWaiting = false;
      let metaKnownIdle = false;
      let rpcConfirmedNoBg = false;
      const sessBrainDir = resolveTranscriptBrainDir(cleanSid);
      const hasBrainDir = existsSync(path.join(sessBrainDir, cleanSid));
      const activeHub = findActiveHub();
      if (hasBrainDir && activeHub && hasLiveRpcTransport) {
        try {
          const live = await probeLive(activeHub, cleanSid, 4_000, { busyOnly });
          if (live.waiting) {
            return {
              status: "waiting",
              busy: true,
              waiting: true,
              reason: "antigravity live trajectory waiting confirmation",
              pendingPermission: live.pendingPermission,
              pendingQuestion: live.pendingQuestion,
            };
          }
          if (live.running) {
            metaRunning = true;
          } else if (live.runStatus && /IDLE|DONE|COMPLETED|CANCEL/i.test(live.runStatus)) {
            metaKnownIdle = true;
            rpcConfirmedNoBg = !Array.isArray(live.activeBackgroundTasks) || live.activeBackgroundTasks.length === 0;
          }
        } catch {
          // Fall back to agentapi metadata probe below.
        }
      }
      if (!metaRunning && !metaKnownIdle && hasBrainDir && findAgentApiExe() && activeHub) {
        try {
          const { stdout } = await runAgentApi(["get-conversation-metadata", cleanSid], 5_000);
          const text = String(stdout || "").trim();
          metaRunning = /"running"\s*:\s*true|STATUS_RUNNING|in_progress/i.test(text);
          metaWaiting = /"status"\s*:\s*"(?:waiting|waiting_approval|input_required)"|WAITING_FOR_USER|STATUS_WAITING|"pending_?approval"\s*:\s*true/i.test(text);
          metaKnownIdle = /"running"\s*:\s*false/i.test(text) && !metaWaiting;
        } catch {
          // Probe falls back to transcript state below.
        }
      }
      if (metaWaiting) {
        return { status: "waiting", busy: true, waiting: true, reason: "antigravity metadata waiting confirmation" };
      }
      if (metaRunning) {
        return { status: "busy", busy: true, waiting: false, reason: "antigravity metadata running" };
      }

      const nowMs = getNow();
      const tail = readTranscriptTail(cleanSid, 16, sessBrainDir);
      if (tail.entries.length > 0) {
        const inferred = inferAntigravityState(tail.entries, tail.mtimeMs, nowMs, {
          activeBackgroundTasks: rpcConfirmedNoBg ? [] : tail.activeBackgroundTasks,
        });
        if (inferred.status === "input_required" && nowMs - tail.mtimeMs < 86_400_000) {
          return { status: "waiting", busy: true, waiting: true, reason: "antigravity transcript input_required" };
        }
        if (
          inferred.status === "working" &&
          inferred.hasActiveBackgroundTasks &&
          !rpcConfirmedNoBg &&
          tail.mtimeMs > 0 &&
          nowMs - tail.mtimeMs < BACKGROUND_TASK_STALE_TIMEOUT_MS
        ) {
          return { status: "busy", busy: true, waiting: false, reason: "antigravity background task running" };
        }
        if (inferred.status === "working" && !metaKnownIdle && tail.mtimeMs > 0 && nowMs - tail.mtimeMs < 120_000) {
          return { status: "busy", busy: true, waiting: false, reason: "antigravity transcript active" };
        }
      }
      return {
        status: "idle",
        busy: false,
        waiting: false,
        ...(metaKnownIdle ? { authoritative: true } : hasBrainDir ? { authoritative: false } : {}),
      };
    },

    async steer({
      targetId,
      title = "Steering Guidance",
      message,
      cwd = "",
      model = "",
      effort = "",
      asUser = true,
      headless = false,
    }) {
      const cleanTargetId = String(targetId || "").trim();
      if (isOfficialAcpOnly()) {
        return { supported: false, reason: "antigravity_official_acp_only" };
      }
      const activeHub = findActiveHub();
      const agentApiReady = Boolean(findAgentApiExe() && activeHub);
      const canUseLiveRpc = Boolean(activeHub) && hasLiveRpcTransport;
      if (!headless && cleanTargetId && isUuid(cleanTargetId) && agentApiReady) {
        if (canUseLiveRpc) {
          const live = await this.getLiveInteraction(cleanTargetId).catch(() => null);
          if (live?.waiting) {
            return { supported: false, reason: "waiting_interaction" };
          }
          if (asUser !== false) {
            try {
              const resolvedModel = await resolveModelForCall({
                model,
                effort,
                activeHub,
                allowDefaultFallback: true,
              });
              let enumPlanModel = resolvedModel.enumModel || "";
              if (!enumPlanModel && findAgentApiExe()) {
                try {
                  const { stdout } = await runAgentApi(["get-conversation-metadata", cleanTargetId], 5_000);
                  const meta = JSON.parse(String(stdout || "{}"));
                  enumPlanModel = extractAntigravityPlanModelFromMetadata(meta);
                } catch {}
              }
              if (!enumPlanModel) {
                enumPlanModel = readAntigravityDefaultPlanModel(resolvedHomeDir);
              }
              if (enumPlanModel) {
                const baseline = captureTranscriptBaseline(cleanTargetId, resolveTranscriptBrainDir(cleanTargetId), getNow());
                await callConnectRpc(
                  activeHub,
                  "SendUserCascadeMessage",
                  {
                    cascadeId: cleanTargetId,
                    items: [{ text: message }],
                    metadata: { ideName: "antigravity" },
                    cascadeConfig: {
                      plannerConfig: {
                        planModel: enumPlanModel,
                      },
                    },
                  },
                  20_000
                );
                return {
                  delivered: true,
                  transport: "agentapi_connectrpc",
                  foregroundVisible: true,
                  asUser: true,
                  output: `Steered Antigravity conversation (${cleanTargetId.slice(0, 8)})`,
                  baseline,
                  steered: true,
                  steerStrategy: "agentapi_inject",
                };
              }
            } catch {
              // Fall back to agentapi send-message below if direct Connect-RPC fails.
            }
          }
        }
        const res = await this.pushMessage({
          targetId: cleanTargetId,
          title,
          message,
          cwd,
          model,
          effort,
          asUser,
          headless: false,
          noCliFallback: true,
        });
        if (!res?.delivered || res?.transport === "agy_cli") {
          return { supported: false, reason: "antigravity_live_inject_failed" };
        }
        return {
          ...res,
          steered: true,
          steerStrategy: "agentapi_inject",
        };
      }
      if (!headless && !agentApiReady && !findAgyCli()) {
        await winState.refresh();
        if (winState.get().detected && cuaClient) {
          return await pushViaCua({ engine: "antigravity", message, title, cwd, mode: "steer", cuaClient });
        }
      }
      return { supported: false, reason: "antigravity_daemon_offline" };
    },

    async pushMessage({
      targetId,
      title = "External Notification",
      message,
      cwd = "",
      model = "",
      effort = "",
      asUser = true,
      headless = false,
      noCliFallback = false,
      deliveryMode = "auto",
      taskId = null,
      store = null,
    }) {
      message = markRoomTurn(message, taskId, store);
      const cleanTargetId = String(targetId || "").trim();
      if (!cleanTargetId) {
        await winState.refresh();
        if (winState.get().detected && cuaClient) {
          return await pushViaCua({ engine: "antigravity", message, title, cuaClient });
        }
        throw createStructuredError("Antigravity pushMessage requires a full UUID conversation ID (got '<empty>').", {
          engine: "antigravity",
          issue: "invalid_session_id",
          nextStep:
            "Run agent_list (include_sessions=true) to retrieve the full sessionId UUID, or pass a unique ag:<shortId> prefix via agent_dispatch / agent_notify.",
        });
      }
      if (!isUuid(cleanTargetId)) {
        throw createStructuredError(
          `Antigravity pushMessage requires a full UUID conversation ID (got '${cleanTargetId}').`,
          {
            engine: "antigravity",
            issue: "invalid_session_id",
            nextStep:
              "Run agent_list (include_sessions=true) to retrieve the full sessionId UUID, or pass a unique ag:<shortId> prefix via agent_dispatch / agent_notify.",
          }
        );
      }

      const baseline = captureTranscriptBaseline(cleanTargetId, resolveTranscriptBrainDir(cleanTargetId), getNow());
      const officialAcpOnly = isOfficialAcpOnly();
      const activeHub = officialAcpOnly ? null : findActiveHub();
      const agentApiReady = !officialAcpOnly && Boolean(findAgentApiExe() && activeHub);
      const agyCli = findAgyCli();
      const hasExplicitModelOrEffort = Boolean(String(model || "").trim() || String(effort || "").trim());
      const resolvedFollowUp = hasExplicitModelOrEffort
        ? await resolveModelForCall({
            model,
            effort,
            activeHub,
            allowDefaultFallback: Boolean(String(effort || "").trim()),
          })
        : { slugModel: "", enumModel: "", effort: "" };

      const sendViaAgentApi = async () => {
        const cleanTitle = title || "External Notification";
        const sendArgs = ["send-message", `--title=${cleanTitle}`];
        if (resolvedFollowUp.slugModel) sendArgs.push(`--model=${resolvedFollowUp.slugModel}`);
        sendArgs.push(cleanTargetId, message);
        const { stdout, stderr } = await runAgentApi(sendArgs, 20_000);
        const rawOut = `${stdout}\n${stderr}`.trim();
        return {
          delivered: true,
          transport: "agentapi",
          foregroundVisible: true,
          asUser: false,
          output: isAntigravityRpcEnvelope(rawOut)
            ? `Dispatched message to Antigravity (${cleanTargetId.slice(0, 8)})`
            : rawOut.slice(0, 400),
          baseline,
        };
      };

      const canUseLiveRpc = Boolean(activeHub) && hasLiveRpcTransport;

      if (!officialAcpOnly && !headless && cleanTargetId && agentApiReady) {
        if (asUser !== false && canUseLiveRpc) {
          try {
            const resolvedModel = hasExplicitModelOrEffort
              ? resolvedFollowUp
              : await resolveModelForCall({
                  model,
                  effort,
                  activeHub,
                  allowDefaultFallback: true,
                });
            let enumPlanModel = resolvedModel.enumModel || "";
            if (!enumPlanModel && findAgentApiExe()) {
              try {
                const { stdout } = await runAgentApi(["get-conversation-metadata", cleanTargetId], 5_000);
                const meta = JSON.parse(String(stdout || "{}"));
                enumPlanModel = extractAntigravityPlanModelFromMetadata(meta);
              } catch {}
            }
            if (!enumPlanModel) {
              enumPlanModel = readAntigravityDefaultPlanModel(resolvedHomeDir);
            }
            if (enumPlanModel) {
              await callConnectRpc(
                activeHub,
                "SendUserCascadeMessage",
                {
                  cascadeId: cleanTargetId,
                  items: [{ text: message }],
                  metadata: { ideName: "antigravity" },
                  cascadeConfig: {
                    plannerConfig: {
                      planModel: enumPlanModel,
                    },
                  },
                },
                20_000
              );
              return {
                delivered: true,
                transport: "agentapi_connectrpc",
                foregroundVisible: true,
                asUser: true,
                output: `Dispatched user message to Antigravity (${cleanTargetId.slice(0, 8)})`,
                baseline,
              };
            }
          } catch {
            // Fall back to agentapi send-message below if ConnectRPC fails.
          }
        }
        try {
          return await sendViaAgentApi();
        } catch (err) {
          if (err?.issue === ISSUE_CODES.QUARANTINED && !agyCli) {
            await winState.refresh();
            if (winState.get().detected) {
              return await pushViaCua({ engine: "antigravity", message, title, cuaClient });
            }
            throw err;
          }
          if (!agyCli || noCliFallback) throw err;
        }
      }

      // A running desktop window has the MCP and approval context the caller
      // selected. Do not silently redirect it to the standalone agy CLI.
      if (!officialAcpOnly && !headless && !noCliFallback) {
        await winState.refresh();
        if (winState.get().detected) {
          return await pushViaCua({
            engine: "antigravity",
            message,
            title,
            cwd,
            mode: deliveryMode === "interrupt" ? "interrupt" : deliveryMode === "steer" ? "steer" : "send",
            cuaClient,
          });
        }
      }

      if (agyCli && cleanTargetId && !noCliFallback) {
        const guard = await guardMacAppQuarantine({
          engine: "antigravity",
          bin: agyCli,
          checkQuarantine,
          winState,
          cuaClient,
          message,
          title,
          allowCuaFallback: true,
        });
        if (guard.cuaResult) return guard.cuaResult;
        const payload = title ? `[${title}]\n${message}` : message;
        const args = buildAgyArgs({
          prompt: payload,
          model: resolvedFollowUp.slugModel,
          effort: resolvedFollowUp.effort,
          conversationId: cleanTargetId,
        });
        const child = runSpawnCli({
          bin: agyCli,
          args,
          cwd: cwd || process.cwd(),
          taskId: taskId && store ? taskId : null,
          store: taskId && store ? store : null,
          parseLine: parseAgyStreamLine,
        });
        if (child?.pid) {
          return {
            delivered: true,
            transport: "agy_cli",
            foregroundVisible: false,
            pid: child.pid,
            output: `Dispatched follow-up via agy CLI (pid=${child.pid})`,
            baseline,
          };
        }
        throw new Error("Antigravity agy CLI failed to spawn.");
      }

      if (officialAcpOnly) {
        throw createStructuredError(
          "Antigravity official ACP mode requires agy CLI for follow-up messages.",
          {
            engine: "antigravity",
            issue: "not_installed",
            nextStep: "Install agy CLI or disable Antigravity Official ACP Only mode.",
          }
        );
      }

      return sendViaAgentApi();
    },

    async cancel(task, reason = "") {
      if (task?.logPath) {
        appendTaskLogEvent(task.logPath, "cancel", reason || "Cancelled by caller");
      }
      const sessionId = String(task?.sessionId || "").trim();
      if (task?.pid) {
        const killed = await killProcessTree(task.pid);
        if (killed || !isUuid(sessionId)) {
          return { processKilled: killed, remoteStopSupported: true };
        }
      }
      const activeHub = findActiveHub();
      if (sessionId && isUuid(sessionId) && activeHub) {
        try {
          await callConnectRpc(activeHub, "CancelCascadeInvocation", { cascadeId: sessionId }, 10_000);
          return { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" };
        } catch {
          try {
            await callConnectRpc(
              activeHub,
              "CancelCascade",
              { cascadeId: sessionId, reason: reason || "Stopped from Web UI" },
              10_000
            );
            return { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" };
          } catch {
            // Fall through to agentapi message fallback if Connect-RPC cancellation fails.
          }
        }
      }
      if (!isOfficialAcpOnly() && sessionId && reason) {
        await runAgentApi(
          ["send-message", "--title=Task Cancelled", sessionId, `[Cancelled] ${reason}`],
          10_000
        ).catch(() => {});
      }
      return {
        processKilled: false,
        remoteStopSupported: false,
      };
    },
  };
}
