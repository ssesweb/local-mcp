import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";

import { createCodexAppServerPool } from "../../src/agents/providers/codex-rpc.js";
import { createAgentHub } from "../../src/agents/hub.js";

// Run the JSONL transport over in-memory streams without a real CLI or session.
function fixture(t) {
  const home = join(tmpdir(), `codex-test-${randomUUID()}`);
  t.after(() => rm(home, { recursive: true, force: true }));
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const threadId = randomUUID();
  const requests = [];
  const responses = [];
  const state = { active: false, turn: 0, other: [], processClosed: false, readError: null };
  child.stdin.on("finish", () => { state.processClosed = true; });
  const pool = createCodexAppServerPool({
    homeDir: home,
    env: { HOME: home, CODEX_HOME: join(home, ".codex") },
    spawnAppServer: ({ args }) => {
      state.args = args;
      return child;
    },
    idleTtlMs: 0,
  });
  t.after(() => pool.close());

  const out = (message) => child.stdout.write(JSON.stringify(message) + "\n");
  const notify = (method, params) => out({ method, params: { threadId, ...params } });
  const thread = () => ({
    id: threadId, sessionId: threadId, status: { type: state.active ? "active" : "idle" },
  });
  const complete = (turnId = `turn-${state.turn}`) => {
    if (turnId === `turn-${state.turn}`) {
      state.active = false;
      notify("item/completed", { turnId, item: { type: "agentMessage", phase: "final_answer", text: "Done" } });
    }
    notify("turn/completed", { turn: { id: turnId, status: "completed" } });
  };

  child.stdin.on("data", (chunk) => {
    const msg = JSON.parse(chunk.toString());
    if (!msg.method || msg.id === undefined) {
      responses.push(msg);
      return;
    }
    requests.push(msg);
    const ok = (result) => out({ id: msg.id, result });
    switch (msg.method) {
      case "turn/start": {
        state.turn++;
        state.active = true;
        if (state.injectLate && state.turn === 2) complete("turn-1");
        const turn = { id: `turn-${state.turn}`, status: "inProgress" };
        notify("turn/started", { threadId: msg.params.threadId, turn });
        return ok({ turn });
      }
      case "turn/interrupt":
        if (state.refuseInterrupt) return out({ id: msg.id, error: { code: -32000, message: "interrupt failed" } });
        if (state.interrupt) {
          state.active = false;
          notify("turn/completed", { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: "interrupted" } });
        }
        return ok({});
      case "thread/loaded/list": {
        const other = state.other.map((item) => item.id);
        if (!state.paginate) return ok({ data: [threadId, ...other], nextCursor: null });
        if (!msg.params.cursor) return ok({ data: [threadId], nextCursor: "page-two" });
        return ok({ data: other, nextCursor: null });
      }
      case "thread/read":
        if (state.readError) return out({ id: msg.id, error: state.readError });
        return ok({ thread: state.other.find((item) => item.id === msg.params.threadId) ?? thread() });
      case "thread/resume":
        if (state.alreadyLoaded) return out({ id: msg.id, error: { code: -32000, message: "thread already loaded" } });
        if (msg.params.threadId !== threadId) return ok({ thread: { id: msg.params.threadId, status: { type: "idle" } } });
        return ok({ thread: thread() });
      case "thread/start":
        return ok({ thread: thread() });
      case "thread/unsubscribe":
        ok({ status: "unsubscribed" });
        if (state.pauseClose) state.emitClose = () => notify("thread/closed");
        else notify("thread/closed");
        return;
      case "thread/backgroundTerminals/list":
        if (state.pageTerminals && state.terminals.length > 1) {
          if (!msg.params.cursor) return ok({ data: state.terminals.slice(0, 1), nextCursor: "more" });
          return ok({ data: state.terminals.slice(1), nextCursor: null });
        }
        return ok({ data: state.terminals ?? [], nextCursor: null });
      case "thread/backgroundTerminals/terminate":
        if (!state.linger) state.terminals = state.terminals.filter((item) => item.processId !== msg.params.processId);
        return ok({ terminated: true });
      case "thread/queue/list":
        return ok({ data: state.queueFor === msg.params.threadId ? [{ id: "queued" }] : [], nextCursor: null });
      default:
        return ok({});
    }
  });

  const calls = (method) => requests.filter((msg) => msg.method === method);
  const send = (taskId, deliveryMode = "auto", config = null) => pool.runTurn({
    bin: "fake", threadId, taskId, prompt: taskId, deliveryMode, config,
  });
  const approval = (turnId, method = "item/commandExecution/requestApproval", id = 9000) => out({
    id, method,
    params: { threadId, turnId, itemId: "mock-request", command: "dummy" },
  });
  const command = (id, source = "agent", turnId = `turn-${state.turn}`) => {
    notify("item/started", { turnId, item: { id, type: "commandExecution", source, command: "dummy" } });
  };
  return { pool, home, state, send, complete, notify, approval, command, threadId, calls, responses };
}

test("Codex app-server uses its on-request default without adding a turn-level override", async (t) => {
  const { pool, home, calls } = fixture(t);
  await pool.runTurn({ bin: "fake", cwd: home, taskId: "default-permissions", prompt: "create a file" });

  const threadStart = calls("thread/start")[0].params;
  const turnStart = calls("turn/start")[0].params;
  assert.equal(threadStart.approvalPolicy, "on-request");
  assert.equal(threadStart.sandbox, undefined);
  assert.equal(turnStart.approvalPolicy, undefined);
  assert.equal(turnStart.sandboxPolicy, undefined);
});

test("resuming a Codex thread leaves its existing permission policy intact", async (t) => {
  const { pool, home, threadId, calls } = fixture(t);
  await pool.runTurn({ bin: "fake", cwd: home, threadId, taskId: "resumed-existing-policy", prompt: "continue" });

  const resume = calls("thread/resume")[0].params;
  const turnStart = calls("turn/start")[0].params;
  assert.equal(resume.approvalPolicy, undefined);
  assert.equal(resume.sandbox, undefined);
  assert.equal(turnStart.approvalPolicy, undefined);
  assert.equal(turnStart.sandboxPolicy, undefined);
});

test("explicit Codex approval and sandbox modes are preserved", async (t) => {
  const { pool, home, calls } = fixture(t);
  await pool.runTurn({
    bin: "fake", cwd: home, taskId: "explicit-mode", prompt: "check settings",
    approvalPolicy: "on-request", sandbox: "workspace-write",
  });

  const threadStart = calls("thread/start")[0].params;
  const turnStart = calls("turn/start")[0].params;
  assert.equal(threadStart.approvalPolicy, "on-request");
  assert.equal(threadStart.sandbox, "workspace-write");
  assert.equal(turnStart.approvalPolicy, "on-request");
  assert.equal(turnStart.sandboxPolicy, undefined);
});

test("explicit Codex Full Auto keeps no-approval and full-access settings", async (t) => {
  const { pool, home, calls } = fixture(t);
  await pool.runTurn({
    bin: "fake", cwd: home, taskId: "explicit-full-auto", prompt: "create a file",
    approvalPolicy: "never",
  });

  const threadStart = calls("thread/start")[0].params;
  const turnStart = calls("turn/start")[0].params;
  assert.equal(threadStart.approvalPolicy, "never");
  assert.equal(threadStart.sandbox, "danger-full-access");
  assert.equal(turnStart.approvalPolicy, "never");
  assert.deepEqual(turnStart.sandboxPolicy, { type: "dangerFullAccess" });
});

test("host write restriction clamps explicit Codex Full Auto at thread and turn scope", async (t) => {
  const { pool, home, calls, approval, responses } = fixture(t);
  await pool.runTurn({
    bin: "fake", cwd: home, taskId: "host-restricted", prompt: "try restricted actions",
    approvalPolicy: "never",
    config: { state: { allowWrites: false, allowShell: true } },
  });

  const threadStart = calls("thread/start")[0].params;
  const turnStart = calls("turn/start")[0].params;
  assert.equal(threadStart.approvalPolicy, "on-request");
  assert.equal(threadStart.sandbox, "read-only");
  assert.equal(turnStart.approvalPolicy, "on-request");
  assert.deepEqual(turnStart.sandboxPolicy, { type: "readOnly" });

  approval("turn-1", "item/fileChange/requestApproval", 9001);
  await flush();
  assert.equal(responses.find((msg) => msg.id === 9001)?.result?.decision, "decline");
});

test("runtime read-only mode clamps explicit Codex Full Auto on already-loaded turns and approvals", async (t) => {
  const { pool, home, threadId, state, calls, approval, responses } = fixture(t);
  state.alreadyLoaded = true;
  await pool.runTurn({
    bin: "fake", cwd: home, threadId, taskId: "read-only-resume", prompt: "try restricted actions",
    approvalPolicy: "never",
    config: { state: { allowWrites: true, allowShell: true }, isReadOnlyMode: () => true },
  });

  const resume = calls("thread/resume")[0].params;
  const turnStart = calls("turn/start")[0].params;
  assert.equal(resume.approvalPolicy, "on-request");
  assert.equal(resume.sandbox, "read-only");
  assert.equal(turnStart.approvalPolicy, "on-request");
  assert.deepEqual(turnStart.sandboxPolicy, { type: "readOnly" });
  approval("turn-1", "item/fileChange/requestApproval", 9011);
  approval("turn-1", "item/commandExecution/requestApproval", 9012);
  await flush();
  assert.equal(responses.find((msg) => msg.id === 9011)?.result?.decision, "decline");
  assert.equal(responses.find((msg) => msg.id === 9012)?.result?.decision, "decline");
});

test("a completed turn releases the correct writer exactly once", async (t) => {
  const { send, complete, state, calls, threadId } = fixture(t);
  await send("first");
  complete();
  await flush();
  assert.deepEqual(calls("thread/unsubscribe").map((msg) => msg.params.threadId), [threadId]);
  assert.deepEqual(state.args.slice(-2), ["-c", "thread_unload_delay_secs=0"]);
  assert.equal(state.processClosed, true);
});

test("simultaneous messages steer only the active turn without replacing its tracking entry", async (t) => {
  const { send, complete, pool, calls } = fixture(t);
  const [first, ...steers] = await Promise.all(Array.from({ length: 12 }, (_, i) => send(`task-${i}`)));
  assert.equal(calls("turn/start").length, 1);
  assert.equal(steers.length, 11);
  assert.ok(steers.every((s) => s.turnId === first.turnId && s.steered && s.targetTaskId === "task-0"));
  assert.ok(pool.hasActiveTask("task-0"));
  complete();
  await flush();
  assert.equal(calls("thread/unsubscribe").length, 1);
});

test("a rapid same-thread follow-up waits for thread/closed", async (t) => {
  const { send, complete, state, calls } = fixture(t);
  await send("one");
  state.pauseClose = true;
  complete();
  const follow = send("two");
  await flush();
  assert.equal(calls("thread/unsubscribe").length, 1);
  assert.equal(calls("thread/resume").length, 1);
  assert.equal(calls("turn/start").length, 1);
  state.emitClose();
  await follow;
  assert.equal(calls("turn/start").length, 2);
  assert.equal(state.processClosed, false);
  state.pauseClose = false;
  complete("turn-2");
  await flush();
  assert.equal(state.processClosed, true);
});

test("a live terminal prevents the writer from being unloaded", async (t) => {
  const { send, complete, state, calls, command } = fixture(t);
  await send("first");
  command("intentional");
  state.terminals = [{ itemId: "intentional", processId: "synthetic" }];
  complete();
  await flush();
  assert.equal(calls("thread/backgroundTerminals/list").length, 1);
  assert.equal(calls("thread/backgroundTerminals/terminate").length, 0);
  assert.equal(calls("thread/unsubscribe").length, 0);
});

test("an unrelated busy sibling does not keep another writer open", async (t) => {
  const { send, complete, state, calls, notify } = fixture(t);
  await send("first");
  state.other.push({ id: randomUUID(), sessionId: randomUUID(), status: { type: "active" } });
  complete();
  await flush();
  assert.equal(calls("thread/unsubscribe").length, 1);
  assert.equal(state.processClosed, false);
  notify("thread/closed", { threadId: state.other[0].id });
  await flush();
  assert.equal(state.processClosed, true);
});

test("a fresh loaded-thread snapshot prunes a sibling that disappeared", async (t) => {
  const { send, complete, state, calls } = fixture(t);
  await send("first");
  const siblingId = randomUUID();
  state.other.push({ id: siblingId, sessionId: randomUUID(), status: { type: "idle" } });
  complete();
  await flush();
  assert.equal(state.processClosed, false, "the loaded sibling keeps the shared process alive");

  state.other = [];
  await send("second");
  complete("turn-2");
  await flush();
  assert.equal(calls("thread/loaded/list").length, 2);
  assert.equal(state.processClosed, true, "the next full snapshot removes the stale sibling");
});

test("an unsupported writer-release RPC stops retrying without claiming release", async (t) => {
  const { send, complete, state, calls, pool, threadId } = fixture(t);
  await send("first");
  state.readError = { code: -32601, message: "method not found" };
  complete();
  await flush();
  const status = pool.getSessionStatus(threadId);
  assert.equal(status.status, "unknown");
  assert.equal(status.busy, false);
  assert.equal(status.writerReleased, false);
  assert.equal(pool.writerReleased({ taskId: "first", sessionId: threadId }), false);
  assert.equal(pool.listActiveSessions().get(threadId).writerReleased, false);
  const readsAtStop = calls("thread/read").length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls("thread/read").length, readsAtStop, "unsupported RPCs do not spin in the background");
  assert.equal(state.processClosed, true, "an unconfirmed handoff does not pin the idle app-server process");
});

test("thread/loaded/list follows nextCursor and releases after checking the last page", async (t) => {
  const { send, complete, state, calls, threadId } = fixture(t);
  await send("first");
  const attached = randomUUID();
  state.paginate = true;
  state.other.push({ id: attached, attachedToThreadId: threadId, status: { type: "idle" } });
  complete();
  await flush();
  assert.deepEqual(calls("thread/loaded/list").map((msg) => msg.params.cursor), [undefined, "page-two"]);
  for (const method of ["thread/backgroundTerminals/list", "thread/queue/list"]) {
    assert.ok(calls(method).some((msg) => msg.params.threadId === attached));
  }
  assert.deepEqual(calls("thread/unsubscribe").map((msg) => msg.params.threadId), [threadId]);
});

for (const busy of ["active", "queued"]) {
  test(`a nested ${busy} job prevents its ancestor from being unloaded`, async (t) => {
    const { send, complete, state, calls, threadId } = fixture(t);
    await send("first");
    const childId = randomUUID();
    const grandchildId = randomUUID();
    state.other.push(
      { id: grandchildId, parentThreadId: childId, status: { type: busy === "active" ? "active" : "idle" } },
      { id: childId, parentThreadId: threadId, status: { type: "idle" } },
    );
    if (busy === "queued") {
      state.paginate = true;
      state.queueFor = grandchildId;
    }
    complete();
    await flush();
    const method = busy === "queued" ? "thread/queue/list" : "thread/read";
    assert.ok(calls(method).some((msg) => msg.params.threadId === grandchildId));
    assert.equal(calls("thread/unsubscribe").length, 0);
  });
}

test("a late completion for an earlier turn cannot settle a fresh turn before its id arrives", async (t) => {
  const { send, complete, pool, state } = fixture(t);
  await send("first");
  complete();
  state.injectLate = true;
  await send("second");
  assert.ok(pool.hasActiveTask("second"));
});

test("a stale approval cannot block release after its request is resolved and its turn is over", async (t) => {
  const { send, complete, pool, approval, notify, threadId, calls } = fixture(t);
  const first = await send("first");
  approval(first.turnId);
  assert.equal(pool.getSessionStatus(threadId).status, "waiting");
  notify("serverRequest/resolved", { requestId: 9001 });
  assert.equal(pool.getSessionStatus(threadId).status, "waiting");
  notify("serverRequest/resolved", { requestId: 9000 });
  assert.equal(pool.getSessionStatus(threadId).status, "busy");
  complete();
  await flush();
  assert.equal(pool.getSessionStatus(threadId).status, "idle");
  assert.equal(calls("thread/unsubscribe").length, 1);
});

test("an old approval cannot become an approval for a different turn on the same thread", async (t) => {
  const { send, complete, pool, approval, threadId } = fixture(t);
  const first = await send("first");
  complete();
  await send("second");
  approval(first.turnId);
  assert.equal(pool.getSessionStatus(threadId).status, "busy");
});

test("a start cannot overtake a pending handoff while server still reports the prior turn active", async (t) => {
  const { send, pool, state, calls } = fixture(t);
  await send("first");
  const cancelled = await pool.cancelTurn({ taskId: "first" }); // Interrupt ack without a terminal event.
  assert.equal(cancelled.processKilled, false);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.writerReleased, false);
  assert.equal(pool.hasActiveTask("first"), true);
  assert.ok(state.active);
  await assert.rejects(send("second"), /previous turn still active/i);
  assert.equal(calls("turn/start").length, 1);
  state.active = false;
  await send("retry");
  assert.equal(calls("turn/start").length, 2);
});

test("a pending direct queue request cannot divert an explicit steer to the next turn", async (t) => {
  const { send, complete, pool, threadId, calls } = fixture(t);
  await send("first");
  const queued = send("second", "queue");
  const steer = pool.steerTurn({ threadId, taskId: "steer", prompt: "for first" });
  await flush();
  assert.equal(calls("turn/start").length, 1);
  assert.equal(calls("turn/steer")[0]?.params.expectedTurnId, "turn-1");
  complete();
  await Promise.all([queued, steer]);
  assert.equal(calls("turn/start").length, 2);
});

test("cancel stops the interrupted command, verifies its absence and waits for thread/closed", async (t) => {
  const { pool, send, state, calls, command, threadId } = fixture(t);
  await send("sleep");
  command("sleep-item");
  state.terminals = [{ itemId: "sleep-item", processId: "pty-1", osPid: 123 }];
  state.interrupt = state.pauseClose = true;
  let answered = false;
  const pending = pool.cancelTurn({ taskId: "sleep" }).then((value) => { answered = true; return value; });
  await flush();
  assert.deepEqual(calls("thread/backgroundTerminals/terminate").map((m) => m.params), [{ threadId, processId: "pty-1" }]);
  assert.equal(calls("thread/backgroundTerminals/list").length, 2);
  assert.equal(calls("thread/backgroundTerminals/clean").length, 0);
  assert.equal(state.processClosed, false);
  assert.equal(answered, false);
  assert.equal(pool.getSessionStatus(threadId).busy, true);
  assert.equal(pool.listActiveSessions().get(threadId).writerReleased, false);
  state.emitClose();
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.writerReleased, true);
  assert.equal(result.processKilled, false);
  await flush();
  assert.equal(state.processClosed, true);
  assert.equal(pool.getSessionStatus(threadId).busy, false);
  assert.equal(pool.listActiveSessions().has(threadId), false);
});

test("an unsubscribe reply alone cannot confirm release when thread/closed never arrives", async (t) => {
  const { pool, send, state, threadId } = fixture(t);
  await send("cancel");
  state.interrupt = state.pauseClose = true;
  const held = await pool.cancelTurn({ taskId: "cancel", sessionId: threadId });
  assert.equal(held.writerReleased, false);
  assert.equal(held.ok, false);
  assert.equal(state.processClosed, false);
  state.pauseClose = false;
  const retried = await pool.cancelTurn({ taskId: "cancel", sessionId: threadId });
  assert.equal(retried.writerReleased, true);
});

test("cancellation scans pages but preserves other turns, user shells and terminal interactions", async (t) => {
  const { pool, send, state, calls, command, threadId } = fixture(t);
  await send("sleep");
  command("mine", "unifiedExecStartup");
  command("foreign", "agent", "old-turn");
  command("interact", "unifiedExecInteraction");
  command("shell", "userShell");
  state.interrupt = state.pageTerminals = true;
  state.terminals = ["foreign", "interact", "shell", "mine"].map((itemId) => ({ itemId, processId: `pty-${itemId}` }));
  const result = await pool.cancelTurn({ taskId: "sleep", sessionId: threadId });
  assert.equal(result.ok, false);
  assert.equal(result.writerReleased, false);
  assert.match(result.warning, /background terminal/i);
  assert.deepEqual(calls("thread/backgroundTerminals/terminate").map((m) => m.params.processId), ["pty-mine"]);
  assert.equal(calls("thread/unsubscribe").length, 0);
  assert.equal(state.processClosed, false);
  assert.equal(pool.getSessionStatus(threadId).busy, true);
});

test("closing a cancelled thread leaves a concurrent turn on the same server intact", async (t) => {
  const { pool, state, send, threadId, calls } = fixture(t);
  await send("first");
  const sibling = randomUUID();
  await pool.runTurn({ bin: "fake", threadId: sibling, taskId: "sibling", prompt: "other" });
  state.other.push({ id: sibling, sessionId: sibling, status: { type: "active" } });
  state.interrupt = true;
  const result = await pool.cancelTurn({ taskId: "first" });
  await flush();
  assert.equal(result.writerReleased, true);
  assert.equal(state.processClosed, false);
  assert.equal(pool.hasActiveTask("sibling"), true);
  assert.deepEqual(calls("thread/unsubscribe").map((m) => m.params.threadId), [threadId]);
});

test("a stale cancel cannot interrupt a newer turn or reject its approval", async (t) => {
  const { pool, send, threadId, approval, calls } = fixture(t);
  const current = await send("current");
  approval(current.turnId);
  const result = await pool.cancelTurn({ taskId: "old", sessionId: threadId });
  assert.equal(result.ok, false);
  assert.equal(calls("turn/interrupt").length, 0);
  assert.equal(pool.getSessionStatus(threadId).waiting, true);
});

test("agent_result distinguishes interrupt failure, stopped-but-held and a confirmed release on retry", async (t) => {
  const { pool, home, state, command, threadId, calls } = fixture(t);
  const provider = { name: "codex", cancel: pool.cancelTurn, writerReleased: pool.writerReleased };
  const hub = createAgentHub({ baseDir: home, providers: new Map([["codex", provider]]) });
  t.after(() => hub.close());
  const { taskId } = hub.store.createTask({ engine: "codex", prompt: "sleep" });
  await pool.runTurn({ bin: "fake", threadId, taskId, prompt: "sleep", store: hub.store });
  const cancel = () => hub.getOrUpdateResult({ task_id: taskId, action: "cancel" });
  command("sleep");
  state.terminals = [{ itemId: "sleep", processId: "pty-sleep" }];
  state.refuseInterrupt = true;
  const failed = await cancel();
  assert.equal(failed.ok, false);
  assert.equal(failed.task.status, "working");
  assert.equal(calls("thread/backgroundTerminals/terminate").length, 0);
  state.refuseInterrupt = false;
  state.linger = state.interrupt = true;
  const held = await cancel();
  assert.equal(held.ok, false);
  assert.equal(held.task.status, "cancelled");
  assert.equal(held.writerReleased, false);
  const stopped = hub.store.getTask(taskId);
  assert.equal(stopped.codexWriterReleasedFor, undefined);
  assert.match(held.warnings[0], /background terminal/i);
  assert.equal(calls("thread/unsubscribe").length, 0);
  state.linger = false;
  const released = await cancel();
  assert.equal(released.ok, true);
  assert.equal(released.writerReleased, true);
  assert.equal((await cancel()).writerReleased, true);
  assert.equal((await hub.getOrUpdateResult({ task_id: taskId })).task.writerReleased, true);
  assert.equal(calls("turn/interrupt").length, 2);
  assert.equal(calls("thread/unsubscribe").length, 1);
  const restarted = createAgentHub({ baseDir: home, providers: new Map([["codex", { name: "codex" }]]) });
  t.after(() => restarted.close());
  const read = (action) => restarted.getOrUpdateResult({ task_id: taskId, action });
  assert.equal((await read("get")).task.writerReleased, true);
  assert.equal((await read("cancel")).writerReleased, true);
  assert.equal(restarted.store.getTask(taskId).lastUpdatedAt, stopped.lastUpdatedAt);
  restarted.store.repairTaskSessionId(taskId, randomUUID());
  assert.equal((await read("get")).task.writerReleased, false);
});
