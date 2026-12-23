import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseGeminiChatFile } from "../../src/ui/sessions/gemini.js";
import { scanGeminiUsage } from "../../src/ui/sessions/gemini-usage.js";
import { createGeminiUsageObserver } from "../../src/ui/sessions/gemini-usage-observer.js";
import { openUiDb } from "../../src/ui/ui-db.js";
import { removeUsageFixture } from "./helpers/usage-fixture.mjs";

test("Gemini accumulates request usage and deduplicates message snapshots", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "localmcp-gemini-usage-"));
  t.after(() => removeUsageFixture(dir, ["localmcp-gemini-usage-"]));
  const file = path.join(dir, "session.json");
  writeFileSync(file, JSON.stringify({ sessionId: "s", messages: [
    { type: "user", tokens: { input: 9999 } },
    { id: "a", type: "gemini", tokens: { input: 100, cached: 60, output: 10, thoughts: 5 } },
    { id: "a", type: "gemini", tokens: { input: 100, cached: 60, output: 12, thoughts: 5 } },
    { id: "b", type: "gemini", tokens: { input: 200, cached: 150, output: 20 } },
    { id: "c", type: "gemini", tokens: { input: 5, cached: 20, output: 1 } },
  ] }));
  const usage = parseGeminiChatFile(file).usage;
  assert.deepEqual(usage, {
    contextTokens: 5,
    inputTokens: 90,
    outputTokens: 38,
    cacheReadTokens: 230,
    cacheCreationTokens: 0,
    totalTokens: 358,
    cacheHitRate: 230 / 320,
    requestCount: 3,
    inputTokenSemantics: 2,
    usageVersion: 2,
    usageSource: "gemini-session",
  });
});

test("Gemini full scan exceeds 500 sessions, flags corrupt JSON, and caches unchanged files", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "gemini-scan-"));
  t.after(() => removeUsageFixture(home, ["gemini-scan-"]));
  const chatsDir = path.join(home, ".gemini", "tmp", "proj", "chats");
  mkdirSync(chatsDir, { recursive: true });
  for (let i = 0; i < 501; i += 1) {
    writeFileSync(
      path.join(chatsDir, `s-${i}.json`),
      JSON.stringify({ sessionId: `s-${i}`, messages: [{ id: "m1", type: "gemini", model: "gemini-2.5-pro", tokens: { input: 10, cached: 4, output: 2 } }] })
    );
  }
  const cache = new Map();
  let result = scanGeminiUsage(home, {}, { cache });
  assert.equal(result.complete, true);
  assert.equal(result.files, 501);
  assert.equal(result.requestCount, 501);
  assert.equal(result.totalTokens, 6012);
  assert.equal(result.inputTokens, 3006);
  assert.equal(result.cacheReadTokens, 2004);
  assert.equal(result.outputTokens, 1002);

  result = scanGeminiUsage(home, {}, { cache });
  assert.equal(result.scannedFiles, 0);
  assert.equal(result.reusedFiles, 501);

  writeFileSync(path.join(chatsDir, "broken.json"), "{");
  result = scanGeminiUsage(home, {}, { cache });
  assert.equal(result.complete, false);
  assert.equal(result.incompleteFiles, 1);
  assert.equal(result.totalTokens, null);

  // Unchanged corrupt JSON should be negative-cached on subsequent scans
  const cachedBroken = scanGeminiUsage(home, {}, { cache });
  assert.equal(cachedBroken.complete, false);
  assert.equal(cachedBroken.incompleteFiles, 1);
  assert.equal(cachedBroken.scannedFiles, 0);
  assert.equal(cachedBroken.reusedFiles, 502);
});

test("Gemini observer publishes complete scan and uiDb rejects legacy unversioned totals", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "gemini-obs-"));
  const chatsDir = path.join(home, ".gemini", "tmp", "proj", "chats");
  mkdirSync(chatsDir, { recursive: true });
  writeFileSync(
    path.join(chatsDir, "g1.json"),
    JSON.stringify({ sessionId: "g1", messages: [{ id: "m1", type: "gemini", tokens: { input: 50, cached: 20, output: 5 } }] })
  );
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const observer = createGeminiUsageObserver({ homeDir: home, env: {}, onUpdate: (val) => { if (val) resolveDone(val); } });
  t.after(async () => { await observer.close(); removeUsageFixture(home, ["gemini-obs-"]); });
  observer.getSnapshot();
  let timer;
  const result = await Promise.race([done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("observer timeout")), 5000); })]).finally(() => clearTimeout(timer));
  assert.equal(result.complete, true);
  assert.equal(result.totalTokens, 55);

  const db = openUiDb(":memory:");
  try {
    db.upsertSessions([{ id: "gemini:g1", sessionId: "g1", engine: "gemini", title: "G", sourceMtimeMs: 10, usage: { contextTokens: 99, totalTokens: 999 } }]);
    assert.equal(db.getEngineUsageSummary().get("gemini").totalTokensObserved, 0);
    assert.equal(db.replaceObservedUsage("gemini", result.bySession), 1);
    assert.equal(db.getSession("gemini:g1").usage.totalTokens, 55);
  } finally { db.close(); }
});
