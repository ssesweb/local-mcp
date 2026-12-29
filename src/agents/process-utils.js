import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildSilentCliEnv, childEnvironment } from "../core/config.js";

const execFileAsync = promisify(execFile);
const PLATFORM = os.platform();

const WIN_CODEX_NATIVE_TARGET_BY_ARCH = Object.freeze({
  x64: Object.freeze({
    targetTriple: "x86_64-pc-windows-msvc",
    platformPackage: "@openai/codex-win32-x64",
    packageLeaf: "codex-win32-x64",
  }),
  arm64: Object.freeze({
    targetTriple: "aarch64-pc-windows-msvc",
    platformPackage: "@openai/codex-win32-arm64",
    packageLeaf: "codex-win32-arm64",
  }),
});

const KNOWN_NPM_CLI_PACKAGES = {
  codex: "@openai/codex",
  gemini: "@google/gemini-cli",
  claude: "@anthropic-ai/claude-code",
  "claude-agent-acp": "@agentclientprotocol/claude-agent-acp",
  "codex-acp": "@agentclientprotocol/codex-acp",
  codebuddy: "@tencent-ai/codebuddy-code",
  cbc: "@tencent-ai/codebuddy-code",
  opencode: "opencode-ai",
  kimi: "@moonshot-ai/kimi-code",
  "kimi-code": "@moonshot-ai/kimi-code",
  "qwen-code": "@qwen-code/qwen-code",
  qwen: "@qwen-code/qwen-code",
  doubao: "@bytedance/doubao-cli",
  mimo: "@mimo-ai/cli",
  mimocode: "@mimo-ai/cli",
};

/**
 * Check whether a process PID is currently alive.
 */
export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Terminate a process and its descendants cleanly across Windows and POSIX.
 */
export async function killProcessTree(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (!isPidAlive(pid)) return false;
  try {
    if (PLATFORM === "win32") {
      await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        timeout: 5000,
        windowsHide: true,
      }).catch(() => {});
      return !isPidAlive(pid);
    }
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      process.kill(pid, "SIGTERM");
    }
    await new Promise((r) => setTimeout(r, 300));
    if (isPidAlive(pid)) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
    return !isPidAlive(pid);
  } catch {
    return !isPidAlive(pid);
  }
}

/**
 * Synchronously terminate a process tree when disposing synchronously.
 */
export function killProcessTreeSync(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (PLATFORM === "win32") {
    try {
      spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 3000,
      });
    } catch {}
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

function resolveNodeEntryFromNpmCmdShim(cmdPath, binName) {
  const binDir = path.dirname(cmdPath);
  const pkgName = KNOWN_NPM_CLI_PACKAGES[binName];
  if (pkgName) {
    const dir = path.join(binDir, "node_modules", pkgName);
    const pkgPath = path.join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[binName] || Object.values(pkg.bin || {})[0];
        if (rel) {
          const entry = path.resolve(dir, rel);
          if (/\.(?:mjs|cjs|js)$/i.test(entry) && existsSync(entry)) {
            return entry;
          }
        }
      } catch {}
    }
  }

  // Fallback: inspect standard npm .cmd wrapper ("%dp0%\node_modules\...\entry.js")
  try {
    const raw = readFileSync(cmdPath, "utf8");
    const match = raw.match(/(?:%dp0%|%~dp0)[\\/]([^"\r\n]+\.(?:mjs|cjs|js))"?/i);
    if (match?.[1]) {
      const candidate = path.resolve(binDir, match[1].replace(/[\\/]+/g, path.sep));
      if (existsSync(candidate)) return candidate;
    }
  } catch {}
  return "";
}

function findNpmCodexPackageRoot(entryPath, existsSyncFn = existsSync) {
  let dir = path.dirname(entryPath);
  for (let depth = 0; depth < 3; depth += 1) {
    const pkgJsonPath = path.join(dir, "package.json");
    if (existsSyncFn(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
        if (pkg?.name === "@openai/codex") return dir;
      } catch {}
      break;
    }
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return "";
}

function resolveNativeCodexBinFromNpmEntry(
  entryPath,
  { platform = PLATFORM, arch = process.arch, existsSyncFn = existsSync } = {}
) {
  if (platform !== "win32") return "";
  const target = WIN_CODEX_NATIVE_TARGET_BY_ARCH[String(arch || "").toLowerCase()];
  if (!target) return "";
  const cleanEntry = String(entryPath || "").trim();
  if (!cleanEntry || !/\.(?:cjs|mjs|js)$/i.test(cleanEntry)) return "";
  const pkgRoot = findNpmCodexPackageRoot(cleanEntry, existsSyncFn);
  if (!pkgRoot) return "";

  const roots = [pkgRoot];
  try {
    const realRoot = realpathSync(pkgRoot);
    if (realRoot && !roots.includes(realRoot)) roots.push(realRoot);
  } catch {}

  const vendorRoots = [];
  const pushVendor = (dir) => {
    if (dir && !vendorRoots.includes(dir)) vendorRoots.push(dir);
  };
  for (const root of roots) {
    try {
      const req = createRequire(path.join(root, "package.json"));
      const platformPkgJson = req.resolve(`${target.platformPackage}/package.json`);
      pushVendor(path.join(path.dirname(platformPkgJson), "vendor"));
    } catch {}
    pushVendor(path.join(root, "node_modules", "@openai", target.packageLeaf, "vendor"));
    pushVendor(path.join(path.dirname(root), target.packageLeaf, "vendor"));
    pushVendor(path.join(root, "vendor"));
  }

  for (const vendorRoot of vendorRoots) {
    for (const subDir of ["bin", "codex"]) {
      const candidate = path.join(vendorRoot, target.targetTriple, subDir, "codex.exe");
      if (existsSyncFn(candidate)) return candidate;
    }
  }
  return "";
}

/**
 * On Windows, resolve an npm-installed `@openai/codex` wrapper (`codex.cmd`/`.bat` or
 * `bin/codex.js`) directly to its bundled native `codex.exe` so callers bypass `codex.js`
 * (which spawns `codex.exe` without `windowsHide: true`, causing blank conhost windows).
 */
export function resolveNpmCodexNativeBin(
  binPath,
  { platform = PLATFORM, arch = process.arch, existsSyncFn = existsSync } = {}
) {
  if (platform !== "win32") return "";
  const clean = String(binPath || "").trim();
  if (!clean) return "";
  if (/\.(?:cjs|mjs|js)$/i.test(clean)) {
    return resolveNativeCodexBinFromNpmEntry(clean, { platform, arch, existsSyncFn });
  }
  if (/\.(cmd|bat)$/i.test(clean)) {
    const pathApi = path.win32;
    const name = pathApi.basename(clean, pathApi.extname(clean)).toLowerCase();
    if (name !== "codex") return "";
    const nodeEntry = resolveNodeEntryFromNpmCmdShim(clean, name);
    if (!nodeEntry) return "";
    return resolveNativeCodexBinFromNpmEntry(nodeEntry, { platform, arch, existsSyncFn });
  }
  return "";
}

/**
 * Return true when spawning a Node script through process.execPath requires ELECTRON_RUN_AS_NODE=1
 * to avoid launching a second Electron GUI instance that exits on the single-instance lock.
 */
export function shouldInjectElectronRunAsNode(execPath = process.execPath, versions = process.versions) {
  return Boolean(versions?.electron || /\bLocalMCP(?:\s+Helper)?(?:\.exe)?$/i.test(String(execPath || "")));
}

/**
 * Resolve a macOS Electron main app binary (`.../<App>.app/Contents/MacOS/<App>`) to its
 * bundled `LSUIElement=true` Helper binary so background Node child processes (and any
 * workers they spawn via `process.execPath`) never flash bouncing `exec` icons in the Dock.
 */
export function resolveElectronNodeExecPath(
  execPath = process.execPath,
  { platform = PLATFORM, existsSyncFn = existsSync } = {}
) {
  const raw = String(execPath || "").trim();
  if (!raw || platform !== "darwin") return raw;
  const m = raw.match(/^(.*\/[^/]+\.app)\/Contents\/MacOS\/([^/]+)$/);
  if (!m) return raw;
  const [, appBundle, binName] = m;
  if (/Helper$/i.test(binName)) return raw;
  const helperCandidates = [
    path.posix.join(appBundle, "Contents", "Frameworks", `${binName} Helper.app`, "Contents", "MacOS", `${binName} Helper`),
    path.posix.join(appBundle, "Contents", "Frameworks", "Electron Helper.app", "Contents", "MacOS", "Electron Helper"),
  ];
  for (const candidate of helperCandidates) {
    if (existsSyncFn(candidate)) return candidate;
  }
  return raw;
}

/**
 * Resolve a CLI binary and arguments into a shell-free spawn specification.
 */
export function resolveCliInvocation(
  bin,
  args = [],
  baseEnv = childEnvironment(),
  { platform = PLATFORM, arch = process.arch } = {}
) {
  const env = { ...buildSilentCliEnv(baseEnv), FORCE_COLOR: "0" };
  const nativeCodexBin = resolveNpmCodexNativeBin(bin, { platform, arch });
  if (nativeCodexBin) {
    return { bin: nativeCodexBin, args: [...args], env };
  }
  const needsElectronNode = shouldInjectElectronRunAsNode();
  const nodeExec = needsElectronNode ? resolveElectronNodeExecPath() : process.execPath;
  const electronNodeEnv = needsElectronNode ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env;
  if (/\.(?:cjs|mjs|js)$/i.test(bin)) {
    return { bin: nodeExec, args: [bin, ...args], env: electronNodeEnv };
  }
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const pathApi = path.win32;
    const name = pathApi.basename(bin, pathApi.extname(bin)).toLowerCase();
    const nodeEntry = resolveNodeEntryFromNpmCmdShim(bin, name);
    if (nodeEntry) {
      return { bin: nodeExec, args: [nodeEntry, ...args], env: electronNodeEnv };
    }
    if (name === "dsh") {
      const binDir = pathApi.dirname(bin);
      const hostExe = pathApi.resolve(binDir, "..", "..", "..", "..", "DeepSeek Harness.exe");
      const cliEntry = pathApi.resolve(
        binDir,
        "..",
        "..",
        "..",
        "app.asar",
        "dsh",
        "node_modules",
        "@deepseek-ai",
        "dsh-desktop-host",
        "lib",
        "cli.js"
      );
      if (existsSync(hostExe)) {
        return {
          bin: hostExe,
          args: ["--expose-internals", cliEntry, ...args],
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
        };
      }
    }
    const binStr = String(bin || "");
    if (/[\r\n\0"%!&|<>^]/.test(binStr)) {
      throw new Error("Windows batch executable path contains unsafe cmd.exe metacharacters.");
    }
    const safeArgs = (Array.isArray(args) ? args : []).map((rawArg) => {
      const s = String(rawArg ?? "");
      if (/[\r\n\0]/.test(s)) {
        throw new Error("Command arguments for Windows batch execution must not contain newlines or NUL bytes.");
      }
      if (/["%!&|<>^()]/.test(s)) {
        throw new Error(
          "Command arguments for Windows batch execution contain unsafe cmd.exe metacharacters."
        );
      }
      return s;
    });
    const comSpec = baseEnv?.ComSpec || baseEnv?.COMSPEC || process.env.ComSpec || "cmd.exe";
    return { bin: comSpec, args: ["/d", "/c", binStr, ...safeArgs], env };
  }
  return { bin, args, env };
}
