import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isPathInside } from "./config.js";
import { probeSystemEverythingIpc, querySystemEverythingIpc } from "./everything-ipc.js";
import {
  enrichEntriesMetadata,
  extractStatMetadata,
  getRelativeDepth,
  matchesExtensions,
  matchesFileType,
  matchesTimeFilters,
  normalizeExtensions,
  normalizeFileType,
  parseNonNegativeInt,
  sortSearchEntries,
  windowsFileTimeToMs,
} from "./search-filters.js";

const execFileAsync = promisify(execFile);

export const EVERYTHING_VERSION = "1.4.1.1032";
export const EVERYTHING_EMBEDDED_INSTANCE = "LocalMCPIndex";
export const EVERYTHING_DEFAULT_PORT = 22083;

export const EVERYTHING_ASSETS = {
  x64: {
    url: "https://www.voidtools.com/Everything-1.4.1.1032.x64.zip",
    zipSha256: "698df475ec44e638f66f1b6a32d28fea613cec78d3b6310e6abe53431eeb940c",
    exeSha256: "f191f756996a14a11e5445fa7103d302efd510cf2fbf920e6c0c8ed51d512e36",
    archiveEntry: "Everything.exe",
  },
  arm64: {
    url: "https://www.voidtools.com/Everything-1.4.1.1032.ARM64.zip",
    zipSha256: "23dca1a64574bf30c9988bbaf5f1d201a0ec7ee9a15e12270ae92a52183cccc8",
    exeSha256: "",
    archiveEntry: "EverythingARM64.exe",
  },
};

export const EVERYTHING_LICENSE_TEXT = `Everything ${EVERYTHING_VERSION}

Copyright (c) 2026 voidtools

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

Perl-Compatible Regular Expressions
Copyright (c) 1997-2012 University of Cambridge (BSD 3-Clause License)
`;

let provisionPromise = null;
let serviceCheckCache = { checkedAt: 0, running: false };
let posixToolCache = null;

function sha256FileSync(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex").toLowerCase();
}

function isSubPath(rootDir, targetPath) {
  if (!rootDir || !targetPath) return false;
  if (process.platform === "win32") {
    const r = path.resolve(rootDir).toLowerCase();
    const t = path.resolve(targetPath).toLowerCase();
    return t === r || t.startsWith(r.endsWith("\\") ? r : `${r}\\`);
  }
  return isPathInside(rootDir, targetPath);
}

function relativeSubPath(rootDir, targetPath) {
  if (process.platform === "win32") {
    const r = path.resolve(rootDir);
    const t = path.resolve(targetPath);
    if (t.toLowerCase() === r.toLowerCase()) return "";
    const prefixLen = r.endsWith("\\") ? r.length : r.length + 1;
    if (t.toLowerCase().startsWith((r.endsWith("\\") ? r : `${r}\\`).toLowerCase())) {
      return t.slice(prefixLen).replaceAll("\\", "/");
    }
  }
  return path.relative(rootDir, targetPath).replaceAll("\\", "/");
}

function isTempPath(targetPath) {
  try {
    const tmp = os.tmpdir();
    if (tmp && isSubPath(tmp, targetPath)) return true;
  } catch {}
  if (process.platform === "darwin") {
    const norm = String(targetPath || "");
    if (norm.startsWith("/tmp/") || norm.startsWith("/private/tmp/") || norm.startsWith("/private/var/folders/") || norm.startsWith("/var/folders/")) {
      return true;
    }
  }
  return false;
}

function hasHiddenOrSkippedSegment(relPath, skipDirs, isDirectory = false) {
  const parts = relPath.split("/");
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    if (!seg) continue;
    if (seg.startsWith(".")) return true;
    if ((i < parts.length - 1 || isDirectory) && skipDirs.has(seg)) return true;
  }
  return false;
}

function readIniMap(iniPath) {
  const map = new Map();
  if (!iniPath || !existsSync(iniPath)) return map;
  try {
    const text = readFileSync(iniPath, "utf8").replace(/^\uFEFF/, "");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith(";") || line.startsWith("[")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      map.set(line.slice(0, eq).trim().toLowerCase(), line.slice(eq + 1).trim());
    }
  } catch {}
  return map;
}

function discoverLocalEverythingHttpUrl() {
  const explicit = String(process.env.EVERYTHING_HTTP_URL || "").trim();
  if (explicit) {
    try {
      const parsed = new URL(explicit);
      if (parsed.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) {
        return `${parsed.origin}/`;
      }
    } catch {}
  }

  const candidates = [];
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, "Everything", "Everything.ini"));
    candidates.push(path.join(process.env.APPDATA, "Everything", "Everything-1.5a.ini"));
  }
  if (process.env.ProgramFiles) {
    candidates.push(path.join(process.env.ProgramFiles, "Everything", "Everything.ini"));
    candidates.push(path.join(process.env.ProgramFiles, "Everything 1.5a", "Everything-1.5a.ini"));
  }
  if (process.env["ProgramFiles(x86)"]) {
    candidates.push(path.join(process.env["ProgramFiles(x86)"], "Everything", "Everything.ini"));
  }

  for (const iniPath of candidates) {
    const values = readIniMap(iniPath);
    if (values.get("http_server_enabled") !== "1") continue;
    const port = Number(values.get("http_server_port") || "80");
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return `http://127.0.0.1:${port}/`;
    }
  }
  return "";
}

async function fetchJsonWithTimeout(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function probeEverythingHttp(baseUrl, timeoutMs = 900) {
  const data = await fetchJsonWithTimeout(`${baseUrl}?search=&offset=0&count=1&json=1`, timeoutMs);
  if (!data || typeof data !== "object") return { alive: false, total: 0 };
  return { alive: true, total: Number(data.totalResults) || 0 };
}

function isEverythingServiceRunning() {
  if (process.platform !== "win32") return false;
  const now = Date.now();
  if (now - serviceCheckCache.checkedAt < 60000) {
    return serviceCheckCache.running;
  }
  let running = false;
  try {
    const out = execFileSync("sc.exe", ["query", "Everything"], {
      encoding: "utf8",
      timeout: 2500,
      windowsHide: true,
    });
    running = /RUNNING/i.test(out);
  } catch {
    running = false;
  }
  serviceCheckCache = { checkedAt: now, running };
  return running;
}

export function resolveBundledEverythingExe(artifactDir = "") {
  if (process.platform !== "win32") return "";
  const explicit = String(process.env.LOCAL_MCP_EVERYTHING_BIN || "").trim();
  if (explicit && existsSync(explicit)) return explicit;

  const binDir = String(process.env.LOCAL_MCP_BIN_DIR || "").trim();
  const execResourcesBin = path.join(path.dirname(process.execPath), "resources", "bin", "Everything.exe");
  const managedBin = artifactDir ? path.join(artifactDir, "bin", "Everything.exe") : "";

  for (const candidate of [
    binDir ? path.join(binDir, "Everything.exe") : "",
    execResourcesBin,
    managedBin,
  ]) {
    if (!candidate || !existsSync(candidate)) continue;
    try {
      if (statSync(candidate).size > 200 * 1024) return candidate;
    } catch {}
  }
  return "";
}

export async function ensureManagedEverythingBinary(artifactDir) {
  if (process.platform !== "win32" || !artifactDir) return "";
  const existing = resolveBundledEverythingExe(artifactDir);
  if (existing) return existing;
  if (process.env.LOCAL_MCP_NO_AUTO_DOWNLOAD === "1") return "";

  if (provisionPromise) return provisionPromise;
  provisionPromise = (async () => {
    const archKey = process.arch === "arm64" ? "arm64" : "x64";
    const asset = EVERYTHING_ASSETS[archKey];
    const destDir = path.join(artifactDir, "bin");
    const destExe = path.join(destDir, "Everything.exe");
    const tmpDir = path.join(destDir, `_everything_dl_${process.pid}_${Date.now()}`);
    const zipPath = path.join(tmpDir, "everything.zip");

    mkdirSync(tmpDir, { recursive: true });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(asset.url, { redirect: "follow", signal: controller.signal });
      if (!response.ok) return "";
      const buf = Buffer.from(await response.arrayBuffer());
      const zipHash = createHash("sha256").update(buf).digest("hex").toLowerCase();
      if (asset.zipSha256 && zipHash !== asset.zipSha256) {
        return "";
      }
      writeFileSync(zipPath, buf);
      execFileSync("tar.exe", ["-xf", zipPath, "-C", tmpDir], {
        timeout: 15000,
        windowsHide: true,
      });
      const extracted = path.join(tmpDir, asset.archiveEntry);
      if (!existsSync(extracted)) return "";
      if (asset.exeSha256 && sha256FileSync(extracted) !== asset.exeSha256) {
        return "";
      }
      mkdirSync(destDir, { recursive: true });
      copyFileSync(extracted, destExe);
      writeFileSync(path.join(destDir, "everything-LICENSE.txt"), EVERYTHING_LICENSE_TEXT, "utf8");
      return destExe;
    } catch {
      return "";
    } finally {
      clearTimeout(timer);
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
      provisionPromise = null;
    }
  })();

  return provisionPromise;
}

function computeEmbeddedFolderScopes(allowedRoots = []) {
  const systemDrive = String(process.env.SystemDrive || "C:").toUpperCase();
  const systemRootNorm = `${systemDrive}\\`;
  const scopes = new Set();
  const home = os.homedir();
  if (home && existsSync(home)) scopes.add(path.resolve(home));

  for (const raw of allowedRoots) {
    if (!raw || !existsSync(raw)) continue;
    const resolved = path.resolve(raw);
    if (resolved.toUpperCase() === systemRootNorm) continue;
    scopes.add(resolved);
  }

  const sorted = Array.from(scopes).sort((a, b) => a.length - b.length);
  const deduped = [];
  for (const candidate of sorted) {
    if (deduped.some((parent) => isPathInside(parent, candidate))) continue;
    deduped.push(candidate);
  }
  return deduped;
}

function findSeedEverythingDb() {
  const candidates = [];
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, "Everything", "Everything.db"));
  }
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, "Everything", "Everything.db"));
  }
  for (const p of candidates) {
    try {
      if (existsSync(p) && statSync(p).size > 0) return p;
    } catch {}
  }
  return "";
}

function isRootCoveredByEmbedded(rootDir, meta) {
  if (!meta) return false;
  if (meta.serviceRunning) return /^[a-zA-Z]:\\/.test(rootDir);
  if (!Array.isArray(meta.folders) || meta.folders.length === 0) return false;
  return meta.folders.some((folder) => isSubPath(folder, rootDir));
}

function resolvePersistentEverythingDir(artifactDir = "") {
  if (process.env.LOCAL_MCP_EVERYTHING_RUNTIME_DIR) {
    return path.resolve(process.env.LOCAL_MCP_EVERYTHING_RUNTIME_DIR);
  }
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  if (localAppData) {
    return path.join(localAppData, "local-mcp", "everything");
  }
  return path.join(artifactDir || os.tmpdir(), "everything");
}

async function ensureEmbeddedEverythingServer({ artifactDir, allowedRoots }) {
  if (process.env.LOCAL_MCP_FORCE_FAST_SEARCH !== "1") {
    if (process.env.CI || (artifactDir && isTempPath(artifactDir))) {
      return null;
    }
  }
  const port = Number(process.env.LOCAL_MCP_EVERYTHING_PORT) || EVERYTHING_DEFAULT_PORT;
  const baseUrl = `http://127.0.0.1:${port}/`;
  const serverDir = resolvePersistentEverythingDir(artifactDir);
  const metaPath = path.join(serverDir, "scope-meta.json");

  const readMeta = () => {
    try {
      return existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : null;
    } catch {
      return null;
    }
  };

  const initialProbe = await probeEverythingHttp(baseUrl, 600);
  if (initialProbe.alive && initialProbe.total > 0) {
    return { baseUrl, meta: readMeta() || { serviceRunning: isEverythingServiceRunning(), folders: computeEmbeddedFolderScopes(allowedRoots) } };
  }

  let exePath = resolveBundledEverythingExe(artifactDir);
  if (!exePath) {
    exePath = await ensureManagedEverythingBinary(artifactDir);
  }
  if (!exePath) return null;

  mkdirSync(serverDir, { recursive: true });
  const localExePath = path.join(serverDir, "Everything.exe");
  try {
    if (!existsSync(localExePath) || statSync(localExePath).size !== statSync(exePath).size) {
      copyFileSync(exePath, localExePath);
    }
  } catch {}
  const runExe = existsSync(localExePath) ? localExePath : exePath;

  const serviceRunning = isEverythingServiceRunning();
  const folders = computeEmbeddedFolderScopes(allowedRoots);
  const meta = { serviceRunning, folders, port, updatedAt: new Date().toISOString() };

  if (!initialProbe.alive) {
    writeFileSync(
      path.join(serverDir, "Everything.ini"),
      "[Everything]\napp_data=0\nrun_as_admin=0\nallow_http_server=1\n",
      "utf8"
    );

    const instanceIni = path.join(serverDir, `Everything-${EVERYTHING_EMBEDDED_INSTANCE}.ini`);
    const dbPath = path.join(serverDir, `Everything-${EVERYTHING_EMBEDDED_INSTANCE}.db`);

    const iniLines = [
      "[Everything]",
      "app_data=0",
      "run_as_admin=0",
      "show_tray_icon=0",
      "allow_http_server=1",
      "http_server_enabled=1",
      "http_server_bindings=127.0.0.1",
      `http_server_port=${port}`,
      "http_server_allow_file_download=0",
      "auto_include_fixed_volumes=1",
    ];
    if (!serviceRunning && folders.length > 0) {
      const escaped = folders.map((f) => `"${f.replaceAll("\\", "\\\\")}"`).join(",");
      iniLines.push(`folders=${escaped}`);
    }
    writeFileSync(instanceIni, `${iniLines.join("\n")}\n`, "utf8");
    writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");

    if (!existsSync(dbPath)) {
      const seedDb = findSeedEverythingDb();
      if (seedDb) {
        try {
          copyFileSync(seedDb, dbPath);
        } catch {}
      }
    }

    try {
      // Launch via Start-Process (bInheritHandles=FALSE) so Everything never holds parent Node stdio pipes open
      const launchArgs = [
        "-instance",
        EVERYTHING_EMBEDDED_INSTANCE,
        "-startup",
        "-config",
        instanceIni,
        "-db",
        dbPath,
      ];
      execFileSync(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          "$argList = $env:__MCP_EV_ARGS | ConvertFrom-Json; Start-Process -FilePath $env:__MCP_EV_EXE -ArgumentList $argList -WorkingDirectory $env:__MCP_EV_DIR -WindowStyle Hidden",
        ],
        {
          timeout: 6000,
          windowsHide: true,
          stdio: "ignore",
          env: {
            ...process.env,
            __MCP_EV_EXE: runExe,
            __MCP_EV_DIR: serverDir,
            __MCP_EV_ARGS: JSON.stringify(launchArgs),
          },
        }
      );
    } catch {
      return null;
    }
  }

  const deadline = Date.now() + 2200;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 220));
    const probe = await probeEverythingHttp(baseUrl, 700);
    if (probe.alive && probe.total > 0) {
      return { baseUrl, meta };
    }
  }
  return null;
}

export function buildEverythingSearchQuery(rootDir, rawPattern, options = {}) {
  const rootPrefix = rootDir.endsWith("\\") ? rootDir : `${rootDir}\\`;
  const fileType = normalizeFileType(options?.fileType);
  const extensions = normalizeExtensions(options?.extensions);

  const parts = [`"${rootPrefix}"`];
  if (fileType === "file") {
    parts.push("file:");
  } else if (fileType === "dir") {
    parts.push("folder:");
  }
  parts.push(
    "!\\node_modules\\",
    "!\\.git\\",
    "!\\dist\\",
    "!\\build\\",
    "!\\.next\\",
    "!\\__pycache__\\"
  );

  if (extensions.length > 0 && fileType !== "dir") {
    const simpleExts = [];
    let allPushable = true;
    for (const ext of extensions) {
      const tail = ext.includes(".") ? ext.split(".").pop() : ext;
      if (tail && /^[a-z0-9_-]+$/i.test(tail)) {
        if (!simpleExts.includes(tail)) simpleExts.push(tail);
      } else {
        allPushable = false;
        break;
      }
    }
    if (allPushable && simpleExts.length > 0) {
      parts.push(`ext:${simpleExts.join(";")}`);
    }
  }

  const pattern = String(rawPattern || "").replaceAll("\\", "/").trim();
  if (!pattern || pattern === "*" || pattern === "**" || pattern === "**/*") {
    return parts.join(" ");
  }

  if (!/[*?]/.test(pattern)) {
    const clean = pattern.replaceAll('"', "");
    if (clean) parts.push(`path:"${clean}"`);
    return parts.join(" ");
  }

  const baseSeg = pattern.split("/").pop() || "";
  if (baseSeg && baseSeg !== "*" && baseSeg !== "**" && !baseSeg.includes('"')) {
    parts.push(`"${baseSeg}"`);
  }
  return parts.join(" ");
}

function mapSortByToEverythingParam(sortBy) {
  if (sortBy === "mtime") return "date_modified";
  if (sortBy === "ctime") return "date_created";
  if (sortBy === "size") return "size";
  if (sortBy === "name") return "name";
  return "";
}

async function searchViaEverything({
  rootDir,
  pattern,
  fileType = "file",
  extensions = [],
  sortBy = "name",
  sortOrder = "asc",
  fetchLimit,
  artifactDir,
  allowedRoots,
}) {
  let baseUrl = discoverLocalEverythingHttpUrl();
  let useLocalHttp = false;
  if (baseUrl) {
    const probe = await probeEverythingHttp(baseUrl, 700);
    if (probe.alive && probe.total > 0) {
      useLocalHttp = true;
    } else {
      baseUrl = "";
    }
  }

  const query = buildEverythingSearchQuery(rootDir, pattern, { fileType, extensions });

  if (!useLocalHttp) {
    const ipcResult = await querySystemEverythingIpc({
      query,
      maxResults: fetchLimit,
      fileType,
      baseDir: resolvePersistentEverythingDir(artifactDir),
    });
    if (ipcResult) return ipcResult;

    const embedded = await ensureEmbeddedEverythingServer({ artifactDir, allowedRoots });
    if (!embedded) return null;
    if (!isRootCoveredByEmbedded(rootDir, embedded.meta)) {
      return null;
    }
    baseUrl = embedded.baseUrl;
  }

  const params = new URLSearchParams({
    search: query,
    offset: "0",
    count: String(fetchLimit),
    json: "1",
    path_column: "1",
    size_column: "1",
    date_modified_column: "1",
    date_created_column: "1",
  });
  const evSort = mapSortByToEverythingParam(sortBy);
  if (evSort) {
    params.set("sort", evSort);
    params.set("ascending", sortOrder === "desc" ? "0" : "1");
  }
  const payload = await fetchJsonWithTimeout(`${baseUrl}?${params.toString()}`, 3500);
  if (!payload || !Array.isArray(payload.results)) return null;

  const items = [];
  for (const item of payload.results) {
    if (!item) continue;
    const isDirectory = item.type === "folder";
    if (!matchesFileType(isDirectory, fileType)) continue;
    const name = String(item.name || "");
    const parent = String(item.path || "");
    if (!name) continue;
    const fullPath = parent ? path.join(parent, name) : name;
    items.push({
      fullPath,
      isDirectory,
      mtimeMs: windowsFileTimeToMs(item.date_modified),
      birthtimeMs: windowsFileTimeToMs(item.date_created),
      size: isDirectory ? 0 : parseNonNegativeInt(item.size),
    });
  }

  return {
    engine: "everything",
    paths: items.map((entry) => entry.fullPath),
    items,
    rawTotal: Number(payload.totalResults) || payload.results.length,
    rawFetchedCount: payload.results.length,
    authoritativeZero: true,
    engineSortedBy: evSort ? sortBy : null,
  };
}

function formatMdfindIso(ms, roundUp = false) {
  const secMs = roundUp ? Math.ceil(ms / 1000) * 1000 : Math.floor(ms / 1000) * 1000;
  return new Date(secMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function extractPatternMdfindClause(rawPattern) {
  const pattern = String(rawPattern || "").replaceAll("\\", "/").trim();
  if (!pattern || pattern === "*" || pattern === "**" || pattern === "**/*") {
    return null;
  }
  const sanitize = (s) => s.replace(/["\\]/g, "");

  if (!/[*?]/.test(pattern)) {
    const base = sanitize(pattern.split("/").pop() || pattern);
    if (!base) return null;
    const hasExt = base.includes(".") && !base.startsWith(".");
    return {
      predicate: `kMDItemFSName == "*${base}*"c`,
      authoritativeZero: !pattern.includes("/") && hasExt,
    };
  }

  const base = sanitize(pattern.split("/").pop() || "");
  if (!base || base === "*" || base === "**" || base.includes("?")) {
    return null;
  }
  return {
    predicate: `kMDItemFSName == "${base}"c`,
    authoritativeZero: !pattern.includes("/") || pattern.startsWith("**/"),
  };
}

export function extractMdfindSpec(rawPattern, options = {}) {
  const patternSpec = extractPatternMdfindClause(rawPattern);
  const extensions = normalizeExtensions(options?.extensions);
  const hasExplicitFileType = options?.fileType !== undefined && options?.fileType !== null && options?.fileType !== "";
  const fileType = normalizeFileType(options?.fileType);
  const modifiedAfterMs = Number.isFinite(options?.modifiedAfterMs) ? options.modifiedAfterMs : null;
  const modifiedBeforeMs = Number.isFinite(options?.modifiedBeforeMs) ? options.modifiedBeforeMs : null;
  const createdAfterMs = Number.isFinite(options?.createdAfterMs) ? options.createdAfterMs : null;
  const createdBeforeMs = Number.isFinite(options?.createdBeforeMs) ? options.createdBeforeMs : null;
  const hasTimeFilter = modifiedAfterMs !== null
    || modifiedBeforeMs !== null
    || createdAfterMs !== null
    || createdBeforeMs !== null;

  const hasExtendedOptions = extensions.length > 0
    || (hasExplicitFileType && fileType !== "file")
    || hasTimeFilter;

  if (!hasExtendedOptions) {
    return patternSpec;
  }

  const clauses = [];
  let authoritativeZero = patternSpec ? patternSpec.authoritativeZero : true;

  if (patternSpec) {
    clauses.push(patternSpec.predicate);
  }
  if (extensions.length > 0) {
    const sanitize = (s) => s.replace(/["\\]/g, "");
    const extClauses = extensions
      .map((ext) => sanitize(ext))
      .filter(Boolean)
      .map((ext) => `kMDItemFSName == "*.${ext}"c`);
    if (extClauses.length === 1) {
      clauses.push(extClauses[0]);
    } else if (extClauses.length > 1) {
      clauses.push(`(${extClauses.join(" || ")})`);
    }
  }
  if (fileType === "dir") {
    clauses.push('kMDItemContentType == "public.folder"');
    authoritativeZero = false;
  } else if (fileType === "any") {
    authoritativeZero = false;
  } else if (hasExplicitFileType) {
    clauses.push('kMDItemContentType != "public.folder"');
  }

  if (modifiedAfterMs !== null) {
    clauses.push(`kMDItemFSContentChangeDate >= $time.iso(${formatMdfindIso(modifiedAfterMs, false)})`);
    authoritativeZero = false;
  }
  if (modifiedBeforeMs !== null) {
    clauses.push(`kMDItemFSContentChangeDate <= $time.iso(${formatMdfindIso(modifiedBeforeMs, true)})`);
    authoritativeZero = false;
  }
  if (createdAfterMs !== null) {
    clauses.push(`kMDItemFSCreationDate >= $time.iso(${formatMdfindIso(createdAfterMs, false)})`);
    authoritativeZero = false;
  }
  if (createdBeforeMs !== null) {
    clauses.push(`kMDItemFSCreationDate <= $time.iso(${formatMdfindIso(createdBeforeMs, true)})`);
    authoritativeZero = false;
  }

  if (clauses.length === 0) return null;
  return {
    predicate: clauses.join(" && "),
    authoritativeZero,
  };
}

async function searchViaMdfind({
  rootDir,
  pattern,
  fileType = "file",
  extensions = [],
  modifiedAfterMs = null,
  modifiedBeforeMs = null,
  createdAfterMs = null,
  createdBeforeMs = null,
  fetchLimit,
}) {
  const mdfindBin = "/usr/bin/mdfind";
  if (!existsSync(mdfindBin)) return null;
  const spec = extractMdfindSpec(pattern, {
    fileType,
    extensions,
    modifiedAfterMs,
    modifiedBeforeMs,
    createdAfterMs,
    createdBeforeMs,
  });
  if (!spec) return null;

  try {
    const { stdout } = await execFileAsync(mdfindBin, ["-onlyin", rootDir, spec.predicate], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 4000,
    });
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    const items = [];
    let inspectedLines = 0;
    for (const line of lines) {
      if (items.length >= fetchLimit) break;
      inspectedLines += 1;
      try {
        const info = statSync(line);
        const meta = extractStatMetadata(info);
        if (!matchesFileType(meta.isDirectory, fileType)) continue;
        items.push({ fullPath: line, ...meta });
      } catch {}
    }
    return {
      engine: "mdfind",
      paths: items.map((entry) => entry.fullPath),
      items,
      rawTotal: lines.length,
      rawFetchedCount: inspectedLines,
      authoritativeZero: spec.authoritativeZero,
      engineSortedBy: null,
    };
  } catch {
    return null;
  }
}

function detectLinuxLocateBin() {
  if (posixToolCache !== null) return posixToolCache;
  for (const bin of ["/usr/bin/plocate", "/bin/plocate", "/usr/local/bin/plocate", "/usr/bin/locate"]) {
    if (existsSync(bin)) {
      posixToolCache = bin;
      return bin;
    }
  }
  posixToolCache = "";
  return "";
}

export async function searchViaLocate({ rootDir, fileType = "file", fetchLimit, bin = detectLinuxLocateBin() }) {
  if (!bin) return null;
  const prefix = rootDir.endsWith("/") ? rootDir : `${rootDir}/`;
  try {
    // Ask for one extra row so truncation is detectable: locate filters by
    // path prefix only, while pattern/extension/time filters run afterwards.
    // Without the extra row a capped result looked complete (rawTotal equaled
    // the fetched count) and matches past the cap were silently lost.
    const { stdout } = await execFileAsync(bin, ["-i", "-l", String(fetchLimit + 1), "--", prefix], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 4000,
    });
    const allLines = stdout.split(/\r?\n/).filter(Boolean);
    const lines = allLines.slice(0, fetchLimit);
    const items = [];
    for (const line of lines) {
      if (!isPathInside(rootDir, line)) continue;
      try {
        const info = statSync(line);
        const meta = extractStatMetadata(info);
        if (!matchesFileType(meta.isDirectory, fileType)) continue;
        items.push({ fullPath: line, ...meta });
      } catch {}
    }
    return {
      engine: path.basename(bin),
      paths: items.map((entry) => entry.fullPath),
      items,
      rawTotal: allLines.length,
      rawFetchedCount: lines.length,
      authoritativeZero: false,
      engineSortedBy: null,
    };
  } catch {
    return null;
  }
}

export async function fastSearchCandidateFiles({
  rootDir,
  pattern,
  includeHidden = false,
  maxResults = 50,
  forContentScan = false,
  fileType = "file",
  extensions = [],
  modifiedAfterMs = null,
  modifiedBeforeMs = null,
  createdAfterMs = null,
  createdBeforeMs = null,
  maxDepth = null,
  sortBy = "name",
  sortOrder = "asc",
  needsFullSort = false,
  assertPublicPath,
  matchesFilePattern,
  skipDirs,
  artifactDir = "",
  allowedRoots = [],
}) {
  if (process.env.LOCAL_MCP_DISABLE_FAST_SEARCH === "1") return null;
  if (includeHidden) return null;
  if (process.env.LOCAL_MCP_FORCE_FAST_SEARCH !== "1" && isTempPath(rootDir)) return null;
  if (maxDepth !== null && maxDepth <= 2 && process.env.LOCAL_MCP_FORCE_FAST_SEARCH !== "1") {
    return null;
  }

  const normalizedFileType = normalizeFileType(fileType);
  const normalizedExtensions = normalizeExtensions(extensions);
  const hasTimeFilter = modifiedAfterMs !== null
    || modifiedBeforeMs !== null
    || createdAfterMs !== null
    || createdBeforeMs !== null;
  const timeFilters = {
    hasTimeFilter,
    modifiedAfterMs,
    modifiedBeforeMs,
    createdAfterMs,
    createdBeforeMs,
  };
  const needsStatBeforeSlice = hasTimeFilter
    || sortBy === "mtime"
    || sortBy === "ctime"
    || sortBy === "size";

  const fetchLimit = forContentScan
    ? 4000
    : (needsFullSort || hasTimeFilter || maxDepth !== null)
      ? Math.min(Math.max(maxResults * 20, 2000), 5000)
      : Math.min(Math.max(maxResults * 6, 300), 3000);

  let raw = null;
  if (process.platform === "win32") {
    raw = await searchViaEverything({
      rootDir,
      pattern,
      fileType: normalizedFileType,
      extensions: normalizedExtensions,
      sortBy,
      sortOrder,
      fetchLimit,
      artifactDir,
      allowedRoots,
    });
  } else if (process.platform === "darwin") {
    raw = await searchViaMdfind({
      rootDir,
      pattern,
      fileType: normalizedFileType,
      extensions: normalizedExtensions,
      modifiedAfterMs,
      modifiedBeforeMs,
      createdAfterMs,
      createdBeforeMs,
      fetchLimit,
    });
  } else if (process.platform === "linux") {
    raw = await searchViaLocate({ rootDir, fileType: normalizedFileType, fetchLimit });
  }
  if (!raw) return null;

  const rawItems = Array.isArray(raw.items)
    ? raw.items
    : (raw.paths || []).map((fullPath) => ({
        fullPath,
        isDirectory: normalizedFileType === "dir",
        mtimeMs: null,
        birthtimeMs: null,
        size: normalizedFileType === "dir" ? 0 : null,
      }));

  const rawFetchedCount = Number.isFinite(raw.rawFetchedCount) ? raw.rawFetchedCount : rawItems.length;
  const rawWasTruncated = raw.rawTotal > rawFetchedCount;
  if (forContentScan && rawWasTruncated) {
    return null;
  }
  if (rawWasTruncated) {
    const hasUnpushedFilter = maxDepth !== null
      || (raw.engine === "everything" && hasTimeFilter)
      || (raw.engine !== "everything" && raw.engine !== "mdfind" && (hasTimeFilter || normalizedExtensions.length > 0 || Boolean(pattern)));
    const sortUnreliable = needsFullSort && (
      raw.engineSortedBy !== sortBy
      || (sortBy === "ctime" && rawItems.some((item) => !Number.isFinite(item.birthtimeMs)))
    );
    if (hasUnpushedFilter || sortUnreliable) {
      return null;
    }
  }

  let candidates = [];
  let truncated = false;

  for (const item of rawItems) {
    const candidatePath = item.fullPath;
    if (!isSubPath(rootDir, candidatePath)) continue;
    const relPath = relativeSubPath(rootDir, candidatePath);
    if (!relPath || relPath.startsWith("..")) continue;
    if (maxDepth !== null && getRelativeDepth(relPath) > maxDepth) continue;
    if (!matchesFileType(item.isDirectory, normalizedFileType)) continue;
    if (hasHiddenOrSkippedSegment(relPath, skipDirs, item.isDirectory)) continue;
    try {
      assertPublicPath(candidatePath);
    } catch {
      continue;
    }
    const fileName = path.basename(candidatePath);
    if (!matchesFilePattern(relPath, fileName, pattern)) continue;
    if (!matchesExtensions(fileName, normalizedExtensions)) continue;

    if (!forContentScan && !needsFullSort && !hasTimeFilter && candidates.length >= maxResults) {
      truncated = true;
      break;
    }
    candidates.push({
      path: relPath,
      fullPath: candidatePath,
      isDirectory: Boolean(item.isDirectory),
      mtimeMs: item.mtimeMs ?? null,
      birthtimeMs: item.birthtimeMs ?? null,
      size: item.size ?? null,
    });
  }

  if (needsStatBeforeSlice && candidates.length > 0) {
    candidates = await enrichEntriesMetadata(candidates, { concurrency: 16 });
    if (hasTimeFilter) {
      candidates = candidates.filter((entry) => matchesTimeFilters(entry, timeFilters));
    }
  }

  candidates = sortSearchEntries(candidates, { sortBy, sortOrder, pattern });

  if (!forContentScan && candidates.length > maxResults) {
    truncated = true;
    candidates = candidates.slice(0, maxResults);
  }

  if (!forContentScan && !truncated && rawWasTruncated && candidates.length >= maxResults) {
    truncated = true;
  }

  if (!forContentScan && !needsStatBeforeSlice && candidates.length > 0) {
    candidates = await enrichEntriesMetadata(candidates, { concurrency: 16 });
  }

  return {
    engine: raw.engine,
    matches: candidates,
    truncated,
    authoritativeZero: Boolean(raw.authoritativeZero && !hasTimeFilter && maxDepth === null),
  };
}

export function warmFastSearchIndex({ artifactDir = "", allowedRoots = [] } = {}) {
  if (process.platform !== "win32" || !artifactDir) return;
  if (process.env.LOCAL_MCP_DISABLE_FAST_SEARCH === "1") return;
  if (process.env.NODE_TEST_CONTEXT || process.env.CI || isTempPath(artifactDir)) return;
  setTimeout(async () => {
    const localHttp = discoverLocalEverythingHttpUrl();
    if (localHttp) return;
    if (await probeSystemEverythingIpc(resolvePersistentEverythingDir(artifactDir))) return;
    void ensureEmbeddedEverythingServer({ artifactDir, allowedRoots }).catch(() => {});
  }, 800).unref?.();
}
