/**
 * Web Planner orchestrator.
 *
 * The browser page is only a planner. This module owns the loop around it:
 * round-budget accounting, state transitions, real agent_dispatch hand-off
 * and the emergency stop switch.
 */

import {
  MAX_PLAN_ROUNDS,
  PLAN_STATUS,
  createPlanState,
  summarizePlanState,
  transitionPlanState,
} from "./state.js";
import { parsePlannerReply } from "./protocol.js";
import { DEFAULT_ENGINE_BY_ALIAS, resolvePlannerAction } from "./executor.js";
import { buildPlannerPrompt, buildStateReinjection, buildValidationFeedback } from "./prompt.js";

const TERMINAL_STATUSES = new Set([PLAN_STATUS.DONE, PLAN_STATUS.STOPPED]);

function fail(errorCode, error, extra = {}) {
  return { ok: false, errorCode, error, ...extra };
}

function budgetOf(run) {
  return {
    used: run.state.round,
    max: run.maxRounds,
    remaining: Math.max(0, run.maxRounds - run.state.round),
  };
}

export function createWebPlannerOrchestrator({
  dispatchAgent = null,
  cancelAgent = null,
  onDelegateTask = null,
  defaultEngineByAlias = DEFAULT_ENGINE_BY_ALIAS,
  maxRounds = MAX_PLAN_ROUNDS,
  now = () => Date.now(),
  idFactory = null,
} = {}) {
  const runs = new Map();
  let localSeq = 0;
  const defaultMaxRounds = Math.min(
    MAX_PLAN_ROUNDS,
    Math.max(1, Math.floor(Number(maxRounds) || MAX_PLAN_ROUNDS))
  );

  function nextId() {
    localSeq += 1;
    if (typeof idFactory === "function") return String(idFactory(localSeq));
    return `wp-${localSeq}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function snapshot(run) {
    return {
      runId: run.id,
      goal: run.state.goal,
      ...summarizePlanState(run.state),
      roundBudget: budgetOf(run),
      activeTaskId: run.activeTaskId || "",
      stopReason: run.stopReason || "",
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
  }

  function createRun({ goal, aliases, engineByAlias = defaultEngineByAlias, maxRounds: runMaxRounds } = {}) {
    const state = createPlanState({ goal, aliases });
    const createdAt = now();
    const run = {
      id: nextId(),
      state,
      maxRounds: Math.min(MAX_PLAN_ROUNDS, Math.max(1, Math.floor(Number(runMaxRounds) || defaultMaxRounds))),
      engineByAlias: engineByAlias || DEFAULT_ENGINE_BY_ALIAS,
      activeTaskId: "",
      stopReason: "",
      createdAt,
      updatedAt: createdAt,
    };
    run.state = transitionPlanState(run.state, { type: "prompt_sent" });
    runs.set(run.id, run);
    return {
      ok: true,
      runId: run.id,
      prompt: buildPlannerPrompt({
        goal: run.state.goal,
        completed: run.state.completed,
        aliases: run.state.aliases,
      }),
      state: snapshot(run),
    };
  }

  function getRun(runId) {
    const run = runs.get(String(runId || ""));
    return run ? snapshot(run) : null;
  }

  function listRuns() {
    return [...runs.values()].map(snapshot);
  }

  function issueNextPrompt(run, digest) {
    if (run.state.round >= run.maxRounds) {
      run.stopReason = "round_budget_exhausted";
      run.state = transitionPlanState(run.state, { type: "stop", reason: "round_budget_exhausted" });
      run.updatedAt = now();
      return fail("ROUND_BUDGET_EXHAUSTED", "round budget exhausted", { state: snapshot(run) });
    }
    run.state = transitionPlanState(run.state, { type: "prompt_sent" });
    run.updatedAt = now();
    return {
      ok: true,
      prompt: buildStateReinjection({
        goal: run.state.goal,
        completed: run.state.completed,
        result: digest,
        aliases: run.state.aliases,
      }),
      state: snapshot(run),
    };
  }

  async function handleReply(runId, text) {
    const run = runs.get(String(runId || ""));
    if (!run) return fail("RUN_NOT_FOUND", "run not found");
    if (run.state.status !== PLAN_STATUS.AWAITING_PLAN) {
      return fail("RUN_NOT_AWAITING_PLAN", `run is ${run.state.status}`, { state: snapshot(run) });
    }

    const parsed = parsePlannerReply(text);
    if (!parsed.ok) {
      run.state = transitionPlanState(run.state, { type: "invalid_reply", error: parsed.errorCode });
      run.updatedAt = now();
      return {
        ok: false,
        errorCode: parsed.errorCode,
        error: parsed.error,
        feedback: buildValidationFeedback(parsed, { aliases: run.state.aliases }),
        state: snapshot(run),
      };
    }

    const resolved = resolvePlannerAction(parsed.plan, { engineByAlias: run.engineByAlias });
    if (!resolved.ok) {
      run.state = transitionPlanState(run.state, { type: "invalid_reply", error: resolved.errorCode });
      run.updatedAt = now();
      return {
        ok: false,
        errorCode: resolved.errorCode,
        error: resolved.error,
        feedback: buildValidationFeedback(resolved, { aliases: run.state.aliases }),
        state: snapshot(run),
      };
    }

    run.state = transitionPlanState(run.state, { type: "plan_received", plan: parsed.plan });
    run.updatedAt = now();

    if (resolved.action.kind === "ask_user") {
      return {
        ok: true,
        kind: "ask_user",
        question: resolved.action.question,
        state: snapshot(run),
      };
    }
    if (resolved.action.kind === "done") {
      return { ok: true, kind: "done", summary: resolved.action.summary, state: snapshot(run) };
    }

    if (typeof dispatchAgent !== "function") {
      const error = "agent_dispatch dispatcher is not configured";
      run.state = transitionPlanState(run.state, { type: "delegate_result", ok: false, error });
      run.updatedAt = now();
      return fail("DISPATCH_FAILED", error, { state: snapshot(run) });
    }

    let dispatched = null;
    try {
      dispatched = await dispatchAgent(resolved.action, {
        runId: run.id,
        round: run.state.round,
        goal: run.state.goal,
      });
    } catch (error) {
      dispatched = { ok: false, error: String(error?.message || error) };
    }

    if (run.state.status !== PLAN_STATUS.EXECUTING) {
      if (dispatched?.taskId && typeof cancelAgent === "function") {
        try {
          await cancelAgent(dispatched.taskId, { runId: run.id, reason: "run_no_longer_executing" });
        } catch {}
      }
      return fail("RUN_NOT_EXECUTING", `run is ${run.state.status}`, { state: snapshot(run) });
    }

    if (!dispatched?.ok) {
      const error = String(dispatched?.error || "agent_dispatch failed");
      run.state = transitionPlanState(run.state, { type: "delegate_result", ok: false, error });
      run.updatedAt = now();
      const next = issueNextPrompt(run, { ok: false, error });
      return {
        ok: false,
        errorCode: "DISPATCH_FAILED",
        error,
        ...(next.ok ? { prompt: next.prompt } : {}),
        state: next.state,
      };
    }

    run.activeTaskId = String(dispatched.taskId || "");
    run.updatedAt = now();
    if (typeof onDelegateTask === "function") {
      try {
        onDelegateTask({
          runId: run.id,
          taskId: run.activeTaskId,
          round: run.state.round,
          goal: run.state.goal,
        });
      } catch {}
    }
    return {
      ok: true,
      kind: "delegate",
      engine: resolved.action.engine,
      taskId: run.activeTaskId,
      sessionId: String(dispatched.sessionId || ""),
      state: snapshot(run),
    };
  }

  function completeDelegate(runId, result = {}) {
    const run = runs.get(String(runId || ""));
    if (!run) return fail("RUN_NOT_FOUND", "run not found");
    if (run.state.status !== PLAN_STATUS.EXECUTING) {
      return fail("RUN_NOT_EXECUTING", `run is ${run.state.status}`, { state: snapshot(run) });
    }

    const ok = result?.ok !== false;
    const summary = String(result?.summary ?? result?.text ?? "").trim();
    const error = ok ? "" : String(result?.error || "delegate failed");
    run.state = transitionPlanState(run.state, {
      type: "delegate_result",
      ok,
      summary: ok ? summary || "执行完成" : "",
      error,
    });
    run.activeTaskId = "";
    run.updatedAt = now();
    return issueNextPrompt(run, ok ? { ok: true, summary: summary || "执行完成" } : { ok: false, error });
  }

  function answerUser(runId, answer) {
    const run = runs.get(String(runId || ""));
    if (!run) return fail("RUN_NOT_FOUND", "run not found");
    if (run.state.status !== PLAN_STATUS.AWAITING_USER) {
      return fail("RUN_NOT_AWAITING_USER", `run is ${run.state.status}`, { state: snapshot(run) });
    }
    run.state = transitionPlanState(run.state, { type: "user_answer" });
    run.updatedAt = now();
    const text = String(answer || "").trim() || "无回答";
    return issueNextPrompt(run, { ok: true, summary: `用户回答：${text}` });
  }

  async function stop(runId, reason = "user_stop") {
    const run = runs.get(String(runId || ""));
    if (!run) return fail("RUN_NOT_FOUND", "run not found");
    if (!TERMINAL_STATUSES.has(run.state.status)) {
      run.state = transitionPlanState(run.state, { type: "stop", reason });
    }
    run.stopReason = String(reason || "user_stop");
    run.updatedAt = now();
    const taskId = run.activeTaskId;
    run.activeTaskId = "";
    let cancelError = "";
    if (taskId && typeof cancelAgent === "function") {
      try {
        await cancelAgent(taskId, { runId: run.id, reason: run.stopReason });
      } catch (error) {
        cancelError = String(error?.message || error);
      }
    }
    return {
      ok: true,
      cancelledTaskId: taskId,
      ...(cancelError ? { cancelError } : {}),
      state: snapshot(run),
    };
  }

  async function stopAll(reason = "user_stop") {
    const stopped = [];
    for (const run of runs.values()) {
      if (TERMINAL_STATUSES.has(run.state.status)) continue;
      const result = await stop(run.id, reason);
      stopped.push(result.state.runId);
    }
    return { ok: true, stopped };
  }

  return {
    createRun,
    getRun,
    listRuns,
    handleReply,
    completeDelegate,
    answerUser,
    stop,
    stopAll,
  };
}
