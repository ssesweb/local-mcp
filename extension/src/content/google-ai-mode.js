/**
 * LocalMCP Web Planner - Google AI Mode content script.
 *
 * Two modes live here:
 *   1. Push-driven automation (web-planner:prompt / file-prompt) where
 *      LocalMCP broadcasts a prompt and the page answers.
 *   2. "MCP 外挂": when enabled in the popup, a user message typed in the
 *      Google AI Mode page is intercepted, LocalMCP's tool catalog is
 *      injected, and a `localmcp_call` JSON answer is routed through
 *      background -> /api/web-planner/mcp/call -> result re-injection.
 * The page text is untrusted input: never execute model output, only hand
 * JSON strings to LocalMCP.
 */

(() => {
  "use strict";

  if (globalThis.__localMcpWebPlanner) return;
  const host = location.hostname;
  const isGoogleAiMode = host === "www.google.com" || host === "veil.goog";
  if (!isGoogleAiMode) return;
  try { document.documentElement.setAttribute("data-lmcp-content", "1"); } catch {}

  const PORT_NAME = "localmcp-web-planner";
  const PLAN_POLL_MS = 400;
  const PLAN_TIMEOUT_MS = 180000;
  const COMPOSER_TIMEOUT_MS = 30000;

  function isVisible(element) {
    if (!element) return false;
    const style = getComputedStyle(element);
    return (element.offsetWidth > 0 || element.offsetHeight > 0) && style.visibility !== "hidden";
  }

  function findComposer() {
    const candidates = [...document.querySelectorAll("textarea")];
    return candidates.find(isVisible) || null;
  }

  function findSendButton() {
    const candidates = [...document.querySelectorAll("button,[role=button]")];
    return candidates.find(
      element => element.getAttribute("aria-label") === "发送" && isVisible(element)
    ) || null;
  }

  function findStartTemporaryChatButton() {
    const candidates = [...document.querySelectorAll("button,[role=button]")];
    return candidates.find(element => {
      if (!isVisible(element)) return false;
      return String(element.textContent || "").replace(/\s+/g, "").includes("发起临时对话");
    }) || null;
  }

  function isDisabled(element) {
    return Boolean(element?.disabled) || element?.getAttribute?.("aria-disabled") === "true";
  }

  function readBodyText() {
    return document.body ? String(document.body.innerText || "") : "";
  }

  function describePage() {
    return {
      href: location.href,
      title: document.title,
      hasComposer: Boolean(findComposer()),
      hasSendButton: Boolean(findSendButton()),
      hasStartTemporaryChat: Boolean(findStartTemporaryChatButton()),
    };
  }

  /**
   * Pull the assistant answer out of the Google AI 模式 body text.
   * Live text ends with: AI 模式针对“<question>”的回复\n<answer>\nAI 可能会出错…
   */
  function extractReplyFromBodyText(bodyText) {
    const text = String(bodyText || "");
    const marker = "的回复";
    const at = text.lastIndexOf(marker);
    if (at < 0) return "";
    let tail = text.slice(at + marker.length).trimStart();
    const stopMarkers = ["AI 可能会出错", "AI 模式回答已准备就绪", "跳至上一个提示"];
    let stopAt = -1;
    for (const stopMarker of stopMarkers) {
      const index = tail.indexOf(stopMarker);
      if (index >= 0 && (stopAt < 0 || index < stopAt)) stopAt = index;
    }
    if (stopAt >= 0) tail = tail.slice(0, stopAt);
    return tail.trim();
  }

  function pickPlannerJson(text) {
    let candidate = String(text || "").replace(/```(?:json)?/gi, "").trim();
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start < 0 || end <= start) return "";
    candidate = candidate.slice(start, end + 1);
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return candidate;
    } catch {}
    return "";
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function waitFor(predicate, timeoutMs, intervalMs = 250) {
    return new Promise(resolve => {
      const startedAt = Date.now();
      const tick = () => {
        let value = null;
        try {
          value = predicate();
        } catch {}
        if (value) {
          resolve(value);
          return;
        }
        if (Date.now() - startedAt >= timeoutMs) {
          resolve(null);
          return;
        }
        setTimeout(tick, intervalMs);
      };
      tick();
    });
  }

  function setComposerValue(composer, value) {
    try {
      composer.focus();
    } catch {}
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(composer) || {}, "value");
    if (descriptor && typeof descriptor.set === "function") descriptor.set.call(composer, value);
    else composer.value = value;
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    composer.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function countOccurrences(text, needle) {
    let count = 0;
    let from = 0;
    for (;;) {
      const at = text.indexOf(needle, from);
      if (at < 0) return count;
      count += 1;
      from = at + needle.length;
    }
  }

  function findGeneralFileInput() {
    const inputs = [...document.querySelectorAll('input[type="file"]')];
    return inputs.find(input => String(input.accept || "") === "") || null;
  }

  function findAddFilesButton() {
    const candidates = [...document.querySelectorAll("button,[role=button]")];
    return candidates.find(element => {
      if (!isVisible(element)) return false;
      return String(element.getAttribute("aria-label") || "").includes("添加文件");
    }) || null;
  }

  async function ensureGeneralFileInput() {
    let input = findGeneralFileInput();
    if (input) return input;
    const button = findAddFilesButton();
    if (button) {
      button.click();
      input = await waitFor(findGeneralFileInput, 5000);
    }
    return input;
  }

  async function uploadFileAttachments(attachments) {
    const list = (Array.isArray(attachments) ? attachments : []).filter(item => item && item.text);
    if (!list.length) return;
    const input = await ensureGeneralFileInput();
    if (!input) throw new Error("file_input_not_found");
    const beforeCount = countOccurrences(readBodyText(), "添加到输入上下文");
    const transfer = new DataTransfer();
    for (const item of list) {
      transfer.items.add(
        new File([String(item.text)], String(item.name || "attachment.txt"), { type: "text/plain" })
      );
    }
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    const acknowledged = await waitFor(
      () => countOccurrences(readBodyText(), "添加到输入上下文") > beforeCount,
      20000
    );
    if (!acknowledged) throw new Error("file_upload_not_acknowledged");
  }

  let bridgeState = { connected: false, phase: "disconnected", lastError: "" };

  function applyBridgeState(state) {
    if (!state || typeof state !== "object") return;
    bridgeState = {
      connected: Boolean(state.connected),
      phase: String(state.phase || "disconnected"),
      lastError: String(state.lastError || ""),
    };
  }

  const automation = {
    runId: "",
    round: 0,
    phase: "idle",
    lastError: "",
    lastReplyText: "",
    turns: 0,
  };
  const handledPrompts = new Set();
  let activeTurn = null;
  let queuedPrompt = null;
  let deferredPrompt = null;

  function promptKey(message) {
    const prompt = String(message?.prompt || "");
    let hash = 0;
    for (let i = 0; i < prompt.length; i += 1) hash = (hash * 31 + prompt.charCodeAt(i)) | 0;
    return `${String(message?.runId || "")}|${Number(message?.round || 0)}|${message?.retry ? 1 : 0}|${prompt.length}|${(hash >>> 0).toString(36)}`;
  }

  function sendRuntimeMessageAsync(message) {
    try {
      const pending = chrome.runtime.sendMessage(message);
      if (pending && typeof pending.then === "function") {
        return pending.catch(error => ({ ok: false, error: String(error?.message || error) }));
      }
      return Promise.resolve(pending || { ok: false, error: "no_response" });
    } catch (error) {
      return Promise.resolve({ ok: false, error: String(error?.message || error) });
    }
  }

  async function waitForPlannerAnswer(beforeReply) {
    const deadline = Date.now() + PLAN_TIMEOUT_MS;
    let pendingText = "";
    let pendingSince = 0;
    while (Date.now() < deadline) {
      await sleep(PLAN_POLL_MS);
      const text = readBodyText();
      if (text.includes("似乎无法针对此搜索生成回答")) return { ok: false, error: "refused" };
      const replyText = extractReplyFromBodyText(text);
      if (replyText && replyText !== beforeReply) {
        const candidate = pickPlannerJson(replyText);
        if (candidate) return { ok: true, text: candidate };
        if (replyText !== pendingText) {
          pendingText = replyText;
          pendingSince = Date.now();
        } else if (Date.now() - pendingSince >= 1500) {
          // Invalid JSON still goes back to LocalMCP so it can return the
          // validation feedback prompt for the next attempt.
          return { ok: true, text: replyText.trim() };
        }
      }
    }
    return { ok: false, error: "timeout" };
  }

  async function waitForFileAnswer(beforeReply, beforeReadyCount = 0, shouldAbort = null) {
    const deadline = Date.now() + PLAN_TIMEOUT_MS;
    let lastReply = "";
    let changedAt = 0;
    while (Date.now() < deadline) {
      await sleep(PLAN_POLL_MS);
      if (shouldAbort && shouldAbort()) return { ok: false, error: "stopped" };
      const body = readBodyText();
      if (body.includes("似乎无法针对此搜索生成回答")) return { ok: false, error: "refused" };
      const replyText = extractReplyFromBodyText(body);
      if (replyText && replyText !== beforeReply) {
        if (countOccurrences(body, "AI 模式回答已准备就绪") > beforeReadyCount) {
          return { ok: true, text: replyText };
        }
        if (replyText !== lastReply) {
          lastReply = replyText;
          changedAt = Date.now();
        } else if (Date.now() - changedAt >= 1500) {
          return { ok: true, text: replyText };
        }
      }
    }
    return { ok: false, error: "timeout" };
  }

  async function runPlannerTurn(message) {
    activeTurn = { runId: String(message.runId || "") };
    automation.runId = String(message.runId || "");
    automation.round = Number(message.round || 0);
    automation.lastError = "";
    try {
      automation.phase = "locating";
      let composer = findComposer();
      if (!composer) {
        const opener = findStartTemporaryChatButton();
        if (opener) {
          opener.click();
          composer = await waitFor(findComposer, COMPOSER_TIMEOUT_MS);
        }
      }
      if (!composer) {
        automation.lastError = "composer_not_found";
        automation.phase = "idle";
        return;
      }

      automation.phase = "typing";
      const beforeReply = extractReplyFromBodyText(readBodyText());
      setComposerValue(composer, String(message.prompt || ""));
      const sendButton = await waitFor(() => {
        const button = findSendButton();
        return button && !isDisabled(button) ? button : null;
      }, COMPOSER_TIMEOUT_MS);
      if (!sendButton) throw new Error("send_button_not_ready");
      sendButton.click();

      automation.phase = "waiting_answer";
      const answer = await waitForPlannerAnswer(beforeReply);
      if (!answer.ok) throw new Error(answer.error || "answer_not_ready");

      automation.lastReplyText = answer.text;
      automation.phase = "sending_reply";
      const sent = await sendRuntimeMessageAsync({
        type: "web-planner:planner-reply",
        runId: String(message.runId || ""),
        text: answer.text,
      });
      if (sent && sent.ok === false) throw new Error(sent.error || "relay_failed");
      automation.turns += 1;
      automation.phase = "idle";
    } catch (error) {
      automation.lastError = String(error?.message || error);
      automation.phase = "idle";
    } finally {
      activeTurn = null;
      if (queuedPrompt) {
        const next = queuedPrompt;
        queuedPrompt = null;
        handlePlannerPrompt(next);
      }
    }
  }

  function handlePlannerPrompt(message) {
    if (!message || typeof message !== "object") return false;
    const runId = String(message.runId || "");
    const prompt = typeof message.prompt === "string" ? message.prompt : "";
    if (!runId || !prompt.trim()) return false;
    if (document.visibilityState && document.visibilityState !== "visible") {
      deferredPrompt = message;
      return false;
    }
    const key = promptKey(message);
    if (handledPrompts.has(key)) return false;
    handledPrompts.add(key);
    if (handledPrompts.size > 64) handledPrompts.delete(handledPrompts.values().next().value);
    if (activeTurn) {
      queuedPrompt = message;
      return true;
    }
    void runPlannerTurn(message);
    return true;
  }

  let activeFileTurn = null;
  let queuedFilePrompt = null;
  let deferredFilePrompt = null;
  let injectedFileFailures = 0;

  function filePromptKey(message) {
    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
    let total = 0;
    for (const item of attachments) total += String(item?.text || "").length;
    const attempt = Math.max(1, Math.floor(Number(message?.attempt) || 1));
    return `${String(message?.runId || "")}|${attempt}|${String(message?.prompt || "").length}|${total}`;
  }

  async function runFileTurn(message) {
    activeFileTurn = { runId: String(message.runId || "") };
    automation.runId = String(message.runId || "");
    automation.round = 0;
    automation.lastError = "";
    try {
      if (injectedFileFailures > 0) {
        injectedFileFailures -= 1;
        throw new Error("injected_failure");
      }
      automation.phase = "locating";
      let composer = findComposer();
      if (!composer) {
        const opener = findStartTemporaryChatButton();
        if (opener) {
          opener.click();
          composer = await waitFor(findComposer, COMPOSER_TIMEOUT_MS);
        }
      }
      if (!composer) throw new Error("composer_not_found");

      const beforeReply = extractReplyFromBodyText(readBodyText());
      const beforeReadyCount = countOccurrences(readBodyText(), "AI 模式回答已准备就绪");
      automation.phase = "uploading";
      await uploadFileAttachments(message.attachments);

      automation.phase = "typing";
      setComposerValue(composer, String(message.prompt || ""));
      const sendButton = await waitFor(() => {
        const button = findSendButton();
        return button && !isDisabled(button) ? button : null;
      }, COMPOSER_TIMEOUT_MS);
      if (!sendButton) throw new Error("send_button_not_ready");
      sendButton.click();

      automation.phase = "waiting_answer";
      const answer = await waitForFileAnswer(beforeReply, beforeReadyCount);
      if (!answer.ok) throw new Error(answer.error || "answer_not_ready");

      automation.lastReplyText = answer.text;
      automation.phase = "sending_reply";
      const sent = await sendRuntimeMessageAsync({
        type: "web-planner:file-reply",
        runId: String(message.runId || ""),
        ok: true,
        text: answer.text,
      });
      if (sent && sent.ok === false) throw new Error(sent.error || "relay_failed");
      automation.turns += 1;
      automation.phase = "idle";
    } catch (error) {
      automation.lastError = String(error?.message || error);
      automation.phase = "idle";
      await sendRuntimeMessageAsync({
        type: "web-planner:file-reply",
        runId: String(message.runId || ""),
        ok: false,
        error: automation.lastError,
      });
    } finally {
      activeFileTurn = null;
      if (queuedFilePrompt) {
        const next = queuedFilePrompt;
        queuedFilePrompt = null;
        handleFilePrompt(next);
      }
    }
  }

  function handleFilePrompt(message) {
    if (!message || typeof message !== "object") return false;
    const runId = String(message.runId || "");
    const prompt = typeof message.prompt === "string" ? message.prompt : "";
    if (!runId || !prompt.trim()) return false;
    if (document.visibilityState && document.visibilityState !== "visible") {
      deferredFilePrompt = message;
      return false;
    }
    const key = filePromptKey(message);
    if (handledPrompts.has(key)) return false;
    if (activeFileTurn) {
      queuedFilePrompt = message;
      return true;
    }
    handledPrompts.add(key);
    if (handledPrompts.size > 64) handledPrompts.delete(handledPrompts.values().next().value);
    void runFileTurn(message);
    return true;
  }

  function handleServerMessage(message) {
    if (!message || typeof message !== "object") return false;
    if (message.type === "web-planner:prompt") return handlePlannerPrompt(message);
    if (message.type === "web-planner:file-prompt") return handleFilePrompt(message);
    return false;
  }

  function handleIncomingMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message.type === "web-planner:state") applyBridgeState(message);
    if (message.type === "web-planner:server-message") handleServerMessage(message.message);
    if (message.type === "web-planner:prompt") handleServerMessage(message);
    if (message.type === "web-planner:inject-file-failure") {
      injectedFileFailures = Math.max(0, Math.floor(Number(message.count) || 0));
    }
  }

  // ==== Google AI 模式 MCP 外挂 ==========================================
  //
  // 页面本身没有 MCP 接口：把 LocalMCP 现有 tools/list 的紧凑目录注入提示词，
  // 模型用 {"localmcp_call":{...}} 请求工具，扩展经 background 调
  // /api/web-planner/mcp/call，再把结果回注成下一条提示词。
  // 提示词预算 30,000 字（textarea maxlength）；超长问题/工具清单走附件，
  // 工具结果由服务端截断并落盘（spill）后回注路径。

  const MCP_MAX_TOOL_ROUNDS = 3;
  const MCP_MAX_PROMPT_CHARS = 30000;
  const MCP_MAX_QUESTION_EXCERPT_CHARS = 800;

  const MCP_FIRST_PROMPT_HEAD = "你可以调用本机 LocalMCP 工具。工具清单（* 为必填）：\n";
  const MCP_FIRST_PROMPT_TAIL =
    '\n\n需要调用工具时，只输出一个 JSON 对象，不要其他文字：\n' +
    '{"localmcp_call":{"name":"工具名","arguments":{...}}}\n' +
    "每条回复只调用一个工具。收到工具结果后再继续；不需要工具时直接用中文回答。\n用户问题：";

  const mcp = {
    enabled: false,
    allowWrites: false,
    phase: "idle",
    round: 0,
    maxRounds: MCP_MAX_TOOL_ROUNDS,
    toolCount: 0,
    toolsHash: "",
    lastTool: "",
    lastError: "",
    lastQuestion: "",
    lastAnswer: "",
    lastResultChars: 0,
    lastTruncated: false,
    lastSpillPath: "",
    updatedAt: 0,
  };
  let mcpRun = null;
  let internalSendDepth = 0;
  let mcpStatusBar = null;

  function formatMcpToolCatalog(tools) {
    const lines = [];
    for (const tool of Array.isArray(tools) ? tools : []) {
      const name = String(tool?.name || "").trim();
      if (!name) continue;
      const description = String(tool?.description || "").replace(/\s+/g, " ").trim();
      const params = Array.isArray(tool?.params) ? tool.params : [];
      const argText = params
        .map(param => `${param.name}${param.required ? "*" : ""}:${param.type || "any"}`)
        .join(", ");
      lines.push(
        `- ${name}${tool.readOnly ? "（只读）" : ""}: ${description}${argText ? ` | 参数 ${argText}` : ""}`
      );
    }
    return lines.join("\n");
  }

  function buildMcpFirstPrompt(question, tools) {
    const cleanQuestion = String(question || "").trim();
    const catalog = formatMcpToolCatalog(tools);
    const attachments = [];
    let prompt = `${MCP_FIRST_PROMPT_HEAD}${catalog}${MCP_FIRST_PROMPT_TAIL}${cleanQuestion}`;
    if (prompt.length <= MCP_MAX_PROMPT_CHARS) return { prompt, attachments };

    // 输入限制 1：问题本身超长 → 全文放进附件，正文只留摘要。
    const excerpt = cleanQuestion.slice(0, MCP_MAX_QUESTION_EXCERPT_CHARS);
    attachments.push({ name: "localmcp-question.txt", text: cleanQuestion });
    prompt =
      `${MCP_FIRST_PROMPT_HEAD}${catalog}${MCP_FIRST_PROMPT_TAIL}${excerpt}` +
      `\n（用户问题共 ${cleanQuestion.length} 字，全文见附件 localmcp-question.txt，请先阅读附件。）`;
    if (prompt.length <= MCP_MAX_PROMPT_CHARS) return { prompt, attachments };

    // 输入限制 2：连工具清单也放不下 → 清单同样走附件。
    attachments.push({ name: "localmcp-tools.txt", text: catalog });
    prompt =
      "你可以调用本机 LocalMCP 工具，工具清单见附件 localmcp-tools.txt。\n" +
      '需要调用工具时，只输出一个 JSON 对象：{"localmcp_call":{"name":"工具名","arguments":{...}}}\n' +
      `用户问题：${excerpt}\n（用户问题共 ${cleanQuestion.length} 字，全文见附件 localmcp-question.txt。）`;
    if (prompt.length > MCP_MAX_PROMPT_CHARS) prompt = prompt.slice(0, MCP_MAX_PROMPT_CHARS);
    return { prompt, attachments };
  }

  function buildMcpResultPrompt({ round, name, text, question, lastRound = false }) {
    const lines = [`LocalMCP 工具结果（第 ${round} 轮）`, `工具：${name}`, String(text || "")];
    lines.push("");
    lines.push('请继续：还需要调用工具时只输出 {"localmcp_call":{"name":"…","arguments":{…}}}；信息足够时直接回答用户。');
    if (lastRound) lines.push("这是最后一轮工具结果：请直接给出最终回答，不要再调用工具。");
    const excerpt = String(question || "").slice(0, MCP_MAX_QUESTION_EXCERPT_CHARS);
    if (excerpt) lines.push(`用户原问题：${excerpt}`);
    return lines.join("\n");
  }

  function jsonCandidatesFromText(text) {
    const source = String(text || "");
    const out = [];
    for (let start = source.indexOf("{"); start >= 0 && out.length < 40; start = source.indexOf("{", start + 1)) {
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let i = start; i < source.length; i += 1) {
        const ch = source[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
          continue;
        }
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end > start) out.push(source.slice(start, end + 1));
    }
    return out;
  }

  /**
   * 模型经常把 Windows 路径原样塞进 JSON 字符串（`"C:\Users\…"`），
   * 单个反斜杠不是合法 JSON 转义。这里只把字符串内部“非合法转义”的反斜杠
   * 补成 `\\`，其余文本原样保留，再用 JSON.parse 验证。
   */
  function repairLooseJsonEscapes(source) {
    const text = String(source || "");
    let out = "";
    let inString = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (!inString) {
        if (ch === '"') inString = true;
        out += ch;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === "\\") {
        const next = text[i + 1] || "";
        if ('"\\/bfnrt'.includes(next) && next) {
          out += ch + next;
          i += 1;
          continue;
        }
        if (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
          out += ch + next;
          i += 1;
          continue;
        }
        out += "\\\\";
        continue;
      }
      out += ch;
    }
    return out;
  }

  /**
   * 若 JSON 文本里出现 `"C:\...` 这种 Windows 盘符路径，模型几乎肯定是
   * 把路径原样抄了进来（`\U`、`\n` 在 JSON 里要么非法要么被误读成换行）。
   * 这时把字符串内的反斜杠一律按字面量双写（`\"` 与 `\\` 保留）。
   */
  function repairWindowsPathJsonEscapes(source) {
    const text = String(source || "");
    let out = "";
    let inString = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (!inString) {
        if (ch === '"') inString = true;
        out += ch;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === "\\") {
        const next = text[i + 1] || "";
        if (next === '"') {
          out += '\\"';
          i += 1;
          continue;
        }
        if (next === "\\") {
          out += "\\\\";
          i += 1;
          continue;
        }
        out += "\\\\";
        continue;
      }
      out += ch;
    }
    return out;
  }

  function normalizeMcpCallObject(value, toolNames) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    let call = null;
    if (value.localmcp_call && typeof value.localmcp_call === "object") call = value.localmcp_call;
    else if (value.mcp_call && typeof value.mcp_call === "object") call = value.mcp_call;
    else if (Array.isArray(value.localmcp_calls) && value.localmcp_calls.length) call = value.localmcp_calls[0];
    else if (value.method === "tools/call" && value.params && typeof value.params === "object") call = value.params;
    else if (typeof value.name === "string" && (value.arguments !== undefined || value.args !== undefined)) {
      if (!toolNames || !toolNames.has(value.name)) return null;
      call = value;
    }
    if (!call || typeof call !== "object") return null;
    const name = String(call.name || call.tool || "").trim();
    if (!name) return null;
    const args =
      call.arguments !== undefined ? call.arguments : call.args !== undefined ? call.args : call.params !== undefined ? call.params : {};
    if (args === null || typeof args !== "object" || Array.isArray(args)) return null;
    return { name, arguments: args };
  }

  function parseMcpToolCall(text, toolNames) {
    const set = toolNames instanceof Set ? toolNames : new Set(Array.isArray(toolNames) ? toolNames : []);
    for (const candidate of jsonCandidatesFromText(text)) {
      let parsed = null;
      const attempts = /"[A-Za-z]:\\/.test(candidate)
        ? [repairWindowsPathJsonEscapes(candidate), candidate]
        : [candidate];
      attempts.push(repairLooseJsonEscapes(candidate));
      for (const attempt of attempts) {
        try {
          parsed = JSON.parse(attempt);
          break;
        } catch {
          parsed = null;
        }
      }
      if (!parsed) continue;
      const call = normalizeMcpCallObject(parsed, set);
      if (call) return call;
    }
    return null;
  }

  function mcpStatusLabel() {
    if (!mcp.enabled) return "";
    const toolText = mcp.toolCount ? `${mcp.toolCount} 个工具` : "工具清单待读取";
    if (mcp.phase === "idle") return `LocalMCP MCP 外挂 · 已开启 · ${toolText}`;
    if (mcp.phase === "preparing") return "LocalMCP MCP 外挂 · 正在读取工具清单…";
    if (mcp.phase === "sending") return `LocalMCP MCP 外挂 · 第 ${mcp.round + 1} 轮 · 发送中…`;
    if (mcp.phase === "calling") return `LocalMCP MCP 外挂 · 第 ${mcp.round}/${mcp.maxRounds} 轮 · 调用 ${mcp.lastTool || "工具"}…`;
    if (mcp.phase === "done") return `LocalMCP MCP 外挂 · 已完成（${mcp.round} 轮工具调用）`;
    if (mcp.phase === "stopped") return "LocalMCP MCP 外挂 · 已停止";
    if (mcp.phase === "error") return `LocalMCP MCP 外挂 · 失败：${mcp.lastError || "unknown"}`;
    return `LocalMCP MCP 外挂 · ${mcp.phase}`;
  }

  function updateMcpStatusBar() {
    if (typeof document.createElement !== "function" || !document.body || typeof document.body.appendChild !== "function") {
      return null;
    }
    if (!mcpStatusBar) {
      const host = document.createElement("div");
      host.setAttribute("data-lmcp-mcp-bar", "true");
      host.style.cssText =
        "position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;align-items:center;gap:8px;" +
        "padding:6px 10px;border-radius:3px;background:#16130d;color:#f5e9c8;font:13px/1.4 system-ui,sans-serif;" +
        "border:1px solid #dfb053;box-shadow:0 2px 8px rgba(0,0,0,.3);";
      const text = document.createElement("span");
      text.setAttribute("data-lmcp-mcp-text", "true");
      const stop = document.createElement("button");
      stop.setAttribute("type", "button");
      stop.setAttribute("data-lmcp-mcp-stop", "true");
      stop.textContent = "停止";
      stop.style.cssText =
        "padding:2px 8px;border-radius:2px;border:1px solid #dfb053;background:transparent;color:#dfb053;cursor:pointer;";
      stop.addEventListener("click", event => {
        event.preventDefault?.();
        stopMcpTurn();
      });
      host.appendChild(text);
      host.appendChild(stop);
      document.body.appendChild(host);
      mcpStatusBar = host;
    }
    const label = mcpStatusLabel();
    mcpStatusBar.style.display = label ? "flex" : "none";
    mcpStatusBar.setAttribute("data-lmcp-mcp-phase", mcp.phase);
    const textNode = mcpStatusBar.querySelector?.('[data-lmcp-mcp-text="true"]') || mcpStatusBar.children?.[0] || null;
    if (textNode) textNode.textContent = label;
    const stopButton = mcpStatusBar.querySelector?.('[data-lmcp-mcp-stop="true"]') || null;
    if (stopButton) stopButton.style.display = mcpRun ? "" : "none";
    return mcpStatusBar;
  }

  function setMcpPhase(phase, extra = {}) {
    mcp.phase = phase;
    Object.assign(mcp, extra);
    mcp.updatedAt = Date.now();
    updateMcpStatusBar();
  }

  function stopMcpTurn() {
    if (!mcpRun) return { ok: false, error: "not_running" };
    mcpRun.aborted = true;
    setMcpPhase("stopped");
    return { ok: true };
  }

  async function waitForMcpAnswer(beforeReply, beforeReadyCount = 0, shouldAbort = null) {
    const deadline = Date.now() + PLAN_TIMEOUT_MS;
    let lastReply = "";
    let changedAt = 0;
    while (Date.now() < deadline) {
      await sleep(PLAN_POLL_MS);
      if (shouldAbort && shouldAbort()) return { ok: false, error: "stopped" };
      const body = readBodyText();
      if (body.includes("似乎无法针对此搜索生成回答")) return { ok: false, error: "refused" };
      const replyText = extractReplyFromBodyText(body);
      if (!replyText) continue;
      // 同一段文字也可能是新一轮回答（例如上一轮也是同一个工具调用 JSON），
      // 因此“回答已准备就绪”的计数增长同样视为新回答。
      if (countOccurrences(body, "AI 模式回答已准备就绪") > beforeReadyCount) {
        return { ok: true, text: replyText };
      }
      if (replyText !== beforeReply) {
        if (replyText !== lastReply) {
          lastReply = replyText;
          changedAt = Date.now();
        } else if (Date.now() - changedAt >= 1500) {
          return { ok: true, text: replyText };
        }
      }
    }
    return { ok: false, error: "timeout" };
  }

  async function sendMcpPrompt(prompt, attachments = [], run = null) {
    let composer = findComposer();
    if (!composer) {
      const opener = findStartTemporaryChatButton();
      if (opener) {
        opener.click();
        composer = await waitFor(findComposer, COMPOSER_TIMEOUT_MS);
      }
    }
    if (!composer) throw new Error("composer_not_found");

    const before = readBodyText();
    const beforeReply = extractReplyFromBodyText(before);
    const beforeReadyCount = countOccurrences(before, "AI 模式回答已准备就绪");

    if (attachments.length) await uploadFileAttachments(attachments);

    setComposerValue(composer, prompt);
    const sendButton = await waitFor(() => {
      const button = findSendButton();
      return button && !isDisabled(button) ? button : null;
    }, COMPOSER_TIMEOUT_MS);
    if (!sendButton) throw new Error("send_button_not_ready");

    internalSendDepth += 1;
    try {
      sendButton.click();
    } finally {
      internalSendDepth -= 1;
    }

    const answer = await waitForMcpAnswer(beforeReply, beforeReadyCount, () => Boolean(run?.aborted));
    if (!answer.ok) throw new Error(answer.error || "answer_not_ready");
    return answer.text;
  }

  function normalizeMcpCallReply(reply) {
    if (reply && reply.ok === true && reply.result && typeof reply.result === "object") {
      return {
        isError: Boolean(reply.result.isError),
        text: String(reply.result.text || ""),
        chars: Number(reply.result.chars) || 0,
        truncated: Boolean(reply.result.truncated),
        spillPath: String(reply.result.spillPath || ""),
      };
    }
    return {
      isError: true,
      text: `工具调用失败：${String(reply?.error || "unknown")}`,
      chars: 0,
      truncated: false,
      spillPath: "",
    };
  }

  async function runMcpTurn(question) {
    const cleanQuestion = String(question || "").trim();
    if (!cleanQuestion) return { ok: false, error: "question_required" };
    if (mcpRun) return { ok: false, error: "mcp_busy" };

    const run = { aborted: false };
    mcpRun = run;
    setMcpPhase("preparing", {
      round: 0,
      lastError: "",
      lastTool: "",
      lastAnswer: "",
      lastQuestion: cleanQuestion,
      lastResultChars: 0,
      lastTruncated: false,
      lastSpillPath: "",
    });

    try {
      const toolsReply = await sendRuntimeMessageAsync({ type: "web-planner:mcp-tools" });
      if (!toolsReply || toolsReply.ok !== true) {
        throw new Error(`mcp_tools_unavailable:${toolsReply?.error || "unknown"}`);
      }
      const tools = Array.isArray(toolsReply.tools) ? toolsReply.tools : [];
      mcp.toolCount = Number(toolsReply.count) || tools.length;
      mcp.toolsHash = String(toolsReply.toolsHash || "");
      const toolNames = new Set(tools.map(tool => String(tool?.name || "")));
      updateMcpStatusBar();

      let bundle = buildMcpFirstPrompt(cleanQuestion, tools);
      let toolRounds = 0;

      for (;;) {
        if (run.aborted) throw new Error("stopped");
        setMcpPhase("sending");
        const answerText = await sendMcpPrompt(bundle.prompt, bundle.attachments || [], run);
        if (run.aborted) throw new Error("stopped");

        const call = parseMcpToolCall(answerText, toolNames);
        if (!call) {
          mcp.lastAnswer = answerText;
          setMcpPhase("done");
          return { ok: true, answer: answerText, rounds: toolRounds };
        }
        if (toolRounds >= MCP_MAX_TOOL_ROUNDS) {
          mcp.lastAnswer = answerText;
          mcp.lastError = "round_budget_exhausted";
          setMcpPhase("done");
          return { ok: true, answer: answerText, rounds: toolRounds, exhausted: true };
        }

        toolRounds += 1;
        setMcpPhase("calling", { round: toolRounds, lastTool: call.name });
        const callReply = await sendRuntimeMessageAsync({
          type: "web-planner:mcp-call",
          name: call.name,
          arguments: call.arguments,
        });
        if (run.aborted) throw new Error("stopped");

        const normalized = normalizeMcpCallReply(callReply);
        mcp.lastResultChars = normalized.chars;
        mcp.lastTruncated = normalized.truncated;
        if (normalized.spillPath) mcp.lastSpillPath = normalized.spillPath;

        bundle = {
          prompt: buildMcpResultPrompt({
            round: toolRounds,
            name: call.name,
            text: normalized.text,
            question: cleanQuestion,
            lastRound: toolRounds >= MCP_MAX_TOOL_ROUNDS,
          }),
          attachments: [],
        };
      }
    } catch (error) {
      const message = String(error?.message || error);
      if (message === "stopped" || run.aborted) {
        setMcpPhase("stopped");
        return { ok: false, error: "stopped" };
      }
      setMcpPhase("error", { lastError: message });
      return { ok: false, error: message };
    } finally {
      mcpRun = null;
      mcp.updatedAt = Date.now();
      updateMcpStatusBar();
    }
  }

  function isMcpSendControl(target) {
    if (!target || typeof target.closest !== "function") return false;
    const button = target.closest("button,[role=button]");
    if (!button) return false;
    const label = String(button.getAttribute?.("aria-label") || "").trim();
    if (label === "发送" || label.toLowerCase() === "send") return true;
    return String(button.textContent || "").replace(/\s+/g, "") === "发送";
  }

  function handleMcpClickCapture(event) {
    if (!mcp.enabled || !bridgeState.connected || internalSendDepth > 0) return;
    if (event?.isTrusted === false) return;
    if (!isMcpSendControl(event.target)) return;
    const composer = findComposer();
    const question = String(composer?.value || "").trim();
    if (!question) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    event.stopImmediatePropagation?.();
    void runMcpTurn(question);
  }

  function handleMcpKeydownCapture(event) {
    if (!mcp.enabled || !bridgeState.connected || internalSendDepth > 0) return;
    if (event?.isTrusted === false) return;
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    const composer = findComposer();
    if (!composer || event.target !== composer) return;
    const question = String(composer.value || "").trim();
    if (!question) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    event.stopImmediatePropagation?.();
    void runMcpTurn(question);
  }

  function installMcpInterceptors() {
    if (typeof document.addEventListener !== "function") return;
    document.addEventListener("click", handleMcpClickCapture, true);
    document.addEventListener("keydown", handleMcpKeydownCapture, true);
  }

  function applyMcpSettingsFromStorage() {
    try {
      if (!chrome?.storage?.local?.get) return;
      chrome.storage.local.get({ webPlannerMcpEnabled: false, webPlannerMcpWrites: false }, stored => {
        mcp.enabled = Boolean(stored?.["webPlannerMcpEnabled"]);
        mcp.allowWrites = Boolean(stored?.["webPlannerMcpWrites"]);
        updateMcpStatusBar();
      });
      if (chrome.storage.onChanged?.addListener) {
        chrome.storage.onChanged.addListener((changes, areaName) => {
          if (areaName && areaName !== "local") return;
          if (changes?.webPlannerMcpEnabled) {
            mcp.enabled = Boolean(changes.webPlannerMcpEnabled.newValue);
            updateMcpStatusBar();
          }
          if (changes?.webPlannerMcpWrites) mcp.allowWrites = Boolean(changes.webPlannerMcpWrites.newValue);
        });
      }
    } catch {}
  }

  const api = {
    version: "0.3.0",
    describePage,
    findComposer,
    findSendButton,
    getState: () => bridgeState,
    getAutomationState: () => ({ ...automation, active: Boolean(activeTurn) }),
    getMcpState: () => ({ ...mcp, running: Boolean(mcpRun) }),
    setMcpEnabled: value => {
      mcp.enabled = Boolean(value);
      updateMcpStatusBar();
      return mcp.enabled;
    },
    runMcpTurn,
    stopMcpTurn,
    parseMcpToolCall,
    repairLooseJsonEscapes,
    repairWindowsPathJsonEscapes,
    buildMcpFirstPrompt,
    buildMcpResultPrompt,
    formatMcpToolCatalog,
    handleServerMessage,
    extractReplyFromBodyText,
    injectFileFailure: count => {
      injectedFileFailures = Math.max(0, Math.floor(Number(count) || 0));
      return injectedFileFailures;
    },
  };
  globalThis.__localMcpWebPlanner = api;

  let portReconnectTimer = null;

  function connectContentPort() {
    let port = null;
    try {
      port = chrome.runtime.connect({ name: PORT_NAME });
    } catch {
      return;
    }
    port.onMessage.addListener(message => {
      handleIncomingMessage(message);
    });
    if (port.onDisconnect && typeof port.onDisconnect.addListener === "function") {
      port.onDisconnect.addListener(() => {
        if (portReconnectTimer) return;
        portReconnectTimer = setTimeout(() => {
          portReconnectTimer = null;
          connectContentPort();
        }, 1000);
      });
    }
    try {
      port.postMessage({ type: "web-planner:content-ready", page: describePage() });
    } catch {}
  }

  try {
    connectContentPort();
    installMcpInterceptors();
    applyMcpSettingsFromStorage();
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === "web-planner:ping") {
        sendResponse({ ok: true, page: describePage(), automation: api.getAutomationState() });
      }
      if (message?.type === "web-planner:state") {
        applyBridgeState(message);
      }
      if (message?.type === "web-planner:server-message") {
        handleServerMessage(message.message);
      }
      if (message?.type === "web-planner:prompt") {
        handleServerMessage(message);
      }
      if (message?.type === "web-planner:inject-file-failure") {
        injectedFileFailures = Math.max(0, Math.floor(Number(message.count) || 0));
      }
      return false;
    });
    if (typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible") return;
        if (deferredPrompt) {
          const pending = deferredPrompt;
          deferredPrompt = null;
          handlePlannerPrompt(pending);
        }
        if (deferredFilePrompt) {
          const pendingFile = deferredFilePrompt;
          deferredFilePrompt = null;
          handleFilePrompt(pendingFile);
        }
      });
    }
  } catch {
    // Running outside the extension context (for example a page probe): the
    // DOM helper and automation API above are still available globally.
  }
})();
