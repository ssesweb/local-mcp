import { buildRemoteSessionUrl } from "../core/remote-links.js";

const DEFAULT_SESSION_READ_LIMIT = 12;
const MAX_SESSION_READ_LIMIT = 100;
const DEFAULT_MAX_TOTAL_CHARS = 14000;
const DEFAULT_MAX_MESSAGE_CHARS = 2400;

const ENGINE_ALIASES = new Map([
  ["ag", "antigravity"],
  ["antigravity", "antigravity"],
  ["cc", "claude"],
  ["claude", "claude"],
  ["claude-code", "claude"],
  ["cx", "codex"],
  ["codex", "codex"],
  ["oc", "opencode"],
  ["opencode", "opencode"],
  ["db", "doubao"],
  ["doubao", "doubao"],
  ["zb", "zcode"],
  ["zcode", "zcode"],
  ["wb", "workbuddy"],
  ["workbuddy", "workbuddy"],
  ["fd", "factory-droid"],
  ["factory", "factory-droid"],
  ["factory-droid", "factory-droid"],
  ["droid", "factory-droid"],
  ["gm", "gemini"],
  ["gemini", "gemini"],
  ["dsh", "dsh"],
  ["pi", "pi"],
  ["cursor", "cursor"],
  ["accio", "accio"],
  ["hermes", "hermes"],
  ["openclaw", "openclaw"],
]);

export function normalizeSessionReadEngine(raw) {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return "";
  return ENGINE_ALIASES.get(clean) || clean;
}

function safeDecodeURIComponent(value) {
  const raw = String(value || "");
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseRemoteChatPath(pathname) {
  const cleanPath = String(pathname || "").replace(/\/+$/, "");
  // Format 1: /remote/chat/<deviceId>/<engine>/session/<sessionId>
  const withDevice = cleanPath.match(/\/remote\/chat\/([^/]+)\/([^/]+)\/session\/([^/]+)$/i);
  if (withDevice) {
    const deviceId = safeDecodeURIComponent(withDevice[1]).trim();
    const engine = normalizeSessionReadEngine(safeDecodeURIComponent(withDevice[2]));
    const sessionId = safeDecodeURIComponent(withDevice[3]).trim();
    if (engine && sessionId) {
      return { deviceId, engine, sessionId };
    }
  }
  // Format 2: /remote/chat/<engine>/session/<sessionId>
  const withoutDevice = cleanPath.match(/\/remote\/chat\/([^/]+)\/session\/([^/]+)$/i);
  if (withoutDevice) {
    const engine = normalizeSessionReadEngine(safeDecodeURIComponent(withoutDevice[1]));
    const sessionId = safeDecodeURIComponent(withoutDevice[2]).trim();
    if (engine && sessionId) {
      return { deviceId: "", engine, sessionId };
    }
  }
  return null;
}

export function parseSessionReadRef(rawRef, { fallbackEngine = "" } = {}) {
  const fallbackEng = normalizeSessionReadEngine(fallbackEngine);
  const raw = String(rawRef || "").trim();
  if (!raw) {
    return {
      raw: "",
      kind: "empty",
      deviceId: "",
      engine: fallbackEng,
      sessionId: "",
      sessionKey: "",
    };
  }

  // 1. Deep links: localmcp://open?url=... or https://.../remote/chat/<dev>/<engine>/session/<sid>
  let urlCandidate = raw;
  if (/^localmcp:\/\//i.test(urlCandidate)) {
    try {
      const outer = new URL(urlCandidate);
      const innerUrl = outer.searchParams.get("url") || "";
      if (innerUrl) {
        urlCandidate = safeDecodeURIComponent(innerUrl).trim();
      } else {
        const directMatch = parseRemoteChatPath(outer.pathname);
        if (directMatch) {
          return {
            raw,
            kind: "deep_link",
            deviceId: directMatch.deviceId,
            engine: directMatch.engine || fallbackEng,
            sessionId: directMatch.sessionId,
            sessionKey: `${directMatch.engine || fallbackEng}:${directMatch.sessionId}`,
          };
        }
      }
    } catch {
      // fall through
    }
  }

  if (/^https?:\/\//i.test(urlCandidate) || urlCandidate.startsWith("/remote/chat/")) {
    try {
      const parsedUrl = urlCandidate.startsWith("/")
        ? new URL(urlCandidate, "https://localmcp.invalid")
        : new URL(urlCandidate);
      const nestedUrl = parsedUrl.searchParams.get("url");
      const targetPath = nestedUrl
        ? (() => {
            try {
              return new URL(safeDecodeURIComponent(nestedUrl)).pathname;
            } catch {
              return parsedUrl.pathname;
            }
          })()
        : parsedUrl.pathname;
      const matched = parseRemoteChatPath(targetPath);
      if (matched) {
        const engine = matched.engine || fallbackEng;
        return {
          raw,
          kind: "deep_link",
          deviceId: matched.deviceId,
          engine,
          sessionId: matched.sessionId,
          sessionKey: engine ? `${engine}:${matched.sessionId}` : matched.sessionId,
        };
      }
    } catch {
      // fall through
    }
  }

  // 2. Qualified <engine>:<sessionId> (avoid matching URLs or room:// anchors)
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    const colonIdx = raw.indexOf(":");
    if (colonIdx > 0 && colonIdx < raw.length - 1) {
      const left = raw.slice(0, colonIdx).trim();
      const right = raw.slice(colonIdx + 1).trim();
      if (/^[a-z0-9_-]{2,24}$/i.test(left) && right) {
        const engine = normalizeSessionReadEngine(left);
        return {
          raw,
          kind: "qualified",
          deviceId: "",
          engine,
          sessionId: right,
          sessionKey: `${engine}:${right}`,
        };
      }
    }
  }

  // 3. Bare UUID / session ID / prefix
  return {
    raw,
    kind: "bare",
    deviceId: "",
    engine: fallbackEng,
    sessionId: raw,
    sessionKey: fallbackEng ? `${fallbackEng}:${raw}` : "",
  };
}

export function isSessionDeepLinkRef(raw) {
  const s = String(raw || "").trim();
  if (!s) return false;
  return /^localmcp:\/\//i.test(s) || /\/remote\/chat\//i.test(s);
}

function parseBeforeCursor(anchor) {
  const raw = String(anchor || "").trim();
  if (!raw) return 0;
  const prefixed = raw.match(/^(?:before|cursor|seq)\s*[:=]\s*(\d+)$/i);
  if (prefixed) {
    const n = Number.parseInt(prefixed[1], 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  if (/^\d+$/.test(raw)) {
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  return 0;
}

function normalizeMessageText(raw, maxLen) {
  const clean = String(raw || "").replace(/\r\n/g, "\n").trim();
  if (!clean) return { text: "", truncated: false };
  if (clean.length <= maxLen) return { text: clean, truncated: false };
  const keep = Math.max(80, maxLen - 24);
  return {
    text: `${clean.slice(0, keep).trimEnd()}\n...[truncated ${clean.length - keep} chars]`,
    truncated: true,
  };
}

function extractRawDialogueEntries(session) {
  const entries = [];
  const timeline = Array.isArray(session?.timeline) ? session.timeline : [];
  if (timeline.length > 0) {
    for (let i = 0; i < timeline.length; i += 1) {
      const item = timeline[i];
      if (!item || typeof item !== "object") continue;
      const kind = String(item.kind || item.role || "").trim().toLowerCase();
      if (kind !== "user" && kind !== "assistant") continue;
      const rawText = String(item.text ?? item.content ?? "").trim();
      if (!rawText) continue;
      const seqNum = Number(item.seq);
      entries.push({
        seq: Number.isFinite(seqNum) && seqNum > 0 ? seqNum : i + 1,
        role: kind,
        rawText,
        time: item.time || item.timestamp || "",
      });
    }
    return entries;
  }

  const turns = Array.isArray(session?.turns) ? session.turns : [];
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    if (!turn || typeof turn !== "object") continue;
    const role = String(turn.role || turn.kind || "").trim().toLowerCase();
    if (role !== "user" && role !== "assistant") continue;
    const rawText = String(turn.text ?? turn.content ?? "").trim();
    if (!rawText) continue;
    const seqNum = Number(turn.seq);
    entries.push({
      seq: Number.isFinite(seqNum) && seqNum > 0 ? seqNum : i + 1,
      role,
      rawText,
      time: turn.time || turn.timestamp || "",
    });
  }
  return entries;
}

export function extractCleanSessionMessages(
  session,
  {
    limit = DEFAULT_SESSION_READ_LIMIT,
    maxChars = DEFAULT_MAX_TOTAL_CHARS,
    maxMessageChars = DEFAULT_MAX_MESSAGE_CHARS,
  } = {}
) {
  const safeLimit = Math.max(1, Math.min(MAX_SESSION_READ_LIMIT, Number(limit) || DEFAULT_SESSION_READ_LIMIT));
  const safeMaxChars = Math.max(1000, Math.min(32000, Number(maxChars) || DEFAULT_MAX_TOTAL_CHARS));
  const safeMaxMsgChars = Math.max(200, Math.min(safeMaxChars, Number(maxMessageChars) || DEFAULT_MAX_MESSAGE_CHARS));

  const allDialogue = extractRawDialogueEntries(session);
  const sliced = allDialogue.length > safeLimit ? allDialogue.slice(-safeLimit) : allDialogue;
  const trimmedByLimit = allDialogue.length > sliced.length;

  const chosenReverse = [];
  let usedChars = 0;
  let budgetTruncated = false;

  for (let i = sliced.length - 1; i >= 0; i -= 1) {
    const item = sliced[i];
    const remaining = safeMaxChars - usedChars;
    if (chosenReverse.length > 0 && remaining < 120) {
      budgetTruncated = true;
      break;
    }
    const perItemCap = chosenReverse.length === 0 ? Math.min(safeMaxMsgChars, safeMaxChars) : Math.min(safeMaxMsgChars, remaining);
    const { text, truncated } = normalizeMessageText(item.rawText, perItemCap);
    if (!text) continue;
    usedChars += text.length;
    chosenReverse.push({
      seq: item.seq,
      role: item.role,
      text,
      ...(item.time ? { time: item.time } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
  }

  const messages = chosenReverse.reverse();
  const droppedFromSlice = sliced.length - messages.length;
  const pageHasOlder = Boolean(session?.hasOlder || session?.hasMore);
  const hasMore = pageHasOlder || trimmedByLimit || droppedFromSlice > 0;
  const firstSeq = messages.length > 0 ? Number(messages[0].seq) || 0 : 0;
  const pageTotal = Number(session?.totalItems ?? session?.totalTurns ?? 0) || 0;
  const totalMessages = Math.max(allDialogue.length, pageTotal > 0 ? allDialogue.length : 0);

  return {
    messages,
    returnedMessages: messages.length,
    totalMessages,
    hasMore,
    nextBefore: hasMore && firstSeq > 1 ? firstSeq : 0,
    budgetTruncated,
  };
}

function matchCandidateSessions(candidates, { engine = "", sessionId = "" }) {
  const cleanEng = normalizeSessionReadEngine(engine);
  const cleanSid = String(sessionId || "").trim().toLowerCase();
  if (!cleanSid) return [];
  const exact = [];
  const prefix = [];
  for (const s of candidates) {
    if (!s || typeof s !== "object") continue;
    const sEng = normalizeSessionReadEngine(s.engine || "");
    const sId = String(s.sessionId || "").trim();
    const sKey = String(s.id || (sEng && sId ? `${sEng}:${sId}` : "")).trim();
    if (!sId && !sKey) continue;
    if (cleanEng && sEng && sEng !== cleanEng) continue;
    const sidLow = sId.toLowerCase();
    const keyLow = sKey.toLowerCase();
    if (sidLow === cleanSid || keyLow === cleanSid || (cleanEng && keyLow === `${cleanEng}:${cleanSid}`)) {
      exact.push({ engine: sEng, sessionId: sId, id: sKey, title: s.title || "", cwd: s.cwd || "" });
    } else if (sidLow.startsWith(cleanSid) || keyLow.startsWith(cleanSid)) {
      prefix.push({ engine: sEng, sessionId: sId, id: sKey, title: s.title || "", cwd: s.cwd || "" });
    }
  }
  return exact.length > 0 ? exact : prefix;
}

export async function resolveAndReadSession({
  target = "",
  engine = "",
  limit = DEFAULT_SESSION_READ_LIMIT,
  anchor = "",
  maxChars = DEFAULT_MAX_TOTAL_CHARS,
  agentHub = null,
  getSessionController = null,
  config = null,
  authContext = null,
} = {}) {
  const rawTarget = String(target || "").trim();
  const rawAnchor = String(anchor || "").trim();
  const beforeFromAnchor = parseBeforeCursor(rawAnchor);
  const refInput = rawTarget || (!beforeFromAnchor ? rawAnchor : "");
  const parsed = parseSessionReadRef(refInput, { fallbackEngine: engine });

  if (!parsed.sessionId) {
    return {
      ok: false,
      action: "session_read",
      error: "MISSING_SESSION_TARGET",
      message: "Provide to_agent as <engine>:<sessionId>, a session UUID/prefix, or a Remote Workbench session URL.",
      nextStep: "Run agent_list(include_sessions=true) to find the target session, then call agent_notify(action='session_read', to_agent='<engine>:<sessionId>').",
    };
  }

  const safeLimit = Math.max(1, Math.min(MAX_SESSION_READ_LIMIT, Number(limit) || DEFAULT_SESSION_READ_LIMIT));
  const detailFetchLimit = Math.min(200, Math.max(safeLimit * 4, 48));

  const sessionCtl = typeof getSessionController === "function" ? await getSessionController() : null;
  if (!sessionCtl || typeof sessionCtl.getSessionDetail !== "function") {
    return {
      ok: false,
      action: "session_read",
      error: "SESSION_READER_UNAVAILABLE",
      message: "Session reader is unavailable on this instance.",
      nextStep: "Retry after the local session controller initializes, or call agent_list(include_sessions=true).",
    };
  }

  let resolvedKey = parsed.engine && parsed.sessionId ? `${parsed.engine}:${parsed.sessionId}` : "";
  let detailRes = null;

  // Fast path: direct load when engine + sessionId are known
  if (resolvedKey) {
    try {
      const direct = sessionCtl.getSessionDetail(resolvedKey, {
        before: beforeFromAnchor,
        limit: detailFetchLimit,
        includeStepDetails: false,
      });
      if (direct?.session) {
        detailRes = direct;
      }
    } catch {
      // fall through to fuzzy/prefix lookup
    }
  }

  // Fallback path: resolve bare UUID or short prefix via sessionController list / agentHub discovery
  if (!detailRes?.session) {
    const candidatePool = [];
    const seenKeys = new Set();
    const pushCandidates = (list) => {
      for (const item of Array.isArray(list) ? list : []) {
        if (!item || typeof item !== "object") continue;
        const k = String(item.id || (item.engine && item.sessionId ? `${item.engine}:${item.sessionId}` : "")).trim();
        if (!k || seenKeys.has(k)) continue;
        seenKeys.add(k);
        candidatePool.push(item);
      }
    };

    try {
      if (typeof sessionCtl.listSessions === "function") {
        const listed = sessionCtl.listSessions({
          engine: parsed.engine || "",
          view: "all",
          limit: 400,
        });
        pushCandidates(listed?.sessions);
      }
    } catch {
      // ignore
    }

    if (candidatePool.length === 0 && agentHub && typeof agentHub.listAgents === "function") {
      try {
        const listed = await agentHub.listAgents({
          include_sessions: true,
          engine: parsed.engine || undefined,
          limit: 30,
        });
        pushCandidates(listed?.discoveredSessions || listed?.sessions);
      } catch {
        // ignore
      }
    }

    const matches = matchCandidateSessions(candidatePool, {
      engine: parsed.engine,
      sessionId: parsed.sessionId,
    });

    if (matches.length > 1) {
      return {
        ok: false,
        action: "session_read",
        error: "AMBIGUOUS_SESSION",
        target: refInput,
        candidates: matches.slice(0, 8),
        nextStep: "Pass the full <engine>:<sessionId> from candidates to read a specific session.",
      };
    }

    if (matches.length === 1) {
      resolvedKey = matches[0].id;
      try {
        detailRes = sessionCtl.getSessionDetail(resolvedKey, {
          before: beforeFromAnchor,
          limit: detailFetchLimit,
          includeStepDetails: false,
        });
      } catch {
        detailRes = null;
      }
    }
  }

  const session = detailRes?.session || null;
  if (!session) {
    return {
      ok: false,
      action: "session_read",
      error: "SESSION_NOT_FOUND",
      target: refInput,
      ...(parsed.engine ? { engine: parsed.engine } : {}),
      nextStep: "Run agent_list(include_sessions=true) to inspect active/recent sessions and pass the full <engine>:<sessionId> or Remote Workbench session URL.",
    };
  }

  const extracted = extractCleanSessionMessages(session, {
    limit: safeLimit,
    maxChars,
  });

  const resolvedEngine = normalizeSessionReadEngine(session.engine || parsed.engine || "");
  const resolvedSid = String(session.sessionId || parsed.sessionId || "").trim();
  const finalKey = String(session.id || (resolvedEngine && resolvedSid ? `${resolvedEngine}:${resolvedSid}` : resolvedKey)).trim();

  let sessionUrl = "";
  if (config && resolvedEngine && resolvedSid) {
    try {
      sessionUrl = buildRemoteSessionUrl({ config, authContext, engine: resolvedEngine, sessionId: resolvedSid });
    } catch {
      sessionUrl = "";
    }
  }

  return {
    ok: true,
    action: "session_read",
    session: {
      id: finalKey,
      engine: resolvedEngine,
      sessionId: resolvedSid,
      title: String(session.title || "").trim(),
      cwd: String(session.cwd || "").trim(),
      project: String(session.project || "").trim(),
      status: String(session.status || "ready").trim(),
      updatedAt: session.updatedAt || "",
      ...(sessionUrl ? { sessionUrl } : {}),
    },
    messages: extracted.messages,
    returnedMessages: extracted.returnedMessages,
    totalMessages: extracted.totalMessages,
    hasMore: extracted.hasMore,
    ...(extracted.nextBefore > 0 ? { nextBefore: String(extracted.nextBefore) } : {}),
    ...(extracted.budgetTruncated ? { budgetTruncated: true } : {}),
  };
}
