import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import * as sessionsEntry from "../../src/ui/sessions.js";
import {
  ACTIVE_MTIME_WINDOW_MS,
  clearSummaryCache,
  cleanToolOutput,
  extractContentText,
  foldTimelineItems,
  normalizeToolStep,
  readByteSlice,
  readJsonLinesWindow,
  sliceTurnsPageInMemory,
  streamBufferLines,
  streamJsonLines,
  stripInjectedXml,
  summarizeTitle,
  withSummaryCache,
} from "../../src/ui/sessions/io-cache.js";
import { loadAntigravitySessionDetail, scanAntigravitySessions } from "../../src/ui/sessions/antigravity.js";
import { loadCodexSessionDetail, scanCodexSessions } from "../../src/ui/sessions/codex.js";
import { readCodexNativeTitles, readCodexSqliteThreads } from "../../src/ui/session-index.js";
import { loadClaudeSessionDetail, scanClaudeSessions, findClaudeSessionCwd } from "../../src/ui/sessions/claude.js";
import { loadOpenCodeSessionDetail, scanOpenCodeSessionIds, scanOpenCodeSessions } from "../../src/ui/sessions/opencode.js";
import { loadGeminiSessionDetail, scanGeminiSessions } from "../../src/ui/sessions/gemini.js";
import {
  findWorkBuddySessionCwd,
  loadWorkBuddySessionDetail,
  scanWorkBuddySessionIds,
  scanWorkBuddySessions,
} from "../../src/ui/sessions/workbuddy.js";
import { loadZCodeSessionDetail, scanZCodeSessionIds, scanZCodeSessions } from "../../src/ui/sessions/zcode.js";
import { loadDshSessionDetail, scanDshSessionIds, scanDshSessions } from "../../src/ui/sessions/dsh.js";
import {
  discoverAgentProjects,
  encodeClaudeProjectDirName,
} from "../../src/agents/projects.js";
import { createClaudeAdapter } from "../../src/agents/providers/claude.js";
import { createDshAdapter } from "../../src/agents/providers/dsh.js";
import { createOpenCodeAdapter } from "../../src/agents/providers/opencode.js";
import { buildOpenCodeAuthHeaders } from "../../src/agents/providers/opencode-rpc.js";
import { createWorkBuddyAdapter } from "../../src/agents/providers/workbuddy.js";
import { syncZCodeTasksIndex } from "../../src/agents/providers/zcode-app-server.js";
import {
  buildCursorDeepLink,
  isCursorCloudAgentId,
  loadCursorSessionDetail,
  parseConversationSearchBody,
  parseCursorDeepLink,
  scanCursorSessionIds,
  scanCursorSessions,
} from "../../src/ui/sessions/cursor.js";
import { parseAntigravityEntries } from "../../src/ui/sessions/antigravity.js";
import { hasCleanExitInTaskLog, resolveSessionTaskCalibration } from "../../src/ui/sessions/controller-helpers.js";
import { parseDoubaoExportJson, parseDoubaoSessionListJson } from "../../src/ui/sessions/doubao.js";
import { createSnapshotStore, DOUBAO_CLI_REFRESH_TTL_MS } from "../../src/ui/sessions/snapshot-store.js";
import { createAgentHub, normalizeEngineName, parseEngineSessionTarget } from "../../src/agents/hub.js";
import { matchDesktopWindow } from "../../src/agents/cua-push.js";
import { createDesktopIdeAdapter } from "../../src/agents/providers.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { getSqliteSync } from "../../src/ui/sessions/io-cache.js";

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-sess-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

test("Codex native titles refresh and attachment prompts produce useful titles", async (t) => {
  const home = await makeTempDir(t);
  const root = path.join(home, ".codex");
  const sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const dir = path.join(root, "sessions", "2026", "12", "19");
  await mkdir(dir, { recursive: true });
  const attachment = "[ATTACHED FILES]\nInspect or read the following attached files/images using read_file at their exact paths:\n- photo.webp (image/webp, 5 KB) [photo.webp]\n  C:\\uploads\\photo.webp\n\n";
  await writeFile(path.join(dir, `rollout-2026-12-19-${sid}.jsonl`), [
    JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: home } }),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: attachment + "Fix the title" } }),
  ].join("\n"));
  assert.equal(summarizeTitle(attachment + "Fix the title"), "Fix the title");
  assert.equal(summarizeTitle(attachment), "photo.webp");
  assert.equal(scanCodexSessions(home)[0].title, "Fix the title");
  const index = path.join(root, "session_index.jsonl");
  await writeFile(index, [JSON.stringify({ id: sid, thread_name: "Old title" }), JSON.stringify({ id: sid, thread_name: "Native title" })].join("\n"));
  const db = new (getSqliteSync().DatabaseSync)(path.join(root, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT, title TEXT, first_user_message TEXT, cwd TEXT, updated_at INTEGER, created_at INTEGER)");
  db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)").run(sid, "[ATTACHED FILES] Inspect or read...", attachment + "Fix the title", home, 1, 1);
  db.close();
  assert.equal(readCodexNativeTitles(home).get(sid), "Native title");
  assert.equal(readCodexSqliteThreads(home)[0].title, "Native title");
  assert.equal(scanCodexSessions(home)[0].title, "Native title");
  await appendFile(index, `\n${JSON.stringify({ id: sid, thread_name: "Renamed title" })}`);
  assert.equal(readCodexSqliteThreads(home)[0].title, "Renamed title");
  assert.equal(scanCodexSessions(home)[0].title, "Renamed title");
  assert.equal(loadCodexSessionDetail(home, sid, { title: "Old title" }).title, "Renamed title");
});

test("sessions.js export completeness contract", () => {
  const expectedExports = [
    "foldTimelineItems",
    "scanAntigravitySessions",
    "scanCodexSessions",
    "scanClaudeSessions",
    "scanCursorSessions",
    "loadCursorSessionDetail",
    "parseCursorDeepLink",
    "buildCursorDeepLink",
    "scanDshSessions",
    "scanOpenCodeSessions",
    "scanWorkBuddySessions",
    "scanGeminiSessions",
    "scanZCodeSessions",
    "scanSessionIdsByEngine",
    "createSessionController",
  ];
  for (const name of expectedExports) {
    assert.equal(typeof sessionsEntry[name], "function", `sessions.js must export function ${name}`);
  }
});

test("io-cache handles byte slicing, line streaming, windowed JSONL, XML stripping, title summarizing, and cache lifecycle", async (t) => {
  const dir = await makeTempDir(t);
  clearSummaryCache();

  // 1. readByteSlice + streamJsonLines + readJsonLinesWindow
  const jsonlPath = path.join(dir, "sample.jsonl");
  const lines = [];
  for (let i = 0; i < 40; i += 1) {
    lines.push(JSON.stringify({ idx: i, text: `line-${String(i).padStart(2, "0")}-${"x".repeat(40)}` }));
  }
  await writeFile(jsonlPath, lines.join("\r\n") + "\r\n", "utf8");

  const headSlice = readByteSlice(jsonlPath, 0, 32);
  assert.equal(headSlice.truncatedHead, false);
  assert.ok(headSlice.text.length === 32);
  const tailSlice = readByteSlice(jsonlPath, -48, 48);
  assert.equal(tailSlice.truncatedHead, true);
  assert.equal(readByteSlice(path.join(dir, "missing.jsonl"), 0, 10).size, 0);

  const streamed = [];
  streamJsonLines(jsonlPath, (l) => streamed.push(JSON.parse(l).idx), { chunkSize: 37, maxLineBytes: 512 });
  assert.equal(streamed.length, 40);
  assert.equal(streamed[0], 0);
  assert.equal(streamed[39], 39);

  // Oversized line is skipped cleanly
  const bigPath = path.join(dir, "big.jsonl");
  await writeFile(bigPath, `${JSON.stringify({ ok: 1 })}\n${"a".repeat(300)}\n${JSON.stringify({ ok: 2 })}\n`, "utf8");
  const filtered = [];
  streamJsonLines(bigPath, (l) => filtered.push(l), { chunkSize: 32, maxLineBytes: 100 });
  assert.equal(filtered.length, 2);

  const bufLines = [];
  streamBufferLines(Buffer.from("one\r\ntwo\n" + "z".repeat(200) + "\nthree", "utf8"), (l) => bufLines.push(l), { maxLineBytes: 50 });
  assert.deepEqual(bufLines, ["one", "two", "three"]);

  const smallWin = readJsonLinesWindow(jsonlPath, { headBytes: 10000, tailBytes: 10000 });
  assert.equal(smallWin.headLines.length, 40);
  assert.equal(smallWin.tailLines.length, 40);

  const splitWin = readJsonLinesWindow(jsonlPath, { headBytes: 150, tailBytes: 150 });
  assert.ok(splitWin.headLines.length >= 1 && splitWin.headLines.length < 40);
  assert.ok(splitWin.tailLines.length >= 1 && splitWin.tailLines.length < 40);

  // 2. stripInjectedXml, summarizeTitle, extractContentText, foldTimelineItems, normalizeToolStep, cleanToolOutput
  const rawXml = `<system-reminder>hidden</system-reminder><USER_REQUEST>## Fix   auth\nbug</USER_REQUEST>`;
  assert.equal(stripInjectedXml(rawXml), "## Fix   auth\nbug");
  assert.equal(summarizeTitle("[Task 123] ## Build   long " + "x".repeat(80)), "Build long " + "x".repeat(43) + "...");
  assert.equal(summarizeTitle("<system-reminder>only</system-reminder>", "Fallback"), "Fallback");

  assert.equal(extractContentText("plain"), "plain");
  assert.equal(
    extractContentText(["a", { type: "input_text", text: "b" }, { type: "output_text", text: "c" }, { type: "image" }]),
    "a\nb\nc"
  );
  assert.equal(extractContentText(null), "");

  assert.equal(typeof cleanToolOutput("hello"), "string");
  const step = normalizeToolStep({ id: "s1", name: "read_file", arguments: { Path: "/tmp/a.js" } }, "/tmp");
  assert.equal(step.id, "s1");

  const folded = foldTimelineItems([
    { kind: "user", text: "Hi" },
    { kind: "thinking", text: "hmm" },
    { kind: "assistant", text: "Answer" },
  ]);
  assert.ok(Array.isArray(folded) && folded.length >= 2);

  // 3. withSummaryCache hit / mtime invalidation / needFull bypass / running->ready aging
  let computeCount = 0;
  const oldMtime = Date.now() - ACTIVE_MTIME_WINDOW_MS - 5000;
  const first = withSummaryCache("k1", oldMtime, false, () => {
    computeCount += 1;
    return { id: "s1", status: "running" };
  });
  assert.equal(first.status, "running");
  const second = withSummaryCache("k1", oldMtime, false, () => {
    computeCount += 1;
    return { id: "s1", status: "running" };
  });
  assert.equal(computeCount, 1);
  assert.equal(second.status, "ready");

  const third = withSummaryCache("k1", oldMtime + 10, false, () => {
    computeCount += 1;
    return { id: "s1", status: "ready" };
  });
  assert.equal(computeCount, 2);
  assert.equal(third.status, "ready");

  const fullRes = withSummaryCache("k1", oldMtime + 10, true, () => {
    computeCount += 1;
    return { id: "s1", status: "ready", timeline: [1] };
  });
  assert.equal(computeCount, 3);
  assert.deepEqual(fullRes.timeline, [1]);

  // 4. sliceTurnsPageInMemory
  const turns = Array.from({ length: 10 }, (_, idx) => ({ id: `t-${idx + 1}`, seq: idx + 1 }));
  const page1 = sliceTurnsPageInMemory(turns, { limit: 4 });
  assert.equal(page1.timeline.length, 4);
  assert.equal(page1.oldestSeq, 7);
  assert.equal(page1.newestSeq, 10);
  assert.equal(page1.hasOlder, true);
  assert.equal(page1.olderCount, 6);

  const page2 = sliceTurnsPageInMemory(turns, { before: 7, limit: 4 });
  assert.equal(page2.oldestSeq, 3);
  assert.equal(page2.newestSeq, 6);
  assert.equal(page2.olderCount, 2);
});

test("engine session scanners and detail loaders parse synthetic fixtures end-to-end", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t);
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

  // 1. Antigravity
  const agId = "9dc3b77d-89c9-432b-8cf0-14ae58a7c1bb";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agId, ".system_generated", "logs");
  await mkdir(agLogs, { recursive: true });
  await writeFile(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ source: "USER", content: "Fix login", created_at: "2026-12-11T01:00:00Z" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        thought: "Checking files",
        content: "Reading auth",
        tool_calls: [{ id: "tc1", name: "read_file", args: { Path: "auth.js" } }],
        created_at: "2026-12-11T01:00:01Z",
      }),
      JSON.stringify({ type: "TOOL_RESPONSE", tool_call_id: "tc1", content: "ok" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Fixed!", tool_calls: [] }),
    ].join("\n") + "\n",
    "utf8"
  );
  const agList = scanAntigravitySessions(home);
  assert.equal(agList.length, 1);
  assert.equal(agList[0].title, "Fix login");
  const agDetail = loadAntigravitySessionDetail(home, agId);
  assert.ok(Array.isArray(agDetail.timeline) && agDetail.timeline.length >= 2);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("antigravity", home).length, 1);

  // 2. Codex
  const codexSid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "11");
  await mkdir(codexDir, { recursive: true });
  await writeFile(
    path.join(codexDir, `rollout-2026-12-11-${codexSid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", payload: { id: codexSid, cwd: path.join(home, "repoA") } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5-codex" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Optimize query" } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c1", name: "read_file", arguments: '{"path":"db.js"}' } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "contents" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "Done optimizing" } }),
    ].join("\n") + "\n",
    "utf8"
  );
  const codexList = scanCodexSessions(home);
  assert.equal(codexList.length, 1);
  assert.equal(codexList[0].title, "Optimize query");
  const codexDetail = loadCodexSessionDetail(home, codexSid, codexList[0]);
  assert.ok(Array.isArray(codexDetail.timeline) && codexDetail.timeline.length >= 1);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("codex", home).length, 1);

  // 3. Claude
  const claudeDir = path.join(home, ".claude", "projects", "projA");
  await mkdir(claudeDir, { recursive: true });
  await writeFile(
    path.join(claudeDir, "cl-sess-1.jsonl"),
    [
      JSON.stringify({ type: "custom-title", customTitle: "Claude Refactor", cwd: path.join(home, "repoA") }),
      JSON.stringify({ type: "user", message: { content: "Start" } }),
      JSON.stringify({
        type: "assistant",
        message: {
          model: "claude-sonnet",
          usage: { input_tokens: 100, output_tokens: 20 },
          content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }, { type: "text", text: "All good" }],
        },
      }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "file.js" }] } }),
    ].join("\n") + "\n",
    "utf8"
  );
  const claudeList = scanClaudeSessions(home);
  assert.equal(claudeList.length, 1);
  assert.equal(claudeList[0].title, "Claude Refactor");
  const claudeDetail = loadClaudeSessionDetail(home, "cl-sess-1", claudeList[0]);
  assert.ok(claudeDetail.timeline.length >= 2);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("claude", home).length, 1);

  // 4. OpenCode
  const ocRoot = path.join(home, ".local", "share", "opencode", "storage");
  await mkdir(path.join(ocRoot, "session", "proj1"), { recursive: true });
  await mkdir(path.join(ocRoot, "message", "oc-1"), { recursive: true });
  await mkdir(path.join(ocRoot, "part", "msg-1"), { recursive: true });
  await writeFile(
    path.join(ocRoot, "session", "proj1", "oc-1.json"),
    JSON.stringify({ id: "oc-1", title: "OpenCode Task", directory: path.join(home, "repoA"), time: { updated: Date.now() } }),
    "utf8"
  );
  await writeFile(path.join(ocRoot, "message", "oc-1", "msg-1.json"), JSON.stringify({ id: "msg-1", role: "user", time: { created: Date.now() } }), "utf8");
  await writeFile(path.join(ocRoot, "part", "msg-1", "p1.json"), JSON.stringify({ id: "p1", type: "text", text: "Hello OpenCode" }), "utf8");
  const ocList = scanOpenCodeSessions(home);
  assert.equal(ocList.length, 1);
  const ocDetail = loadOpenCodeSessionDetail(home, "oc-1", ocList[0]);
  assert.equal(ocDetail.timeline.length, 1);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("opencode", home).length, 1);

  // 5. Gemini
  const gemChats = path.join(home, ".gemini", "tmp", "hash1", "chats");
  await mkdir(gemChats, { recursive: true });
  await writeFile(path.join(home, ".gemini", "tmp", "hash1", ".project_root"), path.join(home, "repoA"), "utf8");
  await writeFile(
    path.join(gemChats, "gem-1.json"),
    JSON.stringify({ sessionId: "gem-1", messages: [{ role: "user", content: "Explain bug" }, { role: "model", content: "Fixed" }] }),
    "utf8"
  );
  const gemList = scanGeminiSessions(home);
  assert.equal(gemList.length, 1);
  const gemDetail = loadGeminiSessionDetail(home, "gem-1", gemList[0]);
  assert.equal(gemDetail.timeline.length, 2);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("gemini", home).length, 1);

  // 6. WorkBuddy
  await mkdir(path.join(home, ".workbuddy"), { recursive: true });
  const wbDb = new DatabaseSync(path.join(home, ".workbuddy", "workbuddy.db"));
  wbDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, custom_title TEXT, status TEXT, updated_at INTEGER, created_at INTEGER, deleted_at INTEGER)");
  wbDb.prepare("INSERT INTO sessions VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)").run("wb-1", path.join(home, "repoA"), "WB Task", "completed", Date.now(), Date.now());
  wbDb.close();
  assert.equal(scanWorkBuddySessions(home).length, 1);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("workbuddy", home).length, 1);

  // 7. ZCode
  await mkdir(path.join(home, ".zcode", "cli", "db"), { recursive: true });
  const zcDb = new DatabaseSync(path.join(home, ".zcode", "cli", "db", "db.sqlite"));
  zcDb.exec("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_deleted INTEGER, time_archived INTEGER, last_outcome TEXT)");
  zcDb.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data TEXT)");
  zcDb.exec("CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, sequence INTEGER, data TEXT)");
  zcDb.prepare("INSERT INTO session VALUES ('zc-1', NULL, ?, 'ZCode Title', ?, ?, NULL, NULL, 'done')").run(path.join(home, "repoA"), Date.now(), Date.now());
  zcDb.prepare("INSERT INTO message VALUES ('m1', 'zc-1', 1, ?)").run(JSON.stringify({ role: "user", time: { created: Date.now() } }));
  zcDb.prepare("INSERT INTO part VALUES ('p1', 'zc-1', 'm1', 1, ?)").run(JSON.stringify({ type: "text", text: "ZCode question" }));
  zcDb.close();
  assert.equal(scanZCodeSessions(home, "", { inboxRoot: "" }).length, 1);
  const zcDetail = loadZCodeSessionDetail(home, "zc-1", null, { inboxRoot: "" });
  assert.equal(zcDetail.timeline.length, 1);
  assert.equal(sessionsEntry.scanSessionIdsByEngine("zcode", home).length, 1);

  // 8. DSH (when zstd compression is supported by Node 24)
  if (typeof zlib.zstdCompressSync === "function") {
    const dshDir = path.join(home, ".dsh", "sessions", "ws1", "session-dsh1");
    await mkdir(dshDir, { recursive: true });
    const zstdPayload = [
      JSON.stringify({ type: "session", cwd: path.join(home, "repoA"), time: Date.now() }),
      JSON.stringify({ type: "user/message", data: { content: "Check DSH" }, time: Date.now() }),
      JSON.stringify({ type: "assistant/message", data: { message: { content: [{ type: "text", text: "DSH answer" }] } }, time: Date.now() }),
    ].join("\n") + "\n";
    await writeFile(path.join(dshDir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(zstdPayload, "utf8")));
    const dshList = scanDshSessions(home);
    assert.equal(dshList.length, 1);
    const dshDetail = loadDshSessionDetail(home, "session-dsh1", dshList[0]);
    assert.equal(dshDetail.timeline.length, 2);
    assert.equal(sessionsEntry.scanSessionIdsByEngine("dsh", home).length, 1);
  }
});

test("createSessionController lists sessions, loads details with version caching, queues follow-ups, and cleans up", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t);
  const repoDir = path.join(home, "workspace", "demo");
  await mkdir(repoDir, { recursive: true });

  const gemChats = path.join(home, ".gemini", "tmp", "h1", "chats");
  await mkdir(gemChats, { recursive: true });
  await writeFile(path.join(home, ".gemini", "tmp", "h1", ".project_root"), repoDir, "utf8");
  await writeFile(
    path.join(gemChats, "g1.json"),
    JSON.stringify({ sessionId: "g1", messages: [{ role: "user", content: "Hello" }, { role: "model", content: "World" }] }),
    "utf8"
  );

  const taskMap = new Map();
  let pushedOptions = null;
  const agentHub = {
    events: new EventEmitter(),
    providers: new Map([
      [
        "gemini",
        {
          probe: () => ({ engine: "gemini", available: true, supportsPush: true, foregroundPush: false, queueSupported: false }),
          pushMessage: async () => ({ delivered: true, transport: "gemini_cli" }),
        },
      ],
    ]),
    probeEngines: () => [{ engine: "gemini", installed: true, available: true, supportsPush: true, foregroundPush: false, queueSupported: false }],
    pushTask: async (_provider, _task, options) => { pushedOptions = options; return { delivered: true, transport: "gemini_cli" }; },
    store: {
      baseDir: path.join(home, ".local-mcp"),
      listTasks: () => Array.from(taskMap.values()),
      listRegistered: () => [],
      getTask: (id) => taskMap.get(id) || null,
      createTask: (tInit) => {
        const task = { taskId: "task-1", status: "working", ...tInit };
        taskMap.set(task.taskId, task);
        return task;
      },
      updateTask: (id, patch) => {
        const cur = taskMap.get(id) || { taskId: id };
        taskMap.set(id, { ...cur, ...patch });
      },
      readTaskOutput: () => ({ text: "" }),
    },
  };
  const config = {
    state: { allowAgents: true, allowedRoots: [repoDir], cwd: repoDir, disabledSessionEngines: [] },
    resolveAllowedPath: async (p) => p,
  };

  const controller = sessionsEntry.createSessionController({
    config,
    agentHub,
    homeDir: home,
    dbPath: path.join(home, ".local-mcp", "ui-cache.sqlite"),
  });
  t.after(() => controller.close());

  const listed = controller.listSessions({ force: true });
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].id, "gemini:g1");

  const detail1 = controller.getSessionDetail("gemini:g1");
  assert.equal(detail1.unchanged, false);
  assert.equal(detail1.session.timeline.length, 2);
  const detail2 = controller.getSessionDetail("gemini:g1", { version: detail1.session.version });
  assert.equal(detail2.unchanged, true);

  const queued = await controller.sendToSession({ id: "gemini:g1", prompt: "Follow up", forceQueue: true });
  assert.equal(queued.queued, true);
  assert.equal(queued.queuedCount, 1);
  assert.deepEqual(controller.clearQueue("gemini:g1"), { ok: true });
  const sent = await controller.sendToSession({ id: "gemini:g1", prompt: "Resume", model: "model-test", effort: "high", mode: "auto_edit", noQueueFallback: true });
  assert.equal(sent.ok, true);
  assert.equal(pushedOptions.model, "model-test");
  assert.equal(pushedOptions.effort, "high");
  assert.equal(pushedOptions.mode, "auto_edit");
});

test("controller.stopSession falls back to session-level provider.cancel without activeTaskId and enables canStop for running Antigravity/DSH sessions", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t);
  const repoDir = path.join(home, "workspace", "demo");
  await mkdir(repoDir, { recursive: true });

  // Running Antigravity desktop session with no activeTaskId or pid
  const agSid = "22222222-3333-4444-8555-666666666666";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  await mkdir(agLogs, { recursive: true });
  await writeFile(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "Run live task" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        content: "Working...",
        tool_calls: [{ id: "t1", name: "run_command", args: { CommandLine: "npm test" } }],
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  // Running DSH desktop session with no activeTaskId or pid (if zstd supported)
  const hasZstd = typeof zlib.zstdCompressSync === "function";
  const dshSid = "session-dsh-live-1";
  if (hasZstd) {
    const dshDir = path.join(home, ".dsh", "sessions", "ws1", dshSid);
    await mkdir(dshDir, { recursive: true });
    const zstdPayload = [
      JSON.stringify({ type: "session", cwd: repoDir, time: Date.now() }),
      JSON.stringify({ type: "turn/start", time: Date.now() }),
      JSON.stringify({ type: "user/message", data: { content: "Live DSH" }, time: Date.now() }),
    ].join("\n") + "\n";
    await writeFile(path.join(dshDir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(zstdPayload, "utf8")));
  }

  const cancelCalls = [];
  const agentHub = {
    events: new EventEmitter(),
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({ engine: "antigravity", available: true, running: true, supportsPush: true, foregroundPush: true }),
          cancel: async (task, reason) => {
            cancelCalls.push({ engine: "antigravity", task, reason });
            return { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" };
          },
        },
      ],
      [
        "dsh",
        {
          probe: () => ({ engine: "dsh", available: true, running: true, supportsPush: true, foregroundPush: true, transport: "dsh_http" }),
          cancel: async (task, reason) => {
            cancelCalls.push({ engine: "dsh", task, reason });
            return { processKilled: false, remoteStopSupported: true, cancelled: true };
          },
        },
      ],
    ]),
    probeEngines: () => [
      { engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true },
      { engine: "dsh", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true, transport: "dsh_http" },
    ],
    store: {
      baseDir: path.join(home, ".local-mcp"),
      listTasks: () => [],
      listRegistered: () => [],
      getTask: () => null,
      readTaskOutput: () => ({ text: "" }),
    },
  };
  const config = {
    state: { allowAgents: true, allowedRoots: [repoDir], cwd: repoDir, disabledSessionEngines: [] },
    resolveAllowedPath: async (p) => p,
  };

  const controller = sessionsEntry.createSessionController({
    config,
    agentHub,
    homeDir: home,
    dbPath: "",
  });
  t.after(() => controller.close());

  const listed = controller.listSessions({ force: true });
  const agItem = listed.sessions.find((s) => s.id === `antigravity:${agSid}`);
  assert.ok(agItem, "Running Antigravity session should be listed");
  assert.equal(agItem.status, "running");
  assert.equal(agItem.canStop, true, "Running Antigravity session without activeTaskId must allow canStop");

  const agStopRes = await controller.stopSession({ id: `antigravity:${agSid}` });
  assert.equal(agStopRes.ok, true);
  assert.equal(agStopRes.stopped, true);
  assert.equal(agStopRes.transport, "connect_rpc");
  assert.equal(cancelCalls.length, 1);
  assert.equal(cancelCalls[0].task.sessionId, agSid);
  assert.equal(cancelCalls[0].task.engine, "antigravity");
  assert.equal(cancelCalls[0].reason, "Stopped from Web UI");

  if (hasZstd) {
    const dshItem = listed.sessions.find((s) => s.id === `dsh:${dshSid}`);
    assert.ok(dshItem, "Running DSH session should be listed");
    assert.equal(dshItem.status, "running");
    assert.equal(dshItem.canStop, true, "Running DSH session without activeTaskId must allow canStop");

    const dshStopRes = await controller.stopSession({ id: `dsh:${dshSid}` });
    assert.equal(dshStopRes.ok, true);
    assert.equal(dshStopRes.stopped, true);
    const dshCancel = cancelCalls.find((c) => c.engine === "dsh");
    assert.ok(dshCancel);
    assert.equal(dshCancel.task.sessionId, dshSid);
    assert.equal(dshCancel.task.transport, "dsh_http");
  }
});

test("parseAntigravityEntries distinguishes running USER_INPUT/tool_calls from terminal DONE", () => {
  const now = Date.now();
  const baseOpts = {
    id: "ag-test-1",
    logFile: "/tmp/transcript.jsonl",
    mtimeMs: now - 1000,
    size: 256,
    needFull: false,
  };

  // 1. Fresh USER_INPUT with status DONE must be running + canStop=true
  const userInputSummary = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Run check" })],
      tailLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Run check" })],
    },
    baseOpts
  );
  assert.equal(userInputSummary.status, "running");
  assert.equal(userInputSummary.canStop, true);
  assert.equal(userInputSummary._logTerminalDone, undefined);

  // 2. PLANNER_RESPONSE with tool_calls and status DONE must still be running + canStop=true
  const plannerWithTools = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Inspect" })],
      tailLines: [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Running tool",
          tool_calls: [{ id: "tc-1", name: "run_command", args: { CommandLine: "npm test" } }],
        }),
      ],
    },
    baseOpts
  );
  assert.equal(plannerWithTools.status, "running");
  assert.equal(plannerWithTools.canStop, true);
  assert.equal(plannerWithTools._logTerminalDone, undefined);

  // 3. Tool step in RUNNING/PENDING keeps status running + canStop=true even on PLANNER_RESPONSE DONE
  const runningToolStep = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Wait" })],
      tailLines: [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Running",
          tool_calls: [{ id: "tc-pending", name: "read_file", status: "RUNNING" }],
        }),
      ],
    },
    baseOpts
  );
  assert.equal(runningToolStep.status, "running");
  assert.equal(runningToolStep.canStop, true);

  // 4. Terminal PLANNER_RESPONSE without tool_calls and status DONE -> ready + canStop=false
  const terminalPlanner = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Done?" })],
      tailLines: [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "All finished.",
          tool_calls: [],
        }),
      ],
    },
    baseOpts
  );
  assert.equal(terminalPlanner.status, "ready");
  assert.equal(terminalPlanner.canStop, false);
  assert.equal(terminalPlanner._logTerminalDone, true);

  // 5. TASK_COMPLETE -> ready + canStop=false
  const taskComplete = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Complete?" })],
      tailLines: [JSON.stringify({ type: "TASK_COMPLETE", status: "DONE", content: "Finished" })],
    },
    baseOpts
  );
  assert.equal(taskComplete.status, "ready");
  assert.equal(taskComplete.canStop, false);
  assert.equal(taskComplete._logTerminalDone, true);
});

test("resolveSessionTaskCalibration ignores stale _logTerminalDone until disk mtime advances past baselineMtimeMs", () => {
  const nowMs = Date.now();
  const reconcileCalls = [];
  const scheduleReconcile = (task, opts) => reconcileCalls.push({ taskId: task.taskId, opts });
  const mockHub = { acpManager: null };
  const probe = { engine: "antigravity", available: true, desktopRunning: true };

  // Newly dispatched task at baselineMtimeMs=10_000 while existing still has previous turn _logTerminalDone=true
  const authTask = {
    taskId: "t-follow-1",
    engine: "antigravity",
    sessionId: "ag-1",
    status: "working",
    createdAt: new Date(nowMs - 500).toISOString(),
    lastUpdatedAt: new Date(nowMs - 500).toISOString(),
    dispatchedAtMs: nowMs - 500,
    baselineMtimeMs: 10_000,
    remoteStopSupported: true,
  };

  const staleCalibration = resolveSessionTaskCalibration(
    mockHub,
    scheduleReconcile,
    [authTask],
    probe,
    { status: "ready", _logTerminalDone: true, sourceMtimeMs: 10_000, canStop: false },
    nowMs
  );
  assert.equal(staleCalibration.effStatus, "running");
  assert.equal(staleCalibration.canStop, true);
  assert.equal(reconcileCalls.some((c) => c.opts?.markDone), false);

  // Once disk log advances strictly past baselineMtimeMs with _logTerminalDone and ready -> completedOnDisk
  const doneCalibration = resolveSessionTaskCalibration(
    mockHub,
    scheduleReconcile,
    [authTask],
    probe,
    { status: "ready", _logTerminalDone: true, sourceMtimeMs: 11_500, canStop: false, preview: "Done!" },
    nowMs
  );
  assert.equal(doneCalibration.effStatus, "ready");
  assert.equal(doneCalibration.canStop, false);
  assert.equal(reconcileCalls.some((c) => c.opts?.markDone === true), true);
});

test("Antigravity waiting ask_question parses stringified questions JSON, sets canStop=true, and preserves state through SQLite controller", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t);
  const agId = "bbbbbbbb-1111-4222-8333-cccccccccccc";
  const repoDir = path.join(home, "workspace", "demo");
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agId, ".system_generated", "logs");
  await mkdir(repoDir, { recursive: true });
  await mkdir(agLogs, { recursive: true });

  const questionsPayload = [
    {
      header: "架构选型",
      is_multi_select: false,
      question: "桌面端 UI 与执行引擎采用哪种方案？",
      options: [
        "(Recommended) 自绘同构 React UI + 轻量 Host",
        { label: "复用官方界面", description: "受限于原生 DOM 结构" },
      ],
    },
  ];

  const transcriptPath = path.join(agLogs, "transcript.jsonl");
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", content: "对齐技术方案", created_at: "2026-12-11T12:00:00Z" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "",
        tool_calls: [
          {
            id: "tc_ask_1",
            name: "ask_question",
            args: { questions: JSON.stringify(questionsPayload) },
          },
        ],
        created_at: "2026-12-11T12:00:02Z",
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  // 1. Direct parser verification (both tail summary and full detail)
  const scanned = scanAntigravitySessions(home);
  assert.equal(scanned.length, 1);
  assert.equal(scanned[0].status, "waiting");
  assert.equal(scanned[0].canStop, true);
  assert.equal(scanned[0].canReply, true);
  assert.equal(scanned[0].pendingQuestion?.questions?.length, 1);
  assert.equal(scanned[0].pendingQuestion.questions[0].question, "桌面端 UI 与执行引擎采用哪种方案？");
  assert.equal(scanned[0].pendingQuestion.questions[0].options.length, 2);

  const detail = loadAntigravitySessionDetail(home, agId);
  assert.equal(detail.status, "waiting");
  assert.equal(detail.canStop, true);
  assert.equal(detail.pendingQuestion?.questions?.[0]?.header, "架构选型");
  const pg = detail.timeline.find((it) => it.kind === "process_group");
  assert.ok(pg);
  const askStep = pg.steps.find((s) => s.variant === "ask");
  assert.ok(askStep);
  assert.equal(askStep.summary.includes("[架构选型] 桌面端 UI 与执行引擎采用哪种方案？"), true);
  assert.equal(askStep.summary.includes('\\"question\\"'), false, "process_group ask summary must not show raw escaped JSON");

  // 2. CORTEX_STEP_TYPE_ASK_QUESTION entry format also parses cleanly
  const directStepParsed = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ type: "USER_INPUT", source: "USER", content: "Confirm" })],
      tailLines: [
        JSON.stringify({
          type: "CORTEX_STEP_TYPE_ASK_QUESTION",
          id: "step_ask_9",
          args: { questions: JSON.stringify([{ question: "继续部署吗？", is_multi_select: true, options: ["A", "B"] }]) },
        }),
      ],
    },
    { id: agId, logFile: transcriptPath, mtimeMs: Date.now(), needFull: true }
  );
  assert.equal(directStepParsed.status, "waiting");
  assert.equal(directStepParsed.canStop, true);
  assert.equal(directStepParsed.pendingQuestion?.questions?.[0]?.multiSelect, true);
  assert.deepEqual(
    directStepParsed.pendingQuestion?.questions?.[0]?.options.map((o) => o.label),
    ["A", "B"]
  );

  // 3. resolveSessionTaskCalibration keeps canStop=true for waiting Antigravity task
  const cal = resolveSessionTaskCalibration(
    { acpManager: null },
    () => {},
    [
      {
        taskId: "t-wait-1",
        engine: "antigravity",
        sessionId: agId,
        status: "input_required",
        createdAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
        remoteStopSupported: true,
      },
    ],
    { engine: "antigravity", available: true, desktopRunning: true },
    { status: "waiting", canStop: true },
    Date.now()
  );
  assert.equal(cal.effStatus, "waiting");
  assert.equal(cal.canStop, true);

  // 4. Full sessionController + SQLite ui-cache preserves pendingQuestion & canStop=true across cold and cached reads, and clears after reply
  const cancelCalls = [];
  const agentHub = {
    events: new EventEmitter(),
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }),
          cancel: async (task, reason) => {
            cancelCalls.push({ task, reason });
            return { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" };
          },
        },
      ],
    ]),
    probeEngines: () => [{ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }],
    store: {
      baseDir: path.join(home, ".local-mcp"),
      listTasks: () => [],
      listRegistered: () => [],
      getTask: () => null,
      readTaskOutput: () => ({ text: "" }),
    },
  };
  const config = {
    state: { allowAgents: true, allowedRoots: [repoDir], cwd: repoDir, disabledSessionEngines: [] },
    resolveAllowedPath: async (p) => p,
  };
  const controller = sessionsEntry.createSessionController({
    config,
    agentHub,
    homeDir: home,
    dbPath: path.join(home, ".local-mcp", "ui-cache.sqlite"),
  });
  t.after(() => controller.close());

  const listed = controller.listSessions({ force: true });
  assert.equal(listed.sessions[0].status, "waiting");
  assert.equal(listed.sessions[0].canStop, true);
  assert.equal(listed.sessions[0].pendingQuestion?.questions?.length, 1);

  const firstDetail = controller.getSessionDetail(`antigravity:${agId}`);
  assert.equal(firstDetail.session.status, "waiting");
  assert.equal(firstDetail.session.canStop, true);
  assert.equal(firstDetail.session.pendingQuestion?.questions?.[0]?.question, "桌面端 UI 与执行引擎采用哪种方案？");

  // Second read hits SQLite turn cache -> must keep canStop=true and pendingQuestion
  const cachedDetail = controller.getSessionDetail(`antigravity:${agId}`);
  assert.equal(cachedDetail.session.status, "waiting");
  assert.equal(cachedDetail.session.canStop, true);
  assert.equal(cachedDetail.session.pendingQuestion?.questions?.[0]?.question, "桌面端 UI 与执行引擎采用哪种方案？");

  // Stop while waiting calls provider.cancel cleanly
  const stopRes = await controller.stopSession({ id: `antigravity:${agId}` });
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.stopped, true);
  assert.equal(cancelCalls.length, 1);

  // Answered transcript clears pendingQuestion and sets canStop=false
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", content: "对齐技术方案" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "",
        tool_calls: [{ id: "tc_ask_1", name: "ask_question", args: { questions: JSON.stringify(questionsPayload) } }],
      }),
      JSON.stringify({ source: "USER", type: "USER_INPUT", content: "选第一个方案" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "好的，已确认方案。", tool_calls: [] }),
    ].join("\n") + "\n",
    "utf8"
  );
  clearSummaryCache();
  const answeredList = controller.listSessions({ force: true });
  assert.equal(answeredList.sessions[0].status, "ready");
  assert.equal(answeredList.sessions[0].canStop, false);
  assert.equal(answeredList.sessions[0].pendingQuestion, null);
});

test("large JSONL (>2MB) tail fast-path, byte-offset incremental append, and before>0 full-history pagination", async (t) => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const { createRuntimeConfig } = await import("../../src/core/config.js");
  const { clearTailHotCache, TAIL_SEQ_BASE } = await import("../../src/ui/sessions/io-cache.js");
  clearSummaryCache();
  clearTailHotCache();

  const home = await realpath(await makeTempDir(t));
  const repoA = path.join(home, "workspace", "tail-repo");
  await mkdir(repoA, { recursive: true });

  // 1. > 2.2 MB Antigravity transcript + conversation_summaries.db workspace binding
  const agSid = "44445555-6666-4777-8888-999900001111";
  const agLog = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(agLog), { recursive: true });
  const sumDb = new DatabaseSync(path.join(home, ".gemini", "antigravity", "conversation_summaries.db"));
  sumDb.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, last_modified_time TEXT);");
  sumDb
    .prepare("INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris, last_modified_time) VALUES (?, ?, ?)")
    .run(agSid, JSON.stringify([`file:///${repoA.replaceAll("\\", "/").replace(/^\/+/, "")}`]), new Date().toISOString());
  sumDb.close();

  const bigPad = "X".repeat(3200);
  const agLines = [];
  const totalAgPairs = 340;
  for (let i = 1; i <= totalAgPairs; i += 1) {
    const tUser = new Date(Date.now() - (totalAgPairs * 2 - i * 2 + 20) * 1000).toISOString();
    const tDone = new Date(Date.now() - (totalAgPairs * 2 - i * 2 + 19) * 1000).toISOString();
    agLines.push(
      JSON.stringify({
        source: "USER",
        type: "USER_INPUT",
        content: i === 1 ? "Head title preserved on tail read" : `Turn ${i} user prompt`,
        created_at: tUser,
      })
    );
    agLines.push(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-3.5-pro",
        content: `Checking ${i}`,
        tool_calls: [{ id: `ag_tc_${i}`, name: "read_file", args: { Path: path.join(repoA, "app.js") }, status: "DONE" }],
        created_at: tDone,
      })
    );
    agLines.push(JSON.stringify({ type: "TOOL_RESPONSE", tool_call_id: `ag_tc_${i}`, content: `file body ${i} ${bigPad}` }));
    agLines.push(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-3.5-pro",
        input_tokens: 12000 + i,
        output_tokens: 300,
        content: `Turn ${i} answer\n${bigPad}`,
        tool_calls: [],
        created_at: tDone,
      })
    );
  }
  await writeFile(agLog, agLines.join("\n") + "\n", "utf8");

  // 2. > 2.2 MB Codex rollout
  const cxSid = "55556666-7777-4888-9999-000011112222";
  const cxFile = path.join(home, ".codex", "sessions", "2026", "12", "11", `rollout-2026-12-11-${cxSid}.jsonl`);
  await mkdir(path.dirname(cxFile), { recursive: true });
  const cxLines = [
    JSON.stringify({ type: "session_meta", payload: { id: cxSid, cwd: repoA } }),
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.3-codex" } }),
  ];
  const totalCxPairs = 340;
  for (let i = 1; i <= totalCxPairs; i += 1) {
    cxLines.push(
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: i === 1 ? "Codex head title preserved" : `Codex turn ${i}` }] },
      })
    );
    cxLines.push(
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call", call_id: `cx_c_${i}`, name: "run_shell", arguments: '{"command":"echo ok"}' },
      })
    );
    cxLines.push(
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call_output", call_id: `cx_c_${i}`, output: `out-${i}-${bigPad}` },
      })
    );
    cxLines.push(
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Codex answer ${i}\n${bigPad}` }] },
      })
    );
  }
  await writeFile(cxFile, cxLines.join("\n") + "\n", "utf8");

  const config = createRuntimeConfig({ cwd: repoA, env: { ALLOW_AGENTS: "1", LOCAL_CONTROL_ROOTS: home } });
  const agentHub = {
    events: new EventEmitter(),
    providers: new Map(),
    probeEngines: () => [
      { engine: "antigravity", installed: true, available: true, supportsPush: true },
      { engine: "codex", installed: true, available: true, cliInstalled: true, supportsPush: true },
    ],
    store: { baseDir: path.join(home, "hub"), listTasks: () => [], listRegistered: () => [], getTask: () => null },
  };
  const ctl = sessionsEntry.createSessionController({
    config,
    agentHub,
    homeDir: home,
    dbPath: path.join(home, ".local-mcp", "ui-cache.sqlite"),
  });
  t.after(() => ctl.close());

  ctl.listSessions({ force: true });
  clearTailHotCache();

  // Tail fast-path on AG > 2MB
  const agPage1 = ctl.getSessionDetail(`antigravity:${agSid}`);
  assert.equal(agPage1.unchanged, false);
  assert.equal(agPage1.session.timeline.length, 15, "Default detail page limit should be 15");
  assert.equal(agPage1.session.hasMore, true);
  assert.equal(agPage1.session.hasOlder, true);
  assert.equal(agPage1.session.partialTail, true);
  assert.equal(agPage1.session.title, "Head title preserved on tail read");
  assert.equal(agPage1.session.cwd, repoA);
  assert.ok(agPage1.session.oldestSeq >= TAIL_SEQ_BASE);
  assert.match(agPage1.session.timeline[agPage1.session.timeline.length - 1].text, new RegExp(`Turn ${totalAgPairs} answer`));

  // Byte-offset incremental append (< 1ms path): append 1 new turn and verify seq stability + instant arrival
  const prevNewestSeq = agPage1.session.newestSeq;
  await appendFile(
    agLog,
    [
      JSON.stringify({ source: "USER", type: "USER_INPUT", content: "Incremental follow-up question", created_at: new Date().toISOString() }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Incremental follow-up answer", tool_calls: [], created_at: new Date().toISOString() }),
    ].join("\n") + "\n",
    "utf8"
  );
  const agInc = ctl.getSessionDetail(`antigravity:${agSid}`, { bypassTurnCache: true });
  assert.equal(agInc.session.timeline.length, 15);
  assert.equal(agInc.session.timeline[agInc.session.timeline.length - 2].text, "Incremental follow-up question");
  assert.equal(agInc.session.timeline[agInc.session.timeline.length - 1].text, "Incremental follow-up answer");
  assert.ok(agInc.session.newestSeq > prevNewestSeq, "Appended items must advance newestSeq monotonically");

  // Explicit upward pagination (before > 0) triggers full parse & joins seamlessly with tail page
  const agPage2 = ctl.getSessionDetail(`antigravity:${agSid}`, { before: agInc.session.oldestSeq, limit: 15 });
  assert.equal(agPage2.session.partialTail, undefined);
  assert.equal(agPage2.session.timeline.length, 15);
  assert.equal(agPage2.session.hasMore, true);
  assert.ok(agPage2.session.newestSeq < agPage2.session.totalTurns);
  const page2LastText = agPage2.session.timeline[agPage2.session.timeline.length - 1].text || "";
  const incFirstText = agInc.session.timeline[0].text || "";
  assert.notEqual(page2LastText, incFirstText, "before > 0 page must precede tail page without duplicate");

  // Tail fast-path on Codex > 2MB
  const cxPage1 = ctl.getSessionDetail(`codex:${cxSid}`);
  assert.equal(cxPage1.session.timeline.length, 15);
  assert.equal(cxPage1.session.hasMore, true);
  assert.equal(cxPage1.session.partialTail, true);
  assert.equal(cxPage1.session.title, "Codex head title preserved");
  assert.equal(cxPage1.session.cwd, repoA);
  assert.match(cxPage1.session.timeline[cxPage1.session.timeline.length - 1].text, new RegExp(`Codex answer ${totalCxPairs}`));

  const cxPage2 = ctl.getSessionDetail(`codex:${cxSid}`, { before: cxPage1.session.oldestSeq, limit: 15 });
  assert.equal(cxPage2.session.timeline.length, 15);
  assert.equal(cxPage2.session.totalTurns, totalCxPairs * 3);
  assert.equal(cxPage2.session.newestSeq, totalCxPairs * 3 - 15);
});

test("HTTP /api/ui/sessions and ?detail=... compress payloads > 2048 bytes with gzip and Vary: Accept-Encoding", async (t) => {
  const { createAgentHub } = await import("../../src/agents/hub.js");
  const { createAuditLogger } = await import("../../src/core/audit.js");
  const { createAuthService } = await import("../../src/core/auth.js");
  const { createRuntimeConfig } = await import("../../src/core/config.js");
  const { createUiRouter } = await import("../../src/ui/api.js");
  const { clearTailHotCache } = await import("../../src/ui/sessions/io-cache.js");
  clearSummaryCache();
  clearTailHotCache();

  const home = await makeTempDir(t);
  const repo = path.join(home, "repo");
  await mkdir(repo, { recursive: true });
  const codexSid = "66667777-8888-4999-8000-111122223333";
  const codexFile = path.join(home, ".codex", "sessions", "2026", "12", "11", `rollout-2026-12-11-${codexSid}.jsonl`);
  await mkdir(path.dirname(codexFile), { recursive: true });
  const lines = [JSON.stringify({ type: "session_meta", payload: { id: codexSid, cwd: repo } })];
  for (let i = 1; i <= 20; i += 1) {
    lines.push(JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `Prompt ${i}` }] } }));
    lines.push(JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Reply ${i}: ${"gzip-payload-".repeat(40)}` }] } }));
  }
  await writeFile(codexFile, lines.join("\n") + "\n", "utf8");
  const extraSessions = Array.from({ length: 24 }, (_, idx) => {
    const sid = `77778888-0000-4000-8000-${String(idx).padStart(12, "0")}`;
    return writeFile(
      path.join(home, ".codex", "sessions", "2026", "12", "11", `rollout-2026-12-11-${sid}.jsonl`),
      JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: repo } }) +
        "\n" +
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: `Session list item ${idx} ${"details-".repeat(12)}` } }) +
        "\n",
      "utf8"
    );
  });
  await Promise.all(extraSessions);

  const config = createRuntimeConfig({
    cwd: repo,
    env: { SECRET_KEY: "gzip-test-secret", CONNECTION_MODE: "local", LOCAL_CONTROL_ROOTS: home, ALLOW_AGENTS: "1" },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c) => c || repo,
    audit: async () => {},
    providers: new Map(),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    void router.handle(req, res, new URL(req.url || "/", "http://127.0.0.1"));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(() => r()));
  });

  const port = srv.address().port;
  const rawGet = (reqPath, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET", headers }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });

  // 1. Detail > 2048 bytes with Accept-Encoding: gzip -> compressed
  const gzDetail = await rawGet(`/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}`, {
    "Accept-Encoding": "gzip, deflate",
  });
  assert.equal(gzDetail.status, 200);
  assert.equal(gzDetail.headers["content-encoding"], "gzip");
  assert.match(String(gzDetail.headers["vary"] || ""), /Accept-Encoding/i);
  const parsedDetail = JSON.parse(zlib.gunzipSync(gzDetail.body).toString("utf8"));
  assert.equal(parsedDetail.ok, true);
  assert.equal(parsedDetail.session.timeline.length, 15);
  assert.ok(gzDetail.body.length < 2500, `Expected high gzip compression ratio, got ${gzDetail.body.length} bytes`);

  // 2. Detail without Accept-Encoding -> uncompressed JSON
  const plainDetail = await rawGet(`/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}`, {
    "Accept-Encoding": "identity",
  });
  assert.equal(plainDetail.status, 200);
  assert.equal(plainDetail.headers["content-encoding"], undefined);
  assert.ok(plainDetail.body.length > gzDetail.body.length * 3);

  // 3. List endpoint (> 2048 bytes when populated) with gzip
  const gzList = await rawGet("/api/ui/sessions?view=recent&limit=30", { "Accept-Encoding": "gzip" });
  assert.equal(gzList.status, 200);
  assert.equal(gzList.headers["content-encoding"], "gzip");
  assert.match(String(gzList.headers["vary"] || ""), /Accept-Encoding/i);
  const parsedList = JSON.parse(zlib.gunzipSync(gzList.body).toString("utf8"));
  assert.equal(parsedList.ok, true);
  assert.ok(parsedList.sessions.length >= 20);

  // 4. Small payload <= 2048 bytes (/api/ui/session-check) is NOT gzipped
  const smallRes = await rawGet("/api/ui/session-check", { "Accept-Encoding": "gzip" });
  assert.equal(smallRes.status, 200);
  assert.equal(smallRes.headers["content-encoding"], undefined);

  // 5. ETag / If-None-Match 304 Not Modified & sinceFingerprint fast-path on detail and list endpoints
  const detailEtag = String(gzDetail.headers["etag"] || "");
  assert.ok(detailEtag.startsWith('"') && detailEtag.endsWith('"'), `Expected ETag on detail response, got ${detailEtag}`);
  const detail304 = await rawGet(`/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}`, {
    "If-None-Match": detailEtag,
  });
  assert.equal(detail304.status, 304);
  assert.equal(detail304.body.length, 0);
  assert.equal(detail304.headers["etag"], detailEtag);

  const detailSinceRes = await rawGet(
    `/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}&sinceFingerprint=${encodeURIComponent(
      parsedDetail.session.version
    )}`,
    { "Accept-Encoding": "identity" }
  );
  assert.equal(detailSinceRes.status, 200);
  const detailSinceJson = JSON.parse(detailSinceRes.body.toString("utf8"));
  assert.equal(detailSinceJson.ok, true);
  assert.equal(detailSinceJson.unchanged, true);

  const listEtag = String(gzList.headers["etag"] || "");
  assert.ok(listEtag.startsWith('"list-'), `Expected ETag on list response, got ${listEtag}`);
  const list304 = await rawGet("/api/ui/sessions?view=recent&limit=30", {
    "If-None-Match": listEtag,
  });
  assert.equal(list304.status, 304);
  assert.equal(list304.body.length, 0);
  assert.equal(list304.headers["etag"], listEtag);
});

test("scanAntigravitySessions caches dir log paths across warm scans and skips blocking live RPC on prefetch/inactive sessions", async (t) => {
  const { utimes } = await import("node:fs/promises");
  const { createAgentHub } = await import("../../src/agents/hub.js");
  const { createAuditLogger } = await import("../../src/core/audit.js");
  const { createAuthService } = await import("../../src/core/auth.js");
  const { createRuntimeConfig } = await import("../../src/core/config.js");
  const { createUiRouter } = await import("../../src/ui/api.js");
  const { scanAntigravitySessions } = await import("../../src/ui/sessions/antigravity.js");

  const home = await makeTempDir(t);
  const agSid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const logFile = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(logFile), { recursive: true });
  await writeFile(
    logFile,
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", content: "Old completed session" }),
      JSON.stringify({ type: "ASSISTANT_RESPONSE", content: "Done." }),
    ].join("\n") + "\n",
    "utf8"
  );
  const oldDate = new Date(Date.now() - 10 * 60 * 1000);
  await utimes(logFile, oldDate, oldDate);

  const first = scanAntigravitySessions(home, "");
  assert.equal(first.length, 1);
  assert.equal(first[0].id, `antigravity:${agSid}`);
  const second = scanAntigravitySessions(home, "");
  assert.equal(second.length, 1);
  assert.equal(second[0].sourceMtimeMs, first[0].sourceMtimeMs);

  let liveCalls = 0;
  const slowProvider = {
    engine: "antigravity",
    probe: () => ({ engine: "antigravity", available: true, binary: "antigravity", transport: "native" }),
    getLiveInteraction: () =>
      new Promise((resolve) => {
        liveCalls += 1;
        setTimeout(() => resolve({ waiting: false, running: false }), 400);
      }),
  };
  const config = createRuntimeConfig({
    cwd: home,
    env: { SECRET_KEY: "ag-fast-secret", CONNECTION_MODE: "local", LOCAL_CONTROL_ROOTS: home, ALLOW_AGENTS: "1" },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: home,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c) => c || home,
    audit: async () => {},
    providers: new Map([["antigravity", slowProvider]]),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    void router.handle(req, res, new URL(req.url || "/", "http://127.0.0.1"));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(() => r()));
  });

  const port = srv.address().port;
  const getJson = (reqPath) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET" }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      });
      req.on("error", reject);
      req.end();
    });

  // Prime snapshot so controller knows session is old & completed
  await getJson("/api/ui/sessions?view=recent&limit=10");

  // Inactive old Antigravity session detail should NOT block on slow 400ms getLiveInteraction
  const t0 = Date.now();
  const res = await getJson(`/api/ui/sessions?detail=${encodeURIComponent(`antigravity:${agSid}`)}`);
  const elapsed = Date.now() - t0;
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.ok(elapsed < 200, `Expected inactive antigravity detail < 200ms without RPC block, got ${elapsed}ms`);

  // Prefetch request must also return immediately without blocking on RPC
  const t1 = Date.now();
  const preRes = await getJson(`/api/ui/sessions?detail=${encodeURIComponent(`antigravity:${agSid}`)}&prefetch=1`);
  const preElapsed = Date.now() - t1;
  assert.equal(preRes.status, 200);
  assert.ok(preElapsed < 200, `Expected prefetch antigravity detail < 200ms, got ${preElapsed}ms`);
  assert.ok(liveCalls >= 1, "Background live interaction refresh should still be triggered asynchronously");
});

test("session-context-helpers persists reading anchors (LRU 30), restores viewport anchor without jumping, and isolates per-project workspace context", async () => {
  const {
    MAX_READING_ANCHORS,
    captureTimelineReadingAnchor,
    getReadingAnchor,
    getWorkspaceProjectContext,
    loadReadingAnchorsMap,
    resolveWorkspaceContextKey,
    restoreTimelineReadingPosition,
    setReadingAnchor,
    updateWorkspaceProjectContext,
  } = await import("../../src/ui/public/session-context-helpers.js");

  const makeMockStorage = () => {
    const store = new Map();
    return {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    };
  };

  // 1. Reading anchor persistence & 30-session LRU cap
  const sessStorage = makeMockStorage();
  const anchorMem = new Map();
  for (let i = 1; i <= 35; i += 1) {
    setReadingAnchor(sessStorage, anchorMem, `codex:s${i}`, {
      scrollTop: i * 100,
      stickyBottom: i % 2 === 0,
      anchorKey: `seq:${i}`,
      anchorOffset: -14,
    });
  }
  const reloadedMap = loadReadingAnchorsMap(sessStorage);
  assert.equal(reloadedMap.size, MAX_READING_ANCHORS);
  assert.equal(getReadingAnchor(sessStorage, new Map(), "codex:s1"), null, "Oldest sessions beyond 30 must be evicted");
  const s35 = getReadingAnchor(sessStorage, new Map(), "codex:s35");
  assert.equal(s35.stickyBottom, false);
  assert.equal(s35.anchorKey, "seq:35");
  assert.equal(s35.scrollTop, 3500);

  // 2. Capture & restore visible turn anchor across DOM height shifts when stickyBottom=false
  let topShift = 0;
  const makeChild = (seq, baseTop, height) => ({
    dataset: { turnSeq: String(seq) },
    getBoundingClientRect: () => ({ top: baseTop + topShift - tl.scrollTop, bottom: baseTop + height + topShift - tl.scrollTop }),
  });
  const children = [makeChild(10, 0, 200), makeChild(11, 200, 300), makeChild(12, 500, 300)];
  const tl = {
    scrollTop: 220,
    scrollHeight: 1000,
    clientHeight: 400,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelector: () => ({ children }),
  };
  const captured = captureTimelineReadingAnchor(tl, { stickyBottom: false });
  assert.equal(captured.stickyBottom, false);
  assert.equal(captured.anchorKey, "seq:11");
  assert.equal(captured.anchorOffset, -20);

  // Simulate earlier turn #10 growing by +120px while user is reading turn #11
  topShift = 120;
  tl.scrollHeight = 1120;
  restoreTimelineReadingPosition(tl, captured);
  assert.equal(tl.scrollTop, 340, "Viewport scrollTop must adjust by +120px so turn #11 stays pinned at -20px");

  // 3. Per-project workspace context isolation & preservation
  const localStore = makeMockStorage();
  const wsMem = new Map();
  const kA1 = resolveWorkspaceContextKey({ cwd: "C:\\Repo\\Alpha\\", projectKey: "C:/Repo/Alpha", projectName: "Alpha" });
  const kA2 = resolveWorkspaceContextKey({ cwd: "c:/repo/alpha", projectKey: "C:/Repo/Alpha", projectName: "Alpha" });
  const kB = resolveWorkspaceContextKey({ cwd: "C:\\Repo\\Beta", projectKey: "C:/Repo/Beta", projectName: "Beta" });
  assert.equal(kA1, kA2, "Same project with different casing/slashes must resolve to identical context key");
  assert.notEqual(kA1, kB);

  updateWorkspaceProjectContext(localStore, wsMem, kA1, {
    cwd: "C:\\Repo\\Alpha",
    filesSub: "src/ui",
    openFilePath: "C:\\Repo\\Alpha\\src\\ui\\api.js",
    openFileRelPath: "src/ui/api.js",
    fileViewMode: "source",
    previewScrollTop: 480,
  });
  updateWorkspaceProjectContext(localStore, wsMem, kB, {
    cwd: "C:\\Repo\\Beta",
    filesSub: "docs",
    openFilePath: "",
    previewScrollTop: 90,
  });

  const restoredA = getWorkspaceProjectContext(localStore, new Map(), kA2);
  const restoredB = getWorkspaceProjectContext(localStore, new Map(), kB);
  assert.equal(restoredA.openFileRelPath, "src/ui/api.js");
  assert.equal(restoredA.previewScrollTop, 480);
  assert.equal(restoredB.filesSub, "docs");
  assert.equal(restoredB.openFilePath, "");

  // 4. Verify app.js integration invariants
  const appSrc = await readFile(new URL("../../src/ui/public/app.js", import.meta.url), "utf8");
  assert.match(appSrc, /const DEFAULT_DETAIL_LIMIT = 15;/);
  assert.match(appSrc, /const MAX_DETAIL_CACHE = 120;/);
  assert.match(appSrc, /const shouldFollow = Boolean\(state\.stickyBottom\);/);
  assert.doesNotMatch(appSrc, /state\.stickyBottom \|\| distBefore <= 100/);
  assert.match(appSrc, /const shouldShow = !state\.stickyBottom && dist > STICKY_BOTTOM_LEAVE_THRESHOLD;/);
  assert.match(appSrc, /pill\.hidden = !shouldShow;/);
});

test("turn-folding, opencode, and zcode preserve truncation metadata and partial recovery", async t => {
  // 1. foldTimelineItems flags >48 steps and >8000-char messages and retains >6000 thinking text
  const manySteps = Array.from({ length: 55 }, (_, i) => ({
    kind: "tool",
    id: `tool-${i}`,
    name: "read_file",
    arguments: { path: `f-${i}.txt` },
    output: "ok",
    time: `2026-12-12T00:00:${String(i % 60).padStart(2, "0")}Z`,
  }));
  const longThink = "T".repeat(9000);
  const longReply = "R".repeat(8500);
  const folded = foldTimelineItems([
    { kind: "user", text: "U".repeat(8200), time: "2026-12-12T00:00:00Z" },
    ...manySteps,
    { kind: "thinking", text: longThink, time: "2026-12-12T00:00:59Z" },
    { kind: "assistant", text: longReply, isStageReply: false, time: "2026-12-12T00:01:00Z" },
  ]);
  const userItem = folded.find((x) => x.kind === "user");
  const groupItem = folded.find((x) => x.kind === "process_group");
  const assistantItem = folded.find((x) => x.kind === "assistant");
  assert.equal(userItem.truncated, true);
  assert.equal(userItem.originalChars, 8200);
  assert.equal(groupItem.stepsTruncated, true);
  assert.equal(groupItem.omittedStepsCount, 8);
  const thinkStep = groupItem.steps.find((s) => s.stepKind === "thinking");
  assert.ok(thinkStep);
  assert.equal(thinkStep.text.length, 9000);
  assert.equal(assistantItem.truncated, true);
  assert.equal(assistantItem.originalChars, 8500);

  // 2. loadOpenCodeSessionDetail survives a corrupt message JSON file and reports parseWarnings
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "local-mcp-oc-")));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });
  const sid = "oc-sess-1";
  const storageRoot = path.join(home, ".local", "share", "opencode", "storage");
  const msgDir = path.join(storageRoot, "message", sid);
  const partDir = path.join(storageRoot, "part", "msg-ok");
  await mkdir(msgDir, { recursive: true });
  await mkdir(partDir, { recursive: true });
  await writeFile(path.join(msgDir, "01-bad.json"), "{broken-json", "utf8");
  await writeFile(
    path.join(msgDir, "02-ok.json"),
    JSON.stringify({ id: "msg-ok", role: "user", time: { created: Date.now() } }),
    "utf8"
  );
  await writeFile(path.join(partDir, "p1.json"), JSON.stringify({ type: "text", text: "hello opencode" }), "utf8");
  const ocDetail = loadOpenCodeSessionDetail(home, sid, { cwd: home });
  assert.equal(ocDetail.parseWarnings, 1);
  assert.ok(ocDetail.timeline.some((item) => item.kind === "user" && item.text === "hello opencode"));
});

test("Grok Build / Cursor scanner, detail loader, deeplink routing, and Glass Agents CUA integration", async (t) => {
  const dir = await makeTempDir(t);
  const bcId = "bc-14d86809-8b99-4fed-bf91-6f5c4b6b42b1";
  const deeplink = `cursor://anysphere.cursor-deeplink/background-agent?bcId=${bcId}`;

  // 1. Deeplink & alias parsing
  const parsed = parseCursorDeepLink(deeplink);
  assert.deepEqual(parsed, {
    engine: "cursor",
    sessionId: bcId,
    kind: "background-agent",
    deeplink,
  });
  const parsedBareUuid = parseCursorDeepLink(
    "grok-build://anysphere.cursor-deeplink/background-agent?bcId=14d86809-8b99-4fed-bf91-6f5c4b6b42b1"
  );
  assert.equal(parsedBareUuid?.sessionId, bcId);
  assert.equal(parsedBareUuid?.deeplink, deeplink);
  assert.equal(buildCursorDeepLink(bcId), deeplink);
  assert.equal(isCursorCloudAgentId(bcId), true);
  assert.equal(normalizeEngineName("grokbuild"), "cursor");
  assert.equal(normalizeEngineName("grok-build"), "cursor");
  assert.equal(normalizeEngineName("Grok Build"), "cursor");
  assert.equal(parseEngineSessionTarget(deeplink)?.engine, "cursor");
  assert.equal(parseEngineSessionTarget(deeplink)?.sessionId, bcId);
  assert.deepEqual(parseEngineSessionTarget(`grokbuild:${bcId}`), { engine: "cursor", sessionId: bcId });

  // 2. Self-calibrating conversation-search body parser
  const reversedTurns = parseConversationSearchBody("assistant:\nHi - what would you like to build?\n\nuser:\nhi", {
    source: "cloud-cache",
  });
  assert.equal(reversedTurns.length, 2);
  assert.equal(reversedTurns[0].kind, "user");
  assert.equal(reversedTurns[0].text, "hi");
  assert.equal(reversedTurns[1].kind, "assistant");
  assert.match(reversedTurns[1].text, /what would you like to build/);

  const chronoTurns = parseConversationSearchBody("user:\nfirst question\n\nassistant:\nfirst answer", {
    source: "local",
  });
  assert.equal(chronoTurns[0].kind, "user");
  assert.equal(chronoTurns[1].kind, "assistant");

  // 3. Build realistic Cursor / Grok Build SQLite fixture (state.vscdb + conversation-search.db + workspaceStorage)
  const sqlite = getSqliteSync();
  assert.ok(sqlite?.DatabaseSync, "node:sqlite must be available");
  const fakeHome = path.join(dir, "home");
  const fakeAppData = path.join(dir, "appdata");
  const fakeProj = path.join(dir, "my-local-repo");
  await mkdir(fakeProj, { recursive: true });
  const userBase =
    process.platform === "win32"
      ? path.join(fakeAppData, "Cursor")
      : process.platform === "darwin"
      ? path.join(fakeHome, "Library", "Application Support", "Cursor")
      : path.join(fakeHome, ".config", "Cursor");
  const gsDir = path.join(userBase, "User", "globalStorage");
  const wsDir = path.join(userBase, "User", "workspaceStorage", "ws-local-1");
  await mkdir(gsDir, { recursive: true });
  await mkdir(wsDir, { recursive: true });
  const projUri =
    process.platform === "win32"
      ? `file:///${fakeProj.replace(/\\/g, "/")}`
      : `file://${fakeProj}`;
  await writeFile(path.join(wsDir, "workspace.json"), JSON.stringify({ folder: projUri }), "utf8");

  const now = Date.now();
  const localCompId = "aaaaaaaa-1111-4222-8333-444444444444";
  const stateDbPath = path.join(gsDir, "state.vscdb");
  const stateDb = new sqlite.DatabaseSync(stateDbPath);
  stateDb.exec(`
    CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    CREATE TABLE composerHeaders (
      composerId TEXT PRIMARY KEY,
      workspaceId TEXT,
      createdAt INTEGER,
      lastUpdatedAt INTEGER,
      isArchived INTEGER,
      isSubagent INTEGER,
      recency INTEGER,
      checkpointAt INTEGER,
      subagentTypeName TEXT,
      value TEXT
    );
  `);
  stateDb
    .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
    .run(
      "cloudAgentRepository.agents.grok%7Cuser_demo",
      JSON.stringify([
        {
          bcId,
          createdAt: now - 12000,
          updatedAt: now - 2000,
          lastMessageActivityAtMs: now - 2000,
          workspaceRootPath: "/agent",
          name: "General greeting",
          branchName: "main",
          repoUrl: "origin.cursor.com/git/quiet-phoenix/tmp-demo",
          status: 2,
          workflowStatus: 2,
          hasPendingInteraction: false,
          isArchived: false,
          modelDetails: { modelName: "grok-code-fast", maxMode: false },
        },
      ])
    );
  stateDb
    .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
    .run(
      "glass.cloudAgentProjects.v1",
      JSON.stringify([{ id: "proj-1", name: "quiet-phoenix/tmp-demo" }])
    );
  stateDb
    .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
    .run("glass.cloudAgentProjectMembership.v1", JSON.stringify({ [bcId]: "proj-1" }));

  // Draft + empty ephemeral composer should be skipped; real local composer should be kept
  stateDb
    .prepare(
      "INSERT INTO composerHeaders (composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, recency, value) VALUES (?, ?, ?, ?, 0, 0, ?, ?)"
    )
    .run(
      "empty-state-draft",
      "empty-window",
      now - 5000,
      now - 5000,
      now - 5000,
      JSON.stringify({ composerId: "empty-state-draft", isDraft: true })
    );
  stateDb
    .prepare(
      "INSERT INTO composerHeaders (composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, recency, value) VALUES (?, ?, ?, ?, 0, 0, ?, ?)"
    )
    .run(
      localCompId,
      "ws-local-1",
      now - 9000,
      now - 5000,
      now - 5000,
      JSON.stringify({ composerId: localCompId, name: "Fix build script", isDraft: false })
    );
  stateDb
    .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
    .run(
      `composerData:${localCompId}`,
      JSON.stringify({
        composerId: localCompId,
        name: "Fix build script",
        createdAt: now - 9000,
        lastUpdatedAt: now - 5000,
        fullConversationHeadersOnly: [
          { bubbleId: "b1", type: 1 },
          { bubbleId: "b2", type: 2 },
        ],
      })
    );
  stateDb
    .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
    .run(`bubbleId:${localCompId}:b1`, JSON.stringify({ bubbleId: "b1", type: 1, text: "Check package.json", createdAt: now - 8000 }));
  stateDb
    .prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)")
    .run(
      `bubbleId:${localCompId}:b2`,
      JSON.stringify({
        bubbleId: "b2",
        type: 2,
        text: "All scripts look healthy.",
        thinking: { text: "Inspecting package scripts." },
        toolFormerData: {
          toolCallId: "tc-1",
          name: "read_file",
          rawArgs: JSON.stringify({ path: "package.json" }),
          result: "{\"name\":\"demo\"}",
          status: "completed",
        },
        createdAt: now - 5000,
      })
    );
  stateDb.close();

  const searchDbPath = path.join(gsDir, "conversation-search.db");
  const searchDb = new sqlite.DatabaseSync(searchDbPath);
  searchDb.exec(`
    CREATE TABLE conversations (
      fts_rowid INTEGER PRIMARY KEY,
      source TEXT NOT NULL,
      scope TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      branches TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      is_archived INTEGER NOT NULL
    );
    CREATE TABLE conversation_fts_content (id INTEGER PRIMARY KEY, c0 TEXT, c1 TEXT, c2 TEXT);
  `);
  searchDb
    .prepare("INSERT INTO conversations VALUES (1, 'cloud-cache', 'scope-1', ?, 'General greeting', 'main', ?, 0)")
    .run(bcId, now - 2000);
  searchDb
    .prepare("INSERT INTO conversation_fts_content VALUES (1, 'General greeting', ?, 'main')")
    .run("assistant:\nHi - what would you like to build?\n\nuser:\nhi");
  searchDb.close();

  const testEnv = { ...process.env, APPDATA: fakeAppData, XDG_CONFIG_HOME: path.join(fakeHome, ".config") };
  const scanned = scanCursorSessions(fakeHome, "", { env: testEnv });
  assert.equal(scanned.length, 2, "must scan cloud agent + local composer and skip drafts");
  const cloudSum = scanned.find((s) => s.sessionId === bcId);
  const localSum = scanned.find((s) => s.sessionId === localCompId);
  assert.ok(cloudSum);
  assert.equal(cloudSum.title, "General greeting");
  assert.equal(cloudSum.projectName, "quiet-phoenix/tmp-demo");
  assert.equal(cloudSum.cwd, "", "remote /agent path must not pollute local cwd");
  assert.equal(cloudSum.deeplink, deeplink);
  assert.equal(cloudSum.branch, "main");
  assert.equal(cloudSum.usage?.model, "grok-code-fast");
  assert.ok(localSum);
  assert.equal(localSum.cwd, fakeProj);

  const ids = scanCursorSessionIds(fakeHome, 20, { env: testEnv });
  assert.ok(ids.some((x) => x.sessionId === bcId));

  // Detail loading via full deeplink & local composer with toolFormerData
  const cloudDetail = loadCursorSessionDetail(fakeHome, deeplink, cloudSum, { env: testEnv });
  assert.equal(cloudDetail.sessionId, bcId);
  assert.equal(cloudDetail.timeline.length, 2);
  assert.equal(cloudDetail.timeline[0].kind, "user");
  assert.equal(cloudDetail.timeline[0].text, "hi");
  assert.equal(cloudDetail.timeline[1].kind, "assistant");

  const localDetail = loadCursorSessionDetail(fakeHome, localCompId, localSum, { env: testEnv });
  assert.ok(localDetail.timeline.some((x) => x.kind === "user" && x.text === "Check package.json"));
  assert.ok(localDetail.timeline.some((x) => x.kind === "process_group"));
  assert.ok(localDetail.timeline.some((x) => x.kind === "assistant" && x.text === "All scripts look healthy."));

  // 4. Unified Grok Build Agents window matching + classic project isolation
  const glassWins = [
    { window_id: 201, pid: 5001, app_name: "Cursor", title: "Grok Build Agents", is_on_screen: true, bounds: { width: 1200, height: 800 } },
  ];
  assert.equal(matchDesktopWindow("cursor", glassWins, { cwd: fakeProj })?.window_id, 201);
  const macGrokWins = [
    { window_id: 202, pid: 5002, app_name: "Grok Build", title: "Grok Build Agents", is_on_screen: true, bounds: { width: 1200, height: 800 } },
  ];
  assert.equal(matchDesktopWindow("cursor", macGrokWins, { cwd: fakeProj })?.window_id, 202);
  const otherProjWins = [
    { window_id: 203, pid: 5003, app_name: "Cursor", title: "other-project - Cursor", is_on_screen: true, bounds: { width: 1200, height: 800 } },
  ];
  assert.equal(matchDesktopWindow("cursor", otherProjWins, { cwd: fakeProj }), null);

  // 5. Desktop IDE adapter focuses bcId via cursor:// deeplink before CUA push, and hub routes deeplink target
  const openedLinks = [];
  const cuaLog = [];
  const mockCua = {
    async callTool(name, args) {
      cuaLog.push({ name, args });
      if (name === "list_windows") return { structuredContent: { windows: glassWins } };
      if (name === "inspect_window") {
        return {
          structuredContent: {
            ui_tree_revision: 1,
            elements: [{ element_token: "inp-1", role: "textarea", name: "Ask Grok Build", frame: { x: 100, y: 600, width: 600, height: 80 } }],
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const cursorAdapter = createDesktopIdeAdapter({
    engine: "cursor",
    label: "Cursor",
    dataDir: path.join(fakeHome, ".cursor"),
    cliNames: [],
    findBundled: () => path.join(dir, "Cursor.exe"),
    openDeepLink: ({ deeplink: link }) => {
      openedLinks.push(link);
      return true;
    },
    deepLinkWaitMs: 0,
    cuaClient: mockCua,
    homeDir: fakeHome,
    env: testEnv,
  });
  await cursorAdapter.refreshProbe();
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: fakeProj,
    homeDir: fakeHome,
    env: testEnv,
    providers: new Map([["cursor", cursorAdapter]]),
  });
  const listed = await hub.listAgents({ include_sessions: true, engine: "grokbuild" });
  assert.ok(listed.discoveredSessions.some((s) => s.sessionId === bcId));

  const notifyRes = await hub.notifyOrInbox({
    to_agent: deeplink,
    message: "follow up on cloud agent",
  });
  assert.equal(notifyRes.delivery, "push");
  assert.equal(notifyRes.transport, "cua_ui");
  assert.deepEqual(openedLinks, [deeplink]);
  assert.ok(cuaLog.some((c) => c.name === "type_text" && c.args.text === "follow up on cloud agent"));

  // 6. SessionController resolves detail by full cursor:// deeplink
  const cfg = createRuntimeConfig({ cwd: fakeProj, env: { ...testEnv, SECRET_KEY: "test-secret" } });
  const ctl = sessionsEntry.createSessionController({
    config: cfg,
    agentHub: hub,
    homeDir: fakeHome,
    dbPath: path.join(dir, "ui-cache.sqlite"),
    env: testEnv,
    enableTurnIndexer: false,
  });
  t.after(() => ctl.close());
  const ctlDetail = ctl.getSessionDetail(deeplink);
  assert.equal(ctlDetail.session?.id, `cursor:${bcId}`);
  assert.equal(ctlDetail.session?.timeline?.length, 2);
});

test("running non-ACP Codex session prefers structured disk rollout timeline over concatenated raw task stdout", async (t) => {
  const { createRuntimeConfig } = await import("../../src/core/config.js");
  const { createAgentHub } = await import("../../src/agents/hub.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "localmcp-codex-live-"));

  const fakeHome = path.join(dir, "home");
  const fakeProj = path.join(dir, "proj");
  const sid = "01a27d13-56e5-78b1-87a3-7757b9e4b50f";
  const rolloutDir = path.join(fakeHome, ".codex", "sessions", "2026", "12", "16");
  await mkdir(rolloutDir, { recursive: true });
  await mkdir(fakeProj, { recursive: true });
  const rolloutPath = path.join(rolloutDir, `rollout-2026-12-16T12-19-14-${sid}.jsonl`);
  const lines = [
    JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: fakeProj, timestamp: "2026-12-16T04:19:14.000Z" } }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-16T04:19:15.000Z",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "请优化桌面端 Shader 并构建验图" }] },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-16T04:19:18.000Z",
      payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "我会先对照官网 Shader 和当前源码。" }] },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-16T04:19:19.000Z",
      payload: { type: "custom_tool_call", call_id: "call_1", name: "exec", input: "{\"cmd\":\"npm run desktop:ui\"}" },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-16T04:19:21.000Z",
      payload: { type: "custom_tool_call_output", call_id: "call_1", output: "built in 500ms" },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-16T04:19:22.000Z",
      payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "构建已通过，准备验图。" }] },
    }),
  ];
  await writeFile(rolloutPath, `${lines.join("\n")}\n`, "utf8");

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: fakeProj,
    homeDir: fakeHome,
    providers: new Map(),
  });
  const liveTask = hub.store.createTask({
    engine: "codex",
    mode: "continue",
    cwd: fakeProj,
    prompt: "",
    sessionId: sid,
    status: "running",
    pid: process.pid,
  });
  hub.store.appendTaskOutput(liveTask.taskId, "我会先对照官网 Shader 和当前源码。构建已通过，准备验图。");

  const cfg = createRuntimeConfig({ cwd: fakeProj, env: { SECRET_KEY: "test-secret" } });
  const ctl = sessionsEntry.createSessionController({
    config: cfg,
    agentHub: hub,
    homeDir: fakeHome,
    dbPath: path.join(dir, "ui-cache.sqlite"),
    enableTurnIndexer: false,
  });
  t.after(async () => {
    ctl.close();
    await rm(dir, { recursive: true, force: true });
  });

  await ctl.listSessions({ force: true });
  const detailRes = ctl.getSessionDetail(`codex:${sid}`);
  const sess = detailRes.session;
  assert.ok(sess, "session detail should load");
  assert.equal(sess.status, "running");
  assert.equal(sess.activeTaskId, liveTask.taskId);
  assert.ok(Array.isArray(sess.timeline) && sess.timeline.length >= 2, "should return structured rollout timeline, not 1 concatenated stdout blob");
  assert.equal(sess.timeline[0].kind, "user");
  assert.match(sess.timeline[0].text, /优化桌面端 Shader/);
  const pg = sess.timeline.find((it) => it.kind === "process_group");
  assert.ok(pg, "should include structured process_group with tool calls and stage replies");
  assert.ok(pg.steps.some((st) => st.stepKind === "tool"), "process_group should preserve tool call step");
  assert.ok(pg.steps.filter((st) => st.stepKind === "commentary").length === 2, "commentary stages should remain separate, not glued");
});

test("OpenCode scanner handles native parent_id subagents, archived JSON, and live HTTP directory/auth propagation", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t);
  const sqlite = getSqliteSync();
  assert.ok(sqlite?.DatabaseSync);

  const ocDataDir = path.join(home, ".local", "share", "opencode");
  await mkdir(ocDataDir, { recursive: true });
  const dbPath = path.join(ocDataDir, "opencode.db");
  const now = Date.now();
  const rawRepoDir = path.join(home, "repo-oc");
  await mkdir(rawRepoDir, { recursive: true });
  const repoDir = await realpath(rawRepoDir);
  const forwardSlashDir = repoDir.replace(/\\/g, "/");

  const db = new sqlite.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, vcs TEXT, name TEXT, time_created INTEGER, time_updated INTEGER, sandboxes TEXT);
    CREATE TABLE session (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL,
      directory TEXT NOT NULL, path TEXT, title TEXT NOT NULL, version TEXT NOT NULL,
      model TEXT, tokens_input INTEGER DEFAULT 0, tokens_cache_read INTEGER DEFAULT 0,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER
    );
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  `);
  db.prepare("INSERT INTO project VALUES ('p1', ?, 'git', 'repo-oc', ?, ?, '[]')").run(forwardSlashDir, now, now);
  db.prepare("INSERT INTO session VALUES ('ses_parent', 'p1', NULL, 's1', ?, '', 'Main OC Session', '1.19.6', 'openai/gpt-5', 10, 0, ?, ?, NULL)").run(forwardSlashDir, now - 1000, now - 1000);
  db.prepare("INSERT INTO session VALUES ('ses_child', 'p1', 'ses_parent', 's2', ?, '', 'Subagent OC Task', '1.19.6', 'openai/gpt-5', 5, 0, ?, ?, NULL)").run(forwardSlashDir, now - 500, now - 500);
  db.prepare("INSERT INTO session VALUES ('ses_arch', 'p1', NULL, 's3', ?, '', 'Archived OC', '1.19.6', NULL, 0, 0, ?, ?, 1)").run(forwardSlashDir, now - 2000, now - 2000);
  db.prepare("INSERT INTO message VALUES ('m1', 'ses_child', ?, ?, ?)").run(now, now, JSON.stringify({ role: "user", time: { created: now } }));
  db.prepare("INSERT INTO part VALUES ('pt1', 'm1', 'ses_child', ?, ?, ?)").run(now, now, JSON.stringify({ type: "text", text: "Subagent work" }));
  db.close();

  const legacySessDir = path.join(ocDataDir, "storage", "session", "proj1");
  await mkdir(legacySessDir, { recursive: true });
  await writeFile(
    path.join(legacySessDir, "ses_legacy_arch.json"),
    JSON.stringify({ id: "ses_legacy_arch", title: "Old", directory: repoDir, time: { updated: now, archived: now } }),
    "utf8"
  );

  const list = scanOpenCodeSessions(home, "", { env: {} });
  assert.equal(list.length, 2, "must include parent and subagent, exclude archived SQLite & legacy JSON");
  const parent = list.find((s) => s.sessionId === "ses_parent");
  const child = list.find((s) => s.sessionId === "ses_child");
  assert.ok(parent && !parent.isSubagent);
  assert.equal(parent.cwd, repoDir, "Windows forward-slash path normalized cleanly");
  assert.ok(child && child.isSubagent === true);
  assert.equal(child.parentSessionId, "opencode:ses_parent");
  assert.equal(child.parentEngine, "opencode");

  const childDetail = loadOpenCodeSessionDetail(home, "ses_child", child, { env: {} });
  assert.equal(childDetail.isSubagent, true);
  assert.equal(childDetail.parentSessionId, "opencode:ses_parent");

  const topIds = scanOpenCodeSessionIds(home, 50, { env: {} });
  assert.deepEqual(topIds.map((x) => x.sessionId), ["ses_parent"]);

  const authHdr = buildOpenCodeAuthHeaders({ OPENCODE_SERVER_USERNAME: "alice", OPENCODE_SERVER_PASSWORD: "secret" });
  assert.equal(authHdr.authorization, `Basic ${Buffer.from("alice:secret").toString("base64")}`);

  const requests = [];
  const adapter = createOpenCodeAdapter({
    findBin: () => "opencode",
    homeDir: home,
    env: { OPENCODE_SERVER_PASSWORD: "secret" },
    probeServer: async () => "http://127.0.0.1:4096",
    fetchImpl: async (url, init = {}) => {
      requests.push({ url, headers: init.headers || {}, body: init.body || "" });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  await adapter.steer({ targetId: "ses_parent", message: "follow up" });
  const steerReq = requests.find((r) => r.url.includes("/prompt_async"));
  assert.ok(steerReq, "steer must hit /prompt_async");
  assert.ok(steerReq.url.includes(`directory=${encodeURIComponent(repoDir)}`), "steer must propagate sessCtx cwd");
  assert.equal(steerReq.headers["x-opencode-directory"], repoDir);
  assert.equal(steerReq.headers.authorization, `Basic ${Buffer.from("opencode:secret").toString("base64")}`);

  const cliCalls = [];
  const cliAdapter = createOpenCodeAdapter({
    findBin: () => "opencode",
    homeDir: home,
    env: {},
    probeServer: async () => "",
    spawnCli: (opts) => {
      cliCalls.push(opts);
      return { pid: 1234 };
    },
  });
  await cliAdapter.dispatch({ prompt: "hello oc", cwd: repoDir, title: "My OC Title" });
  assert.ok(cliCalls[0].args.includes("--dir"));
  assert.ok(cliCalls[0].args.includes("--title"));
});

test("ZCode scanner preserves native parent_id subagents, filters tasks-index archived/deleted, and normalizes workspace_key", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t);
  const sqlite = getSqliteSync();
  assert.ok(sqlite?.DatabaseSync);

  const rawRepoDir = path.join(home, "ZRepo");
  await mkdir(rawRepoDir, { recursive: true });
  const repoDir = await realpath(rawRepoDir);
  await mkdir(path.join(home, ".zcode", "cli", "db"), { recursive: true });
  await mkdir(path.join(home, ".zcode", "v2"), { recursive: true });

  const now = Date.now();
  const cliDb = new sqlite.DatabaseSync(path.join(home, ".zcode", "cli", "db", "db.sqlite"));
  cliDb.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_deleted INTEGER, time_archived INTEGER, last_outcome TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, sequence INTEGER, data TEXT);
  `);
  cliDb.prepare("INSERT INTO session VALUES ('zc_main', NULL, ?, 'Main ZCode', ?, ?, NULL, NULL, 'done')").run(repoDir, now - 1000, now - 1000);
  cliDb.prepare("INSERT INTO session VALUES ('zc_sub', 'zc_main', ?, 'Sub ZCode', ?, ?, NULL, NULL, 'done')").run(repoDir, now - 500, now - 500);
  cliDb.prepare("INSERT INTO session VALUES ('zc_arch_idx', NULL, ?, 'Archived in Tasks', ?, ?, NULL, NULL, 'done')").run(repoDir, now - 200, now - 200);
  cliDb.close();

  const tasksDb = new sqlite.DatabaseSync(path.join(home, ".zcode", "v2", "tasks-index.sqlite"));
  tasksDb.exec(`
    CREATE TABLE projects (project_id TEXT PRIMARY KEY, host_id TEXT, name TEXT, deleted INTEGER DEFAULT 0, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE project_roots (project_id TEXT NOT NULL, root_path TEXT NOT NULL, position INTEGER, is_primary INTEGER, PRIMARY KEY(project_id, root_path));
    CREATE TABLE tasks (
      workspace_key TEXT NOT NULL, workspace_path TEXT NOT NULL, task_id TEXT NOT NULL,
      title TEXT, task_status TEXT, provider TEXT, mode TEXT, model TEXT,
      created_at INTEGER, updated_at INTEGER, last_unread_at INTEGER,
      pinned INTEGER, archived INTEGER, deleted INTEGER, title_overridden INTEGER,
      meta_json TEXT, searchable_text TEXT, host_id TEXT, root_path TEXT, project_id TEXT,
      cli_title TEXT, handoff_pending INTEGER, cli_title_source TEXT,
      cli_created_at INTEGER, cli_updated_at INTEGER, cli_last_outcome TEXT, cli_deleted INTEGER,
      PRIMARY KEY (workspace_key, task_id)
    );
  `);
  const extraRoot = path.join(home, "ZEmptyProject");
  await mkdir(extraRoot, { recursive: true });
  tasksDb.prepare("INSERT INTO projects VALUES ('proj-z1', 'local', 'ZRepo', 0, ?, ?)").run(now, now);
  tasksDb.prepare("INSERT INTO project_roots VALUES ('proj-z1', ?, 0, 1)").run(repoDir);
  tasksDb.prepare("INSERT INTO projects VALUES ('proj-z2', 'local', 'ZEmptyProject', 0, ?, ?)").run(now, now);
  tasksDb.prepare("INSERT INTO project_roots VALUES ('proj-z2', ?, 0, 1)").run(extraRoot);
  tasksDb.prepare("INSERT INTO tasks (workspace_key, workspace_path, task_id, title, updated_at, archived, deleted, cli_deleted, root_path, project_id) VALUES (?, ?, 'zc_arch_idx', 'Archived in Tasks', ?, 1, 0, 0, ?, 'proj-z1')").run(repoDir, repoDir, now, repoDir);
  tasksDb.close();

  const zList = scanZCodeSessions(home, "", { inboxRoot: "" });
  assert.equal(zList.length, 2, "must filter tasks-index archived session while keeping main + subagent");
  const zSub = zList.find((s) => s.sessionId === "zc_sub");
  assert.equal(zSub?.isSubagent, true);
  assert.equal(zSub?.parentSessionId, "zcode:zc_main");
  assert.equal(zSub?.parentEngine, "zcode");

  const zDetail = loadZCodeSessionDetail(home, "zc_sub", null, { inboxRoot: "" });
  assert.equal(zDetail?.isSubagent, true);
  assert.equal(zDetail?.parentSessionId, "zcode:zc_main");

  const zIds = scanZCodeSessionIds(home, 50);
  assert.deepEqual(zIds.map((x) => x.sessionId), ["zc_main"]);

  const variantPath = process.platform === "win32" ? repoDir.toLowerCase() : repoDir;
  const syncRes = syncZCodeTasksIndex({
    homeDir: home,
    sessionId: "zc_new",
    workspacePath: variantPath,
    prompt: "new task",
  });
  assert.equal(syncRes.ok, true);
  const verifyDb = new sqlite.DatabaseSync(path.join(home, ".zcode", "v2", "tasks-index.sqlite"), { readOnly: true });
  const inserted = verifyDb.prepare("SELECT workspace_key, project_id FROM tasks WHERE task_id = 'zc_new'").get();
  verifyDb.close();
  assert.equal(inserted.project_id, "proj-z1");
  assert.equal(inserted.workspace_key, repoDir);

  const discovered = discoverAgentProjects({ homeDir: home, registered: [] });
  assert.ok(discovered.some((p) => path.basename(p.path) === "ZEmptyProject"));
});

test("DSH scanner handles native delegation subagents, archivedSessionIds, and provider cwd routing", async (t) => {
  if (typeof zlib.zstdCompressSync !== "function") return;
  clearSummaryCache();
  const home = await makeTempDir(t);
  const wsDir = path.join(home, ".dsh", "sessions", "--repo--");
  const storagesDir = path.join(home, ".dsh", "storages");
  const projCacheDir = path.join(storagesDir, "session_projcache", "sessions");
  await mkdir(wsDir, { recursive: true });
  await mkdir(projCacheDir, { recursive: true });
  const repoDir = path.join(home, "dsh-repo");
  await mkdir(repoDir, { recursive: true });

  await writeFile(
    path.join(storagesDir, "workspace.json"),
    JSON.stringify({
      version: 2,
      global: { initialized: true, workspaceIds: [], archivedSessionIds: ["session-arch-1"], pinnedSessionIds: [] },
      tables: { workspaces: {} },
    }),
    "utf8"
  );

  const writeZstdSession = async (sid, lines) => {
    const dir = path.join(wsDir, sid);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "session.v4.jsonl.zstd"),
      zlib.zstdCompressSync(Buffer.from(lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8"))
    );
  };

  const now = Date.now();
  await writeZstdSession("session-main-1", [
    { type: "session", version: 4, id: "session-main-1", createdAt: now - 2000, cwd: repoDir, delegationDepth: 0 },
    { type: "user/message", time: now - 1500, data: { content: "Main prompt" } },
  ]);
  await writeZstdSession("7e61c6a3-2f41-43b6-81ee-820b19a9840c", [
    { type: "session", version: 4, id: "7e61c6a3-2f41-43b6-81ee-820b19a9840c", createdAt: now - 1000, cwd: repoDir, parentSession: "session-main-1", origin: "subagent", delegationDepth: 1 },
    { type: "subagent/descriptor", seq: 0, time: now - 900, data: { label: "Inspect DSH schema" } },
    { type: "assistant/message", time: now - 500, data: { message: { content: [{ type: "text", text: "Done" }] } } },
  ]);
  await writeZstdSession("session-arch-1", [
    { type: "session", version: 4, id: "session-arch-1", createdAt: now - 3000, cwd: repoDir, delegationDepth: 0 },
    { type: "user/message", time: now - 2500, data: { content: "Old archived" } },
  ]);
  await writeFile(
    path.join(projCacheDir, "session-main-1.json"),
    JSON.stringify({ version: 7, record: { identity: { cwd: repoDir }, rows: {} } }),
    "utf8"
  );

  const dshList = scanDshSessions(home);
  assert.equal(dshList.length, 2, "must exclude archivedSessionIds");
  const dshSub = dshList.find((s) => s.sessionId === "7e61c6a3-2f41-43b6-81ee-820b19a9840c");
  assert.equal(dshSub?.isSubagent, true);
  assert.equal(dshSub?.parentSessionId, "dsh:session-main-1");
  assert.equal(dshSub?.title, "Inspect DSH schema");

  const dshDetail = loadDshSessionDetail(home, "7e61c6a3-2f41-43b6-81ee-820b19a9840c", dshSub);
  assert.equal(dshDetail?.isSubagent, true);
  assert.equal(dshDetail?.parentSessionId, "dsh:session-main-1");

  const dshIds = scanDshSessionIds(home, 50);
  assert.ok(!dshIds.some((x) => x.sessionId === "session-arch-1"));

  const dshAdapter = createDshAdapter({
    homeDir: home,
    dshHome: path.join(home, ".dsh"),
    findBin: () => "dsh",
    probeServer: async () => null,
  });
  assert.equal(dshAdapter.resolveSessionCwd("session-main-1"), repoDir);
});

test("Claude scanner isolates native isSidechain/subagents, prevents mid-chat inboundCollabHint mislabeling, and reads sidecar custom-title", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t);
  const repoDir = path.join(home, "ClaudeRepo");
  await mkdir(repoDir, { recursive: true });
  const projDir = path.join(home, ".claude", "projects", encodeClaudeProjectDirName(repoDir));
  await mkdir(path.join(projDir, "main-uuid-1", "subagents"), { recursive: true });

  assert.equal(
    encodeClaudeProjectDirName("C:\\Users\\quietphoenix\\Downloads\\效果\\视频创意"),
    "C--Users-quietphoenix-Downloads--------"
  );

  await writeFile(
    path.join(projDir, "main-uuid-1", "custom-title.json"),
    JSON.stringify({ customTitle: "Sidecar Main Title" }),
    "utf8"
  );
  await writeFile(
    path.join(projDir, "main-uuid-1.jsonl"),
    [
      JSON.stringify({ type: "attachment", attachment: { type: "environment", snapshot: { workingDirectory: repoDir } } }),
      JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: "<local-command-caveat>ignore</local-command-caveat>" } }),
      JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content: "Normal human opening prompt" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Working on it" }] } }),
      JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content: "[from: codex:peer-1] Quoted log snippet later in chat" } }),
    ].join("\n") + "\n",
    "utf8"
  );
  await writeFile(
    path.join(projDir, "main-uuid-1", "subagents", "agent-a1b2.jsonl"),
    [
      JSON.stringify({ type: "user", isSidechain: true, agentId: "a1b2", sessionId: "main-uuid-1", cwd: repoDir, message: { role: "user", content: "[Task t1 from: main-uuid-1] Subagent task" } }),
      JSON.stringify({ type: "assistant", isSidechain: true, agentId: "a1b2", sessionId: "main-uuid-1", message: { role: "assistant", content: [{ type: "text", text: "Subagent finished" }] } }),
    ].join("\n") + "\n",
    "utf8"
  );

  const list = scanClaudeSessions(home);
  assert.equal(list.length, 2);
  const main = list.find((s) => s.sessionId === "main-uuid-1");
  const sub = list.find((s) => s.sessionId === "agent-a1b2");
  assert.equal(main?.title, "Sidecar Main Title");
  assert.equal(main?.cwd, repoDir);
  assert.equal(main?.inboundCollabHint, undefined, "must not mislabel mid-chat bracket snippet as inboundCollabHint");
  assert.equal(sub?.isSubagent, true);
  assert.equal(sub?.parentSessionId, "claude:main-uuid-1");
  assert.equal(sub?.inboundCollabHint, undefined, "native sidechain must not be mislabeled as peer inboundCollabHint");

  const subDetail = loadClaudeSessionDetail(home, "agent-a1b2", null);
  assert.equal(subDetail?.isSubagent, true);
  assert.equal(subDetail?.parentSessionId, "claude:main-uuid-1");
  assert.equal(findClaudeSessionCwd(home, "main-uuid-1"), repoDir);

  const claudeAdapter = createClaudeAdapter({ findBin: () => "claude", homeDir: home });
  assert.equal(claudeAdapter.resolveSessionCwd("main-uuid-1"), repoDir);
});

test("WorkBuddy/CodeBuddy scanner merges SQLite and .codebuddy/.workbuddy JSONL transcripts with visibility filtering", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t);
  const sqlite = getSqliteSync();
  assert.ok(sqlite?.DatabaseSync);

  const repoDir = path.join(home, "WBRepo");
  await mkdir(repoDir, { recursive: true });
  await mkdir(path.join(home, ".workbuddy"), { recursive: true });
  const wbDb = new sqlite.DatabaseSync(path.join(home, ".workbuddy", "workbuddy.db"));
  wbDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, custom_title TEXT, status TEXT, visibility TEXT, updated_at INTEGER, created_at INTEGER, deleted_at INTEGER)");
  const now = Date.now();
  wbDb.prepare("INSERT INTO sessions VALUES ('wb-pub', ?, 'WB Public', NULL, 'completed', NULL, ?, ?, NULL)").run(repoDir, now - 1000, now - 1000);
  wbDb.prepare("INSERT INTO sessions VALUES ('wb-priv', ?, 'WB Private', NULL, 'completed', 'PRIVATE', ?, ?, NULL)").run(repoDir, now - 500, now - 500);
  wbDb.close();

  const cbProj = path.join(home, ".codebuddy", "projects", "wb-repo");
  await mkdir(path.join(cbProj, "cb-sess-1", "subagents"), { recursive: true });
  await writeFile(
    path.join(cbProj, "cb-sess-1.jsonl"),
    [
      JSON.stringify({ type: "message", role: "user", cwd: repoDir, timestamp: now - 300, content: [{ type: "input_text", text: "Inspect repo" }] }),
      JSON.stringify({ type: "reasoning", timestamp: now - 250, providerData: { model: "glm-5.3" }, rawContent: [{ type: "reasoning_text", text: "Checking files" }] }),
      JSON.stringify({ type: "function_call", timestamp: now - 200, name: "Bash", callId: "c1", arguments: { command: "ls" } }),
      JSON.stringify({ type: "function_call_result", timestamp: now - 150, name: "Bash", callId: "c1", status: "completed", output: { type: "text", text: "ok" } }),
      JSON.stringify({ type: "message", role: "assistant", timestamp: now - 100, content: [{ type: "output_text", text: "Repo looks good" }] }),
    ].join("\n") + "\n",
    "utf8"
  );
  await writeFile(
    path.join(cbProj, "cb-sess-1", "subagents", "cb-sub-1.jsonl"),
    JSON.stringify({ type: "message", role: "user", cwd: repoDir, timestamp: now - 50, content: [{ type: "input_text", text: "Sub check" }] }) + "\n",
    "utf8"
  );

  const list = scanWorkBuddySessions(home);
  assert.equal(list.length, 3, "must exclude PRIVATE row, include wb-pub + cb-sess-1 + cb-sub-1");
  assert.ok(!list.some((s) => s.sessionId === "wb-priv"));
  const cbMain = list.find((s) => s.sessionId === "cb-sess-1");
  const cbSub = list.find((s) => s.sessionId === "cb-sub-1");
  assert.equal(cbMain?.cwd, repoDir);
  assert.equal(cbSub?.isSubagent, true);
  assert.equal(cbSub?.parentSessionId, "workbuddy:cb-sess-1");

  const detail = loadWorkBuddySessionDetail(home, "cb-sess-1", cbMain);
  assert.ok(detail.timeline.some((x) => x.kind === "user" && x.text === "Inspect repo"));
  assert.ok(detail.timeline.some((x) => x.kind === "assistant" && x.text === "Repo looks good"));
  assert.equal(findWorkBuddySessionCwd(home, "cb-sess-1"), repoDir);

  const wbIds = scanWorkBuddySessionIds(home, 50);
  assert.equal(wbIds.length, 2, "must exclude PRIVATE and subagent from top-level ID list");

  const wbAdapter = createWorkBuddyAdapter({ findBin: () => "codebuddy", homeDir: home });
  assert.equal(wbAdapter.resolveSessionCwd("cb-sess-1"), repoDir);
});

test("Cursor scanner blocks subagent/draft/archived leaks across cursorDiskKV, conversation-search.db, and transcripts", async (t) => {
  clearSummaryCache();
  const dir = await makeTempDir(t);
  const sqlite = getSqliteSync();
  assert.ok(sqlite?.DatabaseSync);

  const fakeHome = path.join(dir, "home");
  const fakeAppData = path.join(dir, "appdata");
  const userBase =
    process.platform === "win32"
      ? path.join(fakeAppData, "Cursor")
      : process.platform === "darwin"
      ? path.join(fakeHome, "Library", "Application Support", "Cursor")
      : path.join(fakeHome, ".config", "Cursor");
  const gsDir = path.join(userBase, "User", "globalStorage");
  await mkdir(gsDir, { recursive: true });
  const now = Date.now();

  const stateDb = new sqlite.DatabaseSync(path.join(gsDir, "state.vscdb"));
  stateDb.exec(`
    CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    CREATE TABLE composerHeaders (
      composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER,
      isArchived INTEGER, isSubagent INTEGER, recency INTEGER, value TEXT
    );
  `);
  stateDb.prepare("INSERT INTO composerHeaders VALUES ('comp-main', 'empty-window', ?, ?, 0, 0, ?, ?)").run(now, now, now, JSON.stringify({ composerId: "comp-main", name: "Main Composer" }));
  stateDb.prepare("INSERT INTO cursorDiskKV VALUES ('composerData:comp-main', ?)").run(JSON.stringify({ composerId: "comp-main", name: "Main Composer", conversation: [{ type: 1, text: "hi" }] }));
  stateDb.prepare("INSERT INTO composerHeaders VALUES ('comp-archived', 'empty-window', ?, ?, 1, 0, ?, ?)").run(now, now, now, JSON.stringify({ composerId: "comp-archived", name: "Old Archived" }));
  stateDb.prepare("INSERT INTO cursorDiskKV VALUES ('composerData:comp-archived', ?)").run(JSON.stringify({ composerId: "comp-archived", name: "Old Archived", conversation: [{ type: 1, text: "old" }] }));
  stateDb.prepare("INSERT INTO composerHeaders VALUES ('comp-orphan-sub', 'empty-window', ?, ?, 0, 1, ?, ?)").run(now, now, now, JSON.stringify({ composerId: "comp-orphan-sub", name: "Orphan Sub", isSubagent: true }));
  stateDb.prepare("INSERT INTO cursorDiskKV VALUES ('composerData:comp-orphan-sub', ?)").run(JSON.stringify({ composerId: "comp-orphan-sub", name: "Orphan Sub", conversation: [{ type: 1, text: "sub" }] }));
  stateDb.prepare("INSERT INTO composerHeaders VALUES ('comp-linked-sub', 'empty-window', ?, ?, 0, 1, ?, ?)").run(now, now, now, JSON.stringify({ composerId: "comp-linked-sub", name: "Linked Sub", isSubagent: true, parentComposerId: "comp-main" }));
  stateDb.prepare("INSERT INTO cursorDiskKV VALUES ('composerData:comp-linked-sub', ?)").run(JSON.stringify({ composerId: "comp-linked-sub", name: "Linked Sub", conversation: [{ type: 1, text: "linked" }] }));
  stateDb.close();

  const searchDb = new sqlite.DatabaseSync(path.join(gsDir, "conversation-search.db"));
  searchDb.exec("CREATE TABLE conversations (fts_rowid INTEGER PRIMARY KEY, source TEXT, scope TEXT, id TEXT, title TEXT, branches TEXT, updated_at INTEGER, is_archived INTEGER)");
  searchDb.exec("CREATE TABLE conversation_fts_content (id INTEGER PRIMARY KEY, c0 TEXT, c1 TEXT, c2 TEXT)");
  searchDb.prepare("INSERT INTO conversations VALUES (1, 'local', 's', 'comp-archived', 'Old Archived', '', ?, 0)").run(now);
  searchDb.prepare("INSERT INTO conversation_fts_content VALUES (1, 'Old Archived', 'user:\nold', '')").run();
  searchDb.prepare("INSERT INTO conversations VALUES (2, 'local', 's', 'comp-search-arch', 'Search Archived', '', ?, 1)").run(now);
  searchDb.prepare("INSERT INTO conversation_fts_content VALUES (2, 'Search Archived', 'user:\nhidden', '')").run();
  searchDb.close();

  const testEnv = { ...process.env, APPDATA: fakeAppData, XDG_CONFIG_HOME: path.join(fakeHome, ".config") };
  const scanned = scanCursorSessions(fakeHome, "", { env: testEnv });
  assert.equal(scanned.length, 2, "must include comp-main and comp-linked-sub, block archived & orphan subagent leaks");
  const linked = scanned.find((s) => s.sessionId === "comp-linked-sub");
  assert.equal(linked?.isSubagent, true);
  assert.equal(linked?.parentSessionId, "cursor:comp-main");

  const ids = scanCursorSessionIds(fakeHome, 50, { env: testEnv });
  assert.deepEqual(ids.map((x) => x.sessionId), ["comp-main"]);
});

test("runningSendMode (steer vs queue), multi-engine routing, waiting guard, and atomic steerQueuedItem work end-to-end", async (t) => {
  clearSummaryCache();
  const dir = await makeTempDir(t);
  const home = path.join(dir, "home");
  const repo = path.join(dir, "repo");
  await mkdir(repo, { recursive: true });

  // Running Antigravity session
  const agSid = "33333333-4444-4555-8666-777777777777";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  await mkdir(agLogs, { recursive: true });
  await writeFile(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "Start long refactor" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        content: "Reading files...",
        tool_calls: [{ id: "tc_1", name: "read_file", status: "RUNNING", args: { Path: "README.md" } }],
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  // Running Codex app-server session
  const cxSid = "019c9999-0000-7000-8000-000000000002";
  const cxDir = path.join(home, ".codex", "sessions", "2026", "12", "16");
  await mkdir(cxDir, { recursive: true });
  await writeFile(
    path.join(cxDir, `rollout-2026-12-16T12-00-00-${cxSid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", payload: { id: cxSid, cwd: repo, timestamp: new Date().toISOString() } }),
      JSON.stringify({ type: "response_item", timestamp: new Date().toISOString(), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run tests" }] } }),
      JSON.stringify({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "agent_reasoning", text: "Checking..." } }),
    ].join("\n") + "\n",
    "utf8"
  );

  // Running Gemini CLI session (non-steerable)
  const gmChats = path.join(home, ".gemini", "tmp", "h2", "chats");
  await mkdir(gmChats, { recursive: true });
  await writeFile(path.join(home, ".gemini", "tmp", "h2", ".project_root"), repo, "utf8");
  await writeFile(
    path.join(gmChats, "g_run.json"),
    JSON.stringify({ sessionId: "g_run", messages: [{ role: "user", content: "Still running" }] }),
    "utf8"
  );

  let agLiveState = {
    sessionId: agSid,
    trajectoryId: "traj-1",
    runStatus: "CASCADE_RUN_STATUS_RUNNING",
    running: true,
    waiting: false,
    stepIndex: -1,
    pendingPermission: null,
    pendingQuestion: null,
  };
  let failAgSteer = false;
  const agSteers = [];
  const cxSteers = [];
  const interactionReplies = [];

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: repo,
    homeDir: home,
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({
            engine: "antigravity",
            installed: true,
            available: true,
            running: true,
            supportsPush: true,
            foregroundPush: true,
            queueSupported: true,
            steerSupported: true,
            transport: "agentapi",
          }),
          getLiveInteraction: async () => agLiveState,
          getSessionStatus: async () => ({
            status: agLiveState.waiting ? "waiting" : "busy",
            busy: true,
            waiting: agLiveState.waiting,
          }),
          respondToInteraction: async (payload) => {
            interactionReplies.push(payload);
            return { ok: true, ...payload };
          },
          steer: async ({ message }) => {
            if (failAgSteer) return { supported: false, reason: "agentapi_inject_failed" };
            agSteers.push(message);
            return { delivered: true, steered: true, steerStrategy: "agentapi_inject", transport: "agentapi" };
          },
          pushMessage: async ({ message }) => ({ delivered: true, transport: "agentapi", message }),
        },
      ],
      [
        "codex",
        {
          probe: () => ({
            engine: "codex",
            installed: true,
            available: true,
            running: true,
            supportsPush: true,
            foregroundPush: false,
            queueSupported: true,
            steerSupported: true,
            transport: "codex_app_server",
          }),
          getSessionStatus: async () => ({ status: "busy", busy: true, waiting: false }),
          steer: async ({ message }) => {
            cxSteers.push(message);
            return { delivered: true, steered: true, steerStrategy: "turn_steer", transport: "codex_app_server" };
          },
          pushMessage: async ({ message }) => ({ delivered: true, transport: "codex_app_server", message }),
        },
      ],
      [
        "gemini",
        {
          probe: () => ({
            engine: "gemini",
            installed: true,
            available: true,
            running: false,
            supportsPush: true,
            foregroundPush: false,
            queueSupported: false,
            steerSupported: false,
            transport: "gemini_cli",
          }),
          getSessionStatus: async () => ({ status: "busy", busy: true, waiting: false }),
          pushMessage: async ({ message }) => ({ delivered: true, transport: "gemini_cli", message }),
        },
      ],
    ]),
  });
  hub.store.createTask({
    engine: "gemini",
    targetAgent: "gemini:g_run",
    sessionId: "g_run",
    title: "Gemini running",
    prompt: "Still running",
    cwd: repo,
    status: "working",
    pid: process.pid,
  });

  const cfg = createRuntimeConfig({ cwd: repo, env: { SECRET_KEY: "test-secret", ALLOW_AGENTS: "1" } });
  const dbPath = path.join(dir, "ui-cache.sqlite");
  let ctl = sessionsEntry.createSessionController({
    config: cfg,
    agentHub: hub,
    homeDir: home,
    dbPath,
    enableTurnIndexer: false,
  });
  t.after(async () => {
    ctl.close();
    await hub.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });

  // 1. Default runningSendMode is 'steer'; engine views & session details expose steerSupported accurately
  assert.equal(ctl.getRunningSendMode(), "steer");
  const listed = ctl.listSessions({ force: true });
  const agRow = listed.sessions.find((s) => s.id === `antigravity:${agSid}`);
  const cxRow = listed.sessions.find((s) => s.id === `codex:${cxSid}`);
  const gmRow = listed.sessions.find((s) => s.id === "gemini:g_run");
  assert.equal(agRow.steerSupported, true);
  assert.equal(cxRow.steerSupported, true);
  assert.equal(gmRow.steerSupported, false);

  // 2. In steer mode, running Antigravity & Codex steer live WITHOUT entering followUpQueues
  const agLiveRes = await ctl.sendToSession({ id: `antigravity:${agSid}`, prompt: "Steer AG now" });
  assert.equal(Boolean(agLiveRes.queued), false);
  assert.equal(agLiveRes.steered, true);
  assert.deepEqual(agSteers, ["Steer AG now"]);

  const cxLiveRes = await ctl.sendToSession({ id: `codex:${cxSid}`, prompt: "Steer CX now" });
  assert.equal(Boolean(cxLiveRes.queued), false);
  assert.equal(cxLiveRes.steered, true);
  assert.deepEqual(cxSteers, ["Steer CX now"]);

  // 3. Non-steerable CLI degrades cleanly into visible followUpQueues
  const gmFallback = await ctl.sendToSession({ id: "gemini:g_run", prompt: "Queue GM", deliveryMode: "steer", steer: true });
  assert.equal(gmFallback.queued, true);
  assert.equal(gmFallback.queuedCount, 1);
  ctl.clearQueue("gemini:g_run");

  // 4. Switch global runningSendMode to 'queue' and verify persistence across controller reload
  assert.deepEqual(ctl.setRunningSendMode("queue"), { ok: true, runningSendMode: "queue" });
  ctl.close();
  ctl = sessionsEntry.createSessionController({
    config: createRuntimeConfig({ cwd: repo, env: { SECRET_KEY: "test-secret", ALLOW_AGENTS: "1" } }),
    agentHub: hub,
    homeDir: home,
    dbPath,
    enableTurnIndexer: false,
  });
  assert.equal(ctl.getRunningSendMode(), "queue");

  // In queue mode, both Antigravity and Codex strictly queue into followUpQueues
  const agQueued1 = await ctl.sendToSession({ id: `antigravity:${agSid}`, prompt: "First queued item" });
  const agQueued2 = await ctl.sendToSession({ id: `antigravity:${agSid}`, prompt: "Second queued item" });
  assert.equal(agQueued1.queued, true);
  assert.equal(agQueued2.queued, true);
  assert.equal(agQueued2.queuedCount, 2);
  assert.equal(agSteers.length, 1);

  const cxQueued = await ctl.sendToSession({ id: `codex:${cxSid}`, prompt: "Queued CX" });
  assert.equal(cxQueued.queued, true);
  assert.equal(cxQueued.queuedCount, 1);
  assert.equal(cxSteers.length, 1);

  // 5. Atomic steerQueuedItem: failed live steer rolls back cleanly without losing or duplicating items
  failAgSteer = true;
  const rolledBack = await ctl.steerQueuedItem({ id: `antigravity:${agSid}` });
  assert.equal(rolledBack.ok, false);
  assert.equal(rolledBack.restored, true);
  assert.equal(rolledBack.queuedCount, 2);
  assert.equal(rolledBack.queuedItems[0].prompt, "First queued item");

  // 6. Atomic steerQueuedItem succeeds when live steer recovers, leaving only second item queued
  failAgSteer = false;
  const steeredFromQ = await ctl.steerQueuedItem({ id: `antigravity:${agSid}` });
  assert.equal(steeredFromQ.ok, true);
  assert.equal(steeredFromQ.steered, true);
  assert.equal(steeredFromQ.fromQueue, true);
  assert.equal(steeredFromQ.queuedCount, 1);
  assert.equal(steeredFromQ.queuedItems[0].prompt, "Second queued item");
  assert.deepEqual(agSteers, ["Steer AG now", "First queued item"]);

  // 7. Waiting guard (806dd18 preservation): permission waiting refuses steer; ask_question answers interaction
  ctl.setRunningSendMode("steer");
  agLiveState = {
    sessionId: agSid,
    trajectoryId: "traj-1",
    runStatus: "CASCADE_RUN_STATUS_WAITING_FOR_USER",
    running: false,
    waiting: true,
    stepIndex: 2,
    pendingPermission: { engine: "antigravity", requestId: "traj-1:2", trajectoryId: "traj-1", stepIndex: 2, interactionType: "permission", title: "Allow read?" },
    pendingQuestion: null,
  };
  await ctl.refreshAntigravityInteraction(agSid, { force: true });
  const waitPermRes = await ctl.sendToSession({ id: `antigravity:${agSid}`, prompt: "Do not steal perm", deliveryMode: "steer", steer: true });
  assert.equal(waitPermRes.queued, true);
  assert.equal(waitPermRes.fallbackReason, "waiting_interaction");
  assert.equal(agSteers.length, 2);

  agLiveState = {
    sessionId: agSid,
    trajectoryId: "traj-1",
    runStatus: "CASCADE_RUN_STATUS_WAITING_FOR_USER",
    running: false,
    waiting: true,
    stepIndex: 3,
    pendingPermission: null,
    pendingQuestion: { engine: "antigravity", requestId: "traj-1:3", trajectoryId: "traj-1", stepIndex: 3, questions: [{ question: "Proceed?", options: [] }] },
  };
  await ctl.refreshAntigravityInteraction(agSid, { force: true });
  const waitAskRes = await ctl.sendToSession({ id: `antigravity:${agSid}`, prompt: "Yes proceed" });
  assert.equal(waitAskRes.ok, true);
  assert.equal(waitAskRes.answeredQuestion, true);
  assert.equal(interactionReplies.length, 1);
  assert.equal(interactionReplies[0].responses[0].writeInResponse, "Yes proceed");
});

test("Issue #46(a): Codex strips new AGENTS.md instructions, preserves SQLite title, filters subagents and internal dirs", async (t) => {
  const { isNoiseProjectPath } = await import("../../src/agents/project-grouping.js");
  const { readCodexSqliteThreads } = await import("../../src/ui/session-index.js");

  // 1. stripInjectedXml strips new Codex AGENTS.md format without "for ..." and standalone <INSTRUCTIONS>
  const newFormat = "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nYou are a helpful coding assistant.\n</INSTRUCTIONS>\n\nFix login button";
  assert.equal(stripInjectedXml(newFormat), "Fix login button");
  assert.equal(stripInjectedXml("<INSTRUCTIONS>Secret rules</INSTRUCTIONS>\nActual question"), "Actual question");
  assert.equal(summarizeTitle("# AGENTS.md instructions\n\n<INSTRUCTIONS>Rules only</INSTRUCTIONS>"), "");

  // 2. isNoiseProjectPath filters .codex and .codex/.chatgpt-projects internal dirs
  assert.equal(isNoiseProjectPath("C:\\Users\\alice\\.codex\\.chatgpt-projects\\g-p-12345"), true);
  assert.equal(isNoiseProjectPath("C:\\Users\\alice\\.codex"), true);

  const home = await makeTempDir(t, "lmcp-issue46-codex-");
  t.after(() => {
    clearSummaryCache();
  });

  const codexDir = path.join(home, ".codex");
  const rolloutDir = path.join(codexDir, "sessions", "2026", "12", "16");
  await mkdir(rolloutDir, { recursive: true });

  const mainSid = "11111111-1111-4111-8111-111111111111";
  const subSid = "22222222-2222-4222-8222-222222222222";
  const internalSid = "33333333-3333-4333-8333-333333333333";
  const projDir = path.join(home, "my-app");
  const internalDir = path.join(home, ".codex", ".chatgpt-projects", "g-p-abc123");
  await mkdir(projDir, { recursive: true });
  await mkdir(internalDir, { recursive: true });

  const mainRollout = path.join(rolloutDir, `rollout-2026-12-16-${mainSid}.jsonl`);
  const subRollout = path.join(rolloutDir, `rollout-2026-12-16-${subSid}.jsonl`);
  const internalRollout = path.join(rolloutDir, `rollout-2026-12-16-${internalSid}.jsonl`);

  await writeFile(
    mainRollout,
    [
      JSON.stringify({ timestamp: "2026-12-16T10:00:00Z", type: "session_meta", payload: { id: mainSid, cwd: projDir, source: "vscode" } }),
      JSON.stringify({
        timestamp: "2026-12-16T10:00:01Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nSystem rules\n</INSTRUCTIONS>" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-16T10:00:02Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Parsed user fallback" }] },
      }),
    ].join("\n") + "\n",
    "utf8"
  );
  await writeFile(
    subRollout,
    [
      JSON.stringify({
        timestamp: "2026-12-16T10:01:00Z",
        type: "session_meta",
        payload: { id: subSid, cwd: projDir, source: { subagent: { thread_spawn: { parent_thread_id: mainSid } } } },
      }),
      JSON.stringify({
        timestamp: "2026-12-16T10:01:01Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Subagent task" }] },
      }),
    ].join("\n") + "\n",
    "utf8"
  );
  await writeFile(
    internalRollout,
    [
      JSON.stringify({ timestamp: "2026-12-16T10:02:00Z", type: "session_meta", payload: { id: internalSid, cwd: internalDir, source: "vscode" } }),
      JSON.stringify({
        timestamp: "2026-12-16T10:02:01Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Internal project prompt" }] },
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  const sqlite = getSqliteSync();
  if (sqlite?.DatabaseSync) {
    const db = new sqlite.DatabaseSync(path.join(codexDir, "state_5.sqlite"));
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT,
        cwd TEXT,
        title TEXT,
        first_user_message TEXT,
        preview TEXT,
        updated_at INTEGER,
        created_at INTEGER,
        archived INTEGER DEFAULT 0,
        source TEXT
      );
    `);
    const nowSec = Math.floor(Date.now() / 1000);
    db.prepare(
      "INSERT INTO threads (id, rollout_path, cwd, title, first_user_message, preview, updated_at, created_at, archived, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)"
    ).run(mainSid, mainRollout, projDir, "Original SQLite Title", "Original SQLite Title", "preview", nowSec, nowSec, "vscode");
    db.prepare(
      "INSERT INTO threads (id, rollout_path, cwd, title, first_user_message, preview, updated_at, created_at, archived, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)"
    ).run(subSid, subRollout, projDir, "", "", "", nowSec, nowSec, JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: mainSid } } }));
    db.prepare(
      "INSERT INTO threads (id, rollout_path, cwd, title, first_user_message, preview, updated_at, created_at, archived, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)"
    ).run(internalSid, internalRollout, internalDir, "Internal Chat", "Internal Chat", "", nowSec, nowSec, "vscode");
    db.close();

    const sqliteThreads = readCodexSqliteThreads(home);
    assert.equal(sqliteThreads.length, 1);
    assert.equal(sqliteThreads[0].sessionId, mainSid);
  }

  const scanned = scanCodexSessions(home);
  assert.equal(scanned.some((s) => s.sessionId === subSid), false);
  assert.equal(scanned.some((s) => s.sessionId === internalSid), false);
  const mainItem = scanned.find((s) => s.sessionId === mainSid);
  assert.ok(mainItem);
  if (sqlite?.DatabaseSync) {
    assert.equal(mainItem.title, "Original SQLite Title");
  } else {
    assert.equal(mainItem.title, "Parsed user fallback");
  }
  const detail = loadCodexSessionDetail(home, mainSid, mainItem);
  assert.ok(detail);
  assert.equal(detail.title, mainItem.title);
});

test("Issue #46(b): running liveTimeline version updates on appendTaskOutput and Codex resolves live rollout dynamically", async (t) => {
  const { resolveSourceFingerprint } = await import("../../src/ui/sessions/controller-helpers.js");
  const { createSessionController } = sessionsEntry;

  const home = await makeTempDir(t, "lmcp-issue46-livever-");
  t.after(() => {
    clearSummaryCache();
  });

  const cfg = createRuntimeConfig({
    cwd: home,
    env: { SECRET_KEY: "test-secret", LOCALMCP_ALLOWED_ROOTS: home },
  });
  const hub = createAgentHub({
    baseDir: path.join(home, "hub"),
    defaultCwd: home,
    homeDir: home,
    providers: new Map(),
  });
  const task = hub.store.createTask({
    engine: "codex",
    mode: "continue",
    prompt: "Run checks",
    cwd: home,
    sessionId: "live-codex-sid-1",
    status: "running",
    pid: process.pid,
    transport: "codex_app_server",
  });
  hub.store.appendTaskOutput(task.taskId, "[cmd] npm test\n");

  const ctl = createSessionController({ config: cfg, agentHub: hub, homeDir: home, uiDb: null });
  t.after(async () => {
    ctl.close?.();
    await hub.close?.();
  });
  const first = ctl.getSessionDetail("codex:live-codex-sid-1");
  assert.equal(first.unchanged, false);
  assert.ok(first.session?.version);
  assert.equal(first.session.timeline.some((x) => String(x.text || "").includes("[cmd] npm test")), true);

  // Appending more output without updating task.lastUpdatedAt MUST change liveVer (no stale unchanged: true)
  hub.store.appendTaskOutput(task.taskId, "[file] src/index.js\nAll passed!\n");
  const second = ctl.getSessionDetail("codex:live-codex-sid-1", { version: first.session.version });
  assert.equal(second.unchanged, false);
  assert.notEqual(second.session?.version, first.session.version);
  assert.equal(second.session.timeline.some((x) => String(x.text || "").includes("All passed!")), true);

  // Dynamically locating Codex rollout-*.jsonl when existing.rolloutPath is not yet populated
  const rolloutDir = path.join(home, ".codex", "sessions", "2026", "12", "16");
  await mkdir(rolloutDir, { recursive: true });
  const rolloutFile = path.join(rolloutDir, "rollout-2026-12-16-live-codex-sid-1.jsonl");
  await writeFile(rolloutFile, JSON.stringify({ type: "session_meta", payload: { id: "live-codex-sid-1", cwd: home } }) + "\n", "utf8");
  const fp = resolveSourceFingerprint(home, "codex", "live-codex-sid-1", { engine: "codex", sessionId: "live-codex-sid-1" });
  assert.equal(fp.sourcePath, rolloutFile);
  assert.ok(fp.size > 0);
});

test("Issue #46(c): isOptimisticConfirmedByServer deduplicates user bubble when server switches to seq=1 liveTimeline", async () => {
  const appCode = await readFile(path.resolve("src/ui/public/app.js"), "utf8");
  const normMatch = appCode.match(/function normalizeOptimisticCompareText\([\s\S]*?\n\}/);
  const fnMatch = appCode.match(/function isOptimisticConfirmedByServer\([\s\S]*?\n\}/);
  assert.ok(normMatch && fnMatch, "Expected optimistic helper functions in src/ui/public/app.js");

  const runHelpers = new Function(`${normMatch[0]}\n${fnMatch[0]}\nreturn { isOptimisticConfirmedByServer };`);
  const { isOptimisticConfirmedByServer } = runHelpers();

  const now = Date.now();
  const opt = {
    text: "请帮我排查线上报错",
    normText: "请帮我排查线上报错",
    baseLastSeq: 53,
    createdAtMs: now,
  };
  // Server enters liveTimeline where seq restarts from 1
  const liveTimeline = [
    { seq: 1, kind: "user", text: "请帮我排查线上报错", time: new Date(now + 200).toISOString() },
    { seq: 2, kind: "assistant", text: "正在排查...", time: new Date(now + 500).toISOString() },
  ];
  assert.equal(isOptimisticConfirmedByServer(opt, liveTimeline, "running"), true);

  // Stale out-of-order history snapshot (much older timestamp) must NOT falsely confirm the new optimistic message
  const staleHistory = [
    { seq: 12, kind: "user", text: "请帮我排查线上报错", time: new Date(now - 300_000).toISOString() },
  ];
  assert.equal(isOptimisticConfirmedByServer(opt, staleHistory, "ready"), false);

  // A long Codex history can combine tail-based synthetic IDs with a newly
  // persisted turn using ordinary IDs. An old high ID must not hide that turn.
  const mixedOpt = { text: "Background delivery", normText: "Background delivery", baseLastSeq: 1_000_000_012, createdAtMs: now };
  const mixedTimeline = [
    { seq: 1_000_000_012, kind: "user", text: "Earlier prompt", time: new Date(now - 60_000).toISOString() },
    { seq: 1280, kind: "user", text: "Background delivery", time: new Date(now + 200).toISOString() },
  ];
  assert.equal(isOptimisticConfirmedByServer(mixedOpt, mixedTimeline, "running"), true);
  assert.equal(isOptimisticConfirmedByServer(mixedOpt, [mixedTimeline[0], { ...mixedTimeline[1], time: new Date(now - 60_000).toISOString() }], "running"), false);
  assert.equal(isOptimisticConfirmedByServer(mixedOpt, [mixedTimeline[0], { ...mixedTimeline[1], text: "Background delivery different" }], "running"), false);
  assert.equal(isOptimisticConfirmedByServer(mixedOpt, [mixedTimeline[0], { ...mixedTimeline[1], text: "Background  delivery" }], "running"), false);
  assert.equal(isOptimisticConfirmedByServer(mixedOpt, [mixedTimeline[0], { ...mixedTimeline[1], time: "" }], "running"), false);
  assert.equal(isOptimisticConfirmedByServer(
    { ...mixedOpt, clientMsgId: "pending-A" },
    [mixedTimeline[0], { ...mixedTimeline[1], clientMsgId: "other-B" }],
    "running"
  ), false, "another client's matching text must not confirm this send");
  assert.equal(isOptimisticConfirmedByServer({ ...mixedOpt, hasAttachments: true }, mixedTimeline, "running"), false);

  // Merged handoff chain timeline: old segment turns (seq 1..10) -> handoff_divider -> new segment seq=1 user turn
  const hofOpt = {
    text: "你能针对上面的内容给我一些建议吗？",
    normText: "你能针对上面的内容给我一些建议吗？",
    baseLastSeq: 10,
    createdAtMs: now,
    afterHandoffDivider: true,
    handoffShortId: "5ef22843",
  };
  const mergedChain = [
    { seq: 1, kind: "user", text: "旧问题" },
    { seq: 10, kind: "assistant", text: "旧回复" },
    { seq: "hdiv:1", kind: "handoff_divider", shortId: "5ef22843" },
    { seq: 1, kind: "user", text: "你能针对上面的内容给我一些建议吗？", handoffShortId: "5ef22843" },
  ];
  assert.equal(isOptimisticConfirmedByServer(hofOpt, mergedChain, "running"), true);
});

test("mixed Codex timeline confirms a restored draft without erasing later edits", async () => {
  const appCode = await readFile(path.resolve("src/ui/public/app.js"), "utf8");
  const extract = (name) => {
    const match = appCode.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
    assert.ok(match, `Missing ${name}`);
    return match[0];
  };
  const setup = new Function(`
    const state = { selectedId: "codex:test", draftBySession: new Map(), pendingClientMsgBySession: new Map(), confirmedClientMsgIdsBySession: new Map(), optimisticMessagesBySession: new Map() };
    const document = { getElementById: () => null };
    const patchComposerSendButton = () => {};
    ${extract("normalizeOptimisticCompareText")}
    ${extract("clearRestoredDraftIfUntouched")}
    ${extract("getSessionOptimisticMessages")}
    ${extract("setSessionOptimisticMessages")}
    ${extract("isOptimisticConfirmedByServer")}
    ${extract("reconcileOptimisticWithServer")}
    return { state, reconcileOptimisticWithServer };
  `);
  const { state, reconcileOptimisticWithServer } = setup();
  const now = Date.now();
  const sid = "codex:test";
  const pending = { clientMsgId: "cm-1", restoredDraft: "Background delivery", baseLastSeq: 1_000_000_012, createdAtMs: now };
  const detail = { id: sid, status: "running", timeline: [
    { seq: 1_000_000_012, kind: "user", text: "Earlier prompt", time: new Date(now - 60_000).toISOString() },
    { seq: 1280, kind: "user", text: "Background delivery", time: new Date(now + 200).toISOString() },
  ] };
  state.pendingClientMsgBySession.set(sid, pending);
  state.draftBySession.set(sid, "Background delivery");
  reconcileOptimisticWithServer(sid, { ...detail, timeline: [detail.timeline[0], { ...detail.timeline[1], clientMsgId: "other-client" }] });
  assert.equal(state.draftBySession.get(sid), "Background delivery");
  assert.equal(state.pendingClientMsgBySession.has(sid), true);
  state.pendingClientMsgBySession.set(sid, { ...pending, hasAttachments: true });
  reconcileOptimisticWithServer(sid, detail);
  assert.equal(state.draftBySession.get(sid), "Background delivery");
  assert.equal(state.pendingClientMsgBySession.has(sid), true);
  state.pendingClientMsgBySession.set(sid, pending);
  reconcileOptimisticWithServer(sid, detail);
  assert.equal(state.draftBySession.get(sid), "");
  assert.equal(state.pendingClientMsgBySession.has(sid), false);

  state.pendingClientMsgBySession.set(sid, pending);
  state.draftBySession.set(sid, "New message being written");
  reconcileOptimisticWithServer(sid, detail);
  assert.equal(state.draftBySession.get(sid), "New message being written");
  assert.equal(state.pendingClientMsgBySession.has(sid), false);
});

test("detail-loader live task fallback renders prompt & output when fresh Codex rollout file only has session_meta", async (t) => {
  const { createSessionController } = sessionsEntry;
  const home = await makeTempDir(t);
  const sid = "fresh-rollout-meta-only-1";
  const rolloutDir = path.join(home, ".codex", "sessions", "2026", "12", "16");
  await mkdir(rolloutDir, { recursive: true });
  const rolloutFile = path.join(rolloutDir, `rollout-2026-12-16T23-24-57-${sid}.jsonl`);
  // Disk file exists with size > 0, but only metadata/task_started and 0 visible turns yet
  await writeFile(
    rolloutFile,
    [
      JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: home, originator: "Codex Desktop" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
    ].join("\n") + "\n",
    "utf8"
  );

  const cfg = createRuntimeConfig({
    cwd: home,
    env: { SECRET_KEY: "test-secret-rollout", LOCALMCP_ALLOWED_ROOTS: home },
  });
  const hub = createAgentHub({
    baseDir: path.join(home, "hub"),
    defaultCwd: home,
    homeDir: home,
    providers: new Map(),
  });
  const task = hub.store.createTask({
    engine: "codex",
    mode: "dispatch",
    prompt: "↪ @handoff/5ef22843\n给我一些优化建议",
    cwd: home,
    sessionId: sid,
    status: "working",
    pid: process.pid,
    transport: "codex_app_server",
  });
  hub.store.appendTaskOutput(task.taskId, "正在分析上下文...\n");

  const dbPath = path.join(home, "ui-cache.sqlite");
  const ctl = createSessionController({ config: cfg, agentHub: hub, homeDir: home, dbPath });
  t.after(async () => {
    ctl.close?.();
    await hub.close?.();
  });

  const beforeFlush = ctl.getSessionDetail(`codex:${sid}`);
  assert.equal(beforeFlush.unchanged, false);
  assert.ok(beforeFlush.session.timeline.some((it) => it.kind === "user" && String(it.text || "").includes("给我一些优化建议")));
  assert.ok(beforeFlush.session.timeline.some((it) => it.kind === "assistant" && String(it.text || "").includes("正在分析上下文")));

  // Once Codex flushes real turns to rollout JSONL, detail-loader seamlessly switches to disk turns without stale SQLite cache
  await writeFile(
    rolloutFile,
    [
      JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: home, originator: "Codex Desktop" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "↪ @handoff/5ef22843\n给我一些优化建议" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "这是落盘后的正式建议。" }] } }),
    ].join("\n") + "\n",
    "utf8"
  );
  hub.store.updateTask(task.taskId, { status: "completed" });
  const afterFlush = ctl.getSessionDetail(`codex:${sid}`, { version: beforeFlush.session.version });
  assert.equal(afterFlush.unchanged, false);
  assert.ok(afterFlush.session.timeline.some((it) => it.kind === "assistant" && String(it.text || "").includes("这是落盘后的正式建议")));
});

test("Status accuracy: steer-only task never supersedes active turn, calibration preserves live/newer disk running, and Agy/Codex/WorkBuddy waiting + statusCounts align", async (t) => {
  clearSummaryCache();
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const { paginateSessionsIndex } = await import("../../src/ui/session-index.js");
  const { openUiDb } = await import("../../src/ui/ui-db.js");

  const home = await makeTempDir(t, "lmcp-status-acc-");
  const repoDir = path.join(home, "repo-status");
  await mkdir(path.join(repoDir, ".git"), { recursive: true });

  // 1. Hub startup reconciliation must NOT let steered:true completed task supersede older working task
  const hubDir = path.join(home, "hub-steer");
  const agSid = "80ca1eb9-5f42-4437-b888-48327e6cf20d";
  const hub1 = createAgentHub({ baseDir: hubDir, defaultCwd: repoDir, homeDir: home, providers: new Map() });
  const origWorking = hub1.store.createTask({
    engine: "antigravity",
    sessionId: agSid,
    prompt: "Initial UI polish task",
    cwd: repoDir,
    pid: null,
    status: "working",
    transport: "agentapi_connectrpc",
  });
  await new Promise((r) => setTimeout(r, 15));
  const steerTask = hub1.store.createTask({
    engine: "antigravity",
    sessionId: agSid,
    prompt: "Steer follow-up",
    cwd: repoDir,
    pid: null,
    status: "working",
    transport: "agentapi_connectrpc",
  });
  hub1.store.updateTask(steerTask.taskId, {
    status: "completed",
    result: { steered: true, sessionId: agSid },
  });
  await hub1.close?.();

  const hub2 = createAgentHub({ baseDir: hubDir, defaultCwd: repoDir, homeDir: home, providers: new Map() });
  t.after(async () => {
    await hub2.close?.();
  });
  assert.equal(
    hub2.store.getTask(origWorking.taskId)?.status,
    "working",
    "steer-only completed task must never supersede an active working task on restart"
  );

  // 2. resolveSessionTaskCalibration must preserve newer disk running AND live-authoritative running even after an older completed task
  const nowMs = Date.now();
  const completedTask = {
    taskId: "t-done-old",
    engine: "antigravity",
    sessionId: agSid,
    status: "completed",
    transport: "agentapi_connectrpc",
    createdAt: new Date(nowMs - 600_000).toISOString(),
    lastUpdatedAt: new Date(nowMs - 300_000).toISOString(),
  };
  const diskRunningCal = resolveSessionTaskCalibration(
    { acpManager: null },
    () => {},
    [completedTask],
    { engine: "antigravity", available: true, desktopRunning: true },
    { status: "running", sourcePath: "/tmp/transcript.jsonl", sourceMtimeMs: nowMs - 5_000, _logTerminalDone: false },
    nowMs
  );
  assert.equal(diskRunningCal.effStatus, "running");

  const liveRunningCal = resolveSessionTaskCalibration(
    { acpManager: null },
    () => {},
    [completedTask],
    { engine: "antigravity", available: true, desktopRunning: true },
    { status: "running", _liveAuthoritative: true, sourceMtimeMs: nowMs - 400_000 },
    nowMs
  );
  assert.equal(liveRunningCal.effStatus, "running");

  // 3. Antigravity: GENERIC DONE clears ask_question pending state; live daemon + conversation_summaries.db keeps >85s silent RUNNING accurate
  const agAskedAndAnswered = parseAntigravityEntries(
    {
      headLines: [JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", content: "Plan", status: "DONE" })],
      tailLines: [
        JSON.stringify({
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Choose one",
          tool_calls: [{ name: "ask_question", args: { questions: [{ question: "Option?", options: ["A", "B"] }] } }],
        }),
        JSON.stringify({
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          content: "Created At: 2026-12-16T23:00:00+08:00\nA1: A",
        }),
      ],
    },
    { id: "ag-answered-1", logFile: "/tmp/ag-ans.jsonl", mtimeMs: nowMs - 2000, size: 120, needFull: false }
  );
  assert.equal(agAskedAndAnswered.status, "running");
  assert.equal(agAskedAndAnswered.pendingQuestion, undefined);

  const agQuietSid = "99999999-1111-4222-8333-444444444441";
  const agQuietLog = path.join(home, ".gemini", "antigravity", "brain", agQuietSid, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(agQuietLog), { recursive: true });
  await writeFile(
    agQuietLog,
    [
      JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", content: "Long compile", status: "DONE" }),
      JSON.stringify({ source: "MODEL", type: "GENERIC", status: "DONE", content: "read ok" }),
    ].join("\n") + "\n",
    "utf8"
  );
  const fiveMinAgo = new Date(nowMs - 5 * 60_000);
  await utimes(agQuietLog, fiveMinAgo, fiveMinAgo);
  await mkdir(path.join(home, ".gemini", "antigravity", "daemon"), { recursive: true });
  await writeFile(
    path.join(home, ".gemini", "antigravity", "daemon", "hub_test.json"),
    JSON.stringify({ pid: process.pid, httpPort: 59991, csrfToken: "tok" }),
    "utf8"
  );
  const agDb = new DatabaseSync(path.join(home, ".gemini", "antigravity", "conversation_summaries.db"));
  agDb.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, killed INTEGER, status TEXT, last_modified_time TEXT, step_count INTEGER)"
  );
  agDb
    .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, '', 0, 0, ?, ?, 20)")
    .run(agQuietSid, "Quiet Running AG", "preview", JSON.stringify([`file:///${repoDir.replaceAll("\\", "/")}`]), "CASCADE_RUN_STATUS_RUNNING", new Date(nowMs - 1000).toISOString());
  agDb.close();
  const agScanned = scanAntigravitySessions(home);
  const quietHit = agScanned.find((s) => s.sessionId === agQuietSid);
  assert.equal(quietHit?.status, "running", "live Antigravity DB RUNNING must stay running beyond 85s transcript silence");
  assert.equal(quietHit?.canStop, true);

  // 4. Codex: task_started -> running, turn_aborted -> ready, request_user_input (title-only) -> waiting + pendingQuestion
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "16");
  await mkdir(codexDir, { recursive: true });
  const codexWaitSid = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbb1";
  const codexAbortSid = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbb2";
  const codexRunSid = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbb3";
  await writeFile(
    path.join(codexDir, `rollout-2026-12-16-${codexWaitSid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", payload: { id: codexWaitSid, cwd: repoDir } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_ask_codex_1",
          arguments: JSON.stringify({ questions: [{ title: "确认是否继续发布？" }] }),
        },
      }),
    ].join("\n") + "\n",
    "utf8"
  );
  await writeFile(
    path.join(codexDir, `rollout-2026-12-16-${codexAbortSid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", payload: { id: codexAbortSid, cwd: repoDir } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
      JSON.stringify({ type: "response_item", payload: { type: "reasoning", summary: [{ text: "thinking" }] } }),
      JSON.stringify({ type: "event_msg", payload: { type: "turn_aborted", reason: "interrupted" } }),
    ].join("\n") + "\n",
    "utf8"
  );
  await writeFile(
    path.join(codexDir, `rollout-2026-12-16-${codexRunSid}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", payload: { id: codexRunSid, cwd: repoDir } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "Old turn done" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
    ].join("\n") + "\n",
    "utf8"
  );
  const codexScanned = scanCodexSessions(home);
  const cxWait = codexScanned.find((s) => s.sessionId === codexWaitSid);
  const cxAbort = codexScanned.find((s) => s.sessionId === codexAbortSid);
  const cxRun = codexScanned.find((s) => s.sessionId === codexRunSid);
  assert.equal(cxWait?.status, "waiting");
  assert.equal(cxWait?.pendingQuestion?.engine, "codex");
  assert.equal(cxWait?.pendingQuestion?.questions?.[0]?.question, "确认是否继续发布？");
  assert.equal(cxAbort?.status, "ready");
  assert.equal(cxAbort?._logTerminalDone, true);
  assert.equal(cxRun?.status, "running");

  // 5. WorkBuddy/CodeBuddy: JSONL AskUserQuestion -> waiting, open function_call + heartbeat -> running, completed message -> ready
  const cbProjDir = path.join(home, ".codebuddy", "projects", "demo-proj");
  const cbSessDir = path.join(home, ".codebuddy", "sessions");
  await mkdir(cbProjDir, { recursive: true });
  await mkdir(cbSessDir, { recursive: true });
  const wbWaitSid = "wb-wait-1";
  const wbRunSid = "wb-run-1";
  const wbDoneSid = "wb-done-1";
  await writeFile(
    path.join(cbProjDir, `${wbWaitSid}.jsonl`),
    [
      JSON.stringify({ type: "message", role: "user", cwd: repoDir, content: "帮我检查部署" }),
      JSON.stringify({
        type: "function_call",
        callId: "cb_ask_1",
        name: "AskUserQuestion",
        arguments: JSON.stringify({ questions: [{ question: "选择目标环境", options: ["Staging", "Prod"] }] }),
      }),
    ].join("\n") + "\n",
    "utf8"
  );
  const wbRunFile = path.join(cbProjDir, `${wbRunSid}.jsonl`);
  await writeFile(
    wbRunFile,
    [
      JSON.stringify({ type: "message", role: "user", cwd: repoDir, content: "跑全量构建" }),
      JSON.stringify({ type: "function_call", callId: "cb_bash_1", name: "Bash", arguments: "{\"command\":\"npm test\"}" }),
    ].join("\n") + "\n",
    "utf8"
  );
  await utimes(wbRunFile, fiveMinAgo, fiveMinAgo);
  await writeFile(
    path.join(cbSessDir, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: wbRunSid, lastHeartbeat: nowMs, kind: "interactive" }),
    "utf8"
  );
  await writeFile(
    path.join(cbProjDir, `${wbDoneSid}.jsonl`),
    [
      JSON.stringify({ type: "message", role: "user", cwd: repoDir, content: "总结改动" }),
      JSON.stringify({ type: "message", role: "assistant", status: "completed", content: "已完成总结。" }),
    ].join("\n") + "\n",
    "utf8"
  );
  const wbScanned = scanWorkBuddySessions(home);
  const wbW = wbScanned.find((s) => s.sessionId === wbWaitSid);
  const wbR = wbScanned.find((s) => s.sessionId === wbRunSid);
  const wbD = wbScanned.find((s) => s.sessionId === wbDoneSid);
  assert.equal(wbW?.status, "waiting");
  assert.equal(wbW?.pendingQuestion?.engine, "workbuddy");
  assert.equal(wbW?.pendingQuestion?.questions?.[0]?.question, "选择目标环境");
  assert.equal(wbR?.status, "running");
  assert.equal(wbD?.status, "ready");

  // 6. Status totals (statusCounts, engineStatusCounts, projectGroups) agree between paginateSessionsIndex & uiDb.querySessions
  const allCombined = [...agScanned, ...codexScanned, ...wbScanned];
  const projects = [{ name: "repo-status", path: repoDir, inAllowedRoots: true }];
  const memPaged = paginateSessionsIndex(allCombined, projects, { view: "projects", nowMs });
  assert.equal(memPaged.stats.statusCounts.running, 3); // agQuiet + codexRun + wbRun
  assert.equal(memPaged.stats.statusCounts.waiting, 2); // codexWait + wbWait
  assert.equal(memPaged.stats.statusCounts.active, 5);
  assert.equal(memPaged.stats.statusCounts.ready, 2); // codexAbort + wbDone
  assert.equal(memPaged.stats.statusCounts.all, 7);
  assert.equal(memPaged.stats.engineStatusCounts.antigravity.running, 1);
  assert.equal(memPaged.stats.engineStatusCounts.codex.waiting, 1);
  assert.equal(memPaged.stats.engineStatusCounts.codex.running, 1);
  assert.equal(memPaged.stats.engineStatusCounts.codex.ready, 1);
  assert.equal(memPaged.stats.engineStatusCounts.workbuddy.waiting, 1);
  assert.equal(memPaged.stats.engineStatusCounts.workbuddy.running, 1);
  assert.equal(memPaged.stats.engineStatusCounts.workbuddy.ready, 1);

  const memWaitingOnly = paginateSessionsIndex(allCombined, projects, { view: "projects", statusFilter: "waiting", nowMs });
  assert.equal(memWaitingOnly.sessions.length, 2);
  assert.equal(memWaitingOnly.stats.statusCounts.all, 7, "statusCounts keeps full scope breakdown when statusFilter is active");

  const db = openUiDb(path.join(home, "ui-status.sqlite"));
  t.after(() => db?.close());
  db.upsertSessions(memPaged.sessions.map((s) => ({ ...s, projectKey: memPaged.stats.projectGroups[0].key, projectName: "repo-status", projectPath: repoDir })));
  const dbPaged = db.querySessions(projects, { view: "projects", nowMs });
  assert.deepEqual(dbPaged.stats.statusCounts, memPaged.stats.statusCounts);
  assert.deepEqual(dbPaged.stats.engineStatusCounts, memPaged.stats.engineStatusCounts);
  assert.equal(dbPaged.stats.projectGroups[0].runningCount, 3);
  assert.equal(dbPaged.stats.projectGroups[0].waitingCount, 2);
  assert.equal(dbPaged.stats.projectGroups[0].activeCount, 5);
  assert.equal(dbPaged.stats.projectGroups[0].readyCount, 2);
  // Waiting sessions sort ahead of running sessions
  assert.equal(dbPaged.sessions[0].status, "waiting");

  // 7. Full controller ensureFreshLiveStatuses syncs batch live Antigravity RUNNING/WAITING/IDLE into uiDb BEFORE querySessions
  const ctlHome = await makeTempDir(t, "lmcp-ctl-live-");
  const ctlRepo = path.join(ctlHome, "ctl-repo");
  await mkdir(path.join(ctlRepo, ".git"), { recursive: true });
  const liveRunSid = "aaaaaaaa-0000-4000-8000-000000000001";
  const liveWaitSid = "aaaaaaaa-0000-4000-8000-000000000002";
  const liveIdleSid = "aaaaaaaa-0000-4000-8000-000000000003";
  for (const [sid, line] of [
    [liveRunSid, { source: "MODEL", type: "GENERIC", status: "DONE", content: "quiet long step" }],
    [liveWaitSid, { source: "MODEL", type: "GENERIC", status: "DONE", content: "waiting approval" }],
    [liveIdleSid, { source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "just stopped" }],
  ]) {
    const lp = path.join(ctlHome, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs", "transcript.jsonl");
    await mkdir(path.dirname(lp), { recursive: true });
    await writeFile(
      lp,
      [JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: `Prompt ${sid.slice(-1)}` }), JSON.stringify(line)].join("\n") + "\n",
      "utf8"
    );
    if (sid !== liveIdleSid) {
      await utimes(lp, fiveMinAgo, fiveMinAgo);
    }
  }
  const ctlCfg = createRuntimeConfig({
    cwd: ctlRepo,
    env: { SECRET_KEY: "test-secret", LOCALMCP_ALLOWED_ROOTS: ctlRepo, LOCALMCP_INLINE_SNAPSHOT_SYNC: "1" },
  });
  const fakeAgProvider = {
    name: "antigravity",
    probe: () => ({ engine: "antigravity", available: true, running: true, desktopRunning: true, supportsPush: true, foregroundPush: true }),
    getAllLiveStatuses: async () => ({
      fetchedAt: Date.now() + 5_000,
      bySessionId: new Map([
        [liveRunSid, { sessionId: liveRunSid, running: true, waiting: false, idle: false, runStatus: "CASCADE_RUN_STATUS_RUNNING" }],
        [
          liveWaitSid,
          {
            sessionId: liveWaitSid,
            running: false,
            waiting: true,
            idle: false,
            runStatus: "CASCADE_RUN_STATUS_RUNNING",
            pendingQuestion: {
              engine: "antigravity",
              requestId: "req-q-1",
              questions: [{ question: "Proceed with rollout?", options: [{ id: "y", label: "Yes" }] }],
            },
          },
        ],
        [liveIdleSid, { sessionId: liveIdleSid, running: false, waiting: false, idle: true, runStatus: "CASCADE_RUN_STATUS_IDLE" }],
      ]),
    }),
  };
  const ctlHub = createAgentHub({
    baseDir: path.join(ctlHome, "hub"),
    defaultCwd: ctlRepo,
    homeDir: ctlHome,
    providers: new Map([["antigravity", fakeAgProvider]]),
  });
  const ctlDb = openUiDb(path.join(ctlHome, "ui.sqlite"));
  const ctl = sessionsEntry.createSessionController({
    config: ctlCfg,
    agentHub: ctlHub,
    homeDir: ctlHome,
    uiDb: ctlDb,
    enableTurnIndexer: false,
  });
  t.after(async () => {
    ctl.close?.();
    ctlDb?.close();
    await ctlHub.close?.();
  });
  await ctl.ensureFreshLiveStatuses({ maxWaitMs: 500, force: true });
  const listed = ctl.listSessions({ view: "legacy" });
  const sRun = listed.sessions.find((s) => s.sessionId === liveRunSid);
  const sWait = listed.sessions.find((s) => s.sessionId === liveWaitSid);
  const sIdle = listed.sessions.find((s) => s.sessionId === liveIdleSid);
  assert.equal(sRun?.status, "running");
  assert.equal(sWait?.status, "waiting");
  assert.equal(sWait?.pendingQuestion?.questions?.[0]?.question, "Proceed with rollout?");
  assert.equal(sIdle?.status, "ready", "live IDLE must downgrade stale disk running to ready");
  assert.equal(listed.stats.statusCounts.running, 1);
  assert.equal(listed.stats.statusCounts.waiting, 1);
  assert.equal(listed.stats.statusCounts.ready, 1);
  assert.equal(listed.stats.statusCounts.active, 2);
  const activeOnly = ctl.listSessions({ view: "legacy", runningOnly: true });
  assert.equal(activeOnly.sessions.length, 2, "runningOnly must include both running and waiting sessions");
});

test("stopSession and stale respondToPermission invalidate both Antigravity live caches immediately", async (t) => {
  const ctlHome = await makeTempDir(t, "ag-cache-inval-");
  const ctlRepo = path.join(ctlHome, "repo");
  await mkdir(path.join(ctlRepo, ".git"), { recursive: true });
  const waitSid = "b18cfe98-22ae-4122-a823-e59b4cff16d8";
  const lp = path.join(ctlHome, ".gemini", "antigravity", "brain", waitSid, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(lp), { recursive: true });
  await writeFile(
    lp,
    [
      JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Sync engine count" }),
      JSON.stringify({ source: "MODEL", type: "GENERIC", status: "DONE", content: "waiting approval" }),
    ].join("\n") + "\n",
    "utf8"
  );

  let remoteWaiting = true;
  const fakeAgProvider = {
    probe: () => ({ engine: "antigravity", installed: true, available: true, running: true }),
    getAllLiveStatuses: async () => ({
      fetchedAt: Date.now(),
      bySessionId: new Map([
        [
          waitSid,
          remoteWaiting
            ? {
                sessionId: waitSid,
                trajectoryId: "traj-wait-1",
                stepIndex: 6,
                running: false,
                waiting: true,
                idle: false,
                runStatus: "CASCADE_RUN_STATUS_RUNNING",
                pendingPermission: {
                  engine: "antigravity",
                  requestId: "traj-wait-1:6",
                  trajectoryId: "traj-wait-1",
                  stepIndex: 6,
                  interactionType: "permission",
                  title: "Allow read access to this path?",
                },
              }
            : {
                sessionId: waitSid,
                running: false,
                waiting: false,
                idle: true,
                runStatus: "CASCADE_RUN_STATUS_IDLE",
              },
        ],
      ]),
    }),
    getLiveInteraction: async () =>
      remoteWaiting
        ? {
            sessionId: waitSid,
            trajectoryId: "traj-wait-1",
            stepIndex: 6,
            running: false,
            waiting: true,
            idle: false,
            runStatus: "CASCADE_RUN_STATUS_RUNNING",
            pendingPermission: {
              engine: "antigravity",
              requestId: "traj-wait-1:6",
              trajectoryId: "traj-wait-1",
              stepIndex: 6,
              interactionType: "permission",
              title: "Allow read access to this path?",
            },
          }
        : {
            sessionId: waitSid,
            running: false,
            waiting: false,
            idle: true,
            runStatus: "CASCADE_RUN_STATUS_IDLE",
            pendingPermission: null,
            pendingQuestion: null,
          },
    cancel: async () => {
      remoteWaiting = false;
      return { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" };
    },
    respondToInteraction: async () => {
      remoteWaiting = false;
      return { ok: false, stale: true, code: "interaction_expired", error: "当前审批请求已失效或已被中断，已刷新会话状态" };
    },
  };

  const ctlCfg = createRuntimeConfig({ cwd: ctlRepo, env: { SECRET_KEY: "test-secret", ALLOW_AGENTS: "1" } });
  const ctlHub = createAgentHub({
    baseDir: path.join(ctlHome, "hub"),
    defaultCwd: ctlRepo,
    homeDir: ctlHome,
    providers: new Map([["antigravity", fakeAgProvider]]),
  });
  const { openUiDb } = await import("../../src/ui/ui-db.js");
  const ctlDb = openUiDb(path.join(ctlHome, "ui.sqlite"));
  const ctl = sessionsEntry.createSessionController({
    config: ctlCfg,
    agentHub: ctlHub,
    homeDir: ctlHome,
    uiDb: ctlDb,
    enableTurnIndexer: false,
  });
  t.after(async () => {
    ctl.close?.();
    ctlDb?.close();
    await ctlHub.close?.();
  });

  // 1. Prime antigravityAllLiveCache with waiting permission on step 6
  await ctl.ensureFreshLiveStatuses({ maxWaitMs: 500, force: true });
  let listed = ctl.listSessions({ view: "legacy" });
  let item = listed.sessions.find((s) => s.sessionId === waitSid);
  assert.equal(item?.status, "waiting");
  assert.equal(item?.pendingPermission?.stepIndex, 6);

  // 2. Stale respondToPermission must clear BOTH live caches and refresh immediately
  await assert.rejects(
    () =>
      ctl.respondToPermission({
        id: `antigravity:${waitSid}`,
        trajectoryId: "traj-wait-1",
        stepIndex: 6,
        interactionType: "permission",
        optionId: "allow_once",
        allow: true,
      }),
    /已失效/
  );
  listed = ctl.listSessions({ view: "legacy" });
  item = listed.sessions.find((s) => s.sessionId === waitSid);
  assert.equal(item?.status, "ready");
  assert.equal(item?.pendingPermission ?? null, null);

  // 3. Re-prime waiting state and verify stopSession immediately clears batch cache & pendingPermission
  remoteWaiting = true;
  await ctl.ensureFreshLiveStatuses({ maxWaitMs: 500, force: true });
  listed = ctl.listSessions({ view: "legacy" });
  item = listed.sessions.find((s) => s.sessionId === waitSid);
  assert.equal(item?.status, "waiting");
  assert.equal(item?.pendingPermission?.stepIndex, 6);

  const stopRes = await ctl.stopSession({ id: `antigravity:${waitSid}` });
  assert.equal(stopRes.stopped, true);
  listed = ctl.listSessions({ view: "legacy" });
  item = listed.sessions.find((s) => s.sessionId === waitSid);
  assert.equal(item?.status, "ready");
  assert.equal(item?.pendingPermission ?? null, null);
});

test("Stage commentary preserves full text up to 1200 chars when settled and stepDetailStore resolves older unchanged rows across SQLite version advances", async (t) => {
  const { stripTimelineStepPayloads, createStepDetailStore } = await import("../../src/ui/step-details.js");
  const { foldTimelineItems } = await import("../../src/ui/turn-folding.js");

  const mediumCommentary =
    "已查明根因：你在群「测试1」里派发给 `@antigravity` 的任务（`tsk_23db9f9dabf7838f`）在 SSH 检查期间把长命令切入了后台任务（`task-67`），Antigravity 按机制先回了一句过渡播报等待唤醒；但 LocalMCP 的 Antigravity 状态判定只看最后一条无工具调用的 `PLANNER_RESPONSE` 与顶层 `CASCADE_RUN_STATUS_IDLE`，提前 2 分钟误判为已完成并解绑，导致它随后真正查明并修好订阅源后的最终答复没有同步回群聊。\n\n我现在先在独立 Worktree（`local-mcp-wt-ag-bg-task-wait`）中准备环境，并同步修复相关解析与测试。";
  assert.ok(mediumCommentary.length > 240 && mediumCommentary.length < 1200);

  const hugeCommentary = `${mediumCommentary}\n\n${"补充排查日志与堆栈详情。".repeat(120)}`;
  assert.ok(hugeCommentary.length > 1400);

  const folded = foldTimelineItems(
    [
      { kind: "user", text: "举个例子 它最后没回我啊", time: "2026-12-18T01:20:00Z" },
      { kind: "assistant", text: mediumCommentary.slice(0, 180), isStageReply: true, time: "2026-12-18T01:21:00Z" },
      { kind: "assistant", text: mediumCommentary.slice(180), isStageReply: true, time: "2026-12-18T01:21:05Z" },
      { kind: "tool", name: "read_file", arguments: { Path: "a.js" }, output: "ok", status: "ok", time: "2026-12-18T01:21:10Z" },
      { kind: "assistant", text: hugeCommentary, isStageReply: true, time: "2026-12-18T01:21:20Z" },
      { kind: "tool", name: "read_file", arguments: { Path: "b.js" }, output: "ok", status: "ok", time: "2026-12-18T01:21:30Z" },
      { kind: "assistant", text: "最终答复已完成。", isStageReply: false, time: "2026-12-18T01:22:00Z" },
    ],
    { sessionStatus: "ready" }
  );

  const pg = folded.find((x) => x.kind === "process_group");
  assert.ok(pg && pg.settled === true);
  const rawNotes = pg.steps.filter((s) => s.stepKind === "commentary");
  assert.equal(rawNotes.length, 2);
  // Consecutive merged commentary must keep a full 520-char preview instead of 140-char headline
  assert.ok(rawNotes[0].preview.length > 240, `Expected merged commentary preview > 240, got ${rawNotes[0].preview.length}`);
  assert.equal(rawNotes[0].hasDetail, true);

  const { timeline: slim, detailsByStepId } = stripTimelineStepPayloads(folded);
  const slimNotes = slim.find((x) => x.kind === "process_group").steps.filter((s) => s.stepKind === "commentary");
  // Medium commentary (<= 1200 chars) stays inline in full even after turn settles (never chopped at 240 chars)
  assert.equal(slimNotes[0].hasDetail, false);
  assert.ok(slimNotes[0].text.includes("最终答复没有同步回群聊"), "Medium settled commentary must keep full text inline");
  // Huge commentary (> 1200 chars) strips inline text with 520-char preview and stores full detail
  assert.equal(slimNotes[1].hasDetail, true);
  assert.equal(slimNotes[1].text, undefined);
  assert.equal(detailsByStepId.get(slimNotes[1].stepId)?.text, hugeCommentary);

  // SQLite step_details version skew test: older unchanged step keeps row.version=v1 while newer step writes v2
  const tmpDir = await makeTempDir(t);
  const dbPath = path.join(tmpDir, "step-skew.sqlite");
  const writer = createStepDetailStore({ dbPath });
  const sid = "antigravity:test-step-skew";
  writer.saveSessionSteps(
    sid,
    "1000:100:2:running:0:1:hard::",
    new Map([["g0_note_66", { stepId: "g0_note_66", stepKind: "commentary", text: hugeCommentary, payloadBytes: 2000 }]])
  );
  // Advance version with a second new step while g0_note_66 remains unchanged (disk-write-guard keeps v1 on g0_note_66)
  await new Promise((r) => setTimeout(r, 15));
  const v2 = "2000:200:3:ready:0:0:hard::";
  writer.saveSessionSteps(
    sid,
    v2,
    new Map([
      ["g0_note_66", { stepId: "g0_note_66", stepKind: "commentary", text: hugeCommentary, payloadBytes: 2000 }],
      ["g0_step_96", { stepId: "g0_step_96", stepKind: "tool", name: "read_file", outputPreview: "ok", payloadBytes: 10 }],
    ])
  );
  writer.close();

  // Reopen with cold memory cache: getSessionVersion must return latest v2 and getStepDetail must hit g0_note_66 at v2
  const reader = createStepDetailStore({ dbPath });
  t.after(() => reader.close());
  assert.equal(reader.getSessionVersion(sid), v2);
  const loadedOldNote = reader.getStepDetail(sid, "g0_note_66", v2);
  assert.ok(loadedOldNote, "Unchanged older step g0_note_66 must resolve against latest flushed session version v2");
  assert.equal(loadedOldNote.text, hugeCommentary);
  // Mismatched unknown version must still miss so detail-loader re-parses stale caches
  assert.equal(reader.getStepDetail(sid, "g0_note_66", "9999:999:4:ready:0:0:hard::"), null);
  // Versionless lookup (fallback for steps shifted out of latest 48-step window) must succeed
  assert.equal(reader.getStepDetail(sid, "g0_note_66", "")?.text, hugeCommentary);
});

test("applyOptimisticSendState is strictly idempotent when SSE confirms user message before HTTP send ACK returns", async () => {
  const appCode = await readFile(path.resolve("src/ui/public/app.js"), "utf8");
  const extractFn = (name) => {
    const m = appCode.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
    assert.ok(m, `Missing function ${name} in src/ui/public/app.js`);
    return m[0];
  };
  const harness = new Function(`
    let nextOptimisticMsgSeq = 1;
    const HTTP_HANDOFF_TIMEOUT_MS = 45000;
    const state = {
      activeDetail: null,
      engines: [{ engine: "antigravity", stopMode: "hard" }],
      optimisticMessagesBySession: new Map(),
      confirmedClientMsgIdsBySession: new Map(),
      selectedAskOptionsBySession: new Set(),
      sessions: [],
      stopping: false,
    };
    const wbCopy = () => ({});
    const engineLabel = (e) => e;
    const putDetailCache = () => {};
    const scheduleAdaptiveBackupPoll = () => {};
    ${extractFn("normalizeOptimisticCompareText")}
    ${extractFn("getSessionOptimisticMessages")}
    ${extractFn("setSessionOptimisticMessages")}
    ${extractFn("removeOptimisticMessage")}
    ${extractFn("isOptimisticConfirmedByServer")}
    ${extractFn("reconcileOptimisticWithServer")}
    ${extractFn("buildOptimisticAttachmentsSnapshot")}
    ${extractFn("applyOptimisticSendState")}
    return { state, applyOptimisticSendState, reconcileOptimisticWithServer, getSessionOptimisticMessages, isOptimisticConfirmedByServer };
  `);
  const { state, applyOptimisticSendState, reconcileOptimisticWithServer, getSessionOptimisticMessages, isOptimisticConfirmedByServer } = harness();

  const sid = "antigravity:uibug-live";
  const now = Date.now();
  const atts = [
    { kind: "image", name: "image.png", mimeType: "image/png", path: ".local-mcp-uploads/att_2c9523c61163270c-image.png" },
    { kind: "image", name: "image.png", mimeType: "image/png", path: ".local-mcp-uploads/att_3adce27f6cd02b96-image.png" },
  ];
  const rawPayload = { prompt: "没显示完全", restoreSnapshot: { attachments: atts } };

  state.activeDetail = {
    id: sid,
    engine: "antigravity",
    status: "running",
    timeline: [
      { seq: 10, kind: "user", text: "uibug", time: new Date(now - 60_000).toISOString() },
      { seq: 11, kind: "assistant", text: "正在运行测试...", time: new Date(now - 10_000).toISOString() },
    ],
  };

  // 1. Pre-POST optimistic append while session is running
  const createdOptId = applyOptimisticSendState(sid, "没显示完全", null, rawPayload, {
    clientMsgId: "cm_test_1",
    baseLastSeq: 11,
    createdAtMs: now,
  });
  assert.ok(createdOptId, "Pre-POST should create one optimistic bubble");
  assert.equal(getSessionOptimisticMessages(sid).length, 1);
  assert.equal(state.activeDetail.timeline.filter((t) => t.kind === "user" && t.text === "没显示完全").length, 1);

  // 2. While HTTP POST is still in-flight, SSE delivers persisted user turn (seq 12) + live process_group (seq 13)
  const serverSnapshot = {
    id: sid,
    engine: "antigravity",
    status: "running",
    timeline: [
      { seq: 10, kind: "user", text: "uibug", time: new Date(now - 60_000).toISOString() },
      { seq: 11, kind: "assistant", text: "正在运行测试...", time: new Date(now - 10_000).toISOString() },
      { seq: 12, kind: "user", text: "没显示完全", attachments: atts, time: new Date(now + 200).toISOString() },
      { seq: 13, kind: "process_group", active: true, steps: [], time: new Date(now + 400).toISOString() },
    ],
  };
  state.activeDetail = reconcileOptimisticWithServer(sid, serverSnapshot);
  assert.equal(getSessionOptimisticMessages(sid).length, 0, "SSE must confirm and prune pre-POST optimistic bubble");
  assert.equal(state.activeDetail.timeline.filter((t) => t.kind === "user" && t.text === "没显示完全").length, 1);

  // 3. HTTP POST finally resolves with ACK -> must NOT resurrect a second "投递中..." bubble!
  const postAckId = applyOptimisticSendState(
    sid,
    "没显示完全",
    { ok: true, taskId: "tsk_1", stopMode: "hard", remoteStopSupported: true, canStop: true },
    rawPayload,
    { existingOptId: createdOptId, isAckUpdate: true, clientMsgId: "cm_test_1", baseLastSeq: 11, createdAtMs: now }
  );
  assert.equal(postAckId, "", "Post-ACK after SSE confirmation must NOT create a duplicate optimistic bubble");
  assert.equal(getSessionOptimisticMessages(sid).length, 0);
  assert.equal(
    state.activeDetail.timeline.filter((t) => t.kind === "user" && t.text === "没显示完全").length,
    1,
    "Timeline must contain exactly one user bubble for the sent message"
  );

  // 4. Even in likelyQueue / steer fallback (no pre-POST optId), pre-POST baseLastSeq prevents duplicating an already-persisted turn
  const steerDupId = applyOptimisticSendState(
    sid,
    "没显示完全",
    { ok: true, taskId: "tsk_1" },
    rawPayload,
    { clientMsgId: "cm_test_2", baseLastSeq: 11, createdAtMs: now }
  );
  assert.equal(steerDupId, "", "Immediate post-ACK fallback must skip pushing when server timeline already confirmed turn after baseLastSeq");
  assert.equal(getSessionOptimisticMessages(sid).length, 0);

  // 5. Attachment path matching confirms even when text was empty or rewritten
  assert.equal(
    isOptimisticConfirmedByServer(
      { text: "", normText: "", attachments: [atts[0]], baseLastSeq: 11, createdAtMs: now },
      serverSnapshot.timeline,
      "running"
    ),
    true
  );
});

test("Desktop embed shell preserves ?embed=desktop across URL sync and compact sidebar time formatter stays concise", async () => {
  const appCode = await readFile(path.resolve("src/ui/public/app.js"), "utf8");
  const navCode = await readFile(path.resolve("src/ui/public/mobile-nav-helpers.js"), "utf8");
  assert.match(appCode, /sessionStorage\?\.setItem\("lmcp_embed_shell", "desktop"\)/);
  assert.match(appCode, /function withDesktopEmbedQuery\(/);
  assert.match(appCode, /const targetPath = withDesktopEmbedQuery\(buildSessionUrl\(session\)\);/);
  assert.match(navCode, /embed=desktop/);

  const timeMatch = appCode.match(/function formatCompactSidebarTime\([\s\S]*?\n\}/);
  assert.ok(timeMatch, "Expected formatCompactSidebarTime helper in app.js");
  const runTime = new Function(`const UI_COPY = { time: { justNow: "刚刚" } }; ${timeMatch[0]} return formatCompactSidebarTime;`);
  const fmt = runTime();
  const now = Date.now();
  assert.equal(fmt(new Date(now - 10_000).toISOString()), "刚刚");
  assert.equal(fmt(new Date(now - 6 * 60_000).toISOString()), "6m");
  assert.equal(fmt(new Date(now - 3 * 3600_000).toISOString()), "3h");
  assert.equal(fmt(new Date(now - 2 * 86400_000).toISOString()), "2d");
});

test("Issue #62: DSH respondToPermission refuses queue fallback, hides unsupported UI actions, and formats targetAgent cleanly", async (t) => {
  const ctlHome = await makeTempDir(t, "dsh-perm-fix-");
  const ctlRepo = path.join(ctlHome, "repo");
  const sid = "session-12345678-aaaa-bbbb-cccc-111122223333";
  await mkdir(path.join(ctlRepo, ".git"), { recursive: true });
  await mkdir(path.join(ctlHome, ".dsh", "sessions", "ws1", sid), { recursive: true });
  await writeFile(path.join(ctlHome, ".dsh", "sessions", "ws1", sid, "session.v4.jsonl.zstd"), "stub", "utf8");
  await mkdir(path.join(ctlHome, ".dsh", "storages", "session_projcache", "sessions"), { recursive: true });
  await writeFile(
    path.join(ctlHome, ".dsh", "storages", "session_projcache", "sessions", `${sid}.json`),
    JSON.stringify({ record: { identity: { cwd: ctlRepo }, rows: { title: { val: { title: "DSH Test" } } } } }),
    "utf8"
  );

  const pushCalls = [];
  const fakeDshProvider = {
    probe: () => ({ engine: "dsh", installed: true, available: true, running: true, transport: "dsh_http", supportsPush: true }),
    pushMessage: async (opts) => { pushCalls.push(opts); return { delivered: true, transport: "dsh_http", sessionId: sid }; },
  };
  const ctlCfg = createRuntimeConfig({ cwd: ctlRepo, env: { SECRET_KEY: "test-secret", ALLOW_AGENTS: "1" } });
  const ctlHub = createAgentHub({ baseDir: path.join(ctlHome, "hub"), defaultCwd: ctlRepo, homeDir: ctlHome, providers: new Map([["dsh", fakeDshProvider]]) });
  const { openUiDb } = await import("../../src/ui/ui-db.js");
  const ctlDb = openUiDb(path.join(ctlHome, "ui.sqlite"));
  const ctl = sessionsEntry.createSessionController({ config: ctlCfg, agentHub: ctlHub, homeDir: ctlHome, uiDb: ctlDb, enableTurnIndexer: false });
  t.after(async () => { ctl.close?.(); ctlDb?.close(); await ctlHub.close?.(); });

  const waitingTask = ctlHub.store.createTask({ engine: "dsh", sessionId: sid, targetAgent: "dsh:12345678", status: "input_required", transport: "dsh_http", prompt: "Run status", cwd: ctlRepo });
  ctlHub.store.updateTask(waitingTask.taskId, { inputRequests: { dsh_approval: { requestId: "req-dsh-1", kind: "approval", toolName: "bash", command: "git status", summary: "bash: git status" } } });

  const item = ctl.listSessions({ view: "legacy" }).sessions.find((s) => s.sessionId === sid);
  assert.equal(item?.pendingPermission?.engine, "dsh");
  assert.equal(item?.pendingPermission?.remoteReplySupported, false);
  assert.deepEqual(item?.pendingPermission?.options, []);
  assert.equal(item?.pendingPermission?.allowDenyInstruction, false);

  await assert.rejects(() => ctl.respondToPermission({ id: `dsh:${sid}`, taskId: waitingTask.taskId, requestId: "req-dsh-1", allow: true }), /暂不支持/);
  assert.equal(pushCalls.length, 0);
  assert.equal(ctlHub.store.listTasks({}).filter((x) => x.prompt === "Yes, proceed." || x.prompt === "No, do not proceed.").length, 0);

  await ctlHub.store.updateTask(waitingTask.taskId, { status: "completed", inputRequests: {} });
  ctl.listSessions({ view: "legacy", force: true });
  const follow = await ctl.sendToSession({ id: `dsh:${sid}`, prompt: "follow-up after approval" });
  assert.equal(ctlHub.store.getTask(follow.taskId)?.targetAgent, "dsh:12345678");

  const permCalls = [];
  fakeDshProvider.respondToPermission = async (payload) => { permCalls.push(payload); return { ok: true, taskId: payload.taskId, approved: Boolean(payload.allow) }; };
  const replyRes = await ctl.respondToPermission({ id: `dsh:${sid}`, taskId: waitingTask.taskId, requestId: "req-dsh-1", allow: true });
  assert.equal(replyRes.ok, true);
  assert.equal(permCalls.length, 1);
  assert.equal(permCalls[0].requestId, "req-dsh-1");

  // Verify web UI permission banner hides actions when remoteReplySupported === false while leaving other engines intact
  const appCode = await readFile(path.resolve("src/ui/public/app.js"), "utf8");
  const fnMatch = appCode.match(/function renderPermissionBannerMarkup\(detail\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "Expected renderPermissionBannerMarkup in app.js");
  const renderBanner = new Function("state", "UI_COPY", "esc", `${fnMatch[0]}\nreturn renderPermissionBannerMarkup;`)(
    { capabilities: { agents: true }, permissionBusy: false },
    { session: { permissionTitle: "Permission", permissionCancel: "Cancel", permissionAllowOnce: "Allow" } },
    (v) => String(v ?? "")
  );
  const dshHtml = renderBanner({ id: `dsh:${sid}`, activeTaskId: waitingTask.taskId, pendingPermission: item.pendingPermission });
  assert.doesNotMatch(dshHtml, /permission-actions/);
  assert.doesNotMatch(dshHtml, /data-cancelled="1"/);
  const acpHtml = renderBanner({
    id: "codex:abc",
    activeTaskId: "t1",
    pendingPermission: { engine: "codex", requestId: "r1", title: "Allow?", options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }] },
  });
  assert.match(acpHtml, /permission-actions/);
  assert.match(acpHtml, /data-cancelled="1"/);
});

test("Issue #63: Codex scanner filters session_meta-only and empty SQLite drafts while preserving active sessions", async (t) => {
  clearSummaryCache();
  const home = await makeTempDir(t, "codex-empty-draft-");
  const codexDir = path.join(home, ".codex");
  const rolloutDir = path.join(codexDir, "sessions", "2026", "12", "19");
  await mkdir(rolloutDir, { recursive: true });

  const emptyDraftSid = "01a28858-1111-2222-3333-444444444444";
  const xmlOnlyDraftSid = "01a2884d-1111-2222-3333-444444444444";
  const archivedSid = "01a28899-1111-2222-3333-444444444444";
  const activeSid = "01a28903-1111-2222-3333-444444444444";
  const startingSid = "01a28904-1111-2222-3333-444444444444";

  const draftDir = path.join(home, "Documents", "Codex", "2026-12-19", "new-chat-2");
  const realDir = path.join(home, "repo-real");

  // 1. Single-line session_meta-only draft (Codex Desktop idle pre-created empty chat)
  const emptyDraftFile = path.join(rolloutDir, `rollout-2026-12-19T10-00-00-${emptyDraftSid}.jsonl`);
  await writeFile(
    emptyDraftFile,
    `${JSON.stringify({ timestamp: "2026-12-19T10:00:00Z", type: "session_meta", payload: { id: emptyDraftSid, cwd: draftDir, originator: "Codex Desktop", source: "vscode" } })}\n`,
    "utf8"
  );

  // 2. session_meta + injected XML-only user message (no real user prompt)
  const xmlOnlyFile = path.join(rolloutDir, `rollout-2026-12-19T10-01-00-${xmlOnlyDraftSid}.jsonl`);
  await writeFile(
    xmlOnlyFile,
    [
      JSON.stringify({ timestamp: "2026-12-19T10:01:00Z", type: "session_meta", payload: { id: xmlOnlyDraftSid, cwd: draftDir, originator: "Codex Desktop", source: "vscode" } }),
      JSON.stringify({ timestamp: "2026-12-19T10:01:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context><cwd>C:\\temp</cwd></environment_context>" }] } }),
    ].join("\n") + "\n",
    "utf8"
  );

  // 3. Archived session whose jsonl still exists on disk
  const archivedFile = path.join(rolloutDir, `rollout-2026-12-19T09-00-00-${archivedSid}.jsonl`);
  await writeFile(
    archivedFile,
    [
      JSON.stringify({ timestamp: "2026-12-19T09:00:00Z", type: "session_meta", payload: { id: archivedSid, cwd: realDir, source: "vscode" } }),
      JSON.stringify({ timestamp: "2026-12-19T09:00:01Z", type: "event_msg", payload: { type: "user_message", message: "Old archived chat" } }),
    ].join("\n") + "\n",
    "utf8"
  );

  // 4. Valid active session with user prompt
  const activeFile = path.join(rolloutDir, `rollout-2026-12-19T10-02-00-${activeSid}.jsonl`);
  await writeFile(
    activeFile,
    [
      JSON.stringify({ timestamp: "2026-12-19T10:02:00Z", type: "session_meta", payload: { id: activeSid, cwd: realDir, source: "vscode" } }),
      JSON.stringify({ timestamp: "2026-12-19T10:02:01Z", type: "event_msg", payload: { type: "user_message", message: "Fix session scanner spam" } }),
    ].join("\n") + "\n",
    "utf8"
  );

  // 5. Freshly starting session (session_meta + task_started, before assistant output)
  const startingFile = path.join(rolloutDir, `rollout-2026-12-19T10-03-00-${startingSid}.jsonl`);
  await writeFile(
    startingFile,
    [
      JSON.stringify({ timestamp: "2026-12-19T10:03:00Z", type: "session_meta", payload: { id: startingSid, cwd: realDir, source: "vscode" } }),
      JSON.stringify({ timestamp: "2026-12-19T10:03:01Z", type: "event_msg", payload: { type: "task_started" } }),
    ].join("\n") + "\n",
    "utf8"
  );

  const sqlite = getSqliteSync();
  if (sqlite?.DatabaseSync) {
    const db = new sqlite.DatabaseSync(path.join(codexDir, "state_5.sqlite"));
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT,
        cwd TEXT,
        title TEXT,
        first_user_message TEXT,
        preview TEXT,
        updated_at INTEGER,
        created_at INTEGER,
        archived INTEGER DEFAULT 0,
        tokens_used INTEGER DEFAULT 0,
        source TEXT
      );
    `);
    const nowSec = Math.floor(Date.now() / 1000);
    const ins = db.prepare(
      "INSERT INTO threads (id, rollout_path, cwd, title, first_user_message, preview, updated_at, created_at, archived, tokens_used, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    ins.run(emptyDraftSid, emptyDraftFile, draftDir, "", "", "", nowSec, nowSec, 0, 0, "vscode");
    ins.run(xmlOnlyDraftSid, xmlOnlyFile, draftDir, "", "", "", nowSec, nowSec, 0, 0, "vscode");
    ins.run(archivedSid, archivedFile, realDir, "Old archived chat", "Old archived chat", "Old archived chat", nowSec - 10, nowSec - 10, 1, 100, "vscode");
    ins.run(activeSid, activeFile, realDir, "Fix session scanner spam", "Fix session scanner spam", "Fix session scanner spam", nowSec, nowSec, 0, 50, "vscode");
    db.close();

    const sqliteRows = readCodexSqliteThreads(home);
    assert.deepEqual(sqliteRows.map((r) => r.sessionId), [activeSid]);
  }

  const scanned = scanCodexSessions(home);
  assert.equal(scanned.some((s) => s.sessionId === emptyDraftSid), false);
  assert.equal(scanned.some((s) => s.sessionId === xmlOnlyDraftSid), false);
  assert.equal(scanned.some((s) => s.sessionId === archivedSid), false);
  assert.equal(scanned.some((s) => s.sessionId === activeSid), true);
  assert.equal(scanned.some((s) => s.sessionId === startingSid), true);

  // Once the user sends a real message into the draft, it immediately appears on next scan
  await appendFile(
    emptyDraftFile,
    `${JSON.stringify({ timestamp: "2026-12-19T10:05:00Z", type: "event_msg", payload: { type: "user_message", message: "Now active draft" } })}\n`,
    "utf8"
  );
  clearSummaryCache();
  const afterSend = scanCodexSessions(home);
  const promoted = afterSend.find((s) => s.sessionId === emptyDraftSid);
  assert.ok(promoted);
  assert.equal(promoted.title, "Now active draft");
});

test("Issue #68: Bug 1/2/3 — doubao_cli list visibility, anti-polling guard, async export hydration, and running history preservation", async (t) => {
  const root = await makeTempDir(t);
  const home = path.join(root, "home");
  const workDir = path.join(root, "workspace");
  await mkdir(workDir, { recursive: true });
  const doubaoDataDir = path.join(root, "doubao_data");
  await mkdir(path.join(doubaoDataDir, "accounts", "u1"), { recursive: true });
  const env = { ...process.env, LOCALMCP_INLINE_SNAPSHOT_SYNC: "1", DOUBAO_DATA_DIR: doubaoDataDir };

  const sid = "7493829104123456799";
  const sidDup = "7493829104123456798";
  const sessionKey = `doubao:${sid}`;
  const dupKey = `doubao:${sidDup}`;
  await writeFile(
    path.join(doubaoDataDir, "accounts", "u1", "db_storage.json"),
    JSON.stringify({
      [`acp:session:conversation-${sidDup}`]: JSON.stringify({
        id: `conversation-${sidDup}`,
        conversationId: sidDup,
        cwd: workDir,
      }),
    }),
    "utf8"
  );
  const cliList = parseDoubaoSessionListJson(
    JSON.stringify({
      sessions: [
        {
          session_id: sid,
          title: "Doubao CLI Session Title",
          updated_at: "2026-12-19T09:00:00Z",
          cwd: workDir,
        },
        {
          session_id: sidDup,
          title: "Merged CLI Title",
          updated_at: "2026-12-19T09:05:00Z",
          cwd: workDir,
        },
      ],
    })
  ).sessions;

  let refreshProbeCalls = 0;
  let exportCalls = 0;
  let resolveExportGate = null;
  let exportPayload = [
    { query: "First question", response: "First answer from Doubao" },
    { query: "Second question", response: "Second answer from Doubao" },
  ];

  const doubaoProvider = {
    name: "doubao",
    supportsPush: true,
    usesCustomSpawnCli: true,
    async refreshProbe() {
      refreshProbeCalls += 1;
    },
    listSessions() {
      return cliList;
    },
    async exportSession(targetSid) {
      exportCalls += 1;
      if (resolveExportGate) {
        await new Promise((resolve) => {
          const prev = resolveExportGate;
          resolveExportGate = null;
          prev(resolve);
        });
      }
      return parseDoubaoExportJson(JSON.stringify(exportPayload), {
        sessionId: targetSid,
        title: "Doubao CLI Session Title",
        cwd: workDir,
        source: "doubao_cli",
      });
    },
    probe() {
      return {
        engine: "doubao",
        label: "Doubao CLI",
        available: true,
        installed: true,
        cliInstalled: true,
        cliReady: true,
        supportsPush: true,
        transport: "doubao_cli",
      };
    },
  };

  const hub = createAgentHub({
    baseDir: path.join(root, "hub"),
    homeDir: home,
    env,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    providers: new Map([["doubao", doubaoProvider]]),
  });
  t.after(async () => {
    await hub.close();
  });

  const config = createRuntimeConfig({
    cwd: workDir,
    env: {
      LOCAL_CONTROL_ROOTS: workDir,
      ALLOW_AGENTS: "1",
    },
  });

  // Anti-polling guard check directly on createSnapshotStore with controlled clock
  let clockMs = 1_700_000_000_000;
  let storeRefreshCalls = 0;
  const mockSnapHub = {
    env: hub.env,
    store: hub.store,
    acpManager: hub.acpManager,
    probeEngines: (...args) => hub.probeEngines(...args),
    providers: new Map([
      [
        "doubao",
        {
          ...doubaoProvider,
          async refreshProbe() {
            storeRefreshCalls += 1;
          },
        },
      ],
    ]),
  };
  const snapStore = createSnapshotStore({
    config,
    agentHub: mockSnapHub,
    homeDir: home,
    uiDb: null,
    followUpQueues: new Map(),
    discoveredCollabHints: new Map(),
    events: new EventEmitter(),
    scheduleTaskInspectReconcile: () => {},
    isClosed: () => false,
    now: () => clockMs,
  });
  // Startup snapshot triggers refreshProbe once
  snapStore.getSnapshot();
  await new Promise((r) => setImmediate(r));
  assert.equal(storeRefreshCalls, 1);
  // Repeated non-forced snapshots over 25 minutes do NOT trigger refreshProbe
  for (let i = 0; i < 5; i += 1) {
    clockMs += 5 * 60 * 1000;
    snapStore.getSnapshot();
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(storeRefreshCalls, 1);
  // Explicit manual refresh triggers once
  snapStore.getSnapshot({ force: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(storeRefreshCalls, 2);
  // After >= 30 minutes, non-forced refresh runs once
  clockMs += DOUBAO_CLI_REFRESH_TTL_MS;
  snapStore.getSnapshot();
  await new Promise((r) => setImmediate(r));
  assert.equal(storeRefreshCalls, 3);
  snapStore.stopBackgroundSync();

  // Full controller + SQLite uiDb integration for Bug 1, Bug 2, Bug 3
  const ctl = sessionsEntry.createSessionController({
    config,
    agentHub: hub,
    homeDir: home,
    env,
    dbPath: path.join(root, "ui.sqlite"),
    enableTurnIndexer: false,
    enableBackgroundSync: false,
  });
  t.after(() => ctl.close());

  // Bug 1: doubao_cli session is visible in listSessions (not pruned), deduped with db_storage.json, persisted with source='doubao_cli', and respects disabledSessionEngines
  const listed = ctl.listSessions({ force: true });
  const doubaoMatches = listed.sessions.filter((s) => s.id === sessionKey);
  assert.equal(doubaoMatches.length, 1, "doubao_cli session must appear once in Web UI session list");
  assert.equal(doubaoMatches[0].title, "Doubao CLI Session Title");
  assert.equal(ctl.uiDb.getSession(sessionKey)?.source, "doubao_cli");
  const dupMatches = listed.sessions.filter((s) => s.id === dupKey);
  assert.equal(dupMatches.length, 1, "db_storage.json + doubao_cli session must dedupe by sessionId");
  assert.equal(dupMatches[0].title, "Merged CLI Title");

  config.state.disabledSessionEngines = ["doubao"];
  const hidden = ctl.listSessions({ force: true });
  assert.equal(hidden.sessions.some((s) => s.id === sessionKey), false);
  config.state.disabledSessionEngines = [];
  ctl.listSessions({ force: true });

  // Bug 2: clicking doubao_cli session triggers async export with in-flight dedup, persists to uiDb, and emits change
  let releaseExport = null;
  resolveExportGate = (res) => {
    releaseExport = res;
  };
  const changeEvents = [];
  ctl.events.on("change", (ev) => changeEvents.push(ev));

  const firstOpen = ctl.getSessionDetail(sessionKey);
  assert.equal(firstOpen.session?.id, sessionKey);
  // Rapid second open while in-flight must dedupe
  ctl.getSessionDetail(sessionKey);
  assert.equal(exportCalls, 1);

  releaseExport();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(
    changeEvents.some((ev) => ev?.source === "doubao_export" && ev?.sessionId === sessionKey),
    "doubao async export should emit change event"
  );

  const hydrated = ctl.getSessionDetail(sessionKey);
  assert.equal(hydrated.session?.timeline?.length, 4);
  assert.equal(hydrated.session.timeline[0].text, "First question");
  assert.equal(hydrated.session.timeline[1].text, "First answer from Doubao");
  assert.equal(hydrated.session.timeline[2].text, "Second question");
  assert.equal(hydrated.session.timeline[3].text, "Second answer from Doubao");
  // Cached detail must NOT re-trigger exportSession
  assert.equal(exportCalls, 1);

  // Bug 3: while a new doubao_cli task is running, existing history MUST be preserved before live prompt & output
  const liveTask = hub.store.createTask({
    engine: "doubao",
    targetAgent: `doubao:${sid.slice(0, 8)}`,
    fromAgent: "web-ui",
    sessionId: sid,
    title: "Third question",
    prompt: "Third question while running",
    cwd: workDir,
    transport: "doubao_cli",
    pid: process.pid,
    status: "working",
  });
  hub.store.appendTaskOutput(liveTask.taskId, "Streaming third answer...");
  ctl.listSessions({ force: true });

  const runningDetail = ctl.getSessionDetail(sessionKey);
  assert.equal(runningDetail.session?.status, "running");
  assert.equal(runningDetail.session?.timeline?.length, 6);
  assert.equal(runningDetail.session.timeline[0].text, "First question");
  assert.equal(runningDetail.session.timeline[3].text, "Second answer from Doubao");
  assert.equal(runningDetail.session.timeline[4].text, "Third question while running");
  assert.match(runningDetail.session.timeline[5].text, /Streaming third answer\.\.\./);

  // Bug 2 (refresh after newer finished task): once the task completes after turnsMtimeMs, re-export runs
  exportPayload = [
    ...exportPayload,
    { query: "Third question while running", response: "Final third answer from Doubao" },
  ];
  const finishedAtIso = new Date(Date.now() + 2000).toISOString();
  hub.store.updateTask(liveTask.taskId, {
    status: "completed",
    pid: null,
    lastUpdatedAt: finishedAtIso,
    result: { summary: "Final third answer from Doubao", exitCode: 0, sessionId: sid },
  });
  ctl.listSessions({ force: true });

  ctl.getSessionDetail(sessionKey);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(exportCalls, 2);

  const refreshed = ctl.getSessionDetail(sessionKey);
  assert.equal(refreshed.session?.timeline?.length, 6);
  assert.equal(refreshed.session.timeline[5].text, "Final third answer from Doubao");
  assert.ok(refreshProbeCalls >= 1);
});

test("Issue #68: Bug 4 & Bug 5 — resolveSessionTaskCalibration guards terminal tasks on dead PID and detects clean task-log exit", async (t) => {
  const root = await makeTempDir(t);
  const deadPid = 99999999;
  const nowMs = Date.now();
  const baseHub = { acpManager: { hasTask: () => false, readTaskTimeline: () => null } };

  // Bug 5: Already completed / cancelled / canceled ACP & CLI tasks with dead PID MUST NOT flip to error
  for (const terminalStatus of ["completed", "cancelled", "canceled"]) {
    for (const transport of ["acp", "doubao_cli"]) {
      const reconciles = [];
      const cal = resolveSessionTaskCalibration(
        baseHub,
        (task, opts) => reconciles.push({ task, opts }),
        [
          {
            taskId: `t-${terminalStatus}-${transport}`,
            engine: "doubao",
            sessionId: "7493829104123456791",
            status: terminalStatus,
            transport,
            pid: deadPid,
            createdAt: new Date(nowMs - 5000).toISOString(),
            lastUpdatedAt: new Date(nowMs - 1000).toISOString(),
          },
        ],
        { engine: "doubao", available: true },
        { engine: "doubao", sessionId: "7493829104123456791", status: "ready", mtimeMs: nowMs - 2000 },
        nowMs
      );
      assert.equal(cal.effStatus, "ready", `${terminalStatus} ${transport} task must remain ready`);
      assert.equal(cal.lastError, "");
      assert.equal(reconciles.length, 0, `${terminalStatus} ${transport} task must not schedule markFailed`);
    }
  }

  // Failed task with dead PID keeps its original error instead of being overwritten by Background CLI process exited
  const failedReconciles = [];
  const failedCal = resolveSessionTaskCalibration(
    baseHub,
    (task, opts) => failedReconciles.push({ task, opts }),
    [
      {
        taskId: "t-failed-keep",
        engine: "doubao",
        sessionId: "7493829104123456791",
        status: "failed",
        transport: "doubao_cli",
        pid: deadPid,
        error: { message: "Doubao CLI is not logged in" },
        createdAt: new Date(nowMs - 5000).toISOString(),
        lastUpdatedAt: new Date(nowMs - 1000).toISOString(),
      },
    ],
    { engine: "doubao", available: true },
    { engine: "doubao", sessionId: "7493829104123456791", status: "ready", mtimeMs: nowMs - 2000 },
    nowMs
  );
  assert.equal(failedCal.effStatus, "error");
  assert.equal(failedCal.lastError, "Doubao CLI is not logged in");
  assert.equal(failedReconciles.length, 0);

  // Bug 4a: working task with dead PID whose logPath tail contains [exit] code=0 -> ready / markDone=true
  const exitZeroLog = path.join(root, "task-exit-0.log");
  await writeFile(
    exitZeroLog,
    "[2026-12-19T10:00:00Z] [start] taskId=t-exit-0 pid=99999999\n[2026-12-19T10:00:03Z] [exit] code=0 signal=none\n",
    "utf8"
  );
  assert.equal(hasCleanExitInTaskLog(exitZeroLog), true);
  const exitZeroReconciles = [];
  const exitZeroCal = resolveSessionTaskCalibration(
    baseHub,
    (task, opts) => exitZeroReconciles.push({ task, opts }),
    [
      {
        taskId: "t-exit-0",
        engine: "doubao",
        sessionId: "7493829104123456791",
        status: "working",
        transport: "doubao_cli",
        pid: deadPid,
        logPath: exitZeroLog,
        createdAt: new Date(nowMs - 5000).toISOString(),
        lastUpdatedAt: new Date(nowMs - 1000).toISOString(),
      },
    ],
    { engine: "doubao", available: true },
    { engine: "doubao", sessionId: "7493829104123456791", status: "ready", mtimeMs: nowMs - 2000 },
    nowMs
  );
  assert.equal(exitZeroCal.effStatus, "ready");
  assert.equal(exitZeroReconciles.length, 1);
  assert.equal(exitZeroReconciles[0].opts.markDone, true);
  assert.equal(exitZeroReconciles[0].opts.markFailed, false);

  // Bug 4b: working task with dead PID whose logPath tail contains cli_task_finished + code: ok -> ready / markDone=true
  const cliFinishedLog = path.join(root, "task-cli-finished.log");
  await writeFile(
    cliFinishedLog,
    '[2026-12-19T10:00:02Z] [stdout] {"eventName":"cli_task_finished","code":"ok","session_id":"7493829104123456791"}\n',
    "utf8"
  );
  assert.equal(hasCleanExitInTaskLog(cliFinishedLog), true);
  const finishedReconciles = [];
  const finishedCal = resolveSessionTaskCalibration(
    baseHub,
    (task, opts) => finishedReconciles.push({ task, opts }),
    [
      {
        taskId: "t-cli-fin",
        engine: "doubao",
        sessionId: "7493829104123456791",
        status: "working",
        transport: "doubao_cli",
        pid: deadPid,
        logPath: cliFinishedLog,
        createdAt: new Date(nowMs - 5000).toISOString(),
        lastUpdatedAt: new Date(nowMs - 1000).toISOString(),
      },
    ],
    { engine: "doubao", available: true },
    { engine: "doubao", sessionId: "7493829104123456791", status: "ready", mtimeMs: nowMs - 2000 },
    nowMs
  );
  assert.equal(finishedCal.effStatus, "ready");
  assert.equal(finishedReconciles.length, 1);
  assert.equal(finishedReconciles[0].opts.markDone, true);
  assert.equal(finishedReconciles[0].opts.markFailed, false);

  // Bug 4c: non-zero exit after any marker still fails cleanly
  const crashLog = path.join(root, "task-exit-1.log");
  await writeFile(
    crashLog,
    '[2026-12-19T10:00:02Z] [stdout] {"eventName":"cli_task_finished","code":"ok"}\n[2026-12-19T10:00:03Z] [exit] code=1 signal=none\n',
    "utf8"
  );
  assert.equal(hasCleanExitInTaskLog(crashLog), false);
  const crashReconciles = [];
  const crashCal = resolveSessionTaskCalibration(
    baseHub,
    (task, opts) => crashReconciles.push({ task, opts }),
    [
      {
        taskId: "t-exit-1",
        engine: "doubao",
        sessionId: "7493829104123456791",
        status: "working",
        transport: "doubao_cli",
        pid: deadPid,
        logPath: crashLog,
        createdAt: new Date(nowMs - 5000).toISOString(),
        lastUpdatedAt: new Date(nowMs - 1000).toISOString(),
      },
    ],
    { engine: "doubao", available: true },
    { engine: "doubao", sessionId: "7493829104123456791", status: "ready", mtimeMs: nowMs - 2000 },
    nowMs
  );
  assert.equal(crashCal.effStatus, "error");
  assert.equal(crashReconciles.length, 1);
  assert.equal(crashReconciles[0].opts.markDone, false);
  assert.equal(crashReconciles[0].opts.markFailed, true);
});

test("DSH loader decompresses multi-frame zstd logs with skippable/truncated tail and reads string/snapshot projcache titles", async (t) => {
  if (typeof zlib.zstdCompressSync !== "function") return;
  clearSummaryCache();
  const home = await makeTempDir(t);
  const wsDir = path.join(home, ".dsh", "sessions", "--multi--");
  const projCacheDir = path.join(home, ".dsh", "storages", "session_projcache", "sessions");
  await mkdir(wsDir, { recursive: true });
  await mkdir(projCacheDir, { recursive: true });

  const now = Date.now();
  const compressLine = (obj) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(obj) + "\n", "utf8"));
  // 构造 RFC 8878 Skippable Frame（魔数 0x184D2A50 + 4 字节小端长度 + 负载）
  const skippablePayload = Buffer.from("skip-meta", "utf8");
  const skippableFrame = Buffer.alloc(8 + skippablePayload.length);
  skippableFrame.writeUInt32LE(0x184d2a50, 0);
  skippableFrame.writeUInt32LE(skippablePayload.length, 4);
  skippablePayload.copy(skippableFrame, 8);
  // 模拟并发追加写入尚未落盘的半帧残字节（带合法帧魔数但载荷被截断）
  const truncatedTail = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x10]);

  const multiId = "session-multi-frame-1";
  const multiDir = path.join(wsDir, multiId);
  await mkdir(multiDir, { recursive: true });
  await writeFile(
    path.join(multiDir, "session.v4.jsonl.zstd"),
    Buffer.concat([
      compressLine({ type: "session", version: 4, id: multiId, createdAt: now - 5000, cwd: home, delegationDepth: 0 }),
      compressLine({ type: "session/title", time: now - 4500, data: { title: "多帧日志会话标题" } }),
      skippableFrame,
      compressLine({ type: "user/message", time: now - 4000, data: { content: [{ type: "text", text: "你好，帮我查一下状态" }] } }),
      compressLine({
        type: "assistant/message",
        time: now - 3000,
        data: { message: { role: "assistant", content: [{ type: "text", text: "已完整解析多帧 Zstd 中的助手回复！" }] } },
      }),
      truncatedTail,
    ])
  );
  // 新版 projcache：rows.title.val 为纯字符串
  await writeFile(
    path.join(projCacheDir, `${multiId}.json`),
    JSON.stringify({
      version: 7,
      record: {
        identity: { cwd: home },
        rows: {
          title: { ver: 1, seq: 10, val: "多帧日志缓存纯字符串标题" },
        },
      },
    }),
    "utf8"
  );

  // 第二个会话验证 rows.titleSnapshot.val.title 回退读取
  const snapId = "session-title-snapshot-2";
  const snapDir = path.join(wsDir, snapId);
  await mkdir(snapDir, { recursive: true });
  await writeFile(
    path.join(snapDir, "session.v4.jsonl.zstd"),
    Buffer.concat([
      compressLine({ type: "session", version: 4, id: snapId, createdAt: now - 2000, cwd: home, delegationDepth: 0 }),
      compressLine({ type: "user/message", time: now - 1500, data: { content: [{ type: "text", text: "检查快照标题" }] } }),
      compressLine({
        type: "assistant/message",
        time: now - 1000,
        data: { message: { role: "assistant", content: [{ type: "text", text: "快照标题回复正常" }] } },
      }),
    ])
  );
  await writeFile(
    path.join(projCacheDir, `${snapId}.json`),
    JSON.stringify({
      version: 7,
      record: {
        identity: { cwd: home },
        rows: {
          titleSnapshot: { ver: 1, seq: 5, val: { title: "快照嵌套标题正常读取" } },
        },
      },
    }),
    "utf8"
  );

  const list = scanDshSessions(home);
  const multiEntry = list.find((s) => s.sessionId === multiId);
  const snapEntry = list.find((s) => s.sessionId === snapId);
  assert.equal(multiEntry?.title, "多帧日志缓存纯字符串标题");
  assert.equal(snapEntry?.title, "快照嵌套标题正常读取");

  const multiDetail = loadDshSessionDetail(home, multiId, multiEntry);
  assert.equal(multiDetail?.title, "多帧日志会话标题");
  assert.ok(Array.isArray(multiDetail?.timeline) && multiDetail.timeline.length >= 2, "Expected non-empty timeline from multi-frame zstd");
  assert.ok(
    multiDetail.timeline.some((it) => it.kind === "user" && String(it.text || "").includes("你好，帮我查一下状态")),
    "Expected user message from frame 3"
  );
  assert.ok(
    multiDetail.timeline.some((it) => it.kind === "assistant" && String(it.text || "").includes("已完整解析多帧 Zstd 中的助手回复！")),
    "Expected assistant reply from frame 4"
  );

  const snapDetail = loadDshSessionDetail(home, snapId, snapEntry);
  assert.equal(snapDetail?.title, "快照嵌套标题正常读取");
  assert.ok(
    snapDetail?.timeline?.some((it) => it.kind === "assistant" && String(it.text || "").includes("快照标题回复正常"))
  );
});
