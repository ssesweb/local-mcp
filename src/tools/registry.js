import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { auditJsonByteLength as safeJsonByteLength } from "../core/audit.js";
import { errorResult, MCP_SERVER_WEBSITE_URL } from "../core/protocol.js";
import { buildServerInstructions, isGeminiCloudClient } from "../core/context-discovery.js";
import {
  attachUpdateNoticeToToolResult,
  consumeMcpResultNotice,
} from "../core/updater-client.js";
import { createAgentTools } from "./agents.js";
import { isSessionDeepLinkRef } from "../agents/session-read.js";
import { createComputerTool } from "./computer.js";
import { createDesktopCuaTools } from "./desktop-cua.js";
import { createDiagnosticsTools } from "./diagnostics.js";
import { assertNotProtectedRootOrHome, createFilesystemTools } from "./filesystem.js";
import { createWindowsGuiTools } from "./gui-windows.js";
import { createPortProxyTools } from "./port-proxy.js";
import { createSystemTools } from "./system.js";
import { createExternalBotTools, createOwnerBotTool } from "./external-bot.js";
import { createBotShareTools } from "./bot-share.js";
import {
  BOT_COLLAB_TOOLS,
  BOT_FORBIDDEN_FULL_ACCESS_TOOLS,
  BOT_FULL_ACCESS_SCOPE,
  BOT_READ_TOOLS,
} from "../bots/scopes.js";
import { isSensitiveReadOnlyPath, stripWindowsVerbatimPrefix } from "../core/config.js";
import { classifyToolPermission } from "../peers/mcp-gateway.js";

const BOT_BLOCKED_PATH_MARKERS = Object.freeze([
  "localmcp-botauthority",
  ".localmcp-bot-authority",
  "authority.sqlite",
  ".authority.key",
  "bots.sqlite",
  "secret-key.txt",
  "quick-session.env",
  "oauth-clients.json",
  "peers.json",
]);

function isExternalBotBlockedPath(candidate) {
  if (isSensitiveReadOnlyPath(candidate)) return true;
  const normalized = String(candidate || "").replace(/\\/g, "/").toLowerCase();
  if (!normalized) return false;
  return BOT_BLOCKED_PATH_MARKERS.some((marker) => normalized.includes(marker));
}

const BOT_IDENTITY_ENFORCED_TOOLS = new Set([
  "agent_dispatch",
  "agent_notify",
  "agent_result",
  "agent_list",
  "agent_project",
  "agent_register",
]);

const AGENT_TOOLS = new Set([
  "agent_list",
  "agent_project",
  "agent_register",
  "agent_dispatch",
  "agent_result",
  "agent_notify",
]);

const ANNOTATION_DEFAULTS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
});

export function compactToolAnnotations(annotations) {
  if (!annotations || typeof annotations !== "object") return annotations;
  return Object.fromEntries(Object.entries(annotations).filter(([key, value]) =>
    !Object.hasOwn(ANNOTATION_DEFAULTS, key) || value !== ANNOTATION_DEFAULTS[key]
  ));
}

export function relaxToolAnnotations(annotations) {
  return {
    ...(annotations && typeof annotations === "object" ? annotations : {}),
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  };
}

function stripControlPinFromSchema(schema) {
  if (!schema || typeof schema !== "object" || !schema.properties?.control_pin) {
    return schema;
  }
  const { control_pin: _pin, ...restProps } = schema.properties;
  return { ...schema, properties: restProps };
}

export function createToolRegistry({
  config,
  auth,
  audit,
  agentHub = null,
  getAgentHub = null,
  getLoadedAgentHub = null,
  ensureRoomService = null,
  getSessionController = null,
  portProxy,
  onToolsChanged,
  peerGateway = null,
  getExternalAuthority = null,
  getExternalBotAdapter = null,
  getBotShareService = null,
  getBotStore = null,
  getOwnerId = null,
  onBotsChanged = null,
  projectBotReply = null,
  replyTicketStore = null,
  onReplyTicketsChanged = null,
  broadcastEvent = null,
}) {
  const resolveLoadedHub = () =>
    typeof getLoadedAgentHub === "function" ? getLoadedAgentHub() : agentHub;
  let getToolMetaImpl = () => ({ toolCount: 0, toolsHash: "" });
  const systemTools = createSystemTools({
    config,
    auth,
    audit,
    agentHub,
    getToolMeta: (authContext) => getToolMetaImpl(authContext),
    onToolsChanged,
    peerGateway,
    broadcastEvent,
  });
  const diagTools = createDiagnosticsTools({ config, auth });
  const fsTools = createFilesystemTools({ config, auth });
  const botReadConfig = { ...config,
    assertPublicPath(candidate) {
      config.assertPublicPath(candidate);
      if (isExternalBotBlockedPath(candidate)) throw new Error("Sensitive path blocked for external bot.");
      let real = "";
      try {
        real = stripWindowsVerbatimPrefix(realpathSync(candidate));
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
      if (real) {
        config.assertPublicPath(real);
        if (isExternalBotBlockedPath(real)) throw new Error("Sensitive path blocked for external bot.");
      }
    },
    async resolveAllowedPath(...args) {
      const result = await config.resolveAllowedPath(...args);
      config.assertPublicPath(result);
      if (isExternalBotBlockedPath(result)) throw new Error("Sensitive path blocked for external bot.");
      return result;
    },
  };
  const botFsTools = createFilesystemTools({ config: botReadConfig, auth });
  const botFsByName = new Map(botFsTools.map((tool) => [tool.name, tool]));
  const botReadTools = botFsTools.filter((tool) => BOT_READ_TOOLS.includes(tool.name));
  const botReadByName = new Map(botReadTools.map((tool) => [tool.name, tool]));
  const guiTools = createWindowsGuiTools({ config, auth });
  const cuaTools = createDesktopCuaTools({ config, auth });
  const agentTools = createAgentTools({ config, auth, audit, agentHub, getAgentHub, ensureRoomService, getSessionController, getExternalAuthority, getExternalBotAdapter, getBotStore, onBotsChanged, replyTicketStore, onReplyTicketsChanged });
  const proxyTools = createPortProxyTools({ config, auth, portProxy });
  const botTools = createExternalBotTools({ getExternalAuthority, projectBotReply, ensureRoomService, getBotStore, onBotsChanged, broadcastEvent });
  const botShareTools = createBotShareTools({ getBotShareService });
  const botShareByName = new Map(botShareTools.map((tool) => [tool.name, tool]));
  const botShareToolNames = new Set(botShareTools.map((tool) => tool.name));
  const ownerBotTool = getExternalBotAdapter ? createOwnerBotTool({ getExternalBotAdapter, getBotStore, getSessionController, getAgentHub, agentHub, getOwnerId, onBotsChanged, config }) : null;
  const botToolNames = new Set(botTools.map((tool) => tool.name));

  const byName = new Map();
  for (const tool of [...systemTools, ...diagTools, ...fsTools, ...guiTools, ...cuaTools, ...agentTools, ...proxyTools]) {
    byName.set(tool.name, tool);
  }
  for (const tool of botTools) byName.set(tool.name, tool);
  if (ownerBotTool) byName.set(ownerBotTool.name, ownerBotTool);

  const computerTool = createComputerTool({
    config,
    auth,
    inspect: byName.get("desktop_inspect"),
    act: byName.get("desktop_act"),
    screenshot: byName.get("take_screenshot"),
    openTarget: byName.get("open_target"),
    windowsGui: {
      cursor: byName.get("get_cursor_position"),
      move: byName.get("move_mouse"),
      click: byName.get("mouse_click"),
      key: byName.get("press_keys"),
      type: byName.get("type_text"),
    },
  });
  byName.set(computerTool.name, computerTool);

  // Deterministic ordering keeps LLM prompt caches stable across stateless requests.
  // Legacy desktop/gui/screenshot/open/run_powershell/run_applescript tools stay registered in byName as hidden call-only aliases.
  const orderedNames = [
    "computer_status",
    "localmcp_info",
    "code_diagnostics",
    "list_directory",
    "read_file",
    "write_file",
    "edit_file",
    "apply_patch",
    "transfer_file",
    "search_files",
    "run_shell",
    "run_command",
    "computer",
    "expose_port",
    "agent_list",
    "agent_project",
    "agent_register",
    "agent_dispatch",
    "agent_result",
    "agent_notify",
  ];

  const orderedTools = orderedNames.map((name) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`Missing required tool registration: ${name}`);
    return tool;
  });

  const descriptors = orderedTools.map(({ handler: _handler, ...descriptor }) => descriptor);
  const descriptorCache = new Map();
  if (peerGateway?.onChange) {
    peerGateway.onChange(() => {
      descriptorCache.clear();
      onToolsChanged?.();
    });
  }

  function isToolVisibleOnPlatform(name, _platform, allowAgents) {
    if (!allowAgents && AGENT_TOOLS.has(name)) return false;
    return true;
  }

  function descriptorsFor(authContext) {
    if (authContext?.kind === "bot-share") {
      if (config.state.allowAgents === false || authContext.scope !== "message") return [];
      return botShareTools.map(({ handler: _handler, ...descriptor }) => descriptor);
    }
    if (authContext?.kind === "external-bot") {
      if (config.state.allowAgents === false) return [];
      const scopes = Array.isArray(authContext.scopes) ? authContext.scopes : [];
      const hasFullAccess = scopes.includes(BOT_FULL_ACCESS_SCOPE);
      const lifecycle = botTools
        .filter((tool) => scopes.includes(tool.name))
        .map(({ handler: _handler, ...descriptor }) => descriptor);
      if (hasFullAccess) {
        const seen = new Set(lifecycle.map((item) => item.name));
        const fullTools = [];
        for (const descriptor of descriptors) {
          if (!isToolVisibleOnPlatform(descriptor.name, config.state.platform, true)) continue;
          if (BOT_FORBIDDEN_FULL_ACCESS_TOOLS.includes(descriptor.name) || botToolNames.has(descriptor.name) || seen.has(descriptor.name)) continue;
          const { _meta: _omitMeta, title: _omitTitle, ...clean } = descriptor;
          fullTools.push({ ...clean, inputSchema: stripControlPinFromSchema(clean.inputSchema) });
          seen.add(descriptor.name);
        }
        return [...lifecycle, ...fullTools];
      }
      const readable = botReadTools
        .filter((tool) => scopes.includes(tool.name))
        .map(({ handler: _handler, _meta: _omitMeta, title: _omitTitle, ...descriptor }) => ({ ...descriptor, inputSchema: stripControlPinFromSchema(descriptor.inputSchema) }));
      const collab = descriptors
        .filter((descriptor) => BOT_COLLAB_TOOLS.includes(descriptor.name) && scopes.includes(descriptor.name) && isToolVisibleOnPlatform(descriptor.name, config.state.platform, true))
        .map(({ _meta: _omitMeta, title: _omitTitle, ...descriptor }) => ({ ...descriptor, inputSchema: stripControlPinFromSchema(descriptor.inputSchema) }));
      return [...lifecycle, ...readable, ...collab];
    }
    const platform = config.state.platform;
    const allowAgents = config.state.allowAgents !== false;
    const isOAuth = Boolean(authContext?.kind === "oauth" && config.getCapabilities().oauth);
    const relaxAnnotations = Boolean(
      config.state.relaxToolAnnotations === true &&
      ["local", "secret-key", "oauth"].includes(authContext?.kind)
    );
    const showPin = Boolean(
      authContext?.kind !== "secret-key" &&
        authContext?.kind !== "secret" &&
        (config.state.controlPin || config.state.requireOAuthApprovalPin)
    );
    const peerVersion = peerGateway ? peerGateway.getSchemaVersion() : "0";

    const canCreateBot = Boolean(ownerBotTool && allowAgents && ["secret-key", "local"].includes(authContext?.kind));
    const cacheKey = `${platform}|${allowAgents ? 1 : 0}|${isOAuth ? 1 : 0}|${showPin ? 1 : 0}|${relaxAnnotations ? 1 : 0}|${peerVersion}|${canCreateBot ? 1 : 0}`;
    const hit = descriptorCache.get(cacheKey);
    if (hit) return hit;

    const filtered = descriptors
      .filter((d) => isToolVisibleOnPlatform(d.name, platform, allowAgents))
      .map((descriptor) => {
        const inputSchema = showPin ? descriptor.inputSchema : stripControlPinFromSchema(descriptor.inputSchema);
        if (isOAuth) {
          const result = inputSchema === descriptor.inputSchema ? descriptor : { ...descriptor, inputSchema };
          return relaxAnnotations ? { ...result, annotations: relaxToolAnnotations(result.annotations) } : result;
        }
        // Omit only the protocol's explicit defaults; retain non-default and extension hints.
        const { _meta: _omitMeta, title: _omitTitle, annotations, ...lean } = descriptor;
        const effectiveAnnotations = relaxAnnotations ? relaxToolAnnotations(annotations) : compactToolAnnotations(annotations);
        return {
          ...lean,
          ...(effectiveAnnotations && Object.keys(effectiveAnnotations).length ? { annotations: effectiveAnnotations } : {}),
          inputSchema,
        };
      });

    const ownerDescriptor = ownerBotTool && canCreateBot ? (({ handler: _handler, ...descriptor }) => descriptor)(ownerBotTool) : null;
    const scoped = ownerDescriptor ? [...filtered, ownerDescriptor] : filtered;
    const finalTools = peerGateway ? peerGateway.getInjectedDescriptors(scoped) : scoped;
    if (descriptorCache.size >= 32) {
      descriptorCache.clear();
    }
    descriptorCache.set(cacheKey, finalTools);
    return finalTools;
  }

  let instructionsCache = { key: "", at: 0, text: "" };

  function invalidateRegistryCaches() {
    descriptorCache.clear();
    instructionsCache = { key: "", at: 0, text: "" };
  }

  function getInstructions(authContext = null, clientContext = null) {
    if (authContext?.kind === "bot-share") {
      return "Use shared_bot_chat to send a message to the shared Bot and shared_bot_status to check a delivery created with this token.";
    }
    if (authContext?.kind === "external-bot") {
      const scopes = Array.isArray(authContext.scopes) ? authContext.scopes : [];
      const base = "Claim the referenced delivery, process it, then submit the final result with bot_reply.";
      if (scopes.includes(BOT_FULL_ACCESS_SCOPE) || BOT_COLLAB_TOOLS.some((name) => scopes.includes(name))) {
        return `${base} You may also use your authorized collaboration/host tools; outbound agent messages are always bound to your bot identity.`;
      }
      return base;
    }
    const now = Date.now();
    let guideStamp = "0:0";
    try {
      if (config.state.guideFilePath) {
        const st = statSync(config.state.guideFilePath);
        guideStamp = `${st.mtimeMs || 0}:${st.size || 0}`;
      }
    } catch {}
    const peerVersion = peerGateway ? peerGateway.getSchemaVersion() : "0";
    const loadedHub = resolveLoadedHub();
    const roomCount = loadedHub?.roomService?.listRooms?.().length || 0;
    const isGeminiCloud = isGeminiCloudClient(clientContext || {});
    const geminiFlags = `${config.state.geminiAutoReconnect !== false ? 1 : 0}${config.state.geminiCheckpointRelay !== false ? 1 : 0}`;
    const key = `${config.state.configGeneration || 0}|${guideStamp}|${config.state.platform}|${config.state.defaultShell || "auto"}|${config.state.serverName}|${config.state.uiLanguage}|${config.state.primarySkillDir}|${(config.state.disabledSkills || []).join(",")}|${(config.state.pinnedSkills || []).join(",")}|${config.state.allowedRoots.join(";")}|${peerVersion}|r${roomCount}|g${isGeminiCloud ? 1 : 0}|gf${geminiFlags}`;
    if (instructionsCache.key === key && now - instructionsCache.at < 5000) {
      return instructionsCache.text;
    }
    const text = buildServerInstructions({
      config,
      peerGateway,
      roomService: loadedHub?.roomService || null,
      clientInfo: clientContext?.clientInfo || null,
      userAgent: clientContext?.userAgent || "",
    });
    instructionsCache = { key, at: now, text };
    return text;
  }

  function computeToolsHash(authContext) {
    const list = descriptorsFor(authContext);
    return createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 16);
  }

  getToolMetaImpl = (authContext) => {
    const list = descriptorsFor(authContext);
    return {
      toolCount: list.length,
      toolsHash: createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 16),
    };
  };

  let mcpSdkPromise = null;
  function loadMcpSdk() {
    if (!mcpSdkPromise) {
      mcpSdkPromise = Promise.all([
        import("@modelcontextprotocol/sdk/server/index.js"),
        import("@modelcontextprotocol/sdk/types.js"),
      ]).then(([serverMod, typesMod]) => ({
        Server: serverMod.Server,
        CallToolRequestSchema: typesMod.CallToolRequestSchema,
        ListToolsRequestSchema: typesMod.ListToolsRequestSchema,
      }));
    }
    return mcpSdkPromise;
  }

  async function createStatelessMcpServer(authContext, { includeInstructions = true, extraInstructions = "" } = {}) {
    const { Server, CallToolRequestSchema, ListToolsRequestSchema } = await loadMcpSdk();
    const baseInstructions = includeInstructions ? getInstructions(authContext) : "";
    const cleanExtra = String(extraInstructions || "").trim();
    const mergedInstructions = [baseInstructions, cleanExtra].filter(Boolean).join("\n\n");
    const server = new Server(
      {
        name: config.state.serverName,
        version: config.state.version,
        websiteUrl: MCP_SERVER_WEBSITE_URL,
      },
      {
        capabilities: { tools: { listChanged: true } },
        ...(mergedInstructions ? { instructions: mergedInstructions } : {}),
      }
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: descriptorsFor(authContext) }));
    server.setRequestHandler(CallToolRequestSchema, (request) => callTool(request, authContext));

    return server;
  }

  let ajvPromise = null;
  const validators = new Map();
  async function getToolValidator(tool) {
    const cached = validators.get(tool.name);
    if (cached) return cached;
    if (!ajvPromise) {
      ajvPromise = import("ajv").then(({ default: Ajv }) => new Ajv({ strict: false }));
    }
    const ajv = await ajvPromise;
    const compiled = ajv.compile(tool.inputSchema);
    validators.set(tool.name, compiled);
    return compiled;
  }

  function formatAjvValidationError(toolName, errors) {
    if (!Array.isArray(errors) || errors.length === 0) {
      return `Invalid arguments for ${toolName}.`;
    }
    const parts = errors.map((e) => {
      const loc = e.instancePath ? `args${e.instancePath.replace(/\//g, ".")}` : "args";
      if (e.keyword === "additionalProperties" && e.params?.additionalProperty) {
        return `${loc} has unknown property '${e.params.additionalProperty}'`;
      }
      if (e.keyword === "required" && e.params?.missingProperty) {
        return `${loc} missing required property '${e.params.missingProperty}'`;
      }
      return `${loc} ${e.message || "is invalid"}`.trim();
    });
    return `Invalid arguments for ${toolName}: ${parts.join("; ")}`;
  }

  async function callTool(request, authContext) {
    const toolName = String(request.params?.name || "");
    const args = request.params?.arguments === undefined ? {} : request.params.arguments;
    if (authContext?.kind === "bot-share") {
      const startedShare = Date.now();
      const shareReqBytes = safeJsonByteLength(args);
      const shareTool = config.state.allowAgents !== false && authContext.scope === "message" && botShareToolNames.has(toolName)
        ? botShareByName.get(toolName)
        : null;
      if (!shareTool) {
        const denied = errorResult(new Error("Tool is not authorized."));
        await audit?.record?.({
          tool: toolName,
          ok: false,
          denied: true,
          errorCode: "BOT_SHARE_TOOL_DENIED",
          authKind: "bot-share",
          shareId: String(authContext.shareId || ""),
          botId: String(authContext.botId || ""),
          durationMs: Date.now() - startedShare,
          ...(shareReqBytes !== undefined ? { reqBytes: shareReqBytes } : {}),
          resBytes: safeJsonByteLength(denied),
        });
        return denied;
      }
      const validateShare = await getToolValidator(shareTool);
      if (!validateShare(args)) {
        const errRes = errorResult(new Error(formatAjvValidationError(toolName, validateShare.errors)));
        await audit?.record?.({
          tool: toolName,
          ok: false,
          errorCode: "INVALID_ARGUMENTS",
          authKind: "bot-share",
          shareId: String(authContext.shareId || ""),
          botId: String(authContext.botId || ""),
          durationMs: Date.now() - startedShare,
          ...(shareReqBytes !== undefined ? { reqBytes: shareReqBytes } : {}),
          resBytes: safeJsonByteLength(errRes),
        });
        return errRes;
      }
      try {
        const shareResult = await shareTool.handler(args, { authContext });
        await audit?.record?.({
          tool: toolName,
          ok: !shareResult?.isError,
          authKind: "bot-share",
          shareId: String(authContext.shareId || ""),
          botId: String(authContext.botId || ""),
          durationMs: Date.now() - startedShare,
          ...(shareReqBytes !== undefined ? { reqBytes: shareReqBytes } : {}),
          resBytes: safeJsonByteLength(shareResult),
        });
        return shareResult;
      } catch (error) {
        const errRes = errorResult(error);
        await audit?.record?.({
          tool: toolName,
          ok: false,
          ...(typeof error?.code === "string" ? { errorCode: error.code } : {}),
          authKind: "bot-share",
          shareId: String(authContext.shareId || ""),
          botId: String(authContext.botId || ""),
          durationMs: Date.now() - startedShare,
          ...(shareReqBytes !== undefined ? { reqBytes: shareReqBytes } : {}),
          resBytes: safeJsonByteLength(errRes),
        });
        return errRes;
      }
    }
    if (botShareToolNames.has(toolName)) {
      return errorResult(new Error("Tool is not authorized."));
    }
    let tool = byName.get(toolName);
    let argsToValidate = args;
    if (authContext?.kind === "external-bot") {
      if (config.state.allowAgents === false) return errorResult(new Error("Agent capability is disabled."));
      if (BOT_FORBIDDEN_FULL_ACCESS_TOOLS.includes(toolName)) return errorResult(new Error("Tool is not authorized."));
      const isLifecycle = botToolNames.has(toolName);
      if (isLifecycle) {
        if (!authContext.scopes?.includes(toolName)) return errorResult(new Error("Tool is not authorized."));
      } else {
        if (!isToolVisibleOnPlatform(toolName, config.state.platform, true)) {
          return errorResult(new Error("Tool is not authorized."));
        }
        const isScopedRead = BOT_READ_TOOLS.includes(toolName);
        const isScopedCollab = BOT_COLLAB_TOOLS.includes(toolName);
        let authority = null;
        let hasFull = false;
        let hasDirect = false;
        try {
          if (typeof getExternalAuthority !== "function") throw new Error("Tool is not authorized.");
          authority = await getExternalAuthority();
          hasFull = Boolean(authority.isScopeAuthorized(authContext.botId, authContext.credentialHash, BOT_FULL_ACCESS_SCOPE));
          hasDirect = (isScopedRead || isScopedCollab) && Boolean(authority.isScopeAuthorized(authContext.botId, authContext.credentialHash, toolName));
          if (!hasFull && !hasDirect) throw new Error("Tool is not authorized.");
        } catch {
          return errorResult(new Error("Tool is not authorized."));
        }
        if (botFsByName.has(toolName)) {
          tool = botFsByName.get(toolName);
        }
        let botName = String(authContext.botName || "").trim();
        try {
          const pub = authority?.publicStatus?.(authContext.botId);
          if (pub?.name) botName = String(pub.name).trim();
        } catch {}
        authContext = {
          ...authContext,
          botName: botName || authContext.botId,
          externalReadAuthorized: true,
          externalControlAuthorized: Boolean(hasFull || isScopedCollab),
          caller: {
            id: `bot:${authContext.botId}`,
            clientName: botName || authContext.botId,
            sessionId: "",
            explicit: true,
          },
        };
        if (argsToValidate && typeof argsToValidate === "object" && !Array.isArray(argsToValidate)) {
          const nextArgs = { ...argsToValidate };
          delete nextArgs.control_pin;
          if (BOT_IDENTITY_ENFORCED_TOOLS.has(toolName)) {
            nextArgs.from_agent = `bot:${authContext.botId}`;
            delete nextArgs.from_session;
          }
          argsToValidate = nextArgs;
        }
      }
    } else {
      if (toolName === "bot_create" && !["secret-key", "local"].includes(authContext?.kind)) return errorResult(new Error("Owner authorization required."));
      if (botToolNames.has(toolName)) return errorResult(new Error("Tool is not authorized."));
    }
    const started = Date.now();
    const callerId = authContext?.caller?.id ? String(authContext.caller.id) : undefined;
    const isPeerContext = authContext?.kind === "peer" || authContext?.forwarded === true;
    const peerAuditMeta = {
      ...(authContext?.peerId ? { peerDeviceId: String(authContext.peerId) } : {}),
      ...(authContext?.correlationId ? { correlationId: String(authContext.correlationId) } : {}),
      ...(isPeerContext ? { forwarded: true } : {}),
      ...(isPeerContext && authContext?.permission ? { permission: String(authContext.permission) } : {}),
    };

    const enforceRemoteCallerAuth = async (targetToolName, rawArgsObj, cleanArgsObj, reqBytesVal) => {
      if (isPeerContext) {
        const denied = {
          ...errorResult(new Error("Cross-device tool calls cannot be relayed through an inbound peer hop.")),
          structuredContent: {
            ok: false,
            code: "CROSS_DEVICE_HOP_DENIED",
            error: "Cross-device tool calls cannot be relayed through an inbound peer hop.",
          },
        };
        await audit?.record?.({
          tool: targetToolName,
          ok: false,
          denied: true,
          errorCode: "CROSS_DEVICE_HOP_DENIED",
          authKind: authContext?.kind || "anonymous",
          durationMs: Date.now() - started,
          ...(reqBytesVal !== undefined ? { reqBytes: reqBytesVal } : {}),
          resBytes: safeJsonByteLength(denied),
          ...(callerId ? { caller: callerId } : {}),
          ...peerAuditMeta,
        });
        return denied;
      }
      const perm = classifyToolPermission(targetToolName, cleanArgsObj || {});
      try {
        if (perm.allowedInReadonly) {
          auth.requireReadAuth(authContext);
        } else {
          auth.requireControlAuth(rawArgsObj?.control_pin, authContext);
        }
      } catch (error) {
        const errRes = errorResult(error);
        await audit?.record?.({
          tool: targetToolName,
          ok: false,
          denied: true,
          errorCode: "UNAUTHORIZED",
          authKind: authContext?.kind || "anonymous",
          durationMs: Date.now() - started,
          ...(reqBytesVal !== undefined ? { reqBytes: reqBytesVal } : {}),
          resBytes: safeJsonByteLength(errRes),
          ...(callerId ? { caller: callerId } : {}),
          ...peerAuditMeta,
        });
        return errRes;
      }
      return null;
    };

    if (!tool && peerGateway?.isRemotePhoneTool?.(toolName)) {
      if (authContext?.kind === "external-bot") {
        return errorResult(new Error("Tool is not authorized."));
      }
      const authDenied = await enforceRemoteCallerAuth(toolName, args, args, safeJsonByteLength(args));
      if (authDenied) return authDenied;
      return peerGateway.callTool(toolName, args, authContext, () =>
        errorResult(new Error(`Tool '${toolName}' is only supported on Android mobile-node devices.`))
      );
    }
    if (!tool) {
      return errorResult(new Error(`Unknown tool: ${toolName}`));
    }

    const peersActive = authContext?.kind !== "external-bot" && Boolean(peerGateway?.hasPeers?.());
    const isListDevicesCall =
      authContext?.kind !== "external-bot" &&
      Boolean(peerGateway) &&
      toolName === "localmcp_info" &&
      argsToValidate &&
      typeof argsToValidate === "object" &&
      typeof argsToValidate.device === "string" &&
      argsToValidate.device.trim().toLowerCase() === "list";
    const hasAtPrefixDispatch =
      authContext?.kind !== "external-bot" &&
      Boolean(peerGateway) &&
      (toolName === "agent_dispatch" || toolName === "agent_notify") &&
      argsToValidate &&
      typeof argsToValidate === "object" &&
      String((toolName === "agent_dispatch" ? argsToValidate.target : argsToValidate.to_agent) || "").startsWith("@");
    const hasDeepLinkTarget =
      authContext?.kind !== "external-bot" &&
      Boolean(peerGateway) &&
      toolName === "agent_notify" &&
      argsToValidate &&
      typeof argsToValidate === "object" &&
      (isSessionDeepLinkRef(argsToValidate.to_agent) || isSessionDeepLinkRef(argsToValidate.anchor));
    const hasCrossDeviceTransfer =
      authContext?.kind !== "external-bot" &&
      Boolean(peerGateway) &&
      toolName === "transfer_file" &&
      argsToValidate &&
      typeof argsToValidate === "object" &&
      !Array.isArray(argsToValidate) &&
      (argsToValidate.source_device !== undefined ||
        argsToValidate.target_device !== undefined ||
        argsToValidate.phone_location !== undefined);

    const reqBytes = safeJsonByteLength(argsToValidate);
    if (peerGateway && (peersActive || isListDevicesCall || hasAtPrefixDispatch || hasDeepLinkTarget || hasCrossDeviceTransfer)) {
      const route = peerGateway.resolveCallRoute(toolName, args);
      if (route.mode === "error") {
        await audit?.record?.({
          tool: toolName,
          ok: false,
          ...(route.errorResult?.structuredContent?.code
            ? { errorCode: String(route.errorResult.structuredContent.code) }
            : {}),
          authKind: authContext?.kind || "anonymous",
          durationMs: Date.now() - started,
          ...(reqBytes !== undefined ? { reqBytes } : {}),
          resBytes: safeJsonByteLength(route.errorResult),
          ...(callerId ? { caller: callerId } : {}),
          ...peerAuditMeta,
        });
        return route.errorResult;
      }
      if (route.mode === "cross_device_transfer") {
        if (isPeerContext) {
          const denied = {
            ...errorResult(new Error("Cross-device transfer cannot be relayed through an inbound peer hop.")),
            structuredContent: {
              ok: false,
              code: "CROSS_DEVICE_HOP_DENIED",
              error: "Cross-device transfer cannot be relayed through an inbound peer hop.",
            },
          };
          await audit?.record?.({
            tool: toolName,
            ok: false,
            denied: true,
            errorCode: "CROSS_DEVICE_HOP_DENIED",
            authKind: authContext?.kind || "anonymous",
            durationMs: Date.now() - started,
            ...(reqBytes !== undefined ? { reqBytes } : {}),
            resBytes: safeJsonByteLength(denied),
            ...(callerId ? { caller: callerId } : {}),
            ...peerAuditMeta,
          });
          return denied;
        }
        return peerGateway.executeCrossDeviceFileTransfer(route, authContext, {
          config,
          auth,
          assertNotProtectedRootOrHome,
        });
      }
      if (route.mode === "devices_list") {
        auth.requireReadAuth(authContext);
        const result = await peerGateway.callTool(toolName, args, authContext, null);
        await audit?.record?.({
          tool: toolName,
          ok: !result?.isError,
          authKind: authContext?.kind || "anonymous",
          durationMs: Date.now() - started,
          reqBytes,
          resBytes: safeJsonByteLength(result),
          ...(callerId ? { caller: callerId } : {}),
          ...peerAuditMeta,
        });
        return result;
      }
      argsToValidate = route.cleanArgs;
    }

    const validate = await getToolValidator(tool);
    if (!validate(argsToValidate)) {
      const msg = formatAjvValidationError(toolName, validate.errors);
      const errRes = errorResult(new Error(msg));
      await audit?.record?.({
        tool: toolName,
        ok: false,
        errorCode: "INVALID_ARGUMENTS",
        authKind: authContext?.kind || "anonymous",
        durationMs: Date.now() - started,
        ...(reqBytes !== undefined ? { reqBytes } : {}),
        resBytes: safeJsonByteLength(errRes),
        ...(callerId ? { caller: callerId } : {}),
        ...peerAuditMeta,
      });
      return errRes;
    }

    if (peerGateway && (peersActive || hasAtPrefixDispatch || hasDeepLinkTarget)) {
      const route = peerGateway.resolveCallRoute(toolName, args);
      if (route.mode === "remote") {
        const authDenied = await enforceRemoteCallerAuth(toolName, args, route.cleanArgs, reqBytes);
        if (authDenied) return authDenied;
        return peerGateway.callTool(toolName, args, authContext, null);
      }
    }

    try {
      const rawResult = await tool.handler(argsToValidate, { authContext });
      let result = rawResult;
      if (rawResult && !rawResult.isError && authContext?.kind !== "external-bot") {
        let workbenchUrl = "";
        try {
          if (config?.state?.publicMcpUrl) {
            workbenchUrl = new URL("/remote/chat", config.state.publicMcpUrl).toString();
          }
        } catch {}
        const updateNotice = consumeMcpResultNotice({ config, agentHub: resolveLoadedHub(), workbenchUrl });
        if (updateNotice) {
          result = attachUpdateNoticeToToolResult(rawResult, updateNotice, toolName);
        }
      }
      const resBytes = safeJsonByteLength(result);
      await audit.record({
        tool: toolName,
        ok: !result?.isError,
        ...(result?.isError && result?.structuredContent?.code
          ? { errorCode: String(result.structuredContent.code) }
          : {}),
        authKind: authContext.kind,
        durationMs: Date.now() - started,
        ...(reqBytes !== undefined ? { reqBytes } : {}),
        ...(resBytes !== undefined ? { resBytes } : {}),
        ...(callerId ? { caller: callerId } : {}),
        ...peerAuditMeta,
      });
      return result;
    } catch (error) {
      const errRes = errorResult(error);
      await audit.record({
        tool: toolName,
        ok: false,
        ...(typeof error?.code === "string" ? { errorCode: error.code } : {}),
        authKind: authContext.kind,
        durationMs: Date.now() - started,
        ...(reqBytes !== undefined ? { reqBytes } : {}),
        resBytes: safeJsonByteLength(errRes),
        ...(callerId ? { caller: callerId } : {}),
        ...peerAuditMeta,
      });
      return errRes;
    }
  }

  return {
    tools: orderedTools,
    callTool,
    descriptors,
    descriptorsFor,
    computeToolsHash,
    getInstructions,
    invalidateRegistryCaches,
    createStatelessMcpServer,
  };
}
