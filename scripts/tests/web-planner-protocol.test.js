import test from "node:test";
import assert from "node:assert/strict";

import {
  PLANNER_PROTOCOL_VERSION,
  parsePlannerReply,
  validatePlannerPlan,
} from "../../src/bridge/web-planner/protocol.js";
import {
  buildPlannerPrompt,
  buildStateReinjection,
  buildValidationFeedback,
} from "../../src/bridge/web-planner/prompt.js";
import {
  MAX_PLAN_ROUNDS,
  PLAN_STATUS,
  canSendPrompt,
  createPlanState,
  transitionPlanState,
} from "../../src/bridge/web-planner/state.js";
import { parseEngineAliasMap, resolvePlannerAction } from "../../src/bridge/web-planner/executor.js";
import {
  PAIR_CODE_TTL_MS,
  PAIR_TOKEN_TTL_MS,
  createPairingStore,
} from "../../src/bridge/web-planner/pairing.js";

test("web planner protocol: plain, fenced and surrounded JSON all parse", () => {
  assert.equal(PLANNER_PROTOCOL_VERSION, "v1");

  const plain = parsePlannerReply(
    '{"op":"delegate","agent":"A","task":"读取 package.json 的 name 字段","reason":"需要确认项目名"}'
  );
  assert.equal(plain.ok, true);
  assert.equal(plain.plan.op, "delegate");
  assert.equal(plain.plan.agent, "A");

  const fenced = parsePlannerReply(
    '```json\n{"op":"ask_user","question":"请问是哪个文件？"}\n```'
  );
  assert.equal(fenced.ok, true);
  assert.equal(fenced.plan.op, "ask_user");

  const surrounded = parsePlannerReply(
    '好的，计划如下：\n{"op":"done","summary":"已确认 name 字段。"}\n以上。'
  );
  assert.equal(surrounded.ok, true);
  assert.equal(surrounded.plan.op, "done");
});

test("web planner protocol: invalid replies carry stable error codes", () => {
  assert.equal(parsePlannerReply("").errorCode, "EMPTY_REPLY");
  assert.equal(
    parsePlannerReply('{op: delegate, agent: A, task: "x"}').errorCode,
    "INVALID_JSON"
  );
  assert.equal(
    parsePlannerReply('{"op":"delegate","task":"缺少 agent"}').errorCode,
    "INVALID_SCHEMA"
  );
  assert.equal(parsePlannerReply('{"op":"unknown"}').errorCode, "INVALID_SCHEMA");
  assert.equal(validatePlannerPlan([]).ok, false);
});

test("web planner prompt: v1 wording, alias only, never leaks engine names", () => {
  const prompt = buildPlannerPrompt({
    goal: "确认本机 package.json 的 name 字段",
    completed: [],
  });
  assert.match(prompt, /可用执行器代号：A=写代码，B=写代码，C=调研。agent 字段填代号。/);
  assert.match(prompt, /已完成的步骤：无。/);
  assert.doesNotMatch(prompt, /codex|claude-code|gemini-cli/i);

  const withCompleted = buildPlannerPrompt({
    goal: "目标",
    completed: ["读取 package.json", "确认 name"],
  });
  assert.match(withCompleted, /已完成的步骤：读取 package\.json；确认 name。/);
});

test("web planner prompt: state re-injection and validation feedback stay compact", () => {
  const reinjected = buildStateReinjection({
    goal: "确认 package.json 的 name 字段",
    completed: ["读取 package.json"],
    result: { ok: true, summary: "name 字段值为 local-mcp" },
  });
  assert.match(reinjected, /^状态回注：/);
  assert.match(reinjected, /执行结果：\{"ok":true,"summary":"name 字段值为 local-mcp"\}/);

  const jsonFeedback = buildValidationFeedback({ errorCode: "INVALID_JSON" });
  assert.match(jsonFeedback, /^格式校验未通过：上一轮的回复不是合法 JSON。/);
  assert.doesNotMatch(jsonFeedback, /\{op:/);

  const schemaFeedback = buildValidationFeedback({
    errorCode: "INVALID_SCHEMA",
    error: "delegate.agent must be a single uppercase alias such as A",
  });
  assert.match(schemaFeedback, /^结构校验未通过：/);
});

test("web planner state: full success path and ask_user path", () => {
  let state = createPlanState({ goal: "确认 name 字段" });
  assert.equal(state.status, PLAN_STATUS.IDLE);
  assert.equal(canSendPrompt(state), true);

  state = transitionPlanState(state, { type: "prompt_sent" });
  assert.equal(state.status, PLAN_STATUS.AWAITING_PLAN);
  assert.equal(state.round, 1);

  state = transitionPlanState(state, {
    type: "plan_received",
    plan: { op: "delegate", agent: "A", task: "读 package.json" },
  });
  assert.equal(state.status, PLAN_STATUS.EXECUTING);

  state = transitionPlanState(state, { type: "delegate_result", ok: true, summary: "name=local-mcp" });
  assert.equal(state.status, PLAN_STATUS.AWAITING_PLAN);
  assert.deepEqual(state.completed, ["name=local-mcp"]);

  state = transitionPlanState(state, { type: "plan_received", plan: { op: "done", summary: "完成" } });
  assert.equal(state.status, PLAN_STATUS.DONE);
  assert.equal(state.summary, "完成");

  let ask = createPlanState({ goal: "含糊目标" });
  ask = transitionPlanState(ask, { type: "prompt_sent" });
  ask = transitionPlanState(ask, { type: "plan_received", plan: { op: "ask_user", question: "哪个文件？" } });
  assert.equal(ask.status, PLAN_STATUS.AWAITING_USER);
  ask = transitionPlanState(ask, { type: "user_answer" });
  assert.equal(ask.status, PLAN_STATUS.AWAITING_PLAN);
  assert.equal(transitionPlanState(ask, { type: "stop" }).status, PLAN_STATUS.STOPPED);
  assert.equal(canSendPrompt({ ...state, round: MAX_PLAN_ROUNDS }), false);
});

test("web planner executor: alias maps to local engine, never the reverse", () => {
  const delegate = resolvePlannerAction({ op: "delegate", agent: "A", task: "读取 package.json", reason: "检查" });
  assert.equal(delegate.ok, true);
  assert.equal(delegate.action.kind, "agent_dispatch");
  assert.equal(delegate.action.engine, "codex");
  assert.equal(delegate.action.prompt, "读取 package.json");

  assert.equal(resolvePlannerAction({ op: "delegate", agent: "Z", task: "x" }).ok, false);
  assert.equal(resolvePlannerAction({ op: "ask_user", question: "?" }).action.kind, "ask_user");
  assert.equal(resolvePlannerAction({ op: "done", summary: "ok" }).action.kind, "done");
});

test("web planner executor: LOCALMCP_WEB_PLANNER_ENGINE_MAP overrides alias engines", () => {
  const map = parseEngineAliasMap("A=claude,B=claude,C=grok");
  assert.deepEqual(map, { A: "claude", B: "claude", C: "grok" });
  assert.equal(
    resolvePlannerAction({ op: "delegate", agent: "B", task: "x" }, { engineByAlias: map }).action.engine,
    "claude"
  );
  assert.deepEqual(parseEngineAliasMap(""), { A: "codex", B: "claude-code", C: "gemini-cli" });
  assert.deepEqual(parseEngineAliasMap("b=claude,bad-entry,=x,C="), {
    A: "codex",
    B: "claude",
    C: "gemini-cli",
  });
});

test("web planner pairing: one-time code, token expiry and revocation", () => {
  let now = 1_000_000;
  const store = createPairingStore({ now: () => now });

  const code = store.issueCode();
  assert.match(code, /^\d{6}$/);
  const token = store.redeem(code);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(store.verify(token), true);
  assert.equal(store.redeem(code), null);

  now += PAIR_TOKEN_TTL_MS + 1;
  assert.equal(store.verify(token), false);

  const shortLived = store.issueCode();
  now += PAIR_CODE_TTL_MS + 1;
  assert.equal(store.redeem(shortLived), null);

  const fresh = store.issueCode();
  const freshToken = store.redeem(fresh);
  store.revoke(freshToken);
  assert.equal(store.verify(freshToken), false);
});
