import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta } from "../core/protocol.js";
import { buildRemoteSessionUrl, buildRemoteWorkbenchLinks } from "../core/remote-links.js";
import { isHandoffAnchorRef, readHandoffSnapshot, resolveDefaultHandoffDir } from "../ui/handoff.js";
import { resolveAndReadSession } from "../agents/session-read.js";
import { readBotCatalog, resolveBotDataDir } from "../bots/catalog.js";

function withTaskRemoteLinks(result, { config, authContext, fallbackEngine = "" } = {}) {
  if (!result || typeof result !== "object") return result;
  const links = buildRemoteWorkbenchLinks({ config, authContext });
  const taskObj = result.task && typeof result.task === "object" ? result.task : null;
  const engine = taskObj?.engine || result.engine || fallbackEngine || "";
  const sessionId = taskObj?.sessionId || result.sessionId || taskObj?.result?.sessionId || "";
  const sessionUrl = buildRemoteSessionUrl({ config, authContext, engine, sessionId });
  return {
    ...result,
    workbenchUrl: links.workbenchUrl,
    ...(sessionUrl ? { sessionUrl } : {}),
    ...(taskObj
      ? {
          task: {
            ...taskObj,
            ...(sessionUrl ? { sessionUrl } : {}),
          },
        }
      : {}),
  };
}

function requireAgentReadCapability(auth, config, authContext) {
  if (!config.state.allowAgents) {
    throw new Error("ALLOW_AGENTS is disabled in LocalMCP settings.");
  }
  auth.requireReadAuth(authContext);
}

export function createAgentTools({ config, auth, agentHub, getAgentHub = null, ensureRoomService = null, getSessionController = null }) {
  const resolveHub = async () => (typeof getAgentHub === "function" ? getAgentHub() : agentHub);
  const resolveRoomService = async (hub) => {
    if (hub?.roomService) return hub.roomService;
    if (typeof ensureRoomService === "function") {
      return await ensureRoomService();
    }
    return null;
  };
  let fallbackSessionCtl = null;
  const resolveSessionController = async (hub) => {
    if (typeof getSessionController === "function") {
      return await getSessionController();
    }
    if (hub?.sessionController) return hub.sessionController;
    if (fallbackSessionCtl) return fallbackSessionCtl;
    const { createSessionController } = await import("../ui/sessions/controller.js");
    fallbackSessionCtl = createSessionController({
      config,
      agentHub: hub,
      enableTurnIndexer: false,
      enableBackgroundSync: false,
    });
    return fallbackSessionCtl;
  };
  return [
    {
      name: "agent_list",
      title: "List agents",
      description: "List or full-text search engines, projects, sessions, and tasks.",
      inputSchema: {
        type: "object",
        properties: {
          from_agent: { type: "string" },
          engine: { type: "string" },
          project: { type: "string" },
          room_id: { type: "string" },
          query: { type: "string" },
          include_sessions: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: 30 },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Listing local agents", "Agent directory ready", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        requireAgentReadCapability(auth, config, authContext);
        const hub = await resolveHub();
        if (args?.room_id) {
          const rs = await resolveRoomService(hub);
          if (rs) {
            const detail = rs.getRoomDetail(args.room_id);
            if (!detail) throw new Error(`Room not found: ${args.room_id}`);
            return okResult(JSON.stringify({ ok: true, ...detail }), { ok: true, ...detail });
          }
        }
        const raw = await hub.listAgents(args, { caller: authContext?.caller });
        const links = buildRemoteWorkbenchLinks({ config, authContext });
        const rooms = hub?.roomService ? hub.roomService.listRooms() : [];
        let bots = [];
        let botDiscoveryUnavailable = false;
        if (authContext?.kind !== "peer") {
          try {
            bots = await readBotCatalog(
              resolveBotDataDir({ config, homeDir: hub?.homeDir, env: hub?.env || process.env }),
              { query: args?.query, engine: args?.engine, project: args?.project }
            );
          } catch { botDiscoveryUnavailable = true; }
        }
        const terms = String(args?.query || "").toLowerCase().split(/\s+/).filter(Boolean);
        const registered = (Array.isArray(raw?.registered) ? raw.registered : []).filter((agent) => {
          const haystack = `${agent.agentId || ""} ${agent.engine || ""} ${agent.role || ""} ${agent.workspace || ""}`.toLowerCase();
          return terms.every((term) => haystack.includes(term));
        }).map((agent) => ({ ...agent, kind: "agent" }));
        const discoveredSessions = (Array.isArray(raw?.discoveredSessions) ? raw.discoveredSessions : []).map((session) => {
          if (authContext?.kind !== "peer") return session;
          const { preview, matchSnippet, ...metadata } = session;
          return metadata;
        });
        const sessions = discoveredSessions.map((session) => ({ ...session, kind: "session" }));
        const maxItems = Math.max(1, Math.min(Number(args?.limit) || 12, 30));
        const combined = [...bots, ...registered, ...sessions];
        const result = {
          ...raw,
          discoveredSessions,
          bots: bots.slice(0, maxItems),
          totalBots: bots.length,
          ...(botDiscoveryUnavailable ? { botDiscoveryUnavailable: true } : {}),
          agents: combined.slice(0, maxItems),
          agentsTruncated: combined.length > maxItems,
          ...(rooms.length > 0 ? { rooms } : {}),
          workbenchUrl: links.workbenchUrl,
          sessionUrlTemplate: links.sessionUrlTemplate,
        };
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_project",
      title: "Manage projects",
      description: "List/create/register projects.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "create", "register"] },
          project: { type: "string" },
          name: { type: "string" },
          path: { type: "string" },
          parent_dir: { type: "string" },
          git_init: { type: "boolean" },
          engines: { type: "array", items: { type: "string" } },
          engine: { type: "string" },
          query: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          from_agent: { type: "string" },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Managing agent project", "Agent project updated", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const action = typeof args?.action === "string" ? args.action.trim().toLowerCase() : "list";
        if (!action || action === "list") {
          requireAgentReadCapability(auth, config, authContext);
        } else {
          auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        }
        const hub = await resolveHub();
        const result = await hub.manageProject(args, { caller: authContext?.caller });
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_register",
      title: "Register agent",
      description: "Register/renew an agent.",
      inputSchema: {
        type: "object",
        properties: {
          agent_id: { type: "string" },
          aliases: { type: "array", items: { type: "string" } },
          engine: { type: "string" },
          role: { type: "string" },
          workspace: { type: "string" },
          delivery_mode: { type: "string", enum: ["push", "inbox"] },
          target_id: { type: "string" },
          status: { type: "string" },
          ttl_seconds: { type: "integer", minimum: 60, maximum: 604800 },
          from_agent: { type: "string" },
          control_pin: { type: "string" },
        },
        required: ["agent_id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Registering agent", "Agent registered", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        const hub = await resolveHub();
        const result = await hub.registerAgent(args, { caller: authContext?.caller });
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_dispatch",
      title: "Dispatch task to an agent",
      description: "Dispatch a task to an agent or engine; returns sessionUrl for live Remote Workbench preview.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string" },
          engine: { type: "string" },
          prompt: { type: "string" },
          project: { type: "string" },
          cwd: { type: "string" },
          create_project: { type: "boolean" },
          git_init: { type: "boolean" },
          new_session: { type: "boolean" },
          interrupt: { type: "boolean" },
          delivery_mode: { type: "string", enum: ["auto", "steer", "queue", "interrupt"] },
          title: { type: "string" },
          model: { type: "string" },
          effort: { type: "string" },
          profile: { type: "string" },
          preset: { type: "string", enum: ["handoff", "advisor", "committee"] },
          as_user: { type: "boolean" },
          headless: { type: "boolean" },
          wait_seconds: { type: "integer", minimum: 0, maximum: 20 },
          ttl_seconds: { type: "integer", minimum: 60, maximum: 604800 },
          from_agent: { type: "string", description: "Caller." },
          from_session: { type: "string" },
          reply_to: { type: "string" },
          room_id: { type: "string" },
          control_pin: { type: "string" },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Dispatching agent task", "Agent task dispatched", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        const hub = await resolveHub();
        if (args?.room_id) {
          const rs = await resolveRoomService(hub);
          if (rs) {
            const roomRes = await rs.dispatchRoomFromMcp({
              roomId: args.room_id,
              target: args.target || "",
              prompt: args.prompt,
              preset: args.preset || "",
              fromAgent: args.from_agent || authContext?.caller?.id || "",
            });
            return okResult(JSON.stringify(roomRes), roomRes);
          }
        }
        const raw = await hub.dispatchTask(args, { caller: authContext?.caller });
        const result = withTaskRemoteLinks(raw, { config, authContext, fallbackEngine: args?.engine || "" });
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_result",
      title: "Agent task result",
      description: "Query, cancel, or report task results.",
      inputSchema: {
        type: "object",
        properties: {
          task_id: { type: "string" },
          action: { type: "string", enum: ["get", "cancel", "complete", "fail", "input_required"] },
          message: { type: "string" },
          result_text: { type: "string" },
          output_cursor: { type: "integer", minimum: 0 },
          max_chars: { type: "integer", minimum: 200, maximum: 32000 },
          from_agent: { type: "string" },
          from_session: { type: "string" },
          control_pin: { type: "string" },
        },
        required: ["task_id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Checking agent task result", "Agent task status ready", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const action = typeof args?.action === "string" ? args.action.trim().toLowerCase() : "get";
        if (!action || action === "get") {
          requireAgentReadCapability(auth, config, authContext);
        } else {
          auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        }
        const hub = await resolveHub();
        const raw = await hub.getOrUpdateResult(args, { caller: authContext?.caller });
        const result = withTaskRemoteLinks(raw, { config, authContext });
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_notify",
      title: "Notify agent or inbox",
      description: "Send, steer, or interrupt sessions, read session history, inbox, or room context, or queue async ask_user questions.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["send", "steer", "interrupt", "inbox", "session_read", "room_read", "room_post", "ask_user"] },
          to_agent: { type: "string" },
          engine: { type: "string" },
          message: { type: "string" },
          title: { type: "string" },
          cwd: { type: "string" },
          as_user: { type: "boolean" },
          delivery_mode: { type: "string", enum: ["auto", "steer", "queue", "interrupt"] },
          interrupt: { type: "boolean" },
          task_id: { type: "string" },
          from_agent: { type: "string" },
          from_session: { type: "string" },
          reply_to: { type: "string" },
          room_id: { type: "string" },
          anchor: { type: "string" },
          options: { type: "array", items: { type: "string" } },
          multi_select: { type: "boolean" },
          policy_ack: { type: "string" },
          mark_read: { type: "boolean" },
          include_read: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Delivering agent notification", "Agent notification complete", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const action = typeof args?.action === "string" ? args.action.trim().toLowerCase() : "";
        if (action === "ask_user") {
          auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
          const hub = await resolveHub();
          const rs = await resolveRoomService(hub);
          if (!rs) throw new Error("Room service is unavailable.");
          const res = await rs.createPendingQuestion({
            roomId: args.room_id || "",
            sessionKey: args.reply_to || args.from_session || "",
            callerAgent: args.from_agent || authContext?.caller?.id || "agent",
            engine: args.engine || "",
            title: args.title || args.message || "",
            contextSummary: args.message || "",
            options: Array.isArray(args.options) ? args.options : [],
            multiSelect: Boolean(args.multi_select),
          });
          return okResult(JSON.stringify(res), res);
        }
        if (action === "session_read") {
          requireAgentReadCapability(auth, config, authContext);
          const hub = await resolveHub();
          const res = await resolveAndReadSession({
            target: args.to_agent || "",
            engine: args.engine || "",
            limit: args.limit,
            anchor: args.anchor || "",
            agentHub: hub,
            getSessionController: () => resolveSessionController(hub),
            config,
            authContext,
          });
          return okResult(JSON.stringify(res), res);
        }
        if (action === "room_read") {
          requireAgentReadCapability(auth, config, authContext);
          const externalRoomRead = authContext?.kind === "peer" && authContext?.contactType === "contact" && authContext?.externalRoomPost === true;
          if (args?.anchor && isHandoffAnchorRef(args.anchor)) {
            if (externalRoomRead) throw new Error("Handoff snapshots are private.");
            const handoffDir = resolveDefaultHandoffDir(agentHub?.homeDir || config?.state?.homedir);
            const snap = readHandoffSnapshot(args.anchor, { handoffDir });
            if (!snap) throw new Error(`Handoff snapshot not found: ${args.anchor}`);
            const payload = { ok: true, kind: "handoff_snapshot", handoff: snap };
            return okResult(JSON.stringify(payload), payload);
          }
          const hub = await resolveHub();
          const rs = await resolveRoomService(hub);
          if (!rs) throw new Error("Room service is unavailable.");
          const res = rs.readRoomContext({
            roomId: args.room_id || "",
            anchor: args.anchor || "",
            limit: args.limit || 20,
          });
          if (externalRoomRead) {
            rs.resolveExternalRoomMember(res.room?.id || "", authContext.peerDeviceId || "", "");
            const safe = { ok: true, room: { id: res.room.id, title: res.room.title }, anchor: res.anchor, targetSeq: res.targetSeq,
              roster: res.roster.map(({ alias, displayName, nickname, kind, role }) => ({ alias, displayName, nickname, kind, role })),
              messages: res.messages.map(({ id, seq, senderAlias, role, kind, content, createdAt }) => ({ id, seq, senderAlias, role, kind, content, createdAt })) };
            return okResult(JSON.stringify(safe), safe);
          }
          return okResult(JSON.stringify(res), res);
        }
        if (action === "room_post") {
          const externalRoomPost = authContext?.kind === "peer" && authContext?.permission === "readonly" &&
            authContext?.contactType === "contact" && authContext?.externalRoomPost === true;
          if (externalRoomPost) {
            if (!config.state.allowAgents) throw new Error("ALLOW_AGENTS is disabled in LocalMCP settings.");
          } else {
            auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
          }
          const hub = await resolveHub();
          const rs = await resolveRoomService(hub);
          if (!rs) throw new Error("Room service is unavailable.");
          const externalMember = externalRoomPost
            ? rs.resolveExternalRoomMember(args.room_id || "", authContext.peerDeviceId || "", args.from_agent || "")
            : null;
          const res = await rs.postAgentMessage(args.room_id || "", {
            ...(externalMember ? { memberId: externalMember.id } : {}),
            alias: externalMember?.alias || args.from_agent || authContext?.caller?.id || "agent",
            content: args.message || "",
            taskId: args.task_id || "",
            source: "room_post",
            caller: authContext?.caller || null,
            peerDeviceId: authContext?.peerDeviceId || "",
          });
          return okResult(JSON.stringify(res), res);
        }
        if (action === "inbox" && !args?.mark_read) {
          requireAgentReadCapability(auth, config, authContext);
        } else {
          auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        }
        const hub = await resolveHub();
        const result = await hub.notifyOrInbox(args, { caller: authContext?.caller });
        return okResult(JSON.stringify(result), result);
      },
    },
  ];
}
