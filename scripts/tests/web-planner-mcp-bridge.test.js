import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import {
  compactMcpTool,
  createWebPlannerMcpBridge,
  mcpToolResultText,
  MCP_BRIDGE_LIMITS,
  truncateMcpResult,
  WEB_PLANNER_MCP_PROTOCOL,
} from "../../src/bridge/web-planner/mcp-bridge.js";
import {
  handleWebPlannerRequest,
  resetWebPlannerBridgeForTests,
} from "../../src/bridge/web-planner/http.js";

const DESCRIPTORS = [
  {
    name: "read_file",
    description: "Read a file by line range.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer" },
      },
      required: ["path"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "write_file",
    description: "Write a text file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
];

function createBridge(overrides = {}) {
  return createWebPlannerMcpBridge({
    descriptorsFor: () => DESCRIPTORS,
    callTool: async () => ({ content: [{ type: "text", text: "tool result" }] }),
    ...overrides,
  });
}

function makeRequest({ method = "GET", path = "/", body = null } = {}) {
  const req = Readable.from(body === null ? [] : [Buffer.from(JSON.stringify(body), "utf8")]);
  req.method = method;
  req.headers = { host: "127.0.0.1:20549" };
  req.socket = { remoteAddress: "127.0.0.1" };
  return req;
}

function makeResponse() {
  const out = { statusCode: 0, headers: {}, body: "" };
  return {
    writableEnded: false,
    destroyed: false,
    out,
    writeHead(statusCode, headers) {
      out.statusCode = statusCode;
      out.headers = headers || {};
      return this;
    },
    end(buffer) {
      out.body = Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer || "");
      this.writableEnded = true;
    },
  };
}

function loopbackAuth(overrides = {}) {
  return {
    isDirectLoopback: () => true,
    isLoopbackHostHeader: () => true,
    hasCrossSiteWebOrigin: () => false,
    ...overrides,
  };
}

test("web planner mcp bridge: compact catalog keeps name/description/params/readOnly", () => {
  const compact = compactMcpTool(DESCRIPTORS[0]);
  assert.equal(compact.name, "read_file");
  assert.equal(compact.readOnly, true);
  assert.equal(compact.description, "Read a file by line range.");
  assert.deepEqual(compact.params, [
    { name: "path", type: "string", required: true },
    { name: "startLine", type: "integer", required: false },
  ]);
  assert.equal(compactMcpTool(DESCRIPTORS[1]).readOnly, false);
});

test("web planner mcp bridge: listTools defaults to read-only and includeWrites adds write tools", () => {
  const bridge = createBridge();
  const readOnly = bridge.listTools();
  assert.equal(readOnly.ok, true);
  assert.equal(readOnly.protocol, WEB_PLANNER_MCP_PROTOCOL);
  assert.equal(readOnly.count, 1);
  assert.equal(readOnly.totalCount, 2);
  assert.equal(readOnly.readOnlyCount, 1);
  assert.equal(readOnly.tools[0].name, "read_file");
  assert.equal(typeof readOnly.toolsHash, "string");

  const all = bridge.listTools({ includeWrites: true });
  assert.equal(all.count, 2);
  assert.deepEqual(all.tools.map(tool => tool.name), ["read_file", "write_file"]);
});

test("web planner mcp bridge: callTool calls the shared registry path and normalizes text", async () => {
  const calls = [];
  const bridge = createBridge({
    callTool: async (name, args) => {
      calls.push({ name, args });
      return { content: [{ type: "text", text: "line one\nline two" }], structuredContent: { ok: true } };
    },
  });
  const out = await bridge.callTool("read_file", { path: "a.txt" }, { allowWrites: false });
  assert.equal(out.ok, true);
  assert.equal(out.result.isError, false);
  assert.equal(out.result.text, "line one\nline two");
  assert.equal(out.result.truncated, false);
  assert.deepEqual(calls, [{ name: "read_file", args: { path: "a.txt" } }]);
  assert.equal(bridge.status().stats.calls, 1);
});

test("web planner mcp bridge: write tools are blocked unless allowWrites is set", async () => {
  let calls = 0;
  const bridge = createBridge({
    callTool: async () => {
      calls += 1;
      return { content: [{ type: "text", text: "written" }] };
    },
  });
  const blocked = await bridge.callTool("write_file", { path: "a.txt", content: "x" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "write_tool_blocked");
  assert.equal(calls, 0);
  assert.equal(bridge.status().stats.blocked, 1);

  const allowed = await bridge.callTool("write_file", { path: "a.txt", content: "x" }, { allowWrites: true });
  assert.equal(allowed.ok, true);
  assert.equal(calls, 1);
});

test("web planner mcp bridge: unknown tool returns unknown_tool without calling", async () => {
  let calls = 0;
  const bridge = createBridge({
    callTool: async () => {
      calls += 1;
      return {};
    },
  });
  const out = await bridge.callTool("nope", {});
  assert.equal(out.ok, false);
  assert.equal(out.error, "unknown_tool");
  assert.equal(calls, 0);
});

test("web planner mcp bridge: long results are truncated and spilled to disk", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wp-mcp-spill-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const full = "abcdefghij".repeat(30);
  const bridge = createBridge({
    callTool: async () => ({ content: [{ type: "text", text: full }] }),
    spillDir: dir,
    maxResultChars: 25,
    now: () => 1234,
  });
  const out = await bridge.callTool("read_file", {});
  assert.equal(out.ok, true);
  assert.equal(out.result.truncated, true);
  assert.equal(out.result.chars, full.length);
  assert.ok(out.result.spillPath);
  assert.ok(out.result.text.startsWith("abcdefghij".repeat(2).slice(0, 25)));
  assert.match(out.result.text, /\[LocalMCP\] 工具结果共 300 字/);
  assert.equal(await readFile(out.result.spillPath, "utf8"), full);
  assert.equal(bridge.status().stats.lastCall.truncated, true);
});

test("web planner mcp bridge: error results and argument validation stay explicit", async () => {
  const bridge = createBridge({
    callTool: async () => ({ isError: true, content: [{ type: "text", text: "boom" }] }),
  });
  const out = await bridge.callTool("read_file", {});
  assert.equal(out.ok, true);
  assert.equal(out.result.isError, true);
  assert.equal(out.result.text, "boom");

  assert.equal((await bridge.callTool("", {})).error, "tool_name_required");
  assert.equal((await bridge.callTool("read_file", [])).error, "arguments_must_be_object");
});

test("web planner mcp bridge: trims text and falls back to structuredContent", () => {
  assert.equal(mcpToolResultText({ content: [{ type: "text", text: " a " }, { type: "text", text: "b " }] }), "a \nb");
  assert.equal(mcpToolResultText({ structuredContent: { ok: true } }), '{"ok":true}');
  assert.deepEqual(truncateMcpResult("short", 100), { text: "short", truncated: false, originalChars: 5 });
  assert.equal(MCP_BRIDGE_LIMITS.maxResultChars > 0, true);
});

test("web planner mcp bridge http: tools / call / status routes are loopback-only", async () => {
  resetWebPlannerBridgeForTests();
  const auth = loopbackAuth();
  const calls = [];
  const mcpBridge = createBridge({
    callTool: async (name, args) => {
      calls.push({ name, args });
      return { content: [{ type: "text", text: "hello from read_file" }] };
    },
  });

  const toolsRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    toolsRes,
    new URL("http://localhost/api/web-planner/mcp/tools"),
    { auth, mcpBridge }
  );
  assert.equal(toolsRes.out.statusCode, 200);
  const toolsBody = JSON.parse(toolsRes.out.body);
  assert.equal(toolsBody.ok, true);
  assert.equal(toolsBody.count, 1);
  assert.equal(toolsBody.tools[0].name, "read_file");

  const callRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({
      method: "POST",
      body: { name: "read_file", arguments: { path: "a.txt" } },
    }),
    callRes,
    new URL("http://localhost/api/web-planner/mcp/call"),
    { auth, mcpBridge }
  );
  assert.equal(callRes.out.statusCode, 200);
  const callBody = JSON.parse(callRes.out.body);
  assert.equal(callBody.ok, true);
  assert.equal(callBody.result.text, "hello from read_file");
  assert.deepEqual(calls, [{ name: "read_file", args: { path: "a.txt" } }]);

  const blockedRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { name: "write_file", arguments: { path: "a", content: "b" } } }),
    blockedRes,
    new URL("http://localhost/api/web-planner/mcp/call"),
    { auth, mcpBridge }
  );
  assert.equal(blockedRes.out.statusCode, 403);
  assert.equal(JSON.parse(blockedRes.out.body).error, "write_tool_blocked");

  const statusRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    statusRes,
    new URL("http://localhost/api/web-planner/mcp/status"),
    { auth, mcpBridge }
  );
  assert.equal(statusRes.out.statusCode, 200);
  assert.equal(JSON.parse(statusRes.out.body).readOnlyToolCount, 1);

  const unavailableRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    unavailableRes,
    new URL("http://localhost/api/web-planner/mcp/tools"),
    { auth }
  );
  assert.equal(unavailableRes.out.statusCode, 503);

  const forbiddenRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    forbiddenRes,
    new URL("http://localhost/api/web-planner/mcp/tools"),
    { auth: loopbackAuth({ isDirectLoopback: () => false }), mcpBridge }
  );
  assert.equal(forbiddenRes.out.statusCode, 403);
});
