import test from "node:test";
import assert from "node:assert/strict";

import {
  FILE_BRIDGE_LIMITS,
  buildFilePrompt,
  chunkFileName,
  createWebPlannerFileBridge,
  splitTextIntoChunks,
} from "../../src/bridge/web-planner/file-bridge.js";

function createHarness({ text = "file text", readError = null, writeError = null } = {}) {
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

  const refused = createHarness();
  await refused.bridge.createRun({ prompt: "总结", inputPath: "notes.txt" });
  const refusedRes = await refused.bridge.handleReply("wpf-1", { ok: false, error: "refused" });
  assert.equal(refusedRes.ok, false);
  assert.equal(refusedRes.errorCode, "REPLY_FAILED");
  assert.equal(refused.bridge.getRun("wpf-1").status, "failed");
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
