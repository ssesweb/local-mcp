import test from "node:test";
import assert from "node:assert/strict";

import { createWebPlannerDelegateWatcher } from "../../src/bridge/web-planner/delegate-watcher.js";

function createQueue() {
  const queue = [];
  return {
    queue,
    setTimer: fn => {
      queue.push(fn);
      return queue.length;
    },
    clearTimer: () => {},
  };
}

async function runNext(queue) {
  const fn = queue.shift();
  assert.ok(fn, "expected a scheduled watcher tick");
  fn();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

test("web planner delegate watcher: polls until completed and feeds completeDelegate", async () => {
  const timers = createQueue();
  const settled = [];
  let polls = 0;
  let completedWith = null;

  const watcher = createWebPlannerDelegateWatcher({
    getAgentTask: async () => {
      polls += 1;
      return polls === 1
        ? { ok: true, status: "working" }
        : { ok: true, status: "completed", summary: "读取完成" };
    },
    completeDelegate: (runId, result) => {
      completedWith = { runId, result };
      return { ok: true, prompt: "next prompt", state: { runId, status: "awaiting_plan", round: 2 } };
    },
    onSettled: next => settled.push(next),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  assert.equal(watcher.watch({ runId: "wp-1", taskId: "task-1" }), true);
  assert.equal(watcher.watch({ runId: "wp-1", taskId: "task-1" }), false);
  assert.equal(timers.queue.length, 1);

  await runNext(timers.queue);
  assert.equal(polls, 1);
  assert.equal(completedWith, null);
  assert.equal(timers.queue.length, 1);

  await runNext(timers.queue);
  assert.equal(polls, 2);
  assert.equal(completedWith.runId, "wp-1");
  assert.deepEqual(completedWith.result, { ok: true, summary: "读取完成" });
  assert.equal(settled.length, 1);
  assert.equal(watcher.activeCount(), 0);
});

test("web planner delegate watcher: failed/cancelled tasks settle with an error", async () => {
  const timers = createQueue();
  const results = [];
  const watcher = createWebPlannerDelegateWatcher({
    getAgentTask: async () => ({ ok: true, status: "failed", error: "boom" }),
    completeDelegate: (runId, result) => {
      results.push(result);
      return { ok: true };
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  watcher.watch({ runId: "wp-2", taskId: "task-2" });
  await runNext(timers.queue);
  assert.deepEqual(results, [{ ok: false, error: "boom" }]);
  assert.equal(watcher.activeCount(), 0);
});

test("web planner delegate watcher: stops when the run is no longer executing or the timer expires", async () => {
  const timers = createQueue();
  let polls = 0;
  let nowValue = 0;
  const watcher = createWebPlannerDelegateWatcher({
    getAgentTask: async () => {
      polls += 1;
      return { ok: true, status: "working" };
    },
    completeDelegate: () => assert.fail("must not complete a stopped run"),
    getRunStatus: () => "stopped",
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => nowValue,
    timeoutMs: 100,
  });
  watcher.watch({ runId: "wp-3", taskId: "task-3" });
  await runNext(timers.queue);
  assert.equal(polls, 0);
  assert.equal(watcher.activeCount(), 0);

  const timers2 = createQueue();
  const timeouts = [];
  nowValue = 0;
  const watcher2 = createWebPlannerDelegateWatcher({
    getAgentTask: async () => ({ ok: true, status: "working" }),
    completeDelegate: (runId, result) => {
      timeouts.push(result);
      return { ok: true };
    },
    setTimer: timers2.setTimer,
    clearTimer: timers2.clearTimer,
    now: () => nowValue,
    timeoutMs: 100,
  });
  watcher2.watch({ runId: "wp-4", taskId: "task-4" });
  nowValue = 1000;
  await runNext(timers2.queue);
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].ok, false);
  assert.match(timeouts[0].error, /delegate_timeout/);
});
