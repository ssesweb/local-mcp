# LocalMCP Web Planner Bridge（Google 搜索 AI 模式 MCP 外挂）

> 状态：v0.3（`feat/web-planner`）。本文记录经过 Google AI 模式（Tabbit CLI）实测的
> 协议，以及 LocalMCP 与浏览器扩展的模块边界。
>
> 方向校正（2026-12-20 第二轮，当前主线）：**Google 搜索 AI 模式的「MCP 外挂」**。
> Gemini web 可以通过添加 MCP 与 LocalMCP 通信，但 Google 搜索页的 AI 模式没有 MCP
> 入口——扩展当跳板：把 LocalMCP 现有 `tools/list` 的紧凑目录注入页面，模型输出
> `localmcp_call` JSON → 扩展经回环 HTTP 调 LocalMCP `tools/call` → 结果回注 →
> 最终回答；顺带处理页面输入（30,000 字 textarea / 10 个附件）与输出（工具结果
> 截断后落盘）限制。LocalMCP 是唯一能力源，不再另建文件上下文引擎（第 12 节）。
> 第 1–9 节 planner orchestrator 与第 10–11 节文件桥保留为可选/手动批量能力。

## 1. 定位

网页 AI（Google AI 模式等）没有 MCP 接口，上下文也受平台控制。因此不把它
当作执行者，只当作**云端规划层**：

- 网页 AI：拆解目标、选下一步、写任务描述
- LocalMCP：上下文真源、权限、审计、本地 Agent 调度
- 本地 Agent：真正执行（通过既有 `agent_dispatch`）

数据流：

```text
LocalMCP(goal) ─► 扩展 ─► Google AI 模式(规划) ─► 单条 JSON 计划
     ▲                                              │
     └── 状态回注（摘要） ◄── 本地执行结果 ◄── LocalMCP 执行
```

## 2. 协议 v1

每轮只允许输出一个 JSON 对象，三种之一：

```json
{"op":"delegate","agent":"A","task":"给执行器的一句任务","reason":"一句原因"}
{"op":"ask_user","question":"一个问题"}
{"op":"done","summary":"完成摘要"}
```

### 首轮 Prompt（实测通过）

```text
请帮我规划下一步。请只输出一个 JSON 对象，不要其他文字，格式三选一：
{"op":"delegate","agent":"A","task":"给执行器的一句任务","reason":"一句原因"}
{"op":"ask_user","question":"一个问题"}
{"op":"done","summary":"完成摘要"}
可用执行器代号：A=写代码，B=写代码，C=调研。agent 字段填代号。
目标：{goal}。已完成的步骤：{无|摘要}。请输出下一步。
```

### 状态回注（实测通过）

```text
状态回注：目标：{goal}。已完成：{completed}。执行结果：{result}。请根据以上状态输出下一步，仍然只输出一个 JSON 对象，不要其他文字，格式三选一：
（同样三行 schema）
可用执行器代号：A=写代码，B=写代码，C=调研。
```

`result` 使用紧凑摘要，例如 `{"ok":true,"summary":"package.json 的 name 字段值为 local-mcp"}`。

### 校验失败反馈（实测通过）

- 格式错误：`格式校验未通过：上一轮的回复不是合法 JSON。请重新只输出一个合法的 JSON 对象，不要其他文字，格式三选一：…`
- 结构错误：`结构校验未通过：上一轮的 JSON 不符合要求（{detail}）。请修正并重新只输出一个合法的 JSON 对象，不要其他文字，格式三选一：…`

**不要回显非法原文**（会导致 Google 直接拒答“似乎无法针对此搜索生成回答”）。

### 实测约束（Tabbit + Google AI 模式）

- 提示词里禁止出现真实引擎名 `codex` / `claude-code` / `gemini-cli` → 会被拒答；
  必须用代号（A/B/C），映射表只留在本地。
- 提示词要短（约 300 字）；长模板 / “角色设定”式长文会被拒答。
- 临时对话固定 Hydrogen，只有普通 AI 模式能选 Helium / Neon / Carbon；
  模型选择按会话生效，切换后要在当前会话立刻发送。
- 发送按钮启用有延迟；发送后用「AI 模式正在思考您的查询」→
  「AI 模式回答已准备就绪」判断完成。
- 临时对话在 `veil.goog` iframe 内（`all_frames: true` 必须开）。
- 失败会被上下文传染：被拒答后应开新会话，不要原地重试。

## 3. 模块边界（骨架）

```
src/bridge/web-planner/
  protocol.js   # 纯解析/校验：parsePlannerReply / validatePlannerPlan
  prompt.js     # 首轮 prompt、状态回注、校验失败反馈的文案构造
  state.js      # 纯状态机：idle → awaiting_plan → executing → … → done
  executor.js   # plan.op → LocalMCP 动作（delegate → agent_dispatch）
  pairing.js    # 6 位一次性配对码 → 256-bit token
  orchestrator.js # 轮次预算、状态推进、agent_dispatch 调度与急停
  tool-bridge.js  # delegate 动作 → 真实 agent_dispatch / agent_result 工具调用
  delegate-watcher.js # 轮询 agent_result → completeDelegate → 下一轮 prompt
  e2e-stub.js     # 仅 LOCALMCP_WEB_PLANNER_E2E_STUB=1 的确定性 agent_dispatch 桩
  mcp-bridge.js   # MCP 外挂：tools/list 紧凑目录 + callTool 归一化 + 截断落盘
extension/
  manifest.json                     # MV3，仅 google search / veil.goog / loopback
  src/background.js                 # pair/redeem 兑换、token 存储、回环 WebSocket 与状态广播
  src/content/google-ai-mode.js     # DOM 助手 + MCP 外挂拦截 / 轮次循环
  src/popup.html + src/popup.js     # 配对输入、连接状态与文件桥入口
desktop/renderer-src/App.jsx        # 设置页 [ 05 // WEB PLANNER ]：配对码 + 文件桥入口
desktop/runtime-manager.cjs         # workbenchApi 放行 /api/web-planner/pair/issue、/status 与 /file-runs
```

### 已挂载的 LocalMCP 路由（`src/server.js` → `src/bridge/web-planner/http.js`）

| 路由 | 说明 |
| --- | --- |
| `POST /api/web-planner/pair/issue` | 本机 UI 申请 6 位一次性配对码（5 分钟有效） |
| `POST /api/web-planner/pair/redeem` | 扩展 popup 用 `{ code }` 换 256-bit token |
| `GET /api/web-planner/pair/verify?token=…` | 校验 token 是否有效 |
| `GET /api/web-planner/status` | `{ protocol, connections }` 状态 |
| `GET /api/web-planner/mcp/tools` | MCP 外挂的紧凑工具目录（默认只读，`?writes=1` 含写） |
| `POST /api/web-planner/mcp/call` | `{ name, arguments }` → `registry.callTool` 结果（截断/落盘） |
| `GET /api/web-planner/mcp/status` | MCP 外挂工具计数与调用统计 |
| `WS /api/web-planner/ws?token=…` | 扩展回环 WebSocket（hello / ping-pong） |
| `POST /api/web-planner/runs` | 新建运行并返回首轮 prompt（`{ goal, maxRounds? }`） |
| `GET /api/web-planner/runs` / `GET …/runs/:id` | 运行快照（含 `roundBudget` / `activeTaskId`） |
| `POST /api/web-planner/runs/:id/reply` | 提交网页 AI 回复；`delegate` 时真实调用 `agent_dispatch` |
| `POST /api/web-planner/runs/:id/answer` | 回答 `ask_user` 问题并产出下一轮状态回注 prompt |
| `POST /api/web-planner/runs/:id/result` | 回填委派结果并产出下一轮状态回注 prompt |
| `POST /api/web-planner/runs/:id/stop` / `…/runs/stop-all` | 急停并取消 `activeTaskId` |

以上全部仅接受直连回环（`isDirectLoopback` + `isLoopbackHostHeader`），
并额外允许 `chrome-extension://` 的 Origin；其他跨站网页请求 403。

### 扩展 background 消息（`extension/src/background.js`）

- `web-planner:pair` `{ endpoint, code }` → background 内 `POST /api/web-planner/pair/redeem`，
  成功写入 `chrome.storage.local`（`webPlannerEndpoint` / `webPlannerToken`）并立即 `connect()`。
- `web-planner:connect` / `web-planner:disconnect` / `web-planner:get-state` → 连接状态只由 background 维护。
- 状态广播 `{ type: "web-planner:state", connected, phase, lastError, reconnectAttempt }` 经
  port（content script）与 `chrome.runtime.sendMessage`（popup）双路发出；断线按
  1s → 2s → 4s → 8s → 16s 退避重连，`chrome.alarms` 每分钟兜底唤醒。
- 安全：background 只接受 `http://127.0.0.1[:port]` 或 `http://localhost[:port]`，不对其他地址发请求。

### 运行编排与轮次预算（`orchestrator.js` / `tool-bridge.js`）

- `createRun({ goal, maxRounds })` 立即占用第 1 轮并返回 `buildPlannerPrompt` 首轮 prompt；
  `handleReply(runId, text)` 走 `parsePlannerReply → resolvePlannerAction`，`delegate` 时通过
  `tool-bridge.js` 真实调用 registry 的 `agent_dispatch` 工具（`from_agent: "web-planner"`）。
- 别名→引擎映射默认 `DEFAULT_ENGINE_BY_ALIAS`（A=codex、B=claude-code、C=gemini-cli），
  可用 `LOCALMCP_WEB_PLANNER_ENGINE_MAP`（如 `A=claude,B=claude,C=claude`）覆盖，并作为
  orchestrator 的 `defaultEngineByAlias` 供每次 `createRun` 使用。
- 默认 `maxRounds = MAX_PLAN_ROUNDS = 8`；每发出一次 prompt `state.round++`，耗尽后
  `status=stopped`、`stopReason=round_budget_exhausted`，不再产出下一轮 prompt。
- `completeDelegate(runId, { ok, summary, error })` 产生 `buildStateReinjection` 下一轮 prompt；
  `answerUser(runId, answer)` 同样消耗下一轮预算。
- 急停 `stop(runId, reason)` / `stopAll()`（WS 也支持 `web-planner:stop`）将状态置 `stopped`，
  并以 `agent_result(action="cancel")` 取消 `activeTaskId`；dispatch 返回前被急停时，迟到的 taskId 也会立即补取消。

## 4. 状态机

```
idle --prompt_sent--> awaiting_plan --plan_received(delegate)--> executing
                                              ├─(ask_user)--> awaiting_user --user_answer--> awaiting_plan
                                              └─(done)------> done
executing --delegate_result--> awaiting_plan
任意状态 --stop--> stopped
```

`MAX_PLAN_ROUNDS = 8`；`state.js` 是纯函数，后续可原样落盘到 `ui-db`。

## 5. 安全边界

- 扩展只授权 `www.google.com/search*`、`veil.goog/*` 与 `127.0.0.1/localhost`。
- 配对 token 只存在 `chrome.storage.local`，不暴露给页面 MAIN world。
- 模型输出按不可信文本处理：先 `parsePlannerReply` 校验，再 `resolvePlannerAction`；
  未知 alias 直接拒绝。
- 默认只读工具；写文件/执行命令仍走既有权限提醒卡片。
- 只把压缩摘要和 artifact 句柄回注，整份文件不进入网页上下文。

## 6. 待办（下一步）

- ~~LocalMCP 设置页的配对 UI（显示 6 位码与剩余时间）~~（已完成：设置页 `data-settings-sec="web-planner"`）。
- ~~扩展 background 的 pair/redeem 请求与连接状态联动~~（已完成：background 兑换 + 状态广播）。
- ~~`agent_dispatch` 真实调用、轮次预算与急停~~（已完成：orchestrator + tool-bridge）。
- ~~Tabbit CLI 全链路 E2E~~（已完成：`scripts/web-planner-tabbit-e2e.mjs`，见第 7 节，不跑在 CI 中）。
- ~~文件桥 v1（本地文件切片上传 → 回复全文 → 本地落盘）~~（已完成：见第 11 节）。
- ~~文件桥 popup / 设置页 UI 入口~~（已完成：见第 11.5 节）。
- ~~设置页发起的文件桥真实扩展 E2E~~（已完成：见第 11.6 节）。
- ~~文件桥失败重试与超长回复截断校验~~（已完成：见第 11.7 节）。
- ~~文件桥失败任务的重试按钮接入设置页与弹窗~~（已完成：见第 11.8 节）。
- ~~文件桥等待中任务的停止按钮接入设置页与弹窗~~（已完成：见第 11.9 节）。
- ~~文件桥停止全部按钮接入设置页与弹窗~~（已完成：见第 11.10 节）。
- ~~Google 搜索 AI 模式 MCP 外挂：tools/list 目录注入 → localmcp_call → tools/call → 结果回注~~（已完成：见第 12 节）。
- ~~MCP 外挂输入/输出限制处理（30,000 字、轮次预算、截断落盘）~~（已完成：见第 12.3 节）。
- ~~MCP 外挂 popup 开关/状态与 background 消息~~（已完成：见第 12.4 节）。

## 7. Tabbit CLI 全链路 E2E

`scripts/web-planner-tabbit-e2e.mjs`（`npm run e2e:web-planner`）用 Tabbit CLI 驱动真实
Google AI 模式页面，把 `LocalMCP HTTP → 规划 prompt → 网页 AI 回答 → /reply → delegate →
/result → 状态回注 → 下一轮` 整条链路走通。不跑在 CI 中，需要本机已装 Tabbit CLI 且浏览器已登录
Google。

现场实测：约 23 秒、2 轮（首轮 `delegate` → 回填 → 次轮 `done`），最终 `status=done`、`round=2`。

```bash
node scripts/web-planner-tabbit-e2e.mjs --goal "确认 package.json 的 name 字段" --report e2e-report.json
```

- 隔离环境：随机回环端口 + 临时 `LOCALMCP_RUNTIME_DIR`，`CONNECTION_MODE=local`，随机
  `SECRET_KEY`，`ALLOW_WRITES=0`、`ALLOW_SHELL=0`、`ALLOW_AGENTS=1`。
- 前置链路：`/status` → `pair/issue` → `pair/redeem` → `pair/verify` → WS `hello` / `ping` 握手。
- Tabbit 驱动：`tabbit-cli nodejs --task <name>` 新开 `google.com/search?udm=50` → 点
  「发起临时对话」→ 在 `veil.goog` iframe 的 `textarea[placeholder="尽情提问"]` 填 prompt →
  点 `button[aria-label="发送"]` → 轮询 body，直到「的回复」之后的文本可 `JSON.parse`（或
  「似乎无法针对」拒答）。后续轮复用同一任务页（用 `context.pages()` 找带 veil frame 的页）。
- 解析回传：`extractGoogleAiModeReply(bodyText)` → `parsePlannerReply` → `POST …/reply`；
  `delegate` 走 `/result` 并回填摘要得到状态回注 prompt，`ask_user` 走 `/answer`，`done` 收尾；
  非法 JSON 用 `/reply` 返回的 `feedback` 进入下一轮。
- `LOCALMCP_WEB_PLANNER_E2E_STUB=1` 时 server 使用 `src/bridge/web-planner/e2e-stub.js` 的
  确定性 dispatcher（记录 `engine/prompt`，返回合成 `wp-e2e-task-N`），不启动任何真实本地引擎。
- 常用参数：`--goal`、`--max-rounds`（默认 3）、`--timeout-ms`（默认 180000）、`--report <json>`、
  `--keep-task`、`--keep-artifacts`、`--tabbit-cli`、`--instance`（默认取 `tabbit-cli diagnose`
  的 `selector`，或 `TABBIT_PLAYWRIGHT_INSTANCE`）。
- 收尾：`stop-all` → `tabbit-cli finish --task <name> --discard` → 终止 server → 清理临时目录。

## 8. content script 自动规划循环

扩展 content script 已从 DOM 助手升级为完整自动循环，不再依赖 Tabbit 脚本：

1. LocalMCP 在创建 run、状态回注或校验反馈产出 prompt 时，经
   `broadcastWebPlannerRunResult` 向回环 WebSocket 广播 `web-planner:prompt`
   （新连接会收到 `pendingPrompts` 里的当前 prompt，重连不丢）。
2. `extension/src/content/google-ai-mode.js` 收到 prompt：没有 composer 时点击
   「发起临时对话」→ 等 `veil.goog` iframe 的 content script 就绪 → 用原生 value
   setter 写入 `textarea` → 轮询 `button[aria-label="发送"]` 可用后点击 → 用
   「的回复」到「AI 可能会出错」的切片 + `JSON.parse` 识别回答 →
   `chrome.runtime.sendMessage({type:"web-planner:planner-reply", runId, text})`。
3. background 把 `web-planner:planner-reply` 经 WS 发成 `web-planner:reply`；
   服务端复用 `handleReply` 的 parse → dispatch → feedback 编排，再广播下一轮 prompt。
4. `delegate-watcher.js` 轮询 `agent_result(action="get")`，任务终态后自动
   `completeDelegate` 并广播状态回注 prompt，循环继续到 `done` / `stopped`。

WebSocket 新增消息：服务器 → 扩展 `web-planner:prompt`（`{runId,prompt,round,retry?}`）与
`web-planner:run-state`；扩展 → 服务器 `web-planner:reply`（`{runId,text}`）与
`web-planner:create-run`（`{goal,maxRounds?}`）。background 会在内存里缓存最近 prompt，
新 content script port 连接时立即补发。

## 9. 扩展 popup 发起任务与真实扩展 E2E

- `extension/src/popup.html` / `popup.js` 新增 `#goal` 规划目标输入与 `#start`「开始规划」按钮：
  点击后 `chrome.runtime.sendMessage({type:"web-planner:start-run", goal})`，background 经
  `web-planner:create-run` 发到 WebSocket；`#runStatus` 随 `web-planner:prompt` /
  `web-planner:run-state` 更新「第 N 轮 / 本地 agent 执行中 / 已完成」。
- 新增 `scripts/web-planner-extension-e2e.mjs`（`npm run e2e:web-planner:extension`）：
  隔离 local server 默认走**真实本地引擎**（`--engine`，默认 `claude`，经
  `LOCALMCP_WEB_PLANNER_ENGINE_MAP=A=<engine>,B=<engine>,C=<engine>` 覆盖别名映射）→
  用全新用户目录启动 Tabbit Browser 并 `--load-extension` 加载真实扩展 → CDP 打开
  `chrome-extension://<id>/src/popup.html` → 在 popup 填 endpoint 与配对码并点
  「兑换配对码并连接」→ 新开 `google.com/search?udm=50` → 在 popup 填 goal 点
  「开始规划」→ content script 自动填表发送并回传 delegate → 真实 `agent_dispatch`
  生成任务后**不再手工 POST `/result`**，等 `delegate-watcher` 轮询 `agent_result`
  自动 `completeDelegate` 并把状态回注 prompt 推给 content script（`run:auto-continued`）
  → 等 `status=done`，并核对 popup `#runStatus` 显示「已完成」。
- 临时目录写入 `package.json`（`{"name":"local-mcp"}`）并设 `LOCAL_CONTROL_ROOTS`，让
  真实引擎在隔离目录内读取；`--stub` 可回退到确定性 E2E stub + 手工 POST `/result`
  的旧快速模式。
- CDP 通过 `Page.setWebLifecycleState(active)` + `Emulation.setFocusEmulationEnabled(true)`
  保持页面可见（content script 会跳过隐藏标签页）。

实测（真实 claude 引擎）：`ok=true`、2 轮、约 14 秒，`delegateTaskId=tsk_…`、
`run:auto-continued round=2 completed=1`、`status=done`；popup 状态「已完成：已确认
package.json 的 name 字段为 local-mcp。」。`--stub` 模式同样通过（约 9 秒）。

## 10. 网页 AI ⇄ 本地文件通信能力基线（2026-12-20 实测）

用 Tabbit Browser（全新 profile）+ CDP 对 Google AI 模式（`google.com/search?udm=50`）
逐项实测，作为「本地文件桥」设计的约束：输入、输出、报错与上下文边界。

### 10.1 输入（本地文件 → 网页 AI）

| 项 | 实测结果 |
| --- | --- |
| 文本 prompt | `textarea.maxlength=30000`：单条提示词硬上限 **30,000 字符** |
| 文件入口 | 「添加文件、工具并选择模型」→「添加文件」：页面出现 `<input type=file accept="" multiple>`（另有图片专用 input） |
| 数量上限 | **一次最多 10 个附件**；超过提示「无法上传部分文件，因为您一次最多只能上传 10 个附件。」并只挂前 10 个 |
| 类型 | `.txt` / `.md` / `.json` / `.csv` / `.pdf` 均可挂入，chip 显示 `文件名，TXT` 等 |
| 扩展注入 | content script 内 `new DataTransfer() → new File([text], name) → input.files = dt.files → dispatchEvent(new Event("change"))` 即可，页面照常受理（不依赖 CDP） |
| 附件文本上限 | 约 **1.59M 字符**：2MB 文件（20,971 行 × 100 B）模型只看到 L000000–L015899，末尾被截断；5MB 文件同样截在 15,900 行。1MB 文件可完整读取 |
| 发送后 | 页面提示「已从输入上下文中移除所有项目」——附件 chip 清空，但内容仍在会话记忆中（见 10.3） |

### 10.2 输出（网页 AI → 本地文件）

- 回答正文从 `document.body.innerText` 的「…的回复」切片读取（现有 `extractReplyFromBodyText`），
  可拿到完整文本（含列表、代码块原样文本）。
- 页面没有「下载文本结果」入口；落盘只能由扩展把全文经回环 WS 交回 LocalMCP，再由 LocalMCP
  在允许根目录内写文件（待实现）。
- 拒答句式：「似乎无法针对此搜索生成回答。试试问点别的吧。」（content script 已映射为 `refused`）。
- 附件超限有显式提示（见 10.1）；内容被截断时没有报错，只有模型自己描述可见行号。

### 10.3 上下文与记忆

- 单条 prompt：**30,000 字符**；附件文本：**≈1.59M 字符**（更长静默截断）。
- 会话记忆：同一线程内追问可引用前文与上传文件；实测首条给出口令，插入 2–3 条无关问答
  仍能答出，插入第 4 条后模型退回网页搜索（「似乎无法针对此搜索生成回答」）→ 约 3 条追问内可靠。
- 上传附件在发送后移出输入上下文，但后续 2–3 轮追问仍能引用其内容（Q2/Q3 实测答对）。
- 结论：超过 30,000 字符的 prompt 与超过 ~1.59M 字符的附件要由 LocalMCP 切片；跨轮的重要
  上下文每轮重传，不能依赖长记忆。

复现要点：CDP `DOM.setFileInputFiles` 可上传真实文件；也可在页面内用 `DataTransfer` 造 `File`
注入（扩展的可行路径）。附件挂载成功文案是「已将“<文件名>”添加到输入上下文。」。

## 11. 文件桥 v1（本地文件 ⇄ Google AI 模式）

按第 10 节基线落地的第一条文件通信链路。

### 11.1 HTTP 与 WS

| 入口 | 说明 |
| --- | --- |
| `POST /api/web-planner/file-runs` | `{ prompt, inputPath?, outputPath? }`：读本地文本、切片、推 `web-planner:file-prompt`；返回 `{ ok, runId, state }` |
| `GET /api/web-planner/file-runs` / `GET .../:id` | 文件 run 快照：`status` / `inputChars` / `chunkCount` / `replyChars` / `outputPath` / `error` |
| `POST /api/web-planner/file-runs/:id/stop` | 置 `stopped` |
| `POST /api/web-planner/file-runs/stop-all` | 停止所有 `awaiting_reply` 的文件 run，回 `{ ok, stopped }` |
| `POST /api/web-planner/file-runs/:id/retry` | 手动重跑 failed/stopped run：`attempt+1` 重发 `web-planner:file-prompt` |
| WS 服务端 → 扩展 | `web-planner:file-prompt` `{ runId, prompt, attachments: [{ name, text }] }` |
| WS 扩展 → 服务端 | `web-planner:file-reply` `{ runId, ok, text \\| error }` → 写 `outputPath`，置 `done`，广播 `web-planner:file-state` |
| WS 扩展 → 服务端 | `web-planner:create-file-run` `{ prompt, inputPath, outputPath? }` → 回 `web-planner:file-run-ack` `{ ok, runId, state, errorCode }` |

### 11.2 切片与校验

- `splitTextIntoChunks`：默认 `chunkChars=400_000`，优先换行边界，不拆 UTF-16 代理对；分片名
  `name.part1of3.txt`，prompt 自动加「附件是本地文件《…》按顺序切成的 N 个切片…」。
- 预算：`chunkChars=400000` × `maxChunks=3` = 1.2M 字符（留在实测 1.59M 截断线以下）；
  超限 `FILE_TOO_LARGE`；prompt 超 `30000` 字符（textarea maxlength）→ `PROMPT_TOO_LONG`；
  非文本 `INPUT_NOT_TEXT`；读写失败 `INPUT_READ_FAILED` / `OUTPUT_WRITE_FAILED`。
- 读写路径均走 `config.resolveAllowedPath` 的 `LOCAL_CONTROL_ROOTS` 校验（不能越界）。
- 回复预算与失败重试：`maxReplyChars=500000`，超过时按 UTF-16 边界截断并记
  `truncated=true` / `replyRawChars`（原始字数）；`maxAttempts=2`，`REPLY_FAILED` / `EMPTY_REPLY`
  时 `attempt+1` 重发 `web-planner:file-prompt`（带 `attempt` / `retry:true`），用完才 `failed`。
  环境变量 `LOCALMCP_WEB_PLANNER_FILE_MAX_REPLY_CHARS` / `LOCALMCP_WEB_PLANNER_FILE_MAX_ATTEMPTS` 可覆盖。

### 11.3 扩展侧

- content script 收到 `web-planner:file-prompt`：自动点「添加文件、工具并选择模型」→
  `DataTransfer + new File` 注入 `input[type=file]` → 等「添加到输入上下文」计数增量 →
  填 composer → 发送 → `waitForFileAnswer` 读全文（优先「AI 模式回答已准备就绪」，
  否则文本稳定 1.5s）→ `web-planner:file-reply`。
- background 缓存 file prompt 供重连补发；content script 的 port `onDisconnect` 1 秒后重连
  （MV3 service worker 被回收后重新接上）。
- 顺带修复：content script 现在也会把稳定下来的非法 JSON 回传 LocalMCP，让服务端走
  `INVALID_JSON` → 校验反馈 → 自动纠正的既有闭环。

### 11.4 E2E

`scripts/web-planner-file-bridge-e2e.mjs`（`npm run e2e:web-planner:file-bridge`）：
生成 450,042 字符的 `bridge-input.txt` → 隔离 server + 真实扩展 + Google AI 模式 →
`POST /api/web-planner/file-runs`（`chunkCount=2`）→ 等 `done` →
断言 `bridge-answer.md` 含 `ZEBRA-FILE-BRIDGE-1`。
实测 `ok=true`，约 41 秒，`replyChars=19`（`ZEBRA-FILE-BRIDGE-1`），连续两次通过。

### 11.5 UI 入口（popup 与设置页）

- popup 新增「本地文件桥」区：输入文件路径 `#fileInputPath`、输出文件路径 `#fileOutputPath`、
  文件指令 `#filePrompt`、发送按钮 `#startFile`、状态 `#fileStatus`。发送走 background
  `web-planner:start-file-run` → WS `web-planner:create-file-run`，由 `web-planner:file-run-ack`
  与 `web-planner:file-state` 回显切片数与最终状态。
- 设置页 `[ 05 // WEB PLANNER ]` 新增同一组输入（`data-web-planner-file-input` /
  `-output` / `-prompt`）、`data-web-planner-file-send` 按钮与 `data-web-planner-file-state`
  最近文件任务状态行；经 `workbenchApi` 调 `POST /api/web-planner/file-runs`，
  `awaiting_reply` 期间每 2 秒 GET 列表刷新，`runtime-manager.cjs` 的 `workbenchApiRequest`
  白名单放行 `/api/web-planner/file-runs`。
- 等待网页回答的最近文件任务在 popup 与设置页显示「停止」按钮：popup `#stopFile` 经 background
  `web-planner:stop-file-run` 调 `POST /api/web-planner/file-runs/:id/stop`；设置页
  `data-web-planner-file-stop` 经 `workbenchApi` 调同一路由。停止后进入 `stopped`，可再点「重试」。
- 设置页 `[ 05 // WEB PLANNER ]` 标题栏与 popup 新增「停止全部」按钮（设置页
  `data-web-planner-file-stop-all`，popup `#stopAllFile`）：分别经 workbenchApi / background
  `web-planner:stop-all-file-runs` 调 `POST /api/web-planner/file-runs/stop-all`，返回 `stopped`
  列表并逐个广播 `file-state`（`stopped`）。popup 仅在有 `awaiting_reply` 任务时显示该按钮。
- 失败或停止的最近文件任务在 popup 与设置页显示「重试」按钮：popup `#retryFile` 经 background
  `web-planner:retry-file-run` 调 `POST /api/web-planner/file-runs/:id/retry`；设置页
  `data-web-planner-file-retry` 经 `workbenchApi` 调同一路由。`workbenchApiRequest` 按
  `^/api/web-planner/file-runs/<id>/(?:retry|stop)$` 正则放行。成功后 `attempt+1` 并重发 `web-planner:file-prompt`。
- `src/ui/copy.js` 九语同步 30 个 `wpFile*` 词条（含 `{chunks}` / `{chars}` / `{error}` / `{count}` 占位符）。

### 11.6 设置页发起的真实扩展 E2E

`scripts/web-planner-file-bridge-settings-e2e.mjs`（`npm run e2e:web-planner:file-bridge-settings`）：
真实 Electron 渲染 `localmcp-app://app/` → 左侧「设置」→「对外接入」→ `[ 05 // WEB PLANNER ]`，
由真实 `RuntimeManager`（隔离 dataDir、`allowedRoots` 指向临时 runtime 目录）提供
`workbenchApiRequest` → `POST /api/web-planner/file-runs`；设置页点「生成配对码」拿 6 位码，
真实扩展 popup 配对并打开 Google AI 模式，再在设置页填输入/输出路径与文件指令并点「发送文件」。
断言 `data-web-planner-file-state` 显示「已完成：回复 N 字」、输出文件含 `ZEBRA-FILE-BRIDGE-1`。
实测 `ok=true`，约 48 秒，`chunkCount=2`，`replyChars=55`，consoleErrors=0。

### 11.7 失败重试与超长回复截断 E2E

`npm run e2e:web-planner:file-bridge-resilience`（`web-planner-file-bridge-e2e.mjs --inject-failures 1 --max-reply-chars 16`）：
扩展 `web-planner:inject-file-failure` 测试钩子 → content script 第 1 次 turn 抛 `injected_failure`
→ 服务端自动重试 `attempt=2` → 同一提示重发 `web-planner:file-prompt`（`retry:true`）
→ 回复 19 字被截断为 16 字（`truncated=true`，`replyRawChars=19`）。
实测 `ok=true`，约 16 秒，`attempt=2`，`chunkCount=2`，`replyChars=16`。
content script 在页面打 `data-lmcp-content="1"` 就绪标记，E2E 等它出现后再注入失败。

### 11.8 重试按钮 E2E（popup 与设置页）

`npm run e2e:web-planner:file-bridge-retry`（`--inject-failures 1 --max-attempts 1 --popup-retry`）：
popup 发起文件任务 → 第 1 次失败后 `#retryFile` 出现并点击 → background `web-planner:retry-file-run`
→ `POST /api/web-planner/file-runs/:id/retry` → `attempt=2` → 完成。
`npm run e2e:web-planner:file-bridge-settings-retry`（`--settings-retry`）：设置页发起 →
`LOCALMCP_WEB_PLANNER_FILE_MAX_ATTEMPTS=1` 强制失败 → `data-web-planner-file-retry` 出现并点击 →
`workbenchApi` 走 retry 路由 → 完成。
实测 popup 重试 E2E `ok=true`，约 16 秒，`attempt=2`，`replyChars=19`；
设置页重试 E2E `ok=true`，约 23 秒，`attempt=2`，`replyChars=19`（失败态文案 `失败：injected_failure`）。

### 11.9 停止按钮 E2E（popup 与设置页）

`npm run e2e:web-planner:file-bridge-stop`（`--popup-stop`）：popup 发起文件任务 → 等待
`#stopFile` 出现并点击 → `web-planner:stop-file-run` → `POST /api/web-planner/file-runs/:id/stop`
→ 状态 `stopped` → 输出文件不生成。
`npm run e2e:web-planner:file-bridge-settings-stop`（`--settings-stop`）：设置页发起 → 等待
`data-web-planner-file-stop` 出现并点击 → `workbenchApi` 走 stop 路由 → 状态 `stopped`。
实测 popup 停止 E2E `ok=true`，约 9 秒，`attempt=1`，`status=stopped`；
设置页停止 E2E `ok=true`，约 7 秒，`attempt=1`，`status=stopped`。

### 11.10 停止全部按钮 E2E（popup 与设置页）

`npm run e2e:web-planner:file-bridge-stop-all`（`--popup-stop-all`）：popup 发起文件任务 → 等待
`#stopAllFile` 出现并点击 → `web-planner:stop-all-file-runs` → `POST /api/web-planner/file-runs/stop-all`
→ 状态 `stopped`。
`npm run e2e:web-planner:file-bridge-settings-stop-all`（`--settings-stop-all`）：设置页发起 → 等待
`data-web-planner-file-stop-all` 出现并点击 → `workbenchApi` 走 stop-all 路由 → 状态 `stopped`。
实测 popup 停止全部 E2E `ok=true`，约 8 秒，`attempt=1`，`status=stopped`；
设置页停止全部 E2E `ok=true`，约 9 秒，`attempt=1`，`status=stopped`。

## 12. Google 搜索 AI 模式 MCP 外挂（v0.3，当前主线）

### 12.1 定位与闭环

Gemini web 有原生 MCP 入口，Google 搜索页的 AI 模式没有。扩展作为「外挂」补齐这一层：

1. 用户在 Google 搜索 AI 模式页面正常输入问题并点「发送」/ 回车；
2. content script 拦截（只在 `webPlannerMcpEnabled=true` 且 WebSocket 已连接时），
   经 background 调 `GET /api/web-planner/mcp/tools` 拿到 LocalMCP 的**紧凑工具目录**；
3. 把目录 + 调用约定 + 用户问题拼成首轮提示词写入 textarea 发送；
4. 若页面回答是 `{"localmcp_call":{"name":"…","arguments":{…}}}`（也接受
   `method:"tools/call"` 的 JSON-RPC 形态），扩展调 `POST /api/web-planner/mcp/call`
   ——服务端直接走 `registry.callTool(..., WEB_PLANNER_TOOL_AUTH)`，与 `/mcp`
   共用同一套 AJV schema 校验、能力门禁与审计；
5. 把工具结果回注为下一条提示词，循环直到模型给出普通文本回答（或轮次预算耗尽）。

能力全部来自 LocalMCP 既有 29 个工具（`read_file` / `search_files` /
`list_directory` / `computer_status` …）；本桥不实现任何文件搜索或文件上下文逻辑。

### 12.2 HTTP 路由（仅回环 + `chrome-extension://` Origin）

| 路由 | 说明 |
| --- | --- |
| `GET /api/web-planner/mcp/tools?writes=1` | 紧凑目录：`{ ok, protocol:"web-planner-mcp/1", count, totalCount, readOnlyCount, toolsHash, tools:[{name,description,readOnly,params:[{name,type,required}]}] }`。默认只返回 `annotations.readOnlyHint===true` 的只读工具，`writes=1` 才含写工具 |
| `POST /api/web-planner/mcp/call` | body `{ name, arguments, allowWrites? }` → `{ ok, result:{ name, isError, text, chars, shownChars, truncated, spillPath, durationMs } }`。`write_tool_blocked` 403，`unknown_tool` 404 |
| `GET /api/web-planner/mcp/status` | `{ protocol, totalToolCount, readOnlyToolCount, maxResultChars, stats:{calls,errors,blocked,lastCall}, connections }` |

- 目录为每个工具裁到 `description <=160` 字、参数为 `name:type`（`*` 必填），
  29 个工具约 3–4k 字（完整 JSON Schema 是 15.4k）。
- `POST /api/web-planner/mcp/call` 的 body 上限放宽到 2 MiB（写工具参数需要）。
- 策略：默认只挂只读工具（实测 9/29）；popup 勾选「允许写操作工具」
  （`webPlannerMcpWrites=true`）才放开写/执行类工具，否则 403 `write_tool_blocked`。

### 12.3 输入 / 输出限制处理（第 10 节基线）

| 限制 | 处理 |
| --- | --- |
| textarea 30,000 字硬上限 | 首轮 prompt 拼目录 + 约定 + 问题，超过 30,000 字时把问题全文用 `DataTransfer + File` 作 `localmcp-question.txt` 附件，正文留 800 字摘要；还超时把工具目录也放进 `localmcp-tools.txt` 附件（附件 ≤10 个、≈1.59M 字） |
| 会话记忆约 3 条追问 | `MCP_MAX_TOOL_ROUNDS=3`（最多 3 次工具调用、4 次发送）；最后一条结果提示「直接最终回答，不要再调用工具」；每条提示词都带用户原问题摘要，不依赖长记忆 |
| 工具结果过大 | `maxResultChars=12000`：截断文本附 `[LocalMCP] 工具结果共 N 字…`；全文写 `artifactDir/web-planner-mcp/wp-mcp-*.txt` 并给出 `spillPath`，模型可 `read_file` 分段读 |
| 页面拒答 / 超时 | `waitForMcpAnswer` 识别「似乎无法针对此搜索生成回答」→ `refused`；超时 → `timeout` |
| 页面状态条 | 右下 `data-lmcp-mcp-bar` 显示工具数与轮次，`data-lmcp-mcp-stop` 停止（设置 `aborted`，不再续轮） |

### 12.4 扩展侧

- popup：`#mcpEnabled`（`chrome.storage.local.webPlannerMcpEnabled`，默认 false）、
  `#mcpWrites`（`webPlannerMcpWrites`）、`#mcpStatus`（经 background
  `web-planner:mcp-status` 显示 `已挂载 N 个只读工具（共 29 个）`）、`#mcpRefresh`。
- background：新增 `web-planner:mcp-tools` / `web-planner:mcp-call` /
  `web-planner:mcp-status` 三个消息，内部 fetch 上述回环路由；
  `webPlannerMcpWrites` 决定 `?writes=1` 与 `allowWrites`。
- content script：`chrome.storage.onChanged` 联动开关；`document` capture 阶段
  拦截「发送」按钮 click 与 textarea Enter（`isTrusted===false` 与
  `internalSendDepth>0` 的合成事件放行）；未开启或 WS 未连接时完全不拦截页面原始行为。
- 解析：`parseMcpToolCall` 扫描文本中平衡花括号 JSON 候选，接受
  `localmcp_call` / `mcp_call` / `localmcp_calls[0]` / JSON-RPC `tools/call` /
  目录内工具的裸 `{name,arguments}`，其余一律当普通回答；Windows 路径里的单反斜杠
  会先修复为合法 JSON 转义再解析。
- 设置页 `[ 05 // WEB PLANNER ]` 新增 `data-web-planner-mcp-state` 只读状态行，
  每 5 秒 GET `/api/web-planner/mcp/status`（`desktop/runtime-manager.cjs` 白名单放行）。

### 12.5 与旧能力的关系

第 1–9 节 orchestrator 与第 10–11 节文件桥仍可用（手动批量场景：文件切片上传 →
回复全文落盘），但不再作为 MCP 外挂主链路的一部分。

### 12.6 测试

- `scripts/tests/web-planner-mcp-bridge.test.js`：目录压缩、只读/写策略、
  `callTool` 归一化、截断落盘、HTTP 路由（403/404/503）。
- `scripts/tests/web-planner-content-mcp.test.js`：prompt 预算/附件、
  `localmcp_call` 解析、`runMcpTurn` 两轮闭环、轮次预算、点击拦截、
  `stopMcpTurn`。
- `scripts/web-planner-mcp-e2e.mjs`（`npm run e2e:web-planner:mcp`）：真 Tabbit Browser
  临时 profile → 加载扩展 → popup 配对 → 勾选 MCP 外挂 → 打开 Google AI 模式 →
  CDP `Input.dispatchMouseEvent` 做**真实点击** → 拦截 → 注入目录 → `read_file` 工具调用
  → 结果回注 → 回答包含 `MCP-NEEDLE-7788`。实测 `ok=true`、约 14 秒、1 轮工具调用、
  `stats.calls=1`。
