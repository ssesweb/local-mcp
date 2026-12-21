const endpointInput = document.getElementById("endpoint");
const codeInput = document.getElementById("code");
const statusNode = document.getElementById("status");
const pairButton = document.getElementById("pair");
const connectButton = document.getElementById("connect");
const disconnectButton = document.getElementById("disconnect");
const goalInput = document.getElementById("goal");
const startButton = document.getElementById("start");
const runStatusNode = document.getElementById("runStatus");
const fileInputPath = document.getElementById("fileInputPath");
const fileOutputPath = document.getElementById("fileOutputPath");
const filePromptInput = document.getElementById("filePrompt");
const startFileButton = document.getElementById("startFile");
const fileStatusNode = document.getElementById("fileStatus");
const stopFileButton = document.getElementById("stopFile");
const retryFileButton = document.getElementById("retryFile");
const stopAllFileButton = document.getElementById("stopAllFile");
const mcpEnabledInput = document.getElementById("mcpEnabled");
const mcpWritesInput = document.getElementById("mcpWrites");
const mcpStatusNode = document.getElementById("mcpStatus");
const mcpRefreshButton = document.getElementById("mcpRefresh");
let currentFileRunId = "";
let currentFileRunStatus = "";
const awaitingFileRunIds = new Set();

const STORAGE_KEYS = { endpoint: "webPlannerEndpoint", token: "webPlannerToken" };

const ERROR_TEXT = {
  code_invalid: "请输入 6 位配对码",
  code_required: "请输入 6 位配对码",
  endpoint_invalid: "请填写本机 LocalMCP 地址（127.0.0.1 或 localhost）",
  fetch_failed: "无法连接 LocalMCP，请确认服务已启动",
  invalid_or_expired_code: "配对码无效或已过期，请在 LocalMCP 设置页重新生成",
  loopback_only: "只能连接本机 LocalMCP",
  redeem_failed: "配对失败，请重试",
  not_paired: "未配对：请先输入 6 位配对码",
  socket_error: "WebSocket 连接失败",
  reconnect_failed: "连接失败，请检查 LocalMCP 是否在运行",
};

function setStatus(text) {
  statusNode.textContent = text;
}

function setRunStatus(text) {
  runStatusNode.textContent = text;
}

function setFileStatus(text) {
  fileStatusNode.textContent = text;
}

function setMcpStatus(text) {
  if (mcpStatusNode) mcpStatusNode.textContent = text;
}

async function refreshMcpStatus() {
  if (!mcpEnabledInput?.checked) {
    setMcpStatus("未开启");
    return;
  }
  try {
    const result = await chrome.runtime.sendMessage({ type: "web-planner:mcp-status" });
    if (!result?.ok) {
      setMcpStatus(`未连接 LocalMCP：${result?.error || "unknown"}`);
      return;
    }
    setMcpStatus(
      `已挂载 ${Number(result.readOnlyToolCount) || 0} 个只读工具（共 ${Number(result.totalToolCount) || 0} 个）`
    );
  } catch (error) {
    setMcpStatus(`读取状态失败：${error?.message || error}`);
  }
}

async function loadMcpSettings() {
  try {
    const stored = await chrome.storage.local.get({
      webPlannerMcpEnabled: false,
      webPlannerMcpWrites: false,
    });
    if (mcpEnabledInput) mcpEnabledInput.checked = Boolean(stored.webPlannerMcpEnabled);
    if (mcpWritesInput) mcpWritesInput.checked = Boolean(stored.webPlannerMcpWrites);
    await refreshMcpStatus();
  } catch {}
}

if (mcpEnabledInput) {
  mcpEnabledInput.addEventListener("change", async () => {
    await chrome.storage.local.set({ webPlannerMcpEnabled: Boolean(mcpEnabledInput.checked) });
    setMcpStatus(mcpEnabledInput.checked ? "已开启，正在读取工具清单…" : "未开启");
    await refreshMcpStatus();
  });
}
if (mcpWritesInput) {
  mcpWritesInput.addEventListener("change", async () => {
    await chrome.storage.local.set({ webPlannerMcpWrites: Boolean(mcpWritesInput.checked) });
    await refreshMcpStatus();
  });
}
if (mcpRefreshButton) {
  mcpRefreshButton.addEventListener("click", () => void refreshMcpStatus());
}

function applyFileRunState(state) {
  if (!state || typeof state !== "object") return;
  const stateRunId = String(state.runId || "");
  if (stateRunId) currentFileRunId = stateRunId;
  currentFileRunStatus = String(state.status || "");
  if (stateRunId) {
    if (currentFileRunStatus === "awaiting_reply") awaitingFileRunIds.add(stateRunId);
    else awaitingFileRunIds.delete(stateRunId);
  }
  stopFileButton.hidden = currentFileRunStatus !== "awaiting_reply";
  retryFileButton.hidden = !(currentFileRunStatus === "failed" || currentFileRunStatus === "stopped");
  stopAllFileButton.hidden = awaitingFileRunIds.size === 0;
}

function errorText(code) {
  return ERROR_TEXT[code] || `配对失败：${code || "unknown"}`;
}

function describeState(state) {
  if (!state) return "未连接";
  if (state.connected || state.phase === "connected") return "已连接";
  if (state.phase === "connecting") return "正在连接…";
  if (state.phase === "error") return errorText(state.lastError || "unknown");
  if (state.lastError === "not_paired") return "未配对：请先输入 6 位配对码";
  if (Number(state.reconnectAttempt) > 0) return "连接已断开，正在重连…";
  return "未连接";
}

function applyState(state) {
  setStatus(describeState(state));
}

async function loadSettings() {
  const stored = await chrome.storage.local.get({
    [STORAGE_KEYS.endpoint]: "http://127.0.0.1:20549",
    [STORAGE_KEYS.token]: "",
  });
  endpointInput.value = stored[STORAGE_KEYS.endpoint];
}

pairButton.addEventListener("click", async () => {
  const endpoint = endpointInput.value.trim().replace(/\/+$/, "");
  const code = codeInput.value.trim();
  if (!/^\d{6}$/.test(code)) {
    setStatus("请输入 6 位配对码");
    return;
  }
  setStatus("正在配对…");
  try {
    const result = await chrome.runtime.sendMessage({ type: "web-planner:pair", endpoint, code });
    if (!result?.ok) {
      setStatus(errorText(result?.error));
      return;
    }
    codeInput.value = "";
    setStatus("配对成功，正在连接…");
  } catch (error) {
    setStatus(`配对失败：${error?.message || error}`);
  }
});

connectButton.addEventListener("click", async () => {
  try {
    await chrome.storage.local.set({
      [STORAGE_KEYS.endpoint]: endpointInput.value.trim().replace(/\/+$/, ""),
    });
    const result = await chrome.runtime.sendMessage({ type: "web-planner:connect" });
    if (result?.ok) applyState(result);
    else setStatus(errorText(result?.error));
  } catch (error) {
    setStatus(`连接失败：${error?.message || error}`);
  }
});

disconnectButton.addEventListener("click", async () => {
  try {
    const result = await chrome.runtime.sendMessage({ type: "web-planner:disconnect" });
    applyState(result || { connected: false, phase: "disconnected" });
  } catch (error) {
    setStatus(`断开失败：${error?.message || error}`);
  }
});

startButton.addEventListener("click", async () => {
  const goal = goalInput.value.trim();
  if (!goal) {
    setRunStatus("请输入规划目标");
    return;
  }
  setRunStatus("正在发起…");
  try {
    const result = await chrome.runtime.sendMessage({ type: "web-planner:start-run", goal });
    if (!result?.ok) {
      setRunStatus(`发起失败：${result?.error || "unknown"}`);
      return;
    }
    goalInput.value = "";
    setRunStatus("已发起，等待 Google AI 模式页面接手…");
  } catch (error) {
    setRunStatus(`发起失败：${error?.message || error}`);
  }
});

startFileButton.addEventListener("click", async () => {
  const inputPath = fileInputPath.value.trim();
  const prompt = filePromptInput.value.trim();
  if (!inputPath) {
    setFileStatus("请输入本地文件路径");
    return;
  }
  if (!prompt) {
    setFileStatus("请输入文件指令");
    return;
  }
  setFileStatus("正在发送…");
  try {
    const result = await chrome.runtime.sendMessage({
      type: "web-planner:start-file-run",
      prompt,
      inputPath,
      outputPath: fileOutputPath.value.trim(),
    });
    if (!result?.ok) {
      setFileStatus(`发送失败：${result?.error || "unknown"}`);
      return;
    }
    setFileStatus("已发起，等待 Google AI 模式页面接手…");
  } catch (error) {
    setFileStatus(`发送失败：${error?.message || error}`);
  }
});

retryFileButton.addEventListener("click", async () => {
  if (!currentFileRunId) {
    setFileStatus("没有可重试的文件任务");
    return;
  }
  retryFileButton.disabled = true;
  setFileStatus("正在重试…");
  try {
    const result = await chrome.runtime.sendMessage({
      type: "web-planner:retry-file-run",
      runId: currentFileRunId,
    });
    if (!result?.ok) {
      setFileStatus(`重试失败：${result?.error || "unknown"}`);
      return;
    }
    if (result.state) applyFileRunState(result.state);
    setFileStatus("已重新发送，等待网页回答…");
  } catch (error) {
    setFileStatus(`重试失败：${error?.message || error}`);
  } finally {
    retryFileButton.disabled = false;
  }
});

stopFileButton.addEventListener("click", async () => {
  if (!currentFileRunId) {
    setFileStatus("没有可停止的文件任务");
    return;
  }
  stopFileButton.disabled = true;
  setFileStatus("正在停止…");
  try {
    const result = await chrome.runtime.sendMessage({
      type: "web-planner:stop-file-run",
      runId: currentFileRunId,
    });
    if (!result?.ok) {
      setFileStatus(`停止失败：${result?.error || "unknown"}`);
      return;
    }
    if (result.state) applyFileRunState(result.state);
    setFileStatus("已停止");
  } catch (error) {
    setFileStatus(`停止失败：${error?.message || error}`);
  } finally {
    stopFileButton.disabled = false;
  }
});

stopAllFileButton.addEventListener("click", async () => {
  stopAllFileButton.disabled = true;
  setFileStatus("正在停止全部…");
  try {
    const result = await chrome.runtime.sendMessage({ type: "web-planner:stop-all-file-runs" });
    if (!result?.ok) {
      setFileStatus(`停止全部失败：${result?.error || "unknown"}`);
      return;
    }
    const count = Array.isArray(result.stopped) ? result.stopped.length : 0;
    setFileStatus(count ? `已停止 ${count} 个文件任务` : "没有正在等待的文件任务");
  } catch (error) {
    setFileStatus(`停止全部失败：${error?.message || error}`);
  } finally {
    stopAllFileButton.disabled = false;
  }
});

function applyPlannerMessage(message) {
  if (!message || typeof message !== "object") return;
  if (message.type === "web-planner:prompt") {
    setRunStatus(`第 ${Number(message.round) || 1} 轮：prompt 已推送给页面`);
    return;
  }
  if (message.type === "web-planner:run-state") {
    const labels = {
      awaiting_plan: "等待网页规划",
      executing: "本地 agent 执行中…",
      awaiting_user: "等待用户回答",
      done: "已完成",
      stopped: "已停止",
    };
    const label = labels[message.status] || message.status || "未知状态";
    setRunStatus(message.summary ? `${label}：${message.summary}` : label);
    return;
  }
  if (message.type === "web-planner:file-run-ack") {
    if (message.ok) {
      if (message.state) {
        applyFileRunState({ ...message.state, runId: message.state.runId || message.runId });
      }
      setFileStatus(
        `已创建文件任务：${Number(message.state?.chunkCount) || 0} 个切片，等待网页回答…`
      );
    } else {
      setFileStatus(`发送失败：${message.errorCode || message.error || "unknown"}`);
    }
    return;
  }
  if (message.type === "web-planner:file-state") {
    applyFileRunState(message);
    if (message.status === "awaiting_reply") {
      setFileStatus("等待网页回答…");
    } else if (message.status === "done") {
      const suffix = message.outputPath ? `，已写入 ${message.outputPath}` : "";
      if (message.truncated) {
        setFileStatus(
          `已完成（已截断）：回复 ${Number(message.replyChars) || 0}/${Number(message.replyRawChars) || 0} 字${suffix}`
        );
      } else {
        setFileStatus(`已完成：回复 ${Number(message.replyChars) || 0} 字${suffix}`);
      }
    } else if (message.status === "failed") {
      setFileStatus(`失败：${message.error || "unknown"}`);
    } else if (message.status === "stopped") {
      setFileStatus("已停止");
    }
  }
}

chrome.runtime.onMessage.addListener(message => {
  if (message?.type === "web-planner:state") applyState(message);
  if (message?.type === "web-planner:server-message") applyPlannerMessage(message.message);
});

loadSettings().then(async () => {
  try {
    const state = await chrome.runtime.sendMessage({ type: "web-planner:get-state" });
    if (state) applyState(state);
  } catch {}
});
void loadMcpSettings();
