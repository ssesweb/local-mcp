import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";

import { parseCodexRolloutFile } from "../../src/ui/sessions/codex.js";
import { buildCodexRolloutIndex, createCodexUsageAccumulator, matchCodexReplayPrefix, mergeCodexParentSegments } from "../../src/ui/sessions/codex-usage-accumulator.js";
import { discoverCodexUsageFiles } from "../../src/ui/sessions/codex-usage-discovery.js";
import { createCodexUsageObserver } from "../../src/ui/sessions/codex-usage-observer.js";
import { readCodexUsageFile, readCodexUsageFileAsync } from "../../src/ui/sessions/codex-usage-reader.js";
import { scanCodexUsage, scanCodexUsageAsync } from "../../src/ui/sessions/codex-usage-scan.js";
import { openUiDb } from "../../src/ui/ui-db.js";
import { removeUsageFixture } from "./helpers/usage-fixture.mjs";

test("Codex context does not add cached input twice when total_tokens is absent", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "localmcp-codex-usage-"));
  t.after(() => removeUsageFixture(dir, ["localmcp-codex-usage-"]));
  const file = path.join(dir, "session.jsonl");
  writeFileSync(file, `${JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 20, total_tokens: null } } } })}\n`);
  const st = statSync(file);
  const result = parseCodexRolloutFile({ full: file, size: st.size, mtimeMs: st.mtimeMs }, { sessionId: "s1", cwd: dir, needFull: true });
  assert.equal(result.usage.contextTokens, 120);
});

test("Codex fork replay needs a verified parent prefix before counting child requests", () => {
  const parent = [
    { signature: "a", timestamp: "2026-12-01T00:00:00Z" },
    { signature: "b", timestamp: "2026-12-01T00:00:01Z" },
    { signature: "later", timestamp: "2026-12-01T00:00:10Z" },
  ];
  const child = [
    { signature: "a", timestamp: "2026-12-01T00:00:00Z" },
    { signature: "b", timestamp: "2026-12-01T00:00:01Z" },
    { signature: "new", timestamp: "2026-12-01T00:00:06Z", hasExactUsage: true },
  ];
  assert.deepEqual(matchCodexReplayPrefix(child, parent, "2026-12-01T00:00:05Z"), { complete: true, prefix: 2 });
  assert.equal(matchCodexReplayPrefix(child, [], "2026-12-01T00:00:05Z").complete, false);
  assert.equal(matchCodexReplayPrefix(child, parent, "").complete, false);
  assert.equal(matchCodexReplayPrefix(child, parent.slice(0, 2), "2026-12-01T00:00:05Z").complete, false);
  assert.equal(matchCodexReplayPrefix([...child.slice(0, 2), { signature: "new", timestamp: "2026-12-01T00:00:04Z", hasExactUsage: true }], parent, "2026-12-01T00:00:05Z").complete, false);
});

test("Codex request accumulator separates cache and removes repeated snapshots", () => {
  const acc = createCodexUsageAccumulator();
  acc.process({ type: "session_meta", payload: { id: "thread-1" } });
  const emit = (total, last, source = "codex") => acc.process({ type: "event_msg", payload: { type: "token_count", rate_limits: { limit_id: source }, info: { total_token_usage: total, last_token_usage: last } } });
  const first = { input_tokens: 100, cached_input_tokens: 80, output_tokens: 10, total_tokens: 110 };
  emit(first, first);
  emit(first, first, "other-limit");
  emit({ input_tokens: 220, cached_input_tokens: 180, output_tokens: 30 }, { input_tokens: 120, cached_input_tokens: 100, output_tokens: 20 });
  emit({ input_tokens: 270, cached_input_tokens: 200, output_tokens: 35 }, null);
  acc.process({ type: "token_usage_record", payload: { usage: { input_tokens: 30, cached_input_tokens: 10, output_tokens: 2 } } });
  emit({ input_tokens: 270, cached_input_tokens: 200, output_tokens: 35 }, { input_tokens: 0, output_tokens: 0 });
  const events = acc.getEvents();
  assert.equal(events.length, 4);
  assert.deepEqual(events.map((event) => event.totalTokens), [110, 140, 55, 32]);
  assert.equal(events.reduce((sum, event) => sum + event.cacheReadTokens, 0), 210);
  assert.equal(acc.getMetadata().id, "thread-1");
});

test("Codex continuation uses the preceding baseline or stays incomplete", () => {
  const baseline = { input: 100, cacheRead: 60, cacheWrite: 0, output: 20 };
  const event = { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 130, cached_input_tokens: 80, output_tokens: 25 } } } };
  const resumed = createCodexUsageAccumulator({ continuation: true, baseline, baselineRequired: true });
  resumed.process(event);
  assert.equal(resumed.isComplete(), true);
  assert.equal(resumed.getEvents()[0].totalTokens, 35);
  assert.equal(resumed.getEvents()[0].cacheReadTokens, 20);
  const missing = createCodexUsageAccumulator({ continuation: true, baselineRequired: true });
  missing.process(event);
  assert.equal(missing.isComplete(), false);
  assert.equal(missing.getEvents().length, 0);
  const invalid = createCodexUsageAccumulator({ continuation: true, baseline: { input: 100 } });
  invalid.process(event);
  assert.equal(invalid.isComplete(), false);
  assert.equal(invalid.getEvents().length, 0);
  const reset = createCodexUsageAccumulator({ continuation: true, baseline: { ...baseline, input: 200 }, baselineRequired: true });
  reset.process(event);
  assert.equal(reset.getEvents()[0].totalTokens, 155);
});

test("Codex archive copies must agree before joining parent continuations", () => {
  const a = { signature: "a", timestamp: "2026-12-01T00:00:01Z" };
  const b = { signature: "b", timestamp: "2026-12-01T00:00:03Z" };
  const after = { signature: "after", timestamp: "2026-12-01T00:00:10Z" };
  const candidates = [
    { filename: "01-live", rolloutId: "first", stable: true, events: [a] },
    { filename: "01-archive", rolloutId: "first", stable: true, events: [a] },
    { filename: "02-live", rolloutId: "second", stable: true, events: [b, after] },
  ];
  const result = mergeCodexParentSegments(candidates, "2026-12-01T00:00:05Z");
  assert.equal(result.complete, true);
  assert.deepEqual(result.events.map((event) => event.signature), ["a", "b"]);
  assert.deepEqual(matchCodexReplayPrefix([a, b, { signature: "new", timestamp: "2026-12-01T00:00:06Z", hasExactUsage: true }], result.events, "2026-12-01T00:00:05Z", result), { complete: true, prefix: 2 });
  assert.equal(mergeCodexParentSegments([...candidates, { ...candidates[0], filename: "01-conflict", events: [b] }], "2026-12-01T00:00:05Z").reason, "parent_copies_disagree");
  assert.equal(mergeCodexParentSegments([{ ...candidates[0], stable: false }], "2026-12-01T00:00:05Z").complete, false);
});

test("Codex rollout index removes same-path compressed twins and indexes continuation threads", () => {
  const root = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const page = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const first = `sessions/rollout-2026-${root}.jsonl`;
  const second = `sessions/rollout-2027-${root}_${page}.jsonl.zst`;
  const archived = `archived_sessions/rollout-2026-${root}.jsonl`;
  const { files, index } = buildCodexRolloutIndex([first, `${first}.zst`, second, archived]);
  assert.equal(files.length, 3);
  assert.deepEqual(index.get(root), [archived, first, second]);
  assert.deepEqual(index.get(page), [second]);
});

test("Codex discovers dated live sessions and flat archives without counting compressed siblings", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "codex-discovery-"));
  t.after(() => removeUsageFixture(home, ["codex-discovery-"]));
  const live = path.join(home, ".codex", "sessions", "2026", "12", "10");
  const archive = path.join(home, ".codex", "archived_sessions");
  mkdirSync(live, { recursive: true });
  mkdirSync(archive, { recursive: true });
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const name = `rollout-2026-${id}.jsonl`;
  writeFileSync(path.join(live, name), "");
  writeFileSync(path.join(live, `${name}.zst`), "");
  writeFileSync(path.join(archive, name), "");
  const result = discoverCodexUsageFiles(home);
  assert.equal(result.available, true);
  assert.equal(result.complete, true);
  assert.equal(result.files.length, 2);
  assert.equal(result.index.get(id).length, 2);
});

test("Codex reader handles compressed snapshots and defers unresolved fork provenance", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "codex-reader-"));
  t.after(() => removeUsageFixture(home, ["codex-reader-"]));
  const file = path.join(home, "session.jsonl.zst");
  const meta = { type: "session_meta", payload: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } };
  const usage = { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 70, output_tokens: 5 } } } };
  writeFileSync(file, zstdCompressSync(Buffer.from(`${JSON.stringify(meta)}\n${JSON.stringify(usage)}\n`)));
  let result = readCodexUsageFile(file);
  assert.equal(result.complete, true);
  assert.equal(result.events[0].totalTokens, 105);
  meta.payload.forked_from_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  writeFileSync(file, zstdCompressSync(Buffer.from(`${JSON.stringify(meta)}\n${JSON.stringify(usage)}\n`)));
  result = readCodexUsageFile(file);
  assert.equal(result.complete, false);
  assert.equal(result.reason, "provenance_required");
});

test("Codex scan deduplicates archive copies, resolves verified forks, and refuses unresolved child usage", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "codex-scan-"));
  t.after(() => removeUsageFixture(home, ["codex-scan-"]));
  const live = path.join(home, ".codex", "sessions", "2026", "12", "10");
  const archive = path.join(home, ".codex", "archived_sessions");
  mkdirSync(live, { recursive: true });
  mkdirSync(archive, { recursive: true });
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const child = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const verifiedChild = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const parentUsage1 = { type: "event_msg", timestamp: "2026-12-01T00:00:01Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 10, cached_input_tokens: 8, output_tokens: 2 } } } };
  const parentUsage2 = { type: "event_msg", timestamp: "2026-12-01T00:00:10Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1 } } } };
  const name = `rollout-2026-${id}.jsonl`;
  const parentText = `${JSON.stringify({ type: "session_meta", timestamp: "2026-12-01T00:00:00Z", payload: { id } })}\n${JSON.stringify(parentUsage1)}\n${JSON.stringify(parentUsage2)}\n`;
  writeFileSync(path.join(live, name), parentText);
  writeFileSync(path.join(archive, name), parentText);
  let result = scanCodexUsage(home);
  assert.equal(result.complete, true);
  assert.equal(result.requestCount, 2);
  assert.equal(result.totalTokens, 18);

  const childNewUsage = { type: "event_msg", timestamp: "2026-12-01T00:00:06Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 20, cached_input_tokens: 10, output_tokens: 4 } } } };
  writeFileSync(
    path.join(live, `rollout-2026-${verifiedChild}.jsonl`),
    `${JSON.stringify({ type: "session_meta", timestamp: "2026-12-01T00:00:05Z", payload: { id: verifiedChild, forked_from_id: id } })}\n${JSON.stringify(parentUsage1)}\n${JSON.stringify(childNewUsage)}\n`
  );
  result = scanCodexUsage(home);
  assert.equal(result.complete, true);
  assert.equal(result.requestCount, 3);
  assert.equal(result.totalTokens, 42);
  assert.equal(result.bySession[verifiedChild].totalTokens, 24);

  const unverifiedUsage = { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 10, cached_input_tokens: 8, output_tokens: 2 } } } };
  writeFileSync(path.join(live, `rollout-2026-${child}.jsonl`), `${JSON.stringify({ type: "session_meta", payload: { id: child, forked_from_id: id } })}\n${JSON.stringify(unverifiedUsage)}\n`);
  result = scanCodexUsage(home);
  assert.equal(result.complete, false);
  assert.equal(result.unresolved.provenance_required, 1);
  assert.equal(result.totalTokens, null);
  assert.equal(result.partialUsage.totalTokens, 42);
});

test("Codex worker observer and uiDb persist versioned usage while preserving rateLimits", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "codex-obs-"));
  const live = path.join(home, ".codex", "sessions", "2026", "12", "10");
  mkdirSync(live, { recursive: true });
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  writeFileSync(
    path.join(live, `rollout-2026-${id}.jsonl`),
    `${JSON.stringify({ type: "session_meta", payload: { id } })}\n${JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 50, cached_input_tokens: 30, output_tokens: 5 } } } })}\n`
  );

  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const observer = createCodexUsageObserver({ homeDir: home, env: {}, onUpdate: (v) => { if (v) resolveDone(v); } });
  t.after(async () => { await observer.close(); removeUsageFixture(home, ["codex-obs-"]); });
  observer.getSnapshot();
  let timer;
  const result = await Promise.race([done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("observer timeout")), 5000); })]).finally(() => clearTimeout(timer));
  assert.equal(result.complete, true);
  assert.equal(result.totalTokens, 55);

  const db = openUiDb(":memory:");
  try {
    db.upsertSessions([{ id: `codex:${id}`, sessionId: id, engine: "codex", title: "C", sourceMtimeMs: 10, usage: { contextTokens: 123, rateLimits: { primary: { usedPercent: 10 } }, totalTokens: 999 } }]);
    assert.equal(db.getEngineUsageSummary().get("codex").totalTokensObserved, 0);
    assert.equal(db.replaceObservedUsage("codex", result.bySession), 1);
    const stored = db.getSession(`codex:${id}`);
    assert.equal(stored.usage.totalTokens, 55);
    assert.equal(stored.usage.rateLimits.primary.usedPercent, 10);
    assert.equal(db.getEngineUsageSummary().get("codex").totalTokensObserved, 55);
  } finally { db.close(); }
});

test("Codex usage negative-caches unchanged failed files, enforces zst size guard, and streams async zst", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "codex-negcache-"));
  const live = path.join(home, ".codex", "sessions", "2026", "12", "10");
  mkdirSync(live, { recursive: true });
  t.after(() => removeUsageFixture(home, ["codex-negcache-"]));

  const idOk = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const idBig = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const okFile = path.join(live, `rollout-2026-${idOk}.jsonl`);
  const bigFile = path.join(live, `rollout-2026-${idBig}.jsonl.zst`);
  const okText = `${JSON.stringify({ type: "session_meta", payload: { id: idOk } })}\n${JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 40, cached_input_tokens: 10, output_tokens: 5 } } } })}\n`;
  const bigText = `${JSON.stringify({ type: "session_meta", payload: { id: idBig } })}\n${JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 80, cached_input_tokens: 20, output_tokens: 10 } } } })}\n`;
  writeFileSync(okFile, okText);
  const zstBuf = Buffer.concat([zstdCompressSync(Buffer.from(bigText.slice(0, 40))), zstdCompressSync(Buffer.from(bigText.slice(40)))]);
  writeFileSync(bigFile, zstBuf);

  // Sync reader respects maxSyncZstBytes pre-read guard
  const guarded = readCodexUsageFile(bigFile, { maxSyncZstBytes: 8 });
  assert.equal(guarded.complete, false);
  assert.equal(guarded.reason, "file_too_large");

  // Async reader streams multi-frame zst cleanly
  const streamed = await readCodexUsageFileAsync(bigFile);
  assert.equal(streamed.complete, true);
  assert.equal(streamed.events[0].totalTokens, 90);

  // Negative cache prevents re-reading unchanged failed files on pass 2
  const cache = new Map();
  const pass1 = scanCodexUsage(home, {}, { cache, maxSyncZstBytes: 8 });
  assert.equal(pass1.complete, false);
  assert.equal(pass1.unresolved.file_too_large, 1);
  assert.equal(pass1.scannedFiles, 2);
  assert.equal(pass1.reusedFiles, 0);

  const pass2 = scanCodexUsage(home, {}, { cache, maxSyncZstBytes: 8 });
  assert.equal(pass2.complete, false);
  assert.equal(pass2.unresolved.file_too_large, 1);
  assert.equal(pass2.scannedFiles, 0);
  assert.equal(pass2.reusedFiles, 2);

  // Async scan with larger budget succeeds and caches cleanly
  const asyncCache = new Map();
  const asyncPass1 = await scanCodexUsageAsync(home, {}, { cache: asyncCache });
  assert.equal(asyncPass1.complete, true);
  assert.equal(asyncPass1.totalTokens, 135);
  assert.equal(asyncPass1.scannedFiles, 2);
  const asyncPass2 = await scanCodexUsageAsync(home, {}, { cache: asyncCache });
  assert.equal(asyncPass2.complete, true);
  assert.equal(asyncPass2.scannedFiles, 0);
  assert.equal(asyncPass2.reusedFiles, 2);
});

test("Codex observer stops autonomous retries when failing files remain unchanged", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "codex-retry-cap-"));
  const live = path.join(home, ".codex", "sessions", "2026", "12", "10");
  mkdirSync(live, { recursive: true });
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  writeFileSync(path.join(live, `rollout-2026-${id}.jsonl`), "{");

  let updates = 0;
  const observer = createCodexUsageObserver({
    homeDir: home,
    env: {},
    retryIntervalMs: 15,
    onUpdate: () => { updates += 1; },
  });
  t.after(async () => { await observer.close(); removeUsageFixture(home, ["codex-retry-cap-"]); });
  observer.getSnapshot();
  await new Promise((r) => setTimeout(r, 350));
  // Pass 1 (scannedFiles=1) + 1 retry pass (scannedFiles=0 -> stops autonomous retry)
  assert.ok(updates >= 1 && updates <= 3, `expected bounded retries on static broken file, got ${updates}`);
});
