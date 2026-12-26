import "../src/core/require-node24.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildWebUi } from "./build-web-ui.mjs";
import { computeUiSourceDigest } from "../src/ui/static-assets.js";

const DEFAULT_ROOT = fileURLToPath(new URL("../", import.meta.url));

const STATIC_PUBLIC_COPY_LIST = Object.freeze([
  "fonts/chakra-petch-500.woff2",
  "fonts/chakra-petch-600.woff2",
  "fonts/chakra-petch-700.woff2",
  "icon.svg",
  "favicon.png",
  "favicon.ico",
  "manifest.json",
  "presets/cloud.png",
  "presets/linux.png",
  "presets/mac.png",
  "presets/server.png",
  "presets/windows.png",
]);

const CONNECT_HTML_SUPPLEMENT_ASSETS = Object.freeze([
  "theme-init.js",
  "fonts/chakra-petch-500.woff2",
  "fonts/chakra-petch-600.woff2",
  "fonts/chakra-petch-700.woff2",
  "icon.svg",
  "favicon.png",
  "favicon.ico",
]);

const BUNDLED_DIST_ASSETS = Object.freeze([
  "app.js",
  "workspace-kit.js",
  "interaction-kit.js",
  "styles.css",
  "theme-init.js",
]);

function copyFileEnsured(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return fs.statSync(dest).size;
}

function listFilesRecursiveSorted(baseDir, relPrefix = "") {
  if (!fs.existsSync(baseDir)) return [];
  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(baseDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursiveSorted(full, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

function compactConnectHtml(connectSrc) {
  if (!fs.existsSync(connectSrc)) {
    throw new Error(`Missing Android shell onboarding page: ${connectSrc}`);
  }
  const connectCompact = fs
    .readFileSync(connectSrc, "utf8")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  return Buffer.from(connectCompact, "utf8");
}

function isWebBundleFresh({ publicDir, publicDistDir, uiDir }) {
  const metaPath = path.join(publicDistDir, ".build-meta.json");
  if (!fs.existsSync(metaPath)) return false;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const expected = computeUiSourceDigest({ publicDir, uiDir });
    if (meta?.sourceDigest !== expected) return false;
    for (const rel of ["index.html", ...BUNDLED_DIST_ASSETS]) {
      if (!fs.existsSync(path.join(publicDistDir, rel))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function buildUnifiedUiForAndroid(root, { silent = false } = {}) {
  const stdio = silent ? "ignore" : "inherit";
  const clientCoreBuildScript = path.join(root, "packages", "client-core", "scripts", "build.mjs");
  execFileSync(process.execPath, [clientCoreBuildScript], {
    cwd: root,
    stdio,
  });

  const unifiedDir = path.join(root, "packages", "unified-ui");
  const viteBinCandidates = [
    path.join(unifiedDir, "node_modules", "vite", "bin", "vite.js"),
    path.join(root, "node_modules", "vite", "bin", "vite.js"),
  ];
  const viteBin = viteBinCandidates.find((candidate) => fs.existsSync(candidate));
  if (viteBin) {
    execFileSync(process.execPath, [viteBin, "build"], {
      cwd: unifiedDir,
      stdio,
    });
  } else {
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(npmCmd, ["--prefix", unifiedDir, "run", "build"], {
      cwd: root,
      stdio,
      shell: process.platform === "win32",
    });
  }
}

export function resolveAndroidUiMode(argv = process.argv.slice(2), env = process.env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || "").trim();
    if (arg === "--ui" && argv[i + 1]) {
      return String(argv[i + 1]).trim().toLowerCase() === "unified" ? "unified" : "legacy";
    }
    if (arg.startsWith("--ui=")) {
      return arg.slice("--ui=".length).trim().toLowerCase() === "unified" ? "unified" : "legacy";
    }
  }
  if (String(env?.LOCALMCP_ANDROID_UI || "").trim().toLowerCase() === "unified") {
    return "unified";
  }
  return "legacy";
}

async function syncUnifiedAndroidAssets({ root, autoBuild, silent }) {
  const publicDir = path.join(root, "src", "ui", "public");
  const shellSrcDir = path.join(root, "android", "shell-src");
  const unifiedDistDir = path.join(root, "packages", "unified-ui", "dist");
  const outDir = path.join(root, "android", "app", "src", "main", "assets", "web");

  if (autoBuild) {
    buildUnifiedUiForAndroid(root, { silent });
  }
  const indexSrc = path.join(unifiedDistDir, "index.html");
  if (!fs.existsSync(indexSrc)) {
    throw new Error(
      `Missing packages/unified-ui/dist/index.html; run \`npm --prefix packages/unified-ui run build\` first.`
    );
  }

  const stageDir = `${outDir}.staging-${process.pid}`;
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  const filesManifest = [];
  const hasher = createHash("sha256");

  try {
    const recordCopied = (relTarget, size, buf = null) => {
      const normalized = relTarget.replace(/\\/g, "/");
      filesManifest.push({ path: normalized, bytes: size });
      hasher.update(normalized);
      hasher.update("\0");
      hasher.update(buf || fs.readFileSync(path.join(stageDir, normalized)));
      hasher.update("\0");
    };

    const distFiles = listFilesRecursiveSorted(unifiedDistDir);
    for (const rel of distFiles) {
      const src = path.join(unifiedDistDir, rel);
      const dest = path.join(stageDir, rel);
      if (rel === "index.html") {
        // Normalize root-relative /assets/ so deep-linked /remote/chat/<dev>/<eng>/session/<id> resolves cleanly
        const normalizedHtml = fs
          .readFileSync(src, "utf8")
          .replace(/(\b(?:src|href)=["'])\.\/assets\//g, "$1/assets/");
        const htmlBuf = Buffer.from(normalizedHtml, "utf8");
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, htmlBuf);
        recordCopied(rel, htmlBuf.length, htmlBuf);
      } else {
        const sz = copyFileEnsured(src, dest);
        recordCopied(rel, sz);
      }
    }

    const connectBuf = compactConnectHtml(path.join(shellSrcDir, "connect.html"));
    fs.writeFileSync(path.join(stageDir, "connect.html"), connectBuf);
    recordCopied("connect.html", connectBuf.length, connectBuf);

    for (const rel of CONNECT_HTML_SUPPLEMENT_ASSETS) {
      const targetRel = path.posix.join("assets", rel);
      const dest = path.join(stageDir, targetRel);
      if (fs.existsSync(dest)) continue;
      const src = path.join(publicDir, rel);
      if (!fs.existsSync(src)) {
        throw new Error(`Missing connect.html static dependency: ${src}`);
      }
      const sz = copyFileEnsured(src, dest);
      recordCopied(targetRel, sz);
    }

    const totalBytes = filesManifest.reduce((sum, item) => sum + item.bytes, 0);
    const bundleDigest = hasher.digest("hex").slice(0, 16);
    const meta = {
      uiMode: "unified",
      sourceDigest: bundleDigest,
      bundleDigest,
      syncedAt: new Date().toISOString(),
      fileCount: filesManifest.length,
      totalBytes,
      files: filesManifest,
    };
    fs.writeFileSync(
      path.join(stageDir, ".android-assets-meta.json"),
      JSON.stringify(meta, null, 2) + "\n",
      "utf8"
    );

    fs.mkdirSync(path.dirname(outDir), { recursive: true });
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.renameSync(stageDir, outDir);

    if (!silent) {
      console.log(
        `Synced Android unified-ui web assets -> ${path.relative(root, outDir)} (${filesManifest.length} files, ${(totalBytes / 1024).toFixed(1)} KB, digest=${bundleDigest})`
      );
    }
    return { outDir, ...meta };
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

export async function syncAndroidAssets({
  rootDir = DEFAULT_ROOT,
  autoBuild = true,
  silent = false,
  uiMode,
} = {}) {
  const root = path.resolve(rootDir);
  const effectiveMode = uiMode || resolveAndroidUiMode();
  if (effectiveMode === "unified") {
    return syncUnifiedAndroidAssets({ root, autoBuild, silent });
  }

  const uiDir = path.join(root, "src", "ui");
  const publicDir = path.join(uiDir, "public");
  const publicDistDir = path.join(uiDir, "public-dist");
  const shellSrcDir = path.join(root, "android", "shell-src");
  const outDir = path.join(root, "android", "app", "src", "main", "assets", "web");

  if (!isWebBundleFresh({ publicDir, publicDistDir, uiDir })) {
    if (!autoBuild) {
      throw new Error("Missing or stale src/ui/public-dist bundle; run `npm run ui:web` first.");
    }
    await buildWebUi({ silent });
  }

  const stageDir = `${outDir}.staging-${process.pid}`;
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  const filesManifest = [];
  const hasher = createHash("sha256");

  try {
    const recordCopied = (relTarget, size, buf = null) => {
      const normalized = relTarget.replace(/\\/g, "/");
      filesManifest.push({ path: normalized, bytes: size });
      hasher.update(normalized);
      hasher.update("\0");
      hasher.update(buf || fs.readFileSync(path.join(stageDir, normalized)));
      hasher.update("\0");
    };

    const indexSrc = path.join(publicDistDir, "index.html");
    const indexSize = copyFileEnsured(indexSrc, path.join(stageDir, "index.html"));
    recordCopied("index.html", indexSize);

    const connectBuf = compactConnectHtml(path.join(shellSrcDir, "connect.html"));
    fs.writeFileSync(path.join(stageDir, "connect.html"), connectBuf);
    recordCopied("connect.html", connectBuf.length, connectBuf);

    for (const rel of BUNDLED_DIST_ASSETS) {
      const src = path.join(publicDistDir, rel);
      if (!fs.existsSync(src)) {
        throw new Error(`Missing bundled web asset: ${src}`);
      }
      const targetRel = path.posix.join("assets", rel);
      const sz = copyFileEnsured(src, path.join(stageDir, targetRel));
      recordCopied(targetRel, sz);
    }

    try {
      const distMeta = JSON.parse(fs.readFileSync(path.join(publicDistDir, ".build-meta.json"), "utf8"));
      const extraFiles = Array.isArray(distMeta?.extraFiles) ? distMeta.extraFiles : [];
      for (const rawRel of extraFiles) {
        const rel = String(rawRel || "").replace(/\\/g, "/").replace(/^\/+/, "");
        if (!rel || BUNDLED_DIST_ASSETS.includes(rel)) continue;
        const src = path.join(publicDistDir, rel);
        if (!fs.existsSync(src)) continue;
        const targetRel = path.posix.join("assets", rel);
        const sz = copyFileEnsured(src, path.join(stageDir, targetRel));
        recordCopied(targetRel, sz);
      }
    } catch {}

    for (const rel of STATIC_PUBLIC_COPY_LIST) {
      const src = path.join(publicDir, rel);
      if (!fs.existsSync(src)) {
        throw new Error(`Missing static web asset: ${src}`);
      }
      const targetRel = path.posix.join("assets", rel);
      const sz = copyFileEnsured(src, path.join(stageDir, targetRel));
      recordCopied(targetRel, sz);
    }

    const totalBytes = filesManifest.reduce((sum, item) => sum + item.bytes, 0);
    const sourceDigest = computeUiSourceDigest({ publicDir, uiDir });
    const bundleDigest = hasher.digest("hex").slice(0, 16);
    const meta = {
      sourceDigest,
      bundleDigest,
      syncedAt: new Date().toISOString(),
      fileCount: filesManifest.length,
      totalBytes,
      files: filesManifest,
    };
    fs.writeFileSync(
      path.join(stageDir, ".android-assets-meta.json"),
      JSON.stringify(meta, null, 2) + "\n",
      "utf8"
    );

    fs.mkdirSync(path.dirname(outDir), { recursive: true });
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.renameSync(stageDir, outDir);

    if (!silent) {
      console.log(
        `Synced Android web assets -> ${path.relative(root, outDir)} (${filesManifest.length} files, ${(totalBytes / 1024).toFixed(1)} KB, digest=${bundleDigest})`
      );
    }
    return { outDir, ...meta };
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  await syncAndroidAssets({
    autoBuild: !process.argv.includes("--no-build"),
    silent: process.argv.includes("--silent"),
    uiMode: resolveAndroidUiMode(),
  });
}
