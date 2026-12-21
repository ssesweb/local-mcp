<div align="center">

<a href="https://localmcp.net/ja/"><img src="https://localmcp.net/favicon.svg" width="56" height="56" alt="LocalMCP" /></a>

<h1>LocalMCP</h1>

<p><strong>ゼロ中央サーバー LocalMCP — 全端末からローカル AI へ。</strong></p>

<p>公式アカウント不要・台数制限なし・テレメトリゼロ。ChatGPT / Gemini Web から 30 種のローカルシステム MCP へ直結し、PC・Mac・スマホ・Linux で 67+ 純正 AI を一元操作。</p>

<p>
  <a href="https://localmcp.net/ja/"><img src="https://img.shields.io/badge/Website-localmcp.net-dfb053?labelColor=151412" alt="localmcp.net" /></a>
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

<p><a href="../README.md">English</a> · <a href="README_ZH.md">简体中文</a> · <a href="README_ZH_HANT.md">繁體中文</a> · <strong>日本語</strong> · <a href="README_ES.md">Español</a> · <a href="README_KO.md">한국어</a> · <a href="README_FR.md">Français</a> · <a href="README_DE.md">Deutsch</a> · <a href="README_PT.md">Português</a> · <a href="https://localmcp.net/ja/"><strong>localmcp.net</strong></a></p>

</div>

<p align="center">
  <a href="https://localmcp.net/ja/"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-ja-dark.webp?v=20261219v3" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-ja-light.webp?v=20261219v3" />
    <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-ja-dark.webp?v=20261219v3" width="900" alt="1つの基盤で繋がる PC・Mac・スマホ・サーバー" />
  </picture></a>
</p>
<p align="center"><sub><strong>1つの基盤で繋がる PC・Mac・スマホ・サーバー</strong> — LAN と暗号化トンネルで手元の端末へ直結。アカウント不要・中継ゼロ。</sub></p>

## ダウンロード

| OS | 種類 | 直接ダウンロード（常に最新版） |
| :--- | :--- | :--- |
| **Windows x64** | Windows インストーラー版（MSI サイレント更新対応・推奨） | [LocalMCP-win-x64.msi](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64.msi) |
| **Windows x64** | Windows ポータブル版（ZIP 解凍してすぐ起動） | [LocalMCP-win-x64-portable.zip](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64-portable.zip) |
| **macOS** | macOS ネイティブ版（Apple Silicon DMG） | [LocalMCP-mac-arm64.dmg](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-mac-arm64.dmg) |
| **Linux x64** | デスクトップ版（AppImage / deb、次の安定版で提供予定） | [安定版](https://github.com/ssesweb/local-mcp/releases/latest) · [プレビュー](https://github.com/ssesweb/local-mcp/releases/tag/preview) |
| **Android** | Android ネイティブアプリ Preview（純 Kotlin APK） | [LocalMCP-android.apk](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-android.apk) |

- **AI 自動セットアップ＆設定**（[AGENT_SETUP.md](AGENT_SETUP.md)）— 1 プロンプトで導入・固定 URL 設定・トラブルシュート：

```text
https://raw.githubusercontent.com/ssesweb/local-mcp/main/docs/AGENT_SETUP.md を読み込み、この端末に LocalMCP を自動導入・設定（固定 URL 含む）して起動してください
```

- **CLI・ヘッドレスサーバー（Node >= 24）**：`npx localmcp-cli`（[CLI_JA.md](CLI_JA.md)）· [AI ドキュメント（`llms.txt`）](https://localmcp.net/llms.txt) · [GitHub Releases & SHA-256](https://github.com/ssesweb/local-mcp/releases/latest)

## 3ステップ導入ガイド

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>01 · 起動して URL をコピー</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step1-ja.webp?v=20261219v1" width="100%" alt="01 · 起動して URL をコピー" /><br>
      <sub>中央のリングを押し、接続後に「接続URLをコピー」で <code>/mcp</code> URL をコピーします。</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>02 · クラウド AI に連携</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-gemini-ja.webp" width="100%" alt="02 · クラウド AI に連携" /><br>
      <sub>Gemini Web（<code>カスタマイズ</code>）または ChatGPT（<code>カスタム MCP</code>）に URL を貼り付けて連携します。</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>03 · チャットから即時操作</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step3-live-ja.webp" width="100%" alt="03 · チャットから即時操作" /><br>
      <sub>チャット欄で <code>@LocalMCP</code> を呼び出し、状態確認・高速ファイル検索・コマンド実行を行います。</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>スマホ接続と Android アプリのインストール</strong></summary>

接続後に**ワークベンチ**を開き、カメラで読み取ってウェブ版を開くか、Android アプリで**QRコードで PC に接続**をタップします（**ワークベンチ → Android アプリを入手**。iPhone はブラウザを使用）。

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/tutorials/mobile-ja.webp?v=20261219v3" width="720" alt="スマホ接続と Android アプリのインストール手順" /></p>
</details>

<details id="lock-fixed-domain">
<summary><strong>固定 URL 設定（Cloudflare / Tailscale / FRP）</strong></summary>

- ドメインあり → **CF 固定ドメイン**（Cloudflare）
- ドメインなし → **Tailscale Funnel**
- 自前サーバー → **カスタム FRP** · [トンネルの設定方法](https://localmcp.net/web/doc/tunnel/#lock-fixed-domain)

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/tutorials/domain-ja.webp?v=20261219v3" width="720" alt="固定 URL の選び方" /></p>
</details>

<details>
<summary><strong>ChatGPT 連携デモ · 安全性とトレイ常駐</strong></summary>

- **接続 URL は自分専用に保管**：`secret-key` を含む URL は許可フォルダへの鍵と同等です。第三者へ共有せず、「ランダム」で即座に無効化できます。
- **ウィンドウを閉じて省メモリ常駐**：右上の `×` を閉じても切断されず、UI メモリを解放してシステムトレイで軽量動作します。
- **グローバル `AGENTS.md` と 10 個のピン留めスキル**：接続時にクラウド AI へ優先共有されます。

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-chatgpt-ja.webp" width="760" alt="ChatGPT Custom MCP Demo" /></p>
</details>

## 主な機能

<p align="center"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-dark.webp" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-light.webp" />
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-dark.webp" width="900" alt="ローカル機能をそのまま標準外部 MCP へ" />
</picture></p>
<p align="center"><sub><code>↖ クラウド AI</code> · <code>↙ ローカル端末</code> · <code>↗ マルチエージェント協調</code> · <code>↘ ユーザー間相互接続</code> — <strong>ローカル機能を標準外部 MCP へ</strong>。許可フォルダ制限と鍵の即時無効化に対応。</sub></p>

- **30 種のローカル MCP ツール**：`Everything`/`Spotlight` ミリ秒検索、許可範囲内の編集・パッチ、制御付き端末、Cua 背景デスクトップ操作、SSH 不要 `expose_port` 公開＆ `/f/<token>` P2P ファイル共有。
- **67+ 純正 AI エンジン**：手元のサブスク（`Antigravity`、`Claude Code`、`Codex`、`Gemini CLI`、`OpenCode`、`Pi`、`DSH`、`Cursor`、`Windsurf`、`TRAE`、`Kimi`、`Qwen`、`OpenClaw` + 50 種の ACP CLI）を 1 画面で統合管理。
- **レスポンシブ リモートワークベンチ（`/remote/chat`）＆ Android アプリ**：統一 4 タブ UI、LAN/WebRTC P2P 直結、HTTP `206` メディア配信、セッション間委任、および `agent_notify(action=session_read)` 履歴取得。
- **9 言語内蔵スキル同期**：`GUIDE.md` とローカルスキル（`~/.agents` / `~/.codex` / `~/.claude` / `~/.cursor` / `~/.dsh`）を自動同期し、`localmcp-mesh` と `localmcp-calendar` を標準搭載。

<details>
<summary><strong>全 30 種の内蔵 MCP ツール・スキル一覧を見る</strong></summary>

| カテゴリ | ツール / スキル | 説明 |
| :--- | :--- | :--- |
| ファイル・検索 | `list_directory` | 許可フォルダ内のファイルとサブフォルダを深さ 1〜3 階層で一覧表示 |
| ファイル・検索 | `read_file` | 行範囲またはバイト位置を指定してローカルファイルを読み取り |
| ファイル・検索 | `write_file` | UTF-8 テキストまたは Base64 ファイルを新規作成・上書き・追記 |
| ファイル・検索 | `edit_file` | UTF-8 ファイルに対して文字列置換・一括編集・行範囲置換を実行 |
| ファイル・検索 | `apply_patch` | 統一 Diff または構造化パッチを対象ファイルへ直接適用 |
| ファイル・検索 | `transfer_file` | 属性取得・分割 I/O・コピー/移動・削除・HTTP 経由の送受信を実行 |
| ファイル・検索 | `search_files` | Windows Everything や macOS Spotlight でローカルファイルを高速検索 |
| シェル・中継 | `computer_status` | ホスト状態・許可ルート・権限・GUIDE ルール・スキル一覧を取得 |
| シェル・中継 | `code_diagnostics` | TypeScript (tsc)・ESLint・Ruff の静的解析を実行してエラーを報告 |
| シェル・中継 | `run_shell` / `run_powershell` / `run_command` | 許可ワークスペース内でシェルスクリプトを実行し結果を取得 |
| シェル・中継 | `expose_port` | 既存トンネルを再利用し SSH 不要で localhost ポートを公開・中継；単一ファイル共有は `/f/<token>`（LAN 直結 → WebRTC DataChannel 64KB 分割 → トンネル HTTP Range 回退）で **設定 → 一時ファイル** から管理 |
| シェル・中継 | `localmcp_info` | バージョン・公開 URL・呼び出し統計・更新状態の確認や無停止リロード |
| 背景デスクトップ操作 | `desktop_inspect` | フォーカスを奪わずバックグラウンドでウィンドウと UI ツリーを解析 |
| 背景デスクトップ操作 | `desktop_act` | フォーカスを奪わずにデスクトップアプリの UI 操作を実行 |
| 背景デスクトップ操作 | `take_screenshot` | 現在のデスクトップ画面を PNG 画像としてキャプチャ |
| 背景デスクトップ操作 | `open_target` | URL・ローカルパス・アプリを OS の既定ハンドラで開く |
| 背景デスクトップ操作 | `run_applescript` | macOS 上で AppleScript を実行しネイティブアプリを自動操作 |
| マルチエージェント | `agent_list` / `agent_project` / `agent_register` | ローカル AI エンジン・プロジェクト・セッション・タスクを一覧検索 · マルチエージェント連携用のワークスペースプロジェクトを作成・登録 |
| マルチエージェント | `agent_dispatch` / `agent_result` / `agent_notify` | 指定エージェントへタスクを委任しライブ確認リンクを返却 · 進捗取得、セッション履歴読取（`session_read`）、結果回収、またはキャンセルを実行 |
| スキルパック | `localmcp-mesh` | マルチエージェント協調スキルパック |
| スキルパック | `localmcp-calendar` | Windows・macOS 対応：カレンダーへの予定追加、リマインダー設定、直近の予定確認（ICS 標準対応） |

</details>

## コミュニティとライセンス

- **X (Twitter)**: [@sses_alain](https://x.com/sses_alain) · **GitHub Issues**: [Issues](https://github.com/ssesweb/local-mcp/issues) · **LINUX DO**: [linux.do](https://linux.do)

<details>
<summary>WeChat グループ · QQ グループ（<code>801123215</code>）· 開発者 WeChat QR コード</summary>
<table>
  <tr>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-group-qr.webp" width="156" alt="WeChat グループ (LocalMCP)" /><br /><sub>WeChat グループ (LocalMCP)</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/qq-group-qr.webp" width="156" alt="QQ グループ (801123215)" /><br /><sub>QQ グループ (801123215)</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-qr.webp" width="156" alt="開発者 WeChat (Quiet_Phoenix)" /><br /><sub>開発者 WeChat (Quiet_Phoenix)</sub></td>
  </tr>
</table>
</details>

<a href="https://www.star-history.com/#ssesweb/local-mcp&Date"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date&theme=dark" />
  <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
  <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
</picture></a>

`secret-key` を含む URL は信頼できる自身のクライアントのみで使用してください。[Apache License 2.0](../LICENSE) 公開（Copyright © 2026 Tong Li / [@ssesweb](https://github.com/ssesweb)）。再配布時は [NOTICE](../NOTICE) と [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を保持してください（[プライバシーポリシー](https://localmcp.net/privacy)）。
**Tong Li（QuietPhoenix）** が設計・維持。**AI / Agent エンジニアリング採用**や技術連携のご相談は X [@sses_alain](https://x.com/sses_alain)、`tongfeng5861#foxmail.com`（`#` → `@`）、または [www.quietphoenix.top](https://www.quietphoenix.top) まで。
