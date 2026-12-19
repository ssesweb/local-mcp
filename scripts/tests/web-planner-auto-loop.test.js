import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
  return JSON.parse(await response.text());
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

test("web planner auto loop: WS prompt push -> reply -> result -> next prompt -> done", async t => {
  const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-web-planner-auto-"));
  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(REPO_ROOT, "src", "server.js")], {
    cwd: runtimeDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      CONNECTION_MODE: "local",
      SECRET_KEY: "auto-loop-test-secret",
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "0",
      ALLOW_SHELL: "0",
      LOCALMCP_RUNTIME_DIR: runtimeDir,
      LOCALMCP_WEB_PLANNER_E2E_STUB: "1",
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
    const redeemed = await postJson(origin, "/api/web-planner/pair/redeem", { code: issued.code });
    assert.equal(redeemed.ok, true);

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/web-planner/ws?token=${encodeURIComponent(redeemed.token)}`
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

    const hello = await inbox.next();
    assert.equal(hello.type, "hello");

    const created = await postJson(origin, "/api/web-planner/runs", { goal: "自动循环", maxRounds: 2 });
    assert.equal(created.ok, true);
    const firstPrompt = await inbox.next();
    assert.equal(firstPrompt.type, "web-planner:prompt");
    assert.equal(firstPrompt.runId, created.runId);
    assert.equal(firstPrompt.prompt, created.prompt);

    const lateWs = new WebSocket(
      `ws://127.0.0.1:${port}/api/web-planner/ws?token=${encodeURIComponent(redeemed.token)}`
    );
    const lateInbox = createInbox(lateWs);
    await new Promise((resolve, reject) => {
      lateWs.addEventListener("open", resolve, { once: true });
      lateWs.addEventListener("error", () => reject(new Error("late websocket failed")), { once: true });
    });
    assert.equal((await lateInbox.next()).type, "hello");
    const replayed = await lateInbox.next();
    assert.equal(replayed.type, "web-planner:prompt");
    assert.equal(replayed.prompt, created.prompt);
    lateWs.close();

    ws.send(
      JSON.stringify({
        type: "web-planner:reply",
        runId: created.runId,
        text: '{"op":"delegate","agent":"C","task":"读取 package.json"}',
      })
    );
    const ack = await inbox.next();
    assert.equal(ack.type, "web-planner:reply-ack");
    assert.equal(ack.kind, "delegate");
    const executing = await inbox.next();
    assert.equal(executing.type, "web-planner:run-state");
    assert.equal(executing.status, "executing");

    const result = await postJson(origin, `/api/web-planner/runs/${created.runId}/result`, {
      ok: true,
      summary: "package.json 的 name 是 local-mcp",
    });
    assert.equal(result.ok, true);
    const secondPrompt = await inbox.next();
    assert.equal(secondPrompt.type, "web-planner:prompt");
    assert.match(secondPrompt.prompt, /状态回注/);

    ws.send(
      JSON.stringify({
        type: "web-planner:reply",
        runId: created.runId,
        text: '{"op":"done","summary":"完成"}',
      })
    );
    const doneAck = await inbox.next();
    assert.equal(doneAck.type, "web-planner:reply-ack");
    assert.equal(doneAck.kind, "done");
    const doneState = await inbox.next();
    assert.equal(doneState.type, "web-planner:run-state");
    assert.equal(doneState.status, "done");
  } finally {
    try {
      child.kill();
    } catch {}
  }
});
