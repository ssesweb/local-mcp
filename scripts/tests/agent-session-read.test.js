import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { buildServerInstructions } from "../../src/core/context-discovery.js";
import { buildMeshSkillFiles } from "../../src/core/mesh.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createPeerMcpGateway, classifyToolPermission } from "../../src/peers/mcp-gateway.js";
import { createPeerStore } from "../../src/peers/store.js";
import {
  parseSessionReadRef,
  extractCleanSessionMessages,
  isSessionDeepLinkRef,
} from "../../src/agents/session-read.js";

function makeTempConfig(overrides = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-session-read-"));
  const config = createRuntimeConfig({
    env: {
      ...process.env,
      LOCAL_MCP_DATA_DIR: tmpDir,
      LOCAL_MCP_AUDIT_DIR: path.join(tmpDir, "audit"),
      LOCAL_MCP_ARTIFACT_DIR: path.join(tmpDir, "artifacts"),
      LOCAL_MCP_ALLOWED_ROOTS: tmpDir,
      LOCAL_MCP_SECRET_KEY: "session-read-test-secret",
      ALLOW_AGENTS: "1",
      ...overrides,
    },
  });
  return { tmpDir, config };
}

test("parseSessionReadRef handles localmcp:// deep links, /remote/chat URLs, aliases, and bare UUIDs", () => {
  const deepLink =
    "localmcp://open?url=https%3A%2F%2Fappassets.androidplatform.net%2Fremote%2Fchat%2Fwin_94seu4y2hdpr%2Fcodex%2Fsession%2F01a28d39-6e99-7603-8519-b456d225d502";
  assert.equal(isSessionDeepLinkRef(deepLink), true);
  assert.deepEqual(parseSessionReadRef(deepLink), {
    raw: deepLink,
    kind: "deep_link",
    deviceId: "win_94seu4y2hdpr",
    engine: "codex",
    sessionId: "01a28d39-6e99-7603-8519-b456d225d502",
    sessionKey: "codex:01a28d39-6e99-7603-8519-b456d225d502",
  });

  const webUrl = "https://mcp-4060.localmcp.net/remote/chat/win_abc/antigravity/session/81327c65-2690-4403-9251-a2b9288f7c93";
  assert.equal(isSessionDeepLinkRef(webUrl), true);
  assert.equal(parseSessionReadRef(webUrl).deviceId, "win_abc");
  assert.equal(parseSessionReadRef(webUrl).engine, "antigravity");
  assert.equal(parseSessionReadRef(webUrl).sessionId, "81327c65-2690-4403-9251-a2b9288f7c93");

  const localRel = "/remote/chat/claude/session/sess-001";
  assert.equal(parseSessionReadRef(localRel).deviceId, "");
  assert.equal(parseSessionReadRef(localRel).sessionKey, "claude:sess-001");

  const aliasPrefix = parseSessionReadRef("ag:142ef5c5");
  assert.equal(aliasPrefix.kind, "qualified");
  assert.equal(aliasPrefix.engine, "antigravity");
  assert.equal(aliasPrefix.sessionId, "142ef5c5");
  assert.equal(aliasPrefix.sessionKey, "antigravity:142ef5c5");

  const bare = parseSessionReadRef("01a28d39-6e99-7603-8519-b456d225d502");
  assert.equal(bare.kind, "bare");
  assert.equal(bare.engine, "");
  assert.equal(bare.sessionId, "01a28d39-6e99-7603-8519-b456d225d502");
});

test("extractCleanSessionMessages filters tool noise, enforces limit and compact char budget", () => {
  const session = {
    hasOlder: false,
    timeline: [
      { seq: 1, kind: "user", text: "First question", time: "2026-12-19T08:00:00Z" },
      { seq: 2, kind: "process_group", text: "raw tool spam" },
      { seq: 3, kind: "tool", text: "tool stdout" },
      { seq: 4, kind: "assistant", text: "First answer", time: "2026-12-19T08:00:05Z" },
      { seq: 5, kind: "user", text: "A".repeat(900), time: "2026-12-19T08:01:00Z" },
      { seq: 6, kind: "thinking", text: "hidden thoughts" },
      { seq: 7, kind: "assistant", text: "B".repeat(900), time: "2026-12-19T08:01:10Z" },
    ],
  };

  const clean = extractCleanSessionMessages(session, { limit: 12, maxChars: 14000 });
  assert.equal(clean.returnedMessages, 4);
  assert.deepEqual(
    clean.messages.map((m) => m.role),
    ["user", "assistant", "user", "assistant"]
  );
  assert.equal(clean.hasMore, false);

  const budgeted = extractCleanSessionMessages(session, { limit: 12, maxChars: 1200, maxMessageChars: 950 });
  assert.equal(budgeted.budgetTruncated, true);
  assert.equal(budgeted.hasMore, true);
  assert.ok(budgeted.returnedMessages >= 1 && budgeted.returnedMessages < 4);
  assert.ok(budgeted.nextBefore > 1);
  assert.equal(budgeted.messages[budgeted.messages.length - 1].role, "assistant");
});

test("agent_notify(action=session_read) lazy-loads session reader, resolves prefixes/bare UUIDs, paginates, and handles errors", async () => {
  const { tmpDir, config } = makeTempConfig();
  try {
    const audit = createAuditLogger({ auditDir: config.state.auditDir });
    const auth = createAuthService({ config });

    let sessionCtlCalls = 0;
    const seenDetailCalls = [];
    const fakeSessions = [
      {
        id: "codex:01a28d39-6e99-7603-8519-b456d225d502",
        engine: "codex",
        sessionId: "01a28d39-6e99-7603-8519-b456d225d502",
        title: "Codex Test Session",
        cwd: tmpDir,
        project: "local-mcp",
        status: "ready",
        updatedAt: "2026-12-19T08:09:00Z",
        timeline: [
          { seq: 1, kind: "user", text: "hello codex" },
          { seq: 2, kind: "process_group", text: "noise" },
          { seq: 3, kind: "assistant", text: "hello user" },
          { seq: 4, kind: "user", text: "status?" },
          { seq: 5, kind: "assistant", text: "all green" },
        ],
      },
      {
        id: "antigravity:142ef5c5-1111-4444-8888-aaaaaaaaaaaa",
        engine: "antigravity",
        sessionId: "142ef5c5-1111-4444-8888-aaaaaaaaaaaa",
        title: "AG One",
        status: "ready",
        timeline: [{ seq: 1, kind: "user", text: "ag msg 1" }],
      },
      {
        id: "antigravity:142ef999-2222-4444-8888-bbbbbbbbbbbb",
        engine: "antigravity",
        sessionId: "142ef999-2222-4444-8888-bbbbbbbbbbbb",
        title: "AG Two",
        status: "ready",
        timeline: [{ seq: 1, kind: "user", text: "ag msg 2" }],
      },
    ];
    const byId = new Map(fakeSessions.map((s) => [s.id, s]));
    const fakeSessionCtl = {
      listSessions: () => ({ sessions: fakeSessions }),
      getSessionDetail: (key, opts = {}) => {
        seenDetailCalls.push({ key, opts });
        const found = byId.get(key);
        if (!found) return { session: null, unchanged: false };
        const before = Number(opts.before || 0);
        const tl = before > 0 ? found.timeline.filter((x) => x.seq < before) : found.timeline;
        return {
          unchanged: false,
          session: { ...found, timeline: tl, hasOlder: false },
        };
      },
    };
    const fakeHub = {
      async listAgents() {
        return { ok: true, engines: [], discoveredSessions: [] };
      },
    };

    const registry = createToolRegistry({
      config,
      auth,
      audit,
      getAgentHub: async () => fakeHub,
      getLoadedAgentHub: () => fakeHub,
      getSessionController: async () => {
        sessionCtlCalls += 1;
        return fakeSessionCtl;
      },
      portProxy: null,
      peerGateway: null,
    });

    const readAuthCtx = { kind: "secret-key", scope: "local.read" };
    const controlAuthCtx = { kind: "secret-key", scope: "local.control" };

    // Schema listing must NOT trigger lazy session controller
    const tools = registry.descriptorsFor(controlAuthCtx);
    assert.equal(sessionCtlCalls, 0);
    const notifyTool = tools.find((t) => t.name === "agent_notify");
    assert.ok(notifyTool);
    assert.ok(notifyTool.inputSchema.properties.action.enum.includes("session_read"));
    assert.ok(notifyTool.description.length <= 140);
    assert.ok(notifyTool.description.endsWith("."));
    assert.equal(notifyTool.description.slice(0, -1).includes("."), false);
    const authCtx = readAuthCtx;

    // 1. Bare UUID lookup succeeds with read-only auth
    const bareRes = await registry.callTool(
      {
        params: {
          name: "agent_notify",
          arguments: { action: "session_read", to_agent: "01a28d39-6e99-7603-8519-b456d225d502", limit: 2 },
        },
      },
      authCtx
    );
    assert.equal(bareRes.isError, undefined);
    const bareData = JSON.parse(bareRes.content[0].text);
    assert.equal(bareData.ok, true);
    assert.equal(bareData.session.id, "codex:01a28d39-6e99-7603-8519-b456d225d502");
    assert.equal(bareData.returnedMessages, 2);
    assert.equal(bareData.hasMore, true);
    assert.equal(bareData.nextBefore, "4");
    assert.deepEqual(
      bareData.messages.map((m) => m.text),
      ["status?", "all green"]
    );
    assert.equal(sessionCtlCalls, 1);

    // 2. Paginate older messages using anchor=nextBefore
    const olderRes = await registry.callTool(
      {
        params: {
          name: "agent_notify",
          arguments: {
            action: "session_read",
            to_agent: "codex:01a28d39-6e99-7603-8519-b456d225d502",
            anchor: bareData.nextBefore,
            limit: 10,
          },
        },
      },
      authCtx
    );
    const olderData = JSON.parse(olderRes.content[0].text);
    assert.equal(olderData.ok, true);
    assert.deepEqual(
      olderData.messages.map((m) => m.text),
      ["hello codex", "hello user"]
    );

    // 3. Unique alias prefix ag:142ef5c5 succeeds; ambiguous prefix ag:142ef returns AMBIGUOUS_SESSION
    const uniqRes = await registry.callTool(
      { params: { name: "agent_notify", arguments: { action: "session_read", to_agent: "ag:142ef5c5" } } },
      authCtx
    );
    const uniqData = JSON.parse(uniqRes.content[0].text);
    assert.equal(uniqData.ok, true);
    assert.equal(uniqData.session.title, "AG One");

    const ambRes = await registry.callTool(
      { params: { name: "agent_notify", arguments: { action: "session_read", to_agent: "ag:142ef" } } },
      authCtx
    );
    const ambData = JSON.parse(ambRes.content[0].text);
    assert.equal(ambData.ok, false);
    assert.equal(ambData.error, "AMBIGUOUS_SESSION");
    assert.equal(ambData.candidates.length, 2);

    // 4. Missing session returns SESSION_NOT_FOUND + nextStep
    const missRes = await registry.callTool(
      { params: { name: "agent_notify", arguments: { action: "session_read", to_agent: "codex:nonexistent-999" } } },
      authCtx
    );
    const missData = JSON.parse(missRes.content[0].text);
    assert.equal(missData.ok, false);
    assert.equal(missData.error, "SESSION_NOT_FOUND");
    assert.match(missData.nextStep, /agent_list/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("peerGateway allows session_read in readonly mode and forwards deep link <dev> to remote peer", async () => {
  assert.equal(classifyToolPermission("agent_notify", { action: "session_read" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("agent_notify", { action: "room_read" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("agent_notify", { action: "send" }).allowedInReadonly, false);

  const { tmpDir, config } = makeTempConfig();
  try {
    const selfDeviceId = config.state.deviceId;
    const peerStore = createPeerStore({ config });
    peerStore.upsertPeer({
      deviceId: "win_94seu4y2hdpr",
      alias: "work-pc",
      hostname: "work-pc",
      endpointUrl: "http://127.0.0.1:19999/mcp",
      secretKey: "peer-secret",
      permission: "readonly",
    });

    const forwarded = [];
    const transportAdapter = {
      listPeerLinkStates: () => ({
        win_94seu4y2hdpr: { connected: true, status: "online", tier: "lan", routeMode: "direct" },
      }),
      callTool: async (peer, payload) => {
        forwarded.push({ deviceId: peer.deviceId, payload });
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, remote: true, forwardedTo: peer.deviceId }) }],
        };
      },
    };

    const gateway = createPeerMcpGateway({ config, peerStore, transportAdapter });
    const deepLink =
      "localmcp://open?url=https%3A%2F%2Fappassets.androidplatform.net%2Fremote%2Fchat%2Fwin_94seu4y2hdpr%2Fcodex%2Fsession%2F01a28d39-6e99-7603-8519-b456d225d502";

    // Remote device deep link resolves to remote route with normalized to_agent
    const route = gateway.resolveCallRoute("agent_notify", { action: "session_read", to_agent: deepLink, limit: 10 });
    assert.equal(route.mode, "remote");
    assert.equal(route.peer.deviceId, "win_94seu4y2hdpr");
    assert.equal(route.cleanArgs.to_agent, "codex:01a28d39-6e99-7603-8519-b456d225d502");
    assert.equal(route.cleanArgs.engine, "codex");

    // Local device deep link resolves locally with normalized to_agent
    const localLink = `https://mcp.localmcp.net/remote/chat/${selfDeviceId}/codex/session/01a28d39-6e99-7603-8519-b456d225d502`;
    const localRoute = gateway.resolveCallRoute("agent_notify", { action: "session_read", to_agent: localLink });
    assert.equal(localRoute.mode, "local");
    assert.equal(localRoute.cleanArgs.to_agent, "codex:01a28d39-6e99-7603-8519-b456d225d502");

    // End-to-end registry call forwards to peerGateway
    const audit = createAuditLogger({ auditDir: config.state.auditDir });
    const auth = createAuthService({ config });
    const registry = createToolRegistry({
      config,
      auth,
      audit,
      peerGateway: gateway,
      portProxy: null,
    });
    const res = await registry.callTool(
      { params: { name: "agent_notify", arguments: { action: "session_read", to_agent: deepLink, limit: 8 } } },
      { kind: "secret-key", scope: "local.read" }
    );
    assert.equal(res.isError, undefined);
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].deviceId, "win_94seu4y2hdpr");
    assert.equal(forwarded[0].payload.name, "agent_notify");
    assert.equal(forwarded[0].payload.arguments.action, "session_read");
    assert.equal(forwarded[0].payload.arguments.to_agent, "codex:01a28d39-6e99-7603-8519-b456d225d502");
    assert.equal(forwarded[0].payload.arguments.limit, 8);

    // Conflicting explicit device vs deep link device returns CONFLICTING_DEVICE
    const conflictRoute = gateway.resolveCallRoute("agent_notify", {
      action: "session_read",
      device: selfDeviceId,
      to_agent: deepLink,
    });
    assert.equal(conflictRoute.mode, "error");
    assert.match(conflictRoute.errorResult.content[0].text, /Conflicting target device/);
    assert.equal(conflictRoute.errorResult.structuredContent?.code, "CONFLICTING_DEVICE");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("instructions, localmcp-mesh skill, and mesh.mjs read shortcut use soft guidance (not recommended, not hard ban)", async () => {
  const { tmpDir, config } = makeTempConfig({ UI_LANGUAGE: "zh" });
  try {
    config.state.uiLanguage = "zh";
    const zhInstr = buildServerInstructions({ config });
    assert.match(zhInstr, /session_read/);
    assert.match(zhInstr, /不建议/);
    assert.doesNotMatch(zhInstr, /禁止.*jsonl|严禁.*jsonl/i);

    config.state.uiLanguage = "en";
    const enInstr = buildServerInstructions({ config });
    assert.match(enInstr, /session_read/);
    assert.match(enInstr, /not recommended/i);

    config.state.uiLanguage = "ja";
    const jaInstr = buildServerInstructions({ config });
    assert.match(jaInstr, /session_read/);
    assert.match(jaInstr, /非推奨/);

    const zhFiles = buildMeshSkillFiles("zh", { skillDir: tmpDir });
    const zhSkill = zhFiles["SKILL.md"] || "";
    assert.match(zhSkill, /mesh\.mjs"? read <SESSION_OR_URL>/);
    assert.match(zhSkill, /不建议/);

    const enFiles = buildMeshSkillFiles("en", { skillDir: tmpDir });
    const enSkill = enFiles["SKILL.md"] || "";
    assert.match(enSkill, /mesh\.mjs"? read <SESSION_OR_URL>/);
    assert.match(enSkill, /not recommended/i);

    const jaFiles = buildMeshSkillFiles("ja", { skillDir: tmpDir });
    const jaSkill = jaFiles["SKILL.md"] || "";
    assert.match(jaSkill, /mesh\.mjs"? read <SESSION_OR_URL>/);
    assert.match(jaSkill, /非推奨/);

    // Verify rendered mesh.mjs script parses `read` subcommand into agent_notify(action=session_read)
    const scriptText = zhFiles["mesh.mjs"] || "";
    assert.match(scriptText, /case "read":/);
    assert.match(scriptText, /action:\s*"session_read"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
