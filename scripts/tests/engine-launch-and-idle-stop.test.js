import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { applyAvailabilityToProbe, evaluateEngineAvailability } from "../../src/agents/availability.js";
import { createAgentHub } from "../../src/agents/hub.js";
import {
  buildCleanGuiLaunchEnv,
  collapseMacAppBundle,
  computeEngineCanLaunch,
  launchAgentEngine,
  resolveEngineLaunchTarget,
  stopAgentEngine,
  stopDesktopTarget,
} from "../../src/agents/launch.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs = bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
    const probe = spawnSync(bin, probeArgs, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) {
      return bin;
    }
  }
  return "";
}

test("launch.js: strips Electron/Node runtime flags and resolves pure GUI desktop executables safely", async () => {
  const cleanEnv = buildCleanGuiLaunchEnv({
    PATH: "/usr/bin",
    ELECTRON_RUN_AS_NODE: "1",
    ELECTRON_NO_ASAR: "1",
    LOCAL_MCP_HOT_OVERRIDE_ACTIVE: "1",
    NODE_OPTIONS: "--max-old-space-size=4096",
    CUSTOM_KEEP: "yes",
  });
  assert.equal(cleanEnv.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(cleanEnv.ELECTRON_NO_ASAR, undefined);
  assert.equal(cleanEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE, undefined);
  assert.equal(cleanEnv.NODE_OPTIONS, undefined);
  assert.equal(cleanEnv.CUSTOM_KEEP, "yes");

  assert.equal(collapseMacAppBundle("/Applications/Cursor.app/Contents/Resources/app/bin/cursor"), "/Applications/Cursor.app");

  // Windows Cursor: prefers Cursor.exe over cursor.cmd
  const winCursorExe = "C:\\Users\\alice\\AppData\\Local\\Programs\\cursor\\Cursor.exe";
  const winCursorCmd = "C:\\Users\\alice\\AppData\\Local\\Programs\\cursor\\resources\\app\\bin\\cursor.cmd";
  const cursorTarget = resolveEngineLaunchTarget("cursor", {
    platform: "win32",
    homeDir: "C:\\Users\\alice",
    env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local", ProgramFiles: "C:\\Program Files" },
    existsSyncFn: (p) => p === winCursorExe || p === winCursorCmd,
    findBundledFn: () => winCursorCmd,
    scanEcosystemFn: () => ({ byEngine: new Map() }),
    scanShortcutsFn: () => [],
  });
  assert.equal(cursorTarget?.path, winCursorExe);
  assert.equal(cursorTarget?.passCwd, true);

  // Antigravity: never launches language_server.exe, picks Antigravity.exe
  const winAgExe = "C:\\Users\\alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe";
  const winAgLs = "C:\\Users\\alice\\AppData\\Local\\Programs\\antigravity\\resources\\bin\\language_server.exe";
  const agTarget = resolveEngineLaunchTarget("antigravity", {
    platform: "win32",
    homeDir: "C:\\Users\\alice",
    env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local", ProgramFiles: "C:\\Program Files" },
    probe: { executable: winAgLs, desktopExecutable: winAgExe },
    existsSyncFn: (p) => p === winAgExe || p === winAgLs,
    findBundledFn: () => winAgExe,
    scanEcosystemFn: () => ({ byEngine: new Map() }),
    scanShortcutsFn: () => [],
  });
  assert.equal(agTarget?.path, winAgExe);

  // WindowsApps MSIX binary prefers Start Menu .lnk shortcut
  const msixExe = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\ChatGPT.exe";
  const codexLnk = "C:\\Users\\alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\ChatGPT.lnk";
  const msixTarget = resolveEngineLaunchTarget("codex", {
    platform: "win32",
    homeDir: "C:\\Users\\alice",
    env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local", ProgramFiles: "C:\\Program Files" },
    probe: { desktopExecutable: msixExe },
    existsSyncFn: (p) => p === msixExe || p === codexLnk,
    findBundledFn: () => msixExe,
    scanEcosystemFn: () => ({ byEngine: new Map() }),
    scanShortcutsFn: () => [{ name: "ChatGPT", shortcutPath: codexLnk, targets: [msixExe] }],
  });
  assert.equal(msixTarget?.kind, "shortcut");
  assert.equal(msixTarget?.path, codexLnk);
  assert.equal(msixTarget?.useShellOpen, true);

  // Protected process names are never targeted for graceful stop
  const stopBlocked = await stopDesktopTarget(
    { appName: "", procName: "", pid: null },
    { platform: "win32" }
  );
  assert.equal(stopBlocked.requested, false);
});

test("availability.js: bare leftover dataDir without binary is not_installed (not false-positive not_running)", () => {
  const bareProbe = {
    engine: "cline",
    installed: true,
    available: false,
    running: false,
    cliInstalled: false,
    cliReady: false,
    desktopInstalled: false,
    desktopRunning: false,
    windowDetected: false,
    executable: "",
    desktopExecutable: "",
    transport: "inbox",
  };
  const avail = evaluateEngineAvailability(bareProbe, { skipLiveAuthCommand: true });
  const merged = applyAvailabilityToProbe(bareProbe, avail);
  assert.equal(merged.issue, "not_installed");
  assert.equal(merged.activationMode, "not_installed");
  assert.equal(merged.canLaunch, false);
  assert.equal(computeEngineCanLaunch(merged), false);

  const realDesktopProbe = {
    engine: "accio",
    installed: true,
    available: false,
    running: false,
    cliInstalled: false,
    cliReady: false,
    desktopInstalled: true,
    desktopRunning: false,
    windowDetected: false,
    executable: "C:\\Apps\\Accio.exe",
    desktopExecutable: "C:\\Apps\\Accio.exe",
    transport: "cua_ui",
  };
  const accAvail = evaluateEngineAvailability(realDesktopProbe, { skipLiveAuthCommand: true });
  const accMerged = applyAvailabilityToProbe(realDesktopProbe, accAvail);
  assert.equal(accMerged.issue, "not_running");
  assert.equal(accMerged.activationMode, "needs_desktop_open");
  assert.equal(accMerged.canLaunch, true);
  assert.equal(computeEngineCanLaunch(accMerged), true);
});

test("launchAgentEngine & stopAgentEngine + AgentHub idle auto-stop lifecycle with safety guards", async (t) => {
  const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lmcp-launch-lifecycle-")));
  t.after(() => {
    try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  });

  const fakeExe = path.join(tmpRoot, process.platform === "win32" ? "FakeAgent.exe" : "FakeAgent");
  writeFileSync(fakeExe, "stub", "utf8");

  let appOpen = false;
  const spawned = [];
  const stopCalls = [];
  const mockCursorProvider = {
    name: "cursor",
    async refreshProbe() {},
    probe() {
      return {
        engine: "cursor",
        installed: true,
        available: appOpen,
        running: appOpen,
        cliInstalled: false,
        cliReady: false,
        desktopInstalled: true,
        desktopRunning: appOpen,
        desktopExecutable: fakeExe,
        windowDetected: appOpen,
        executable: fakeExe,
        transport: appOpen ? "cua_ui" : "inbox",
        issue: appOpen ? null : "not_running",
        nextStep: appOpen ? "" : "Cursor desktop app is not running",
      };
    },
  };

  // Direct launchAgentEngine + stopAgentEngine unit check
  const directLaunch = await launchAgentEngine({
    engine: "cursor",
    provider: mockCursorProvider,
    waitReadyMs: 300,
    pollIntervalMs: 50,
    resolveTargetFn: () => ({ kind: "desktop_app", path: fakeExe, engine: "cursor", passCwd: true }),
    launchTargetFn: async (target) => {
      spawned.push(target.path);
      appOpen = true;
      return { launched: true, pid: 43210 };
    },
  });
  assert.equal(directLaunch.ok, true);
  assert.equal(directLaunch.launched, true);
  assert.equal(directLaunch.ready, true);
  assert.equal(spawned.length, 1);

  const already = await launchAgentEngine({
    engine: "cursor",
    provider: mockCursorProvider,
    resolveTargetFn: () => ({ kind: "desktop_app", path: fakeExe, engine: "cursor", passCwd: true }),
    launchTargetFn: async () => {
      throw new Error("should not spawn twice when already running");
    },
  });
  assert.equal(already.alreadyRunning, true);
  assert.equal(already.launched, false);

  const directStop = await stopAgentEngine({
    engine: "cursor",
    provider: mockCursorProvider,
    launchRecord: { pid: 43210, targetPath: fakeExe },
    waitStopMs: 300,
    pollIntervalMs: 50,
    resolveTargetFn: () => ({ kind: "desktop_app", path: fakeExe, engine: "cursor" }),
    stopTargetFn: async (desc) => {
      stopCalls.push(desc);
      appOpen = false;
      return { requested: true, closedCount: 1, method: "mock_graceful" };
    },
  });
  assert.equal(directStop.ok, true);
  assert.equal(directStop.stopped, true);
  assert.equal(stopCalls.length, 1);

  // Full AgentHub idle auto-stop & busy guard check
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    homeDir: tmpRoot,
    defaultCwd: tmpRoot,
    providers: new Map([["cursor", mockCursorProvider]]),
  });
  t.after(async () => await hub.close());

  const launchRes = await hub.launchEngine("cursor", {
    waitReadyMs: 300,
    pollIntervalMs: 50,
    resolveTargetFn: () => ({ kind: "desktop_app", path: fakeExe, engine: "cursor", passCwd: true }),
    launchTargetFn: async () => {
      appOpen = true;
      return { launched: true, pid: 55555 };
    },
  });
  assert.equal(launchRes.launched, true);
  assert.equal(launchRes.ready, true);

  // Probe reflects remoteLaunched: true
  const probedAfterLaunch = hub.probeEngines({ force: true }).find((p) => p.engine === "cursor");
  assert.equal(probedAfterLaunch?.available, true);
  assert.equal(probedAfterLaunch?.remoteLaunched, true);

  // Busy task blocks manual & auto stop
  const activeTask = hub.store.createTask({
    engine: "cursor",
    targetAgent: "cursor",
    prompt: "active work",
    cwd: tmpRoot,
    status: "working",
  });
  await assert.rejects(
    () =>
      hub.stopEngine("cursor", {
        waitStopMs: 200,
        resolveTargetFn: () => ({ kind: "desktop_app", path: fakeExe, engine: "cursor" }),
        stopTargetFn: async () => ({ requested: true, closedCount: 1 }),
      }),
    /active running tasks/i
  );

  // Configure 30m idle auto-stop: sweep skips while task is working
  hub.setIdleAutoStopMinutes(30);
  const farFuture = Date.now() + 90 * 60_000;
  const sweepBusy = await hub.sweepIdleLaunchedEngines({
    nowMs: farFuture,
    waitStopMs: 200,
    resolveTargetFn: () => ({ kind: "desktop_app", path: fakeExe, engine: "cursor" }),
    stopTargetFn: async () => {
      appOpen = false;
      return { requested: true, closedCount: 1 };
    },
  });
  assert.deepEqual(sweepBusy.stopped, []);
  assert.equal(appOpen, true);

  // Finish task, but simulate fresh local disk session activity -> sweep still skips
  hub.store.updateTask(activeTask.taskId, { status: "completed" });
  hub.setEngineActivityResolver(() => farFuture - 5 * 60_000);
  const sweepRecentLocal = await hub.sweepIdleLaunchedEngines({
    nowMs: farFuture,
    waitStopMs: 200,
    resolveTargetFn: () => ({ kind: "desktop_app", path: fakeExe, engine: "cursor" }),
    stopTargetFn: async () => {
      appOpen = false;
      return { requested: true, closedCount: 1 };
    },
  });
  assert.deepEqual(sweepRecentLocal.stopped, []);
  assert.equal(appOpen, true);

  // Advance clock past 30m since last local activity -> sweep gracefully closes app!
  const evenLater = farFuture + 40 * 60_000;
  const sweepIdle = await hub.sweepIdleLaunchedEngines({
    nowMs: evenLater,
    waitStopMs: 200,
    pollIntervalMs: 50,
    resolveTargetFn: () => ({ kind: "desktop_app", path: fakeExe, engine: "cursor" }),
    stopTargetFn: async () => {
      appOpen = false;
      return { requested: true, closedCount: 1, method: "mock_graceful" };
    },
  });
  assert.deepEqual(sweepIdle.stopped, ["cursor"]);
  assert.equal(appOpen, false);
  const probedAfterStop = hub.probeEngines({ force: true }).find((p) => p.engine === "cursor");
  assert.equal(probedAfterStop?.available, false);
  assert.equal(probedAfterStop?.canLaunch, true);
  assert.equal(Boolean(probedAfterStop?.remoteLaunched), false);
});

test("Playwright 7-viewport E2E: one-click launch, graceful stop, draft launch card, and idle auto-stop setting", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python Playwright not available");
    return;
  }

  const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lmcp-launch-e2e-")));
  const home = path.join(tmpRoot, "home");
  const workspace = path.join(tmpRoot, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const fakeCursorExe = path.join(tmpRoot, process.platform === "win32" ? "Cursor.exe" : "Cursor");
  writeFileSync(fakeCursorExe, "stub", "utf8");

  const secret = "engine-launch-e2e-secret";
  const config = createRuntimeConfig({
    cwd: workspace,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "local",
      MCP_SERVER_NAME: "LaunchHost",
      LOCAL_CONTROL_ROOTS: workspace,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });

  let cursorOpen = false;
  const launchEvents = [];
  const stopEvents = [];

  const codexProvider = {
    name: "codex",
    probe: () => ({
      engine: "codex",
      installed: true,
      available: true,
      running: false,
      cliInstalled: true,
      cliReady: true,
      desktopInstalled: false,
      desktopRunning: false,
      supportsPush: true,
      transport: "codex_cli",
      issue: null,
      nextStep: "",
    }),
  };

  const cursorProvider = {
    name: "cursor",
    async refreshProbe() {},
    probe: () => ({
      engine: "cursor",
      installed: true,
      available: cursorOpen,
      running: cursorOpen,
      cliInstalled: false,
      cliReady: false,
      desktopInstalled: true,
      desktopRunning: cursorOpen,
      desktopExecutable: fakeCursorExe,
      windowDetected: cursorOpen,
      supportsPush: cursorOpen,
      executable: fakeCursorExe,
      transport: cursorOpen ? "cua_ui" : "inbox",
      issue: cursorOpen ? null : "not_running",
      nextStep: cursorOpen ? "" : "Cursor 桌面版已安装但未运行，可在工作台一键启动或手动打开 Cursor 桌面版以启用界面调度。",
    }),
  };

  const windsurfProvider = {
    name: "windsurf",
    probe: () => ({
      engine: "windsurf",
      installed: false,
      available: false,
      running: false,
      cliInstalled: false,
      cliReady: false,
      desktopInstalled: false,
      desktopRunning: false,
      executable: "",
      transport: "inbox",
      issue: "not_installed",
      nextStep: "请先安装 Windsurf。",
    }),
  };

  const providers = new Map([
    ["codex", codexProvider],
    ["cursor", cursorProvider],
    ["windsurf", windsurfProvider],
  ]);

  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: workspace,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c) => c || workspace,
    audit: (entry) => audit.record(entry),
    providers,
  });

  // Override launchEngine / stopEngine transport hooks so E2E never spawns a real desktop GUI window
  const origLaunch = hub.launchEngine.bind(hub);
  hub.launchEngine = (eng, opts = {}) =>
    origLaunch(eng, {
      ...opts,
      waitReadyMs: 300,
      pollIntervalMs: 50,
      resolveTargetFn: () => ({ kind: "desktop_app", path: fakeCursorExe, engine: eng, passCwd: true }),
      launchTargetFn: async () => {
        launchEvents.push(eng);
        cursorOpen = true;
        return { launched: true, pid: 77889 };
      },
    });
  const origStop = hub.stopEngine.bind(hub);
  hub.stopEngine = (eng, opts = {}) =>
    origStop(eng, {
      ...opts,
      waitStopMs: 300,
      pollIntervalMs: 50,
      resolveTargetFn: () => ({ kind: "desktop_app", path: fakeCursorExe, engine: eng }),
      stopTargetFn: async () => {
        stopEvents.push(eng);
        cursorOpen = false;
        return { requested: true, closedCount: 1, method: "mock_graceful" };
      },
    });

  const uiRouter = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(tmpRoot, "ui.db"),
    imgCacheDir: path.join(tmpRoot, "img-cache"),
    attachmentsDir: path.join(tmpRoot, "attachments"),
  });

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }
    const handled = await uiRouter.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  srv.on("upgrade", (req, socket, head) => {
    uiRouter.handleUpgrade(req, socket, head);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    try { uiRouter.close(); } catch {}
    try { await hub.close(); } catch {}
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
    try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }); } catch {}
  });

  const port = srv.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";")[0];

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
cookie_pair = sys.argv[2]
ck_name, ck_val = cookie_pair.split("=", 1)

VIEWPORTS = [
    (375, 812),
    (768, 1024),
    (1024, 768),
    (1180, 820),
    (1440, 900),
    (2560, 1080),
    (812, 375),
]

def assert_no_overflow_and_min_font(page, label):
    diag = page.evaluate("""() => {
        const overflow = document.documentElement.scrollWidth - window.innerWidth;
        const smallTexts = [];
        for (const el of document.querySelectorAll('.mobile-contact-row, .mobile-contact-row *, .tg-settings-row, .tg-settings-row *, .draft-launch-card, .draft-launch-card *, .readonly-bar, .readonly-bar *')) {
            const st = getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden') continue;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const txt = Array.from(el.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join('');
            if (!txt) continue;
            const fs = parseFloat(st.fontSize || '14');
            if (fs < 12.9) smallTexts.push({ cls: el.className, fs, txt: txt.slice(0, 24) });
        }
        return { overflow, smallTexts };
    }""")
    assert diag["overflow"] <= 1, f"{label}: horizontal overflow {diag['overflow']}px"
    assert len(diag["smallTexts"]) == 0, f"{label}: sub-13px text found: {diag['smallTexts']}"

with sync_playwright() as p:
    browser = None
    for ch in ("msedge", "chrome", None):
        try:
            browser = p.chromium.launch(channel=ch, headless=True) if ch else p.chromium.launch(headless=True)
            break
        except Exception:
            continue
    assert browser is not None, "No Chromium/Edge browser available"
    context = browser.new_context(viewport={"width": 375, "height": 812})
    context.add_cookies([{"name": ck_name, "value": ck_val, "url": origin}])
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)

    page.goto(f"{origin}/remote/chat", wait_until="domcontentloaded")
    page.wait_for_selector("#mobile-bottom-nav", timeout=8000)

    # 1. Switch to Contacts tab on mobile 375x812
    page.click('#mobile-bottom-nav [data-mobile-tab="contacts"]')
    page.wait_for_selector('[data-tab-panel="contacts"]', timeout=5000)

    # Cursor must be shown directly in installed stopped list with launch button (NOT hidden in uninstalled!)
    page.wait_for_selector('[data-action="launch-engine"][data-engine="cursor"]', timeout=5000)
    assert page.locator('.contacts-uninstalled-details [data-engine="cursor"]').count() == 0, "Cursor must not be in uninstalled details"
    assert page.locator('[data-tab-panel="contacts"] [data-engine="windsurf"]').count() == 0, "Uninstalled engines must be hidden"
    assert_no_overflow_and_min_font(page, "contacts-stopped-375x812")

    # 2. Tap Launch on Cursor -> turns into ready row with Chat + Stop button
    page.click('[data-action="launch-engine"][data-engine="cursor"]')
    page.wait_for_selector('[data-action="stop-engine"][data-engine="cursor"]', timeout=6000)
    assert page.locator('[data-action="contacts-start-engine"][data-engine="cursor"]').count() >= 1
    assert_no_overflow_and_min_font(page, "contacts-launched-375x812")

    # 3. Tap Stop on Cursor -> gracefully closes and flips back to Launch button
    page.click('[data-action="stop-engine"][data-engine="cursor"]')
    page.wait_for_selector('[data-action="launch-engine"][data-engine="cursor"]', timeout=6000)

    # 4. Switch to Me tab -> Collab & Runtime (policy) subview and set Auto-Exit Idle Engine to 30m -> verify persisted via API
    page.click('#mobile-bottom-nav [data-mobile-tab="me"]')
    page.wait_for_selector('[data-action="me-open-subview"][data-me-subview="policy"]', timeout=5000)
    page.click('[data-action="me-open-subview"][data-me-subview="policy"]')
    page.wait_for_selector('[data-action="set-agent-idle-stop"][data-minutes="30"]', timeout=5000)
    page.click('[data-action="set-agent-idle-stop"][data-minutes="30"]')
    page.wait_for_selector('[data-action="set-agent-idle-stop"][data-minutes="30"].is-active', timeout=5000)
    assert_no_overflow_and_min_font(page, "me-idle-stop-375x812")

    # 5. Open Draft session via real mobile '+' quick-add menu -> open engine picker -> see Cursor in Not Running group -> click to launch & pick
    page.click('#mobile-bottom-nav [data-mobile-tab="messages"]')
    page.wait_for_selector('[data-action="toggle-mobile-quick-add"]', timeout=5000)
    page.click('[data-action="toggle-mobile-quick-add"]')
    page.wait_for_selector('[data-combo-popover="mobile-quick-add"] [data-action="open-create"]', timeout=5000)
    page.click('[data-combo-popover="mobile-quick-add"] [data-action="open-create"]')
    page.wait_for_selector('[data-combo="draft-engine"]', timeout=5000)
    page.click('[data-combo="draft-engine"]')
    page.wait_for_selector('[data-action="launch-and-pick-engine"][data-engine="cursor"]', timeout=5000)
    page.click('[data-action="launch-and-pick-engine"][data-engine="cursor"]')
    page.wait_for_function("""() => (document.querySelector('[data-combo="draft-engine"]')?.textContent || '').includes('Cursor')""", timeout=5000)
    # Wait until draft composer unlocks (editable mode) after launch completes
    page.wait_for_selector('#composer-region[data-composer-mode="editable"]', timeout=6000)
    # Exit mobile detail back to list so viewport checks can inspect tabs cleanly
    if page.locator('[data-action="mobile-back"]').is_visible():
        page.click('[data-action="mobile-back"]')
        page.wait_for_timeout(120)

    # 6. Check all 7 viewports for zero overflow & font floor on Contacts & Me tabs
    for vw, vh in VIEWPORTS:
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(120)
        nav_sel = '#desktop-left-rail [data-mobile-tab="contacts"]' if vw >= 960 else '#mobile-bottom-nav [data-mobile-tab="contacts"]'
        if page.locator(nav_sel).is_visible():
            page.click(nav_sel)
            page.wait_for_selector('[data-tab-panel="contacts"]', timeout=4000)
            assert_no_overflow_and_min_font(page, f"contacts-{vw}x{vh}")
        me_sel = '#desktop-left-rail [data-mobile-tab="me"]' if vw >= 960 else '#mobile-bottom-nav [data-mobile-tab="me"]'
        if page.locator(me_sel).is_visible():
            page.click(me_sel)
            page.wait_for_selector('[data-tab-panel="me"]', timeout=4000)
            assert_no_overflow_and_min_font(page, f"me-{vw}x{vh}")

    assert len(errors) == 0, f"Unexpected console/page errors: {errors}"
    browser.close()
`;

  const pyArgs = pyBin === "py" ? ["-3", "-c", pyScript, origin, cookiePair] : ["-c", pyScript, origin, cookiePair];
  const pyRes = await new Promise((resolve) => {
    const child = spawn(pyBin, pyArgs, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
    }, 90_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
  assert.equal(
    pyRes.status,
    0,
    `Playwright 7-viewport E2E failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`
  );
  assert.ok(launchEvents.includes("cursor"), "Expected launchEngine to be invoked for cursor");
  assert.ok(stopEvents.includes("cursor"), "Expected stopEngine to be invoked for cursor");
  assert.equal(hub.getIdleAutoStopMinutes(), 30, "Expected idle auto-stop preference to be persisted as 30m");
});
