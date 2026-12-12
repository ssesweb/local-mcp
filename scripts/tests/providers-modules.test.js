import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAntigravityAdapter } from "../../src/agents/providers/antigravity.js";
import * as providersEntry from "../../src/agents/providers.js";
import {
  commonBinDirs,
  createBinResolver,
  createMacQuarantineError,
  extractMacAppBundlePath,
  findBundledAppExecutable,
  findBundledClaudeCandidates,
  findBundledCodexCandidates,
  findBundledDshCandidates,
  findBundledZCodeCandidates,
  findExecutable,
  findNewestGlobFile,
  guardMacAppQuarantine,
  inspectMacAppQuarantine,
  isMacQuarantineUserApproved,
  isUuid,
  resolveCwdPath,
} from "../../src/agents/providers/bin-resolve.js";
import {
  createCliProcessCanceller,
  createCliProcessInspector,
  createWindowProbeState,
  execCliCommand,
  formatCuaDispatchResult,
  spawnAsyncCli,
} from "../../src/agents/providers/cli-runner.js";
import {
  buildAgentApiEnv,
  buildAgyArgs,
  captureTranscriptBaseline,
  hasDispatchBaseline,
  inferAntigravityState,
  isTranscriptStillAtBaseline,
  parseAgyStreamLine,
  readAntigravityDefaultPlanModel,
  readTranscriptTail,
} from "../../src/agents/providers/antigravity-transcript.js";
import { parseCodexLine } from "../../src/agents/providers/codex.js";
import { checkClaudeErrorText, parseClaudeLine } from "../../src/agents/providers/claude.js";
import { parseGeminiLine } from "../../src/agents/providers/gemini.js";
import { parseOpenCodeLine } from "../../src/agents/providers/opencode.js";
import { parseCodeBuddyLine } from "../../src/agents/providers/workbuddy.js";
import { parseZCodeLine } from "../../src/agents/providers/zcode.js";
import {
  decodeBase64Url,
  encodeBase64Url,
  findDshSessionCanonicalId,
  mintDshAuthCookie,
  parseDshLine,
  readDshBrowserSessionSecret,
  resolveDshHome,
} from "../../src/agents/providers/dsh.js";
import { createDesktopIdeAdapter, discoveryProvider } from "../../src/agents/providers/desktop-ide.js";

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-prov-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

function createMemoryStore() {
  const tasks = new Map();
  const outputs = new Map();
  return {
    createTask(id, init = {}) {
      tasks.set(id, { taskId: id, status: "pending", ...init });
    },
    getTask(id) {
      return tasks.get(id) || null;
    },
    updateTask(id, patch) {
      const cur = tasks.get(id) || { taskId: id };
      tasks.set(id, { ...cur, ...patch });
    },
    appendTaskOutput(id, text) {
      outputs.set(id, `${outputs.get(id) || ""}${text}`);
    },
    getOutput(id) {
      return outputs.get(id) || "";
    },
  };
}

test("providers.js export completeness contract", () => {
  const expectedExports = [
    "isPidAlive",
    "killProcessTree",
    "isUuid",
    "findBundledCodexCandidates",
    "findBundledClaudeCandidates",
    "findBundledZCodeCandidates",
    "findBundledDshCandidates",
    "findBundledAppExecutable",
    "extractMacAppBundlePath",
    "inspectMacAppQuarantine",
    "createMacQuarantineError",
    "readAntigravityDefaultPlanModel",
    "buildAgentApiEnv",
    "createAntigravityAdapter",
    "createCodexAdapter",
    "createClaudeAdapter",
    "createGeminiCliAdapter",
    "createOpenCodeAdapter",
    "readDshBrowserSessionSecret",
    "mintDshAuthCookie",
    "createDshAdapter",
    "createWorkBuddyAdapter",
    "createZCodeAdapter",
    "createDesktopIdeAdapter",
    "discoveryProvider",
    "createDefaultProviders",
  ];

  for (const name of expectedExports) {
    assert.equal(typeof providersEntry[name], "function", `providers.js must export function ${name}`);
  }

  const map = providersEntry.createDefaultProviders({ homeDir: os.tmpdir(), env: {} });
  assert.ok(map instanceof Map);
  for (const engine of ["antigravity", "codex", "claude", "gemini", "opencode", "dsh", "workbuddy", "zcode", "cursor", "windsurf", "kimi", "qwen-code"]) {
    assert.ok(map.has(engine), `default providers should contain ${engine}`);
  }
});

test("bin-resolve handles UUIDs, newest glob sorting, bundled candidates, and executable lookup", async (t) => {
  const root = await makeTempDir(t);

  assert.equal(isUuid("9dc3b77d-89c9-432b-8cf0-14ae58a7c1bb"), true);
  assert.equal(isUuid("  9DC3B77D-89C9-432B-8CF0-14AE58A7C1BB  "), true);
  assert.equal(isUuid("not-a-uuid"), false);
  assert.equal(isUuid(null), false);

  assert.ok(Array.isArray(commonBinDirs()));
  assert.equal(resolveCwdPath(""), "");
  assert.ok(resolveCwdPath(root).length > 0);

  // Newest glob file selects lexicographically newest directory
  const appsRoot = path.join(root, "WindowsApps");
  await mkdir(path.join(appsRoot, "OpenAI.Codex_1.0.0_x64", "app", "resources"), { recursive: true });
  await mkdir(path.join(appsRoot, "OpenAI.Codex_2.5.0_x64", "app", "resources"), { recursive: true });
  const oldBin = path.join(appsRoot, "OpenAI.Codex_1.0.0_x64", "app", "resources", "codex.exe");
  const newBin = path.join(appsRoot, "OpenAI.Codex_2.5.0_x64", "app", "resources", "codex.exe");
  await writeFile(oldBin, "old", "utf8");
  await writeFile(newBin, "new", "utf8");
  assert.equal(findNewestGlobFile(appsRoot, "openai.codex_", ["app", "resources", "codex.exe"]), newBin);
  assert.equal(findNewestGlobFile(path.join(root, "missing"), "x", ["a"]), "");

  const codexWin = findBundledCodexCandidates({
    platform: "win32",
    home: root,
    env: { LOCALAPPDATA: path.join(root, "Local"), ProgramFiles: root },
  });
  assert.equal(codexWin[0], newBin);
  assert.ok(findBundledCodexCandidates({ platform: "darwin", home: root, env: {} }).some((p) => p.includes("Codex.app")));

  const claudeRoot = path.join(root, "Roaming", "Claude", "claude-code", "2.0.1");
  await mkdir(claudeRoot, { recursive: true });
  await writeFile(path.join(claudeRoot, "claude.exe"), "bin", "utf8");
  const claudeWin = findBundledClaudeCandidates({
    platform: "win32",
    home: root,
    env: { APPDATA: path.join(root, "Roaming") },
  });
  assert.equal(claudeWin[0], path.join(claudeRoot, "claude.exe"));

  const zcodeWin = findBundledZCodeCandidates({ platform: "win32", home: root, env: {} });
  assert.equal(zcodeWin.length, 3);
  assert.equal(findBundledDshCandidates({ platform: "linux", home: root, env: {} }).length, 0);
  assert.equal(findBundledDshCandidates({ platform: "darwin", home: root, env: {} }).length, 1);

  const zcodeExe = path.join(root, "ZCode", "ZCode.exe");
  await mkdir(path.dirname(zcodeExe), { recursive: true });
  await writeFile(zcodeExe, "exe", "utf8");
  assert.equal(findBundledAppExecutable("zcode", { platform: "win32", home: root, env: { ProgramFiles: root } }), zcodeExe);
  assert.equal(findExecutable(["definitely_missing_xyz_bin"], [zcodeExe]), zcodeExe);
  assert.equal(findExecutable(["definitely_missing_xyz_bin"], [path.join(root, "none.exe")]), "");

  const customResolver = createBinResolver({ findBinOverride: () => zcodeExe, names: ["zcode"], env: {}, home: root });
  assert.equal(customResolver().path, zcodeExe);
  const emptyNamesResolver = createBinResolver({ names: [], env: {}, home: root });
  assert.deepEqual(emptyNamesResolver(), { path: "", onPath: true });
});

test("bin-resolve macOS quarantine inspection, error construction, and CUA fallback", async () => {
  assert.equal(extractMacAppBundlePath("/Applications/My App.app/Contents/Resources/bin/cli"), "/Applications/My App.app");
  assert.equal(extractMacAppBundlePath("/Applications/Codex.app"), "/Applications/Codex.app");
  assert.equal(extractMacAppBundlePath("/usr/local/bin/codex"), "");

  assert.equal(inspectMacAppQuarantine("/Applications/Codex.app", { platform: "win32" }).quarantined, false);

  const hit = inspectMacAppQuarantine("/Applications/DeepSeek Harness.app/Contents/Resources/dsh", {
    platform: "darwin",
    execFileSyncFn: (_cmd, args) => {
      if (args[2] === "/Applications/DeepSeek Harness.app") return "0181;65a1b2c3;Safari;UUID\n";
      throw new Error("missing");
    },
  });
  assert.equal(hit.quarantined, true);
  assert.equal(hit.appBundlePath, "/Applications/DeepSeek Harness.app");

  assert.equal(isMacQuarantineUserApproved("03c1;6b03980f;Chrome;11111111-1111-1111-1111-111111111111"), true);
  assert.equal(isMacQuarantineUserApproved("00c1;6b03980f;Safari;UUID"), true);
  assert.equal(isMacQuarantineUserApproved("0081;6b03980f;Chrome;UUID"), false);
  assert.equal(isMacQuarantineUserApproved("0381;6b03980f;Chrome;UUID"), false);
  assert.equal(isMacQuarantineUserApproved(""), false);

  const approved = inspectMacAppQuarantine("/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity", {
    platform: "darwin",
    execFileSyncFn: (_cmd, args) => {
      if (args[2] === "/Applications/Antigravity.app") return "03c1;6b03980f;Chrome;UUID\n";
      throw new Error("missing");
    },
  });
  assert.equal(approved.quarantined, false);
  assert.equal(approved.appBundlePath, "/Applications/Antigravity.app");

  for (const unapprovedAttr of ["0081;6b03980f;Chrome;UUID\n", "0381;6b03980f;Chrome;UUID\n"]) {
    const blocked = inspectMacAppQuarantine("/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity", {
      platform: "darwin",
      execFileSyncFn: () => unapprovedAttr,
    });
    assert.equal(blocked.quarantined, true);
  }

  const err = createMacQuarantineError({
    engine: "codex",
    bin: "/Applications/Codex App.app/Contents/Resources/codex",
  });
  assert.equal(err.issue, "quarantined");
  assert.match(err.nextStep, /xattr -r -d com\.apple\.quarantine "\/Applications\/Codex App\.app"/);
  assert.match(err.nextStep, /npm i -g @openai\/codex/);

  await assert.rejects(
    () =>
      guardMacAppQuarantine({
        engine: "codex",
        bin: "/Applications/Codex.app/Contents/Resources/codex",
        checkQuarantine: () => ({ quarantined: true, appBundlePath: "/Applications/Codex.app" }),
        allowCuaFallback: false,
      }),
    (e) => e.issue === "quarantined"
  );

  // Unquarantined path proceeds cleanly
  const ok = await guardMacAppQuarantine({
    engine: "codex",
    bin: "/usr/local/bin/codex",
    checkQuarantine: () => ({ quarantined: false }),
  });
  assert.deepEqual(ok, { blocked: false, cuaResult: null });
});

test("cli-runner executes commands, parses streaming stdout/stderr, handles non-zero exits, aborts, and timeouts", async () => {
  const res = await execCliCommand(process.execPath, ["-e", "console.log('ok-out'); console.error('ok-err');"]);
  assert.match(res.stdout, /ok-out/);
  assert.match(res.stderr, /ok-err/);

  await assert.rejects(() => execCliCommand(process.execPath, ["-e", "process.exit(3)"]), /Command failed|exited/);

  // 1. Streaming stdout + stderr line parsing + code 0 completion
  const store1 = createMemoryStore();
  store1.createTask("t1");
  await new Promise((resolve) => {
    spawnAsyncCli({
      bin: process.execPath,
      args: [
        "-e",
        "console.log(JSON.stringify({sid:'s-100'})); console.error('err-line'); console.log(JSON.stringify({msg:'hello world'}));",
      ],
      taskId: "t1",
      store: store1,
      parseStderr: true,
      parseLine: (line, state, stream) => {
        if (stream === "stderr" && line.includes("err-line")) {
          state.sawStderr = true;
          return;
        }
        try {
          const obj = JSON.parse(line);
          if (obj.sid) state.sessionId = obj.sid;
          if (obj.msg) state.finalMessage = obj.msg;
        } catch {}
      },
      onDone: resolve,
    });
  });
  const t1 = store1.getTask("t1");
  assert.equal(t1.status, "completed");
  assert.equal(t1.sessionId, "s-100");
  assert.equal(t1.result.summary, "hello world");
  assert.equal(store1.getOutput("t1"), "hello world");

  // 2. Non-zero exit code marks failed with exitCode data
  const store2 = createMemoryStore();
  store2.createTask("t2");
  await new Promise((resolve) => {
    spawnAsyncCli({
      bin: process.execPath,
      args: ["-e", "process.exit(7)"],
      taskId: "t2",
      store: store2,
      onDone: resolve,
    });
  });
  const t2 = store2.getTask("t2");
  assert.equal(t2.status, "failed");
  assert.equal(t2.error.data.exitCode, 7);

  // 3. abortError terminates child process cleanly
  const store3 = createMemoryStore();
  store3.createTask("t3");
  await new Promise((resolve) => {
    spawnAsyncCli({
      bin: process.execPath,
      args: ["-e", "console.log('FATAL_AUTH'); setTimeout(() => {}, 10000);"],
      taskId: "t3",
      store: store3,
      parseLine: (line, state) => {
        if (line.includes("FATAL_AUTH")) state.abortError = "auth required";
      },
      onDone: resolve,
    });
  });
  const t3 = store3.getTask("t3");
  assert.equal(t3.status, "failed");
  assert.equal(t3.statusMessage, "auth required");

  // 4. timeoutMs terminates long-running child process
  const store4 = createMemoryStore();
  store4.createTask("t4");
  await new Promise((resolve) => {
    spawnAsyncCli({
      bin: process.execPath,
      args: ["-e", "setTimeout(() => {}, 15000);"],
      taskId: "t4",
      store: store4,
      timeoutMs: 120,
      onDone: resolve,
    });
  });
  const t4 = store4.getTask("t4");
  assert.equal(t4.status, "failed");
  assert.match(t4.statusMessage, /timed out/i);

  // 5. Window probe state, inspector & canceller helpers
  const winState = createWindowProbeState("codex", {
    cuaClient: {
      callTool: async (name) => {
        if (name !== "list_windows") return { isError: true };
        return {
          content: [{ type: "text", text: JSON.stringify([{ title: "Codex", app_name: "Codex.exe", pid: 1234 }]) }],
        };
      },
    },
  });
  const refreshed = await winState.refresh({ force: true });
  assert.equal(refreshed.detected, true);
  assert.equal(winState.get().pid, 1234);

  const inspector = createCliProcessInspector("Demo CLI process");
  assert.deepEqual(await inspector({ status: "working", pid: 99999999 }), {
    status: "failed",
    statusMessage: "Demo CLI process exited unexpectedly",
    error: { code: -32000, message: "Demo CLI process is no longer running." },
  });
  assert.equal(await inspector({ status: "completed", pid: 99999999 }), null);

  const canceller = createCliProcessCanceller({ remoteStopFromPid: true });
  assert.deepEqual(await canceller({}), { processKilled: false, remoteStopSupported: false });
  assert.deepEqual(formatCuaDispatchResult({ output: "ok" }), {
    status: "completed",
    statusMessage: "ok",
    remoteStopSupported: false,
    transport: "cua_ui",
    foregroundVisible: true,
    initialOutput: "ok",
  });
});

test("antigravity-transcript pure logic covers plan model, env isolation, tail reading, state inference, and baseline tracking", async (t) => {
  const home = await makeTempDir(t);
  const agyDir = path.join(home, ".gemini", "antigravity");
  const convId = "11111111-2222-3333-4444-555555555555";
  const logsDir = path.join(agyDir, "brain", convId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  await writeFile(path.join(agyDir, "antigravity_state.pbtxt"), "last_selected_agent_model: MODEL_PLACEHOLDER_M99\n", "utf8");
  assert.equal(readAntigravityDefaultPlanModel(home), "MODEL_PLACEHOLDER_M99");

  const apiEnv = buildAgentApiEnv({ httpPort: 45123, csrfToken: "secret-csrf" });
  assert.equal(apiEnv.ANTIGRAVITY_LS_ADDRESS, "127.0.0.1:45123");
  assert.equal(apiEnv.ANTIGRAVITY_CSRF_TOKEN, "secret-csrf");

  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({ type: "USER_INPUT", content: "Run check" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Initial reply", tool_calls: [] }),
    ].join("\n") + "\n",
    "utf8"
  );

  const tail1 = readTranscriptTail(convId, 10, path.join(agyDir, "brain"));
  assert.equal(tail1.lineCount, 2);
  assert.equal(tail1.plannerLineIndex, 1);

  const inferred1 = inferAntigravityState(tail1.entries, tail1.mtimeMs, Date.now());
  assert.equal(inferred1.status, "completed");
  assert.equal(inferred1.summary, "Initial reply");

  const askInferred = inferAntigravityState(
    [{ type: "PLANNER_RESPONSE", content: "Pick one?", tool_calls: [{ id: "q1", name: "ask_question" }] }],
    Date.now(),
    Date.now()
  );
  assert.equal(askInferred.status, "input_required");

  const now = Date.now();
  const baseline = captureTranscriptBaseline(convId, path.join(agyDir, "brain"), now);
  assert.equal(hasDispatchBaseline(baseline), true);
  assert.equal(isTranscriptStillAtBaseline(tail1, inferred1, baseline, now + 1000), true);

  // Append a new PLANNER_RESPONSE -> breaks baseline immediately
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({ type: "USER_INPUT", content: "Run check" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Initial reply", tool_calls: [] }),
      JSON.stringify({ type: "USER_INPUT", content: "Follow up" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Second reply", tool_calls: [] }),
    ].join("\n") + "\n",
    "utf8"
  );
  const tail2 = readTranscriptTail(convId, 10, path.join(agyDir, "brain"));
  const inferred2 = inferAntigravityState(tail2.entries, tail2.mtimeMs, now + 2000);
  assert.equal(isTranscriptStillAtBaseline(tail2, inferred2, baseline, now + 2000), false);

  const st = { sessionId: "", finalMessage: "" };
  parseAgyStreamLine(JSON.stringify({ conversation_id: convId, step_update: { text_delta: "Hi " } }), st);
  parseAgyStreamLine(JSON.stringify({ delta: "there" }), st);
  assert.equal(st.sessionId, convId);
  assert.equal(st.finalMessage, "Hi there");

  const args = buildAgyArgs({ prompt: "hello", model: "pro", effort: "high", mode: "plan", cwd: "/tmp/proj" });
  assert.deepEqual(args.slice(0, 4), ["--output-format", "stream-json", "--mode", "plan"]);
  assert.equal(args.includes("--dangerously-skip-permissions"), false);
  assert.ok(args.includes("--add-dir"));
});

test("DSH helpers and per-adapter stream line parsers behave accurately", async (t) => {
  const home = await makeTempDir(t);
  const dshHome = path.join(home, ".dsh");
  await mkdir(dshHome, { recursive: true });
  assert.equal(resolveDshHome("", { home, env: {} }), dshHome);

  const rawSecret = Buffer.alloc(32, 0xab);
  const b64u = encodeBase64Url(rawSecret);
  assert.equal(decodeBase64Url(b64u).equals(rawSecret), true);
  assert.equal(decodeBase64Url("bad!padding"), null);

  await writeFile(
    path.join(dshHome, ".credentials.yaml"),
    `entries:\n  client-connection/browser-session:\n    payload:\n      secret: "${b64u}"\n`,
    "utf8"
  );
  const loadedSecret = readDshBrowserSessionSecret(dshHome);
  assert.ok(loadedSecret?.equals(rawSecret));

  const cookie = mintDshAuthCookie("127.0.0.1:8888", rawSecret, 1700000000000);
  const expectedPrefix = `dsh-auth-${encodeBase64Url(createHash("sha256").update("127.0.0.1:8888").digest())}=v1.`;
  assert.ok(cookie.startsWith(expectedPrefix));

  const sessDir = path.join(dshHome, "sessions", "ws1", "session-abc123");
  await mkdir(sessDir, { recursive: true });
  await writeFile(path.join(sessDir, "session.v4.jsonl.zstd"), "stub", "utf8");
  assert.equal(findDshSessionCanonicalId("abc123", dshHome, []), "session-abc123");

  // Stream line parsers across adapters
  const codexSt = { sessionId: "", finalMessage: "" };
  parseCodexLine(JSON.stringify({ thread_id: "thr-1", item: { type: "agent_message", text: "done" } }), codexSt);
  assert.deepEqual(codexSt, { sessionId: "thr-1", finalMessage: "done" });

  const claudeSt = { sessionId: "", finalMessage: "", abortError: "" };
  parseClaudeLine(JSON.stringify({ session_id: "cl-1", type: "assistant", message: { content: [{ type: "text", text: "reply" }] } }), claudeSt);
  assert.equal(claudeSt.sessionId, "cl-1");
  assert.equal(claudeSt.finalMessage, "reply");
  checkClaudeErrorText("Please run `claude login`", claudeSt);
  assert.match(claudeSt.abortError, /claude login/);

  const gemSt = { sessionId: "", finalMessage: "" };
  parseGeminiLine(JSON.stringify({ session_id: "gm-1", response: "gem-ok" }), gemSt);
  assert.deepEqual(gemSt, { sessionId: "gm-1", finalMessage: "gem-ok" });

  const ocSt = { sessionId: "", finalMessage: "" };
  parseOpenCodeLine(JSON.stringify({ sessionID: "oc-1", part: { text: "A" } }), ocSt);
  parseOpenCodeLine(JSON.stringify({ part: { text: "B" } }), ocSt);
  assert.deepEqual(ocSt, { sessionId: "oc-1", finalMessage: "AB" });

  const wbSt = { sessionId: "", finalMessage: "" };
  parseCodeBuddyLine(JSON.stringify({ session_id: "wb-1", type: "result", result: "wb-ok" }), wbSt);
  assert.deepEqual(wbSt, { sessionId: "wb-1", finalMessage: "wb-ok" });

  const zcSt = { sessionId: "", finalMessage: "", abortError: "" };
  parseZCodeLine(JSON.stringify({ sessionId: "zc-1", delta: { text: "hi" } }), zcSt);
  assert.equal(zcSt.sessionId, "zc-1");
  assert.equal(zcSt.finalMessage, "hi");
  parseZCodeLine(JSON.stringify({ type: "error", message: "429 rate limit" }), zcSt);
  parseZCodeLine(JSON.stringify({ type: "error", message: "429 rate limit" }), zcSt);
  parseZCodeLine(JSON.stringify({ type: "error", message: "429 rate limit" }), zcSt);
  assert.match(zcSt.abortError, /429/);

  const dshSt = { sessionId: "", finalMessage: "" };
  parseDshLine(JSON.stringify({ session_id: "dsh-1", result: "dsh-ok" }), dshSt);
  assert.deepEqual(dshSt, { sessionId: "dsh-1", finalMessage: "dsh-ok" });

  const disc = discoveryProvider("windsurf", path.join(home, ".windsurf"), []);
  const discProbe = disc.probe();
  assert.equal(discProbe.engine, "windsurf");
  assert.equal(discProbe.supportsPush, false);

  const ide = createDesktopIdeAdapter({ engine: "cursor", label: "Cursor", dataDir: home, cliNames: [] });
  assert.equal(ide.probe().engine, "cursor");
});

test("Antigravity cancel calls CancelCascadeInvocation via Connect-RPC, falls back to CancelCascade, and falls back to agentapi when daemon offline", async () => {
  const cascadeId = "11111111-2222-4333-8444-555555555555";
  const rpcCalls = [];
  const agentApiCalls = [];
  let invocationOk = true;
  let cancelOk = true;
  let hubOnline = true;

  const adapter = createAntigravityAdapter({
    findLsExe: () => "mock_language_server",
    findActiveHub: () => (hubOnline ? { httpPort: 45678, csrfToken: "csrf-stop" } : null),
    fetchImpl: async (url, init) => {
      const method = String(url).split("/").pop();
      rpcCalls.push({
        url,
        method,
        csrf: init?.headers?.["x-codeium-csrf-token"],
        body: JSON.parse(init?.body || "{}"),
      });
      if (method === "CancelCascadeInvocation" && !invocationOk) {
        return { ok: false, status: 404, text: async () => "Unimplemented" };
      }
      if (method === "CancelCascade" && !cancelOk) {
        return { ok: false, status: 500, text: async () => "Internal error" };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
    execAgentApi: async (_file, args) => {
      agentApiCalls.push(args);
      return { stdout: "", stderr: "" };
    },
  });

  // 1. Primary path: CancelCascadeInvocation succeeds
  const res1 = await adapter.cancel({ sessionId: cascadeId, engine: "antigravity" }, "Stopped from Web UI");
  assert.deepEqual(res1, { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" });
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].method, "CancelCascadeInvocation");
  assert.equal(rpcCalls[0].csrf, "csrf-stop");
  assert.deepEqual(rpcCalls[0].body, { cascadeId });

  // 2. Fallback path: CancelCascadeInvocation fails -> calls CancelCascade with reason
  rpcCalls.length = 0;
  invocationOk = false;
  const res2 = await adapter.cancel({ sessionId: cascadeId, engine: "antigravity" }, "Emergency stop");
  assert.deepEqual(res2, { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" });
  assert.deepEqual(
    rpcCalls.map((c) => c.method),
    ["CancelCascadeInvocation", "CancelCascade"]
  );
  assert.deepEqual(rpcCalls[1].body, { cascadeId, reason: "Emergency stop" });

  // 3. Both Connect-RPC methods fail while daemon online -> falls back to agentapi send-message
  rpcCalls.length = 0;
  cancelOk = false;
  const res3 = await adapter.cancel({ sessionId: cascadeId, engine: "antigravity" }, "Stopped from Web UI");
  assert.deepEqual(res3, { processKilled: false, remoteStopSupported: false });
  assert.deepEqual(
    rpcCalls.map((c) => c.method),
    ["CancelCascadeInvocation", "CancelCascade"]
  );
  assert.equal(agentApiCalls.length, 1);
  assert.equal(agentApiCalls[0][1], "send-message");

  // 4. Daemon offline -> skips RPC and exits cleanly
  rpcCalls.length = 0;
  agentApiCalls.length = 0;
  hubOnline = false;
  const res4 = await adapter.cancel({ sessionId: cascadeId, engine: "antigravity" }, "Stopped from Web UI");
  assert.deepEqual(res4, { processKilled: false, remoteStopSupported: false });
  assert.equal(rpcCalls.length, 0);
  assert.equal(agentApiCalls.length, 0);
});
