/**
 * In-memory plan state machine for the Web Planner bridge.
 *
 * The state object is intentionally plain JSON so it can later be written to
 * the LocalMCP ui-db without a schema migration surprise.
 */

export const PLAN_STATUS = Object.freeze({
  IDLE: "idle",
  AWAITING_PLAN: "awaiting_plan",
  EXECUTING: "executing",
  AWAITING_USER: "awaiting_user",
  DONE: "done",
  STOPPED: "stopped",
});

export const MAX_PLAN_ROUNDS = 8;

export function createPlanState({ goal, aliases = [] } = {}) {
  if (typeof goal !== "string" || !goal.trim()) throw new TypeError("createPlanState requires a goal");
  return {
    goal: goal.trim(),
    aliases: Array.isArray(aliases) ? aliases.map(item => ({ ...item })) : [],
    status: PLAN_STATUS.IDLE,
    round: 0,
    completed: [],
    pending: null,
    summary: "",
    lastError: "",
  };
}

export function canSendPrompt(state) {
  return Boolean(
    state &&
      (state.status === PLAN_STATUS.IDLE || state.status === PLAN_STATUS.AWAITING_PLAN) &&
      state.round < MAX_PLAN_ROUNDS
  );
}

export function transitionPlanState(state, event = {}) {
  if (!state) throw new TypeError("transitionPlanState requires a state");

  switch (event.type) {
    case "prompt_sent":
      if (!canSendPrompt(state)) return state;
      return { ...state, status: PLAN_STATUS.AWAITING_PLAN, round: state.round + 1, lastError: "" };

    case "plan_received": {
      const plan = event.plan;
      if (!plan || typeof plan !== "object") return { ...state, lastError: "invalid plan" };
      if (plan.op === "delegate") {
        return { ...state, status: PLAN_STATUS.EXECUTING, pending: { ...plan }, lastError: "" };
      }
      if (plan.op === "ask_user") {
        return { ...state, status: PLAN_STATUS.AWAITING_USER, pending: { ...plan }, lastError: "" };
      }
      if (plan.op === "done") {
        return { ...state, status: PLAN_STATUS.DONE, pending: null, summary: String(plan.summary || "") };
      }
      return { ...state, lastError: `unknown plan op: ${String(plan.op)}` };
    }

    case "delegate_result": {
      if (state.status !== PLAN_STATUS.EXECUTING) return state;
      const summary = String(event.summary || event.error || "").trim();
      const nextCompleted = summary ? [...state.completed, summary].slice(-MAX_PLAN_ROUNDS) : state.completed;
      return {
        ...state,
        status: PLAN_STATUS.AWAITING_PLAN,
        pending: null,
        completed: nextCompleted,
        lastError: event.ok ? "" : String(event.error || "delegate failed"),
      };
    }

    case "user_answer":
      if (state.status !== PLAN_STATUS.AWAITING_USER) return state;
      return { ...state, status: PLAN_STATUS.AWAITING_PLAN, pending: null };

    case "invalid_reply":
      return { ...state, lastError: String(event.error || event.errorCode || "invalid reply") };

    case "stop":
      return { ...state, status: PLAN_STATUS.STOPPED, pending: null };

    default:
      return state;
  }
}

export function summarizePlanState(state) {
  return {
    status: state.status,
    round: state.round,
    completed: state.completed.length,
    hasPending: Boolean(state.pending),
    summary: state.summary || "",
    lastError: state.lastError || "",
  };
}
