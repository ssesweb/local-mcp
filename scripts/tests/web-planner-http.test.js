import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

import {
  broadcastWebPlannerRunResult,
  getWebPlannerBridgeState,
  handleWebPlannerRequest,
  resetWebPlannerBridgeForTests,
} from "../../src/bridge/web-planner/http.js";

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

test("web planner http: pair issue -> redeem -> verify -> one-time code", async () => {
  resetWebPlannerBridgeForTests();
  const auth = loopbackAuth();

  const issueRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", path: "/api/web-planner/pair/issue" }),
    issueRes,
    new URL("http://localhost/api/web-planner/pair/issue"),
    { auth }
  );
  const issue = JSON.parse(issueRes.out.body);
  assert.equal(issueRes.out.statusCode, 200);
  assert.equal(issue.ok, true);
  assert.match(issue.code, /^\d{6}$/);

  const redeemRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { code: issue.code } }),
    redeemRes,
    new URL("http://localhost/api/web-planner/pair/redeem"),
    { auth }
  );
  const redeemed = JSON.parse(redeemRes.out.body);
  assert.equal(redeemRes.out.statusCode, 200);
  assert.match(redeemed.token, /^[0-9a-f]{64}$/);

  const verifyRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    verifyRes,
    new URL(`http://localhost/api/web-planner/pair/verify?token=${redeemed.token}`),
    { auth }
  );
  assert.equal(JSON.parse(verifyRes.out.body).valid, true);

  const reuseRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { code: issue.code } }),
    reuseRes,
    new URL("http://localhost/api/web-planner/pair/redeem"),
    { auth }
  );
  assert.equal(reuseRes.out.statusCode, 400);
  assert.equal(JSON.parse(reuseRes.out.body).error, "invalid_or_expired_code");
});

test("web planner http: rejects non-loopback requests and unknown paths", async () => {
  resetWebPlannerBridgeForTests();
  const blocked = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    blocked,
    new URL("http://localhost/api/web-planner/status"),
    { auth: loopbackAuth({ isDirectLoopback: () => false }) }
  );
  assert.equal(blocked.out.statusCode, 403);
  assert.equal(JSON.parse(blocked.out.body).error, "loopback_only");

  const missing = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    missing,
    new URL("http://localhost/api/web-planner/nope"),
    { auth: loopbackAuth() }
  );
  assert.equal(missing.out.statusCode, 404);
});

test("web planner http: run routes bind to the orchestrator (create/reply/result/stop)", async () => {
  resetWebPlannerBridgeForTests();
  const calls = [];
  const orchestrator = {
    listRuns: () => [{ runId: "wp-1", status: "awaiting_plan" }],
    createRun: input => {
      calls.push(["createRun", input]);
      return { ok: true, runId: "wp-1", prompt: "prompt-1", state: { runId: "wp-1" } };
    },
    getRun: id => (id === "wp-1" ? { runId: "wp-1", status: "awaiting_plan" } : null),
    handleReply: async (id, text) => {
      calls.push(["handleReply", id, text]);
      return { ok: true, kind: "delegate", taskId: "task-1" };
    },
    answerUser: (id, answer) => {
      calls.push(["answerUser", id, answer]);
      return { ok: true, prompt: "prompt-answer", state: { runId: id, status: "awaiting_plan" } };
    },
    completeDelegate: (id, result) => {
      calls.push(["completeDelegate", id, result]);
      return { ok: true, prompt: "prompt-2" };
    },
    stop: async (id, reason) => {
      calls.push(["stop", id, reason]);
      return { ok: true, state: { runId: id, status: "stopped" } };
    },
    stopAll: async reason => {
      calls.push(["stopAll", reason]);
      return { ok: true, stopped: ["wp-1"] };
    },
  };
  const auth = loopbackAuth();

  const listRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    listRes,
    new URL("http://localhost/api/web-planner/runs"),
    { auth, orchestrator }
  );
  assert.equal(listRes.out.statusCode, 200);
  assert.equal(JSON.parse(listRes.out.body).runs.length, 1);

  const createRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { goal: "确认 package.json 的 name", maxRounds: 3 } }),
    createRes,
    new URL("http://localhost/api/web-planner/runs"),
    { auth, orchestrator }
  );
  assert.equal(createRes.out.statusCode, 200);
  assert.equal(JSON.parse(createRes.out.body).prompt, "prompt-1");
  assert.deepEqual(calls.find(call => call[0] === "createRun")[1], {
    goal: "确认 package.json 的 name",
    aliases: undefined,
    maxRounds: 3,
  });

  const replyRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { text: '{"op":"done","summary":"ok"}' } }),
    replyRes,
    new URL("http://localhost/api/web-planner/runs/wp-1/reply"),
    { auth, orchestrator }
  );
  assert.equal(JSON.parse(replyRes.out.body).kind, "delegate");

  const resultRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { ok: true, summary: "done" } }),
    resultRes,
    new URL("http://localhost/api/web-planner/runs/wp-1/result"),
    { auth, orchestrator }
  );
  assert.equal(JSON.parse(resultRes.out.body).prompt, "prompt-2");

  const answerRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { answer: "package.json" } }),
    answerRes,
    new URL("http://localhost/api/web-planner/runs/wp-1/answer"),
    { auth, orchestrator }
  );
  assert.equal(answerRes.out.statusCode, 200);
  assert.equal(JSON.parse(answerRes.out.body).prompt, "prompt-answer");
  assert.deepEqual(calls.find(call => call[0] === "answerUser"), ["answerUser", "wp-1", "package.json"]);

  const emptyAnswerRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { answer: "   " } }),
    emptyAnswerRes,
    new URL("http://localhost/api/web-planner/runs/wp-1/answer"),
    { auth, orchestrator }
  );
  assert.equal(emptyAnswerRes.out.statusCode, 400);
  assert.equal(JSON.parse(emptyAnswerRes.out.body).error, "answer_required");

  const stopRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { reason: "user_stop" } }),
    stopRes,
    new URL("http://localhost/api/web-planner/runs/wp-1/stop"),
    { auth, orchestrator }
  );
  assert.equal(JSON.parse(stopRes.out.body).state.status, "stopped");

  const unavailable = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    unavailable,
    new URL("http://localhost/api/web-planner/runs"),
    { auth }
  );
  assert.equal(unavailable.out.statusCode, 503);
  assert.equal(JSON.parse(unavailable.out.body).error, "orchestrator_unavailable");
});

test("web planner http: prompt broadcasts persist for reconnects and clear after a reply", () => {
  resetWebPlannerBridgeForTests();
  const bridge = getWebPlannerBridgeState();
  const sent = [];
  bridge.sockets.add({ sendText: text => sent.push(JSON.parse(text)) });

  broadcastWebPlannerRunResult({
    ok: true,
    runId: "wp-1",
    prompt: "第一轮 prompt",
    state: { runId: "wp-1", status: "awaiting_plan", round: 1 },
  });
  assert.equal(bridge.pendingPrompts.get("wp-1").prompt, "第一轮 prompt");
  assert.equal(sent.at(-1).type, "web-planner:prompt");
  assert.equal(sent.at(-1).round, 1);

  broadcastWebPlannerRunResult({
    ok: true,
    kind: "delegate",
    taskId: "task-1",
    state: { runId: "wp-1", status: "executing", round: 1 },
  });
  assert.equal(bridge.pendingPrompts.has("wp-1"), false);
  assert.equal(sent.at(-1).type, "web-planner:run-state");
  assert.equal(sent.at(-1).status, "executing");

  broadcastWebPlannerRunResult({
    ok: false,
    errorCode: "INVALID_JSON",
    feedback: "请重新只输出一个合法的 JSON 对象",
    state: { runId: "wp-1", status: "awaiting_plan", round: 1 },
  });
  assert.equal(sent.at(-1).type, "web-planner:prompt");
  assert.equal(sent.at(-1).retry, true);
  assert.equal(bridge.pendingPrompts.get("wp-1").prompt, "请重新只输出一个合法的 JSON 对象");
});

test("web planner http: file-run routes bind to the file bridge", async () => {
  resetWebPlannerBridgeForTests();
  const calls = [];
  const fileBridge = {
    listRuns: () => [{ runId: "wpf-1", status: "awaiting_reply" }],
    createRun: async body => {
      calls.push(["createRun", body]);
      return { ok: true, runId: "wpf-1", state: { runId: "wpf-1", status: "awaiting_reply" } };
    },
    getRun: runId => (runId === "wpf-1" ? { runId: "wpf-1", status: "awaiting_reply" } : null),
    stop: (runId, reason) => {
      calls.push(["stop", runId, reason]);
      return { ok: true, state: { runId, status: "stopped" } };
    },
    retry: runId => {
      calls.push(["retry", runId]);
      return { ok: true, state: { runId, status: "awaiting_reply", attempt: 2 } };
    },
    stopAll: reason => {
      calls.push(["stopAll", reason]);
      return { ok: true, stopped: ["wpf-1"] };
    },
  };
  const auth = loopbackAuth();

  const createRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { prompt: "总结", inputPath: "a.txt", outputPath: "out.md" } }),
    createRes,
    new URL("http://localhost/api/web-planner/file-runs"),
    { auth, fileBridge }
  );
  assert.equal(createRes.out.statusCode, 200);
  assert.deepEqual(calls[0], [
    "createRun",
    { prompt: "总结", inputPath: "a.txt", outputPath: "out.md" },
  ]);

  const listRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    listRes,
    new URL("http://localhost/api/web-planner/file-runs"),
    { auth, fileBridge }
  );
  assert.equal(JSON.parse(listRes.out.body).runs.length, 1);

  const getRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    getRes,
    new URL("http://localhost/api/web-planner/file-runs/wpf-1"),
    { auth, fileBridge }
  );
  assert.equal(JSON.parse(getRes.out.body).state.status, "awaiting_reply");

  const stopRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: {} }),
    stopRes,
    new URL("http://localhost/api/web-planner/file-runs/wpf-1/stop"),
    { auth, fileBridge }
  );
  assert.equal(JSON.parse(stopRes.out.body).state.status, "stopped");
  assert.deepEqual(calls[1], ["stop", "wpf-1", "user_stop"]);

  const retryRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: {} }),
    retryRes,
    new URL("http://localhost/api/web-planner/file-runs/wpf-1/retry"),
    { auth, fileBridge }
  );
  assert.equal(retryRes.out.statusCode, 200);
  assert.equal(JSON.parse(retryRes.out.body).state.attempt, 2);
  assert.deepEqual(calls.at(-1), ["retry", "wpf-1"]);

  const stopAllRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { reason: "user_stop" } }),
    stopAllRes,
    new URL("http://localhost/api/web-planner/file-runs/stop-all"),
    { auth, fileBridge }
  );
  assert.equal(stopAllRes.out.statusCode, 200);
  assert.deepEqual(JSON.parse(stopAllRes.out.body).stopped, ["wpf-1"]);
  assert.deepEqual(calls.at(-1), ["stopAll", "user_stop"]);

  const missingRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    missingRes,
    new URL("http://localhost/api/web-planner/file-runs/wpf-9"),
    { auth, fileBridge }
  );
  assert.equal(missingRes.out.statusCode, 404);

  const noBridge = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { prompt: "x" } }),
    noBridge,
    new URL("http://localhost/api/web-planner/file-runs"),
    { auth }
  );
  assert.equal(noBridge.out.statusCode, 503);
  assert.equal(JSON.parse(noBridge.out.body).error, "file_bridge_unavailable");
});
