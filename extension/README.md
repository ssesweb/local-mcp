# LocalMCP Web Planner Extension (skeleton)

MV3 浏览器扩展骨架：把 Google AI 模式（含临时对话 `veil.goog` iframe）的回复
交给本地 LocalMCP 的 Web Planner 桥接端点。

## 开发加载

1. 打开 `chrome://extensions`（或 Edge 对应页面）
2. 开启「开发者模式」
3. 「加载已解压的扩展程序」→ 选择本目录

## 当前骨架范围

- `manifest.json`：仅授权 `www.google.com/search*`、`veil.goog/*` 与回环地址
- `src/background.js`：到 LocalMCP 的回环 WebSocket 骨架与 popup 消息
- `src/content/google-ai-mode.js`：DOM 助手（找输入框 / 发送按钮 / 页面描述）
- `src/popup.html` + `src/popup.js`：配对输入与连接状态

协议与状态机见 `../docs/WEB_PLANNER_BRIDGE.md`。
