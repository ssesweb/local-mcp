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

function createEditorHarness({ withComposer = true, withStarter = false } = {}) {
  delete globalThis.__localMcpWebPlanner;
  const pageState = { bodyText: "google ai mode", composerInstalled: withComposer };
  const composer = createElement();
  const sendButton = createElement({ attrs: { "aria-label": "发送" } });
  sendButton.onClick = () => {
    pageState.bodyText = ANSWER_BODY;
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
