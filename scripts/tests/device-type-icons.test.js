import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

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

const {
  buildOwnDeviceList,
  renderDeviceAvatarMarkup,
  renderDeviceTypeIconSvg,
  renderMobileConnectLanListMarkup,
  renderMobileConnectTabMarkup,
  renderMobileContactsTabMarkup,
  resolveDeviceIconKind,
} = await import("../../src/ui/public/mobile-tabs-module.js");

test("connect exposes only the current device connection details", () => {
  const html = renderMobileConnectTabMarkup({
    isAndroid: true, activeDeviceId: "one",
    savedDevices: [
      { deviceId: "one", alias: "First", origin: "https://one.example", token: "secret-session-token" },
      { deviceId: "two", alias: "Second", origin: "https://two.example" },
    ],
  });
  assert.match(html, /data-action="connect-copy-device-url" data-device-id="one"/);
  assert.match(html, /data-action="connect-copy-device-key" data-device-id="one"/);
  assert.doesNotMatch(html, /connect-show-device-details|connect-switch-saved-device|select-peer-device|secret-session-token|Second/);
});

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs =
      bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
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

function runPythonAsync(bin, args, timeoutMs = 120000) {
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
      if (process.platform === "win32" && child.pid) {
        try {
          spawnSync("taskkill.exe", ["/F", "/T", "/PID", String(child.pid)], { windowsHide: true, timeout: 3000 });
        } catch {}
      }
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    timer.unref?.();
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

test("resolveDeviceIconKind classifies deviceId prefixes, platform/os fields, hostnames, and account fallbacks", () => {
  // deviceId prefixes
  assert.equal(resolveDeviceIconKind({ deviceId: "win_9a8b7c6d5e4f", alias: "LocalMCP" }), "monitor");
  assert.equal(resolveDeviceIconKind({ deviceId: "mac_9a8b7c6d5e4f", alias: "LocalMCP" }), "laptop");
  assert.equal(resolveDeviceIconKind({ deviceId: "lnx_9a8b7c6d5e4f", alias: "LocalMCP" }), "server");
  assert.equal(resolveDeviceIconKind({ deviceId: "linux_prod01", alias: "Node" }), "server");
  assert.equal(resolveDeviceIconKind({ deviceId: "android_pixel9", alias: "LocalMCP" }), "smartphone");
  assert.equal(resolveDeviceIconKind({ deviceId: "ios_phone1", alias: "LocalMCP" }), "smartphone");
  assert.equal(resolveDeviceIconKind({ deviceId: "user_tong", alias: "Tong" }), "user");

  // platform / os / osLabel fields
  assert.equal(resolveDeviceIconKind({ deviceId: "dev_1", platform: "win32" }), "monitor");
  assert.equal(resolveDeviceIconKind({ deviceId: "dev_2", platform: "darwin" }), "laptop");
  assert.equal(resolveDeviceIconKind({ deviceId: "dev_3", platform: "linux" }), "server");
  assert.equal(resolveDeviceIconKind({ deviceId: "dev_4", os: "Android 15" }), "smartphone");
  assert.equal(resolveDeviceIconKind({ deviceId: "dev_5", osLabel: "macOS (arm64)" }), "laptop");

  // Hostname / alias form-factor recognition & priority over generic OS
  assert.equal(resolveDeviceIconKind({ deviceId: "dev_a", alias: "MacBook Pro" }), "laptop");
  assert.equal(resolveDeviceIconKind({ deviceId: "win_1234", alias: "ThinkPad X1", platform: "win32" }), "laptop");
  assert.equal(resolveDeviceIconKind({ deviceId: "mac_1234", alias: "Mac Mini", platform: "darwin" }), "monitor");
  assert.equal(resolveDeviceIconKind({ deviceId: "mac_5678", hostname: "Studio-iMac.local" }), "monitor");
  assert.equal(resolveDeviceIconKind({ deviceId: "dev_b", hostname: "Android-Phone" }), "smartphone");
  assert.equal(resolveDeviceIconKind({ deviceId: "dev_c", alias: "Pixel 9" }), "smartphone");
  assert.equal(resolveDeviceIconKind({ deviceId: "dev_d", alias: "Ubuntu Server" }), "server");
  assert.equal(resolveDeviceIconKind({ deviceId: "win_office", alias: "Office-Win", platform: "linux" }), "monitor");

  // Explicit account/user and contact-only fallback
  assert.equal(resolveDeviceIconKind({ isAccount: true, alias: "Alice" }), "user");
  assert.equal(resolveDeviceIconKind({ type: "account", alias: "Bob" }), "user");
  assert.equal(resolveDeviceIconKind({ name: "Alice", email: "alice@example.com" }), "user");
  assert.equal(resolveDeviceIconKind({ deviceId: "local", alias: "LocalMCP", isSelf: true }), "monitor");
  assert.equal(resolveDeviceIconKind({ deviceId: "local", alias: "LocalMCP" }, { fallback: "user" }), "user");
});

test("device list markup renders Lucide linear SVG icons instead of two-letter abbreviations", () => {
  const customIcons = {
    monitor: '<svg data-custom="monitor"></svg>',
    laptop: '<svg data-custom="laptop"></svg>',
    smartphone: '<svg data-custom="smartphone"></svg>',
    server: '<svg data-custom="server"></svg>',
    user: '<svg data-custom="user"></svg>',
  };

  assert.equal(renderDeviceTypeIconSvg({ deviceId: "mac_1" }, { icons: customIcons }), customIcons.laptop);
  assert.match(renderDeviceTypeIconSvg({ deviceId: "win_1" }), /^<svg width="15" height="15"/);

  const avatarHtml = renderDeviceAvatarMarkup(
    { deviceId: "android_1", alias: "Pixel 9" },
    { icons: customIcons, active: true }
  );
  assert.match(avatarHtml, /mobile-contact-avatar is-device-avatar is-active/);
  assert.doesNotMatch(avatarHtml, /\bis-gold\b/);
  assert.match(avatarHtml, /data-device-icon-kind="smartphone"/);
  assert.ok(avatarHtml.includes(customIcons.smartphone));

  const lanHtml = renderMobileConnectLanListMarkup({
    lanPeers: [
      { deviceId: "mac_lan_1", serverName: "MacBook Pro", host: "192.168.1.8", port: 24892 },
      { deviceId: "win_lan_2", serverName: "Office-Win", host: "192.168.1.9", port: 24892 },
    ],
    icons: customIcons,
  });
  assert.match(lanHtml, /data-device-icon-kind="laptop"/);
  assert.match(lanHtml, /data-device-icon-kind="monitor"/);
  assert.doesNotMatch(lanHtml, /<span class="mobile-contact-avatar[^"]*">(?:MA|OF|LO|MC)<\/span>/);

  const connectWebHtml = renderMobileConnectTabMarkup({
    isAndroid: false,
    activeDeviceId: "win_office",
    peerDevices: [
      { deviceId: "win_office", alias: "Office-Win", platform: "win32", isSelf: true, online: true },
      { deviceId: "mac_home", alias: "MacBook Air", platform: "darwin", online: true },
      { deviceId: "lnx_lab", alias: "Ubuntu Lab", platform: "linux", online: false },
    ],
    icons: customIcons,
  });
  assert.doesNotMatch(connectWebHtml, /data-device-icon-kind|data-action="select-peer-device"|MacBook Air|Ubuntu Lab/);
  assert.match(connectWebHtml, /data-action="connect-copy-device-key" data-device-id="win_office"/);

  const connectAndroidHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    activeDeviceId: "mac_home",
    savedDevices: [
      { deviceId: "mac_home", alias: "MacBook Pro", origin: "https://mac.example.com" },
      { deviceId: "android_tab", alias: "Android Tablet", origin: "http://192.168.1.22:24892" },
    ],
    lanPeers: [{ deviceId: "win_lan_1", serverName: "LocalMCP", host: "192.168.1.5", port: 24892 }],
    icons: customIcons,
  });
  assert.doesNotMatch(connectAndroidHtml, /data-action="connect-switch-saved-device"|Android Tablet/);
  assert.match(connectAndroidHtml, /data-action="connect-copy-device-key" data-device-id="mac_home"/);

  const contactsHtml = renderMobileContactsTabMarkup({
    activeDeviceId: "win_office",
    devices: [
      { deviceId: "win_office", alias: "LocalMCP", platform: "win32", isSelf: true, online: true },
      { deviceId: "mac_studio", alias: "MacBook Pro", platform: "darwin", online: true },
      { deviceId: "android_1", alias: "Pixel 9", platform: "android", online: true },
      { deviceId: "user_guest", alias: "Alice", contactType: "contact", isAccount: true, online: true },
    ],
    icons: customIcons,
  });
  assert.doesNotMatch(contactsHtml, /data-action="select-peer-device"|data-device-icon-kind="monitor"|MacBook Pro|Pixel 9/);
  assert.match(contactsHtml, /Alice/);
  assert.match(contactsHtml, /data-action="contact-direct-chat"/);
});

test("top switcher device data deduplicates saved and paired devices", () => {
  const devices = buildOwnDeviceList({
    isAndroid: true, activeDeviceId: "win_host",
    savedDevices: [{ deviceId: "win_host", alias: "Windows", origin: "https://host.example" }],
    peerDevices: [
      { deviceId: "win_host", alias: "Windows", isSelf: true, online: true },
      { deviceId: "mac_peer", alias: "MacBook", online: true },
      { deviceId: "external", alias: "Outside", contactType: "contact", online: true },
    ],
  });
  assert.deepEqual(devices.map((d) => d.deviceId), ["win_host", "mac_peer"]);
  assert.equal(devices[0].savedDeviceId, "win_host");
  const byHost = buildOwnDeviceList({
    isAndroid: true, activeDeviceId: "win_real_peer_id", activeOrigin: "https://host.example",
    savedDevices: [{ deviceId: "legacy_saved_id", alias: "host.example", origin: "https://host.example" }],
    peerDevices: [{ deviceId: "win_real_peer_id", alias: "tongli", isSelf: true, online: true }, { deviceId: "mac_air", alias: "MacBook", online: true }],
  });
  assert.equal(byHost.length, 2);
  assert.equal(byHost[0].deviceId, "win_real_peer_id");
  assert.equal(byHost[0].savedDeviceId, "legacy_saved_id");
});

test("Playwright gate: device switcher is the only device list and retains real device actions", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-device-icons-"));
  const homeDir = path.join(tmpRoot, "home");
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  const secret = "device-icons-secret-2026";
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repoDir,
      ALLOW_AGENTS: "1",
      MCP_SERVER_NAME: "Office-Win",
      DEVICE_ID: "win_office_1",
    },
  });
  config.state.deviceId = "win_office_1";
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir,
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    audit: async () => {},
    providers: new Map(),
  });
  const uiRouter = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir,
    dbPath: "",
  });

  const mockPeersPayload = {
    ok: true,
    self: {
      deviceId: "win_office_1",
      alias: "LocalMCP",
      hostname: "OFFICE-WIN",
      platform: "win32",
      online: true,
      isSelf: true,
    },
    devices: [
      {
        deviceId: "mac_book_1",
        alias: "MacBook Pro",
        hostname: "MacBook-Pro.local",
        platform: "darwin",
        osLabel: "macOS (arm64)",
        online: true,
        status: "online",
        transportMode: "direct",
        directLan: true,
        permission: "full",
      },
      {
        deviceId: "lnx_lab_1",
        alias: "Ubuntu Server",
        hostname: "ubuntu-lab",
        platform: "linux",
        osLabel: "Linux (x64)",
        online: true,
        status: "online",
        transportMode: "relay",
        permission: "readonly",
      },
      {
        deviceId: "android_phone_1",
        alias: "Pixel 9",
        platform: "android",
        online: true,
        status: "online",
        transportMode: "direct",
        permission: "full",
      },
    ],
    isTemporaryTunnel: false,
  };

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/api/ui/peers" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(mockPeersPayload));
      return;
    }
    if (u.pathname === "/api/peers" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          self: mockPeersPayload.self,
          peers: mockPeersPayload.devices,
          discovery: {
            active: true,
            nearby: [{ deviceId: "mac_nearby_1", displayName: "Studio-MacBook", platform: "darwin", paired: false }],
            pendingRequests: [],
          },
          isTemporaryTunnel: false,
        })
      );
      return;
    }
    if (u.pathname === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }
    if (u.pathname === "/api/peers/discovery/lease" || u.pathname === "/api/peers/discovery/stop") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, discovery: { active: u.pathname.endsWith("/lease"), nearby: [], pendingRequests: [] } }));
      return;
    }
    if (u.pathname.startsWith("/api/peers/") && u.pathname.endsWith("/ui/projects")) {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, projects: [] }));
      return;
    }
    const handled = await uiRouter.handle(req, res, u);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  srv.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (!uiRouter.handleUpgrade(req, socket, head, u)) socket.destroy();
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    try {
      uiRouter.close();
    } catch {}
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
secret = sys.argv[2]

def launch_browser(p):
    for ch in ("msedge", "chrome", None):
        try:
            if ch:
                return p.chromium.launch(channel=ch, headless=True)
            return p.chromium.launch(headless=True)
        except Exception:
            continue
    return None

with sync_playwright() as p:
    browser = launch_browser(p)
    if browser is None:
        print("NO_BROWSER")
        sys.exit(0)

    for vp_name, vp in (("mobile", {"width": 375, "height": 812}), ("desktop", {"width": 1440, "height": 900})):
        for theme in ("light", "dark"):
            ctx = browser.new_context(viewport=vp)
            page = ctx.new_page()
            errors = []
            page.on("pageerror", lambda err: errors.append(str(err)))
            page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)

            page.add_init_script(f"localStorage.setItem('lmcp_ui_theme', '{theme}'); localStorage.setItem('lmcp_ui_lang', 'zh');")
            page.goto(f"{origin}/remote/chat?secret-key={secret}", wait_until="networkidle")
            page.wait_for_selector("#device-switcher-trigger", timeout=10000)

            # 1) Check Device Switcher trigger + popover icons
            page.click("#device-switcher-trigger")
            page.wait_for_selector("#device-switcher-popover", timeout=5000)
            switcher_info = page.evaluate("""
            () => {
              const trigIcon = document.querySelector('#device-switcher-trigger .device-switcher-icon');
              const optIcons = Array.from(document.querySelectorAll('#device-switcher-popover .device-switcher-icon'));
              return {
                trigKind: trigIcon?.getAttribute('data-device-icon-kind') || '',
                trigHasSvg: Boolean(trigIcon?.querySelector('svg')),
                optKinds: optIcons.map((el) => el.getAttribute('data-device-icon-kind') || ''),
                allOptSvg: optIcons.every((el) => Boolean(el.querySelector('svg'))),
              };
            }
            """)
            assert switcher_info["trigKind"] == "monitor" and switcher_info["trigHasSvg"], f"[{vp_name}/{theme}] switcher trigger: {switcher_info}"
            assert switcher_info["optKinds"] == ["monitor", "laptop", "server", "smartphone"] and switcher_info["allOptSvg"], f"[{vp_name}/{theme}] switcher opts: {switcher_info}"

            # 2) Open Peers modal from switcher and check linked + nearby device icons
            page.click("#device-switcher-add-btn")
            page.wait_for_selector("#web-peer-modal", timeout=5000)
            page.wait_for_function("() => document.querySelectorAll('#web-peer-modal .peer-device-icon').length >= 4", timeout=5000)
            peer_modal_info = page.evaluate("""
            () => {
              const icons = Array.from(document.querySelectorAll('#web-peer-modal .peer-device-icon'));
              return {
                kinds: icons.map((el) => el.getAttribute('data-device-icon-kind') || ''),
                allSvg: icons.every((el) => Boolean(el.querySelector('svg'))),
                maxRadius: Math.max(0, ...icons.map((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0)),
              };
            }
            """)
            assert peer_modal_info["kinds"] == ["laptop", "server", "smartphone", "laptop"], f"[{vp_name}/{theme}] peer modal: {peer_modal_info}"
            assert peer_modal_info["allSvg"] and peer_modal_info["maxRadius"] <= 3.1, f"[{vp_name}/{theme}] peer modal svg/radius: {peer_modal_info}"
            page.click("#web-peer-modal [data-action='close-modals']")
            page.wait_for_function("() => !document.querySelector('#web-peer-modal')", timeout=5000)

            # 3) Switch to Contacts tab and verify Connected Devices avatars
            tab_prefix = ".mobile-bottom-tab" if vp_name == "mobile" else ".desktop-rail-tab"
            page.click(f"{tab_prefix}[data-action='mobile-switch-tab'][data-mobile-tab='contacts']")
            page.wait_for_selector("[data-tab-panel='contacts']", timeout=5000)
            contacts_info = page.evaluate("""
            () => {
              const avatars = Array.from(document.querySelectorAll("[data-tab-panel='contacts'] .mobile-contact-avatar.is-device-avatar"));
              return {
                count: avatars.length,
                kinds: avatars.map((el) => el.getAttribute('data-device-icon-kind') || ''),
                allSvg: avatars.every((el) => Boolean(el.querySelector('svg'))),
                anyText: avatars.some((el) => (el.textContent || '').trim().length > 0),
                anyGold: avatars.some((el) => el.classList.contains('is-gold')),
                maxRadius: Math.max(0, ...avatars.map((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0)),
                overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              };
            }
            """)
            assert contacts_info["count"] == 0 and contacts_info["overflowX"] <= 1, f"[{vp_name}/{theme}] contacts must not list devices: {contacts_info}"
            assert page.locator("[data-tab-panel='contacts'] [data-action='select-peer-device']").count() == 0
            assert page.locator('#device-switcher-trigger').is_visible(), 'top switcher must remain available in Contacts'

            # 4) Switch to Connect tab and verify My Computers avatars
            page.click(f"{tab_prefix}[data-action='mobile-switch-tab'][data-mobile-tab='connect']")
            page.wait_for_selector("[data-tab-panel='connect']", timeout=5000)
            connect_info = page.evaluate("""
            () => {
              const avatars = Array.from(document.querySelectorAll("[data-tab-panel='connect'] .mobile-contact-avatar.is-device-avatar"));
              return {
                count: avatars.length,
                kinds: avatars.map((el) => el.getAttribute('data-device-icon-kind') || ''),
                allSvg: avatars.every((el) => Boolean(el.querySelector('svg'))),
                anyText: avatars.some((el) => (el.textContent || '').trim().length > 0),
                anyGold: avatars.some((el) => el.classList.contains('is-gold')),
                maxRadius: Math.max(0, ...avatars.map((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0)),
                overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              };
            }
            """)
            assert connect_info["count"] == 0 and connect_info["overflowX"] <= 1, f"[{vp_name}/{theme}] Connect must not list devices: {connect_info}"
            assert page.locator("[data-tab-panel='connect'] [data-action='select-peer-device'], [data-tab-panel='connect'] [data-action='connect-switch-saved-device']").count() == 0
            assert page.locator('#device-switcher-trigger').is_visible(), 'top switcher must remain available in Connect'

            if vp_name == "mobile" and theme == "light":
                page.wait_for_selector("[data-action='connect-copy-device-key'][data-device-id='win_office_1']")
                for width, height in ((375, 812), (768, 1024), (1024, 768), (1180, 820), (1440, 900), (2560, 1080), (812, 375)):
                    page.set_viewport_size({"width": width, "height": height})
                    page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
                    if not page.locator("[data-action='connect-copy-device-key']").is_visible():
                        page.locator('[data-action="toggle-tablet-drawer"]:visible').first.click()
                        page.wait_for_selector("[data-action='connect-copy-device-key']", state='visible')
                    assert page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth") <= 1, f"overflow {width}x{height}"
                    for button in page.locator("[data-action^='connect-copy-device-']").all():
                        box = button.bounding_box()
                        assert box and box['x'] >= 0 and box['x'] + box['width'] <= width + 1, f"copy button outside viewport {width}x{height}: {box}"
                    page.click('#device-switcher-trigger')
                    page.wait_for_selector('#device-switcher-popover', state='visible')
                    popup = page.wait_for_function("""() => {
                        const element = document.querySelector('#device-switcher-popover');
                        if (!element || !element.getClientRects().length || getComputedStyle(element).visibility === 'hidden') return false;
                        const box = element.getBoundingClientRect();
                        return {x: box.x, y: box.y, width: box.width, height: box.height};
                    }""").json_value()
                    assert popup and popup['x'] >= 0 and popup['y'] >= 0 and popup['x'] + popup['width'] <= width + 1 and popup['y'] + popup['height'] <= height + 1, f"switcher outside viewport {width}x{height}: {popup}"
                    page.click('#device-switcher-trigger')
                page.set_viewport_size({"width": 375, "height": 812})
                page.evaluate("""() => {
                  window.__copiedDeviceValues = [];
                  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => window.__copiedDeviceValues.push(value) } });
                }""")
                page.locator("[data-action='connect-copy-device-key']").click()
                page.wait_for_function("() => window.__copiedDeviceValues.length === 1")
                page.locator("[data-action='connect-copy-device-url']").click()
                page.wait_for_function("() => window.__copiedDeviceValues.length === 2")
                values = page.evaluate("window.__copiedDeviceValues")
                assert values[0] == secret and '/mcp?secret-key=' in values[1], "incorrect copied device information"

            assert errors == [], f"[{vp_name}/{theme}] runtime errors: {errors}"
            ctx.close()

    browser.close()
print("DEVICE_ICONS_PW_OK")
`;

  const pyFile = path.join(os.tmpdir(), `lmcp-device-icons-${Date.now()}.py`);
  writeFileSync(pyFile, pyScript, "utf8");
  t.after(() => rmSync(pyFile, { force: true }));
  const res = await runPythonAsync(pyBin, [pyFile, origin, secret]);
  assert.equal(res.status, 0, `Playwright test failed: ${res.stderr}\n${res.stdout}`);
  if (String(res.stdout).includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "No Chromium/Edge/Chrome browser available for Playwright");
    return;
  }
  assert.match(res.stdout, /DEVICE_ICONS_PW_OK/);
});
