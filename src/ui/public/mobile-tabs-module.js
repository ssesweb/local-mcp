import { escHtml as esc } from "/assets/markdown.js";

function renderEngineAvatarIcon(engine, size, renderEngineIcon) {
  const fn = typeof renderEngineIcon === "function" ? renderEngineIcon : globalThis?.__lmcpRenderEngineIcon;
  if (typeof fn === "function") return fn(engine, { size });
  return `<span class="engine-brand-icon is-mono is-fallback" data-engine="fallback" aria-hidden="true"><svg viewBox="0 0 24 24" width="${size}" height="${size}" focusable="false" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" d="M12 3.2 19.6 7.6v8.8L12 20.8 4.4 16.4V7.6L12 3.2Z"/><circle cx="12" cy="12" r="2.3" fill="currentColor"/></svg></span>`;
}

export function formatCleanDeviceName(rawLabel, fallback = "LocalMCP") {
  let text = String(rawLabel || "").trim();
  if (!text) return fallback;
  const wrapped = text.match(/^LocalMCP\s*[(\uFF08]\s*(.+?)\s*[)\uFF09]$/i);
  if (wrapped && wrapped[1].trim()) {
    text = wrapped[1].trim();
  }
  const withoutLocal = text.replace(/\.local$/i, "").trim();
  return withoutLocal || text || fallback;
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
          ${q.roomId ? `<span class="room-fui-badge">${esc(q.roomId)}</span>` : ""}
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
      <button type="button" class="topbar-more-item" data-action="room-open-create-modal">
        <span class="topbar-more-item-main">${icons.layers || icons.plus || "+"}<span>${esc(c.quickNewRoom || "New Group Room")}</span></span>
      </button>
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
  lanPeers = [],
  addOpen = false,
  manualOpen = false,
  endpointDraft = "",
  keyDraft = "",
  connectBusy = false,
  connectError = "",
  copy = {},
  wbCopy = {},
  icons = {},
} = {}) {
  const c = copy || {};
  const activeDevId = String(activeDeviceId || deviceId || "").trim();
  const displayDevices = buildOwnDeviceList({ isAndroid, savedDevices, peerDevices, activeDeviceId, deviceId, activeOrigin, serverName });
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

  return `
    <div class="mobile-tab-panel connect-tab-panel" data-tab-panel="connect">
      <section class="connect-hero-card">
        <div class="connect-hero-body">
          <div class="connect-hero-top">
            <div class="connect-hero-ident">
              <span class="connect-hero-title-row">
                <span class="status-dot ${toneCls}" data-net-profile="tone" aria-hidden="true"></span>
                <span class="connect-hero-title">${esc(heroTitle)}</span>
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
            <button
              type="button"
              class="btn btn-gold connect-hero-btn"
              data-action="${isAndroid ? "connect-toggle-add" : "open-peers-modal"}"
              aria-expanded="${isAndroid ? (isAddExpanded ? "true" : "false") : "false"}"
            >
              ${icons.plus || "+"}<span>${esc(c.connectAddComputerBtn || c.connectAddHostBtn || "Add Computer")}</span>
            </button>
            <button type="button" class="btn connect-hero-btn" data-action="connect-open-network">
              ${icons.activity || icons.radio || ""}<span>${esc(c.connectNetworkBtn || c.meNetworkRow || "Network")}</span>
            </button>
          </div>
        </div>
      </section>

      ${externalAppGroupHtml}

      <section class="mobile-tab-section">
        <div class="tg-settings-list">
          <button type="button" class="tg-settings-row" data-action="connect-copy-device-url" data-device-id="${esc(activeDevId)}">
            <span class="tg-settings-row-label">${esc(c.connectCopyUrlBtn || "Copy URL")}</span>
          </button>
          <button type="button" class="tg-settings-row" data-action="connect-copy-device-key" data-device-id="${esc(activeDevId)}">
            <span class="tg-settings-row-label">${esc(c.connectCopyKeyBtn || "Copy access key")}</span>
          </button>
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

export function renderMobileContactsTabMarkup({
  devices = [],
  engines = [],
  bots = [],
  canManageBots = true,
  templates = [],
  rooms = [],
  activeDeviceId = "",
  serverName = "",
  engineLabel = (e) => e,
  renderEngineIcon = null,
  launchingEngines = null,
  stoppingEngines = null,
  canDispatchAgents = true,
  agentIdleStopMinutes = 0,
  copy = {},
  icons = {},
} = {}) {
  const c = copy || {};
  const devList = Array.isArray(devices) && devices.length > 0
    ? devices
    : [{ deviceId: activeDeviceId || "local", alias: serverName || "LocalMCP", isSelf: true, online: true }];
  const allEngines = (Array.isArray(engines) ? engines : []).filter((e) => e && e.engine);
  const launchingSet = launchingEngines instanceof Set ? launchingEngines : new Set();
  const stoppingSet = stoppingEngines instanceof Set ? stoppingEngines : new Set();
  const isEngineReady = (e) => Boolean(e.available || e.cliReady || e.running);
  const isEngineStoppedInstalled = (e) =>
    !isEngineReady(e) &&
    Boolean(
      e.canLaunch ||
        (e.installed && (e.desktopInstalled || e.issue === "not_running" || e.activationMode === "needs_desktop_open"))
    );
  const readyEngines = allEngines.filter(isEngineReady);
  const stoppedEngines = allEngines.filter(isEngineStoppedInstalled);
  const idleMinutes = Number(agentIdleStopMinutes || 0) || 0;
  const formatIdleLabel = (m) => (m >= 60 && m % 60 === 0 ? `${m / 60}h` : `${m}m`);

  const renderReadyEngineRow = (eng) => {
    const name = engineLabel(eng.engine);
    const isStopping = stoppingSet.has(eng.engine);
    const showStop = Boolean(canDispatchAgents && (eng.canStopDesktop || eng.remoteLaunched));
    const metaText = eng.remoteLaunched
      ? idleMinutes > 0
        ? (c.remoteLaunchedIdleMeta || "Remotely started · Auto-stop {m}").replace("{m}", formatIdleLabel(idleMinutes))
        : c.remoteLaunchedMeta || "Remotely started"
      : c.contactsReadyTag || "Ready";
    if (showStop) {
      return `
        <div class="mobile-contact-row is-split">
          <button type="button" class="mobile-contact-main-btn" data-action="contacts-start-engine" data-engine="${esc(eng.engine)}">
            <span class="mobile-contact-avatar is-engine-avatar" aria-hidden="true">${renderEngineAvatarIcon(eng.engine, 18, renderEngineIcon)}</span>
            <span class="mobile-contact-body">
              <span class="mobile-contact-title">${esc(name)}</span>
              <span class="mobile-contact-meta">${esc(metaText)}</span>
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
      <button type="button" class="mobile-contact-row" data-action="contacts-start-engine" data-engine="${esc(eng.engine)}">
        <span class="mobile-contact-avatar is-engine-avatar" aria-hidden="true">${renderEngineAvatarIcon(eng.engine, 18, renderEngineIcon)}</span>
        <span class="mobile-contact-body">
          <span class="mobile-contact-title">${esc(name)}</span>
          <span class="mobile-contact-meta">${esc(metaText)}</span>
        </span>
        <span class="btn btn-compact btn-gold">${esc(c.startDirectBtn || "Chat")}</span>
      </button>
    `;
  };

  const renderStoppedEngineRow = (eng) => {
    const name = engineLabel(eng.engine);
    const isLaunching = launchingSet.has(eng.engine);
    const launchAllowed = Boolean(canDispatchAgents && eng.canLaunch !== false);
    const btnText = isLaunching
      ? c.launchingEngineBtn || "Starting..."
      : c.launchEngineBtn || "Launch";
    const metaText = isLaunching
      ? c.launchingEngineBtn || "Starting..."
      : c.installedNotRunningTag || "Installed · Stopped";
    return `
      <button
        type="button"
        class="mobile-contact-row is-stopped${isLaunching ? " is-launching" : ""}"
        data-action="${launchAllowed ? "launch-engine" : "contacts-start-engine"}"
        data-engine="${esc(eng.engine)}"
        ${isLaunching ? "disabled" : ""}
      >
        <span class="mobile-contact-avatar is-engine-avatar" aria-hidden="true">${renderEngineAvatarIcon(eng.engine, 18, renderEngineIcon)}</span>
        <span class="mobile-contact-body">
          <span class="mobile-contact-title">${esc(name)}</span>
          <span class="mobile-contact-meta mobile-contact-status-line">
            <span class="status-dot ${isLaunching ? "status-running" : "status-waiting"}" aria-hidden="true"></span>
            <span>${esc(metaText)}</span>
          </span>
        </span>
        <span class="btn btn-compact${launchAllowed ? " btn-gold" : ""}">${isLaunching ? `<span class="spin-glyph">${icons.loader || ""}</span>` : icons.play || ""}<span>${esc(btnText)}</span></span>
      </button>
    `;
  };

  const botList = Array.isArray(bots) ? bots : [];
  const activeEngineCount = readyEngines.length + stoppedEngines.length + botList.length;

  const externalContacts = devList.filter((d) => d?.contactType === "contact");

  return `
    <div class="mobile-tab-panel" data-tab-panel="contacts">
      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.contactsExternalTag || "External Agents")} · ${externalContacts.length} ]</span>
          <button type="button" class="btn btn-gold btn-compact" data-action="open-add-external-contact-modal">${icons.plus || "+"}<span>${esc(c.addExternalContactBtn || "Add")}</span></button>
        </div>
        <div class="mobile-tab-cards">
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
                    return `
                      <div class="mobile-contact-row is-split${contact.deviceId === activeDeviceId ? " is-active" : ""}">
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
                          <button type="button" class="btn btn-ghost btn-compact" data-action="contact-add-to-room" data-device-id="${esc(contact.deviceId || "")}">${esc(c.addToRoomBtn || "To Room")}</button>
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
          <span class="room-section-tag">[ ${esc(c.contactsRoomsTag || "Collab Rooms")} · ${rooms.length} ]</span>
          <button type="button" class="btn btn-gold btn-compact" data-action="room-open-create-modal">${icons.plus || "+"}<span>${esc(c.newRoomBtn || "Room")}</span></button>
        </div>
        <div class="mobile-tab-cards">
          ${
            rooms.length === 0
              ? `<div class="mobile-tab-empty">${esc(c.emptyRoomsTitle || "No rooms yet")}</div>`
              : rooms
                  .map((r) => {
                    const mCount = Number(r.memberCount || 0);
                    const mText = (c.memberCountLabel || "{n} members").replace("{n}", String(mCount));
                    const isExtRoom = r.roomOrigin === "external";
                    return `
                      <button type="button" class="mobile-contact-row" data-action="room-select" data-room-id="${esc(r.id)}">
                        <span class="room-avatar-grid" aria-hidden="true"><span></span><span></span><span></span><span></span></span>
                        <span class="mobile-contact-body">
                          <span class="mobile-contact-title">${esc(r.title || r.id)}</span>
                          <span class="mobile-contact-meta">${isExtRoom ? `${esc(c.externalRoomTag || "External Group")} · ` : ""}${esc(mText)}</span>
                        </span>
                        <span class="btn btn-ghost btn-compact">${esc(c.openRoomBtn || "Open")}</span>
                      </button>
                    `;
                  })
                  .join("")
          }
        </div>
      </section>

      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.contactsBotsTag || "Agent Engines")} · ${activeEngineCount} ]</span>
        </div>
        <div class="mobile-tab-cards">
          ${
            activeEngineCount === 0
              ? `<div class="mobile-tab-empty">${esc(c.noInstalledEnginesHint || "No installed AI engines available")}</div>`
              : `${botList.map((bot) => `<div class="mobile-contact-row is-split"><button type="button" class="mobile-contact-main-btn" data-action="chat-bot" data-bot-id="${esc(bot.botId)}" ${bot.enabled === false ? "disabled" : ""}><span class="mobile-contact-avatar">${esc(String(bot.name || "B").slice(0, 2).toUpperCase())}</span><span class="mobile-contact-body"><span class="mobile-contact-title">${esc(bot.name || bot.botId)}</span><span class="mobile-contact-meta">${esc(bot.enabled === false ? c.botUnavailable || "Bot is not ready" : bot.defaultEngine ? engineLabel(bot.defaultEngine) : "Bot")}</span></span></button><span class="mobile-contact-actions"><button type="button" class="btn btn-compact" data-action="edit-bot" data-bot-id="${esc(bot.botId)}">${esc(c.botEdit || "Edit Bot")}</button><button type="button" class="btn btn-compact btn-gold" data-action="chat-bot" data-bot-id="${esc(bot.botId)}" ${bot.enabled === false ? "disabled" : ""}>${esc(c.botChat || "Chat")}</button></span></div>`).join("")}${readyEngines.map((eng) => renderReadyEngineRow(eng)).join("")}${stoppedEngines.map((eng) => renderStoppedEngineRow(eng)).join("")}`
          }
        </div>
      </section>

      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.contactsTemplatesTag || "Bot Templates")} · ${templates.length} ]</span>
          ${canManageBots ? `<button type="button" class="btn btn-compact" data-action="open-bot-manager">${icons.plus || "+"}<span>${esc(c.botsTitle || "My Bots")}</span></button>` : ""}
          <button type="button" class="btn btn-compact" data-action="room-open-templates-modal">${esc(c.templatesBtn || "Templates")}</button>
        </div>
        <div class="mobile-tab-cards">
          ${
            templates.length === 0
              ? `<div class="mobile-tab-empty">${esc(c.emptyTemplates || "No templates yet")}</div>`
              : templates
                  .map(
                    (tpl) => `
                      <div class="mobile-contact-row is-static">
                        <span class="mobile-contact-avatar">${esc(String(tpl.name || "T").slice(0, 2).toUpperCase())}</span>
                        <span class="mobile-contact-body">
                          <span class="mobile-contact-title">${esc(tpl.name)}</span>
                          <span class="mobile-contact-meta">${esc(tpl.engine || "auto")} · ${esc(tpl.restrictedSandbox ? c.meRestrictedSandboxTag || "Read-only" : c.meFullCapabilityTag || "Full Access")}</span>
                        </span>
                      </div>
                    `
                  )
                  .join("")
          }
        </div>
      </section>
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

      <section class="mobile-tab-section">
        <div class="mobile-tab-sec-head">
          <span class="room-section-tag">[ ${esc(c.automationTriggersTag || "Trigger Rules")} · ${triggerItems.length} ]</span>
        </div>
        <div class="mobile-tab-cards">
          ${
            triggerItems.length === 0
              ? `<div class="mobile-tab-empty">${esc(c.automationEmptyTriggers || "No trigger rules yet")}</div>`
              : triggerItems
                  .map(
                    ({ room, trigger }) => `
                      <div class="room-trigger-card${trigger.enabled ? "" : " is-disabled"}" data-trigger-id="${esc(trigger.id)}">
                        <div class="room-trigger-row-top">
                          <span class="room-trigger-name">${esc(trigger.name)}</span>
                          <button
                            type="button"
                            class="room-switch-btn${trigger.enabled ? " is-on" : ""}"
                            data-action="room-toggle-trigger"
                            data-room-id="${esc(room.id)}"
                            data-trigger-id="${esc(trigger.id)}"
                            data-next-enabled="${trigger.enabled ? "0" : "1"}"
                            aria-pressed="${trigger.enabled ? "true" : "false"}"
                          ><span class="room-switch-knob"></span></button>
                        </div>
                        <div class="room-trigger-row-bot">
                          <span class="room-fui-badge">${esc(room.title || room.id)}</span>
                          <span class="room-trigger-meta">${esc(trigger.triggerType)} · #${Number(trigger.fireCount || 0)}</span>
                        </div>
                      </div>
                    `
                  )
                  .join("")
          }
        </div>
      </section>
    </div>
  `;
}

export function renderMobileMeTabMarkup({
  serverName = "LocalMCP",
  deviceId = "",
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
  mobileNotifMode = "action_only",
  meSubView = "",
  meParentView = "",
  devicesCount = 1,
  pendingQuestionCount = 0,
  updateStatus = null,
  hasNativeUpdate = false,
  nativeLatestVersion = "",
  currentVersion = "",
  connectionMode = "",
  netTelemetryText = "",
  netTone = "muted",
  routePref = "auto",
  netDiag = null,
  automationHtml = "",
  tempFilesState = null,
  formatBytes = null,
  permsLabel = "",
  quotaLabel = "",
  logoutLabel = "",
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
  const resolvedVer = isAndroid ? appVersionName || currentVersion : currentVersion;
  const rowLatestVer = isAndroid
    ? String(nativeLatestVersion || "").replace(/^v/i, "")
    : String(upd?.updateInfo?.latestVersion || "").replace(/^v/i, "");
  const updateValueText = hasRowUpdate && rowLatestVer
    ? `v${rowLatestVer}`
    : resolvedVer
      ? `v${String(resolvedVer).replace(/^v/i, "")}`
      : c.meUpToDate || "Up to date";
  const updateHref = upd?.updateInfo?.releaseUrl || "https://github.com/ssesweb/local-mcp/releases/latest";

  if (sub === "policy") {
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="policy">
        ${renderSettingsSubHeader(c.mePolicyTag || "Collab & Runtime")}
        <div class="tg-settings-list">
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
          </div>
        </div>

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
    const caps = nodeCaps || {};
    const nodeItems = isAndroid
      ? [
          { label: c.connectCapKeystore || "Keystore Vault", ready: Boolean(caps.keystore) },
          { label: c.connectCapLan || "LAN Discovery", ready: Boolean(caps.lanDiscovery) },
          { label: c.connectCapNotify || "Notifications", ready: Boolean(caps.notifications) },
          { label: c.connectCapA11y || "Accessibility", ready: Boolean(caps.accessibility) },
        ]
      : [];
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
      ? webRawNotes.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 6)
      : [];
    const webReleaseVer = hasDesktopUpdate && rowLatestVer
      ? `v${rowLatestVer}`
      : resolvedVer
        ? `v${String(resolvedVer).replace(/^v/i, "")}`
        : "";
    const webReleaseBoxHtml =
      !isAndroid && (webSummary || webNotes.length > 0)
        ? `<div class="me-release-box" data-web-release-notes="1">
            <div class="me-release-head">
              <span class="me-release-kicker">${esc(c.meWhatsNewTag || "What's New")}</span>
              ${webReleaseVer ? `<span class="me-release-ver">${esc(webReleaseVer)}</span>` : ""}
            </div>
            ${webSummary ? `<p class="me-release-summary">${esc(webSummary)}</p>` : ""}
            ${webNotes.length > 0 ? `<ul class="me-release-list">${webNotes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
            <a class="me-release-link" href="${esc(updateHref)}" target="_blank" rel="noopener noreferrer">${esc(c.meFullChangelogBtn || "Full Changelog")}</a>
          </div>`
        : "";
    return `
      <div class="mobile-tab-panel tg-settings-panel" data-tab-panel="me" data-me-subview="about">
        ${renderSettingsSubHeader(c.meAboutTag || "About LocalMCP")}
        <div class="tg-settings-list">
          ${
            isAndroid
              ? `<div id="me-app-update-slot" class="me-app-update-slot">${appUpdateSlotHtml || ""}</div>`
              : `<a class="tg-settings-row${hasDesktopUpdate ? " is-highlight" : ""}" href="${esc(updateHref)}" target="_blank" rel="noopener noreferrer">
                  <span class="tg-settings-row-icon">${icons.download || ""}</span>
                  <span class="tg-settings-row-label">${esc(c.meVersionRow || c.meUpdateTag || "Updates")}</span>
                  <span class="tg-settings-row-val${hasDesktopUpdate ? " is-gold" : ""}">${esc(updateValueText)}</span>
                  <span class="tg-settings-row-chev">${chev}</span>
                </a>
                ${webReleaseBoxHtml}`
          }
        </div>
        ${
          nodeItems.length > 0
            ? `<div class="me-group-block">
                <div class="me-net-section-title">${esc(c.meDiagnosticsTag || c.connectNodeTag || "Device Status")}</div>
                <div class="connect-node-card">
                  <div class="connect-node-list">
                    ${nodeItems
                      .map(
                        (cap) => `
                          <div class="connect-node-cap">
                            <span class="connect-node-cap-label">${esc(cap.label)}</span>
                            <span class="connect-node-cap-state${cap.ready ? " is-ready" : ""}">
                              <span class="status-dot ${cap.ready ? "tone-ok" : "tone-muted"}" aria-hidden="true"></span>
                              <span>${esc(cap.ready ? c.connectCapReady || "Ready" : c.connectCapPlanned || "Planned")}</span>
                            </span>
                          </div>
                        `
                      )
                      .join("")}
                  </div>
                </div>
              </div>`
            : ""
        }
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
                      <button type="button" class="btn btn-gold temp-file-create-btn" data-action="temp-file-create" ${creating ? "disabled" : ""}>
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
            : ""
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

const VALID_DEVICE_ICON_KINDS = new Set(Object.keys(DEVICE_ICON_FALLBACK_SVGS));

const MOBILE_NAME_RE =
  /android|iphone|ipad|smartphone|(?:^|[\s._\-/()[\]])(?:pixel|galaxy|oneplus|xiaomi|redmi|huawei|oppo|vivo|honor|mobile|phone)(?=$|[\s._\-/()[\]0-9])|手机|安卓/i;
const DESKTOP_MAC_NAME_RE =
  /(?:^|[\s._\-/()[\]])(?:imac|mac[\s._-]?mini|mac[\s._-]?studio|mac[\s._-]?pro)(?=$|[\s._\-/()[\]0-9])/i;
const LAPTOP_NAME_RE =
  /macbook|thinkpad|ideapad|matebook|zenbook|vivobook|chromebook|ultrabook|elitebook|probook|omnibook|zbook|(?:^|[\s._\-/()[\]])(?:mbp|mba|xps|latitude|inspiron|spectre|envy|surface|legion|rog|gram|yoga|laptop|notebook|mac|macos)(?=$|[\s._\-/()[\]0-9])|笔记本/i;
const SERVER_NAME_RE =
  /(?:^|[\s._\-/()[\]])(?:server|vps|nas|cloud|ecs|rack|docker|k8s|cluster|ubuntu|debian|centos|alpine|fedora|homelab)(?=$|[\s._\-/()[\]0-9])|服务器|云主机/i;
const DESKTOP_PC_NAME_RE =
  /(?:^|[\s._\-/()[\]])(?:desktop|workstation|tower|windows|win10|win11|win32|win|pc)(?=$|[\s._\-/()[\]0-9])|台式|工作站/i;

export function resolveDeviceIconKind(device, { fallback = "monitor" } = {}) {
  const safeFallback = VALID_DEVICE_ICON_KINDS.has(fallback) ? fallback : "monitor";
  if (!device) return safeFallback;
  const dev = typeof device === "string" ? { deviceId: device, alias: device } : device;
  if (typeof dev !== "object") return safeFallback;

  if (dev.isAccount || dev.isHuman || dev.isUser) return "user";

  const explicitKind = String(dev.iconKind || dev.deviceType || dev.kind || dev.type || dev.role || "")
    .trim()
    .toLowerCase();
  if (explicitKind) {
    if (/^(?:user|account|human|contact|member|person)$/.test(explicitKind)) return "user";
    if (/^(?:phone|mobile|smartphone|android|ios|iphone|ipad|tablet)$/.test(explicitKind)) return "smartphone";
    if (/^(?:laptop|notebook|macbook|portable)$/.test(explicitKind)) return "laptop";
    if (/^(?:desktop|monitor|pc|workstation|imac|windows|win|win32)$/.test(explicitKind)) return "monitor";
    if (/^(?:server|cloud|vps|nas|docker|container|rack|linux|node)$/.test(explicitKind)) return "server";
  }

  const deviceId = String(dev.deviceId || dev.hubId || dev.id || "").trim();
  if (/^(?:android|and|ios|mobile|phone)[_-]/i.test(deviceId)) return "smartphone";
  if (/^(?:user|usr|acct|account|human)[_-]/i.test(deviceId)) return "user";

  const labelHaystack = [dev.hostname, dev.alias, dev.name, dev.serverName, dev.displayName, dev.model]
    .map((v) => String(v || "").trim())
    .filter(Boolean)
    .join(" ");

  if (labelHaystack) {
    if (MOBILE_NAME_RE.test(labelHaystack)) return "smartphone";
    if (DESKTOP_MAC_NAME_RE.test(labelHaystack)) return "monitor";
    if (LAPTOP_NAME_RE.test(labelHaystack)) return "laptop";
    if (SERVER_NAME_RE.test(labelHaystack)) return "server";
    if (DESKTOP_PC_NAME_RE.test(labelHaystack)) return "monitor";
  }

  if (/^(?:mac|darwin|osx)[_-]/i.test(deviceId)) return "laptop";
  if (/^(?:win|windows|pc)[_-]/i.test(deviceId)) return "monitor";
  if (/^(?:lnx|linux|srv|server|vps|cloud)[_-]/i.test(deviceId)) return "server";

  const osHaystack = [dev.platform, dev.os, dev.osLabel]
    .map((v) => String(v || "").trim())
    .filter(Boolean)
    .join(" ");

  if (osHaystack) {
    if (/(?:^|[\s._\-/()])(?:android|ios|iphoneos|ipados)(?=$|[\s._\-/()0-9])/i.test(osHaystack)) return "smartphone";
    if (/(?:^|[\s._\-/()])(?:darwin|macos|mac\s*os|osx)(?=$|[\s._\-/()0-9])/i.test(osHaystack)) return "laptop";
    if (/(?:^|[\s._\-/()])(?:win32|win64|windows|win)(?=$|[\s._\-/()0-9])/i.test(osHaystack)) return "monitor";
    if (
      /(?:^|[\s._\-/()])(?:linux|freebsd|openbsd|netbsd|ubuntu|debian|centos|alpine|arch|fedora|unix)(?=$|[\s._\-/()0-9])/i.test(
        osHaystack
      )
    ) {
      return "server";
    }
  }

  const hasHostSignal = Boolean(
    deviceId || dev.origin || dev.publicUrl || dev.host || dev.port || dev.hostname || dev.serverName || dev.isSelf
  );
  if (!hasHostSignal && (dev.email || dev.username || dev.accountId || dev.name || dev.alias || dev.displayName)) {
    return "user";
  }

  return safeFallback;
}

export function renderDeviceTypeIconSvg(device, { icons = {}, fallback = "monitor" } = {}) {
  const kind = resolveDeviceIconKind(device, { fallback });
  const map = icons && typeof icons === "object" ? icons : {};
  return map[kind] || DEVICE_ICON_FALLBACK_SVGS[kind] || DEVICE_ICON_FALLBACK_SVGS.monitor;
}

export function renderDeviceAvatarMarkup(
  device,
  { icons = {}, active = false, extraClass = "", fallback = "monitor" } = {}
) {
  const kind = resolveDeviceIconKind(device, { fallback });
  const svg = renderDeviceTypeIconSvg(device, { icons, fallback });
  const extra = String(extraClass || "").trim();
  return `<span class="mobile-contact-avatar is-device-avatar${active ? " is-active" : ""}${extra ? ` ${esc(extra)}` : ""}" data-device-icon-kind="${esc(kind)}" aria-hidden="true">${svg}</span>`;
}
