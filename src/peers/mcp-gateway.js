import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { connect as netConnect } from "node:net";
import os from "node:os";
import path from "node:path";
import { connect as tlsConnect } from "node:tls";
import { parseSessionReadRef } from "../agents/session-read.js";
import { auditJsonByteLength } from "../core/audit.js";
import { platformLabel } from "../core/config.js";
import { corsHeaders, errorResult, okResult, sendJson } from "../core/protocol.js";
import { safeEqualStr } from "../core/safe-equal.js";
import { acceptWebSocketUpgrade, computeWebSocketAccept, encodeWsFrame } from "../core/ws-server.js";
import { isReadOnlyComputerCall } from "../tools/computer.js";
import { executeCrossDevicePhoneTransfer } from "./phone-file-bridge.js";

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const MAX_RPC_TIMEOUT_MS = 130_000;
const DEFAULT_HTTP_PROXY_TIMEOUT_MS = 30_000;
const MAX_HTTP_PROXY_BODY_BYTES = 16 * 1024 * 1024;
const MAX_DEVICE_DESC_CHARS = 140;
const SHORT_DEVICE_DESC = "See localmcp_info; omit=local.";

export const CONVERGED_PHONE_TOOL_NAMES = Object.freeze([
  "phone_act",
  "phone_status",
  "phone_inspect",
  "phone_screenshot",
  "phone_files",
  "phone_notifications",
]);

export const LEGACY_PHONE_TOOL_NAMES = new Set([
  "phone_get_tree",
  "phone_find",
  "phone_list_apps",
  "phone_get_notifications",
  "phone_wait",
  "phone_click",
  "phone_type",
  "phone_scroll",
  "phone_drag",
  "phone_pinch",
  "phone_key",
  "phone_global_action",
  "phone_open_app",
  "phone_open_url",
  "phone_clipboard",
  "phone_reply_notification",
  "phone_read_list",
  "phone_release",
]);

export const ALL_PHONE_TOOL_NAMES = new Set([
  ...CONVERGED_PHONE_TOOL_NAMES,
  ...LEGACY_PHONE_TOOL_NAMES,
]);

export function isPhoneToolName(toolName) {
  return ALL_PHONE_TOOL_NAMES.has(String(toolName || "").trim());
}

const READONLY_PHONE_STEP_ACTIONS = new Set([
  "status",
  "get_tree",
  "find",
  "screenshot",
  "list_apps",
  "get_notifications",
  "wait",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPhoneFilesReadOnlyOp(action) {
  return action === "list" || action === "get" || action === "read" || action === "stat";
}

function isPhoneClipboardReadOnlyOp(action) {
  return action === "get" || action === "read";
}

function resolveClipboardOp(args) {
  if (!isPlainObject(args)) return "";
  if (typeof args.clipboard_action === "string") return args.clipboard_action.trim().toLowerCase();
  if (typeof args.op === "string") return args.op.trim().toLowerCase();
  if (args.get === true) return "read";
  if (args.set !== undefined) return "write";
  return "";
}

function resolveFilesOp(args) {
  if (!isPlainObject(args)) return "";
  if (typeof args.file_action === "string") return args.file_action.trim().toLowerCase();
  if (typeof args.op === "string") return args.op.trim().toLowerCase();
  return "";
}

function isReadOnlyPhoneActCall(safeArgs) {
  if (!isPlainObject(safeArgs)) return false;
  const hasSteps = safeArgs.steps !== undefined;
  const hasActions = safeArgs.actions !== undefined;
  if (hasSteps && hasActions) return false;
  const rawAction = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "";
  if (hasSteps || hasActions || rawAction === "batch") {
    if (rawAction && rawAction !== "batch") return false;
    const steps = hasSteps ? safeArgs.steps : safeArgs.actions;
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > 20) return false;
    for (const step of steps) {
      if (!isPlainObject(step)) return false;
      if ("steps" in step || "actions" in step) return false;
      const stepAction = typeof step.action === "string" ? step.action.trim().toLowerCase() : "";
      if (READONLY_PHONE_STEP_ACTIONS.has(stepAction)) continue;
      if (stepAction === "clipboard" && isPhoneClipboardReadOnlyOp(resolveClipboardOp(step))) continue;
      if (stepAction === "files" && isPhoneFilesReadOnlyOp(resolveFilesOp(step))) continue;
      return false;
    }
    return true;
  }
  if (READONLY_PHONE_STEP_ACTIONS.has(rawAction)) return true;
  if (rawAction === "clipboard") return isPhoneClipboardReadOnlyOp(resolveClipboardOp(safeArgs));
  if (rawAction === "files") return isPhoneFilesReadOnlyOp(resolveFilesOp(safeArgs));
  return false;
}

const CONVERGED_PHONE_TOOL_DESCRIPTORS = Object.freeze([
  {
    name: "phone_act",
    description: "Run Android actions (click, type, scroll, drag, key, open_app, clipboard) or batch steps/actions (max 20, screenshot last).",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        action: { type: "string" },
        steps: { type: "array", minItems: 1, maxItems: 20, items: { type: "object" } },
        actions: { type: "array", minItems: 1, maxItems: 20, items: { type: "object" } },
        return_tree: { type: "boolean" },
        return_screenshot: { type: "boolean" },
        settle: { type: "string" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
  },
  {
    name: "phone_status",
    description: "Read Android node accessibility, pause, and service status.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  },
  {
    name: "phone_inspect",
    description: "Inspect Android UI via get_tree (default), find nodes, list_apps, or wait for UI state.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        action: { type: "string" },
        format: { type: "string" },
        only_interactive: { type: "boolean" },
        max_nodes: { type: "integer" },
        settle: { type: "string" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  },
  {
    name: "phone_screenshot",
    description: "Capture a screenshot of the current Android screen.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        max_width: { type: "integer" },
        quality: { type: "integer" },
        grid: { type: "boolean" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  },
  {
    name: "phone_files",
    description: "List, stat, read, write, mkdir, copy, or delete files in Android inbox or shared storage.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        action: { type: "string" },
        location: { type: "string" },
        path: { type: "string" },
        offset: { type: "integer" },
        max_bytes: { type: "integer" },
      },
      required: ["action"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
  },
  {
    name: "phone_notifications",
    description: "Read active Android notifications (list) or reply to a replyable notification (reply).",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        action: { type: "string" },
        package_filter: { type: "string" },
        limit: { type: "integer" },
        only_replyable: { type: "boolean" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false },
  },
]);

const READONLY_ALLOWED_TOOLS = new Set([
  "computer_status",
  "list_directory",
  "read_file",
  "search_files",
  "agent_list",
  "desktop_inspect",
  "get_cursor_position",
  "take_screenshot",
  "phone_status",
  "phone_get_tree",
  "phone_find",
  "phone_screenshot",
  "phone_list_apps",
  "phone_get_notifications",
  "phone_wait",
]);

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

function sendGatewayJson(res, statusCode, payload, extraHeaders = {}) {
  const managedCors = res?._lmcpUiCorsManaged ? res._lmcpUiHeaders || {} : null;
  const headers = {
    ...(managedCors ? managedCors : corsHeaders()),
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  };
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

function sanitizeSchemaToken(raw) {
  return String(raw || "")
    .replace(/\./g, "_")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

function generateCorrelationId() {
  return `corr_${randomBytes(8).toString("hex")}`;
}

function normalizeCorrelationId(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim();
  return /^corr_[0-9a-f]{16}$/.test(cleaned) ? cleaned : "";
}

const SAFE_AUDIT_ERROR_CODES = new Set([
  "REMOTE_TOOL_ERROR", "PEER_CALL_FAILED", "PEER_PERMISSION_DENIED", "PEER_REVOKED",
  "PEER_REJECTED", "PEER_RECONNECTING", "PEER_OFFLINE", "PEER_TIMEOUT", "PEER_NO_ENDPOINT",
]);

function extractSafeAuditErrorCode(result, fallbackCode = "") {
  const raw = result?.structuredContent?.code;
  if (SAFE_AUDIT_ERROR_CODES.has(raw)) return raw;
  return SAFE_AUDIT_ERROR_CODES.has(fallbackCode) ? fallbackCode : "";
}

export function normalizePeerPermission(raw) {
  if (raw && typeof raw === "object") {
    if (raw.readOnly === true || raw.readonly === true) return "readonly";
    const candidate =
      raw.permission ??
      raw.inboundPermission ??
      raw.accessMode ??
      raw.mode ??
      raw.role ??
      "";
    return normalizePeerPermission(candidate);
  }
  const clean = String(raw || "").trim().toLowerCase();
  if (clean === "readonly" || clean === "read_only" || clean === "read-only" || clean === "read" || clean === "ro") {
    return "readonly";
  }
  return "readwrite";
}

export function classifyToolPermission(toolName, args = {}) {
  const name = String(toolName || "").trim();
  const safeArgs = args && typeof args === "object" ? args : {};

  if (READONLY_ALLOWED_TOOLS.has(name)) {
    return { allowedInReadonly: true, reason: "" };
  }

  if (name === "computer") {
    if (isReadOnlyComputerCall(safeArgs)) {
      return { allowedInReadonly: true, reason: "" };
    }
    const action = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "";
    return {
      allowedInReadonly: false,
      reason: `computer action '${action || (safeArgs.steps || safeArgs.actions ? "batch" : "unknown")}' mutates desktop state and is blocked in readonly mode.`,
    };
  }

  if (name === "localmcp_info") {
    const rawAction = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "";
    const action = !rawAction || rawAction === "status" ? "info" : rawAction;
    const hasMutatingArgs =
      typeof safeArgs.auto_update === "boolean" ||
      typeof safeArgs.policy === "string" ||
      typeof safeArgs.notify_agent_on_update === "boolean";
    if (!hasMutatingArgs && ["info", "stats", "report_issue", "check"].includes(action)) {
      return { allowedInReadonly: true, reason: "" };
    }
    return {
      allowedInReadonly: false,
      reason: `localmcp_info action '${action || "configure"}' modifies configuration or runtime state and is blocked in readonly mode.`,
    };
  }

  if (name === "transfer_file") {
    const action = String(safeArgs.action || "stat").trim().toLowerCase();
    if (action === "stat" || action === "read_chunk") {
      return { allowedInReadonly: true, reason: "" };
    }
    return {
      allowedInReadonly: false,
      reason: `transfer_file action '${action || "unknown"}' is a write/network operation and is blocked in readonly mode.`,
    };
  }

  if (name === "agent_result") {
    const action = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "get";
    if (!action || action === "get") {
      return { allowedInReadonly: true, reason: "" };
    }
    return {
      allowedInReadonly: false,
      reason: `agent_result action '${action}' mutates task state and is blocked in readonly mode.`,
    };
  }

  if (name === "agent_project") {
    const action = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "list";
    if (!action || action === "list") {
      return { allowedInReadonly: true, reason: "" };
    }
    return {
      allowedInReadonly: false,
      reason: `agent_project action '${action}' modifies projects and is blocked in readonly mode.`,
    };
  }

  if (name === "agent_notify") {
    const action = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "";
    if ((action === "inbox" && !safeArgs.mark_read) || action === "session_read" || action === "room_read") {
      return { allowedInReadonly: true, reason: "" };
    }
    return {
      allowedInReadonly: false,
      reason: "agent_notify send or mark_read mutates inbox state and is blocked in readonly mode.",
    };
  }

  if (name === "expose_port") {
    const action = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "open";
    if (action === "list") {
      return { allowedInReadonly: true, reason: "" };
    }
    return {
      allowedInReadonly: false,
      reason: `expose_port action '${action}' modifies port proxies and is blocked in readonly mode.`,
    };
  }

  if (name === "phone_clipboard") {
    const action = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "";
    if (isPhoneClipboardReadOnlyOp(action)) {
      return { allowedInReadonly: true, reason: "" };
    }
    return {
      allowedInReadonly: false,
      reason: `phone_clipboard action '${action || "unknown"}' mutates clipboard state and is blocked in readonly mode.`,
    };
  }

  if (name === "phone_files") {
    const action = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "";
    if (isPhoneFilesReadOnlyOp(action)) {
      return { allowedInReadonly: true, reason: "" };
    }
    return {
      allowedInReadonly: false,
      reason: `phone_files action '${action || "unknown"}' mutates phone files and is blocked in readonly mode.`,
    };
  }

  if (name === "phone_inspect") {
    const action = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "";
    if (!action || ["tree", "get_tree", "find", "apps", "list_apps", "wait"].includes(action)) {
      return { allowedInReadonly: true, reason: "" };
    }
    return {
      allowedInReadonly: false,
      reason: `phone_inspect action '${action}' is not allowed in readonly mode.`,
    };
  }

  if (name === "phone_notifications") {
    const action = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "";
    if (!action || ["list", "get", "get_notifications"].includes(action)) {
      return { allowedInReadonly: true, reason: "" };
    }
    return {
      allowedInReadonly: false,
      reason: `phone_notifications action '${action}' mutates notification state and is blocked in readonly mode.`,
    };
  }

  if (name === "phone_act") {
    if (isReadOnlyPhoneActCall(safeArgs)) {
      return { allowedInReadonly: true, reason: "" };
    }
    const action = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "";
    return {
      allowedInReadonly: false,
      reason: `phone_act action '${action || (safeArgs.steps || safeArgs.actions ? "batch" : "unknown")}' mutates phone state and is blocked in readonly mode.`,
    };
  }

  return {
    allowedInReadonly: false,
    reason: `Tool '${name}' is blocked because this peer connection is restricted to 'readonly' permissions on the target device.`,
  };
}

function classifyExternalContactToolCall(toolName, safeArgs) {
  const name = String(toolName || "").trim();

  if (name === "agent_notify") {
    const action = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "";
    return {
      allowed: false,
      reason: `agent_notify action '${action || "unknown"}' is blocked for external contacts.`,
    };
  }

  return { allowed: false, reason: "" };
}

export function isUiRequestAllowedInReadonly(method, pathname) {
  const cleanMethod = String(method || "GET").trim().toUpperCase();
  const cleanPath = String(pathname || "").trim();

  if (cleanPath === "/api/ui/login" || cleanPath === "/api/ui/logout") {
    return { allowed: false, reason: "Auth session endpoints cannot be invoked through peer proxy." };
  }
  if (cleanMethod === "GET" || cleanMethod === "HEAD") {
    return { allowed: true, reason: "" };
  }
  if (cleanMethod === "POST" && cleanPath === "/api/ui/stream/subscribe") {
    return { allowed: true, reason: "" };
  }
  return {
    allowed: false,
    reason: `UI endpoint '${cleanMethod} ${cleanPath}' performs a mutating operation and is blocked in readonly mode.`,
  };
}

export function parseAgentTargetDevicePrefix(rawTarget) {
  const raw = String(rawTarget || "").trim();
  if (!raw.startsWith("@")) {
    return { hasPrefix: false, deviceQuery: "", remainingTarget: raw };
  }
  const match = raw.match(/^@([^/\s]+)(?:\/(.*))?$/);
  if (!match) {
    return { hasPrefix: false, deviceQuery: "", remainingTarget: raw };
  }
  return {
    hasPrefix: true,
    deviceQuery: match[1].trim(),
    remainingTarget: String(match[2] ?? "").trim(),
  };
}

export function buildPeerDeviceDescription(devices = []) {
  const prefix = "Target device (omit=local): ";
  if (!Array.isArray(devices) || devices.length === 0) {
    return `${prefix}none.`;
  }
  const parts = [];
  let len = prefix.length;
  for (let i = 0; i < devices.length; i += 1) {
    const d = devices[i];
    const labelRaw = d.alias || d.hostname || d.deviceId;
    const label = sanitizeSchemaToken(labelRaw);
    const id = sanitizeSchemaToken(d.deviceId);
    const status = sanitizeSchemaToken(d.status || (d.online ? "online" : "offline"));
    const token = label && label !== id ? `${label}(${id}:${status})` : `${id}(${status})`;
    const sep = parts.length > 0 ? ", " : "";
    const remaining = devices.length - i - 1;
    const moreSuffix = remaining > 0 ? ` +${remaining} more.` : ".";
    if (len + sep.length + token.length + moreSuffix.length <= MAX_DEVICE_DESC_CHARS) {
      parts.push(`${sep}${token}`);
      len += sep.length + token.length;
    } else {
      const leftCount = devices.length - i;
      const tail = parts.length > 0 ? ` +${leftCount} more.` : `${id.slice(0, 20)}(${status}).`;
      const result = `${prefix}${parts.join("")}${tail}`;
      return result.length <= MAX_DEVICE_DESC_CHARS ? result : `${result.slice(0, MAX_DEVICE_DESC_CHARS - 1)}.`;
    }
  }
  return `${prefix}${parts.join("")}.`;
}

function buildPeerOfflineResult({ peer, status = "", actionLabel = "execute tool" }) {
  const effectiveStatus = status || peer?.status || "offline";
  const isReconnecting = effectiveStatus === "reconnecting";
  const lastOnline = peer?.lastOnlineAt || peer?.lastSeenAt || null;
  const label = peer?.alias || peer?.hostname || peer?.deviceId || "unknown";
  const lastOnlineText = lastOnline ? ` Last online at ${lastOnline}.` : " Never connected.";
  const msg = isReconnecting
    ? `Target device '${label}' (${peer?.deviceId || ""}) is currently offline and waiting to reconnect (cannot ${actionLabel}).${lastOnlineText}`
    : `Target device '${label}' (${peer?.deviceId || ""}) is currently offline (cannot ${actionLabel}).${lastOnlineText}`;

  const structuredContent = {
    ok: false,
    code: isReconnecting ? "PEER_RECONNECTING" : "PEER_OFFLINE",
    issue: isReconnecting ? "peer_reconnecting" : "peer_offline",
    deviceId: peer?.deviceId || "",
    alias: peer?.alias || "",
    hostname: peer?.hostname || "",
    status: effectiveStatus,
    online: false,
    lastOnlineAt: peer?.lastOnlineAt || null,
    lastSeenAt: peer?.lastSeenAt || null,
    error: msg,
    nextStep: "Wait for the peer device to reconnect or omit 'device' to run on the local machine.",
  };

  return {
    isError: true,
    content: [{ type: "text", text: msg }],
    structuredContent,
  };
}

function buildStructuredErrorResult(code, message, extra = {}) {
  const err = new Error(message);
  if (extra.issue) err.issue = extra.issue;
  if (extra.nextStep) err.nextStep = extra.nextStep;
  const base = errorResult(err);
  base.structuredContent = {
    ok: false,
    code,
    error: message,
    ...extra,
  };
  return base;
}

async function readStreamWithLimit(stream, maxBytes = MAX_HTTP_PROXY_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      try {
        stream.destroy?.();
      } catch {}
      throw new RangeError("Request payload too large.");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function encodeClientWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || "");
  const len = payload.length;
  const mask = randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const maskedPayload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    maskedPayload[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, maskedPayload]);
}

function createClientWsFrameParser({ maxMessageBytes = 16 * 1024 * 1024, onText, onBinary, onPing, onClose }) {
  let buffer = Buffer.alloc(0);
  let fragChunks = [];
  let fragOpcode = 0;
  let closed = false;

  return {
    push(chunk) {
      if (closed || !chunk || chunk.length === 0) return;
      buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
      while (!closed && buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(maxMessageBytes)) {
            closed = true;
            onClose?.(1009);
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > maxMessageBytes) {
          closed = true;
          onClose?.(1009);
          return;
        }

        const maskBytes = masked ? 4 : 0;
        if (buffer.length < offset + maskBytes + payloadLen) return;

        const payload = Buffer.allocUnsafe(payloadLen);
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          const start = offset + 4;
          for (let i = 0; i < payloadLen; i += 1) {
            payload[i] = buffer[start + i] ^ mask[i & 3];
          }
        } else {
          buffer.copy(payload, 0, offset, offset + payloadLen);
        }
        buffer = buffer.subarray(offset + maskBytes + payloadLen);

        if (opcode === 0x8) {
          closed = true;
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          onClose?.(code);
          return;
        }
        if (opcode === 0x9) {
          onPing?.(payload);
          continue;
        }
        if (opcode === 0xA) {
          continue;
        }
        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            if (opcode === 0x1) onText?.(payload.toString("utf8"));
            else onBinary?.(payload);
          } else {
            fragOpcode = opcode;
            fragChunks = [payload];
          }
        } else if (opcode === 0x0 && fragOpcode) {
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            const doneOp = fragOpcode;
            fragChunks = [];
            fragOpcode = 0;
            if (doneOp === 0x1) onText?.(full.toString("utf8"));
            else if (doneOp === 0x2) onBinary?.(full);
          }
        }
      }
    },
  };
}

function openUpstreamWebSocket({ wsUrl, headers = {}, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(wsUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const isTls = parsed.protocol === "wss:";
    const port = Number(parsed.port || (isTls ? 443 : 80));
    const wsKey = randomBytes(16).toString("base64");
    const expectedAccept = computeWebSocketAccept(wsKey);
    const reqPath = `${parsed.pathname || "/"}${parsed.search || ""}`;

    const socket = isTls
      ? tlsConnect({ host: parsed.hostname, port, servername: parsed.hostname })
      : netConnect({ host: parsed.hostname, port });

    let settled = false;
    let handshakeBuf = Buffer.alloc(0);

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          socket.destroy();
        } catch {}
        reject(new Error("Upstream WebSocket handshake timed out."));
      }
    }, timeoutMs);
    timer.unref?.();

    const fail = (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        try {
          socket.destroy();
        } catch {}
        reject(err);
      }
    };

    socket.on("error", fail);
    socket.once(isTls ? "secureConnect" : "connect", () => {
      const reqLines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${parsed.host}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [k, v] of Object.entries(headers || {})) {
        if (v !== undefined && v !== null && !HOP_BY_HOP_HEADERS.has(k.toLowerCase())) {
          reqLines.push(`${k}: ${v}`);
        }
      }
      reqLines.push("", "");
      socket.write(reqLines.join("\r\n"));
    });

    const onHandshakeData = (chunk) => {
      handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
      const headerEnd = handshakeBuf.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (handshakeBuf.length > 32768) {
          fail(new Error("Upstream WebSocket response headers too large."));
        }
        return;
      }
      clearTimeout(timer);
      socket.removeListener("data", onHandshakeData);
      const rawHeaders = handshakeBuf.subarray(0, headerEnd).toString("latin1");
      const leftover = handshakeBuf.subarray(headerEnd + 4);
      const lines = rawHeaders.split("\r\n");
      const statusMatch = /^HTTP\/1\.\d\s+(\d+)/i.exec(lines[0] || "");
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      const respHeaders = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":");
        if (idx > 0) {
          respHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
      }
      if (statusCode !== 101 || respHeaders["sec-websocket-accept"] !== expectedAccept) {
        settled = true;
        try {
          socket.destroy();
        } catch {}
        const err = new Error(`Upstream WebSocket rejected upgrade (HTTP ${statusCode || 502}).`);
        err.statusCode = statusCode || 502;
        reject(err);
        return;
      }
      settled = true;
      resolve({ socket, leftover });
    };

    socket.on("data", onHandshakeData);
  });
}

function normalizeHttpEndpointUrl(rawVal) {
  const raw = String(rawVal || "").trim();
  if (!raw) return "";
  let candidate = raw;
  if (/^wss?:\/\//i.test(candidate)) {
    candidate = candidate.replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://");
  } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    candidate = `http://${candidate}`;
  }
  try {
    const u = new URL(candidate);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (!u.hostname || u.port === "0" || /:\b0\b$/.test(candidate)) return "";
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`.replace(/\/(?:mcp|api\/peers\/ws)$/i, "");
  } catch {
    return "";
  }
}

function listPeerEndpointBases(peer) {
  const bases = [];
  const seen = new Set();
  const pushBase = (raw) => {
    const normalized = normalizeHttpEndpointUrl(raw);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      bases.push(normalized);
    }
  };
  const directCandidates = [
    peer?.url,
    peer?.baseUrl,
    peer?.endpoint,
    peer?.origin,
    peer?.endpoints?.publicHttpUrl,
    peer?.endpoints?.publicUrl,
    peer?.endpoints?.publicWsUrl,
    ...(Array.isArray(peer?.endpoints?.backupHttpUrls) ? peer.endpoints.backupHttpUrls : []),
    ...(Array.isArray(peer?.endpoints?.backupWsUrls) ? peer.endpoints.backupWsUrls : []),
  ];
  for (const item of directCandidates) {
    pushBase(item);
  }
  const lanList = Array.isArray(peer?.endpoints?.lanAddresses) ? peer.endpoints.lanAddresses : [];
  for (const entry of lanList) {
    const addrStr =
      typeof entry === "string"
        ? entry
        : entry && entry.ip && Number(entry.port) > 0
          ? `${entry.ip}:${Number(entry.port)}`
          : "";
    pushBase(addrStr);
  }
  const v6List = Array.isArray(peer?.endpoints?.ipv6Addresses) ? peer.endpoints.ipv6Addresses : [];
  for (const entry of v6List) {
    const addrStr =
      typeof entry === "string"
        ? entry
        : entry && entry.ip && Number(entry.port) > 0
          ? `[${entry.ip.replace(/^\[|\]$/g, "")}]:${Number(entry.port)}`
          : "";
    pushBase(addrStr);
  }
  return bases;
}

function buildPeerEndpointBase(peer) {
  return listPeerEndpointBases(peer)[0] || "";
}

function isIdempotentToolCall(toolName, args = {}) {
  const clean = String(toolName || "").trim();
  if (!clean) return false;
  if (clean === "ping") return true;
  return Boolean(classifyToolPermission(clean, args)?.allowedInReadonly);
}

function isTransientTransportError(err) {
  if (!err) return false;
  const code = String(err.code || err.cause?.code || "").toUpperCase();
  if (
    code === "PEER_OFFLINE" ||
    code === "PEER_TIMEOUT" ||
    code === "PEER_RECONNECTING" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "EPIPE" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_SOCKET"
  ) {
    return true;
  }
  const status = Number(err.statusCode || 0);
  if (status === 502 || status === 503 || status === 504) return true;
  const msg = String(err.message || "").toLowerCase();
  return (
    msg.includes("peer link closed") ||
    msg.includes("failed to send rpc") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("econnrefused") ||
    msg.includes("fetch failed")
  );
}

function isLocalOrLanHttpUrl(rawUrl) {
  const clean = String(rawUrl || "").trim();
  if (!clean) return false;
  try {
    const u = new URL(clean);
    const host = String(u.hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local")) {
      return true;
    }
    const parts = host.split(".").map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      if (parts[0] === 10) return true;
      if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
      if (parts[0] === 192 && parts[1] === 168) return true;
      if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isMobileNodePeer(peer) {
  return String(peer?.role || "").trim().toLowerCase() === "mobile-node";
}

function buildPeerAuthHeaders(peer, selfDeviceId = "") {
  const headers = {};
  if (isMobileNodePeer(peer)) {
    const token = String(
      peer?.outboundToken || peer?.secretKey || peer?.token || peer?.authToken || peer?.peerSecret || ""
    ).trim();
    if (token) {
      headers["x-secret-key"] = token;
      headers.authorization = `Bearer ${token}`;
    }
    return headers;
  }
  const explicitSecretKey = String(peer?.secretKey || "").trim();
  const peerSecret = String(peer?.outboundToken || peer?.peerSecret || peer?.token || peer?.authToken || explicitSecretKey).trim();
  if (explicitSecretKey) {
    headers["x-secret-key"] = explicitSecretKey;
  }
  if (peerSecret) {
    headers["x-peer-token"] = peerSecret;
    headers["x-localmcp-peer-token"] = peerSecret;
    if (!peer?.outboundToken && !peerSecret.startsWith("lmcp_pt_") && !headers["x-secret-key"]) {
      headers["x-secret-key"] = peerSecret;
    }
  }
  if (selfDeviceId) {
    headers["x-localmcp-peer-id"] = selfDeviceId;
  }
  return headers;
}

export function createHttpPeerTransportAdapter({ selfDeviceId = "", defaultTimeoutMs = DEFAULT_RPC_TIMEOUT_MS } = {}) {
  const activeProxies = new Set();

  function trackSocketClose(fn) {
    activeProxies.add(fn);
    return () => activeProxies.delete(fn);
  }

  async function callToolAtBase(
    base,
    peer,
    { name, arguments: args, caller = null, correlationId = "", timeoutMs = defaultTimeoutMs } = {}
  ) {
    const mobileNode = isMobileNodePeer(peer);
    if (mobileNode && normalizePeerPermission(peer) === "readonly") {
      const check = classifyToolPermission(name, args || {});
      if (!check.allowedInReadonly) {
        const permErr = new Error(check.reason || `Tool '${name}' is blocked in readonly mode.`);
        permErr.code = "PEER_PERMISSION_DENIED";
        permErr.statusCode = 403;
        throw permErr;
      }
    }
    const endpoint = mobileNode ? `${base}/mcp` : `${base}/api/peers/inbound/mcp`;
    const safeCorrelationId = normalizeCorrelationId(correlationId);
    const rpcMeta = {
      ...(caller ? { caller } : {}),
      ...(safeCorrelationId ? { correlationId: safeCorrelationId } : {}),
    };
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: `peer_${randomBytes(6).toString("hex")}`,
      method: "tools/call",
      params: {
        name,
        arguments: args || {},
        ...(Object.keys(rpcMeta).length > 0 ? { _meta: rpcMeta } : {}),
      },
    });
    const controller = new AbortController();
    const boundedMs = Math.min(Math.max(Number(timeoutMs) || defaultTimeoutMs, 1000), MAX_RPC_TIMEOUT_MS);
    const timer = setTimeout(() => controller.abort(), boundedMs);
    timer.unref?.();

    const headers = {
      "content-type": "application/json",
      accept: "application/json",
      ...buildPeerAuthHeaders(peer, selfDeviceId),
    };
    if (caller?.id) headers["x-localmcp-caller"] = String(caller.id);
    if (safeCorrelationId) headers["x-localmcp-correlation-id"] = safeCorrelationId;

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {}
      if (!res.ok) {
        const err = new Error(parsed?.error?.message || parsed?.error || `Peer HTTP ${res.status}`);
        err.statusCode = res.status;
        err.code = parsed?.code || (res.status >= 500 ? "PEER_REMOTE_ERROR" : "PEER_REJECTED");
        throw err;
      }
      if (parsed?.error) {
        const err = new Error(parsed.error.message || "Peer RPC error");
        err.code = parsed.error.code || "PEER_RPC_ERROR";
        throw err;
      }
      return parsed?.result ?? parsed;
    } catch (err) {
      if (err?.name === "AbortError") {
        const timeoutErr = new Error(`Peer tool call '${name}' timed out after ${boundedMs}ms.`);
        timeoutErr.code = "PEER_TIMEOUT";
        throw timeoutErr;
      }
      const causeCodes = [
        err?.code,
        err?.cause?.code,
        ...(Array.isArray(err?.cause?.errors) ? err.cause.errors.map((e) => e?.code) : []),
      ];
      if (
        causeCodes.some(
          (c) =>
            c === "ECONNREFUSED" ||
            c === "ECONNRESET" ||
            c === "ETIMEDOUT" ||
            c === "EHOSTUNREACH" ||
            c === "ENETUNREACH"
        )
      ) {
        const offErr = new Error(err.message || "Peer connection refused.");
        offErr.code = "PEER_OFFLINE";
        throw offErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function callTool(
    peer,
    { name, arguments: args, caller = null, correlationId = "", timeoutMs = defaultTimeoutMs } = {}
  ) {
    const bases = listPeerEndpointBases(peer);
    if (bases.length === 0) {
      const err = new Error(`No reachable endpoint configured for peer '${peer?.deviceId || ""}'.`);
      err.code = "PEER_NO_ENDPOINT";
      throw err;
    }
    const allowFailoverRetry = bases.length > 1 && isIdempotentToolCall(name, args);
    let lastErr = null;
    const maxAttempts = allowFailoverRetry ? Math.min(bases.length, 3) : 1;
    for (let i = 0; i < maxAttempts; i += 1) {
      try {
        return await callToolAtBase(bases[i], peer, { name, arguments: args, caller, correlationId, timeoutMs });
      } catch (err) {
        lastErr = err;
        if (!allowFailoverRetry || !isTransientTransportError(err) || i + 1 >= maxAttempts) {
          throw err;
        }
      }
    }
    throw lastErr;
  }

  async function proxyHttp(peer, { req, res, subPath, queryString = "", bodyBuffer = null, timeoutMs = DEFAULT_HTTP_PROXY_TIMEOUT_MS }) {
    const base = buildPeerEndpointBase(peer);
    if (!base) {
      sendGatewayJson(res, 503, {
        ok: false,
        code: "PEER_NO_ENDPOINT",
        deviceId: peer?.deviceId || "",
        error: "Peer has no reachable HTTP endpoint.",
      }, { "X-LocalMCP-Peer-Device": String(peer?.deviceId || "") });
      return true;
    }
    const targetUrl = new URL(`${base}/api/peers/inbound/ui${subPath}${queryString ? `?${queryString}` : ""}`);
    const isHttps = targetUrl.protocol === "https:";
    const transportMod = isHttps ? https : http;

    const fwdHeaders = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      const lk = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lk) || lk === "cookie" || lk === "authorization" || lk === "x-secret-key" || lk === "expect") continue;
      if (v !== undefined) fwdHeaders[k] = v;
    }
    Object.assign(fwdHeaders, buildPeerAuthHeaders(peer, selfDeviceId));
    if (bodyBuffer !== null) {
      fwdHeaders["content-length"] = String(bodyBuffer.length);
    }

    return new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (!finished) {
          finished = true;
          resolve(true);
        }
      };

      const upReq = transportMod.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || (isHttps ? 443 : 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: req.method || "GET",
          headers: fwdHeaders,
          timeout: timeoutMs,
        },
        (upRes) => {
          if (upRes.statusCode === 401) {
            upRes.resume();
            sendGatewayJson(
              res,
              502,
              {
                ok: false,
                code: "PEER_AUTH_FAILED",
                deviceId: peer.deviceId || "",
                error: "Target peer rejected hub forwarding credentials.",
              },
              { "X-LocalMCP-Peer-Device": String(peer.deviceId || "") }
            );
            done();
            return;
          }
          const resHeaders = {};
          for (const [k, v] of Object.entries(upRes.headers || {})) {
            const lk = k.toLowerCase();
            if (HOP_BY_HOP_HEADERS.has(lk) || lk === "set-cookie") continue;
            if (res._lmcpUiCorsManaged && lk.startsWith("access-control-")) continue;
            if (v !== undefined) resHeaders[k] = v;
          }
          Object.assign(resHeaders, res._lmcpUiHeaders || {});
          resHeaders["X-LocalMCP-Peer-Device"] = String(peer.deviceId || "");
          const isSse = String(upRes.headers["content-type"] || "").toLowerCase().includes("text/event-stream");
          if (isSse) {
            upReq.setTimeout(0);
          }
          res.writeHead(upRes.statusCode || 200, resHeaders);
          res.flushHeaders?.();
          if (req.method === "HEAD") {
            upRes.resume();
            res.end();
            done();
            return;
          }
          upRes.on("data", (chunk) => {
            if (!res.writableEnded) {
              res.write(chunk);
            }
          });
          upRes.on("end", () => {
            if (!res.writableEnded) res.end();
            done();
          });
          upRes.on("error", () => {
            if (!res.writableEnded) res.end();
            done();
          });
        }
      );

      const untrack = trackSocketClose(() => {
        try {
          upReq.destroy();
        } catch {}
      });

      const onClientClose = () => {
        untrack();
        try {
          upReq.destroy();
        } catch {}
        done();
      };
      req.on("close", onClientClose);
      res.on("close", untrack);

      upReq.on("timeout", () => {
        upReq.destroy(new Error("Upstream peer HTTP timeout"));
      });

      upReq.on("error", (err) => {
        untrack();
        if (!res.headersSent) {
          sendGatewayJson(res, 503, {
            ok: false,
            code: "PEER_OFFLINE",
            deviceId: peer.deviceId || "",
            error: err?.message || "Failed to reach peer device.",
          }, { "X-LocalMCP-Peer-Device": String(peer.deviceId || "") });
        } else if (!res.writableEnded) {
          res.end();
        }
        done();
      });

      if (bodyBuffer !== null && bodyBuffer.length > 0) {
        upReq.end(bodyBuffer);
      } else {
        upReq.end();
      }
    });
  }

  async function proxyWs(peer, { req, socket, head, queryString = "", extraHeaders = null }) {
    const base = buildPeerEndpointBase(peer);
    if (!base) {
      try {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        socket.destroy();
      } catch {}
      return true;
    }
    const wsBase = base.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
    const wsUrl = `${wsBase}/api/peers/inbound/ui/ws${queryString ? `?${queryString}` : ""}`;

    let upConn;
    try {
      upConn = await openUpstreamWebSocket({
        wsUrl,
        headers: buildPeerAuthHeaders(peer, selfDeviceId),
        timeoutMs: 10_000,
      });
    } catch (err) {
      try {
        const msg = JSON.stringify({
          ok: false,
          code: "PEER_OFFLINE",
          deviceId: peer.deviceId || "",
          error: err?.message || "Upstream peer WebSocket unavailable.",
        });
        socket.write(
          `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\n\r\n${msg}`
        );
        socket.destroy();
      } catch {}
      return true;
    }

    const upSocket = upConn.socket;
    let clientWs = null;

    const cleanup = () => {
      try {
        upSocket.destroy();
      } catch {}
      try {
        if (clientWs && !clientWs.closed) clientWs.close(1000);
      } catch {}
    };
    const untrack = trackSocketClose(cleanup);

    clientWs = acceptWebSocketUpgrade(req, socket, head, {
      keepaliveMs: 25_000,
      extraHeaders: {
        ...(extraHeaders || {}),
        "X-LocalMCP-Peer-Device": String(peer.deviceId || ""),
      },
      onText(text) {
        try {
          if (!upSocket.destroyed && upSocket.writable) {
            upSocket.write(encodeClientWsFrame(0x1, Buffer.from(text, "utf8")));
          }
        } catch {
          untrack();
          cleanup();
        }
      },
      onBinary(buf) {
        try {
          if (!upSocket.destroyed && upSocket.writable) {
            upSocket.write(encodeClientWsFrame(0x2, buf));
          }
        } catch {
          untrack();
          cleanup();
        }
      },
      onClose() {
        untrack();
        try {
          if (!upSocket.destroyed && upSocket.writable) {
            upSocket.write(encodeClientWsFrame(0x8, Buffer.alloc(0)));
          }
        } catch {}
        cleanup();
      },
    });

    if (!clientWs) {
      untrack();
      cleanup();
      return true;
    }

    const parser = createClientWsFrameParser({
      onText(text) {
        try {
          if (!clientWs.closed) clientWs.sendText(text);
        } catch {
          untrack();
          cleanup();
        }
      },
      onBinary(buf) {
        try {
          if (!clientWs.closed) clientWs.sendFrame(0x2, buf);
        } catch {
          untrack();
          cleanup();
        }
      },
      onPing(payload) {
        try {
          if (!upSocket.destroyed && upSocket.writable) {
            upSocket.write(encodeClientWsFrame(0xA, payload));
          }
        } catch {}
      },
      onClose(code) {
        untrack();
        try {
          if (!clientWs.closed) clientWs.close(code || 1000);
        } catch {}
        try {
          upSocket.destroy();
        } catch {}
      },
    });

    if (upConn.leftover && upConn.leftover.length > 0) {
      try {
        parser.push(upConn.leftover);
      } catch {
        untrack();
        cleanup();
        return true;
      }
    }
    upSocket.on("data", (chunk) => {
      try {
        parser.push(chunk);
      } catch {
        untrack();
        cleanup();
      }
    });
    upSocket.on("close", () => {
      untrack();
      try {
        if (!clientWs.closed) clientWs.close(1001, "peer_closed");
      } catch {}
    });
    upSocket.on("error", () => {
      untrack();
      try {
        if (!clientWs.closed) clientWs.close(1006, "peer_error");
      } catch {}
    });
    return true;
  }

  function close() {
    for (const closeFn of Array.from(activeProxies)) {
      try {
        closeFn();
      } catch {}
    }
    activeProxies.clear();
  }

  return {
    kind: "http-peer-transport",
    callTool,
    proxyHttp,
    proxyWs,
    close,
  };
}

export function createPeerMcpGateway({
  config,
  auth = null,
  audit = null,
  registry = null,
  uiRouter = null,
  peerStore = null,
  lanDiscovery = null,
  getPeerPresence = null,
  transportAdapter = null,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
} = {}) {
  let boundRegistry = registry;
  let boundUiRouter = uiRouter;
  let boundLanDiscovery = lanDiscovery;
  let boundGetPeerPresence = getPeerPresence;
  let boundTransport = null;
  let unbindTransportFns = [];
  const changeListeners = new Set();
  let peersFileCache = { mtimeMs: -1, size: -1, peers: [] };

  const httpFallbackTransport = createHttpPeerTransportAdapter({
    selfDeviceId: String(config?.state?.deviceId || ""),
    defaultTimeoutMs: rpcTimeoutMs,
  });

  function emitChange() {
    for (const listener of changeListeners) {
      try {
        listener();
      } catch {}
    }
  }

  function onChange(listener) {
    if (typeof listener !== "function") return () => {};
    changeListeners.add(listener);
    return () => changeListeners.delete(listener);
  }

  function subscribeStoreEvents(store) {
    if (!store) return;
    if (typeof store.onChange === "function") {
      store.onChange(() => emitChange());
    } else if (typeof store.subscribe === "function") {
      store.subscribe(() => emitChange());
    } else if (typeof store.on === "function") {
      store.on("change", () => emitChange());
    }
  }

  function clearTransportBindings() {
    for (const fn of unbindTransportFns) {
      try {
        fn();
      } catch {}
    }
    unbindTransportFns = [];
  }

  function subscribeTransportEvents(transport) {
    if (!transport) return;
    const notify = () => emitChange();
    if (typeof transport.onStateChange === "function") {
      const off = transport.onStateChange(notify);
      if (typeof off === "function") unbindTransportFns.push(off);
    }
    if (typeof transport.onChange === "function") {
      const off = transport.onChange(notify);
      if (typeof off === "function") unbindTransportFns.push(off);
    } else if (typeof transport.on === "function") {
      const events = ["change", "peer:online", "peer:offline", "peer:reconnecting", "status"];
      for (const evName of events) {
        transport.on(evName, notify);
        if (typeof transport.removeListener === "function") {
          unbindTransportFns.push(() => transport.removeListener(evName, notify));
        }
      }
    }
  }

  subscribeStoreEvents(peerStore);

  function readPeersFromDiskFallback() {
    const artifactDir = config?.state?.artifactDir;
    if (!artifactDir) return [];
    const peersPath = path.join(artifactDir, "peers.json");
    if (!existsSync(peersPath)) {
      peersFileCache = { mtimeMs: -1, size: -1, peers: [] };
      return [];
    }
    try {
      const st = statSync(peersPath);
      if (st.mtimeMs === peersFileCache.mtimeMs && st.size === peersFileCache.size) {
        return peersFileCache.peers;
      }
      const parsed = JSON.parse(readFileSync(peersPath, "utf8"));
      const rawList = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.peers) ? parsed.peers : [];
      peersFileCache = { mtimeMs: st.mtimeMs, size: st.size, peers: rawList };
      return rawList;
    } catch {
      return [];
    }
  }

  function readRawStorePeers() {
    let raw = [];
    if (peerStore) {
      if (typeof peerStore.listPeers === "function") raw = peerStore.listPeers({ sanitize: false });
      else if (typeof peerStore.list === "function") raw = peerStore.list();
      else if (typeof peerStore.getPeers === "function") raw = peerStore.getPeers();
      else if (typeof peerStore.getAll === "function") raw = peerStore.getAll();
    } else {
      raw = readPeersFromDiskFallback();
    }
    return Array.isArray(raw) ? raw : [];
  }

  function resolvePeerCredentials(rawPeer) {
    if (!rawPeer || typeof rawPeer !== "object") return rawPeer;
    const deviceId = String(rawPeer.deviceId || rawPeer.id || "").trim();
    if (!deviceId || !peerStore || typeof peerStore.getPeerCredentials !== "function") {
      return rawPeer;
    }
    const cred = peerStore.getPeerCredentials(deviceId);
    if (!cred) return rawPeer;
    return {
      ...rawPeer,
      outboundToken: cred.outboundToken || rawPeer.outboundToken || "",
      endpoints: cred.endpoints || rawPeer.endpoints || {},
    };
  }

  function getTransportPeerState(deviceId) {
    const t = boundTransport;
    if (!t || !deviceId) return null;
    if (typeof t.listPeerLinkStates === "function") {
      const all = t.listPeerLinkStates();
      const st = all && typeof all === "object" ? all[deviceId] : null;
      if (!st) return null;
      return {
        online: Boolean(st.connected),
        connected: Boolean(st.connected),
        status: st.connected ? "online" : st.status || "reconnecting",
        transportMode: st.connected
          ? st.routeMode || (st.tier === "relay" ? "relay" : st.tier ? "direct" : "offline")
          : st.routeMode || "offline",
        tier: st.tier || "",
        rttMs: st.rttMs ?? null,
        lastOnlineAt: st.lastConnectedAt || null,
        ...(st.version ? { version: st.version } : {}),
        ...(st.hostname ? { hostname: st.hostname } : {}),
        ...(st.platform ? { platform: st.platform } : {}),
        ...(st.capabilities ? { capabilities: st.capabilities } : {}),
        ...(typeof st.directSessionReady === "boolean" ? { directSessionReady: st.directSessionReady } : {}),
      };
    }
    if (typeof t.getPeerStatus === "function") return t.getPeerStatus(deviceId);
    if (typeof t.getStatus === "function") return t.getStatus(deviceId);
    if (typeof t.getConnectionState === "function") return t.getConnectionState(deviceId);
    if (typeof t.listPeerStates === "function") {
      const all = t.listPeerStates();
      if (all instanceof Map) return all.get(deviceId) || null;
      if (Array.isArray(all)) return all.find((item) => item?.deviceId === deviceId) || null;
      if (all && typeof all === "object") return all[deviceId] || null;
    }
    if (typeof t.isOnline === "function") {
      return { online: Boolean(t.isOnline(deviceId)) };
    }
    return null;
  }

  function getPresenceInfo(deviceId) {
    if (typeof boundGetPeerPresence === "function") {
      try {
        const res = boundGetPeerPresence();
        if (res instanceof Map) return res.get(deviceId) || null;
        if (res && typeof res === "object") return res[deviceId] || null;
      } catch {}
    }
    if (boundLanDiscovery && typeof boundLanDiscovery.getNearbyPeers === "function") {
      try {
        const nearby = boundLanDiscovery.getNearbyPeers();
        const hit = Array.isArray(nearby) ? nearby.find((item) => item?.deviceId === deviceId) : null;
        if (hit) return { online: true, directLan: true };
      } catch {}
    }
    return null;
  }

  function normalizePeerRecord(raw) {
    if (!raw || typeof raw !== "object") return null;
    const deviceId = String(raw.deviceId || raw.id || "").trim();
    if (!deviceId) return null;
    const selfId = String(config?.state?.deviceId || "").trim();
    if (selfId && deviceId === selfId) return null;
    if (raw.revoked || raw.removed) return null;

    const live = getTransportPeerState(deviceId);
    const presence = live ? null : getPresenceInfo(deviceId);
    const hasExplicitStatus =
      typeof raw.online === "boolean" || typeof raw.connected === "boolean" || Boolean(raw.status);
    const httpBase = buildPeerEndpointBase(raw);

    let online = false;
    let status = "offline";
    const liveHasEverConnected = Boolean(live && (live.connected || live.lastOnlineAt));
    const isMobileNodeOffline = Boolean(isMobileNodePeer(raw) && live && live.status === "offline");
    if (live && (live.connected || !httpBase || liveHasEverConnected || isMobileNodeOffline)) {
      const liveStatus = String(live.status || "").trim().toLowerCase();
      online = typeof live.online === "boolean" ? live.online : Boolean(live.connected);
      if (online) status = "online";
      else if (liveStatus === "reconnecting" || live.reconnecting) status = "reconnecting";
    } else if (presence && typeof presence.online === "boolean") {
      online = presence.online;
      status = online ? "online" : "offline";
    } else if (hasExplicitStatus) {
      const rawStatus = String(raw.status || "").trim().toLowerCase();
      online =
        rawStatus === "online"
          ? true
          : rawStatus === "offline" || rawStatus === "reconnecting"
            ? false
            : typeof raw.online === "boolean"
              ? raw.online
              : Boolean(raw.connected);
      if (online) status = "online";
      else if (rawStatus === "reconnecting" || raw.reconnecting) status = "reconnecting";
    } else if (httpBase) {
      // Paired store.js record with HTTP/LAN endpoint and no active WS failure tracking yet
      online = true;
      status = "online";
    }

    const rawMode = String(
      (live && (live.connected || !httpBase || liveHasEverConnected) ? live?.transportMode || live?.mode || live?.connectionType : "") ||
        (presence?.directLan ? "direct" : "") ||
        raw.transportMode ||
        raw.mode ||
        raw.connectionType ||
        ""
    )
      .trim()
      .toLowerCase();
    let transportMode = "offline";
    if (online) {
      if (rawMode === "direct" || rawMode === "lan" || rawMode === "ipv6" || rawMode === "p2p" || rawMode === "p2p_udp") {
        transportMode = "direct";
      } else if (rawMode === "relay" || rawMode === "tunnel" || rawMode === "ws") {
        transportMode = "relay";
      } else if (httpBase) {
        transportMode = isLocalOrLanHttpUrl(httpBase) ? "direct" : "relay";
      } else {
        transportMode = "relay";
      }
    }

    const alias = String(raw.alias || raw.deviceName || raw.name || "").trim();
    const hostname = String(live?.hostname || raw.hostname || raw.host || "").trim();
    const platform = String(live?.platform || raw.platform || "").trim();
    const version = String(live?.version || raw.version || "").trim();
    const lastOnlineAt = live?.lastOnlineAt || raw.lastOnlineAt || live?.lastSeenAt || raw.lastSeenAt || null;
    const lastSeenAt = live?.lastSeenAt || raw.lastSeenAt || lastOnlineAt || null;

    return {
      deviceId,
      alias,
      name: alias || hostname || deviceId,
      hostname,
      platform,
      platformLabel: platform ? platformLabel(platform) : "",
      role: String(raw.role || "").trim() || "peer",
      version,
      online,
      status,
      transportMode,
      ...(String(live?.tier || presence?.tier || raw.tier || "").trim()
        ? { tier: String(live?.tier || presence?.tier || raw.tier || "").trim() }
        : {}),
      ...(typeof live?.rttMs === "number" ? { rttMs: live.rttMs } : {}),
      permission: normalizePeerPermission(raw),
      contactType: raw.contactType === "contact" ? "contact" : "device",
      ownerAccess: Boolean(raw.contactType !== "contact" && normalizePeerPermission(raw) !== "readonly" && raw.peerTokenHash && raw.ownerAccessBinding === raw.peerTokenHash),
      directSessionReady: Boolean(live?.directSessionReady),
      lastOnlineAt: lastOnlineAt ? String(lastOnlineAt) : null,
      lastSeenAt: lastSeenAt ? String(lastSeenAt) : null,
      capabilities: live?.capabilities || raw.capabilities || null,
      _raw: raw,
    };
  }

  function listPeers() {
    const rawList = readRawStorePeers();
    const out = [];
    const seen = new Set();
    for (const item of rawList) {
      const normalized = normalizePeerRecord(item);
      if (!normalized || seen.has(normalized.deviceId)) continue;
      seen.add(normalized.deviceId);
      out.push(normalized);
    }
    return out;
  }

  function sanitizePeerForExport(peer) {
    if (!peer) return null;
    const { _raw: _omit, ...pub } = peer;
    return pub;
  }

  function listPublicPeers() {
    return listPeers().map(sanitizePeerForExport);
  }

  function getSelfDeviceInfo() {
    const plat = config?.state?.platform || process.platform;
    const host = os.hostname();
    const name = String(config?.state?.serverName || host || "LocalMCP").trim();
    return {
      deviceId: String(config?.state?.deviceId || "").trim(),
      alias: name,
      name,
      hostname: host,
      platform: plat,
      platformLabel: platformLabel(plat),
      version: String(config?.state?.version || ""),
      online: true,
      status: "online",
      transportMode: "local",
      permission: config?.state?.readOnly ? "readonly" : "readwrite",
      isSelf: true,
      capabilities: config?.getCapabilities ? config.getCapabilities() : {},
    };
  }

  function hasPeers() {
    return listPeers().length > 0;
  }

  function hasMobileNodePeers() {
    return listPeers().some((p) => isMobileNodePeer(p));
  }

  function getSchemaVersion() {
    const peers = listPeers();
    if (peers.length === 0) return "0";
    const summary = peers.map((p) => `${p.deviceId}:${p.alias}:${p.hostname}:${p.status}:${p.role || ""}`).join("|");
    return createHash("sha256").update(summary).digest("hex").slice(0, 12);
  }

  function getInjectedDescriptors(baseDescriptors) {
    const peers = listPeers();
    if (peers.length === 0) return baseDescriptors;
    const fullDeviceProp = {
      type: "string",
      description: buildPeerDeviceDescription(peers),
    };
    const shortDeviceProp = {
      type: "string",
      description: SHORT_DEVICE_DESC,
    };
    const hasMobileNode = peers.some((p) => isMobileNodePeer(p));
    const injectedBase = baseDescriptors.map((descriptor) => {
      const schema = descriptor?.inputSchema;
      if (!schema || schema.type !== "object" || !schema.properties) {
        return descriptor;
      }
      // Keep the full live peer list once on localmcp_info; other tools use a short pointer to avoid repeating it 29x.
      const deviceProp = descriptor.name === "localmcp_info" ? fullDeviceProp : shortDeviceProp;
      const extraProps = hasMobileNode && descriptor.name === "transfer_file"
        ? {
            source_device: { type: "string", description: "Cross-device copy source device (omit=local)." },
            target_device: { type: "string", description: "Cross-device copy target device (omit=local)." },
            phone_location: {
              type: "string",
              enum: ["storage", "inbox"],
              description: "Phone root for cross-device copy (default storage).",
            },
          }
        : null;
      return {
        ...descriptor,
        inputSchema: {
          ...schema,
          properties: {
            ...schema.properties,
            device: deviceProp,
            ...(extraProps || {}),
          },
        },
      };
    });
    if (!hasMobileNode) {
      return injectedBase;
    }
    const existingNames = new Set(injectedBase.map((d) => d?.name));
    const phoneDescriptors = CONVERGED_PHONE_TOOL_DESCRIPTORS
      .filter((d) => !existingNames.has(d.name))
      .map((descriptor) => ({
        ...descriptor,
        inputSchema: {
          ...descriptor.inputSchema,
          properties: {
            ...descriptor.inputSchema.properties,
            device: shortDeviceProp,
          },
        },
      }));
    return [...injectedBase, ...phoneDescriptors];
  }

  function resolveTarget(rawQuery) {
    const query = String(rawQuery || "").trim();
    const lower = query.toLowerCase();
    const self = getSelfDeviceInfo();

    if (!query || lower === "local" || lower === "self" || lower === "this") {
      return { kind: "local", device: self };
    }
    if (self.deviceId && query === self.deviceId) {
      return { kind: "local", device: self };
    }

    const peers = listPeers();
    const exactId = peers.find((p) => p.deviceId === query || p.deviceId.toLowerCase() === lower);
    if (exactId) return { kind: "remote", peer: exactId };

    const exactAlias = peers.filter((p) => p.alias && p.alias.toLowerCase() === lower);
    if (exactAlias.length === 1) return { kind: "remote", peer: exactAlias[0] };
    if (exactAlias.length > 1) return { kind: "ambiguous", query, candidates: exactAlias.map(sanitizePeerForExport) };

    const exactHost = peers.filter((p) => p.hostname && p.hostname.toLowerCase() === lower);
    if (exactHost.length === 1) return { kind: "remote", peer: exactHost[0] };
    if (exactHost.length > 1) return { kind: "ambiguous", query, candidates: exactHost.map(sanitizePeerForExport) };

    if (query.length >= 4) {
      const prefixMatches = peers.filter((p) => p.deviceId.toLowerCase().startsWith(lower));
      if (prefixMatches.length === 1) return { kind: "remote", peer: prefixMatches[0] };
      if (prefixMatches.length > 1) {
        return { kind: "ambiguous", query, candidates: prefixMatches.map(sanitizePeerForExport) };
      }
    }

    if (
      (self.hostname && self.hostname.toLowerCase() === lower) ||
      (self.alias && self.alias.toLowerCase() === lower)
    ) {
      return { kind: "local", device: self };
    }

    return { kind: "not_found", query, available: [self, ...peers.map(sanitizePeerForExport)] };
  }

  function resolveCallRoute(toolName, rawArgs) {
    const argsObj = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
    const hasExplicitDevice = Object.prototype.hasOwnProperty.call(argsObj, "device");
    const explicitDevice = hasExplicitDevice ? argsObj.device : undefined;

    if (hasExplicitDevice && explicitDevice !== undefined && typeof explicitDevice !== "string") {
      return {
        mode: "error",
        errorResult: buildStructuredErrorResult("INVALID_DEVICE_PARAM", `Invalid arguments for ${toolName}: args.device must be string.`),
      };
    }

    const cleanExplicitDevice = typeof explicitDevice === "string" ? explicitDevice.trim() : "";

    if (toolName === "localmcp_info" && cleanExplicitDevice.toLowerCase() === "list") {
      return { mode: "devices_list" };
    }

    let deviceSpec = cleanExplicitDevice;
    const cleanArgs = { ...argsObj };
    if (hasExplicitDevice) {
      delete cleanArgs.device;
    }

    if (toolName === "transfer_file") {
      const hasSrcDev = Object.prototype.hasOwnProperty.call(argsObj, "source_device") && argsObj.source_device !== undefined;
      const hasDstDev = Object.prototype.hasOwnProperty.call(argsObj, "target_device") && argsObj.target_device !== undefined;
      const hasPhoneLoc = Object.prototype.hasOwnProperty.call(argsObj, "phone_location") && argsObj.phone_location !== undefined;
      if (hasSrcDev || hasDstDev || hasPhoneLoc) {
        if (hasSrcDev && typeof argsObj.source_device !== "string") {
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult("INVALID_DEVICE_PARAM", "Invalid arguments for transfer_file: args.source_device must be string."),
          };
        }
        if (hasDstDev && typeof argsObj.target_device !== "string") {
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult("INVALID_DEVICE_PARAM", "Invalid arguments for transfer_file: args.target_device must be string."),
          };
        }
        if (hasPhoneLoc && typeof argsObj.phone_location !== "string") {
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult("INVALID_ARGUMENTS", "Invalid arguments for transfer_file: args.phone_location must be string."),
          };
        }
        if (cleanExplicitDevice) {
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult(
              "CONFLICTING_DEVICE",
              "Do not combine 'device' with 'source_device', 'target_device', or 'phone_location'."
            ),
          };
        }
        const cleanSrcDev = hasSrcDev ? argsObj.source_device.trim() : "";
        const cleanDstDev = hasDstDev ? argsObj.target_device.trim() : "";
        const cleanLoc = hasPhoneLoc ? argsObj.phone_location.trim().toLowerCase() : "";
        delete cleanArgs.source_device;
        delete cleanArgs.target_device;
        delete cleanArgs.phone_location;

        const sourceRes = resolveTarget(cleanSrcDev);
        if (sourceRes.kind === "ambiguous") {
          const list = sourceRes.candidates.map((c) => `${c.alias || c.hostname}(${c.deviceId})`).join(", ");
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult(
              "AMBIGUOUS_DEVICE",
              `Ambiguous source_device '${cleanSrcDev}'. Matches: ${list}.`,
              { candidates: sourceRes.candidates }
            ),
          };
        }
        if (sourceRes.kind === "not_found") {
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult(
              "PEER_NOT_FOUND",
              `Unknown source_device '${cleanSrcDev}'.`,
              { query: cleanSrcDev, availableDevices: sourceRes.available }
            ),
          };
        }
        const targetRes = resolveTarget(cleanDstDev);
        if (targetRes.kind === "ambiguous") {
          const list = targetRes.candidates.map((c) => `${c.alias || c.hostname}(${c.deviceId})`).join(", ");
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult(
              "AMBIGUOUS_DEVICE",
              `Ambiguous target_device '${cleanDstDev}'. Matches: ${list}.`,
              { candidates: targetRes.candidates }
            ),
          };
        }
        if (targetRes.kind === "not_found") {
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult(
              "PEER_NOT_FOUND",
              `Unknown target_device '${cleanDstDev}'.`,
              { query: cleanDstDev, availableDevices: targetRes.available }
            ),
          };
        }
        if (sourceRes.kind === "local" && targetRes.kind === "local") {
          if (cleanLoc) {
            return {
              mode: "error",
              errorResult: buildStructuredErrorResult(
                "INVALID_ARGUMENTS",
                "phone_location is only supported for cross-device transfers involving a mobile-node."
              ),
            };
          }
          return { mode: "local", cleanArgs };
        }
        const action = String(cleanArgs.action || "").trim().toLowerCase();
        if (action !== "copy") {
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult(
              "INVALID_ARGUMENTS",
              `Cross-device transfer_file only supports action='copy' (got '${action || "missing"}').`
            ),
          };
        }
        const phoneLocation = cleanLoc || "storage";
        if (phoneLocation !== "storage" && phoneLocation !== "inbox") {
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult(
              "INVALID_ARGUMENTS",
              `Invalid phone_location '${cleanLoc}'. Use 'storage' or 'inbox'.`
            ),
          };
        }
        if (typeof cleanArgs.path !== "string" || !cleanArgs.path.trim() || typeof cleanArgs.destination !== "string" || !cleanArgs.destination.trim()) {
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult(
              "INVALID_ARGUMENTS",
              "Cross-device transfer_file copy requires non-empty path and destination."
            ),
          };
        }
        for (const forbiddenKey of ["dataBase64", "url", "offset", "length", "truncate", "eof"]) {
          if (cleanArgs[forbiddenKey] !== undefined) {
            return {
              mode: "error",
              errorResult: buildStructuredErrorResult(
                "INVALID_ARGUMENTS",
                `Parameter '${forbiddenKey}' is not allowed for cross-device transfer_file copy.`
              ),
            };
          }
        }
        if (cleanArgs.recursive === true) {
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult(
              "INVALID_ARGUMENTS",
              "Cross-device phone file bridge currently supports single files only (recursive=true is not allowed)."
            ),
          };
        }
        const srcIsRemoteDesktop = sourceRes.kind === "remote" && !isMobileNodePeer(sourceRes.peer);
        const dstIsRemoteDesktop = targetRes.kind === "remote" && !isMobileNodePeer(targetRes.peer);
        if (srcIsRemoteDesktop || dstIsRemoteDesktop) {
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult(
              "UNSUPPORTED_CROSS_DEVICE_PAIR",
              "Cross-device phone file bridge only supports local <-> mobile-node and mobile-node <-> mobile-node pairs.",
              {
                sourceRole: sourceRes.kind === "local" ? "local" : sourceRes.peer.role,
                targetRole: targetRes.kind === "local" ? "local" : targetRes.peer.role,
              }
            ),
          };
        }
        return {
          mode: "cross_device_transfer",
          source: sourceRes,
          target: targetRes,
          phoneLocation,
          cleanArgs,
        };
      }
    }

    if ((toolName === "agent_dispatch" || toolName === "agent_notify") && (hasPeers() || String(cleanArgs.target || cleanArgs.to_agent || "").startsWith("@"))) {
      const fieldKey = toolName === "agent_dispatch" ? "target" : "to_agent";
      const parsedPrefix = parseAgentTargetDevicePrefix(cleanArgs[fieldKey]);
      if (parsedPrefix.hasPrefix) {
        if (deviceSpec) {
          const explicitRes = resolveTarget(deviceSpec);
          const prefixRes = resolveTarget(parsedPrefix.deviceQuery);
          const sameLocal = explicitRes.kind === "local" && prefixRes.kind === "local";
          const sameRemote =
            explicitRes.kind === "remote" &&
            prefixRes.kind === "remote" &&
            explicitRes.peer.deviceId === prefixRes.peer.deviceId;
          if (!sameLocal && !sameRemote) {
            return {
              mode: "error",
              errorResult: buildStructuredErrorResult(
                "CONFLICTING_DEVICE",
                `Conflicting target device specified in 'device' ('${deviceSpec}') and '${fieldKey}' ('@${parsedPrefix.deviceQuery}').`
              ),
            };
          }
        } else {
          deviceSpec = parsedPrefix.deviceQuery;
        }
        if (parsedPrefix.remainingTarget) {
          cleanArgs[fieldKey] = parsedPrefix.remainingTarget;
        } else {
          delete cleanArgs[fieldKey];
        }
      }
    }

    if (toolName === "agent_notify") {
      const linkSourceField = cleanArgs.to_agent ? "to_agent" : cleanArgs.anchor ? "anchor" : "";
      if (linkSourceField) {
        const parsedLink = parseSessionReadRef(cleanArgs[linkSourceField], { fallbackEngine: cleanArgs.engine || "" });
        if (parsedLink.kind === "deep_link" && parsedLink.deviceId) {
          if (deviceSpec) {
            const explicitRes = resolveTarget(deviceSpec);
            const linkRes = resolveTarget(parsedLink.deviceId);
            const sameLocal = explicitRes.kind === "local" && linkRes.kind === "local";
            const sameRemote =
              explicitRes.kind === "remote" &&
              linkRes.kind === "remote" &&
              explicitRes.peer.deviceId === linkRes.peer.deviceId;
            if (!sameLocal && !sameRemote) {
              return {
                mode: "error",
                errorResult: buildStructuredErrorResult(
                  "CONFLICTING_DEVICE",
                  `Conflicting target device specified in 'device' ('${deviceSpec}') and session link ('${parsedLink.deviceId}').`
                ),
              };
            }
          } else {
            deviceSpec = parsedLink.deviceId;
          }
          if (parsedLink.sessionKey) {
            cleanArgs.to_agent = parsedLink.sessionKey;
            if (linkSourceField === "anchor") {
              delete cleanArgs.anchor;
            }
          }
          if (parsedLink.engine && !cleanArgs.engine) {
            cleanArgs.engine = parsedLink.engine;
          }
        }
      }
    }

    if (!deviceSpec) {
      if (isPhoneToolName(toolName)) {
        const mobilePeers = listPeers().filter((p) => isMobileNodePeer(p));
        if (mobilePeers.length === 0) {
          return {
            mode: "error",
            errorResult: buildStructuredErrorResult(
              "NO_MOBILE_PEER",
              `No paired mobile-node device is available for '${toolName}'.`
            ),
          };
        }
        if (mobilePeers.length === 1) {
          return { mode: "remote", peer: mobilePeers[0], cleanArgs };
        }
        const list = mobilePeers.map((c) => `${c.alias || c.hostname}(${c.deviceId})`).join(", ");
        return {
          mode: "error",
          errorResult: buildStructuredErrorResult(
            "AMBIGUOUS_DEVICE",
            `Multiple mobile-node devices are paired for '${toolName}'. Specify device: ${list}.`,
            { candidates: mobilePeers.map(sanitizePeerForExport) }
          ),
        };
      }
      return { mode: "local", cleanArgs };
    }

    const resolution = resolveTarget(deviceSpec);
    if (resolution.kind === "local") {
      if (isPhoneToolName(toolName)) {
        return {
          mode: "error",
          errorResult: buildStructuredErrorResult(
            "UNSUPPORTED_ON_TARGET_DEVICE",
            `Tool '${toolName}' is only supported on Android mobile-node devices.`
          ),
        };
      }
      return { mode: "local", cleanArgs };
    }
    if (resolution.kind === "ambiguous") {
      const list = resolution.candidates.map((c) => `${c.alias || c.hostname}(${c.deviceId})`).join(", ");
      return {
        mode: "error",
        errorResult: buildStructuredErrorResult(
          "AMBIGUOUS_DEVICE",
          `Ambiguous target device '${deviceSpec}'. Matches: ${list}.`,
          { candidates: resolution.candidates }
        ),
      };
    }
    if (resolution.kind === "not_found") {
      const availText = resolution.available
        .map((d) => `${d.alias || d.hostname || d.deviceId}(${d.deviceId}:${d.status})`)
        .join(", ");
      return {
        mode: "error",
        errorResult: buildStructuredErrorResult(
          "PEER_NOT_FOUND",
          `Unknown target device '${deviceSpec}'. Available devices: ${availText}.`,
          { query: deviceSpec, availableDevices: resolution.available }
        ),
      };
    }

    if (isPhoneToolName(toolName) && !isMobileNodePeer(resolution.peer)) {
      return {
        mode: "error",
        errorResult: buildStructuredErrorResult(
          "UNSUPPORTED_ON_TARGET_DEVICE",
          `Tool '${toolName}' is only supported on Android mobile-node devices.`,
          { deviceId: resolution.peer.deviceId, role: resolution.peer.role }
        ),
      };
    }

    return {
      mode: "remote",
      peer: resolution.peer,
      cleanArgs,
    };
  }

  async function forwardToolViaTransport(peer, { name, arguments: args, caller = null, correlationId = "", timeoutMs }) {
    const rawPeer = resolvePeerCredentials(peer._raw || peer);
    const safeCorrelationId = normalizeCorrelationId(correlationId);
    if (isMobileNodePeer(rawPeer) || isMobileNodePeer(peer)) {
      return httpFallbackTransport.callTool(rawPeer, {
        name,
        arguments: args,
        caller,
        correlationId: safeCorrelationId,
        timeoutMs,
      });
    }
    const t = boundTransport;
    if (t) {
      if (typeof t.callTool === "function") {
        return t.callTool(rawPeer, {
          name,
          arguments: args,
          caller,
          ...(safeCorrelationId ? { correlationId: safeCorrelationId } : {}),
          timeoutMs,
        });
      }
      if (typeof t.invokeTool === "function") {
        return t.invokeTool(peer.deviceId, name, args, {
          caller,
          ...(safeCorrelationId ? { correlationId: safeCorrelationId } : {}),
          timeoutMs,
        });
      }
      if (typeof t.sendRpc === "function") {
        const live = getTransportPeerState(peer.deviceId);
        const hasHttpFallback = Boolean(buildPeerEndpointBase(rawPeer));
        const mustUseTransport = Boolean(live?.connected) || !hasHttpFallback || Boolean(live && live.lastOnlineAt);
        if (mustUseTransport) {
          if (live && !live.connected) {
            const offErr = new Error(`Peer '${peer.deviceId}' is currently ${live.status || "reconnecting"}.`);
            offErr.code = live.status === "reconnecting" ? "PEER_RECONNECTING" : "PEER_OFFLINE";
            throw offErr;
          }
          const rpcMeta = {
            ...(caller ? { caller } : {}),
            ...(safeCorrelationId ? { correlationId: safeCorrelationId } : {}),
          };
          const rpcPayload = {
            jsonrpc: "2.0",
            id: `peer_${randomBytes(6).toString("hex")}`,
            method: "tools/call",
            params: {
              name,
              arguments: args,
              ...(Object.keys(rpcMeta).length > 0 ? { _meta: rpcMeta } : {}),
            },
          };
          try {
            const rpcRes = await t.sendRpc(peer.deviceId, rpcPayload, timeoutMs);
            return rpcRes?.result !== undefined ? rpcRes.result : rpcRes;
          } catch (err) {
            if (isIdempotentToolCall(name, args) && isTransientTransportError(err)) {
              const afterState = getTransportPeerState(peer.deviceId);
              if (afterState?.connected) {
                const retryRes = await t.sendRpc(peer.deviceId, { ...rpcPayload, id: `peer_${randomBytes(6).toString("hex")}` }, timeoutMs);
                return retryRes?.result !== undefined ? retryRes.result : retryRes;
              }
              if (hasHttpFallback) {
                return httpFallbackTransport.callTool(rawPeer, {
                  name,
                  arguments: args,
                  caller,
                  correlationId: safeCorrelationId,
                  timeoutMs,
                });
              }
            }
            throw err;
          }
        }
      }
      if (typeof t.request === "function") {
        return t.request(
          peer.deviceId,
          "tools/call",
          {
            name,
            arguments: args,
            caller,
            ...(safeCorrelationId ? { correlationId: safeCorrelationId } : {}),
          },
          { timeoutMs }
        );
      }
    }
    return httpFallbackTransport.callTool(rawPeer, {
      name,
      arguments: args,
      caller,
      correlationId: safeCorrelationId,
      timeoutMs,
    });
  }

  async function callTool(toolName, rawArgs, authContext, localInvokeFn) {
    const route = resolveCallRoute(toolName, rawArgs);
    if (route.mode === "error") {
      return route.errorResult;
    }
    if (route.mode === "devices_list") {
      const self = getSelfDeviceInfo();
      const peers = listPublicPeers();
      const payload = {
        ok: true,
        action: "devices",
        self,
        count: peers.length,
        devices: peers,
      };
      return okResult(JSON.stringify(payload), payload);
    }
    if (route.mode === "local") {
      return localInvokeFn(route.cleanArgs);
    }

    const peer = route.peer;
    const correlationId = normalizeCorrelationId(authContext?.correlationId) || generateCorrelationId();
    const reqBytes = auditJsonByteLength(rawArgs);

    if (authContext?.kind === "peer" || authContext?.forwarded === true) {
      const result = buildStructuredErrorResult(
        "CROSS_DEVICE_HOP_DENIED",
        "Cross-device tool calls cannot be relayed through an inbound peer hop.",
        { tool: toolName, deviceId: peer.deviceId }
      );
      await audit?.record?.({
        tool: "peer_tool_forward",
        remoteTool: toolName,
        targetDevice: peer.deviceId,
        correlationId,
        forwarded: false,
        denied: true,
        errorCode: "CROSS_DEVICE_HOP_DENIED",
        ok: false,
        authKind: authContext?.kind || "unknown",
        durationMs: 0,
        reqBytes,
        resBytes: auditJsonByteLength(result),
      });
      return result;
    }

    if (authContext && authContext.kind !== "owner") {
      const callerPerm = classifyToolPermission(toolName, route.cleanArgs || {});
      let authErrMsg = "";
      if (auth && typeof auth.requireReadAuth === "function" && typeof auth.requireControlAuth === "function") {
        try {
          if (callerPerm.allowedInReadonly) {
            auth.requireReadAuth(authContext);
          } else {
            auth.requireControlAuth(rawArgs?.control_pin, authContext);
          }
        } catch (err) {
          authErrMsg = err instanceof Error ? err.message : String(err || "Unauthorized");
        }
      } else if (authContext.kind === "anonymous") {
        authErrMsg = callerPerm.allowedInReadonly ? "Read authorization required." : "Control authorization required.";
      } else if (authContext.kind === "oauth") {
        const scopes = String(authContext.scope || "").split(/\s+/).filter(Boolean);
        if (callerPerm.allowedInReadonly) {
          if (!scopes.includes("local.read") && !scopes.includes("local.control")) {
            authErrMsg = "OAuth read scope required.";
          }
        } else if (!scopes.includes("local.control")) {
          authErrMsg = "Control authorization required (OAuth local.control scope required).";
        }
      }
      if (authErrMsg) {
        const result = buildStructuredErrorResult("UNAUTHORIZED", authErrMsg, {
          tool: toolName,
          deviceId: peer.deviceId,
        });
        await audit?.record?.({
          tool: "peer_tool_forward",
          remoteTool: toolName,
          targetDevice: peer.deviceId,
          correlationId,
          forwarded: false,
          denied: true,
          errorCode: "UNAUTHORIZED",
          ok: false,
          authKind: authContext?.kind || "unknown",
          durationMs: 0,
          reqBytes,
          resBytes: auditJsonByteLength(result),
        });
        return result;
      }
    }

    if (!peer.online) {
      const offlineStatus = peer.status === "reconnecting" ? "reconnecting" : "offline";
      const offlineCode = offlineStatus === "reconnecting" ? "PEER_RECONNECTING" : "PEER_OFFLINE";
      const result = buildPeerOfflineResult({ peer, status: offlineStatus, actionLabel: `run '${toolName}'` });
      await audit?.record?.({
        tool: "peer_tool_forward",
        remoteTool: toolName,
        targetDevice: peer.deviceId,
        correlationId,
        forwarded: false,
        errorCode: offlineCode,
        ok: false,
        authKind: authContext?.kind || "unknown",
        durationMs: 0,
        reqBytes,
        resBytes: auditJsonByteLength(result),
      });
      return result;
    }

    if (isMobileNodePeer(peer) && normalizePeerPermission(peer) === "readonly") {
      const permCheck = classifyToolPermission(toolName, route.cleanArgs || {});
      if (!permCheck.allowedInReadonly) {
        const result = buildStructuredErrorResult("PEER_PERMISSION_DENIED", permCheck.reason, {
          permission: "readonly",
          tool: toolName,
          deviceId: peer.deviceId,
        });
        await audit?.record?.({
          tool: "peer_tool_forward",
          remoteTool: toolName,
          targetDevice: peer.deviceId,
          correlationId,
          forwarded: false,
          permission: "readonly",
          denied: true,
          errorCode: "PEER_PERMISSION_DENIED",
          ok: false,
          authKind: authContext?.kind || "unknown",
          durationMs: 0,
          reqBytes,
          resBytes: auditJsonByteLength(result),
        });
        return result;
      }
    }

    const started = Date.now();
    const rawStepList = Array.isArray(route.cleanArgs?.steps)
      ? route.cleanArgs.steps
      : Array.isArray(route.cleanArgs?.actions)
        ? route.cleanArgs.actions
        : null;
    let requestedTimeoutMs = rpcTimeoutMs;
    if (route.cleanArgs?.timeoutMs) {
      requestedTimeoutMs = Number(route.cleanArgs.timeoutMs) + 5000;
    } else if (route.cleanArgs?.timeout_ms) {
      requestedTimeoutMs = Number(route.cleanArgs.timeout_ms) + 10_000;
    } else if (isPhoneToolName(toolName) && rawStepList) {
      requestedTimeoutMs = rawStepList.length * 8000 + 15_000;
    }
    const timeoutMs = Math.min(
      Math.max(Number(requestedTimeoutMs) || rpcTimeoutMs, 5000),
      MAX_RPC_TIMEOUT_MS
    );
    const selfDeviceId = String(config?.state?.deviceId || "").trim();
    const forwardArgs = { ...route.cleanArgs };
    delete forwardArgs.control_pin;
    if (selfDeviceId && (toolName === "agent_notify" || toolName === "agent_dispatch")) {
      const callerObj = authContext?.caller || null;
      const rawReplyCandidate = String(
        forwardArgs.reply_to ||
          forwardArgs.from_agent ||
          callerObj?.replyTo ||
          callerObj?.id ||
          forwardArgs.from_session ||
          callerObj?.sessionId ||
          ""
      ).trim();
      if (rawReplyCandidate && !rawReplyCandidate.startsWith("@") && !rawReplyCandidate.startsWith("peer:")) {
        forwardArgs.reply_to = `@${selfDeviceId}/${rawReplyCandidate}`;
      }
    }
    try {
      const remoteResult = await forwardToolViaTransport(peer, {
        name: toolName,
        arguments: forwardArgs,
        caller: authContext?.caller || null,
        correlationId,
        timeoutMs,
      });
      const ok = !remoteResult?.isError;
      const remoteErrorCode = !ok ? extractSafeAuditErrorCode(remoteResult, "REMOTE_TOOL_ERROR") : "";
      const isDenied =
        !ok &&
        (remoteErrorCode === "PEER_PERMISSION_DENIED" ||
          remoteErrorCode === "PEER_REVOKED" ||
          remoteResult?.structuredContent?.denied === true);
      const result = remoteResult && typeof remoteResult === "object" && remoteResult.structuredContent && typeof remoteResult.structuredContent === "object"
        ? {
            ...remoteResult,
            structuredContent: {
              ...remoteResult.structuredContent,
              remoteDevice: {
                deviceId: peer.deviceId,
                alias: peer.alias,
                hostname: peer.hostname,
                platform: peer.platform,
                transportMode: peer.transportMode,
              },
            },
          }
        : remoteResult;
      await audit?.record?.({
        tool: "peer_tool_forward",
        remoteTool: toolName,
        targetDevice: peer.deviceId,
        correlationId,
        forwarded: true,
        ok,
        ...(isDenied ? { denied: true } : {}),
        ...(remoteErrorCode ? { errorCode: remoteErrorCode } : {}),
        authKind: authContext?.kind || "unknown",
        durationMs: Date.now() - started,
        reqBytes,
        resBytes: auditJsonByteLength(result),
      });
      return result;
    } catch (err) {
      const code = String(err?.code || "").trim().toUpperCase();
      let errorCode = extractSafeAuditErrorCode(null, code || "PEER_CALL_FAILED") || "PEER_CALL_FAILED";
      if (code === "PEER_RECONNECTING") {
        errorCode = "PEER_RECONNECTING";
      } else if (code === "PEER_OFFLINE" || code === "ECONNREFUSED" || code === "ECONNRESET") {
        errorCode = "PEER_OFFLINE";
      } else if (code === "PEER_TIMEOUT") {
        errorCode = "PEER_TIMEOUT";
      }
      const wasDenied =
        errorCode === "PEER_PERMISSION_DENIED" ||
        errorCode === "PEER_REVOKED" ||
        errorCode === "PEER_REJECTED";
      const wasForwarded =
        errorCode !== "PEER_OFFLINE" &&
        errorCode !== "PEER_RECONNECTING" &&
        errorCode !== "PEER_NO_ENDPOINT";
      let result;
      if (code === "PEER_OFFLINE" || code === "PEER_RECONNECTING" || code === "ECONNREFUSED" || code === "ECONNRESET") {
        result = buildPeerOfflineResult({
          peer,
          status: code === "PEER_RECONNECTING" ? "reconnecting" : "offline",
          actionLabel: `run '${toolName}'`,
        });
      } else if (code === "PEER_TIMEOUT") {
        result = buildStructuredErrorResult(
          "PEER_TIMEOUT",
          err.message || `Timed out waiting for peer '${peer.name}' to run '${toolName}'.`,
          { deviceId: peer.deviceId, alias: peer.alias, status: peer.status, lastOnlineAt: peer.lastOnlineAt }
        );
      } else {
        result = buildStructuredErrorResult(code || "PEER_CALL_FAILED", err?.message || `Remote call '${toolName}' failed.`, {
          deviceId: peer.deviceId,
          alias: peer.alias,
        });
      }
      await audit?.record?.({
        tool: "peer_tool_forward",
        remoteTool: toolName,
        targetDevice: peer.deviceId,
        correlationId,
        forwarded: wasForwarded,
        ok: false,
        ...(wasDenied ? { denied: true } : {}),
        errorCode,
        authKind: authContext?.kind || "unknown",
        durationMs: Date.now() - started,
        reqBytes,
        resBytes: auditJsonByteLength(result),
      });
      return result;
    }
  }

  function resolveInboundPeerContext({ peerDeviceId = "", permission = "", caller = null } = {}) {
    const cleanId = String(peerDeviceId || "").trim();
    const rawPeers = readRawStorePeers();
    const localRecord = cleanId
      ? rawPeers.find((item) => String(item?.deviceId || item?.id || "").trim() === cleanId) || null
      : null;
    if (localRecord && (localRecord.revoked || localRecord.removed)) {
      return { allowed: false, reason: `Peer '${cleanId}' has been revoked on this device.` };
    }
    const storePerm = localRecord ? normalizePeerPermission(localRecord) : "";
    const connPerm = permission ? normalizePeerPermission(permission) : "";
    const effectivePermission =
      config?.state?.readOnly || storePerm === "readonly" || connPerm === "readonly" ? "readonly" : "readwrite";

    return {
      allowed: true,
      peerDeviceId: cleanId,
      localRecord,
      permission: effectivePermission,
      authContext: {
        kind: "peer",
        peerId: cleanId,
        permission: effectivePermission,
        scope: effectivePermission === "readonly" ? "local.read" : "local.control",
        caller: cleanId ? { id: `peer:${cleanId}`, clientName: "peer-gateway", channel: "peer", explicit: false } : undefined,
      },
    };
  }

  async function executeInboundToolCall({
    peerDeviceId = "",
    permission = "",
    name,
    arguments: args = {},
    caller = null,
    correlationId = "",
  } = {}) {
    const started = Date.now();
    const toolName = String(name || "").trim();
    const cleanCorrelationId = normalizeCorrelationId(correlationId);
    const knownTools = boundRegistry?.descriptorsFor?.({ kind: "secret-key" }) || [];
    const auditToolName = knownTools.some((tool) => tool.name === toolName) ? toolName : "peer_tool_inbound";
    if (!boundRegistry) {
      return buildStructuredErrorResult("GATEWAY_NOT_READY", "Local tool registry is not attached.");
    }
    const resolved = resolveInboundPeerContext({ peerDeviceId, permission, caller });
    if (!resolved.allowed) {
      const cleanPeerId = String(peerDeviceId || "").trim();
      const result = buildStructuredErrorResult("PEER_REVOKED", resolved.reason, { peerDeviceId });
      await audit?.record?.({
        tool: auditToolName,
        peerDeviceId: cleanPeerId || undefined,
        ...(cleanCorrelationId ? { correlationId: cleanCorrelationId } : {}),
        forwarded: true,
        denied: true,
        errorCode: "PEER_REVOKED",
        ok: false,
        authKind: "peer",
        durationMs: Date.now() - started,
        reqBytes: auditJsonByteLength(args),
        resBytes: auditJsonByteLength(result),
      });
      return result;
    }

    const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? { ...args } : {};
    delete safeArgs.device;

    let effectiveAuthContext = {
      ...resolved.authContext,
      forwarded: true,
      ...(cleanCorrelationId ? { correlationId: cleanCorrelationId } : {}),
    };
    const effectiveCallerId = effectiveAuthContext?.caller?.id ? String(effectiveAuthContext.caller.id) : undefined;
    if (resolved.localRecord?.contactType === "contact") {
      const contactCheck = classifyExternalContactToolCall(toolName, safeArgs);
      if (!contactCheck.allowed || config?.state?.readOnly) {
        const result = buildStructuredErrorResult("PEER_PERMISSION_DENIED", contactCheck.reason || "This operation is unavailable to external contacts.", { permission: "readonly", tool: toolName });
        await audit?.record?.({ tool: auditToolName, peerDeviceId: resolved.peerDeviceId || undefined, ...(cleanCorrelationId ? { correlationId: cleanCorrelationId } : {}), forwarded: true, permission: "readonly", denied: true, errorCode: "PEER_PERMISSION_DENIED", ok: false, authKind: "peer", durationMs: Date.now() - started, reqBytes: auditJsonByteLength(safeArgs), resBytes: auditJsonByteLength(result), ...(effectiveCallerId ? { caller: effectiveCallerId } : {}) });
        return result;
      }
      effectiveAuthContext = { ...effectiveAuthContext, permission: "readonly", scope: "local.read", peerDeviceId: resolved.peerDeviceId, contactType: "contact", externalRoomPost: true };
      return boundRegistry.callTool({ params: { name: toolName, arguments: safeArgs } }, effectiveAuthContext);
    }
    if (resolved.permission === "readonly") {
      const check = classifyToolPermission(toolName, safeArgs);
      const extAllowed =
        !check.allowedInReadonly &&
        resolved.localRecord?.contactType === "contact" &&
        !config?.state?.readOnly
          ? classifyExternalContactToolCall(toolName, safeArgs, resolved.localRecord)
          : null;
      if (!check.allowedInReadonly && !extAllowed?.allowed) {
        const result = buildStructuredErrorResult("PEER_PERMISSION_DENIED", extAllowed?.reason || check.reason, {
          permission: "readonly",
          tool: toolName,
          deviceId: config?.state?.deviceId || "",
        });
        await audit?.record?.({
          tool: auditToolName,
          peerDeviceId: resolved.peerDeviceId || undefined,
          ...(cleanCorrelationId ? { correlationId: cleanCorrelationId } : {}),
          forwarded: true,
          permission: "readonly",
          denied: true,
          errorCode: "PEER_PERMISSION_DENIED",
          ok: false,
          authKind: "peer",
          durationMs: Date.now() - started,
          reqBytes: auditJsonByteLength(safeArgs),
          resBytes: auditJsonByteLength(result),
          ...(effectiveCallerId ? { caller: effectiveCallerId } : {}),
        });
        return result;
      }
      if (extAllowed?.allowed) {
        const isRoomPost = toolName === "agent_notify" && String(safeArgs.action || "").trim().toLowerCase() === "room_post";
        effectiveAuthContext = isRoomPost
          ? { ...effectiveAuthContext, peerDeviceId: resolved.peerDeviceId, contactType: "contact", externalRoomPost: true }
          : { ...effectiveAuthContext, permission: "readwrite", scope: "local.control", contactType: "contact" };
      }
    }

    return boundRegistry.callTool(
      { params: { name: toolName, arguments: safeArgs } },
      effectiveAuthContext
    );
  }

  async function handleInboundRpc(
    jsonRpcReq,
    { peerDeviceId = "", permission = "", caller = null, correlationId = "" } = {}
  ) {
    if (!jsonRpcReq || typeof jsonRpcReq !== "object") {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const id = jsonRpcReq.id ?? null;
    const method = String(jsonRpcReq.method || "");
    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "tools/list") {
      const resolved = resolveInboundPeerContext({ peerDeviceId, permission, caller });
      if (!resolved.allowed) {
        return { jsonrpc: "2.0", id, error: { code: -32001, message: resolved.reason } };
      }
      const tools = boundRegistry ? boundRegistry.descriptorsFor(resolved.authContext) : [];
      return { jsonrpc: "2.0", id, result: { tools } };
    }
    if (method === "tools/call") {
      const effectiveCorrelationId = normalizeCorrelationId(correlationId || jsonRpcReq.params?._meta?.correlationId);
      const effectiveCaller = caller || jsonRpcReq.params?._meta?.caller || null;
      const result = await executeInboundToolCall({
        peerDeviceId,
        permission,
        name: jsonRpcReq.params?.name,
        arguments: jsonRpcReq.params?.arguments,
        caller: effectiveCaller,
        correlationId: effectiveCorrelationId,
      });
      return { jsonrpc: "2.0", id, result };
    }
    if (method === "ui/http" || method === "peer/ui/http") {
      const p = jsonRpcReq.params || {};
      const subPath = String(p.subPath || "/");
      const queryString = String(p.queryString || "");
      const reqMethod = String(p.method || "GET").toUpperCase();
      const bodyBuf = p.bodyBase64 ? Buffer.from(String(p.bodyBase64), "base64") : Buffer.alloc(0);
      const fakeReq = new EventEmitter();
      fakeReq.method = reqMethod;
      fakeReq.url = `/api/ui${subPath === "/" ? "" : subPath}${queryString ? `?${queryString}` : ""}`;
      fakeReq.headers = { ...(p.headers && typeof p.headers === "object" ? p.headers : {}) };
      fakeReq.socket = { remoteAddress: "127.0.0.1", encrypted: false };
      fakeReq[Symbol.asyncIterator] = async function* () {
        if (bodyBuf.length > 0) yield bodyBuf;
      };
      const mappedUrl = new URL(fakeReq.url, "http://localhost");
      let statusCode = 200;
      let respHeaders = {};
      const outChunks = [];
      let ended = false;
      const fakeRes = await new Promise((resolve) => {
        const resObj = Object.assign(new EventEmitter(), {
          headersSent: false,
          writableEnded: false,
          destroyed: false,
          req: fakeReq,
          writeHead(code, hdrs = {}) {
            statusCode = Number(code) || 200;
            respHeaders = { ...respHeaders, ...hdrs };
            resObj.headersSent = true;
            return resObj;
          },
          setHeader(k, v) {
            respHeaders[String(k).toLowerCase()] = v;
          },
          getHeader(k) {
            return respHeaders[String(k).toLowerCase()];
          },
          flushHeaders() {
            resObj.headersSent = true;
          },
          write(chunk) {
            if (chunk !== undefined && chunk !== null) {
              outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            }
            return true;
          },
          end(chunk) {
            if (chunk !== undefined && chunk !== null) {
              outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            }
            if (!ended) {
              ended = true;
              resObj.writableEnded = true;
              resolve({ statusCode, headers: respHeaders, bodyBase64: Buffer.concat(outChunks).toString("base64") });
            }
          },
          destroy() {
            resObj.destroyed = true;
          },
        });
        executeInboundUiRequest(fakeReq, resObj, mappedUrl, { peerDeviceId, permission }).then((handled) => {
          if (!handled && !ended) {
            ended = true;
            resolve({ statusCode: 404, headers: { "content-type": "application/json" }, bodyBase64: Buffer.from('{"ok":false,"error":"Not Found"}').toString("base64") });
          }
        }).catch((err) => {
          if (!ended) {
            ended = true;
            resolve({ statusCode: 500, headers: { "content-type": "application/json" }, bodyBase64: Buffer.from(JSON.stringify({ ok: false, error: err?.message || "Internal error" })).toString("base64") });
          }
        });
      });
      return { jsonrpc: "2.0", id, result: fakeRes };
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  function extractUiProxyTarget(req, url) {
    const pathname = url.pathname;
    if (pathname === "/api/peers" || pathname === "/api/ui/peers") {
      return { kind: "list_peers" };
    }
    const pathMatch = pathname.match(/^\/api\/peers\/([^/]+)\/ui(\/.*)?$/);
    if (pathMatch) {
      let deviceSpec = pathMatch[1];
      try {
        deviceSpec = decodeURIComponent(pathMatch[1]);
      } catch {}
      const subPath = pathMatch[2] || "/";
      const nextParams = new URLSearchParams(url.search);
      nextParams.delete("device");
      return {
        kind: "proxy",
        deviceSpec,
        subPath,
        rewrittenPath: subPath === "/" ? "/api/ui" : `/api/ui${subPath}`,
        queryString: nextParams.toString(),
      };
    }

    if (pathname.startsWith("/api/ui/")) {
      const headerDevice = String(req.headers["x-localmcp-device"] || "").trim();
      const queryDevice = String(url.searchParams.get("device") || "").trim();
      const deviceSpec = headerDevice || queryDevice;
      if (deviceSpec) {
        const subPath = pathname.slice("/api/ui".length) || "/";
        const nextParams = new URLSearchParams(url.search);
        nextParams.delete("device");
        return {
          kind: "proxy",
          deviceSpec,
          subPath,
          rewrittenPath: pathname,
          queryString: nextParams.toString(),
        };
      }
    }

    return null;
  }

  async function forwardUiHttpViaTransport(peer, ctx) {
    const rawPeer = resolvePeerCredentials(peer._raw || peer);
    const t = boundTransport;
    if (t) {
      if (typeof t.proxyUiHttp === "function") {
        return t.proxyUiHttp(rawPeer, ctx);
      }
      if (typeof t.proxyHttp === "function") {
        return t.proxyHttp(rawPeer, ctx);
      }
      const live = getTransportPeerState(peer.deviceId);
      const useTunnelRpc = Boolean(live?.connected) || (!buildPeerEndpointBase(rawPeer) && (typeof t.sendRpc === "function" || typeof t.request === "function"));
      const cleanHeaders = Object.fromEntries(
        Object.entries(ctx.req?.headers || {}).filter(([k]) => {
          const lk = k.toLowerCase();
          return !HOP_BY_HOP_HEADERS.has(lk) && lk !== "cookie" && lk !== "authorization" && lk !== "x-secret-key" && lk !== "accept-encoding";
        })
      );
      const isSse =
        ctx.subPath === "/stream" ||
        String(ctx.req?.headers?.accept || "").toLowerCase().includes("text/event-stream");
      if (useTunnelRpc && isSse && typeof t.openStream === "function") {
        const peerStream = await t.openStream(
          peer.deviceId,
          {
            kind: "ui_http_sse",
            subPath: ctx.subPath || "/stream",
            queryString: ctx.queryString || "",
            headers: cleanHeaders,
          },
          8_000
        );
        let headParsed = false;
        let carry = Buffer.alloc(0);
        const marker = Buffer.from("\n\n", "utf8");
        const onReqClose = () => {
          try {
            peerStream.end();
          } catch {}
        };
        ctx.res.once("close", onReqClose);
        ctx.req.once("aborted", onReqClose);
        try {
          for await (const chunk of peerStream) {
            if (ctx.res.writableEnded) break;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ""));
            if (!headParsed) {
              carry = Buffer.concat([carry, buf]);
              const idx = carry.indexOf(marker);
              if (idx >= 0) {
                const headText = carry.slice(0, idx).toString("utf8");
                const rest = carry.slice(idx + marker.length);
                carry = Buffer.alloc(0);
                headParsed = true;
                if (headText.startsWith("LOCALMCP_STREAM_HEAD ")) {
                  try {
                    const metaHead = JSON.parse(headText.slice("LOCALMCP_STREAM_HEAD ".length));
                    const outHeaders = {};
                    for (const [k, v] of Object.entries(metaHead?.headers || {})) {
                      const lk = k.toLowerCase();
                      if (HOP_BY_HOP_HEADERS.has(lk) || lk === "set-cookie") continue;
                      if (v !== undefined) outHeaders[k] = v;
                    }
                    Object.assign(outHeaders, ctx.res._lmcpUiHeaders || {});
                    outHeaders["X-LocalMCP-Peer-Device"] = String(peer.deviceId || "");
                    ctx.res.writeHead(Number(metaHead?.statusCode || 200), outHeaders);
                    ctx.res.flushHeaders?.();
                    if (rest.length > 0 && !ctx.res.writableEnded) ctx.res.write(rest);
                    continue;
                  } catch {}
                }
                ctx.res.writeHead(200, {
                  ...(ctx.res._lmcpUiHeaders || {}),
                  "content-type": "text/event-stream; charset=utf-8",
                  "cache-control": "no-cache",
                  connection: "keep-alive",
                  "X-LocalMCP-Peer-Device": String(peer.deviceId || ""),
                });
                ctx.res.flushHeaders?.();
                if (rest.length > 0 && !ctx.res.writableEnded) ctx.res.write(rest);
              }
              continue;
            }
            if (!ctx.res.writableEnded) ctx.res.write(buf);
          }
        } catch {
        } finally {
          ctx.res.removeListener?.("close", onReqClose);
          ctx.req.removeListener?.("aborted", onReqClose);
          if (!ctx.res.writableEnded) ctx.res.end();
        }
        return true;
      }
      if (useTunnelRpc && (typeof t.sendRpc === "function" || typeof t.request === "function")) {
        const params = {
          method: ctx.req?.method || "GET",
          subPath: ctx.subPath || "/",
          queryString: ctx.queryString || "",
          headers: cleanHeaders,
          ...(ctx.bodyBuffer && ctx.bodyBuffer.length > 0 ? { bodyBase64: ctx.bodyBuffer.toString("base64") } : {}),
        };
        const rpcPayload = {
          jsonrpc: "2.0",
          id: `ui_${randomBytes(6).toString("hex")}`,
          method: "ui/http",
          params,
        };
        const rawRes =
          typeof t.sendRpc === "function"
            ? await t.sendRpc(peer.deviceId, rpcPayload, DEFAULT_HTTP_PROXY_TIMEOUT_MS)
            : await t.request(peer.deviceId, "ui/http", params, { timeoutMs: DEFAULT_HTTP_PROXY_TIMEOUT_MS });
        const result = rawRes?.result !== undefined ? rawRes.result : rawRes;
        if (Number(result?.statusCode) === 401) {
          sendGatewayJson(
            ctx.res,
            502,
            {
              ok: false,
              code: "PEER_AUTH_FAILED",
              deviceId: peer.deviceId || "",
              error: "Target peer rejected hub forwarding credentials.",
            },
            { "X-LocalMCP-Peer-Device": String(peer.deviceId || "") }
          );
          return true;
        }
        const outHeaders = {};
        for (const [k, v] of Object.entries(result?.headers || {})) {
          const lk = k.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(lk) || lk === "set-cookie" || lk === "content-encoding" || lk === "content-length") continue;
          if (ctx.res._lmcpUiCorsManaged && lk.startsWith("access-control-")) continue;
          if (v !== undefined) outHeaders[k] = v;
        }
        Object.assign(outHeaders, ctx.res._lmcpUiHeaders || {});
        outHeaders["X-LocalMCP-Peer-Device"] = String(peer.deviceId || "");
        const bodyBuf = result?.bodyBase64 ? Buffer.from(String(result.bodyBase64), "base64") : Buffer.alloc(0);
        outHeaders["Content-Length"] = String(bodyBuf.length);
        ctx.res.writeHead(Number(result?.statusCode || 200), outHeaders);
        if (ctx.req?.method === "HEAD") {
          ctx.res.end();
        } else {
          ctx.res.end(bodyBuf);
        }
        return true;
      }
    }
    return httpFallbackTransport.proxyHttp(rawPeer, ctx);
  }

  async function forwardUiWsViaTransport(peer, ctx) {
    const rawPeer = resolvePeerCredentials(peer._raw || peer);
    const t = boundTransport;
    if (t) {
      if (typeof t.proxyUiWs === "function") {
        return t.proxyUiWs(rawPeer, ctx);
      }
      if (typeof t.proxyWs === "function") {
        return t.proxyWs(rawPeer, ctx);
      }
      const live = getTransportPeerState(peer.deviceId);
      if (typeof t.openStream === "function" && (live?.connected || !buildPeerEndpointBase(rawPeer))) {
        let peerStream;
        try {
          peerStream = await t.openStream(
            peer.deviceId,
            { kind: "ui_ws", queryString: ctx.queryString || "" },
            8_000
          );
        } catch (err) {
          try {
            const msg = JSON.stringify({
              ok: false,
              code: "PEER_OFFLINE",
              deviceId: peer.deviceId || "",
              error: err?.message || "Upstream peer stream unavailable.",
            });
            ctx.socket.write(
              `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\n\r\n${msg}`
            );
            ctx.socket.destroy();
          } catch {}
          return true;
        }

        let clientWs = null;
        clientWs = acceptWebSocketUpgrade(ctx.req, ctx.socket, ctx.head, {
          keepaliveMs: 25_000,
          extraHeaders: {
            ...(ctx.extraHeaders || {}),
            "X-LocalMCP-Peer-Device": String(peer.deviceId || ""),
          },
          onText(text) {
            if (!peerStream.closed && !peerStream.ended) {
              peerStream.write(`${JSON.stringify({ kind: "text", data: text })}\n`);
            }
          },
          onClose() {
            try {
              peerStream.end();
            } catch {}
          },
        });
        if (!clientWs) {
          try {
            peerStream.end();
          } catch {}
          return true;
        }
        void (async () => {
          let carry = "";
          let exitCode = 1001;
          let exitReason = "peer_closed";
          try {
            for await (const chunk of peerStream) {
              if (clientWs.closed) break;
              carry += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
              let nlIdx;
              while ((nlIdx = carry.indexOf("\n")) >= 0) {
                const rawLine = carry.slice(0, nlIdx).trim();
                carry = carry.slice(nlIdx + 1);
                if (!rawLine) continue;
                let frame = null;
                try {
                  frame = JSON.parse(rawLine);
                } catch {
                  frame = { kind: "text", data: rawLine };
                }
                if (frame?.kind === "text" && typeof frame.data === "string") {
                  clientWs.sendText(frame.data);
                }
              }
            }
          } catch {
            exitCode = 1006;
            exitReason = "peer_error";
          } finally {
            if (!clientWs.closed) {
              clientWs.close(exitCode, exitReason);
            }
          }
        })();
        return true;
      }
    }
    return httpFallbackTransport.proxyWs(rawPeer, ctx);
  }

  async function handleUiProxyRequest(req, res, url, { checkSameOriginPost, isUiAuthenticated, handleLocalUi }) {
    const target = extractUiProxyTarget(req, url);
    if (!target) return false;

    if (checkSameOriginPost && !checkSameOriginPost(req)) {
      sendGatewayJson(res, 403, { ok: false, error: "Invalid origin" });
      return true;
    }
    if (isUiAuthenticated && !isUiAuthenticated(req, url)) {
      sendGatewayJson(res, 401, { ok: false, error: "Unauthorized" });
      return true;
    }

    if (target.kind === "list_peers") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendGatewayJson(res, 405, { ok: false, error: "Method Not Allowed" });
        return true;
      }
      const peers = listPublicPeers();
      sendGatewayJson(res, 200, {
        ok: true,
        self: getSelfDeviceInfo(),
        count: peers.length,
        devices: peers,
      });
      return true;
    }

    const resolution = resolveTarget(target.deviceSpec);
    if (resolution.kind === "local") {
      const localUrl = new URL(url.toString());
      localUrl.pathname = target.rewrittenPath;
      localUrl.search = target.queryString ? `?${target.queryString}` : "";
      if (typeof handleLocalUi === "function") {
        return handleLocalUi(req, res, localUrl);
      }
      return false;
    }
    if (resolution.kind === "ambiguous") {
      sendGatewayJson(res, 409, {
        ok: false,
        code: "AMBIGUOUS_DEVICE",
        error: `Ambiguous target device '${target.deviceSpec}'.`,
        candidates: resolution.candidates,
      });
      return true;
    }
    if (resolution.kind === "not_found") {
      sendGatewayJson(res, 404, {
        ok: false,
        code: "PEER_NOT_FOUND",
        error: `Unknown target device '${target.deviceSpec}'.`,
        availableDevices: resolution.available,
      });
      return true;
    }

    const peer = resolution.peer;
    if (!peer.online) {
      const offline = buildPeerOfflineResult({ peer, actionLabel: "access Remote Workbench API" }).structuredContent;
      sendGatewayJson(res, 503, offline, { "X-LocalMCP-Peer-Device": String(peer.deviceId || "") });
      return true;
    }

    let bodyBuffer = null;
    if (req.method !== "GET" && req.method !== "HEAD") {
      try {
        bodyBuffer = await readStreamWithLimit(req, MAX_HTTP_PROXY_BODY_BYTES);
      } catch (err) {
        sendGatewayJson(res, err instanceof RangeError ? 413 : 400, { ok: false, error: err?.message || "Invalid request body" });
        return true;
      }
    }

    await forwardUiHttpViaTransport(peer, {
      req,
      res,
      subPath: target.subPath,
      queryString: target.queryString,
      bodyBuffer,
    });
    return true;
  }

  async function handleUiProxyUpgrade(
    req,
    socket,
    head,
    url,
    { checkSameOriginRequest, isUiAuthenticated, handleLocalUpgrade, extraHeaders = null }
  ) {
    const target = extractUiProxyTarget(req, url);
    if (!target || target.kind !== "proxy" || target.subPath !== "/ws") {
      return false;
    }

    if (checkSameOriginRequest && !checkSameOriginRequest(req)) {
      try {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
      } catch {}
      return true;
    }
    if (isUiAuthenticated && !isUiAuthenticated(req, url)) {
      try {
        socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\n\r\n{"ok":false,"error":"Unauthorized"}');
        socket.destroy();
      } catch {}
      return true;
    }

    const resolution = resolveTarget(target.deviceSpec);
    if (resolution.kind === "local") {
      const localUrl = new URL(url.toString());
      localUrl.pathname = "/api/ui/ws";
      localUrl.search = target.queryString ? `?${target.queryString}` : "";
      if (typeof handleLocalUpgrade === "function") {
        return handleLocalUpgrade(req, socket, head, localUrl);
      }
      return false;
    }
    if (resolution.kind !== "remote") {
      try {
        const body = JSON.stringify({
          ok: false,
          code: resolution.kind === "ambiguous" ? "AMBIGUOUS_DEVICE" : "PEER_NOT_FOUND",
          error: `Target device '${target.deviceSpec}' could not be resolved.`,
        });
        socket.write(`HTTP/1.1 404 Not Found\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\n\r\n${body}`);
        socket.destroy();
      } catch {}
      return true;
    }

    const peer = resolution.peer;
    if (!peer.online) {
      try {
        const offline = buildPeerOfflineResult({ peer, actionLabel: "connect WebSocket stream" }).structuredContent;
        socket.write(
          `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\n\r\n${JSON.stringify(offline)}`
        );
        socket.destroy();
      } catch {}
      return true;
    }

    await forwardUiWsViaTransport(peer, {
      req,
      socket,
      head,
      queryString: target.queryString,
      extraHeaders,
    });
    return true;
  }

  function authenticateInboundHttpPeer(req, url) {
    const headerPeerId = String(req.headers["x-localmcp-peer-id"] || "").trim();
    const verifiedPeer = auth?.authenticatePeer?.(req, url) || null;
    const rawPeers = readRawStorePeers();

    if (verifiedPeer) {
      if (headerPeerId && headerPeerId !== verifiedPeer.deviceId) {
        return { ok: false, status: 403, error: "Peer identity mismatch." };
      }
      const localRecord = rawPeers.find((item) => String(item?.deviceId || item?.id || "").trim() === verifiedPeer.deviceId) || null;
      if (localRecord && (localRecord.revoked || localRecord.removed)) {
        return { ok: false, status: 403, error: "Peer pairing revoked." };
      }
      const resolved = resolveInboundPeerContext({
        peerDeviceId: verifiedPeer.deviceId,
        permission: verifiedPeer.permission,
      });
      if (!resolved.allowed) {
        return { ok: false, status: 403, error: resolved.reason };
      }
      return { ok: true, ...resolved };
    }

    const providedToken = String(
      req.headers["x-peer-token"] || req.headers["x-localmcp-peer-token"] || req.headers["x-secret-key"] || ""
    ).trim();
    const localRecord = headerPeerId
      ? rawPeers.find((item) => String(item?.deviceId || item?.id || "").trim() === headerPeerId) || null
      : null;

    if (localRecord && (localRecord.revoked || localRecord.removed)) {
      return { ok: false, status: 403, error: "Peer pairing revoked." };
    }

    const validSecret = Boolean(auth?.hasValidSecretKey?.(req, url));
    const peerSecret = String(localRecord?.peerSecret || localRecord?.secretKey || localRecord?.token || "").trim();
    const validPeerSecret = Boolean(peerSecret && providedToken && safeEqualStr(providedToken, peerSecret));

    if (!validSecret && !validPeerSecret) {
      return { ok: false, status: 401, error: "Unauthorized peer request." };
    }

    const resolved = resolveInboundPeerContext({ peerDeviceId: headerPeerId });
    if (!resolved.allowed) {
      return { ok: false, status: 403, error: resolved.reason };
    }
    return { ok: true, ...resolved };
  }

  async function executeInboundUiRequest(req, res, url, { peerDeviceId = "", permission = "" } = {}) {
    if (!boundUiRouter) {
      sendJson(res, 503, { ok: false, error: "UI router is not attached." });
      return true;
    }
    const resolved = resolveInboundPeerContext({ peerDeviceId, permission });
    if (!resolved.allowed) {
      sendJson(res, 403, { ok: false, code: "PEER_REVOKED", error: resolved.reason });
      return true;
    }
    if (resolved.permission === "readonly") {
      const check = isUiRequestAllowedInReadonly(req.method, url.pathname);
      if (!check.allowed) {
        sendJson(res, 403, {
          ok: false,
          code: "PEER_PERMISSION_DENIED",
          permission: "readonly",
          error: check.reason,
        });
        return true;
      }
    }
    return boundUiRouter.handle(req, res, url, { peerContext: resolved });
  }

  function executeInboundUiUpgrade(req, socket, head, url, { peerDeviceId = "", permission = "" } = {}) {
    if (!boundUiRouter) {
      try {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        socket.destroy();
      } catch {}
      return true;
    }
    const resolved = resolveInboundPeerContext({ peerDeviceId, permission });
    if (!resolved.allowed) {
      try {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
      } catch {}
      return true;
    }
    return boundUiRouter.handleUpgrade(req, socket, head, url, { peerContext: resolved });
  }

  async function handleInboundStream(stream, { deviceId = "", meta = {} } = {}) {
    const kind = String(meta?.kind || "").trim();
    const cleanId = String(deviceId || stream?.deviceId || "").trim();
    const resolved = resolveInboundPeerContext({ peerDeviceId: cleanId });
    if (!resolved.allowed) {
      stream?.close?.(resolved.reason);
      return;
    }
    if (kind === "ui_ws") {
      if (!boundUiRouter || typeof boundUiRouter.attachPeerWsStream !== "function") {
        stream?.close?.("ui_ws_unavailable");
        return;
      }
      const queryString = String(meta?.queryString || "");
      const mappedUrl = new URL(`/api/ui/ws${queryString ? `?${queryString}` : ""}`, "http://localhost");
      boundUiRouter.attachPeerWsStream(stream, mappedUrl, { peerContext: resolved });
      return;
    }
    if (kind === "ui_http_sse") {
      const subPath = String(meta?.subPath || "/stream");
      const queryString = String(meta?.queryString || "");
      const fakeReq = new EventEmitter();
      fakeReq.method = "GET";
      fakeReq.url = `/api/ui${subPath === "/" ? "" : subPath}${queryString ? `?${queryString}` : ""}`;
      fakeReq.headers = { ...(meta?.headers && typeof meta.headers === "object" ? meta.headers : {}) };
      fakeReq.socket = { remoteAddress: "127.0.0.1", encrypted: false };
      const mappedUrl = new URL(fakeReq.url, "http://localhost");
      let headSent = false;
      const fakeRes = {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        req: fakeReq,
        writeHead(code, hdrs = {}) {
          if (!headSent) {
            headSent = true;
            fakeRes.headersSent = true;
            stream.write(`LOCALMCP_STREAM_HEAD ${JSON.stringify({ statusCode: Number(code) || 200, headers: hdrs })}\n\n`);
          }
          return fakeRes;
        },
        setHeader() {},
        getHeader() {
          return undefined;
        },
        flushHeaders() {},
        write(chunk) {
          if (!headSent) fakeRes.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          if (chunk !== undefined && chunk !== null) {
            stream.write(chunk);
          }
          return true;
        },
        end(chunk) {
          if (chunk !== undefined && chunk !== null) fakeRes.write(chunk);
          fakeRes.writableEnded = true;
          stream.end();
        },
        on(ev, fn) {
          fakeReq.on(ev, fn);
          return fakeRes;
        },
        once(ev, fn) {
          fakeReq.once(ev, fn);
          return fakeRes;
        },
        removeListener(ev, fn) {
          fakeReq.removeListener(ev, fn);
          return fakeRes;
        },
      };
      stream.onClose?.(() => fakeReq.emit("close"));
      try {
        const handled = await executeInboundUiRequest(fakeReq, fakeRes, mappedUrl, {
          peerDeviceId: cleanId,
          permission: resolved.permission,
        });
        if (!handled && !fakeRes.writableEnded) {
          fakeRes.writeHead(404, { "content-type": "application/json" });
          fakeRes.end('{"ok":false,"error":"Not Found"}');
        }
      } catch (err) {
        if (!fakeRes.writableEnded) {
          fakeRes.writeHead(500, { "content-type": "application/json" });
          fakeRes.end(JSON.stringify({ ok: false, error: err?.message || "Stream error" }));
        }
      }
      return;
    }
    stream?.close?.(`unsupported_stream_kind:${kind}`);
  }

  async function handleInboundHttpRequest(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== "/api/peers/inbound/mcp" && !pathname.startsWith("/api/peers/inbound/ui")) {
      return false;
    }
    const peerAuth = authenticateInboundHttpPeer(req, url);
    if (!peerAuth.ok) {
      sendJson(res, peerAuth.status || 401, { ok: false, error: peerAuth.error });
      return true;
    }

    if (pathname === "/api/peers/inbound/mcp") {
      if (req.method !== "POST") {
        sendJson(res, 405, { ok: false, error: "Method Not Allowed" });
        return true;
      }
      let rpcBody;
      try {
        const buf = await readStreamWithLimit(req, 4 * 1024 * 1024);
        rpcBody = JSON.parse(buf.toString("utf8"));
      } catch (err) {
        sendJson(res, err instanceof RangeError ? 413 : 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Invalid JSON-RPC payload" },
        });
        return true;
      }
      const callerHeader = String(req.headers["x-localmcp-caller"] || "").trim();
      const caller = callerHeader
        ? { id: callerHeader, clientName: "peer-gateway", channel: "peer" }
        : rpcBody?.params?._meta?.caller || peerAuth.authContext.caller;
      const correlationId = normalizeCorrelationId(
        req.headers["x-localmcp-correlation-id"] || rpcBody?.params?._meta?.correlationId
      );
      const rpcRes = await handleInboundRpc(rpcBody, {
        peerDeviceId: peerAuth.peerDeviceId,
        permission: peerAuth.permission,
        caller,
        correlationId,
      });
      res.writeHead(200, {
        ...corsHeaders(),
        "content-type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(rpcRes));
      return true;
    }

    const subPath = pathname.slice("/api/peers/inbound/ui".length) || "/";
    const mappedUrl = new URL(url.toString());
    mappedUrl.pathname = subPath === "/" ? "/api/ui" : `/api/ui${subPath}`;
    return executeInboundUiRequest(req, res, mappedUrl, {
      peerDeviceId: peerAuth.peerDeviceId,
      permission: peerAuth.permission,
    });
  }

  function handleInboundUpgrade(req, socket, head, url) {
    if (url.pathname !== "/api/peers/inbound/ui/ws") return false;
    const peerAuth = authenticateInboundHttpPeer(req, url);
    if (!peerAuth.ok) {
      try {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
      } catch {}
      return true;
    }
    const mappedUrl = new URL(url.toString());
    mappedUrl.pathname = "/api/ui/ws";
    return executeInboundUiUpgrade(req, socket, head, mappedUrl, {
      peerDeviceId: peerAuth.peerDeviceId,
      permission: peerAuth.permission,
    });
  }

  function bindTransportManager(transportMgr) {
    clearTransportBindings();
    boundTransport = transportMgr || null;
    if (!boundTransport) return;
    subscribeTransportEvents(boundTransport);

    if (typeof boundTransport.onRpc === "function") {
      const offRpc = boundTransport.onRpc(async (reqPayload, meta = {}) => {
        const peerDeviceId = String(meta?.deviceId || meta?.peerDeviceId || "").trim();
        const rpcRes = await handleInboundRpc(reqPayload, {
          peerDeviceId,
          permission: meta?.permission || "",
          caller: meta?.caller || reqPayload?.params?._meta?.caller || null,
          correlationId: normalizeCorrelationId(meta?.correlationId || reqPayload?.params?._meta?.correlationId),
        });
        if (rpcRes?.error) {
          const err = new Error(rpcRes.error.message || "Peer RPC error");
          if (rpcRes.error.code !== undefined) err.code = rpcRes.error.code;
          throw err;
        }
        return rpcRes?.result !== undefined ? rpcRes.result : rpcRes;
      });
      if (typeof offRpc === "function") unbindTransportFns.push(offRpc);
    }

    if (typeof boundTransport.onStream === "function") {
      const offStream = boundTransport.onStream((stream, meta = {}) => {
        void handleInboundStream(stream, {
          deviceId: meta?.deviceId || stream?.deviceId || "",
          meta: meta?.meta || stream?.meta || {},
        });
      });
      if (typeof offStream === "function") unbindTransportFns.push(offStream);
    }

    if (typeof boundTransport.setMcpRpcHandler === "function") {
      boundTransport.setMcpRpcHandler((reqPayload, meta) =>
        handleInboundRpc(reqPayload, {
          peerDeviceId: meta?.deviceId || meta?.peerDeviceId || "",
          permission: meta?.permission || "",
          caller: meta?.caller || reqPayload?.params?._meta?.caller || null,
          correlationId: normalizeCorrelationId(meta?.correlationId || reqPayload?.params?._meta?.correlationId),
        })
      );
    } else if (typeof boundTransport.setRpcHandler === "function") {
      boundTransport.setRpcHandler((reqPayload, meta) =>
        handleInboundRpc(reqPayload, {
          peerDeviceId: meta?.deviceId || meta?.peerDeviceId || "",
          permission: meta?.permission || "",
          caller: meta?.caller || reqPayload?.params?._meta?.caller || null,
          correlationId: normalizeCorrelationId(meta?.correlationId || reqPayload?.params?._meta?.correlationId),
        })
      );
    }
    if (typeof boundTransport.setToolCallHandler === "function") {
      boundTransport.setToolCallHandler((toolParams, meta) =>
        executeInboundToolCall({
          peerDeviceId: meta?.deviceId || meta?.peerDeviceId || "",
          permission: meta?.permission || "",
          name: toolParams?.name,
          arguments: toolParams?.arguments,
          caller: meta?.caller || toolParams?.caller || toolParams?._meta?.caller || null,
          correlationId: normalizeCorrelationId(
            meta?.correlationId || toolParams?.correlationId || toolParams?._meta?.correlationId
          ),
        })
      );
    }
    if (typeof boundTransport.setUiHttpHandler === "function") {
      boundTransport.setUiHttpHandler((req, res, url, meta) =>
        executeInboundUiRequest(req, res, url, {
          peerDeviceId: meta?.deviceId || meta?.peerDeviceId || "",
          permission: meta?.permission || "",
        })
      );
    }
    if (typeof boundTransport.setUiWsHandler === "function") {
      boundTransport.setUiWsHandler((req, socket, head, url, meta) =>
        executeInboundUiUpgrade(req, socket, head, url, {
          peerDeviceId: meta?.deviceId || meta?.peerDeviceId || "",
          permission: meta?.permission || "",
        })
      );
    }
  }

  if (transportAdapter) {
    bindTransportManager(transportAdapter);
  }

  function attach({
    registry: nextRegistry = null,
    uiRouter: nextUiRouter = null,
    transportAdapter: nextTransport = null,
    lanDiscovery: nextLanDiscovery = null,
    getPeerPresence: nextGetPeerPresence = null,
  } = {}) {
    if (nextRegistry) boundRegistry = nextRegistry;
    if (nextUiRouter) boundUiRouter = nextUiRouter;
    if (nextLanDiscovery) boundLanDiscovery = nextLanDiscovery;
    if (nextGetPeerPresence) boundGetPeerPresence = nextGetPeerPresence;
    if (nextTransport) bindTransportManager(nextTransport);
  }

  function close() {
    clearTransportBindings();
    changeListeners.clear();
    httpFallbackTransport.close();
  }

  function executeCrossDeviceFileTransfer(route, authContext, { config: runtimeConfig, auth: runtimeAuth, assertNotProtectedRootOrHome, chunkBytes } = {}) {
    return executeCrossDevicePhoneTransfer({
      route,
      authContext,
      config: runtimeConfig || config,
      auth: runtimeAuth || auth,
      audit,
      forwardPhoneTool: (peer, callParams) => forwardToolViaTransport(peer, callParams),
      selfDevice: getSelfDeviceInfo(),
      normalizePeerPermission,
      buildPeerOfflineResult,
      buildStructuredErrorResult,
      assertNotProtectedRootOrHome,
      ...(chunkBytes !== undefined ? { chunkBytes } : {}),
    });
  }

  return {
    attach,
    bindTransportManager,
    onChange,
    emitChange,
    hasPeers,
    hasMobileNodePeers,
    isRemotePhoneTool: isPhoneToolName,
    getSchemaVersion,
    getSelfDeviceInfo,
    listPeers: listPublicPeers,
    resolveTarget,
    resolveCallRoute,
    getInjectedDescriptors,
    callTool,
    executeCrossDeviceFileTransfer,
    executeInboundToolCall,
    handleInboundRpc,
    handleUiProxyRequest,
    handleUiProxyUpgrade,
    executeInboundUiRequest,
    executeInboundUiUpgrade,
    handleInboundHttpRequest,
    handleInboundUpgrade,
    close,
  };
}
