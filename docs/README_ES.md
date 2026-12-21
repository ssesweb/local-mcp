<div align="center">

<a href="https://localmcp.net/es/"><img src="https://localmcp.net/favicon.svg" width="56" height="56" alt="LocalMCP" /></a>

<h1>LocalMCP</h1>

<p><strong>Sin servidor LocalMCP — para cada IA local.</strong></p>

<p>Sin servidor central, sin cuentas y sin telemetría. Conecta ChatGPT y Gemini Web a 30 herramientas MCP locales y controla 67+ motores IA en PC, Mac, móvil y Linux.</p>

<p>
  <a href="https://localmcp.net/es/"><img src="https://img.shields.io/badge/Website-localmcp.net-dfb053?labelColor=151412" alt="localmcp.net" /></a>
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

<p><a href="../README.md">English</a> · <a href="README_ZH.md">简体中文</a> · <a href="README_ZH_HANT.md">繁體中文</a> · <a href="README_JA.md">日本語</a> · <strong>Español</strong> · <a href="README_KO.md">한국어</a> · <a href="README_FR.md">Français</a> · <a href="README_DE.md">Deutsch</a> · <a href="README_PT.md">Português</a> · <a href="https://localmcp.net/es/"><strong>localmcp.net</strong></a></p>

</div>

<p align="center">
  <a href="https://localmcp.net/es/"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-es-dark.webp?v=20261219v3" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-es-light.webp?v=20261219v3" />
    <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-es-dark.webp?v=20261219v3" width="900" alt="Un solo runtime en PC, Mac, Móvil y Servidor" />
  </picture></a>
</p>
<p align="center"><sub><strong>Un solo runtime en PC, Mac, Móvil y Servidor</strong> — LAN directa y túneles cifrados hacia tu propio hardware: cero cuentas y cero relés en la nube.</sub></p>

## Descarga

| Plataforma | Paquete | Descarga Directa |
| :--- | :--- | :--- |
| **Windows x64** | Instalador MSI Silencioso para Windows (Recomendado) | [LocalMCP-win-x64.msi](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64.msi) |
| **Windows x64** | Windows Portable ZIP (Sin instalación) | [LocalMCP-win-x64-portable.zip](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64-portable.zip) |
| **macOS** | App Nativa macOS DMG (Apple Silicon) | [LocalMCP-mac-arm64.dmg](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-mac-arm64.dmg) |
| **Linux x64** | Escritorio (AppImage / deb; previsto para la próxima versión estable) | [Versiones estables](https://github.com/ssesweb/local-mcp/releases/latest) · [Vista previa](https://github.com/ssesweb/local-mcp/releases/tag/preview) |
| **Android** | Cliente Android Nativo Preview (APK Kotlin puro) | [LocalMCP-android.apk](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-android.apk) |

- **Auto-Instalación y Config con IA** ([AGENT_SETUP.md](AGENT_SETUP.md)) — instala, fija dominio o diagnostica con un prompt:

```text
Lee https://raw.githubusercontent.com/ssesweb/local-mcp/main/docs/AGENT_SETUP.md para instalar, configurar (incluido el dominio fijo) e iniciar LocalMCP automáticamente en este equipo
```

- **CLI Headless (Node >= 24)**: `npx localmcp-cli` ([CLI.md](CLI.md)) · [Docs IA (`llms.txt`)](https://localmcp.net/llms.txt) · [GitHub Releases y SHA-256](https://github.com/ssesweb/local-mcp/releases/latest)

## Inicio Rápido

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>01 · Iniciar y Copiar URL</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step1-es.webp?v=20261219v1" width="100%" alt="01 · Iniciar y Copiar URL" /><br>
      <sub>Pulsa el círculo central. Una vez conectado, pulsa <strong>Copiar URL</strong> para obtener la URL <code>/mcp</code>.</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>02 · Conectar IA en la Nube</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-gemini-en.webp" width="100%" alt="02 · Conectar IA en la Nube" /><br>
      <sub>Pega la URL cifrada <code>/mcp</code> en Gemini Web (<code>Personalizar</code>) o ChatGPT (<code>Custom MCP</code>).</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>03 · Invocar @LocalMCP en Vivo</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step3-live-en.webp" width="100%" alt="03 · Invocar @LocalMCP en Vivo" /><br>
      <sub>Escribe <code>@LocalMCP</code> en el chat para ver estado, buscar archivos o ejecutar comandos.</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>Conectar Móvil e Instalar Android</strong></summary>

Tras conectar, abre **Consola** y escanea con la cámara para abrir la web, o pulsa **Escanear QR para conectar PC** en la app de Android (**Consola → Descargar app Android**; en iPhone usa el navegador).

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/tutorials/mobile-es.webp?v=20261219v3" width="720" alt="Conexión móvil e instalación en Android" /></p>
</details>

<details id="lock-fixed-domain">
<summary><strong>Dirección Fija (Cloudflare / Tailscale / FRP)</strong></summary>

- Con dominio → **Dominio CF** (Cloudflare)
- Sin dominio → **Tailscale Funnel**
- Servidor propio → **FRP propio** · [Guía de túneles](https://localmcp.net/web/doc/tunnel/#lock-fixed-domain)

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/tutorials/domain-es.webp?v=20261219v3" width="720" alt="Elegir una dirección fija" /></p>
</details>

<details>
<summary><strong>Demo ChatGPT · Seguridad y Bandeja</strong></summary>

- **Mantén privada tu URL**: Cualquier URL con `secret-key` da acceso a tus carpetas autorizadas; úsala solo en tus propios clientes y pulsa **Aleatorio** para revocar enlaces antiguos al instante.
- **Cierra la ventana para ahorrar memoria**: Al pulsar `×`, el túnel sigue activo en la bandeja del sistema liberando memoria de la interfaz.
- **`AGENTS.md` global y 10 skills fijadas**: La IA en la nube aplica tus reglas globales y skills principales al conectar.

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-chatgpt-en.webp" width="760" alt="ChatGPT Custom MCP Demo" /></p>
</details>

## Capacidades Principales

<p align="center"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-dark.webp" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-light.webp" />
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-dark.webp" width="900" alt="Expón tu equipo como MCP Estándar" />
</picture></p>
<p align="center"><sub><code>↖ IA en la Nube</code> · <code>↙ Equipo Local</code> · <code>↗ Malla Multi-Agente</code> · <code>↘ Enlace entre Usuarios</code> — <strong>Expón tu equipo como MCP Estándar</strong> con listas blancas de carpetas y revocación en 1 clic.</sub></p>

- **30 Herramientas MCP Locales**: Búsqueda instantánea (`Everything`/`Spotlight`), parches dentro de rutas permitidas, terminal protegida, control en segundo plano (`Cua`), `expose_port` sin SSH y compartición P2P `/f/<token>`.
- **67+ Motores IA Nativos**: Reutiliza tus suscripciones locales (`Antigravity`, `Claude Code`, `Codex`, `Gemini CLI`, `OpenCode`, `Pi`, `DSH`, `Cursor`, `Windsurf`, `TRAE`, `Kimi`, `Qwen`, `OpenClaw` + 50 ACP CLIs) en un único entorno.
- **Workbench Remoto Adaptativo (`/remote/chat`) y App Android**: Interfaz unificada de 4 pestañas, enlace directo LAN/WebRTC P2P, streaming HTTP `206`, despacho entre sesiones y `agent_notify(action=session_read)`.
- **Skills Integradas en 9 Idiomas**: Sincroniza `GUIDE.md` y tus skills locales (`~/.agents` / `~/.codex` / `~/.claude` / `~/.cursor` / `~/.dsh`), incluyendo `localmcp-mesh` y `localmcp-calendar`.

<details>
<summary><strong>Ver las 30 herramientas MCP y paquetes de skills integrados</strong></summary>

| Categoría | Herramienta / Skill | Descripción |
| :--- | :--- | :--- |
| Archivos y Búsqueda | `list_directory` | Explorar archivos y subcarpetas en directorio autorizado (nivel 1-3) |
| Archivos y Búsqueda | `read_file` | Leer archivos locales por rango de líneas u offset de bytes |
| Archivos y Búsqueda | `write_file` | Crear, sobrescribir o anexar texto UTF-8 o contenido Base64 |
| Archivos y Búsqueda | `edit_file` | Aplicar reemplazos exactos, ediciones por lote o por líneas |
| Archivos y Búsqueda | `apply_patch` | Aplicar un diff unificado o parche estructurado directamente |
| Archivos y Búsqueda | `transfer_file` | Ver atributos, copiar, mover, borrar o transferir archivos por HTTP |
| Archivos y Búsqueda | `search_files` | Búsqueda instantánea indexada vía Windows Everything o Spotlight |
| Terminal y Túnel | `computer_status` | Ver sistema, carpetas autorizadas, permisos, reglas y skills |
| Terminal y Túnel | `code_diagnostics` | Ejecutar TypeScript (tsc), ESLint y Ruff en archivos del proyecto |
| Terminal y Túnel | `run_shell` / `run_powershell` / `run_command` | Ejecutar un script de shell en raíces autorizadas y ver salida |
| Terminal y Túnel | `expose_port` | Exponer un puerto localhost o relé por el túnel activo sin SSH; los archivos únicos usan `/f/<token>` (LAN → WebRTC DataChannel 64KB → Túnel Range) en **Ajustes → Archivos temporales** |
| Terminal y Túnel | `localmcp_info` | Ver versión, URL pública, consola, estadísticas o recarga en vivo |
| Control de Escritorio | `desktop_inspect` | Leer ventanas y árbol de accesibilidad en segundo plano |
| Control de Escritorio | `desktop_act` | Ejecutar acciones UI en apps de escritorio sin robar foco |
| Control de Escritorio | `take_screenshot` | Capturar la pantalla del escritorio actual como imagen PNG |
| Control de Escritorio | `open_target` | Abrir una URL, ruta local o app con el programa predeterminado |
| Control de Escritorio | `run_applescript` | Ejecutar automatización AppleScript en apps nativas de macOS |
| Multi-Agente | `agent_list` / `agent_project` / `agent_register` | Listar o buscar motores AI, proyectos, sesiones y tareas locales · Listar, crear o registrar proyectos para flujos multi-agente |
| Multi-Agente | `agent_dispatch` / `agent_result` / `agent_notify` | Enviar tarea a un agente local con vista previa en vivo · Consultar estado, leer historial (`session_read`), obtener salida o cancelar tarea |
| Paquetes de Skills | `localmcp-mesh` | Paquete de colaboración multi-agente entre sesiones locales |
| Paquetes de Skills | `localmcp-calendar` | Compatible con Windows y macOS: crea eventos, configura avisos, consulta la agenda y exporta ICS RFC 5545 |

</details>

## Comunidad y Licencia

- **X (Twitter)**: [@sses_alain](https://x.com/sses_alain) · **GitHub Issues**: [Issues](https://github.com/ssesweb/local-mcp/issues) · **LINUX DO**: [linux.do](https://linux.do)

<details>
<summary>Códigos QR de Grupo WeChat y Grupo QQ (<code>801123215</code>)</summary>
<table>
  <tr>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-group-qr.webp" width="156" alt="Grupo WeChat (LocalMCP)" /><br /><sub>Grupo WeChat (LocalMCP)</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/qq-group-qr.webp" width="156" alt="Grupo QQ (801123215)" /><br /><sub>Grupo QQ (801123215)</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-qr.webp" width="156" alt="WeChat del Autor (Quiet_Phoenix)" /><br /><sub>WeChat del Autor (Quiet_Phoenix)</sub></td>
  </tr>
</table>
</details>

<a href="https://www.star-history.com/#ssesweb/local-mcp&Date"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date&theme=dark" />
  <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
  <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
</picture></a>

Mantén las URLs con `secret-key` estrictamente privadas. Publicado bajo [Apache License 2.0](../LICENSE) (Copyright © 2026 Tong Li / [@ssesweb](https://github.com/ssesweb)); las redistribuciones deben conservar [NOTICE](../NOTICE) y [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) ([Política de Privacidad](https://localmcp.net/privacy)).
Mantenido por **Tong Li (QuietPhoenix)** — abierto a **oportunidades en ingeniería de IA / Agentes**, adopción empresarial y colaboración técnica vía X [@sses_alain](https://x.com/sses_alain), `tongfeng5861#foxmail.com` (`#` → `@`) o [www.quietphoenix.top](https://www.quietphoenix.top).
