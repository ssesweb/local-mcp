#!/usr/bin/env node
/**
 * LocalMCP Web Planner - file bridge real E2E.
 *
 * Loads the unpacked extension into a fresh Tabbit Browser profile, pairs it
 * with an isolated local server, opens Google AI 模式, and drives the file
 * bridge through the HTTP API: a local input file is sliced into attachments,
 * uploaded by the content script, the full reply text is read back, and the
 * output file is verified on disk.
 *
 * Not part of CI. Run on Windows with the Tabbit Browser + extension unpacked.
 */

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PROMPT = "请阅读附件并回答：包含 NEEDLE 的那一行里 secret 的值是什么？只输出该值。";
const NEEDLE_SECRET = "ZEBRA-FILE-BRIDGE-1";

export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

export function parseCliArgs(argv = []) {
  const options = {
    prompt: DEFAULT_PROMPT,
    timeoutMs: 300000,
    reportPath: "",
    extensionDir: path.join(ROOT, "extension"),
    browserPath: "",
    keepProfile: false,
    injectFailures: 0,
    maxReplyChars: 0,
    maxAttempts: 0,
    popupRetry: false,
    popupStop: false,
    popupStopAll: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    const eq = raw.indexOf("=");
    const name = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : "";
    const takeValue = () => (eq >= 0 ? inline : String(argv[++i] ?? ""));
    switch (name) {
      case "--prompt":
        options.prompt = takeValue();
        break;
      case "--timeout-ms":
        options.timeoutMs = Number(takeValue());
        break;
      case "--report":
        options.reportPath = takeValue();
        break;
      case "--extension-dir":
        options.extensionDir = path.resolve(takeValue());
        break;
      case "--browser":
        options.browserPath = takeValue();
        break;
      case "--keep-profile":
        options.keepProfile = true;
        break;
      case "--inject-failures":
        options.injectFailures = Number(takeValue());
        break;
      case "--max-reply-chars":
        options.maxReplyChars = Number(takeValue());
        break;
      case "--max-attempts":
        options.maxAttempts = Number(takeValue());
        break;
      case "--popup-retry":
        options.popupRetry = true;
        break;
      case "--popup-stop":
        options.popupStop = true;
        break;
      case "--popup-stop-all":
        options.popupStopAll = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown option: ${raw}`);
    }
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 30000) {
    throw new Error("--timeout-ms must be at least 30000");
  }
  if (!String(options.prompt || "").trim()) throw new Error("--prompt must not be empty");
  if (!Number.isInteger(options.injectFailures) || options.injectFailures < 0) {
    throw new Error("--inject-failures must be a non-negative integer");
  }
  if (!Number.isInteger(options.maxReplyChars) || options.maxReplyChars < 0) {
    throw new Error("--max-reply-chars must be a non-negative integer");
  }
  if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 0) {
    throw new Error("--max-attempts must be a non-negative integer");
  }
  if (options.popupRetry && options.injectFailures < 1) {
    throw new Error("--popup-retry requires --inject-failures >= 1");
  }
  if (options.popupRetry && options.maxAttempts !== 1) {
    throw new Error("--popup-retry requires --max-attempts 1");
  }
  if (options.popupStop && options.popupRetry) {
    throw new Error("--popup-stop cannot be combined with --popup-retry");
  }
  if (options.popupStopAll && (options.popupStop || options.popupRetry)) {
    throw new Error("--popup-stop-all cannot be combined with other popup action flags");
  }
  return options;
}

export function helpText() {
  return [
    "LocalMCP Web Planner file bridge E2E",
    "",
    "Usage:",
    "  node scripts/web-planner-file-bridge-e2e.mjs [options]",
    "",
    "Options:",
    "  --prompt <text>         Question to send with the file (default: NEEDLE secret question)",
    "  --timeout-ms <ms>       Per-stage wait budget (default: 300000)",
    "  --report <path>         Write a JSON report to this path",
    "  --extension-dir <dir>   Unpacked extension directory (default: <repo>/extension)",
    "  --browser <path>        Chromium browser executable (default: Tabbit Browser)",
    "  --inject-failures <n>   Make the first n file turns fail before touching the page (default: 0)",
    "  --max-reply-chars <n>   Override LOCALMCP_WEB_PLANNER_FILE_MAX_REPLY_CHARS (default: 0)",
    "  --max-attempts <n>      Override LOCALMCP_WEB_PLANNER_FILE_MAX_ATTEMPTS (default: 0)",
    "  --popup-retry           After a failed run, click the popup Retry button and expect completion",
    "  --popup-stop            Click the popup Stop button while awaiting the reply and expect stopped",
    "  --popup-stop-all        Click the popup Stop all button while awaiting the reply and expect stopped",
    "  --keep-profile          Keep the temporary browser profile",
    "  --help                  Show this help",
  ].join("\n");
}

export async function findFreePort() {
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

export async function requestJson(origin, method, pathname, body) {
  const init = { method, signal: AbortSignal.timeout(30000) };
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

export function startLocalServer({ port, runtimeDir, secretKey, maxReplyChars = 0, maxAttempts = 0 }) {
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    CONNECTION_MODE: "local",
    SECRET_KEY: secretKey,
    ALLOW_AGENTS: "1",
    ALLOW_WRITES: "0",
    ALLOW_SHELL: "0",
    LOCALMCP_RUNTIME_DIR: runtimeDir,
    LOCAL_CONTROL_ROOTS: runtimeDir,
  };
  if (maxReplyChars > 0) env.LOCALMCP_WEB_PLANNER_FILE_MAX_REPLY_CHARS = String(maxReplyChars);
  if (maxAttempts > 0) env.LOCALMCP_WEB_PLANNER_FILE_MAX_ATTEMPTS = String(maxAttempts);
  delete env.LOCALMCP_WEB_PLANNER_E2E_STUB;
  delete env.LOCALMCP_WEB_PLANNER_ENGINE_MAP;

  const child = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], {
    cwd: runtimeDir,
    env,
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

export async function waitForHealth(origin, server, timeoutMs = 30000) {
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

export function resolveBrowserPath(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.TABBIT_BROWSER_PATH) candidates.push(process.env.TABBIT_BROWSER_PATH);
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const instancesDir = path.join(process.env.LOCALAPPDATA, "Tabbit", "LocalAgent", "instances");
    try {
      for (const name of readdirSync(instancesDir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const info = JSON.parse(readFileSync(path.join(instancesDir, name), "utf8"));
          if (info?.browserPath) candidates.push(String(info.browserPath));
        } catch {}
      }
    } catch {}
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error("Tabbit Browser not found. Pass --browser <path> or set TABBIT_BROWSER_PATH.");
}

export function launchBrowser({ browserPath, profileDir, cdpPort, extensionDir }) {
  const child = spawn(
    browserPath,
    [
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: "ignore", detached: false, windowsHide: false }
  );
  return child;
}

export async function waitForCdp(cdpPort, child, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) throw new Error(`browser exited early (${child.exitCode})`);
    try {
      const response = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {}
    await delay(200);
  }
  throw new Error("browser CDP endpoint did not become ready");
}

export async function listTargets(cdpPort) {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(3000) });
  return response.json();
}

export async function waitForExtensionId(cdpPort, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await listTargets(cdpPort);
      const worker = targets.find(
        item => item.type === "service_worker" && /^chrome-extension:\/\/[^/]+\/src\/background\.js/.test(item.url)
      );
      if (worker) return new URL(worker.url).hostname;
    } catch {}
    await delay(300);
  }
  throw new Error("extension service worker target not found");
}

export async function newPageTarget(cdpPort, url) {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(url)}`, {
    method: "PUT",
    signal: AbortSignal.timeout(10000),
  });
  ensure(response.ok, `could not create page target: ${response.status}`);
  return response.json();
}

export async function openCdpSession(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("CDP websocket failed to open")), { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.addEventListener("message", event => {
    let message = null;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (!message.id) {
      for (const listener of listeners) {
        try {
          listener(message);
        } catch {}
      }
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(String(message.error.message || "CDP error")));
    else entry.resolve(message.result);
  });
  return {
    ws,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      try {
        ws.close();
      } catch {}
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export async function cdpEval(session, expression) {
  const result = await session.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(`CDP eval failed: ${result.exceptionDetails.text || JSON.stringify(result.exceptionDetails)}`);
  }
  return result.result ? result.result.value : undefined;
}

export async function waitForCondition(check, timeoutMs, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = String(error?.message || error);
    }
    await delay(intervalMs);
  }
  return null;
}

function writeFileBridgeInput(filePath) {
  const filler = Array.from({ length: 4500 }, (_, i) =>
    `L${String(i).padStart(6, "0")} ${"x".repeat(92)}`.slice(0, 99)
  ).join("\n");
  const text = `${filler}\nL004500 NEEDLE secret=${NEEDLE_SECRET}\n`;
  writeFileSync(filePath, text, "utf8");
  return text.length;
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
  const report = { ok: false, prompt: options.prompt, steps: [] };
  const step = (name, details = {}) => {
    report.steps.push({ name, at: new Date().toISOString(), ...details });
    console.error(`[web-planner-file-bridge-e2e] ${name} ${JSON.stringify(details)}`);
  };

  const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "localmcp-web-planner-file-bridge-e2e-"));
  const profileDir = mkdtempSync(path.join(os.tmpdir(), "localmcp-web-planner-file-bridge-profile-"));
  let server = null;
  let browser = null;
  const sessions = [];
  let origin = "";
  let keepVisibleTimer = null;

  try {
    const inputPath = path.join(runtimeDir, "bridge-input.txt");
    const outputPath = path.join(runtimeDir, "bridge-answer.md");
    report.inputPath = inputPath;
    report.outputPath = outputPath;
    report.inputChars = writeFileBridgeInput(inputPath);
    step("input:written", { chars: report.inputChars });

    const port = await findFreePort();
    origin = `http://127.0.0.1:${port}`;
    const secretKey = randomBytes(16).toString("hex");
    server = startLocalServer({
      port,
      runtimeDir,
      secretKey,
      maxReplyChars: options.maxReplyChars,
      maxAttempts: options.maxAttempts,
    });
    await waitForHealth(origin, server);
    step("server:healthy", { origin });

    const issued = await requestJson(origin, "POST", "/api/web-planner/pair/issue", {});
    ensure(/^\d{6}$/.test(String(issued.data?.code || "")), `pair issue failed: ${issued.text}`);

    const browserPath = resolveBrowserPath(options.browserPath);
    const cdpPort = await findFreePort();
    browser = launchBrowser({ browserPath, profileDir, cdpPort, extensionDir: options.extensionDir });
    await waitForCdp(cdpPort, browser);
    const extensionId = await waitForExtensionId(cdpPort);
    step("extension:loaded", { extensionId, browserPath });

    const popupTarget = await newPageTarget(cdpPort, `chrome-extension://${extensionId}/src/popup.html`);
    const popup = await openCdpSession(popupTarget.webSocketDebuggerUrl);
    sessions.push(popup);
    await waitForCondition(async () => cdpEval(popup, "document.readyState === 'complete'"), 15000);
    await delay(300);

    await cdpEval(
      popup,
      `(() => {
        document.getElementById("endpoint").value = ${JSON.stringify(origin)};
        document.getElementById("code").value = ${JSON.stringify(issued.data.code)};
        document.getElementById("pair").click();
        return true;
      })()`
    );
    const connected = await waitForCondition(
      async () =>
        cdpEval(popup, "chrome.runtime.sendMessage({type:'web-planner:get-state'}).then(s => Boolean(s && s.connected))"),
      20000
    );
    ensure(connected, "extension did not connect after popup pairing");
    step("popup:paired", {});

    const googleTarget = await newPageTarget(cdpPort, "https://www.google.com/search?udm=50");
    const google = await openCdpSession(googleTarget.webSocketDebuggerUrl);
    sessions.push(google);
    await google.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await google.send("Page.setWebLifecycleState", { state: "active" });
    await google.send("Page.bringToFront");
    keepVisibleTimer = setInterval(() => {
      void google.send("Page.setWebLifecycleState", { state: "active" }).catch(() => {});
      void google.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    }, 1000);
    const composerReady = await waitForCondition(
      async () => cdpEval(google, "document.visibilityState === 'visible' && Boolean(document.querySelector('textarea'))"),
      30000
    );
    ensure(composerReady, "Google AI 模式 composer did not appear");
    step("google:ready", {});
    const contentScriptReady = await waitForCondition(
      async () => cdpEval(google, "document.documentElement.getAttribute('data-lmcp-content') === '1'"),
      30000
    );
    ensure(contentScriptReady, "extension content script did not mark the Google AI 模式 page");
    const fileUiReady = await waitForCondition(
      async () =>
        cdpEval(
          google,
          "Array.from(document.querySelectorAll('button,[role=button]')).some(el => { const style = getComputedStyle(el); const visible = (el.offsetWidth > 0 || el.offsetHeight > 0) && style.visibility !== 'hidden'; return visible && String(el.getAttribute('aria-label') || '').includes('添加文件'); })"
        ),
      30000
    );
    ensure(fileUiReady, "Google AI 模式 file upload control did not appear");
    await delay(500);

    if (options.injectFailures > 0) {
      const injected = await cdpEval(
        popup,
        `chrome.runtime.sendMessage({ type: "web-planner:inject-file-failure", count: ${Number(options.injectFailures)} }).then(r => Boolean(r && r.ok))`
      );
      ensure(injected === true, "could not inject the requested file failures");
      step("extension:inject-failures", { count: options.injectFailures });
    }

    const preStatus = await requestJson(origin, "GET", "/api/web-planner/status");
    step("server:status", { connections: Number(preStatus.data?.connections || 0) });

    await cdpEval(
      popup,
      `(() => {
        document.getElementById("fileInputPath").value = ${JSON.stringify(inputPath)};
        document.getElementById("fileOutputPath").value = ${JSON.stringify(outputPath)};
        document.getElementById("filePrompt").value = ${JSON.stringify(options.prompt)};
        document.getElementById("startFile").click();
        return true;
      })()`
    );
    const createdState = await waitForCondition(async () => {
      const response = await requestJson(origin, "GET", "/api/web-planner/file-runs");
      const runs = Array.isArray(response.data?.runs) ? response.data.runs : [];
      const last = runs[runs.length - 1];
      return last && last.prompt === options.prompt ? last : null;
    }, 15000);
    ensure(createdState, "file run was not created from the popup file bridge entry");
    const runId = String(createdState.runId || "");
    report.runId = runId;
    report.chunkCount = Number(createdState.chunkCount || 0);
    step("file-run:created", { runId, chunkCount: report.chunkCount });
    ensure(report.chunkCount >= 2, "expected the input file to be sliced into at least two chunks");
    await delay(1000);
    const postStatus = await requestJson(origin, "GET", "/api/web-planner/status");
    step("server:status-after", { connections: Number(postStatus.data?.connections || 0) });

    if (options.popupStop || options.popupStopAll) {
      const stopButtonId = options.popupStopAll ? "stopAllFile" : "stopFile";
      const stopStepPrefix = options.popupStopAll ? "popup:stop-all" : "popup:stop";
      const stopVisible = await waitForCondition(
        async () => cdpEval(popup, `!document.getElementById('${stopButtonId}').hidden`),
        15000
      );
      ensure(stopVisible, "popup stop button did not appear while awaiting the reply");
      step(`${stopStepPrefix}-visible`, {});
      await cdpEval(popup, `document.getElementById('${stopButtonId}').click()`);
      step(`${stopStepPrefix}-clicked`, {});
      const stopped = await waitForCondition(async () => {
        const response = await requestJson(origin, "GET", `/api/web-planner/file-runs/${encodeURIComponent(runId)}`);
        const state = response.data?.state || null;
        return state && state.status === "stopped" ? state : null;
      }, 15000);
      ensure(stopped, "file run did not become stopped after clicking the popup stop button");
      report.finalState = stopped;
      report.attempt = Number(stopped.attempt) || 1;
      report.stopped = true;
      ensure(!existsSync(outputPath), "stopped run should not write the output file");
      const popupSawStopped = await waitForCondition(
        async () => cdpEval(popup, "document.getElementById('fileStatus').textContent.includes('已停止')"),
        15000
      );
      ensure(popupSawStopped, "popup fileStatus did not report the stopped state");
      step("file-run:stopped", { attempt: report.attempt });
      const retryAfterStop = await waitForCondition(
        async () => cdpEval(popup, "!document.getElementById('retryFile').hidden"),
        15000
      );
      ensure(retryAfterStop, "popup retry button did not appear after stopping");
    }

    if (!options.popupStop && !options.popupStopAll) {
    const terminalRun = async () => {
      const response = await requestJson(origin, "GET", `/api/web-planner/file-runs/${encodeURIComponent(runId)}`);
      const state = response.data?.state || null;
      if (!state) return null;
      return state.status === "done" || state.status === "failed" || state.status === "stopped" ? state : null;
    };
    let finished = await waitForCondition(terminalRun, options.timeoutMs);

    if (options.popupRetry) {
      ensure(finished, "file run did not reach a terminal state");
      ensure(finished.status === "failed", `expected a failed file run before retry, got ${finished.status}`);
      const failedAttempt = Number(finished.attempt) || 1;
      step("file-run:failed-before-retry", { error: finished.error || "" });
      const retryVisible = await waitForCondition(
        async () => cdpEval(popup, "!document.getElementById('retryFile').hidden"),
        15000
      );
      ensure(retryVisible, "popup retry button did not appear after the file run failed");
      step("popup:retry-visible", {});
      await cdpEval(popup, "document.getElementById('retryFile').click()");
      step("popup:retry-clicked", {});
      finished = await waitForCondition(async () => {
        const state = await terminalRun();
        if (!state) return null;
        return (Number(state.attempt) || 1) > failedAttempt ? state : null;
      }, options.timeoutMs);
      ensure(finished, "file run did not reach a terminal state after retry");
    } else {
      ensure(finished, "file run did not reach a terminal state");
    }
    ensure(finished.status === "done", `file run ended with ${finished.status}: ${finished.error || "unknown"}`);
    report.finalState = finished;
    report.attempt = Number(finished.attempt) || 1;
    report.truncated = Boolean(finished.truncated);
    report.replyRawChars = Number(finished.replyRawChars) || 0;
    step("file-run:done", {
      replyChars: finished.replyChars,
      attempt: report.attempt,
      truncated: report.truncated,
    });

    if (options.injectFailures > 0) {
      ensure(
        report.attempt === options.injectFailures + 1,
        `expected attempt ${options.injectFailures + 1}, got ${report.attempt}`
      );
    }
    if (options.maxReplyChars > 0) {
      ensure(finished.truncated === true, "expected the reply to be truncated by maxReplyChars");
      ensure(report.replyRawChars > finished.replyChars, "truncated reply should report rawChars > replyChars");
      ensure(finished.replyChars <= options.maxReplyChars, "replyChars should not exceed maxReplyChars");
    } else {
      ensure(finished.truncated !== true, "unexpected truncation on an unrestricted reply");
    }

    const outputText = readFileSync(outputPath, "utf8");
    report.outputChars = outputText.length;
    report.outputPreview = outputText.slice(0, 200);
    if (finished.truncated) {
      ensure(outputText.length === finished.replyChars, "truncated output length should equal replyChars");
    } else {
      ensure(outputText.includes(NEEDLE_SECRET), "output file does not contain the expected answer");
    }
    step("output:verified", { chars: outputText.length });

    const popupSawDone = await waitForCondition(
      async () => cdpEval(popup, "document.getElementById('fileStatus').textContent.includes('已完成')"),
      15000
    );
    ensure(popupSawDone, "popup fileStatus did not report completion");
    step("popup:file-done", {});

    }

    report.ok = true;
  } catch (error) {
    report.error = String(error?.stack || error);
    console.error(`[web-planner-file-bridge-e2e] FAILED: ${report.error}`);
  } finally {
    if (keepVisibleTimer) clearInterval(keepVisibleTimer);
    for (const session of sessions) session.close();
    if (server) {
      try {
        server.child.kill();
      } catch {}
    }
    if (browser) {
      try {
        execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } catch {}
      await delay(500);
    }
    try {
      if (!options.keepProfile) rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
    try {
      rmSync(runtimeDir, { recursive: true, force: true });
    } catch {}
  }

  report.durationMs = Date.now() - startedAt;
  if (options.reportPath) {
    try {
      writeFileSync(path.resolve(options.reportPath), JSON.stringify(report, null, 2), "utf8");
    } catch (error) {
      report.ok = false;
      console.error(String(error?.message || error));
    }
  }
  console.log(
    JSON.stringify({
      ok: report.ok,
      runId: report.runId || "",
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
