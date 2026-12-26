import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCloudBootstrapHint,
  buildServerInstructions,
  GEMINI_CONTINUITY_INSTRUCTION,
  isGeminiCloudClient,
  readBuiltinBootstrapSkill,
} from "../src/core/context-discovery.js";
import { handleClassicStatelessRpc } from "../src/core/protocol.js";
import { createSystemTools } from "../src/tools/system.js";

const FORBIDDEN_CLIENT_INTERNAL_TOKENS = [
  "system:scheduled-actions",
  "schedules:create_one_off",
  "<SYSTEM_MESSAGE>",
  "<EPHEMERAL_MESSAGE>",
  "<USER_REQUEST>",
];

function makeMockConfig(overrides = {}) {
  return {
    state: {
      serverName: "LocalMCP Test",
      version: "0.3.0",
      platform: "linux",
      uiLanguage: "en",
      defaultShell: "bash",
      allowedRoots: ["/tmp"],
      guideFilePath: "",
      guideSourceMode: "",
      guideSourceFile: "",
      primarySkillDir: "/nonexistent-localmcp-test-skills",
      disabledSkills: [],
      pinnedSkills: [],
      allowAgents: true,
      geminiAutoReconnect: true,
      geminiCheckpointRelay: true,
      ...overrides,
    },
    getCapabilities() {
      return { agents: true };
    },
  };
}

test("isGeminiCloudClient matches Gemini Web/App and excludes CLI and non-Gemini clients", () => {
  assert.equal(isGeminiCloudClient({ clientInfo: { name: "Gemini Web" } }), true);
  assert.equal(isGeminiCloudClient({ clientInfo: { name: "google-gemini-app" } }), true);
  assert.equal(isGeminiCloudClient({ userAgent: "Mozilla/5.0 (compatible; Google-Agent)" }), true);

  assert.equal(isGeminiCloudClient({ clientInfo: { name: "gemini-cli" } }), false);
  assert.equal(isGeminiCloudClient({ clientInfo: { name: "Gemini CLI" } }), false);
  assert.equal(isGeminiCloudClient({ clientInfo: { name: "claude-code" } }), false);
  assert.equal(isGeminiCloudClient({ clientInfo: { name: "codex" } }), false);
  assert.equal(isGeminiCloudClient({ clientInfo: { name: "cursor" } }), false);
  assert.equal(isGeminiCloudClient({}), false);
});

test("buildServerInstructions injects continuity line only for Gemini cloud clients when enabled", () => {
  const cfg = makeMockConfig();

  const defaultInstr = buildServerInstructions({ config: cfg, guideRawOverride: "" });
  assert.equal(defaultInstr.includes(GEMINI_CONTINUITY_INSTRUCTION), false);

  const claudeInstr = buildServerInstructions({
    config: cfg,
    guideRawOverride: "",
    clientInfo: { name: "claude-code" },
  });
  assert.equal(claudeInstr.includes(GEMINI_CONTINUITY_INSTRUCTION), false);

  const geminiCliInstr = buildServerInstructions({
    config: cfg,
    guideRawOverride: "",
    clientInfo: { name: "gemini-cli" },
  });
  assert.equal(geminiCliInstr.includes(GEMINI_CONTINUITY_INSTRUCTION), false);

  const geminiWebInstr = buildServerInstructions({
    config: cfg,
    guideRawOverride: "",
    clientInfo: { name: "Gemini Web" },
  });
  assert.equal(geminiWebInstr.includes(GEMINI_CONTINUITY_INSTRUCTION), true);

  const disabledCfg = makeMockConfig({ geminiAutoReconnect: false, geminiCheckpointRelay: false });
  const disabledInstr = buildServerInstructions({
    config: disabledCfg,
    guideRawOverride: "",
    clientInfo: { name: "Gemini Web" },
  });
  assert.equal(disabledInstr.includes(GEMINI_CONTINUITY_INSTRUCTION), false);
});

test("buildCloudBootstrapHint respects feature flags and stays client-neutral", () => {
  const full = buildCloudBootstrapHint({
    serverName: "LocalMCP Mac",
    geminiAutoReconnect: true,
    geminiCheckpointRelay: true,
  });
  assert.equal(full.enabled, true);
  assert.equal(full.autoReconnect, true);
  assert.equal(full.checkpointRelay, true);
  assert.equal(full.maxHops, 3);
  assert.equal(full.maxOfflineRetries, 2);
  assert.match(full.instructions, /@LocalMCP Mac/);
  assert.match(full.instructions, /\.localmcp-checkpoint\.md/);

  for (const token of FORBIDDEN_CLIENT_INTERNAL_TOKENS) {
    assert.equal(full.instructions.includes(token), false, `unexpected internal token: ${token}`);
  }

  const reconnectOnly = buildCloudBootstrapHint({
    serverName: "LocalMCP Mac",
    geminiAutoReconnect: true,
    geminiCheckpointRelay: false,
  });
  assert.equal(reconnectOnly.enabled, true);
  assert.equal(reconnectOnly.autoReconnect, true);
  assert.equal(reconnectOnly.checkpointRelay, false);
  assert.equal(reconnectOnly.rules.length, 2);

  const disabled = buildCloudBootstrapHint({
    serverName: "LocalMCP Mac",
    geminiAutoReconnect: false,
    geminiCheckpointRelay: false,
  });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.rules.length, 0);
});

test("builtin skills/localmcp-bootstrap/SKILL.md covers both workflows and stays client-neutral", () => {
  const md = readBuiltinBootstrapSkill();
  assert.ok(md.length > 200, "SKILL.md should be non-empty");
  assert.match(md, /^---\s*\nname:\s*localmcp-bootstrap/m);
  assert.match(md, /Workflow 1/i);
  assert.match(md, /Workflow 2/i);
  assert.match(md, /502\/503/);
  assert.match(md, /\.localmcp-checkpoint\.md/);
  assert.match(md, />=\s*3/);
  assert.match(md, /<=\s*2/);
  assert.match(md, /3 relay hops/i);

  for (const token of FORBIDDEN_CLIENT_INTERNAL_TOKENS) {
    assert.equal(md.includes(token), false, `SKILL.md contains internal token: ${token}`);
  }
});

test("handleClassicStatelessRpc initialize forwards clientInfo/user-agent to getInstructions", async () => {
  const calls = [];
  const mockRegistry = {
    getInstructions(authContext, clientContext) {
      calls.push({ authContext, clientContext });
      return buildServerInstructions({
        config: makeMockConfig(),
        guideRawOverride: "",
        clientInfo: clientContext?.clientInfo || null,
        userAgent: clientContext?.userAgent || "",
      });
    },
  };

  async function runInit(clientInfo, userAgent = "") {
    let statusCode = 0;
    let bodyStr = "";
    const res = {
      writeHead(code) {
        statusCode = code;
      },
      end(chunk) {
        bodyStr = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
      },
    };
    const req = { headers: { accept: "application/json", "user-agent": userAgent } };
    const handled = await handleClassicStatelessRpc(
      req,
      res,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", clientInfo } },
      mockRegistry,
      { kind: "local" },
      { serverName: "LocalMCP Test", version: "0.3.0" }
    );
    assert.equal(handled, true);
    assert.equal(statusCode, 200);
    return JSON.parse(bodyStr);
  }

  const claudeResp = await runInit({ name: "claude-code", version: "1.0" });
  assert.equal(claudeResp.result.instructions.includes(GEMINI_CONTINUITY_INSTRUCTION), false);

  const geminiResp = await runInit({ name: "Gemini Web", version: "1.0" });
  assert.equal(geminiResp.result.instructions.includes(GEMINI_CONTINUITY_INSTRUCTION), true);
  assert.equal(calls.length, 2);
});

test("gemini_bootstrap tool returns structured hint and optional SKILL.md", async () => {
  const tools = createSystemTools({
    config: makeMockConfig({ serverName: "LocalMCP Studio" }),
    auth: { requireReadAuth() {} },
  });
  const tool = tools.find((t) => t.name === "gemini_bootstrap");
  assert.ok(tool, "gemini_bootstrap tool must be registered");

  const basic = await tool.handler({}, { authContext: { kind: "local" } });
  assert.equal(basic.structuredContent.enabled, true);
  assert.equal(basic.structuredContent.connectorDisplayName, "LocalMCP Studio");
  assert.equal(basic.structuredContent.skillMarkdown, undefined);

  const withSkill = await tool.handler({ includeSkill: true }, { authContext: { kind: "local" } });
  assert.match(withSkill.structuredContent.skillMarkdown, /localmcp-bootstrap/);
});
