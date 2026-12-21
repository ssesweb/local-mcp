import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { detectAcpAgent, resolveAcpAgentDefinition } from "../../src/agents/acp-registry.js";
import { ISSUE_CODES, inspectDoubaoAuth } from "../../src/agents/availability.js";
import { createAgentHub, normalizeEngineName } from "../../src/agents/hub.js";
import { getEngineModelCatalog, parseDoubaoModelListJson } from "../../src/agents/model-catalog.js";
import {
  ENGINE_PERMISSION_SPECS,
  getEnginePermissionSpec,
  resolveAcpDispatchModeAndPolicy,
  resolveDoubaoPermissionArgs,
} from "../../src/agents/permission-modes.js";
import { resolveCliInvocation } from "../../src/agents/process-utils.js";
import { createDefaultProviders } from "../../src/agents/providers.js";
import { findBundledDoubaoCandidates, resolveDoubaoDataDir } from "../../src/agents/providers/bin-resolve.js";
import {
  DOUBAO_SESSION_LIST_TTL_MS,
  createDoubaoAdapter,
  normalizeDoubaoEffort,
  parseDoubaoConversationId,
  parseDoubaoLine,
} from "../../src/agents/providers/doubao.js";
import { resolveSessionControlCapabilities } from "../../src/agents/session-control.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createSessionController } from "../../src/ui/sessions.js";
import {
  loadDoubaoSessionDetail,
  parseDoubaoExportJson,
  parseDoubaoSessionListJson,
  scanDoubaoSessionIds,
  scanDoubaoSessions,
} from "../../src/ui/sessions/doubao.js";
import { DOUBAO_CLI_REFRESH_TTL_MS } from "../../src/ui/sessions/snapshot-store.js";
import { normalizeSessionLookupId } from "../../src/ui/sessions/controller-helpers.js";

async function makeTempDir(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "lmcp-doubao-test-")));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

test("doubao data dir, bundled binary candidates, ACP registry, aliases, and npm shim resolution", async (t) => {
  const root = await makeTempDir(t);
  const home = path.join(root, "home");
  const localAppData = path.join(root, "LocalAppData");

  assert.equal(
    resolveDoubaoDataDir({ platform: "win32", home, env: { LOCALAPPDATA: localAppData } }),
    path.join(localAppData, "doubao_cli")
  );
  assert.equal(
    resolveDoubaoDataDir({ platform: "darwin", home, env: {} }),
    path.join(home, "Library", "Application Support", "doubao_cli")
  );
  assert.equal(
    resolveDoubaoDataDir({ platform: "linux", home, env: { XDG_DATA_HOME: path.join(root, "xdg") } }),
    path.join(root, "xdg", "doubao_cli")
  );

  const overrideData = path.join(root, "custom-doubao-data");
  assert.equal(resolveDoubaoDataDir({ platform: "win32", home, env: { DOUBAO_DATA_DIR: overrideData } }), path.resolve(overrideData));

  const winExe = path.join(localAppData, "doubao_cli", "app", "current", "doubao.exe");
  await mkdir(path.dirname(winExe), { recursive: true });
  await writeFile(winExe, "stub", "utf8");

  const candidates = findBundledDoubaoCandidates({ platform: "win32", home, env: { LOCALAPPDATA: localAppData } });
  assert.ok(candidates.includes(winExe));

  const acpDef = resolveAcpAgentDefinition("doubao-cli");
  assert.equal(acpDef?.engine, "doubao");
  assert.deepEqual(acpDef?.acpArgs, ["acp", "serve"]);
  assert.equal(acpDef?.env?.DOUBAO_CLI_NO_UPDATE_CHECK, "1");

  const detected = detectAcpAgent("doubao", {
    platform: "win32",
    home,
    env: { PATH: "", LOCALAPPDATA: localAppData },
  });
  assert.equal(detected.acpSupported, true);
  assert.equal(detected.acpBin, winExe);
  assert.deepEqual(detected.acpArgs, ["acp", "serve"]);
  assert.equal(detected.protocolVersion, 1);

  assert.equal(normalizeEngineName("doubao"), "doubao");
  assert.equal(normalizeEngineName("doubao-cli"), "doubao");
  assert.equal(normalizeEngineName("doubao_cli"), "doubao");
  assert.equal(normalizeEngineName("doubao-acp"), "doubao");
  assert.equal(normalizeSessionLookupId("doubao-cli:7493829104123456789"), "doubao:7493829104123456789");

  if (process.platform === "win32") {
    const npmBin = path.join(root, "npm-global");
    const runCjs = path.join(npmBin, "node_modules", "@bytedance", "doubao-cli", "scripts", "run.cjs");
    await mkdir(path.dirname(runCjs), { recursive: true });
    await writeFile(
      path.join(npmBin, "node_modules", "@bytedance", "doubao-cli", "package.json"),
      JSON.stringify({ name: "@bytedance/doubao-cli", bin: { doubao: "scripts/run.cjs" } }),
      "utf8"
    );
    await writeFile(runCjs, "// stub", "utf8");
    const cmdPath = path.join(npmBin, "doubao.cmd");
    await writeFile(cmdPath, "@echo off\r\n", "utf8");

    const inv = resolveCliInvocation(cmdPath, ["--version"]);
    assert.equal(inv.args[0], runCjs);
    assert.deepEqual(inv.args.slice(1), ["--version"]);
  }
});

test("inspectDoubaoAuth distinguishes device-only (logged out) from stored session / account storage", async (t) => {
  const root = await makeTempDir(t);
  const home = path.join(root, "home");
  const localAppData = path.join(root, "LocalAppData");
  const env = { LOCALAPPDATA: localAppData };
  const loginDir = path.join(localAppData, "doubao_cli", "doubao-cli-pc-login");

  // Missing directory -> not logged in
  assert.equal(
    inspectDoubaoAuth({ home, env, platform: "win32", skipLiveAuthCommand: true }).loggedIn,
    false
  );

  // `device` file alone is created before login and MUST NOT count as logged in
  await mkdir(loginDir, { recursive: true });
  await writeFile(path.join(loginDir, "device"), "DCSW1-device-only", "utf8");
  assert.equal(
    inspectDoubaoAuth({ home, env, platform: "win32", skipLiveAuthCommand: true }).loggedIn,
    false
  );

  // authStatusFn override works cleanly
  assert.deepEqual(
    inspectDoubaoAuth({
      bin: "doubao",
      home,
      env,
      platform: "win32",
      authStatusFn: () => ({ loggedIn: true }),
    }),
    { loggedIn: true, reason: "auth_status" }
  );

  // Stored encrypted session file -> logged in
  await writeFile(path.join(loginDir, "session"), "DCSW1-encrypted-session-payload", "utf8");
  assert.deepEqual(
    inspectDoubaoAuth({ home, env, platform: "win32", skipLiveAuthCommand: true }),
    { loggedIn: true, reason: "stored_session" }
  );

  // Account db_storage.json fallback -> logged in
  await rm(path.join(loginDir, "session"), { force: true });
  const accDir = path.join(localAppData, "doubao_cli", "accounts", "uid-1001");
  await mkdir(accDir, { recursive: true });
  await writeFile(path.join(accDir, "db_storage.json"), JSON.stringify({ ok: true }), "utf8");
  assert.deepEqual(
    inspectDoubaoAuth({ home, env, platform: "win32", skipLiveAuthCommand: true }),
    { loggedIn: true, reason: "account_storage" }
  );
});

test("parseDoubaoLine parses official stream-json events, tool_use preservation, result, and auth errors", () => {
  const state = { sessionId: "", finalMessage: "", abortError: "" };

  parseDoubaoLine(JSON.stringify({ type: "system", subtype: "init", session_id: "7493829104123456789" }), state);
  assert.equal(state.sessionId, "7493829104123456789");

  parseDoubaoLine(
    JSON.stringify({
      type: "stream_event",
      session_id: "7493829104123456789",
      message_id: "msg-1",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } },
    }),
    state
  );
  parseDoubaoLine(
    JSON.stringify({
      type: "stream_event",
      session_id: "7493829104123456789",
      message_id: "msg-1",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Doubao" } },
    }),
    state
  );
  assert.equal(state.finalMessage, "Hello Doubao");

  // Tool use event without text block must not overwrite streamed text
  parseDoubaoLine(
    JSON.stringify({
      type: "assistant",
      session_id: "7493829104123456789",
      message: {
        id: "msg-1:tool_use:call-1",
        role: "assistant",
        content: [{ type: "tool_use", id: "call-1", name: "Read", input: { file_path: "README.md" } }],
      },
    }),
    state
  );
  assert.equal(state.finalMessage, "Hello Doubao");

  // Completed result envelope
  parseDoubaoLine(
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: "7493829104123456789",
      result: { type: "text", content: "Hello Doubao final answer." },
    }),
    state
  );
  assert.equal(state.finalMessage, "Hello Doubao final answer.");
  assert.equal(state.abortError, "");

  // Auth error envelope
  const errState = { sessionId: "", finalMessage: "", abortError: "" };
  parseDoubaoLine(
    JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["login_required"],
      error: { code: "login_required" },
    }),
    errState
  );
  assert.match(errState.abortError, /doubao login/i);

  // Plaintext stderr login_required
  const stderrState = { sessionId: "", finalMessage: "", abortError: "" };
  parseDoubaoLine("login_required: 当前未登录，请运行 `doubao login` 登录", stderrState, "stderr");
  assert.match(stderrState.abortError, /doubao login/i);
});

test("createDoubaoAdapter probe, dispatch, pushMessage, steer, permissions, and effort", async (t) => {
  const root = await makeTempDir(t);
  const home = path.join(root, "home");
  const localAppData = path.join(root, "LocalAppData");
  const workDir = path.join(root, "repo");
  await mkdir(workDir, { recursive: true });
  const env = { PATH: "", LOCALAPPDATA: localAppData };

  // 1. Not installed
  const missingAdapter = createDoubaoAdapter({ homeDir: home, env, platform: "win32" });
  const missingProbe = missingAdapter.probe();
  assert.equal(missingProbe.installed, false);
  assert.equal(missingProbe.available, false);
  assert.equal(missingProbe.issue, ISSUE_CODES.NOT_INSTALLED);

  // 2. Installed but not logged in
  const fakeBin = path.join(localAppData, "doubao_cli", "app", "current", "doubao.exe");
  await mkdir(path.dirname(fakeBin), { recursive: true });
  await writeFile(fakeBin, "stub", "utf8");
  const unauthProbe = createDoubaoAdapter({ homeDir: home, env, platform: "win32" }).probe();
  assert.equal(unauthProbe.installed, true);
  assert.equal(unauthProbe.cliInstalled, true);
  assert.equal(unauthProbe.cliReady, false);
  assert.equal(unauthProbe.available, false);
  assert.equal(unauthProbe.issue, ISSUE_CODES.NOT_LOGGED_IN);

  // 3. Logged in -> ready + dispatch / pushMessage / steer
  const loginDir = path.join(localAppData, "doubao_cli", "doubao-cli-pc-login");
  await mkdir(loginDir, { recursive: true });
  await writeFile(path.join(loginDir, "session"), "DCSW1-valid", "utf8");

  const calls = [];
  const adapter = createDoubaoAdapter({
    homeDir: home,
    env,
    platform: "win32",
    findBin: () => fakeBin,
    spawnCli: (opts) => {
      calls.push(opts);
      return { pid: 51000 + calls.length };
    },
  });

  const readyProbe = adapter.probe();
  assert.equal(readyProbe.available, true);
  assert.equal(readyProbe.cliReady, true);
  assert.equal(readyProbe.transport, "doubao_cli");

  const caps = resolveSessionControlCapabilities({ engine: "doubao", probe: readyProbe });
  assert.equal(caps.interruptSupported, true);
  assert.equal(caps.interruptStrategy, "process_kill");
  assert.equal(caps.steerSupported, false);

  const dispatched = await adapter.dispatch({
    prompt: "Analyze src/server.js",
    cwd: workDir,
    model: "doubao-seed-code",
    effort: "xhigh",
    mode: "ask_risky",
  });
  assert.equal(dispatched.transport, "doubao_cli");
  assert.equal(dispatched.remoteStopSupported, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [
    "-C",
    workDir,
    "-p",
    "Analyze src/server.js",
    "--output-format",
    "stream-json",
    "--model",
    "doubao-seed-code",
    "--effort",
    "xhigh",
    "--permission-mode",
    "ask_risky",
  ]);
  assert.equal(calls[0].env.DOUBAO_CLI_NO_UPDATE_CHECK, "1");

  // Bypass permission mode uses --dangerously-bypass-approvals-and-sandbox (no --permission-mode)
  await adapter.dispatch({ prompt: "-", cwd: workDir, mode: "bypass", effort: "off" });
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(!calls[1].args.includes("--permission-mode"));
  assert.equal(calls[1].args[calls[1].args.indexOf("-p") + 1], " -");
  assert.equal(calls[1].args[calls[1].args.indexOf("--effort") + 1], "none");

  // Resume numeric conversation ID & ACP conversation-<digits> prefix
  await adapter.pushMessage({
    targetId: "conversation-7493829104123456789",
    message: "Continue analysis",
    cwd: workDir,
    mode: "always_allow",
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].args, [
    "-C",
    workDir,
    "--resume",
    "7493829104123456789",
    "-p",
    "Continue analysis",
    "--output-format",
    "stream-json",
    "--permission-mode",
    "always_allow",
  ]);

  // Empty targetId falls back to -c (continue latest)
  await adapter.pushMessage({ targetId: "", message: "Continue latest", cwd: workDir });
  assert.equal(calls.length, 4);
  assert.ok(calls[3].args.includes("-c"));

  // Non-numeric targetId throws clear guidance
  await assert.rejects(
    () => adapter.pushMessage({ targetId: "not-numeric-id", message: "hi", cwd: workDir }),
    /numeric conversation ID/i
  );

  // Steer reports unsupported cleanly for hub priority-queue fallback
  const steerRes = await adapter.steer({ targetId: "7493829104123456789", message: "focus on tests", cwd: workDir });
  assert.equal(steerRes.supported, false);

  // Permission SSOT & ACP mapping checks
  assert.ok(ENGINE_PERMISSION_SPECS.doubao);
  assert.equal(getEnginePermissionSpec("doubao")?.kind, "native");
  assert.deepEqual(resolveDoubaoPermissionArgs("ask_always"), ["--permission-mode", "ask_always"]);
  assert.deepEqual(resolveDoubaoPermissionArgs("bypass"), ["--dangerously-bypass-approvals-and-sandbox"]);
  assert.deepEqual(resolveAcpDispatchModeAndPolicy({ engine: "doubao", mode: "ask_risky", profile: "acp" }), {
    modeId: "auto",
    policyMode: "balanced",
  });
  assert.deepEqual(resolveAcpDispatchModeAndPolicy({ engine: "doubao", mode: "bypass", profile: "acp" }), {
    modeId: "bypass_permissions",
    policyMode: "auto_approve",
  });
  assert.equal(normalizeDoubaoEffort("ultra"), "max");
  assert.equal(parseDoubaoConversationId("conversation-1234567890"), "1234567890");
});

test("doubao sessions scanner, CLI list/export parser, model catalog, and AgentHub integration", async (t) => {
  const root = await makeTempDir(t);
  const home = path.join(root, "home");
  const localAppData = path.join(root, "LocalAppData");
  const workDir = path.join(root, "proj-a");
  await mkdir(workDir, { recursive: true });
  const env = { PATH: "", LOCALAPPDATA: localAppData };

  // Seed local db_storage.json with ACP session mapping
  const accDir = path.join(localAppData, "doubao_cli", "accounts", "u1");
  await mkdir(accDir, { recursive: true });
  await writeFile(
    path.join(accDir, "db_storage.json"),
    JSON.stringify({
      "acp:session:conversation-7493829104123456789": JSON.stringify({
        id: "conversation-7493829104123456789",
        conversationId: "7493829104123456789",
        cwd: workDir,
      }),
    }),
    "utf8"
  );

  const scanned = scanDoubaoSessions(home, "", { env, platform: "win32" });
  assert.equal(scanned.length, 1);
  assert.equal(scanned[0].sessionId, "7493829104123456789");
  assert.equal(scanned[0].cwd, workDir);

  const scannedIds = scanDoubaoSessionIds(home, 20, { env, platform: "win32" });
  assert.equal(scannedIds[0]?.sessionId, "7493829104123456789");

  const detail = loadDoubaoSessionDetail(home, "7493829104123456789", null, { env, platform: "win32" });
  assert.equal(detail?.cwd, workDir);

  // Parse `doubao --list --json`
  const listParsed = parseDoubaoSessionListJson(
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: {
        type: "session_list",
        count: 1,
        sessions: [
          {
            session_id: "7493829104123456790",
            title: "Refactor auth flow",
            updated_at: "2026-12-17T23:00:00+08:00",
            cwd: workDir,
          },
        ],
        next_cursor: "abc123",
        has_more: true,
      },
    })
  );
  assert.equal(listParsed.sessions.length, 1);
  assert.equal(listParsed.sessions[0].sessionId, "7493829104123456790");
  assert.equal(listParsed.sessions[0].title, "Refactor auth flow");
  assert.equal(listParsed.nextCursor, "abc123");
  assert.equal(listParsed.hasMore, true);

  // Parse `doubao --export <id>`
  const exported = parseDoubaoExportJson(
    JSON.stringify([
      { query: "Summarize repo", response: "This is LocalMCP." },
      { query: "Add Doubao CLI", response: "Done." },
    ]),
    { sessionId: "7493829104123456790", cwd: workDir }
  );
  assert.equal(exported?.sessionId, "7493829104123456790");
  assert.equal(exported?.timeline?.length, 4);
  assert.equal(exported?.timeline?.[0]?.kind, "user");
  assert.equal(exported?.timeline?.[1]?.kind, "assistant");

  // Parse `doubao model list --json` & async catalog
  const modelJson = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: {
      type: "model_list",
      models: [
        {
          id: "doubao-seed-2.0-code",
          name: "Doubao Seed 2.0 Code",
          is_default: true,
          efforts: ["low", "medium", "high", "xhigh"],
          default_effort: "high",
        },
      ],
    },
  });
  const parsedModels = parseDoubaoModelListJson(modelJson);
  assert.equal(parsedModels.defaultModel, "doubao-seed-2.0-code");
  assert.equal(parsedModels.defaultEffort, "high");
  assert.deepEqual(parsedModels.efforts, ["low", "medium", "high", "xhigh"]);

  const fakeBin = path.join(localAppData, "doubao_cli", "app", "current", "doubao.exe");
  await mkdir(path.dirname(fakeBin), { recursive: true });
  await writeFile(fakeBin, "stub", "utf8");
  const catalog = await getEngineModelCatalog({
    homeDir: home,
    env,
    probes: [{ engine: "doubao", cliReady: true, executable: fakeBin }],
    findDoubaoBin: () => fakeBin,
    execFileFn: async () => ({ stdout: modelJson, stderr: "" }),
  });
  assert.equal(catalog.doubao?.defaultModel, "doubao-seed-2.0-code");
  assert.equal(catalog.doubao?.models?.length, 1);

  // AgentHub end-to-end probe, numeric session ID routing, and default provider registration
  const loginDir = path.join(localAppData, "doubao_cli", "doubao-cli-pc-login");
  await mkdir(loginDir, { recursive: true });
  await writeFile(path.join(loginDir, "session"), "DCSW1-valid", "utf8");

  const defaultProviders = createDefaultProviders({ homeDir: home, env });
  assert.ok(defaultProviders.has("doubao"));

  const dispatchedCalls = [];
  const customDoubao = createDoubaoAdapter({
    homeDir: home,
    env,
    platform: "win32",
    findBin: () => fakeBin,
    spawnCli: (opts) => {
      dispatchedCalls.push(opts);
      return { pid: process.pid };
    },
  });
  const hub = createAgentHub({
    baseDir: path.join(root, "store"),
    homeDir: home,
    env,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    providers: new Map([["doubao", customDoubao]]),
  });
  t.after(async () => {
    await hub.close();
  });

  const probes = hub.probeEngines({ force: true });
  const doubaoProbe = probes.find((p) => p.engine === "doubao");
  assert.equal(doubaoProbe?.available, true);
  assert.equal(doubaoProbe?.acpSupported, true);
  assert.equal(doubaoProbe?.protocolVersion, 1);

  // Follow-up to numeric 19-digit session ID MUST NOT be rejected as short hex prefix
  const follow = await hub.dispatchTask({
    target: "doubao:7493829104123456789",
    prompt: "Follow up on numeric conversation ID",
    cwd: workDir,
  });
  assert.equal(follow.ok, true);
  assert.equal(follow.task?.engine, "doubao");
  assert.equal(follow.task?.sessionId, "7493829104123456789");
  assert.equal(dispatchedCalls.length, 1);
  assert.ok(dispatchedCalls[0].args.includes("--resume"));
  assert.ok(dispatchedCalls[0].args.includes("7493829104123456789"));

  // Steering while active turn is working falls back cleanly to priority queue with explicit hint
  const steered = await hub.dispatchTask({
    target: "doubao:7493829104123456789",
    prompt: "Focus on auth edge cases",
    delivery_mode: "steer",
    cwd: workDir,
  });
  assert.equal(steered.ok, true);
  assert.equal(steered.queued, true);
  assert.equal(steered.priority, "high");
  assert.equal(steered.steerSupported, false);
  assert.equal(steered.steerFallback, "priority_queue");
  assert.match(String(steered.hint || ""), /delivery_mode='interrupt'/i);

  // ACP profile dispatch exercises `doubao acp serve` with Doubao mode/policy mapping
  const hostDoubaoDataDir =
    process.platform === "win32"
      ? path.join(localAppData, "doubao_cli")
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support", "doubao_cli")
        : path.join(home, ".local", "share", "doubao_cli");
  const fakeAcpBin = path.join(
    hostDoubaoDataDir,
    "app",
    "current",
    process.platform === "win32" ? "doubao.exe" : "doubao"
  );
  if (fakeAcpBin !== fakeBin) {
    await mkdir(path.dirname(fakeAcpBin), { recursive: true });
    await writeFile(fakeAcpBin, "#!/bin/sh\n", "utf8");
  }
  const acpCalls = [];
  const acpHub = createAgentHub({
    baseDir: path.join(root, "store-acp"),
    homeDir: home,
    env,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    acpClientFactory: (opts) => {
      acpCalls.push({ kind: "factory", opts });
      return Object.assign(new EventEmitter(), {
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
        protocolVersion: 1,
        _sessions: new Map(),
        async start() {},
        async initialize() {
          return {
            protocolVersion: 1,
            agentInfo: { name: "doubao", version: "2.41.1" },
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
            authMethods: [],
          };
        },
        async newSession(params) {
          acpCalls.push({ kind: "newSession", params });
          this._sessions.set("conversation-7493829104123456800", { cwd: params.cwd, configOptions: [] });
          return { sessionId: "conversation-7493829104123456800", modes: { currentModeId: "default" } };
        },
        async setMode(sessionId, modeId) {
          acpCalls.push({ kind: "setMode", sessionId, modeId });
        },
        async prompt(params) {
          acpCalls.push({ kind: "prompt", params });
          return { stopReason: "end_turn" };
        },
        cancel() {},
        async close() {},
      });
    },
  });
  t.after(async () => {
    await acpHub.close();
  });

  const acpDispatch = await acpHub.dispatchTask({
    engine: "acp:doubao",
    prompt: "Run ACP test",
    mode: "ask_risky",
    cwd: workDir,
  });
  assert.equal(acpDispatch.ok, true);
  assert.equal(acpDispatch.transport, "acp");
  const factoryCall = acpCalls.find((c) => c.kind === "factory");
  assert.equal(factoryCall?.opts?.command, fakeAcpBin);
  assert.deepEqual(factoryCall?.opts?.args, ["acp", "serve"]);
  assert.equal(factoryCall?.opts?.env?.DOUBAO_CLI_NO_UPDATE_CHECK, "1");
  const modeCall = acpCalls.find((c) => c.kind === "setMode");
  assert.equal(modeCall?.modeId, "auto");
});

test("Issue #65: getEngineModelCatalog resolves Windows .cmd shims safely via resolveCliInvocation and logs failures instead of silent catch", async (t) => {
  const root = await makeTempDir(t);
  const home = path.join(root, "home");
  const npmBin = path.join(root, "npm-global");
  await mkdir(npmBin, { recursive: true });

  // 1. npm-installed doubao.cmd with JS entry resolves directly to Node + run.cjs (no raw .cmd spawn EINVAL)
  const runCjs = path.join(npmBin, "node_modules", "@bytedance", "doubao-cli", "scripts", "run.cjs");
  await mkdir(path.dirname(runCjs), { recursive: true });
  await writeFile(
    path.join(npmBin, "node_modules", "@bytedance", "doubao-cli", "package.json"),
    JSON.stringify({ name: "@bytedance/doubao-cli", bin: { doubao: "scripts/run.cjs" } }),
    "utf8"
  );
  await writeFile(runCjs, "// stub", "utf8");
  const doubaoCmd = path.join(npmBin, "doubao.cmd");
  await writeFile(doubaoCmd, "@echo off\r\n", "utf8");

  const modelJson = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: {
      type: "models",
      models: [{ id: "doubao-seed-2.0-code", name: "Doubao Seed 2.0 Code", is_default: true, efforts: ["low", "high"], default_effort: "high" }],
    },
  });

  const npmCalls = [];
  const npmCat = await getEngineModelCatalog({
    homeDir: home,
    env: { PATH: "", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    platform: "win32",
    force: true,
    probes: [
      { engine: "antigravity", cliReady: false },
      { engine: "doubao", cliReady: true, executable: doubaoCmd },
    ],
    findAgyBin: () => "",
    findDoubaoBin: () => doubaoCmd,
    execFileFn: async (bin, args, opts) => {
      npmCalls.push({ bin, args, opts });
      assert.doesNotMatch(bin, /\.cmd$/i, "must never spawn raw .cmd directly on Windows");
      return { stdout: modelJson, stderr: "" };
    },
  });
  assert.equal(npmCalls.length, 1);
  assert.equal(npmCalls[0].args[0], runCjs);
  assert.deepEqual(npmCalls[0].args.slice(1), ["model", "list", "--json"]);
  assert.equal(npmCalls[0].opts.env.DOUBAO_CLI_NO_UPDATE_CHECK, "1");
  assert.equal(npmCat.doubao?.models?.length, 1);
  assert.equal(npmCat.doubao?.defaultModel, "doubao-seed-2.0-code");

  // 2. Generic standalone .cmd shim without JS entry wraps through ComSpec /d /c (no raw .cmd spawn EINVAL)
  const genericCmd = path.join(root, "standalone", "doubao.cmd");
  const agyCmd = path.join(root, "standalone", "agy.cmd");
  await mkdir(path.dirname(genericCmd), { recursive: true });
  await writeFile(genericCmd, "@echo off\r\n", "utf8");
  await writeFile(agyCmd, "@echo off\r\n", "utf8");

  const wrapperCalls = [];
  const wrapperCat = await getEngineModelCatalog({
    homeDir: home,
    env: { PATH: "", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    platform: "win32",
    force: true,
    probes: [
      { engine: "doubao", cliReady: true, executable: genericCmd },
      { engine: "antigravity", cliReady: true, executable: agyCmd },
    ],
    findDoubaoBin: () => genericCmd,
    findAgyBin: () => agyCmd,
    execFileFn: async (bin, args) => {
      wrapperCalls.push({ bin, args });
      if (args.includes("models")) {
        return { stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\n", stderr: "" };
      }
      return { stdout: modelJson, stderr: "" };
    },
  });
  assert.equal(wrapperCalls.length, 2);
  for (const c of wrapperCalls) {
    assert.equal(c.bin, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(c.args.slice(0, 2), ["/d", "/c"]);
  }
  assert.equal(wrapperCat.doubao?.models?.length, 1);
  assert.ok(wrapperCat.antigravity?.models?.some((m) => m.id === "gemini-4-neon-high"));

  // 3. Failure emits structured warning with error code/message instead of silent catch {}
  const warnings = [];
  const failingCmd = path.join(root, "failing", "doubao.cmd");
  const failCat = await getEngineModelCatalog({
    homeDir: home,
    env: { PATH: "", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    platform: "win32",
    force: true,
    probes: [
      { engine: "antigravity", cliReady: false },
      { engine: "doubao", cliReady: true, executable: failingCmd },
    ],
    findAgyBin: () => "",
    findDoubaoBin: () => failingCmd,
    onWarn: (msg) => warnings.push(msg),
    execFileFn: async () => {
      const err = new Error("spawn EINVAL");
      err.code = "EINVAL";
      throw err;
    },
  });
  assert.deepEqual(failCat.doubao?.models, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\[ModelCatalog\] doubao model probe failed \(doubao\.cmd\): code=EINVAL spawn EINVAL/);
});

test("Issue #68: doubao_cli source tagging, >=30m anti-polling TTL, default acp:doubao new sessions, and numeric --resume compatibility", async (t) => {
  assert.ok(DOUBAO_SESSION_LIST_TTL_MS >= 30 * 60 * 1000);
  assert.ok(DOUBAO_CLI_REFRESH_TTL_MS >= 30 * 60 * 1000);

  const root = await makeTempDir(t);
  const home = path.join(root, "home");
  const localAppData = path.join(root, "LocalAppData");
  const workDir = path.join(root, "repo");
  await mkdir(workDir, { recursive: true });
  const env = { PATH: "", LOCALAPPDATA: localAppData };

  // 1. parseDoubaoSessionListJson tags source: "doubao_cli" while preserving fields
  const parsed = parseDoubaoSessionListJson(
    JSON.stringify({
      sessions: [
        {
          session_id: "7493829104123456791",
          title: "Fix SSD log churn",
          updated_at: "2026-12-19T10:00:00Z",
          cwd: workDir,
        },
      ],
    })
  );
  assert.equal(parsed.sessions.length, 1);
  assert.equal(parsed.sessions[0].source, "doubao_cli");
  assert.equal(parsed.sessions[0].sessionId, "7493829104123456791");
  assert.equal(parsed.sessions[0].title, "Fix SSD log churn");
  assert.equal(parsed.sessions[0].cwd, workDir);

  // 2. Provider refreshProbe enforces >= 30 min TTL + in-flight dedup (never hammers doubao.exe --list)
  const fakeBin = path.join(localAppData, "doubao_cli", "app", "current", "doubao.exe");
  await mkdir(path.dirname(fakeBin), { recursive: true });
  await writeFile(fakeBin, "stub", "utf8");
  const loginDir = path.join(localAppData, "doubao_cli", "doubao-cli-pc-login");
  await mkdir(loginDir, { recursive: true });
  await writeFile(path.join(loginDir, "session"), "DCSW1-valid", "utf8");

  let fakeNow = 1_700_000_000_000;
  let execCount = 0;
  const adapter = createDoubaoAdapter({
    homeDir: home,
    env,
    platform: "win32",
    findBin: () => fakeBin,
    now: () => fakeNow,
    execCli: async () => {
      execCount += 1;
      return {
        stdout: JSON.stringify({
          sessions: [
            {
              session_id: "7493829104123456791",
              title: `Refresh #${execCount}`,
              updated_at: new Date(fakeNow).toISOString(),
              cwd: workDir,
            },
          ],
        }),
        stderr: "",
      };
    },
  });

  // fast probe skips CLI listing
  await adapter.refreshProbe({ fast: true });
  assert.equal(execCount, 0);

  // Startup refresh runs once; concurrent calls dedupe
  await Promise.all([adapter.refreshProbe(), adapter.refreshProbe()]);
  assert.equal(execCount, 1);
  assert.equal(adapter.listSessions()[0]?.source, "doubao_cli");

  // Repeated polling at 15s / 10m / 29m59s MUST NOT re-invoke doubao --list
  fakeNow += 15_000;
  await adapter.refreshProbe();
  fakeNow += 10 * 60 * 1000;
  await adapter.refreshProbe();
  fakeNow += 19 * 60 * 1000;
  await adapter.refreshProbe();
  assert.equal(execCount, 1);

  // Explicit manual refresh bypasses TTL
  await adapter.refreshProbe({ force: true });
  assert.equal(execCount, 2);

  // After >= 30 minutes, non-forced refresh is allowed once again
  fakeNow += DOUBAO_SESSION_LIST_TTL_MS;
  await adapter.refreshProbe();
  assert.equal(execCount, 3);
  assert.equal(adapter.listSessions()[0]?.title, "Refresh #3");

  // 3. createNewSession() routes doubao / doubao-cli / doubao_cli to acp:doubao by default,
  //    while respecting explicit profile: "cli" and preserving historic numeric --resume
  const config = createRuntimeConfig({
    cwd: workDir,
    env: {
      LOCAL_CONTROL_ROOTS: workDir,
      ALLOW_AGENTS: "1",
    },
  });
  const dispatchCalls = [];
  const fakeHub = {
    env,
    store: {
      listRegistered: () => [],
      listTasks: () => [],
      getTask: () => null,
      createTask: (t) => ({ taskId: "t-resume", ...t }),
      updateTask: () => {},
    },
    providers: new Map([
      [
        "doubao",
        {
          name: "doubao",
          usesCustomSpawnCli: false,
          probe: () => ({
            engine: "doubao",
            available: true,
            installed: true,
            cliReady: true,
            acpSupported: true,
            transport: "doubao_cli",
          }),
          listSessions: () => adapter.listSessions(),
          pushMessage: async () => ({ delivered: true, transport: "doubao_cli", pid: process.pid }),
        },
      ],
    ]),
    probeEngines: () => [
      {
        engine: "doubao",
        available: true,
        installed: true,
        cliReady: true,
        acpSupported: true,
        transport: "doubao_cli",
      },
    ],
    acpManager: {
      hasCustomClientFactory: true,
      hasSession: () => false,
      listKnownSessions: () => [],
    },
    async dispatchTask(args) {
      dispatchCalls.push(args);
      return {
        ok: true,
        task: {
          taskId: `t-${dispatchCalls.length}`,
          engine: "doubao",
          sessionId: `conversation-749382910412345680${dispatchCalls.length}`,
        },
      };
    },
  };

  const ctl = createSessionController({
    config,
    agentHub: fakeHub,
    homeDir: home,
    env,
    dbPath: "",
    enableTurnIndexer: false,
    enableBackgroundSync: false,
  });
  t.after(() => ctl.close());

  for (const alias of ["doubao", "doubao-cli", "doubao_cli"]) {
    await ctl.createNewSession({ engine: alias, cwd: workDir, prompt: `Hello via ${alias}` });
    const last = dispatchCalls[dispatchCalls.length - 1];
    assert.equal(last.engine, "acp:doubao");
    assert.equal(last.profile, "acp");
  }

  // Explicit CLI opt-out stays on CLI
  await ctl.createNewSession({ engine: "doubao", profile: "cli", cwd: workDir, prompt: "Explicit CLI" });
  const cliCall = dispatchCalls[dispatchCalls.length - 1];
  assert.equal(cliCall.engine, "doubao");
  assert.equal(cliCall.profile, undefined);

  // Historic numeric-ID doubao_cli session still follows up via doubao --resume (not ACP)
  const resumeCalls = [];
  const resumeAdapter = createDoubaoAdapter({
    homeDir: home,
    env,
    platform: "win32",
    findBin: () => fakeBin,
    spawnCli: (opts) => {
      resumeCalls.push(opts);
      return { pid: process.pid };
    },
    execCli: async () => ({
      stdout: JSON.stringify({
        sessions: [
          {
            session_id: "7493829104123456791",
            title: "Historic CLI session",
            updated_at: "2026-12-19T10:00:00Z",
            cwd: workDir,
          },
        ],
      }),
      stderr: "",
    }),
  });
  await resumeAdapter.refreshProbe({ force: true });

  const realHub = createAgentHub({
    baseDir: path.join(root, "store-resume"),
    homeDir: home,
    env,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    providers: new Map([["doubao", resumeAdapter]]),
  });
  t.after(async () => {
    await realHub.close();
  });

  const resumeCtl = createSessionController({
    config,
    agentHub: realHub,
    homeDir: home,
    env,
    dbPath: "",
    enableTurnIndexer: false,
    enableBackgroundSync: false,
  });
  t.after(() => resumeCtl.close());

  // Mock CLI-only provider (usesCustomSpawnCli=true) falls back cleanly to CLI on createNewSession
  await resumeCtl.createNewSession({ engine: "doubao", cwd: workDir, prompt: "Fallback CLI create" });
  assert.equal(resumeCalls.length, 1);
  assert.ok(!resumeCalls[0].args.includes("--resume"));

  // Existing historic numeric-ID session resumes via --resume
  const sent = await resumeCtl.sendToSession({
    id: "doubao:7493829104123456791",
    prompt: "Continue numeric session",
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.transport, "doubao_cli");
  assert.equal(resumeCalls.length, 2);
  assert.ok(resumeCalls[1].args.includes("--resume"));
  assert.ok(resumeCalls[1].args.includes("7493829104123456791"));
});
