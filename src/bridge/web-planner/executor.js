/**
 * Translate a validated Web Planner reply into a LocalMCP-side action.
 *
 * Alias -> engine mapping stays local (never sent to the web page). The
 * defaults are only a skeleton mapping and are expected to be replaced by a
 * capability card built from `agent_list` later.
 */

export const DEFAULT_ENGINE_BY_ALIAS = Object.freeze({
  A: "codex",
  B: "claude-code",
  C: "gemini-cli",
});

/**
 * Parse a LOCALMCP_WEB_PLANNER_ENGINE_MAP override such as
 * "A=claude,B=claude,C=claude". Unknown entries are ignored and any alias not
 * present in the override keeps its default mapping.
 */
export function parseEngineAliasMap(raw, fallback = DEFAULT_ENGINE_BY_ALIAS) {
  const map = { ...fallback };
  const text = String(raw || "").trim();
  if (!text) return map;
  for (const chunk of text.split(",")) {
    const entry = chunk.trim();
    const sep = entry.indexOf("=");
    if (sep <= 0) continue;
    const alias = entry.slice(0, sep).trim().toUpperCase();
    const engine = entry.slice(sep + 1).trim();
    if (!alias || !engine) continue;
    map[alias] = engine;
  }
  return map;
}

export function resolvePlannerAction(plan, { engineByAlias = DEFAULT_ENGINE_BY_ALIAS } = {}) {
  if (!plan || typeof plan !== "object") {
    return { ok: false, errorCode: "INVALID_PLAN", error: "plan must be an object" };
  }

  if (plan.op === "delegate") {
    const engine = engineByAlias?.[plan.agent];
    if (!engine) {
      return {
        ok: false,
        errorCode: "UNKNOWN_AGENT_ALIAS",
        error: `no local engine is mapped to alias ${String(plan.agent)}`,
      };
    }
    return {
      ok: true,
      action: {
        kind: "agent_dispatch",
        tool: "agent_dispatch",
        engine,
        prompt: plan.task,
        reason: plan.reason || "",
      },
    };
  }

  if (plan.op === "ask_user") {
    return { ok: true, action: { kind: "ask_user", question: plan.question } };
  }

  if (plan.op === "done") {
    return { ok: true, action: { kind: "done", summary: plan.summary } };
  }

  return { ok: false, errorCode: "INVALID_PLAN", error: `unsupported op: ${String(plan.op)}` };
}
