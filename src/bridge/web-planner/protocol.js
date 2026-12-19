/**
 * LocalMCP Web Planner protocol v1.
 *
 * A web AI page (for example Google AI 模式) never receives MCP tool
 * definitions. Instead it acts as a planner and emits exactly one JSON object
 * per turn:
 *
 *   {"op":"delegate","agent":"A","task":"...","reason":"..."}
 *   {"op":"ask_user","question":"..."}
 *   {"op":"done","summary":"..."}
 *
 * This module owns the pure parsing/validation layer. Browser DOM code lives
 * under extension/ and orchestration lives in state.js / executor.js.
 */

export const PLANNER_PROTOCOL_VERSION = "v1";

export const PLANNER_OPS = Object.freeze(["delegate", "ask_user", "done"]);

export const PLANNER_FIELD_LIMITS = Object.freeze({
  task: 500,
  reason: 500,
  question: 500,
  summary: 1000,
});

export const PLANNER_ALIAS_RE = /^[A-Z]$/;

function invalid(errorCode, error) {
  return { ok: false, errorCode, error };
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Validate a decoded planner object. Returns a normalized copy on success.
 * Unknown extra fields are ignored on purpose: web model output is untrusted
 * input, not a schema playground.
 */
export function validatePlannerPlan(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return invalid("INVALID_SCHEMA", "planner reply must be a JSON object");
  }

  const op = value.op;
  if (!PLANNER_OPS.includes(op)) {
    return invalid("INVALID_SCHEMA", `unsupported op: ${String(op)}`);
  }

  if (op === "delegate") {
    if (typeof value.agent !== "string" || !PLANNER_ALIAS_RE.test(value.agent)) {
      return invalid("INVALID_SCHEMA", "delegate.agent must be a single uppercase alias such as A");
    }
    if (!isNonEmptyString(value.task)) {
      return invalid("INVALID_SCHEMA", "delegate.task is required");
    }
    if (value.task.length > PLANNER_FIELD_LIMITS.task) {
      return invalid("INVALID_SCHEMA", "delegate.task is too long");
    }
    if (value.reason !== undefined && typeof value.reason !== "string") {
      return invalid("INVALID_SCHEMA", "delegate.reason must be a string");
    }
    return {
      ok: true,
      plan: {
        op,
        agent: value.agent,
        task: value.task.trim(),
        reason: String(value.reason || "").trim(),
      },
    };
  }

  if (op === "ask_user") {
    if (!isNonEmptyString(value.question)) {
      return invalid("INVALID_SCHEMA", "ask_user.question is required");
    }
    if (value.question.length > PLANNER_FIELD_LIMITS.question) {
      return invalid("INVALID_SCHEMA", "ask_user.question is too long");
    }
    return { ok: true, plan: { op, question: value.question.trim() } };
  }

  if (!isNonEmptyString(value.summary)) {
    return invalid("INVALID_SCHEMA", "done.summary is required");
  }
  if (value.summary.length > PLANNER_FIELD_LIMITS.summary) {
    return invalid("INVALID_SCHEMA", "done.summary is too long");
  }
  return { ok: true, plan: { op, summary: value.summary.trim() } };
}

/**
 * Pull the JSON object text out of a model reply.
 * Accepts plain JSON, ```json fenced blocks, or a JSON object surrounded by
 * short prose. The caller still has to JSON.parse it.
 */
export function extractPlannerJsonText(text) {
  if (typeof text !== "string") return "";
  let source = text.trim();
  if (!source) return "";

  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1] && fenced[1].trim()) source = fenced[1].trim();

  if (source.startsWith("{") && source.endsWith("}")) return source;

  const start = source.indexOf("{");
  const end = source.lastIndexOf("}");
  if (start >= 0 && end > start) return source.slice(start, end + 1);
  return source;
}

/**
 * Parse a raw web-AI reply into { ok: true, plan } or
 * { ok: false, errorCode, error }.
 */
export function parsePlannerReply(text) {
  const candidate = extractPlannerJsonText(text);
  if (!candidate) {
    return invalid("EMPTY_REPLY", "planner reply is empty");
  }

  let decoded;
  try {
    decoded = JSON.parse(candidate);
  } catch (error) {
    return invalid("INVALID_JSON", String(error?.message || error || "invalid JSON"));
  }

  return validatePlannerPlan(decoded);
}
