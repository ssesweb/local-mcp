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

test("Desktop UI zero-layout-shift gate across nav rail, 01 Connect modes, shelf pagination, 06 Skills scopes, 08 Logs toolbar, and modals", async (t) => {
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
  const baseUrl = `http://127.0.0.1:${srv.address().port}/`;

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

base_url = sys.argv[1]

def assert_box_same(a, b, label, keys=("width", "height", "x", "y"), tol=1.0):
    assert a is not None and b is not None, f"{label}: missing bounding box a={a}, b={b}"
    for k in keys:
        diff = abs(float(a[k]) - float(b[k]))
        assert diff <= tol, f"{label}: {k} shifted {a[k]:.2f} -> {b[k]:.2f} (diff={diff:.2f} > {tol})"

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

    ctx = browser.new_context(viewport={"width": 1060, "height": 740})
    init_js = """
    (() => {
        const listeners = new Set();
        const toastListeners = new Set();
        const peerListeners = new Set();
        let mockState = {
            phase: "standby",
            appVersion: "0.2.10",
            systemLocale: "zh-CN",
            platform: "win32",
            arch: "x64",
            isPackaged: true,
            onboardingDismissed: true,
            tunnelConflict: null,
            hasConnectorUrl: true,
            connectorUrl: "https://layout-stable.trycloudflare.com/remote/chat",
            uiKey: "layout-test-secret",
            activeProvider: "cloudflare_quick",
            effectiveLocalMode: false,
            permissions: {
                ALLOW_READ: true,
                ALLOW_WRITES: false,
                ALLOW_SHELL: false,
                ALLOW_SCREENSHOT: false,
                ALLOW_GUI: false,
                ALLOW_APPLESCRIPT: false,
                ALLOW_OPEN: true,
                ALLOW_AGENTS: true,
            },
            allowedRoots: ["C:/repo"],
            detectedDrives: ["C:/"],
            updateState: "idle",
            updateInfo: {
                checking: false,
                hasUpdate: false,
                latestVersion: "0.2.10",
            },
            settings: {
                language: "zh",
                theme: "dark",
                deviceName: "DEV-HOST",
                deviceId: "win_bench01",
                connectionMode: "tunnel",
                tunnelProvider: "auto",
                rotateKeyEachSession: false,
                onboardingDismissed: true,
                copySecurityAcked: true,
                allowPublicShare: true,
                allowReads: true,
                updatePolicy: "auto_hot_notify_restart",
                cfAuthAuthorized: false,
                cfAuthZoneName: "example.com",
                defaultCfAuthPrefix: "mcp-device",
                allowWrites: false,
                allowShell: false,
                allowGui: false,
                allowAgents: true,
                allowedRoots: ["C:/repo"],
                skillsDirectories: [],
                skillExposure: { enabled: true, mode: "all" },
            },
            tsFunnelStatus: { installed: true, ready: true, loggedIn: true },
            tailscaleStatus: { installed: true, ready: true, loggedIn: true },
        };
        let mockPeersState = {
            ok: true,
            self: {
                deviceId: "win_office",
                displayName: "Office-Win",
                platform: "win32",
                isTemporaryTunnel: true,
                tunnelKind: "temporary",
                endpoints: { lanAddresses: ["192.168.18.6:24892"] },
            },
            isTemporaryTunnel: true,
            tunnelKind: "temporary",
            peers: [
                {
                    deviceId: "mac_1",
                    alias: "Home-Mac",
                    platform: "darwin",
                    arch: "arm64",
                    osLabel: "macOS (arm64)",
                    version: "0.2.10",
                    permission: "full",
                    online: true,
                    status: "online",
                    transportMode: "direct",
                    tier: "lan",
                    directLan: true,
                    rttMs: 12,
                    jitterMs: 2,
                    lossPct: 0,
                    uptimeSec: 3600,
                },
                {
                    deviceId: "lin_2",
                    alias: "Lab-Linux",
                    platform: "linux",
                    arch: "x64",
                    osLabel: "Linux (x64)",
                    version: "0.2.10",
                    permission: "readonly",
                    online: true,
                    status: "online",
                    transportMode: "relay",
                    tier: "relay",
                    rttMs: 44,
                    jitterMs: 5,
                    lossPct: 0,
                    uptimeSec: 1200,
                },
            ],
            discovery: { active: false, nearby: [], pendingRequests: [] },
        };
        const mockSkills = [
            { name: "alpha-skill", scope: "codex", path: "C:/repo/.codex/skills/alpha-skill/SKILL.md", enabled: true },
            { name: "gamma-skill", scope: "codex", path: "C:/repo/.codex/skills/gamma-skill/SKILL.md", enabled: true },
            { name: "beta-skill", scope: "claude", path: "C:/repo/.claude/skills/beta-skill/SKILL.md", enabled: true },
        ];
        const mockLibrary = {
            ok: true,
            activeDirectory: { id: "codex", label: "Codex", path: "C:/repo/.codex/skills" },
            directories: [
                { id: "codex", label: "Codex", path: "C:/repo/.codex/skills", skills: mockSkills.slice(0, 2) },
                { id: "claude", label: "Claude", path: "C:/repo/.claude/skills", skills: mockSkills.slice(2) },
            ],
            catalogRows: [
                { id: "codex", engine: "codex", label: "Codex", status: "primary", isPrimary: true, installedProgram: true, running: true, skillCount: 2, dirSkills: mockSkills.slice(0, 2) },
                { id: "claude", engine: "claude", label: "Claude", status: "ready", isPrimary: false, installedProgram: true, running: false, skillCount: 1, dirSkills: mockSkills.slice(2) },
            ],
            skills: mockSkills,
            skillPacks: [],
        };
        let mockPolicy = { policyMd: "# Policy - Always lock outer bounds", defaultRestrictedSandbox: false };
        window.__setMockState = (patch) => {
            const p = patch || {};
            mockState = {
                ...mockState,
                ...p,
                settings: { ...mockState.settings, ...(p.settings || {}) },
                updateInfo: { ...mockState.updateInfo, ...(p.updateInfo || {}) },
            };
            for (const cb of listeners) cb(JSON.parse(JSON.stringify(mockState)));
        };
        window.mcpDesktop = {
            platform: "win32",
            arch: "x64",
            invoke: async (action, payload = {}) => {
                if (action === "getState") return JSON.parse(JSON.stringify(mockState));
                if (action === "updateSetting" || action === "updateDesktopSettings") {
                    window.__setMockState({ settings: payload || {} });
                    return JSON.parse(JSON.stringify(mockState));
                }
                if (action === "getGuide") return { content: "# Guide - 1. Stay aligned", preview: { instructions: "Stay aligned", length: 12 } };
                if (action === "discoverLocalTools") return JSON.parse(JSON.stringify(mockLibrary));
                if (action === "getAgentQuotas") return { ok: true, engines: [{ engine: "codex", displayName: "Codex", status: "ok", tiers: [{ label: "5h", remainingPct: 82, resetAt: Date.now() + 3600000 }] }] };
                if (action === "getPeersState") return JSON.parse(JSON.stringify(mockPeersState));
                if (action === "pingPeer") return { ok: true, rttMs: 11 };
                if (action === "leasePeerDiscovery") return { ok: true, discovery: mockPeersState.discovery };
                if (action === "stopPeerDiscovery") return { ok: true };
                if (action === "listPendingQuestions") {
                    return {
                        ok: true,
                        questions: [
                            { id: "q-layout-1", roomId: "room-1", agentName: "Codex", prompt: "Verify option zero-shift", options: ["Alpha", "Beta"], selectedOptions: [], status: "pending", createdAt: Date.now() },
                        ],
                    };
                }
                if (action === "listBotTemplates") {
                    return { ok: true, templates: [{ id: "tpl-1", name: "Reviewer", engine: "codex", role: "reviewer" }] };
                }
                if (action === "getGlobalPolicy") return { ok: true, policy: mockPolicy };
                if (action === "saveGlobalPolicy") {
                    mockPolicy = { ...mockPolicy, ...(payload || {}) };
                    return { ok: true, policy: mockPolicy };
                }
                if (action === "getLogs") {
                    return { records: [{ id: "l1", ts: Date.now(), source: payload?.source || "audit", message: "ok" }], totalCount: 1, truncated: false };
                }
                if (action === "getPublicShareStats") return { ok: true, activeCount: 0, shares: [] };
                if (action === "getTailscaleFunnelStatus") return mockState.tsFunnelStatus;
                if (action === "checkUpdates") return mockState.updateInfo;
                return { ok: true };
            },
            getTailscaleFunnelStatus: async () => mockState.tsFunnelStatus,
            onState: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
            onToast: (cb) => { toastListeners.add(cb); return () => toastListeners.delete(cb); },
            onPeerEvent: (cb) => { peerListeners.add(cb); return () => peerListeners.delete(cb); },
            onAuditEvent: () => () => {},
            onLogLine: () => () => {},
            onUsage: () => () => {},
            onWindowActivity: () => () => {},
        };
    })();
    """
    ctx.add_init_script(init_js)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)

    page.goto(base_url, wait_until="networkidle")
    try:
        page.wait_for_selector(".hg-connect-panel", timeout=10000)
    except Exception as exc:
        body_txt = page.evaluate("() => document.body.innerText.slice(0, 500)")
        raise AssertionError(f".hg-connect-panel missing; errors={errors}; body={body_txt!r}") from exc

    # 1. Unified Left Nav Rail (Connect / Chats / Contacts + Theme / Settings) + 3-level drill-down subnav & back breadcrumb zero jump
    rail_snap0 = page.evaluate("""() => {
        const aside = document.querySelector('aside.hg-rail');
        const btns = Array.from(aside.querySelectorAll('button')).map((b) => b.getBoundingClientRect());
        return { aside: aside.getBoundingClientRect(), btns };
    }""")
    nav_count = len(rail_snap0["btns"])
    assert nav_count == 5, f"Expected 5 unified rail buttons (connect/messages/contacts + theme/system), got {nav_count}"
    for nav_id in ("messages", "contacts", "system", "connect"):
        page.click(f'aside.hg-rail [data-nav-id="{nav_id}"]')
        page.wait_for_timeout(45)
        rail_cur = page.evaluate("""() => {
            const aside = document.querySelector('aside.hg-rail');
            const btns = Array.from(aside.querySelectorAll('button')).map((b) => b.getBoundingClientRect());
            return { aside: aside.getBoundingClientRect(), btns };
        }""")
        assert_box_same(rail_snap0["aside"], rail_cur["aside"], f"desktop-nav-aside-{nav_id}", ("width", "height"))
        for b_idx in range(nav_count):
            assert_box_same(rail_snap0["btns"][b_idx], rail_cur["btns"][b_idx], f"desktop-nav-btn-{b_idx}-when-{nav_id}")

    # Home Connect overview stays full-bleed (no secondary subnav), clicking right-card Access Config opens Level-3 access (7 tabs + back breadcrumb)
    assert page.locator('[data-settings-subnav="true"]').count() == 0, "Full-bleed Connect stage must hide secondary subnav"
    page.click('[data-open-access-config="true"]')
    page.wait_for_selector('[data-settings-subnav="true"][data-settings-hub="access"]', timeout=3000)
    acc_snap0 = page.evaluate("""() => {
        const sub = document.querySelector('[data-settings-subnav="true"]');
        const btns = Array.from(sub.querySelectorAll('[data-settings-tab]')).map((b) => b.getBoundingClientRect());
        const back = sub.querySelector('[data-subnav-back="true"]')?.getBoundingClientRect() || null;
        return { sub: sub.getBoundingClientRect(), btns, back };
    }""")
    assert acc_snap0["back"] is not None, "Missing back breadcrumb bar in access subnav"
    assert len(acc_snap0["btns"]) == 6, f"Expected 6 items in access hub, got {len(acc_snap0['btns'])}"
    for s_idx in range(len(acc_snap0["btns"])):
        page.locator('[data-settings-subnav="true"] [data-settings-tab]').nth(s_idx).click()
        page.wait_for_timeout(35)
        sub_cur = page.evaluate("""() => {
            const sub = document.querySelector('[data-settings-subnav="true"]');
            const btns = Array.from(sub.querySelectorAll('[data-settings-tab]')).map((b) => b.getBoundingClientRect());
            const back = sub.querySelector('[data-subnav-back="true"]')?.getBoundingClientRect() || null;
            return { sub: sub.getBoundingClientRect(), btns, back };
        }""")
        assert_box_same(acc_snap0["sub"], sub_cur["sub"], f"desktop-access-subnav-{s_idx}", ("width", "height"))
        assert_box_same(acc_snap0["back"], sub_cur["back"], f"desktop-access-back-{s_idx}")
        for b_idx in range(len(acc_snap0["btns"])):
            assert_box_same(acc_snap0["btns"][b_idx], sub_cur["btns"][b_idx], f"desktop-access-subbtn-{b_idx}-when-{s_idx}")
    # Clicking top back breadcrumb (< Connect / Access Config) returns cleanly to full-bleed Connect stage
    page.click('[data-subnav-back="true"]')
    page.wait_for_selector('.hg-connect-panel', timeout=3000)
    assert page.locator('[data-settings-subnav="true"]').count() == 0, "Back breadcrumb from Connect-entered access must restore full-bleed Connect"

    # Level-2 Settings root defaults to blank right stage until an item is actually clicked -> drill into Level-3 Access (blank until clicked) -> pop back
    page.click('aside.hg-rail [data-nav-id="system"]')
    page.wait_for_selector('[data-settings-subnav="true"][data-settings-hub="root"]', timeout=3000)
    page.wait_for_selector('[data-settings-blank="true"]', timeout=3000)
    assert page.locator('[data-desktop-policy-view="true"]').count() == 0, "Settings root must keep right stage blank before clicking an item"
    page.click('[data-settings-tab="policy"]')
    page.wait_for_selector('[data-desktop-policy-view="true"]', timeout=3000)
    page.click('[data-settings-drill="access"]')
    page.wait_for_selector('[data-settings-subnav="true"][data-settings-hub="access"]', timeout=3000)
    page.wait_for_selector('[data-settings-blank="true"]', timeout=3000)
    page.click('[data-subnav-back="true"]')
    page.wait_for_selector('[data-settings-subnav="true"][data-settings-hub="root"]', timeout=3000)
    page.wait_for_selector('[data-settings-blank="true"]', timeout=3000)

    sys_snap0 = page.evaluate("""() => {
        const sub = document.querySelector('[data-settings-subnav="true"]');
        const btns = Array.from(sub.querySelectorAll('[data-settings-tab]')).map((b) => b.getBoundingClientRect());
        return { sub: sub.getBoundingClientRect(), btns };
    }""")
    assert len(sys_snap0["btns"]) == 4, f"Expected 4 direct tabs in Settings root (policy/settings/logs/about), got {len(sys_snap0['btns'])}"
    for s_idx in range(len(sys_snap0["btns"])):
        page.locator('[data-settings-subnav="true"] [data-settings-tab]').nth(s_idx).click()
        page.wait_for_timeout(35)
        sub_cur = page.evaluate("""() => {
            const sub = document.querySelector('[data-settings-subnav="true"]');
            const btns = Array.from(sub.querySelectorAll('[data-settings-tab]')).map((b) => b.getBoundingClientRect());
            return { sub: sub.getBoundingClientRect(), btns };
        }""")
        assert_box_same(sys_snap0["sub"], sub_cur["sub"], f"desktop-settings-root-subnav-{s_idx}", ("width", "height"))
        for b_idx in range(len(sys_snap0["btns"])):
            assert_box_same(sys_snap0["btns"][b_idx], sub_cur["btns"][b_idx], f"desktop-settings-root-subbtn-{b_idx}-when-{s_idx}")

    sys_before = page.locator('aside.hg-rail [data-nav-id="system"]').bounding_box()
    page.evaluate("() => window.__setMockState({ updateInfo: { hasUpdate: true, latestVersion: '9.9.9' } })")
    page.wait_for_timeout(40)
    sys_after = page.locator('aside.hg-rail [data-nav-id="system"]').bounding_box()
    assert_box_same(sys_before, sys_after, "desktop-nav-system-update-dot")
    page.evaluate("() => window.__setMockState({ updateInfo: { hasUpdate: false, latestVersion: '0.2.10' } })")
    page.wait_for_timeout(30)

    # Clicking topbar status capsule jumps back to 01 Connect stage
    page.click('[data-status-capsule="true"]')
    page.wait_for_selector(".hg-connect-panel", timeout=3000)
    page.wait_for_function("""() => {
        const sec = document.querySelector('.hg-connect-stage');
        if (!sec) return false;
        const anims = typeof sec.getAnimations === 'function' ? sec.getAnimations({ subtree: true }) : [];
        return anims.every(a => a.playState !== 'running');
    }""", timeout=3000)
    page.wait_for_timeout(60)

    # 2. 01 Connect panel: outer box & dirs/guide bottom anchors stay steady across tunnel/local/rotateKey/connected
    def snap_connect():
        return page.evaluate("""() => {
            const panel = document.querySelector('.hg-connect-panel');
            const body = panel?.querySelector('.hg-connect-body');
            const btns = body ? Array.from(body.querySelectorAll('button')) : [];
            const dirsBtn = btns[btns.length - 2] || null;
            const guideBtn = btns[btns.length - 1] || null;
            return {
                panel: panel ? panel.getBoundingClientRect() : null,
                dirs: dirsBtn ? dirsBtn.getBoundingClientRect() : null,
                guide: guideBtn ? guideBtn.getBoundingClientRect() : null,
            };
        }""")

    conn_base = snap_connect()
    assert conn_base["panel"] and conn_base["dirs"] and conn_base["guide"], f"Missing connect elements: {conn_base}"

    # 2a. Tunnel shelf pagination (1/2 <-> 2/2) zero popover jump
    page.click('[data-tunnel-provider-trigger="true"]')
    page.wait_for_selector('[data-shelf-pager]', timeout=3000)
    page.wait_for_timeout(200)
    pop_box_0 = page.evaluate("""() => document.querySelector('[data-radix-popper-content-wrapper] [role="dialog"], [role="dialog"]')?.getBoundingClientRect() || null""")
    page.locator('[data-shelf-pager]').first.click()
    page.wait_for_timeout(50)
    pop_box_1 = page.evaluate("""() => document.querySelector('[data-radix-popper-content-wrapper] [role="dialog"], [role="dialog"]')?.getBoundingClientRect() || null""")
    assert_box_same(pop_box_0, pop_box_1, "desktop-tunnel-shelf-pagination", ("width", "height"))
    page.keyboard.press("Escape")
    page.wait_for_timeout(40)

    # 2b. Mode & option switches on 01 Connect
    for label, patch in (
        ("rotateKey=true", {"settings": {"rotateKeyEachSession": True}}),
        ("local-mode", {"effectiveLocalMode": True, "settings": {"connectionMode": "local"}}),
        ("cf-auth-authorized", {"effectiveLocalMode": False, "settings": {"connectionMode": "tunnel", "tunnelProvider": "cloudflare_auth", "cfAuthAuthorized": True, "rotateKeyEachSession": False}}),
        ("connected-phase", {"phase": "connected", "effectiveLocalMode": False, "settings": {"connectionMode": "tunnel", "tunnelProvider": "cloudflare_quick"}}),
        ("restore-standby", {"phase": "standby", "effectiveLocalMode": False, "settings": {"connectionMode": "tunnel", "tunnelProvider": "auto", "cfAuthAuthorized": False}}),
    ):
        page.evaluate("(p) => window.__setMockState(p)", patch)
        page.wait_for_timeout(50)
        cur = snap_connect()
        assert_box_same(conn_base["panel"], cur["panel"], f"desktop-connect-panel-{label}")
        assert_box_same(conn_base["dirs"], cur["dirs"], f"desktop-connect-dirs-anchor-{label}", ("y", "height"))
        assert_box_same(conn_base["guide"], cur["guide"], f"desktop-connect-guide-anchor-{label}", ("y", "height"))

    # 3. Skills scope pills zero shift (inside Access Config hub opened from Connect card)
    page.click('[data-open-access-config="true"]')
    page.wait_for_selector('[data-settings-tab="skills"]', timeout=3000)
    page.click('[data-settings-tab="skills"]')
    page.wait_for_selector("section button.font-mono", timeout=5000)
    page.wait_for_timeout(180)
    scope_rects_0 = page.evaluate("""() => Array.from(document.querySelectorAll('section button.font-mono')).map(b => b.getBoundingClientRect())""")
    assert len(scope_rects_0) >= 2, f"Expected >=2 skill scope tabs, got {len(scope_rects_0)}"
    for s_idx in range(len(scope_rects_0)):
        page.locator("section button.font-mono").nth(s_idx).click()
        page.wait_for_timeout(40)
        scope_rects_cur = page.evaluate("""() => Array.from(document.querySelectorAll('section button.font-mono')).map(b => b.getBoundingClientRect())""")
        for k in range(len(scope_rects_0)):
            assert_box_same(scope_rects_0[k], scope_rects_cur[k], f"desktop-skills-scope-tab-{k}-on-{s_idx}")

    # 4. Logs source switcher: search input X/Y/W/H locked via reserved agentsOnly slot (direct in Settings root)
    page.click('aside.hg-rail [data-nav-id="system"]')
    page.wait_for_selector('[data-settings-tab="logs"]', timeout=3000)
    page.click('[data-settings-tab="logs"]')
    page.wait_for_selector('section input[type="search"]', timeout=5000)
    page.wait_for_timeout(180)
    search_0 = page.locator('section input[type="search"]').bounding_box()
    log_tab_count = page.evaluate("""() => document.querySelectorAll('section .inline-flex button').length""")
    for l_idx in range(min(3, log_tab_count)):
        page.locator("section .inline-flex button").nth(l_idx).click()
        page.wait_for_timeout(40)
        search_cur = page.locator('section input[type="search"]').bounding_box()
        assert_box_same(search_0, search_cur, f"desktop-logs-search-on-source-{l_idx}")

    # 5. Access channels page: consistent Agent config buttons & stable Cloudflare card width
    page.click('aside.hg-rail [data-nav-id="connect"]')
    page.wait_for_selector('[data-open-access-config="true"]', timeout=3000)
    page.click('[data-open-access-config="true"]')
    page.wait_for_selector('[data-settings-sec="cloudflare"]', timeout=5000)
    for scope in ("access", "cloudflare", "frp", "tailscale"):
        assert page.locator(f'[data-agent-config-btn="{scope}"]').count() == 1, f"Missing consistent Agent config button for {scope}"
    page.wait_for_timeout(180)
    cf_box_0 = page.locator('[data-settings-sec="cloudflare"]').bounding_box()
    page.evaluate("() => window.__setMockState({ settings: { cfAuthAuthorized: true } })")
    page.wait_for_timeout(40)
    cf_box_1 = page.locator('[data-settings-sec="cloudflare"]').bounding_box()
    assert_box_same(cf_box_0, cf_box_1, "desktop-settings-cf-width-on-auth", ("width", "x"))

    # Return to 01 Connect via status capsule
    page.click('[data-status-capsule="true"]')
    page.wait_for_selector(".hg-connect-panel", timeout=5000)

    # 6. QuickGuideModal: modal outer box, stage aspect ratio box, and footer Next/Done button stay locked
    page.click('[data-quick-guide-trigger="true"]')
    page.wait_for_selector('.hg-modal-card .hg-accent-btn', timeout=5000)
    page.wait_for_function("""() => {
        const card = document.querySelector('.hg-modal-card');
        if (!card) return false;
        const anims = typeof card.getAnimations === 'function' ? card.getAnimations({ subtree: true }) : [];
        return anims.every(a => a.playState !== 'running');
    }""", timeout=5000)
    page.wait_for_timeout(80)
    qg_0 = page.evaluate("""() => {
        const card = document.querySelector('.hg-modal-card');
        const nextBtn = card?.querySelector('.hg-accent-btn');
        const r = nextBtn ? nextBtn.getBoundingClientRect() : null;
        return {
            card: card ? card.getBoundingClientRect() : null,
            nextBtn: r ? { x: r.x, y: r.y, width: r.width, height: r.height, right: r.x + r.width } : null,
        };
    }""")
    for step_idx in (1, 2, 3):
        page.locator('.hg-modal-card .hg-accent-btn').click()
        page.wait_for_timeout(50)
        qg_cur = page.evaluate("""() => {
            const card = document.querySelector('.hg-modal-card');
            const nextBtn = card?.querySelector('.hg-accent-btn');
            const r = nextBtn ? nextBtn.getBoundingClientRect() : null;
            return {
                card: card ? card.getBoundingClientRect() : null,
                nextBtn: r ? { x: r.x, y: r.y, width: r.width, height: r.height, right: r.x + r.width } : null,
            };
        }""")
        assert_box_same(qg_0["card"], qg_cur["card"], f"desktop-quickguide-modal-step-{step_idx}")
        assert_box_same(qg_0["nextBtn"], qg_cur["nextBtn"], f"desktop-quickguide-next-btn-step-{step_idx}", ("width", "height", "right"))
    page.keyboard.press("Escape")
    page.wait_for_timeout(50)

    # 7. GroupMeshModal: tabs & option selection zero jump (when topbar trigger is present)
    if page.locator('[data-group-mesh-trigger="true"]').count() > 0:
        page.click('[data-group-mesh-trigger="true"]')
        page.wait_for_selector('[data-group-mesh-modal="true"]', timeout=5000)
        page.wait_for_timeout(80)
        gm_0 = page.evaluate("""() => {
            const dlg = document.querySelector('[data-group-mesh-modal="true"]');
            const tabs = Array.from(dlg.querySelectorAll('[data-group-mesh-tab]')).map(b => b.getBoundingClientRect());
            return { dlg: dlg.getBoundingClientRect(), tabs };
        }""")
        for tab_id in ("templates", "policy", "ask"):
            page.click(f'[data-group-mesh-tab="{tab_id}"]')
            page.wait_for_timeout(40)
            gm_cur = page.evaluate("""() => {
                const dlg = document.querySelector('[data-group-mesh-modal="true"]');
                const tabs = Array.from(dlg.querySelectorAll('[data-group-mesh-tab]')).map(b => b.getBoundingClientRect());
                return { dlg: dlg.getBoundingClientRect(), tabs };
            }""")
            assert_box_same(gm_0["dlg"], gm_cur["dlg"], f"desktop-groupmesh-modal-{tab_id}")
            for t_idx in range(len(gm_0["tabs"])):
                assert_box_same(gm_0["tabs"][t_idx], gm_cur["tabs"][t_idx], f"desktop-groupmesh-tab-{t_idx}-on-{tab_id}")

        # Select an ask option and verify option button geometry + card width unchanged
        opt_btn = page.locator('[data-group-mesh-modal="true"] button:has-text("Alpha")')
        if opt_btn.count() > 0:
            opt_0 = opt_btn.first.bounding_box()
            opt_btn.first.click()
            page.wait_for_timeout(30)
            opt_1 = opt_btn.first.bounding_box()
            assert_box_same(opt_0, opt_1, "desktop-groupmesh-option-select")
        page.click('[data-group-mesh-modal="true"] button[aria-label="Close"]')
        page.wait_for_timeout(40)

    # 8. PeerTelemetryPopover tab switch & PeerManagerModal zero shift
    page.hover('[data-peer-manager-trigger="true"]')
    page.wait_for_selector('[data-peer-telemetry-popover="true"]', timeout=5000)
    pop_tel_0 = page.evaluate("""() => {
        const pop = document.querySelector('[data-peer-telemetry-popover="true"]');
        const tabs = Array.from(pop.querySelectorAll('[data-peer-telemetry-tab]')).map(b => b.getBoundingClientRect());
        return { pop: pop.getBoundingClientRect(), tabs };
    }""")
    if len(pop_tel_0["tabs"]) >= 2:
        page.locator('[data-peer-telemetry-tab]').nth(1).click()
        page.wait_for_timeout(40)
        pop_tel_1 = page.evaluate("""() => {
            const pop = document.querySelector('[data-peer-telemetry-popover="true"]');
            const tabs = Array.from(pop.querySelectorAll('[data-peer-telemetry-tab]')).map(b => b.getBoundingClientRect());
            return { pop: pop.getBoundingClientRect(), tabs };
        }""")
        assert_box_same(pop_tel_0["pop"], pop_tel_1["pop"], "desktop-peer-telemetry-popover", ("width",))
        for p_idx in range(len(pop_tel_0["tabs"])):
            assert_box_same(pop_tel_0["tabs"][p_idx], pop_tel_1["tabs"][p_idx], f"desktop-peer-telemetry-tab-{p_idx}")

    page.click('[data-peer-manager-trigger="true"]')
    page.wait_for_selector('[data-peer-manager-dialog="true"]', timeout=5000)
    page.wait_for_timeout(200)
    pm_0 = page.locator('[data-peer-manager-dialog="true"]').bounding_box()
    assert pm_0 and pm_0["height"] >= 450, f"PeerManagerModal must lock outer height, got {pm_0}"
    perm_btns = page.locator('[data-peer-manager-dialog="true"] button[aria-pressed]')
    if perm_btns.count() > 0:
        perm_btns.first.click()
        page.wait_for_timeout(40)
        pm_1 = page.locator('[data-peer-manager-dialog="true"]').bounding_box()
        assert_box_same(pm_0, pm_1, "desktop-peer-manager-toggle-perm")
    page.keyboard.press("Escape")

    assert len(errors) == 0, f"Desktop layout stability console/page errors: {errors}"
    browser.close()
    print("DESKTOP_ZERO_LAYOUT_SHIFT_OK")
`;

  const pyRes = await new Promise((resolve) => {
    const args = pyBin === "py" ? ["-3", "-c", pyScript, baseUrl] : ["-c", pyScript, baseUrl];
    const child = spawn(pyBin, args, { env: { ...process.env, PYTHONIOENCODING: "utf-8" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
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
  assert.equal(pyRes.status, 0, `Desktop zero-layout-shift Playwright failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  if (pyRes.stdout.includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "No Chromium/Edge/Chrome binary available for Playwright");
    return;
  }
  assert.match(pyRes.stdout, /DESKTOP_ZERO_LAYOUT_SHIFT_OK/);
});
