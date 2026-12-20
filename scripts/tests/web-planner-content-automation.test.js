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

const ANSWER_BODY = [
  "AI 模式针对“请规划下一步”的回复",
  '{"op":"delegate","agent":"C","task":"读取 package.json","reason":"确认字段"}',
  "AI 可能会出错，请注意核查 AI 回答",
  "跳至上一个提示",
  "AI 模式回答已准备就绪",
].join("\n");

function createElement({ text = "", attrs = {} } = {}) {
  const element = {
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
    dispatchEvent() {
      return true;
    },
    focus() {},
    click() {
      this.clicks += 1;
      this.onClick?.();
    },
  };
  return element;
}

async function waitUntil(predicate, timeoutMs = 5000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("waitUntil timeout");
}

function createEditorHarness({ withComposer = true, withStarter = false, answerBody = ANSWER_BODY } = {}) {
  delete globalThis.__localMcpWebPlanner;
  const pageState = { bodyText: "google ai mode", composerInstalled: withComposer };
  const composer = createElement();
  const sendButton = createElement({ attrs: { "aria-label": "发送" } });
  sendButton.onClick = () => {
    pageState.bodyText = answerBody;
  };
  const starter = createElement({ text: "发起临时对话" });
  starter.onClick = () => {
    pageState.composerInstalled = true;
  };

  const sent = [];
  const document = {
    title: "Google 搜索",
    body: {
      get innerText() {
        return pageState.bodyText;
      },
    },
    querySelectorAll(selector) {
      if (selector === "textarea") return pageState.composerInstalled ? [composer] : [];
      if (selector === "button,[role=button]") {
        return withStarter ? [starter, sendButton] : [sendButton];
      }
      return [];
    },
  };
  const chrome = {
    runtime: {
      connect: () => ({
        onMessage: { addListener: () => {} },
        postMessage: () => {},
      }),
      onMessage: { addListener: () => {} },
      sendMessage: message => {
        sent.push(message);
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
  return { api, pageState, composer, sendButton, starter, sent };
}

test("web planner content automation: extracts the reply block from Google AI 模式 text", () => {
  const h = createEditorHarness();
  assert.equal(
    h.api.extractReplyFromBodyText(ANSWER_BODY),
    '{"op":"delegate","agent":"C","task":"读取 package.json","reason":"确认字段"}'
  );
  assert.equal(h.api.extractReplyFromBodyText("AI 模式针对“x”的回复\n跳至上一个提示\nAI 模式正在思考您的查询"), "");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content automation: fills the composer, clicks send and returns the JSON reply", async () => {
  const h = createEditorHarness();
  const prompt = {
    type: "web-planner:prompt",
    runId: "run-1",
    round: 1,
    prompt: "请规划下一步",
  };

  assert.equal(h.api.handleServerMessage(prompt), true);
  assert.equal(h.api.handleServerMessage(prompt), false, "duplicate prompt messages are ignored");
  await waitUntil(() => h.sent.length > 0);

  assert.equal(h.composer.value, "请规划下一步");
  assert.equal(h.sendButton.clicks, 1);
  assert.equal(h.sent[0].type, "web-planner:planner-reply");
  assert.equal(h.sent[0].runId, "run-1");
  assert.equal(h.sent[0].text, '{"op":"delegate","agent":"C","task":"读取 package.json","reason":"确认字段"}');
  assert.equal(h.api.getAutomationState().turns, 1);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content automation: opens a temporary chat when only the starter button exists", async () => {
  const h = createEditorHarness({ withComposer: false, withStarter: true });
  assert.equal(
    h.api.handleServerMessage({ type: "web-planner:prompt", runId: "run-2", round: 1, prompt: "请规划下一步" }),
    true
  );
  await waitUntil(() => h.sent.length > 0);
  assert.equal(h.starter.clicks, 1);
  assert.equal(h.sent[0].runId, "run-2");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content automation: invalid JSON replies are relayed for validation feedback", async () => {
  const invalid = [
    "AI 模式针对“请规划下一步”的回复",
    '{"op":"done","summary":"含 "引号" 的非法 JSON"}',
    "AI 可能会出错，请注意核查 AI 回答",
    "跳至上一个提示",
    "AI 模式回答已准备就绪",
  ].join("\n");
  const h = createEditorHarness({ answerBody: invalid });
  h.api.handleServerMessage({ type: "web-planner:prompt", runId: "run-3", round: 1, prompt: "请规划下一步" });
  await waitUntil(() => h.sent.length > 0, 10000);
  assert.equal(h.sent[0].type, "web-planner:planner-reply");
  assert.match(h.sent[0].text, /非法 JSON/);
  delete globalThis.__localMcpWebPlanner;
});

function createFileHarness() {
  delete globalThis.__localMcpWebPlanner;
  const pageState = { bodyText: "google ai mode" };
  const composer = createElement();
  const sendButton = createElement({ attrs: { "aria-label": "发送" } });
  const addFilesButton = createElement({ attrs: { "aria-label": "添加文件、工具并选择模型" } });
  let fileInput = null;
  let uploads = 0;

  addFilesButton.onClick = () => {
    fileInput = {
      accept: "",
      files: [],
      dispatchEvent() {
        uploads += 1;
        pageState.bodyText += "\n已将 1 项内容添加到输入上下文。";
        return true;
      },
    };
  };
  sendButton.onClick = () => {
    pageState.bodyText = [
      "AI 模式针对“请总结这份文件”的回复",
      "这是完整的文件回答全文",
      "AI 可能会出错，请注意核查 AI 回答",
      "跳至上一个提示",
      "AI 模式回答已准备就绪",
    ].join("\n");
  };

  const document = {
    title: "Google 搜索",
    body: {
      get innerText() {
        return pageState.bodyText;
      },
    },
    querySelectorAll(selector) {
      if (selector === "textarea") return [composer];
      if (selector === "button,[role=button]") return [addFilesButton, sendButton];
      if (selector === 'input[type="file"]') return fileInput ? [fileInput] : [];
      return [];
    },
  };
  const chrome = {
    runtime: {
      connect: () => ({ onMessage: { addListener: () => {} }, postMessage: () => {} }),
      onMessage: { addListener: () => {} },
      sendMessage: message => {
        sent.push(message);
        return Promise.resolve({ ok: true });
      },
    },
  };
  const sent = [];
  const location = { hostname: "www.google.com", href: "https://www.google.com/search?udm=50" };
  class FakeDataTransfer {
    constructor() {
      this.files = [];
      this.items = { add: file => this.files.push(file) };
    }
  }
  class FakeFile {
    constructor(parts, name, options) {
      this.name = name;
      this.type = options?.type || "";
      this.size = parts.join("").length;
    }
  }
  const factory = new Function(
    "chrome",
    "document",
    "location",
    "getComputedStyle",
    "Event",
    "DataTransfer",
    "File",
    `${CONTENT_SOURCE}\nreturn globalThis.__localMcpWebPlanner;`
  );
  const api = factory(
    chrome,
    document,
    location,
    () => ({ visibility: "visible" }),
    Event,
    FakeDataTransfer,
    FakeFile
  );
  return { api, pageState, composer, sendButton, addFilesButton, sent, getUploads: () => uploads, getFileInput: () => fileInput };
}

test("web planner content automation: file prompt uploads attachments via DataTransfer and returns the full reply", async () => {
  const h = createFileHarness();
  const message = {
    type: "web-planner:file-prompt",
    runId: "wpf-1",
    prompt: "请总结这份文件",
    attachments: [{ name: "notes.part1of2.txt", text: "file chunk text" }],
  };

  assert.equal(h.api.handleServerMessage(message), true);
  assert.equal(h.api.handleServerMessage(message), false, "duplicate file prompts are ignored");
  await waitUntil(() => h.sent.length > 0, 10000);

  assert.equal(h.getUploads(), 1);
  assert.equal(h.getFileInput().files.length, 1);
  assert.equal(h.getFileInput().files[0].name, "notes.part1of2.txt");
  assert.equal(h.composer.value, "请总结这份文件");
  assert.equal(h.sendButton.clicks, 1);
  assert.equal(h.sent[0].type, "web-planner:file-reply");
  assert.equal(h.sent[0].runId, "wpf-1");
  assert.equal(h.sent[0].ok, true);
  assert.equal(h.sent[0].text, "这是完整的文件回答全文");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content automation: an injected file failure retries with a fresh attempt key", async () => {
  const h = createFileHarness();
  const message = {
    type: "web-planner:file-prompt",
    runId: "wpf-2",
    prompt: "请总结这份文件",
    attachments: [{ name: "notes.part1of2.txt", text: "file chunk text" }],
  };

  assert.equal(h.api.injectFileFailure(1), 1);
  assert.equal(h.api.handleServerMessage(message), true);
  await waitUntil(() => h.sent.length > 0, 10000);
  assert.equal(h.sent[0].type, "web-planner:file-reply");
  assert.equal(h.sent[0].ok, false);
  assert.equal(h.sent[0].error, "injected_failure");

  const retry = { ...message, attempt: 2, retry: true };
  assert.equal(h.api.handleServerMessage(retry), true, "a retry prompt with the same text is not deduped");
  await waitUntil(() => h.sent.length > 1, 10000);
  assert.equal(h.sent[1].ok, true);
  assert.equal(h.sent[1].text, "这是完整的文件回答全文");
  delete globalThis.__localMcpWebPlanner;
});
