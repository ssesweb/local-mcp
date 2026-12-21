import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgentHub } from "../../src/agents/hub.js";
import {
  collectPendingAsyncWork,
  readAntigravityBgTaskLogTail,
} from "../../src/agents/providers/antigravity-transcript.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import { UI_LOCALES } from "../../src/ui/copy.js";
import { buildSessionDeltaEvent, computeSessionDeltaSignature } from "../../src/ui/session-stream.js";
import { parseAntigravityEntries } from "../../src/ui/sessions/antigravity.js";
import { applyActiveRuntimeStatusToTimeline } from "../../src/ui/sessions/controller-helpers.js";
import { enrichToolStepWithOutput, normalizeToolStep } from "../../src/ui/tool-normalizer.js";

function resolvePlaywrightPython() {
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

function runPythonCheck(bin, args, timeoutMs = 90000) {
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

test("Antigravity background task and subagent extraction ignores daemons and clears on completion", () => {
  const now = Date.now();
  const subUuid = "11111111-2222-4333-8444-555555555555";
  const entries = [
    {
      step_index: 1,
      source: "USER",
      type: "USER_INPUT",
      content: "Run tests and audit in parallel",
      created_at: new Date(now - 20_000).toISOString(),
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Launching background test command, daemon server, and subagent.",
      tool_calls: [
        {
          id: "tc_bg",
          name: "run_command",
          args: {
            CommandLine: "npm test",
            toolSummary: "Run unit tests",
            IsDaemon: false,
            WaitMsBeforeAsync: 500,
          },
          status: "DONE",
        },
        {
          id: "tc_daemon",
          name: "run_command",
          args: {
            CommandLine: "npm run dev",
            toolSummary: "Dev server",
            IsDaemon: true,
            WaitMsBeforeAsync: 500,
          },
          status: "DONE",
        },
        {
          id: "tc_sub",
          name: "invoke_subagent",
          args: {
            Role: "UI Auditor",
            TypeName: "self",
            Prompt: "Check UI alignment",
          },
          status: "DONE",
        },
      ],
      created_at: new Date(now - 18_000).toISOString(),
    },
    {
      step_index: 3,
      source: "TOOL",
      type: "TOOL_RESPONSE",
      tool_call_id: "tc_bg",
      name: "run_command",
      status: "RUNNING",
      content: "Tool is running as a background task with task id: bg_task_001\nTask Description: Run unit tests",
      created_at: new Date(now - 17_000).toISOString(),
    },
    {
      step_index: 4,
      source: "TOOL",
      type: "TOOL_RESPONSE",
      tool_call_id: "tc_daemon",
      name: "run_command",
      status: "RUNNING",
      content: "Tool is running as a background task with task id: daemon_task_002\nTask Description: Dev server",
      created_at: new Date(now - 16_000).toISOString(),
    },
    {
      step_index: 5,
      source: "TOOL",
      type: "TOOL_RESPONSE",
      tool_call_id: "tc_sub",
      name: "invoke_subagent",
      status: "DONE",
      content: `Created the following subagent: {"conversationId":"${subUuid}"}`,
      created_at: new Date(now - 15_000).toISOString(),
    },
  ];

  const pending = collectPendingAsyncWork(entries);
  assert.equal(pending.activeBackgroundTasks.length, 1);
  assert.equal(pending.activeBackgroundTasks[0].taskId, "bg_task_001");
  assert.equal(pending.activeBackgroundTasks[0].summary, "Run unit tests");
  assert.equal(pending.activeBackgroundTasks[0].commandLine, "npm test");
  assert.equal(pending.pendingSubagents.length, 1);
  assert.equal(pending.pendingSubagents[0].conversationId, subUuid);
  assert.equal(pending.pendingSubagents[0].role, "UI Auditor");

  const fakeLogFile = path.join(os.tmpdir(), ".gemini", "antigravity", "brain", "aaaaaaaa-1111-4111-8111-111111111111", ".system_generated", "logs", "transcript.jsonl");
  const parsed = parseAntigravityEntries(
    (onLine) => {
      for (const e of entries) onLine(JSON.stringify(e));
      return { mtimeMs: now, size: 1024 };
    },
    {
      id: "aaaaaaaa-1111-4111-8111-111111111111",
      logFile: fakeLogFile,
      mtimeMs: now,
      size: 1024,
      needFull: true,
    }
  );
  assert.equal(parsed.activeBackgroundTasks.length, 1);
  assert.equal(parsed.activeBackgroundTasks[0].taskId, "bg_task_001");
  assert.ok(parsed.activeBackgroundTasks[0].logPath.endsWith(path.join("tasks", "bg_task_001.log")));
  assert.equal(parsed.activeSubagents.length, 1);
  assert.equal(parsed.activeSubagents[0].conversationId, subUuid);
  assert.equal(parsed.activeSubagents[0].role, "UI Auditor");

  // Timeline card running state correction
  const updatedTimeline = applyActiveRuntimeStatusToTimeline(
    parsed.timeline,
    parsed.activeBackgroundTasks,
    parsed.activeSubagents
  );
  const pg = updatedTimeline.find((it) => it.kind === "process_group");
  assert.ok(pg, "expected process_group in timeline");
  const bgStep = pg.steps.find((st) => st.bgTaskId === "bg_task_001");
  assert.ok(bgStep, "expected bg run_command step with bgTaskId");
  assert.equal(bgStep.status, "running", "active background task step must show running");
  const subStep = pg.steps.find((st) => st.stepKind === "collab" && st.collab?.peerSessionId === subUuid);
  assert.ok(subStep, "expected invoke_subagent collab step");
  assert.equal(subStep.status, "running", "active subagent step must show running");
  assert.equal(subStep.collab.status, "running", "active subagent collab card must show running");

  // SSE session_delta exposure and signature sensitivity
  const deltaActive = buildSessionDeltaEvent(parsed, "test");
  assert.equal(deltaActive.activeBackgroundTasks.length, 1);
  assert.equal(deltaActive.activeSubagents.length, 1);
  const sigActive = computeSessionDeltaSignature(parsed);
  const sigIdle = computeSessionDeltaSignature({ ...parsed, activeBackgroundTasks: [], activeSubagents: [] });
  assert.notEqual(sigActive, sigIdle, "session delta signature must change when active bg tasks/subagents change");

  // Completion envelopes clear active work
  const completed = collectPendingAsyncWork([
    ...entries,
    {
      step_index: 6,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>[Message] timestamp=${new Date(now - 5_000).toISOString()} sender=bg_task_001 priority=MESSAGE_PRIORITY_HIGH content=Task id "bg_task_001" finished with exit code 0</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 7,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>[Message] timestamp=${new Date(now - 4_000).toISOString()} sender=${subUuid} priority=MESSAGE_PRIORITY_HIGH content=Done auditing UI</SYSTEM_MESSAGE>`,
    },
  ]);
  assert.equal(completed.activeBackgroundTasks.length, 0);
  assert.equal(completed.pendingSubagents.length, 0);
});

test("readAntigravityBgTaskLogTail reads bounded tail and blocks path traversal", () => {
  const tmpRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "lmcp-bg-log-")));
  try {
    const sid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const taskId = "bg_cmd_99";
    const tasksDir = path.join(tmpRoot, ".gemini", "antigravity", "brain", sid, ".system_generated", "tasks");
    mkdirSync(tasksDir, { recursive: true });
    const lines = Array.from({ length: 120 }, (_, i) => `log line ${i + 1}`);
    writeFileSync(path.join(tasksDir, `${taskId}.log`), `${lines.join("\n")}\n`, "utf8");

    const okRes = readAntigravityBgTaskLogTail(`antigravity:${sid}`, taskId, { homeDir: tmpRoot, lines: 15 });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.exists, true);
    assert.equal(okRes.lineCount, 15);
    assert.equal(okRes.truncated, true);
    assert.ok(okRes.totalBytes > 0);
    assert.ok(okRes.updatedAt.length > 0);
    assert.equal(okRes.text.split("\n")[0], "log line 106");
    assert.equal(okRes.text.split("\n")[14], "log line 120");

    const missingRes = readAntigravityBgTaskLogTail(sid, "bg_not_yet", { homeDir: tmpRoot, lines: 20 });
    assert.equal(missingRes.ok, true);
    assert.equal(missingRes.exists, false);
    assert.equal(missingRes.text, "");

    const badCases = [
      ["../etc", taskId],
      ["codex:" + sid, taskId],
      [sid, "../../secret"],
      [sid, "a/b"],
      [sid, "a\\b"],
      [sid, "foo..bar"],
      ["", taskId],
      [sid, ""],
    ];
    for (const [badSid, badTid] of badCases) {
      const r = readAntigravityBgTaskLogTail(badSid, badTid, { homeDir: tmpRoot, lines: 20 });
      assert.equal(r.ok, false, `expected rejection for sessionId=${badSid} taskId=${badTid}`);
      assert.equal(r.status, 400);
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("bgTasks CSS and 9-locale copy obey theme variable, font >=13px, radius <=3px, and zero hardcoded gold rules", () => {
  const cssSrc = readFileSync(path.resolve("src/ui/public/styles.css"), "utf8");
  const startIdx = cssSrc.indexOf(".bg-tasks-wrap {");
  const endIdx = cssSrc.indexOf(".queue-banner {", startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, "expected .bg-tasks-wrap CSS block");
  const block = cssSrc.slice(startIdx, endIdx);

  assert.equal(/rgba\(\s*223\s*,\s*176\s*,\s*83/i.test(block), false, "must not hardcode gold rgba(223, 176, 83, ...)");
  for (const m of block.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/gi)) {
    assert.ok(Number(m[1]) >= 13, `font-size must be >= 13px, got ${m[0]}`);
  }
  for (const m of block.matchAll(/border-radius:\s*(\d+(?:\.\d+)?)px/gi)) {
    assert.ok(Number(m[1]) <= 3, `border-radius must be <= 3px, got ${m[0]}`);
  }

  const expectedKeys = [
    "runningPrefix",
    "taskCount",
    "subagentCount",
    "tasksSection",
    "subagentsSection",
    "viewLog",
    "hideLog",
    "refreshLog",
    "loadingLog",
    "emptyLog",
    "logLoadFailed",
    "runningBadge",
    "openSubagent",
    "expandDrawer",
    "collapseDrawer",
  ];
  for (const [locale, data] of Object.entries(UI_LOCALES)) {
    const bg = data?.session?.bgTasks;
    assert.ok(bg && typeof bg === "object", `missing session.bgTasks for ${locale}`);
    for (const k of expectedKeys) {
      assert.equal(typeof bg[k], "string", `missing session.bgTasks.${k} for ${locale}`);
      assert.ok(bg[k].trim().length > 0, `empty session.bgTasks.${k} for ${locale}`);
    }
    assert.ok(bg.taskCount.includes("{n}"), `session.bgTasks.taskCount missing {n} in ${locale}`);
    assert.ok(bg.subagentCount.includes("{n}"), `session.bgTasks.subagentCount missing {n} in ${locale}`);
  }

  // Verify enrichToolStepWithOutput extracts bgTaskId
  const step = normalizeToolStep({ id: "t1", name: "run_command", arguments: { CommandLine: "npm test" } });
  enrichToolStepWithOutput(step, "Tool is running as a background task with task id: cmd_42\nTask Description: test");
  assert.equal(step.bgTaskId, "cmd_42");
});

test("Playwright 375x812 and 1440x900 live bar, log tail drawer, running card state, and idle zero footprint", async (t) => {
  const pyBin = resolvePlaywrightPython();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python Playwright not available in this environment");
    return;
  }

  const tmpRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "lmcp-bg-bar-e2e-")));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });

  const parentUuid = "11111111-1111-4111-8111-111111111111";
  const childUuid = "22222222-2222-4222-8222-222222222222";
  const idleUuid = "33333333-3333-4333-8333-333333333333";
  const bgTaskId = "bg_e2e_77";
  const now = Date.now();

  const makeAgTranscript = (sid, entries) => {
    const dir = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "transcript.jsonl");
    writeFileSync(file, entries.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    return file;
  };

  makeAgTranscript(parentUuid, [
    {
      step_index: 0,
      source: "USER",
      type: "USER_INPUT",
      content: "Run verification suite and subagent check",
      created_at: new Date(now - 30_000).toISOString(),
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Started background verification and delegated subagent.",
      tool_calls: [
        {
          id: "tc_bg_1",
          name: "run_command",
          args: { CommandLine: "npm run test:e2e", toolSummary: "E2E Verification", IsDaemon: false },
          status: "DONE",
        },
        {
          id: "tc_sub_1",
          name: "invoke_subagent",
          args: { Role: "Layout Checker", TypeName: "self", Prompt: "Check mobile and desktop layout" },
          status: "DONE",
        },
      ],
      created_at: new Date(now - 25_000).toISOString(),
    },
    {
      step_index: 2,
      source: "TOOL",
      type: "TOOL_RESPONSE",
      tool_call_id: "tc_bg_1",
      name: "run_command",
      status: "RUNNING",
      content: `Tool is running as a background task with task id: ${bgTaskId}\nTask Description: E2E Verification`,
      created_at: new Date(now - 24_000).toISOString(),
    },
    {
      step_index: 3,
      source: "TOOL",
      type: "TOOL_RESPONSE",
      tool_call_id: "tc_sub_1",
      name: "invoke_subagent",
      status: "DONE",
      content: `Created the following subagent: {"conversationId":"${childUuid}"}`,
      created_at: new Date(now - 23_000).toISOString(),
    },
  ]);

  const tasksDir = path.join(home, ".gemini", "antigravity", "brain", parentUuid, ".system_generated", "tasks");
  mkdirSync(tasksDir, { recursive: true });
  writeFileSync(path.join(tasksDir, `${bgTaskId}.log`), "step 1: booting test harness\nstep 2: running checks OK\n", "utf8");

  makeAgTranscript(childUuid, [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>[Message] timestamp=${new Date(now - 22_000).toISOString()} sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Check mobile and desktop layout</SYSTEM_MESSAGE>`,
      created_at: new Date(now - 22_000).toISOString(),
    },
  ]);

  makeAgTranscript(idleUuid, [
    {
      step_index: 0,
      source: "USER",
      type: "USER_INPUT",
      content: "Idle session with no background tasks",
      created_at: new Date(now - 60_000).toISOString(),
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "All done here.",
      created_at: new Date(now - 55_000).toISOString(),
    },
  ]);

  const secret = "bg-bar-e2e-secret-2026";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "BgBarE2EHost",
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
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "", enableRoomScheduleTimer: false });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  srv.on("upgrade", (req, socket, head) => {
    router.handleUpgrade(req, socket, head);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const parentUrl = `${baseUrl}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/${parentUuid}`;
  const idleUrl = `${baseUrl}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/${idleUuid}`;

  // Verify HTTP bg-task-log security via fetch
  const loginRes = await fetch(`${baseUrl}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
  assert.ok(cookie, "expected auth cookie");

  const badHttp = await fetch(`${baseUrl}/api/ui/sessions/bg-task-log?sessionId=..%2Fetc&taskId=${bgTaskId}`, {
    headers: { Cookie: cookie },
  });
  assert.equal(badHttp.status, 400);

  const goodHttp = await fetch(`${baseUrl}/api/ui/sessions/bg-task-log?sessionId=antigravity:${parentUuid}&taskId=${bgTaskId}&lines=50`, {
    headers: { Cookie: cookie },
  });
  assert.equal(goodHttp.status, 200);
  const logJson = await goodHttp.json();
  assert.equal(logJson.ok, true);
  assert.equal(logJson.exists, true);
  assert.match(logJson.text, /running checks OK/);

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin, parent_url, idle_url, cookie_pair = sys.argv[1:5]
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

    for vp in [{"width": 1440, "height": 900}, {"width": 375, "height": 812}]:
        ctx = browser.new_context(viewport=vp, locale="zh-CN")
        ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin}])
        page = ctx.new_page()
        console_errs = []
        page.on("pageerror", lambda e: console_errs.append(str(e)))

        page.goto(parent_url, wait_until="domcontentloaded", timeout=30000)
        page.wait_for_selector(".bg-tasks-bar", timeout=15000)

        bar_metrics = page.evaluate("""() => {
            const bar = document.querySelector('.bg-tasks-bar');
            const cs = getComputedStyle(bar);
            const rect = bar.getBoundingClientRect();
            const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
            const collabRunning = document.querySelectorAll('.collab-node-wrap.is-running').length;
            const toolRunning = document.querySelectorAll('.tool-row.state-running').length;
            return {
                height: rect.height,
                fontSize: parseFloat(cs.fontSize),
                borderRadius: parseFloat(cs.borderRadius),
                docOverflow,
                text: bar.textContent.trim(),
                collabRunning,
                toolRunning,
            };
        }""")
        assert bar_metrics["height"] >= 32, f"bar too short at {vp}: {bar_metrics}"
        assert bar_metrics["fontSize"] >= 13, f"bar font < 13px at {vp}: {bar_metrics}"
        assert bar_metrics["borderRadius"] <= 3, f"bar radius > 3px at {vp}: {bar_metrics}"
        assert bar_metrics["docOverflow"] <= 1, f"horizontal overflow at {vp}: {bar_metrics}"
        assert bar_metrics["collabRunning"] >= 1, f"expected running subagent card at {vp}: {bar_metrics}"
        assert bar_metrics["toolRunning"] >= 1, f"expected running bg task step at {vp}: {bar_metrics}"

        # Expand drawer & open log tail
        page.click(".bg-tasks-bar")
        page.wait_for_selector(".bg-tasks-drawer", timeout=5000)
        page.click(".bg-task-log-btn")
        page.wait_for_selector(".bg-task-log-pre", timeout=10000)
        log_text = page.locator(".bg-task-log-pre").inner_text()
        assert "running checks OK" in log_text, f"unexpected log text: {log_text}"

        drawer_overflow = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
        assert drawer_overflow <= 1, f"drawer overflow at {vp}: {drawer_overflow}"

        # Verify idle session has zero footprint
        page.goto(idle_url, wait_until="domcontentloaded", timeout=30000)
        page.wait_for_selector("#composer-region", timeout=15000)
        page.wait_for_timeout(400)
        idle_bars = page.locator(".bg-tasks-bar").count()
        assert idle_bars == 0, f"expected 0 bg-tasks-bar on idle session at {vp}, got {idle_bars}"
        assert len(console_errs) == 0, f"page errors at {vp}: {console_errs}"
        ctx.close()
    browser.close()
print("PLAYWRIGHT_OK")
`;
  const pyPath = path.join(tmpRoot, "check_bg_bar.py");
  writeFileSync(pyPath, pyScript, "utf8");
  const runRes = await runPythonCheck(pyBin, [pyPath, baseUrl, parentUrl, idleUrl, cookie], 90000);
  if (runRes.stdout.includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "Chromium/Edge browser unavailable for Playwright");
    return;
  }
  assert.equal(runRes.status, 0, `Playwright check failed:\nSTDOUT:\n${runRes.stdout}\nSTDERR:\n${runRes.stderr}`);
  assert.match(runRes.stdout, /PLAYWRIGHT_OK/);
});

test("Codex history shows memory citations separately without inventing tool calls", async (t) => {
  const pyBin = resolvePlaywrightPython();
  if (!pyBin) return skipOrFailPlaywright(t, "Python Playwright not available in this environment");
  const tmpRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "lmcp-citation-e2e-")));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const sid = "77777777-7777-4777-8777-777777777777";
  const dir = path.join(home, ".codex", "sessions", "2026", "12", "19");
  mkdirSync(dir, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const citation = "<oai-mem-citation>\n<citation_entries>\nMEMORY.md:12-13|note=[source]\n</citation_entries>\n<rollout_ids>\n019c6e27-e55b-73d1-87d8-4e01f1f75043\n</rollout_ids>\n</oai-mem-citation>";
  const now = new Date().toISOString();
  const message = (role, text, phase) => ({ timestamp: now, type: "response_item", payload: { type: "message", role, ...(phase ? { phase } : {}), content: [{ type: role === "user" ? "input_text" : "output_text", text }] } });
  writeFileSync(path.join(dir, `rollout-2026-12-19-${sid}.jsonl`), [
    { timestamp: now, type: "session_meta", payload: { id: sid, cwd: repo } },
    message("user", "Example marker: " + citation),
    message("assistant", "Normal answer.\n\n" + citation, "final_answer"),
    message("user", "Show an example"),
    message("assistant", "Example code:\n```xml\n" + citation + "\n```", "final_answer"),
    { timestamp: now, type: "event_msg", payload: { type: "task_complete" } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
  const secret = "citation-e2e-secret";
  const config = createRuntimeConfig({ cwd: repo, env: { SECRET_KEY: secret, CONNECTION_MODE: "tunnel", LOCAL_CONTROL_ROOTS: repo, ALLOW_AGENTS: "1", ALLOW_WRITES: "1", ALLOW_SHELL: "1" } });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({ baseDir: config.state.artifactDir, homeDir: home, defaultCwd: repo, getAllowedRoots: () => [repo], resolveAllowedCwd: async (p) => p || repo, audit: async () => {}, providers: new Map([["codex", { probe: () => ({ engine: "codex", installed: true, available: true }) }]]) });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "", enableRoomScheduleTimer: false });
  const srv = http.createServer((req, res) => { void router.handle(req, res, new URL(req.url || "/", "http://127.0.0.1")); });
  srv.on("upgrade", (req, socket, head) => router.handleUpgrade(req, socket, head));
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(async () => { router.close(); await hub.close(); srv.closeAllConnections?.(); await new Promise((resolve) => srv.close(resolve)); rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const login = await fetch(`${base}/api/ui/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: secret }) });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  assert.ok(cookie);
  const pyScript = `
import sys
from playwright.sync_api import sync_playwright
origin, url, cookie = sys.argv[1:4]
name, value = cookie.split('=', 1)
with sync_playwright() as p:
    browser = None
    for channel in ('msedge', 'chrome', None):
        try:
            browser = p.chromium.launch(channel=channel, headless=True) if channel else p.chromium.launch(headless=True)
            break
        except Exception:
            pass
    if browser is None:
        print('NO_BROWSER')
        sys.exit(0)
    ctx = browser.new_context(viewport={'width': 375, 'height': 812}, locale='zh-CN')
    ctx.add_cookies([{'name': name, 'value': value, 'url': origin}])
    page = ctx.new_page()
    page.add_init_script('''(() => {
      const Original = window.WebSocket;
      window.WebSocket = class extends Original {
        constructor(...args) { super(...args); window.__citationTestSocket = this; }
      };
    })()''')
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(url, wait_until='domcontentloaded')
    page.wait_for_selector('.assistant-memory-citation', timeout=20000)
    card = page.locator('.assistant-memory-citation')
    assert card.count() == 1
    assert '记忆引用' in card.locator('summary').inner_text()
    answer = card.locator('xpath=..')
    assert answer.locator('.md-prose').inner_text().strip() == 'Normal answer.'
    assert answer.locator('[data-action="copy-raw"]').get_attribute('data-copy') == 'Normal answer.'
    assert page.locator('.tool-row').count() == 0
    card.locator('summary').click()
    assert 'MEMORY.md:12-13' in card.inner_text()
    assert '<oai-mem-citation>' in page.locator('.turn-user').first.inner_text()
    assert '<oai-mem-citation>' in page.locator('.turn-assistant').last.inner_text()
    for width, height in [(375,812),(768,1024),(1024,768),(1180,820),(1440,900),(2560,1080),(812,375)]:
        page.set_viewport_size({'width':width,'height':height})
        page.evaluate('() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
        card.locator('summary').wait_for(state='visible', timeout=5000)
        assert page.evaluate('document.documentElement.scrollWidth - innerWidth') <= 1, (width,height)
        rect = card.locator('summary').bounding_box()
        assert rect and rect['x'] >= 0 and rect['x'] + rect['width'] <= width + 1, (width,height,rect)
    # Deliver the same incremental session events as a running provider uses.
    page.wait_for_function('window.__citationTestSocket && window.__citationTestSocket.readyState === 1')
    seq = page.evaluate("Math.max(...Array.from(document.querySelectorAll('[data-turn-seq]'), el => Number(el.dataset.turnSeq) || 0)) + 1")
    def push(text, status):
        page.evaluate('''([seq, text, status]) => window.__citationTestSocket.dispatchEvent(new MessageEvent('message', {data: JSON.stringify({
          type:'session_delta', sessionId:'codex:77777777-7777-4777-8777-777777777777', status,
          tailItems:[{seq, kind:'assistant', text}], totalTurns:seq, oldestSeq:1, newestSeq:seq
        })}))''', [seq, text, status])
    push('Live answer.\\n\\n<oai-mem-', 'running')
    page.wait_for_function("seq => Array.from(document.querySelectorAll('[data-turn-seq]')).find(e => Number(e.dataset.turnSeq) === seq)?.querySelector('.md-prose')?.textContent.includes('Live answer.')", arg=seq)
    live = page.locator("[data-turn-seq='%s']" % seq)
    assert '<oai-mem-' not in live.inner_text()
    push('Live answer.\\n\\n<oai-mem-citation>\\n<citation_entries>\\nMEMORY.md:12-13|note=[source]\\n</citation_entries>\\n<rollout_ids>\\n019c6e27-e55b-73d1-87d8-4e01f1f75043\\n</rollout_ids>\\n</oai-mem-citation>', 'running')
    page.wait_for_selector("[data-turn-seq='%s'] .assistant-memory-citation" % seq)
    assert live.locator('.md-prose').inner_text().strip() == 'Live answer.'
    push('Live answer.\\n\\n<oai-mem-citation>ordinary text', 'ready')
    page.wait_for_function("seq => Array.from(document.querySelectorAll('[data-turn-seq]')).find(e => Number(e.dataset.turnSeq) === seq)?.querySelector('.md-prose')?.textContent.includes('ordinary text')", arg=seq)
    assert live.locator('.assistant-memory-citation').count() == 0
    assert not errors, errors
    browser.close()
print('PLAYWRIGHT_OK')
`;
  const pyPath = path.join(tmpRoot, "citation_e2e.py");
  writeFileSync(pyPath, pyScript, "utf8");
  const result = await runPythonCheck(pyBin, [pyPath, base, `${base}/remote/chat/${encodeURIComponent(config.state.deviceId)}/codex/session/${sid}`, cookie], 120000);
  if (result.stdout.includes("NO_BROWSER")) return skipOrFailPlaywright(t, "Chromium/Edge browser unavailable for Playwright");
  assert.equal(result.status, 0, `Playwright failed:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /PLAYWRIGHT_OK/);
});
