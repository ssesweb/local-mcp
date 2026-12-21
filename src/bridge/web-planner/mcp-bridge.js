/**
 * LocalMCP Web Planner - "MCP 外挂" bridge.
 *
 * Google Search AI Mode has no MCP endpoint. This bridge projects the existing
 * LocalMCP tool registry onto a tiny loopback surface the extension can call:
 *
 *   listTools()  -> compact catalog (name / description / params / readOnly)
 *   callTool()   -> registry.callTool(...) with the same schema validation,
 *                   capability gates and audit logging as the real /mcp route
 *
 * No file, search or agent logic lives here: LocalMCP stays the single
 * capability source. The bridge only compresses the catalog to fit the
 * 30,000-char prompt limit and truncates / spills oversized tool results.
 */

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const WEB_PLANNER_MCP_PROTOCOL = "web-planner-mcp/1";

export const MCP_BRIDGE_LIMITS = Object.freeze({
  maxResultChars: 12000,
  maxDescriptionChars: 160,
  maxTools: 80,
});

function cleanText(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Project one registry descriptor into the compact catalog item the page sees.
 * Full JSON Schema is intentionally not shipped to the page: 29 tools with
 * full schemas are ~15k chars before the prompt even starts.
 */
export function compactMcpTool(descriptor) {
  const schema = descriptor?.inputSchema && typeof descriptor.inputSchema === "object" ? descriptor.inputSchema : {};
  const properties =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? schema.properties
      : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const params = [];
  for (const [name, prop] of Object.entries(properties)) {
    const rawType = prop?.type;
    const type = typeof rawType === "string" ? rawType : Array.isArray(rawType) ? rawType.join("|") : "any";
    params.push({ name, type, required: required.has(name) });
  }
  return {
    name: String(descriptor?.name || ""),
    description: cleanText(descriptor?.description).slice(0, MCP_BRIDGE_LIMITS.maxDescriptionChars),
    readOnly: Boolean(descriptor?.annotations?.readOnlyHint),
    params,
  };
}

/** Join the text parts of an MCP tool result into one plain-text blob. */
export function mcpToolResultText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const parts = [];
  for (const item of content) {
    if (item && typeof item === "object" && typeof item.text === "string") parts.push(item.text);
  }
  if (parts.length === 0 && result?.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(result.structuredContent));
    } catch {}
  }
  return parts.join("\n").trim();
}

/** Cut text to maxChars without splitting a UTF-16 surrogate pair. */
export function truncateMcpResult(text, maxChars = MCP_BRIDGE_LIMITS.maxResultChars) {
  const source = String(text ?? "");
  const limit = Math.max(1, Math.floor(Number(maxChars) || MCP_BRIDGE_LIMITS.maxResultChars));
  if (source.length <= limit) return { text: source, truncated: false, originalChars: source.length };
  let end = limit;
  const code = source.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: source.slice(0, end), truncated: true, originalChars: source.length };
}

function safeFileStem(name) {
  return String(name || "result")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60) || "result";
}

export function createWebPlannerMcpBridge({
  descriptorsFor,
  callTool,
  spillDir = "",
  maxResultChars = MCP_BRIDGE_LIMITS.maxResultChars,
  now = () => Date.now(),
} = {}) {
  if (typeof descriptorsFor !== "function") {
    throw new TypeError("createWebPlannerMcpBridge requires descriptorsFor");
  }
  if (typeof callTool !== "function") {
    throw new TypeError("createWebPlannerMcpBridge requires callTool");
  }

  const stats = { calls: 0, errors: 0, blocked: 0, lastCall: null };
  let spillSeq = 0;
  const effectiveMaxResultChars = Math.max(1, Math.floor(Number(maxResultChars) || MCP_BRIDGE_LIMITS.maxResultChars));

  function allDescriptors() {
    try {
      const list = descriptorsFor();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function listTools({ includeWrites = false } = {}) {
    const all = allDescriptors();
    const readOnlyCount = all.filter(item => Boolean(item?.annotations?.readOnlyHint)).length;
    const visible = includeWrites ? all : all.filter(item => Boolean(item?.annotations?.readOnlyHint));
    const tools = visible
      .slice(0, MCP_BRIDGE_LIMITS.maxTools)
      .map(compactMcpTool)
      .filter(item => item.name);
    const toolsHash = createHash("sha256")
      .update(tools.map(item => item.name).join(","))
      .digest("hex")
      .slice(0, 16);
    return {
      ok: true,
      protocol: WEB_PLANNER_MCP_PROTOCOL,
      includeWrites: Boolean(includeWrites),
      count: tools.length,
      totalCount: all.length,
      readOnlyCount,
      toolsHash,
      tools,
    };
  }

  async function spillText(toolName, text, at) {
    if (!spillDir) return "";
    try {
      await mkdir(spillDir, { recursive: true });
      spillSeq += 1;
      const filePath = path.join(spillDir, `wp-mcp-${at}-${spillSeq}-${safeFileStem(toolName)}.txt`);
      await writeFile(filePath, String(text), "utf8");
      return filePath;
    } catch {
      return "";
    }
  }

  async function invoke(name, args = {}, { allowWrites = false } = {}) {
    const toolName = String(name || "").trim();
    const startedAt = now();
    if (!toolName) return { ok: false, error: "tool_name_required" };
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      return { ok: false, error: "arguments_must_be_object" };
    }

    const descriptor = allDescriptors().find(item => item?.name === toolName);
    if (!descriptor) return { ok: false, error: "unknown_tool", tool: toolName };

    const readOnly = Boolean(descriptor?.annotations?.readOnlyHint);
    if (!readOnly && !allowWrites) {
      stats.blocked += 1;
      stats.lastCall = { at: startedAt, name: toolName, ok: false, error: "write_tool_blocked" };
      return { ok: false, error: "write_tool_blocked", tool: toolName, readOnly: false };
    }

    let raw = null;
    try {
      raw = await callTool(toolName, args);
    } catch (error) {
      stats.errors += 1;
      stats.lastCall = { at: startedAt, name: toolName, ok: false, error: "call_failed" };
      return { ok: false, error: "call_failed", message: String(error?.message || error) };
    }

    const isError = Boolean(raw?.isError);
    const fullText = mcpToolResultText(raw);
    const cut = truncateMcpResult(fullText, effectiveMaxResultChars);
    let shownText = cut.text;
    let spillPath = "";
    if (cut.truncated) {
      spillPath = await spillText(toolName, fullText, startedAt);
      const where = spillPath ? `完整结果已保存到 ${spillPath}，可用 read_file 分段读取。` : "请缩小查询范围后重试。";
      shownText += `\n[LocalMCP] 工具结果共 ${fullText.length} 字，已截断为前 ${cut.text.length} 字。${where}`;
    }

    const durationMs = Math.max(0, now() - startedAt);
    stats.calls += 1;
    if (isError) stats.errors += 1;
    stats.lastCall = {
      at: startedAt,
      name: toolName,
      ok: !isError,
      chars: fullText.length,
      truncated: cut.truncated,
      durationMs,
    };
    return {
      ok: true,
      result: {
        name: toolName,
        isError,
        text: shownText,
        chars: fullText.length,
        shownChars: shownText.length,
        truncated: cut.truncated,
        spillPath,
        durationMs,
      },
    };
  }

  function status() {
    const all = allDescriptors();
    const readOnlyCount = all.filter(item => Boolean(item?.annotations?.readOnlyHint)).length;
    return {
      ok: true,
      protocol: WEB_PLANNER_MCP_PROTOCOL,
      totalToolCount: all.length,
      readOnlyToolCount: readOnlyCount,
      maxResultChars: effectiveMaxResultChars,
      stats: { ...stats, lastCall: stats.lastCall ? { ...stats.lastCall } : null },
    };
  }

  return { listTools, callTool: invoke, status };
}
