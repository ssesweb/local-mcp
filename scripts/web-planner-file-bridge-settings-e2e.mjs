#!/usr/bin/env node
/**
 * LocalMCP Web Planner - file bridge real E2E driven from the desktop settings page.
 *
 * Boots a real Electron renderer wired to a real RuntimeManager workbench,
 * opens the settings page [ 05 // WEB PLANNER ], fills the local file bridge
 * inputs and clicks「发送文件」.  The click travels through the real
 * workbenchApi path (RuntimeManager.workbenchApiRequest -> loopback server ->
 * fileBridge -> WebSocket -> unpacked extension -> Google AI 模式), and the
 * reply is written back into the local output file.
 *
 * Not part of CI. Run on Windows with Tabbit Browser and a built
 * desktop/renderer-dist (npm run desktop:ui).
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const DEFAULT_PROMPT = "请阅读附件并回答：包含 NEEDLE 的那一行里 secret 的值是什么？只输出该值。";
const NEEDLE_SECRET = "ZEBRA-FILE-BRIDGE-1";

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function ensure(condition, message) {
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
    settingsRetry: false,
    settingsStop: false,
    settingsStopAll: false,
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
      case "--settings-retry":
        options.settingsRetry = true;
        break;
      case "--settings-stop":
        options.settingsStop = true;
        break;
      case "--settings-stop-all":
        options.settingsStopAll = true;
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
  if (options.settingsRetry && options.settingsStop) {
    throw new Error("--settings-stop cannot be combined with --settings-retry");
  }
  if (options.settingsStopAll && (options.settingsStop || options.settingsRetry)) {
    throw new Error("--settings-stop-all cannot be combined with other settings action flags");
  }
  return options;
}

export function helpText() {
  return [
    "LocalMCP Web Planner file bridge settings-page E2E",
    "",
    "Usage:",
    "  node scripts/web-planner-file-bridge-settings-e2e.mjs [options]",
    "",
    "Options:",
    "  --prompt <text>         Question to send with the file (default: NEEDLE secret question)",
    "  --timeout-ms <ms>       Per-stage wait budget (default: 300000)",
    "  --report <path>         Write a JSON report to this path",
    "  --extension-dir <dir>   Unpacked extension directory (default: <repo>/extension)",
    "  --browser <path>        Chromium browser executable (default: Tabbit Browser)",
    "  --settings-retry        Force one file failure, then click the settings page Retry button",
    "  --settings-stop         Click the settings page Stop button while awaiting the reply",
    "  --settings-stop-all     Click the settings page Stop all button while awaiting the reply",
    "  --keep-profile          Keep the temporary browser profile",
    "  --help                  Show this help",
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

function resolveElectronPath() {
  if (process.env.ELECTRON_PATH && existsSync(process.env.ELECTRON_PATH)) {
    return process.env.ELECTRON_PATH;
  }
  let fromPackage = "";
  try {
    fromPackage = String(require("electron") || "");
  } catch {}
  if (fromPackage && existsSync(fromPackage)) return fromPackage;
  const fallback = path.join(
    ROOT,
    "node_modules",
    "electron",
    "dist",
    process.platform === "win32"
      ? "electron.exe"
      : process.platform === "darwin"
      ? "Electron.app/Contents/MacOS/Electron"
      : "electron"
  );
  if (existsSync(fallback)) return fallback;
  throw new Error("Electron binary not found under node_modules/electron/dist (run npx install-electron).");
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

async function waitForFileJson(filePath, timeoutMs, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (existsSync(filePath)) {
        const text = readFileSync(filePath, "utf8");
        if (text.trim()) return JSON.parse(text);
      }
    } catch {}
    await delay(intervalMs);
  }
  return null;
}

async function waitForHandshakeOrProbe(paths, timeoutMs, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (existsSync(paths.probeFile)) {
        const probeText = readFileSync(paths.probeFile, "utf8").trim();
        if (probeText) return { probe: JSON.parse(probeText) };
      }
    } catch {}
    try {
      if (existsSync(paths.handshakeFile)) {
        const handshakeText = readFileSync(paths.handshakeFile, "utf8").trim();
        if (handshakeText) return { handshake: JSON.parse(handshakeText) };
      }
    } catch {}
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

export function buildSettingsHarness({
  repoRoot,
  paths,
  inputPath,
  outputPath,
  prompt,
  timeoutMs,
  settingsRetry = false,
  settingsStop = false,
  settingsStopAll = false,
}) {
  return `"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow, ipcMain, protocol } = require("electron");

const repoRoot = ${JSON.stringify(repoRoot)};
const paths = ${JSON.stringify(paths)};
const inputPath = ${JSON.stringify(inputPath)};
const outputPath = ${JSON.stringify(outputPath)};
const promptText = ${JSON.stringify(prompt)};
const timeoutMs = ${Number(timeoutMs) || 300000};
const settingsRetry = ${settingsRetry ? "true" : "false"};
const settingsStop = ${settingsStop ? "true" : "false"};
const settingsStopAll = ${settingsStopAll ? "true" : "false"};

app.setPath("userData", paths.electronUserData);

const { registerLocalAppScheme, registerLocalAppProtocolHandler } = require(
  path.join(repoRoot, "desktop", "local-protocol.cjs")
);
const { RuntimeManager } = require(path.join(repoRoot, "desktop", "runtime-manager.cjs"));

registerLocalAppScheme(protocol);

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitUntil(check, timeout, interval) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch {}
    await delay(interval || 250);
  }
  return null;
}

function writeProbe(value) {
  try {
    fs.writeFileSync(paths.probeFile, JSON.stringify(value, null, 2), "utf8");
  } catch {}
}

app.whenReady().then(async () => {
  const probe = { ok: false };
  let runtime = null;
  let protoHandle = null;
  let win = null;
  try {
    runtime = new RuntimeManager(repoRoot, { dataDir: paths.userDataDir });
    await runtime.initialize();
    const wb = await runtime.ensureDesktopWorkbench();
    probe.workbenchReady = Boolean(wb && wb.ready);
    probe.workbenchPort = Number(wb && wb.port) || 0;
    if (!probe.workbenchReady) throw new Error("desktop workbench not ready");

    protoHandle = registerLocalAppProtocolHandler({
      protocol,
      appDir: repoRoot,
      rendererDistDir: path.join(repoRoot, "desktop", "renderer-dist"),
      uiPublicDir: path.join(repoRoot, "src", "ui", "public"),
      uiDir: path.join(repoRoot, "src", "ui"),
      uiPublicDistDir: path.join(repoRoot, "src", "ui", "public-dist"),
      getActivePort: () => runtime.getActivePort(),
      getSessionSecret: () => runtime.getSessionSecret(),
      getUiSessionToken: () => runtime.getUiSessionToken(),
    });

    ipcMain.handle("mcp-desktop:invoke", async (_ev, action, payload = {}) => {
      if (action === "getState") return runtime.getSnapshot();
      if (action === "getGuide") return { content: "", preview: { instructions: "", length: 0, guideSources: null } };
      if (action === "ensureDesktopWorkbench") return await runtime.ensureDesktopWorkbench();
      if (action === "workbenchApi") return await runtime.workbenchApiRequest(payload || {});
      if (action === "discoverLocalTools") return await runtime.discoverLocalTools({ force: false, autoSync: false });
      if (action === "getAgentQuotas") return { ok: true, engines: [] };
      if (action === "getLogs") return { records: [], totalCount: 0, truncated: false, omittedCount: 0 };
      if (action === "listPendingQuestions") return { ok: true, questions: [] };
      if (action === "listBotTemplates") return { ok: true, templates: [] };
      if (action === "getPeersState") return { ok: true, peers: [] };
      if (action === "consumePendingProtocolUris") return [];
      return { ok: true };
    });

    win = new BrowserWindow({
      width: 1280,
      height: 900,
      show: false,
      backgroundColor: "#111110",
      webPreferences: {
        preload: path.join(repoRoot, "desktop", "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        webgl: true,
      },
    });

    const consoleErrors = [];
    win.webContents.on("console-message", (evOrDetails, legacyLevel, legacyMessage) => {
      const level =
        evOrDetails && typeof evOrDetails === "object" && "level" in evOrDetails
          ? evOrDetails.level
          : legacyLevel;
      const message =
        evOrDetails && typeof evOrDetails === "object" && "message" in evOrDetails
          ? evOrDetails.message
          : legacyMessage;
      if (level === "error" || (typeof level === "number" && level >= 3)) {
        consoleErrors.push(String(message || ""));
      }
    });

    const evalJs = code => win.webContents.executeJavaScript(code);
    const clickSelector = selector =>
      evalJs(
        "(() => { const el = document.querySelector(" +
          JSON.stringify(selector) +
          "); if (!el) return false; el.click(); return true; })()"
      );

    await win.loadURL("localmcp-app://app/");
    const hasSettingsNav = await waitUntil(
      () => evalJs("Boolean(document.querySelector('[data-nav-id=\\"system\\"]'))"),
      20000,
      200
    );
    if (!hasSettingsNav) throw new Error("settings nav button not found");
    await clickSelector("[data-nav-id=\\"system\\"]");

    const hasAccessDrill = await waitUntil(
      () => evalJs("Boolean(document.querySelector('[data-settings-drill=\\"access\\"]'))"),
      15000,
      200
    );
    if (!hasAccessDrill) throw new Error("access settings drill button not found");
    await clickSelector("[data-settings-drill=\\"access\\"]");

    const hasAccessTab = await waitUntil(
      () => evalJs("Boolean(document.querySelector('[data-settings-tab=\\"access\\"]'))"),
      15000,
      200
    );
    if (!hasAccessTab) throw new Error("access settings tab button not found");
    await clickSelector("[data-settings-tab=\\"access\\"]");

    const hasPanel = await waitUntil(
      () => evalJs("Boolean(document.querySelector('[data-settings-sec=\\"web-planner\\"]'))"),
      15000,
      200
    );
    if (!hasPanel) {
      probe.debugBodyText = await evalJs("document.body.innerText.slice(0, 2000)").catch(() => "");
      probe.debugSettingsTabs = await evalJs(
        "Array.from(document.querySelectorAll('[data-settings-tab]')).map(el => el.getAttribute('data-settings-tab')).join(',')"
      ).catch(() => "");
      probe.debugSettingsSecs = await evalJs(
        "Array.from(document.querySelectorAll('[data-settings-sec]')).map(el => el.getAttribute('data-settings-sec')).join(',')"
      ).catch(() => "");
      throw new Error("web planner settings panel not found");
    }

    const pairClicked = await evalJs(
      "(() => { const panel = document.querySelector('[data-settings-sec=\\"web-planner\\"]'); if (!panel) return false; const btn = panel.querySelector('[data-web-planner-pair-issue=\\"true\\"]'); if (!btn) return false; btn.click(); return true; })()"
    );
    if (!pairClicked) throw new Error("pair issue button not found in web planner panel");

    const pairCode = await waitUntil(
      () => evalJs("(document.querySelector('[data-web-planner-code=\\"true\\"]')?.textContent || '').trim()"),
      15000,
      200
    );
    if (!/^\\d{6}$/.test(String(pairCode || ""))) throw new Error("settings page did not show a 6-digit pairing code");
    probe.pairCode = String(pairCode);

    fs.writeFileSync(
      paths.handshakeFile,
      JSON.stringify({ port: probe.workbenchPort, code: String(pairCode) }),
      "utf8"
    );

    const browserReady = await waitUntil(() => fs.existsSync(paths.browserReadyFile), timeoutMs, 300);
    if (!browserReady) throw new Error("browser-ready signal not received");

    const filled = await evalJs(
      "(() => { const setValue = (el, value) => { if (!el) return false; const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, 'value').set; setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); return true; }; return setValue(document.querySelector('[data-web-planner-file-input=\\"true\\"]'), " +
        JSON.stringify(inputPath) +
        ") && setValue(document.querySelector('[data-web-planner-file-output=\\"true\\"]'), " +
        JSON.stringify(outputPath) +
        ") && setValue(document.querySelector('[data-web-planner-file-prompt=\\"true\\"]'), " +
        JSON.stringify(promptText) +
        "); })()"
    );
    if (!filled) throw new Error("could not fill the settings page file bridge inputs");

    const sendClicked = await clickSelector("[data-web-planner-file-send=\\"true\\"]");
    if (!sendClicked) throw new Error("file bridge send button not found");

    if (settingsRetry) {
      const failedText = await waitUntil(
        () =>
          evalJs(
            "(() => { const t = (document.querySelector('[data-web-planner-file-state=\\"true\\"]')?.textContent || '').trim(); return t.includes('\\u5931\\u8d25') ? t : ''; })()"
          ),
        timeoutMs,
        500
      );
      if (!failedText) throw new Error("settings page file state did not reach failed");
      probe.failedStateText = String(failedText);
      const retryReady = await waitUntil(
        () => evalJs("Boolean(document.querySelector('[data-web-planner-file-retry=\\"true\\"]'))"),
        15000,
        200
      );
      if (!retryReady) throw new Error("settings page retry button did not appear");
      const retryClicked = await clickSelector("[data-web-planner-file-retry=\\"true\\"]");
      if (!retryClicked) throw new Error("settings page retry button did not work");
    }

    let stateText = "";
    if (settingsStopAll) {
      const awaitingReady = await waitUntil(
        () => evalJs("Boolean(document.querySelector('[data-web-planner-file-stop=\\"true\\"]'))"),
        15000,
        200
      );
      if (!awaitingReady) throw new Error("settings page did not reach awaiting_reply before stop-all");
      const stopAllReady = await waitUntil(
        () => evalJs("Boolean(document.querySelector('[data-web-planner-file-stop-all=\\"true\\"]'))"),
        15000,
        200
      );
      if (!stopAllReady) throw new Error("settings page stop-all button did not appear");
      const stopAllClicked = await clickSelector("[data-web-planner-file-stop-all=\\"true\\"]");
      if (!stopAllClicked) throw new Error("settings page stop-all button did not work");
      stateText = await waitUntil(
        () =>
          evalJs(
            "(() => { const t = (document.querySelector('[data-web-planner-file-state=\\"true\\"]')?.textContent || '').trim(); return t.includes('\\u5df2\\u505c\\u6b62') ? t : ''; })()"
          ),
        timeoutMs,
        500
      );
      if (!stateText) throw new Error("settings page file state did not reach stopped");
      probe.stoppedStateText = String(stateText);
    } else if (settingsStop) {
      const stopReady = await waitUntil(
        () => evalJs("Boolean(document.querySelector('[data-web-planner-file-stop=\\"true\\"]'))"),
        15000,
        200
      );
      if (!stopReady) throw new Error("settings page stop button did not appear");
      const stopClicked = await clickSelector("[data-web-planner-file-stop=\\"true\\"]");
      if (!stopClicked) throw new Error("settings page stop button did not work");
      stateText = await waitUntil(
        () =>
          evalJs(
            "(() => { const t = (document.querySelector('[data-web-planner-file-state=\\"true\\"]')?.textContent || '').trim(); return t.includes('\\u5df2\\u505c\\u6b62') ? t : ''; })()"
          ),
        timeoutMs,
        500
      );
      if (!stateText) throw new Error("settings page file state did not reach stopped");
      probe.stoppedStateText = String(stateText);
      const retryAfterStop = await waitUntil(
        () => evalJs("Boolean(document.querySelector('[data-web-planner-file-retry=\\"true\\"]'))"),
        15000,
        200
      );
      if (!retryAfterStop) throw new Error("settings page retry button did not appear after stopping");
    } else {
      stateText = await waitUntil(
        () =>
          evalJs(
            "(() => { const t = (document.querySelector('[data-web-planner-file-state=\\"true\\"]')?.textContent || '').trim(); return t.includes('\\u5df2\\u5b8c\\u6210') ? t : ''; })()"
          ),
        timeoutMs,
        500
      );
      if (!stateText) throw new Error("settings page file state did not reach done");
    }
    probe.stateText = String(stateText);
    try {
      const listRes = await runtime.workbenchApiRequest({ method: "GET", pathname: "/api/web-planner/file-runs" });
      const runs = Array.isArray(listRes?.runs) ? listRes.runs : [];
      const latest = runs[runs.length - 1] || null;
      if (latest) {
        probe.finalRun = {
          runId: latest.runId,
          status: latest.status,
          attempt: latest.attempt,
          chunkCount: latest.chunkCount,
          replyChars: latest.replyChars,
          truncated: Boolean(latest.truncated),
        };
      }
    } catch {}
    probe.consoleErrors = consoleErrors;
    probe.ok = true;
    writeProbe(probe);

    try { if (protoHandle) protoHandle.close(); } catch {}
    try { win.destroy(); } catch {}
    try { await runtime.dispose(); } catch {}
    app.exit(0);
  } catch (error) {
    probe.fatal = String(error && error.stack ? error.stack : error);
    probe.consoleErrors = probe.consoleErrors || [];
    writeProbe(probe);
    try { if (protoHandle) protoHandle.close(); } catch {}
    try { if (win) win.destroy(); } catch {}
    try { if (runtime) await runtime.dispose(); } catch {}
    app.exit(1);
  }
});
`;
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
    console.error(`[web-planner-file-bridge-settings-e2e] ${name} ${JSON.stringify(details)}`);
  };

  const baseDir = mkdtempSync(path.join(os.tmpdir(), "localmcp-web-planner-file-bridge-settings-e2e-"));
  const runtimeDir = path.join(baseDir, "runtime");
  const profileDir = path.join(baseDir, "browser-profile");
  const electronUserData = path.join(baseDir, "electron-user-data");
  const homeDir = path.join(baseDir, "home");
  let electron = null;
  let browser = null;
  const sessions = [];
  let keepVisibleTimer = null;

  try {
    mkdirSync(runtimeDir, { recursive: true });
    mkdirSync(profileDir, { recursive: true });
    mkdirSync(electronUserData, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(path.join(electronUserData, ".mcp-artifacts"), { recursive: true });

    const inputPath = path.join(runtimeDir, "bridge-input.txt");
    const outputPath = path.join(runtimeDir, "bridge-answer.md");
    report.inputPath = inputPath;
    report.outputPath = outputPath;
    report.inputChars = writeFileBridgeInput(inputPath);
    step("input:written", { chars: report.inputChars });

    writeFileSync(
      path.join(electronUserData, ".mcp-artifacts", "desktop-settings.json"),
      JSON.stringify(
        {
          connectionMode: "local",
          autoScanDrives: false,
          allowedRoots: [runtimeDir],
          manualAllowedRoots: [runtimeDir],
          autoUpdate: false,
          updatePolicy: "disabled",
          language: "zh",
          permissions: { ALLOW_WRITES: true },
        },
        null,
        2
      ),
      "utf8"
    );

    const paths = {
      userDataDir: electronUserData,
      electronUserData,
      probeFile: path.join(baseDir, "settings-probe.json"),
      handshakeFile: path.join(baseDir, "settings-handshake.json"),
      browserReadyFile: path.join(baseDir, "browser-ready.flag"),
    };
    const harnessFile = path.join(baseDir, "settings-harness.cjs");
    writeFileSync(
      harnessFile,
      buildSettingsHarness({
        repoRoot: ROOT,
        paths,
        inputPath,
        outputPath,
        prompt: options.prompt,
        timeoutMs: options.timeoutMs,
        settingsRetry: options.settingsRetry,
        settingsStop: options.settingsStop,
        settingsStopAll: options.settingsStopAll,
      }),
      "utf8"
    );

    const electronExe = resolveElectronPath();
    const childEnv = {
      ...process.env,
      ...(options.settingsRetry ? { LOCALMCP_WEB_PLANNER_FILE_MAX_ATTEMPTS: "1" } : {}),
      HOME: homeDir,
      USERPROFILE: homeDir,
      APPDATA: electronUserData,
      LOCALAPPDATA: electronUserData,
      XDG_CONFIG_HOME: electronUserData,
      XDG_DATA_HOME: electronUserData,
    };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
    delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;
    electron = spawn(electronExe, [harnessFile], {
      cwd: ROOT,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let electronStderr = "";
    electron.stderr.on("data", chunk => {
      electronStderr = (electronStderr + String(chunk)).slice(-8000);
    });
    step("electron:spawned", { pid: electron.pid });

    const handshakeOrProbe = await waitForHandshakeOrProbe(paths, 150000);
    if (handshakeOrProbe?.probe) {
      report.probe = handshakeOrProbe.probe;
      ensure(false, `settings-page harness failed early: ${JSON.stringify(handshakeOrProbe.probe)}`);
    }
    const handshake = handshakeOrProbe?.handshake;
    ensure(handshake, `settings page did not produce a handshake: ${electronStderr.slice(-1200)}`);
    const port = Number(handshake.port) || 0;
    ensure(port > 0 && /^\d{6}$/.test(String(handshake.code || "")), `invalid handshake: ${JSON.stringify(handshake)}`);
    const origin = `http://127.0.0.1:${port}`;
    report.workbenchPort = port;
    step("settings:paired-code", { port });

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
        document.getElementById("code").value = ${JSON.stringify(String(handshake.code))};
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

    const fileUiReady = await waitForCondition(
      async () =>
        cdpEval(
          google,
          "Array.from(document.querySelectorAll('button,[role=button]')).some(el => { const style = getComputedStyle(el); const visible = (el.offsetWidth > 0 || el.offsetHeight > 0) && style.visibility !== 'hidden'; return visible && String(el.getAttribute('aria-label') || '').includes('添加文件'); })"
        ),
      30000
    );
    ensure(fileUiReady, "Google AI 模式 file upload control did not appear");

    if (options.settingsRetry) {
      const contentReady = await waitForCondition(
        async () => cdpEval(google, "document.documentElement.getAttribute('data-lmcp-content') === '1'"),
        30000
      );
      ensure(contentReady, "extension content script did not mark the Google AI 模式 page");
      const injected = await cdpEval(
        popup,
        'chrome.runtime.sendMessage({ type: "web-planner:inject-file-failure", count: 1 }).then(r => Boolean(r && r.ok))'
      );
      ensure(injected === true, "could not inject the file failure");
      step("extension:inject-failure", { count: 1 });
    }

    writeFileSync(paths.browserReadyFile, JSON.stringify({ ready: true }), "utf8");
    step("settings:send-clicked", {});

    const probe = await waitForFileJson(paths.probeFile, options.timeoutMs);
    ensure(probe, `settings-page harness produced no probe: ${electronStderr.slice(-1200)}`);
    report.probe = probe;
    ensure(probe.ok === true, `settings-page harness failed: ${probe.fatal || JSON.stringify(probe)}`);
    if (probe.finalRun) {
      report.attempt = Number(probe.finalRun.attempt) || 0;
      report.finalStatus = probe.finalRun.status || "";
      report.replyChars = Number(probe.finalRun.replyChars) || 0;
      report.chunkCount = Number(probe.finalRun.chunkCount) || 0;
    }
    if (options.settingsRetry) {
      ensure(report.attempt >= 2, `expected a retried run, got attempt ${report.attempt}`);
    }
    step("settings:done", { stateText: probe.stateText || "" });

    if (options.settingsStop || options.settingsStopAll) {
      ensure(report.finalStatus === "stopped", `expected a stopped run, got ${report.finalStatus}`);
      ensure(!existsSync(outputPath), "stopped run should not write the output file");
      report.stopped = true;
      report.settingsStop = Boolean(options.settingsStop);
      report.settingsStopAll = Boolean(options.settingsStopAll);
      step("file-run:stopped", { attempt: report.attempt });
      report.ok = true;
    } else {
    const outputText = readFileSync(outputPath, "utf8");
    report.outputChars = outputText.length;
    report.outputPreview = outputText.slice(0, 200);
    ensure(outputText.includes(NEEDLE_SECRET), "output file does not contain the expected answer");
    step("output:verified", { chars: outputText.length });

    const list = await fetch(`${origin}/api/web-planner/file-runs`, { signal: AbortSignal.timeout(5000) })
      .then(r => r.json())
      .catch(() => null);
    const runs = Array.isArray(list?.runs) ? list.runs : [];
    const latest = runs[runs.length - 1] || null;
    if (latest) {
      report.runId = latest.runId || "";
      report.chunkCount = Number(latest.chunkCount) || 0;
      report.replyChars = Number(latest.replyChars) || 0;
      report.attempt = Number(latest.attempt) || 0;
      report.finalStatus = latest.status || "";
      ensure(latest.status === "done", `unexpected file run status: ${latest.status}`);
      if (options.settingsRetry) {
        ensure(report.attempt >= 2, `expected a retried run, got attempt ${report.attempt}`);
      }
      step("file-run:verified", { runId: latest.runId, chunkCount: latest.chunkCount, replyChars: latest.replyChars });
    }

    report.settingsRetry = Boolean(options.settingsRetry);
    report.ok = true;
    }
  } catch (error) {
    report.error = String(error?.stack || error);
    console.error(`[web-planner-file-bridge-settings-e2e] FAILED: ${report.error}`);
  } finally {
    if (keepVisibleTimer) clearInterval(keepVisibleTimer);
    for (const session of sessions) session.close();
    if (browser) {
      try {
        execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } catch {}
      await delay(500);
    }
    if (electron && electron.exitCode === null) {
      try {
        execFileSync("taskkill", ["/PID", String(electron.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } catch {}
      await delay(300);
    }
    try {
      if (!options.keepProfile) rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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
      durationMs: report.durationMs,
      workbenchPort: report.workbenchPort || 0,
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
