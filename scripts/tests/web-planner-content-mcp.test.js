import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONTENT_SOURCE = readFileSync(
  path.join(REPO_ROOT, "extension", "src", "content", "google-ai-mode.js"),
  "utf8"
);

function createElement({ text = "", attrs = {} } = {}) {
  return {
    offsetWidth: 100,
    offsetHeight: 20,
    disabled: false,
    value: "",
    textContent: text,
    clicks: 0,
    _attrs: attrs,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
    },
    closest(selector) {
      return String(selector).includes("button") ? this : null;
    },
    dispatchEvent() {
      return true;
    },
    focus() {},
    click() {
      this.clicks += 1;
      this.onClick?.();
    },
  };
}

async function waitUntil(predicate, timeoutMs = 5000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("waitUntil timeout");
}

function createMcpHarness({ replies = ["最终回答"], toolsReply = null, callReply = null } = {}) {
  delete globalThis.__localMcpWebPlanner;
  const pageState = { bodyText: "google ai mode" };
  const blocks = [];
  let replyIndex = 0;
  const composer = createElement();
  const sendButton = createElement({ attrs: { "aria-label": "发送" } });
  sendButton.onClick = () => {
    const answer = replies[Math.min(replyIndex, replies.length - 1)] || "";
    replyIndex += 1;
    blocks.push(
      [
        "AI 模式针对“问题”的回复",
        answer,
        "AI 可能会出错，请注意核查 AI 回答",
        "跳至上一个提示",
        "AI 模式回答已准备就绪",
      ].join("\n")
    );
    pageState.bodyText = ["google ai mode", ...blocks].join("\n");
  };

  const documentListeners = new Map();
  const document = {
    title: "Google 搜索",
    body: {
      get innerText() {
        return pageState.bodyText;
      },
    },
    querySelectorAll(selector) {
      if (selector === "textarea") return [composer];
      if (selector === "button,[role=button]") return [sendButton];
      return [];
    },
    addEventListener(type, fn) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(fn);
    },
  };

  const sent = [];
  const runtimeMessageListeners = [];
  const chrome = {
    runtime: {
      connect: () => ({
        onMessage: { addListener: () => {} },
        postMessage: () => {},
      }),
      onMessage: {
        addListener: fn => runtimeMessageListeners.push(fn),
      },
      sendMessage: message => {
        sent.push(message);
        if (message?.type === "web-planner:mcp-tools") {
          return Promise.resolve(
            toolsReply || {
              ok: true,
              count: 1,
              toolsHash: "hash-1",
              tools: [
                {
                  name: "read_file",
                  description: "Read a file",
                  readOnly: true,
                  params: [{ name: "path", type: "string", required: true }],
                },
              ],
            }
          );
        }
        if (message?.type === "web-planner:mcp-call") {
          return Promise.resolve(
            callReply || {
              ok: true,
              result: { isError: false, text: "file body", chars: 9, truncated: false, spillPath: "" },
            }
          );
        }
        return Promise.resolve({ ok: true });
      },
    },
  };
  const location = { hostname: "veil.goog", href: "https://veil.goog/search?q=x" };
  const factory = new Function(
    "chrome",
    "document",
    "location",
    "getComputedStyle",
    "Event",
    `${CONTENT_SOURCE}\nreturn globalThis.__localMcpWebPlanner;`
  );
  const api = factory(chrome, document, location, () => ({ visibility: "visible" }), Event);

  function setConnected(connected) {
    for (const listener of runtimeMessageListeners) {
      listener({ type: "web-planner:state", connected, phase: connected ? "connected" : "disconnected" }, {}, () => {});
    }
  }

  function dispatchDocument(type, event) {
    for (const listener of documentListeners.get(type) || []) listener(event);
  }

  return { api, pageState, composer, sendButton, sent, setConnected, dispatchDocument };
}

test("web planner content mcp: tool catalog is compact text with required markers", () => {
  const h = createMcpHarness();
  const text = h.api.formatMcpToolCatalog([
    {
      name: "read_file",
      description: "Read a file",
      readOnly: true,
      params: [
        { name: "path", type: "string", required: true },
        { name: "startLine", type: "integer", required: false },
      ],
    },
  ]);
  assert.match(text, /read_file/);
  assert.match(text, /只读/);
  assert.match(text, /path\*:string/);
  assert.match(text, /startLine:integer/);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: first prompt stays inside the 30000-char textarea limit and uses attachments", () => {
  const h = createMcpHarness();
  const tools = [
    { name: "read_file", description: "Read a file", readOnly: true, params: [{ name: "path", type: "string", required: true }] },
  ];
  const normal = h.api.buildMcpFirstPrompt("读一下 a.txt", tools);
  assert.equal(normal.attachments.length, 0);
  assert.ok(normal.prompt.length <= 30000);
  assert.match(normal.prompt, /localmcp_call/);
  assert.match(normal.prompt, /用户问题：读一下 a.txt/);

  const huge = h.api.buildMcpFirstPrompt("x".repeat(40000), tools);
  assert.ok(huge.prompt.length <= 30000);
  assert.equal(huge.attachments.length, 1);
  assert.equal(huge.attachments[0].name, "localmcp-question.txt");
  assert.equal(huge.attachments[0].text.length, 40000);
  assert.match(huge.prompt, /localmcp-question\.txt/);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: parses localmcp_call / tools-call / bare JSON candidates", () => {
  const h = createMcpHarness();
  const names = new Set(["read_file", "search_files"]);
  assert.deepEqual(
    h.api.parseMcpToolCall('{"localmcp_call":{"name":"read_file","arguments":{"path":"a.txt"}}}', names),
    { name: "read_file", arguments: { path: "a.txt" } }
  );
  assert.deepEqual(
    h.api.parseMcpToolCall(
      '先看一下\n```json\n{"jsonrpc":"2.0","method":"tools/call","params":{"name":"search_files","arguments":{"query":"x"}}}\n```',
      names
    ),
    { name: "search_files", arguments: { query: "x" } }
  );
  assert.deepEqual(
    h.api.parseMcpToolCall('{"name":"read_file","arguments":{"path":"b.txt"}}', names),
    { name: "read_file", arguments: { path: "b.txt" } }
  );
  assert.equal(h.api.parseMcpToolCall('{"name":"unknown_tool","arguments":{}}', names), null);
  assert.equal(h.api.parseMcpToolCall("没有工具调用，只是普通回答", names), null);
  assert.deepEqual(
    h.api.parseMcpToolCall('说明 {"foo":1} 然后 {"localmcp_call":{"name":"read_file","arguments":{}}}', names),
    { name: "read_file", arguments: {} }
  );
  // Windows 路径单个反斜杠不是合法 JSON 转义：修复后仍能解析。
  assert.deepEqual(
    h.api.parseMcpToolCall(
      '{"localmcp_call":{"name":"read_file","arguments":{"path":"C:\\Users\\jackw\\note.txt"}}}',
      names
    ),
    { name: "read_file", arguments: { path: "C:\\Users\\jackw\\note.txt" } }
  );
  assert.equal(JSON.parse(h.api.repairLooseJsonEscapes('{"x":"a\\qb"}')).x, "a\\qb");
  assert.equal(
    JSON.parse(h.api.repairWindowsPathJsonEscapes('{"path":"C:\\Users\\jackw\\note.txt"}')).path,
    "C:\\Users\\jackw\\note.txt"
  );
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: runMcpTurn does tool call -> result re-injection -> final answer", async () => {
  const h = createMcpHarness({
    replies: ['{"localmcp_call":{"name":"read_file","arguments":{"path":"a.txt"}}}', "最终回答：文件内容是 file body"],
  });
  const result = await h.api.runMcpTurn("读一下 a.txt");
  assert.equal(result.ok, true);
  assert.equal(result.answer, "最终回答：文件内容是 file body");
  assert.equal(result.rounds, 1);

  assert.equal(h.sent[0].type, "web-planner:mcp-tools");
  assert.equal(h.sent[1].type, "web-planner:mcp-call");
  assert.equal(h.sent[1].name, "read_file");
  assert.deepEqual(h.sent[1].arguments, { path: "a.txt" });
  assert.equal(h.sendButton.clicks, 2);

  const state = h.api.getMcpState();
  assert.equal(state.phase, "done");
  assert.equal(state.round, 1);
  assert.equal(state.toolCount, 1);
  assert.equal(state.lastAnswer, "最终回答：文件内容是 file body");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: round budget stops after 3 tool rounds and marks exhaustion", async () => {
  const h = createMcpHarness({
    replies: ['{"localmcp_call":{"name":"read_file","arguments":{"path":"a.txt"}}}'],
  });
  const result = await h.api.runMcpTurn("一直读");
  assert.equal(result.ok, true);
  assert.equal(result.exhausted, true);
  assert.equal(result.rounds, 3);
  assert.equal(h.sent.filter(message => message.type === "web-planner:mcp-call").length, 3);
  assert.equal(h.sendButton.clicks, 4);
  assert.match(h.composer.value, /这是最后一轮工具结果/);
  assert.equal(h.api.getMcpState().lastError, "round_budget_exhausted");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: click interception only fires when enabled and connected", async () => {
  const h = createMcpHarness({ replies: ["直接回答"] });
  h.composer.value = "你好";

  let prevented = 0;
  const event = {
    target: h.sendButton,
    isTrusted: true,
    preventDefault() {
      prevented += 1;
    },
    stopPropagation() {},
    stopImmediatePropagation() {},
  };

  h.dispatchDocument("click", event);
  assert.equal(prevented, 0);
  assert.equal(h.sent.length, 0);

  h.api.setMcpEnabled(true);
  h.dispatchDocument("click", event);
  assert.equal(prevented, 0, "not connected yet, so no interception");

  h.setConnected(true);
  h.dispatchDocument("click", event);
  assert.equal(prevented, 1);
  await waitUntil(() => h.sent.some(message => message.type === "web-planner:mcp-tools"));
  await waitUntil(() => h.api.getMcpState().phase === "done");
  assert.match(h.composer.value, /localmcp_call/);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: stopMcpTurn is available while a turn is running", async () => {
  const h = createMcpHarness({ replies: ["直接回答"] });
  h.api.setMcpEnabled(true);
  h.setConnected(true);
  h.composer.value = "你好";
  h.dispatchDocument("click", {
    target: h.sendButton,
    isTrusted: true,
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  await waitUntil(() => h.api.getMcpState().phase !== "idle");
  const stopped = h.api.stopMcpTurn();
  assert.equal(stopped.ok, true);
  assert.equal(h.api.getMcpState().phase, "stopped");
  delete globalThis.__localMcpWebPlanner;
});
