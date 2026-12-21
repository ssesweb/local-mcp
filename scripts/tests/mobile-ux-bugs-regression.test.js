import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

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

import { normalizeToolStep } from "../../src/ui/tool-normalizer.js";
import { hydrateTimelineCollabNodes, mergeCollabStepsInTurn } from "../../src/ui/collab-nodes.js";
import { UI_LOCALES } from "../../src/ui/copy.js";
import {
  USER_MSG_COLLAPSE_MAX_CHARS,
  USER_MSG_COLLAPSE_MAX_LINES,
  analyzeUserMessageCollapse,
} from "../../src/ui/public/user-message-collapse.js";

const {
  rankLocalSkills,
  renderRoomComposerChipsMarkup,
  renderVideoAttachmentChip,
  renderRoomComposerMarkup,
  renderRoomHeaderMarkup,
  renderRoomPopoverMarkup,
  renderRoomTimelineMarkup,
} = await import("../../src/ui/public/room-timeline-module.js");

test("Video cards show processing, transfer progress and confirmed completion in both composers", () => {
  const wbCopy = UI_LOCALES.zh.workbench;
  const icons = { loader: "spinner", check: "check", fileVideo: "film", close: "close" };
  const att = { isVideo: true, localId: "loc_1", name: "<clip>.mp4", size: 5000000, uploading: true };
  for (const [phase, percent, label] of [["prepare", null, wbCopy.filePreparing], ["compress", 24, wbCopy.videoCompressing], ["upload", 63, wbCopy.fileUploading], ["done", null, wbCopy.fileUploaded]]) {
    Object.assign(att, { phase, uploadProgress: percent, uploading: phase !== "done" });
    for (const html of [
      renderVideoAttachmentChip(att, wbCopy, icons, "remove-attachment"),
      renderRoomComposerChipsMarkup({ attachments: [att], wbCopy, icons }),
    ]) {
      assert.ok(html.includes(label));
      assert.ok(html.includes("&lt;clip&gt;.mp4"));
      assert.equal(html.includes("spinner"), att.uploading);
      assert.equal(html.includes("<progress"), att.uploading);
      if (percent !== null) assert.ok(html.includes(`${percent}%`));
    }
  }
});
const { renderRoomItemMarkup } = await import("../../src/ui/public/room-list-module.js");
const { renderMobileMeTabMarkup } = await import("../../src/ui/public/mobile-tabs-module.js");
const { renderCollabNodeMarkup } = await import("../../src/ui/public/turn-timeline.js");

import { createAgentHub } from "../../src/agents/hub.js";
import { findBundledAppExecutable, findBundledZCodeCandidates } from "../../src/agents/providers/bin-resolve.js";
import {
  formatZCodeUserFacingError,
  isZCodeBuiltinConfigFailure,
  prepareZCodeCliRuntime,
  resolveZCodeBuiltinConfigPath,
  resolveZCodeBundledBuiltinConfigPath,
  runZCodeAppServerTurn,
} from "../../src/agents/providers/zcode-app-server.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";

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

test("ZCode candidate ranking bypasses stale cli-shim for newer install and auto-falls back to bundled builtin config", async (t) => {
  const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lmcp-zcode-rank-")));
  t.after(() => {
    try {
      rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
    } catch {}
  });

  const home = path.join(tmpRoot, "home");
  const progFiles = path.join(tmpRoot, "ProgramFiles");
  const localAppData = path.join(tmpRoot, "LocalAppData");

  // Old install (Program Files, rev 44) + stale shim pointing to old install
  const oldZcodeCjs = path.join(progFiles, "ZCode", "resources", "glm", "zcode.cjs");
  const oldBuiltin = path.join(progFiles, "ZCode", "resources", "config", "provider", "zcode-builtin.json");
  const oldExe = path.join(progFiles, "ZCode", "ZCode.exe");
  mkdirSync(path.dirname(oldZcodeCjs), { recursive: true });
  mkdirSync(path.dirname(oldBuiltin), { recursive: true });
  writeFileSync(oldZcodeCjs, "// old 4.0.0\n", "utf8");
  writeFileSync(oldExe, "old", "utf8");
  writeFileSync(oldBuiltin, JSON.stringify({ schemaVersion: 1, revision: 44, config: {} }), "utf8");

  const shimEntry = path.join(home, ".zcode", "cli-shim", "entry.cjs");
  mkdirSync(path.dirname(shimEntry), { recursive: true });
  writeFileSync(shimEntry, `require(${JSON.stringify(oldZcodeCjs.replace(/\\/g, "/"))});\n`, "utf8");

  // Newer per-user install (LocalAppData, rev 53)
  const newZcodeCjs = path.join(localAppData, "Programs", "ZCode", "resources", "glm", "zcode.cjs");
  const newBuiltin = path.join(localAppData, "Programs", "ZCode", "resources", "config", "provider", "zcode-builtin.json");
  const newExe = path.join(localAppData, "Programs", "ZCode", "ZCode.exe");
  mkdirSync(path.dirname(newZcodeCjs), { recursive: true });
  mkdirSync(path.dirname(newBuiltin), { recursive: true });
  writeFileSync(newZcodeCjs, "// new 4.2.0\n", "utf8");
  writeFileSync(newExe, "new", "utf8");
  writeFileSync(newBuiltin, JSON.stringify({ schemaVersion: 1, revision: 53, config: {} }), "utf8");

  const ranked = findBundledZCodeCandidates({
    platform: "win32",
    home,
    env: { ProgramFiles: progFiles, LOCALAPPDATA: localAppData },
  });
  assert.equal(ranked[0], newZcodeCjs, `Expected newer rev-53 LocalAppData ZCode first, got ${JSON.stringify(ranked)}`);
  assert.equal(
    findBundledAppExecutable("zcode", { platform: "win32", home, env: { ProgramFiles: progFiles, LOCALAPPDATA: localAppData } }),
    newExe
  );

  // Cached higher rev 54 exists while bundled is rev 53 -> prepareZCodeCliRuntime injects BOTH active and bundled env vars
  const cacheRev54 = path.join(home, ".zcode", "v2", "runtime", "provider", "windows-x86_64", "4.3.0", "ep", "zcode-builtin.json");
  mkdirSync(path.dirname(cacheRev54), { recursive: true });
  writeFileSync(cacheRev54, JSON.stringify({ schemaVersion: 1, revision: 54, config: { providerConfigRules: {}, modelConfigRules: {} } }), "utf8");
  const v2Dir = path.join(home, ".zcode", "v2");
  writeFileSync(
    path.join(v2Dir, "config.json"),
    JSON.stringify({ provider: { "builtin:bigmodel-coding-plan": { enabled: true, options: { apiKey: "plain-key-123" } } } }),
    "utf8"
  );
  writeFileSync(
    path.join(v2Dir, "provider_config.json"),
    JSON.stringify({ schemaVersion: 1, config: { providerOrder: [], providerConfigRules: { providerRules: [] }, modelConfigRules: {} } }),
    "utf8"
  );

  assert.equal(resolveZCodeBundledBuiltinConfigPath(newZcodeCjs, home, { ProgramFiles: progFiles, LOCALAPPDATA: localAppData }), newBuiltin);
  assert.equal(resolveZCodeBuiltinConfigPath(newZcodeCjs, home, { ProgramFiles: progFiles, LOCALAPPDATA: localAppData }), cacheRev54);

  const rt = prepareZCodeCliRuntime({
    bin: newZcodeCjs,
    home,
    baseEnv: { ProgramFiles: progFiles, LOCALAPPDATA: localAppData },
    preferNativeAccountAuth: true,
  });
  assert.equal(rt.env?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, cacheRev54);
  assert.equal(rt.env?.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE, newBuiltin);
  rt.cleanup();

  // Simulate app-server rejecting incompatible cached rev 54 and succeeding on automatic bundled fallback retry
  const mockZcodeBin = path.join(tmpRoot, "mock-zcode.cjs");
  writeFileSync(
    mockZcodeBin,
    `
const readline = require("node:readline");
const active = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || "";
if (active.includes("4.3.0")) {
  process.stderr.write("Error: Bundled 与 Active ZCode Built-in Release 均不可用\\n");
  process.exit(1);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "provider/updateAccountConfig") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
  } else if (msg.method === "session/resume") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { session: { sessionId: msg.params.sessionId }, messages: [] } }) + "\\n");
  } else if (msg.method === "session/subscribe") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
  } else if (msg.method === "session/send") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "session/event", params: { type: "turn.completed", payload: { response: "FALLBACK_BUNDLED_OK" } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "state.updated", params: { scope: "session", sessionId: msg.params.sessionId, reason: "prompt_completed" } }) + "\\n");
  } else if (msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
    process.exit(0);
  }
});
`,
    "utf8"
  );

  const taskState = new Map();
  const mockStore = {
    getTask: (id) => taskState.get(id) || { taskId: id, status: "working" },
    updateTask: (id, patch) => {
      const prev = taskState.get(id) || { taskId: id, status: "working" };
      taskState.set(id, { ...prev, ...patch });
    },
    appendTaskOutput: () => {},
  };

  runZCodeAppServerTurn({
    bin: mockZcodeBin,
    env: {
      ...process.env,
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: cacheRev54,
      ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE: newBuiltin,
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: path.join(v2Dir, "provider_config.json"),
    },
    cwd: tmpRoot,
    sessionId: "session_fallback_test_1",
    prompt: "你好",
    taskId: "tsk_fallback_1",
    store: mockStore,
    homeDir: home,
    bundledBuiltinPath: newBuiltin,
    timeoutMs: 10_000,
  });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && taskState.get("tsk_fallback_1")?.status !== "completed" && taskState.get("tsk_fallback_1")?.status !== "failed") {
    await delay(50);
  }
  const finalTask = taskState.get("tsk_fallback_1");
  assert.equal(finalTask?.status, "completed", `Expected bundled fallback retry to complete, got ${JSON.stringify(finalTask)}`);
  assert.equal(finalTask?.result?.summary, "FALLBACK_BUNDLED_OK");

  assert.equal(isZCodeBuiltinConfigFailure("Error: Bundled 与 Active ZCode Built-in Release 均不可用"), true);
  assert.match(formatZCodeUserFacingError("Error: Bundled 与 Active ZCode Built-in Release 均不可用"), /ZCode 本地内置配置不可用/);
});

test("Mobile UX 4-bug Playwright E2E: auto-bottom & unread dot, failed optimistic echo + restore/retry, in-place list patch + touch freeze, and Android keyboard header isolation", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lmcp-mobile-ux-bugs-")));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "demo-repo");
  mkdirSync(repo, { recursive: true });

  const sidLongA = "11111111-1111-4111-8111-111111111111";
  const sidLongB = "22222222-2222-4222-8222-222222222222";
  const writeLongTranscript = (sid, label, turns = 14) => {
    const logDir = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const file = path.join(logDir, "transcript.jsonl");
    const lines = [];
    for (let i = 1; i <= turns; i += 1) {
      lines.push(JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: `${label} user prompt #${i} with extra text to build tall scrollback.` }));
      lines.push(
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: `### ${label} Reply #${i}\n\nDetailed assistant response paragraph ${i} validating bottom anchoring on long sessions.\n\n- Check A-${i}\n- Check B-${i}`,
        })
      );
    }
    writeFileSync(file, lines.join("\n") + "\n", "utf8");
    return file;
  };

  const transcriptA = writeLongTranscript(sidLongA, "SESSION_A", 14);
  writeLongTranscript(sidLongB, "SESSION_B", 14);

  let sendCount = 0;
  const secret = "mobile-ux-bugs-secret-2026";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "MobileUxHost",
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
            foregroundPush: false,
            transport: "agy_cli",
          }),
          async pushMessage({ targetId, message, taskId, store }) {
            sendCount += 1;
            const curSend = sendCount;
            if (curSend === 1) {
              // First send: fail 260ms later without persisting user prompt to disk (reproduces ZCode crash!)
              setTimeout(() => {
                store.updateTask(taskId, {
                  status: "failed",
                  statusMessage: "ZCode app-server exited (code=1): Error: Bundled 与 Active ZCode Built-in Release 均不可用",
                  error: {
                    code: -32000,
                    message: "ZCode app-server exited (code=1): Error: Bundled 与 Active ZCode Built-in Release 均不可用",
                  },
                  pid: null,
                });
              }, 260);
              return { delivered: true, transport: "agy_cli", sessionId: targetId };
            }
            // Retry send: persist prompt & assistant reply to disk and complete cleanly
            setTimeout(() => {
              appendFileSync(
                transcriptA,
                [
                  JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: message }),
                  JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: `RETRY_DELIVERED_OK: ${message}` }),
                ].join("\n") + "\n",
                "utf8"
              );
              store.updateTask(taskId, {
                status: "completed",
                statusMessage: "Completed",
                result: { summary: `RETRY_DELIVERED_OK: ${message}` },
                pid: null,
              });
            }, 220);
            return { delivered: true, transport: "agy_cli", sessionId: targetId };
          },
        },
      ],
    ]),
  });

  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/__test/append-turn" && req.method === "POST") {
      const tag = u.searchParams.get("tag") || "live";
      appendFileSync(
        transcriptA,
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: `LIVE_UNREAD_MARKER_${tag}: New reply arrived while reading older history.`,
        }) + "\n",
        "utf8"
      );
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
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
    try {
      rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
    } catch {}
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

origin = sys.argv[1]
cookie_pair = sys.argv[2]
sid_a = sys.argv[3]
sid_b = sys.argv[4]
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

    ctx = browser.new_context(viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    page.on("console", lambda m: errors.append(f"console: {m.text}") if m.type == "error" else None)

    page.goto(origin + "/remote/chat", wait_until="domcontentloaded")
    page.evaluate("""(sa) => {
        localStorage.setItem('lmcp_ui_lang', 'zh');
        localStorage.setItem('lmcp_ui_session_view', 'recent');
        // Seed a stale scrollTop=0 stickyBottom=false anchor to prove first-open ignores stale 0 anchor!
        sessionStorage.setItem('lmcp_ui_reading_anchors', JSON.stringify([[sa, { scrollTop: 0, stickyBottom: false, anchorKey: 'seq:1', anchorOffset: 0 }]]));
    }""", sid_a)
    page.goto(origin + "/remote/chat", wait_until="networkidle")
    page.wait_for_selector(f'.session-item[data-session-key="{sid_a}"]', timeout=10000)

    # BUG 3: Mark DOM node reference of sid_a row; trigger background refresh via list mutation and verify DOM node identity is preserved (no innerHTML wipe!)
    page.evaluate("""(sa) => {
        const el = document.querySelector('.session-item[data-session-key="' + sa + '"]');
        window.__trackedRowNode = el;
    }""", sid_a)
    # Trigger a background status update and wait for poll
    page.wait_for_timeout(300)
    same_node = page.evaluate("""(sa) => {
        const cur = document.querySelector('.session-item[data-session-key="' + sa + '"]');
        return Boolean(cur && cur === window.__trackedRowNode);
    }""", sid_a)
    assert same_node, "Session row DOM node should remain intact across idle background cycles"

    # BUG 1: Tap long session A -> MUST auto-scroll directly to bottom (not scrollTop=0!) and clear skeleton
    page.click(f'.session-item[data-session-key="{sid_a}"]')
    page.wait_for_selector('#timeline-region .timeline-inner', timeout=10000)
    page.wait_for_function("""() => {
        const tl = document.getElementById('timeline-region');
        return tl && !tl.querySelector('.skel-timeline') && tl.scrollHeight > tl.clientHeight * 3 && (tl.scrollHeight - tl.scrollTop - tl.clientHeight) <= 4;
    }""", timeout=5000)

    # Scroll up > 400px -> scroll-bottom pill appears without unread dot; push new reply -> unread dot lights up; click pill -> back to bottom!
    page.evaluate("""() => {
        const tl = document.getElementById('timeline-region');
        tl.scrollTop = Math.max(0, tl.scrollTop - 600);
    }""")
    page.wait_for_function("() => !document.getElementById('scroll-bottom-pill')?.hidden", timeout=4000)
    page.evaluate("""async (o) => { await fetch(o + '/__test/append-turn?tag=dot1', { method: 'POST' }); }""", origin)
    page.wait_for_function("""() => {
        const tl = document.getElementById('timeline-region');
        const pill = document.getElementById('scroll-bottom-pill');
        return tl && (tl.textContent || '').includes('LIVE_UNREAD_MARKER_dot1') && pill && !pill.hidden && pill.classList.contains('has-unread');
    }""", timeout=10000)
    page.click('#scroll-bottom-pill')
    page.wait_for_function("""() => {
        const tl = document.getElementById('timeline-region');
        const pill = document.getElementById('scroll-bottom-pill');
        return tl && pill && pill.hidden && !pill.classList.contains('has-unread') && (tl.scrollHeight - tl.scrollTop - tl.clientHeight) <= 4;
    }""", timeout=5000)

    # BUG 2: Send '你好' -> optimistic bubble stays visible, then task fails -> bubble turns failed with inline error + Restore & Retry!
    page.fill('#composer-input', '你好')
    page.click('#composer-form [data-action="send"], #composer-form button[type="submit"]')
    page.wait_for_selector('#timeline-region .turn-user.is-optimistic', timeout=5000)
    # Wait for failed state + inline error card (must NOT swallow '你好'!)
    page.wait_for_selector('#timeline-region .turn-user.is-optimistic-failed .turn-failed-card', timeout=10000)
    failed_diag = page.evaluate("""() => {
        const art = document.querySelector('#timeline-region .turn-user.is-optimistic-failed');
        const bubble = art?.querySelector('.turn-user-bubble')?.textContent?.trim() || '';
        const reason = art?.querySelector('.turn-failed-reason')?.textContent?.trim() || '';
        return { bubble, reason };
    }""")
    assert failed_diag["bubble"] == "你好", f"Expected failed optimistic bubble to keep '你好', got {failed_diag}"
    assert "Built-in Release" in failed_diag["reason"], f"Expected real backend error in failed card, got {failed_diag}"

    # Click '放回输入框' -> restores '你好' back into composer input!
    page.click('#timeline-region [data-action="restore-optimistic-draft"]')
    page.wait_for_timeout(120)
    restored_val = page.evaluate("() => document.getElementById('composer-input')?.value || ''")
    assert restored_val == "你好", f"Expected '你好' restored into composer, got {restored_val!r}"

    # Re-send '你好' -> second attempt succeeds and deduplicates optimistic bubble into confirmed server turn!
    page.click('#composer-form [data-action="send"], #composer-form button[type="submit"]')
    page.wait_for_function("""() => {
        const tl = document.getElementById('timeline-region');
        const txt = tl?.textContent || '';
        const optCount = tl?.querySelectorAll('.turn-user.is-optimistic').length || 0;
        return txt.includes('RETRY_DELIVERED_OK: 你好') && optCount === 0 && (tl.scrollHeight - tl.scrollTop - tl.clientHeight) <= 6;
    }""", timeout=10000)

    # BUG 4: Simulate Android native insets + soft keyboard shrinking viewport to 390x460 while composer focused
    page.evaluate("""() => {
        document.documentElement.classList.add('is-native-insets');
        document.documentElement.style.setProperty('--safe-top', '0px');
        document.documentElement.style.setProperty('--safe-bottom', '0px');
    }""")
    page.set_viewport_size({"width": 390, "height": 460})
    page.focus('#composer-input')
    page.wait_for_timeout(280)
    kbd_diag = page.evaluate("""() => {
        const topbar = document.querySelector('.topbar');
        const detailHeader = document.getElementById('detail-header-region');
        const tl = document.getElementById('timeline-region');
        const tbStyle = topbar ? getComputedStyle(topbar) : null;
        const dhRect = detailHeader ? detailHeader.getBoundingClientRect() : null;
        return {
            scrollY: window.scrollY,
            topbarDisplay: tbStyle ? tbStyle.display : 'none',
            dhTop: dhRect ? Math.round(dhRect.top) : -1,
            dhHeight: dhRect ? Math.round(dhRect.height) : -1,
            distBottom: tl ? Math.round(tl.scrollHeight - tl.scrollTop - tl.clientHeight) : 999,
            overflow: document.documentElement.scrollWidth - window.innerWidth,
        };
    }""")
    assert kbd_diag["scrollY"] == 0, f"Outer window.scrollY must stay 0 under keyboard: {kbd_diag}"
    assert kbd_diag["topbarDisplay"] == "none", f"Global topbar must stay hidden in mobile detail under keyboard: {kbd_diag}"
    assert 0 <= kbd_diag["dhTop"] <= 1 and kbd_diag["dhHeight"] >= 40, f"Detail header misaligned under keyboard: {kbd_diag}"
    assert kbd_diag["distBottom"] <= 6, f"Timeline should stay anchored to bottom when keyboard opens: {kbd_diag}"
    assert kbd_diag["overflow"] <= 1, f"Horizontal overflow under keyboard: {kbd_diag}"

    # Switch back to list & open DIFFERENT long session B -> must land directly at bottom!
    page.set_viewport_size({"width": 390, "height": 844})
    page.click('#detail-header-region [data-action="back-list"]')
    page.wait_for_selector(f'.session-item[data-session-key="{sid_b}"]', timeout=5000)
    page.click(f'.session-item[data-session-key="{sid_b}"]')
    page.wait_for_selector('#timeline-region .timeline-inner', timeout=10000)
    page.wait_for_function("""() => {
        const tl = document.getElementById('timeline-region');
        return tl && (tl.textContent || '').includes('SESSION_B Reply #14') && (tl.scrollHeight - tl.scrollTop - tl.clientHeight) <= 4;
    }""", timeout=5000)

    assert not errors, f"Console/page errors: {errors}"
    print("MOBILE_UX_BUGS_E2E_OK")
    browser.close()
`;

  const pyRes = await runPythonAsync(pyBin, ["-c", pyScript, origin, cookiePair, `antigravity:${sidLongA}`, `antigravity:${sidLongB}`], 95000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "No Chromium/Edge/Chrome browser binary available for Playwright");
    return;
  }
  assert.equal(pyRes.status, 0, `Mobile UX bugs E2E failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.match(pyRes.stdout, /MOBILE_UX_BUGS_E2E_OK/);
});

test("Mobile Create-Session & Modal Footer Playwright E2E: 390x844 normal, 390x480 keyboard-compressed multiline textarea, and keyboard rebound", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lmcp-mobile-create-modal-")));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "demo-repo");
  mkdirSync(repo, { recursive: true });

  let createdCount = 0;
  let lastCreatedPayload = null;
  const secret = "mobile-create-modal-secret-2026";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "MobileModalHost",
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
            createdCount += 1;
            const sid = `mobile-created-${createdCount}`;
            lastCreatedPayload = { cwd, message: prompt, model, effort, sid };
            setTimeout(() => {
              store.updateTask(taskId, {
                status: "completed",
                statusMessage: "Completed",
                result: { summary: `CREATED_OK: ${String(prompt || "").slice(0, 40)}`, sessionId: sid },
                pid: null,
              });
            }, 60);
            return { sessionId: sid, transport: "codex_cli", status: "working", initialOutput: "Created" };
          },
          async pushMessage({ cwd, message, model, effort, taskId, store }) {
            createdCount += 1;
            const sid = `mobile-created-${createdCount}`;
            lastCreatedPayload = { cwd, message, model, effort, sid };
            setTimeout(() => {
              store.updateTask(taskId, {
                status: "completed",
                statusMessage: "Completed",
                result: { summary: `CREATED_OK: ${message.slice(0, 40)}` },
                pid: null,
              });
            }, 60);
            return { delivered: true, transport: "codex_cli", sessionId: sid };
          },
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
    try {
      rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
    } catch {}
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

origin = sys.argv[1]
cookie_pair = sys.argv[2]
ck_name, ck_val = cookie_pair.split("=", 1)

MULTILINE_PROMPT = "\\n".join([f"Line {i:02d}: Verify mobile create-session modal textarea scroll & sticky footer." for i in range(1, 13)])

def assert_modal_footer_visible(page, vw, vh, label, form_selector="#create-session-form"):
    diag = page.evaluate("""({vw, vh, formSel}) => {
        const card = document.querySelector('.modal-card');
        const head = card?.querySelector('.modal-head');
        const form = document.querySelector(formSel);
        const body = card?.querySelector('.modal-body');
        const foot = card?.querySelector('.modal-foot');
        const submitBtn = foot?.querySelector('button[type="submit"]');
        const cancelBtn = foot?.querySelector('[data-action="close-modals"]');
        const ta = document.getElementById('create-prompt');
        const rCard = card ? card.getBoundingClientRect() : null;
        const rHead = head ? head.getBoundingClientRect() : null;
        const rForm = form ? form.getBoundingClientRect() : null;
        const rBody = body ? body.getBoundingClientRect() : null;
        const rFoot = foot ? foot.getBoundingClientRect() : null;
        const rSub = submitBtn ? submitBtn.getBoundingClientRect() : null;
        const rCan = cancelBtn ? cancelBtn.getBoundingClientRect() : null;
        const rTa = ta ? ta.getBoundingClientRect() : null;
        const hitSub = rSub ? document.elementFromPoint(rSub.left + rSub.width / 2, rSub.top + rSub.height / 2) : null;
        const hitCan = rCan ? document.elementFromPoint(rCan.left + rCan.width / 2, rCan.top + rCan.height / 2) : null;
        const taSt = ta ? getComputedStyle(ta) : null;
        const bodySt = body ? getComputedStyle(body) : null;
        return {
            scrollY: window.scrollY,
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
            card: rCard ? { top: rCard.top, bottom: rCard.bottom, height: rCard.height } : null,
            head: rHead ? { top: rHead.top, bottom: rHead.bottom, height: rHead.height } : null,
            form: rForm ? { top: rForm.top, bottom: rForm.bottom, height: rForm.height } : null,
            body: rBody ? { top: rBody.top, bottom: rBody.bottom, height: rBody.height, overflowY: bodySt?.overflowY } : null,
            foot: rFoot ? { top: rFoot.top, bottom: rFoot.bottom, height: rFoot.height, padBottom: parseFloat(getComputedStyle(foot).paddingBottom || '0') } : null,
            sub: rSub ? { left: rSub.left, right: rSub.right, top: rSub.top, bottom: rSub.bottom, width: rSub.width, height: rSub.height } : null,
            can: rCan ? { left: rCan.left, right: rCan.right, top: rCan.top, bottom: rCan.bottom, width: rCan.width, height: rCan.height } : null,
            subClickable: Boolean(submitBtn && hitSub && (hitSub === submitBtn || submitBtn.contains(hitSub))),
            canClickable: Boolean(cancelBtn && hitCan && (hitCan === cancelBtn || cancelBtn.contains(hitCan))),
            ta: rTa ? {
                top: rTa.top,
                bottom: rTa.bottom,
                height: rTa.height,
                clientHeight: ta.clientHeight,
                scrollHeight: ta.scrollHeight,
                paddingTop: parseFloat(taSt?.paddingTop || '0'),
                paddingBottom: parseFloat(taSt?.paddingBottom || '0'),
                lineHeight: parseFloat(taSt?.lineHeight || '0'),
                maxHeight: parseFloat(taSt?.maxHeight || '0'),
                overflowY: taSt?.overflowY,
            } : null,
        };
    }""", {"vw": vw, "vh": vh, "formSel": form_selector})

    assert diag["scrollY"] == 0, f"{label}: outer scrollY != 0: {diag}"
    assert diag["overflowX"] <= 1, f"{label}: horizontal overflow: {diag}"
    assert diag["card"] and diag["head"] and diag["body"] and diag["foot"], f"{label}: missing modal segments: {diag}"
    assert diag["card"]["top"] >= -0.5 and diag["card"]["bottom"] <= vh + 0.5, f"{label}: modal-card out of viewport {vw}x{vh}: {diag}"
    assert diag["body"]["overflowY"] in ("auto", "scroll"), f"{label}: modal-body must scroll: {diag}"
    assert diag["body"]["bottom"] <= diag["foot"]["top"] + 1, f"{label}: modal-body overlaps modal-foot: {diag}"
    assert diag["foot"]["bottom"] <= vh + 0.5 and diag["foot"]["bottom"] <= diag["card"]["bottom"] + 0.5, f"{label}: modal-foot truncated out of viewport: {diag}"
    assert diag["foot"]["padBottom"] >= 8, f"{label}: modal-foot missing bottom breathing room: {diag}"
    assert diag["sub"] and diag["sub"]["top"] >= 0 and diag["sub"]["bottom"] <= vh + 0.5 and diag["sub"]["height"] >= 32, f"{label}: submit button truncated: {diag}"
    assert diag["can"] and diag["can"]["top"] >= 0 and diag["can"]["bottom"] <= vh + 0.5 and diag["can"]["height"] >= 32, f"{label}: cancel button truncated: {diag}"
    assert diag["subClickable"] and diag["canClickable"], f"{label}: footer buttons not hit-test clickable: {diag}"
    return diag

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

    page.goto(origin + "/remote/chat", wait_until="networkidle")
    page.evaluate("""() => {
        localStorage.setItem('lmcp_ui_lang', 'zh');
        document.documentElement.classList.add('is-native-insets');
        document.documentElement.dataset.nativeImeOpen = '0';
        document.documentElement.style.setProperty('--safe-top', '0px');
        document.documentElement.style.setProperty('--safe-bottom', '0px');
        document.documentElement.style.setProperty('--ime-bottom', '0px');
    }""")

    def assert_draft_composer_visible(page, vw, vh, label):
        diag = page.evaluate("""({ vw, vh }) => {
            const form = document.getElementById('composer-form');
            const ta = document.getElementById('composer-input');
            const sendBtn = form?.querySelector('button[type="submit"]');
            const engBtn = form?.querySelector('[data-combo="draft-engine"]');
            const rForm = form?.getBoundingClientRect();
            const rTa = ta?.getBoundingClientRect();
            const rSend = sendBtn?.getBoundingClientRect();
            const hitSend = rSend ? document.elementFromPoint(rSend.left + rSend.width / 2, rSend.top + rSend.height / 2) : null;
            return {
                scrollY: window.scrollY,
                overflowX: document.documentElement.scrollWidth - window.innerWidth,
                form: rForm ? { top: rForm.top, bottom: rForm.bottom, height: rForm.height } : null,
                ta: rTa ? { top: rTa.top, bottom: rTa.bottom, height: rTa.height, clientHeight: ta.clientHeight, scrollHeight: ta.scrollHeight } : null,
                send: rSend ? { top: rSend.top, bottom: rSend.bottom, height: rSend.height } : null,
                sendClickable: Boolean(sendBtn && hitSend && (hitSend === sendBtn || sendBtn.contains(hitSend))),
                hasEngineBtn: Boolean(engBtn),
            };
        }""", {"vw": vw, "vh": vh})
        assert diag["scrollY"] == 0, f"{label}: outer scrollY != 0: {diag}"
        assert diag["overflowX"] <= 1, f"{label}: horizontal overflow: {diag}"
        assert diag["form"] and diag["ta"] and diag["send"], f"{label}: missing draft composer parts: {diag}"
        assert diag["hasEngineBtn"], f"{label}: missing bottom draft-engine picker: {diag}"
        assert diag["form"]["bottom"] <= vh + 1, f"{label}: draft composer clipped out of viewport {vw}x{vh}: {diag}"
        assert diag["send"]["top"] >= 0 and diag["send"]["bottom"] <= vh + 1, f"{label}: send btn out of viewport: {diag}"
        assert diag["sendClickable"], f"{label}: send btn not hit-test clickable: {diag}"
        return diag

    # 1. Normal portrait 390x844: open inline Draft New Session via mobile quick-add -> enters chat view directly (no modal!)
    page.click('[data-action="toggle-mobile-quick-add"]')
    page.wait_for_selector('.mobile-quick-add-popover [data-action="open-create"]', timeout=5000)
    page.click('.mobile-quick-add-popover [data-action="open-create"]')
    page.wait_for_selector('.draft-session-stage', timeout=5000)
    page.wait_for_selector('#composer-input', timeout=5000)
    assert page.locator('#create-session-form').count() == 0, "open-create must enter inline draft chat instead of modal"
    assert_draft_composer_visible(page, 390, 844, "draft-open-390x844")

    page.focus('#composer-input')
    page.fill('#composer-input', MULTILINE_PROMPT)
    page.wait_for_timeout(120)
    assert_draft_composer_visible(page, 390, 844, "draft-multiline-390x844")

    # 2. Simulate soft keyboard opening: viewport compressed to 390x480 + nativeImeOpen=1 -> draft composer & send stay clickable
    page.set_viewport_size({"width": 390, "height": 480})
    page.evaluate("""() => {
        document.documentElement.dataset.nativeImeOpen = '1';
        document.documentElement.style.setProperty('--ime-bottom', '364px');
        window.dispatchEvent(new CustomEvent('localmcp:insets-changed', { detail: { imeBottom: 364 } }));
    }""")
    page.focus('#composer-input')
    page.wait_for_timeout(240)
    assert_draft_composer_visible(page, 390, 480, "draft-keyboard-390x480")

    # 3. Simulate keyboard dismissal -> viewport rebounds cleanly to 390x844
    page.set_viewport_size({"width": 390, "height": 844})
    page.evaluate("""() => {
        document.documentElement.dataset.nativeImeOpen = '0';
        document.documentElement.style.setProperty('--ime-bottom', '0px');
        window.dispatchEvent(new CustomEvent('localmcp:insets-changed', { detail: { imeBottom: 0 } }));
    }""")
    page.wait_for_timeout(200)
    rebound_state = page.evaluate("""() => ({
        kbdClass: document.documentElement.classList.contains('is-mobile-keyboard-open'),
        appVh: document.documentElement.style.getPropertyValue('--app-vh'),
    })""")
    assert not rebound_state["kbdClass"], f"is-mobile-keyboard-open should clear when IME closes: {rebound_state}"
    assert_draft_composer_visible(page, 390, 844, "draft-rebound-390x844")

    # 4. Also verify nested Create Project modal (#create-project-form) opened from draft project selector under 390x480 IME
    page.click('[data-combo="draft-project"]')
    page.wait_for_selector('[data-action="open-project-modal"]', timeout=5000)
    page.set_viewport_size({"width": 390, "height": 480})
    page.click('[data-action="open-project-modal"]')
    page.wait_for_selector('#create-project-form', timeout=5000)
    page.focus('#project-name-input')
    page.evaluate("""() => {
        document.documentElement.dataset.nativeImeOpen = '1';
        document.documentElement.style.setProperty('--ime-bottom', '364px');
        window.dispatchEvent(new CustomEvent('localmcp:insets-changed', { detail: { imeBottom: 364 } }));
    }""")
    page.wait_for_timeout(220)
    assert_modal_footer_visible(page, 390, 480, "create-project-keyboard-390x480", "#create-project-form")
    page.click('.modal-foot [data-action="close-modals"]')
    page.wait_for_timeout(120)

    # 5. Submit draft session under 390x480 -> fires POST /api/ui/sessions/create and transitions to real timeline!
    page.focus('#composer-input')
    page.fill('#composer-input', MULTILINE_PROMPT)
    page.wait_for_timeout(180)
    assert_draft_composer_visible(page, 390, 480, "draft-submit-ready-390x480")
    with page.expect_response(lambda r: "/api/ui/sessions/create" in r.url and r.request.method == "POST", timeout=5000) as create_resp:
        page.click('#composer-form button[type="submit"]')
    assert create_resp.value.status == 200, f"Create session API returned {create_resp.value.status}"
    page.wait_for_function("() => !document.querySelector('.draft-session-stage')", timeout=5000)
    page.wait_for_selector('#timeline-region .turn-user', timeout=5000)

    assert not errors, f"Console/page errors: {errors}"
    print("MOBILE_CREATE_MODAL_E2E_OK")
    browser.close()
`;

  const pyRes = await runPythonAsync(pyBin, ["-c", pyScript, origin, cookiePair], 95000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "No Chromium/Edge/Chrome browser binary available for Playwright");
    return;
  }
  assert.equal(pyRes.status, 0, `Mobile Create-Session modal E2E failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.match(pyRes.stdout, /MOBILE_CREATE_MODAL_E2E_OK/);
  assert.equal(createdCount, 1);
  assert.match(String(lastCreatedPayload?.message || ""), /Line 12:/);
});

const OVERHAUL_DIR = path.dirname(fileURLToPath(import.meta.url));
const OVERHAUL_REPO_ROOT = path.resolve(OVERHAUL_DIR, "..", "..");
const OVERHAUL_PUBLIC_DIST_DIR = path.join(OVERHAUL_REPO_ROOT, "src", "ui", "public-dist");
const OVERHAUL_PUBLIC_SRC_DIR = path.join(OVERHAUL_REPO_ROOT, "src", "ui", "public");

const OVERHAUL_PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

const OVERHAUL_MOCK_ICONS = {
  back: "<svg></svg>",
  stop: "<svg></svg>",
  info: "<svg></svg>",
  moreHorizontal: "<svg></svg>",
  plus: "<svg></svg>",
  atSign: "<svg></svg>",
  send: "<svg></svg>",
  paperclip: "<svg></svg>",
  sparkles: "<svg></svg>",
  close: "<svg></svg>",
  file: "<svg></svg>",
  arrowUpRight: "<svg></svg>",
  chevronRight: "<svg></svg>",
  agent: "<svg></svg>",
  upload: "<svg></svg>",
  loader: "<svg></svg>",
};

test("Overhaul Unit: user-message collapse thresholds avoid truncating short 4-6 line messages", () => {
  assert.ok(USER_MSG_COLLAPSE_MAX_LINES >= 10);
  assert.ok(USER_MSG_COLLAPSE_MAX_CHARS >= 420);
  const sixLines = ["L1", "L2", "L3", "L4", "L5", "L6"].join("\n");
  assert.equal(analyzeUserMessageCollapse(sixLines).shouldCollapse, false);
  const elevenLines = Array.from({ length: 11 }, (_, i) => `Line ${i + 1}`).join("\n");
  assert.equal(analyzeUserMessageCollapse(elevenLines).shouldCollapse, true);
  assert.equal(analyzeUserMessageCollapse("a".repeat(USER_MSG_COLLAPSE_MAX_CHARS + 20)).shouldCollapse, true);
});

test("AI messages distinguish dispatch receipts, live tasks, replies and terminal results", () => {
  const ctx = {
    UI_COPY: UI_LOCALES.en, ICONS: OVERHAUL_MOCK_ICONS, engineLabel: (e) => e,
    formatDurationMs: () => "", expandedStepDetails: new Set(), stepDetailCache: new Map(),
  };
  const render = (step) => renderCollabNodeMarkup("codex:parent", step, "key", ctx);
  const card = (name, args, output) => mergeCollabStepsInTurn([
    normalizeToolStep({ id: "msg", name, arguments: args, output: JSON.stringify(output) }),
  ])[0];
  const args = { target: "codex:child", message: "Review <script>" };
  for (const name of ["agent_dispatch", "agent_notify", "send_message", "invoke_subagent"]) {
    const html = render(card(name, args, { ok: true, delivery: "push", pushOutput: "internal" }));
    assert.match(html, /data-state="sent"/);
    assert.match(html, /Review &lt;script&gt;/);
    assert.doesNotMatch(html, /internal|pushOutput|<script>/);
  }
  const nested = card("functions.exec", 'await tools.exec_command({cmd: `node mesh.mjs notify codex:child "Check layout"`})', { ok: true });
  assert.match(render(nested), /Check layout/);
  const inbound = card("agent_notify", { action: "inbox" }, {
    action: "inbox", messages: [{ fromAgent: "codex:child", content: "Received request" }],
  });
  assert.match(render(inbound), /data-flow="in"[\s\S]*Received request/);
  assert.match(render(card("agent_notify", args, { ok: false })), /data-state="error"/);
  const reply = render(card("send_message", args, { reply: { text: "Use <b>compact</b>" } }));
  assert.match(reply, /data-state="replied"/);
  assert.match(reply, /Use &lt;b&gt;compact&lt;\/b&gt;/);
  const running = card("agent_dispatch", args, { task: { taskId: "t1", status: "running" } });
  assert.match(render(running), /data-state="running"/);
  const [group] = hydrateTimelineCollabNodes([{ kind: "process_group", steps: [running] }], {
    tasksById: new Map([["t1", { status: "completed", result: { summary: "Reviewed secret-key=hidden" } }]]),
  });
  const done = render(group.steps[0]);
  assert.match(done, /data-state="completed"/);
  assert.match(done, /Reviewed/);
  assert.doesNotMatch(done, /is-running|hidden-secret|secret-key=hidden/);
  assert.match(render(card("agent_dispatch", args, { task: { status: "completed", result: { steered: true } } })), /data-state="sent"/);
});

test("Overhaul Unit: collab card main area navigates directly to peer session while expand chevron stays independent", () => {
  const ctx = {
    UI_COPY: UI_LOCALES.zh,
    ICONS: OVERHAUL_MOCK_ICONS,
    engineLabel: (e) => String(e || "").toUpperCase(),
    formatDurationMs: () => "1.2s",
    expandedStepDetails: new Set(),
    stepDetailCache: new Map(),
    expandedCodeBlocks: new Set(),
    renderAnsiHtml: (s) => s,
  };

  const navHtml = renderCollabNodeMarkup(
    "codex:parent-1",
    {
      id: "step_collab_1",
      stepKind: "collab",
      status: "ok",
      hasDetail: true,
      durationMs: 1200,
      collab: {
        direction: "dispatch",
        peerEngine: "codex",
        peerSessionId: "sub-77",
        peerTitle: "Frontend Subagent",
        canNavigate: true,
        promptPreview: "Fix mobile composer",
      },
    },
    "codex:parent-1::step_collab_1",
    ctx
  );
  assert.match(navHtml, /class="collab-node-main is-navigable" data-action="jump-session" data-session-id="codex:sub-77"/);
  assert.match(navHtml, /class="tool-expand-btn" data-action="toggle-step"/);

  const nonNavHtml = renderCollabNodeMarkup(
    "codex:parent-1",
    {
      id: "step_collab_2",
      stepKind: "collab",
      status: "ok",
      hasDetail: true,
      collab: {
        direction: "dispatch",
        peerTitle: "External Worker",
        canNavigate: false,
      },
    },
    "codex:parent-1::step_collab_2",
    ctx
  );
  assert.match(nonNavHtml, /class="collab-node-main is-expandable" data-action="toggle-step"/);
  assert.doesNotMatch(nonNavHtml, /data-action="jump-session"/);
});

test("Overhaul Unit: minimalist group chat markup omits idle stop/chain noise, collapses duplicate system pills, and removes completed telemetry strips", () => {
  const copy = UI_LOCALES.zh.rooms;
  const wbCopy = UI_LOCALES.zh.workbench;
  const members = [
    { id: "m_human", kind: "human", alias: "tongli", displayName: "TongLi", role: "owner", status: "idle" },
    { id: "m_lead", kind: "agent", alias: "lead", engine: "codex", sessionId: "s_lead", role: "master", status: "idle" },
    { id: "m_qa", kind: "agent", alias: "qa", engine: "claude", sessionId: "s_qa", role: "worker", status: "idle" },
  ];
  const idleDetail = {
    room: { id: "room_1", title: "UI Squad", runningCount: 0, maxSteps: 10, masterMemberId: "m_lead", status: "ready" },
    members,
    messages: [
      { id: "sys1", seq: 1, senderKind: "system", content: "已停止当前群内任务", createdAt: 1700000001000 },
      { id: "sys2", seq: 2, senderKind: "system", content: "已停止当前群内任务", createdAt: 1700000002000 },
      {
        id: "h1",
        seq: 3,
        senderKind: "human",
        senderAlias: "tongli",
        content: "检查一下这张图",
        skills: ["ui-frontend"],
        attachments: [{ id: "att_1", name: "shot.png", kind: "image", url: "/api/ui/attachments/file?id=att_1" }],
        createdAt: 1700000003000,
      },
      {
        id: "a1",
        seq: 4,
        senderKind: "agent",
        senderId: "m_lead",
        senderAlias: "lead",
        senderSessionKey: "codex:s_lead",
        engine: "codex",
        sessionId: "s_lead",
        content: "已检查完成。",
        status: "completed",
        createdAt: 1700000004000,
      },
    ],
    activeChain: { stepCount: 0, maxSteps: 10 },
  };

  const idleHeader = renderRoomHeaderMarkup({ detail: idleDetail, rightPanelOpen: false, copy, wbCopy, icons: OVERHAUL_MOCK_ICONS });
  assert.doesNotMatch(idleHeader, /room-kill-btn/, "Idle header must not show stop button");
  assert.doesNotMatch(idleHeader, /0\/10/, "Idle header must not show 0/10 chain pill");
  assert.match(idleHeader, /UI Squad/);

  const activeHeader = renderRoomHeaderMarkup({
    detail: {
      ...idleDetail,
      room: { ...idleDetail.room, runningCount: 1, activeChain: { stepCount: 2, softLimit: 10 } },
      members: members.map((m) => (m.id === "m_lead" ? { ...m, status: "running" } : m)),
    },
    rightPanelOpen: false,
    copy,
    wbCopy,
    icons: OVERHAUL_MOCK_ICONS,
  });
  assert.match(activeHeader, /room-kill-btn/, "Active running header should show stop button");
  assert.match(activeHeader, /2\/10/);

  const timelineHtml = renderRoomTimelineMarkup({
    detail: idleDetail,
    copy,
    icons: OVERHAUL_MOCK_ICONS,
    engineLabel: (e) => e,
    renderAttachments: (atts) => `<div class="turn-user-att-gallery">${atts.length}</div>`,
  });
  const sysMatches = timelineHtml.match(/class="room-system-pill /g) || [];
  assert.equal(sysMatches.length, 1, "Adjacent duplicate system messages must collapse to 1 caption");
  assert.doesNotMatch(timelineHtml, /room-telemetry-strip/, "Completed agent messages must not render telemetry strip");
  assert.doesNotMatch(timelineHtml, /#3|#4/, "Human and agent messages must omit raw #seq clutter");
  assert.match(timelineHtml, /room-msg-skill-tag">\/ui-frontend</);
  assert.match(timelineHtml, /turn-user-att-gallery/);
  assert.match(timelineHtml, /data-action="room-drilldown-session"/);

  const composerHtml = renderRoomComposerMarkup({
    detail: idleDetail,
    draft: "",
    sending: false,
    selectedSkills: ["ui-frontend"],
    attachments: [{ id: "a1", name: "p.png", kind: "image", previewUrl: "blob:x" }],
    copy,
    wbCopy,
    icons: OVERHAUL_MOCK_ICONS,
  });
  assert.doesNotMatch(composerHtml, /room-quick-chips/, "Group composer must not render bulky room-quick-chips");
  assert.match(composerHtml, /data-action="room-toggle-plus"/);
  assert.match(composerHtml, /data-action="room-toggle-mention"/);
  assert.match(composerHtml, /id="room-composer-file-input"/);
  assert.match(composerHtml, /id="room-composer-popover-region"/);
  assert.match(composerHtml, /id="room-composer-chips-region"/);

  const ranked = rankLocalSkills(
    [
      { name: "deploy-helper", description: "Deploy ui tools" },
      { name: "ui-frontend", description: "Frontend UI craft" },
      { name: "ui-audit", description: "UI audit" },
    ],
    "ui"
  );
  assert.equal(ranked[0].name, "ui-audit");
  assert.equal(ranked[1].name, "ui-frontend");
  assert.equal(ranked[2].name, "deploy-helper");

  const skillPop = renderRoomPopoverMarkup({
    detail: idleDetail,
    mode: "skills",
    skillQuery: "ui",
    skills: [
      { name: "ui-frontend", description: "Frontend UI craft" },
      { name: "git-ops", description: "Git helper" },
    ],
    copy,
    wbCopy,
    icons: OVERHAUL_MOCK_ICONS,
  });
  assert.match(skillPop, /ui-frontend/);
  assert.doesNotMatch(skillPop, /git-ops/);
});

test("Settings & List Unit: group card renders member count once and Mobile Settings aligns 1:1 with Desktop with plain copy", () => {
  const wbCopy = UI_LOCALES.zh.workbench;
  const copy = wbCopy.rooms;

  for (const roomSample of [
    { id: "r1", title: "Alpha Group", memberCount: 3, masterAlias: "lead", status: "ready", updatedAt: Date.now() },
    { id: "r2", title: "Quiet Group", memberCount: 3, status: "ready", updatedAt: Date.now() },
    {
      id: "r3",
      title: "Busy Group",
      memberCount: 3,
      masterAlias: "lead",
      status: "running",
      runningCount: 1,
      lastMessage: { kind: "human", summary: "Checking layout" },
      updatedAt: Date.now(),
    },
  ]) {
    const html = renderRoomItemMarkup(roomSample, { copy, icons: OVERHAUL_MOCK_ICONS });
    const countMatches = html.match(/3 位成员/g) || [];
    assert.equal(countMatches.length, 1, `Room card ${roomSample.id} must show member count exactly once: ${html}`);
  }

  const meRootHtml = renderMobileMeTabMarkup({
    serverName: "LocalMCP (tongli)",
    deviceId: "dev_1",
    devicesCount: 2,
    netTelemetryText: "云端中转 · 493ms",
    copy,
    wbCopy,
    icons: OVERHAUL_MOCK_ICONS,
  });
  assert.doesNotMatch(meRootHtml, /tg-me-profile/, "Mobile Settings root must not render redundant .tg-me-profile");
  assert.doesNotMatch(meRootHtml, /me-send-mode-seg|me-idle-stop-seg/, "Runtime controls must live in policy subview");
  assert.doesNotMatch(meRootHtml, /POLICY_ACK|POLICY\.md|远程空闲关闭/, "Settings root must not expose cryptic developer jargon");
  assert.match(meRootHtml, /协作与运行/);
  assert.match(meRootHtml, /默认放行/);

  const policySubHtml = renderMobileMeTabMarkup({
    meSubView: "policy",
    policy: { policyMd: "# Rules", policyAckToken: "tok_123", defaultRestrictedSandbox: false },
    runningSendMode: "steer",
    agentIdleStopMinutes: 60,
    copy,
    wbCopy,
    icons: OVERHAUL_MOCK_ICONS,
  });
  assert.match(policySubHtml, /me-seg-control is-cols-2 me-send-mode-seg/);
  assert.match(policySubHtml, /me-seg-control is-cols-4 me-idle-stop-seg/);
  assert.match(policySubHtml, /回答中发消息/);
  assert.match(policySubHtml, /中途插话/);
  assert.match(policySubHtml, /闲置休眠远程 AI/);
  assert.match(policySubHtml, /超时停用远程拉起的 AI 省内存/);
  assert.doesNotMatch(policySubHtml, /POLICY_ACK|POLICY\.md|远程空闲关闭/);

  const netSubHtml = renderMobileMeTabMarkup({
    meSubView: "network",
    routePref: "auto",
    copy,
    wbCopy,
    icons: OVERHAUL_MOCK_ICONS,
  });
  assert.match(netSubHtml, /me-seg-control is-cols-3 me-route-pref-seg/);
  assert.match(netSubHtml, /优先直连/);
  assert.match(netSubHtml, /仅中转/);

  // Desktop policy view locks all 3 runtime segmented controls to 262px (4U) with uniform h-8 height
  const desktopAppSrc = readFileSync(fileURLToPath(new URL("../../desktop/renderer-src/App.jsx", import.meta.url)), "utf8");
  const policySection = desktopAppSrc.match(/data-desktop-policy-view="true"[\s\S]*?\{view === "about"/);
  assert.ok(policySection, "Expected Desktop policy view section in App.jsx");
  assert.match(policySection[0], /inline-grid h-8 w-\[262px\] shrink-0 grid-cols-2/);
  assert.match(policySection[0], /inline-grid h-8 w-\[262px\] shrink-0 grid-cols-4/);
  assert.match(policySection[0], /inline-grid h-8 w-\[262px\] shrink-0 grid-cols-3/);
  assert.doesNotMatch(policySection[0], /auto-cols-\[minmax/, "Desktop policy runtime controls must use fixed w-[262px] grids");
});

test("Overhaul Playwright E2E: mobile single-row icon composer, mid-message / skill trigger, blank right launcher, collab direct jump, image retry & minimalist group chat", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright not available in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-mobile-overhaul-"));
  t.after(() => {
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  const postedRoomMessages = [];
  let retryImageReady = false;
  let uploadCounter = 0;

  const parentSession = {
    id: "codex:parent-session-1",
    engine: "codex",
    sessionId: "parent-session-1",
    title: "Mobile UX Overhaul Parent",
    cwd: "C:/work/demo-app",
    projectKey: "C:/work/demo-app",
    projectName: "demo-app",
    status: "ready",
    canReply: true,
    updatedAt: Date.now(),
    model: "gpt-5.4",
    timeline: [
      {
        seq: 1,
        kind: "user",
        text: "请看这两张截图",
        time: new Date().toISOString(),
        attachments: [
          {
            id: "att_fallback",
            name: "fallback-ok.png",
            kind: "image",
            mimeType: "image/png",
            path: "C:/work/demo-app/fallback-ok.png",
            url: "/api/ui/attachments/file?id=att_fallback_broken",
          },
          {
            id: "att_retry",
            name: "retry-img.png",
            kind: "image",
            mimeType: "image/png",
            path: "C:/work/demo-app/retry-img.png",
            url: "/api/ui/attachments/file?id=att_retry",
          },
        ],
      },
      {
        seq: 2,
        kind: "process_group",
        id: "pg_collab_1",
        time: new Date().toISOString(),
        steps: [
          {
            id: "step_sub_1",
            stepKind: "collab",
            status: "ok",
            hasDetail: true,
            durationMs: 920,
            detail: { input: { prompt: "Inspect layout" }, output: "Done" },
            collab: {
              direction: "dispatch",
              peerEngine: "codex",
              peerSessionId: "sub-child-1",
              peerTitle: "Frontend Subagent",
              canNavigate: true,
              promptPreview: "Fix mobile layout",
            },
          },
        ],
      },
      {
        seq: 3,
        kind: "assistant",
        text: "已派发子代理处理。",
        time: new Date().toISOString(),
      },
    ],
  };

  const subSession = {
    id: "codex:sub-child-1",
    engine: "codex",
    sessionId: "sub-child-1",
    parentSessionId: "codex:parent-session-1",
    isSubagent: true,
    title: "Frontend Subagent",
    cwd: "C:/work/demo-app",
    projectKey: "C:/work/demo-app",
    projectName: "demo-app",
    status: "ready",
    canReply: true,
    updatedAt: Date.now(),
    model: "gpt-5.4",
    timeline: [
      {
        seq: 1,
        kind: "user",
        text: "Fix mobile layout",
        time: new Date().toISOString(),
      },
      {
        seq: 2,
        kind: "assistant",
        text: "SUBAGENT_CONVERSATION_OPENED_OK",
        time: new Date().toISOString(),
      },
    ],
  };

  const mockRoomDetail = {
    room: {
      id: "room_ui_test",
      title: "Frontend Guild",
      status: "ready",
      runningCount: 0,
      maxSteps: 10,
      masterMemberId: "rm_lead",
      memberCount: 3,
      cwd: "C:/work/demo-app",
    },
    members: [
      { id: "rm_owner", kind: "human", alias: "tongli", displayName: "TongLi", role: "owner", status: "idle" },
      { id: "rm_lead", kind: "agent", alias: "lead", engine: "codex", sessionId: "parent-session-1", role: "master", status: "idle" },
      { id: "rm_coder", kind: "agent", alias: "coder", engine: "claude", sessionId: "sub-child-1", role: "worker", status: "idle" },
    ],
    messages: [
      { id: "m_sys_1", seq: 1, senderKind: "system", content: "已停止当前群内任务", createdAt: Date.now() - 50000 },
      { id: "m_sys_2", seq: 2, senderKind: "system", content: "已停止当前群内任务", createdAt: Date.now() - 40000 },
      {
        id: "m_h_1",
        seq: 3,
        senderKind: "human",
        senderAlias: "tongli",
        content: "先看下规范",
        skills: ["ui-frontend"],
        attachments: [{ id: "att_ok_room", name: "spec.png", kind: "image", mimeType: "image/png", url: "/api/ui/attachments/file?id=att_ok_room" }],
        createdAt: Date.now() - 30000,
      },
      {
        id: "m_a_1",
        seq: 4,
        senderKind: "agent",
        senderId: "rm_lead",
        senderAlias: "lead",
        senderSessionKey: "codex:parent-session-1",
        engine: "codex",
        sessionId: "parent-session-1",
        content: "收到，已按极简规范处理完成。",
        status: "completed",
        createdAt: Date.now() - 20000,
      },
    ],
    activeChain: { stepCount: 0, maxSteps: 10 },
  };

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;

    const sendJson = (obj, code = 200) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(body);
    };

    const readBody = () =>
      new Promise((resolve) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => resolve(Buffer.concat(chunks)));
      });

    if (pathname === "/__test/enable-retry-img" && req.method === "POST") {
      retryImageReady = true;
      sendJson({ ok: true });
      return;
    }

    if (pathname === "/__test/posted-room-messages") {
      sendJson({ ok: true, items: postedRoomMessages });
      return;
    }

    if (pathname === "/remote/chat" || pathname === "/remote/chat/") {
      const htmlPath = existsSync(path.join(OVERHAUL_PUBLIC_DIST_DIR, "index.html"))
        ? path.join(OVERHAUL_PUBLIC_DIST_DIR, "index.html")
        : path.join(OVERHAUL_PUBLIC_SRC_DIR, "index.html");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readFileSync(htmlPath));
      return;
    }

    if (pathname.startsWith("/assets/")) {
      const rel = pathname.slice("/assets/".length);
      const distCandidate = path.join(OVERHAUL_PUBLIC_DIST_DIR, rel);
      const srcCandidate = path.join(OVERHAUL_PUBLIC_SRC_DIR, rel);
      const filePath = existsSync(distCandidate) ? distCandidate : srcCandidate;
      if (!existsSync(filePath)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const ct =
        ext === ".js" || ext === ".mjs"
          ? "application/javascript; charset=utf-8"
          : ext === ".css"
          ? "text/css; charset=utf-8"
          : ext === ".woff2"
          ? "font/woff2"
          : ext === ".svg"
          ? "image/svg+xml"
          : "application/octet-stream";
      res.writeHead(200, { "Content-Type": ct });
      res.end(readFileSync(filePath));
      return;
    }

    const enginesList = [
      {
        engine: "antigravity",
        label: "Antigravity",
        available: true,
        canCreate: true,
        canReply: true,
        defaultModel: "gemini-4-pro-exp",
      },
      {
        engine: "codex",
        label: "Codex",
        available: true,
        canCreate: true,
        canReply: true,
        defaultModel: "gpt-5.4",
      },
    ];
    const modelsByEngine = {
      antigravity: {
        engine: "antigravity",
        defaultModel: "gemini-4-pro-exp",
        models: [
          { id: "gemini-4-pro-exp", label: "Gemini 4.0 Pro Experimental" },
          { id: "gemini-3-flash", label: "Gemini 3 Flash" },
        ],
      },
      codex: {
        engine: "codex",
        defaultModel: "gpt-5.4",
        models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
        efforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
    };
    const sessionsList = [
      {
        id: parentSession.id,
        engine: parentSession.engine,
        sessionId: parentSession.sessionId,
        title: parentSession.title,
        cwd: parentSession.cwd,
        projectKey: parentSession.projectKey,
        projectName: parentSession.projectName,
        status: parentSession.status,
        canReply: true,
        updatedAt: parentSession.updatedAt,
        preview: "已派发子代理处理。",
      },
    ];
    const projectsList = [{ key: "C:/work/demo-app", name: "demo-app", cwd: "C:/work/demo-app", count: 1 }];

    if (pathname === "/api/ui/bootstrap" || pathname === "/api/ui/auth/status") {
      sendJson({
        ok: true,
        authenticated: true,
        host: "test-host",
        serverName: "LocalPC",
        deviceId: "dev_local",
        version: "0.2.11",
        platform: "win32",
        capabilities: { agents: true, writes: true, shell: true, rooms: true },
        allowedRoots: ["C:/work/demo-app"],
        selfDevice: { deviceId: "dev_local", name: "LocalPC", platform: "win32" },
        engines: enginesList,
        modelsByEngine,
        sessions: sessionsList,
        projects: projectsList,
        rooms: [mockRoomDetail.room],
      });
      return;
    }

    if (pathname === "/api/ui/models") {
      sendJson({ ok: true, modelsByEngine });
      return;
    }

    if (pathname === "/api/ui/engines") {
      sendJson({ ok: true, engines: enginesList });
      return;
    }

    if (pathname === "/api/ui/sessions" && req.method === "GET") {
      const detailId = urlObj.searchParams.get("detail") || "";
      const stepId = urlObj.searchParams.get("step") || "";
      if (detailId && stepId) {
        sendJson({
          ok: true,
          step: {
            id: stepId,
            stepKind: "collab",
            input: { prompt: "Inspect layout" },
            output: "Done",
          },
        });
        return;
      }
      if (detailId === parentSession.id) {
        sendJson({ ok: true, session: parentSession });
        return;
      }
      if (detailId === subSession.id) {
        sendJson({ ok: true, session: subSession });
        return;
      }
      sendJson({ ok: true, sessions: sessionsList, projects: projectsList });
      return;
    }

    if (pathname === "/api/ui/sessions/permission-mode") {
      sendJson({
        ok: true,
        available: true,
        live: true,
        mode: "turbo",
        options: [
          { id: "turbo", label: "全自动" },
          { id: "ask", label: "按需确认" },
        ],
      });
      return;
    }

    if (pathname === "/api/ui/skills") {
      sendJson({
        ok: true,
        skills: [
          { name: "deploy-flow", description: "Deploy helper mention ui" },
          { name: "ui-frontend", description: "Occam razor frontend UI system" },
          { name: "git-helper", description: "Git helper" },
        ],
      });
      return;
    }

    if (pathname === "/api/ui/rooms" && req.method === "GET") {
      sendJson({ ok: true, rooms: [mockRoomDetail.room] });
      return;
    }

    if (pathname === "/api/ui/rooms/room_ui_test" && req.method === "GET") {
      sendJson({ ok: true, ...mockRoomDetail });
      return;
    }

    if (pathname === "/api/ui/rooms/room_ui_test/messages" && req.method === "POST") {
      void readBody().then((buf) => {
        let payload = {};
        try {
          payload = JSON.parse(buf.toString("utf8") || "{}");
        } catch {}
        postedRoomMessages.push(payload);
        const msg = {
          id: `m_posted_${postedRoomMessages.length}`,
          seq: mockRoomDetail.messages.length + 1,
          senderKind: "human",
          senderAlias: "tongli",
          content: String(payload.content || ""),
          skills: Array.isArray(payload.skills) ? payload.skills : [],
          attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
          createdAt: Date.now(),
        };
        mockRoomDetail.messages.push(msg);
        sendJson({ ok: true, message: msg, dispatches: [] });
      });
      return;
    }

    if (pathname === "/api/ui/attachments/upload" && req.method === "POST") {
      void readBody().then(() => {
        uploadCounter += 1;
        const id = `att_up_${uploadCounter}`;
        sendJson({
          ok: true,
          attachment: {
            id,
            name: `upload-${uploadCounter}.png`,
            kind: "image",
            mimeType: "image/png",
            size: OVERHAUL_PNG_1X1.length,
            path: `C:/work/demo-app/uploads/upload-${uploadCounter}.png`,
            url: `/api/ui/attachments/file?id=${id}`,
            previewUrl: `/api/ui/attachments/file?id=${id}`,
          },
        });
      });
      return;
    }

    if (pathname === "/api/ui/attachments/file") {
      const id = urlObj.searchParams.get("id") || "";
      if (id === "att_fallback_broken") {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      if (id === "att_retry" && !retryImageReady) {
        res.writeHead(404);
        res.end("not ready");
        return;
      }
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      res.end(OVERHAUL_PNG_1X1);
      return;
    }

    if (pathname === "/api/ui/workspace/file-raw") {
      const p = String(urlObj.searchParams.get("path") || "");
      if (p.includes("retry-img.png") && !retryImageReady) {
        res.writeHead(404);
        res.end("not ready");
        return;
      }
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      res.end(OVERHAUL_PNG_1X1);
      return;
    }

    if (pathname === "/api/ui/workspace/files") {
      sendJson({
        ok: true,
        cwd: "C:/work/demo-app",
        sub: "",
        entries: [
          { name: "README.md", relPath: "README.md", path: "C:/work/demo-app/README.md", type: "file", size: 120 },
          { name: "src", relPath: "src", path: "C:/work/demo-app/src", type: "dir" },
        ],
      });
      return;
    }

    if (pathname === "/api/ui/workspace/file") {
      sendJson({
        ok: true,
        kind: "text",
        path: "C:/work/demo-app/README.md",
        relPath: "README.md",
        name: "README.md",
        content: "# Demo App\n",
        totalLines: 1,
      });
      return;
    }

    if (pathname === "/api/ui/events" || pathname === "/api/ui/stream" || pathname.endsWith("/stream")) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": ok\n\n");
      req.on("close", () => {
        try {
          res.end();
        } catch {}
      });
      return;
    }

    sendJson({ ok: true });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const addr = server.address();
  const origin = `http://127.0.0.1:${addr.port}`;

  const samplePng1 = path.join(tmpRoot, "sample-1.png");
  const samplePng2 = path.join(tmpRoot, "sample-2.png");
  const samplePng3 = path.join(tmpRoot, "sample-3.png");
  writeFileSync(samplePng1, OVERHAUL_PNG_1X1);
  writeFileSync(samplePng2, OVERHAUL_PNG_1X1);
  writeFileSync(samplePng3, OVERHAUL_PNG_1X1);

  const pyScriptPath = path.join(tmpRoot, "verify_overhaul.py");
  writeFileSync(
    pyScriptPath,
    `
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
png_paths = sys.argv[2:5]
png_path = png_paths[0]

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

    errors = []
    ctx = browser.new_context(viewport={"width": 375, "height": 812}, has_touch=True, is_mobile=True)
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    page.on("console", lambda m: errors.append(f"console: {m.text}") if m.type == "error" and "404" not in m.text and "Failed to load resource" not in m.text and "WebSocket connection" not in m.text else None)

    page.goto(origin + "/remote/chat", wait_until="domcontentloaded")
    page.evaluate("() => { localStorage.clear(); localStorage.setItem('lmcp_ui_lang', 'zh'); localStorage.setItem('lmcp_ui_session_view', 'recent'); }")
    page.goto(origin + "/remote/chat", wait_until="networkidle")
    page.wait_for_selector('.session-item[data-id="codex:parent-session-1"]', timeout=10000)

    # 1. Open New Draft Session -> verify mobile single-row icon composer + generous model button
    page.locator('.mobile-quick-add-btn[data-action="toggle-mobile-quick-add"]').click()
    page.wait_for_selector('[data-action="open-create"]:visible', timeout=8000)
    page.locator('[data-action="open-create"]:visible').first.click()
    page.wait_for_selector('#composer-form .composer-model-btn', timeout=10000)
    page.wait_for_timeout(150)

    bar_metrics = page.evaluate("""() => {
        const bar = document.querySelector('#composer-form .composer-bar');
        const plus = document.querySelector('#composer-form .composer-plus-btn');
        const perm = document.querySelector('#composer-form .composer-ag-perm-btn');
        const eng = document.querySelector('#composer-form .composer-engine-btn');
        const model = document.querySelector('#composer-form .composer-model-btn');
        const send = document.querySelector('#composer-form .composer-send-btn');
        const btns = [plus, perm, eng, model, send].filter(Boolean);
        const rects = btns.map(el => {
            const r = el.getBoundingClientRect();
            return { cls: el.className, w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top), right: Math.round(r.right) };
        });
        const permTextDisp = perm ? getComputedStyle(perm.querySelector('.composer-ag-perm-btn-text')).display : null;
        const engTextDisp = eng ? getComputedStyle(eng.querySelector('.composer-engine-btn-text')).display : null;
        const modelTextDisp = model ? getComputedStyle(model.querySelector('.composer-model-btn-text')).display : null;
        return {
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
            barRight: Math.round(bar.getBoundingClientRect().right),
            rects,
            permTextDisp,
            engTextDisp,
            modelTextDisp,
            modelWidth: model ? Math.round(model.getBoundingClientRect().width) : 0,
            iconWidths: [plus, perm, eng, send].filter(Boolean).map(el => Math.round(el.getBoundingClientRect().width)),
        };
    }""")
    assert not bar_metrics["overflow"], f"Horizontal overflow on 375px draft composer: {bar_metrics}"
    tops = [r["top"] for r in bar_metrics["rects"]]
    assert max(tops) - min(tops) <= 4, f"Mobile composer bar wrapped to multiple rows: {bar_metrics}"
    assert bar_metrics["permTextDisp"] == "none", f"Permission label must be hidden on mobile: {bar_metrics}"
    assert bar_metrics["engTextDisp"] == "none", f"Engine label must be hidden on mobile: {bar_metrics}"
    assert bar_metrics["modelTextDisp"] != "none", f"Model label must stay visible on mobile: {bar_metrics}"
    assert bar_metrics["modelWidth"] >= 120, f"Model button crushed too narrow on 375px: {bar_metrics}"
    assert all(34 <= w <= 38 for w in bar_metrics["iconWidths"]), f"Icon buttons must be uniform ~36px: {bar_metrics}"

    # 2. Compact horizontal 56x56 pending image strip (3 attached images)
    page.locator('#composer-file-input').set_input_files(png_paths)
    page.wait_for_function("() => document.querySelectorAll('#composer-form .composer-att-chip.is-image-tile:not(.is-uploading)').length === 3", timeout=10000)
    strip_metrics = page.evaluate("""() => {
        const strip = document.querySelector('#composer-form .composer-att-strip');
        const tiles = Array.from(document.querySelectorAll('#composer-form .composer-att-chip.is-image-tile'));
        return {
            stripH: strip ? Math.round(strip.getBoundingClientRect().height) : 0,
            tiles: tiles.map(t => ({ w: Math.round(t.getBoundingClientRect().width), h: Math.round(t.getBoundingClientRect().height), top: Math.round(t.getBoundingClientRect().top) })),
        };
    }""")
    assert strip_metrics["stripH"] <= 82, f"Pending image tiles must stay compact single row: {strip_metrics}"
    assert all(50 <= t["w"] <= 64 and 50 <= t["h"] <= 64 for t in strip_metrics["tiles"]), f"Expected ~56x56 tiles: {strip_metrics}"
    assert len(set(t["top"] for t in strip_metrics["tiles"])) == 1, f"Tiles must align in one horizontal row: {strip_metrics}"

    # 3. Mid-message inline / skill trigger without recreating #composer-input + local skills ranked first
    page.evaluate("() => { window.__savedComposerInput = document.getElementById('composer-input'); }")
    page.locator('#composer-input').click()
    page.locator('#composer-input').fill("请帮我优化按钮 /ui")
    page.wait_for_selector('#composer-popover-region [data-combo-popover="skills"] [data-action="toggle-skill-item"]', timeout=8000)
    skill_pop_info = page.evaluate("""() => {
        const sameNode = window.__savedComposerInput === document.getElementById('composer-input');
        const items = Array.from(document.querySelectorAll('#composer-popover-region [data-combo-popover="skills"] .combo-item')).map(el => ({
            action: el.dataset.action || '',
            name: el.dataset.skill || el.dataset.preset || el.dataset.capability || '',
            text: (el.textContent || '').trim(),
        }));
        const pop = document.querySelector('#composer-popover-region [data-combo-popover="skills"]').getBoundingClientRect();
        const hdr = document.getElementById('detail-header-region').getBoundingClientRect();
        return { sameNode, items, popTop: Math.round(pop.top), popH: Math.round(pop.height), hdrBottom: Math.round(hdr.bottom) };
    }""")
    assert skill_pop_info["sameNode"], "Typing / in composer must NOT recreate #composer-input DOM node"
    assert skill_pop_info["items"][0]["action"] == "toggle-skill-item" and skill_pop_info["items"][0]["name"] == "ui-frontend", f"Local skill ui-frontend must rank FIRST: {skill_pop_info}"
    assert skill_pop_info["popTop"] >= skill_pop_info["hdrBottom"] - 1, f"Skill popover overlapped detail header: {skill_pop_info}"
    assert skill_pop_info["popH"] <= 320, f"Skill popover too tall on phone: {skill_pop_info}"

    page.locator('#composer-popover-region [data-action="toggle-skill-item"][data-skill="ui-frontend"]').click()
    page.wait_for_timeout(120)
    after_pick = page.evaluate("""() => ({
        sameNode: window.__savedComposerInput === document.getElementById('composer-input'),
        val: document.getElementById('composer-input')?.value || '',
        hasChip: Boolean(document.querySelector('#composer-form [data-action="remove-skill-chip"][data-skill="ui-frontend"]')),
    })""")
    assert after_pick["sameNode"], "Picking skill should keep #composer-input intact"
    assert "/ui" not in after_pick["val"] and "请帮我优化按钮" in after_pick["val"], f"/ui token must be stripped: {after_pick}"
    assert after_pick["hasChip"], f"Selected skill chip missing: {after_pick}"

    # 4. Open Parent Session -> test blank right workspace launcher, image fallback+retry, and collab direct jump + back stack
    page.locator('#detail-header-region [data-action="back-list"]').click()
    page.wait_for_selector('.session-item[data-id="codex:parent-session-1"]', timeout=8000)
    page.locator('.session-item[data-id="codex:parent-session-1"]').click()
    page.wait_for_selector('#timeline-region .turn-user-att-img-btn', timeout=10000)
    if page.locator('#timeline-region .collab-node-main.is-navigable').count() == 0:
        page.locator('#timeline-region [data-action="toggle-process"]').first.click()
    page.wait_for_selector('#timeline-region .collab-node-main.is-navigable', timeout=10000)

    # 4a. Blank Right Workspace Launcher (top-anchored, zero vertical shift on search)
    page.locator('#detail-header-region [data-action="toggle-right-panel"]').click()
    page.wait_for_selector('#right-pane-region .wb-launcher.is-blank-stage', timeout=8000)
    launcher_idle = page.evaluate("""() => {
        const head = document.querySelector('#right-pane-region .right-pane-head').getBoundingClientRect();
        const search = document.querySelector('#right-pane-region .wb-launcher-search-wrap').getBoundingClientRect();
        return {
            hasFiles: Boolean(document.querySelector('#wb-launcher-list [data-action="set-right-tab"][data-tab="files"]')),
            hasShell: Boolean(document.querySelector('#wb-launcher-list [data-action="set-right-tab"][data-tab="shell"]')),
            hasDiff: Boolean(document.querySelector('#wb-launcher-list [data-action="set-right-tab"][data-tab="diff"]')),
            hasSubagents: Boolean(document.querySelector('#wb-launcher-list [data-action="set-right-tab"][data-tab="subagents"]')),
            rawFileRows: document.querySelectorAll('#wb-launcher-list [data-action="launcher-open-file"]').length,
            headBottom: Math.round(head.bottom),
            searchTop: Math.round(search.top),
        };
    }""")
    assert launcher_idle["hasFiles"] and launcher_idle["hasShell"] and launcher_idle["hasDiff"] and launcher_idle["hasSubagents"], f"Missing launcher entry cards: {launcher_idle}"
    assert launcher_idle["rawFileRows"] == 0, f"Blank launcher must not dump raw workspace file rows before searching: {launcher_idle}"
    assert 0 <= launcher_idle["searchTop"] - launcher_idle["headBottom"] <= 36, f"Mobile blank launcher must anchor near top below right-pane-head: {launcher_idle}"

    # Type query in launcher search -> files load & filter without search-box jump; open README.md then close tab -> returns to blank launcher
    page.locator('#wb-launcher-search').fill("README")
    page.wait_for_selector('#wb-launcher-list [data-action="launcher-open-file"]', timeout=8000)
    search_top_after = page.evaluate("() => Math.round(document.querySelector('#right-pane-region .wb-launcher-search-wrap').getBoundingClientRect().top)")
    assert abs(search_top_after - launcher_idle["searchTop"]) <= 2, f"Launcher search bar must not jump vertically when typing: before={launcher_idle['searchTop']} after={search_top_after}"
    page.locator('#wb-launcher-list [data-action="launcher-open-file"]').first.click()
    page.wait_for_selector('#right-pane-region .right-tab-item.is-file-tab .right-tab-close', timeout=8000)
    page.locator('#right-pane-region .right-tab-item.is-file-tab .right-tab-close').first.click()
    page.wait_for_selector('#right-pane-region .wb-launcher.is-blank-stage', timeout=8000)
    page.locator('#right-pane-region [data-action="toggle-right-panel"]').click()
    page.wait_for_timeout(120)

    # 4b. Image Preview Fallback Chain + Broken Image In-Place Retry
    page.wait_for_function("""() => {
        const btns = Array.from(document.querySelectorAll('#timeline-region .turn-user-att-img-btn'));
        if (btns.length < 2) return false;
        const img0 = btns[0].querySelector('img.turn-user-att-thumb');
        return Boolean(img0 && img0.complete && img0.naturalWidth > 0 && !btns[0].classList.contains('is-broken') && btns[1].classList.contains('is-broken'));
    }""", timeout=10000)

    page.evaluate("async (o) => { await fetch(o + '/__test/enable-retry-img', { method: 'POST' }); }", origin)
    page.locator('#timeline-region .turn-user-att-img-btn.is-broken').first.click()
    page.wait_for_function("""() => {
        const btns = Array.from(document.querySelectorAll('#timeline-region .turn-user-att-img-btn'));
        const img1 = btns[1]?.querySelector('img.turn-user-att-thumb');
        return Boolean(img1 && img1.complete && img1.naturalWidth > 0 && !btns[1].classList.contains('is-broken'));
    }""", timeout=10000)

    # 4c. Collab Card Direct Navigation + Mobile Return Stack + Independent Chevron Expand
    page.locator('#timeline-region .collab-node-main.is-navigable').first.click()
    page.wait_for_function("() => (document.getElementById('timeline-region')?.textContent || '').includes('SUBAGENT_CONVERSATION_OPENED_OK')", timeout=10000)
    page.locator('#detail-header-region [data-action="back-list"]').click()
    page.wait_for_selector('#timeline-region .turn-user-att-img-btn', timeout=10000)
    if page.locator('#timeline-region .collab-node-main.is-navigable').count() == 0:
        page.locator('#timeline-region [data-action="toggle-process"]').first.click()
    page.wait_for_selector('#timeline-region .collab-node-main.is-navigable', timeout=10000)
    page.locator('#timeline-region .collab-node-wrap .tool-expand-btn').first.click()
    page.wait_for_selector('#timeline-region .collab-node-wrap.is-open', timeout=8000)

    # 5. Minimalist Group Chat & Composer (+ add area, @ mention, / local skill, file upload & send payload)
    page.locator('#detail-header-region [data-action="back-list"]').click()
    page.wait_for_selector('[data-room-id="room_ui_test"]', timeout=10000)
    page.locator('[data-room-id="room_ui_test"]').first.click()
    page.wait_for_selector('#room-composer-input', timeout=10000)

    room_audit = page.evaluate("""() => ({
        hasKillBtn: Boolean(document.querySelector('#detail-header-region .room-kill-btn')),
        hasQuickChips: Boolean(document.querySelector('.room-quick-chips')),
        hasTelemetryStrip: Boolean(document.querySelector('#timeline-region .room-telemetry-strip')),
        sysPillCount: document.querySelectorAll('#timeline-region .room-system-pill').length,
        hasPlusBtn: Boolean(document.querySelector('#room-composer-form [data-action="room-toggle-plus"]')),
        hasAtBtn: Boolean(document.querySelector('#room-composer-form [data-action="room-toggle-mention"]')),
    })""")
    assert not room_audit["hasKillBtn"], f"Idle group header must hide stop button: {room_audit}"
    assert not room_audit["hasQuickChips"], f"Group composer must remove bulky quick chips: {room_audit}"
    assert not room_audit["hasTelemetryStrip"], f"Completed agent message must omit telemetry strip: {room_audit}"
    assert room_audit["sysPillCount"] == 1, f"Duplicate system pills must collapse to 1: {room_audit}"
    assert room_audit["hasPlusBtn"] and room_audit["hasAtBtn"], f"Group composer missing + or @ trigger: {room_audit}"

    page.locator('#room-composer-form [data-action="room-toggle-plus"]').click()
    page.wait_for_selector('#room-composer-popover-region [data-action="room-plus-upload-file"]', timeout=6000)
    assert page.locator('#room-composer-popover-region [data-action="room-plus-open-skills"]').count() == 1
    assert page.locator('#room-composer-popover-region [data-action="room-plus-open-mention"]').count() == 1

    page.evaluate("() => { window.__savedRoomInput = document.getElementById('room-composer-input'); }")
    page.locator('#room-composer-input').click()
    page.locator('#room-composer-input').fill("帮忙看下 @co")
    page.wait_for_selector('#room-composer-popover-region [data-action="room-insert-mention"][data-mention="@coder"]', timeout=6000)
    assert page.evaluate("() => window.__savedRoomInput === document.getElementById('room-composer-input')"), "Typing @ in room composer must NOT recreate textarea"
    page.locator('#room-composer-popover-region [data-action="room-insert-mention"][data-mention="@coder"]').click()
    page.wait_for_timeout(80)
    assert "@coder " in (page.locator('#room-composer-input').input_value() or "")

    cur_val = page.locator('#room-composer-input').input_value()
    page.locator('#room-composer-input').fill(cur_val + "/ui")
    page.wait_for_selector('#room-composer-popover-region [data-action="room-pick-skill"][data-skill="ui-frontend"]', timeout=6000)
    assert page.evaluate("() => window.__savedRoomInput === document.getElementById('room-composer-input')"), "Typing / in room composer must NOT recreate textarea"
    page.locator('#room-composer-popover-region [data-action="room-pick-skill"][data-skill="ui-frontend"]').click()
    page.wait_for_selector('#room-composer-chips-region [data-action="room-remove-skill"][data-skill="ui-frontend"]', timeout=6000)
    assert "/ui" not in (page.locator('#room-composer-input').input_value() or "")

    page.locator('#room-composer-file-input').set_input_files([png_path])
    page.wait_for_function("() => document.querySelectorAll('#room-composer-chips-region .composer-att-chip.is-image-tile:not(.is-uploading)').length === 1", timeout=8000)
    page.locator('#room-composer-form [data-action="room-send"], #room-composer-form button[type="submit"]').first.click()
    page.wait_for_function("""async (o) => {
        const res = await fetch(o + '/__test/posted-room-messages');
        const d = await res.json();
        return Array.isArray(d.items) && d.items.length >= 1;
    }""", arg=origin, timeout=10000)

    posted = page.evaluate("async (o) => (await (await fetch(o + '/__test/posted-room-messages')).json()).items", origin)
    assert len(posted) == 1, f"Expected 1 posted room message: {posted}"
    assert "@coder" in posted[0].get("content", ""), f"Expected @coder in posted content: {posted[0]}"
    assert posted[0].get("skills") == ["ui-frontend"], f"Expected skills=['ui-frontend'] in room payload: {posted[0]}"
    assert len(posted[0].get("attachments") or []) == 1, f"Expected 1 attachment in room payload: {posted[0]}"

    # 6. Messages list 375x812 search-filter-row exact pixel alignment + group card single member count + Settings alignment
    page.locator('#detail-header-region [data-action="back-list"]').click()
    page.wait_for_selector('.search-filter-row .session-pane-more-btn', timeout=8000)
    row_geom = page.evaluate("""() => {
        const box = document.querySelector('.search-filter-row > .search-box')?.getBoundingClientRect();
        const inp = document.querySelector('.search-filter-row .search-input')?.getBoundingClientRect();
        const flt = document.querySelector('.search-filter-row .mobile-filter-toggle-btn')?.getBoundingClientRect();
        const more = document.querySelector('.search-filter-row .session-pane-more-btn')?.getBoundingClientRect();
        const roomText = document.querySelector('.room-list-item[data-room-id="room_ui_test"]')?.textContent || '';
        const memberOccurrences = (roomText.match(/3 位成员/g) || []).length;
        return {
            boxH: box?.height || 0,
            inpH: inp?.height || 0,
            fltW: flt?.width || 0, fltH: flt?.height || 0,
            moreW: more?.width || 0, moreH: more?.height || 0,
            memberOccurrences,
        };
    }""")
    assert abs(row_geom["boxH"] - 36) <= 0.5 and abs(row_geom["inpH"] - 36) <= 0.5, f"Search input must be 36px on 375px phone: {row_geom}"
    assert abs(row_geom["fltH"] - 36) <= 0.5 and abs(row_geom["fltW"] - 36) <= 0.5, f"Filter button must be 36x36 on 375px phone: {row_geom}"
    assert abs(row_geom["moreH"] - 36) <= 0.5 and abs(row_geom["moreW"] - 36) <= 0.5, f"More button must be 36x36 on 375px phone: {row_geom}"
    assert row_geom["memberOccurrences"] == 1, f"Group card must display member count exactly once: {row_geom}"

    page.locator('#mobile-bottom-nav .mobile-bottom-tab[data-mobile-tab="me"]').click()
    page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]', timeout=8000)
    page.locator('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]').click()
    page.wait_for_selector('.me-idle-stop-seg', timeout=8000)
    pol_geom = page.evaluate("""() => {
        const s = document.querySelector('.me-send-mode-seg')?.getBoundingClientRect();
        const i = document.querySelector('.me-idle-stop-seg')?.getBoundingClientRect();
        return { sW: s?.width || 0, sH: s?.height || 0, iW: i?.width || 0, iH: i?.height || 0 };
    }""")
    assert abs(pol_geom["sW"] - pol_geom["iW"]) <= 1.0 and abs(pol_geom["sH"] - 36) <= 0.5 and abs(pol_geom["iH"] - 36) <= 0.5, f"Policy segmented controls misaligned: {pol_geom}"
    page.locator('[data-action="me-subview-back"]').click()
    page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="general"]', timeout=8000)
    page.locator('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="general"]').click()
    page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="network"]', timeout=8000)
    page.locator('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="network"]').click()
    page.wait_for_selector('.me-route-pref-seg', timeout=8000)
    net_geom = page.evaluate("""() => {
        const r = document.querySelector('.me-route-pref-seg')?.getBoundingClientRect();
        const btns = Array.from(document.querySelectorAll('.me-route-pref-seg .lang-seg-btn')).map(b => b.getBoundingClientRect().width);
        return { rW: r?.width || 0, rH: r?.height || 0, btns };
    }""")
    assert abs(net_geom["rH"] - 36) <= 0.5 and len(net_geom["btns"]) == 3 and max(net_geom["btns"]) - min(net_geom["btns"]) <= 1.5, f"Network route segmented control misaligned: {net_geom}"

    assert not errors, f"Unexpected console/page errors: {errors}"
    ctx.close()
    browser.close()
    print("PASS_MOBILE_CHAT_GROUP_OVERHAUL")
`,
    "utf8"
  );

  const run = await runPythonAsync(pyBin, [pyScriptPath, origin, samplePng1, samplePng2, samplePng3], 90000);
  if (run.stdout.includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "No headless Chromium/Edge binary available");
    return;
  }
  assert.equal(run.status, 0, `Playwright overhaul E2E failed (code=${run.status}):\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
  assert.ok(run.stdout.includes("PASS_MOBILE_CHAT_GROUP_OVERHAUL"), `Missing pass marker:\n${run.stdout}`);
});
