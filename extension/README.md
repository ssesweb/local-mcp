# LocalMCP Web Planner Extension (skeleton)

MV3 浏览器扩展骨架：把 Google AI 模式（含临时对话 `veil.goog` iframe）的回复
交给本地 LocalMCP 的 Web Planner 桥接端点。

## 开发加载

1. 打开 `chrome://extensions`（或 Edge 对应页面）
2. 开启「开发者模式」
3. 「加载已解压的扩展程序」→ 选择本目录

## 当前骨架范围

- `manifest.json`：仅授权 `www.google.com/search*`、`veil.goog/*` 与回环地址
- `src/background.js`：配对码兑换（`web-planner:pair`）、token 存储、回环 WebSocket 与状态广播
- `src/content/google-ai-mode.js`：自动规划循环（接收 `web-planner:prompt` → 写入 textarea →
  点击发送 → 读取「…的回复」JSON → 经 background 回传；支持「发起临时对话」入口与 `veil.goog` iframe）
  与文件桥（`web-planner:file-prompt` → 上传附件 → 读取全文 → `web-planner:file-reply`）
- `src/popup.html` + `src/popup.js`：配对输入、连接状态与规划入口，以及「本地文件桥」入口
  （输入文件路径 / 输出文件路径 / 文件指令 → 发送文件，走 `web-planner:start-file-run`；
  等待中 `#stopFile` 停止走 `web-planner:stop-file-run`，`#stopAllFile` 停止全部走
  `web-planner:stop-all-file-runs`，失败后 `#retryFile` 重试走 `web-planner:retry-file-run`）

## 配对

1. LocalMCP 设置页 `[ 05 // WEB PLANNER ]` 点「生成配对码」
2. 扩展 popup 输入 6 位配对码并点「兑换配对码并连接」
3. background 调 `POST /api/web-planner/pair/redeem`，成功后自动建 WebSocket

协议与状态机见 `../docs/WEB_PLANNER_BRIDGE.md`。
