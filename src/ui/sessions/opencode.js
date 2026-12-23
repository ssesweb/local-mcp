import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import {
  buildOpenCodeLocationEnv,
  discoverOpenCodeLocations,
} from "../../agents/embedded-runtimes.js";
import {
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  foldTimelineItems,
  normalizeToolStep,
  stripInjectedXml,
  summarizeTitle,
} from "./io-cache.js";

const PLATFORM = os.platform();
const require = createRequire(import.meta.url);

let cachedSqliteModule;
function getSqliteSync() {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  try {
    cachedSqliteModule = require("node:sqlite");
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

function parseJsonSafe(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseOpenCodeModelName(raw) {
  if (!raw) return "";
  if (typeof raw === "object") {
    return String(raw.modelID || raw.id || raw.model?.modelID || raw.model?.id || "").trim();
  }
  const s = String(raw).trim();
  if (!s) return "";
  if (s.startsWith("{")) {
    const obj = parseJsonSafe(s);
    if (obj && typeof obj === "object") {
      return String(obj.modelID || obj.id || obj.model?.modelID || obj.model?.id || "").trim();
    }
  }
  return s;
}

function normalizeOpenCodeDirectory(directory, projectWorktree = "", rawPath = "") {
  const candidates = [directory, projectWorktree, rawPath];
  for (const cand of candidates) {
    const clean = String(cand || "").trim();
    if (!clean) continue;
    if (PLATFORM === "win32" && (clean === "/" || clean === "global")) continue;
    if (clean === "global") continue;
    if (PLATFORM === "win32" && /^[a-zA-Z]:\//.test(clean)) {
      return path.normalize(clean);
    }
    return clean;
  }
  return "";
}

function normalizeIsoTime(rawTs) {
  const n = Number(rawTs);
  if (!Number.isFinite(n) || n <= 0) return "";
  try {
    return new Date(n).toISOString();
  } catch {
    return "";
  }
}

function resolveLegacyStorageFromMeta(homeDir, sessionId, existingMeta, env, { discoverLocations, metaKey, defaultRelDir }) {
  const metaStorage = existingMeta?.[metaKey]?.storageRoot;
  if (metaStorage && existsSync(metaStorage)) return metaStorage;

  const src = String(existingMeta?.sourcePath || "").trim();
  if (src && !src.toLowerCase().endsWith(".db")) {
    const sepMsg = `${path.sep}message${path.sep}`;
    const idx = src.indexOf(sepMsg);
    if (idx > 0) return src.slice(0, idx);
    const sepSes = `${path.sep}session${path.sep}`;
    const sIdx = src.indexOf(sepSes);
    if (sIdx > 0) return src.slice(0, sIdx);
  }

  const locations = discoverLocations({ home: homeDir, env });
  for (const loc of locations) {
    if (!loc.storageDir) continue;
    if (existsSync(path.join(loc.storageDir, "message", sessionId))) {
      return loc.storageDir;
    }
  }
  return locations[0]?.storageDir || path.join(homeDir, ".local", "share", defaultRelDir, "storage");
}

function findLocationForDbPath(homeDir, dbPath, env, discoverLocations = discoverOpenCodeLocations) {
  if (!dbPath) return null;
  const target = path.resolve(dbPath);
  const normTarget = PLATFORM === "win32" ? target.toLowerCase() : target;
  const locations = discoverLocations({ home: homeDir, env });
  return (
    locations.find((loc) => {
      if (!loc.dbPath) return false;
      const p = path.resolve(loc.dbPath);
      return (PLATFORM === "win32" ? p.toLowerCase() : p) === normTarget;
    }) || null
  );
}

function readLegacySessionMeta(storageRoot, sessionId) {
  const sessionRoot = storageRoot ? path.join(storageRoot, "session") : "";
  if (!sessionRoot || !existsSync(sessionRoot)) return null;
  try {
    for (const proj of readdirSync(sessionRoot)) {
      const candidate = path.join(sessionRoot, proj, `${sessionId}.json`);
      if (!existsSync(candidate)) continue;
      const parsed = parseJsonSafe(readFileSync(candidate, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    }
  } catch {}
  return null;
}

function loadLegacyJsonSessionDetail(
  storageRoot,
  sessionId,
  existingMeta = null,
  { collabCtx = null, engine = "opencode", label = "OpenCode" } = {}
) {
  const msgDir = path.join(storageRoot, "message", sessionId);
  const legacySession = readLegacySessionMeta(storageRoot, sessionId);
  const cwd = existingMeta?.cwd || normalizeOpenCodeDirectory(legacySession?.directory);
  const title = summarizeTitle(
    existingMeta?.title || legacySession?.title || "",
    `${label} ${sessionId.slice(0, 8)}`
  );
  const parentPrefixRe = new RegExp(`^${engine}:`, "i");
  const parentId = String(
    legacySession?.parentID ||
      legacySession?.parentId ||
      legacySession?.parent_id ||
      String(existingMeta?.parentSessionId || "").replace(parentPrefixRe, "")
  ).trim();
  const mtimeMs = Number(legacySession?.time?.updated) || existingMeta?.mtimeMs || 0;
  let preview = "";
  let model = parseOpenCodeModelName(existingMeta?.usage?.model || "");
  let contextTokens = Number(existingMeta?.usage?.contextTokens || 0);
  const rawItems = [];

  let parseWarnings = 0;
  if (existsSync(msgDir)) {
    try {
      const msgFiles = readdirSync(msgDir)
        .filter((x) => x.endsWith(".json"))
        .map((x) => {
          try {
            return JSON.parse(readFileSync(path.join(msgDir, x), "utf8"));
          } catch {
            parseWarnings += 1;
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => (Number(a.time?.created) || 0) - (Number(b.time?.created) || 0));
      for (const msg of msgFiles) {
        if (msg.modelID || msg.model?.modelID || msg.model?.id) {
          model = parseOpenCodeModelName(msg.modelID || msg.model);
        }
        const tokIn = Number(msg.tokens?.input || 0) + Number(msg.tokens?.cache?.read || 0);
        if (tokIn > 0) contextTokens = tokIn;
        const role = msg.role === "user" ? "user" : "assistant";
        const t = msg.time?.created ? normalizeIsoTime(msg.time.created) : "";
        const partDir = path.join(storageRoot, "part", String(msg.id || ""));
        if (!existsSync(partDir)) continue;
        let partNames = [];
        try {
          partNames = readdirSync(partDir).filter((x) => x.endsWith(".json"));
        } catch {
          parseWarnings += 1;
          continue;
        }
        const parts = partNames
          .map((x) => {
            try {
              return JSON.parse(readFileSync(path.join(partDir, x), "utf8"));
            } catch {
              parseWarnings += 1;
              return null;
            }
          })
          .filter(Boolean);
        for (const part of parts) {
          if (part.synthetic === true) continue;
          if (part.type === "text" && part.text) {
            const clean = stripInjectedXml(part.text);
            if (clean) {
              preview = clean.replace(/\s+/g, " ").slice(0, 140);
              rawItems.push({ kind: role, text: clean, time: t });
            }
          } else if (part.type === "reasoning" && part.text) {
            rawItems.push({ kind: "thinking", text: part.text, time: t });
          } else if (part.type === "tool" && part.tool) {
            rawItems.push({
              kind: "tool",
              ...normalizeToolStep(
                {
                  id: part.callID || part.id || "",
                  name: part.tool,
                  arguments: part.state?.input || {},
                  output: part.state?.output || part.state?.error || "",
                  isError: part.state?.status === "error",
                  time: t,
                },
                cwd
              ),
            });
          }
        }
      }
    } catch (err) {
      parseWarnings += 1;
      console.error(`[OpenCode] Failed reading ${msgDir}:`, err instanceof Error ? err.message : String(err));
    }
  }

  const usage =
    model || contextTokens > 0
      ? { ...(model ? { model } : {}), ...(contextTokens > 0 ? { contextTokens } : {}) }
      : existingMeta?.usage;
  return {
    ...(existingMeta || {}),
    id: `${engine}:${sessionId}`,
    sessionId,
    engine,
    title,
    cwd,
    ...(cwd ? { projectName: path.basename(cwd) } : {}),
    status: existingMeta?.status || "ready",
    updatedAt: mtimeMs ? new Date(mtimeMs).toISOString() : new Date().toISOString(),
    mtimeMs,
    sourcePath: msgDir,
    sourceMtimeMs: mtimeMs,
    preview: preview || existingMeta?.preview || "",
    ...(usage ? { usage } : {}),
    ...(parentId
      ? { isSubagent: true, parentSessionId: `${engine}:${parentId}`, parentEngine: engine }
      : {}),
    ...(parseWarnings > 0 ? { parseWarnings } : {}),
    canReply: false,
    canStop: false,
    timeline: foldTimelineItems(rawItems, {
      maxItems: 0,
      sessionStatus: "ready",
      cwd,
      collabCtx,
      currentSessionId: `${engine}:${sessionId}`,
    }),
  };
}

function extractOpenCodeToolOutput(state) {
  if (!state || typeof state !== "object") return "";
  if (typeof state.output === "string" && state.output) return state.output;
  if (typeof state.content === "string" && state.content) return state.content;
  if (Array.isArray(state.content)) {
    const joined = state.content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object") {
          if (typeof block.text === "string") return block.text;
          if (typeof block.output === "string") return block.output;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
    if (joined) return joined;
  }
  if (typeof state.error === "string" && state.error) return state.error;
  if (state.error && typeof state.error === "object" && typeof state.error.message === "string") {
    return state.error.message;
  }
  return "";
}

function listDbTables(db) {
  try {
    return new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r?.name || ""))
    );
  } catch {
    return new Set();
  }
}

function listTableCols(db, tableName) {
  try {
    return new Set(
      db
        .prepare(`PRAGMA table_info(${tableName})`)
        .all()
        .map((c) => String(c?.name || ""))
    );
  } catch {
    return new Set();
  }
}

function querySessionRowFromTable(db, tableName, sessionId, tables) {
  if (!tables.has(tableName)) return null;
  const cols = listTableCols(db, tableName);
  if (!cols.has("id")) return null;
  const hasProject = tables.has("project") && cols.has("project_id");
  const selectParts = [
    "s.id",
    cols.has("project_id") ? "s.project_id" : "NULL AS project_id",
    cols.has("parent_id") ? "s.parent_id" : "NULL AS parent_id",
    cols.has("directory") ? "s.directory" : "NULL AS directory",
    cols.has("path") ? "s.path" : "NULL AS path",
    cols.has("title") ? "s.title" : "NULL AS title",
    cols.has("model") ? "s.model" : "NULL AS model",
    cols.has("time_created") ? "s.time_created" : "NULL AS time_created",
    cols.has("time_updated") ? "s.time_updated" : "NULL AS time_updated",
    cols.has("tokens_input") ? "s.tokens_input" : "0 AS tokens_input",
    cols.has("tokens_cache_read") ? "s.tokens_cache_read" : "0 AS tokens_cache_read",
    hasProject ? "p.worktree AS project_worktree" : "NULL AS project_worktree",
  ];
  const joinSql = hasProject ? "LEFT JOIN project p ON p.id = s.project_id" : "";
  try {
    const row = db
      .prepare(`SELECT ${selectParts.join(", ")} FROM ${tableName} s ${joinSql} WHERE s.id = ? LIMIT 1`)
      .get(sessionId);
    if (row) return { ...row, _schema: tableName === "session_v2" ? "v2" : "v1" };
  } catch {}
  return null;
}

function queryDbSessionRow(db, sessionId, tables = listDbTables(db)) {
  const v2 = querySessionRowFromTable(db, "session_v2", sessionId, tables);
  if (v2) return v2;
  return querySessionRowFromTable(db, "session", sessionId, tables);
}

const OPENCODE_INTERNAL_MSG_TYPES = new Set(["idle", "synthetic", "system", "compaction"]);

function loadSqliteSessionDetail(
  dbPath,
  location,
  sessionId,
  existingMeta = null,
  { collabCtx = null, engine = "opencode", label = "OpenCode" } = {}
) {
  if (!dbPath || !existsSync(dbPath)) return null;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return null;

  let db = null;
  let parseWarnings = 0;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const tables = listDbTables(db);
    const sessionRow = queryDbSessionRow(db, sessionId, tables);
    let schema = sessionRow?._schema || "";
    let msgRows = [];

    if ((schema === "v2" || (!schema && tables.has("session_message"))) && tables.has("session_message")) {
      try {
        const msgCols = listTableCols(db, "session_message");
        const orderSql = msgCols.has("seq")
          ? "COALESCE(seq, 0) ASC, COALESCE(time_created, 0) ASC, id ASC"
          : "COALESCE(time_created, 0) ASC, id ASC";
        const typeExpr = msgCols.has("type") ? "type" : "NULL AS type";
        msgRows = db
          .prepare(
            `SELECT id, session_id, ${typeExpr}, time_created, time_updated, data
             FROM session_message
             WHERE session_id = ?
             ORDER BY ${orderSql}`
          )
          .all(sessionId);
        if (msgRows.length > 0 && !schema) schema = "v2";
      } catch {
        msgRows = [];
      }
    }

    if (msgRows.length === 0 && schema !== "v2" && tables.has("message")) {
      try {
        msgRows = db
          .prepare(
            `SELECT id, session_id, time_created, time_updated, data
             FROM message
             WHERE session_id = ?
             ORDER BY COALESCE(time_created, 0) ASC, id ASC`
          )
          .all(sessionId);
        if (msgRows.length > 0 && !schema) schema = "v1";
      } catch {
        msgRows = [];
      }
    }

    if (!sessionRow && msgRows.length === 0) return null;

    let partRows = [];
    if (schema === "v2" && tables.has("session_part")) {
      try {
        const partCols = listTableCols(db, "session_part");
        const orderSql = partCols.has("ordinal")
          ? "COALESCE(ordinal, 0) ASC, COALESCE(time_created, 0) ASC"
          : "COALESCE(time_created, 0) ASC";
        const selectParts = [
          partCols.has("id") ? "id" : "NULL AS id",
          "message_id",
          "session_id",
          partCols.has("type") ? "type" : "NULL AS type",
          partCols.has("call_id") ? "call_id" : "NULL AS call_id",
          partCols.has("time_created") ? "time_created" : "NULL AS time_created",
          partCols.has("time_updated") ? "time_updated" : "NULL AS time_updated",
          "data",
        ];
        partRows = db
          .prepare(
            `SELECT ${selectParts.join(", ")}
             FROM session_part
             WHERE session_id = ?
             ORDER BY ${orderSql}`
          )
          .all(sessionId);
      } catch {
        partRows = [];
      }
    } else if (tables.has("part")) {
      try {
        partRows = db
          .prepare(
            `SELECT id, message_id, session_id, time_created, time_updated, data
             FROM part
             WHERE session_id = ?
             ORDER BY COALESCE(time_created, 0) ASC, id ASC`
          )
          .all(sessionId);
      } catch {
        partRows = [];
      }
    }

    const partsByMsgId = new Map();
    for (const pRow of partRows) {
      const mId = String(pRow.message_id || "");
      if (!mId) continue;
      let arr = partsByMsgId.get(mId);
      if (!arr) {
        arr = [];
        partsByMsgId.set(mId, arr);
      }
      arr.push(pRow);
    }

    const cwd =
      existingMeta?.cwd ||
      normalizeOpenCodeDirectory(sessionRow?.directory, sessionRow?.project_worktree, sessionRow?.path);
    const title = summarizeTitle(
      existingMeta?.title || sessionRow?.title || "",
      `${label} ${sessionId.slice(0, 8)}`
    );
    let mtimeMs =
      Number(sessionRow?.time_updated) ||
      Number(sessionRow?.time_created) ||
      Number(existingMeta?.mtimeMs) ||
      0;
    let model =
      parseOpenCodeModelName(sessionRow?.model) ||
      parseOpenCodeModelName(existingMeta?.usage?.model || "");
    let contextTokens =
      Number(sessionRow?.tokens_input || 0) + Number(sessionRow?.tokens_cache_read || 0) ||
      Number(existingMeta?.usage?.contextTokens || 0);
    let preview = "";
    const rawItems = [];

    const appendPartItem = (part, pRow, role, t) => {
      if (!part || typeof part !== "object") return;
      if (part.synthetic === true) return;
      const partType = String(part.type || pRow?.type || "").trim().toLowerCase();
      if (partType === "text" && part.text) {
        const clean = stripInjectedXml(part.text);
        if (clean) {
          preview = clean.replace(/\s+/g, " ").slice(0, 140);
          rawItems.push({ kind: role, text: clean, time: t });
        }
      } else if (partType === "reasoning" && part.text) {
        rawItems.push({ kind: "thinking", text: part.text, time: t });
      } else if (partType === "tool" && (part.tool || part.name)) {
        rawItems.push({
          kind: "tool",
          ...normalizeToolStep(
            {
              id: part.callID || part.id || pRow?.call_id || pRow?.id || "",
              name: part.tool || part.name,
              arguments: part.state?.input || {},
              output: extractOpenCodeToolOutput(part.state),
              isError: part.state?.status === "error" || part.state?.isError === true,
              time: t,
            },
            cwd
          ),
        });
      }
    };

    for (const mRow of msgRows) {
      const msgUpdated = Number(mRow.time_updated) || Number(mRow.time_created) || 0;
      if (msgUpdated > mtimeMs) mtimeMs = msgUpdated;

      const msgData = parseJsonSafe(mRow.data);
      if (!msgData) {
        parseWarnings += 1;
        continue;
      }
      if (msgData.modelID || msgData.model?.modelID || msgData.model?.id) {
        const parsedModel = parseOpenCodeModelName(msgData.modelID || msgData.model);
        if (parsedModel) model = parsedModel;
      }
      const tokIn = Number(msgData.tokens?.input || 0) + Number(msgData.tokens?.cache?.read || 0);
      if (tokIn > 0) contextTokens = tokIn;

      const rawType = String(mRow.type || msgData.role || "").trim().toLowerCase();
      if (OPENCODE_INTERNAL_MSG_TYPES.has(rawType)) continue;
      const role = rawType === "user" ? "user" : "assistant";
      const t = normalizeIsoTime(msgData.time?.created || mRow.time_created || msgRowTimestampFallback(mRow));
      const parts = partsByMsgId.get(String(mRow.id || "")) || [];

      if (role === "user" && typeof msgData.text === "string" && msgData.text) {
        const clean = stripInjectedXml(msgData.text);
        if (clean) {
          preview = clean.replace(/\s+/g, " ").slice(0, 140);
          rawItems.push({ kind: "user", text: clean, time: t });
        }
      }

      if (parts.length > 0) {
        for (const pRow of parts) {
          const part = parseJsonSafe(pRow.data);
          if (!part) {
            parseWarnings += 1;
            continue;
          }
          appendPartItem(part, pRow, role, t);
        }
      } else if (Array.isArray(msgData.content) && msgData.content.length > 0) {
        for (const part of msgData.content) {
          appendPartItem(part, null, role, t);
        }
      }
    }

    if (!mtimeMs) {
      try {
        mtimeMs = statSync(dbPath).mtimeMs;
      } catch {}
    }

    const hostId = existingMeta?.hostId || location?.hostId || "";
    const hostLabel = existingMeta?.hostLabel || location?.hostLabel || "";
    const parentPrefixRe = new RegExp(`^${engine}:`, "i");
    const parentId = String(
      sessionRow?.parent_id || String(existingMeta?.parentSessionId || "").replace(parentPrefixRe, "")
    ).trim();
    const usage =
      model || contextTokens > 0
        ? { ...(model ? { model } : {}), ...(contextTokens > 0 ? { contextTokens } : {}) }
        : existingMeta?.usage;

    return {
      ...(existingMeta || {}),
      id: `${engine}:${sessionId}`,
      sessionId,
      engine,
      title,
      cwd,
      ...(cwd ? { projectName: path.basename(cwd) } : {}),
      ...(hostId ? { hostId } : {}),
      ...(hostLabel ? { hostLabel } : {}),
      ...(parentId
        ? { isSubagent: true, parentSessionId: `${engine}:${parentId}`, parentEngine: engine }
        : {}),
      status: existingMeta?.status || "ready",
      updatedAt: mtimeMs ? new Date(mtimeMs).toISOString() : new Date().toISOString(),
      mtimeMs,
      sourcePath: dbPath,
      sourceMtimeMs: mtimeMs,
      sourceSize: msgRows.length,
      preview: preview || existingMeta?.preview || "",
      ...(usage ? { usage } : {}),
      ...(parseWarnings > 0 ? { parseWarnings } : {}),
      canReply: false,
      canStop: false,
      timeline: foldTimelineItems(rawItems, {
        maxItems: 0,
        sessionStatus: "ready",
        cwd,
        collabCtx,
        currentSessionId: `${engine}:${sessionId}`,
      }),
    };
  } catch (err) {
    console.error(`[OpenCode] Failed reading sqlite ${dbPath}:`, err instanceof Error ? err.message : String(err));
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

function msgRowTimestampFallback(mRow) {
  return Number(mRow?.time_updated) || Number(mRow?.time_created) || 0;
}

const OPENCODE_DB_SCAN_CACHE = new Map();

function opencodeDbFileSig(dbPath, limit) {
  let mainSig = "0:0";
  let walSig = "0:0";
  try {
    const st = statSync(dbPath, { throwIfNoEntry: false });
    if (st) mainSig = `${st.mtimeMs}:${st.size}`;
  } catch {}
  try {
    const wst = statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    if (wst) walSig = `${wst.mtimeMs}:${wst.size}`;
  } catch {}
  return `${mainSig}|${walSig}|${limit}`;
}

function queryDbSessionRowsFromTable(db, tableName, msgTableName, limit, tables) {
  if (!tables.has(tableName)) return [];
  const cols = listTableCols(db, tableName);
  if (!cols.has("id")) return [];
  const hasProject = tables.has("project") && cols.has("project_id");
  const hasMsgTable = Boolean(msgTableName && tables.has(msgTableName));
  const isV2 = tableName === "session_v2";
  let lastAssistantExpr = "NULL AS last_assistant_data";
  if (isV2 && hasMsgTable) {
    const msgCols = listTableCols(db, msgTableName);
    if (msgCols.has("data")) {
      const typeWhere = msgCols.has("type") ? " AND m.type = 'assistant'" : "";
      const orderExpr = msgCols.has("seq")
        ? "COALESCE(m.seq, 0) DESC, COALESCE(m.time_created, 0) DESC"
        : "COALESCE(m.time_created, 0) DESC";
      lastAssistantExpr = `(SELECT m.data FROM ${msgTableName} m WHERE m.session_id = s.id${typeWhere} ORDER BY ${orderExpr} LIMIT 1) AS last_assistant_data`;
    }
  }
  const selectParts = [
    "s.id",
    cols.has("project_id") ? "s.project_id" : "NULL AS project_id",
    cols.has("parent_id") ? "s.parent_id" : "NULL AS parent_id",
    cols.has("directory") ? "s.directory" : "NULL AS directory",
    cols.has("path") ? "s.path" : "NULL AS path",
    cols.has("title") ? "s.title" : "NULL AS title",
    cols.has("model") ? "s.model" : "NULL AS model",
    cols.has("time_created") ? "s.time_created" : "NULL AS time_created",
    cols.has("time_updated") ? "s.time_updated" : "NULL AS time_updated",
    cols.has("tokens_input") ? "s.tokens_input" : "0 AS tokens_input",
    cols.has("tokens_cache_read") ? "s.tokens_cache_read" : "0 AS tokens_cache_read",
    hasProject ? "p.worktree AS project_worktree" : "NULL AS project_worktree",
    hasMsgTable ? `(SELECT COUNT(*) FROM ${msgTableName} m WHERE m.session_id = s.id) AS msg_count` : "0 AS msg_count",
    lastAssistantExpr,
  ];
  const joinSql = hasProject ? "LEFT JOIN project p ON p.id = s.project_id" : "";
  const whereSql = cols.has("time_archived") ? "WHERE s.time_archived IS NULL OR s.time_archived = 0" : "";
  const orderCols = [];
  if (cols.has("time_updated")) orderCols.push("s.time_updated");
  if (cols.has("time_created")) orderCols.push("s.time_created");
  orderCols.push("0");
  try {
    return db
      .prepare(
        `SELECT ${selectParts.join(", ")}
         FROM ${tableName} s
         ${joinSql}
         ${whereSql}
         ORDER BY COALESCE(${orderCols.join(", ")}) DESC
         LIMIT ?`
      )
      .all(limit)
      .map((r) => ({ ...r, _schema: isV2 ? "v2" : "v1" }));
  } catch {
    return [];
  }
}

function scanDbSessionsForLocation(loc, limit = MAX_SESSIONS_PER_ENGINE, { label = "OpenCode" } = {}) {
  if (!loc?.hasDb || !loc.dbPath || !existsSync(loc.dbPath)) return [];
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return [];

  const sig = opencodeDbFileSig(loc.dbPath, limit);
  const cached = OPENCODE_DB_SCAN_CACHE.get(loc.dbPath);
  if (cached && cached.sig === sig) {
    return cached.items.map((item) => ({ ...item, location: loc }));
  }

  let db = null;
  try {
    let dbMtimeMs = 0;
    try {
      dbMtimeMs = statSync(loc.dbPath).mtimeMs;
    } catch {}
    db = new sqlite.DatabaseSync(loc.dbPath, { readOnly: true });
    const tables = listDbTables(db);
    const v2Rows = queryDbSessionRowsFromTable(db, "session_v2", "session_message", limit, tables);
    const v1Rows = queryDbSessionRowsFromTable(db, "session", "message", limit, tables);
    const mergedBySid = new Map();
    for (const row of [...v1Rows, ...v2Rows]) {
      const sid = String(row.id || "").trim();
      if (!sid) continue;
      const mtimeMs = Number(row.time_updated) || Number(row.time_created) || dbMtimeMs || Date.now();
      let model = parseOpenCodeModelName(row.model);
      // In session_v2, tokens_input + tokens_cache_read are cumulative across the whole session;
      // prefer the latest assistant message's turn tokens when available.
      const lastAssistant = row.last_assistant_data ? parseJsonSafe(row.last_assistant_data) : null;
      if (!model && lastAssistant) {
        model = parseOpenCodeModelName(lastAssistant.modelID || lastAssistant.model);
      }
      const lastTurnTokens = lastAssistant
        ? Number(lastAssistant.tokens?.input || 0) + Number(lastAssistant.tokens?.cache?.read || 0)
        : 0;
      const contextTokens =
        lastTurnTokens > 0
          ? lastTurnTokens
          : Number(row.tokens_input || 0) + Number(row.tokens_cache_read || 0);
      const parentId = String(row.parent_id || "").trim();
      const item = {
        sid,
        parentId,
        kind: "sqlite",
        dbPath: loc.dbPath,
        storageRoot: loc.storageDir,
        full: loc.dbPath,
        size: Number(row.msg_count || 0),
        title: summarizeTitle(row.title || "", `${label} ${sid.slice(0, 8)}`),
        cwd: normalizeOpenCodeDirectory(row.directory, row.project_worktree, row.path),
        mtimeMs,
        model,
        contextTokens,
        schema: row._schema,
        location: loc,
      };
      const prev = mergedBySid.get(sid);
      if (
        !prev ||
        item.mtimeMs > prev.mtimeMs ||
        (item.mtimeMs === prev.mtimeMs && item.schema === "v2" && prev.schema !== "v2")
      ) {
        mergedBySid.set(sid, item);
      }
    }
    const items = Array.from(mergedBySid.values())
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, limit);
    if (OPENCODE_DB_SCAN_CACHE.size > 12) OPENCODE_DB_SCAN_CACHE.clear();
    OPENCODE_DB_SCAN_CACHE.set(loc.dbPath, { sig, items });
    return items;
  } catch {
    return [];
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

function scanLegacyJsonSessionsForLocation(loc, { label = "OpenCode" } = {}) {
  const storageRoot = loc?.storageDir || "";
  const sessionRoot = storageRoot ? path.join(storageRoot, "session") : "";
  if (!sessionRoot || !existsSync(sessionRoot)) return [];
  const items = [];
  try {
    for (const proj of readdirSync(sessionRoot)) {
      const pDir = path.join(sessionRoot, proj);
      let st;
      try {
        st = statSync(pDir);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      for (const f of readdirSync(pDir)) {
        if (!f.endsWith(".json")) continue;
        const full = path.join(pDir, f);
        try {
          const fst = statSync(full);
          const data = JSON.parse(readFileSync(full, "utf8"));
          if (Number(data?.time?.archived) > 0) continue;
          const sid = String(data.id || f.replace(/\.json$/i, ""));
          const parentId = String(data.parentID || data.parentId || data.parent_id || "").trim();
          items.push({
            sid,
            parentId,
            kind: "json",
            dbPath: "",
            storageRoot,
            full,
            size: fst.size,
            title: summarizeTitle(data.title || "", `${label} ${sid.slice(0, 8)}`),
            cwd: normalizeOpenCodeDirectory(data.directory),
            mtimeMs: Number(data.time?.updated) || fst.mtimeMs,
            model: parseOpenCodeModelName(data.model),
            contextTokens: 0,
            location: loc,
          });
        } catch {}
      }
    }
  } catch {}
  return items;
}

const OPENCODE_LOCATIONS_CACHE = new Map();
const OPENCODE_LOCATIONS_TTL_MS = 30_000;

/**
 * Create parameterized OpenCode-compatible session scanner, detail loader, and context resolver.
 */
export function createOpenCodeSessionBackend({
  engine = "opencode",
  label = "OpenCode",
  metaKey = "_openCodeMeta",
  defaultRelDir = "opencode",
  discoverLocations = discoverOpenCodeLocations,
  buildLocationEnv = buildOpenCodeLocationEnv,
  buildLocationCacheKey = (homeDir, env) =>
    `${engine}|${homeDir}|${env?.XDG_DATA_HOME || ""}|${env?.XDG_CONFIG_HOME || ""}|${env?.OPENCODE_DATA_DIR || ""}`,
} = {}) {
  function discoverLocationsCached(homeDir, env) {
    const key = buildLocationCacheKey(homeDir, env);
    const now = Date.now();
    const hit = OPENCODE_LOCATIONS_CACHE.get(key);
    if (hit && now - hit.at < OPENCODE_LOCATIONS_TTL_MS) {
      return hit.locations;
    }
    const locations = discoverLocations({ home: homeDir, env });
    if (OPENCODE_LOCATIONS_CACHE.size > 12) OPENCODE_LOCATIONS_CACHE.clear();
    OPENCODE_LOCATIONS_CACHE.set(key, { at: now, locations });
    return locations;
  }

  function loadSessionDetail(homeDir, sessionId, existingMeta = null, { collabCtx = null, env = process.env } = {}) {
    const sid = String(sessionId || "").trim();
    const metaDbPath =
      existingMeta?.[metaKey]?.dbPath ||
      (String(existingMeta?.sourcePath || "").toLowerCase().endsWith(".db") ? existingMeta.sourcePath : "");

    if (metaDbPath && existsSync(metaDbPath)) {
      const loc = findLocationForDbPath(homeDir, metaDbPath, env, discoverLocations);
      const loaded = loadSqliteSessionDetail(metaDbPath, loc, sid, existingMeta, { collabCtx, engine, label });
      if (loaded) return loaded;
    }

    const locations = discoverLocations({ home: homeDir, env });
    for (const loc of locations) {
      if (!loc.hasDb || !loc.dbPath) continue;
      const loaded = loadSqliteSessionDetail(loc.dbPath, loc, sid, existingMeta, { collabCtx, engine, label });
      if (loaded) return loaded;
    }

    const storageRoot = resolveLegacyStorageFromMeta(homeDir, sid, existingMeta, env, {
      discoverLocations,
      metaKey,
      defaultRelDir,
    });
    return loadLegacyJsonSessionDetail(storageRoot, sid, existingMeta, { collabCtx, engine, label });
  }

  function scanSessions(homeDir, detailTargetId = "", { collabCtx = null, env = process.env } = {}) {
    const locations = discoverLocationsCached(homeDir, env);
    const bySid = new Map();

    for (const loc of locations) {
      const found = [
        ...scanDbSessionsForLocation(loc, MAX_SESSIONS_PER_ENGINE, { label }),
        ...scanLegacyJsonSessionsForLocation(loc, { label }),
      ];
      for (const item of found) {
        const prev = bySid.get(item.sid);
        if (
          !prev ||
          item.mtimeMs > prev.mtimeMs ||
          (item.mtimeMs === prev.mtimeMs && !prev.location?.hostId && item.location?.hostId)
        ) {
          bySid.set(item.sid, item);
        }
      }
    }

    return Array.from(bySid.values())
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_SESSIONS_PER_ENGINE)
      .map((item) => {
        const fullId = `${engine}:${item.sid}`;
        const loc = item.location || {};
        const usage =
          item.model || item.contextTokens > 0
            ? { ...(item.model ? { model: item.model } : {}), ...(item.contextTokens > 0 ? { contextTokens: item.contextTokens } : {}) }
            : undefined;
        const base = buildSessionSummary({
          engine,
          sessionId: item.sid,
          title: item.title,
          cwd: item.cwd,
          status: "ready",
          mtimeMs: item.mtimeMs,
          sourcePath: item.full,
          sourceMtimeMs: item.mtimeMs,
          sourceSize: item.size,
          ...(usage ? { usage } : {}),
          preview: "",
          canReply: false,
          canStop: false,
          extra: item.parentId
            ? {
                isSubagent: true,
                parentSessionId: `${engine}:${item.parentId}`,
                parentEngine: engine,
              }
            : undefined,
        });
        if (loc.hostId) base.hostId = loc.hostId;
        if (loc.hostLabel) base.hostLabel = loc.hostLabel;
        base[metaKey] = {
          kind: item.kind,
          dbPath: item.dbPath || "",
          storageRoot: item.storageRoot || "",
          dataDir: loc.opencodeDataDir || "",
          configDir: loc.opencodeConfigDir || "",
          hostId: loc.hostId || "",
          hostLabel: loc.hostLabel || "",
          bundledBin: loc.bundledBin || "",
        };
        if (detailTargetId === fullId) {
          return loadSessionDetail(homeDir, item.sid, base, { collabCtx, env });
        }
        return base;
      });
  }

  function scanSessionIds(homeDir, maxItems, { env = process.env } = {}) {
    const limit = Math.max(1, Math.min(Number(maxItems) || 200, 500));
    const locations = discoverLocations({ home: homeDir, env });
    const bySid = new Map();

    for (const loc of locations) {
      const items = [
        ...scanDbSessionsForLocation(loc, limit, { label }),
        ...scanLegacyJsonSessionsForLocation(loc, { label }),
      ];
      for (const item of items) {
        const prev = bySid.get(item.sid);
        if (!prev || item.mtimeMs > prev.mtimeMs) {
          bySid.set(item.sid, item);
        }
      }
    }

    return Array.from(bySid.values())
      .filter((item) => !item.parentId)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, limit)
      .map((item) => ({
        engine,
        sessionId: item.sid,
        updatedAt: new Date(item.mtimeMs).toISOString(),
      }));
  }

  function findSessionContext(homeDir, sessionId, { env = process.env, platform = PLATFORM } = {}) {
    const sid = String(sessionId || "").trim();
    if (!homeDir || !sid) return null;

    const locations = discoverLocations({ platform, home: homeDir, env });
    const sqlite = getSqliteSync();

    for (const loc of locations) {
      if (loc.hasDb && loc.dbPath && existsSync(loc.dbPath) && sqlite?.DatabaseSync) {
        let db = null;
        try {
          db = new sqlite.DatabaseSync(loc.dbPath, { readOnly: true });
          const row = queryDbSessionRow(db, sid);
          if (row) {
            return {
              found: true,
              sessionId: sid,
              cwd: normalizeOpenCodeDirectory(row.directory, row.project_worktree, row.path),
              kind: "sqlite",
              dbPath: loc.dbPath,
              storageDir: loc.storageDir,
              dataDir: loc.opencodeDataDir,
              configDir: loc.opencodeConfigDir,
              hostId: loc.hostId || "",
              hostLabel: loc.hostLabel || "",
              bin: loc.bundledBin || "",
              env: buildLocationEnv(loc, env),
              location: loc,
            };
          }
        } catch {
        } finally {
          if (db) {
            try {
              db.close();
            } catch {}
          }
        }
      }

      const legacyItems = scanLegacyJsonSessionsForLocation(loc, { label });
      const hit = legacyItems.find((x) => x.sid === sid);
      if (hit) {
        return {
          found: true,
          sessionId: sid,
          cwd: hit.cwd || "",
          kind: "json",
          dbPath: "",
          storageDir: loc.storageDir,
          dataDir: loc.opencodeDataDir,
          configDir: loc.opencodeConfigDir,
          hostId: loc.hostId || "",
          hostLabel: loc.hostLabel || "",
          bin: loc.bundledBin || "",
          env: buildLocationEnv(loc, env),
          location: loc,
        };
      }
    }

    return null;
  }

  return {
    loadSessionDetail,
    scanSessions,
    scanSessionIds,
    findSessionContext,
  };
}

const defaultOpenCodeBackend = createOpenCodeSessionBackend();

export function loadOpenCodeSessionDetail(homeDir, sessionId, existingMeta = null, opts = {}) {
  return defaultOpenCodeBackend.loadSessionDetail(homeDir, sessionId, existingMeta, opts);
}

export function scanOpenCodeSessions(homeDir, detailTargetId = "", opts = {}) {
  return defaultOpenCodeBackend.scanSessions(homeDir, detailTargetId, opts);
}

export function scanOpenCodeSessionIds(homeDir, maxItems, opts = {}) {
  return defaultOpenCodeBackend.scanSessionIds(homeDir, maxItems, opts);
}

/**
 * Resolve provenance (cwd, binary, XDG env overrides, host metadata) for a specific OpenCode session ID.
 */
export function findOpenCodeSessionContext(homeDir, sessionId, opts = {}) {
  return defaultOpenCodeBackend.findSessionContext(homeDir, sessionId, opts);
}
