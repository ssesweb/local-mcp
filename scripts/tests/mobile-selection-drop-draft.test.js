import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import {
  computeSelectionBarPosition,
  computeTextLineRangeFromOffsets,
  formatChatQuoteSnippet,
  formatSidebarAskSnippet,
  resolveSelectionActions,
} from "../../src/ui/public/selection-toolbar.js";
import {
  base64ToFile,
  extractNativeDropPayload,
  shouldRouteDropDirectly,
} from "../../src/ui/public/drop-intake.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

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

function runPythonAsync(bin, args, timeoutMs = 110000) {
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

test("selection-toolbar pure logic resolves context actions, positions safely, and formats sidebar ask snippets", () => {
  // Chat timeline: Copy + Quote when replyable, Copy only when read-only
  assert.deepEqual(
    resolveSelectionActions({ contextKind: "timeline", editable: false, collapsed: false, canReply: true }),
    ["copy", "quote"]
  );
  assert.deepEqual(
    resolveSelectionActions({ contextKind: "timeline", editable: false, collapsed: false, canReply: false }),
    ["copy"]
  );

  // Right sidebar: Copy + Ask
  assert.deepEqual(
    resolveSelectionActions({ contextKind: "sidebar", editable: false, collapsed: false, canAsk: true }),
    ["copy", "ask"]
  );

  // Editable textarea: selected -> Copy / Cut / Paste / Select All; collapsed -> Paste / Select All
  assert.deepEqual(
    resolveSelectionActions({ editable: true, collapsed: false, hasClipboard: true, isFullySelected: false, canSelectAll: true }),
    ["copy", "cut", "paste", "select-all"]
  );
  assert.deepEqual(
    resolveSelectionActions({ editable: true, collapsed: true, hasClipboard: true, canSelectAll: true }),
    ["paste", "select-all"]
  );
  assert.deepEqual(
    resolveSelectionActions({ editable: true, collapsed: true, hasClipboard: false, canSelectAll: false }),
    []
  );

  // Position flips below when selection sits near top edge, and clamps horizontally inside 375px screen
  const posNearTop = computeSelectionBarPosition({
    anchorRect: { left: 10, top: 48, right: 90, bottom: 72, width: 80, height: 24 },
    barWidth: 220,
    barHeight: 40,
    viewportWidth: 375,
    viewportHeight: 812,
    safeTop: 46,
    isTouch: true,
  });
  assert.equal(posNearTop.placement, "below");
  assert.ok(posNearTop.left >= 8 && posNearTop.left + 220 <= 375 - 8);
  assert.ok(posNearTop.top >= 72 + 28);

  // Line range computation from character offsets
  const lines = computeTextLineRangeFromOffsets("a\nb\nc\nd", 2, 5, 10);
  assert.deepEqual(lines, { startLine: 11, endLine: 12 });

  // Formatting helpers
  assert.equal(formatChatQuoteSnippet("line1\nline2"), "> line1\n> line2\n\n");
  assert.equal(
    formatSidebarAskSnippet({
      text: "const x = 1;",
      sourceKind: "file",
      filePath: "src/app.js",
      startLine: 12,
      endLine: 14,
      lang: "js",
    }),
    "`@src/app.js:L12-L14`\n```js\nconst x = 1;\n```\n\n"
  );
  assert.match(formatSidebarAskSnippet({ text: "Error: ENOENT", sourceKind: "shell" }), /^`\[Terminal\]`/);
  assert.match(formatSidebarAskSnippet({ text: "+added line", sourceKind: "diff" }), /^`\[Diff\]`/);
});

test("drop-intake pure logic converts native base64 drops and routes inside vs outside active sessions", () => {
  const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
  const file = base64ToFile(pngB64, "vivo-shot.png", "image/png");
  assert.ok(file);
  assert.equal(file.name, "vivo-shot.png");
  assert.equal(file.type, "image/png");
  assert.ok(file.size > 0);

  const parsed = extractNativeDropPayload({
    files: [{ name: "shot.png", mimeType: "image/png", base64: pngB64 }],
    texts: ["  hello from vivo  "],
    skippedLarge: 0,
  });
  assert.equal(parsed.files.length, 1);
  assert.deepEqual(parsed.texts, ["hello from vivo"]);

  // Mobile on session list tab -> must NOT route directly (must open picker)
  assert.equal(
    shouldRouteDropDirectly({
      isPhone: true,
      mobileDetailOpen: false,
      activeDetail: { id: "codex:s1", canReply: true },
      canAgents: true,
      hasFiles: true,
    }),
    false
  );
  // Mobile inside active replyable chat -> routes directly
  assert.equal(
    shouldRouteDropDirectly({
      isPhone: true,
      mobileDetailOpen: true,
      rightPanelOpen: false,
      activeDetail: { id: "codex:s1", canReply: true },
      canAgents: true,
      hasFiles: true,
    }),
    true
  );
  // Desktop with no active replyable session -> opens picker
  assert.equal(
    shouldRouteDropDirectly({
      isPhone: false,
      activeDetail: null,
      canAgents: true,
      hasFiles: true,
    }),
    false
  );
  // Group room: text drops directly, image drops open target picker
  assert.equal(
    shouldRouteDropDirectly({
      isPhone: false,
      activeRoomId: "room_1",
      canAgents: true,
      hasFiles: false,
      hasTexts: true,
    }),
    true
  );
  assert.equal(
    shouldRouteDropDirectly({
      isPhone: false,
      activeRoomId: "room_1",
      canAgents: true,
      hasFiles: true,
      hasTexts: false,
    }),
    false
  );
});

test("selection toolbar rejects stale clipboard snapshots while preserving long-press editing", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python Playwright is unavailable");
    return;
  }
  const source = readFileSync(path.join(REPO_ROOT, "src/ui/public/selection-toolbar.js"));
  const server = http.createServer((req, res) => {
    if (req.url === "/selection-toolbar.js") {
      res.writeHead(200, { "content-type": "text/javascript" }).end(source);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end('<textarea id="composer-input"></textarea><div id="selection-float-bar" hidden></div>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const script = `
import json, sys
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    browser = None
    for channel in ('msedge', 'chrome', None):
        try:
            browser = p.chromium.launch(channel=channel, headless=True) if channel else p.chromium.launch(headless=True)
            break
        except Exception:
            pass
    if not browser:
        print('NO_BROWSER')
        sys.exit(0)
    page = browser.new_page(viewport={'width': 375, 'height': 812})
    page.goto(sys.argv[1])
    result = page.evaluate("""async () => {
      const { createSelectionToolbarController } = await import('/selection-toolbar.js');
      const state = { copies: [], mode: 'immediate', pendingCopy: null, pendingRead: null };
      const ctl = createSelectionToolbarController({
        isTouchLike: () => true, hasNativeClipboard: () => true,
        copyText: text => { state.copies.push(text); return state.mode === 'delayed' ? new Promise(resolve => { state.pendingCopy = resolve; }) : Promise.resolve(true); },
        readClipboardText: () => state.mode === 'delayed' ? new Promise(resolve => { state.pendingRead = resolve; }) : Promise.resolve('beta'),
      });
      ctl.bind();
      const ta = document.getElementById('composer-input');
      const bar = document.getElementById('selection-float-bar');
      const open = (value, start, end) => {
        ta.value = value; ta.focus(); ta.setSelectionRange(start, end);
        ta.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      };
      const click = name => { const button = bar.querySelector('[data-selection-action="' + name + '"]'); if (!button || bar.hidden) throw Error('missing action ' + name); button.click(); };
      const tick = () => new Promise(resolve => setTimeout(resolve, 0));
      const checks = {};

      open('> Here is a' + String.fromCharCode(10, 10), 0, 13);
      ta.value = 'alpha beta gamma'; ta.setSelectionRange(6, 10);
      click('cut'); await tick();
      checks.changedSelection = { value: ta.value, copied: state.copies.at(-1) };

      open('> Here is a' + String.fromCharCode(10, 10), 0, 13);
      ta.value = 'alpha beta gamma'; ta.setSelectionRange(6, 10);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      checks.inputHidesOldMenu = bar.hidden;
      open(ta.value, 6, 10); click('cut'); await tick();
      checks.normalCut = { value: ta.value, copied: state.copies.at(-1) };

      state.mode = 'delayed'; open('alpha beta gamma', 6, 10); click('cut');
      ta.value = 'user changed text'; ta.setSelectionRange(2, 2); ta.dispatchEvent(new Event('input', { bubbles: true }));
      state.pendingCopy(true); await tick(); checks.changedValueDuringCut = ta.value;

      open('alpha beta gamma', 6, 10); click('cut'); ta.setSelectionRange(0, 5);
      state.pendingCopy(true); await tick(); checks.changedSelectionDuringCut = ta.value;

      open('alpha beta gamma', 6, 10); click('cut');
      ta.value = 'temporary draft'; ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.value = 'alpha beta gamma'; ta.setSelectionRange(6, 10); ta.dispatchEvent(new Event('input', { bubbles: true }));
      state.pendingCopy(true); await tick(); checks.changedAndRestoredDuringCut = ta.value;

      open('alpha beta gamma', 6, 10); click('paste'); ta.setSelectionRange(0, 0);
      state.pendingRead('X'); await tick(); checks.changedSelectionDuringPaste = ta.value;

      open('alpha beta gamma', 6, 10); click('paste'); ta.value = 'new draft'; ta.dispatchEvent(new Event('input', { bubbles: true }));
      state.pendingRead('X'); await tick(); checks.changedValueDuringPaste = ta.value;

      state.mode = 'immediate'; open('alpha  gamma', 6, 6); click('paste'); await tick(); checks.normalCollapsedPaste = ta.value;
      state.mode = 'delayed'; open('alpha beta gamma', 6, 10); click('cut');
      const replacement = ta.cloneNode(); replacement.value = 'replacement draft'; ta.replaceWith(replacement);
      state.pendingCopy(true); await tick(); checks.replacedInput = { oldValue: ta.value, newValue: replacement.value };
      return checks;
    }""")
    assert result['changedSelection'] == {'value': 'alpha  gamma', 'copied': 'beta'}, result
    assert result['inputHidesOldMenu'] is True, result
    assert result['normalCut'] == {'value': 'alpha  gamma', 'copied': 'beta'}, result
    assert result['changedValueDuringCut'] == 'user changed text', result
    assert result['changedSelectionDuringCut'] == 'alpha beta gamma', result
    assert result['changedAndRestoredDuringCut'] == 'alpha beta gamma', result
    assert result['changedSelectionDuringPaste'] == 'alpha beta gamma', result
    assert result['changedValueDuringPaste'] == 'new draft', result
    assert result['normalCollapsedPaste'] == 'alpha beta gamma', result
    assert result['replacedInput'] == {'oldValue': 'alpha beta gamma', 'newValue': 'replacement draft'}, result
    print('SELECTION_SNAPSHOT_OK ' + json.dumps(result, ensure_ascii=False))
    browser.close()
`;
  const result = await runPythonAsync(pyBin, ["-c", script, origin]);
  assert.equal(result.status, 0, `Selection snapshot browser regression failed:\n${result.stderr}\n${result.stdout}`);
  if (result.stdout.includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "No browser available");
    return;
  }
  assert.match(result.stdout, /SELECTION_SNAPSHOT_OK/);
});

test("Android shell Kotlin contract suppresses native floating ActionMode safely and bridges clipboard + cross-app drag-drop", () => {
  const mainKt = readFileSync(path.join(REPO_ROOT, "android/app/src/main/java/net/localmcp/mobile/MainActivity.kt"), "utf8");
  const bridgeKt = readFileSync(path.join(REPO_ROOT, "android/app/src/main/java/net/localmcp/mobile/MobileBridge.kt"), "utf8");

  // Native ActionMode suppression keeps selection handles alive (never calls mode.finish())
  assert.match(mainKt, /SuppressNativeActionModeCallback/);
  assert.match(mainKt, /override fun startActionMode\(callback: ActionMode\.Callback\?, type: Int\)/);
  assert.match(mainKt, /override fun onActionModeStarted\(mode: ActionMode\?\)/);
  assert.match(mainKt, /ActionMode\.TYPE_FLOATING/);
  assert.doesNotMatch(mainKt, /mode\.finish\(\)/);

  // Native ClipboardManager bridge avoids reading primaryClip inside hasClipboardText (Android 12+ paste toast hygiene)
  assert.match(mainKt, /override fun onWriteClipboardText\(/);
  assert.match(mainKt, /override fun onHasClipboardText\(/);
  assert.match(mainKt, /primaryClipDescription/);
  assert.match(mainKt, /override fun onReadClipboardText\(/);

  // Native cross-app Drag & Drop (vivo / Android split-screen / drag tray) with content:// permission request
  assert.match(mainKt, /setOnDragListener/);
  assert.match(mainKt, /requestDragAndDropPermissions\(event\)/);
  assert.match(mainKt, /__lmcpOnNativeDragState/);
  assert.match(mainKt, /__lmcpOnNativeDropReady/);
  assert.match(mainKt, /consumePendingNativeDropJson/);

  for (const fn of ["writeClipboardText", "hasClipboardText", "readClipboardText", "consumePendingNativeDropJson"]) {
    assert.match(bridgeKt, new RegExp(`fun\\s+${fn}\\s*\\(`), `MobileBridge missing ${fn}()`);
  }
});

test("Playwright E2E: mobile custom selection toolbar (timeline/composer/sidebar), full-pane & out-of-session drop picker, and inline draft session with image upload", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python Playwright not available");
    return;
  }

  const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lmcp-sel-drop-draft-")));
  const home = path.join(tmpRoot, "home");
  const workspace = path.join(tmpRoot, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(
    path.join(workspace, "demo.js"),
    "export function greet(name) {\n  const msg = `Hello ${name}`;\n  return msg;\n}\n",
    "utf8"
  );

  const secret = "sel-drop-draft-secret-2026";
  const config = createRuntimeConfig({
    cwd: workspace,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "local",
      MCP_SERVER_NAME: "SelDropHost",
      LOCAL_CONTROL_ROOTS: workspace,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });

  // Seed an existing Codex session & local models_cache.json on disk
  const existingSid = "11111111-2222-4333-8444-555555555555";
  const existingSessionKey = `codex:${existingSid}`;
  const codexRoot = path.join(home, ".codex");
  const codexSessDir = path.join(codexRoot, "sessions", "2026", "12", "15");
  mkdirSync(codexSessDir, { recursive: true });
  writeFileSync(
    path.join(codexRoot, "models_cache.json"),
    JSON.stringify({
      models: [
        {
          slug: "gpt-5.4",
          display_name: "GPT-5.4",
          visibility: "list",
          supported_reasoning_levels: ["low", "medium", "high"],
          default_reasoning_level: "medium",
        },
        {
          slug: "gpt-5.4-mini",
          display_name: "GPT-5.4 Mini",
          visibility: "list",
          supported_reasoning_levels: ["low", "medium"],
          default_reasoning_level: "medium",
        },
      ],
    }),
    "utf8"
  );
  const ts1 = "2026-12-15T13:00:00.000Z";
  const ts2 = "2026-12-15T13:00:02.000Z";
  const assistantParagraph = "Here is a selectable assistant paragraph for copy and quote testing.";
  writeFileSync(
    path.join(codexSessDir, `rollout-2026-12-15T21-00-00-${existingSid}.jsonl`),
    [
      JSON.stringify({ timestamp: ts1, type: "session_meta", payload: { id: existingSid, timestamp: ts1, cwd: workspace } }),
      JSON.stringify({ timestamp: ts1, type: "event_msg", payload: { type: "user_message", message: "Check demo.js please" } }),
      JSON.stringify({
        timestamp: ts1,
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Check demo.js please" }] },
      }),
      JSON.stringify({
        timestamp: ts2,
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: assistantParagraph }] },
      }),
      JSON.stringify({ timestamp: ts2, type: "event_msg", payload: { type: "task_complete", last_agent_message: assistantParagraph } }),
    ].join("\n") + "\n",
    "utf8"
  );

  const createdPayloads = [];
  const mockProvider = {
    probe: () => ({
      engine: "codex",
      installed: true,
      available: true,
      running: true,
      supportsPush: true,
      foregroundPush: false,
      transport: "codex_cli",
    }),
    async getModelCatalog() {
      return {
        defaultModel: "gpt-5.4",
        defaultEffort: "medium",
        models: [
          { id: "gpt-5.4", label: "GPT-5.4", efforts: ["low", "medium", "high"] },
          { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", efforts: ["low", "medium"] },
        ],
      };
    },
    async dispatch({ cwd, prompt, model, effort, taskId, store }) {
      const sid = `created-draft-${createdPayloads.length + 1}`;
      createdPayloads.push({ cwd, prompt, model, effort, sid });
      setTimeout(() => {
        store.updateTask(taskId, {
          status: "completed",
          statusMessage: "Completed",
          result: { summary: `CREATED_OK: ${String(prompt || "").slice(0, 60)}`, sessionId: sid },
          pid: null,
        });
      }, 60);
      return { sessionId: sid, transport: "codex_cli", status: "working", initialOutput: "Created" };
    },
    async pushMessage({ cwd, message, model, effort, taskId, store }) {
      const sid = `created-draft-${createdPayloads.length + 1}`;
      createdPayloads.push({ cwd, prompt: message, model, effort, sid });
      setTimeout(() => {
        store.updateTask(taskId, {
          status: "completed",
          statusMessage: "Completed",
          result: { summary: `PUSHED_OK: ${String(message || "").slice(0, 60)}` },
          pid: null,
        });
      }, 60);
      return { delivered: true, transport: "codex_cli", sessionId: sid };
    },
  };

  const providers = new Map([["codex", mockProvider]]);
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: workspace,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || workspace, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers,
  });
  const uiRouter = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: "",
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
  const setCookie = loginRes.headers.get("set-cookie") || "";
  const cookiePair = setCookie.split(";")[0];

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
cookie_pair = sys.argv[2]
existing_key = sys.argv[3]
ck_name, ck_val = cookie_pair.split("=", 1)
PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII="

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

    ctx = browser.new_context(viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    page.on("console", lambda m: errors.append(f"console: {m.text}") if m.type == "error" else None)
    page.on("response", lambda r: errors.append(f"http {r.status}: {r.url}") if r.status >= 400 else None)

    # Inject mock Android bridge for native clipboard & native drag-drop verification
    page.add_init_script("""(() => {
        window.__mockClip = '';
        window.__mockNativeDrop = '';
        window.mcpMobile = {
            getPlatform: () => 'android',
            writeClipboardText: (t) => { window.__mockClip = String(t || ''); return true; },
            hasClipboardText: () => Boolean(window.__mockClip),
            readClipboardText: () => String(window.__mockClip || ''),
            consumePendingNativeDropJson: () => { const cur = window.__mockNativeDrop; window.__mockNativeDrop = ''; return cur; },
            hapticTick: () => {},
            syncTheme: () => {},
        };
    })();""")

    page.goto(origin + "/remote/chat", wait_until="networkidle")
    page.evaluate("() => { localStorage.setItem('lmcp_ui_lang', 'zh'); }")
    page.reload(wait_until="networkidle")
    page.wait_for_selector("#cockpit-body", timeout=8000)

    # 1. Out-of-session native drag/drop on mobile list tab -> shows top hint and blocks drop (no picker modal!)
    drag_state = page.evaluate("""() => {
        if (typeof window.__lmcpOnNativeDragState === "function") {
            window.__lmcpOnNativeDragState("enter");
        }
        const el = document.getElementById("global-drop-overlay");
        const label = el?.querySelector("[data-drop-overlay-label]")?.textContent || "";
        return {
            hidden: Boolean(el?.hidden),
            hasNeedSession: Boolean(el?.classList.contains("is-need-session")),
            label,
        };
    }""")
    assert not drag_state["hidden"] and drag_state["hasNeedSession"], f"Expected top need-session banner on drag, got {drag_state}"
    assert "请先打开会话" in drag_state["label"], f"Expected zh open-session hint, got {drag_state}"
    page.evaluate("() => { if (typeof window.__lmcpOnNativeDragState === 'function') window.__lmcpOnNativeDragState('leave'); }")

    drop_diag = page.evaluate(f"""() => {{
        window.__mockNativeDrop = JSON.stringify({{
            files: [{{ name: "vivo-photo.png", mimeType: "image/png", size: 68, base64: "{PNG_B64}" }}],
            texts: ["From vivo drag tray"],
            skippedLarge: 0,
        }});
        const fnType = typeof window.__lmcpOnNativeDropReady;
        if (fnType === "function") window.__lmcpOnNativeDropReady();
        return {{
            fnType,
            remainingMock: window.__mockNativeDrop,
            hasModal: Boolean(document.querySelector(".drop-target-modal")),
            toastText: document.body.innerText || "",
            cockpitClasses: document.getElementById("cockpit-body")?.className || "",
            detailVisible: Boolean(document.querySelector(".detail-pane")),
            sessionCount: document.querySelectorAll(".session-item").length,
            errorsSoFar: window.__lmcpTestErr || "",
        }};
    }}""")
    assert not drop_diag["hasModal"], f"Mobile list drop must NOT open target picker. diag={drop_diag}"
    page.wait_for_function("() => (document.body.innerText || '').includes('请先打开会话')", timeout=5000)

    # 1b. Desktop out-of-session drop still opens Drop Target Picker for Draft Session flow
    page.set_viewport_size({"width": 1280, "height": 800})
    page.wait_for_timeout(120)
    page.evaluate(f"""() => {{
        window.__mockNativeDrop = JSON.stringify({{
            files: [{{ name: "vivo-photo.png", mimeType: "image/png", size: 68, base64: "{PNG_B64}" }}],
            texts: ["From vivo drag tray"],
            skippedLarge: 0,
        }});
        if (typeof window.__lmcpOnNativeDropReady === "function") window.__lmcpOnNativeDropReady();
    }}""")
    try:
        page.wait_for_selector(".drop-target-modal", timeout=5000)
    except Exception as e:
        raise AssertionError(f"Desktop drop target modal missing. errors={errors} err={e}")
    assert page.locator(".drop-target-modal .drop-preview-thumb").count() == 1, "Expected image thumbnail in drop picker"
    assert page.locator(".drop-target-new-btn").is_visible(), "Expected New Conversation CTA in drop picker"

    # 2. Choose "New Conversation with Content" -> enters inline Draft Session directly with image uploaded & text filled!
    page.click('[data-action="drop-pick-new-session"]')
    page.wait_for_selector(".draft-session-stage", timeout=5000)
    page.set_viewport_size({"width": 390, "height": 844})
    page.wait_for_timeout(120)
    page.wait_for_selector(".composer-att-chip:not(.is-uploading)", timeout=8000)
    assert "From vivo drag tray" in page.input_value("#composer-input"), "Dropped text must land in draft composer"

    # Reproduce the reduced viewport with an attachment and multiline text.
    page.fill("#composer-input", "Draft text " * 36)
    for w, h in [(360, 458), (812, 375)]:
        page.set_viewport_size({"width": w, "height": h})
        page.wait_for_timeout(200)
        bounds = page.evaluate("""() => {
            const pane = document.querySelector(".timeline-scroll");
            const mark = pane.querySelector(".draft-session-mark");
            const box = mark.getBoundingClientRect();
            const area = pane.getBoundingClientRect();
            return [getComputedStyle(mark).backgroundImage, box.top - area.top,
                    area.bottom - box.bottom, pane.scrollHeight - pane.clientHeight];
        }""")
        assert "icon.svg" in bounds[0] and min(bounds[1:3]) >= 0 and bounds[3] <= 1, (w, h, bounds)
        for kind in ("draft-project", "composer-model"):
            trigger = page.locator(f'[data-action="toggle-combo"][data-combo="{kind}"]')
            trigger.click()
            pop = page.locator(f'[data-combo-popover="{kind}"]')
            pop.wait_for(state="visible")
            page.wait_for_timeout(150)
            box = pop.bounding_box()
            head = page.locator(".detail-header").bounding_box()
            assert box["y"] >= head["y"] + head["height"] - 1 and box["y"] + box["height"] <= h, (kind, box)
            assert box["x"] >= 0 and box["x"] + box["width"] <= w, (kind, box)
            if kind == "composer-model":
                assert pop.locator(".composer-popover-list").bounding_box()["height"] >= 32
            pop.locator(".composer-popover-close").click()
    page.set_viewport_size({"width": 390, "height": 844})
    page.fill("#composer-input", "From vivo drag tray")

    # Switch model right in bottom bar of Draft Session
    page.click('#composer-form [data-combo="composer-model"]')
    page.wait_for_selector('[data-combo-popover="composer-model"] [data-model="gpt-5.4-mini"]', timeout=5000)
    page.click('[data-combo-popover="composer-model"] [data-model="gpt-5.4-mini"]')
    page.wait_for_timeout(80)

    # Submit draft -> creates session with uploaded image attachment + chosen model!
    with page.expect_response(lambda r: "/api/ui/sessions/create" in r.url and r.request.method == "POST", timeout=8000) as create_res:
        page.click('#composer-form button[type="submit"]')
    assert create_res.value.status == 200
    page.wait_for_function("() => !document.querySelector('.draft-session-stage')", timeout=5000)

    # 3. Enter existing session -> first confirm session-item is NOT intercepted by selection bar (0fb353f9 boundary)
    page.click('#detail-header-region [data-action="back-list"]')
    page.wait_for_selector(f'.session-item[data-id="{existing_key}"]', timeout=5000)
    page.evaluate(f"""() => {{
        const item = document.querySelector('.session-item[data-id="{existing_key}"]');
        const range = document.createRange();
        range.selectNodeContents(item);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
    }}""")
    page.wait_for_timeout(160)
    assert page.evaluate("() => document.getElementById('selection-float-bar')?.hidden !== false"), "Selection bar must ignore #session-list-region/.session-item"
    page.evaluate("() => window.getSelection()?.removeAllRanges()")

    page.click(f'.session-item[data-id="{existing_key}"]')
    page.wait_for_selector("#timeline-region .turn-assistant", timeout=5000)

    page.evaluate("""() => {
        const p = document.querySelector('#timeline-region .turn-assistant p');
        const range = document.createRange();
        range.setStart(p.firstChild, 0);
        range.setEnd(p.firstChild, 20);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
    }""")
    page.wait_for_selector('#selection-float-bar:not([hidden])', timeout=4000)
    actions = page.evaluate("""() => Array.from(document.querySelectorAll('#selection-float-bar [data-selection-action]')).map(b => b.dataset.selectionAction)""")
    assert actions == ["copy", "quote"], f"Unexpected timeline selection actions: {actions}"

    # Tap Copy -> writes to native clipboard bridge!
    page.click('#selection-float-bar [data-selection-action="copy"]')
    page.wait_for_timeout(80)
    assert page.evaluate("() => window.__mockClip") == "Here is a selectable", "Native clipboard copy failed"

    # Select again and tap Quote -> appends blockquote into composer!
    page.evaluate("""() => {
        const p = document.querySelector('#timeline-region .turn-assistant p');
        const range = document.createRange();
        range.setStart(p.firstChild, 0);
        range.setEnd(p.firstChild, 10);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
    }""")
    page.wait_for_selector('#selection-float-bar [data-selection-action="quote"]', timeout=4000)
    page.click('#selection-float-bar [data-selection-action="quote"]')
    page.wait_for_timeout(80)
    assert "> Here is a" in page.input_value("#composer-input"), "Quote failed to append into composer"

    # 4. Composer selection -> Cut + Paste via custom floating bar!
    page.fill("#composer-input", "alpha beta gamma")
    page.evaluate("""() => {
        const ta = document.getElementById('composer-input');
        ta.focus();
        ta.setSelectionRange(6, 10);
        document.dispatchEvent(new Event('selectionchange'));
    }""")
    page.wait_for_selector('#selection-float-bar [data-selection-action="cut"]', timeout=4000)
    page.click('#selection-float-bar [data-selection-action="cut"]')
    page.wait_for_timeout(80)
    assert page.input_value("#composer-input") == "alpha  gamma", f"Cut failed: {page.input_value('#composer-input')}"
    assert page.evaluate("() => window.__mockClip") == "beta", "Cut must copy to clipboard"

    # Long-press (contextmenu) on composer caret -> Paste restores 'beta'
    page.evaluate("""() => {
        const ta = document.getElementById('composer-input');
        ta.focus();
        ta.setSelectionRange(6, 6);
        ta.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 700 }));
    }""")
    page.wait_for_selector('#selection-float-bar [data-selection-action="paste"]', timeout=4000)
    page.click('#selection-float-bar [data-selection-action="paste"]')
    page.wait_for_timeout(80)
    assert page.input_value("#composer-input") == "alpha beta gamma", f"Paste failed: {page.input_value('#composer-input')}"

    # 5. Right sidebar opens to blank launcher by default -> click Files -> file preview selection -> Ask closes mobile drawer & cites @demo.js:L... in composer!
    page.fill("#composer-input", "")
    page.click('.detail-header-actions [data-action="toggle-right-panel"]')
    page.wait_for_selector('#wb-launcher-list [data-action="set-right-tab"][data-tab="files"]', timeout=5000)
    page.click('#wb-launcher-list [data-action="set-right-tab"][data-tab="files"]')
    page.wait_for_selector('.wb-file-row[data-name="demo.js"]', timeout=5000)
    page.click('.wb-file-row[data-name="demo.js"]')
    page.wait_for_selector('.wb-file-preview-pre code', timeout=5000)
    page.evaluate("""() => {
        const code = document.querySelector('.wb-file-preview-pre code');
        const range = document.createRange();
        range.selectNodeContents(code);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
    }""")
    page.wait_for_selector('#selection-float-bar [data-selection-action="ask"]', timeout=4000)
    page.click('#selection-float-bar [data-selection-action="ask"]')
    page.wait_for_timeout(150)
    assert not page.evaluate("() => document.getElementById('cockpit-body').classList.contains('right-panel-open')"), "Mobile right drawer must auto-close after Ask"
    composer_val = page.input_value("#composer-input")
    assert "@demo.js:L1" in composer_val and "greet" in composer_val, f"Expected file+line citation in composer, got: {composer_val}"

    # 6. Full-pane native drop inside active session -> directly attaches image without opening picker!
    page.evaluate(f"""() => {{
        window.__mockNativeDrop = JSON.stringify({{
            files: [{{ name: "inline-drop.png", mimeType: "image/png", size: 68, base64: "{PNG_B64}" }}],
            texts: [],
            skippedLarge: 0,
        }});
        window.__lmcpOnNativeDropReady();
    }}""")
    page.wait_for_selector(".composer-att-chip:not(.is-uploading)", timeout=8000)
    assert page.locator(".drop-target-modal").count() == 0, "Drop inside active chat must not open target picker"

    assert not errors, f"Console/page errors: {errors}"
    print("MOBILE_SELECTION_DROP_DRAFT_E2E_OK")
    browser.close()
`;

  const pyRes = await runPythonAsync(pyBin, ["-c", pyScript, origin, cookiePair, existingSessionKey], 95000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "No browser binary available for Playwright");
    return;
  }
  assert.equal(
    pyRes.status,
    0,
    `Mobile selection/drop/draft E2E failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`
  );
  assert.match(pyRes.stdout, /MOBILE_SELECTION_DROP_DRAFT_E2E_OK/);
  assert.equal(createdPayloads.length, 1, "Expected exactly 1 session created after sending draft");
  assert.equal(createdPayloads[0].model, "gpt-5.4-mini", "Expected model chosen in draft bottom bar");
  assert.match(String(createdPayloads[0].prompt || ""), /From vivo drag tray/);
  assert.match(String(createdPayloads[0].prompt || ""), /vivo-photo\.png/, "Expected pre-uploaded dropped image in created session prompt");
});
