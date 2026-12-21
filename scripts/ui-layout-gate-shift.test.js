import { skipOrFailPlaywright } from "./tests/helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../src/agents/hub.js";
import { createAuditLogger } from "../src/core/audit.js";
import { createAuthService } from "../src/core/auth.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { createUiRouter } from "../src/ui/api.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SUB_13PX_RE = /font-size:\s*(?:1[0-2](?:\.\d+)?|[0-9](?:\.\d+)?)\s*px/gi;
const ANY_PX_RADIUS_RE = /border-radius:\s*([0-9]+(?:\.[0-9]+)?)\s*px/gi;

function findOversizedPxRadii(cssText) {
  const hits = [];
  for (const m of String(cssText || "").matchAll(ANY_PX_RADIUS_RE)) {
    const val = Number(m[1]);
    if (val > 3 && val !== 999 && val !== 9999) {
      hits.push(m[0]);
    }
  }
  return hits;
}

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

function runPythonAsync(bin, args, timeoutMs = 90000) {
  return new Promise((resolve) => {
    const finalArgs = bin === "py" ? ["-3", ...args] : args;
    const child = spawn(bin, finalArgs, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill(); } catch {}
    }, timeoutMs);
    child.stdout?.on("data", (d) => out.push(d));
    child.stderr?.on("data", (d) => err.push(d));
    child.once("error", (e) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout: "", stderr: String(e?.message || e) });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        status: killed ? 124 : Number(code ?? 1),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

test("Web & Mobile UI zero-layout-shift gate across tabs, scope strip, RTT probe, and modals", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-ui-shift-gate-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "eeee1111-2222-4333-8444-ffffffffffff";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Verify zero layout shift across tabs and modals" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Zero shift layout gate active." }),
    ].join("\n") + "\n",
    "utf8"
  );

  const secret = "shift-gate-secret-2026";
  const config = createRuntimeConfig({
    cwd: repo,
    homeDir: home,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "ShiftGateHost",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }),
        },
      ],
    ]),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  srv.on("upgrade", (req, socket, head) => {
    router.handleUpgrade(req, socket, head);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const sessionUrl = `${origin}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/${agSid}`;

  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];
  assert.ok(cookiePair.includes("="), "Missing session cookie");

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
session_url = sys.argv[2]
cookie_pair = sys.argv[3]
ck_name, ck_val = cookie_pair.split("=", 1)

def assert_box_same(a, b, label, keys=("width", "height", "x", "y"), tol=1.0):
    assert a is not None and b is not None, f"{label}: missing rect a={a} b={b}"
    for k in keys:
        diff = abs(float(a[k]) - float(b[k]))
        assert diff <= tol, f"{label}: {k} shifted {a[k]:.2f} -> {b[k]:.2f} (diff={diff:.2f} > {tol})"

def safe_box(loc, timeout=3000):
    for _ in range(6):
        loc.wait_for(state="visible", timeout=timeout)
        box = loc.bounding_box()
        if box is not None:
            return box
        loc.page.wait_for_timeout(30)
    return loc.bounding_box()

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

    ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)

    # 1. Portal page language toggle zero shift
    page.goto(origin + "/", wait_until="networkidle")
    portal_lang_0 = page.locator('#js-lang-select').bounding_box()
    for plang in ("en", "ja", "zh", "zh-Hant", "es", "ko", "fr", "de", "pt"):
        page.select_option('#js-lang-select', plang)
        page.wait_for_timeout(40)
        portal_lang_cur = page.locator('#js-lang-select').bounding_box()
        assert_box_same(portal_lang_0, portal_lang_cur, f"portal-lang-btn-on-{plang}", ("width", "height"), tol=0.5)

    # 2. Web Desktop (1440x900) cockpit switches (right pane opens on blank launcher by default)
    page.evaluate("() => { localStorage.setItem('lmcp_ui_lang', 'zh'); localStorage.removeItem('lmcp_ui_right_tab'); localStorage.removeItem('lmcp_ui_right_w'); localStorage.setItem('lmcp_ui_right_open', '1'); }")
    page.goto(session_url, wait_until="networkidle")
    page.wait_for_selector('#wb-launcher-list [data-action="set-right-tab"][data-tab="files"]', timeout=10000)

    # 2.-1 Restrained 2-line left sidebar session rows must stay compact (<= 68px tall) with title & time aligned on row 1
    sidebar_row_geo = page.evaluate("""() => {
        const items = Array.from(document.querySelectorAll('#session-list-region .session-item:not(.room-list-item)'));
        if (!items.length) return null;
        const first = items[0];
        const rect = first.getBoundingClientRect();
        const titleRect = first.querySelector('.session-title')?.getBoundingClientRect();
        const timeRect = first.querySelector('.session-time')?.getBoundingClientRect();
        return {
            count: items.length,
            height: Math.round(rect.height),
            titleTop: titleRect ? Math.round(titleRect.top) : -1,
            timeTop: timeRect ? Math.round(timeRect.top) : -1,
        };
    }""")
    assert sidebar_row_geo and sidebar_row_geo["height"] <= 68, f"Restrained 2-line sidebar session item must stay compact (<=68px): {sidebar_row_geo}"
    assert abs(sidebar_row_geo["titleTop"] - sidebar_row_geo["timeTop"]) <= 4, f"Title and timestamp must share row 1 in restrained sidebar card: {sidebar_row_geo}"

    # 2.0 Blank right-pane launcher must anchor cleanly at top (never sunk to bottom) with zero shift on search/Escape,
    # and adapt to 2-column card grid when right pane is dragged wide (>= 520px).
    launcher_idle_geo = page.evaluate("""() => {
        const head = document.querySelector('#right-pane-region .right-pane-head').getBoundingClientRect();
        const search = document.querySelector('#right-pane-region .wb-launcher-search-wrap').getBoundingClientRect();
        const cards = Array.from(document.querySelectorAll('#wb-launcher-list .wb-launcher-row.is-panel-card')).map(el => el.getBoundingClientRect());
        return {
            headBottom: Math.round(head.bottom),
            search: { top: Math.round(search.top), left: Math.round(search.left), width: Math.round(search.width), bottom: Math.round(search.bottom) },
            cardCount: cards.length,
            firstCardTop: cards[0] ? Math.round(cards[0].top) : 0,
            secondCardTop: cards[1] ? Math.round(cards[1].top) : 0,
        };
    }""")
    assert launcher_idle_geo["cardCount"] == 4, f"Expected 4 launcher panel cards: {launcher_idle_geo}"
    assert 0 <= launcher_idle_geo["search"]["top"] - launcher_idle_geo["headBottom"] <= 36, f"Blank launcher must anchor near top of right pane (not sunk to bottom): {launcher_idle_geo}"
    assert launcher_idle_geo["secondCardTop"] > launcher_idle_geo["firstCardTop"] + 20, f"Default narrow right pane (<520px) should stack cards in 1 column: {launcher_idle_geo}"

    page.locator('#wb-launcher-search').fill("files")
    page.wait_for_timeout(60)
    launcher_search_geo = page.evaluate("""() => {
        const root = document.querySelector('#right-pane-region .wb-launcher');
        const search = document.querySelector('#right-pane-region .wb-launcher-search-wrap').getBoundingClientRect();
        return {
            isSearching: Boolean(root?.classList.contains('is-searching')),
            isBlank: Boolean(root?.classList.contains('is-blank-stage')),
            search: { top: Math.round(search.top), left: Math.round(search.left), width: Math.round(search.width) },
        };
    }""")
    assert launcher_search_geo["isSearching"] and not launcher_search_geo["isBlank"], f"Expected is-searching class when query non-empty: {launcher_search_geo}"
    assert_box_same(launcher_idle_geo["search"], launcher_search_geo["search"], "launcher-search-box-typing", ("top", "left", "width"), tol=2.0)

    page.locator('#wb-launcher-search').press("Escape")
    page.wait_for_timeout(60)
    launcher_esc_geo = page.evaluate("""() => {
        const root = document.querySelector('#right-pane-region .wb-launcher');
        const search = document.querySelector('#right-pane-region .wb-launcher-search-wrap').getBoundingClientRect();
        return {
            val: document.getElementById('wb-launcher-search')?.value || '',
            isSearching: Boolean(root?.classList.contains('is-searching')),
            isBlank: Boolean(root?.classList.contains('is-blank-stage')),
            search: { top: Math.round(search.top), left: Math.round(search.left), width: Math.round(search.width) },
        };
    }""")
    assert launcher_esc_geo["val"] == "" and launcher_esc_geo["isBlank"] and not launcher_esc_geo["isSearching"], f"Escape must clear query and restore is-blank-stage: {launcher_esc_geo}"
    assert_box_same(launcher_idle_geo["search"], launcher_esc_geo["search"], "launcher-search-box-after-escape", ("top", "left", "width"), tol=2.0)

    # Verify wide right pane (>=520px) keeps top alignment and lays out 4 panel cards in a 2x2 grid
    page.evaluate("() => { localStorage.setItem('lmcp_ui_right_w', '680'); }")
    page.reload(wait_until="networkidle")
    page.wait_for_selector('#wb-launcher-list .wb-launcher-row.is-panel-card', timeout=10000)
    launcher_wide_geo = page.evaluate("""() => {
        const head = document.querySelector('#right-pane-region .right-pane-head').getBoundingClientRect();
        const search = document.querySelector('#right-pane-region .wb-launcher-search-wrap').getBoundingClientRect();
        const cards = Array.from(document.querySelectorAll('#wb-launcher-list .wb-launcher-row.is-panel-card')).map(el => el.getBoundingClientRect());
        return {
            headBottom: Math.round(head.bottom),
            searchTop: Math.round(search.top),
            paneW: Math.round(document.getElementById('right-pane-region').getBoundingClientRect().width),
            cards: cards.map(r => ({ top: Math.round(r.top), left: Math.round(r.left), width: Math.round(r.width) })),
        };
    }""")
    assert launcher_wide_geo["paneW"] >= 560, f"Expected wide right pane: {launcher_wide_geo}"
    assert 0 <= launcher_wide_geo["searchTop"] - launcher_wide_geo["headBottom"] <= 36, f"Wide right pane launcher must stay top-anchored: {launcher_wide_geo}"
    assert abs(launcher_wide_geo["cards"][0]["top"] - launcher_wide_geo["cards"][1]["top"]) <= 2 and launcher_wide_geo["cards"][1]["left"] > launcher_wide_geo["cards"][0]["left"] + 120, f"Wide right pane (>=520px) should render 2-column card grid: {launcher_wide_geo}"
    assert launcher_wide_geo["cards"][2]["top"] > launcher_wide_geo["cards"][0]["top"] + 20, f"Expected 2nd row for cards 3-4: {launcher_wide_geo}"
    page.evaluate("() => { localStorage.removeItem('lmcp_ui_right_w'); }")
    page.reload(wait_until="networkidle")
    page.wait_for_selector('#wb-launcher-list [data-action="set-right-tab"][data-tab="files"]', timeout=10000)

    page.click('#wb-launcher-list [data-action="set-right-tab"][data-tab="files"]')
    page.wait_for_selector('#right-pane-region .right-tab-btn', timeout=10000)

    # 2a. Right-pane tabs (open diff & shell via + Launcher, then switch files <-> diff <-> shell with zero width/height shift)
    for open_tab in ("diff", "shell"):
        page.click('#right-pane-region [data-action="open-right-launcher"]')
        page.wait_for_selector(f'#wb-launcher-list [data-action="set-right-tab"][data-tab="{open_tab}"]', timeout=5000)
        page.click(f'#wb-launcher-list [data-action="set-right-tab"][data-tab="{open_tab}"]')
        page.wait_for_timeout(40)
    page.click('#right-pane-region .right-tabs [data-action="set-right-tab"][data-tab="files"]')
    page.wait_for_timeout(40)
    right_0 = page.evaluate("""() => ({
        pane: document.getElementById('right-pane-region').getBoundingClientRect(),
        head: document.querySelector('#right-pane-region .right-pane-head').getBoundingClientRect(),
        tabs: Array.from(document.querySelectorAll('#right-pane-region .right-tab-btn')).map(b => b.getBoundingClientRect()),
    })""")
    for tab in ("diff", "shell", "files"):
        page.click(f'#right-pane-region .right-tabs [data-action="set-right-tab"][data-tab="{tab}"]')
        page.wait_for_timeout(60)
        right_cur = page.evaluate("""() => ({
            pane: document.getElementById('right-pane-region').getBoundingClientRect(),
            head: document.querySelector('#right-pane-region .right-pane-head').getBoundingClientRect(),
            tabs: Array.from(document.querySelectorAll('#right-pane-region .right-tab-btn')).map(b => b.getBoundingClientRect()),
        })""")
        assert_box_same(right_0["pane"], right_cur["pane"], f"web-right-pane-{tab}")
        assert_box_same(right_0["head"], right_cur["head"], f"web-right-head-{tab}")
        for idx in range(len(right_0["tabs"])):
            assert_box_same(right_0["tabs"][idx], right_cur["tabs"][idx], f"web-right-tab-{idx}-on-{tab}")

    # 2b. Desktop 4-tab Left Rail zero shift
    rail_0 = page.evaluate("""() => ({
        rail: document.getElementById('desktop-left-rail').getBoundingClientRect(),
        detail: document.getElementById('detail-pane-region').getBoundingClientRect(),
        tabs: Array.from(document.querySelectorAll('#desktop-left-rail .desktop-rail-tab')).map(b => b.getBoundingClientRect()),
    })""")
    assert len(rail_0["tabs"]) == 4, f"Expected 4 desktop left rail tabs, got {len(rail_0['tabs'])}"
    for mtab in ("connect", "contacts", "me", "messages"):
        page.click(f'#desktop-left-rail .desktop-rail-tab[data-mobile-tab="{mtab}"]')
        page.wait_for_timeout(60)
        rail_cur = page.evaluate("""() => ({
            rail: document.getElementById('desktop-left-rail').getBoundingClientRect(),
            detail: document.getElementById('detail-pane-region').getBoundingClientRect(),
            tabs: Array.from(document.querySelectorAll('#desktop-left-rail .desktop-rail-tab')).map(b => b.getBoundingClientRect()),
        })""")
        assert_box_same(rail_0["rail"], rail_cur["rail"], f"web-left-rail-{mtab}")
        assert_box_same(rail_0["detail"], rail_cur["detail"], f"web-detail-pane-{mtab}", ("x", "width"))
        for idx in range(len(rail_0["tabs"])):
            assert_box_same(rail_0["tabs"][idx], rail_cur["tabs"][idx], f"web-rail-tab-{idx}-on-{mtab}")

    # 2c. Room scope strip (all <-> groups <-> direct) zero #session-list-region Y shift
    scope_0 = page.evaluate("""() => ({
        strip: document.getElementById('room-scope-strip').getBoundingClientRect(),
        list: document.getElementById('session-list-region').getBoundingClientRect(),
        btns: Array.from(document.querySelectorAll('.room-scope-btn')).map(b => b.getBoundingClientRect()),
    })""")
    for sc in ("groups", "direct", "all"):
        page.click(f'.room-scope-btn[data-scope="{sc}"]')
        page.wait_for_timeout(50)
        scope_cur = page.evaluate("""() => ({
            strip: document.getElementById('room-scope-strip').getBoundingClientRect(),
            list: document.getElementById('session-list-region').getBoundingClientRect(),
            btns: Array.from(document.querySelectorAll('.room-scope-btn')).map(b => b.getBoundingClientRect()),
        })""")
        assert_box_same(scope_0["strip"], scope_cur["strip"], f"web-scope-strip-{sc}")
        assert_box_same(scope_0["list"], scope_cur["list"], f"web-session-list-{sc}", ("y", "width"))
        for idx in range(len(scope_0["btns"])):
            assert_box_same(scope_0["btns"][idx], scope_cur["btns"][idx], f"web-scope-btn-{idx}-on-{sc}")

    # 2d. RTT popover & Probe button locked width + zero timeline teardown + real hit-test visibility
    page.evaluate("() => { window.__tlBeforeRttShift = document.getElementById('timeline-region'); }")
    page.click('.desktop-only-rtt [data-action="toggle-rtt-popover"]')
    page.wait_for_selector('#rtt-popover .rtt-popover-probe-btn', timeout=3000)
    rtt_0 = page.evaluate("""() => {
        const pop = document.getElementById('rtt-popover');
        const btn = pop.querySelector('.rtt-popover-probe-btn');
        const br = btn.getBoundingClientRect();
        const hitBtn = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
        return {
            pop: pop.getBoundingClientRect(),
            btn: br,
            tlPreserved: document.getElementById('timeline-region') === window.__tlBeforeRttShift,
            hitBtnInside: Boolean(hitBtn && pop.contains(hitBtn)),
        };
    }""")
    assert rtt_0["tlPreserved"], "RTT popover open must not replace #timeline-region"
    assert rtt_0["hitBtnInside"], "RTT popover probe button must be unclipped and hit-testable"
    page.click('#rtt-popover .rtt-popover-probe-btn')
    page.wait_for_timeout(30)
    rtt_during = page.evaluate("""() => ({
        pop: document.getElementById('rtt-popover').getBoundingClientRect(),
        btn: document.querySelector('#rtt-popover .rtt-popover-probe-btn').getBoundingClientRect(),
        tlPreserved: document.getElementById('timeline-region') === window.__tlBeforeRttShift,
    })""")
    assert rtt_during["tlPreserved"], "RTT probe must not replace #timeline-region"
    assert_box_same(rtt_0["pop"], rtt_during["pop"], "web-rtt-popover-probe-during", ("width",))
    assert_box_same(rtt_0["btn"], rtt_during["btn"], "web-rtt-probe-btn-during", ("width", "height"))
    page.wait_for_timeout(220)
    page.click('.desktop-only-rtt [data-action="toggle-rtt-popover"]')
    assert page.evaluate("() => !document.getElementById('rtt-popover') && document.getElementById('timeline-region') === window.__tlBeforeRttShift"), "RTT popover close must not replace #timeline-region"

    # 2e. Inline draft session composer locked box across bottom engine/model combobox switches
    page.click('.topbar-actions [data-action="open-create"]')
    page.wait_for_selector('.draft-session-stage', timeout=5000)
    cm_0 = safe_box(page.locator('#composer-form'))
    if page.locator('[data-combo="draft-engine"]').count() > 0:
        page.click('[data-combo="draft-engine"]')
        page.wait_for_timeout(60)
        cm_1 = safe_box(page.locator('#composer-form'))
        assert_box_same(cm_0, cm_1, "web-draft-composer-engine-toggle")
        page.click('[data-combo="draft-engine"]')
        page.wait_for_timeout(40)
    if page.locator('[data-combo="composer-model"]').count() > 0:
        page.click('[data-combo="composer-model"]')
        page.wait_for_timeout(60)
        cm_2 = safe_box(page.locator('#composer-form'))
        assert_box_same(cm_0, cm_2, "web-draft-composer-model-toggle")
        page.click('[data-combo="composer-model"]')
        page.wait_for_timeout(40)
    page.click('.session-item[data-action="select-session"]')

    # 2f. Perms modal locked height & lang/theme segmented tabs zero jump (launched from Me settings panel)
    page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="me"]')
    page.wait_for_selector('.tg-settings-row[data-action="open-perms"]', timeout=5000)
    page.click('.tg-settings-row[data-action="open-perms"]')
    page.wait_for_selector('.perms-modal-card', timeout=5000)
    pm_0 = page.locator('.perms-modal-card').bounding_box()
    lseg_0 = page.locator('.lang-seg').first.bounding_box()
    tseg_0 = page.locator('.lang-seg').nth(1).bounding_box()
    for lcode in ("en", "ja", "zh", "zh-Hant", "es", "ko", "fr", "de", "pt"):
        page.select_option('.lang-select[data-action="set-lang-select"]', lcode)
        page.wait_for_timeout(50)
        pm_cur = page.locator('.perms-modal-card').bounding_box()
        lseg_cur = page.locator('.lang-seg').first.bounding_box()
        tseg_cur = page.locator('.lang-seg').nth(1).bounding_box()
        assert_box_same(pm_0, pm_cur, f"web-perms-modal-lang-{lcode}")
        assert_box_same(lseg_0, lseg_cur, f"web-perms-lang-seg-{lcode}", ("height",))
        assert_box_same(tseg_0, tseg_cur, f"web-perms-theme-seg-{lcode}", ("height",))
    page.select_option('.lang-select[data-action="set-lang-select"]', "zh")
    page.wait_for_timeout(50)
    pm_th_0 = page.locator('.perms-modal-card').bounding_box()
    tseg_th_0 = page.locator('.lang-seg').nth(1).bounding_box()
    for th in ("light", "dark"):
        th_btn = page.locator(f'.lang-seg-btn[data-theme="{th}"]')
        if th_btn.count() > 0:
            th_btn.click()
            page.wait_for_timeout(40)
            pm_th = page.locator('.perms-modal-card').bounding_box()
            tseg_th = page.locator('.lang-seg').nth(1).bounding_box()
            assert_box_same(pm_th_0, pm_th, f"web-perms-modal-theme-{th}")
            assert_box_same(tseg_th_0, tseg_th, f"web-perms-theme-seg-on-{th}")
    page.click('.modal-head [data-action="close-modals"]')

    # 2g. Quota modal locked height & Refresh button width (launched from Settings -> Session & Collab)
    page.wait_for_selector('.tg-settings-row[data-action="me-open-subview"][data-me-subview="policy"]', timeout=5000)
    page.click('.tg-settings-row[data-action="me-open-subview"][data-me-subview="policy"]')
    page.wait_for_selector('.tg-settings-row[data-action="open-quota"]', timeout=5000)
    page.click('.tg-settings-row[data-action="open-quota"]')
    page.wait_for_selector('.quota-modal-card .quota-refresh-btn', timeout=5000)
    qm_0 = safe_box(page.locator('.quota-modal-card'))
    qb_0 = safe_box(page.locator('.quota-refresh-btn'))
    page.click('.quota-refresh-btn')
    page.wait_for_timeout(30)
    qm_cur = safe_box(page.locator('.quota-modal-card'))
    qb_cur = safe_box(page.locator('.quota-refresh-btn'))
    assert_box_same(qm_0, qm_cur, "web-quota-modal-refresh")
    assert_box_same(qb_0, qb_cur, "web-quota-refresh-btn", ("width", "height"))
    page.wait_for_timeout(200)
    page.click('.modal-head [data-action="close-modals"]')
    page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="messages"]')
    page.wait_for_timeout(60)

    # 3. Mobile 375x812: 3-tab bottom nav zero shift, topbar menu Probe width locked, bottom-sheet modals zero shift
    page.set_viewport_size({"width": 375, "height": 812})
    page.wait_for_timeout(150)
    if page.evaluate("() => document.getElementById('cockpit-body')?.classList.contains('right-panel-open')"):
        page.click('#right-pane-region [data-action="toggle-right-panel"]')
        page.wait_for_timeout(200)
    if page.locator('#detail-header-region [data-action="back-list"]').is_visible():
        page.click('#detail-header-region [data-action="back-list"]')
        page.wait_for_timeout(100)

    # Back navigation animates the nav into view. Take the pre-click baseline
    # only once that actual animation has finished and its geometry is stable.
    page.evaluate("""() => {
        const state = window.__layoutGateNavStability = { nav: null, rect: null, stableFrames: 0 };
        const sample = () => {
            const nav = document.getElementById('mobile-bottom-nav');
            if (!nav || getComputedStyle(nav).display === 'none' ||
                nav.getAnimations().some(a => a.pending || a.playState === 'running')) {
                state.nav = null;
                state.rect = null;
                state.stableFrames = 0;
            } else {
                const rect = nav.getBoundingClientRect();
                const same = state.nav === nav && state.rect &&
                    ['x', 'y', 'width', 'height'].every(key => Math.abs(state.rect[key] - rect[key]) <= 0.1);
                state.stableFrames = same ? state.stableFrames + 1 : 0;
                state.nav = nav;
                state.rect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
            }
            if (!state.stop) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
    }""")
    page.wait_for_function("""() => {
        const state = window.__layoutGateNavStability;
        return !!state && state.stableFrames >= 2 && state.nav === document.getElementById('mobile-bottom-nav') &&
            !state.nav.getAnimations().some(a => a.pending || a.playState === 'running');
    }""", timeout=5000)
    page.evaluate("() => { window.__layoutGateNavStability.stop = true; }")

    mob_0 = page.evaluate("""() => ({
        nav: document.getElementById('mobile-bottom-nav').getBoundingClientRect(),
        tabs: Array.from(document.querySelectorAll('#mobile-bottom-nav .mobile-bottom-tab')).map(b => b.getBoundingClientRect()),
        shell: document.getElementById('cockpit-shell').getBoundingClientRect(),
    })""")
    assert len(mob_0["tabs"]) == 4, f"Expected 4 mobile bottom tabs, got {len(mob_0['tabs'])}"
    for mtab in ("connect", "contacts", "me", "messages"):
        page.click(f'#mobile-bottom-nav .mobile-bottom-tab[data-mobile-tab="{mtab}"]')
        page.wait_for_timeout(60)
        overflow = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
        assert overflow <= 1, f"mobile 375x812 tab {mtab} overflow={overflow}"
        mob_cur = page.evaluate("""() => ({
            nav: document.getElementById('mobile-bottom-nav').getBoundingClientRect(),
            tabs: Array.from(document.querySelectorAll('#mobile-bottom-nav .mobile-bottom-tab')).map(b => b.getBoundingClientRect()),
            shell: document.getElementById('cockpit-shell').getBoundingClientRect(),
        })""")
        assert_box_same(mob_0["nav"], mob_cur["nav"], f"mobile-bottom-nav-{mtab}")
        assert_box_same(mob_0["shell"], mob_cur["shell"], f"mobile-shell-{mtab}")
        for idx in range(len(mob_0["tabs"])):
            assert_box_same(mob_0["tabs"][idx], mob_cur["tabs"][idx], f"mobile-bottom-tab-{idx}-on-{mtab}")

    # Mobile Me -> General -> Network Probe button fixed width + Me -> Perms bottom sheet zero shift
    page.click('#mobile-bottom-nav .mobile-bottom-tab[data-mobile-tab="me"]')
    page.wait_for_selector('[data-action="me-open-subview"][data-me-subview="general"]', timeout=3000)
    page.click('[data-action="me-open-subview"][data-me-subview="general"]')
    page.wait_for_selector('[data-action="me-open-subview"][data-me-subview="network"]', timeout=3000)
    page.click('[data-action="me-open-subview"][data-me-subview="network"]')
    page.wait_for_selector('[data-net-card="me-network"] [data-action="probe-link-rtt"]', timeout=3000)
    mprobe_0 = page.locator('[data-net-card="me-network"] [data-action="probe-link-rtt"]').bounding_box()
    page.click('[data-net-card="me-network"] [data-action="probe-link-rtt"]')
    page.wait_for_timeout(30)
    mprobe_1 = page.locator('[data-net-card="me-network"] [data-action="probe-link-rtt"]').bounding_box()
    assert_box_same(mprobe_0, mprobe_1, "mobile-me-network-probe-btn", ("width", "height"))

    # Mobile Perms Modal bottom sheet lang switch zero height/width jump
    page.click('[data-action="me-subview-back"]')
    page.wait_for_selector('[data-tab-panel="me"][data-me-subview="general"]', timeout=3000)
    page.click('[data-action="me-subview-back"]')
    page.wait_for_selector('[data-tab-panel="me"] [data-action="open-perms"]', timeout=3000)
    page.click('[data-tab-panel="me"] [data-action="open-perms"]')
    page.wait_for_selector('.perms-modal-card', timeout=5000)
    mpm_0 = page.locator('.perms-modal-card').bounding_box()
    for lcode in ("en", "ja", "zh", "zh-Hant", "es", "ko", "fr", "de", "pt"):
        page.select_option('.lang-select[data-action="set-lang-select"]', lcode)
        page.wait_for_timeout(50)
        mpm_cur = page.locator('.perms-modal-card').bounding_box()
        assert_box_same(mpm_0, mpm_cur, f"mobile-perms-modal-lang-{lcode}")
    page.click('.modal-head [data-action="close-modals"]')

    assert len(errors) == 0, f"Web/Mobile zero layout shift console/page errors: {errors}"
    browser.close()
    print("WEB_MOBILE_ZERO_LAYOUT_SHIFT_OK")
`;

  const pyFile = path.join(tmpRoot, "layout_gate.py");
  writeFileSync(pyFile, pyScript, "utf8");
  const pyRes = await runPythonAsync(pyBin, [pyFile, origin, sessionUrl, cookiePair], 90000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "Playwright Chromium/Edge/Chrome browser binary is unavailable in this environment");
    return;
  }
  assert.equal(pyRes.status, 0, `Web/Mobile zero-layout-shift Playwright gate failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.ok(String(pyRes.stdout || "").includes("WEB_MOBILE_ZERO_LAYOUT_SHIFT_OK"));
});
