import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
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
import { createToolRegistry } from "../../src/tools/registry.js";
import { handleClassicStatelessRpc } from "../../src/core/protocol.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { installMesh, uninstallMesh, meshInstalled } from "../../src/core/mesh.js";
import { buildServerInstructions, discoverLocalSkills, invalidateDiscoveryCache } from "../../src/core/context-discovery.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { root, temporary } from "./backend-test-helpers.mjs";

test("Browser E2E verifies dual-scope global & project pin across desktop (1440x900) and mobile (375x812) sheets", async (t) => {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  let pyBin = "";
  for (const bin of candidates) {
    const probeArgs = bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
    const probe = spawnSync(bin, probeArgs, { encoding: "utf8", windowsHide: true, timeout: 15000 });
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) {
      pyBin = bin;
      break;
    }
  }
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python Playwright not available in this environment");
    return;
  }

  const tmpRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "localmcp-dual-pin-e2e-")));
  const home = path.join(tmpRoot, "home");
  const projA = path.join(tmpRoot, "proj-alpha");
  const projB = path.join(tmpRoot, "proj-beta");
  await mkdir(projA, { recursive: true });
  await mkdir(projB, { recursive: true });

  const codexDayDir = path.join(home, ".codex", "sessions", "2026", "12", "16");
  await mkdir(codexDayDir, { recursive: true });

  const now = Date.now();
  const writeCodexSession = async (sid, title, cwd, ageMs) => {
    const f = path.join(codexDayDir, `rollout-2026-12-16-${sid}.jsonl`);
    const tsIso = new Date(now - ageMs).toISOString();
    const lines = [
      JSON.stringify({ timestamp: tsIso, type: "session_meta", payload: { id: sid, timestamp: tsIso, cwd } }),
      JSON.stringify({
        timestamp: tsIso,
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: title }] },
      }),
      JSON.stringify({
        timestamp: tsIso,
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Reply for ${title}` }] },
      }),
    ];
    await writeFile(f, `${lines.join("\n")}\n`, "utf8");
    const tSec = Math.floor((now - ageMs) / 1000);
    await utimes(f, tSec, tSec);
    return `codex:${sid}`;
  };

  // Create 2 sessions in Alpha (newest + older), 2 sessions in Beta (newest + older), plus 1 ungrouped session
  const sidANew = await writeCodexSession("10000001-0000-4000-8000-000000000001", "Alpha Newest", projA, 10_000);
  const sidAOld = await writeCodexSession("10000002-0000-4000-8000-000000000002", "Alpha Older", projA, 300_000);
  const sidBNew = await writeCodexSession("20000001-0000-4000-8000-000000000001", "Beta Newest", projB, 20_000);
  const sidBOld = await writeCodexSession("20000002-0000-4000-8000-000000000002", "Beta Older", projB, 600_000);
  const sidUngrouped = await writeCodexSession("30000001-0000-4000-8000-000000000001", "Ungrouped Note", "", 400_000);

  const secret = `dual-pin-secret-${randomUUID()}`;
  const config = createRuntimeConfig({
    cwd: projA,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: `${projA}${path.delimiter}${projB}`,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      MCP_SERVER_NAME: "DualPinHost",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: projA,
    getAllowedRoots: () => [projA, projB],
    resolveAllowedCwd: async (p) => p || projA,
    audit: async () => {},
    providers: new Map(),
  });
  const dbPath = path.join(tmpRoot, "ui-cache.sqlite");
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath });
  const srv = createHttpServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  srv.on("upgrade", (req, socket, head) => router.handleUpgrade(req, socket, head));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    try { router.close(); } catch {}
    try { await hub.close?.(); } catch {}
    try { srv.closeAllConnections?.(); } catch {}
    await new Promise((r) => srv.close(() => r()));
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin, cookie_pair, sid_a_new, sid_a_old, sid_b_new, sid_b_old, sid_ungrouped = sys.argv[1:8]
ck_name, ck_val = cookie_pair.split("=", 1)

with sync_playwright() as p:
    browser = None
    for ch in ("msedge", "chrome", None):
        try:
            browser = p.chromium.launch(channel=ch, headless=True) if ch else p.chromium.launch(headless=True)
            break
        except Exception:
            continue
    if browser is None:
        print("NO_BROWSER")
        sys.exit(0)

    # 1. Desktop 1440x900: dual-scope pin flows
    ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    page.on("console", lambda m: errors.append(f"console: {m.text}") if m.type == "error" else None)

    page.goto(origin + "/remote/chat", wait_until="domcontentloaded")
    page.evaluate("""() => {
        localStorage.setItem('lmcp_ui_lang', 'zh');
        localStorage.setItem('lmcp_ui_session_view', 'projects');
    }""")
    page.goto(origin + "/remote/chat", wait_until="networkidle")
    page.wait_for_selector(f'.session-item[data-session-key="{sid_a_old}"]', timeout=10000)

    # Open menu on Alpha Older -> must show BOTH global and project pin options
    page.hover(f'.session-item[data-session-key="{sid_a_old}"]')
    page.click(f'.session-item[data-session-key="{sid_a_old}"] [data-action="toggle-session-menu"]')
    page.wait_for_selector('#session-action-menu-portal [data-action="session-menu-pin"][data-pin-scope="project"]', timeout=5000)
    assert page.locator('#session-action-menu-portal [data-action="session-menu-pin"][data-pin-scope="global"]').is_visible()
    assert page.locator('#session-action-menu-portal [data-action="session-menu-pin"][data-pin-scope="project"]').is_visible()

    # Click "项目内置顶" -> stays inside Alpha, rises above Alpha Newest, no __pinned__ global section yet
    page.click('#session-action-menu-portal [data-action="session-menu-pin"][data-pin-scope="project"]')
    page.wait_for_selector(f'.session-item[data-session-key="{sid_a_old}"].is-pinned-project', timeout=5000)
    state_after_proj_pin = page.evaluate("""([aOld, aNew]) => {
        const globalSec = document.querySelector('.project-section[data-project-section-key="__pinned__"]');
        const aOldEl = document.querySelector('.session-item[data-session-key="' + aOld + '"]');
        const aSec = aOldEl?.closest('.project-section');
        const keysInA = Array.from(aSec?.querySelectorAll('.session-item') || []).map((el) => el.dataset.sessionKey);
        const pinCountEl = aSec?.querySelector('.project-section-pin-count');
        return {
            hasGlobalSec: Boolean(globalSec),
            keysInA,
            pinCountText: pinCountEl?.textContent?.trim() || '',
            hasProjBadge: Boolean(aOldEl?.querySelector('.session-pin-badge.is-project')),
        };
    }""", [sid_a_old, sid_a_new])
    assert not state_after_proj_pin["hasGlobalSec"], f"Project pin must not create global section: {state_after_proj_pin}"
    assert state_after_proj_pin["keysInA"][:2] == [sid_a_old, sid_a_new], f"Project pin must move above Alpha Newest: {state_after_proj_pin}"
    assert state_after_proj_pin["pinCountText"] == "1", f"Expected project pin count 1: {state_after_proj_pin}"
    assert state_after_proj_pin["hasProjBadge"]

    # Pin Beta Older as GLOBAL -> creates collapsible __pinned__ section at top with Beta Older
    page.hover(f'.session-item[data-session-key="{sid_b_old}"]')
    page.click(f'.session-item[data-session-key="{sid_b_old}"] [data-action="toggle-session-menu"]')
    page.click('#session-action-menu-portal [data-action="session-menu-pin"][data-pin-scope="global"]')
    page.wait_for_selector('.project-section[data-project-section-key="__pinned__"]', timeout=5000)
    global_keys = page.evaluate("""() => {
        const sec = document.querySelector('.project-section[data-project-section-key="__pinned__"]');
        return Array.from(sec?.querySelectorAll('.session-item') || []).map((el) => el.dataset.sessionKey);
    }""")
    assert global_keys == [sid_b_old], f"Expected Beta Older in global section: {global_keys}"

    # Verify collapsing and re-expanding the __pinned__ global section works
    page.click('.project-section[data-project-section-key="__pinned__"] [data-action="toggle-project-section"]')
    page.wait_for_function("""() => !document.querySelector('.project-section[data-project-section-key="__pinned__"] .project-section-body')""", timeout=3000)
    page.click('.project-section[data-project-section-key="__pinned__"] [data-action="toggle-project-section"]')
    page.wait_for_selector('.project-section[data-project-section-key="__pinned__"] .project-section-body .session-item', timeout=3000)

    # Verify ungrouped session only shows global pin (no project pin)
    page.hover(f'.session-item[data-session-key="{sid_ungrouped}"]')
    page.click(f'.session-item[data-session-key="{sid_ungrouped}"] [data-action="toggle-session-menu"]')
    page.wait_for_selector('#session-action-menu-portal [data-action="session-menu-pin"][data-pin-scope="global"]', timeout=5000)
    assert page.locator('#session-action-menu-portal [data-action="session-menu-pin"][data-pin-scope="project"]').count() == 0
    page.keyboard.press("Escape")

    def switch_session_view(target_view):
        btn_loc = page.locator(f'[data-action="set-session-view"][data-view="{target_view}"]:visible')
        if btn_loc.count() == 0:
            page.locator('[data-action="toggle-mobile-filters"]:visible').first.click()
            page.wait_for_selector(f'[data-action="set-session-view"][data-view="{target_view}"]:visible', timeout=5000)
        page.locator(f'[data-action="set-session-view"][data-view="{target_view}"]:visible').first.click()

    # Switch to Recent view: Beta Older (global pin) MUST be #0, while Alpha Older (project pin) must NOT jump ahead of Alpha Newest / Beta Newest
    switch_session_view("recent")
    page.wait_for_function("""(bOld) => {
        const first = document.querySelector('#session-list-region .session-item');
        return first && first.dataset.sessionKey === bOld;
    }""", arg=sid_b_old, timeout=5000)
    recent_order = page.evaluate("""() => Array.from(document.querySelectorAll('#session-list-region .session-item')).map((el) => el.dataset.sessionKey)""")
    assert recent_order[0] == sid_b_old, f"Global pin must lead recent view: {recent_order}"
    assert recent_order.index(sid_a_new) < recent_order.index(sid_a_old), f"Project pin must stay chronological in global recent view: {recent_order}"

    # Reload and confirm persistence in projects view
    switch_session_view("projects")
    page.reload(wait_until="networkidle")
    page.wait_for_selector('.project-section[data-project-section-key="__pinned__"] .session-item', timeout=10000)
    assert page.locator(f'.session-item[data-session-key="{sid_b_old}"].is-pinned-global').count() == 1
    assert page.locator(f'.session-item[data-session-key="{sid_a_old}"].is-pinned-project').count() == 1
    assert len(errors) == 0, f"Desktop errors: {errors}"
    ctx.close()

    # 2. Mobile 375x812: bottom action sheet + one-tap scope switch + detail header menu
    mctx = browser.new_context(viewport={"width": 375, "height": 812}, has_touch=True, is_mobile=True)
    mctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    mpage = mctx.new_page()
    merrors = []
    mpage.on("pageerror", lambda e: merrors.append(f"pageerror: {e}"))
    mpage.on("console", lambda m: merrors.append(f"console: {m.text}") if m.type == "error" else None)

    mpage.goto(origin + "/remote/chat", wait_until="domcontentloaded")
    mpage.evaluate("""() => {
        localStorage.setItem('lmcp_ui_lang', 'zh');
        localStorage.setItem('lmcp_ui_session_view', 'projects');
    }""")
    mpage.goto(origin + "/remote/chat", wait_until="networkidle")
    mpage.wait_for_selector(f'.session-item[data-session-key="{sid_a_old}"].is-pinned-project', timeout=10000)

    # Open Alpha Older into detail view, tap header menu button -> opens mobile bottom sheet showing project-pin pill
    mpage.click(f'.session-item[data-session-key="{sid_a_old}"]')
    mpage.wait_for_selector('#detail-header-region .detail-title-menu-btn.is-pinned-project', timeout=10000)
    mpage.click('#detail-header-region .detail-title-menu-btn')
    mpage.wait_for_selector('#session-action-menu-portal.is-mobile-sheet .session-action-menu.is-mobile-sheet', timeout=5000)
    sheet_audit = mpage.evaluate("""() => {
        const menu = document.querySelector('.session-action-menu.is-mobile-sheet');
        const pill = menu?.querySelector('.session-sheet-pin-pill.is-project');
        const items = Array.from(menu?.querySelectorAll('.session-action-menu-item') || []);
        const r = menu.getBoundingClientRect();
        const st = getComputedStyle(menu);
        const minItemH = Math.min(...items.map((el) => el.getBoundingClientRect().height));
        const minFont = Math.min(...items.map((el) => parseFloat(getComputedStyle(el).fontSize)));
        return {
            width: Math.round(r.width),
            overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
            hasPill: Boolean(pill),
            minItemH: Math.round(minItemH),
            minFont,
            radiusTL: parseFloat(st.borderTopLeftRadius),
        };
    }""")
    assert not sheet_audit["overflowX"], f"Mobile sheet overflowed horizontally: {sheet_audit}"
    assert sheet_audit["hasPill"], f"Mobile sheet must show current project pin pill: {sheet_audit}"
    assert sheet_audit["minItemH"] >= 40, f"Mobile sheet items should be touch-friendly: {sheet_audit}"
    assert sheet_audit["minFont"] >= 13, f"Mobile sheet font must be >= 13px: {sheet_audit}"
    assert sheet_audit["radiusTL"] <= 3, f"Mobile sheet border-radius must be <= 3px: {sheet_audit}"

    # Promote Alpha Older directly from project pin -> global pin inside detail view!
    mpage.click('#session-action-menu-portal [data-action="session-menu-pin"][data-pin-scope="global"]')
    mpage.wait_for_selector('#detail-header-region .detail-title-menu-btn.is-pinned-global', timeout=5000)

    # Go back to list and verify Alpha Older is now at top of __pinned__ global section (ahead of Beta Older since pinned later)
    mpage.click('#detail-header-region [data-action="back-list"]')
    mpage.wait_for_selector('.project-section[data-project-section-key="__pinned__"]', timeout=5000)
    mobile_global_keys = mpage.evaluate("""() => {
        const sec = document.querySelector('.project-section[data-project-section-key="__pinned__"]');
        return Array.from(sec?.querySelectorAll('.session-item') || []).map((el) => el.dataset.sessionKey);
    }""")
    assert mobile_global_keys == [sid_a_old, sid_b_old], f"Expected [Alpha Older, Beta Older] in global section: {mobile_global_keys}"

    # Open mobile sheet via card ... button and dismiss via backdrop scrim
    mpage.click(f'.session-item[data-session-key="{sid_b_old}"] [data-action="toggle-session-menu"]')
    mpage.wait_for_selector('#session-action-menu-portal.is-mobile-sheet .session-action-menu-backdrop', timeout=5000)
    mpage.click('#session-action-menu-portal .session-action-menu-backdrop', position={"x": 20, "y": 40})
    mpage.wait_for_function("() => !document.getElementById('session-action-menu-portal')", timeout=3000)
    assert len(merrors) == 0, f"Mobile errors: {merrors}"

    mctx.close()
    browser.close()
    print("DUAL_PIN_E2E_OK")
`;

  const args = pyBin === "py"
    ? ["-3", "-c", pyScript, origin, cookiePair, sidANew, sidAOld, sidBNew, sidBOld, sidUngrouped]
    : ["-c", pyScript, origin, cookiePair, sidANew, sidAOld, sidBNew, sidBOld, sidUngrouped];
  const run = await new Promise((resolve) => {
    const child = spawn(pyBin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
    }, 90000);
    child.stdout?.on("data", (d) => out.push(d));
    child.stderr?.on("data", (d) => err.push(d));
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ status: Number(code ?? 1), stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
  if (run.stdout.includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "No Chromium/Edge browser available for Playwright E2E");
    return;
  }
  assert.equal(run.status, 0, `Dual-scope pin E2E failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
  assert.match(run.stdout, /DUAL_PIN_E2E_OK/);
});
