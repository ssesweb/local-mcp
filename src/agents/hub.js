import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { AgentStore, DEFAULT_TASK_TTL_MS, TERMINAL_TASK_STATUSES } from "./store.js";
import {
  createOrRegisterAgentProject,
  discoverAgentProjects,
  normalizeProjectPathKey,
  resolveProjectTarget,
} from "./projects.js";
import { createDefaultProviders, isPidAlive, isUuid } from "./providers.js";
import {
  applyAvailabilityToProbe,
  createStructuredError,
  evaluateEngineAvailability,
  findExecutableOnPath,
} from "./availability.js";
import { detectAcpAgent, enrichProbeWithAcp } from "./acp-registry.js";
import { AcpTaskManager, parsePermissionReplyMessage } from "./acp-runner.js";
import {
  scanAntigravitySessions,
  scanClaudeSessions,
  scanCodexSessions,
  scanDshSessions,
  scanGeminiSessions,
  scanOpenCodeSessions,
  scanSessionIdsByEngine,
  scanWorkBuddySessions,
  scanZCodeSessions,
} from "../ui/sessions.js";
import { createQuotaService, DEFAULT_AGENT_LIST_QUOTA_WAIT_MS } from "../ui/engine-quota.js";

const ENGINE_ALIASES = new Map([
  ["ag", "antigravity"],
  ["antigravity", "antigravity"],
  ["antigravity-acp", "antigravity"],
  ["codex", "codex"],
  ["codex-acp", "codex"],
  ["claude", "claude"],
  ["claude-acp", "claude"],
  ["claude-agent-acp", "claude"],
  ["gemini", "gemini"],
  ["gemini-cli", "gemini"],
  ["opencode", "opencode"],
  ["opencode-v2", "opencode"],
  ["dsh", "dsh"],
  ["workbuddy", "workbuddy"],
  ["codebuddy", "workbuddy"],
  ["codebuddy-code", "workbuddy"],
  ["cbc", "workbuddy"],
  ["cursor", "cursor"],
  ["cursor-agent", "cursor"],
  ["windsurf", "windsurf"],
  ["zcode", "zcode"],
  ["kimi", "kimi"],
  ["kimi-code", "kimi"],
  ["qwen-code", "qwen-code"],
  ["qwen_code", "qwen-code"],
  ["qwen", "qwen-code"],
  ["auggie", "auggie"],
  ["cline", "cline"],
  ["github-copilot-cli", "github-copilot-cli"],
  ["copilot", "github-copilot-cli"],
  ["qoder", "qoder"],
  ["kiro", "kiro"],
  ["kiro-cli", "kiro"],
  ["goose", "goose"],
]);

const ENGINE_NAMES = new Set(ENGINE_ALIASES.values());

export function normalizeEngineName(raw) {
  const key = String(raw || "").trim().toLowerCase();
  return ENGINE_ALIASES.get(key) || key;
}

export function formatShortAgentId(engine, sessionId) {
  const normEngine = normalizeEngineName(engine);
  const sid = String(sessionId || "").trim();
  const prefix = normEngine === "antigravity" ? "ag" : normEngine;
  if (!sid) return prefix;
  const shortSource = normEngine === "dsh" && sid.startsWith("session-") ? sid.slice("session-".length) : sid;
  return `${prefix}:${shortSource.slice(0, 8)}`;
}

function isHexOrUuidPrefix(rawId) {
  const clean = String(rawId || "").trim();
  if (!clean || isUuid(clean)) return false;
  return (
    /^[0-9a-f]{4,31}$/i.test(clean) ||
    /^[0-9a-f]{8}(?:-[0-9a-f]{0,4}){1,4}(?:-[0-9a-f]{0,11})?$/i.test(clean)
  );
}

function isCanonicalCandidateSessionId(engine, sessionId) {
  const sid = String(sessionId || "").trim();
  if (!sid) return false;
  const normEngine = normalizeEngineName(engine);
  if (normEngine === "antigravity") return isUuid(sid);
  if (normEngine === "dsh") {
    if (/^session-$/i.test(sid)) return false;
    const body = /^session-/i.test(sid) ? sid.slice("session-".length) : sid;
    return Boolean(body) && !isHexOrUuidPrefix(body);
  }
  if (normEngine === "opencode" || normEngine === "zcode") {
    return !isHexOrUuidPrefix(sid) && !/^ses_[0-9a-z]{4}$/i.test(sid) && !/^ses_[0-9a-f]{4,12}$/i.test(sid);
  }
  return !isHexOrUuidPrefix(sid);
}

function isShortOrInvalidSessionId(engine, rawId) {
  const clean = String(rawId || "").trim();
  if (!clean) return true;
  const normEngine = normalizeEngineName(engine);
  if (normEngine === "antigravity") return !isUuid(clean);
  if (normEngine === "dsh") {
    if (/^session-$/i.test(clean)) return true;
    if (/^session-/i.test(clean)) {
      const body = clean.slice("session-".length);
      return !isUuid(body) && (isHexOrUuidPrefix(body) || body.length < 12);
    }
    return isHexOrUuidPrefix(clean);
  }
  if (normEngine === "opencode" || normEngine === "zcode") {
    return isHexOrUuidPrefix(clean) || /^ses_[0-9a-z]{4}$/i.test(clean) || /^ses_[0-9a-f]{4,12}$/i.test(clean);
  }
  return isHexOrUuidPrefix(clean);
}

function looksLikeBareShortSessionId(rawTarget) {
  const clean = String(rawTarget || "").trim();
  if (!clean || isUuid(clean)) return false;
  return (
    /^[0-9a-f]{6,31}$/i.test(clean) ||
    /^[0-9a-f]{8}(?:-[0-9a-f]{0,4}){1,4}(?:-[0-9a-f]{0,11})?$/i.test(clean) ||
    /^ses_[0-9a-z]{4}$/i.test(clean) ||
    /^ses_[0-9a-f]{4,12}$/i.test(clean) ||
    /^session-[0-9a-f]{4,35}(?:-[0-9a-f-]{0,31})?$/i.test(clean)
  );
}

export function parseEngineSessionTarget(rawTarget) {
  const text = String(rawTarget || "").trim();
  const idx = text.indexOf(":");
  if (idx <= 0) return null;
  const prefix = text.slice(0, idx).trim().toLowerCase();
  const sessionId = text.slice(idx + 1).trim();
  const canonical = ENGINE_ALIASES.get(prefix);
  if (!canonical || !sessionId) return null;
  return { engine: canonical, sessionId };
}

function resolveCallerOrigin({ from_agent = "", from_session = "", reply_to = "" } = {}, caller = null) {
  const rawFrom = String(from_agent || "").trim();
  const rawSession = String(from_session || "").trim();
  const rawReplyTo = String(reply_to || "").trim();
  const callerId = String(caller?.id || "").trim();
  const callerSession = String(caller?.sessionId || "").trim();
  const resolvedFromAgent = rawFrom || callerId;
  const resolvedFromSession = rawSession || callerSession;
  const resolvedSender =
    resolvedFromAgent && resolvedFromSession && !resolvedFromAgent.includes(resolvedFromSession)
      ? `${resolvedFromAgent} (session: ${resolvedFromSession})`
      : resolvedFromAgent || resolvedFromSession;
  return {
    resolvedFromAgent,
    resolvedFromSession,
    resolvedSender,
    resolvedReplyTo: rawReplyTo,
  };
}

function formatTaskDeliveryHeader(taskId, sender, replyTo) {
  return `[Task ${taskId}${sender ? ` | from: ${sender}` : ""}${replyTo ? ` | reply_to: ${replyTo}` : ""}]`;
}

export class AgentHub {
  constructor({
    baseDir,
    resolveAllowedCwd,
    defaultCwd,
    getAllowedRoots,
    audit,
    providers,
    homeDir,
    config = null,
    acpClientFactory,
    quotaService = null,
    quotaWaitMs = DEFAULT_AGENT_LIST_QUOTA_WAIT_MS,
  } = {}) {
    this.store = new AgentStore(baseDir);
    this.resolveAllowedCwd = resolveAllowedCwd || (async (p) => p || defaultCwd || process.cwd());
    this.defaultCwd = defaultCwd || process.cwd();
    this.getAllowedRoots =
      typeof getAllowedRoots === "function" ? getAllowedRoots : () => (this.defaultCwd ? [this.defaultCwd] : []);
    this.homeDir = homeDir || os.homedir();
    this.config = config;
    this.acpManager = new AcpTaskManager({
      hub: this,
      config,
      env: process.env,
      homeDir: this.homeDir,
      ...(acpClientFactory ? { clientFactory: acpClientFactory } : {}),
    });
    this.providers =
      providers ||
      createDefaultProviders({
        env: process.env,
        homeDir: this.homeDir,
        acpManager: this.acpManager,
      });
    this.audit = audit || (async () => {});
    this.events = new EventEmitter();
    this.events.setMaxListeners(50);
    this._unsubStoreOutput = this.store.onOutputChunk(({ taskId, chunk }) => {
      try {
        const task = this.store.getTask(taskId);
        const sessionKey = task?.sessionId ? `${task.engine}:${task.sessionId}` : `task:${taskId}`;
        this.emitChange({
          type: "task_output_chunk",
          taskId,
          sessionId: sessionKey,
          deltaLen: String(chunk || "").length,
        });
      } catch {}
    });
    this._probeCache = { at: 0, value: null };
    this._sessionIndex = new Map();
    this.quotaWaitMs = quotaWaitMs;
    this.quotaService =
      quotaService ||
      createQuotaService({
        homeDir: this.homeDir,
        getProbes: () => this.probeEngines(),
      });
    this.reconcileStaleTasks();
  }

  respondToAcpPermission({ taskId = "", sessionId = "", requestId = "", optionId = "", allow, cancelled = false } = {}) {
    return this.acpManager.respondToPermission({
      taskId,
      sessionId,
      requestId,
      optionId,
      allow,
      cancelled,
    });
  }

  async close() {
    this.quotaService?.close?.();
    await this.acpManager.close();
  }

  _recordSessionIndex({ engine, sessionId, cwd = "", title = "", updatedAt = "" } = {}) {
    const normEngine = normalizeEngineName(engine);
    const sid = String(sessionId || "").trim();
    if (!normEngine || !sid || (!isCanonicalCandidateSessionId(normEngine, sid) && !this.acpManager?.hasSession?.(sid))) return;
    const key = `${normEngine}:${sid.toLowerCase()}`;
    const existing = this._sessionIndex.get(key);
    this._sessionIndex.set(key, {
      engine: normEngine,
      sessionId: sid,
      cwd: cwd || existing?.cwd || "",
      title: title || existing?.title || "",
      updatedAt: updatedAt || new Date().toISOString(),
    });
    if (this._sessionIndex.size > 1000) {
      const oldestKey = this._sessionIndex.keys().next().value;
      if (oldestKey) this._sessionIndex.delete(oldestKey);
    }
  }

  _collectSessionCandidates({ engine = "" } = {}) {
    const filterEngine = engine ? normalizeEngineName(engine) : "";
    const dedup = new Map();
    const addCandidate = (candEngine, candSid, meta = {}) => {
      const eng = normalizeEngineName(candEngine);
      const sid = String(candSid || "").trim();
      if (!eng || !sid) return;
      if (filterEngine && eng !== filterEngine) return;
      if (!this.providers.has(eng) && eng !== filterEngine) return;
      if (!isCanonicalCandidateSessionId(eng, sid) && !this.acpManager?.hasSession?.(sid)) return;
      const key = `${eng}:${sid.toLowerCase()}`;
      const prev = dedup.get(key);
      if (!prev) {
        dedup.set(key, {
          engine: eng,
          sessionId: sid,
          cwd: meta.cwd || "",
          title: meta.title || "",
          updatedAt: meta.updatedAt || "",
        });
      } else if (!prev.cwd && meta.cwd) {
        prev.cwd = meta.cwd;
      }
    };

    for (const item of this._sessionIndex.values()) {
      addCandidate(item.engine, item.sessionId, item);
    }
    for (const t of this.store.listTasks({ limit: 500 })) {
      if (t?.sessionId) {
        addCandidate(t.engine, t.sessionId, {
          cwd: t.cwd,
          title: t.title,
          updatedAt: t.lastUpdatedAt || t.createdAt,
        });
      }
    }
    for (const rec of this.store.listRegistered({ engine: filterEngine || undefined })) {
      if (rec?.targetId && rec.engine && rec.engine !== "custom") {
        addCandidate(rec.engine, rec.targetId, {
          cwd: rec.workspace,
          title: rec.agentId,
          updatedAt: rec.lastSeenAt,
        });
      }
    }

    const enginesToScan = filterEngine ? [filterEngine] : Array.from(this.providers.keys());
    for (const eng of enginesToScan) {
      const provider = this.providers.get(eng);
      if (!provider) continue;
      if (typeof provider.listSessionIds === "function") {
        for (const item of provider.listSessionIds({ limit: 500 }) || []) {
          addCandidate(eng, item?.sessionId || item, item);
        }
      } else if (typeof provider.listSessions === "function") {
        for (const item of provider.listSessions({ limit: 500 }) || []) {
          addCandidate(item?.engine || eng, item?.sessionId, item);
        }
      } else {
        for (const item of scanSessionIdsByEngine(eng, this.homeDir, { limit: 500 })) {
          addCandidate(item.engine || eng, item.sessionId, item);
        }
      }
    }

    return Array.from(dedup.values());
  }

  _resolveSessionCandidate({ engine = "", rawId = "" } = {}) {
    const cleanId = String(rawId || "").trim();
    const cleanEngine = engine ? normalizeEngineName(engine) : "";
    if (!cleanId) return { status: "not_found", matches: [] };

    const candidates = this._collectSessionCandidates({ engine: cleanEngine });
    const needle = cleanId.toLowerCase();

    const exactMatches = candidates.filter((c) => {
      const candLower = c.sessionId.toLowerCase();
      if (candLower === needle) return true;
      if (c.engine === "dsh") {
        return candLower === `session-${needle}` || `session-${candLower}` === needle;
      }
      return false;
    });
    if (exactMatches.length === 1) {
      return { status: "resolved", match: exactMatches[0], resolvedFromShortId: false };
    }
    if (exactMatches.length > 1) {
      return { status: "ambiguous", matches: exactMatches };
    }

    if (cleanId.length < 4) {
      return { status: "not_found", matches: [] };
    }

    const dshStrippedNeedle = needle.startsWith("session-") ? needle.slice("session-".length) : "";
    const prefixMatches = candidates.filter((c) => {
      const candLower = c.sessionId.toLowerCase();
      if (candLower.startsWith(needle)) return true;
      if (c.engine === "dsh" && candLower.startsWith("session-")) {
        const candBody = candLower.slice("session-".length);
        if (candBody.startsWith(needle)) return true;
        if (dshStrippedNeedle.length >= 4 && candBody.startsWith(dshStrippedNeedle)) return true;
      }
      return false;
    });
    if (prefixMatches.length === 1) {
      return { status: "resolved", match: prefixMatches[0], resolvedFromShortId: true };
    }
    if (prefixMatches.length > 1) {
      return { status: "ambiguous", matches: prefixMatches };
    }
    return { status: "not_found", matches: [] };
  }

  _throwAmbiguousSessionError(rawTarget, matches, engine = "") {
    const labels = matches.slice(0, 10).map((m) => `${m.engine}:${m.sessionId}`);
    const resolvedEngine = engine || (new Set(matches.map((m) => m.engine)).size === 1 ? matches[0].engine : "");
    throw createStructuredError(
      `Ambiguous session ID '${rawTarget}' matched ${matches.length} sessions: ${labels.join(", ")}.`,
      {
        engine: resolvedEngine,
        issue: "ambiguous_session_id",
        candidates: labels,
        nextStep: `Provide a longer prefix or the full session ID (for example: ${labels[0]}).`,
      }
    );
  }

  _throwSessionNotFoundError(rawTarget, engine = "") {
    const scope = engine ? ` for engine '${engine}'` : "";
    throw createStructuredError(
      `Session not found${scope}: '${rawTarget}'. Short or truncated session IDs must match an existing session before delivery.`,
      {
        engine,
        issue: "session_not_found",
        nextStep: "Run agent_list (include_sessions=true) to inspect active sessions and pass the full sessionId (or a unique matching prefix).",
      }
    );
  }

  _resolveTargetSpec({ cleanTarget = "", cleanEngine = "", forceNewSession = false } = {}) {
    const normalizedTargetEngine = cleanTarget ? normalizeEngineName(cleanTarget) : "";
    const targetIsEngine = Boolean(cleanTarget && (ENGINE_NAMES.has(normalizedTargetEngine) || cleanTarget.toLowerCase() === "auto"));
    const rawRegisteredTarget = cleanTarget && !forceNewSession ? this.store.resolveAgent(cleanTarget) : null;
    const isShadowedImplicit = Boolean(
      rawRegisteredTarget &&
        rawRegisteredTarget.implicit &&
        !rawRegisteredTarget.targetId &&
        (parseEngineSessionTarget(cleanTarget) || isUuid(cleanTarget) || looksLikeBareShortSessionId(cleanTarget))
    );
    const registeredTarget = isShadowedImplicit ? null : rawRegisteredTarget;

    if (registeredTarget) {
      let resolvedTargetId = registeredTarget.targetId || "";
      const regEngine = normalizeEngineName(registeredTarget.engine);
      if (registeredTarget.deliveryMode === "push" && resolvedTargetId && !isCanonicalCandidateSessionId(regEngine, resolvedTargetId)) {
        const res = this._resolveSessionCandidate({ engine: regEngine, rawId: resolvedTargetId });
        if (res.status === "ambiguous") {
          this._throwAmbiguousSessionError(resolvedTargetId, res.matches, regEngine);
        }
        if (res.status === "resolved") {
          resolvedTargetId = res.match.sessionId;
        } else if (isShortOrInvalidSessionId(regEngine, resolvedTargetId)) {
          this._throwSessionNotFoundError(resolvedTargetId, regEngine);
        }
      }
      return { kind: "registered", registeredTarget, resolvedTargetId };
    }

    if (forceNewSession && cleanTarget && !targetIsEngine) {
      const parsedEngineOnly = parseEngineSessionTarget(cleanTarget);
      if (parsedEngineOnly) {
        return { kind: "engine", engine: cleanEngine || parsedEngineOnly.engine };
      }
    }

    const parsedSessionTarget = !forceNewSession && !targetIsEngine ? parseEngineSessionTarget(cleanTarget) : null;
    const explicitSessionTarget =
      !forceNewSession && !targetIsEngine && !parsedSessionTarget && cleanEngine && cleanEngine !== "auto" && cleanTarget
        ? { engine: cleanEngine, sessionId: cleanTarget }
        : null;

    if (parsedSessionTarget || explicitSessionTarget) {
      const spec = parsedSessionTarget || explicitSessionTarget;
      const res = this._resolveSessionCandidate({ engine: spec.engine, rawId: spec.sessionId });
      if (res.status === "ambiguous") {
        this._throwAmbiguousSessionError(cleanTarget, res.matches, spec.engine);
      }
      if (res.status === "resolved") {
        return {
          kind: "session",
          engine: res.match.engine,
          sessionId: res.match.sessionId,
          resolvedFromShortId: res.resolvedFromShortId,
        };
      }
      if (this.acpManager?.hasSession?.(spec.sessionId)) {
        return {
          kind: "session",
          engine: spec.engine,
          sessionId: spec.sessionId,
          resolvedFromShortId: false,
        };
      }
      if (isShortOrInvalidSessionId(spec.engine, spec.sessionId)) {
        this._throwSessionNotFoundError(cleanTarget, spec.engine);
      }
      return {
        kind: "session",
        engine: spec.engine,
        sessionId: spec.sessionId,
        resolvedFromShortId: false,
      };
    }

    if (!forceNewSession && !targetIsEngine && !cleanEngine && cleanTarget) {
      if (isUuid(cleanTarget)) {
        const res = this._resolveSessionCandidate({ rawId: cleanTarget });
        if (res.status === "ambiguous") {
          this._throwAmbiguousSessionError(cleanTarget, res.matches);
        }
        if (res.status === "resolved") {
          return {
            kind: "session",
            engine: res.match.engine,
            sessionId: res.match.sessionId,
            resolvedFromShortId: false,
          };
        }
        return { kind: "session", engine: "antigravity", sessionId: cleanTarget, resolvedFromShortId: false };
      }
      if (looksLikeBareShortSessionId(cleanTarget)) {
        const res = this._resolveSessionCandidate({ rawId: cleanTarget });
        if (res.status === "ambiguous") {
          this._throwAmbiguousSessionError(cleanTarget, res.matches);
        }
        if (res.status === "resolved") {
          return {
            kind: "session",
            engine: res.match.engine,
            sessionId: res.match.sessionId,
            resolvedFromShortId: res.resolvedFromShortId,
          };
        }
        this._throwSessionNotFoundError(cleanTarget);
      }
    }

    if (targetIsEngine) {
      return {
        kind: "engine",
        engine: cleanEngine || (cleanTarget.toLowerCase() === "auto" ? "auto" : normalizedTargetEngine),
      };
    }

    if (cleanTarget && !cleanEngine) {
      return { kind: "custom", target: cleanTarget };
    }

    return { kind: "engine", engine: cleanEngine || "auto" };
  }

  emitChange(payload = { type: "sessions_updated" }) {
    this.events.emit("change", { ...payload, time: new Date().toISOString() });
  }

  reconcileStaleTasks({ atStartup = true } = {}) {
    const tasks = this.store.listTasks({ limit: 500 });
    const latestBySession = new Map();
    const nowMs = Date.now();
    for (const task of tasks) {
      if (!task?.taskId) continue;
      const sKey = task.sessionId ? `${task.engine}:${task.sessionId}` : "";
      const newerTask = sKey ? latestBySession.get(sKey) : null;
      if (sKey && !newerTask) {
        latestBySession.set(sKey, task);
      }

      if (task.status !== "working" && task.status !== "input_required") continue;

      const hasPid = Boolean(task.pid);
      const alivePid = Boolean(hasPid && isPidAlive(task.pid));
      const liveAcp = Boolean(this.acpManager?.hasTask?.(task.taskId));

      if (hasPid && !alivePid && task.engine !== "custom") {
        this.store.updateTask(task.taskId, {
          status: "failed",
          statusMessage: "Task process no longer running after server restart",
          pid: null,
          error: { code: -32000, message: "Background CLI process terminated while server was offline." },
        });
        continue;
      }

      if (task.transport === "acp" && !liveAcp) {
        const createdMs = Date.parse(task.createdAt || task.lastUpdatedAt || "") || 0;
        if (atStartup || (createdMs > 0 && nowMs - createdMs > 15_000)) {
          this.store.updateTask(task.taskId, {
            status: "failed",
            statusMessage: "ACP session no longer active",
            pid: null,
            error: { code: -32000, message: "ACP session terminated or server restarted." },
          });
        }
        continue;
      }

      if (newerTask && !alivePid && !liveAcp) {
        const isNewerDone = newerTask.status === "completed";
        this.store.updateTask(task.taskId, {
          status: isNewerDone ? "completed" : "cancelled",
          statusMessage: "Superseded by newer task on the same session",
          pid: null,
          ...(isNewerDone ? { result: { summary: newerTask.result?.summary || "Superseded by newer completed task", sessionId: task.sessionId || "" } } : {}),
        });
      }
    }
  }

  _withPiggyback(payload, fromAgent, skipPiggyback = false) {
    if (!fromAgent) return payload;
    this.store.touchAgent(fromAgent);
    if (skipPiggyback) return payload;
    const inbox = this.store.getUnreadSummary(fromAgent);
    if (!inbox) return payload;
    return { ...payload, inboxPiggyback: inbox };
  }

  probeEngines({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._probeCache.value && now - this._probeCache.at < 5000) {
      return this._probeCache.value;
    }
    const out = [];
    for (const provider of this.providers.values()) {
      const raw = provider.probe();
      if (raw && (raw.issue !== undefined || raw.nextStep !== undefined)) {
        out.push(
          enrichProbeWithAcp(
            applyAvailabilityToProbe(raw, {
              issue: raw.issue ?? null,
              nextStep: raw.nextStep ?? "",
            }),
            { home: this.homeDir }
          )
        );
      } else if (raw) {
        const binName =
          raw.engine === "antigravity"
            ? ["agy"]
            : raw.engine === "workbuddy"
            ? ["codebuddy", "cbc", "workbuddy"]
            : raw.engine === "qwen-code"
            ? ["qwen", "qwen-code"]
            : [raw.engine];
        const onPath =
          typeof raw.onPath === "boolean"
            ? raw.onPath
            : raw.executable
            ? Boolean(findExecutableOnPath(binName))
            : true;
        const availability = evaluateEngineAvailability(raw, {
          onPath,
          cliEntry: raw.executable || "",
          home: this.homeDir,
          skipLiveAuthCommand: true,
        });
        out.push(enrichProbeWithAcp(applyAvailabilityToProbe(raw, availability), { home: this.homeDir }));
      }
    }
    this._probeCache = { at: now, value: out };
    return out;
  }

  pickAutoEngine() {
    const probes = this.probeEngines();
    const ready = probes.find((p) => p.available);
    return ready ? ready.engine : "";
  }

  async listAgents({ from_agent, engine, project, include_sessions = true, limit = 12 } = {}, { caller = null } = {}) {
    const { resolvedFromAgent } = resolveCallerOrigin({ from_agent }, caller);
    const refreshJobs = [];
    for (const provider of this.providers.values()) {
      if (typeof provider.refreshProbe === "function") {
        refreshJobs.push(provider.refreshProbe().catch(() => {}));
      }
    }
    if (refreshJobs.length > 0) {
      await Promise.all(refreshJobs);
    }

    const baseEngines = this.probeEngines({ force: refreshJobs.length > 0 });
    const quotaMap = this.quotaService
      ? await this.quotaService.getCompactQuotaMap({ maxWaitMs: this.quotaWaitMs }).catch(() => new Map())
      : new Map();
    const engines = baseEngines.map((p) => {
      const q = quotaMap.get(p.engine) || {
        status: p.issue === "not_logged_in" ? "unauthenticated" : "unavailable",
        updatedAt: "",
        tiers: [],
        providers: [],
        observed: { sessionCount: 0 },
      };
      return { ...p, quota: q };
    });
    const probeMap = new Map(engines.map((p) => [p.engine, p]));
    const filterEngine = engine ? normalizeEngineName(engine) : "";
    const registered = this.store.listRegistered({ engine: filterEngine || undefined });
    const maxLimit = Math.max(1, Math.min(Number(limit) || 12, 50));

    let discoveredSessions = [];
    if (include_sessions) {
      const wantEngine = (name) => !filterEngine || filterEngine === name;
      const pushMetaFor = (eng) => {
        const p = probeMap.get(eng);
        return {
          supportsPush: Boolean(p?.supportsPush && p?.available),
          foregroundPush: Boolean(p?.foregroundPush),
          queueSupported: Boolean(p?.queueSupported),
          transport: p?.transport || "none",
        };
      };
      const mapUiStatus = (st) => (st === "running" ? "busy" : st === "waiting" ? "waiting" : "idle");
      const mapScannedSession = (s) => {
        const meta = pushMetaFor(s.engine);
        const p = probeMap.get(s.engine);
        const inboxEngineOverride =
          s.engine === "zcode" || s.engine === "claude"
            ? s.inboxArmed
              ? {
                  inboxArmed: true,
                  supportsPush: true,
                  foregroundPush: true,
                  queueSupported: true,
                  transport: `${s.engine}_inbox`,
                }
              : {
                  inboxArmed: false,
                  foregroundPush: Boolean(p?.windowDetected),
                  queueSupported: false,
                  transport: p?.cliReady || p?.bundledBin ? `${s.engine}_cli` : p?.windowDetected ? "cua_ui" : "inbox",
                }
            : {};
        return {
          id: s.id || `${s.engine}:${s.sessionId}`,
          agentId: formatShortAgentId(s.engine, s.sessionId),
          sessionId: s.sessionId,
          engine: s.engine,
          ...(s.title ? { title: s.title } : {}),
          ...(s.cwd ? { cwd: s.cwd } : {}),
          status: mapUiStatus(s.status),
          ...meta,
          ...inboxEngineOverride,
          updatedAt: s.updatedAt || new Date(s.mtimeMs || 0).toISOString(),
          preview: String(s.preview || "").slice(0, 140),
        };
      };

      const collected = [];
      if (wantEngine("antigravity")) {
        const ag = this.providers.get("antigravity");
        if (ag?.listSessions) {
          const agSessions = ag.listSessions({ limit: maxLimit });
          const meta = pushMetaFor("antigravity");
          for (const item of agSessions) {
            collected.push({
              id: item.id || `antigravity:${item.sessionId}`,
              ...meta,
              ...item,
            });
          }
        } else {
          collected.push(...scanAntigravitySessions(this.homeDir).map(mapScannedSession));
        }
      }

      const scannerByEngine = [
        ["codex", scanCodexSessions],
        ["claude", scanClaudeSessions],
        ["dsh", scanDshSessions],
        ["opencode", scanOpenCodeSessions],
        ["zcode", scanZCodeSessions],
        ["workbuddy", scanWorkBuddySessions],
        ["gemini", scanGeminiSessions],
      ];
      for (const [engName, scanner] of scannerByEngine) {
        if (!wantEngine(engName)) continue;
        const provider = this.providers.get(engName);
        if (typeof provider?.listSessions === "function") {
          const customSessions = provider.listSessions({ limit: maxLimit }) || [];
          const meta = pushMetaFor(engName);
          for (const item of customSessions) {
            collected.push({
              id: item.id || `${engName}:${item.sessionId}`,
              ...meta,
              ...item,
              ...(item.cwd && !item.projectName ? { projectName: path.basename(item.cwd) } : {}),
            });
          }
        } else if (provider) {
          collected.push(...scanner(this.homeDir).map(mapScannedSession));
        }
      }

      const coveredEngines = new Set(["antigravity", ...scannerByEngine.map(([eng]) => eng)]);
      for (const [engName, provider] of this.providers.entries()) {
        if (coveredEngines.has(engName) || !wantEngine(engName)) continue;
        if (typeof provider?.listSessions === "function") {
          const customSessions = provider.listSessions({ limit: maxLimit }) || [];
          const meta = pushMetaFor(engName);
          for (const item of customSessions) {
            collected.push({
              id: item.id || `${engName}:${item.sessionId}`,
              ...meta,
              ...item,
              ...(item.cwd && !item.projectName ? { projectName: path.basename(item.cwd) } : {}),
            });
          }
        }
      }

      const seenIds = new Set(collected.map((item) => item?.id).filter(Boolean));
      for (const acpSess of this.acpManager.listKnownSessions({ engine: filterEngine })) {
        if (!wantEngine(acpSess.engine)) continue;
        if (!seenIds.has(acpSess.id)) {
          seenIds.add(acpSess.id);
          collected.push({
            agentId: formatShortAgentId(acpSess.engine, acpSess.sessionId),
            ...acpSess,
          });
        }
      }

      const cleanProj = String(project || "").trim();
      const filteredCollected = cleanProj
        ? (() => {
            const targetKey = normalizeProjectPathKey(cleanProj);
            const lowerProj = cleanProj.toLowerCase();
            return collected.filter((s) => {
              if (s.cwd && normalizeProjectPathKey(s.cwd) === targetKey) return true;
              const bn = s.projectName || (s.cwd ? path.basename(s.cwd) : "");
              return Boolean(bn && bn.toLowerCase() === lowerProj);
            });
          })()
        : collected;

      const totalSessions = filteredCollected.length;
      discoveredSessions = filteredCollected
        .sort((a, b) => (Date.parse(b.updatedAt || 0) || 0) - (Date.parse(a.updatedAt || 0) || 0))
        .slice(0, maxLimit);
      for (const s of collected) {
        if (s?.sessionId && s?.engine) {
          this._recordSessionIndex({
            engine: s.engine,
            sessionId: s.sessionId,
            cwd: s.cwd || "",
            title: s.title || "",
            updatedAt: s.updatedAt || "",
          });
        }
      }

      const projects = discoverAgentProjects({
        homeDir: this.homeDir,
        allowedRoots: this.getAllowedRoots(),
        sessions: discoveredSessions,
        registryDir: this.store.baseDir,
      });
      const taskCap = Math.min(maxLimit, 20);
      const allRecentTasks = this.store.listTasks({ limit: 500 });
      const recentTasks = allRecentTasks.slice(0, taskCap).map((t) => ({
        taskId: t.taskId,
        status: t.status,
        engine: t.engine,
        targetAgent: t.targetAgent || undefined,
        sessionId: t.sessionId || undefined,
        title: t.title || undefined,
        transport: t.transport || undefined,
        foregroundVisible: typeof t.foregroundVisible === "boolean" ? t.foregroundVisible : undefined,
        lastUpdatedAt: t.lastUpdatedAt,
      }));

      return this._withPiggyback(
        {
          ok: true,
          engines,
          projects,
          registered,
          discoveredSessions,
          totalSessions,
          sessionsTruncated: totalSessions > discoveredSessions.length,
          recentTasks,
          totalTasks: allRecentTasks.length,
          tasksTruncated: allRecentTasks.length > recentTasks.length,
        },
        resolvedFromAgent
      );
    }

    const projects = discoverAgentProjects({
      homeDir: this.homeDir,
      allowedRoots: this.getAllowedRoots(),
      sessions: discoveredSessions,
      registryDir: this.store.baseDir,
    });
    const taskCap = Math.min(maxLimit, 20);
    const allRecentTasks = this.store.listTasks({ limit: 500 });
    const recentTasks = allRecentTasks.slice(0, taskCap).map((t) => ({
      taskId: t.taskId,
      status: t.status,
      engine: t.engine,
      targetAgent: t.targetAgent || undefined,
      sessionId: t.sessionId || undefined,
      title: t.title || undefined,
      transport: t.transport || undefined,
      foregroundVisible: typeof t.foregroundVisible === "boolean" ? t.foregroundVisible : undefined,
      lastUpdatedAt: t.lastUpdatedAt,
    }));

    return this._withPiggyback(
      {
        ok: true,
        engines,
        projects,
        registered,
        discoveredSessions,
        totalSessions: discoveredSessions.length,
        sessionsTruncated: false,
        recentTasks,
        totalTasks: allRecentTasks.length,
        tasksTruncated: allRecentTasks.length > recentTasks.length,
      },
      resolvedFromAgent
    );
  }

  async registerAgent(
    {
      agent_id,
      aliases,
      engine,
      role,
      workspace,
      delivery_mode,
      target_id,
      status,
      ttl_seconds,
      from_agent,
    },
    { caller = null } = {}
  ) {
    const { resolvedFromAgent } = resolveCallerOrigin({ from_agent }, caller);
    let resolvedWorkspace = "";
    if (workspace) {
      resolvedWorkspace = await this.resolveAllowedCwd(workspace);
    }
    let normalizedEngine = engine ? normalizeEngineName(engine) : "";
    let cleanTargetId = String(target_id || "").trim();
    const parsedTargetRef = cleanTargetId ? parseEngineSessionTarget(cleanTargetId) : null;
    if (parsedTargetRef) {
      if (!normalizedEngine) normalizedEngine = parsedTargetRef.engine;
      cleanTargetId = parsedTargetRef.sessionId;
    }
    if (cleanTargetId && normalizedEngine && normalizedEngine !== "custom" && !isCanonicalCandidateSessionId(normalizedEngine, cleanTargetId)) {
      const res = this._resolveSessionCandidate({ engine: normalizedEngine, rawId: cleanTargetId });
      if (res.status === "ambiguous") {
        this._throwAmbiguousSessionError(target_id, res.matches, normalizedEngine);
      }
      if (res.status === "resolved") {
        cleanTargetId = res.match.sessionId;
      } else if (isShortOrInvalidSessionId(normalizedEngine, cleanTargetId)) {
        this._throwSessionNotFoundError(target_id, normalizedEngine);
      }
    }
    const inferredDelivery =
      delivery_mode ||
      (normalizedEngine === "antigravity" || (cleanTargetId && isUuid(cleanTargetId)) ? "push" : "inbox");

    const record = this.store.registerAgent({
      agentId: agent_id,
      aliases,
      engine: normalizedEngine || (inferredDelivery === "push" && isUuid(cleanTargetId) ? "antigravity" : "custom"),
      role,
      workspace: resolvedWorkspace,
      deliveryMode: inferredDelivery,
      targetId: cleanTargetId,
      status,
      ttlSeconds: ttl_seconds,
      implicit: false,
    });
    if (record.targetId && record.engine && record.engine !== "custom") {
      this._recordSessionIndex({
        engine: record.engine,
        sessionId: record.targetId,
        cwd: record.workspace,
        title: record.agentId,
        updatedAt: record.lastSeenAt,
      });
    }

    await this.audit({
      tool: "agent_register",
      agentId: record.agentId,
      engine: record.engine,
      deliveryMode: record.deliveryMode,
    });

    const effectiveCaller = resolvedFromAgent || record.agentId;
    return this._withPiggyback(
      {
        ok: true,
        agent: {
          ...record,
          supportsPush:
            record.deliveryMode === "push" && Boolean(record.targetId || record.engine === "antigravity"),
        },
      },
      effectiveCaller
    );
  }

  async pushTask(provider, task, params) {
    const preBaseline =
      typeof provider?.captureBaseline === "function" && params?.targetId
        ? provider.captureBaseline(params.targetId)
        : null;
    try {
      const pushRes = await provider.pushMessage(params);
      if (task?.taskId) {
        const patch = {};
        const baseline =
          pushRes && typeof pushRes === "object" && pushRes.baseline && typeof pushRes.baseline === "object"
            ? pushRes.baseline
            : preBaseline;
        if (baseline && typeof baseline === "object") {
          Object.assign(patch, baseline);
        }
        if (pushRes?.pid) {
          patch.pid = pushRes.pid;
          patch.remoteStopSupported = true;
        }
        if (pushRes?.transport) {
          patch.transport = pushRes.transport;
        }
        if (typeof pushRes?.foregroundVisible === "boolean") {
          patch.foregroundVisible = pushRes.foregroundVisible;
        }
        if (pushRes?.sessionId) {
          this._recordSessionIndex({
            engine: task.engine,
            sessionId: pushRes.sessionId,
            cwd: params?.cwd || task.cwd,
            title: params?.title || task.title,
          });
        }
        if (Object.keys(patch).length > 0) {
          this.store.updateTask(task.taskId, patch);
        }
      }
      return pushRes;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "");
      this.store.updateTask(task.taskId, {
        status: "failed",
        statusMessage: msg || "Provider delivery failed",
        pid: null,
      });
      if (err && typeof err === "object" && (err.issue || err.nextStep)) {
        throw err;
      }
      throw new Error(`Provider delivery failed for task ${task.taskId}.`);
    }
  }

  async manageProject(
    {
      action = "list",
      project = "",
      name = "",
      path: explicitPath = "",
      cwd = "",
      parent_dir = "",
      git_init,
      engines,
      engine = "",
      query = "",
      limit = 30,
      from_agent = "",
    } = {},
    { caller = null } = {}
  ) {
    const { resolvedFromAgent } = resolveCallerOrigin({ from_agent }, caller);
    const mode = String(action || "list").trim().toLowerCase();

    if (mode === "list") {
      const agentsRes = await this.listAgents(
        {
          from_agent,
          engine: engine || undefined,
          include_sessions: true,
          limit: 50,
        },
        { caller }
      );
      let projects = Array.isArray(agentsRes?.projects) ? agentsRes.projects : [];
      const cleanEngine = engine ? normalizeEngineName(engine) : "";
      if (cleanEngine) {
        projects = projects.filter((p) => Array.isArray(p.engines) && p.engines.includes(cleanEngine));
      }
      const cleanQuery = String(query || project || name || "").trim().toLowerCase();
      if (cleanQuery) {
        projects = projects.filter(
          (p) =>
            String(p.name || "").toLowerCase().includes(cleanQuery) ||
            String(p.path || "").toLowerCase().includes(cleanQuery)
        );
      }
      const capped = projects.slice(0, Math.max(1, Math.min(Number(limit) || 30, 100)));
      return this._withPiggyback(
        {
          ok: true,
          action: "list",
          count: capped.length,
          totalCount: projects.length,
          truncated: projects.length > capped.length,
          projects: capped,
        },
        resolvedFromAgent
      );
    }

    if (mode !== "create" && mode !== "register") {
      throw new Error(`Unsupported agent_project action '${action}'. Use 'list', 'create', or 'register'.`);
    }

    const result = await createOrRegisterAgentProject({
      action: mode,
      project,
      name,
      path: explicitPath,
      cwd,
      parent_dir,
      git_init,
      engines,
      homeDir: this.homeDir,
      allowedRoots: this.getAllowedRoots(),
      defaultCwd: this.defaultCwd,
      resolveAllowedCwd: this.resolveAllowedCwd,
      registryDir: this.store.baseDir,
      providers: this.providers,
    });

    await this.audit({
      tool: "agent_project",
      action: mode,
      project: result.project?.name,
      path: result.project?.path,
      registeredCount: result.registeredEngines?.length || 0,
    });
    this.emitChange({
      type: "projects_updated",
      action: mode,
      path: result.project?.path || "",
    });
    return this._withPiggyback(result, resolvedFromAgent);
  }

  async dispatchTask(
    {
      target = "",
      engine = "",
      prompt,
      project = "",
      cwd,
      create_project = false,
      git_init = true,
      new_session = false,
      title = "",
      model = "",
      effort = "",
      profile = "",
      mode = "",
      as_user = true,
      headless = false,
      wait_seconds = 0,
      from_agent = "",
      from_session = "",
      reply_to = "",
      ttl_seconds,
    },
    { caller = null } = {}
  ) {
    if (!String(prompt || "").trim()) {
      throw new Error("prompt is required.");
    }
    const { resolvedFromAgent, resolvedFromSession, resolvedSender, resolvedReplyTo } = resolveCallerOrigin(
      { from_agent, from_session, reply_to },
      caller
    );
    if (resolvedFromAgent) {
      this.store.touchAgent(resolvedFromAgent);
    }

    let projectTarget = null;
    try {
      projectTarget = await resolveProjectTarget({
        project,
        cwd,
        homeDir: this.homeDir,
        allowedRoots: this.getAllowedRoots(),
        resolveAllowedCwd: this.resolveAllowedCwd,
        registryDir: this.store.baseDir,
      });
    } catch (err) {
      if (!create_project || (!String(project || "").trim() && !String(cwd || "").trim())) {
        throw err;
      }
      const createdProj = await createOrRegisterAgentProject({
        action: "create",
        project,
        name: project,
        path: !project && cwd ? cwd : "",
        cwd,
        git_init,
        homeDir: this.homeDir,
        allowedRoots: this.getAllowedRoots(),
        defaultCwd: this.defaultCwd,
        resolveAllowedCwd: this.resolveAllowedCwd,
        registryDir: this.store.baseDir,
        providers: this.providers,
      });
      this.emitChange({ type: "projects_updated", action: "create", path: createdProj.project.path });
      projectTarget = {
        cwd: createdProj.project.path,
        projectName: createdProj.project.name,
        git: null,
        matchedBy: "created",
      };
    }
    const resolvedCwd = projectTarget.cwd;
    const ttlMs = ttl_seconds ? Math.max(60, Number(ttl_seconds)) * 1000 : DEFAULT_TASK_TTL_MS;
    let rawTargetInput = String(target || "").trim();
    let rawEngineInput = String(engine || "").trim();
    let forceAcp = String(profile || "").trim().toLowerCase() === "acp";
    if (/^acp:/i.test(rawEngineInput)) {
      forceAcp = true;
      rawEngineInput = rawEngineInput.slice(4).trim();
    }
    if (!forceAcp && /^acp:/i.test(rawTargetInput)) {
      const maybeEng = normalizeEngineName(rawTargetInput.slice(4));
      if (ENGINE_NAMES.has(maybeEng)) {
        forceAcp = true;
        rawTargetInput = maybeEng;
      }
    }
    const cleanTarget = rawTargetInput;
    const cleanEngine = rawEngineInput ? normalizeEngineName(rawEngineInput) : "";
    const normalizedTargetEngine = cleanTarget ? normalizeEngineName(cleanTarget) : "";

    const forceNewSession = Boolean(new_session);
    const resolvedSpec = this._resolveTargetSpec({ cleanTarget, cleanEngine, forceNewSession });
    const registeredTarget = resolvedSpec.kind === "registered" ? resolvedSpec.registeredTarget : null;
    if (registeredTarget?.workspace) await this.resolveAllowedCwd(registeredTarget.workspace);
    const strictProjectWindow = Boolean(String(project || "").trim() || String(cwd || "").trim() || registeredTarget?.workspace);

    let chosenEngine = "";
    let task = null;
    let delivery = "direct";
    let transport = "";
    let foregroundVisible;

    if (registeredTarget) {
      const regEngine = normalizeEngineName(registeredTarget.engine);
      const regProvider = this.providers.get(regEngine);
      if (typeof regProvider?.refreshProbe === "function") {
        await regProvider.refreshProbe().catch(() => {});
      }
      const regProbe = regProvider?.probe();
      const canPushProvider = registeredTarget.deliveryMode === "push" && Boolean(regProbe?.available);
      const effectiveTargetId = resolvedSpec.resolvedTargetId || registeredTarget.targetId || "";

      if (canPushProvider && (effectiveTargetId || regProbe?.windowDetected)) {
        const provider = regProvider;
        chosenEngine = regEngine;
        if (effectiveTargetId) {
          this._recordSessionIndex({
            engine: chosenEngine,
            sessionId: effectiveTargetId,
            cwd: registeredTarget.workspace || resolvedCwd,
            title: title || `Task for ${registeredTarget.agentId}`,
          });
        }
        task = this.store.createTask({
          engine: chosenEngine,
          targetAgent: registeredTarget.agentId,
          fromAgent: resolvedFromAgent,
          fromSession: resolvedFromSession,
          replyTo: resolvedReplyTo,
          sessionId: effectiveTargetId,
          title: title || `Task for ${registeredTarget.agentId}`,
          prompt,
          cwd: registeredTarget.workspace || resolvedCwd,
          ttlMs,
          remoteStopSupported: chosenEngine !== "antigravity",
        });
        const pushRes = await this.pushTask(provider, task, {
          targetId: effectiveTargetId,
          title: title || `Task ${task.taskId}`,
          message: `${formatTaskDeliveryHeader(task.taskId, resolvedSender, resolvedReplyTo)}\n${prompt}`,
          cwd: registeredTarget.workspace || resolvedCwd,
          model,
          effort,
          asUser: as_user !== false,
          headless: Boolean(headless),
          taskId: task.taskId,
          store: this.store,
        });
        transport = pushRes?.transport || "";
        foregroundVisible = pushRes?.foregroundVisible;
        task = this.store.getTask(task.taskId) || task;
        this.store.setAgentStatus(registeredTarget.agentId, "busy");
        delivery = "push";
      } else if (canPushProvider && !effectiveTargetId) {
        chosenEngine = regEngine;
      } else {
        chosenEngine = regEngine || "custom";
        task = this.store.createTask({
          engine: chosenEngine,
          targetAgent: registeredTarget.agentId,
          fromAgent: resolvedFromAgent,
          fromSession: resolvedFromSession,
          replyTo: resolvedReplyTo,
          title: title || `Task for ${registeredTarget.agentId}`,
          prompt,
          cwd: registeredTarget.workspace || resolvedCwd,
          status: "working",
          statusMessage: `Queued in inbox for ${registeredTarget.agentId}`,
          ttlMs,
          remoteStopSupported: false,
        });
        this.store.enqueueMessage({
          toAgent: registeredTarget.agentId,
          fromAgent: resolvedFromAgent || "orchestrator",
          title: title || `Task ${task.taskId}`,
          content: resolvedReplyTo ? `[reply_to: ${resolvedReplyTo}]\n${prompt}` : prompt,
          taskId: task.taskId,
          delivery: "inbox",
        });
        this.store.setAgentStatus(registeredTarget.agentId, "busy");
        delivery = "inbox";
      }
    } else if (resolvedSpec.kind === "session") {
      const sessionSpec = { engine: resolvedSpec.engine, sessionId: resolvedSpec.sessionId };
      const provider = this.providers.get(sessionSpec.engine);
      if (typeof provider?.refreshProbe === "function") {
        await provider.refreshProbe().catch(() => {});
      }
      const latestProbe = provider?.probe();
      const acpInfo = detectAcpAgent(sessionSpec.engine, { home: this.homeDir });
      const acpCapable = Boolean(
        acpInfo.acpSupported ||
          this.acpManager.hasSession(sessionSpec.sessionId) ||
          this.acpManager.hasCustomClientFactory
      );
      const useAcpSession = Boolean(
        !provider?.usesCustomSpawnCli &&
          acpCapable &&
          (forceAcp ||
            latestProbe?.transport === "acp" ||
            this.acpManager.hasSession(sessionSpec.sessionId) ||
            (resolvedFromAgent === "web-ui" &&
              sessionSpec.engine === "antigravity" &&
              !latestProbe?.running &&
              !latestProbe?.foregroundPush))
      );

      if (!useAcpSession && (!provider || !latestProbe?.available || typeof provider.pushMessage !== "function")) {
        const availability = latestProbe
          ? latestProbe.issue !== undefined
            ? { issue: latestProbe.issue, nextStep: latestProbe.nextStep || "" }
            : evaluateEngineAvailability(latestProbe, { home: this.homeDir, skipLiveAuthCommand: true })
          : evaluateEngineAvailability({ engine: sessionSpec.engine, installed: false, available: false });
        throw createStructuredError(
          `Engine '${sessionSpec.engine}' is unavailable for session push (${sessionSpec.sessionId})${
            latestProbe?.detail ? `: ${latestProbe.detail}` : ""
          }.`,
          {
            engine: sessionSpec.engine,
            issue: availability.issue || "not_running",
            nextStep: availability.nextStep || "",
          }
        );
      }
      chosenEngine = sessionSpec.engine;
      const effectiveSessionCwd =
        (!strictProjectWindow && typeof provider?.resolveSessionCwd === "function"
          ? provider.resolveSessionCwd(sessionSpec.sessionId)
          : "") || resolvedCwd;
      this._recordSessionIndex({
        engine: chosenEngine,
        sessionId: sessionSpec.sessionId,
        cwd: effectiveSessionCwd,
        title: title || "Follow-up task",
      });
      const shortAgent = formatShortAgentId(chosenEngine, sessionSpec.sessionId);
      task = this.store.createTask({
        engine: chosenEngine,
        targetAgent: shortAgent,
        fromAgent: resolvedFromAgent,
        fromSession: resolvedFromSession,
        replyTo: resolvedReplyTo,
        sessionId: sessionSpec.sessionId,
        title: title || "Follow-up task",
        prompt,
        cwd: effectiveSessionCwd,
        ttlMs,
        remoteStopSupported: useAcpSession ? true : chosenEngine !== "antigravity",
      });
      if (useAcpSession) {
        task =
          (await this.acpManager.startTask({
            task,
            engine: chosenEngine,
            prompt,
            cwd: effectiveSessionCwd,
            sessionId: sessionSpec.sessionId,
            modeId: mode || "",
            model,
            effort,
            policyMode: profile && profile !== "acp" ? profile : "default",
          })) || task;
        transport = "acp";
        foregroundVisible = false;
        delivery = "push";
      } else {
        const pushRes = await this.pushTask(provider, task, {
          targetId: sessionSpec.sessionId,
          title: title || `Task ${task.taskId}`,
          message: `${formatTaskDeliveryHeader(task.taskId, resolvedSender, resolvedReplyTo)}\n${prompt}`,
          cwd: effectiveSessionCwd,
          model,
          effort,
          asUser: as_user !== false,
          headless: Boolean(headless),
          taskId: task.taskId,
          store: this.store,
        });
        transport = pushRes?.transport || "";
        foregroundVisible = pushRes?.foregroundVisible;
        task = this.store.getTask(task.taskId) || task;
        delivery = "push";
      }
    } else if (resolvedSpec.kind === "custom") {
      chosenEngine = "custom";
      this.store.registerAgent({
        agentId: resolvedSpec.target,
        engine: "custom",
        deliveryMode: "inbox",
        implicit: true,
      });
      task = this.store.createTask({
        engine: "custom",
        targetAgent: resolvedSpec.target,
        fromAgent: resolvedFromAgent,
        fromSession: resolvedFromSession,
        replyTo: resolvedReplyTo,
        title: title || `Task for ${resolvedSpec.target}`,
        prompt,
        cwd: resolvedCwd,
        status: "working",
        statusMessage: `Queued in inbox for ${resolvedSpec.target}`,
        ttlMs,
        remoteStopSupported: false,
      });
      this.store.enqueueMessage({
        toAgent: resolvedSpec.target,
        fromAgent: resolvedFromAgent || "orchestrator",
        title: title || `Task ${task.taskId}`,
        content: resolvedReplyTo ? `[reply_to: ${resolvedReplyTo}]\n${prompt}` : prompt,
        taskId: task.taskId,
        delivery: "inbox",
      });
      delivery = "inbox";
    }

    if (!task) {
      const requestedEngine = resolvedSpec.kind === "engine" ? resolvedSpec.engine : cleanEngine || chosenEngine || "auto";
      const resolvedEngine = requestedEngine === "auto" ? this.pickAutoEngine() : requestedEngine;
      if (!resolvedEngine || !this.providers.has(resolvedEngine)) {
        const probes = this.probeEngines();
        const available = probes.filter((e) => e.available).map((e) => e.engine);
        const blockedInstalled = requestedEngine === "auto" ? probes.find((e) => e.installed && e.issue) : null;
        const availability = blockedInstalled
          ? { issue: blockedInstalled.issue, nextStep: blockedInstalled.nextStep || "" }
          : evaluateEngineAvailability({ engine: requestedEngine, installed: false, available: false });
        throw createStructuredError(
          `No available local agent engine matched '${requestedEngine}'. Available engines: ${
            available.length ? available.join(", ") : "none"
          }.`,
          { engine: requestedEngine, issue: availability.issue, nextStep: availability.nextStep }
        );
      }
      const provider = this.providers.get(resolvedEngine);
      if (typeof provider.refreshProbe === "function") {
        await provider.refreshProbe().catch(() => {});
      }
      const latestProbe = provider.probe();
      const acpInfo = detectAcpAgent(resolvedEngine, { home: this.homeDir });
      const acpCapable = Boolean(acpInfo.acpSupported || this.acpManager.hasCustomClientFactory);
      const useAcpNew = Boolean(
        !provider?.usesCustomSpawnCli &&
          acpCapable &&
          (latestProbe?.transport === "acp" ||
            forceAcp ||
            (resolvedEngine === "antigravity" &&
              !latestProbe?.running &&
              !latestProbe?.foregroundPush &&
              ((resolvedFromAgent === "web-ui" && (Boolean(latestProbe?.executable) || acpInfo.acpSupported)) ||
                (headless && Boolean(latestProbe?.executable)))) ||
            (resolvedEngine === "cursor" &&
              !latestProbe?.available &&
              (Boolean(headless) || resolvedFromAgent === "web-ui")))
      );

      if (!latestProbe.available && !useAcpNew) {
        const availability =
          latestProbe.issue !== undefined
            ? { issue: latestProbe.issue, nextStep: latestProbe.nextStep || "" }
            : evaluateEngineAvailability(latestProbe, { home: this.homeDir, skipLiveAuthCommand: true });
        throw createStructuredError(`Engine '${resolvedEngine}' is not available: ${latestProbe.detail}`, {
          engine: resolvedEngine,
          issue: availability.issue || "not_running",
          nextStep: availability.nextStep || "",
        });
      }

      task = this.store.createTask({
        engine: resolvedEngine,
        targetAgent: registeredTarget?.agentId || resolvedEngine,
        fromAgent: resolvedFromAgent,
        fromSession: resolvedFromSession,
        replyTo: resolvedReplyTo,
        title: title || `${resolvedEngine} task`,
        prompt,
        cwd: registeredTarget?.workspace || resolvedCwd,
        ttlMs,
        remoteStopSupported: useAcpNew ? true : resolvedEngine !== "antigravity",
      });

      try {
        if (useAcpNew) {
          task =
            (await this.acpManager.startTask({
              task,
              engine: resolvedEngine,
              prompt,
              cwd: task.cwd,
              modeId: mode || "",
              model,
              effort,
              policyMode: profile && profile !== "acp" ? profile : "default",
            })) || task;
          transport = "acp";
          foregroundVisible = false;
        } else {
          const launched = await provider.dispatch({
            prompt,
            cwd: task.cwd,
            strictProjectWindow,
            title: task.title,
            model,
            effort,
            profile,
            headless: Boolean(headless),
            taskId: task.taskId,
            store: this.store,
          });
          transport = launched.transport || "";
          foregroundVisible = launched.foregroundVisible;
          if (launched.initialOutput) {
            this.store.appendTaskOutput(task.taskId, `${launched.initialOutput}\n`);
          }
          task = this.store.updateTask(task.taskId, {
            sessionId: launched.sessionId || task.sessionId,
            pid: launched.pid ?? task.pid,
            status: launched.status || "working",
            statusMessage: launched.statusMessage || task.statusMessage,
            ...(transport ? { transport } : {}),
            ...(typeof foregroundVisible === "boolean" ? { foregroundVisible } : {}),
            ...(launched.status === "completed" && launched.initialOutput
              ? { result: { summary: launched.initialOutput, ...(launched.sessionId ? { sessionId: launched.sessionId } : {}) } }
              : {}),
            remoteStopSupported:
              launched.remoteStopSupported !== undefined ? launched.remoteStopSupported : task.remoteStopSupported,
          });
        }
        if (task.sessionId) {
          this._recordSessionIndex({
            engine: task.engine,
            sessionId: task.sessionId,
            cwd: task.cwd,
            title: task.title,
            updatedAt: task.lastUpdatedAt,
          });
        }
        if (registeredTarget && task.sessionId) {
          this.store.registerAgent({
            agentId: registeredTarget.agentId,
            targetId: task.sessionId,
            deliveryMode: "push",
            status: "busy",
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        task = this.store.updateTask(task.taskId, {
          status: "failed",
          statusMessage: message,
          error: { code: -32000, message },
        });
        throw err;
      }
    }

    const waitMs = Math.min(Math.max(Number(wait_seconds) || 0, 0), 20) * 1000;
    if (waitMs > 0 && !TERMINAL_TASK_STATUSES.has(task.status)) {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 400));
        const refreshed = await this._refreshTask(task.taskId);
        if (refreshed) task = refreshed;
        if (TERMINAL_TASK_STATUSES.has(task.status) || task.status === "input_required") {
          break;
        }
      }
    }

    await this.audit({
      tool: "agent_dispatch",
      taskId: task.taskId,
      engine: task.engine,
      targetAgent: task.targetAgent,
      delivery,
      transport: transport || task.transport || undefined,
      foregroundVisible: typeof foregroundVisible === "boolean" ? foregroundVisible : task.foregroundVisible,
      status: task.status,
    });

    this.emitChange({
      type: "session_dispatched",
      engine: task.engine,
      sessionId: task.sessionId ? `${task.engine}:${task.sessionId}` : `task:${task.taskId}`,
      taskId: task.taskId,
      delivery,
      ...(transport || task.transport ? { transport: transport || task.transport } : {}),
      ...(typeof (foregroundVisible ?? task.foregroundVisible) === "boolean"
        ? { foregroundVisible: foregroundVisible ?? task.foregroundVisible }
        : {}),
    });

    const resolvedProjectName = projectTarget?.projectName || (task.cwd ? path.basename(task.cwd) : "");
    return this._withPiggyback(
      {
        ok: true,
        delivery,
        ...(transport || task.transport ? { transport: transport || task.transport } : {}),
        ...(typeof (foregroundVisible ?? task.foregroundVisible) === "boolean"
          ? { foregroundVisible: foregroundVisible ?? task.foregroundVisible }
          : {}),
        ...(task.cwd ? { cwd: task.cwd } : {}),
        ...(resolvedProjectName ? { project: resolvedProjectName } : {}),
        task: this._formatTaskView(task),
      },
      resolvedFromAgent
    );
  }

  async _refreshTask(taskId) {
    let task = this.store.getTask(taskId);
    if (!task) return null;
    if (TERMINAL_TASK_STATUSES.has(task.status)) return task;
    if (task.transport === "acp" || this.acpManager.hasTask(task.taskId)) {
      return task;
    }

    const prevStatus = task.status;
    const provider = this.providers.get(task.engine);
    if (provider?.inspect) {
      const inspected = await provider.inspect(task).catch((err) => {
        console.error(`[AgentHub] provider.inspect failed for ${task.taskId}:`, err instanceof Error ? err.message : String(err));
        return null;
      });
      if (inspected) {
        task = this.store.updateTask(task.taskId, inspected) || task;
        if (TERMINAL_TASK_STATUSES.has(task.status) && task.targetAgent) {
          this.store.setAgentStatus(task.targetAgent, "idle");
        }
        if (task.status !== prevStatus) {
          this.emitChange({
            type: "task_updated",
            taskId: task.taskId,
            engine: task.engine,
            sessionId: task.sessionId || "",
            status: task.status,
          });
        }
      }
    }
    return task;
  }

  _formatTaskView(task) {
    const view = {
      taskId: task.taskId,
      status: task.status,
      statusMessage: task.statusMessage,
      createdAt: task.createdAt,
      lastUpdatedAt: task.lastUpdatedAt,
      ttlMs: task.ttlMs,
      ...(task.pollIntervalMs ? { pollIntervalMs: task.pollIntervalMs } : {}),
      engine: task.engine,
      targetAgent: task.targetAgent || undefined,
      sessionId: task.sessionId || undefined,
      fromAgent: task.fromAgent || undefined,
      ...(task.fromSession ? { fromSession: task.fromSession } : {}),
      ...(task.replyTo ? { replyTo: task.replyTo } : {}),
      title: task.title || undefined,
      ...(task.transport ? { transport: task.transport } : {}),
      ...(typeof task.foregroundVisible === "boolean" ? { foregroundVisible: task.foregroundVisible } : {}),
      remoteStopSupported: task.remoteStopSupported,
    };
    if (task.status === "completed" && task.result !== undefined) {
      view.result = task.result;
    }
    if (task.status === "failed" && task.error !== undefined) {
      view.error = task.error;
    }
    if (task.status === "input_required" && task.inputRequests !== undefined) {
      view.inputRequests = task.inputRequests;
    }
    return view;
  }

  async getOrUpdateResult(
    {
      task_id,
      action = "get",
      message = "",
      result_text = "",
      output_cursor,
      max_chars = 4000,
      from_agent = "",
      from_session = "",
    },
    { caller = null } = {}
  ) {
    const { resolvedFromAgent } = resolveCallerOrigin({ from_agent, from_session }, caller);
    let task = this.store.getTask(task_id);
    if (!task) {
      throw new Error(`Task not found or expired: ${task_id}`);
    }

    if (action === "cancel") {
      const provider = this.providers.get(task.engine);
      let cancelMeta = { processKilled: false, remoteStopSupported: Boolean(task.remoteStopSupported) };
      let cancelError = null;
      if (!TERMINAL_TASK_STATUSES.has(task.status) && (task.transport === "acp" || this.acpManager.hasTask(task.taskId))) {
        const stopped = await this.acpManager.cancelTask(task.taskId).catch((err) => {
          cancelError = err instanceof Error ? err.message : String(err);
          return false;
        });
        cancelMeta = { processKilled: Boolean(stopped), remoteStopSupported: true };
      } else if (!TERMINAL_TASK_STATUSES.has(task.status) && provider?.cancel) {
        cancelMeta = await provider.cancel(task, message).catch((err) => {
          cancelError = err instanceof Error ? err.message : String(err);
          return cancelMeta;
        });
      }
      task = this.store.updateTask(task.taskId, {
        status: "cancelled",
        statusMessage: message || "Cancelled by caller",
        pid: null,
        remoteStopSupported: cancelMeta.remoteStopSupported,
      });
      if (task.targetAgent) {
        this.store.setAgentStatus(task.targetAgent, "idle");
      }
      await this.audit({ tool: "agent_result", action: "cancel", taskId: task.taskId, status: task.status });
      return this._withPiggyback(
        {
          ok: true,
          action: "cancel",
          processKilled: cancelMeta.processKilled,
          remoteStopSupported: cancelMeta.remoteStopSupported,
          ...(cancelError ? { warnings: [`Cancel hook failed: ${cancelError}`] } : {}),
          task: this._formatTaskView(task),
        },
        resolvedFromAgent
      );
    }

    if (action === "complete" || action === "fail" || action === "input_required") {
      if (TERMINAL_TASK_STATUSES.has(task.status)) {
        throw new Error(`Task ${task.taskId} is already in terminal state '${task.status}'.`);
      }
      if (result_text) {
        this.store.appendTaskOutput(task.taskId, `${result_text}\n`);
      }
      const patch =
        action === "complete"
          ? {
              status: "completed",
              statusMessage: message || "Completed by target agent",
              result: { summary: result_text || message || "Completed" },
            }
          : action === "fail"
          ? {
              status: "failed",
              statusMessage: message || result_text || "Failed",
              error: { code: -32000, message: message || result_text || "Task failed" },
            }
          : {
              status: "input_required",
              statusMessage: message || "Waiting for input",
              inputRequests: {
                input_1: { kind: "message", prompt: message || result_text || "Input required" },
              },
            };
      task = this.store.updateTask(task.taskId, patch);
      if (TERMINAL_TASK_STATUSES.has(task.status) && task.targetAgent) {
        this.store.setAgentStatus(task.targetAgent, "idle");
      }
      if (task.fromAgent && task.fromAgent !== resolvedFromAgent) {
        const rawInboxText = result_text || message || task.statusMessage || "";
        const inboxText = rawInboxText.length > 1000 ? `${rawInboxText.slice(0, 980)}... (truncated)` : rawInboxText;
        this.store.enqueueMessage({
          toAgent: task.fromAgent,
          fromAgent: resolvedFromAgent || task.targetAgent || "agent",
          title: `Task ${task.taskId} ${task.status}`,
          content: inboxText,
          taskId: task.taskId,
          delivery: "inbox",
        });
      }
      await this.audit({ tool: "agent_result", action, taskId: task.taskId, status: task.status });
      return this._withPiggyback({ ok: true, action, task: this._formatTaskView(task) }, resolvedFromAgent);
    }

    task = (await this._refreshTask(task.taskId)) || task;
    const output = this.store.readTaskOutput(task.taskId, {
      cursor: output_cursor !== undefined ? output_cursor : null,
      maxChars: max_chars,
    });

    return this._withPiggyback(
      {
        ok: true,
        task: this._formatTaskView(task),
        output,
      },
      resolvedFromAgent
    );
  }

  async notifyOrInbox(
    {
      action,
      to_agent = "",
      engine = "",
      message = "",
      title = "",
      cwd = "",
      as_user = true,
      task_id = "",
      from_agent = "",
      from_session = "",
      reply_to = "",
      mark_read = true,
      include_read = false,
      limit = 20,
    },
    { caller = null } = {}
  ) {
    const { resolvedFromAgent, resolvedSender, resolvedReplyTo } = resolveCallerOrigin(
      { from_agent, from_session, reply_to },
      caller
    );
    const mode = action || (to_agent && message ? "send" : "inbox");
    if (mode === "inbox") {
      const owner = from_agent || to_agent || (caller?.explicit ? caller.id : "");
      if (!owner) {
        throw new Error("from_agent (or to_agent) is required when reading inbox.");
      }
      this.store.touchAgent(owner);
      const inboxResult = this.store.readInbox(owner, {
        markRead: mark_read !== false,
        includeRead: Boolean(include_read),
        limit,
      });
      return { ok: true, action: "inbox", ...inboxResult };
    }

    const cleanTo = String(to_agent || "").trim();
    const cleanEngine = engine ? normalizeEngineName(engine) : "";
    if (!cleanTo || !String(message || "").trim()) {
      throw new Error("to_agent and message are required when sending a notification.");
    }
    if (resolvedFromAgent) {
      this.store.touchAgent(resolvedFromAgent);
    }

    const resolvedCwd = cwd ? await this.resolveAllowedCwd(cwd) : "";
    const resolvedTarget = this._resolveTargetSpec({ cleanTarget: cleanTo, cleanEngine, forceNewSession: false });
    const reg = resolvedTarget.kind === "registered" ? resolvedTarget.registeredTarget : null;
    let delivery = "inbox";
    let pushError = "";
    let pushOutput = "";
    let transport = "";
    let foregroundVisible;

    const pushEngine =
      reg?.deliveryMode === "push"
        ? normalizeEngineName(reg.engine)
        : resolvedTarget.kind === "session" || resolvedTarget.kind === "engine"
        ? resolvedTarget.engine
        : "";
    const pushTargetId =
      resolvedTarget.kind === "registered"
        ? resolvedTarget.resolvedTargetId
        : resolvedTarget.kind === "session"
        ? resolvedTarget.sessionId
        : "";

    const existingTaskBefore = task_id ? this.store.getTask(task_id) : null;
    const targetMatchesTask = Boolean(
      existingTaskBefore &&
        (existingTaskBefore.targetAgent === (reg?.agentId || cleanTo) ||
          (Boolean(pushTargetId) && existingTaskBefore.sessionId === pushTargetId))
    );
    const shouldResumeTask = Boolean(
      existingTaskBefore && existingTaskBefore.status === "input_required" && targetMatchesTask
    );

    if (
      existingTaskBefore &&
      existingTaskBefore.status === "input_required" &&
      (existingTaskBefore.inputRequests?.acp_permission || this.acpManager.hasPendingPermission(task_id))
    ) {
      const pendingPerm = existingTaskBefore.inputRequests?.acp_permission || {};
      const parsed = parsePermissionReplyMessage(message, pendingPerm.options || []);
      if (parsed.matched) {
        const permRes = this.acpManager.respondToPermission({
          taskId: task_id,
          optionId: parsed.optionId || "",
          allow: parsed.allow,
          cancelled: Boolean(parsed.cancelled),
        });
        if (permRes.ok) {
          const latestTask = this.store.getTask(task_id) || existingTaskBefore;
          await this.audit({
            tool: "agent_notify",
            action: "send",
            toAgent: reg ? reg.agentId : cleanTo,
            fromAgent: resolvedFromAgent || undefined,
            delivery: "push",
            transport: "acp",
            taskId: task_id,
          });
          return this._withPiggyback(
            {
              ok: true,
              action: "send",
              toAgent: reg ? reg.agentId : cleanTo,
              ...(latestTask.sessionId ? { sessionId: latestTask.sessionId } : {}),
              delivery: "push",
              transport: "acp",
              foregroundVisible: false,
              resumed: true,
              task: this._formatTaskView(latestTask),
            },
            resolvedFromAgent
          );
        }
      }
    }

    let pushBaseline = null;
    let pushPid = null;
    if (pushEngine && this.providers.has(pushEngine)) {
      const provider = this.providers.get(pushEngine);
      if (typeof provider.refreshProbe === "function") {
        await provider.refreshProbe().catch(() => {});
      }
      const probe = provider.probe();
      if (pushTargetId && (probe.transport === "acp" || this.acpManager.hasSession(pushTargetId))) {
        const acpTask = this.store.createTask({
          engine: pushEngine,
          targetAgent: formatShortAgentId(pushEngine, pushTargetId),
          fromAgent: resolvedFromAgent,
          fromSession: resolvedFromSession,
          replyTo: resolvedReplyTo,
          sessionId: pushTargetId,
          title: title || "ACP notification",
          prompt: message,
          cwd: resolvedCwd || reg?.workspace || this.defaultCwd,
          ttlMs: DEFAULT_TASK_TTL_MS,
          remoteStopSupported: true,
        });
        await this.acpManager.startTask({
          task: acpTask,
          engine: pushEngine,
          prompt: message,
          cwd: acpTask.cwd,
          sessionId: pushTargetId,
        });
        delivery = "push";
        transport = "acp";
        foregroundVisible = false;
      } else if (probe.available && provider.pushMessage && (pushTargetId || probe.windowDetected)) {
        const effectivePushCwd =
          resolvedCwd ||
          reg?.workspace ||
          (pushTargetId && typeof provider?.resolveSessionCwd === "function"
            ? provider.resolveSessionCwd(pushTargetId)
            : "") ||
          this.defaultCwd;
        if (pushTargetId) {
          this._recordSessionIndex({
            engine: pushEngine,
            sessionId: pushTargetId,
            cwd: effectivePushCwd,
            title: title || reg?.agentId || "",
          });
        }
        const preBaseline =
          typeof provider.captureBaseline === "function" ? provider.captureBaseline(pushTargetId) : null;
        try {
          const deliveryPrefix =
            resolvedSender || resolvedReplyTo
              ? `[${[
                  resolvedSender ? `from: ${resolvedSender}` : "",
                  resolvedReplyTo ? `reply_to: ${resolvedReplyTo}` : "",
                ]
                  .filter(Boolean)
                  .join(" | ")}] `
              : "";
          const pushRes = await provider.pushMessage({
            targetId: pushTargetId,
            title: title || (resolvedSender ? `Message from ${resolvedSender}` : "Agent Notification"),
            message: `${deliveryPrefix}${message}`,
            cwd: effectivePushCwd,
            strictProjectWindow: Boolean(resolvedCwd || reg?.workspace),
            asUser: as_user !== false,
            fromAgent: resolvedFromAgent || "",
            taskId: shouldResumeTask ? task_id : undefined,
            store: shouldResumeTask ? this.store : undefined,
          });
          delivery = "push";
          pushOutput = pushRes?.output || "";
          pushPid = pushRes?.pid || null;
          transport = pushRes?.transport || "";
          foregroundVisible = pushRes?.foregroundVisible;
          if (pushRes?.sessionId) {
            this._recordSessionIndex({
              engine: pushEngine,
              sessionId: pushRes.sessionId,
              cwd: effectivePushCwd,
              title: title || reg?.agentId || "",
            });
          }
          pushBaseline =
            pushRes && typeof pushRes === "object" && pushRes.baseline && typeof pushRes.baseline === "object"
              ? pushRes.baseline
              : preBaseline;
        } catch (err) {
          if (
            err?.issue === "invalid_session_id" ||
            err?.issue === "session_not_found" ||
            err?.issue === "ambiguous_session_id"
          ) {
            throw err;
          }
          pushError = err instanceof Error ? err.message : String(err);
          delivery = "inbox_fallback";
        }
      } else {
        pushError = probe.issue
          ? `Engine '${pushEngine}' unavailable for push (${probe.issue}): ${probe.nextStep || probe.detail || ""}`.trim()
          : `Engine '${pushEngine}' unavailable for push`;
        delivery = "inbox_fallback";
      }
    }

    let inboxEntry = null;
    if (delivery !== "push") {
      inboxEntry = this.store.enqueueMessage({
        toAgent: reg ? reg.agentId : cleanTo,
        fromAgent: resolvedFromAgent || "external",
        title: title || "Notification",
        content: resolvedReplyTo ? `[reply_to: ${resolvedReplyTo}]\n${message}` : message,
        taskId: task_id,
        delivery,
      });
    }

    let updatedTask = null;
    if (shouldResumeTask) {
      updatedTask = this.store.updateTask(task_id, {
        status: "working",
        statusMessage: `Input supplied by ${resolvedFromAgent || "caller"}`,
        ...(pushBaseline || {}),
        ...(pushPid ? { pid: pushPid, remoteStopSupported: true } : {}),
        ...(transport ? { transport } : {}),
        ...(typeof foregroundVisible === "boolean" ? { foregroundVisible } : {}),
      });
    }

    await this.audit({
      tool: "agent_notify",
      action: "send",
      toAgent: reg ? reg.agentId : cleanTo,
      fromAgent: resolvedFromAgent || undefined,
      delivery,
      transport: transport || undefined,
      foregroundVisible: typeof foregroundVisible === "boolean" ? foregroundVisible : undefined,
      taskId: task_id || undefined,
    });

    this.emitChange({
      type: "session_notified",
      engine: pushEngine || reg?.engine || "custom",
      sessionId: pushEngine && pushTargetId ? `${pushEngine}:${pushTargetId}` : reg ? reg.agentId : cleanTo,
      delivery,
      ...(transport ? { transport } : {}),
      ...(typeof foregroundVisible === "boolean" ? { foregroundVisible } : {}),
    });

    return this._withPiggyback(
      {
        ok: true,
        action: "send",
        toAgent: reg ? reg.agentId : cleanTo,
        ...(pushTargetId ? { sessionId: pushTargetId } : {}),
        delivery,
        ...(transport ? { transport } : {}),
        ...(typeof foregroundVisible === "boolean" ? { foregroundVisible } : {}),
        ...(pushOutput ? { pushOutput } : {}),
        ...(pushError ? { pushFallbackReason: pushError } : {}),
        ...(inboxEntry ? { messageId: inboxEntry.messageId } : {}),
        ...(updatedTask ? { task: this._formatTaskView(updatedTask) } : {}),
      },
      resolvedFromAgent
    );
  }
}

export function createAgentHub(options) {
  return new AgentHub(options);
}
