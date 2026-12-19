import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_GOAL,
  buildGoogleAiModeScript,
  extractGoogleAiModeReply,
  parseCliArgs,
} from "../web-planner-tabbit-e2e.mjs";
import { createWebPlannerE2EStub } from "../../src/bridge/web-planner/e2e-stub.js";

test("web planner tabbit e2e: extracts the assistant answer from Google AI 模式 body text", () => {
  const body = [
    "跳到主要内容",
    "AI 模式针对“请只输出一个 JSON 对象”的回复",
    '{"op":"delegate","agent":"C","task":"读取 package.json","reason":"需要确认"}',
    "AI 可能会出错，请注意核查 AI 回答",
    "跳至上一个提示",
    "AI 模式回答已准备就绪",
  ].join("\n");

  assert.equal(
    extractGoogleAiModeReply(body),
    '{"op":"delegate","agent":"C","task":"读取 package.json","reason":"需要确认"}'
  );
});

test("web planner tabbit e2e: an in-progress thinking block is not mistaken for an answer", () => {
  const body = "AI 模式针对“状态回注”的回复\n跳至上一个提示\nAI 模式正在思考您的查询";
  assert.equal(extractGoogleAiModeReply(body), "");
});

test("web planner tabbit e2e: parseCliArgs normalizes flags and rejects unknown options", () => {
  const options = parseCliArgs(["--goal", "确认 name", "--max-rounds=4", "--timeout-ms=60000", "--keep-task"]);
  assert.equal(options.goal, "确认 name");
  assert.equal(options.maxRounds, 4);
  assert.equal(options.timeoutMs, 60000);
  assert.equal(options.keepTask, true);
  assert.equal(parseCliArgs([]).goal, DEFAULT_GOAL);
  assert.throws(() => parseCliArgs(["--nope"]), /unknown option/);
  assert.throws(() => parseCliArgs(["--max-rounds", "0"]), /positive number/);
});

test("web planner tabbit e2e: first turn opens a temp conversation, follow-up reuses the task page", () => {
  const prompt = '{"op":"done","summary":"测试"}';
  const first = buildGoogleAiModeScript(prompt, { fresh: true, waitMs: 30000 });
  assert.ok(first.includes(`const PROMPT = ${JSON.stringify(prompt)};`));
  assert.ok(first.includes("await context.newPage()"));
  assert.ok(first.includes("发起临时对话"));
  assert.ok(first.includes("veil.goog"));

  const followUp = buildGoogleAiModeScript(prompt, { fresh: false, waitMs: 30000 });
  assert.ok(followUp.includes("context.pages()"));
  assert.ok(!followUp.includes("await context.newPage()"));
});

test("web planner e2e stub: records dispatch and returns synthetic task ids", async () => {
  const stub = createWebPlannerE2EStub();
  const first = await stub.dispatchAgent(
    { engine: "gemini-cli", prompt: "读取 package.json", reason: "确认 name" },
    { runId: "wp-1", round: 1 }
  );

  assert.equal(first.ok, true);
  assert.equal(first.taskId, "wp-e2e-task-1");
  assert.equal(first.delivery, "e2e-stub");
  assert.equal(stub.dispatches.length, 1);
  assert.equal(stub.dispatches[0].engine, "gemini-cli");

  await stub.cancelAgent(first.taskId);
  assert.deepEqual(stub.cancelled, ["wp-e2e-task-1"]);
});
