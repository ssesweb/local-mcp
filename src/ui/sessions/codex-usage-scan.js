import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { matchCodexReplayPrefix, mergeCodexParentSegments } from "./codex-usage-accumulator.js";
import { discoverCodexUsageFiles } from "./codex-usage-discovery.js";
import { readCodexUsageFile, readCodexUsageFileAsync } from "./codex-usage-reader.js";

const CONT_RE = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jsonl(?:\.zst)?$/i;
const FILE_UUID_RE = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i;

function statSignature(filePath) {
  try {
    const stat = statSync(filePath);
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return "";
  }
}

function summarizeSessionEvents(events) {
  const summary = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
    requestCount: 0,
    inputTokenSemantics: 2,
    usageVersion: 2,
    usageSource: "codex-full-scan",
  };
  for (const event of events) {
    for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "totalTokens"]) {
      summary[field] += event[field];
    }
    summary.requestCount += 1;
  }
  const input = summary.inputTokens + summary.cacheReadTokens + summary.cacheCreationTokens;
  summary.cacheHitRate = input ? summary.cacheReadTokens / input : null;
  return summary;
}

function computeContentDigest(events, tokenEvents) {
  return createHash("sha256").update(JSON.stringify([events, tokenEvents])).digest("hex");
}

function compactParsedForCache(parsed) {
  if (!parsed || typeof parsed !== "object") return parsed;
  if (parsed.complete) {
    const summary = parsed.events.length > 0 ? summarizeSessionEvents(parsed.events) : null;
    const contentDigest = computeContentDigest(parsed.events, parsed.tokenEvents);
    return {
      complete: true,
      reason: "",
      fileSignature: parsed.fileSignature,
      metadata: parsed.metadata,
      summary,
      contentDigest,
      tokenEvents: parsed.tokenEvents,
    };
  }
  if (parsed.reason === "provenance_required") {
    return {
      complete: false,
      reason: parsed.reason,
      fileSignature: parsed.fileSignature,
      metadata: parsed.metadata,
      contentDigest: computeContentDigest(parsed.events, parsed.tokenEvents),
      events: parsed.events,
      tokenEvents: parsed.tokenEvents,
    };
  }
  // Deterministic failure for an unchanged file: cache compact negative entry to prevent rescan loops.
  return {
    complete: false,
    reason: parsed.reason || "unresolved",
    fileSignature: parsed.fileSignature,
    metadata: null,
    events: [],
    tokenEvents: [],
  };
}

function aggregateCodexScan(discovered, entries, cache) {
  const activeFiles = new Set(discovered.files);
  const groups = new Map();
  const pendingProvenance = new Map();
  const unresolved = Object.create(null);
  const counts = {
    files: discovered.files.length,
    acceptedFiles: 0,
    deferredFiles: 0,
    incompleteFiles: 0,
    scannedFiles: entries.scannedFiles,
    reusedFiles: entries.reusedFiles,
  };
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, requestCount: 0, inputTokenSemantics: 2 };
  const bySession = Object.create(null);
  let complete = discovered.available && discovered.complete;

  function defer(reason, count = 1) {
    complete = false;
    counts.deferredFiles += count;
    counts.incompleteFiles += count;
    unresolved[reason] = (unresolved[reason] || 0) + count;
  }

  for (const { file, name, continuation, parsed } of entries.items) {
    const filenameId = name.match(FILE_UUID_RE)?.[1]?.toLowerCase() || "";
    const metaId = parsed.metadata?.id?.toLowerCase() || "";

    if (!parsed.complete) {
      if (parsed.reason === "provenance_required" && metaId && (!filenameId || filenameId === metaId)) {
        const list = pendingProvenance.get(metaId) || [];
        list.push({ file, name, continuation, parsed });
        pendingProvenance.set(metaId, list);
        continue;
      }
      defer(parsed.reason || "unresolved");
      continue;
    }

    if (filenameId && filenameId !== metaId) {
      defer("filename_metadata_mismatch");
      continue;
    }
    const group = groups.get(metaId) || [];
    group.push({ file, name, parsed });
    groups.set(metaId, group);
  }

  const resolvedThreads = new Map();
  for (const [id, group] of groups.entries()) {
    const first = group[0].parsed;
    const signature = first.contentDigest || computeContentDigest(first.events, first.tokenEvents);
    if (group.some((item) => (item.parsed.contentDigest || computeContentDigest(item.parsed.events, item.parsed.tokenEvents)) !== signature)) {
      defer("conflicting_session_copies", group.length);
      continue;
    }
    resolvedThreads.set(id, {
      candidates: group.map((item) => ({
        filename: item.name,
        rolloutId: id,
        stable: true,
        events: item.parsed.tokenEvents,
      })),
    });
    counts.acceptedFiles += group.length;
    const summary = first.summary !== undefined
      ? first.summary
      : (first.events.length > 0 ? summarizeSessionEvents(first.events) : null);
    if (summary) {
      bySession[id] = { ...summary };
      for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "totalTokens"]) {
        totals[field] += summary[field];
      }
      totals.requestCount += summary.requestCount;
    }
  }

  // Iteratively resolve parent-backed provenance threads when parent & timestamps verify cleanly.
  let progress = true;
  while (progress && pendingProvenance.size > 0) {
    progress = false;
    for (const [id, items] of [...pendingProvenance.entries()]) {
      if (items.some((item) => item.continuation)) continue;
      const first = items[0].parsed;
      const signature = first.contentDigest || computeContentDigest(first.events, first.tokenEvents);
      if (items.some((item) => (item.parsed.contentDigest || computeContentDigest(item.parsed.events, item.parsed.tokenEvents)) !== signature)) {
        pendingProvenance.delete(id);
        defer("conflicting_session_copies", items.length);
        continue;
      }
      const meta = first.metadata;
      if (meta.hasHistoryBase || meta.forkOrdinal != null) continue;
      let acceptedEvents = null;
      if (meta.parentId) {
        const parentResolved = resolvedThreads.get(meta.parentId.toLowerCase());
        if (!parentResolved) continue;
        if (!meta.forkParentId && meta.isSubagent) {
          const hasTimestamp = Number.isFinite(Date.parse(meta.timestamp || ""));
          if (!hasTimestamp) continue;
          const mergedParent = mergeCodexParentSegments(parentResolved.candidates, meta.timestamp);
          if (!mergedParent.complete) continue;
          const replay = matchCodexReplayPrefix(first.tokenEvents, mergedParent.events, meta.timestamp, {
            verifiedThrough: mergedParent.verifiedThrough,
          });
          if (!replay.complete) continue;
          acceptedEvents = first.events.filter((event) => event.tokenOffset == null || event.tokenOffset >= replay.prefix);
        } else {
          const mergedParent = mergeCodexParentSegments(parentResolved.candidates, meta.timestamp);
          if (!mergedParent.complete) continue;
          const replay = matchCodexReplayPrefix(first.tokenEvents, mergedParent.events, meta.timestamp, {
            verifiedThrough: mergedParent.verifiedThrough,
          });
          if (!replay.complete) continue;
          acceptedEvents = first.events.filter((event) => event.tokenOffset == null || event.tokenOffset >= replay.prefix);
        }
      } else if (meta.isSubagent) {
        acceptedEvents = first.events;
      } else {
        continue;
      }
      pendingProvenance.delete(id);
      progress = true;
      resolvedThreads.set(id, {
        candidates: items.map((item) => ({
          filename: item.name,
          rolloutId: id,
          stable: true,
          events: item.parsed.tokenEvents,
        })),
      });
      counts.acceptedFiles += items.length;
      if (acceptedEvents.length > 0) {
        bySession[id] = summarizeSessionEvents(acceptedEvents);
        for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "totalTokens"]) {
          totals[field] += bySession[id][field];
        }
        totals.requestCount += bySession[id].requestCount;
      }
    }
  }

  for (const items of pendingProvenance.values()) {
    defer("provenance_required", items.length);
  }

  if (cache && discovered.complete) {
    for (const key of cache.keys()) {
      if (!activeFiles.has(key)) cache.delete(key);
    }
  }

  const hasUsage = totals.requestCount > 0;
  if (!hasUsage) {
    complete = false;
    unresolved.no_usage = 1;
  }
  const input = totals.inputTokens + totals.cacheReadTokens + totals.cacheCreationTokens;
  const usage = { ...totals, cacheHitRate: input ? totals.cacheReadTokens / input : null, bySession };
  return complete
    ? { ...usage, ...counts, unresolved, available: discovered.available, complete, hasUsage }
    : { totalTokens: null, partialUsage: usage, ...counts, unresolved, available: discovered.available, complete, hasUsage };
}

export function scanCodexUsage(homeDir, env = {}, options = {}) {
  const discovered = discoverCodexUsageFiles(homeDir, env);
  const cache = options.cache instanceof Map ? options.cache : null;
  const items = [];
  let scannedFiles = 0;
  let reusedFiles = 0;

  for (const file of discovered.files) {
    const name = file.split(/[\\/]/).at(-1);
    const continuation = CONT_RE.test(name);
    const currentSig = statSignature(file);
    let parsed = null;
    if (cache && currentSig) {
      const hit = cache.get(file);
      if (hit && hit.signature === currentSig && hit.continuation === continuation) {
        parsed = hit.parsed;
        reusedFiles += 1;
      }
    }
    if (!parsed) {
      scannedFiles += 1;
      const rawParsed = readCodexUsageFile(file, { ...options, continuation, baselineRequired: continuation });
      parsed = compactParsedForCache(rawParsed);
      if (cache && parsed.fileSignature && parsed.reason !== "file_changed_during_scan") {
        cache.set(file, { signature: parsed.fileSignature, continuation, parsed });
      }
    }
    items.push({ file, name, continuation, parsed });
  }

  return aggregateCodexScan(discovered, { items, scannedFiles, reusedFiles }, cache);
}

export async function scanCodexUsageAsync(homeDir, env = {}, options = {}) {
  const discovered = discoverCodexUsageFiles(homeDir, env);
  const cache = options.cache instanceof Map ? options.cache : null;
  const items = [];
  let scannedFiles = 0;
  let reusedFiles = 0;

  for (const file of discovered.files) {
    const name = file.split(/[\\/]/).at(-1);
    const continuation = CONT_RE.test(name);
    const currentSig = statSignature(file);
    let parsed = null;
    if (cache && currentSig) {
      const hit = cache.get(file);
      if (hit && hit.signature === currentSig && hit.continuation === continuation) {
        parsed = hit.parsed;
        reusedFiles += 1;
      }
    }
    if (!parsed) {
      scannedFiles += 1;
      const rawParsed = await readCodexUsageFileAsync(file, { ...options, continuation, baselineRequired: continuation });
      parsed = compactParsedForCache(rawParsed);
      if (cache && parsed.fileSignature && parsed.reason !== "file_changed_during_scan") {
        cache.set(file, { signature: parsed.fileSignature, continuation, parsed });
      }
    }
    items.push({ file, name, continuation, parsed });
  }

  return aggregateCodexScan(discovered, { items, scannedFiles, reusedFiles }, cache);
}
