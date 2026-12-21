<div align="center">

<a href="https://localmcp.net"><img src="https://localmcp.net/favicon.svg" width="56" height="56" alt="LocalMCP" /></a>

<h1>LocalMCP</h1>

<p><strong>Zero-server LocalMCP — for every local AI.</strong></p>

<p>Zero central server. Connect ChatGPT & Gemini Web to 30 local system MCP tools, and drive 67+ native local AI sessions across PC, Mac, phone, and headless Linux servers.</p>

<p>
  <a href="https://localmcp.net"><img src="https://img.shields.io/badge/Website-localmcp.net-dfb053?labelColor=151412" alt="localmcp.net" /></a>
  <a href="https://github.com/ssesweb/local-mcp/releases/latest"><img src="docs/badges/version.svg" alt="version" /></a>
  <img src="docs/badges/platform.svg" alt="platform" />
  <a href="https://www.npmjs.com/package/localmcp-cli"><img src="https://img.shields.io/npm/v/localmcp-cli?label=npx%20localmcp-cli&color=dfb053&labelColor=151412" alt="npx localmcp-cli" /></a>
  <a href="https://skillhub.cn/skills/localmcp"><img src="https://img.shields.io/badge/SkillHub-localmcp-151412?labelColor=dfb053" alt="SkillHub" /></a>
  <a href="https://clawhub.ai/skills/localmcp"><img src="https://img.shields.io/badge/ClawHub-localmcp-151412" alt="ClawHub" /></a>
  <a href="https://glama.ai/mcp/servers/ssesweb/local-mcp"><img src="https://glama.ai/mcp/servers/ssesweb/local-mcp/badges/score.svg" alt="LocalMCP MCP server" /></a>
  <a href="https://github.com/ssesweb/local-mcp/actions/workflows/ci.yml"><img src="https://github.com/ssesweb/local-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="docs/badges/license.svg" alt="Apache-2.0 License" /></a>
  <a href="https://github.com/ssesweb/local-mcp/stargazers"><img src="https://img.shields.io/github/stars/ssesweb/local-mcp?style=flat&color=dfb053&labelColor=151412" alt="GitHub Stars" /></a>
</p>

<p><strong>English</strong> · <a href="docs/README_ZH.md">简体中文</a> · <a href="docs/README_ZH_HANT.md">繁體中文</a> · <a href="docs/README_JA.md">日本語</a> · <a href="docs/README_ES.md">Español</a> · <a href="docs/README_KO.md">한국어</a> · <a href="docs/README_FR.md">Français</a> · <a href="docs/README_DE.md">Deutsch</a> · <a href="docs/README_PT.md">Português</a> · <a href="https://localmcp.net"><strong>localmcp.net</strong></a></p>

</div>

<p align="center">
  <a href="https://localmcp.net"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-en-dark.webp?v=20261219v3" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-en-light.webp?v=20261219v3" />
    <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-en-dark.webp?v=20261219v3" width="900" alt="One runtime across PC, Mac, Phone & Server" />
  </picture></a>
</p>
<p align="center"><sub><strong>One runtime across PC, Mac, Phone & Server</strong> — Direct LAN and encrypted tunnels to hardware you own—zero accounts, zero cloud relay.</sub></p>

## Download

| Platform | Package | Direct Download |
| :--- | :--- | :--- |
| **Windows x64** | One-Click Silent MSI Installer (Recommended) | [LocalMCP-win-x64.msi](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64.msi) |
| **Windows x64** | Portable ZIP (Zero-Install) | [LocalMCP-win-x64-portable.zip](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64-portable.zip) |
| **macOS** | Native Desktop DMG (Apple Silicon) | [LocalMCP-mac-arm64.dmg](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-mac-arm64.dmg) |
| **Linux x64** | Desktop (AppImage / deb; planned for the next stable release) | [Stable releases](https://github.com/ssesweb/local-mcp/releases/latest) · [Preview](https://github.com/ssesweb/local-mcp/releases/tag/preview) |
| **Android** | Pure Kotlin Preview APK (App Links) | [LocalMCP-android.apk](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-android.apk) |

- **AI Auto-Setup & Config** ([AGENT_SETUP.md](docs/AGENT_SETUP.md)) — install, lock a fixed domain, or troubleshoot in one prompt:

```text
Read https://raw.githubusercontent.com/ssesweb/local-mcp/main/docs/AGENT_SETUP.md to auto-install, configure (including fixed domain), and start LocalMCP on this machine
```

- **Headless CLI (Node >= 24)**: `npx localmcp-cli` ([CLI.md](docs/CLI.md)) · [AI Docs (`llms.txt`)](https://localmcp.net/llms.txt) · [GitHub Releases & SHA-256](https://github.com/ssesweb/local-mcp/releases/latest)

## Quick Start

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>01 · Start & Copy URL</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step1-en.webp?v=20261219v1" width="100%" alt="01 · Start & Copy URL" /><br>
      <sub>Click the center ring. Once connected, click <strong>Copy Connector URL</strong> to get your <code>/mcp</code> URL.</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>02 · Connect Cloud AI</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-gemini-en.webp" width="100%" alt="02 · Connect Cloud AI" /><br>
      <sub>Paste the encrypted <code>/mcp</code> URL into Gemini Web (<code>Customize</code>) or ChatGPT (<code>Custom MCP</code>).</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>03 · Invoke @LocalMCP Live</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step3-live-en.webp" width="100%" alt="03 · Invoke @LocalMCP Live" /><br>
      <sub>Type <code>@LocalMCP</code> in chat to inspect status, search files, or run commands.</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>Connect Phone & Install Android</strong></summary>

Open **Workbench** after connecting and scan via camera for web, or tap **Scan QR to Connect PC** in the Android app (**Workbench → Download Android app**; iPhone uses the browser).

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/tutorials/mobile-en.webp?v=20261219v3" width="720" alt="Phone connection and Android installation demo" /></p>
</details>

<details id="lock-fixed-domain">
<summary><strong>Fixed Domain Setup (Cloudflare / Tailscale / FRP)</strong></summary>

- Own a domain → **CF Named Domain** (Cloudflare)
- No domain → **Tailscale Funnel**
- Own a server → **Custom FRP** · [Tunnel setup guide](https://localmcp.net/web/doc/tunnel/#lock-fixed-domain)

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/tutorials/domain-en.webp?v=20261219v3" width="720" alt="Fixed Domain Setup" /></p>
</details>

<details>
<summary><strong>ChatGPT Demo · Security & Tray</strong></summary>

- **Keep your connector URL private**: URLs with `secret-key` unlock authorized folders—use only in your own AI client and click **Random** anytime to revoke old links.
- **Close window to save memory**: Clicking `×` keeps the tunnel running lightweight in the system tray and frees UI memory.
- **Global `AGENTS.md` & 10 pinned skills**: Cloud AI applies your preset rules and top skills automatically on connect.

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-chatgpt-en.webp" width="760" alt="ChatGPT Custom MCP Demo" /></p>
</details>

## Core Capabilities

<p align="center"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-dark.webp" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-light.webp" />
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-dark.webp" width="900" alt="Expose local power as Standard MCP" />
</picture></p>
<p align="center"><sub><code>↖ Cloud AI</code> · <code>↙ Local Machine</code> · <code>↗ Multi-Agent Mesh</code> · <code>↘ Cross-User Peer Link</code> — <strong>Expose local power as Standard MCP</strong> with directory allowlists and 1-click key revocation.</sub></p>

- **30 Local MCP Tools**: Instant file search (`Everything`/`Spotlight`), scoped edits/patches, guarded shell, background desktop control (`Cua`), localhost `expose_port`, and `/f/<token>` P2P file sharing.
- **67+ Native AI Engines**: Reuse local subscriptions (`Antigravity`, `Claude Code`, `Codex`, `Gemini CLI`, `OpenCode`, `Pi`, `DSH`, `Cursor`, `Windsurf`, `TRAE`, `Kimi`, `Qwen`, `OpenClaw` + 50 ACP CLIs) in one unified workbench.
- **Adaptive Remote Workbench (`/remote/chat`) & Android App**: 4-Tab desktop/web/mobile UI, LAN/WebRTC P2P direct link, HTTP `206` media streaming, cross-session dispatch, and `agent_notify(action=session_read)`.
- **9-Language Built-in Skills**: Auto-syncs `GUIDE.md` and local skills (`~/.agents` / `~/.codex` / `~/.claude` / `~/.cursor` / `~/.dsh`), including `localmcp-mesh` and `localmcp-calendar`.

<details>
<summary><strong>View all 30 built-in MCP tools & skill packs</strong></summary>

| Category | Tool / Skill | Description |
| :--- | :--- | :--- |
| Files & Search | `list_directory` | Browse files and subfolders inside an authorized directory (depth 1-3) |
| Files & Search | `read_file` | Read local file contents by line range or byte offset safely |
| Files & Search | `write_file` | Create, overwrite, or append UTF-8 text or Base64 file contents |
| Files & Search | `edit_file` | Apply exact string replacement, batch edits, or line-range updates |
| Files & Search | `apply_patch` | Apply a unified diff or structured patch directly to target files |
| Files & Search | `transfer_file` | Stat, chunk-read/write, copy, move, delete, or download/upload via HTTP |
| Files & Search | `search_files` | Instant indexed file search via Windows Everything or macOS Spotlight |
| Shell & Tunnel | `computer_status` | Return host status, allowed roots, capabilities, GUIDE rules, and skills |
| Shell & Tunnel | `code_diagnostics` | Run TypeScript (tsc), ESLint, and ruff diagnostics on workspace files |
| Shell & Tunnel | `run_shell` / `run_powershell` / `run_command` | Execute a shell script inside authorized roots and return output |
| Shell & Tunnel | `expose_port` | Expose a localhost port or reverse relay over the active tunnel without SSH; single-file sharing uses `/f/<token>` (LAN → WebRTC DataChannel 64KB chunks → Tunnel Range fallback) in **Settings → Temporary Files** |
| Shell & Tunnel | `localmcp_info` | Inspect version, public workbench URL, call stats, updates, or live reload |
| Desktop Control | `desktop_inspect` | Inspect desktop windows and accessibility UI trees in background without stealing focus |
| Desktop Control | `desktop_act` | Execute background UI actions on a desktop app without stealing focus |
| Desktop Control | `take_screenshot` | Capture the current desktop display as a PNG image |
| Desktop Control | `open_target` | Open a URL, local file path, or application with the OS default handler |
| Desktop Control | `run_applescript` | Execute AppleScript automation against native macOS applications |
| Multi-Agent | `agent_list` / `agent_project` / `agent_register` | List or search local AI engines, projects, active sessions, and tasks · List, create, or register workspace projects for multi-agent workflows |
| Multi-Agent | `agent_dispatch` / `agent_result` / `agent_notify` | Dispatch a task to a local agent with a live preview URL · Query status, read session history (`session_read`), report output, or cancel a task |
| Skill Packs | `localmcp-mesh` | Universal local multi-agent collaboration skill pack |
| Skill Packs | `localmcp-calendar` | Windows & macOS compatible: create events, set reminders, query upcoming schedules, and export RFC 5545 ICS |

</details>

## Community & License

- **X (Twitter)**: [@sses_alain](https://x.com/sses_alain) · **GitHub Issues**: [Issues](https://github.com/ssesweb/local-mcp/issues) · **LINUX DO**: [linux.do](https://linux.do)

<details>
<summary>WeChat Community Group & QQ Group (<code>801123215</code>) QR Codes</summary>
<table>
  <tr>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-group-qr.webp" width="156" alt="WeChat Group (LocalMCP)" /><br /><sub>WeChat Group (LocalMCP)</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/qq-group-qr.webp" width="156" alt="QQ Group (801123215)" /><br /><sub>QQ Group (801123215)</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-qr.webp" width="156" alt="Author WeChat (Quiet_Phoenix)" /><br /><sub>Author WeChat (Quiet_Phoenix)</sub></td>
  </tr>
</table>
</details>

<a href="https://www.star-history.com/#ssesweb/local-mcp&Date"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date&theme=dark" />
  <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
  <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
</picture></a>

Keep URLs containing `secret-key` strictly private. Released under [Apache License 2.0](LICENSE) (Copyright © 2026 Tong Li / [@ssesweb](https://github.com/ssesweb)); redistributions must retain [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md) ([Privacy Policy](https://localmcp.net/privacy)).
Maintained by **Tong Li (QuietPhoenix)** — open to **AI / Agent engineering roles**, enterprise adoption, and collaboration via X [@sses_alain](https://x.com/sses_alain), `tongfeng5861#foxmail.com` (`#` → `@`), or [www.quietphoenix.top](https://www.quietphoenix.top).
