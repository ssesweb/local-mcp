import { skipOrFailPlaywright } from "./tests/helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("Running send mode (steer vs queue) and queue-banner Steer Now UI pass Playwright E2E and narrow-screen layout gate", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-ui-steer-gate-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "ffff1111-2222-4333-8444-aaaaaaaaaaaa";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Run long build" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "RUNNING",
        content: "Executing read_file...",
        tool_calls: [{ id: "tc_run_1", name: "read_file", status: "RUNNING", args: { Path: "README.md" } }],
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  const secret = "steer-gate-secret-2026";
  const steeredPrompts = [];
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
      MCP_SERVER_NAME: "SteerGateHost",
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
          probe: () => ({
            engine: "antigravity",
            installed: true,
            available: true,
            running: true,
            supportsPush: true,
            foregroundPush: true,
            queueSupported: true,
            steerSupported: true,
            transport: "agentapi",
          }),
          getLiveInteraction: async () => ({
            sessionId: agSid,
            trajectoryId: "traj-steer-gate",
            runStatus: "CASCADE_RUN_STATUS_RUNNING",
            running: true,
            waiting: false,
            stepIndex: -1,
            pendingPermission: null,
            pendingQuestion: null,
          }),
          getSessionStatus: async () => ({ status: "busy", busy: true, waiting: false }),
          steer: async ({ message }) => {
            steeredPrompts.push(message);
            if (message === "Background live steer") {
              appendFileSync(path.join(agLogs, "transcript.jsonl"), JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: message }) + "\n", "utf8");
            }
            return { delivered: true, steered: true, steerStrategy: "agentapi_inject", transport: "agentapi" };
          },
          pushMessage: async ({ message }) => ({ delivered: true, transport: "agentapi", message }),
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
  assert.ok(cookiePair.includes("="));

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
session_url = sys.argv[2]
cookie_pair = sys.argv[3]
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

    def inspect_layout(page, label):
        res = page.evaluate("""() => {
            const overflow = document.documentElement.scrollWidth - window.innerWidth;
            const smallFonts = [];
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
            }
            return { overflow, smallFonts };
        }""")
        assert res["overflow"] <= 1, f"{label}: overflow={res['overflow']}"
        assert len(res["smallFonts"]) == 0, f"{label}: sub-13px fonts={res['smallFonts'][:5]}"

    ctx = browser.new_context(viewport={"width": 390, "height": 844})
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    ctx.add_init_script("try{localStorage.setItem('lmcp_ui_lang', 'zh');}catch{}")
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)

    page.goto(session_url, wait_until="networkidle")
    page.wait_for_selector('#composer-input', timeout=10000)

    # 1. Default mode is steer -> live placeholder + mode hint + live send WITHOUT queue banner
    ph1 = page.get_attribute('#composer-input', 'placeholder') or ''
    assert '实时追加引导' in ph1, f"Expected steer placeholder, got {ph1!r}"
    page.fill('#composer-input', 'Live steer check')
    hint1 = page.locator('.composer-mode-hint').inner_text()
    assert '实时追加引导' in hint1, f"Expected steer mode hint, got {hint1!r}"
    page.click('.composer-send-btn')
    page.wait_for_function("() => Array.from(document.querySelectorAll('#timeline-region .turn-user')).some(el => el.textContent.includes('Live steer check'))", timeout=5000)
    assert page.locator('.queue-banner').count() == 0, "Steer send must NOT fall into queue banner"

    # A running agent receives the steer while its HTTP acknowledgement is lost.
    # Simulate switching apps while offline, then reconcile on foreground resume.
    def send_with_lost_ack(route):
        route.fetch()
        route.fulfill(status=502, content_type="application/json", body='{"ok":false}')

    page.route("**/api/ui/sessions/send", send_with_lost_ack, times=1)
    page.fill('#composer-input', 'Background live steer')
    with page.expect_response(lambda response: '/api/ui/sessions/send' in response.url and response.status == 502, timeout=10000):
        page.click('.composer-send-btn')
        page.evaluate("""() => {
        Object.defineProperty(document, 'hidden', {configurable: true, value: true});
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new CustomEvent('localmcp:app-lifecycle', {detail: {foreground: false}}));
        }""")
    page.evaluate("""() => {
        Object.defineProperty(document, 'hidden', {configurable: true, value: false});
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new CustomEvent('localmcp:app-lifecycle', {detail: {foreground: true}}));
        window.dispatchEvent(new Event('focus'));
    }""")
    page.wait_for_function("() => Array.from(document.querySelectorAll('#timeline-region .turn-user')).some(el => el.textContent.includes('Background live steer'))", timeout=10000)
    page.wait_for_function("() => { const button = document.querySelector('.composer-send-btn'); return button && !button.disabled; }", timeout=10000)
    page.wait_for_function("() => document.getElementById('composer-input')?.value === ''", timeout=10000)
    assert errors == ["Failed to load resource: the server responded with a status of 502 (Bad Gateway)"], f"Unexpected browser errors during simulated lost ACK: {errors}"
    errors.clear()

    # 2. Switch runningSendMode to 'queue' via Mobile Settings -> Collab & Runtime (policy) subview
    page.click('#detail-header-region [data-action="back-list"]')
    page.wait_for_selector('#mobile-bottom-nav .mobile-bottom-tab[data-mobile-tab="me"]', timeout=5000)
    page.click('#mobile-bottom-nav .mobile-bottom-tab[data-mobile-tab="me"]')
    page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]', timeout=5000)
    me_root = page.evaluate("""() => ({
        hasProfileCard: Boolean(document.querySelector('[data-tab-panel="me"] .tg-me-profile')),
        hasRootSeg: Boolean(document.querySelector('[data-tab-panel="me"] .me-send-mode-seg')),
        text: document.querySelector('[data-tab-panel="me"]')?.textContent || '',
    })""")
    assert not me_root["hasProfileCard"], f"Mobile Settings root must omit redundant .tg-me-profile card: {me_root}"
    assert not me_root["hasRootSeg"], f"Runtime segmented controls belong in policy subview, not Settings root: {me_root}"
    for jargon in ("POLICY_ACK", "POLICY.md", "远程空闲关闭"):
        assert jargon not in me_root["text"], f"Cryptic jargon {jargon!r} leaked into Mobile Settings root: {me_root['text']}"
    page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]')
    page.wait_for_selector('.me-send-mode-seg [data-action="set-running-send-mode"][data-mode="queue"]', timeout=5000)
    for vw in (320, 390):
        page.set_viewport_size({"width": vw, "height": 844})
        page.wait_for_timeout(40)
        inspect_layout(page, f"me-tab-send-mode-{vw}")
        seg_geom = page.evaluate("""() => {
            const sendSeg = document.querySelector('.me-send-mode-seg');
            const idleSeg = document.querySelector('.me-idle-stop-seg');
            const sr = sendSeg?.getBoundingClientRect();
            const ir = idleSeg?.getBoundingClientRect();
            const sendBtns = Array.from(sendSeg?.querySelectorAll('.lang-seg-btn') || []).map(b => b.getBoundingClientRect().width);
            const idleBtns = Array.from(idleSeg?.querySelectorAll('.lang-seg-btn') || []).map(b => b.getBoundingClientRect().width);
            return {
                sendW: sr?.width || 0, sendH: sr?.height || 0,
                idleW: ir?.width || 0, idleH: ir?.height || 0,
                sendBtns, idleBtns,
            };
        }""")
        assert abs(seg_geom["sendW"] - seg_geom["idleW"]) <= 1.0, f"vw={vw}: segmented bars must have identical width: {seg_geom}"
        assert abs(seg_geom["sendH"] - 36) <= 1.0 and abs(seg_geom["idleH"] - 36) <= 1.0, f"vw={vw}: segmented bars must be 36px tall: {seg_geom}"
        assert len(seg_geom["sendBtns"]) == 2 and max(seg_geom["sendBtns"]) - min(seg_geom["sendBtns"]) <= 1.5, f"vw={vw}: 2-col cells unequal: {seg_geom}"
        assert len(seg_geom["idleBtns"]) == 4 and max(seg_geom["idleBtns"]) - min(seg_geom["idleBtns"]) <= 1.5, f"vw={vw}: 4-col cells unequal: {seg_geom}"
    page.click('.me-send-mode-seg [data-action="set-running-send-mode"][data-mode="queue"]')
    page.wait_for_timeout(120)

    # 3. Back to running Antigravity session: now placeholder shows queue, sending creates .queue-banner with BOTH Steer Now + Clear Queue
    page.set_viewport_size({"width": 390, "height": 844})
    page.goto(session_url, wait_until="networkidle")
    page.wait_for_selector('#composer-input', timeout=10000)
    ph2 = page.get_attribute('#composer-input', 'placeholder') or ''
    assert '自动发送' in ph2 or '排队' in ph2, f"Expected queue placeholder, got {ph2!r}"
    page.fill('#composer-input', 'Queued item to steer')
    page.click('.composer-send-btn')
    page.wait_for_selector('.queue-banner .queue-banner-steer', timeout=5000)
    assert page.locator('.queue-banner .queue-banner-clear').count() == 1

    # Check 3-locale narrow screen (320px, 390px) & desktop (1440px) layout on dual-button .queue-banner
    for lcode in ('zh', 'en', 'ja'):
        page.evaluate("(l) => localStorage.setItem('lmcp_ui_lang', l)", lcode)
        page.reload(wait_until="networkidle")
        page.wait_for_selector('.queue-banner .queue-banner-steer', timeout=10000)
        for vw, vh in ((320, 640), (390, 844), (1440, 900)):
            page.set_viewport_size({"width": vw, "height": vh})
            page.wait_for_timeout(40)
            inspect_layout(page, f"queue-banner-{lcode}-{vw}x{vh}")
            btns = page.evaluate("""() => {
                const grab = (sel) => {
                    const el = document.querySelector(sel);
                    if (!el) return null;
                    const r = el.getBoundingClientRect();
                    return { w: r.width, h: r.height, clipped: el.scrollWidth > el.clientWidth + 1 };
                };
                return {
                    steer: grab('.queue-banner .queue-banner-steer'),
                    clear: grab('.queue-banner .queue-banner-clear'),
                };
            }""")
            assert btns["steer"] and btns["clear"], f"{lcode} {vw}: missing queue banner buttons"
            assert not btns["steer"]["clipped"] and not btns["clear"]["clipped"], f"{lcode} {vw}: clipped {btns}"

    # 4. Click 'Steer Now' -> atomically pops queued item, steers live, removes .queue-banner
    page.click('.queue-banner .queue-banner-steer')
    page.wait_for_function("() => document.querySelectorAll('.queue-banner').length === 0", timeout=5000)
    page.wait_for_function("() => Array.from(document.querySelectorAll('#timeline-region .turn-user')).some(el => el.textContent.includes('Queued item to steer'))", timeout=5000)

    assert len(errors) == 0, f"Steer/queue gate browser errors: {errors}"
    browser.close()
    print("PLAYWRIGHT_STEER_QUEUE_GATE_OK")
`;

  const pyFile = path.join(tmpRoot, "layout_gate.py");
  writeFileSync(pyFile, pyScript, "utf8");
  const pyRes = await runPythonAsync(pyBin, [pyFile, origin, sessionUrl, cookiePair], 90000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "Playwright Chromium/Edge/Chrome browser binary is unavailable in this environment");
    return;
  }
  assert.equal(pyRes.status, 0, `Playwright steer/queue gate failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.ok(String(pyRes.stdout || "").includes("PLAYWRIGHT_STEER_QUEUE_GATE_OK"));
  assert.equal(steeredPrompts.filter((message) => message === "Background live steer").length, 1);
  assert.ok(steeredPrompts.includes("Live steer check"), `Expected live steer call, got ${JSON.stringify(steeredPrompts)}`);
  assert.ok(steeredPrompts.includes("Queued item to steer"), `Expected queue-to-steer call, got ${JSON.stringify(steeredPrompts)}`);
});

test("Codex background steer acknowledgement reconciliation", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-ui-steer-gate-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "019c9999-0000-7000-8000-000000000002";
  const agLogs = path.join(home, ".codex", "sessions", "2026", "12", "16");
  const cxLog = path.join(agLogs, `rollout-2026-12-16T12-00-00-${agSid}.jsonl`);
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(cxLog, [
    JSON.stringify({ type: "session_meta", payload: { id: agSid, cwd: repo, timestamp: new Date().toISOString() } }),
    JSON.stringify({ type: "response_item", timestamp: new Date().toISOString(), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run tests" }] } }),
    JSON.stringify({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "agent_reasoning", text: "Checking..." } }),
  ].join("\n") + "\n", "utf8");

  const secret = "steer-gate-secret-2026";
  const steeredPrompts = [];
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
      MCP_SERVER_NAME: "SteerGateHost",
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
        "codex",
        {
          probe: () => ({
            engine: "codex",
            installed: true,
            available: true,
            running: true,
            supportsPush: true,
            foregroundPush: true,
            queueSupported: true,
            steerSupported: true,
            transport: "codex_app_server",
          }),
          getSessionStatus: async () => ({ status: "busy", busy: true, waiting: false }),
          steer: async ({ message }) => {
            steeredPrompts.push(message);
            appendFileSync(cxLog, JSON.stringify({ type: "response_item", timestamp: new Date().toISOString(), payload: { type: "message", role: "user", content: [{ type: "input_text", text: message }] } }) + "\n", "utf8");
            return { delivered: true, steered: true, steerStrategy: "turn_steer", transport: "codex_app_server" };
          },
          pushMessage: async ({ message }) => ({ delivered: true, transport: "agentapi", message }),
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
  const sessionUrl = `${origin}/remote/chat/${encodeURIComponent(config.state.deviceId)}/codex/session/${agSid}`;

  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];
  assert.ok(cookiePair.includes("="));

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
session_url = sys.argv[2]
cookie_pair = sys.argv[3]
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

    def inspect_layout(page, label):
        res = page.evaluate("""() => {
            const overflow = document.documentElement.scrollWidth - window.innerWidth;
            const smallFonts = [];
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
            }
            return { overflow, smallFonts };
        }""")
        assert res["overflow"] <= 1, f"{label}: overflow={res['overflow']}"
        assert len(res["smallFonts"]) == 0, f"{label}: sub-13px fonts={res['smallFonts'][:5]}"

    ctx = browser.new_context(viewport={"width": 390, "height": 844})
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    ctx.add_init_script("try{localStorage.setItem('lmcp_ui_lang', 'zh');}catch{}")
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)

    page.goto(session_url, wait_until="networkidle")
    page.wait_for_selector('#composer-input', timeout=10000)

    # 1. Default mode is steer -> live placeholder + mode hint + live send WITHOUT queue banner
    ph1 = page.get_attribute('#composer-input', 'placeholder') or ''
    assert '实时追加引导' in ph1, f"Expected steer placeholder, got {ph1!r}"
    page.fill('#composer-input', 'Live steer check')
    hint1 = page.locator('.composer-mode-hint').inner_text()
    assert '实时追加引导' in hint1, f"Expected steer mode hint, got {hint1!r}"
    page.click('.composer-send-btn')
    page.wait_for_function("() => Array.from(document.querySelectorAll('#timeline-region .turn-user')).some(el => el.textContent.includes('Live steer check'))", timeout=5000)
    assert page.locator('.queue-banner').count() == 0, "Steer send must NOT fall into queue banner"

    # A running agent receives the steer while its HTTP acknowledgement is lost.
    # Simulate switching apps while offline, then reconcile on foreground resume.
    def send_with_lost_ack(route):
        route.fetch()
        route.fulfill(status=502, content_type="application/json", body='{"ok":false}')

    page.route("**/api/ui/sessions/send", send_with_lost_ack, times=1)
    page.fill('#composer-input', 'Background live steer')
    with page.expect_response(lambda response: '/api/ui/sessions/send' in response.url and response.status == 502, timeout=10000):
        page.click('.composer-send-btn')
        page.evaluate("""() => {
        Object.defineProperty(document, 'hidden', {configurable: true, value: true});
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new CustomEvent('localmcp:app-lifecycle', {detail: {foreground: false}}));
        }""")
    page.evaluate("""() => {
        Object.defineProperty(document, 'hidden', {configurable: true, value: false});
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new CustomEvent('localmcp:app-lifecycle', {detail: {foreground: true}}));
        window.dispatchEvent(new Event('focus'));
    }""")
    page.wait_for_function("() => Array.from(document.querySelectorAll('#timeline-region .turn-user')).some(el => el.textContent.includes('Background live steer'))", timeout=10000)
    page.wait_for_function("() => { const button = document.querySelector('.composer-send-btn'); return button && !button.disabled; }", timeout=10000)
    page.wait_for_function("() => document.getElementById('composer-input')?.value === ''", timeout=10000)
    assert errors == ["Failed to load resource: the server responded with a status of 502 (Bad Gateway)"], f"Unexpected browser errors during simulated lost ACK: {errors}"
    errors.clear()

    assert len(errors) == 0, f"Steer/queue gate browser errors: {errors}"
    browser.close()
    print("PLAYWRIGHT_STEER_QUEUE_GATE_OK")
`;

  const pyFile = path.join(tmpRoot, "layout_gate.py");
  writeFileSync(pyFile, pyScript, "utf8");
  const pyRes = await runPythonAsync(pyBin, [pyFile, origin, sessionUrl, cookiePair], 90000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "Playwright Chromium/Edge/Chrome browser binary is unavailable in this environment");
    return;
  }
  assert.equal(pyRes.status, 0, `Playwright steer/queue gate failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.ok(String(pyRes.stdout || "").includes("PLAYWRIGHT_STEER_QUEUE_GATE_OK"));
  assert.equal(steeredPrompts.filter((message) => message === "Background live steer").length, 1);
  assert.ok(steeredPrompts.includes("Live steer check"), `Expected live steer call, got ${JSON.stringify(steeredPrompts)}`);
});
