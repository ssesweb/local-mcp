import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveDoubaoDataDir } from "../../agents/providers/bin-resolve.js";
import { execCliCommand } from "../../agents/providers/cli-runner.js";
import { sanitizeSensitiveText } from "../../agents/store.js";
import {
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  foldTimelineItems,
  summarizeTitle,
} from "./io-cache.js";

const NUMERIC_CONVERSATION_ID_RE = /^[1-9]\d*$/;

export function normalizeDoubaoConversationId(rawId) {
  const clean = String(rawId || "").trim();
  if (!clean) return "";
  if (NUMERIC_CONVERSATION_ID_RE.test(clean)) return clean;
  const prefixed = clean.match(/^conversation-([1-9]\d*)$/i);
  return prefixed ? prefixed[1] : "";
}

function parseTimestampMs(raw, fallbackMs = 0) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const text = String(raw || "").trim();
  if (!text) return fallbackMs;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

/**
 * Parse `doubao --list --json` output into normalized LocalMCP session summaries.
 */
export function parseDoubaoSessionListJson(rawInput) {
  let payload = rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!trimmed) return { sessions: [], nextCursor: "", hasMore: false };
    try {
      payload = JSON.parse(trimmed);
    } catch {
      return { sessions: [], nextCursor: "", hasMore: false };
    }
  }
  if (!payload || typeof payload !== "object") {
    return { sessions: [], nextCursor: "", hasMore: false };
  }

  let list = [];
  let nextCursor = "";
  let hasMore = false;

  if (Array.isArray(payload)) {
    list = payload;
  } else if (payload.result && typeof payload.result === "object" && Array.isArray(payload.result.sessions)) {
    list = payload.result.sessions;
    nextCursor = String(payload.result.next_cursor || payload.result.nextCursor || "");
    hasMore = Boolean(payload.result.has_more ?? payload.result.hasMore);
  } else if (Array.isArray(payload.sessions)) {
    list = payload.sessions;
    nextCursor = String(payload.next_cursor || payload.nextCursor || "");
    hasMore = Boolean(payload.has_more ?? payload.hasMore);
  }

  const sessions = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const sid = String(item.session_id || item.sessionId || item.conversationId || item.id || "").trim();
    if (!sid || seen.has(sid)) continue;
    seen.add(sid);
    const cwd = String(item.cwd || "").trim();
    const titleRaw = sanitizeSensitiveText(String(item.title || item.name || "")).trim();
    const mtimeMs = parseTimestampMs(item.updated_at || item.updatedAt, Date.now());
    sessions.push(
      buildSessionSummary({
        engine: "doubao",
        sessionId: sid,
        title: summarizeTitle(titleRaw, cwd ? `${path.basename(cwd)} - ${sid.slice(0, 8)}` : `Doubao ${sid.slice(0, 8)}`),
        cwd,
        status: "ready",
        mtimeMs,
        preview: summarizeTitle(titleRaw, ""),
        canReply: true,
        canStop: false,
        extra: { source: "doubao_cli" },
      })
    );
  }

  sessions.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  return { sessions, nextCursor, hasMore };
}

/**
 * Parse `doubao --export <session_id>` JSON array (`[{ query, response }]`) into full session detail.
 */
export function parseDoubaoExportJson(rawInput, existingMeta = null) {
  let turns = rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!trimmed) return existingMeta || null;
    try {
      turns = JSON.parse(trimmed);
    } catch {
      return existingMeta || null;
    }
  }
  if (!Array.isArray(turns)) {
    if (turns && typeof turns === "object" && Array.isArray(turns.messages)) {
      turns = turns.messages;
    } else {
      return existingMeta || null;
    }
  }

  const rawItems = [];
  let firstQuery = "";
  for (const entry of turns) {
    if (!entry || typeof entry !== "object") continue;
    const query = sanitizeSensitiveText(String(entry.query ?? entry.user ?? "")).trim();
    const response = sanitizeSensitiveText(String(entry.response ?? entry.assistant ?? "")).trim();
    const time = String(entry.updated_at || entry.created_at || entry.timestamp || "");
    if (query) {
      if (!firstQuery) firstQuery = query;
      rawItems.push({ kind: "user", text: query, time });
    }
    if (response) {
      rawItems.push({ kind: "assistant", text: response, time });
    }
  }

  const sid = String(existingMeta?.sessionId || "").trim();
  const cwd = String(existingMeta?.cwd || "").trim();
  const mtimeMs = Number(existingMeta?.mtimeMs || Date.now());
  const title =
    String(existingMeta?.title || "").trim() ||
    summarizeTitle(firstQuery, cwd ? `${path.basename(cwd)} - ${sid.slice(0, 8)}` : `Doubao ${sid.slice(0, 8)}`);

  return buildSessionSummary({
    engine: "doubao",
    sessionId: sid,
    title,
    cwd,
    status: existingMeta?.status || "ready",
    mtimeMs,
    sourcePath: existingMeta?.sourcePath || "",
    sourceMtimeMs: existingMeta?.sourceMtimeMs || mtimeMs,
    sourceSize: existingMeta?.sourceSize || 0,
    preview: summarizeTitle(firstQuery || title, ""),
    canReply: true,
    canStop: false,
    timeline: foldTimelineItems(rawItems, { maxItems: 0, sessionStatus: existingMeta?.status || "ready", cwd }),
    ...(existingMeta?.source ? { extra: { source: existingMeta.source } } : {}),
  });
}

function collectDbStorageFiles(rootDir, maxDepth = 4) {
  const files = [];
  if (!rootDir || !existsSync(rootDir)) return files;
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === "db_storage.json") {
        files.push(full);
      } else if (
        entry.isDirectory() &&
        entry.name !== "app" &&
        entry.name !== "logs" &&
        entry.name !== "crash-monitor" &&
        entry.name !== "aha_net"
      ) {
        walk(full, depth + 1);
      }
    }
  };
  walk(rootDir, 0);
  return files;
}

export function parseDoubaoDbStorageFile(filePath) {
  const sessions = [];
  if (!filePath || !existsSync(filePath)) return sessions;
  let st;
  let doc;
  try {
    st = statSync(filePath);
    doc = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return sessions;
  }
  if (!doc || typeof doc !== "object") return sessions;

  const kvMaps = [doc];
  if (doc.data && typeof doc.data === "object") kvMaps.push(doc.data);
  if (doc.entries && typeof doc.entries === "object") kvMaps.push(doc.entries);
  if (doc.kv && typeof doc.kv === "object") kvMaps.push(doc.kv);

  const seen = new Set();
  for (const mapObj of kvMaps) {
    for (const [k, rawVal] of Object.entries(mapObj)) {
      if (!k.startsWith("acp:session:")) continue;
      let rec = rawVal;
      if (typeof rawVal === "string") {
        try {
          rec = JSON.parse(rawVal);
        } catch {
          continue;
        }
      }
      if (!rec || typeof rec !== "object") continue;
      const convId = String(rec.conversationId || "").trim();
      const acpId = String(rec.id || k.slice("acp:session:".length)).trim();
      const sid = convId || acpId;
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      const cwd = String(rec.cwd || "").trim();
      const titleRaw = sanitizeSensitiveText(String(rec.title || rec.name || "")).trim();
      const mtimeMs = parseTimestampMs(rec.updatedAt, Number(st?.mtimeMs) || Date.now());
      sessions.push(
        buildSessionSummary({
          engine: "doubao",
          sessionId: sid,
          title: summarizeTitle(titleRaw, cwd ? `${path.basename(cwd)} - ${sid.slice(0, 8)}` : `Doubao ${sid.slice(0, 8)}`),
          cwd,
          status: "ready",
          mtimeMs,
          sourcePath: filePath,
          sourceMtimeMs: Number(st?.mtimeMs) || mtimeMs,
          sourceSize: Number(st?.size) || 0,
          preview: summarizeTitle(titleRaw, ""),
          canReply: true,
          canStop: false,
          extra: acpId && acpId !== sid ? { acpSessionId: acpId } : undefined,
        })
      );
    }
  }
  return sessions;
}

export function scanDoubaoSessions(homeDir = os.homedir(), cwdFilter = "", { env = process.env, platform } = {}) {
  const dataDir = resolveDoubaoDataDir({ home: homeDir, env, platform });
  const results = [];
  const seen = new Set();

  for (const dbFile of collectDbStorageFiles(dataDir)) {
    for (const item of parseDoubaoDbStorageFile(dbFile)) {
      if (seen.has(item.sessionId)) continue;
      seen.add(item.sessionId);
      results.push(item);
    }
  }

  const normalizedFilter = cwdFilter ? path.resolve(cwdFilter).toLowerCase() : "";
  const filtered = normalizedFilter
    ? results.filter((s) => s.cwd && path.resolve(s.cwd).toLowerCase() === normalizedFilter)
    : results;

  return filtered.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0)).slice(0, MAX_SESSIONS_PER_ENGINE);
}

export function scanDoubaoSessionIds(homeDir = os.homedir(), maxItems = 200, { env = process.env, platform } = {}) {
  return scanDoubaoSessions(homeDir, "", { env, platform })
    .slice(0, maxItems)
    .map((s) => ({
      engine: "doubao",
      sessionId: s.sessionId,
      updatedAt: new Date(s.mtimeMs || Date.now()).toISOString(),
    }));
}

export function findDoubaoSessionCwd(homeDir = os.homedir(), sessionId = "", { env = process.env, platform } = {}) {
  const cleanSid = String(sessionId || "").trim();
  if (!cleanSid) return "";
  const normConv = normalizeDoubaoConversationId(cleanSid);
  const sessions = scanDoubaoSessions(homeDir, "", { env, platform });
  const hit = sessions.find(
    (s) =>
      s.sessionId === cleanSid ||
      (normConv && s.sessionId === normConv) ||
      s.extra?.acpSessionId === cleanSid
  );
  return hit?.cwd || "";
}

export function loadDoubaoSessionDetail(
  homeDir = os.homedir(),
  sessionId = "",
  existingMeta = null,
  { env = process.env, platform } = {}
) {
  const cleanSid = String(sessionId || "").trim();
  const normConv = normalizeDoubaoConversationId(cleanSid);
  if (existingMeta?.sourcePath && existsSync(existingMeta.sourcePath)) {
    const base = path.basename(existingMeta.sourcePath).toLowerCase();
    if (base !== "db_storage.json" && base.endsWith(".json")) {
      try {
        const raw = readFileSync(existingMeta.sourcePath, "utf8");
        const parsed = parseDoubaoExportJson(raw, existingMeta);
        if (parsed) return parsed;
      } catch {}
    }
  }
  const scanned = scanDoubaoSessions(homeDir, "", { env, platform });
  const hit = scanned.find(
    (s) =>
      s.sessionId === cleanSid ||
      (normConv && s.sessionId === normConv) ||
      s.extra?.acpSessionId === cleanSid
  );
  if (hit) {
    return {
      ...hit,
      ...(existingMeta?.source && !hit.source ? { source: existingMeta.source } : {}),
      ...(existingMeta?.title ? { title: existingMeta.title } : {}),
      ...(existingMeta?.timeline ? { timeline: existingMeta.timeline } : {}),
    };
  }
  return existingMeta || null;
}

export async function fetchDoubaoSessionsViaCli({
  bin,
  limit = 50,
  cwd,
  env = process.env,
  timeoutMs = 10_000,
  execCli = execCliCommand,
} = {}) {
  if (!bin) return { sessions: [], nextCursor: "", hasMore: false };
  const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
  const { stdout } = await execCli(bin, ["--list", "--limit", String(safeLimit), "--json"], {
    cwd,
    timeoutMs,
    env: { ...env, DOUBAO_CLI_NO_UPDATE_CHECK: "1" },
  });
  return parseDoubaoSessionListJson(stdout);
}

export async function exportDoubaoSessionViaCli({
  bin,
  sessionId,
  existingMeta = null,
  cwd,
  env = process.env,
  timeoutMs = 12_000,
  execCli = execCliCommand,
} = {}) {
  const convId = normalizeDoubaoConversationId(sessionId);
  if (!bin || !convId) return existingMeta || null;
  const { stdout } = await execCli(bin, ["--export", convId], {
    cwd,
    timeoutMs,
    env: { ...env, DOUBAO_CLI_NO_UPDATE_CHECK: "1" },
  });
  return parseDoubaoExportJson(stdout, {
    ...(existingMeta || {}),
    sessionId: existingMeta?.sessionId || convId,
  });
}
