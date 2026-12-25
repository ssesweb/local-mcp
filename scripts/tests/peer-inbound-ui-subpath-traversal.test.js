import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAuthService } from "../../src/core/auth.js";
import { createPeerMcpGateway } from "../../src/peers/mcp-gateway.js";
import { createUiRouter } from "../../src/ui/api.js";

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-inb-ui-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

function createMockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    writeHead(code, headers = {}) {
      this.statusCode = code;
      this.headers = headers;
    },
    end(chunk = "") {
      this.body += String(chunk || "");
    },
  };
}

test("inbound ui/http RPC and ui_http_sse block subPath traversal and never spoof 127.0.0.1 loopback", async () => {
  const config = {
    state: { deviceId: "dev-host", connectionMode: "local", secretKey: "sec-1" },
    getPublicState: () => ({}),
    hasConfiguredControlPin: () => false,
  };
  const auth = createAuthService({ config });
  const peerC = { deviceId: "dev-peer-c", alias: "peerC", permission: "readonly", contactType: "contact" };
  const peerStore = {
    listPeers: () => [peerC],
    getPeer: (id) => (id === "dev-peer-c" ? peerC : null),
    getSelfInfo: () => ({ deviceId: "dev-host" }),
  };
  const gateway = createPeerMcpGateway({ config, auth, peerStore });
  const forwarded = [];
  gateway.attach({
    uiRouter: {
      handle: async (req, res, url) => {
        forwarded.push({
          pathname: url.pathname,
          remoteAddress: req.socket?.remoteAddress,
          isDirectLoopback: auth.isDirectLoopback(req),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return true;
      },
    },
  });

  // 1. Traversal subPaths via ui/http must be blocked with 400 and never reach uiRouter
  for (const badSubPath of [
    "/../peers",
    "/../peers/invite",
    "/..%2fpeers",
    "/%2e%2e/peers",
    "/sessions/../../peers",
    "/\\..\\peers",
    "peers",
    "//evil.example/peers",
    "/%E0%A4%A",
  ]) {
    const rpcRes = await gateway.handleInboundRpc(
      { jsonrpc: "2.0", id: 1, method: "ui/http", params: { method: "GET", subPath: badSubPath } },
      { peerDeviceId: "dev-peer-c", permission: "readonly" }
    );
    assert.equal(rpcRes?.result?.statusCode, 400, `must reject traversal subPath: ${badSubPath}`);
    assert.equal(forwarded.length, 0, `uiRouter must not be invoked for subPath: ${badSubPath}`);
  }

  // 2. Valid ui/http request succeeds and NEVER spoofs loopback remoteAddress
  const okRpc = await gateway.handleInboundRpc(
    { jsonrpc: "2.0", id: 2, method: "ui/http", params: { method: "GET", subPath: "/ping" } },
    { peerDeviceId: "dev-peer-c", permission: "readonly" }
  );
  assert.equal(okRpc?.result?.statusCode, 200);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].pathname, "/api/ui/ping");
  assert.equal(forwarded[0].isDirectLoopback, false, "inbound peer RPC must never spoof isDirectLoopback=true");
  assert.notEqual(forwarded[0].remoteAddress, "127.0.0.1");

  let inboundStreamHandler = null;
  gateway.bindTransportManager({
    onRpc: () => () => {},
    onStream: (fn) => {
      inboundStreamHandler = fn;
      return () => {};
    },
    onPeerStateChange: () => () => {},
  });
  assert.equal(typeof inboundStreamHandler, "function");

  // 3. Traversal subPath via ui_http_sse stream must close stream and never invoke uiRouter
  let closedReason = "";
  const badStream = {
    deviceId: "dev-peer-c",
    close(reason) {
      closedReason = String(reason || "");
    },
    write() {},
    end() {},
    onClose() {},
  };
  await inboundStreamHandler(badStream, {
    deviceId: "dev-peer-c",
    meta: { kind: "ui_http_sse", subPath: "/../peers" },
  });
  assert.equal(closedReason, "invalid_inbound_path");
  assert.equal(forwarded.length, 1);

  // 4. Valid ui_http_sse stream also uses non-loopback remoteAddress
  const okStream = {
    deviceId: "dev-peer-c",
    close() {},
    write() {},
    end() {},
    onClose() {},
  };
  await inboundStreamHandler(okStream, {
    deviceId: "dev-peer-c",
    meta: { kind: "ui_http_sse", subPath: "/stream" },
  });
  assert.equal(forwarded.length, 2);
  assert.equal(forwarded[1].pathname, "/api/ui/stream");
  assert.equal(forwarded[1].isDirectLoopback, false);
});

test("handleInboundHttpRequest and uiRouter block /api/peers access from inbound peerContext", async (t) => {
  const root = await makeTempDir(t);
  const config = {
    state: { deviceId: "dev-host", allowedRoots: [root], connectionMode: "local", secretKey: "sec-1" },
    getCapabilities: () => ({ shell: false, writes: false }),
    getPublicState: () => ({}),
    hasConfiguredControlPin: () => false,
  };
  const auth = createAuthService({ config });
  const peerRw = { deviceId: "dev-peer-rw", alias: "peerRW", permission: "readwrite", contactType: "device", token: "tok-rw" };
  const peerStore = {
    listPeers: () => [peerRw],
    getPeer: (id) => (id === "dev-peer-rw" ? peerRw : null),
    getSelfInfo: () => ({ deviceId: "dev-host" }),
  };

  const uiRouter = createUiRouter({
    homeDir: root,
    dbPath: path.join(root, "ui.db"),
    config,
    auth: {
      isDirectLoopback: (req) => auth.isDirectLoopback(req),
      hasValidSecretKey: () => false,
      authenticatePeer: (req) =>
        req?.headers?.["x-peer-token"] === "tok-rw"
          ? { deviceId: "dev-peer-rw", permission: "readwrite" }
          : null,
    },
    peerStore,
  });

  const gateway = createPeerMcpGateway({
    config,
    auth: {
      authenticatePeer: (req) =>
        req?.headers?.["x-peer-token"] === "tok-rw"
          ? { deviceId: "dev-peer-rw", permission: "readwrite" }
          : null,
      hasValidSecretKey: () => false,
    },
    peerStore,
  });
  gateway.attach({ uiRouter });

  try {
    // 1. /api/peers/inbound/ui_evil must NOT match /api/peers/inbound/ui*
    const reqEvil = new EventEmitter();
    reqEvil.method = "GET";
    reqEvil.url = "/api/peers/inbound/ui_evil";
    reqEvil.headers = { "x-peer-token": "tok-rw" };
    reqEvil.socket = { remoteAddress: "10.0.0.5", encrypted: false };
    const resEvil = createMockRes();
    const handledEvil = await gateway.handleInboundHttpRequest(
      reqEvil,
      resEvil,
      new URL("http://127.0.0.1:4190/api/peers/inbound/ui_evil")
    );
    assert.equal(handledEvil, false);

    // 2. Percent-encoded traversal on /api/peers/inbound/ui/..%2fpeers returns 400
    const reqTrav = new EventEmitter();
    reqTrav.method = "GET";
    reqTrav.url = "/api/peers/inbound/ui/..%2fpeers";
    reqTrav.headers = { "x-peer-token": "tok-rw" };
    reqTrav.socket = { remoteAddress: "10.0.0.5", encrypted: false };
    const resTrav = createMockRes();
    await gateway.handleInboundHttpRequest(
      reqTrav,
      resTrav,
      new URL("http://127.0.0.1:4190/api/peers/inbound/ui/..%2fpeers")
    );
    assert.equal(resTrav.statusCode, 400);

    // 3. Defense-in-depth: uiRouter rejects /api/peers when peerContext is present
    const reqDirect = new EventEmitter();
    reqDirect.method = "GET";
    reqDirect.url = "/api/peers";
    reqDirect.headers = { host: "127.0.0.1:4190" };
    reqDirect.socket = { remoteAddress: "127.0.0.1", encrypted: false };
    const resDirect = createMockRes();
    await uiRouter.handle(reqDirect, resDirect, new URL("http://127.0.0.1:4190/api/peers"), {
      peerContext: { peerDeviceId: "dev-peer-rw", permission: "readwrite", localRecord: peerRw },
    });
    assert.equal(resDirect.statusCode, 403);
    assert.ok(resDirect.body.includes("OWNER_REQUIRED"));
  } finally {
    await uiRouter.close?.();
  }
});
