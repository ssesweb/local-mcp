import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { spawn } from "node:child_process";

import {
  mergeUserMessageSkills,
  parseUserMessageSkillReferences,
  renderUserMessageSkillsMarkup,
  shouldCollapseUserMessage,
} from "../../src/ui/public/user-message-collapse.js";
import { summarizeTitle } from "../../src/ui/sessions/io-cache.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAgentHub } from "../../src/agents/hub.js";
import { createUiRouter } from "../../src/ui/api.js";

function findPythonWithPlaywright() {
  return new Promise((resolve) => {
    const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
    let idx = 0;
    const next = () => {
      if (idx >= candidates.length) return resolve(null);
      const bin = candidates[idx++];
      const args = bin === "py" ? ["-3", "-c", "import playwright"] : ["-c", "import playwright"];
      const child = spawn(bin, args, { windowsHide: true, stdio: "ignore" });
      child.on("error", next);
      child.on("close", (code) => (code === 0 ? resolve(bin) : next()));
    };
    next();
  });
}

test("parseUserMessageSkillReferences extracts leading skill references and preserves user text first", () => {
  const longDesc = "构建或审查前端与 UI 界面（默认遵循奥卡姆剃刀内容/元素删减与克制基线；".repeat(12);
  const raw = [
    "[SKILL REFERENCES]",
    "Read and follow the referenced SKILL.md instructions before acting:",
    `- ui-frontend (C:\\Users\\demo\\.agents\\skills\\ui-frontend\\SKILL.md): ${longDesc}`,
    `- web-perf (C:\\Users\\demo\\.agents\\skills\\web-perf\\SKILL.md): Core Web Vitals optimization`,
    "",
    "注意到界面重叠",
    "高频的聊天要往左放",
  ].join("\n");

  const parsed = parseUserMessageSkillReferences(raw);
  assert.equal(parsed.cleanText, "注意到界面重叠\n高频的聊天要往左放");
  assert.equal(parsed.skills.length, 2);
  assert.equal(parsed.skills[0].name, "ui-frontend");
  assert.equal(parsed.skills[0].path, "C:\\Users\\demo\\.agents\\skills\\ui-frontend\\SKILL.md");
  assert.equal(parsed.skills[0].description, longDesc);
  assert.equal(parsed.skills[1].name, "web-perf");

  // Raw prompt would collapse, but user's own short text must NOT collapse
  assert.equal(shouldCollapseUserMessage(raw), true);
  assert.equal(shouldCollapseUserMessage(parsed.cleanText), false);

  // Title summary must strip [SKILL REFERENCES] boilerplate
  assert.equal(summarizeTitle(raw), "注意到界面重叠 高频的聊天要往左放");

  const merged = mergeUserMessageSkills(parsed.skills, ["ui-frontend", "extra-skill"]);
  assert.deepEqual(
    merged.map((s) => s.name),
    ["ui-frontend", "web-perf", "extra-skill"]
  );
  assert.equal(merged[0].path, "C:\\Users\\demo\\.agents\\skills\\ui-frontend\\SKILL.md");

  const html = renderUserMessageSkillsMarkup(merged, {
    esc: (v) => String(v),
    icon: "<svg></svg>",
    chevronIcon: "<svg></svg>",
    label: "Skills",
  });
  assert.ok(html.includes('<details class="turn-user-skills-block">'));
  assert.ok(html.includes("/ui-frontend"));
  assert.ok(html.includes("/extra-skill"));
});

test("parseUserMessageSkillReferences leaves ordinary user text untouched", () => {
  const plain = "请帮我排查移动端重叠问题\n然后把消息放左边";
  const parsed = parseUserMessageSkillReferences(plain);
  assert.equal(parsed.cleanText, plain);
  assert.deepEqual(parsed.skills, []);
});

test("mobile UI regression: tab order, non-overlapping action btn, clean device name, restrained connect tab, and skill block", async (t) => {
  const pyBin = await findPythonWithPlaywright();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Playwright for Python not available");
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-mobile-unslop-"));
  const homeDir = path.join(tmpDir, "home");
  const workspaceDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const secret = "test-mobile-unslop-secret-key-2026";
  const config = createRuntimeConfig({
    cwd: workspaceDir,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      MCP_SERVER_NAME: "LocalMCP (tongli)",
      LOCAL_CONTROL_ROOTS: workspaceDir,
    },
  });
  config.state.deviceId = "win_e3a6qc3wfdi3";
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir,
    defaultCwd: workspaceDir,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || workspaceDir, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers: new Map(),
  });

  const nowIso = new Date().toISOString();
  const longSkillDesc =
    "构建或审查前端与 UI 界面（默认遵循奥卡姆剃刀内容/元素删减与克制基线；覆盖高完成度网站与 Web 应用、反嵌套卡片/胶囊模板感、DESIGN.md 设计系统规范与逆向提取、现代原生 Web API 与 CSS 最佳实践）".repeat(3);
  const skillUserPrompt = [
    "[SKILL REFERENCES]",
    "Read and follow the referenced SKILL.md instructions before acting:",
    `- ui-frontend (C:\\Users\\demo\\.agents\\skills\\ui-frontend\\SKILL.md): ${longSkillDesc}`,
    "",
    "注意到界面重叠，然后高频的聊天要往左放。",
  ].join("\n");

  const fakeSession = {
    id: "antigravity::demo-skill-session",
    engine: "antigravity",
    title: "UI 克制优化",
    cwd: workspaceDir,
    projectKey: "workspace",
    projectName: "local-mcp",
    status: "ready",
    updatedAt: new Date(Date.now() - 7 * 60 * 1000).toISOString(),
    preview: "已定位到移动端样式冲突",
  };
  const fakeDetail = {
    ...fakeSession,
    timeline: [
      {
        seq: 1,
        kind: "user",
        text: skillUserPrompt,
        time: nowIso,
      },
      {
        seq: 2,
        kind: "assistant",
        text: "收到，已经按要求优化了移动端导航顺位、重叠问题与技能引用块。",
        time: nowIso,
      },
    ],
  };

  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir,
    dbPath: path.join(tmpDir, "ui.db"),
    imgCacheDir: path.join(tmpDir, "img-cache"),
    attachmentsDir: path.join(tmpDir, "attachments"),
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/api/ui/sessions" && req.method === "GET") {
      const wantId = url.searchParams.get("detail") || url.searchParams.get("id");
      if (wantId === fakeSession.id) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: true,
            session: fakeDetail,
            timeline: fakeDetail.timeline,
            version: "v1",
          })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          sessions: [fakeSession],
          stats: {
            totalCount: 1,
            filteredTotal: 1,
            projectGroups: [
              {
                key: "workspace",
                name: "local-mcp",
                path: workspaceDir,
                totalCount: 1,
                runningCount: 0,
                waitingCount: 0,
                activeCount: 0,
              },
            ],
          },
          hasMore: false,
        })
      );
      return;
    }
    const handled = await router.handle(req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end("Not found");
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const origin = `http://127.0.0.1:${addr.port}`;
  const shotDir = process.env.MOBILE_UNSLOP_SHOT_DIR || "";

  const pyScript = `
import sys, json, os
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
secret = sys.argv[2]
shot_dir = sys.argv[3]

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, locale="zh-CN")
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))

    login_res = page.request.post(
        origin + "/api/ui/login",
        data=json.dumps({"key": secret}),
        headers={"content-type": "application/json", "origin": "https://appassets.androidplatform.net"},
    )
    assert login_res.status == 200
    tok = login_res.json()["token"]

    def serve_embedded(route):
        parsed = urlparse(route.request.url)
        req_path = parsed.path or "/"
        if req_path.startswith("/api/ui/events") or req_path.startswith("/api/ui/stream"):
            route.abort()
            return
        suffix = req_path + (("?" + parsed.query) if parsed.query else "")
        headers = dict(route.request.headers)
        headers["origin"] = "https://appassets.androidplatform.net"
        if not headers.get("authorization") and (req_path.startswith("/remote/chat") or req_path.startswith("/api/")):
            headers["authorization"] = "Bearer " + tok
        resp = route.fetch(url=origin + suffix, headers=headers)
        route.fulfill(response=resp)

    ctx.route("https://appassets.androidplatform.net/**", serve_embedded)

    page.add_init_script(f"""
      window.__savedDevices = [
        {{ deviceId: "win_e3a6qc3wfdi3", alias: "mcp-4060-29bh.localmcp.net", origin: "https://mcp-4060-29bh.localmcp.net", publicUrl: "https://mcp-4060-29bh.localmcp.net", lanCandidates: [], token: {json.dumps(tok)}, lastActiveAt: Date.now() }},
        {{ deviceId: "mac_bxhyakh5qjhk", alias: "LocalMCP (tonglideMacBook-Air.local)", origin: "https://mac.localmcp.net", publicUrl: "https://mac.localmcp.net", lanCandidates: [], token: {json.dumps(tok)}, lastActiveAt: Date.now() - 1000 }}
      ];
      window.mcpMobile = {{
        getPlatform: () => "android",
        getAppVersion: () => "0.3.0-preview.100",
        getAppVersionCode: () => 30100,
        getApiBaseUrl: () => "https://appassets.androidplatform.net",
        getAuthToken: () => {json.dumps(tok)},
        listDevicesJson: () => JSON.stringify(window.__savedDevices),
        getActiveDeviceJson: () => JSON.stringify(window.__savedDevices[0]),
        getNodeCapabilitiesJson: () => JSON.stringify({{
          keystore: true, lanDiscovery: true, notifications: false, accessibility: false
        }}),
        getLanPeersJson: () => "[]",
        startLanDiscovery: () => {{}},
        stopLanDiscovery: () => {{}},
        startQrScan: () => {{}},
        setThemeMode: () => {{}},
        hapticTick: () => {{}},
        notify: () => {{}},
        consumePendingDeepLink: () => "",
        consumePendingRouteJson: () => "",
        peekPendingRouteJson: () => "",
        setPendingRouteJson: () => {{}},
        getSafeInsetsJson: () => '{{"top":0,"bottom":0,"left":0,"right":0,"imeBottom":0}}'
      }};
    """)

    page.goto("https://appassets.androidplatform.net/remote/chat", wait_until="domcontentloaded")
    page.wait_for_selector("#mobile-bottom-nav", timeout=15000)
    page.wait_for_selector(".session-item", timeout=15000)

    # Record actual navigation frames, including transitions too short for a screenshot.
    page.emulate_media(reduced_motion="no-preference")
    page.evaluate("""() => {
      window.motionLog = [];
      const animate = Element.prototype.animate;
      Element.prototype.animate = function(frames, options) {
        if (this.id === "session-list-region" || this.id === "detail-pane-region") {
          window.motionLog.push([this.id, frames[0].transform || "", options.duration]);
        }
        const animation = animate.call(this, frames, options);
        if (this.matches(".perms-modal-card") && !this.closest("[inert]")) {
          animation.pause();
          window.modalWidths = [0, 0.25, 0.5, 0.75, 1].map(progress => {
            animation.currentTime = progress * options.duration;
            return this.getBoundingClientRect().width;
          });
          animation.currentTime = 0;
          animation.play();
        }
        return animation;
      };
    }""")

    # 1. Verify high-frequency Chats ('messages') is leftmost
    tabs = page.evaluate("""() => Array.from(document.querySelectorAll('#mobile-bottom-nav .mobile-bottom-tab')).map(b => b.dataset.mobileTab)""")
    assert tabs == ["messages", "contacts", "connect", "me"], f"Unexpected tab order: {tabs}"

    # 2. Verify zero overlap between .session-time and .session-inline-action-btn on mobile
    geom = page.evaluate("""() => {
      const row = document.querySelector('.session-item');
      const timeEl = row.querySelector('.session-time');
      const btnEl = row.querySelector('.session-inline-action-btn');
      const tr = timeEl.getBoundingClientRect();
      const br = btnEl.getBoundingClientRect();
      const separated = (br.right <= tr.left + 0.5) || (tr.right <= br.left + 0.5);
      return {
        timeLeft: tr.left,
        timeRight: tr.right,
        btnLeft: br.left,
        btnRight: br.right,
        btnWidth: br.width,
        separated,
        overflow: document.documentElement.scrollWidth - window.innerWidth
      };
    }""")
    assert geom["btnWidth"] > 0, f"Action button missing box: {geom}"
    assert geom["separated"], f"Time and action button overlap: {geom}"
    assert geom["overflow"] <= 1, f"Horizontal overflow on mobile list: {geom}"
    if shot_dir:
        page.screenshot(path=os.path.join(shot_dir, "mobile-messages-list.png"))

    # 3. Verify refactored Connect tab (unified hero card + "+ Add Computer" sheet, zero 3x duplicate labels)
    #    and verify Settings -> About houses the 4 flat node capability rows with clean back navigation
    page.click('#mobile-bottom-nav [data-mobile-tab="connect"]')
    page.wait_for_selector('[data-tab-panel="connect"] .connect-hero-card', timeout=6000)
    page.click('[data-tab-panel="connect"] [data-action="connect-toggle-add"]')
    page.wait_for_selector('[data-tab-panel="connect"] #connect-add-panel', timeout=6000)
    connect_check = page.evaluate("""() => {
      const panel = document.querySelector('[data-tab-panel="connect"]');
      const hatched = panel.querySelectorAll('.hg-hatch').length;
      const dashedEmpty = panel.querySelectorAll('.mobile-tab-empty').length;
      const quietEmpty = panel.querySelectorAll('.connect-lan-empty').length;
      const heroTitle = panel.querySelector('.connect-hero-title')?.textContent?.trim() || "";
      const devRows = Array.from(panel.querySelectorAll('.mobile-contact-row'));
      const firstTitle = devRows[0]?.querySelector('.mobile-contact-title')?.textContent?.trim() || "";
      const firstMeta = devRows[0]?.querySelector('.mobile-contact-meta')?.textContent?.trim() || "";
      const secondTitle = devRows[1]?.querySelector('.mobile-contact-title')?.textContent?.trim() || "";
      return {
        hatched, dashedEmpty, quietEmpty, heroTitle, firstTitle, firstMeta, secondTitle,
        overflow: document.documentElement.scrollWidth - window.innerWidth
      };
    }""")
    assert connect_check["hatched"] == 0, f"Connect tab should not render hatched header: {connect_check}"
    assert connect_check["dashedEmpty"] == 0 and connect_check["quietEmpty"] == 1, f"Expected quiet LAN empty row: {connect_check}"
    assert connect_check["firstTitle"] == "" and connect_check["secondTitle"] == "", f"Connect must not duplicate the device list: {connect_check}"
    assert page.locator('#device-switcher-trigger').is_visible()
    page.click('#device-switcher-trigger')
    switcher_text = page.locator('#device-switcher-popover').inner_text()
    assert 'tongli' in switcher_text and 'tonglideMacBook-Air' in switcher_text, f"Expected clean device names in the top switcher: {switcher_text}"
    page.click('#device-switcher-trigger')
    assert connect_check["overflow"] <= 1, f"Horizontal overflow on Connect tab: {connect_check}"
    if shot_dir:
        page.screenshot(path=os.path.join(shot_dir, "mobile-connect-tab.png"))

    page.click('#mobile-bottom-nav [data-mobile-tab="me"]')
    page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="about"]', timeout=6000)
    level1_rows = page.evaluate("""() => {
      const panel = document.querySelector('[data-tab-panel="me"]');
      const rows = Array.from(panel.querySelectorAll('.tg-settings-row'));
      return {
        count: rows.length,
        hasHatched: panel.querySelectorAll('.hg-hatch').length,
        overflow: document.documentElement.scrollWidth - window.innerWidth
      };
    }""")
    assert level1_rows["hasHatched"] == 0 and level1_rows["count"] <= 6, f"Expected clean WeChat-style Settings level 1: {level1_rows}"
    assert level1_rows["overflow"] <= 1, f"Horizontal overflow on Settings tab: {level1_rows}"
    page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="about"]')
    page.wait_for_selector('[data-tab-panel="me"] .connect-node-list .connect-node-cap', timeout=6000)
    about_nodes = page.evaluate("""() => document.querySelectorAll('[data-tab-panel="me"] .connect-node-list .connect-node-cap').length""")
    assert about_nodes == 4, f"Expected 4 flat node capability rows in Settings -> About, got: {about_nodes}"
    page.click('[data-tab-panel="me"] [data-action="me-subview-back"]')
    page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="about"]', timeout=6000)

    page.click('[data-tab-panel="me"] [data-action="open-perms"]')
    page.wait_for_selector(".perms-modal-card", timeout=5000)
    widths = page.evaluate("window.modalWidths")
    assert widths and widths[0] > 0 and len(set(widths)) == 1, f"Modal width changed during entry: {widths}"
    page.click('.modal-head [data-action="close-modals"]')
    page.wait_for_selector(".exiting-shade", state="detached", timeout=3000)
    motions = page.evaluate("window.motionLog")
    assert ["session-list-region", "", 110] in motions, motions
    assert ["session-list-region", "translate3d(12px, 0, 0)", 190] in motions, motions
    assert ["session-list-region", "translate3d(-12px, 0, 0)", 190] in motions, motions
    page.emulate_media(reduced_motion="reduce")
    page.evaluate("window.motionLog = []")
    page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="about"]')
    page.click('[data-tab-panel="me"] [data-action="me-subview-back"]')
    assert page.evaluate("window.motionLog.length") == 0
    assert page.evaluate("""() => ["fast", "base", "nav"].every(k =>
      parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--motion-" + k)) === 0)""")
    page.emulate_media(reduced_motion="no-preference")

    # 4. Open session and verify [SKILL REFERENCES] is encapsulated at bottom of user bubble while user text comes first
    page.click('#mobile-bottom-nav [data-mobile-tab="messages"]')
    page.wait_for_selector('.session-item', timeout=6000)
    page.click('.session-item')
    page.wait_for_selector('.turn-user-bubble .turn-user-skills-block', timeout=10000)
    skill_check = page.evaluate("""() => {
      const bubble = document.querySelector('.turn-user-bubble');
      const body = bubble.querySelector('.turn-user-body');
      const block = bubble.querySelector('.turn-user-skills-block');
      const chip = bubble.querySelector('.turn-user-skill-chip');
      const bodyRect = body.getBoundingClientRect();
      const blockRect = block.getBoundingClientRect();
      return {
        collapsed: bubble.classList.contains('is-collapsed'),
        bodyText: body.textContent.trim(),
        chipText: chip?.textContent?.trim() || "",
        blockOpenBefore: block.hasAttribute('open'),
        bodyAboveBlock: bodyRect.bottom <= blockRect.top + 2,
        containsRawHeaderInBody: body.textContent.includes('[SKILL REFERENCES]')
      };
    }""")
    assert not skill_check["collapsed"], f"Short user prompt should not auto-collapse due to skill block: {skill_check}"
    assert skill_check["bodyText"] == "注意到界面重叠，然后高频的聊天要往左放。", f"Unexpected body text: {skill_check}"
    assert skill_check["chipText"] == "/ui-frontend", f"Unexpected skill chip: {skill_check}"
    assert not skill_check["blockOpenBefore"], f"Skill block should be collapsed by default: {skill_check}"
    assert skill_check["bodyAboveBlock"], f"User text must render above skill block: {skill_check}"
    assert not skill_check["containsRawHeaderInBody"], f"Raw [SKILL REFERENCES] leaked into body: {skill_check}"
    if shot_dir:
        page.screenshot(path=os.path.join(shot_dir, "mobile-skill-bubble.png"))

    # Expand skill block on click
    page.click('.turn-user-skills-summary')
    expanded_ok = page.evaluate("""() => {
      const block = document.querySelector('.turn-user-skills-block');
      const pathText = block.querySelector('.turn-user-skill-item-path')?.textContent || "";
      return block.hasAttribute('open') && pathText.includes('SKILL.md');
    }""")
    assert expanded_ok, "Clicking skill block summary must expand SKILL.md details"
    assert len(errors) == 0, f"Console page errors: {errors}"
    browser.close()
`;

  const args = pyBin === "py" ? ["-3", "-c", pyScript, origin, secret, shotDir] : ["-c", pyScript, origin, secret, shotDir];
  try {
    const res = await new Promise((resolve) => {
      const child = spawn(pyBin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d.toString()));
      child.stderr.on("data", (d) => (err += d.toString()));
      child.on("close", (code) => resolve({ code, out, err }));
    });
    assert.equal(res.code, 0, `Playwright test failed:\nSTDOUT:\n${res.out}\nSTDERR:\n${res.err}`);
  } finally {
    server.close();
    try {
      await router.close?.();
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
