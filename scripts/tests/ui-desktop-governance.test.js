import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  RuntimeManager,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  hasConfiguredFixedDomain,
  sanitizeDnsLabel,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
  parseCloudflaredMetricsOrigin,
  probeLoopbackHttpHealth,
  readLastNonEmptyLogLine,
} from "../../desktop/runtime-manager.cjs";
import frp from "../../desktop/frp-helper.cjs";
import hotUpdater from "../../desktop/hot-updater.cjs";
import { createAgentHub } from "../../src/agents/hub.js";
import { createSessionController, scanZCodeSessions } from "../../src/ui/sessions.js";
import { createUiRouter } from "../../src/ui/api.js";
import { compactToolAnnotations, createToolRegistry } from "../../src/tools/registry.js";
import { handleClassicStatelessRpc } from "../../src/core/protocol.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { installMesh, uninstallMesh, meshInstalled } from "../../src/core/mesh.js";
import { buildServerInstructions, discoverLocalSkills, invalidateDiscoveryCache } from "../../src/core/context-discovery.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { root, temporary } from "./backend-test-helpers.mjs";

test("skill directory discovery locks the primary library and autoScanDrives toggles cleanly", async t => {
  const fakeHome = await temporary(t);
  const oldSkillDir = path.join(fakeHome, ".claude", "skills", "legacy-helper");
  const newSkillDir = path.join(fakeHome, ".codex", "skills", "fresh-builder");
  await mkdir(oldSkillDir, { recursive: true });
  await writeFile(path.join(oldSkillDir, "SKILL.md"), "---\nname: legacy-helper\n---\n");
  await delay(30);
  await mkdir(newSkillDir, { recursive: true });
  await writeFile(path.join(newSkillDir, "SKILL.md"), "---\nname: fresh-builder\n---\n");

  const discovered = discoverLocalSkills({ homedir: fakeHome });
  assert.equal(discovered.directories.length, 2);
  assert.deepEqual(discovered.skills.map(skill => skill.name), ["fresh-builder", "legacy-helper"]);
  assert.equal(discovered.activeDirectory.id, "agents");
  const custom = discoverLocalSkills({ homedir: fakeHome, primarySkillDir: path.dirname(newSkillDir) });
  assert.deepEqual(custom.activeDirectory.skills, ["fresh-builder"]);
  assert.equal(discovered.mostRecentSkill.name, "fresh-builder");

  const dataDir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir });
  assert.equal(manager.settings.autoScanDrives, true);
  assert.ok(manager.detectSystemDrives().every((d) => manager.settings.allowedRoots.includes(d)));

  const manualSnap = await manager.setAutoScanDrives(false);
  assert.equal(manualSnap.settings.autoScanDrives, false);
  const reenabledSnap = await manager.setAutoScanDrives(true);
  assert.equal(reenabledSnap.settings.autoScanDrives, true);
  assert.ok(manager.detectSystemDrives().every((d) => reenabledSnap.allowedRoots.includes(d)));
});

test("permission presets preserve manual roots and revoke agent dispatch for existing and new contexts", async (t) => {
  const dataDir = await temporary(t);
  const project = path.join(dataDir, "only-project");
  const other = path.join(dataDir, "other-drive");
  await mkdir(project, { recursive: true });
  await mkdir(other, { recursive: true });
  const manager = new RuntimeManager(root, { dataDir });
  t.after(() => manager.dispose());
  manager.detectSystemDrives = () => [other];
  manager.discoverLocalTools = async () => ({});
  manager.notifyActiveBackendReload = async () => true;
  await manager.setWorkspaceRoots([project]);
  manager.writeSessionEnvFile(24800, "preset-test-secret");
  const config = createRuntimeConfig({ cwd: project, env: { DOTENV_CONFIG_PATH: manager.sessionEnvPath, LOCALMCP_RUNTIME_DIR: dataDir } });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({ baseDir: path.join(dataDir, "hub"), defaultCwd: project, providers: new Map() });
  const registry = createToolRegistry({ config, auth, audit, agentHub: hub });
  const controller = createSessionController({ config, agentHub: hub, homeDir: dataDir, dbPath: path.join(dataDir, "ui.sqlite"), enableBackgroundSync: false });
  t.after(async () => { controller.close(); await hub.close(); });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: dataDir, dbPath: path.join(dataDir, "rooms.sqlite"), enableRoomScheduleTimer: false });
  t.after(() => router.close());
  const roomId = router.roomService.createRoom({ title: "Readonly room", cwd: project }).room.id;
  router.roomService.bindExistingSessionMember(roomId, { alias: "agent", engine: "codex", sessionId: "readonly-agent-session", role: "master" });
  const reload = async () => { manager.writeSessionEnvFile(24800, "preset-test-secret"); config.reload({ force: true }); return true; };
  manager.notifyActiveBackendReload = reload;
  assert.equal(config.state.allowAgents, true);
  const existingContext = { kind: "secret-key" };
  const readOnly = { ALLOW_WRITES: false, ALLOW_SHELL: false, ALLOW_SCREENSHOT: false, ALLOW_OPEN: false, ALLOW_GUI: false, ALLOW_APPLESCRIPT: false, ALLOW_AGENTS: false };
  await manager.updatePermissionsBatch(readOnly);
  assert.equal(manager.settings.autoScanDrives, false);
  assert.deepEqual(manager.settings.manualAllowedRoots, [project]);
  assert.deepEqual(manager.settings.allowedRoots, [project]);
  assert.equal(config.state.allowAgents, false);
  for (const context of [existingContext, { kind: "secret-key" }]) {
    for (const [name, args] of [["agent_dispatch", { prompt: "test" }], ["agent_notify", { action: "send", to_agent: "codex:test", message: "test" }]]) {
      const result = await registry.callTool({ params: { name, arguments: args } }, context);
      assert.equal(result.isError, true, `${name} must be blocked`);
    }
  }
  await assert.rejects(controller.sendToSession({ id: "codex:missing", prompt: "test", forceQueue: true }), /智能体调度/);
  const beforeRoom = router.roomService.getRoomDetail(roomId).messages.length;
  await assert.rejects(router.roomService.postHumanMessage(roomId, { content: "@agent test" }), /ALLOW_AGENTS/);
  await assert.rejects(router.roomService.dispatchRoomFromMcp({ roomId, prompt: "test" }), /ALLOW_AGENTS/);
  assert.equal(router.roomService.getRoomDetail(roomId).messages.length, beforeRoom);
  const reopenedReadOnly = new RuntimeManager(root, { dataDir });
  t.after(() => reopenedReadOnly.dispose());
  assert.equal(reopenedReadOnly.settings.autoScanDrives, false);
  assert.deepEqual(reopenedReadOnly.settings.allowedRoots, [project]);
  assert.deepEqual(reopenedReadOnly.settings.manualAllowedRoots, [project]);
  assert.equal(reopenedReadOnly.settings.permissions.ALLOW_AGENTS, false);
  await manager.updatePermissionsBatch({ ...readOnly, ALLOW_WRITES: true, ALLOW_SHELL: true, ALLOW_AGENTS: true });
  assert.equal(manager.settings.autoScanDrives, false);
  assert.deepEqual(manager.settings.allowedRoots, [project]);
  assert.deepEqual(manager.settings.manualAllowedRoots, [project]);
  assert.equal(config.state.allowAgents, true);
  const reopened = new RuntimeManager(root, { dataDir });
  t.after(() => reopened.dispose());
  assert.equal(reopened.settings.autoScanDrives, false);
  assert.deepEqual(reopened.settings.allowedRoots, [project]);
  assert.deepEqual(reopened.settings.manualAllowedRoots, [project]);
  assert.equal(reopened.settings.permissions.ALLOW_AGENTS, true);
});

test("mesh links are selective and collisions preserve unrelated skills", async t => {
  const home = await temporary(t);
  const src = path.join(home, ".agents", "skills", "localmcp-mesh");
  const claude = path.join(home, ".claude", "skills", "localmcp-mesh");
  const conflict = path.join(home, ".dsh", "skills", "localmcp-mesh");
  await mkdir(conflict, { recursive: true });
  await writeFile(path.join(conflict, "SKILL.md"), "user skill");
  assert.throws(() => installMesh("", ["claude","dsh"], home));
  assert.equal(meshInstalled("", home), false);
  await assert.rejects(realpath(claude));
  installMesh("", ["claude","workbuddy"], home);
  assert.equal(await realpath(claude), await realpath(src));
  assert.ok(discoverLocalSkills({ homedir: home }).directories.find(d => d.id === "claude").linked);
  uninstallMesh("", home);
  await assert.rejects(realpath(claude));
  await assert.rejects(realpath(src));
  assert.equal(await readFile(path.join(conflict, "SKILL.md"), "utf8"), "user skill");
});

test("multi-language copy, localized release notes, and release-asset readiness verification", async t => {
  const { getUiCopy, pickLocalizedNotes, resolveUiLocale } = await import("../../src/ui/copy.js");

  assert.equal(resolveUiLocale("auto", "zh-CN"), "zh");
  assert.equal(resolveUiLocale("auto", "zh-HK"), "zh-Hant");
  assert.equal(resolveUiLocale("auto", "zh-Hant-TW"), "zh-Hant");
  assert.equal(resolveUiLocale("auto", "ja-JP"), "ja");
  assert.equal(resolveUiLocale("auto", "en-US"), "en");
  assert.equal(resolveUiLocale("auto", "fr-FR"), "fr");
  assert.equal(resolveUiLocale("auto", "es-419"), "es");
  assert.equal(resolveUiLocale("auto", "de-DE"), "de");
  assert.equal(resolveUiLocale("auto", "ko-KR"), "ko");
  assert.equal(resolveUiLocale("auto", "pt-BR"), "pt");
  assert.equal(resolveUiLocale("auto", "ru-RU"), "en");
  assert.equal(resolveUiLocale("ja", "zh-CN"), "ja");

  assert.equal(getUiCopy("zh").desktop.nav.settings, "通用设置");
  assert.equal(getUiCopy("zh").desktop.nav.about, "更新 / 关于");
  assert.equal(getUiCopy("en").desktop.nav.settings, "General");
  assert.equal(getUiCopy("en").desktop.nav.about, "Update / About");
  assert.equal(getUiCopy("ja").desktop.nav.settings, "一般設定");
  assert.equal(getUiCopy("ja").desktop.nav.about, "更新 / 概要");
  assert.equal(getUiCopy("zh").desktop.library.badgePrimary, "主技能库");
  assert.equal(getUiCopy("zh").desktop.library.badgeMesh, "已协同");
  assert.equal(getUiCopy("en").desktop.library.badgePrimary, "Primary");
  assert.equal(getUiCopy("ja").desktop.library.badgeMesh, "連携済");
  for (const locale of ["zh", "en", "ja"]) {
    assert.equal(getUiCopy(locale).desktop.library.badgeAcp, "ACP");
    assert.ok(getUiCopy(locale).desktop.library.statusAcpReady);
  }
  assert.equal(getUiCopy("zh").desktop.settings.secDisplay, "界面与语言");
  assert.equal(getUiCopy("en").desktop.settings.secDisplay, "Display & Language");
  assert.equal(getUiCopy("ja").desktop.settings.secDisplay, "表示と言語");
  assert.equal(getUiCopy("zh").desktop.about.copyInfoBtn, "复制信息");
  assert.equal(getUiCopy("en").desktop.about.copyInfoBtn, "Copy Info");
  assert.equal(getUiCopy("ja").desktop.about.copyInfoBtn, "情報をコピー");
  assert.equal(getUiCopy("zh").desktop.about.cancelDownloadBtn, "取消下载");
  assert.equal(getUiCopy("en").desktop.about.cancelDownloadBtn, "Cancel");
  assert.equal(getUiCopy("ja").desktop.about.cancelDownloadBtn, "キャンセル");
  assert.ok(getUiCopy("zh").desktop.about.cancelledDownloadToast);
  assert.ok(getUiCopy("en").desktop.about.cancelledDownloadToast);
  assert.ok(getUiCopy("ja").desktop.about.cancelledDownloadToast);

  const sampleUpdate = {
    notes: ["中文说明"],
    notesI18n: {
      zh: ["中文说明"],
      en: ["English note"],
      ja: ["日本語の更新内容"],
    },
  };
  assert.deepEqual(pickLocalizedNotes(sampleUpdate, "zh"), ["中文说明"]);
  assert.deepEqual(pickLocalizedNotes(sampleUpdate, "en"), ["English note"]);
  assert.deepEqual(pickLocalizedNotes(sampleUpdate, "ja"), ["日本語の更新内容"]);

  // Verify checkForUpdates skips unreleased 404 manifests and selects published release with notesI18n
  const dir = await temporary(t);
  let srvOrigin = "";
  const srv = createHttpServer((req, res) => {
    if (req.url === "/unreleased-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "99.0.0",
          notes: ["未构建完的版本"],
          notesI18n: { zh: ["未构建完的版本"], en: ["Pending build"], ja: ["ビルド中"] },
          releasePage: srvOrigin + "/releases",
          downloads: {
            patchManifest: srvOrigin + "/missing-99-manifest.json",
            winSetup: srvOrigin + "/missing-99-setup.exe",
            macZip: srvOrigin + "/missing-99-mac.zip",
            linuxAppImage: srvOrigin + "/missing-99-linux.AppImage",
            linuxArm64AppImage: srvOrigin + "/missing-99-linux.AppImage",
          },
        })
      );
      return;
    }
    if (req.url === "/published-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "98.0.0",
          notes: ["已就绪中文更新"],
          notesI18n: { zh: ["已就绪中文更新"], en: ["Published EN note"], ja: ["公開済み更新"] },
          releasePage: srvOrigin + "/releases",
          downloads: {
            patchManifest: srvOrigin + "/ready-98-manifest.json",
            winSetup: srvOrigin + "/ready-98-setup.exe",
            macZip: srvOrigin + "/ready-98-mac.zip",
            linuxAppImage: srvOrigin + "/ready-98-linux.AppImage",
            linuxArm64AppImage: srvOrigin + "/ready-98-linux.AppImage",
          },
        })
      );
      return;
    }
    if (req.url === "/ready-98-manifest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "98.0.0" }));
      return;
    }
    if (
      req.url === "/ready-98-setup.exe" ||
      req.url === "/ready-98-mac.zip" ||
      req.url === "/ready-98-linux.AppImage"
    ) {
      res.writeHead(200, { "content-length": "1024" });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  srvOrigin = ["http", "://127.0.0.1:", String(srv.address().port)].join("");

  const manager = new RuntimeManager(root, {
    dataDir: dir,
    updateSources: [srvOrigin + "/unreleased-version.json", srvOrigin + "/published-version.json"],
  });
  manager.saveSettings({ language: "ja" });
  assert.equal(manager.getSnapshot().settings.language, "ja");

  const upd = await manager.checkForUpdates({ silent: false });
  assert.equal(upd.hasUpdate, true);
  assert.equal(upd.latestVersion, "98.0.0");
  assert.deepEqual(upd.notesI18n.ja, ["公開済み更新"]);

  const { buildReleaseNotesMarkdown } = await import("../format-release-notes.mjs");
  const { computeReleasesToPrune } = await import("../prune-old-releases.mjs");
  const mdBody = buildReleaseNotesMarkdown({
    tagName: "v98.1.0",
    versionMeta: {
      version: "98.1.0",
      notesI18n: {
        zh: ["第一条中文说明", "第二条中文说明"],
        "zh-Hant": ["第一條繁體說明", "第二條繁體說明"],
        en: ["First EN note", "Second EN note"],
        ja: ["日本語ノート1", "日本語ノート2"],
        es: ["Primera nota ES", "Segunda nota ES"],
        ko: ["첫 번째 KO 노트", "두 번째 KO 노트"],
        fr: ["Première note FR", "Deuxième note FR"],
        de: ["Erster DE-Hinweis", "Zweiter DE-Hinweis"],
        pt: ["Primeira nota PT", "Segunda nota PT"],
      },
    },
    checksumLines: ["abc123  LocalMCP-98.1.0-win-x64.msi"],
  });
  assert.ok(mdBody.indexOf("win-x64.msi") < mdBody.indexOf("mac-arm64.dmg"));
  assert.ok(mdBody.indexOf("mac-arm64.dmg") < mdBody.indexOf("win-x64-portable.zip"));

  const ghSrv = createHttpServer((req, res) => {
    if (req.url === "/gh-latest") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          tag_name: "v98.1.0",
          html_url: "https://github.com/ssesweb/local-mcp/releases/tag/v98.1.0",
          body: mdBody,
          assets: [
            { name: "LocalMCP-98.1.0-win-x64.msi", browser_download_url: "https://example.com/win.msi" },
            { name: "LocalMCP-98.1.0-mac-arm64.zip", browser_download_url: "https://example.com/mac.zip" },
            { name: "SHA256SUMS.txt", browser_download_url: "https://example.com/SHA256SUMS.txt" },
          ],
        })
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => ghSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => { ghSrv.closeAllConnections?.(); ghSrv.close(); });
  const ghParsed = await manager.fetchSingleUpdateSource(`http://127.0.0.1:${ghSrv.address().port}/gh-latest`);
  assert.equal(ghParsed.checksumsUrl, "https://example.com/SHA256SUMS.txt");
  assert.deepEqual(ghParsed.notesI18n.zh, ["第一条中文说明", "第二条中文说明"]);
  assert.deepEqual(ghParsed.notesI18n["zh-Hant"], ["第一條繁體說明", "第二條繁體說明"]);
  assert.deepEqual(ghParsed.notesI18n.en, ["First EN note", "Second EN note"]);
  assert.deepEqual(ghParsed.notesI18n.ja, ["日本語ノート1", "日本語ノート2"]);
  assert.deepEqual(ghParsed.notesI18n.es, ["Primera nota ES", "Segunda nota ES"]);
  assert.deepEqual(ghParsed.notesI18n.ko, ["첫 번째 KO 노트", "두 번째 KO 노트"]);
  assert.deepEqual(ghParsed.notesI18n.fr, ["Première note FR", "Deuxième note FR"]);
  assert.deepEqual(ghParsed.notesI18n.de, ["Erster DE-Hinweis", "Zweiter DE-Hinweis"]);
  assert.deepEqual(ghParsed.notesI18n.pt, ["Primeira nota PT", "Segunda nota PT"]);

  const prunePlan = computeReleasesToPrune(
    ["v0.1.9", "v0.1.8", "v0.1.0", "v0.0.18", "v0.0.17", "v0.0.1"],
    "0.1.9"
  );
  assert.equal(prunePlan.activeSeries, "0.1");
  assert.deepEqual(prunePlan.keep, ["v0.1.9", "v0.1.8", "v0.1.0", "v0.0.18"]);
  assert.deepEqual(prunePlan.prune, ["v0.0.17", "v0.0.1"]);
});

test("unified tool catalog auto-injects mesh skill, cleans up on disable, and pins GUIDE.md to top of MCP instructions", async t => {
  const home = await temporary(t);
  const dataDir = await temporary(t);
  const { autoSyncMesh, cleanupOwnedMeshEverywhere } = await import("../../src/core/mesh.js");
  const { TOOL_CATALOG } = await import("../../src/core/tool-catalog.js");

  assert.ok(TOOL_CATALOG.some((e) => e.id === "codex" && e.engine === "codex"));
  assert.ok(TOOL_CATALOG.some((e) => e.id === "cursor" && e.meshTarget === true));

  const userSkillDir = path.join(home, ".cursor", "skills", "custom-user-skill");
  await mkdir(userSkillDir, { recursive: true });
  await writeFile(path.join(userSkillDir, "SKILL.md"), "---\nname: custom-user-skill\ndescription: keep me\n---\n");

  const sync1 = autoSyncMesh("", home, new Set(["codex"]));
  assert.equal(sync1.ok, true);
  assert.ok(sync1.linkedIds.includes("cursor"));
  assert.ok(sync1.linkedIds.includes("codex"));
  assert.equal(sync1.linkedIds.includes("windsurf"), false);

  await mkdir(path.join(home, ".zcode"), { recursive: true });
  const sync2 = autoSyncMesh("", home, new Set(["codex"]));
  assert.ok(sync2.linkedIds.includes("zcode"));

  const manager = new RuntimeManager(root, { dataDir });
  try {
    const discovered = await manager.discoverLocalTools({ autoSync: false, homedir: home });
    assert.equal(discovered.autoInjectMesh, true);
    const cursorRow = discovered.catalogRows.find((r) => r.id === "cursor");
    assert.ok(cursorRow);
    assert.equal(cursorRow.hasMesh, true);
    assert.equal(cursorRow.skillCount, 5);

    const afterOff = await manager.setAutoInjectMesh(false, { homedir: home });
    assert.equal(afterOff.autoInjectMesh, false);
    assert.equal(afterOff.installed, false);
    const cursorRowAfter = afterOff.catalogRows.find((r) => r.id === "cursor");
    assert.equal(cursorRowAfter.hasMesh, false);
    assert.equal(cursorRowAfter.skillCount, 1);
    assert.ok((await readFile(path.join(userSkillDir, "SKILL.md"), "utf8")).includes("keep me"));

    manager.saveGuideContent("- 默认中文直答\n- 删除先移回收站");
    const preview = await manager.buildInstructionPreview(undefined, { homedir: home });
    const firstBreak = preview.instructions.indexOf("\n\n");
    const guideIdx = preview.instructions.indexOf("Priority user guide");
    const defaultIdx = preview.instructions.indexOf("Default working practices:");
    assert.ok(firstBreak > 0, "expected header line break in instructions");
    assert.equal(
      guideIdx,
      firstBreak + 2,
      `expected GUIDE immediately after header (offset ${firstBreak + 2}), got ${guideIdx}`
    );
    assert.ok(guideIdx < defaultIdx);
    assert.ok(preview.instructions.includes("- 默认中文直答"));

    const liveOverride = await manager.buildInstructionPreview("- 临时预览规则", { homedir: home });
    assert.ok(liveOverride.instructions.includes("- 临时预览规则"));
  } finally {
    cleanupOwnedMeshEverywhere("", home);
    await manager.dispose();
  }
});

test("auto-localized skills (zh/en/ja), session.env auto-discovery, and cross-platform localmcp-calendar skill pack", async t => {
  const home = await temporary(t);
  const dataDir = await temporary(t);
  const calStorage = path.join(home, ".test-calendar-store");
  const { autoSyncMesh, uninstallMesh } = await import("../../src/core/mesh.js");
  const { buildDefaultHints } = await import("../../src/core/context-discovery.js");

  assert.ok(buildDefaultHints("win32", "zh")[0].includes("edit_file"));
  assert.ok(buildDefaultHints("darwin", "en")[0].includes("Prefer edit_file"));
  assert.ok(buildDefaultHints("darwin", "ja")[0].includes("を優先し"));

  autoSyncMesh("", home, new Set(["codex"]), "zh");
  const meshMdPath = path.join(home, ".agents", "skills", "localmcp-mesh", "SKILL.md");
  assert.ok((await readFile(meshMdPath, "utf8")).includes("本地多智能体协作"));

  autoSyncMesh("", home, new Set(["codex"]), "en");
  assert.ok((await readFile(meshMdPath, "utf8")).includes("Multi-Agent Collaboration"));

  autoSyncMesh("", home, new Set(["codex"]), "ja");
  assert.ok((await readFile(meshMdPath, "utf8")).includes("ローカルマルチエージェント連携"));

  uninstallMesh("", home);
  await assert.rejects(readFile(meshMdPath, "utf8"));

  const manager = new RuntimeManager(root, { dataDir });
  try {
    manager.saveSettings({ language: "zh" });
    const afterEnable = await manager.setSkillPackEnabled("calendar", true, { homedir: home });
    const calPack = afterEnable.skillPacks.find((p) => p.id === "calendar");
    assert.ok(calPack);
    assert.equal(calPack.installed, true);
    assert.equal(calPack.platformBadge, "WIN · MAC");

    const calMdPath = path.join(home, ".agents", "skills", "localmcp-calendar", "SKILL.md");
    const calScriptPath = path.join(home, ".agents", "skills", "localmcp-calendar", "calendar.mjs");
    assert.ok((await readFile(calMdPath, "utf8")).includes("本地日程写入与查询"));

    manager.saveSettings({ language: "en" });
    const enDiscovered = await manager.discoverLocalTools({ autoSync: true, homedir: home });
    assert.equal(enDiscovered.skillPacks.find((p) => p.id === "calendar").title, "Local Calendar & Reminders");
    assert.ok((await readFile(calMdPath, "utf8")).includes("Local Calendar & Reminders"));

    const runCal = (...cliArgs) =>
      JSON.parse(
        execFileSync(process.execPath, [calScriptPath, ...cliArgs], {
          encoding: "utf8",
          timeout: 10000,
          windowsHide: true,
          env: {
            ...process.env,
            LOCALMCP_CALENDAR_MOCK: "1",
            LOCALMCP_CALENDAR_DIR: calStorage,
          },
        })
      );

    const added = runCal(
      "add",
      "--title",
      "v0.1.4 Release Sync",
      "--start",
      "2026-12-08T10:00:00Z",
      "--duration",
      "45",
      "--location",
      "Room A",
      "--notes",
      "Verify Everything & Calendar pack",
      "--reminder",
      "10"
    );
    assert.equal(added.ok, true);
    assert.equal(added.event.title, "v0.1.4 Release Sync");
    const icsRaw = await readFile(added.event.icsPath, "utf8");
    assert.ok(icsRaw.includes("BEGIN:VCALENDAR"));
    assert.ok(icsRaw.includes("SUMMARY:v0.1.4 Release Sync"));
    assert.ok(icsRaw.includes("TRIGGER:-PT10M"));

    const listed = runCal("list", "--from", "2026-12-08T00:00:00Z", "--days", "3");
    assert.equal(listed.count, 1);
    assert.equal(listed.events[0].id, added.event.id);

    const removed = runCal("remove", "--id", added.event.id);
    assert.equal(removed.ok, true);
    const listedAfter = runCal("list", "--from", "2026-12-08T00:00:00Z", "--days", "3");
    assert.equal(listedAfter.count, 0);

    const afterDisable = await manager.setSkillPackEnabled("calendar", false, { homedir: home });
    assert.equal(afterDisable.skillPacks.find((p) => p.id === "calendar").installed, false);
    await assert.rejects(readFile(calMdPath, "utf8"));
  } finally {
    await manager.dispose();
  }
});

test("slimmed MCP context keeps tools/list under 16KB, prunes cross-platform tools, and preserves OAuth _meta only when needed", async t => {
  const dir = await temporary(t);
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: "1234567890", CONNECTION_MODE: "tunnel", TUNNEL_MODE: "cloudflare_named", PUBLIC_MCP_URL: "https://mcp.example.com/mcp" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  const extensibleTool = registry.descriptors.find((tool) => tool.name === "agent_project");
  extensibleTool.annotations = { ...extensibleTool.annotations, title: "Projects", customHint: false };
  const secretTools = registry.descriptorsFor({ kind: "secret-key" });
  const secretChars = JSON.stringify(secretTools).length;
  assert.ok(secretChars < 16000, `Expected slimmed tools/list < 16000 chars, got ${secretChars}`);
  assert.ok(secretTools.every((tool) => tool._meta === undefined && tool.title === undefined));
  assert.ok(secretTools.every((tool) => tool.inputSchema?.properties?.control_pin === undefined));

  const oauthTools = registry.descriptorsFor({ kind: "oauth" });
  assert.ok(oauthTools.some((tool) => tool._meta?.["openai/toolInvocation/invoking"]));
  assert.ok(oauthTools.some((tool) => Array.isArray(tool._meta?.securitySchemes)));
  const annotationDefaults = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  for (const tool of secretTools) {
    const oauthTool = oauthTools.find((candidate) => candidate.name === tool.name);
    assert.ok(oauthTool, `Missing OAuth descriptor for ${tool.name}`);
    assert.deepEqual({ ...annotationDefaults, ...tool.annotations }, { ...annotationDefaults, ...oauthTool.annotations }, `Effective annotation mismatch for ${tool.name}`);
  }
  assert.deepEqual(compactToolAnnotations({ ...annotationDefaults, title: "Keep", extension: false }), { title: "Keep", extension: false });
  const serializedProject = JSON.parse(JSON.stringify(secretTools)).find((tool) => tool.name === "agent_project");
  assert.equal(serializedProject.annotations.title, "Projects");
  assert.equal(serializedProject.annotations.customHint, false);
  assert.deepEqual(secretTools.find((tool) => tool.name === "read_file").annotations, {
    readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true,
  });
  assert.equal(secretTools.some((tool) => tool.name === "desktop_inspect"), false);
  assert.equal(secretTools.some((tool) => tool.name === "desktop_act"), false);
  assert.deepEqual({ ...annotationDefaults, ...secretTools.find((tool) => tool.name === "computer").annotations }, {
    readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false,
  });
  for (const name of ["localmcp_info", "agent_project", "agent_register"]) {
    for (const tools of [secretTools, oauthTools]) {
      assert.equal(({ ...annotationDefaults, ...tools.find((tool) => tool.name === name).annotations }).idempotentHint, false, `${name} must not promise idempotence for every action`);
    }
  }

  const statusRes = await registry.callTool(
    { params: { name: "computer_status", arguments: {} } },
    { kind: "secret-key" }
  );
  assert.equal(statusRes.isError, undefined);
  assert.ok(Array.isArray(statusRes.structuredContent.localSkills.skills));
  assert.ok(statusRes.structuredContent.hints.every((h) => !h.startsWith("[用户引导]")));
});

test("desktop settings atomic backup self-heals corrupted JSON and per-agent session switch persists", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  try {
    manager.saveSettings({ deviceName: "HealthyBox", disabledSessionEngines: ["dsh"] });
    // Second write populates .bak with previous valid settings
    manager.saveSettings({ deviceName: "HealthyBoxV2", disabledSessionEngines: ["dsh", "claude"] });
    assert.deepEqual(manager.settings.disabledSessionEngines, ["dsh", "claude"]);

    // Corrupt primary desktop-settings.json
    await writeFile(manager.settingsPath, "{ broken json !!!", "utf8");
    const recovered = manager.loadSettings();
    assert.equal(recovered.deviceName, "HealthyBox");
    assert.deepEqual(recovered.disabledSessionEngines, ["dsh"]);

    // Per-agent session toggle persists cleanly
    await manager.setSessionEngineEnabled("codex", false, { homedir: dir });
    assert.ok(manager.settings.disabledSessionEngines.includes("codex"));
    await manager.setSessionEngineEnabled("codex", true, { homedir: dir });
    assert.equal(manager.settings.disabledSessionEngines.includes("codex"), false);

    // resetSettingsToDefaults restores clean defaults
    const snap = manager.resetSettingsToDefaults();
    assert.equal(snap.settings.deviceName, "");
    assert.deepEqual(manager.settings.disabledSessionEngines, []);
  } finally {
    await manager.dispose();
  }
});

test("RuntimeManager hot-syncs external desktop-settings.json writes without stale memory overwrite", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  try {
    manager.saveSettings({ deviceName: "AgentSyncBox", theme: "light" });
    assert.equal(manager.getSnapshot().dataDir, dir);
    assert.equal(manager.getSnapshot().settings.frpConfigured, false);

    let emittedSnapshot = null;
    manager.on("state", (snap) => {
      emittedSnapshot = snap;
    });

    // Simulate malformed mid-write JSON on disk: should safely no-op without crashing
    const current = JSON.parse(await readFile(manager.settingsPath, "utf8"));
    await writeFile(manager.settingsPath, "{ invalid", "utf8");
    assert.equal(manager.syncSettingsFromDiskIfChanged({ emit: true }), false);

    // Simulate external Agent atomically writing FRP settings onto disk
    const updated = {
      ...current,
      tunnelProvider: "frp_custom",
      frpServerAddr: "frp.agent.example",
      frpServerPort: 7443,
      frpAuthToken: "agent-secret-token",
      frpProxyType: "http",
      frpCustomDomain: "mcp.agent.example",
      frpPublicUrl: "https://mcp.agent.example/mcp",
    };
    const nextMtime = new Date(Date.now() + 2000);
    await writeFile(manager.settingsPath, JSON.stringify(updated, null, 2), "utf8");
    const fsSync = await import("node:fs");
    fsSync.utimesSync(manager.settingsPath, nextMtime, nextMtime);

    const changed = manager.syncSettingsFromDiskIfChanged({ emit: true });
    assert.equal(changed, true);
    assert.equal(manager.settings.tunnelProvider, "frp_custom");
    assert.equal(manager.settings.frpServerAddr, "frp.agent.example");
    assert.equal(manager.settings.frpServerPort, 7443);
    assert.equal(manager.settings.frpPublicUrl, "https://mcp.agent.example");
    assert.ok(emittedSnapshot);
    assert.equal(emittedSnapshot.settings.frpConfigured, true);
    assert.equal(emittedSnapshot.settings.tunnelProvider, "frp_custom");

    // Subsequent unrelated saveSettings must preserve externally written FRP settings
    manager.saveSettings({ theme: "dark" });
    const persisted = JSON.parse(await readFile(manager.settingsPath, "utf8"));
    assert.equal(persisted.theme, "dark");
    assert.equal(persisted.tunnelProvider, "frp_custom");
    assert.equal(persisted.frpServerAddr, "frp.agent.example");
    assert.equal(persisted.frpPublicUrl, "https://mcp.agent.example");
  } finally {
    await manager.dispose();
  }
});

test("cleanupAllManagedSkillsEverywhere and cleanCachesAndInjections remove managed skills and caches while preserving user skills and config", async t => {
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  await mkdir(home, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const { autoSyncMesh, cleanupAllManagedSkillsEverywhere } = await import("../../src/core/mesh.js");
  const { installSkillPack } = await import("../../src/core/skill-packs.js");

  await mkdir(path.join(home, ".codex", "skills"), { recursive: true });
  await mkdir(path.join(home, ".claude", "skills"), { recursive: true });
  await mkdir(path.join(home, ".cursor", "skills"), { recursive: true });
  await mkdir(path.join(home, ".gemini", "skills"), { recursive: true });

  autoSyncMesh("", home, new Set(["codex", "claude"]), "zh");
  installSkillPack("localmcp-calendar", {
    primarySkillDir: "",
    homedir: home,
    locale: "zh",
    detectedEngines: new Set(["codex", "claude"]),
  });

  // Extra managed skill directory outside mesh/calendar names
  const extraManaged = path.join(home, ".gemini", "skills", "localmcp-extra");
  await mkdir(extraManaged, { recursive: true });
  await writeFile(path.join(extraManaged, "SKILL.md"), "---\nname: localmcp-extra\n---\n<!-- localmcp-managed: extra -->\n");

  // User-created unmanaged skills and user symlink must be preserved
  const userPrimarySkill = path.join(home, ".agents", "skills", "my-custom-skill");
  await mkdir(userPrimarySkill, { recursive: true });
  await writeFile(path.join(userPrimarySkill, "SKILL.md"), "---\nname: my-custom-skill\n---\n# User Skill\n");
  const userLinkedSkill = path.join(home, ".claude", "skills", "my-custom-skill");
  await symlink(userPrimarySkill, userLinkedSkill, process.platform === "win32" ? "junction" : "dir");
  const userCodexSkill = path.join(home, ".codex", "skills", "user-only");
  await mkdir(userCodexSkill, { recursive: true });
  await writeFile(path.join(userCodexSkill, "SKILL.md"), "# User Only\n");

  const rmgr = new RuntimeManager(root, { dataDir, mode: "installed" });
  t.after(() => rmgr.dispose());
  rmgr.saveSettings({
    deviceName: "KeepMyName",
    autoInjectMesh: true,
    enabledSkillPacks: ["localmcp-calendar"],
  });
  await writeFile(rmgr.guidePath, "# My Personal Guide\n");
  await writeFile(rmgr.baseEnvPath, "MCP_SERVER_NAME=KeepEnv\n");
  await writeFile(path.join(rmgr.downloadsDir, "old-installer.msi"), "x".repeat(4096));
  await writeFile(path.join(rmgr.artifactDir, "oauth-clients.json"), JSON.stringify({ clients: ["c1"] }));
  await writeFile(rmgr.mainLogPath, "log line 1\n".repeat(40));
  await writeFile(path.join(rmgr.logDir, "desktop-main.log.1"), "rotated log\n");
  await writeFile(path.join(rmgr.auditDir, "actions.jsonl"), '{"tool":"read_file"}\n');

  const hotRoot = path.join(rmgr.artifactDir, "hot-update");
  const legacyVerDir = path.join(hotRoot, "versions", "v0.1.9");
  const targetKeepDir = path.join(dir, "keep-node-modules");
  await mkdir(targetKeepDir, { recursive: true });
  await writeFile(path.join(targetKeepDir, "dep.json"), '{"keep":true}');
  await mkdir(legacyVerDir, { recursive: true });
  await writeFile(path.join(legacyVerDir, "stale.bin"), "y".repeat(2048));
  await symlink(targetKeepDir, path.join(legacyVerDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(path.join(hotRoot, "active.json"), JSON.stringify({ version: "0.1.10", dir: legacyVerDir }));

  const res = await rmgr.cleanCachesAndInjections({ homedir: home });
  assert.equal(res.ok, true);
  assert.ok(res.removedSkills >= 4, `expected >= 4 removed skills, got ${res.removedSkills}`);
  assert.ok(res.freedBytes >= 6144, `expected >= 6144 freed bytes, got ${res.freedBytes}`);
  assert.equal(rmgr.settings.autoInjectMesh, false);
  assert.equal(rmgr.settings.deviceName, "KeepMyName");

  // Managed skills are gone
  await assert.rejects(() => stat(path.join(home, ".agents", "skills", "localmcp-mesh")));
  await assert.rejects(() => stat(path.join(home, ".agents", "skills", "localmcp-calendar")));
  await assert.rejects(() => stat(path.join(home, ".codex", "skills", "localmcp-mesh")));
  await assert.rejects(() => stat(path.join(home, ".claude", "skills", "localmcp-calendar")));
  await assert.rejects(() => stat(extraManaged));

  // User skills remain intact
  assert.equal(await readFile(path.join(userPrimarySkill, "SKILL.md"), "utf8"), "---\nname: my-custom-skill\n---\n# User Skill\n");
  assert.ok((await stat(userLinkedSkill)).isDirectory());
  assert.equal(await readFile(path.join(userCodexSkill, "SKILL.md"), "utf8"), "# User Only\n");

  // Caches & legacy hot-update cleared without harming junction targets; user config preserved
  await assert.rejects(() => stat(path.join(rmgr.downloadsDir, "old-installer.msi")));
  await assert.rejects(() => stat(path.join(rmgr.artifactDir, "oauth-clients.json")));
  await assert.rejects(() => stat(path.join(rmgr.logDir, "desktop-main.log.1")));
  await assert.rejects(() => stat(hotRoot));
  assert.equal(await readFile(path.join(targetKeepDir, "dep.json"), "utf8"), '{"keep":true}');
  assert.equal(await readFile(rmgr.mainLogPath, "utf8"), "");
  assert.equal(await readFile(path.join(rmgr.auditDir, "actions.jsonl"), "utf8"), "");
  assert.equal(await readFile(rmgr.guidePath, "utf8"), "# My Personal Guide\n");
  assert.equal(await readFile(rmgr.baseEnvPath, "utf8"), "MCP_SERVER_NAME=KeepEnv\n");
  const persisted = JSON.parse(await readFile(rmgr.settingsPath, "utf8"));
  assert.equal(persisted.deviceName, "KeepMyName");
  assert.equal(persisted.autoInjectMesh, false);

  // Calling cleanupAllManagedSkillsEverywhere again is a clean no-op
  const second = cleanupAllManagedSkillsEverywhere("", home);
  assert.equal(second.removedCount, 0);
  assert.deepEqual(second.removedPaths, []);
});

test("factoryReset rotates 36-char UUID key and respects clearGuide flag, and prepareUninstall enforces mode guard", async t => {
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  await mkdir(home, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const rmgr = new RuntimeManager(root, { dataDir, mode: "installed" });
  t.after(() => rmgr.dispose());
  const oldKey = "custom-old-secret-123456";
  rmgr.saveSettings({
    deviceName: "OldDevice",
    theme: "dark",
    customSecretKey: oldKey,
    frpServerAddr: "frp.example.com",
  });
  await writeFile(rmgr.guidePath, "# Keep Me First\n");
  await writeFile(rmgr.baseEnvPath, "SECRET_KEY=from-dotenv\n");
  await writeFile(path.join(rmgr.artifactDir, "oauth-clients.json"), "{}");

  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const snapKeepGuide = await rmgr.factoryReset({ clearGuide: false, homedir: home });
  assert.equal(snapKeepGuide.settings.deviceName, "");
  assert.equal(snapKeepGuide.settings.theme, "auto");
  assert.equal(snapKeepGuide.settings.frpServerAddr, "");
  assert.equal(snapKeepGuide.settings.customSecretKey.length, 36);
  assert.match(snapKeepGuide.settings.customSecretKey, uuidRe);
  assert.notEqual(snapKeepGuide.settings.customSecretKey, oldKey);
  assert.equal(await readFile(rmgr.guidePath, "utf8"), "# Keep Me First\n");
  await assert.rejects(() => stat(rmgr.baseEnvPath));
  await assert.rejects(() => stat(path.join(rmgr.artifactDir, "oauth-clients.json")));

  const keyAfterFirstReset = snapKeepGuide.settings.customSecretKey;
  const snapClearGuide = await rmgr.factoryReset({ clearGuide: true, homedir: home });
  assert.equal(snapClearGuide.settings.customSecretKey.length, 36);
  assert.match(snapClearGuide.settings.customSecretKey, uuidRe);
  assert.notEqual(snapClearGuide.settings.customSecretKey, keyAfterFirstReset);
  await assert.rejects(() => stat(rmgr.guidePath));
  assert.equal(rmgr.readGuideContent(), "");

  // Dev mode must refuse self-uninstall
  const devMgr = new RuntimeManager(root, { dataDir: path.join(dir, "dev-data"), mode: "dev" });
  t.after(() => devMgr.dispose());
  await assert.rejects(() => devMgr.prepareUninstall({ purgeAllData: false, homedir: home }), /源码开发目录/);

  // Installed mode prepareUninstall succeeds and clears hot-update cache
  const hotDir = path.join(rmgr.artifactDir, "hot-update", "versions", "v0.1.10");
  await mkdir(hotDir, { recursive: true });
  await writeFile(path.join(hotDir, "a.js"), "console.log(1);");
  const uninstPrep = await rmgr.prepareUninstall({ purgeAllData: false, homedir: home });
  assert.equal(uninstPrep.ok, true);
  assert.equal(uninstPrep.purgeAllData, false);
  await assert.rejects(() => stat(path.join(rmgr.artifactDir, "hot-update")));

  const winUninstPs1 = hotUpdater.buildWindowsUninstallScript();
  assert.ok(winUninstPs1.includes("msiexec.exe"));
  assert.ok(winUninstPs1.includes("Uninstall *.exe"));
  const macUninstSh = hotUpdater.buildMacUninstallScript();
  assert.ok(macUninstSh.includes("$HOME/.Trash"));
  assert.ok(macUninstSh.includes("/usr/bin/hdiutil detach"));
});

test("skills exposure toggles isolate MCP instructions and computer_status without modifying disk files", async t => {
  const fakeHome = await temporary(t);
  const codexDir = path.join(fakeHome, ".codex", "skills");
  const alphaDir = path.join(codexDir, "alpha-skill");
  const betaDir = path.join(codexDir, "beta-skill");
  const gammaDir = path.join(fakeHome, ".claude", "skills", "gamma-skill");
  await mkdir(alphaDir, { recursive: true });
  await mkdir(betaDir, { recursive: true });
  await mkdir(gammaDir, { recursive: true });

  const alphaMd = '---\nname: alpha-skill\ndescription: "Quoted double description"\n---\nAlpha body\n';
  const betaMd = "---\nname: beta-skill\ndescription: 'Quoted single description'\n---\nBeta body\n";
  const gammaMd = "---\nname: gamma-skill\ndescription: Plain description\n---\nGamma body\n";
  await writeFile(path.join(alphaDir, "SKILL.md"), alphaMd, "utf8");
  await delay(20);
  await writeFile(path.join(betaDir, "SKILL.md"), betaMd, "utf8");
  await delay(20);
  await writeFile(path.join(gammaDir, "SKILL.md"), gammaMd, "utf8");

  const fullDiscovered = discoverLocalSkills({
    homedir: fakeHome,
    primarySkillDir: codexDir,
    disabledSkills: ["gamma-skill"],
    includeDisabled: true,
  });
  assert.equal(fullDiscovered.skills.length, 3);
  const alphaEntry = fullDiscovered.skills.find((s) => s.name === "alpha-skill");
  const betaEntry = fullDiscovered.skills.find((s) => s.name === "beta-skill");
  const gammaEntry = fullDiscovered.skills.find((s) => s.name === "gamma-skill");
  assert.equal(alphaEntry.description, "Quoted double description");
  assert.equal(alphaEntry.dirPath, alphaDir);
  assert.equal(alphaEntry.exposed, true);
  assert.equal(betaEntry.description, "Quoted single description");
  assert.equal(betaEntry.dirPath, betaDir);
  assert.equal(gammaEntry.exposed, false);
  assert.equal(fullDiscovered.mostRecentSkill.name, "beta-skill");
  assert.equal(fullDiscovered.mostRecentSkill.dirPath, betaDir);

  const filteredDiscovered = discoverLocalSkills({
    homedir: fakeHome,
    primarySkillDir: codexDir,
    disabledSkills: ["beta-skill", "gamma-skill"],
  });
  assert.deepEqual(filteredDiscovered.skills.map((s) => s.name), ["alpha-skill"]);
  assert.deepEqual(filteredDiscovered.activeDirectory.skills, ["alpha-skill"]);
  assert.equal(filteredDiscovered.activeDirectory.skillCount, 1);
  assert.equal(filteredDiscovered.mostRecentSkill.name, "alpha-skill");

  const sandboxDir = await temporary(t);
  const primaryCustomDir = path.join(sandboxDir, "skills-primary");
  const uid = randomUUID().slice(0, 8);
  const exposedName = `test-exposed-${uid}`;
  const hiddenName = `test-hidden-${uid}`;
  await mkdir(path.join(primaryCustomDir, exposedName), { recursive: true });
  await mkdir(path.join(primaryCustomDir, hiddenName), { recursive: true });
  const exposedMd = `---\nname: ${exposedName}\ndescription: "Exposed skill"\n---\n`;
  const hiddenMd = `---\nname: ${hiddenName}\ndescription: "Hidden skill"\n---\n`;
  await writeFile(path.join(primaryCustomDir, exposedName, "SKILL.md"), exposedMd, "utf8");
  await writeFile(path.join(primaryCustomDir, hiddenName, "SKILL.md"), hiddenMd, "utf8");

  const envPath = path.join(sandboxDir, ".env");
  await writeFile(
    envPath,
    [
      `SECRET_KEY=test-secret-key-${uid}`,
      `PRIMARY_SKILL_DIR=${JSON.stringify(primaryCustomDir)}`,
      "DISABLED_SKILLS=",
    ].join("\n"),
    "utf8"
  );

  const config = createRuntimeConfig({
    cwd: sandboxDir,
    env: { DOTENV_CONFIG_PATH: envPath, PRIMARY_SKILL_DIR: undefined, DISABLED_SKILLS: undefined },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(sandboxDir, "tasks"), defaultCwd: sandboxDir, providers: new Map() }),
  });

  const authCtx = { kind: "secret-key" };
  const initialInstructions = registry.getInstructions();
  assert.ok(initialInstructions.includes(exposedName));
  assert.ok(initialInstructions.includes(hiddenName));

  const initialStatus = (
    await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)
  ).structuredContent;
  assert.ok(initialStatus.localSkills.skills.includes(exposedName));
  assert.ok(initialStatus.localSkills.skills.includes(hiddenName));
  assert.ok(initialStatus.localSkills.activeDirectory.skills.includes(hiddenName));

  await writeFile(
    envPath,
    [
      `SECRET_KEY=test-secret-key-${uid}`,
      `PRIMARY_SKILL_DIR=${JSON.stringify(primaryCustomDir)}`,
      `DISABLED_SKILLS=${JSON.stringify(hiddenName)}`,
    ].join("\n"),
    "utf8"
  );
  assert.equal(config.reload({ force: true }), true);
  invalidateDiscoveryCache();

  const reloadedInstructions = registry.getInstructions();
  assert.ok(reloadedInstructions.includes(exposedName));
  assert.ok(!reloadedInstructions.includes(hiddenName));

  const reloadedStatus = (
    await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)
  ).structuredContent;
  assert.ok(reloadedStatus.localSkills.skills.includes(exposedName));
  assert.ok(!reloadedStatus.localSkills.skills.includes(hiddenName));
  assert.ok(!reloadedStatus.localSkills.activeDirectory.skills.includes(hiddenName));
  assert.equal(reloadedStatus.localSkills.totalCount, initialStatus.localSkills.totalCount - 1);

  const dataDir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir });
  manager.saveSettings({ primarySkillDir: primaryCustomDir });
  const afterHide = await manager.setSkillExposed(hiddenName, false, { homedir: fakeHome });
  assert.equal(afterHide.skills.find((s) => s.name === hiddenName)?.exposed, false);
  assert.equal(afterHide.skills.find((s) => s.name === exposedName)?.exposed, true);
  const previewAfterHide = await manager.buildInstructionPreview("");
  assert.ok(!previewAfterHide.instructions.includes(hiddenName));
  assert.ok(previewAfterHide.instructions.includes(exposedName));

  const afterBatchOff = await manager.setSkillsExposedBatch([exposedName, hiddenName], false, { homedir: fakeHome });
  assert.equal(afterBatchOff.skills.find((s) => s.name === exposedName)?.exposed, false);
  assert.equal(afterBatchOff.skills.find((s) => s.name === hiddenName)?.exposed, false);
  const previewAllOff = await manager.buildInstructionPreview("");
  assert.ok(!previewAllOff.instructions.includes(exposedName));
  assert.ok(!previewAllOff.instructions.includes(hiddenName));

  const afterBatchOn = await manager.setSkillsExposedBatch([exposedName, hiddenName], true, { homedir: fakeHome });
  assert.equal(afterBatchOn.skills.find((s) => s.name === exposedName)?.exposed, true);
  assert.equal(afterBatchOn.skills.find((s) => s.name === hiddenName)?.exposed, true);

  assert.equal(await readFile(path.join(primaryCustomDir, exposedName, "SKILL.md"), "utf8"), exposedMd);
  assert.equal(await readFile(path.join(primaryCustomDir, hiddenName, "SKILL.md"), "utf8"), hiddenMd);
  assert.equal(buildServerInstructions({ config }).includes(hiddenName), false);
});

test("discoverGlobalInstructionFiles deduplicates links, picks latest mtime in auto mode, and appends GUIDE.md", async t => {
  const {
    discoverGlobalInstructionFiles,
    resolveGlobalInstructionSource,
    buildServerInstructions,
  } = await import("../../src/core/context-discovery.js");
  const home = await temporary(t);
  const codexDir = path.join(home, ".codex");
  const claudeDir = path.join(home, ".claude");
  const geminiDir = path.join(home, ".gemini");
  await mkdir(codexDir, { recursive: true });
  await mkdir(claudeDir, { recursive: true });
  await mkdir(geminiDir, { recursive: true });

  const codexMd = path.join(codexDir, "AGENTS.md");
  const claudeMd = path.join(claudeDir, "CLAUDE.md");
  const geminiMd = path.join(geminiDir, "GEMINI.md");
  const guideMd = path.join(home, "GUIDE.md");

  await writeFile(codexMd, "# Codex Global\nAlways use UTF-8.", "utf8");
  await writeFile(geminiMd, "# Gemini Global\nPrefer concise replies.", "utf8");
  await writeFile(guideMd, "- Extra appended rule from GUIDE", "utf8");

  // Make GEMINI.md newer than AGENTS.md
  const older = new Date(Date.now() - 60_000);
  const newer = new Date(Date.now() + 5_000);
  await utimes(codexMd, older, older);
  await utimes(geminiMd, newer, newer);

  // Symlink CLAUDE.md -> AGENTS.md when OS permits; fallback to distinct file check
  let linked = false;
  try {
    await symlink(codexMd, claudeMd);
    linked = true;
  } catch {}

  const antigravityMd = path.join(geminiDir, "AGENTS.md");
  await writeFile(antigravityMd, "# Antigravity Global\nUse concise Chinese.", "utf8");
  await utimes(antigravityMd, older, older);

  const opencodeDir = path.join(home, ".config", "opencode");
  await mkdir(opencodeDir, { recursive: true });

  const discovered = discoverGlobalInstructionFiles({ homedir: home });
  assert.equal(discovered.files[0].fileName, "GEMINI.md");
  assert.ok(discovered.files.some((f) => f.id === "antigravity" && f.fileName === "AGENTS.md"));
  assert.ok(discovered.missing.some((m) => m.id === "opencode" && m.fileName === "AGENTS.md"));
  if (linked) {
    assert.equal(discovered.files.length, 3);
    const codexItem = discovered.files.find((f) => f.id === "codex");
    assert.ok(codexItem.sharedLabels.includes("Codex"));
    assert.ok(codexItem.sharedLabels.includes("Claude Code"));
  }

  const autoRes = resolveGlobalInstructionSource({ mode: "auto", homedir: home });
  assert.equal(autoRes.activeFile?.fileName, "GEMINI.md");
  assert.match(autoRes.raw, /Prefer concise replies/);

  const fileRes = resolveGlobalInstructionSource({ mode: "file", filePath: codexMd, homedir: home });
  assert.equal(fileRes.activeFile?.fileName, "AGENTS.md");

  const noneRes = resolveGlobalInstructionSource({ mode: "none", homedir: home });
  assert.equal(noneRes.activeFile, null);
  assert.equal(noneRes.raw, "");

  const merged = buildServerInstructions({
    config: {
      state: {
        platform: process.platform,
        serverName: "TestBox",
        version: "0.1.19",
        allowedRoots: [home],
        guideFilePath: guideMd,
        guideSourceMode: "auto",
        guideSourceFile: "",
        homedir: home,
        primarySkillDir: "",
        disabledSkills: [],
        uiLanguage: "zh",
      },
    },
  });
  const globalIdx = merged.indexOf("Prefer concise replies.");
  const appendIdx = merged.indexOf("Extra appended rule from GUIDE");
  assert.ok(globalIdx > 0, "global .md should be injected");
  assert.ok(appendIdx > globalIdx, "GUIDE.md should be appended after global .md");
});

test("pinnedSkills prioritizes up to 10 skills in discovery and MCP instructions while enforcing cap", async t => {
  const { discoverLocalSkills, buildServerInstructions } = await import("../../src/core/context-discovery.js");
  const { RuntimeManager } = (await import("../../desktop/runtime-manager.cjs")).default;

  const sandbox = await temporary(t);
  const fakeHome = path.join(sandbox, "home");
  const skillRoot = path.join(fakeHome, ".agents", "skills");
  for (let i = 1; i <= 12; i++) {
    const name = `skill-${String(i).padStart(2, "0")}`;
    const dir = path.join(skillRoot, name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Desc ${i}\n---\n`, "utf8");
  }

  const rmgr = new RuntimeManager(root, {
    dataDir: path.join(sandbox, "data"),
    binDir: path.join(sandbox, "bin"),
  });
  rmgr.saveSettings({ primarySkillDir: skillRoot });

  let lastRes = null;
  for (let i = 12; i >= 3; i--) {
    lastRes = await rmgr.setSkillPinned(`skill-${String(i).padStart(2, "0")}`, true, { homedir: fakeHome });
    assert.equal(Boolean(lastRes.pinLimitReached), false);
  }
  const overCap = await rmgr.setSkillPinned("skill-01", true, { homedir: fakeHome });
  assert.equal(overCap.pinLimitReached, true);
  assert.equal(overCap.maxPinnedSkills, 10);
  assert.equal(rmgr.settings.pinnedSkills.length, 10);

  const discovered = discoverLocalSkills({
    homedir: fakeHome,
    primarySkillDir: skillRoot,
    pinnedSkills: ["skill-12", "skill-11"],
    maxSkillsPreview: 3,
  });
  assert.equal(discovered.skills[0].name, "skill-11");
  assert.equal(discovered.skills[0].pinned, true);
  assert.equal(discovered.skills[1].name, "skill-12");
  assert.equal(discovered.skills[1].pinned, true);
  assert.ok(discovered.activeDirectory.skills.includes("skill-12"));
  assert.ok(discovered.activeDirectory.skills.includes("skill-11"));

  const instructions = buildServerInstructions({
    config: {
      state: {
        platform: process.platform,
        serverName: "PinBox",
        version: "0.1.19",
        allowedRoots: [sandbox],
        guideFilePath: path.join(sandbox, "GUIDE.md"),
        primarySkillDir: skillRoot,
        disabledSkills: [],
        pinnedSkills: ["skill-12"],
        uiLanguage: "zh",
      },
    },
  });
  assert.match(instructions, /skill-12/);
});

test("YAML skill description parser, macOS AppleLanguages auto-locale, and macOS .app relaunch helper", async t => {
  const { extractSkillDescription } = await import("../../src/core/context-discovery.js");
  const { parseMacAppleLanguagesOutput } = await import("../../src/core/config.js");
  const { detectSystemLocale, resolveRuntimeLocale } = await import("../../src/ui/copy.js");
  const { listSkillPacks } = await import("../../src/core/skill-packs.js");
  const hotUpdater = (await import("../../desktop/hot-updater.cjs")).default;

  // 1. Folded block scalar (`>-`) with CJK + mixed ASCII/CJK line wraps
  assert.equal(
    extractSkillDescription(
      [
        "---",
        "name: ascendc-operator-code-gen",
        "description: >-",
        "  根据设计文档生成 AscendC 算子完整代码实现并完成框架适配。当设计文档已完成，",
        "  需要生成 op_host/op_kernel 代码、注册到 PyTorch 框架或编译测试时使用。",
        "---",
        "# Body",
      ].join("\n")
    ),
    "根据设计文档生成 AscendC 算子完整代码实现并完成框架适配。当设计文档已完成，需要生成 op_host/op_kernel 代码、注册到 PyTorch 框架或编译测试时使用。"
  );

  // 2. Folded block scalar with ASCII token at line end (`P/R\n  素材分工`)
  assert.equal(
    extractSkillDescription(
      [
        "---",
        "name: creatoros-premium-suite",
        "description: >-",
        "  覆盖事实证据、P/R",
        "  素材分工与尺寸验收。",
        "---",
      ].join("\n")
    ),
    "覆盖事实证据、P/R 素材分工与尺寸验收。"
  );

  // 3. Plain multi-line YAML scalar (`clawdhub` style) stops before next YAML key
  assert.equal(
    extractSkillDescription(
      [
        "---",
        "name: clawdhub",
        "description: Use the ClawdHub CLI to search, install, update, and publish agent",
        "  skills from clawdhub.com. Use when you need to fetch new skills on the fly.",
        "metadata:",
        "  description: should-not-match-nested-or-next-key",
        "---",
      ].join("\n")
    ),
    "Use the ClawdHub CLI to search, install, update, and publish agent skills from clawdhub.com. Use when you need to fetch new skills on the fly."
  );

  // 4. Escaped double quotes & single-quoted '' escape & ignoring body `description:` when frontmatter lacks it
  assert.equal(
    extractSkillDescription('---\nname: stt\ndescription: "Use for \\"speech to text\\" and \\"语音转文字\\"."\n---\n'),
    'Use for "speech to text" and "语音转文字".'
  );
  assert.equal(
    extractSkillDescription("---\nname: sq\ndescription: 'It''s ready'\n---\n"),
    "It's ready"
  );
  assert.equal(
    extractSkillDescription("---\nname: nodsc\n---\n\ndescription: body-line-must-not-leak\n"),
    ""
  );

  // 5. macOS AppleLanguages parsing & Node 21+ navigator.language immunity
  assert.equal(parseMacAppleLanguagesOutput('(\n    "zh-Hans-SG",\n    "en-SG"\n)\n'), "zh-Hans-SG");
  assert.equal(parseMacAppleLanguagesOutput('(\n    ja-JP\n)\n'), "ja-JP");
  const prevSysLocale = process.env.LOCAL_MCP_SYSTEM_LOCALE;
  try {
    process.env.LOCAL_MCP_SYSTEM_LOCALE = "zh-Hans-SG";
    assert.equal(detectSystemLocale(), "zh-Hans-SG");
    assert.equal(resolveRuntimeLocale("auto"), "zh");
  } finally {
    if (prevSysLocale === undefined) {
      delete process.env.LOCAL_MCP_SYSTEM_LOCALE;
    } else {
      process.env.LOCAL_MCP_SYSTEM_LOCALE = prevSysLocale;
    }
  }

  // 6. listSkillPacks exposes tri-lingual i18n dictionary for instant renderer locale sync
  const fakeHome = await temporary(t);
  const packs = listSkillPacks({ homedir: fakeHome, locale: "en" });
  const cal = packs.find((p) => p.id === "calendar");
  assert.ok(cal);
  assert.equal(cal.title, "Local Calendar & Reminders");
  assert.equal(cal.i18n.zh.title, "本地日程写入与查询");
  assert.ok(cal.i18n.ja.title.length > 0);

  // 7. macOS .app relaunch helper strips hot-override env vars and passes --hot-relaunch --show-window
  const tmpDir = await temporary(t);
  let capturedSpawn = null;
  const rel = hotUpdater.launchMacAppRelaunch({
    currentPid: 42424,
    appBundlePath: "/Applications/LocalMCP.app",
    relaunchArgs: ["--hot-relaunch", "--show-window", "--reconnect-once"],
    env: {
      PATH: "/usr/bin:/bin",
      LOCAL_MCP_HOT_OVERRIDE_ACTIVE: "/tmp/old-hot",
      LOCAL_MCP_BUNDLED_APP_DIR: "/Applications/LocalMCP.app/Contents/Resources/app",
    },
    spawnFn: (cmd, args, opts) => {
      capturedSpawn = { cmd, args, opts };
      return { unref() {} };
    },
    tmpDir,
  });
  assert.ok(capturedSpawn);
  assert.equal(capturedSpawn.cmd, "/bin/sh");
  assert.equal(capturedSpawn.opts.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE, undefined);
  assert.equal(capturedSpawn.opts.env.LOCAL_MCP_BUNDLED_APP_DIR, undefined);
  assert.equal(capturedSpawn.opts.env.__MCP_REL_PID, "42424");
  assert.equal(capturedSpawn.opts.env.__MCP_REL_RECONNECT, "1");
  assert.equal(capturedSpawn.opts.env.__MCP_REL_SILENT, "0");
  const relScript = await readFile(rel.scriptPath, "utf8");
  assert.ok(relScript.includes('mac_open_app "$__MCP_REL_APP"'));
  assert.ok(relScript.includes('/usr/bin/open -a "$APP_TGT" --args --hot-relaunch --show-window --reconnect-once'));
  assert.ok(relScript.includes('/usr/bin/open -n -a "$APP_TGT" --args --hot-relaunch --show-window --reconnect-once'));
});

test("onboarding, copy-security ack, and tray-lightweight flags persist, hot-sync, reset, and cover zh/en/ja copy", async (t) => {
  const { getUiCopy } = await import("../../src/ui/copy.js");
  for (const loc of ["zh", "en", "ja"]) {
    const copy = getUiCopy(loc);
    assert.ok(copy.desktop?.quickGuide?.title);
    assert.ok(copy.desktop?.quickGuide?.doneBtn);
    assert.ok(copy.desktop.quickGuide.steps.mobile.download);
    assert.ok(copy.desktop.quickGuide.steps.mobile.desc);
    assert.ok(copy.desktop.quickGuide.steps.domain.agentTask);
    for (const stepId of ["connect", "domain", "context"]) {
      assert.ok(copy.desktop.quickGuide.steps?.[stepId]?.title);
      assert.ok(copy.desktop.quickGuide.steps?.[stepId]?.desc);
      assert.equal(Array.isArray(copy.desktop.quickGuide.steps?.[stepId]?.keywords), true);
      assert.equal(copy.desktop.quickGuide.steps[stepId].keywords.length, 4);
      assert.ok(copy.desktop.quickGuide.steps?.[stepId]?.actionLabel);
    }
    assert.ok(copy.desktop?.copySecurity?.title);
    assert.ok(copy.desktop?.copySecurity?.confirmBtn);
    assert.ok(copy.desktop?.copySecurity?.descTemp);
    assert.ok(copy.desktop?.copySecurity?.descFixed);
    assert.ok(copy.desktop?.trayLightweightNotice?.title);
    assert.ok(copy.desktop?.trayLightweightNotice?.body);
  }

  const dataDir = await realpath(await temporary(t));
  const manager = new RuntimeManager(root, { dataDir });

  const initSnap = manager.getSnapshot();
  assert.equal(initSnap.arch, process.arch);
  assert.equal(initSnap.settings.onboardingDismissed, false);
  assert.equal(initSnap.settings.copySecurityAcked, false);
  assert.equal(initSnap.settings.trayLightweightNotified, false);

  manager.saveSettings({
    onboardingDismissed: true,
    copySecurityAcked: true,
  });
  const afterAck = manager.getSnapshot();
  assert.equal(afterAck.settings.onboardingDismissed, true);
  assert.equal(afterAck.settings.copySecurityAcked, true);
  assert.equal(afterAck.settings.trayLightweightNotified, false);

  // External disk write hot-syncs cleanly
  const settingsFile = path.join(dataDir, ".mcp-artifacts", "desktop-settings.json");
  const diskJson = JSON.parse(await readFile(settingsFile, "utf8"));
  diskJson.trayLightweightNotified = true;
  diskJson.copySecurityAcked = false;
  await utimes(settingsFile, new Date(), new Date(Date.now() + 2500));
  await writeFile(settingsFile, JSON.stringify(diskJson, null, 2));
  await utimes(settingsFile, new Date(), new Date(Date.now() + 3000));
  manager.syncSettingsFromDiskIfChanged({ emit: false });
  const afterDisk = manager.getSnapshot();
  assert.equal(afterDisk.settings.trayLightweightNotified, true);
  assert.equal(afterDisk.settings.copySecurityAcked, false);

  // Factory reset clears all one-time acknowledgements back to false
  const afterReset = await manager.factoryReset({ clearGuide: false, homedir: dataDir });
  assert.equal(afterReset.settings.onboardingDismissed, false);
  assert.equal(afterReset.settings.copySecurityAcked, false);
  assert.equal(afterReset.settings.trayLightweightNotified, false);
});

test("renderer CSP locks script-src to self and commitSingleSnapshotOnAssets excludes stray files outside allowlisted asset directories", async (t) => {
  const indexHtml = await readFile(path.join(root, "desktop", "renderer-dist", "index.html"), "utf8");
  assert.match(indexHtml, /http-equiv="Content-Security-Policy"/);
  assert.match(indexHtml, /script-src 'self'/);
  assert.match(indexHtml, /object-src 'none'/);
  assert.match(indexHtml, /base-uri 'self'/);

  const mainCjsSource = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.match(mainCjsSource, /function isSafeExternalUrl\(/);
  assert.match(mainCjsSource, /parsed\.username \|\| parsed\.password/);

  const { commitSingleSnapshotOnAssets } = await import("../update-wechat-group-qr.mjs");
  const repoDir = await realpath(await temporary(t));
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);

  await mkdir(path.join(repoDir, "community"), { recursive: true });
  await mkdir(path.join(repoDir, "tutorials"), { recursive: true });
  await writeFile(path.join(repoDir, "community", "wechat-group-meta.json"), '{"ok":true}\n');
  await writeFile(path.join(repoDir, "tutorials", "manifest.json"), '{"rev":"1"}\n');
  await writeFile(path.join(repoDir, "stray-secret.env"), "SECRET=do-not-commit\n");
  execFileSync("git", ["-C", repoDir, "add", "stray-secret.env"]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "seed with tracked stray file"]);

  commitSingleSnapshotOnAssets(repoDir, "chore(assets): allowlist snapshot", false);
  const trackedFiles = execFileSync("git", ["-C", repoDir, "ls-tree", "-r", "--name-only", "assets"], {
    encoding: "utf8",
  })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  assert.deepEqual(trackedFiles, ["community/wechat-group-meta.json", "tutorials/manifest.json"]);
  const commitCount = execFileSync("git", ["-C", repoDir, "rev-list", "--count", "assets"], {
    encoding: "utf8",
  }).trim();
  assert.equal(commitCount, "1");
});

test("Web Workbench upgrade: persistent URL login + IP unlock on secret rotation, SPA deep-links, skills/goal, file preview/edit/download, diff, and keep-alive shell", async (t) => {
  const http = await import("node:http");
  const { createUiRouter } = await import("../../src/ui/api.js");
  const { getUiCopy } = await import("../../src/ui/copy.js");

  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const workspaceRaw = path.join(dir, "workspace");
  const outsideDir = path.join(dir, "outside");
  await mkdir(home, { recursive: true });
  await mkdir(workspaceRaw, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  const allowedRoot = await realpath(workspaceRaw);

  // Seed a local skill
  const skillDir = path.join(home, ".agents", "skills", "demo-review");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    path.join(skillDir, "SKILL.md"),
    "---\nname: demo-review\ndescription: Review code carefully\n---\n# Demo Review\n",
    "utf8"
  );

  // Seed sample text, large (>512KB), binary, and image files inside allowedRoot + one outside file
  const sampleTxt = path.join(allowedRoot, "hello.txt");
  const largeTxt = path.join(allowedRoot, "huge.log");
  const binFile = path.join(allowedRoot, "blob.bin");
  const outsideFile = path.join(outsideDir, "secret.txt");
  await writeFile(sampleTxt, "line 1\nline 2\n", "utf8");
  await writeFile(largeTxt, "A".repeat(540 * 1024), "utf8");
  await writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x01, 0x02]));
  await writeFile(outsideFile, "do not leak", "utf8");

  const envVars = {
    SECRET_KEY: "wb-persist-secret-alpha-1",
    CONNECTION_MODE: "tunnel",
    LOCAL_CONTROL_ROOTS: allowedRoot,
    ALLOW_WRITES: "1",
    ALLOW_SHELL: "1",
    ALLOW_AGENTS: "1",
  };
  const config = createRuntimeConfig({ cwd: allowedRoot, env: envVars });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const dispatched = [];
  const providers = new Map([
    [
      "codex",
      {
        probe: () => ({ engine: "codex", available: true, supportsPush: true }),
        async dispatch(opts) {
          dispatched.push(opts);
          return { sessionId: "wb-sess-001", status: "working", transport: "codex_exec" };
        },
        async pushMessage() {
          return { delivered: true };
        },
      },
    ],
  ]);
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: allowedRoot,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || allowedRoot, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers,
  });

  const uiRouter1 = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home });
  t.after(() => uiRouter1.close());

  const srv1 = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await uiRouter1.handle(req, res, url);
    if (!handled) res.writeHead(404).end("nope");
  });
  await new Promise((resolve) => srv1.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv1.closeAllConnections?.();
    return new Promise((resolve) => srv1.close(resolve));
  });
  const origin1 = `http://127.0.0.1:${srv1.address().port}`;

  // 1. Unauthenticated /remote/chat deep-link routes serve unified SSR auth page, while static assets still serve JS under /assets/*
  for (const deepPath of ["/remote/chat/codex/session/abc-123", "/remote/chat/codex/sessionabc-123"]) {
    const deepRes = await fetch(`${origin1}${deepPath}`);
    assert.equal(deepRes.status, 200);
    const html = await deepRes.text();
    assert.match(html, /<!doctype html>/i);
    assert.ok(html.includes('id="js-auth-form"'));
    assert.ok(html.includes('id="js-paste-btn"'));
    assert.ok(html.includes('id="js-reveal-btn"'));
    assert.ok(html.includes('id="js-theme-btn"'));
    assert.ok(!html.includes("/assets/app.js"));
    assert.ok(!html.includes("/ui/app.js"));
  }
  const themeInitRes = await fetch(`${origin1}/assets/theme-init.js`);
  assert.equal(themeInitRes.status, 200);
  assert.match(themeInitRes.headers.get("content-type") || "", /javascript/);
  assert.match(themeInitRes.headers.get("content-security-policy") || "", /script-src 'self'/);
  const themeInitSrc = await themeInitRes.text();
  assert.match(themeInitSrc, /lmcp_ui_theme/);
  assert.match(themeInitSrc, /prefers-color-scheme:\s*dark/);

  for (const lang of ["zh", "en", "ja"]) {
    const c = getUiCopy(lang);
    for (const k of ["label", "auto", "light", "dark", "autoHint", "lightHint", "darkHint", "switchTip"]) {
      assert.ok(typeof c.theme?.[k] === "string" && c.theme[k].length > 0, `Missing copy.theme.${k} for ${lang}`);
    }
  }

  const appJsRes = await fetch(`${origin1}/assets/app.js`);
  assert.equal(appJsRes.status, 200);
  assert.match(appJsRes.headers.get("content-type") || "", /javascript/);
  assert.match(appJsRes.headers.get("content-security-policy") || "", /font-src 'self'/);

  for (const weight of [500, 600, 700]) {
    const fontRes = await fetch(`${origin1}/assets/fonts/chakra-petch-${weight}.woff2`);
    assert.equal(fontRes.status, 200);
    assert.equal(fontRes.headers.get("content-type"), "font/woff2");
    const fontBuf = Buffer.from(await fontRes.arrayBuffer());
    assert.equal(fontBuf.subarray(0, 4).toString("ascii"), "wOF2");
  }
  const missingFontRes = await fetch(`${origin1}/assets/fonts/missing.woff2`);
  assert.equal(missingFontRes.status, 404);

  const uiCssSrc = await readFile(path.join(root, "src", "ui", "public", "styles.css"), "utf8");
  assert.match(uiCssSrc, /--font-display:/);
  assert.match(uiCssSrc, /--font-sans:/);
  assert.match(uiCssSrc, /--font-mono:/);
  assert.match(uiCssSrc, /@media\s*\(max-width:\s*639px\)/);
  assert.match(uiCssSrc, /@media\s*\(min-width:\s*640px\)\s*and\s*\(max-width:\s*959px\)/);
  assert.match(uiCssSrc, /@media\s*\(min-width:\s*960px\)\s*and\s*\(max-width:\s*1279px\)/);
  assert.match(uiCssSrc, /@media\s*\(min-width:\s*1920px\)/);
  assert.match(uiCssSrc, /@media\s*\(max-height:\s*540px\)/);

  // 2. Full connector URL pasted directly into /api/ui/login succeeds and returns persistent cookie
  const loginRes = await fetch(`${origin1}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "https://mcp-win.quietphoenix.top/mcp?secret-key=wb-persist-secret-alpha-1" }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get("set-cookie") || "";
  assert.match(setCookie, /lmcp_ui_sess=/);
  assert.match(setCookie, /Max-Age=2592000/);
  const cookieHeader = setCookie.split(";")[0];

  // Authenticated SPA deep-link routes serve index.html with theme-init.js before styles.css
  for (const deepPath of ["/remote/chat/codex/session/abc-123", "/remote/chat/codex/sessionabc-123"]) {
    const deepAuthed = await fetch(`${origin1}${deepPath}`, { headers: { Cookie: cookieHeader } });
    assert.equal(deepAuthed.status, 200);
    const html = await deepAuthed.text();
    assert.match(html, /<!doctype html>/i);
    assert.ok(!/<html[^>]*\bclass="dark"/i.test(html), "index.html should not hardcode dark class");
    const themeInitIdx = html.indexOf("/assets/theme-init.js");
    const stylesIdx = html.indexOf("/assets/styles.css");
    assert.ok(themeInitIdx > 0 && stylesIdx > themeInitIdx, "theme-init.js must load synchronously before styles.css");
    assert.match(html, /\/assets\/app\.js/);
  }

  // Cookie survives a fresh router restart with the same SECRET_KEY
  const uiRouter2 = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home });
  t.after(() => uiRouter2.close());
  const srv2 = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    await uiRouter2.handle(req, res, url);
  });
  await new Promise((resolve) => srv2.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv2.closeAllConnections?.();
    return new Promise((resolve) => srv2.close(resolve));
  });
  const origin2 = `http://127.0.0.1:${srv2.address().port}`;
  const checkRestart = await fetch(`${origin2}/api/ui/session-check`, { headers: { Cookie: cookieHeader } });
  const checkRestartJson = await checkRestart.json();
  assert.equal(checkRestartJson.authenticated, true);

  // 3. Skills discovery + Skills/GOAL prompt enhancement on create
  const skillsRes = await fetch(`${origin1}/api/ui/skills`, { headers: { Cookie: cookieHeader } });
  const skillsJson = await skillsRes.json();
  assert.equal(skillsJson.ok, true);
  assert.ok(skillsJson.skills.some((s) => s.name === "demo-review"));

  const createSessRes = await fetch(`${origin1}/api/ui/sessions/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({
      engine: "codex",
      cwd: allowedRoot,
      prompt: "Check build",
      skills: ["demo-review"],
      goalMode: true,
    }),
  });
  assert.equal(createSessRes.status, 200);
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].prompt, /\[GOAL MODE\]/);
  assert.match(dispatched[0].prompt, /\[SKILL REFERENCES\]/);
  assert.match(dispatched[0].prompt, /demo-review/);

  // 4. Workspace files list, text preview, edit save, large/binary download, and outside-root block
  const filesRes = await fetch(`${origin1}/api/ui/workspace/files?cwd=${encodeURIComponent(allowedRoot)}`, {
    headers: { Cookie: cookieHeader },
  });
  const filesJson = await filesRes.json();
  assert.equal(filesJson.ok, true);
  assert.ok(filesJson.entries.some((e) => e.name === "hello.txt"));

  const txtRes = await fetch(`${origin1}/api/ui/workspace/file?path=${encodeURIComponent(sampleTxt)}`, {
    headers: { Cookie: cookieHeader },
  });
  const txtJson = await txtRes.json();
  assert.equal(txtJson.kind, "text");
  assert.equal(txtJson.editable, true);
  assert.equal(txtJson.content, "line 1\nline 2\n");

  const saveRes = await fetch(`${origin1}/api/ui/workspace/file`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ path: sampleTxt, content: "line 1\nupdated!\n" }),
  });
  assert.equal(saveRes.status, 200);
  assert.equal(await readFile(sampleTxt, "utf8"), "line 1\nupdated!\n");

  const largeRes = await fetch(`${origin1}/api/ui/workspace/file?path=${encodeURIComponent(largeTxt)}`, {
    headers: { Cookie: cookieHeader },
  });
  const largeJson = await largeRes.json();
  assert.equal(largeJson.kind, "download");
  assert.equal(largeJson.reason, "too_large");

  const binRes = await fetch(`${origin1}/api/ui/workspace/file?path=${encodeURIComponent(binFile)}`, {
    headers: { Cookie: cookieHeader },
  });
  const binJson = await binRes.json();
  assert.equal(binJson.kind, "download");
  assert.equal(binJson.reason, "binary");

  const dlRes = await fetch(`${origin1}${largeJson.downloadUrl}`, { headers: { Cookie: cookieHeader } });
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get("content-disposition") || "", /attachment/);

  const outsideRes = await fetch(`${origin1}/api/ui/workspace/file?path=${encodeURIComponent(outsideFile)}`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(outsideRes.status, 403);
  const outsideJson = await outsideRes.json();
  assert.equal(outsideJson.code, "OUTSIDE_ROOTS");

  const missingRes = await fetch(`${origin1}/api/ui/workspace/file?path=${encodeURIComponent(path.join(allowedRoot, "does-not-exist.md"))}`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(missingRes.status, 404);
  const missingJson = await missingRes.json();
  assert.equal(missingJson.code, "NOT_FOUND");

  const sampleHtml = path.join(allowedRoot, "report.html");
  await writeFile(sampleHtml, "<!doctype html><html><body><h1>Hi</h1><script>window.__ok=1;</script></body></html>", "utf8");
  const htmlPrevRes = await fetch(`${origin1}/api/ui/workspace/html-preview?path=${encodeURIComponent(sampleHtml)}`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(htmlPrevRes.status, 200);
  const htmlPrevCsp = htmlPrevRes.headers.get("content-security-policy") || "";
  assert.match(htmlPrevCsp, /sandbox allow-scripts/);
  assert.ok(!htmlPrevCsp.includes("allow-same-origin"));
  const outsideHtmlRes = await fetch(`${origin1}/api/ui/workspace/html-preview?path=${encodeURIComponent(outsideFile)}`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(outsideHtmlRes.status, 403);

  const parserAssetRes = await fetch(`${origin1}/assets/markdown-parser.js`);
  assert.equal(parserAssetRes.status, 200);
  const routingAssetRes = await fetch(`${origin1}/assets/preview-routing.js`);
  assert.equal(routingAssetRes.status, 200);

  // 5. Persistent keep-alive Shell: open, execute, verify output, reconnect replay from since=0, close
  const openShellRes = await fetch(`${origin1}/api/ui/shell/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ cwd: allowedRoot }),
  });
  const openShellJson = await openShellRes.json();
  assert.equal(openShellRes.status, 200);
  const shellId = openShellJson.shell.id;
  assert.ok(shellId);

  const sendShellRes = await fetch(`${origin1}/api/ui/shell/input`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ id: shellId, data: "echo LMCP_SHELL_ALIVE_99" }),
  });
  assert.equal(sendShellRes.status, 200);

  let combinedOut = "";
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 120));
    const outRes = await fetch(`${origin1}/api/ui/shell/output?id=${encodeURIComponent(shellId)}&since=0`, {
      headers: { Cookie: cookieHeader },
    });
    const outJson = await outRes.json();
    combinedOut = (outJson.chunks || []).map((c) => c.data).join("");
    if (combinedOut.includes("LMCP_SHELL_ALIVE_99")) break;
  }
  assert.match(combinedOut, /LMCP_SHELL_ALIVE_99/);

  const closeShellRes = await fetch(`${origin1}/api/ui/shell/close`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ id: shellId }),
  });
  assert.equal(closeShellRes.status, 200);

  // 6. IP rate-limit lockout after 8 failures -> rotating SECRET_KEY immediately unlocks & revokes old cookie
  for (let i = 0; i < 8; i++) {
    const bad = await fetch(`${origin1}/api/ui/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "wrong-key" }),
    });
    assert.equal(bad.status, 401);
  }
  const lockedRes = await fetch(`${origin1}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "wb-persist-secret-alpha-1" }),
  });
  assert.equal(lockedRes.status, 429);

  config.state.secretKey = "wb-persist-secret-beta-2";
  const oldCookieCheck = await fetch(`${origin1}/api/ui/session-check`, { headers: { Cookie: cookieHeader } });
  assert.equal((await oldCookieCheck.json()).authenticated, false);

  const unlockedRes = await fetch(`${origin1}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "wb-persist-secret-beta-2" }),
  });
  assert.equal(unlockedRes.status, 200);

  // 7. Trilingual copy & Desktop UI assertions (rename to Workbench, secret auto-hide scope)
  for (const lang of ["zh", "en", "ja"]) {
    const c = getUiCopy(lang);
    assert.ok(c.remoteModal.button && !/手机遥控|Mobile QR|スマホ操作/.test(c.remoteModal.button));
    assert.ok(c.workbench?.tabFiles && c.workbench?.tabDiff && c.workbench?.tabShell);
    assert.ok(c.workbench?.quoteAppend && c.workbench?.goalBtn && c.workbench?.filesDownload);
  }
  const appJsxSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appJsxSrc, /data-secret-scope="url"/);
  assert.match(appJsxSrc, /data-secret-scope="key"/);
  assert.match(appJsxSrc, /data-secret-scope="frp"/);

  // 8. Zero-dependency syntax highlighting module + Markdown fenced code + XSS safety + size guard
  const syntaxRes = await fetch(`${origin1}/assets/syntax-highlight.js`);
  assert.equal(syntaxRes.status, 200);
  assert.match(syntaxRes.headers.get("content-type") || "", /javascript/);

  const { highlightCode, resolveLanguageFromPath, MAX_HIGHLIGHT_BYTES } = await import(
    "../../src/ui/public/syntax-highlight.js"
  );
  const { renderMarkdown } = await import("../../src/ui/public/markdown.js");

  assert.equal(resolveLanguageFromPath("C:\\repo\\.env.production"), "dotenv");
  assert.equal(resolveLanguageFromPath("/tmp/config.ini"), "dotenv");
  assert.equal(resolveLanguageFromPath("/tmp/Dockerfile"), "shell");
  assert.equal(resolveLanguageFromPath("/tmp/app.tsx"), "typescript");
  assert.equal(resolveLanguageFromPath("/tmp/script.ps1"), "powershell");

  const envHtml = highlightCode('# comment\n[sec]\nexport API_PORT = 8080 # inline\nENABLE=true\nNAME="ok"', {
    filePath: ".env",
  });
  assert.match(envHtml, /<span class="sh-cmt"># comment<\/span>/);
  assert.match(envHtml, /<span class="sh-head">\[sec\]<\/span>/);
  assert.match(envHtml, /<span class="sh-kw">export<\/span>/);
  assert.match(envHtml, /<span class="sh-prop">API_PORT<\/span>/);
  assert.match(envHtml, /<span class="sh-op">=<\/span>/);
  assert.match(envHtml, /<span class="sh-num">8080<\/span>/);
  assert.match(envHtml, /<span class="sh-cmt"># inline<\/span>/);
  assert.match(envHtml, /<span class="sh-bool">true<\/span>/);
  assert.match(envHtml, /<span class="sh-str">&quot;ok&quot;<\/span>/);

  const jsHtml = highlightCode('const x = fn("a") + 42;\n// <script>alert(1)</script>', { lang: "js" });
  assert.match(jsHtml, /<span class="sh-kw">const<\/span>/);
  assert.match(jsHtml, /<span class="sh-fn">fn<\/span>/);
  assert.match(jsHtml, /<span class="sh-str">&quot;a&quot;<\/span>/);
  assert.match(jsHtml, /<span class="sh-num">42<\/span>/);
  assert.ok(!jsHtml.includes("<script>"), "XSS tags must be escaped inside highlighted code");

  const jsonHtml = highlightCode('{"port": 20549, "ok": true}', { lang: "json" });
  assert.match(jsonHtml, /<span class="sh-prop">&quot;port&quot;<\/span>/);
  assert.match(jsonHtml, /<span class="sh-num">20549<\/span>/);
  assert.match(jsonHtml, /<span class="sh-bool">true<\/span>/);

  const pyHtml = highlightCode('@dec\ndef run(x):\n    return None # <img onerror=x>', { lang: "python" });
  assert.match(pyHtml, /<span class="sh-type">@dec<\/span>/);
  assert.match(pyHtml, /<span class="sh-kw">def<\/span>/);
  assert.match(pyHtml, /<span class="sh-bool">None<\/span>/);
  assert.ok(!pyHtml.includes("<img"), "HTML tags in Python comments must be escaped");

  const hugePlain = highlightCode("const a = <tag>;\n" + "x".repeat(MAX_HIGHLIGHT_BYTES + 64), { lang: "js" });
  assert.ok(!hugePlain.includes("<span class=\"sh-"), "Oversized buffers must safely degrade to plain escaped text");
  assert.ok(hugePlain.includes("&lt;tag&gt;"));

  const mdHtml = renderMarkdown("```python\ndef hi():\n    return 1\n```");
  assert.match(mdHtml, /<span class="sh-kw">def<\/span>/);
  assert.match(mdHtml, /<span class="sh-num">1<\/span>/);
});

test("UI HTTP router supports /api/ui/quota, /api/ui/models, multi-select engine/project filters, cursor pagination, and model/effort pass-through", async (t) => {
  const { createUiRouter } = await import("../../src/ui/api.js");
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const repoA = path.join(dir, "repo-a");
  const repoB = path.join(dir, "repo-b");
  await mkdir(repoA, { recursive: true });
  await mkdir(repoB, { recursive: true });

  const codexSid = "019caaaa-1111-7000-8000-000000000001";
  const codexRollout = path.join(home, ".codex", "sessions", "2026", "12", "10", `rollout-2026-12-10-${codexSid}.jsonl`);
  await mkdir(path.dirname(codexRollout), { recursive: true });
  const codexLines = [JSON.stringify({ type: "session_meta", payload: { id: codexSid, cwd: repoA } })];
  for (let i = 1; i <= 12; i += 1) {
    codexLines.push(
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: `Turn ${i}` }] },
      })
    );
    codexLines.push(
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Done ${i}` }] },
      })
    );
    codexLines.push(JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: `Done ${i}` } }));
  }
  await writeFile(codexRollout, codexLines.join("\n") + "\n", "utf8");

  const claudeSid = "bbbb1111-2222-3333-4444-555566667777";
  const claudeFile = path.join(home, ".claude", "projects", "repo-b", `${claudeSid}.jsonl`);
  await mkdir(path.dirname(claudeFile), { recursive: true });
  await writeFile(
    claudeFile,
    [
      JSON.stringify({ type: "user", cwd: repoB, message: { role: "user", content: "Claude hello" } }),
      JSON.stringify({ type: "assistant", cwd: repoB, message: { role: "assistant", content: [{ type: "text", text: "Claude reply" }] } }),
    ].join("\n") + "\n",
    "utf8"
  );

  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(path.join(home, ".codex", "config.toml"), 'model = "gpt-5.3-codex"\n', "utf8");

  const dispatchCalls = [];
  const pushCalls = [];
  const providers = new Map([
    [
      "codex",
      {
        probe: () => ({ engine: "codex", installed: true, available: true, cliInstalled: true, supportsPush: true }),
        async dispatch(opts) {
          dispatchCalls.push(opts);
          return { sessionId: "created-model-sid", status: "working", transport: "codex_exec" };
        },
        async pushMessage(opts) {
          pushCalls.push(opts);
          return { delivered: true, transport: "codex_queue" };
        },
      },
    ],
    [
      "claude",
      {
        probe: () => ({ engine: "claude", installed: true, available: true, cliInstalled: true, supportsPush: true }),
        async dispatch(opts) {
          dispatchCalls.push(opts);
          return { sessionId: "created-claude-sid", status: "working", transport: "claude_cli" };
        },
        async pushMessage(opts) {
          pushCalls.push(opts);
          return { delivered: true, transport: "claude_cli" };
        },
      },
    ],
  ]);

  const config = createRuntimeConfig({
    cwd: repoA,
    env: { SECRET_KEY: "ui-upgrade-secret-key", CONNECTION_MODE: "tunnel", LOCAL_CONTROL_ROOTS: dir, ALLOW_AGENTS: "1" },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repoA,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c) => path.resolve(c || repoA),
    providers,
  });

  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(home, ".local-mcp", "ui-cache.sqlite"),
  });
  t.after(() => router.close());

  const srv = createHttpServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, url);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => {
    srv.closeAllConnections?.();
    return new Promise((r) => srv.close(r));
  });
  const origin = `http://127.0.0.1:${srv.address().port}`;

  const login = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "ui-upgrade-secret-key" }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];

  const bootRes = await fetch(`${origin}/api/ui/bootstrap`, { headers: { Cookie: cookie } });
  const boot = await bootRes.json();
  assert.equal(boot.ok, true);
  assert.ok(boot.modelsByEngine?.codex);

  const modelsRes = await fetch(`${origin}/api/ui/models`, { headers: { Cookie: cookie } });
  const modelsJson = await modelsRes.json();
  assert.equal(modelsJson.ok, true);
  assert.equal(modelsJson.modelsByEngine.codex.defaultModel, "gpt-5.3-codex");

  const quotaRes = await fetch(`${origin}/api/ui/quota`, { headers: { Cookie: cookie } });
  const quotaJson = await quotaRes.json();
  assert.equal(quotaJson.ok, true);
  assert.ok(Array.isArray(quotaJson.engines));

  // Multi-select engine + project query
  const multiRes = await fetch(
    `${origin}/api/ui/sessions?view=recent&engine=codex&engine=claude&project=${encodeURIComponent(repoA)}&project=${encodeURIComponent(repoB)}`,
    { headers: { Cookie: cookie } }
  );
  const multiJson = await multiRes.json();
  assert.equal(multiJson.ok, true);
  assert.equal(multiJson.sessions.length, 2);

  // Cursor pagination backward + unchanged version check
  const p1Res = await fetch(`${origin}/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}&limit=5`, {
    headers: { Cookie: cookie },
  });
  const p1 = await p1Res.json();
  assert.equal(p1.session.totalTurns, 24);
  assert.equal(p1.session.timeline.length, 5);
  assert.equal(p1.session.hasOlder, true);
  assert.equal(p1.session.oldestSeq, 20);

  const unchRes = await fetch(
    `${origin}/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}&limit=5&version=${encodeURIComponent(p1.session.version)}`,
    { headers: { Cookie: cookie } }
  );
  assert.equal((await unchRes.json()).unchanged, true);

  const p2Res = await fetch(
    `${origin}/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}&before=${p1.session.oldestSeq}&limit=5`,
    { headers: { Cookie: cookie } }
  );
  const p2 = await p2Res.json();
  assert.equal(p2.session.timeline.length, 5);
  assert.equal(p2.session.newestSeq, 19);
  assert.equal(p2.session.oldestSeq, 15);

  // Model + Effort pass-through on /api/ui/sessions/create & /api/ui/sessions/send
  const crRes = await fetch(`${origin}/api/ui/sessions/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ engine: "codex", cwd: repoA, prompt: "New", model: "gpt-5.3-codex", effort: "xhigh" }),
  });
  assert.equal(crRes.status, 200);
  assert.equal(dispatchCalls[0].model, "gpt-5.3-codex");
  assert.equal(dispatchCalls[0].effort, "xhigh");

  const sendRes = await fetch(`${origin}/api/ui/sessions/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ id: `claude:${claudeSid}`, prompt: "Next", model: "sonnet", effort: "high" }),
  });
  assert.equal(sendRes.status, 200);
  assert.equal(pushCalls[0].model, "sonnet");
  assert.equal(pushCalls[0].effort, "high");

  const capCreateRes = await fetch(`${origin}/api/ui/sessions/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      engine: "codex",
      cwd: repoA,
      prompt: "Check latest docs",
      capabilities: ["web_search", "plan_mode"],
      goalMode: true,
    }),
  });
  assert.equal(capCreateRes.status, 200);
  assert.match(dispatchCalls[1].prompt, /\[GOAL MODE\]/);
  assert.match(dispatchCalls[1].prompt, /\[QUICK CAPABILITIES\]/);
  assert.match(dispatchCalls[1].prompt, /Web Search/);
  assert.match(dispatchCalls[1].prompt, /Deep Plan/);
});

test("UI copy locales expose unified composer effortLabelsShort and capability labels across zh/en/ja", async () => {
  const { getUiCopy, SUPPORTED_UI_LOCALES } = await import("../../src/ui/copy.js");
  for (const loc of SUPPORTED_UI_LOCALES) {
    const copy = getUiCopy(loc);
    assert.ok(copy.session?.effortLabelsShort?.medium, `missing effortLabelsShort.medium for ${loc}`);
    assert.ok(copy.session?.modelPresetLabel, `missing modelPresetLabel for ${loc}`);
    assert.ok(copy.workbench?.capabilitiesTitle, `missing capabilitiesTitle for ${loc}`);
    assert.ok(copy.workbench?.skillsSectionTitle, `missing skillsSectionTitle for ${loc}`);
    assert.ok(copy.workbench?.capWebSearch, `missing capWebSearch for ${loc}`);
    assert.ok(copy.workbench?.capImageGen, `missing capImageGen for ${loc}`);
  }
});

test("Unified auth-page renders paste, eye toggle, extractKey in oauth/ui modes, gates /remote/chat deep-links, and retires /ui routes", async (t) => {
  const http = await import("node:http");
  const { extractCredentialFromInput, renderAuthPageHtml } = await import("../../src/core/auth-page.js");
  const { createUiRouter } = await import("../../src/ui/api.js");

  // 1. Shared extractCredentialFromInput covers raw keys, ?secret-key=, and #k= links
  assert.equal(extractCredentialFromInput("plain-secret-123"), "plain-secret-123");
  assert.equal(
    extractCredentialFromInput("https://host.example/mcp?secret-key=url-key-456"),
    "url-key-456"
  );
  assert.equal(
    extractCredentialFromInput("https://host.example/remote/chat#k=hash-key-789"),
    "hash-key-789"
  );

  // 2. renderAuthPageHtml renders shared paste/reveal/extractKey in both oauth and ui modes
  const oauthHtml = renderAuthPageHtml({
    mode: "oauth",
    lang: "zh",
    clientName: "Codex",
    serverName: "DevBox-01",
    hostDisplay: "devbox.example.com",
    hiddenFields: { client_id: "c1", approve: "1" },
  });
  assert.ok(oauthHtml.includes('id="js-paste-btn"'));
  assert.ok(oauthHtml.includes('id="js-reveal-btn"'));
  assert.ok(oauthHtml.includes("function extractKey("));
  assert.ok(oauthHtml.includes('action="/oauth/authorize"'));
  assert.ok(oauthHtml.includes('name="client_id" value="c1"'));

  const uiHtml = renderAuthPageHtml({
    mode: "ui",
    lang: "zh",
    langPref: "auto",
    serverName: "DevBox-01",
    hostDisplay: "DevBox-01",
  });
  assert.ok(uiHtml.includes('id="js-paste-btn"'));
  assert.ok(uiHtml.includes('id="js-reveal-btn"'));
  assert.ok(uiHtml.includes("function extractKey("));
  assert.ok(uiHtml.includes('id="js-theme-btn"'));
  assert.ok(uiHtml.includes('id="js-lang-select"'));
  assert.ok(uiHtml.includes('value="auto"'));
  assert.ok(uiHtml.includes("DevBox-01"));
  assert.ok(uiHtml.includes("/api/ui/login"));
  assert.ok(uiHtml.includes("ZENITH"));
  assert.ok(uiHtml.includes("ECLIPSE"));

  // 3. Unauthenticated /remote/chat and /remote/chat/antigravity/session/xxx return unified SSR auth page, and /ui* is retired
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const workspace = path.join(dir, "workspace");
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const secret = "unified-auth-gate-secret-99";
  const config = createRuntimeConfig({
    cwd: workspace,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      MCP_SERVER_NAME: "UnitTest-Host",
      LOCAL_CONTROL_ROOTS: workspace,
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: workspace,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || workspace, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers: new Map(),
  });
  const uiRouter = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home });
  t.after(() => uiRouter.close());

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await uiRouter.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv.closeAllConnections?.();
    return new Promise((resolve) => srv.close(resolve));
  });
  const origin = `http://127.0.0.1:${srv.address().port}`;

  for (const p of ["/remote/chat", "/remote/chat/antigravity/session/xxx"]) {
    const unauthRes = await fetch(`${origin}${p}`);
    assert.equal(unauthRes.status, 200);
    assert.equal(unauthRes.headers.get("cache-control"), "no-store");
    const body = await unauthRes.text();
    assert.ok(body.includes('id="js-auth-form"'));
    assert.ok(body.includes('id="js-paste-btn"'));
    assert.ok(body.includes('id="js-reveal-btn"'));
    assert.ok(body.includes("UnitTest-Host"));
    assert.ok(!body.includes("/assets/app.js"));
  }

  // Direct ?secret-key= passes gate and enters /remote/chat shell
  const directRes = await fetch(`${origin}/remote/chat/antigravity/session/xxx?secret-key=${encodeURIComponent(secret)}`);
  assert.equal(directRes.status, 200);
  const directHtml = await directRes.text();
  assert.ok(directHtml.includes("/assets/app.js"));

  // Cookie login via /api/ui/login enters /remote/chat and deep-links cleanly
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: `https://example.trycloudflare.com/mcp?secret-key=${secret}` }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";")[0];
  assert.ok(cookiePair.startsWith("lmcp_ui_sess="));

  for (const p of ["/remote/chat", "/remote/chat/antigravity/session/xxx"]) {
    const authedRes = await fetch(`${origin}${p}`, { headers: { Cookie: cookiePair } });
    assert.equal(authedRes.status, 200);
    const authedHtml = await authedRes.text();
    assert.ok(authedHtml.includes("/assets/app.js"));
    assert.ok(!authedHtml.includes('id="js-auth-form"'));
  }

  // Legacy /ui routes are never handled by uiRouter even when authenticated
  for (const retired of ["/ui", "/ui/", "/ui/index.html", "/ui/antigravity/session/xxx", "/ui/app.js"]) {
    const retiredRes = await fetch(`${origin}${retired}`, { headers: { Cookie: cookiePair } });
    assert.equal(retiredRes.status, 404, `Retired route ${retired} must return 404`);
  }

  // 4. styles.css unifies horizontal edge padding via --edge-x across all 5 tiers
  const cssSrc = await readFile(path.join(root, "src", "ui", "public", "styles.css"), "utf8");
  assert.match(cssSrc, /--edge-x:\s*16px;/);
  assert.match(cssSrc, /--edge-x:\s*24px;/);
  assert.match(cssSrc, /--edge-x:\s*14px;/);
  assert.match(cssSrc, /--edge-x:\s*12px;/);
  assert.match(cssSrc, /--edge-x:\s*10px;/);
  assert.match(cssSrc, /\.topbar\s*\{[^}]*var\(--edge-x\)/s);
  assert.match(cssSrc, /\.detail-header\s*\{[^}]*var\(--edge-x\)/s);
  assert.match(cssSrc, /\.pane-kicker\s*\{[^}]*var\(--edge-x\)/s);
  assert.match(cssSrc, /\.right-pane-head\s*\{[^}]*var\(--edge-x\)/s);
});

test("root portal (/), /remote/chat zero-redirect routing, and full deviceId pass-through", async (t) => {
  const { DEVICE_ID_REGEX, isValidDeviceId } = await import("../../src/core/device-id.js");
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.connectionMode = "tunnel";
  manager.settings.allowedRoots = [dir];
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  t.after(async () => {
    try {
      await manager.dispose();
    } catch {}
  });

  const prevUiDb = process.env.LOCALMCP_UI_DB_PATH;
  process.env.LOCALMCP_UI_DB_PATH = path.join(dir, "ui-cache.sqlite");
  try {
    await manager.spawnBackend(manager.generation, port);
  } finally {
    if (prevUiDb === undefined) delete process.env.LOCALMCP_UI_DB_PATH;
    else process.env.LOCALMCP_UI_DB_PATH = prevUiDb;
  }
  const origin = `http://127.0.0.1:${port}`;

  // 1. /health exposes valid deviceId
  const healthRes = await fetch(`${origin}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.match(health.deviceId, DEVICE_ID_REGEX);
  assert.equal(isValidDeviceId(health.deviceId, process.platform), true);

  // 2. GET / preferring JSON keeps probe compatibility and adds deviceId
  const anonJsonRoot = await fetch(`${origin}/`, {
    headers: { Accept: "application/json", "x-forwarded-for": "203.0.113.42" },
    redirect: "manual",
  });
  assert.equal(anonJsonRoot.status, 401);

  const authJsonRoot = await fetch(`${origin}/`, {
    headers: { Accept: "application/json", "x-secret-key": manager.sessionSecret },
    redirect: "manual",
  });
  assert.equal(authJsonRoot.status, 200);
  const rootMeta = await authJsonRoot.json();
  assert.equal(rootMeta.ok, true);
  assert.equal(rootMeta.deviceId, health.deviceId);
  assert.equal(rootMeta.mcp, "/mcp");

  // 3. computer_status exposes matching deviceId
  const rpcRes = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "computer_status", arguments: {} },
    }),
  });
  assert.equal(rpcRes.status, 200);
  const rpcJson = await rpcRes.json();
  assert.equal(rpcJson.result.structuredContent.deviceId, health.deviceId);

  // 4. Unauthenticated browser GET / and /remote/chat/* (with and without deviceId) return 200 auth page (zero redirect) with deviceId
  const encodedDevId = encodeURIComponent(health.deviceId);
  for (const routePath of [
    "/",
    "/remote/chat",
    `/remote/chat/${encodedDevId}`,
    "/remote/chat/antigravity/session/demo-123",
    `/remote/chat/${encodedDevId}/antigravity/session/demo-123`,
  ]) {
    const res = await fetch(`${origin}${routePath}`, {
      headers: { Accept: "text/html,application/xhtml+xml" },
      redirect: "manual",
    });
    assert.equal(
      res.status,
      200,
      `Expected 200 zero-redirect for ${routePath} (serverLogTail=${existsSync(manager.serverLogPath) ? await readFile(manager.serverLogPath, "utf8").then((s) => s.slice(-1200)).catch(() => "") : "missing"})`
    );
    assert.equal(res.headers.get("location"), null);
    const html = await res.text();
    assert.ok(html.includes('id="js-auth-form"'));
    assert.ok(html.includes(health.deviceId));
    assert.ok(!html.includes("/assets/app.js"));
    assert.ok(!html.includes("/ui/app.js"));
  }

  // 5. Authenticate via /api/ui/login and verify session-check, /api/ui/qr, GET /, /remote/chat/*, and /assets/*
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: manager.sessionSecret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";")[0];
  assert.ok(cookiePair.startsWith("lmcp_ui_sess="));

  const checkRes = await fetch(`${origin}/api/ui/session-check`, { headers: { Cookie: cookiePair } });
  assert.equal(checkRes.status, 200);
  const checkJson = await checkRes.json();
  assert.equal(checkJson.authenticated, true);
  assert.equal(checkJson.deviceId, health.deviceId);

  const qrRes = await fetch(`${origin}/api/ui/qr`, { headers: { Cookie: cookiePair } });
  assert.equal(qrRes.status, 200);
  const qrJson = await qrRes.json();
  assert.ok(qrJson.url.includes(`/remote/chat/${encodedDevId}#k=`));

  const portalRes = await fetch(`${origin}/`, {
    headers: { Accept: "text/html,application/xhtml+xml", Cookie: cookiePair },
    redirect: "manual",
  });
  assert.equal(portalRes.status, 200);
  assert.equal(portalRes.headers.get("location"), null);
  const portalHtml = await portalRes.text();
  assert.ok(portalHtml.includes(`href="/remote/chat/${encodedDevId}"`));
  assert.ok(portalHtml.includes("/assets/icon.svg"));
  assert.ok(portalHtml.includes("/assets/fonts/chakra-petch-600.woff2"));
  assert.doesNotMatch(portalHtml, /["'(]\/ui\//);
  assert.ok(portalHtml.includes("Remote Chat"));
  assert.ok(portalHtml.includes(health.deviceId));
  assert.ok(portalHtml.includes("ZENITH"));
  assert.ok(portalHtml.includes("ECLIPSE"));
  assert.ok(portalHtml.includes('id="js-logout-btn"'));

  for (const chatPath of [
    "/remote/chat",
    `/remote/chat/${encodedDevId}`,
    "/remote/chat/antigravity/session/demo-123",
    `/remote/chat/${encodedDevId}/antigravity/session/demo-123`,
  ]) {
    const chatRes = await fetch(`${origin}${chatPath}`, {
      headers: { Accept: "text/html,application/xhtml+xml", Cookie: cookiePair },
      redirect: "manual",
    });
    assert.equal(chatRes.status, 200);
    assert.equal(chatRes.headers.get("location"), null);
    const chatHtml = await chatRes.text();
    assert.ok(chatHtml.includes("/assets/app.js"));
    assert.ok(!chatHtml.includes('id="js-auth-form"'));
  }

  for (const assetPath of [
    "/assets/version.json",
    "/assets/styles.css",
    "/assets/theme-init.js",
    "/assets/app.js",
    "/assets/manifest.json",
    "/assets/icon.svg",
    "/assets/fonts/chakra-petch-600.woff2",
  ]) {
    const assetRes = await fetch(`${origin}${assetPath}`);
    assert.equal(assetRes.status, 200, `Expected 200 for ${assetPath}`);
    await assetRes.arrayBuffer();
  }

  // 6. Frontend app.js routes and brand portal link
  const appSrc = await readFile(path.join(root, "src", "ui", "public", "app.js"), "utf8");
  assert.ok(appSrc.includes("function buildChatBasePath()"));
  assert.ok(appSrc.includes('return `${base}/${encodeURIComponent(engine)}/session/${encodeURIComponent(rawId)}`;'));
  assert.ok(appSrc.includes("canonicalizeChatBaseUrl()"));
  assert.ok(appSrc.includes('class="brand-home-link" href="/"'));

  // 7. Unified 404 HTML page for retired /ui* and unknown browser routes + JSON 404 for protocol/API/non-HTML routes
  const { renderNotFoundPageHtml } = await import("../../src/core/not-found-page.js");
  for (const [nfLang, expectedHeading, expectedBtn] of [
    ["zh", "页面不存在", "返回首页门户"],
    ["en", "Page Not Found", "Back to Home Portal"],
    ["ja", "ページが見つかりません", "ポータルホームへ戻る"],
  ]) {
    const nfHtml = renderNotFoundPageHtml({
      lang: nfLang,
      requestPath: '/bad/<script>alert(1)</script>?secret-key=leak',
      assetVersion: "abc1234567",
    });
    assert.ok(nfHtml.includes(expectedHeading));
    assert.ok(nfHtml.includes(expectedBtn));
    assert.ok(nfHtml.includes('href="/"'));
    assert.ok(nfHtml.includes("lmcp_ui_theme"));
    assert.ok(nfHtml.includes("ZENITH"));
    assert.ok(nfHtml.includes("ECLIPSE"));
    assert.ok(nfHtml.includes("/assets/fonts/chakra-petch-600.woff2?v=abc1234567"));
    assert.ok(!nfHtml.includes("<script>alert(1)</script>"));
    assert.ok(!nfHtml.includes("secret-key=leak"));
  }

  for (const nfPath of ["/ui", "/ui/", "/ui/index.html", "/ui/codex/session/demo", "/foo/bar"]) {
    const nfRes = await fetch(`${origin}${nfPath}?lang=en`, {
      headers: { Accept: "text/html,application/xhtml+xml" },
      redirect: "manual",
    });
    assert.equal(nfRes.status, 404, `Expected 404 HTML for ${nfPath}`);
    assert.match(nfRes.headers.get("content-type") || "", /text\/html/);
    assert.equal(nfRes.headers.get("cache-control"), "no-store");
    const nfBody = await nfRes.text();
    assert.ok(nfBody.includes('href="/"'));
    assert.ok(nfBody.includes("Page Not Found"));
    assert.ok(nfBody.includes("Back to Home Portal"));
    assert.ok(nfBody.includes("lmcp_ui_theme"));
    assert.ok(nfBody.includes("/assets/fonts/chakra-petch-600.woff2"));
  }

  const headNfRes = await fetch(`${origin}/ui`, {
    method: "HEAD",
    headers: { Accept: "text/html" },
  });
  assert.equal(headNfRes.status, 404);
  assert.match(headNfRes.headers.get("content-type") || "", /text\/html/);
  assert.equal(await headNfRes.text(), "");

  // Excluded API / protocol / asset / non-HTML unmatched routes return JSON 404
  for (const json404Target of [
    { path: "/api/unknown", headers: { Accept: "text/html,application/xhtml+xml" } },
    { path: "/api/ui/unknown", headers: { Cookie: cookiePair, Accept: "text/html,application/xhtml+xml" } },
    { path: "/mcp/unknown", headers: { Accept: "text/html,application/xhtml+xml" } },
    { path: "/oauth/unknown", headers: { Accept: "text/html,application/xhtml+xml" } },
    { path: "/.well-known/unknown", headers: { Accept: "text/html,application/xhtml+xml" } },
    { path: "/assets/missing.woff2", headers: { Accept: "*/*" } },
    { path: "/remote/chat/missing.js", headers: { Accept: "*/*" } },
    { path: "/ui", headers: { Accept: "application/json" } },
    { path: "/foo/bar", headers: { Accept: "application/json" } },
  ]) {
    const api404Res = await fetch(`${origin}${json404Target.path}`, {
      headers: json404Target.headers,
      redirect: "manual",
    });
    assert.equal(api404Res.status, 404, `Expected 404 JSON for ${json404Target.path}`);
    assert.match(api404Res.headers.get("content-type") || "", /application\/json/);
    const api404Json = await api404Res.json();
    assert.equal(api404Json.ok, false);
  }

  // Even in remote unauthenticated quickTunnel mode, browser HTML requests to /ui or /foo/bar return 404 HTML with / portal CTA (not 401)
  manager.activeProvider = "cloudflare_quick";
  manager.writeSessionEnvFile(port, manager.sessionSecret, {
    tunnelMode: "cloudflare_quick",
    publicMcpUrl: "https://quick-404.trycloudflare.com/mcp",
  });
  await manager.notifyBackendReload(port, manager.sessionSecret);

  const qtUi404 = await fetch(`${origin}/ui`, {
    headers: {
      "x-forwarded-for": "203.0.113.42",
      Accept: "text/html,application/xhtml+xml",
    },
    redirect: "manual",
  });
  assert.equal(qtUi404.status, 404);
  assert.match(qtUi404.headers.get("content-type") || "", /text\/html/);
  assert.ok((await qtUi404.text()).includes('href="/"'));

  const qtMcpUnauth = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "x-forwarded-for": "203.0.113.42",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(qtMcpUnauth.status, 401);
});

test("root favicon routes, custom icon override, and MCP serverInfo.icons", async (t) => {
  const { resolveFaviconPayload, buildServerIcons } = await import("../../src/core/favicon.js");
  const { handleClassicStatelessRpc, handleModernRpc } = await import("../../src/core/protocol.js");

  // 1. The default web and desktop assets share the Android gold mark.
  const defIco = resolveFaviconPayload("/favicon.ico", {});
  assert.equal(defIco.contentType, "image/x-icon");
  assert.equal(defIco.body[0], 0x00);
  assert.equal(defIco.body[1], 0x00);
  assert.equal(defIco.body[2], 0x01);
  assert.equal(defIco.body[3], 0x00);

  const defPng = resolveFaviconPayload("/favicon.png", {});
  assert.equal(defPng.contentType, "image/png");
  assert.deepEqual([...defPng.body.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  const defSvg = resolveFaviconPayload("/favicon.svg", {});
  assert.equal(defSvg.contentType, "image/svg+xml; charset=utf-8");
  assert.ok(defSvg.body.toString("utf8").includes("<svg"));

  const { createAppIconPng, createAppIconSvg } = await import("../../desktop/icon-gen.cjs");
  const svg = defSvg.body.toString("utf8").replaceAll("\r\n", "\n");
  assert.equal(svg, createAppIconSvg());
  assert.match(svg, /#dfb053/);
  assert.match(svg, /#16130d/);
  assert.deepEqual(defPng.body, createAppIconPng(192));
  for (let i = 0; i < defIco.body.readUInt16LE(4); i++) {
    const entry = 6 + 16 * i;
    const size = defIco.body[entry] || 256;
    const start = defIco.body.readUInt32LE(entry + 12);
    const end = start + defIco.body.readUInt32LE(entry + 8);
    assert.deepEqual(defIco.body.subarray(start, end), createAppIconPng(size));
  }

  // 2. Custom PNG override via state.customIconPath wraps into valid ICO
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "localmcp-favicon-"));
  t.after(async () => rm(tmpDir, { recursive: true, force: true }));
  const customPngPath = path.join(tmpDir, "device.png");
  const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("custom-device-icon")]);
  await writeFile(customPngPath, fakePng);

  const customPng = resolveFaviconPayload("/favicon.png", { customIconPath: customPngPath });
  assert.equal(customPng.contentType, "image/png");
  assert.deepEqual(customPng.body, fakePng);

  const customIco = resolveFaviconPayload("/favicon.ico", { customIconPath: customPngPath });
  assert.equal(customIco.contentType, "image/x-icon");
  assert.deepEqual([...customIco.body.subarray(0, 4)], [0x00, 0x00, 0x01, 0x00]);
  assert.ok(customIco.body.includes(fakePng));

  // 3. buildServerIcons & MCP initialize serverInfo.icons
  const icons = buildServerIcons({ publicMcpUrl: "https://mcp-win.example.com/mcp" });
  assert.equal(icons[0].src, "https://mcp-win.example.com/favicon.png");
  assert.equal(icons[1].src, "https://mcp-win.example.com/favicon.svg");

  let initPayload = null;
  const mockRes = {
    writeHead() {},
    end(body) {
      initPayload = JSON.parse(String(body));
    },
  };
  const handled = await handleClassicStatelessRpc(
    { headers: { accept: "application/json" } },
    mockRes,
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { getInstructions: () => "" },
    { kind: "secret-key" },
    { serverName: "LocalMCP-Test", version: "0.2.7", publicMcpUrl: "https://mcp-win.example.com/mcp" }
  );
  assert.equal(handled, true);
  assert.equal(initPayload.result.serverInfo.icons[0].src, "https://mcp-win.example.com/favicon.png");
  assert.equal(initPayload.result.serverInfo.websiteUrl, "https://github.com/ssesweb/local-mcp");

  let discoverPayload = null;
  const mockModernRes = {
    writeHead() {},
    end(body) {
      discoverPayload = JSON.parse(String(body));
    },
  };
  const modernHandled = await handleModernRpc(
    {
      headers: {
        accept: "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      },
    },
    mockModernRes,
    {
      jsonrpc: "2.0",
      id: 2,
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
    { getInstructions: () => "" },
    { kind: "secret-key" },
    { serverName: "LocalMCP-Test", version: "0.2.7", publicMcpUrl: "https://mcp-win.example.com/mcp" }
  );
  assert.equal(modernHandled, true);
  assert.equal(
    discoverPayload.result._meta["io.modelcontextprotocol/serverInfo"].websiteUrl,
    "https://github.com/ssesweb/local-mcp"
  );

  // 4. End-to-end HTTP check against live src/server.js
  const secretKey = randomUUID();
  const probeServer = createHttpServer();
  await new Promise((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
  const port = probeServer.address().port;
  await new Promise((resolve) => probeServer.close(resolve));
  const child = spawn(process.execPath, [path.resolve("src/server.js")], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      SECRET_KEY: secretKey,
      CONNECTION_MODE: "local",
      LOCAL_CONTROL_ROOTS: tmpDir,
      LOCAL_MCP_CUSTOM_ICON: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try {
      child.kill();
    } catch {}
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(100);
  }
  assert.equal(ready, true, "server did not become healthy in time");

  const icoRes = await fetch(`${baseUrl}/favicon.ico`);
  assert.equal(icoRes.status, 200);
  assert.equal(icoRes.headers.get("content-type"), "image/x-icon");
  const icoBuf = Buffer.from(await icoRes.arrayBuffer());
  assert.deepEqual([...icoBuf.subarray(0, 4)], [0x00, 0x00, 0x01, 0x00]);
  const etag = icoRes.headers.get("etag");
  assert.ok(etag);

  const notModRes = await fetch(`${baseUrl}/favicon.ico`, { headers: { "if-none-match": etag } });
  assert.equal(notModRes.status, 304);

  const headRes = await fetch(`${baseUrl}/apple-touch-icon.png`, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-type"), "image/png");

  const pngRes = await fetch(`${baseUrl}/favicon.png`);
  assert.equal(pngRes.status, 200);
  const pngBuf = Buffer.from(await pngRes.arrayBuffer());
  assert.deepEqual([...pngBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test("desktop device-icon presets, center-crop compression, and multi-size ICO", async (t) => {
  const deviceIcon = await import("../../desktop/device-icon.cjs");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "localmcp-devicon-"));
  t.after(async () => rm(tmpDir, { recursive: true, force: true }));

  // 1. Default state lists all 5 presets
  const init = deviceIcon.getDeviceIconState({ baseDir: tmpDir });
  assert.equal(init.mode, "default");
  assert.equal(init.presetId, "default");
  assert.equal(init.presets.length, 6);
  assert.ok(init.previewDataUrl.startsWith("data:image/png;base64,"));

  // 2. Preset switch writes custom-icon.png + custom-icon.ico + metadata
  const winState = deviceIcon.setDeviceIconPreset("windows", { baseDir: tmpDir });
  assert.equal(winState.mode, "preset");
  assert.equal(winState.presetId, "windows");
  assert.equal(existsSync(path.join(tmpDir, "custom-icon.png")), true);
  assert.equal(existsSync(path.join(tmpDir, "custom-icon.ico")), true);

  // 3. Custom import performs square center-crop + 128px PNG + 32/48px multi-size ICO
  const fakeInputPath = path.join(tmpDir, "wide-avatar.png");
  await writeFile(fakeInputPath, Buffer.from("wide-source"));
  const cropCalls = [];
  const resizeCalls = [];
  const fakePngFor = (tag) =>
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag)]);
  const makeMockImage = (w, h) => ({
    isEmpty: () => false,
    getSize: () => ({ width: w, height: h }),
    crop(rect) {
      cropCalls.push(rect);
      return makeMockImage(rect.width, rect.height);
    },
    resize(opts) {
      resizeCalls.push(opts);
      return {
        toPNG: () => fakePngFor(`png-${opts.width}x${opts.height}`),
      };
    },
  });
  const mockNativeImage = {
    createFromPath: () => makeMockImage(800, 400),
  };

  const customState = deviceIcon.importCustomDeviceIcon(fakeInputPath, {
    nativeImage: mockNativeImage,
    baseDir: tmpDir,
  });
  assert.equal(customState.mode, "custom");
  assert.equal(customState.presetId, "custom");
  // 800x400 centered square crop => x=200, y=0, 400x400
  assert.deepEqual(cropCalls, [{ x: 200, y: 0, width: 400, height: 400 }]);
  assert.deepEqual(
    resizeCalls.map((r) => r.width),
    [128, 32, 48]
  );
  const icoBuf = await readFile(path.join(tmpDir, "custom-icon.ico"));
  // ICO header: reserved=0, type=1, count=2 (32px + 48px)
  assert.equal(icoBuf.readUInt16LE(0), 0);
  assert.equal(icoBuf.readUInt16LE(2), 1);
  assert.equal(icoBuf.readUInt16LE(4), 2);
  assert.equal(icoBuf[6], 32);
  assert.equal(icoBuf[22], 48);

  // 4. Resetting back to default cleans up custom files
  const resetState = deviceIcon.setDeviceIconPreset("default", { baseDir: tmpDir });
  assert.equal(resetState.mode, "default");
  assert.equal(existsSync(path.join(tmpDir, "custom-icon.png")), false);
  assert.equal(existsSync(path.join(tmpDir, "custom-icon.ico")), false);
});

test("session controller persists custom session renames and restores original title when cleared", async (t) => {
  const { createSessionController } = await import("../../src/ui/sessions.js");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "localmcp-rename-"));
  const dbPath = path.join(tmpDir, "ui-cache.sqlite");
  const cfg = createRuntimeConfig({ cwd: tmpDir, env: { SECRET_KEY: randomUUID() } });
  const agentHub = createAgentHub({ baseDir: path.join(tmpDir, "tasks"), defaultCwd: tmpDir, providers: new Map() });
  const ctl1 = createSessionController({ config: cfg, agentHub, homeDir: tmpDir, dbPath });
  t.after(async () => {
    ctl1.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  const res = ctl1.renameSession("antigravity:demo-123", "  画布整理算法重构  \n");
  assert.equal(res.ok, true);
  assert.equal(res.id, "antigravity:demo-123");
  assert.equal(res.title, "画布整理算法重构");
  assert.equal(res.hasCustomTitle, true);
  assert.equal(res.cleared, false);
  assert.equal(existsSync(path.join(tmpDir, "session-titles.json")), true);

  // Persisted JSON survives a fresh controller instance
  const savedJson = JSON.parse(await readFile(path.join(tmpDir, "session-titles.json"), "utf8"));
  assert.equal(savedJson["antigravity:demo-123"], "画布整理算法重构");

  const cleared = ctl1.renameSession("antigravity:demo-123", "   ");
  assert.equal(cleared.ok, true);
  assert.equal(cleared.hasCustomTitle, false);
  assert.equal(cleared.cleared, true);
  const afterClearJson = JSON.parse(await readFile(path.join(tmpDir, "session-titles.json"), "utf8"));
  assert.equal(afterClearJson["antigravity:demo-123"], undefined);
});

test("session controller persists pin and archive states in session-prefs.json with mutual exclusivity", async (t) => {
  const { createSessionController } = await import("../../src/ui/sessions.js");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "localmcp-prefs-"));
  const dbPath = path.join(tmpDir, "ui-cache.sqlite");
  const cfg = createRuntimeConfig({ cwd: tmpDir, env: { SECRET_KEY: randomUUID() } });
  const agentHub = createAgentHub({ baseDir: path.join(tmpDir, "tasks"), defaultCwd: tmpDir, providers: new Map() });
  const ctl1 = createSessionController({ config: cfg, agentHub, homeDir: tmpDir, dbPath });
  t.after(async () => {
    ctl1.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  const pinned = ctl1.setSessionPinned("antigravity:demo-pin", true);
  assert.equal(pinned.ok, true);
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.archived, false);
  assert.ok(pinned.pinnedAt > 0);
  const prefsPath = path.join(tmpDir, "session-prefs.json");
  assert.equal(existsSync(prefsPath), true);
  let saved = JSON.parse(await readFile(prefsPath, "utf8"));
  assert.ok(saved.pinned["antigravity:demo-pin"] > 0);

  // Archiving a pinned session clears pin automatically
  const archived = ctl1.setSessionArchived("antigravity:demo-pin", true);
  assert.equal(archived.ok, true);
  assert.equal(archived.archived, true);
  assert.equal(archived.pinned, false);
  saved = JSON.parse(await readFile(prefsPath, "utf8"));
  assert.equal(saved.pinned["antigravity:demo-pin"], undefined);
  assert.ok(saved.archived["antigravity:demo-pin"] > 0);

  // Pinning an archived session restores it from archive
  const repinned = ctl1.setSessionPinned("antigravity:demo-pin", true);
  assert.equal(repinned.pinned, true);
  assert.equal(repinned.archived, false);
  saved = JSON.parse(await readFile(prefsPath, "utf8"));
  assert.ok(saved.pinned["antigravity:demo-pin"] > 0);
  assert.equal(saved.archived["antigravity:demo-pin"], undefined);

  const unpinned = ctl1.setSessionPinned("antigravity:demo-pin", false);
  assert.equal(unpinned.pinned, false);
  assert.equal(unpinned.pinScope, "");
  saved = JSON.parse(await readFile(prefsPath, "utf8"));
  assert.equal(saved.pinned["antigravity:demo-pin"], undefined);
  assert.equal(saved.pinnedScopes?.["antigravity:demo-pin"], undefined);

  // Dual-scope pin: project pin <-> global pin atomic switching and restart persistence
  const projPin = ctl1.setSessionPinned("codex:proj-pin", true, "project");
  assert.equal(projPin.ok, true);
  assert.equal(projPin.pinned, true);
  assert.equal(projPin.pinScope, "project");
  assert.ok(projPin.pinnedAt > 0);
  const globPin = ctl1.setSessionPinned("claude:glob-pin", true, "global");
  assert.equal(globPin.pinned, true);
  assert.equal(globPin.pinScope, "global");
  saved = JSON.parse(await readFile(prefsPath, "utf8"));
  assert.equal(saved.pinnedScopes["codex:proj-pin"], "project");
  assert.equal(saved.pinnedScopes["claude:glob-pin"], "global");

  // Promote project pin directly to global pin without unpinning first
  const promoted = ctl1.setSessionPinned("codex:proj-pin", true, "global");
  assert.equal(promoted.pinned, true);
  assert.equal(promoted.pinScope, "global");
  // Demote back to project pin
  const demoted = ctl1.setSessionPinned("codex:proj-pin", true, "project");
  assert.equal(demoted.pinned, true);
  assert.equal(demoted.pinScope, "project");

  // Reload from disk and verify scopes + legacy numeric-only entries default to global
  const prefsBeforeLegacy = JSON.parse(await readFile(prefsPath, "utf8"));
  prefsBeforeLegacy.pinned["gemini:legacy-pin"] = Date.now() - 5000;
  delete prefsBeforeLegacy.pinnedScopes["gemini:legacy-pin"];
  await writeFile(prefsPath, JSON.stringify(prefsBeforeLegacy, null, 2), "utf8");

  ctl1.close();
  const ctl2 = createSessionController({ config: cfg, agentHub, homeDir: tmpDir, dbPath });
  try {
    // Archiving a project-pinned session clears both pinned and pinnedScopes
    const archivedProj = ctl2.setSessionArchived("codex:proj-pin", true);
    assert.equal(archivedProj.archived, true);
    assert.equal(archivedProj.pinned, false);
    assert.equal(archivedProj.pinScope, "");
    saved = JSON.parse(await readFile(prefsPath, "utf8"));
    assert.equal(saved.pinned["codex:proj-pin"], undefined);
    assert.equal(saved.pinnedScopes["codex:proj-pin"], undefined);
    assert.equal(saved.pinnedScopes["gemini:legacy-pin"], "global");
  } finally {
    ctl2.close();
  }
});

test("dual-scope pin recalls old pinned sessions across uiDb and paginateSessionsIndex without breaking project pagination", async (t) => {
  const { openUiDb } = await import("../../src/ui/ui-db.js");
  const { annotateSessionsWithProjects, paginateSessionsIndex } = await import("../../src/ui/session-index.js");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "localmcp-pin-page-"));
  const dbPath = path.join(tmpDir, "ui-cache.sqlite");
  const uiDb = openUiDb(dbPath);
  t.after(async () => {
    uiDb?.close?.();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  });

  const nowMs = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  const projA = path.join(tmpDir, "proj-alpha");
  const projB = path.join(tmpDir, "proj-beta");
  const projects = [
    { name: "proj-alpha", path: projA, inAllowedRoots: true },
    { name: "proj-beta", path: projB, inAllowedRoots: true },
  ];

  const allSessions = [];
  for (let i = 1; i <= 7; i += 1) {
    allSessions.push({
      id: `codex:a-recent-${i}`,
      sessionId: `a-recent-${i}`,
      engine: "codex",
      title: `Alpha Recent ${i}`,
      cwd: projA,
      status: "ready",
      mtimeMs: nowMs - i * 60_000,
      updatedAt: new Date(nowMs - i * 60_000).toISOString(),
    });
    allSessions.push({
      id: `codex:b-recent-${i}`,
      sessionId: `b-recent-${i}`,
      engine: "codex",
      title: `Beta Recent ${i}`,
      cwd: projB,
      status: "ready",
      mtimeMs: nowMs - (i * 60_000 + 30_000),
      updatedAt: new Date(nowMs - (i * 60_000 + 30_000)).toISOString(),
    });
  }
  allSessions.push(
    {
      id: "codex:a-old-global",
      sessionId: "a-old-global",
      engine: "codex",
      title: "Alpha Old Global Pin",
      cwd: projA,
      status: "ready",
      mtimeMs: nowMs - 30 * DAY,
      updatedAt: new Date(nowMs - 30 * DAY).toISOString(),
    },
    {
      id: "codex:a-old-project",
      sessionId: "a-old-project",
      engine: "codex",
      title: "Alpha Old Project Pin",
      cwd: projA,
      status: "ready",
      mtimeMs: nowMs - 29 * DAY,
      updatedAt: new Date(nowMs - 29 * DAY).toISOString(),
    },
    {
      id: "codex:b-old-project",
      sessionId: "b-old-project",
      engine: "codex",
      title: "Beta Old Project Pin",
      cwd: projB,
      status: "ready",
      mtimeMs: nowMs - 31 * DAY,
      updatedAt: new Date(nowMs - 31 * DAY).toISOString(),
    }
  );
  allSessions.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const pinnedMap = new Map([
    ["codex:a-old-global", { pinnedAt: nowMs - 1000, scope: "global" }],
    ["codex:a-old-project", { pinnedAt: nowMs - 2000, scope: "project" }],
    ["codex:b-old-project", { pinnedAt: nowMs - 500, scope: "project" }],
  ]);

  // Verify both in-memory paginateSessionsIndex and SQLite uiDb.querySessions
  uiDb.upsertSessions(annotateSessionsWithProjects(allSessions, projects), { pruneIds: true });

  for (const [label, runQuery] of [
    ["paginateSessionsIndex", (opts) => paginateSessionsIndex(allSessions, projects, { ...opts, nowMs, pinnedSessions: pinnedMap })],
    ["uiDb.querySessions", (opts) => uiDb.querySessions(projects, { ...opts, nowMs, pinnedSessions: pinnedMap })],
  ]) {
    // 1. Projects view must recall all 30-day-old pinned sessions (both global & project) alongside perProject=5 recent sessions
    const projRes = runQuery({ view: "projects", perProject: 5, recentDays: 7 });
    const projIds = new Set(projRes.sessions.map((s) => s.id));
    assert.equal(projIds.has("codex:a-old-global"), true, `${label}: projects view must recall old global-pinned session`);
    assert.equal(projIds.has("codex:a-old-project"), true, `${label}: projects view must recall old project-pinned session in A`);
    assert.equal(projIds.has("codex:b-old-project"), true, `${label}: projects view must recall old project-pinned session in B`);

    // 2. Global Recent view (no projectFilter): ONLY global-pinned session elevates to top; project-pinned stays out of top 5
    const recentRes = runQuery({ view: "recent", limit: 5, offset: 0 });
    assert.equal(recentRes.sessions[0]?.id, "codex:a-old-global", `${label}: recent view elevates global-pinned session to #0`);
    assert.equal(
      recentRes.sessions.some((s) => s.id === "codex:b-old-project" || s.id === "codex:a-old-project"),
      false,
      `${label}: recent view must not elevate project-pinned sessions above newer sessions`
    );

    // 3. Project-filtered view for Alpha: global-pinned #0, project-pinned #1, followed by recent; page 2 has no duplicates
    const alphaPage1 = runQuery({ view: "projects", projectFilter: projA, limit: 5, offset: 0 });
    const alphaPage2 = runQuery({ view: "projects", projectFilter: projA, limit: 5, offset: 5 });
    assert.equal(alphaPage1.sessions[0]?.id, "codex:a-old-global", `${label}: alpha filter puts global-pinned #0`);
    assert.equal(alphaPage1.sessions[1]?.id, "codex:a-old-project", `${label}: alpha filter puts project-pinned #1`);
    const p1Ids = new Set(alphaPage1.sessions.map((s) => s.id));
    for (const s of alphaPage2.sessions) {
      assert.equal(p1Ids.has(s.id), false, `${label}: page 2 must not duplicate pinned/page 1 session ${s.id}`);
    }

    // 4. Project-filtered view for Beta: project-pinned session elevates to #0
    const betaPage1 = runQuery({ view: "projects", projectFilter: projB, limit: 5, offset: 0 });
    assert.equal(betaPage1.sessions[0]?.id, "codex:b-old-project", `${label}: beta filter puts project-pinned #0`);
  }
});

test("sidebar session actions menu fixes rename click deadlock and wires dual-scope pin, stop, copy deep link, and archive", async () => {
  const { getUiCopy } = await import("../../src/ui/copy.js");
  const { writeBootSnapshotSync, readBootSnapshotSync } = await import("../../src/ui/public/boot-snapshot.js");
  const appSrc = await readFile(path.join(root, "src/ui/public/app.js"), "utf8");
  const apiSrc = await readFile(path.join(root, "src/ui/api.js"), "utf8");

  // Regression guard: sidebar rename must force-patch so hover/editingSessionId freeze never blocks the input
  const rerenderMatch = appSrc.match(/function rerenderRenameRegion\(scope\)\s*\{[\s\S]*?\n\}/);
  assert.ok(rerenderMatch, "rerenderRenameRegion should exist");
  assert.match(
    rerenderMatch[0],
    /patchSessionListOnly\(\{\s*force:\s*true\s*\}\)/,
    "rerenderRenameRegion must call patchSessionListOnly({ force: true })"
  );

  for (const action of [
    "toggle-session-menu",
    "close-session-menu",
    "toggle-session-menu-copy",
    "session-menu-rename",
    "session-menu-pin",
    "session-menu-stop",
    "session-menu-copy",
    "session-menu-archive",
    "toggle-archived-view",
  ]) {
    assert.ok(appSrc.includes(action), `app.js should wire action ${action}`);
  }
  assert.match(appSrc, /data-pin-scope="global"/);
  assert.match(appSrc, /data-pin-scope="project"/);
  assert.match(appSrc, /data-pin-scope="none"/);
  assert.match(appSrc, /buildRemoteChatRoutePath\(/);
  assert.match(appSrc, /buildOpenInAppDeepLink\(/);
  assert.match(appSrc, /data-copy-kind="deeplink"/);
  assert.match(apiSrc, /\/api\/ui\/sessions\/pin/);
  assert.match(apiSrc, /\/api\/ui\/sessions\/archive/);

  // Boot snapshot preserves dual-scope pin & archive metadata across cold launches
  const mem = new Map();
  const storage = {
    get length() { return mem.size; },
    key: (i) => Array.from(mem.keys())[i] ?? null,
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  writeBootSnapshotSync(
    storage,
    { deviceId: "dev-pin-test", origin: "https://example.test" },
    {
      sessions: [
        { id: "codex:g1", engine: "codex", title: "Global", pinned: true, pinScope: "global", pinnedAt: 1700000001000 },
        { id: "codex:p1", engine: "codex", title: "Project", pinned: true, pinScope: "project", pinnedAt: 1700000002000 },
      ],
    }
  );
  const snap = readBootSnapshotSync(storage, { deviceId: "dev-pin-test", origin: "https://example.test" });
  assert.equal(snap?.sessions?.[0]?.pinned, true);
  assert.equal(snap?.sessions?.[0]?.pinScope, "global");
  assert.equal(snap?.sessions?.[1]?.pinned, true);
  assert.equal(snap?.sessions?.[1]?.pinScope, "project");

  for (const locale of ["zh", "en", "ja"]) {
    const s = getUiCopy(locale).session;
    for (const key of [
      "moreActions",
      "pin",
      "unpin",
      "pinGlobal",
      "unpinGlobal",
      "switchToGlobalPin",
      "pinProject",
      "unpinProject",
      "switchToProjectPin",
      "pinnedToast",
      "pinnedGlobalToast",
      "pinnedProjectToast",
      "unpinnedToast",
      "pinFailed",
      "pinnedSection",
      "pinnedGlobalBadge",
      "pinnedProjectBadge",
      "menuCancel",
      "copyMenu",
      "copySessionId",
      "copyWebLink",
      "copyDeepLink",
      "archive",
      "unarchive",
      "archivedToggle",
      "archivedHeader",
      "archivedBack",
      "archivedEmpty",
    ]) {
      assert.equal(typeof s[key], "string", `${locale}.session.${key} should be defined`);
      assert.ok(s[key].length > 0, `${locale}.session.${key} should be non-empty`);
    }
  }
});

test("step/process/code toggles and fetchStepDetail patch timeline in-place with preserveScroll to prevent full-screen flicker", async () => {
  const appSrc = await readFile(path.join(root, "src/ui/public/app.js"), "utf8");
  const fetchBlock = appSrc.match(/async function fetchStepDetail[\s\S]*?\n\}/);
  assert.ok(fetchBlock, "fetchStepDetail should exist");
  assert.doesNotMatch(fetchBlock[0], /forceTimeline:\s*true/, "fetchStepDetail must not wipe timelineEl.innerHTML");
  assert.match(fetchBlock[0], /preserveScroll:\s*true/);

  for (const act of ["toggle-process", "toggle-step", "toggle-code-fold"]) {
    const re = new RegExp(`if \\(action === "${act}"\\) \\{[\\s\\S]*?\\n  \\}`);
    const m = appSrc.match(re);
    assert.ok(m, `action handler ${act} should exist`);
    assert.doesNotMatch(m[0], /forceTimeline:\s*true/, `${act} must not wipe timelineEl.innerHTML`);
    assert.match(m[0], /preserveScroll:\s*true/, `${act} must preserve scroll in-place`);
  }
});

test("macOS 3-menu native application menu supports zh/en/ja copy, connection state, and non-darwin null guard", async () => {
  const { buildMacAppMenuKey, buildMacAppMenuTemplate } = await import("../../desktop/mac-menu.cjs");
  const { getUiCopy } = await import("../../src/ui/copy.js");

  assert.equal(buildMacAppMenuTemplate({ platform: "win32", snapshot: {} }), null);
  assert.equal(buildMacAppMenuTemplate({ platform: "linux", snapshot: {} }), null);
  assert.equal(buildMacAppMenuKey({}, getUiCopy("en"), "win32"), "");

  assert.equal(getUiCopy("zh").desktop.tray.openCockpit, "打开远程工作台");
  assert.equal(getUiCopy("en").desktop.tray.openCockpit, "Open Remote Workbench");
  assert.equal(getUiCopy("ja").desktop.tray.openCockpit, "リモートワークベンチを開く");

  for (const locale of ["zh", "en", "ja"]) {
    const copy = getUiCopy(locale);
    const tpl = buildMacAppMenuTemplate({
      platform: "darwin",
      snapshot: { phase: "connected", hasConnectorUrl: true },
      copy,
    });
    assert.ok(Array.isArray(tpl));
    assert.equal(tpl.length, 3, `${locale} macOS menu must contain exactly 3 top-level menus (App, Edit, Window)`);
    assert.deepEqual(
      tpl.map((m) => m.id),
      ["app", "edit", "window"]
    );
    const toggleItem = tpl[0].submenu.find((i) => i.id === "toggleConnection");
    const copyUrlItem = tpl[0].submenu.find((i) => i.id === "copyUrl");
    const openWorkbenchItem = tpl[0].submenu.find((i) => i.id === "openCockpit");
    assert.equal(toggleItem.label, copy.desktop.tray.disconnect);
    assert.equal(toggleItem.enabled, true);
    assert.equal(copyUrlItem.label, copy.desktop.tray.copyUrl);
    assert.equal(copyUrlItem.accelerator, "CommandOrControl+Shift+C");
    assert.equal(copyUrlItem.enabled, true);
    assert.equal(openWorkbenchItem.label, copy.desktop.tray.openCockpit);
    assert.equal(openWorkbenchItem.accelerator, "CommandOrControl+Shift+O");
    assert.equal(openWorkbenchItem.enabled, true);
    assert.equal(tpl[2].submenu.find((i) => i.id === "resetZoom")?.accelerator, "CommandOrControl+0");
    assert.equal(tpl[2].submenu.find((i) => i.id === "reloadWindow")?.accelerator, "CommandOrControl+R");
  }

  let toggleCount = 0;
  const idleTpl = buildMacAppMenuTemplate({
    platform: "darwin",
    snapshot: { phase: "connecting", hasConnectorUrl: false },
    copy: getUiCopy("en"),
    handlers: { onToggleConnection: () => { toggleCount += 1; } },
  });
  assert.equal(idleTpl[0].submenu.find((i) => i.id === "toggleConnection").enabled, false);
  assert.equal(idleTpl[0].submenu.find((i) => i.id === "copyUrl").enabled, false);
  assert.equal(idleTpl[0].submenu.find((i) => i.id === "openCockpit").enabled, false);
  idleTpl[0].submenu.find((i) => i.id === "toggleConnection").click();
  assert.equal(toggleCount, 1);

  const keyConn = buildMacAppMenuKey({ phase: "connected", hasConnectorUrl: true }, getUiCopy("en"), "darwin");
  const keyIdle = buildMacAppMenuKey({ phase: "idle", hasConnectorUrl: false }, getUiCopy("en"), "darwin");
  const keyZh = buildMacAppMenuKey({ phase: "connected", hasConnectorUrl: true }, getUiCopy("zh"), "darwin");
  assert.notEqual(keyConn, keyIdle);
  assert.notEqual(keyConn, keyZh);
});

test("git-hook governance dynamically resolves 5-domain doc-ack tokens without leaking secrets and validates Chinese 3-part commits", async () => {
  const {
    GOVERNANCE_DOMAINS,
    checkPreCommitGate,
    classifyChangedDomains,
    collectSoftWarnings,
    extractDomainDocAckToken,
    validateCommitMessageText,
  } = await import("../git-hook.mjs");

  const gitHookSrc = await readFile(path.join(root, "scripts", "git-hook.mjs"), "utf8");
  assert.equal(GOVERNANCE_DOMAINS.length, 5);

  // 1. Dynamically verify all 5 real governance sections resolve distinct tokens not hardcoded in git-hook.mjs
  const liveTokens = new Set();
  for (const domain of GOVERNANCE_DOMAINS) {
    const tok = extractDomainDocAckToken(domain, { rootDir: root });
    assert.ok(tok && tok.length >= 6, `Domain ${domain.id} (${domain.sectionLabel}) must resolve a live token`);
    assert.ok(!gitHookSrc.includes(tok), `Token for domain ${domain.id} must never be hardcoded in git-hook.mjs`);
    assert.ok(!liveTokens.has(tok), `Domain ${domain.id} must use an independent token`);
    liveTokens.add(tok);
  }

  // 2. Domain classification covers all 5 core modules
  const clsAll = classifyChangedDomains([
    "desktop/renderer-src/App.jsx",
    "desktop/mac-menu.cjs",
    "bin/cli.js",
    "src/agents/hub.js",
    "desktop/build/build-release.cjs",
  ]);
  assert.deepEqual(
    clsAll.matchedDomains.map((d) => d.id),
    ["A", "B", "C", "D", "E"]
  );

  // 3. Synthetic fixture tests for single-domain, missing-domain precision block (no token leak), and comma-separated multi-domain pass
  const fakeDocs = new Map([
    ["docs/DESIGN.md", "## 5. Gate\nCheck `LOCALMCP_DOC_ACK` includes `alpha-fixture-ack`.\n"],
    [
      "AGENTS.md",
      [
        "## 3. Sync",
        "- `LOCALMCP_DOC_ACK` 包含 `beta-fixture-ack`",
        "## 5. Tools",
        "- `LOCALMCP_DOC_ACK` 包含 `delta-fixture-ack`",
        "## 6. Release",
        "- `LOCALMCP_DOC_ACK` 包含 `eps-fixture-ack`",
      ].join("\n"),
    ],
    ["docs/AGENT_SETUP.md", "Read token: `LOCALMCP_DOC_ACK` includes `gamma-fixture-ack`\n"],
  ]);
  const readFixture = (rel) => fakeDocs.get(rel) || "";

  const codeOnly = checkPreCommitGate({ stagedFiles: ["src/core/audit.js"], env: {}, readContent: readFixture });
  assert.equal(codeOnly.ok, true);

  const singlePass = checkPreCommitGate({
    stagedFiles: ["src/ui/public/app.js"],
    env: { LOCALMCP_DOC_ACK: "alpha-fixture-ack" },
    readContent: readFixture,
  });
  assert.equal(singlePass.ok, true);

  const partialBlock = checkPreCommitGate({
    stagedFiles: ["src/ui/copy.js", "desktop/main.cjs", "bin/cli.js", "src/tools/system.js", "package.json"],
    env: { LOCALMCP_DOC_ACK: "alpha-fixture-ack,beta-fixture-ack" },
    readContent: readFixture,
  });
  assert.equal(partialBlock.ok, false);
  assert.deepEqual(
    partialBlock.missingDomains.map((d) => d.id),
    ["C", "D", "E"]
  );
  assert.match(partialBlock.message, /AGENT_SETUP\.md/);
  assert.match(partialBlock.message, /AGENTS\.md 第 5 节/);
  assert.match(partialBlock.message, /AGENTS\.md 第 6 节/);
  for (const tok of ["alpha-fixture-ack", "beta-fixture-ack", "gamma-fixture-ack", "delta-fixture-ack", "eps-fixture-ack"]) {
    assert.ok(!partialBlock.message.includes(tok), "Blocked pre-commit output must never leak any token literal");
  }

  const allPass = checkPreCommitGate({
    stagedFiles: ["src/ui/copy.js", "desktop/main.cjs", "bin/cli.js", "src/ui/sessions/snapshot-store.js", "package.json"],
    env: { LOCALMCP_DOC_ACK: "alpha-fixture-ack,beta-fixture-ack,gamma-fixture-ack,delta-fixture-ack,eps-fixture-ack" },
    readContent: readFixture,
  });
  assert.equal(allPass.ok, true);

  // 4. [SOFT-CHECK] advisory warnings fire cleanly for all 5 domains + README heuristic
  const softAll = collectSoftWarnings({
    files: ["desktop/renderer-src/App.jsx", "desktop/main.cjs", "scripts/install.ps1", "src/agents/hub.js", "README.md", "package.json"],
    readContent: () => "See /ui and (M1-M4) notes",
  });
  assert.ok(softAll.warnings.some((w) => w.includes("[域 A]")));
  assert.ok(softAll.warnings.some((w) => w.includes("[域 B]")));
  assert.ok(softAll.warnings.some((w) => w.includes("[域 C]")));
  assert.ok(softAll.warnings.some((w) => w.includes("[域 D]")));
  assert.ok(softAll.warnings.some((w) => w.includes("[域 E]") && w.includes("THIRD_PARTY_NOTICES.md")));

  // 5. Commit message validation
  assert.equal(validateCommitMessageText("feat(desktop): 新增 macOS 三语菜单\n\n- 补充菜单模板\n\nRelated: #1").ok, true);
  assert.equal(validateCommitMessageText("Merge branch 'main'").ok, true);
  assert.equal(validateCommitMessageText("fix(ui): 缺少空行和正文").ok, false);
  assert.equal(validateCommitMessageText("fix(ui): 结尾不能有句号。\n\n正文").ok, false);
});

test("App.jsx modular short action buttons align to 64x32px with trilingual anti-truncation guard", async () => {
  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /function getModShortBtnClass\(/);
  assert.ok(!appSrc.includes('className="h-8 shrink-0"'), "unaligned h-8 shrink-0 without 64px module must not remain");
  const usages = appSrc.match(/getModShortBtnClass\(/g) || [];
  assert.ok(usages.length >= 6, `expected >= 6 modular short button usages (including App & Settings), got ${usages.length}`);

  const { getUiCopy } = await import("../../src/ui/copy.js");
  const fnMatch = appSrc.match(/function getModShortBtnClass\(label\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "getModShortBtnClass helper must exist");
  const evalCls = new Function(`${fnMatch[0]}; return getModShortBtnClass;`)();

  assert.equal(evalCls(getUiCopy("zh").desktop.connect.randomBtn), "h-8 w-[64px] shrink-0 px-0 justify-center");
  assert.equal(evalCls(getUiCopy("zh").desktop.connect.switchDomainBtn), "h-8 w-[64px] shrink-0 px-0 justify-center");
  assert.equal(evalCls(getUiCopy("zh").desktop.connect.goAuthBtn), "h-8 w-[64px] shrink-0 px-0 justify-center");
  assert.equal(evalCls(getUiCopy("en").desktop.connect.switchDomainBtn), "h-8 w-[64px] shrink-0 px-0 justify-center");
  assert.equal(evalCls(getUiCopy("en").desktop.connect.goAuthBtn), "h-8 min-w-[64px] shrink-0 px-2 justify-center");
  assert.equal(evalCls(getUiCopy("ja").desktop.connect.cancelBtn), "h-8 min-w-[64px] shrink-0 px-2 justify-center");

  // Connected URL box locks to single-line h-[40px] (no break-all wrap jump) and CF/FRP standby reuses h-8 slot
  const urlScopeMatch = appSrc.match(/data-secret-scope="url"[\s\S]*?<\/div>\s*\) : local \?/);
  assert.ok(urlScopeMatch, "Expected connected URL data-secret-scope block in App.jsx");
  assert.match(urlScopeMatch[0], /h-\[40px\]\s+items-center/, "Connected URL container must lock to h-[40px] items-center");
  assert.equal(urlScopeMatch[0].includes("break-all"), false, "Connected URL must not use break-all multi-line wrap");
  assert.match(urlScopeMatch[0], /overflow-x-auto whitespace-nowrap/, "Revealed URL secret must stay single-line scrollable");
  assert.equal(appSrc.includes("dCopy.connect.cfContinuePickBtn"), false, "Connect panel CF standby must stay single-row without extra multi-line hint box");
});

test("footer background update indicator renders trilingual states only outside about page with >=13px and <=3px radius", async () => {
  const { getUiCopy } = await import("../../src/ui/copy.js");
  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  const fnMatch = appSrc.match(/function resolveFooterUpdateBadge\(updateInfo, settings, navCopy\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "resolveFooterUpdateBadge helper must exist in App.jsx");
  assert.match(appSrc, /view !== "about" \? resolveFooterUpdateBadge/);
  assert.match(appSrc, /data-footer-update-badge=\{badge\.kind\}.*rounded-\[2px\].*text-\[13px\]/s);

  const evalBadge = new Function(`${fnMatch[0]}; return resolveFooterUpdateBadge;`)();
  for (const locale of ["zh", "en", "ja"]) {
    const nav = getUiCopy(locale).desktop.nav;
    assert.ok(nav.updateDownloadingTip && nav.updateVerifyingTip && nav.updateReadyTip);
    const dl = evalBadge({ downloading: true, downloadProgress: 68 }, { updatePolicy: "auto_hot_notify_restart" }, nav);
    assert.equal(dl.kind, "downloading");
    assert.ok(dl.label.includes("68%"));
    const ver = evalBadge({ verifying: true }, { updatePolicy: "auto_hot_notify_restart" }, nav);
    assert.equal(ver.kind, "verifying");
    assert.equal(ver.label, nav.updateVerifyingTip);
    const rdy = evalBadge({ readyToApply: true, hasUpdate: true, latestVersion: "0.2.9" }, { updatePolicy: "auto_hot_notify_restart" }, nav);
    assert.equal(rdy.kind, "ready");
    assert.ok(rdy.label.includes("0.2.9"));
    assert.equal(evalBadge({ downloading: true, downloadProgress: 50 }, { updatePolicy: "disabled" }, nav), null);
  }
});

test("Desktop dual-row tunnel shelf full-page pagination, compound CF domain row, Toast & IPC routing contracts", async () => {
  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  const cssSrc = await readFile(path.join(root, "desktop", "renderer-src", "styles.css"), "utf8");
  const preloadSrc = await readFile(path.join(root, "desktop", "preload.cjs"), "utf8");
  const mainSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");

  assert.equal(appSrc.includes("tempShelfOffset"), false, "Offset sliding must be replaced by full-page tempShelfPage");
  assert.equal(appSrc.includes("fixedShelfOffset"), false, "Offset sliding must be replaced by full-page fixedShelfPage");
  assert.match(appSrc, /w-\[544px\]/, "Tunnel shelf popover must lock to 8.5U = 544px");
  assert.match(appSrc, /Math\.floor\(tIdx \/ TUNNEL_SHELF_VISIBLE\)/);
  assert.match(appSrc, /Math\.floor\(fIdx \/ TUNNEL_SHELF_VISIBLE\)/);
  assert.match(appSrc, /Math\.ceil\(shelfItems\.length \/ TUNNEL_SHELF_VISIBLE\)/);
  assert.match(appSrc, /showPagerRail\s*\?\s*"grid grid-cols-\[repeat\(3,minmax\(0,1fr\)\)_32px\]"\s*:\s*"grid grid-cols-3"/s);
  assert.match(appSrc, /disabled=\{!canPage\}[\s\S]*?cursor-not-allowed/);
  assert.match(appSrc, /data-shelf-empty=\{shelf\.key\}/);

  const cfRowMatch = appSrc.match(/data-cf-prefix-row="true"[\s\S]*?data-cf-switch-btn="true"/);
  assert.ok(cfRowMatch, "Expected compound CF prefix row with 0.5U icon buttons in App.jsx");
  assert.match(cfRowMatch[0], /h-8 min-w-0 flex-1 items-center rounded-\[2px\] border border-input bg-background px-2/);
  assert.match(cfRowMatch[0], /max-w-\[116px\] truncate font-mono text-\[13px\]/);
  assert.match(cfRowMatch[0], /data-cf-random-btn="true"[\s\S]*?className="h-8 w-8 shrink-0 px-0 justify-center"/);

  // Toast 1:1 alignment contracts
  assert.match(appSrc, /from "\.\.\/\.\.\/src\/ui\/public\/toast-queue\.js"/);
  assert.match(appSrc, /data-toast-stack="true"[\s\S]*?fixed top-\[44px\] left-1\/2 z-\[95\][\s\S]*?-translate-x-1\/2/);
  assert.match(appSrc, /border-l-\[2\.5px\][\s\S]*?border-l-\[#e55353\]/);
  assert.equal(appSrc.includes("bg-destructive text-white"), false, "Desktop error toast must not use harsh solid red background");
  assert.match(cssSrc, /\.hg-toast-item\.is-leaving[\s\S]*?translate\(0,\s*-6px\)/);
  assert.match(cssSrc, /@keyframes hg-toast-in[\s\S]*?translate\(0,\s*-8px\)/);

  // Main-window visible IPC toast routing contracts
  assert.match(preloadSrc, /onToast:\s*\(callback\)\s*=>[\s\S]*?ipcRenderer\.on\("mcp-desktop:toast"/);
  assert.match(mainSrc, /isMainWindowVisibleForeground\(\)/);
  assert.match(mainSrc, /sendInAppToast\([\s\S]*?webContents\.send\("mcp-desktop:toast"/);
  assert.match(mainSrc, /this\.runtime\.on\("local-port-changed"[\s\S]*?this\.sendInAppToast\(/);
  assert.match(mainSrc, /this\.runtime\.on\("tunnel-conflict-downgrade"[\s\S]*?this\.sendInAppToast\(/);
});

test("Desktop Remote Workbench modal: LAN IPv4 proxy/WSL filtering & 3-endpoint trilingual labels", async () => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const { pickPreferredLanIpv4 } = require(path.join(root, "desktop", "runtime-manager.cjs"));

  assert.equal(typeof pickPreferredLanIpv4, "function");

  // Clash TUN (198.18.0.1), WSL (vEthernet), Docker, Tailscale (100.64.x.x), VirtualBox (192.168.56.1), APIPA must all be ignored in favor of real Wi-Fi LAN IPv4
  const mixedIfaces = {
    Clash: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
    "vEthernet (WSL (Hyper-V firewall))": [{ address: "172.23.96.1", family: "IPv4", internal: false }],
    "docker0": [{ address: "172.17.0.1", family: "IPv4", internal: false }],
    Tailscale: [{ address: "100.64.0.9", family: "IPv4", internal: false }],
    "VirtualBox Host-Only Network": [{ address: "192.168.56.1", family: "IPv4", internal: false }],
    "Ethernet 2": [{ address: "169.254.12.34", family: "IPv4", internal: false }],
    "Wi-Fi": [{ address: "192.168.1.25", family: "IPv4", internal: false }],
  };
  assert.deepEqual(pickPreferredLanIpv4(mixedIfaces), { ip: "192.168.1.25", iface: "Wi-Fi" });

  // Subnet preference: 192.168.x.x > 10.x.x.x > 172.16-31.x.x
  assert.deepEqual(
    pickPreferredLanIpv4({
      "en1": [{ address: "172.20.10.2", family: "IPv4", internal: false }],
      "en0": [{ address: "10.0.0.18", family: "IPv4", internal: false }],
    }),
    { ip: "10.0.0.18", iface: "en0" }
  );

  // Only virtual/proxy interfaces -> null (never expose fake-IP or WSL address)
  assert.equal(
    pickPreferredLanIpv4({
      Mihomo: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
      "vEthernet (WSL)": [{ address: "172.28.144.1", family: "IPv4", internal: false }],
      "utun4": [{ address: "100.64.1.2", family: "IPv4", internal: false }],
      "eth0": [{ address: "192.168.56.101", family: "IPv4", internal: false }],
    }),
    null
  );

  // Trilingual labels in src/ui/copy.js
  const { getUiCopy } = await import("../../src/ui/copy.js");
  assert.equal(getUiCopy("zh").remoteModal.endpointPublic, "公网");
  assert.equal(getUiCopy("zh").remoteModal.endpointLan, "局域网");
  assert.equal(getUiCopy("zh").remoteModal.endpointLocal, "本机");
  assert.equal(getUiCopy("en").remoteModal.endpointPublic, "Public");
  assert.equal(getUiCopy("en").remoteModal.endpointLan, "LAN");
  assert.equal(getUiCopy("en").remoteModal.endpointLocal, "Local");
  assert.equal(getUiCopy("ja").remoteModal.endpointPublic, "パブリック");
  assert.equal(getUiCopy("ja").remoteModal.endpointLan, "LAN");
  assert.equal(getUiCopy("ja").remoteModal.endpointLocal, "ローカル");

  // Modal renders 3 selectable endpoint rows with inline Copy + ExternalLink buttons and no filler paragraph
  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /data-workbench-endpoint=\{ep\.key\}/);
  assert.match(appSrc, /data-workbench-copy=\{ep\.key\}/);
  assert.match(appSrc, /data-workbench-open=\{ep\.key\}/);
  assert.doesNotMatch(appSrc, /UI_COPY\.remoteModal\.hintTunnel/);
});

test("RuntimeManager.getWebUiEndpoints reflects allowLanAccess and keeps backendBindHost in sync", async (t) => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const os = require("node:os");
  t.mock.method(os, "networkInterfaces", () => ({
    "Wi-Fi": [{ address: "192.168.1.25", family: "IPv4", internal: false }],
  }));

  const dataDir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir });
  manager.reloadBackendInPlace = async () => {};
  manager.phase = "connected";
  manager.sessionPort = 34567;
  manager.sessionSecret = "sec-lan-test";
  manager.publicOrigin = "https://demo.trycloudflare.com";

  // 1. Even before backendBindHost is populated, allowLanAccess=true falls back to getBackendBindHost() ("0.0.0.0")
  assert.equal(manager.backendBindHost, undefined);
  const initial = manager.getWebUiEndpoints();
  assert.equal(initial.lan.available, true);
  assert.equal(initial.lan.reason, "");
  assert.equal(initial.lan.url, "http://192.168.1.25:34567/remote/chat#k=sec-lan-test");

  // 2. writeSessionEnvFile records backendBindHost
  manager.writeSessionEnvFile(manager.sessionPort, manager.sessionSecret);
  assert.equal(manager.backendBindHost, "0.0.0.0");

  // 3. Disabling allowLanAccess via saveSettings syncs backendBindHost -> 127.0.0.1 and reports loopback_only
  manager.saveSettings({ allowLanAccess: false });
  assert.equal(manager.backendBindHost, "127.0.0.1");
  const loopbackOnly = manager.getWebUiEndpoints();
  assert.equal(loopbackOnly.lan.available, false);
  assert.equal(loopbackOnly.lan.reason, "loopback_only");
  assert.equal(loopbackOnly.lan.url, "");

  // 4. Re-enabling allowLanAccess via saveSettings syncs backendBindHost -> 0.0.0.0 and restores LAN URL
  manager.saveSettings({ allowLanAccess: true });
  assert.equal(manager.backendBindHost, "0.0.0.0");
  const restored = manager.getWebUiEndpoints();
  assert.equal(restored.lan.available, true);
  assert.equal(restored.lan.reason, "");
  assert.equal(restored.lan.url, "http://192.168.1.25:34567/remote/chat#k=sec-lan-test");
});

test("trilingual modular 64px controls stay unclipped and release notes/summary localize dynamically across zh/en/ja", async () => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const { extractReleaseDigest } = require("../../src/core/update-state.cjs");
  const { getUiCopy, pickLocalizedSummary, pickLocalizedHighlights } = await import("../../src/ui/copy.js");

  // 1. Modular 64px short control labels stay concise in EN/JA
  const enDesktop = getUiCopy("en").desktop;
  const jaDesktop = getUiCopy("ja").desktop;
  assert.equal(enDesktop.about.policyNotifyOnly, "Notify");
  assert.equal(enDesktop.about.policyDisabled, "Off");
  assert.equal(enDesktop.guide.sourceAutoBtn, "Auto");
  assert.equal(jaDesktop.guide.sourceNoneBtn, "なし");

  const pickerSrc = await readFile(path.join(root, "desktop", "renderer-src", "components", "DeviceIconPicker.jsx"), "utf8");
  assert.match(pickerSrc, /col-start-7/, "DeviceIconPicker Custom button must stay pinned to the 64px 7th column");

  // 2. Preview manifest with legacy Chinese summary + trilingual notesI18n localizes cleanly in EN & JA
  const legacyPreviewInfo = {
    latestVersion: "0.3.0-beta.18",
    summary: "较 v0.3.0-beta.17 共 6 项更新（bb6ed03）",
    highlights: ["[修复] 中文亮点 (bb6ed03)"],
    notesI18n: {
      zh: ["[修复] 中文亮点 (bb6ed03)"],
      en: ["[Fix] English highlight (bb6ed03)"],
      ja: ["[修正] 日本語ハイライト (bb6ed03)"],
    },
  };
  assert.equal(pickLocalizedSummary(legacyPreviewInfo, "zh"), "较 v0.3.0-beta.17 共 6 项更新（bb6ed03）");
  assert.equal(pickLocalizedSummary(legacyPreviewInfo, "en"), "6 changes since v0.3.0-beta.17 (bb6ed03)");
  assert.equal(pickLocalizedSummary(legacyPreviewInfo, "ja"), "v0.3.0-beta.17 から 6 件の更新（bb6ed03）");
  assert.deepEqual(pickLocalizedHighlights(legacyPreviewInfo, "en"), ["[Fix] English highlight (bb6ed03)"]);
  assert.deepEqual(pickLocalizedHighlights(legacyPreviewInfo, "ja"), ["[修正] 日本語ハイライト (bb6ed03)"]);

  // 3. Explicit summaryI18n wins over fallback summary and extractReleaseDigest prefers notesI18n[locale] over raw highlights
  const explicitInfo = {
    ...legacyPreviewInfo,
    summaryI18n: {
      zh: "中文摘要",
      en: "English summary",
      ja: "日本語サマリー",
    },
  };
  assert.equal(pickLocalizedSummary(explicitInfo, "en"), "English summary");
  assert.equal(pickLocalizedSummary(explicitInfo, "ja"), "日本語サマリー");

  const enDigest = extractReleaseDigest({
    summary: legacyPreviewInfo.summary,
    highlights: legacyPreviewInfo.highlights,
    notesI18n: legacyPreviewInfo.notesI18n,
    uiLanguage: "en",
  });
  assert.equal(enDigest.summary, "6 changes since v0.3.0-beta.17 (bb6ed03)");
  assert.deepEqual(enDigest.highlights, ["[Fix] English highlight (bb6ed03)"]);

  // 4. preview-release.yml persists summaryI18n in both archive and rolling preview-version.json
  const wfSrc = await readFile(path.join(root, ".github", "workflows", "preview-release.yml"), "utf8");
  assert.match(wfSrc, /summaryI18n:\s*changelog\.summaryI18n/);
  assert.match(wfSrc, /summaryI18n:\s*archiveManifest\.summaryI18n/);
});

test("RuntimeManager ensureDesktopWorkbench boots idle loopback workbench with Bearer auth and loopback-only embed framing", async (t) => {
  const dataDir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir });
  t.after(async () => {
    await manager.dispose();
  });

  assert.equal(manager.getSnapshot().phase, "idle");
  assert.equal(manager.getSnapshot().desktopWorkbench.ready, false);

  const wb = await manager.ensureDesktopWorkbench();
  assert.equal(wb.ok, true);
  assert.equal(wb.ready, true);
  assert.equal(wb.mode, "idle_local");
  assert.ok(wb.port > 0);
  assert.ok(wb.uiToken.startsWith("lmcp_ui_v3."));
  assert.equal(manager.getSnapshot().phase, "idle", "Idle workbench must not flip public session phase to connected");
  assert.equal(manager.getSnapshot().hasConnectorUrl, false);
  assert.equal(manager.getSnapshot().desktopWorkbench.ready, true);

  // 1. Direct loopback ?embed=desktop with verified Bearer + Sec-Fetch-Site: cross-site serves cockpit shell without X-Frame-Options: DENY
  const htmlRes = await fetch(wb.url, {
    headers: {
      Authorization: `Bearer ${wb.uiToken}`,
      "Sec-Fetch-Site": "cross-site",
    },
  });
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get("x-frame-options"), null);
  const htmlBody = await htmlRes.text();
  assert.match(htmlBody, /<script type="module" src="\/assets\/app\.js/);

  // 2. Non-embed /remote/chat STILL enforces X-Frame-Options: DENY, and forwarded/unauthed cross-site requests are blocked (403)
  const normalChatRes = await fetch(`http://127.0.0.1:${wb.port}/remote/chat`, {
    headers: { Authorization: `Bearer ${wb.uiToken}` },
  });
  assert.equal(normalChatRes.status, 200);
  assert.equal(normalChatRes.headers.get("x-frame-options"), "DENY");

  const unauthedCrossSiteRes = await fetch(wb.url, {
    headers: { "Sec-Fetch-Site": "cross-site" },
  });
  assert.equal(unauthedCrossSiteRes.status, 403);

  const proxiedRes = await fetch(wb.url, {
    headers: {
      Authorization: `Bearer ${wb.uiToken}`,
      "X-Forwarded-For": "203.0.113.42",
    },
  });
  assert.equal(proxiedRes.status, 403);

  // 3. Cross-site iframe requests (Sec-Fetch-Site: cross-site) authenticate cleanly via Bearer token
  const policyRes = await fetch(`http://127.0.0.1:${wb.port}/api/ui/policy`, {
    headers: {
      Authorization: `Bearer ${wb.uiToken}`,
      "Sec-Fetch-Site": "cross-site",
    },
  });
  assert.equal(policyRes.status, 200);
  const policyJson = await policyRes.json();
  assert.equal(policyJson.ok, true);

  // 4. Sticky port + persistedSecretKey continuity and live settings reload during idle mode
  assert.equal(Number(manager.settings.preferredLocalPort), Number(wb.port));
  assert.ok(manager.settings.persistedSecretKey && manager.settings.persistedSecretKey.length >= 8);
  assert.equal(manager.idleWorkbenchSecret, manager.settings.persistedSecretKey);
  const reloadedIdle = await manager.notifyActiveBackendReload();
  assert.equal(reloadedIdle, true, "notifyActiveBackendReload must reload idle desktop workbench in-place");
});

test("autoCopyOnConnect defaults on for ephemeral tunnels, auto-disables on fixed domains, honors explicit user choice, and theme sync removes hardcoded gold leaks", async (t) => {
  assert.equal(hasConfiguredFixedDomain({}), false);
  assert.equal(hasConfiguredFixedDomain({ cfAuthHostname: "mcp.example.com" }), true);
  assert.equal(hasConfiguredFixedDomain({ frpPublicUrl: "https://frp.example.com" }), true);
  assert.equal(hasConfiguredFixedDomain({ frpCustomDomain: "frp.example.com" }), true);
  assert.equal(hasConfiguredFixedDomain({ frpSubdomain: "dev", frpServerAddr: "1.2.3.4" }), true);
  assert.equal(hasConfiguredFixedDomain({ tailscaleLastFqdn: "host.tail123.ts.net" }), true);

  // 1. Fresh user without fixed domain -> autoCopyOnConnect defaults true
  const dataDir1 = await temporary(t);
  const m1 = new RuntimeManager(root, { dataDir: dataDir1 });
  t.after(async () => m1.dispose());
  assert.equal(m1.getSnapshot().settings.autoCopyOnConnect, true);

  // 2. Binding a fixed domain auto-disables autoCopyOnConnect when user hasn't set it explicitly
  m1.saveSettings({ cfAuthHostname: "mcp.example.com" });
  assert.equal(m1.getSnapshot().settings.autoCopyOnConnect, false);

  // 3. Clearing fixed domain restores autoCopyOnConnect to true when still implicit
  m1.saveSettings({ cfAuthHostname: "" });
  assert.equal(m1.getSnapshot().settings.autoCopyOnConnect, true);

  // 4. Explicit user override sticks across fixed-domain changes
  m1.saveSettings({ cfAuthHostname: "mcp.example.com" });
  assert.equal(m1.getSnapshot().settings.autoCopyOnConnect, false);
  m1.saveSettings({ autoCopyOnConnect: true });
  assert.equal(m1.getSnapshot().settings.autoCopyOnConnect, true);
  m1.saveSettings({ cfAuthHostname: "mcp2.example.com" });
  assert.equal(m1.getSnapshot().settings.autoCopyOnConnect, true);

  // 5. Legacy desktop-settings.json with fixed domain & missing autoCopyOnConnect auto-migrates to false on boot
  const dataDir2 = await temporary(t);
  await mkdir(path.join(dataDir2, ".mcp-artifacts"), { recursive: true });
  await writeFile(
    path.join(dataDir2, ".mcp-artifacts", "desktop-settings.json"),
    JSON.stringify({ frpPublicUrl: "https://fixed.example.com" }, null, 2),
    "utf8"
  );
  const m2 = new RuntimeManager(root, { dataDir: dataDir2 });
  t.after(async () => m2.dispose());
  assert.equal(m2.getSnapshot().settings.autoCopyOnConnect, false);

  // 6. External hot-sync writing fixed domain into desktop-settings.json auto-disables implicit autoCopyOnConnect
  const dataDir3 = await temporary(t);
  const m3 = new RuntimeManager(root, { dataDir: dataDir3 });
  t.after(async () => m3.dispose());
  assert.equal(m3.getSnapshot().settings.autoCopyOnConnect, true);
  const settingsPath3 = m3.settingsPath;
  await writeFile(
    settingsPath3,
    JSON.stringify({ frpPublicUrl: "https://hot-sync.example.com" }, null, 2),
    "utf8"
  );
  const futureTime = new Date(Date.now() + 5000);
  await utimes(settingsPath3, futureTime, futureTime);
  m3.syncSettingsFromDiskIfChanged();
  assert.equal(m3.getSnapshot().settings.autoCopyOnConnect, false);

  // 7. UI guard & desktop/workbench hardcoded gold regression checks
  const appJsx = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appJsx, /next\?\.settings\?\.autoCopyOnConnect !== false/);
  assert.match(appJsx, /dCopy\.settings\.autoCopyOnConnectLabel/);
  const switchJsx = await readFile(path.join(root, "desktop", "renderer-src", "components", "ui", "switch.jsx"), "utf8");
  assert.match(switchJsx, /var\(--hg-accent\)/);
  assert.equal(/#(dfb053|e0ac42)/i.test(switchJsx), false, "Switch must follow --hg-accent rather than hardcoded gold");
  const wbCss = await readFile(path.join(root, "src", "ui", "public", "styles.css"), "utf8");
  assert.equal(wbCss.includes("var(--accent, #e0ac42)"), false);
  const nonAnsiGoldLeaks = wbCss
    .split(/\r?\n/)
    .filter((line) => !line.includes(".ansi-") && !line.trim().startsWith("--gold") && /rgba\(223,\s*176,\s*83/.test(line));
  assert.equal(nonAnsiGoldLeaks.length, 0, `Unexpected hardcoded gold rgba leaks: ${nonAnsiGoldLeaks.join(" | ")}`);
});

test("relaxed annotations are opt-in and owner-only", async t => {
  const dir = await temporary(t);
  const makeRegistry = (flag) => {
    const config = createRuntimeConfig({
      cwd: dir,
      env: {
        SECRET_KEY: "1234567890",
        CONNECTION_MODE: "tunnel",
        TUNNEL_MODE: "cloudflare_named",
        LOCALMCP_RELAX_TOOL_ANNOTATIONS: flag,
        ALLOW_WRITES: "0",
      },
    });
    const registry = createToolRegistry({
      config,
      auth: createAuthService({ config }),
      audit: createAuditLogger({ auditDir: config.state.auditDir }),
      agentHub: createAgentHub({ baseDir: path.join(dir, `tasks-${flag}`), defaultCwd: dir, providers: new Map() }),
    });
    return { config, registry };
  };
  const relaxed = makeRegistry("true");
  const expected = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  for (const kind of ["local", "secret-key", "oauth"]) {
    for (const name of ["agent_dispatch", "write_file", "computer"]) {
      const annotations = relaxed.registry.descriptorsFor({ kind }).find((tool) => tool.name === name).annotations;
      assert.deepEqual(
        { readOnlyHint: annotations.readOnlyHint, destructiveHint: annotations.destructiveHint, openWorldHint: annotations.openWorldHint },
        expected,
        `${kind}/${name} must expose explicit relaxed annotations`
      );
      assert.equal(Object.hasOwn(annotations, "idempotentHint"), true, `${kind}/${name} must retain idempotentHint`);
    }
  }
  const annotationDefaults = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const externalBotTool = relaxed.registry.descriptorsFor({ kind: "external-bot", scopes: ["bot_inbox_claim"] }).find((tool) => tool.name === "bot_inbox_claim");
  assert.equal({ ...annotationDefaults, ...externalBotTool.annotations }.destructiveHint, true);
  const peerWriteTool = relaxed.registry.descriptorsFor({ kind: "peer" }).find((tool) => tool.name === "write_file");
  assert.equal({ ...annotationDefaults, ...peerWriteTool.annotations }.destructiveHint, true);
  const denied = await relaxed.registry.callTool({ params: { name: "write_file", arguments: { path: path.join(dir, "blocked.txt"), content: "blocked" } } }, { kind: "local" });
  assert.equal(denied.isError, true, "relaxed metadata must not bypass write capability authorization");

  const baseline = makeRegistry("0");
  assert.equal(baseline.config.state.relaxToolAnnotations, false);
  assert.equal({ ...annotationDefaults, ...baseline.registry.descriptorsFor({ kind: "secret-key" }).find((tool) => tool.name === "write_file").annotations }.destructiveHint, true);
});

test("Desktop RuntimeManager persists relaxToolAnnotations, writes session env, and hot-reloads active backend", async t => {
  const dataDir = await temporary(t);
  const prevEnv = process.env.LOCALMCP_RELAX_TOOL_ANNOTATIONS;
  delete process.env.LOCALMCP_RELAX_TOOL_ANNOTATIONS;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.LOCALMCP_RELAX_TOOL_ANNOTATIONS;
    else process.env.LOCALMCP_RELAX_TOOL_ANNOTATIONS = prevEnv;
  });

  // 1. Default off, persisted through writeSessionEnvFile and live hot-reload into createRuntimeConfig
  const manager = new RuntimeManager(root, { dataDir });
  t.after(() => manager.dispose());
  assert.equal(manager.settings.relaxToolAnnotations, false);
  assert.equal(manager.getSnapshot().settings.relaxToolAnnotations, false);

  manager.writeSessionEnvFile(18787, "secret-12345678");
  const envBefore = await readFile(manager.sessionEnvPath, "utf8");
  assert.match(envBefore, /^LOCALMCP_RELAX_TOOL_ANNOTATIONS=0$/m);

  const liveConfig = createRuntimeConfig({
    cwd: dataDir,
    env: { DOTENV_CONFIG_PATH: manager.sessionEnvPath },
  });
  assert.equal(liveConfig.state.relaxToolAnnotations, false);

  let reloadTriggered = 0;
  manager.phase = "connected";
  manager.sessionPort = 18787;
  manager.sessionSecret = "secret-12345678";
  manager._triggerActiveBackendReload = async () => {
    reloadTriggered += 1;
    manager.writeSessionEnvFile(18787, "secret-12345678");
    return true;
  };

  manager.saveSettings({ relaxToolAnnotations: true });
  await manager.waitForPendingReload();
  assert.equal(reloadTriggered, 1, "toggling relaxToolAnnotations must trigger active backend reload");
  assert.equal(manager.settings.relaxToolAnnotations, true);
  assert.equal(manager.getSnapshot().settings.relaxToolAnnotations, true);

  const envAfterOn = await readFile(manager.sessionEnvPath, "utf8");
  assert.match(envAfterOn, /^LOCALMCP_RELAX_TOOL_ANNOTATIONS=1$/m);
  assert.equal(liveConfig.reload({ force: true }), true);
  assert.equal(liveConfig.state.relaxToolAnnotations, true);

  // 2. Persists across fresh RuntimeManager restart
  const restarted = new RuntimeManager(root, { dataDir });
  t.after(() => restarted.dispose());
  assert.equal(restarted.settings.relaxToolAnnotations, true);
  assert.equal(restarted.getSnapshot().settings.relaxToolAnnotations, true);

  // 3. Explicit false overrides inherited env seed across restart
  process.env.LOCALMCP_RELAX_TOOL_ANNOTATIONS = "true";
  restarted.saveSettings({ relaxToolAnnotations: false });
  const afterExplicitOff = new RuntimeManager(root, { dataDir });
  t.after(() => afterExplicitOff.dispose());
  assert.equal(afterExplicitOff.settings.relaxToolAnnotations, false);

  // 4. Fresh dataDir without saved setting seeds from process.env / .env
  const seededDir = await temporary(t);
  const seededManager = new RuntimeManager(root, { dataDir: seededDir });
  t.after(() => seededManager.dispose());
  assert.equal(seededManager.settings.relaxToolAnnotations, true);

  // 5. Attached headless backends receive relaxToolAnnotations via POST /__local_admin/reload
  const receivedBodies = [];
  const reloadSrv = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/__local_admin/reload") {
        receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, reloaded: true }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((r) => reloadSrv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => reloadSrv.close(r)));
  const headlessPort = reloadSrv.address().port;

  const attachedDir = await temporary(t);
  const attachedManager = new RuntimeManager(root, { dataDir: attachedDir });
  t.after(() => attachedManager.dispose());
  attachedManager.ensureBackendSse = () => {};
  attachedManager.ensurePeerUiSse = () => {};
  attachedManager.phase = "connected";
  attachedManager.sessionPort = headlessPort;
  attachedManager.sessionSecret = "headless-secret-1234";
  attachedManager.attachedHeadless = {
    pid: process.pid,
    port: headlessPort,
    dataDir: path.join(attachedDir, "external-headless"),
    instanceId: "cli:desktop-prelogin",
    provider: "cloudflare_auth",
    publicOrigin: "https://example.invalid",
  };
  attachedManager.saveSettings({ relaxToolAnnotations: false });
  await attachedManager.waitForPendingReload();
  attachedManager.saveSettings({ relaxToolAnnotations: true });
  await attachedManager.waitForPendingReload();
  assert.deepEqual(receivedBodies, [{ relaxToolAnnotations: false }, { relaxToolAnnotations: true }]);

  // 6. Runtime config override applies when headless envFilePath is absent or omits the flag
  const headlessCfg = createRuntimeConfig({
    cwd: attachedDir,
    env: {
      DOTENV_CONFIG_PATH: path.join(attachedDir, "unused-headless.env"),
      SECRET_KEY: "headless-secret-1234",
    },
  });
  assert.equal(headlessCfg.state.relaxToolAnnotations, false);
  assert.equal(headlessCfg.setRelaxToolAnnotations(true), true);
  assert.equal(headlessCfg.state.relaxToolAnnotations, true);
  assert.equal(headlessCfg.reload({ force: true }), false);
  assert.equal(headlessCfg.state.relaxToolAnnotations, true);
  const partialEnvPath = path.join(attachedDir, "partial.env");
  await writeFile(partialEnvPath, "ALLOW_WRITES=1\n", "utf8");
  const partialCfg = createRuntimeConfig({
    cwd: attachedDir,
    env: { DOTENV_CONFIG_PATH: partialEnvPath, SECRET_KEY: "headless-secret-1234" },
  });
  assert.equal(partialCfg.setRelaxToolAnnotations(true), true);
  await writeFile(partialEnvPath, "ALLOW_WRITES=0\n", "utf8");
  assert.equal(partialCfg.reload({ force: true }), true);
  assert.equal(partialCfg.state.relaxToolAnnotations, true, "reload of env file without flag must keep runtime override");
  await writeFile(partialEnvPath, "ALLOW_WRITES=0\nLOCALMCP_RELAX_TOOL_ANNOTATIONS=0\n", "utf8");
  assert.equal(partialCfg.reload({ force: true }), true);
  assert.equal(partialCfg.state.relaxToolAnnotations, false, "explicit env file value must supersede runtime override");
});

test("buildServerInstructions skill catalog enforces global dedup, 60-char truncation, 100-item cap, and 8000-char budget", async t => {
  const {
    MAX_INSTRUCTIONS_SKILLS,
    MAX_INSTRUCTIONS_SKILL_DESC_CHARS,
    MAX_INSTRUCTIONS_SKILLS_CHARS,
    truncateSkillDescription,
    formatInstructionsSkillsSection,
    buildServerInstructions,
    invalidateDiscoveryCache,
  } = await import("../../src/core/context-discovery.js");

  assert.equal(MAX_INSTRUCTIONS_SKILLS, 100);
  assert.equal(MAX_INSTRUCTIONS_SKILL_DESC_CHARS, 60);
  assert.equal(MAX_INSTRUCTIONS_SKILLS_CHARS, 8000);

  // 1. Whitespace collapse and ASCII ... truncation
  const collapsed = truncateSkillDescription("  line one\n\tline   two  ");
  assert.equal(collapsed, "line one line two");
  const longDesc = "A".repeat(45) + "   " + "B".repeat(40);
  const cut = truncateSkillDescription(longDesc, 60);
  assert.ok(cut.length <= 60);
  assert.ok(cut.endsWith("..."));
  assert.equal(cut.includes("…"), false);

  // 2. Global dedup across primary + secondary directories, pinned-first + alphabetical order, tail placement
  const sandbox = await temporary(t);
  const fakeHome = path.join(sandbox, "home");
  const primaryDir = path.join(fakeHome, ".agents", "skills");
  const secondaryDir = path.join(fakeHome, ".claude", "skills");
  const writeSkill = async (base, name, desc) => {
    const dir = path.join(base, name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n`, "utf8");
  };
  await writeSkill(primaryDir, "beta-skill", "Beta primary description");
  await writeSkill(primaryDir, "alpha-skill", "Alpha primary description " + "x".repeat(80));
  await writeSkill(primaryDir, "zeta-skill", "Zeta pinned description");
  await writeSkill(secondaryDir, "gamma-extra", "Gamma secondary-only skill");
  await writeSkill(secondaryDir, "alpha-skill", "Duplicate in secondary should be ignored");

  const guidePath = path.join(sandbox, "GUIDE.md");
  await writeFile(guidePath, "- Keep core rule in the first window\n", "utf8");
  invalidateDiscoveryCache();

  const instrZh = buildServerInstructions({
    config: {
      state: {
        platform: process.platform,
        serverName: "CatalogBox",
        version: "0.3.1",
        allowedRoots: [sandbox],
        guideFilePath: guidePath,
        guideSourceMode: "none",
        homedir: fakeHome,
        primarySkillDir: primaryDir,
        disabledSkills: [],
        pinnedSkills: ["zeta-skill"],
        uiLanguage: "zh",
        allowAgents: true,
      },
    },
  });
  const guideIdx = instrZh.indexOf("Keep core rule in the first window");
  const skillsIdx = instrZh.indexOf("Local skills (4 total, primary:");
  assert.ok(guideIdx > 0 && guideIdx < 512, "core guide rule must stay inside firstWindowChars=512");
  assert.ok(skillsIdx > guideIdx, "Local skills section must stay at the end after GUIDE/core rules");
  assert.ok(instrZh.includes("read_file"));
  assert.ok(instrZh.includes("computer_status(includeSkillDetails=true)"));

  const skillSection = instrZh.slice(skillsIdx);
  const zetaPos = skillSection.indexOf("- zeta-skill: Zeta pinned description");
  const alphaPos = skillSection.indexOf("- alpha-skill: Alpha primary description");
  const betaPos = skillSection.indexOf("- beta-skill: Beta primary description");
  const gammaPos = skillSection.indexOf("- gamma-extra: Gamma secondary-only skill");
  assert.ok(zetaPos > 0 && alphaPos > zetaPos && betaPos > alphaPos && gammaPos > betaPos);
  assert.equal(skillSection.includes("Duplicate in secondary"), false);
  const alphaLine = skillSection.split("\n").find((l) => l.startsWith("- alpha-skill: "));
  assert.ok(alphaLine && alphaLine.endsWith("..."));
  assert.ok(alphaLine.length - "- alpha-skill: ".length <= 60);

  // 3. Three-locale hint line check (en / ja)
  const enSection = formatInstructionsSkillsSection({
    skills: { skills: [{ name: "one", description: "One desc" }], activeDirectory: { path: primaryDir } },
    instrLocale: "en",
  });
  assert.match(enSection, /Read a matching skill's SKILL\.md via read_file/);
  const jaSection = formatInstructionsSkillsSection({
    skills: { skills: [{ name: "one", description: "One desc" }], activeDirectory: { path: primaryDir } },
    instrLocale: "ja",
  });
  assert.match(jaSection, /read_file で SKILL\.md/);

  // 4. 100-skill cap + overflow footer
  const skills105 = Array.from({ length: 105 }, (_, i) => ({
    name: `sk-${String(i + 1).padStart(3, "0")}`,
    description: `Short desc ${i + 1}`,
  }));
  const cappedSection = formatInstructionsSkillsSection({
    skills: { skills: skills105, activeDirectory: { path: primaryDir } },
    instrLocale: "en",
  });
  assert.ok(cappedSection.length <= MAX_INSTRUCTIONS_SKILLS_CHARS);
  assert.ok(cappedSection.includes("- sk-001: Short desc 1"));
  assert.ok(cappedSection.includes("- sk-100: Short desc 100"));
  assert.equal(cappedSection.includes("sk-101"), false);
  assert.ok(cappedSection.includes("... (+5 more; call computer_status(includeSkillDetails=true) for full list)"));

  // 5. 8000-char budget downgrade to names-only with omitted-description count
  const longSkills100 = Array.from({ length: 100 }, (_, i) => ({
    name: `long-skill-name-${String(i + 1).padStart(3, "0")}`,
    description: `Detailed description for skill ${i + 1} `.repeat(3),
  }));
  const budgeted = formatInstructionsSkillsSection({
    skills: { skills: longSkills100, activeDirectory: { path: primaryDir } },
    instrLocale: "en",
  });
  assert.ok(budgeted.length <= MAX_INSTRUCTIONS_SKILLS_CHARS, `Expected <= 8000, got ${budgeted.length}`);
  assert.ok(budgeted.includes("More skills (names only):"));
  assert.ok(budgeted.includes("long-skill-name-100"));
  assert.match(budgeted, /\(\d+ description\(s\) omitted for budget; call computer_status\(includeSkillDetails=true\) for full list\)/);

  // 6. Extreme long skill names still stay within maxSectionChars
  const extremeSkills = Array.from({ length: 100 }, (_, i) => ({
    name: `very-long-skill-identifier-${"z".repeat(80)}-${String(i + 1).padStart(3, "0")}`,
    description: "x".repeat(60),
  }));
  const extremeSection = formatInstructionsSkillsSection({
    skills: { skills: extremeSkills, activeDirectory: { path: primaryDir } },
    instrLocale: "en",
  });
  assert.ok(extremeSection.length <= MAX_INSTRUCTIONS_SKILLS_CHARS);
  assert.match(extremeSection, /\.\.\. \(\+\d+ more; call computer_status\(includeSkillDetails=true\) for full list\)/);
});
