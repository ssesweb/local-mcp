import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BACKGROUND_SOURCE = readFileSync(
  path.join(REPO_ROOT, "extension", "src", "background.js"),
  "utf8"
);

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(String(data));
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  emit(type, event = {}) {
    if (type === "open") this.readyState = 1;
    if (type === "close") this.readyState = 3;
    for (const fn of this.listeners.get(type) || []) fn(event);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const fn of this.listeners.get("close") || []) fn({});
  }
}
FakeWebSocket.instances = [];

async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

function createHarness({
  storage = {},
  fetchImpl = async () => {
    throw new Error("unexpected fetch");
  },
} = {}) {
  FakeWebSocket.instances = [];
  const store = { ...storage };
  const runtimeMessages = [];
  const timers = [];
  let timerId = 0;
  const listeners = { message: [], connect: [], alarm: [], installed: [], startup: [] };

  const chrome = {
    storage: {
      local: {
        async get(defaults) {
          return { ...defaults, ...store };
        },
        async set(patch) {
          Object.assign(store, patch);
        },
      },
    },
    runtime: {
      onMessage: { addListener: fn => listeners.message.push(fn) },
      onConnect: { addListener: fn => listeners.connect.push(fn) },
      onInstalled: { addListener: fn => listeners.installed.push(fn) },
      onStartup: { addListener: fn => listeners.startup.push(fn) },
      sendMessage: message => {
        runtimeMessages.push(message);
        return Promise.resolve();
      },
    },
    alarms: {
      create: () => {},
      onAlarm: { addListener: fn => listeners.alarm.push(fn) },
    },
  };

  const fakeSetTimeout = (fn, ms) => {
    timerId += 1;
    timers.push({ id: timerId, fn, ms });
    return timerId;
  };
  const fakeClearTimeout = id => {
    const index = timers.findIndex(item => item.id === id);
    if (index >= 0) timers.splice(index, 1);
  };

  const factory = new Function(
    "chrome",
    "WebSocket",
    "fetch",
    "setTimeout",
    "clearTimeout",
    `${BACKGROUND_SOURCE}\nreturn { connect, disconnect, pairWithCode, normalizeEndpoint, getStateSnapshot };`
  );

  return {
    api: factory(chrome, FakeWebSocket, fetchImpl, fakeSetTimeout, fakeClearTimeout),
    store,
    runtimeMessages,
    timers,
    listeners,
  };
}

test("web planner background accepts only loopback endpoints and 6-digit codes", async () => {
  let fetchCount = 0;
  const h = createHarness({
    fetchImpl: async () => {
      fetchCount += 1;
      return { ok: false, status: 400, json: async () => ({ ok: false, error: "invalid_or_expired_code" }) };
    },
  });

  assert.equal(h.api.normalizeEndpoint("http://127.0.0.1:20549/"), "http://127.0.0.1:20549");
  assert.equal(h.api.normalizeEndpoint("http://localhost:20549"), "http://localhost:20549");
  assert.equal(h.api.normalizeEndpoint("https://example.com"), "");
  assert.equal(h.api.normalizeEndpoint("http://10.0.0.2:20549"), "");
  assert.equal(h.api.normalizeEndpoint("not a url"), "");

  assert.equal((await h.api.pairWithCode("http://127.0.0.1:20549", "12345")).error, "code_invalid");
  assert.equal((await h.api.pairWithCode("http://10.0.0.2:20549", "123456")).error, "endpoint_invalid");
  assert.equal(fetchCount, 0);

  const failed = await h.api.pairWithCode("http://localhost:20549", "123456");
  assert.equal(failed.ok, false);
  assert.equal(failed.error, "invalid_or_expired_code");
  assert.equal(fetchCount, 1);
  assert.equal(h.store.webPlannerToken, undefined);
});

test("web planner background redeems the pairing code, stores the token and connects", async () => {
  const calls = [];
  const token = "a".repeat(64);
  const h = createHarness({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, token, expiresInMs: 300000 }),
      };
    },
  });

  const result = await h.api.pairWithCode("http://127.0.0.1:20549/", "123456");
  assert.equal(result.ok, true);
  assert.equal(result.phase, "connecting");
  assert.equal(result.expiresInMs, 300000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:20549/api/web-planner/pair/redeem");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), { code: "123456" });
  assert.equal(h.store.webPlannerEndpoint, "http://127.0.0.1:20549");
  assert.equal(h.store.webPlannerToken, token);

  const ws = FakeWebSocket.instances[0];
  assert.ok(ws);
  assert.equal(ws.url, `ws://127.0.0.1:20549/api/web-planner/ws?token=${token}`);
  ws.emit("open");
  assert.equal(h.api.getStateSnapshot().connected, true);
  assert.ok(
    h.runtimeMessages.some(message => message.type === "web-planner:state" && message.connected === true)
  );

  ws.emit("message", { data: JSON.stringify({ type: "hello" }) });
  assert.ok(h.runtimeMessages.some(message => message.type === "web-planner:server-message"));
});

test("web planner background broadcasts state to ports and schedules reconnects", async () => {
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
  });
  await flush();
  assert.equal(FakeWebSocket.instances.length, 1);
  const ws = FakeWebSocket.instances[0];
  assert.match(ws.url, /token=tok-123/);

  const posted = [];
  const port = {
    name: "localmcp-web-planner",
    onDisconnect: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    postMessage: message => posted.push(message),
  };
  h.listeners.connect[0](port);
  assert.ok(posted.some(message => message.type === "web-planner:state"));

  ws.emit("open");
  assert.equal(h.api.getStateSnapshot().phase, "connected");
  ws.emit("close");
  assert.equal(h.api.getStateSnapshot().connected, false);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 1000);

  h.timers[0].fn();
  await flush();
  assert.equal(FakeWebSocket.instances.length, 2);
});

test("web planner background exposes sync get-state and async pair/connect messages", async () => {
  const h = createHarness({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, token: "b".repeat(64), expiresInMs: 300000 }),
    }),
  });
  const onMessage = h.listeners.message[0];

  let state = null;
  onMessage({ type: "web-planner:get-state" }, {}, response => {
    state = response;
  });
  assert.equal(state.ok, true);
  assert.equal(state.connected, false);

  let pairReply = null;
  const keepAlive = onMessage(
    { type: "web-planner:pair", endpoint: "http://127.0.0.1:20549", code: "123456" },
    {},
    response => {
      pairReply = response;
    }
  );
  assert.equal(keepAlive, true);
  await flush();
  assert.equal(pairReply.ok, true);
  assert.equal(pairReply.phase, "connecting");

  let disconnectReply = null;
  onMessage({ type: "web-planner:disconnect" }, {}, response => {
    disconnectReply = response;
  });
  assert.equal(disconnectReply.ok, true);
  assert.equal(disconnectReply.connected, false);
});

test("web planner background caches prompts for new ports and relays planner replies over WS", async () => {
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
  });
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.emit("open");
  ws.emit("message", {
    data: JSON.stringify({ type: "web-planner:prompt", runId: "wp-1", prompt: "请规划", round: 1 }),
  });

  const posted = [];
  const port = {
    name: "localmcp-web-planner",
    onDisconnect: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    postMessage: message => posted.push(message),
  };
  h.listeners.connect[0](port);
  assert.ok(posted.some(message => message.type === "web-planner:prompt" && message.runId === "wp-1"));

  let reply = null;
  h.listeners.message[0](
    { type: "web-planner:planner-reply", runId: "wp-1", text: '{"op":"done","summary":"ok"}' },
    {},
    value => {
      reply = value;
    }
  );
  assert.equal(reply.ok, true);
  assert.deepEqual(JSON.parse(ws.sent[0]), {
    type: "web-planner:reply",
    runId: "wp-1",
    text: '{"op":"done","summary":"ok"}',
  });
});

test("web planner background start-run sends web-planner:create-run over the WS", async () => {
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
  });
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.emit("open");

  let reply = null;
  h.listeners.message[0]({ type: "web-planner:start-run", goal: "确认 name" }, {}, value => {
    reply = value;
  });
  assert.equal(reply.ok, true);
  assert.deepEqual(JSON.parse(ws.sent[0]), {
    type: "web-planner:create-run",
    goal: "确认 name",
  });
});

test("web planner background start-file-run sends web-planner:create-file-run over the WS", async () => {
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
  });
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.emit("open");

  let reply = null;
  h.listeners.message[0](
    {
      type: "web-planner:start-file-run",
      prompt: " 总结这份文件 ",
      inputPath: " C:\\notes\\a.txt ",
      outputPath: " C:\\notes\\out.md ",
    },
    {},
    value => {
      reply = value;
    }
  );
  assert.equal(reply.ok, true);
  assert.deepEqual(JSON.parse(ws.sent[0]), {
    type: "web-planner:create-file-run",
    prompt: "总结这份文件",
    inputPath: "C:\\notes\\a.txt",
    outputPath: "C:\\notes\\out.md",
  });

  let missingPrompt = null;
  h.listeners.message[0](
    { type: "web-planner:start-file-run", prompt: "  ", inputPath: "C:\\notes\\a.txt" },
    {},
    value => {
      missingPrompt = value;
    }
  );
  assert.equal(missingPrompt.ok, false);
  assert.equal(missingPrompt.error, "prompt_required");

  let missingInput = null;
  h.listeners.message[0](
    { type: "web-planner:start-file-run", prompt: "总结", inputPath: "  " },
    {},
    value => {
      missingInput = value;
    }
  );
  assert.equal(missingInput.ok, false);
  assert.equal(missingInput.error, "input_path_required");
});

test("web planner background retry-file-run posts to the file run retry endpoint", async () => {
  const calls = [];
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          state: { runId: "wpf-1", status: "awaiting_reply", attempt: 3 },
        }),
      };
    },
  });
  await flush();

  let reply = null;
  h.listeners.message[0]({ type: "web-planner:retry-file-run", runId: "wpf-1" }, {}, value => {
    reply = value;
  });
  await flush();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:20549/api/web-planner/file-runs/wpf-1/retry");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(reply.ok, true);
  assert.equal(reply.state.status, "awaiting_reply");
  assert.equal(reply.state.attempt, 3);
});

test("web planner background retry-file-run reports HTTP errors and requires a run id", async () => {
  let calls = 0;
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 400, json: async () => ({ ok: false, errorCode: "RUN_NOT_RETRYABLE" }) };
    },
  });
  await flush();

  let empty = null;
  h.listeners.message[0]({ type: "web-planner:retry-file-run", runId: "  " }, {}, value => {
    empty = value;
  });
  await flush();
  assert.equal(empty.ok, false);
  assert.equal(empty.error, "run_id_required");
  assert.equal(calls, 0);

  let reply = null;
  h.listeners.message[0]({ type: "web-planner:retry-file-run", runId: "wpf-1" }, {}, value => {
    reply = value;
  });
  await flush();
  assert.equal(reply.ok, false);
  assert.equal(reply.error, "RUN_NOT_RETRYABLE");
});

test("web planner background stop-file-run posts to the file run stop endpoint", async () => {
  const calls = [];
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, state: { runId: "wpf-1", status: "stopped", attempt: 1 } }),
      };
    },
  });
  await flush();

  let reply = null;
  h.listeners.message[0]({ type: "web-planner:stop-file-run", runId: "wpf-1" }, {}, value => {
    reply = value;
  });
  await flush();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:20549/api/web-planner/file-runs/wpf-1/stop");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(reply.ok, true);
  assert.equal(reply.state.status, "stopped");
});

test("web planner background stop-all-file-runs posts to the file run stop-all endpoint", async () => {
  const calls = [];
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, stopped: ["wpf-1", "wpf-2"] }),
      };
    },
  });
  await flush();

  let reply = null;
  h.listeners.message[0]({ type: "web-planner:stop-all-file-runs" }, {}, value => {
    reply = value;
  });
  await flush();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:20549/api/web-planner/file-runs/stop-all");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.stopped, ["wpf-1", "wpf-2"]);
});

test("web planner background caches file prompts and relays file replies over the WS", async () => {
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
  });
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.emit("open");
  ws.emit("message", {
    data: JSON.stringify({
      type: "web-planner:file-prompt",
      runId: "wpf-1",
      prompt: "总结文件",
      attachments: [{ name: "notes.txt", text: "hello" }],
    }),
  });

  const posted = [];
  const port = {
    name: "localmcp-web-planner",
    onDisconnect: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    postMessage: message => posted.push(message),
  };
  h.listeners.connect[0](port);
  assert.ok(posted.some(message => message.type === "web-planner:file-prompt" && message.runId === "wpf-1"));

  let reply = null;
  h.listeners.message[0](
    { type: "web-planner:file-reply", runId: "wpf-1", ok: true, text: "完整回复" },
    {},
    value => {
      reply = value;
    }
  );
  assert.equal(reply.ok, true);
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), {
    type: "web-planner:file-reply",
    runId: "wpf-1",
    ok: true,
    text: "完整回复",
    error: "",
  });

  ws.emit("message", { data: JSON.stringify({ type: "web-planner:file-state", runId: "wpf-1", status: "done" }) });
  const postedAfter = [];
  h.listeners.connect[0]({ ...port, postMessage: message => postedAfter.push(message) });
  assert.ok(!postedAfter.some(message => message.type === "web-planner:file-prompt"));
});

test("web planner background mcp-tools fetches the loopback catalog without writes by default", async () => {
  const calls = [];
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, count: 1, tools: [{ name: "read_file", readOnly: true }], toolsHash: "h" }),
      };
    },
  });
  await flush();

  let reply = null;
  h.listeners.message[0]({ type: "web-planner:mcp-tools" }, {}, value => {
    reply = value;
  });
  await flush();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:20549/api/web-planner/mcp/tools");
  assert.equal(reply.ok, true);
  assert.equal(reply.count, 1);
  assert.equal(reply.tools[0].name, "read_file");
});

test("web planner background mcp-tools honours the write-tool opt-in and mcp-call posts arguments", async () => {
  const calls = [];
  const h = createHarness({
    storage: {
      webPlannerEndpoint: "http://127.0.0.1:20549",
      webPlannerToken: "tok-123",
      webPlannerMcpWrites: true,
    },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return { ok: true, status: 200, json: async () => ({ ok: true, count: 2, tools: [] }) };
    },
  });
  await flush();

  h.listeners.message[0]({ type: "web-planner:mcp-tools" }, {}, () => {});
  await flush();
  assert.equal(calls[0].url, "http://127.0.0.1:20549/api/web-planner/mcp/tools?writes=1");

  let reply = null;
  h.listeners.message[0](
    { type: "web-planner:mcp-call", name: "read_file", arguments: { path: "a.txt" } },
    {},
    value => {
      reply = value;
    }
  );
  await flush();

  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "http://127.0.0.1:20549/api/web-planner/mcp/call");
  assert.equal(calls[1].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    name: "read_file",
    arguments: { path: "a.txt" },
    allowWrites: true,
  });
  assert.equal(reply.ok, true);
});

test("web planner background mcp-call validates input and reports HTTP errors", async () => {
  let calls = 0;
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 403, json: async () => ({ ok: false, error: "write_tool_blocked" }) };
    },
  });
  await flush();

  let missing = null;
  h.listeners.message[0]({ type: "web-planner:mcp-call", name: " ", arguments: {} }, {}, value => {
    missing = value;
  });
  await flush();
  assert.equal(missing.ok, false);
  assert.equal(missing.error, "tool_name_required");
  assert.equal(calls, 0);

  let blocked = null;
  h.listeners.message[0]({ type: "web-planner:mcp-call", name: "write_file", arguments: {} }, {}, value => {
    blocked = value;
  });
  await flush();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "write_tool_blocked");
  assert.equal(calls, 1);
});

test("web planner background mcp-status fetches the status endpoint", async () => {
  const calls = [];
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
    fetchImpl: async url => {
      calls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ ok: true, readOnlyToolCount: 9, totalToolCount: 29 }) };
    },
  });
  await flush();
  let reply = null;
  h.listeners.message[0]({ type: "web-planner:mcp-status" }, {}, value => {
    reply = value;
  });
  await flush();
  assert.equal(calls[0], "http://127.0.0.1:20549/api/web-planner/mcp/status");
  assert.equal(reply.readOnlyToolCount, 9);
});
