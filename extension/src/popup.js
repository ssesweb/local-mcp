const endpointInput = document.getElementById("endpoint");
const codeInput = document.getElementById("code");
const statusNode = document.getElementById("status");
const pairButton = document.getElementById("pair");
const connectButton = document.getElementById("connect");
const disconnectButton = document.getElementById("disconnect");
const goalInput = document.getElementById("goal");
const startButton = document.getElementById("start");
const runStatusNode = document.getElementById("runStatus");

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
