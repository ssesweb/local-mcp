import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectWorkBuddyUsage, scanWorkBuddyUsage } from "../../src/ui/sessions/workbuddy-usage.js";
import { createWorkBuddyUsageObserver } from "../../src/ui/sessions/workbuddy-usage-observer.js";
import { openUiDb } from "../../src/ui/ui-db.js";
import { removeUsageFixture } from "./helpers/usage-fixture.mjs";

test("WorkBuddy counts tool requests and attributes subagent usage to parent", () => {
  const tool = { id: "tool", type: "function_call", timestamp: 1, sessionId: "child", providerData: { rawUsage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 60, cache_read_input_tokens: 50, cache_creation_input_tokens: 10, completion_thinking_tokens: 5 } } };
  const message = { id: "reply", type: "message", role: "assistant", timestamp: 2, sessionId: "parent", providerData: { usage: { inputTokens: 40, outputTokens: 5, inputTokensDetails: [{ cached_tokens: 15 }] } } };
  const result = collectWorkBuddyUsage([
    { parentSessionId: "parent", event: tool },
    { parentSessionId: "parent", event: tool },
    { event: message },
    { event: { ...message, id: "user", role: "user" } },
  ]);
  assert.equal(result.requestCount, 2);
  assert.equal(result.inputTokens, 55);
  assert.equal(result.outputTokens, 25);
  assert.equal(result.cacheReadTokens, 75);
  assert.equal(result.cacheCreationTokens, 10);
  assert.equal(result.totalTokens, 165);
  assert.equal(result.cacheHitRate, 75 / 140);
  assert.equal(result.bySession.parent.requestCount, 2);
  assert.equal(result.bySession.parent.usageVersion, 2);
  assert.equal(result.bySession.child, undefined);
});

test("WorkBuddy scans parent, subagent, and CodeBuddy logs, caches files, and flags torn lines", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "workbuddy-usage-"));
  t.after(() => removeUsageFixture(home, ["workbuddy-usage-"]));
  const project = path.join(home, ".workbuddy", "projects", "project");
  const cbProject = path.join(home, ".codebuddy", "projects", "cb");
  const subDir = path.join(project, "parent", "subagents");
  mkdirSync(subDir, { recursive: true });
  mkdirSync(cbProject, { recursive: true });
  const line = (id, sessionId, input) => `${JSON.stringify({ id, sessionId, timestamp: 1, type: "function_call", providerData: { rawUsage: { prompt_tokens: input } } })}\n`;
  writeFileSync(path.join(project, "parent.jsonl"), line("a", "parent", 3));
  writeFileSync(path.join(cbProject, "cb1.jsonl"), line("c", "cb1", 5));
  writeFileSync(path.join(subDir, "agent.jsonl"), `${line("b", "child", 4)}{`);
  const cache = new Map();
  let result = scanWorkBuddyUsage(home, {}, { includeRequests: true, cache });
  assert.equal(result.available, true);
  assert.equal(result.complete, false);
  assert.equal(result.incompleteFiles, 1);
  assert.equal(result.files, 3);
  assert.equal(result.totalTokens, null);
  assert.equal(result.partialUsage.totalTokens, 12);
  assert.equal(result.partialUsage.bySession.parent.requestCount, 2);
  assert.equal(result.partialUsage.requests.get("workbuddy:parent:b").totalTokens, 4);

  // Unchanged torn file should be negative-cached without re-reading
  const cachedPass = scanWorkBuddyUsage(home, {}, { cache });
  assert.equal(cachedPass.complete, false);
  assert.equal(cachedPass.incompleteFiles, 1);
  assert.equal(cachedPass.scannedFiles, 0);
  assert.equal(cachedPass.reusedFiles, 3);

  writeFileSync(path.join(subDir, "agent.jsonl"), line("b", "child", 4));
  result = scanWorkBuddyUsage(home, {}, { cache });
  assert.equal(result.complete, true);
  assert.equal(result.totalTokens, 12);
  assert.equal(result.scannedFiles, 1);
  assert.equal(result.reusedFiles, 2);
});

test("WorkBuddy background observer publishes a complete local scan and updates uiDb", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "workbuddy-observer-"));
  const project = path.join(home, ".workbuddy", "projects", "project");
  mkdirSync(project, { recursive: true });
  const event = { id: "a", sessionId: "s", timestamp: 1, type: "function_call", providerData: { rawUsage: { prompt_tokens: 3 } } };
  writeFileSync(path.join(project, "s.jsonl"), `${JSON.stringify(event)}\n`);
  let resolveResult;
  const done = new Promise((resolve) => { resolveResult = resolve; });
  const observer = createWorkBuddyUsageObserver({ homeDir: home, env: {}, onUpdate: (value) => { if (value) resolveResult(value); } });
  t.after(async () => { await observer.close(); removeUsageFixture(home, ["workbuddy-observer-"]); });
  assert.equal(observer.getSnapshot(), null);
  let timer;
  try {
    const result = await Promise.race([done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("observer timeout")), 5000); })]);
    assert.equal(result.totalTokens, 3);
    assert.equal(result.complete, true);

    const db = openUiDb(":memory:");
    try {
      db.upsertSessions([{ id: "workbuddy:s", sessionId: "s", engine: "workbuddy", title: "WB", sourceMtimeMs: 10, usage: { contextTokens: 99, totalTokens: 999 } }]);
      assert.equal(db.getEngineUsageSummary().get("workbuddy").totalTokensObserved, 0);
      assert.equal(db.replaceObservedUsage("workbuddy", result.bySession), 1);
      assert.equal(db.getSession("workbuddy:s").usage.totalTokens, 3);
    } finally { db.close(); }
  } finally { clearTimeout(timer); }
});
