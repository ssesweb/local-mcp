/**
 * LocalMCP Web Planner - Google AI Mode content script skeleton.
 *
 * DOM-only helpers. The page text is untrusted input: never execute model
 * output, only hand JSON strings to the LocalMCP bridge for validation.
 */

(() => {
  "use strict";

  if (globalThis.__localMcpWebPlanner) return;
  const host = location.hostname;
  const isGoogleAiMode = host === "www.google.com" || host === "veil.goog";
  if (!isGoogleAiMode) return;

  const PORT_NAME = "localmcp-web-planner";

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

  function describePage() {
    return {
      href: location.href,
      title: document.title,
      hasComposer: Boolean(findComposer()),
      hasSendButton: Boolean(findSendButton()),
    };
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

  const api = {
    version: "0.1.0",
    describePage,
    findComposer,
    findSendButton,
    getState: () => bridgeState,
  };
  globalThis.__localMcpWebPlanner = api;

  try {
    const port = chrome.runtime.connect({ name: PORT_NAME });
    port.onMessage.addListener(message => {
      if (message?.type === "web-planner:state") applyBridgeState(message);
    });
    port.postMessage({ type: "web-planner:content-ready", page: describePage() });
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === "web-planner:ping") {
        sendResponse({ ok: true, page: describePage() });
      }
      if (message?.type === "web-planner:state") {
        applyBridgeState(message);
      }
      return false;
    });
  } catch {
    // Running outside the extension context (for example a page probe): the
    // DOM helper above is still available as globalThis.__localMcpWebPlanner.
  }
})();
