const endpointInput = document.getElementById("endpoint");
const codeInput = document.getElementById("code");
const statusNode = document.getElementById("status");
const pairButton = document.getElementById("pair");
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
}

pairButton.addEventListener("click", async () => {
  const endpoint = endpointInput.value.trim().replace(/\/+$/, "");
  const code = codeInput.value.trim();
  if (!/^\d{6}$/.test(code)) {
    setStatus("请输入 6 位配对码");
    return;
  }
  try {
    const response = await fetch(`${endpoint}/api/web-planner/pair/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const result = await response.json();
    if (!response.ok || !result?.ok) {
      setStatus(`配对失败：${result?.error || response.status}`);
      return;
    }
    await chrome.storage.local.set({
      [STORAGE_KEYS.endpoint]: endpoint,
      [STORAGE_KEYS.token]: result.token,
    });
    codeInput.value = "";
    await chrome.runtime.sendMessage({ type: "web-planner:connect" });
    setStatus("配对成功，正在连接…");
  } catch (error) {
    setStatus(`配对失败：${error?.message || error}`);
  }
});

connectButton.addEventListener("click", async () => {
  await chrome.storage.local.set({
    [STORAGE_KEYS.endpoint]: endpointInput.value.trim(),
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
