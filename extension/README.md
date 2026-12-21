# LocalMCP Web Planner Extension

MV3 浏览器扩展：把 LocalMCP 的工具能力外挂到 Google 搜索 AI 模式（含临时对话
`veil.goog` iframe）——页面不能添加 MCP，扩展充当跳板。

## 开发加载

1. 打开 `chrome://extensions`（或 Edge 对应页面）
2. 开启「开发者模式」
3. 「加载已解压的扩展程序」→ 选择本目录

## 当前范围

- `manifest.json`：仅授权 `www.google.com/search*`、`veil.goog/*` 与回环地址
- `src/background.js`：配对码兑换（`web-planner:pair`）、token 存储、回环 WebSocket 与状态广播
- `src/content/google-ai-mode.js`：**MCP 外挂**（开启后拦截页面发送 → 注入 LocalMCP
  工具目录 → 解析 `{"localmcp_call":{"name":"…","arguments":{…}}}` → 经 background 调
  `/api/web-planner/mcp/call` → 结果回注 → 最终回答；最多 3 轮工具调用，超长输入走附件）
  以及既有自动规划循环（接收 `web-planner:prompt` → 写入 textarea →
  点击发送 → 读取「…的回复」JSON → 经 background 回传；支持「发起临时对话」入口与 `veil.goog` iframe）
  与文件桥（`web-planner:file-prompt` → 上传附件 → 读取全文 → `web-planner:file-reply`）
- `src/popup.html` + `src/popup.js`：配对输入、连接状态与规划入口、「Google AI 模式 MCP 外挂」
  开关（`#mcpEnabled` / `#mcpWrites` / `#mcpStatus` / `#mcpRefresh`），以及「本地文件桥」入口
  （输入文件路径 / 输出文件路径 / 文件指令 → 发送文件，走 `web-planner:start-file-run`；
  等待中 `#stopFile` 停止走 `web-planner:stop-file-run`，`#stopAllFile` 停止全部走
  `web-planner:stop-all-file-runs`，失败后 `#retryFile` 重试走 `web-planner:retry-file-run`）

## MCP 外挂用法

1. 按下面的「配对」流程连接 LocalMCP；
2. 在 popup 勾选「在 Google AI 模式页面启用 MCP 外挂」（可选「允许写操作工具」）；
3. 打开 `https://www.google.com/search?udm=50`，直接输入问题并发送——扩展会拿
   LocalMCP 的 `tools/list` 目录帮你自动调用 `read_file` / `search_files` 等工具，
   并把结果回注给页面；右下角状态条可停止。

## 配对

1. LocalMCP 设置页 `[ 05 // WEB PLANNER ]` 点「生成配对码」
2. 扩展 popup 输入 6 位配对码并点「兑换配对码并连接」
3. background 调 `POST /api/web-planner/pair/redeem`，成功后自动建 WebSocket

协议与状态机见 `../docs/WEB_PLANNER_BRIDGE.md`。
