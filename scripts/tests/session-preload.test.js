import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import { MAX_SNAPSHOT_DETAILS } from "../../src/ui/public/boot-snapshot.js";

function writeCodexJsonl(filePath, cwd, userText, assistantText, tsIso) {
  const lines = [
    JSON.stringify({ timestamp: tsIso, type: "session_meta", payload: { cwd } }),
    JSON.stringify({
      timestamp: tsIso,
      type: "event_msg",
      payload: { type: "user_message", message: userText },
    }),
    JSON.stringify({
      timestamp: tsIso,
      type: "event_msg",
      payload: { type: "agent_message", message: assistantText },
    }),
  ];
  writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
}

function postJson(port, reqPath, payload) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
        });
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

function getJson(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET" }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

test("POST /api/ui/sessions/preload batches up to 12 sessions, respects versions, and never triggers blocking RPC", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "lmcp-preload-"));
  const repo = path.join(home, "repo");
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "24");
  const agBrainDir = path.join(home, ".gemini", "antigravity", "brain");
  mkdirSync(repo, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(agBrainDir, { recursive: true });

  t.after(() => rmSync(home, { recursive: true, force: true }));

  const ids = [];
  for (let i = 0; i < 14; i += 1) {
    const uuid = `22222222-2222-4222-8222-${String(i).padStart(12, "0")}`;
    const ts = new Date(Date.now() - (14 - i) * 60_000).toISOString();
    const file = path.join(codexDir, `rollout-2026-12-24-${uuid}.jsonl`);
    writeCodexJsonl(file, repo, `User question ${i}`, `Assistant answer ${i}`, ts);
    ids.push(`codex:${uuid}`);
  }

  // Also add an Antigravity session whose live interaction RPC would sleep 500ms if ever called.
  const agUuid = "99999999-9999-4999-8999-000000000001";
  const agDir = path.join(agBrainDir, agUuid, ".system_generated", "logs");
  mkdirSync(agDir, { recursive: true });
  writeFileSync(
    path.join(agDir, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", content: "AG preload prompt" }),
      JSON.stringify({ type: "ASSISTANT_RESPONSE", content: "AG preload reply" }),
    ].join("\n") + "\n",
    "utf8"
  );
  let agLiveRpcCalls = 0;
  const slowAgProvider = {
    engine: "antigravity",
    probe: () => ({ engine: "antigravity", available: true, binary: "antigravity", transport: "native" }),
    getLiveInteraction: () =>
      new Promise((resolve) => {
        agLiveRpcCalls += 1;
        setTimeout(() => resolve({ waiting: false, running: false }), 500);
      }),
  };

  const config = createRuntimeConfig({
    cwd: home,
    env: { SECRET_KEY: "preload-secret", CONNECTION_MODE: "local", LOCAL_CONTROL_ROOTS: home, ALLOW_AGENTS: "1" },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: home,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c) => c || home,
    audit: async () => {},
    providers: new Map([["antigravity", slowAgProvider]]),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    void router.handle(req, res, new URL(req.url || "/", "http://127.0.0.1"));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(() => r()));
  });

  const port = srv.address().port;
  const listRes = await getJson(port, "/api/ui/sessions?view=recent&limit=30");
  assert.equal(listRes.status, 200);

  // Batch preload caps request to 12 unique IDs even when 14 + duplicate IDs are sent.
  const requestIds = [`antigravity:${agUuid}`, ids[0], ids[0], ...ids.slice(1)];
  const t0 = Date.now();
  const res = await postJson(port, "/api/ui/sessions/preload", { ids: requestIds, limit: 12 });
  const elapsed = Date.now() - t0;

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(agLiveRpcCalls, 0, "Preload must never trigger Antigravity live interaction RPC");
  assert.ok(elapsed < 400, `Preload should return quickly without blocking RPC, got ${elapsed}ms`);

  const returnedKeys = Object.keys(res.body.sessions || {});
  assert.ok(returnedKeys.length <= 12, `Preload must cap to 12 sessions, got ${returnedKeys.length}`);
  assert.ok(returnedKeys.length >= 1, "Preload should return cached/fast-path sessions");
  assert.equal((res.body.sessions[`antigravity:${agUuid}`]?.timeline || []).length >= 1, true);

  // Second call passing exact version must mark unchangedIds instead of resending payload.
  const versions = {};
  // Keep the version check below the four-cold-parse budget. The first request exercises the full batch.
  for (const [k, s] of Object.entries(res.body.sessions).slice(0, 2)) {
    if (s?.version) versions[k] = s.version;
  }
  assert.ok(Object.keys(versions).length > 0);
  const second = await postJson(port, "/api/ui/sessions/preload", {
    ids: Object.keys(versions),
    limit: 12,
    versions,
  });
  assert.equal(second.status, 200);
  assert.equal(Object.keys(second.body.sessions || {}).length, 0);
  assert.deepEqual(second.body.unchangedIds, Object.keys(versions));

  // GET form (used by browser to stay proxy/readonly-safe without triggering mutation origin check)
  const getQs = new URLSearchParams({ limit: "12" });
  for (const id of Object.keys(versions)) getQs.append("id", id);
  for (const [k, v] of Object.entries(versions)) getQs.append("v", `${k}=${v}`);
  const getRes = await getJson(port, `/api/ui/sessions/preload?${getQs.toString()}`);
  assert.equal(getRes.status, 200);
  assert.equal(Object.keys(getRes.body.sessions || {}).length, 0);
  assert.deepEqual(getRes.body.unchangedIds, Object.keys(versions));
});

test("preload frontend invariants: bounded snapshot, 2-slot pool, no abort cooldown lock, weak-net/hidden guards", () => {
  assert.ok(MAX_SNAPSHOT_DETAILS >= 16 && MAX_SNAPSHOT_DETAILS <= 20, `Expected MAX_SNAPSHOT_DETAILS in [16,20], got ${MAX_SNAPSHOT_DETAILS}`);
  const appSrc = readFileSync(path.resolve("src/ui/public/app.js"), "utf8");
  assert.match(appSrc, /const PRELOAD_BATCH_MAX_IDS = 12;/);
  assert.match(appSrc, /const PRELOAD_CONCURRENCY = 2;/);
  assert.match(appSrc, /if \(ctl\.signal\.aborted\) return null;\s*recordPrefetchCooldown\(prefetchKey\);/);
  assert.match(appSrc, /function canStartBackgroundPrefetch\(\)[\s\S]*?!document\.hidden[\s\S]*?!isWeakOrSaveDataNetwork\(\)/);
  assert.match(appSrc, /abortPrefetches\(\{ backgroundOnly: true \}\)/);
  assert.match(appSrc, /scheduleViewportSessionPreload\(sessListEl\)/);
  assert.match(appSrc, /schedulePersistBootSnapshot\(\);/);
  // Ensure batchPreloadSessions has zero setInterval loops.
  const batchFnStart = appSrc.indexOf("async function batchPreloadSessions(");
  const batchFnEnd = appSrc.indexOf("function scheduleViewportSessionPreload(");
  assert.ok(batchFnStart > 0 && batchFnEnd > batchFnStart);
  const batchFnBody = appSrc.slice(batchFnStart, batchFnEnd);
  assert.doesNotMatch(batchFnBody, /\bsetInterval\s*\(/);
});
