import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { PassThrough, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import test from "node:test";
import {
  RuntimeManager,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
  parseCloudflaredMetricsOrigin,
  isCloudflaredClientCancelNoise,
  isCloudflaredProxyCancelBurstEvent,
  isCloudflaredFakeIpLog,
  classifyLogLineLevel,
  probeLoopbackHttpHealth,
  readLastNonEmptyLogLine,
} from "../../desktop/runtime-manager.cjs";
import {
  extractCpuTag,
  extractGpuTag,
  extractHardwareTag,
  extractCleanHostnameSlug,
  sanitizeTunnelSubdomainPrefix,
  detectLocalGpuNames,
} from "../../desktop/tunnel-subdomain.cjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import frp from "../../desktop/frp-helper.cjs";
import tsfunnel from "../../desktop/tsfunnel-helper.cjs";
import { root, temporary } from "./backend-test-helpers.mjs";

test("cloudflare_auth fast reconnect skips list/create/route, invalidates deleted tunnel cache, and protects http2 preference from control-plane errors", async (t) => {
  const dir = await temporary(t);
  const cfDir = path.join(dir, ".cloudflared");
  await mkdir(cfDir, { recursive: true });
  const initialTunnelId = "33333333-4444-4555-8666-777777777777";
  const recreatedTunnelId = "44444444-5555-4666-8777-888888888888";
  await writeFile(path.join(cfDir, "cert.pem"), "-----BEGIN ARGO TUNNEL TOKEN-----\ntest\n-----END ARGO TUNNEL TOKEN-----\n", "utf8");
  await writeFile(path.join(cfDir, `${initialTunnelId}.json`), `{"TunnelID":"${initialTunnelId}"}\n`, "utf8");
  await writeFile(path.join(cfDir, `${recreatedTunnelId}.json`), `{"TunnelID":"${recreatedTunnelId}"}\n`, "utf8");

  const cmdLogPath = path.join(dir, "cf-auth-cmds.jsonl");
  const preloadPath = path.join(dir, "fake-cf-fast-auth-preload.cjs");
  await writeFile(
    preloadPath,
    [
      '"use strict";',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const Module = require("node:module");',
      'if (path.basename(process.argv[1] || "") === "tunnel") {',
      "  const args = process.argv.slice(1);",
      "  Module.runMain = () => {",
      '    const sub = args.includes("run") ? "run" : (args[1] || "unknown");',
      '    const protoIdx = args.indexOf("--protocol");',
      '    const proto = protoIdx >= 0 ? args[protoIdx + 1] : "";',
      '    const cfgIdx = args.indexOf("--config");',
      '    const cfgPath = cfgIdx >= 0 ? args[cfgIdx + 1] : "";',
      '    let cfgTunnelId = "";',
      '    if (cfgPath && fs.existsSync(cfgPath)) {',
      '      const yml = fs.readFileSync(cfgPath, "utf8");',
      '      const m = yml.match(/^tunnel:\\s*([^\\r\\n#]+)/m);',
      '      if (m) cfgTunnelId = m[1].trim();',
      "    }",
      '    if (process.env.__FAKE_CF_CMD_LOG) {',
      '      fs.appendFileSync(process.env.__FAKE_CF_CMD_LOG, JSON.stringify({ sub, proto, cfgTunnelId, args }) + "\\n", "utf8");',
      "    }",
      '    const mode = process.env.__FAKE_CF_FAST_MODE || "ok";',
      '    if (sub === "list") {',
      '      if (mode === "list_fail") {',
      '        process.stderr.write("failed to list tunnels: dial tcp api.cloudflare.com:443: i/o timeout\\n");',
      "        process.exit(1);",
      "      }",
      '      if (mode === "list_empty_create_exists") {',
      '        process.stdout.write("[]\\n");',
      "        process.exit(0);",
      "      }",
      '      if (mode === "stale_cache_recreate") {',
      '        process.stdout.write("[]\\n");',
      "        process.exit(0);",
      "      }",
      '      process.stdout.write(JSON.stringify([{ id: process.env.__FAKE_CF_TUNNEL_ID, name: "mcp-local-control" }]) + "\\n");',
      "      process.exit(0);",
      "    }",
      '    if (sub === "create") {',
      '      if (mode === "list_empty_create_exists") {',
      '        process.stderr.write("failed to create tunnel: tunnel with name already exists\\n");',
      "        process.exit(1);",
      "      }",
      '      const nextId = process.env.__FAKE_CF_CREATE_ID;',
      '      process.stdout.write("Created tunnel mcp-local-control with id " + nextId + "\\n");',
      "      process.exit(0);",
      "    }",
      '    if (sub === "route") {',
      "      process.exit(0);",
      "    }",
      '    if (sub === "run") {',
      '      if (mode === "stale_cache_recreate" && cfgTunnelId === process.env.__FAKE_CF_TUNNEL_ID) {',
      '        process.stderr.write("ERR Failed to serve tunnel connection error=\\"tunnel not found\\"\\n");',
      "        process.exit(1);",
      "      }",
      '      process.stderr.write("2026-12-11T10:00:01Z INF Registered tunnel connection connIndex=0\\n");',
      "      setInterval(() => {}, 1000);",
      "    }",
      "  };",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  const readCmdLog = async () => {
    if (!existsSync(cmdLogPath)) return [];
    const raw = (await readFile(cmdLogPath, "utf8")).trim();
    return raw ? raw.split(/\r?\n/).map((l) => JSON.parse(l)) : [];
  };

  const prevNodeOptions = process.env.NODE_OPTIONS;
  const prevTunnelId = process.env.__FAKE_CF_TUNNEL_ID;
  const prevCreateId = process.env.__FAKE_CF_CREATE_ID;
  const prevCmdLog = process.env.__FAKE_CF_CMD_LOG;
  const prevFastMode = process.env.__FAKE_CF_FAST_MODE;

  const manager1 = new RuntimeManager(root, { dataDir: dir });
  manager1.cfConfigDir = cfDir;
  manager1.hasCloudflareCert = () => true;
  manager1.resolveCloudflaredBinary = () => process.execPath;
  manager1.settings.cfAuthHostname = "mcp-fast.example.com";
  manager1.settings.cfAuthTunnelName = "mcp-local-control";
  manager1.verifyPublicEndpoint = async () => true;
  manager1.rememberCloudflareProtocolPreference("http2", { reason: "test_seed" });

  let manager2 = null;
  let manager3 = null;
  try {
    const preloadOpt = `--require "${preloadPath.replace(/\\/g, "/")}"`;
    process.env.NODE_OPTIONS = prevNodeOptions ? `${prevNodeOptions} ${preloadOpt}` : preloadOpt;
    process.env.__FAKE_CF_TUNNEL_ID = initialTunnelId;
    process.env.__FAKE_CF_CREATE_ID = recreatedTunnelId;
    process.env.__FAKE_CF_CMD_LOG = cmdLogPath;

    // 1. Initial connect persists cloudflareAuth alongside remembered http2 preference
    process.env.__FAKE_CF_FAST_MODE = "ok";
    const origin1 = await manager1.connectAndVerifyTunnel("cloudflare_auth", manager1.generation, 14301, "sec-1");
    assert.equal(origin1, "https://mcp-fast.example.com");
    await manager1.killTunnelOnly();

    const state1 = JSON.parse(await readFile(manager1.tunnelStatePath, "utf8"));
    assert.equal(state1.preferredCloudflareProtocol, "http2");
    assert.equal(state1.cloudflareAuth.tunnelName, "mcp-local-control");
    assert.equal(state1.cloudflareAuth.tunnelId, initialTunnelId);
    assert.equal(state1.cloudflareAuth.hostname, "mcp-fast.example.com");
    assert.equal(state1.cloudflareAuth.credentialsFile, path.join(cfDir, `${initialTunnelId}.json`));
    const cmds1 = await readCmdLog();
    assert.deepEqual(cmds1.map((c) => c.sub), ["list", "route", "run"]);

    // 2. Fast Reconnect Path on restart/reconnect skips list/create/route completely and directly runs http2
    await rm(cmdLogPath, { force: true });
    manager2 = new RuntimeManager(root, { dataDir: dir });
    manager2.cfConfigDir = cfDir;
    manager2.hasCloudflareCert = () => true;
    manager2.resolveCloudflaredBinary = () => process.execPath;
    manager2.settings.cfAuthHostname = "mcp-fast.example.com";
    manager2.settings.cfAuthTunnelName = "mcp-local-control";
    manager2.verifyPublicEndpoint = async () => true;

    const origin2 = await manager2.connectAndVerifyTunnel("cloudflare_auth", manager2.generation, 14302, "sec-2");
    assert.equal(origin2, "https://mcp-fast.example.com");
    await manager2.killTunnelOnly();
    const cmds2 = await readCmdLog();
    assert.deepEqual(cmds2.map((c) => c.sub), ["run"], "Fast reconnect must invoke only tunnel run");
    assert.equal(cmds2[0].proto, "http2");
    assert.equal(cmds2[0].cfgTunnelId, initialTunnelId);

    // 3. When hostname changes and tunnel list fails, local tunnelId + credentials for matching tunnelName are reused without calling tunnel create
    await rm(cmdLogPath, { force: true });
    process.env.__FAKE_CF_FAST_MODE = "list_fail";
    manager2.settings.cfAuthHostname = "mcp-fast-v2.example.com";
    const origin2b = await manager2.connectAndVerifyTunnel("cloudflare_auth", manager2.generation, 14303, "sec-2b");
    assert.equal(origin2b, "https://mcp-fast-v2.example.com");
    await manager2.killTunnelOnly();
    const cmds2b = await readCmdLog();
    assert.equal(cmds2b.some((c) => c.sub === "create"), false, "Must NOT call tunnel create when tunnel list fails and local creds exist");
    assert.deepEqual(cmds2b.map((c) => c.sub), ["list", "route", "run"]);
    assert.equal(manager2.getPreferredCloudflareProtocol(), "http2");

    // 4. When cached tunnelId fails run because remote tunnel was deleted, clear stale cache, fall back to full list->create->route->run, and preserve http2
    await rm(cmdLogPath, { force: true });
    process.env.__FAKE_CF_FAST_MODE = "stale_cache_recreate";
    const origin2c = await manager2.connectAndVerifyTunnel("cloudflare_auth", manager2.generation, 14304, "sec-2c");
    assert.equal(origin2c, "https://mcp-fast-v2.example.com");
    await manager2.killTunnelOnly();
    const cmds2c = await readCmdLog();
    assert.deepEqual(
      cmds2c.map((c) => `${c.sub}:${c.proto || ""}:${c.cfgTunnelId || ""}`),
      [
        `run:http2:${initialTunnelId}`,
        "list::",
        "create::",
        "route::",
        `run:http2:${recreatedTunnelId}`,
      ]
    );
    const state2c = JSON.parse(await readFile(manager2.tunnelStatePath, "utf8"));
    assert.equal(state2c.preferredCloudflareProtocol, "http2");
    assert.equal(state2c.cloudflareAuth.tunnelId, recreatedTunnelId);

    // 5. Fresh manager with NO local tunnel cache: tunnel list failure throws retryable network error without calling tunnel create and WITHOUT clearing http2
    const cleanDir = await temporary(t);
    manager3 = new RuntimeManager(root, { dataDir: cleanDir });
    manager3.cfConfigDir = cfDir;
    manager3.hasCloudflareCert = () => true;
    manager3.resolveCloudflaredBinary = () => process.execPath;
    manager3.settings.cfAuthHostname = "mcp-clean.example.com";
    manager3.settings.cfAuthTunnelName = "mcp-local-control";
    manager3.verifyPublicEndpoint = async () => true;
    manager3.rememberCloudflareProtocolPreference("http2", { reason: "test_protect" });

    await rm(cmdLogPath, { force: true });
    process.env.__FAKE_CF_FAST_MODE = "list_fail";
    await assert.rejects(
      () => manager3.connectAndVerifyTunnel("cloudflare_auth", manager3.generation, 14305, "sec-3"),
      (err) => /列表失败/.test(err.message) && err.cfControlPlaneError === true && err.cfRetryable === true
    );
    const cmds3 = await readCmdLog();
    assert.deepEqual(cmds3.map((c) => c.sub), ["list"], "Must NOT call tunnel create or fallback to auto on tunnel list failure");
    assert.equal(manager3.getPreferredCloudflareProtocol(), "http2", "tunnel list failure must NOT clear remembered http2 preference");

    // 6. Control-plane "already exists" error during tunnel create must NOT clear remembered http2 preference or fall back to auto
    await rm(cmdLogPath, { force: true });
    process.env.__FAKE_CF_FAST_MODE = "list_empty_create_exists";
    await assert.rejects(
      () => manager3.connectAndVerifyTunnel("cloudflare_auth", manager3.generation, 14306, "sec-3"),
      /already exists/
    );
    const cmds3b = await readCmdLog();
    assert.deepEqual(cmds3b.map((c) => c.sub), ["list", "create"]);
    assert.equal(manager3.getPreferredCloudflareProtocol(), "http2", "tunnel create already exists must NOT clear remembered http2 preference");
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    if (prevTunnelId === undefined) delete process.env.__FAKE_CF_TUNNEL_ID;
    else process.env.__FAKE_CF_TUNNEL_ID = prevTunnelId;
    if (prevCreateId === undefined) delete process.env.__FAKE_CF_CREATE_ID;
    else process.env.__FAKE_CF_CREATE_ID = prevCreateId;
    if (prevCmdLog === undefined) delete process.env.__FAKE_CF_CMD_LOG;
    else process.env.__FAKE_CF_CMD_LOG = prevCmdLog;
    if (prevFastMode === undefined) delete process.env.__FAKE_CF_FAST_MODE;
    else process.env.__FAKE_CF_FAST_MODE = prevFastMode;
    await manager1.dispose();
    if (manager2) await manager2.dispose();
    if (manager3) await manager3.dispose();
  }
});
