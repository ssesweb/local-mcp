# LocalMCP Linux 桌面版使用与构建指南

本文档说明 [ssesweb/local-mcp](https://github.com/ssesweb/local-mcp) **Linux 桌面版（Electron）** 的适配内容、开发运行、本地打包与安装方式。

## 1. Linux 桌面版已适配能力

- **Electron 无边框窗口与托盘容错**（`desktop/main.cjs`）：Linux 下启用原生无边框模式（`frame: false`）配合自定义标题栏，避免双标题栏；无系统托盘环境（如极简 WM / 无 AppIndicator）自动降级，关闭窗口直接安全退出而不丢失入口。
- **XDG 开机自启**（`desktop/hot-updater.cjs`）：自动维护 `~/.config/autostart/local-mcp.desktop`（支持 `XDG_CONFIG_HOME` 与 `--silent` 静默启动）。
- **内置 Node 24 自动回退**（`desktop/runtime-manager.cjs`）：无论打包态还是开发态，若宿主系统 Node 版本低于 24，自动回退使用 Electron 45 内置的 Node 24（`ELECTRON_RUN_AS_NODE=1`）拉起 `src/server.js`，无需升级系统 Node。
- **AppImage 原子自更新与桌面卸载**（`desktop/hot-updater.cjs` / `desktop/runtime-manager.cjs`）：支持识别 Linux Release 资产（`.AppImage` / `.deb` / `SHA256SUMS-linux.txt`），在 AppImage 模式下支持带备份回滚的原地原子替换与重启，支持应用内卸载并清理 `.desktop` 与自启项。
- **Antigravity 前台接入与便携版 Mesh 发现**（`src/agents/providers/antigravity.js` / `src/core/mesh.js`）：补齐 Linux 下 `/opt/antigravity/resources/bin/language_server` 路径支持前台 `agentapi` 会话派发，并支持 `LOCAL_MCP_DATA_DIR` 与 `~/.local/opt/LocalMCP/data` 便携模式发现。
- **内置 Linux 二进制**（`desktop/build/build-release-linux.cjs`）：按架构拉取并打包固定版本的 Linux `cloudflared`、`frpc`；`localmcp-tsfunnel` 与 `cua-driver` 拉取失败时会输出警告并跳过。

## 2. 开发态直接运行

```bash
npm ci
npm run desktop:ui
npm run ui:web
npm run desktop
```

> 若本机系统 Node 低于 24（如 Node 22），可直接借用 Electron 45 内置 Node 24 构建界面：
> ```bash
> ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron ./node_modules/vite/bin/vite.js build --config desktop/build/vite.config.mjs
> ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron scripts/build-web-ui.mjs
> ./node_modules/.bin/electron desktop/main.cjs
> ```
> 在 WSL2 / 容器环境下如遇到 Chromium sandbox 权限提示，可附加 `--no-sandbox`。

## 3. 打包 Linux 安装包（AppImage / deb / tar.gz）

```bash
# 默认同时构建当前架构的 AppImage 与 deb，并生成 dist-release/SHA256SUMS-linux.txt
npm run desktop:release-linux

# 指定架构或目标格式
node desktop/build/build-release-linux.cjs --arch x64 --targets AppImage,deb,tar.gz
node desktop/build/build-release-linux.cjs --arch arm64 --targets AppImage,deb
```

输出产物位于 `dist-release/`：
- `LocalMCP-<version>-linux-x64.AppImage`
- `LocalMCP-<version>-linux-x64.deb`
- `linux-unpacked/`（可直接配合 `portable.flag` 免 root 便携部署）
- `SHA256SUMS-linux.txt`

## 4. 安装与启动

从 [正式版下载页](https://github.com/ssesweb/local-mcp/releases/latest) 或 [预览版下载页](https://github.com/ssesweb/local-mcp/releases/tag/preview) 下载对应的 Linux x64 安装包，以及同一页面的 `SHA256SUMS.txt`（滚动预览版为 `SHA256SUMS-preview.txt`）。正式版仅在该版本包含 Linux 桌面产物时提供下载。下载后在文件所在目录核对 SHA-256；将下面的文件名替换为实际下载的文件名：

```bash
FILE='LocalMCP-版本号-linux-x64.AppImage'  # 改为实际文件名
grep -F "  $FILE" SHA256SUMS.txt | sha256sum -c -
```

预览版请使用下载页面对应的校验文件和实际文件名。不要运行校验失败的文件。发布流水线当前提供 x64，ARM64 构建需要自行验证。

### 方式 A：免 root 便携目录部署（推荐用于 WSL2，零污染宿主系统）

将 `dist-release/linux-unpacked` 同步至 `~/.local/opt/LocalMCP`，放置空文件 `portable.flag`，数据全部隔离在 `~/.local/opt/LocalMCP/data/`。

### 方式 B：安装 `.deb`（Ubuntu / Debian）

```bash
sudo apt install ./LocalMCP-*-linux-x64.deb
local-mcp
```

### 方式 C：用户级安装 AppImage（免 root，自动注册桌面菜单）

```bash
FILE='./LocalMCP-版本号-linux-x64.AppImage'  # 改为实际文件名
chmod +x "$FILE"
"$FILE"
```

也可以使用仓库内 `scripts/install-linux.sh --local <AppImage路径>` 注册桌面菜单。

> 若系统未安装 `libfuse2` 导致 AppImage 无法挂载，可直接以解压运行模式启动：
> ```bash
> ~/.local/bin/LocalMCP.AppImage --appimage-extract-and-run
> ```

## 5. 可选系统依赖（按需）

- **屏幕截图（`take_screenshot`）**：Wayland 推荐 `sudo apt install grim`；X11 推荐 `sudo apt install scrot` 或 `imagemagick`。
- **AppImage FUSE 支持**：Ubuntu 22.04+ / Debian 12+ 可选 `sudo apt install libfuse2t64`（或 `libfuse2`）。

## 6. 接入网页版 Gemini

1. 启动 LocalMCP 桌面端，点击主界面圆环建立公网加密隧道（支持 Cloudflare Quick / 授权固定域名 / Tailscale Funnel / 自定义 FRP）。
2. 复制生成的公网 MCP 连接地址（含密钥，请勿外泄）。
3. 打开网页版 Gemini，在自定义连接器（MCP）中粘贴地址并确认关联，即可在对话中通过 `@LocalMCP` 实时调用本机文件、终端与本地多智能体（含 Antigravity）。
