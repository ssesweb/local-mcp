<div align="center">

<a href="https://localmcp.net/ko/"><img src="https://localmcp.net/favicon.svg" width="56" height="56" alt="LocalMCP" /></a>

<h1>LocalMCP</h1>

<p><strong>중앙 서버 없는 LocalMCP — 모든 로컬 AI를 하나로.</strong></p>

<p>중앙 서버·계정·텔레메트리 제로. ChatGPT와 Gemini 웹을 로컬 30개 시스템 MCP 도구에 직결하고 PC·Mac·모바일·Linux에서 67+ 로컬 AI를 통합 관리하세요.</p>

<p>
  <a href="https://localmcp.net/ko/"><img src="https://img.shields.io/badge/Website-localmcp.net-dfb053?labelColor=151412" alt="localmcp.net" /></a>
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

<p><a href="../README.md">English</a> · <a href="README_ZH.md">简体中文</a> · <a href="README_ZH_HANT.md">繁體中文</a> · <a href="README_JA.md">日本語</a> · <a href="README_ES.md">Español</a> · <strong>한국어</strong> · <a href="README_FR.md">Français</a> · <a href="README_DE.md">Deutsch</a> · <a href="README_PT.md">Português</a> · <a href="https://localmcp.net/ko/"><strong>localmcp.net</strong></a></p>

</div>

<p align="center">
  <a href="https://localmcp.net/ko/"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-ko-dark.webp?v=20261219v3" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-ko-light.webp?v=20261219v3" />
    <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-ko-dark.webp?v=20261219v3" width="900" alt="하나의 런타임으로 연결되는 PC · Mac · 모바일 · 서버" />
  </picture></a>
</p>
<p align="center"><sub><strong>하나의 런타임으로 연결되는 PC · Mac · 모바일 · 서버</strong> — 내 하드웨어로 직접 이어지는 LAN 및 암호화 터널. 계정 불필요, 클라우드 중계 제로.</sub></p>

## 다운로드

| 플랫폼 | 유형 | 직접 다운로드 (최신 버전) |
| :--- | :--- | :--- |
| **Windows x64** | Windows 원클릭 MSI 설치 파일 (권장) | [LocalMCP-win-x64.msi](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64.msi) |
| **Windows x64** | Windows 포터블 ZIP (무설치 실행) | [LocalMCP-win-x64-portable.zip](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64-portable.zip) |
| **macOS** | macOS 네이티브 데스크톱 DMG (Apple Silicon) | [LocalMCP-mac-arm64.dmg](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-mac-arm64.dmg) |
| **Linux x64** | 데스크톱 (AppImage / deb, 다음 정식 버전에서 제공 예정) | [정식 버전](https://github.com/ssesweb/local-mcp/releases/latest) · [프리뷰](https://github.com/ssesweb/local-mcp/releases/tag/preview) |
| **Android** | Android 네이티브 클라이언트 프리뷰 (순수 Kotlin APK) | [LocalMCP-android.apk](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-android.apk) |

- **AI 원클릭 자동 설치 및 설정** ([AGENT_SETUP.md](AGENT_SETUP.md)) — 한 번의 프롬프트로 설치·고정 주소 설정·문제 해결:

```text
https://raw.githubusercontent.com/ssesweb/local-mcp/main/docs/AGENT_SETUP.md 문서를 읽고 이 기기에 LocalMCP를 자동 설치·설정(고정 주소 포함)하고 시작해 주세요
```

- **헤드리스 CLI (Node >= 24)**: `npx localmcp-cli` ([CLI.md](CLI.md)) · [AI 문서 (`llms.txt`)](https://localmcp.net/llms.txt) · [GitHub Releases 및 SHA-256](https://github.com/ssesweb/local-mcp/releases/latest)

## 3단계 빠른 시작

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>01 · 시작 및 URL 복사</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step1-ko.webp?v=20261219v1" width="100%" alt="01 · 시작 및 URL 복사" /><br>
      <sub>중앙 원을 누르고 연결되면 <strong>연결 URL 복사</strong> 버튼으로 <code>/mcp</code> 주소를 복사하세요.</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>02 · 클라우드 AI 연결</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-gemini-en.webp" width="100%" alt="02 · 클라우드 AI 연결" /><br>
      <sub>Gemini 웹(<code>맞춤설정</code>) 또는 ChatGPT(<code>커스텀 MCP</code>)에 암호화된 URL을 붙여넣습니다.</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>03 · 채팅에서 @LocalMCP 호출</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step3-live-en.webp" width="100%" alt="03 · 채팅에서 @LocalMCP 호출" /><br>
      <sub>채팅창에 <code>@LocalMCP</code>를 입력해 상태 조회, 초고속 파일 검색, 명령 실행을 수행합니다.</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>휴대폰 연결 및 Android 설치</strong></summary>

연결 후 **워크벤치**를 열어 카메라로 스캔해 웹을 열거나, Android 앱에서 **QR 스캔으로 PC 연결**을 누르세요 (**워크벤치 → Android 앱 다운로드**, iPhone은 브라우저 사용).

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/tutorials/mobile-ko.webp?v=20261219v3" width="720" alt="휴대폰 연결 및 Android 앱 설치 방법" /></p>
</details>

<details id="lock-fixed-domain">
<summary><strong>고정 주소 설정 (Cloudflare / Tailscale / FRP)</strong></summary>

- 도메인 보유 → **CF 고정 도메인** (Cloudflare)
- 도메인 없음 → **Tailscale Funnel**
- 서버 보유 → **사용자 FRP** · [터널 설정 가이드](https://localmcp.net/web/doc/tunnel/#lock-fixed-domain)

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/tutorials/domain-ko.webp?v=20261219v3" width="720" alt="고정 주소 선택" /></p>
</details>

<details>
<summary><strong>ChatGPT 데모 · 보안 및 트레이</strong></summary>

- **연결 URL 비공개 유지**: `secret-key`가 포함된 URL은 허용 폴더 열쇠와 같습니다. 본인 클라이언트에만 사용하고 **랜덤**으로 기존 링크를 즉시 폐기할 수 있습니다.
- **창을 닫아 메모리 절약**: 연결 중 `×` 버튼을 눌러도 시스템 트레이에서 가볍게 상주하며 UI 메모리를 해제합니다.
- **전역 `AGENTS.md` 및 고정 스킬 10개**: 연결 즉시 클라우드 AI가 프리셋 규칙과 핵심 스킬을 자동 반영합니다.

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-chatgpt-en.webp" width="760" alt="ChatGPT Custom MCP Demo" /></p>
</details>

## 핵심 기능

<p align="center"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-dark.webp" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-light.webp" />
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-dark.webp" width="900" alt="로컬 시스템 기능을 그대로 표준 외부 MCP로" />
</picture></p>
<p align="center"><sub><code>↖ 클라우드 AI</code> · <code>↙ 로컬 워크스테이션</code> · <code>↗ 멀티 에이전트 협업</code> · <code>↘ 사용자 간 상호 연결</code> — <strong>로컬 기능을 표준 외부 MCP로</strong>. 허용 폴더 제한과 원클릭 키 폐기 보호.</sub></p>

- **30개 로컬 MCP 도구**: `Everything`/`Spotlight` 초고속 검색, 허용 경로 내 편집·패치, 제어형 터미널, `Cua` 백그라운드 데스크톱 제어, 무SSH `expose_port` 및 `/f/<token>` P2P 파일 공유.
- **67+ 네이티브 AI 엔진**: 로컬 구독(`Antigravity`, `Claude Code`, `Codex`, `Gemini CLI`, `OpenCode`, `Pi`, `DSH`, `Cursor`, `Windsurf`, `TRAE`, `Kimi`, `Qwen`, `OpenClaw` + 50종 ACP CLI)을 하나의 워크벤치에서 통합 제어.
- **적응형 원격 워크벤치 (`/remote/chat`) 및 Android 앱**: 통일 4탭 UI, LAN/WebRTC P2P 직접 연결, HTTP `206` 미디어 스트리밍, 세션 간 작업 위임 및 `agent_notify(action=session_read)` 이력 조회.
- **9개 언어 내장 스킬 동기화**: `GUIDE.md`와 로컬 스킬(`~/.agents` / `~/.codex` / `~/.claude` / `~/.cursor` / `~/.dsh`) 자동 동기화 및 `localmcp-mesh`, `localmcp-calendar` 기본 포함.

<details>
<summary><strong>내장된 30개 MCP 도구 및 스킬 팩 전체 보기</strong></summary>

| 분류 | 도구 / 스킬 | 설명 |
| :--- | :--- | :--- |
| 파일 및 검색 | `list_directory` | 허용된 폴더 내 파일과 하위 폴더를 1~3단계 깊이로 탐색 |
| 파일 및 검색 | `read_file` | 행 범위 또는 바이트 오프셋으로 로컬 파일 안전하게 읽기 |
| 파일 및 검색 | `write_file` | UTF-8 텍스트 또는 Base64 파일 생성, 덮어쓰기 또는 추가 |
| 파일 및 검색 | `edit_file` | 지정된 UTF-8 파일의 문자열 치환, 일괄 편집 또는 행 범위 수정 |
| 파일 및 검색 | `apply_patch` | 통합 Diff 또는 구조화된 패치를 대상 파일에 직접 적용 |
| 파일 및 검색 | `transfer_file` | 파일 속성 조회, 분할 입출력, 복사/이동, 삭제 및 HTTP 송수신 |
| 파일 및 검색 | `search_files` | Windows Everything 또는 macOS Spotlight로 초고속 파일 검색 |
| 터미널 및 터널 | `computer_status` | 호스트 상태, 허용 경로, 권한, 가이드 규칙 및 스킬 조회 |
| 터미널 및 터널 | `code_diagnostics` | TypeScript(tsc), ESLint, Ruff 정적 분석 실행 및 오류 보고 |
| 터미널 및 터널 | `run_shell` / `run_powershell` / `run_command` | 허용된 경로 내에서 셸 스크립트 실행 및 출력 반환 |
| 터미널 및 터널 | `expose_port` | 활성 터널을 통해 SSH 없이 localhost 포트 또는 리버스 릴레이 노출; 단일 파일 공유는 `/f/<token>` (LAN 직결 → WebRTC DataChannel 64KB 청크 → 터널 HTTP Range 폴백) 및 **설정 → 임시 파일**에서 관리 |
| 터미널 및 터널 | `localmcp_info` | 버전, 공개 URL, 호출 통계, 업데이트 확인 또는 무중단 리로드 |
| 백그라운드 데스크톱 제어 | `desktop_inspect` | 포커스를 뺏지 않고 백그라운드에서 창 및 UI 트리 검사 |
| 백그라운드 데스크톱 제어 | `desktop_act` | 포커스를 뺏지 않고 데스크톱 앱 UI 작업 실행 |
| 백그라운드 데스크톱 제어 | `take_screenshot` | 현재 데스크톱 화면을 PNG 이미지로 캡처 |
| 백그라운드 데스크톱 제어 | `open_target` | OS 기본 앱으로 URL, 로컬 파일 경로 또는 프로그램 실행 |
| 백그라운드 데스크톱 제어 | `run_applescript` | macOS 네이티브 앱을 제어하는 AppleScript 자동화 실행 |
| 멀티 에이전트 | `agent_list` / `agent_project` / `agent_register` | 로컬 AI 엔진, 프로젝트, 활성 세션 및 작업 검색 · 멀티 에이전트 협업을 위한 워크스페이스 프로젝트 관리 |
| 멀티 에이전트 | `agent_dispatch` / `agent_result` / `agent_notify` | 로컬 에이전트에 작업을 전달하고 실시간 미리보기 반환 · 상태 조회, 세션 기록 읽기(`session_read`), 결과 반환 또는 취소 |
| 스킬 팩 | `localmcp-mesh` | 로컬 멀티 에이전트 협업 스킬 팩 |
| 스킬 팩 | `localmcp-calendar` | Windows 및 macOS 호환: 일정 생성, 미리 알림 설정, 예정된 일정 조회 및 RFC 5545 ICS 내보내기 |

</details>

## 커뮤니티 및 라이선스

- **X (Twitter)**: [@sses_alain](https://x.com/sses_alain) · **GitHub Issues**: [Issues](https://github.com/ssesweb/local-mcp/issues) · **LINUX DO**: [linux.do](https://linux.do)

<details>
<summary>WeChat 커뮤니티 그룹 및 QQ 그룹 (<code>801123215</code>) QR 코드</summary>
<table>
  <tr>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-group-qr.webp" width="156" alt="WeChat 그룹 (LocalMCP)" /><br /><sub>WeChat 그룹 (LocalMCP)</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/qq-group-qr.webp" width="156" alt="QQ 그룹 (801123215)" /><br /><sub>QQ 그룹 (801123215)</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-qr.webp" width="156" alt="개발자 WeChat (Quiet_Phoenix)" /><br /><sub>개발자 WeChat (Quiet_Phoenix)</sub></td>
  </tr>
</table>
</details>

<a href="https://www.star-history.com/#ssesweb/local-mcp&Date"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date&theme=dark" />
  <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
  <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
</picture></a>

`secret-key`가 포함된 연결 URL은 신뢰할 수 있는 본인 클라이언트에서만 사용하세요. [Apache License 2.0](../LICENSE) 라이선스로 배포됩니다 (Copyright © 2026 Tong Li / [@ssesweb](https://github.com/ssesweb)); 재배포 시 [NOTICE](../NOTICE) 및 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)를 유지해야 합니다 ([개인정보처리방침](https://localmcp.net/privacy)).
**Tong Li (QuietPhoenix)** 설계·유지보수 — **AI / 에이전트 엔지니어링 채용**, 기업 도입 및 협업 문의는 X [@sses_alain](https://x.com/sses_alain), `tongfeng5861#foxmail.com`(`#` → `@`) 또는 [www.quietphoenix.top](https://www.quietphoenix.top).
