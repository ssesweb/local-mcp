import test from "node:test";
import assert from "node:assert/strict";

import {
  WEB_PLANNER_TOOL_AUTH,
  buildAgentDispatchArgs,
  createWebPlannerToolBridge,
  normalizeAgentDispatchResult,
  normalizeAgentTaskResult,
} from "../../src/bridge/web-planner/tool-bridge.js";

test("web planner tool bridge: agent_dispatch args stay inside the tool schema", () => {
  const args = buildAgentDispatchArgs(
    { engine: "codex", prompt: "读取 package.json", reason: "确认字段" },
    { goal: "确认 name" }
  );
  assert.deepEqual(Object.keys(args).sort(), ["engine", "from_agent", "prompt", "title"]);
  assert.equal(args.engine, "codex");
  assert.equal(args.prompt, "读取 package.json");
  assert.equal(args.from_agent, "web-planner");
  assert.match(args.title, /Web Planner · 确认字段/);
  assert.equal(WEB_PLANNER_TOOL_AUTH.kind, "local");
});

test("web planner tool bridge: normalizes agent_dispatch success and error results", () => {
  const success = normalizeAgentDispatchResult({
    content: [{ type: "text", text: "{}" }],
    structuredContent: {
      ok: true,
      taskId: "task-1",
      sessionId: "codex:session-1",
      delivery: "direct",
      task: { taskId: "task-1", engine: "codex", status: "working" },
    },
  });
  assert.equal(success.ok, true);
  assert.equal(success.taskId, "task-1");
  assert.equal(success.sessionId, "codex:session-1");
  assert.equal(success.status, "working");

  const denied = normalizeAgentDispatchResult({
    isError: true,
    content: [{ type: "text", text: "ALLOW_AGENTS is disabled in LocalMCP settings." }],
  });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /ALLOW_AGENTS/);

  const noTask = normalizeAgentDispatchResult({ structuredContent: { ok: true } });
  assert.equal(noTask.ok, false);
  assert.match(noTask.error, /no taskId/);
});

test("web planner tool bridge: calls agent_dispatch and agent_result through callTool", async () => {
  const calls = [];
  const bridge = createWebPlannerToolBridge({
    callTool: async (name, args) => {
      calls.push({ name, args });
      if (name === "agent_dispatch") {
        return { structuredContent: { ok: true, taskId: "task-9", task: { status: "working" } } };
      }
      return { content: [{ type: "text", text: "{}" }], structuredContent: { ok: true } };
    },
  });

  const dispatched = await bridge.dispatchAgent(
    { engine: "claude-code", prompt: "整理目录", reason: "先摸清结构" },
    { goal: "整理项目", round: 1, runId: "run-1" }
  );
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.taskId, "task-9");
  assert.equal(calls[0].name, "agent_dispatch");
  assert.equal(calls[0].args.engine, "claude-code");

  const cancelled = await bridge.cancelAgent("task-9", { reason: "user_stop" });
  assert.equal(cancelled.ok, true);
  assert.equal(calls[1].name, "agent_result");
  assert.deepEqual(calls[1].args, {
    task_id: "task-9",
    action: "cancel",
    message: "user_stop",
  });
});

test("web planner tool bridge: normalizes agent_result views for the delegate watcher", async () => {
  const completed = normalizeAgentTaskResult({
    structuredContent: {
      ok: true,
      task: { taskId: "task-1", status: "completed", result: { summary: "读取完成" } },
    },
  });
  assert.equal(completed.ok, true);
  assert.equal(completed.status, "completed");
  assert.equal(completed.summary, "读取完成");

  const multiline = normalizeAgentTaskResult({
    structuredContent: {
      ok: true,
      task: { taskId: "task-2", status: "completed", result: { summary: "我来读取\n\nlocal-mcp" } },
    },
  });
  assert.equal(multiline.summary, "我来读取 local-mcp");

  const missing = normalizeAgentTaskResult({
    isError: true,
    content: [{ type: "text", text: "Task not found or expired: task-9" }],
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.errorCode, "TASK_NOT_FOUND");

  let call = null;
  const bridge = createWebPlannerToolBridge({
    callTool: async (name, args) => {
      call = { name, args };
      return { structuredContent: { ok: true, task: { taskId: "task-1", status: "working" } } };
    },
  });
  const view = await bridge.getAgentTask("task-1");
  assert.equal(call.name, "agent_result");
  assert.deepEqual(call.args, { task_id: "task-1", action: "get", max_chars: 2000 });
  assert.equal(view.status, "working");
});
