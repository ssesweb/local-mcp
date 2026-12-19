const endpointInput = document.getElementById("endpoint");
const tokenInput = document.getElementById("token");
const statusNode = document.getElementById("status");
const connectButton = document.getElementById("connect");
const disconnectButton = document.getElementById("disconnect");

const STORAGE_KEYS = { endpoint: "webPlannerEndpoint", token: "webPlannerToken" };

function setStatus(text) {
  statusNode.textContent = text;
}

async function loadSettings() {
  const stored = await chrome.storage.local.get({
    [STORAGE_KEYS.endpoint]: "http://127.0.0.1:20549",
    [STORAGE_KEYS.token]: "",
  });
  endpointInput.value = stored[STORAGE_KEYS.endpoint];
  tokenInput.value = stored[STORAGE_KEYS.token];
}

connectButton.addEventListener("click", async () => {
  await chrome.storage.local.set({
    [STORAGE_KEYS.endpoint]: endpointInput.value.trim(),
    [STORAGE_KEYS.token]: tokenInput.value.trim(),
  });
  const response = await chrome.runtime.sendMessage({ type: "web-planner:connect" });
  setStatus(response?.ok ? "正在连接…" : `连接失败：${response?.error || "unknown"}`);
});

disconnectButton.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "web-planner:disconnect" });
  setStatus("已断开");
});

chrome.runtime.onMessage.addListener(message => {
  if (message?.type === "web-planner:state") {
    setStatus(message.connected ? "已连接" : "未连接");
  }
});

loadSettings();
