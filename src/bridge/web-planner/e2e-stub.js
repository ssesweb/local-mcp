/**
 * Deterministic agent_dispatch stub for the Tabbit CLI E2E.
 *
 * Enabled only when the isolated E2E server is started with
 * LOCALMCP_WEB_PLANNER_E2E_STUB=1. It records the would-be dispatch and
 * returns a synthetic task id without spawning any local engine.
 */

export function createWebPlannerE2EStub() {
  const dispatches = [];
  const cancelled = [];
  let seq = 0;

  return {
    dispatches,
    cancelled,
    async dispatchAgent(action, context = {}) {
      seq += 1;
      const taskId = `wp-e2e-task-${seq}`;
      const dispatch = {
        taskId,
        runId: String(context.runId || ""),
        round: Number(context.round || 0),
        engine: String(action?.engine || ""),
        prompt: String(action?.prompt || ""),
        reason: String(action?.reason || ""),
      };
      dispatches.push(dispatch);
      return {
        ok: true,
        taskId,
        sessionId: `${taskId}-session`,
        engine: dispatch.engine,
        status: "working",
        delivery: "e2e-stub",
      };
    },
    async cancelAgent(taskId) {
      cancelled.push(String(taskId || ""));
      return { ok: true };
    },
  };
}
