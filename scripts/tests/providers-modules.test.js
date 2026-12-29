import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import zlib from "node:zlib";
import { AgentStore } from "../../src/agents/store.js";

import { createAntigravityAdapter } from "../../src/agents/providers/antigravity.js";
import * as providersEntry from "../../src/agents/providers.js";
import {
  commonBinDirs,
  createBinResolver,
  createMacQuarantineError,
  deriveDshDesktopExeFromCliBin,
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
import { CuaDriverClient } from "../../src/tools/desktop-cua.js";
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
import { createCodexAdapter, parseCodexLine } from "../../src/agents/providers/codex.js";
import { ensureCodexThreadDesktopVisible, lookupCodexThreadMetadata } from "../../src/agents/providers/codex-rpc.js";
import { ensureCodexProjectRegistered } from "../../src/agents/projects.js";
import { checkClaudeErrorText, parseClaudeLine } from "../../src/agents/providers/claude.js";
import { parseGeminiLine } from "../../src/agents/providers/gemini.js";
import { createOpenCodeAdapter, parseOpenCodeLine } from "../../src/agents/providers/opencode.js";
import { createPiAdapter } from "../../src/agents/providers/pi.js";
import { getEngineModelCatalogSync } from "../../src/agents/model-catalog.js";
import { inspectPiAuth } from "../../src/agents/availability.js";
import { scanPiSessions } from "../../src/ui/sessions/pi.js";
import { parseAntigravityEntries } from "../../src/ui/sessions/antigravity.js";
import { matchDesktopWindow } from "../../src/agents/cua-push.js";
import { createWorkBuddyAdapter, parseCodeBuddyLine } from "../../src/agents/providers/workbuddy.js";
import {
  findWorkBuddySessionContext,
  normalizeWorkBuddyCliModel,
  normalizeWorkBuddyModelId,
  scanWorkBuddySessions,
} from "../../src/ui/sessions/workbuddy.js";
import {
  buildZCodeOverlayConfig,
  createZCodeAdapter,
  lookupZCodeSessionMeta,
  parseZCodeLine,
  prepareZCodeCliRuntime,
  supportsZCodeAppServer,
  syncZCodeTasksIndex,
} from "../../src/agents/providers/zcode.js";
import {
  resolveCliInvocation,
  resolveElectronNodeExecPath,
  resolveNpmCodexNativeBin,
  shouldInjectElectronRunAsNode,
} from "../../src/agents/process-utils.js";
import { createAgentHub } from "../../src/agents/hub.js";
import { scanZCodeSessions } from "../../src/ui/sessions/zcode.js";
import {
  callDshRpc,
  createDshAdapter,
  extractDshNewReply,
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
    "createDoubaoAdapter",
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
  for (const engine of ["antigravity", "codex", "claude", "gemini", "doubao", "opencode", "dsh", "workbuddy", "zcode", "cursor", "windsurf", "kimi", "qwen-code"]) {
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
  const standaloneCodex = path.join(root, "Local", "OpenAI", "Codex", "bin", "24.0.0", "codex.exe");
  await mkdir(path.dirname(standaloneCodex), { recursive: true });
  await writeFile(standaloneCodex, "standalone", "utf8");
  const preferredCodex = findBundledCodexCandidates({
    platform: "win32",
    home: root,
    env: { LOCALAPPDATA: path.join(root, "Local"), ProgramFiles: root },
  });
  assert.equal(preferredCodex[0], standaloneCodex);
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

  // 0081 / 0083 flags remain quarantined; 00c1 / 03c1 (QTN_FLAG_USER_APPROVED = 0x0040) are approved
  for (const blockedVal of ["0081;65f00000;Chrome;UUID", "0083;65f00000;Safari;UUID", "0181;65f00000;Safari;UUID"]) {
    assert.equal(isMacQuarantineUserApproved(blockedVal), false);
    const qRes = inspectMacAppQuarantine("/Applications/Antigravity.app/Contents/Resources/bin/agy", {
      platform: "darwin",
      execFileSyncFn: (_cmd, args) => {
        if (args[2] === "/Applications/Antigravity.app") return `${blockedVal}\n`;
        throw new Error("missing");
      },
    });
    assert.equal(qRes.quarantined, true);
    assert.equal(qRes.appBundlePath, "/Applications/Antigravity.app");
  }

  for (const approvedVal of ["00c1;65f00000;Finder;UUID", "03c1;65f00000;Chrome;UUID"]) {
    assert.equal(isMacQuarantineUserApproved(approvedVal), true);
    const appOk = inspectMacAppQuarantine("/Applications/Antigravity.app/Contents/Resources/bin/agy", {
      platform: "darwin",
      execFileSyncFn: (_cmd, args) => {
        if (args[2] === "/Applications/Antigravity.app") return `${approvedVal}\n`;
        throw new Error("missing");
      },
    });
    assert.equal(appOk.quarantined, false);
    assert.equal(appOk.appBundlePath, "/Applications/Antigravity.app");

    // Approved .app bundle passes even if a nested binary still retains unapproved 0081 flag
    const appOkWithStaleChild = inspectMacAppQuarantine("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh", {
      platform: "darwin",
      execFileSyncFn: (_cmd, args) => {
        if (args[2] === "/Applications/DeepSeek Harness.app") return `${approvedVal}\n`;
        return "0081;65f00000;Safari;UUID\n";
      },
    });
    assert.equal(appOkWithStaleChild.quarantined, false);
  }

  // Symlink resolving into .app bundle is detected instead of bypassed
  const symlinkMap = new Map([
    ["/usr/local/bin/agy", "/Applications/Antigravity.app/Contents/Resources/bin/agy"],
  ]);
  const mockRealpath = (p) => symlinkMap.get(p) || p;
  assert.equal(
    extractMacAppBundlePath("/usr/local/bin/agy", { realpathSyncFn: mockRealpath }),
    "/Applications/Antigravity.app"
  );
  const symlinkBlocked = inspectMacAppQuarantine("/usr/local/bin/agy", {
    platform: "darwin",
    realpathSyncFn: mockRealpath,
    execFileSyncFn: (_cmd, args) => {
      if (args[2] === "/Applications/Antigravity.app") return "0083;65f00000;Chrome;UUID\n";
      throw new Error("missing");
    },
  });
  assert.equal(symlinkBlocked.quarantined, true);
  assert.equal(symlinkBlocked.appBundlePath, "/Applications/Antigravity.app");

  const symlinkApproved = inspectMacAppQuarantine("/usr/local/bin/agy", {
    platform: "darwin",
    realpathSyncFn: mockRealpath,
    execFileSyncFn: (_cmd, args) => {
      if (args[2] === "/Applications/Antigravity.app") return "03c1;65f00000;Chrome;UUID\n";
      throw new Error("missing");
    },
  });
  assert.equal(symlinkApproved.quarantined, false);
  assert.equal(symlinkApproved.appBundlePath, "/Applications/Antigravity.app");

  // CuaDriverClient refuses to spawn quarantined CuaDriver.app and surfaces structured xattr remediation
  let cuaSpawned = 0;
  const quarantinedCuaClient = new CuaDriverClient({
    resolveBinary: () => "/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
    checkQuarantine: (bin) =>
      inspectMacAppQuarantine(bin, {
        platform: "darwin",
        execFileSyncFn: () => "0081;65f00000;Safari;UUID\n",
      }),
    spawnFn: () => {
      cuaSpawned += 1;
      throw new Error("unexpected spawn");
    },
  });
  await assert.rejects(
    () => quarantinedCuaClient.ensureStarted(),
    (e) =>
      e.issue === "quarantined" &&
      e.engine === "cua-driver" &&
      /xattr -r -d com\.apple\.quarantine \/Applications\/CuaDriver\.app/.test(e.nextStep || "")
  );
  assert.equal(cuaSpawned, 0);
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
    status: "working",
    statusMessage: "ok",
    remoteStopSupported: false,
    transport: "cua_ui",
    foregroundVisible: true,
    initialOutput: "ok",
    needsResultVerification: true,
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

test("antigravity background tasks keep turn working until completion while excluding daemons", async (t) => {
  const home = await makeTempDir(t);
  const brainDir = path.join(home, ".gemini", "antigravity", "brain");
  const convId = "81327c65-2690-4403-9251-a2b9288f7c93";
  const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  const now = Date.now();

  const writeLines = async (objs) => {
    await writeFile(transcriptPath, objs.map((o) => JSON.stringify(o)).join("\n") + "\n", "utf8");
  };

  // 1. Backgrounded non-daemon command + interim PLANNER_RESPONSE -> must stay working
  const stage1 = [
    { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Check proxy rules" },
    {
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        { name: "update_focus", args: { focus: '"Checking"' } },
        { name: "run_command", args: { CommandLine: '"ssh host check"', WaitMsBeforeAsync: "10000" } },
      ],
    },
    { step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", content: "OK" },
    {
      step_index: 4,
      source: "MODEL",
      type: "GENERIC",
      status: "RUNNING",
      content: `Created At: 2026-12-18T09:12:34+08:00\nTool is running as a background task with task id: ${convId}/task-4\nTask Description: ssh host check`,
    },
    {
      step_index: 5,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Checking remote config, will summarize shortly.",
    },
  ];
  await writeLines(stage1);
  const tail1 = readTranscriptTail(convId, 16, brainDir);
  assert.equal(tail1.activeBackgroundTasks.length, 1);
  assert.equal(tail1.activeBackgroundTasks[0].taskId, `${convId}/task-4`);
  const inf1 = inferAntigravityState(tail1.entries, now - 3000, now, {
    activeBackgroundTasks: tail1.activeBackgroundTasks,
  });
  assert.equal(inf1.status, "working");
  assert.equal(inf1.hasActiveBackgroundTasks, true);
  assert.match(inf1.summary, /Checking remote config/);

  // UI session parser must also keep running while waiting on background task
  const ui1 = parseAntigravityEntries(
    { headLines: stage1.map((o) => JSON.stringify(o)), tailLines: stage1.map((o) => JSON.stringify(o)) },
    { id: convId, logFile: transcriptPath, mtimeMs: now - 3000 }
  );
  assert.equal(ui1.status, "running");
  assert.equal(ui1._hasActiveBgTask, true);

  // 2. NotificationTimeoutSeconds heartbeat ("still running") must NOT clear active task
  const stage2 = [
    ...stage1,
    {
      step_index: 6,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T01:13:00Z sender=${convId}/task-4 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 60s: ssh host check\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 7,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Still running, waiting a bit longer.",
    },
  ];
  await writeLines(stage2);
  const tail2 = readTranscriptTail(convId, 16, brainDir);
  assert.equal(tail2.activeBackgroundTasks.length, 1);
  const inf2 = inferAntigravityState(tail2.entries, now - 2000, now, {
    activeBackgroundTasks: tail2.activeBackgroundTasks,
  });
  assert.equal(inf2.status, "working");

  // 3. Extra 18 lines of other work after launching background task (beyond maxLines=16) must still track task-4
  const filler = [];
  for (let i = 0; i < 10; i += 1) {
    filler.push({
      step_index: 8 + i * 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "read_file", args: { Path: `"/tmp/f${i}.txt"` } }],
    });
    filler.push({
      step_index: 9 + i * 2,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: "file content",
    });
  }
  const stage3 = [
    ...stage2,
    ...filler,
    {
      step_index: 40,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Waiting for background task to finish.",
    },
  ];
  await writeLines(stage3);
  const tail3 = readTranscriptTail(convId, 16, brainDir);
  assert.equal(tail3.activeBackgroundTasks.length, 1);
  assert.equal(tail3.activeBackgroundTasks[0].taskId, `${convId}/task-4`);
  const inf3 = inferAntigravityState(tail3.entries, now - 1000, now, {
    activeBackgroundTasks: tail3.activeBackgroundTasks,
  });
  assert.equal(inf3.status, "working");

  // 4. Completion SYSTEM_MESSAGE + final PLANNER_RESPONSE -> now completed with final summary
  const stage4 = [
    ...stage3,
    {
      step_index: 41,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T01:14:00Z sender=${convId}/task-4 priority=MESSAGE_PRIORITY_HIGH content=Task id "${convId}/task-4" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 42,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Root cause fixed in subscription rules.",
    },
  ];
  await writeLines(stage4);
  const tail4 = readTranscriptTail(convId, 16, brainDir);
  assert.equal(tail4.activeBackgroundTasks.length, 0);
  const inf4 = inferAntigravityState(tail4.entries, now - 500, now, {
    activeBackgroundTasks: tail4.activeBackgroundTasks,
  });
  assert.equal(inf4.status, "completed");
  assert.equal(inf4.summary, "Root cause fixed in subscription rules.");

  const ui4 = parseAntigravityEntries(
    { headLines: stage4.slice(0, 8).map((o) => JSON.stringify(o)), tailLines: stage4.map((o) => JSON.stringify(o)) },
    { id: convId, logFile: transcriptPath, mtimeMs: now - 500 }
  );
  assert.equal(ui4.status, "ready");
  assert.equal(Boolean(ui4._hasActiveBgTask), false);

  // 5. Daemon run_command (IsDaemon=true) must NOT block completion, while sibling non-daemon task DOES
  const stageDaemon = [
    { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Start dev server" },
    {
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        { name: "run_command", args: { CommandLine: '"node server.mjs"', IsDaemon: "true", WaitMsBeforeAsync: "500" } },
      ],
    },
    {
      step_index: 3,
      source: "MODEL",
      type: "GENERIC",
      status: "RUNNING",
      content: `Tool is running as a background task with task id: ${convId}/task-3\nTask Description: node server.mjs`,
    },
    {
      step_index: 4,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Dev server started on port 5188.",
    },
  ];
  await writeLines(stageDaemon);
  const tailDaemon = readTranscriptTail(convId, 16, brainDir);
  assert.equal(tailDaemon.activeBackgroundTasks.length, 0);
  const infDaemon = inferAntigravityState(tailDaemon.entries, now - 500, now, {
    activeBackgroundTasks: tailDaemon.activeBackgroundTasks,
  });
  assert.equal(infDaemon.status, "completed");
  assert.equal(infDaemon.summary, "Dev server started on port 5188.");

  // 6. One-shot schedule timer keeps working, manage_task kill clears it
  const stageTimer = [
    { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Wait for CI" },
    {
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "schedule", args: { DurationSeconds: "120", Prompt: '"Check CI"' } }],
    },
    {
      step_index: 3,
      source: "MODEL",
      type: "GENERIC",
      status: "RUNNING",
      content: `Tool is running as a background task with task id: ${convId}/task-30\nTask Description: Timer: 2m`,
    },
    {
      step_index: 4,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Scheduled 2m check.",
    },
  ];
  await writeLines(stageTimer);
  const tailTimer = readTranscriptTail(convId, 16, brainDir);
  assert.equal(tailTimer.activeBackgroundTasks.length, 1);
  assert.equal(
    inferAntigravityState(tailTimer.entries, now - 500, now, {
      activeBackgroundTasks: tailTimer.activeBackgroundTasks,
    }).status,
    "working"
  );

  // Kill task-30 via manage_task -> completes cleanly
  const stageKilled = [
    ...stageTimer,
    {
      step_index: 5,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "manage_task", args: { Action: '"kill"', TaskId: `"${convId}/task-30"` } }],
    },
    {
      step_index: 6,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: `Task "${convId}/task-30" cancelled.`,
    },
    {
      step_index: 7,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Cancelled timer and finished.",
    },
  ];
  await writeLines(stageKilled);
  const tailKilled = readTranscriptTail(convId, 16, brainDir);
  assert.equal(tailKilled.activeBackgroundTasks.length, 0);
  assert.equal(
    inferAntigravityState(tailKilled.entries, now - 500, now, {
      activeBackgroundTasks: tailKilled.activeBackgroundTasks,
    }).status,
    "completed"
  );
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

test("shouldInjectElectronRunAsNode and resolveElectronNodeExecPath handle macOS LSUIElement Helper and Windows", () => {
  assert.equal(shouldInjectElectronRunAsNode("/Applications/LocalMCP.app/Contents/MacOS/LocalMCP", {}), true);
  assert.equal(
    shouldInjectElectronRunAsNode(
      "/Applications/LocalMCP.app/Contents/Frameworks/LocalMCP Helper.app/Contents/MacOS/LocalMCP Helper",
      {}
    ),
    true
  );
  assert.equal(shouldInjectElectronRunAsNode("C:\\Users\\demo\\AppData\\Local\\Programs\\LocalMCP\\LocalMCP.exe", {}), true);
  assert.equal(shouldInjectElectronRunAsNode("/usr/local/bin/node", { electron: "45.6.0" }), true);
  assert.equal(shouldInjectElectronRunAsNode("/opt/homebrew/bin/node", { node: "26.3.0" }), false);

  const helperBin = "/Applications/LocalMCP.app/Contents/Frameworks/LocalMCP Helper.app/Contents/MacOS/LocalMCP Helper";
  assert.equal(
    resolveElectronNodeExecPath("/Applications/LocalMCP.app/Contents/MacOS/LocalMCP", {
      platform: "darwin",
      existsSyncFn: (p) => p === helperBin,
    }),
    helperBin
  );
  assert.equal(
    resolveElectronNodeExecPath(helperBin, {
      platform: "darwin",
      existsSyncFn: () => true,
    }),
    helperBin
  );
  assert.equal(
    resolveElectronNodeExecPath("C:\\LocalMCP\\LocalMCP.exe", {
      platform: "win32",
      existsSyncFn: () => true,
    }),
    "C:\\LocalMCP\\LocalMCP.exe"
  );
});

test("ZCode app-server overlay bridging, SQLite session lookup, tasks-index sync, and hub E2E dispatch/resume", async (t) => {
  const { existsSync, readFileSync, realpathSync, statSync } = await import("node:fs");
  const root = realpathSync(await makeTempDir(t));
  const home = path.join(root, "home");
  const projDir = path.join(root, "workspace-project");
  const draftDir = path.join(home, ".zcode", "workspace", "draft-b481554e-dd81-4993-b5e5-f314314ce60b");
  await mkdir(projDir, { recursive: true });
  await mkdir(draftDir, { recursive: true });

  // 1. Setup ZCode v2 config + provider_config + two cached builtin revisions
  const v2Dir = path.join(home, ".zcode", "v2");
  const rev10Dir = path.join(v2Dir, "runtime", "provider", "rev10");
  const rev52Dir = path.join(v2Dir, "runtime", "provider", "rev52");
  await mkdir(rev10Dir, { recursive: true });
  await mkdir(rev52Dir, { recursive: true });

  const builtinRev10 = path.join(rev10Dir, "zcode-builtin.json");
  const builtinRev52 = path.join(rev52Dir, "zcode-builtin.json");
  await writeFile(
    builtinRev10,
    JSON.stringify({
      revision: 10,
      config: { providerConfigRules: { templateRules: [{ templateId: "bigmodel-api", config: { builtinModelIds: ["GLM-5.2"] } }] } },
    })
  );
  await writeFile(
    builtinRev52,
    JSON.stringify({
      revision: 52,
      config: {
        providerConfigRules: {
          templateRules: [
            { templateId: "bigmodel-api", config: { builtinModelIds: ["GLM-5.4", "GLM-5.3", "GLM-5.3-Flash"] } },
          ],
        },
        modelConfigRules: {
          modelRules: [
            { modelMatch: ".*", config: { optionSpecs: { reasoningLevel: { values: ["disabled", "enabled"] } } } },
            { modelMatch: "(?:.*/)?glm[^/]*", config: { optionSpecs: { reasoningLevel: { values: ["low", "high", "max"] } } } },
          ],
        },
      },
    })
  );

  const originalProviderCfg = {
    schemaVersion: 1,
    config: {
      providerOrder: ["opencode-go-responses"],
      providerConfigRules: {
        providerRules: [
          { providerId: "opencode-go-responses", templateId: "opencode-go-responses", config: { access: { type: "api-key", apiKey: "oc_sk_exhausted" } } },
          { providerId: "account:bigmodel-individual-coding-plan" },
        ],
      },
      modelConfigRules: {},
    },
  };
  const providerCfgPath = path.join(v2Dir, "provider_config.json");
  await writeFile(providerCfgPath, JSON.stringify(originalProviderCfg, null, 2));
  await writeFile(
    path.join(v2Dir, "config.json"),
    JSON.stringify({
      provider: {
        "builtin:bigmodel-coding-plan": {
          enabled: true,
          options: {
            baseURL: "https://open.bigmodel.cn/api/anthropic",
            apiKey: "test-coding-plan-plaintext-key-1234567890abcdef",
          },
        },
      },
    })
  );

  // Verify native account-provider mode avoids writing API keys to disk and uses real account:* providerId
  const nativePrepared = prepareZCodeCliRuntime({
    bin: path.join(root, "zcode-app-server.cjs"),
    home,
    baseEnv: {},
    sessionModel: "account:bigmodel-individual-coding-plan/GLM-5.3-Flash",
    preferNativeAccountAuth: true,
  });
  assert.equal(nativePrepared.hasCustomEnv, true);
  assert.equal(nativePrepared.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, builtinRev52);
  assert.equal(nativePrepared.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, providerCfgPath);
  assert.deepEqual(nativePrepared.modelSelection, {
    providerId: "account:bigmodel-individual-coding-plan",
    modelId: "GLM-5.3-Flash",
    options: { reasoningLevel: "low" },
  });
  assert.equal(nativePrepared.desktopModel, "account:bigmodel-individual-coding-plan/GLM-5.3-Flash");
  assert.equal(nativePrepared.accountAuth?.providerId, "account:bigmodel-individual-coding-plan");
  assert.equal(nativePrepared.accountAuth?.apiKey, "test-coding-plan-plaintext-key-1234567890abcdef");
  assert.match(nativePrepared.accountAuth?.updateParams?.basedOnZCodeBuiltinRevision || "", /^zcode-builtin:52:[a-f0-9]{64}$/);
  nativePrepared.cleanup();

  // Verify legacy CLI overlay mode still builds 0o600 temp overlay without touching original provider_config.json
  const prepared = prepareZCodeCliRuntime({
    bin: path.join(root, "zcode-app-server.cjs"),
    home,
    baseEnv: {},
    sessionModel: "account:bigmodel-individual-coding-plan/GLM-5.3-Flash",
    preferNativeAccountAuth: false,
  });
  assert.equal(prepared.hasCustomEnv, true);
  assert.equal(prepared.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, builtinRev52);
  assert.notEqual(prepared.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, providerCfgPath);
  assert.deepEqual(prepared.modelSelection, {
    providerId: "localmcp-coding-plan-cli",
    modelId: "GLM-5.3-Flash",
    options: { reasoningLevel: "low" },
  });
  assert.equal(prepared.desktopModel, "account:bigmodel-individual-coding-plan/GLM-5.3-Flash");
  if (process.platform !== "win32") {
    assert.equal(statSync(prepared.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE).mode & 0o777, 0o600);
  }
  const overlayDoc = JSON.parse(readFileSync(prepared.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, "utf8"));
  assert.equal(overlayDoc.config.providerOrder[0], "localmcp-coding-plan-cli");
  assert.deepEqual(overlayDoc.config.defaultModelSelection, {
    providerId: "localmcp-coding-plan-cli",
    modelId: "GLM-5.3-Flash",
    options: { reasoningLevel: "low" },
  });
  assert.equal(readFileSync(providerCfgPath, "utf8"), JSON.stringify(originalProviderCfg, null, 2));
  prepared.cleanup();
  assert.equal(existsSync(prepared.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE), false);

  // Verify buildZCodeOverlayConfig supports explicit reasoningLevel + effort matching
  const zaiBuilt = buildZCodeOverlayConfig({
    rawModel: "GLM-5.4",
    preferredEffort: "high",
    home,
    personalDoc: originalProviderCfg,
    builtinDoc: JSON.parse(readFileSync(builtinRev52, "utf8")),
  });
  assert.deepEqual(zaiBuilt.modelSelection, {
    providerId: "localmcp-coding-plan-cli",
    modelId: "GLM-5.4",
    options: { reasoningLevel: "high" },
  });

  // 2. Populate SQLite db.sqlite & tasks-index.sqlite (when node:sqlite is available)
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {}
  const existingSid = "session_d55e19e4dbc817154136863141565e04";
  if (DatabaseSync) {
    const cliDbDir = path.join(home, ".zcode", "cli", "db");
    await mkdir(cliDbDir, { recursive: true });
    const cliDb = new DatabaseSync(path.join(cliDbDir, "db.sqlite"));
    cliDb.exec(`
      CREATE TABLE session (id text primary key, project_id text not null, workspace_id text, parent_id text, slug text not null, directory text not null, path text, title text not null, version text not null, time_created integer not null, time_updated integer not null, time_archived integer, time_deleted integer, last_outcome text);
      CREATE TABLE message (id text primary key, session_id text not null, sequence integer not null, data text not null);
      CREATE TABLE part (id text primary key, message_id text not null, session_id text not null, sequence integer not null, data text not null);
    `);
    cliDb
      .prepare("INSERT INTO session (id, project_id, slug, directory, path, title, version, time_created, time_updated, last_outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(existingSid, "proj_draft", existingSid, draftDir, draftDir, "hi", "0.17.0", 1700000000000, 1700000001000, "completed");
    cliDb
      .prepare("INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)")
      .run(
        "m_timeline",
        existingSid,
        0,
        JSON.stringify({ role: "assistant", providerId: "localmcp-coding-plan-cli", modelId: "GLM-5.4", semantics: { origin: "system", kind: "timeline_event" } })
      );
    cliDb
      .prepare("INSERT INTO part (id, message_id, session_id, sequence, data) VALUES (?, ?, ?, ?, ?)")
      .run("p_timeline", "m_timeline", existingSid, 0, JSON.stringify({ type: "timeline", timelineType: "model_change" }));
    cliDb
      .prepare("INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)")
      .run(
        "m_hidden",
        existingSid,
        1,
        JSON.stringify({ role: "user", metadata: { source: "agent_listing_delta", visibility: "model-only" }, semantics: { origin: "agent_runtime", kind: "system_reminder", uiVisibility: "hidden" } })
      );
    cliDb
      .prepare("INSERT INTO part (id, message_id, session_id, sequence, data) VALUES (?, ?, ?, ?, ?)")
      .run("p_hidden", "m_hidden", existingSid, 0, JSON.stringify({ type: "text", text: "Available agent types for the Agent tool: hidden" }));
    cliDb
      .prepare("INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)")
      .run(
        "m_real",
        existingSid,
        2,
        JSON.stringify({ role: "assistant", providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.3-Flash", time: { created: 1700000001000 } })
      );
    cliDb
      .prepare("INSERT INTO part (id, message_id, session_id, sequence, data) VALUES (?, ?, ?, ?, ?)")
      .run("p_real", "m_real", existingSid, 0, JSON.stringify({ type: "text", text: "Hello from ZCode 0.17" }));
    cliDb.close();

    const scannedDetails = scanZCodeSessions(home, `zcode:${existingSid}`, { inboxRoot: "" });
    assert.equal(scannedDetails[0]?.preview, "Hello from ZCode 0.17");
    assert.equal(scannedDetails[0]?.usage?.model, "GLM-5.3-Flash");
    assert.ok(!JSON.stringify(scannedDetails[0]?.timeline || []).includes("Available agent types"));

    const tasksDb = new DatabaseSync(path.join(v2Dir, "tasks-index.sqlite"));
    tasksDb.exec(`
      CREATE TABLE project_roots (project_id TEXT NOT NULL, root_path TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, is_primary INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project_id, root_path));
      CREATE TABLE tasks (workspace_key TEXT NOT NULL, workspace_path TEXT NOT NULL, task_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', task_status TEXT, provider TEXT, mode TEXT NOT NULL DEFAULT 'build', model TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_unread_at INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, title_overridden INTEGER NOT NULL DEFAULT 0, meta_json TEXT NOT NULL DEFAULT '{}', searchable_text TEXT NOT NULL DEFAULT '', host_id TEXT, root_path TEXT, project_id TEXT, cli_title TEXT, handoff_pending INTEGER NOT NULL DEFAULT 0, cli_title_source TEXT, cli_created_at INTEGER, cli_updated_at INTEGER, cli_last_outcome TEXT, cli_deleted INTEGER, PRIMARY KEY (workspace_key, task_id));
    `);
    tasksDb.prepare("INSERT INTO project_roots (project_id, root_path) VALUES (?, ?)").run("proj-uuid-1", projDir);
    tasksDb
      .prepare(
        "INSERT INTO tasks (workspace_key, workspace_path, task_id, title, task_status, provider, mode, model, created_at, updated_at, meta_json, searchable_text, host_id, root_path, cli_title, cli_title_source, cli_created_at, cli_updated_at, cli_last_outcome, cli_deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        draftDir,
        draftDir,
        existingSid,
        "hi",
        "completed",
        "glm",
        "yolo",
        "account:bigmodel-individual-coding-plan/GLM-5.3-Flash",
        1700000000000,
        1700000001000,
        JSON.stringify({ taskId: existingSid, model: "account:bigmodel-individual-coding-plan/GLM-5.3-Flash", status: "completed" }),
        "hi",
        "local",
        draftDir,
        "hi",
        "generated",
        1700000000000,
        1700000001000,
        "completed",
        0
      );
    tasksDb.close();

    const meta = lookupZCodeSessionMeta(home, existingSid);
    assert.equal(meta?.workspacePath, draftDir);
    assert.equal(meta?.model, "account:bigmodel-individual-coding-plan/GLM-5.3-Flash");
    assert.equal(meta?.mode, "yolo");
  }

  // 3. Create mock ZCode app-server script (NDJSON RPC matching real zcode.cjs 0.17.0)
  const rpcLogPath = path.join(root, "app-server-rpc.jsonl");
  const mockAppServerPath = path.join(root, "zcode-app-server.cjs");
  await writeFile(
    mockAppServerPath,
    [
      "const fs = require('node:fs');",
      "const args = process.argv.slice(2);",
      `const logFile = ${JSON.stringify(rpcLogPath)};`,
      "if (args[0] !== 'app-server' || !args.includes('--stdio')) { process.exit(2); }",
      "let buf = '';",
      "let waitingPrefId = null;",
      "let pendingCreateOrResume = null;",
      "let waitingAuthId = null;",
      "let pendingSend = null;",
      "const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  buf += chunk;",
      "  const lines = buf.split(/\\r?\\n/);",
      "  buf = lines.pop() ?? '';",
      "  for (const line of lines) {",
      "    if (!line.trim()) continue;",
      "    const msg = JSON.parse(line);",
      "    fs.appendFileSync(logFile, JSON.stringify({ msg, hasBuiltin: Boolean(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE), hasPersonal: Boolean(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE) }) + '\\n');",
      "    if (waitingPrefId && msg.id === waitingPrefId && msg.result) {",
      "      const req = pendingCreateOrResume;",
      "      waitingPrefId = null; pendingCreateOrResume = null;",
      "      if (req.method === 'session/create') {",
      "        write({ id: req.id, result: { session: { sessionId: req.params.sessionId || 'session_0123456789abcdef0123456789abcdef', workspace: req.params.workspace, model: req.params.model }, messages: [] } });",
      "      } else {",
      "        write({ id: req.id, result: { session: { sessionId: req.params.sessionId, workspace: req.params.workspace, model: { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'low' } } }, messages: [] } });",
      "      }",
      "      continue;",
      "    }",
      "    if (waitingAuthId && msg.id === waitingAuthId && msg.result) {",
      "      const req = pendingSend;",
      "      waitingAuthId = null; pendingSend = null;",
      "      const okKey = Boolean(msg.result.headersApplied && msg.result.requestAuth?.apiKey);",
      "      const reply = (okKey ? 'ZCode reply [' : 'ERR [') + (req.params.modelSelection?.providerId || 'none') + '/' + (req.params.modelSelection?.modelId || 'none') + ']: ' + req.params.content.split('\\n').pop();",
      "      write({ method: 'session/event', params: { type: 'part.delta', payload: { messageId: 'm1', partId: 'p1', field: 'text', delta: reply } } });",
      "      write({ method: 'session/event', params: { type: 'turn.completed', payload: { response: reply, tokenCount: 12, toolCallCount: 0, duration: 50 } } });",
      "      write({ method: 'state.updated', params: { type: 'state.updated', scope: 'session', sessionId: req.params.sessionId, revision: 3, reason: 'prompt_completed', patch: { status: 'idle' } } });",
      "      continue;",
      "    }",
      "    if (msg.method === 'provider/updateAccountConfig') {",
      "      write({ id: msg.id, result: { receivedRevision: msg.params.revision, providerCount: Object.keys(msg.params.providers || {}).length, status: 'received' } });",
      "    } else if (msg.method === 'session/create' || msg.method === 'session/resume') {",
      "      waitingPrefId = 'srv-pref-' + msg.id;",
      "      pendingCreateOrResume = msg;",
      "      write({ id: waitingPrefId, method: 'session/requestRuntimePreferences', params: { sessionId: msg.params.sessionId || 'new', scope: 'runtime-materialization' } });",
      "    } else if (msg.method === 'session/setModel') {",
      "      write({ id: msg.id, result: { ok: true } });",
      "    } else if (msg.method === 'session/subscribe') {",
      "      write({ id: msg.id, result: { sessionId: msg.params.sessionId, eventSeq: 0, events: [] } });",
      "    } else if (msg.method === 'session/send') {",
      "      write({ id: msg.id, result: { accepted: true, sessionId: msg.params.sessionId, stateRevision: 2 } });",
      "      waitingAuthId = 'srv-auth-' + msg.id;",
      "      pendingSend = msg;",
      "      write({ id: waitingAuthId, method: 'interaction/requestProviderRuntimeHeaders', params: { requestId: 'r1', sessionId: msg.params.sessionId, workspace: { workspaceKey: '/', workspacePath: '/' }, modelSelection: msg.params.modelSelection, providerId: msg.params.modelSelection?.providerId, reason: 'model_request' } });",
      "    } else if (msg.method === 'session/close') {",
      "      write({ id: msg.id, result: { closed: true } });",
      "    }",
      "  }",
      "});",
      "process.stdin.on('end', () => process.exit(0));",
    ].join("\n")
  );
  assert.equal(supportsZCodeAppServer(mockAppServerPath), true);

  const mockCua = {
    async callTool(name) {
      if (name === "list_windows") {
        return { structuredContent: { windows: [{ window_id: 1, pid: 9999, app_name: "ZCode", title: "ZCode", is_on_screen: true }] } };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const zcode = createZCodeAdapter({
    findBin: () => mockAppServerPath,
    homeDir: home,
    env: {},
    cuaClient: mockCua,
  });
  const hub = createAgentHub({
    baseDir: path.join(root, "hub"),
    defaultCwd: projDir,
    homeDir: home,
    providers: new Map([["zcode", zcode]]),
  });

  // 4. Verify listAgents reports zcode_cli (not cua_ui) even when ZCode Desktop window is open
  if (DatabaseSync) {
    const listed = await hub.listAgents({ engine: "zcode" });
    const entry = listed.discoveredSessions.find((s) => s.sessionId === existingSid);
    assert.ok(entry, "existing SQLite session should be discovered");
    assert.equal(entry.transport, "zcode_cli");
  }

  // 5. New session dispatch via app-server --stdio inherits recent Desktop model (GLM-5.3-Flash) with native account provider
  const created = await hub.dispatchTask({ engine: "zcode", prompt: "hi new", cwd: projDir, wait_seconds: 5 });
  assert.equal(created.transport, "zcode_cli");
  assert.equal(created.task.status, "completed");
  assert.match(created.task.sessionId, /^session_[0-9a-f]{32}$/);
  assert.equal(
    created.task.result.summary,
    `ZCode reply [account:bigmodel-individual-coding-plan/${DatabaseSync ? "GLM-5.3-Flash" : "GLM-5.4"}]: hi new`
  );

  // 6. Existing draft session dispatch WITHOUT cwd auto-resolves draftDir + native account:bigmodel-individual-coding-plan
  if (DatabaseSync) {
    const resumed = await hub.dispatchTask({ target: `zcode:${existingSid}`, prompt: "hi draft", wait_seconds: 5 });
    assert.equal(resumed.transport, "zcode_cli");
    assert.equal(resumed.cwd, draftDir);
    assert.equal(resumed.task.status, "completed");
    assert.equal(resumed.task.sessionId, existingSid);
    assert.equal(resumed.task.result.summary, "ZCode reply [account:bigmodel-individual-coding-plan/GLM-5.3-Flash]: hi draft");

    const logRows = readFileSync(rpcLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const acctCall = logRows.find((r) => r.msg.method === "provider/updateAccountConfig");
    assert.ok(acctCall, "provider/updateAccountConfig should be sent before session/create or session/resume");
    assert.equal(acctCall.msg.params.states["account:bigmodel-individual-coding-plan"].current, true);
    const resumeCall = logRows.find((r) => r.msg.method === "session/resume");
    assert.equal(resumeCall.msg.params.workspace.workspacePath, draftDir);
    assert.equal(resumeCall.hasBuiltin, true);
    assert.equal(resumeCall.hasPersonal, true);
    // Restored model already matched native account selection -> no redundant session/setModel
    const setModelCall = logRows.find((r) => r.msg.method === "session/setModel");
    assert.equal(setModelCall, undefined);

    // Verify tasks-index.sqlite has the new session bound to proj-uuid-1 AND native account model on both
    const verifyDb = new DatabaseSync(path.join(v2Dir, "tasks-index.sqlite"), { readOnly: true });
    const newRow = verifyDb.prepare("SELECT task_id, project_id, model, task_status FROM tasks WHERE task_id = ?").get(created.task.sessionId);
    assert.equal(newRow.project_id, "proj-uuid-1");
    assert.equal(newRow.model, "account:bigmodel-individual-coding-plan/GLM-5.3-Flash");
    assert.equal(newRow.task_status, "completed");
    const oldRow = verifyDb.prepare("SELECT model, task_status, searchable_text FROM tasks WHERE task_id = ?").get(existingSid);
    assert.equal(oldRow.model, "account:bigmodel-individual-coding-plan/GLM-5.3-Flash");
    assert.equal(oldRow.task_status, "completed");
    assert.match(oldRow.searchable_text, /hi draft/);
    verifyDb.close();
  }
});

test("spawnAsyncCli and zcode app-server stream redacted logs to ~/.local-mcp/logs/tasks/<taskId>.log in real time and readTaskLogTail captures exit/cancel tails", async (t) => {
  const { readTaskLogTail, resolveTaskLogPath } = await import("../../src/agents/task-log.js");
  const { AgentStore } = await import("../../src/agents/store.js");
  const { existsSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");

  const tempRoot = await makeTempDir(t);
  const homeDir = path.join(tempRoot, "home");
  const store = new AgentStore(path.join(tempRoot, "hub"), { homeDir });
  const task = store.createTask({
    engine: "codex",
    prompt: "stream test",
    cwd: tempRoot,
    status: "working",
  });
  const expectedLogPath = path.join(homeDir, ".local-mcp", "logs", "tasks", `${task.taskId}.log`);
  assert.equal(resolveTaskLogPath({ taskId: task.taskId, store }), expectedLogPath);

  const markerFile = path.join(tempRoot, "started.flag");
  const scriptPath = path.join(tempRoot, "stream-worker.cjs");
  writeFileSync(
    scriptPath,
    [
      "const fs = require('node:fs');",
      `const marker = ${JSON.stringify(markerFile)};`,
      "console.log(JSON.stringify({ thread_id: 'thr_log_1', message: 'working chunk' }));",
      "console.error('stderr token=Bearer topsecret12345 sk-abc1234567890123456');",
      "fs.writeFileSync(marker, '1');",
      "setTimeout(() => { console.log('final out line'); process.exit(42); }, 150);",
    ].join("\n"),
    "utf8"
  );

  let exitPromiseResolve;
  const exitPromise = new Promise((r) => {
    exitPromiseResolve = r;
  });

  const child = spawnAsyncCli({
    bin: process.execPath,
    args: [scriptPath, "--api-key=secret-cli-val"],
    cwd: tempRoot,
    taskId: task.taskId,
    store,
    onDone: (code) => exitPromiseResolve(code),
  });
  assert.ok(child.pid > 0);

  // Wait until child wrote live output & marker WHILE STILL RUNNING -> verify log already streamed to disk!
  for (let i = 0; i < 60; i += 1) {
    if (existsSync(markerFile) && existsSync(expectedLogPath)) {
      const midText = readFileSync(expectedLogPath, "utf8");
      if (midText.includes("working chunk") && midText.includes("[stderr]")) break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }

  const storedDuringRun = store.getTask(task.taskId);
  assert.equal(storedDuringRun.logPath, expectedLogPath);
  const liveDiskContent = readFileSync(expectedLogPath, "utf8");
  assert.match(liveDiskContent, /\[start\]/);
  assert.match(liveDiskContent, /\[cmd\]/);
  assert.match(liveDiskContent, /--api-key=\[REDACTED\]/);
  assert.match(liveDiskContent, /\[stdout\].*working chunk/);
  assert.match(liveDiskContent, /\[stderr\] stderr token=/);
  assert.ok(!liveDiskContent.includes("topsecret12345"));
  assert.ok(!liveDiskContent.includes("sk-abc1234567890123456"));
  assert.ok(!liveDiskContent.includes("secret-cli-val"));

  const exitCode = await exitPromise;
  assert.equal(exitCode, 42);
  const finalTask = store.getTask(task.taskId);
  assert.equal(finalTask.status, "failed");
  assert.equal(finalTask.logPath, expectedLogPath);
  const finalDiskContent = readFileSync(expectedLogPath, "utf8");
  assert.match(finalDiskContent, /\[exit\] code=42/);

  const tail = readTaskLogTail(expectedLogPath, { maxLines: 4 });
  assert.match(tail, /final out line/);
  assert.match(tail, /\[exit\] code=42/);

  t.after(() => {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  });
});

test("strict Codex resume forwards approval policy and rejects an unconfirmed resume", async (t) => {
  const { spawn } = await import("node:child_process");
  const { readFileSync } = await import("node:fs");
  const dir = await makeTempDir(t);
  const codexHome = path.join(dir, ".codex");
  await mkdir(codexHome, { recursive: true });
  await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-test" }));
  const script = path.join(dir, "strict-server.mjs");
  const trace = path.join(dir, "trace.json");
  await writeFile(script, [
    'import { writeFileSync } from "node:fs";',
    'import readline from "node:readline";',
    `const trace = ${JSON.stringify(trace)};`,
    "const records = [];",
    "readline.createInterface({ input: process.stdin }).on('line', (line) => {",
    "  const msg = JSON.parse(line); if (!msg.method) return; records.push(msg); writeFileSync(trace, JSON.stringify(records));",
    "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'mock' } }) + '\\n');",
    "  else if (msg.method === 'thread/resume') process.stdout.write(JSON.stringify(process.env.REJECT_RESUME === '1' ? { id: msg.id, error: { code: -32602, message: 'rejected policy' } } : { id: msg.id, result: {} }) + '\\n');",
    "  else if (msg.method === 'turn/start') { process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn1' } } }) + '\\n'); setTimeout(() => process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: 'turn1', status: 'completed' } } }) + '\\n'), 20); }",
    "});",
  ].join("\n"));
  const makeProvider = (rejectResume) => createCodexAdapter({
    findBin: () => script, homeDir: dir, appServer: true,
    env: { CODEX_HOME: codexHome, OPENAI_API_KEY: "sk-test", REJECT_RESUME: rejectResume ? "1" : "0" },
    spawnAppServer: ({ cwd, env }) => spawn(process.execPath, [script], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });
  const provider = makeProvider(false);
  try {
    const result = await provider.pushMessage({ targetId: "session1", message: "test", cwd: dir, mode: "untrusted", strictNativePermission: true });
    assert.equal(result.transport, "codex_app_server");
    const requests = JSON.parse(readFileSync(trace, "utf8"));
    assert.equal(requests.find((item) => item.method === "thread/resume").params.approvalPolicy, "untrusted");
    assert.equal(requests.find((item) => item.method === "turn/start").params.approvalPolicy, "untrusted");
    await assert.rejects(provider.pushMessage({ targetId: "session1", message: "test", cwd: dir, mode: "bad-mode", strictNativePermission: true }));
  } finally { await provider.close(); }
  const rejecting = makeProvider(true);
  try {
    await assert.rejects(rejecting.pushMessage({ targetId: "session1", message: "test", cwd: dir, mode: "never", strictNativePermission: true }), /rejected policy/);
    assert.equal(JSON.parse(readFileSync(trace, "utf8")).some((item) => item.method === "turn/start"), false);
  } finally { await rejecting.close(); }
});

test("Codex RPC-only dispatch refuses unavailable credentials before any desktop fallback", async (t) => {
  const dir = await makeTempDir(t);
  const provider = createCodexAdapter({ findBin: () => "", homeDir: dir, env: {} });
  try {
    await assert.rejects(provider.dispatch({ prompt: "test", profile: "rpc", headless: true, mode: "untrusted", sandbox: "read-only" }), /native RPC is required/);
  } finally { await provider.close(); }
});

test("Codex app-server persistent bidirectional RPC streams deltas, bridges approvals, steers mid-turn, and closes cleanly", async (t) => {
  const { spawn } = await import("node:child_process");
  const { readFileSync } = await import("node:fs");
  const dir = await makeTempDir(t);
  const codexHome = path.join(dir, ".codex");
  await mkdir(codexHome, { recursive: true });
  await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-test-codex-rpc" }));

  const mockAppServerJs = path.join(dir, "mock-codex-app-server.mjs");
  const decisionLogPath = path.join(dir, "decisions.json");
  await writeFile(
    mockAppServerJs,
    [
      'import { writeFileSync } from "node:fs";',
      'import readline from "node:readline";',
      `const decPath = ${JSON.stringify(decisionLogPath)};`,
      "const recorded = { methods: [], decisions: [], steered: [] };",
      'const save = () => writeFileSync(decPath, JSON.stringify(recorded), "utf8");',
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      "let activeTurn = '';",
      "rl.on('line', (line) => {",
      "  const trimmed = line.trim();",
      "  if (!trimmed) return;",
      "  const msg = JSON.parse(trimmed);",
      "  if (msg.method) {",
      "    recorded.methods.push(msg.method);",
      "    save();",
      "    if (msg.method === 'initialize') {",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex-mock/1.0' } }) + '\\n');",
      "    } else if (msg.method === 'thread/start') {",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr_rpc_01' } } }) + '\\n');",
      "    } else if (msg.method === 'turn/start') {",
      "      activeTurn = 'turn_rpc_01';",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: activeTurn } } }) + '\\n');",
      "      setTimeout(() => {",
      "        process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr_rpc_01', turnId: activeTurn, delta: 'Checking... ' } }) + '\\n');",
      "        process.stdout.write(JSON.stringify({ id: 901, method: 'item/commandExecution/requestApproval', params: { itemId: 'cmd_1', threadId: 'thr_rpc_01', turnId: activeTurn, command: 'npm test', reason: 'Verify fix' } }) + '\\n');",
      "      }, 25);",
      "    } else if (msg.method === 'turn/steer') {",
      "      recorded.steered.push(msg.params);",
      "      save();",
      "      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: activeTurn } } }) + '\\n');",
      "      process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr_rpc_01', turnId: activeTurn, delta: 'Steered & Done.' } }) + '\\n');",
      "      setTimeout(() => {",
      "        process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr_rpc_01', turn: { id: activeTurn, status: 'completed' } } }) + '\\n');",
      "      }, 20);",
      "    }",
      "  } else if (msg.id === 901) {",
      "    recorded.decisions.push(msg.result);",
      "    save();",
      "    process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr_rpc_01', turnId: activeTurn, delta: 'Approved!' } }) + '\\n');",
      "  }",
      "});",
    ].join("\n"),
    "utf8"
  );

  const codex = createCodexAdapter({
    findBin: () => mockAppServerJs,
    homeDir: dir,
    env: { CODEX_HOME: codexHome, OPENAI_API_KEY: "sk-test-codex-rpc" },
    appServer: true,
    spawnAppServer: ({ cwd, env }) =>
      spawn(process.execPath, [mockAppServerJs], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });

  assert.equal(codex.probe().transport, "codex_app_server");
  assert.equal(codex.probe().queueSupported, true);

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir: dir,
    providers: new Map([["codex", codex]]),
  });
  t.after(async () => {
    await hub.close();
  });

  const dispatched = await hub.dispatchTask({
    engine: "codex",
    prompt: "Run checks",
    cwd: dir,
    wait_seconds: 1,
  });
  assert.equal(dispatched.transport, "codex_app_server");
  assert.equal(dispatched.task.sessionId, "thr_rpc_01");

  let pausedTask = null;
  for (let i = 0; i < 60; i += 1) {
    const tView = hub.store.getTask(dispatched.task.taskId);
    if (tView?.status === "input_required") {
      pausedTask = tView;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(pausedTask, "Expected Codex task to pause at input_required for approval");
  assert.equal(pausedTask.inputRequests?.acp_permission?.command, "npm test");

  const permRes = await hub.respondToAcpPermission({
    taskId: pausedTask.taskId,
    allow: true,
  });
  assert.equal(permRes.ok, true);

  for (let i = 0; i < 40; i += 1) {
    const cur = hub.store.getTask(pausedTask.taskId);
    if (cur?.status === "working" && String(cur.output || "").includes("Approved!")) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const steerRes = await hub.dispatchTask({
    target: "codex:thr_rpc_01",
    prompt: "wrap up now",
    cwd: dir,
  });
  assert.equal(steerRes.transport, "codex_app_server");

  let finalTask = null;
  for (let i = 0; i < 60; i += 1) {
    const cur = hub.store.getTask(pausedTask.taskId);
    if (cur?.status === "completed") {
      finalTask = cur;
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(finalTask, "Expected turn/completed to finish task");
  const codexOutput = hub.store.readTaskOutput(pausedTask.taskId).text;
  assert.match(codexOutput, /Checking\.\.\..*Approved!.*Steered & Done\./);
  assert.match(finalTask.result?.summary || "", /Checking\.\.\..*Approved!.*Steered & Done\./);

  const recorded = JSON.parse(readFileSync(decisionLogPath, "utf8"));
  assert.deepEqual(recorded.decisions, [{ decision: "accept" }]);
  assert.equal(recorded.steered.length, 1);
  assert.equal(recorded.steered[0].threadId, "thr_rpc_01");
});

test("OpenCode persistent SSE runtime streams /event deltas, bridges /permission/:id/reply, and completes on idle", async (t) => {
  const http = await import("node:http");
  const dir = await makeTempDir(t);
  let sseResRef = null;
  const recordedReplies = [];

  const srv = http.createServer((req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (req.method === "GET" && urlPath === "/event") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("data: {\"type\":\"server.connected\"}\n\n");
      sseResRef = res;
      req.on("close", () => {
        if (sseResRef === res) sseResRef = null;
      });
      return;
    }
    if (req.method === "POST" && urlPath === "/session") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ses_sse_01" }));
      return;
    }
    if (req.method === "POST" && urlPath === "/session/ses_sse_01/prompt_async") {
      res.writeHead(204).end();
      setTimeout(() => {
        if (!sseResRef) return;
        sseResRef.write(
          `data: ${JSON.stringify({ type: "message.part.delta", properties: { sessionID: "ses_sse_01", delta: "Analyzing... ", field: "text" } })}\n\n`
        );
        sseResRef.write(
          `data: ${JSON.stringify({ type: "permission.asked", properties: { id: "perm_oc_1", sessionID: "ses_sse_01", permission: "edit", title: "Write src/app.js", patterns: ["src/app.js"] } })}\n\n`
        );
      }, 25);
      return;
    }
    if (req.method === "POST" && urlPath === "/permission/perm_oc_1/reply") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        recordedReplies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        setTimeout(() => {
          if (!sseResRef) return;
          sseResRef.write(
            `data: ${JSON.stringify({ type: "message.part.updated", properties: { part: { id: "p1", sessionID: "ses_sse_01", type: "text", text: "Done editing." } } })}\n\n`
          );
          sseResRef.write(
            `data: ${JSON.stringify({ type: "session.status", properties: { sessionID: "ses_sse_01", status: { type: "idle" } } })}\n\n`
          );
        }, 20);
      });
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  t.after(() => {
    try { sseResRef?.end?.(); } catch {}
    srv.closeAllConnections?.();
    srv.close();
  });

  const opencode = createOpenCodeAdapter({
    findBin: () => "opencode",
    homeDir: dir,
    env: { OPENCODE_API_KEY: "sk-test-oc" },
    probeServer: async () => baseUrl,
    sse: true,
  });
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir: dir,
    providers: new Map([["opencode", opencode]]),
  });
  t.after(async () => {
    await hub.close();
  });

  const launched = await hub.dispatchTask({
    engine: "opencode",
    prompt: "Patch app.js",
    cwd: dir,
  });
  assert.equal(launched.transport, "opencode_http");
  assert.equal(launched.task.sessionId, "ses_sse_01");

  let paused = null;
  for (let i = 0; i < 60; i += 1) {
    const tView = hub.store.getTask(launched.task.taskId);
    if (tView?.status === "input_required") {
      paused = tView;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(paused, "Expected OpenCode SSE permission.asked to pause task");
  assert.equal(paused.inputRequests?.acp_permission?.requestId, "perm_oc_1");

  const resolved = await hub.respondToAcpPermission({ taskId: paused.taskId, allow: true });
  assert.equal(resolved.ok, true);

  let finished = null;
  for (let i = 0; i < 60; i += 1) {
    const cur = hub.store.getTask(paused.taskId);
    if (cur?.status === "completed") {
      finished = cur;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(finished, "Expected OpenCode session.status idle to complete task");
  const ocOutput = hub.store.readTaskOutput(paused.taskId).text;
  assert.match(ocOutput, /Analyzing\.\.\.\s*Done editing\./);
  assert.match(finished.result?.summary || "", /Analyzing\.\.\.\s*Done editing\./);
  assert.deepEqual(recordedReplies, [{ reply: "once" }]);
});

test("Pi persistent --mode rpc provider, extension UI confirmation, session scanner, auth, and model catalog work end-to-end", async (t) => {
  const { spawn } = await import("node:child_process");
  const { readFileSync } = await import("node:fs");
  const dir = await makeTempDir(t);
  const piAgentDir = path.join(dir, ".pi", "agent");
  const piSessDir = path.join(piAgentDir, "sessions", "proj-a");
  await mkdir(piSessDir, { recursive: true });
  await writeFile(path.join(piAgentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "sk-pi-test" } }));
  await writeFile(
    path.join(piAgentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5" })
  );
  await writeFile(
    path.join(piAgentDir, "models.json"),
    JSON.stringify({ providers: { openai: { models: [{ id: "gpt-5.4", name: "GPT 5.4" }] } } })
  );
  await writeFile(
    path.join(piSessDir, "2026-12-12_pi_hist_01.jsonl"),
    [
      JSON.stringify({ type: "session", id: "pi_hist_01", cwd: dir, timestamp: "2026-12-12T10:00:00Z" }),
      JSON.stringify({ type: "message", timestamp: "2026-12-12T10:00:01Z", message: { role: "user", content: "Inspect Pi repo" } }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-12T10:00:02Z",
        message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Inspected." }] },
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  assert.equal(inspectPiAuth({ home: dir, env: {} }).loggedIn, true);
  const scanned = scanPiSessions(dir, "pi:pi_hist_01");
  assert.equal(scanned.length, 1);
  assert.equal(scanned[0].id, "pi:pi_hist_01");
  assert.equal(scanned[0].title, "Inspect Pi repo");
  assert.ok(scanned[0].timeline.length >= 2);
  const cat = getEngineModelCatalogSync({ homeDir: dir });
  assert.equal(cat.pi.defaultModel, "anthropic/claude-sonnet-4-5");
  assert.ok(cat.pi.models.some((m) => m.id === "openai/gpt-5.4"));

  const mockPiJs = path.join(dir, "mock-pi-rpc.mjs");
  const uiReplyPath = path.join(dir, "pi-ui-reply.json");
  await writeFile(
    mockPiJs,
    [
      'import { writeFileSync } from "node:fs";',
      'import readline from "node:readline";',
      `const replyFile = ${JSON.stringify(uiReplyPath)};`,
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      "const steered = [];",
      "rl.on('line', (line) => {",
      "  const trimmed = line.trim();",
      "  if (!trimmed) return;",
      "  const msg = JSON.parse(trimmed);",
      "  if (msg.type === 'get_state') {",
      "    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'get_state', success: true, data: { sessionId: 'pi_live_01', thinkingLevel: 'medium', isStreaming: false, isCompacting: false, messageCount: 0, pendingMessageCount: 0 } }) + '\\n');",
      "  } else if (msg.type === 'prompt') {",
      "    process.stdout.write(JSON.stringify({ type: 'agent_start' }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: true, data: { agentInvoked: true } }) + '\\n');",
      "    setTimeout(() => {",
      "      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Pi working... ' } }) + '\\n');",
      "      process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'ui_confirm_1', method: 'confirm', title: 'Apply change?', message: 'Confirm Pi extension action' }) + '\\n');",
      "    }, 20);",
      "  } else if (msg.type === 'extension_ui_response') {",
      "    writeFileSync(replyFile, JSON.stringify({ response: msg, steered }), 'utf8');",
      "    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Confirmed!' } }) + '\\n');",
      "  } else if (msg.type === 'steer') {",
      "    steered.push(msg.message);",
      "    writeFileSync(replyFile, JSON.stringify({ steered }), 'utf8');",
      "    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'steer', success: true }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Steered!' } }) + '\\n');",
      "    setTimeout(() => process.stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\\n'), 20);",
      "  }",
      "});",
    ].join("\n"),
    "utf8"
  );

  const pi = createPiAdapter({
    findBin: () => mockPiJs,
    homeDir: dir,
    env: {},
    spawnRpc: ({ cwd, env }) =>
      spawn(process.execPath, [mockPiJs], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });

  assert.equal(pi.probe().transport, "pi_rpc");
  assert.equal(pi.probe().queueSupported, true);

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir: dir,
    providers: new Map([["pi", pi]]),
  });
  t.after(async () => {
    await hub.close();
  });

  const started = await hub.dispatchTask({ engine: "pi", prompt: "Audit codebase", cwd: dir });
  assert.equal(started.transport, "pi_rpc");
  assert.equal(started.task.sessionId, "pi_live_01");

  let uiPaused = null;
  for (let i = 0; i < 60; i += 1) {
    const cur = hub.store.getTask(started.task.taskId);
    if (cur?.status === "input_required") {
      uiPaused = cur;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(uiPaused, "Expected extension_ui_request confirm to pause Pi task");

  const okReply = await hub.respondToAcpPermission({ taskId: uiPaused.taskId, allow: true });
  assert.equal(okReply.ok, true);

  for (let i = 0; i < 40; i += 1) {
    const cur = hub.store.getTask(uiPaused.taskId);
    const out = hub.store.readTaskOutput(uiPaused.taskId).text;
    if (cur?.status === "working" && out.includes("Confirmed!")) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const steered = await hub.dispatchTask({ target: "pi:pi_live_01", prompt: "Focus on tests", cwd: dir });
  assert.equal(steered.transport, "pi_rpc");

  let done = null;
  for (let i = 0; i < 60; i += 1) {
    const cur = hub.store.getTask(uiPaused.taskId);
    if (cur?.status === "completed") {
      done = cur;
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(done, "Expected Pi agent_end to complete task");
  const piOutput = hub.store.readTaskOutput(uiPaused.taskId).text;
  assert.match(piOutput, /Pi working\.\.\..*Confirmed!.*Steered!/);
  assert.match(done.result?.summary || "", /Pi working\.\.\..*Confirmed!.*Steered!/);
  const savedReply = JSON.parse(readFileSync(uiReplyPath, "utf8"));
  assert.equal(savedReply.steered.length, 1);
  assert.match(savedReply.steered[0], /Focus on tests/);
});

test("Codex Desktop native sync aligns bundled exe, app-server desktop identity, threadSource, thread/name/set, and threadSource fallback", async (t) => {
  const { spawn } = await import("node:child_process");
  const { readFileSync, realpathSync } = await import("node:fs");
  const dir = await makeTempDir(t);
  const codexHome = path.join(dir, ".codex");
  const projDir = path.join(dir, "proj-desktop");
  await mkdir(codexHome, { recursive: true });
  await mkdir(projDir, { recursive: true });
  const realProjDir = realpathSync.native?.(projDir) || realpathSync(projDir);

  // 1. findBundledAppExecutable("codex") finds WindowsApps OpenAI.Codex_* app/ChatGPT.exe on win32
  const progFiles = path.join(dir, "ProgramFiles");
  const chatGptExe = path.join(progFiles, "WindowsApps", "OpenAI.Codex_26.1209.5187.0_x64__test", "app", "ChatGPT.exe");
  await mkdir(path.dirname(chatGptExe), { recursive: true });
  await writeFile(chatGptExe, "", "utf8");
  assert.equal(
    findBundledAppExecutable("codex", { platform: "win32", home: dir, env: { ProgramFiles: progFiles, LOCALAPPDATA: path.join(dir, "LocalApp") } }),
    chatGptExe
  );

  // 2. app-server receives CODEX_INTERNAL_ORIGINATOR_OVERRIDE=Codex Desktop, codex_desktop clientInfo, threadSource=user, thread/name/set
  const tracePath = path.join(dir, "rpc-trace.json");
  const mockServerJs = path.join(dir, "mock-codex-desktop-server.mjs");
  await writeFile(
    mockServerJs,
    [
      "import { writeFileSync } from 'node:fs';",
      "import readline from 'node:readline';",
      `const tracePath = ${JSON.stringify(tracePath)};`,
      "const trace = { originatorEnv: process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE || '', requests: [] };",
      "let rejectedThreadSourceOnce = false;",
      "const save = () => writeFileSync(tracePath, JSON.stringify(trace), 'utf8');",
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      "rl.on('line', (line) => {",
      "  const trimmed = line.trim();",
      "  if (!trimmed) return;",
      "  const msg = JSON.parse(trimmed);",
      "  if (!msg.method) return;",
      "  trace.requests.push({ method: msg.method, params: msg.params });",
      "  save();",
      "  if (msg.method === 'initialize') {",
      `    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'Codex Desktop/0.177.4', codexHome: ${JSON.stringify(codexHome)} } }) + '\\n');`,
      "  } else if (msg.method === 'thread/start') {",
      "    if (process.env.REJECT_THREAD_SOURCE === '1' && msg.params?.threadSource && !rejectedThreadSourceOnce) {",
      "      rejectedThreadSourceOnce = true;",
      "      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32602, message: 'unknown field `threadSource`' } }) + '\\n');",
      "      return;",
      "    }",
      `    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr_desktop_01', cwd: msg.params.cwd, path: ${JSON.stringify(path.join(codexHome, 'sessions', 'r1.jsonl'))} } } }) + '\\n');`,
      "  } else if (msg.method === 'thread/name/set') {",
      "    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');",
      "  } else if (msg.method === 'turn/start') {",
      "    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn_d_1' } } }) + '\\n');",
      "    setTimeout(() => {",
      "      process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, turnId: 'turn_d_1', delta: 'Desktop OK' } }) + '\\n');",
      "      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: 'turn_d_1', status: 'completed' } } }) + '\\n');",
      "    }, 15);",
      "  }",
      "});",
    ].join("\n"),
    "utf8"
  );

  const codex = createCodexAdapter({
    findBin: () => mockServerJs,
    homeDir: dir,
    env: { CODEX_HOME: codexHome, OPENAI_API_KEY: "sk-test-desktop" },
    appServer: true,
    spawnAppServer: ({ cwd, env }) =>
      spawn(process.execPath, [mockServerJs], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });
  t.after(async () => {
    await codex.close();
  });

  const store = createMemoryStore();
  store.createTask("t_desk_1", {});
  const launched = await codex.dispatch({
    prompt: "Create desktop native session",
    cwd: projDir,
    title: "Native Desktop Sync Check",
    taskId: "t_desk_1",
    store,
  });
  assert.equal(launched.transport, "codex_app_server");
  assert.equal(launched.sessionId, "thr_desktop_01");
  assert.equal(launched.foregroundVisible, false);

  const trace = JSON.parse(readFileSync(tracePath, "utf8"));
  assert.equal(trace.originatorEnv, "Codex Desktop");
  const initReq = trace.requests.find((r) => r.method === "initialize");
  assert.equal(initReq.params.clientInfo.name, "codex_desktop");
  assert.equal(initReq.params.clientInfo.title, "Codex Desktop");
  const startReq = trace.requests.find((r) => r.method === "thread/start");
  assert.equal(startReq.params.threadSource, "user");
  assert.equal(startReq.params.cwd, realProjDir);
  const nameReq = trace.requests.find((r) => r.method === "thread/name/set");
  assert.equal(nameReq.params.threadId, "thr_desktop_01");
  assert.equal(nameReq.params.name, "Native Desktop Sync Check");
  await codex.close();

  // Never silently hand explicit constraints to Desktop, which resumes with its own permissions.
  for (const [overrides, reason] of [
    [{ readOnly: true }, "read_only"],
    [{ headless: true }, "headless"],
    [{ mode: "never" }, "explicit_overrides"],
    [{ model: "test-model", effort: "low" }, "explicit_overrides"],
    [{ sandbox: "read-only" }, "explicit_overrides"],
  ]) {
    const guarded = createCodexAdapter({
      config: { isReadOnlyMode: () => Boolean(overrides.readOnly) },
      findBin: () => mockServerJs, homeDir: dir, appServer: true,
      env: { CODEX_HOME: codexHome, OPENAI_API_KEY: "sk-test-desktop" },
      spawnAppServer: ({ cwd, env }) =>
        spawn(process.execPath, [mockServerJs], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
    });
    try {
      const launch = await guarded.dispatch({ prompt: "guard", profile: "desktop", cwd: projDir, ...overrides });
      assert.equal(launch.fallbackReason, reason);
      assert.equal(launch.transport, "codex_app_server");
      const { requests } = JSON.parse(readFileSync(tracePath, "utf8"));
      assert.equal(requests.filter((r) => r.method === "turn/start").length, 1);
      assert.ok(!requests.some((r) => r.method.startsWith("thread/queue")));
      const start = requests.find((r) => r.method === "thread/start").params;
      if (overrides.readOnly || overrides.sandbox) assert.equal(start.sandbox, "read-only");
      if (overrides.mode) assert.equal(start.approvalPolicy, overrides.mode);
      if (overrides.model) {
        const turn = requests.find((r) => r.method === "turn/start").params;
        assert.equal(turn.model, overrides.model);
        assert.equal(turn.effort, overrides.effort);
      }
    } finally {
      await guarded.close();
    }
  }

  // 3. Backward compatibility: retries thread/start without threadSource when older server rejects -32602
  const codexCompat = createCodexAdapter({
    findBin: () => mockServerJs,
    homeDir: dir,
    env: { CODEX_HOME: codexHome, OPENAI_API_KEY: "sk-test-desktop", REJECT_THREAD_SOURCE: "1" },
    appServer: true,
    spawnAppServer: ({ cwd, env }) =>
      spawn(process.execPath, [mockServerJs], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });
  t.after(async () => {
    await codexCompat.close();
  });
  store.createTask("t_desk_compat", {});
  const compatRes = await codexCompat.dispatch({
    prompt: "Older server compat",
    cwd: projDir,
    taskId: "t_desk_compat",
    store,
  });
  assert.equal(compatRes.sessionId, "thr_desktop_01");
  const traceCompat = JSON.parse(readFileSync(tracePath, "utf8"));
  const startReqs = traceCompat.requests.filter((r) => r.method === "thread/start");
  assert.equal(startReqs.length, 2);
  assert.equal(startReqs[0].params.threadSource, "user");
  assert.equal("threadSource" in startReqs[1].params, false);
  await codexCompat.close();
});

test("Codex resume preserves original cwd from state_5.sqlite and promotes exec rollout+sqlite threads for Desktop visibility", async (t) => {
  const { spawn } = await import("node:child_process");
  const { readFileSync, realpathSync } = await import("node:fs");
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const dir = await makeTempDir(t);
  const codexHome = path.join(dir, ".codex");
  const origProject = path.join(dir, "real-project");
  const worktreeDir = path.join(dir, "real-project-wt-feature");
  const sessionsDayDir = path.join(codexHome, "sessions", "2026", "12", "16");
  await mkdir(sessionsDayDir, { recursive: true });
  await mkdir(path.join(origProject, ".git"), { recursive: true });
  await mkdir(worktreeDir, { recursive: true });
  const realOrigProject = realpathSync.native?.(origProject) || realpathSync(origProject);
  await writeFile(path.join(worktreeDir, ".git"), `gitdir: ${path.join(realOrigProject, ".git", "worktrees", "feature")}\n`, "utf8");
  await writeFile(path.join(codexHome, ".codex-global-state.json"), JSON.stringify({ "local-projects": {}, "project-order": [], "electron-saved-workspace-roots": [] }), "utf8");
  await writeFile(path.join(codexHome, "config.toml"), "", "utf8");

  const execThreadId = "01a20000-0000-7000-8000-000000000001";
  const cliThreadId = "01a20000-0000-7000-8000-000000000002";
  const execRolloutPath = path.join(sessionsDayDir, `rollout-2026-12-16T10-00-00-${execThreadId}.jsonl`);
  await writeFile(
    execRolloutPath,
    [
      JSON.stringify({ timestamp: "2026-12-16T10:00:00Z", type: "session_meta", payload: { id: execThreadId, cwd: origProject, originator: "codex_exec", source: "exec" } }),
      JSON.stringify({ timestamp: "2026-12-16T10:00:01Z", type: "event_msg", payload: { type: "user_message", message: "hello" } }),
    ].join("\n") + "\n",
    "utf8"
  );

  const sqlitePath = path.join(codexHome, "state_5.sqlite");
  const db = new DatabaseSync(sqlitePath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      source TEXT NOT NULL,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL,
      originator TEXT NOT NULL,
      thread_source TEXT
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}',
      position INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE project_roots (
      project_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      path TEXT NOT NULL,
      PRIMARY KEY (project_id, position)
    );
  `);
  db.prepare("INSERT INTO threads (id, rollout_path, created_at, updated_at, source, cwd, title, originator, thread_source) VALUES (?, ?, 1, 1, 'exec', ?, 'Exec hidden', 'codex_exec', NULL)")
    .run(execThreadId, `\\\\?\\${execRolloutPath}`, `\\\\?\\${realOrigProject}`);
  db.prepare("INSERT INTO threads (id, rollout_path, created_at, updated_at, source, cwd, title, originator, thread_source) VALUES (?, ?, 1, 1, 'cli', ?, 'CLI visible', 'codex_cli_rs', 'user')")
    .run(cliThreadId, execRolloutPath, realOrigProject);
  db.close();

  // Edge case: missing sqlite & non-exec cli thread untouched
  assert.equal(lookupCodexThreadMetadata("missing", path.join(dir, "nope")), null);
  const cliRes = ensureCodexThreadDesktopVisible({ threadId: cliThreadId, homeDir: dir, env: { CODEX_HOME: codexHome } });
  assert.equal(cliRes.updated, false);

  // Git worktree registration trusts both worktree + canonical repo and registers canonical project in state_5.sqlite
  const regWt = ensureCodexProjectRegistered(worktreeDir, dir, { env: { CODEX_HOME: codexHome } });
  assert.equal(regWt.updated, true);
  assert.equal(regWt.sqliteUpdated, true);
  const dbCheckProj = new DatabaseSync(sqlitePath, { readOnly: true });
  const projRoots = dbCheckProj.prepare("SELECT path FROM project_roots").all();
  dbCheckProj.close();
  assert.deepEqual(projRoots.map((r) => r.path), [realOrigProject]);
  const tomlAfter = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.ok(tomlAfter.includes(path.basename(worktreeDir)));
  assert.ok(tomlAfter.includes(path.basename(origProject)));

  // Resume without passing cwd: must promote exec row + rollout BEFORE thread/resume AND pass origProject cwd
  const tracePath = path.join(dir, "resume-trace.json");
  const mockResumeJs = path.join(dir, "mock-resume.mjs");
  await writeFile(
    mockResumeJs,
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import readline from 'node:readline';",
      `const tracePath = ${JSON.stringify(tracePath)};`,
      `const rolloutPath = ${JSON.stringify(execRolloutPath)};`,
      "const trace = { requests: [], rolloutFirstLineAtResume: '' };",
      "const save = () => writeFileSync(tracePath, JSON.stringify(trace), 'utf8');",
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      "rl.on('line', (line) => {",
      "  const t = line.trim(); if (!t) return;",
      "  const msg = JSON.parse(t);",
      "  if (!msg.method) return;",
      "  trace.requests.push({ method: msg.method, params: msg.params });",
      "  if (msg.method === 'thread/resume') {",
      "    trace.rolloutFirstLineAtResume = readFileSync(rolloutPath, 'utf8').split('\\n')[0];",
      "  }",
      "  save();",
      "  if (msg.method === 'initialize') {",
      `    process.stdout.write(JSON.stringify({ id: msg.id, result: { codexHome: ${JSON.stringify(codexHome)} } }) + '\\n');`,
      "  } else if (msg.method === 'thread/resume') {",
      "    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: msg.params.threadId, cwd: msg.params.cwd } } }) + '\\n');",
      "  } else if (msg.method === 'turn/start') {",
      "    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn_r_1' } } }) + '\\n');",
      "    setTimeout(() => {",
      "      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: 'turn_r_1', status: 'completed' } } }) + '\\n');",
      "    }, 15);",
      "  }",
      "});",
    ].join("\n"),
    "utf8"
  );

  const codex = createCodexAdapter({
    findBin: () => mockResumeJs,
    homeDir: dir,
    env: { CODEX_HOME: codexHome, OPENAI_API_KEY: "sk-test-resume" },
    appServer: true,
    spawnAppServer: ({ cwd, env }) =>
      spawn(process.execPath, [mockResumeJs], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });
  t.after(async () => {
    await codex.close();
  });

  assert.equal(codex.resolveSessionCwd(execThreadId), realOrigProject);
  const store = createMemoryStore();
  store.createTask("t_res_1", {});
  await codex.pushMessage({
    targetId: execThreadId,
    message: "Continue in Desktop",
    cwd: "",
    taskId: "t_res_1",
    store,
  });

  const trace = JSON.parse(readFileSync(tracePath, "utf8"));
  const resumeReq = trace.requests.find((r) => r.method === "thread/resume");
  const turnReq = trace.requests.find((r) => r.method === "turn/start");
  assert.equal(resumeReq.params.cwd, realOrigProject);
  assert.equal(turnReq.params.cwd, realOrigProject);

  const promotedMetaLine = JSON.parse(trace.rolloutFirstLineAtResume);
  assert.equal(promotedMetaLine.payload.source, "vscode");
  assert.equal(promotedMetaLine.payload.originator, "Codex Desktop");
  assert.match(readFileSync(execRolloutPath, "utf8"), /"type":"user_message"/);

  const dbAfter = new DatabaseSync(sqlitePath, { readOnly: true });
  const rowAfter = dbAfter.prepare("SELECT source, originator, thread_source FROM threads WHERE id = ?").get(execThreadId);
  dbAfter.close();
  assert.equal(rowAfter.source, "vscode");
  assert.equal(rowAfter.originator, "Codex Desktop");
  assert.equal(rowAfter.thread_source, "user");
  await codex.close();
});

test("Codex adapter handles minimal threads schema cleanly and refreshProbe avoids poisoning transient --help failures", async (t) => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const dir = await makeTempDir(t);
  const codexHome = path.join(dir, ".codex");
  await mkdir(codexHome, { recursive: true });
  const dbPath = path.join(codexHome, "state_5.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, cwd TEXT);");
  db.prepare("INSERT INTO threads (id, source, cwd) VALUES ('thr_min', 'exec', ?)").run(dir);
  db.close();

  const res = ensureCodexThreadDesktopVisible({ threadId: "thr_min", homeDir: dir, env: { CODEX_HOME: codexHome } });
  assert.equal(res.sqliteUpdated, true);
  const dbRead = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(dbRead.prepare("SELECT source FROM threads WHERE id = 'thr_min'").get().source, "vscode");
  dbRead.close();

  // Transient --help failure must not permanently cache appServerSupported=false; next refreshProbe recovers
  const pathDir = path.join(dir, "path-bin");
  await mkdir(pathDir, { recursive: true });
  const counterFile = path.join(dir, "help-attempts.txt");
  const probeJs = path.join(dir, "probe-codex.mjs");
  await writeFile(
    probeJs,
    [
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
      `const cf = ${JSON.stringify(counterFile)};`,
      "const count = existsSync(cf) ? Number(readFileSync(cf, 'utf8') || '0') + 1 : 1;",
      "writeFileSync(cf, String(count), 'utf8');",
      "if (count === 1) { process.stderr.write('transient error'); process.exit(1); }",
      "process.stdout.write('codex app-server stdio json-rpc\\n');",
    ].join("\n"),
    "utf8"
  );
  if (process.platform === "win32") {
    await writeFile(path.join(pathDir, "codex.cmd"), `@echo off\r\n"${process.execPath}" "${probeJs}" %*\r\n`, "utf8");
  } else {
    const { chmodSync } = await import("node:fs");
    const shPath = path.join(pathDir, "codex");
    await writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${probeJs}" "$@"\n`, "utf8");
    chmodSync(shPath, 0o755);
  }
  const codex = createCodexAdapter({
    homeDir: dir,
    env: { PATH: pathDir, Path: pathDir, CODEX_HOME: codexHome, OPENAI_API_KEY: "sk-test-probe" },
  });
  t.after(async () => {
    await codex.close();
  });
  await codex.refreshProbe();
  assert.equal(codex.probe().appServerSupported, false);
  await codex.refreshProbe();
  assert.equal(codex.probe().appServerSupported, true);
  assert.equal(codex.probe().transport, "codex_app_server");
});

test("Issue #46(b)+(d): codex-rpc forwards command/file/reasoning/tool events to task output and bin-resolve finds WindowsApps OpenAI.Codex codex.exe", async (t) => {
  const dir = await makeTempDir(t, "lmcp-issue46-codex-rpc-");

  // 1. WindowsApps OpenAI.Codex_* direct codex.exe alias fallback
  const localApp = path.join(dir, "AppData", "Local");
  const storeSub = path.join(localApp, "Microsoft", "WindowsApps", "OpenAI.Codex_2p2nqsd0c76g0");
  await mkdir(storeSub, { recursive: true });
  const aliasCodex = path.join(storeSub, "codex.exe");
  await writeFile(aliasCodex, "stub", "utf8");
  const candidates = findBundledCodexCandidates({
    platform: "win32",
    home: dir,
    env: { LOCALAPPDATA: localApp, ProgramFiles: path.join(dir, "ProgramFiles") },
  });
  assert.equal(candidates.includes(aliasCodex), true);

  // 2. codex-rpc forwards commandExecution, fileChange, reasoning, mcpToolCall to store.appendTaskOutput
  const { EventEmitter } = await import("node:events");
  const store = createMemoryStore();
  const taskId = "task_codex_rpc_steps";
  store.createTask(taskId, { status: "working" });

  const codex = createCodexAdapter({
    homeDir: dir,
    findBin: () => "/fake/codex",
    env: { CODEX_HOME: path.join(dir, ".codex"), OPENAI_API_KEY: "sk-test" },
    appServer: true,
    spawnAppServer: () => {
      const child = new EventEmitter();
      child.pid = 42424;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), {
        writable: true,
        write(raw) {
          for (const line of String(raw).split(/\r?\n/).filter(Boolean)) {
            const req = JSON.parse(line);
            if (req.method === "initialize") {
              child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: req.id, result: { ok: true } })}\n`));
            } else if (req.method === "thread/start") {
              child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: req.id, result: { thread: { id: "thr-steps-1" } } })}\n`));
            } else if (req.method === "turn/start") {
              child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: req.id, result: { turn: { id: "turn-steps-1" } } })}\n`));
              const notify = (method, params) =>
                child.stdout.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`));
              notify("item/started", { threadId: "thr-steps-1", turnId: "turn-steps-1", item: { type: "commandExecution", command: "npm run check" } });
              notify("item/started", { threadId: "thr-steps-1", turnId: "turn-steps-1", item: { type: "fileChange", path: "src/app.js" } });
              notify("item/completed", { threadId: "thr-steps-1", turnId: "turn-steps-1", item: { type: "reasoning", summary: [{ text: "Checking build logs" }] } });
              notify("item/started", { threadId: "thr-steps-1", turnId: "turn-steps-1", item: { type: "mcpToolCall", tool: "search_files" } });
              notify("turn/completed", { threadId: "thr-steps-1", turnId: "turn-steps-1", turn: { id: "turn-steps-1", status: "completed" } });
            }
          }
        },
      });
      child.kill = () => {};
      return child;
    },
  });
  t.after(async () => {
    await codex.close();
  });

  await codex.dispatch({ prompt: "Check build", cwd: dir, taskId, store });
  await new Promise((r) => setTimeout(r, 30));
  const out = store.getOutput(taskId);
  assert.match(out, /\[cmd\] npm run check/);
  assert.match(out, /\[file\] src\/app\.js/);
  assert.match(out, /\[thinking\] Checking build logs/);
  assert.match(out, /\[tool\] search_files/);
});

test("Codex RPC prewarm coalesces concurrent acquireClient, caches threadSource rejection, and fast refreshProbe skips CUA scan", async (t) => {
  const { EventEmitter } = await import("node:events");
  const dir = await makeTempDir(t);
  let spawnCount = 0;
  let threadStartCalls = [];
  let cuaListCalls = 0;

  const codex = createCodexAdapter({
    homeDir: dir,
    findBin: () => "/fake/codex",
    env: { CODEX_HOME: path.join(dir, ".codex"), OPENAI_API_KEY: "sk-test-prewarm" },
    appServer: true,
    cuaClient: {
      async callTool(name) {
        if (name === "list_windows") cuaListCalls += 1;
        return { content: [{ type: "text", text: "[]" }] };
      },
    },
    spawnAppServer: () => {
      spawnCount += 1;
      const child = new EventEmitter();
      child.pid = 51000 + spawnCount;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), {
        writable: true,
        write(raw) {
          for (const line of String(raw).split(/\r?\n/).filter(Boolean)) {
            const req = JSON.parse(line);
            if (req.method === "initialize") {
              // Simulate slow init so prewarm + dispatch overlap in-flight
              setTimeout(() => {
                child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: req.id, result: { ok: true } })}\n`));
              }, 80);
            } else if (req.method === "thread/start") {
              threadStartCalls.push(req.params || {});
              if (req.params?.threadSource) {
                child.stdout.emit(
                  "data",
                  Buffer.from(`${JSON.stringify({ id: req.id, error: { code: -32602, message: "unknown field threadSource" } })}\n`)
                );
              } else {
                const tid = `thr-prewarm-${threadStartCalls.length}`;
                child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: req.id, result: { thread: { id: tid } } })}\n`));
              }
            } else if (req.method === "turn/start") {
              child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: req.id, result: { turn: { id: "turn-pw-1" } } })}\n`));
              child.stdout.emit(
                "data",
                Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: req.params.threadId, turn: { id: "turn-pw-1", status: "completed" } } })}\n`)
              );
            }
          }
        },
      });
      child.kill = () => {};
      return child;
    },
  });
  t.after(async () => {
    await codex.close();
  });

  // 1. Fast refreshProbe skips desktop CUA window scan when CLI is authed
  await codex.refreshProbe({ fast: true });
  assert.equal(cuaListCalls, 0, "fast refreshProbe must skip slow CUA list_windows when CLI is authed");

  // 2. Concurrent prewarm + dispatch share a SINGLE spawned app-server process
  const store = createMemoryStore();
  store.createTask("t_pw_1", {});
  const prewarmPromise = codex.prewarm({ cwd: dir });
  const dispatchPromise = codex.dispatch({ prompt: "First warm turn", cwd: dir, taskId: "t_pw_1", store });
  const [pwRes, d1] = await Promise.all([prewarmPromise, dispatchPromise]);
  assert.equal(pwRes.ok, true);
  assert.equal(d1.transport, "codex_app_server");
  assert.equal(spawnCount, 1, "concurrent prewarm + dispatch must coalesce into 1 app-server process");
  assert.equal(threadStartCalls.length, 2, "first thread/start retries once without threadSource");

  // 3. Second dispatch skips threadSource immediately using cached entry.supportsThreadSource=false
  store.createTask("t_pw_2", {});
  await codex.dispatch({ prompt: "Second warm turn", cwd: dir, taskId: "t_pw_2", store });
  assert.equal(spawnCount, 1);
  assert.equal(threadStartCalls.length, 3, "cached supportsThreadSource=false avoids redundant rejected thread/start");
  assert.equal("threadSource" in threadStartCalls[2], false);
});

test("Codex RPC returns only the final agentMessage when Stop Hook or commentary emits multiple agentMessage items in one turn", async (t) => {
  const { EventEmitter } = await import("node:events");
  const dir = await makeTempDir(t);
  let turnSeq = 0;

  const codex = createCodexAdapter({
    homeDir: dir,
    findBin: () => "/fake/codex",
    env: { CODEX_HOME: path.join(dir, ".codex"), OPENAI_API_KEY: "sk-test-stop-hook" },
    appServer: true,
    spawnAppServer: () => {
      const child = new EventEmitter();
      child.pid = 42555;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), {
        writable: true,
        write(raw) {
          for (const line of String(raw).split(/\r?\n/).filter(Boolean)) {
            const req = JSON.parse(line);
            const notify = (method, params) =>
              child.stdout.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`));
            if (req.method === "initialize") {
              child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: req.id, result: { ok: true } })}\n`));
            } else if (req.method === "thread/start" || req.method === "thread/resume") {
              child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: req.id, result: { thread: { id: "thr-hook-1" } } })}\n`));
            } else if (req.method === "turn/start") {
              turnSeq += 1;
              const turnId = `turn-hook-${turnSeq}`;
              child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: req.id, result: { turn: { id: turnId } } })}\n`));
              if (turnSeq === 1) {
                const reply = "大家好！我是 Codex，收到消息了。";
                notify("item/started", { threadId: "thr-hook-1", turnId, item: { id: "msg_1", type: "agentMessage" } });
                notify("item/agentMessage/delta", { threadId: "thr-hook-1", turnId, itemId: "msg_1", delta: reply });
                notify("item/completed", { threadId: "thr-hook-1", turnId, item: { id: "msg_1", type: "agentMessage", text: reply } });
                notify("item/started", { threadId: "thr-hook-1", turnId, item: { id: "msg_2", type: "agentMessage" } });
                notify("item/agentMessage/delta", { threadId: "thr-hook-1", turnId, itemId: "msg_2", delta: reply });
                notify("item/completed", { threadId: "thr-hook-1", turnId, item: { id: "msg_2", type: "agentMessage", text: reply } });
                notify("turn/completed", { threadId: "thr-hook-1", turn: { id: turnId, status: "completed" } });
              } else {
                notify("item/started", { threadId: "thr-hook-1", turnId, item: { id: "msg_c1", type: "agentMessage", phase: "commentary" } });
                notify("item/agentMessage/delta", { threadId: "thr-hook-1", turnId, itemId: "msg_c1", delta: "先查一下日志..." });
                notify("item/completed", { threadId: "thr-hook-1", turnId, item: { id: "msg_c1", type: "agentMessage", phase: "commentary", text: "先查一下日志..." } });
                notify("item/started", { threadId: "thr-hook-1", turnId, item: { id: "msg_f1", type: "agentMessage", phase: "final_answer" } });
                notify("item/agentMessage/delta", { threadId: "thr-hook-1", turnId, itemId: "msg_f1", delta: "排查完成，一切正常。" });
                notify("item/completed", { threadId: "thr-hook-1", turnId, item: { id: "msg_f1", type: "agentMessage", phase: "final_answer", text: "排查完成，一切正常。" } });
                notify("turn/completed", { threadId: "thr-hook-1", turn: { id: turnId, status: "completed" } });
              }
            }
          }
        },
      });
      child.kill = () => {};
      return child;
    },
  });
  t.after(async () => {
    await codex.close();
  });

  const store = createMemoryStore();
  store.createTask("t_hook_1", {});
  await codex.dispatch({ prompt: "大家好", cwd: dir, taskId: "t_hook_1", store });
  await new Promise((r) => setTimeout(r, 30));
  const task1 = store.getTask("t_hook_1");
  assert.equal(task1.status, "completed");
  assert.equal(
    task1.result?.summary,
    "大家好！我是 Codex，收到消息了。",
    "Stop Hook repeat agentMessage must NOT be concatenated twice into summary"
  );
  assert.ok(store.getOutput("t_hook_1").includes("\n"), "Raw stdout log must separate distinct agentMessage items with newline");

  store.createTask("t_hook_2", {});
  await codex.dispatch({ prompt: "查日志", cwd: dir, taskId: "t_hook_2", store });
  await new Promise((r) => setTimeout(r, 30));
  const task2 = store.getTask("t_hook_2");
  assert.equal(task2.status, "completed");
  assert.equal(
    task2.result?.summary,
    "排查完成，一切正常。",
    "Summary must pick final_answer instead of concatenating commentary + final_answer"
  );
});

async function assertDshReplyUnverified(promise, message) {
  const outcome = await promise;
  assert.equal(outcome?.status, "input_required", message);
  assert.equal(outcome?.dshReplyUnverified, true, message);
  assert.match(outcome?.statusMessage || "", /reply could not be verified/i, message);
  assert.equal(outcome?.result, undefined, message);
}

test("DSH concurrent identical prompts cannot share a reply without matching request identity", () => {
  const hash = createHash("sha256").update("same prompt").digest("hex");
  const old = { type: "other/event", seq: 1 };
  const oldHash = createHash("sha256").update(JSON.stringify(old)).digest("hex");
  const event = { event: { type: "user/message", data: { role: "user", source: { kind: "user", rpcId: "request-a" }, content: "same prompt" } } };
  const answer = { type: "assistant/message", message: { role: "assistant", content: "answer a" } };
  for (const baseline of [[], [oldHash]]) {
    const records = [...(baseline.length ? [old] : []), event, answer];
    const task = { dshBaselineKnown: true, dshBaselineHashes: baseline, dshExpectedUserHash: hash };
    assert.equal(extractDshNewReply(records, { ...task, dshRequestId: "request-a" }), "answer a");
    assert.equal(extractDshNewReply(records, { ...task, dshRequestId: "request-b" }), "");
    assert.equal(extractDshNewReply(records, task), "");
    const second = { event: { type: "user/message", data: { role: "user", source: { kind: "user", rpcId: "request-b" }, content: "same prompt" } } };
    const answerB = { type: "assistant/message", message: { role: "assistant", content: "answer b" } };
    const turns = [...(baseline.length ? [old] : []), { type: "turn/start" }, event, answer, { type: "turn/start" }, second, answerB];
    assert.equal(extractDshNewReply(turns, { ...task, dshRequestId: "request-a" }), "answer a");
    assert.equal(extractDshNewReply(turns, { ...task, dshRequestId: "request-b" }), "answer b");
    const ambiguous = [...(baseline.length ? [old] : []), { type: "turn/start" }, event, second, answerB];
    assert.equal(extractDshNewReply(ambiguous, { ...task, dshRequestId: "request-b" }), "");
  }
});

test("DSH concurrent sends persist distinct request identities before dispatch", async (t) => {
  const dir = await makeTempDir(t);
  const saved = new Map(["a", "b"].map((id) => [id, { taskId: id, status: "working" }]));
  const requests = [];
  let records = [];
  const okRpc = (value) => new Response(JSON.stringify({ type: "server-response", result: { ok: true, value } }), { status: 200 });
  const adapter = createDshAdapter({
    homeDir: dir,
    dshHome: path.join(dir, ".dsh"),
    env: {},
    probeServer: async () => ({ url: "http://127.0.0.1:41999", cookie: "test" }),
    fetchImpl: async (url, init) => {
      const method = String(url).split("/api/")[1];
      if (method === "session/list") return okRpc({ items: [{ sessionId: "same-session" }] });
      if (method === "session/events") return okRpc({ records });
      if (method === "session/state") return okRpc({ running: false, queue: [], pendingInput: [] });
      if (method === "session/prompt") {
        const request = JSON.parse(init.body).payload.args.request;
        assert.ok([...saved.values()].some((item) => item.dshRequestId === request.requestId), "identity must be persisted before prompt");
        requests.push(request.requestId);
        return okRpc({});
      }
      return okRpc({});
    },
  });
  const store = { getTask(id) { return saved.get(id); }, updateTask(id, patch) { const next = { ...saved.get(id), ...patch }; saved.set(id, next); return next; } };
  const sent = await Promise.all(["a", "b"].map((taskId) => adapter.pushMessage({ targetId: "same-session", message: "same prompt", taskId, store })));
  assert.equal(requests.length, 2);
  assert.notEqual(sent[0].baseline.dshRequestId, sent[1].baseline.dshRequestId);
  assert.deepEqual(sent[0].baseline.dshBaselineHashes, sent[1].baseline.dshBaselineHashes);
  records = [
    { event: { type: "user/message", data: { role: "user", source: { kind: "user", rpcId: sent[0].baseline.dshRequestId }, content: "same prompt" } } },
    { event: { type: "assistant/message", data: { message: { role: "assistant", content: "answer a" } } } },
  ];
  const inspect = (baseline) => adapter.inspect({ status: "working", transport: "dsh_http", sessionId: "same-session", ...baseline });
  assert.equal((await inspect(sent[0].baseline)).result.summary, "answer a");
  await assertDshReplyUnverified(inspect(sent[1].baseline));
});

test("DSH idle without a verifiable reply blocks queue until a later reply or verified failure", async (t) => {
  const dir = await makeTempDir(t);
  const sessionId = "session-aaaaaaaa-1111-2222-3333-444444444444";
  const requestId = "current-request";
  const user = { event: { type: "user/message", data: { role: "user", source: { kind: "user", rpcId: requestId }, content: "new question" } } };
  const answer = { event: { type: "assistant/message", data: { message: { role: "assistant", content: "new answer" } } } };
  let records = [];
  let failEvents = false;
  let prompts = 0;
  const okRpc = (value) => new Response(JSON.stringify({ type: "server-response", result: { ok: true, value } }), { status: 200 });
  const adapter = createDshAdapter({
    homeDir: dir, dshHome: path.join(dir, ".dsh"), env: {},
    probeServer: async () => ({ url: "http://127.0.0.1:41999", cookie: "test" }),
    fetchImpl: async (url) => {
      const method = String(url).split("/api/")[1];
      if (method === "session/state") return okRpc({ running: false, queue: [], pendingInput: [] });
      if (method === "session/events") { if (failEvents) throw new Error("read unavailable"); return okRpc({ records }); }
      if (method === "session/prompt") prompts += 1;
      return okRpc({});
    },
  });
  const hub = createAgentHub({ baseDir: path.join(dir, "hub"), homeDir: dir, defaultCwd: dir, providers: new Map([["dsh", adapter]]) });
  t.after(() => hub.close());
  const task = hub.store.createTask({ engine: "dsh", sessionId, transport: "dsh_http" });
  hub.store.updateTask(task.taskId, { dshBaselineKnown: true, dshBaselineHashes: [], dshExpectedUserHash: createHash("sha256").update("new question").digest("hex"), dshRequestId: requestId });
  const unresolved = await hub._refreshTask(task.taskId);
  assert.equal(unresolved.status, "input_required");
  assert.equal(unresolved.dshReplyUnverified, true);
  assert.equal(unresolved.result, undefined);
  const visible = await hub.getOrUpdateResult({ task_id: task.taskId });
  assert.equal(visible.task.issue, "DSH_REPLY_UNVERIFIED");
  const key = `session:dsh:${sessionId}`;
  const queued = hub.store.createTask({ engine: "dsh", sessionId, status: "queued", queuedDispatch: { queueKey: key, engine: "dsh", sessionId, deliveryKind: "notify", message: "queued followup" } });
  hub._enqueueToSessionQueue(key, queued.taskId);
  assert.equal(await hub._drainSessionQueue(key), false);
  assert.equal(hub.store.getTask(queued.taskId).status, "queued");
  assert.equal(prompts, 0, "uncertain completion must not dispatch a queued message");
  failEvents = true;
  assert.equal(await adapter.inspect(unresolved), null, "event read failures remain pending");
  failEvents = false;
  records = [{ type: "turn/start" }, user, answer, { event: { type: "turn/end", data: { reason: { kind: "error" } } } }];
  const failed = await adapter.inspect(unresolved);
  assert.equal(failed.status, "failed", "an identified failed turn must not be reported as success even with partial text");
  assert.equal(failed.result, undefined);
  records = [{ type: "turn/start" }, user, answer, { event: { type: "turn/end", data: { reason: { kind: "completed" } } } }];
  const resolved = await hub._refreshTask(task.taskId);
  assert.equal(resolved.status, "completed");
  assert.equal(resolved.result.summary, "new answer");
  assert.equal(resolved.dshReplyUnverified, false);
});

test("DSH HTTP captures a pre-send baseline and never reuses an earlier assistant reply", async (t) => {
  const dir = await makeTempDir(t);
  const oldUser = { event: { type: "user/message", data: { content: [{ type: "text", text: "old question" }] } } };
  const oldAssistant = { type: "assistant/message", message: { role: "assistant", content: "old answer" } };
  const newUser = { event: { type: "user/message", data: { content: [{ type: "text", text: "new question" }] } } };
  const newAssistant = { type: "assistant/message", message: { role: "assistant", content: "new answer" } };
  let records = [oldUser, oldAssistant];
  let failBaseline = false;
  let persisted = null;
  let promptSawBaseline = false;
  const okRpc = (value) => new Response(JSON.stringify({ type: "server-response", result: { ok: true, value } }), { status: 200 });
  const dsh = createDshAdapter({
    homeDir: dir,
    dshHome: path.join(dir, ".dsh"),
    env: {},
    probeServer: async () => ({ url: "http://127.0.0.1:41999", cookie: "dsh-auth-test=ok" }),
    fetchImpl: async (url, init) => {
      const method = String(url).split("/api/")[1] || "";
      if (method === "session/list") return okRpc({ items: [{ sessionId: "dsh-baseline-1" }] });
      if (method === "session/events") {
        if (failBaseline) throw new Error("events unavailable");
        return okRpc({ records });
      }
      if (method === "session/state") return okRpc({ running: false, queue: [], pendingInput: [] });
      if (method === "session/prompt") {
        promptSawBaseline = Boolean(persisted);
        assert.equal(JSON.parse(init.body).payload.args.request.requestId, persisted.dshRequestId);
        return okRpc({});
      }
      return okRpc({});
    },
  });
  const storeDir = path.join(dir, "store");
  const realStore = new AgentStore(storeDir, { homeDir: dir });
  const taskMeta = realStore.createTask({ engine: "dsh", sessionId: "dsh-baseline-1" });
  const store = { getTask(taskId) { return realStore.getTask(taskId); }, updateTask(taskId, patch) { persisted = { ...persisted, ...patch }; return realStore.updateTask(taskId, patch); } };
  const sent = await dsh.pushMessage({ targetId: "dsh-baseline-1", message: "new question", taskId: taskMeta.taskId, store });
  newUser.event.data.source = { kind: "user", rpcId: sent.baseline.dshRequestId };
  assert.equal(promptSawBaseline, true, "baseline must be persisted before sending");
  assert.equal(sent.baseline.dshBaselineKnown, true);
  const reloadedTask = new AgentStore(storeDir, { homeDir: dir }).getTask(taskMeta.taskId);
  assert.deepEqual(reloadedTask.dshBaselineHashes, sent.baseline.dshBaselineHashes);
  assert.equal(reloadedTask.dshExpectedUserHash, sent.baseline.dshExpectedUserHash);
  assert.equal(reloadedTask.dshRequestId, sent.baseline.dshRequestId);
  assert.equal(reloadedTask.sessionId, "dsh-baseline-1");
  assert.equal(reloadedTask.transport, "dsh_http");
  const task = { status: "working", transport: "dsh_http", sessionId: "dsh-baseline-1", ...sent.baseline };
  await assertDshReplyUnverified(dsh.inspect(task));
  records = [oldUser, oldAssistant, newUser];
  await assertDshReplyUnverified(dsh.inspect(task));
  records = [oldUser, { ...oldAssistant, message: { ...oldAssistant.message, content: "old answer still streaming" } }];
  await assertDshReplyUnverified(dsh.inspect(task), "older active turn must not be attributed to the queued send");
  records = [oldUser, oldAssistant, { type: "user/message", message: { role: "user", content: "other question" } }, newAssistant];
  await assertDshReplyUnverified(dsh.inspect(task), "another user's reply must not match this send");
  records = [oldUser, oldAssistant, newUser];
  records.push(newAssistant);
  assert.equal((await dsh.inspect(task)).result.summary, "new answer");
  const runtimeMessages = ["agent-instructions", "runtime-context", "skill-catalog", "time-context"].map((kind) => ({
    event: { type: "user/message", data: { role: "user", source: { kind }, content: [{ type: "text", text: "injected context" }] } },
  }));
  records = [oldUser, oldAssistant, newUser, ...runtimeMessages, newAssistant];
  assert.equal((await dsh.inspect(task)).result.summary, "new answer", "runtime context must not mask the user's prompt");
  records = [oldUser, oldAssistant, newUser, { event: { type: "user/message", data: { role: "user", source: { kind: "unknown" }, content: "other question" } } }, newAssistant];
  await assertDshReplyUnverified(dsh.inspect(task), "unknown message sources remain ambiguous");
  records = [newAssistant];
  await assertDshReplyUnverified(dsh.inspect(task), "missing baseline anchor must fail closed");
  records = [newUser, newAssistant];
  await assertDshReplyUnverified(dsh.inspect(task), "matching user without baseline anchor remains ambiguous");
  // A known empty baseline allows the first response, unlike an unavailable baseline.
  records = [];
  const emptyTaskMeta = realStore.createTask({ engine: "dsh", sessionId: "dsh-baseline-1" });
  const empty = await dsh.pushMessage({ targetId: "dsh-baseline-1", message: "new question", taskId: emptyTaskMeta.taskId, store });
  newUser.event.data.source = { kind: "user", rpcId: empty.baseline.dshRequestId };
  assert.equal(empty.baseline.dshBaselineKnown, true);
  assert.deepEqual(empty.baseline.dshBaselineHashes, []);
  records = [newUser, newAssistant];
  assert.equal((await dsh.inspect({ ...task, ...empty.baseline })).result.summary, "new answer");

  // A full 64-event window must contain a prior anchor or the result is ambiguous.
  records = Array.from({ length: 64 }, (_, seq) => ({ seq, type: "other/event" }));
  const windowTaskMeta = realStore.createTask({ engine: "dsh", sessionId: "dsh-baseline-1" });
  const windowed = await dsh.pushMessage({ targetId: "dsh-baseline-1", message: "new question", taskId: windowTaskMeta.taskId, store });
  newUser.event.data.source = { kind: "user", rpcId: windowed.baseline.dshRequestId };
  const windowTask = { ...task, ...windowed.baseline };
  records = [...records.slice(2), newUser, newAssistant];
  assert.equal((await dsh.inspect(windowTask)).result.summary, "new answer");
  records = [...Array.from({ length: 62 }, (_, seq) => ({ seq: seq + 1000, type: "other/event" })), newUser, newAssistant];
  await assertDshReplyUnverified(dsh.inspect(windowTask));

  // Identical messages without distinguishing metadata are ambiguous and must not reuse a reply.
  records = [oldUser, oldAssistant];
  const repeatTaskMeta = realStore.createTask({ engine: "dsh", sessionId: "dsh-baseline-1" });
  const repeat = await dsh.pushMessage({ targetId: "dsh-baseline-1", message: "old question", taskId: repeatTaskMeta.taskId, store });
  const repeatTask = { ...task, ...repeat.baseline };
  records = [oldUser, oldAssistant, structuredClone(oldUser), structuredClone(oldAssistant)];
  await assertDshReplyUnverified(dsh.inspect(repeatTask));
  records = [oldUser, oldAssistant, structuredClone(oldUser), newAssistant];
  await assertDshReplyUnverified(dsh.inspect(repeatTask));

  // Distinct event metadata permits repeated prompts and repeated or changed answers.
  const firstUser = { ...oldUser, seq: 1, time: 1 };
  const firstAnswer = { ...oldAssistant, seq: 2, time: 2 };
  records = [firstUser, firstAnswer];
  const identifiedTaskMeta = realStore.createTask({ engine: "dsh", sessionId: "dsh-baseline-1" });
  const identified = await dsh.pushMessage({ targetId: "dsh-baseline-1", message: "old question", taskId: identifiedTaskMeta.taskId, store });
  const identifiedTask = { ...task, ...identified.baseline };
  const identifiedUser = { ...oldUser, seq: 3, time: 3, event: { ...oldUser.event, data: { ...oldUser.event.data, source: { kind: "user", rpcId: identified.baseline.dshRequestId } } } };
  records = [firstUser, firstAnswer, identifiedUser, { ...oldAssistant, seq: 4, time: 4 }];
  assert.equal((await dsh.inspect(identifiedTask)).result.summary, "old answer");
  records[3] = { ...newAssistant, seq: 4, time: 4 };
  assert.equal((await dsh.inspect(identifiedTask)).result.summary, "new answer");
  failBaseline = true;
  persisted = null;
  const otherTask = realStore.createTask({ engine: "dsh", sessionId: "dsh-baseline-1" });
  const unknown = await dsh.pushMessage({ targetId: "dsh-baseline-1", message: "new question", taskId: otherTask.taskId, store });
  assert.equal(unknown.baseline.dshBaselineKnown, false);
  failBaseline = false;
  records = [newUser, newAssistant];
  await assertDshReplyUnverified(dsh.inspect({ ...task, ...unknown.baseline }));
});

test("DSH inspect unwraps nested session/events envelopes and requests wider history window for approvals and replies", async (t) => {
  const dir = await makeTempDir(t);
  let mode = "approval";
  const eventsRequests = [];

  const dsh = createDshAdapter({
    homeDir: dir,
    dshHome: path.join(dir, ".dsh"),
    env: {},
    probeServer: async () => ({ url: "http://127.0.0.1:41999", cookie: "dsh-auth-test=ok" }),
    fetchImpl: async (url, init = {}) => {
      const rpcName = String(url).split("/api/")[1] || "";
      const envelope = init.body ? JSON.parse(String(init.body)) : {};
      const args = envelope?.payload?.args || {};
      const okRpc = (value) =>
        new Response(JSON.stringify({ type: "server-response", result: { ok: true, value } }), { status: 200 });
      if (rpcName === "session/state") {
        if (mode === "approval") {
          return okRpc({ running: true, pendingInput: ["approval"], queue: [] });
        }
        return okRpc({ running: false, pendingInput: [], queue: [] });
      }
      if (rpcName === "session/events") {
        const maxMessages = args?.request?.maxMessages;
        eventsRequests.push({ mode, maxMessages });
        if (mode === "approval") {
          return okRpc({
            records: [
              {
                event: {
                  type: "approval/asked",
                  data: {
                    id: "apr_nested_1",
                    toolName: "bash",
                    command: "git status",
                    reason: "Inspect git working tree",
                  },
                },
              },
            ],
          });
        }
        if (mode === "completed_array") {
          const trailingEvents = Array.from({ length: 8 }, (_, idx) => ({
            event: { type: "tool/output", data: { step: idx + 1 } },
          }));
          return okRpc({
            records: [
              { type: "user/message", message: { role: "user", source: { rpcId: "nested-request" }, content: "nested prompt" } },
              {
                event: {
                  type: "assistant/message",
                  data: {
                    message: {
                      role: "assistant",
                      content: [{ type: "text", text: "DSH 嵌套信封正文已成功提取" }],
                    },
                  },
                },
              },
              ...trailingEvents,
            ],
          });
        }
        return okRpc({
          records: [
            { type: "user/message", message: { role: "user", source: { rpcId: "nested-request" }, content: "nested prompt" } },
            {
              event: {
                type: "assistant/message",
                data: {
                  message: {
                    role: "assistant",
                    content: "  字符串格式正文也能正常提取  ",
                  },
                },
              },
            },
          ],
        });
      }
      return okRpc({});
    },
  });

  const task = {
    taskId: "t_dsh_nested",
    status: "working",
    transport: "dsh_http",
    sessionId: "dsh-sess-nested-1",
    dshBaselineKnown: true,
    dshBaselineHashes: [],
    dshExpectedUserHash: createHash("sha256").update("nested prompt").digest("hex"),
    dshRequestId: "nested-request",
  };

  mode = "approval";
  const paused = await dsh.inspect(task);
  assert.equal(paused?.status, "input_required");
  assert.equal(paused?.inputRequests?.dsh_approval?.requestId, "apr_nested_1");
  assert.equal(paused?.inputRequests?.dsh_approval?.toolName, "bash");
  assert.equal(paused?.inputRequests?.dsh_approval?.command, "git status");
  assert.equal(paused?.inputRequests?.dsh_approval?.summary, "bash: git status");

  mode = "completed_array";
  const doneArray = await dsh.inspect(task);
  assert.equal(doneArray?.status, "completed");
  assert.equal(doneArray?.result?.summary, "DSH 嵌套信封正文已成功提取");

  mode = "completed_string";
  const doneString = await dsh.inspect(task);
  assert.equal(doneString?.status, "completed");
  assert.equal(doneString?.result?.summary, "字符串格式正文也能正常提取");

  assert.ok(
    eventsRequests.some((r) => r.mode === "approval" && r.maxMessages >= 16),
    "approval inspect should request maxMessages >= 16"
  );
  assert.ok(
    eventsRequests.some((r) => r.mode === "completed_array" && r.maxMessages >= 64),
    "completed inspect should request maxMessages >= 64"
  );
});

test("DSH does not retry accepted prompts after a lost acknowledgement", async (t) => {
  const dir = await makeTempDir(t);
  const deliveryStore = new AgentStore(path.join(dir, "delivery-store"), { homeDir: dir });
  const taskContext = () => ({ taskId: deliveryStore.createTask({ engine: "dsh" }).taskId, store: deliveryStore });
  const calls = [];
  let scenario = "lost";
  let cuaCalls = 0;
  const okRpc = (value) => new Response(JSON.stringify({ type: "server-response", result: { ok: true, value } }), { status: 200 });
  const dsh = createDshAdapter({
    homeDir: dir, dshHome: path.join(dir, ".dsh"), env: {}, findBin: () => "",
    probeServer: async () => ({ url: "http://127.0.0.1:41999", cookie: "test" }),
    cuaClient: { async callTool() { cuaCalls += 1; return { structuredContent: { windows: [] } }; } },
    fetchImpl: async (url, init) => {
      const method = String(url).split("/api/")[1];
      if (method === "session/list") return okRpc({ items: [{ sessionId: "same-session" }] });
      if (method === "session/create") return okRpc({ sessionId: "created-session" });
      if (method === "session/events") return okRpc({ records: [] });
      if (method === "session/prompt") {
        const request = JSON.parse(init.body).payload.args.request;
        calls.push(request.mode);
        if (scenario === "lost") throw new Error("connection reset after accept");
        if (scenario === "timeout") throw Object.assign(new Error("timed out after accept"), { name: "AbortError" });
        if (scenario === "invalid-mode" && request.mode === "steer") {
          return new Response(JSON.stringify({ type: "server-response", result: { ok: false, error: { code: "invalid_mode", message: "unsupported mode" } } }), { status: 200 });
        }
        if (scenario === "rejected" && request.mode === "steer") {
          return new Response(JSON.stringify({ type: "server-response", result: { ok: false, error: { code: "session/writer-held", message: "writer held" } } }), { status: 200 });
        }
        return okRpc({});
      }
      return okRpc({ items: [] });
    },
  });
  await assert.rejects(() => dsh.pushMessage({ targetId: "same-session", message: "hello", deliveryMode: "steer", allowCuaFallback: true, ...taskContext() }), (err) => err.issue === "delivery_outcome_unknown" && /connection reset/.test(err.message));
  assert.deepEqual(calls, ["steer"], "unknown steer outcome must not be resent to queue");
  assert.equal(cuaCalls, 0, "unknown steer outcome must not be resent through CUA");
  calls.length = 0;
  await assert.rejects(() => dsh.dispatch({ prompt: "hello", allowCuaFallback: true, ...taskContext() }), (err) => err.issue === "delivery_outcome_unknown" && /connection reset/.test(err.message));
  assert.deepEqual(calls, ["queue"]);
  assert.equal(cuaCalls, 0, "unknown initial dispatch outcome must not be resent through CUA");
  calls.length = 0;
  scenario = "timeout";
  await assert.rejects(() => dsh.pushMessage({ targetId: "same-session", message: "hello", deliveryMode: "steer", allowCuaFallback: true, ...taskContext() }), (err) => err.issue === "delivery_outcome_unknown" && /timed out/.test(err.message));
  assert.deepEqual(calls, ["steer"], "timeout after acceptance must not be retried");
  assert.equal(cuaCalls, 0);
  calls.length = 0;
  scenario = "invalid-mode";
  await assert.rejects(() => dsh.pushMessage({ targetId: "same-session", message: "hello", deliveryMode: "steer", allowCuaFallback: true, ...taskContext() }), (err) => err.issue === "delivery_outcome_unknown");
  assert.deepEqual(calls, ["steer"], "an unverified invalid_mode error must not trigger fallback");
  assert.equal(cuaCalls, 0);
  calls.length = 0;
  scenario = "rejected";
  await assert.rejects(() => dsh.pushMessage({ targetId: "same-session", message: "hello", deliveryMode: "steer", allowCuaFallback: true, ...taskContext() }), (err) => err.issue === "delivery_outcome_unknown");
  assert.deepEqual(calls, ["steer"], "writer-held on an unverified peer version must not trigger fallback");
  assert.equal(cuaCalls, 0);
  calls.length = 0;
  scenario = "lost";
  let savedTask = { taskId: "task", status: "working" };
  const brokenLog = { getTask() { return savedTask; }, updateTask(_id, patch) { savedTask = { ...savedTask, ...patch }; return savedTask; }, appendTaskOutput() { throw Object.assign(new Error("disk unavailable"), { code: "EIO" }); } };
  await assert.rejects(() => dsh.pushMessage({ targetId: "same-session", message: "hello", deliveryMode: "steer", taskId: "task", store: brokenLog, allowCuaFallback: true }), (err) => err.issue === "delivery_outcome_unknown");
  assert.deepEqual(calls, ["steer"], "log failure must not mask the unknown result or trigger a resend");
  assert.equal(cuaCalls, 0);
  calls.length = 0;
  await assert.rejects(() => dsh.dispatch({ prompt: "hello", taskId: "task", store: brokenLog, allowCuaFallback: true }), (err) => err.issue === "delivery_outcome_unknown");
  assert.deepEqual(calls, ["queue"]);
  assert.equal(cuaCalls, 0);
  calls.length = 0;
  const brokenBaseline = { getTask() { return { taskId: "task", status: "working" }; }, updateTask() { throw Object.assign(new Error("disk full"), { code: "EIO" }); }, appendTaskOutput() { throw new Error("disk full"); } };
  await assert.rejects(() => dsh.pushMessage({ targetId: "same-session", message: "hello", taskId: "task", store: brokenBaseline, allowCuaFallback: true }), (err) => err.issue === "delivery_persistence_failed");
  await assert.rejects(() => dsh.dispatch({ prompt: "hello", taskId: "task", store: brokenBaseline, allowCuaFallback: true }), (err) => err.issue === "delivery_persistence_failed");
  assert.deepEqual(calls, [], "baseline write failure must stop all delivery attempts");
  assert.equal(cuaCalls, 0);
  scenario = "success";
  let updates = 0;
  savedTask = { taskId: "task", status: "working" };
  const failAfterAck = { getTask() { return savedTask; }, updateTask(_id, patch) { if (++updates > 1) throw Object.assign(new Error("disk full"), { code: "EIO" }); savedTask = { ...savedTask, ...patch }; return savedTask; }, appendTaskOutput() { throw new Error("disk full"); } };
  await assert.rejects(() => dsh.pushMessage({ targetId: "same-session", message: "hello", taskId: "task", store: failAfterAck, allowCuaFallback: true }), (err) => err.issue === "delivery_outcome_unknown");
  assert.deepEqual(calls, ["queue"], "post-acceptance state failure must not resend");
  assert.equal(cuaCalls, 0);
});

test("DSH refuses sends when task state is missing terminal or cannot be read back", async (t) => {
  const dir = await makeTempDir(t);
  const realStore = new AgentStore(path.join(dir, "store"), { homeDir: dir });
  const sent = [];
  const okRpc = (value) => new Response(JSON.stringify({ type: "server-response", result: { ok: true, value } }), { status: 200 });
  const adapter = createDshAdapter({
    homeDir: dir, dshHome: path.join(dir, ".dsh"), env: {}, findBin: () => "",
    probeServer: async () => ({ url: "http://127.0.0.1:41999", cookie: "test" }),
    fetchImpl: async (url) => {
      const method = String(url).split("/api/")[1];
      if (method === "session/list") return okRpc({ items: [{ sessionId: "same-session" }] });
      if (method === "session/create") return okRpc({ sessionId: "new-session" });
      if (method === "session/events") return okRpc({ records: [] });
      if (method === "session/prompt") { sent.push(method); return okRpc({}); }
      return okRpc({});
    },
  });
  for (const scenario of ["missing", "terminal", "null-update", "stale-read"]) {
    const task = realStore.createTask({ engine: "dsh" });
    if (scenario === "terminal") realStore.updateTask(task.taskId, { status: "completed" });
    const taskId = scenario === "missing" ? "missing-task" : task.taskId;
    let reads = 0;
    const store = {
      getTask(id) {
        const record = realStore.getTask(id);
        reads += 1;
        return scenario === "stale-read" && reads > 1 && record ? { ...record, dshRequestId: "wrong-request" } : record;
      },
      updateTask(id, patch) { return scenario === "null-update" ? null : realStore.updateTask(id, patch); },
    };
    await assert.rejects(() => adapter.pushMessage({ targetId: "same-session", message: "hello", taskId, store, allowCuaFallback: true }), (err) => err.issue === "delivery_persistence_failed", scenario);
    reads = 0;
    await assert.rejects(() => adapter.dispatch({ prompt: "hello", taskId, store, allowCuaFallback: true }), (err) => err.issue === "delivery_persistence_failed", scenario);
  }
  await assert.rejects(() => adapter.pushMessage({ targetId: "same-session", message: "without task", allowCuaFallback: true }), (err) => err.issue === "delivery_persistence_failed");
  await assert.rejects(() => adapter.dispatch({ prompt: "without task", allowCuaFallback: true }), (err) => err.issue === "delivery_persistence_failed");
  assert.deepEqual(sent, [], "no prompt may be sent without verified task state");
});

test("DSH direct notifications create and verify a persistent task before sending", async (t) => {
  const dir = await makeTempDir(t);
  let prompts = 0;
  const okRpc = (value) => new Response(JSON.stringify({ type: "server-response", result: { ok: true, value } }), { status: 200 });
  const adapter = createDshAdapter({
    homeDir: dir, dshHome: path.join(dir, ".dsh"), env: {}, findBin: () => "",
    probeServer: async () => ({ url: "http://127.0.0.1:41999", cookie: "test" }),
    fetchImpl: async (url) => {
      const method = String(url).split("/api/")[1];
      if (method === "session/list") return okRpc({ items: [{ sessionId: "session-aaaaaaaa-1111-2222-3333-444444444444" }] });
      if (method === "session/events") return okRpc({ records: [] });
      if (method === "session/prompt") { prompts += 1; return okRpc({}); }
      return okRpc({});
    },
  });
  const provider = { probe: () => ({ engine: "dsh", available: true, supportsPush: true, foregroundPush: true }), pushMessage: adapter.pushMessage.bind(adapter), async getSessionStatus() { return { status: "idle", busy: false }; } };
  const hub = createAgentHub({ baseDir: path.join(dir, "hub"), homeDir: dir, defaultCwd: dir, providers: new Map([["dsh", provider]]) });
  t.after(() => hub.close());
  await hub.registerAgent({ agent_id: "worker", engine: "dsh", target_id: "session-aaaaaaaa-1111-2222-3333-444444444444", delivery_mode: "push" });
  const result = await hub.notifyOrInbox({ action: "send", to_agent: "worker", message: "hello" });
  assert.equal(result.delivery, "push");
  assert.equal(prompts, 1);
  const task = hub.store.getTask(result.task?.taskId);
  assert.equal(task?.sessionId, "session-aaaaaaaa-1111-2222-3333-444444444444");
  assert.ok(task?.dshRequestId);
  assert.equal(task?.dshBaselineKnown, true);

  const blockedHub = createAgentHub({ baseDir: path.join(dir, "blocked-hub"), homeDir: dir, defaultCwd: dir, providers: new Map([["dsh", provider]]) });
  t.after(() => blockedHub.close());
  await blockedHub.registerAgent({ agent_id: "blocked", engine: "dsh", target_id: "session-aaaaaaaa-1111-2222-3333-444444444444", delivery_mode: "push" });
  blockedHub.store.createTask = () => null;
  await assert.rejects(() => blockedHub.notifyOrInbox({ action: "send", to_agent: "blocked", message: "not sent" }), (err) => err.issue === "delivery_persistence_failed");
  assert.equal(prompts, 1);
  assert.equal(blockedHub.store.readInbox("blocked", { includeRead: true }).totalCount, 0);
});

test("agent notification does not enqueue an unknown DSH delivery for later replay", async (t) => {
  const dir = await makeTempDir(t);
  let pushes = 0;
  let steers = 0;
  let issue = "delivery_outcome_unknown";
  const provider = {
    probe: () => ({ engine: "dsh", available: true, supportsPush: true, foregroundPush: true }),
    async getSessionStatus() { return { status: "busy", busy: true }; },
    async steer() {
      steers += 1;
      throw Object.assign(new Error("steer status unknown"), { issue });
    },
    async pushMessage() {
      pushes += 1;
      throw Object.assign(new Error("delivery status unknown"), { issue });
    },
  };
  const hub = createAgentHub({ baseDir: path.join(dir, "hub"), homeDir: dir, defaultCwd: dir, providers: new Map([["dsh", provider]]) });
  await hub.registerAgent({ agent_id: "worker", engine: "dsh", target_id: "session-aaaaaaaa-1111-2222-3333-444444444444", delivery_mode: "push" });
  await assert.rejects(() => hub.notifyOrInbox({ action: "send", to_agent: "worker", message: "hello" }), (err) => err.issue === "delivery_outcome_unknown");
  assert.equal(pushes, 1);
  assert.equal(hub.store.readInbox("worker", { includeRead: true }).totalCount, 0);
  for (const task of hub.store.listTasks({ limit: 20 })) hub.store.updateTask(task.taskId, { status: "completed" });
  await assert.rejects(() => hub.notifyOrInbox({ action: "send", to_agent: "worker", message: "steer", delivery_mode: "steer" }), (err) => err.issue === "delivery_outcome_unknown");
  assert.equal(steers, 1);
  assert.equal(pushes, 1);
  assert.equal(hub.store.readInbox("worker", { includeRead: true }).totalCount, 0);
  for (const task of hub.store.listTasks({ limit: 20 })) hub.store.updateTask(task.taskId, { status: "completed" });
  issue = "delivery_persistence_failed";
  await assert.rejects(() => hub.notifyOrInbox({ action: "send", to_agent: "worker", message: "preflight" }), (err) => err.issue === "delivery_persistence_failed");
  assert.equal(pushes, 2);
  assert.equal(hub.store.readInbox("worker", { includeRead: true }).totalCount, 0);
  issue = "delivery_outcome_unknown";
  const updateTask = hub.store.updateTask.bind(hub.store);
  hub.store.updateTask = (id, patch) => {
    if (patch.status === "input_required") throw Object.assign(new Error("disk unavailable"), { code: "EIO" });
    return updateTask(id, patch);
  };
  await assert.rejects(() => hub.dispatchTask({ target: "worker", prompt: "steer task", delivery_mode: "steer" }), (err) => err.issue === "delivery_outcome_unknown");
  assert.equal(steers, 2);
  assert.equal(pushes, 2);
  assert.equal(hub.store.listTasks({ limit: 20 }).filter((task) => task.status === "queued").length, 0);
});

test("Issue #58: DSH provider surfaces dsh_http RPC errors and honors headless/allowCuaFallback without silently falling back to CUA", async (t) => {
  const dir = await makeTempDir(t);
  let cuaCallCount = 0;
  const mockCua = {
    async callTool(name) {
      cuaCallCount += 1;
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [{ window_id: 901, pid: 8888, app_name: "DeepSeek Harness", title: "DSH", is_on_screen: true }],
          },
        };
      }
      return { structuredContent: { ok: false, error: "foreground_unavailable" } };
    },
  };

  let serverOnline = true;
  const dsh = createDshAdapter({
    homeDir: dir,
    dshHome: path.join(dir, ".dsh"),
    env: {},
    findBin: () => "",
    probeServer: async () => (serverOnline ? { url: "http://127.0.0.1:41999", cookie: "dsh-auth-test=ok" } : null),
    cuaClient: mockCua,
    fetchImpl: async (url) => {
      const rpcName = String(url).split("/api/")[1] || "";
      if (rpcName === "session/create") {
        return new Response(
          JSON.stringify({ type: "server-response", result: { ok: false, error: { message: "model quota exceeded on dsh_http" } } }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ type: "server-response", result: { ok: true, value: { items: [] } } }),
        { status: 200 }
      );
    },
  });

  // 1. Online dsh_http RPC error must surface real error instead of silently invoking CUA
  await assert.rejects(
    () => dsh.dispatch({ prompt: "hello", cwd: dir }),
    (err) => err?.code === "DSH_HTTP_RPC_FAILED" && /model quota exceeded on dsh_http/i.test(err?.message || "")
  );
  assert.equal(cuaCallCount, 0, "dispatch must not silently fall back to CUA when dsh_http RPC fails");

  await assert.rejects(
    () => dsh.dispatch({ prompt: "hello", cwd: dir, headless: true }),
    (err) => err?.code === "DSH_HTTP_RPC_FAILED" && /model quota exceeded on dsh_http/i.test(err?.message || "")
  );
  assert.equal(cuaCallCount, 0, "headless dispatch must never invoke CUA");

  await assert.rejects(
    () => dsh.pushMessage({ message: "follow up", cwd: dir, headless: true }),
    (err) => err?.code === "DSH_HTTP_RPC_FAILED" && /model quota exceeded on dsh_http/i.test(err?.message || "")
  );
  assert.equal(cuaCallCount, 0, "headless pushMessage must never invoke CUA");

  // 2. When dsh_http is offline and headless=true or allowCuaFallback=false, CUA must stay disabled
  serverOnline = false;
  await assert.rejects(
    () => dsh.dispatch({ prompt: "hello", cwd: dir, headless: true }),
    /CUA fallback is disabled/i
  );
  await assert.rejects(
    () => dsh.dispatch({ prompt: "hello", cwd: dir, allowCuaFallback: false }),
    /CUA fallback is disabled/i
  );
  assert.equal(cuaCallCount, 0, "offline headless/allowCuaFallback=false must not touch CUA");
});

test("Codex desktop wake closes creator, queues once, tracks receipts and refuses unconfirmed cancellation", async (t) => {
  const { createDesktopDispatch, DESKTOP_WAKE } = await import("../../src/agents/providers/codex-desktop.js");
  const dir = await makeTempDir(t);
  const threadId = "11111111-1111-1111-1111-111111111111";
  const trace = [];
  let queued, turn = null, deleted = false;
  const desktop = createDesktopDispatch({
    platform: "win32", homeDir: os.homedir(), env: {}, findBin: () => "codex",
    online: async () => true,
    read: () => turn,
    wake: async (id) => {
      assert.equal(id, threadId);
      trace.push("wake");
    },
    server: async (opts, fn) => {
      trace.push("open");
      try {
        return await fn({
          async request(method, params) {
            if (method === "thread/queue/add" && !params.threadId) {
              throw Object.assign(new Error("missing field 'threadId'"), { code: -32600 });
            }
            trace.push(method);
            if (method === "thread/start") return { thread: { id: threadId } };
            if (method === "thread/name/set") return {};
            if (method === "thread/queue/add") {
              assert.equal(params.input[0].text, "once");
              queued = { id: "q1", clientUserMessageId: params.clientUserMessageId };
              return { queuedSubmission: queued };
            }
            if (method === "thread/queue/list") return { data: [queued] };
            if (method === "thread/queue/delete") return { deleted };
            throw new Error("thread not found");
          },
        });
      } finally {
        trace.push("close");
      }
    },
  });
  const provider = { name: "codex", inspect: desktop.inspect, cancel: desktop.cancel };
  const hub = createAgentHub({ baseDir: dir, providers: new Map([["codex", provider]]) });
  t.after(() => hub.close());
  const { taskId } = hub.store.createTask({ engine: "codex", prompt: "once" });
  const res = await desktop.dispatch({ prompt: "once", cwd: dir, title: "check", taskId, store: hub.store });
  assert.equal(res.transport, DESKTOP_WAKE);
  assert.deepEqual(trace, ["open", "thread/start", "thread/name/set", "close", "open", "thread/queue/add", "close", "wake"]);
  const meta = hub.store.getTask(taskId);
  assert.equal(meta.desktopMessageId, queued.clientUserMessageId);
  assert.equal((await desktop.cancel({ ...meta, desktopQueueId: "other" })).ok, false);
  assert.equal((await desktop.cancel(meta)).ok, false);
  turn = { status: "inProgress", id: "turn1" };
  const cancel = await hub.getOrUpdateResult({ task_id: taskId, action: "cancel" });
  assert.equal(cancel.ok, false);
  assert.match(cancel.warnings[0], /original Codex client owns this turn/);
  assert.equal(cancel.task.status, "working");
  assert.ok(trace.includes("turn/interrupt"));
  turn = { status: "completed", text: "final reply" };
  const done = await hub.getOrUpdateResult({ task_id: taskId });
  assert.equal(done.task.result.summary, "final reply");
  assert.equal(done.output.text, "final reply");
  assert.equal((await hub.getOrUpdateResult({ task_id: taskId })).output.text, "final reply");
  turn = { status: "failed", error: "actual error" };
  assert.equal((await desktop.inspect(meta)).error.message, "actual error");
  turn = { status: "interrupted" };
  assert.equal((await desktop.inspect(meta)).status, "cancelled");
  turn = null;
  deleted = true;
  assert.equal((await desktop.cancel(meta)).ok, true);
  assert.match((await desktop.inspect({ ...meta, desktopQueuedAt: 0 })).error.message, /Removed from queue/);
});

test("Codex desktop dispatch gates unsupported clients and never replays uncertain submissions", async () => {
  const { createDesktopDispatch, wakeDesktopThread } = await import("../../src/agents/providers/codex-desktop.js");
  const args = { cwd: os.homedir(), prompt: "hello", title: "name" };
  const base = {
    homeDir: os.homedir(), env: {}, platform: "darwin", findBin: () => "codex",
    read: () => null, online: async () => true,
  };
  for (const [overrides, reason] of [
    [{ platform: "linux" }, "unsupported_platform"],
    [{ online: async () => false }, "desktop_offline"],
    [{ read: () => { throw new Error("missing"); } }, "desktop_history_unavailable"],
    [{ env: { CODEX_HOME: "/isolated" } }, "custom_codex_home"],
    [{ server: async (_, fn) => fn({ request: async () => { throw new Error("unknown method"); } }) }, "queue_unsupported"],
  ]) {
    const result = await createDesktopDispatch({ ...base, ...overrides }).dispatch(args);
    assert.equal(result.fallbackReason, reason);
  }
  let delivered = 0, woken = 0;
  const desktop = createDesktopDispatch({
    ...base,
    server: async (_, fn) => fn({
      async request(method, params) {
        if (method === "thread/start") return { thread: { id: "01234567-89ab-cdef-0123-456789abcdef" } };
        if (method === "thread/name/set") return {};
        assert.equal(method, "thread/queue/add");
        if (!params.threadId) throw Object.assign(new Error("missing field 'threadId'"), { code: -32600 });
        delivered++;
        throw new Error("response timeout");
      },
    }),
    wake: async () => { woken++; throw new Error("wake failed"); },
  });
  const result = await desktop.dispatch(args);
  assert.equal(result.status, "working");
  assert.equal(result.delivered, false);
  assert.equal(delivered, 1);
  assert.equal(woken, 1);
  await assert.rejects(wakeDesktopThread("other/path", "win32"), /Invalid Codex/);
});

test("Codex desktop receipt matches message id even when a later turn finished", async (t) => {
  const { readDesktopTurn } = await import("../../src/agents/providers/codex-desktop.js");
  const { DatabaseSync } = await import("node:sqlite");
  const dir = await makeTempDir(t);
  const db = new DatabaseSync(path.join(dir, "thread_history_1.sqlite"));
  try {
    db.exec("CREATE TABLE thread_turns(thread_id,turn_id,status,error_json)");
    db.exec("CREATE TABLE thread_items(thread_id,turn_id,item_type,item_json,rollout_ordinal)");
    const add = db.prepare("INSERT INTO thread_items VALUES('s',?,?,?,?)");
    for (const id of ["first", "second"]) {
      db.prepare("INSERT INTO thread_turns VALUES ('s',?,'completed',NULL)").run(id);
      add.run(id, "userMessage", JSON.stringify({ clientId: id }), 1);
      add.run(id, "agentMessage", JSON.stringify({ phase: "final_answer", text: id }), 2);
      add.run(id, "agentMessage", JSON.stringify({ phase: "commentary", text: "ignore" }), 3);
    }
  } finally {
    db.close();
  }
  assert.equal(readDesktopTurn(dir, "s", "first").text, "first");
  assert.equal(readDesktopTurn(dir, "s", "absent"), null);
});

test("Codex desktop recovery follows the saved receipt and never interrupts on queue timeout", async (t) => {
  const { createDesktopDispatch, DESKTOP_WAKE } = await import("../../src/agents/providers/codex-desktop.js");
  const dir = await makeTempDir(t);
  let turn = null;
  const requests = [];
  const desktop = createDesktopDispatch({
    homeDir: dir, env: {}, findBin: () => "codex", read: () => turn,
    server: async (_, fn) => {
      turn = { id: "our-turn", status: "inProgress" };
      return fn({ request: async (method) => requests.push(method) });
    },
  });
  const options = {
    baseDir: dir, homeDir: dir, providers: new Map([["codex", { name: "codex", inspect: desktop.inspect }]]),
  };
  const first = createAgentHub(options);
  const task = first.store.createTask({ engine: "codex", sessionId: "s", transport: DESKTOP_WAKE });
  const saved = first.store.updateTask(task.taskId, {
    desktopQueuedAt: Date.now() - 100000, desktopMessageId: "our-message", desktopQueueId: "q",
  });
  await first.close();
  assert.equal(await desktop.inspect(saved), null);
  assert.deepEqual(requests, []);
  turn = { id: "our-turn", status: "completed", text: "recovered" };
  const resumed = createAgentHub(options);
  t.after(() => resumed.close());
  await resumed._tickBackgroundTasks();
  assert.equal(resumed.store.getTask(task.taskId).status, "completed");
  assert.equal(resumed.store.readTaskOutput(task.taskId).text, "recovered");
  assert.deepEqual(requests, []);
});

test("Codex queued follow-up reactivates the loaded VS Code Codex client before timing out", async () => {
  const { createDesktopDispatch } = await import("../../src/agents/providers/codex-desktop.js");
  let turn = null;
  const wakeCalls = [];
  const desktop = createDesktopDispatch({
    platform: "win32",
    homeDir: os.homedir(),
    env: {},
    findBin: () => "codex",
    online: async () => false,
    vscodeOnline: async () => true,
    read: () => turn,
    wakeVSCode: async (sessionId, platform) => {
      wakeCalls.push({ sessionId, platform });
      return true;
    },
  });
  const task = {
    taskId: "tsk-vscode-wake",
    sessionId: "11111111-1111-1111-1111-111111111111",
    desktopMessageId: "client-message-1",
    desktopQueueId: "queue-1",
    desktopQueuedAt: Date.now() - 20_000,
    createdAt: new Date(Date.now() - 20_000).toISOString(),
    ttlMs: 3_600_000,
  };

  const wakeResult = await desktop.inspect(task);
  assert.equal(wakeResult.desktopVSCodeWakeStatus, "requested");
  assert.ok(wakeResult.desktopVSCodeWakeAttemptedAt > 0);
  assert.deepEqual(wakeCalls, [{ sessionId: task.sessionId, platform: "win32" }]);
  assert.equal(await desktop.inspect(task), null);
  assert.equal(wakeCalls.length, 1, "VS Code wake must be attempted only once per queued task");

  turn = { id: "vscode-turn-1", status: "inProgress" };
  assert.deepEqual(await desktop.inspect(task), {
    desktopTurnId: "vscode-turn-1",
    statusMessage: "Running in Codex Desktop",
    remoteStopSupported: false,
  });
});

test("Windows verbatim prefix stripping, SemVer Codex binary ranking, and active-writer desktop queue handoff", async (t) => {
  const { spawn } = await import("node:child_process");
  const { stripWindowsVerbatimPrefix, expandHome, createRuntimeConfig } = await import("../../src/core/config.js");
  const {
    resolveCwdPath,
    compareCliSemver,
    pickNewestCodexBin,
  } = await import("../../src/agents/providers/bin-resolve.js");
  const { extractCodexHeadMeta } = await import("../../src/ui/sessions/codex.js");
  const { createDesktopDispatch, DESKTOP_WAKE } = await import("../../src/agents/providers/codex-desktop.js");

  const dir = await makeTempDir(t);
  const projDir = path.join(dir, "proj-verbatim");
  await mkdir(projDir, { recursive: true });

  // 1. Verbatim prefix stripping across config, resolveAllowedPath, resolveCwdPath, and Codex rollout metadata
  assert.equal(stripWindowsVerbatimPrefix("\\\\?\\C:\\Users\\alice\\repo"), "C:\\Users\\alice\\repo");
  assert.equal(stripWindowsVerbatimPrefix("\\\\?\\UNC\\srv\\share\\repo"), "\\\\srv\\share\\repo");
  assert.equal(expandHome("\\\\?\\C:\\Users\\alice\\repo"), "C:\\Users\\alice\\repo");
  if (process.platform === "win32") {
    const verbatimProj = `\\\\?\\${projDir}`;
    assert.equal(resolveCwdPath(verbatimProj).startsWith("\\\\?\\"), false);
    const cfg = createRuntimeConfig({ env: { LOCAL_CONTROL_ROOTS: dir, SECRET_KEY: "test-key" }, cwd: dir });
    const allowed = await cfg.resolveAllowedPath(verbatimProj);
    assert.equal(allowed.startsWith("\\\\?\\"), false);
  }
  const fakeRollout = path.join(dir, "rollout-2026-12-18T16-00-00-01234567-89ab-cdef-0123-456789abcdef.jsonl");
  await writeFile(
    fakeRollout,
    JSON.stringify({
      type: "session_meta",
      payload: { id: "01234567-89ab-cdef-0123-456789abcdef", cwd: "\\\\?\\C:\\Users\\alice\\repo" },
    }) + "\n",
    "utf8"
  );
  const head = extractCodexHeadMeta(fakeRollout, path.basename(fakeRollout));
  assert.equal(head.cwd, "C:\\Users\\alice\\repo");

  // 2. SemVer comparison & pickNewestCodexBin prefer newer bundled 0.177.4 over stale PATH 0.173.0-alpha.4.1
  assert.ok(compareCliSemver("0.177.4", "0.173.0-alpha.4.1") > 0);
  assert.ok(compareCliSemver("0.177.4", "0.177.4-alpha.1") > 0);
  const oldBin = path.join(dir, "old-codex.exe");
  const newBin = path.join(dir, "new-codex.exe");
  await writeFile(oldBin, "old", "utf8");
  await writeFile(newBin, "new", "utf8");
  const upgraded = pickNewestCodexBin(
    { path: oldBin, onPath: true, source: "path" },
    [newBin],
    {
      probeVersionFn: (p) => (p === newBin ? { major: 0, minor: 177, patch: 4, prerelease: [] } : { major: 0, minor: 173, patch: 0, prerelease: ["alpha", "4", "1"] }),
    }
  );
  assert.equal(upgraded.path, newBin);
  assert.equal(upgraded.source, "host_bundled_newer");
  const unchanged = pickNewestCodexBin(
    { path: oldBin, onPath: true, source: "path" },
    [newBin],
    { probeVersionFn: (p) => (p === newBin ? null : { major: 0, minor: 173, patch: 0, prerelease: [] }) }
  );
  assert.equal(unchanged.path, oldBin);
  const launchableFallback = pickNewestCodexBin(
    { path: oldBin, onPath: true, source: "path" },
    [newBin],
    { probeVersionFn: (p, options) => {
      if (p === oldBin) options.onProbeError({ code: "EPERM" });
      return p === newBin ? { major: 0, minor: 180, patch: 0, prerelease: ["alpha", "5"] } : null;
    } }
  );
  assert.equal(launchableFallback.path, newBin);
  assert.equal(launchableFallback.source, "host_bundled_verified");
  const keepsUnversionedWrapper = pickNewestCodexBin(
    { path: oldBin, onPath: true, source: "path" },
    [newBin],
    { probeVersionFn: (p) => (p === newBin ? { major: 0, minor: 180, patch: 0, prerelease: [] } : null) }
  );
  assert.equal(keepsUnversionedWrapper.path, oldBin);
  const keepsTimedOutWrapper = pickNewestCodexBin(
    { path: oldBin, onPath: true, source: "path" },
    [newBin],
    { probeVersionFn: (p, options) => {
      if (p === oldBin) options.onProbeError({ code: "ETIMEDOUT" });
      return p === newBin ? { major: 0, minor: 180, patch: 0, prerelease: [] } : null;
    } }
  );
  assert.equal(keepsTimedOutWrapper.path, oldBin);

  // 3. codex-rpc surfaces CODEX_ACTIVE_WRITER instead of misleading "thread not found" and pushMessage queues to desktop
  const threadUuid = "01234567-89ab-cdef-0123-456789abcdef";
  const mockActiveWriterJs = path.join(dir, "mock-active-writer-codex.mjs");
  await writeFile(
    mockActiveWriterJs,
    [
      "import readline from 'node:readline';",
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      "rl.on('line', (line) => {",
      "  const t = line.trim(); if (!t) return;",
      "  const msg = JSON.parse(t);",
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'Codex/0.177.4' } }) + '\\n');",
      "  } else if (msg.method === 'thread/resume') {",
      "    process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: `thread ${msg.params.threadId} already has an active writer` } }) + '\\n');",
      "  } else if (msg.method === 'turn/start') {",
      "    process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: `thread not found: ${msg.params.threadId}` } }) + '\\n');",
      "  }",
      "});",
    ].join("\n"),
    "utf8"
  );
  const queuedTrace = [];
  let desktopTurn = null;
  const desktop = createDesktopDispatch({
    homeDir: os.homedir(),
    env: {},
    platform: "win32",
    findBin: () => mockActiveWriterJs,
    online: async () => true,
    read: () => desktopTurn,
    server: async (_, fn) =>
      fn({
        async request(method, params) {
          if (method === "thread/queue/add" && !params.threadId) {
            throw Object.assign(new Error("missing field 'threadId'"), { code: -32600 });
          }
          queuedTrace.push({ method, threadId: params.threadId, text: params.input?.[0]?.text || "" });
          return { queuedSubmission: { id: "q_live_1" } };
        },
      }),
    wake: async (tid) => {
      queuedTrace.push({ method: "wake", threadId: tid });
    },
  });
  await mkdir(path.join(dir, ".codex"), { recursive: true });
  await writeFile(path.join(dir, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "tok" } }), "utf8");
  const codex = createCodexAdapter({
    findBin: () => mockActiveWriterJs,
    homeDir: dir,
    env: {},
    appServer: true,
    desktopDispatch: desktop,
    spawnAppServer: ({ cwd, env }) =>
      spawn(process.execPath, [mockActiveWriterJs], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: projDir,
    homeDir: dir,
    providers: new Map([["codex", codex]]),
  });
  t.after(() => hub.close());

  const pushed = await hub.dispatchTask({
    target: `codex:${threadUuid}`,
    prompt: "Direct reply to open desktop session",
    cwd: projDir,
  });
  assert.equal(pushed.transport, DESKTOP_WAKE);
  assert.equal(pushed.task.sessionId, threadUuid);
  assert.equal(queuedTrace.length, 2);
  assert.equal(queuedTrace[0].method, "thread/queue/add");
  assert.equal(queuedTrace[0].threadId, threadUuid);
  assert.match(queuedTrace[0].text, /Direct reply to open desktop session/);
  assert.deepEqual(queuedTrace[1], { method: "wake", threadId: threadUuid });
  desktopTurn = { id: "turn_live_1", status: "completed", text: "LIVE_DESKTOP_ACK" };
  const result = await hub.getOrUpdateResult({ task_id: pushed.task.taskId });
  assert.equal(result.task.status, "completed");
  assert.equal(result.task.result.summary, "LIVE_DESKTOP_ACK");

  // When desktop queue is unavailable, surface honest "already has an active writer" instead of lying "thread not found"
  const offlineDesktop = createDesktopDispatch({
    homeDir: os.homedir(),
    env: {},
    platform: "linux",
    findBin: () => mockActiveWriterJs,
    online: async () => false,
    read: () => null,
  });
  const codexOffline = createCodexAdapter({
    findBin: () => mockActiveWriterJs,
    homeDir: dir,
    env: {},
    appServer: true,
    desktopDispatch: offlineDesktop,
    spawnAppServer: ({ cwd, env }) =>
      spawn(process.execPath, [mockActiveWriterJs], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });
  t.after(() => codexOffline.close());
  await assert.rejects(
    codexOffline.pushMessage({ targetId: threadUuid, message: "ping", cwd: projDir }),
    /already has an active writer/i
  );

  // 4. steer() on an active Codex Desktop thread (not in local codexRpc activeRuns) queues via desktop.pushExisting + wake
  queuedTrace.length = 0;
  const steerTask = hub.store.createTask({
    engine: "codex",
    sessionId: threadUuid,
    prompt: "Steer running desktop turn",
    cwd: projDir,
  });
  const steered = await codex.steer({
    targetId: threadUuid,
    message: "Steer running desktop turn",
    cwd: projDir,
    taskId: steerTask.taskId,
    store: hub.store,
  });
  assert.equal(steered.delivered, true);
  assert.equal(steered.queued, true);
  assert.equal(steered.steered, false);
  assert.equal(steered.steerStrategy, "codex_desktop_queue");
  assert.equal(steered.transport, DESKTOP_WAKE);
  assert.equal(queuedTrace.length, 2);
  assert.equal(queuedTrace[0].method, "thread/queue/add");
  assert.equal(queuedTrace[0].threadId, threadUuid);
  assert.match(queuedTrace[0].text, /Steer running desktop turn/);
  assert.deepEqual(queuedTrace[1], { method: "wake", threadId: threadUuid });

  // When desktop queue is offline, steer() honestly reports unsupported instead of throwing or silently losing the message
  const offlineSteer = await codexOffline.steer({
    targetId: threadUuid,
    message: "steer offline",
    cwd: projDir,
  });
  assert.equal(offlineSteer.supported, false);
  assert.equal(offlineSteer.reason, "unsupported_platform");
});

test("Issue #62: mintDshAuthCookie caches per (authority, secret), renews near expiry, and retries once on 401/403", async () => {
  const secretA = Buffer.alloc(32, 0x11);
  const secretB = Buffer.alloc(32, 0x22);
  const t0 = 1_750_000_000_000;

  const c1 = mintDshAuthCookie("127.0.0.1:19191", secretA, t0);
  const c2 = mintDshAuthCookie("127.0.0.1:19191", secretA, t0 + 60_000);
  assert.equal(c1, c2);

  const cRenewed = mintDshAuthCookie("127.0.0.1:19191", secretA, t0 + 56 * 60_000);
  assert.notEqual(cRenewed, c1);
  assert.notEqual(mintDshAuthCookie("127.0.0.1:19191", secretB, t0), c1);
  assert.notEqual(mintDshAuthCookie("127.0.0.1:19192", secretA, t0), c1);

  // 1. Transient 401 on a cached cookie automatically invalidates and retries once with a fresh cookie
  const sentCookies = [];
  let failNextOnce = false;
  let forceStatus = 0;
  const mockFetch = async (_url, init) => {
    sentCookies.push(init.headers.cookie);
    if (forceStatus) return new Response("denied", { status: forceStatus });
    if (failNextOnce) {
      failNextOnce = false;
      return new Response("expired", { status: 401 });
    }
    return new Response(JSON.stringify({ type: "server-response", result: { ok: true, value: { ok: 1 } } }), { status: 200 });
  };
  const server = { baseUrl: "http://127.0.0.1:19193", authority: "127.0.0.1:19193", secret: secretA, cookie: "" };
  await callDshRpc(server, "session/list", { _request: {} }, mockFetch);
  await callDshRpc(server, "session/list", { _request: {} }, mockFetch);
  assert.equal(sentCookies[0], sentCookies[1]);

  failNextOnce = true;
  const recovered = await callDshRpc(server, "session/list", { _request: {} }, mockFetch);
  assert.deepEqual(recovered, { ok: 1 });
  assert.equal(sentCookies.length, 4);
  assert.equal(sentCookies[2], sentCookies[0]);
  assert.notEqual(sentCookies[3], sentCookies[2]);
  assert.ok(sentCookies[3].startsWith("dsh-auth-"));

  // 2. Persistent 403 invalidates cache and throws HTTP 403, then subsequent call mints a fresh cookie
  const before403 = sentCookies.length;
  forceStatus = 403;
  await assert.rejects(() => callDshRpc(server, "session/list", { _request: {} }, mockFetch), /HTTP 403/);
  forceStatus = 0;
  await callDshRpc(server, "session/list", { _request: {} }, mockFetch);
  assert.ok(sentCookies.length >= before403 + 2);
  assert.ok(sentCookies.at(-1).startsWith("dsh-auth-"));

  // A state-changing prompt must not be replayed on an authentication error.
  const beforePrompt = sentCookies.length;
  failNextOnce = true;
  await assert.rejects(() => callDshRpc(server, "session/prompt", { request: {} }, mockFetch), /HTTP 401/);
  assert.equal(sentCookies.length, beforePrompt + 1);
});

test("Issue #61: DSH dsh_cli fallback omits unsupported --model and bin-resolve discovers non-default drive installs", async (t) => {
  const root = await makeTempDir(t);
  const home = path.join(root, "home");
  const dshHome = path.join(home, ".dsh");
  const workDir = path.join(root, "repo");
  await mkdir(workDir, { recursive: true });
  await mkdir(dshHome, { recursive: true });
  await writeFile(path.join(dshHome, "settings.json"), JSON.stringify({ model: "deepseek-chat" }), "utf8");

  // 1. dsh_cli dispatch & pushMessage must NEVER pass --model (unsupported in DSH 0.3.0-rc.4 headless CLI)
  const spawnCalls = [];
  const dshOffline = createDshAdapter({
    findBin: () => path.join(root, "fake-dsh.cmd"),
    dshHome,
    homeDir: home,
    env: { HOME: home, PATH: "" },
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: 4242 };
    },
  });
  const store = createMemoryStore();
  await dshOffline.dispatch({
    prompt: "Check repo",
    cwd: workDir,
    model: "deepseek-reasoner",
    mode: "workspace-write",
    headless: true,
    allowCuaFallback: false,
    taskId: "t-dsh-1",
    store,
  });
  await dshOffline.pushMessage({
    targetId: "session-11223344-aaaa-bbbb-cccc-111122223333",
    message: "Continue check",
    cwd: workDir,
    model: "deepseek-reasoner",
    mode: "read-only",
    headless: true,
    allowCuaFallback: false,
    taskId: "t-dsh-2",
    store,
  });
  assert.equal(spawnCalls.length, 2);
  assert.equal(spawnCalls[0].args.includes("--model"), false);
  assert.equal(spawnCalls[0].args.includes("deepseek-reasoner"), false);
  assert.ok(spawnCalls[0].args.includes("--profile") && spawnCalls[0].args.includes("headless"));
  assert.ok(spawnCalls[0].args.includes("--json"));
  assert.equal(spawnCalls[1].args.includes("--model"), false);
  assert.equal(spawnCalls[1].args.includes("deepseek-reasoner"), false);
  assert.ok(spawnCalls[1].args.includes("--session-id"));

  // 2. Non-default drive install root: deriveDshDesktopExeFromCliBin + PATH lookup + driveRoots scan
  const fakeDrive = path.join(root, "driveE");
  const installRoot = path.join(fakeDrive, "DeepSeek Harness");
  const dshExe = path.join(installRoot, "DeepSeek Harness.exe");
  const dshCmdDir = path.join(installRoot, "resources", "runtime", "cli", "bin");
  const dshCmd = path.join(dshCmdDir, "dsh.cmd");
  await mkdir(dshCmdDir, { recursive: true });
  await writeFile(dshExe, "stub-exe", "utf8");
  await writeFile(dshCmd, "@echo off\r\n", "utf8");

  assert.equal(
    deriveDshDesktopExeFromCliBin("E:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd", { platform: "win32" }),
    "E:\\DeepSeek Harness\\DeepSeek Harness.exe"
  );

  // When dsh.cmd is on PATH in a non-default drive, findBundledAppExecutable resolves DeepSeek Harness.exe
  const emptyLocal = path.join(root, "empty-local");
  const emptyPf = path.join(root, "empty-pf");
  const resolvedViaPath = findBundledAppExecutable("dsh", {
    platform: "win32",
    home,
    env: { LOCALAPPDATA: emptyLocal, ProgramFiles: emptyPf, PATH: dshCmdDir },
  });
  if (process.platform === "win32") {
    assert.equal(resolvedViaPath.toLowerCase(), dshExe.toLowerCase());
  }

  // When dsh.cmd is NOT on PATH, driveRoots scan discovers both CLI candidate and Desktop executable
  const driveCandidates = findBundledDshCandidates({
    platform: "win32",
    home,
    env: { LOCALAPPDATA: emptyLocal, ProgramFiles: emptyPf, PATH: "" },
    driveRoots: [fakeDrive],
  });
  assert.ok(driveCandidates.some((p) => p.toLowerCase() === dshCmd.toLowerCase()));

  const resolvedViaDrive = findBundledAppExecutable("dsh", {
    platform: "win32",
    home,
    env: { LOCALAPPDATA: emptyLocal, ProgramFiles: emptyPf, PATH: "" },
    driveRoots: [fakeDrive],
  });
  assert.equal(resolvedViaDrive.toLowerCase(), dshExe.toLowerCase());

  // Passing cliBin directly also derives Desktop executable
  const resolvedViaCliBin = findBundledAppExecutable("dsh", {
    platform: "win32",
    home,
    env: { LOCALAPPDATA: emptyLocal, ProgramFiles: emptyPf, PATH: "" },
    cliBin: dshCmd,
  });
  assert.equal(resolvedViaCliBin.toLowerCase(), dshExe.toLowerCase());

  // Linux behavior stays untouched
  assert.equal(findBundledAppExecutable("dsh", { platform: "linux", home, env: { PATH: "" } }), "");
});

test("Issue #141: DSH long-turn verification paginates backward and preserves R06 fail-closed contract", async (t) => {
  const dir = await makeTempDir(t);
  const sessionId = "session-14100000-1111-2222-3333-444444444444";
  const requestId = "req-long-turn-141";
  const promptText = "Run a long multi-step refactor and report back";

  const makePaginatedEvents = (log, reqArgs = {}) => {
    const throughSeq = Number.isSafeInteger(reqArgs.throughSeq) ? Math.min(reqArgs.throughSeq, log.length - 1) : log.length - 1;
    const end = reqArgs.beforeSeq !== undefined ? Math.min(throughSeq + 1, reqArgs.beforeSeq) : throughSeq + 1;
    const maxMessages = Number.isSafeInteger(reqArgs.maxMessages) && reqArgs.maxMessages > 0 ? reqArgs.maxMessages : 50;
    let count = 0;
    let cut = 0;
    for (let i = end - 1; i >= 0; i -= 1) {
      const evType = log[i]?.event?.type || log[i]?.type;
      if (evType === "user/message" || evType === "assistant/message") {
        count += 1;
        if (count >= maxMessages) {
          cut = i;
          break;
        }
      }
    }
    return { cursor: throughSeq, records: log.slice(cut, end), hasMore: cut > 0 };
  };

  let eventLog = [];
  let rpcMode = "real-paginate";
  let failSecondPage = false;
  const seenRequests = [];

  const okRpc = (value) =>
    new Response(JSON.stringify({ type: "server-response", result: { ok: true, value } }), { status: 200 });

  const dsh = createDshAdapter({
    homeDir: dir,
    dshHome: path.join(dir, ".dsh"),
    env: {},
    probeServer: async () => ({ url: "http://127.0.0.1:41999", cookie: "dsh-auth-test=ok" }),
    fetchImpl: async (url, init = {}) => {
      const method = String(url).split("/api/")[1] || "";
      const args = init.body ? JSON.parse(String(init.body))?.payload?.args || {} : {};
      if (method === "session/list") return okRpc({ items: [{ sessionId }] });
      if (method === "session/state") return okRpc({ running: false, queue: [], pendingInput: [] });
      if (method === "session/events") {
        const req = args.request || {};
        seenRequests.push(req);
        if (rpcMode === "empty-has-more") {
          return okRpc({ cursor: 10, records: [], hasMore: true });
        }
        if (rpcMode === "fail-second-page" && seenRequests.length >= 2 && failSecondPage) {
          throw new Error("transient page-2 failure");
        }
        if (rpcMode === "max-messages-only") {
          const paged = makePaginatedEvents(eventLog, { maxMessages: req.maxMessages });
          return okRpc({ records: paged.records });
        }
        return okRpc(makePaginatedEvents(eventLog, req));
      }
      if (method === "session/prompt") return okRpc({});
      return okRpc({});
    },
  });

  // Build baseline (seq 0..5)
  eventLog = [
    { event: { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } } },
    { event: { type: "user/message", seq: 1, time: 2, data: { role: "user", content: "old prompt" } } },
    { event: { type: "assistant/message", seq: 2, time: 3, data: { message: { role: "assistant", content: "old reply" } } } },
    { event: { type: "turn/end", seq: 3, time: 4, data: { turn: 1, reason: { kind: "completed" } } } },
  ];

  const store = new AgentStore(path.join(dir, "store"), { homeDir: dir });
  const taskMeta = store.createTask({ engine: "dsh", sessionId });
  const sent = await dsh.pushMessage({ targetId: sessionId, message: promptText, taskId: taskMeta.taskId, store });
  assert.equal(sent.baseline.dshBaselineKnown, true);

  // Append a long turn: 145 dialog messages (1 user + 144 assistant/tool steps) and 430+ total events
  let seq = eventLog.length;
  eventLog.push({ event: { type: "turn/start", seq: seq++, time: 10, data: { turn: 2 } } });
  eventLog.push({
    event: {
      type: "user/message",
      seq: seq++,
      time: 11,
      data: { role: "user", source: { kind: "user", rpcId: sent.baseline.dshRequestId }, content: [{ type: "text", text: promptText }] },
    },
  });
  for (let i = 0; i < 143; i += 1) {
    eventLog.push({ event: { type: "tool/call", seq: seq++, time: 20 + i, data: { callId: `c${i}`, name: "bash" } } });
    eventLog.push({ event: { type: "tool/result", seq: seq++, time: 20 + i, data: { callId: `c${i}`, output: "ok" } } });
    eventLog.push({
      event: {
        type: "assistant/message",
        seq: seq++,
        time: 20 + i,
        data: { message: { role: "assistant", content: [{ type: "text", text: `step ${i + 1}` }] } },
      },
    });
  }
  eventLog.push({
    event: {
      type: "assistant/message",
      seq: seq++,
      time: 900,
      data: { message: { role: "assistant", content: [{ type: "text", text: "Final long-turn answer 141" }] } },
    },
  });
  eventLog.push({ event: { type: "turn/end", seq: seq++, time: 901, data: { turn: 2, reason: { kind: "completed" } } } });
  assert.ok(eventLog.length > 400);

  const task = {
    taskId: taskMeta.taskId,
    status: "working",
    transport: "dsh_http",
    sessionId,
    ...sent.baseline,
  };

  // 1. Real backward pagination via throughSeq + beforeSeq finds anchor and verifies final reply
  seenRequests.length = 0;
  const verified = await dsh.inspect(task);
  assert.equal(verified?.status, "completed");
  assert.equal(verified?.dshReplyUnverified, false);
  assert.equal(verified?.result?.summary, "Final long-turn answer 141");
  assert.ok(seenRequests.length >= 2);
  assert.equal(seenRequests[0].maxMessages, 64);
  assert.equal(seenRequests[1].beforeSeq !== undefined, true);
  assert.equal(seenRequests[1].throughSeq !== undefined, true);

  // 2. Progressive maxMessages fallback works when server omits cursor/hasMore
  rpcMode = "max-messages-only";
  seenRequests.length = 0;
  const prog = await dsh.inspect(task);
  assert.equal(prog?.status, "completed");
  assert.equal(prog?.dshReplyUnverified, false);
  assert.equal(prog?.result?.summary, "Final long-turn answer 141");
  assert.deepEqual(
    seenRequests.map((r) => r.maxMessages),
    [64, 128, 256]
  );

  // 3. Transient failure on page 2 returns null (stays pending instead of false unverified)
  rpcMode = "fail-second-page";
  failSecondPage = true;
  seenRequests.length = 0;
  assert.equal(await dsh.inspect(task), null);
  failSecondPage = false;

  // 4. Missing anchor / mismatched rpcId STILL fails closed as input_required + dshReplyUnverified: true
  rpcMode = "real-paginate";
  await assertDshReplyUnverified(
    dsh.inspect({ ...task, dshRequestId: "wrong-rpc-id" }),
    "mismatched rpcId must stay unverified even after pagination"
  );
  await assertDshReplyUnverified(
    dsh.inspect({ ...task, dshBaselineHashes: ["deadbeef".repeat(8)] }),
    "missing baseline anchor must stay unverified even after pagination"
  );

  // 5. Empty baseline response with hasMore: true fails closed during captureDshEventBaseline
  rpcMode = "empty-has-more";
  const emptyMeta = store.createTask({ engine: "dsh", sessionId });
  const badBase = await dsh.pushMessage({ targetId: sessionId, message: promptText, taskId: emptyMeta.taskId, store });
  assert.equal(badBase.baseline.dshBaselineKnown, false);
});

test("Issue #141: DSH dsh_cli fallback rejects standard preset sessions with dsh_desktop_required", async (t) => {
  const dir = await makeTempDir(t);
  const dshHome = path.join(dir, ".dsh");
  const sidCache = "session-std-cache-1111-2222-3333-444444444444";
  const sidZstd = "session-std-zstd-1111-2222-3333-444444444444";
  const cacheDir = path.join(dshHome, "storages", "session_projcache", "sessions");
  const zstdDir = path.join(dshHome, "sessions", "--repo--", sidZstd);
  await mkdir(cacheDir, { recursive: true });
  await mkdir(zstdDir, { recursive: true });

  await writeFile(
    path.join(cacheDir, `${sidCache}.json`),
    JSON.stringify({
      record: {
        identity: { cwd: dir },
        rows: { agentPreset: { ver: 1, seq: 10, val: "standard" } },
      },
    }),
    "utf8"
  );

  if (typeof zlib.zstdCompressSync === "function") {
    const zstdPayload = [
      JSON.stringify({ type: "session", version: 4, id: sidZstd, cwd: dir, agentPreset: "standard" }),
      JSON.stringify({ type: "turn/start", seq: 1, time: 100, data: { turn: 1 } }),
    ].join("\n");
    await writeFile(path.join(zstdDir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(zstdPayload, "utf8")));
  }

  let spawns = 0;
  const dsh = createDshAdapter({
    homeDir: dir,
    dshHome,
    env: {},
    findBin: () => path.join(dir, "fake-dsh.cmd"),
    spawnCli: () => {
      spawns += 1;
      return { pid: 5555 };
    },
  });

  await assert.rejects(
    () => dsh.pushMessage({ targetId: sidCache, message: "resume", cwd: dir, headless: true, allowCuaFallback: false }),
    (err) => err?.issue === "dsh_desktop_required" && /standard/i.test(err.message) && /DeepSeek Harness Desktop/i.test(err.message)
  );
  if (typeof zlib.zstdCompressSync === "function") {
    await assert.rejects(
      () => dsh.pushMessage({ targetId: sidZstd, message: "resume", cwd: dir, headless: true, allowCuaFallback: false }),
      (err) => err?.issue === "dsh_desktop_required" && /standard/i.test(err.message) && /DeepSeek Harness Desktop/i.test(err.message)
    );
  }
  assert.equal(spawns, 0, "must not spawn dsh_cli for Desktop-only preset sessions");
});

test("WorkBuddy pushMessage injects CODEBUDDY_CONFIG_DIR for .workbuddy and .codebuddy sessions and normalizes billing-routed models", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lmcp-wb-delivery-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const wbCwd = path.join(home, "WorkBuddy", "2026-12-28-19-03-43");
  const cbCwd = path.join(home, "repo-cb");
  await mkdir(wbCwd, { recursive: true });
  await mkdir(cbCwd, { recursive: true });

  const wbDir = path.join(home, ".workbuddy");
  const wbProjDir = path.join(wbDir, "projects", "C-Users-demo-WorkBuddy-2026-12-28-19-03-43");
  await mkdir(wbProjDir, { recursive: true });

  const wbDb = new DatabaseSync(path.join(wbDir, "workbuddy.db"));
  wbDb.exec(
    "CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, custom_title TEXT, status TEXT, model TEXT, updated_at INTEGER, created_at INTEGER, last_activity_at INTEGER, deleted_at INTEGER, visibility TEXT)"
  );
  const now = Date.now();
  wbDb
    .prepare(
      "INSERT INTO sessions (id, cwd, title, custom_title, status, model, updated_at, created_at, last_activity_at, deleted_at, visibility) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)"
    )
    .run("50c3f156-e0a4-4fd0-8f49-462f6d6135b7", wbCwd, "你好", null, "completed", "hy4.1-flash", now, now - 1000, now);
  wbDb.close();

  await writeFile(
    path.join(wbProjDir, "50c3f156-e0a4-4fd0-8f49-462f6d6135b7.jsonl"),
    [
      JSON.stringify({ type: "message", role: "user", content: "你好", cwd: wbCwd, timestamp: now - 1000 }),
      JSON.stringify({
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "你好，我在。" }],
        providerData: { model: "hy4.1-flash-free" },
        timestamp: now,
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  const cbDir = path.join(home, ".codebuddy");
  const cbProjDir = path.join(cbDir, "projects", "repo-cb");
  await mkdir(cbProjDir, { recursive: true });
  await writeFile(
    path.join(cbProjDir, "cb-sess-42.jsonl"),
    [
      JSON.stringify({ type: "message", role: "user", content: "hi", cwd: cbCwd, timestamp: now - 500 }),
      JSON.stringify({
        type: "message",
        role: "assistant",
        status: "completed",
        content: "hello",
        model: "deepseek-v4.1-flash-free",
        timestamp: now,
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  const scanned = scanWorkBuddySessions(home);
  const wbSession = scanned.find((s) => s.sessionId === "50c3f156-e0a4-4fd0-8f49-462f6d6135b7");
  const cbSession = scanned.find((s) => s.sessionId === "cb-sess-42");
  assert.equal(wbSession?.usage?.model, "hy4.1-flash");
  assert.equal(cbSession?.usage?.model, "deepseek-v4.1-flash");

  const wbCtx = findWorkBuddySessionContext(home, "50c3f156-e0a4-4fd0-8f49-462f6d6135b7");
  assert.equal(wbCtx?.configDir, path.resolve(wbDir));
  assert.equal(wbCtx?.env?.CODEBUDDY_CONFIG_DIR, path.resolve(wbDir));
  assert.equal(wbCtx?.cwd, wbCwd);
  assert.equal(wbCtx?.model, "hy4.1-flash");

  const cbCtx = findWorkBuddySessionContext(home, "cb-sess-42");
  assert.equal(cbCtx?.configDir, path.resolve(cbDir));
  assert.equal(cbCtx?.env?.CODEBUDDY_CONFIG_DIR, path.resolve(cbDir));

  const spawnCalls = [];
  const adapter = createWorkBuddyAdapter({
    findBin: () => "codebuddy.exe",
    homeDir: home,
    env: { CODEBUDDY_API_KEY: "sk-test-wb" },
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  assert.equal(
    adapter.resolveSessionContext("50c3f156-e0a4-4fd0-8f49-462f6d6135b7")?.env?.CODEBUDDY_CONFIG_DIR,
    path.resolve(wbDir)
  );

  await adapter.pushMessage({
    targetId: "50c3f156-e0a4-4fd0-8f49-462f6d6135b7",
    message: "你能干啥",
    model: "hy4.1-flash-free",
  });
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].cwd, await realpath(wbCwd));
  assert.equal(spawnCalls[0].env?.CODEBUDDY_CONFIG_DIR, path.resolve(wbDir));
  assert.deepEqual(spawnCalls[0].args, [
    "-p",
    "--resume",
    "50c3f156-e0a4-4fd0-8f49-462f6d6135b7",
    "--output-format",
    "stream-json",
    "--model",
    "hy4.1-flash",
    "你能干啥",
  ]);

  await adapter.pushMessage({
    targetId: "cb-sess-42",
    message: "ping",
    model: "fast-model",
  });
  assert.equal(spawnCalls.length, 2);
  assert.equal(spawnCalls[1].env?.CODEBUDDY_CONFIG_DIR, path.resolve(cbDir));
  assert.deepEqual(spawnCalls[1].args, ["-p", "--resume", "cb-sess-42", "--output-format", "stream-json", "ping"]);

  assert.equal(normalizeWorkBuddyModelId("hy4.1-flash-free"), "hy4.1-flash");
  assert.equal(normalizeWorkBuddyModelId("hy4.1-flash-paid"), "hy4.1-flash-paid");
  assert.equal(normalizeWorkBuddyCliModel("auto"), "");
  assert.equal(normalizeWorkBuddyCliModel("fast-model"), "");
});

test("parseCodeBuddyLine captures stream-json error events, array assistant content, and error_during_execution results", () => {
  const errState = { sessionId: "", finalMessage: "", abortError: "" };
  parseCodeBuddyLine(
    JSON.stringify({ type: "error", error: "No conversation found with session ID: 50c3f156-e0a4-4fd0-8f49-462f6d6135b7" }),
    errState
  );
  assert.match(errState.abortError, /No conversation found with session ID/);

  const execErrState = { sessionId: "", finalMessage: "", abortError: "" };
  parseCodeBuddyLine(
    JSON.stringify({
      type: "assistant",
      session_id: "50c3f156-e0a4-4fd0-8f49-462f6d6135b7",
      message: { content: [{ type: "text", text: "400 model [hy4.1-flash-free] service info not found" }] },
    }),
    execErrState
  );
  parseCodeBuddyLine(
    JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      session_id: "50c3f156-e0a4-4fd0-8f49-462f6d6135b7",
    }),
    execErrState
  );
  assert.equal(execErrState.sessionId, "50c3f156-e0a4-4fd0-8f49-462f6d6135b7");
  assert.equal(execErrState.abortError, "400 model [hy4.1-flash-free] service info not found");

  const okState = { sessionId: "", finalMessage: "", abortError: "" };
  parseCodeBuddyLine(
    JSON.stringify({
      type: "assistant",
      session_id: "s-1",
      message: { content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "OK" }] },
    }),
    okState
  );
  parseCodeBuddyLine(
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "OK", session_id: "s-1" }),
    okState
  );
  assert.equal(okState.abortError, "");
  assert.equal(okState.finalMessage, "OK");
});

test("matchDesktopWindow recognizes Windows WorkBuddy-app process name", () => {
  const matched = matchDesktopWindow("workbuddy", [
    { window_id: 101, pid: 22012, app_name: "WorkBuddy-app.exe", title: "WorkBuddy", bounds: { width: 1200, height: 800 }, is_on_screen: true },
  ]);
  assert.equal(matched?.pid, 22012);
});

test("Windows unwraps npm @openai/codex codex.cmd and bin/codex.js directly to native codex.exe to prevent blank conhost popups", async (t) => {
  const { probeCodexBinVersion, pickNewestCodexBin } = await import("../../src/agents/providers/bin-resolve.js");
  const root = await realpath(await makeTempDir(t));

  // 1. Nested optionalDependency layout (@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe)
  const npmBin = path.join(root, "npm-nested");
  const codexPkgDir = path.join(npmBin, "node_modules", "@openai", "codex");
  const codexJs = path.join(codexPkgDir, "bin", "codex.js");
  const platformPkgDir = path.join(codexPkgDir, "node_modules", "@openai", "codex-win32-x64");
  const nativeX64Exe = path.join(platformPkgDir, "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
  await mkdir(path.dirname(codexJs), { recursive: true });
  await mkdir(path.dirname(nativeX64Exe), { recursive: true });
  await writeFile(
    path.join(codexPkgDir, "package.json"),
    JSON.stringify({ name: "@openai/codex", version: "0.177.3", bin: { codex: "bin/codex.js" } }),
    "utf8"
  );
  await writeFile(codexJs, "// wrapper\n", "utf8");
  await writeFile(
    path.join(platformPkgDir, "package.json"),
    JSON.stringify({ name: "@openai/codex-win32-x64", version: "0.177.3" }),
    "utf8"
  );
  await writeFile(nativeX64Exe, "MZ", "utf8");
  const codexCmd = path.join(npmBin, "codex.cmd");
  await writeFile(codexCmd, '@ECHO off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n', "utf8");

  assert.equal(resolveNpmCodexNativeBin(codexCmd, { platform: "win32", arch: "x64" }), nativeX64Exe);
  assert.equal(resolveNpmCodexNativeBin(codexJs, { platform: "win32", arch: "x64" }), nativeX64Exe);
  // Non-Windows platforms and mismatched architectures fall back cleanly
  assert.equal(resolveNpmCodexNativeBin(codexCmd, { platform: "darwin", arch: "x64" }), "");
  assert.equal(resolveNpmCodexNativeBin(codexCmd, { platform: "linux", arch: "x64" }), "");
  assert.equal(resolveNpmCodexNativeBin(codexCmd, { platform: "win32", arch: "arm64" }), "");

  // resolveCliInvocation bypasses Node + codex.js and avoids injecting ELECTRON_RUN_AS_NODE on native codex.exe
  const invFromCmd = resolveCliInvocation(codexCmd, ["app-server"], {}, { platform: "win32", arch: "x64" });
  assert.equal(invFromCmd.bin, nativeX64Exe);
  assert.deepEqual(invFromCmd.args, ["app-server"]);
  assert.equal(invFromCmd.env.ELECTRON_RUN_AS_NODE, undefined);

  const invFromJs = resolveCliInvocation(codexJs, ["exec", "--json"], {}, { platform: "win32", arch: "x64" });
  assert.equal(invFromJs.bin, nativeX64Exe);
  assert.deepEqual(invFromJs.args, ["exec", "--json"]);
  assert.equal(invFromJs.env.ELECTRON_RUN_AS_NODE, undefined);

  // probeCodexBinVersion probes native codex.exe instead of raw codex.cmd (preventing EINVAL on Node 24)
  const probedTargets = [];
  const probedVer = probeCodexBinVersion(codexCmd, {
    platform: "win32",
    arch: "x64",
    execFileSyncFn: (target, args) => {
      probedTargets.push({ target, args });
      return "codex-cli 0.177.3\n";
    },
  });
  assert.equal(probedTargets.length, 1);
  assert.equal(probedTargets[0].target, nativeX64Exe);
  assert.deepEqual(probedTargets[0].args, ["--version"]);
  assert.deepEqual(probedVer, { major: 0, minor: 177, patch: 3, prerelease: [] });

  // pickNewestCodexBin unwraps npm codex.cmd even when no bundled extraCandidates exist
  const soloNpm = pickNewestCodexBin(
    { path: codexCmd, onPath: true, source: "path" },
    [],
    { platform: "win32", arch: "x64" }
  );
  assert.deepEqual(soloNpm, { path: nativeX64Exe, onPath: true, source: "path" });

  // pickNewestCodexBin compares real npm codex.exe version vs older/newer Desktop codex.exe
  const olderDesktopExe = path.join(root, "desktop-old", "codex.exe");
  const newerDesktopExe = path.join(root, "desktop-new", "codex.exe");
  await mkdir(path.dirname(olderDesktopExe), { recursive: true });
  await mkdir(path.dirname(newerDesktopExe), { recursive: true });
  await writeFile(olderDesktopExe, "MZ", "utf8");
  await writeFile(newerDesktopExe, "MZ", "utf8");

  const keptNewerNpm = pickNewestCodexBin(
    { path: codexCmd, onPath: true, source: "path" },
    [olderDesktopExe],
    {
      platform: "win32",
      arch: "x64",
      execFileSyncFn: (target) => (target === nativeX64Exe ? "codex-cli 0.177.3\n" : "codex-cli 0.177.1\n"),
    }
  );
  assert.deepEqual(keptNewerNpm, { path: nativeX64Exe, onPath: true, source: "path" });

  const upgradedToDesktop = pickNewestCodexBin(
    { path: codexCmd, onPath: true, source: "path" },
    [newerDesktopExe],
    {
      platform: "win32",
      arch: "x64",
      execFileSyncFn: (target) => (target === nativeX64Exe ? "codex-cli 0.177.3\n" : "codex-cli 0.180.0\n"),
    }
  );
  assert.equal(upgradedToDesktop.path, newerDesktopExe);
  assert.equal(upgradedToDesktop.source, "host_bundled_newer");

  // createCodexAdapter().probe() exposes unwrapped native codex.exe while preserving onPath=true
  const isolatedHome = path.join(root, "home");
  await mkdir(isolatedHome, { recursive: true });
  const adapter = createCodexAdapter({
    homeDir: isolatedHome,
    env: { PATH: npmBin, Path: npmBin, LOCALAPPDATA: path.join(root, "Local"), ProgramFiles: path.join(root, "PF") },
    platform: "win32",
    arch: "x64",
  });
  const adapterProbe = adapter.probe();
  assert.equal(adapterProbe.executable, nativeX64Exe);
  assert.equal(adapterProbe.cliInstalled, true);
  assert.match(String(adapterProbe.nextStep || ""), /codex login/);

  // createJsonlRpcProcess (used by engine-quota.js & codex-rpc.js) invokes native codex.exe directly on win32
  if (process.platform === "win32" && (process.arch === "x64" || process.arch === "arm64")) {
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");
    const { createJsonlRpcProcess } = await import("../../src/agents/providers/jsonl-rpc.js");
    const archKey = process.arch;
    const archTriple = archKey === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
    const archPkgLeaf = archKey === "arm64" ? "codex-win32-arm64" : "codex-win32-x64";
    const hostExe = path.join(codexPkgDir, "node_modules", "@openai", archPkgLeaf, "vendor", archTriple, "bin", "codex.exe");
    await mkdir(path.dirname(hostExe), { recursive: true });
    await writeFile(path.join(codexPkgDir, "node_modules", "@openai", archPkgLeaf, "package.json"), JSON.stringify({ name: `@openai/${archPkgLeaf}` }), "utf8");
    await writeFile(hostExe, "MZ", "utf8");
    const rpcCalls = [];
    const rpc = createJsonlRpcProcess({
      bin: codexCmd,
      args: ["app-server"],
      cwd: root,
      spawnImpl: (opts) => {
        rpcCalls.push(opts);
        const child = Object.assign(new EventEmitter(), {
          pid: 99999,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill() {},
        });
        return child;
      },
    });
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].command, hostExe);
    assert.deepEqual(rpcCalls[0].args, ["app-server"]);
    assert.equal(rpcCalls[0].env.ELECTRON_RUN_AS_NODE, undefined);
    await rpc.close();
  }

  // 2. Hoisted arm64 optionalDependency + legacy vendor/<triple>/codex/codex.exe layout
  const hoistedBin = path.join(root, "npm-hoisted");
  const hoistedCodexDir = path.join(hoistedBin, "node_modules", "@openai", "codex");
  const hoistedCodexJs = path.join(hoistedCodexDir, "bin", "codex.js");
  const hoistedArmDir = path.join(hoistedBin, "node_modules", "@openai", "codex-win32-arm64");
  const legacyArmExe = path.join(hoistedArmDir, "vendor", "aarch64-pc-windows-msvc", "codex", "codex.exe");
  await mkdir(path.dirname(hoistedCodexJs), { recursive: true });
  await mkdir(path.dirname(legacyArmExe), { recursive: true });
  await writeFile(
    path.join(hoistedCodexDir, "package.json"),
    JSON.stringify({ name: "@openai/codex", version: "0.100.0", bin: { codex: "bin/codex.js" } }),
    "utf8"
  );
  await writeFile(hoistedCodexJs, "// wrapper\n", "utf8");
  await writeFile(
    path.join(hoistedArmDir, "package.json"),
    JSON.stringify({ name: "@openai/codex-win32-arm64", version: "0.100.0" }),
    "utf8"
  );
  await writeFile(legacyArmExe, "MZ", "utf8");
  const hoistedCmd = path.join(hoistedBin, "codex.cmd");
  await writeFile(hoistedCmd, '@ECHO off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n', "utf8");
  assert.equal(resolveNpmCodexNativeBin(hoistedCmd, { platform: "win32", arch: "arm64" }), legacyArmExe);

  // 3. Monolithic legacy @openai/codex/vendor/<triple>/codex/codex.exe fallback
  const monoBin = path.join(root, "npm-mono");
  const monoCodexDir = path.join(monoBin, "node_modules", "@openai", "codex");
  const monoCodexJs = path.join(monoCodexDir, "bin", "codex.js");
  const monoExe = path.join(monoCodexDir, "vendor", "x86_64-pc-windows-msvc", "codex", "codex.exe");
  await mkdir(path.dirname(monoCodexJs), { recursive: true });
  await mkdir(path.dirname(monoExe), { recursive: true });
  await writeFile(
    path.join(monoCodexDir, "package.json"),
    JSON.stringify({ name: "@openai/codex", version: "0.90.0", bin: { codex: "bin/codex.js" } }),
    "utf8"
  );
  await writeFile(monoCodexJs, "// wrapper\n", "utf8");
  await writeFile(monoExe, "MZ", "utf8");
  const monoCmd = path.join(monoBin, "codex.cmd");
  await writeFile(monoCmd, '@ECHO off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n', "utf8");
  assert.equal(resolveNpmCodexNativeBin(monoCmd, { platform: "win32", arch: "x64" }), monoExe);

  // 4. Missing native vendor codex.exe falls back gracefully to Node + bin/codex.js
  const brokenBin = path.join(root, "npm-broken");
  const brokenCodexDir = path.join(brokenBin, "node_modules", "@openai", "codex");
  const brokenCodexJs = path.join(brokenCodexDir, "bin", "codex.js");
  await mkdir(path.dirname(brokenCodexJs), { recursive: true });
  await writeFile(
    path.join(brokenCodexDir, "package.json"),
    JSON.stringify({ name: "@openai/codex", version: "0.177.3", bin: { codex: "bin/codex.js" } }),
    "utf8"
  );
  await writeFile(brokenCodexJs, "// wrapper\n", "utf8");
  const brokenCmd = path.join(brokenBin, "codex.cmd");
  await writeFile(brokenCmd, '@ECHO off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n', "utf8");
  assert.equal(resolveNpmCodexNativeBin(brokenCmd, { platform: "win32", arch: "x64" }), "");
  const fallbackInv = resolveCliInvocation(brokenCmd, ["app-server"], {}, { platform: "win32", arch: "x64" });
  assert.deepEqual(fallbackInv.args, [brokenCodexJs, "app-server"]);
});
