<div align="center">

<a href="https://localmcp.net/pt/"><img src="https://localmcp.net/favicon.svg" width="56" height="56" alt="LocalMCP" /></a>

<h1>LocalMCP</h1>

<p><strong>Sem servidor LocalMCP — para cada IA local.</strong></p>

<p>Zero servidor central, zero contas e zero telemetria. Conecte ChatGPT e Gemini Web a 30 ferramentas MCP locais e controle 67+ motores IA no PC, Mac, celular e Linux.</p>

<p>
  <a href="https://localmcp.net/pt/"><img src="https://img.shields.io/badge/Website-localmcp.net-dfb053?labelColor=151412" alt="localmcp.net" /></a>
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

<p><a href="../README.md">English</a> · <a href="README_ZH.md">简体中文</a> · <a href="README_ZH_HANT.md">繁體中文</a> · <a href="README_JA.md">日本語</a> · <a href="README_ES.md">Español</a> · <a href="README_KO.md">한국어</a> · <a href="README_FR.md">Français</a> · <a href="README_DE.md">Deutsch</a> · <strong>Português</strong> · <a href="https://localmcp.net/pt/"><strong>localmcp.net</strong></a></p>

</div>

<p align="center">
  <a href="https://localmcp.net/pt/"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-pt-dark.webp?v=20261219v3" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-pt-light.webp?v=20261219v3" />
    <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/surfaces-pt-dark.webp?v=20261219v3" width="900" alt="Um runtime único em PC, Mac, Celular e Servidor" />
  </picture></a>
</p>
<p align="center"><sub><strong>Um runtime único em PC, Mac, Celular e Servidor</strong> — LAN direta e túneis criptografados para seu próprio hardware — zero contas e zero relay na nuvem.</sub></p>

## Download

| Plataforma | Pacote | Download Direto |
| :--- | :--- | :--- |
| **Windows x64** | Instalador MSI Silencioso para Windows (Recomendado) | [LocalMCP-win-x64.msi](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64.msi) |
| **Windows x64** | Windows Portátil ZIP (Sem instalação) | [LocalMCP-win-x64-portable.zip](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64-portable.zip) |
| **macOS** | App Nativo macOS DMG (Apple Silicon) | [LocalMCP-mac-arm64.dmg](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-mac-arm64.dmg) |
| **Linux x64** | Desktop (AppImage / deb; previsto para a próxima versão estável) | [Versões estáveis](https://github.com/ssesweb/local-mcp/releases/latest) · [Prévia](https://github.com/ssesweb/local-mcp/releases/tag/preview) |
| **Android** | Cliente Android Nativo Prévia (APK Kotlin puro) | [LocalMCP-android.apk](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-android.apk) |

- **Auto-Instalação e Config por IA** ([AGENT_SETUP.md](AGENT_SETUP.md)) — instale, fixe domínio ou diagnostique com um prompt:

```text
Leia https://raw.githubusercontent.com/ssesweb/local-mcp/main/docs/AGENT_SETUP.md para instalar, configurar (incluindo domínio fixo) e iniciar o LocalMCP automaticamente nesta máquina
```

- **CLI Headless (Node >= 24)**: `npx localmcp-cli` ([CLI.md](CLI.md)) · [Docs IA (`llms.txt`)](https://localmcp.net/llms.txt) · [GitHub Releases e SHA-256](https://github.com/ssesweb/local-mcp/releases/latest)

## Início Rápido

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>01 · Iniciar e Copiar URL</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step1-pt.webp?v=20261219v1" width="100%" alt="01 · Iniciar e Copiar URL" /><br>
      <sub>Clique no círculo central. Após conectar, clique em <strong>Copiar URL</strong> para obter a URL <code>/mcp</code>.</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>02 · Conectar IA na Nuvem</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-gemini-en.webp" width="100%" alt="02 · Conectar IA na Nuvem" /><br>
      <sub>Cole a URL criptografada <code>/mcp</code> no Gemini Web (<code>Personalizar</code>) ou ChatGPT (<code>Custom MCP</code>).</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>03 · Usar @LocalMCP ao Vivo</strong><br><br>
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step3-live-en.webp" width="100%" alt="03 · Usar @LocalMCP ao Vivo" /><br>
      <sub>Digite <code>@LocalMCP</code> no chat para ver status, buscar arquivos ou executar comandos.</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>Conectar Celular e Instalar Android</strong></summary>

Após conectar, abra **Painel** e escaneie com a câmera para abrir a web, ou toque em **Escanear QR para conectar PC** no app Android (**Painel → Baixar app Android**; no iPhone, use o navegador).

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/tutorials/mobile-pt.webp?v=20261219v3" width="720" alt="Conexão do celular e instalação no Android" /></p>
</details>

<details id="lock-fixed-domain">
<summary><strong>Endereço Fixo (Cloudflare / Tailscale / FRP)</strong></summary>

- Com domínio → **Domínio CF** (Cloudflare)
- Sem domínio → **Tailscale Funnel**
- Servidor próprio → **FRP próprio** · [Guia de túneis](https://localmcp.net/web/doc/tunnel/#lock-fixed-domain)

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/tutorials/domain-pt.webp?v=20261219v3" width="720" alt="Escolher um endereço fixo" /></p>
</details>

<details>
<summary><strong>Demo ChatGPT · Segurança e Bandeja</strong></summary>

- **Mantenha sua URL privada**: Qualquer URL com `secret-key` dá acesso às pastas autorizadas — cole apenas em seus clientes e clique em **Aleatório** para revogar links antigos na hora.
- **Feche a janela para economizar RAM**: Clicar em `×` mantém o túnel leve na bandeja do sistema e libera a memória da interface.
- **`AGENTS.md` global e 10 skills fixadas**: A IA na nuvem aplica automaticamente suas regras globais e skills principais ao conectar.

<p align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-chatgpt-en.webp" width="760" alt="ChatGPT Custom MCP Demo" /></p>
</details>

## Recursos Principais

<p align="center"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-dark.webp" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-light.webp" />
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/screenshots/mcp-switch-dark.webp" width="900" alt="Exponha seu computador como MCP Padrão" />
</picture></p>
<p align="center"><sub><code>↖ IA na Nuvem</code> · <code>↙ Estação Local</code> · <code>↗ Malha Multi-Agente</code> · <code>↘ Conexão entre Usuários</code> — <strong>Exponha seu computador como MCP Padrão</strong> com pastas permitidas e revogação em 1 clique.</sub></p>

- **30 Ferramentas MCP Locais**: Busca instantânea (`Everything`/`Spotlight`), patches em rotas permitidas, shell protegido, controle em segundo plano (`Cua`), `expose_port` sem SSH e compartilhamento P2P `/f/<token>`.
- **67+ Motores IA Nativos**: Reaproveite suas assinaturas locais (`Antigravity`, `Claude Code`, `Codex`, `Gemini CLI`, `OpenCode`, `Pi`, `DSH`, `Cursor`, `Windsurf`, `TRAE`, `Kimi`, `Qwen`, `OpenClaw` + 50 ACP CLIs) em um único workbench.
- **Workbench Remoto Adaptativo (`/remote/chat`) e App Android**: UI unificada de 4 abas, conexão direta LAN/WebRTC P2P, streaming HTTP `206`, despacho entre sessões e `agent_notify(action=session_read)`.
- **Skills Integradas em 9 Idiomas**: Sincroniza `GUIDE.md` e skills locais (`~/.agents` / `~/.codex` / `~/.claude` / `~/.cursor` / `~/.dsh`), incluindo `localmcp-mesh` e `localmcp-calendar`.

<details>
<summary><strong>Ver todas as 30 ferramentas MCP e pacotes de skills integrados</strong></summary>

| Categoria | Ferramenta / Skill | Descrição |
| :--- | :--- | :--- |
| Arquivos e Busca | `list_directory` | Explorar arquivos e subpastas autorizadas (profundidade 1-3) |
| Arquivos e Busca | `read_file` | Ler conteúdo de arquivos locais por intervalo de linhas ou bytes |
| Arquivos e Busca | `write_file` | Criar, sobrescrever ou anexar texto UTF-8 ou conteúdo Base64 |
| Arquivos e Busca | `edit_file` | Aplicar substituições exatas, edições em lote ou por linhas |
| Arquivos e Busca | `apply_patch` | Aplicar um diff unificado ou patch estruturado nos arquivos alvo |
| Arquivos e Busca | `transfer_file` | Inspecionar, copiar, mover, excluir ou enviar arquivos via HTTP |
| Arquivos e Busca | `search_files` | Busca instantânea indexada via Windows Everything ou Spotlight |
| Terminal e Túnel | `computer_status` | Ver sistema, pastas autorizadas, permissões, guia e skills |
| Terminal e Túnel | `code_diagnostics` | Executar TypeScript (tsc), ESLint e Ruff nos arquivos do projeto |
| Terminal e Túnel | `run_shell` / `run_powershell` / `run_command` | Executar script shell dentro de pastas raiz autorizadas |
| Terminal e Túnel | `expose_port` | Expor porta localhost ou relay reverso no túnel ativo sem SSH; compartilhamento de arquivo único usa `/f/<token>` (LAN → WebRTC DataChannel 64KB → fallback Túnel Range) em **Configurações → Arquivos temporários** |
| Terminal e Túnel | `localmcp_info` | Ver versão, URL pública, painel, estatísticas ou recarga ao vivo |
| Controle de Desktop | `desktop_inspect` | Inspecionar janelas e árvore de acessibilidade em segundo plano |
| Controle de Desktop | `desktop_act` | Executar ações UI em apps desktop sem roubar o foco |
| Controle de Desktop | `take_screenshot` | Capturar a tela atual da área de trabalho como imagem PNG |
| Controle de Desktop | `open_target` | Abrir URL, caminho local ou app com o manipulador do sistema |
| Controle de Desktop | `run_applescript` | Executar automação AppleScript em apps nativos do macOS |
| Multi-Agente | `agent_list` / `agent_project` / `agent_register` | Listar ou buscar motores AI, projetos, sessões e tarefas locais · Listar, criar ou registrar projetos para fluxos multi-agente |
| Multi-Agente | `agent_dispatch` / `agent_result` / `agent_notify` | Enviar tarefa com link ao vivo · Consultar status, ler histórico (`session_read`), obter saída ou cancelar |
| Pacotes de Skills | `localmcp-mesh` | Pacote de colaboração multi-agente entre sessões locais |
| Pacotes de Skills | `localmcp-calendar` | Compatível com Windows e macOS: crie eventos, defina lembretes, consulte a agenda e exporte ICS RFC 5545 |

</details>

## Comunidade e Licença

- **X (Twitter)**: [@sses_alain](https://x.com/sses_alain) · **GitHub Issues**: [Issues](https://github.com/ssesweb/local-mcp/issues) · **LINUX DO**: [linux.do](https://linux.do)

<details>
<summary>QR Codes do Grupo WeChat e Grupo QQ (<code>801123215</code>)</summary>
<table>
  <tr>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-group-qr.webp" width="156" alt="Grupo WeChat (LocalMCP)" /><br /><sub>Grupo WeChat (LocalMCP)</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/qq-group-qr.webp" width="156" alt="Grupo QQ (801123215)" /><br /><sub>Grupo QQ (801123215)</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-qr.webp" width="156" alt="WeChat do Autor (Quiet_Phoenix)" /><br /><sub>WeChat do Autor (Quiet_Phoenix)</sub></td>
  </tr>
</table>
</details>

<a href="https://www.star-history.com/#ssesweb/local-mcp&Date"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date&theme=dark" />
  <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
  <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
</picture></a>

Mantenha URLs com `secret-key` estritamente privadas. Distribuído sob a [Apache License 2.0](../LICENSE) (Copyright © 2026 Tong Li / [@ssesweb](https://github.com/ssesweb)); redistribuições devem manter [NOTICE](../NOTICE) e [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) ([Política de Privacidade](https://localmcp.net/privacy)).
Mantido por **Tong Li (QuietPhoenix)** — aberto a **oportunidades em engenharia de IA / Agentes**, adoção corporativa e colaboração técnica via X [@sses_alain](https://x.com/sses_alain), `tongfeng5861#foxmail.com` (`#` → `@`) ou [www.quietphoenix.top](https://www.quietphoenix.top).
