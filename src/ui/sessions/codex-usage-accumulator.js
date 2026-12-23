const SIGNATURE_FIELDS = ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"];
const COUNTER_FIELDS = ["input", "cacheRead", "cacheWrite", "output"];
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

export function buildCodexRolloutIndex(paths) {
  const all = new Set((paths || []).filter((file) => typeof file === "string" && /\.jsonl(?:\.zst)?$/i.test(file)));
  const files = [...all].filter((file) => !/\.zst$/i.test(file) || !all.has(file.slice(0, -4))).sort();
  const index = new Map();
  for (const file of files) {
    const name = file.split(/[\\/]/).at(-1).replace(/\.zst$/i, "").replace(/\.jsonl$/i, "");
    const last = name.match(new RegExp(`(${UUID})$`, "i"))?.[1]?.toLowerCase();
    const leading = name.match(new RegExp(`(${UUID})_(${UUID})$`, "i"))?.[1]?.toLowerCase();
    for (const id of new Set([last, leading].filter(Boolean))) {
      const candidates = index.get(id) || [];
      candidates.push(file);
      index.set(id, candidates);
    }
  }
  return { files, index };
}

function counter(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function parseCounters(raw) {
  if (!raw || typeof raw !== "object" || ![...SIGNATURE_FIELDS, "cache_read_input_tokens"].some((key) => Object.hasOwn(raw, key))) return null;
  return {
    input: counter(raw.input_tokens),
    cacheRead: counter(raw.cached_input_tokens ?? raw.cache_read_input_tokens),
    cacheWrite: counter(raw.cache_write_input_tokens),
    output: counter(raw.output_tokens),
  };
}

function signaturePart(raw) {
  if (!raw || typeof raw !== "object") return null;
  return SIGNATURE_FIELDS.map((key) => {
    const value = key === "cached_input_tokens" ? raw.cached_input_tokens ?? raw.cache_read_input_tokens : raw[key];
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  });
}

function hasTokens(usage) {
  return usage && COUNTER_FIELDS.some((key) => usage[key] > 0);
}

function normalizeUsage(usage) {
  const cacheReadTokens = Math.min(usage.input, usage.cacheRead);
  const cacheCreationTokens = Math.min(usage.input - cacheReadTokens, usage.cacheWrite);
  return {
    inputTokens: usage.input - cacheReadTokens - cacheCreationTokens,
    outputTokens: usage.output,
    cacheReadTokens,
    cacheCreationTokens,
    totalTokens: usage.input + usage.output,
    inputTokenSemantics: 2,
  };
}

export function createCodexUsageAccumulator({ continuation = false, baseline = null, baselineRequired = false } = {}) {
  const events = [];
  const tokenEvents = [];
  const sourceSignatures = new Map();
  let previousSignature = null;
  let highWater = null;
  let pendingUsage = null;
  let metadata = null;
  let lineOffset = 0;
  let complete = true;

  function push(usage, event, kind, tokenOffset = null) {
    if (!hasTokens(usage)) return;
    const normalized = normalizeUsage(usage);
    if (!normalized.totalTokens) return;
    events.push({ ...normalized, timestamp: event.timestamp || "", kind, lineOffset, tokenOffset });
  }

  function process(event) {
    if (!event || typeof event !== "object") return;
    lineOffset++;
    if (event.type === "session_meta" && !metadata) {
      const payload = event.payload || {};
      const forkParent = String(payload.forked_from_id || "");
      const spawnedParent = String(payload.source?.subagent?.thread_spawn?.parent_thread_id || "");
      metadata = {
        id: String(payload.id || payload.thread_id || payload.threadId || ""),
        parentId: forkParent || spawnedParent,
        forkParentId: forkParent,
        spawnedParentId: spawnedParent,
        parentConflict: Boolean(forkParent && spawnedParent && forkParent !== spawnedParent),
        isSubagent: Boolean(payload.source?.subagent),
        timestamp: String(event.timestamp || ""),
        hasHistoryBase: Boolean(payload.history_base),
        historyBaseThreadId: String(payload.history_base?.thread_id || ""),
        historyMode: String(payload.history_mode || ""),
        forkOrdinal: Number.isSafeInteger(payload.forked_from_ordinal_exclusive) ? payload.forked_from_ordinal_exclusive : null,
        rootOrdinal: Number.isSafeInteger(event.ordinal) ? event.ordinal : null,
      };
      return;
    }
    if (event.type === "token_usage_record") {
      const usage = parseCounters(event.payload?.usage);
      pendingUsage = hasTokens(usage) ? { usage, event } : null;
      return;
    }
    if (event.type !== "event_msg" || event.payload?.type !== "token_count" || !event.payload.info) return;
    const info = event.payload.info;
    const total = parseCounters(info.total_token_usage);
    const last = parseCounters(info.last_token_usage);
    const signature = JSON.stringify([signaturePart(info.total_token_usage), signaturePart(info.last_token_usage)]);
    if (pendingUsage) {
      if (last && !hasTokens(last)) push(pendingUsage.usage, pendingUsage.event, "usage_record");
      pendingUsage = null;
    }
    if (!total && !last) return;
    const source = String(event.payload.rate_limits?.limit_id || "");
    const duplicate = Boolean(total && (sourceSignatures.get(source) === signature || previousSignature === signature));
    if (total) sourceSignatures.set(source, signature);
    previousSignature = signature;
    let usage = null;
    if (!duplicate && last) usage = { ...last };
    else if (!duplicate && total) {
      if (continuation && !highWater) {
        if (baseline && COUNTER_FIELDS.every((key) => Number.isSafeInteger(baseline[key]) && baseline[key] >= 0)) {
          highWater = total.input < baseline.input ? null : { ...baseline };
        } else if (baseline || baselineRequired) complete = false;
      }
      if (!complete) return;
      usage = Object.fromEntries(COUNTER_FIELDS.map((key) => [key, Math.max(0, total[key] - (highWater?.[key] || 0))]));
    }
    if (total) {
      if (!highWater) highWater = { ...total };
      else for (const key of COUNTER_FIELDS) highWater[key] = Math.max(highWater[key], total[key]);
    }
    tokenEvents.push({
      signature,
      timestamp: String(event.timestamp || ""),
      lineOffset,
      hasExactUsage: Boolean(last && Number.isSafeInteger(info.last_token_usage?.input_tokens) && Number.isSafeInteger(info.last_token_usage?.output_tokens)),
      duplicate,
    });
    if (usage) push(usage, event, "token_count", tokenEvents.length - 1);
  }

  return {
    process,
    skipLine: () => { lineOffset++; },
    getEvents: () => events.map((event) => ({ ...event })),
    getTokenEvents: () => tokenEvents.map((event) => ({ ...event })),
    getMetadata: () => metadata && { ...metadata },
    getHighWater: () => highWater && { ...highWater },
    isComplete: () => complete,
    hasPendingUsage: () => Boolean(pendingUsage),
  };
}

export function matchCodexReplayPrefix(childEvents, parentEvents, forkTimestamp, { verifiedThrough = "" } = {}) {
  const cutoff = Date.parse(forkTimestamp || "");
  if (!Number.isFinite(cutoff)) return { complete: false, reason: "missing_fork_timestamp" };
  if (!Array.isArray(parentEvents) || parentEvents.length === 0) return { complete: false, reason: "missing_parent_history" };
  const parent = [];
  let latestParent = -Infinity;
  for (const event of parentEvents || []) {
    const timestamp = Date.parse(event.timestamp || "");
    if (!Number.isFinite(timestamp)) return { complete: false, reason: "missing_parent_timestamp" };
    latestParent = Math.max(latestParent, timestamp);
    if (timestamp <= cutoff) parent.push(event.signature);
  }
  const externallyVerified = Date.parse(verifiedThrough || "");
  if (latestParent < cutoff && !(Number.isFinite(externallyVerified) && externallyVerified >= cutoff)) {
    return { complete: false, reason: "parent_history_not_verified" };
  }
  let parentOffset = 0;
  let prefix = 0;
  for (const child of childEvents || []) {
    const match = parent.indexOf(child.signature, parentOffset);
    if (match < 0) break;
    parentOffset = match + 1;
    prefix++;
  }
  for (const child of (childEvents || []).slice(prefix)) {
    const timestamp = Date.parse(child.timestamp || "");
    if (!child.hasExactUsage || !Number.isFinite(timestamp) || timestamp <= cutoff) {
      return { complete: false, reason: "unverified_child_usage" };
    }
  }
  return { complete: true, prefix };
}

export function mergeCodexParentSegments(candidates, forkTimestamp) {
  const cutoff = Date.parse(forkTimestamp || "");
  if (!Number.isFinite(cutoff)) return { complete: false, reason: "missing_fork_timestamp" };
  if (!Array.isArray(candidates) || !candidates.length) return { complete: false, reason: "missing_parent_history" };
  const segments = new Map();
  const ordered = [...candidates].sort((a, b) => String(a.filename || "") < String(b.filename || "") ? -1 : String(a.filename || "") > String(b.filename || "") ? 1 : 0);
  for (const candidate of ordered) {
    if (!candidate.stable || !candidate.rolloutId || !Array.isArray(candidate.events)) return { complete: false, reason: "unverified_parent_copy" };
    const before = [];
    let lastTime = -Infinity;
    for (const event of candidate.events) {
      const time = Date.parse(event.timestamp || "");
      if (!Number.isFinite(time) || typeof event.signature !== "string") return { complete: false, reason: "invalid_parent_event" };
      lastTime = Math.max(lastTime, time);
      if (time <= cutoff) before.push(event);
    }
    const previous = segments.get(candidate.rolloutId);
    if (previous) {
      if (JSON.stringify(previous.events.map((event) => event.signature)) !== JSON.stringify(before.map((event) => event.signature))) {
        return { complete: false, reason: "parent_copies_disagree" };
      }
      previous.lastTime = Math.min(previous.lastTime, lastTime);
    } else segments.set(candidate.rolloutId, { events: before, lastTime });
  }
  const timeline = [...segments.values()];
  if (timeline.reduce((latest, segment) => Math.max(latest, segment.lastTime), -Infinity) < cutoff) return { complete: false, reason: "parent_history_not_verified" };
  return { complete: true, events: timeline.flatMap((segment) => segment.events), verifiedThrough: new Date(cutoff).toISOString() };
}
