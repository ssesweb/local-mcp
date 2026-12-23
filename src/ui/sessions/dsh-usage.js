import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { decompressZstdSync, splitZstdFrames, streamZstdLines } from "../../core/zstd-utils.js";
import { forEachBufferLineStrict, streamStrictJsonLines } from "./io-cache.js";

const DEFAULT_MAX_DSH_SYNC_ZSTD_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_DSH_STREAM_ZSTD_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_DSH_STREAM_OUTPUT_BYTES = 512 * 1024 * 1024;
const NEEDLE_ASSISTANT_MSG = Buffer.from('"assistant/message"');
const NEEDLE_COMPACTION_SUMMARY = Buffer.from('"compaction/summary"');

function count(value) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, 0xffffffff) : 0;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function extractCompactDshEvent(event) {
  if (!event || typeof event !== "object") return null;
  if (event.type === "assistant/message" && typeof event.data?.message?.id === "string" && event.data.message.id) {
    return { type: event.type, time: event.time, data: { message: { id: event.data.message.id }, usage: event.data.usage } };
  }
  if (event.type === "compaction/summary") {
    return { type: event.type, time: event.time, data: { compactionId: event.data?.compactionId, usage: event.data?.usage } };
  }
  if (event.type === "assistant/message" && event.data?.usage && typeof event.data.usage === "object") {
    return { type: event.type, time: event.time, data: { usage: event.data.usage }, _dedupeKey: `content:${canonical(event)}` };
  }
  return null;
}

function parseDshLineBuffer(lineBuf, parsed) {
  if (lineBuf.indexOf(NEEDLE_ASSISTANT_MSG) === -1 && lineBuf.indexOf(NEEDLE_COMPACTION_SUMMARY) === -1) return;
  const line = lineBuf.toString("utf8");
  if (!line.trim()) return;
  try {
    const compact = extractCompactDshEvent(JSON.parse(line));
    if (compact) parsed.push(compact);
  } catch {}
}

export function collectDshUsage(entries, { includeRequests = false } = {}) {
  const seen = new Set();
  const bySession = Object.create(null);
  const requests = includeRequests ? new Map() : null;
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, requestCount: 0, inputTokenSemantics: 2 };
  for (const entry of entries || []) {
    const event = entry?.event;
    const data = event?.data;
    if (!data || !Number.isSafeInteger(event.time) || !["assistant/message", "compaction/summary"].includes(event.type)) continue;
    const usage = data.usage;
    if (!usage || typeof usage !== "object") continue;
    const values = {
      inputTokens: count(usage.inputTokens),
      outputTokens: count(usage.outputTokens),
      cacheReadTokens: count(usage.cacheReadTokens),
      cacheCreationTokens: count(usage.cacheWriteTokens),
    };
    values.totalTokens = values.inputTokens + values.outputTokens + values.cacheReadTokens + values.cacheCreationTokens;
    if (!values.totalTokens) continue;
    const compaction = event.type === "compaction/summary";
    const id = compaction ? data.compactionId : data.message?.id;
    if (compaction && (typeof id !== "string" || !id)) continue;
    const key = compaction
      ? `compaction:${id}`
      : typeof id === "string" && id
      ? `message:${id}`
      : typeof event._dedupeKey === "string" && event._dedupeKey
      ? event._dedupeKey
      : `content:${canonical(event)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (requests && typeof id === "string" && id) {
      requests.set(compaction ? `dsh:compaction:${id}` : `dsh:${id}`, { ...values, sessionId: String(entry.sessionId || "") });
    }
    const sessionId = String(entry.sessionId || "");
    const session = bySession[sessionId] ||= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, requestCount: 0, inputTokenSemantics: 2, usageVersion: 2, usageSource: "dsh-full-scan" };
    for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "totalTokens"]) {
      totals[field] += values[field];
      session[field] += values[field];
    }
    totals.requestCount++;
    session.requestCount++;
  }
  for (const session of Object.values(bySession)) {
    const input = session.inputTokens + session.cacheReadTokens + session.cacheCreationTokens;
    session.cacheHitRate = input ? session.cacheReadTokens / input : null;
  }
  const denominator = totals.inputTokens + totals.cacheReadTokens + totals.cacheCreationTokens;
  return { ...totals, cacheHitRate: denominator ? totals.cacheReadTokens / denominator : null, bySession, ...(requests ? { requests } : {}) };
}

function discoverDshFiles(root, observed, status, pathSignature) {
  const files = [];
  let walkOk = true;
  if (!status.available) return { files, walkOk };
  try {
    observed.set(root, pathSignature(statSync(root)));
    for (const project of readdirSync(root, { withFileTypes: true })) {
      if (project.isSymbolicLink()) { status.complete = false; walkOk = false; continue; }
      if (!project.isDirectory()) continue;
      const projectDir = path.join(root, project.name);
      observed.set(projectDir, pathSignature(statSync(projectDir)));
      for (const session of readdirSync(projectDir, { withFileTypes: true })) {
        if (session.isSymbolicLink()) { status.complete = false; walkOk = false; continue; }
        if (!session.isDirectory()) continue;
        const sessionDir = path.join(projectDir, session.name);
        observed.set(sessionDir, pathSignature(statSync(sessionDir)));
        for (const file of readdirSync(sessionDir, { withFileTypes: true })) {
          if (file.isSymbolicLink() && /^session\..*\.jsonl(?:\.zstd)?$/.test(file.name)) { status.complete = false; walkOk = false; continue; }
          if (!file.isFile() || !/^session\..*\.jsonl(?:\.zstd)?$/.test(file.name)) continue;
          files.push({
            filePath: path.join(sessionDir, file.name),
            fileName: file.name,
            sessionId: session.name,
          });
        }
      }
    }
  } catch {
    status.complete = false;
    walkOk = false;
  }
  return { files, walkOk };
}

function finalizeDshScan(usage, status, observed, activeFiles, cache, markIncomplete, pathSignature, walkOk) {
  for (const [target, signature] of observed) {
    try {
      if (pathSignature(statSync(target)) !== signature) {
        status.complete = false;
        if (activeFiles.has(target)) markIncomplete(target);
        cache?.delete(target);
      }
    } catch {
      status.complete = false;
      if (activeFiles.has(target)) markIncomplete(target);
      cache?.delete(target);
    }
  }
  if (cache && walkOk) {
    for (const key of cache.keys()) {
      if (!activeFiles.has(key)) cache.delete(key);
    }
  }
  const hasUsage = usage.requestCount > 0;
  return status.available && status.complete && hasUsage
    ? { ...usage, ...status }
    : { totalTokens: null, partialUsage: usage, ...status, complete: false, hasUsage };
}

export function scanDshUsage(homeDir, env = {}, options = {}) {
  const root = path.join(env.DSH_HOME || path.join(homeDir, ".dsh"), "sessions");
  const status = { available: existsSync(root), complete: true, files: 0, incompleteFiles: 0, scannedFiles: 0, reusedFiles: 0 };
  const cache = options.cache instanceof Map ? options.cache : null;
  const maxSyncZstdBytes = Number(options.maxSyncZstdBytes) > 0 ? Number(options.maxSyncZstdBytes) : DEFAULT_MAX_DSH_SYNC_ZSTD_BYTES;
  const activeFiles = new Set();
  const observed = new Map();
  const incomplete = new Set();
  const pathSignature = (stat) => `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  const markIncomplete = (filePath) => {
    status.complete = false;
    incomplete.add(filePath);
    status.incompleteFiles = incomplete.size;
  };
  const { files, walkOk } = discoverDshFiles(root, observed, status, pathSignature);

  function* entries() {
    for (const { filePath, fileName, sessionId } of files) {
      status.files++;
      activeFiles.add(filePath);
      try {
        const before = statSync(filePath);
        const signature = pathSignature(before);
        observed.set(filePath, signature);
        const cached = cache?.get(filePath);
        if (cached?.signature === signature) {
          const after = statSync(filePath);
          if (pathSignature(after) !== signature) {
            markIncomplete(filePath);
            cache.delete(filePath);
          } else if (cached.incomplete) {
            markIncomplete(filePath);
          }
          status.reusedFiles++;
          for (const event of cached.events) yield { sessionId, event };
          continue;
        }
        status.scannedFiles++;
        const parsed = [];
        let fileIncomplete = false;
        let changedDuringRead = false;
        if (fileName.endsWith(".zstd")) {
          if (before.size > maxSyncZstdBytes) {
            fileIncomplete = true;
          } else {
            const raw = readFileSync(filePath);
            const after = statSync(filePath);
            changedDuringRead = pathSignature(before) !== pathSignature(after);
            if (changedDuringRead) fileIncomplete = true;
            const frames = splitZstdFrames(raw);
            if (!frames.length || frames.at(-1)[1] !== raw.length) {
              fileIncomplete = true;
            }
            const decompressed = decompressZstdSync(raw);
            const scan = forEachBufferLineStrict(decompressed, (lineBuf) => parseDshLineBuffer(lineBuf, parsed));
            if (scan.hasTrailingFragment || scan.skippedLongLines > 0) fileIncomplete = true;
          }
        } else {
          const scan = streamStrictJsonLines(filePath, (lineBuf) => parseDshLineBuffer(lineBuf, parsed));
          const after = statSync(filePath);
          changedDuringRead = pathSignature(before) !== pathSignature(after);
          if (!scan.ok || changedDuringRead || scan.hasTrailingFragment || scan.skippedLongLines > 0) {
            fileIncomplete = true;
          }
        }
        if (fileIncomplete) markIncomplete(filePath);
        if (cache) {
          if (changedDuringRead) cache.delete(filePath);
          else cache.set(filePath, { signature, events: parsed, incomplete: fileIncomplete });
        }
        for (const event of parsed) yield { sessionId, event };
      } catch {
        markIncomplete(filePath);
        if (cache) {
          try {
            const afterSig = pathSignature(statSync(filePath));
            const beforeSig = observed.get(filePath);
            if (beforeSig && afterSig === beforeSig) {
              cache.set(filePath, { signature: beforeSig, events: [], incomplete: true });
            } else {
              cache.delete(filePath);
            }
          } catch {
            cache.delete(filePath);
          }
        }
      }
    }
  }

  const usage = collectDshUsage(entries(), options);
  return finalizeDshScan(usage, status, observed, activeFiles, cache, markIncomplete, pathSignature, walkOk);
}

export async function scanDshUsageAsync(homeDir, env = {}, options = {}) {
  const root = path.join(env.DSH_HOME || path.join(homeDir, ".dsh"), "sessions");
  const status = { available: existsSync(root), complete: true, files: 0, incompleteFiles: 0, scannedFiles: 0, reusedFiles: 0 };
  const cache = options.cache instanceof Map ? options.cache : null;
  const maxStreamZstdBytes = Number(options.maxStreamZstdBytes) > 0 ? Number(options.maxStreamZstdBytes) : DEFAULT_MAX_DSH_STREAM_ZSTD_BYTES;
  const maxOutputBytes = Number(options.maxStreamOutputBytes) > 0 ? Number(options.maxStreamOutputBytes) : DEFAULT_MAX_DSH_STREAM_OUTPUT_BYTES;
  const activeFiles = new Set();
  const observed = new Map();
  const incomplete = new Set();
  const pathSignature = (stat) => `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  const markIncomplete = (filePath) => {
    status.complete = false;
    incomplete.add(filePath);
    status.incompleteFiles = incomplete.size;
  };
  const { files, walkOk } = discoverDshFiles(root, observed, status, pathSignature);
  const allEntries = [];

  for (const { filePath, fileName, sessionId } of files) {
    status.files++;
    activeFiles.add(filePath);
    try {
      const before = statSync(filePath);
      const signature = pathSignature(before);
      observed.set(filePath, signature);
      const cached = cache?.get(filePath);
      if (cached?.signature === signature) {
        const after = statSync(filePath);
        if (pathSignature(after) !== signature) {
          markIncomplete(filePath);
          cache.delete(filePath);
        } else if (cached.incomplete) {
          markIncomplete(filePath);
        }
        status.reusedFiles++;
        for (const event of cached.events) allEntries.push({ sessionId, event });
        continue;
      }
      status.scannedFiles++;
      const parsed = [];
      let fileIncomplete = false;
      let changedDuringRead = false;
      if (fileName.endsWith(".zstd")) {
        if (before.size > maxStreamZstdBytes) {
          fileIncomplete = true;
        } else {
          const scan = await streamZstdLines(
            filePath,
            (lineBuf) => parseDshLineBuffer(lineBuf, parsed),
            { maxOutputBytes }
          );
          const after = statSync(filePath);
          changedDuringRead = pathSignature(before) !== pathSignature(after);
          if (changedDuringRead || scan.hasTrailingFragment || scan.skippedLongLines > 0) {
            fileIncomplete = true;
          }
        }
      } else {
        const scan = streamStrictJsonLines(filePath, (lineBuf) => parseDshLineBuffer(lineBuf, parsed));
        const after = statSync(filePath);
        changedDuringRead = pathSignature(before) !== pathSignature(after);
        if (!scan.ok || changedDuringRead || scan.hasTrailingFragment || scan.skippedLongLines > 0) {
          fileIncomplete = true;
        }
      }
      if (fileIncomplete) markIncomplete(filePath);
      if (cache) {
        if (changedDuringRead) cache.delete(filePath);
        else cache.set(filePath, { signature, events: parsed, incomplete: fileIncomplete });
      }
      for (const event of parsed) allEntries.push({ sessionId, event });
    } catch {
      markIncomplete(filePath);
      if (cache) {
        try {
          const afterSig = pathSignature(statSync(filePath));
          const beforeSig = observed.get(filePath);
          if (beforeSig && afterSig === beforeSig) {
            cache.set(filePath, { signature: beforeSig, events: [], incomplete: true });
          } else {
            cache.delete(filePath);
          }
        } catch {
          cache.delete(filePath);
        }
      }
    }
  }

  const usage = collectDshUsage(allEntries, options);
  return finalizeDshScan(usage, status, observed, activeFiles, cache, markIncomplete, pathSignature, walkOk);
}

export function mergeDshUsageSummary(base, usage) {
  const summary = {
    ...(base || { engine: "dsh", sessionCount: 0, sessionsWithUsage: 0 }),
    totalTokensObserved: usage?.complete ? Number(usage.totalTokens || 0) : null,
    usageCoverage: "retained_local_logs",
  };
  for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "cacheHitRate", "inputTokenSemantics", "requestCount"]) {
    if (usage?.complete) summary[field] = usage[field];
    else delete summary[field];
  }
  return summary;
}
