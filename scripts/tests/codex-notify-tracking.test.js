import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdir, readFile, writeFile, utimes } from "node:fs/promises";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createAgentHub, markTaskResultUnverified } from "../../src/agents/hub.js";
import { createDesktopDispatch, readDesktopLatestTurn, readDesktopTurn, wakeVSCodeCodexThread } from "../../src/agents/providers/codex-desktop.js";
import { resolveSessionControlCapabilities } from "../../src/agents/session-control.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createSessionController } from "../../src/ui/sessions/controller.js";
import { attachReplyCapabilities, resolveSessionStopCapability, resolveSessionTaskCalibration } from "../../src/ui/sessions/controller-helpers.js";
import { temporary } from "./backend-test-helpers.mjs";

const threadId = "11111111-1111-1111-1111-111111111111";

async function statusFixture(t) {
  const home = await temporary(t);
  const logDir = path.join(home, ".codex", "sessions", "2026", "12", "24");
  await mkdir(logDir, { recursive: true });
  const log = path.join(logDir, `rollout-2026-12-24-${threadId}.jsonl`);
  await writeFile(log, [
    { type: "session_meta", payload: { id: threadId, cwd: home } },
    { type: "event_msg", payload: { type: "task_started" } },
    { type: "event_msg", payload: { type: "user_message", message: "status fixture" } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const oldTime = new Date(Date.now() - 60_000);
  await utimes(log, oldTime, oldTime);
  const live = new Map();
  const hub = createAgentHub({ baseDir: path.join(home, "hub"), homeDir: home, defaultCwd: home,
    providers: new Map([["codex", {
      probe: () => ({ engine: "codex", available: true, transport: "codex_app_server" }),
      getLiveStatuses: () => live,
      inspect: async () => null,
    }]]),
  });
  const config = createRuntimeConfig({ cwd: home, env: { SECRET_KEY: "fixture-only", LOCALMCP_ALLOWED_ROOTS: home } });
  const ctl = createSessionController({ config, agentHub: hub, homeDir: home,
    dbPath: path.join(home, "ui.sqlite"), enableTurnIndexer: false, enableBackgroundSync: false });
  t.after(async () => { await ctl.close(); await hub.close(); });
  const create = (source) => hub.store.createTask({ engine: "codex", sessionId: threadId,
    prompt: source, cwd: home, status: "working", transport: "codex_app_server" });
  const row = () => ctl.listSessions({ engineFilter: "codex" }).sessions.find(s => s.sessionId === threadId);
  return { hub, live, ctl, create, row };
}

test("Shared Codex list clears cached running immediately after each caller settles its turn", async t => {
  const f = await statusFixture(t);
  for (const [caller, status] of [["Muse", "completed"], ["tablet", "cancelled"], ["desktop", "failed"], ["local", "completed"]]) {
    const task = f.create(caller);
    f.live.set(threadId, { taskId: task.taskId, running: true });
    assert.equal(f.row()?.status, "running");
    f.live.delete(threadId);
    f.hub.store.updateTask(task.taskId, { status, result: { summary: "done" } });
    const row = f.row();
    assert.equal(row?.status, status === "failed" ? "error" : "ready", `${caller}: ${JSON.stringify(row)}`);
    assert.equal(row.canStop, false, caller);
    assert.equal(row.pendingQuestion, null);
    assert.equal(row.pendingPermission, null);
    assert.equal(f.hub._activeTaskIds.has(task.taskId), false);
    assert.equal(f.ctl.getSessionDetail(`codex:${threadId}`).session.status, row.status);
  }
});

test("Writer handoff clears the finished turn overlay while preserving the provider's busy writer", async t => {
  const f = await statusFixture(t);
  const task = f.create("Muse");
  f.live.set(threadId, { taskId: task.taskId, running: true });
  assert.equal(f.row()?.status, "running");
  f.live.set(threadId, { taskId: task.taskId, running: false, busy: true, writerReleased: false });
  f.hub.store.updateTask(task.taskId, { status: "completed", result: { summary: "done" } });
  assert.equal(f.row()?.status, "ready");
  assert.equal(f.live.get(threadId).busy, true);
  assert.equal(f.live.get(threadId).writerReleased, false);
});

test("Late completion cannot clear another caller's new running turn or real approval", async t => {
  const f = await statusFixture(t);
  const old = f.create("Muse");
  f.live.set(threadId, { taskId: old.taskId, running: true });
  assert.equal(f.row()?.status, "running");
  const next = f.create("tablet");
  f.live.set(threadId, { taskId: next.taskId, running: true });
  assert.equal(f.row()?.status, "running");
  f.hub.store.updateTask(old.taskId, { status: "completed" });
  assert.equal(f.row()?.status, "running");
  const pendingQuestion = { requestId: "new-question", questions: [{ question: "Continue?" }] };
  f.live.set(threadId, { taskId: next.taskId, waiting: true, pendingQuestion });
  f.hub.store.updateTask(next.taskId, { status: "input_required", inputRequests: { codex_question: pendingQuestion } });
  assert.equal(f.row()?.status, "waiting");
  assert.equal(f.row()?.pendingQuestion?.requestId, "new-question");
});

test("A terminal task invalidates only its own live overlay, preserving a newer native turn", () => {
  const now = Date.now();
  const task = { taskId: "old", engine: "codex", sessionId: threadId, status: "completed",
    transport: "codex_app_server", createdAt: new Date(now - 10_000).toISOString(),
    lastUpdatedAt: new Date(now - 5000).toISOString() };
  const stale = { status: "running", _liveAuthoritative: true, _liveTaskId: "old",
    sourcePath: "fixture.jsonl", sourceMtimeMs: now - 10_000 };
  const calibrate = existing => resolveSessionTaskCalibration({}, () => {}, [task], null, existing, now).effStatus;
  assert.equal(calibrate(stale), "ready");
  assert.equal(calibrate({ ...stale, sourceMtimeMs: now }), "running");
  assert.equal(calibrate({ ...stale, _liveTaskId: "new" }), "running");
});

test("an old failed task clears its own stale running overlay and preserves a newer task overlay", () => {
  const now = Date.now();
  const failed = {
    taskId: "failed-old", engine: "codex", sessionId: threadId, status: "failed",
    createdAt: new Date(now - 400_000).toISOString(), lastUpdatedAt: new Date(now - 400_000).toISOString(),
  };
  const running = { status: "running", _liveAuthoritative: true, _liveTaskId: failed.taskId };
  const newer = { ...running, _liveTaskId: "newer-task" };
  const calibrate = existing => resolveSessionTaskCalibration({}, () => {}, [failed], null, existing, now).effStatus;
  assert.equal(calibrate(running), "ready");
  assert.equal(calibrate(newer), "running");
});

test("a stale failed Codex task clears its matching running session overlay", async t => {
  const f = await statusFixture(t);
  const task = f.create("old failed turn");
  f.live.set(threadId, { taskId: task.taskId, running: true });
  assert.equal(f.row()?.status, "running");

  f.hub.store.updateTask(task.taskId, { status: "failed", result: { summary: "failed" } });
  const metadataPath = path.join(f.hub.store._taskDir(task.taskId), "meta.json");
  const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  metadata.lastUpdatedAt = new Date(Date.now() - 300_001).toISOString();
  await writeFile(metadataPath, JSON.stringify(metadata), "utf8");

  const row = f.row();
  assert.equal(row?.status, "ready");
});

test("Direct session completion releases every registered alias only after the last active turn", async t => {
  const f = await statusFixture(t);
  for (const agentId of ["muse-route", "tablet-route"]) {
    f.hub.store.registerAgent({ agentId, engine: "codex", targetId: threadId, status: "busy" });
  }
  f.hub.store.registerAgent({ agentId: "other-engine", engine: "claude", targetId: threadId, status: "busy" });
  const first = f.create("Muse");
  const second = f.create("tablet");
  f.hub.store.updateTask(first.taskId, { status: "completed" });
  assert.equal(f.hub.store.resolveAgent("muse-route").status, "busy");
  f.hub.store.updateTask(second.taskId, { status: "completed" });
  for (const agentId of ["muse-route", "tablet-route"]) {
    assert.equal(f.hub.store.resolveAgent(agentId).status, "idle");
  }
  for (const status of ["failed", "cancelled"]) {
    const next = f.create("desktop");
    assert.equal(f.hub.store.resolveAgent("tablet-route").status, "busy");
    f.hub.store.updateTask(next.taskId, { status });
    assert.equal(f.hub.store.resolveAgent("tablet-route").status, "idle");
  }
  assert.equal(f.hub.store.resolveAgent("other-engine").status, "busy");
});

test("VS Code wake passes the complete local route and config to the real helper boundary", async () => {
  const config = { fixture: true };
  const opened = [];
  const options = {
    online: async platform => { assert.equal(platform, "win32"); return true; },
    open: async (...args) => opened.push(args),
  };
  assert.equal(await wakeVSCodeCodexThread(threadId, "win32", config, options), true);
  assert.deepEqual(opened, [[`vscode://openai.chatgpt/local/${threadId}`, config]]);
  for (const [id, platform] of [["invalid", "win32"], [threadId, "linux"]]) {
    assert.equal(await wakeVSCodeCodexThread(id, platform, config, options), false);
  }
  assert.equal(await wakeVSCodeCodexThread(threadId, "win32", config, { ...options, online: async () => false }), false);
  assert.equal(opened.length, 1);
});

test("VS Code wake records failure and survives reload without repeating permission prompts", async () => {
  let attempts = 0;
  const options = {
    platform: "win32", homeDir: os.homedir(), env: {}, findBin: () => "unused",
    online: async () => false, vscodeOnline: async () => true,
    read: () => null,
    wakeVSCode: async () => { attempts++; throw new Error("URL handler unavailable"); },
  };
  const task = {
    taskId: "wake-test", sessionId: threadId, desktopMessageId: "client-1",
    desktopQueuedAt: Date.now() - 20_000, ttlMs: 3600000, createdAt: new Date().toISOString(),
  };
  const patch = await createDesktopDispatch(options).inspect(task);
  assert.equal(patch.desktopVSCodeWakeStatus, "failed");
  assert.equal(patch.desktopVSCodeWakeError, "URL handler unavailable");
  assert.equal(await createDesktopDispatch(options).inspect({ ...task, ...patch }), null);
  assert.equal(attempts, 1);
});

test("Codex rollout receipt tracks the exact queued client message when SQLite projection lags", async t => {
  const home = await temporary(t);
  const codexHome = path.join(home, ".codex");
  const logDir = path.join(codexHome, "sessions", "2026", "12", "26");
  await mkdir(logDir, { recursive: true });
  const db = new DatabaseSync(path.join(codexHome, "thread_history_1.sqlite"));
  try {
    db.exec("CREATE TABLE thread_turns(thread_id,turn_id,status,error_json,rollout_ordinal)");
    db.exec("CREATE TABLE thread_items(thread_id,turn_id,item_type,item_json,rollout_ordinal)");
  } finally {
    db.close();
  }

  const clientId = "22222222-2222-4222-8222-222222222222";
  const turnId = "33333333-3333-4333-8333-333333333333";
  const log = path.join(logDir, `rollout-2026-12-26-${threadId}.jsonl`);
  const prefix = [
    { type: "session_meta", payload: { id: threadId } },
    { type: "turn_context", payload: { turn_id: turnId } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    { type: "event_msg", payload: { type: "user_message", client_id: clientId, message: "write a file" } },
    { type: "response_item", payload: { type: "custom_tool_call", name: "exec", status: "completed" } },
    { type: "event_msg", payload: { type: "mcp_tool_call_end", turn_id: turnId } },
  ];
  await writeFile(log, prefix.map(row => JSON.stringify(row)).join("\n") + "\n", "utf8");

  const running = readDesktopTurn(codexHome, threadId, clientId);
  assert.deepEqual(running, { id: turnId, status: "inProgress" });

  await writeFile(log, [...prefix, {
    type: "event_msg",
    payload: { type: "task_complete", turn_id: turnId, last_agent_message: "file written" },
  }].map(row => JSON.stringify(row)).join("\n") + "\n", "utf8");
  const completed = readDesktopTurn(codexHome, threadId, clientId);
  assert.deepEqual(completed, { id: turnId, status: "completed", text: "file written" });
});


test("a short TTL does not open VS Code when too little claim time remains", async () => {
  let wakes = 0;
  const nowMs = Date.now();
  const task = {
    taskId: "short-ttl", sessionId: threadId, desktopMessageId: "short-client",
    desktopQueuedAt: nowMs - 9500, ttlMs: 20_000, createdAt: new Date(nowMs).toISOString(),
  };
  const desktop = createDesktopDispatch({
    platform: "win32", homeDir: os.homedir(), env: {}, findBin: () => "unused",
    online: async () => false, vscodeOnline: async () => true,
    wakeVSCode: async () => { wakes++; return true; },
    read: () => null, now: () => nowMs,
  });
  await desktop.inspect(task);
  assert.equal(wakes, 0);
});

async function fixture(t, {
  desktopOnline = async () => true,
  vscodeOnline = async () => true,
  loseQueueReceipt = false,
  failReadsAfterQueueDelete = false,
} = {}) {
  const dir = await temporary(t);
  const queue = [];
  const requests = [];
  let turn = null;
  let latest = null;
  let wakes = 0;
  let desktopWakes = 0;
  let nowMs = Date.now();
  let failReads = false;
  const desktop = createDesktopDispatch({
    platform: "win32", homeDir: os.homedir(), env: {}, findBin: () => "unused",
    online: desktopOnline, vscodeOnline, wake: async () => { desktopWakes++; },
    wakeVSCode: async () => { wakes++; return true; },
    read: () => { if (failReads) throw new Error("SQLite busy"); return turn; },
    readLatest: () => latest,
    now: () => nowMs,
    server: async (_options, fn) => fn({
      request: async (method, params) => {
        requests.push({ method, params });
        if (method === "thread/queue/add") {
          if (!params.threadId) throw Object.assign(new Error("missing field `threadId`"), { code: -32602 });
          const item = { id: `queue-${queue.length}`, clientUserMessageId: params.clientUserMessageId };
          queue.push(item);
          if (loseQueueReceipt) throw new Error("connection lost after queue submission");
          return { queuedSubmission: item };
        }
        if (method === "thread/queue/list") return { data: queue };
        if (method === "thread/queue/delete") {
          const i = queue.findIndex(q => q.id === params.queuedSubmissionId);
          if (i >= 0) queue.splice(i, 1);
          if (failReadsAfterQueueDelete) failReads = true;
          return { deleted: i >= 0 };
        }
        throw new Error(`Unexpected RPC ${method}`);
      },
    }),
  });
  const provider = {
    probe: () => ({ engine: "codex", available: true, supportsPush: true, transport: "codex_app_server" }),
    getSessionStatus: async () => ({ busy: false }),
    pushMessage: async ({ targetId, message, ...rest }) => desktop.pushExisting({ threadId: targetId, prompt: message, ...rest }),
    inspect: desktop.inspect,
    cancel: desktop.cancel,
  };
  const hub = createAgentHub({ baseDir: path.join(dir, "hub"), homeDir: dir, defaultCwd: dir, providers: new Map([["codex", provider]]) });
  t.after(() => hub.close());
  return {
    hub, desktop, queue, requests,
    advance: ms => { nowMs += ms; },
    setTurn: value => { turn = value; },
    setLatest: value => { latest = value; },
    allowReads: () => { failReads = false; },
    wakes: () => wakes,
    desktopWakes: () => desktopWakes,
  };
}

test("LocalMCP queues into the existing VS Code Codex thread when independent Codex Desktop is offline", async t => {
  let desktopChecks = 0;
  let vscodeChecks = 0;
  const f = await fixture(t, {
    desktopOnline: async () => { desktopChecks++; return false; },
    vscodeOnline: async () => { vscodeChecks++; return true; },
  });
  f.setLatest({ id: "existing-writer-turn", status: "inProgress" });

  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "VS Code follow-up" });
  const task = f.hub.store.getTask(sent.task.taskId);
  assert.equal(desktopChecks, 1);
  assert.equal(vscodeChecks, 1);
  assert.equal(task.sessionId, threadId);
  assert.equal(task.status, "working");
  assert.equal(task.result, undefined, "queue acceptance is not a reply");
  assert.equal(task.desktopVSCodeWakeStatus, "requested");
  assert.ok(task.desktopVSCodeWakeAttemptedAt);
  assert.equal(f.wakes(), 1);
  assert.equal(f.desktopWakes(), 0);
  assert.equal(f.queue.length, 1);
  assert.equal(f.queue[0].clientUserMessageId, task.desktopMessageId);
  assert.equal(f.requests.filter(r => r.method === "thread/queue/add" && r.params.threadId).length, 1);
  assert.equal(f.requests.some(r => r.method === "thread/start"), false);
  assert.equal(f.requests.some(r => r.method === "turn/interrupt"), false, "the current writer stays in control");

  f.hub.store.updateTask(sent.task.taskId, { desktopQueuedAt: Date.now() - 20_000 });
  const stillWaiting = await f.hub._refreshTask(sent.task.taskId);
  assert.equal(stillWaiting.status, "working");
  assert.equal(f.wakes(), 1, "tracking does not repeat the VS Code open request");
  assert.equal(f.requests.filter(r => r.method === "thread/queue/add" && r.params.threadId).length, 1);

  f.setTurn({ id: "vscode-reply", status: "completed", text: "reply from VS Code" });
  const completed = await f.hub._refreshTask(sent.task.taskId);
  assert.equal(completed.status, "completed");
  assert.equal(completed.result.summary, "reply from VS Code");
});

test("An unknown VS Code queue acknowledgement stays tracked without resubmission", async t => {
  const f = await fixture(t, {
    desktopOnline: async () => false,
    vscodeOnline: async () => true,
    loseQueueReceipt: true,
  });

  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "preserve the original submission" });
  const task = f.hub.store.getTask(sent.task.taskId);
  assert.equal(task.status, "working");
  assert.equal(task.result, undefined);
  assert.match(task.statusMessage, /acknowledgement unknown/i);
  assert.equal(task.desktopQueueId, undefined);
  assert.equal(f.queue.length, 1);
  assert.equal(f.wakes(), 1);
  assert.equal(f.desktopWakes(), 0);

  f.hub.store.updateTask(sent.task.taskId, { desktopQueuedAt: Date.now() - 20_000 });
  const stillWaiting = await f.hub._refreshTask(sent.task.taskId);
  assert.equal(stillWaiting.status, "working");
  assert.equal(f.queue.length, 1);
  assert.equal(f.wakes(), 1);
  assert.equal(f.requests.filter(r => r.method === "thread/queue/add" && r.params.threadId).length, 1);
});

test("a Codex approval reply without task_id resolves the waiting interaction", async t => {
  const f = await fixture(t);
  const pending = f.hub.store.createTask({
    engine: "codex", sessionId: threadId, prompt: "approval fixture", status: "working",
    transport: "codex_app_server",
  });
  f.hub.store.updateTask(pending.taskId, {
    status: "input_required", inputRequests: { acp_permission: { requestId: "permission-1", options: [] } },
  });
  const resolved = [];
  f.hub.respondToAcpPermission = async (input) => { resolved.push(input); return { ok: true }; };

  const reply = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "allow" });
  assert.equal(reply.task.taskId, pending.taskId);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].taskId, pending.taskId);
  assert.equal(resolved[0].allow, true);
  assert.equal(f.queue.length, 0, "an approval reply never becomes a normal queued message");
});

test("Codex notify preserves slash-leading text and omitted wait cursors", async t => {
  const f = await fixture(t);
  let captured = null;
  f.hub.dispatchTask = async (input) => {
    captured = input;
    return { task: { taskId: "captured-task", sessionId: threadId }, delivery: "queue", transport: "fixture" };
  };
  await f.hub.notifyOrInbox({
    action: "send", to_agent: `codex:${threadId}`, message: "/plan leave this literal",
  });
  assert.equal(captured.prompt, "/plan leave this literal");
  assert.equal(captured._preservePrompt, true);
  assert.equal(Object.hasOwn(captured, "wait_ms"), false);
  assert.equal(Object.hasOwn(captured, "after_seq"), false);
});

test("an unconfirmed queue removal is not retried after a transient history read error", async t => {
  const f = await fixture(t, { failReadsAfterQueueDelete: true });
  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "check removal receipt" });
  f.hub.store.updateTask(sent.task.taskId, { desktopQueuedAt: Date.now() - 100_000, ttlMs: 60_000 });
  const uncertain = await f.hub._refreshTask(sent.task.taskId);
  assert.equal(uncertain.status, "working");
  assert.equal(uncertain.desktopQueueRemovalUnconfirmed, true);
  assert.match(uncertain.statusMessage, /do not resend/i);
  assert.equal(f.requests.filter(r => r.method === "thread/queue/delete").length, 1);

  f.allowReads();
  await f.hub._refreshTask(sent.task.taskId);
  assert.equal(f.requests.filter(r => r.method === "thread/queue/delete").length, 1);

  f.advance(60_001);
  const expired = await f.hub._refreshTask(sent.task.taskId);
  assert.equal(expired.status, "failed");
  assert.match(expired.statusMessage, /check the original thread before retrying/i);
  assert.equal(f.requests.filter(r => r.method === "thread/queue/delete").length, 1);
});

test("VS Code is not opened when the independent Codex Desktop client is still online", async t => {
  const f = await fixture(t, {
    desktopOnline: async () => true,
    vscodeOnline: async () => true,
  });
  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "leave the existing desktop client in control" });
  f.advance(20_000);
  await f.hub._refreshTask(sent.task.taskId);
  assert.equal(f.desktopWakes(), 1);
  assert.equal(f.wakes(), 0);
});

test("Codex notify persists the same-thread queue receipt, monitors wake and requires an actual reply", async t => {
  const f = await fixture(t, { desktopOnline: async () => false, vscodeOnline: async () => true });
  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "test follow-up" });
  assert.equal(sent.sessionId, threadId);
  assert.ok(sent.task.taskId);
  let task = f.hub.store.getTask(sent.task.taskId);
  assert.equal(task.status, "working");
  assert.equal(task.transport, "codex_desktop_wake");
  assert.ok(task.desktopMessageId);
  assert.equal(task.desktopQueueId, f.queue[0].id);
  assert.ok(f.hub._monitorTimer);
  f.hub.store.updateTask(task.taskId, { desktopQueuedAt: Date.now() - 20_000 });
  task = await f.hub._refreshTask(task.taskId);
  assert.equal(f.wakes(), 1);
  assert.equal(task.desktopVSCodeWakeStatus, "requested");
  assert.equal(task.status, "working", "opening a URI does not prove delivery");
  f.setTurn({ id: "turn-1", status: "completed", text: "received" });
  task = await f.hub._refreshTask(task.taskId);
  assert.equal(task.status, "completed");
  assert.equal(task.result.summary, "received");
  assert.equal(f.requests.some(r => r.method === "thread/start"), false);
});

test("Codex notify timeout removes only its own queue item without interrupting other work", async t => {
  const f = await fixture(t);
  f.queue.push({ id: "someone-elses-queue", clientUserMessageId: "someone-elses-message" });
  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "timeout check" });
  f.hub.store.updateTask(sent.task.taskId, { desktopQueuedAt: Date.now() - 100_000 });
  const task = await f.hub._refreshTask(sent.task.taskId);
  assert.equal(task.status, "failed");
  assert.deepEqual(f.queue, [{ id: "someone-elses-queue", clientUserMessageId: "someone-elses-message" }]);
  assert.equal(f.requests.some(r => r.method === "turn/interrupt"), false);
});

test("Desktop interruption detection reads only the target thread's latest turn", async t => {
  const dir = await temporary(t);
  const db = new DatabaseSync(path.join(dir, "thread_history_1.sqlite"));
  try {
    db.exec("CREATE TABLE thread_turns(thread_id,turn_id,status,rollout_ordinal)");
    const insert = db.prepare("INSERT INTO thread_turns VALUES(?,?,?,?)");
    insert.run(threadId, "old", "completed", 1);
    insert.run(threadId, "stopped", "interrupted", 2);
    insert.run("unrelated", "other", "completed", 99);
    assert.deepEqual({ ...readDesktopLatestTurn(dir, threadId) }, { id: "stopped", status: "interrupted" });
    insert.run(threadId, "resumed", "completed", 3);
    assert.equal(readDesktopLatestTurn(dir, threadId).status, "completed");
    assert.equal(readDesktopLatestTurn(dir, "missing"), null);
  } finally { db.close(); }
});

test("An interrupted desktop thread rejects before queueing, waking or opening a new conversation", async t => {
  const f = await fixture(t);
  f.setLatest({ id: "interrupted-turn", status: "interrupted" });
  await assert.rejects(
    f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "do not enqueue" }),
    error => error.code === "CODEX_QUEUE_PAUSED_AFTER_INTERRUPT" && error.issue === "session_input_required"
  );
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.queue, []);
  assert.equal(f.wakes(), 0);
  f.setLatest({ id: "new-turn", status: "completed" });
  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "now allowed" });
  assert.equal(sent.task.sessionId, threadId);
  assert.equal(f.queue.length, 1);
});

test("An interruption after enqueue cleans only the matching message and skips repeated URI prompts", async t => {
  const f = await fixture(t);
  f.queue.push({ id: "other", clientUserMessageId: "other-client" });
  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "pause race" });
  f.setLatest({ id: "stopped", status: "interrupted" });
  const task = await f.hub._refreshTask(sent.task.taskId);
  assert.equal(task.status, "failed");
  assert.match(task.statusMessage, /interrupted turn/);
  assert.deepEqual(f.queue, [{ id: "other", clientUserMessageId: "other-client" }]);
  assert.equal(f.wakes(), 0);
  assert.equal(f.requests.some(r => r.method === "turn/interrupt"), false);
});

test("A matching running turn takes precedence over the latest interrupted history row", async t => {
  const f = await fixture(t);
  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "running" });
  f.setLatest({ id: "other-stopped", status: "interrupted" });
  f.setTurn({ id: "our-turn", status: "inProgress" });
  const task = await f.hub._refreshTask(sent.task.taskId);
  assert.equal(task.status, "working");
  assert.equal(task.desktopTurnId, "our-turn");
  assert.equal(f.requests.some(r => r.method === "thread/queue/delete"), false);
});

test("UI completion heuristics inspect the native receipt instead of freezing desktop tracking", async t => {
  const f = await fixture(t);
  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "check receipt" });
  const task = f.hub.store.getTask(sent.task.taskId);
  const calls = [];
  resolveSessionTaskCalibration(f.hub, (...args) => calls.push(args), [task], {}, {
    status: "ready", _logTerminalDone: true, sourceMtimeMs: Date.now() + 1000,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].taskId, task.taskId);
  assert.equal(calls[0][1], undefined, "mtime must not synthesize result_verification for native receipts");
  assert.equal(f.hub.store.getTask(task.taskId).status, "working");
});

test("A saved result-verification marker recovers from its exact desktop reply", async t => {
  const f = await fixture(t);
  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "recover old receipt" });
  const task = f.hub.store.getTask(sent.task.taskId);
  markTaskResultUnverified(f.hub.store, task);
  f.setTurn({ id: "verified-turn", status: "completed", text: "exact reply" });
  const recovered = await f.hub._refreshTask(task.taskId);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.result.summary, "exact reply");
  assert.equal(recovered.desktopTurnStatus, "completed");
  assert.equal(recovered.inputRequests, undefined);
  assert.equal(f.hub._formatTaskView(recovered).taskSettled, true);
});

test("A receipt never overwrites a real approval or invents an unmatched completion", async t => {
  const f = await fixture(t);
  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "await proof" });
  const task = f.hub.store.getTask(sent.task.taskId);
  markTaskResultUnverified(f.hub.store, task);
  assert.equal((await f.hub._refreshTask(task.taskId)).status, "input_required");
  f.hub.store.updateTask(task.taskId, { inputRequests: { result_verification: { requestId: "rv" }, approval: { requestId: "permission" } } });
  f.setTurn({ id: "complete", status: "completed", text: "reply" });
  const unchanged = await f.hub._refreshTask(task.taskId);
  assert.equal(unchanged.status, "input_required");
  assert.equal(unchanged.inputRequests.approval.requestId, "permission");
});

test("Expired desktop tracking still accepts a matched terminal receipt", async t => {
  const f = await fixture(t);
  f.setTurn({ id: "old-turn", status: "completed", text: "historical exact reply" });
  const patch = await f.desktop.inspect({
    taskId: "expired", sessionId: threadId, desktopMessageId: "exact-message", desktopQueuedAt: 0,
    createdAt: new Date(0).toISOString(), ttlMs: 1,
  });
  assert.equal(patch.status, "completed");
  assert.equal(patch.result.summary, "historical exact reply");
  assert.equal(f.requests.length, 0);
});

test("Live status drops a completed native turn before the monitor next polls", async t => {
  const f = await fixture(t);
  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "live status" });
  f.setTurn({ id: "turn", status: "inProgress" });
  await f.hub._refreshTask(sent.task.taskId);
  assert.ok(f.desktop.sessions().has(threadId));
  f.setTurn({ id: "turn", status: "completed", text: "done" });
  f.advance(1001);
  assert.equal(f.desktop.sessions().has(threadId), false);
});

test("A large session list does not reread native SQLite for every conversation", async () => {
  let reads = 0;
  let nowMs = 1000;
  const desktop = createDesktopDispatch({
    homeDir: os.homedir(), env: {}, findBin: () => "unused", now: () => nowMs,
    read: () => { reads++; return { id: "live", status: "inProgress" }; }, readLatest: () => null,
  });
  await desktop.inspect({ taskId: "live", sessionId: threadId, desktopMessageId: "live", desktopQueuedAt: Date.now() });
  reads = 0;
  for (let i = 0; i < 500; i++) desktop.sessions();
  assert.equal(reads, 1);
  nowMs += 1001;
  desktop.sessions();
  assert.equal(reads, 2);
});

test("An older task's receipt cannot remove a newer live task in the same thread", async () => {
  const desktop = createDesktopDispatch({
    platform: "win32", homeDir: os.homedir(), env: {}, findBin: () => "unused",
    read: (_home, _sid, message) => message === "old"
      ? { id: "old-turn", status: "completed", text: "old answer" }
      : { id: "new-turn", status: "inProgress" },
    readLatest: () => null,
  });
  const newer = { taskId: "new", sessionId: threadId, desktopMessageId: "new", desktopQueuedAt: Date.now() };
  await desktop.inspect(newer);
  await desktop.inspect({ ...newer, taskId: "old", desktopMessageId: "old" });
  assert.equal(desktop.sessions().get(threadId).taskId, "new");
});

test("Cancel after desktop completion is idempotent and never claims to release a foreign writer", async t => {
  const f = await fixture(t);
  const sent = await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "already finished" });
  f.setTurn({ id: "finished", status: "completed", text: "done" });
  for (let i = 0; i < 2; i++) {
    const result = await f.hub.getOrUpdateResult({ task_id: sent.task.taskId, action: "cancel" });
    assert.equal(result.ok, true);
    assert.equal(result.alreadySettled, true);
    assert.equal(result.task.status, "completed");
    assert.equal(result.task.executionOwner, "original_client");
    assert.equal(result.task.localWriterHeld, false);
    assert.equal(result.task.writerReleaseRequired, false);
    assert.equal(result.task.writerReleased, undefined);
  }
  assert.equal(f.requests.some(r => r.method === "turn/interrupt"), false);
});

test("UI preserves desktop transport instead of promising RPC stop and steer", () => {
  const item = { engine: "codex", transport: "codex_desktop_wake", status: "running" };
  const probe = { available: true, supportsPush: true, transport: "codex_app_server", steerSupported: true };
  attachReplyCapabilities([item], new Map([["codex", probe]]), []);
  assert.equal(item.transport, "codex_desktop_wake");
  assert.equal(item.steerSupported, false);
  assert.equal(item.queueSupported, true);
  assert.equal(resolveSessionControlCapabilities(item).interruptSupported, false);
  assert.equal(resolveSessionControlCapabilities(item).nativeQueueSupported, true);
  assert.equal(resolveSessionStopCapability(item).canStop, false);
});

test("Agent search advertises actual external ownership even when the engine probe offers RPC", async t => {
  const f = await fixture(t);
  await f.hub.notifyOrInbox({ action: "send", to_agent: `codex:${threadId}`, message: "fixture" });
  f.hub.setSessionSearcher(() => ({ sessions: [{
    engine: "codex", sessionId: threadId, status: "running", title: "fixture",
  }] }));
  const result = await f.hub.listAgents({ engine: "codex", query: "fixture", include_sessions: true });
  assert.equal(result.discoveredSessions.length, 1);
  const session = result.discoveredSessions[0];
  assert.equal(session.transport, "codex_desktop_wake");
  assert.equal(session.interruptSupported, false);
  assert.equal(session.steerSupported, false);
  assert.equal(session.writerReleaseRequired, false);
});

test("Completion racing queue cleanup is kept as completed, never mislabeled unsent", async () => {
  for (const paused of [false, true]) {
    let reads = 0;
    const desktop = createDesktopDispatch({
      platform: "win32", homeDir: os.homedir(), env: {}, findBin: () => "unused",
      read: () => ++reads === 1 ? null : { id: "claimed", status: "completed", text: "real reply" },
      readLatest: () => paused ? { status: "interrupted" } : null,
      server: async () => { throw new Error("Must not mutate a completed turn"); },
    });
    const result = await desktop.inspect({ taskId: "racing", sessionId: threadId, desktopMessageId: "exact", desktopQueuedAt: 0 });
    assert.equal(result.status, "completed");
    assert.equal(result.result.summary, "real reply");
  }
});
