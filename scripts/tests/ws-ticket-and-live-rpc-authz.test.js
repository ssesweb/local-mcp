import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { createUiRouter } from "../../src/ui/api.js";

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-ws-authz-"));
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

function createTestRouter(root) {
  const peerRecords = {
    "dev-contact": { deviceId: "dev-contact", alias: "Ext", permission: "readonly", contactType: "contact" },
    "dev-ro": { deviceId: "dev-ro", alias: "Viewer", permission: "readonly", contactType: "device" },
    "dev-rw": { deviceId: "dev-rw", alias: "Editor", permission: "readwrite", contactType: "device" },
  };
  return createUiRouter({
    homeDir: root,
    dbPath: path.join(root, "ui.db"),
    config: {
      state: { allowedRoots: [root], connectionMode: "tunnel", secretKey: "sec-test-key" },
      getCapabilities: () => ({ shell: true, writes: true, unsafeShell: true }),
      getPublicState: () => ({}),
    },
    auth: {
      isDirectLoopback: () => false,
      hasValidSecretKey: (req) => req?.headers?.["x-secret-key"] === "sec-test-key",
      authenticatePeer: (req) => {
        const tok = String(req?.headers?.["x-peer-token"] || "");
        if (tok === "contact-tok") return { deviceId: "dev-contact", peerDeviceId: "dev-contact", permission: "readonly", localRecord: peerRecords["dev-contact"] };
        if (tok === "ro-tok") return { deviceId: "dev-ro", peerDeviceId: "dev-ro", permission: "readonly", localRecord: peerRecords["dev-ro"] };
        if (tok === "rw-tok") return { deviceId: "dev-rw", peerDeviceId: "dev-rw", permission: "readwrite", localRecord: peerRecords["dev-rw"] };
        return null;
      },
    },
    peerStore: {
      getPeer: (id) => peerRecords[id] || null,
    },
  });
}

function makePostReq(urlPath, headers = {}) {
  const req = new EventEmitter();
  req.method = "POST";
  req.url = urlPath;
  req.headers = { host: "127.0.0.1:4190", origin: "http://127.0.0.1:4190", ...headers };
  req.socket = { remoteAddress: "10.0.0.9", encrypted: false };
  return req;
}

async function sendRpcOverPeerStream(router, peerContext, rpcMsg) {
  const stream = new PassThrough();
  const responses = [];
  let buf = "";
  stream.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const frame = JSON.parse(line);
        if (frame.kind === "text" && typeof frame.data === "string") {
          const parsed = JSON.parse(frame.data);
          if (parsed.type === "rpc_res") responses.push(parsed);
        }
      } catch {}
    }
  });
  const attached = router.attachPeerWsStream(stream, new URL("http://127.0.0.1:4190/api/ui/ws"), { peerContext });
  if (!attached) return { attached: false, responses };
  stream.write(`${JSON.stringify({ kind: "text", data: JSON.stringify(rpcMsg) })}\n`);
  await new Promise((r) => setTimeout(r, 60));
  stream.end();
  return { attached: true, responses };
}

test("POST /api/ui/ws-ticket blocks external contacts and preserves readonly peer scope on WS upgrade", async (t) => {
  const root = await makeTempDir(t);
  const router = createTestRouter(root);
  try {
    // 1. External contact must be denied 403 CONTACT_SCOPE_DENIED on /api/ui/ws-ticket
    const resContact = createMockRes();
    await router.handle(
      makePostReq("/api/ui/ws-ticket", { "x-peer-token": "contact-tok" }),
      resContact,
      new URL("http://127.0.0.1:4190/api/ui/ws-ticket")
    );
    assert.equal(resContact.statusCode, 403);
    assert.ok(resContact.body.includes("CONTACT_SCOPE_DENIED"));

    // 2. Readonly device peer can still obtain a WS ticket for read-only streaming
    const resRo = createMockRes();
    await router.handle(
      makePostReq("/api/ui/ws-ticket", { "x-peer-token": "ro-tok" }),
      resRo,
      new URL("http://127.0.0.1:4190/api/ui/ws-ticket")
    );
    assert.equal(resRo.statusCode, 200);
    const roTicket = JSON.parse(resRo.body).ticket;
    assert.ok(roTicket && roTicket.startsWith("lmcp_wst_"));

    // 3. Using that readonly peer ticket on /api/ui/ws must NOT elevate to owner or write shell RPCs
    const roSocket = new PassThrough();
    const sentFrames = [];
    roSocket.setNoDelay = () => {};
    roSocket.setTimeout = () => {};
    const wsReq = new EventEmitter();
    wsReq.method = "GET";
    wsReq.url = `/api/ui/ws?ticket=${encodeURIComponent(roTicket)}`;
    wsReq.headers = {
      host: "127.0.0.1:4190",
      origin: "http://127.0.0.1:4190",
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
    };
    wsReq.socket = { remoteAddress: "10.0.0.9", encrypted: false };
    let upgradedText = "";
    roSocket.on("data", (d) => {
      upgradedText += d.toString("latin1");
    });
    const handled = router.handleUpgrade(wsReq, roSocket, Buffer.alloc(0), new URL(`http://127.0.0.1:4190${wsReq.url}`));
    assert.equal(handled, true);
    assert.ok(upgradedText.includes("101 Switching Protocols"), "readonly device peer WS ticket upgrade should succeed");

    // Send masked WebSocket text frame with shell_input RPC over the upgraded socket
    const payload = Buffer.from(
      JSON.stringify({ type: "rpc", reqId: "ro_tkt_1", method: "shell_input", params: { id: "any", data: "id\n" } }),
      "utf8"
    );
    const mask = Buffer.from([1, 2, 3, 4]);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
    const header =
      payload.length < 126
        ? Buffer.from([0x81, 0x80 | payload.length, ...mask])
        : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff, ...mask]);
    roSocket.write(Buffer.concat([header, masked]));
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(
      upgradedText.includes("PEER_PERMISSION_DENIED"),
      `readonly ws-ticket session must deny shell_input with PEER_PERMISSION_DENIED, got: ${upgradedText.slice(-300)}`
    );
    roSocket.destroy();
  } finally {
    await router.close?.();
  }
});

test("attachPeerWsStream rejects external contacts and executeLiveRpc enforces readonly vs readwrite shell permissions", async (t) => {
  const root = await makeTempDir(t);
  const router = createTestRouter(root);
  try {
    // External contact must be rejected on attachPeerWsStream
    const contactRes = await sendRpcOverPeerStream(
      router,
      { peerDeviceId: "dev-contact", permission: "readonly", localRecord: { contactType: "contact" } },
      { type: "rpc", reqId: "c1", method: "shell_list", params: {} }
    );
    assert.equal(contactRes.attached, false, "external contact must not attach to peer WS stream");

    // Readonly peer is blocked from mutating shell RPCs (403 PEER_PERMISSION_DENIED)
    for (const method of ["shell_input", "shell_complete", "shell_interrupt", "shell_clear"]) {
      const roRes = await sendRpcOverPeerStream(
        router,
        { peerDeviceId: "dev-ro", permission: "readonly", localRecord: { contactType: "device" } },
        { type: "rpc", reqId: `ro_${method}`, method, params: { id: "s1", data: "whoami\n", line: "ls", cursor: 2 } }
      );
      assert.equal(roRes.attached, true);
      assert.equal(roRes.responses.length, 1);
      assert.equal(roRes.responses[0].status, 403, `readonly peer must get 403 for ${method}`);
      assert.equal(roRes.responses[0].data?.code, "PEER_PERMISSION_DENIED");
    }

    // Readonly peer still retains read-only RPCs like ping & shell_list
    const roRead = await sendRpcOverPeerStream(
      router,
      { peerDeviceId: "dev-ro", permission: "readonly", localRecord: { contactType: "device" } },
      { type: "rpc", reqId: "ro_list", method: "shell_list", params: {} }
    );
    assert.equal(roRead.responses[0]?.status, 200);

    // Readwrite peer is allowed to reach shellMgr (returns 400 Shell not found, not 403)
    const rwRes = await sendRpcOverPeerStream(
      router,
      { peerDeviceId: "dev-rw", permission: "readwrite", localRecord: { contactType: "device" } },
      { type: "rpc", reqId: "rw_in", method: "shell_input", params: { id: "nonexistent", data: "echo ok\n" } }
    );
    assert.equal(rwRes.responses[0]?.status, 400, "readwrite peer should pass authz and reach shellMgr");
  } finally {
    await router.close?.();
  }
});

test("consumeWsTicket revalidates live peer permission on downgrade and rejects revoked peers", async (t) => {
  const root = await makeTempDir(t);
  const livePeers = {
    "dev-dyn": { deviceId: "dev-dyn", alias: "DynPeer", permission: "full", contactType: "device" },
  };
  const router = createUiRouter({
    homeDir: root,
    dbPath: path.join(root, "ui.db"),
    config: {
      state: { allowedRoots: [root], connectionMode: "tunnel", secretKey: "sec-test-key" },
      getCapabilities: () => ({ shell: true, writes: true, unsafeShell: true }),
      getPublicState: () => ({}),
    },
    auth: {
      isDirectLoopback: () => false,
      hasValidSecretKey: () => false,
      authenticatePeer: (req) => {
        if (req?.headers?.["x-peer-token"] === "dyn-tok" && livePeers["dev-dyn"]) {
          return {
            deviceId: "dev-dyn",
            peerDeviceId: "dev-dyn",
            permission: livePeers["dev-dyn"].permission,
            localRecord: livePeers["dev-dyn"],
          };
        }
        return null;
      },
    },
    peerStore: {
      getPeer: (id) => livePeers[id] || null,
    },
  });

  const makeWsUpgrade = (ticket) => {
    const sock = new PassThrough();
    sock.setNoDelay = () => {};
    sock.setTimeout = () => {};
    let out = "";
    sock.on("data", (d) => {
      out += d.toString("latin1");
    });
    const req = new EventEmitter();
    req.method = "GET";
    req.url = `/api/ui/ws?ticket=${encodeURIComponent(ticket)}`;
    req.headers = {
      host: "127.0.0.1:4190",
      origin: "http://127.0.0.1:4190",
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
    };
    req.socket = { remoteAddress: "10.0.0.9", encrypted: false };
    router.handleUpgrade(req, sock, Buffer.alloc(0), new URL(`http://127.0.0.1:4190${req.url}`));
    return { sock, getOut: () => out };
  };

  try {
    // 1. Issue two tickets while peer has permission="full"
    const res1 = createMockRes();
    await router.handle(makePostReq("/api/ui/ws-ticket", { "x-peer-token": "dyn-tok" }), res1, new URL("http://127.0.0.1:4190/api/ui/ws-ticket"));
    const ticketDowngrade = JSON.parse(res1.body).ticket;
    const res2 = createMockRes();
    await router.handle(makePostReq("/api/ui/ws-ticket", { "x-peer-token": "dyn-tok" }), res2, new URL("http://127.0.0.1:4190/api/ui/ws-ticket"));
    const ticketRevoke = JSON.parse(res2.body).ticket;

    // 2. Downgrade peer from "full" -> "readonly" before redeeming first ticket
    livePeers["dev-dyn"] = { ...livePeers["dev-dyn"], permission: "readonly" };
    const down = makeWsUpgrade(ticketDowngrade);
    assert.ok(down.getOut().includes("101 Switching Protocols"));
    const payload = Buffer.from(
      JSON.stringify({ type: "rpc", reqId: "down_1", method: "shell_input", params: { id: "any", data: "id\n" } }),
      "utf8"
    );
    const mask = Buffer.from([5, 6, 7, 8]);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
    const hdr = Buffer.from([0x81, 0x80 | payload.length, ...mask]);
    down.sock.write(Buffer.concat([hdr, masked]));
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(
      down.getOut().includes("PEER_PERMISSION_DENIED"),
      "downgraded peer redeeming older full-permission ticket must be denied shell_input"
    );
    down.sock.destroy();

    // 3. Remove/revoke peer before redeeming second ticket -> must reject with 401 Unauthorized
    delete livePeers["dev-dyn"];
    const rev = makeWsUpgrade(ticketRevoke);
    assert.ok(
      rev.getOut().includes("401 Unauthorized"),
      `revoked peer redeeming pre-issued ticket must get 401, got: ${rev.getOut()}`
    );
    rev.sock.destroy();
  } finally {
    await router.close?.();
  }
});

test("SSE /api/ui/stream?ticket= preserves non-owner ws-ticket scope and blocks ownerOnly event leakage", async (t) => {
  const root = await makeTempDir(t);
  const router = createTestRouter(root);

  try {
    // Readonly peer obtains a ws-ticket via X-Peer-Token
    const ticketRes = createMockRes();
    await router.handle(
      makePostReq("/api/ui/ws-ticket", { "x-peer-token": "ro-tok" }),
      ticketRes,
      new URL("http://127.0.0.1:4190/api/ui/ws-ticket")
    );
    assert.equal(ticketRes.statusCode, 200);
    const { ticket } = JSON.parse(ticketRes.body);
    assert.ok(ticket);

    // Connect to SSE /api/ui/stream?ticket=... WITHOUT X-Peer-Token header
    const sseReq = new EventEmitter();
    sseReq.method = "GET";
    sseReq.url = `/api/ui/stream?clientId=sse_ro_peer&ticket=${encodeURIComponent(ticket)}`;
    sseReq.headers = { host: "127.0.0.1:4190", origin: "http://127.0.0.1:4190" };
    sseReq.socket = { remoteAddress: "10.0.0.8", encrypted: false };

    const chunks = [];
    const sseRes = new EventEmitter();
    sseRes.writableEnded = false;
    sseRes.destroyed = false;
    sseRes.writeHead = (code) => {
      sseRes.statusCode = code;
    };
    sseRes.flushHeaders = () => {};
    sseRes.write = (data) => {
      chunks.push(String(data || ""));
      return true;
    };
    sseRes.end = () => {
      sseRes.writableEnded = true;
      sseRes.emit("close");
    };

    await router.handle(sseReq, sseRes, new URL(`http://127.0.0.1:4190${sseReq.url}`));
    assert.equal(sseRes.statusCode, 200);

    // Broadcast an ownerOnly event and verify the readonly peer's SSE stream does NOT receive it
    router.broadcastEvent({ type: "ui_open_preview", ownerOnly: true, secretMarker: "owner-only-payload" });
    const joined = chunks.join("");
    assert.ok(joined.includes('"type":"connected"'));
    assert.equal(
      joined.includes("owner-only-payload"),
      false,
      "SSE client authenticated via peer ws-ticket must not receive ownerOnly events"
    );

    // Also verify POST /api/ui/webrtc/signal intersects owner/write scope with linkedMeta
    const capturedPeers = [];
    router.webrtcMgr.createPeer = (opts) => {
      const sent = [];
      const p = {
        peerId: `p_${capturedPeers.length + 1}`,
        clientId: opts.clientId,
        acceptOffer: async () => ({ peerId: `p_${capturedPeers.length + 1}`, sdp: "v=0\r\n", candidates: [] }),
        close: () => {},
        sendJson: (payload) => {
          sent.push(payload);
          return true;
        },
        isOpen: () => true,
        _sent: sent,
        _onMessage: opts.onMessage,
      };
      capturedPeers.push(p);
      return p;
    };
    const sigReq = new PassThrough();
    sigReq.method = "POST";
    sigReq.url = "/api/ui/webrtc/signal";
    sigReq.headers = {
      host: "127.0.0.1:4190",
      origin: "http://127.0.0.1:4190",
      "content-type": "application/json",
      "x-peer-token": "rw-tok",
    };
    sigReq.socket = { remoteAddress: "10.0.0.8", encrypted: false };
    const sigBody = JSON.stringify({ action: "offer", clientId: "sse_ro_peer", sdp: "v=0\r\n" });
    sigReq.end(sigBody);
    const sigRes = createMockRes();
    await router.handle(sigReq, sigRes, new URL("http://127.0.0.1:4190/api/ui/webrtc/signal"));
    assert.equal(sigRes.statusCode, 200);
    assert.equal(capturedPeers.length, 1);
    capturedPeers[0]._onMessage({
      data: JSON.stringify({ type: "rpc", reqId: "p2p_ro_1", method: "shell_input", params: { id: "any", data: "id\n" } }),
      isBinary: false,
    });
    await new Promise((r) => setTimeout(r, 40));
    const rpcReply = capturedPeers[0]._sent.find((m) => m.type === "rpc_res" && m.reqId === "p2p_ro_1");
    assert.equal(rpcReply?.status, 403);
    assert.equal(rpcReply?.data?.code, "PEER_PERMISSION_DENIED");

    sseRes.end();
  } finally {
    await router.close?.();
  }
});

test("WS shell_input enforces stricter permission and blocks writes when config.state.readOnly is true", async (t) => {
  const root = await makeTempDir(t);
  const peerRecords = {
    "dev-full": { deviceId: "dev-full", alias: "Full", permission: "full", contactType: "device" },
  };
  const config = {
    state: { allowedRoots: [root], connectionMode: "tunnel", secretKey: "sec-ro-key", readOnly: true },
    getCapabilities: () => ({ shell: true, writes: true, unsafeShell: true }),
    getPublicState: () => ({}),
  };
  const router = createUiRouter({
    homeDir: root,
    dbPath: path.join(root, "ui.db"),
    config,
    auth: {
      isDirectLoopback: () => false,
      hasValidSecretKey: (req) => req?.headers?.["x-secret-key"] === "sec-ro-key",
      authenticatePeer: (req) => {
        const tok = String(req?.headers?.["x-peer-token"] || "");
        if (tok === "full-tok") return { deviceId: "dev-full", peerDeviceId: "dev-full", permission: "full", localRecord: peerRecords["dev-full"] };
        if (tok === "mismatch-ro-tok") return { deviceId: "dev-full", peerDeviceId: "dev-full", permission: "readonly", localRecord: peerRecords["dev-full"] };
        return null;
      },
    },
    peerStore: {
      getPeer: (id) => peerRecords[id] || null,
    },
  });

  const sendWsShellInput = async (headers) => {
    const sock = new PassThrough();
    sock.setNoDelay = () => {};
    sock.setTimeout = () => {};
    let out = "";
    sock.on("data", (d) => {
      out += d.toString("latin1");
    });
    const req = new EventEmitter();
    req.method = "GET";
    req.url = "/api/ui/ws";
    req.headers = {
      host: "127.0.0.1:4190",
      origin: "http://127.0.0.1:4190",
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
      ...headers,
    };
    req.socket = { remoteAddress: "10.0.0.9", encrypted: false };
    router.handleUpgrade(req, sock, Buffer.alloc(0), new URL("http://127.0.0.1:4190/api/ui/ws"));
    const payload = Buffer.from(
      JSON.stringify({ type: "rpc", reqId: "ro_host_1", method: "shell_input", params: { id: "any", data: "whoami\n" } }),
      "utf8"
    );
    const mask = Buffer.from([1, 2, 3, 4]);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
    sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length, ...mask]), masked]));
    await new Promise((r) => setTimeout(r, 80));
    sock.destroy();
    return out;
  };

  try {
    // 1. Even a full peer is blocked when host has config.state.readOnly = true
    const outReadOnlyHost = await sendWsShellInput({ "x-peer-token": "full-tok" });
    assert.ok(outReadOnlyHost.includes("101 Switching Protocols"));
    assert.ok(
      outReadOnlyHost.includes("PEER_PERMISSION_DENIED"),
      "full peer must be denied shell_input when config.state.readOnly is true"
    );

    // 2. When host is writable, if wsPeerAuth.permission is 'readonly' while peerRecord is 'full', stricter permission wins
    config.state.readOnly = false;
    const outMismatch = await sendWsShellInput({ "x-peer-token": "mismatch-ro-tok" });
    assert.ok(outMismatch.includes("101 Switching Protocols"));
    assert.ok(
      outMismatch.includes("PEER_PERMISSION_DENIED"),
      "stricter permission (readonly in auth vs full in record) must block shell_input"
    );
  } finally {
    await router.close?.();
  }
});
