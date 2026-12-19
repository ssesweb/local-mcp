/**
 * Prompt builders for the Web Planner bridge.
 *
 * The wording here is the result of live Google AI 模式 (Tabbit) tests:
 * - keep the prompt short (a few hundred characters);
 * - never mention real CLI engine names (codex/claude-code/gemini-cli);
 * - use opaque uppercase aliases and map them back to engines locally.
 */

export const DEFAULT_PLANNER_ALIASES = Object.freeze([
  { alias: "A", capability: "写代码" },
  { alias: "B", capability: "写代码" },
  { alias: "C", capability: "调研" },
]);

const SCHEMA_LINES = Object.freeze([
  '{"op":"delegate","agent":"A","task":"给执行器的一句任务","reason":"一句原因"}',
  '{"op":"ask_user","question":"一个问题"}',
  '{"op":"done","summary":"完成摘要"}',
]);

function normalizeAliases(aliases) {
  const list = Array.isArray(aliases) && aliases.length ? aliases : DEFAULT_PLANNER_ALIASES;
  return list.map(item => ({
    alias: String(item?.alias || "").trim(),
    capability: String(item?.capability || "").trim(),
  })).filter(item => item.alias);
}

export function formatAliasClause(aliases = DEFAULT_PLANNER_ALIASES) {
  return normalizeAliases(aliases).map(item => `${item.alias}=${item.capability}`).join("，");
}

function normalizeCompleted(completed) {
  if (typeof completed === "string") return completed.trim() || "无";
  if (!Array.isArray(completed)) return "无";
  const items = completed.map(item => String(item ?? "").replace(/\s+/g, " ").trim()).filter(Boolean);
  return items.length ? items.join("；") : "无";
}

/**
 * First prompt sent to a fresh planner conversation.
 */
export function buildPlannerPrompt({
  goal,
  completed = [],
  aliases = DEFAULT_PLANNER_ALIASES,
} = {}) {
  if (typeof goal !== "string" || !goal.trim()) throw new TypeError("buildPlannerPrompt requires a goal");
  return [
    "请帮我规划下一步。请只输出一个 JSON 对象，不要其他文字，格式三选一：",
    ...SCHEMA_LINES,
    `可用执行器代号：${formatAliasClause(aliases)}。agent 字段填代号。`,
    `目标：${goal.trim()}。已完成的步骤：${normalizeCompleted(completed)}。请输出下一步。`,
  ].join("\n");
}

/**
 * State re-injection message sent after an executor reports back.
 * `result` is the compact { ok, summary | error } digest from LocalMCP.
 */
export function buildStateReinjection({
  goal,
  completed = [],
  result,
  aliases = DEFAULT_PLANNER_ALIASES,
} = {}) {
  if (typeof goal !== "string" || !goal.trim()) throw new TypeError("buildStateReinjection requires a goal");
  if (result === undefined || result === null) throw new TypeError("buildStateReinjection requires a result");
  const resultText = typeof result === "string" ? result : JSON.stringify(result);
  return [
    `状态回注：目标：${goal.trim()}。已完成：${normalizeCompleted(completed)}。执行结果：${resultText}。请根据以上状态输出下一步，仍然只输出一个 JSON 对象，不要其他文字，格式三选一：`,
    ...SCHEMA_LINES,
    `可用执行器代号：${formatAliasClause(aliases)}。`,
  ].join("\n");
}

/**
 * Validation feedback template. Deliberately does NOT quote the raw invalid
 * reply: live tests showed echoing malformed JSON makes Google refuse to
 * answer at all.
 */
export function buildValidationFeedback(
  failure,
  { aliases = DEFAULT_PLANNER_ALIASES } = {}
) {
  const errorCode = typeof failure === "string" ? failure : String(failure?.errorCode || "INVALID_SCHEMA");
  const detail = typeof failure === "object" && failure?.error ? String(failure.error).replace(/\s+/g, " ").trim() : "";
  let head;

  if (errorCode === "INVALID_JSON" || errorCode === "EMPTY_REPLY") {
    head = "格式校验未通过：上一轮的回复不是合法 JSON。请重新只输出一个合法的 JSON 对象，不要其他文字，格式三选一：";
  } else {
    head = `结构校验未通过：上一轮的 JSON 不符合要求${detail ? `（${detail}）` : ""}。请修正并重新只输出一个合法的 JSON 对象，不要其他文字，格式三选一：`;
  }

  return [
    head,
    ...SCHEMA_LINES,
    `可用执行器代号：${formatAliasClause(aliases)}。`,
  ].join("\n");
}
