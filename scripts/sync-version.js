import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildServerManifestForVersion } from "./mcp-registry.mjs";

const require = createRequire(import.meta.url);
const { normalizeUpdateMirrorUrls } = require("../src/core/update-download.cjs");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function resolveConfiguredUpdateMirrors(rawEnv = process.env.LOCALMCP_UPDATE_MIRRORS) {
  if (rawEnv === undefined || rawEnv === null) return null;
  return normalizeUpdateMirrorUrls(String(rawEnv), { allowLoopback: false });
}

export function applyVersionManifestMirrors(manifest, rawEnv = process.env.LOCALMCP_UPDATE_MIRRORS) {
  const next = manifest && typeof manifest === "object" ? { ...manifest } : {};
  const configured = resolveConfiguredUpdateMirrors(rawEnv);
  if (configured !== null) {
    if (configured.length > 0) {
      next.mirrors = configured;
    } else {
      delete next.mirrors;
    }
    return next;
  }
  if (Array.isArray(next.mirrors)) {
    const cleaned = normalizeUpdateMirrorUrls(next.mirrors, { allowLoopback: false });
    if (cleaned.length > 0) {
      next.mirrors = cleaned;
    } else {
      delete next.mirrors;
    }
  }
  return next;
}

export function syncVersionArtifacts({ rootDir = ROOT, env = process.env } = {}) {
  const pkg = JSON.parse(readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const ver = String(pkg.version || "").trim();
  if (!/^\d+\.\d+\.\d+/.test(ver)) {
    throw new Error(`Invalid version in package.json: ${ver}`);
  }

  const repoBase = String(pkg.repository?.url || "").replace(/^git\+/, "").replace(/\.git$/, "");
  const dlBase = `${repoBase}/releases/download/v${ver}`;
  const stableParts = /^(\d+)\.(\d+)\.(\d+)$/.exec(ver)?.slice(1).map(Number);
  const hasLinuxDesktop = Boolean(stableParts && (stableParts[0] > 0 || stableParts[1] > 3 || (stableParts[1] === 3 && stableParts[2] >= 1)));

  // 1. Sync version.json
  const versionJsonPath = path.join(rootDir, "version.json");
  if (existsSync(versionJsonPath)) {
    const vj = JSON.parse(readFileSync(versionJsonPath, "utf8"));
    vj.version = ver;
    if (vj.notesI18n && Array.isArray(vj.notesI18n.zh) && vj.notesI18n.zh.length > 0) {
      vj.notes = [...vj.notesI18n.zh];
    } else if (Array.isArray(vj.notes) && vj.notes.length > 0 && !vj.notesI18n) {
      vj.notesI18n = {
        zh: [...vj.notes],
        "zh-Hant": [...vj.notes],
        en: [...vj.notes],
        ja: [...vj.notes],
        es: [...vj.notes],
        ko: [...vj.notes],
        fr: [...vj.notes],
        de: [...vj.notes],
        pt: [...vj.notes],
      };
    }
    vj.downloads = {
      winSetup: `${dlBase}/LocalMCP-${ver}-win-x64.msi`,
      winPortable: `${dlBase}/LocalMCP-${ver}-win-x64-portable.zip`,
      macZip: `${dlBase}/LocalMCP-${ver}-mac-arm64.zip`,
      macDmg: `${dlBase}/LocalMCP-${ver}-mac-arm64.dmg`,
      ...(hasLinuxDesktop ? {
        linuxAppImage: `${dlBase}/LocalMCP-${ver}-linux-x64.AppImage`,
        linuxDeb: `${dlBase}/LocalMCP-${ver}-linux-x64.deb`,
      } : {}),
      appDeltaZip: `${dlBase}/LocalMCP-${ver}-app.zip`,
      appManifest: `${dlBase}/LocalMCP-app-manifest.json`,
      checksums: `${dlBase}/SHA256SUMS.txt`,
    };
    const nextVj = applyVersionManifestMirrors(vj, env?.LOCALMCP_UPDATE_MIRRORS);
    writeFileSync(versionJsonPath, JSON.stringify(nextVj, null, 2) + "\n", "utf8");
  }

  // 2. Sync docs/badges/version.svg
  const badgePath = path.join(rootDir, "docs", "badges", "version.svg");
  if (existsSync(badgePath)) {
    const prevSvg = readFileSync(badgePath, "utf8");
    const nextSvg = prevSvg
      .replace(/version: v[\d.]+/g, `version: v${ver}`)
      .replace(/>v[\d.]+</g, `>v${ver}<`);
    writeFileSync(badgePath, nextSvg, "utf8");
  }

  // 3. Sync versioned installer links across all 9 localized READMEs
  const README_DOCS = [
    "README.md",
    "docs/README_ZH.md",
    "docs/README_ZH_HANT.md",
    "docs/README_JA.md",
    "docs/README_ES.md",
    "docs/README_KO.md",
    "docs/README_FR.md",
    "docs/README_DE.md",
    "docs/README_PT.md",
  ];
  for (const rel of README_DOCS) {
    const full = path.join(rootDir, rel);
    if (!existsSync(full)) continue;
    const prev = readFileSync(full, "utf8");
    const next = prev
      .replace(/\/releases\/download\/v[\d.]+\/LocalMCP-[\d.]+-/g, `/releases/download/v${ver}/LocalMCP-${ver}-`)
      .replace(/LocalMCP-[\d.]+-(win-x64\.msi|win-x64-setup\.exe|win-x64-portable\.zip|mac-arm64\.dmg)/g, `LocalMCP-${ver}-$1`);
    writeFileSync(full, next, "utf8");
  }

  // 4. Sync Official MCP Registry server.json
  const serverJsonPath = path.join(rootDir, "server.json");
  if (existsSync(serverJsonPath)) {
    const currentServer = JSON.parse(readFileSync(serverJsonPath, "utf8"));
    const syncedServer = buildServerManifestForVersion(currentServer, ver);
    writeFileSync(serverJsonPath, JSON.stringify(syncedServer, null, 2) + "\n", "utf8");
  }

  return ver;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const ver = syncVersionArtifacts();
  console.log(`Synced version v${ver} across version.json, server.json, badge, and README download links.`);
}
