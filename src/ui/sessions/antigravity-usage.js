import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { streamJsonLines } from "./io-cache.js";

function childDirectories(parent, errors) {
  if (!existsSync(parent)) return [];
  try {
    return readdirSync(parent, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    errors.push(parent);
    return [];
  }
}

function usageRoots(homeDir, errors, env) {
  const gemini = path.join(homeDir, ".gemini");
  const roots = ["antigravity-cli", "antigravity", "antigravity-ide", "antigravity-acp"].map((name) => path.join(gemini, name, "brain"));
  const profiles = path.join(homeDir, ".cc-switch", "agy");
  for (const profile of childDirectories(profiles, errors)) roots.push(path.join(profiles, profile, "antigravity-cli", "brain"));
  const t3Homes = new Set([env?.T3CODE_HOME, path.join(homeDir, ".t3")].filter(Boolean));
  for (const t3 of t3Homes) {
    for (const state of ["userdata", "dev"]) {
      const instances = path.join(t3, state, "providers", "antigravity");
      for (const instance of childDirectories(instances, errors)) roots.push(path.join(instances, instance, "antigravity-acp", "brain"));
    }
  }
  return roots;
}

export function antigravityUsageStep(entry) {
  if (entry?.type !== "PLANNER_RESPONSE" || entry.status !== "DONE" ||
      !Number.isSafeInteger(entry.step_index) || entry.step_index < 0) return null;
  const tokenCount = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;
  const usage = {
    inputTokens: tokenCount(entry.input_tokens),
    outputTokens: tokenCount(entry.output_tokens),
    cacheReadTokens: tokenCount(entry.cache_read_tokens),
    cacheCreationTokens: tokenCount(entry.cache_write_tokens),
  };
  return Object.values(usage).some(Boolean) ? usage : null;
}

export function scanAntigravityUsage(homeDir, fileCache = new Map(), env = process.env) {
  const seenFiles = new Set();
  const events = new Map();
  const bySession = Object.create(null);
  const seenSessions = new Set();
  const errors = [];
  let scannedFiles = 0;
  let reusedFiles = 0;
  for (const dir of usageRoots(homeDir, errors, env)) {
    if (!existsSync(dir)) continue;
    let names;
    let canonicalRoot;
    try { names = readdirSync(dir).sort(); canonicalRoot = realpathSync(dir); } catch { errors.push(dir); continue; }
    for (const id of names) {
      if (!/^[a-z0-9-]+$/i.test(id)) continue;
      const file = path.join(dir, id, ".system_generated", "logs", "transcript_full.jsonl");
      if (!existsSync(file)) continue;
      try {
        const relative = path.relative(canonicalRoot, realpathSync(file));
        if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
          errors.push(file);
          continue;
        }
      } catch { errors.push(file); continue; }
      if (seenSessions.has(id)) continue;
      seenSessions.add(id);
      seenFiles.add(file);
      try {
        const before = statSync(file);
        const fingerprint = `${before.mtimeMs}:${before.size}`;
        let cached = fileCache.get(file);
        if (!cached || cached.fingerprint !== fingerprint) {
          scannedFiles++;
          const steps = new Map();
          let invalidLines = 0;
          const read = streamJsonLines(file, (line) => {
            let entry;
            try { entry = JSON.parse(line); } catch { invalidLines++; return; }
            const usage = antigravityUsageStep(entry);
            if (Number.isSafeInteger(entry?.step_index) && entry.step_index >= 0) {
              const key = String(entry.step_index);
              if (usage) steps.set(key, usage);
              else steps.delete(key);
            }
          });
          const after = statSync(file);
          const changedDuringRead = after.mtimeMs !== before.mtimeMs || after.size !== before.size;
          const deterministicError = Boolean((before.size && !read.mtimeMs) || read.skippedLongLines || invalidLines);
          if (changedDuringRead || deterministicError) {
            if (!changedDuringRead) {
              fileCache.set(file, { fingerprint, steps: null, error: true });
            } else {
              fileCache.delete(file);
            }
            errors.push(file);
            continue;
          }
          cached = { fingerprint, steps, error: false };
          fileCache.set(file, cached);
        } else {
          reusedFiles++;
          if (cached.error) {
            errors.push(file);
            continue;
          }
        }
        for (const [step, usage] of cached.steps) {
          const key = `${id}:${step}`;
          if (!events.has(key)) {
            events.set(key, usage);
            const summary = bySession[id] ||= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, inputTokenSemantics: 2, usageVersion: 2, usageSource: "agy-full-scan" };
            for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens"]) summary[field] += usage[field];
            summary.totalTokens += usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheCreationTokens;
          }
        }
      } catch {
        errors.push(file);
      }
    }
  }
  for (const file of fileCache.keys()) if (!seenFiles.has(file)) fileCache.delete(file);
  const result = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0 };
  for (const usage of events.values()) {
    for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens"]) result[key] += usage[key];
  }
  result.totalTokens = result.inputTokens + result.outputTokens + result.cacheReadTokens + result.cacheCreationTokens;
  const rateFor = (usage) => {
    const denominator = usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens;
    return denominator ? usage.cacheReadTokens / denominator : null;
  };
  result.cacheHitRate = rateFor(result);
  for (const usage of Object.values(bySession)) usage.cacheHitRate = rateFor(usage);
  return { ...result, inputTokenSemantics: 2, requestCount: events.size, scannedFiles, reusedFiles, complete: errors.length === 0, errors, bySession };
}
