"use strict";

const { execFileSync, execSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  buildBundledPackageManifest,
  copyPackagedMetaFiles,
  ensureCloudflaredBinary,
  ensureCuaDriverBinaries,
  ensureReleaseFrpcBinary,
  ensureReleaseTsfunnelBinary,
  installReproducibleProdDependencies,
} = require("./release-bins.cjs");

const ROOT_DIR = path.resolve(__dirname, "..", "..");
const RELEASE_DIR = path.join(ROOT_DIR, "dist-release");
const DISPLAY_NAME = "本地智控";
const ASCII_NAME = "LocalMCP";
const PKG_VERSION = process.env.LOCALMCP_BUILD_VERSION || JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8")).version || "0.0.2";

const ALLOWED_LINUX_TARGETS = new Set(["AppImage", "deb", "tar.gz", "dir"]);

function parseLinuxBuildArgs(argv = process.argv.slice(2), defaultArch = process.arch) {
  let arch = defaultArch === "arm64" ? "arm64" : "x64";
  let targets = ["AppImage", "deb"];
  let skipUi = false;
  let skipCua = false;
  let skipTsfunnel = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || "").trim();
    if (arg === "--skip-ui") {
      skipUi = true;
    } else if (arg === "--skip-cua") {
      skipCua = true;
    } else if (arg === "--skip-tsfunnel") {
      skipTsfunnel = true;
    } else if (arg === "--arch" && argv[i + 1]) {
      arch = String(argv[++i]).trim().toLowerCase();
    } else if (arg.startsWith("--arch=")) {
      arch = arg.slice("--arch=".length).trim().toLowerCase();
    } else if (arg === "--targets" && argv[i + 1]) {
      targets = String(argv[++i])
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith("--targets=")) {
      targets = arg
        .slice("--targets=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }

  if (arch === "amd64" || arch === "x86_64") arch = "x64";
  if (arch === "aarch64") arch = "arm64";
  if (arch !== "x64" && arch !== "arm64") {
    throw new Error(`Unsupported Linux arch: ${arch} (expected x64 or arm64)`);
  }

  const normalizedTargets = [];
  for (const raw of targets) {
    const lower = raw.toLowerCase();
    const mapped =
      lower === "appimage"
        ? "AppImage"
        : lower === "deb"
        ? "deb"
        : lower === "tar.gz" || lower === "targz"
        ? "tar.gz"
        : lower === "dir"
        ? "dir"
        : raw;
    if (!ALLOWED_LINUX_TARGETS.has(mapped)) {
      throw new Error(`Unsupported Linux target: ${raw} (allowed: AppImage, deb, tar.gz, dir)`);
    }
    if (!normalizedTargets.includes(mapped)) {
      normalizedTargets.push(mapped);
    }
  }
  if (normalizedTargets.length === 0) {
    normalizedTargets.push("AppImage", "deb");
  }

  return { arch, targets: normalizedTargets, skipUi, skipCua, skipTsfunnel };
}

function copyFileChecked(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required file: ${src}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function pruneNodeModules(modulesDir) {
  if (!fs.existsSync(modulesDir)) return { removedFiles: 0, removedDirs: 0 };
  const dropDirNames = new Set(["test", "tests", "__tests__", "docs", ".github", "example", "examples"]);
  const keepLegalRe = /^(?:license|notice)(?:[.\-_].*)?$/i;
  const dropFileRe = /(?:\.d\.[cm]?ts|\.map)$/i;
  const dropDocFileRe = /^(?:readme|changelog|history)(?:[.\-_].*)?$/i;
  let removedFiles = 0;
  let removedDirs = 0;

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (dropDirNames.has(entry.name.toLowerCase())) {
          fs.rmSync(full, { recursive: true, force: true });
          removedDirs += 1;
        } else {
          walk(full);
        }
      } else if (entry.isFile()) {
        if (keepLegalRe.test(entry.name)) continue;
        if (dropFileRe.test(entry.name) || dropDocFileRe.test(entry.name)) {
          fs.rmSync(full, { force: true });
          removedFiles += 1;
        }
      }
    }
  };
  walk(modulesDir);
  return { removedFiles, removedDirs };
}

function buildLinuxElectronBuilderConfig({
  stageDir,
  releaseDir = RELEASE_DIR,
  binDir,
  iconDir,
  version = PKG_VERSION,
  arch = "x64",
  targets = ["AppImage", "deb"],
  bundledBinaries = ["cloudflared", "frpc", "localmcp-tsfunnel", "cua-driver"],
}) {
  return {
    appId: "dev.localmcp.desktop",
    productName: ASCII_NAME,
    publish: null,
    asar: false,
    directories: {
      app: stageDir,
      output: releaseDir,
    },
    electronLanguages: ["en", "zh_CN", "zh_TW", "ja", "es", "ko", "fr", "de", "pt_BR", "pt_PT"],
    extraResources: [{ from: binDir, to: "bin", filter: bundledBinaries }],
    linux: {
      executableName: "local-mcp",
      category: "Development;Utility;",
      icon: iconDir,
      maintainer: "Tong Li <tongfeng5861@foxmail.com>",
      vendor: "LocalMCP",
      synopsis: "LocalMCP - Cross-platform MCP desktop client with smart tunneling",
      description:
        "Guarded stateless MCP server and desktop client with smart tunneling, remote /remote/chat workbench, and cross-agent orchestration.",
      desktop: {
        entry: {
          Name: ASCII_NAME,
          "Name[zh_CN]": DISPLAY_NAME,
          Comment: "LocalMCP Desktop Client",
          "Comment[zh_CN]": "本地智控 · LocalMCP 桌面客户端",
          StartupWMClass: ASCII_NAME,
          Categories: "Development;Utility;",
        },
      },
      target: targets.map((target) => ({ target, arch: [arch] })),
      artifactName: `${ASCII_NAME}-${version}-linux-${arch}.\${ext}`,
    },
    appImage: {
      license: path.join(stageDir, "LICENSE"),
    },
    deb: {
      packageName: "local-mcp",
      depends: [
        "libgtk-3-0",
        "libnotify4",
        "libnss3",
        "libxss1",
        "libxtst6",
        "xdg-utils",
        "libatspi2.0-0",
        "libuuid1",
        "libsecret-1-0",
      ],
    },
  };
}

function writeSha256Sums(releaseDir, fileNames, outputName = "SHA256SUMS-linux.txt") {
  const lines = [];
  for (const name of fileNames) {
    const full = path.join(releaseDir, name);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    const hash = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex").toLowerCase();
    lines.push(`${hash}  ${name}`);
  }
  const outPath = path.join(releaseDir, outputName);
  fs.writeFileSync(outPath, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
  return { outPath, count: lines.length, lines };
}

async function main() {
  if (process.platform !== "linux") {
    throw new Error("Linux release build must run on Linux.");
  }

  const opts = parseLinuxBuildArgs();
  console.log(`[linux-release] Target arch=${opts.arch}, targets=${opts.targets.join(",")}`);

  if (!opts.skipUi) {
    console.log("[linux-release] Building renderer UI and Web UI bundle...");
    execSync("npm run desktop:ui", { cwd: ROOT_DIR, stdio: "inherit", windowsHide: true });
    execSync("npm run ui:web", { cwd: ROOT_DIR, stdio: "inherit", windowsHide: true });
  } else {
    if (!fs.existsSync(path.join(ROOT_DIR, "desktop", "renderer-dist", "index.html"))) {
      throw new Error("--skip-ui specified, but desktop/renderer-dist/index.html does not exist.");
    }
    if (!fs.existsSync(path.join(ROOT_DIR, "src", "ui", "public-dist", ".build-meta.json"))) {
      throw new Error("--skip-ui specified, but src/ui/public-dist/.build-meta.json does not exist.");
    }
  }

  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const stageDir = path.join(RELEASE_DIR, "_linux-stage");
  const binDir = path.join(RELEASE_DIR, "_linux-extra-bin");
  const iconDir = path.join(RELEASE_DIR, "_linux-icons");
  const ebConfigPath = path.join(RELEASE_DIR, "_eb-linux.cjs");

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
  fs.rmSync(iconDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, "desktop"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(iconDir, { recursive: true });

  try {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
    const { prodPkg } = buildBundledPackageManifest({ rootDir: ROOT_DIR, productName: ASCII_NAME });
    prodPkg.version = PKG_VERSION;
    prodPkg.description = rootPkg.description || "LocalMCP Desktop Client";
    prodPkg.author = rootPkg.author || "Tong Li";
    prodPkg.homepage = rootPkg.homepage || "https://github.com/ssesweb/local-mcp";
    fs.writeFileSync(path.join(stageDir, "package.json"), JSON.stringify(prodPkg, null, 2), "utf8");
    copyPackagedMetaFiles(ROOT_DIR, stageDir);

    for (const rel of [
      "desktop/main.cjs",
      "desktop/device-icon.cjs",
      "desktop/mac-menu.cjs",
      "desktop/hot-updater.cjs",
      "desktop/migration.cjs",
      "desktop/perf-profile.cjs",
      "desktop/preload.cjs",
      "desktop/protocol-handler.cjs",
      "desktop/local-protocol.cjs",
      "desktop/runtime-manager.cjs",
      "desktop/tunnel-subdomain.cjs",
      "desktop/frp-helper.cjs",
      "desktop/tsfunnel-helper.cjs",
      "desktop/icon-gen.cjs",
    ]) {
      copyFileChecked(path.join(ROOT_DIR, rel), path.join(stageDir, rel));
    }

    fs.cpSync(path.join(ROOT_DIR, "desktop", "renderer-dist"), path.join(stageDir, "desktop", "renderer-dist"), {
      recursive: true,
    });
    fs.cpSync(path.join(ROOT_DIR, "src"), path.join(stageDir, "src"), { recursive: true });

    for (const forbidden of ["GUIDE.md", ".env"]) {
      if (fs.existsSync(path.join(stageDir, forbidden))) {
        throw new Error(`Refusing to package local private file: ${forbidden}`);
      }
    }

    console.log("[linux-release] Installing minimal production dependencies via npm ci...");
    installReproducibleProdDependencies({ rootDir: ROOT_DIR, destDir: stageDir });
    const pruned = pruneNodeModules(path.join(stageDir, "node_modules"));
    console.log(
      `[linux-release] Pruned ${pruned.removedFiles} non-runtime files and ${pruned.removedDirs} dirs from node_modules.`
    );

    const bundledBinaries = [];

    const cfSrc = await ensureCloudflaredBinary({ rootDir: ROOT_DIR, platform: "linux", arch: opts.arch });
    copyFileChecked(cfSrc, path.join(binDir, "cloudflared"));
    fs.chmodSync(path.join(binDir, "cloudflared"), 0o755);
    bundledBinaries.push("cloudflared");

    const frpcSrc = await ensureReleaseFrpcBinary({ rootDir: ROOT_DIR, platform: "linux", arch: opts.arch });
    copyFileChecked(frpcSrc, path.join(binDir, "frpc"));
    fs.chmodSync(path.join(binDir, "frpc"), 0o755);
    bundledBinaries.push("frpc");

    if (!opts.skipTsfunnel) {
      try {
        const tsfSrc = await ensureReleaseTsfunnelBinary({ rootDir: ROOT_DIR, platform: "linux", arch: opts.arch });
        copyFileChecked(tsfSrc, path.join(binDir, "localmcp-tsfunnel"));
        fs.chmodSync(path.join(binDir, "localmcp-tsfunnel"), 0o755);
        bundledBinaries.push("localmcp-tsfunnel");
      } catch (err) {
        console.warn(`[linux-release] Warning: skipping localmcp-tsfunnel (${err?.message || err})`);
      }
    }

    if (!opts.skipCua) {
      try {
        const cuaBins = await ensureCuaDriverBinaries({ rootDir: ROOT_DIR, platform: "linux", arch: opts.arch });
        for (const item of cuaBins) {
          copyFileChecked(item.full, path.join(binDir, item.name));
          fs.chmodSync(path.join(binDir, item.name), 0o755);
          if (!bundledBinaries.includes(item.name)) {
            bundledBinaries.push(item.name);
          }
        }
      } catch (err) {
        console.warn(`[linux-release] Warning: skipping cua-driver (${err?.message || err})`);
      }
    }

    const { createAppIconPng } = require("../icon-gen.cjs");
    for (const size of [512, 256, 128, 64, 48]) {
      fs.writeFileSync(path.join(iconDir, `${size}x${size}.png`), createAppIconPng(size, null));
    }

    const ebConfig = buildLinuxElectronBuilderConfig({
      stageDir,
      releaseDir: RELEASE_DIR,
      binDir,
      iconDir,
      version: PKG_VERSION,
      arch: opts.arch,
      targets: opts.targets,
      bundledBinaries,
    });
    fs.writeFileSync(
      ebConfigPath,
      `"use strict";\nmodule.exports = ${JSON.stringify(ebConfig, null, 2)};\n`,
      "utf8"
    );

    console.log(`[linux-release] Packaging Linux (${opts.targets.join(", ")}) via electron-builder...`);
    const ebBin = path.join(ROOT_DIR, "node_modules", ".bin", "electron-builder");
    execFileSync(ebBin, ["--linux", `--${opts.arch}`, "--publish", "never", "--config", ebConfigPath], {
      cwd: ROOT_DIR,
      stdio: "inherit",
      windowsHide: true,
    });

    const artifacts = fs
      .readdirSync(RELEASE_DIR)
      .filter((name) => new RegExp(`^${ASCII_NAME}-${PKG_VERSION.replace(/\./g, "\\.")}-linux-.*\\.(?:AppImage|deb|tar\\.gz)$`).test(name))
      .sort();
    if (artifacts.length > 0) {
      const sumRes = writeSha256Sums(RELEASE_DIR, artifacts);
      console.log(`[linux-release] Wrote ${sumRes.count} checksums to ${sumRes.outPath}`);
    }
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(iconDir, { recursive: true, force: true });
    fs.rmSync(ebConfigPath, { force: true });
  }
  console.log("[linux-release] Done! Output directory:", RELEASE_DIR);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[linux-release] Failed:", err);
    process.exit(1);
  });
}

module.exports = {
  buildLinuxElectronBuilderConfig,
  parseLinuxBuildArgs,
  writeSha256Sums,
};
