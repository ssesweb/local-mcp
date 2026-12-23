import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { streamStrictJsonLines } from "./io-cache.js";

function count(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function statSignature(stat) {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function resolveWorkBuddyRoots(homeDir, env = {}) {
  if (env.WORKBUDDY_CONFIG_DIR) {
    return [path.join(env.WORKBUDDY_CONFIG_DIR, "projects")];
  }
  const primary = path.join(homeDir, ".workbuddy", "projects");
  const secondary = path.join(homeDir, ".codebuddy", "projects");
  const existing = [primary, secondary].filter((dir) => existsSync(dir));
  return existing.length ? existing : [primary];
}

export function collectWorkBuddyUsage(entries, { includeRequests = false } = {}) {
  const seen = new Set();
  const bySession = Object.create(null);
  const requests = includeRequests ? new Map() : null;
  const result = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, requestCount: 0, inputTokenSemantics: 2 };
  for (const item of entries || []) {
    const event = item?.event;
    if (!event || event.role === "user" || typeof event.id !== "string" || !Number.isSafeInteger(event.timestamp)) continue;
    const sessionId = typeof item.parentSessionId === "string" ? item.parentSessionId : typeof event.sessionId === "string" ? event.sessionId : "unknown";
    const key = JSON.stringify([sessionId, event.id]);
    if (seen.has(key)) continue;
    const data = event.providerData || {};
    const raw = data.rawUsage;
    let input, output, cacheRead, cacheWrite;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      input = count(raw.prompt_tokens);
      output = count(raw.completion_tokens);
      cacheRead = Math.max(count(raw.prompt_cache_hit_tokens), count(raw.cache_read_input_tokens), count(raw.cached_tokens), count(raw.prompt_tokens_details?.cached_tokens));
      cacheWrite = Math.max(count(raw.cache_creation_input_tokens), count(raw.prompt_cache_write_tokens));
    } else if (event.type === "message" && event.role === "assistant" && data.usage && typeof data.usage === "object") {
      input = count(data.usage.inputTokens);
      output = count(data.usage.outputTokens);
      cacheRead = Array.isArray(data.usage.inputTokensDetails) ? data.usage.inputTokensDetails.reduce((sum, detail) => sum + count(detail?.cached_tokens), 0) : 0;
      cacheWrite = 0;
    } else continue;
    const fresh = Math.max(0, input - cacheRead - cacheWrite);
    const values = { inputTokens: fresh, outputTokens: output, cacheReadTokens: cacheRead, cacheCreationTokens: cacheWrite };
    for (const field of Object.keys(values)) values[field] = Math.min(values[field], 0xffffffff);
    const total = values.inputTokens + values.outputTokens + values.cacheReadTokens + values.cacheCreationTokens;
    if (!total) continue;
    seen.add(key);
    if (requests) requests.set(`workbuddy:${sessionId}:${event.id}`, { ...values, totalTokens: total });
    const session = bySession[sessionId] ||= {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 0,
      requestCount: 0,
      inputTokenSemantics: 2,
      usageVersion: 2,
      usageSource: "workbuddy-full-scan",
    };
    for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens"]) {
      result[field] += values[field];
      session[field] += values[field];
    }
    result.totalTokens += total;
    result.requestCount++;
    session.totalTokens += total;
    session.requestCount++;
  }
  for (const session of Object.values(bySession)) {
    const input = session.inputTokens + session.cacheReadTokens + session.cacheCreationTokens;
    session.cacheHitRate = input ? session.cacheReadTokens / input : null;
  }
  const denominator = result.inputTokens + result.cacheReadTokens + result.cacheCreationTokens;
  return { ...result, cacheHitRate: denominator ? result.cacheReadTokens / denominator : null, bySession, ...(requests ? { requests } : {}) };
}

export function scanWorkBuddyUsage(homeDir, env = {}, options = {}) {
  const roots = resolveWorkBuddyRoots(homeDir, env);
  const status = { available: roots.some((root) => existsSync(root)), complete: true, files: 0, incompleteFiles: 0, scannedFiles: 0, reusedFiles: 0 };
  const cache = options.cache instanceof Map ? options.cache : null;
  const activeFiles = new Set();
  const observed = new Map();
  const incompleteSet = new Set();
  const markIncomplete = (filePath) => {
    status.complete = false;
    incompleteSet.add(filePath);
    status.incompleteFiles = incompleteSet.size;
  };
  let walkOk = true;
  function* entries() {
    if (!status.available) return;
    for (const root of roots) {
      if (!existsSync(root)) continue;
      try {
        observed.set(root, statSignature(statSync(root)));
        for (const project of readdirSync(root, { withFileTypes: true })) {
          if (project.isSymbolicLink()) { status.complete = false; walkOk = false; continue; }
          if (!project.isDirectory()) continue;
          const projectDir = path.join(root, project.name);
          observed.set(projectDir, statSignature(statSync(projectDir)));
          const files = [];
          for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
            if (entry.isSymbolicLink()) { status.complete = false; walkOk = false; continue; }
            if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push({ filePath: path.join(projectDir, entry.name) });
            if (entry.isDirectory()) {
              const subDir = path.join(projectDir, entry.name, "subagents");
              if (existsSync(subDir)) {
                if (lstatSync(subDir).isSymbolicLink()) { status.complete = false; walkOk = false; continue; }
                observed.set(subDir, statSignature(statSync(subDir)));
                for (const sub of readdirSync(subDir, { withFileTypes: true })) {
                  if (sub.isSymbolicLink()) { status.complete = false; walkOk = false; continue; }
                  if (sub.isFile() && sub.name.endsWith(".jsonl")) files.push({ filePath: path.join(subDir, sub.name), parentSessionId: entry.name });
                }
              }
            }
          }
          for (const file of files) {
            status.files++;
            activeFiles.add(file.filePath);
            try {
              const before = statSync(file.filePath);
              const signature = statSignature(before);
              observed.set(file.filePath, signature);
              const cached = cache?.get(file.filePath);
              if (cached?.signature === signature) {
                const after = statSync(file.filePath);
                if (statSignature(after) !== signature) {
                  markIncomplete(file.filePath);
                  cache.delete(file.filePath);
                } else if (cached.incomplete) {
                  markIncomplete(file.filePath);
                }
                status.reusedFiles++;
                for (const event of cached.events) yield { parentSessionId: file.parentSessionId, event };
                continue;
              }
              status.scannedFiles++;
              const parsed = [];
              const scan = streamStrictJsonLines(file.filePath, (lineBuf) => {
                const line = lineBuf.toString("utf8");
                if (!line.trim()) return;
                try {
                  const event = JSON.parse(line);
                  if (event && event.role !== "user" && typeof event.id === "string" && Number.isSafeInteger(event.timestamp) && event.providerData) {
                    parsed.push({
                      id: event.id,
                      type: event.type,
                      role: event.role,
                      timestamp: event.timestamp,
                      sessionId: event.sessionId,
                      providerData: event.providerData,
                    });
                  }
                } catch {}
              });
              const after = statSync(file.filePath);
              const changedDuringRead = statSignature(before) !== statSignature(after);
              const fileIncomplete = !scan.ok || changedDuringRead || scan.hasTrailingFragment || scan.skippedLongLines > 0;
              if (fileIncomplete) markIncomplete(file.filePath);
              if (cache) {
                if (changedDuringRead) cache.delete(file.filePath);
                else cache.set(file.filePath, { signature, events: parsed, incomplete: fileIncomplete });
              }
              for (const event of parsed) yield { parentSessionId: file.parentSessionId, event };
            } catch {
              markIncomplete(file.filePath);
              cache?.delete(file.filePath);
            }
          }
        }
      } catch { status.complete = false; walkOk = false; }
    }
  }
  const usage = collectWorkBuddyUsage(entries(), options);
  for (const [target, signature] of observed) {
    try {
      if (statSignature(statSync(target)) !== signature) {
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
    ? { ...usage, ...status, hasUsage }
    : { totalTokens: null, partialUsage: usage, ...status, complete: false, hasUsage };
}
