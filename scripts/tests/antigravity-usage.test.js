import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseAntigravityEntries } from "../../src/ui/sessions/antigravity.js";
import { scanAntigravityUsage } from "../../src/ui/sessions/antigravity-usage.js";
import { createAntigravityUsageObserver } from "../../src/ui/sessions/antigravity-usage-observer.js";
import { openUiDb } from "../../src/ui/ui-db.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createSessionController } from "../../src/ui/sessions/controller.js";
import { createQuotaService } from "../../src/ui/engine-quota.js";

test("Antigravity full transcript sums completed unique steps including cache", () => {
  const events = [
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 10, output_tokens: 2, cache_read_tokens: 80 },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 10, output_tokens: 3, cache_read_tokens: 80 },
    { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 20, output_tokens: 4, cache_read_tokens: 100, cache_write_tokens: 5 },
    { step_index: 3, type: "PLANNER_RESPONSE", status: "CANCELED", input_tokens: 500, output_tokens: 50 },
    { step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 999 },
    { step_index: 4, type: "PLANNER_RESPONSE", status: "CANCELED", input_tokens: 999 },
  ];
  const lines = events.map((event) => JSON.stringify(event));
  const opts = { id: "agy-test", logFile: "transcript_full.jsonl", mtimeMs: Date.now(), needFull: true };
  const full = parseAntigravityEntries((onLine) => { for (const line of lines) onLine(line); return { size: 1 }; }, opts);
  assert.equal(full.usage.inputTokens, 30);
  assert.equal(full.usage.outputTokens, 7);
  assert.equal(full.usage.cacheReadTokens, 180);
  assert.equal(full.usage.cacheCreationTokens, 5);
  assert.equal(full.usage.totalTokens, 222);
  assert.equal(full.usage.cacheHitRate, 180 / 215);
  assert.equal(full.usage.inputTokenSemantics, 2);

  const partial = parseAntigravityEntries({ headLines: lines.slice(0, 1), tailLines: lines.slice(1) }, opts);
  assert.equal(partial.usage.totalTokens, undefined);
  const noPath = parseAntigravityEntries({ headLines: [], tailLines: lines }, { id: "agy-no-path", mtimeMs: Date.now(), needFull: true });
  assert.equal(noPath.usage.totalTokens, undefined);
});

test("Antigravity usage scans past the session display limit and invalidates changed files", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "localmcp-agy-usage-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const event = JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", step_index: 1, input_tokens: 1, cache_read_tokens: 2, output_tokens: 3 });
  const logFile = (root, id) => path.join(home, ".gemini", root, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
  for (let index = 0; index < 501; index++) {
    const file = logFile("antigravity", `session-${index}`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${event}\n${event}\n`);
  }
  const duplicate = logFile("antigravity-cli", "session-0");
  mkdirSync(path.dirname(duplicate), { recursive: true });
  writeFileSync(duplicate, `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", step_index: 1, input_tokens: 10, cache_read_tokens: 2, output_tokens: 3 })}\n`);
  const cache = new Map();
  const first = scanAntigravityUsage(home, cache);
  assert.equal(first.complete, true);
  assert.equal(first.requestCount, 501);
  assert.equal(first.totalTokens, 3015);
  assert.equal(first.scannedFiles, 501);
  const second = scanAntigravityUsage(home, cache);
  assert.equal(second.scannedFiles, 0);
  assert.equal(second.reusedFiles, 501);
  appendFileSync(logFile("antigravity", "session-1"), `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", step_index: 2, input_tokens: 10 })}\n`);
  const third = scanAntigravityUsage(home, cache);
  assert.equal(third.scannedFiles, 1);
  assert.equal(third.totalTokens, 3025);
});

test("Antigravity usage replaces legacy cached totals and survives unchanged summaries", () => {
  const db = openUiDb(":memory:");
  try {
    const session = { id: "antigravity:s1", sessionId: "s1", engine: "antigravity", title: "Session", sourceMtimeMs: 1000, sourceSize: 20, usage: { contextTokens: 50, totalTokens: 99999 } };
    db.upsertSessions([session]);
    assert.equal(db.getSession(session.id).usage.totalTokens, undefined);
    const totals = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheCreationTokens: 2, totalTokens: 117, inputTokenSemantics: 2, usageVersion: 2, usageSource: "agy-full-scan" };
    assert.equal(db.replaceAntigravityUsage({ s1: totals }), 1);
    assert.equal(db.replaceAntigravityUsage({ s1: totals }), 0);
    assert.equal(db.getSession(session.id).usage.totalTokens, 117);
    db.upsertSessions([{ ...session, usage: { contextTokens: 60 } }]);
    assert.equal(db.getSession(session.id).usage.totalTokens, 117);
    assert.equal(db.getSession(session.id).usage.contextTokens, 60);
    db.upsertSessions([{ ...session, usage: { contextTokens: 70, totalTokens: 9, usageVersion: 2, usageSource: "agy-transcript" } }]);
    assert.equal(db.getSession(session.id).usage.totalTokens, 117);
    assert.equal(db.replaceAntigravityUsage({}), 1);
    assert.equal(db.getSession(session.id).usage.totalTokens, undefined);
  } finally { db.close(); }
});

test("Antigravity background observer publishes a complete result without blocking", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "localmcp-agy-worker-"));
  const file = path.join(home, ".gemini", "antigravity", "brain", "session-1", ".system_generated", "logs", "transcript_full.jsonl");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", step_index: 1, input_tokens: 4, cache_read_tokens: 6, output_tokens: 2 })}\n`);
  let resolveUpdate;
  const updated = new Promise((resolve) => { resolveUpdate = resolve; });
  const observer = createAntigravityUsageObserver({ homeDir: home, env: {}, onUpdate: resolveUpdate });
  t.after(async () => { await observer.close(); rmSync(home, { recursive: true, force: true }); });
  assert.equal(observer.getSnapshot(), null);
  let timeout;
  let result;
  try {
    result = await Promise.race([updated, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("observer timeout")), 5000); })]);
  } finally { clearTimeout(timeout); }
  assert.equal(result.complete, true);
  assert.equal(result.totalTokens, 12);
  assert.equal(result.cacheHitRate, 0.6);
  assert.equal(result.bySession["session-1"].totalTokens, 12);
  assert.equal(observer.getSnapshot().totalTokens, 12);
});

test("Antigravity background observer retries an incomplete file", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "localmcp-agy-retry-"));
  const file = path.join(home, ".gemini", "antigravity", "brain", "session-1", ".system_generated", "logs", "transcript_full.jsonl");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{\n");
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  let failures = 0;
  const observer = createAntigravityUsageObserver({
    homeDir: home,
    env: {},
    retryIntervalMs: 30,
    onUpdate: (value) => {
      if (!value) {
        failures++;
        writeFileSync(file, `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", step_index: 1, input_tokens: 12 })}\n`);
      } else resolveDone(value);
    },
  });
  t.after(async () => { await observer.close(); rmSync(home, { recursive: true, force: true }); });
  observer.getSnapshot();
  let timeout;
  try {
    const result = await Promise.race([done, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("retry timeout")), 5000); })]);
    assert.equal(failures, 1);
    assert.equal(result.totalTokens, 12);
  } finally { clearTimeout(timeout); }
});

test("quota view replaces stale Antigravity totals after the full scan", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "localmcp-agy-quota-"));
  const file = path.join(home, ".gemini", "antigravity", "brain", "session-1", ".system_generated", "logs", "transcript_full.jsonl");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", step_index: 1, input_tokens: 4, cache_read_tokens: 6, output_tokens: 2 })}\n`);
  const dbPath = path.join(home, "ui.sqlite");
  const db = openUiDb(dbPath);
  db.upsertSessions([{ id: "antigravity:session-1", sessionId: "session-1", engine: "antigravity", title: "Session", sourcePath: file, sourceMtimeMs: 1, usage: { contextTokens: 20, totalTokens: 99999 } }]);
  db.close();
  const hub = {
    events: new EventEmitter(),
    probeEngines: () => [{ engine: "antigravity", installed: false, available: false }],
    providers: new Map(),
    store: { listRegistered: () => [], listTasks: () => [], baseDir: path.join(home, "hub") },
  };
  const config = createRuntimeConfig({ cwd: home, env: { ALLOW_AGENTS: "1", ALLOWED_ROOTS: home } });
  const controller = createSessionController({ config, agentHub: hub, homeDir: home, dbPath, env: {}, enableBackgroundSync: false, enableTurnIndexer: false });
  t.after(() => { controller.close(); rmSync(home, { recursive: true, force: true }); });
  const readTotal = async () => (await controller.getQuotaOverview({ refresh: true })).engines.find((item) => item.engine === "antigravity")?.usageSummary?.totalTokensObserved;
  assert.notEqual(await readTotal(), 99999);
  const deadline = Date.now() + 5000;
  let total = 0;
  while (Date.now() < deadline && total !== 12) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    total = await readTotal();
  }
  assert.equal(total, 12);
  const overview = await controller.getQuotaOverview({ refresh: true });
  assert.equal(overview.engines.find((item) => item.engine === "antigravity").usageSummary.usageCoverage, "retained_local_logs");
  assert.equal(controller.uiDb.getSession("antigravity:session-1").usage.totalTokens, 12);
});

test("quota invalidation does not cache an older in-flight snapshot", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "localmcp-quota-race-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, "agy.exe");
  writeFileSync(bin, "");
  let total = 100;
  let release;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  let calls = 0;
  const service = createQuotaService({
    homeDir: home,
    env: { AGY_BIN: bin },
    autoStart: false,
    perEngineTimeoutMs: 3000,
    getProbes: () => [{ engine: "antigravity", installed: true, available: true, hasAgyCli: true, executable: bin }],
    getUsageSummaryMap: () => new Map([["antigravity", { engine: "antigravity", sessionCount: 1, totalTokensObserved: total }]]),
    execFileFn: async () => {
      if (++calls === 1) {
        started();
        await new Promise((resolve) => { release = resolve; });
      }
      return { stdout: JSON.stringify({ command: { data: { groups: [{ name: "Test", buckets: [] }] } } }) };
    },
  });
  t.after(() => service.close());
  const first = service.getOverview();
  await startedPromise;
  total = 200;
  service.invalidateCache();
  const next = await service.getOverview();
  assert.equal(next.engines.find((item) => item.engine === "antigravity").usageSummary.totalTokensObserved, 200);
  release();
  await first;
  assert.equal(service.getCachedOverview().engines.find((item) => item.engine === "antigravity").usageSummary.totalTokensObserved, 200);
});

test("Antigravity negative-caches unchanged broken transcripts and bounds retries", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "localmcp-agy-negcache-"));
  const file = path.join(home, ".gemini", "antigravity", "brain", "session-1", ".system_generated", "logs", "transcript_full.jsonl");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{\n");
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const cache = new Map();
  const pass1 = scanAntigravityUsage(home, cache);
  assert.equal(pass1.complete, false);
  assert.equal(pass1.scannedFiles, 1);
  assert.equal(pass1.reusedFiles, 0);

  const pass2 = scanAntigravityUsage(home, cache);
  assert.equal(pass2.complete, false);
  assert.equal(pass2.scannedFiles, 0);
  assert.equal(pass2.reusedFiles, 1);

  let updates = 0;
  const observer = createAntigravityUsageObserver({
    homeDir: home,
    env: {},
    retryIntervalMs: 15,
    onUpdate: () => { updates += 1; },
  });
  t.after(async () => { await observer.close(); });
  observer.getSnapshot();
  await new Promise((r) => setTimeout(r, 350));
  assert.ok(updates >= 1 && updates <= 3, `expected bounded retries on static broken transcript, got ${updates}`);
});
