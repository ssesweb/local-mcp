/**
 * LocalMCP Web Planner - Google AI Mode content script.
 *
 * Automates the planner loop inside the page: a pushed planner prompt goes
 * into the composer, the send button is clicked, the「…的回复」block is
 * reduced to one JSON candidate, and the candidate goes back through the
 * background WebSocket for validation. The page text is untrusted input:
 * never execute model output, only hand JSON strings to LocalMCP.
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

  async function waitForFileAnswer(beforeReply, beforeReadyCount = 0) {
    const deadline = Date.now() + PLAN_TIMEOUT_MS;
    let lastReply = "";
    let changedAt = 0;
    while (Date.now() < deadline) {
      await sleep(PLAN_POLL_MS);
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

  const api = {
    version: "0.2.0",
    describePage,
    findComposer,
    findSendButton,
    getState: () => bridgeState,
    getAutomationState: () => ({ ...automation, active: Boolean(activeTurn) }),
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
