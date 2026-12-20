import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function postJson(origin, pathname, body) {
  const response = await fetch(origin + pathname, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: JSON.parse(await response.text()) };
}

function createInbox(ws) {
  const queue = [];
  const waiters = [];
  ws.addEventListener("message", event => {
    const message = JSON.parse(String(event.data));
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  });
  return {
    next(timeoutMs = 5000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("websocket message timeout")), timeoutMs);
        waiters.push(message => {
          clearTimeout(timer);
          resolve(message);
        });
      });
    },
  };
}

test("web planner file bridge loop: local file -> chunked file prompt -> full reply -> output file", async t => {
  const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-web-planner-file-loop-"));
  const inputPath = path.join(runtimeDir, "notes.txt");
  const outputPath = path.join(runtimeDir, "answer.md");
  writeFileSync(inputPath, "A".repeat(400_000) + "\n" + "B".repeat(1000), "utf8");
  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(REPO_ROOT, "src", "server.js")], {
    cwd: runtimeDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      CONNECTION_MODE: "local",
      SECRET_KEY: "file-loop-test-secret",
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "0",
      ALLOW_SHELL: "0",
      LOCALMCP_RUNTIME_DIR: runtimeDir,
      LOCAL_CONTROL_ROOTS: runtimeDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(async () => {
    try {
      child.kill();
    } catch {}
    await sleep(200);
    try {
      rmSync(runtimeDir, { recursive: true, force: true });
    } catch {}
  });

  try {
    let healthy = false;
    for (let i = 0; i < 100; i += 1) {
      try {
        const response = await fetch(origin + "/health");
        if (response.ok) {
          healthy = true;
          break;
        }
      } catch {}
      await sleep(100);
    }
    assert.equal(healthy, true, "server did not become healthy");

    const issued = await postJson(origin, "/api/web-planner/pair/issue", {});
    const redeemed = await postJson(origin, "/api/web-planner/pair/redeem", { code: issued.data.code });
    assert.equal(redeemed.data.ok, true);

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/web-planner/ws?token=${encodeURIComponent(redeemed.data.token)}`
    );
    const inbox = createInbox(ws);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error("websocket failed")), { once: true });
    });
    t.after(() => {
      try {
        ws.close();
      } catch {}
    });
    assert.equal((await inbox.next()).type, "hello");

    const created = await postJson(origin, "/api/web-planner/file-runs", {
      prompt: "请总结这份文件",
      inputPath,
      outputPath,
    });
    assert.equal(created.status, 200);
    assert.equal(created.data.ok, true);
    assert.equal(created.data.state.chunkCount, 2);

    const filePrompt = await inbox.next();
    assert.equal(filePrompt.type, "web-planner:file-prompt");
    assert.equal(filePrompt.runId, created.data.runId);
    assert.equal(filePrompt.attachments.length, 2);
    assert.equal(filePrompt.attachments[0].name, "notes.part1of2.txt");
    assert.match(filePrompt.prompt, /2 个切片/);
    assert.equal(filePrompt.attachments.reduce((sum, item) => sum + item.text.length, 0), 401001);

    ws.send(
      JSON.stringify({
        type: "web-planner:file-reply",
        runId: created.data.runId,
        ok: true,
        text: "这是完整的文件回答全文",
      })
    );

    let ack = null;
    let fileState = null;
    for (let i = 0; i < 4; i += 1) {
      const message = await inbox.next();
      if (message.type === "web-planner:file-reply-ack") ack = message;
      if (message.type === "web-planner:file-state") fileState = message;
      if (ack && fileState) break;
    }
    assert.equal(ack.ok, true);
    assert.equal(fileState.status, "done");
    assert.equal(fileState.replyChars, "这是完整的文件回答全文".length);

    const snapshot = await fetch(`${origin}/api/web-planner/file-runs/${created.data.runId}`).then(r => r.json());
    assert.equal(snapshot.state.status, "done");
    assert.equal(snapshot.state.replyChars, "这是完整的文件回答全文".length);
    assert.equal(readFileSync(outputPath, "utf8"), "这是完整的文件回答全文");

    const tooLarge = path.join(runtimeDir, "too-big.txt");
    writeFileSync(tooLarge, "x".repeat(1_200_001), "utf8");
    const rejected = await postJson(origin, "/api/web-planner/file-runs", {
      prompt: "总结",
      inputPath: tooLarge,
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.data.errorCode, "FILE_TOO_LARGE");

    ws.send(
      JSON.stringify({
        type: "web-planner:create-file-run",
        prompt: "请再总结一次",
        inputPath,
        outputPath,
      })
    );
    let wsPrompt = null;
    let wsAck = null;
    for (let i = 0; i < 4; i += 1) {
      const message = await inbox.next();
      if (message.type === "web-planner:file-prompt") wsPrompt = message;
      if (message.type === "web-planner:file-run-ack") wsAck = message;
      if (wsPrompt && wsAck) break;
    }
    assert.equal(wsAck.ok, true);
    assert.equal(wsAck.state.status, "awaiting_reply");
    assert.equal(wsPrompt.runId, wsAck.runId);

    ws.send(JSON.stringify({ type: "web-planner:create-file-run", prompt: "", inputPath }));
    const wsRejected = await inbox.next();
    assert.equal(wsRejected.type, "web-planner:file-run-ack");
    assert.equal(wsRejected.ok, false);
    assert.equal(wsRejected.errorCode, "PROMPT_REQUIRED");

    ws.send(
      JSON.stringify({
        type: "web-planner:file-reply",
        runId: wsAck.runId,
        ok: false,
        error: "injected_failure",
      })
    );
    let retryPrompt = null;
    let retryAck = null;
    for (let i = 0; i < 4; i += 1) {
      const message = await inbox.next();
      if (message.type === "web-planner:file-prompt") retryPrompt = message;
      if (message.type === "web-planner:file-reply-ack") retryAck = message;
      if (retryPrompt && retryAck) break;
    }
    assert.equal(retryAck.ok, false);
    assert.equal(retryAck.errorCode, "REPLY_FAILED");
    assert.equal(retryPrompt.runId, wsAck.runId);
    assert.equal(retryPrompt.attempt, 2);
    assert.equal(retryPrompt.retry, true);

    const midway = await fetch(`${origin}/api/web-planner/file-runs/${wsAck.runId}`).then(r => r.json());
    assert.equal(midway.state.status, "awaiting_reply");
    assert.equal(midway.state.attempt, 2);

    ws.send(
      JSON.stringify({
        type: "web-planner:file-reply",
        runId: wsAck.runId,
        ok: true,
        text: "重试后的完整回答",
      })
    );
    let retryDone = null;
    for (let i = 0; i < 4; i += 1) {
      const message = await inbox.next();
      if (message.type === "web-planner:file-state" && message.status === "done") retryDone = message;
      if (retryDone) break;
    }
    assert.ok(retryDone);
    assert.equal(retryDone.attempt, 2);
    const settled = await fetch(`${origin}/api/web-planner/file-runs/${wsAck.runId}`).then(r => r.json());
    assert.equal(settled.state.status, "done");
    assert.equal(settled.state.attempt, 2);
    assert.equal(readFileSync(outputPath, "utf8"), "重试后的完整回答");
  } finally {
    try {
      child.kill();
    } catch {}
  }
});
