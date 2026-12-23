import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createRuntimeConfig } from "../../src/core/config.js";
import { collectClaudeUsage, scanClaudeUsage } from "../../src/ui/sessions/claude-usage.js";
import { createClaudeUsageObserver } from "../../src/ui/sessions/claude-usage-observer.js";
import { parseSingleClaudeJsonl } from "../../src/ui/sessions/claude.js";
import { createSessionController } from "../../src/ui/sessions/controller.js";
import { openUiDb } from "../../src/ui/ui-db.js";
import { removeUsageFixture } from "./helpers/usage-fixture.mjs";

test("Claude chooses final message snapshots and retains short billed subagent requests", () => {
  const event = (id, output, stop, input = 10) => ({ type: "assistant", message: { id, stop_reason: stop, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 } } });
  const result = collectClaudeUsage([
    { sessionId: "parent", event: event("a", 2, null) },
    { sessionId: "parent", event: event("a", 4, "end_turn") },
    { sessionId: "fork", event: event("a", 5, null) },
    { sessionId: "subagent", event: event("b", 1, null) },
    { sessionId: "subagent", event: event("b", 3, null) },
  ]);
  assert.equal(result.requestCount, 2);
  assert.equal(result.inputTokens, 20);
  assert.equal(result.outputTokens, 7);
  assert.equal(result.cacheReadTokens, 40);
  assert.equal(result.cacheCreationTokens, 10);
  assert.equal(result.totalTokens, 77);
  assert.equal(result.cacheHitRate, 40 / 70);
  assert.equal(result.bySession.fork, undefined);
  assert.equal(result.bySession.parent.usageVersion, 2);
});

test("Claude scans nested subagent histories, caches unchanged files, and marks torn trailing data", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "claude-usage-"));
  t.after(() => removeUsageFixture(home, ["claude-usage-"]));
  const project = path.join(home, ".claude", "projects", "project");
  const subDir = path.join(project, "parent", "subagents", "workflows", "wf_1");
  mkdirSync(subDir, { recursive: true });
  const line = (id, sessionId, input) => `${JSON.stringify({ type: "assistant", sessionId, message: { id, usage: { input_tokens: input } } })}\n`;
  writeFileSync(path.join(project, "parent.jsonl"), line("a", "parent", 3));
  writeFileSync(path.join(subDir, "child.jsonl"), `${line("b", "child", 4)}{`);
  const cache = new Map();
  let result = scanClaudeUsage(home, {}, { cache });
  assert.equal(result.available, true);
  assert.equal(result.complete, false);
  assert.equal(result.incompleteFiles, 1);
  assert.equal(result.files, 2);
  assert.equal(result.totalTokens, null);
  assert.equal(result.partialUsage.totalTokens, 7);
  assert.equal(result.partialUsage.requestCount, 2);

  // Unchanged incomplete file should be negative-cached without re-reading
  const cachedPass = scanClaudeUsage(home, {}, { cache });
  assert.equal(cachedPass.complete, false);
  assert.equal(cachedPass.incompleteFiles, 1);
  assert.equal(cachedPass.scannedFiles, 0);
  assert.equal(cachedPass.reusedFiles, 2);

  writeFileSync(path.join(subDir, "child.jsonl"), line("b", "child", 4));
  result = scanClaudeUsage(home, {}, { cache });
  assert.equal(result.complete, true);
  assert.equal(result.totalTokens, 7);
  assert.equal(result.scannedFiles, 1);
  assert.equal(result.reusedFiles, 1);
});

test("Claude full transcript parser and quota controller replace legacy unversioned totals", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "claude-quota-"));
  const projDir = path.join(home, ".claude", "projects", "proj");
  mkdirSync(projDir, { recursive: true });
  const file = path.join(projDir, "c1.jsonl");
  const lines = [
    JSON.stringify({ type: "assistant", sessionId: "c1", message: { id: "m1", stop_reason: "end_turn", model: "claude-sonnet-4-6", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 } } }),
    JSON.stringify({ type: "assistant", sessionId: "c1", message: { id: "m2", stop_reason: "end_turn", model: "claude-sonnet-4-6", usage: { input_tokens: 15, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
  ];
  writeFileSync(file, `${lines.join("\n")}\n`);

  const parsed = parseSingleClaudeJsonl({ full: file, mtimeMs: Date.now(), size: 1 }, { sessionId: "c1", needFull: true });
  assert.equal(parsed.usage.usageVersion, 2);
  assert.equal(parsed.usage.totalTokens, 58);
  assert.equal(parsed.usage.inputTokens, 25);

  const dbPath = path.join(home, "ui.sqlite");
  const db = openUiDb(dbPath);
  db.upsertSessions([{ id: "claude:c1", sessionId: "c1", engine: "claude", title: "Session", sourcePath: file, sourceMtimeMs: 1, usage: { contextTokens: 99999, totalTokens: 88888 } }]);
  assert.equal(db.getSession("claude:c1").usage.totalTokens, undefined);
  assert.equal(db.getEngineUsageSummary().get("claude").totalTokensObserved, 0);
  db.close();

  const hub = {
    events: new EventEmitter(),
    probeEngines: () => [{ engine: "claude", installed: true, available: true }],
    providers: new Map(),
    store: { listRegistered: () => [], listTasks: () => [], baseDir: path.join(home, "hub") },
  };
  const config = createRuntimeConfig({ cwd: home, env: { ALLOW_AGENTS: "1", ALLOWED_ROOTS: home } });
  const controller = createSessionController({ config, agentHub: hub, homeDir: home, dbPath, env: {}, enableBackgroundSync: false, enableTurnIndexer: false });
  t.after(() => { controller.close(); removeUsageFixture(home, ["claude-quota-"]); });

  const deadline = Date.now() + 5000;
  let observed = null;
  while (Date.now() < deadline && observed !== 58) {
    const overview = await controller.getQuotaOverview({ refresh: true });
    observed = overview.engines.find((e) => e.engine === "claude")?.usageSummary?.totalTokensObserved ?? null;
    if (observed === 58) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(observed, 58);
  assert.equal(controller.uiDb.getSession("claude:c1").usage.totalTokens, 58);
});

test("Claude observer retries incomplete file and publishes once fixed", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "claude-obs-"));
  const dir = path.join(home, ".claude", "projects", "p");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "s.jsonl");
  writeFileSync(file, "{");
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const observer = createClaudeUsageObserver({
    homeDir: home,
    env: {},
    retryIntervalMs: 25,
    onUpdate: (val) => {
      if (val) resolveDone(val);
      else writeFileSync(file, `${JSON.stringify({ type: "assistant", sessionId: "s", message: { id: "m1", usage: { input_tokens: 9 } } })}\n`);
    },
  });
  t.after(async () => { await observer.close(); removeUsageFixture(home, ["claude-obs-"]); });
  observer.getSnapshot();
  let timer;
  try {
    const result = await Promise.race([done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("observer timeout")), 5000); })]);
    assert.equal(result.totalTokens, 9);
    assert.equal(result.complete, true);
  } finally { clearTimeout(timer); }
});
