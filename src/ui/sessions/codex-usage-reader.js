import { readFileSync, statSync } from "node:fs";
import { decompressZstdSync, isZstdMaxOutputError, splitZstdFrames, streamZstdLines } from "../../core/zstd-utils.js";
import { createCodexUsageAccumulator } from "./codex-usage-accumulator.js";
import { forEachBufferLineStrict, streamStrictJsonLines } from "./io-cache.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DEFAULT_MAX_CODEX_SYNC_ZST_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_CODEX_SYNC_OUTPUT_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_CODEX_STREAM_ZST_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_CODEX_STREAM_OUTPUT_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
const NEEDLE_SESSION_META = Buffer.from('"session_meta"');
const NEEDLE_TOKEN_COUNT = Buffer.from('"token_count"');
const NEEDLE_TOKEN_USAGE_RECORD = Buffer.from('"token_usage_record"');

function statSignature(stat) {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function finalizeCodexReadResult(acc, result, options) {
  result.metadata = acc.getMetadata();
  result.events = acc.getEvents();
  result.tokenEvents = acc.getTokenEvents();
  result.highWater = acc.getHighWater();
  if (!UUID_RE.test(result.metadata?.id || "") || result.metadata.parentConflict || (result.metadata.parentId && !UUID_RE.test(result.metadata.parentId))) {
    result.complete = false;
    result.reason ||= "invalid_session_metadata";
  }
  if (!acc.isComplete() || acc.hasPendingUsage()) {
    result.complete = false;
    result.reason ||= "unresolved_usage";
  }
  result.needsProvenance = Boolean(options.continuation || result.metadata?.isSubagent || result.metadata?.parentId || result.metadata?.hasHistoryBase || result.metadata?.forkOrdinal != null);
  if (result.needsProvenance) {
    result.complete = false;
    result.reason ||= "provenance_required";
  }
  return result;
}

function processCodexLineBuffer(lineBuf, acc, result) {
  let s = 0;
  let e = lineBuf.length;
  while (s < e && (lineBuf[s] === 32 || lineBuf[s] === 9 || lineBuf[s] === 13)) s += 1;
  while (e > s && (lineBuf[e - 1] === 32 || lineBuf[e - 1] === 9 || lineBuf[e - 1] === 13)) e -= 1;
  if (s >= e) return;
  if (lineBuf[s] !== 123 || lineBuf[e - 1] !== 125) {
    result.complete = false;
    result.reason ||= "invalid_line";
    return;
  }
  const trimmed = s === 0 && e === lineBuf.length ? lineBuf : lineBuf.subarray(s, e);
  if (
    trimmed.indexOf(NEEDLE_SESSION_META) === -1 &&
    trimmed.indexOf(NEEDLE_TOKEN_COUNT) === -1 &&
    trimmed.indexOf(NEEDLE_TOKEN_USAGE_RECORD) === -1
  ) {
    acc.skipLine();
    return;
  }
  try {
    acc.process(JSON.parse(trimmed.toString("utf8")));
  } catch {
    result.complete = false;
    result.reason ||= "invalid_line";
  }
}

export function readCodexUsageFile(filePath, options = {}) {
  const acc = createCodexUsageAccumulator(options);
  const result = { complete: true, reason: "", metadata: null, events: [], tokenEvents: [], highWater: null, needsProvenance: false, fileSignature: "" };
  const maxSyncZstBytes = Number(options.maxSyncZstBytes) > 0 ? Number(options.maxSyncZstBytes) : DEFAULT_MAX_CODEX_SYNC_ZST_BYTES;
  const maxOutputLength = Number(options.maxOutputLength) > 0 ? Number(options.maxOutputLength) : DEFAULT_MAX_CODEX_SYNC_OUTPUT_BYTES;
  const maxLineBytes = Number(options.maxLineBytes) > 0 ? Number(options.maxLineBytes) : DEFAULT_MAX_LINE_BYTES;
  try {
    const before = statSync(filePath);
    result.fileSignature = statSignature(before);
    const isZst = /\.zst$/i.test(filePath);

    if (isZst) {
      if (before.size > maxSyncZstBytes) {
        result.complete = false;
        result.reason = "file_too_large";
        return result;
      }
      const raw = readFileSync(filePath);
      const after = statSync(filePath);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
        result.complete = false;
        result.reason = "file_changed_during_scan";
      }
      const frames = splitZstdFrames(raw);
      if (!frames.length || frames.at(-1)[1] !== raw.length) {
        result.complete = false;
        result.reason ||= "incomplete_zstd_frame";
      }
      const decompressed = decompressZstdSync(raw, { maxOutputLength });
      const scan = forEachBufferLineStrict(
        decompressed,
        (lineBuf) => processCodexLineBuffer(lineBuf, acc, result),
        { maxLineBytes }
      );
      if (scan.hasTrailingFragment) {
        result.complete = false;
        result.reason ||= "incomplete_line";
      }
      if (scan.skippedLongLines > 0) {
        result.complete = false;
        result.reason ||= "line_too_long";
      }
    } else {
      const scan = streamStrictJsonLines(
        filePath,
        (lineBuf) => processCodexLineBuffer(lineBuf, acc, result),
        { maxLineBytes }
      );
      if (!scan.ok) {
        result.complete = false;
        result.reason ||= "read_error";
        return result;
      }
      const after = statSync(filePath);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
        result.complete = false;
        result.reason = "file_changed_during_scan";
      }
      if (scan.hasTrailingFragment) {
        result.complete = false;
        result.reason ||= "incomplete_line";
      }
      if (scan.skippedLongLines > 0) {
        result.complete = false;
        result.reason ||= "line_too_long";
      }
    }

    return finalizeCodexReadResult(acc, result, options);
  } catch (err) {
    result.complete = false;
    result.reason ||= isZstdMaxOutputError(err) || err?.code === "ERR_FS_FILE_TOO_LARGE" ? "file_too_large" : "read_error";
    return result;
  }
}

export async function readCodexUsageFileAsync(filePath, options = {}) {
  if (!/\.zst$/i.test(filePath)) {
    return readCodexUsageFile(filePath, options);
  }
  const acc = createCodexUsageAccumulator(options);
  const result = { complete: true, reason: "", metadata: null, events: [], tokenEvents: [], highWater: null, needsProvenance: false, fileSignature: "" };
  const maxStreamZstBytes = Number(options.maxStreamZstBytes) > 0 ? Number(options.maxStreamZstBytes) : DEFAULT_MAX_CODEX_STREAM_ZST_BYTES;
  const maxOutputBytes = Number(options.maxStreamOutputBytes) > 0 ? Number(options.maxStreamOutputBytes) : DEFAULT_MAX_CODEX_STREAM_OUTPUT_BYTES;
  const maxLineBytes = Number(options.maxLineBytes) > 0 ? Number(options.maxLineBytes) : DEFAULT_MAX_LINE_BYTES;
  try {
    const before = statSync(filePath);
    result.fileSignature = statSignature(before);
    if (before.size > maxStreamZstBytes) {
      result.complete = false;
      result.reason = "file_too_large";
      return result;
    }
    const scan = await streamZstdLines(
      filePath,
      (lineBuf) => processCodexLineBuffer(lineBuf, acc, result),
      { maxLineBytes, maxOutputBytes }
    );
    const after = statSync(filePath);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      result.complete = false;
      result.reason = "file_changed_during_scan";
    }
    if (scan.hasTrailingFragment) {
      result.complete = false;
      result.reason ||= "incomplete_line";
    }
    if (scan.skippedLongLines > 0) {
      result.complete = false;
      result.reason ||= "line_too_long";
    }
    return finalizeCodexReadResult(acc, result, options);
  } catch (err) {
    result.complete = false;
    if (isZstdMaxOutputError(err) || err?.code === "ERR_FS_FILE_TOO_LARGE") {
      result.reason ||= "file_too_large";
    } else if (err?.code === "Z_BUF_ERROR") {
      result.reason ||= "incomplete_zstd_frame";
    } else {
      result.reason ||= "read_error";
    }
    return result;
  }
}
