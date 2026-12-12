"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const UPDATE_STATES = Object.freeze([
  "idle",
  "checking",
  "available",
  "downloading",
  "verifying",
  "ready_to_restart",
  "disabled",
  "error",
]);

const UPDATE_POLICIES = Object.freeze([
  "auto_hot_notify_restart",
  "notify_only",
  "disabled",
]);

const DEFAULT_UPDATE_POLICY = "auto_hot_notify_restart";
const DEFAULT_RELEASE_URL = "https://github.com/ssesweb/local-mcp/releases/latest";
const MAX_HIGHLIGHTS = 3;
const MAX_SUMMARY_CHARS = 140;
const MAX_HIGHLIGHT_CHARS = 160;
const DEFAULT_STALE_TASK_MAX_AGE_MS = 6 * 60 * 60 * 1000;

const SECURITY_SIGNAL_RE =
  /\b(?:security|cve-\d{4}-\d+|vulnerability|vuln|exploit|rce|xss|csrf|ssrf|privilege\s+escalation|auth\s+bypass|critical\s+fix|hotfix)\b|安全漏洞|高危|紧急修复|权限绕过|越权|注入漏洞/i;

const processNotifiedVersionMap = new Map();
const processConsumedPostUpdateMap = new Map();

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomicSafe(filePath, data) {
  if (!filePath) return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Compare two semantic version strings (major.minor.patch).
 */
function compareSemver(a, b) {
  const pa = String(a || "0.0.0")
    .trim()
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0")
    .trim()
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

function maxSemver(a, b) {
  const sa = String(a || "").trim().replace(/^v/i, "");
  const sb = String(b || "").trim().replace(/^v/i, "");
  if (!sa) return sb;
  if (!sb) return sa;
  return compareSemver(sa, sb) >= 0 ? sa : sb;
}

/**
 * Normalize update policy string with optional legacy autoUpdate boolean fallback.
 */
function normalizeUpdatePolicy(policy, autoUpdateFallback = undefined) {
  const raw = String(policy || "").trim().toLowerCase();
  if (UPDATE_POLICIES.includes(raw)) {
    return raw;
  }
  if (typeof autoUpdateFallback === "boolean") {
    return autoUpdateFallback ? "auto_hot_notify_restart" : "notify_only";
  }
  return DEFAULT_UPDATE_POLICY;
}

function isAutoUpdateEnabledForPolicy(policy) {
  return normalizeUpdatePolicy(policy) === "auto_hot_notify_restart";
}

function resolveArtifactDir({ artifactDir = "", dataDir = "" } = {}) {
  if (artifactDir) return String(artifactDir);
  if (dataDir) return path.join(String(dataDir), ".mcp-artifacts");
  return "";
}

function getUpdateStateFilePath(artifactDir) {
  return artifactDir ? path.join(artifactDir, "update-state.json") : "";
}

function getDesktopSettingsFilePath(artifactDir) {
  return artifactDir ? path.join(artifactDir, "desktop-settings.json") : "";
}

/**
 * Read persisted update policy, agent notification mute toggle, and consumed versions.
 */
function readUpdatePreferences({ artifactDir = "", dataDir = "", settings = null } = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  const diskSettings = settings && typeof settings === "object" ? settings : readJsonSafe(getDesktopSettingsFilePath(resolvedArt));
  const diskState = readJsonSafe(getUpdateStateFilePath(resolvedArt));

  let policy = DEFAULT_UPDATE_POLICY;
  if (diskSettings && (typeof diskSettings.updatePolicy === "string" || typeof diskSettings.autoUpdate === "boolean")) {
    policy = normalizeUpdatePolicy(diskSettings.updatePolicy, diskSettings.autoUpdate);
  } else if (diskState && (typeof diskState.policy === "string" || typeof diskState.updatePolicy === "string" || typeof diskState.autoUpdate === "boolean")) {
    policy = normalizeUpdatePolicy(diskState.policy || diskState.updatePolicy, diskState.autoUpdate);
  }

  let notifyAgentOnUpdate = true;
  if (diskSettings && typeof diskSettings.notifyAgentOnUpdate === "boolean") {
    notifyAgentOnUpdate = diskSettings.notifyAgentOnUpdate;
  } else if (diskState && typeof diskState.notifyAgentOnUpdate === "boolean") {
    notifyAgentOnUpdate = diskState.notifyAgentOnUpdate;
  }

  const memNotified = resolvedArt ? processNotifiedVersionMap.get(resolvedArt) || "" : "";
  const diskNotified = String(diskState?.lastNotifiedVersion || diskSettings?.lastNotifiedVersion || "").trim().replace(/^v/i, "");
  const lastNotifiedVersion = diskState ? maxSemver(diskNotified, memNotified) : diskNotified;

  const memConsumedPost = resolvedArt ? processConsumedPostUpdateMap.get(resolvedArt) || "" : "";
  const diskConsumedPost = String(diskState?.consumedPostUpdateVersion || "").trim().replace(/^v/i, "");
  const consumedPostUpdateVersion = diskState ? maxSemver(diskConsumedPost, memConsumedPost) : diskConsumedPost;

  return {
    policy,
    autoUpdate: isAutoUpdateEnabledForPolicy(policy),
    notifyAgentOnUpdate,
    lastNotifiedVersion,
    consumedPostUpdateVersion,
    diskState,
  };
}

/**
 * Atomically merge and persist update preference and notification consumption fields.
 */
function writeUpdatePreferences({
  artifactDir = "",
  dataDir = "",
  policy = undefined,
  autoUpdate = undefined,
  notifyAgentOnUpdate = undefined,
  lastNotifiedVersion = undefined,
  consumedPostUpdateVersion = undefined,
  justUpdated = undefined,
} = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  const statePath = getUpdateStateFilePath(resolvedArt);
  if (!statePath) return null;

  let existing = readJsonSafe(statePath);
  if (!existing && fs.existsSync(statePath)) {
    try {
      fs.copyFileSync(statePath, `${statePath}.corrupt-${Date.now()}`);
    } catch {}
    existing = {};
  }
  existing = existing || {};
  const next = { ...existing };

  if (policy !== undefined || typeof autoUpdate === "boolean") {
    const resolvedPolicy = normalizeUpdatePolicy(
      policy !== undefined ? policy : existing.policy || existing.updatePolicy,
      typeof autoUpdate === "boolean" ? autoUpdate : existing.autoUpdate
    );
    next.policy = resolvedPolicy;
    next.updatePolicy = resolvedPolicy;
    next.autoUpdate = isAutoUpdateEnabledForPolicy(resolvedPolicy);
  }
  if (typeof notifyAgentOnUpdate === "boolean") {
    next.notifyAgentOnUpdate = notifyAgentOnUpdate;
  }
  if (lastNotifiedVersion !== undefined) {
    const cleanVer = String(lastNotifiedVersion || "").trim().replace(/^v/i, "");
    next.lastNotifiedVersion = cleanVer;
    next.lastNotifiedAt = cleanVer ? new Date().toISOString() : "";
  }
  if (consumedPostUpdateVersion !== undefined) {
    const cleanPostVer = String(consumedPostUpdateVersion || "").trim().replace(/^v/i, "");
    next.consumedPostUpdateVersion = cleanPostVer;
  }
  if (justUpdated !== undefined) {
    next.justUpdated = justUpdated;
  }
  next.updatedAt = new Date().toISOString();
  const wrote = writeJsonAtomicSafe(statePath, next);
  if (!wrote && resolvedArt) {
    if (lastNotifiedVersion !== undefined) {
      const cleanVer = String(lastNotifiedVersion || "").trim().replace(/^v/i, "");
      if (cleanVer) {
        processNotifiedVersionMap.set(resolvedArt, maxSemver(processNotifiedVersionMap.get(resolvedArt) || "", cleanVer));
      } else {
        processNotifiedVersionMap.delete(resolvedArt);
      }
    }
    if (consumedPostUpdateVersion !== undefined) {
      const cleanPostVer = String(consumedPostUpdateVersion || "").trim().replace(/^v/i, "");
      if (cleanPostVer) {
        processConsumedPostUpdateMap.set(resolvedArt, maxSemver(processConsumedPostUpdateMap.get(resolvedArt) || "", cleanPostVer));
      } else {
        processConsumedPostUpdateMap.delete(resolvedArt);
      }
    }
  }
  return next;
}

function resolveLangBucket(uiLanguage = "") {
  const raw = String(uiLanguage || process.env.UI_LANGUAGE || process.env.LC_ALL || process.env.LANG || "zh")
    .trim()
    .toLowerCase();
  if (raw.startsWith("en")) return "en";
  if (raw.startsWith("ja")) return "ja";
  if (raw.startsWith("zh")) return "zh";
  return "zh";
}

function cleanMarkdownText(raw) {
  return String(raw || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
    .replace(/^[-*+\u2022]\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateClean(text, maxChars) {
  const clean = String(text || "").trim();
  if (!clean || clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 3)).trim()}...`;
}

function isNoiseLine(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return true;
  if (/^(?:irm|curl|wget|npm|npx|brew|winget|scoop)\s+/i.test(trimmed)) return true;
  if (/^https?:\/\/\S+$/i.test(trimmed)) return true;
  if (/^(?:sha-?256|checksums?|downloads?|full changelog|platform|windows|macos|windows portable)\b/i.test(trimmed)) {
    return true;
  }
  return false;
}

function parseNotesFromReleaseBody(rawBody) {
  const clean = String(rawBody || "").split(/(?:###|<summary[^>]*>(?:<b>)?)\s*SHA-256/i)[0];
  const lines = clean.split(/\r?\n/);
  const notesI18n = {};
  let currentLang = "";
  let inFence = false;
  const flat = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || line.startsWith("|") || line.startsWith(">")) continue;
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(简体中文|中文)/i.test(line)) {
      currentLang = "zh";
      notesI18n.zh = notesI18n.zh || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*English\b/i.test(line)) {
      currentLang = "en";
      notesI18n.en = notesI18n.en || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(日本語|Japanese)/i.test(line)) {
      currentLang = "ja";
      notesI18n.ja = notesI18n.ja || [];
      continue;
    }
    if (/^<\/details>/i.test(line) || /^#{1,3}\s+/.test(line)) {
      currentLang = "";
      continue;
    }
    if (/^<\/?[a-z][^>]*>/i.test(line)) continue;
    const item = cleanMarkdownText(line);
    if (!item || isNoiseLine(item)) continue;
    if (currentLang) {
      notesI18n[currentLang].push(item);
    } else {
      flat.push(item);
    }
  }
  const primary = notesI18n.zh?.length ? notesI18n.zh : flat;
  return { notes: primary, notesI18n };
}

function extractFirstSentence(text, maxChars = MAX_SUMMARY_CHARS) {
  const clean = cleanMarkdownText(text);
  if (!clean) return "";
  const clauseMatch = clean.match(/^(.{12,}?[。！？.!?])(?:\s|$)/);
  if (clauseMatch && clauseMatch[1].length <= maxChars) {
    return clauseMatch[1].trim();
  }
  const colonIdx = clean.search(/[:：]/);
  if (colonIdx >= 6 && colonIdx <= 48) {
    const rest = clean.slice(colonIdx + 1).trim();
    if (rest) {
      const combined = `${clean.slice(0, colonIdx).trim()}: ${rest.split(/[；;。！？.!?]/)[0].trim()}`;
      if (combined.length <= maxChars) return combined;
    }
  }
  return truncateClean(clean, maxChars);
}

/**
 * Extract a concise 1-sentence summary, up to 3 highlights, and urgency from manifest or GitHub release body.
 */
function extractReleaseDigest({
  rawBody = "",
  releaseTitle = "",
  notes = [],
  notesI18n = {},
  summary = "",
  highlights = [],
  urgency = "",
  publishedAt = "",
  releaseUrl = "",
  uiLanguage = "auto",
} = {}) {
  const parsedBody = rawBody ? parseNotesFromReleaseBody(rawBody) : { notes: [], notesI18n: {} };
  const mergedI18n = {};
  for (const lang of ["zh", "en", "ja"]) {
    const src =
      Array.isArray(notesI18n?.[lang]) && notesI18n[lang].length > 0
        ? notesI18n[lang]
        : Array.isArray(parsedBody.notesI18n?.[lang]) && parsedBody.notesI18n[lang].length > 0
        ? parsedBody.notesI18n[lang]
        : [];
    if (src.length > 0) {
      mergedI18n[lang] = src.map((x) => cleanMarkdownText(x)).filter(Boolean);
    }
  }

  const bucket = resolveLangBucket(uiLanguage);
  const rawCandidates = [];
  if (Array.isArray(highlights) && highlights.length > 0) {
    rawCandidates.push(...highlights);
  } else if (mergedI18n[bucket]?.length) {
    rawCandidates.push(...mergedI18n[bucket]);
  } else if (Array.isArray(notes) && notes.length > 0) {
    rawCandidates.push(...notes);
  } else if (mergedI18n.zh?.length) {
    rawCandidates.push(...mergedI18n.zh);
  } else if (mergedI18n.en?.length) {
    rawCandidates.push(...mergedI18n.en);
  } else if (parsedBody.notes?.length) {
    rawCandidates.push(...parsedBody.notes);
  }

  const dedupedHighlights = [];
  const seen = new Set();
  for (const item of rawCandidates) {
    const cleaned = truncateClean(cleanMarkdownText(item), MAX_HIGHLIGHT_CHARS);
    if (!cleaned || isNoiseLine(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    dedupedHighlights.push(cleaned);
    if (dedupedHighlights.length >= MAX_HIGHLIGHTS) break;
  }

  const explicitSummary = cleanMarkdownText(summary);
  const derivedSummary = explicitSummary
    ? truncateClean(explicitSummary, MAX_SUMMARY_CHARS)
    : dedupedHighlights.length > 0
    ? extractFirstSentence(dedupedHighlights[0], MAX_SUMMARY_CHARS)
    : cleanMarkdownText(releaseTitle)
    ? truncateClean(cleanMarkdownText(releaseTitle), MAX_SUMMARY_CHARS)
    : "";

  const normalizedUrgency = String(urgency || "").trim().toLowerCase();
  const signalText = [
    releaseTitle,
    explicitSummary,
    ...dedupedHighlights,
    ...(Array.isArray(notes) ? notes : []),
    rawBody,
  ]
    .filter(Boolean)
    .join("\n");
  const resolvedUrgency =
    normalizedUrgency === "security"
      ? "security"
      : normalizedUrgency === "normal"
      ? "normal"
      : SECURITY_SIGNAL_RE.test(signalText)
      ? "security"
      : "normal";

  const cleanPublishedAt = String(publishedAt || "").trim();
  const cleanReleaseUrl = String(releaseUrl || "").trim() || DEFAULT_RELEASE_URL;

  return {
    summary: derivedSummary,
    highlights: dedupedHighlights,
    urgency: resolvedUrgency,
    publishedAt: cleanPublishedAt,
    releaseUrl: cleanReleaseUrl,
    notes:
      mergedI18n[bucket] ||
      (Array.isArray(notes) && notes.length ? notes.map(String) : parsedBody.notes?.length ? parsedBody.notes : dedupedHighlights),
    notesI18n: mergedI18n,
  };
}

function isTaskRecordActive(task, fallbackMtimeMs = 0, nowMs = Date.now(), staleTaskMaxAgeMs = DEFAULT_STALE_TASK_MAX_AGE_MS) {
  if (!task || (task.status !== "working" && task.status !== "input_required")) {
    return false;
  }
  if (task.ttlMs !== null && typeof task.ttlMs === "number") {
    const createdMs = Date.parse(task.createdAt || "");
    if (Number.isFinite(createdMs) && createdMs + task.ttlMs <= nowMs) {
      return false;
    }
  }
  const parsedTs = Date.parse(task.lastUpdatedAt || task.updatedAt || task.createdAt || "");
  const taskTs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : fallbackMtimeMs;
  if (taskTs > 0 && nowMs - taskTs > staleTaskMaxAgeMs) {
    return false;
  }
  return true;
}

/**
 * Count active agentapi/background tasks across in-memory AgentHub store and disk task directories.
 */
function countActiveAgentTasks({
  dataDir = "",
  artifactDir = "",
  agentHub = null,
  nowMs = Date.now(),
  staleTaskMaxAgeMs = DEFAULT_STALE_TASK_MAX_AGE_MS,
} = {}) {
  const activeMap = new Map();

  if (agentHub?.store && typeof agentHub.store.listTasks === "function") {
    try {
      const tasks = agentHub.store.listTasks({ limit: 500 });
      for (const task of tasks) {
        if (isTaskRecordActive(task, 0, nowMs, staleTaskMaxAgeMs)) {
          const key = String(task.taskId || `mem-${activeMap.size}`);
          activeMap.set(key, task);
        }
      }
    } catch {}
  }

  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  if (resolvedArt) {
    const taskDirs = [
      path.join(resolvedArt, "agent-hub", "tasks"),
      path.join(resolvedArt, "tasks"),
      path.join(resolvedArt, "agent-hub", "agent-hub", "tasks"),
    ];
    for (const dir of taskDirs) {
      if (!fs.existsSync(dir)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        let taskPath = "";
        if (entry.isDirectory()) {
          taskPath = path.join(dir, entry.name, "meta.json");
        } else if (entry.isFile() && entry.name.endsWith(".json") && entry.name !== "index.json") {
          taskPath = path.join(dir, entry.name);
        }
        if (!taskPath || !fs.existsSync(taskPath)) continue;
        const task = readJsonSafe(taskPath);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(taskPath).mtimeMs || 0;
        } catch {}
        if (isTaskRecordActive(task, mtimeMs, nowMs, staleTaskMaxAgeMs)) {
          const key = String(task.taskId || taskPath);
          if (!activeMap.has(key)) {
            activeMap.set(key, task);
          }
        }
      }
    }
  }

  return {
    activeTaskCount: activeMap.size,
    taskIds: Array.from(activeMap.keys()),
  };
}

/**
 * Derive the canonical 8-state update lifecycle value.
 */
function deriveUpdateState({
  policy = DEFAULT_UPDATE_POLICY,
  checking = false,
  downloading = false,
  retrying = false,
  verifying = false,
  readyToApply = false,
  hasUpdate = false,
  error = "",
} = {}) {
  const normPolicy = normalizeUpdatePolicy(policy);
  if (normPolicy === "disabled") return "disabled";
  if (verifying) return "verifying";
  if (downloading || retrying) return "downloading";
  if (checking) return "checking";
  if (hasUpdate && readyToApply) return "ready_to_restart";
  if (error) return "error";
  if (hasUpdate) return "available";
  return "idle";
}

function normalizeJustUpdatedReceipt(raw, currentVersion = "", consumedPostUpdateVersion = "") {
  if (!raw || typeof raw !== "object") return null;
  const ver = String(raw.version || "").trim().replace(/^v/i, "");
  const cur = String(currentVersion || "").trim().replace(/^v/i, "");
  if (!ver) return null;
  if (cur && compareSemver(ver, cur) !== 0) return null;
  if (consumedPostUpdateVersion && compareSemver(consumedPostUpdateVersion, ver) >= 0) {
    return null;
  }
  const highlights = Array.isArray(raw.highlights)
    ? raw.highlights.map((h) => truncateClean(cleanMarkdownText(h), MAX_HIGHLIGHT_CHARS)).filter(Boolean).slice(0, MAX_HIGHLIGHTS)
    : [];
  const summary = raw.summary
    ? truncateClean(cleanMarkdownText(raw.summary), MAX_SUMMARY_CHARS)
    : highlights[0]
    ? extractFirstSentence(highlights[0], MAX_SUMMARY_CHARS)
    : "";
  return {
    version: ver,
    previousVersion: String(raw.previousVersion || "").trim().replace(/^v/i, ""),
    updatedAt: String(raw.updatedAt || ""),
    summary,
    highlights,
    releaseUrl: String(raw.releaseUrl || DEFAULT_RELEASE_URL),
  };
}

/**
 * Build the unified update status snapshot shared across Desktop, /remote/chat, and MCP tools.
 */
function buildUnifiedUpdateState({
  raw = {},
  currentVersion = "",
  uiLanguage = "auto",
  settings = null,
  artifactDir = "",
  dataDir = "",
  agentHub = null,
  activeTaskCount: activeTaskCountOverride = undefined,
  policy: policyOverride = undefined,
  autoUpdate: autoUpdateOverride = undefined,
} = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  const prefs = readUpdatePreferences({ artifactDir: resolvedArt, dataDir, settings });
  const diskState = prefs.diskState || {};
  const mergedRaw = { ...diskState, ...(raw && typeof raw === "object" ? raw : {}) };

  const cur = String(currentVersion || mergedRaw.currentVersion || "").trim().replace(/^v/i, "");
  const rawLatest = String(mergedRaw.latestVersion || cur || "").trim().replace(/^v/i, "");
  const killSwitch = Boolean(mergedRaw.killSwitch);
  const rawHasUpdate = !killSwitch && Boolean(rawLatest && cur && compareSemver(rawLatest, cur) > 0);
  const effectivePolicy =
    policyOverride !== undefined || typeof autoUpdateOverride === "boolean"
      ? normalizeUpdatePolicy(
          policyOverride !== undefined ? policyOverride : prefs.policy,
          typeof autoUpdateOverride === "boolean" ? autoUpdateOverride : prefs.autoUpdate
        )
      : prefs.policy;
  const policyDisabled = effectivePolicy === "disabled";
  const hasUpdate = policyDisabled ? false : rawHasUpdate;
  const latestVersion = hasUpdate ? rawLatest : cur || rawLatest;
  const readyToApply = Boolean(hasUpdate && mergedRaw.readyToApply);

  const rawMode = String(mergedRaw.updateMode || mergedRaw.updateType || "").trim().toLowerCase();
  const updateType = rawMode === "hot" ? "hot" : "full";
  const updateMode = hasUpdate ? (rawMode === "hot" ? "hot" : "full") : "";
  const requiresRestart = Boolean(hasUpdate && (updateType === "full" || readyToApply));

  const digest = extractReleaseDigest({
    rawBody: mergedRaw.rawBody || "",
    releaseTitle: mergedRaw.releaseTitle || "",
    notes: mergedRaw.notes,
    notesI18n: mergedRaw.notesI18n,
    summary: hasUpdate || mergedRaw.summary ? mergedRaw.summary : "",
    highlights: hasUpdate || Array.isArray(mergedRaw.highlights) ? mergedRaw.highlights : [],
    urgency: mergedRaw.urgency,
    publishedAt: mergedRaw.publishedAt || mergedRaw.releasedAt || "",
    releaseUrl: mergedRaw.releaseUrl || mergedRaw.releasePage || DEFAULT_RELEASE_URL,
    uiLanguage,
  });

  const activeTaskCount =
    typeof activeTaskCountOverride === "number" && Number.isFinite(activeTaskCountOverride)
      ? Math.max(0, Math.floor(activeTaskCountOverride))
      : countActiveAgentTasks({ dataDir, artifactDir: resolvedArt, agentHub }).activeTaskCount;

  const checking = policyDisabled ? false : Boolean(mergedRaw.checking);
  const downloading = policyDisabled ? false : Boolean(mergedRaw.downloading);
  const verifying = policyDisabled ? false : Boolean(mergedRaw.verifying);
  const retrying = policyDisabled ? false : Boolean(mergedRaw.retrying);
  const error = policyDisabled ? "" : String(mergedRaw.error || "");

  const state = deriveUpdateState({
    policy: effectivePolicy,
    checking,
    downloading,
    retrying,
    verifying,
    readyToApply,
    hasUpdate,
    error,
  });

  const justUpdated = policyDisabled
    ? null
    : normalizeJustUpdatedReceipt(
        mergedRaw.justUpdated || diskState.justUpdated,
        cur,
        prefs.consumedPostUpdateVersion
      );

  const updateInfo = {
    state,
    policy: effectivePolicy,
    currentVersion: cur,
    latestVersion,
    updateType,
    requiresRestart,
    summary: hasUpdate ? digest.summary : "",
    highlights: hasUpdate ? digest.highlights : [],
    urgency: hasUpdate ? digest.urgency : "normal",
    publishedAt: digest.publishedAt,
    releaseUrl: digest.releaseUrl,
    hasUpdate,
    autoUpdate: isAutoUpdateEnabledForPolicy(effectivePolicy),
    readyToApply,
    updateMode,
    expectedBytes: hasUpdate ? Number(mergedRaw.expectedBytes) || 0 : 0,
    notes: digest.notes,
    notesI18n: digest.notesI18n,
    releasePage: digest.releaseUrl,
    checkedAt: String(mergedRaw.checkedAt || ""),
    checking,
    downloading,
    verifying,
    retrying,
    downloadProgress: Number(mergedRaw.downloadProgress) || 0,
    downloadedBytes: Number(mergedRaw.downloadedBytes) || 0,
    totalBytes: Number(mergedRaw.totalBytes) || 0,
    activeTaskCount,
    notifyAgentOnUpdate: prefs.notifyAgentOnUpdate,
    lastNotifiedVersion: prefs.lastNotifiedVersion,
    justUpdated,
    ...(error ? { error } : {}),
  };

  return {
    state,
    policy: effectivePolicy,
    autoUpdate: isAutoUpdateEnabledForPolicy(effectivePolicy),
    notifyAgentOnUpdate: prefs.notifyAgentOnUpdate,
    lastNotifiedVersion: prefs.lastNotifiedVersion,
    activeTaskCount,
    justUpdated,
    updateInfo,
  };
}

/**
 * Triple-gate check and atomic consumption for one-time per-version Agent update notice.
 */
function consumeAgentUpdateNotice({
  artifactDir = "",
  dataDir = "",
  currentVersion = "",
  uiLanguage = "auto",
  settings = null,
  agentHub = null,
} = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  if (!resolvedArt) return null;

  const unified = buildUnifiedUpdateState({
    currentVersion,
    uiLanguage,
    settings,
    artifactDir: resolvedArt,
    dataDir,
    agentHub,
  });

  // Gate 1: policy !== 'disabled' and notifyAgentOnUpdate === true
  if (unified.policy === "disabled" || unified.notifyAgentOnUpdate !== true) {
    return null;
  }

  // Gate 2: available or ready_to_restart with newer latestVersion
  const { state, updateInfo, lastNotifiedVersion, activeTaskCount } = unified;
  const targetVer = String(updateInfo.latestVersion || "").trim().replace(/^v/i, "");
  const curVer = String(updateInfo.currentVersion || currentVersion || "").trim().replace(/^v/i, "");
  if (
    (state !== "available" && state !== "ready_to_restart") ||
    !targetVer ||
    !curVer ||
    compareSemver(targetVer, curVer) <= 0
  ) {
    return null;
  }

  // Gate 3: never notify twice for same or lower version
  if (lastNotifiedVersion && compareSemver(targetVer, lastNotifiedVersion) <= 0) {
    return null;
  }

  // Atomic consumption in memory + disk before returning to caller
  writeUpdatePreferences({
    artifactDir: resolvedArt,
    lastNotifiedVersion: targetVer,
  });

  const actionHint =
    state === "ready_to_restart"
      ? activeTaskCount > 0
        ? `LocalMCP v${targetVer} is verified and ready_to_restart (${activeTaskCount} active task(s) running). Wait for idle or call localmcp_info(action='apply', force=true) to restart.`
        : `LocalMCP v${targetVer} is verified and ready_to_restart. Call localmcp_info(action='apply') to restart, or localmcp_info(notify_agent_on_update=false) to mute.`
      : `LocalMCP v${targetVer} is available (${updateInfo.updateType}). Call localmcp_info for details or localmcp_info(notify_agent_on_update=false) to mute.`;

  return {
    version: targetVer,
    currentVersion: curVer,
    state,
    updateType: updateInfo.updateType,
    requiresRestart: updateInfo.requiresRestart,
    urgency: updateInfo.urgency,
    summary: updateInfo.summary,
    highlights: updateInfo.highlights,
    releaseUrl: updateInfo.releaseUrl,
    ...(activeTaskCount > 0 ? { activeTaskCount } : {}),
    hint: actionHint,
  };
}

/**
 * Consume the one-time post-update receipt for the current version when queried by Agent status tools.
 */
function consumeJustUpdatedReceipt({
  artifactDir = "",
  dataDir = "",
  currentVersion = "",
  settings = null,
} = {}) {
  const resolvedArt = resolveArtifactDir({ artifactDir, dataDir });
  if (!resolvedArt) return null;
  const prefs = readUpdatePreferences({ artifactDir: resolvedArt, dataDir, settings });
  if (prefs.policy === "disabled") return null;

  const receipt = normalizeJustUpdatedReceipt(
    prefs.diskState?.justUpdated,
    currentVersion,
    prefs.consumedPostUpdateVersion
  );
  if (!receipt) return null;

  writeUpdatePreferences({
    artifactDir: resolvedArt,
    consumedPostUpdateVersion: receipt.version,
  });
  return receipt;
}

function formatOneLineUpdateNotice(notice) {
  if (!notice || typeof notice !== "object") return "";
  const parts = [
    `[LocalMCP Update v${notice.version} | ${notice.state} | ${notice.urgency}]`,
    notice.summary || "",
    notice.hint || "",
  ].filter(Boolean);
  return parts.join(" ");
}

module.exports = {
  DEFAULT_RELEASE_URL,
  DEFAULT_STALE_TASK_MAX_AGE_MS,
  DEFAULT_UPDATE_POLICY,
  MAX_HIGHLIGHTS,
  UPDATE_POLICIES,
  UPDATE_STATES,
  buildUnifiedUpdateState,
  compareSemver,
  consumeAgentUpdateNotice,
  consumeJustUpdatedReceipt,
  countActiveAgentTasks,
  deriveUpdateState,
  extractReleaseDigest,
  formatOneLineUpdateNotice,
  isAutoUpdateEnabledForPolicy,
  maxSemver,
  normalizeJustUpdatedReceipt,
  normalizeUpdatePolicy,
  parseNotesFromReleaseBody,
  readUpdatePreferences,
  writeUpdatePreferences,
};
