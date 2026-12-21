/**
 * Context-aware floating selection toolbar for LocalMCP Web & Mobile Shell.
 * Replaces native Android/iOS floating copy popups with unified industrial controls:
 * - Chat timeline (single chat + group room): Copy | Quote
 * - Right workspace sidebar (Files / Diff / Terminal / Subagents): Copy | Ask
 * - Editable inputs & code editor: Copy | Cut | Paste | Select All (+ Ask in file editor)
 */

const EDITABLE_INPUT_TYPES = new Set(["", "text", "search", "url", "email", "tel", "password"]);

export function isEditableTextControl(el) {
  if (!el || typeof el !== "object") return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (el.disabled || el.readOnly) return false;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = String(el.type || "text").toLowerCase();
    return EDITABLE_INPUT_TYPES.has(type);
  }
  return false;
}

export function resolveSelectionActions({
  contextKind = "",
  editable = false,
  collapsed = false,
  canReply = false,
  canAsk = false,
  hasClipboard = true,
  isFullySelected = false,
  canSelectAll = false,
} = {}) {
  const actions = [];
  if (editable) {
    if (collapsed) {
      if (hasClipboard !== false) actions.push("paste");
      if (canSelectAll) actions.push("select-all");
      return actions;
    }
    actions.push("copy", "cut");
    if (hasClipboard !== false) actions.push("paste");
    if (canAsk) actions.push("ask");
    if (!isFullySelected && canSelectAll) actions.push("select-all");
    return actions;
  }
  if (collapsed) return actions;
  if (contextKind === "sidebar") {
    actions.push("copy");
    if (canAsk) actions.push("ask");
    return actions;
  }
  if (contextKind === "timeline") {
    actions.push("copy");
    if (canReply) actions.push("quote");
    return actions;
  }
  return actions;
}

export function computeSelectionBarPosition({
  anchorRect,
  barWidth = 180,
  barHeight = 38,
  viewportWidth = 390,
  viewportHeight = 844,
  viewportTop = 0,
  safeTop = 0,
  safeBottom = 0,
  isTouch = false,
} = {}) {
  const rect = anchorRect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  const margin = 8;
  const bw = Math.max(48, Math.ceil(Number(barWidth) || 180));
  const bh = Math.max(32, Math.ceil(Number(barHeight) || 38));
  const vw = Math.max(240, Number(viewportWidth) || 390);
  const vh = Math.max(240, Number(viewportHeight) || 844);
  const vTop = Number(viewportTop) || 0;
  const minTop = vTop + Math.max(0, Number(safeTop) || 0) + margin;
  const maxBottom = vTop + vh - Math.max(0, Number(safeBottom) || 0) - margin;

  const gapAbove = isTouch ? 14 : 10;
  const gapBelow = isTouch ? 28 : 10;
  const candidateAbove = Number(rect.top || 0) - bh - gapAbove;
  const candidateBelow = Number(rect.bottom || 0) + gapBelow;

  let top = candidateAbove;
  let placement = "above";
  if (candidateAbove >= minTop) {
    top = candidateAbove;
    placement = "above";
  } else if (candidateBelow + bh <= maxBottom) {
    top = candidateBelow;
    placement = "below";
  } else {
    const clampedMax = Math.max(minTop, maxBottom - bh);
    top = Math.max(minTop, Math.min(clampedMax, Number(rect.top || 0) + margin));
    placement = "inside";
  }

  const centerX = Number(rect.left || 0) + Number(rect.width || 0) / 2;
  const maxLeft = Math.max(margin, vw - bw - margin);
  const left = Math.max(margin, Math.min(maxLeft, centerX - bw / 2));

  return {
    left: Math.round(left),
    top: Math.round(top),
    placement,
  };
}

export function formatChatQuoteSnippet(rawText) {
  const text = String(rawText || "").trim().slice(0, 1200);
  if (!text) return "";
  return (
    text
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join("\n") + "\n\n"
  );
}

export function formatSidebarAskSnippet({
  text = "",
  sourceKind = "sidebar",
  filePath = "",
  startLine = 0,
  endLine = 0,
  lang = "",
} = {}) {
  const raw = String(text || "").trim().slice(0, 2400);
  if (!raw) return "";
  const cleanLang = String(lang || "")
    .trim()
    .replace(/[^a-zA-Z0-9_+-]/g, "");
  const cleanPath = String(filePath || "").trim();
  const sLine = Math.max(0, Math.floor(Number(startLine) || 0));
  const eLine = Math.max(sLine, Math.floor(Number(endLine) || 0));

  if (sourceKind === "file" && cleanPath) {
    const loc = sLine > 0 ? (eLine > sLine ? `${cleanPath}:L${sLine}-L${eLine}` : `${cleanPath}:L${sLine}`) : cleanPath;
    return `\`@${loc}\`\n\`\`\`${cleanLang}\n${raw}\n\`\`\`\n\n`;
  }
  if (sourceKind === "diff") {
    return `\`[Diff]\`\n\`\`\`diff\n${raw}\n\`\`\`\n\n`;
  }
  if (sourceKind === "shell") {
    return `\`[Terminal]\`\n\`\`\`text\n${raw}\n\`\`\`\n\n`;
  }
  return formatChatQuoteSnippet(raw);
}

export function computeTextLineRangeFromOffsets(fullText, startOffset, endOffset, baseLine = 1) {
  const src = String(fullText || "");
  const base = Math.max(1, Math.floor(Number(baseLine) || 1));
  const s = Math.max(0, Math.min(src.length, Number(startOffset) || 0));
  const e = Math.max(s, Math.min(src.length, Number(endOffset) || s));
  let beforeBreaks = 0;
  for (let i = 0; i < s; i += 1) {
    if (src.charCodeAt(i) === 10) beforeBreaks += 1;
  }
  let innerBreaks = 0;
  const effEnd = e > s && src.charCodeAt(e - 1) === 10 ? e - 1 : e;
  for (let i = s; i < effEnd; i += 1) {
    if (src.charCodeAt(i) === 10) innerBreaks += 1;
  }
  const startLine = base + beforeBreaks;
  return { startLine, endLine: startLine + innerBreaks };
}

export function computeSelectedLineRange(range, codeEl, baseLine = 1) {
  const base = Math.max(1, Math.floor(Number(baseLine) || 1));
  if (!range || !codeEl) return { startLine: 0, endLine: 0 };
  try {
    const startNode = range.startContainer;
    const endNode = range.endContainer;
    const startEl = startNode?.nodeType === 1 ? startNode : startNode?.parentElement;
    const endEl = endNode?.nodeType === 1 ? endNode : endNode?.parentElement;
    const startLineEl = startEl?.closest?.(".wb-code-line[data-line]");
    const endLineEl = endEl?.closest?.(".wb-code-line[data-line]");
    if (startLineEl && endLineEl) {
      const s = Number(startLineEl.dataset.line || 0);
      const e = Number(endLineEl.dataset.line || 0);
      if (s > 0 && e >= s) return { startLine: s, endLine: e };
    }
    const preRange = document.createRange();
    preRange.selectNodeContents(codeEl);
    preRange.setEnd(range.startContainer, range.startOffset);
    const beforeText = String(preRange.toString() || "");
    const selText = String(range.toString() || "");
    const beforeBreaks = (beforeText.match(/\n/g) || []).length;
    const trimmedSel = selText.endsWith("\n") ? selText.slice(0, -1) : selText;
    const innerBreaks = (trimmedSel.match(/\n/g) || []).length;
    const startLine = base + beforeBreaks;
    return { startLine, endLine: startLine + innerBreaks };
  } catch {
    return { startLine: 0, endLine: 0 };
  }
}

function getSafeCssPxVar(name) {
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(name);
    const val = parseFloat(raw);
    return Number.isFinite(val) ? Math.max(0, val) : 0;
  } catch {
    return 0;
  }
}

export function createSelectionToolbarController({
  getCopy = () => ({}),
  getIcons = () => ({}),
  esc = (v) => String(v ?? ""),
  isTouchLike = () => false,
  isAndroidShell = () => false,
  canQuoteChat = () => false,
  canAskMainChat = () => false,
  getOpenFileMeta = () => null,
  copyText = async () => false,
  hasNativeClipboard = () => null,
  readClipboardText = async () => null,
  onQuoteChat = () => {},
  onAskFromSidebar = () => {},
  onToast = () => {},
  onHaptic = () => {},
} = {}) {
  const BAR_ID = "selection-float-bar";
  let debounceTimer = null;
  let touchDragging = false;
  let activeSnapshot = null;
  let bound = false;
  const editableRevisions = new WeakMap();

  function getBarEl() {
    return document.getElementById(BAR_ID);
  }

  function hide() {
    activeSnapshot = null;
    const bar = getBarEl();
    if (bar) {
      bar.hidden = true;
      bar.classList.remove("is-modal-layer", "is-below");
    }
  }

  function isIgnoredSessionListTarget(el) {
    if (!el || typeof el.closest !== "function") return false;
    if (isEditableTextControl(el)) return false;
    return Boolean(el.closest("#session-list-region, .session-item, .session-action-menu"));
  }

  function resolveRightPaneSourceMeta(hostEl, range, editableEl) {
    const fileMeta = getOpenFileMeta() || null;
    if (editableEl && editableEl.id === "file-editor-input") {
      const start = Number(editableEl.selectionStart ?? 0);
      const end = Number(editableEl.selectionEnd ?? 0);
      const baseLine = Math.max(1, Number(fileMeta?.startLine || 1));
      const { startLine, endLine } = computeTextLineRangeFromOffsets(editableEl.value || "", start, end, baseLine);
      return {
        sourceKind: "file",
        filePath: String(fileMeta?.relPath || fileMeta?.name || "").trim(),
        lang: String(fileMeta?.lang || "").trim(),
        startLine,
        endLine,
      };
    }
    if (!hostEl) return { sourceKind: "sidebar", filePath: "", lang: "", startLine: 0, endLine: 0 };
    const codePre = hostEl.closest(".wb-file-preview-pre");
    if (codePre) {
      const codeEl = codePre.querySelector("code") || codePre;
      const baseLine = Math.max(1, Number(fileMeta?.startLine || 1));
      const { startLine, endLine } = computeSelectedLineRange(range, codeEl, baseLine);
      return {
        sourceKind: "file",
        filePath: String(fileMeta?.relPath || fileMeta?.name || "").trim(),
        lang: String(fileMeta?.lang || "").trim(),
        startLine,
        endLine,
      };
    }
    if (hostEl.closest(".wb-md-preview, .wb-csv-wrap")) {
      return {
        sourceKind: "file",
        filePath: String(fileMeta?.relPath || fileMeta?.name || "").trim(),
        lang: "",
        startLine: 0,
        endLine: 0,
      };
    }
    if (hostEl.closest(".wb-diff-section")) {
      return { sourceKind: "diff", filePath: "", lang: "diff", startLine: 0, endLine: 0 };
    }
    if (hostEl.closest("#shell-output-view, .wb-shell-output")) {
      return { sourceKind: "shell", filePath: "", lang: "text", startLine: 0, endLine: 0 };
    }
    return { sourceKind: "subagent", filePath: "", lang: "", startLine: 0, endLine: 0 };
  }

  function buildEditableSnapshot(el, { allowCollapsed = false, pointerClientX = null, pointerClientY = null } = {}) {
    if (!isEditableTextControl(el)) return null;
    const val = String(el.value || "");
    const start = Math.max(0, Number(el.selectionStart ?? 0));
    const end = Math.max(start, Number(el.selectionEnd ?? start));
    const collapsed = end <= start;
    if (collapsed && !allowCollapsed) return null;
    const text = collapsed ? "" : val.slice(start, end);
    if (!collapsed && text.length < 1) return null;

    const nativeHasClip = hasNativeClipboard();
    const hasClipboard = nativeHasClip !== null ? Boolean(nativeHasClip) : true;
    const isFileEditor = el.id === "file-editor-input";
    const canAsk = Boolean(isFileEditor && !collapsed && canAskMainChat());
    const actions = resolveSelectionActions({
      contextKind: isFileEditor ? "sidebar" : "editable",
      editable: true,
      collapsed,
      canReply: false,
      canAsk,
      hasClipboard,
      isFullySelected: val.length > 0 && start === 0 && end === val.length,
      canSelectAll: val.length > 0,
    });
    if (actions.length === 0) return null;

    const rect = el.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    const anchorRect =
      collapsed && Number.isFinite(pointerClientX) && Number.isFinite(pointerClientY)
        ? {
            left: Math.max(rect.left, Math.min(rect.right, pointerClientX)),
            right: Math.max(rect.left, Math.min(rect.right, pointerClientX)),
            top: Math.max(rect.top, Math.min(rect.bottom, pointerClientY - 6)),
            bottom: Math.max(rect.top, Math.min(rect.bottom, pointerClientY + 6)),
            width: 0,
            height: 12,
          }
        : rect;

    return {
      contextKind: isFileEditor ? "sidebar" : "editable",
      editable: true,
      collapsed,
      targetEl: el,
      selStart: start,
      selEnd: end,
      text,
      actions,
      anchorRect,
      inModal: Boolean(el.closest(".modal-backdrop")),
      sourceMeta: isFileEditor ? resolveRightPaneSourceMeta(el, null, el) : null,
    };
  }

  function buildDomSelectionSnapshot() {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const rawText = String(sel.toString() || "");
    const text = rawText.trim();
    if (text.length < 1) return null;
    const range = sel.getRangeAt(0);
    const common = range.commonAncestorContainer;
    const hostEl = common?.nodeType === 1 ? common : common?.parentElement;
    if (!hostEl || isIgnoredSessionListTarget(hostEl)) return null;
    if (hostEl.closest(`#${BAR_ID}, button, input, textarea, select`)) return null;

    const tl = document.getElementById("timeline-region");
    const rp = document.getElementById("right-pane-region");
    let contextKind = "";
    if (rp && rp.contains(hostEl)) {
      if (!hostEl.closest(".wb-file-preview, .wb-md-preview, .wb-csv-wrap, .wb-diff-section, #shell-output-view, .subagent-drawer-feed")) {
        return null;
      }
      contextKind = "sidebar";
    } else if (tl && tl.contains(hostEl)) {
      contextKind = "timeline";
    } else {
      return null;
    }

    const actions = resolveSelectionActions({
      contextKind,
      editable: false,
      collapsed: false,
      canReply: Boolean(canQuoteChat()),
      canAsk: Boolean(canAskMainChat()),
    });
    if (actions.length === 0) return null;

    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    return {
      contextKind,
      editable: false,
      collapsed: false,
      targetEl: hostEl,
      selStart: 0,
      selEnd: 0,
      text: rawText.slice(0, 4000),
      actions,
      anchorRect: rect,
      inModal: Boolean(hostEl.closest(".modal-backdrop")),
      sourceMeta: contextKind === "sidebar" ? resolveRightPaneSourceMeta(hostEl, range, null) : null,
    };
  }

  function renderAndPositionBar(snapshot) {
    const bar = getBarEl();
    if (!bar || !snapshot || !Array.isArray(snapshot.actions) || snapshot.actions.length === 0) {
      hide();
      return;
    }
    const c = getCopy() || {};
    const icons = getIcons() || {};
    const defs = {
      copy: { icon: icons.copy || "", label: c.selCopy || "Copy", gold: false },
      cut: { icon: icons.scissors || "", label: c.selCut || "Cut", gold: false },
      paste: { icon: icons.clipboardPaste || "", label: c.selPaste || "Paste", gold: false },
      "select-all": { icon: icons.selectAll || "", label: c.selSelectAll || "Select All", gold: false },
      quote: { icon: icons.quote || "", label: c.selQuote || c.quoteAppend || "Quote", gold: true },
      ask: { icon: icons.sparkles || icons.quote || "", label: c.selAsk || "Ask", gold: true },
    };

    const buttonsHtml = snapshot.actions
      .map((act, idx) => {
        const def = defs[act];
        if (!def) return "";
        const sep = idx > 0 ? '<span class="selection-float-sep" aria-hidden="true"></span>' : "";
        const idAttr = act === "quote" ? ' id="quote-float-btn"' : "";
        return `${sep}<button type="button"${idAttr} class="selection-float-btn${def.gold ? " is-primary" : ""}" data-selection-action="${esc(act)}">${def.icon}<span>${esc(def.label)}</span></button>`;
      })
      .join("");

    if (!buttonsHtml) {
      hide();
      return;
    }
    activeSnapshot = snapshot;
    bar.innerHTML = buttonsHtml;
    bar.classList.toggle("is-modal-layer", Boolean(snapshot.inModal));
    bar.hidden = false;

    const vv = window.visualViewport;
    const viewportWidth = vv?.width || window.innerWidth || 390;
    const viewportHeight = vv?.height || window.innerHeight || 844;
    const viewportTop = vv?.offsetTop || 0;
    const safeTop = getSafeCssPxVar("--safe-top") || (viewportWidth <= 639 ? 46 : 56);
    const safeBottom = getSafeCssPxVar("--safe-bottom");
    const barRect = bar.getBoundingClientRect();
    const pos = computeSelectionBarPosition({
      anchorRect: snapshot.anchorRect,
      barWidth: barRect.width || bar.offsetWidth || 180,
      barHeight: barRect.height || bar.offsetHeight || 38,
      viewportWidth,
      viewportHeight,
      viewportTop,
      safeTop,
      safeBottom,
      isTouch: Boolean(isTouchLike() || isAndroidShell()),
    });
    bar.classList.toggle("is-below", pos.placement === "below");
    bar.style.left = `${pos.left}px`;
    bar.style.top = `${pos.top}px`;
  }

  function updateFromCurrentSelection() {
    if (touchDragging) return;
    const bar = getBarEl();
    if (!bar) return;

    const activeEl = document.activeElement;
    if (isEditableTextControl(activeEl)) {
      const editSnap = buildEditableSnapshot(activeEl, { allowCollapsed: false });
      if (editSnap) {
        renderAndPositionBar(editSnap);
        return;
      }
      // Keep long-press collapsed caret toolbar (Paste / Select All) open across trailing selectionchange/touchend events
      if (
        !bar.hidden &&
        activeSnapshot?.editable &&
        activeSnapshot.collapsed &&
        activeSnapshot.stickyCollapsed &&
        activeSnapshot.targetEl === activeEl
      ) {
        return;
      }
    }

    const domSnap = buildDomSelectionSnapshot();
    if (domSnap) {
      renderAndPositionBar(domSnap);
      return;
    }

    hide();
  }

  function scheduleUpdate(delayMs = 100) {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(updateFromCurrentSelection, delayMs);
  }

  function applyEditableTextReplacement(el, start, end, replacement) {
    if (!el) return;
    const val = String(el.value || "");
    const safeStart = Math.max(0, Math.min(val.length, start));
    const safeEnd = Math.max(safeStart, Math.min(val.length, end));
    const ins = String(replacement ?? "");
    try {
      el.focus({ preventScroll: true });
    } catch {
      try { el.focus(); } catch {}
    }
    if (typeof el.setRangeText === "function") {
      el.setRangeText(ins, safeStart, safeEnd, "end");
    } else {
      el.value = val.slice(0, safeStart) + ins + val.slice(safeEnd);
      const nextPos = safeStart + ins.length;
      try { el.setSelectionRange(nextPos, nextPos); } catch {}
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function captureCurrentEditableSnapshot(snap, actionName) {
    const el = snap?.targetEl;
    if (!isEditableTextControl(el) || !el.isConnected) return null;
    const active = document.activeElement;
    if (active && active !== el && active !== document.body && active !== document.documentElement) return null;
    const value = String(el.value || "");
    const start = Math.max(0, Math.min(value.length, Number(el.selectionStart ?? 0)));
    const end = Math.max(start, Math.min(value.length, Number(el.selectionEnd ?? start)));
    if ((actionName === "copy" || actionName === "cut") && end <= start) return null;
    return { ...snap, selStart: start, selEnd: end, text: value.slice(start, end), sourceValue: value, revision: editableRevisions.get(el) || 0 };
  }

  function isEditableSnapshotCurrent(snap) {
    const el = snap?.targetEl;
    return Boolean(
      isEditableTextControl(el) && el.isConnected && String(el.value || "") === snap.sourceValue &&
      Number(el.selectionStart) === snap.selStart && Number(el.selectionEnd) === snap.selEnd &&
      (editableRevisions.get(el) || 0) === snap.revision
    );
  }

  async function executeAction(actionName) {
    let snap = activeSnapshot;
    if (!snap) {
      hide();
      return;
    }
    if (snap.editable && (actionName === "copy" || actionName === "cut" || actionName === "paste")) {
      snap = captureCurrentEditableSnapshot(snap, actionName);
      if (!snap) {
        hide();
        return;
      }
    }
    const c = getCopy() || {};
    onHaptic();

    if (actionName === "copy") {
      const text = snap.text;
      hide();
      if (!snap.editable) {
        try { window.getSelection()?.removeAllRanges?.(); } catch {}
      }
      const ok = await copyText(text);
      if (ok) onToast(c.selCopiedToast || c.copiedText || "Copied", false);
      return;
    }

    if (actionName === "cut" && snap.editable && snap.targetEl) {
      const text = snap.text;
      const el = snap.targetEl;
      const s = snap.selStart;
      const e = snap.selEnd;
      hide();
      const ok = await copyText(text);
      if (ok && isEditableSnapshotCurrent(snap)) {
        applyEditableTextReplacement(el, s, e, "");
        onToast(c.selCutToast || "Cut", false);
      }
      return;
    }

    if (actionName === "paste" && snap.editable && snap.targetEl) {
      const el = snap.targetEl;
      const s = snap.selStart;
      const e = snap.selEnd;
      hide();
      const clipText = await readClipboardText();
      if (clipText === null) {
        onToast(c.selPasteDeniedToast || "Clipboard access blocked; use keyboard paste", true);
        return;
      }
      if (!clipText) return;
      if (!isEditableSnapshotCurrent(snap)) return;
      applyEditableTextReplacement(el, s, e, clipText);
      onToast(c.selPastedToast || "Pasted", false);
      return;
    }

    if (actionName === "select-all" && snap.editable && snap.targetEl) {
      const el = snap.targetEl;
      try {
        el.focus({ preventScroll: true });
        el.setSelectionRange(0, String(el.value || "").length);
      } catch {
        try { el.select(); } catch {}
      }
      scheduleUpdate(30);
      return;
    }

    if (actionName === "quote") {
      const snippet = formatChatQuoteSnippet(snap.text);
      hide();
      try { window.getSelection()?.removeAllRanges?.(); } catch {}
      if (!snippet) return;
      onQuoteChat(snippet);
      return;
    }

    if (actionName === "ask") {
      const snippet = formatSidebarAskSnippet({
        text: snap.text,
        ...(snap.sourceMeta || {}),
      });
      hide();
      if (!snap.editable) {
        try { window.getSelection()?.removeAllRanges?.(); } catch {}
      }
      if (!snippet) return;
      onAskFromSidebar(snippet);
      return;
    }
  }

  function handleContextMenu(e) {
    const target = e.target instanceof Element ? e.target : null;
    if (!target || isIgnoredSessionListTarget(target)) return;
    const isManagedTouch = Boolean(isTouchLike() || isAndroidShell());
    if (!isManagedTouch) return;

    const editableEl = isEditableTextControl(target) ? target : null;
    if (editableEl) {
      e.preventDefault();
      clearTimeout(debounceTimer);
      const snap = buildEditableSnapshot(editableEl, {
        allowCollapsed: true,
        pointerClientX: e.clientX,
        pointerClientY: e.clientY,
      });
      if (snap) {
        if (snap.collapsed) snap.stickyCollapsed = true;
        renderAndPositionBar(snap);
      }
      return;
    }

    const tl = document.getElementById("timeline-region");
    const rp = document.getElementById("right-pane-region");
    if ((tl && tl.contains(target)) || (rp && rp.contains(target))) {
      e.preventDefault();
      scheduleUpdate(40);
    }
  }

  function handleGlobalPointerDown(e) {
    const target = e.target instanceof Element ? e.target : null;
    const bar = getBarEl();
    if (bar && target && bar.contains(target)) {
      e.preventDefault();
      return;
    }
    if (bar && !bar.hidden) {
      // Dismiss sticky collapsed Paste bar on any tap outside the bar itself
      if (activeSnapshot?.stickyCollapsed) {
        hide();
        return;
      }
      // Allow selection start/tap elsewhere to settle via selectionchange
      if (!target || (!target.closest("#timeline-region, #right-pane-region") && !isEditableTextControl(target))) {
        hide();
      }
    }
  }

  function handleGlobalMouseDown(e) {
    const target = e.target instanceof Element ? e.target : null;
    const bar = getBarEl();
    if (bar && target && bar.contains(target)) {
      e.preventDefault();
    }
  }

  function handleGlobalClick(e) {
    const target = e.target instanceof Element ? e.target : null;
    const btn = target?.closest?.(`#${BAR_ID} [data-selection-action]`);
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const act = String(btn.dataset.selectionAction || "");
    if (act) void executeAction(act);
  }

  function bind() {
    if (bound) return;
    bound = true;
    document.addEventListener("selectionchange", () => scheduleUpdate(100));
    document.addEventListener("input", (event) => {
      const target = event.target;
      if (isEditableTextControl(target)) editableRevisions.set(target, (editableRevisions.get(target) || 0) + 1);
      if (activeSnapshot?.stickyCollapsed || (activeSnapshot?.editable && activeSnapshot.targetEl === target)) hide();
    });
    document.addEventListener("mouseup", (e) => {
      const t = e.target instanceof Element ? e.target : null;
      if (t?.closest?.(`#${BAR_ID}`)) return;
      scheduleUpdate(40);
    });
    document.addEventListener("keyup", () => scheduleUpdate(60));
    document.addEventListener("contextmenu", handleContextMenu);
    document.addEventListener("pointerdown", handleGlobalPointerDown, true);
    document.addEventListener("mousedown", handleGlobalMouseDown, true);
    document.addEventListener("click", handleGlobalClick, true);
    document.addEventListener(
      "touchstart",
      (e) => {
        const t = e.target instanceof Element ? e.target : null;
        if (t?.closest?.(`#${BAR_ID}`)) return;
        touchDragging = false;
      },
      { passive: true }
    );
    document.addEventListener(
      "touchmove",
      (e) => {
        const t = e.target instanceof Element ? e.target : null;
        if (t?.closest?.(`#${BAR_ID}`)) return;
        if (activeSnapshot && !activeSnapshot.collapsed) {
          touchDragging = true;
        }
      },
      { passive: true }
    );
    const onTouchRelease = (e) => {
      const t = e?.target instanceof Element ? e.target : null;
      if (t?.closest?.(`#${BAR_ID}`)) return;
      if (touchDragging) {
        touchDragging = false;
        scheduleUpdate(90);
      } else {
        scheduleUpdate(110);
      }
    };
    document.addEventListener("touchend", onTouchRelease, { passive: true });
    document.addEventListener("touchcancel", onTouchRelease, { passive: true });
    window.addEventListener(
      "scroll",
      () => {
        const bar = getBarEl();
        if (bar && !bar.hidden) hide();
      },
      true
    );
    window.addEventListener("resize", hide);
    window.visualViewport?.addEventListener?.("resize", hide);
  }

  return {
    bind,
    hide,
    refresh: () => scheduleUpdate(20),
    getActiveSnapshot: () => activeSnapshot,
  };
}
