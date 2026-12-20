/**
 * Real `agent_dispatch` / `agent_result` adapters for the Web Planner.
 *
 * The orchestrator never reaches into AgentHub internals. This bridge calls
 * the same tool handlers as any MCP caller, so schema validation, the
 * ALLOW_AGENTS capability gate and audit logging still apply.
 */

export const WEB_PLANNER_TOOL_AUTH = Object.freeze({
  kind: "local",
  scope: "local.control",
  caller: Object.freeze({ id: "web-planner" }),
});

function toolResultText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const text = content.find(part => part?.type === "text" && part?.text)?.text || "";
  return String(text).trim();
}

export function buildAgentDispatchArgs(action, context = {}) {
  const reason = String(action?.reason || "").trim().replace(/\s+/g, " ");
  const goal = String(context?.goal || "").trim().replace(/\s+/g, " ");
  const title = reason
    ? `Web Planner · ${reason}`
    : goal
    ? `Web Planner · ${goal}`
    : "Web Planner";
  return {
    engine: String(action?.engine || ""),
    prompt: String(action?.prompt || ""),
    title: title.slice(0, 120),
    from_agent: WEB_PLANNER_TOOL_AUTH.caller.id,
  };
}

export function normalizeAgentDispatchResult(toolResult) {
  const data = toolResult?.structuredContent || toolResult || {};
  if (toolResult?.isError || data?.ok === false) {
    return {
      ok: false,
      error: String(data?.error || toolResultText(toolResult) || "agent_dispatch failed"),
    };
  }
  const task = data?.task || {};
  const taskId = String(data?.taskId || task.taskId || "").trim();
  if (!taskId) return { ok: false, error: "agent_dispatch returned no taskId" };
  return {
    ok: true,
    taskId,
    sessionId: String(data?.sessionId || task.sessionId || ""),
    engine: String(task.engine || data?.engine || ""),
    status: String(task.status || data?.status || "working"),
    delivery: String(data?.delivery || ""),
  };
}

/**
 * Normalize an `agent_result(action="get")` payload for the delegate watcher.
 * Returns the task status plus the compact summary that may be re-injected
 * into the next planner prompt.
 */
export function normalizeAgentTaskResult(toolResult) {
  if (toolResult?.isError) {
    const message = toolResultText(toolResult) || "agent_result failed";
    return {
      ok: false,
      error: message,
      errorCode: /not found|expired/i.test(message) ? "TASK_NOT_FOUND" : "AGENT_RESULT_ERROR",
    };
  }

  const data = toolResult?.structuredContent || {};
  const task = data?.task && typeof data.task === "object" ? data.task : {};
  return {
    ok: true,
    taskId: String(task.taskId || data.taskId || ""),
    status: String(task.status || ""),
    summary: String(task.result?.summary || "").replace(/\s+/g, " ").trim(),
    statusMessage: String(task.statusMessage || "").trim(),
    error: String(task.error?.message || task.error || "").trim(),
  };
}

export function createWebPlannerToolBridge({ callTool } = {}) {
  if (typeof callTool !== "function") {
    throw new TypeError("createWebPlannerToolBridge requires callTool(name, args)");
  }

  return {
    async dispatchAgent(action, context = {}) {
      const result = await callTool("agent_dispatch", buildAgentDispatchArgs(action, context));
      return normalizeAgentDispatchResult(result);
    },
    async cancelAgent(taskId, context = {}) {
      const result = await callTool("agent_result", {
        task_id: String(taskId || ""),
        action: "cancel",
        message: String(context?.reason || "Web Planner stopped"),
      });
      if (result?.isError) {
        return { ok: false, error: toolResultText(result) || "agent_result cancel failed" };
      }
      return { ok: true };
    },
    async getAgentTask(taskId) {
      const result = await callTool("agent_result", {
        task_id: String(taskId || ""),
        action: "get",
        max_chars: 2000,
      });
      return normalizeAgentTaskResult(result);
    },
  };
}
