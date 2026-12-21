import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  RuntimeManager,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
  parseCloudflaredMetricsOrigin,
  probeLoopbackHttpHealth,
  readLastNonEmptyLogLine,
} from "../../desktop/runtime-manager.cjs";
import { createAgentHub } from "../../src/agents/hub.js";
import {
  buildAgentApiEnv,
  createAntigravityAdapter,
  createClaudeAdapter,
  createCodexAdapter,
  createDefaultProviders,
  createDesktopIdeAdapter,
  createDshAdapter,
  createGeminiCliAdapter,
  createMacQuarantineError,
  createOpenCodeAdapter,
  createWorkBuddyAdapter,
  createZCodeAdapter,
  extractMacAppBundlePath,
  findBundledClaudeCandidates,
  findBundledCodexCandidates,
  findBundledDshCandidates,
  findBundledZCodeCandidates,
  inspectMacAppQuarantine,
  mintDshAuthCookie,
  readDshBrowserSessionSecret,
} from "../../src/agents/providers.js";
import { pushViaCua } from "../../src/agents/cua-push.js";
import { createSessionController, scanZCodeSessions } from "../../src/ui/sessions.js";
import { createUiRouter } from "../../src/ui/api.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { installMesh, uninstallMesh, meshInstalled } from "../../src/core/mesh.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { root, execFileAsync, temporary } from "./backend-test-helpers.mjs";

test("all five agent tools share persistent task handles and enforce terminal states", async t => {
  const dir = await temporary(t);
  const config = createRuntimeConfig({ cwd: dir, env: { SECRET_KEY: randomUUID() } });
  const options = { baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() };
  const registry = () => createToolRegistry({ config, auth: createAuthService({ config }), audit: createAuditLogger({ auditDir: config.state.auditDir }), agentHub: createAgentHub(options) });
  let service = registry();
  async function call(name, args) {
    const result = await service.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent;
  }
  await call("agent_register", { agent_id: "worker", delivery_mode: "inbox" });
  assert.ok((await call("agent_list", {})).registered.some(a => a.agentId === "worker"));
  const dispatch = () => call("agent_dispatch", { target: "worker", prompt: "fixture" });
  for (const [action, expected] of [["complete", "completed"], ["fail", "failed"], ["cancel", "cancelled"]]) {
    const job = await dispatch();
    const task_id = job.task?.taskId ?? job.taskId;
    service = registry();
    const result = action => call("agent_result", { task_id, action });
    assert.equal((await result("get")).task.status, "working");
    assert.equal((await result("input_required")).task.status, "input_required");
    assert.equal((await call("agent_notify", { task_id, to_agent: "worker", message: "continue" })).task.status, "working");
    assert.equal((await result(action)).task.status, expected);
    assert.equal((await result("cancel")).task.status, expected);
  }
  assert.ok((await call("agent_notify", { action: "inbox", from_agent: "worker" })).ok);
});

test("CLI provider persists the parsed result of a real child process", async t => {
  const dir = await temporary(t);
  const marker = randomUUID();
  const script = [
    "#!/usr/bin/env node",
    "process.stderr.write(" + JSON.stringify(marker) + ");",
    "console.log(JSON.stringify({ response: 'fixture result', detail: " + JSON.stringify(marker) + " }, null, 2));",
  ].join("\n");
  if (process.platform === "win32") {
    const pkg = path.join(dir, "node_modules", "@google", "gemini-cli");
    await mkdir(pkg, { recursive: true });
    await writeFile(path.join(pkg, "package.json"), JSON.stringify({ bin: { gemini: "index.js" } }));
    await writeFile(path.join(pkg, "index.js"), script);
    await writeFile(path.join(dir, "gemini.cmd"), "exit /b 1");
  } else {
    await writeFile(path.join(dir, "gemini"), script, { mode: 0o700 });
  }
  const previous = process.env.PATH;
  const previousGeminiKey = process.env.GEMINI_API_KEY;
  process.env.PATH = dir + path.delimiter + previous;
  process.env.GEMINI_API_KEY = "test-gemini-fixture-key";
  t.after(() => {
    process.env.PATH = previous;
    if (previousGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousGeminiKey;
  });
  const hub = createAgentHub({ baseDir: dir, defaultCwd: dir, homeDir: dir });
  const job = await hub.dispatchTask({ engine: "gemini", prompt: "fixture" });
  const id = job.task.taskId;
  const deadline = Date.now() + 5000;
  while (hub.store.getTask(id).status === "working" && Date.now() < deadline) await delay(20);
  assert.equal(hub.store.getTask(id).status, "completed");
  assert.equal(hub.store.readTaskOutput(id).text, "fixture result");
});

test("buildAgentApiEnv strips inherited ANTIGRAVITY_* vars and injects target hub credentials", t => {
  const prev = {
    ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    antigravity_extra: process.env.antigravity_extra,
  };
  process.env.ANTIGRAVITY_CONVERSATION_ID = "stale-session-id";
  process.env.ANTIGRAVITY_LS_ADDRESS = "127.0.0.1:9999";
  process.env.ANTIGRAVITY_CSRF_TOKEN = "stale-csrf";
  process.env.antigravity_extra = "should-be-removed";
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const env = buildAgentApiEnv({ httpPort: 41234, csrfToken: "fresh-csrf-token" });
  assert.equal(env.ANTIGRAVITY_LS_ADDRESS, "127.0.0.1:41234");
  assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, "fresh-csrf-token");
  assert.equal(env.ANTIGRAVITY_CONVERSATION_ID, undefined);
  assert.equal(env.antigravity_extra, undefined);
  assert.equal(process.env.ANTIGRAVITY_CONVERSATION_ID, "stale-session-id");
});

test("Antigravity existing-session push prefers agentapi, redacts CSRF, and falls back to agy CLI with pid tracking", async t => {
  const dir = await temporary(t);
  const brainDir = path.join(dir, "brain");
  const sessionId = randomUUID();
  const prevParentSession = process.env.ANTIGRAVITY_CONVERSATION_ID;
  process.env.ANTIGRAVITY_CONVERSATION_ID = "caller-session-should-not-leak";
  t.after(() => {
    if (prevParentSession === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevParentSession;
  });

  const agentApiCalls = [];
  const spawnCalls = [];
  let failAgentApi = false;

  const adapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "agy_mock",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54321, csrfToken: "secret-csrf-xyz" }),
    brainDir,
    execAgentApi: async (file, args, opts) => {
      agentApiCalls.push({ file, args, env: opts.env });
      if (failAgentApi) throw new Error("daemon rejected request");
      return { stdout: "Delivered ok token=secret-csrf-xyz", stderr: "" };
    },
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      if (opts.taskId && opts.store) {
        opts.store.updateTask(opts.taskId, { pid: process.pid, status: "working" });
      }
      return { pid: process.pid };
    },
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });

  const first = await hub.dispatchTask({
    target: sessionId,
    prompt: "check existing session push",
    title: "Cross-session check",
  });
  assert.equal(first.delivery, "push");
  assert.equal(first.transport, "agentapi");
  assert.equal(first.foregroundVisible, true);
  assert.equal(first.task.sessionId, sessionId);
  assert.equal(first.task.remoteStopSupported, false);
  assert.equal(agentApiCalls.length, 1);
  assert.equal(spawnCalls.length, 0);
  assert.deepEqual(agentApiCalls[0].args.slice(0, 4), [
    "agentapi",
    "send-message",
    "--title=Cross-session check",
    sessionId,
  ]);
  assert.ok(!agentApiCalls[0].args.includes("--as-user"));
  assert.equal(agentApiCalls[0].env.ANTIGRAVITY_LS_ADDRESS, "127.0.0.1:54321");
  assert.equal(agentApiCalls[0].env.ANTIGRAVITY_CSRF_TOKEN, "secret-csrf-xyz");
  assert.equal(agentApiCalls[0].env.ANTIGRAVITY_CONVERSATION_ID, undefined);

  const directPush = await adapter.pushMessage({
    targetId: sessionId,
    title: "Direct",
    message: "hello",
  });
  assert.equal(directPush.transport, "agentapi");
  assert.ok(!directPush.output.includes("secret-csrf-xyz"));
  assert.ok(directPush.output.includes("[REDACTED]"));

  await hub.getOrUpdateResult({ task_id: first.task.taskId, action: "complete", result_text: "first done" });
  failAgentApi = true;
  const fallback = await hub.dispatchTask({
    target: sessionId,
    prompt: "fallback via agy cli",
    model: "gemini-test-model",
  });
  assert.equal(fallback.delivery, "push");
  assert.equal(spawnCalls.length, 1);
  assert.ok(spawnCalls[0].args.includes("--conversation"));
  assert.ok(spawnCalls[0].args.includes(sessionId));
  assert.ok(spawnCalls[0].args.includes("--model"));
  assert.ok(spawnCalls[0].args.includes("gemini-test-model"));
  assert.equal(spawnCalls[0].taskId, fallback.task.taskId);
  assert.equal(fallback.task.remoteStopSupported, true);
  assert.equal(hub.store.getTask(fallback.task.taskId).pid, process.pid);

  const inspectedFallback = await hub.getOrUpdateResult({ task_id: fallback.task.taskId });
  assert.equal(inspectedFallback.task.status, "working");
  assert.match(inspectedFallback.task.statusMessage, /agy CLI is running/i);
});

test("Antigravity existing-session baseline prevents stale old-reply completion and handles same-text & input_required resumes", async t => {
  const dir = await temporary(t);
  const brainDir = path.join(dir, "brain");
  const sessionId = randomUUID();
  const transcriptPath = path.join(brainDir, sessionId, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(transcriptPath), { recursive: true });

  const writeTranscript = async (entries, mtimeMs) => {
    const body = entries.map(e => JSON.stringify(e)).join("\n") + "\n";
    await writeFile(transcriptPath, body, "utf8");
    const ts = new Date(mtimeMs);
    await utimes(transcriptPath, ts, ts);
  };

  const t0 = 1_770_000_000_000;
  let fakeNow = t0;
  let metadataStdout = JSON.stringify({ running: false });

  const entries = [
    { type: "USER_INPUT", content: "previous prompt", timestamp: new Date(t0 - 300_000).toISOString() },
    { type: "PLANNER_RESPONSE", status: "DONE", content: "old completed reply", timestamp: new Date(t0 - 240_000).toISOString() },
  ];
  await writeTranscript(entries, t0 - 240_000);

  const adapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54322, csrfToken: "csrf-baseline" }),
    brainDir,
    now: () => fakeNow,
    execAgentApi: async (_file, args) => {
      if (args[1] === "get-conversation-metadata") {
        return { stdout: metadataStdout, stderr: "" };
      }
      return { stdout: "sent", stderr: "" };
    },
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });

  const job1 = await hub.dispatchTask({ target: sessionId, prompt: "turn 2 prompt" });
  const task1Stored = hub.store.getTask(job1.task.taskId);
  assert.equal(task1Stored.baselineLineCount, 2);
  assert.equal(task1Stored.baselineSummary, "old completed reply");

  // 1. Transcript untouched (> 180s old): must NOT misclassify stale reply as completed.
  fakeNow = t0 + 10_000;
  let poll1 = await hub.getOrUpdateResult({ task_id: job1.task.taskId });
  assert.equal(poll1.task.status, "working");
  assert.match(poll1.task.statusMessage, /Waiting for Antigravity session/i);

  // 2. Only USER_INPUT appended and > 180s elapsed: must STILL wait, not fall back to old PLANNER_RESPONSE.
  entries.push({ type: "USER_INPUT", content: "turn 2 prompt", timestamp: new Date(t0 + 15_000).toISOString() });
  await writeTranscript(entries, t0 + 15_000);
  fakeNow = t0 + 250_000;
  poll1 = await hub.getOrUpdateResult({ task_id: job1.task.taskId });
  assert.equal(poll1.task.status, "working");

  // 3. New PLANNER_RESPONSE written while metadata still says running: keep working until idle.
  entries.push({ type: "PLANNER_RESPONSE", status: "DONE", content: "fresh turn 2 reply", timestamp: new Date(t0 + 255_000).toISOString() });
  await writeTranscript(entries, t0 + 255_000);
  fakeNow = t0 + 256_000;
  metadataStdout = JSON.stringify({ running: true });
  poll1 = await hub.getOrUpdateResult({ task_id: job1.task.taskId });
  assert.equal(poll1.task.status, "working");

  metadataStdout = JSON.stringify({ running: false });
  poll1 = await hub.getOrUpdateResult({ task_id: job1.task.taskId });
  assert.equal(poll1.task.status, "completed");
  assert.equal(poll1.task.result.summary, "fresh turn 2 reply");

  // 4. Same-text reply on a brand-new turn (new plannerLineIndex >= baselineLineCount) must complete.
  fakeNow = t0 + 300_000;
  const job2 = await hub.dispatchTask({ target: sessionId, prompt: "repeat previous answer" });
  entries.push({ type: "USER_INPUT", content: "repeat previous answer", timestamp: new Date(t0 + 301_000).toISOString() });
  entries.push({ type: "PLANNER_RESPONSE", status: "DONE", content: "fresh turn 2 reply", timestamp: new Date(t0 + 302_000).toISOString() });
  await writeTranscript(entries, t0 + 302_000);
  fakeNow = t0 + 303_000;
  const poll2 = await hub.getOrUpdateResult({ task_id: job2.task.taskId });
  assert.equal(poll2.task.status, "completed");
  assert.equal(poll2.task.result.summary, "fresh turn 2 reply");

  // 5. input_required (ask_question) -> agent_notify via raw UUID refreshes baseline and waits for next turn.
  fakeNow = t0 + 400_000;
  const job3 = await hub.dispatchTask({ target: sessionId, prompt: "ask before deploy" });
  entries.push({ type: "USER_INPUT", content: "ask before deploy", timestamp: new Date(t0 + 401_000).toISOString() });
  entries.push({
    type: "PLANNER_RESPONSE",
    status: "DONE",
    content: "Confirm production deploy?",
    tool_calls: [{ id: "tc_1", name: "ask_question" }],
    timestamp: new Date(t0 + 402_000).toISOString(),
  });
  await writeTranscript(entries, t0 + 402_000);
  fakeNow = t0 + 403_000;
  let poll3 = await hub.getOrUpdateResult({ task_id: job3.task.taskId });
  assert.equal(poll3.task.status, "input_required");

  fakeNow = t0 + 410_000;
  const resumed = await hub.notifyOrInbox({
    task_id: job3.task.taskId,
    to_agent: sessionId,
    message: "yes, proceed",
    from_agent: "reviewer",
  });
  assert.equal(resumed.delivery, "push");
  assert.equal(resumed.task.status, "working");
  assert.equal(hub.store.getTask(job3.task.taskId).baselineLineCount, entries.length);

  // Polling before new planner response must NOT bounce back to stale input_required.
  fakeNow = t0 + 415_000;
  poll3 = await hub.getOrUpdateResult({ task_id: job3.task.taskId });
  assert.equal(poll3.task.status, "working");

  entries.push({ type: "USER_INPUT", content: "yes, proceed", timestamp: new Date(t0 + 416_000).toISOString() });
  entries.push({ type: "PLANNER_RESPONSE", status: "DONE", content: "Deployed cleanly.", timestamp: new Date(t0 + 418_000).toISOString() });
  await writeTranscript(entries, t0 + 418_000);
  fakeNow = t0 + 419_000;
  poll3 = await hub.getOrUpdateResult({ task_id: job3.task.taskId });
  assert.equal(poll3.task.status, "completed");
  assert.equal(poll3.task.result.summary, "Deployed cleanly.");
});

test("Antigravity dispatch prefers foreground agentapi without futile --as-user and supports explicit headless agy CLI", async t => {
  const dir = await temporary(t);
  const newSessionId = randomUUID();
  const existingSessionId = randomUUID();
  const apiCalls = [];
  const spawnCalls = [];

  const adapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "agy_mock",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54329, csrfToken: "csrf-fg" }),
    brainDir: path.join(dir, "brain"),
    execAgentApi: async (_file, args) => {
      apiCalls.push(args);
      assert.ok(!args.includes("--as-user"), "external agentapi must never pass sidecar-only --as-user");
      if (args[1] === "new-conversation") {
        return { stdout: `Created conversation ${newSessionId}`, stderr: "" };
      }
      return { stdout: "ok", stderr: "" };
    },
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  const probed = adapter.probe();
  assert.equal(probed.transport, "agentapi");
  assert.equal(probed.foregroundPush, true);
  assert.equal(probed.queueSupported, true);
  assert.ok(probed.foregroundHint.includes("agentapi"));

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });

  // 1. Default new dispatch uses foreground agentapi new-conversation instead of agy CLI.
  const fgCreated = await hub.dispatchTask({
    engine: "antigravity",
    prompt: "build feature in foreground",
    title: "Foreground Build",
  });
  assert.equal(fgCreated.transport, "agentapi");
  assert.equal(fgCreated.foregroundVisible, true);
  assert.equal(fgCreated.task.sessionId, newSessionId);
  assert.equal(spawnCalls.length, 0);
  assert.equal(apiCalls[0][1], "new-conversation");

  // 2. Explicit headless: true routes to agy CLI with foregroundVisible: false.
  const headlessCreated = await hub.dispatchTask({
    engine: "antigravity",
    prompt: "background batch check",
    headless: true,
  });
  assert.equal(headlessCreated.transport, "agy_cli");
  assert.equal(headlessCreated.foregroundVisible, false);
  assert.equal(spawnCalls.length, 1);

  // 3. Fallback agentapi send-message calls directly without --as-user in a single call.
  const beforeCount = apiCalls.length;
  const directFollowUp = await hub.notifyOrInbox({
    action: "send",
    to_agent: existingSessionId,
    message: "follow-up without sidecar flag",
    title: "Follow-up",
  });
  assert.equal(directFollowUp.delivery, "push");
  assert.equal(directFollowUp.transport, "agentapi");
  assert.equal(directFollowUp.foregroundVisible, true);
  assert.equal(apiCalls.length - beforeCount, 1);
  assert.ok(!apiCalls[apiCalls.length - 1].includes("--as-user"));

  // 4. Explicit as_user: false also sends plain agentapi send-message without --as-user.
  const cardOnly = await hub.notifyOrInbox({
    action: "send",
    to_agent: existingSessionId,
    message: "plain notification card",
    as_user: false,
  });
  assert.equal(cardOnly.delivery, "push");
  assert.ok(!apiCalls[apiCalls.length - 1].includes("--as-user"));
});

test("Codex adapter prefers native codex queue --resume and degrades to codex exec resume with --skip-git-repo-check", async t => {
  const dir = await temporary(t);
  const execCalls = [];
  const spawnCalls = [];
  let failQueue = false;

  const codex = createCodexAdapter({
    findBin: () => "codex.exe",
    homeDir: dir,
    env: { OPENAI_API_KEY: "sk-test-codex-fixture" },
    probeQueue: () => true,
    execCli: async (bin, args, opts) => {
      execCalls.push({ bin, args, opts });
      if (failQueue) throw new Error("queue daemon unavailable");
      return { stdout: "queued ok", stderr: "" };
    },
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  const probe = codex.probe();
  assert.equal(probe.available, true);
  assert.equal(probe.foregroundPush, true);
  assert.equal(probe.queueSupported, true);
  assert.equal(probe.transport, "codex_queue");

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["codex", codex]]),
  });

  // 1. Dispatch includes --skip-git-repo-check for non-git Windows directories.
  const created = await hub.dispatchTask({ engine: "codex", prompt: "inspect dir", cwd: dir });
  assert.equal(created.transport, "codex_exec");
  assert.equal(created.foregroundVisible, false);
  assert.ok(spawnCalls[0].args.includes("--skip-git-repo-check"));

  // 2. Follow-up push uses codex queue --thread <id> --message <msg> --resume first.
  const queued = await hub.notifyOrInbox({
    action: "send",
    to_agent: "codex:019c0000-1111-2222-3333-444455556666",
    message: "continue step 2",
  });
  assert.equal(queued.delivery, "push");
  assert.equal(queued.transport, "codex_queue");
  assert.equal(queued.foregroundVisible, true);
  assert.equal(execCalls.length, 1);
  assert.deepEqual(execCalls[0].args.slice(0, 6), [
    "queue",
    "--thread",
    "019c0000-1111-2222-3333-444455556666",
    "--message",
    "continue step 2",
    "--resume",
  ]);

  // 3. When codex queue fails, gracefully degrade to codex exec resume --skip-git-repo-check.
  failQueue = true;
  const fallback = await hub.notifyOrInbox({
    action: "send",
    to_agent: "codex:019c0000-1111-2222-3333-444455556666",
    message: "fallback step 3",
  });
  assert.equal(fallback.delivery, "push");
  assert.equal(fallback.transport, "codex_exec_resume");
  assert.equal(fallback.foregroundVisible, false);
  assert.equal(spawnCalls.length, 2);
  assert.deepEqual(spawnCalls[1].args.slice(0, 5), [
    "exec",
    "resume",
    "--skip-git-repo-check",
    "019c0000-1111-2222-3333-444455556666",
    "--json",
  ]);
});

test("OpenCode, DSH, WorkBuddy/CodeBuddy, Gemini CLI and closed-IDE adapters report accurate capabilities and push commands", async t => {
  const dir = await temporary(t);
  const fetchCalls = [];
  const spawnCalls = [];
  let opencodeOnline = true;

  const opencode = createOpenCodeAdapter({
    findBin: () => "opencode",
    homeDir: dir,
    env: { OPENCODE_API_KEY: "sk-test-opencode-fixture" },
    probeServer: async () => (opencodeOnline ? "http://127.0.0.1:4096" : ""),
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
      if (url.endsWith("/session") && init?.method === "POST") {
        return { ok: true, json: async () => ({ id: "ses_live_01" }), text: async () => "" };
      }
      return { ok: true, json: async () => ({ ok: true }), text: async () => "{\"ok\":true}" };
    },
    spawnCli: (opts) => {
      spawnCalls.push({ engine: "opencode", ...opts });
      return { pid: process.pid };
    },
  });

  await opencode.refreshProbe();
  const ocOnlineProbe = opencode.probe();
  assert.equal(ocOnlineProbe.foregroundPush, true);
  assert.equal(ocOnlineProbe.queueSupported, true);
  assert.equal(ocOnlineProbe.transport, "opencode_http");

  const ocPushLive = await opencode.pushMessage({ targetId: "ses_live_01", message: "hello live opencode", cwd: dir });
  assert.equal(ocPushLive.transport, "opencode_http");
  assert.equal(ocPushLive.foregroundVisible, true);
  const ocLiveUrl = new URL(fetchCalls[0].url);
  assert.equal(`${ocLiveUrl.origin}${ocLiveUrl.pathname}`, "http://127.0.0.1:4096/session/ses_live_01/message");
  assert.equal(ocLiveUrl.searchParams.get("directory"), realpathSync.native?.(dir) || dir);

  opencodeOnline = false;
  await opencode.refreshProbe();
  assert.equal(opencode.probe().foregroundPush, false);
  assert.equal(opencode.probe().transport, "opencode_cli");
  const ocPushCli = await opencode.pushMessage({ targetId: "ses_live_01", message: "fallback cli", cwd: dir });
  assert.equal(ocPushCli.transport, "opencode_cli");
  assert.equal(ocPushCli.foregroundVisible, false);
  assert.deepEqual(spawnCalls[0].args, [
    "run",
    "--session",
    "ses_live_01",
    "--format",
    "json",
    "--dir",
    realpathSync.native?.(dir) || dir,
    "fallback cli",
  ]);

  const dsh = createDshAdapter({
    findBin: () => "dsh.cmd",
    homeDir: dir,
    env: { DEEPSEEK_API_KEY: "sk-test-dsh-fixture" },
    spawnCli: (opts) => {
      spawnCalls.push({ engine: "dsh", ...opts });
      return { pid: process.pid };
    },
  });
  assert.equal(dsh.probe().supportsPush, true);
  assert.equal(dsh.probe().foregroundPush, false);
  const dshPush = await dsh.pushMessage({ targetId: "dsh-sess-1", message: "continue dsh", cwd: dir });
  assert.equal(dshPush.transport, "dsh_cli");
  assert.equal(dshPush.foregroundVisible, false);
  assert.deepEqual(spawnCalls[1].args, ["--profile", "headless", "--session-id", "dsh-sess-1", "--json", "continue dsh"]);

  const workbuddy = createWorkBuddyAdapter({
    findBin: () => "codebuddy.exe",
    homeDir: dir,
    env: { CODEBUDDY_API_KEY: "sk-test-cb-fixture" },
    spawnCli: (opts) => {
      spawnCalls.push({ engine: "workbuddy", ...opts });
      return { pid: process.pid };
    },
  });
  assert.equal(workbuddy.probe().supportsPush, true);
  assert.equal(workbuddy.probe().foregroundPush, false);
  const wbPush = await workbuddy.pushMessage({ targetId: "cb-sess-9", message: "resume buddy", cwd: dir });
  assert.equal(wbPush.transport, "codebuddy_cli");
  assert.equal(wbPush.foregroundVisible, false);
  assert.deepEqual(spawnCalls[2].args, ["-p", "--resume", "cb-sess-9", "--output-format", "stream-json", "resume buddy"]);

  const gemini = createGeminiCliAdapter({
    findBin: () => "gemini",
    homeDir: dir,
    env: { GEMINI_API_KEY: "test-gemini-fixture-key" },
    spawnCli: (opts) => {
      spawnCalls.push({ engine: "gemini", ...opts });
      return { pid: process.pid };
    },
  });
  assert.equal(gemini.supportsPush, true);
  assert.equal(gemini.probe().supportsPush, true);
  const gemPush = await gemini.pushMessage({ targetId: "gem-sess-7", message: "continue gemini", cwd: dir });
  assert.equal(gemPush.transport, "gemini_cli");
  assert.equal(gemPush.foregroundVisible, false);
  assert.deepEqual(spawnCalls[3].args, ["--resume", "gem-sess-7", "-p", "continue gemini", "--output-format", "json"]);

  const noCuaClient = { async callTool() { return { content: [{ type: "text", text: JSON.stringify({ windows: [] }) }] }; } };
  const isolatedAdapters = [
    createDesktopIdeAdapter({ engine: "cursor", label: "Cursor", dataDir: path.join(dir, ".cursor"), findCli: () => "", findBundled: () => "", cuaClient: noCuaClient }),
    createDesktopIdeAdapter({ engine: "windsurf", label: "Windsurf", dataDir: path.join(dir, ".windsurf"), findCli: () => "", findBundled: () => "", cuaClient: noCuaClient }),
    createZCodeAdapter({ findBin: () => "", cuaClient: noCuaClient }),
  ];
  for (const adapter of isolatedAdapters) {
    const p = adapter.probe();
    assert.equal(p.foregroundPush, false);
    assert.equal(p.supportsPush, false);
    assert.equal(p.windowDetected, false);
    assert.equal(p.transport, "inbox");
  }
});

test("AgentHub lists multi-engine sessions, routes <engine>:<sessionId> follow-ups, and emits live UI SSE change events", async t => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const codexSessionId = "019c9999-aaaa-bbbb-cccc-ddddeeeeffff";
  const codexFile = path.join(homeDir, ".codex", "sessions", "2026", "12", "09", `rollout-2026-12-09-${codexSessionId}.jsonl`);
  await mkdir(path.dirname(codexFile), { recursive: true });
  await writeFile(
    codexFile,
    [
      JSON.stringify({ type: "session_meta", payload: { id: codexSessionId, cwd: dir } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Check multi-engine session" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ready for follow-up" }] } }),
    ].join("\n") + "\n",
    "utf8"
  );

  const pushed = [];
  const codex = createCodexAdapter({
    findBin: () => "codex.exe",
    homeDir,
    env: { OPENAI_API_KEY: "sk-test-codex-fixture" },
    probeQueue: () => true,
    execCli: async (_bin, args) => {
      pushed.push(args);
      return { stdout: "queued", stderr: "" };
    },
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir,
    providers: new Map([["codex", codex]]),
  });

  const config = createRuntimeConfig({
    env: {
      LOCAL_MCP_ARTIFACT_DIR: path.join(dir, "artifacts"),
      ALLOWED_ROOTS: dir,
      ALLOW_AGENTS: "true",
    },
  });
  const sessionCtl = createSessionController({ config, agentHub: hub, homeDir });
  t.after(() => sessionCtl.close());

  const uiEvents = [];
  sessionCtl.events.on("change", (ev) => uiEvents.push(ev));

  const listed = await hub.listAgents({ include_sessions: true, limit: 10 });
  assert.ok(listed.discoveredSessions.some((s) => s.engine === "codex" && s.sessionId === codexSessionId && s.foregroundPush === true));

  const dispatched = await hub.dispatchTask({
    target: `codex:${codexSessionId}`,
    prompt: "next instruction via engine:sessionId",
  });
  assert.equal(dispatched.delivery, "push");
  assert.equal(dispatched.transport, "codex_queue");
  assert.equal(dispatched.foregroundVisible, true);
  assert.equal(pushed.length, 1);

  const notified = await hub.notifyOrInbox({
    action: "send",
    engine: "codex",
    to_agent: codexSessionId,
    message: "explicit engine + sessionId notify",
  });
  assert.equal(notified.delivery, "push");
  assert.equal(notified.transport, "codex_queue");
  assert.equal(pushed.length, 2);

  assert.ok(uiEvents.some((ev) => ev.type === "session_dispatched" && ev.engine === "codex"));
  assert.ok(uiEvents.some((ev) => ev.type === "session_notified" && ev.engine === "codex"));
});

test("Dynamic localmcp-mesh skill avoids hardcoded tool lists, embeds absolute path, supports all 8 subcommands, and redacts secret-key", async t => {
  const home = await temporary(t);
  const { autoSyncMesh, buildMeshSkillFiles, MESH_MANAGED_MARKER } = await import("../../src/core/mesh.js");

  const syncRes = autoSyncMesh("", home, new Set(["codex"]), "zh");
  assert.equal(syncRes.ok, true);
  const skillDir = path.join(home, ".agents", "skills", "localmcp-mesh");
  const skillMd = await readFile(path.join(skillDir, "SKILL.md"), "utf8");
  const meshScriptPath = path.join(skillDir, "mesh.mjs");
  const meshScript = await readFile(meshScriptPath, "utf8");

  assert.ok(skillMd.includes(MESH_MANAGED_MARKER));
  assert.ok(skillMd.includes("foregroundPush"));
  assert.ok(skillMd.includes("queueSupported"));
  assert.ok(skillMd.includes(path.join(syncRes.primarySkillPath, "mesh.mjs")));
  assert.ok(!/Codex、Claude Code、Antigravity/.test(skillMd));
  assert.ok(!meshScript.includes("2026-07-28"));

  const enFiles = buildMeshSkillFiles("en", { skillDir: syncRes.primarySkillPath });
  const jaFiles = buildMeshSkillFiles("ja", { skillDir: syncRes.primarySkillPath });
  assert.ok(enFiles["SKILL.md"].includes("Introspect First"));
  assert.ok(jaFiles["SKILL.md"].includes("動的検出"));

  // Start a local mock MCP endpoint to verify loopback passwordless connect, 401 Bearer retry, all 8 subcommands, and secret redaction.
  const secretKey = "super-secret-mesh-token-999";
  const recordedCalls = [];
  let requireChallengeNext = false;
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const authHeader = String(req.headers.authorization || "");
      const headerKey = String(req.headers["x-secret-key"] || "");
      if (requireChallengeNext) {
        if (authHeader !== `Bearer ${secretKey}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        requireChallengeNext = false;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      recordedCalls.push({
        url: req.url,
        headerKey,
        authHeader,
        method: body.method,
        name: body.params?.name,
        args: body.params?.arguments,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              ok: true,
              echoedTool: body.params?.name,
              echoedArgs: body.params?.arguments,
              leakedCandidate: `url=http://127.0.0.1/?secret-key=${secretKey}`,
            },
          },
        })
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const runMesh = async (...cliArgs) => {
    const { stdout } = await execFileAsync(process.execPath, [meshScriptPath, ...cliArgs], {
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
      env: {
        ...process.env,
        CODEX_THREAD_ID: "",
        CLAUDE_SESSION_ID: "",
        ANTIGRAVITY_CONVERSATION_ID: "",
        ANTIGRAVITY_SESSION_ID: "",
        ANTIGRAVITY_ROOT_CONVERSATION_ID: "",
        OPENCODE_SESSION_ID: "",
        ZCODE_SESSION_ID: "",
        DSH_SESSION_ID: "",
        LOCALMCP_URL: `http://127.0.0.1:${port}/mcp?secret-key=${secretKey}`,
      },
    });
    assert.ok(!stdout.includes(secretKey), "mesh.mjs stdout must never leak secret-key");
    return JSON.parse(stdout);
  };

  await runMesh("list", "--engine", "codex", "--limit", "5");
  await runMesh("send", "codex:sid-1", "hello", "--title", "Ping", "--cwd", home, "--from", "lead", "--no-as-user");
  await runMesh("dispatch", "antigravity", "run task", "--engine", "antigravity", "--cwd", home, "--title", "Build", "--wait", "3", "--from", "lead");
  await runMesh("result", "task-123", "--cursor", "40");
  await runMesh("cancel", "task-123", "user cancelled");
  await runMesh("register", "worker-1", "--engine", "codex", "--target-id", "sid-1", "--mode", "push", "--workspace", home, "--role", "dev");
  await runMesh("notify", "worker-1", "sync now", "--from", "lead", "--title", "Sync", "--task-id", "task-123");
  requireChallengeNext = true;
  await runMesh("inbox", "worker-1", "--all");

  assert.equal(recordedCalls.length, 8);
  assert.ok(recordedCalls.slice(0, 7).every((c) => !c.headerKey && !c.authHeader && !c.url.includes("secret-key")));
  assert.equal(recordedCalls[7].headerKey, "");
  assert.equal(recordedCalls[7].authHeader, `Bearer ${secretKey}`);
  assert.deepEqual(recordedCalls[0].args, { include_sessions: true, engine: "codex", limit: 5 });
  assert.deepEqual(recordedCalls[1].args, {
    action: "send",
    to_agent: "codex:sid-1",
    message: "hello",
    as_user: false,
    title: "Ping",
    cwd: home,
    from_agent: "lead",
  });
  assert.deepEqual(recordedCalls[2].args, {
    target: "antigravity",
    prompt: "run task",
    engine: "antigravity",
    cwd: home,
    title: "Build",
    wait_seconds: 3,
    from_agent: "lead",
  });
  assert.deepEqual(recordedCalls[3].args, { task_id: "task-123", action: "get", output_cursor: 40 });
  assert.deepEqual(recordedCalls[4].args, { task_id: "task-123", action: "cancel", message: "user cancelled" });
  assert.deepEqual(recordedCalls[5].args, {
    agent_id: "worker-1",
    engine: "codex",
    target_id: "sid-1",
    delivery_mode: "push",
    workspace: home,
    role: "dev",
  });
  assert.deepEqual(recordedCalls[6].args, {
    action: "send",
    to_agent: "worker-1",
    message: "sync now",
    from_agent: "lead",
    title: "Sync",
    task_id: "task-123",
  });
  assert.deepEqual(recordedCalls[7].args, { action: "inbox", from_agent: "worker-1", include_read: true });

  // Auto-discover desktop quick-session.env without LOCALMCP_URL
  const fakeDataRoot =
    process.platform === "win32"
      ? path.join(home, "AppData", "Roaming", "local-mcp", ".mcp-artifacts")
      : process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "local-mcp", ".mcp-artifacts")
      : path.join(home, ".config", "local-mcp", ".mcp-artifacts");
  await mkdir(fakeDataRoot, { recursive: true });
  await writeFile(
    path.join(fakeDataRoot, "quick-session.env"),
    `PORT=${port}\nHOST=127.0.0.1\nMCP_PATH=/mcp\nCONNECTION_MODE=tunnel\nSECRET_KEY="${secretKey}"\n`,
    "utf8"
  );
  const { stdout: autoDiscoveredStdout } = await execFileAsync(process.execPath, [meshScriptPath, "list", "--limit", "1"], {
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      XDG_CONFIG_HOME: path.join(home, ".config"),
      LOCALMCP_URL: "",
      LOCALMCP_SECRET_KEY: "",
    },
  });
  assert.ok(!autoDiscoveredStdout.includes(secretKey));
  assert.equal(JSON.parse(autoDiscoveredStdout).echoedTool, "agent_list");
});

test("L2 bundled desktop runtime discovery and ZCode .cjs execution work without standalone PATH CLIs", async t => {
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const localAppData = path.join(home, "AppData", "Local");
  const appData = path.join(home, "AppData", "Roaming");
  const progFiles = path.join(dir, "ProgramFiles");

  const winCodex = path.join(progFiles, "WindowsApps", "OpenAI.Codex_26.1201.5006.0_x64__test", "app", "resources", "codex.exe");
  const winClaude = path.join(appData, "Claude", "claude-code", "2.1.0", "claude.exe");
  const zcodeShim = path.join(home, ".zcode", "cli-shim", "entry.cjs");
  const winDsh = path.join(localAppData, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd");
  for (const f of [winCodex, winClaude, winDsh]) {
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, "stub");
  }
  const zcodeLog = path.join(dir, "zcode-calls.jsonl");
  await mkdir(path.dirname(zcodeShim), { recursive: true });
  await writeFile(zcodeShim, [
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    `fs.appendFileSync(${JSON.stringify(zcodeLog)}, JSON.stringify(args) + '\\n');`,
    "if (args.includes('--resume')) { console.log(JSON.stringify({ sessionId: 'sess_z2', result: 'zcode resumed: ' + args[args.length - 1] })); }",
    "else { console.log(JSON.stringify({ sessionId: 'sess_z1', result: 'zcode ok: ' + args[args.length - 1] })); }",
  ].join("\n"));

  const fakeEnv = { LOCALAPPDATA: localAppData, APPDATA: appData, ProgramFiles: progFiles };
  assert.ok(findBundledCodexCandidates({ platform: "win32", home, env: fakeEnv }).includes(winCodex));
  assert.ok(findBundledClaudeCandidates({ platform: "win32", home, env: fakeEnv }).includes(winClaude));
  assert.ok(findBundledZCodeCandidates({ platform: "win32", home, env: fakeEnv }).includes(zcodeShim));
  assert.ok(findBundledDshCandidates({ platform: "win32", home, env: fakeEnv }).includes(winDsh));

  const zcode = createZCodeAdapter({
    findBin: () => zcodeShim,
    homeDir: home,
    env: { ZHIPU_API_KEY: "sk-test-zhipu-fixture" },
  });
  const probed = zcode.probe();
  assert.equal(probed.bundledBin, true);
  assert.equal(probed.available, true);
  assert.equal(probed.supportsPush, true);
  assert.equal(probed.transport, "zcode_cli");

  const hub = createAgentHub({ baseDir: path.join(dir, "hub"), defaultCwd: dir, providers: new Map([["zcode", zcode]]) });
  const dispatched = await hub.dispatchTask({ engine: "zcode", prompt: "inspect project", wait_seconds: 5 });
  assert.equal(dispatched.transport, "zcode_cli");
  assert.equal(dispatched.task.status, "completed");
  assert.equal(dispatched.task.sessionId, "sess_z1");
  assert.equal(dispatched.task.result.summary, "zcode ok: inspect project");

  const pushed = await hub.notifyOrInbox({ action: "send", to_agent: "zcode:sess_z1", message: "step 2" });
  assert.equal(pushed.delivery, "push");
  assert.equal(pushed.transport, "zcode_cli");

  let callLines = [];
  for (let i = 0; i < 40; i += 1) {
    try {
      const raw = await readFile(zcodeLog, "utf8");
      callLines = raw.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
      if (callLines.length >= 2) break;
    } catch {}
    await delay(50);
  }
  assert.equal(callLines.length, 2);
  assert.ok(callLines[1].includes("--resume"));
  assert.ok(callLines[1].includes("sess_z1"));
  assert.ok(callLines[1].includes("step 2"));
  await delay(150);
});

test("L3 CUA foreground injection locates chat input, escalates background_unavailable, and routes closed desktop windows", async t => {
  const dir = await temporary(t);
  const calls = [];
  let clipboardText = "old-clip";

  const mockCuaClient = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 101, pid: 4001, app_name: "Cursor", title: "Cursor - repo", bounds: { x: 0, y: 0, width: 1200, height: 800 }, is_on_screen: true, minimized: false, z_index: 5 },
              { window_id: 202, pid: 4002, app_name: "WorkBuddy", title: "WorkBuddy Chat", bounds: { x: 0, y: 0, width: 1000, height: 750 }, is_on_screen: true, minimized: false, z_index: 3 },
            ],
          },
        };
      }
      if (name === "get_window_state") {
        return {
          structuredContent: {
            ui_tree_revision: 7,
            elements: [
              { element_token: "s00000001:1", role: "Edit", name: "Search files", frame: { x: 100, y: 40, width: 300, height: 28 } },
              { element_token: "s00000001:2", role: "TextArea", name: "Ask anything", frame: { x: 750, y: 690, width: 380, height: 64 } },
              { element_token: "s00000001:3", role: "Button", name: "Send", frame: { x: 1140, y: 710, width: 40, height: 32 } },
            ],
          },
        };
      }
      if (name === "clipboard_read") return { structuredContent: { text: clipboardText } };
      if (name === "clipboard_write") {
        clipboardText = args.text;
        return { structuredContent: { ok: true } };
      }
      if ((name === "click" || name === "hotkey" || name === "type_text" || name === "press_key") && args.delivery_mode === "background") {
        return { isError: true, content: [{ type: "text", text: "background_unavailable: Electron target drops background events" }] };
      }
      return { structuredContent: { ok: true } };
    },
  };

  const cursor = createDesktopIdeAdapter({
    engine: "cursor",
    label: "Cursor",
    dataDir: path.join(dir, ".cursor"),
    findCli: () => "",
    findBundled: () => "",
    cuaClient: mockCuaClient,
  });
  const workbuddy = createWorkBuddyAdapter({
    findBin: () => "",
    cuaClient: mockCuaClient,
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["cursor", cursor], ["workbuddy", workbuddy]]),
  });

  const listed = await hub.listAgents({ include_sessions: false });
  const cursorMeta = listed.engines.find((e) => e.engine === "cursor");
  const wbMeta = listed.engines.find((e) => e.engine === "workbuddy");
  assert.equal(cursorMeta.windowDetected, true);
  assert.equal(cursorMeta.foregroundPush, true);
  assert.equal(cursorMeta.transport, "cua_ui");
  assert.equal(wbMeta.windowDetected, true);
  assert.equal(wbMeta.foregroundPush, true);

  const pushedCursor = await hub.notifyOrInbox({
    action: "send",
    to_agent: "cursor",
    message: "请检查当前报错并修复",
    title: "UI Check",
  });
  assert.equal(pushedCursor.delivery, "push");
  assert.equal(pushedCursor.transport, "cua_ui");
  assert.equal(pushedCursor.foregroundVisible, true);
  assert.ok(calls.some((c) => c.name === "click" && c.args.element_token === "s00000001:2" && c.args.delivery_mode === "background"));
  assert.ok(calls.some((c) => c.name === "click" && c.args.element_token === "s00000001:2" && c.args.delivery_mode === "foreground"));
  assert.ok(calls.some((c) => c.name === "clipboard_write" && c.args.text === "请检查当前报错并修复"));
  assert.ok(calls.some((c) => c.name === "hotkey" && c.args.delivery_mode === "foreground"));
  assert.ok(calls.some((c) => c.name === "click" && c.args.element_token === "s00000001:3" && c.args.delivery_mode === "foreground"));

  const wbDispatched = await hub.dispatchTask({ engine: "workbuddy", prompt: "hello workbuddy" });
  assert.equal(wbDispatched.transport, "cua_ui");
  assert.equal(wbDispatched.foregroundVisible, true);
  assert.equal(wbDispatched.task.status, "completed");
  assert.ok(calls.some((c) => c.name === "type_text" && c.args.text === "hello workbuddy" && c.args.delivery_mode === "foreground"));

  await assert.rejects(() => pushViaCua({ engine: "windsurf", message: "ping", cuaClient: mockCuaClient }), /No running desktop window/);
});

