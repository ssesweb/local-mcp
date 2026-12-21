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
      const rel = specifier.slice("/assets/".length);
      if (rel === "copy.js") {
        return {
          shortCircuit: true,
          url: new URL("../../src/ui/copy.js", import.meta.url).href,
        };
      }
      return {
        shortCircuit: true,
        url: new URL(`../../src/ui/public/${rel}`, import.meta.url).href,
      };
    }
    return nextResolve(specifier, context);
  },
});

const {
  buildEngineIconSpriteMarkup,
  ENGINE_ICON_COUNT,
  ENGINE_ICON_SPRITE_ID,
  getEngineIconSpec,
  hasKnownEngineIcon,
  renderEngineIconMarkup,
  resolveEngineIconId,
} = await import("../../src/ui/public/engine-icons.js");
const { renderMobileContactsTabMarkup } = await import("../../src/ui/public/mobile-tabs-module.js");
const { renderRoomModalsMarkup } = await import("../../src/ui/public/room-side-module.js");

import { ACP_AGENT_CATALOG } from "../../src/agents/acp-registry.js";
import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import { UI_COPY } from "../../src/ui/copy.js";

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

test("engine-icons covers all LocalMCP ACP/ecosystem engines, aliases, clean sprite symbols, and fallback", () => {
  assert.ok(ENGINE_ICON_COUNT >= 67, `Expected >= 67 offline engine icons, got ${ENGINE_ICON_COUNT}`);

  const copyIds = Object.keys(UI_COPY.engines).filter((k) => !["all", "agents", "custom"].includes(k));
  const acpIds = ACP_AGENT_CATALOG.map((e) => e.engine);
  const acpAliases = ACP_AGENT_CATALOG.flatMap((e) => e.aliases || []);
  const allKnown = new Set([...copyIds, ...acpIds, ...acpAliases, "minimax-design", "aider", "iflow", "codebuddy"]);

  const missing = [...allKnown].filter((id) => !hasKnownEngineIcon(id));
  assert.deepEqual(missing, [], `All LocalMCP engine IDs & aliases must resolve to known brand icons`);

  assert.equal(resolveEngineIconId("qwen-code"), "qwen");
  assert.equal(resolveEngineIconId("factory-droid"), "factory");
  assert.equal(resolveEngineIconId("github-copilot-cli"), "copilot");
  assert.equal(resolveEngineIconId("traecli"), "trae");
  assert.equal(resolveEngineIconId("roo"), "roocode");
  assert.equal(resolveEngineIconId("kilo"), "kilocode");
  assert.equal(resolveEngineIconId("omp"), "ohmypi");
  assert.equal(resolveEngineIconId("minimax-code"), "minimax");
  assert.equal(resolveEngineIconId("mistral-vibe"), "mistral");
  assert.equal(resolveEngineIconId("grok-bot"), "grokbot");
  assert.equal(resolveEngineIconId("unknown-custom-engine-xyz"), "fallback");
  assert.equal(hasKnownEngineIcon("unknown-custom-engine-xyz"), false);

  const fallbackHtml = renderEngineIconMarkup("unknown-custom-engine-xyz", { size: 15 });
  assert.match(fallbackHtml, /class="engine-brand-icon is-mono is-fallback"/);
  assert.match(fallbackHtml, /data-engine-icon="fallback"/);
  assert.match(fallbackHtml, /<use href="#lmcp-eng-fallback"><\/use>/);

  const sprite = buildEngineIconSpriteMarkup();
  assert.match(sprite, new RegExp(`id="${ENGINE_ICON_SPRITE_ID}"`));
  assert.match(sprite, /<symbol id="lmcp-eng-antigravity"/);
  assert.match(sprite, /<symbol id="lmcp-eng-codex"/);
  assert.match(sprite, /<symbol id="lmcp-eng-claude"/);
  assert.match(sprite, /<symbol id="lmcp-eng-opencode"/);
  assert.match(sprite, /<symbol id="lmcp-eng-fallback"/);

  // Every <symbol> body must be free of duplicate id="..." attributes (masks/gradients live in shared <defs>).
  for (const m of sprite.matchAll(/<symbol\b[^>]*>([\s\S]*?)<\/symbol>/g)) {
    assert.doesNotMatch(m[1], /\bid="/, "Symbol body must not contain raw id attributes");
  }

  // Monochrome icons keep adaptive currentColor.
  assert.equal(getEngineIconSpec("opencode").isMono, true);
  assert.equal(getEngineIconSpec("cursor").isMono, false);
  assert.match(getEngineIconSpec("opencode").body, /currentColor/);
  for (const id of ["zcode", "grokbot", "workbuddy"]) {
    assert.match(getEngineIconSpec(id).body, /<image[^>]+href="data:image\/(?:png|svg\+xml);base64,/);
  }
  assert.notEqual(getEngineIconSpec("grokbot").body, getEngineIconSpec("grok").body);
  for (const id of ["easyclaw", "kimiclaw", "maxclaw", "gjc"]) {
    assert.match(getEngineIconSpec(id).body, /<image[^>]+href="data:image\/png;base64,/);
  }
});

test("Contacts and Group Member Picker render official engine brand icons and clean unknown fallback", () => {
  const contactsHtml = renderMobileContactsTabMarkup({
    engines: [
      { engine: "antigravity", available: true },
      { engine: "codex", available: true, canStopDesktop: true },
      { engine: "claude", available: false, canLaunch: true, installed: true },
      { engine: "my-custom-agent", available: true, installed: true },
    ],
    engineLabel: (e) => UI_COPY.engines[e] || e,
  });
  assert.match(contactsHtml, /mobile-contact-avatar is-engine-avatar[^>]*><span class="engine-brand-icon[^"]*" data-engine-icon="antigravity"/);
  assert.match(contactsHtml, /mobile-contact-avatar is-engine-avatar[^>]*><span class="engine-brand-icon[^"]*" data-engine-icon="codex"/);
  assert.match(contactsHtml, /mobile-contact-avatar is-engine-avatar[^>]*><span class="engine-brand-icon[^"]*" data-engine-icon="claude"/);
  assert.match(contactsHtml, /mobile-contact-avatar is-engine-avatar[^>]*><span class="engine-brand-icon[^"]*is-fallback[^"]*" data-engine-icon="fallback"/);
  assert.doesNotMatch(contactsHtml, /<span class="mobile-contact-avatar">(?:AN|CO|CL|MY)<\/span>/);

  const modalHtml = renderRoomModalsMarkup({
    state: {
      roomModal: "create-room",
      roomPickerDeviceId: "local",
      engines: [
        { engine: "codex", available: true },
        { engine: "opencode", available: true },
        { engine: "my-custom-agent", available: true },
      ],
      peers: [],
      projects: [],
    },
    engineLabel: (e) => UI_COPY.engines[e] || e,
  });
  assert.match(modalHtml, /room-picker-label"><span class="engine-brand-icon[^"]*" data-engine-icon="codex"/);
  assert.match(modalHtml, /room-picker-label"><span class="engine-brand-icon[^"]*" data-engine-icon="opencode"/);
  assert.match(modalHtml, /room-picker-label"><span class="engine-brand-icon[^"]*is-fallback[^"]*" data-engine-icon="fallback"/);
});

test("Playwright gate: composer model btn removes CPU icon, handoff/switchers render brand icons cleanly in light & dark themes", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-engine-icons-"));
  const homeDir = path.join(tmpRoot, "home");
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  const secret = "engine-icons-secret-2026";
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repoDir,
      ALLOW_AGENTS: "1",
      MCP_SERVER_NAME: "Icons-Test",
      DEVICE_ID: "win_icons_1",
    },
  });
  config.state.deviceId = "win_icons_1";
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

  const nowIso = new Date().toISOString();
  const mockSessions = [
    {
      id: "antigravity:sess-ag-1",
      sessionId: "sess-ag-1",
      engine: "antigravity",
      title: "Engine brand icons review",
      preview: "Checking official brand icons",
      cwd: repoDir,
      status: "ready",
      canReply: true,
      updatedAt: nowIso,
      usage: { model: "gemini-3.1-pro-high" },
    },
    {
      id: "codex:sess-cx-1",
      sessionId: "sess-cx-1",
      engine: "codex",
      title: "Codex verification run",
      preview: "All checks green",
      cwd: repoDir,
      status: "ready",
      canReply: true,
      updatedAt: nowIso,
      usage: { model: "gpt-5.4" },
    },
    {
      id: "claude:sess-cl-1",
      sessionId: "sess-cl-1",
      engine: "claude",
      title: "Claude code review",
      preview: "Reviewed module",
      cwd: repoDir,
      status: "ready",
      canReply: true,
      updatedAt: nowIso,
    },
    {
      id: "opencode:sess-oc-1",
      sessionId: "sess-oc-1",
      engine: "opencode",
      title: "OpenCode monochrome check",
      preview: "Dark & light mode",
      cwd: repoDir,
      status: "ready",
      canReply: true,
      updatedAt: nowIso,
    },
    {
      id: "my-custom-engine:sess-custom-1",
      sessionId: "sess-custom-1",
      engine: "my-custom-engine",
      title: "Unknown custom engine fallback",
      preview: "Fallback icon check",
      cwd: repoDir,
      status: "ready",
      canReply: true,
      updatedAt: nowIso,
    },
  ];

  const mockEngines = [
    { engine: "antigravity", available: true, cliReady: true, running: true, transport: "native" },
    { engine: "codex", available: true, cliReady: true, running: true, transport: "rpc" },
    { engine: "claude", available: true, cliReady: true, running: true, transport: "rpc" },
    { engine: "opencode", available: true, cliReady: true, running: true, transport: "acp" },
    { engine: "gemini", available: true, cliReady: true, running: true, transport: "acp" },
    { engine: "zcode", available: true, cliReady: true, running: true, transport: "zcode_cli" },
    { engine: "grokbot", available: true, cliReady: true, running: true, transport: "acp" },
    { engine: "workbuddy", available: true, cliReady: true, running: true, transport: "codebuddy_cli" },
    { engine: "my-custom-engine", available: true, cliReady: true, running: true, transport: "custom" },
  ];

  const mockModels = {
    antigravity: {
      defaultModel: "gemini-3.1-pro-high",
      models: [
        { id: "gemini-3.1-pro-high", label: "Gemini 3.1 Pro (High)" },
        { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      ],
      efforts: ["low", "medium", "high"],
    },
    codex: {
      defaultModel: "gpt-5.4",
      models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
      efforts: ["medium", "high"],
    },
    claude: {
      defaultModel: "claude-sonnet-4-6",
      models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }],
    },
    opencode: {
      defaultModel: "deepseek-chat",
      models: [{ id: "deepseek-chat", label: "DeepSeek Chat" }],
    },
    gemini: {
      defaultModel: "gemini-2.5-pro",
      models: [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" }],
    },
    "my-custom-engine": {
      defaultModel: "custom-v1",
      models: [{ id: "custom-v1", label: "Custom v1" }],
    },
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/api/ui/bootstrap" && req.method === "GET") {
      const detailId = String(reqUrl.searchParams.get("detailId") || "").trim();
      const autoDetail = reqUrl.searchParams.get("autoDetail") === "1";
      const targetId = detailId || (autoDetail ? mockSessions[0].id : "");
      const found = targetId ? mockSessions.find((s) => s.id === targetId) || mockSessions[0] : null;
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          authenticated: true,
          serverName: "Icons-Test",
          deviceId: "win_icons_1",
          sessions: mockSessions,
          engines: mockEngines,
          projects: [{ path: repoDir, name: "repo", sessionCount: mockSessions.length }],
          stats: { totalCount: mockSessions.length, runningCount: 0, waitingCount: 0 },
          capabilities: { agents: true, write: true, terminal: true, publicShare: true },
          rooms: [],
          pendingQuestions: [],
          pendingQuestionCount: 0,
          detail: found
            ? {
                ...found,
                messages: [
                  { id: "m1", role: "user", text: "Hello", createdAt: nowIso },
                  { id: "m2", role: "assistant", text: "Ready to verify icons.", createdAt: nowIso },
                ],
              }
            : null,
        })
      );
      return;
    }
    if (reqUrl.pathname === "/api/ui/sessions" && req.method === "GET") {
      const detailId = String(reqUrl.searchParams.get("detail") || "").trim();
      if (detailId) {
        const found = mockSessions.find((s) => s.id === detailId) || mockSessions[0];
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: true,
            session: {
              ...found,
              messages: [
                { id: "m1", role: "user", text: "Hello", createdAt: nowIso },
                { id: "m2", role: "assistant", text: "Ready to verify icons.", createdAt: nowIso },
              ],
            },
          })
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          serverName: "Icons-Test",
          sessions: mockSessions,
          engines: mockEngines,
          projects: [{ path: repoDir, name: "repo", sessionCount: mockSessions.length }],
          stats: { totalCount: mockSessions.length, runningCount: 0, waitingCount: 0 },
          capabilities: { agents: true, write: true, terminal: true, publicShare: true },
        })
      );
      return;
    }
    if (reqUrl.pathname === "/api/ui/models" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, modelsByEngine: mockModels }));
      return;
    }
    if (reqUrl.pathname === "/api/ui/peers" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, self: { deviceId: "win_icons_1", alias: "LocalMCP", online: true, isSelf: true }, devices: [] }));
      return;
    }
    if (reqUrl.pathname === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }
    const handled = await uiRouter.handle(req, res, reqUrl);
    if (!handled && !res.writableEnded) {
      res.writeHead(404);
      res.end("not found");
    }
  });
  server.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (!uiRouter.handleUpgrade(req, socket, head, reqUrl)) socket.destroy();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const pyScriptPath = path.join(tmpRoot, "verify_engine_icons.py");

  const pyScript = `
import json, sys
from playwright.sync_api import sync_playwright

base_url = sys.argv[1]
secret = sys.argv[2]

def run_check(browser, vw, vh, theme):
    ctx = browser.new_context(viewport={"width": vw, "height": vh})
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)

    page.add_init_script(f"localStorage.setItem('lmcp_ui_theme', '{theme}'); localStorage.setItem('lmcp_ui_lang', 'zh'); window.WebSocket = class {{ constructor() {{ this.readyState = 3; setTimeout(() => this.onclose && this.onclose({{ code: 1000 }}), 10); }} close() {{}} send() {{}} addEventListener() {{}} removeEventListener() {{}} }};")
    page.goto(f"{base_url}/remote/chat?secret-key={secret}", wait_until="domcontentloaded", timeout=30000)
    try:
        page.wait_for_selector(".session-item", timeout=10000)
    except Exception as exc:
        dbg = page.evaluate("() => ({ url: location.href, hasAuth: !!document.querySelector('.auth-card'), items: document.querySelectorAll('.session-item').length, text: document.body.innerText.slice(0, 400), errs: window.__dbgErrs || [] })")
        raise AssertionError(f"session-item not visible ({vw}x{vh} {theme}): {dbg} errors={errors}") from exc
    page.wait_for_timeout(450)

    # 1. Verify sprite mounted once and session list renders real brand icons + fallback
    list_info = page.evaluate("""() => {
      const sprites = document.querySelectorAll('#lmcp-engine-icon-sprite');
      const sessionIcons = Array.from(document.querySelectorAll('.session-item .session-engine .engine-brand-icon')).map(el => ({
        engine: el.getAttribute('data-engine-icon'),
        isFallback: el.classList.contains('is-fallback'),
        hasSvg: Boolean(el.querySelector('svg')),
        useHref: el.querySelector('use')?.getAttribute('href') || '',
        w: Math.round(el.getBoundingClientRect().width),
        h: Math.round(el.getBoundingClientRect().height),
      }));
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      return {
        theme: document.documentElement.getAttribute('data-theme'),
        spriteCount: sprites.length,
        symbolCount: document.querySelectorAll('#lmcp-engine-icon-sprite symbol').length,
        sessionIcons,
        overflow,
      };
    }""")
    assert list_info["spriteCount"] == 1, f"Expected 1 icon sprite, got {list_info}"
    assert list_info["symbolCount"] >= 68, f"Expected >=68 symbols, got {list_info['symbolCount']}"
    assert list_info["overflow"] <= 1, f"Overflow on list ({vw}x{vh} {theme}): {list_info['overflow']}"
    engines_seen = {x["engine"] for x in list_info["sessionIcons"]}
    for req_eng in ("antigravity", "codex", "claude", "opencode", "fallback"):
        assert req_eng in engines_seen, f"Missing {req_eng} in session list icons: {list_info['sessionIcons']}"
    for icon in list_info["sessionIcons"]:
        assert icon["hasSvg"] and icon["useHref"].startswith("#lmcp-eng-"), f"Invalid icon markup: {icon}"
        assert icon["w"] >= 14 and icon["h"] >= 14, f"Collapsed session icon size: {icon}"

    # 2. Open Antigravity session and verify header + composer model button
    page.locator(".session-item[data-id='antigravity:sess-ag-1']").click()
    page.wait_for_selector("#composer-form .composer-model-btn", timeout=10000)
    page.wait_for_timeout(350)

    detail_info = page.evaluate("""() => {
      const btn = document.querySelector('#composer-form .composer-model-btn');
      const btnHtml = btn ? btn.innerHTML : '';
      const hasCpuSvg = btnHtml.includes('rect x="4" y="4" width="16" height="16"') || btnHtml.includes('M12 20v2');
      const directSvgsBeforeText = [];
      if (btn) {
        for (const ch of btn.children) {
          if (ch.classList.contains('composer-model-btn-text')) break;
          if (ch.tagName.toLowerCase() === 'svg' || ch.querySelector('svg')) directSvgsBeforeText.push(ch.outerHTML);
        }
      }
      const headerIcon = document.querySelector('.detail-sub-engine .engine-brand-icon');
      const headerRect = headerIcon ? headerIcon.getBoundingClientRect() : null;
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      return {
        hasCpuSvg,
        directSvgsBeforeTextCount: directSvgsBeforeText.length,
        btnText: btn?.querySelector('.composer-model-btn-text')?.textContent?.trim() || '',
        headerEngine: headerIcon?.getAttribute('data-engine-icon') || '',
        headerW: headerRect ? Math.round(headerRect.width) : 0,
        headerH: headerRect ? Math.round(headerRect.height) : 0,
        overflow,
      };
    }""")
    assert not detail_info["hasCpuSvg"], f"Composer model btn must NOT render CPU icon: {detail_info}"
    assert detail_info["directSvgsBeforeTextCount"] == 0, f"Composer model btn should have no leading SVG in normal mode: {detail_info}"
    assert detail_info["headerEngine"] == "antigravity" and detail_info["headerW"] >= 14, f"Missing header brand icon: {detail_info}"
    assert detail_info["overflow"] <= 1, f"Overflow on detail ({vw}x{vh} {theme}): {detail_info['overflow']}"

    # 3. Open composer model popover -> verify cross-engine handoff brand icons (no raw '↪ ')
    page.locator("#composer-form .composer-model-btn").click()
    page.wait_for_selector('[data-combo-popover="composer-model"] .composer-cross-engine-section', timeout=6000)
    page.wait_for_timeout(200)

    handoff_info = page.evaluate("""() => {
      const items = Array.from(document.querySelectorAll('[data-combo-popover="composer-model"] .composer-cross-engine-item')).map(btn => ({
        engine: btn.getAttribute('data-engine'),
        iconEngine: btn.querySelector('.engine-brand-icon')?.getAttribute('data-engine-icon') || '',
        iconW: Math.round(btn.querySelector('.engine-brand-icon')?.getBoundingClientRect().width || 0),
        text: btn.querySelector('.combo-item-name')?.textContent?.trim() || '',
      }));
      const pop = document.querySelector('[data-combo-popover="composer-model"]');
      const popRect = pop ? pop.getBoundingClientRect() : null;
      return { items, popRight: popRect ? popRect.right : 0, vw: window.innerWidth };
    }""")
    assert len(handoff_info["items"]) >= 3, f"Expected cross-engine handoff items: {handoff_info}"
    for it in handoff_info["items"]:
        assert not it["text"].startswith("↪"), f"Handoff item must not use raw arrow prefix: {it}"
        assert it["iconEngine"] and it["iconW"] >= 14, f"Handoff item missing brand icon: {it}"
    assert handoff_info["popRight"] <= handoff_info["vw"] + 2, f"Popover overflows viewport: {handoff_info}"

    # 4. Arm Codex handoff -> verify composer model button renders Codex brand icon without CPU icon or '↪ '
    page.locator('[data-combo-popover="composer-model"] .composer-cross-engine-item[data-engine="codex"]').click()
    page.wait_for_selector('#composer-form .composer-model-btn.is-handoff-armed', timeout=5000)
    page.wait_for_timeout(150)

    armed_info = page.evaluate("""() => {
      const btn = document.querySelector('#composer-form .composer-model-btn.is-handoff-armed');
      const icon = btn?.querySelector('.engine-brand-icon');
      const text = btn?.querySelector('.composer-model-btn-text')?.textContent?.trim() || '';
      const hasCpuSvg = (btn?.innerHTML || '').includes('rect x="4" y="4" width="16" height="16"');
      return {
        iconEngine: icon?.getAttribute('data-engine-icon') || '',
        iconW: Math.round(icon?.getBoundingClientRect().width || 0),
        text,
        hasCpuSvg,
      };
    }""")
    assert not armed_info["hasCpuSvg"], f"Armed handoff btn must not have CPU icon: {armed_info}"
    assert armed_info["iconEngine"] == "codex" and armed_info["iconW"] >= 14, f"Armed handoff btn must show Codex brand icon: {armed_info}"
    assert not armed_info["text"].startswith("↪"), f"Armed handoff btn text must not have raw arrow prefix: {armed_info}"

    # 5. Open Draft / New Session -> verify draft engine selector & dropdown brand icons (known + fallback)
    if vw >= 640:
        page.locator('[data-action="open-create"]').first.click()
    else:
        page.locator('.detail-header-actions [data-action="open-create"]').first.click()
    page.wait_for_selector('#composer-form .composer-engine-btn', timeout=8000)
    page.wait_for_timeout(200)

    draft_btn_info = page.evaluate("""() => {
      const btn = document.querySelector('#composer-form .composer-engine-btn');
      const icon = btn?.querySelector('.engine-brand-icon');
      return {
        iconEngine: icon?.getAttribute('data-engine-icon') || '',
        iconW: Math.round(icon?.getBoundingClientRect().width || 0),
      };
    }""")
    assert draft_btn_info["iconEngine"] and draft_btn_info["iconW"] >= 14, f"Draft engine btn must show brand icon: {draft_btn_info}"

    page.locator('#composer-form .composer-engine-btn').click()
    page.wait_for_selector('[data-combo-popover="draft-engine"] .combo-item', timeout=6000)
    draft_list_info = page.evaluate("""() => {
      return Array.from(document.querySelectorAll('[data-combo-popover="draft-engine"] .combo-item')).map(btn => ({
        engine: btn.getAttribute('data-engine'),
        iconEngine: btn.querySelector('.engine-brand-icon')?.getAttribute('data-engine-icon') || '',
        isFallback: Boolean(btn.querySelector('.engine-brand-icon.is-fallback')),
        iconW: Math.round(btn.querySelector('.engine-brand-icon')?.getBoundingClientRect().width || 0),
      }));
    }""")
    assert len(draft_list_info) >= 5, f"Expected draft engine dropdown items: {draft_list_info}"
    assert any(x["engine"] == "my-custom-engine" and x["isFallback"] for x in draft_list_info), f"Unknown engine must use fallback icon: {draft_list_info}"
    for it in draft_list_info:
        assert it["iconEngine"] and it["iconW"] >= 14, f"Draft dropdown item missing brand icon: {it}"

    # 6. Pixel-verify that <use href="#lmcp-eng-antigravity">, codex, and opencode paint visible non-flat pixels
    page.locator('[data-combo-popover="draft-engine"]').evaluate("""async el => {
      await Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {})));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }""")
    ag_icon_loc = page.locator('[data-combo-popover="draft-engine"] .combo-item[data-engine="antigravity"] .engine-brand-icon').first
    cx_icon_loc = page.locator('[data-combo-popover="draft-engine"] .combo-item[data-engine="codex"] .engine-brand-icon').first
    oc_icon_loc = page.locator('[data-combo-popover="draft-engine"] .combo-item[data-engine="opencode"] .engine-brand-icon').first
    ag_png = ag_icon_loc.screenshot()
    cx_png = cx_icon_loc.screenshot()
    oc_png = oc_icon_loc.screenshot()
    assert len(ag_png) > 150, f"Antigravity rendered icon PNG looks blank ({len(ag_png)} bytes)"
    assert len(cx_png) > 150, f"Codex rendered icon PNG looks blank ({len(cx_png)} bytes)"
    assert len(oc_png) > 90, f"OpenCode rendered icon PNG looks blank ({len(oc_png)} bytes)"
    assert ag_png != cx_png and cx_png != oc_png, "Distinct engines must paint distinct icon bitmaps"
    for engine in ('zcode', 'grokbot', 'workbuddy'):
        icon = page.locator(f'[data-combo-popover="draft-engine"] .combo-item[data-engine="{engine}"] .engine-brand-icon').first
        assert icon.count() == 1, f"Missing {engine} in draft engine menu"
        assert len(icon.screenshot()) > 100, f"{engine} icon appears blank"

    assert not errors, f"Console/page errors ({vw}x{vh} {theme}): {errors}"
    ctx.close()
    return {"vw": vw, "vh": vh, "theme": theme, "agPngBytes": len(ag_png), "cxPngBytes": len(cx_png), "ocPngBytes": len(oc_png), "handoffCount": len(handoff_info["items"])}

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    results = []
    for vw, vh in [(375, 812), (1440, 900)]:
        for theme in ("light", "dark"):
            results.append(run_check(browser, vw, vh, theme))
    browser.close()
    print(json.dumps({"ok": True, "results": results}))
`;

  writeFileSync(pyScriptPath, pyScript, "utf8");
  try {
    const res = await runPythonAsync(pyBin, [pyScriptPath, baseUrl, secret], 120000);
    assert.equal(
      res.status,
      0,
      `Playwright engine icons verification failed (exit=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
    );
    const parsed = JSON.parse(String(res.stdout || "{}").trim().split(/\r?\n/).pop() || "{}");
    assert.equal(parsed.ok, true);
    assert.equal(parsed.results.length, 4);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
