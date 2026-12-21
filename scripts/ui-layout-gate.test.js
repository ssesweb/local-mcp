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

test("Web UI gate enforces modular 64px grid tokens, >=13px font floor, <=3px border-radius, and Lucide icons", () => {
  const cssSrc = readFileSync(path.join(REPO_ROOT, "src", "ui", "public", "styles.css"), "utf8");
  const appSrc = readFileSync(path.join(REPO_ROOT, "src", "ui", "public", "app.js"), "utf8");
  const portalSrc = readFileSync(path.join(REPO_ROOT, "src", "core", "portal-page.js"), "utf8");
  const authSrc = readFileSync(path.join(REPO_ROOT, "src", "core", "auth-page.js"), "utf8");

  for (const [label, content] of [
    ["src/ui/public/styles.css", cssSrc],
    ["src/ui/public/app.js", appSrc],
    ["src/core/portal-page.js", portalSrc],
    ["src/core/auth-page.js", authSrc],
  ]) {
    const smallFonts = content.match(SUB_13PX_RE);
    assert.equal(smallFonts, null, `${label} must not contain font-size < 13px (found: ${smallFonts})`);
    const largeRadii = findOversizedPxRadii(content);
    assert.equal(largeRadii.length, 0, `${label} must not contain border-radius > 3px (found: ${largeRadii})`);
  }

  // Legacy arbitrary button widths must remain retired
  assert.equal(cssSrc.includes("--edge-action-w"), false, "Deprecated --edge-action-w must stay removed");
  for (const forbiddenWidth of ["width: 88px", "width: 112px", "width: 138px"]) {
    assert.equal(cssSrc.includes(forbiddenWidth), false, `Forbidden non-modular ${forbiddenWidth} in styles.css`);
  }

  // Modular tokens & right-pane bilateral alignment default formula must stay intact
  assert.match(cssSrc, /--btn-mod-w:\s*128px;/);
  assert.match(cssSrc, /--btn-icon-mod-w:\s*32px;/);
  assert.match(cssSrc, /--grid-gap:\s*8px;/);
  assert.match(cssSrc, /--pane-resizer-w:\s*8px;/);
  assert.match(cssSrc, /--right-pane-default-w:\s*calc\(var\(--btn-mod-w\)\s*\*\s*3\s*\+\s*var\(--grid-gap\)\s*\*\s*2\s*\+\s*var\(--edge-x\)\);/);

  // No raw ASCII >_ badge in auth-page
  assert.equal(authSrc.includes("&gt;_"), false, "auth-page.js must use Lucide SVG instead of ASCII >_");
  assert.equal(portalSrc.includes("js-slot-desc"), false, "portal-page.js reserved slot must omit redundant desc prose");

  // Portal & auth pages must enforce U = 64px modular widths and uniform 32px topbar control height
  for (const [label, src] of [
    ["src/core/portal-page.js", portalSrc],
    ["src/core/auth-page.js", authSrc],
  ]) {
    assert.match(src, /--grid-unit:\s*64px;/, `${label} missing --grid-unit: 64px`);
    assert.match(src, /--btn-h:\s*32px;/, `${label} missing --btn-h: 32px`);
    assert.match(src, /--btn-mod-w:\s*128px;/, `${label} missing --btn-mod-w: 128px`);
    assert.match(src, /width:\s*calc\(var\(--grid-unit\)\s*\*\s*4\);/, `${label} .lang-seg must use 4U width`);
  }
  assert.match(authSrc, /width:\s*calc\(var\(--grid-unit\)\s*\*\s*3\);/, "auth-page.js oauth 3-lang seg must use 3U width");

  // Verify JS pane bounds math across desktop/ultrawide/tablet tiers
  const fnMatch = appSrc.match(/const MOD_BTN_W =[\s\S]*?function getPaneTierBounds\(\)[\s\S]*?\n\}/);
  assert.ok(fnMatch, "Expected MOD_BTN_W + getPaneTierBounds in app.js");
  const evalBounds = new Function(
    "window",
    `${fnMatch[0]}; return getPaneTierBounds();`
  );
  assert.equal(evalBounds({ innerWidth: 1440 }).rightDefault, 416);
  assert.equal(evalBounds({ innerWidth: 2560 }).rightDefault, 424);
  assert.equal(evalBounds({ innerWidth: 1180 }).rightIsOverlay, true);
});

test("Web Console Playwright 7-viewport x 3-locale alignment, overflow, computed font >=13px, and modal gate", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-ui-layout-gate-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "eeee1111-2222-4333-8444-ffffffffffff";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Verify modular Web UI alignment" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "",
        tool_calls: [
          {
            id: "tc_layout_wait_1",
            name: "ask_question",
            args: { questions: JSON.stringify([{ question: "Continue layout verification?", is_multi_select: false, options: ["Yes"] }]) },
          },
        ],
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  const secret = "ui-layout-gate-secret-98765";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "LayoutGateHost",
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
  const setCookie = loginRes.headers.get("set-cookie") || "";
  const cookiePair = setCookie.split(";", 1)[0];
  assert.ok(cookiePair.includes("="), `Missing session cookie: ${setCookie}`);

  const pyScript = `
import asyncio
import os
import sys
from playwright.async_api import async_playwright

origin = sys.argv[1]
session_url = sys.argv[2]
cookie_pair = sys.argv[3]
ck_name, ck_val = cookie_pair.split("=", 1)
MAX_CTX = 2 if os.environ.get("CI") else 3

INSPECT_COMMON_JS = """({checkRadius}) => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const smallFonts = [];
    const badRadii = [];
    const circularClasses = ['status-dot', 'theme-dot', 'tool-sep', 'composer-mode-dot', 'composer-plus-dot', 'project-running-dot', 'timeline-running-dot', 'ask-card-dot', 'toast-dot', 'desktop-rail-dot', 'mobile-tab-dot'];
    for (const el of document.querySelectorAll('*')) {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const hasDirectText = Array.from(el.childNodes).some(n => n.nodeType === 3 && n.textContent.trim().length > 0);
        if (hasDirectText) {
            const fs = parseFloat(st.fontSize);
            if (fs < 12.9) smallFonts.push([el.tagName, el.className, fs, el.textContent.trim().slice(0, 30)]);
        }
        const isCircleDot = circularClasses.some((c) => el.classList.contains(c)) || (el.classList.contains('ask-opt-indicator') && !el.classList.contains('is-multi'));
        if (checkRadius && !isCircleDot && String(st.borderTopLeftRadius || '').endsWith('px')) {
            const rad = parseFloat(st.borderTopLeftRadius || '0');
            if (rad > 3.1) {
                badRadii.push([el.tagName, el.className, rad]);
            }
        }
    }
    return { overflow, smallFonts, badRadii };
}"""

async def inspect_common(page, label, check_radius=True):
    res = await page.evaluate(INSPECT_COMMON_JS, {"checkRadius": check_radius})
    assert res["overflow"] <= 1, f"{label}: horizontal overflow {res['overflow']}px"
    assert len(res["smallFonts"]) == 0, f"{label}: sub-13px fonts: {res['smallFonts'][:5]}"
    assert len(res["badRadii"]) == 0, f"{label}: border-radius > 3px: {res['badRadii'][:5]}"

async def run_all():
    async with async_playwright() as p:
        browser = None
        for ch in ("msedge", "chrome", None):
            try:
                browser = await (p.chromium.launch(channel=ch, headless=True) if ch else p.chromium.launch(headless=True))
                break
            except Exception:
                continue
        if browser is None:
            print("NO_BROWSER")
            return

        errors = []
        sem = asyncio.Semaphore(MAX_CTX)

        async def new_authed_ctx(width, height, init_js=None):
            ctx = await browser.new_context(viewport={"width": width, "height": height})
            await ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
            if init_js:
                await ctx.add_init_script(init_js)
            page = await ctx.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            return ctx, page

        # 1. Check Unauthenticated Auth Page + Authenticated Portal Page
        async def task_auth_and_portal():
            async with sem:
                anon_ctx = await browser.new_context(viewport={"width": 1440, "height": 900})
                try:
                    anon_page = await anon_ctx.new_page()
                    anon_errs = []
                    anon_page.on("pageerror", lambda e: anon_errs.append(str(e)))
                    await anon_page.goto(origin + "/", wait_until="networkidle")
                    await inspect_common(anon_page, "auth-1440")
                    auth_ctrl = await anon_page.evaluate("""() => {
                        const grab = (sel) => {
                            const el = document.querySelector(sel);
                            if (!el) return null;
                            const r = el.getBoundingClientRect();
                            return { w: r.width, h: r.height, clipped: el.scrollWidth > el.clientWidth + 1 };
                        };
                        return { theme: grab('#js-theme-btn'), lang: grab('.lang-seg') };
                    }""")
                    assert auth_ctrl["theme"] and abs(auth_ctrl["theme"]["w"] - 128) <= 1 and abs(auth_ctrl["theme"]["h"] - 32) <= 1, f"auth-1440 theme: {auth_ctrl['theme']}"
                    assert auth_ctrl["lang"] and abs(auth_ctrl["lang"]["w"] - 256) <= 1 and abs(auth_ctrl["lang"]["h"] - 32) <= 1, f"auth-1440 lang: {auth_ctrl['lang']}"
                    assert not auth_ctrl["theme"]["clipped"] and not auth_ctrl["lang"]["clipped"], f"auth-1440 clipped: {auth_ctrl}"
                    await anon_page.set_viewport_size({"width": 375, "height": 812})
                    await inspect_common(anon_page, "auth-375")
                    assert not anon_errs, f"auth-1440 errors: {anon_errs}"
                finally:
                    await anon_ctx.close()

                ctx, page = await new_authed_ctx(1440, 900)
                try:
                    await page.goto(origin + "/", wait_until="networkidle")
                    await inspect_common(page, "portal-1440")
                    for plang in ("zh", "zh-Hant", "en", "ja", "es", "ko", "fr", "de", "pt"):
                        await page.select_option('#js-lang-select', plang)
                        await page.wait_for_timeout(30)
                        pctrl = await page.evaluate("""() => {
                            const grab = (sel) => {
                                const el = document.querySelector(sel);
                                if (!el) return null;
                                const r = el.getBoundingClientRect();
                                return { w: r.width, h: r.height, clipped: el.scrollWidth > el.clientWidth + 1 };
                            };
                            return { lang: grab('.lang-seg'), theme: grab('#js-theme-btn'), logout: grab('#js-logout-btn') };
                        }""")
                        assert pctrl["lang"] and abs(pctrl["lang"]["w"] - 256) <= 1 and abs(pctrl["lang"]["h"] - 32) <= 1, f"portal-1440 {plang} lang: {pctrl['lang']}"
                        assert pctrl["theme"] and abs(pctrl["theme"]["w"] - 128) <= 1 and abs(pctrl["theme"]["h"] - 32) <= 1, f"portal-1440 {plang} theme: {pctrl['theme']}"
                        assert pctrl["logout"] and abs(pctrl["logout"]["w"] - 128) <= 1 and abs(pctrl["logout"]["h"] - 32) <= 1, f"portal-1440 {plang} logout: {pctrl['logout']}"
                        assert not pctrl["lang"]["clipped"] and not pctrl["theme"]["clipped"] and not pctrl["logout"]["clipped"], f"portal-1440 {plang} clipped: {pctrl}"
                    await page.set_viewport_size({"width": 375, "height": 812})
                    await inspect_common(page, "portal-375")
                    pctrl_mob = await page.evaluate("""() => {
                        const h = (sel) => {
                            const el = document.querySelector(sel);
                            return el ? el.getBoundingClientRect().height : null;
                        };
                        return { lang: h('.lang-seg'), theme: h('#js-theme-btn'), logout: h('#js-logout-btn') };
                    }""")
                    for k, hv in pctrl_mob.items():
                        assert hv is not None and abs(hv - 32) <= 1, f"portal-375 {k} height={hv} != 32"
                finally:
                    await ctx.close()

        # 2. Desktop alignment checks across 4 viewports per locale (parallelized by locale)
        async def task_desktop_locale(lang):
            async with sem:
                init_js = f"try{{localStorage.setItem('lmcp_ui_lang', '{lang}'); localStorage.removeItem('lmcp_ui_right_w'); localStorage.setItem('lmcp_ui_right_open', '1');}}catch{{}}"
                ctx, page = await new_authed_ctx(1440, 900, init_js)
                try:
                    for vw, vh in ((1440, 900), (2560, 1080), (1180, 820), (1024, 768)):
                        await page.set_viewport_size({"width": vw, "height": vh})
                        await page.goto(session_url, wait_until="load")
                        await page.wait_for_selector('#detail-header-region [data-action="stop-session"]', timeout=10000)

                        await inspect_common(page, f"chat-{lang}-{vw}x{vh}")

                        btns = await page.evaluate("""() => {
                            const grab = (sel) => {
                                const el = document.querySelector(sel);
                                if (!el) return null;
                                const r = el.getBoundingClientRect();
                                return {
                                    left: r.left,
                                    right: r.right,
                                    width: r.width,
                                    height: r.height,
                                    clipped: el.scrollWidth > el.clientWidth + 1,
                                    text: el.textContent.trim(),
                                    tip: (el.getAttribute('data-tip') || '').trim(),
                                    aria: (el.getAttribute('aria-label') || '').trim(),
                                };
                            };
                            return {
                                newBtn: grab('.topbar-actions [data-action="open-create"]'),
                                shareBtn: grab('.detail-header-actions [data-action="open-share-modal"]'),
                                stopBtn: grab('.detail-header-actions [data-action="stop-session"]'),
                                wsBtn: grab('.detail-header-actions [data-action="toggle-right-panel"]'),
                            };
                        }""")
                        for k, b in btns.items():
                            assert b is not None, f"{lang} {vw}x{vh}: missing {k}"
                            expected_w = 128 if k == "newBtn" else 32
                            assert abs(b["width"] - expected_w) <= 1, f"{lang} {vw}x{vh} {k} width={b['width']} != {expected_w}"
                            assert abs(b["height"] - 32) <= 1, f"{lang} {vw}x{vh} {k} height={b['height']} != 32"
                            assert not b["clipped"], f"{lang} {vw}x{vh} {k} clipped ({b['text']})"
                            if k != "newBtn":
                                assert b["tip"] and b["aria"], f"{lang} {vw}x{vh} {k} icon button missing data-tip/aria-label"

                        close_sel = '.detail-header-actions [data-action="toggle-right-panel"]' if vw >= 1280 else '#right-pane-region [data-action="toggle-right-panel"]'
                        await page.click(close_sel)
                        await page.wait_for_timeout(140)
                        btns_closed = await page.evaluate("""() => {
                            const grab = (sel) => {
                                const el = document.querySelector(sel);
                                if (!el) return null;
                                const r = el.getBoundingClientRect();
                                return { left: r.left, right: r.right };
                            };
                            return {
                                newBtn: grab('.topbar-actions [data-action="open-create"]'),
                                wsBtn: grab('.detail-header-actions [data-action="toggle-right-panel"]'),
                            };
                        }""")
                        assert abs(btns_closed["wsBtn"]["right"] - btns_closed["newBtn"]["right"]) <= 2, (
                            f"{lang} {vw}x{vh} closed ws vs newBtn right: {btns_closed['wsBtn']['right']} vs {btns_closed['newBtn']['right']}"
                        )

                        if lang == "zh" and vw == 1440:
                            await page.hover('.detail-header-actions [data-action="toggle-right-panel"]')
                            await page.wait_for_selector('#lmcp-tooltip.is-visible', timeout=2000)
                            tip_state = await page.evaluate("""() => {
                                const tip = document.getElementById('lmcp-tooltip');
                                const r = tip.getBoundingClientRect();
                                return {
                                    text: tip.textContent.trim(),
                                    inViewport: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight,
                                };
                            }""")
                            assert tip_state["text"] and tip_state["inViewport"], f"Instant tooltip check failed: {tip_state}"
                            await page.mouse.move(10, 10)
                finally:
                    await ctx.close()

        # 3. Inspect open modals (create, quota, perms) + Calm Network UI on desktop & mobile
        async def task_modals_and_net():
            async with sem:
                ctx, page = await new_authed_ctx(1440, 900)
                try:
                    await page.goto(session_url, wait_until="networkidle")
                    await page.wait_for_selector("#detail-header-region", timeout=10000)
                    desk_net = await page.evaluate("""() => {
                        const badge = document.querySelector('.desktop-only-rtt .link-rtt-pill');
                        const alertVisible = Array.from(document.querySelectorAll('.net-alert-pill')).filter(el => getComputedStyle(el).display !== 'none').length;
                        return {
                            badgeVisible: Boolean(badge && getComputedStyle(badge).display !== 'none' && badge.getBoundingClientRect().width > 0),
                            badgeText: badge ? badge.textContent.trim() : '',
                            alertVisible,
                        };
                    }""")
                    assert desk_net["badgeVisible"] and len(desk_net["badgeText"]) > 0 and not desk_net["badgeText"].startswith("["), f"1440x900 desktop plain net badge expected (no brackets): {desk_net}"
                    assert desk_net["alertVisible"] == 0, f"1440x900 should have 0 alert pills when online: {desk_net}"
                    await page.evaluate("() => { window.__tlBeforeRttToggle = document.getElementById('timeline-region'); }")
                    await page.click('.desktop-only-rtt [data-action="toggle-rtt-popover"]')
                    await page.wait_for_selector('#rtt-popover', timeout=3000)
                    rtt_vis = await page.evaluate("""() => {
                        const pop = document.getElementById('rtt-popover');
                        const btn = pop?.querySelector('.rtt-popover-probe-btn');
                        const pane = document.getElementById('detail-pane-region');
                        const sub = document.querySelector('.detail-sub');
                        const pr = pop.getBoundingClientRect();
                        const br = btn.getBoundingClientRect();
                        const paneR = pane ? pane.getBoundingClientRect() : { left: 0, right: window.innerWidth };
                        const hitPop = document.elementFromPoint(pr.left + pr.width / 2, pr.top + pr.height / 2);
                        const hitBtn = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
                        const tailTurns = Array.from(document.querySelectorAll('#timeline-region .turn-user, #timeline-region .turn-assistant')).slice(-2);
                        return {
                            tlPreserved: document.getElementById('timeline-region') === window.__tlBeforeRttToggle,
                            subOverflow: sub ? getComputedStyle(sub).overflow : '',
                            hitPopInside: Boolean(hitPop && pop.contains(hitPop)),
                            hitBtnInside: Boolean(hitBtn && pop.contains(hitBtn)),
                            inPaneAndViewport: pr.left >= Math.max(0, paneR.left) - 1 && pr.right <= Math.min(window.innerWidth, paneR.right) + 1 && pr.top >= 0 && pr.bottom <= window.innerHeight,
                            tailTurnsVisible: tailTurns.every(el => getComputedStyle(el).contentVisibility === 'visible'),
                        };
                    }""")
                    assert rtt_vis["tlPreserved"], f"Toggling RTT popover must patch in place without replacing #timeline-region: {rtt_vis}"
                    assert rtt_vis["hitPopInside"] and rtt_vis["hitBtnInside"], f"RTT popover must not be clipped by .detail-sub/.detail-pane: {rtt_vis}"
                    assert rtt_vis["inPaneAndViewport"], f"RTT popover must stay within detail pane and viewport: {rtt_vis}"
                    assert rtt_vis["tailTurnsVisible"], f"Tail timeline turns must stay content-visibility:visible even with trailing bars: {rtt_vis}"
                    await inspect_common(page, "rtt-popover-1440x900")
                    await page.click('.desktop-only-rtt [data-action="toggle-rtt-popover"]')
                    assert await page.evaluate("() => !document.getElementById('rtt-popover') && document.getElementById('timeline-region') === window.__tlBeforeRttToggle"), "Closing RTT popover must remove it in place without replacing #timeline-region"

                    await page.click('.topbar-actions [data-action="open-create"]')
                    await page.wait_for_selector(".draft-session-stage", timeout=5000)
                    await page.wait_for_selector('#composer-form [data-combo="draft-engine"]', timeout=5000)
                    await inspect_common(page, "draft-open-create-1440x900")
                    await page.click('.session-item[data-action="select-session"]')
                    await page.wait_for_timeout(60)

                    await page.click('#desktop-left-rail [data-mobile-tab="me"]')
                    await page.wait_for_selector('.tg-settings-panel', timeout=5000)
                    await inspect_common(page, "tg-settings-me-1440x900")
                    await page.click('.tg-settings-panel [data-action="open-perms"]')
                    await page.wait_for_selector(".modal-card", timeout=5000)
                    await inspect_common(page, "modal-open-perms-1440x900")
                    await page.click('.modal-head [data-action="close-modals"]')
                    await page.wait_for_timeout(60)
                    await page.click('.tg-settings-panel [data-action="me-open-subview"][data-me-subview="policy"]')
                    await page.wait_for_selector('.tg-settings-panel [data-action="open-quota"]', timeout=5000)
                    await page.click('.tg-settings-panel [data-action="open-quota"]')
                    await page.wait_for_selector(".modal-card", timeout=5000)
                    await inspect_common(page, "modal-open-quota-1440x900")
                    await page.click('.modal-head [data-action="close-modals"]')
                    await page.wait_for_timeout(60)
                    await page.click('#desktop-left-rail [data-mobile-tab="messages"]')
                    await page.wait_for_timeout(60)

                    await page.set_viewport_size({"width": 375, "height": 812})
                    await page.goto(session_url, wait_until="networkidle")
                    await page.wait_for_selector('#detail-header-region [data-action="open-create"]', timeout=10000)
                    await page.click('#detail-header-region [data-action="open-create"]')
                    await page.wait_for_selector(".draft-session-stage", timeout=5000)
                    await inspect_common(page, "draft-open-create-375x812")
                    await page.click('#detail-header-region [data-action="back-list"]')
                    mob_list_state = await page.evaluate("""() => {
                        const brand = document.querySelector('.brand-title');
                        const drawer = document.getElementById('mobile-filter-drawer');
                        const visibleRttPills = Array.from(document.querySelectorAll('.link-rtt-pill, .net-alert-pill, .desktop-only-rtt')).filter(el => {
                            const st = getComputedStyle(el);
                            return st.display !== 'none' && el.getBoundingClientRect().width > 0;
                        }).length;
                        return {
                            brandClipped: brand ? brand.scrollWidth > brand.clientWidth + 1 : true,
                            drawerHidden: drawer ? getComputedStyle(drawer).display === 'none' : false,
                            visibleRttPills,
                        };
                    }""")
                    assert not mob_list_state["brandClipped"], f"375x812 brand-title clipped: {mob_list_state}"
                    assert mob_list_state["drawerHidden"], f"375x812 filter drawer should be collapsed by default: {mob_list_state}"
                    assert mob_list_state["visibleRttPills"] == 0, f"375x812 topbar must show zero permanent RTT/weak-net pills when online: {mob_list_state}"
                    assert not await page.locator('.topbar-actions [data-action="toggle-topbar-menu"]').is_visible(), "375x812 topbar must hide redundant ... menu (consolidated into Me tab)"
                    await page.click('#mobile-bottom-nav [data-mobile-tab="connect"]')
                    await page.wait_for_selector('[data-tab-panel="connect"]', timeout=3000)
                    assert not await page.locator('.mobile-quick-add-wrap').is_visible(), "375x812 Connect tab must hide quick-add + button in topbar"
                    await inspect_common(page, "connect-tab-375x812")
                    await page.click('#mobile-bottom-nav [data-mobile-tab="me"]')
                    await page.wait_for_selector('[data-tab-panel="me"]', timeout=3000)
                    assert not await page.locator('.mobile-quick-add-wrap').is_visible(), "375x812 Me tab must hide quick-add + button in topbar"
                    await inspect_common(page, "me-tab-375x812")
                    await page.click('[data-action="me-open-subview"][data-me-subview="general"]')
                    await page.wait_for_selector('[data-action="me-open-subview"][data-me-subview="network"]', timeout=3000)
                    await page.click('[data-action="me-open-subview"][data-me-subview="network"]')
                    await page.wait_for_selector('[data-net-card="me-network"]', timeout=3000)
                    await inspect_common(page, "me-network-card-375x812")
                    net_audit = await page.evaluate("""() => {
                        const card = document.querySelector('[data-net-card="me-network"]');
                        const probeBtn = card?.querySelector('[data-action="probe-link-rtt"]');
                        const routeEl = card?.querySelector('[data-net-diag="route"]');
                        return {
                            hasGoldProbe: Boolean(probeBtn && probeBtn.classList.contains('btn-gold')),
                            routeClipped: routeEl ? routeEl.scrollWidth > routeEl.clientWidth + 1 : true,
                            cardClipped: card ? card.scrollWidth > card.clientWidth + 1 : true,
                        };
                    }""")
                    assert not net_audit["hasGoldProbe"], f"375x812 probe button must not use bright gold primary class: {net_audit}"
                    assert not net_audit["routeClipped"] and not net_audit["cardClipped"], f"375x812 network card clipped: {net_audit}"
                    await page.click('[data-action="me-subview-back"]')
                    await page.wait_for_selector('[data-tab-panel="me"][data-me-subview="general"]', timeout=3000)
                    await page.click('[data-action="me-subview-back"]')
                    await page.wait_for_selector('[data-tab-panel="me"] [data-action="open-perms"]', timeout=3000)
                    await page.click('[data-tab-panel="me"] [data-action="open-perms"]')
                    await page.wait_for_selector(".modal-card", timeout=5000)
                    await inspect_common(page, "modal-open-perms-375x812")
                    await page.click('.modal-head [data-action="close-modals"]')
                    await page.wait_for_timeout(60)
                    await page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]')
                    await page.wait_for_selector('[data-tab-panel="me"] [data-action="open-quota"]', timeout=3000)
                    await page.click('[data-tab-panel="me"] [data-action="open-quota"]')
                    await page.wait_for_selector(".modal-card", timeout=5000)
                    await inspect_common(page, "modal-open-quota-375x812")
                    await page.click('.modal-head [data-action="close-modals"]')
                    await page.wait_for_timeout(60)
                    await page.click('#mobile-bottom-nav [data-mobile-tab="messages"]')
                    await page.wait_for_timeout(50)
                finally:
                    await ctx.close()

        # 4. Tablet / landscape-short / mobile viewports across 3 locales (parallelized by locale)
        async def task_responsive_locale(lang):
            async with sem:
                init_js = f"try{{localStorage.setItem('lmcp_ui_lang', '{lang}'); localStorage.setItem('lmcp_ui_right_open', '0');}}catch{{}}"
                ctx, page = await new_authed_ctx(768, 1024, init_js)
                try:
                    for vw, vh in ((768, 1024), (812, 375), (375, 812)):
                        await page.set_viewport_size({"width": vw, "height": vh})
                        await page.goto(session_url, wait_until="load")
                        await page.wait_for_selector("#detail-header-region", timeout=10000)
                        desk_leak = await page.evaluate("""() => {
                            const d = document.querySelector('.desktop-only-rtt');
                            return d ? (getComputedStyle(d).display !== 'none' || d.getBoundingClientRect().width > 0) : false;
                        }""")
                        assert not desk_leak, f"{lang} {vw}x{vh}: desktop-only-rtt must never leak below 960px"
                        await inspect_common(page, f"responsive-{lang}-{vw}x{vh}")
                finally:
                    await ctx.close()

        # 5. Left pane overflow menu (32px) pause-refresh toggle & hover-freeze DOM preservation
        async def task_left_pane_and_terminal():
            async with sem:
                init_js = "try{localStorage.setItem('lmcp_ui_lang', 'zh'); localStorage.setItem('lmcp_ui_right_open', '1');}catch{}"
                ctx, page = await new_authed_ctx(1440, 900, init_js)
                try:
                    await page.goto(session_url, wait_until="load")
                    await page.wait_for_selector('[data-action="toggle-session-pane-menu"]', timeout=10000)
                    more_box = await page.locator('[data-action="toggle-session-pane-menu"]').bounding_box()
                    assert more_box is not None and abs(more_box["width"] - 32) <= 1, f"session pane more btn width={more_box}"
                    await page.click('[data-action="toggle-session-pane-menu"]')
                    await page.wait_for_selector("#list-pause-btn", timeout=5000)
                    assert not await page.locator("#list-pause-btn").evaluate("el => el.classList.contains('is-active')")
                    await page.click("#list-pause-btn")
                    await page.wait_for_timeout(60)
                    assert await page.locator("#list-pause-btn").evaluate("el => el.classList.contains('is-active')")
                    await page.click("#list-pause-btn")
                    await page.wait_for_timeout(60)
                    assert not await page.locator("#list-pause-btn").evaluate("el => el.classList.contains('is-active')")
                    await page.click('[data-action="toggle-session-pane-menu"]')
                    await page.wait_for_timeout(50)

                    await page.evaluate("() => { const n = document.querySelector('#session-list-region > *'); if (n) n.dataset.keepAlive = '1'; }")
                    pane_box = await page.locator(".session-pane").bounding_box()
                    assert pane_box is not None
                    await page.mouse.move(pane_box["x"] + 80, pane_box["y"] + 200)
                    await page.wait_for_timeout(100)
                    kept = await page.evaluate("() => document.querySelector('#session-list-region > *')?.dataset?.keepAlive")
                    assert kept == "1", f"Left pane node should stay intact under hover freeze, got {kept}"
                    await page.mouse.move(800, 400)

                    # 6. Interactive Terminal Canvas refactor
                    await page.wait_for_selector('[data-action="open-right-launcher"]', timeout=10000)
                    await page.click('[data-action="open-right-launcher"]')
                    await page.wait_for_selector('[data-action="set-right-tab"][data-tab="shell"]', timeout=10000)
                    await page.click('[data-action="set-right-tab"][data-tab="shell"]')
                    await page.wait_for_selector('[data-action="shell-new"]', timeout=5000)
                    await page.click('[data-action="shell-new"]')
                    await page.wait_for_selector('#shell-output-view #shell-cmd-input', timeout=10000)

                    assert await page.locator('#shell-input-form').count() == 0, "Legacy bottom shell-input-form must be removed"
                    await inspect_common(page, "shell-desktop-1440x900")
                    qk_desktop_hidden = await page.evaluate("() => getComputedStyle(document.querySelector('#shell-quick-keys')).display === 'none'")
                    assert qk_desktop_hidden, "Quick-key bar should stay hidden on desktop fine-pointer viewport"

                    await page.click('#shell-output-view')
                    await page.keyboard.type('echo LMCP_CANVAS_E2E_77')
                    await page.keyboard.press('Enter')
                    await page.wait_for_function("() => (document.querySelector('#shell-output-stream')?.textContent || '').includes('LMCP_CANVAS_E2E_77')", timeout=10000)

                    await page.keyboard.press('ArrowUp')
                    await page.wait_for_timeout(60)
                    recalled = await page.evaluate("() => document.querySelector('#shell-cmd-input')?.value || ''")
                    assert 'LMCP_CANVAS_E2E_77' in recalled, f"ArrowUp history recall expected command, got {recalled!r}"
                    await page.keyboard.press('Escape')
                    await page.wait_for_timeout(50)
                    assert (await page.evaluate("() => document.querySelector('#shell-cmd-input')?.value || ''") == '')

                    await page.keyboard.type('gi')
                    await page.keyboard.press('Tab')
                    await page.wait_for_function("() => (document.querySelector('#shell-cmd-input')?.value || '').startsWith('git')", timeout=12000)
                    await page.keyboard.press('Escape')

                    await page.keyboard.press('Control+l')
                    await page.wait_for_function("() => (document.querySelector('#shell-output-stream')?.textContent || '').trim() === ''", timeout=5000)

                    for vw, vh in ((375, 812), (812, 375)):
                        await page.set_viewport_size({"width": vw, "height": vh})
                        await page.wait_for_timeout(100)
                        await inspect_common(page, f"shell-mobile-{vw}x{vh}")
                        qk_info = await page.evaluate("""() => {
                            const bar = document.querySelector('#shell-quick-keys');
                            if (!bar) return null;
                            const st = getComputedStyle(bar);
                            const btns = Array.from(bar.querySelectorAll('.shell-quick-key')).map(b => {
                                const r = b.getBoundingClientRect();
                                return { text: b.textContent.trim(), h: r.height, fs: parseFloat(getComputedStyle(b).fontSize) };
                            });
                            return { display: st.display, btns };
                        }""")
                        assert qk_info and qk_info["display"] != "none", f"{vw}x{vh}: quick-keys should be visible"
                        assert len(qk_info["btns"]) >= 7, f"{vw}x{vh}: expected quick keys, got {qk_info['btns']}"
                        for b in qk_info["btns"]:
                            assert b["h"] >= 31.5, f"{vw}x{vh} quick-key {b['text']} height={b['h']} < 32"
                            assert b["fs"] >= 12.9, f"{vw}x{vh} quick-key {b['text']} font={b['fs']} < 13"
                        await page.click('.shell-quick-key[data-key="up"]')
                        await page.wait_for_timeout(50)
                        assert 'LMCP_CANVAS_E2E_77' in (await page.evaluate("() => document.querySelector('#shell-cmd-input')?.value || ''"))

                    await page.click('[data-action="shell-close"]')
                    await page.wait_for_timeout(120)
                finally:
                    await ctx.close()

        tasks = [
            task_auth_and_portal(),
            *(task_desktop_locale(l) for l in ("zh", "en", "ja")),
            task_modals_and_net(),
            *(task_responsive_locale(l) for l in ("zh", "en", "ja")),
            task_left_pane_and_terminal(),
        ]
        await asyncio.gather(*tasks)
        assert len(errors) == 0, f"Browser console/page errors: {errors}"
        await browser.close()
        print("PLAYWRIGHT_LAYOUT_GATE_OK")

asyncio.run(run_all())
`;

  const pyFile = path.join(tmpRoot, "layout_gate.py");
  writeFileSync(pyFile, pyScript, "utf8");
  const pyRes = await runPythonAsync(pyBin, [pyFile, origin, sessionUrl, cookiePair], 90000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "Playwright Chromium/Edge/Chrome browser binary is unavailable in this environment");
    return;
  }
  assert.equal(pyRes.status, 0, `Playwright layout gate failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.ok(String(pyRes.stdout || "").includes("PLAYWRIGHT_LAYOUT_GATE_OK"));
});

