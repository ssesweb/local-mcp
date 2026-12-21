#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "Usage: verify-linux-release.sh <AppImage> <deb> <version>" >&2
  exit 1
fi
appimage="$(realpath "$1")"
deb="$(realpath "$2")"
version="$3"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# Install the actual Debian package in the disposable runner/container.
if [ "$(id -u)" -eq 0 ]; then
  apt-get install -y "$deb"
else
  sudo apt-get install -y "$deb"
fi
installed_exe="$(realpath /usr/bin/local-mcp)"
test -x "$installed_exe"

# Extraction avoids requiring FUSE on CI; the extracted app is the actual AppImage payload.
mkdir "$tmp/extract"
(cd "$tmp/extract" && chmod +x "$appimage" && "$appimage" --appimage-extract >/dev/null)
extracted_exe="$tmp/extract/squashfs-root/local-mcp"
test -x "$extracted_exe"

for exe in "$installed_exe" "$extracted_exe"; do
  app_dir="$(dirname "$exe")/resources/app"
  test -f "$app_dir/src/server.js"
  mkdir -p "$tmp/home" "$tmp/data"
  HOME="$tmp/home" LOCAL_MCP_SMOKE_DATA_DIR="$tmp/data" \
    xvfb-run -a "$exe" --no-sandbox --smoke-test >"$tmp/smoke.log" 2>&1 || { cat "$tmp/smoke.log"; exit 1; }
  node -e 'const fs=require("fs");const m=fs.readFileSync(process.argv[1],"utf8").match(/MCP_DESKTOP_SMOKE_OK:(\{[^\r\n]+\})/);if(!m)throw Error("desktop smoke marker missing");const p=JSON.parse(m[1]);if(!p.hasWindow || !p.mainUrl || !p.hasBundledCloudflared)throw Error("desktop smoke missing loaded window or bundled cloudflared");console.log("[linux-e2e] Desktop smoke OK:",process.argv[2],"window=",p.hasWindow,"url=",p.mainUrl,"cloudflared=",p.hasBundledCloudflared);' "$tmp/smoke.log" "$exe"
  HOME="$tmp/home" node --input-type=module -e '
    import { verifyPackagedServerBoot } from "./scripts/verify-release-e2e.mjs";
    await verifyPackagedServerBoot({exePath:process.argv[1],appDir:process.argv[2],expectedVersion:process.argv[3],label:"linux-package"});
  ' "$exe" "$app_dir" "$version"
done
