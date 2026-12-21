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

test("Desktop Playwright trilingual (zh/en/ja) tunnel shelf pagination, aligned disabled pager rail, and untruncated CF domain", async (t) => {
  const distDir = path.join(root, "desktop", "renderer-dist");
  if (!existsSync(path.join(distDir, "index.html"))) {
    skipOrFailPlaywright(t, "desktop/renderer-dist is not built");
    return;
  }
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  let pyBin = "";
  for (const bin of candidates) {
    const args = bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
    const probe = spawnSync(bin, args, { encoding: "utf8", windowsHide: true, timeout: 15000 });
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) {
      pyBin = bin;
      break;
    }
  }
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const mimeMap = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".woff2": "font/woff2",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".png": "image/png",
  };
  const srv = createHttpServer(async (req, res) => {
    try {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/favicon.ico") {
        res.writeHead(204).end();
        return;
      }
      const rel = u.pathname === "/" ? "index.html" : u.pathname.replace(/^\/+/, "");
      const full = path.resolve(distDir, rel);
      if (!full.startsWith(distDir) || !existsSync(full)) {
        res.writeHead(404).end("Not Found");
        return;
      }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, { "content-type": mimeMap[ext] || "application/octet-stream" });
      res.end(await readFile(full));
    } catch (err) {
      res.writeHead(500).end(String(err?.message || err));
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  });
  const origin = `http://127.0.0.1:${srv.address().port}`;

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]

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

    for lang_code, sys_locale in (("zh", "zh-CN"), ("en", "en-US"), ("ja", "ja-JP")):
        ctx = browser.new_context(viewport={"width": 1060, "height": 740})
        init_js = f"""
        (() => {{
            const listeners = new Set();
            const toastListeners = new Set();
            let mockState = {{
                phase: "standby",
                appVersion: "0.2.9",
                systemLocale: "{sys_locale}",
                platform: "win32",
                arch: "x64",
                isPackaged: true,
                onboardingDismissed: true,
                tunnelConflict: null,
                permissions: {{
                    ALLOW_READ: true,
                    ALLOW_WRITES: false,
                    ALLOW_SHELL: false,
                    ALLOW_SCREENSHOT: false,
                    ALLOW_GUI: false,
                    ALLOW_APPLESCRIPT: false,
                    ALLOW_OPEN: true,
                    ALLOW_AGENTS: true,
                }},
                allowedRoots: ["C:/repo"],
                detectedDrives: ["C:/"],
                updateState: "idle",
                updateInfo: {{}},
                settings: {{
                    connectionMode: "tunnel",
                    tunnelProvider: "cloudflare_auth",
                    language: "{lang_code}",
                    theme: "light",
                    deviceName: "DEV-HOST",
                    deviceId: "win_bench01",
                    cfAuthAuthorized: true,
                    cfAuthHostname: "mcp-4060-29bh.localmcp.net",
                    cfAuthZoneName: "localmcp.net",
                    defaultCfAuthPrefix: "mcp-4060-29bh",
                    onboardingDismissed: true,
                    allowReads: true,
                    allowWrites: false,
                    allowShell: false,
                    allowGui: false,
                    allowAgents: true,
                    allowedRoots: ["C:/repo"],
                    skillsDirectories: [],
                    skillExposure: {{ enabled: true, mode: "all" }},
                }},
                tsFunnelStatus: {{ installed: true, ready: true, loggedIn: true }},
                tailscaleStatus: {{ installed: true, ready: true, loggedIn: true }},
            }};
            window.__emitMockToast = (message, isError = false, durationMs = 0) => {{
                for (const cb of toastListeners) cb({{ message, isError, durationMs }});
            }};
            window.mcpDesktop = {{
                platform: "win32",
                arch: "x64",
                invoke: async (action, payload) => {{
                    if (action === "getState") return JSON.parse(JSON.stringify(mockState));
                    if (action === "updateSetting" || action === "updateDesktopSettings") {{
                        mockState = {{ ...mockState, settings: {{ ...mockState.settings, ...(payload || {{}}) }} }};
                        for (const cb of listeners) cb(JSON.parse(JSON.stringify(mockState)));
                        return JSON.parse(JSON.stringify(mockState));
                    }}
                    if (action === "getGuide") return {{ content: "", preview: {{ instructions: "", length: 0 }} }};
                    if (action === "getSkills" || action === "getAgentSkills") return {{ directories: [], skills: [] }};
                    if (action === "getAgents") return {{ engines: [], available: 0 }};
                    if (action === "getAgentQuota") return {{ engines: [] }};
                    if (action === "getLogs") return {{ records: [], totalCount: 0 }};
                    if (action === "getTailscaleFunnelStatus") return mockState.tsFunnelStatus;
                    return {{ ok: true }};
                }},
                getTailscaleFunnelStatus: async () => mockState.tsFunnelStatus,
                onState: (cb) => {{ listeners.add(cb); return () => listeners.delete(cb); }},
                onToast: (cb) => {{ toastListeners.add(cb); return () => toastListeners.delete(cb); }},
                onAuditEvent: () => () => {{}},
                onLogLine: () => () => {{}},
                onUsage: () => () => {{}},
                onWindowActivity: () => () => {{}},
            }};
        }})();
        """
        ctx.add_init_script(init_js)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("response", lambda r: errors.append(f"HTTP {r.status} {r.url}") if r.status >= 400 else None)

        page.goto(origin + "/", wait_until="networkidle")
        page.wait_for_selector('[data-cf-prefix-row="true"]', timeout=10000)

        # 1. Verify CF fixed domain prefix row: h-8 (32px), full mcp-4060-29bh & .localmcp.net without clipping, 32x32 buttons
        cf_info = page.evaluate("""() => {
            const row = document.querySelector('[data-cf-prefix-row="true"]');
            const box = document.querySelector('[data-cf-domain-box="true"]');
            const inp = box.querySelector('input');
            const zone = box.querySelector('span');
            const randBtn = document.querySelector('[data-cf-random-btn="true"]');
            const swBtn = document.querySelector('[data-cf-switch-btn="true"]');
            const rr = row.getBoundingClientRect();
            const rb = randBtn.getBoundingClientRect();
            const sb = swBtn.getBoundingClientRect();
            return {
                rowH: rr.height,
                boxTitle: box.getAttribute('title'),
                inpVal: inp.value,
                inpClipped: inp.scrollWidth > inp.clientWidth + 1,
                zoneText: zone.textContent.trim(),
                zoneClipped: zone.scrollWidth > zone.clientWidth + 1,
                randW: rb.width,
                randH: rb.height,
                swW: sb.width,
                swH: sb.height,
            };
        }""")
        assert abs(cf_info["rowH"] - 32) <= 1, f"{lang_code}: CF row height != 32px: {cf_info}"
        assert cf_info["inpVal"] == "mcp-4060-29bh" and not cf_info["inpClipped"], f"{lang_code}: CF prefix clipped: {cf_info}"
        assert cf_info["zoneText"] == ".localmcp.net" and not cf_info["zoneClipped"], f"{lang_code}: CF zone clipped: {cf_info}"
        assert abs(cf_info["randW"] - 32) <= 1 and abs(cf_info["randH"] - 32) <= 1, f"{lang_code}: Random btn not 32x32: {cf_info}"
        assert abs(cf_info["swW"] - 32) <= 1 and abs(cf_info["swH"] - 32) <= 1, f"{lang_code}: Switch btn not 32x32: {cf_info}"
        assert "mcp-4060-29bh.localmcp.net" in (cf_info["boxTitle"] or ""), f"{lang_code}: Missing full title: {cf_info}"

        # 2. Open dual-row tunnel shelf popover and wait for Radix zoom-in-95 enter animation to settle
        page.click('[data-tunnel-provider-trigger="true"]')
        page.wait_for_selector('[data-tunnel-shelf="temp"]', timeout=5000)
        try:
            page.wait_for_function("""() => {
                const tempShelf = document.querySelector('[data-tunnel-shelf="temp"]');
                const pop = tempShelf && (tempShelf.closest('[role="dialog"]') || tempShelf.parentElement);
                if (!pop) return false;
                const tr = getComputedStyle(pop).transform;
                const w = pop.getBoundingClientRect().width;
                return (tr === 'none' || Math.abs(w - 544) <= 1);
            }""", timeout=2000)
        except Exception:
            page.wait_for_timeout(200)

        p1 = page.evaluate("""() => {
            const tempShelf = document.querySelector('[data-tunnel-shelf="temp"]');
            const fixedShelf = document.querySelector('[data-tunnel-shelf="fixed"]');
            const pop = tempShelf.closest('[role="dialog"]') || tempShelf.parentElement;
            const popRect = pop.getBoundingClientRect();
            const tempCards = Array.from(tempShelf.querySelectorAll('[data-shelf-card]')).map(el => el.dataset.shelfCard);
            const fixedCards = Array.from(fixedShelf.querySelectorAll('[data-shelf-card]')).map(el => el.dataset.shelfCard);
            const clippedTexts = [];
            for (const el of pop.querySelectorAll('[data-shelf-card] span.truncate')) {
                if (el.scrollWidth > el.clientWidth + 1) {
                    clippedTexts.push(el.textContent.trim());
                }
            }
            const tempRects = Array.from(tempShelf.querySelectorAll('[data-shelf-card]')).map(el => el.getBoundingClientRect());
            const fixedRects = Array.from(fixedShelf.querySelectorAll('[data-shelf-card]')).map(el => el.getBoundingClientRect());
            const fixedPager = document.querySelector('[data-shelf-pager="fixed"]');
            const fixedPagerRect = fixedPager ? fixedPager.getBoundingClientRect() : null;
            const colAligned = tempRects.length === 3 && fixedRects.length === 3 && tempRects.every((r, i) => (
                Math.abs(r.left - fixedRects[i].left) <= 1 && Math.abs(r.right - fixedRects[i].right) <= 1
            ));
            return {
                popW: popRect.width,
                tempPageText: document.querySelector('[data-shelf-page-indicator="temp"]')?.textContent?.trim(),
                tempCards,
                tempEmpty: tempShelf.querySelectorAll('[data-shelf-empty]').length,
                fixedCards,
                fixedPagerCount: document.querySelectorAll('[data-shelf-pager="fixed"]').length,
                fixedPagerDisabled: Boolean(fixedPager?.disabled),
                fixedPagerCursor: fixedPager ? getComputedStyle(fixedPager).cursor : "",
                fixedPagerW: fixedPagerRect ? fixedPagerRect.width : 0,
                colAligned,
                clippedTexts,
            };
        }""")
        assert abs(p1["popW"] - 544) <= 1, f"{lang_code}: Popover width != 544px: {p1}"
        assert p1["tempPageText"] == "1/2", f"{lang_code}: Expected 1/2 page indicator: {p1}"
        assert p1["tempCards"] == ["auto", "cloudflare_quick", "tunnl_gg"], f"{lang_code}: Temp page 1 cards mismatch: {p1}"
        assert p1["tempEmpty"] == 0, f"{lang_code}: Page 1 should have 0 empty slots: {p1}"
        assert p1["fixedCards"] == ["cloudflare_auth", "tailscale_funnel", "frp_custom"], f"{lang_code}: Fixed cards mismatch: {p1}"
        assert p1["fixedPagerCount"] == 1 and p1["fixedPagerDisabled"], f"{lang_code}: Fixed row must render disabled pager rail for column alignment: {p1}"
        assert p1["fixedPagerCursor"] == "not-allowed", f"{lang_code}: Fixed pager cursor should be not-allowed: {p1}"
        assert abs(p1["fixedPagerW"] - 32) <= 1, f"{lang_code}: Fixed pager width != 32px: {p1}"
        assert p1["colAligned"], f"{lang_code}: Temp and fixed 3-card columns must align: {p1}"
        assert len(p1["clippedTexts"]) == 0, f"{lang_code}: Truncated card text in 3-col shelf: {p1['clippedTexts']}"

        # 3. Click page next -> page 2/2 shows ONLY localhost_run + 2 empty grid slots (no repeated cards!)
        page.click('[data-shelf-pager="temp"]')
        page.wait_for_timeout(80)
        p2 = page.evaluate("""() => {
            const tempShelf = document.querySelector('[data-tunnel-shelf="temp"]');
            return {
                tempPageText: document.querySelector('[data-shelf-page-indicator="temp"]')?.textContent?.trim(),
                tempCards: Array.from(tempShelf.querySelectorAll('[data-shelf-card]')).map(el => el.dataset.shelfCard),
                tempEmpty: tempShelf.querySelectorAll('[data-shelf-empty]').length,
                clippedTexts: Array.from(tempShelf.querySelectorAll('[data-shelf-card] span.truncate')).filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent.trim()),
            };
        }""")
        assert p2["tempPageText"] == "2/2", f"{lang_code}: Expected 2/2 page indicator: {p2}"
        assert p2["tempCards"] == ["localhost_run"], f"{lang_code}: Temp page 2 must only show localhost_run: {p2}"
        assert p2["tempEmpty"] == 2, f"{lang_code}: Temp page 2 must show 2 empty placeholder slots: {p2}"
        assert len(p2["clippedTexts"]) == 0, f"{lang_code}: Clipped card text on page 2: {p2}"

        # 4. Select localhost_run, reopen popover -> auto-positions directly on page 2/2
        page.click('[data-shelf-card="localhost_run"]')
        page.wait_for_timeout(80)
        page.click('[data-tunnel-provider-trigger="true"]')
        page.wait_for_selector('[data-shelf-page-indicator="temp"]', timeout=5000)
        reopen_ind = page.text_content('[data-shelf-page-indicator="temp"]').strip()
        assert reopen_ind == "2/2", f"{lang_code}: Reopening popover with localhost_run selected should land on 2/2, got {reopen_ind}"
        page.keyboard.press("Escape")
        page.wait_for_timeout(60)

        # 5. Verify top-center floating Toast stack (max 3 items, top-[44px], left 2.5px semantic bar, click-to-dismiss)
        page.evaluate("""() => {
            window.__emitMockToast('Info notice 1', false, 6000);
            window.__emitMockToast('Info notice 2', false, 6000);
            window.__emitMockToast('Info notice 3', false, 6000);
            window.__emitMockToast('Conflict downgrade warning', true, 6000);
        }""")
        page.wait_for_selector('[data-toast-item="true"]', timeout=3000)
        toast_info = page.evaluate("""() => {
            const stack = document.querySelector('[data-toast-stack="true"]');
            const items = Array.from(document.querySelectorAll('[data-toast-item="true"]'));
            const sr = stack.getBoundingClientRect();
            const last = items[items.length - 1];
            const st = getComputedStyle(last);
            return {
                count: items.length,
                texts: items.map(el => el.textContent.trim()),
                stackTop: sr.top,
                stackCenterX: (sr.left + sr.right) / 2,
                lastBg: st.backgroundColor,
                lastLeftBorderW: parseFloat(st.borderLeftWidth),
                lastLeftBorderColor: st.borderLeftColor,
                lastRadius: parseFloat(st.borderTopLeftRadius),
                lastFont: parseFloat(st.fontSize),
            };
        }""")
        assert toast_info["count"] == 3, f"{lang_code}: Toast queue must cap at 3: {toast_info}"
        assert "Info notice 1" not in toast_info["texts"], f"{lang_code}: Oldest toast should be evicted: {toast_info}"
        assert abs(toast_info["stackTop"] - 44) <= 2, f"{lang_code}: Toast stack top != 44px: {toast_info}"
        assert abs(toast_info["stackCenterX"] - 530) <= 3, f"{lang_code}: Toast stack not horizontally centered: {toast_info}"
        assert toast_info["lastBg"] != "rgb(229, 83, 83)", f"{lang_code}: Error toast must not use solid red bg: {toast_info}"
        assert toast_info["lastLeftBorderW"] >= 2.0 and "229, 83, 83" in toast_info["lastLeftBorderColor"], f"{lang_code}: Missing 2.5px semantic red border: {toast_info}"
        assert toast_info["lastRadius"] <= 3.1 and toast_info["lastFont"] >= 12.9, f"{lang_code}: Toast design tokens failed: {toast_info}"

        page.locator('[data-toast-item="true"]').last.click()
        page.wait_for_timeout(240)
        remaining_toasts = page.locator('[data-toast-item="true"]').count()
        assert remaining_toasts == 2, f"{lang_code}: Expected 2 toasts after dismiss click, got {remaining_toasts}"

        assert not errors, f"{lang_code}: Page errors detected: {errors}"
        ctx.close()
    print("DESKTOP_SHELF_3LOCALE_OK")
    browser.close()
`;

  const pyArgs = pyBin === "py" ? ["-3", "-c", pyScript, origin] : ["-c", pyScript, origin];
  const pyOut = await new Promise((resolve) => {
    const child = spawn(pyBin, pyArgs, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 90000);
    child.stdout?.on("data", (d) => out.push(d));
    child.stderr?.on("data", (d) => err.push(d));
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ status: Number(code ?? 1), stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
  assert.equal(pyOut.status, 0, `Desktop Playwright failed:\nSTDOUT:\n${pyOut.stdout}\nSTDERR:\n${pyOut.stderr}`);
  if (pyOut.stdout.includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "No Chromium/Edge/Chrome binary available for Playwright");
    return;
  }
  assert.match(pyOut.stdout, /DESKTOP_SHELF_3LOCALE_OK/);
});
