<div align="center">

<a href="https://localmcp.net/zh-hant/"><img src="https://localmcp.net/favicon.svg" width="56" height="56" alt="LocalMCP" /></a>

<h1>LocalMCP</h1>

<p><strong>零中心伺服器 LocalMCP — 全端直連本機 AI 與工具。</strong></p>

<p>零官方帳號、零收費牆、零後台遙測。讓 ChatGPT / Gemini 網頁端一鍵直連本機 30 項系統級 MCP 工具，在 PC、Mac、手機與無頭伺服器上統一掌控 67+ 原版 AI 引擎。</p>

<p>
  <a href="https://localmcp.net/zh-hant/"><img src="https://img.shields.io/badge/Website-localmcp.net-dfb053?labelColor=151412" alt="localmcp.net" /></a>
  <a href="https://github.com/ssesweb/local-mcp/releases/latest"><img src="badges/version.svg" alt="version" /></a>
  <img src="badges/platform.svg" alt="platform" />
  <a href="https://www.npmjs.com/package/localmcp-cli"><img src="https://img.shields.io/npm/v/localmcp-cli?label=npx%20localmcp-cli&color=dfb053&labelColor=151412" alt="npx localmcp-cli" /></a>
  <a href="https://skillhub.cn/skills/localmcp"><img src="https://img.shields.io/badge/SkillHub-localmcp-151412?labelColor=dfb053" alt="SkillHub" /></a>
  <a href="https://clawhub.ai/skills/localmcp"><img src="https://img.shields.io/badge/ClawHub-localmcp-151412" alt="ClawHub" /></a>
  <a href="https://glama.ai/mcp/servers/ssesweb/local-mcp"><img src="https://glama.ai/mcp/servers/ssesweb/local-mcp/badges/score.svg" alt="LocalMCP MCP server" /></a>
  <a href="https://github.com/ssesweb/local-mcp/actions/workflows/ci.yml"><img src="https://github.com/ssesweb/local-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="../LICENSE"><img src="badges/license.svg" alt="Apache-2.0 License" /></a>
  <a href="https://github.com/ssesweb/local-mcp/stargazers"><img src="https://img.shields.io/github/stars/ssesweb/local-mcp?style=flat&color=dfb053&labelColor=151412" alt="GitHub Stars" /></a>
</p>

<p><a href="../README.md">English</a> · <a href="README_ZH.md">简体中文</a> · <strong>繁體中文</strong> · <a href="README_JA.md">日本語</a> · <a href="README_ES.md">Español</a> · <a href="README_KO.md">한국어</a> · <a href="README_FR.md">Français</a> · <a href="README_DE.md">Deutsch</a> · <a href="README_PT.md">Português</a> · <a href="https://localmcp.net/zh-hant/"><strong>localmcp.net</strong></a></p>

</div>

<p align="center">
  <a href="https://localmcp.net/zh-hant/"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-zh-hant-dark.webp?v=20261219v3" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-zh-hant-light.webp?v=20261219v3" />
    <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-zh-hant-dark.webp?v=20261219v3" width="900" alt="一套底座貫穿 PC · Mac · 手機 · 伺服器" />
  </picture></a>
</p>
<p align="center"><sub><strong>一套底座貫穿 PC · Mac · 手機 · 伺服器</strong> — 區域網路與加密通道直連自有硬體，零帳號、零雲端中轉留存。</sub></p>

## 下載與安裝

| 平台 | 形態 | 直接下載（始終最新） |
| :--- | :--- | :--- |
| **Windows x64** | Windows 安裝版（MSI 靜默安裝與系統匣常駐，推薦） | [LocalMCP-win-x64.msi](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64.msi) |
| **Windows x64** | Windows 可攜版（ZIP 解壓即用） | [LocalMCP-win-x64-portable.zip](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64-portable.zip) |
| **macOS** | macOS 原生桌面版（Apple Silicon DMG） | [LocalMCP-mac-arm64.dmg](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-mac-arm64.dmg) |
| **Linux x64** | 桌面版（AppImage / deb，計劃下個正式版提供） | [正式版](https://github.com/ssesweb/local-mcp/releases/latest) · [預覽版](https://github.com/ssesweb/local-mcp/releases/tag/preview) |
| **Android** | Android 原生用戶端預覽版（純 Kotlin APK） | [LocalMCP-android.apk](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-android.apk) |

- **AI 一鍵安裝與設定**（[AGENT_SETUP.md](AGENT_SETUP.md)）— 一句話自動安裝、鎖定固定網址或排查問題：

```text
閱讀 https://raw.githubusercontent.com/ssesweb/local-mcp/main/docs/AGENT_SETUP.md ，為目前裝置自動安裝、設定（含固定網址）並啟動 LocalMCP
```

- **命令列與無頭伺服器（Node >= 24）**：`npx localmcp-cli`（[CLI_ZH.md](CLI_ZH.md)）· [AI 文件（`llms.txt`）](https://localmcp.net/llms.txt) · [GitHub Releases & SHA-256](https://github.com/ssesweb/local-mcp/releases/latest)

## 三步快速接入

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>01 · 啟動並複製位址</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step1-zh-hant.webp?v=20261219v1" width="100%" alt="01 · 啟動並複製位址" /><br>
      <sub>點中央圓環。連線後點「複製連線網址」，複製 <code>/mcp</code> 網址。</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>02 · 接入雲端 AI</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-gemini-zh.webp" width="100%" alt="02 · 接入雲端 AI" /><br>
      <sub>於 Gemini 網頁版（<code>自訂</code>）或 ChatGPT（<code>新增自訂 MCP</code>）貼上位址即可完成綁定。</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>03 · 對話中即時操控</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step3-live-zh.webp" width="100%" alt="03 · 對話中即時操控" /><br>
      <sub>在對話框輸入 <code>@LocalMCP</code> 即可讀取本機狀態、毫秒搜檔、改程式碼或執行指令。</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>手機連線與 Android 安裝</strong></summary>

電腦連線後開啟**工作台**，用手機相機掃區域網路或公網 QR Code 開啟網頁版，或在 Android 用戶端點**掃碼連線電腦**（**工作台 → 下載 Android 用戶端**；iPhone 直接使用瀏覽器）。

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/tutorials/mobile-zh-hant.webp?v=20261219v3" width="720" alt="手機連線與 Android 安裝示範" /></p>
</details>

<details id="lock-fixed-domain">
<summary><strong>固定網址（Cloudflare / Tailscale / FRP）</strong></summary>

- 已有網域 → **CF 帳號授權**（Cloudflare）
- 沒有網域 → **Tailscale Funnel**
- 自有伺服器 → **自訂 FRP** · [查看通道設定](https://localmcp.net/web/doc/tunnel/#lock-fixed-domain)

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/tutorials/domain-zh-hant.webp?v=20261219v3" width="720" alt="如何選擇固定網址" /></p>
</details>

<details>
<summary><strong>ChatGPT 接入示範 · 安全與系統匣</strong></summary>

- **連線位址只給自己用**：含 `secret-key` 的位址等同授權目錄鑰匙，切勿外傳；點擊「隨機」換新金鑰即可讓舊連結立即作廢。
- **關視窗不斷線、更省記憶體**：連上後點擊右上角 `×` 僅收進系統匣輕量常駐，自動釋放前端介面記憶體。
- **全域 `AGENTS.md` 與 10 個置頂技能**：雲端 AI 每次連線自動優先套用預設規則與常用技能。

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-chatgpt-zh.webp" width="760" alt="ChatGPT Custom MCP Demo" /></p>
</details>

## 核心能力

<p align="center"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-dark.webp" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-light.webp" />
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-dark.webp" width="900" alt="把本機能力封裝為標準對外 MCP" />
</picture></p>
<p align="center"><sub><code>↖ 雲端 AI</code> · <code>↙ 本機工作站</code> · <code>↗ 多代理協同</code> · <code>↘ 跨用戶互聯</code> — <strong>把本機能力封裝為標準對外 MCP</strong>，受目錄白名單與金鑰一鍵作廢保護。</sub></p>

- **30 項本機 MCP 工具**：`Everything`/`Spotlight` 毫秒搜檔、白名單內讀寫與多檔修補、受控終端機、Cua 無焦點桌面操控、免 SSH `expose_port` 連接埠透出與 `/f/<token>` 點對點檔案直傳。
- **67+ 原版 AI 引擎**：複用本機既有訂閱（`Antigravity`、`Claude Code`、`Codex`、`Gemini CLI`、`OpenCode`、`Pi`、`DSH`、`Cursor`、`Windsurf`、`TRAE`、`Kimi`、`Qwen`、`OpenClaw` + 50 款 ACP CLI），在同一個工作台統一納管。
- **五檔自適應遠端工作台（`/remote/chat`）與 Android 用戶端**：三端統一 4-Tab 極簡互動、LAN/WebRTC 點對點直連、HTTP `206` 影音串流、跨對話派工與 `agent_notify(action=session_read)` 歷史讀取。
- **9 語內建技能同步**：自動同步 `GUIDE.md` 與本機技能（`~/.agents` / `~/.codex` / `~/.claude` / `~/.cursor` / `~/.dsh`），內建 `localmcp-mesh` 與 `localmcp-calendar`。

<details>
<summary><strong>查看全部 30 項內建 MCP 工具與技能清單</strong></summary>

| 類別 | 工具 / 技能 | 說明 |
| :--- | :--- | :--- |
| 檔案與檢索 | `list_directory` | 依 1 到 3 層深度列出指定目錄中的檔案與子資料夾 |
| 檔案與檢索 | `read_file` | 依行號區間或位元組偏移讀取本機檔案內容，避免一次載入超大檔案 |
| 檔案與檢索 | `write_file` | 建立、覆寫或附加寫入 UTF-8 文字或 Base64 二進位檔案 |
| 檔案與檢索 | `edit_file` | 對指定 UTF-8 檔案執行精確文字取代、批次修改或依行段取代 |
| 檔案與檢索 | `apply_patch` | 將統一 Diff 或結構化修補程式直接套用到目標檔案 |
| 檔案與檢索 | `transfer_file` | 查看檔案屬性、分塊讀寫、複製移動、永久刪除或透過 HTTP 下載上傳 |
| 檔案與檢索 | `search_files` | 呼叫 Windows Everything 或 macOS Spotlight 毫秒級檢索本機檔案路徑 |
| 終端機與連接埠 | `computer_status` | 查看主機系統資訊、已授權根目錄、權限能力、引導規則與技能清單 |
| 終端機與連接埠 | `code_diagnostics` | 執行 TypeScript (tsc)、ESLint 或 Ruff 靜態檢查並回傳錯誤 |
| 終端機與連接埠 | `run_shell` / `run_powershell` / `run_command` | 在已授權工作區內執行 Shell 指令碼並回傳結束碼與輸出 |
| 終端機與連接埠 | `expose_port` | 複用現有公網通道免 SSH 透出本機 localhost 埠或反向代理；單檔暫存分享使用 `/f/<token>`（優先 LAN 直連 → 現有 WebRTC DataChannel 64KB 分片 → 通道 HTTP Range 回退），於 **設定 → 暫存檔案** 管理 TTL 與撤銷 |
| 終端機與連接埠 | `localmcp_info` | 查看版本、公網入口與工作台網址、呼叫統計、更新狀態或原地熱重載 |
| 無焦點操控 | `desktop_inspect` | 在背景無焦點讀取桌面應用視窗清單與無障礙 UI 控制項樹 |
| 無焦點操控 | `desktop_act` | 在背景不搶占滑鼠鍵盤焦點的前提下操作桌面應用控制項 |
| 無焦點操控 | `take_screenshot` | 擷取目前桌面或指定顯示器的 PNG 螢幕畫面 |
| 無焦點操控 | `open_target` | 使用本機預設程式開啟網頁連結、本機路徑或應用程式 |
| 無焦點操控 | `run_applescript` | 在 macOS 上執行 AppleScript 自動化腳本控制本機應用 |
| 多代理協同 | `agent_list` / `agent_project` / `agent_register` | 列出或全文檢索本機已發現的 AI 引擎、專案、工作階段與任務 · 列出、新建或註冊供多代理協同使用的工作區專案 |
| 多代理協同 | `agent_dispatch` / `agent_result` / `agent_notify` | 將子任務派發給本機指定 AI 引擎並回傳即時預覽連結 · 查詢任務狀態、讀取工作階段歷史（`session_read`）、回傳結果或取消任務 |
| 內建技能包 | `localmcp-mesh` | 多代理跨工作階段協同技能包 |
| 內建技能包 | `localmcp-calendar` | 相容 Windows 與 macOS：寫入行事曆提醒、查詢近期安排、產生標準 ICS 行事曆項目 |

</details>

## 社群與授權

- **X (Twitter)**: [@sses_alain](https://x.com/sses_alain) · **GitHub Issues**: [Issues](https://github.com/ssesweb/local-mcp/issues) · **LINUX DO**: [linux.do](https://linux.do)

<details>
<summary>微信交流群 · QQ 交流群（<code>801123215</code>）· 作者微信 QR Code</summary>
<table>
  <tr>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-group-qr.webp" width="156" alt="微信交流群（LocalMCP）" /><br /><sub>微信交流群（LocalMCP）</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/qq-group-qr.webp" width="156" alt="QQ 交流群（801123215）" /><br /><sub>QQ 交流群（801123215）</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-qr.webp" width="156" alt="作者微信（Quiet_Phoenix）" /><br /><sub>作者微信（Quiet_Phoenix）</sub></td>
  </tr>
</table>
</details>

<a href="https://www.star-history.com/#ssesweb/local-mcp&Date"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date&theme=dark" />
  <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
  <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
</picture></a>

含 `secret-key` 的連線位址僅限本人可信用戶端使用。本專案採用 [Apache License 2.0](../LICENSE) 開源（Copyright © 2026 Tong Li / [@ssesweb](https://github.com/ssesweb)），散佈或衍生作品均須保留 [NOTICE](../NOTICE) 與 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)（[隱私政策](https://localmcp.net/privacy)）。
由 **Tong Li（QuietPhoenix）** 獨立設計與維護 — 歡迎技術交流、企業合作與 **AI / Agent 工程方向全職團隊機會**，聯絡 X [@sses_alain](https://x.com/sses_alain)、微信 `Quiet_Phoenix`（備註 `LocalMCP`）、信箱 `tongfeng5861#foxmail.com`（`#` → `@`）或 [www.quietphoenix.top](https://www.quietphoenix.top)。
