import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createWebPlannerOrchestrator } from "../../src/bridge/web-planner/orchestrator.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("web planner orchestrator: createRun consumes round 1 and returns the first prompt", () => {
  const orchestrator = createWebPlannerOrchestrator({ idFactory: () => "run-1" });
  const created = orchestrator.createRun({ goal: "确认 package.json 的 name 字段", maxRounds: 3 });

  assert.equal(created.ok, true);
  assert.equal(created.runId, "run-1");
  assert.match(created.prompt, /请帮我规划下一步/);
  assert.equal(created.state.status, "awaiting_plan");
  assert.equal(created.state.round, 1);
  assert.deepEqual(created.state.roundBudget, { used: 1, max: 3, remaining: 2 });
  assert.equal(orchestrator.getRun("run-1").goal, "确认 package.json 的 name 字段");
});

test("web planner orchestrator: delegate calls real agent_dispatch and tracks the taskId", async () => {
  const dispatches = [];
  const orchestrator = createWebPlannerOrchestrator({
    idFactory: () => "run-1",
    dispatchAgent: async (action, context) => {
      dispatches.push({ action, context });
      return { ok: true, taskId: "task-1", sessionId: "codex:session-1" };
    },
  });
  const { runId } = orchestrator.createRun({ goal: "确认 name 字段" });

  const result = await orchestrator.handleReply(
    runId,
    '{"op":"delegate","agent":"A","task":"读取 package.json 的 name 字段","reason":"确认项目名"}'
  );

  assert.equal(result.ok, true);
  assert.equal(result.kind, "delegate");
  assert.equal(result.taskId, "task-1");
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].action.kind, "agent_dispatch");
  assert.equal(dispatches[0].action.engine, "codex");
  assert.equal(dispatches[0].action.prompt, "读取 package.json 的 name 字段");
  assert.equal(dispatches[0].context.runId, "run-1");
  assert.equal(dispatches[0].context.round, 1);
  assert.equal(result.state.status, "executing");
  assert.equal(result.state.activeTaskId, "task-1");
});

test("web planner orchestrator: invalid replies stay in awaiting_plan and return feedback", async () => {
  let dispatchCount = 0;
  const orchestrator = createWebPlannerOrchestrator({
    idFactory: () => "run-1",
    dispatchAgent: async () => {
      dispatchCount += 1;
      return { ok: true, taskId: "task-1" };
    },
  });
  const { runId } = orchestrator.createRun({ goal: "确认 name 字段" });

  const result = await orchestrator.handleReply(runId, "not json at all");

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "INVALID_JSON");
  assert.match(result.feedback, /格式校验未通过/);
  assert.equal(dispatchCount, 0);
  assert.equal(orchestrator.getRun(runId).status, "awaiting_plan");
});

test("web planner orchestrator: round budget stops the loop after the last allowed prompt", async () => {
  let taskSeq = 0;
  const orchestrator = createWebPlannerOrchestrator({
    idFactory: () => "run-1",
    maxRounds: 2,
    dispatchAgent: async () => ({ ok: true, taskId: `task-${++taskSeq}` }),
  });
  const { runId } = orchestrator.createRun({ goal: "两轮预算测试" });
  assert.equal(orchestrator.getRun(runId).roundBudget.remaining, 1);

  let reply = await orchestrator.handleReply(runId, '{"op":"delegate","agent":"A","task":"第一轮"}');
  assert.equal(reply.ok, true);
  let next = orchestrator.completeDelegate(runId, { ok: true, summary: "第一轮完成" });
  assert.equal(next.ok, true);
  assert.match(next.prompt, /^状态回注：/);
  assert.equal(next.state.round, 2);
  assert.equal(next.state.status, "awaiting_plan");

  reply = await orchestrator.handleReply(runId, '{"op":"delegate","agent":"B","task":"第二轮"}');
  assert.equal(reply.ok, true);
  next = orchestrator.completeDelegate(runId, { ok: true, summary: "第二轮完成" });

  assert.equal(next.ok, false);
  assert.equal(next.errorCode, "ROUND_BUDGET_EXHAUSTED");
  assert.equal(next.state.status, "stopped");
  assert.equal(next.state.stopReason, "round_budget_exhausted");
  assert.equal(next.state.round, 2);
  assert.equal(next.prompt, undefined);
});

test("web planner orchestrator: stop cancels the active task and rejects later replies", async () => {
  const cancelled = [];
  const orchestrator = createWebPlannerOrchestrator({
    idFactory: () => "run-1",
    dispatchAgent: async () => ({ ok: true, taskId: "task-1" }),
    cancelAgent: async (taskId, context) => {
      cancelled.push({ taskId, context });
      return { ok: true };
    },
  });
  const { runId } = orchestrator.createRun({ goal: "急停测试" });
  await orchestrator.handleReply(runId, '{"op":"delegate","agent":"A","task":"长任务"}');

  const stopped = await orchestrator.stop(runId, "user_stop");

  assert.equal(stopped.ok, true);
  assert.equal(stopped.cancelledTaskId, "task-1");
  assert.equal(stopped.state.status, "stopped");
  assert.equal(stopped.state.stopReason, "user_stop");
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].taskId, "task-1");

  const after = await orchestrator.handleReply(runId, '{"op":"done","summary":"太晚了"}');
  assert.equal(after.ok, false);
  assert.equal(after.errorCode, "RUN_NOT_AWAITING_PLAN");
});

test("web planner orchestrator: stop during an in-flight dispatch cancels the late task", async () => {
  let resolveDispatch = null;
  const cancelled = [];
  let dispatchStarted = false;
  const orchestrator = createWebPlannerOrchestrator({
    idFactory: () => "run-1",
    dispatchAgent: () =>
      new Promise(resolve => {
        dispatchStarted = true;
        resolveDispatch = resolve;
      }),
    cancelAgent: async taskId => {
      cancelled.push(taskId);
      return { ok: true };
    },
  });
  const { runId } = orchestrator.createRun({ goal: "急停竞态" });
  const pending = orchestrator.handleReply(runId, '{"op":"delegate","agent":"A","task":"慢"}');
  await Promise.resolve();
  assert.equal(dispatchStarted, true);

  await orchestrator.stop(runId, "user_stop");
  resolveDispatch({ ok: true, taskId: "late-task" });
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "RUN_NOT_EXECUTING");
  assert.deepEqual(cancelled, ["late-task"]);
});

test("web planner orchestrator: dispatch failure is fed back and the next round gets a prompt", async () => {
  const orchestrator = createWebPlannerOrchestrator({
    idFactory: () => "run-1",
    dispatchAgent: async () => ({ ok: false, error: "engine unavailable" }),
  });
  const { runId } = orchestrator.createRun({ goal: "派发失败" });

  const result = await orchestrator.handleReply(runId, '{"op":"delegate","agent":"A","task":"试试"}');

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "DISPATCH_FAILED");
  assert.match(result.prompt, /engine unavailable/);
  assert.equal(result.state.status, "awaiting_plan");
  assert.equal(result.state.round, 2);
});

test("web planner orchestrator: ask_user answer starts the next round", () => {
  const orchestrator = createWebPlannerOrchestrator({ idFactory: () => "run-1" });
  const { runId } = orchestrator.createRun({ goal: "需要澄清的目标" });

  return orchestrator
    .handleReply(runId, '{"op":"ask_user","question":"是哪个文件？"}')
    .then(reply => {
      assert.equal(reply.kind, "ask_user");
      assert.equal(reply.state.status, "awaiting_user");
      const next = orchestrator.answerUser(runId, "package.json");
      assert.equal(next.ok, true);
      assert.equal(next.state.status, "awaiting_plan");
      assert.equal(next.state.round, 2);
      assert.match(next.prompt, /用户回答：package\.json/);
    });
});

test("web planner server wires the orchestrator to the real agent_dispatch tool bridge", () => {
  const server = readFileSync(path.join(REPO_ROOT, "src", "server.js"), "utf8");
  assert.match(server, /createWebPlannerOrchestrator/);
  assert.match(server, /createWebPlannerToolBridge/);
  assert.match(server, /registry\.callTool\(\{ params: \{ name, arguments: args \} \}, WEB_PLANNER_TOOL_AUTH\)/);
  assert.match(server, /orchestrator: webPlannerOrchestrator/);
  assert.match(server, /LOCALMCP_WEB_PLANNER_ENGINE_MAP/);
  assert.match(server, /defaultEngineByAlias: webPlannerEngineByAlias/);
});

test("web planner orchestrator: onDelegateTask fires only after a successful dispatch", async () => {
  const seen = [];
  const orchestrator = createWebPlannerOrchestrator({
    idFactory: () => "run-1",
    dispatchAgent: async () => ({ ok: true, taskId: "task-1", sessionId: "s-1" }),
    onDelegateTask: task => seen.push(task),
  });
  const { runId } = orchestrator.createRun({ goal: "监听委派" });
  const reply = await orchestrator.handleReply(runId, '{"op":"delegate","agent":"A","task":"读文件"}');
  assert.equal(reply.kind, "delegate");
  assert.deepEqual(seen, [{ runId: "run-1", taskId: "task-1", round: 1, goal: "监听委派" }]);
});

test("web planner orchestrator: defaultEngineByAlias resolves aliases for every run", async () => {
  const seen = [];
  const orchestrator = createWebPlannerOrchestrator({
    idFactory: () => "run-1",
    defaultEngineByAlias: { A: "claude", B: "claude", C: "claude" },
    dispatchAgent: async action => {
      seen.push(action);
      return { ok: true, taskId: "task-1" };
    },
  });
  const { runId } = orchestrator.createRun({ goal: "默认引擎映射" });
  const reply = await orchestrator.handleReply(runId, '{"op":"delegate","agent":"C","task":"读文件"}');
  assert.equal(reply.kind, "delegate");
  assert.equal(seen[0].engine, "claude");
});
