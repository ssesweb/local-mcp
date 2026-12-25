import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createPeerStore } from "../../src/peers/store.js";
import { createUiRouter } from "../../src/ui/api.js";

function createHarness(t, { connectionMode = "tunnel" } = {}) {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-ui-peer-proxy-guard-"));
  const secretKey = "owner-secret-proxy-guard-2026";
  const sampleFile = path.join(tmpDir, "workspace-note.txt");
  writeFileSync(sampleFile, "hello-local-workspace", "utf8");

  const config = createRuntimeConfig({
    cwd: tmpDir,
    env: {
      SECRET_KEY: secretKey,
      CONNECTION_MODE: connectionMode,
      LOCAL_CONTROL_ROOTS: tmpDir,
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
    },
  });
  config.state.secretKey = secretKey;
  config.state.connectionMode = connectionMode;

  const peerStore = createPeerStore({
    stateDir: tmpDir,
    hostname: "host-a",
    platform: "win32",
  });
  const auth = createAuthService({ config, peerStore });
  auth.setPeerStore(peerStore);
  const audit = createAuditLogger({ auditDir: config.state.auditDir });

  peerStore.upsertPeer({
    deviceId: "dev_ext_contact",
    alias: "External Contact",
    permission: "readonly",
    contactType: "contact",
    peerToken: "lmcp_pt_contact_token_001",
    outboundToken: "lmcp_pt_contact_out_001",
  });
  peerStore.upsertPeer({
    deviceId: "dev_readonly_peer",
    alias: "Readonly Device",
    permission: "readonly",
    peerToken: "lmcp_pt_readonly_token_001",
    outboundToken: "lmcp_pt_readonly_out_001",
  });
  peerStore.upsertPeer({
    deviceId: "dev_full_peer",
    alias: "Full Device",
    permission: "full",
    peerToken: "lmcp_pt_full_token_001",
    outboundToken: "lmcp_pt_full_out_001",
  });
  peerStore.upsertPeer({
    deviceId: "dev_target_b",
    alias: "Target Mac B",
    permission: "full",
    peerToken: "lmcp_pt_target_b_in_001",
    outboundToken: "lmcp_pt_target_b_out_001",
  });

  const proxyCalls = [];
  const wsProxyCalls = [];
  const fakeGateway = {
    handleUiProxyRequest: async (req, res, url, { isUiAuthenticated }) => {
      const isProxyPath =
        url.pathname === "/api/ui/peers" ||
        /^\/api\/peers\/[^/]+\/ui(?:\/.*)?$/.test(url.pathname) ||
        (url.pathname.startsWith("/api/ui/") &&
          (Boolean(String(req.headers["x-localmcp-device"] || "").trim()) ||
            Boolean(String(url.searchParams.get("device") || "").trim())));
      if (!isProxyPath) return false;
      const authed = Boolean(isUiAuthenticated(req, url));
      proxyCalls.push({ method: req.method, path: url.pathname, search: url.search, authed });
      if (!authed) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
        return true;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, proxied: true, path: url.pathname }));
      return true;
    },
    handleUiProxyUpgrade: async (req, socket, _head, url, { isUiAuthenticated }) => {
      const isProxyWs =
        /^\/api\/peers\/[^/]+\/ui\/ws$/.test(url.pathname) ||
        (url.pathname === "/api/ui/ws" &&
          (Boolean(String(req.headers["x-localmcp-device"] || "").trim()) ||
            Boolean(String(url.searchParams.get("device") || "").trim())));
      if (!isProxyWs) return false;
      const authed = Boolean(isUiAuthenticated(req, url));
      wsProxyCalls.push({ path: url.pathname, search: url.search, authed });
      socket.write(
        authed
          ? "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
          : 'HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"ok":false,"error":"Unauthorized"}'
      );
      socket.destroy();
      return true;
    },
  };

  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub: {
      listSessions: async () => [],
      listAgents: async () => [],
      getStatus: () => ({}),
      setRoomService: () => {},
    },
    peerStore,
    peerGateway: fakeGateway,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const handled = await router.handle(req, res, url);
    if (!handled && !res.writableEnded) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Not found" }));
    }
  });
  server.on("upgrade", (req, socket, head) => {
    router.handleUpgrade(req, socket, head);
  });

  return {
    tmpDir,
    sampleFile,
    secretKey,
    peerStore,
    router,
    server,
    proxyCalls,
    wsProxyCalls,
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      return { port, origin: `http://127.0.0.1:${port}` };
    },
    async cleanup() {
      await new Promise((resolve) => server.close(() => resolve()));
      await router.close?.();
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function attemptWsUpgrade(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: reqPath,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...headers,
      },
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve({ statusCode: 101, body: "" });
    });
    req.on("response", (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

test("HTTP and WebSocket cross-device UI proxy require owner auth and block peer/contact callers", async (t) => {
  const h = createHarness(t, { connectionMode: "tunnel" });
  const { port, origin } = await h.start();
  t.after(async () => h.cleanup());

  // Obtain owner session Bearer token and readonly peer session Bearer token
  const ownerLogin = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-localmcp-client": "mobile-app" },
    body: JSON.stringify({ key: h.secretKey }),
  });
  assert.equal(ownerLogin.status, 200);
  const ownerBearer = (await ownerLogin.json()).token;

  const peerLogin = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-localmcp-client": "mobile-app" },
    body: JSON.stringify({ peerToken: "lmcp_pt_readonly_token_001", peerDeviceId: "dev_readonly_peer" }),
  });
  assert.equal(peerLogin.status, 200);
  const readonlyPeerBearer = (await peerLogin.json()).token;

  const fullPeerLogin = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-localmcp-client": "mobile-app" },
    body: JSON.stringify({ peerToken: "lmcp_pt_full_token_001", peerDeviceId: "dev_full_peer" }),
  });
  assert.equal(fullPeerLogin.status, 200);
  const fullPeerBearer = (await fullPeerLogin.json()).token;

  // 1. Unauthenticated callers still receive 401
  const unauthPeers = await fetch(`${origin}/api/ui/peers`);
  assert.equal(unauthPeers.status, 401);
  const unauthWs = await attemptWsUpgrade(port, "/api/peers/dev_target_b/ui/ws");
  assert.equal(unauthWs.statusCode, 401);

  h.proxyCalls.length = 0;
  h.wsProxyCalls.length = 0;

  // 2. External contact, readonly peer, and full peer are all denied cross-device HTTP proxy (403 OWNER_REQUIRED)
  const deniedHeaderSets = [
    { label: "contact-header", headers: { "x-peer-token": "lmcp_pt_contact_token_001", "x-peer-device": "dev_ext_contact" } },
    { label: "readonly-header", headers: { "x-peer-token": "lmcp_pt_readonly_token_001", "x-peer-device": "dev_readonly_peer" } },
    { label: "readonly-bearer", headers: { authorization: `Bearer ${readonlyPeerBearer}` } },
    { label: "full-bearer", headers: { authorization: `Bearer ${fullPeerBearer}` } },
  ];

  for (const { label, headers } of deniedHeaderSets) {
    const rList = await fetch(`${origin}/api/ui/peers`, { headers });
    assert.equal(rList.status, 403, `${label}: GET /api/ui/peers must return 403`);
    assert.equal((await rList.json()).code, "OWNER_REQUIRED");

    const rPath = await fetch(`${origin}/api/peers/dev_target_b/ui/shell/open`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ cwd: h.tmpDir }),
    });
    assert.equal(rPath.status, 403, `${label}: POST /api/peers/:id/ui/shell/open must return 403`);
    assert.equal((await rPath.json()).code, "OWNER_REQUIRED");

    const rHeaderSel = await fetch(`${origin}/api/ui/bootstrap`, {
      headers: { ...headers, "x-localmcp-device": "dev_target_b" },
    });
    assert.equal(rHeaderSel.status, 403, `${label}: X-LocalMCP-Device proxy must return 403`);
    assert.equal((await rHeaderSel.json()).code, "OWNER_REQUIRED");

    const rQuerySel = await fetch(`${origin}/api/ui/bootstrap?device=dev_target_b`, { headers });
    assert.equal(rQuerySel.status, 403, `${label}: ?device= proxy must return 403`);
    assert.equal((await rQuerySel.json()).code, "OWNER_REQUIRED");
  }
  assert.equal(h.proxyCalls.length, 0, "Peer/contact HTTP proxy requests must never reach peerGateway.handleUiProxyRequest");

  // 3. External contact, readonly peer, and full peer are all denied cross-device WS proxy (403 OWNER_REQUIRED)
  const deniedWsCases = [
    { path: "/api/peers/dev_target_b/ui/ws", headers: { "x-peer-token": "lmcp_pt_contact_token_001", "x-peer-device": "dev_ext_contact" } },
    { path: "/api/peers/dev_target_b/ui/ws", headers: { "Sec-WebSocket-Protocol": `lmcp-ui-v1, lmcp-bearer.${readonlyPeerBearer}` } },
    { path: "/api/peers/dev_target_b/ui/ws", headers: { "Sec-WebSocket-Protocol": `lmcp-ui-v1, lmcp-bearer.${fullPeerBearer}` } },
    { path: "/api/ui/ws?device=dev_target_b", headers: { "x-peer-token": "lmcp_pt_readonly_token_001", "x-peer-device": "dev_readonly_peer" } },
    { path: "/api/ui/ws", headers: { "x-localmcp-device": "dev_target_b", "x-peer-token": "lmcp_pt_full_token_001", "x-peer-device": "dev_full_peer" } },
  ];
  for (const tc of deniedWsCases) {
    const res = await attemptWsUpgrade(port, tc.path, tc.headers);
    assert.equal(res.statusCode, 403, `WS ${tc.path} must return 403 for peer caller`);
    assert.equal(JSON.parse(res.body).code, "OWNER_REQUIRED");
  }
  assert.equal(h.wsProxyCalls.length, 0, "Peer/contact WS proxy upgrades must never reach peerGateway.handleUiProxyUpgrade");

  // 4. Owner Bearer token and X-Secret-Key continue to proxy HTTP and WS normally
  const ownerPeersRes = await fetch(`${origin}/api/ui/peers`, {
    headers: { authorization: `Bearer ${ownerBearer}` },
  });
  assert.equal(ownerPeersRes.status, 200);
  assert.equal((await ownerPeersRes.json()).proxied, true);

  const ownerProxyRes = await fetch(`${origin}/api/peers/dev_target_b/ui/bootstrap`, {
    headers: { "x-secret-key": h.secretKey },
  });
  assert.equal(ownerProxyRes.status, 200);
  assert.equal((await ownerProxyRes.json()).proxied, true);

  const ownerWsRes = await attemptWsUpgrade(port, "/api/peers/dev_target_b/ui/ws", {
    "Sec-WebSocket-Protocol": `lmcp-ui-v1, lmcp-bearer.${ownerBearer}`,
  });
  assert.equal(ownerWsRes.statusCode, 101);
  assert.equal(h.wsProxyCalls.length, 1);
  assert.equal(h.wsProxyCalls[0].authed, true);
});

test("handleP2pHttpRequest preserves peer scope, blocks cross-device P2P proxy for non-owners, and revalidates revoked peers", async (t) => {
  const h = createHarness(t, { connectionMode: "tunnel" });
  const { origin } = await h.start();
  t.after(async () => h.cleanup());

  // Intercept webrtcMgr.createPeer to drive onMessage deterministically without UDP/DTLS
  const capturedPeers = new Map();
  let nextSeq = 1;
  h.router.webrtcMgr.createPeer = ({ clientId, onMessage }) => {
    const peerId = `fake_p2p_${nextSeq++}`;
    const sent = [];
    const peer = {
      peerId,
      clientId,
      routeKind: "p2p",
      isOpen: () => true,
      getPairSummary: () => ({}),
      sendJson: (payload) => {
        sent.push(payload);
        return true;
      },
      acceptOffer: async () => ({ peerId, sdp: "v=0\r\n", candidates: [] }),
      addRemoteCandidate: () => {},
      close: () => {},
      _sent: sent,
      _deliver: (obj) => onMessage({ data: JSON.stringify(obj), isBinary: false }),
    };
    capturedPeers.set(peerId, peer);
    return peer;
  };
  h.router.webrtcMgr.getPeer = (id) => capturedPeers.get(id) || null;

  // Create one owner WebRTC peer and one full-permission non-owner WebRTC peer via /api/ui/webrtc/signal
  const ownerSigRes = await fetch(`${origin}/api/ui/webrtc/signal`, {
    method: "POST",
    headers: { "x-secret-key": h.secretKey, "content-type": "application/json" },
    body: JSON.stringify({ action: "offer", sdp: "v=0\r\n" }),
  });
  assert.equal(ownerSigRes.status, 200);
  const ownerPeerId = (await ownerSigRes.json()).peerId;
  const ownerPeer = capturedPeers.get(ownerPeerId);
  assert.equal(ownerPeer._isOwner, true);

  const nonOwnerSigRes = await fetch(`${origin}/api/ui/webrtc/signal`, {
    method: "POST",
    headers: {
      "x-peer-token": "lmcp_pt_full_token_001",
      "x-peer-device": "dev_full_peer",
      "content-type": "application/json",
    },
    body: JSON.stringify({ action: "offer", sdp: "v=0\r\n" }),
  });
  assert.equal(nonOwnerSigRes.status, 200);
  const nonOwnerPeerId = (await nonOwnerSigRes.json()).peerId;
  const nonOwnerPeer = capturedPeers.get(nonOwnerPeerId);
  assert.equal(nonOwnerPeer._isOwner, false);

  // Non-owner cannot inject ICE candidates into owner's WebRTC peer
  const hijackRes = await fetch(`${origin}/api/ui/webrtc/signal`, {
    method: "POST",
    headers: {
      "x-peer-token": "lmcp_pt_full_token_001",
      "x-peer-device": "dev_full_peer",
      "content-type": "application/json",
    },
    body: JSON.stringify({ action: "candidate", peerId: ownerPeerId, candidate: "candidate:1 1 udp 1 1.2.3.4 9 typ host" }),
  });
  assert.equal(hijackRes.status, 404);

  const waitForMsg = async (peer, reqId) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const hit = peer._sent.find(
        (m) => m.id === reqId && (m.type === "p2p_http_err" || m.type === "p2p_http_end")
      );
      if (hit) return peer._sent.filter((m) => m.id === reqId);
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for p2p_http response for ${reqId}`);
  };

  // 1. Non-owner P2P peer attempting cross-device /api/peers/:id/ui/... is blocked with 403 OWNER_REQUIRED
  h.proxyCalls.length = 0;
  nonOwnerPeer._deliver({
    type: "p2p_http_req",
    id: "non-owner-cross-1",
    path: `/api/peers/dev_target_b/ui/workspace/file?path=${encodeURIComponent(h.sampleFile)}`,
  });
  const crossMsgs = await waitForMsg(nonOwnerPeer, "non-owner-cross-1");
  assert.equal(crossMsgs[0].type, "p2p_http_err");
  assert.equal(crossMsgs[0].status, 403);
  assert.equal(crossMsgs[0].code, "OWNER_REQUIRED");
  assert.equal(h.proxyCalls.length, 0);

  // 2. Non-owner P2P peer attempting ?device= cross-device selector is blocked with 403 OWNER_REQUIRED
  nonOwnerPeer._deliver({
    type: "p2p_http_req",
    id: "non-owner-cross-2",
    path: `/api/ui/workspace/file?device=dev_target_b&path=${encodeURIComponent(h.sampleFile)}`,
  });
  const crossMsgs2 = await waitForMsg(nonOwnerPeer, "non-owner-cross-2");
  assert.equal(crossMsgs2[0].type, "p2p_http_err");
  assert.equal(crossMsgs2[0].status, 403);
  assert.equal(crossMsgs2[0].code, "OWNER_REQUIRED");
  assert.equal(h.proxyCalls.length, 0);

  // 3. Non-owner P2P peer can still read local workspace files within its own scope
  nonOwnerPeer._deliver({
    type: "p2p_http_req",
    id: "non-owner-local-1",
    path: `/api/ui/workspace/file-raw?path=${encodeURIComponent(h.sampleFile)}`,
  });
  const localMsgs = await waitForMsg(nonOwnerPeer, "non-owner-local-1");
  assert.equal(localMsgs[0].type, "p2p_http_head");
  assert.equal(localMsgs[0].status, 200);

  // 4. After revoking the paired peer, existing non-owner P2P channel fails closed with 401 PEER_REVOKED
  h.peerStore.removePeer("dev_full_peer");
  nonOwnerPeer._deliver({
    type: "p2p_http_req",
    id: "non-owner-revoked-1",
    path: `/api/ui/workspace/file-raw?path=${encodeURIComponent(h.sampleFile)}`,
  });
  const revokedMsgs = await waitForMsg(nonOwnerPeer, "non-owner-revoked-1");
  assert.equal(revokedMsgs[0].type, "p2p_http_err");
  assert.equal(revokedMsgs[0].status, 401);
  assert.equal(revokedMsgs[0].code, "PEER_REVOKED");

  // 5. Owner P2P peer can still proxy /api/peers/:id/ui/workspace/file normally
  ownerPeer._deliver({
    type: "p2p_http_req",
    id: "owner-cross-1",
    path: `/api/peers/dev_target_b/ui/workspace/file?path=${encodeURIComponent(h.sampleFile)}`,
  });
  const ownerCrossMsgs = await waitForMsg(ownerPeer, "owner-cross-1");
  assert.equal(ownerCrossMsgs[0].type, "p2p_http_head");
  assert.equal(ownerCrossMsgs[0].status, 200);
  assert.equal(h.proxyCalls.length, 1);
  assert.equal(h.proxyCalls[0].authed, true);
});
