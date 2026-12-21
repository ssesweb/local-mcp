#!/usr/bin/env bash
# LocalMCP Linux Desktop Installer (AppImage user install + XDG .desktop registration)
set -euo pipefail

REPO="${LOCALMCP_REPO:-ssesweb/local-mcp}"
LOCAL_APPIMAGE=""
NO_LAUNCH=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --local)
      LOCAL_APPIMAGE="${2:-}"
      shift 2
      ;;
    --no-launch)
      NO_LAUNCH=1
      shift
      ;;
    *)
      echo "[LocalMCP] Unknown argument: $1" >&2
      echo "Usage: $0 [--local /path/to/LocalMCP.AppImage] [--no-launch]" >&2
      exit 1
      ;;
  esac
done

if [ "$(uname -s)" != "Linux" ]; then
  echo "[LocalMCP] This installer is for Linux only." >&2
  exit 1
fi

RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *)
    echo "[LocalMCP] Unsupported Linux architecture: ${RAW_ARCH}" >&2
    exit 1
    ;;
esac

INSTALL_BIN_DIR="${HOME}/.local/bin"
XDG_DATA_HOME="${XDG_DATA_HOME:-${HOME}/.local/share}"
DESKTOP_DIR="${XDG_DATA_HOME}/applications"
ICON_DIR="${XDG_DATA_HOME}/icons/hicolor/512x512/apps"
TARGET_APPIMAGE="${INSTALL_BIN_DIR}/LocalMCP.AppImage"
DESKTOP_FILE="${DESKTOP_DIR}/local-mcp.desktop"

mkdir -p "$INSTALL_BIN_DIR" "$DESKTOP_DIR" "$ICON_DIR"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/localmcp-linux-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

SRC_APPIMAGE=""
VER="local"

if [ -n "$LOCAL_APPIMAGE" ]; then
  if [ ! -f "$LOCAL_APPIMAGE" ]; then
    echo "[LocalMCP] Local AppImage not found: ${LOCAL_APPIMAGE}" >&2
    exit 1
  fi
  SRC_APPIMAGE="$LOCAL_APPIMAGE"
else
  echo "[LocalMCP] Resolving latest Linux release from ${REPO}..."
  FINAL_URL="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" || true)"
  TAG="$(printf '%s' "$FINAL_URL" | sed -nE 's#.*/releases/tag/(v[0-9]+\.[0-9]+\.[0-9]+).*#\1#p')"
  if [ -z "$TAG" ]; then
    echo "[LocalMCP] Failed to resolve latest release tag from ${REPO}." >&2
    exit 1
  fi
  VER="${TAG#v}"
  APPIMAGE_NAME="LocalMCP-${VER}-linux-${ARCH}.AppImage"
  BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
  APPIMAGE_URL="${BASE_URL}/${APPIMAGE_NAME}"
  SRC_APPIMAGE="${TMP_DIR}/${APPIMAGE_NAME}"
  SUMS_PATH="${TMP_DIR}/SHA256SUMS.txt"

  echo "[LocalMCP] Downloading ${APPIMAGE_NAME} (${TAG})..."
  curl -fSL -C - --retry 5 --retry-delay 2 --connect-timeout 15 -o "$SRC_APPIMAGE" "$APPIMAGE_URL"

  EXPECTED_HASH=""
  if curl -fsSL -o "$SUMS_PATH" "${BASE_URL}/SHA256SUMS.txt" 2>/dev/null; then
    EXPECTED_HASH="$(awk -v target="$APPIMAGE_NAME" '$2 == target || $2 == ("*" target) { print tolower($1); exit }' "$SUMS_PATH" || true)"
  fi
  if [ -z "$EXPECTED_HASH" ] && curl -fsSL -o "$SUMS_PATH" "${BASE_URL}/SHA256SUMS-linux.txt" 2>/dev/null; then
    EXPECTED_HASH="$(awk -v target="$APPIMAGE_NAME" '$2 == target || $2 == ("*" target) { print tolower($1); exit }' "$SUMS_PATH" || true)"
  fi
  if [ -z "$EXPECTED_HASH" ]; then
    echo "[LocalMCP] Refusing to install without official SHA-256 checksum for ${APPIMAGE_NAME}." >&2
    exit 1
  fi
  ACTUAL_HASH="$(sha256sum "$SRC_APPIMAGE" | awk '{ print tolower($1) }')"
  if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then
    echo "[LocalMCP] SHA-256 verification failed! Expected ${EXPECTED_HASH}, got ${ACTUAL_HASH}." >&2
    exit 1
  fi
fi

STAGE_FILE="${TARGET_APPIMAGE}.staging.$$"
cp -f "$SRC_APPIMAGE" "$STAGE_FILE"
chmod 755 "$STAGE_FILE"
mv -f "$STAGE_FILE" "$TARGET_APPIMAGE"

cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=LocalMCP
Name[zh_CN]=本地智控
Comment=LocalMCP Desktop Client
Comment[zh_CN]=本地智控 · LocalMCP 桌面客户端
Exec=${TARGET_APPIMAGE} %U
Icon=local-mcp
Terminal=false
Categories=Development;Utility;
StartupWMClass=LocalMCP
EOF
chmod 644 "$DESKTOP_FILE"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$DESKTOP_DIR" >/dev/null 2>&1 || true
fi

echo "[LocalMCP] Installed Linux Desktop AppImage (${VER}) to: ${TARGET_APPIMAGE}"
echo "[LocalMCP] Desktop launcher created at: ${DESKTOP_FILE}"

if [ "$NO_LAUNCH" -eq 0 ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
  echo "[LocalMCP] Launching LocalMCP..."
  nohup "$TARGET_APPIMAGE" >/dev/null 2>&1 &
fi
