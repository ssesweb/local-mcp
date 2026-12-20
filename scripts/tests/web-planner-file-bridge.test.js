import test from "node:test";
import assert from "node:assert/strict";

import {
  FILE_BRIDGE_LIMITS,
  buildFilePrompt,
  chunkFileName,
  createWebPlannerFileBridge,
  splitTextIntoChunks,
  truncateReplyText,
} from "../../src/bridge/web-planner/file-bridge.js";

function createHarness({ text = "file text", readError = null, writeError = null, limits = undefined } = {}) {
  const broadcasts = [];
  const writes = [];
  const bridge = createWebPlannerFileBridge({
    readTextFile: async filePath => {
      if (readError) throw readError;
      return { path: filePath, name: "notes.txt", text };
    },
    writeTextFile: async (filePath, body) => {
      if (writeError) throw writeError;
      writes.push({ path: filePath, text: body });
      return { path: filePath };
    },
    broadcast: message => broadcasts.push(message),
    now: () => 1000,
    idFactory: seq => `wpf-${seq}`,
    limits,
  });
  return { bridge, broadcasts, writes };
}

test("web planner file bridge: splitTextIntoChunks keeps every character and respects the limit", () => {
  const text = Array.from({ length: 1000 }, (_, i) => `line ${i} ${"x".repeat(50)}`).join("\n");
  const chunks = splitTextIntoChunks(text, 5000);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(""), text);
  for (const chunk of chunks) assert.ok(chunk.length <= 5000);
  for (const chunk of chunks.slice(0, -1)) assert.ok(chunk.endsWith("\n"));

  assert.deepEqual(splitTextIntoChunks("", 5000), []);
  assert.deepEqual(splitTextIntoChunks("abc", 5000), ["abc"]);

  const emoji = "a😀b".repeat(500);
  const emojiChunks = splitTextIntoChunks(emoji, 3);
  assert.equal(emojiChunks.join(""), emoji);
  for (const chunk of emojiChunks) {
    const first = chunk.charCodeAt(0);
    const last = chunk.charCodeAt(chunk.length - 1);
    assert.ok(!(first >= 0xdc00 && first <= 0xdfff));
    assert.ok(!(last >= 0xd800 && last <= 0xdbff));
  }
});

test("web planner file bridge: chunk names and prompt keep the chunk count visible", () => {
  assert.equal(chunkFileName("notes.txt", 0, 1), "notes.txt");
  assert.equal(chunkFileName("notes.txt", 0, 3), "notes.part1of3.txt");
  assert.equal(chunkFileName("a/b.txt", 1, 2), "a_b.part2of2.txt");
  assert.match(buildFilePrompt({ prompt: "总结", inputName: "notes.txt", chunkCount: 3 }), /3 个切片/);
  assert.match(buildFilePrompt({ prompt: "总结", inputName: "notes.txt", chunkCount: 3 }), /总结$/);
  assert.equal(buildFilePrompt({ prompt: "总结", inputName: "notes.txt", chunkCount: 1 }), "总结");
});

test("web planner file bridge: createRun slices the file and broadcasts a file prompt", async () => {
  const { bridge, broadcasts } = createHarness({
    text: "A".repeat(FILE_BRIDGE_LIMITS.chunkChars) + "\n" + "B".repeat(100),
  });
  const created = await bridge.createRun({ prompt: "总结这份文件", inputPath: "notes.txt", outputPath: "out.md" });
  assert.equal(created.ok, true);
  assert.equal(created.runId, "wpf-1");
  assert.equal(created.state.status, "awaiting_reply");
  assert.equal(created.state.chunkCount, 2);
  assert.equal(created.state.inputChars, 400101);

  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].type, "web-planner:file-prompt");
  assert.equal(broadcasts[0].runId, "wpf-1");
  assert.equal(broadcasts[0].attachments.length, 2);
  assert.equal(broadcasts[0].attachments[0].name, "notes.part1of2.txt");
  assert.match(broadcasts[0].prompt, /2 个切片/);
  assert.equal(bridge.pendingPromptMessages().length, 1);
});

test("web planner file bridge: handleReply writes the full text to the output file", async () => {
  const { bridge, broadcasts, writes } = createHarness({ text: "file text" });
  await bridge.createRun({ prompt: "总结", inputPath: "notes.txt", outputPath: "out.md" });

  const reply = await bridge.handleReply("wpf-1", { ok: true, text: "  这是完整回复\n第二行  " });
  assert.equal(reply.ok, true);
  assert.equal(reply.state.status, "done");
  assert.equal(reply.state.replyChars, "这是完整回复\n第二行".length);
  assert.deepEqual(writes, [{ path: "out.md", text: "这是完整回复\n第二行" }]);
  assert.equal(broadcasts.at(-1).type, "web-planner:file-state");
  assert.equal(broadcasts.at(-1).status, "done");
  assert.equal(bridge.pendingPromptMessages().length, 0);

  const again = await bridge.handleReply("wpf-1", { ok: true, text: "dup" });
  assert.equal(again.ok, false);
  assert.equal(again.errorCode, "RUN_NOT_AWAITING_REPLY");
});

test("web planner file bridge: refuses files that exceed the chunk budget and reports failures", async () => {
  const tooBig = createHarness({ text: "A".repeat(FILE_BRIDGE_LIMITS.chunkChars * FILE_BRIDGE_LIMITS.maxChunks + 1) });
  const bigRes = await tooBig.bridge.createRun({ prompt: "总结", inputPath: "big.txt" });
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.errorCode, "FILE_TOO_LARGE");

  const failing = createHarness({ readError: new Error("outside roots") });
  const readRes = await failing.bridge.createRun({ prompt: "总结", inputPath: "x.txt" });
  assert.equal(readRes.ok, false);
  assert.equal(readRes.errorCode, "INPUT_READ_FAILED");

  const writeFail = createHarness({ writeError: new Error("write denied") });
  await writeFail.bridge.createRun({ prompt: "总结", inputPath: "notes.txt", outputPath: "out.md" });
  const writeRes = await writeFail.bridge.handleReply("wpf-1", { ok: true, text: "answer" });
  assert.equal(writeRes.ok, false);
  assert.equal(writeRes.errorCode, "OUTPUT_WRITE_FAILED");
  assert.equal(writeRes.state.status, "failed");

  const refused = createHarness({ limits: { maxAttempts: 1 } });
  await refused.bridge.createRun({ prompt: "总结", inputPath: "notes.txt" });
  const refusedRes = await refused.bridge.handleReply("wpf-1", { ok: false, error: "refused" });
  assert.equal(refusedRes.ok, false);
  assert.equal(refusedRes.errorCode, "REPLY_FAILED");
  assert.equal(refused.bridge.getRun("wpf-1").status, "failed");
});

test("web planner file bridge: failed replies auto-retry up to maxAttempts then fail", async () => {
  const { bridge, broadcasts } = createHarness();
  await bridge.createRun({ prompt: "总结", inputPath: "notes.txt", outputPath: "out.md" });

  const first = await bridge.handleReply("wpf-1", { ok: false, error: "timeout" });
  assert.equal(first.ok, false);
  assert.equal(first.errorCode, "REPLY_FAILED");
  assert.equal(first.retryScheduled, true);
  assert.equal(first.state.status, "awaiting_reply");
  assert.equal(first.state.attempt, 2);
  assert.equal(broadcasts.at(-1).type, "web-planner:file-prompt");
  assert.equal(broadcasts.at(-1).attempt, 2);
  assert.equal(broadcasts.at(-1).retry, true);
  assert.equal(bridge.pendingPromptMessages().length, 1);

  const second = await bridge.handleReply("wpf-1", { ok: false, error: "timeout" });
  assert.equal(second.ok, false);
  assert.equal(second.errorCode, "REPLY_FAILED");
  assert.equal(second.state.status, "failed");
  assert.equal(second.state.attempt, 2);
  assert.equal(broadcasts.at(-1).type, "web-planner:file-state");
  assert.equal(bridge.pendingPromptMessages().length, 0);
});

test("web planner file bridge: manual retry re-arms a failed run", async () => {
  const { bridge, broadcasts } = createHarness({ limits: { maxAttempts: 1 } });
  await bridge.createRun({ prompt: "总结", inputPath: "notes.txt" });
  await bridge.handleReply("wpf-1", { ok: false, error: "timeout" });
  assert.equal(bridge.getRun("wpf-1").status, "failed");

  const retried = bridge.retry("wpf-1");
  assert.equal(retried.ok, true);
  assert.equal(retried.state.status, "awaiting_reply");
  assert.equal(retried.state.attempt, 2);
  assert.equal(broadcasts.at(-1).type, "web-planner:file-prompt");
  assert.equal(bridge.pendingPromptMessages().length, 1);
  assert.equal(bridge.retry("wpf-nope").errorCode, "RUN_NOT_FOUND");
  assert.equal(bridge.retry("wpf-1").errorCode, "RUN_NOT_RETRYABLE");
});

test("web planner file bridge: truncates replies above maxReplyChars and reports it", async () => {
  const { bridge, writes } = createHarness({ limits: { maxReplyChars: 10 } });
  await bridge.createRun({ prompt: "总结", inputPath: "notes.txt", outputPath: "out.md" });
  const res = await bridge.handleReply("wpf-1", { ok: true, text: "0123456789ABCDEF" });
  assert.equal(res.ok, true);
  assert.equal(res.state.truncated, true);
  assert.equal(res.state.replyChars, 10);
  assert.equal(res.state.replyRawChars, 16);
  assert.deepEqual(writes, [{ path: "out.md", text: "0123456789" }]);

  const clean = createHarness({ limits: { maxReplyChars: 10 } });
  await clean.bridge.createRun({ prompt: "总结", inputPath: "notes.txt" });
  const exact = await clean.bridge.handleReply("wpf-1", { ok: true, text: "0123456789" });
  assert.equal(exact.state.truncated, false);
  assert.equal(exact.state.replyRawChars, 10);
});

test("web planner file bridge: truncateReplyText never splits a surrogate pair", () => {
  assert.deepEqual(truncateReplyText("abc", 10), { text: "abc", truncated: false, originalChars: 3 });
  const cut = truncateReplyText("a😀b", 2);
  assert.equal(cut.truncated, true);
  assert.equal(cut.text, "a");
  assert.equal(cut.originalChars, 4);
});

test("web planner file bridge: prompt length is capped at the textarea maxlength", async () => {
  const { bridge } = createHarness();
  const res = await bridge.createRun({ prompt: "x".repeat(FILE_BRIDGE_LIMITS.maxPromptChars + 1) });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, "PROMPT_TOO_LONG");
});

test("web planner file bridge: stop marks an awaiting run as stopped", async () => {
  const { bridge, broadcasts } = createHarness();
  await bridge.createRun({ prompt: "总结", inputPath: "notes.txt" });
  const stopped = bridge.stop("wpf-1", "user_stop");
  assert.equal(stopped.state.status, "stopped");
  assert.equal(broadcasts.at(-1).type, "web-planner:file-state");
  assert.equal(bridge.pendingPromptMessages().length, 0);
});

test("web planner file bridge: stopAll stops only awaiting runs", async () => {
  const { bridge } = createHarness();
  await bridge.createRun({ prompt: "总结", inputPath: "notes.txt" });
  await bridge.createRun({ prompt: "总结", inputPath: "notes.txt" });
  await bridge.handleReply("wpf-1", { ok: true, text: "done" });
  await bridge.createRun({ prompt: "总结", inputPath: "notes.txt" });

  const result = bridge.stopAll("user_stop");
  assert.equal(result.ok, true);
  assert.deepEqual(result.stopped.slice().sort(), ["wpf-2", "wpf-3"]);
  assert.equal(bridge.getRun("wpf-1").status, "done");
  assert.equal(bridge.getRun("wpf-2").status, "stopped");
  assert.equal(bridge.getRun("wpf-3").status, "stopped");
  assert.equal(bridge.pendingPromptMessages().length, 0);
});
