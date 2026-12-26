(function () {
  "use strict";

  var ICON_SVG = {
    refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 1-15.4 6.4L3 16"/><path d="M3 21v-5h5"/><path d="M3 12a9 9 0 0 1 15.4-6.4L21 8"/><path d="M21 3v5h-5"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
    maximize: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="m21 3-7 7"/><path d="m3 21 7-7"/></svg>',
    minimize: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14h6v6"/><path d="M20 10h-6V4"/><path d="m14 10 7-7"/><path d="m3 21 7-7"/></svg>',
    folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>',
    at: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/></svg>',
  };

  var ANSI_16 = [
    "#1c1b18", "#e55353", "#3fb984", "#dfb053", "#5f9be0", "#c77ddb", "#38b2ac", "#d6d1c7",
    "#7e786e", "#f07178", "#6fd4a4", "#f0c96f", "#82b6f0", "#d89de8", "#56d4cc", "#f5f2eb",
  ];

  var state = {
    theme: "dark",
    visible: false,
    maximized: false,
    activeTab: "files",
    cwd: "",
    sub: "",
    manualPathDraft: "",
    writable: false,
    entries: [],
    openFiles: [],
    openFilePath: "",
    jumpLineDraft: "",
    createOpen: false,
    createKind: "file",
    createName: "",
    confirmDeletePath: "",
    gitSubTab: "changes",
    gitData: null,
    gitCommitDetail: null,
    expandedDiffFiles: {},
    loadingCommit: false,
    shells: [],
    activeShellId: "",
    shellOutput: "",
    shellSeq: 0,
    shellCommandDraft: "",
    shellTimer: null,
    subagents: [],
    engineIcons: {},
    parentSessionId: "",
    parentTitle: "",
    copy: {},
    pendingRequests: {},
    reqSeq: 0,
    bannerText: "",
    bannerKind: "",
    loadingFiles: false,
    loadingGit: false,
    loadingShell: false,
  };

  function tr(key) {
    var val = state.copy && state.copy[key];
    return typeof val === "string" && val.length > 0 ? val : key;
  }

  function resolveErrorText(res, fallbackKey) {
    var code = res && typeof res.error === "string" ? res.error : "";
    if (code === "ERR_NO_DEVICE") return tr("errNoDevice");
    if (code === "ERR_BLOCKED_PATH") return tr("errBlockedPath");
    if (code === "ERR_CROSS_ORIGIN") return tr("errCrossOrigin");
    if (code === "ERR_NETWORK") return tr("errNetwork");
    if (code === "ERR_HTTP") {
      return res && res.data && typeof res.data.error === "string" && res.data.error
        ? res.data.error
        : tr("errHttp");
    }
    if (code) return code;
    return tr(fallbackKey || "loadFailed");
  }

  function statusLabel(rawStatus) {
    var s = String(rawStatus || "").trim().toLowerCase();
    if (!s) return "-";
    if (s === "running" || s === "active") return tr("status_running");
    if (s === "waiting" || s === "queued" || s === "pending") return tr("status_waiting");
    if (s === "ready" || s === "idle") return tr("status_ready");
    if (s === "completed" || s === "done" || s === "finished") return tr("status_completed");
    if (s === "stopped" || s === "cancelled" || s === "canceled" || s === "interrupted") return tr("status_stopped");
    if (s === "error" || s === "failed") return tr("status_error");
    return s;
  }

  function joinWorkspacePath(root, rel) {
    var cleanRoot = String(root || "").replace(/[\\/]+$/, "");
    var cleanRel = String(rel || "").replace(/^[\\/]+/, "");
    if (!cleanRoot) return cleanRel;
    if (!cleanRel) return cleanRoot;
    var sep = cleanRoot.indexOf("\\") >= 0 && cleanRoot.indexOf("/") < 0 ? "\\" : "/";
    return cleanRoot + sep + cleanRel.replace(/\//g, sep);
  }

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function bridge() {
    return window.LmcpWorkspaceBridge || null;
  }

  function apiRequest(method, pathWithQuery, bodyObj) {
    return new Promise(function (resolve) {
      var b = bridge();
      if (!b || typeof b.request !== "function") {
        resolve({ ok: false, status: 0, error: tr("noBridge") });
        return;
      }
      state.reqSeq += 1;
      var reqId = "req_" + state.reqSeq;
      state.pendingRequests[reqId] = resolve;
      var bodyJson = bodyObj !== undefined && bodyObj !== null ? JSON.stringify(bodyObj) : "";
      b.request(reqId, method, pathWithQuery, bodyJson);
    });
  }

  function fetchBinaryDataUri(pathWithQuery) {
    return new Promise(function (resolve) {
      var b = bridge();
      if (!b || typeof b.fetchBinaryDataUri !== "function") {
        resolve({ ok: false, error: tr("noBridge") });
        return;
      }
      state.reqSeq += 1;
      var reqId = "bin_" + state.reqSeq;
      state.pendingRequests[reqId] = resolve;
      b.fetchBinaryDataUri(reqId, pathWithQuery);
    });
  }

  window.__LMCP_BRIDGE_RESPONSE__ = function (reqId, ok, status, bodyText, errorText) {
    var resolver = state.pendingRequests[reqId];
    if (!resolver) return;
    delete state.pendingRequests[reqId];
    var data = null;
    if (bodyText) {
      try {
        data = JSON.parse(bodyText);
      } catch (_e) {
        data = null;
      }
    }
    resolver({
      ok: Boolean(ok),
      status: Number(status || 0),
      data: data,
      error: errorText || (data && data.error) || "",
    });
  };

  function showBanner(text, kind) {
    state.bannerText = text || "";
    state.bannerKind = kind || "";
    var el = document.getElementById("ws-banner");
    if (!el) return;
    if (!state.bannerText) {
      el.className = "ws-banner is-hidden";
      el.textContent = "";
      return;
    }
    el.className = "ws-banner" + (kind === "error" ? " is-error" : kind === "ok" ? " is-ok" : "");
    el.textContent = state.bannerText;
  }

  function ansi256ToHex(n) {
    if (n < 16) return ANSI_16[n] || "#d6d1c7";
    if (n >= 232) {
      var g = 8 + (n - 232) * 10;
      return "rgb(" + g + "," + g + "," + g + ")";
    }
    var idx = n - 16;
    var r = Math.floor(idx / 36);
    var gr = Math.floor((idx % 36) / 6);
    var b = idx % 6;
    var map = [0, 95, 135, 175, 215, 255];
    return "rgb(" + map[r] + "," + map[gr] + "," + map[b] + ")";
  }

  function renderAnsiHtml(raw) {
    var text = String(raw || "");
    var re = /\x1b\[([0-9;]*)m/g;
    var out = "";
    var last = 0;
    var fg = "";
    var bg = "";
    var bold = false;
    var dim = false;
    var italic = false;
    var ul = false;
    var open = false;
    var closeSpan = function () {
      if (open) { out += "</span>"; open = false; }
    };
    var openSpan = function () {
      var styles = [];
      var cls = [];
      if (fg) styles.push("color:" + fg);
      if (bg) styles.push("background:" + bg);
      if (bold) cls.push("ansi-bold");
      if (dim) cls.push("ansi-dim");
      if (italic) cls.push("ansi-italic");
      if (ul) cls.push("ansi-ul");
      if (styles.length || cls.length) {
        out += "<span" + (cls.length ? ' class="' + cls.join(" ") + '"' : "") + (styles.length ? ' style="' + styles.join(";") + '"' : "") + ">";
        open = true;
      }
    };
    var m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) out += esc(text.slice(last, m.index));
      last = m.index + m[0].length;
      var codes = m[1] ? m[1].split(";").map(Number) : [0];
      for (var i = 0; i < codes.length; i += 1) {
        var c = codes[i];
        if (c === 0) { fg = ""; bg = ""; bold = false; dim = false; italic = false; ul = false; }
        else if (c === 1) bold = true;
        else if (c === 2) dim = true;
        else if (c === 3) italic = true;
        else if (c === 4) ul = true;
        else if (c === 22) { bold = false; dim = false; }
        else if (c === 23) italic = false;
        else if (c === 24) ul = false;
        else if (c >= 30 && c <= 37) fg = ANSI_16[c - 30];
        else if (c === 39) fg = "";
        else if (c >= 90 && c <= 97) fg = ANSI_16[c - 90 + 8];
        else if (c >= 40 && c <= 47) bg = ANSI_16[c - 40];
        else if (c === 49) bg = "";
        else if (c >= 100 && c <= 107) bg = ANSI_16[c - 100 + 8];
        else if (c === 38 && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
          fg = ansi256ToHex(codes[i + 2]);
          i += 2;
        } else if (c === 38 && codes[i + 1] === 2 && codes[i + 4] !== undefined) {
          fg = "rgb(" + codes[i + 2] + "," + codes[i + 3] + "," + codes[i + 4] + ")";
          i += 4;
        } else if (c === 48 && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
          bg = ansi256ToHex(codes[i + 2]);
          i += 2;
        } else if (c === 48 && codes[i + 1] === 2 && codes[i + 4] !== undefined) {
          bg = "rgb(" + codes[i + 2] + "," + codes[i + 3] + "," + codes[i + 4] + ")";
          i += 4;
        }
      }
      closeSpan();
      openSpan();
    }
    if (last < text.length) out += esc(text.slice(last));
    closeSpan();
    return out;
  }

  var TOK_RE = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:const|let|var|function|return|if|else|for|while|switch|case|break|import|export|from|default|class|interface|type|async|await|try|catch|throw|new|true|false|null|undefined|void|readonly|def|elif|pass|None|True|False|fun|val|object|struct|impl|fn|pub|mut)\b|\b\d+(?:\.\d+)?\b)/g;

  function highlightCodeLine(line) {
    var raw = String(line == null ? "" : line);
    var trimmed = raw.replace(/^\s+/, "");
    if (trimmed.indexOf("//") === 0 || trimmed.indexOf("# ") === 0) {
      return '<span class="tok-com">' + esc(raw) + "</span>";
    }
    if (!raw) return " ";
    var out = "";
    var last = 0;
    var m;
    TOK_RE.lastIndex = 0;
    while ((m = TOK_RE.exec(raw)) !== null) {
      if (m.index > last) out += esc(raw.slice(last, m.index));
      var tok = m[0];
      last = m.index + tok.length;
      var ch = tok.charAt(0);
      if (ch === '"' || ch === "'") {
        out += '<span class="tok-str">' + esc(tok) + "</span>";
      } else if (ch >= "0" && ch <= "9") {
        out += '<span class="tok-num">' + esc(tok) + "</span>";
      } else {
        out += '<span class="tok-kw">' + esc(tok) + "</span>";
      }
    }
    if (last < raw.length) out += esc(raw.slice(last));
    return out || " ";
  }

  function sanitizeSvgForPreview(rawSvg) {
    var out = String(rawSvg || "");
    out = out.replace(/<script[\s\S]*?<\/script>/gi, "");
    out = out.replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, "");
    out = out.replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
    out = out.replace(/javascript:/gi, "");
    try {
      var b64 = window.btoa(unescape(encodeURIComponent(out)));
      return '<img class="ws-preview-img" src="data:image/svg+xml;base64,' + b64 + '" alt="SVG" />';
    } catch (_) {
      return '<div class="ws-empty">' + esc(tr("svgError")) + "</div>";
    }
  }

  function renderSimpleMarkdownPreview(raw) {
    var lines = String(raw || "").split(/\r?\n/);
    var html = "";
    var inCode = false;
    var buf = [];
    for (var i = 0; i < lines.length; i += 1) {
      var ln = lines[i];
      if (ln.trim().indexOf("```") === 0) {
        if (inCode) {
          html += '<pre class="ws-md-pre">' + esc(buf.join("\n")) + "</pre>";
          buf = [];
          inCode = false;
        } else {
          inCode = true;
        }
        continue;
      }
      if (inCode) { buf.push(ln); continue; }
      var hm = ln.match(/^(#{1,4})\s+(.*)$/);
      if (hm) {
        html += '<div class="ws-md-h">' + esc(hm[2]) + "</div>";
      } else if (ln.trim()) {
        html += "<div>" + esc(ln) + "</div>";
      } else {
        html += '<div style="height:6px"></div>';
      }
    }
    if (buf.length) html += '<pre class="ws-md-pre">' + esc(buf.join("\n")) + "</pre>";
    return html;
  }

  function renderCsvPreview(raw) {
    var rows = String(raw || "").split(/\r?\n/).filter(function (r) { return r.trim().length > 0; }).slice(0, 100);
    if (!rows.length) return '<div class="ws-empty">' + esc(tr("csvEmpty")) + "</div>";
    var html = '<table class="ws-csv-table">';
    for (var i = 0; i < rows.length; i += 1) {
      var cols = rows[i].split(",");
      var tag = i === 0 ? "th" : "td";
      html += "<tr>";
      for (var c = 0; c < cols.length; c += 1) {
        html += "<" + tag + ">" + esc(cols[c].trim().replace(/^"|"$/g, "")) + "</" + tag + ">";
      }
      html += "</tr>";
    }
    html += "</table>";
    return html;
  }

  function getActiveFileObj() {
    for (var i = 0; i < state.openFiles.length; i += 1) {
      if (state.openFiles[i].path === state.openFilePath) return state.openFiles[i];
    }
    return null;
  }

  function syncShellPolling() {
    if (state.shellTimer) {
      clearInterval(state.shellTimer);
      state.shellTimer = null;
    }
    if (state.visible && state.activeTab === "shell" && state.activeShellId) {
      state.shellTimer = setInterval(function () {
        if (!state.visible || state.activeTab !== "shell" || !state.activeShellId) return;
        pollShellOutput();
      }, 900);
    }
  }

  function applyStaticChrome() {
    document.documentElement.setAttribute("data-theme", state.theme === "light" ? "light" : "dark");
    var tabs = ["files", "git", "shell", "browser", "subagents"];
    for (var i = 0; i < tabs.length; i += 1) {
      var id = tabs[i];
      var btn = document.getElementById("tab-" + id);
      if (btn) {
        btn.textContent = tr("tab_" + id);
        btn.className = "ws-tab" + (state.activeTab === id ? " is-active" : "");
      }
      var pane = document.getElementById("pane-" + id);
      if (pane) {
        pane.className = "ws-pane" + (state.activeTab === id ? " is-active" : "");
      }
    }
    var maxBtn = document.getElementById("btn-maximize");
    if (maxBtn) {
      maxBtn.innerHTML = state.maximized ? ICON_SVG.minimize : ICON_SVG.maximize;
      maxBtn.setAttribute("aria-label", state.maximized ? tr("restore") : tr("maximize"));
    }
    var refreshBtn = document.getElementById("btn-refresh");
    if (refreshBtn) {
      refreshBtn.innerHTML = ICON_SVG.refresh;
      refreshBtn.setAttribute("aria-label", tr("refresh"));
    }
    var closeBtn = document.getElementById("btn-close");
    if (closeBtn) {
      closeBtn.innerHTML = ICON_SVG.close;
      closeBtn.setAttribute("aria-label", tr("close"));
    }
  }

  function formatBytes(bytes) {
    var n = Number(bytes || 0);
    if (!n || n < 0) return "0 B";
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
    return (n / 1048576).toFixed(1) + " MB";
  }

  function parentRel(rel) {
    var clean = String(rel || "").replace(/^\/+|\/+$/g, "");
    if (!clean) return "";
    var idx = clean.lastIndexOf("/");
    return idx >= 0 ? clean.slice(0, idx) : "";
  }

  async function loadFiles(cwdOverride, subOverride) {
    var targetCwd = cwdOverride !== undefined ? String(cwdOverride).trim() : state.cwd;
    var targetSub = subOverride !== undefined ? String(subOverride).trim() : state.sub;
    if (!targetCwd) { state.entries = []; renderFilesPane(); return; }
    state.loadingFiles = true;
    renderFilesPane();
    var qs = "cwd=" + encodeURIComponent(targetCwd);
    if (targetSub) qs += "&sub=" + encodeURIComponent(targetSub);
    var res = await apiRequest("GET", "/api/ui/workspace/files?" + qs, null);
    state.loadingFiles = false;
    if (!res.ok || !res.data || res.data.ok === false) {
      showBanner(resolveErrorText(res, "loadFailed"), "error");
      renderFilesPane();
      return;
    }
    showBanner("", "");
    if (res.data.isFile && res.data.filePath) {
      state.cwd = res.data.cwd || targetCwd;
      state.sub = "";
      state.manualPathDraft = state.cwd;
      await openFile(res.data.filePath, 0, 0);
      return;
    }
    state.cwd = res.data.cwd || targetCwd;
    state.sub = res.data.relPath || "";
    state.manualPathDraft = state.sub ? state.cwd + "/" + state.sub : state.cwd;
    state.writable = Boolean(res.data.writable);
    state.entries = Array.isArray(res.data.entries) ? res.data.entries : [];
    renderFilesPane();
  }

  async function openFile(filePath, focusLine, startLine) {
    var qs = "path=" + encodeURIComponent(filePath) + "&cwd=" + encodeURIComponent(state.cwd) + "&windowed=1&maxLines=400";
    if (focusLine && focusLine > 0) qs += "&line=" + Number(focusLine);
    else if (startLine && startLine > 0) qs += "&startLine=" + Number(startLine);
    var res = await apiRequest("GET", "/api/ui/workspace/file?" + qs, null);
    if (!res.ok || !res.data || res.data.ok === false) {
      showBanner(resolveErrorText(res, "loadFailed"), "error");
      return;
    }
    showBanner("", "");
    var realPath = res.data.path || filePath;
    var name = res.data.name || realPath.split(/[\\/]/).pop() || realPath;
    var ext = name.indexOf(".") >= 0 ? name.slice(name.lastIndexOf(".")).toLowerCase() : "";
    var isImg = res.data.kind === "image" || /^(?:\.png|\.jpe?g|\.webp|\.gif|\.bmp)$/.test(ext);
    var isPreviewable = ext === ".md" || ext === ".csv" || ext === ".svg";
    var content = typeof res.data.content === "string" ? res.data.content : "";
    var tabObj = {
      path: realPath,
      name: name,
      ext: ext,
      kind: isImg ? "image" : (res.data.kind || "text"),
      content: content,
      original: content,
      editable: Boolean(res.data.editable && typeof res.data.content === "string"),
      mode: isPreviewable ? "preview" : "view",
      startLine: Number(res.data.startLine || 1),
      totalLines: res.data.totalLines || null,
      hasMoreAbove: Boolean(res.data.hasMoreAbove),
      hasMoreBelow: Boolean(res.data.hasMoreBelow),
      highlightLine: focusLine && focusLine > 0 ? Number(focusLine) : 0,
      downloadUrl: res.data.downloadUrl || ("/api/ui/workspace/file-raw?path=" + encodeURIComponent(realPath) + "&mode=raw&download=1"),
      rawUrl: "/api/ui/workspace/file-raw?path=" + encodeURIComponent(realPath) + "&mode=raw",
      imageDataUri: "",
      error: (!isImg && typeof res.data.content !== "string") ? (res.data.notice || tr("binaryPreview")) : "",
    };
    var existingIdx = -1;
    for (var i = 0; i < state.openFiles.length; i += 1) {
      if (state.openFiles[i].path === realPath) { existingIdx = i; break; }
    }
    if (existingIdx >= 0) state.openFiles[existingIdx] = tabObj;
    else state.openFiles.push(tabObj);
    state.openFilePath = realPath;
    renderFilesPane();

    if (isImg) {
      var binRes = await fetchBinaryDataUri(tabObj.rawUrl);
      if (binRes.ok && binRes.data && binRes.data.dataUri) {
        tabObj.imageDataUri = binRes.data.dataUri;
        renderFilesPane();
      }
    }
    if (tabObj.highlightLine > 0) {
      setTimeout(function () {
        var hl = document.querySelector(".ws-code-row.is-hl");
        if (hl && hl.scrollIntoView) hl.scrollIntoView({ block: "center" });
      }, 60);
    }
  }

  async function saveOpenFile() {
    var f = getActiveFileObj();
    if (!f || !f.editable) return;
    var res = await apiRequest("POST", "/api/ui/workspace/file", { path: f.path, content: f.content });
    if (!res.ok || !res.data || res.data.ok === false) {
      showBanner(resolveErrorText(res, "saveFailed"), "error");
      return;
    }
    f.original = f.content;
    showBanner(tr("saved"), "ok");
    renderFilesPane();
  }

  async function createEntry() {
    var name = state.createName.trim();
    if (!name || !state.cwd) return;
    var res = await apiRequest("POST", "/api/ui/workspace/create", {
      cwd: state.cwd,
      sub: state.sub,
      kind: state.createKind,
      name: name,
      content: "",
    });
    if (!res.ok || !res.data || res.data.ok === false) {
      showBanner(resolveErrorText(res, "createFailed"), "error");
      return;
    }
    var createdKind = state.createKind;
    state.createOpen = false;
    state.createName = "";
    var createdMsg = tr(createdKind === "dir" ? "createdFolder" : "createdFile").replace("{name}", name);
    await loadFiles(state.cwd, state.sub);
    showBanner(createdMsg, "ok");
  }

  async function deleteEntry(targetPath) {
    if (!state.cwd || !targetPath) return;
    var res = await apiRequest("POST", "/api/ui/workspace/delete", { cwd: state.cwd, paths: [targetPath] });
    state.confirmDeletePath = "";
    if (!res.ok || !res.data || res.data.ok === false) {
      showBanner(resolveErrorText(res, "deleteFailed"), "error");
      renderFilesPane();
      return;
    }
    await loadFiles(state.cwd, state.sub);
    showBanner(tr("deleted").replace("{count}", "1"), "ok");
  }

  function renderFileTabsStrip() {
    if (!state.openFiles.length) return "";
    var html = '<div class="ws-file-tabs">';
    for (var i = 0; i < state.openFiles.length; i += 1) {
      var f = state.openFiles[i];
      var active = f.path === state.openFilePath;
      var dirty = f.content !== f.original;
      html +=
        '<div class="ws-file-tab' + (active ? " is-active" : "") + '" data-switch-file="' + esc(f.path) + '">' +
        "<span>" + esc(f.name) + (dirty ? " *" : "") + "</span>" +
        '<button type="button" class="ws-tab-x" data-close-file="' + esc(f.path) + '" aria-label="' + esc(tr("closeTab")) + '">x</button>' +
        "</div>";
    }
    html += "</div>";
    return html;
  }

  function wireFileTabStrip(pane) {
    var sw = pane.querySelectorAll("[data-switch-file]");
    for (var i = 0; i < sw.length; i += 1) {
      sw[i].onclick = function () { state.openFilePath = this.getAttribute("data-switch-file") || ""; renderFilesPane(); };
    }
    var cl = pane.querySelectorAll("[data-close-file]");
    for (var j = 0; j < cl.length; j += 1) {
      cl[j].onclick = function (e) {
        e.stopPropagation();
        var target = this.getAttribute("data-close-file") || "";
        state.openFiles = state.openFiles.filter(function (x) { return x.path !== target; });
        if (state.openFilePath === target) {
          state.openFilePath = state.openFiles.length ? state.openFiles[state.openFiles.length - 1].path : "";
        }
        renderFilesPane();
      };
    }
  }

  function renderFilesPane() {
    var pane = document.getElementById("pane-files");
    if (!pane) return;

    var activeFile = getActiveFileObj();
    if (activeFile) {
      var dirty = activeFile.content !== activeFile.original;
      var canPreview = activeFile.ext === ".md" || activeFile.ext === ".csv" || activeFile.ext === ".svg";
      var bodyHtml = "";
      if (activeFile.kind === "image") {
        var safeImgUri =
          activeFile.imageDataUri &&
          /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|avif|x-icon);base64,[A-Za-z0-9+/=]+$/i.test(activeFile.imageDataUri)
            ? activeFile.imageDataUri
            : "";
        bodyHtml =
          '<div class="ws-preview-scroll">' +
          (safeImgUri
            ? '<img class="ws-preview-img" src="' + esc(safeImgUri) + '" alt="' + esc(activeFile.name) + '" />'
            : '<div class="ws-empty">' + esc(tr("filesRawLoading")) + "</div>") +
          "</div>";
      } else if (activeFile.error) {
        bodyHtml = '<div class="ws-empty">' + esc(activeFile.error) + "</div>";
      } else if (activeFile.mode === "edit" && activeFile.editable) {
        bodyHtml = '<textarea class="ws-editor" id="ws-file-editor"></textarea>';
      } else if (activeFile.mode === "preview" && canPreview) {
        var previewBody =
          activeFile.ext === ".md"
            ? renderSimpleMarkdownPreview(activeFile.content)
            : activeFile.ext === ".csv"
              ? renderCsvPreview(activeFile.content)
              : sanitizeSvgForPreview(activeFile.content);
        bodyHtml = '<div class="ws-preview-scroll">' + previewBody + "</div>";
      } else {
        var lines = String(activeFile.content || "").split(/\r?\n/);
        var rowsHtml = "";
        for (var li = 0; li < lines.length; li += 1) {
          var lno = activeFile.startLine + li;
          var isHl = activeFile.highlightLine > 0 && lno === activeFile.highlightLine;
          rowsHtml +=
            '<div class="ws-code-row' + (isHl ? " is-hl" : "") + '">' +
            '<span class="ws-code-ln">' + lno + "</span>" +
            '<span class="ws-code-src">' + highlightCodeLine(lines[li]) + "</span>" +
            "</div>";
        }
        var sliceInfo = "";
        if (activeFile.hasMoreAbove || activeFile.hasMoreBelow) {
          sliceInfo =
            '<div class="ws-slice-bar">' +
            (activeFile.hasMoreAbove
              ? '<button type="button" class="ws-btn" id="btn-load-above">' + esc(tr("filesLoadAbove").replace("{step}", "400").replace("{remain}", String(Math.max(1, activeFile.startLine - 1)))) + "</button>"
              : "<span>" + esc(tr("filesSliceRange").replace("{start}", String(activeFile.startLine)).replace("{end}", String(activeFile.startLine + Math.max(0, lines.length - 1))).replace("{total}", String(activeFile.totalLines || activeFile.startLine + Math.max(0, lines.length - 1)))) + "</span>") +
            (activeFile.hasMoreBelow
              ? '<button type="button" class="ws-btn" id="btn-load-below">' + esc(tr("filesLoadBelowMore").replace("{step}", "400")) + "</button>"
              : "<span>" + (activeFile.totalLines ? ("/ " + activeFile.totalLines) : "") + "</span>") +
            "</div>";
        }
        bodyHtml = sliceInfo + '<div class="ws-code-scroll">' + rowsHtml + "</div>";
      }

      pane.innerHTML =
        renderFileTabsStrip() +
        '<div class="ws-toolbar">' +
        '  <button type="button" class="ws-btn" id="btn-file-back">' + esc(tr("back")) + "</button>" +
        (canPreview && activeFile.kind !== "image"
          ? '  <button type="button" class="ws-btn" id="btn-file-preview">' + esc(activeFile.mode === "preview" ? tr("modeSource") : tr("modePreview")) + "</button>"
          : "") +
        (activeFile.editable && activeFile.kind !== "image"
          ? '  <button type="button" class="ws-btn" id="btn-file-edit">' + esc(activeFile.mode === "edit" ? tr("modeSource") : tr("editFile")) + "</button>"
          : "") +
        '  <button type="button" class="ws-btn" id="btn-file-cite">' + ICON_SVG.at + "</button>" +
        '  <button type="button" class="ws-btn" id="btn-file-dl">' + esc(activeFile.kind === "image" ? tr("filesDownloadOriginal") : tr("filesDownload")) + "</button>" +
        (activeFile.editable && activeFile.mode === "edit"
          ? '  <button type="button" class="ws-btn ws-btn-accent" id="btn-file-save"' + (dirty ? "" : " disabled") + ">" + esc(tr("save")) + "</button>"
          : "") +
        "</div>" +
        (activeFile.kind !== "image" && activeFile.mode !== "edit"
          ? '<div class="ws-toolbar">' +
            '  <input type="number" class="ws-input" id="input-jump-line" value="' + esc(state.jumpLineDraft) + '" placeholder="' + esc(tr("filesJumpPlaceholder")) + '" />' +
            '  <button type="button" class="ws-btn" id="btn-jump-line">' + esc(tr("filesJumpGo")) + "</button>" +
            "</div>"
          : "") +
        bodyHtml;

      wireFileTabStrip(pane);
      var backBtn = document.getElementById("btn-file-back");
      if (backBtn) backBtn.onclick = function () { state.openFilePath = ""; renderFilesPane(); };
      var prevBtn = document.getElementById("btn-file-preview");
      if (prevBtn) prevBtn.onclick = function () { activeFile.mode = activeFile.mode === "preview" ? "view" : "preview"; renderFilesPane(); };
      var editBtn = document.getElementById("btn-file-edit");
      if (editBtn) editBtn.onclick = function () { activeFile.mode = activeFile.mode === "edit" ? "view" : "edit"; renderFilesPane(); };
      var citeBtn = document.getElementById("btn-file-cite");
      if (citeBtn) citeBtn.onclick = function () { var b = bridge(); if (b && typeof b.citeFile === "function") b.citeFile(activeFile.path); };
      var dlBtn = document.getElementById("btn-file-dl");
      if (dlBtn) dlBtn.onclick = function () { var b = bridge(); if (b && typeof b.downloadFile === "function") b.downloadFile(activeFile.downloadUrl, activeFile.name); };
      var saveBtn = document.getElementById("btn-file-save");
      if (saveBtn) saveBtn.onclick = saveOpenFile;
      var editor = document.getElementById("ws-file-editor");
      if (editor) {
        editor.value = activeFile.content;
        editor.oninput = function (e) {
          activeFile.content = e.target.value;
          var sb = document.getElementById("btn-file-save");
          if (sb) sb.disabled = activeFile.content === activeFile.original;
        };
      }
      var aboveBtn = document.getElementById("btn-load-above");
      if (aboveBtn) aboveBtn.onclick = function () { openFile(activeFile.path, 0, Math.max(1, activeFile.startLine - 400)); };
      var belowBtn = document.getElementById("btn-load-below");
      if (belowBtn) belowBtn.onclick = function () { openFile(activeFile.path, 0, activeFile.startLine + String(activeFile.content || "").split(/\r?\n/).length); };
      var jumpInp = document.getElementById("input-jump-line");
      var jumpBtn = document.getElementById("btn-jump-line");
      if (jumpInp) jumpInp.oninput = function (e) { state.jumpLineDraft = e.target.value; };
      if (jumpBtn) jumpBtn.onclick = function () { var ln = Number(state.jumpLineDraft); if (ln > 0) openFile(activeFile.path, ln, 0); };
      return;
    }

    var parts = state.sub ? state.sub.split("/").filter(Boolean) : [];
    var crumbsHtml = '<button type="button" class="ws-crumb' + (parts.length === 0 ? " is-current" : "") + '" data-sub="">/</button>';
    var acc = "";
    for (var i = 0; i < parts.length; i += 1) {
      acc = acc ? acc + "/" + parts[i] : parts[i];
      crumbsHtml += '<button type="button" class="ws-crumb' + (i === parts.length - 1 ? " is-current" : "") + '" data-sub="' + esc(acc) + '">' + esc(parts[i]) + "</button>";
    }

    var createBarHtml = "";
    if (state.createOpen) {
      createBarHtml =
        '<div class="ws-create-bar">' +
        '  <div class="ws-create-row">' +
        '    <button type="button" class="ws-chip' + (state.createKind === "file" ? " is-active" : "") + '" id="btn-kind-file">' + esc(tr("newFile")) + "</button>" +
        '    <button type="button" class="ws-chip' + (state.createKind === "dir" ? " is-active" : "") + '" id="btn-kind-dir">' + esc(tr("newFolder")) + "</button>" +
        "  </div>" +
        '  <div class="ws-create-row">' +
        '    <input type="text" class="ws-input" id="input-create-name" value="' + esc(state.createName) + '" placeholder="' + esc(tr("namePlaceholder")) + '" />' +
        '    <button type="button" class="ws-btn ws-btn-accent" id="btn-create-confirm">' + esc(tr("confirm")) + "</button>" +
        '    <button type="button" class="ws-btn" id="btn-create-cancel">' + esc(tr("cancel")) + "</button>" +
        "  </div>" +
        "</div>";
    }

    var listHtml = "";
    if (!state.cwd) listHtml = '<div class="ws-empty">' + esc(tr("noWorkspace")) + "</div>";
    else if (state.loadingFiles) listHtml = '<div class="ws-empty">' + esc(tr("loading")) + "</div>";
    else if (state.entries.length === 0) listHtml = '<div class="ws-empty">' + esc(tr("emptyDir")) + "</div>";
    else {
      if (state.sub) {
        listHtml +=
          '<div class="ws-row">' +
          '  <div class="ws-row-main" data-nav-parent="1">' +
          '    <div class="ws-row-title">..</div>' +
          '    <div class="ws-row-meta">' + esc(tr("parentDir")) + "</div>" +
          "  </div>" +
          "</div>";
      }
      for (var j = 0; j < state.entries.length; j += 1) {
        var ent = state.entries[j];
        var isDir = ent.kind === "dir";
        var isConfirming = state.confirmDeletePath === ent.path;
        listHtml +=
          '<div class="ws-row">' +
          '  <span style="display:inline-flex;color:' + (isDir ? "var(--accent)" : "var(--text-secondary)") + '">' + (isDir ? ICON_SVG.folder : ICON_SVG.file) + "</span>" +
          '  <div class="ws-row-main" data-kind="' + esc(ent.kind) + '" data-path="' + esc(ent.path) + '" data-rel="' + esc(ent.relPath || "") + '">' +
          '    <div class="ws-row-title">' + esc(ent.name) + "</div>" +
          '    <div class="ws-row-meta">' + (isDir ? esc(tr("folder")) : esc(formatBytes(ent.size))) + "</div>" +
          "  </div>" +
          '  <div class="ws-row-actions">' +
          '    <button type="button" class="ws-icon-btn" data-cite="' + esc(ent.path) + '" aria-label="' + esc(tr("cite")) + '">' + ICON_SVG.at + "</button>" +
          (state.writable
            ? isConfirming
              ? '<button type="button" class="ws-btn ws-btn-danger" data-del-confirm="' + esc(ent.path) + '">' + esc(tr("confirm")) + "</button>"
              : '<button type="button" class="ws-icon-btn" data-del-ask="' + esc(ent.path) + '" aria-label="' + esc(tr("delete")) + '">' + ICON_SVG.trash + "</button>"
            : "") +
          "  </div>" +
          "</div>";
      }
    }

    pane.innerHTML =
      renderFileTabsStrip() +
      '<div class="ws-toolbar">' +
      '  <input type="text" class="ws-input" id="input-manual-path" value="' + esc(state.manualPathDraft || state.cwd) + '" placeholder="' + esc(tr("pathPlaceholder")) + '" />' +
      '  <button type="button" class="ws-btn" id="btn-path-go">' + esc(tr("go")) + "</button>" +
      (state.writable ? '  <button type="button" class="ws-icon-btn" id="btn-toggle-create" aria-label="' + esc(tr("newFile")) + '">' + ICON_SVG.plus + "</button>" : "") +
      "</div>" +
      '<div class="ws-crumbs" id="ws-crumbs">' + crumbsHtml + "</div>" +
      createBarHtml +
      '<div class="ws-scroll">' + listHtml + "</div>";

    wireFileTabStrip(pane);
    var pathInput = document.getElementById("input-manual-path");
    var goBtn = document.getElementById("btn-path-go");
    var triggerJump = function () { var val = pathInput ? pathInput.value.trim() : ""; if (val) loadFiles(val, ""); };
    if (pathInput) { pathInput.oninput = function (e) { state.manualPathDraft = e.target.value; }; pathInput.onkeydown = function (e) { if (e.key === "Enter") triggerJump(); }; }
    if (goBtn) goBtn.onclick = triggerJump;
    var toggleCreateBtn = document.getElementById("btn-toggle-create");
    if (toggleCreateBtn) toggleCreateBtn.onclick = function () { state.createOpen = !state.createOpen; renderFilesPane(); };
    var kindFile = document.getElementById("btn-kind-file");
    if (kindFile) kindFile.onclick = function () { state.createKind = "file"; renderFilesPane(); };
    var kindDir = document.getElementById("btn-kind-dir");
    if (kindDir) kindDir.onclick = function () { state.createKind = "dir"; renderFilesPane(); };
    var createInput = document.getElementById("input-create-name");
    if (createInput) { createInput.oninput = function (e) { state.createName = e.target.value; }; createInput.onkeydown = function (e) { if (e.key === "Enter") createEntry(); }; }
    var createConfirm = document.getElementById("btn-create-confirm");
    if (createConfirm) createConfirm.onclick = createEntry;
    var createCancel = document.getElementById("btn-create-cancel");
    if (createCancel) createCancel.onclick = function () { state.createOpen = false; state.createName = ""; renderFilesPane(); };
    var crumbs = pane.querySelectorAll(".ws-crumb");
    for (var c = 0; c < crumbs.length; c += 1) crumbs[c].onclick = function () { loadFiles(state.cwd, this.getAttribute("data-sub") || ""); };
    var parentEl = pane.querySelector("[data-nav-parent]");
    if (parentEl) parentEl.onclick = function () { loadFiles(state.cwd, parentRel(state.sub)); };
    var rowMains = pane.querySelectorAll(".ws-row-main[data-path]");
    for (var r = 0; r < rowMains.length; r += 1) {
      rowMains[r].onclick = function () {
        if (this.getAttribute("data-kind") === "dir") loadFiles(state.cwd, this.getAttribute("data-rel") || "");
        else openFile(this.getAttribute("data-path") || "", 0, 0);
      };
    }
    var citeBtns = pane.querySelectorAll("[data-cite]");
    for (var a = 0; a < citeBtns.length; a += 1) {
      citeBtns[a].onclick = function (e) { e.stopPropagation(); var b = bridge(); if (b && typeof b.citeFile === "function") b.citeFile(this.getAttribute("data-cite") || ""); };
    }
    var delAskBtns = pane.querySelectorAll("[data-del-ask]");
    for (var d = 0; d < delAskBtns.length; d += 1) {
      delAskBtns[d].onclick = function (e) { e.stopPropagation(); state.confirmDeletePath = this.getAttribute("data-del-ask") || ""; renderFilesPane(); };
    }
    var delConfBtns = pane.querySelectorAll("[data-del-confirm]");
    for (var dc = 0; dc < delConfBtns.length; dc += 1) {
      delConfBtns[dc].onclick = function (e) { e.stopPropagation(); deleteEntry(this.getAttribute("data-del-confirm") || ""); };
    }
  }

  async function loadGitDiff() {
    if (!state.cwd) { state.gitData = null; renderGitPane(); return; }
    state.loadingGit = true;
    renderGitPane();
    var res = await apiRequest("GET", "/api/ui/workspace/diff?cwd=" + encodeURIComponent(state.cwd), null);
    state.loadingGit = false;
    if (!res.ok || !res.data || res.data.ok === false) { showBanner(resolveErrorText(res, "loadFailed"), "error"); renderGitPane(); return; }
    showBanner("", "");
    state.gitData = res.data;
    state.gitCommitDetail = null;
    renderGitPane();
  }

  async function loadCommitDetail(hash) {
    if (!state.cwd || !hash) return;
    state.loadingCommit = true;
    renderGitPane();
    var res = await apiRequest("GET", "/api/ui/workspace/commit?cwd=" + encodeURIComponent(state.cwd) + "&hash=" + encodeURIComponent(hash), null);
    state.loadingCommit = false;
    if (!res.ok || !res.data || res.data.ok === false) { showBanner(resolveErrorText(res, "loadFailed"), "error"); renderGitPane(); return; }
    var commit = res.data.commit && typeof res.data.commit === "object" ? res.data.commit : res.data;
    state.gitCommitDetail = commit;
    showBanner("", "");
    renderGitPane();
  }

  function renderDiffHtml(diffText) {
    if (!diffText) return "";
    var lines = String(diffText).split(/\r?\n/).slice(0, 600);
    var oldLn = 0;
    var newLn = 0;
    var html = '<div class="ws-diff-block">';
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      var cls = "ws-diff-line";
      var lnStr = "";
      var hm = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hm) { oldLn = Number(hm[1]); newLn = Number(hm[2]); cls += " is-hunk"; }
      else if (line.indexOf("+") === 0 && line.indexOf("+++") !== 0) { cls += " is-add"; lnStr = String(newLn++); }
      else if (line.indexOf("-") === 0 && line.indexOf("---") !== 0) { cls += " is-del"; lnStr = String(oldLn++); }
      else if (line.indexOf("diff --git") === 0 || line.indexOf("+++") === 0 || line.indexOf("---") === 0) { cls += " is-hunk"; }
      else if (oldLn > 0 || newLn > 0) { lnStr = String(newLn++); oldLn += 1; }
      html += '<div class="' + cls + '"><span class="ws-diff-ln">' + esc(lnStr) + "</span>" + esc(line || " ") + "</div>";
    }
    html += "</div>";
    return html;
  }

  function splitDiffByFile(diffText) {
    if (!diffText) return [];
    var parts = String(diffText).split(/(?=^diff --git )/m);
    var out = [];
    for (var i = 0; i < parts.length; i += 1) {
      var chunk = parts[i].trim();
      if (!chunk) continue;
      var m = chunk.match(/^diff --git a\/(.+?) b\/(.+?)$/m);
      out.push({ file: m ? m[2] : ("patch-" + (i + 1)), diff: chunk });
    }
    return out;
  }

  function renderDiffAccordion(diffText, prefix) {
    var sections = splitDiffByFile(diffText);
    if (!sections.length) return "";
    var html = "";
    for (var i = 0; i < sections.length; i += 1) {
      var sec = sections[i];
      var key = prefix + ":" + sec.file;
      var open = state.expandedDiffFiles[key] !== false;
      html +=
        '<div class="ws-diff-acc">' +
        '  <div class="ws-diff-acc-head" data-toggle-diff="' + esc(key) + '">' +
        '    <span style="flex:1;color:var(--text-primary)">' + esc(sec.file) + "</span>" +
        '    <span class="ws-badge">' + (open ? "-" : "+") + "</span>" +
        "  </div>" +
        (open ? renderDiffHtml(sec.diff) : "") +
        "</div>";
    }
    return html;
  }

  function renderGitPane() {
    var pane = document.getElementById("pane-git");
    if (!pane) return;
    if (!state.cwd) { pane.innerHTML = '<div class="ws-empty">' + esc(tr("noWorkspace")) + "</div>"; return; }
    if (state.loadingGit) { pane.innerHTML = '<div class="ws-empty">' + esc(tr("loading")) + "</div>"; return; }
    var g = state.gitData;
    if (!g || !g.isGit) { pane.innerHTML = '<div class="ws-empty">' + esc(tr("notGitRepo")) + "</div>"; return; }
    var sc = g.statusCounts || { staged: 0, unstaged: 0, untracked: 0 };
    var metaHtml =
      '<div class="ws-meta-bar">' +
      '  <span class="ws-badge is-ok">' + esc(g.branch || "HEAD") + (g.headHash ? " · " + esc(g.headHash) : "") + "</span>" +
      '  <span class="ws-badge">' + esc(tr("staged")) + " " + (Number(sc.staged) || 0) + "</span>" +
      '  <span class="ws-badge is-warn">' + esc(tr("unstaged")) + " " + (Number(sc.unstaged) || 0) + "</span>" +
      '  <span class="ws-badge">' + esc(tr("untracked")) + " " + (Number(sc.untracked) || 0) + "</span>" +
      "</div>" +
      '<div class="ws-subtabs">' +
      '  <button type="button" class="ws-chip' + (state.gitSubTab === "changes" ? " is-active" : "") + '" id="git-tab-changes">' + esc(tr("changes")) + "</button>" +
      '  <button type="button" class="ws-chip' + (state.gitSubTab === "commits" ? " is-active" : "") + '" id="git-tab-commits">' + esc(tr("commits")) + "</button>" +
      '  <button type="button" class="ws-chip' + (state.gitSubTab === "branches" ? " is-active" : "") + '" id="git-tab-branches">' + esc(tr("branches")) + "</button>" +
      "</div>";

    var body = '<div class="ws-scroll">';
    if (state.gitSubTab === "branches") {
      var br = g.branches || { local: [], remote: [] };
      var locals = Array.isArray(br.local) ? br.local : [];
      var remotes = Array.isArray(br.remote) ? br.remote : [];
      if (locals.length > 0) {
        body += '<div class="ws-section-title">' + esc(tr("branches")) + " (local)</div>";
        for (var lb = 0; lb < locals.length; lb += 1) {
          var lbName = typeof locals[lb] === "string" ? locals[lb] : (locals[lb].name || "");
          body += '<div class="ws-row"><span class="ws-badge' + (lbName === g.branch ? " is-ok" : "") + '">' + esc(lbName) + "</span></div>";
        }
      }
      if (remotes.length > 0) {
        body += '<div class="ws-section-title">' + esc(tr("branches")) + " (remote)</div>";
        for (var rb = 0; rb < remotes.length; rb += 1) {
          var rbName = typeof remotes[rb] === "string" ? remotes[rb] : (remotes[rb].name || "");
          body += '<div class="ws-row"><span class="ws-badge">' + esc(rbName) + "</span></div>";
        }
      }
      if (locals.length === 0 && remotes.length === 0) {
        body += '<div class="ws-empty">' + esc(g.branch || "HEAD") + "</div>";
      }
    } else if (state.gitSubTab === "changes") {
      if (Array.isArray(g.files) && g.files.length > 0) {
        for (var i = 0; i < g.files.length; i += 1) {
          var f = g.files[i];
          body +=
            '<div class="ws-row" data-open-git-file="' + esc(f.path || "") + '">' +
            '  <span class="ws-badge">' + esc(f.code) + "</span>" +
            '  <div class="ws-row-main"><div class="ws-row-title">' + esc(f.path) + "</div></div>" +
            "</div>";
        }
      }
      if (g.staged) body += '<div class="ws-section-title">' + esc(tr("staged")) + "</div>" + renderDiffAccordion(g.staged, "st");
      if (g.unstaged) body += '<div class="ws-section-title">' + esc(tr("unstaged")) + "</div>" + renderDiffAccordion(g.unstaged, "un");
      if (!g.staged && !g.unstaged && (!g.files || !g.files.length)) body += '<div class="ws-empty">' + esc(tr("diffClean")) + "</div>";
    } else if (state.loadingCommit) {
      body += '<div class="ws-empty">' + esc(tr("commitLoading")) + "</div>";
    } else if (state.gitCommitDetail) {
      var cd = state.gitCommitDetail;
      body +=
        '<div class="ws-row">' +
        '  <div class="ws-row-main"><div class="ws-row-title">' + esc(cd.shortHash || "") + " " + esc(cd.subject || "") + '</div><div class="ws-row-meta">' + esc(cd.author || "") + "</div></div>" +
        '  <button type="button" class="ws-btn" id="btn-commit-close">' + esc(tr("close")) + "</button>" +
        "</div>";
      if (cd.body) body += '<div class="ws-commit-body">' + esc(cd.body) + "</div>";
      if (Array.isArray(cd.files) && cd.files.length > 0) {
        for (var cf = 0; cf < cd.files.length; cf += 1) {
          var cfile = cd.files[cf];
          var cStat =
            cfile.insertions != null || cfile.deletions != null
              ? " · +" + (Number(cfile.insertions) || 0) + "/-" + (Number(cfile.deletions) || 0)
              : "";
          body += '<div class="ws-row" data-commit-file="' + esc(cfile.path || "") + '"><span class="ws-badge">' + esc(cfile.status || "M") + '</span><div class="ws-row-main"><div class="ws-row-title">' + esc(cfile.path || "") + '</div>' + (cStat ? '<div class="ws-row-meta">' + esc(cStat.slice(3)) + "</div>" : "") + "</div></div>";
        }
      }
      if (cd.diff) body += renderDiffAccordion(cd.diff, "cm");
    } else if (Array.isArray(g.commits) && g.commits.length > 0) {
      for (var c = 0; c < g.commits.length; c += 1) {
        var cm = g.commits[c];
        body +=
          '<div class="ws-row" data-commit-hash="' + esc(cm.hash) + '">' +
          '  <span class="ws-badge">' + esc(cm.shortHash) + "</span>" +
          '  <div class="ws-row-main"><div class="ws-row-title">' + esc(cm.subject) + '</div><div class="ws-row-meta">' + esc(cm.author) + " · +" + (Number(cm.insertions) || 0) + "/-" + (Number(cm.deletions) || 0) + "</div></div>" +
          "</div>";
      }
    }
    body += "</div>";
    pane.innerHTML = metaHtml + body;

    var tabCh = document.getElementById("git-tab-changes");
    if (tabCh) tabCh.onclick = function () { state.gitSubTab = "changes"; renderGitPane(); };
    var tabCm = document.getElementById("git-tab-commits");
    if (tabCm) tabCm.onclick = function () { state.gitSubTab = "commits"; renderGitPane(); };
    var tabBr = document.getElementById("git-tab-branches");
    if (tabBr) tabBr.onclick = function () { state.gitSubTab = "branches"; renderGitPane(); };
    var closeCommit = document.getElementById("btn-commit-close");
    if (closeCommit) closeCommit.onclick = function () { state.gitCommitDetail = null; renderGitPane(); };
    var accHeads = pane.querySelectorAll("[data-toggle-diff]");
    for (var ah = 0; ah < accHeads.length; ah += 1) {
      accHeads[ah].onclick = function () {
        var k = this.getAttribute("data-toggle-diff") || "";
        state.expandedDiffFiles[k] = state.expandedDiffFiles[k] === false ? true : false;
        renderGitPane();
      };
    }
    var commitRows = pane.querySelectorAll("[data-commit-hash]");
    for (var k = 0; k < commitRows.length; k += 1) commitRows[k].onclick = function () { loadCommitDetail(this.getAttribute("data-commit-hash") || ""); };
    var fileJumpRows = pane.querySelectorAll("[data-commit-file],[data-open-git-file]");
    for (var jf = 0; jf < fileJumpRows.length; jf += 1) {
      fileJumpRows[jf].onclick = function () {
        var rel = this.getAttribute("data-commit-file") || this.getAttribute("data-open-git-file") || "";
        if (!rel || !state.cwd) return;
        state.activeTab = "files";
        applyStaticChrome();
        syncShellPolling();
        openFile(joinWorkspacePath(state.cwd, rel), 0, 0);
      };
    }
  }

  async function loadShellList() {
    state.loadingShell = true;
    var res = await apiRequest("GET", "/api/ui/shell/list", null);
    state.loadingShell = false;
    if (!res.ok || !res.data) { showBanner(resolveErrorText(res, "loadFailed"), "error"); renderShellPane(); return; }
    state.shells = Array.isArray(res.data.shells) ? res.data.shells : [];
    if (state.shells.length > 0 && !state.shells.some(function (s) { return s.id === state.activeShellId; })) {
      state.activeShellId = state.shells[0].id;
      state.shellSeq = 0;
      state.shellOutput = "";
    }
    if (state.shells.length === 0) { state.activeShellId = ""; state.shellOutput = ""; state.shellSeq = 0; }
    renderShellPane();
    if (state.activeShellId) await pollShellOutput();
    syncShellPolling();
  }

  async function openNewShell() {
    var res = await apiRequest("POST", "/api/ui/shell/open", { cwd: state.cwd || "" });
    if (!res.ok || !res.data || !res.data.shell) { showBanner(resolveErrorText(res, "shellFailed"), "error"); return; }
    state.activeShellId = res.data.shell.id;
    state.shellSeq = 0;
    state.shellOutput = "";
    await loadShellList();
  }

  async function pollShellOutput() {
    if (!state.activeShellId) return;
    var reqShellId = state.activeShellId;
    var res = await apiRequest("GET", "/api/ui/shell/output?id=" + encodeURIComponent(reqShellId) + "&since=" + state.shellSeq, null);
    if (!res.ok || !res.data || reqShellId !== state.activeShellId) return;
    var appended = "";
    var maxSeq = state.shellSeq;
    if (Array.isArray(res.data.chunks)) {
      for (var i = 0; i < res.data.chunks.length; i += 1) {
        var ch = res.data.chunks[i];
        if (!ch || typeof ch.data !== "string") continue;
        var seq = Number(ch.seq);
        if (Number.isFinite(seq) && seq <= state.shellSeq) continue;
        appended += ch.data;
        if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
      }
    } else if (typeof res.data.output === "string" && res.data.output.length > 0) {
      appended = res.data.output;
    }
    if (appended.length > 0) {
      state.shellOutput += appended;
      if (state.shellOutput.length > 120000) state.shellOutput = state.shellOutput.slice(-120000);
      var pre = document.getElementById("ws-term-output");
      if (pre) { pre.innerHTML = renderAnsiHtml(state.shellOutput); pre.scrollTop = pre.scrollHeight; }
    }
    if (typeof res.data.latestSeq === "number" && res.data.latestSeq > maxSeq) maxSeq = res.data.latestSeq;
    else if (typeof res.data.nextSince === "number" && res.data.nextSince > maxSeq) maxSeq = res.data.nextSince;
    state.shellSeq = maxSeq;
  }

  async function sendShellInput() {
    if (!state.activeShellId) return;
    var cmd = state.shellCommandDraft;
    state.shellCommandDraft = "";
    var inp = document.getElementById("input-shell-cmd");
    if (inp) inp.value = "";
    await apiRequest("POST", "/api/ui/shell/input", { id: state.activeShellId, data: cmd + "\n", echo: true });
    await pollShellOutput();
  }

  async function interruptShell() { if (!state.activeShellId) return; await apiRequest("POST", "/api/ui/shell/interrupt", { id: state.activeShellId }); await pollShellOutput(); }
  async function clearShell() { if (!state.activeShellId) return; await apiRequest("POST", "/api/ui/shell/clear", { id: state.activeShellId }); state.shellOutput = ""; state.shellSeq = 0; renderShellPane(); }
  async function closeShell(id) {
    if (!id) return;
    await apiRequest("POST", "/api/ui/shell/close", { id: id });
    if (state.activeShellId === id) { state.activeShellId = ""; state.shellOutput = ""; state.shellSeq = 0; }
    await loadShellList();
  }

  function renderShellPane() {
    var pane = document.getElementById("pane-shell");
    if (!pane) return;
    var chips = '<button type="button" class="ws-chip" id="btn-shell-new">' + ICON_SVG.plus + " " + esc(tr("newShell")) + "</button>";
    for (var i = 0; i < state.shells.length; i += 1) {
      var s = state.shells[i];
      chips += '<button type="button" class="ws-chip' + (s.id === state.activeShellId ? " is-active" : "") + '" data-shell-id="' + esc(s.id) + '">' + esc(s.title || s.id.slice(0, 8)) + "</button>";
    }
    if (!state.activeShellId) pane.innerHTML = '<div class="ws-chip-row">' + chips + '</div><div class="ws-empty">' + esc(tr("noShell")) + "</div>";
    else {
      pane.innerHTML =
        '<div class="ws-chip-row">' + chips + "</div>" +
        '<pre class="ws-term" id="ws-term-output">' + renderAnsiHtml(state.shellOutput) + "</pre>" +
        '<div class="ws-shell-actions">' +
        '  <button type="button" class="ws-btn" id="btn-shell-ctrlc">^C</button>' +
        '  <button type="button" class="ws-btn" id="btn-shell-clear">' + esc(tr("clear")) + "</button>" +
        '  <span style="flex:1"></span>' +
        '  <button type="button" class="ws-icon-btn" id="btn-shell-close" aria-label="' + esc(tr("close")) + '">' + ICON_SVG.trash + "</button>" +
        "</div>" +
        '<div class="ws-toolbar">' +
        '  <input type="text" class="ws-input" id="input-shell-cmd" value="' + esc(state.shellCommandDraft) + '" placeholder="' + esc(tr("shellPlaceholder")) + '" />' +
        '  <button type="button" class="ws-btn ws-btn-accent" id="btn-shell-send">' + esc(tr("run")) + "</button>" +
        "</div>";
    }
    var newBtn = document.getElementById("btn-shell-new");
    if (newBtn) newBtn.onclick = openNewShell;
    var tabBtns = pane.querySelectorAll("[data-shell-id]");
    for (var t = 0; t < tabBtns.length; t += 1) {
      tabBtns[t].onclick = function () { state.activeShellId = this.getAttribute("data-shell-id") || ""; state.shellSeq = 0; state.shellOutput = ""; renderShellPane(); pollShellOutput(); syncShellPolling(); };
    }
    var cmdInput = document.getElementById("input-shell-cmd");
    if (cmdInput) { cmdInput.oninput = function (e) { state.shellCommandDraft = e.target.value; }; cmdInput.onkeydown = function (e) { if (e.key === "Enter") sendShellInput(); }; }
    var sendBtn = document.getElementById("btn-shell-send");
    if (sendBtn) sendBtn.onclick = sendShellInput;
    var ctrlcBtn = document.getElementById("btn-shell-ctrlc");
    if (ctrlcBtn) ctrlcBtn.onclick = interruptShell;
    var clearBtn = document.getElementById("btn-shell-clear");
    if (clearBtn) clearBtn.onclick = clearShell;
    var closeBtn = document.getElementById("btn-shell-close");
    if (closeBtn) closeBtn.onclick = function () { closeShell(state.activeShellId); };
    var pre = document.getElementById("ws-term-output");
    if (pre) pre.scrollTop = pre.scrollHeight;
  }

  function renderSubagentsPane() {
    var pane = document.getElementById("pane-subagents");
    if (!pane) return;
    var parentHtml = state.parentSessionId
      ? '<div class="ws-parent-bar" data-open-sub="' + esc(state.parentSessionId) + '"><span>&lt; ' + esc(state.parentTitle || state.parentSessionId) + "</span></div>"
      : "";
    if (!Array.isArray(state.subagents) || state.subagents.length === 0) {
      pane.innerHTML = parentHtml + '<div class="ws-empty">' + esc(tr("noSubagents")) + "</div>";
    } else {
      var html = parentHtml + '<div class="ws-scroll">';
      for (var i = 0; i < state.subagents.length; i += 1) {
        var sa = state.subagents[i];
        var sid = sa.conversationId || sa.id || "";
        var st = sa.status || "";
        var eng = String(sa.engine || "").trim().toLowerCase();
        var rawIconSvg = eng && state.engineIcons && typeof state.engineIcons[eng] === "string" ? state.engineIcons[eng] : "";
        var safeIconSvg = rawIconSvg && rawIconSvg.trim().indexOf("<svg") === 0 && !/<script|on[a-z]+\s*=/i.test(rawIconSvg)
          ? rawIconSvg
          : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"></polyline><line x1="12" y1="19" x2="20" y2="19"></line></svg>';
        var badgeCls = st === "running" ? "is-ok" : st === "waiting" ? "is-warn" : st === "error" || st === "failed" ? "is-err" : "";
        html +=
          '<div class="ws-row">' +
          '  <span class="ws-badge" style="display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:3px;flex-shrink:0;" aria-hidden="true">' + safeIconSvg + "</span>" +
          '  <div class="ws-row-main" data-open-sub="' + esc(sid) + '"><div class="ws-row-title">' + esc(sa.title || sa.role || sid) + '</div><div class="ws-row-meta">' + esc([sa.engine || eng, sa.role].filter(Boolean).join(" · ")) + "</div></div>" +
          '  <span class="ws-badge ' + badgeCls + '">' + esc(statusLabel(st)) + "</span>" +
          '  <button type="button" class="ws-btn ws-btn-accent" data-followup-sub="' + esc(sid) + '">' + esc(tr("open")) + "</button>" +
          "</div>";
      }
      html += "</div>";
      pane.innerHTML = html;
    }
    var openBtns = pane.querySelectorAll("[data-open-sub],[data-followup-sub]");
    for (var j = 0; j < openBtns.length; j += 1) {
      openBtns[j].onclick = function () {
        var targetId = this.getAttribute("data-open-sub") || this.getAttribute("data-followup-sub") || "";
        var b = bridge();
        if (b && typeof b.openSubagent === "function" && targetId) b.openSubagent(targetId);
      };
    }
  }

  function refreshActiveTab() {
    if (state.activeTab === "files") loadFiles(state.cwd, state.sub);
    else if (state.activeTab === "git") loadGitDiff();
    else if (state.activeTab === "shell") loadShellList();
    else if (state.activeTab === "subagents") renderSubagentsPane();
  }

  function stopShellPolling() {
    if (state.shellTimer) {
      clearInterval(state.shellTimer);
      state.shellTimer = null;
    }
  }

  function switchTab(tab) {
    if (tab === "browser") {
      stopShellPolling();
      var b = bridge();
      if (b && typeof b.switchHostTab === "function") b.switchHostTab("browser");
      return;
    }
    if (tab !== "files" && tab !== "git" && tab !== "shell" && tab !== "subagents") return;
    state.activeTab = tab;
    var br = bridge();
    if (br && typeof br.switchHostTab === "function") br.switchHostTab(tab);
    applyStaticChrome();
    syncShellPolling();
    refreshActiveTab();
  }

  window.__LMCP_APPLY_COPY__ = function (copyDict) {
    if (copyDict && typeof copyDict === "object") state.copy = copyDict;
    applyStaticChrome();
    renderFilesPane();
    renderGitPane();
    renderShellPane();
    renderSubagentsPane();
  };

  window.__LMCP_APPLY_CONTEXT__ = function (ctx) {
    if (!ctx || typeof ctx !== "object") return;
    if (ctx.reset === true) {
      state.cwd = "";
      state.sub = "";
      state.manualPathDraft = "";
      state.entries = [];
      state.openFiles = [];
      state.openFilePath = "";
      state.gitData = null;
      state.gitCommitDetail = null;
      state.loadingCommit = false;
      state.shells = [];
      state.activeShellId = "";
      state.shellOutput = "";
      state.shellSeq = 0;
      state.subagents = [];
      state.parentSessionId = "";
      state.parentTitle = "";
      showBanner("", "");
    }
    var cwdChanged = typeof ctx.cwd === "string" && ctx.cwd !== state.cwd;
    if (typeof ctx.theme === "string") state.theme = ctx.theme === "light" ? "light" : "dark";
    if (typeof ctx.visible === "boolean") state.visible = ctx.visible;
    if (typeof ctx.maximized === "boolean") state.maximized = ctx.maximized;
    if (typeof ctx.cwd === "string") {
      state.cwd = ctx.cwd;
      if (cwdChanged) {
        state.sub = "";
        state.openFiles = [];
        state.openFilePath = "";
        state.manualPathDraft = ctx.cwd;
        state.gitData = null;
        state.gitCommitDetail = null;
        state.loadingCommit = false;
      }
    }
    if (Array.isArray(ctx.subagents)) state.subagents = ctx.subagents;
    if (ctx.engineIcons && typeof ctx.engineIcons === "object") state.engineIcons = ctx.engineIcons;
    if (typeof ctx.parentSessionId === "string") state.parentSessionId = ctx.parentSessionId;
    if (typeof ctx.parentTitle === "string") state.parentTitle = ctx.parentTitle;
    if (ctx.copy && typeof ctx.copy === "object") state.copy = ctx.copy;
    if (ctx.activeTab === "browser") {
      stopShellPolling();
    } else if (typeof ctx.activeTab === "string" && (ctx.activeTab === "files" || ctx.activeTab === "git" || ctx.activeTab === "shell" || ctx.activeTab === "subagents")) {
      state.activeTab = ctx.activeTab;
    }
    applyStaticChrome();
    if (ctx.activeTab === "browser") stopShellPolling();
    else syncShellPolling();
    if (state.visible && typeof ctx.openFilePath === "string" && ctx.openFilePath) {
      state.activeTab = "files";
      applyStaticChrome();
      openFile(ctx.openFilePath, Number(ctx.openFileLine || 0), 0);
    } else if (state.visible && (cwdChanged || (state.activeTab === "files" && state.entries.length === 0) || (state.activeTab === "git" && !state.gitData))) {
      refreshActiveTab();
    } else {
      renderFilesPane();
      renderGitPane();
      renderShellPane();
      renderSubagentsPane();
    }
  };

  function init() {
    applyStaticChrome();
    var tabBtns = document.querySelectorAll(".ws-tab");
    for (var i = 0; i < tabBtns.length; i += 1) tabBtns[i].onclick = function () { switchTab(this.getAttribute("data-tab") || "files"); };
    var maxBtn = document.getElementById("btn-maximize");
    if (maxBtn) maxBtn.onclick = function () { var b = bridge(); if (b && typeof b.toggleMaximize === "function") b.toggleMaximize(); };
    var refreshBtn = document.getElementById("btn-refresh");
    if (refreshBtn) refreshBtn.onclick = refreshActiveTab;
    var closeBtn = document.getElementById("btn-close");
    if (closeBtn) closeBtn.onclick = function () { var b = bridge(); if (b && typeof b.closeDrawer === "function") b.closeDrawer(); };
    renderFilesPane();
    renderGitPane();
    renderShellPane();
    renderSubagentsPane();
    var b = bridge();
    if (b && typeof b.notifyReady === "function") b.notifyReady();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
