/**
 * Web Planner delegate completion watcher.
 *
 * agent_dispatch returns as soon as the task is accepted, so the orchestrator
 * still sits in `executing`. This watcher polls `agent_result(action="get")`
 * and feeds the terminal summary back through completeDelegate, which yields
 * the next state-reinjection prompt for the browser content script.
 */

const TERMINAL_TASK_FAILURE = new Set(["failed", "cancelled"]);

export function createWebPlannerDelegateWatcher({
  getAgentTask,
  completeDelegate,
  onSettled = null,
  getRunStatus = null,
  intervalMs = 2000,
  timeoutMs = 30 * 60 * 1000,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = handle => clearTimeout(handle),
} = {}) {
  if (typeof getAgentTask !== "function") {
    throw new TypeError("createWebPlannerDelegateWatcher requires getAgentTask");
  }
  if (typeof completeDelegate !== "function") {
    throw new TypeError("createWebPlannerDelegateWatcher requires completeDelegate");
  }

  const watches = new Map();

  function stop(taskId) {
    const entry = watches.get(String(taskId || ""));
    if (!entry) return false;
    if (entry.timer) clearTimer(entry.timer);
    watches.delete(entry.taskId);
    return true;
  }

  function stopAll() {
    for (const taskId of [...watches.keys()]) stop(taskId);
  }

  function settle(entry, result) {
    if (watches.get(entry.taskId) !== entry) return;
    watches.delete(entry.taskId);
    let next = null;
    try {
      next = completeDelegate(entry.runId, result);
    } catch {}
    try {
      onSettled?.(next, { runId: entry.runId, taskId: entry.taskId });
    } catch {}
  }

  function schedule(entry) {
    entry.timer = setTimer(() => {
      void tick(entry);
    }, intervalMs);
  }

  async function tick(entry) {
    if (watches.get(entry.taskId) !== entry) return;

    if (typeof getRunStatus === "function") {
      try {
        const status = String(getRunStatus(entry.runId) || "");
        if (status && status !== "executing") {
          stop(entry.taskId);
          return;
        }
      } catch {}
    }

    let task = null;
    try {
      task = await getAgentTask(entry.taskId);
    } catch {}
    if (watches.get(entry.taskId) !== entry) return;

    if (task && task.ok !== false) {
      const status = String(task.status || "");
      if (status === "completed") {
        settle(entry, { ok: true, summary: task.summary || task.statusMessage || "执行完成" });
        return;
      }
      if (TERMINAL_TASK_FAILURE.has(status)) {
        settle(entry, { ok: false, error: task.error || task.statusMessage || status });
        return;
      }
    } else if (task?.errorCode === "TASK_NOT_FOUND") {
      settle(entry, { ok: false, error: task.error || "task not found" });
      return;
    }

    if (now() - entry.startedAt >= timeoutMs) {
      settle(entry, { ok: false, error: "delegate_timeout" });
      return;
    }
    schedule(entry);
  }

  function watch({ runId = "", taskId = "" } = {}) {
    const cleanRunId = String(runId || "").trim();
    const cleanTaskId = String(taskId || "").trim();
    if (!cleanRunId || !cleanTaskId) return false;
    if (watches.has(cleanTaskId)) return false;

    const entry = { runId: cleanRunId, taskId: cleanTaskId, startedAt: now(), timer: null };
    watches.set(cleanTaskId, entry);
    schedule(entry);
    return true;
  }

  return {
    watch,
    stop,
    stopAll,
    activeCount: () => watches.size,
  };
}
