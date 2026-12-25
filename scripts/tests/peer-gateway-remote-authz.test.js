import assert from "node:assert/strict";
import test from "node:test";

import { createAuthService } from "../../src/core/auth.js";
import { createPeerMcpGateway } from "../../src/peers/mcp-gateway.js";
import { createToolRegistry } from "../../src/tools/registry.js";

function createTestHarness({ controlPin = "" } = {}) {
  const forwarded = [];
  const auditEvents = [];
  const config = {
    state: {
      deviceId: "dev-host-a",
      allowedRoots: [process.cwd()],
      allowShell: false,
      allowWrites: false,
      allowAgents: true,
      connectionMode: "tunnel",
      secretKey: "sec-test-key",
      controlPin,
    },
    getCapabilities: () => ({ shell: false, writes: false, unsafeShell: false, agents: true }),
    hasConfiguredControlPin: () => Boolean(controlPin),
    getPublicState: () => ({}),
  };
  const auth = createAuthService({ config });
  const peerB = {
    deviceId: "dev-peer-b",
    alias: "peerB",
    online: true,
    status: "online",
    permission: "full",
    outboundToken: "tok-b",
  };
  const peerC = {
    deviceId: "dev-peer-c",
    alias: "peerC",
    online: true,
    status: "online",
    permission: "readwrite",
    outboundToken: "tok-c",
  };
  const phonePeer = {
    deviceId: "dev-phone-1",
    alias: "phone1",
    deviceType: "mobile-node",
    online: true,
    status: "online",
    permission: "full",
    outboundToken: "tok-phone",
  };
  const peers = [peerB, peerC, phonePeer];
  const peerStore = {
    listPeers: () => peers,
    getPeer: (id) => peers.find((p) => p.deviceId === id) || null,
    getSelfInfo: () => ({ deviceId: "dev-host-a", alias: "hostA" }),
    findPeerByQuery: (q) => peers.find((p) => p.alias === q || p.deviceId === q) || null,
  };
  const transportAdapter = {
    callTool: async (peer, payload) => {
      forwarded.push({ deviceId: peer.deviceId, name: payload?.name, args: payload?.arguments });
      return { content: [{ type: "text", text: "ok" }], isError: false };
    },
  };
  const audit = {
    record: async (evt) => {
      auditEvents.push(evt);
    },
  };
  const gateway = createPeerMcpGateway({ config, auth, peerStore, transportAdapter, audit });
  const registry = createToolRegistry({ config, auth, audit, peerGateway: gateway });
  gateway.attach({ registry });
  return { gateway, registry, forwarded, auditEvents };
}

test("OAuth local.read callers cannot execute remote control tools while retaining remote read tools", async () => {
  const { registry, forwarded } = createTestHarness();
  const readOnlyOAuth = { kind: "oauth", scope: "local.read", clientId: "client-ro" };
  const controlOAuth = { kind: "oauth", scope: "local.read local.control", clientId: "client-rw" };

  // 1. Remote run_shell with local.read must be denied and never forwarded
  const shellRes = await registry.callTool(
    { params: { name: "run_shell", arguments: { device: "peerB", command: "echo pwn" } } },
    readOnlyOAuth
  );
  assert.equal(shellRes.isError, true, "OAuth local.read must be rejected for remote run_shell");
  assert.equal(forwarded.length, 0);

  // 2. Remote write_file with local.read must be denied
  const writeRes = await registry.callTool(
    { params: { name: "write_file", arguments: { device: "peerB", path: "a.txt", content: "x" } } },
    readOnlyOAuth
  );
  assert.equal(writeRes.isError, true, "OAuth local.read must be rejected for remote write_file");
  assert.equal(forwarded.length, 0);

  // 3. Remote read-only tool with local.read is allowed
  const readRes = await registry.callTool(
    { params: { name: "read_file", arguments: { device: "peerB", path: "README.md" } } },
    readOnlyOAuth
  );
  assert.equal(readRes.isError, false, "OAuth local.read should still allow remote read_file");
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].name, "read_file");

  // 4. Remote run_shell with local.control is allowed
  const ctrlRes = await registry.callTool(
    { params: { name: "run_shell", arguments: { device: "peerB", command: "echo ok" } } },
    controlOAuth
  );
  assert.equal(ctrlRes.isError, false, "OAuth local.control should allow remote run_shell");
  assert.equal(forwarded.length, 2);
});

test("control_pin is enforced for remote control tools and stripped before forwarding to peer", async () => {
  const { registry, forwarded } = createTestHarness({ controlPin: "9876" });
  const readOnlyOAuth = { kind: "oauth", scope: "local.read", clientId: "client-pin" };

  const badPin = await registry.callTool(
    { params: { name: "run_shell", arguments: { device: "peerB", command: "echo hi", control_pin: "0000" } } },
    readOnlyOAuth
  );
  assert.equal(badPin.isError, true);
  assert.equal(forwarded.length, 0);

  const okPin = await registry.callTool(
    { params: { name: "run_shell", arguments: { device: "peerB", command: "echo hi", control_pin: "9876" } } },
    readOnlyOAuth
  );
  assert.equal(okPin.isError, false);
  assert.equal(forwarded.length, 1);
  assert.equal("control_pin" in (forwarded[0].args || {}), false, "local control_pin must never be forwarded to remote peer");
});

test("inbound peers are blocked from multi-hop pivoting via @peerId, deep links, or remote phone tools", async () => {
  const { gateway, forwarded } = createTestHarness();

  // 1. @peerB/codex multi-hop via agent_dispatch
  const hopDispatch = await gateway.executeInboundToolCall({
    peerDeviceId: "dev-peer-c",
    permission: "readwrite",
    name: "agent_dispatch",
    arguments: { target: "@peerB/codex", prompt: "pivot" },
  });
  assert.equal(hopDispatch.isError, true);
  assert.equal(hopDispatch.structuredContent?.code, "CROSS_DEVICE_HOP_DENIED");
  assert.equal(forwarded.length, 0);

  // 2. deep link multi-hop via agent_notify
  const hopNotify = await gateway.executeInboundToolCall({
    peerDeviceId: "dev-peer-c",
    permission: "readwrite",
    name: "agent_notify",
    arguments: { to_agent: "localmcp://open/remote/chat/dev-peer-b/codex/session/sess-1", message: "pivot" },
  });
  assert.equal(hopNotify.isError, true);
  assert.equal(hopNotify.structuredContent?.code, "CROSS_DEVICE_HOP_DENIED");
  assert.equal(forwarded.length, 0);

  // 3. Direct callTool defense-in-depth with forwarded peer authContext
  const directHop = await gateway.callTool(
    "read_file",
    { device: "peerB", path: "README.md" },
    { kind: "peer", peerId: "dev-peer-c", permission: "readwrite", scope: "local.control", forwarded: true },
    null
  );
  assert.equal(directHop.isError, true);
  assert.equal(directHop.structuredContent?.code, "CROSS_DEVICE_HOP_DENIED");
  assert.equal(forwarded.length, 0);
});
