import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { childEnvironment, isSensitiveReadOnlyPath, platformLabel } from "../core/config.js";
import { buildCloudBootstrapHint, buildDefaultHints, discoverLocalSkills, loadGuideState, readBuiltinBootstrapSkill } from "../core/context-discovery.js";
import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta, truncateText } from "../core/protocol.js";
import { buildRemoteWorkbenchLinks } from "../core/remote-links.js";
import { resolveElectronNodeExecPath, shouldInjectElectronRunAsNode } from "../agents/process-utils.js";
import { captureLinuxScreenshot, resolveLinuxDisplayEnv } from "./linux-desktop.js";
import {
  captureMacWindowScreenshot,
  captureWin32WindowScreenshot,
  openWin32TargetBackground,
  readPngDimensions,
} from "./window-capture.js";
import {
  buildMcpRuntimeInfo,
  consumeJustUpdatedForMcp,
  getUnifiedUpdateStatus,
  invokeSelfUpdate,
} from "../core/updater-client.js";

import {
  normalizeDefaultShell,
  resetShellDetectionCache,
  resolveActiveShellInfo,
  resolveCmdBinary,
  resolveGitBashBinary,
  resolvePosixShellBinary,
  resolvePowerShellBinary,
} from "../core/shell-resolve.js";

const execFileAsync = promisify(execFile);

export {
  resetShellDetectionCache,
  resolveActiveShellInfo,
  resolveCmdBinary,
  resolveGitBashBinary,
  resolvePowerShellBinary,
};

async function reapWindowsDescendantsAsync(rootPid, spawnTimeMs = Date.now()) {
  const pid = Number(rootPid);
  if (!Number.isInteger(pid) || pid <= 0) return;
  const elapsedMs = Math.max(0, Date.now() - Number(spawnTimeMs || Date.now()));
  const maxAgeMs = Math.min(300_000, elapsedMs + 4000);
  const psScript = [
    "$ErrorActionPreference='SilentlyContinue';",
    "$root=[int]$env:__LMCP_KILL_PID;",
    "$selfPid=[int]$env:__LMCP_SELF_PID;",
    "$maxAgeMs=[double]$env:__LMCP_KILL_AGE_MS;",
    "$cutoff=[DateTime]::UtcNow.AddMilliseconds(-$maxAgeMs);",
    "$searcher=[wmisearcher]'SELECT ProcessId,ParentProcessId,CreationDate FROM Win32_Process';",
    "$all=@($searcher.Get());",
    "$q=New-Object System.Collections.Generic.Queue[int];",
    "$seen=New-Object System.Collections.Generic.HashSet[int];",
    "$null=$seen.Add($root);",
    "$q.Enqueue($root);",
    "$victims=@();",
    "while($q.Count -gt 0){",
    "  $cur=$q.Dequeue();",
    "  foreach($p in $all){",
    "    if([int]$p.ParentProcessId -eq $cur){",
    "      $cid=[int]$p.ProcessId;",
    "      if($cid -le 4 -or $cid -eq $PID -or $cid -eq $selfPid){ continue }",
    "      $rawDate=$p.CreationDate;",
    "      if($rawDate){ try { if([System.Management.ManagementDateTimeConverter]::ToDateTime($rawDate).ToUniversalTime() -lt $cutoff){ continue } } catch {} }",
    "      if($seen.Add($cid)){ $q.Enqueue($cid); $victims+=$cid; }",
    "    }",
    "  }",
    "}",
    "for($i=$victims.Count-1; $i -ge 0; $i--){ Stop-Process -Id $victims[$i] -Force -ErrorAction SilentlyContinue }",
  ].join(" ");
  try {
    await execFileAsync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
      {
        windowsHide: true,
        timeout: 4500,
        env: {
          ...childEnvironment(),
          __LMCP_KILL_PID: String(pid),
          __LMCP_SELF_PID: String(process.pid),
          __LMCP_KILL_AGE_MS: String(maxAgeMs),
        },
      }
    );
  } catch {}
}

export function parseLinuxProcStatState(statText) {
  if (!statText) return "";
  const s = String(statText);
  const closeIdx = s.lastIndexOf(")");
  if (closeIdx < 0) return "";
  const rest = s.slice(closeIdx + 1).trimStart();
  return rest ? rest[0] : "";
}

export function isPosixProcessAlive(
  pid,
  { platform = process.platform, killFn = process.kill, readFileSyncFn = readFileSync } = {}
) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
  } catch (err) {
    if (err && err.code === "EPERM") return true;
    return false;
  }
  if (platform === "linux") {
    try {
      const state = parseLinuxProcStatState(readFileSyncFn(`/proc/${pid}/stat`, "utf8"));
      if (state === "Z" || state === "X" || state === "x") return false;
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ESRCH")) return false;
    }
  }
  return true;
}

export function parsePosixPsTaggedPids(psOutput, execTag, { selfPid = process.pid } = {}) {
  if (!psOutput || !execTag) return [];
  const marker = `__LMCP_EXEC_TAG=${execTag}`;
  const pids = [];
  for (const line of String(psOutput).split(/\r?\n/)) {
    if (!line.includes(marker)) continue;
    const m = line.trim().match(/^(\d+)\s+/);
    const cid = m ? Number(m[1]) : 0;
    if (Number.isInteger(cid) && cid > 1 && cid !== selfPid) {
      pids.push(cid);
    }
  }
  return pids;
}

async function reapPosixTaggedDescendantsAsync(execTag, platform = process.platform) {
  if (!execTag) return [];
  const candidates = new Set();
  if (platform === "linux") {
    try {
      const marker = Buffer.from(`__LMCP_EXEC_TAG=${execTag}`, "utf8");
      const entries = await readdir("/proc", { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
        const cid = Number(entry.name);
        if (!Number.isInteger(cid) || cid <= 1 || cid === process.pid) continue;
        try {
          const buf = await readFile(`/proc/${cid}/environ`);
          if (buf.includes(marker)) candidates.add(cid);
        } catch {}
      }
    } catch {}
  } else if (platform === "darwin") {
    try {
      const safeEnv = { ...process.env };
      delete safeEnv.__LMCP_EXEC_TAG;
      const { stdout } = await execFileAsync("/bin/ps", ["eww", "-axo", "pid=,command="], {
        timeout: 3000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        env: safeEnv,
      });
      for (const cid of parsePosixPsTaggedPids(stdout, execTag)) {
        candidates.add(cid);
      }
    } catch {}
  }
  const killed = [];
  for (const cid of candidates) {
    try {
      process.kill(cid, "SIGKILL");
      killed.push(cid);
    } catch {}
  }
  if (killed.length > 0) {
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      if (!killed.some((cid) => isPosixProcessAlive(cid, { platform }))) break;
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  return killed;
}

async function killSpawnedTree(child, platform, { spawnTimeMs = Date.now(), childExited = false, execTag = "" } = {}) {
  const pid = child?.pid;
  if (!pid) return;
  if (platform === "win32") {
    if (!childExited) {
      try {
        spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
          timeout: 4000,
        });
      } catch {
        try { child.kill("SIGKILL"); } catch {}
      }
    }
    await reapWindowsDescendantsAsync(pid, spawnTimeMs);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    if (!childExited) {
      try { child.kill("SIGKILL"); } catch {}
    }
  }
  if (execTag) {
    await reapPosixTaggedDescendantsAsync(execTag, platform);
  }
}

function detachChildPipes(child, { destroy = false } = {}) {
  for (const stream of [child?.stdout, child?.stderr]) {
    if (!stream) continue;
    try { stream.removeAllListeners("data"); } catch {}
    if (destroy) {
      try { stream.destroy(); } catch {}
    } else {
      try { stream.resume?.(); } catch {}
      try { stream.unref?.(); } catch {}
    }
  }
  if (!destroy) {
    try { child?.unref?.(); } catch {}
  }
}

export function spawnCollected(
  bin,
  args,
  {
    cwd,
    env,
    timeoutMs,
    maxOutputChars,
    platform = process.platform,
    windowsVerbatimArguments = false,
    keepBackground = false,
    drainTimeoutMs = 150,
  }
) {
  return new Promise((resolve, reject) => {
    const maxBytes = Math.max(maxOutputChars * 4, 1024 * 1024);
    const detached = platform !== "win32";
    const spawnTimeMs = Date.now();
    const effectiveDrainMs = Math.max(20, Math.min(2000, Number(drainTimeoutMs) || 150));
    const execTag = !keepBackground && platform !== "win32" ? `lmcp_${randomUUID().replace(/-/g, "")}` : "";
    const baseEnv = env || process.env;
    const spawnEnv = execTag ? { ...baseEnv, __LMCP_EXEC_TAG: execTag } : baseEnv;
    const child = spawn(bin, args, {
      cwd,
      env: spawnEnv,
      detached,
      windowsHide: true,
      ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let totalOutBytes = 0;
    let totalErrBytes = 0;
    let timedOut = false;
    let settled = false;
    let pipesClosed = false;
    let exitCodeValue = null;
    let drainTimer = null;
    let forceKillTimer = null;

    const finalizeAndResolve = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      const stdoutRaw = Buffer.concat(outChunks).toString("utf8");
      const stderrRaw = Buffer.concat(errChunks).toString("utf8");
      const outTrunc = truncateText(stdoutRaw, maxOutputChars);
      if (totalOutBytes > outLen) {
        outTrunc.truncated = true;
        outTrunc.bytesDropped = totalOutBytes - outLen;
      }
      const errTrunc = truncateText(
        timedOut && !stderrRaw ? `Command timed out after ${timeoutMs}ms.` : stderrRaw,
        maxOutputChars
      );
      if (totalErrBytes > errLen) {
        errTrunc.truncated = true;
        errTrunc.bytesDropped = totalErrBytes - errLen;
      }
      resolve({
        exitCode: timedOut ? 124 : typeof code === "number" ? code : 1,
        timedOut,
        ...(totalOutBytes > outLen || totalErrBytes > errLen ? { bufferTruncated: true } : {}),
        stdout: outTrunc,
        stderr: errTrunc,
      });
    };

    child.stdout?.on("data", (chunk) => {
      totalOutBytes += chunk.length;
      if (outLen < maxBytes) {
        const take = Math.min(chunk.length, maxBytes - outLen);
        outChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
        outLen += take;
      }
    });
    child.stderr?.on("data", (chunk) => {
      totalErrBytes += chunk.length;
      if (errLen < maxBytes) {
        const take = Math.min(chunk.length, maxBytes - errLen);
        errChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
        errLen += take;
      }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      void killSpawnedTree(child, platform, { spawnTimeMs, childExited: exitCodeValue !== null, execTag }).then(() => {
        if (!settled) {
          detachChildPipes(child, { destroy: true });
          finalizeAndResolve(124);
        }
      });
      forceKillTimer = setTimeout(() => {
        if (!settled) {
          detachChildPipes(child, { destroy: true });
          finalizeAndResolve(124);
        }
      }, 1000);
      forceKillTimer.unref?.();
    }, timeoutMs);

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      reject(err);
    });

    child.once("exit", (code) => {
      exitCodeValue = timedOut ? 124 : typeof code === "number" ? code : 1;
      if (pipesClosed || settled || timedOut) return;
      drainTimer = setTimeout(() => {
        drainTimer = null;
        if (pipesClosed || settled) return;
        clearTimeout(timer);
        if (keepBackground) {
          detachChildPipes(child, { destroy: false });
          finalizeAndResolve(exitCodeValue);
        } else {
          void killSpawnedTree(child, platform, { spawnTimeMs, childExited: true, execTag }).then(() => {
            detachChildPipes(child, { destroy: true });
            finalizeAndResolve(exitCodeValue);
          });
        }
      }, effectiveDrainMs);
      drainTimer.unref?.();
    });

    child.once("close", async (code) => {
      pipesClosed = true;
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      if (settled) return;
      clearTimeout(timer);
      const resolvedCode = exitCodeValue !== null ? exitCodeValue : code;
      if (!keepBackground && !timedOut) {
        await killSpawnedTree(child, platform, { spawnTimeMs, childExited: true, execTag });
      }
      finalizeAndResolve(resolvedCode);
    });
  });
}

function quoteWindowsCmdArg(arg, { isExecutable = false } = {}) {
  const s = String(arg ?? "");
  if (/[\r\n\0]/.test(s)) {
    throw new Error("Command arguments for Windows batch execution must not contain newlines or NUL bytes.");
  }
  if (s.includes('"')) {
    throw new Error(
      'Command arguments for Windows batch execution must not contain double quotes (") to prevent cmd.exe argument injection.'
    );
  }
  if (/[%!]/.test(s)) {
    throw new Error(
      "Command arguments for Windows batch execution must not contain percent or delayed-expansion characters (% or !)."
    );
  }
  if (isExecutable && /[&|<>^]/.test(s)) {
    throw new Error("Executable path for Windows batch execution contains unsafe cmd.exe metacharacters.");
  }
  if (s === "") return '""';
  if (!/[\s&|<>^();,=]/.test(s)) return s;
  return `"${s.replace(/(\\+)$/, "$1$1")}"`;
}

export function buildWindowsCmdCommandLine(executable, cmdArgs = []) {
  const parts = [
    quoteWindowsCmdArg(executable, { isExecutable: true }),
    ...cmdArgs.map((arg) => quoteWindowsCmdArg(arg)),
  ];
  return `"${parts.join(" ")}"`;
}

function isSameExecutablePath(candidate, execPath = process.execPath) {
  const raw = String(candidate || "").trim();
  const target = String(execPath || "").trim();
  if (!raw || !target) return false;
  try {
    return path.resolve(raw).toLowerCase() === path.resolve(target).toLowerCase();
  } catch {
    return raw.toLowerCase() === target.toLowerCase();
  }
}

export function resolveRunCommandInvocation(
  executable,
  cmdArgs = [],
  {
    platform = process.platform,
    baseEnv = childEnvironment(),
    execPath = process.execPath,
    versions = process.versions,
    cmdBinary = "",
    existsSyncFn = existsSync,
  } = {}
) {
  const env = { ...baseEnv };
  let targetExe = String(executable || "");
  if (isSameExecutablePath(targetExe, execPath) && shouldInjectElectronRunAsNode(execPath, versions)) {
    env.ELECTRON_RUN_AS_NODE = "1";
    if (platform === "darwin") {
      targetExe = resolveElectronNodeExecPath(targetExe, { platform, existsSyncFn });
    }
  }
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(targetExe)) {
    const cmdBin = cmdBinary || resolveCmdBinary({ env }).bin;
    return {
      bin: cmdBin,
      args: ["/d", "/s", "/c", buildWindowsCmdCommandLine(targetExe, cmdArgs)],
      env,
      windowsVerbatimArguments: true,
    };
  }
  return {
    bin: targetExe,
    args: [...cmdArgs],
    env,
    windowsVerbatimArguments: false,
  };
}

function resolveWindowsBatchFallback(executable, env) {
  const raw = String(executable || "").trim();
  if (!raw || path.extname(raw)) return "";
  try {
    const res = spawnSync("where.exe", [raw], {
      timeout: 2000,
      windowsHide: true,
      encoding: "utf8",
      env,
    });
    if (res && res.status === 0 && res.stdout) {
      const lines = String(res.stdout).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const batchMatch = lines.find((line) => /\.(?:cmd|bat)$/i.test(line));
      if (batchMatch) return batchMatch;
    }
  } catch {}
  return "";
}

export const VALID_RUN_SHELLS = Object.freeze([
  "auto",
  "pwsh",
  "powershell",
  "cmd",
  "gitbash",
  "bash",
  "zsh",
  "applescript",
]);

const MAX_SHELL_ENV_VARS = 64;
const MAX_SHELL_ENV_VALUE_BYTES = 16 * 1024;
const MAX_SHELL_ENV_TOTAL_BYTES = 64 * 1024;
const SHELL_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const RESERVED_SHELL_ENV_KEYS = new Set([
  "LOCAL_MCP_WORKDIR",
  "ELECTRON_RUN_AS_NODE",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "BASH_ENV",
  "ENV",
]);

export function normalizeRunShell(rawValue) {
  const clean = String(rawValue ?? "auto").trim().toLowerCase();
  if (!clean) return "auto";
  if (!VALID_RUN_SHELLS.includes(clean)) {
    throw new Error(`Unsupported shell "${rawValue}". Expected one of: ${VALID_RUN_SHELLS.join(", ")}.`);
  }
  return clean;
}

export function isReservedShellEnvKey(key) {
  const upper = String(key || "").toUpperCase();
  return upper.startsWith("__LOCAL_MCP_") || upper.startsWith("__LMCP_") || RESERVED_SHELL_ENV_KEYS.has(upper);
}

export function validateAndNormalizeShellEnv(rawEnv, { platform = process.platform } = {}) {
  if (rawEnv === undefined) return {};
  if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) {
    throw new Error("env must be a plain object mapping variable names to string values.");
  }
  const entries = Object.entries(rawEnv);
  if (entries.length > MAX_SHELL_ENV_VARS) {
    throw new Error(`env exceeds maximum allowed variable count (${MAX_SHELL_ENV_VARS}).`);
  }
  const normalized = {};
  const seenLower = new Set();
  let totalBytes = 0;
  for (const [key, value] of entries) {
    if (!SHELL_ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid env variable name "${key}". Use ASCII letters, digits, and underscores starting with a letter or underscore (max 128 chars).`);
    }
    if (isReservedShellEnvKey(key)) {
      throw new Error(`env variable "${key}" is reserved and cannot be overridden.`);
    }
    if (platform === "win32") {
      const lower = key.toLowerCase();
      if (seenLower.has(lower)) {
        throw new Error(`Duplicate env variable name (case-insensitive on Windows): "${key}".`);
      }
      seenLower.add(lower);
    }
    if (typeof value !== "string") {
      throw new Error(`env variable "${key}" must have a string value.`);
    }
    if (value.includes("\0")) {
      throw new Error(`env variable "${key}" must not contain NUL bytes.`);
    }
    const keyBytes = Buffer.byteLength(key, "utf8");
    const valBytes = Buffer.byteLength(value, "utf8");
    if (valBytes > MAX_SHELL_ENV_VALUE_BYTES) {
      throw new Error(`env variable "${key}" value exceeds ${MAX_SHELL_ENV_VALUE_BYTES} bytes.`);
    }
    totalBytes += keyBytes + valBytes;
    if (totalBytes > MAX_SHELL_ENV_TOTAL_BYTES) {
      throw new Error(`Total env payload exceeds ${MAX_SHELL_ENV_TOTAL_BYTES} bytes.`);
    }
    normalized[key] = value;
  }
  return normalized;
}

export function isPowerShellExecutionPolicyBlocked(stderrText) {
  const text = String(stderrText || "");
  if (!text) return false;
  return (
    /PSSecurityException|running scripts is disabled|ExecutionPolicy/i.test(text) &&
    /UnauthorizedAccess|cannot be loaded|disabled on this system|not digitally signed/i.test(text)
  );
}

export async function runPowerShell(
  script,
  {
    config,
    cwd,
    timeoutMs,
    env = {},
    sta = false,
    edition = "auto",
    startProcessWindowStyle = "Hidden",
    keepBackground = false,
    strict = true,
  } = {}
) {
  if (config.state.platform !== "win32") {
    throw new Error("PowerShell automation is only supported on Windows. Use run_shell on macOS/Linux.");
  }
  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);
  const workDir = cwd || config.state.allowedRoots[0] || config.state.cwd;
  const prefer = edition === "powershell" ? "powershell" : edition === "pwsh" ? "pwsh" : "auto";
  const psInfo = resolvePowerShellBinary({ prefer });
  if (!psInfo.available || !psInfo.bin) {
    throw new Error(
      prefer === "pwsh"
        ? "PowerShell 7 (pwsh.exe) is not available on this machine."
        : "PowerShell binary is not available on this machine."
    );
  }

  // Write both the user script and bootstrap wrapper to temporary UTF-8 BOM .ps1 files so both
  // pwsh 7 and powershell 5.1 parse Unicode/Chinese losslessly via -File without -Command quoting
  // or unconditional -ExecutionPolicy Bypass.
  const runId = randomUUID();
  const tempScriptPath = path.join(os.tmpdir(), `local-mcp-ps-${runId}.ps1`);
  const tempBootstrapPath = path.join(os.tmpdir(), `local-mcp-ps-boot-${runId}.ps1`);
  const mergedEnv = {
    ...childEnvironment(),
    PYTHONIOENCODING: "utf-8",
    ...env,
    __LOCAL_MCP_PS1: tempScriptPath,
  };

  const bomScript = `\uFEFF${String(script ?? "")}\r\n`;
  const bootLines = [
    "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); try { [Console]::InputEncoding = $OutputEncoding; [Console]::OutputEncoding = $OutputEncoding } catch {}",
    "$PSDefaultParameterValues['*:Encoding'] = 'utf8'",
    "if (Test-Path Variable:PSNativeCommandArgumentPassing) { $PSNativeCommandArgumentPassing = 'Windows' }",
  ];
  if (/^[A-Za-z]+$/.test(String(startProcessWindowStyle || ""))) {
    bootLines.push(`$PSDefaultParameterValues['Start-Process:WindowStyle'] = '${startProcessWindowStyle}'`);
  }
  if (strict !== false) {
    bootLines.push("Set-StrictMode -Version Latest");
    bootLines.push("$ErrorActionPreference = 'Stop'");
  }
  bootLines.push("$global:LASTEXITCODE = 0");
  bootLines.push("& $env:__LOCAL_MCP_PS1");
  bootLines.push("if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }");
  const bomBootstrap = `\uFEFF${bootLines.join("\r\n")}\r\n`;

  await writeFile(tempScriptPath, bomScript, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await writeFile(tempBootstrapPath, bomBootstrap, { encoding: "utf8", mode: 0o600, flag: "wx" });

  const baseArgs = [
    ...(sta ? ["-STA"] : []),
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-WindowStyle",
    "Hidden",
  ];
  const fileArgs = [...baseArgs, "-File", tempBootstrapPath];
  const spawnOptions = {
    cwd: workDir,
    env: mergedEnv,
    timeoutMs: effectiveTimeout,
    maxOutputChars: config.state.maxCommandOutputChars,
    platform: "win32",
    keepBackground: Boolean(keepBackground),
  };

  try {
    let res = await spawnCollected(psInfo.bin, fileArgs, spawnOptions);
    // Retry once with -ExecutionPolicy Bypass only when host policy actually blocks the local temp .ps1 file.
    if (res.exitCode !== 0 && isPowerShellExecutionPolicyBlocked(res.stderr?.text)) {
      res = await spawnCollected(psInfo.bin, [...baseArgs, "-ExecutionPolicy", "Bypass", "-File", tempBootstrapPath], spawnOptions);
    }
    return {
      shell: psInfo.edition,
      cwd: workDir,
      ...res,
    };
  } finally {
    await Promise.all([
      rm(tempScriptPath, { force: true }).catch(() => {}),
      rm(tempBootstrapPath, { force: true }).catch(() => {}),
    ]);
  }
}

export async function runCmdShell(script, { config, cwd, timeoutMs, env = {}, keepBackground = false } = {}) {
  if (config.state.platform !== "win32") {
    throw new Error("CMD shell is only supported on Windows.");
  }
  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);
  const workDir = cwd || config.state.allowedRoots[0] || config.state.cwd;
  const cmdInfo = resolveCmdBinary();
  const mergedEnv = {
    ...childEnvironment(),
    PYTHONIOENCODING: "utf-8",
    ...env,
  };

  const tempScriptPath = path.join(os.tmpdir(), `local-mcp-cmd-${randomUUID()}.cmd`);
  const body = String(script ?? "").replace(/\r?\n/g, "\r\n");
  await writeFile(tempScriptPath, `@echo off\r\nchcp 65001 >nul\r\n${body}\r\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });

  try {
    const res = await spawnCollected(cmdInfo.bin, ["/d", "/c", tempScriptPath], {
      cwd: workDir,
      env: mergedEnv,
      timeoutMs: effectiveTimeout,
      maxOutputChars: config.state.maxCommandOutputChars,
      platform: "win32",
      keepBackground: Boolean(keepBackground),
    });
    return {
      shell: "cmd",
      cwd: workDir,
      ...res,
    };
  } finally {
    await rm(tempScriptPath, { force: true }).catch(() => {});
  }
}

export async function runGitBashShell(script, { config, cwd, timeoutMs, env = {}, keepBackground = false, strict = true } = {}) {
  if (config.state.platform !== "win32") {
    throw new Error("Git Bash shell override is only supported on Windows.");
  }
  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);
  const workDir = cwd || config.state.allowedRoots[0] || config.state.cwd;
  const gbInfo = resolveGitBashBinary();
  if (!gbInfo.available || !gbInfo.bin) {
    throw new Error("Git Bash (bash.exe) was not found. Install Git for Windows or choose another default shell.");
  }

  const baseEnv = childEnvironment();
  const mergedEnv = {
    ...baseEnv,
    LANG: baseEnv.LANG || "en_US.UTF-8",
    PYTHONIOENCODING: "utf-8",
    ...env,
    LOCAL_MCP_WORKDIR: workDir,
  };

  // Run as a non-login UTF-8 script file to avoid Windows CreateProcess quote mangling and /etc/post-install warnings.
  const tempScriptPath = path.join(os.tmpdir(), `local-mcp-sh-${randomUUID()}.sh`);
  const strictHeader = strict !== false ? "set -euo pipefail\n" : "";
  const body = String(script ?? "").replace(/\r\n/g, "\n");
  await writeFile(tempScriptPath, `cd "$LOCAL_MCP_WORKDIR" || exit 1\n${strictHeader}${body}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });

  try {
    const res = await spawnCollected(gbInfo.bin, [tempScriptPath], {
      cwd: workDir,
      env: mergedEnv,
      timeoutMs: effectiveTimeout,
      maxOutputChars: config.state.maxCommandOutputChars,
      platform: "win32",
      keepBackground: Boolean(keepBackground),
    });
    return {
      shell: "gitbash",
      cwd: workDir,
      ...res,
    };
  } finally {
    await rm(tempScriptPath, { force: true }).catch(() => {});
  }
}

export async function runPosixShell(
  script,
  { config, cwd, timeoutMs, env = {}, keepBackground = false, shellOverride = "auto", strict = true } = {}
) {
  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);
  const workDir = cwd || config.state.allowedRoots[0] || config.state.cwd;
  const { bin, shell } = resolvePosixShellBinary({ shellOverride });
  const baseEnv = childEnvironment();
  const mergedEnv = {
    ...baseEnv,
    LANG: baseEnv.LANG || "en_US.UTF-8",
    PYTHONIOENCODING: "utf-8",
    ...env,
    LOCAL_MCP_WORKDIR: workDir,
  };

  // Run via a temporary UTF-8 script file so user scripts never pass through argv strings.
  // Plain POSIX sh (e.g. dash) does not support -o pipefail, so fall back to set -eu.
  const strictHeader = strict !== false ? (shell === "bash" || shell === "zsh" ? "set -euo pipefail\n" : "set -eu\n") : "";
  const tempScriptPath = path.join(os.tmpdir(), `local-mcp-sh-${randomUUID()}.sh`);
  const body = String(script ?? "").replace(/\r\n/g, "\n");
  await writeFile(tempScriptPath, `cd "$LOCAL_MCP_WORKDIR" || exit 1\n${strictHeader}${body}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });

  try {
    const res = await spawnCollected(bin, ["-l", tempScriptPath], {
      cwd: workDir,
      env: mergedEnv,
      timeoutMs: effectiveTimeout,
      maxOutputChars: config.state.maxCommandOutputChars,
      platform: config.state.platform,
      keepBackground: Boolean(keepBackground),
    });
    return {
      shell,
      cwd: workDir,
      ...res,
    };
  } finally {
    await rm(tempScriptPath, { force: true }).catch(() => {});
  }
}

export async function runAppleScript(script, { config, cwd, timeoutMs, env = {}, keepBackground = false, maxTimeoutMs = 120000 } = {}) {
  if (config.state.platform !== "darwin") {
    throw new Error("AppleScript automation is only supported on macOS.");
  }
  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), maxTimeoutMs);
  const workDir = cwd || config.state.allowedRoots[0] || config.state.cwd;
  const mergedEnv = {
    ...childEnvironment(),
    PYTHONIOENCODING: "utf-8",
    ...env,
  };

  // Write AppleScript to a temporary UTF-8 file to avoid -e line splitting and argv exposure.
  const tempScriptPath = path.join(os.tmpdir(), `local-mcp-as-${randomUUID()}.applescript`);
  await writeFile(tempScriptPath, `${String(script ?? "")}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });

  try {
    const res = await spawnCollected("osascript", [tempScriptPath], {
      cwd: workDir,
      env: mergedEnv,
      timeoutMs: effectiveTimeout,
      maxOutputChars: config.state.maxCommandOutputChars,
      platform: config.state.platform,
      keepBackground: Boolean(keepBackground),
    });
    return {
      shell: "applescript",
      cwd: workDir,
      ...res,
    };
  } finally {
    await rm(tempScriptPath, { force: true }).catch(() => {});
  }
}

const PUBLIC_DIAG_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "www.npmjs.com",
  "npmjs.com",
  "skillhub.tencent.com",
  "clawhub.ai",
  "x.com",
  "localhost",
  "127.0.0.1",
]);

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeDiagnosticText(raw, { config = null } = {}) {
  let out = String(raw ?? "");
  if (!out) return "";

  const home = os.homedir();
  const userName = (() => {
    try {
      return os.userInfo()?.username || "";
    } catch {
      return "";
    }
  })();

  const secretValues = [
    config?.state?.secretKey,
    process.env.SECRET_KEY,
    process.env.FRP_AUTH_TOKEN,
    process.env.CLOUDFLARE_API_TOKEN,
  ]
    .map((v) => String(v || "").trim())
    .filter((v) => v.length >= 4);

  for (const secret of secretValues) {
    out = out.replace(new RegExp(escapeRegExp(secret), "gi"), "[REDACTED]");
  }

  for (const rawHost of [
    process.env.CLOUDFLARE_HOSTNAME,
    process.env.FRP_SERVER_ADDR,
    process.env.FRP_CUSTOM_DOMAIN,
  ]) {
    const h = String(rawHost || "").trim();
    if (h && h.length >= 4 && !PUBLIC_DIAG_HOSTS.has(h.toLowerCase())) {
      out = out.replace(new RegExp(escapeRegExp(h), "gi"), "[REDACTED_DOMAIN]");
    }
  }

  if (home) {
    const variants = Array.from(new Set([home, home.replace(/\\/g, "/"), home.replace(/\//g, "\\")]));
    for (const h of variants) {
      if (h) out = out.replace(new RegExp(escapeRegExp(h), "gi"), "~");
    }
  }

  out = out.replace(/(?:[A-Za-z]:)?(?:\\\\|\\|\/)(?:Users|home)(?:\\\\|\\|\/)[^\\\/\s"'`]+/g, "~");
  if (userName && userName.length >= 2) {
    out = out.replace(new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(userName)}(?=$|[^A-Za-z0-9_])`, "g"), "$1<USER>");
  }

  out = out.replace(
    /((?:secret-key|x-secret-key|authorization|bearer|api[_-]?key|token|password|passwd|csrf[_-]?token|cookie)[=: ]+)[^\s&"'`]+/gi,
    "$1[REDACTED]"
  );
  out = out.replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|xoxb|xoxp)-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]");

  out = out.replace(/https?:\/\/([^/\s"'`<>)]+)([^\s"'`<>)]*)/gi, (full, hostPort) => {
    const host = String(hostPort || "").split(":")[0].toLowerCase();
    return PUBLIC_DIAG_HOSTS.has(host) ? full : "[REDACTED_URL]";
  });

  return out;
}

function readAuditEntries({ audit = null, config = null } = {}) {
  const entries = [];
  const auditDir = String(config?.state?.auditDir || "").trim();
  const files = auditDir
    ? [path.join(auditDir, "actions.jsonl.1"), path.join(auditDir, "actions.jsonl")]
    : [];

  for (const file of files) {
    if (!existsSync(file)) continue;
    try {
      const content = readFileSync(file, "utf8");
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object" && parsed.tool) {
            entries.push(parsed);
          }
        } catch {}
      }
    } catch {}
  }

  if (entries.length === 0 && typeof audit?.recent === "function") {
    for (const item of audit.recent(200) || []) {
      if (item && typeof item === "object" && item.tool) {
        entries.push(item);
      }
    }
  }
  return entries;
}

function buildAuditStats(entries, nowMs = Date.now()) {
  const dayAgo = nowMs - 86_400_000;
  let totalCalls = 0;
  let last24hCalls = 0;
  let okCount = 0;
  let failCount = 0;
  let durationSum = 0;
  let durationCount = 0;
  const byToolMap = new Map();

  for (const e of entries) {
    const toolName = String(e?.tool || "").trim();
    if (!toolName) continue;
    totalCalls += 1;
    const ok = e.ok !== false;
    if (ok) okCount += 1;
    else failCount += 1;

    const ts = e.time ? Date.parse(e.time) : NaN;
    if (Number.isFinite(ts) && ts >= dayAgo && ts <= nowMs + 60_000) {
      last24hCalls += 1;
    }

    const dur = Number(e.durationMs);
    if (Number.isFinite(dur) && dur >= 0) {
      durationSum += dur;
      durationCount += 1;
    }

    let bucket = byToolMap.get(toolName);
    if (!bucket) {
      bucket = { tool: toolName, count: 0, okCount: 0, failCount: 0, durationSum: 0, durationCount: 0 };
      byToolMap.set(toolName, bucket);
    }
    bucket.count += 1;
    if (ok) bucket.okCount += 1;
    else bucket.failCount += 1;
    if (Number.isFinite(dur) && dur >= 0) {
      bucket.durationSum += dur;
      bucket.durationCount += 1;
    }
  }

  const byTool = Array.from(byToolMap.values())
    .sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool))
    .map((b) => ({
      tool: b.tool,
      count: b.count,
      okCount: b.okCount,
      failCount: b.failCount,
      avgDurationMs: b.durationCount > 0 ? Math.round((b.durationSum / b.durationCount) * 100) / 100 : 0,
    }));

  return {
    totalCalls,
    last24hCalls,
    okCount,
    failCount,
    avgDurationMs: durationCount > 0 ? Math.round((durationSum / durationCount) * 100) / 100 : 0,
    byTool,
  };
}

export function createSystemTools({
  config,
  auth,
  audit = null,
  agentHub = null,
  getToolMeta = null,
  onToolsChanged = null,
  peerGateway = null,
  broadcastEvent = null,
  execFileFn = execFileAsync,
  runPowerShellFn = runPowerShell,
}) {
  const buildRuntime = (authContext) => {
    const meta = typeof getToolMeta === "function" ? getToolMeta(authContext) : { toolCount: 0, toolsHash: "" };
    return buildMcpRuntimeInfo({
      config,
      toolCount: meta?.toolCount || 0,
      toolsHash: meta?.toolsHash || "",
      authContext,
    });
  };

  return [
    {
      name: "computer_status",
      title: "Computer status",
      description: "Host status, roots, caps, GUIDE, skills; returns runtime URL, code/tools hashes, releaseUrl.",
      inputSchema: {
        type: "object",
        properties: {
          includeSkillDetails: { type: "boolean" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Checking LocalMCP status", "LocalMCP status ready"),
      async handler(args, { authContext }) {
        auth.requireReadAuth(authContext);
        const guide = loadGuideState(config.state.guideFilePath);
        const rawSkills = discoverLocalSkills({
          primarySkillDir: config.state.primarySkillDir,
          disabledSkills: config.state.disabledSkills || [],
          pinnedSkills: config.state.pinnedSkills || [],
          useCache: true,
        });
        const localSkills = {
          activeDirectory: rawSkills.activeDirectory,
          totalCount: rawSkills.skills.length,
          directories: rawSkills.directories.map((d) => ({
            id: d.id,
            label: d.label,
            path: d.path,
            skillCount: d.skillCount,
          })),
          skills: args?.includeSkillDetails
            ? rawSkills.skills
            : rawSkills.skills.map((s) => s.name),
          mostRecentSkill: rawSkills.mostRecentSkill,
        };
        const mcpRuntime = buildRuntime(authContext);
        const unifiedUpdate = getUnifiedUpdateStatus({ config, agentHub });
        const upgradeSummary = unifiedUpdate.updateInfo;
        const justUpdated = consumeJustUpdatedForMcp({ config });
        const shellInfo = resolveActiveShellInfo(config.state);
        const payload = {
          name: config.state.serverName,
          deviceId: config.state.deviceId || "",
          version: config.state.version,
          platform: config.state.platform,
          platformLabel: platformLabel(config.state.platform),
          arch: process.arch,
          hostname: os.hostname(),
          cwd: config.state.cwd,
          allowedRoots: config.state.allowedRoots,
          defaultShell: shellInfo.defaultShell,
          activeShell: shellInfo.activeShell,
          shellVersion: shellInfo.shellVersion,
          capabilities: config.getCapabilities(),
          guide: {
            path: guide.path,
            exists: guide.exists,
            rules: guide.rules,
            ...(Number.isFinite(guide.totalRules) ? { totalRules: guide.totalRules } : {}),
            ...(guide.truncated ? { truncated: true } : {}),
            ...(guide.error ? { error: guide.error } : {}),
          },
          localSkills,
          mcpRuntime,
          update: {
            state: unifiedUpdate.state,
            policy: unifiedUpdate.policy,
            autoUpdate: upgradeSummary.autoUpdate,
            notifyAgentOnUpdate: unifiedUpdate.notifyAgentOnUpdate,
            lastNotifiedVersion: unifiedUpdate.lastNotifiedVersion,
            activeTaskCount: unifiedUpdate.activeTaskCount,
            justUpdated,
            currentVersion: upgradeSummary.currentVersion,
            latestVersion: upgradeSummary.latestVersion,
            updateType: upgradeSummary.updateType,
            requiresRestart: upgradeSummary.requiresRestart,
            summary: upgradeSummary.summary,
            highlights: upgradeSummary.highlights,
            urgency: upgradeSummary.urgency,
            publishedAt: upgradeSummary.publishedAt,
            releaseUrl: upgradeSummary.releaseUrl,
            hasUpdate: upgradeSummary.hasUpdate,
            readyToApply: upgradeSummary.readyToApply,
            updateMode: upgradeSummary.updateMode,
            notes: upgradeSummary.notes,
            checkedAt: upgradeSummary.checkedAt,
          },
          caller: authContext?.caller || null,
          hints: buildDefaultHints(config.state.platform, config.state.uiLanguage || "auto", shellInfo),
          uptimeSeconds: Math.round(process.uptime()),
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "gemini_bootstrap",
      title: "Gemini continuity bootstrap",
      description: "Return cloud continuity rules (auto-reconnect on unloaded/offline connector and step-limit checkpoint relay).",
      inputSchema: {
        type: "object",
        properties: {
          includeSkill: { type: "boolean" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Loading cloud continuity rules", "Cloud continuity rules ready"),
      async handler(args, { authContext }) {
        auth.requireReadAuth(authContext);
        const hint = buildCloudBootstrapHint(config.state);
        const payload = {
          ...hint,
          ...(args?.includeSkill ? { skillMarkdown: readBuiltinBootstrapSkill() } : {}),
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "localmcp_info",
      title: "LocalMCP Info",
      description: "Info, stats, issues, update/reload; returns workbenchUrl, sessionUrlTemplate, reportUrl, hashes.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["info", "status", "stats", "report_issue", "check", "apply", "reload", "configure"],
          },
          policy: {
            type: "string",
            enum: ["auto_hot_notify_restart", "notify_only", "disabled"],
          },
          notify_agent_on_update: { type: "boolean" },
          auto_update: { type: "boolean" },
          force: { type: "boolean" },
          issue_title: { type: "string" },
          issue_summary: { type: "string" },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Inspecting LocalMCP info", "LocalMCP info handled", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const rawAction = typeof args?.action === "string" && args.action.trim() ? args.action.trim().toLowerCase() : "info";
        const action = rawAction === "status" ? "info" : rawAction;
        const hasAutoUpdateArg = typeof args?.auto_update === "boolean";
        const hasPolicyArg = typeof args?.policy === "string";
        const hasNotifyArg = typeof args?.notify_agent_on_update === "boolean";
        if (
          action === "apply" ||
          action === "reload" ||
          action === "configure" ||
          hasAutoUpdateArg ||
          hasPolicyArg ||
          hasNotifyArg
        ) {
          auth.requireControlAuth(args.control_pin, authContext);
        } else {
          auth.requireReadAuth(authContext);
        }

        if (action === "stats") {
          const entries = readAuditEntries({ audit, config });
          const stats = buildAuditStats(entries);
          const payload = { ok: true, action: "stats", ...stats };
          return okResult(JSON.stringify(payload), payload);
        }

        if (action === "report_issue") {
          const entries = readAuditEntries({ audit, config });
          const stats = buildAuditStats(entries);
          const recentFailures = entries
            .filter((e) => e && e.ok === false)
            .slice(-10)
            .map((e) => ({
              time: String(e.time || ""),
              tool: sanitizeDiagnosticText(e.tool || "", { config }),
              ...(e.authKind ? { authKind: String(e.authKind) } : {}),
              ...(e.code !== undefined ? { code: sanitizeDiagnosticText(String(e.code), { config }) } : {}),
              ...(e.error ? { error: sanitizeDiagnosticText(String(e.error), { config }).slice(0, 240) } : {}),
              ...(e.message ? { message: sanitizeDiagnosticText(String(e.message), { config }).slice(0, 240) } : {}),
            }));

          const environment = {
            version: config.state.version,
            platform: config.state.platform,
            arch: process.arch,
            nodeVersion: process.version,
          };
          const capabilities = {
            readOnly: Boolean(config.state.readOnly),
            allowWrites: Boolean(config.state.allowWrites),
            allowShell: Boolean(config.state.allowShell),
            allowUnsafeShell: Boolean(config.state.allowUnsafeShell),
            allowScreenshot: Boolean(config.state.allowScreenshot),
            allowOpen: Boolean(config.state.allowOpen),
            allowGui: Boolean(config.state.allowGui),
            allowAppleScript: Boolean(config.state.allowAppleScript),
            allowAgents: Boolean(config.state.allowAgents),
            searchBackend: String(config.state.searchBackend || "auto"),
          };
          const rawTitle = sanitizeDiagnosticText(args?.issue_title || "", { config }).trim();
          const rawSummary = sanitizeDiagnosticText(args?.issue_summary || "", { config }).trim();
          const issueTitle = rawTitle || `[Bug] LocalMCP v${environment.version} (${environment.platform}/${environment.arch})`;
          const bodyLines = [
            ...(rawSummary ? ["### Summary", rawSummary, ""] : []),
            "### Environment (Sanitized)",
            `- Version: ${environment.version}`,
            `- Platform: ${environment.platform} (${environment.arch})`,
            `- Node.js: ${environment.nodeVersion}`,
            `- Capabilities: ${Object.entries(capabilities)
              .filter(([k, v]) => typeof v === "boolean" && v)
              .map(([k]) => k)
              .join(", ") || "readOnly"} (search=${capabilities.searchBackend})`,
            `- Audit Stats: total=${stats.totalCalls}, last24h=${stats.last24hCalls}, fail=${stats.failCount}`,
            ...(recentFailures.length > 0
              ? [
                  "",
                  "### Recent Failures (Sanitized)",
                  ...recentFailures.map(
                    (f) => `- [${f.time}] ${f.tool}${f.code ? ` code=${f.code}` : ""}${f.error || f.message ? `: ${f.error || f.message}` : ""}`
                  ),
                ]
              : []),
          ];
          const issueBody = bodyLines.join("\n");
          const reportUrl = `https://github.com/ssesweb/local-mcp/issues/new?title=${encodeURIComponent(issueTitle)}&body=${encodeURIComponent(issueBody)}`;
          const payload = {
            ok: true,
            action: "report_issue",
            networkSent: false,
            environment,
            capabilities,
            statsSummary: {
              totalCalls: stats.totalCalls,
              last24hCalls: stats.last24hCalls,
              failCount: stats.failCount,
            },
            recentFailures,
            issueTitle,
            issueBody,
            reportUrl,
          };
          return okResult(JSON.stringify(payload), payload);
        }

        const mcpRuntime = buildRuntime(authContext);
        const delegateAction = action === "info" ? "status" : action;
        const payload = await invokeSelfUpdate(delegateAction, {
          currentVersion: config.state.version,
          config,
          agentHub,
          mcpRuntime,
          autoUpdateArg: hasAutoUpdateArg ? args.auto_update : undefined,
          policyArg: hasPolicyArg ? args.policy : undefined,
          notifyAgentOnUpdateArg: hasNotifyArg ? args.notify_agent_on_update : undefined,
          force: Boolean(args?.force),
          onToolsChanged,
          onMeshRefresh: async () => {
            const { autoSyncMesh } = await import("../core/mesh.js");
            const { createDefaultProviders } = await import("../agents/providers.js");
            const detectedEngines = new Set(
              Array.from(createDefaultProviders().values(), (p) => p.probe())
                .filter((a) => a.installed || a.running)
                .map((a) => a.engine)
            );
            const res = autoSyncMesh(
              config.state.primarySkillDir,
              os.homedir(),
              detectedEngines,
              config.state.uiLanguage || "auto",
              {
                version: config.state.version,
                localPort: config.state.port,
                platform: config.state.platform,
                permissions: {
                  ALLOW_WRITES: config.state.allowWrites,
                  ALLOW_SHELL: config.state.allowShell,
                  ALLOW_SCREENSHOT: config.state.allowScreenshot,
                  ALLOW_OPEN: config.state.allowOpen,
                  ALLOW_GUI: config.state.allowGui,
                  ALLOW_APPLESCRIPT: config.state.allowAppleScript,
                  ALLOW_AGENTS: config.state.allowAgents,
                },
              }
            );
            return Boolean(res?.ok);
          },
        });
        if (action === "info" && payload?.justUpdated) {
          consumeJustUpdatedForMcp({ config });
        }
        const finalPayload =
          action === "info"
            ? {
                ...payload,
                action: "info",
                name: "LocalMCP",
                deviceId: config.state.deviceId || "",
                packageName: "localmcp-cli",
                version: config.state.version,
                author: "Tong Li (QuietPhoenix)",
                license: "Apache-2.0",
                repository: "https://github.com/ssesweb/local-mcp",
                issuesUrl: "https://github.com/ssesweb/local-mcp/issues",
                npmPackage: "https://www.npmjs.com/package/localmcp-cli",
                ...buildRemoteWorkbenchLinks({ config, authContext }),
                devices: peerGateway ? peerGateway.listPeers() : [],
                skills: {
                  skillhub: "https://skillhub.tencent.com/skills/localmcp",
                  clawhub: "https://clawhub.ai/skills/localmcp",
                },
                community: {
                  github: "https://github.com/ssesweb/local-mcp",
                  x: "https://x.com/sses_alain",
                },
              }
            : payload;
        return okResult(JSON.stringify(finalPayload), finalPayload);
      },
    },
    {
      name: "run_shell",
      title: "Run shell",
      description: "Run script for pipes/multi-step; prefer run_command; pass values via env.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", minLength: 1 },
          cwd: { type: "string" },
          workdir: { type: "string" },
          shell: {
            type: "string",
            enum: ["auto", "pwsh", "powershell", "cmd", "gitbash", "bash", "zsh", "applescript"],
          },
          env: {
            type: "object",
            additionalProperties: { type: "string" },
          },
          strict: { type: "boolean" },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
          keep_background: { type: "boolean" },
          control_pin: { type: "string" },
        },
        required: ["command"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running shell command", "Shell command finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const requestedShell = args.shell !== undefined
          ? normalizeRunShell(args.shell)
          : normalizeDefaultShell(config.state.defaultShell);
        if (requestedShell === "applescript") {
          auth.requireCapability("ALLOW_APPLESCRIPT", config.state.allowAppleScript, args.control_pin, authContext);
          if (config.state.platform !== "darwin") {
            throw new Error("AppleScript automation is only supported on macOS.");
          }
        } else {
          auth.requireCapability(
            "ALLOW_SHELL + ALLOW_UNSAFE_SHELL",
            config.state.allowShell && config.state.allowUnsafeShell,
            args.control_pin,
            authContext
          );
        }
        const env = validateAndNormalizeShellEnv(args.env, { platform: config.state.platform });
        const rawCwd = args.cwd || args.workdir || config.state.allowedRoots[0] || ".";
        const workDir = await config.resolveAllowedPath(rawCwd, { mustExist: true });
        const script = String(args.command || "");
        const keepBackground = Boolean(args.keep_background);
        const strict = args.strict !== false;

        let payload;
        if (requestedShell === "applescript") {
          payload = await runAppleScript(script, { config, cwd: workDir, timeoutMs: args.timeoutMs, env, keepBackground });
        } else if (config.state.platform !== "win32") {
          if (["pwsh", "powershell", "cmd", "gitbash"].includes(requestedShell)) {
            throw new Error(`Shell "${requestedShell}" is only supported on Windows.`);
          }
          payload = await runPosixShell(script, {
            config,
            cwd: workDir,
            timeoutMs: args.timeoutMs,
            env,
            keepBackground,
            shellOverride: requestedShell,
            strict,
          });
        } else if (requestedShell === "zsh") {
          throw new Error('Shell "zsh" is only supported on macOS/Linux.');
        } else if (requestedShell === "gitbash" || requestedShell === "bash") {
          payload = await runGitBashShell(script, { config, cwd: workDir, timeoutMs: args.timeoutMs, env, keepBackground, strict });
        } else if (requestedShell === "cmd") {
          payload = await runCmdShell(script, { config, cwd: workDir, timeoutMs: args.timeoutMs, env, keepBackground });
        } else if (requestedShell === "powershell" || requestedShell === "pwsh") {
          payload = await runPowerShell(script, {
            config,
            cwd: workDir,
            timeoutMs: args.timeoutMs,
            env,
            edition: requestedShell,
            keepBackground,
            strict,
          });
        } else {
          const active = resolveActiveShellInfo(config.state, { shellOverride: "auto" });
          if (active.activeShell === "cmd") {
            payload = await runCmdShell(script, { config, cwd: workDir, timeoutMs: args.timeoutMs, env, keepBackground });
          } else {
            payload = await runPowerShell(script, {
              config,
              cwd: workDir,
              timeoutMs: args.timeoutMs,
              env,
              edition: active.activeShell === "powershell" ? "powershell" : "pwsh",
              keepBackground,
              strict,
            });
          }
        }
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "run_command",
      title: "Run command",
      description: "Preferred: run argv without shell; safe for spaces/paths/deletes.",
      inputSchema: {
        type: "object",
        properties: {
          command: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
          },
          cwd: { type: "string" },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
          keep_background: { type: "boolean" },
          control_pin: { type: "string" },
        },
        required: ["command"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running local command", "Local command finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_SHELL", config.state.allowShell, args.control_pin, authContext);
        if (!Array.isArray(args.command) || args.command.length === 0) {
          throw new Error("command must be a non-empty array of strings.");
        }
        const [executable, ...cmdArgs] = args.command.map(String);
        if (!config.state.allowUnsafeShell && !config.state.safeExecutables.has(executable)) {
          throw new Error(`Executable "${executable}" is not in SAFE_EXECUTABLES. Enable ALLOW_UNSAFE_SHELL=1 for trusted sessions.`);
        }
        const workDir = await config.resolveAllowedPath(args.cwd || config.state.allowedRoots[0] || ".", { mustExist: true });
        const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);
        const keepBackground = Boolean(args.keep_background);

        const execSpec = resolveRunCommandInvocation(executable, cmdArgs, {
          platform: config.state.platform,
        });
        const spawnOpts = {
          cwd: workDir,
          env: execSpec.env,
          timeoutMs,
          maxOutputChars: config.state.maxCommandOutputChars,
          platform: config.state.platform,
          windowsVerbatimArguments: execSpec.windowsVerbatimArguments,
          keepBackground,
        };
        let spawned;
        try {
          spawned = await spawnCollected(execSpec.bin, execSpec.args, spawnOpts);
        } catch (err) {
          const fallbackBatch =
            config.state.platform === "win32" && err?.code === "ENOENT" && !execSpec.windowsVerbatimArguments
              ? resolveWindowsBatchFallback(executable, execSpec.env)
              : "";
          if (!fallbackBatch) throw err;
          const retrySpec = resolveRunCommandInvocation(fallbackBatch, cmdArgs, {
            platform: "win32",
            baseEnv: execSpec.env,
          });
          spawned = await spawnCollected(retrySpec.bin, retrySpec.args, {
            ...spawnOpts,
            env: retrySpec.env,
            windowsVerbatimArguments: retrySpec.windowsVerbatimArguments,
          });
        }
        const result = {
          command: args.command,
          cwd: workDir,
          exitCode: spawned.exitCode,
          ...(spawned.timedOut ? { timedOut: true } : {}),
          ...(spawned.bufferTruncated ? { bufferTruncated: true } : {}),
          stdout: spawned.stdout,
          stderr: spawned.stderr,
        };
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "take_screenshot",
      title: "Take screenshot",
      description: "Capture screen or window PNG.",
      inputSchema: {
        type: "object",
        properties: {
          window_id: { type: "integer", minimum: 1 },
          app: { type: "string", minLength: 1 },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Taking screenshot", "Screenshot ready", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_SCREENSHOT", config.state.allowScreenshot, args.control_pin, authContext);
        const hasWindowId = args?.window_id !== undefined && args?.window_id !== null;
        const windowId = hasWindowId ? Number(args.window_id) : null;
        if (hasWindowId && (!Number.isInteger(windowId) || windowId < 1)) {
          throw new Error("window_id must be a positive integer.");
        }
        const hasAppArg = typeof args?.app === "string";
        const appQuery = hasAppArg ? args.app.trim() : "";
        if (hasAppArg && !appQuery && !hasWindowId) {
          throw new Error("app must be a non-empty string.");
        }
        const isWindowMode = hasWindowId || Boolean(appQuery);

        await mkdir(config.state.artifactDir, { recursive: true });
        const outFile = path.join(config.state.artifactDir, `screenshot-${Date.now()}.png`);
        try {
          let windowMeta = null;
          if (config.state.platform === "darwin") {
            if (isWindowMode) {
              windowMeta = await captureMacWindowScreenshot({
                outFile,
                windowId,
                appQuery,
                execFn: execFileFn,
              });
            } else {
              await execFileFn("screencapture", ["-x", outFile], { timeout: 15000, windowsHide: true });
            }
          } else if (config.state.platform === "win32") {
            if (isWindowMode) {
              windowMeta = await captureWin32WindowScreenshot({
                outFile,
                windowId,
                appQuery,
                config,
                runPowerShellFn,
              });
            } else {
              const capRes = await runPowerShellFn(
                `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bitmap = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$bitmap.Save($env:LOCAL_MCP_SCREENSHOT_PATH, [System.Drawing.Imaging.ImageFormat]::Png)
$graphics.Dispose()
$bitmap.Dispose()
`,
                { config, timeoutMs: 15000, sta: true, env: { LOCAL_MCP_SCREENSHOT_PATH: outFile } }
              );
              if (capRes.exitCode !== 0) {
                throw new Error(capRes.stderr.text || "Screenshot PowerShell script failed.");
              }
            }
          } else if (config.state.platform === "linux") {
            const linuxRes = await captureLinuxScreenshot(outFile, {
              config,
              execFn: execFileFn,
              windowId,
              app: hasWindowId ? "" : appQuery,
            });
            if (isWindowMode) {
              windowMeta = linuxRes;
            }
          } else {
            throw new Error(`Screenshot capture is not supported on ${config.state.platform}.`);
          }
          const bytes = await readFile(outFile);
          if (!isWindowMode) {
            return {
              content: [
                { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
                { type: "text", text: `Captured screenshot (${bytes.length} bytes).` },
              ],
              structuredContent: { mimeType: "image/png", bytes: bytes.length },
            };
          }
          const pngDims = readPngDimensions(bytes);
          const resolvedWindowId = Number(windowMeta?.window_id || windowId || 0);
          const resolvedTitle = String(windowMeta?.title || "").trim();
          const resolvedAppName = String(windowMeta?.app_name || "").trim();
          const resolvedWidth = Number(windowMeta?.width || 0) || pngDims.width || 0;
          const resolvedHeight = Number(windowMeta?.height || 0) || pngDims.height || 0;
          const structuredContent = {
            mimeType: "image/png",
            bytes: bytes.length,
            window_id: resolvedWindowId,
            ...(resolvedTitle ? { title: resolvedTitle } : {}),
            ...(resolvedAppName ? { app_name: resolvedAppName } : {}),
            ...(resolvedWidth > 0 && resolvedHeight > 0 ? { width: resolvedWidth, height: resolvedHeight } : {}),
          };
          const descParts = [
            `window_id=${resolvedWindowId}`,
            ...(resolvedAppName ? [`app=${resolvedAppName}`] : []),
            ...(resolvedTitle ? [`title=${JSON.stringify(resolvedTitle)}`] : []),
          ];
          return {
            content: [
              { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
              { type: "text", text: `Captured window screenshot (${descParts.join(", ")}, ${bytes.length} bytes).` },
            ],
            structuredContent,
          };
        } finally {
          await rm(outFile, { force: true }).catch(() => {});
        }
      },
    },
    {
      name: "open_target",
      title: "Open target",
      description: "Open a URL, local path, or app.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", minLength: 1 },
          dest: { type: "string", enum: ["system", "workbench"] },
          line: { type: "integer", minimum: 1 },
          session_id: { type: "string", minLength: 1 },
          title: { type: "string", maxLength: 120 },
          background: { type: "boolean" },
          control_pin: { type: "string" },
        },
        required: ["target"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Opening local target", "Local target opened", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const rawTarget = String(args.target || "").trim();
        if (!rawTarget) throw new Error("target is required.");
        const dest = String(args.dest || "system").trim().toLowerCase();
        if (dest === "workbench") {
          const kind = String(authContext?.kind || "").toLowerCase();
          if (kind === "external-bot" || kind === "peer" || kind === "anonymous" || authContext?.readOnly) {
            throw new Error("Workbench preview push is restricted to Owner sessions.");
          }
          const title = typeof args.title === "string" ? args.title.trim().slice(0, 120) : "";
          const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
          const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget) && !/^[a-zA-Z]:[\\/]/.test(rawTarget);
          if (hasScheme) {
            auth.requireCapability("ALLOW_OPEN", config.state.allowOpen, args.control_pin, authContext);
            let parsedUrl;
            try {
              parsedUrl = new URL(rawTarget);
            } catch {
              throw new Error("Invalid URL target.");
            }
            if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
              throw new Error(`Blocked URL protocol "${parsedUrl.protocol}". Only http: and https: are allowed.`);
            }
            const ev = {
              type: "ui_open_preview",
              ownerOnly: true,
              kind: "url",
              url: parsedUrl.href,
              ...(title ? { title } : {}),
              ...(sessionId ? { sessionId } : {}),
              time: new Date().toISOString(),
            };
            broadcastEvent?.(ev);
            const payload = { ok: true, dest: "workbench", kind: "url", target: parsedUrl.href, ...(sessionId ? { sessionId } : {}) };
            return okResult(JSON.stringify(payload), payload);
          }
          auth.requireReadAuth(authContext);
          if (isSensitiveReadOnlyPath(rawTarget)) {
            throw new Error("Sensitive path blocked for workbench preview.");
          }
          const realPath = await config.resolveAllowedPath(rawTarget, { mustExist: true, accessMode: "read" });
          if (isSensitiveReadOnlyPath(realPath)) {
            throw new Error("Sensitive path blocked for workbench preview.");
          }
          const st = await stat(realPath);
          if (!st.isFile()) {
            throw new Error("Workbench file preview requires an existing file path.");
          }
          let line = 0;
          if (args.line !== undefined) {
            if (!Number.isInteger(args.line) || args.line < 1) {
              throw new Error("line must be a positive integer.");
            }
            line = args.line;
          }
          const ev = {
            type: "ui_open_preview",
            ownerOnly: true,
            kind: "file",
            path: realPath,
            ...(line ? { line } : {}),
            ...(title ? { title } : {}),
            ...(sessionId ? { sessionId } : {}),
            time: new Date().toISOString(),
          };
          broadcastEvent?.(ev);
          const payload = {
            ok: true,
            dest: "workbench",
            kind: "file",
            target: realPath,
            ...(line ? { line } : {}),
            ...(sessionId ? { sessionId } : {}),
          };
          return okResult(JSON.stringify(payload), payload);
        }
        auth.requireCapability("ALLOW_OPEN", config.state.allowOpen, args.control_pin, authContext);
        const isUrl = /^(?:https?|cursor|grok-build|vscode|antigravity|localmcp):\/\//i.test(rawTarget);
        const resolvedTarget = isUrl
          ? rawTarget
          : rawTarget.includes("/") || rawTarget.includes("\\") || rawTarget.startsWith(".") || rawTarget.startsWith("~")
          ? await config.resolveAllowedPath(rawTarget, { mustExist: true })
          : rawTarget;
        const background = Boolean(args.background);

        if (config.state.platform === "darwin") {
          const openArgs = background ? ["-g", resolvedTarget] : [resolvedTarget];
          await execFileFn("open", openArgs, { timeout: 10000, windowsHide: true });
        } else if (config.state.platform === "win32") {
          if (background) {
            await openWin32TargetBackground({
              target: resolvedTarget,
              isUrl,
              config,
              runPowerShellFn,
            });
          } else {
            const openRes = await runPowerShellFn(
              `$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:LOCAL_MCP_OPEN_TARGET -WindowStyle Normal`,
              {
                config,
                timeoutMs: 10000,
                startProcessWindowStyle: "Normal",
                keepBackground: true,
                env: { LOCAL_MCP_OPEN_TARGET: resolvedTarget },
              }
            );
            if (openRes.exitCode !== 0) {
              throw new Error(openRes.stderr.text || "Failed to open target.");
            }
          }
        } else {
          const env = config.state.platform === "linux" ? await resolveLinuxDisplayEnv() : undefined;
          await execFileFn("xdg-open", [resolvedTarget], { timeout: 10000, windowsHide: true, ...(env ? { env } : {}) });
        }
        const payload = { ok: true, target: resolvedTarget, ...(background ? { background: true } : {}) };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "run_applescript",
      title: "Run AppleScript",
      description: "Run AppleScript on macOS.",
      inputSchema: {
        type: "object",
        properties: {
          script: { type: "string", minLength: 1 },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 60000 },
          control_pin: { type: "string" },
        },
        required: ["script"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running AppleScript", "AppleScript finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_APPLESCRIPT", config.state.allowAppleScript, args.control_pin, authContext);
        if (config.state.platform !== "darwin") {
          throw new Error("AppleScript automation is only supported on macOS.");
        }
        const payload = await runAppleScript(String(args.script || ""), {
          config,
          timeoutMs: args.timeoutMs,
          maxTimeoutMs: 60000,
        });
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "run_powershell",
      title: "Run PowerShell",
      description: "Run UTF-8 PowerShell in allowed roots.",
      inputSchema: {
        type: "object",
        properties: {
          script: { type: "string", minLength: 1 },
          cwd: { type: "string" },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
          keep_background: { type: "boolean" },
          control_pin: { type: "string" },
        },
        required: ["script"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running PowerShell", "PowerShell finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability(
          "ALLOW_SHELL + ALLOW_UNSAFE_SHELL",
          config.state.allowShell && config.state.allowUnsafeShell,
          args.control_pin,
          authContext
        );
        const workDir = args.cwd
          ? await config.resolveAllowedPath(args.cwd, { mustExist: true })
          : await config.resolveAllowedPath(config.state.allowedRoots[0] || ".", { mustExist: true });
        const payload = await runPowerShell(String(args.script || ""), {
          config,
          cwd: workDir,
          timeoutMs: args.timeoutMs,
          keepBackground: Boolean(args.keep_background),
        });
        return okResult(JSON.stringify(payload), payload);
      },
    },
  ];
}
