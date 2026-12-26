import { escHtml as esc } from "/assets/markdown.js";
import {
  buildReportIssueUrl,
  buildSanitizedDiagnostics,
  resolveCommunityLink,
} from "/assets/about-feedback.js";
import { externalBotAvatarUrl } from "./external-bot-create.js";
import { resolveSharedContactStatusMeta } from "./shared-bot-contacts-ui.js";
import { getTechnicalDetailsLabel, pickTechnicalDetails, renderReleaseNotesHtml } from "./release-notes.js";
import {
  DEVICE_OS_ORDER,
  DEVICE_TYPE_ORDER,
  VALID_DEVICE_ICON_KINDS,
  formatCleanDeviceName,
  getDeviceOsIconKind,
  getDeviceOsLabel,
  getDeviceTypeLabel,
  groupDevicesByOs,
  groupDevicesByType,
  resolveDeviceIconKind,
  resolveDeviceOsKey,
  sortDevicesByOs,
  sortDevicesByType,
} from "./device-types.js";
export {
  DEVICE_OS_ORDER,
  DEVICE_TYPE_ORDER,
  formatCleanDeviceName,
  getDeviceOsIconKind,
  getDeviceOsLabel,
  getDeviceTypeLabel,
  groupDevicesByOs,
  groupDevicesByType,
  resolveDeviceIconKind,
  resolveDeviceOsKey,
  sortDevicesByOs,
  sortDevicesByType,
};

export function resolveEffectiveDeviceLatency(
  dev,
  { clientProbe = null, activeHostRttMs = null, isHostSelf = false, isLocalNode = false, isOnlineOverride = null, copy = {} } = {}
) {
  const directLabel = copy?.latencyClientDirect || "Direct from here";
  const viaMasterLabel = copy?.latencyViaMaster || "Via host";
  const localLanLabel = copy?.latencyLocalLan || "Local LAN";
  if (clientProbe && clientProbe.ok && Number.isFinite(clientProbe.rttMs)) {
    const rttMs = Math.max(1, Math.round(clientProbe.rttMs));
    return {
      rttMs,
      mode: "direct",
      routeKind: clientProbe.kind || "public",
      label: `${rttMs} ms · ${directLabel}`,
    };
  }
  const isOnline =
    typeof isOnlineOverride === "boolean"
      ? isOnlineOverride
      : Boolean(dev?.isSelf || dev?.online || dev?.status === "online");
  const devId = String(dev?.deviceId || "").trim();
  const savedDevId = String(dev?.savedDeviceId || "").trim();
  const isUnmergedSavedMobile = Boolean(dev?.savedMobile && !dev?.peerMerged);
  const isAndroidNode = Boolean(
    isLocalNode ||
      dev?.isLocalNode ||
      String(dev?.role || "").trim().toLowerCase() === "mobile-node" ||
      String(dev?.platform || "").trim().toLowerCase() === "android" ||
      /^and_[a-z0-9_-]{4,64}$/i.test(devId) ||
      /^and_[a-z0-9_-]{4,64}$/i.test(savedDevId)
  );
  const isUnmergedLocalOnly = Boolean(isLocalNode || isUnmergedSavedMobile || (dev?.isLocalNode && !dev?.peerMerged));
  if (isUnmergedLocalOnly) {
    if (!isOnline) {
      return {
        rttMs: null,
        mode: "offline",
        label: "",
      };
    }
    return {
      rttMs: null,
      mode: isAndroidNode ? "local_lan" : "unmerged",
      label: isAndroidNode ? localLanLabel : "",
    };
  }
  if (!isHostSelf && isOnline) {
    const peerRtt =
      typeof dev?.rttMs === "number" && Number.isFinite(dev.rttMs) ? Math.max(1, Math.round(dev.rttMs)) : null;
    const hostRtt =
      typeof activeHostRttMs === "number" && Number.isFinite(activeHostRttMs)
        ? Math.max(1, Math.round(activeHostRttMs))
        : null;
    const combinedRtt =
      hostRtt !== null && peerRtt !== null ? hostRtt + peerRtt : peerRtt !== null ? peerRtt : null;
    return {
      rttMs: combinedRtt,
      mode: "via_master",
      hostPeerRttMs: peerRtt,
      label: combinedRtt !== null ? `~${combinedRtt} ms · ${viaMasterLabel}` : viaMasterLabel,
    };
  }
  return {
    rttMs: null,
    mode: isHostSelf ? "self" : "offline",
    label: "",
  };
}
import {
  renderBotAvatarMarkup,
  renderTemplatePresetCardsMarkup,
  resolveAvatarStateFromRuntime,
  resolveBotStateLabel,
} from "./bot-avatar.js";

export function resolveExternalBotContactFields(bot, copy = {}) {
  const c = copy || {};
  const transports = Array.isArray(bot?.contactTransports) ? bot.contactTransports : [];
  const source = String(bot?.source || "").trim() || c.externalBotExternal || "External Bot";
  const transportLabel = (type) => {
    if (type === "webhook") return c.externalBotWebhook || "Webhook";
    if (type === "email") return c.externalBotEmail || "Email";
    if (type === "signal_poll") return c.externalBotSignal || "Signal Poll";
    return String(type || "").trim();
  };
  const transportText = transports.map((item) => transportLabel(item?.type)).filter(Boolean).join(" · ");
  const sourceText = transportText ? `${source} · ${transportText}` : source;
  const addressText = transports.map((item) => String(item?.address || "").trim()).filter(Boolean).join(" · ");
  return { sourceText, addressText, transportText };
}

function renderEngineAvatarIcon(engine, size, renderEngineIcon) {
  const fn = typeof renderEngineIcon === "function" ? renderEngineIcon : globalThis?.__lmcpRenderEngineIcon;
  if (typeof fn === "function") return fn(engine, { size });
  return `<span class="engine-brand-icon is-mono is-fallback" data-engine="fallback" aria-hidden="true"><svg viewBox="0 0 24 24" width="${size}" height="${size}" focusable="false" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" d="M12 3.2 19.6 7.6v8.8L12 20.8 4.4 16.4V7.6L12 3.2Z"/><circle cx="12" cy="12" r="2.3" fill="currentColor"/></svg></span>`;
}

export function renderAskUserQuestionCardMarkup(
  q,
  { draft = null, copy = {}, icons = {}, formatRelativeTime = (x) => x || "", highlightedId = "" } = {}
) {
  if (!q) return "";
  const c = copy || {};
  const isPending = q.status === "pending";
  const isHighlighted = Boolean(highlightedId && highlightedId === q.id);
  const selectedSet = draft?.selected instanceof Set ? draft.selected : new Set(Array.isArray(q.selectedOptions) ? q.selectedOptions : []);
  const freeText = draft && typeof draft.freeText === "string" ? draft.freeText : q.answerText || "";
  const submitting = Boolean(draft?.submitting);
  const options = Array.isArray(q.options) ? q.options : [];
  const caller = q.callerAgent || q.engine || "agent";
  const statusLabel = isPending ? c.askPendingBadge || "Pending" : c.askAnsweredBadge || "Answered";

  return `
    <div class="ask-durable-card${isPending ? " is-pending" : " is-settled"}${isHighlighted ? " is-highlighted" : ""}" data-question-id="${esc(q.id)}">
      <div class="ask-durable-head">
        <div class="ask-durable-caller">
          <span class="status-dot ${isPending ? "status-running" : "status-ready"}" aria-hidden="true"></span>
          <span class="ask-durable-agent">@${esc(caller)}</span>
        </div>
        <div class="ask-durable-head-right">
          <span class="ask-durable-badge${isPending ? " is-gold" : ""}">${esc(statusLabel)}</span>
          ${q.createdAt ? `<span class="session-time">${esc(formatRelativeTime(q.createdAt))}</span>` : ""}
        </div>
      </div>
      <div class="ask-durable-title">${esc(q.title || "")}</div>
      ${
        q.contextSummary && q.contextSummary !== q.title
          ? `<div class="ask-durable-ctx">${esc(q.contextSummary)}</div>`
          : ""
      }
      ${
        isPending
          ? `
            ${
              options.length > 0
                ? `<div class="ask-durable-options" role="group" aria-label="${esc(q.multiSelect ? c.askMultiHint || "Multi-select" : c.askSingleHint || "Single-select")}">
                    ${options
                      .map((opt) => {
                        const active = selectedSet.has(opt);
                        return `
                          <button
                            type="button"
                            class="ask-durable-opt-btn${active ? " is-selected" : ""}"
                            data-action="ask-toggle-option"
                            data-question-id="${esc(q.id)}"
                            data-option="${esc(opt)}"
                            data-multi="${q.multiSelect ? "1" : "0"}"
                            aria-pressed="${active ? "true" : "false"}"
                            ${submitting ? "disabled" : ""}
                          >
                            <span class="ask-opt-mark">${active ? icons.check || "✓" : ""}</span>
                            <span>${esc(opt)}</span>
                          </button>
                        `;
                      })
                      .join("")}
                  </div>`
                : ""
            }
            ${
              q.allowFreeText !== false
                ? `<input
                    type="text"
                    class="ask-freetext-input"
                    data-question-id="${esc(q.id)}"
                    value="${esc(freeText)}"
                    placeholder="${esc(c.askFreeTextPlaceholder || "Add custom note (optional)...")}"
                    autocomplete="off"
                    ${submitting ? "disabled" : ""}
                  />`
                : ""
            }
            <div class="ask-durable-actions">
              <button
                type="button"
                class="btn btn-gold btn-compact"
                data-action="ask-submit"
                data-question-id="${esc(q.id)}"
                ${submitting ? "disabled" : ""}
              >${esc(c.askSubmitBtn || "Submit & Wake")}</button>
              <button
                type="button"
                class="btn btn-ghost btn-compact"
                data-action="ask-dismiss"
                data-question-id="${esc(q.id)}"
                ${submitting ? "disabled" : ""}
              >${esc(c.askDismissBtn || "Dismiss")}</button>
            </div>
          `
          : `
            <div class="ask-durable-answer-summary">
              ${
                Array.isArray(q.selectedOptions) && q.selectedOptions.length > 0
                  ? `<span class="ask-durable-ans-pill">${esc(q.selectedOptions.join(" · "))}</span>`
                  : ""
              }
              ${q.answerText ? `<span class="ask-durable-ans-text">${esc(q.answerText)}</span>` : ""}
            </div>
          `
      }
    </div>
  `;
}

export function renderMobileQuickAddPopoverMarkup({
  workbenchRooms = false,
  open = false,
  isAndroid = false,
  batchMode = false,
  copy = {},
  icons = {},
} = {}) {
  if (!open) return "";
  const c = copy || {};
  return `
    <div class="combo-popover mobile-quick-add-popover" role="menu" data-combo-popover="mobile-quick-add">
      <button type="button" class="topbar-more-item" data-action="open-create">
        <span class="topbar-more-item-main">${icons.plus || "+"}<span>${esc(c.quickNewDirect || "New Direct Chat")}</span></span>
      </button>
      ${
        isAndroid
          ? `<button type="button" class="topbar-more-item" data-action="connect-start-qr">
              <span class="topbar-more-item-main">${icons.qrCode || icons.smartphone || icons.laptop || ""}<span>${esc(c.quickScanDevice || "Scan to Connect PC")}</span></span>
            </button>`
          : ""
      }
      ${workbenchRooms ? `<button type="button" class="topbar-more-item" data-action="room-open-create-modal">
        <span class="topbar-more-item-main">${icons.layers || icons.plus || "+"}<span>${esc(c.quickNewRoom || "New Group Room")}</span></span>
      </button>` : ""}
      <div class="topbar-more-divider"></div>
      <button type="button" class="topbar-more-item" data-action="room-open-templates-modal">
        <span class="topbar-more-item-main">${icons.sliders || ""}<span>${esc(c.templatesTitle || "Bot Templates")}</span></span>
      </button>
      <button type="button" class="topbar-more-item" data-action="toggle-batch-mode">
        <span class="topbar-more-item-main">${icons.check || ""}<span>${esc(batchMode ? c.cancelBtn || "Done" : c.quickBatchManage || "Batch Manage")}</span></span>
      </button>
    </div>
  `;
}

export function renderDesktopLeftRailMarkup({
  activeTab = "messages",
  pendingQuestionCount = 0,
  hasUpdateAvailable = false,
  connectDotTone = "",
  themeMode = "auto",
  themeLabel = "",
  copy = {},
  icons = {},
} = {}) {
  const c = copy || {};
  const badgeNum = Number(pendingQuestionCount || 0);
  const topItems = [
    {
      id: "messages",
      label: c.tabMessages || "Chats",
      icon: icons.messageSquare || icons.terminal || "",
      badge: badgeNum,
    },
    {
      id: "contacts",
      label: c.tabContacts || "Contacts",
      icon: icons.users || icons.layers || "",
    },
    {
      id: "connect",
      label: c.tabConnect || "Connect",
      icon: icons.power || icons.radio || icons.laptop || "",
      dotTone: connectDotTone || "",
    },
  ];
  const settingsItem = {
    id: "me",
    label: c.tabMe || "Settings",
    icon: icons.sliders || icons.user || icons.shield || "",
    dot: Boolean(hasUpdateAvailable),
  };
  const renderRailBtn = (item) => `
    <button
      type="button"
      role="tab"
      class="desktop-rail-tab${activeTab === item.id ? " is-active" : ""}"
      data-action="mobile-switch-tab"
      data-mobile-tab="${esc(item.id)}"
      title="${esc(item.label)}"
      aria-label="${esc(item.label)}"
      aria-selected="${activeTab === item.id ? "true" : "false"}"
    >
      <span class="desktop-rail-icon">
        ${item.icon}
        ${
          item.badge > 0
            ? `<span class="desktop-rail-badge">${item.badge > 99 ? "99+" : item.badge}</span>`
            : item.dotTone
              ? `<span class="desktop-rail-dot tone-${esc(item.dotTone)}" aria-hidden="true"></span>`
              : item.dot
                ? `<span class="desktop-rail-dot" aria-hidden="true"></span>`
                : ""
        }
      </span>
      <span class="desktop-rail-label">${esc(item.label)}</span>
    </button>
  `;
  const curTheme = themeMode === "light" || themeMode === "dark" ? themeMode : "auto";
  const themeIcon = curTheme === "light" ? icons.sun || "" : curTheme === "dark" ? icons.moon || "" : icons.monitor || icons.sun || "";
  const themeOrder = ["auto", "light", "dark"];
  return `
    <nav id="desktop-left-rail" class="desktop-left-rail" role="tablist" aria-orientation="vertical" aria-label="Primary">
      <div class="desktop-rail-main">
        ${topItems.map(renderRailBtn).join("")}
      </div>
      <div class="desktop-rail-footer">
        <button
          type="button"
          class="desktop-rail-theme-btn"
          data-action="toggle-theme"
          title="${esc(themeLabel || curTheme)}"
          aria-label="${esc(themeLabel || curTheme)}"
        >
          <span class="desktop-rail-icon">${themeIcon}</span>
          <span class="desktop-rail-theme-dots" aria-hidden="true">
            ${themeOrder.map((m) => `<span class="theme-dot${curTheme === m ? " is-active" : ""}"></span>`).join("")}
          </span>
        </button>
        ${renderRailBtn(settingsItem)}
      </div>
    </nav>
  `;
}

export function renderMobileBottomNavMarkup({
  activeTab = "messages",
  pendingQuestionCount = 0,
  hasUpdateAvailable = false,
  connectDotTone = "",
  copy = {},
  icons = {},
} = {}) {
  const c = copy || {};
  const badgeNum = Number(pendingQuestionCount || 0);
  const items = [
    {
      id: "messages",
      label: c.tabMessages || "Chats",
      icon: icons.messageSquare || icons.terminal || "",
      badge: badgeNum,
    },
    {
      id: "contacts",
      label: c.tabContacts || "Contacts",
      icon: icons.users || icons.layers || "",
    },
    {
      id: "connect",
      label: c.tabConnect || "Connect",
      icon: icons.power || icons.radio || icons.laptop || "",
      dotTone: connectDotTone || "",
    },
    {
      id: "me",
      label: c.tabMe || "Settings",
      icon: icons.sliders || icons.user || icons.shield || "",
      dot: Boolean(hasUpdateAvailable),
    },
  ];
  return `
    <nav id="mobile-bottom-nav" class="mobile-bottom-nav" role="tablist" aria-label="Primary">
      ${items
        .map(
          (item) => `
            <button
              type="button"
              role="tab"
              class="mobile-bottom-tab${activeTab === item.id ? " is-active" : ""}"
              data-action="mobile-switch-tab"
              data-mobile-tab="${esc(item.id)}"
              aria-selected="${activeTab === item.id ? "true" : "false"}"
            >
              <span class="mobile-bottom-tab-icon">
                ${item.icon}
                ${
                  item.badge > 0
                    ? `<span class="mobile-tab-badge">${item.badge > 99 ? "99+" : item.badge}</span>`
                    : item.dotTone
                      ? `<span class="mobile-tab-dot tone-${esc(item.dotTone)}" aria-hidden="true"></span>`
                      : item.dot
                        ? `<span class="mobile-tab-dot" aria-hidden="true"></span>`
                        : ""
                }
              </span>
              <span class="mobile-bottom-tab-label">${esc(item.label)}</span>
            </button>
          `
        )
        .join("")}
    </nav>
  `;
}

export function renderMobileConnectLanListMarkup({ lanPeers = [], copy = {}, icons = {} } = {}) {
  const c = copy || {};
  const list = Array.isArray(lanPeers) ? lanPeers.filter((p) => p && (p.origin || p.host)) : [];
  if (list.length === 0) {
    return `<div class="connect-lan-empty">${esc(c.connectLanEmpty || "Open LocalMCP on a PC on the same Wi-Fi")}</div>`;
  }
  return list
    .map((peer) => {
      const origin = String(peer.origin || (peer.host && peer.port ? `http://${peer.host}:${peer.port}` : "")).trim();
      const title = formatCleanDeviceName(peer.serverName || peer.alias || peer.hostname || peer.host || "LocalMCP");
      const sub = origin.replace(/^https?:\/\//i, "");
      return `
        <div class="mobile-contact-row is-split">
          <div class="mobile-contact-main-btn">
            ${renderDeviceAvatarMarkup(peer, { icons })}
            <span class="mobile-contact-body">
              <span class="mobile-contact-title">${esc(title)}</span>
              <span class="mobile-contact-meta">${esc(sub)}</span>
            </span>
          </div>
          <span class="mobile-contact-actions">
            <button
              type="button"
              class="btn btn-compact btn-gold"
              data-action="connect-lan-peer"
              data-origin="${esc(origin)}"
              data-device-id="${esc(peer.deviceId || "")}"
              data-alias="${esc(title)}"
            >${icons.zap || ""}<span>${esc(c.connectLanDirectBtn || "Direct")}</span></button>
          </span>
        </div>
      `;
    })
    .join("");
}

export function buildOwnDeviceList({ isAndroid = false, savedDevices = [], peerDevices = [], activeDeviceId = "", deviceId = "", activeOrigin = "", serverName = "LocalMCP" } = {}) {
  const activeDevId = String(activeDeviceId || deviceId || "").trim();
  const saved = isAndroid && Array.isArray(savedDevices) ? savedDevices.filter(Boolean) : [];
  const peers = Array.isArray(peerDevices) ? peerDevices.filter((d) => d && d.contactType !== "contact") : [];
  const normHostKey = (raw) =>
    String(raw || "")
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\/.*$/, "")
      .toLowerCase();
  const isHostLikeLabel = (val) => {
    const s = String(val || "").trim();
    if (!s) return true;
    return /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/?$/i.test(s) || /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(s);
  };
  const collectHostKeys = (d) => {
    const keys = new Set();
    for (const raw of [d?.origin, d?.publicUrl, d?.tunnelUrl, d?.endpoint, d?.baseUrl, d?.url]) {
      const h = normHostKey(raw);
      if (h && h !== "appassets.androidplatform.net" && h !== "localhost" && !h.startsWith("127.0.0.1")) {
        keys.add(h);
      }
    }
    const labelHost = normHostKey(d?.alias || d?.name);
    if (labelHost && isHostLikeLabel(d?.alias || d?.name)) keys.add(labelHost);
    return keys;
  };
  const activeHostKey = normHostKey(activeOrigin);
  const displayDevices = [];
  for (const dev of [...saved.map((d) => ({ ...d, savedMobile: true })), ...peers]) {
    const devKeys = collectHostKeys(dev);
    let existing = displayDevices.find((item) => item.deviceId && dev.deviceId && item.deviceId === dev.deviceId);
    if (!existing && devKeys.size > 0) {
      existing = displayDevices.find((item) => {
        const itemKeys = collectHostKeys(item);
        for (const k of devKeys) {
          if (itemKeys.has(k)) return true;
        }
        return false;
      });
    }
    if (!existing && dev.isSelf && activeHostKey && activeHostKey !== "appassets.androidplatform.net") {
      existing = displayDevices.find(
        (item) => item.savedMobile && !item.peerMerged && collectHostKeys(item).has(activeHostKey)
      );
    }
    if (existing) {
      const savedAlias = existing.alias || existing.name || "";
      const savedOrigin = existing.origin || existing.publicUrl || "";
      const savedDeviceId = existing.savedMobile ? existing.savedDeviceId || existing.deviceId || "" : "";
      Object.assign(existing, dev, {
        savedMobile: Boolean(existing.savedMobile),
        peerMerged: Boolean(existing.peerMerged || !dev.savedMobile),
        ...(savedDeviceId ? { savedDeviceId } : {}),
      });
      if (!existing.origin && savedOrigin) existing.origin = savedOrigin;
      if (isHostLikeLabel(existing.alias || existing.name) && savedAlias && !isHostLikeLabel(savedAlias)) {
        existing.alias = savedAlias;
      }
    } else {
      displayDevices.push({ ...dev });
    }
  }
  if (!displayDevices.length) {
    displayDevices.push({ deviceId: activeDevId || "local", alias: serverName || "LocalMCP", origin: activeOrigin, isSelf: true, online: true });
  }
  return displayDevices;
}

export function renderMobileConnectTabMarkup({
  serverName = "LocalMCP",
  deviceId = "",
  activeOrigin = "",
  netTelemetryText = "",
  netTone = "ok",
  isAndroid = false,
  isAndroidExternalBrowser = false,
  openInAppUrl = "",
  preferNativeApp = false,
  savedDevices = [],
  peerDevices = [],
  activeDeviceId = "",
  nativeDeviceId = "",
  detailDeviceId = "",
  deviceNameDraft = null,
  deviceNoteDraft = null,
  deviceMetaSaving = false,
  deviceMetaOverrides = null,
  deviceClientProbes = null,
  activeHostRttMs = null,
  probingDeviceId = "",
  lanPeers = [],
  addOpen = false,
  manualOpen = false,
  endpointDraft = "",
  keyDraft = "",
  connectBusy = false,
  connectError = "",
  standaloneNode = null,
  nodeSubView = false,
  nodeUrlCopied = false,
  nodeMcpUrlCopied = false,
  activeUrlCopied = false,
  nodeIdCopied = false,
  nodeSecretVisible = false,
  nodeSecretText = "",
  nodeSecretCopied = false,
  nodeCfHostnameDraft = null,
  nodeCfTokenDraft = "",
  nodeCfTokenOpen = false,
  copy = {},
  wbCopy = {},
  icons = {},
} = {}) {
  const c = copy || {};
  const pCopy = wbCopy?.peers || {};
  const activeDevId = String(activeDeviceId || deviceId || "").trim();
  const nativeId = String(nativeDeviceId || "").trim();
  const overrides = deviceMetaOverrides && typeof deviceMetaOverrides === "object" ? deviceMetaOverrides : {};
  const node = standaloneNode && typeof standaloneNode === "object" ? standaloneNode : null;
  const nodeEnabled = Boolean(node?.enabled);
  const nodeRunning = Boolean(node?.running);
  const nodePaused = Boolean(node?.paused);
  const nodeUrl = String(node?.mcpUrl || "").trim();
  const nodeLanUrl = String(node?.lanUrl || "").trim();
  const nodeMode = String(node?.tunnelMode || "none").trim().toLowerCase() || "none";
  const normalizedMode =
    nodeMode === "cloudflare_token"
      ? "cloudflare_auth"
      : nodeMode === "frp"
        ? "frp_custom"
        : nodeMode;
  const isNodeLanMode = !nodeMode || nodeMode === "none" || nodeMode === "local" || nodeMode === "off";
  const nodeDisplayUrl = nodeUrl || (isNodeLanMode ? nodeLanUrl : "");
  const nodeDeviceId = String(node?.deviceId || "").trim();
  const nodeIsOnline = Boolean(nodeEnabled && (nodeUrl || (nodeRunning && isNodeLanMode)));
  const mergedSavedDevices = (() => {
    const base = isAndroid && Array.isArray(savedDevices) ? savedDevices.map((d) => ({ ...d })) : [];
    if (isAndroid && nodeDeviceId) {
      const idx = base.findIndex((d) => String(d?.deviceId || "").trim() === nodeDeviceId);
      const liveFields = {
        deviceId: nodeDeviceId,
        alias: String(node?.deviceName || "LocalMCP (Android)").trim(),
        origin: nodeDisplayUrl || (idx >= 0 ? base[idx]?.origin || "" : ""),
        publicUrl: nodeUrl || "",
        lanCandidates: nodeLanUrl ? [nodeLanUrl] : idx >= 0 ? base[idx]?.lanCandidates || [] : [],
        platform: "android",
        online: nodeIsOnline,
        paused: nodePaused,
        status: nodeEnabled && nodePaused ? "paused" : nodeIsOnline ? "online" : "offline",
        isLocalNode: true,
      };
      if (idx >= 0) {
        base[idx] = { ...base[idx], ...liveFields, alias: base[idx].alias || liveFields.alias };
      } else if (nodeEnabled) {
        base.push(liveFields);
      }
    }
    return base;
  })();
  const displayDevices = buildOwnDeviceList({ isAndroid, savedDevices: mergedSavedDevices, peerDevices, activeDeviceId, deviceId, activeOrigin, serverName });
  const resolveRowDeviceId = (dev) => String(dev?.savedMobile ? dev.savedDeviceId || dev.deviceId || "" : dev?.deviceId || "").trim();
  const resolveDevOverride = (dev) => {
    const rid = resolveRowDeviceId(dev);
    return (rid && overrides[rid]) || (dev?.deviceId && overrides[dev.deviceId]) || null;
  };
  const resolveDevLabel = (dev) => {
    const ov = resolveDevOverride(dev);
    const useOverride = Boolean(dev?.savedMobile && !dev?.peerMerged && ov?.alias);
    const raw = useOverride ? ov.alias : dev?.alias || dev?.name || dev?.hostname || dev?.deviceId || "LocalMCP";
    return formatCleanDeviceName(raw, "LocalMCP");
  };
  const resolveDevNote = (dev) => {
    const ov = resolveDevOverride(dev);
    if (dev?.savedMobile && !dev?.peerMerged && ov && typeof ov.note === "string") {
      return ov.note.trim();
    }
    return String(dev?.contactProfile?.note || dev?.note || "").trim();
  };
  const resolveDevHost = (dev) => {
    const raw = dev?.origin || dev?.publicUrl || dev?.tunnelUrl || dev?.endpoints?.publicHttpUrl || dev?.remoteAddress || "";
    const cleaned = String(raw || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    if (!cleaned || /^appassets\.androidplatform\.net\b/i.test(cleaned)) return "";
    return cleaned;
  };
  const isDevActive = (dev) => {
    const rid = resolveRowDeviceId(dev);
    return Boolean((activeDevId && (dev?.deviceId === activeDevId || rid === activeDevId)) || (!activeDevId && dev?.isSelf));
  };
  const isDevLocalNode = (dev) => Boolean(dev && isAndroid && nodeDeviceId && String(dev.deviceId || "").trim() === nodeDeviceId);
  const isDevOnline = (dev) => (isDevLocalNode(dev) ? nodeIsOnline : Boolean(dev?.isSelf || dev?.online || dev?.status === "online"));
  const isDevRemovableSaved = (dev) => {
    const rid = resolveRowDeviceId(dev);
    return Boolean(
      dev?.savedMobile &&
        !isDevActive(dev) &&
        !isDevLocalNode(dev) &&
        rid &&
        rid !== nativeId &&
        String(dev?.deviceId || "") !== nativeId
    );
  };
  const isDevManagedPeer = (dev) => Boolean(dev && !dev.isSelf && !isDevLocalNode(dev) && (!dev.savedMobile || dev.peerMerged));
  const detailKey = String(detailDeviceId || "").trim();
  const detailDev = detailKey
    ? displayDevices.find((d) => {
        const rid = resolveRowDeviceId(d);
        return rid === detailKey || String(d?.deviceId || "") === detailKey;
      }) || null
    : null;
  if (detailDev) {
    const dRowId = resolveRowDeviceId(detailDev);
    const dPeerId = String(detailDev.deviceId || dRowId).trim();
    const dName = resolveDevLabel(detailDev);
    const dNote = resolveDevNote(detailDev);
    const dHost = resolveDevHost(detailDev);
    const dActive = isDevActive(detailDev);
    const dOnline = isDevOnline(detailDev);
    const detailIsLocalNode = isDevLocalNode(detailDev);
    const dPaused = Boolean(detailIsLocalNode && nodePaused && nodeEnabled);
    const dToneCls = dActive ? "tone-gold" : dPaused ? "tone-warn" : dOnline ? "tone-ok" : "tone-muted";
    const dClientProbe =
      deviceClientProbes instanceof Map
        ? deviceClientProbes.get(dPeerId) || deviceClientProbes.get(dRowId) || null
        : deviceClientProbes && typeof deviceClientProbes === "object"
        ? deviceClientProbes[dPeerId] || deviceClientProbes[dRowId] || null
        : null;
    const dEffLatency = resolveEffectiveDeviceLatency(detailDev, {
      clientProbe: dClientProbe,
      activeHostRttMs,
      isHostSelf: Boolean(detailDev.isSelf),
      copy: c,
    });
    const dStatusParts = [];
    if (dActive) dStatusParts.push(c.connectActiveBadge || "Active");
    if (dPaused) {
      dStatusParts.push(c.nodeStatePaused || "Paused");
    } else {
      dStatusParts.push(dOnline ? c.contactsOnlineTag || pCopy.statusOnline || "Online" : c.contactsOfflineTag || pCopy.statusReconnecting || "Offline");
    }
    if (!detailDev.isSelf && !dPaused && dOnline && dEffLatency.label) {
      dStatusParts.push(dEffLatency.label);
    } else if (!detailDev.isSelf && !dPaused && dOnline && typeof detailDev.rttMs === "number" && Number.isFinite(detailDev.rttMs)) {
      dStatusParts.push(`${detailDev.rttMs} ms`);
    }
    const dIsProbing = Boolean(probingDeviceId && (probingDeviceId === dPeerId || probingDeviceId === dRowId));
    const metaParts = [];
    const dTypeLabel = getDeviceTypeLabel(detailDev, pCopy);
    const osText = detailDev.osLabel ? String(detailDev.osLabel).trim() : "";
    const osHasType = Boolean(
      osText &&
        dTypeLabel &&
        (osText.toLowerCase().includes(dTypeLabel.toLowerCase()) ||
          dTypeLabel.toLowerCase().includes(osText.toLowerCase()))
    );
    if (dTypeLabel && !osHasType) metaParts.push(dTypeLabel);
    if (dHost) metaParts.push(dHost);
    if (osText) metaParts.push(osText);
    const canSwitch = !dActive && !detailIsLocalNode && Boolean(dRowId || dPeerId);
    const switchAction = detailDev.savedMobile ? "connect-switch-saved-device" : "select-peer-device";
    const switchTargetId = detailDev.savedMobile ? dRowId : dPeerId;
    const canManageTrust = isDevManagedPeer(detailDev) && detailDev.contactType !== "contact" && detailDev.permission !== "readonly";
    const canRemovePeer = isDevManagedPeer(detailDev);
    const canRemoveSaved = isDevRemovableSaved(detailDev);
    const dPerm = detailDev.permission === "readonly" ? "readonly" : "full";
    const nameInputVal = deviceNameDraft !== null && deviceNameDraft !== undefined ? deviceNameDraft : dName;
    const noteInputVal = deviceNoteDraft !== null && deviceNoteDraft !== undefined ? deviceNoteDraft : dNote;
    const backIcon = icons.back || "";
    const chev = icons.chevronRight || "";
    const rootLabel = c.tabConnect || "Connect";
    return `
      <div class="mobile-tab-panel connect-tab-panel tg-settings-panel" data-tab-panel="connect" data-connect-subview="device" data-device-id="${esc(dRowId || dPeerId)}">
        <div class="tg-settings-header">
          <button type="button" class="tg-settings-back" data-action="connect-device-detail-back" aria-label="${esc(c.meBackLabel || "Back")}">
            ${backIcon}
            <span class="tg-settings-crumb-parent">${esc(rootLabel)}</span>
            <span class="tg-settings-crumb-sep" aria-hidden="true">/</span>
            <span class="tg-settings-crumb-cur">${esc(dName)}</span>
          </button>
        </div>

        <section class="connect-hero-card">
          <div class="connect-hero-body">
            <div class="connect-hero-top">
              <div class="connect-detail-ident">
                ${renderDeviceAvatarMarkup(detailDev, { icons, active: dActive, extraClass: "connect-dev-avatar" })}
                <div class="connect-detail-ident-body">
                  <span class="connect-hero-title-row">
                    <span class="status-dot ${dToneCls}" aria-hidden="true"></span>
                    <span class="connect-hero-title">${esc(dName)}</span>
                  </span>
                  ${metaParts.length > 0 ? `<div class="connect-detail-origin">${esc(metaParts.join(" · "))}</div>` : ""}
                </div>
              </div>
              <span class="connect-hero-status"><span>${esc(dStatusParts.join(" · "))}</span></span>
            </div>
            ${
              dPaused
                ? `<div class="connect-node-paused-bar" role="status">
                    <span class="connect-node-paused-text">${esc(c.nodePausedBanner || "Screen control is paused. Remote actions are blocked.")}</span>
                    <button type="button" class="btn btn-sm btn-gold connect-node-copy" data-action="node-set-paused" data-paused="0">${esc(c.nodeResumeBtn || "Resume")}</button>
                  </div>`
                : ""
            }
            ${
              !detailDev.isSelf || canSwitch
                ? `<div class="connect-detail-primary-action" style="display:flex;gap:8px;flex-wrap:wrap;">
                    ${
                      canSwitch
                        ? `<button type="button" class="btn btn-gold connect-hero-btn" data-action="${esc(switchAction)}" data-device-id="${esc(switchTargetId)}">
                            ${icons.zap || ""}<span>${esc(c.connectSwitchCurrentBtn || c.connectSwitchBtn || "Switch to this device")}</span>
                          </button>`
                        : ""
                    }
                    ${
                      !detailDev.isSelf
                        ? `<button type="button" class="btn connect-hero-btn" data-action="connect-probe-device" data-device-id="${esc(dRowId || dPeerId)}"${dIsProbing ? " disabled" : ""}>
                            ${icons.activity || icons.radio || ""}<span>${esc(dIsProbing ? c.latencyProbing || "Probing..." : c.latencyProbeBtn || "Ping")}</span>
                          </button>`
                        : ""
                    }
                  </div>`
                : ""
            }
            ${
              !detailDev.isSelf && dClientProbe?.ok && typeof detailDev.rttMs === "number"
                ? `<div class="connect-detail-origin" style="margin-top:6px;">
                    ${esc(c.latencyClientDirect || "Direct from here")}: ${dClientProbe.rttMs} ms · ${esc(c.latencyHostLink || "Host link")}: ${detailDev.rttMs} ms
                  </div>`
                : ""
            }
          </div>
        </section>

        <section class="mobile-tab-section">
          <div class="mobile-tab-sec-head">
            <span class="connect-sec-kicker">${esc(c.connectDeviceInfoTag || "Device info")}</span>
          </div>
          <form id="connect-device-meta-form" class="connect-device-meta-form" autocomplete="off" data-device-id="${esc(dRowId || dPeerId)}">
            <label class="connect-meta-field">
              <span class="connect-meta-label">${esc(c.connectDeviceNameLabel || "Device name")}</span>
              <input
                id="connect-device-name-input"
                class="connect-manual-input"
                type="text"
                maxlength="64"
                value="${esc(nameInputVal)}"
                placeholder="${esc(c.connectDeviceNamePlaceholder || "Enter device name")}"
                spellcheck="false"
                ${deviceMetaSaving ? "disabled" : ""}
              />
            </label>
            <label class="connect-meta-field">
              <span class="connect-meta-label">${esc(c.connectDeviceNoteLabel || "Note")}</span>
              <input
                id="connect-device-note-input"
                class="connect-manual-input"
                type="text"
                maxlength="240"
                value="${esc(noteInputVal)}"
                placeholder="${esc(c.connectDeviceNotePlaceholder || "Add a note")}"
                spellcheck="false"
                ${deviceMetaSaving ? "disabled" : ""}
              />
            </label>
            <div class="connect-meta-actions">
              <button type="submit" class="btn btn-gold connect-meta-save-btn" ${deviceMetaSaving ? "disabled" : ""}>
                ${esc(c.connectSaveBtn || "Save")}
              </button>
            </div>
          </form>
        </section>

        <section class="mobile-tab-section">
          <div class="mobile-tab-sec-head">
            <span class="connect-sec-kicker">${esc(c.connectKeysSectionTag || "Connection & Key")}</span>
          </div>
          <div class="tg-settings-list">
            <button type="button" class="tg-settings-row" data-action="connect-copy-device-url" data-device-id="${esc(dRowId || dPeerId)}"${dPeerId && dRowId && dPeerId !== dRowId ? ` data-expected-device-id="${esc(dPeerId)}"` : ""}>
              <span class="tg-settings-row-icon">${icons.copy || icons.link || ""}</span>
              <span class="tg-settings-row-label">${esc(c.connectCopyUrlBtn || "Copy URL")}</span>
              <span class="tg-settings-row-chev">${chev}</span>
            </button>
            <button type="button" class="tg-settings-row" data-action="connect-copy-device-key" data-device-id="${esc(dRowId || dPeerId)}"${dPeerId && dRowId && dPeerId !== dRowId ? ` data-expected-device-id="${esc(dPeerId)}"` : ""}>
              <span class="tg-settings-row-icon">${icons.key || icons.lock || ""}</span>
              <span class="tg-settings-row-label">${esc(c.connectCopyKeyBtn || "Copy access key")}</span>
              <span class="tg-settings-row-chev">${chev}</span>
            </button>
            ${
              detailIsLocalNode && nodeDeviceId
                ? `<button type="button" class="tg-settings-row" data-action="node-copy-id" data-url="${esc(nodeDeviceId)}">
                    <span class="tg-settings-row-icon">${icons.copy || icons.smartphone || ""}</span>
                    <span class="tg-settings-row-text">
                      <span class="tg-settings-row-label">${esc(c.nodeIdentityTag || "Node ID")}</span>
                      <span class="tg-settings-row-sub">${esc(nodeDeviceId)}</span>
                    </span>
                    <span class="tg-settings-row-chev">${chev}</span>
                  </button>`
                : ""
            }
            ${
              detailIsLocalNode
                ? `<button type="button" class="tg-settings-row" data-action="node-rotate-secret">
                    <span class="tg-settings-row-icon">${icons.refresh || icons.rotateCw || ""}</span>
                    <span class="tg-settings-row-label">${esc(c.nodeSecretRotateBtn || "Reset")}</span>
                    <span class="tg-settings-row-chev">${chev}</span>
                  </button>`
                : ""
            }
          </div>
        </section>

        ${
          isDevManagedPeer(detailDev) || canManageTrust || canRemovePeer || canRemoveSaved
            ? `<section class="mobile-tab-section">
                <div class="mobile-tab-sec-head">
                  <span class="connect-sec-kicker">${esc(c.connectManageSectionTag || "Manage")}</span>
                </div>
                <div class="tg-settings-list">
                  ${
                    isDevManagedPeer(detailDev)
                      ? `<button type="button" class="tg-settings-row" data-action="peer-toggle-permission" data-device-id="${esc(dPeerId)}" data-permission="${esc(dPerm === "readonly" ? "full" : "readonly")}">
                          <span class="tg-settings-row-icon">${icons.shield || icons.lock || ""}</span>
                          <span class="tg-settings-row-label">${esc(c.connectPermissionLabel || "Device permission")}</span>
                          <span class="tg-settings-row-val">${esc(dPerm === "readonly" ? c.connectPermReadonly || "Read-only" : c.connectPermFull || "Full control")}</span>
                          <span class="tg-settings-row-chev">${chev}</span>
                        </button>`
                      : ""
                  }
                  ${
                    canManageTrust
                      ? `<button type="button" class="tg-settings-row" data-action="peer-toggle-owner-access" data-device-id="${esc(dPeerId)}" data-enabled="${detailDev.ownerAccess ? "1" : "0"}">
                          <span class="tg-settings-row-icon">${icons.shield || icons.lock || ""}</span>
                          <span class="tg-settings-row-label">${esc(detailDev.ownerAccess ? c.connectOwnerRevoke || "Revoke key access" : c.connectOwnerAllow || "Allow key access")}</span>
                          <span class="tg-settings-row-chev">${chev}</span>
                        </button>`
                      : ""
                  }
                  ${
                    canRemovePeer
                      ? `<button type="button" class="tg-settings-row is-danger" data-action="peer-remove" data-device-id="${esc(dPeerId)}">
                          <span class="tg-settings-row-icon">${icons.trash || icons.close || ""}</span>
                          <span class="tg-settings-row-label">${esc(c.connectRemoveDeviceBtn || wbCopy.removeBtn || "Remove device")}</span>
                        </button>`
                      : canRemoveSaved
                        ? `<button type="button" class="tg-settings-row is-danger" data-action="connect-remove-saved-device" data-device-id="${esc(dRowId)}">
                            <span class="tg-settings-row-icon">${icons.trash || icons.close || ""}</span>
                            <span class="tg-settings-row-label">${esc(c.connectRemoveDeviceBtn || wbCopy.removeBtn || "Remove device")}</span>
                          </button>`
                        : ""
                  }
                </div>
              </section>`
            : ""
        }
      </div>
    `;
  }
  const toneCls = netTone === "err" ? "tone-err" : netTone === "gold" ? "tone-gold" : netTone === "ok" ? "tone-ok" : "tone-muted";
  const heroSubtitle = netTelemetryText || "";
  const externalAppGroupHtml =
    isAndroidExternalBrowser && openInAppUrl
      ? `<div class="tg-settings-list">
          <a class="tg-settings-row" href="${esc(openInAppUrl)}" data-action="open-in-app">
            <span class="tg-settings-row-icon">${icons.smartphone || ""}</span>
            <span class="tg-settings-row-label">${esc(wbCopy.openInAppContinue || wbCopy.openInApp || "Continue in App")}</span>
            <span class="tg-settings-row-chev">${icons.chevronRight || ""}</span>
          </a>
          <button type="button" class="tg-settings-row" data-action="toggle-prefer-native-app">
            <span class="tg-settings-row-icon">${icons.target || ""}</span>
            <span class="tg-settings-row-label">${esc(wbCopy.openInAppAutoLabel || "Auto-open App")}</span>
            <span class="tg-settings-row-val">${esc(preferNativeApp ? wbCopy.openInAppAutoOn || "On" : wbCopy.openInAppAutoOff || "Off")}</span>
          </button>
        </div>`
      : "";

  const activeSavedOrigin =
    displayDevices.find((d) => d && activeDevId && d.deviceId === activeDevId)?.origin ||
    displayDevices[0]?.origin ||
    "";
  const rawHeroOrigin =
    activeOrigin && !/^https?:\/\/appassets\.androidplatform\.net\b/i.test(activeOrigin)
      ? activeOrigin
      : activeSavedOrigin && !/^https?:\/\/appassets\.androidplatform\.net\b/i.test(activeSavedOrigin)
        ? activeSavedOrigin
        : "";
  const hostOriginText = rawHeroOrigin ? rawHeroOrigin.replace(/^https?:\/\//i, "").replace(/\/+$/, "") : "";
  const heroTitle = String(c.tabConnect || "Connect");
  const showHeroOrigin = Boolean(
    hostOriginText &&
      hostOriginText.toLowerCase() !== heroTitle.toLowerCase() &&
      hostOriginText.toLowerCase() !== String(heroSubtitle || "").trim().toLowerCase()
  );
  const isAddExpanded = Boolean(addOpen || manualOpen || connectError || (Array.isArray(lanPeers) && lanPeers.length > 0));
  const nodePerm = node?.permission === "readwrite" ? "readwrite" : "readonly";
  const nodeA11y = Boolean(node?.accessibility);
  const nodeA11yConfigured = Boolean(node?.accessibilityConfigured);
  const nodeBatteryOk = Boolean(node?.batteryIgnored);
  const nodeNotifOk = Boolean(node?.notificationsEnabled);
  const nodeStorageOk = Boolean(node?.storageGranted);
  const nodeShizukuInstalled = Boolean(node?.shizukuInstalled);
  const rawNodeErr = String(node?.lastError || "").trim();
  const nodeAuthUrl = String(node?.authUrl || "").trim();
  const hasSafeAuthUrl = nodeEnabled && /^https:\/\/(?:(?:login\.)?tailscale\.com|dash\.cloudflare\.com)\/[^\s"'<>]+$/i.test(nodeAuthUrl);
  const isCfAuthUrl = hasSafeAuthUrl && /^https:\/\/dash\.cloudflare\.com\//i.test(nodeAuthUrl);
  const authPromptText = isCfAuthUrl
    ? c.nodeCfLoginRequired || "Cloudflare authorization required"
    : c.nodeLoginRequired || "Tailscale login required";
  const authBtnText = isCfAuthUrl
    ? c.nodeCfLoginBtn || "Authorize"
    : c.nodeLoginBtn || "Sign in";
  const nodeErr = !rawNodeErr
    ? ""
    : /netlinkrib|route ip\+net.*permission denied|network interface lookup \(netlink\)/i.test(rawNodeErr)
      ? c.nodeNetlinkErrorHint || "Android blocked network interface lookup (netlink). Update the app or switch tunnel mode."
      : /https must be enabled|magicdns|enable https/i.test(rawNodeErr)
        ? c.nodeFunnelHttpsHint || rawNodeErr
        : /funnel.*not available|funnel.*node attribute|funnel acl/i.test(rawNodeErr)
          ? c.nodeFunnelAclHint || rawNodeErr
          : rawNodeErr;
  const nodeNeedsAttention = nodeEnabled && (nodePaused || !nodeA11y || !nodeBatteryOk || !nodeStorageOk);
  const nodeToneCls = nodeErr
    ? "tone-err"
    : nodeEnabled && nodePaused
      ? "tone-warn"
      : hasSafeAuthUrl
        ? "tone-gold"
        : nodeIsOnline
          ? "tone-ok"
          : nodeEnabled
            ? "tone-gold"
            : "tone-muted";
  const nodeStateText = nodeErr
    ? c.nodeStateError || "Error"
    : !nodeEnabled
      ? c.nodeStateOff || "Off"
      : nodePaused
        ? c.nodeStatePaused || "Paused"
        : hasSafeAuthUrl
          ? authPromptText
          : nodeIsOnline
            ? c.nodeStateOnline || "Online"
            : c.nodeStateStarting || "Starting";
  const permSummaryText =
    nodeEnabled && nodePaused
      ? c.nodeStatePaused || "Paused"
      : nodePerm === "readwrite"
        ? c.nodePermReadwrite || c.connectPermFull || "Full control"
        : c.nodePermReadonly || c.connectPermReadonly || "Read-only";

  if (isAndroid && nodeSubView) {
    const backIcon = icons.back || "";
    const chev = icons.chevronRight || "";
    const rootLabel = c.tabConnect || "Connect";
    const subTitle = c.nodePermStatusRow || "Permissions & Status";
    const renderSysRow = (target, label, ok, okText, offText) => `
      <button type="button" class="tg-settings-row" data-action="node-open-sys-setting" data-setting="${esc(target)}">
        <span class="tg-settings-row-text">
          <span class="tg-settings-row-label">${esc(label)}</span>
        </span>
        <span class="connect-node-sys-badge${ok ? " is-ok" : " is-warn"}">
          <span class="status-dot ${ok ? "tone-ok" : "tone-gold"}" aria-hidden="true"></span>
          <span>${esc(ok ? okText : offText)}</span>
        </span>
        <span class="tg-settings-row-chev">${chev}</span>
      </button>
    `;
    const nodeSensitiveGuard = node?.sensitiveGuardEnabled !== false;
    const nodeShowOverlay = node?.showOverlayEnabled !== false;
    const nodePasswordGuard = node?.passwordGuardEnabled !== false;
    const renderToggleRow = (action, label, desc, on) => `
      <div class="tg-settings-row is-control-row connect-node-guard-row">
        <span class="tg-settings-row-text">
          <span class="tg-settings-row-label">${esc(label)}</span>
          <span class="tg-settings-row-sub is-wrap">${esc(desc)}</span>
        </span>
        <button type="button" class="connect-node-switch${on ? " is-on" : ""}" role="switch" aria-checked="${on ? "true" : "false"}" aria-label="${esc(label)}" data-action="${esc(action)}" data-enabled="${on ? "0" : "1"}">
          <span class="connect-node-switch-knob" aria-hidden="true"></span>
        </button>
      </div>
    `;
    const a11yOffText = nodeA11yConfigured
      ? c.nodeStatusUnbound || "Enabled (unbound)"
      : c.nodeStatusNeedSetup || "Enable";
    return `
      <div class="mobile-tab-panel connect-tab-panel tg-settings-panel" data-tab-panel="connect" data-connect-subview="node">
        <div class="tg-settings-header">
          <button type="button" class="tg-settings-back" data-action="node-settings-back" aria-label="${esc(c.meBackLabel || "Back")}">
            ${backIcon}
            <span class="tg-settings-crumb-parent">${esc(rootLabel)}</span>
            <span class="tg-settings-crumb-sep" aria-hidden="true">/</span>
            <span class="tg-settings-crumb-cur">${esc(subTitle)}</span>
          </button>
        </div>

        <section class="mobile-tab-section">
          <div class="mobile-tab-sec-head">
            <span class="connect-sec-kicker">${esc(c.nodeControlStateLabel || "Control status")}</span>
          </div>
          <div class="connect-node-subcard">
            <div class="connect-node-control-row">
              <span class="connect-node-control-state${nodePaused ? " is-warn" : ""}">
                <span class="status-dot ${nodePaused ? "tone-warn" : nodeIsOnline ? "tone-ok" : "tone-muted"}" aria-hidden="true"></span>
                <span>${esc(nodePaused ? c.nodeStatePaused || "Paused" : nodeEnabled ? c.nodeControlActive || "Active" : c.nodeStateOff || "Off")}</span>
              </span>
              ${
                nodePaused
                  ? `<button type="button" class="btn btn-sm btn-gold connect-node-copy" data-action="node-set-paused" data-paused="0">${esc(c.nodeResumeBtn || "Resume")}</button>`
                  : nodeEnabled
                    ? `<button type="button" class="btn btn-sm connect-node-copy" data-action="node-set-paused" data-paused="1">${esc(c.nodePauseBtn || "Pause")}</button>`
                    : ""
              }
            </div>
            ${
              nodePaused
                ? `<div class="connect-node-paused-text">${esc(c.nodePausedBanner || "Screen control is paused. Remote actions are blocked.")}</div>`
                : ""
            }
          </div>
        </section>

        <section class="mobile-tab-section">
          <div class="mobile-tab-sec-head">
            <span class="connect-sec-kicker">${esc(c.nodePermLabel || "Access")}</span>
          </div>
          <div class="connect-node-subcard">
            <div class="connect-node-seg" role="group" style="width:100%;">
              <button type="button" class="connect-node-seg-btn${nodePerm === "readonly" ? " is-active" : ""}" data-action="node-toggle-permission" data-permission="readonly">${esc(c.nodePermReadonly || c.connectPermReadonly || "Read-only")}</button>
              <button type="button" class="connect-node-seg-btn${nodePerm === "readwrite" ? " is-active" : ""}" data-action="node-toggle-permission" data-permission="readwrite">${esc(c.nodePermReadwrite || c.connectPermFull || "Full control")}</button>
            </div>
          </div>
        </section>

        <section class="mobile-tab-section">
          <div class="mobile-tab-sec-head">
            <span class="connect-sec-kicker">${esc(c.nodeGuardSectionLabel || "Safety & Visuals")}</span>
          </div>
          <div class="tg-settings-list">
            ${renderToggleRow(
              "node-toggle-sensitive-guard",
              c.nodeSensitiveGuardLabel || "Sensitive App Guard",
              c.nodeSensitiveGuardDesc || "Block banking, payment, and password manager apps",
              nodeSensitiveGuard,
            )}
            ${renderToggleRow(
              "node-toggle-show-overlay",
              c.nodeShowOverlayLabel || "Visual Control Cursor",
              c.nodeShowOverlayDesc || "Show cursor, tap ripples, and drag trails",
              nodeShowOverlay,
            )}
            ${renderToggleRow(
              "node-toggle-password-guard",
              c.nodePasswordGuardLabel || "Password Field Guard",
              c.nodePasswordGuardDesc || "Block typing in password fields. Turning off allows masked entry.",
              nodePasswordGuard,
            )}
          </div>
        </section>

        <section class="mobile-tab-section">
          <div class="mobile-tab-sec-head">
            <span class="connect-sec-kicker">${esc(c.nodeSysPermsTag || "System Permissions")}</span>
          </div>
          <div class="tg-settings-list">
            ${renderSysRow("accessibility", c.nodeA11yLabel || "Accessibility", nodeA11y, c.nodeStatusOn || "On", a11yOffText)}
            ${renderSysRow("battery", c.nodeBatteryLabel || "Battery Keep-Alive", nodeBatteryOk, c.nodeStatusOn || "On", c.nodeStatusNeedSetup || "Enable")}
            ${renderSysRow("notifications", c.nodeNotifLabel || "Notification Access", nodeNotifOk, c.nodeStatusOn || "On", c.nodeStatusNeedSetup || "Enable")}
            ${renderSysRow("storage", c.nodeStorageLabel || "All Files Access", nodeStorageOk, c.nodeStatusOn || "On", c.nodeStatusNeedSetup || "Enable")}
          </div>
        </section>

        <section class="mobile-tab-section">
          <div class="mobile-tab-sec-head">
            <span class="connect-sec-kicker">${esc(c.nodeAdbTag || "ADB & Virtual Display (Optional)")}</span>
          </div>
          <div class="tg-settings-list">
            ${renderSysRow("shizuku", c.nodeShizukuLabel || "Shizuku", nodeShizukuInstalled, c.nodeInstalled || "Installed", c.nodeNotInstalled || "Not installed")}
            <button type="button" class="tg-settings-row" data-action="node-open-sys-setting" data-setting="wireless_adb">
              <span class="tg-settings-row-text">
                <span class="tg-settings-row-label">${esc(c.nodeWirelessAdbLabel || "Wireless Debugging")}</span>
              </span>
              <span class="connect-node-sys-badge"><span>${esc(c.nodeStatusNeedSetup || "Open")}</span></span>
              <span class="tg-settings-row-chev">${chev}</span>
            </button>
          </div>
        </section>
      </div>
    `;
  }

  const cfAuthorized = Boolean(node?.cfAuthorized);
  const cfTokenSet = Boolean(node?.cfTokenSet);
  const cfHostnameVal =
    nodeCfHostnameDraft !== null && nodeCfHostnameDraft !== undefined
      ? String(nodeCfHostnameDraft)
      : String(node?.cfHostname || "");
  const cfTokenVal = String(nodeCfTokenDraft || "");
  const cfConfigHtml =
    normalizedMode === "cloudflare_auth"
      ? `<div class="connect-node-cf">
          <div class="connect-node-cf-row">
            <input
              type="text"
              class="connect-node-cf-input"
              data-node-cf-hostname="1"
              value="${esc(cfHostnameVal)}"
              placeholder="${esc(c.nodeCfHostnamePlaceholder || "Domain (e.g. phone.example.com)")}"
              aria-label="${esc(c.nodeCfHostnamePlaceholder || "Domain (e.g. phone.example.com)")}"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
            />
            <button type="button" class="btn btn-sm connect-node-copy" data-action="node-cf-save">${esc(c.nodeCfSaveBtn || "Save")}</button>
          </div>
          <div class="connect-node-cf-actions">
            <button type="button" class="connect-node-cf-toggle" data-action="node-cf-toggle-token" aria-expanded="${nodeCfTokenOpen ? "true" : "false"}">${esc(c.nodeCfTokenToggle || "Use Tunnel Token (optional)")}${cfTokenSet ? ` <span class="connect-node-cf-tag">${esc(c.nodeCfTokenSavedTag || "Token saved")}</span>` : ""}</button>
            ${
              cfAuthorized || cfTokenSet
                ? `<button type="button" class="btn btn-sm connect-node-copy" data-action="node-cf-reset">${esc(c.nodeCfResetBtn || "Clear / Re-authorize")}</button>`
                : ""
            }
          </div>
          ${
            nodeCfTokenOpen
              ? `<div class="connect-node-cf-row">
                  <input
                    type="password"
                    class="connect-node-cf-input"
                    data-node-cf-token="1"
                    value="${esc(cfTokenVal)}"
                    placeholder="${esc(c.nodeCfTokenPlaceholder || "Paste Cloudflare Tunnel Token")}"
                    aria-label="${esc(c.nodeCfTokenPlaceholder || "Paste Cloudflare Tunnel Token")}"
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck="false"
                  />
                  <button type="button" class="btn btn-sm connect-node-copy" data-action="node-cf-save">${esc(c.nodeCfSaveBtn || "Save")}</button>
                </div>`
              : ""
          }
        </div>`
      : "";
  const tunnelGroups = [
    {
      label: c.nodeTunnelGroupTemp || "Temporary",
      options: [
        { id: "auto", label: c.nodeTunnelAuto || "Auto" },
        { id: "cloudflare_quick", label: c.nodeTunnelCf || "Cloudflare Quick" },
        { id: "tunnl_gg", label: "Tunnl.gg (SSH)" },
        { id: "localhost_run", label: "localhost.run (SSH)" },
      ],
    },
    {
      label: c.nodeTunnelGroupFixed || "Fixed Domain",
      options: [
        { id: "cloudflare_auth", label: c.nodeTunnelCfAuth || "Cloudflare Domain" },
        { id: "tailscale_funnel", label: c.nodeTunnelFunnel || "Tailscale Funnel" },
        { id: "frp_custom", label: c.nodeTunnelFrp || "Custom FRP" },
      ],
    },
    {
      label: c.nodeTunnelGroupLocal || "Local",
      options: [{ id: "none", label: c.nodeTunnelLocal || "LAN Only" }],
    },
  ];
  const nodeCardHtml = isAndroid
    ? `<section class="connect-hero-card connect-node-hero${nodeEnabled ? " is-enabled" : ""}" data-standalone-node-card="1">
        <div class="connect-hero-body">
          <div class="connect-node-head">
            <div class="connect-hero-ident">
              <span class="connect-hero-title-row">
                <span class="status-dot ${nodeToneCls}" aria-hidden="true"></span>
                <span class="connect-hero-title">${esc(c.nodeCardTitle || "This Phone")}</span>
                <span class="connect-node-state${nodeEnabled && nodePaused && !nodeErr ? " is-warn" : ""}">${esc(nodeStateText)}</span>
              </span>
            </div>
            <button
              type="button"
              class="connect-node-switch${nodeEnabled ? " is-on" : ""}"
              role="switch"
              aria-checked="${nodeEnabled ? "true" : "false"}"
              aria-label="${esc(c.nodeCardTitle || "This Phone")}"
              data-action="node-toggle-enabled"
            ><span class="connect-node-switch-knob"></span></button>
          </div>
          <div class="connect-node-controls">
            ${
              nodeEnabled && nodePaused
                ? `<div class="connect-node-paused-bar" role="status">
                    <span class="connect-node-paused-text">${esc(c.nodePausedBanner || "Screen control is paused. Remote actions are blocked.")}</span>
                    <button type="button" class="btn btn-sm btn-gold connect-node-copy" data-action="node-set-paused" data-paused="0">${esc(c.nodeResumeBtn || "Resume")}</button>
                  </div>`
                : ""
            }
            <div class="connect-node-row">
              <span class="connect-node-row-label">${esc(c.nodeTunnelLabel || "Tunnel")}</span>
              <select class="connect-node-select" data-node-tunnel-select="1" aria-label="${esc(c.nodeTunnelLabel || "Tunnel")}">
                ${tunnelGroups
                  .map(
                    (grp) => `<optgroup label="${esc(grp.label)}">${grp.options
                      .map(
                        (opt) => `<option value="${esc(opt.id)}"${normalizedMode === opt.id ? " selected" : ""}>${esc(opt.label)}</option>`
                      )
                      .join("")}</optgroup>`
                  )
                  .join("")}
              </select>
            </div>
            ${
              hasSafeAuthUrl
                ? `<div class="connect-node-meta">
                    <span class="connect-node-meta-text">${esc(authPromptText)}</span>
                    <a class="btn btn-sm btn-gold connect-node-copy" href="${esc(nodeAuthUrl)}" target="_blank" rel="noopener noreferrer">${esc(authBtnText)}</a>
                  </div>`
                : nodeEnabled && (nodeDisplayUrl || nodeDeviceId)
                  ? `<div class="connect-node-meta">
                      <span class="connect-node-meta-text">${esc(nodeDisplayUrl ? nodeDisplayUrl.replace(/^https?:\/\//i, "") : nodeDeviceId)}</span>
                    </div>
                    ${
                      nodeDisplayUrl
                        ? `<button type="button" class="btn btn-gold connect-hero-btn connect-node-mcp-copy" data-action="node-copy-mcp-url" data-url="${esc(nodeDisplayUrl)}">
                            ${icons.copy || icons.link || ""}<span>${esc(nodeMcpUrlCopied ? c.nodeCopiedTip || "Copied" : c.nodeCopyMcpUrlBtn || "Copy Connection URL")}</span>
                          </button>`
                        : ""
                    }`
                  : ""
            }
            ${cfConfigHtml}
            ${nodeErr ? `<div class="connect-inline-err" role="alert">${esc(nodeErr)}</div>` : ""}
          </div>
          <button type="button" class="connect-node-link-row" data-action="node-open-settings">
            <span class="connect-node-link-label">${esc(c.nodePermStatusRow || "Permissions & Status")}</span>
            <span class="connect-node-link-meta">
              ${nodeNeedsAttention ? `<span class="status-dot tone-gold" aria-hidden="true"></span>` : ""}
              <span>${esc(permSummaryText)}</span>
              <span class="tg-settings-row-chev">${icons.chevronRight || ""}</span>
            </span>
          </button>
        </div>
      </section>`
    : `<section class="connect-hero-card">
        <div class="connect-hero-body">
          <div class="connect-hero-top">
            <div class="connect-hero-ident">
              <span class="connect-hero-title-row">
                <span class="status-dot ${toneCls}" data-net-profile="tone" aria-hidden="true"></span>
                <span class="connect-hero-title">${esc(serverName || c.tabConnect || "Connect")}</span>
              </span>
              ${showHeroOrigin ? `<div class="connect-hero-origin">${esc(hostOriginText)}</div>` : ""}
            </div>
            ${
              heroSubtitle
                ? `<span class="connect-hero-status"><span data-net-summary="connect-hero">${esc(heroSubtitle)}</span></span>`
                : `<span class="connect-hero-status" hidden><span data-net-summary="connect-hero"></span></span>`
            }
          </div>
          <div class="connect-hero-actions">
            ${
              activeDevId
                ? `<button type="button" class="btn btn-gold connect-hero-btn connect-hero-btn-primary" data-action="connect-copy-active-url" data-device-id="${esc(activeDevId)}">
                    ${icons.copy || icons.link || ""}<span>${esc(activeUrlCopied ? c.nodeCopiedTip || c.connectCopied || "Copied" : c.nodeCopyMcpUrlBtn || "Copy Connection URL")}</span>
                  </button>`
                : ""
            }
            <button type="button" class="btn${activeDevId ? "" : " btn-gold"} connect-hero-btn" data-action="open-peers-modal">
              ${icons.plus || "+"}<span>${esc(c.connectAddComputerBtn || c.connectAddHostBtn || "Add Device")}</span>
            </button>
            <button type="button" class="btn connect-hero-btn" data-action="connect-open-network">
              ${icons.activity || icons.radio || ""}<span>${esc(c.connectNetworkBtn || c.meNetworkRow || "Network")}</span>
            </button>
          </div>
        </div>
      </section>`;

  return `
    <div class="mobile-tab-panel connect-tab-panel" data-tab-panel="connect">
      ${nodeCardHtml}

      ${externalAppGroupHtml}

      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head connect-sec-head-bar">
          <span class="connect-sec-kicker">${esc(c.connectDevicesTag || "Devices")} · ${displayDevices.length}</span>
          ${
            isAndroid
              ? `<span class="connect-sec-actions">
                  <button
                    type="button"
                    class="connect-sec-icon-btn"
                    data-action="connect-open-network"
                    title="${esc(c.connectNetworkBtn || c.meNetworkRow || "Network")}"
                    aria-label="${esc(c.connectNetworkBtn || c.meNetworkRow || "Network")}"
                  >${icons.activity || icons.radio || ""}</button>
                  <button
                    type="button"
                    class="connect-sec-icon-btn is-add"
                    data-action="connect-toggle-add"
                    aria-expanded="${isAddExpanded ? "true" : "false"}"
                    title="${esc(c.nodeAddShortBtn || "Add")}"
                    aria-label="${esc(c.nodeAddShortBtn || "Add")}"
                  >${icons.plus || "+"}</button>
                </span>`
              : ""
          }
        </div>
        <div class="tg-settings-list connect-device-list">
          ${(() => {
            const devGroups = groupDevicesByOs(displayDevices);
            const showTypeHeaders = devGroups.length >= 2;
            const renderRow = (dev) => {
              const rowId = resolveRowDeviceId(dev);
              const name = resolveDevLabel(dev);
              const note = resolveDevNote(dev);
              const host = resolveDevHost(dev);
              const active = isDevActive(dev);
              const online = isDevOnline(dev);
              const clientProbe =
                deviceClientProbes instanceof Map
                  ? deviceClientProbes.get(rowId) || deviceClientProbes.get(dev?.deviceId) || null
                  : deviceClientProbes && typeof deviceClientProbes === "object"
                  ? deviceClientProbes[rowId] || deviceClientProbes[dev?.deviceId] || null
                  : null;
              const effLat = resolveEffectiveDeviceLatency(dev, {
                clientProbe,
                activeHostRttMs,
                isHostSelf: Boolean(dev?.isSelf),
                isLocalNode: isDevLocalNode(dev) && !dev?.peerMerged,
                isOnlineOverride: online,
                copy: c,
              });
              const isLocalSelfRow = isAndroid && isDevLocalNode(dev);
              const subText = isLocalSelfRow
                ? note || (online ? effLat.label || c.latencyLocalLan || c.contactsOnlineTag || "Online" : c.contactsOfflineTag || pCopy.statusReconnecting || "Offline")
                : (() => {
                    const statusText = online
                      ? effLat.label || c.contactsOnlineTag || pCopy.statusOnline || "Online"
                      : c.contactsOfflineTag || pCopy.statusReconnecting || "Offline";
                    const typeText = !showTypeHeaders ? getDeviceOsLabel(dev) : "";
                    const subParts = note ? [note, ...(online && effLat.label ? [effLat.label] : [])] : [statusText];
                    if (!note && typeText) subParts.push(typeText);
                    if (!note && host) subParts.push(host);
                    return subParts.join(" · ");
                  })();
              return `
                <button
                  type="button"
                  class="tg-settings-row connect-device-row${active ? " is-active" : ""}"
                  data-action="connect-open-device-detail"
                  data-device-id="${esc(rowId)}"
                >
                  ${renderDeviceAvatarMarkup(dev, { icons, active, extraClass: "connect-dev-avatar", preferOsBrand: true })}
                  <span class="tg-settings-row-text">
                    <span class="tg-settings-row-label">${esc(name)}</span>
                    <span class="tg-settings-row-sub">${esc(subText)}</span>
                  </span>
                  ${
                    active
                      ? `<span class="connect-device-active-badge">${esc(c.connectActiveBadge || "Active")}</span>`
                      : `<span class="connect-device-state-dot ${online ? "is-online" : "is-offline"}" aria-hidden="true"></span>`
                  }
                  <span class="tg-settings-row-chev">${icons.chevronRight || ""}</span>
                </button>
              `;
            };
            if (!showTypeHeaders) return displayDevices.map(renderRow).join("");
            return devGroups
              .map(
                (grp) => `
                  <div class="device-type-group-head is-list-divider" data-device-type-group="${esc(grp.kind)}">
                    <span class="device-type-group-icon" aria-hidden="true">${renderOsBrandIconSvg(grp.kind) || renderDeviceTypeIconSvg({ iconKind: grp.iconKind }, { icons })}</span>
                    <span class="device-type-group-label">${esc(getDeviceOsLabel(grp.kind))}</span>
                    <span class="device-type-group-count">${grp.items.length}</span>
                  </div>
                  ${grp.items.map(renderRow).join("")}
                `
              )
              .join("");
          })()}
        </div>
      </section>

      ${
        isAndroid && isAddExpanded
          ? `<section class="mobile-tab-section connect-add-panel" id="connect-add-panel">
              <div class="connect-add-methods">
                <button type="button" class="btn btn-gold connect-hero-btn" data-action="connect-start-qr">
                  ${icons.qrCode || icons.smartphone || ""}<span>${esc(c.connectScanBtn || "Scan QR")}</span>
                </button>
              </div>
              <div class="mobile-tab-sec-head">
                <span class="connect-sec-kicker">${esc(c.connectNearbyTag || "Nearby Computers")}</span>
                <span class="connect-lan-badge"><span class="status-dot tone-ok" aria-hidden="true"></span><span>${esc(c.connectLanScanning || "Scanning")}</span></span>
              </div>
              <div class="mobile-tab-cards" id="connect-lan-list">
                ${renderMobileConnectLanListMarkup({ lanPeers, copy: c, icons })}
              </div>
              <details class="connect-manual-details" id="connect-manual-details"${manualOpen || connectError ? " open" : ""}>
                <summary class="connect-manual-summary">${esc(c.connectManualSummary || "Manual Pair / Paste Link")}</summary>
                <form id="connect-manual-form" class="connect-manual-form" autocomplete="off">
                  ${connectError ? `<div class="connect-inline-err" role="alert">${esc(connectError)}</div>` : ""}
                  <input
                    id="connect-endpoint-input"
                    class="connect-manual-input"
                    type="text"
                    value="${esc(endpointDraft)}"
                    placeholder="${esc(c.connectEndpointPlaceholder || "Paste pairing code, URL, or LAN address")}"
                    spellcheck="false"
                    data-protocol-paste-ignore="1"
                    ${connectBusy ? "disabled" : ""}
                  />
                  <div class="connect-manual-row">
                    <input
                      id="connect-key-input"
                      class="connect-manual-input"
                      type="password"
                      value="${esc(keyDraft)}"
                      placeholder="${esc(c.connectKeyPlaceholder || "Access key (optional if included)")}"
                      spellcheck="false"
                      data-protocol-paste-ignore="1"
                      ${connectBusy ? "disabled" : ""}
                    />
                    <button type="submit" class="btn btn-gold connect-manual-submit" data-action="connect-submit-manual" ${connectBusy ? "disabled" : ""}>
                      ${esc(connectBusy ? c.connectConnectingBtn || "Connecting..." : c.connectSubmitBtn || "Connect")}
                    </button>
                  </div>
                </form>
              </details>
            </section>`
          : ""
      }
    </div>
  `;
}

export function sortBotsByRecent(bots = []) {
  return [...(Array.isArray(bots) ? bots : [])].sort((a, b) => {
    const ta = Number(a?.lastActiveAt || a?.runtime?.lastInteraction || a?.updatedAt || a?.createdAt || 0);
    const tb = Number(b?.lastActiveAt || b?.runtime?.lastInteraction || b?.updatedAt || b?.createdAt || 0);
    if (tb !== ta) return tb - ta;
    return String(a?.name || a?.botId || "").localeCompare(String(b?.name || b?.botId || "")) ||
      String(a?.botId || "").localeCompare(String(b?.botId || ""));
  });
}

function sanitizeSafeExternalUrl(rawUrl) {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "";
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return parsed.href;
  } catch {
    return "";
  }
}

function resolveEngineDisplayName(eng, engineLabel) {
  const id = String(eng?.engine || "").trim();
  if (!id) return "";
  const localized = typeof engineLabel === "function" ? String(engineLabel(id) || "").trim() : "";
  if (localized && localized !== id) return localized;
  return String(eng?.label || localized || id).trim();
}

function formatEmbeddedHostNames(eng) {
  const hosts = Array.isArray(eng?.embeddedHosts) ? eng.embeddedHosts : [];
  const names = hosts
    .map((h) => (typeof h === "string" ? h.trim() : String(h?.hostLabel || h?.hostId || "").trim()))
    .filter(Boolean);
  if (names.length === 0 && eng?.hostLabel) names.push(String(eng.hostLabel).trim());
  return Array.from(new Set(names));
}

function buildEngineRelationParts(eng, c, engineLabel) {
  const parts = [];
  const hosts = formatEmbeddedHostNames(eng);
  if (hosts.length > 0) {
    parts.push((c.engineEmbeddedInLabel || "Embedded in {hosts}").replace("{hosts}", hosts.join(", ")));
  }
  const sharedApps = Array.isArray(eng?.sharedByApps)
    ? eng.sharedByApps.map((a) => String(a?.label || a?.engine || "").trim()).filter(Boolean)
    : [];
  if (sharedApps.length > 0) {
    parts.push((c.engineSharedKernelLabel || "Shared by {apps}").replace("{apps}", sharedApps.join(", ")));
  }
  const kernels = Array.isArray(eng?.embeddedKernels)
    ? eng.embeddedKernels
        .map((k) => resolveEngineDisplayName({ engine: k }, engineLabel))
        .filter(Boolean)
    : [];
  if (kernels.length > 0) {
    parts.push((c.engineKernelLabel || "Kernel {kernels}").replace("{kernels}", kernels.join(", ")));
  }
  const sharedPeers = Array.isArray(eng?.sharedAcpWith)
    ? eng.sharedAcpWith
        .map((id) => resolveEngineDisplayName({ engine: id }, engineLabel))
        .filter(Boolean)
    : [];
  if (sharedPeers.length > 0) {
    parts.push((c.engineSharedAcpLabel || "Shared ACP {peers}").replace("{peers}", sharedPeers.join(", ")));
  }
  return parts;
}

function partitionContactEngines(engines) {
  const allEngines = (Array.isArray(engines) ? engines : []).filter((e) => e && e.engine);
  const isEngineReady = (e) => Boolean(e.available || e.cliReady || e.running);
  const isEngineStoppedInstalled = (e) =>
    !isEngineReady(e) &&
    Boolean(
      e.canLaunch ||
        (e.installed && (e.desktopInstalled || e.issue === "not_running" || e.activationMode === "needs_desktop_open"))
    );
  const readyEngines = allEngines.filter(isEngineReady);
  const stoppedEngines = allEngines.filter(isEngineStoppedInstalled);
  const uninstalledEngines = allEngines.filter((e) => !isEngineReady(e) && !isEngineStoppedInstalled(e));
  return { allEngines, readyEngines, stoppedEngines, uninstalledEngines };
}

function buildContactsCatalog({
  devices = [],
  engines = [],
  bots = [],
  sharedBotContacts = [],
  templates = [],
  rooms = [],
  activeDeviceId = "",
  serverName = "",
} = {}) {
  const devList = Array.isArray(devices) && devices.length > 0
    ? devices
    : [{ deviceId: activeDeviceId || "local", alias: serverName || "LocalMCP", isSelf: true, online: true }];
  const externalContacts = devList.filter((d) => d?.contactType === "contact");
  const roomList = [];
  const botList = sortBotsByRecent(bots);
  const sharedBotList = Array.isArray(sharedBotContacts) ? sharedBotContacts : [];
  const { allEngines, readyEngines, stoppedEngines, uninstalledEngines } = partitionContactEngines(engines);
  const templateList = Array.isArray(templates) ? templates : [];
  const entries = [];
  for (const bot of botList) {
    const id = String(bot?.botId || "").trim();
    if (!id) continue;
    entries.push({ key: `bot:${id}`, kind: "bot", data: bot });
  }
  for (const sb of sharedBotList) {
    const id = String(sb?.contactId || "").trim();
    if (!id) continue;
    entries.push({ key: `sbot:${id}`, kind: "shared-bot", data: sb });
  }
  for (const contact of externalContacts) {
    const id = String(contact?.deviceId || "").trim();
    if (!id) continue;
    entries.push({ key: `ext:${id}`, kind: "external", data: contact });
  }
  for (const eng of readyEngines) {
    entries.push({ key: `engine:${eng.engine}`, kind: "engine-ready", data: eng });
  }
  for (const eng of stoppedEngines) {
    entries.push({ key: `engine:${eng.engine}`, kind: "engine-stopped", data: eng });
  }
  for (const eng of uninstalledEngines) {
    entries.push({ key: `engine:${eng.engine}`, kind: "engine-uninstalled", data: eng });
  }
  for (const tpl of templateList) {
    const id = String(tpl?.id || tpl?.name || "").trim();
    if (!id) continue;
    entries.push({ key: `tpl:${id}`, kind: "template", data: tpl });
  }
  return {
    externalContacts,
    rooms: roomList,
    bots: botList,
    sharedBotContacts: sharedBotList,
    allEngines,
    readyEngines,
    stoppedEngines,
    uninstalledEngines,
    templates: templateList,
    entries,
  };
}

export function resolveSelectedContactKey(params = {}, preferredKey = "") {
  const catalog = buildContactsCatalog(params);
  if (catalog.entries.length === 0) return "";
  const clean = String(preferredKey || "").trim();
  if (clean && catalog.entries.some((entry) => entry.key === clean)) return clean;
  return catalog.entries[0].key;
}

export function renderDesktopContactDetailMarkup({
  devices = [],
  engines = [],
  bots = [],
  sharedBotContacts = [],
  canManageBots = true,
  templates = [],
  rooms = [],
  activeDeviceId = "",
  serverName = "",
  selectedContactKey = "",
  pcSidebarCollapsed = false,
  showBackButton = false,
  engineLabel = (e) => e,
  renderEngineIcon = null,
  launchingEngines = null,
  stoppingEngines = null,
  canDispatchAgents = true,
  agentIdleStopMinutes = 0,
  copy = {},
  navCopy = {},
  icons = {},
} = {}) {
  const c = copy || {};
  const catalog = buildContactsCatalog({ devices, engines, bots, sharedBotContacts, templates, rooms, activeDeviceId, serverName });
  const launchingSet = launchingEngines instanceof Set ? launchingEngines : new Set();
  const stoppingSet = stoppingEngines instanceof Set ? stoppingEngines : new Set();
  const idleMinutes = Number(agentIdleStopMinutes || 0) || 0;
  const formatIdleLabel = (m) => (m >= 60 && m % 60 === 0 ? `${m / 60}h` : `${m}m`);
  const activeKey = resolveSelectedContactKey(
    { devices, engines, bots, sharedBotContacts, templates, rooms, activeDeviceId, serverName },
    selectedContactKey
  );
  const entry = catalog.entries.find((item) => item.key === activeKey) || null;
  const topProgressHtml = '<div class="lmcp-top-progress" aria-hidden="true"></div>';
  const expandBtn = showBackButton
    ? `<div class="contact-detail-topbar">
         <button
           type="button"
           class="btn btn-icon contact-detail-back-btn"
           data-action="back-list"
           aria-label="${esc(navCopy.backToList || "Back")}"
         >${icons.back || ""}</button>
         <span class="contact-detail-topbar-title">${esc(c.tabContacts || "Contacts")}</span>
       </div>`
    : pcSidebarCollapsed
      ? `<div class="contact-detail-topbar">
           <button
             type="button"
             class="btn btn-icon session-pane-collapse-btn"
             data-action="toggle-pc-sidebar"
             data-tip="${esc(navCopy.expandSidebar || "Expand sidebar")}"
             aria-label="${esc(navCopy.expandSidebar || "Expand sidebar")}"
           >${icons.sidebar || ""}</button>
           <span class="contact-detail-topbar-title">${esc(c.tabContacts || "Contacts")}</span>
         </div>`
      : "";

  if (!entry) {
    return `
      ${topProgressHtml}
      ${expandBtn}
      <div class="contact-detail-stage">
        <div class="contact-detail-card is-empty">
          <div class="contact-detail-empty-icon" aria-hidden="true">${icons.users || ""}</div>
          <div class="contact-detail-name">${esc(c.tabContacts || "Contacts")}</div>
          <div class="contact-detail-sub">${esc(c.noInstalledEnginesHint || "No installed AI engines available")}</div>
          <div class="contact-detail-actions">
            <button type="button" class="btn btn-gold contact-detail-share-btn" data-action="external-contact-share-invite">${icons.share || icons.link || ""}<span>${esc(c.externalContactShareInviteBtn || "Share Invite Link")}</span></button>
            <button type="button" class="btn" data-action="open-add-external-contact-modal">${icons.plus || "+"}<span>${esc(c.addExternalContactBtn || "Add")}</span></button>
          </div>
        </div>
      </div>
    `;
  }

  const renderInfoRows = (rows) => {
    const valid = rows.filter((row) => row && row.value);
    if (valid.length === 0) return "";
    return `
      <div class="contact-detail-divider"></div>
      <div class="contact-detail-rows">
        ${valid
          .map(
            (row) => `
              <div class="contact-detail-row">
                <span class="contact-detail-label">${esc(row.label)}</span>
                <span class="contact-detail-value${row.mono ? " is-mono" : ""}">${row.html || esc(row.value)}</span>
              </div>
            `
          )
          .join("")}
      </div>
    `;
  };

  let avatarHtml = "";
  let titleText = "";
  let subtitleText = "";
  let statusDotClass = "";
  let infoRows = [];
  let actionsHtml = "";

  if (entry.kind === "external") {
    const contact = entry.data;
    const name = formatCleanDeviceName(contact.alias || contact.name || contact.hostname || contact.deviceId || "Agent", "Agent");
    const online = Boolean(contact.online || contact.status === "online");
    const profile = contact.contactProfile || {};
    const ownerLabel = String(profile.ownerLabel || "").trim();
    const defEngine = String(profile.defaultEngine || "").trim();
    const note = String(profile.note || "").trim();
    avatarHtml = `<div class="contact-detail-avatar">${esc(String(name).slice(0, 2).toUpperCase())}</div>`;
    titleText = name;
    subtitleText = c.contactsExternalTag || "External Agents";
    statusDotClass = online ? "status-ready" : "status-waiting";
    infoRows = [
      { label: c.externalContactPreviewStatus || "Status", value: online ? c.contactsOnlineTag || "Online" : c.contactsOfflineTag || "Offline" },
      { label: c.externalContactPreviewOwner || "Owner", value: ownerLabel },
      { label: c.externalContactEngineLabel || "Engine", value: defEngine ? engineLabel(defEngine) : "" },
      { label: c.externalContactPreviewDevice || "Device", value: String(contact.deviceId || ""), mono: true },
      { label: c.externalContactNoteLabel || "Note", value: note },
    ];
    actionsHtml = `
      <button type="button" class="btn btn-gold" data-action="contact-direct-chat" data-device-id="${esc(contact.deviceId || "")}">${icons.messageSquare || ""}<span>${esc(c.startDirectBtn || "Chat")}</span></button>
      <button type="button" class="btn" data-action="edit-external-contact" data-device-id="${esc(contact.deviceId || "")}">${icons.settings || icons.sliders || ""}<span>${esc(c.externalContactEdit || "Edit")}</span></button>
      <button type="button" class="btn btn-ghost contact-detail-danger-btn" data-action="remove-external-contact" data-device-id="${esc(contact.deviceId || "")}">${icons.trash || ""}<span>${esc(c.deleteBtn || "Delete")}</span></button>
    `;
  } else if (entry.kind === "shared-bot") {
    const sb = entry.data;
    const stMeta = resolveSharedContactStatusMeta(sb, c);
    const expText = Number(sb.expiresAt) > 0 ? new Date(Number(sb.expiresAt)).toLocaleString() : "";
    avatarHtml = `<div class="contact-detail-avatar is-oba">${renderBotAvatarMarkup({
      avatar: sb.avatar || "",
      seedName: sb.name || sb.contactId,
      state: stMeta.status === "active" ? "idle" : "blocked",
      size: 54,
      followPointer: true,
      showStateDot: true,
      allowLocalPath: false,
      copy: c,
    })}</div>`;
    titleText = sb.name || sb.remoteBotId || "Shared Bot";
    subtitleText = `${c.sharedBotBadge || "External Bot"} · ${sb.sourceHost || sb.endpointOrigin || ""}`;
    statusDotClass = stMeta.dotClass;
    infoRows = [
      { label: c.externalContactPreviewStatus || "Status", value: stMeta.label },
      { label: c.externalBotSource || "Source", value: sb.sourceHost || sb.endpointOrigin || "", mono: true },
      { label: c.botShareLabel || "Label", value: String(sb.shareLabel || "").trim() },
      { label: c.botShareExpiry || "Expiry", value: expText },
      { label: c.externalBotDescription || "Description", value: String(sb.description || "").trim() },
      { label: c.externalBotNote || "Note", value: String(sb.note || "").trim() },
      { label: "ID", value: String(sb.contactId || ""), mono: true },
    ];
    actionsHtml = `
      <button type="button" class="btn btn-gold" data-action="chat-shared-bot" data-contact-id="${esc(sb.contactId)}">${icons.messageSquare || ""}<span>${esc(c.botChat || "Chat")}</span></button>
      <button type="button" class="btn" data-action="refresh-shared-bot" data-contact-id="${esc(sb.contactId)}">${icons.refresh || ""}<span>${esc(c.sharedBotRefreshBtn || "Refresh")}</span></button>
      <button type="button" class="btn btn-ghost contact-detail-danger-btn" data-action="remove-shared-bot" data-contact-id="${esc(sb.contactId)}">${icons.trash || ""}<span>${esc(c.sharedBotRemoveBtn || "Remove")}</span></button>
    `;
  } else if (entry.kind === "bot") {
    const bot = entry.data;
    const isExternal = bot.runtimeKind === "external";
    const botState = resolveAvatarStateFromRuntime({ bot, runtime: bot.runtime });
    const stateText = resolveBotStateLabel(botState, c);
    avatarHtml = `<div class="contact-detail-avatar is-oba">${renderBotAvatarMarkup({
      avatar: bot.avatar,
      seedName: bot.name || bot.botId,
      state: botState,
      size: 54,
      followPointer: true,
      showStateDot: true,
      source: isExternal ? bot.source || "" : "",
      copy: c,
    })}</div>`;
    titleText = bot.name || bot.botId;
    const externalContact = isExternal ? resolveExternalBotContactFields(bot, c) : null;
    subtitleText = isExternal ? externalContact.sourceText : c.externalBotLocal || "Local Engine";
    statusDotClass = botState === "blocked" ? "status-error" : botState === "working" || botState === "thinking" ? "status-running" : botState === "waiting" ? "status-waiting" : isExternal ? (bot.online ? "status-ready" : "status-waiting") : bot.enabled === false ? "status-waiting" : "status-ready";
    infoRows = isExternal
      ? [
          { label: c.externalBotSource || "Source", value: externalContact.sourceText },
          { label: c.externalBotAddress || "Address", value: externalContact.addressText, mono: true },
          {
            label: c.externalContactPreviewStatus || "Status",
            value: `${c.externalBotExternal || "External Bot"} · ${stateText}`,
          },
          { label: c.externalBotDescription || "Description", value: String(bot.description || "").trim() },
          { label: c.externalBotNote || "Note", value: String(bot.note || "").trim() },
          { label: "ID", value: String(bot.botId || ""), mono: true },
        ]
      : [
          {
            label: c.externalContactPreviewStatus || "Status",
            value: bot.enabled === false
              ? c.botUnavailable || "Bot is not ready"
              : `${c.contactsReadyTag || "Ready"} · ${stateText}`,
          },
          { label: c.externalBotRuntime || "Runtime", value: bot.defaultEngine ? engineLabel(bot.defaultEngine) : "Bot" },
          { label: c.botCwd || "Working Directory", value: String(bot.defaultCwd || "").trim(), mono: true },
          { label: c.externalBotDescription || "Description", value: String(bot.description || "").trim() },
          { label: c.externalBotNote || "Note", value: String(bot.note || "").trim() },
          { label: "ID", value: String(bot.botId || ""), mono: true },
        ];
    if (!isExternal && canManageBots) {
      actionsHtml = `
        <button type="button" class="btn btn-gold" data-action="chat-bot" data-bot-id="${esc(bot.botId)}" ${bot.enabled === false ? "disabled" : ""}>${icons.messageSquare || ""}<span>${esc(c.botChat || "Chat")}</span></button>
        <button type="button" class="btn" data-action="open-bot-share-modal" data-bot-id="${esc(bot.botId)}" ${bot.enabled === false ? "disabled" : ""}>${icons.share || icons.link || ""}<span>${esc(c.botShareBtn || "Share Bot")}</span></button>
        <button type="button" class="btn" data-action="edit-bot" data-bot-id="${esc(bot.botId)}">${icons.settings || icons.sliders || ""}<span>${esc(c.botEdit || "Edit Bot")}</span></button>
      `;
    } else if (isExternal && canManageBots) {
      actionsHtml = `
        <button type="button" class="btn btn-gold" data-action="chat-bot" data-bot-id="${esc(bot.botId)}" ${bot.enabled === false ? "disabled" : ""}>${icons.messageSquare || ""}<span>${esc(c.botChat || "Chat")}</span></button>
        <button type="button" class="btn" data-action="open-external-bot-details" data-bot-id="${esc(bot.botId)}">${icons.settings || icons.sliders || ""}<span>${esc(c.externalBotDetails || "Details")}</span></button>
      `;
    }
  } else if (entry.kind === "engine-ready") {
    const eng = entry.data;
    const name = resolveEngineDisplayName(eng, engineLabel);
    const isStopping = stoppingSet.has(eng.engine);
    const showStop = Boolean(canDispatchAgents && (eng.canStopDesktop || eng.remoteLaunched));
    const statusText = eng.remoteLaunched
      ? idleMinutes > 0
        ? (c.remoteLaunchedIdleMeta || "Remotely started · Auto-stop {m}").replace("{m}", formatIdleLabel(idleMinutes))
        : c.remoteLaunchedMeta || "Remotely started"
      : c.contactsReadyTag || "Ready";
    const relationParts = buildEngineRelationParts(eng, c, engineLabel);
    const safeInstallLink = sanitizeSafeExternalUrl(eng.installLink);
    avatarHtml = `<div class="contact-detail-avatar is-engine-avatar" aria-hidden="true">${renderEngineAvatarIcon(eng.engine, 28, renderEngineIcon)}</div>`;
    titleText = name;
    subtitleText = c.contactsBotsTag || "Agents";
    statusDotClass = "status-ready";
    infoRows = [
      { label: c.externalContactPreviewStatus || "Status", value: statusText },
      { label: "ID", value: String(eng.engine || ""), mono: true },
      ...(eng.acpSupported || eng.acpCapable
        ? [{ label: c.engineProtocolLabel || "Protocol", value: eng.acpRegistryId ? `ACP · ${eng.acpRegistryId}` : c.engineProtocolAcp || "ACP", mono: true }]
        : []),
      ...(eng.vendor ? [{ label: c.engineVendorLabel || "Vendor", value: String(eng.vendor) }] : []),
      ...(relationParts.length > 0 ? [{ label: c.engineSourceLabel || "Relations", value: relationParts.join(" · ") }] : []),
      ...(safeInstallLink
        ? [{ label: c.engineOfficialLinkLabel || "Official Page", value: safeInstallLink, html: `<button type="button" class="contact-detail-link-btn" data-action="open-engine-install" data-url="${esc(safeInstallLink)}">${esc(safeInstallLink)}</button>` }]
        : []),
    ];
    actionsHtml = `
      <button type="button" class="btn btn-gold" data-action="contacts-start-engine" data-engine="${esc(eng.engine)}">${icons.messageSquare || ""}<span>${esc(c.startDirectBtn || "Chat")}</span></button>
      ${
        showStop
          ? `<button type="button" class="btn" data-action="stop-engine" data-engine="${esc(eng.engine)}" ${isStopping ? "disabled" : ""}>${esc(isStopping ? c.stoppingEngineBtn || "Stopping..." : c.stopEngineBtn || "Stop")}</button>`
          : ""
      }
    `;
  } else if (entry.kind === "engine-stopped") {
    const eng = entry.data;
    const name = resolveEngineDisplayName(eng, engineLabel);
    const isLaunching = launchingSet.has(eng.engine);
    const launchAllowed = Boolean(canDispatchAgents && eng.canLaunch !== false);
    const btnText = isLaunching ? c.launchingEngineBtn || "Starting..." : c.launchEngineBtn || "Launch";
    const statusText = isLaunching ? c.launchingEngineBtn || "Starting..." : c.installedNotRunningTag || "Installed · Stopped";
    const relationParts = buildEngineRelationParts(eng, c, engineLabel);
    const safeInstallLink = sanitizeSafeExternalUrl(eng.installLink);
    avatarHtml = `<div class="contact-detail-avatar is-engine-avatar" aria-hidden="true">${renderEngineAvatarIcon(eng.engine, 28, renderEngineIcon)}</div>`;
    titleText = name;
    subtitleText = c.contactsBotsTag || "Agents";
    statusDotClass = isLaunching ? "status-running" : "status-waiting";
    infoRows = [
      { label: c.externalContactPreviewStatus || "Status", value: statusText },
      { label: "ID", value: String(eng.engine || ""), mono: true },
      ...(eng.acpSupported || eng.acpCapable
        ? [{ label: c.engineProtocolLabel || "Protocol", value: eng.acpRegistryId ? `ACP · ${eng.acpRegistryId}` : c.engineProtocolAcp || "ACP", mono: true }]
        : []),
      ...(eng.vendor ? [{ label: c.engineVendorLabel || "Vendor", value: String(eng.vendor) }] : []),
      ...(relationParts.length > 0 ? [{ label: c.engineSourceLabel || "Relations", value: relationParts.join(" · ") }] : []),
      ...(safeInstallLink
        ? [{ label: c.engineOfficialLinkLabel || "Official Page", value: safeInstallLink, html: `<button type="button" class="contact-detail-link-btn" data-action="open-engine-install" data-url="${esc(safeInstallLink)}">${esc(safeInstallLink)}</button>` }]
        : []),
    ];
    actionsHtml = `
      <button
        type="button"
        class="btn${launchAllowed ? " btn-gold" : ""}"
        data-action="${launchAllowed ? "launch-engine" : "contacts-start-engine"}"
        data-engine="${esc(eng.engine)}"
        ${isLaunching ? "disabled" : ""}
      >${isLaunching ? `<span class="spin-glyph">${icons.loader || ""}</span>` : icons.play || ""}<span>${esc(btnText)}</span></button>
    `;
  } else if (entry.kind === "engine-uninstalled") {
    const eng = entry.data;
    const name = resolveEngineDisplayName(eng, engineLabel);
    const statusText = eng.installed
      ? c.installedNotRunningTag || "Installed · Stopped"
      : c.engineNotInstalledTag || "Not installed";
    const relationParts = buildEngineRelationParts(eng, c, engineLabel);
    const safeInstallLink = sanitizeSafeExternalUrl(eng.installLink);
    avatarHtml = `<div class="contact-detail-avatar is-engine-avatar is-uninstalled" aria-hidden="true">${renderEngineAvatarIcon(eng.engine, 28, renderEngineIcon)}</div>`;
    titleText = name;
    subtitleText = c.contactsBotsTag || "Agents";
    statusDotClass = "status-offline";
    infoRows = [
      { label: c.externalContactPreviewStatus || "Status", value: statusText },
      { label: "ID", value: String(eng.engine || ""), mono: true },
      ...(eng.acpCapable || eng.acpRegistryId
        ? [{ label: c.engineProtocolLabel || "Protocol", value: eng.acpRegistryId ? `ACP · ${eng.acpRegistryId}` : c.engineProtocolAcp || "ACP", mono: true }]
        : []),
      ...(eng.vendor ? [{ label: c.engineVendorLabel || "Vendor", value: String(eng.vendor) }] : []),
      ...(relationParts.length > 0 ? [{ label: c.engineSourceLabel || "Relations", value: relationParts.join(" · ") }] : []),
      ...(safeInstallLink
        ? [{ label: c.engineOfficialLinkLabel || "Official Page", value: safeInstallLink, html: `<button type="button" class="contact-detail-link-btn" data-action="open-engine-install" data-url="${esc(safeInstallLink)}">${esc(safeInstallLink)}</button>` }]
        : []),
    ];
    actionsHtml = safeInstallLink
      ? `<button type="button" class="btn" data-action="open-engine-install" data-url="${esc(safeInstallLink)}">${icons.link || ""}<span>${esc(c.engineInstallLinkBtn || "Install Guide")}</span></button>`
      : "";
  } else if (entry.kind === "template") {
    const tpl = entry.data;
    avatarHtml = `<div class="contact-detail-avatar">${esc(String(tpl.name || "T").slice(0, 2).toUpperCase())}</div>`;
    titleText = tpl.name || "Template";
    subtitleText = c.contactsTemplatesTag || "Bot Templates";
    statusDotClass = "status-ready";
    infoRows = [
      { label: c.externalContactEngineLabel || "Engine", value: String(tpl.engine || "auto"), mono: true },
      { label: c.botPermissions || "Permissions", value: tpl.restrictedSandbox ? c.meRestrictedSandboxTag || "Read-only" : c.meFullCapabilityTag || "Full Access" },
    ];
    actionsHtml = `
      <button type="button" class="btn" data-action="room-open-templates-modal">${icons.settings || icons.sliders || ""}<span>${esc(c.templatesBtn || "Templates")}</span></button>
    `;
  }

  return `
    ${topProgressHtml}
    ${expandBtn}
    <div class="contact-detail-stage" data-contact-detail-key="${esc(entry.key)}">
      <div class="contact-detail-card">
        <div class="contact-detail-head">
          ${avatarHtml}
          <div class="contact-detail-identity">
            <div class="contact-detail-name-row">
              <span class="contact-detail-name">${esc(titleText)}</span>
              ${statusDotClass ? `<span class="status-dot ${statusDotClass}" aria-hidden="true"></span>` : ""}
            </div>
            <div class="contact-detail-sub">${esc(subtitleText)}</div>
          </div>
        </div>
        ${renderInfoRows(infoRows)}
        ${
          actionsHtml
            ? `<div class="contact-detail-divider"></div>
               <div class="contact-detail-actions">${actionsHtml}</div>`
            : ""
        }
      </div>
    </div>
  `;
}

export function renderMobileContactsTabMarkup({
  devices = [],
  engines = [],
  bots = [],
  sharedBotContacts = [],
  canManageBots = true,
  templates = [],
  rooms = [],
  activeDeviceId = "",
  serverName = "",
  selectedContactKey = "",
  engineLabel = (e) => e,
  renderEngineIcon = null,
  launchingEngines = null,
  stoppingEngines = null,
  contactsUninstalledOpen = false,
  canDispatchAgents = true,
  agentIdleStopMinutes = 0,
  copy = {},
  icons = {},
} = {}) {
  const c = copy || {};
  const devList = Array.isArray(devices) && devices.length > 0
    ? devices
    : [{ deviceId: activeDeviceId || "local", alias: serverName || "LocalMCP", isSelf: true, online: true }];
  const launchingSet = launchingEngines instanceof Set ? launchingEngines : new Set();
  const stoppingSet = stoppingEngines instanceof Set ? stoppingEngines : new Set();
  const { readyEngines, stoppedEngines, uninstalledEngines } = partitionContactEngines(engines);
  const idleMinutes = Number(agentIdleStopMinutes || 0) || 0;
  const formatIdleLabel = (m) => (m >= 60 && m % 60 === 0 ? `${m / 60}h` : `${m}m`);

  const activeContactKey = String(selectedContactKey || "").trim();
  const isKeySelected = (key) => (activeContactKey && key === activeContactKey ? " is-selected" : "");

  const renderReadyEngineRow = (eng) => {
    const name = resolveEngineDisplayName(eng, engineLabel);
    const key = `engine:${eng.engine}`;
    const isStopping = stoppingSet.has(eng.engine);
    const showStop = Boolean(canDispatchAgents && (eng.canStopDesktop || eng.remoteLaunched));
    const baseMeta = eng.remoteLaunched
      ? idleMinutes > 0
        ? (c.remoteLaunchedIdleMeta || "Remotely started · Auto-stop {m}").replace("{m}", formatIdleLabel(idleMinutes))
        : c.remoteLaunchedMeta || "Remotely started"
      : c.contactsReadyTag || "Ready";
    const metaText = [baseMeta, ...buildEngineRelationParts(eng, c, engineLabel)].join(" · ");
    if (showStop) {
      return `
        <div class="mobile-contact-row is-split${isKeySelected(key)}" data-contact-key="${esc(key)}">
          <button type="button" class="mobile-contact-main-btn" data-action="contacts-start-engine" data-engine="${esc(eng.engine)}">
            <span class="mobile-contact-avatar is-engine-avatar" aria-hidden="true">${renderEngineAvatarIcon(eng.engine, 18, renderEngineIcon)}</span>
            <span class="mobile-contact-body">
              <span class="mobile-contact-title">${esc(name)}</span>
              <span class="mobile-contact-meta" title="${esc(metaText)}">${esc(metaText)}</span>
            </span>
          </button>
          <span class="mobile-contact-actions">
            <button
              type="button"
              class="btn btn-compact mobile-contact-stop-btn"
              data-action="stop-engine"
              data-engine="${esc(eng.engine)}"
              title="${esc(c.stopEngineTitle || "Stop")}"
              aria-label="${esc(c.stopEngineTitle || "Stop")} ${esc(name)}"
              ${isStopping ? "disabled" : ""}
            >${esc(isStopping ? c.stoppingEngineBtn || "Stopping..." : c.stopEngineBtn || "Stop")}</button>
            <button type="button" class="btn btn-compact btn-gold" data-action="contacts-start-engine" data-engine="${esc(eng.engine)}">${esc(c.startDirectBtn || "Chat")}</button>
          </span>
        </div>
      `;
    }
    return `
      <button type="button" class="mobile-contact-row${isKeySelected(key)}" data-contact-key="${esc(key)}" data-action="contacts-start-engine" data-engine="${esc(eng.engine)}">
        <span class="mobile-contact-avatar is-engine-avatar" aria-hidden="true">${renderEngineAvatarIcon(eng.engine, 18, renderEngineIcon)}</span>
        <span class="mobile-contact-body">
          <span class="mobile-contact-title">${esc(name)}</span>
          <span class="mobile-contact-meta" title="${esc(metaText)}">${esc(metaText)}</span>
        </span>
        <span class="btn btn-compact btn-gold">${esc(c.startDirectBtn || "Chat")}</span>
      </button>
    `;
  };

  const renderStoppedEngineRow = (eng) => {
    const name = resolveEngineDisplayName(eng, engineLabel);
    const key = `engine:${eng.engine}`;
    const isLaunching = launchingSet.has(eng.engine);
    const launchAllowed = Boolean(canDispatchAgents && eng.canLaunch !== false);
    const btnText = isLaunching
      ? c.launchingEngineBtn || "Starting..."
      : c.launchEngineBtn || "Launch";
    const baseMeta = isLaunching
      ? c.launchingEngineBtn || "Starting..."
      : c.installedNotRunningTag || "Installed · Stopped";
    const metaText = isLaunching
      ? baseMeta
      : [baseMeta, ...buildEngineRelationParts(eng, c, engineLabel)].join(" · ");
    return `
      <button
        type="button"
        class="mobile-contact-row is-stopped${isLaunching ? " is-launching" : ""}${isKeySelected(key)}"
        data-contact-key="${esc(key)}"
        data-action="${launchAllowed ? "launch-engine" : "contacts-start-engine"}"
        data-engine="${esc(eng.engine)}"
        ${isLaunching ? 'aria-busy="true"' : ""}
      >
        <span class="mobile-contact-avatar is-engine-avatar" aria-hidden="true">${renderEngineAvatarIcon(eng.engine, 18, renderEngineIcon)}</span>
        <span class="mobile-contact-body">
          <span class="mobile-contact-title">${esc(name)}</span>
          <span class="mobile-contact-meta mobile-contact-status-line" title="${esc(metaText)}">
            <span class="status-dot ${isLaunching ? "status-running" : "status-waiting"}" aria-hidden="true"></span>
            <span class="mobile-contact-meta-text">${esc(metaText)}</span>
          </span>
        </span>
        <span class="btn btn-compact${launchAllowed ? " btn-gold" : ""}">${isLaunching ? `<span class="spin-glyph">${icons.loader || ""}</span>` : icons.play || ""}<span>${esc(btnText)}</span></span>
      </button>
    `;
  };

  const renderUninstalledEngineRow = (eng) => {
    const name = resolveEngineDisplayName(eng, engineLabel);
    const key = `engine:${eng.engine}`;
    const statusText = eng.installed
      ? c.installedNotRunningTag || "Installed · Stopped"
      : c.engineNotInstalledTag || "Not installed";
    const metaParts = [
      statusText,
      ...buildEngineRelationParts(eng, c, engineLabel),
      eng.vendor ? String(eng.vendor).trim() : "",
    ].filter(Boolean);
    const metaText = metaParts.join(" · ");
    const showAcpBadge = Boolean(eng.acpCapable || eng.acpRegistryId);
    return `
      <button
        type="button"
        class="mobile-contact-row is-uninstalled${isKeySelected(key)}"
        data-contact-key="${esc(key)}"
        data-engine="${esc(eng.engine)}"
      >
        <span class="mobile-contact-avatar is-engine-avatar" aria-hidden="true">${renderEngineAvatarIcon(eng.engine, 18, renderEngineIcon)}</span>
        <span class="mobile-contact-body">
          <span class="mobile-contact-title">${esc(name)}</span>
          <span class="mobile-contact-meta mobile-contact-status-line" title="${esc(metaText)}">
            <span class="status-dot status-offline" aria-hidden="true"></span>
            <span class="mobile-contact-meta-text">${esc(metaText)}</span>
          </span>
        </span>
        ${showAcpBadge ? `<span class="contact-engine-tag">${esc(c.engineProtocolAcp || "ACP")}</span>` : ""}
      </button>
    `;
  };

  const botList = sortBotsByRecent(bots);
  const sharedBotList = Array.isArray(sharedBotContacts) ? sharedBotContacts : [];
  const sharedBotRowsHtml = sharedBotList
    .map((sb) => {
      const sbKey = `sbot:${String(sb.contactId || "").trim()}`;
      const stMeta = resolveSharedContactStatusMeta(sb, c);
      const avatarHtml = `<span class="mobile-contact-avatar is-oba">${renderBotAvatarMarkup({
        avatar: sb.avatar || "",
        seedName: sb.name || sb.contactId,
        state: stMeta.status === "active" ? "idle" : "blocked",
        size: 34,
        showStateDot: true,
        allowLocalPath: false,
        copy: c,
      })}</span>`;
      const metaText = [sb.sourceHost || sb.endpointOrigin || "", stMeta.label].filter(Boolean).join(" · ");
      return `<div class="mobile-contact-row is-split is-shared-bot${isKeySelected(sbKey)}" data-contact-key="${esc(sbKey)}" data-shared-contact-id="${esc(sb.contactId)}"><button type="button" class="mobile-contact-main-btn" data-action="chat-shared-bot" data-contact-id="${esc(sb.contactId)}">${avatarHtml}<span class="mobile-contact-body"><span class="mobile-contact-title">${esc(sb.name || sb.remoteBotId || "Shared Bot")} <span class="shared-bot-badge">${esc(c.sharedBotBadge || "External Bot")}</span></span><span class="mobile-contact-meta mobile-contact-status-line"><span class="status-dot ${esc(stMeta.dotClass)}" aria-hidden="true"></span><span class="mobile-contact-meta-text">${esc(metaText)}</span></span></span></button><span class="mobile-contact-actions"><button type="button" class="btn btn-compact btn-gold mobile-contact-primary-btn" data-action="chat-shared-bot" data-contact-id="${esc(sb.contactId)}">${esc(c.botChat || "Chat")}</button></span></div>`;
    })
    .join("");
  const activeEngineCount = readyEngines.length + stoppedEngines.length;
  const totalEngineCount = activeEngineCount + uninstalledEngines.length;
  const engineCountLabel =
    totalEngineCount > activeEngineCount ? `${activeEngineCount} / ${totalEngineCount}` : String(activeEngineCount);
  const uninstalledSummaryText = (c.uninstalledEnginesLabel || "Not installed ({n})").replace(
    "{n}",
    String(uninstalledEngines.length)
  );

  const externalContacts = devList.filter((d) => d?.contactType === "contact");

  const botRowsHtml = botList.map((bot) => {
    const botKey = `bot:${String(bot.botId || "").trim()}`;
    const botState = resolveAvatarStateFromRuntime({ bot, runtime: bot.runtime });
    const stateLabel = resolveBotStateLabel(botState, c);
    const avatarHtml = `<span class="mobile-contact-avatar is-oba">${renderBotAvatarMarkup({
      avatar: bot.avatar,
      seedName: bot.name || bot.botId,
      state: botState,
      size: 34,
      showStateDot: true,
      source: bot.runtimeKind === "external" ? bot.source || "" : "",
      copy: c,
    })}</span>`;
    const externalContact = bot.runtimeKind === "external" ? resolveExternalBotContactFields(bot, c) : null;
    return bot.runtimeKind === "external"
      ? `<div class="mobile-contact-row is-split${isKeySelected(botKey)}" data-contact-key="${esc(botKey)}"><button type="button" class="mobile-contact-main-btn" data-action="chat-bot" data-bot-id="${esc(bot.botId)}" ${bot.enabled === false ? "disabled" : ""}>${avatarHtml}<span class="mobile-contact-body"><span class="mobile-contact-title">${esc(bot.name || bot.botId)}</span><span class="mobile-contact-meta">${esc(externalContact.sourceText)}</span>${externalContact.addressText ? `<span class="mobile-contact-meta mobile-contact-address">${esc(externalContact.addressText)}</span>` : ""}</span></button><span class="mobile-contact-actions"><button type="button" class="btn btn-compact btn-gold mobile-contact-primary-btn" data-action="chat-bot" data-bot-id="${esc(bot.botId)}" ${bot.enabled === false ? "disabled" : ""}>${esc(c.botChat || "Chat")}</button></span></div>`
      : `<div class="mobile-contact-row is-split${isKeySelected(botKey)}" data-contact-key="${esc(botKey)}"><button type="button" class="mobile-contact-main-btn" data-action="select-contact" data-bot-id="${esc(bot.botId)}">${avatarHtml}<span class="mobile-contact-body"><span class="mobile-contact-title">${esc(bot.name || bot.botId)}</span><span class="mobile-contact-meta">${esc(bot.enabled === false ? c.botUnavailable || "Bot is not ready" : bot.defaultEngine ? engineLabel(bot.defaultEngine) : "Bot")} · ${esc(stateLabel)}</span></span></button><span class="mobile-contact-actions"><button type="button" class="btn btn-compact btn-icon mobile-contact-edit-btn" data-action="edit-bot" data-bot-id="${esc(bot.botId)}" title="${esc(c.botEdit || "Edit Bot")}" aria-label="${esc(c.botEdit || "Edit Bot")}">${icons.settings || icons.sliders || "..."}</button><button type="button" class="btn btn-compact btn-gold mobile-contact-primary-btn" data-action="chat-bot" data-bot-id="${esc(bot.botId)}" ${bot.enabled === false ? "disabled" : ""}>${esc(c.botChat || "Chat")}</button></span></div>`;
  }).join("");

  return `
    <div class="mobile-tab-panel" data-tab-panel="contacts">
      ${botList.length > 0 || canManageBots ? `<section class="mobile-tab-section" data-contacts-bots-top="1">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.contactsMyBotsTag || c.botsTitle || "My Bots")} · ${botList.length} ]</span>
          ${canManageBots ? `<span class="mobile-sec-head-actions"><button type="button" class="btn btn-compact btn-icon" data-action="open-bot-manager" title="${esc(c.botsTitle || "My Bots")}" aria-label="${esc(c.botsTitle || "My Bots")}">${icons.settings || icons.sliders || "..."}</button><button type="button" class="btn btn-gold btn-compact" data-action="create-bot" title="${esc(c.botCreate || "Create Bot")}" aria-label="${esc(c.botCreate || "Create Bot")}">${icons.plus || "+"}<span>${esc(c.botCreate || "Create Bot")}</span></button></span>` : ""}
        </div>
        <div class="mobile-tab-cards">
          ${botList.length === 0 ? `<div class="mobile-tab-empty">${esc(c.botsTitle || "My Bots")}</div>` : botRowsHtml}
        </div>
      </section>` : ""}
      <section class="mobile-tab-section" data-contacts-shared-bots="1">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.contactsSharedBotsTag || "Shared External Bots")} · ${sharedBotList.length} ]</span>
          <button type="button" class="btn btn-gold btn-compact" data-action="open-add-shared-bot-modal" title="${esc(c.sharedBotAddBtn || "Add")}" aria-label="${esc(c.sharedBotAddBtn || "Add")}">${icons.plus || "+"}<span>${esc(c.sharedBotAddBtn || "Add")}</span></button>
        </div>
        <div class="mobile-tab-cards">
          ${sharedBotList.length === 0 ? `<div class="mobile-tab-empty">${esc(c.sharedBotEmptyList || "No shared external Bots yet")}</div>` : sharedBotRowsHtml}
        </div>
      </section>
      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.contactsExternalTag || "External Agents")} · ${externalContacts.length} ]</span>
          <button type="button" class="btn btn-gold btn-compact" data-action="open-add-external-contact-modal" title="${esc(c.addExternalContactBtn || "Add")}" aria-label="${esc(c.addExternalContactBtn || "Add")}">${icons.plus || "+"}<span>${esc(c.addExternalContactBtn || "Add")}</span></button>
        </div>
        <div class="mobile-tab-cards">
          <button type="button" class="btn btn-gold external-contact-share-cta" data-action="external-contact-share-invite">${icons.share || icons.link || ""}<span>${esc(c.externalContactShareInviteBtn || "Share Invite Link")}</span></button>
          ${
            externalContacts.length === 0
              ? `<div class="mobile-tab-empty">${esc(c.emptyExternalContacts || "No external agents yet")}</div>`
              : externalContacts
                  .map((contact) => {
                    const name = formatCleanDeviceName(contact.alias || contact.name || contact.hostname || contact.deviceId || "Agent", "Agent");
                    const online = Boolean(contact.online || contact.status === "online");
                    const profile = contact.contactProfile || {};
                    const ownerLabel = String(profile.ownerLabel || "").trim();
                    const defEngine = String(profile.defaultEngine || "").trim();
                    const metaParts = [
                      online ? c.contactsOnlineTag || "Online" : c.contactsOfflineTag || "Offline",
                      ownerLabel,
                      defEngine ? engineLabel(defEngine) : "",
                    ].filter(Boolean);
                    const extKey = `ext:${String(contact.deviceId || "").trim()}`;
                    return `
                      <div class="mobile-contact-row is-split${contact.deviceId === activeDeviceId ? " is-active" : ""}${isKeySelected(extKey)}" data-contact-key="${esc(extKey)}">
                        <button
                          type="button"
                          class="mobile-contact-main-btn"
                          data-action="contact-direct-chat"
                          data-device-id="${esc(contact.deviceId || "")}"
                        >
                          <span class="mobile-contact-avatar">${esc(String(name).slice(0, 2).toUpperCase())}</span>
                          <span class="mobile-contact-body">
                            <span class="mobile-contact-title">${esc(name)}</span>
                            <span class="mobile-contact-meta">${esc(metaParts.join(" · "))}</span>
                          </span>
                        </button>
                        <div class="mobile-contact-actions">
                          <button type="button" class="btn btn-ghost btn-icon btn-compact" data-action="edit-external-contact" data-device-id="${esc(contact.deviceId || "")}" title="${esc(c.externalContactEdit || "Edit contact")}" aria-label="${esc(c.externalContactEdit || "Edit contact")}">${icons.settings || icons.sliders || "..."}</button>
                          <button type="button" class="btn btn-gold btn-compact" data-action="contact-direct-chat" data-device-id="${esc(contact.deviceId || "")}">${esc(c.directChatBtn || "Chat")}</button>
                          <button type="button" class="btn btn-ghost btn-icon btn-compact" data-action="remove-external-contact" data-device-id="${esc(contact.deviceId || "")}" title="${esc(c.deleteBtn || "Delete")}" aria-label="${esc(c.deleteBtn || "Delete")}">${icons.trash || "×"}</button>
                        </div>
                      </div>
                    `;
                  })
                  .join("")
          }
        </div>
      </section>

      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.contactsBotsTag || "Agent Engines")} · ${esc(engineCountLabel)} ]</span>
        </div>
        <div class="mobile-tab-cards">
          ${
            activeEngineCount === 0
              ? `<div class="mobile-tab-empty">${esc(c.noInstalledEnginesHint || "No installed AI engines available")}</div>`
              : `${readyEngines.map((eng) => renderReadyEngineRow(eng)).join("")}${stoppedEngines.map((eng) => renderStoppedEngineRow(eng)).join("")}`
          }
          ${
            uninstalledEngines.length > 0
              ? `<details class="contacts-uninstalled-details"${contactsUninstalledOpen ? " open" : ""}>
                  <summary class="contacts-uninstalled-summary">${esc(uninstalledSummaryText)}</summary>
                  <div class="contacts-uninstalled-list">${uninstalledEngines.map((eng) => renderUninstalledEngineRow(eng)).join("")}</div>
                </details>`
              : ""
          }
        </div>
      </section>

      ${canManageBots ? `<section class="mobile-tab-section mobile-tab-footer-create" data-contacts-bottom-create="1">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.botCreate || "Create Bot")} ]</span>
          <button type="button" class="btn btn-gold btn-compact" data-action="create-bot" title="${esc(c.botCreate || "Create Bot")}" aria-label="${esc(c.botCreate || "Create Bot")}">${icons.plus || "+"}<span>${esc(c.botCreate || "Create Bot")}</span></button>
        </div>
      </section>` : ""}
    </div>
  `;
}

export function renderMobileAutomationTabMarkup({
  questions = [],
  questionDrafts = new Map(),
  rooms = [],
  triggersByRoom = new Map(),
  highlightedQuestionId = "",
  copy = {},
  icons = {},
  formatRelativeTime = (x) => x || "",
} = {}) {
  const c = copy || {};
  const qList = Array.isArray(questions) ? questions : [];
  const pendingCount = qList.filter((q) => q.status === "pending").length;
  const triggerItems = [];
  for (const r of Array.isArray(rooms) ? rooms : []) {
    const trgs = triggersByRoom.get(r.id) || [];
    for (const trg of trgs) {
      triggerItems.push({ room: r, trigger: trg });
    }
  }

  return `
    <div class="mobile-tab-panel" data-tab-panel="automation">
      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.askInboxTag || "Pending Questions")} · ${pendingCount} ]</span>
        </div>
        <div class="mobile-tab-cards">
          ${
            qList.length === 0
              ? `<div class="mobile-tab-empty">${esc(c.askInboxEmpty || "No pending questions")}</div>`
              : qList
                  .map((q) =>
                    renderAskUserQuestionCardMarkup(q, {
                      draft: questionDrafts.get(q.id) || null,
                      highlightedId: highlightedQuestionId,
                      copy: c,
                      icons,
                      formatRelativeTime,
                    })
                  )
                  .join("")
          }
        </div>
      </section>
    </div>
  `;
}

export function renderPairedDevicesSectionMarkup({
  devices = [],
  activeDeviceId = "",
  nativeMobileDeviceId = "",
  isAndroid = false,
  copy = {},
  peersCopy = {},
  wbCopy = {},
  icons = {},
} = {}) {
  const list = Array.isArray(devices) ? devices : [];
  const pCopy = peersCopy || {};
  const c = copy || {};
  const w = wbCopy || {};
  const getLinkLbl = (dev) => {
    if (!dev || dev.isSelf || dev.transportMode === "local") {
      if (isAndroid) return pCopy.currentDeviceTag || "Active";
      return pCopy.linkLocal || "Local";
    }
    const isOnline = Boolean(dev.online || dev.status === "online");
    if (!isOnline || dev.transportMode === "offline") return "";
    if (dev.transportMode === "direct" || dev.directLan) return pCopy.linkDirect || "Direct";
    return pCopy.linkRelay || "Relay";
  };

  return `
    <div class="me-group-block" data-me-paired-devices="1">
      <div class="me-net-section-title">${esc(pCopy.pairedDevicesSettingsRow || pCopy.pairedTitle || "Paired Devices")} · ${list.length}</div>
      <div class="me-paired-devices-card">
        <div class="me-paired-devices-list">
          ${(() => {
            const devGroups = groupDevicesByOs(list);
            const showTypeHeaders = devGroups.length >= 2;
            const renderPairedRow = (dev) => {
              const devName = formatCleanDeviceName(
                dev.alias || dev.name || dev.hostname || dev.deviceId || "",
                dev.deviceId || ""
              );
              const isOnline = Boolean(dev.isSelf || dev.online || dev.status === "online");
              const linkLbl = getLinkLbl(dev);
              const rttMs =
                !dev.isSelf && isOnline && typeof dev.rttMs === "number" && Number.isFinite(dev.rttMs)
                  ? dev.rttMs
                  : null;
              const savedId = dev.savedDeviceId || dev.deviceId || "";
              const isActive = Boolean(
                activeDeviceId && (dev.deviceId === activeDeviceId || (savedId && savedId === activeDeviceId))
              );
              const switchAction = dev.savedMobile ? "connect-switch-saved-device" : "select-peer-device";
              const actionId = dev.savedMobile ? savedId : dev.deviceId;
              const canManageTrust =
                !dev.isSelf &&
                dev.contactType !== "contact" &&
                dev.permission !== "readonly" &&
                (!dev.savedMobile || dev.peerMerged);
              const trustText = dev.ownerAccess
                ? c.connectOwnerRevoke || "Revoke key access"
                : c.connectOwnerAllow || "Allow key access";
              const canRemoveSaved = Boolean(
                dev.savedMobile &&
                  !isActive &&
                  savedId !== nativeMobileDeviceId &&
                  dev.deviceId !== nativeMobileDeviceId
              );
              const statusText = !isOnline
                ? pCopy.statusReconnecting || "Waiting"
                : rttMs !== null
                  ? `${rttMs} ms`
                  : !dev.isSelf
                    ? pCopy.statusOnline || "Online"
                    : "";
              const iconKind = resolveDeviceIconKind(dev);
              const typeText = !showTypeHeaders ? getDeviceOsLabel(dev) : "";
              return `
                <div class="me-paired-device-row${isActive ? " is-active" : ""}" data-paired-device-id="${esc(dev.deviceId || savedId)}">
                  <button
                    type="button"
                    class="me-paired-device-main${isActive ? " is-active" : ""}"
                    data-action="${switchAction}"
                    data-device-id="${esc(actionId)}"
                  >
                    <span class="status-dot ${isOnline ? "is-online" : "is-reconnecting"}" aria-hidden="true"></span>
                    <span class="me-paired-device-icon" data-device-icon-kind="${esc(iconKind)}" aria-hidden="true">${renderDeviceTypeIconSvg(dev, { icons })}</span>
                    <span class="me-paired-device-body">
                      <span class="me-paired-device-name" title="${esc(devName)}">${esc(devName)}</span>
                      <span class="me-paired-device-meta">
                        ${typeText ? `<span class="me-paired-device-status">${esc(typeText)}</span>` : ""}
                        ${statusText ? `<span class="me-paired-device-status">${esc(statusText)}</span>` : ""}
                        ${linkLbl ? `<span class="device-link-tag">${esc(linkLbl)}</span>` : ""}
                        ${!dev.isSelf && dev.permission === "readonly" ? `<span class="device-link-tag">${esc(pCopy.readonlyTag || "Read-only")}</span>` : ""}
                      </span>
                    </span>
                  </button>
                  <span class="me-paired-device-actions">
                    ${
                      canManageTrust
                        ? `<button type="button" class="btn btn-icon btn-compact me-paired-device-ctrl${dev.ownerAccess ? " is-active" : ""}" data-action="peer-toggle-owner-access" data-device-id="${esc(dev.deviceId || "")}" data-enabled="${dev.ownerAccess ? "1" : "0"}" title="${esc(trustText)}" aria-label="${esc(trustText)}">${icons.shield || icons.lock || ""}</button>`
                        : ""
                    }
                    ${
                      canRemoveSaved
                        ? `<button type="button" class="btn btn-icon btn-compact me-paired-device-ctrl" data-action="connect-remove-saved-device" data-device-id="${esc(savedId)}" title="${esc(w.removeBtn || "Remove")}" aria-label="${esc(w.removeBtn || "Remove")}">${icons.close || "×"}</button>`
                        : ""
                    }
                  </span>
                </div>
              `;
            };
            if (!showTypeHeaders) return list.map(renderPairedRow).join("");
            return devGroups
              .map(
                (grp) => `
                  <div class="device-type-group-head is-list-divider" data-device-type-group="${esc(grp.kind)}">
                    <span class="device-type-group-icon" aria-hidden="true">${renderOsBrandIconSvg(grp.kind) || renderDeviceTypeIconSvg({ iconKind: grp.iconKind }, { icons })}</span>
                    <span class="device-type-group-label">${esc(getDeviceOsLabel(grp.kind))}</span>
                    <span class="device-type-group-count">${grp.items.length}</span>
                  </div>
                  ${grp.items.map(renderPairedRow).join("")}
                `
              )
              .join("");
          })()}
        </div>
        <div class="me-paired-devices-foot">
          <button type="button" class="btn btn-ghost me-paired-add-btn" data-action="open-peers-modal">
            ${icons.plus || "+"}
            <span>${esc(pCopy.addDeviceBtn || "Add Device")}</span>
          </button>
        </div>
      </div>
    </div>
  `;
}

export function renderMobileMeTabMarkup({
  serverName = "LocalMCP",
  deviceId = "",
  activeDeviceId = "",
  nativeMobileDeviceId = "",
  pairedDevices = [],
  policy = null,
  policyDraft = null,
  isAndroid = false,
  isDesktopEmbed = false,
  isAndroidExternalBrowser = false,
  openInAppUrl = "",
  preferNativeApp = false,
  appUpdateSlotHtml = "",
  appVersionName = "",
  nodeCaps = null,
  themeMode = "auto",
  themeDisplayLabel = "",
  langPref = "auto",
  resolvedLang = "",
  runningSendMode = "steer",
  agentIdleStopMinutes = 0,
  botMemoryEnabled = true,
  mobileNotifMode = "action_only",
  meSubView = "",
  meParentView = "",
  releaseNotesExpanded = false,
  devicesCount = 1,
  pendingQuestionCount = 0,
  updateStatus = null,
  hostUpdateChecking = false,
  hasNativeUpdate = false,
  nativeLatestVersion = "",
  currentVersion = "",
  connectionMode = "",
  netTelemetryText = "",
  netTone = "muted",
  routePref = "auto",
  netDiag = null,
  recentErrors = [],
  communityUrl = "",
  diagnosticChannel = "",
  diagnosticTransport = "",
  diagnosticLatencyMs = null,
  automationHtml = "",
  tempFilesState = null,
  formatBytes = null,
  permsLabel = "",
  quotaLabel = "",
  logoutLabel = "",
  publicShareStats = null,
  remoteDesktopState = null,
  shareCopy = {},
  copy = {},
  wbCopy = {},
  icons = {},
} = {}) {
  const c = copy || {};
  const effPolicy = policyDraft || policy || { policyMd: "", policyAckToken: "", defaultRestrictedSandbox: false };
  const autoLangLabel = c.meRouteAutoShort || wbCopy.langAuto || "Auto";
  const langs = [
    { id: "auto", label: autoLangLabel },
    { id: "zh", label: "简体中文" },
    { id: "zh-Hant", label: "繁體中文" },
    { id: "en", label: "English" },
    { id: "ja", label: "日本語" },
    { id: "es", label: "Español" },
    { id: "ko", label: "한국어" },
    { id: "fr", label: "Français" },
    { id: "de", label: "Deutsch" },
    { id: "pt", label: "Português" },
  ];
  const curLangObj = langs.find((l) => l.id === langPref) || langs[0];
  const chev = icons.chevronRight || "";
  const backIcon = icons.back || "";
  const sub = String(meSubView || "");

  const rootLabel = c.tabMe || "Settings";
  const parentLabel =
    meParentView === "general"
      ? c.meGeneralTag || "General"
      : meParentView === "policy"
        ? c.mePolicyTag || "Collab & Runtime"
        : meParentView === "about"
          ? c.meAboutTag || "About LocalMCP"
          : rootLabel;
  const renderSettingsSubHeader = (title) => `
    <div class="tg-settings-header">
      <button type="button" class="tg-settings-back" data-action="me-subview-back" aria-label="${esc(c.meBackLabel || "Back")}">
        ${backIcon}
        <span class="tg-settings-crumb-parent">${esc(parentLabel)}</span>
        <span class="tg-settings-crumb-sep" aria-hidden="true">/</span>
        <span class="tg-settings-crumb-cur">${esc(title)}</span>
      </button>
    </div>
  `;

  const policyStatusShort = effPolicy.defaultRestrictedSandbox
    ? c.meRestrictedSandboxTag || "Read-only"
    : c.meFullCapabilityTag || "Full Access";
  const themeLabel = themeDisplayLabel || String(themeMode || "auto").toUpperCase();
  const pendingNum = Number(pendingQuestionCount || 0);
  const upd = updateStatus;
  const hasDesktopUpdate =
    Boolean(upd && upd.policy !== "disabled" && (upd.state === "available" || upd.state === "ready_to_restart"));
  const hasRowUpdate = isAndroid ? Boolean(hasNativeUpdate) : hasDesktopUpdate;
  const cleanCurrentVer = String(currentVersion || upd?.updateInfo?.currentVersion || "").replace(/^v/i, "");
  const desktopLatestVer = String(upd?.updateInfo?.latestVersion || "").replace(/^v/i, "");
  const resolvedVer = isAndroid ? appVersionName || currentVersion : currentVersion;
  const rowLatestVer = isAndroid
    ? String(nativeLatestVersion || "").replace(/^v/i, "")
    : desktopLatestVer;
  const updateValueText = hasRowUpdate && rowLatestVer
    ? !isAndroid && cleanCurrentVer && cleanCurrentVer !== rowLatestVer
      ? `v${cleanCurrentVer} → v${rowLatestVer}`
      : `v${rowLatestVer}`
    : !isAndroid && hostUpdateChecking
      ? wbCopy.hostUpdateCheckingBtn || "Checking..."
      : resolvedVer
        ? `v${String(resolvedVer).replace(/^v/i, "")}`
        : c.meUpToDate || "Up to date";
  const updateHref = upd?.updateInfo?.releaseUrl || "https://github.com/ssesweb/local-mcp/releases/latest";

  const pairedDevicesSectionHtml = renderPairedDevicesSectionMarkup({
    devices: pairedDevices,
    activeDeviceId: activeDeviceId || deviceId,
    nativeMobileDeviceId,
    isAndroid,
    copy: c,
    peersCopy: wbCopy?.peers || {},
    wbCopy,
    icons,
  });

  if (sub === "devices") {
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="devices">
        ${renderSettingsSubHeader(wbCopy?.peers?.pairedDevicesSettingsRow || wbCopy?.peers?.pairedTitle || "Paired Devices")}
        ${pairedDevicesSectionHtml}
      </div>
    `;
  }

  if (sub === "policy") {
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="policy">
        ${renderSettingsSubHeader(c.mePolicyTag || "Collab & Runtime")}
        <div class="tg-settings-list">
          <button type="button" class="tg-settings-row" data-action="me-open-subview" data-me-subview="devices" data-me-parent="policy">
            <span class="tg-settings-row-icon">${icons.monitor || icons.laptop || icons.sliders || ""}</span>
            <span class="tg-settings-row-label">${esc(wbCopy?.peers?.pairedDevicesSettingsRow || wbCopy?.peers?.pairedTitle || "Paired Devices")}</span>
            <span class="tg-settings-row-val">${esc(String(Math.max(1, Number(devicesCount || pairedDevices.length || 1))))}</span>
            <span class="tg-settings-row-chev">${chev}</span>
          </button>
          <button type="button" class="tg-settings-row" data-action="me-open-subview" data-me-subview="automation" data-me-parent="policy">
            <span class="tg-settings-row-icon">${icons.zap || icons.sliders || ""}</span>
            <span class="tg-settings-row-label">${esc(c.meAutomationRow || c.tabAutomation || "Automation")}</span>
            ${pendingNum > 0 ? `<span class="tg-settings-row-badge">${pendingNum > 99 ? "99+" : pendingNum}</span>` : ""}
            <span class="tg-settings-row-chev">${chev}</span>
          </button>
          <button type="button" class="tg-settings-row" data-action="open-quota">
            <span class="tg-settings-row-icon">${icons.gauge || ""}</span>
            <span class="tg-settings-row-label">${esc(quotaLabel || c.meQuotaRow || "Quota")}</span>
            <span class="tg-settings-row-chev">${chev}</span>
          </button>
        </div>

        <div class="me-group-block">
          <div class="me-net-section-title">${esc(c.mePolicyRulesTitle || "Collab Rules")}</div>
          <div class="me-policy-card">
            <label class="toggle-filter me-sandbox-toggle">
              <input type="checkbox" id="me-restricted-sandbox-chk" ${effPolicy.defaultRestrictedSandbox ? "checked" : ""} />
              <span>${esc(c.meRestrictedSandboxLabel || "Default read-only sandbox")}</span>
            </label>
            <textarea
              id="me-policy-md-input"
              class="me-policy-textarea"
              rows="6"
              spellcheck="false"
            >${esc(effPolicy.policyMd || "")}</textarea>
            <div class="me-policy-token-row">
              <span class="me-policy-token-label">${esc(c.mePolicyTokenLabel || "Verify Code")}</span>
              <code class="me-policy-token-val">${esc(effPolicy.policyAckToken || "")}</code>
              <button type="button" class="btn btn-compact" data-action="me-rotate-policy-token">${esc(c.mePolicyRotateBtn || "Refresh")}</button>
            </div>
            <div class="me-policy-foot">
              <button type="button" class="btn btn-gold me-policy-save-btn" data-action="me-save-policy">${esc(c.mePolicySaveBtn || "Save Rules")}</button>
            </div>
            <label class="toggle-filter me-sandbox-toggle">
              <input
                type="checkbox"
                id="me-public-share-chk"
                data-action="me-toggle-public-share"
                ${publicShareStats?.enabled !== false ? "checked" : ""}
              />
              <span>${esc(shareCopy.publicShareLabel || "Public Read-Only Share")}</span>
            </label>
            <div class="me-policy-token-row">
              <span class="me-policy-token-label">${esc(shareCopy.publicShareActive || "Active Share Links")}</span>
              <code class="me-policy-token-val">${Number(publicShareStats?.activeCount || 0)}</code>
              <button
                type="button"
                class="btn btn-compact"
                data-action="me-revoke-all-shares"
                ${publicShareStats?.revoking || Number(publicShareStats?.activeCount || 0) === 0 ? "disabled" : ""}
              >${esc(shareCopy.publicShareRevokeAll || "Revoke All")}</button>
            </div>
          </div>
        </div>

        ${(() => {
          const rd = remoteDesktopState || {};
          const rdBusy = Boolean(rd.busy);
          const rdState = String(rd.state || "disabled");
          const rdRunning = Boolean(rd.running);
          const rdInstalled = Boolean(rd.installed);
          const rdSupported = rd.supported !== false;
          const rdStatusText =
            rdState === "running"
              ? shareCopy.rdStatusRunning || "Running"
              : rdState === "downloading"
                ? shareCopy.rdStatusDownloading || "Downloading"
                : rdState === "verifying"
                  ? shareCopy.rdStatusVerifying || "Verifying SHA-256"
                  : rdState === "starting"
                    ? shareCopy.rdStatusStarting || "Starting"
                    : rdState === "unsupported"
                      ? shareCopy.rdStatusUnsupported || "Unsupported platform"
                      : rdState === "error"
                        ? shareCopy.rdStatusError || "Error"
                        : shareCopy.rdStatusDisabled || "Disabled";
          const rdUrl = rdRunning && /^https?:\/\//i.test(String(rd.connectUrl || "")) ? String(rd.connectUrl) : "";
          return `
        <div class="me-group-block" data-remote-desktop-card="true">
          <div class="me-net-section-title">${esc(shareCopy.rdTitle || "Remote Desktop (TailRemote)")}</div>
          <div class="me-policy-card">
            <div class="me-policy-token-row">
              <span class="me-policy-token-label">${esc(rdStatusText)}</span>
              <code class="me-policy-token-val">${esc(String(rd.version || "v2.4.0"))}</code>
              ${
                rdRunning || rd.enabled
                  ? `<button type="button" class="btn btn-compact" data-action="me-rd-disable"${rdBusy ? " disabled" : ""}>${esc(shareCopy.rdDisableBtn || "Disable")}</button>`
                  : `<button type="button" class="btn btn-gold btn-compact" data-action="me-rd-enable"${rdBusy || !rdSupported ? " disabled" : ""}>${esc(shareCopy.rdEnableBtn || "Enable")}</button>`
              }
              ${
                rdInstalled
                  ? `<button type="button" class="btn btn-compact" data-action="me-rd-uninstall"${rdBusy ? " disabled" : ""}>${esc(shareCopy.rdUninstallBtn || "Remove")}</button>`
                  : ""
              }
            </div>
            ${rdUrl ? `<div class="me-policy-token-row"><a class="me-release-link" href="${esc(rdUrl)}" target="_blank" rel="noopener noreferrer">${esc(rdUrl)}</a></div>` : ""}
            ${rdRunning && rd.qrSvg ? `<div class="me-rd-qr">${rd.qrSvg}</div>` : ""}
            ${rd.unsupportedReason ? `<p class="me-release-summary">${esc(rd.unsupportedReason)}</p>` : ""}
            ${rd.error && !rd.unsupportedReason ? `<p class="me-release-summary">${esc(rd.error)}</p>` : ""}
            <p class="me-release-summary">${esc(shareCopy.rdNetworkNote || "LAN / Tailscale only (TCP 7443/7444 + WebRTC UDP). Not exposed to public tunnel.")}</p>
            <p class="me-release-summary">${esc(shareCopy.rdAttribution || "TailRemote is an independent AGPL-3.0 external component by Lewis Orton. Not bundled with LocalMCP.")}</p>
          </div>
        </div>`;
        })()}

        <div class="me-group-block">
          <div class="me-net-section-title">${esc(c.mePolicyRuntimeTitle || "Session Runtime")}</div>
          <div class="me-runtime-card">
            <div class="me-control-block">
              <div class="me-control-head">
                <span class="me-control-title">${esc(c.meRunningSendTag || "Send While Replying")}</span>
                <span class="me-control-hint">${esc(c.meRunningSendHint || "Steer live or queue next")}</span>
              </div>
              <div class="me-seg-control is-cols-2 me-send-mode-seg" role="group" aria-label="${esc(c.meRunningSendTag || "Send While Replying")}">
                <button type="button" class="lang-seg-btn${runningSendMode !== "queue" ? " is-active" : ""}" data-action="set-running-send-mode" data-mode="steer">${esc(c.meRunningSendSteer || "Steer Now")}</button>
                <button type="button" class="lang-seg-btn${runningSendMode === "queue" ? " is-active" : ""}" data-action="set-running-send-mode" data-mode="queue">${esc(c.meRunningSendQueue || "Queue")}</button>
              </div>
            </div>

            <div class="me-control-block">
              <div class="me-control-head">
                <span class="me-control-title">${esc(c.meIdleStopTag || "Auto-Exit Idle Engine")}</span>
                <span class="me-control-hint">${esc(c.meIdleStopHint || "Frees RAM when idle")}</span>
              </div>
              <div class="me-seg-control is-cols-4 me-idle-stop-seg" role="group" aria-label="${esc(c.meIdleStopTag || "Auto-Exit Idle Engine")}">
                ${[
                  [0, c.meIdleStopOff || "Off"],
                  [30, c.meIdleStop30m || "30m"],
                  [60, c.meIdleStop60m || "1h"],
                  [120, c.meIdleStop120m || "2h"],
                ]
                  .map(
                    ([mins, lbl]) =>
                      `<button type="button" class="lang-seg-btn${Number(agentIdleStopMinutes || 0) === mins ? " is-active" : ""}" data-action="set-agent-idle-stop" data-minutes="${mins}">${esc(lbl)}</button>`
                  )
                  .join("")}
              </div>
            </div>

            <div class="me-control-block">
              <div class="me-control-head">
                <span class="me-control-title">${esc(c.meBotMemoryTag || "Bot Memory")}</span>
                <span class="me-control-hint">${esc(c.meBotMemoryHint || "Injection & periodic consolidation")}</span>
              </div>
              <div class="me-seg-control is-cols-2 me-bot-memory-seg" role="group" aria-label="${esc(c.meBotMemoryTag || "Bot Memory")}">
                <button type="button" class="lang-seg-btn${botMemoryEnabled !== false ? " is-active" : ""}" data-action="set-bot-memory-enabled" data-enabled="true">${esc(c.meBotMemoryOn || "On")}</button>
                <button type="button" class="lang-seg-btn${botMemoryEnabled === false ? " is-active" : ""}" data-action="set-bot-memory-enabled" data-enabled="false">${esc(c.meBotMemoryOff || "Off")}</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  if (sub === "general") {
    const notifMode = mobileNotifMode === "all" || mobileNotifMode === "off" ? mobileNotifMode : "action_only";
    const notifOptions = [
      {
        id: "all",
        shortLabel: c.meNotifAllShort || "All",
        desc: c.meNotifAllDesc || "Background alerts for approvals, questions, errors, and completions",
      },
      {
        id: "action_only",
        shortLabel: c.meNotifActionShort || "Action Only",
        desc: c.meNotifActionDesc || "Default: background alerts only for approvals, questions, and errors",
      },
      {
        id: "off",
        shortLabel: c.meNotifOffShort || "Off",
        desc: c.meNotifOffDesc || "Mute task notifications (keeps background connection active)",
      },
    ];
    const activeNotifOpt = notifOptions.find((o) => o.id === notifMode) || notifOptions[1];
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="general">
        ${renderSettingsSubHeader(c.meGeneralTag || "General")}
        <div class="tg-settings-list">
          <button type="button" class="tg-settings-row" data-action="toggle-theme">
            <span class="tg-settings-row-icon">${themeMode === "light" ? icons.sun || "" : icons.moon || ""}</span>
            <span class="tg-settings-row-label">${esc(c.meAppearanceTag || "Appearance")}</span>
            <span class="tg-settings-row-val">${esc(themeLabel)}</span>
            <span class="tg-settings-row-chev">${chev}</span>
          </button>

          <button type="button" class="tg-settings-row" data-action="me-open-subview" data-me-subview="language" data-me-parent="general">
            <span class="tg-settings-row-icon">${icons.globe || ""}</span>
            <span class="tg-settings-row-label">${esc(c.meLanguageTag || "Language")}</span>
            <span class="tg-settings-row-val">${esc(curLangObj.label)}</span>
            <span class="tg-settings-row-chev">${chev}</span>
          </button>

          <button type="button" class="tg-settings-row" data-action="me-open-subview" data-me-subview="network" data-me-parent="general">
            <span class="tg-settings-row-icon">${icons.radio || icons.activity || ""}</span>
            <span class="tg-settings-row-label">${esc(c.meNetworkRow || "Network & Route")}</span>
            <span class="tg-settings-row-val" data-net-summary="me-row">${esc(netTelemetryText || "")}</span>
            <span class="tg-settings-row-chev">${chev}</span>
          </button>
        </div>

        <div class="me-group-block">
          <div class="me-net-section-title">${esc(c.meNotifTag || "Notifications")}</div>
          <div class="me-runtime-card">
            <div class="me-control-block">
              <div class="me-seg-control is-cols-3 me-notif-mode-seg" role="group" aria-label="${esc(c.meNotifTag || "Notifications")}">
                ${notifOptions
                  .map(
                    (opt) => `
                      <button
                        type="button"
                        class="lang-seg-btn${notifMode === opt.id ? " is-active" : ""}"
                        data-action="me-set-notif-mode"
                        data-notif-mode="${esc(opt.id)}"
                      >${esc(opt.shortLabel)}</button>
                    `
                  )
                  .join("")}
              </div>
              <span class="me-control-hint">${esc(activeNotifOpt.desc)}</span>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  if (sub === "about") {
    const activeLocale = String(resolvedLang || (langPref && langPref !== "auto" ? langPref : "zh") || "zh").trim();
    const pickAboutI18n = (map, fb) => {
      if (map && typeof map === "object") {
        const val =
          map[activeLocale] ??
          (activeLocale === "zh-Hant" ? map.zh : undefined) ??
          map[activeLocale.split("-")[0]] ??
          map.en ??
          map.zh;
        if (Array.isArray(val) && val.length > 0) return val;
        if (typeof val === "string" && val.trim()) return val.trim();
      }
      return fb;
    };
    const infoObj = upd?.updateInfo || upd || {};
    const webSummary = !isAndroid ? String(pickAboutI18n(infoObj.summaryI18n, infoObj.summary) || "").trim() : "";
    const webRawNotes = !isAndroid
      ? pickAboutI18n(
          infoObj.notesI18n,
          Array.isArray(infoObj.highlights) && infoObj.highlights.length > 0 ? infoObj.highlights : infoObj.notes
        )
      : [];
    const webNotes = Array.isArray(webRawNotes)
      ? webRawNotes.map((x) => String(x || "").trim()).filter(Boolean)
      : [];
    const webTechnicalDetails = !isAndroid ? pickTechnicalDetails(infoObj) : [];
    const webReleaseVer = hasDesktopUpdate && rowLatestVer
      ? `v${rowLatestVer}`
      : resolvedVer
        ? `v${String(resolvedVer).replace(/^v/i, "")}`
        : "";
    const webNotesBodyHtml =
      !isAndroid && (webNotes.length > 0 || webTechnicalDetails.length > 0)
        ? renderReleaseNotesHtml(webNotes, {
            technicalDetails: webTechnicalDetails,
            technicalSummary: getTechnicalDetailsLabel(activeLocale),
            locale: activeLocale,
            classPrefix: "rn",
          })
        : "";
    const webExpanded = Boolean(releaseNotesExpanded);
    const webReleaseBoxHtml =
      !isAndroid && (webSummary || webNotesBodyHtml)
        ? `<div class="me-release-box" data-web-release-notes="1">
            <button
              type="button"
              class="me-release-toggle"
              data-action="toggle-release-notes"
              data-release-notes-toggle="true"
              aria-expanded="${webExpanded ? "true" : "false"}"
            >
              <span class="me-release-toggle-left">
                <span class="me-release-kicker">${esc(c.meWhatsNewTag || "What's New")}</span>
                ${webReleaseVer ? `<span class="me-release-ver">${esc(webReleaseVer)}</span>` : ""}
                ${!webExpanded && webSummary ? `<span class="me-release-preview">${esc(webSummary)}</span>` : ""}
              </span>
              <span class="me-release-toggle-right">
                <span class="me-release-action-label">${esc(webExpanded ? c.releaseNotesCollapse || "Collapse" : c.releaseNotesExpand || "Expand")}</span>
                <span class="me-release-chev${webExpanded ? " is-expanded" : ""}" aria-hidden="true">${icons.chevronDown || icons.chevronRight || ""}</span>
              </span>
            </button>
            <div class="me-release-body" data-release-notes-body="true"${webExpanded ? "" : " hidden"}>
              ${webSummary ? `<p class="me-release-summary">${esc(webSummary)}</p>` : ""}
              ${webNotesBodyHtml ? `<div class="me-release-scroll" data-release-notes-scroll="true">${webNotesBodyHtml}</div>` : ""}
              <a class="me-release-link" href="${esc(updateHref)}" target="_blank" rel="noopener noreferrer">${esc(c.meFullChangelogBtn || "Full Changelog")}</a>
            </div>
          </div>`
        : "";
    const feedbackCommunityHref = resolveCommunityLink(communityUrl);
    const feedbackDiagText = buildSanitizedDiagnostics({
      version: isAndroid ? appVersionName : resolvedVer,
      platform: isAndroid ? "android" : "web",
      channel: diagnosticChannel,
      transport: diagnosticTransport,
      latencyMs: diagnosticLatencyMs,
      lang: activeLocale,
      errors: Array.isArray(recentErrors) ? recentErrors : [],
    });
    const feedbackIssueHref = buildReportIssueUrl(feedbackDiagText);
    const feedbackCardHtml = `
      <div class="tg-settings-list" data-about-feedback-card="1">
        <button type="button" class="tg-settings-row" data-action="me-copy-diagnostics">
          <span class="tg-settings-row-icon">${icons.copy || ""}</span>
          <span class="tg-settings-row-text">
            <span class="tg-settings-row-label">${esc(c.meCopyDiagnosticsTitle || "Copy Diagnostics")}</span>
            <span class="tg-settings-row-sub">${esc(c.meCopyDiagnosticsSub || "Sanitized for AI troubleshooting")}</span>
          </span>
          <span class="tg-settings-row-chev">${chev}</span>
        </button>
        <a class="tg-settings-row" data-action="me-report-issue" href="${esc(feedbackIssueHref)}" target="_blank" rel="noopener noreferrer">
          <span class="tg-settings-row-icon">${icons.externalLink || icons.share || ""}</span>
          <span class="tg-settings-row-label">${esc(c.meReportIssueTitle || "Report Issue")}</span>
          <span class="tg-settings-row-chev">${chev}</span>
        </a>
        ${
          feedbackCommunityHref
            ? `<a class="tg-settings-row" data-action="me-community" href="${esc(feedbackCommunityHref)}" target="_blank" rel="noopener noreferrer">
                <span class="tg-settings-row-icon">${icons.users || icons.messageSquare || ""}</span>
                <span class="tg-settings-row-label">${esc(c.meCommunityTitle || "Community")}</span>
                <span class="tg-settings-row-chev">${chev}</span>
              </a>`
            : ""
        }
      </div>
    `;
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="about">
        ${renderSettingsSubHeader(c.meAboutFeedbackTitle || c.meAboutTag || "About & Feedback")}
        ${feedbackCardHtml}
        <div class="tg-settings-list">
          ${
            isAndroid
              ? `<div id="me-app-update-slot" class="me-app-update-slot">${appUpdateSlotHtml || ""}</div>
                 ${
                   hasDesktopUpdate && desktopLatestVer
                     ? `<button type="button" class="tg-settings-row is-highlight" data-action="start-host-update" data-host-update-settings-row="true">
                          <span class="tg-settings-row-icon">${icons.download || ""}</span>
                          <span class="tg-settings-row-label">${esc(wbCopy.hostUpdateNowBtn || "Update Now")}</span>
                          <span class="tg-settings-row-val is-gold">${esc(cleanCurrentVer ? `v${cleanCurrentVer} → v${desktopLatestVer}` : `v${desktopLatestVer}`)}</span>
                          <span class="tg-settings-row-chev">${chev}</span>
                        </button>`
                     : ""
                 }`
              : `<button type="button" class="tg-settings-row${hasDesktopUpdate ? " is-highlight" : ""}" data-action="${hasDesktopUpdate ? "start-host-update" : "check-host-update"}" data-host-update-settings-row="true"${hostUpdateChecking ? " disabled" : ""}>
                  <span class="tg-settings-row-icon">${icons.download || ""}</span>
                  <span class="tg-settings-row-label">${esc(c.meVersionRow || c.meUpdateTag || "Updates")}</span>
                  <span class="tg-settings-row-val${hasDesktopUpdate ? " is-gold" : ""}">${esc(updateValueText)}</span>
                  <span class="tg-settings-row-chev">${chev}</span>
                </button>
                ${webReleaseBoxHtml}`
          }
        </div>
      </div>
    `;
  }

  if (sub === "language") {
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="language">
        ${renderSettingsSubHeader(c.meLanguageTag || "Language")}
        <div class="tg-settings-list">
          ${langs
            .map(
              (l) => `
                <button
                  type="button"
                  class="tg-settings-row${langPref === l.id ? " is-selected" : ""}"
                  data-action="me-set-lang"
                  data-lang="${esc(l.id)}"
                >
                  <span class="tg-settings-row-label">${esc(l.label)}</span>
                  <span class="tg-settings-row-val">${langPref === l.id ? icons.check || "✓" : ""}</span>
                </button>
              `
            )
            .join("")}
        </div>
      </div>
    `;
  }

  if (sub === "automation") {
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="automation">
        ${renderSettingsSubHeader(c.meAutomationRow || c.tabAutomation || "Automation")}
        ${automationHtml || ""}
      </div>
    `;
  }

  if (sub === "temp-files") {
    const tf = tempFilesState || {};
    const list = Array.isArray(tf.list) ? tf.list : [];
    const draftPath = String(tf.draftPath || "");
    const draftTtl = String(tf.draftTtl || "1h");
    const draftOneTime = Boolean(tf.draftOneTime);
    const creating = Boolean(tf.creating);
    const loading = Boolean(tf.loading);
    const enabled = tf.enabled !== false;
    const qrShareId = String(tf.qrShareId || "");
    const qrSvgById = tf.qrSvgById || {};

    const fmtSize = (n) => {
      if (typeof formatBytes === "function") return formatBytes(n);
      const v = Math.max(0, Number(n) || 0);
      if (v < 1024) return `${v} B`;
      if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
      if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
      return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    };
    const fmtTtl = (item) => {
      const expMs = Number(item?.expiresAtMs || Date.parse(String(item?.expiresAt || "")));
      if (!Number.isFinite(expMs)) return "--";
      const diffSec = Math.max(0, Math.floor((expMs - Date.now()) / 1000));
      if (diffSec <= 0) return c.tempFilesExpiredTag || "Expired";
      const days = Math.floor(diffSec / 86400);
      const hours = Math.floor((diffSec % 86400) / 3600);
      const mins = Math.floor((diffSec % 3600) / 60);
      const raw = days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${mins}m` : mins > 0 ? `${mins}m` : `${diffSec}s`;
      return (c.tempFilesRemainingTpl || "{ttl} left").replace("{ttl}", raw);
    };
    const shortMime = (mime) => {
      const s = String(mime || "application/octet-stream").split(";")[0].trim();
      const idx = s.indexOf("/");
      if (idx < 0) return s.toUpperCase();
      const subType = s.slice(idx + 1).replace(/^vnd\./i, "").replace(/^x-/i, "");
      return (subType.length > 14 ? s.slice(0, idx) : subType).toUpperCase();
    };
    const transportBadge = (t) => {
      if (t === "lan") return { cls: "is-lan", label: c.tempFilesTransportLan || "LAN" };
      if (t === "p2p") return { cls: "is-p2p", label: c.tempFilesTransportP2p || "P2P" };
      if (t === "tunnel") return { cls: "is-tunnel", label: c.tempFilesTransportTunnel || "Tunnel" };
      return { cls: "is-ready", label: c.tempFilesTransportReady || "Ready" };
    };

    const cardsHtml =
      loading && list.length === 0
        ? `<div class="temp-file-empty">${esc(c.tempFilesLoading || "Loading...")}</div>`
        : list.length === 0
          ? `<div class="temp-file-empty">${esc(c.tempFilesEmpty || "No temporary file links")}</div>`
          : `<div class="temp-file-list">
              ${list
                .map((item) => {
                  const sid = String(item.shareId || "");
                  const shareUrl = String(item.url || item.path || "");
                  const badge = transportBadge(item.lastTransport);
                  const dlStr =
                    item.maxDownloads !== null && item.maxDownloads !== undefined
                      ? (c.tempFilesDownloadsCapTpl || "{count}/{max} dl")
                          .replace("{count}", String(item.downloadCount || 0))
                          .replace("{max}", String(item.maxDownloads))
                      : (c.tempFilesDownloadsTpl || "{count} dl").replace("{count}", String(item.downloadCount || 0));
                  const qrOpen = qrShareId && qrShareId === sid;
                  const qrSvg = qrOpen ? String(qrSvgById[sid] || "") : "";
                  return `
                    <article class="temp-file-card" data-temp-file-id="${esc(sid)}">
                      <div class="temp-file-card-top">
                        <span class="temp-file-card-icon">${icons.fileText || icons.fileRead || ""}</span>
                        <div class="temp-file-card-title-wrap">
                          <div class="temp-file-card-name" title="${esc(item.name || "")}">${esc(item.name || "file")}</div>
                          <div class="temp-file-card-meta">
                            <span>${esc(fmtSize(item.size))}</span>
                            <span class="temp-file-meta-sep" aria-hidden="true">·</span>
                            <span>${esc(shortMime(item.mime))}</span>
                            <span class="temp-file-meta-sep" aria-hidden="true">·</span>
                            <span>${esc(fmtTtl(item))}</span>
                            <span class="temp-file-meta-sep" aria-hidden="true">·</span>
                            <span>${esc(item.exhausted ? c.tempFilesExhaustedTag || "Limit reached" : dlStr)}</span>
                          </div>
                        </div>
                        <span class="temp-file-transport-badge ${badge.cls}">${esc(badge.label)}</span>
                      </div>
                      <div class="temp-file-card-actions">
                        <button type="button" class="btn temp-file-act-btn" data-action="temp-file-copy" data-share-id="${esc(sid)}" data-url="${esc(shareUrl)}">
                          ${icons.copy || icons.link || ""}
                          <span>${esc(c.tempFilesCopyBtn || "Copy Link")}</span>
                        </button>
                        <button type="button" class="btn temp-file-act-btn${qrOpen ? " is-active" : ""}" data-action="temp-file-qr" data-share-id="${esc(sid)}">
                          ${icons.qrCode || ""}
                          <span>${esc(c.tempFilesQrBtn || "QR Code")}</span>
                        </button>
                        <button type="button" class="btn temp-file-act-btn" data-action="temp-file-extend" data-share-id="${esc(sid)}">
                          ${icons.refresh || ""}
                          <span>${esc(c.tempFilesExtendBtn || "+1h TTL")}</span>
                        </button>
                        <button type="button" class="btn temp-file-act-btn is-danger" data-action="temp-file-revoke" data-share-id="${esc(sid)}">
                          ${icons.trash || ""}
                          <span>${esc(c.tempFilesRevokeBtn || "Revoke")}</span>
                        </button>
                      </div>
                      ${
                        qrOpen
                          ? `<div class="temp-file-qr-box">
                              <div class="temp-file-qr-frame">${qrSvg || `<span class="temp-file-empty">${esc(c.tempFilesLoading || "Loading...")}</span>`}</div>
                            </div>`
                          : ""
                      }
                    </article>
                  `;
                })
                .join("")}
            </div>`;

    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="temp-files">
        ${renderSettingsSubHeader(c.meTempFilesRow || "Temporary Files")}
        <div class="me-group-block">
          <div class="temp-file-create-card">
            <div class="temp-file-hint">${esc(c.tempFilesHint || "Single-file link: LAN direct → WebRTC P2P chunks → Tunnel Range fallback. Revoking removes the link only.")}</div>
            ${
              !enabled
                ? `<div class="temp-file-disabled-banner">${esc(c.tempFilesDisabledMsg || "Public sharing is disabled in settings")}</div>`
                : `<div class="temp-file-create-row">
                    <input
                      type="text"
                      id="temp-file-path-input"
                      class="temp-file-path-input"
                      value="${esc(draftPath)}"
                      placeholder="${esc(c.tempFilesPathPlaceholder || "File path inside authorized roots...")}"
                      spellcheck="false"
                      autocomplete="off"
                    />
                  </div>
                  <div class="temp-file-create-controls">
                    <div class="me-seg-control is-cols-4 temp-file-ttl-seg" role="group">
                      ${["15m", "1h", "6h", "24h"]
                        .map(
                          (k) =>
                            `<button type="button" class="lang-seg-btn${draftTtl === k ? " is-active" : ""}" data-action="temp-file-set-ttl" data-ttl-key="${k}">${k}</button>`
                        )
                        .join("")}
                    </div>
                    <div class="temp-file-create-foot">
                      <label class="toggle-filter temp-file-onetime-toggle">
                        <input type="checkbox" id="temp-file-onetime-chk" ${draftOneTime ? "checked" : ""} />
                        <span>${esc(c.tempFilesOneTimeLabel || "One-time")}</span>
                      </label>
                      <button type="button" class="btn btn-gold temp-file-create-btn" data-action="temp-file-create" ${creating || loading ? "disabled" : ""}>
                        ${icons.share || icons.link || ""}
                        <span>${esc(creating ? c.tempFilesCreatingBtn || "Creating..." : c.tempFilesCreateBtn || "Share Link")}</span>
                      </button>
                    </div>
                  </div>`
            }
          </div>
        </div>
        <div class="me-group-block">
          ${cardsHtml}
        </div>
      </div>
    `;
  }

  if (sub === "network") {
    const pref = routePref === "p2p_prefer" || routePref === "relay_only" ? routePref : "auto";
    const diag = netDiag || {};
    const routeOptions = [
      {
        id: "auto",
        shortLabel: c.meRouteAutoShort || "Auto",
        desc: c.meRouteAutoDesc || "Default mode; auto-upgrades to WebRTC P2P",
      },
      {
        id: "p2p_prefer",
        shortLabel: c.meRouteP2pShort || "Direct",
        desc: c.meRouteP2pPreferDesc || "Faster P2P retry backoff with Cloud fallback toast",
      },
      {
        id: "relay_only",
        shortLabel: c.meRouteRelayShort || "Relay",
        desc: c.meRouteRelayOnlyDesc || "Disable WebRTC P2P for deterministic relay mode",
      },
    ];
    const activeRouteOpt = routeOptions.find((o) => o.id === pref) || routeOptions[0];
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="network">
        ${renderSettingsSubHeader(c.meNetworkRow || "Network & Route")}
        <div class="me-group-block">
          <div class="me-net-section-title">${esc(c.meNetworkDiagTag || "Live Route Diagnostics")}</div>
          <div class="me-net-diag-card" data-net-card="me-network">
            <div class="me-net-diag-rows">
              <div class="me-net-diag-row">
                <span>${esc(wbCopy.rttModeLabel || "Link Path")}</span>
                <strong class="me-net-diag-route">
                  <span class="status-dot tone-${esc(diag.tone || "muted")}" data-net-diag="tone"></span>
                  <span data-net-diag="route">${esc(diag.routeLabel || wbCopy.netRouteRelay || "Cloud Relay")}</span>
                </strong>
              </div>
              <div class="me-net-diag-row">
                <span>${esc(wbCopy.rttLastLabel || "Ping RTT")}</span>
                <strong data-net-diag="last">${esc(diag.lastText || wbCopy.rttPending || "--ms")}</strong>
              </div>
              <div class="me-net-diag-row">
                <span>${esc(wbCopy.rttAvgLabel || "Avg RTT")}</span>
                <strong data-net-diag="avg">${esc(diag.avgText || wbCopy.rttPending || "--ms")}</strong>
              </div>
              <div class="me-net-diag-row">
                <span>${esc(wbCopy.rttLastDowngradeLabel || "Last Fallback")}</span>
                <strong data-net-diag="downgrade">${esc(diag.downgradeText || wbCopy.rttDowngradeNone || "None")}</strong>
              </div>
            </div>
            <div class="me-net-diag-actions">
              <button type="button" class="btn me-net-probe-btn" data-action="probe-link-rtt" ${diag.probing ? "disabled" : ""}>
                ${icons.activity || ""}
                <span>${esc(diag.probing ? wbCopy.rttProbing || "Probing…" : wbCopy.netProbeNowBtn || wbCopy.rttTestBtn || "Probe Now")}</span>
              </button>
              <button type="button" class="btn" data-action="force-reconnect-p2p" ${pref === "relay_only" ? "disabled" : ""}>
                ${icons.refresh || ""}
                <span>${esc(wbCopy.netReconnectP2pBtn || "Reconnect P2P")}</span>
              </button>
            </div>
          </div>
        </div>
        <div class="me-group-block">
          <div class="me-net-section-title">${esc(c.meNetworkPrefTag || "Route Priority")}</div>
          <div class="me-runtime-card">
            <div class="me-control-block">
              <div class="me-seg-control is-cols-3 me-route-pref-seg" role="group" aria-label="${esc(c.meNetworkPrefTag || "Route Priority")}">
                ${routeOptions
                  .map(
                    (opt) => `
                      <button
                        type="button"
                        class="lang-seg-btn${pref === opt.id ? " is-active" : ""}"
                        data-action="me-set-route-pref"
                        data-route-pref="${esc(opt.id)}"
                      >${esc(opt.shortLabel)}</button>
                    `
                  )
                  .join("")}
              </div>
              <span class="me-control-hint">${esc(activeRouteOpt.desc)}</span>
            </div>
          </div>
        </div>
        ${pairedDevicesSectionHtml}
      </div>
    `;
  }

  const externalAppGroupHtml =
    isAndroidExternalBrowser && openInAppUrl
      ? `<div class="tg-settings-list">
          <a class="tg-settings-row" href="${esc(openInAppUrl)}" data-action="open-in-app">
            <span class="tg-settings-row-icon">${icons.smartphone || ""}</span>
            <span class="tg-settings-row-label">${esc(wbCopy.openInAppContinue || wbCopy.openInApp || "Continue in App")}</span>
            <span class="tg-settings-row-chev">${chev}</span>
          </a>
          <button type="button" class="tg-settings-row" data-action="toggle-prefer-native-app">
            <span class="tg-settings-row-icon">${icons.target || ""}</span>
            <span class="tg-settings-row-label">${esc(wbCopy.openInAppAutoLabel || "Auto-open App")}</span>
            <span class="tg-settings-row-val">${esc(preferNativeApp ? wbCopy.openInAppAutoOn || "On" : wbCopy.openInAppAutoOff || "Off")}</span>
          </button>
        </div>`
      : "";

  return `
    <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me">
      ${externalAppGroupHtml}

      <div class="tg-settings-list">
        <button type="button" class="tg-settings-row" data-action="me-open-subview" data-me-subview="policy">
          <span class="tg-settings-row-icon">${icons.sliders || icons.shield || ""}</span>
          <span class="tg-settings-row-label">${esc(c.mePolicyTag || "Collab & Runtime")}</span>
          ${pendingNum > 0 ? `<span class="tg-settings-row-badge">${pendingNum > 99 ? "99+" : pendingNum}</span>` : `<span class="tg-settings-row-val">${esc(policyStatusShort)}</span>`}
          <span class="tg-settings-row-chev">${chev}</span>
        </button>

        <button type="button" class="tg-settings-row" data-action="me-open-subview" data-me-subview="temp-files">
          <span class="tg-settings-row-icon">${icons.fileText || icons.share || ""}</span>
          <span class="tg-settings-row-label">${esc(c.meTempFilesRow || "Temporary Files")}</span>
          ${Array.isArray(tempFilesState?.list) && tempFilesState.list.length > 0 ? `<span class="tg-settings-row-badge">${tempFilesState.list.length > 99 ? "99+" : tempFilesState.list.length}</span>` : ""}
          <span class="tg-settings-row-chev">${chev}</span>
        </button>

        ${
          !isDesktopEmbed
            ? `<button type="button" class="tg-settings-row" data-action="open-perms">
          <span class="tg-settings-row-icon">${icons.shield || ""}</span>
          <span class="tg-settings-row-label">${esc(c.mePermsRow || permsLabel || "Permissions")}</span>
          <span class="tg-settings-row-chev">${chev}</span>
        </button>`
            : `<button type="button" class="tg-settings-row" data-action="me-open-subview" data-me-subview="devices">
          <span class="tg-settings-row-icon">${icons.monitor || icons.laptop || ""}</span>
          <span class="tg-settings-row-label">${esc(wbCopy?.peers?.pairedDevicesSettingsRow || wbCopy?.peers?.pairedTitle || "Paired Devices")}</span>
          <span class="tg-settings-row-val">${esc(String(Math.max(1, Number(devicesCount || pairedDevices.length || 1))))}</span>
          <span class="tg-settings-row-chev">${chev}</span>
        </button>`
        }
      </div>

      ${
        !isDesktopEmbed
          ? `<div class="tg-settings-list">
              <button type="button" class="tg-settings-row" data-action="me-open-subview" data-me-subview="general">
                <span class="tg-settings-row-icon">${icons.globe || icons.sun || ""}</span>
                <span class="tg-settings-row-label">${esc(c.meGeneralTag || "General")}</span>
                <span class="tg-settings-row-chev">${chev}</span>
              </button>

              <button type="button" class="tg-settings-row${hasRowUpdate ? " is-highlight" : ""}" data-action="me-open-subview" data-me-subview="about">
                <span class="tg-settings-row-icon">${icons.download || icons.terminal || ""}</span>
                <span class="tg-settings-row-label">${esc(c.meAboutTag || "About LocalMCP")}</span>
                ${updateValueText ? `<span class="tg-settings-row-val${hasRowUpdate ? " is-gold" : ""}">${esc(updateValueText)}</span>` : ""}
                <span class="tg-settings-row-chev">${chev}</span>
              </button>
            </div>`
          : ""
      }

      ${
        !isDesktopEmbed && connectionMode !== "local"
          ? `<div class="tg-settings-list">
              <button type="button" class="tg-settings-row is-danger" data-action="logout">
                <span class="tg-settings-row-icon">${icons.logout || ""}</span>
                <span class="tg-settings-row-label">${esc(logoutLabel || "Log out")}</span>
              </button>
            </div>`
          : ""
      }
    </div>
  `;
}

const DEVICE_ICON_SVG_ATTR =
  'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

const DEVICE_ICON_FALLBACK_SVGS = Object.freeze({
  monitor: `<svg width="15" height="15" ${DEVICE_ICON_SVG_ATTR}><rect width="20" height="14" x="2" y="3" rx="2"></rect><line x1="8" x2="16" y1="21" y2="21"></line><line x1="12" x2="12" y1="17" y2="21"></line></svg>`,
  laptop: `<svg width="15" height="15" ${DEVICE_ICON_SVG_ATTR}><path d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16"></path></svg>`,
  smartphone: `<svg width="15" height="15" ${DEVICE_ICON_SVG_ATTR}><rect width="14" height="20" x="5" y="2" rx="2" ry="2"></rect><path d="M12 18h.01"></path></svg>`,
  server: `<svg width="15" height="15" ${DEVICE_ICON_SVG_ATTR}><rect width="20" height="8" x="2" y="2" rx="2" ry="2"></rect><rect width="20" height="8" x="2" y="14" rx="2" ry="2"></rect><line x1="6" x2="6.01" y1="6" y2="6"></line><line x1="6" x2="6.01" y1="18" y2="18"></line></svg>`,
  user: `<svg width="15" height="15" ${DEVICE_ICON_SVG_ATTR}><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>`,
});

const OS_BRAND_SVGS = Object.freeze({
  windows: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 5.5L10.9 4.4V11.6H3V5.5ZM11.8 4.2L21 2.9V11.6H11.8V4.2ZM3 12.5H10.9V19.6L3 18.5V12.5ZM11.8 12.5H21V21.1L11.8 19.8V12.5Z"/></svg>',
  macos: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.36 12.54c.02 2.26 1.98 3.01 2 3.02-.02.05-.31 1.08-1.03 2.13-.62.91-1.27 1.81-2.29 1.83-1 .02-1.32-.59-2.46-.59s-1.5.57-2.45.61c-.98.04-1.73-.98-2.36-1.88-1.28-1.85-2.26-5.23-.95-7.51.65-1.13 1.82-1.85 3.09-1.87.96-.02 1.87.65 2.46.65.59 0 1.69-.8 2.85-.68.49.02 1.85.2 2.72 1.48-.07.04-1.62.95-1.6 2.81zM14.49 6.95c.52-.63.87-1.51.78-2.38-.75.03-1.66.5-2.2 1.13-.48.56-.9 1.45-.79 2.31.84.07 1.69-.43 2.21-1.06z"/></svg>',
  linux: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2c-2.1 0-3.3 1.8-3.3 4.2 0 1.1.1 1.9-.2 2.7-.6 1.5-2.1 3.3-2.5 5.4-.3 1.4.2 2.7 1 3.4-.5.4-.9.9-.9 1.5 0 1.1 1.6 1.7 3.2 1.7 1 0 1.9-.2 2.7-.7.8.5 1.7.7 2.7.7 1.6 0 3.2-.6 3.2-1.7 0-.6-.4-1.1-.9-1.5.8-.7 1.3-2 1-3.4-.4-2.1-1.9-3.9-2.5-5.4-.3-.8-.2-1.6-.2-2.7C15.3 3.8 14.1 2 12 2zm-1.4 3.4a.75.75 0 110 1.5.75.75 0 010-1.5zm2.8 0a.75.75 0 110 1.5.75.75 0 010-1.5zM12 7.6c.8 0 1.8.4 1.8.9 0 .4-.9 1-1.8 1s-1.8-.6-1.8-1c0-.5 1-.9 1.8-.9zm0 3.3c1.6 0 3.1 2.2 3.1 4.4 0 1.5-.8 2.8-2 3.1h-2.2c-1.2-.3-2-1.6-2-3.1 0-2.2 1.5-4.4 3.1-4.4z"/></svg>',
  android: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M17.523 9.046l1.42-2.46a.45.45 0 10-.78-.45l-1.44 2.494a8.92 8.92 0 00-9.446 0L5.837 6.136a.45.45 0 10-.78.45l1.42 2.46A7.68 7.68 0 003.2 15.2h17.6a7.68 7.68 0 00-3.277-6.154zM8.4 13.2a.9.9 0 110-1.8.9.9 0 010 1.8zm7.2 0a.9.9 0 110-1.8.9.9 0 010 1.8zM4.6 16.4h14.8v2.2a2.4 2.4 0 01-2.4 2.4H7a2.4 2.4 0 01-2.4-2.4v-2.2z"/></svg>',
});

export function renderOsBrandIconSvg(osKey) {
  const key = String(osKey || "").trim().toLowerCase();
  if (key === "win" || key === "win32" || key === "windows") return OS_BRAND_SVGS.windows;
  if (key === "mac" || key === "darwin" || key === "macos" || key === "osx") return OS_BRAND_SVGS.macos;
  if (key === "lnx" || key === "linux" || key === "ubuntu" || key === "debian") return OS_BRAND_SVGS.linux;
  if (key === "and" || key === "android") return OS_BRAND_SVGS.android;
  return "";
}

export function renderDeviceTypeIconSvg(device, { icons = {}, fallback = "monitor" } = {}) {
  const kind = resolveDeviceIconKind(device, { fallback });
  const map = icons && typeof icons === "object" ? icons : {};
  return map[kind] || DEVICE_ICON_FALLBACK_SVGS[kind] || DEVICE_ICON_FALLBACK_SVGS.monitor;
}

export function renderDeviceAvatarMarkup(
  device,
  { icons = {}, active = false, extraClass = "", fallback = "monitor", preferOsBrand = false } = {}
) {
  const kind = resolveDeviceIconKind(device, { fallback });
  const osSvg = preferOsBrand ? renderOsBrandIconSvg(resolveDeviceOsKey(device)) : "";
  const svg = osSvg || renderDeviceTypeIconSvg(device, { icons, fallback });
  const extra = String(extraClass || "").trim();
  return `<span class="mobile-contact-avatar is-device-avatar${active ? " is-active" : ""}${extra ? ` ${esc(extra)}` : ""}" data-device-icon-kind="${esc(kind)}" aria-hidden="true">${svg}</span>`;
}
