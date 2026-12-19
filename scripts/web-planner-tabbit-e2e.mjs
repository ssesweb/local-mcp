#!/usr/bin/env node
/**
 * LocalMCP Web Planner Bridge - Tabbit CLI full-chain E2E.
 *
 * Drives the real Google AI 模式 page through the Tabbit CLI and walks the
 * whole loop:
 *
 *   LocalMCP HTTP -> planner prompt -> Google AI 模式 -> JSON plan
 *     -> /reply -> agent_dispatch (E2E stub) -> /result -> 状态回注 -> ...
 *
 * Requires the Tabbit CLI (Windows: %LOCALAPPDATA%\Tabbit\LocalAgent\bin\tabbit-cli.exe)
 * and a logged-in Google AI 模式 session. This script is NOT part of CI.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parsePlannerReply } from "../src/bridge/web-planner/protocol.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_GOAL = "确认 package.json 的 name 字段";
export const DEFAULT_DELEGATE_SUMMARY = "package.json 的 name 字段为 local-mcp";
export const DEFAULT_USER_ANSWER = "请按最简单直接的方式继续。";

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

export function parseCliArgs(argv = []) {
  const options = {
    goal: DEFAULT_GOAL,
    maxRounds: 3,
    timeoutMs: 180000,
    taskName: "",
    tabbitCli: "",
    instance: "",
    reportPath: "",
    keepTask: false,
    keepArtifacts: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    const eq = raw.indexOf("=");
    const name = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : "";
    const takeValue = () => (eq >= 0 ? inline : String(argv[++i] ?? ""));

    switch (name) {
      case "--goal":
        options.goal = takeValue();
        break;
      case "--max-rounds":
        options.maxRounds = Number(takeValue());
        break;
      case "--timeout-ms":
        options.timeoutMs = Number(takeValue());
        break;
      case "--task-name":
        options.taskName = takeValue();
        break;
      case "--tabbit-cli":
        options.tabbitCli = takeValue();
        break;
      case "--instance":
        options.instance = takeValue();
        break;
      case "--report":
        options.reportPath = takeValue();
        break;
      case "--keep-task":
        options.keepTask = true;
        break;
      case "--keep-artifacts":
        options.keepArtifacts = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown option: ${raw}`);
    }
  }

  if (!Number.isFinite(options.maxRounds) || options.maxRounds < 1) {
    throw new Error("--max-rounds must be a positive number");
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 10000) {
    throw new Error("--timeout-ms must be at least 10000");
  }
  if (!String(options.goal || "").trim()) throw new Error("--goal must not be empty");

  return options;
}

export function helpText() {
  return [
    "LocalMCP Web Planner Tabbit CLI E2E",
    "",
    "Usage:",
    "  node scripts/web-planner-tabbit-e2e.mjs [options]",
    "",
    "Options:",
    "  --goal <text>          Planner goal (default: 确认 package.json 的 name 字段)",
    "  --max-rounds <n>       Round budget for the run (default: 3)",
    "  --timeout-ms <ms>      Per-turn wait budget for the Google answer (default: 180000)",
    "  --task-name <name>     Tabbit task name (default: wp-e2e-<timestamp>)",
    "  --tabbit-cli <path>    tabbit-cli executable path",
    "  --instance <selector>  TABBIT_PLAYWRIGHT_INSTANCE selector (default: tabbit-cli diagnose)",
    "  --report <path>        Write a JSON report to this path",
    "  --keep-task            Release the Tabbit task without closing its tabs",
    "  --keep-artifacts       Keep the temp runtime directory",
    "  --help                 Show this help",
  ].join("\n");
}

/**
 * Pull the assistant answer out of the Google AI 模式 body text.
 *
 * Live body text ends with a block shaped like:
 *   AI 模式针对“<question>”的回复
 *   {"op":"delegate",...}
 *   AI 可能会出错，请注意核查 AI 回答
 */
export function extractGoogleAiModeReply(bodyText) {
  const text = String(bodyText || "");
  const marker = "的回复";
  const at = text.lastIndexOf(marker);
  if (at < 0) return "";

  let tail = text.slice(at + marker.length).trimStart();
  const stopMarkers = ["AI 可能会出错", "AI 模式回答已准备就绪", "跳至上一个提示"];
  let stopAt = -1;
  for (const stopMarker of stopMarkers) {
    const index = tail.indexOf(stopMarker);
    if (index >= 0 && (stopAt < 0 || index < stopAt)) stopAt = index;
  }
  if (stopAt >= 0) tail = tail.slice(0, stopAt);
  return tail.trim();
}

/**
 * Build the Tabbit `nodejs` script for one planner turn.
 * `fresh: true` opens a new Google AI 模式 page and a temporary conversation;
 * `fresh: false` reuses the page that is already in the current task.
 */
export function buildGoogleAiModeScript(prompt, { fresh = false, waitMs = 180000 } = {}) {
  const promptLiteral = JSON.stringify(String(prompt ?? ""));
  const pollTimes = Math.max(10, Math.ceil(waitMs / 1000));
  const lines = [
    `const PROMPT = ${promptLiteral};`,
    "try {",
  ];

  if (fresh) {
    lines.push("  const activePage = await context.newPage();");
    lines.push(
      '  await activePage.goto("https://www.google.com/search?udm=50", { waitUntil: "domcontentloaded", timeout: 30000 });',
      "  await activePage.waitForTimeout(1200);",
      '  const startButton = activePage.getByRole("button", { name: "发起临时对话" }).first();',
      "  if (await startButton.isVisible().catch(() => false)) await startButton.click();"
    );
  } else {
    lines.push(
      "  let activePage = page;",
      "  for (const candidate of context.pages()) {",
      '    if (candidate.frames().some((frame) => frame.url().includes("veil.goog"))) { activePage = candidate; break; }',
      "  }"
    );
  }

  lines.push(
    "  let vf = null;",
    "  for (let i = 0; i < 80; i += 1) {",
    "    await activePage.waitForTimeout(250);",
    '    vf = activePage.frames().find((frame) => frame.url().includes("veil.goog"));',
    "    if (vf) break;",
    "  }",
    "  if (!vf) {",
    '    const pageText = await activePage.locator("body").innerText().catch(() => "");',
    '    return { ok: false, stage: "no_veil_frame", url: activePage.url(), bodyText: pageText.slice(0, 500) };',
    "  }",
    "  let box = vf.locator('textarea[placeholder=\"尽情提问\"]').first();",
    "  let composerReady = false;",
    "  for (let i = 0; i < 80; i += 1) {",
    "    if ((await box.count()) > 0) { composerReady = true; break; }",
    "    await activePage.waitForTimeout(250);",
    "  }",
    "  if (!composerReady) {",
    '    const composerText = await vf.locator("body").innerText().catch(() => "");',
    '    return { ok: false, stage: "no_composer", bodyText: composerText.slice(0, 1000) };',
    "  }",
    "  await box.click();",
    "  await box.fill(PROMPT);",
    '  const beforeText = await vf.locator("body").innerText().catch(() => "");',
    "  let clicked = false;",
    "  for (let i = 0; i < 60 && !clicked; i += 1) {",
    "    const buttons = vf.locator('button[aria-label=\"发送\"]');",
    "    const count = await buttons.count();",
    "    for (let j = 0; j < count; j += 1) {",
    "      const button = buttons.nth(j);",
    "      if ((await button.isVisible().catch(() => false)) && (await button.isEnabled().catch(() => false))) {",
    "        await button.click();",
    "        clicked = true;",
    "        break;",
    "      }",
    "    }",
    "    if (!clicked) await activePage.waitForTimeout(500);",
    "  }",
    '  if (!clicked) return { ok: false, stage: "send_button_not_ready" };',
    "  const extractReply = (text) => {",
    '    const at = text.lastIndexOf("的回复");',
    '    if (at < 0) return "";',
    "    let tail = text.slice(at + 3).trim();",
    '    const stop = tail.indexOf("AI 可能会出错");',
    "    if (stop >= 0) tail = tail.slice(0, stop).trim();",
    "    return tail;",
    "  };",
    "  const beforeReply = extractReply(beforeText);",
    '  let bodyText = "";',
    '  let outcome = "timeout";',
    `  for (let i = 0; i < ${pollTimes}; i += 1) {`,
    "    await activePage.waitForTimeout(1000);",
    '    bodyText = await vf.locator("body").innerText().catch(() => "");',
    '    if (bodyText.includes("似乎无法针对此搜索生成回答")) { outcome = "refused"; break; }',
    "    const replyText = extractReply(bodyText);",
    "    if (replyText && replyText !== beforeReply) {",
    '      let candidate = replyText.replace(/```(?:json)?/g, "").trim();',
    '      const firstBrace = candidate.indexOf("{");',
    '      const lastBrace = candidate.lastIndexOf("}");',
    "      if (firstBrace >= 0 && lastBrace > firstBrace) candidate = candidate.slice(firstBrace, lastBrace + 1);",
    "      try {",
    "        const parsed = JSON.parse(candidate);",
    '        if (parsed && typeof parsed === "object") { outcome = "ready"; break; }',
    "      } catch {}",
    "    }",
    "  }",
    '  return { ok: outcome === "ready", stage: outcome, bodyText };',
    "} catch (error) {",
    '  return { ok: false, stage: "exception", error: String((error && error.stack) || error) };',
    "}",
  );

  return lines.join("\n");
}

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function requestJson(origin, method, pathname, body) {
  const init = { method, signal: AbortSignal.timeout(20000) };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(origin + pathname, init);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  return { status: response.status, data, text };
}

function startLocalServer({ port, runtimeDir }) {
  const child = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], {
    cwd: runtimeDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      CONNECTION_MODE: "local",
      SECRET_KEY: randomBytes(16).toString("hex"),
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "0",
      ALLOW_SHELL: "0",
      LOCALMCP_RUNTIME_DIR: runtimeDir,
      LOCALMCP_WEB_PLANNER_E2E_STUB: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const log = { stdout: "", stderr: "" };
  child.stdout.on("data", chunk => {
    log.stdout = (log.stdout + chunk).slice(-8000);
  });
  child.stderr.on("data", chunk => {
    log.stderr = (log.stderr + chunk).slice(-8000);
  });
  return { child, log };
}

async function waitForHealth(origin, server, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) {
      throw new Error(`server exited early (${server.child.exitCode}): ${server.log.stderr.slice(-1000)}`);
    }
    try {
      const response = await fetch(origin + "/health", { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch {}
    await delay(200);
  }
  throw new Error(`server did not become healthy: ${server.log.stderr.slice(-1000)}`);
}

function resolveTabbitCli(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.TABBIT_CLI_PATH) candidates.push(process.env.TABBIT_CLI_PATH);
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, "Tabbit", "LocalAgent", "bin", "tabbit-cli.exe"));
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }

  const probe = spawnSync("tabbit-cli", ["--help"], { encoding: "utf8", windowsHide: true });
  if (!probe.error) return "tabbit-cli";
  throw new Error(
    "tabbit-cli not found. Pass --tabbit-cli <path> or set TABBIT_CLI_PATH " +
      "(Windows default: %LOCALAPPDATA%\\Tabbit\\LocalAgent\\bin\\tabbit-cli.exe)."
  );
}

function resolveTabbitInstance(cli, explicitInstance) {
  if (explicitInstance) return explicitInstance;
  if (process.env.TABBIT_PLAYWRIGHT_INSTANCE) return process.env.TABBIT_PLAYWRIGHT_INSTANCE;

  const result = spawnSync(cli, ["diagnose"], { encoding: "utf8", timeout: 20000, windowsHide: true });
  const stdout = String(result.stdout || "").trim();
  let parsed = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    const start = stdout.indexOf("{");
    if (start >= 0) {
      try {
        parsed = JSON.parse(stdout.slice(start));
      } catch {}
    }
  }
  if (!parsed || !parsed.ok || !parsed.selector) {
    throw new Error(`tabbit-cli diagnose did not return a selector: ${stdout.slice(0, 400)}`);
  }
  if (parsed.connection && parsed.connection.browser && parsed.connection.browser !== "connected") {
    throw new Error(`Tabbit browser is not connected: ${JSON.stringify(parsed.connection)}`);
  }
  return String(parsed.selector);
}

function runTabbitNodeJs({ cli, env, taskName, requestId, script, timeoutMs }) {
  const result = spawnSync(
    cli,
    ["nodejs", "--task", taskName, "--request-id", requestId, "--timeout-ms", String(timeoutMs)],
    {
      input: Buffer.from(script, "utf8"),
      encoding: "utf8",
      env,
      timeout: timeoutMs + 30000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    }
  );
  if (result.error) throw new Error(`tabbit-cli spawn failed: ${result.error.message}`);
  const stdout = String(result.stdout || "").trim();
  const stderr = String(result.stderr || "").trim();
  if (!stdout) {
    throw new Error(`tabbit-cli returned no output (exit ${result.status}): ${stderr.slice(0, 500)}`);
  }

  let envelope = null;
  try {
    envelope = JSON.parse(stdout);
  } catch {
    const start = stdout.indexOf("{");
    if (start >= 0) {
      try {
        envelope = JSON.parse(stdout.slice(start));
      } catch {}
    }
  }
  if (!envelope) throw new Error(`tabbit-cli output is not JSON: ${stdout.slice(0, 500)}`);
  if (envelope.status !== "succeeded") {
    throw new Error(`tabbit-cli status=${envelope.status}: ${JSON.stringify(envelope).slice(0, 800)}`);
  }
  return envelope.result ? envelope.result.value : null;
}

function openWebSocketProbe(url) {
  const ws = new WebSocket(url);
  const queue = [];
  const waiters = [];
  ws.addEventListener("message", event => {
    let message = null;
    try {
      message = JSON.parse(String(event.data));
    } catch {}
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  });
  return {
    ws,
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
    send(message) {
      ws.send(JSON.stringify(message));
    },
    close() {
      try {
        ws.close();
      } catch {}
    },
  };
}

function waitForSocketOpen(ws, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("websocket open timeout")), timeoutMs);
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    ws.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error("websocket connection failed"));
      },
      { once: true }
    );
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 1500);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill();
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
  if (child.exitCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    console.error(String(error?.message || error));
    return 2;
  }
  if (options.help) {
    console.log(helpText());
    return 0;
  }

  const startedAt = Date.now();
  const report = {
    ok: false,
    goal: options.goal,
    maxRounds: options.maxRounds,
    steps: [],
    turns: [],
  };
  const step = (name, details = {}) => {
    report.steps.push({ name, at: new Date().toISOString(), ...details });
    console.error(`[web-planner-e2e] ${name} ${JSON.stringify(details)}`);
  };

  const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "localmcp-web-planner-e2e-"));
  const taskName = options.taskName || `wp-e2e-${Date.now().toString(36)}`;
  let tabbit = null;
  let tabbitTouched = false;
  let server = null;
  let origin = "";
  let runId = "";
  let wsProbe = null;

  try {
    const cli = resolveTabbitCli(options.tabbitCli);
    const instance = resolveTabbitInstance(cli, options.instance);
    tabbit = { cli, instance, env: { ...process.env, TABBIT_PLAYWRIGHT_INSTANCE: instance } };
    step("tabbit:ready", { cli, instance, taskName });

    const port = await findFreePort();
    origin = `http://127.0.0.1:${port}`;
    server = startLocalServer({ port, runtimeDir });
    await waitForHealth(origin, server);
    step("server:healthy", { origin });

    const statusResponse = await requestJson(origin, "GET", "/api/web-planner/status");
    ensure(statusResponse.status === 200 && statusResponse.data?.ok === true, `status failed: ${statusResponse.text}`);
    ensure(statusResponse.data.protocol === "v1", `unexpected protocol: ${statusResponse.data.protocol}`);
    step("http:status", { protocol: statusResponse.data.protocol, connections: statusResponse.data.connections });

    const issued = await requestJson(origin, "POST", "/api/web-planner/pair/issue", {});
    ensure(/^\d{6}$/.test(String(issued.data?.code || "")), `pair issue failed: ${issued.text}`);
    const redeemed = await requestJson(origin, "POST", "/api/web-planner/pair/redeem", { code: issued.data.code });
    ensure(redeemed.status === 200 && typeof redeemed.data?.token === "string", `pair redeem failed: ${redeemed.text}`);
    const verifyUrl = `/api/web-planner/pair/verify?token=${encodeURIComponent(redeemed.data.token)}`;
    const verified = await requestJson(origin, "GET", verifyUrl);
    ensure(verified.data?.valid === true, `pair verify failed: ${verified.text}`);
    step("pair:verified", { code: "6 digits", tokenLength: redeemed.data.token.length });

    wsProbe = openWebSocketProbe(
      `ws://127.0.0.1:${port}/api/web-planner/ws?token=${encodeURIComponent(redeemed.data.token)}`
    );
    await waitForSocketOpen(wsProbe.ws);
    const hello = await wsProbe.next();
    ensure(hello?.type === "hello", `missing ws hello: ${JSON.stringify(hello)}`);
    wsProbe.send({ type: "hello" });
    const helloAck = await wsProbe.next();
    ensure(helloAck?.type === "hello-ack", `missing ws hello-ack: ${JSON.stringify(helloAck)}`);
    wsProbe.send({ type: "ping" });
    const pong = await wsProbe.next();
    ensure(pong?.type === "pong", `missing ws pong: ${JSON.stringify(pong)}`);
    step("ws:hello", { protocol: hello.protocol });
    wsProbe.close();
    wsProbe = null;

    const created = await requestJson(origin, "POST", "/api/web-planner/runs", {
      goal: options.goal,
      maxRounds: options.maxRounds,
    });
    ensure(created.status === 200 && created.data?.ok === true && created.data.runId, `create run failed: ${created.text}`);
    runId = String(created.data.runId);
    report.runId = runId;
    let pendingPrompt = String(created.data.prompt || "");
    ensure(pendingPrompt, "create run returned an empty prompt");
    step("run:created", { runId, promptChars: pendingPrompt.length, maxRounds: options.maxRounds });

    let fresh = true;
    let accepted = 0;
    let finished = false;
    let turnIndex = 0;
    let requestSeq = 0;

    while (pendingPrompt) {
      if (turnIndex >= options.maxRounds + 2) throw new Error("turn loop exceeded the round budget guard");
      turnIndex += 1;
      requestSeq += 1;
      const turn = { index: turnIndex, promptChars: pendingPrompt.length };
      report.turns.push(turn);

      const script = buildGoogleAiModeScript(pendingPrompt, { fresh, waitMs: options.timeoutMs });
      tabbitTouched = true;
      const value = runTabbitNodeJs({
        cli,
        env: tabbit.env,
        taskName,
        requestId: `${taskName}-turn-${requestSeq}`,
        script,
        timeoutMs: options.timeoutMs + 60000,
      });
      fresh = false;
      if (!value || value.ok !== true) {
        const detail = value
          ? JSON.stringify({
              stage: value.stage,
              error: value.error || "",
              url: value.url || "",
              tail: String(value.bodyText || "").slice(-800),
            }).slice(0, 1200)
          : "null";
        throw new Error(`Google AI 模式 did not answer: ${detail}`);
      }

      const bodyText = String(value.bodyText || "");
      const answerText = extractGoogleAiModeReply(bodyText);
      const parsed = parsePlannerReply(answerText);
      turn.bodyChars = bodyText.length;
      turn.answerChars = answerText.length;
      turn.parseOk = parsed.ok;
      turn.op = parsed.ok ? parsed.plan.op : "";
      if (!parsed.ok) {
        turn.parseError = parsed.errorCode;
        turn.bodyTail = bodyText.slice(-800);
      }

      const replyResponse = await requestJson(origin, "POST", `/api/web-planner/runs/${encodeURIComponent(runId)}/reply`, {
        text: answerText || bodyText.slice(-2000),
      });
      const replyData = replyResponse.data || {};
      turn.kind = replyData.kind || "";
      turn.stateStatus = replyData.state?.status || "";
      step("http:reply", {
        turn: turnIndex,
        status: replyResponse.status,
        ok: replyData.ok === true,
        kind: replyData.kind || "",
        errorCode: replyData.errorCode || "",
      });

      if (!replyData.ok) {
        if (replyData.feedback) {
          turn.feedback = true;
          pendingPrompt = String(replyData.feedback);
          continue;
        }
        throw new Error(`/reply failed: ${JSON.stringify(replyData).slice(0, 500)}`);
      }

      accepted += 1;
      if (replyData.kind === "done") {
        finished = true;
        break;
      }

      if (replyData.kind === "delegate") {
        turn.taskId = String(replyData.taskId || "");
        turn.engine = String(replyData.engine || "");
        const resultResponse = await requestJson(origin, "POST", `/api/web-planner/runs/${encodeURIComponent(runId)}/result`, {
          ok: true,
          summary: DEFAULT_DELEGATE_SUMMARY,
        });
        const resultData = resultResponse.data || {};
        step("http:result", {
          turn: turnIndex,
          ok: resultData.ok === true,
          hasPrompt: Boolean(resultData.prompt),
          state: resultData.state?.status || "",
          errorCode: resultData.errorCode || "",
        });
        if (resultData.prompt) {
          pendingPrompt = String(resultData.prompt);
          continue;
        }
        if (resultData.errorCode === "ROUND_BUDGET_EXHAUSTED" || resultData.state?.status === "stopped") {
          finished = true;
          break;
        }
        throw new Error(`/result failed: ${JSON.stringify(resultData).slice(0, 500)}`);
      }

      if (replyData.kind === "ask_user") {
        turn.question = String(replyData.question || "").slice(0, 200);
        const answerResponse = await requestJson(origin, "POST", `/api/web-planner/runs/${encodeURIComponent(runId)}/answer`, {
          answer: DEFAULT_USER_ANSWER,
        });
        const answerData = answerResponse.data || {};
        step("http:answer", {
          turn: turnIndex,
          ok: answerData.ok === true,
          hasPrompt: Boolean(answerData.prompt),
          state: answerData.state?.status || "",
          errorCode: answerData.errorCode || "",
        });
        if (answerData.prompt) {
          pendingPrompt = String(answerData.prompt);
          continue;
        }
        if (answerData.errorCode === "ROUND_BUDGET_EXHAUSTED" || answerData.state?.status === "stopped") {
          finished = true;
          break;
        }
        throw new Error(`/answer failed: ${JSON.stringify(answerData).slice(0, 500)}`);
      }

      throw new Error(`unexpected reply kind: ${String(replyData.kind)}`);
    }

    ensure(accepted > 0, "no planner reply was accepted");
    ensure(finished, "run loop ended without a terminal state");

    const snapshot = await requestJson(origin, "GET", `/api/web-planner/runs/${encodeURIComponent(runId)}`);
    report.finalState = snapshot.data?.state || null;
    step("run:final", {
      status: report.finalState?.status || "",
      round: report.finalState?.round ?? null,
      summary: String(report.finalState?.summary || "").slice(0, 200),
    });

    const stopAll = await requestJson(origin, "POST", "/api/web-planner/runs/stop-all", { reason: "e2e_finished" });
    step("run:stop-all", { ok: stopAll.data?.ok === true });

    report.runId = runId;
    report.ok = true;
  } catch (error) {
    report.error = String(error?.stack || error);
    console.error(`[web-planner-e2e] FAILED: ${report.error}`);
  } finally {
    if (wsProbe) wsProbe.close();
    if (server) await stopChild(server.child);
    if (tabbit && tabbitTouched) {
      try {
        const finishArgs = ["finish", "--task", taskName];
        if (!options.keepTask) finishArgs.push("--discard");
        spawnSync(tabbit.cli, finishArgs, { encoding: "utf8", env: tabbit.env, timeout: 30000, windowsHide: true });
      } catch {}
    }
    if (options.keepArtifacts) {
      console.error(`[web-planner-e2e] runtime kept at ${runtimeDir}`);
    } else {
      const resolved = path.resolve(runtimeDir);
      const tmpRoot = path.resolve(os.tmpdir());
      if (path.dirname(resolved) === tmpRoot && path.basename(resolved).startsWith("localmcp-web-planner-e2e-")) {
        try {
          rmSync(resolved, { recursive: true, force: true });
        } catch {}
      }
    }
  }

  report.durationMs = Date.now() - startedAt;
  if (options.reportPath) {
    try {
      writeFileSync(path.resolve(options.reportPath), JSON.stringify(report, null, 2), "utf8");
    } catch (error) {
      console.error(`[web-planner-e2e] could not write report: ${String(error?.message || error)}`);
      report.ok = false;
    }
  }
  console.log(
    JSON.stringify({
      ok: report.ok,
      runId: report.runId || "",
      turns: report.turns.length,
      durationMs: report.durationMs,
      error: report.error ? String(report.error).split("\n")[0] : "",
    })
  );
  return report.ok ? 0 : 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  main()
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
