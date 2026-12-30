import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { isActiveSpawnedTask, spawnAsyncCli } from "../../src/agents/providers/cli-runner.js";
import { createDshAdapter, parseDshLine, resolveDshHeadlessCredsPatchArgs } from "../../src/agents/providers/dsh.js";
import { resolveAndReadSession } from "../../src/agents/session-read.js";
import { resolveSessionTaskCalibration, resolveTaskSessionAlias } from "../../src/ui/sessions/controller-helpers.js";
import { loadDshSessionDetail, parseSingleDshZstd } from "../../src/ui/sessions/dsh.js";

test("parseDshLine handles headless --json stream events and structured errors", () => {
  const errState = { sessionId: "", finalMessage: "", errorMessage: "", abortError: "" };
  parseDshLine(
    JSON.stringify({ type: "session", sessionId: "session-5e01acd7-b6c9-4f40-a635-7b36cc94a9ea", cwd: "C:\\repo" }),
    errState
  );
  assert.equal(errState.sessionId, "session-5e01acd7-b6c9-4f40-a635-7b36cc94a9ea");

  parseDshLine(
    JSON.stringify({ type: "tool_result", callId: "c1", status: "completed", result: "intermediate tool output" }),
    errState
  );
  assert.equal(errState.finalMessage, "");

  parseDshLine(
    JSON.stringify({
      type: "status",
      phase: "turn_end",
      turn: 1,
      reason: { kind: "error", error: { code: "MISSING_CREDENTIAL", message: "no API key" } },
    }),
    errState
  );
  assert.equal(errState.errorMessage, "MISSING_CREDENTIAL: no API key");

  parseDshLine(
    JSON.stringify({
      type: "final",
      sessionId: "session-5e01acd7-b6c9-4f40-a635-7b36cc94a9ea",
      reason: { kind: "error", error: { code: "MISSING_CREDENTIAL", message: "no API key for deepseek-official" } },
      text: "",
    }),
    errState
  );
  assert.equal(errState.errorMessage, "MISSING_CREDENTIAL: no API key for deepseek-official");
  assert.equal(errState.finalMessage, "");

  const okState = { sessionId: "", finalMessage: "", errorMessage: "", abortError: "" };
  parseDshLine(
    JSON.stringify({ type: "final", sessionId: "session-ok", reason: { kind: "completed" }, text: "all good" }),
    okState
  );
  assert.equal(okState.sessionId, "session-ok");
  assert.equal(okState.finalMessage, "all good");
  assert.equal(okState.errorMessage, "");
});

test("resolveDshHeadlessCredsPatchArgs emits non-watching credentials patch when .credentials.yaml exists", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dsh-creds-patch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.deepEqual(resolveDshHeadlessCredsPatchArgs(dir), []);

  await writeFile(path.join(dir, ".credentials.yaml"), "version: 1\nrefs:\n  DEEPSEEK_API_KEY: test\n", "utf8");
  assert.deepEqual(resolveDshHeadlessCredsPatchArgs(dir, { skip: true }), []);

  const args = resolveDshHeadlessCredsPatchArgs(dir);
  assert.equal(args.length, 2);
  assert.equal(args[0], "--patch");
  const patchText = await readFile(args[1], "utf8");
  assert.equal(patchText.charCodeAt(0) === 0xfeff, false);
  assert.match(patchText, /id:\s*credentials/);
  assert.match(patchText, /disabled:\s*false/);
  assert.match(patchText, /watch:\s*false/);
});

test("parseSingleDshZstd surfaces turn/end errors and loadDshSessionDetail accepts bare UUID", async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), "dsh-zstd-err-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));

  const uuid = "5e01acd7-b6c9-4f40-a635-7b36cc94a9ea";
  const sid = `session-${uuid}`;
  const sessDir = path.join(homeDir, ".dsh", "sessions", "--repo--", sid);
  await mkdir(sessDir, { recursive: true });
  const zstdFile = path.join(sessDir, "session.v4.jsonl.zstd");
  const events = [
    { type: "session", version: 4, id: sid, cwd: path.join(homeDir, "repo") },
    { type: "turn/start", seq: 1, time: 1700000001000, data: { turn: 1 } },
    { type: "user/message", seq: 2, time: 1700000001001, data: { content: [{ type: "text", text: "test dsh" }], source: { kind: "user" } } },
    {
      type: "turn/end",
      seq: 3,
      time: 1700000002000,
      data: {
        turn: 1,
        reason: { kind: "error", error: { code: "MISSING_CREDENTIAL", message: "no API key" } },
      },
    },
  ];
  const compressed = zlib.zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join("\n"), "utf8"));
  await writeFile(zstdFile, compressed);

  const parsed = parseSingleDshZstd(
    homeDir,
    { sessionId: sid, dirName: sid, zstdFile, size: compressed.byteLength, mtimeMs: Date.now() },
    { needFull: true }
  );
  assert.equal(parsed.status, "error");
  assert.equal(parsed.lastError, "MISSING_CREDENTIAL: no API key");
  assert.equal(parsed._logTerminalDone, true);
  assert.ok(parsed.timeline.some((item) => JSON.stringify(item).includes("MISSING_CREDENTIAL: no API key")));

  const byBareUuid = loadDshSessionDetail(homeDir, uuid, null);
  assert.equal(byBareUuid?.sessionId, sid);
  assert.equal(byBareUuid?.status, "error");
});

test("resolveTaskSessionAlias and resolveAndReadSession map dsh:tsk_<id> deep links to canonical session", async () => {
  const realSid = "session-5e01acd7-b6c9-4f40-a635-7b36cc94a9ea";
  const taskId = "tsk_fd2a6798e5ae7506";
  const tasks = new Map([
    [
      taskId,
      {
        taskId,
        engine: "dsh",
        sessionId: realSid,
        status: "failed",
        cwd: "C:\\repo",
      },
    ],
    [
      "tsk_0000000000000001",
      {
        taskId: "tsk_0000000000000001",
        engine: "dsh",
        sessionId: "",
        status: "failed",
      },
    ],
  ]);
  const fakeHub = { store: { getTask: (id) => tasks.get(id) || null } };

  const aliased = resolveTaskSessionAlias(fakeHub, `dsh:${taskId}`);
  assert.equal(aliased?.resolvedKey, `dsh:${realSid}`);
  assert.equal(aliased?.sessionId, realSid);

  const preSession = resolveTaskSessionAlias(fakeHub, "dsh:tsk_0000000000000001");
  assert.equal(preSession?.resolvedKey, "task:tsk_0000000000000001");

  const readRes = await resolveAndReadSession({
    target:
      "localmcp://open?url=https%3A%2F%2Fappassets.androidplatform.net%2Fremote%2Fchat%2Fwin_e3a6qc3wfdi3%2Fdsh%2Fsession%2Ftsk_fd2a6798e5ae7506",
    agentHub: fakeHub,
    getSessionController: () => ({
      getSessionDetail: (key) => {
        if (key !== `dsh:${realSid}`) return { session: null };
        return {
          session: {
            id: key,
            engine: "dsh",
            sessionId: realSid,
            title: "test dsh",
            status: "error",
            timeline: [{ seq: 1, kind: "user", text: "test dsh" }],
          },
        };
      },
      listSessions: () => ({ sessions: [] }),
    }),
  });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.session.id, `dsh:${realSid}`);
  assert.equal(readRes.session.sessionId, realSid);
});

test("spawnAsyncCli keeps task active through close handler so dead-PID calibration cannot mark clean DSH exit unverified", async (t) => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), "dsh-spawn-race-"));
  t.after(() => rm(logDir, { recursive: true, force: true }));

  const taskId = "tsk_dsh_race_0001";
  const sid = "session-11111111-2222-3333-4444-555555555555";
  const taskMap = new Map([
    [
      taskId,
      {
        taskId,
        engine: "dsh",
        status: "working",
        sessionId: "",
        pid: null,
        createdAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
      },
    ],
  ]);
  const reconcileCalls = [];
  const fakeStore = {
    getTask: (id) => (taskMap.has(id) ? { ...taskMap.get(id) } : null),
    updateTask: (id, patch) => {
      const cur = taskMap.get(id) || {};
      const next = { ...cur, ...patch, lastUpdatedAt: new Date().toISOString() };
      taskMap.set(id, next);
      return next;
    },
    appendTaskOutput: () => {},
  };
  const script = [
    `console.log(JSON.stringify({ type: "session", sessionId: ${JSON.stringify(sid)}, cwd: process.cwd() }));`,
    `console.log(JSON.stringify({ type: "final", sessionId: ${JSON.stringify(sid)}, reason: { kind: "completed" }, text: "hi reply ok" }));`,
  ].join("\n");

  let calibrationDuringClose = null;
  let activeAfterClose = null;
  await new Promise((resolve) => {
    const child = spawnAsyncCli({
      bin: process.execPath,
      args: ["-e", script],
      cwd: logDir,
      taskId,
      store: fakeStore,
      logDir,
      parseLine: parseDshLine,
      onDone: () => {
        activeAfterClose = isActiveSpawnedTask(taskId);
        resolve();
      },
    });
    assert.equal(isActiveSpawnedTask(taskId), true);
    const deadPidTask = {
      ...fakeStore.getTask(taskId),
      pid: 99999999,
    };
    calibrationDuringClose = resolveSessionTaskCalibration(
      { store: fakeStore },
      (item, opts) => {
        reconcileCalls.push({ item, opts });
        return null;
      },
      [deadPidTask],
      { engine: "dsh", available: true },
      null
    );
    child.on("error", () => resolve());
  });

  assert.equal(reconcileCalls.length, 0, "active spawned task must not trigger markTaskResultUnverified");
  assert.equal(calibrationDuringClose?.effStatus, "running");
  assert.equal(activeAfterClose, false);
  const finalTask = fakeStore.getTask(taskId);
  assert.equal(finalTask?.status, "completed");
  assert.equal(finalTask?.sessionId, sid);
  assert.equal(finalTask?.result?.summary, "hi reply ok");
});

test("Issue #141: parseDshLine and spawnAsyncCli surface dsh_desktop_required on one-shot runner preset rejection", async (t) => {
  const errMsg =
    'Error: session "session-abc-123" runs under agent preset "standard", which the one-shot runner does not compose';

  const stStderr = { sessionId: "", finalMessage: "", errorMessage: "", abortError: "" };
  parseDshLine(errMsg, stStderr, "stderr");
  assert.equal(stStderr.errorIssue, "dsh_desktop_required");
  assert.match(stStderr.errorMessage, /standard/i);
  assert.match(stStderr.errorMessage, /DeepSeek Harness Desktop/i);

  // Completed assistant text quoting the message must NOT trigger dsh_desktop_required.
  const stQuote = { sessionId: "", finalMessage: "", errorMessage: "", abortError: "" };
  parseDshLine(JSON.stringify({ type: "final", reason: { kind: "completed" }, text: errMsg }), stQuote, "stdout");
  assert.equal(stQuote.errorIssue, undefined);
  assert.equal(stQuote.finalMessage, errMsg);

  const logDir = await mkdtemp(path.join(os.tmpdir(), "dsh-preset-stderr-"));
  t.after(() => rm(logDir, { recursive: true, force: true }));
  const taskId = "task-dsh-preset-err";
  const taskMap = new Map([
    [
      taskId,
      {
        taskId,
        engine: "dsh",
        status: "working",
        sessionId: "session-abc-123",
        pid: null,
        createdAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
      },
    ],
  ]);
  const fakeStore = {
    getTask: (id) => (taskMap.has(id) ? { ...taskMap.get(id) } : null),
    updateTask: (id, patch) => {
      const next = { ...(taskMap.get(id) || {}), ...patch, lastUpdatedAt: new Date().toISOString() };
      taskMap.set(id, next);
      return next;
    },
    appendTaskOutput: () => {},
  };

  await new Promise((resolve) => {
    const child = spawnAsyncCli({
      bin: process.execPath,
      args: ["-e", `console.error(${JSON.stringify(errMsg)}); process.exit(1);`],
      cwd: logDir,
      taskId,
      store: fakeStore,
      logDir,
      parseLine: parseDshLine,
      parseStderr: true,
      onDone: () => resolve(),
    });
    child.on("error", () => resolve());
  });

  const failedTask = fakeStore.getTask(taskId);
  assert.equal(failedTask?.status, "failed");
  assert.equal(failedTask?.issue, "dsh_desktop_required");
  assert.equal(failedTask?.error?.issue, "dsh_desktop_required");
  assert.match(failedTask?.statusMessage || "", /DeepSeek Harness Desktop/i);
});

function createDshTestStore() {
  const tasks = new Map();
  const read = (taskId) => ({ ...(tasks.get(taskId) || {}), taskId, status: "working" });
  return {
    getTask: (taskId) => (taskId ? read(taskId) : null),
    updateTask: (taskId, patch) => {
      const next = { ...read(taskId), ...patch };
      tasks.set(taskId, next);
      return { ...next };
    },
    appendTaskOutput: () => {},
  };
}

async function makeDshProbeHome(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dsh-probe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dshHome = path.join(dir, ".dsh");
  await mkdir(dshHome, { recursive: true });
  // Mark the CLI as authenticated so dispatch() exercises the headless fallback instead of CUA.
  await writeFile(path.join(dshHome, ".credentials.yaml"), "version: 1\nrefs:\n  DEEPSEEK_API_KEY: test\n", "utf8");
  return { dir, dshHome };
}

test("Issue #150: a slow DSH HTTP probe is retried once and the dsh_cli fallback reports why HTTP RPC was skipped", async (t) => {
  const { dir, dshHome } = await makeDshProbeHome(t);

  const rpcMethods = [];
  const hangingFetch = (url, init) => {
    rpcMethods.push(String(url).split("/api/")[1]);
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
      });
    });
  };
  const spawnCalls = [];
  const dsh = createDshAdapter({
    homeDir: dir,
    dshHome,
    env: {},
    findBin: () => "/opt/fake/dsh",
    serverUrls: ["http://127.0.0.1:41999"],
    probeTimeoutMs: 20,
    fetchImpl: hangingFetch,
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  const res = await dsh.dispatch({ prompt: "hi", cwd: dir, taskId: "tsk_dsh_probe_timeout", store: createDshTestStore() });

  assert.equal(res.transport, "dsh_cli");
  assert.match(res.fallbackReason, /^dsh_http_probe_timeout: /);
  assert.match(res.fallbackReason, /timed out after 20ms/);
  // The cheap probe is used (never the session-count-sized list) and retried exactly once.
  assert.deepEqual(rpcMethods, ["workspace/list", "workspace/list"]);
  assert.equal(spawnCalls.length, 1);
});

test("Issue #150: DSH probes with workspace/list and only falls back to session/list when the host lacks it", async (t) => {
  const { dir, dshHome } = await makeDshProbeHome(t);

  const rpcMethods = [];
  const reply = (value) =>
    new Response(JSON.stringify({ type: "server-response", result: { ok: true, value } }), { status: 200 });
  const fetchImpl = async (url) => {
    const method = String(url).split("/api/")[1];
    rpcMethods.push(method);
    if (method === "workspace/list") {
      // Simulate an older DSH build that does not expose the lightweight RPC.
      return new Response("unknown method", { status: 404 });
    }
    if (method === "session/list") return reply({ items: [] });
    if (method === "workspace/create") return reply({ workspace: { workspaceId: "ws-probe-1", path: dir } });
    if (method === "session/create") return reply({ sessionId: "session-11111111-2222-3333-4444-555555555555" });
    if (method === "session/events") return reply({ records: [] });
    if (method === "session/prompt") return reply({ accepted: true });
    return reply({});
  };
  const dsh = createDshAdapter({
    homeDir: dir,
    dshHome,
    env: {},
    findBin: () => "/opt/fake/dsh",
    serverUrls: ["http://127.0.0.1:41998"],
    probeTimeoutMs: 200,
    fetchImpl,
  });

  await dsh.refreshProbe();
  assert.equal(dsh.probe().transport, "dsh_http");
  assert.deepEqual(
    rpcMethods.slice(0, 2),
    ["workspace/list", "session/list"],
    "probe should try workspace/list first and only then the heavier session/list"
  );

  const res = await dsh.dispatch({ prompt: "hi", cwd: dir, taskId: "tsk_dsh_probe_compat", store: createDshTestStore() });
  assert.equal(res.transport, "dsh_http");
  assert.equal(res.fallbackReason, undefined);
});
