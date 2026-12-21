import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { appendLog, boundExistingLog } from "./bounded-log.js";

function readTailLines(filePath, maxBytes = 128 * 1024) {
  if (!existsSync(filePath)) return [];
  const st = statSync(filePath);
  if (!st.isFile() || st.size === 0) return [];
  let text = "";
  if (st.size <= maxBytes) {
    text = readFileSync(filePath, "utf8");
  } else {
    let fd = -1;
    try {
      fd = openSync(filePath, "r");
      const buf = Buffer.allocUnsafe(maxBytes);
      const readBytes = readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
      text = buf.subarray(0, readBytes).toString("utf8");
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1);
    } finally {
      if (fd >= 0) {
        try { closeSync(fd); } catch {}
      }
    }
  }
  return text.trim().split(/\r?\n/).filter(Boolean);
}

const AUDIT_SAFE_PERMISSIONS = new Set(["readonly", "readwrite", "full"]);
const AUDIT_SAFE_ERROR_CODES = new Set([
  "REMOTE_TOOL_ERROR", "PEER_CALL_FAILED", "PEER_PERMISSION_DENIED", "PEER_REVOKED",
  "PEER_REJECTED", "PEER_RECONNECTING", "PEER_OFFLINE", "PEER_TIMEOUT", "PEER_NO_ENDPOINT",
]);

function sanitizeAuditString(value, maxLen = 160) {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function sanitizeAuditIdentifier(value, maxLen = 128) {
  if (typeof value !== "string") return "";
  const cleaned = value.trim().replace(/[^A-Za-z0-9_.:-]/g, "");
  if (!cleaned) return "";
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function sanitizeAuditCode(value, maxLen = 64) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return "";
  return AUDIT_SAFE_ERROR_CODES.has(trimmed) ? trimmed : "";
}

function auditFields({
  time,
  tool,
  ok,
  authKind,
  durationMs,
  caller,
  remoteTool,
  targetDevice,
  targetDeviceId,
  peerDeviceId,
  correlationId,
  forwarded,
  denied,
  permission,
  errorCode,
} = {}) {
  const safeCaller = sanitizeAuditString(caller, 160);
  const safeRemoteTool = sanitizeAuditIdentifier(remoteTool, 128);
  const safeTargetDevice = sanitizeAuditIdentifier(targetDevice ?? targetDeviceId, 128);
  const safePeerDeviceId = sanitizeAuditIdentifier(peerDeviceId, 128);
  const safeCorrelationId = /^corr_[0-9a-f]{16}$/.test(correlationId || "") ? correlationId : "";
  const safePermission =
    typeof permission === "string" && AUDIT_SAFE_PERMISSIONS.has(permission.trim())
      ? permission.trim()
      : "";
  const safeErrorCode = sanitizeAuditCode(errorCode, 64);

  return {
    time,
    tool,
    ok,
    authKind,
    durationMs,
    ...(safeCaller ? { caller: safeCaller } : {}),
    ...(safeRemoteTool ? { remoteTool: safeRemoteTool } : {}),
    ...(safeTargetDevice ? { targetDevice: safeTargetDevice } : {}),
    ...(safePeerDeviceId ? { peerDeviceId: safePeerDeviceId } : {}),
    ...(safeCorrelationId ? { correlationId: safeCorrelationId } : {}),
    ...(typeof forwarded === "boolean" ? { forwarded } : {}),
    ...(denied === true ? { denied: true } : {}),
    ...(safePermission ? { permission: safePermission } : {}),
    ...(safeErrorCode ? { errorCode: safeErrorCode } : {}),
  };
}

export function createAuditLogger({ auditDir, maxMemoryEvents = 200 }) {
  const actionsFile = path.join(auditDir, "actions.jsonl");
  const memoryEvents = [];
  const sseClients = new Set();

  mkdirSync(auditDir, { recursive: true });
  boundExistingLog(actionsFile);

  if (existsSync(actionsFile) || existsSync(actionsFile + ".1")) {
    try {
      const tailBudget = Math.max(64 * 1024, maxMemoryEvents * 512);
      const primaryLines = readTailLines(actionsFile, tailBudget);
      const lines =
        primaryLines.length >= maxMemoryEvents
          ? primaryLines
          : [...readTailLines(actionsFile + ".1", tailBudget), ...primaryLines];
      for (const line of lines.slice(-maxMemoryEvents)) {
        try {
          memoryEvents.push(auditFields(JSON.parse(line)));
        } catch {}
      }
    } catch {}
  }

  function pushToMemory(record) {
    memoryEvents.push(record);
    if (memoryEvents.length > maxMemoryEvents) {
      memoryEvents.splice(0, memoryEvents.length - maxMemoryEvents);
    }
    if (sseClients.size > 0) {
      const payload = `data: ${JSON.stringify(record)}\n\n`;
      for (const res of sseClients) {
        try {
          res.write(payload);
        } catch {
          sseClients.delete(res);
        }
      }
    }
  }

  let lastAuditWriteErrAt = 0;

  async function record(entry) {
    const safeEntry = auditFields({
      time: new Date().toISOString(),
      ...entry,
    });
    try {
      appendLog(actionsFile, `${JSON.stringify(safeEntry)}\n`, { wholeRecord: true });
    } catch (err) {
      const now = Date.now();
      if (now - lastAuditWriteErrAt > 30000) {
        lastAuditWriteErrAt = now;
        console.error("[local-mcp] Failed to write audit log:", err instanceof Error ? err.message : String(err));
      }
    }
    pushToMemory(safeEntry);
  }

  function addSseClient(res) {
    sseClients.add(res);
  }

  function removeSseClient(res) {
    sseClients.delete(res);
  }

  function recent(limit = 100) {
    return memoryEvents.slice(-Math.max(1, limit));
  }

  return {
    record,
    addSseClient,
    removeSseClient,
    recent,
  };
}
