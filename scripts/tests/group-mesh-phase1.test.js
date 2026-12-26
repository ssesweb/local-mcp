import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

import { createAntigravityAdapter } from "../../src/agents/providers/antigravity.js";
import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { buildMeshSkillFiles } from "../../src/core/mesh.js";
import { createPeerStore } from "../../src/peers/store.js";
import {
  computeDispatchHash,
  evaluateChainBudget,
  parseArbitrationVerdict,
} from "../../src/rooms/arbitration.js";
import { createRoomService, shouldSuppressTerminalPostAfterRoomPost } from "../../src/rooms/service.js";
import { BUILTIN_TRIGGER_KEYS } from "../../src/rooms/triggers.js";
import { createAgentTools } from "../../src/tools/agents.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createUiRouter } from "../../src/ui/api.js";
import { buildAcpHandoffPromptBlocks, readHandoffSnapshot, supportsProtocolContextHook } from "../../src/ui/handoff.js";
import { createSessionController } from "../../src/ui/sessions.js";
import { openUiDb } from "../../src/ui/ui-db.js";

test("readonly group messages allow humans while rejecting agent routing before side effects", async (t) => {
  const events = [];
  let attachmentReads = 0;
  let resolveAttachmentImpl = async () => [];
  let dispatchCalls = 0;
  const config = { state: { allowAgents: false, deviceId: "readonly-test-device", serverName: "Test" } };
  const service = createRoomService({
    config,
    agentHub: { dispatchTask: async () => { dispatchCalls += 1; throw new Error("unexpected dispatch"); } },
    attachmentStore: { resolveAttachments: async () => { attachmentReads += 1; return resolveAttachmentImpl(); } },
    onEvent: (event) => events.push(event),
    enableScheduleTimer: false,
  });
  t.after(() => service.close());

  const room = service.createRoom({ title: "Human and Agent" }).room;
  service.addHumanMember(room.id, { alias: "alice", displayName: "Alice" });
  service.bindExistingSessionMember(room.id, { alias: "bot", engine: "codex", sessionId: "readonly-bot", role: "master" });
  const humanPost = await service.postHumanMessage(room.id, { content: "@alice hello" });
  assert.equal(humanPost.message.content, "@alice hello");
  assert.deepEqual(humanPost.dispatches, []);
  assert.equal(service.repo.listMessages(room.id).length, 1);

  const humansOnly = service.createRoom({ title: "Humans only" }).room;
  const noAgentPost = await service.postHumanMessage(humansOnly.id, { content: "ordinary human conversation" });
  assert.equal(noAgentPost.message.content, "ordinary human conversation");
  assert.deepEqual(noAgentPost.dispatches, []);

  const assertRejectedWithoutSideEffects = async (content) => {
    const messages = service.repo.listMessages(room.id);
    const chains = service.repo.listActiveChains(room.id);
    const storedRoom = service.repo.getRoom(room.id);
    const triggers = service.repo.listTriggers(room.id);
    const beforeAttachmentReads = attachmentReads;
    events.length = 0;
    await assert.rejects(service.postHumanMessage(room.id, { content, attachments: [{ id: "ignored" }] }), /ALLOW_AGENTS/);
    assert.deepEqual(service.repo.listMessages(room.id), messages);
    assert.deepEqual(service.repo.listActiveChains(room.id), chains);
    assert.deepEqual(service.repo.getRoom(room.id), storedRoom);
    assert.deepEqual(service.repo.listTriggers(room.id), triggers);
    assert.equal(attachmentReads, beforeAttachmentReads);
    assert.deepEqual(events, []);
    assert.equal(dispatchCalls, 0);
  };
  await assertRejectedWithoutSideEffects("@bot review");
  await assertRejectedWithoutSideEffects("@alice @bot review");
  await assertRejectedWithoutSideEffects("@all review");
  await assertRejectedWithoutSideEffects("unmentioned default master");

  service.createTrigger(room.id, { name: "keyword", triggerType: "keyword_regex_slash", config: { keywords: ["urgent"] }, action: { targetAlias: "bot" } });
  await assertRejectedWithoutSideEffects("@alice urgent");
  service.createTrigger(room.id, { name: "fallback", triggerType: "mention_or_master", config: { fallbackToMaster: true }, action: {} });
  await assertRejectedWithoutSideEffects("@alice hello again");

  const raceRoom = service.createRoom({ title: "Permission race" }).room;
  service.addHumanMember(raceRoom.id, { alias: "alice", displayName: "Alice" });
  service.bindExistingSessionMember(raceRoom.id, { alias: "bot", engine: "codex", sessionId: "race-bot", role: "master" });
  let unblock;
  resolveAttachmentImpl = () => new Promise((resolve) => { unblock = resolve; });
  config.state.allowAgents = true;
  const beforeRaceMessages = service.repo.listMessages(raceRoom.id);
  const beforeRaceChains = service.repo.listActiveChains(raceRoom.id);
  events.length = 0;
  const pending = service.postHumanMessage(raceRoom.id, { content: "@bot review", attachments: [{ id: "race" }] });
  assert.equal(typeof unblock, "function");
  config.state.allowAgents = false;
  unblock([]);
  await assert.rejects(pending, /ALLOW_AGENTS/);
  assert.deepEqual(service.repo.listMessages(raceRoom.id), beforeRaceMessages);
  assert.deepEqual(service.repo.listActiveChains(raceRoom.id), beforeRaceChains);
  assert.deepEqual(events, []);
  assert.equal(dispatchCalls, 0);

  // A trigger enabled while attachments resolve must also be evaluated before writing.
  const pendingHuman = service.postHumanMessage(raceRoom.id, { content: "@alice hello", attachments: [{ id: "race" }] });
  service.createTrigger(raceRoom.id, { name: "late fallback", triggerType: "mention_or_master", config: { fallbackToMaster: true }, action: {} });
  const beforeTrigger = service.repo.listTriggers(raceRoom.id);
  events.length = 0;
  unblock([]);
  await assert.rejects(pendingHuman, /ALLOW_AGENTS/);
  assert.deepEqual(service.repo.listMessages(raceRoom.id), beforeRaceMessages);
  assert.deepEqual(service.repo.listActiveChains(raceRoom.id), beforeRaceChains);
  assert.deepEqual(service.repo.listTriggers(raceRoom.id), beforeTrigger);
  assert.deepEqual(events, []);
  assert.equal(dispatchCalls, 0);
});

test("legacy rooms resolve a missing owner without preflight writes", async (t) => {
  const rawDb = openUiDb(":memory:");
  assert.equal(rawDb.rooms.getOwnerProfile({ createIfMissing: false }), null);
  assert.ok(rawDb.rooms.getOwnerProfile().ownerId);
  rawDb.close();

  for (const allowAgents of [false, true]) {
    const config = { state: { allowAgents, deviceId: "legacy-test-device", serverName: "Test" } };
    let dispatchCalls = 0;
    const service = createRoomService({
      config,
      agentHub: { dispatchTask: async () => { dispatchCalls += 1; throw new Error("unexpected dispatch"); } },
      enableScheduleTimer: false,
    });
    t.after(() => service.close());
    service.saveOwnerProfile({ alias: "legacyowner", displayName: "Legacy Owner" });
    const room = service.createRoom({ title: "Legacy room" }).room;
    service.bindExistingSessionMember(room.id, { alias: "bot", engine: "codex", sessionId: "legacy-bot", role: "master" });
    const owner = service.repo.listMembers(room.id).find((member) => member.kind === "human" && member.role === "owner");
    assert.ok(owner);
    service.repo.removeMember(owner.id);
    const beforeMembers = service.repo.listMembers(room.id);
    if (!allowAgents) {
      const beforeRoom = service.repo.getRoom(room.id);
      await assert.rejects(service.postHumanMessage(room.id, { content: "@bot review" }), /ALLOW_AGENTS/);
      assert.deepEqual(service.repo.listMembers(room.id), beforeMembers, "rejected preflight must not restore owner");
      assert.deepEqual(service.repo.getRoom(room.id), beforeRoom);
      assert.equal(service.repo.listMessages(room.id).length, 0);
      assert.equal(service.repo.listActiveChains(room.id).length, 0);
    }
    const result = await service.postHumanMessage(room.id, { content: "@legacyowner hello" });
    assert.deepEqual(result.dispatches, []);
    assert.equal(result.message.content, "@legacyowner hello");
    assert.ok(service.repo.listMembers(room.id).some((member) => member.kind === "human" && member.role === "owner"));
    assert.equal(dispatchCalls, 0);
  }
});

function createMockAgentProvider(engineName, onDispatch) {
  let seq = 0;
  return {
    probe: () => ({
      engine: engineName,
      installed: true,
      available: true,
      running: true,
      supportsPush: true,
      foregroundPush: false,
      queueSupported: true,
      transport: "mock",
    }),
    async dispatch(params) {
      seq += 1;
      const sessionId = `${engineName}-sess-${seq}`;
      const res = (await onDispatch?.({ ...params, mode: "dispatch", sessionId })) || {};
      return {
        sessionId: res.sessionId || sessionId,
        status: res.status || "working",
        statusMessage: res.statusMessage || "running",
        initialOutput: res.initialOutput || "",
        transport: "mock",
        remoteStopSupported: true,
      };
    },
    async pushMessage(params) {
      const res = (await onDispatch?.({ ...params, mode: "push", sessionId: params.targetId })) || {};
      if (res.completeImmediately && params.taskId && params.store) {
        params.store.updateTask(params.taskId, {
          status: res.status || "completed",
          statusMessage: res.summary || "done",
          result: { summary: res.summary || "done", sessionId: params.targetId },
        });
      }
      return {
        sessionId: params.targetId || `${engineName}-push`,
        transport: "mock",
        remoteStopSupported: true,
      };
    },
    async cancel() {
      return { processKilled: true, remoteStopSupported: true };
    },
  };
}

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs =
      bin === "py"
        ? ["-3", "-c", "import playwright; print('ok')"]
        : ["-c", "import playwright; print('ok')"];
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

test("Group Mesh SQLite WAL persistence, Bot Templates with POLICY_ACK, and dual-mode multi-device member join", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-persist-"));
  const dbFile = path.join(tmpRoot, "ui-cache.sqlite");
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  let uiDb2 = null;
  let service2 = null;
  t.after(() => {
    try { service2?.close?.(); } catch {}
    try { uiDb2?.close?.(); } catch {}
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const dispatches = [];
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-test-secret-01", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const peerStore = createPeerStore({ config, artifactDir: tmpRoot, allowMemoryFallback: true });
  peerStore.upsertPeer({
    deviceId: "mac_remote_01",
    alias: "MacStudio",
    platform: "darwin",
    permission: "full",
    outboundToken: "lmcp_pt_remote_test",
  });

  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      ["codex", createMockAgentProvider("codex", (p) => { dispatches.push(p); })],
    ]),
  });
  const uiDb1 = openUiDb(dbFile);
  const service1 = createRoomService({
    uiDb: uiDb1,
    config,
    agentHub: hub,
    peerStore,
    enableScheduleTimer: false,
  });

  const tpl = service1.upsertTemplate({
    name: "Security Reviewer",
    engine: "codex",
    defaultModel: "gpt-5.4",
    sandboxRoot: repoDir,
    mountBoundaries: ["src/rooms", "docs"],
    policyMd: "Read-only audit inside sandbox.",
    policyAckToken: "policy-ack-sec99",
    rolePrompt: "Audit security boundaries.",
  });
  assert.equal(tpl.policyAckToken, "policy-ack-sec99");
  assert.deepEqual(tpl.mountBoundaries, ["src/rooms", "docs"]);

  const created = service1.createRoom({ title: "Release War Room", cwd: repoDir });
  assert.equal(created.triggers.length, 2);
  assert.ok(created.triggers.some((tr) => tr.builtinKey === BUILTIN_TRIGGER_KEYS.WORKER_DONE_TO_MASTER));
  assert.ok(created.triggers.some((tr) => tr.builtinKey === BUILTIN_TRIGGER_KEYS.SOFT_ARBITER));

  // Mode 1: Bind local + paired remote peer session
  const mLocal = service1.bindExistingSessionMember(created.room.id, {
    alias: "lead",
    engine: "codex",
    sessionId: "11111111-2222-4333-8444-555555555555",
    role: "master",
  });
  const mRemote = service1.bindExistingSessionMember(created.room.id, {
    alias: "mac-worker",
    deviceId: "mac_remote_01",
    engine: "claude",
    sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    role: "worker",
  });
  assert.equal(mLocal.role, "master");
  assert.equal(mRemote.deviceLabel, "MacStudio");

  // Mode 2: Instantiate from reusable Bot Template
  const mTpl = await service1.addMemberFromTemplate(created.room.id, {
    templateId: tpl.id,
    alias: "secbot",
    instantiateNow: true,
  });
  assert.equal(mTpl.kind, "template_session");
  assert.equal(mTpl.templateId, tpl.id);
  assert.equal(mTpl.policyAckToken, "policy-ack-sec99");
  assert.equal(mTpl.policyAcked, false);
  assert.ok(dispatches.some((d) => String(d.prompt || "").includes("policy-ack-sec99")));

  // Acknowledge POLICY_ACK via room_post
  await service1.postAgentMessage(created.room.id, {
    memberId: mTpl.id,
    content: "Ready. Confirmed policy-ack-sec99.",
  });
  const afterAck = service1.getRoomDetail(created.room.id);
  assert.equal(afterAck.room.deviceCount, 2);
  assert.equal(afterAck.room.humanCount, 1);
  assert.equal(afterAck.room.botCount, 3);
  assert.equal(afterAck.room.memberCount, 4);
  assert.equal(afterAck.room.telemetryBadge, "[2 DEV · 3 BOT]");
  assert.equal(afterAck.members.find((m) => m.id === mTpl.id)?.policyAcked, true);

  service1.close();
  uiDb1.close();
  await hub.close();

  // Reopen SQLite file to verify durable persistence
  uiDb2 = openUiDb(dbFile);
  service2 = createRoomService({ uiDb: uiDb2, config, enableScheduleTimer: false });
  const persistedRooms = service2.listRooms();
  assert.equal(persistedRooms.length, 1);
  assert.equal(persistedRooms[0].title, "Release War Room");
  assert.equal(service2.listTemplates().length, 1);
  assert.equal(service2.getRoomDetail(created.room.id).messages.length, 1);
});

test("Locked Master routing, /handoff anchor recall via agent_notify, and Worker completion auto reverse-wakeup to Master", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-orch-"));
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const delivered = [];
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-orch-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      [
        "codex",
        createMockAgentProvider("codex", (p) => {
          delivered.push({ engine: "codex", targetId: p.targetId || p.sessionId, text: p.message || p.prompt });
        }),
      ],
    ]),
  });
  const roomService = createRoomService({ config, agentHub: hub, enableScheduleTimer: false });
  hub.setRoomService(roomService);
  const registry = createToolRegistry({ config, auth, audit, agentHub: hub });
  t.after(async () => {
    roomService.close();
    await hub.close();
  });

  const { room } = roomService.createRoom({ title: "Core Squad", cwd: repoDir });
  const master = roomService.bindExistingSessionMember(room.id, {
    alias: "master-bot",
    engine: "codex",
    sessionId: "11111111-1111-4111-8111-111111111111",
    role: "master",
  });
  const worker = roomService.bindExistingSessionMember(room.id, {
    alias: "worker-1",
    engine: "codex",
    sessionId: "22222222-2222-4222-8222-222222222222",
    role: "worker",
  });

  // 1. Human sends unmentioned message -> ONLY locked master wakes up
  const post1 = await roomService.postHumanMessage(room.id, { content: "Investigate test failure" });
  assert.equal(post1.dispatches.length, 1);
  assert.equal(post1.dispatches[0].alias, "master-bot");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].targetId, master.sessionId);
  assert.ok(!delivered[0].text.includes("ORCHESTRATOR_ONLY=true"), "orchestratorOnly defaults to false");
  await hub.getOrUpdateResult({ task_id: post1.dispatches[0].taskId, action: "complete", result_text: "Master investigated." });

  // 2. Toggle orchestratorOnly=true and dispatch again -> Master gets explicit orchestrator directive
  roomService.updateRoom(room.id, { orchestratorOnly: true });
  const post2 = await roomService.postHumanMessage(room.id, { content: "Plan migration" });
  assert.ok(delivered[delivered.length - 1].text.includes("ORCHESTRATOR_ONLY=true"));
  await hub.getOrUpdateResult({ task_id: post2.dispatches[0].taskId, action: "complete", result_text: "Plan drafted." });

  // 3. Human or Master dispatches @worker-1 with /handoff -> Worker receives anchor URI + handoff directive
  const postHandoff = await roomService.postHumanMessage(room.id, {
    content: "/handoff @worker-1 Patch parser module",
  });
  assert.equal(postHandoff.dispatches.length, 1);
  assert.equal(postHandoff.dispatches[0].alias, "worker-1");
  const workerDispatch = delivered[delivered.length - 1];
  assert.equal(workerDispatch.targetId, worker.sessionId);
  assert.ok(workerDispatch.text.includes(`room://${room.id}/msg/${postHandoff.message.seq}`));
  assert.ok(workerDispatch.text.includes("[WORKFLOW PRESET: /handoff]"));

  // 4. Worker recalls room context on-demand via agent_notify(action="room_read", anchor=...)
  const readRes = await registry.callTool(
    {
      params: {
        name: "agent_notify",
        arguments: {
          action: "room_read",
          anchor: postHandoff.message.anchorUri,
        },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(readRes.isError, true, "MCP room_read must stay disabled in preview");
  assert.match(String(readRes.content?.[0]?.text || ""), /disabled/i);
  const directReadRes = roomService.readRoomContext({ anchor: postHandoff.message.anchorUri });
  assert.equal(directReadRes.anchor, postHandoff.message.anchorUri);
  assert.equal(directReadRes.roster.length, 3);
  assert.equal(directReadRes.roster.filter((m) => m.kind === "human").length, 1);
  assert.equal(directReadRes.roster.filter((m) => m.kind !== "human").length, 2);
  assert.ok(directReadRes.messages.some((m) => m.seq === postHandoff.message.seq));

  // 5. Worker completes task -> event bus writes result to ledger & auto reverse-wakes Master!
  const workerTaskId = postHandoff.dispatches[0].taskId;
  const countBeforeDone = delivered.length;
  await hub.getOrUpdateResult({
    task_id: workerTaskId,
    action: "complete",
    result_text: "Parser patched and verified with unit tests.",
  });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(delivered.length, countBeforeDone + 1, "Master should be automatically reverse-woken on worker completion");
  const masterReview = delivered[delivered.length - 1];
  assert.equal(masterReview.targetId, master.sessionId);
  assert.ok(masterReview.text.includes("[WORKER RESULT · @worker-1 (completed)]"));
  assert.ok(masterReview.text.includes("Parser patched and verified"));
});

test("Soft-threshold semantic arbitration (10-step checkpoint), oscillation bypass escalation, and 50-step physical hard cap", async (t) => {
  // Unit verification of verdict parser & budget evaluator
  assert.deepEqual(parseArbitrationVerdict("CONTINUE +7: keep going"), {
    verdict: "CONTINUE",
    delta: 7,
    reason: "keep going",
  });
  assert.equal(parseArbitrationVerdict("FINALIZE: done").verdict, "FINALIZE");
  assert.equal(parseArbitrationVerdict("TRIP_BREAKER: loop").verdict, "TRIP_BREAKER");

  const hardEval = evaluateChainBudget({
    chain: { stepCount: 49, softLimit: 49, hardLimit: 50, dispatchHashes: [] },
    nextEntry: { hash: "abcd1234", senderAlias: "master", targetAlias: "w1" },
  });
  assert.equal(hardEval.decision, "hard_cap_trip");

  const oscHash = computeDispatchHash({ fromAlias: "master", toAlias: "w1", prompt: "retry build" });
  const oscEval = evaluateChainBudget({
    chain: {
      stepCount: 3,
      softLimit: 10,
      hardLimit: 50,
      dispatchHashes: [{ hash: oscHash, senderAlias: "master", targetAlias: "w1", step: 3 }],
    },
    nextEntry: { hash: oscHash, senderAlias: "master", targetAlias: "w1" },
  });
  assert.equal(oscEval.decision, "oscillation_bypass");

  // Full RoomService live arbitration & oscillation bypass integration
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-arb-"));
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const calls = [];
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-arb-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      [
        "codex",
        createMockAgentProvider("codex", (p) => {
          calls.push({ targetId: p.targetId || p.sessionId, text: p.message || p.prompt });
        }),
      ],
    ]),
  });
  const roomService = createRoomService({ config, agentHub: hub, enableScheduleTimer: false });
  t.after(async () => {
    roomService.close();
    await hub.close();
  });

  const { room } = roomService.createRoom({ title: "Arbiter Room", chainSoftLimit: 10, chainHardLimit: 50, cwd: repoDir });
  const master = roomService.bindExistingSessionMember(room.id, {
    alias: "master",
    engine: "codex",
    sessionId: "aaaaaaaa-1111-4111-8111-111111111111",
    role: "master",
  });
  const worker = roomService.bindExistingSessionMember(room.id, {
    alias: "worker",
    engine: "codex",
    sessionId: "bbbbbbbb-2222-4222-8222-222222222222",
    role: "worker",
  });
  const arbiter = roomService.bindExistingSessionMember(room.id, {
    alias: "judge",
    engine: "codex",
    sessionId: "cccccccc-3333-4333-8333-333333333333",
    role: "arbiter",
  });

  // 1. Trigger 10-step soft threshold semantic arbitration
  const humanRes = await roomService.postHumanMessage(room.id, { content: "Start long pipeline" });
  await hub.getOrUpdateResult({ task_id: humanRes.dispatches[0].taskId, action: "complete", result_text: "Pipeline started." });
  roomService.repo.updateChain(humanRes.chainId, { stepCount: 9 });
  await roomService.postAgentMessage(room.id, {
    memberId: master.id,
    content: "@worker Step 10 unique task payload",
    chainId: humanRes.chainId,
  });
  let chain = roomService.repo.getChain(humanRes.chainId);
  assert.equal(chain.status, "arbitrating");
  assert.equal(chain.stepCount, 10);
  const arbCall = calls[calls.length - 1];
  assert.equal(arbCall.targetId, master.sessionId);
  assert.ok(arbCall.text.includes("SOFT THRESHOLD CHECKPOINT"));

  // Master approves CONTINUE +5 -> softLimit bumps 10 -> 15
  await roomService.postAgentMessage(room.id, {
    memberId: master.id,
    content: "CONTINUE +5: good progress, proceed.",
    chainId: humanRes.chainId,
    isArbitration: true,
  });
  chain = roomService.repo.getChain(humanRes.chainId);
  assert.equal(chain.status, "active");
  assert.equal(chain.softLimit, 15);
  assert.equal(chain.lastVerdict, "CONTINUE +5");

  // 2. Master repeats identical dispatch -> oscillation detected -> bypass independent arbiter @judge woken!
  await roomService.postAgentMessage(room.id, {
    memberId: master.id,
    content: "@worker Identical stuck command",
    chainId: humanRes.chainId,
  });
  await roomService.postAgentMessage(room.id, {
    memberId: master.id,
    content: "@worker Identical stuck command",
    chainId: humanRes.chainId,
  });
  chain = roomService.repo.getChain(humanRes.chainId);
  assert.equal(chain.status, "arbitrating");
  const bypassCall = calls[calls.length - 1];
  assert.equal(bypassCall.targetId, arbiter.sessionId);
  assert.ok(bypassCall.text.includes("BYPASS INDEPENDENT ARBITER"));

  // Bypass arbiter trips circuit breaker -> chain halts cleanly
  await roomService.postAgentMessage(room.id, {
    memberId: arbiter.id,
    content: "TRIP_BREAKER: Master is stuck in repeated dispatch loop.",
    chainId: humanRes.chainId,
    isArbitration: true,
    isBypassArbiter: true,
  });
  chain = roomService.repo.getChain(humanRes.chainId);
  assert.equal(chain.status, "tripped");
  assert.equal(chain.lastVerdict, "TRIP_BREAKER");

  // 3. Physical hard cap 50 unconditionally trips even when soft threshold is raised
  const humanRes2 = await roomService.postHumanMessage(room.id, { content: "Hard cap chain" });
  roomService.repo.updateChain(humanRes2.chainId, { stepCount: 49, softLimit: 50, hardLimit: 50 });
  await roomService.postAgentMessage(room.id, {
    memberId: master.id,
    content: "@worker Final 50th unique step",
    chainId: humanRes2.chainId,
  });
  const hardChain = roomService.repo.getChain(humanRes2.chainId);
  assert.equal(hardChain.status, "tripped");
  assert.equal(hardChain.lastVerdict, "TRIP_BREAKER");
  assert.ok(worker.id);
});

test("All 5 local zero-token declarative trigger sources and Room Kill-Switch", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-trig-"));
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const dispatches = [];
  const outboundCalls = [];
  let probeReturn = { exitCode: 1, stdout: "", stderr: "" };

  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-trig-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      [
        "codex",
        createMockAgentProvider("codex", (p) => {
          dispatches.push({ targetId: p.targetId || p.sessionId, text: p.message || p.prompt });
        }),
      ],
    ]),
  });

  const roomService = createRoomService({
    config,
    agentHub: hub,
    enableScheduleTimer: false,
    execProbeFn: async () => probeReturn,
    fetchFn: async (url, init) => {
      outboundCalls.push({ url, headers: init?.headers || {}, body: JSON.parse(String(init?.body || "{}")) });
      return { ok: true, status: 200 };
    },
  });
  t.after(async () => {
    roomService.close();
    await hub.close();
  });

  const { room } = roomService.createRoom({ title: "Automation Room", cwd: repoDir });
  roomService.bindExistingSessionMember(room.id, {
    alias: "master",
    engine: "codex",
    sessionId: "11111111-aaaa-4111-8111-111111111111",
    role: "master",
  });
  const ops = roomService.bindExistingSessionMember(room.id, {
    alias: "ops",
    engine: "codex",
    sessionId: "22222222-bbbb-4222-8222-222222222222",
    role: "worker",
  });

  // Trigger 2: keyword / regex / slash
  roomService.createTrigger(room.id, {
    name: "Deploy Slash",
    triggerType: "keyword_regex_slash",
    config: { slash: "/deploy", regex: "INC-\\d+" },
    action: { targetAlias: "ops" },
  });

  // Trigger 4: schedule + local command pre-probe (zero token when unmatched)
  const probeTrg = roomService.createTrigger(room.id, {
    name: "Git Dirty Probe",
    triggerType: "schedule_probe",
    config: { intervalSeconds: 60, probeCommand: "git status -s", expectExitCode: 0, nonEmptyOutput: true },
    action: { targetAlias: "ops" },
  });

  // Trigger 5a: inbound webhook
  const inHook = roomService.createTrigger(room.id, {
    name: "CI Failure Hook",
    triggerType: "webhook",
    config: { direction: "inbound", secret: "hook-secret-42" },
    action: { targetAlias: "ops" },
  });

  // Trigger 5b: outbound webhook
  roomService.createTrigger(room.id, {
    name: "Audit Outbound",
    triggerType: "webhook",
    config: { direction: "outbound", url: "https://hooks.example.test/room", secret: "sig-key", events: ["on_human_message"] },
    action: {},
  });

  // Verify keyword/slash wakes @ops directly + fires outbound webhook
  const slashRes = await roomService.postHumanMessage(room.id, { content: "/deploy production build" });
  assert.equal(dispatches[dispatches.length - 1].targetId, ops.sessionId);
  await hub.getOrUpdateResult({ task_id: slashRes.dispatches[0].taskId, action: "complete", result_text: "Deployed." });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(outboundCalls.length, 1);
  assert.ok(outboundCalls[0].headers["x-localmcp-signature-256"]?.startsWith("sha256="));

  // Verify schedule probe: unmatched -> 0 tokens (0 new dispatches)
  const beforeProbe = dispatches.length;
  const skipRes = await roomService.runScheduleProbeTrigger(room.id, probeTrg.id);
  assert.equal(skipRes.skipped, true);
  assert.equal(skipRes.woken, false);
  assert.equal(dispatches.length, beforeProbe);

  // Verify schedule probe: matched -> wakes @ops
  probeReturn = { exitCode: 0, stdout: "M src/server.js\n", stderr: "" };
  const fireRes = await roomService.runScheduleProbeTrigger(room.id, probeTrg.id);
  assert.equal(fireRes.skipped, false);
  assert.equal(fireRes.woken, true);
  assert.equal(dispatches.length, beforeProbe + 1);
  assert.equal(dispatches[dispatches.length - 1].targetId, ops.sessionId);
  await hub.getOrUpdateResult({ task_id: fireRes.dispatch.taskId, action: "complete", result_text: "Checked dirty files." });

  // Verify inbound webhook token guard + wake
  const badHook = await roomService.handleInboundWebhook(room.id, inHook.id, {
    token: "wrong-token",
    body: { summary: "CI red" },
  });
  assert.equal(badHook.ok, false);
  assert.equal(badHook.status, 401);

  const okHook = await roomService.handleInboundWebhook(room.id, inHook.id, {
    token: "hook-secret-42",
    body: { summary: "Build #88 failed" },
  });
  assert.equal(okHook.ok, true);
  assert.ok(dispatches[dispatches.length - 1].text.includes("Build #88 failed"));

  // Verify Room Kill-Switch cancels active tasks & marks chain killed
  const killRes = await roomService.killRoom(room.id, { reason: "Emergency test stop" });
  assert.equal(killRes.ok, true);
  assert.ok(killRes.cancelledTasks.length >= 1);
  assert.equal(roomService.getRoomDetail(room.id).room.status, "killed");
});

test("deleteRoom stops active tasks, cascades SQLite rows cleanly, emits room_deleted, and member model/setMaster updates work", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "localmcp-gmesh-delete-"));
  const repoDir = path.join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const db = openUiDb(path.join(dir, "rooms.sqlite"));
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-del-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      ["codex", createMockAgentProvider("codex")],
      ["claude", createMockAgentProvider("claude")],
    ]),
  });
  const events = [];
  const roomService = createRoomService({
    db,
    config,
    agentHub: hub,
    enableScheduleTimer: false,
    onEvent: (ev) => events.push(ev),
  });
  t.after(() => {
    roomService.close();
    db.close?.();
    rmSync(dir, { recursive: true, force: true });
  });

  const created = roomService.createRoom({
    title: "Temp Squad",
    members: [
      { alias: "lead", engine: "codex", sessionId: "s-lead", role: "master" },
      { alias: "helper", engine: "claude", sessionId: "s-helper", role: "worker" },
    ],
  });
  const roomId = created.room.id;
  const helper = created.members.find((m) => m.alias === "helper");
  assert.ok(helper);

  // Rename room via updateRoom
  const renamed = roomService.updateRoom(roomId, { title: "Renamed Squad" });
  assert.equal(renamed.room.title, "Renamed Squad");

  // Update member model & promote to master via setMaster
  const updatedMember = roomService.updateMember(roomId, helper.id, {
    model: "claude-sonnet-4",
    setMaster: true,
  });
  assert.equal(updatedMember.model, "claude-sonnet-4");
  assert.equal(updatedMember.role, "master");
  assert.equal(roomService.getRoomDetail(roomId).room.masterMemberId, helper.id);

  // Trigger a message so messages & chains exist before deletion
  await roomService.postHumanMessage(roomId, { content: "Start check before delete" });
  assert.ok(roomService.getRoomDetail(roomId).messages.length >= 1);

  const deleted = await roomService.deleteRoom(roomId);
  assert.equal(deleted, true);
  assert.equal(roomService.getRoomDetail(roomId), null);
  assert.equal(roomService.listRooms().some((r) => r.id === roomId), false);
  assert.equal(roomService.listTriggers(roomId).length, 0);
  assert.ok(events.some((ev) => ev.type === "room_deleted" && ev.roomId === roomId));

  // Deleting again returns false cleanly
  assert.equal(await roomService.deleteRoom(roomId), false);
});

test("Tool descriptors stay strictly < 15800 bytes across win32/darwin/linux and localmcp-mesh injects room roster", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const registry = createToolRegistry({
      config: {
        state: {
          platform,
          allowAgents: true,
          permissions: {
            ALLOW_READ: true,
            ALLOW_WRITES: true,
            ALLOW_SHELL: true,
            ALLOW_GUI: true,
            ALLOW_SCREENSHOT: true,
            ALLOW_OPEN: true,
            ALLOW_AGENTS: true,
            ALLOW_APPLESCRIPT: true,
          },
          allowedRoots: [],
        },
      },
      agentHub: {},
    });
    const tools = registry.descriptorsFor({ kind: "secret-key" });
    const bytes = Buffer.byteLength(JSON.stringify(tools), "utf8");
    assert.ok(bytes < 15800, `${platform} descriptorsFor=${bytes}B must remain strictly < 15800B`);
  }

  const meshFiles = buildMeshSkillFiles("zh", {
    skillDir: "/tmp/localmcp-mesh",
    runtimeSummary: {
      version: "0.2.10",
      localPort: 20549,
      platform: "win32",
      rooms: [
        {
          id: "room_demo01",
          title: "Release Squad",
          masterAlias: "lead",
          members: [
            { alias: "lead", engine: "codex" },
            { alias: "qa", engine: "claude" },
          ],
        },
      ],
    },
  });
  assert.ok(meshFiles["SKILL.md"].includes("Release Squad"));
  assert.ok(meshFiles["SKILL.md"].includes("room_demo01"));
  assert.ok(meshFiles["mesh.mjs"].includes('case "room":'));
  assert.ok(meshFiles["mesh.mjs"].includes('case "ask":'));
});

test("Policy-Acked Full Capability (restrictedSandbox=false default) and async durable ask_user auto-wakeup", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-policy-ask-"));
  const dbPath = path.join(tmpRoot, "ui-cache.sqlite");
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  const pushes = [];
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    homeDir: tmpRoot,
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    audit: async () => {},
    providers: new Map([
      [
        "codex",
        createMockAgentProvider("codex", (p) => {
          pushes.push({ engine: "codex", message: p.message || p.prompt || "" });
          return { summary: "Resumed execution with user answer.", completeImmediately: true };
        }),
      ],
      [
        "claude",
        createMockAgentProvider("claude", (p) => {
          pushes.push({ engine: "claude", message: p.message || p.prompt || "" });
          return { summary: "Worker resumed.", completeImmediately: true };
        }),
      ],
    ]),
  });
  const uiDb = openUiDb(dbPath);
  const service = createRoomService({
    uiDb,
    agentHub: hub,
    config: { state: { allowWrites: true, allowShell: true, allowAgents: true, allowedRoots: [repoDir] } },
    enableScheduleTimer: false,
  });
  hub.setRoomService(service);
  let uiDb2 = null;
  let service2 = null;
  t.after(async () => {
    service2?.close();
    uiDb2?.close();
    service.close();
    uiDb.close();
    await hub.close();
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  });

  // 1. Policy-Acked Full Capability vs opt-in restrictedSandbox
  const tplFull = service.upsertTemplate({
    name: "Full Builder",
    engine: "codex",
    policyMd: "Read POLICY.md and confirm POLICY_ACK before editing.",
    policyAckToken: "ack-full-7788",
  });
  assert.equal(tplFull.restrictedSandbox, false, "Default template must NOT force restrictedSandbox");

  const tplRestricted = service.upsertTemplate({
    name: "Guest ReadOnly",
    engine: "claude",
    policyMd: "Read-only observer",
    policyAckToken: "ack-ro-9900",
    restrictedSandbox: true,
  });
  assert.equal(tplRestricted.restrictedSandbox, true);

  const created = service.createRoom({ title: "Policy & Ask Room" });
  const mFull = await service.addMemberFromTemplate(created.room.id, {
    templateId: tplFull.id,
    alias: "builder",
    role: "master",
  });
  const mRo = await service.addMemberFromTemplate(created.room.id, {
    templateId: tplRestricted.id,
    alias: "guest",
    role: "worker",
  });

  // Before POLICY_ACK -> readonly until confirmed
  const beforeAck = service.evaluateMemberCapabilityPolicy(mFull);
  assert.equal(beforeAck.capabilityTier, "readonly");
  assert.equal(beforeAck.reason, "policy_ack_required");

  // Wrong token rejected
  assert.throws(() => service.ackMemberPolicy(created.room.id, mFull.id, { policyAckToken: "wrong-token" }), /Invalid POLICY_ACK/);

  // Valid POLICY_ACK -> full enabled local capabilities unlocked!
  const afterAck = service.ackMemberPolicy(created.room.id, mFull.id, { policyAckToken: "ack-full-7788" });
  assert.equal(afterAck.policy.capabilityTier, "full");
  assert.ok(afterAck.policy.grantedCapabilities.includes("write"));
  assert.ok(afterAck.policy.grantedCapabilities.includes("shell"));
  assert.ok(afterAck.policy.grantedCapabilities.includes("agents"));

  // Explicit opt-in restrictedSandbox stays readonly even after ack
  const roEval = service.ackMemberPolicy(created.room.id, mRo.id, { policyAckToken: "ack-ro-9900" });
  assert.equal(roEval.policy.capabilityTier, "readonly");
  assert.equal(roEval.policy.reason, "restricted_sandbox_opt_in");

  // 2. Async durable ask_user via MCP agent_notify returns immediately (non-blocking) and persists in SQLite
  const config = createRuntimeConfig({
    cwd: tmpRoot,
    env: { SECRET_KEY: "ask-user-secret", ALLOW_AGENTS: "1", ALLOW_WRITES: "1", ALLOW_SHELL: "1" },
  });
  const auth = createAuthService({ config });
  const tools = createAgentTools({ config, auth, agentHub: hub });
  const notifyTool = tools.find((x) => x.name === "agent_notify");
  assert.ok(notifyTool, "agent_notify tool must exist");

  const t0 = Date.now();
  const askRes = await notifyTool.handler(
    {
      action: "ask_user",
      room_id: created.room.id,
      from_agent: "builder",
      reply_to: "codex:sid-builder-1",
      title: "Approve production migration?",
      message: "Schema adds pending_questions table safely.",
      options: ["Approve now", "Preview only", "Cancel"],
      multi_select: false,
    },
    { authContext: { kind: "secret-key", caller: { id: "builder" } } }
  );
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 2000, `ask_user must return immediately without blocking, took ${elapsedMs}ms`);
  assert.equal(askRes.structuredContent.ok, true);
  assert.equal(askRes.structuredContent.status, "queued_async");
  const qid = askRes.structuredContent.questionId;
  assert.ok(qid.startsWith("ask_"));
  assert.equal(service.countPendingQuestions(), 1);

  // Simulate delayed answer by user (e.g. hours later) -> marks answered and auto-wakes asking agent with [USER_ANSWER]
  const pushesBefore = pushes.length;
  const ansRes = await service.answerPendingQuestion(qid, {
    selectedOptions: ["Preview only"],
    freeText: "Push to preview first",
    answeredBy: "Tong",
  });
  assert.equal(ansRes.ok, true);
  assert.equal(ansRes.question.status, "answered");
  assert.deepEqual(ansRes.question.selectedOptions, ["Preview only"]);
  assert.equal(ansRes.question.answerText, "Push to preview first");
  assert.equal(ansRes.wakeup.dispatched, true);
  assert.equal(service.countPendingQuestions(), 0);

  const wakePush = pushes.slice(pushesBefore).find((p) => String(p.message || "").includes("[USER_ANSWER]"));
  assert.ok(wakePush, "Answering ask_user must auto-wake the asking agent session with [USER_ANSWER]");
  assert.ok(wakePush.message.includes("Preview only"));
  assert.ok(wakePush.message.includes("Push to preview first"));

  // 3. Global POLICY.md persists across SQLite reopen
  const savedPol = service.saveGlobalPolicy({
    policyMd: "# Custom Team Policy\nAlways verify before deploy.",
    defaultRestrictedSandbox: false,
  });
  assert.ok(savedPol.policyAckToken.startsWith("policy-ack-"));

  uiDb2 = openUiDb(dbPath);
  service2 = createRoomService({ uiDb: uiDb2, enableScheduleTimer: false });
  const reloadedQ = service2.listPendingQuestions({ limit: 10 }).find((q) => q.id === qid);
  assert.ok(reloadedQ && reloadedQ.status === "answered");
  assert.ok(service2.getGlobalPolicy().policyMd.includes("Custom Team Policy"));
});

test("handoff claims survive restart and refuse a second dispatch when outcome is unknown", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "lmcp-handoff-claim-"));
  const dbPath = path.join(root, "ui.sqlite");
  let db = openUiDb(dbPath);
  t.after(() => { db?.close(); rmSync(root, { recursive: true, force: true }); });
  assert.equal(db.chains.claimHandoff("antigravity:source", "request-1", "fingerprint-1").claimed, true);
  assert.equal(db.chains.claimHandoff("antigravity:source", "request-2", "fingerprint-2").claimed, false);
  db.close();
  db = openUiDb(dbPath);
  const recovered = db.chains.getHandoffRequest("antigravity:source");
  assert.equal(recovered.state, "dispatching");
  assert.equal(recovered.requestId, "request-1");
  assert.equal(db.chains.claimHandoff("antigravity:source", "request-1", "fingerprint-1").claimed, false);
  db.chains.completeHandoff("antigravity:source", "request-1", { ok: true, nextSessionKey: "codex:next" });
  assert.equal(db.chains.getHandoffRequest("antigravity:source").result.nextSessionKey, "codex:next");
});

test("handoff list folds idle segments but keeps running segments visible", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "lmcp-chain-list-"));
  const db = openUiDb(path.join(root, "ui.sqlite"));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const base = { cwd: root, title: "Conversation", updatedAt: new Date().toISOString(), mtimeMs: Date.now() };
  const old = { ...base, id: "antigravity:old", engine: "antigravity", sessionId: "old", status: "ready" };
  const next = { ...base, id: "codex:new", engine: "codex", sessionId: "new", status: "running" };
  db.upsertSessions([old]);
  db.chains.appendLink({ prevSessionKey: old.id, prevSessionId: "old", prevEngine: old.engine, nextSessionKey: next.id, nextSessionId: "new", nextEngine: next.engine });
  assert.deepEqual(db.querySessions([], {}).sessions.map((s) => s.id), [old.id], "missing target must not hide the source");
  db.upsertSessions([next]);
  assert.deepEqual(db.querySessions([], {}).sessions.map((s) => s.id), [next.id]);
  assert.deepEqual(new Set(db.querySessions([], { q: "Conversation" }).sessions.map((s) => s.id)), new Set([old.id, next.id]), "search retains segment history");
  db.upsertSessions([{ ...old, status: "running" }]);
  assert.deepEqual(new Set(db.querySessions([], {}).sessions.map((s) => s.id)), new Set([old.id, next.id]));
});

test("Cross-Engine In-Thread Handoff: ACP paired snapshot, Hook-first vs 1-line shortcut, @handoff recall, SQLite session_chains & tail routing", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-handoff-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "aaaa1111-2222-4333-8444-bbbbbbbbbbbb";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, "AGENTS.md"), "# Workspace Rules\nAlways keep tests green.\n", "utf8");
  writeFileSync(path.join(repo, "app.txt"), "v1\n", "utf8");
  spawnSync("git", ["init"], { cwd: repo, windowsHide: true });
  spawnSync("git", ["config", "user.email", "test@localmcp.net"], { cwd: repo, windowsHide: true });
  spawnSync("git", ["config", "user.name", "LocalMCP Test"], { cwd: repo, windowsHide: true });
  spawnSync("git", ["add", "."], { cwd: repo, windowsHide: true });
  spawnSync("git", ["commit", "-m", "init"], { cwd: repo, windowsHide: true });
  writeFileSync(path.join(repo, "app.txt"), "v2-dirty\n", "utf8");

  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Refactor auth handler cleanly" }),
      JSON.stringify({
        type: "TOOL_CALL",
        status: "DONE",
        toolName: "read_file",
        output: "VERY_LONG_RAW_TOOL_DUMP_SHOULD_NOT_BE_IN_PAIRED_MESSAGES",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Auth handler refactored and verified.",
      }),
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Now add rate-limit retry" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "HTTP 429 quota exhausted on current provider.",
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  const dispatched = [];
  const dbPath = path.join(tmpRoot, "ui.sqlite");
  const handoffDir = path.join(home, ".local-mcp", "handoffs");
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: "handoff-test-secret",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
    },
  });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([
      ["antigravity", createMockAgentProvider("antigravity", (p) => { dispatched.push({ engine: "antigravity", ...p }); return { completeImmediately: true, summary: "ag ok" }; })],
      ["codex", createMockAgentProvider("codex", (p) => { dispatched.push({ engine: "codex", ...p }); return { completeImmediately: true, summary: "Codex continued successfully." }; })],
    ]),
  });

  const ctl = createSessionController({
    config,
    agentHub: hub,
    homeDir: home,
    dbPath,
    handoffDir,
    sessionIndexCacheMs: 0,
  });

  let reopenDb = null;
  t.after(async () => {
    reopenDb?.close();
    ctl.close();
    await hub.close();
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  });

  // 1. Handoff from Antigravity -> Codex (foreground native shortcut mode)
  const fromKey = `antigravity:${agSid}`;
  const agProvider = hub.providers.get("antigravity");
  let liveStatus = null;
  let liveDetail = { sessionId: agSid, runStatus: "IDLE", idle: true, activeBackgroundTasks: [], pendingSubagentIds: [] };
  agProvider.getAllLiveStatuses = async () => liveStatus;
  agProvider.getLiveInteraction = async () => liveDetail;
  const handoffArgs = {
    fromSessionId: fromKey,
    targetEngine: "codex",
    targetModel: "gpt-5.4",
    prompt: "Finish rate-limit retry in auth.js",
    requestId: "handoff-test-1",
  };
  await assert.rejects(ctl.handoffSession(handoffArgs), /状态未知/);
  agProvider.getAllLiveStatuses = async () => { throw new Error("offline"); };
  await assert.rejects(ctl.handoffSession(handoffArgs), /无法确认源会话状态/);
  agProvider.getAllLiveStatuses = async () => liveStatus;
  liveStatus = { bySessionId: new Map([[agSid, { running: true, idle: false }]]) };
  await assert.rejects(ctl.handoffSession(handoffArgs), /仍在执行/);
  liveStatus = { bySessionId: new Map([[agSid, { waiting: true, idle: true }]]) };
  await assert.rejects(ctl.handoffSession(handoffArgs), /等待处理/);
  liveStatus = { bySessionId: new Map([[agSid, { idle: true, running: false, waiting: false }]]) };
  liveDetail = { sessionId: agSid, runStatus: "IDLE", idle: true };
  await assert.rejects(ctl.handoffSession(handoffArgs), /状态未知/);
  liveDetail = { sessionId: "other", runStatus: "IDLE", idle: true, activeBackgroundTasks: [], pendingSubagentIds: [] };
  await assert.rejects(ctl.handoffSession(handoffArgs), /状态未知/);
  liveDetail = { sessionId: agSid, runStatus: "IDLE", idle: true, activeBackgroundTasks: [{ taskId: "background" }], pendingSubagentIds: [] };
  await assert.rejects(ctl.handoffSession(handoffArgs), /仍在执行/);
  liveDetail = { sessionId: agSid, runStatus: "IDLE", idle: true, activeBackgroundTasks: [], pendingSubagentIds: ["subagent"] };
  await assert.rejects(ctl.handoffSession(handoffArgs), /仍在执行/);
  liveDetail = { sessionId: agSid, runStatus: "IDLE", idle: true, activeBackgroundTasks: [], pendingSubagentIds: [] };
  const listTasks = hub.store.listTasks.bind(hub.store);
  hub.store.listTasks = (opts) => [...listTasks(opts), { targetAgent: fromKey, status: "working" }];
  await assert.rejects(ctl.handoffSession(handoffArgs), /仍在执行/);
  hub.store.listTasks = listTasks;
  const res = await ctl.handoffSession({
    ...handoffArgs,
  });
  assert.equal(res.ok, true);
  const countAfterHandoff = dispatched.length;
  const replay = await ctl.handoffSession(handoffArgs);
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.nextSessionKey, res.nextSessionKey);
  assert.equal(dispatched.length, countAfterHandoff);
  await assert.rejects(ctl.handoffSession({ ...handoffArgs, requestId: "another-request" }), /已有交接记录/);
  await assert.rejects(ctl.handoffSession({
    fromSessionId: res.nextSessionKey,
    targetEngine: "antigravity",
    prompt: "Continue",
    requestId: "unverifiable-source",
  }), /无法确认当前引擎会话已空闲/);
  assert.equal(res.handoff.deliveryMode, "shortcut");
  assert.ok(res.handoff.shortId.length >= 6);
  assert.equal(
    res.dispatchedPrompt,
    `↪ @handoff/${res.handoff.shortId}\nFinish rate-limit retry in auth.js`,
    "Foreground software must receive strictly 1-line @handoff/<shortId> + user prompt with ZERO history wall"
  );

  // Verify dispatched prompt recorded on codex provider has zero history text wall
  const codexCall = dispatched.find((d) => d.engine === "codex" && d.mode === "dispatch");
  assert.ok(codexCall);
  assert.equal(codexCall.prompt, `↪ @handoff/${res.handoff.shortId}\nFinish rate-limit retry in auth.js`);
  assert.ok(!codexCall.prompt.includes("Refactor auth handler cleanly"), "Must not dump historical turns into foreground prompt");

  // 2. Verify ~/.local-mcp/handoffs/<handoffId>.{json,md} ACP paired snapshot
  const snap = readHandoffSnapshot(`@handoff/${res.handoff.shortId}`, { handoffDir });
  assert.ok(snap && snap.handoffId === res.handoff.handoffId);
  assert.ok(snap.messages.length >= 4);
  assert.ok(snap.messages.every((m) => m.role === "user" || m.role === "assistant"));
  assert.ok(
    !JSON.stringify(snap.messages).includes("VERY_LONG_RAW_TOOL_DUMP_SHOULD_NOT_BE_IN_PAIRED_MESSAGES"),
    "Raw verbose tool dumps must be stripped from paired ACP snapshot"
  );
  assert.ok(String(snap.workspace.agentsMdPath || "").endsWith("AGENTS.md"));
  assert.ok(String(snap.workspace.git?.head || "").length >= 6);
  assert.ok(String(snap.workspace.git?.diffStat || "").includes("app.txt"));

  // 3. Verify millisecond recall via MCP agent_notify(action="room_read", anchor="@handoff/<shortId>") with 0 added schema bytes
  const auth = createAuthService({ config });
  const tools = createAgentTools({ config, auth, agentHub: hub });
  const notifyTool = tools.find((x) => x.name === "agent_notify");
  const recall = await notifyTool.handler(
    { action: "room_read", anchor: `@handoff/${res.handoff.shortId}` },
    { authContext: { kind: "secret-key", caller: { id: "codex" } } }
  );
  assert.equal(recall.structuredContent.ok, true);
  assert.equal(recall.structuredContent.kind, "handoff_snapshot");
  assert.equal(recall.structuredContent.handoff.shortId, res.handoff.shortId);
  assert.ok(recall.structuredContent.handoff.messages.length >= 4);

  // 4. Verify merged timeline contains prior turns + handoff_divider + next engine turn (with @handoff prefix stripped)
  const merged = ctl.getSessionDetail(fromKey, { limit: 100 });
  assert.ok(merged?.session?.chain?.links?.length === 1);
  const divider = (merged.session.timeline || []).find((it) => it.kind === "handoff_divider");
  assert.ok(divider, "Merged timeline must contain handoff_divider");
  assert.equal(divider.toEngine, "codex");
  assert.equal(divider.toModel, "gpt-5.4");
  const nextUserTurns = (merged.session.timeline || []).filter((it) => it.kind === "user");
  assert.ok(
    !nextUserTurns.some((u) => String(u.text || "").startsWith("↪ @handoff/")),
    "Merged timeline must auto-strip leading ↪ @handoff/<shortId> shortcut prefix"
  );

  // 5. Verify sendToSession on old sessionKey automatically routes to chain tail (codex)
  const beforePushLen = dispatched.length;
  const followRes = await ctl.sendToSession({ id: fromKey, prompt: "Now run unit tests" });
  assert.equal(followRes.ok, true);
  assert.equal(followRes.chainRoutedFrom, fromKey);
  assert.equal(followRes.engine, "codex");
  assert.ok(dispatched.slice(beforePushLen).some((d) => d.engine === "codex"));

  // 6. Verify Hook-first ACP delivery mode produces pure prompt + structured resource contextBlocks
  assert.equal(supportsProtocolContextHook("claude", { engine: "claude", transport: "acp" }), true);
  const acpBlocks = buildAcpHandoffPromptBlocks(snap, "Pure user request only");
  assert.equal(acpBlocks.length, 2);
  assert.equal(acpBlocks[0].type, "resource");
  assert.ok(acpBlocks[0].resource.uri.startsWith("localmcp://handoff/"));
  assert.equal(acpBlocks[1].type, "text");
  assert.equal(acpBlocks[1].text, "Pure user request only");

  // 7. Verify SQLite WAL session_chains persists across DB reopen
  reopenDb = openUiDb(dbPath);
  const chainRow = reopenDb.chains.getChainForSession(fromKey);
  assert.ok(chainRow && chainRow.tailSessionKey === res.nextSessionKey);
  assert.equal(reopenDb.chains.getHandoffRequest(fromKey).state, "completed");
  const pendingArgs = { fromSessionId: "antigravity:pending", targetEngine: "codex", prompt: "Continue", requestId: "request-pending" };
  const pendingFingerprint = createHash("sha256").update(JSON.stringify(["codex", "", "", "", "Continue"])).digest("hex");
  reopenDb.chains.claimHandoff(pendingArgs.fromSessionId, pendingArgs.requestId, pendingFingerprint);
  const restarted = createSessionController({ config, agentHub: hub, homeDir: home, dbPath, enableBackgroundSync: false });
  try {
    const restored = await restarted.handoffSession(handoffArgs);
    assert.equal(restored.deduplicated, true);
    assert.equal(restored.nextSessionKey, res.nextSessionKey);
    assert.equal(dispatched.length, countAfterHandoff + 1);
    await assert.rejects(restarted.handoffSession(pendingArgs), /结果尚未确认/);
    assert.equal(dispatched.length, countAfterHandoff + 1);
  } finally {
    restarted.close();
  }
});

test("Group Mesh Playwright 7-viewport real browser layout, zero overflow, >=13px font, <=3px radius, and tri-column interaction", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-e2e-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "dddd1111-2222-4333-8444-eeeeeeeeeeee";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const roomCwd = path.join(repo, "room-workspace");
  mkdirSync(roomCwd, { recursive: true });
  const roomPreviewPath = path.join(roomCwd, "room-preview-test.md");
  writeFileSync(roomPreviewPath, "ROOM_PREVIEW_84_CONTENT\n", "utf8");
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Inspect group mesh drilldown" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Native single-chat tool stream ready. HTTP 429 quota exhausted on current provider.",
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  const secret = "gm-e2e-secret-998877";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "GroupMeshHost",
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
        createMockAgentProvider("antigravity", () => ({
          completeImmediately: true,
          summary: "Master acknowledged and reviewed.",
        })),
      ],
      [
        "codex",
        createMockAgentProvider("codex", () => ({
          completeImmediately: true,
          summary: "Codex took over cleanly with full context.",
        })),
      ],
    ]),
  });

  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(tmpRoot, "ui.sqlite"),
    enableRoomScheduleTimer: false,
  });

  const agProvider = hub.providers.get("antigravity");
  agProvider.getAllLiveStatuses = async () => ({ bySessionId: new Map([[agSid, { idle: true }]]) });
  agProvider.getLiveInteraction = async (sessionId) => ({ sessionId, runStatus: "IDLE", idle: true, activeBackgroundTasks: [], pendingSubagentIds: [] });

  // Pre-seed a room with Master + Worker bound to real Antigravity session + 1 sample Bot message for drilldown test
  const seeded = router.roomService.createRoom({ title: "Mesh Squad", cwd: roomCwd });
  const m1 = router.roomService.bindExistingSessionMember(seeded.room.id, {
    alias: "lead",
    engine: "antigravity",
    sessionId: agSid,
    role: "master",
  });
  router.roomService.bindExistingSessionMember(seeded.room.id, {
    alias: "coder",
    engine: "antigravity",
    sessionId: agSid,
    role: "worker",
  });
  await router.roomService.postAgentMessage(seeded.room.id, {
    memberId: m1.id,
    content: `Stage 1 complete. Click telemetry strip to inspect full tool stream. [Preview file](${pathToFileURL(roomPreviewPath).href}) [Relative preview](./room-preview-test.md)`,
    telemetry: { toolCount: 3, durationMs: 1420 },
  });
  await router.roomService.createPendingQuestion({
    roomId: seeded.room.id,
    callerAgent: "lead",
    sessionKey: `antigravity:${agSid}`,
    title: "Select deploy target",
    contextSummary: "Ready to push build to preview.",
    options: ["Preview", "Staging"],
    multiSelect: false,
  });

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
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
room_id = sys.argv[3]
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

    def inspect_floor(page, label):
        res = page.evaluate("""() => {
            const overflow = document.documentElement.scrollWidth - window.innerWidth;
            const smallFonts = [];
            const badRadii = [];
            const circularClasses = ['status-dot', 'theme-dot', 'tool-sep', 'composer-mode-dot', 'composer-plus-dot', 'project-running-dot', 'timeline-running-dot', 'ask-card-dot', 'toast-dot', 'desktop-rail-dot', 'mobile-tab-dot'];
            for (const el of document.querySelectorAll('*')) {
                const st = getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden') continue;
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) continue;
                const hasDirectText = Array.from(el.childNodes).some(n => n.nodeType === 3 && n.textContent.trim().length > 0);
                if (hasDirectText) {
                    const fs = parseFloat(st.fontSize);
                    if (fs < 12.9) smallFonts.push([el.tagName, el.className, fs, el.textContent.trim().slice(0, 30)]);
                }
                const isDot = circularClasses.some((c) => el.classList.contains(c));
                if (!isDot && String(st.borderTopLeftRadius || '').endsWith('px')) {
                    const rad = parseFloat(st.borderTopLeftRadius || '0');
                    if (rad > 3.1) badRadii.push([el.tagName, el.className, rad]);
                }
            }
            return { overflow, smallFonts, badRadii };
        }""")
        assert res["overflow"] <= 1, f"{label}: horizontal overflow {res['overflow']}px"
        assert len(res["smallFonts"]) == 0, f"{label}: sub-13px fonts: {res['smallFonts'][:5]}"
        assert len(res["badRadii"]) == 0, f"{label}: border-radius > 3px: {res['badRadii'][:5]}"

    ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    page = ctx.new_page()
    errors = []
    http_errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.on("response", lambda r: http_errors.append(f"{r.status} {r.request.method} {r.url}") if r.status >= 400 else None)

    page.goto(origin + "/remote/chat", wait_until="networkidle")
    page.evaluate("() => { localStorage.setItem('lmcp_ui_lang', 'zh'); localStorage.setItem('lmcp_ui_right_open', '1'); }")
    page.reload(wait_until="networkidle")
    # Preview hides group room scope strip and room list items across desktop & mobile
    assert page.locator("#room-scope-strip").count() == 0, "room-scope-strip must stay hidden in preview"
    assert page.locator(".room-list-item").count() == 0, "room-list-item must stay hidden in preview"
    inspect_floor(page, "preview-chats-1440")

    # Desktop 1440x900 & 2560x1080 Left Vertical 4-Tab Navigation Rail verification (with 3-column live layout + Connect + Settings drill-downs)
    for vw, vh in ((1440, 900), (2560, 1080)):
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(120)
        rail_diag = page.evaluate("""() => {
            const rail = document.getElementById('desktop-left-rail');
            const bot = document.getElementById('mobile-bottom-nav');
            return {
                railVisible: Boolean(rail && getComputedStyle(rail).display !== 'none' && rail.getBoundingClientRect().width >= 48),
                railTabs: rail ? rail.querySelectorAll('.desktop-rail-tab').length : 0,
                hasThemeBtn: Boolean(rail && rail.querySelector('.desktop-rail-theme-btn')),
                bottomHidden: Boolean(bot && getComputedStyle(bot).display === 'none'),
                detailVisible: Boolean(document.getElementById('detail-pane-region')?.getBoundingClientRect().width > 300),
            };
        }""")
        assert rail_diag["railVisible"] and rail_diag["railTabs"] == 4 and rail_diag["hasThemeBtn"] and rail_diag["bottomHidden"] and rail_diag["detailVisible"], (
            f"Desktop {vw}x{vh} left 4-tab rail + 3-column check failed: {rail_diag}"
        )
        page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="connect"]')
        page.wait_for_selector('[data-tab-panel="connect"]', timeout=4000)
        inspect_floor(page, f"desktop-rail-connect-{vw}x{vh}")
        page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="contacts"]')
        page.wait_for_selector('[data-tab-panel="contacts"]', timeout=4000)
        inspect_floor(page, f"desktop-rail-contacts-{vw}x{vh}")
        page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="me"]')
        page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]', timeout=4000)
        inspect_floor(page, f"desktop-rail-me-{vw}x{vh}")
        page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]')
        page.wait_for_selector('[data-tab-panel="me"] #me-policy-md-input', timeout=4000)
        inspect_floor(page, f"desktop-rail-me-policy-{vw}x{vh}")
        page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="automation"]', timeout=4000)
        page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="automation"]')
        page.wait_for_selector('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-card', timeout=4000)
        inspect_floor(page, f"desktop-rail-me-automation-{vw}x{vh}")
        page.click('[data-action="me-subview-back"]')
        page.wait_for_selector('[data-tab-panel="me"] #me-policy-md-input', timeout=4000)
        page.click('[data-action="me-subview-back"]')
        page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="messages"]')
        page.wait_for_timeout(100)

    # Check ALL 7 viewports for zero overflow, >=13px font, <=3px border-radius
    for vw, vh in ((375, 812), (768, 1024), (1024, 768), (1180, 820), (1440, 900), (2560, 1080), (812, 375)):
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(120)
        inspect_floor(page, f"room-view-{vw}x{vh}")

    # Mobile 375x812 UX verification: slim 2-row header, .brand-home-link zero black-screen guard, 4-tab bottom nav & async ask_user answer
    page.set_viewport_size({"width": 375, "height": 812})
    page.wait_for_timeout(150)
    # Close right-pane drawer first if open from desktop test
    if page.evaluate("() => document.getElementById('cockpit-body')?.classList.contains('right-panel-open')"):
        page.click('#right-pane-region [data-action="toggle-right-panel"]')
        page.wait_for_timeout(200)
    if page.locator('#detail-header-region [data-action="back-list"]').is_visible():
        page.click('#detail-header-region [data-action="back-list"]')
        page.wait_for_timeout(150)

    mobile_diag = page.evaluate("""() => ({
        bottomNavVisible: getComputedStyle(document.getElementById('mobile-bottom-nav')).display !== 'none',
        desktopRailHidden: getComputedStyle(document.getElementById('desktop-left-rail')).display === 'none',
        tabCount: document.querySelectorAll('#mobile-bottom-nav .mobile-bottom-tab').length,
        kickerHidden: getComputedStyle(document.querySelector('.session-pane .pane-kicker')).display === 'none',
        scopeHidden: !document.querySelector('.session-pane .room-scope-strip') || getComputedStyle(document.querySelector('.session-pane .room-scope-strip')).display === 'none',
        quickAddVisible: getComputedStyle(document.querySelector('.mobile-quick-add-wrap')).display !== 'none',
        pathBefore: window.location.pathname,
    })""")
    assert mobile_diag["bottomNavVisible"] and mobile_diag["desktopRailHidden"] and mobile_diag["tabCount"] == 4, (
        f"Expected 4-tab bottom nav (and hidden desktop rail) on 375px: {mobile_diag}"
    )
    assert mobile_diag["kickerHidden"] and mobile_diag["scopeHidden"] and mobile_diag["quickAddVisible"], (
        f"Expected slim 2-row header on 375px: {mobile_diag}"
    )

    # Clicking top-left brand-home-link MUST NOT navigate away to '/' or blank screen
    page.click('a.brand-home-link')
    page.wait_for_timeout(120)
    assert "/remote/chat" in page.url, f"brand-home-link must stay on /remote/chat, navigated to {page.url}"
    assert page.locator('#cockpit-shell').is_visible(), "cockpit-shell must remain visible (no black screen)"

    # Switch across all 4 mobile tabs (connect -> contacts -> me -> automation drill-down & answer ask_user -> policy drill-down -> messages)
    page.click('.mobile-bottom-tab[data-mobile-tab="connect"]')
    page.wait_for_selector('[data-tab-panel="connect"]', timeout=4000)
    inspect_floor(page, "mobile-tab-connect-375")

    page.click('.mobile-bottom-tab[data-mobile-tab="contacts"]')
    page.wait_for_selector('[data-tab-panel="contacts"]', timeout=4000)
    inspect_floor(page, "mobile-tab-contacts-375")

    page.click('.mobile-bottom-tab[data-mobile-tab="me"]')
    page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]', timeout=4000)
    inspect_floor(page, "mobile-tab-me-375")

    page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]')
    page.wait_for_selector('[data-tab-panel="me"] #me-policy-md-input', timeout=4000)
    inspect_floor(page, "mobile-tab-me-policy-375")

    page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="automation"]', timeout=4000)
    page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="automation"]')
    page.wait_for_selector('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-card.is-pending', timeout=5000)
    inspect_floor(page, "mobile-tab-me-automation-375")
    page.click('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-opt-btn >> nth=0')
    page.wait_for_selector('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-opt-btn.is-selected', timeout=3000)
    page.click('[data-tab-panel="me"][data-me-subview="automation"] [data-action="ask-submit"]')
    try:
        page.wait_for_selector('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-card.is-settled', timeout=5000)
    except Exception as exc:
        diag = page.evaluate("""() => ({
            cards: Array.from(document.querySelectorAll('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-card')).map(c => ({ cls: c.className, qid: c.dataset.questionId })),
            toasts: Array.from(document.querySelectorAll('.toast, .toast-item')).map(t => t.textContent.trim()),
            selectedCount: document.querySelectorAll('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-opt-btn.is-selected').length,
        })""")
        raise AssertionError(f"ask-submit did not settle card: {diag}; errors={errors}; http_errors={http_errors}") from exc

    page.click('[data-action="me-subview-back"]')
    page.wait_for_selector('[data-tab-panel="me"] #me-policy-md-input', timeout=4000)
    page.click('[data-action="me-subview-back"]')

    page.click('.mobile-bottom-tab[data-mobile-tab="messages"]')
    page.wait_for_timeout(100)
    inspect_floor(page, "mobile-tab-messages-375")

    assert len(errors) == 0, f"Browser console/page errors: {errors}"
    browser.close()
    print("GROUP_MESH_7VP_OK")
`;

  const pyRes = await runPythonAsync(pyBin, ["-c", pyScript, origin, cookiePair, seeded.room.id], 120000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "Playwright Chromium/Edge/Chrome browser binary is unavailable in this environment");
    return;
  }
  assert.equal(pyRes.status, 0, `Group Mesh 7-viewport Playwright gate failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.ok(String(pyRes.stdout || "").includes("GROUP_MESH_7VP_OK"));
});

test("Group Picker ignores late peer snapshots and rechecks remote engines before submission", async () => {
  const source = readFileSync(path.join(process.cwd(), "src", "ui", "public", "app.js"), "utf8");
  const extract = (start, end) => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `Missing application function: ${start}`);
    return source.slice(from, to);
  };
  const refreshSource = extract("function normalizePeerDevicesPayload(data) {", "async function loadWebPeersMgmtState(");
  const validateSource = extract("async function roomPickerSelectionsStillValid(items) {", "async function ensureRoomDeviceProjectsLoaded(");
  const makePeer = (extra = {}) => ({ deviceId: "remote", online: true, permission: "full", contactType: "device", ownerAccess: true, ...extra });
  const pending = [];
  const state = {
    hostDeviceId: "host", activeDeviceId: "host", peersDevices: [makePeer()],
    roomEnginesByDevice: new Map([["remote", { status: "ready", engines: [{ engine: "hermes", available: true }] }]]),
    roomPickerSelected: new Map([["remote::hermes", { deviceId: "remote", engine: "hermes" }]]),
    roomModal: "create-room", activeRoomId: "",
  };
  const sandbox = {
    state, Map, cockpitBootSeq: 1, webPeersEpoch: 1, webPeersRequestSeq: 0, initialBootstrapInFlight: false,
    resolveApiOrigin: () => "test-origin", schedulePersistBootSnapshot: () => {},
    unifiedFetch: () => new Promise((resolve) => pending.push(resolve)),
    resolveRoomSelfDeviceId: () => "host", apiFetch: () => {},
  };
  runInNewContext(`${refreshSource}\nthis.refreshPeers = refreshWebPeers;`, sandbox);
  const payload = (peer) => ({ ok: true, json: async () => ({ ok: true, self: { deviceId: "host" }, devices: [peer] }) });
  for (const changed of [makePeer({ online: false, status: "offline" }), makePeer({ permission: "readonly", ownerAccess: false })]) {
    state.peersDevices = [makePeer()];
    state.roomEnginesByDevice = new Map([["remote", { status: "ready", engines: [{ engine: "hermes", available: true }] }]]);
    const older = sandbox.refreshPeers({ renderAfter: false });
    const newer = sandbox.refreshPeers({ renderAfter: false });
    const resolveOlder = pending.shift();
    const resolveNewer = pending.shift();
    resolveNewer(payload(changed));
    assert.equal(await newer, true);
    resolveOlder(payload(makePeer()));
    assert.equal(await older, false, "An older response cannot overwrite a newer refresh");
    assert.equal(state.peersDevices.find((peer) => peer.deviceId === "remote").permission, changed.permission);
    assert.equal(state.peersDevices.find((peer) => peer.deviceId === "remote").online, changed.online);
    assert.equal(state.roomEnginesByDevice.has("remote"), false, "Changed peer invalidates the cached engines");
  }
  sandbox.refreshWebPeers = async () => true;
  runInNewContext(`${validateSource}\nthis.validateSelection = roomPickerSelectionsStillValid;`, sandbox);
  const selected = [{ deviceId: "remote", contactType: "device", engine: "hermes" }];
  const reset = () => {
    state.peersDevices = [makePeer()];
    state.roomEnginesByDevice = new Map([["remote", { status: "ready", engines: [{ engine: "hermes", available: true }] }]]);
  };
  reset();
  sandbox.loadPeerEngineViews = async () => [];
  assert.equal(await sandbox.validateSelection(selected), false, "An engine removed after picker load is rejected");
  reset();
  sandbox.loadPeerEngineViews = async () => [{ engine: "hermes", available: true }];
  assert.equal(await sandbox.validateSelection(selected), true);
  reset();
  let finish;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  sandbox.loadPeerEngineViews = () => {
    markStarted();
    return new Promise((resolve) => { finish = resolve; });
  };
  const checking = sandbox.validateSelection(selected);
  await started;
  state.peersDevices = [makePeer({ online: false })];
  state.roomEnginesByDevice.delete("remote");
  finish([{ engine: "hermes", available: true }]);
  assert.equal(await checking, false, "A device going offline during the fresh check is rejected");
});

test("Group Picker uses each peer's engines and preserves cross-device selections", async () => {
  const modPath = path.join(process.cwd(), "src", "ui", "public", "room-side-module.js");
  const mdPath = path.join(process.cwd(), "src", "ui", "public", "markdown.js");
  const botAvatarPath = path.join(process.cwd(), "src", "ui", "public", "bot-avatar.js");
  const sharedBotUiPath = path.join(process.cwd(), "src", "ui", "public", "shared-bot-contacts-ui.js");
  const rawSrc = readFileSync(modPath, "utf8");
  const patchedSrc = rawSrc
    .replace(/from\s+["']\/assets\/markdown\.js["']/, `from ${JSON.stringify(pathToFileURL(mdPath).href)}`)
    .replace(/from\s+["']\.\/bot-avatar\.js["']/, `from ${JSON.stringify(pathToFileURL(botAvatarPath).href)}`)
    .replace(/from\s+["']\.\/shared-bot-contacts-ui\.js["']/, `from ${JSON.stringify(pathToFileURL(sharedBotUiPath).href)}`);
  const mod = await import(`data:text/javascript;base64,${Buffer.from(patchedSrc, "utf8").toString("base64")}`);

  const baseState = {
    roomModal: "create-room",
    hostDeviceId: "dev-win",
    serverName: "tongli",
    engines: [
      { engine: "codex", available: true },
      { engine: "claude", available: true },
      { engine: "antigravity", available: false },
    ],
    modelsByEngine: {
      codex: { models: [{ id: "gpt-5.4", label: "GPT-5.4" }] },
      claude: { models: [{ id: "claude-sonnet-4", label: "Claude Sonnet 4" }] },
    },
    peersDevices: [
      { deviceId: "dev-win", alias: "tongli", isSelf: true, online: true, status: "online" },
      {
        deviceId: "dev-mac",
        alias: "tonglideMacBook-Air.local",
        isSelf: false,
        online: true,
        status: "online",
        engines: [{ engine: "claude", available: true }, { engine: "hermes", available: true, acpSupported: true }],
      },
      {
        deviceId: "dev-offline",
        alias: "old-linux-box",
        isSelf: false,
        online: false,
        status: "reconnecting",
      },
    ],
    roomPickerActiveDeviceId: "dev-mac",
    roomPickerSelected: new Map([
      [
        "dev-win::codex",
        {
          key: "dev-win::codex",
          deviceId: "dev-win",
          deviceLabel: "tongli",
          engine: "codex",
          engineName: "Codex",
          model: "gpt-5.4",
        },
      ],
      [
        "dev-mac::claude",
        {
          key: "dev-mac::claude",
          deviceId: "dev-mac",
          deviceLabel: "tonglideMacBook-Air.local",
          engine: "claude",
          engineName: "Claude",
          model: "claude-sonnet-4",
        },
      ],
    ]),
    roomPickerModels: new Map([["dev-mac::claude", "claude-sonnet-4"]]),
    roomPickerTitle: "Cross-Device Squad",
  };

  const devices = mod.buildRoomPickerDevices(baseState, (e) => e.toUpperCase());
  assert.equal(devices.length, 3, "Expected self + online peer + offline peer");
  assert.equal(devices[0].deviceId, "dev-win");
  assert.equal(devices[0].online, true);
  assert.equal(devices[1].deviceId, "dev-mac");
  assert.equal(devices[1].online, true);
  assert.equal(devices[1].items.length, 2, "Online peer must show its own engines");
  assert.deepEqual(devices[1].items.map((item) => item.engine), ["claude", "hermes"]);
  assert.deepEqual(devices[1].items[0].models, [], "Remote peer must not inherit local model options");
  const missing = mod.buildRoomPickerDevices({ ...baseState, peersDevices: [baseState.peersDevices[0], { ...baseState.peersDevices[1], engines: [] }] });
  assert.equal(missing[1].items.length, 0, "Missing remote engines must not fall back to local engines");
  const unavailable = mod.buildRoomPickerDevices({ ...baseState, peersDevices: [baseState.peersDevices[0], { ...baseState.peersDevices[1], engines: [{ engine: "hermes", available: false }] }] });
  assert.equal(unavailable[1].items.length, 0, "Unavailable remote engines cannot be selected");
  const existingContact = mod.buildRoomPickerDevices({
    ...baseState,
    peersDevices: [baseState.peersDevices[0], { deviceId: "contact-1", contactType: "contact", online: true, status: "online", engines: [] }],
  });
  assert.deepEqual(existingContact[1].items.map((item) => item.engine), ["codex", "claude"], "Existing external contact fallback remains unchanged");
  const activeRemote = mod.buildRoomPickerDevices({
    ...baseState,
    activeDeviceId: "dev-mac",
    engines: [{ engine: "hermes", available: true }],
    roomEnginesByDevice: new Map([["dev-win", { status: "ready", engines: [{ engine: "codex", available: true }] }]]),
  });
  assert.deepEqual(activeRemote[0].items.map((item) => item.engine), ["codex"], "Host engines must not be taken from the selected remote device");
  assert.deepEqual(activeRemote[0].items[0].models, [], "Host models must not come from the selected remote device");
  assert.equal(devices[2].deviceId, "dev-offline");
  assert.equal(devices[2].online, false);
  assert.equal(devices[2].items.length, 0);

  const html = mod.renderRoomModalsMarkup({
    state: baseState,
    copy: {
      createRoomTag: "GROUP // NEW",
      createRoomTitle: "新建群聊",
      pickerDevicesHeading: "设备",
      pickerContactsHeading: "联系人",
      pickerNoContactsHint: "暂无外部联系人",
      pickerLocalBadge: "本机",
      pickerOfflineBadge: "离线",
      pickerSelectedCount: "{btn} (已选 {n})",
      createBtn: "创建群聊",
    },
    engineLabel: (e) => e.toUpperCase(),
  });

  assert.ok(html.includes("room-modal-picker"), "Modal should use widened 2-column picker class");
  assert.ok(html.includes("room-picker-split"), "Modal should render 2-column split layout");
  assert.ok(html.includes("tonglideMacBook-Air.local"), "Online Mac peer must appear in left sidebar");
  assert.ok(html.includes("old-linux-box") && html.includes("is-offline") && html.includes("离线"), "Offline peer must appear muted with offline badge");
  assert.ok(html.includes("暂无外部联系人"), "Contacts placeholder section must appear in left sidebar");
  assert.ok(html.includes("创建群聊 (已选 2)"), "Footer button must show cross-device selected count");
  assert.ok(html.includes('value="dev-mac::claude"') && html.includes("checked"), "Active Mac device checkbox must reflect preserved selection");
  assert.ok(!html.includes('value="dev-win::codex"'), "Right column must show ONLY the active device's AI engines");
  assert.ok(html.includes('value="dev-mac::hermes"'), "Peer-specific Hermes is selectable");
  for (const status of ["loading", "error"]) {
    const waitingHtml = mod.renderRoomModalsMarkup({
      state: { ...baseState, roomEnginesByDevice: new Map([["dev-mac", { status, engines: [] }]]) },
      copy: { pickerEnginesLoading: "loading peer", pickerEnginesFailed: "retry peer" },
    });
    assert.ok(waitingHtml.includes(status === "loading" ? "loading peer" : "retry peer"));
    assert.ok(!waitingHtml.includes('value="dev-mac::codex"'));
  }

  let requested = "";
  const remoteViews = await mod.loadPeerEngineViews("linux device", async (url, options) => {
    requested = url;
    assert.equal(options.bypassDeviceRewrite, true);
    return { ok: true, data: { ok: true, engines: [{ engine: "hermes", available: true, acpSupported: true, acpCommand: "/private/path" }] } };
  });
  assert.equal(requested, "/api/peers/linux%20device/ui/sessions?view=recent&limit=1");
  assert.deepEqual(remoteViews, [{ engine: "hermes", available: true, cliReady: false, running: false, acpSupported: true }]);
  await assert.rejects(() => mod.loadPeerEngineViews("offline", async () => ({ ok: false })), /unavailable/);
  await assert.rejects(() => mod.loadPeerEngineViews("old", async () => ({ ok: true, data: { ok: true } })), /unavailable/);
});

test("Cross-device room members never inherit host room.cwd or allowedRoots during join or remote dispatch", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-remcwd-"));
  const dbFile = path.join(tmpRoot, "ui-cache.sqlite");
  const repoDir = path.join(tmpRoot, "host-win-root");
  mkdirSync(repoDir, { recursive: true });

  const localDispatches = [];
  const remoteCalls = [];
  let uiDb = null;
  let service = null;
  let hub = null;

  t.after(async () => {
    try { service?.close?.(); } catch {}
    try { uiDb?.close?.(); } catch {}
    try { await hub?.close?.(); } catch {}
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-remote-cwd-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const peerStore = createPeerStore({ config, artifactDir: tmpRoot, allowMemoryFallback: true });
  peerStore.upsertPeer({
    deviceId: "mac_remote_01",
    alias: "MacStudio",
    platform: "darwin",
    permission: "full",
    outboundToken: "lmcp_pt_remote_cwd",
  });
  const peerGateway = {
    async callTool(name, args) {
      remoteCalls.push({ name, args });
      return {
        isError: false,
        structuredContent: {
          task: {
            taskId: `rem_tsk_${remoteCalls.length}`,
            engine: args.engine || "claude",
            sessionId: `rem-sess-${remoteCalls.length}`,
            status: "working",
          },
        },
      };
    },
  };

  hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      ["codex", createMockAgentProvider("codex", (p) => { localDispatches.push(p); })],
    ]),
  });
  uiDb = openUiDb(dbFile);
  service = createRoomService({
    uiDb,
    config,
    agentHub: hub,
    peerStore,
    peerGateway,
    enableScheduleTimer: false,
  });

  const created = service.createRoom({ title: "Cross-OS Mesh", cwd: repoDir });
  const mLocal = service.bindExistingSessionMember(created.room.id, {
    alias: "win-lead",
    engine: "codex",
    sessionId: "11111111-2222-4333-8444-555555555555",
    role: "master",
  });
  const mRemote = service.bindExistingSessionMember(created.room.id, {
    alias: "mac-worker",
    deviceId: "mac_remote_01",
    engine: "claude",
    role: "worker",
  });
  assert.equal(mLocal.cwd, repoDir, "local member must still inherit room.cwd");
  assert.equal(mRemote.cwd, "", "remote member without explicit cwd must NOT inherit host room.cwd");

  // 1. Remote dispatch with blank member.cwd must omit cwd (undefined) so peer uses its own default root
  await service.postHumanMessage(created.room.id, { content: "@mac-worker check status" });
  assert.equal(remoteCalls.length, 1);
  assert.equal(remoteCalls[0].name, "agent_dispatch");
  assert.equal(remoteCalls[0].args.device, "mac_remote_01");
  assert.equal(remoteCalls[0].args.cwd, undefined);

  // 2. Explicit remote cwd must still be forwarded intact
  service.updateMember(created.room.id, mRemote.id, { cwd: "/Users/remote/project" });
  await service.postHumanMessage(created.room.id, { content: "@mac-worker check project" });
  assert.equal(remoteCalls.length, 2);
  assert.equal(remoteCalls[1].args.cwd, "/Users/remote/project");

  // 3. Bot template without sandboxRoot must also isolate remote vs local cwd
  const tpl = service.upsertTemplate({
    name: "Cross-OS Worker",
    engine: "codex",
    sandboxRoot: "",
  });
  const mRemoteTpl = await service.addMemberFromTemplate(created.room.id, {
    templateId: tpl.id,
    alias: "mac-tpl",
    deviceId: "mac_remote_01",
    instantiateNow: true,
  });
  assert.equal(mRemoteTpl.cwd, "", "remote template member must NOT inherit host room.cwd or allowedRoots");
  assert.equal(remoteCalls.length, 3);
  assert.equal(remoteCalls[2].args.cwd, undefined);

  const mLocalTpl = await service.addMemberFromTemplate(created.room.id, {
    templateId: tpl.id,
    alias: "win-tpl",
    instantiateNow: true,
  });
  assert.equal(mLocalTpl.cwd, repoDir, "local template member must still fall back to host room.cwd");
  assert.equal(localDispatches.length, 1);
  assert.equal(localDispatches[0].cwd, repoDir);
});

test("Remote member task polling resolves terminal status, posts result, reverse-wakes Master, and handles output fallback / not-found errors", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-remote-poll-"));
  const dbFile = path.join(tmpRoot, "ui-cache.sqlite");
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });

  let service = null;
  let uiDb = null;
  let hub = null;
  t.after(async () => {
    try { service?.close?.(); } catch {}
    try { uiDb?.close?.(); } catch {}
    try { await hub?.close?.(); } catch {}
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const localDispatches = [];
  const pollCalls = [];
  const pollSequence = {
    rem_poll_1: [
      { isError: false, structuredContent: { task: { taskId: "rem_poll_1", status: "working", engine: "antigravity" } } },
      {
        isError: false,
        structuredContent: {
          task: {
            taskId: "rem_poll_1",
            status: "completed",
            engine: "antigravity",
            sessionId: "mac-sess-99",
            result: { summary: "Mac peer health check passed cleanly." },
          },
        },
      },
    ],
    rem_poll_2: [
      {
        isError: false,
        structuredContent: {
          task: {
            taskId: "rem_poll_2",
            status: "completed",
            engine: "claude",
            sessionId: "mac-claude-02",
            result: { summary: "" },
          },
          output: { text: "CLI stdout fallback reply" },
        },
      },
    ],
    rem_poll_3: [
      {
        isError: true,
        content: [{ type: "text", text: "Task not found: rem_poll_3" }],
      },
    ],
  };
  let dispatchSeq = 0;

  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-remote-poll-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const peerStore = createPeerStore({ config, artifactDir: tmpRoot, allowMemoryFallback: true });
  peerStore.upsertPeer({
    deviceId: "mac_remote_01",
    alias: "MacPeer",
    platform: "darwin",
    permission: "readwrite",
    outboundToken: "lmcp_pt_remote_poll",
  });

  const peerGateway = {
    async callTool(name, args) {
      if (name === "agent_dispatch") {
        dispatchSeq += 1;
        const taskId = `rem_poll_${dispatchSeq}`;
        return {
          isError: false,
          structuredContent: {
            task: {
              taskId,
              engine: args.engine || "antigravity",
              sessionId: `rem-init-${dispatchSeq}`,
              status: "working",
            },
          },
        };
      }
      if (name === "agent_result") {
        pollCalls.push(args);
        const queue = pollSequence[args.task_id] || [];
        if (queue.length > 1) return queue.shift();
        if (queue.length === 1) return queue[0];
        return { isError: false, structuredContent: { task: { taskId: args.task_id, status: "working" } } };
      }
      return { isError: true, content: [{ type: "text", text: `Unexpected tool: ${name}` }] };
    },
  };

  hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      [
        "codex",
        createMockAgentProvider("codex", (p) => {
          localDispatches.push({ targetId: p.targetId || p.sessionId, text: p.message || p.prompt });
        }),
      ],
    ]),
  });
  uiDb = openUiDb(dbFile);
  service = createRoomService({
    uiDb,
    config,
    agentHub: hub,
    peerStore,
    peerGateway,
    enableScheduleTimer: false,
    remoteTaskPollMs: 25,
  });

  const { room } = service.createRoom({ title: "Cross-Device Sync", cwd: repoDir });
  const master = service.bindExistingSessionMember(room.id, {
    alias: "win-master",
    engine: "codex",
    sessionId: "11111111-3333-4333-8333-111111111111",
    role: "master",
  });
  const remoteWorker = service.bindExistingSessionMember(room.id, {
    alias: "mac-worker",
    deviceId: "mac_remote_01",
    engine: "antigravity",
    role: "worker",
  });

  async function waitUntil(pred, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Timed out waiting for remote task poll completion");
  }

  // Scenario 1: Master delegates remote worker -> working -> completed, posts result, updates sessionId/status, reverse-wakes master, then stops polling
  const post1 = await service.dispatchRoomFromMcp({
    roomId: room.id,
    target: "mac-worker",
    prompt: "check health",
    fromAgent: "win-master",
  });
  assert.equal(post1.task.taskId, "rem_poll_1");
  await waitUntil(() => {
    const d = service.getRoomDetail(room.id);
    return d.messages.some((m) => String(m.content || "").includes("Mac peer health check passed cleanly."));
  });

  assert.ok(
    pollCalls.some(
      (c) =>
        c.device === "mac_remote_01" &&
        c.task_id === "rem_poll_1" &&
        c.action === "get" &&
        c.max_chars === 6000
    )
  );
  let detail1 = service.getRoomDetail(room.id);
  const w1 = detail1.members.find((m) => m.id === remoteWorker.id);
  assert.equal(w1.status, "ready");
  assert.equal(w1.currentTaskId, "");
  assert.equal(w1.sessionId, "mac-sess-99");
  assert.ok(localDispatches.length >= 1, "local master should be reverse-woken on remote worker completion");
  const masterWake = localDispatches[localDispatches.length - 1];
  assert.equal(masterWake.targetId, master.sessionId);
  assert.ok(masterWake.text.includes("[WORKER RESULT · @mac-worker (completed)]"));
  assert.ok(masterWake.text.includes("Mac peer health check passed cleanly."));

  const masterTaskId = service.repo.getMember(master.id)?.currentTaskId;
  if (masterTaskId) {
    await hub.getOrUpdateResult({ task_id: masterTaskId, action: "complete", result_text: "Reviewed." });
  }

  const countBeforeQuiet = pollCalls.filter((c) => c.task_id === "rem_poll_1").length;
  await new Promise((r) => setTimeout(r, 85));
  assert.equal(
    pollCalls.filter((c) => c.task_id === "rem_poll_1").length,
    countBeforeQuiet,
    "poller must stop once no remote taskBindings remain"
  );

  // Scenario 2: empty result.summary falls back to remote output.text
  await service.postHumanMessage(room.id, { content: "@mac-worker run cli output" });
  await waitUntil(() => {
    const d = service.getRoomDetail(room.id);
    return d.messages.some((m) => String(m.content || "").includes("CLI stdout fallback reply"));
  });
  const m2TaskId = service.repo.getMember(master.id)?.currentTaskId;
  if (m2TaskId) {
    await hub.getOrUpdateResult({ task_id: m2TaskId, action: "complete", result_text: "Reviewed 2." });
  }

  // Scenario 3: remote agent_result returns Task not found -> member transitions to error cleanly
  await service.postHumanMessage(room.id, { content: "@mac-worker missing task test" });
  await waitUntil(() => {
    const m = service.repo.getMember(remoteWorker.id);
    return m?.status === "error" && m?.currentTaskId === "";
  });
  const detail3 = service.getRoomDetail(room.id);
  assert.ok(detail3.messages.some((m) => String(m.content || "").includes("Task not found: rem_poll_3")));
});

test("Remote member buildTaskEnvelope injects host device into room_read/room_post/ask_user and orchestrator agent_dispatch while keeping local envelope unchanged", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-envelope-"));
  const dbFile = path.join(tmpRoot, "ui-cache.sqlite");
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });

  let service = null;
  let uiDb = null;
  let hub = null;
  t.after(async () => {
    try { service?.close?.(); } catch {}
    try { uiDb?.close?.(); } catch {}
    try { await hub?.close?.(); } catch {}
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const localDispatches = [];
  const remoteDispatches = [];

  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-envelope-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const peerStore = createPeerStore({ config, artifactDir: tmpRoot, allowMemoryFallback: true });
  const hostDeviceId = peerStore.getSelfInfo().deviceId;
  assert.ok(hostDeviceId && hostDeviceId !== "local", "expected concrete host deviceId from peerStore");

  peerStore.upsertPeer({
    deviceId: "mac_remote_02",
    alias: "MacPeer",
    platform: "darwin",
    permission: "readwrite",
    outboundToken: "lmcp_pt_envelope",
  });

  const peerGateway = {
    async callTool(name, args) {
      remoteDispatches.push({ name, args });
      return {
        isError: false,
        structuredContent: {
          task: {
            taskId: `rem_env_${remoteDispatches.length}`,
            engine: args.engine || "antigravity",
            sessionId: `rem-env-sess-${remoteDispatches.length}`,
            status: "completed",
            result: { summary: "ok" },
          },
        },
      };
    },
  };

  hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      ["codex", createMockAgentProvider("codex", (p) => { localDispatches.push(p); return { completeImmediately: true, summary: "local ok" }; })],
    ]),
  });
  uiDb = openUiDb(dbFile);
  service = createRoomService({
    uiDb,
    config,
    agentHub: hub,
    peerStore,
    peerGateway,
    enableScheduleTimer: false,
    remoteTaskPollMs: 0,
  });

  const { room } = service.createRoom({ title: "Envelope Routing", cwd: repoDir });
  service.bindExistingSessionMember(room.id, {
    alias: "local-lead",
    engine: "codex",
    sessionId: "11111111-4444-4444-8444-111111111111",
    role: "master",
  });
  const remoteWorker = service.bindExistingSessionMember(room.id, {
    alias: "mac-member",
    deviceId: "mac_remote_02",
    engine: "antigravity",
    role: "worker",
  });

  // 1. Local member prompt must NOT contain device=
  await service.postHumanMessage(room.id, { content: "@local-lead check local envelope" });
  const localPrompt = String(localDispatches[0]?.message || localDispatches[0]?.prompt || "");
  assert.ok(localPrompt.includes('agent_notify(action="room_read"'));
  assert.ok(localPrompt.includes('agent_notify(action="room_post"'));
  assert.ok(localPrompt.includes('agent_notify(action="ask_user"'));
  assert.ok(!localPrompt.includes(`device="${hostDeviceId}"`));

  // 2. Remote worker prompt must inject host device into room_read / room_post / ask_user
  await service.postHumanMessage(room.id, { content: "@mac-member check remote envelope" });
  const remotePrompt = String(remoteDispatches[0]?.args?.prompt || "");
  assert.ok(remotePrompt.includes(`agent_notify(device="${hostDeviceId}", action="room_read"`));
  assert.ok(remotePrompt.includes(`agent_notify(device="${hostDeviceId}", action="room_post"`));
  assert.ok(remotePrompt.includes(`agent_notify(device="${hostDeviceId}", action="ask_user"`));

  // 3. Remote master with orchestratorOnly=true must also receive host device in agent_dispatch(room_id=...)
  service.updateRoom(room.id, { masterMemberId: remoteWorker.id, orchestratorOnly: true });
  await service.postHumanMessage(room.id, { content: "orchestrate remotely" });
  const orchPrompt = String(remoteDispatches[remoteDispatches.length - 1]?.args?.prompt || "");
  assert.ok(orchPrompt.includes(`agent_dispatch(device="${hostDeviceId}", room_id="${room.id}")`));
});

test("Slow Cross-Engine Handoff: backend prewarm, clientMsgId idempotency, progress event, inline session, and 0ms Playwright optimistic UX", async (t) => {
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-handoff-opt-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "aaaa9999-2222-4333-8444-cccccccccccc";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  const agSid2 = "bbbb9999-2222-4333-8444-dddddddddddd";
  const agLogs2 = path.join(home, ".gemini", "antigravity", "brain", agSid2, ".system_generated", "logs");
  mkdirSync(agLogs2, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Initial crop refactor" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Refactored smart crop modal." }),
    ].join("\n") + "\n",
    "utf8"
  );
  writeFileSync(
    path.join(agLogs2, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Browser handoff source" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Ready to switch engines." }),
    ].join("\n") + "\n",
    "utf8"
  );

  let prewarmCount = 0;
  let codexDispatchCount = 0;
  const progressEvents = [];
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: "handoff-opt-secret",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
    },
  });
  const codexProvider = createMockAgentProvider("codex", async () => {
    codexDispatchCount += 1;
    await delay(900);
    return { completeImmediately: false, summary: "Codex started slow handoff." };
  });
  codexProvider.prewarm = async () => {
    prewarmCount += 1;
    return { ok: true, warmed: true };
  };
  const agProvider = createMockAgentProvider("antigravity", () => ({ completeImmediately: true, summary: "ag ok" }));
  let sourceBusy = false;
  agProvider.getAllLiveStatuses = async () => ({
    bySessionId: new Map([[agSid, sourceBusy ? { running: true } : { idle: true }], [agSid2, { idle: true }]]),
  });
  agProvider.getLiveInteraction = async (sessionId) => ({ sessionId, runStatus: "IDLE", idle: true, activeBackgroundTasks: [], pendingSubagentIds: [] });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([
      ["antigravity", agProvider],
      ["codex", codexProvider],
    ]),
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const uiRouter = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(tmpRoot, "ui.sqlite"),
    enableRoomScheduleTimer: false,
  });
  uiRouter.sessionCtl.events.on("change", (ev) => {
    if (ev?.type === "session_handoff_progress") progressEvents.push(ev);
  });

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void uiRouter.handle(req, res, u);
  });
  server.on("upgrade", (req, socket, head) => {
    uiRouter.handleUpgrade(req, socket, head);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    uiRouter.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await hub.close();
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  });

  // Authenticate via /api/ui/login
  const loginRes = await fetch(`${baseUrl}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: "handoff-opt-secret" }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = String(loginRes.headers.get("set-cookie") || "").split(";")[0];

  // Both handoff entry points expose the same stable code and legacy Chinese message.
  sourceBusy = true;
  for (const [endpoint, payload] of [
    ["handoff", { fromSessionId: `antigravity:${agSid}`, targetEngine: "codex", prompt: "Continue", clientMsgId: "busy-handoff" }],
    ["send", { id: `antigravity:${agSid}`, targetEngine: "codex", prompt: "Continue", clientMsgId: "busy-send" }],
  ]) {
    const response = await fetch(`${baseUrl}/api/ui/sessions/${endpoint}`, {
      method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(payload),
    });
    const data = await response.json();
    assert.equal(response.status, 400);
    assert.equal(data.code, "HANDOFF_SOURCE_BUSY");
    assert.match(data.error, /源会话/);
  }
  sourceBusy = false;

  // 1. Prewarm endpoint queues provider.prewarm immediately
  const pwRes = await fetch(`${baseUrl}/api/ui/engines/prewarm`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ engine: "codex", cwd: repo }),
  });
  assert.equal(pwRes.status, 200);
  await delay(30);
  assert.ok(prewarmCount >= 1, "POST /api/ui/engines/prewarm should invoke provider.prewarm");

  // 2. Concurrent POST /api/ui/sessions/handoff with same clientMsgId deduplicates and returns inline merged session
  const bodyJson = JSON.stringify({
    fromSessionId: `antigravity:${agSid}`,
    targetEngine: "codex",
    targetModel: "gpt-6.3-astra",
    clientMsgId: "cmid-dedup-001",
    prompt: "Give me concrete UX suggestions",
  });
  const [h1, h2] = await Promise.all([
    fetch(`${baseUrl}/api/ui/sessions/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: bodyJson,
    }).then((r) => r.json()),
    fetch(`${baseUrl}/api/ui/sessions/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: bodyJson,
    }).then((r) => r.json()),
  ]);
  assert.equal(h1.ok, true);
  assert.equal(h2.ok, true);
  assert.equal(codexDispatchCount, 1, "duplicate clientMsgId handoff must be deduplicated");
  assert.equal(h1.nextSessionKey, h2.nextSessionKey);
  assert.ok(h1.session && Array.isArray(h1.session.timeline), "handoff response must include inline merged session");
  assert.ok(
    h1.session.timeline.some((it) => it.kind === "handoff_divider"),
    "inline merged session must already contain handoff_divider"
  );
  assert.ok(progressEvents.length >= 1 && progressEvents[0].stage === "starting_engine");
  assert.equal(progressEvents[0].shortId, h1.handoff.shortId);

  // 3. Real Chromium E2E: verify 0ms optimistic handoff UI while backend is slow (~900ms) and clean confirm without stale draft
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) return skipOrFailPlaywright(t, "Python Playwright not available for handoff E2E");

  const pyScript = path.join(tmpRoot, "verify_optimistic_handoff.py");
  writeFileSync(
    pyScript,
    `
import sys
from playwright.sync_api import sync_playwright

base_url = sys.argv[1]
cookie_pair = sys.argv[2]
sid2 = sys.argv[3]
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
    ctx = browser.new_context(viewport={"width": 375, "height": 812})
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": base_url}])
    page = ctx.new_page()
    page.add_init_script("localStorage.setItem('lmcp_ui_lang', 'en')")
    errors = []
    prewarm_hits = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("request", lambda r: prewarm_hits.append(r.url) if "/api/ui/engines/prewarm" in r.url else None)

    page.goto(f"{base_url}/remote/chat/antigravity/session/{sid2}", wait_until="networkidle")
    page.wait_for_selector('#composer-input', timeout=8000)

    # Open model switcher and pick Codex handoff -> triggers prewarm immediately
    page.click('#composer-form [data-combo="composer-model"]')
    page.wait_for_selector('[data-action="pick-handoff-engine"][data-engine="codex"]', timeout=5000)
    for vw, vh in ((375, 812), (768, 1024), (1024, 768), (1180, 820), (1440, 900), (2560, 1080), (812, 375)):
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(150)
        notice = page.locator('.composer-cross-engine-notice')
        assert notice.count() == 1 and notice.inner_text().strip(), f"Missing handoff warning at {vw}x{vh}"
        bounds = page.locator('[data-combo-popover="composer-model"]').bounding_box()
        assert bounds and bounds["x"] >= -1 and bounds["y"] >= -1 and bounds["x"] + bounds["width"] <= vw + 1 and bounds["y"] + bounds["height"] <= vh + 1, f"Handoff menu out of bounds at {vw}x{vh}: {bounds}"
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1"), f"Horizontal overflow at {vw}x{vh}"
    page.set_viewport_size({"width": 375, "height": 812})
    page.click('[data-action="pick-handoff-engine"][data-engine="codex"]')
    page.wait_for_selector('.composer-model-btn.is-handoff-armed', timeout=4000)
    page.wait_for_timeout(120)
    assert len(prewarm_hits) >= 1, "Expected prewarm request when arming handoff engine"

    # A rejected handoff restores the prompt for a safe retry.
    page.route('**/api/ui/sessions/handoff', lambda route: route.fulfill(status=409, content_type='application/json', body='{"ok":false,"code":"HANDOFF_SOURCE_UNVERIFIED","error":"无法确认源会话状态"}'))
    page.fill('#composer-input', 'Please review my crop UX now')
    page.click('#composer-form button[type="submit"]')
    page.wait_for_function("() => document.getElementById('composer-input')?.value === 'Please review my crop UX now'", timeout=5000)
    page.get_by_text("The source conversation's idle state could not be confirmed. Handoff was stopped.").wait_for(timeout=5000)
    page.unroute('**/api/ui/sessions/handoff')
    page.route('**/api/ui/sessions/handoff', lambda route: route.fulfill(status=409, content_type='application/json', body='{"ok":false,"code":"HANDOFF_FUTURE","error":"Original fallback"}'))
    page.click('#composer-form button[type="submit"]')
    page.wait_for_function("() => document.getElementById('composer-input')?.value === 'Please review my crop UX now'", timeout=5000)
    page.get_by_text('Something went wrong; please try again').wait_for(timeout=5000)
    page.unroute('**/api/ui/sessions/handoff')

    # Submit prompt and assert INSTANT optimistic UI (<400ms, while 900ms backend handoff is still inflight!)
    page.click('#composer-form button[type="submit"]')
    page.wait_for_selector('.handoff-divider-btn.is-optimistic', timeout=400)
    opt_state = page.evaluate("""() => ({
        inputVal: document.getElementById('composer-input')?.value || '',
        optDivider: document.querySelector('.handoff-divider-btn.is-optimistic')?.innerText || '',
        optUserCount: document.querySelectorAll('.turn-user.is-optimistic').length,
        runningPhase: document.querySelector('.timeline-running-bar')?.dataset?.phase || '',
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    })""")
    assert opt_state["inputVal"] == "", f"Composer must clear immediately on handoff: {opt_state}"
    assert "Codex" in opt_state["optDivider"], f"Optimistic divider must show target engine: {opt_state}"
    assert opt_state["optUserCount"] == 1, f"Expected 1 optimistic user bubble: {opt_state}"
    assert opt_state["runningPhase"] == "handoff", f"Expected handoff running phase: {opt_state}"
    assert not opt_state["overflow"], f"Unexpected mobile horizontal overflow during optimistic handoff: {opt_state}"

    # Wait for slow backend handoff (~900ms) to confirm -> optimistic divider upgrades cleanly & draft stays empty
    page.wait_for_selector('.handoff-divider-btn:not(.is-optimistic)', timeout=8000)
    page.locator('#toast-stack').get_by_text('Background tasks may still run, and another client may wake the previous conversation.').wait_for(timeout=5000)
    confirmed_state = page.evaluate("""() => {
        const users = Array.from(document.querySelectorAll('.turn-user .turn-user-bubble')).map((el) => el.innerText.trim());
        return {
            inputVal: document.getElementById('composer-input')?.value || '',
            matchingUsers: users.filter((t) => t.includes('Please review my crop UX now')).length,
            dividerText: document.querySelector('.handoff-divider-btn:not(.is-optimistic)')?.innerText || '',
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
    }""")
    assert confirmed_state["inputVal"] == "", f"Draft must stay cleared after handoff confirm: {confirmed_state}"
    assert confirmed_state["matchingUsers"] == 1, f"Expected single deduplicated user bubble after confirm: {confirmed_state}"
    assert "Codex" in confirmed_state["dividerText"], f"Expected confirmed Codex divider: {confirmed_state}"
    assert not confirmed_state["overflow"], f"Unexpected mobile overflow after confirm: {confirmed_state}"
    assert len(errors) == 0, f"Unexpected page errors: {errors}"
    browser.close()
print("OPTIMISTIC_HANDOFF_E2E_OK")
`,
    "utf8"
  );

  const runPy = await runPythonAsync(pyBin, [pyScript, baseUrl, cookie, agSid2], 60000);
  if (String(runPy.stdout || "").includes("NO_BROWSER")) {
    return skipOrFailPlaywright(t, "No Chromium/Edge/Chrome browser binary available for handoff E2E");
  }
  assert.equal(runPy.status, 0, `Playwright optimistic handoff E2E failed:\nSTDOUT:\n${runPy.stdout}\nSTDERR:\n${runPy.stderr}`);
  assert.ok(String(runPy.stdout || "").includes("OPTIMISTIC_HANDOFF_E2E_OK"));
});

test("Direct human @mentions yield one reply per mentioned member: dedupes room_post vs terminal summary and suppresses unrequested master review", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-dedupe-"));
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const delivered = [];
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-dedupe-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      [
        "antigravity",
        createMockAgentProvider("antigravity", (p) => {
          delivered.push({ engine: "antigravity", targetId: p.targetId || p.sessionId, text: p.message || p.prompt });
        }),
      ],
      [
        "codex",
        createMockAgentProvider("codex", (p) => {
          delivered.push({ engine: "codex", targetId: p.targetId || p.sessionId, text: p.message || p.prompt });
        }),
      ],
    ]),
  });
  const roomService = createRoomService({ config, agentHub: hub, enableScheduleTimer: false });
  hub.setRoomService(roomService);
  const registry = createToolRegistry({ config, auth, audit, agentHub: hub });
  t.after(async () => {
    roomService.close();
    await hub.close();
  });

  const { room } = roomService.createRoom({ title: "测试1", cwd: repoDir });
  const agMaster = roomService.bindExistingSessionMember(room.id, {
    alias: "antigravity",
    engine: "antigravity",
    sessionId: "aaaa1111-1111-4111-8111-111111111111",
    role: "master",
  });
  const codexWorker = roomService.bindExistingSessionMember(room.id, {
    alias: "codex",
    engine: "codex",
    sessionId: "bbbb2222-2222-4222-8222-222222222222",
    role: "worker",
  });

  // 1. Human directly @mentions both @antigravity (master) and @codex (worker)
  const postBoth = await roomService.postHumanMessage(room.id, {
    content: "@antigravity @codex 快给我说 hello world 测试一下群聊",
  });
  assert.equal(postBoth.dispatches.length, 2);
  assert.equal(delivered.length, 2);
  assert.ok(
    delivered[0].text.includes("Your final response is automatically posted to this room; reply directly without calling room_post"),
    "Task envelope must instruct agents to reply directly without calling room_post"
  );

  const agTaskId = postBoth.dispatches.find((d) => d.alias === "antigravity").taskId;
  const codexTaskId = postBoth.dispatches.find((d) => d.alias === "codex").taskId;

  // @antigravity still calls agent_notify(action="room_post") mid-turn without task_id or from_agent,
  // carrying only caller.id = "antigravity:<mcpSession>" while both agents are running concurrently
  const toolPostRes = await registry.callTool(
    {
      params: {
        name: "agent_notify",
        arguments: {
          action: "room_post",
          room_id: room.id,
          message: "hello world! Antigravity 在线，群聊测试正常。",
        },
      },
    },
    { kind: "secret-key", caller: { id: "antigravity:mcp-sess-99", clientName: "antigravity" } }
  );
  assert.equal(toolPostRes.isError, true, "MCP room_post must stay disabled in preview");
  assert.match(String(toolPostRes.content?.[0]?.text || ""), /disabled/i);
  await roomService.postAgentMessage(room.id, {
    alias: "antigravity",
    content: "hello world! Antigravity 在线，群聊测试正常。",
    source: "room_post",
    caller: { id: "antigravity:mcp-sess-99", clientName: "antigravity" },
  });

  // @codex completes directly without calling room_post
  await hub.getOrUpdateResult({
    task_id: codexTaskId,
    action: "complete",
    result_text: "Hello world! 我是 Codex，群聊测试收到。",
  });
  // @antigravity finishes turn with a meta-summary that previously produced duplicate #4
  await hub.getOrUpdateResult({
    task_id: agTaskId,
    action: "complete",
    result_text: "hello world!\n已在群聊 测试1 发送测试消息 seq: 2。",
  });
  await new Promise((r) => setTimeout(r, 40));

  const detail1 = roomService.getRoomDetail(room.id);
  const agentMsgs1 = detail1.messages.filter((m) => m.senderKind === "agent");
  assert.equal(
    agentMsgs1.length,
    2,
    `Expected exactly 2 agent replies (one per mentioned member), got ${agentMsgs1.length}: ${JSON.stringify(agentMsgs1.map((m) => [m.seq, m.senderAlias, m.content]))}`
  );
  const agMsg = agentMsgs1.find((m) => m.senderAlias === "antigravity");
  const codexMsg = agentMsgs1.find((m) => m.senderAlias === "codex");
  assert.equal(agMsg.content, "hello world! Antigravity 在线，群聊测试正常。");
  assert.equal(agMsg.meta?.terminalDeduped, true);
  assert.equal(agMsg.telemetry?.taskStatus, "completed");
  assert.equal(typeof agMsg.telemetry?.durationMs, "number");
  assert.equal(codexMsg.content, "Hello world! 我是 Codex，群聊测试收到。");
  assert.equal(
    delivered.length,
    2,
    "Master must NOT be reverse-woken for a human direct @mention chat when orchestratorOnly is false"
  );

  // 2. Human directly @mentions ONLY @codex (worker) -> still only 1 reply, no master review
  const postWorkerOnly = await roomService.postHumanMessage(room.id, {
    content: "@codex 帮我报个到",
  });
  assert.equal(postWorkerOnly.dispatches.length, 1);
  assert.equal(delivered.length, 3);
  await hub.getOrUpdateResult({
    task_id: postWorkerOnly.dispatches[0].taskId,
    action: "complete",
    result_text: "Codex 收到报到。",
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(delivered.length, 3, "Direct human @worker chat must not trigger master review");

  // 3. Failure after mid-task room_post MUST still surface the error message
  const postFail = await roomService.postHumanMessage(room.id, {
    content: "@codex 执行检查",
  });
  const failTaskId = postFail.dispatches[0].taskId;
  await registry.callTool(
    {
      params: {
        name: "agent_notify",
        arguments: {
          action: "room_post",
          room_id: room.id,
          from_agent: "@codex",
          message: "正在检查...",
        },
      },
    },
    { kind: "secret-key" }
  );
  await hub.getOrUpdateResult({
    task_id: failTaskId,
    action: "fail",
    message: "Lint command failed with exit code 1",
  });
  await new Promise((r) => setTimeout(r, 30));
  const afterFailMsgs = roomService.getRoomDetail(room.id).messages;
  assert.ok(
    afterFailMsgs.some((m) => m.senderAlias === "codex" && m.status === "error" && m.content.includes("Lint command failed")),
    "Terminal failure must still be recorded even if an earlier room_post progress note was sent"
  );

  // 4. Master-delegated task via @codex relay MUST STILL auto reverse-wake Master when @codex finishes
  const countBeforeRelay = delivered.length;
  const masterPromptRes = await roomService.postHumanMessage(room.id, {
    content: "安排一下代码巡检",
  });
  assert.equal(masterPromptRes.dispatches[0].alias, "antigravity");
  await hub.getOrUpdateResult({
    task_id: masterPromptRes.dispatches[0].taskId,
    action: "complete",
    result_text: "@codex 请检查 src/rooms 单元测试",
  });
  await new Promise((r) => setTimeout(r, 30));
  const relayedWorkerTaskId = roomService.repo.getMember(codexWorker.id)?.currentTaskId;
  assert.ok(relayedWorkerTaskId, "Master relay @codex should dispatch worker task");
  const countBeforeWorkerDone = delivered.length;
  await hub.getOrUpdateResult({
    task_id: relayedWorkerTaskId,
    action: "complete",
    result_text: "src/rooms 单元测试全部通过。",
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    delivered.length,
    countBeforeWorkerDone + 1,
    "Master-delegated worker completion MUST still auto reverse-wake Master"
  );
  const wakeMsg = delivered[delivered.length - 1];
  assert.equal(wakeMsg.targetId, agMaster.sessionId);
  assert.ok(wakeMsg.text.includes("[WORKER RESULT · @codex (completed)]"));
  assert.ok(wakeMsg.text.includes("src/rooms 单元测试全部通过。"));
  assert.ok(countBeforeRelay >= 4);
});

test("Human owner membership, multi-device identity, Owner/Admin RBAC, announcement envelope cap, and room prefs/clear history", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-human-rbac-"));
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const delivered = [];
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-rbac-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      [
        "codex",
        createMockAgentProvider("codex", (p) => {
          delivered.push({ targetId: p.targetId || p.sessionId, text: p.message || p.prompt });
        }),
      ],
    ]),
  });
  const roomService = createRoomService({ config, agentHub: hub, enableScheduleTimer: false });
  t.after(async () => {
    roomService.close();
    await hub.close();
  });

  // 1. Global owner profile shared across devices + auto human owner on room creation
  const profile = roomService.saveOwnerProfile({ displayName: "同力" });
  assert.ok(profile.ownerId.startsWith("usr_"));
  assert.equal(profile.displayName, "同力");

  const created1 = roomService.createRoom({ title: "开发协同群", cwd: repoDir });
  const created2 = roomService.createRoom({ title: "日常群", cwd: repoDir });
  const ownerMember = created1.members.find((m) => m.kind === "human" && m.role === "owner");
  assert.ok(ownerMember, "Room creation must auto-insert human owner member");
  assert.equal(ownerMember.ownerId, profile.ownerId);
  assert.equal(ownerMember.deviceId, "", "Human member must not be tied to a single device");
  assert.equal(created1.room.memberCount, 1);
  assert.equal(created1.room.humanCount, 1);
  assert.equal(created1.room.botCount, 0);

  // Add first AI member -> must become default master AI despite human owner already being member #1
  const aiLead = roomService.bindExistingSessionMember(created1.room.id, {
    alias: "codex-lead",
    engine: "codex",
    sessionId: "11111111-8888-4888-8888-111111111111",
  });
  const aiWorker = roomService.bindExistingSessionMember(created1.room.id, {
    alias: "codex-w2",
    engine: "codex",
    sessionId: "22222222-8888-4888-8888-222222222222",
  });
  let detail = roomService.getRoomDetail(created1.room.id);
  assert.equal(detail.room.masterMemberId, aiLead.id, "First AI must become master, never the human owner");
  assert.equal(detail.room.memberCount, 3);
  assert.equal(detail.room.botCount, 2);

  // 2. Group-specific nickname & human-only @mention routing guard
  roomService.updateMember(created1.room.id, ownerMember.id, { nickname: "凤小幽" }, { actorMemberId: ownerMember.id });
  const humanGuest = roomService.addHumanMember(created1.room.id, { displayName: "张三", alias: "zhangsan", role: "member" });
  assert.equal(humanGuest.kind, "human");
  assert.equal(humanGuest.role, "member");

  // @all only dispatches to AI members, never human members
  const allRes = await roomService.postHumanMessage(created1.room.id, { content: "@all 同步进度" });
  assert.equal(allRes.message.senderAlias, "凤小幽", "Human message must use group nickname");
  assert.equal(allRes.dispatches.length, 2, "@all must dispatch only to AI members");
  assert.ok(allRes.dispatches.every((d) => d.alias !== ownerMember.alias && d.alias !== "zhangsan"));
  for (const d of allRes.dispatches) {
    await hub.getOrUpdateResult({ task_id: d.taskId, action: "complete", result_text: "OK" });
  }

  // Mentioning ONLY another human does NOT wake AI master
  const beforeHumanOnly = delivered.length;
  const onlyHumanRes = await roomService.postHumanMessage(created1.room.id, { content: "@zhangsan 晚上吃啥" });
  assert.equal(onlyHumanRes.dispatches.length, 0, "Mentioning only a human must not dispatch to AI master");
  assert.equal(delivered.length, beforeHumanOnly);

  // 3. RBAC: owner vs admin vs regular member
  assert.throws(
    () => roomService.updateMember(created1.room.id, ownerMember.id, { setMaster: true }),
    /Human members cannot be assigned as AI master/i
  );
  assert.throws(
    () => roomService.removeMember(created1.room.id, ownerMember.id),
    /Group owner cannot be removed/i
  );

  // Enable onlyManagersEditMeta -> regular member cannot edit room title/announcement or orchestratorOnly
  roomService.updateRoom(created1.room.id, { managePolicy: { onlyManagersEditMeta: true } }, { actorMemberId: ownerMember.id });
  assert.throws(
    () => roomService.updateRoom(created1.room.id, { title: "被篡改的群名" }, { actorMemberId: humanGuest.id }),
    /Only group owner or admins/i
  );
  assert.throws(
    () => roomService.updateRoom(created1.room.id, { orchestratorOnly: true }, { actorMemberId: humanGuest.id }),
    /Only group owner or admins/i
  );
  // Regular member CAN update their own nickname
  const guestUpdated = roomService.updateMember(
    created1.room.id,
    humanGuest.id,
    { nickname: "老张" },
    { actorMemberId: humanGuest.id }
  );
  assert.equal(guestUpdated.nickname, "老张");

  // Promote Zhangsan to admin (ownerOnly) -> now admin CAN edit announcement & switch default AI master
  roomService.updateMember(created1.room.id, humanGuest.id, { role: "admin" }, { actorMemberId: ownerMember.id });
  const longNotice = `群规则：所有改动先写单测。${"A".repeat(1500)}`;
  roomService.updateRoom(
    created1.room.id,
    { announcement: longNotice, masterMemberId: aiWorker.id },
    { actorMemberId: humanGuest.id }
  );
  detail = roomService.getRoomDetail(created1.room.id);
  assert.equal(detail.room.masterMemberId, aiWorker.id);
  assert.equal(detail.room.adminCount, 1);

  // Admin CANNOT promote another human to admin (ownerOnly)
  const humanThird = roomService.addHumanMember(
    created1.room.id,
    { displayName: "李四", alias: "lisi", role: "member" },
    { actorMemberId: humanGuest.id }
  );
  assert.throws(
    () => roomService.updateMember(created1.room.id, humanThird.id, { role: "admin" }, { actorMemberId: humanGuest.id }),
    /Only the group owner/i
  );

  // 4. Announcement injected into AI task envelope with 1200-char cap
  const beforeNoticeDispatch = delivered.length;
  const noticeMsg = await roomService.postHumanMessage(created1.room.id, { content: "检查发布清单" });
  assert.equal(delivered.length, beforeNoticeDispatch + 1);
  const envText = delivered[delivered.length - 1].text;
  assert.ok(envText.includes("[ROOM ANNOUNCEMENT]"), "Announcement must be injected into task envelope");
  assert.ok(envText.includes("群规则：所有改动先写单测。"));
  assert.ok(envText.includes("..."), "Oversized announcement must be truncated safely");
  assert.ok(envText.length < 2400, `Task envelope should stay compact, got ${envText.length} chars`);
  await hub.getOrUpdateResult({ task_id: noticeMsg.dispatches[0].taskId, action: "complete", result_text: "已核对。" });

  // 5. Personal prefs (pin ordering, mute, showMemberNicknames), clear history & leaveRoom
  roomService.updateRoom(created1.room.id, { pinned: true, muted: true, showMemberNicknames: false });
  const orderedRooms = roomService.listRooms();
  assert.equal(orderedRooms[0].id, created1.room.id, "Pinned room must sort first");
  assert.equal(orderedRooms[0].pinned, true);
  assert.equal(orderedRooms[0].muted, true);
  assert.equal(orderedRooms[0].showMemberNicknames, false);
  assert.ok(created2.room.id);

  const cleared = await roomService.clearRoomMessages(created1.room.id, { actorMemberId: humanGuest.id });
  assert.equal(cleared.ok, true);
  assert.ok(cleared.clearedCount >= 2);
  assert.equal(roomService.getRoomDetail(created1.room.id).messages.length, 0);
  assert.equal(roomService.getRoomDetail(created1.room.id).members.length, 5, "Clearing history must keep all members");

  const leftRes = roomService.leaveRoom(created1.room.id, { actorMemberId: humanThird.id });
  assert.equal(leftRes.ok, true);
  assert.equal(roomService.getRoomDetail(created1.room.id).members.length, 4);
  assert.throws(
    () => roomService.leaveRoom(created1.room.id, { actorMemberId: ownerMember.id }),
    /Group owner cannot leave/i
  );
});

test("Group chat POST /api/ui/rooms/:id/messages supports skills, capabilities, presets, attachment-only messages, clean content storage, and strips leaked POLICY_ACK tokens from agent replies", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-att-skills-"));
  const repoDir = path.join(tmpRoot, "repo");
  const homeDir = path.join(tmpRoot, "home");
  const skillDir = path.join(homeDir, ".codex", "skills", "custom-room-audit");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: custom-room-audit\ndescription: Audit room artifacts cleanly.\n---\n# Room Audit\n",
    "utf8"
  );

  const dispatches = [];
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: {
      SECRET_KEY: "gm-att-secret-99",
      LOCAL_CONTROL_ROOTS: repoDir,
      ALLOW_AGENTS: "1",
      PRIMARY_SKILL_DIR: path.join(homeDir, ".codex", "skills"),
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      [
        "codex",
        createMockAgentProvider("codex", (p) => {
          dispatches.push({ prompt: p.message || p.prompt || "", sessionId: p.targetId || p.sessionId });
        }),
      ],
    ]),
  });

  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir,
    dbPath: path.join(tmpRoot, "ui.db"),
    attachmentsDir: path.join(tmpRoot, "attachments"),
    enableRoomScheduleTimer: false,
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const handled = await router.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const hdrs = { "x-secret-key": "gm-att-secret-99" };

  t.after(async () => {
    router.close();
    await hub.close();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const created = router.roomService.createRoom({ title: "Media & Skills Room", cwd: repoDir });
  const tpl = router.roomService.upsertTemplate({
    name: "Audit Bot",
    engine: "codex",
    policyMd: "Keep replies clean.",
    policyAckToken: "policy-ack-deadbeef1234",
  });
  const bot = await router.roomService.addMemberFromTemplate(created.room.id, {
    templateId: tpl.id,
    alias: "auditor",
    role: "master",
    instantiateNow: false,
  });
  assert.equal(bot.policyAcked, false);

  // 1. Upload .webp via room:<roomId> session bucket
  const webpBytes = Buffer.from("RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00", "latin1");
  const upRes = await fetch(
    `${baseUrl}/api/ui/attachments/upload?sessionId=${encodeURIComponent(`room:${created.room.id}`)}&name=ui-bug.webp&mime=image/webp`,
    {
      method: "POST",
      headers: { ...hdrs, "Content-Type": "image/webp" },
      body: webpBytes,
    }
  );
  assert.equal(upRes.status, 200);
  const uploaded = (await upRes.json()).attachment;
  assert.ok(uploaded?.id, "attachment upload still succeeds");

  // 2. Room HTTP routes stay disabled (404) in preview
  const badRes = await fetch(`${baseUrl}/api/ui/rooms/${encodeURIComponent(created.room.id)}/messages`, {
    method: "POST",
    headers: { ...hdrs, "Content-Type": "application/json" },
    body: JSON.stringify({
      content: "",
      attachments: [{ id: "att_0000000000000000", path: "C:\\Windows\\win.ini" }],
    }),
  });
  assert.equal(badRes.status, 404);

  const imgOnlyRes = await fetch(`${baseUrl}/api/ui/rooms/${encodeURIComponent(created.room.id)}/messages`, {
    method: "POST",
    headers: { ...hdrs, "Content-Type": "application/json" },
    body: JSON.stringify({
      content: "",
      senderAlias: "同力",
      attachments: [{ id: uploaded.id, path: "C:\\Windows\\win.ini" }],
    }),
  });
  assert.equal(imgOnlyRes.status, 404);

  const getDetailRes = await fetch(`${baseUrl}/api/ui/rooms/${encodeURIComponent(created.room.id)}`, {
    headers: hdrs,
  });
  assert.equal(getDetailRes.status, 404);
});

test("Mid-task room_post progress updates preserve distinct final reply while still deduplicating repeats and meta-acks", async (t) => {
  // 1. Unit checks for shouldSuppressTerminalPostAfterRoomPost
  const progressPost = [{ seq: 2, content: "正在排查 sub.quietphoenix.top 订阅分流规则与节点速度，稍候汇总。" }];
  assert.equal(
    shouldSuppressTerminalPostAfterRoomPost(
      "已查明原因并在订阅源上改好：Google Play CDN 域名此前落入香港组，现已统一归入美区组，请手动更新一次订阅。",
      progressPost
    ),
    false,
    "Distinct final answer after mid-task progress update must NOT be suppressed"
  );
  assert.equal(
    shouldSuppressTerminalPostAfterRoomPost(
      "已修复定时任务并已发送测试邮件给客户验证通过。",
      [{ seq: 3, content: "开始排查邮件定时任务。" }]
    ),
    false,
    "Normal business sentence mentioning sending email must NOT be mistaken for room_post meta-ack"
  );
  assert.equal(
    shouldSuppressTerminalPostAfterRoomPost("hello world!\n已在群聊 测试1 发送测试消息 seq: 2。", [
      { seq: 2, content: "hello world! Antigravity 在线，群聊测试正常。" },
    ]),
    true,
    "Meta-ack confirming room_post seq must be deduplicated"
  );
  assert.equal(
    shouldSuppressTerminalPostAfterRoomPost("已将最终修复结果发送到群聊。", [
      { seq: 4, content: "已查明原因并在订阅源上改好：将 6 个 Google Play CDN 域名归入美区组。" },
    ]),
    true,
    "Short Chinese confirmation after posting final answer via room_post must be deduplicated"
  );
  assert.equal(
    shouldSuppressTerminalPostAfterRoomPost(
      "已查明原因并在订阅源上改好：将 6 个 Google Play CDN 域名归入美区组。",
      [{ seq: 4, content: "已查明原因并在订阅源上改好：将 6 个 Google Play CDN 域名归入美区组。" }]
    ),
    true,
    "Exact duplicate of room_post content must be deduplicated"
  );
  assert.equal(
    shouldSuppressTerminalPostAfterRoomPost("Done.", progressPost),
    true,
    "Bare short completion ack after room_post must be deduplicated"
  );

  // 2. End-to-end room service flow: mid-task progress room_post + distinct final reply -> BOTH posted to room
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-progress-"));
  const repoDir = path.join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const delivered = [];
  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { SECRET_KEY: "gm-progress-secret", LOCAL_CONTROL_ROOTS: repoDir, ALLOW_AGENTS: "1" },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "hub"),
    defaultCwd: repoDir,
    getAllowedRoots: () => [repoDir],
    resolveAllowedCwd: async (p) => p || repoDir,
    providers: new Map([
      [
        "antigravity",
        createMockAgentProvider("antigravity", (p) => {
          delivered.push({ targetId: p.targetId || p.sessionId, text: p.message || p.prompt });
        }),
      ],
    ]),
  });
  const roomService = createRoomService({ config, agentHub: hub, enableScheduleTimer: false });
  hub.setRoomService(roomService);
  const registry = createToolRegistry({ config, auth, audit, agentHub: hub });
  t.after(async () => {
    roomService.close();
    await hub.close();
  });

  const { room } = roomService.createRoom({ title: "长任务进度测试", cwd: repoDir });
  roomService.bindExistingSessionMember(room.id, {
    alias: "antigravity",
    engine: "antigravity",
    sessionId: "cccc3333-3333-4333-8333-333333333333",
    role: "master",
  });

  const postRes = await roomService.postHumanMessage(room.id, {
    content: "你查一下梯子为啥下载慢 看着帮我搞定",
  });
  const taskId = postRes.dispatches[0].taskId;
  assert.ok(
    delivered[0].text.includes("brief progress updates"),
    "Task envelope must allow mid-task room_post progress updates"
  );

  // Mid-task progress update via room_post
  const midRes = await registry.callTool(
    {
      params: {
        name: "agent_notify",
        arguments: {
          action: "room_post",
          room_id: room.id,
          message: "收到，正在排查 sub.quietphoenix.top 订阅分流规则和节点速度，稍候汇报结果。",
        },
      },
    },
    { kind: "secret-key", caller: { id: "antigravity:mcp-sess-101", clientName: "antigravity" } }
  );
  assert.equal(midRes.isError, true, "MCP room_post must stay disabled in preview");
  assert.match(String(midRes.content?.[0]?.text || ""), /disabled/i);
  await roomService.postAgentMessage(room.id, {
    alias: "antigravity",
    content: "收到，正在排查 sub.quietphoenix.top 订阅分流规则和节点速度，稍候汇报结果。",
    source: "room_post",
    caller: { id: "antigravity:mcp-sess-101", clientName: "antigravity" },
  });

  // Final distinct conclusion when task finishes
  await hub.getOrUpdateResult({
    task_id: taskId,
    action: "complete",
    result_text: "已查明并改好：将 gvt1.com 等 6 个 Google Play CDN 域名统一归入美区策略组，客户端手动更新订阅即可生效。",
  });
  await new Promise((r) => setTimeout(r, 40));

  const detail = roomService.getRoomDetail(room.id);
  const agentMsgs = detail.messages.filter((m) => m.senderKind === "agent");
  assert.equal(
    agentMsgs.length,
    2,
    `Expected both progress note and final distinct answer in room, got ${agentMsgs.length}: ${JSON.stringify(agentMsgs.map((m) => m.content))}`
  );
  assert.match(agentMsgs[0].content, /正在排查 sub\.quietphoenix\.top/);
  assert.match(agentMsgs[1].content, /已查明并改好/);
  assert.equal(agentMsgs[1].meta?.terminalDeduped, undefined);

  // 3. Second turn: mid-task progress + final room_post + meta-ack -> 2 messages (progress + final), meta-ack deduplicated
  const postRes2 = await roomService.postHumanMessage(room.id, {
    content: "再帮我测一下延迟",
  });
  const taskId2 = postRes2.dispatches[0].taskId;
  await roomService.postAgentMessage(room.id, {
    alias: "antigravity",
    content: "开始测速...",
    source: "room_post",
    caller: { id: "antigravity:mcp-sess-101", clientName: "antigravity" },
  });
  await roomService.postAgentMessage(room.id, {
    alias: "antigravity",
    content: "测速完成：GCP-US 节点下载速度 60 MB/s，延迟 142ms。",
    source: "room_post",
    caller: { id: "antigravity:mcp-sess-101", clientName: "antigravity" },
  });
  await hub.getOrUpdateResult({
    task_id: taskId2,
    action: "complete",
    result_text: "已将测速结果发送到群聊。",
  });
  await new Promise((r) => setTimeout(r, 40));

  const agentMsgs2 = roomService.getRoomDetail(room.id).messages.filter((m) => m.senderKind === "agent");
  assert.equal(agentMsgs2.length, 4, "Meta-ack after final room_post must still be deduplicated");
  assert.equal(agentMsgs2[3].meta?.terminalDeduped, true);
  assert.match(agentMsgs2[3].content, /60 MB\/s/);
});


test("an older room approval task survives reopening and reaches the named worker once", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lmcp-room-receipt-"));
  const uiDb = openUiDb(path.join(dir, "cache.sqlite"));
  const tasks = new Map();
  const deliveries = [];
  let listener;
  const hub = {
    store: {
      getTask: (id) => tasks.get(id),
      onTaskUpdate(fn) { listener = fn; return () => { listener = null; }; },
    },
    async dispatchTask(args) {
      deliveries.push(args.engine);
      const task = { taskId: "task-" + deliveries.length, engine: args.engine, fromAgent: args.from_agent,
        sessionId: args.engine + "-session", status: "working" };
      tasks.set(task.taskId, task);
      return { task };
    },
  };
  const open = () => createRoomService({ uiDb, agentHub: hub, config: { state: { allowAgents: true, deviceId: "local" } },
    restoreLocalTasks: true, enableScheduleTimer: false, remoteTaskPollMs: 25 });
  let service = open();
  t.after(() => { service.close(); uiDb.close(); rmSync(dir, { recursive: true, force: true }); });
  const { room } = service.createRoom({ title: "Two replies", members: [
    { alias: "antigravity", engine: "antigravity", setAsMaster: true }, { alias: "codex", engine: "codex" },
  ] });
  await service.postHumanMessage(room.id, { content: "both please reply" });
  const first = tasks.get("task-1");
  Object.assign(first, { status: "input_required", inputRequests: { result_verification: { requestId: "check" } } });
  listener({ task: first });
  assert.equal(service.getRoomDetail(room.id).members.find(m => m.engine === "antigravity").status, "waiting");
  service.close();
  // Older databases only saved the member's task, session, and parent anchor.
  const master = uiDb.rooms.listMembers(room.id).find(m => m.engine === "antigravity");
  assert.ok(master.telemetry.roomDispatch);
  uiDb.rooms.updateMember(master.id, { telemetry: { roomDispatch: null } });
  assert.equal(uiDb.rooms.getMember(master.id).telemetry.roomDispatch, null);
  service = open();
  await new Promise(resolve => setTimeout(resolve, 80));
  let detail = service.getRoomDetail(room.id);
  let masterMember = detail.members.find(m => m.engine === "antigravity");
  assert.equal(masterMember.status, "waiting");
  assert.equal(masterMember.currentTaskId, first.taskId);
  assert.deepEqual(deliveries, ["antigravity"]);
  assert.equal(detail.messages.filter(m => m.kind === "result").length, 0);

  Object.assign(first, { status: "completed", result: { summary: "First reply. @codex please reply." } });
  listener({ task: first });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(deliveries, ["antigravity", "codex"]);
  const worker = tasks.get("task-2");
  // A result written by another store instance has no in-process event.
  for (const trg of service.repo.listTriggers(room.id)) service.updateTrigger(room.id, trg.id, { enabled: false });
  Object.assign(worker, { status: "completed", result: { summary: "Second reply." } });
  await new Promise(resolve => setTimeout(resolve, 100));
  detail = service.getRoomDetail(room.id);
  assert.equal(detail.room.status, "ready");
  assert.ok(detail.members.every(m => !m.currentTaskId));
  assert.deepEqual(detail.messages.filter(m => m.kind === "result").map(m => [m.senderEngine, m.parentSeq]), [["antigravity", 1], ["codex", 2]]);
  service.close(); service = open();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(deliveries, ["antigravity", "codex"]);
});

test("Antigravity only completes the native user turn carrying this room task's receipt", async (t) => {
  const brainDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-room-turn-"));
  t.after(() => rmSync(brainDir, { recursive: true, force: true }));
  const sessionId = "12aaa111-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const task = { taskId: "tsk_a123456789abcdef", sessionId, transport: "agentapi_connectrpc", fromAgent: "room:r:human", status: "working" };
  const dir = path.join(brainDir, sessionId, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  const adapter = createAntigravityAdapter({ brainDir, homeDir: brainDir, findActiveHub: () => null,
    execAgentApi: async () => ({ stdout: "{}", stderr: "" }) });
  const user = { source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE",
    content: `<USER_REQUEST>\n[LocalMCP room task ${task.taskId}]\nreply\n</USER_REQUEST>` };
  const final = { source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Done. @codex reply." };
  const steps = Array.from({ length: 28 }, () => ({ type: "RUN_COMMAND", status: "DONE" }));
  async function inspect(entries) {
    writeFileSync(path.join(dir, "transcript.jsonl"), entries.map(e => JSON.stringify(e)).join("\n") + "\n");
    return adapter.inspect(task);
  }
  const result = await inspect([user, ...steps, final]);
  assert.equal(result.status, "completed");
  assert.equal(result.result.summary, final.content);
  const stale = await inspect([user, final, { ...user, content: "another request" }, final]);
  assert.equal(stale.status, "input_required");
  assert.ok(stale.inputRequests.result_verification);
  const waiting = await inspect([user, { ...final, tool_calls: [{ id: "q", name: "ask_question", args: { question: "Continue?" } }] }]);
  assert.equal(waiting.status, "input_required");
  assert.ok(waiting.inputRequests.ask_question);
});

test("reopening a room preserves an approval wait until its exact task completes", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lmcp-room-wait-"));
  const uiDb = openUiDb(path.join(dir, "cache.sqlite"));
  const tasks = new Map();
  let listener;
  const hub = {
    store: {
      getTask: (id) => tasks.get(id),
      onTaskUpdate(fn) { listener = fn; return () => { listener = null; }; },
    },
    async dispatchTask(args) {
      const task = { taskId: "wait-" + (tasks.size + 1), engine: args.engine, fromAgent: args.from_agent,
        sessionId: args.engine + "-session", status: "working" };
      tasks.set(task.taskId, task);
      return { task };
    },
  };
  const open = () => createRoomService({ uiDb, agentHub: hub, config: { state: { allowAgents: true, deviceId: "local" } },
    restoreLocalTasks: true, enableScheduleTimer: false, remoteTaskPollMs: 25 });
  let service = open();
  t.after(() => { service.close(); uiDb.close(); rmSync(dir, { recursive: true, force: true }); });
  const { room } = service.createRoom({ title: "Approval wait", members: [
    { alias: "antigravity", engine: "antigravity", setAsMaster: true },
  ] });
  await service.postHumanMessage(room.id, { content: "wait for approval" });
  const task = tasks.get("wait-1");
  Object.assign(task, { status: "input_required", inputRequests: { approval: { requestId: "approval-1" } } });
  listener({ task });
  const waitingMember = service.getRoomDetail(room.id).members.find(member => member.engine === "antigravity");
  assert.equal(waitingMember.status, "waiting", JSON.stringify({ taskStatus: task.status, currentTaskId: waitingMember.currentTaskId, taskId: task.taskId }));
  service.close();

  service = open();
  await new Promise(resolve => setTimeout(resolve, 70));
  let detail = service.getRoomDetail(room.id);
  let agentMember = detail.members.find(member => member.engine === "antigravity");
  assert.equal(detail.room.status, "running");
  assert.equal(agentMember.status, "waiting", JSON.stringify({
    memberStatus: agentMember.status,
    hasCurrentTask: Boolean(agentMember.currentTaskId),
    hasRoomDispatch: Boolean(agentMember.telemetry?.roomDispatch),
    taskStatus: task.status,
  }));
  assert.equal(agentMember.currentTaskId, task.taskId);
  assert.equal(detail.messages.filter(message => message.kind === "result").length, 0);

  Object.assign(task, { status: "completed", result: { summary: "Approved and complete." } });
  listener({ task });
  await new Promise(resolve => setTimeout(resolve, 70));
  detail = service.getRoomDetail(room.id);
  agentMember = detail.members.find(member => member.engine === "antigravity");
  assert.equal(detail.room.status, "ready");
  assert.equal(agentMember.status, "ready");
  assert.equal(agentMember.currentTaskId, "");
  assert.equal(detail.messages.filter(message => message.kind === "result").length, 1);
});

test("completed and cancelled terminal tasks settle an idle arbitrating room", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lmcp-room-settle-"));
  const uiDb = openUiDb(path.join(dir, "cache.sqlite"));
  const tasks = new Map();
  const hub = {
    store: { getTask: (id) => tasks.get(id), onTaskUpdate: () => () => {} },
    async dispatchTask(args) {
      const task = { taskId: "settle-" + (tasks.size + 1), engine: args.engine, fromAgent: args.from_agent,
        sessionId: args.engine + "-session", status: "working" };
      tasks.set(task.taskId, task);
      return { task };
    },
  };
  const service = createRoomService({ uiDb, agentHub: hub, config: { state: { allowAgents: true, deviceId: "local" } },
    enableScheduleTimer: false });
  t.after(() => { service.close(); uiDb.close(); rmSync(dir, { recursive: true, force: true }); });
  const { room } = service.createRoom({ title: "Terminal status", members: [
    { alias: "antigravity", engine: "antigravity", setAsMaster: true },
  ] });

  await service.postHumanMessage(room.id, { content: "finish the first turn" });
  service.updateRoom(room.id, { status: "arbitrating" });
  const completed = tasks.get("settle-1");
  await service.handleTaskTerminal({ ...completed, status: "completed", result: { summary: "Done." } });
  assert.equal(service.getRoomDetail(room.id).room.status, "ready");

  await service.postHumanMessage(room.id, { content: "cancel the second turn" });
  service.updateRoom(room.id, { status: "arbitrating" });
  const cancelled = tasks.get("settle-2");
  await service.handleTaskTerminal({ ...cancelled, status: "cancelled" });
  assert.equal(service.getRoomDetail(room.id).room.status, "ready");
});
