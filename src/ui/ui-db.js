import { mkdirSync } from "node:fs";
import path from "node:path";
import { normalizeCanonicalKey } from "../agents/project-grouping.js";
import { isPlaceholderModelName } from "./copy.js";

const DAY_MS = 86_400_000;
const SCHEMA_VERSION = 1;

let cachedSqliteModule;
function getSqliteSync() {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  try {
    cachedSqliteModule = process.getBuiltinModule("node:sqlite");
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

export function parseSessionFilterValues(raw, { splitComma = false } = {}) {
  const list = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const str = String(item || "").trim();
    if (!str) continue;
    const parts = splitComma ? str.split(",") : [str];
    for (const part of parts) {
      const clean = part.trim();
      if (!clean || clean === "all") continue;
      if (!seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
  }
  return out;
}

function escapeLike(val) {
  return String(val || "").replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function buildFtsMatchExpression(qRaw) {
  const tokens = String(qRaw || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const ftsTokens = [];
  const shortTokens = [];
  for (const t of tokens) {
    if (t.length >= 3) {
      ftsTokens.push(`"${t.replaceAll('"', '""')}"`);
    } else {
      shortTokens.push(t.toLowerCase());
    }
  }
  return {
    ftsExpr: ftsTokens.length > 0 ? ftsTokens.join(" AND ") : "",
    shortTokens,
    allTokens: tokens.map((t) => t.toLowerCase()),
  };
}

function safeJsonParse(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function rowToSession(row) {
  const usage = safeJsonParse(row.usage_json, undefined);
  const meta = safeJsonParse(row.meta_json, {});
  const item = {
    ...(meta && typeof meta === "object" ? meta : {}),
    id: row.id,
    sessionId: row.session_id,
    engine: row.engine,
    title: row.title || "",
    preview: row.preview || "",
    cwd: row.cwd || "",
    projectKey: row.project_key || "",
    projectPath: row.project_path || "",
    ...(row.project_name ? { projectName: row.project_name } : {}),
    ...(row.worktree_name ? { worktreeName: row.worktree_name } : {}),
    ...(row.is_worktree ? { isWorktree: true } : {}),
    ...(row.branch ? { gitBranch: row.branch } : {}),
    status: row.status || "ready",
    updatedAt: row.updated_at || (row.mtime_ms ? new Date(row.mtime_ms).toISOString() : ""),
    ...(row.created_at ? { createdAt: row.created_at } : {}),
    mtimeMs: Number(row.mtime_ms) || 0,
    sourcePath: row.source_path || "",
    sourceMtimeMs: Number(row.source_mtime_ms) || 0,
    sourceSize: Number(row.source_size) || 0,
    totalTurns: Number(row.total_turns) || 0,
    ...(usage ? { usage } : {}),
  };
  return item;
}

/**
 * Open or initialize the persistent SQLite WAL index and turn cache for /remote/chat.
 * Falls back cleanly (returns null) if node:sqlite is unavailable or path is disabled.
 */
export function openUiDb(dbPath) {
  if (!dbPath) return null;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return null;

  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new sqlite.DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 3000;
    PRAGMA cache_size = -16384;
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS ui_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      engine TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '',
      project_key TEXT NOT NULL DEFAULT '',
      project_path TEXT NOT NULL DEFAULT '',
      project_name TEXT NOT NULL DEFAULT '',
      worktree_name TEXT NOT NULL DEFAULT '',
      is_worktree INTEGER NOT NULL DEFAULT 0,
      branch TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'ready',
      updated_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '',
      mtime_ms REAL NOT NULL DEFAULT 0,
      source_path TEXT NOT NULL DEFAULT '',
      source_mtime_ms REAL NOT NULL DEFAULT 0,
      source_size INTEGER NOT NULL DEFAULT 0,
      total_turns INTEGER NOT NULL DEFAULT 0,
      turns_populated INTEGER NOT NULL DEFAULT 0,
      turns_mtime_ms REAL NOT NULL DEFAULT 0,
      turns_size INTEGER NOT NULL DEFAULT 0,
      turns_parser_ver INTEGER NOT NULL DEFAULT 0,
      usage_json TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '',
      indexed_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_mtime ON sessions(mtime_ms DESC, id);
    CREATE INDEX IF NOT EXISTS idx_sessions_engine_mtime ON sessions(engine, mtime_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_project_mtime ON sessions(project_key, mtime_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_status_mtime ON sessions(status, mtime_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_source ON sessions(source_path);

    CREATE TABLE IF NOT EXISTS session_turns (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT '',
      turn_json TEXT NOT NULL,
      time_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_id, seq)
    ) WITHOUT ROWID;
  `);

  let ftsMode = "none";
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
        id UNINDEXED,
        title,
        preview,
        cwd,
        project_name,
        worktree_name,
        engine,
        tokenize = 'trigram case_sensitive 0'
      );
    `);
    ftsMode = "trigram";
  } catch {
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
          id UNINDEXED,
          title,
          preview,
          cwd,
          project_name,
          worktree_name,
          engine,
          tokenize = 'unicode61 remove_diacritics 2'
        );
      `);
      ftsMode = "unicode61";
    } catch {
      ftsMode = "none";
    }
  }

  const storedVer = Number(
    db.prepare("SELECT value FROM ui_meta WHERE key = 'schema_version'").get()?.value || 0
  );
  if (storedVer !== SCHEMA_VERSION) {
    db.prepare("INSERT OR REPLACE INTO ui_meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  }

  let closed = false;

  const stmtCount = db.prepare("SELECT COUNT(*) AS cnt FROM sessions");
  const stmtAllRows = db.prepare("SELECT * FROM sessions ORDER BY mtime_ms DESC, id ASC");
  const stmtGetRow = db.prepare("SELECT * FROM sessions WHERE id = ?");
  const stmtUpsertSession = db.prepare(`
    INSERT INTO sessions (
      id, session_id, engine, title, preview, cwd, project_key, project_path, project_name,
      worktree_name, is_worktree, branch, status, updated_at, created_at, mtime_ms,
      source_path, source_mtime_ms, source_size, usage_json, meta_json, indexed_at
    ) VALUES (
      @id, @session_id, @engine, @title, @preview, @cwd, @project_key, @project_path, @project_name,
      @worktree_name, @is_worktree, @branch, @status, @updated_at, @created_at, @mtime_ms,
      @source_path, @source_mtime_ms, @source_size, @usage_json, @meta_json, @indexed_at
    )
    ON CONFLICT(id) DO UPDATE SET
      session_id = excluded.session_id,
      engine = excluded.engine,
      title = CASE WHEN excluded.title != '' THEN excluded.title ELSE sessions.title END,
      preview = CASE WHEN excluded.preview != '' THEN excluded.preview ELSE sessions.preview END,
      cwd = CASE WHEN excluded.cwd != '' THEN excluded.cwd ELSE sessions.cwd END,
      project_key = CASE WHEN excluded.project_key != '' THEN excluded.project_key ELSE sessions.project_key END,
      project_path = CASE WHEN excluded.project_path != '' THEN excluded.project_path ELSE sessions.project_path END,
      project_name = CASE WHEN excluded.project_name != '' THEN excluded.project_name ELSE sessions.project_name END,
      worktree_name = excluded.worktree_name,
      is_worktree = excluded.is_worktree,
      branch = CASE WHEN excluded.branch != '' THEN excluded.branch ELSE sessions.branch END,
      status = excluded.status,
      updated_at = excluded.updated_at,
      created_at = CASE WHEN excluded.created_at != '' THEN excluded.created_at ELSE sessions.created_at END,
      mtime_ms = excluded.mtime_ms,
      source_path = CASE WHEN excluded.source_path != '' THEN excluded.source_path ELSE sessions.source_path END,
      source_mtime_ms = CASE WHEN excluded.source_mtime_ms > 0 THEN excluded.source_mtime_ms ELSE sessions.source_mtime_ms END,
      source_size = CASE WHEN excluded.source_size > 0 THEN excluded.source_size ELSE sessions.source_size END,
      usage_json = CASE WHEN excluded.usage_json != '' THEN excluded.usage_json ELSE sessions.usage_json END,
      meta_json = excluded.meta_json,
      indexed_at = excluded.indexed_at
  `);

  const stmtDeleteFtsById = ftsMode !== "none" ? db.prepare("DELETE FROM sessions_fts WHERE id = ?") : null;
  const stmtInsertFts =
    ftsMode !== "none"
      ? db.prepare(
          "INSERT INTO sessions_fts (id, title, preview, cwd, project_name, worktree_name, engine) VALUES (?, ?, ?, ?, ?, ?, ?)"
        )
      : null;

  const stmtDeleteTurnsById = db.prepare("DELETE FROM session_turns WHERE session_id = ?");
  const stmtInsertTurn = db.prepare(
    "INSERT INTO session_turns (session_id, seq, kind, turn_json, time_ms) VALUES (?, ?, ?, ?, ?)"
  );
  const stmtUpdateTurnMeta = db.prepare(`
    UPDATE sessions SET
      total_turns = @total_turns,
      turns_populated = 1,
      turns_mtime_ms = @turns_mtime_ms,
      turns_size = @turns_size,
      turns_parser_ver = @turns_parser_ver,
      title = CASE WHEN @title != '' THEN @title ELSE title END,
      preview = CASE WHEN @preview != '' THEN @preview ELSE preview END,
      status = CASE WHEN @status != '' THEN @status ELSE status END,
      usage_json = CASE WHEN @usage_json != '' THEN @usage_json ELSE usage_json END,
      indexed_at = @indexed_at
    WHERE id = @id
  `);

  const stmtTurnsDescFirst = db.prepare(
    "SELECT seq, turn_json FROM session_turns WHERE session_id = ? ORDER BY seq DESC LIMIT ?"
  );
  const stmtTurnsDescBefore = db.prepare(
    "SELECT seq, turn_json FROM session_turns WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?"
  );
  const stmtCountOlder = db.prepare("SELECT COUNT(*) AS cnt FROM session_turns WHERE session_id = ? AND seq < ?");

  function packMetaJson(s) {
    const clean = {
      canReply: Boolean(s.canReply),
      canStop: Boolean(s.canStop),
      ...(s.pendingQuestion ? { pendingQuestion: s.pendingQuestion } : {}),
      ...(s.acpSupported ? { acpSupported: true } : {}),
      ...(s.foregroundPush ? { foregroundPush: true } : {}),
      ...(s.queueSupported ? { queueSupported: true } : {}),
      ...(s.transport ? { transport: s.transport } : {}),
      ...(s.inboxArmed ? { inboxArmed: true } : {}),
      ...(s.watcherPid ? { watcherPid: s.watcherPid } : {}),
      ...(s.registeredAgentId ? { registeredAgentId: s.registeredAgentId } : {}),
      ...(s.activeTaskId ? { activeTaskId: s.activeTaskId } : {}),
      ...(s.source ? { source: s.source } : {}),
      ...(s.rolloutPath ? { rolloutPath: s.rolloutPath } : {}),
      ...(s._logTerminalDone ? { _logTerminalDone: true } : {}),
      ...(s._dshMeta ? { _dshMeta: s._dshMeta } : {}),
      ...(s.collabSummary ? { collabSummary: s.collabSummary } : {}),
      ...(s.inboundCollabHint ? { inboundCollabHint: s.inboundCollabHint } : {}),
      ...(Array.isArray(s.outboundCollabHints) && s.outboundCollabHints.length > 0
        ? { outboundCollabHints: s.outboundCollabHints }
        : {}),
    };
    return JSON.stringify(clean);
  }

  function upsertSessions(sessionsList, { pruneIds = false } = {}) {
    if (closed) return 0;
    const items = Array.isArray(sessionsList) ? sessionsList : [];
    const now = Date.now();
    const keepIds = new Set();

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const s of items) {
        if (!s?.id) continue;
        keepIds.add(s.id);
        const sourcePath = String(s.sourcePath || s.rolloutPath || s._dshMeta?.zstdFile || "");
        const sourceMtimeMs = Number(s.sourceMtimeMs ?? s.mtimeMs) || 0;
        const sourceSize = Number(s.sourceSize ?? s._dshMeta?.size) || 0;
        const title = String(s.title || "");
        const preview = String(s.preview || "");
        const cwd = String(s.cwd || "");
        const projectName = String(s.projectName || "");
        const worktreeName = String(s.worktreeName || "");
        const engine = String(s.engine || "");
        const mtimeMs = Number(s.mtimeMs) || Date.parse(s.updatedAt || 0) || 0;

        stmtUpsertSession.run({
          id: s.id,
          session_id: String(s.sessionId || s.id),
          engine,
          title,
          preview,
          cwd,
          project_key: String(s.projectKey || ""),
          project_path: String(s.projectPath || ""),
          project_name: projectName,
          worktree_name: worktreeName,
          is_worktree: s.isWorktree ? 1 : 0,
          branch: String(s.gitBranch || s.branch || ""),
          status: String(s.status || "ready"),
          updated_at: String(s.updatedAt || (mtimeMs ? new Date(mtimeMs).toISOString() : "")),
          created_at: String(s.createdAt || ""),
          mtime_ms: mtimeMs,
          source_path: sourcePath,
          source_mtime_ms: sourceMtimeMs,
          source_size: sourceSize,
          usage_json: s.usage ? JSON.stringify(s.usage) : "",
          meta_json: packMetaJson(s),
          indexed_at: now,
        });

        if (stmtDeleteFtsById && stmtInsertFts) {
          stmtDeleteFtsById.run(s.id);
          stmtInsertFts.run(s.id, title, preview, cwd, projectName, worktreeName, engine);
        }
      }

      if (pruneIds) {
        const existingRows = db.prepare("SELECT id FROM sessions").all();
        const delSession = db.prepare("DELETE FROM sessions WHERE id = ?");
        for (const r of existingRows) {
          if (!keepIds.has(r.id)) {
            delSession.run(r.id);
            stmtDeleteFtsById?.run(r.id);
            stmtDeleteTurnsById.run(r.id);
          }
        }
      }

      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return items.length;
  }

  function deleteSessions(ids) {
    if (closed) return 0;
    const cleanIds = Array.from(new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || "").trim()).filter(Boolean)));
    if (cleanIds.length === 0) return 0;
    let deleted = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      const delSession = db.prepare("DELETE FROM sessions WHERE id = ?");
      for (const id of cleanIds) {
        const res = delSession.run(id);
        deleted += Number(res?.changes || 0);
        stmtDeleteFtsById?.run(id);
        stmtDeleteTurnsById.run(id);
      }
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return deleted;
  }

  function countSessions() {
    if (closed) return 0;
    return Number(stmtCount.get()?.cnt || 0);
  }

  function getAllSessions() {
    if (closed) return [];
    return stmtAllRows.all().map(rowToSession);
  }

  function getSession(id) {
    if (closed || !id) return null;
    const row = stmtGetRow.get(id);
    return row ? rowToSession(row) : null;
  }

  function getSourceFingerprints() {
    if (closed) return new Map();
    const map = new Map();
    const rows = db.prepare("SELECT id, source_path, source_mtime_ms, source_size, mtime_ms FROM sessions").all();
    for (const r of rows) {
      map.set(r.id, {
        sourcePath: r.source_path,
        sourceMtimeMs: Number(r.source_mtime_ms) || 0,
        sourceSize: Number(r.source_size) || 0,
        mtimeMs: Number(r.mtime_ms) || 0,
      });
    }
    return map;
  }

  function hasValidTurns(id, sourceMtimeMs, sourceSize, parserVer = 1) {
    if (closed || !id) return false;
    const row = db
      .prepare("SELECT turns_populated, turns_mtime_ms, turns_size, turns_parser_ver FROM sessions WHERE id = ?")
      .get(id);
    if (!row || !row.turns_populated) return false;
    if (Number(row.turns_parser_ver) !== Number(parserVer)) return false;
    if (Number(sourceMtimeMs) > 0 && Math.abs(Number(row.turns_mtime_ms) - Number(sourceMtimeMs)) > 0.5) return false;
    if (Number(sourceSize) >= 0 && Number(sourceMtimeMs) > 0 && Number(row.turns_size) !== Number(sourceSize)) return false;
    return true;
  }

  function saveSessionTurns(
    id,
    {
      sessionObj = null,
      turns = [],
      sourceMtimeMs = 0,
      sourceSize = 0,
      parserVer = 1,
      usage = undefined,
      title = "",
      preview = "",
      status = "",
    } = {}
  ) {
    if (closed || !id) return;
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      if (sessionObj && !stmtGetRow.get(id)) {
        const s = sessionObj;
        stmtUpsertSession.run({
          id,
          session_id: String(s.sessionId || id),
          engine: String(s.engine || ""),
          title: String(title || s.title || ""),
          preview: String(preview || s.preview || ""),
          cwd: String(s.cwd || ""),
          project_key: String(s.projectKey || ""),
          project_path: String(s.projectPath || ""),
          project_name: String(s.projectName || ""),
          worktree_name: String(s.worktreeName || ""),
          is_worktree: s.isWorktree ? 1 : 0,
          branch: String(s.gitBranch || s.branch || ""),
          status: String(status || s.status || "ready"),
          updated_at: String(s.updatedAt || ""),
          created_at: String(s.createdAt || ""),
          mtime_ms: Number(s.mtimeMs) || Date.parse(s.updatedAt || 0) || 0,
          source_path: String(s.sourcePath || s.rolloutPath || ""),
          source_mtime_ms: Number(sourceMtimeMs) || 0,
          source_size: Number(sourceSize) || 0,
          usage_json: usage ? JSON.stringify(usage) : s.usage ? JSON.stringify(s.usage) : "",
          meta_json: packMetaJson(s),
          indexed_at: now,
        });
      }

      stmtDeleteTurnsById.run(id);
      for (let i = 0; i < turns.length; i += 1) {
        const seq = i + 1;
        const turn = { ...turns[i], seq };
        const timeMs = turn.time ? Date.parse(turn.time) || 0 : 0;
        stmtInsertTurn.run(id, seq, String(turn.kind || ""), JSON.stringify(turn), timeMs);
      }

      stmtUpdateTurnMeta.run({
        id,
        total_turns: turns.length,
        turns_mtime_ms: Number(sourceMtimeMs) || 0,
        turns_size: Number(sourceSize) || 0,
        turns_parser_ver: Number(parserVer) || 1,
        title: String(title || ""),
        preview: String(preview || ""),
        status: String(status || ""),
        usage_json: usage ? JSON.stringify(usage) : "",
        indexed_at: now,
      });

      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  function getSessionTurnsPage(id, { before = 0, limit = 15 } = {}) {
    if (closed || !id) {
      return { timeline: [], totalTurns: 0, oldestSeq: 0, newestSeq: 0, hasOlder: false, hasMore: false, olderCount: 0 };
    }
    const row = db.prepare("SELECT total_turns FROM sessions WHERE id = ?").get(id);
    const totalTurns = Number(row?.total_turns || 0);
    const pageLimit = Math.max(1, Math.min(200, Number(limit) || 15));
    const cursorBefore = Number(before) || 0;

    const rawRows =
      cursorBefore > 0
        ? stmtTurnsDescBefore.all(id, cursorBefore, pageLimit)
        : stmtTurnsDescFirst.all(id, pageLimit);

    rawRows.reverse();
    let corruptTurnsSkipped = 0;
    const timeline = rawRows
      .map((r) => {
        const parsed = safeJsonParse(r.turn_json, null);
        if (!parsed) {
          corruptTurnsSkipped += 1;
          return null;
        }
        parsed.seq = Number(r.seq);
        return parsed;
      })
      .filter(Boolean);

    const oldestSeq = timeline.length > 0 ? timeline[0].seq : 0;
    const newestSeq = timeline.length > 0 ? timeline[timeline.length - 1].seq : 0;
    const olderCount = oldestSeq > 1 ? Number(stmtCountOlder.get(id, oldestSeq)?.cnt || 0) : 0;

    return {
      timeline,
      totalTurns,
      oldestSeq,
      newestSeq,
      hasOlder: olderCount > 0,
      hasMore: olderCount > 0,
      olderCount,
      ...(corruptTurnsSkipped > 0 ? { corruptTurnsSkipped } : {}),
    };
  }

  function buildSearchWhere(qRaw) {
    const qTrim = String(qRaw || "").trim();
    if (!qTrim) return { clause: "", params: [], usedFts: false };

    const { ftsExpr, shortTokens, allTokens } = buildFtsMatchExpression(qTrim);
    const likeHaystack =
      "lower(title || ' ' || preview || ' ' || cwd || ' ' || project_name || ' ' || worktree_name || ' ' || engine)";

    if (ftsMode === "trigram" && ftsExpr) {
      const clauses = ["id IN (SELECT id FROM sessions_fts WHERE sessions_fts MATCH ?)"];
      const params = [ftsExpr];
      for (const st of shortTokens) {
        clauses.push(`${likeHaystack} LIKE ? ESCAPE '\\'`);
        params.push(`%${escapeLike(st)}%`);
      }
      return { clause: clauses.join(" AND "), params, usedFts: true };
    }

    if (ftsMode === "unicode61" && ftsExpr && /^[a-z0-9_\s-]+$/i.test(qTrim)) {
      const prefixTerms = allTokens.map((t) => `"${t.replaceAll('"', '""')}"*`).join(" ");
      return {
        clause: `(id IN (SELECT id FROM sessions_fts WHERE sessions_fts MATCH ?) OR ${likeHaystack} LIKE ? ESCAPE '\\')`,
        params: [prefixTerms, `%${escapeLike(qTrim.toLowerCase())}%`],
        usedFts: true,
      };
    }

    const likeClauses = allTokens.map(() => `${likeHaystack} LIKE ? ESCAPE '\\'`);
    return {
      clause: likeClauses.join(" AND "),
      params: allTokens.map((t) => `%${escapeLike(t)}%`),
      usedFts: false,
    };
  }

  function querySessions(
    projects = [],
    {
      engineFilter = "",
      engineFilters = null,
      runningOnly = false,
      projectFilter = "",
      projectFilters = null,
      q = "",
      view = "legacy",
      offset = 0,
      limit = 0,
      perProject = 5,
      recentDays = 7,
      ungroupedLimit = 20,
      nowMs = Date.now(),
    } = {}
  ) {
    if (closed) return null;
    const projByKey = new Map();
    for (const p of Array.isArray(projects) ? projects : []) {
      if (!p?.path) continue;
      const k = normalizeCanonicalKey(p.path);
      if (k && !projByKey.has(k)) projByKey.set(k, p);
    }

    const baseWhere = runningOnly ? "status IN ('running', 'waiting')" : "1=1";
    const totalCountRow = db.prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE ${baseWhere}`).get();
    const totalCount = Number(totalCountRow?.cnt || 0);

    const engineCounts = { all: totalCount };
    const ecRows = db.prepare(`SELECT engine, COUNT(*) AS cnt FROM sessions WHERE ${baseWhere} GROUP BY engine`).all();
    for (const r of ecRows) {
      if (r.engine) engineCounts[r.engine] = Number(r.cnt || 0);
    }

    const enginesList = parseSessionFilterValues(engineFilters ?? engineFilter, { splitComma: true });
    const projectsList = parseSessionFilterValues(projectFilters ?? projectFilter, { splitComma: false });

    const whereParts = [baseWhere];
    const params = [];

    if (enginesList.length > 0) {
      whereParts.push(`engine IN (${enginesList.map(() => "?").join(", ")})`);
      params.push(...enginesList);
    }

    const searchWhere = buildSearchWhere(q);
    if (searchWhere.clause) {
      whereParts.push(searchWhere.clause);
      params.push(...searchWhere.params);
    }

    const afterQueryWhere = whereParts.join(" AND ");
    const recentCutoffMs = nowMs - Math.max(1, Number(recentDays) || 7) * DAY_MS;

    const grpRows = db
      .prepare(
        `SELECT
          CASE WHEN project_key != '' THEN project_key ELSE '__ungrouped__' END AS grp_key,
          MAX(project_name) AS proj_name,
          MAX(project_path) AS proj_path,
          COUNT(*) AS total_count,
          SUM(CASE WHEN mtime_ms >= ? THEN 1 ELSE 0 END) AS recent_count,
          SUM(CASE WHEN status IN ('running', 'waiting') THEN 1 ELSE 0 END) AS running_count,
          MAX(mtime_ms) AS last_active_ms
        FROM sessions
        WHERE ${afterQueryWhere}
        GROUP BY grp_key`
      )
      .all(recentCutoffMs, ...params);

    const sortedGroups = grpRows
      .map((g) => {
        const isUngrouped = g.grp_key === "__ungrouped__";
        const pInfo = !isUngrouped ? projByKey.get(g.grp_key) : null;
        return {
          key: g.grp_key,
          name: isUngrouped
            ? ""
            : pInfo?.name || g.proj_name || path.basename(g.proj_path || ""),
          path: isUngrouped ? "" : pInfo?.path || g.proj_path || "",
          isUngrouped,
          inAllowedRoots: Boolean(pInfo?.inAllowedRoots),
          branch: pInfo?.branch || "",
          totalCount: Number(g.total_count || 0),
          recentCount: Number(g.recent_count || 0),
          runningCount: Number(g.running_count || 0),
          lastActiveMs: Number(g.last_active_ms || 0),
        };
      })
      .sort((a, b) => {
        if (a.isUngrouped !== b.isUngrouped) return a.isUngrouped ? 1 : -1;
        if ((a.runningCount > 0) !== (b.runningCount > 0)) return a.runningCount > 0 ? -1 : 1;
        if (b.lastActiveMs !== a.lastActiveMs) return b.lastActiveMs - a.lastActiveMs;
        return b.totalCount - a.totalCount;
      });

    const matchParts = [...whereParts];
    const matchParams = [...params];
    if (projectsList.length > 0) {
      const projOr = [];
      for (const rawProj of projectsList) {
        if (rawProj === "__ungrouped__") {
          projOr.push("project_key = ''");
        } else {
          const targetKey = normalizeCanonicalKey(rawProj);
          const lowerProj = rawProj.toLowerCase();
          projOr.push("(project_key = ? OR lower(cwd) = ? OR lower(project_name) = ?)");
          matchParams.push(targetKey, lowerProj, lowerProj);
        }
      }
      matchParts.push(`(${projOr.join(" OR ")})`);
    }
    const matchingWhere = matchParts.join(" AND ");
    const totalMatching = Number(
      db.prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE ${matchingWhere}`).get(...matchParams)?.cnt || 0
    );

    const safeOffset = Math.max(0, Number(offset) || 0);
    const cleanView = String(view || "legacy").trim().toLowerCase();
    const qLower = String(q || "").trim().toLowerCase();
    const loadedByGroup = new Map();
    let selectedRows = [];
    let hasMore = false;

    const orderExpr =
      "CASE WHEN status = 'running' THEN 0 ELSE 1 END ASC, mtime_ms DESC, id ASC";

    if (cleanView === "projects" && projectsList.length === 0 && !qLower) {
      const maxPerProj = Math.max(1, Number(perProject) || 5);
      const maxUngrouped = Math.max(1, Number(ungroupedLimit) || 20);

      // Single SQLite window query selects running/waiting + top-N per named project + top-M ungrouped!
      const sql = `
        WITH ranked AS (
          SELECT *,
            CASE
              WHEN project_key = '' THEN ROW_NUMBER() OVER (PARTITION BY project_key ORDER BY ${orderExpr})
              WHEN status IN ('running', 'waiting') THEN 0
              WHEN mtime_ms >= ? THEN ROW_NUMBER() OVER (
                PARTITION BY project_key, CASE WHEN status IN ('running', 'waiting') THEN 0 ELSE 1 END
                ORDER BY mtime_ms DESC, id ASC
              )
              ELSE 999999
            END AS rk
          FROM sessions
          WHERE ${matchingWhere}
        )
        SELECT * FROM ranked
        WHERE (project_key = '' AND rk <= ?)
           OR (project_key != '' AND rk <= ?)
        ORDER BY ${orderExpr}
      `;
      selectedRows = db.prepare(sql).all(recentCutoffMs, ...matchParams, maxUngrouped, maxPerProj);

      for (const r of selectedRows) {
        const k = r.project_key || "__ungrouped__";
        loadedByGroup.set(k, (loadedByGroup.get(k) || 0) + 1);
      }
      hasMore = sortedGroups.some((g) => (loadedByGroup.get(g.key) || 0) < g.totalCount);
    } else if (cleanView === "recent" || cleanView === "projects") {
      const pageLimit = Math.max(1, Number(limit) || (qLower ? 60 : 20));
      selectedRows = db
        .prepare(`SELECT * FROM sessions WHERE ${matchingWhere} ORDER BY ${orderExpr} LIMIT ? OFFSET ?`)
        .all(...matchParams, pageLimit, safeOffset);
      hasMore = safeOffset + selectedRows.length < totalMatching;
      for (const r of selectedRows) {
        const k = r.project_key || "__ungrouped__";
        loadedByGroup.set(k, (loadedByGroup.get(k) || 0) + 1);
      }
    } else {
      const effectiveLimit = Number(limit) > 0 ? Number(limit) : 0;
      if (effectiveLimit > 0) {
        selectedRows = db
          .prepare(`SELECT * FROM sessions WHERE ${matchingWhere} ORDER BY ${orderExpr} LIMIT ? OFFSET ?`)
          .all(...matchParams, effectiveLimit, safeOffset);
        hasMore = safeOffset + selectedRows.length < totalMatching;
      } else {
        selectedRows = db
          .prepare(`SELECT * FROM sessions WHERE ${matchingWhere} ORDER BY ${orderExpr}`)
          .all(...matchParams);
        hasMore = false;
      }
      for (const r of selectedRows) {
        const k = r.project_key || "__ungrouped__";
        loadedByGroup.set(k, (loadedByGroup.get(k) || 0) + 1);
      }
    }

    const sessions = selectedRows.map(rowToSession);
    const projectGroups = sortedGroups.map((g) => {
      const loadedCount = loadedByGroup.get(g.key) || 0;
      return {
        ...g,
        loadedCount,
        hasMore: loadedCount < g.totalCount,
        lastActiveAt: g.lastActiveMs ? new Date(g.lastActiveMs).toISOString() : "",
      };
    });

    return {
      sessions,
      totalMatching,
      offset: safeOffset,
      hasMore,
      nextOffset: safeOffset + sessions.length,
      usedFts: searchWhere.usedFts,
      stats: {
        totalCount,
        filteredTotal: totalMatching,
        engineCounts,
        projectGroups,
        recentDays: Math.max(1, Number(recentDays) || 7),
        perProject: Math.max(1, Number(perProject) || 5),
        ungroupedLimit: Math.max(1, Number(ungroupedLimit) || 20),
      },
    };
  }

  function getEngineUsageSummary() {
    if (closed) return new Map();
    const out = new Map();
    const rows = db
      .prepare("SELECT engine, usage_json, mtime_ms FROM sessions ORDER BY mtime_ms DESC")
      .all();
    for (const r of rows) {
      const eng = String(r.engine || "");
      if (!eng) continue;
      let acc = out.get(eng);
      if (!acc) {
        acc = {
          engine: eng,
          sessionCount: 0,
          sessionsWithUsage: 0,
          latestModel: "",
          latestContextTokens: 0,
          contextWindow: 0,
          totalTokensObserved: 0,
          latestUpdatedAt: r.mtime_ms ? new Date(Number(r.mtime_ms)).toISOString() : "",
        };
        out.set(eng, acc);
      }
      acc.sessionCount += 1;
      const u = safeJsonParse(r.usage_json, null);
      if (u && typeof u === "object") {
        acc.sessionsWithUsage += 1;
        if (!acc.latestModel && u.model && !isPlaceholderModelName(u.model)) {
          acc.latestModel = String(u.model);
        }
        const ctx = Number(u.contextTokens || 0);
        if (!acc.latestContextTokens && ctx > 0) acc.latestContextTokens = ctx;
        const cw = Number(u.contextWindow || 0);
        if (!acc.contextWindow && cw > 0) acc.contextWindow = cw;
        const total = Number(u.totalTokens || u.contextTokens || 0);
        if (total > 0) acc.totalTokensObserved += total;
      }
    }
    return out;
  }

  function close() {
    if (closed) return;
    closed = true;
    try {
      db.close();
    } catch {}
  }

  return {
    dbPath,
    ftsMode,
    countSessions,
    upsertSessions,
    deleteSessions,
    getAllSessions,
    getSession,
    getSourceFingerprints,
    hasValidTurns,
    saveSessionTurns,
    getSessionTurnsPage,
    querySessions,
    getEngineUsageSummary,
    close,
  };
}
