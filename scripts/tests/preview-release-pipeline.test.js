import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { parseWindowsVersionParts } = require("../../desktop/build/build-release.cjs");
const { buildBundledPackageManifest, getCuaDriverAssetInfo, getPackagedBinVersions } = require("../../desktop/build/release-bins.cjs");

test("Linux release notes only advertise published desktop assets", async () => {
  const { buildPreviewReleaseNotesMarkdown, buildReleaseNotesMarkdown } = await import("../format-release-notes.mjs");
  const stable = buildReleaseNotesMarkdown({ tagName: "v1.2.3" });
  assert.match(stable, /LocalMCP-1\.2\.3-linux-x64\.AppImage/);
  assert.match(stable, /LocalMCP-1\.2\.3-linux-x64\.deb/);
  const linux = buildPreviewReleaseNotesMarkdown({ variant: "archive", previewVersion: "1.2.3-beta.1", targets: ["linux"] });
  assert.match(linux, /LocalMCP-1\.2\.3-beta\.1-linux-x64\.AppImage/);
  assert.match(linux, /LocalMCP-1\.2\.3-beta\.1-linux-x64\.deb/);
  assert.doesNotMatch(linux.split("<details>")[0], /Windows x64/);
  const oldRolling = buildPreviewReleaseNotesMarkdown({ variant: "rolling", previewVersion: "1.2.3-beta.1", targets: ["win"] });
  assert.doesNotMatch(oldRolling.split("<details>")[0], /Linux x64/);
  const rolling = buildPreviewReleaseNotesMarkdown({ variant: "rolling", previewVersion: "1.2.3-beta.2", targets: ["win"], versionMeta: { downloads: { linuxAppImage: "https://example.com/old.AppImage" } } });
  assert.match(rolling.split("<details>")[0], /LocalMCP-preview-linux-x64\.AppImage/);
});

test("parseWindowsVersionParts maps stable and SemVer 2.0 phased prereleases into monotonic 4-part Windows numeric versions", () => {
  assert.deepEqual(parseWindowsVersionParts("0.2.10"), {
    numeric: "0.2.10.0",
    buildNumber: "",
  });
  assert.deepEqual(parseWindowsVersionParts("0.3.0-alpha.1"), {
    numeric: "0.3.0.1001",
    buildNumber: "1001",
  });
  assert.deepEqual(parseWindowsVersionParts("0.3.0-beta.1"), {
    numeric: "0.3.0.2001",
    buildNumber: "2001",
  });
  assert.deepEqual(parseWindowsVersionParts("0.3.0-beta.10"), {
    numeric: "0.3.0.2010",
    buildNumber: "2010",
  });
  assert.deepEqual(parseWindowsVersionParts("0.3.0-rc.2"), {
    numeric: "0.3.0.3002",
    buildNumber: "3002",
  });
  assert.deepEqual(parseWindowsVersionParts("0.3.0-preview.42"), {
    numeric: "0.3.0.42",
    buildNumber: "42",
  });
  assert.deepEqual(parseWindowsVersionParts("v0.3.0-preview.70000"), {
    numeric: "0.3.0.65535",
    buildNumber: "65535",
  });
});

test("buildBundledPackageManifest honors versionOverride without mutating repository package.json", () => {
  const repoPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const { prodPkg } = buildBundledPackageManifest({
    rootDir: REPO_ROOT,
    electronVersion: "45.6.0",
    versionOverride: "0.3.0-preview.99",
  });
  assert.equal(prodPkg.version, "0.3.0-preview.99");
  assert.equal(prodPkg.localmcpRuntime.electronVersion, "45.6.0");
  assert.equal(prodPkg.localmcpRuntime.electronMajor, "45");
  const repoPkgAfter = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(repoPkgAfter.version, repoPkg.version);
});

test("release-bins pins cua-driver 0.81.1 and covers Windows, macOS, and Linux assets", () => {
  const bins = getPackagedBinVersions();
  assert.equal(bins.cuaDriver, "0.81.1");

  const winX64 = getCuaDriverAssetInfo("win32", "x64");
  assert.equal(winX64.filename, "cua-driver-rs-0.81.1-windows-x86_64-binary.zip");
  assert.deepEqual(winX64.wantedFiles, ["cua-driver.exe", "cua-driver-uia.exe"]);
  assert.equal(
    winX64.url,
    "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.81.1/cua-driver-rs-0.81.1-windows-x86_64-binary.zip"
  );

  const winArm = getCuaDriverAssetInfo("win32", "arm64");
  assert.equal(winArm.filename, "cua-driver-rs-0.81.1-windows-arm64-binary.zip");
  assert.deepEqual(winArm.wantedFiles, ["cua-driver.exe", "cua-driver-uia.exe"]);

  const macArm = getCuaDriverAssetInfo("darwin", "arm64");
  assert.equal(macArm.filename, "cua-driver-rs-0.81.1-darwin-universal-binary.tar.gz");
  assert.deepEqual(macArm.wantedFiles, ["cua-driver"]);
  assert.equal(
    macArm.url,
    "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.81.1/cua-driver-rs-0.81.1-darwin-universal-binary.tar.gz"
  );

  const linuxX64 = getCuaDriverAssetInfo("linux", "x64");
  assert.equal(linuxX64.filename, "cua-driver-rs-0.81.1-linux-x86_64-binary.tar.gz");
  assert.deepEqual(linuxX64.wantedFiles, ["cua-driver"]);

  const linuxArm = getCuaDriverAssetInfo("linux", "arm64");
  assert.equal(linuxArm.filename, "cua-driver-rs-0.81.1-linux-arm64-binary.tar.gz");
  assert.deepEqual(linuxArm.wantedFiles, ["cua-driver"]);
});

test("buildBundledPackageManifest fails closed without installed electron and rejects range versions", () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "localmcp-electron-version-"));
  try {
    writeFileSync(
      path.join(tmpRoot, "package.json"),
      JSON.stringify({
        name: "local-mcp",
        version: "0.2.11",
        license: "Apache-2.0",
        dependencies: { dotenv: "^16.5.0" },
        devDependencies: { electron: "^45.5.0" },
      }),
      "utf8"
    );
    assert.throws(
      () => buildBundledPackageManifest({ rootDir: tmpRoot }),
      /Cannot resolve exact packaged Electron version/
    );
    assert.throws(
      () => buildBundledPackageManifest({ rootDir: tmpRoot, electronVersion: "^45.5.0" }),
      /Invalid exact Electron version/
    );
    const explicit = buildBundledPackageManifest({ rootDir: tmpRoot, electronVersion: "45.6.1" });
    assert.equal(explicit.electronVersion, "45.6.1");
    assert.equal(explicit.prodPkg.localmcpRuntime.electronVersion, "45.6.1");
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("version.json downloads expose app-delta and manifest URLs alongside full releases", () => {
  const repoPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const vj = JSON.parse(readFileSync(path.join(REPO_ROOT, "version.json"), "utf8"));
  const ver = String(repoPkg.version || "").trim();
  const base = `https://github.com/ssesweb/local-mcp/releases/download/v${ver}`;
  assert.equal(vj.downloads.appDeltaZip, `${base}/LocalMCP-${ver}-app.zip`);
  assert.equal(vj.downloads.appManifest, `${base}/LocalMCP-app-manifest.json`);
});

test("version sync excludes Linux downloads for old stable releases and prereleases", async () => {
  const { syncVersionArtifacts } = await import("../sync-version.js");
  const root = mkdtempSync(path.join(os.tmpdir(), "localmcp-linux-version-"));
  try {
    for (const version of ["0.3.0", "0.3.1-beta.3", "0.3.1", "0.4.0"]) {
      writeFileSync(path.join(root, "package.json"), JSON.stringify({ version, repository: { url: "https://github.com/ssesweb/local-mcp.git" } }));
      writeFileSync(path.join(root, "version.json"), "{}");
      syncVersionArtifacts({ rootDir: root, env: {} });
      const { downloads } = JSON.parse(readFileSync(path.join(root, "version.json"), "utf8"));
      if (version === "0.3.0" || version.includes("-")) {
        assert.equal(downloads.linuxAppImage, undefined);
        assert.equal(downloads.linuxDeb, undefined);
      } else {
        assert.equal(downloads.linuxAppImage, `https://github.com/ssesweb/local-mcp/releases/download/v${version}/LocalMCP-${version}-linux-x64.AppImage`);
        assert.equal(downloads.linuxDeb, `https://github.com/ssesweb/local-mcp/releases/download/v${version}/LocalMCP-${version}-linux-x64.deb`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scripts/pack-npm.js applies LOCALMCP_BUILD_VERSION only in temporary CLI package directory", () => {
  const repoPkgBefore = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const outDir = execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "pack-npm.js")], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      LOCALMCP_BUILD_VERSION: "0.3.0-preview.123",
    },
  }).trim();
  try {
    assert.ok(outDir && existsSync(path.join(outDir, "package.json")), "Expected packed CLI directory");
    const cliPkg = JSON.parse(readFileSync(path.join(outDir, "package.json"), "utf8"));
    assert.equal(cliPkg.name, "localmcp-cli");
    assert.equal(cliPkg.version, "0.3.0-preview.123");
    const repoPkgAfter = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    assert.equal(repoPkgAfter.version, repoPkgBefore.version);
  } finally {
    if (outDir && existsSync(outDir)) {
      rmSync(outDir, { recursive: true, force: true });
    }
  }
});

test("preview-release.yml & release.yml cover all 4 platforms, lock npm --tag preview via OIDC, keep prerelease isolated, and avoid duplicate Android pushes", () => {
  const previewWf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "preview-release.yml"), "utf8");
  const releaseWf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.match(previewWf, /^  workflow_call:/m);
  assert.match(previewWf, /^  workflow_dispatch:/m);
  assert.doesNotMatch(previewWf, /^  push:/m, "preview-release.yml should be invoked via release.yml on preview push to avoid duplicate runs");
  assert.match(previewWf, /cancel-in-progress:\s*true/);
  assert.match(previewWf, /contents:\s*write/);
  assert.match(previewWf, /LocalMCP-android-preview\.apk/);
  assert.match(previewWf, /LocalMCP-preview-win-x64\.msi/);
  assert.match(previewWf, /LocalMCP-preview-win-x64-portable\.zip/);
  assert.match(previewWf, /LocalMCP-preview-mac-arm64\.dmg/);
  assert.match(previewWf, /LocalMCP-preview-mac-arm64\.zip/);
  assert.match(previewWf, /SHA256SUMS-preview\.txt/);
  assert.match(previewWf, /preview-version\.json/);
  assert.match(previewWf, /npm run desktop:ui\s*\n\s*npm run ui:web\s*\n\s*npm run check/);
  assert.match(previewWf, /prerelease_stage:/);
  assert.match(previewWf, /prerelease_version:/);
  assert.match(previewWf, /\^\[\s*0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+-\(alpha\|beta\|rc\)\\\.\[1-9\]\[0-9\]\*\$/);
  assert.match(previewWf, /generate-android-version\.mjs --compute-code/);
  assert.match(previewWf, /refs\/tags\/\$\{ARCHIVE_TAG\}:refs\/tags\/\$\{ARCHIVE_TAG\}/);
  assert.match(previewWf, /refs\/tags\/preview:refs\/tags\/preview/);
  assert.match(previewWf, /--prerelease/);
  assert.doesNotMatch(previewWf, /gh release (?:create|edit)[^\n]*--latest/);
  assert.match(previewWf, /npx localmcp-cli@preview/);
  assert.match(previewWf, /\btargets:/);
  assert.match(previewWf, /\brun_android:/);
  assert.match(previewWf, /\brun_win:/);
  assert.match(previewWf, /\brun_mac:/);
  assert.match(previewWf, /\brun_npm:/);
  assert.match(previewWf, /needs\.prepare\.outputs\.run_android\s*==\s*'true'/);
  assert.match(previewWf, /needs\.prepare\.outputs\.run_win\s*==\s*'true'/);
  assert.match(previewWf, /needs\.prepare\.outputs\.run_mac\s*==\s*'true'/);
  assert.match(previewWf, /needs\.prepare\.outputs\.run_npm\s*==\s*'true'/);
  assert.match(previewWf, /always\(\) && inputs\.dry_run != true && needs\.prepare\.result == 'success'/);
  assert.match(previewWf, /platformVersions/);
  assert.match(previewWf, /node scripts\/pack-app-delta\.mjs --app-dir/);
  assert.match(previewWf, /LocalMCP-\$\{PREVIEW_VERSION\}-app\.zip/);
  assert.match(previewWf, /LocalMCP-app-manifest\.json/);
  assert.match(previewWf, /archiveDownloads\.appDeltaZip/);
  assert.match(previewWf, /archiveDownloads\.appManifest/);
  assert.match(previewWf, /appDeltaZip: `\$\{dl\}\/LocalMCP-\$\{pv\}-app\.zip`/);
  assert.match(previewWf, /appManifest: `\$\{dl\}\/LocalMCP-app-manifest\.json`/);
  assert.match(previewWf, /map\.delete\(`LocalMCP-\$\{process\.env\.PREVIEW_VERSION\}-app\.zip`\)/);

  assert.match(releaseWf, /branches:\s*\n\s*-\s*preview/);
  assert.match(releaseWf, /!\(startsWith\(github\.ref, 'refs\/tags\/v'\) && contains\(github\.ref_name, '-'\)\)/);
  assert.match(releaseWf, /uses:\s*\.\/\.github\/workflows\/preview-release\.yml/);
  assert.match(releaseWf, /targets:\s*"all"/);
  assert.match(releaseWf, /always\(\) && needs\.preview-pipeline\.result == 'success' && needs\.preview-pipeline\.outputs\.run_npm == 'true'/);
  assert.match(releaseWf, /npm run desktop:ui\s*\n\s*npm run ui:web/);
  assert.match(releaseWf, /id-token:\s*write/);
  assert.match(releaseWf, /npm publish "\$TGZ_PATH" --tag preview --provenance --access public/);
  assert.match(releaseWf, /github\.ref != 'refs\/heads\/preview'/);

  assert.match(previewWf, /ci_green:\s*\$\{\{\s*steps\.ci_check\.outputs\.ci_green\s*\}\}/);
  assert.match(previewWf, /actions:\s*read/);
  assert.match(previewWf, /inputs\.run_full_e2e == true \|\| needs\.prepare\.outputs\.ci_green != 'true'/);
  assert.match(previewWf, /dist-android-sidecars/);
  assert.match(previewWf, /pattern:\s*preview-\*/);
  assert.match(releaseWf, /preview-pipeline:[\s\S]*?actions:\s*read/);

  const androidWf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "android-apk.yml"), "utf8");
  assert.doesNotMatch(androidWf, /^  push:/m, "android-apk.yml should not duplicate push builds on preview");
  assert.match(androidWf, /^  pull_request:/m);
  assert.match(androidWf, /dist-android-sidecars/);

  assert.doesNotMatch(previewWf, /subosito\/flutter-action@v2/);
  assert.match(previewWf, /npm run client-core:build/);
  assert.match(previewWf, /npm --prefix packages\/unified-ui run typecheck/);
  assert.match(previewWf, /npm --prefix packages\/unified-ui test/);
  assert.match(previewWf, /node scripts\/sync-android-assets\.mjs --ui unified/);
  assert.match(previewWf, /java-version:\s*"17"/);
  assert.match(previewWf, /gradle-version:\s*"8\.10\.2"/);
  assert.match(previewWf, /:app:verifyReleaseSigningConfig/);
  assert.match(previewWf, /605036/);
  assert.match(previewWf, /gradle testReleaseUnitTest assembleRelease --no-daemon --build-cache --stacktrace/);
  assert.match(previewWf, /android\/app\/build\/outputs\/apk\/release\/app-release\.apk/);
  assert.match(previewWf, /80 \* 1024 \* 1024/);
  assert.equal(previewWf.includes('printf \'%s\\n\' "${APK_ENTRIES}" | grep -q'), false);
  assert.match(previewWf, /APK_ENTRIES_FILE="\$\{RUNNER_TEMP\}\/apk-entries\.txt"/);
  assert.match(previewWf, /unzip -l "\$\{OUT_APK\}" > "\$\{APK_ENTRIES_FILE\}"/);
  assert.match(previewWf, /grep -q "lib\/x86_64\/" "\$\{APK_ENTRIES_FILE\}"/);
  assert.match(previewWf, /grep -q "lib\/arm64-v8a\/\$\{SO\}\$" "\$\{APK_ENTRIES_FILE\}"/);
  assert.match(previewWf, /liblocalmcp-node\.so libtsfunnel\.so libcloudflared\.so libfrpc\.so/);
  assert.match(previewWf, /lib\/x86_64\//);
  assert.match(previewWf, /assets\/web\/index\.html/);
  assert.match(previewWf, /assets\/web\/connect\.html/);
  assert.match(previewWf, /assets\/web\/assets\/theme-init\.js/);
  assert.match(previewWf, /assets\/web\/assets\/icon\.svg/);
  assert.match(previewWf, /EDGEONE_PURGE_BASE_URL:/);
  assert.match(readFileSync(path.join(REPO_ROOT, "scripts", "sync-r2-mirror.mjs"), "utf8"), /warmEdgeOneCache\(/);
  const flutterWf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "flutter-mobile.yml"), "utf8");
  assert.match(flutterWf, /subosito\/flutter-action@v2/);
});

test("buildPreviewChangelogNotes extracts categorized trilingual highlights and preview-release.yml integrates it", async () => {
  const { buildPreviewChangelogNotes } = await import("../format-release-notes.mjs");
  const out = buildPreviewChangelogNotes({
    commits: [
      { sha: "adc5ca9", subject: "feat(ui): 补全用户多类型附件展示与会话内嵌子代理抽屉交互" },
      { sha: "e14bd25", subject: "fix(sessions): 修复 POSIX 平台下 Windows 路径附件去重一致性" },
      { sha: "9999999", subject: "chore(merge): 合入临时分支" },
    ],
    previewVersion: "0.3.0-beta.5",
    shortSha: "e14bd25",
    builtTargets: ["android", "win", "mac", "npm"],
    prevTag: "v0.3.0-beta.4",
  });
  assert.equal(out.notesI18n.zh.length, 2);
  assert.ok(out.notesI18n.zh[0].startsWith("[新增] "));
  assert.ok(out.notesI18n.zh[1].startsWith("[修复] "));
  assert.ok(out.notesI18n.en[0].startsWith("[Feat] "));
  assert.ok(out.notesI18n.ja[0].startsWith("[新機能] "));
  assert.notEqual(out.summary, out.highlights[0]);
  assert.ok(out.markdown.includes("adc5ca9"));

  const wf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "preview-release.yml"), "utf8");
  assert.ok(wf.includes("buildPreviewChangelogNotes"));
  assert.ok(wf.includes("preview-changelog.md"));
  assert.ok(wf.includes("format-release-notes.mjs"));
  assert.ok(wf.includes("--mode preview"));
});

test("buildPreviewReleaseNotesMarkdown renders language-neutral table without macOS ZIP and trilingual collapsible sections", async () => {
  const { buildPreviewReleaseNotesMarkdown } = await import("../format-release-notes.mjs");
  const sums = [
    "526ef1ff465a342e29c32ee31120818eea8675b583b21329c8e05156becf0d9d  LocalMCP-android-preview.apk",
    "d6404cbfc037159aecd2e5b3b7776483c9b5b3ee4790c8d96f09bbffbeb11e33  LocalMCP-preview-mac-arm64.dmg",
    "1b73b41148227c1071c3fbb926d6dc2890f43f58769d5eae27a032585eaba07c  LocalMCP-preview-mac-arm64.zip",
    "1c3069dd230ddfb116ac3b650ecb92be809486a9f5cf52453ea8a3c227727c0e  LocalMCP-preview-win-x64-portable.zip",
    "2f6867464fc82159349fac60a9e03bb84314287771db487bac601ee72f0e8cf6  LocalMCP-preview-win-x64.msi",
  ];
  const commits = [
    { sha: "ad191df", subject: "fix(ui): 根治后台轮询高频写盘与 WAL 暴涨问题" },
    { sha: "c6ebce9", subject: "feat(mobile): 打通单中控一跳配对与全网设备透明转发" },
  ];

  const rollingMd = buildPreviewReleaseNotesMarkdown({
    variant: "rolling",
    tagName: "preview",
    versionMeta: {
      version: "0.3.0-beta.17",
      stage: "beta",
      archiveTag: "v0.3.0-beta.17",
      targets: ["android", "win", "mac", "npm"],
      sourceVersion: "0.2.10",
      shortSha: "ad191df",
      commitSha: "ad191df68b7d3659e20cf42d68ea16957f564ebe",
      buildTime: "2026-12-15 15:18:53 UTC",
    },
    commits,
    checksumLines: sums,
    androidVersionCode: "30050",
    runNumber: "98",
    runUrl: "https://github.com/ssesweb/local-mcp/actions/runs/49574139661",
  });

  const beforeDetails = rollingMd.split("<details>")[0];
  assert.ok(beforeDetails.includes("| **Android** | [**LocalMCP-android-preview.apk**]"));
  assert.doesNotMatch(beforeDetails, /android-version\.json|manifest/i);
  assert.ok(beforeDetails.includes("| **Windows x64 (MSI)** |"));
  assert.ok(beforeDetails.includes("| **Windows x64 (Portable)** |"));
  assert.ok(beforeDetails.includes("| **macOS Apple Silicon (DMG)** |"));
  assert.ok(beforeDetails.includes("| **Linux / CLI (npm `@preview`)** |"));
  assert.ok(beforeDetails.includes("| **Checksums** |"));
  assert.doesNotMatch(beforeDetails, /macOS Apple Silicon \(ZIP\)|mac-arm64\.zip/i);

  assert.ok(rollingMd.includes("<summary><b>English — Preview Notes & Changelog</b></summary>"));
  assert.ok(rollingMd.includes("<summary><b>简体中文 — 预览版说明与更新内容</b></summary>"));
  assert.ok(rollingMd.includes("<summary><b>日本語 — プレビュー版案内・更新内容</b></summary>"));
  assert.ok(rollingMd.includes("滚动预览通道"));
  assert.ok(rollingMd.includes("ローリングプレビューチャンネル"));
  assert.ok(rollingMd.includes("**Fix(ui)**: 根治后台轮询高频写盘与 WAL 暴涨问题"));
  assert.ok(rollingMd.includes("**修复(ui)**：根治后台轮询高频写盘与 WAL 暴涨问题"));
  assert.ok(rollingMd.includes("**修正(ui)**：根治后台轮询高频写盘与 WAL 暴涨问题"));
  assert.ok(rollingMd.includes("1b73b41148227c1071c3fbb926d6dc2890f43f58769d5eae27a032585eaba07c  LocalMCP-preview-mac-arm64.zip"));

  const partialArchiveMd = buildPreviewReleaseNotesMarkdown({
    variant: "archive",
    tagName: "v0.3.0-beta.18",
    versionMeta: {
      version: "0.3.0-beta.18",
      stage: "beta",
      archiveTag: "v0.3.0-beta.18",
      targets: ["win"],
      sourceVersion: "0.2.10",
      shortSha: "1234567",
      notesI18n: {
        en: ["[Fix] Fixed Windows installer edge case (1234567)"],
        zh: ["[修复] 修复 Windows 安装包边界场景 (1234567)"],
        ja: ["[修正] Windows インストーラーの境界ケースを修正 (1234567)"],
      },
    },
    checksumLines: ["2f6867464fc82159349fac60a9e03bb84314287771db487bac601ee72f0e8cf6  LocalMCP-0.3.0-beta.18-win-x64.msi"],
  });
  const partialTable = partialArchiveMd.split("<details>")[0];
  assert.ok(partialTable.includes("LocalMCP-0.3.0-beta.18-win-x64.msi"));
  assert.doesNotMatch(partialTable, /mac-arm64|android\.apk|localmcp-cli/i);
  assert.ok(partialArchiveMd.includes("**Fix**: Fixed Windows installer edge case"));
  assert.ok(partialArchiveMd.includes("**修复**：修复 Windows 安装包边界场景"));
  assert.ok(partialArchiveMd.includes("**修正**：Windows インストーラーの境界ケースを修正"));
});

test("sync-version.js and release workflows emit dynamic LOCALMCP_UPDATE_MIRRORS while filtering insecure/SSRF entries", async () => {
  const { applyVersionManifestMirrors, resolveConfiguredUpdateMirrors } = await import("../sync-version.js");
  const rawEnv = [
    "https://eo.localmcp.net/",
    "https://gh-proxy.example/https://github.com/ssesweb/local-mcp",
    "http://insecure.example",
    "https://169.254.169.254",
    "https://192.168.1.1",
    "https://eo.localmcp.net",
  ].join(",\n");
  assert.deepEqual(resolveConfiguredUpdateMirrors(rawEnv), [
    "https://eo.localmcp.net",
    "https://gh-proxy.example/https://github.com/ssesweb/local-mcp",
  ]);
  const updated = applyVersionManifestMirrors({ version: "0.2.11" }, rawEnv);
  assert.deepEqual(updated.mirrors, [
    "https://eo.localmcp.net",
    "https://gh-proxy.example/https://github.com/ssesweb/local-mcp",
  ]);
  const cleared = applyVersionManifestMirrors(updated, "");
  assert.equal("mirrors" in cleared, false);
  const preserved = applyVersionManifestMirrors(updated, undefined);
  assert.deepEqual(preserved.mirrors, updated.mirrors);

  const previewWf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "preview-release.yml"), "utf8");
  const releaseWf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.match(previewWf, /LOCALMCP_UPDATE_MIRRORS:\s*\$\{\{\s*vars\.LOCALMCP_UPDATE_MIRRORS\s*\}\}/);
  assert.match(releaseWf, /LOCALMCP_UPDATE_MIRRORS:\s*\$\{\{\s*vars\.LOCALMCP_UPDATE_MIRRORS\s*\}\}/);
});

test("preview notes align with mainline: pure language <details>, separate Build Metadata, cycle rollup, and Android notes manifest", async () => {
  const { buildPreviewChangelogNotes, buildPreviewReleaseNotesMarkdown } = await import("../format-release-notes.mjs");
  const { buildAndroidVersionManifest } = await import("../../src/core/android-update-proxy.js");
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const { extractReleaseDigest } = require("../../src/core/update-state.cjs");

  const rollup = buildPreviewChangelogNotes({
    commits: [{ sha: "a2c1538", subject: "fix(desktop): TUN 多信号隧道自愈与保活" }],
    cycleCommits: [
      { sha: "a2c1538", subject: "fix(desktop): TUN 多信号隧道自愈与保活" },
      { sha: "d57b816", subject: "feat(ui): 手机端底部栏顺位与设备线性图标升级" },
      { sha: "1c0230f", subject: "feat(desktop): 新增连接后自动复制地址开关" },
      { sha: "9999999", subject: "Merge branch 'feat/tmp' into main" },
    ],
    stableTag: "v0.2.11",
    previewVersion: "0.3.0-beta.38",
    shortSha: "6d0f216",
    prevTag: "v0.3.0-beta.37",
  });
  assert.equal(rollup.notesI18n.zh.length, 3);
  assert.match(rollup.summary, /较 v0\.3\.0-beta\.37 新增 1 项，相对 v0\.2\.11 共 3 项核心更新/);
  assert.match(rollup.summaryI18n.en, /1 new since v0\.3\.0-beta\.37; 3 key updates since v0\.2\.11/);

  const md = buildPreviewReleaseNotesMarkdown({
    variant: "rolling",
    tagName: "preview",
    versionMeta: {
      version: "0.3.0-beta.38",
      stage: "beta",
      archiveTag: "v0.3.0-beta.38",
      targets: ["android", "win", "mac", "npm"],
      sourceVersion: "0.2.11",
      shortSha: "6d0f216",
      commitSha: "6d0f216fcce4d692c6d78d21b9bd59ca74510709",
      buildTime: "2026-12-18 05:40:00 UTC",
      summary: rollup.summary,
      summaryI18n: rollup.summaryI18n,
      notes: rollup.notes,
      notesI18n: rollup.notesI18n,
    },
    androidVersionCode: "601038",
    runNumber: "140",
    runUrl: "https://github.com/ssesweb/local-mcp/actions/runs/50233925888",
  });

  const zhBlock = md.match(/<summary><b>简体中文 — 预览版说明与更新内容<\/b><\/summary>([\s\S]*?)<\/details>/)?.[1] || "";
  assert.doesNotMatch(zhBlock, /构建信息|Android versionCode|Commit SHA/i);
  assert.ok(zhBlock.includes("TUN 多信号隧道自愈与保活"));
  assert.ok(zhBlock.includes("手机端底部栏顺位与设备线性图标升级"));
  assert.ok(md.includes("<summary><b>Build Metadata</b></summary>"));
  assert.ok(md.includes("**Android versionCode**: `601038`"));

  // Legacy preview markdown with #### 构建信息 inside <details> must not pollute highlights
  const legacyBody = [
    "<details>",
    "<summary><b>简体中文 — 预览版说明与更新内容</b></summary>",
    "#### 构建信息",
    "- **预览版本**：`0.3.0-beta.24`",
    "- **Android versionCode**：`30057`",
    "#### 更新内容",
    "- **修复(updater)**：修复校验卡死问题",
    "</details>",
  ].join("\n");
  const digest = extractReleaseDigest({ rawBody: legacyBody, uiLanguage: "zh" });
  assert.deepEqual(digest.highlights, ["修复(updater)：修复校验卡死问题"]);

  const androidManifest = buildAndroidVersionManifest({
    channel: "preview",
    versionCode: 601038,
    versionName: "0.3.0-beta.38",
    apkName: "LocalMCP-android-preview.apk",
    downloadUrl: "https://github.com/ssesweb/local-mcp/releases/download/preview/LocalMCP-android-preview.apk",
    sha256: "a".repeat(64),
    sizeBytes: 847182,
    publishedAt: "2026-12-18T05:43:01.383Z",
    releasePage: "https://github.com/ssesweb/local-mcp/releases/tag/v0.3.0-beta.38",
    summary: rollup.summary,
    summaryI18n: rollup.summaryI18n,
    highlights: rollup.highlights,
    notes: rollup.notes,
    notesI18n: rollup.notesI18n,
  });
  assert.equal(androidManifest.summary, rollup.summary);
  assert.equal(androidManifest.notesI18n.zh.length, 3);
  assert.equal(androidManifest.releasePage, "https://github.com/ssesweb/local-mcp/releases/tag/v0.3.0-beta.38");

  const appUpdaterKt = readFileSync(
    path.join(REPO_ROOT, "android", "app", "src", "main", "java", "net", "localmcp", "mobile", "AppUpdater.kt"),
    "utf8"
  );
  assert.match(appUpdaterKt, /put\(\s*"notesI18n"/);
  assert.match(appUpdaterKt, /put\(\s*"summaryI18n"/);
  assert.match(appUpdaterKt, /put\(\s*"releasePage"/);
});

test("9-locale release notes coverage: preview changelog emits 9 locales, translated preview renders 9 sections, and zh-Hant falls back to zh", async () => {
  const { buildPreviewChangelogNotes, buildPreviewReleaseNotesMarkdown, RELEASE_LOCALE_ORDER } = await import(
    "../format-release-notes.mjs"
  );
  const { pickLocalizedNotes, pickLocalizedSummary } = await import("../../src/ui/copy.js");

  const out = buildPreviewChangelogNotes({
    commits: [{ sha: "abcdef1", subject: "feat(ui): 支持 9 语更新说明" }],
    previewVersion: "0.3.0-beta.41",
    shortSha: "abcdef1",
    builtTargets: ["win"],
    prevTag: "v0.3.0-beta.40",
  });
  for (const loc of RELEASE_LOCALE_ORDER) {
    assert.ok(Array.isArray(out.notesI18n[loc]) && out.notesI18n[loc].length === 1, `missing notesI18n.${loc}`);
    assert.ok(typeof out.summaryI18n[loc] === "string" && out.summaryI18n[loc].length > 0, `missing summaryI18n.${loc}`);
  }
  assert.ok(out.notesI18n.ko[0].startsWith("[기능] "));
  assert.ok(out.notesI18n.fr[0].startsWith("[Ajout] "));
  assert.ok(out.notesI18n.de[0].startsWith("[Neu] "));

  const translatedPreview = buildPreviewReleaseNotesMarkdown({
    variant: "archive",
    tagName: "v0.3.0-beta.41",
    versionMeta: {
      version: "0.3.0-beta.41",
      stage: "beta",
      archiveTag: "v0.3.0-beta.41",
      targets: ["win"],
      shortSha: "abcdef1",
      notesI18n: {
        zh: ["[新增] 支持 9 语更新说明 (abcdef1)"],
        "zh-Hant": ["[新增] 支援 9 語更新說明 (abcdef1)"],
        en: ["[Feat] Support 9-locale release notes (abcdef1)"],
        ja: ["[新機能] 9言語リリースノートに対応 (abcdef1)"],
        es: ["[Nuevo] Soporte de notas en 9 idiomas (abcdef1)"],
        ko: ["[기능] 9개 언어 릴리스 노트 지원 (abcdef1)"],
        fr: ["[Ajout] Notes de version en 9 langues (abcdef1)"],
        de: ["[Neu] Versionshinweise in 9 Sprachen (abcdef1)"],
        pt: ["[Novo] Notas da versão em 9 idiomas (abcdef1)"],
      },
    },
  });
  for (const marker of [
    "English — Preview Notes",
    "简体中文 — 预览版说明",
    "繁體中文 — 預覽版說明",
    "日本語 — プレビュー版案内",
    "Español — Notas de vista previa",
    "한국어 — 프리뷰 안내",
    "Français — Notes d'aperçu",
    "Deutsch — Vorschauhinweise",
    "Português — Notas da prévia",
  ]) {
    assert.ok(translatedPreview.includes(marker), `translated preview missing section ${marker}`);
  }

  // zh-Hant falls back to zh (not en) when zh-Hant is missing in legacy 3-locale notesI18n
  assert.deepEqual(
    pickLocalizedNotes({ notesI18n: { zh: ["中文说明"], en: ["English note"] } }, "zh-Hant"),
    ["中文说明"]
  );
  assert.deepEqual(
    pickLocalizedNotes({ notesI18n: { zh: ["中文说明"], en: ["English note"] } }, "fr"),
    ["English note"]
  );
  assert.equal(
    pickLocalizedSummary({ summaryI18n: { zh: "较 v0.3.0-beta.40 共 2 项更新（abcdef1）", en: "2 changes since v0.3.0-beta.40 (abcdef1)" } }, "zh-Hant"),
    "較 v0.3.0-beta.40 共 2 項更新（abcdef1）"
  );

  // translatePreviewChangelogNotes translates all 8 non-zh locales via OpenAI-compatible / GitHub Models API and preserves tags + SHAs
  const { translatePreviewChangelogNotes } = await import("../format-release-notes.mjs");
  const seenReq = [];
  const translated = await translatePreviewChangelogNotes({
    changelog: out,
    token: "ghs_mock_token",
    log: () => {},
    fetchImpl: async (url, init) => {
      seenReq.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  "zh-Hant": ["支援 9 語更新說明"],
                  en: ["Support 9-locale release notes"],
                  ja: ["9言語のリリースノートに対応"],
                  es: ["Soporte de notas en 9 idiomas"],
                  ko: ["9개 언어 릴리스 노트 지원"],
                  fr: ["Prise en charge des notes en 9 langues"],
                  de: ["Versionshinweise in 9 Sprachen unterstützen"],
                  pt: ["Suporte a notas da versão em 9 idiomas"],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    },
  });
  assert.equal(seenReq.length, 1);
  assert.equal(seenReq[0].url, "https://models.github.ai/inference/chat/completions");
  assert.equal(seenReq[0].auth, "Bearer ghs_mock_token");
  assert.equal(Object.hasOwn(seenReq[0].body, "max_tokens"), false);
  assert.equal(translated.notesI18n.en[0], "[Feat] Support 9-locale release notes (abcdef1)");
  assert.equal(translated.notesI18n.ja[0], "[新機能] 9言語のリリースノートに対応 (abcdef1)");
  assert.equal(translated.notesI18n.ko[0], "[기능] 9개 언어 릴리스 노트 지원 (abcdef1)");
  assert.equal(translated.notesI18n.fr[0], "[Ajout] Prise en charge des notes en 9 langues (abcdef1)");
  assert.equal(translated.notes[0], "[Feat] Support 9-locale release notes (abcdef1)");

  // Graceful fallback on API failure (must never block release)
  const fallbackLogs = [];
  const degraded = await translatePreviewChangelogNotes({
    changelog: out,
    token: "ghs_mock_token",
    log: (m) => fallbackLogs.push(m),
    fetchImpl: async () => new Response("Rate limited", { status: 429 }),
  });
  assert.deepEqual(degraded.notesI18n.zh, out.notesI18n.zh);
  assert.equal(fallbackLogs.some((m) => m.includes("429")), true);

  // preview-release.yml and its caller job preview-pipeline in release.yml both grant models: read
  const wf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "preview-release.yml"), "utf8");
  const releaseWf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.match(wf, /models:\s*read/);
  assert.match(wf, /translatePreviewChangelogNotes/);
  assert.match(
    releaseWf,
    /preview-pipeline:[\s\S]*?permissions:[\s\S]*?models:\s*read[\s\S]*?uses:\s*\.\/\.github\/workflows\/preview-release\.yml/
  );
});

test("preview-notes dictionary translates all 9 locales offline and Web About renders locale-matched release notes", async () => {
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("/assets/")) {
        return {
          shortCircuit: true,
          url: new URL(`../../src/ui/public/${specifier.slice("/assets/".length)}`, import.meta.url).href,
        };
      }
      return nextResolve(specifier, context);
    },
  });
  const { buildPreviewChangelogNotes, translatePreviewChangelogNotes } = await import("../format-release-notes.mjs");
  const { renderMobileMeTabMarkup } = await import("../../src/ui/public/mobile-tabs-module.js");
  const { SUPPORTED_UI_LOCALES, UI_LOCALES } = await import("../../src/ui/copy.js");

  const base = buildPreviewChangelogNotes({
    commits: [
      { sha: "ff92d8b", subject: "fix(mobile): 修复手机端通知重复触发并补齐前后台抑制、去重冷却与双渠道设置" },
      { sha: "52d1080", subject: "feat(desktop): 全面重做 9 语固定域名教程引导与动图资源" },
    ],
    stableTag: "v0.2.11",
    previewVersion: "0.3.0-beta.45",
    shortSha: "ff92d8b",
    prevTag: "v0.3.0-beta.44",
  });

  let fetchCalled = false;
  const offline = await translatePreviewChangelogNotes({
    changelog: base,
    token: "",
    log: () => {},
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error("should not call network when dictionary covers all commits");
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(offline.translatedLocales.length, 8);
  assert.match(offline.notesI18n.en[0], /^\[Fix\] Fix repeated mobile notifications/);
  assert.match(offline.notesI18n.ja[0], /^\[修正\] モバイル通知/);
  assert.match(offline.notesI18n.es[1], /^\[Nuevo\] Renueva la guía/);
  assert.match(offline.notesI18n.ko[1], /^\[기능\] 9개 언어 고정 도메인/);
  assert.match(offline.notesI18n.fr[0], /^\[Correctif\] Corrige les notifications/);
  assert.match(offline.notesI18n.de[0], /^\[Fix\] Behebt wiederholte Mobil/);
  assert.match(offline.notesI18n.pt[1], /^\[Novo\] Refaz o guia de domínio/);
  assert.match(offline.notesI18n["zh-Hant"][0], /^\[修復\] 修復手機端通知/);

  // Web (non-Android) About subview renders localized summary & notes for every supported locale
  for (const locale of SUPPORTED_UI_LOCALES) {
    const html = renderMobileMeTabMarkup({
      isAndroid: false,
      meSubView: "about",
      langPref: locale,
      resolvedLang: locale,
      currentVersion: "0.3.0-beta.44",
      updateStatus: {
        state: "available",
        policy: "notify_only",
        updateInfo: {
          latestVersion: "0.3.0-beta.45",
          summary: offline.summaryI18n.en,
          summaryI18n: offline.summaryI18n,
          notes: offline.notesI18n.en,
          notesI18n: offline.notesI18n,
          releaseUrl: "https://github.com/ssesweb/local-mcp/releases/tag/v0.3.0-beta.45",
        },
      },
      copy: UI_LOCALES[locale].room,
      wbCopy: UI_LOCALES[locale].workbench,
      icons: {},
    });
    assert.ok(html.includes('data-web-release-notes="1"'), `${locale}: missing web release notes box`);
    assert.ok(html.includes(offline.summaryI18n[locale]), `${locale}: summary mismatch`);
    assert.ok(html.includes(offline.notesI18n[locale][0]), `${locale}: first note mismatch`);
  }
});

test("preview release notes emit 3 structured user-facing sections, domain groups, upgrade hints, collapsible Technical Details, and CMS compatibility", async () => {
  const { buildPreviewChangelogNotes, buildPreviewReleaseNotesMarkdown } = await import("../format-release-notes.mjs");
  const { buildCmsReleasePayload } = await import("../push-cms-release.mjs");
  const { validateAndroidVersionManifest } = await import("../../src/core/android-update-proxy.js");
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const { extractReleaseDigest } = require("../../src/core/update-state.cjs");

  const commits = [
    { sha: "8af7b46", subject: "\uFEFFfix(ui): 消除列表锚点丢数据并支持 ETag 条件请求 [skip ci]" },
    { sha: "f041a2b", subject: "fix(ui): 支持会话列表拖拽聚光高亮并松手直投目标会话" },
    { sha: "cf255e0", subject: "fix(ui): 统一手机端进退整屏横滑并收紧手势静默拦截" },
    { sha: "0d3a5a9", subject: "fix(peers): 未传入 keepaliveMs 时正确回退 15s 默认心跳 (#103)" },
    { sha: "5cbd6ff", subject: "feat(remote-desktop): 可选外部组件方式接入 TailRemote" },
    { sha: "1e35295", subject: "fix(bots): 兼容 TUN fake-ip 并修复 wake 日志与 mcp_ 查询" },
    { sha: "7a69a92", subject: "feat(ui): 通讯录展示外部 Bot 头像、名称、来源与地址" },
    { sha: "03af1d8", subject: "fix(release): MSI 安装完成后清理残留旧哈希静态资源" },
    { sha: "c2f35a6", subject: "feat(android): 选择性导入手机被控核心并完成真机验证" },
    { sha: "1c09ffd", subject: "feat(protocol): 补充 MCP 仓库地址与 Issue 反馈指引" },
    { sha: "3e2f794", subject: "feat(cli): 新增一键启动脚本自动安装校验 Node 24" },
    { sha: "91e550c", subject: "feat(search): 升级 Everything 原生 IPC 为持久 v2 会话" },
    { sha: "4bed7e5", subject: "feat(ui): 为 Service Worker 新增 1 GiB 软上限独立媒体缓存" },
    { sha: "38928d2", subject: "feat(ui): 新增 IndexedDB 异步本地文本消息缓存" },
    { sha: "1ba117d", subject: "docs(skills): 升级 SKILL.md 并同步 9 语徽章" },
    { sha: "d4b1a9c", subject: "feat(ci): 接入官网发版 CMS Webhook 签名同步脚本" },
  ];

  const androidChangelog = buildPreviewChangelogNotes({
    commits,
    previewVersion: "0.3.1-beta.14",
    shortSha: "42280c5",
    prevTag: "v0.3.1-beta.13",
    changedFiles: ["android/app/src/main/java/net/localmcp/mobile/MainActivity.kt", "src/ui/public/app.js"],
  });
  assert.equal(androidChangelog.notesI18n.zh.length, 16, "must not truncate preview notes at 10 items");
  assert.equal(androidChangelog.androidChanged, true);
  assert.equal(androidChangelog.hotDeltaEligible, false);
  assert.match(androidChangelog.markdownI18n.zh, /#### 本版亮点/);
  assert.match(androidChangelog.markdownI18n.zh, /#### 修复与优化/);
  assert.match(androidChangelog.markdownI18n.zh, /##### 界面与交互/);
  assert.match(androidChangelog.markdownI18n.zh, /##### 连接与跨设备/);
  assert.match(androidChangelog.markdownI18n.zh, /##### 外部 Bot 与自动化/);
  assert.match(androidChangelog.markdownI18n.zh, /##### 桌面与安卓/);
  assert.match(androidChangelog.markdownI18n.zh, /#### 更新提示/);
  assert.match(androidChangelog.markdownI18n.zh, /APK/);
  const zhUserFacing = androidChangelog.markdownI18n.zh.split("<details>")[0];
  assert.doesNotMatch(zhUserFacing, /fix\(ui\):|feat\(remote-desktop\):|\[skip ci\]|\(8af7b46\)|\uFEFF/);
  assert.match(zhUserFacing, /##### 其它改进[\s\S]*CMS Webhook/);
  assert.match(androidChangelog.markdownI18n.zh, /<summary><b>完整提交明细 \(Technical Details\)<\/b><\/summary>/);

  const flutterMobileChangelog = buildPreviewChangelogNotes({
    commits: commits.slice(0, 3),
    previewVersion: "0.3.1-beta.16",
    shortSha: "a1b2c3d",
    prevTag: "v0.3.1-beta.15",
    changedFiles: ["mobile/lib/state/app_controller.dart"],
  });
  assert.equal(flutterMobileChangelog.androidChanged, true);
  assert.equal(flutterMobileChangelog.hotDeltaEligible, false);

  const rnMobileChangelog = buildPreviewChangelogNotes({
    commits: commits.slice(0, 3),
    previewVersion: "0.3.1-beta.35",
    shortSha: "b2c3d4e",
    prevTag: "v0.3.1-beta.34",
    changedFiles: ["mobile-rn/src/screens/ChatScreen.tsx"],
  });
  assert.equal(rnMobileChangelog.androidChanged, true);
  assert.equal(rnMobileChangelog.hotDeltaEligible, false);

  const clientCoreChangelog = buildPreviewChangelogNotes({
    commits: commits.slice(0, 3),
    previewVersion: "0.3.1-beta.35",
    shortSha: "c3d4e5f",
    prevTag: "v0.3.1-beta.34",
    changedFiles: ["packages/client-core/src/runtime/transport.ts"],
  });
  assert.equal(clientCoreChangelog.androidChanged, true);
  assert.equal(clientCoreChangelog.hotDeltaEligible, false);

  const unifiedUiChangelog = buildPreviewChangelogNotes({
    commits: [{ sha: "e5f6a7b", subject: "feat(unified-ui): 封装 Track B 手机端预览版 APK" }],
    previewVersion: "0.3.1-beta.36",
    shortSha: "e5f6a7b",
    prevTag: "v0.3.1-beta.35",
    changedFiles: ["packages/unified-ui/src/state/store.tsx"],
  });
  assert.equal(unifiedUiChangelog.androidChanged, true);
  assert.equal(unifiedUiChangelog.hotDeltaEligible, false);

  const rnScopeFallback = buildPreviewChangelogNotes({
    commits: [{ sha: "d4e5f6a", subject: "fix(mobile-rn): 保持预览通道热启分享单次注入" }],
    previewVersion: "0.3.1-beta.35",
    shortSha: "d4e5f6a",
    prevTag: "v0.3.1-beta.34",
  });
  assert.equal(rnScopeFallback.androidChanged, true);
  assert.equal(rnScopeFallback.hotDeltaEligible, false);

  const pureUiChangelog = buildPreviewChangelogNotes({
    commits: commits.slice(0, 3),
    previewVersion: "0.3.1-beta.15",
    shortSha: "f041a2b",
    prevTag: "v0.3.1-beta.14",
    changedFiles: ["src/ui/public/app.js", "desktop/renderer-src/App.jsx"],
  });
  assert.equal(pureUiChangelog.androidChanged, false);
  assert.equal(pureUiChangelog.hotDeltaEligible, true);
  assert.match(pureUiChangelog.markdownI18n.zh, /热增量更新/);
  assert.match(pureUiChangelog.markdownI18n.en, /hot delta update/i);

  const md = buildPreviewReleaseNotesMarkdown({
    variant: "rolling",
    tagName: "preview",
    versionMeta: {
      version: "0.3.1-beta.14",
      stage: "beta",
      archiveTag: "v0.3.1-beta.14",
      targets: ["android", "win", "mac", "linux", "npm"],
      shortSha: "42280c5",
      summary: androidChangelog.summary,
      summaryI18n: androidChangelog.summaryI18n,
      highlights: androidChangelog.highlights,
      notes: androidChangelog.notes,
      notesI18n: androidChangelog.notesI18n,
      androidChanged: androidChangelog.androidChanged,
      hotDeltaEligible: androidChangelog.hotDeltaEligible,
    },
    commits,
    changedFiles: ["android/app/src/main/java/net/localmcp/mobile/MainActivity.kt"],
  });

  const zhBlock = md.match(/<summary><b>简体中文 — 预览版说明与更新内容<\/b><\/summary>([\s\S]*?)<\/details>/)?.[1] || "";
  assert.ok(zhBlock.includes("#### 本版亮点"));
  assert.ok(zhBlock.includes("#### 修复与优化"));
  assert.ok(zhBlock.includes("#### 更新提示"));
  assert.ok(zhBlock.includes("消除列表锚点丢数据并支持 ETag 条件请求"));
  assert.doesNotMatch(zhBlock, /fix\(ui\):|\[skip ci\]|\(8af7b46\)/);

  const techBlock = md.match(/<summary><b>完整提交明细 \(Technical Details\)<\/b><\/summary>([\s\S]*?)<\/details>/)?.[1] || "";
  assert.ok(techBlock.includes("8af7b46"));
  assert.ok(techBlock.includes("d4b1a9c"));

  // extractReleaseDigest ignores Technical Details for user-facing notes while exposing technicalDetails separately
  const parsedDigest = extractReleaseDigest({ rawBody: md, uiLanguage: "zh" });
  assert.ok(parsedDigest.notes.some((n) => n.includes("消除列表锚点丢数据")));
  assert.ok(!parsedDigest.notes.some((n) => n.includes("d4b1a9c")));
  assert.ok(Array.isArray(parsedDigest.technicalDetails) && parsedDigest.technicalDetails.length > 0);

  // Over 30 commits: notes cap at 30 while Technical Details retains every single commit
  const manyCommits = Array.from({ length: 35 }, (_, idx) => ({
    sha: (0x1000000 + idx).toString(16),
    subject: `fix(ui): 批次修复项目编号 ${idx + 1}`,
  }));
  const manyChangelog = buildPreviewChangelogNotes({ commits: manyCommits, previewVersion: "0.3.1-beta.16", shortSha: "1000022" });
  assert.equal(manyChangelog.notesI18n.zh.length, 30);
  const manyMd = buildPreviewReleaseNotesMarkdown({
    variant: "archive",
    tagName: "v0.3.1-beta.16",
    versionMeta: { version: "0.3.1-beta.16", targets: ["win"], notes: manyChangelog.notes, notesI18n: manyChangelog.notesI18n },
    commits: manyCommits,
  });
  assert.ok(manyMd.includes("批次修复项目编号 35"), "Technical Details must preserve commits past item 30");

  // Android manifest validator preserves >12 notes up to 30
  const androidManifest = validateAndroidVersionManifest({
    channel: "preview",
    versionCode: 603114,
    versionName: "0.3.1-beta.14",
    apkName: "LocalMCP-android-preview.apk",
    downloadUrl: "https://github.com/ssesweb/local-mcp/releases/download/preview/LocalMCP-android-preview.apk",
    sha256: "a".repeat(64),
    sizeBytes: 123456,
    publishedAt: "2026-12-23T00:00:00.000Z",
    notes: androidChangelog.notes,
    notesI18n: androidChangelog.notesI18n,
  });
  assert.equal(androidManifest.notes.length, 16);
  assert.equal(androidManifest.notesI18n.zh.length, 16);

  // CMS payload builder stays 100% compatible with preview-version.json + markdown notes file
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-preview-cms-"));
  try {
    const vjPath = path.join(tmpDir, "preview-version.json");
    const notesPath = path.join(tmpDir, "preview-release-notes.md");
    writeFileSync(
      vjPath,
      JSON.stringify({
        channel: "preview",
        stage: "beta",
        version: "0.3.1-beta.14",
        archiveTag: "v0.3.1-beta.14",
        targets: ["android", "win"],
        sourceVersion: "0.3.0",
        shortSha: "42280c5",
        commitSha: "42280c5be36022838d1471c0f2c305f5bb67f6ec",
        publishedAt: "2026-12-23T03:00:00.000Z",
        releasePage: "https://github.com/ssesweb/local-mcp/releases/tag/v0.3.1-beta.14",
        downloads: { checksums: "https://github.com/ssesweb/local-mcp/releases/download/preview/SHA256SUMS-preview.txt" },
        summary: androidChangelog.summary,
        summaryI18n: androidChangelog.summaryI18n,
        highlights: androidChangelog.highlights,
        notes: androidChangelog.notes,
        notesI18n: androidChangelog.notesI18n,
        androidChanged: true,
        hotDeltaEligible: false,
      }),
      "utf8"
    );
    writeFileSync(notesPath, md, "utf8");
    const cmsPayload = await buildCmsReleasePayload({
      channel: "preview",
      variant: "rolling",
      tag: "preview",
      versionJsonPath: vjPath,
      notesFilePath: notesPath,
    });
    assert.equal(cmsPayload.notes.zh.length, 16);
    assert.equal(cmsPayload.notes.en.length, 16);
    assert.ok(cmsPayload.build_meta.notes_markdown.includes("完整提交明细 (Technical Details)"));
    assert.ok(cmsPayload.build_meta.notes_markdown.includes("#### 本版亮点"));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("preview-release.yml normalizes single-artifact flattened downloads across all 5 targets", () => {
  const wf = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "preview-release.yml"), "utf8");
  const downloadIdx = wf.indexOf("- name: Download verified preview artifacts in parallel");
  const normalizeIdx = wf.indexOf("- name: Normalize single-artifact download layout");
  const publishIdx = wf.indexOf("- name: Publish immutable archive Pre-release");

  assert.ok(downloadIdx > 0, "download step must exist");
  assert.ok(normalizeIdx > downloadIdx, "normalize step must run right after download step");
  assert.ok(publishIdx > normalizeIdx, "normalize step must run before publish step");

  const normalizeStep = wf.slice(normalizeIdx, publishIdx);
  for (const envName of ["RUN_ANDROID", "RUN_WIN", "RUN_MAC", "RUN_LINUX", "RUN_NPM"]) {
    assert.match(normalizeStep, new RegExp(`^\\s*${envName}:\\s*\\$\\{\\{\\s*needs\\.prepare\\.outputs\\.run_`, "m"));
  }
  assert.ok(normalizeStep.includes("[ -d verified-artifacts ] || exit 0"), "missing verified-artifacts dir guard");
  assert.ok(normalizeStep.includes("preview-*) continue ;;"), "must preserve existing preview-* directories");

  const targets = [
    ["RUN_ANDROID", "preview-android", "LocalMCP-android-preview.apk"],
    ["RUN_WIN", "preview-windows", "LocalMCP-preview-win-x64.msi"],
    ["RUN_MAC", "preview-macos", "LocalMCP-preview-mac-arm64.dmg"],
    ["RUN_LINUX", "preview-linux", "LocalMCP-preview-linux-x64.*"],
    ["RUN_NPM", "preview-npm", "*.tgz"],
  ];
  for (const [envVar, dirName, sigFile] of targets) {
    assert.ok(normalizeStep.includes(`"\${${envVar}}" = "true"`), `missing flag guard for ${envVar}`);
    assert.ok(normalizeStep.includes(`! -d verified-artifacts/${dirName}`), `missing dir guard for ${dirName}`);
    assert.ok(normalizeStep.includes(`verified-artifacts/${sigFile}`), `missing signature check for ${sigFile}`);
    assert.ok(normalizeStep.includes(`move_root_into ${dirName}`), `missing move target ${dirName}`);
  }
});
