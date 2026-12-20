#!/usr/bin/env node
/**
 * LocalMCP Web Planner Bridge - real extension E2E.
 *
 * Loads the unpacked extension into a fresh Tabbit Browser (Chromium)
 * profile, drives the real popup entry (pair -> goal -> 开始规划), lets the
 * content script automate Google AI 模式, and verifies the round loop ends in
 * `done`. By default the server dispatches the delegate turn to a REAL local
 * engine (default: claude) and waits for the delegate-watcher to settle the
 * task and re-inject the next planner prompt on its own. Pass --stub to use
 * the deterministic E2E stub and feed /result manually instead.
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
const DEFAULT_GOAL = "确认 package.json 的 name 字段";
const DEFAULT_DELEGATE_SUMMARY = "package.json 的 name 字段为 local-mcp";

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

export function parseCliArgs(argv = []) {
  const options = {
    goal: DEFAULT_GOAL,
    timeoutMs: 300000,
    engine: "claude",
    stub: false,
    reportPath: "",
    extensionDir: path.join(ROOT, "extension"),
    browserPath: "",
    keepProfile: false,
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
      case "--timeout-ms":
        options.timeoutMs = Number(takeValue());
        break;
      case "--engine":
        options.engine = String(takeValue()).trim();
        break;
      case "--stub":
        options.stub = true;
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
  if (!String(options.goal || "").trim()) throw new Error("--goal must not be empty");
  if (!String(options.engine || "").trim()) throw new Error("--engine must not be empty");
  return options;
}

export function helpText() {
  return [
    "LocalMCP Web Planner real extension E2E",
    "",
    "Usage:",
    "  node scripts/web-planner-extension-e2e.mjs [options]",
    "",
    "Options:",
    "  --goal <text>          Planner goal (default: 确认 package.json 的 name 字段)",
    "  --timeout-ms <ms>      Per-stage wait budget (default: 300000)",
    "  --engine <name>        Real local engine for aliases A/B/C (default: claude)",
    "  --stub                 Use the deterministic E2E stub and POST /result manually",
    "  --report <path>        Write a JSON report to this path",
    "  --extension-dir <dir>  Unpacked extension directory (default: <repo>/extension)",
    "  --browser <path>       Chromium browser executable (default: Tabbit Browser)",
    "  --keep-profile         Keep the temporary browser profile",
    "  --help                 Show this help",
  ].join("\n");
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

function startLocalServer({ port, runtimeDir, secretKey, engine, stub }) {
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
  delete env.LOCALMCP_WEB_PLANNER_E2E_STUB;
  delete env.LOCALMCP_WEB_PLANNER_ENGINE_MAP;
  if (stub) env.LOCALMCP_WEB_PLANNER_E2E_STUB = "1";
  else env.LOCALMCP_WEB_PLANNER_ENGINE_MAP = `A=${engine},B=${engine},C=${engine}`;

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

function parseMcpResponseBody(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {}
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    try {
      return JSON.parse(line.slice(5).trim());
    } catch {}
  }
  return null;
}

async function mcpCallTool(origin, secretKey, name, args) {
  const url = `${origin}/mcp?secret-key=${encodeURIComponent(secretKey)}`;
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const initResponse = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        clientInfo: { name: "web-planner-extension-e2e", version: "1.0" },
        capabilities: {},
      },
    }),
    signal: AbortSignal.timeout(30000),
  });
  const sessionId = initResponse.headers.get("mcp-session-id") || "";
  await initResponse.text();
  const response = await fetch(url, {
    method: "POST",
    headers: { ...headers, ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }),
    signal: AbortSignal.timeout(60000),
  });
  const payload = parseMcpResponseBody(await response.text());
  const result = payload?.result || {};
  return {
    isError: Boolean(result.isError),
    structured: result.structuredContent || null,
    text: String(result.content?.[0]?.text || ""),
  };
}

async function assertLocalEngineAvailable(origin, secretKey, engine) {
  const listed = await mcpCallTool(origin, secretKey, "agent_list", { limit: 30 });
  const engines = Array.isArray(listed.structured?.engines) ? listed.structured.engines : [];
  const wanted = String(engine || "").trim().toLowerCase();
  const match = engines.find(item => String(item?.engine || "").toLowerCase() === wanted);
  if (!match || match.available !== true) {
    const available = engines
      .filter(item => item?.available === true)
      .map(item => String(item.engine || ""))
      .filter(Boolean)
      .join(", ");
    throw new Error(
      `local engine "${engine}" is not available (available: ${available || "none"}). Pass --engine <name>.`
    );
  }
  return match;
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

function resolveBrowserPath(explicitPath) {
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

function launchBrowser({ browserPath, profileDir, cdpPort, extensionDir }) {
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

async function waitForCdp(cdpPort, child, timeoutMs = 30000) {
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

async function listTargets(cdpPort) {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(3000) });
  return response.json();
}

async function waitForExtensionId(cdpPort, timeoutMs = 30000) {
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

async function newPageTarget(cdpPort, url) {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(url)}`, {
    method: "PUT",
    signal: AbortSignal.timeout(10000),
  });
  ensure(response.ok, `could not create page target: ${response.status}`);
  return response.json();
}

async function openCdpSession(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("CDP websocket failed to open")), { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  ws.addEventListener("message", event => {
    let message = null;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (!message.id) return;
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
  };
}

async function cdpEval(session, expression) {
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

async function waitForCondition(check, timeoutMs, intervalMs = 300) {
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
    mode: options.stub ? "stub" : "real",
    engine: options.stub ? "" : options.engine,
    steps: [],
  };
  const step = (name, details = {}) => {
    report.steps.push({ name, at: new Date().toISOString(), ...details });
    console.error(`[web-planner-extension-e2e] ${name} ${JSON.stringify(details)}`);
  };

  const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "localmcp-web-planner-extension-e2e-"));
  const profileDir = mkdtempSync(path.join(os.tmpdir(), "localmcp-web-planner-extension-profile-"));
  writeFileSync(path.join(runtimeDir, "package.json"), JSON.stringify({ name: "local-mcp" }, null, 2), "utf8");
  let server = null;
  let browser = null;
  let sessions = [];
  let origin = "";
  let keepVisibleTimer = null;

  try {
    const port = await findFreePort();
    origin = `http://127.0.0.1:${port}`;
    const secretKey = randomBytes(16).toString("hex");
    server = startLocalServer({ port, runtimeDir, secretKey, engine: options.engine, stub: options.stub });
    await waitForHealth(origin, server);
    step("server:healthy", { origin });

    if (!options.stub) {
      const engineProbe = await assertLocalEngineAvailable(origin, secretKey, options.engine);
      step("engine:available", { engine: options.engine, transport: String(engineProbe.transport || "") });
    }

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
    const hasStartEntry = await cdpEval(
      popup,
      "Boolean(document.getElementById('goal') && document.getElementById('start'))"
    );
    ensure(hasStartEntry, "popup does not expose the goal/start entry");
    step("popup:loaded", { goalEntry: true });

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
    if (!connected) {
      const pairState = await cdpEval(
        popup,
        "(async () => JSON.stringify({status:document.getElementById('status').textContent, state: await chrome.runtime.sendMessage({type:'web-planner:get-state'})}))()"
      ).catch(() => "");
      throw new Error(`extension did not connect after popup pairing: ${String(pairState)}`);
    }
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

    await cdpEval(
      popup,
      `(() => {
        document.getElementById("goal").value = ${JSON.stringify(options.goal)};
        document.getElementById("start").click();
        return true;
      })()`
    );

    let runId = "";
    const created = await waitForCondition(async () => {
      const list = await requestJson(origin, "GET", "/api/web-planner/runs");
      const runs = list.data?.runs || [];
      if (!runs.length) return false;
      runId = String(runs[runs.length - 1].runId || "");
      return Boolean(runId);
    }, 15000);
    ensure(created, "popup did not create a run");
    step("run:created", { runId });

    const getSnapshot = async () => {
      const response = await requestJson(origin, "GET", `/api/web-planner/runs/${encodeURIComponent(runId)}`);
      return response.data?.state || null;
    };

    const reachedExecuting = await waitForCondition(async () => {
      const snapshot = await getSnapshot();
      return snapshot?.status === "executing" ? snapshot : null;
    }, options.timeoutMs);
    ensure(reachedExecuting, "run never reached executing (content script did not submit a delegate reply)");
    step("run:executing", { round: reachedExecuting.round });
    report.delegateTaskId = String(reachedExecuting.activeTaskId || "");
    ensure(report.delegateTaskId, "run is executing without an activeTaskId (agent_dispatch returned no task)");
    step("run:delegate", { taskId: report.delegateTaskId, round: reachedExecuting.round });

    if (options.stub) {
      const resultResponse = await requestJson(
        origin,
        "POST",
        `/api/web-planner/runs/${encodeURIComponent(runId)}/result`,
        { ok: true, summary: DEFAULT_DELEGATE_SUMMARY }
      );
      ensure(resultResponse.data?.ok === true, `result call failed: ${resultResponse.text}`);
      step("run:result", { round: resultResponse.data?.state?.round || 0 });
    } else {
      const autoContinued = await waitForCondition(async () => {
        const snapshot = await getSnapshot();
        return snapshot?.status === "awaiting_plan" && snapshot.round >= 2 ? snapshot : null;
      }, options.timeoutMs);
      ensure(autoContinued, "delegate-watcher did not auto-continue the run to awaiting_plan round 2");
      ensure(Number(autoContinued.completed || 0) >= 1, "delegate-watcher settled without a completed summary");
      report.autoContinued = true;
      step("run:auto-continued", { round: autoContinued.round, completed: autoContinued.completed });
    }

    const finished = await waitForCondition(async () => {
      const snapshot = await getSnapshot();
      return snapshot?.status === "done" ? snapshot : null;
    }, options.timeoutMs);
    ensure(finished, "run never reached done");
    report.runId = runId;
    report.finalState = finished;
    step("run:done", { round: finished.round, summary: String(finished.summary || "").slice(0, 200) });

    const popupStatus = await cdpEval(popup, "document.getElementById('runStatus').textContent");
    report.popupStatus = String(popupStatus || "");
    step("popup:status", { text: report.popupStatus });

    report.ok = true;
  } catch (error) {
    report.error = String(error?.stack || error);
    console.error(`[web-planner-extension-e2e] FAILED: ${report.error}`);
  } finally {
    if (keepVisibleTimer) clearInterval(keepVisibleTimer);
    for (const session of sessions) session.close();
    if (server) {
      try {
        await requestJson(origin, "POST", "/api/web-planner/runs/stop-all", {});
      } catch {}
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
