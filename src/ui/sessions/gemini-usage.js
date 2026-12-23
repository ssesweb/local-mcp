import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

function count(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : 0;
}

function statSignature(stat) {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

export function collectGeminiSessionUsage(data, fallbackId = "") {
  if (!data || typeof data !== "object") return null;
  const sessionId = String(data.sessionId || fallbackId || "");
  const msgs = Array.isArray(data.messages) ? data.messages : [];
  const usageByMessage = new Map();
  let model = "";
  let contextTokens = 0;

  for (const [messageIndex, m] of msgs.entries()) {
    if (!m || typeof m !== "object") continue;
    if (m.model) model = String(m.model);
    if (m.usageMetadata?.promptTokenCount) contextTokens = count(m.usageMetadata.promptTokenCount);
    if ((m.type === "gemini" || m.role === "assistant" || m.role === "model") && m.tokens && typeof m.tokens === "object") {
      const input = count(m.tokens.input);
      const cacheRead = count(m.tokens.cached);
      const output = count(m.tokens.output) + count(m.tokens.thoughts);
      if (input || cacheRead || output) {
        const freshInput = Math.max(0, input - cacheRead);
        usageByMessage.set(m.id ? String(m.id) : `index:${messageIndex}`, {
          inputTokens: freshInput,
          outputTokens: output,
          cacheReadTokens: cacheRead,
          cacheCreationTokens: 0,
        });
        if (input) contextTokens = input;
      }
    }
  }

  if (usageByMessage.size === 0) return null;
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
    requestCount: usageByMessage.size,
    inputTokenSemantics: 2,
    usageVersion: 2,
    usageSource: "gemini-full-scan",
  };
  for (const item of usageByMessage.values()) {
    totals.inputTokens += item.inputTokens;
    totals.outputTokens += item.outputTokens;
    totals.cacheReadTokens += item.cacheReadTokens;
    totals.totalTokens += item.inputTokens + item.outputTokens + item.cacheReadTokens;
  }
  const denominator = totals.inputTokens + totals.cacheReadTokens + totals.cacheCreationTokens;
  totals.cacheHitRate = denominator ? totals.cacheReadTokens / denominator : null;
  return { sessionId, model, contextTokens, totals };
}

export function scanGeminiUsage(homeDir, env = {}, options = {}) {
  const tmpRoot = path.join(env?.GEMINI_HOME || path.join(homeDir, ".gemini"), "tmp");
  const status = { available: existsSync(tmpRoot), complete: true, files: 0, incompleteFiles: 0, scannedFiles: 0, reusedFiles: 0 };
  const cache = options.cache instanceof Map ? options.cache : null;
  const activeFiles = new Set();
  const observed = new Map();
  const incompleteSet = new Set();
  const sessions = [];

  const markIncomplete = (filePath) => {
    status.complete = false;
    incompleteSet.add(filePath);
    status.incompleteFiles = incompleteSet.size;
  };

  const maxJsonBytes = Number(options.maxJsonBytes) > 0 ? Number(options.maxJsonBytes) : 128 * 1024 * 1024;
  let walkOk = true;
  if (status.available) {
    try {
      observed.set(tmpRoot, statSignature(statSync(tmpRoot)));
      for (const sub of readdirSync(tmpRoot, { withFileTypes: true })) {
        if (sub.isSymbolicLink()) { status.complete = false; walkOk = false; continue; }
        if (!sub.isDirectory()) continue;
        const chatsDir = path.join(tmpRoot, sub.name, "chats");
        if (!existsSync(chatsDir)) continue;
        observed.set(chatsDir, statSignature(statSync(chatsDir)));
        for (const file of readdirSync(chatsDir, { withFileTypes: true })) {
          if (file.isSymbolicLink()) { status.complete = false; walkOk = false; continue; }
          if (!file.isFile() || !file.name.endsWith(".json")) continue;
          const filePath = path.join(chatsDir, file.name);
          status.files += 1;
          activeFiles.add(filePath);
          try {
            const before = statSync(filePath);
            const signature = statSignature(before);
            observed.set(filePath, signature);
            const cached = cache?.get(filePath);
            if (cached?.signature === signature) {
              const after = statSync(filePath);
              if (statSignature(after) !== signature) {
                markIncomplete(filePath);
                cache.delete(filePath);
              } else if (cached.incomplete) {
                markIncomplete(filePath);
              }
              status.reusedFiles += 1;
              if (cached.parsed) sessions.push(cached.parsed);
              continue;
            }
            status.scannedFiles += 1;
            if (before.size > maxJsonBytes) {
              markIncomplete(filePath);
              cache?.set(filePath, { signature, parsed: null, incomplete: true });
              continue;
            }
            const raw = readFileSync(filePath, "utf8");
            const after = statSync(filePath);
            if (statSignature(before) !== statSignature(after)) {
              markIncomplete(filePath);
              cache?.delete(filePath);
              continue;
            }
            const data = JSON.parse(raw);
            const parsed = collectGeminiSessionUsage(data, file.name.replace(/\.json$/i, ""));
            const entry = parsed ? { ...parsed, mtimeMs: before.mtimeMs } : null;
            if (cache) cache.set(filePath, { signature, parsed: entry, incomplete: false });
            if (entry) sessions.push(entry);
          } catch {
            markIncomplete(filePath);
            if (cache) {
              try {
                const afterSig = statSignature(statSync(filePath));
                const beforeSig = observed.get(filePath);
                if (beforeSig && afterSig === beforeSig) {
                  cache.set(filePath, { signature: beforeSig, parsed: null, incomplete: true });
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
    } catch {
      status.complete = false;
      walkOk = false;
    }
  }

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

  const bySession = Object.create(null);
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
    requestCount: 0,
    inputTokenSemantics: 2,
  };
  let latestMtimeMs = -1;
  let latestModel = "";
  let latestContextTokens = 0;

  // Sort newest first so duplicate sessionIds keep latest snapshot and latestModel reflects newest session
  sessions.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  for (const s of sessions) {
    if (!s.sessionId || Object.hasOwn(bySession, s.sessionId)) continue;
    bySession[s.sessionId] = s.totals;
    for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "totalTokens", "requestCount"]) {
      totals[field] += s.totals[field];
    }
    if ((s.mtimeMs || 0) > latestMtimeMs) {
      latestMtimeMs = s.mtimeMs || 0;
      if (s.model) latestModel = s.model;
      if (s.contextTokens > 0) latestContextTokens = s.contextTokens;
    }
  }

  const denominator = totals.inputTokens + totals.cacheReadTokens + totals.cacheCreationTokens;
  const cacheHitRate = denominator ? totals.cacheReadTokens / denominator : null;
  const hasUsage = totals.requestCount > 0;
  const result = {
    ...totals,
    cacheHitRate,
    latestModel,
    latestContextTokens,
    latestUpdatedAt: latestMtimeMs > 0 ? new Date(latestMtimeMs).toISOString() : "",
    bySession,
  };
  return status.available && status.complete && hasUsage
    ? { ...result, ...status, hasUsage }
    : { totalTokens: null, partialUsage: result, ...status, complete: false, hasUsage };
}
