import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  applyLinuxAutostartSetting,
  buildLinuxAppImageUpdateScript,
  buildLinuxAutostartDesktopEntry,
  buildLinuxUninstallScript,
  getLinuxAutostartFilePath,
  validateSafeLinuxAppImage,
} = require("../../desktop/hot-updater.cjs");
const {
  buildLinuxElectronBuilderConfig,
  parseLinuxBuildArgs,
  writeSha256Sums,
} = require("../../desktop/build/build-release-linux.cjs");
const { RuntimeManager } = require("../../desktop/runtime-manager.cjs");

test("Linux XDG autostart helper creates, updates, and removes .desktop entry", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-xdg-test-"));
  try {
    const customConfig = path.join(tmpHome, "xdg-cfg");
    const env = { XDG_CONFIG_HOME: customConfig };
    const expectedPath = getLinuxAutostartFilePath({ env, homedir: tmpHome });
    assert.equal(expectedPath, path.posix.join(customConfig, "autostart", "local-mcp.desktop"));

    const enableRes = applyLinuxAutostartSetting({
      enabled: true,
      silentStartup: true,
      execPath: "/home/tester/.local/bin/LocalMCP.AppImage",
      env,
      homedir: tmpHome,
    });
    assert.equal(enableRes.ok, true);
    assert.equal(fs.existsSync(expectedPath), true);
    const content = fs.readFileSync(expectedPath, "utf8");
    assert.match(content, /^\[Desktop Entry\]/m);
    assert.match(content, /^Exec=\/home\/tester\/\.local\/bin\/LocalMCP\.AppImage --silent$/m);

    const disableRes = applyLinuxAutostartSetting({
      enabled: false,
      env,
      homedir: tmpHome,
    });
    assert.equal(disableRes.ok, true);
    assert.equal(fs.existsSync(expectedPath), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("buildLinuxAutostartDesktopEntry quotes paths containing spaces", () => {
  const entry = buildLinuxAutostartDesktopEntry({
    execPath: "/home/user/My Apps/LocalMCP.AppImage",
    silentStartup: false,
  });
  assert.match(entry, /^Exec="\/home\/user\/My Apps\/LocalMCP\.AppImage"$/m);
});

test("validateSafeLinuxAppImage enforces .AppImage suffix and safe parents", () => {
  const { isBinaryUpdateAssetUrl } = require("../../src/core/update-download.cjs");
  assert.equal(isBinaryUpdateAssetUrl("https://dl.localmcp.net/releases/download/v0.3.0/LocalMCP-0.3.0-linux-x86_64.AppImage"), true);
  assert.equal(isBinaryUpdateAssetUrl("https://dl.localmcp.net/releases/download/v0.3.0/LocalMCP-0.3.0-linux-amd64.deb"), true);
  assert.equal(validateSafeLinuxAppImage("/home/user/.local/bin/LocalMCP.AppImage").ok, true);
  assert.equal(validateSafeLinuxAppImage("/home/user/LocalMCP.deb").ok, false);
  assert.equal(validateSafeLinuxAppImage("/usr/bin/LocalMCP.AppImage").ok, false);
  assert.equal(validateSafeLinuxAppImage("/LocalMCP.AppImage").ok, false);
});

test("Linux updater and uninstaller scripts contain atomic staging, safety guards, and valid POSIX syntax", () => {
  const upd = buildLinuxAppImageUpdateScript();
  assert.match(upd, /chmod 755/);
  assert.match(upd, /__MCP_UPD_TARGET/);
  assert.match(upd, /--hot-relaunch/);

  const uninst = buildLinuxUninstallScript();
  assert.match(uninst, /__MCP_UNINST_APPIMAGE/);
  assert.match(uninst, /__MCP_UNINST_AUTOSTART/);
  assert.match(uninst, /DATA_BASE/);

  if (process.platform !== "win32" && fs.existsSync("/bin/sh")) {
    for (const [label, src] of [
      ["buildLinuxAppImageUpdateScript", upd],
      ["buildLinuxUninstallScript", uninst],
    ]) {
      const syn = spawnSync("/bin/sh", ["-n", "-s"], { input: src, encoding: "utf8" });
      assert.equal(syn.status, 0, `${label} failed sh -n: ${syn.stderr}`);
    }
  }
});

test("Linux build script arg parsing, desktop module completeness, electron-builder config, and SHA256SUMS", () => {
  const parsed = parseLinuxBuildArgs(["--arch", "amd64", "--targets=appimage,deb,tar.gz", "--skip-ui"], "x64");
  assert.equal(parsed.arch, "x64");
  assert.deepEqual(parsed.targets, ["AppImage", "deb", "tar.gz"]);
  assert.equal(parsed.skipUi, true);

  const armParsed = parseLinuxBuildArgs(["--arch=aarch64", "--targets", "dir"], "x64");
  assert.equal(armParsed.arch, "arm64");
  assert.deepEqual(armParsed.targets, ["dir"]);

  const linuxReleaseSrc = fs.readFileSync(path.resolve("desktop/build/build-release-linux.cjs"), "utf8");
  const desktopCjsFiles = fs
    .readdirSync(path.resolve("desktop"), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".cjs"))
    .map((e) => `desktop/${e.name}`);
  for (const rel of desktopCjsFiles) {
    assert.ok(linuxReleaseSrc.includes(`"${rel}"`), `${rel} missing from desktop/build/build-release-linux.cjs`);
  }

  const cfg = buildLinuxElectronBuilderConfig({
    stageDir: "/tmp/stage",
    releaseDir: "/tmp/out",
    binDir: "/tmp/bin",
    iconDir: "/tmp/icons",
    version: "0.2.10",
    arch: "x64",
    targets: ["AppImage", "deb"],
  });
  assert.equal(cfg.asar, false);
  assert.equal(cfg.linux.executableName, "local-mcp");
  assert.equal(cfg.linux.artifactName, "LocalMCP-0.2.10-linux-x64.${ext}");
  assert.equal(cfg.linux.desktop.entry.StartupWMClass, "LocalMCP");
  assert.ok(cfg.linux.description.includes("/remote/chat"));
  for (const lang of ["en", "zh_CN", "zh_TW", "ja", "es", "ko", "fr", "de", "pt_BR"]) {
    assert.ok(cfg.electronLanguages.includes(lang), `electronLanguages missing ${lang}`);
  }
  assert.ok(cfg.extraResources[0].filter.includes("localmcp-tsfunnel"));
  assert.deepEqual(cfg.linux.target, [
    { target: "AppImage", arch: ["x64"] },
    { target: "deb", arch: ["x64"] },
  ]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-sha-test-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "LocalMCP-0.2.10-linux-x64.AppImage"), "fake-appimage-bytes");
    const res = writeSha256Sums(tmpDir, ["LocalMCP-0.2.10-linux-x64.AppImage"]);
    assert.equal(res.count, 1);
    const content = fs.readFileSync(res.outPath, "utf8").trim();
    assert.match(content, /^[0-9a-f]{64}  LocalMCP-0\.2\.10-linux-x64\.AppImage$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("RuntimeManager pickPlatformDownloadUrl selects Linux assets on Linux", () => {
  if (process.platform !== "linux") return;
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-rt-linux-"));
  try {
    const rt = new RuntimeManager(path.resolve("."), { dataDir: tmpData });
    const downloads = {
      winSetup: "https://example.com/win.msi",
      macDmg: "https://example.com/mac.dmg",
      linuxAppImage: "https://example.com/LocalMCP-0.2.10-linux-x64.AppImage",
      linuxDeb: "https://example.com/LocalMCP-0.2.10-linux-x64.deb",
      linuxArm64AppImage: "https://example.com/LocalMCP-0.2.10-linux-arm64.AppImage",
    };
    const picked = rt.pickPlatformDownloadUrl(downloads, "https://example.com/fallback");
    if (process.arch === "arm64") {
      assert.equal(picked, downloads.linuxArm64AppImage);
    } else {
      assert.equal(picked, downloads.linuxAppImage);
    }
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("RuntimeManager isNodeBinarySupported validates Node >= 24, caches result, and rejects missing/old binaries", () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-rt-nodever-"));
  try {
    const rt = new RuntimeManager(path.resolve("."), { dataDir: tmpData });
    assert.equal(rt.isNodeBinarySupported("", 24), false);
    assert.equal(rt.isNodeBinarySupported(path.join(tmpData, "does-not-exist-node"), 24), false);
    assert.equal(rt.isNodeBinarySupported(process.execPath, 24), true);
    assert.equal(rt.isNodeBinarySupported(process.execPath, 999), false);

    // Cached entry avoids re-exec and honors minMajor comparison
    const fakeBin = path.join(tmpData, "fake-old-node");
    fs.writeFileSync(fakeBin, "stub", "utf8");
    rt._nodeMajorCache.set(fakeBin, 22);
    assert.equal(rt.isNodeBinarySupported(fakeBin, 24), false);
    assert.equal(rt.isNodeBinarySupported(fakeBin, 22), true);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("desktop/main.cjs handles Linux frameless window and tray-less quit fallback", () => {
  const mainSrc = fs.readFileSync(path.resolve("desktop/main.cjs"), "utf8");
  assert.match(mainSrc, /frame:\s*process\.platform !== "linux"/);
  assert.match(mainSrc, /if\s*\(process\.platform === "linux" && !this\.tray\)/);
  assert.match(mainSrc, /System tray unavailable:/);
});

test("scripts/install-linux.sh passes syntax check and supports isolated --local --no-launch install", () => {
  const scriptPath = path.resolve("scripts/install-linux.sh");
  const scriptSrc = fs.readFileSync(scriptPath, "utf8");
  assert.match(scriptSrc, /SHA256SUMS\.txt/);
  assert.match(scriptSrc, /--local/);
  assert.match(scriptSrc, /--no-launch/);

  if (process.platform === "linux" && fs.existsSync("/bin/bash")) {
    const syn = spawnSync("/bin/bash", ["-n", scriptPath], { encoding: "utf8" });
    assert.equal(syn.status, 0, `install-linux.sh failed bash -n: ${syn.stderr}`);

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-inst-linux-"));
    try {
      const fakeApp = path.join(tmpHome, "LocalMCP-0.3.0-linux-x86_64.AppImage");
      fs.writeFileSync(fakeApp, "#!/bin/sh\necho ok\n", { mode: 0o755 });
      const res = spawnSync("/bin/bash", [scriptPath, "--local", fakeApp, "--no-launch"], {
        env: { ...process.env, HOME: tmpHome, XDG_DATA_HOME: path.join(tmpHome, ".local", "share") },
        encoding: "utf8",
      });
      assert.equal(res.status, 0, `install-linux.sh --local failed: ${res.stderr}`);
      const installedBin = path.join(tmpHome, ".local", "bin", "LocalMCP.AppImage");
      const desktopFile = path.join(tmpHome, ".local", "share", "applications", "local-mcp.desktop");
      assert.equal(fs.existsSync(installedBin), true);
      assert.equal(fs.existsSync(desktopFile), true);
      assert.match(fs.readFileSync(desktopFile, "utf8"), /StartupWMClass=LocalMCP/);

      const missingRes = spawnSync("/bin/bash", [scriptPath, "--local", path.join(tmpHome, "missing.AppImage"), "--no-launch"], {
        env: { ...process.env, HOME: tmpHome },
        encoding: "utf8",
      });
      assert.notEqual(missingRes.status, 0);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }
});
