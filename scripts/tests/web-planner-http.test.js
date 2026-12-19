import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

import {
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
