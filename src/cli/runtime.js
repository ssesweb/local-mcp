import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import net from "node:net";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import dotenv from "dotenv";
import { TUNNEL_PROVIDERS, startTunnel } from "./tunnel.js";
import { isQuickTunnelMode } from "../core/config.js";
import { renderQrTerminal } from "../ui/qr.js";

export const home = path.join(os.homedir(), ".local-mcp");
export const entry = fileURLToPath(new URL("../../bin/cli.js", import.meta.url));
const file = name => path.join(home, name);
function read(name) {
  try { return JSON.parse(fs.readFileSync(file(name), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}
function save(name, data) {
  const temp = file(randomUUID() + ".tmp");
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  try { fs.renameSync(temp, file(name)); }
  finally { fs.rmSync(temp, { force: true }); }
}
export function configFor(opts, t) {
  const prior = opts.resume ? read("cli.json") : {};
  if (!prior) throw Error(t("No saved configuration", "尚无已保存的配置", "保存済みの設定がありません"));
  return { mode: "read", root: process.cwd(), daemon: true, port: 8787, tunnel: "local", ...prior, ...opts.overrides };
}
async function state() {
  const record = read("cli.pid.json");
  if (!record) return;
  const url = "http://127.0.0.1:" + record.port;
  try {
    const res = await fetch(url + "/__local_admin/state", { headers: { "x-secret-key": record.key },
      redirect: "error", signal: AbortSignal.timeout(1500) });
    const data = res.ok ? await res.json() : null;
    if (data && data.pid === record.pid) {
      return {
        pid: record.pid,
        port: record.port,
        key: record.key,
        deviceId: data.deviceId || "",
        provider: record.provider || "local",
        url: record.url || (url + "/mcp"),
      };
    }
  } catch {}
}
export async function running() {
  return state();
}
export async function manage(command, t) {
  const instance = await state();
  if (!instance) {
    if (command === "url" || command === "ui") throw Error(t("No running instance", "没有运行中的实例", "稼働中のインスタンスがありません"));
    console.log(t("Stopped", "已停止", "停止済み"));
    return;
  }
  if (command === "stop") {
    process.kill(instance.pid);
    for (let i = 0; i < 120 && await state(); i++) await delay(100);
    if (await state()) {
      try { process.kill(instance.pid, "SIGKILL"); } catch {}
      for (let i = 0; i < 30 && await state(); i++) await delay(100);
    }
    if (await state()) throw Error(t("Stop timed out", "停止超时", "停止がタイムアウトしました"));
    console.log(t("Stopped", "已停止", "停止しました"));
  } else if (command === "ui") {
    const origin = new URL(instance.url).origin;
    const isLocal = instance.provider === "local" || !instance.url.includes("secret-key=");
    const chatBase = instance.deviceId
      ? `${origin}/remote/chat/${encodeURIComponent(instance.deviceId)}`
      : `${origin}/remote/chat`;
    const uiUrl = isLocal ? chatBase : `${chatBase}#k=${encodeURIComponent(instance.key)}`;
    console.log(uiUrl + "\n\n" + renderQrTerminal(uiUrl));
  } else console.log(command === "url" ? instance.url : t("Running", "运行中", "稼働中") + " PID " + instance.pid + " " + instance.url);
}
export async function start(config, lang, t) {
  if (!["read", "write", "full"].includes(config.mode) || !TUNNEL_PROVIDERS.includes(config.tunnel) ||
      !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
      !path.isAbsolute(config.root) || config.root.includes(path.delimiter) || !fs.statSync(config.root).isDirectory())
    throw Error(t("Invalid configuration", "配置无效", "設定が無効です"));
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (await state()) throw Error(t("Already running", "已有实例运行中", "すでにインスタンスが稼働中です"));
  if (config.daemon && !process.send) {
    const child = spawn(process.execPath, [entry, "--lang", lang], { cwd: process.cwd(), detached: true, windowsHide: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const waitMs = config.tunnel === "local" ? 30000 : config.tunnel === "tailscale_funnel" ? 180000 : 60000;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(Error(t("Startup timed out", "启动超时", "起動がタイムアウトしました"))); }, waitMs);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(Error(t("Startup failed, see ", "启动失败，查看 ", "起動に失敗しました。ログを確認してください: ") + file("cli.log"))); });
      child.on("message", msg => {
        if (msg?.info) {
          console.error(msg.info);
          return;
        }
        clearTimeout(timer);
        console.log(msg.url);
        child.disconnect();
        child.unref();
        resolve();
      });
      child.send(config);
    });
    return;
  }
  const socket = process.platform === "win32"
    ? "\\\\.\\pipe\\localmcp-start-" + createHash("sha256").update(home).digest("hex")
    : file("cli-start.sock");
  const lock = net.createServer(connection => connection.end());
  await new Promise((resolve, reject) => {
    lock.once("error", reject);
    lock.listen(socket, resolve);
  });
  try {
    if (await state()) throw Error(t("Already running", "已有实例运行中", "すでにインスタンスが稼働中です"));
    await runServer(config);
  } finally { lock.close(); }
}

async function runServer(config) {
  const isLocal = config.tunnel === "local";
  const key = config.secretKey || randomUUID();
  const full = config.mode === "full" ? "1" : "0";
  Object.assign(process.env, { PORT: String(config.port), CONNECTION_MODE: isLocal ? "local" : "tunnel", MCP_PATH: "/mcp",
    PUBLIC_MCP_URL: "", DOTENV_CONFIG_PATH: file("unused-" + key), SECRET_KEY: key, LOCAL_CONTROL_ROOTS: config.root,
    ALLOW_WRITES: config.mode === "read" ? "0" : "1", ALLOW_SHELL: full, ALLOW_UNSAFE_SHELL: full,
    ALLOW_AGENTS: full, ALLOW_APPLESCRIPT: "0", ALLOW_GUI: "0", ALLOW_SCREENSHOT: "0", ALLOW_OPEN: "0" });
  process.env.LOCALMCP_RUNTIME_DIR = home;
  process.chdir(config.root);
  const { httpServer, config: serverConfig } = await import("../server.js");
  if (!httpServer.listening) await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.once("listening", resolve);
  });
  let tunnelHandle = null;
  let url = "http://127.0.0.1:" + config.port + "/mcp";
  let activeProvider = "local";
  try {
    if (!isLocal) {
      let cliDotEnv = {};
      try {
        const envPath = file(".env");
        if (fs.existsSync(envPath)) {
          cliDotEnv = dotenv.parse(fs.readFileSync(envPath, "utf8"));
        }
      } catch {}
      const tunnelConfig = {
        ...config,
        deviceId: serverConfig.state.deviceId || "",
        tsAuthKey: config.tsAuthKey || process.env.TS_AUTHKEY || cliDotEnv.TS_AUTHKEY || "",
        tsHostname:
          config.tsHostname ||
          process.env.LOCAL_MCP_TSFUNNEL_HOSTNAME ||
          cliDotEnv.LOCAL_MCP_TSFUNNEL_HOSTNAME ||
          "",
        tsStateReady: fs.existsSync(path.join(home, "tsfunnel-state", "tailscaled.state")),
        onStatus: (msg) => {
          if (process.send) process.send({ info: msg });
          else console.error(msg);
        },
      };
      tunnelHandle = await startTunnel(tunnelConfig, config.port, home);
      activeProvider = tunnelHandle.provider;
      url = `${tunnelHandle.origin}/mcp?secret-key=${encodeURIComponent(key)}`;
      serverConfig.state.publicMcpUrl = url;
      serverConfig.state.quickTunnel = isQuickTunnelMode(activeProvider);
      const cleanup = () => { try { tunnelHandle?.stop(); } catch {} };
      process.once("SIGTERM", () => { cleanup(); process.exit(0); });
      process.once("SIGINT", () => { cleanup(); process.exit(0); });
      process.once("exit", cleanup);
    }
    const savedCfg = isLocal ? config : { ...config, secretKey: key };
    save("cli.json", savedCfg);
    save("cli.pid.json", { pid: process.pid, port: config.port, key, url, provider: activeProvider });
  } catch (error) {
    try { tunnelHandle?.stop(); } catch {}
    httpServer.close();
    throw error;
  }
  if (process.send) process.send({ url, provider: activeProvider });
  else console.log(url);
}
