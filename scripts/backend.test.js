import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import net from "node:net";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  RuntimeManager,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
  parseCloudflaredMetricsOrigin,
  probeLoopbackHttpHealth,
  readLastNonEmptyLogLine,
  URL_FULL_MASK,
  normalizeUrlMaskMode,
  formatMaskedPublicUrl,
} from "../desktop/runtime-manager.cjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { migrateLegacyUserData } from "../desktop/migration.cjs";
import hotUpdater from "../desktop/hot-updater.cjs";
import { createAgentHub } from "../src/agents/hub.js";
import {
  buildAgentApiEnv,
  createAntigravityAdapter,
  createClaudeAdapter,
  createCodexAdapter,
  createDefaultProviders,
  createDesktopIdeAdapter,
  createDshAdapter,
  createGeminiCliAdapter,
  createMacQuarantineError,
  createOpenCodeAdapter,
  createWorkBuddyAdapter,
  createZCodeAdapter,
  extractMacAppBundlePath,
  findBundledClaudeCandidates,
  findBundledCodexCandidates,
  findBundledDshCandidates,
  findBundledZCodeCandidates,
  inspectMacAppQuarantine,
  mintDshAuthCookie,
  readDshBrowserSessionSecret,
} from "../src/agents/providers.js";
import { createToolRegistry } from "../src/tools/registry.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { createAuthService } from "../src/core/auth.js";
import { createAuditLogger } from "../src/core/audit.js";
import { root, temporary } from "./tests/backend-test-helpers.mjs";

test("desktop launches backend, authenticates, reloads permissions and serves both protocol eras", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_WRITES = false;
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = "http://127.0.0.1:" + port;
    const headers = { "x-secret-key": manager.sessionSecret, "content-type": "application/json", accept: "application/json, text/event-stream" };
    const post = (body, extra = {}) => fetch(origin + "/mcp", { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
    const rpc = async (method, params = {}, modern = false) => {
      const routing = {};
      if (modern) {
        params = { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } };
        routing["mcp-protocol-version"] = "2026-07-28";
        routing["mcp-method"] = method;
        if (params.name) routing["mcp-name"] = params.name;
      }
      const res = await post({ jsonrpc: "2.0", id: 1, method, params }, routing);
      assert.equal(res.status, 200);
      if (method === "initialize") {
        assert.ok(res.headers.get("mcp-session-id"), "initialize should return Mcp-Session-Id header");
      } else {
        assert.equal(res.headers.get("mcp-session-id"), null);
      }
      const body = await res.json();
      assert.equal(body.error, undefined);
      return body.result;
    };
    assert.equal((await (await fetch(origin + "/health")).json()).ok, true);
    assert.equal((await fetch(origin + "/mcp", { headers: { "x-forwarded-for": "203.0.113.42" } })).status, 401);
    assert.equal((await fetch(origin + "/mcp", { headers })).status, 405);
    assert.equal((await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } })).protocolVersion, "2025-11-25");
    assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    assert.ok((await rpc("server/discover", {}, true)).supportedVersions.includes("2026-07-28"));
    const expectedPlatformToolCount = process.platform === "win32" ? 29 : process.platform === "darwin" ? 24 : 23;
    const client = new Client({ name: "local-mcp-test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp"), { requestInit: { headers: { "x-secret-key": manager.sessionSecret } } }));
      assert.equal((await client.listTools()).tools.length, expectedPlatformToolCount);
      assert.equal((await client.callTool({ name: "computer_status", arguments: {} })).structuredContent.platform, process.platform);
    } finally {
      await client.close();
    }
    const tools = (await rpc("tools/list")).tools.map(tool => tool.name);
    assert.equal(tools.length, expectedPlatformToolCount);
    assert.deepEqual((await rpc("tools/list", {}, true)).tools.map(tool => tool.name), tools);
    const invalidRoute = await post({ jsonrpc: "2.0", id: 5, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } }, { "mcp-method": "server/discover" });
    assert.equal(invalidRoute.status, 400);
    assert.equal((await invalidRoute.json()).error.code, -32020);
    const unsupported = await post({ jsonrpc: "2.0", id: 6, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } } }, { "mcp-method": "tools/list", "mcp-protocol-version": "2099-01-01" });
    assert.equal((await unsupported.json()).error.code, -32022);
    assert.equal((await post({}, { origin: "https://example.invalid" })).status, 403);
    assert.equal((await fetch(origin + "/__local_admin/state", { headers: { ...headers, forwarded: "for=unknown" } })).status, 404);
    const marker = randomUUID();
    const args = { name: "write_file", arguments: { path: "fixture.txt", content: marker, mode: "create" } };
    assert.equal((await rpc("tools/call", args)).isError, true);
    manager.settings.permissions.ALLOW_WRITES = true;
    manager.writeSessionEnvFile(port, manager.sessionSecret);
    assert.equal((await fetch(origin + "/__local_admin/reload", { method: "POST", headers })).status, 200);
    assert.equal((await rpc("tools/call", args, true)).structuredContent.bytesWritten, marker.length);
    assert.equal((await rpc("tools/call", args)).isError, true);
    assert.equal(await readFile(path.join(dir, "fixture.txt"), "utf8"), marker);
    const read = await rpc("tools/call", { name: "read_file", arguments: { path: "fixture.txt", maxBytes: 2 } });
    assert.equal(read.structuredContent.bytesRead, 2);
    for (const file of [manager.sessionEnvPath, path.dirname(dir)]) {
      assert.equal((await rpc("tools/call", { name: "read_file", arguments: { path: file } })).isError, true);
    }
    // GUIDE.md is intentionally exposed to connected agents and surfaced in computer_status & instructions
    assert.equal((await rpc("tools/call", { name: "write_file", arguments: { path: manager.guidePath, content: "- 优先使用中文简洁回复\n" } })).isError, undefined);
    const statusWithGuide = (await rpc("tools/call", { name: "computer_status", arguments: {} })).structuredContent;
    assert.ok(statusWithGuide.guide.rules.includes("优先使用中文简洁回复"));
    assert.ok((await rpc("server/discover", {}, true)).instructions.includes("优先使用中文简洁回复"));
    assert.equal((await rpc("tools/call", { name: "computer_status", arguments: { extra: true } })).isError, true);
    const audit = await readFile(path.join(manager.auditDir, "actions.jsonl"), "utf8");
    for (const value of [manager.sessionSecret, marker, manager.sessionEnvPath]) assert.ok(!audit.includes(value));
    assert.ok(audit.includes("write_file"));

    // Desktop invocation log reader & live SSE audit stream must surface actions.jsonl entries cleanly
    const initialRecords = manager.readLogs("audit", 100);
    assert.ok(initialRecords.length >= 5, "readLogs('audit') should return recorded tool invocations");
    assert.ok(initialRecords.some(r => r.tool === "write_file" && r.level === "info" && r.message.includes("密钥鉴权")));
    assert.ok(initialRecords.some(r => r.tool === "read_file" && r.level === "error" && r.message.includes("调用失败")));

    manager.sessionPort = port;
    manager.ensureBackendSse(port, manager.sessionSecret);
    for (let w = 0; w < 30 && !manager.sseResponse; w += 1) {
      await delay(50);
    }
    await delay(50);
    const liveEventPromise = once(manager, "audit-event");
    await rpc("tools/call", { name: "computer_status", arguments: {} });
    const [liveEvent] = await liveEventPromise;
    assert.equal(liveEvent.tool, "computer_status");
    assert.equal(liveEvent.ok, true);
    const afterLiveRecords = manager.readLogs("audit", 100);
    assert.equal(afterLiveRecords.at(-1).tool, "computer_status");

    await manager.clearLog("audit");
    assert.deepEqual(manager.readLogs("audit", 100), []);
    manager.stopBackendSse();
  } finally {
    await manager.dispose();
  }
});

test("migration restores desktop settings once", async t => {
  const dir = await temporary(t);
  const legacy = path.join(dir, "previous", ".mcp-artifacts");
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, "desktop-settings.json"), "{}");
  const options = { appDataDir: dir, targetDataDir: path.join(dir, "local-mcp"), legacyNames: ["previous"] };
  assert.ok(migrateLegacyUserData(options).migrated);
  assert.equal(migrateLegacyUserData(options).reason, "already_initialized");
});

test("MCP localmcp_info tool verifies full installer SHA-256, rejects corrupted binaries, and triggers post-response request-full-apply", async t => {
  const dataDir = await temporary(t);
  const payload = Buffer.alloc(192 * 1024, 0x42);
  const validSha = createHash("sha256").update(payload).digest("hex");
  const badSha = "f".repeat(64);
  const assetName =
    process.platform === "darwin"
      ? "LocalMCP-9.9.9-mac-arm64.zip"
      : process.platform === "linux"
      ? "LocalMCP-9.9.9-linux-x64.AppImage"
      : "LocalMCP-9.9.9-win-x64.msi";
  let srvOrigin = "";
  const updateSrv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        version: "9.9.9",
        notes: ["Full installer SHA-256 verified"],
        releasePage: srvOrigin + "/release",
        downloads: {
          winSetup: srvOrigin + "/LocalMCP-9.9.9-win-x64.msi",
          macZip: srvOrigin + "/LocalMCP-9.9.9-mac-arm64.zip",
          linuxAppImage: srvOrigin + "/LocalMCP-9.9.9-linux-x64.AppImage",
          linuxArm64AppImage: srvOrigin + "/LocalMCP-9.9.9-linux-x64.AppImage",
          checksums: srvOrigin + "/SHA256SUMS.txt",
        },
      }));
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(
        validSha +
          "  LocalMCP-9.9.9-win-x64.msi\n" +
          validSha +
          "  LocalMCP-9.9.9-mac-arm64.zip\n" +
          validSha +
          "  LocalMCP-9.9.9-linux-x64.AppImage\n"
      );
      return;
    }
    if (
      req.url === "/LocalMCP-9.9.9-win-x64.msi" ||
      req.url === "/LocalMCP-9.9.9-mac-arm64.zip" ||
      req.url === "/LocalMCP-9.9.9-linux-x64.AppImage"
    ) {
      if (req.method === "HEAD") return res.writeHead(200, { "content-length": String(payload.length) }).end();
      return res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(payload.length) }).end(payload);
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => updateSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => { updateSrv.closeAllConnections?.(); updateSrv.close(); });
  srvOrigin = "http://127.0.0.1:" + updateSrv.address().port;
  const manager = new RuntimeManager(root, { dataDir, isBundled: true, mode: "installed", updateSources: [srvOrigin + "/version.json"], allowLoopbackPatchForTests: true });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dataDir];
  const port = await manager.pickFreePort();
  manager.sessionPort = port;
  manager.sessionSecret = manager.settings.persistedSecretKey;
  manager.publicOrigin = "https://self-update-keep-alive.trycloudflare.com";
  manager.phase = "connected";
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  const fullApplyEvents = [];
  manager.on("request-full-apply", (prep) => fullApplyEvents.push(prep));
  try {
    await manager.spawnBackend(manager.generation, port);
    const mcpUrl = "http://127.0.0.1:" + port + "/mcp";
    const callMcp = async (name, args = {}) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { "x-secret-key": manager.sessionSecret, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result.structuredContent;
    };
    const checkRes = await callMcp("localmcp_info", { action: "check" });
    assert.equal(checkRes.hasUpdate, true);
    assert.equal(checkRes.updateMode, "full");
    assert.equal(checkRes.expectedBytes, payload.length);
    manager.updateInfo.sha256Map = { [assetName]: badSha };
    await assert.rejects(() => manager.downloadAndPrepareUpdate(), /SHA-256/);
    assert.equal(existsSync(path.join(manager.downloadsDir, assetName)), false);
    manager.updateInfo.sha256Map = { [assetName]: validSha };
    const applyRes = await callMcp("localmcp_info", { action: "apply" });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.mode, "full-installer");
    assert.equal(applyRes.sha256, validSha);
    for (let i = 0; i < 40 && fullApplyEvents.length === 0; i++) await delay(100);
    assert.equal(fullApplyEvents.length, 1);
    assert.equal(existsSync(fullApplyEvents[0].installerPath), true);
  } finally {
    await manager.dispose();
  }
});
