import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { collectDshUsage, mergeDshUsageSummary, scanDshUsage, scanDshUsageAsync } from "../../src/ui/sessions/dsh-usage.js";
import { decompressZstdSync, isZstdMaxOutputError, streamZstdLines } from "../../src/core/zstd-utils.js";
import { createDshUsageObserver } from "../../src/ui/sessions/dsh-usage-observer.js";
import { removeUsageFixture } from "./helpers/usage-fixture.mjs";
import { openUiDb } from "../../src/ui/ui-db.js";

test("DSH request usage excludes replayed parents and counts compaction once", () => {
  const request = { type: "assistant/message", time: 1000, data: { message: { id: "message-1" }, usage: { inputTokens: 5, outputTokens: 3, cacheReadTokens: 10, cacheWriteTokens: 2 } } };
  const compact = { type: "compaction/summary", time: 1001, data: { compactionId: "compact-1", usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 4 } } };
  const result = collectDshUsage([
    { sessionId: "parent", event: request },
    { sessionId: "fork", event: request },
    { sessionId: "parent", event: compact },
    { sessionId: "fork", event: compact },
    { sessionId: "fork", event: { ...compact, data: { usage: compact.data.usage } } },
    { sessionId: "fork", event: { ...request, time: undefined } },
  ]);
  assert.equal(result.inputTokens, 7);
  assert.equal(result.outputTokens, 4);
  assert.equal(result.cacheReadTokens, 14);
  assert.equal(result.cacheCreationTokens, 2);
  assert.equal(result.totalTokens, 27);
  assert.equal(result.requestCount, 2);
  assert.equal(result.cacheHitRate, 14 / 23);
  assert.equal(result.bySession.fork, undefined);
});

test("DSH events without message IDs deduplicate by content", () => {
  const event = { type: "assistant/message", time: 3, data: { usage: { inputTokens: 1 } } };
  const reordered = { data: { usage: { inputTokens: 1 } }, time: 3, type: "assistant/message" };
  assert.equal(collectDshUsage([{ sessionId: "a", event }, { sessionId: "b", event: reordered }]).requestCount, 1);
});

test("DSH full scan reads plain and concatenated zstd logs and marks an incomplete tail", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "dsh-usage-"));
  t.after(() => removeUsageFixture(home, ["dsh-usage-"]));
  const parent = path.join(home, ".dsh", "sessions", "project", "parent");
  const fork = path.join(home, ".dsh", "sessions", "project", "fork");
  mkdirSync(parent, { recursive: true });
  mkdirSync(fork, { recursive: true });
  const line = (id, value) => `${JSON.stringify({ type: "assistant/message", time: 3, data: { message: { id }, usage: { inputTokens: value } } })}\n`;
  writeFileSync(path.join(parent, "session.v4.jsonl.zstd"), Buffer.concat([zstdCompressSync(Buffer.from(line("a", 2))), zstdCompressSync(Buffer.from(line("b", 3)))]));
  writeFileSync(path.join(fork, "session.v4.jsonl"), `${line("a", 2)}${line("c", 4)}`);
  const cache = new Map();
  let result = scanDshUsage(home, {}, { cache });
  assert.equal(result.complete, true);
  assert.equal(result.files, 2);
  assert.equal(result.requestCount, 3);
  assert.equal(result.totalTokens, 9);
  result = scanDshUsage(home, {}, { cache });
  assert.equal(result.scannedFiles, 0);
  assert.equal(result.reusedFiles, 2);
  writeFileSync(path.join(fork, "session.v4.jsonl"), `${line("a", 2)}{`);
  result = scanDshUsage(home, {}, { cache });
  assert.equal(result.complete, false);
  assert.equal(result.totalTokens, null);
  assert.equal(result.partialUsage.totalTokens, 5);
  assert.equal(result.scannedFiles, 1);
  assert.equal(result.reusedFiles, 1);
});

test("DSH observer publishes from a worker without treating an incomplete scan as complete", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "dsh-observer-"));
  const dir = path.join(home, ".dsh", "sessions", "project", "parent");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "session.v4.jsonl");
  writeFileSync(file, "{");
  let resolveResult;
  let incompleteObserved = false;
  const done = new Promise((resolve) => { resolveResult = resolve; });
  const observer = createDshUsageObserver({ homeDir: home, env: {}, retryIntervalMs: 20, onUpdate: (value) => {
    if (value) resolveResult(value);
    else {
      incompleteObserved = true;
      writeFileSync(file, `${JSON.stringify({ type: "assistant/message", time: 1, data: { message: { id: "a" }, usage: { inputTokens: 5 } } })}\n`);
    }
  } });
  t.after(async () => { await observer.close(); removeUsageFixture(home, ["dsh-observer-"]); });
  assert.equal(observer.getSnapshot(), null);
  let timer;
  try {
    const result = await Promise.race([done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("observer timeout")), 5000); })]);
    assert.equal(result.totalTokens, 5);
    assert.equal(result.complete, true);
    assert.equal(incompleteObserved, true);
  } finally { clearTimeout(timer); }
});

test("DSH scan counts more than 500 request records without a session-list cap", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "dsh-history-"));
  t.after(() => removeUsageFixture(home, ["dsh-history-"]));
  const dir = path.join(home, ".dsh", "sessions", "project", "parent");
  mkdirSync(dir, { recursive: true });
  const lines = Array.from({ length: 501 }, (_, i) => JSON.stringify({ type: "assistant/message", time: i + 1, data: { message: { id: `m-${i}` }, usage: { inputTokens: 2, cacheReadTokens: 3, outputTokens: 1 } } }));
  writeFileSync(path.join(dir, "session.v4.jsonl"), `${lines.join("\n")}\n`);
  const result = scanDshUsage(home);
  assert.equal(result.complete, true);
  assert.equal(result.requestCount, 501);
  assert.equal(result.totalTokens, 3006);
});

test("DSH cached usage is versioned, replaced and invalidated when source changes", () => {
  const db = openUiDb(":memory:");
  try {
    const session = { id: "dsh:s", sessionId: "s", engine: "dsh", title: "Session", sourceMtimeMs: 10, usage: { contextTokens: 100, totalTokens: 999 } };
    db.upsertSessions([session]);
    assert.equal(db.getSession(session.id).usage.totalTokens, undefined);
    assert.equal(db.getEngineUsageSummary().get("dsh").totalTokensObserved, 0);
    const totals = { inputTokens: 2, outputTokens: 1, cacheReadTokens: 3, cacheCreationTokens: 0, totalTokens: 6, requestCount: 1, inputTokenSemantics: 2, usageVersion: 2, usageSource: "dsh-full-scan" };
    assert.equal(db.replaceDshUsage({ s: totals }), 1);
    assert.equal(db.getSession(session.id).usage.totalTokens, 6);
    assert.equal(db.getEngineUsageSummary().get("dsh").totalTokensObserved, 6);
    db.upsertSessions([{ ...session, usage: undefined }]);
    assert.equal(db.getSession(session.id).usage.contextTokens, 100);
    assert.equal(db.getSession(session.id).usage.totalTokens, 6);
    db.upsertSessions([{ ...session, usage: { contextTokens: 101 } }]);
    assert.equal(db.getSession(session.id).usage.totalTokens, 6);
    db.upsertSessions([{ ...session, sourceMtimeMs: 11, usage: { contextTokens: 102 } }]);
    assert.equal(db.getSession(session.id).usage.totalTokens, undefined);
    assert.equal(db.getEngineUsageSummary().get("dsh").totalTokensObserved, 0);
  } finally { db.close(); }
});

test("DSH quota summary never falls back to stale totals when the scan is incomplete", () => {
  const base = { engine: "dsh", sessionCount: 2, latestContextTokens: 10, totalTokensObserved: 999, inputTokens: 700 };
  const unavailable = mergeDshUsageSummary(base, null);
  assert.equal(unavailable.totalTokensObserved, null);
  assert.equal(unavailable.inputTokens, undefined);
  assert.equal(unavailable.latestContextTokens, 10);
  assert.equal(unavailable.usageCoverage, "retained_local_logs");
  const complete = mergeDshUsageSummary(base, { complete: true, totalTokens: 12, inputTokens: 4, outputTokens: 2, cacheReadTokens: 6, cacheCreationTokens: 0, cacheHitRate: 0.6, inputTokenSemantics: 2, requestCount: 1 });
  assert.equal(complete.totalTokensObserved, 12);
  assert.equal(complete.cacheHitRate, 0.6);
  assert.equal(complete.requestCount, 1);
});

test("DSH logs without usage remain unknown rather than zero", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "dsh-empty-"));
  t.after(() => removeUsageFixture(home, ["dsh-empty-"]));
  const dir = path.join(home, ".dsh", "sessions", "project", "session");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "session.v4.jsonl"), `${JSON.stringify({ type: "user/message", time: 1 })}\n`);
  const result = scanDshUsage(home);
  assert.equal(result.available, true);
  assert.equal(result.complete, false);
  assert.equal(result.hasUsage, false);
  assert.equal(result.totalTokens, null);
});

test("DSH negative-caches unchanged broken files, streams async zstd, and avoids double decompression on maxOutputLength", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "dsh-negcache-"));
  t.after(() => removeUsageFixture(home, ["dsh-negcache-"]));
  const dir = path.join(home, ".dsh", "sessions", "project", "s1");
  mkdirSync(dir, { recursive: true });
  const line = (id, value) => `${JSON.stringify({ type: "assistant/message", time: 3, data: { message: { id }, usage: { inputTokens: value } } })}\n`;
  const zstdFile = path.join(dir, "session.v4.jsonl.zstd");
  const zstdBuf = Buffer.concat([zstdCompressSync(Buffer.from(line("a", 5))), zstdCompressSync(Buffer.from(line("b", 7)))]);
  writeFileSync(zstdFile, zstdBuf);

  assert.throws(
    () => decompressZstdSync(zstdBuf, { maxOutputLength: 16 }),
    (err) => isZstdMaxOutputError(err)
  );

  // Sync scan caches deterministic oversized failure on unchanged file
  const syncCache = new Map();
  const s1 = scanDshUsage(home, {}, { cache: syncCache, maxSyncZstdBytes: 8 });
  assert.equal(s1.complete, false);
  assert.equal(s1.scannedFiles, 1);
  assert.equal(s1.reusedFiles, 0);
  const s2 = scanDshUsage(home, {}, { cache: syncCache, maxSyncZstdBytes: 8 });
  assert.equal(s2.complete, false);
  assert.equal(s2.scannedFiles, 0);
  assert.equal(s2.reusedFiles, 1);

  // Async streaming scan succeeds cleanly
  const asyncCache = new Map();
  const a1 = await scanDshUsageAsync(home, {}, { cache: asyncCache });
  assert.equal(a1.complete, true);
  assert.equal(a1.totalTokens, 12);
  assert.equal(a1.scannedFiles, 1);
  const a2 = await scanDshUsageAsync(home, {}, { cache: asyncCache });
  assert.equal(a2.complete, true);
  assert.equal(a2.scannedFiles, 0);
  assert.equal(a2.reusedFiles, 1);

  await assert.rejects(
    () => streamZstdLines(zstdFile, () => {}, { maxOutputBytes: 16 }),
    (err) => isZstdMaxOutputError(err)
  );

  const truncatedFile = path.join(dir, "truncated-session.jsonl.zstd");
  const incompleteFrame = zstdCompressSync(Buffer.from(line("c", 11))).subarray(0, 6);
  writeFileSync(truncatedFile, Buffer.concat([zstdBuf, incompleteFrame]));
  const streamedLines = [];
  const truncatedResult = await streamZstdLines(truncatedFile, (value) => streamedLines.push(value.toString("utf8")));
  assert.equal(truncatedResult.lines, 2);
  assert.deepEqual(streamedLines, [line("a", 5).trimEnd(), line("b", 7).trimEnd()]);

  const skippedFrame = Buffer.alloc(11);
  skippedFrame.writeUInt32LE(0x184d2a50, 0);
  skippedFrame.writeUInt32LE(3, 4);
  const skippedOnlyFile = path.join(dir, "skipped-only.jsonl.zstd");
  writeFileSync(skippedOnlyFile, Buffer.concat([skippedFrame, incompleteFrame]));
  const skippedOnlyResult = await streamZstdLines(skippedOnlyFile, () => assert.fail("skippable frames have no output"));
  assert.equal(skippedOnlyResult.totalBytes, 0);
  assert.equal(skippedOnlyResult.lines, 0);
});
