import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  RuntimeManager,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
  parseCloudflaredMetricsOrigin,
  probeLoopbackHttpHealth,
  readLastNonEmptyLogLine,
} from "../../desktop/runtime-manager.cjs";
import { createAgentHub } from "../../src/agents/hub.js";
import {
  buildAgentApiEnv,
  createAntigravityAdapter,
  createClaudeAdapter,
  createCodexAdapter,
  createDefaultProviders,
  createDesktopIdeAdapter,
  createDshAdapter,
  createGeminiCliAdapter,
  createMacQuarantineError,
  createOpenCodeAdapter,
  createWorkBuddyAdapter,
  createZCodeAdapter,
  extractMacAppBundlePath,
  findBundledClaudeCandidates,
  findBundledCodexCandidates,
  findBundledDshCandidates,
  findBundledZCodeCandidates,
  inspectMacAppQuarantine,
  mintDshAuthCookie,
  readDshBrowserSessionSecret,
} from "../../src/agents/providers.js";
import { pushViaCua } from "../../src/agents/cua-push.js";
import { createSessionController, scanZCodeSessions } from "../../src/ui/sessions.js";
import { createUiRouter } from "../../src/ui/api.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { installMesh, uninstallMesh, meshInstalled } from "../../src/core/mesh.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { root, execFileAsync, temporary } from "./backend-test-helpers.mjs";

test("universal localmcp-mesh connector supports tools/schema/call/status, caller detection, and permission-aware SKILL.md auto-refresh", async (t) => {
  const home = await temporary(t);
  const workDir = path.join(home, "workspace");
  await mkdir(workDir, { recursive: true });
  await writeFile(path.join(workDir, "alpha-connector-probe.txt"), "hello-connector", "utf8");

  const { autoSyncMesh, buildMeshSkillFiles } = await import("../../src/core/mesh.js");

  // 1. Platform & permission-aware YAML frontmatter descriptions in zh/en/ja
  const winFull = buildMeshSkillFiles("zh", {
    skillDir: path.join(home, "skills"),
    runtimeSummary: {
      version: "0.2.4",
      platform: "win32",
      permissions: { ALLOW_WRITES: true, ALLOW_SHELL: true, ALLOW_GUI: true, ALLOW_OPEN: true, ALLOW_AGENTS: true },
    },
  });
  assert.ok(winFull["SKILL.md"].includes("search_files（Everything 毫秒检索）"));
  assert.ok(winFull["SKILL.md"].includes("run_shell"));
  assert.ok(winFull["SKILL.md"].includes("run_command"));
  assert.ok(winFull["SKILL.md"].includes("desktop_inspect/desktop_act"));
  assert.ok(winFull["SKILL.md"].includes("expose_port"));
  assert.ok(!winFull["SKILL.md"].includes("run_powershell"));
  assert.ok(!winFull["SKILL.md"].includes("run_applescript"));
  assert.ok(!winFull["mesh.mjs"].includes("@local-mcp/cli"));
  assert.ok(winFull["mesh.mjs"].includes("localmcp-cli"));

  const restrictedEn = buildMeshSkillFiles("en", {
    skillDir: path.join(home, "skills"),
    runtimeSummary: {
      version: "0.2.4",
      platform: "darwin",
      permissions: { ALLOW_WRITES: false, ALLOW_SHELL: true, ALLOW_GUI: false, ALLOW_OPEN: false, ALLOW_AGENTS: false, ALLOW_APPLESCRIPT: true },
    },
  });
  assert.ok(restrictedEn["SKILL.md"].includes("Spotlight instant search"));
  assert.ok(restrictedEn["SKILL.md"].includes("run_shell"));
  assert.ok(restrictedEn["SKILL.md"].includes("run_command"));
  assert.ok(!restrictedEn["SKILL.md"].includes("run_applescript"));
  assert.ok(!restrictedEn["SKILL.md"].includes("run_powershell"));
  assert.ok(!restrictedEn["SKILL.md"].includes("desktop_inspect"));
  assert.ok(!restrictedEn["SKILL.md"].includes("expose_port"));
  assert.ok(!restrictedEn["SKILL.md"].includes("agent_dispatch"));

  const jaDoc = buildMeshSkillFiles("ja", {
    skillDir: path.join(home, "skills"),
    runtimeSummary: { version: "0.2.4", platform: "linux", permissions: { ALLOW_SHELL: true } },
  });
  assert.ok(jaDoc["SKILL.md"].includes("動的検出"));
  assert.ok(!jaDoc["SKILL.md"].includes("run_powershell"));
  assert.ok(!jaDoc["SKILL.md"].includes("run_applescript"));

  // 2. Live RuntimeManager + backend integration + updatePermission auto-refreshes managed SKILL.md
  const dataDir = path.join(home, "data");
  const manager = new RuntimeManager(root, { dataDir });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({
    connectionMode: "local",
    language: "zh",
    allowedRoots: [workDir],
    autoInjectMesh: true,
    primarySkillDir: "",
  });

  try {
    await manager.discoverLocalTools({ autoSync: true, homedir: home });
    const installedSkillMdPath = path.join(home, ".agents", "skills", "localmcp-mesh", "SKILL.md");
    const installedMeshPath = path.join(home, ".agents", "skills", "localmcp-mesh", "mesh.mjs");
    assert.ok((await readFile(installedSkillMdPath, "utf8")).includes("desktop_inspect/desktop_act"));

    // Toggling ALLOW_GUI=false via updatePermission must auto-refresh managed SKILL.md
    await manager.discoverLocalTools({ autoSync: true, homedir: home });
    const syncOff = autoSyncMesh("", home, new Set(["codex"]), "zh", {
      version: manager.appVersion,
      platform: process.platform,
      permissions: { ...manager.settings.permissions, ALLOW_GUI: false },
    });
    assert.equal(syncOff.ok, true);
    assert.ok(!(await readFile(installedSkillMdPath, "utf8")).includes("desktop_inspect"));

    // Restore full permissions & start real backend
    await manager.updatePermission("ALLOW_GUI", true);
    autoSyncMesh("", home, new Set(["codex"]), "zh", {
      version: manager.appVersion,
      platform: process.platform,
      permissions: manager.settings.permissions,
    });

    const state = await manager.startSession();
    assert.equal(state.phase, "connected", state.errorMessage);
    await manager.discoverLocalTools({ autoSync: true, homedir: home });
    const endpoint = `http://127.0.0.1:${state.sessionPort}/mcp`;

    const runConnector = async (...cliArgs) => {
      const { stdout } = await execFileAsync(process.execPath, [installedMeshPath, ...cliArgs], {
        cwd: workDir,
        encoding: "utf8",
        timeout: 12000,
        windowsHide: true,
        env: {
          ...process.env,
          LOCALMCP_URL: endpoint,
          CODEX_THREAD_ID: "thr_connector_e2e_99",
        },
      });
      return JSON.parse(stdout);
    };

    const statusOut = await runConnector("status");
    assert.equal(statusOut.ok, true);
    assert.equal(statusOut.health.ok, true);
    assert.equal(statusOut.caller.id, "codex:thr_connector_e2e_99");

    // A managed skill must find the server that generated it even when its
    // data directory is custom and no shell override has been set.
    const discoveryEnv = { ...process.env, HOME: home, USERPROFILE: home,
      APPDATA: path.join(home, "roaming"), LOCALAPPDATA: path.join(home, "local"),
      XDG_CONFIG_HOME: path.join(home, "config"), LOCALMCP_NO_AUTOSTART: "1" };
    for (const key of ["LOCALMCP_URL", "LOCALMCP_SECRET_KEY", "LOCAL_MCP_DATA_DIR"]) delete discoveryEnv[key];
    const discovered = JSON.parse((await execFileAsync(process.execPath, [installedMeshPath, "status"], {
      cwd: workDir, env: discoveryEnv, encoding: "utf8", timeout: 12000, windowsHide: true,
    })).stdout);
    assert.equal(discovered.ok, true);
    assert.equal(discovered.endpoint, endpoint);

    // Explicit custom data directories work on Windows/macOS too, without the
    // generated openai.yaml (for hosts that only install the CLI skill).
    const cliOnly = path.join(workDir, "cli-only", "mesh.mjs");
    await mkdir(path.dirname(cliOnly), { recursive: true });
    await writeFile(cliOnly, await readFile(installedMeshPath));
    const customData = path.join(home, "custom-data");
    await mkdir(path.join(customData, ".mcp-artifacts"), { recursive: true });
    await writeFile(path.join(customData, ".mcp-artifacts", "quick-session.env"),
      `PORT=${state.sessionPort}\nMCP_PATH=/mcp\nCONNECTION_MODE=local\n`);
    const fromData = JSON.parse((await execFileAsync(process.execPath, [cliOnly, "status"], {
      cwd: workDir, env: { ...discoveryEnv, LOCAL_MCP_DATA_DIR: customData },
      encoding: "utf8", timeout: 12000, windowsHide: true,
    })).stdout);
    assert.equal(fromData.ok, true);
    assert.equal(fromData.endpoint, endpoint);

    const toolsCompact = await runConnector("tools", "--filter", "search");
    assert.equal(toolsCompact.ok, true);
    assert.ok(toolsCompact.sessionId, "tools should complete initialize handshake and get Mcp-Session-Id");
    assert.ok(toolsCompact.tools.some((item) => item.name === "search_files"));
    assert.equal(toolsCompact.tools[0].inputSchema, undefined);

    const toolsFull = await runConnector("tools", "--filter", "computer_status", "--full");
    assert.equal(toolsFull.tools[0].name, "computer_status");
    assert.ok(toolsFull.tools[0].inputSchema);

    const schemaOut = await runConnector("schema", "search_files");
    assert.equal(schemaOut.ok, true);
    assert.equal(schemaOut.name, "search_files");
    assert.ok(schemaOut.inputSchema?.properties?.query);

    const statusCall = await runConnector("call", "computer_status", "{}");
    assert.equal(statusCall.platform, process.platform);
    assert.equal(statusCall.caller?.id, "codex:thr_connector_e2e_99");
    assert.equal(statusCall.caller?.sessionId, "thr_connector_e2e_99");

    const searchCall = await runConnector(
      "call",
      "search_files",
      "--arg",
      "query=hello-connector",
      "--arg",
      `path=${workDir}`,
      "--arg",
      "maxResults=5"
    );
    assert.ok(Array.isArray(searchCall.matches));
    assert.ok(
      searchCall.matches.some((m) => String(m.path || "").endsWith("alpha-connector-probe.txt"))
    );

    // 4. Generated SKILL.md uses pure LF + safe YAML and agents/openai.yaml declares live MCP URL
    const installedMdText = await readFile(installedSkillMdPath, "utf8");
    assert.ok(!installedMdText.includes("\r"), "installed SKILL.md must use pure LF line endings");
    const openAiYamlPath = path.join(home, ".agents", "skills", "localmcp-mesh", "agents", "openai.yaml");
    const openAiYamlText = await readFile(openAiYamlPath, "utf8");
    assert.ok(!openAiYamlText.includes("\r"));
    assert.ok(openAiYamlText.includes(`http://127.0.0.1:${state.sessionPort}/mcp`));
    const { uninstallMesh } = await import("../../src/core/mesh.js");
    uninstallMesh("", home);
    await assert.rejects(readFile(openAiYamlPath, "utf8"));
  } finally {
    await manager.dispose();
  }
});

test("unified project discovery, short-name resolution, Antigravity/WorkBuddy/Gemini cwd scanning, and allowedRoots guard", async (t) => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const {
    discoverAgentProjects,
    resolveProjectTarget,
    toAntigravityWorkspaceUri,
    decodeFileUriToPath,
  } = await import("../../src/agents/projects.js");
  const {
    scanAntigravitySessions,
    scanWorkBuddySessions,
    scanGeminiSessions,
  } = await import("../../src/ui/sessions.js");

  const home = await realpath(await temporary(t));
  const allowedRoot = path.join(home, "workspace");
  const projAlpha = path.join(allowedRoot, "projAlpha");
  const projBeta = path.join(allowedRoot, "projBeta");
  const outsideDir = path.join(home, "outsideSecret");
  await mkdir(path.join(projAlpha, ".git", "refs", "heads"), { recursive: true });
  await writeFile(path.join(projAlpha, ".git", "HEAD"), "ref: refs/heads/feat/test\n", "utf8");
  await writeFile(
    path.join(projAlpha, ".git", "config"),
    '[remote "origin"]\n\turl = https://github.com/test/projAlpha.git\n',
    "utf8"
  );
  await mkdir(projBeta, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  // Seed Antigravity conversation_summaries.db + transcript
  const agySid = "9dc3b77d-89c9-432b-8cf0-14ae58a7c1bb";
  const agyDir = path.join(home, ".gemini", "antigravity");
  const agyLogDir = path.join(agyDir, "brain", agySid, ".system_generated", "logs");
  await mkdir(agyLogDir, { recursive: true });
  await writeFile(
    path.join(agyLogDir, "transcript.jsonl"),
    `${JSON.stringify({ source: "USER", content: "Inspect projAlpha" })}\n`,
    "utf8"
  );
  const agyUri = toAntigravityWorkspaceUri(projAlpha);
  assert.equal(
    path.resolve(decodeFileUriToPath(agyUri)).toLowerCase(),
    path.resolve(projAlpha).toLowerCase()
  );
  const agyDb = new DatabaseSync(path.join(agyDir, "conversation_summaries.db"));
  agyDb.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT, last_modified_time TEXT)"
  );
  agyDb
    .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)")
    .run(agySid, "Alpha Conv", "Preview", JSON.stringify([agyUri]), new Date().toISOString());
  agyDb.close();

  // Seed Codex, Claude, WorkBuddy, Gemini records
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(
    path.join(home, ".codex", ".codex-global-state.json"),
    JSON.stringify({
      "local-projects": {
        "p-1": { id: "p-1", name: "projBeta", rootPaths: [projBeta], createdAt: 1000, updatedAt: 2000 },
      },
      "project-order": ["p-1"],
    }),
    "utf8"
  );
  await writeFile(
    path.join(home, ".claude.json"),
    JSON.stringify({ projects: { [projAlpha.replaceAll("\\", "/")]: { hasTrustDialogAccepted: true } } }),
    "utf8"
  );
  await mkdir(path.join(home, ".workbuddy"), { recursive: true });
  const wbDb = new DatabaseSync(path.join(home, ".workbuddy", "workbuddy.db"));
  wbDb.exec(
    "CREATE TABLE workspaces (path TEXT PRIMARY KEY, last_opened_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, custom_title TEXT, status TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER);"
  );
  wbDb.prepare("INSERT INTO workspaces VALUES (?, ?)").run(projAlpha, Date.now());
  wbDb
    .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, NULL)")
    .run("wb-sess-1", projAlpha, "WorkBuddy Alpha", null, "Completed", Date.now(), Date.now());
  wbDb.close();

  const gemChatDir = path.join(home, ".gemini", "tmp", "hash123", "chats");
  await mkdir(gemChatDir, { recursive: true });
  await writeFile(path.join(home, ".gemini", "tmp", "hash123", ".project_root"), projBeta, "utf8");
  await writeFile(
    path.join(gemChatDir, "gem-sess-1.json"),
    JSON.stringify({ sessionId: "gem-sess-1", messages: [{ role: "user", content: "Check Gemini projBeta" }] }),
    "utf8"
  );

  const projects = discoverAgentProjects({ homeDir: home, allowedRoots: [allowedRoot] });
  const alphaMeta = projects.find((p) => p.name === "projAlpha");
  const betaMeta = projects.find((p) => p.name === "projBeta");
  assert.ok(alphaMeta);
  assert.equal(alphaMeta.branch, "feat/test");
  assert.equal(alphaMeta.inAllowedRoots, true);
  assert.ok(alphaMeta.engines.includes("antigravity"));
  assert.ok(alphaMeta.engines.includes("claude"));
  assert.ok(alphaMeta.engines.includes("workbuddy"));
  assert.ok(betaMeta);
  assert.ok(betaMeta.engines.includes("codex"));
  assert.ok(betaMeta.engines.includes("gemini"));

  const agSessions = scanAntigravitySessions(home);
  assert.equal(agSessions[0].projectName, "projAlpha");
  assert.equal((await realpath(agSessions[0].cwd)).toLowerCase(), (await realpath(projAlpha)).toLowerCase());

  const wbSessions = scanWorkBuddySessions(home);
  assert.equal(wbSessions.length, 1);
  assert.equal(wbSessions[0].projectName, "projAlpha");

  const gemSessions = scanGeminiSessions(home);
  assert.equal(gemSessions.length, 1);
  assert.equal(gemSessions[0].projectName, "projBeta");

  const resolvedShort = await resolveProjectTarget({
    project: "projAlpha",
    homeDir: home,
    allowedRoots: [allowedRoot],
    resolveAllowedCwd: async (p) => {
      const rp = path.resolve(p || allowedRoot);
      if (!rp.toLowerCase().startsWith(path.resolve(allowedRoot).toLowerCase())) {
        throw new Error("Access denied outside allowedRoots");
      }
      return rp;
    },
  });
  assert.equal((await realpath(resolvedShort.cwd)).toLowerCase(), (await realpath(projAlpha)).toLowerCase());

  await assert.rejects(
    () =>
      resolveProjectTarget({
        project: outsideDir,
        homeDir: home,
        allowedRoots: [allowedRoot],
        resolveAllowedCwd: async (p) => {
          const rp = path.resolve(p || allowedRoot);
          if (!rp.toLowerCase().startsWith(path.resolve(allowedRoot).toLowerCase())) {
            throw new Error("Access denied outside allowedRoots");
          }
          return rp;
        },
      }),
    /Access denied/
  );
});

test("all 10 engines bind project directory for new sessions and CUA isolates IDE project windows", async (t) => {
  const { EventEmitter } = await import("node:events");
  const {
    createAntigravityAdapter,
    createCodexAdapter,
    createClaudeAdapter,
    createGeminiCliAdapter,
    createOpenCodeAdapter,
    createDshAdapter,
    createWorkBuddyAdapter,
    createZCodeAdapter,
    createDesktopIdeAdapter,
  } = await import("../../src/agents/providers.js");
  const { toAntigravityWorkspaceUri, findMatchingDshWorkspaceId } = await import("../../src/agents/projects.js");
  const { matchDesktopWindow, pushViaCua } = await import("../../src/agents/cua-push.js");

  const home = await temporary(t);
  const projA = await realpath(await temporary(t));
  const projB = await realpath(await temporary(t));
  const projAName = path.basename(projA);
  const projBName = path.basename(projB);

  const spawnedRuns = [];
  const fakeSpawnCli = (opts) => {
    spawnedRuns.push({ bin: opts.bin, args: opts.args, cwd: opts.cwd });
    return { pid: 43210 + spawnedRuns.length };
  };
  const noopStore = { updateTask() {}, appendTaskOutput() {} };

  // 1. Antigravity ConnectRPC (StartCascade + workspaceUris + SendUserCascadeMessage with planModel) & agy --add-dir
  await mkdir(path.join(home, ".gemini", "antigravity"), { recursive: true });
  await writeFile(
    path.join(home, ".gemini", "antigravity", "antigravity_state.pbtxt"),
    "last_selected_agent_model: MODEL_PLACEHOLDER_M535\n",
    "utf8"
  );
  const agyRpcCalls = [];
  const agyCascadeId = "aaaaaaaa-1111-2222-3333-444444444444";
  const agyServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      agyRpcCalls.push({ url: req.url, csrf: req.headers["x-codeium-csrf-token"], body });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url.endsWith("/StartCascade")) {
        res.end(JSON.stringify({ cascadeId: agyCascadeId, workspaceUris: body.workspaceUris }));
      } else {
        res.end(JSON.stringify({}));
      }
    });
  });
  await new Promise((r) => agyServer.listen(0, "127.0.0.1", r));
  t.after(() => agyServer.close());
  const agyPort = agyServer.address().port;

  const agAdapter = createAntigravityAdapter({
    findLsExe: () => process.execPath,
    findAgyCli: () => "/mock/agy",
    findActiveHub: () => ({ pid: process.pid, httpPort: agyPort, csrfToken: "csrf-xyz" }),
    homeDir: home,
    spawnCli: fakeSpawnCli,
    execAgentApi: async () => ({ stdout: "", stderr: "" }),
  });
  const agRes = await agAdapter.dispatch({ prompt: "Init project task", cwd: projA, title: "ProjA", taskId: "t1", store: noopStore });
  assert.equal(agRes.sessionId, agyCascadeId);
  assert.equal(agRes.transport, "agentapi_connectrpc");
  const startCall = agyRpcCalls.find((c) => c.url.endsWith("/StartCascade"));
  assert.ok(startCall);
  assert.equal(startCall.body.source, "CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE");
  assert.equal(startCall.body.metadata?.ideName, "antigravity");
  assert.equal(startCall.body.requestedModel, "MODEL_PLACEHOLDER_M535");
  assert.deepEqual(startCall.body.workspaceUris, [toAntigravityWorkspaceUri(projA)]);
  const sendCall = agyRpcCalls.find((c) => c.url.endsWith("/SendUserCascadeMessage"));
  assert.equal(sendCall?.body?.cascadeId, agyCascadeId);
  assert.equal(sendCall?.body?.items?.[0]?.text, "Init project task");
  assert.equal(sendCall?.body?.metadata?.ideName, "antigravity");
  assert.equal(sendCall?.body?.cascadeConfig?.plannerConfig?.planModel, "MODEL_PLACEHOLDER_M535");
  await agAdapter.dispatch({ prompt: "Headless agy", cwd: projA, headless: true, taskId: "t2", store: noopStore });
  assert.ok(spawnedRuns.at(-1).args.includes("--add-dir") && spawnedRuns.at(-1).args.includes(projA));

  // 2. Codex registers workspace root in .codex-global-state.json + passes -C
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(
    path.join(home, ".codex", ".codex-global-state.json"),
    JSON.stringify({ "local-projects": {}, "project-order": [], "electron-saved-workspace-roots": [] }),
    "utf8"
  );
  const codex = createCodexAdapter({ findBin: () => "/mock/codex", spawnCli: fakeSpawnCli, homeDir: home, env: { ...process.env, OPENAI_API_KEY: "sk-test" } });
  await codex.dispatch({ prompt: "Codex projA", cwd: projA, taskId: "t3", store: noopStore });
  assert.ok(spawnedRuns.at(-1).args.includes("-C") && spawnedRuns.at(-1).args.includes(projA));
  const codexStateAfter = JSON.parse(await readFile(path.join(home, ".codex", ".codex-global-state.json"), "utf8"));
  assert.ok(Object.values(codexStateAfter["local-projects"]).some((p) => p.rootPaths?.[0] === projA));
  assert.ok(codexStateAfter["electron-saved-workspace-roots"].includes(projA));

  // 3. Claude registers project in .claude.json + spawns in realpath cwd
  await writeFile(path.join(home, ".claude.json"), JSON.stringify({ projects: {} }), "utf8");
  const claude = createClaudeAdapter({
    findBin: () => "/mock/claude",
    spawnCli: fakeSpawnCli,
    homeDir: home,
    authStatusFn: () => ({ loggedIn: true }),
    env: { ...process.env, ANTHROPIC_API_KEY: "sk-ant-test" },
  });
  await claude.dispatch({ prompt: "Claude projA", cwd: projA, taskId: "t4", store: noopStore });
  assert.equal(spawnedRuns.at(-1).cwd, projA);
  const claudeCfgAfter = JSON.parse(await readFile(path.join(home, ".claude.json"), "utf8"));
  assert.ok(Object.keys(claudeCfgAfter.projects).some((k) => k.toLowerCase() === projA.replaceAll("\\", "/").toLowerCase()));

  // 4. DSH reuses normalized workspaceId on HTTP RPC + passes --add-dir on CLI
  const dshCalls = [];
  const dshServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      dshCalls.push({ method: body.method, args: body.payload?.args });
      res.writeHead(200, { "content-type": "application/json" });
      if (body.method === "workspace/list") {
        res.end(JSON.stringify({ type: "server-response", result: { ok: true, value: { items: [{ workspaceId: "ws-existing-1", path: projA.replaceAll("\\", "/") }] } } }));
      } else if (body.method === "session/create") {
        res.end(JSON.stringify({ type: "server-response", result: { ok: true, value: { sessionId: "session-dsh-1" } } }));
      } else {
        res.end(JSON.stringify({ type: "server-response", result: { ok: true, value: {} } }));
      }
    });
  });
  await new Promise((r) => dshServer.listen(0, "127.0.0.1", r));
  t.after(() => dshServer.close());
  const dshPort = dshServer.address().port;
  const dsh = createDshAdapter({
    findBin: () => "/mock/dsh",
    spawnCli: fakeSpawnCli,
    homeDir: home,
    dshHome: path.join(home, ".dsh"),
    probeServer: async () => ({ baseUrl: `http://127.0.0.1:${dshPort}`, authority: `127.0.0.1:${dshPort}`, secret: "sec" }),
  });
  const dshTaskStore = createAgentHub({ baseDir: path.join(home, "dsh-task-store"), homeDir: home, defaultCwd: projA, providers: new Map() }).store;
  const dshTask = dshTaskStore.createTask({ engine: "dsh" });
  const dshRes = await dsh.dispatch({ prompt: "DSH projA", cwd: projA, taskId: dshTask.taskId, store: dshTaskStore });
  assert.equal(dshRes.sessionId, "session-dsh-1");
  assert.ok(!dshCalls.some((c) => c.method === "workspace/create"), "should reuse existing normalized workspaceId");
  assert.equal(dshCalls.find((c) => c.method === "session/create")?.args?.request?.workspaceId, "ws-existing-1");
  assert.equal(findMatchingDshWorkspaceId(projA, { remoteWorkspaces: [{ workspaceId: "ws-existing-1", path: projA.replaceAll("\\", "/") }] }), "ws-existing-1");

  const dshCliOnly = createDshAdapter({
    findBin: () => "/mock/dsh",
    spawnCli: fakeSpawnCli,
    homeDir: home,
    dshHome: path.join(home, ".dsh"),
    probeServer: async () => null,
    env: { ...process.env, DEEPSEEK_API_KEY: "dsh-test" },
  });
  await dshCliOnly.dispatch({ prompt: "DSH CLI projA", cwd: projA, taskId: "t5b", store: noopStore });
  assert.ok(spawnedRuns.at(-1).args.includes("--add-dir") && spawnedRuns.at(-1).args.includes(projA));

  // 5. OpenCode passes ?directory=... + x-opencode-directory + body.directory
  const ocCalls = [];
  const ocServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      ocCalls.push({ url: req.url, dirHdr: req.headers["x-opencode-directory"], body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "oc-sess-1" }));
    });
  });
  await new Promise((r) => ocServer.listen(0, "127.0.0.1", r));
  t.after(() => ocServer.close());
  const opencode = createOpenCodeAdapter({
    findBin: () => "/mock/opencode",
    probeServer: async () => `http://127.0.0.1:${ocServer.address().port}`,
    spawnCli: fakeSpawnCli,
    homeDir: home,
  });
  const ocRes = await opencode.dispatch({ prompt: "OpenCode projA", cwd: projA, title: "OC", taskId: "t6", store: noopStore });
  assert.equal(ocRes.sessionId, "oc-sess-1");
  assert.ok(ocCalls[0].url.includes(`directory=${encodeURIComponent(projA)}`));
  assert.equal(ocCalls[0].dirHdr, projA);
  assert.equal(ocCalls[0].body.directory, projA);

  // 6. ZCode passes --cwd & --surface desktop (when desktop present and !headless)
  const zcDesktopMock = path.join(home, "ZCode.exe");
  await writeFile(zcDesktopMock, "exe", "utf8");
  const zcCuaClient = {
    async callTool(name) {
      if (name === "list_windows") {
        return { structuredContent: { windows: [{ window_id: 90, pid: 900, app_name: "ZCode", title: "ZCode", is_on_screen: true }] } };
      }
      return { content: [] };
    },
  };
  await mkdir(path.join(home, ".zcode", "cli", "auth"), { recursive: true });
  await writeFile(path.join(home, ".zcode", "cli", "auth", "auth.json"), JSON.stringify({ bigmodel: { type: "api", key: "z-key" } }), "utf8");
  await mkdir(path.join(home, ".zcode", "cli", "config"), { recursive: true });
  await writeFile(path.join(home, ".zcode", "cli", "config", "config.json"), JSON.stringify({ model: "glm-4.5" }), "utf8");
  const zcode = createZCodeAdapter({
    findBin: () => "/mock/zcode",
    spawnCli: fakeSpawnCli,
    cuaClient: zcCuaClient,
    homeDir: home,
    env: { ...process.env, BIGMODEL_API_KEY: "z-key" },
    inboxRoot: path.join(home, ".zcode", "mesh-inbox"),
  });
  await zcode.refreshProbe();
  await zcode.dispatch({ prompt: "ZCode projA", cwd: projA, headless: false, taskId: "t7", store: noopStore });
  assert.ok(spawnedRuns.at(-1).args.includes("--cwd") && spawnedRuns.at(-1).args.includes(projA));
  assert.ok(spawnedRuns.at(-1).args.includes("--surface") && spawnedRuns.at(-1).args.includes("desktop"));
  await zcode.dispatch({ prompt: "ZCode headless", cwd: projA, headless: true, taskId: "t7b", store: noopStore });
  assert.ok(!spawnedRuns.at(-1).args.includes("--surface"));

  // 7. WorkBuddy passes --add-dir & cwd
  const wb = createWorkBuddyAdapter({ findBin: () => "/mock/codebuddy", spawnCli: fakeSpawnCli, homeDir: home, env: { ...process.env, CODEBUDDY_API_KEY: "wb-key" } });
  await wb.dispatch({ prompt: "WB projA", cwd: projA, taskId: "t8", store: noopStore });
  assert.ok(spawnedRuns.at(-1).args.includes("--add-dir") && spawnedRuns.at(-1).args.includes(projA));
  assert.equal(spawnedRuns.at(-1).cwd, projA);

  // 8. Gemini CLI spawns in realpath cwd
  const gem = createGeminiCliAdapter({ findBin: () => "/mock/gemini", spawnCli: fakeSpawnCli, homeDir: home, env: { ...process.env, GEMINI_API_KEY: "g-key" } });
  await gem.dispatch({ prompt: "Gem projA", cwd: projA, taskId: "t9", store: noopStore });
  assert.equal(spawnedRuns.at(-1).cwd, projA);

  // 9 & 10. Cursor & Windsurf CUA project-window isolation & auto-open + new-chat hotkey
  const winList = [{ window_id: 101, pid: 1001, app_name: "Cursor", title: `${projBName} - Cursor`, is_on_screen: true, bounds: { width: 1200, height: 800 } }];
  assert.equal(matchDesktopWindow("cursor", winList, { cwd: projA }), null, "must never route projA to projB Cursor window");
  assert.equal(matchDesktopWindow("cursor", winList, { cwd: projB })?.window_id, 101);

  const cuaActions = [];
  const launchedDirs = [];
  const cursorMockCua = {
    async callTool(name, args) {
      cuaActions.push({ name, args });
      if (name === "list_windows") {
        return { structuredContent: { windows: winList } };
      }
      if (name === "get_window_state") {
        return { structuredContent: { ui_tree_revision: 1, elements: [{ element_token: "el-chat", role: "textarea", name: "Chat", frame: { width: 400, height: 60, y: 600 } }] } };
      }
      return { content: [] };
    },
  };
  const cursor = createDesktopIdeAdapter({
    engine: "cursor",
    label: "Cursor",
    dataDir: path.join(home, ".cursor"),
    findCli: () => "",
    findBundled: () => "/mock/cursor",
    cuaClient: cursorMockCua,
    openWindowWaitMs: 900,
    launchApp: (dir) => {
      launchedDirs.push(dir);
      winList.push({ window_id: 102, pid: 1002, app_name: "Cursor", title: `${projAName} - Cursor`, is_on_screen: true, bounds: { width: 1200, height: 800 } });
      return true;
    },
  });
  const cursorRes = await cursor.dispatch({ prompt: "Cursor projA", cwd: projA, taskId: "t10", store: noopStore });
  assert.equal(cursorRes.transport, "cua_ui");
  assert.deepEqual(launchedDirs, [projA]);
  assert.ok(cuaActions.some((a) => a.name === "hotkey" && a.args.window_id === 102 && a.args.keys.includes("l")));
  assert.ok(cuaActions.some((a) => a.name === "type_text" && a.args.window_id === 102 && a.args.text === "Cursor projA"));

  const windsurf = createDesktopIdeAdapter({
    engine: "windsurf",
    label: "Windsurf",
    dataDir: path.join(home, ".windsurf"),
    findCli: () => "",
    findBundled: () => "",
    cuaClient: {
      async callTool(name) {
        if (name === "list_windows") {
          return { structuredContent: { windows: [{ window_id: 201, pid: 2001, app_name: "Windsurf", title: `${projBName} - Windsurf`, is_on_screen: true, bounds: { width: 1200, height: 800 } }] } };
        }
        return { content: [] };
      },
    },
  });
  await assert.rejects(() => windsurf.dispatch({ prompt: "Windsurf projA", cwd: projA }), /matching project/);
  await assert.rejects(() => pushViaCua({ engine: "windsurf", message: "ping", cwd: projA, cuaClient: cursorMockCua }), /No running desktop window/);
});

test("mesh.mjs projects/--project/--new-session CLI and AgentHub/UI router project scoping work end to end", async (t) => {
  const { autoSyncMesh } = await import("../../src/core/mesh.js");
  const { AgentHub } = await import("../../src/agents/hub.js");
  const { createSessionController } = await import("../../src/ui/sessions.js");

  const home = await temporary(t);
  const allowedRoot = await realpath(await temporary(t));
  const projAlpha = path.join(allowedRoot, "creatorOS");
  await mkdir(path.join(projAlpha, ".git"), { recursive: true });

  const syncRes = autoSyncMesh("", home, new Set(["codex"]), "zh");
  assert.equal(syncRes.ok, true);
  const meshScriptPath = path.join(home, ".agents", "skills", "localmcp-mesh", "mesh.mjs");

  const mcpCalls = [];
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-proj-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } }));
        return;
      }
      mcpCalls.push(body.params);
      res.writeHead(200, { "content-type": "application/json" });
      if (body.params?.name === "agent_list") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { structuredContent: { ok: true, projects: [{ name: "creatorOS", path: projAlpha }], discoveredSessions: [] } },
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { ok: true, project: body.params?.arguments?.project, cwd: projAlpha } },
        })
      );
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = server.address().port;

  const runMesh = async (...args) => {
    const { stdout } = await execFileAsync(process.execPath, [meshScriptPath, ...args], {
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
      env: { ...process.env, LOCALMCP_URL: `http://127.0.0.1:${port}/mcp` },
    });
    return JSON.parse(stdout);
  };

  const projOut = await runMesh("projects");
  assert.equal(projOut.ok, true);
  assert.equal(projOut.count, 1);
  assert.equal(projOut.projects[0].name, "creatorOS");

  const dispOut = await runMesh("dispatch", "Start project work", "--project", "creatorOS", "--new-session");
  assert.equal(dispOut.ok, true);
  assert.equal(dispOut.project, "creatorOS");
  assert.equal(mcpCalls.at(-1).arguments.target, "auto");
  assert.equal(mcpCalls.at(-1).arguments.project, "creatorOS");
  assert.equal(mcpCalls.at(-1).arguments.new_session, true);

  // Hub + SessionController wiring
  const dispatchedArgs = [];
  const fakeProviders = new Map([
    [
      "codex",
      {
        probe: () => ({ engine: "codex", available: true, supportsPush: true, foregroundPush: false, queueSupported: false }),
        async dispatch(opts) {
          dispatchedArgs.push(opts);
          return { sessionId: "new-proj-sid", status: "working", transport: "codex_exec" };
        },
        async pushMessage() {
          throw new Error("should not push existing session when new_session is requested");
        },
      },
    ],
  ]);
  const hub = new AgentHub({
    baseDir: path.join(home, "hub"),
    homeDir: home,
    defaultCwd: allowedRoot,
    getAllowedRoots: () => [allowedRoot],
    resolveAllowedCwd: async (c) => path.resolve(c || allowedRoot),
    providers: fakeProviders,
  });
  const ctl = createSessionController({
    config: { state: { allowAgents: true, allowedRoots: [allowedRoot], disabledSessionEngines: [] }, resolveAllowedPath: async (p) => path.resolve(p) },
    agentHub: hub,
    homeDir: home,
  });
  t.after(() => ctl.close());

  const listing = ctl.listSessions();
  assert.ok(listing.projects.some((p) => p.name === "creatorOS"));

  const created = await ctl.createNewSession({ engine: "codex", project: "creatorOS", prompt: "Verify creatorOS", newSession: true });
  assert.equal(created.ok, true);
  assert.equal(path.resolve(dispatchedArgs[0].cwd).toLowerCase(), path.resolve(projAlpha).toLowerCase());
  assert.equal(created.task.sessionId, "new-proj-sid");
});

test("createOrRegisterAgentProject registers zero-session projects idempotently across all 10 engines and guards drive roots", async (t) => {
  const { createOrRegisterAgentProject, discoverAgentProjects, resolveDefaultCreateParent } = await import("../../src/agents/projects.js");
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

  const sandbox = await temporary(t);
  const home = path.join(sandbox, "home");
  const appData = path.join(sandbox, "appdata");
  const xdgConfig = path.join(sandbox, "xdg");
  const registryDir = path.join(sandbox, "registry");
  await mkdir(path.join(home, "Documents", "GitHub"), { recursive: true });
  const githubRoot = await realpath(path.join(home, "Documents", "GitHub"));
  await mkdir(registryDir, { recursive: true });

  // Prepare isolated config/storage fixtures for all engines
  const env = { ...process.env, APPDATA: appData, XDG_CONFIG_HOME: xdgConfig };
  const ideBase = (name) =>
    os.platform() === "win32"
      ? path.join(appData, name)
      : os.platform() === "darwin"
      ? path.join(home, "Library", "Application Support", name)
      : path.join(xdgConfig, name.toLowerCase());

  // Antigravity storage.json
  const agStorage = path.join(ideBase("Antigravity"), "User", "globalStorage", "storage.json");
  await mkdir(path.dirname(agStorage), { recursive: true });
  await writeFile(agStorage, JSON.stringify({ profileAssociations: { workspaces: {} }, openedPathsList: { entries: [] } }), "utf8");

  // Codex state + config.toml
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(
    path.join(home, ".codex", ".codex-global-state.json"),
    JSON.stringify({ "local-projects": {}, "project-order": [], "electron-saved-workspace-roots": [] }),
    "utf8"
  );
  await writeFile(path.join(home, ".codex", "config.toml"), 'model = "gpt-5"\n', "utf8");

  // Claude .claude.json
  await writeFile(path.join(home, ".claude.json"), JSON.stringify({ projects: {} }), "utf8");

  // DSH storages/workspace.json (version 2)
  await mkdir(path.join(home, ".dsh", "storages"), { recursive: true });
  await writeFile(
    path.join(home, ".dsh", "storages", "workspace.json"),
    JSON.stringify({ version: 2, global: { initialized: true, workspaceIds: [] }, tables: { workspaces: {} } }),
    "utf8"
  );

  // WorkBuddy sqlite db
  await mkdir(path.join(home, ".workbuddy"), { recursive: true });
  const wbDbPath = path.join(home, ".workbuddy", "workbuddy.db");
  const wbDb = new DatabaseSync(wbDbPath);
  try {
    wbDb.exec("CREATE TABLE workspaces (path TEXT PRIMARY KEY, last_opened_at INTEGER NOT NULL);");
    wbDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, updated_at INTEGER, deleted_at INTEGER);");
  } finally {
    wbDb.close();
  }

  // Gemini, Cursor, Windsurf, ZCode, OpenCode dirs
  await mkdir(path.join(home, ".gemini"), { recursive: true });
  await mkdir(path.join(ideBase("Cursor"), "User", "globalStorage"), { recursive: true });
  await mkdir(ideBase("Windsurf"), { recursive: true });
  await mkdir(path.join(home, ".zcode"), { recursive: true });
  await mkdir(path.join(home, ".local", "share", "opencode"), { recursive: true });

  const rpcCalls = [];
  const fakeProviders = new Map([
    [
      "antigravity",
      {
        async registerWorkspace(dir) {
          rpcCalls.push({ engine: "antigravity", dir });
          return { ok: true, workspace: dir };
        },
      },
    ],
    [
      "dsh",
      {
        async registerWorkspace(dir) {
          rpcCalls.push({ engine: "dsh", dir });
          return { ok: true, updated: true, workspaceId: "dsh-rpc-ws-1" };
        },
      },
    ],
  ]);

  // Guard: resolveDefaultCreateParent avoids bare drive root when Documents/GitHub is available inside allowedRoots
  const safeParent = resolveDefaultCreateParent({
    homeDir: home,
    allowedRoots: [path.parse(home).root],
    defaultCwd: path.parse(home).root,
  });
  assert.equal(path.resolve(safeParent).toLowerCase(), path.resolve(githubRoot).toLowerCase());

  // 1. Create zero-session project with short name + git init
  const created = await createOrRegisterAgentProject({
    action: "create",
    project: "alpha-zero-proj",
    homeDir: home,
    env,
    allowedRoots: [githubRoot],
    defaultCwd: githubRoot,
    registryDir,
    providers: fakeProviders,
  });

  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  assert.equal(created.gitInitialized, true);
  const projPath = created.project.path;
  assert.equal(path.basename(projPath), "alpha-zero-proj");
  assert.equal(existsSync(path.join(projPath, ".git")), true);
  assert.equal(rpcCalls.length, 2);
  assert.equal(created.skippedEngines.length, 0);
  for (const expectedEng of [
    "antigravity",
    "codex",
    "claude",
    "dsh",
    "workbuddy",
    "gemini",
    "cursor",
    "windsurf",
    "zcode",
    "opencode",
  ]) {
    assert.ok(created.registeredEngines.some((r) => r.engine === expectedEng), `missing registration for ${expectedEng}`);
  }

  // Verify immediate visibility in discoverAgentProjects even with 0 sessions
  const discovered = discoverAgentProjects({
    homeDir: home,
    env,
    allowedRoots: [githubRoot],
    registryDir,
  });
  const projEntry = discovered.find((p) => p.name === "alpha-zero-proj");
  assert.ok(projEntry);
  assert.equal(projEntry.sessionCount, 0);
  for (const expectedEng of ["antigravity", "codex", "claude", "dsh", "workbuddy", "gemini", "cursor", "windsurf", "zcode", "opencode"]) {
    assert.ok(projEntry.engines.includes(expectedEng), `discoverAgentProjects missing ${expectedEng}`);
  }

  // Verify on-disk persistence formats
  const codexState = JSON.parse(await readFile(path.join(home, ".codex", ".codex-global-state.json"), "utf8"));
  assert.equal(Object.keys(codexState["local-projects"]).length, 1);
  assert.equal(codexState["project-order"].length, 1);
  assert.equal(codexState["electron-saved-workspace-roots"].length, 1);
  const codexToml = await readFile(path.join(home, ".codex", "config.toml"), "utf8");
  assert.match(codexToml, /\[projects\."/);
  assert.match(codexToml, /trust_level = "trusted"/);

  const dshWs = JSON.parse(await readFile(path.join(home, ".dsh", "storages", "workspace.json"), "utf8"));
  assert.equal(dshWs.global.workspaceIds.length, 1);
  assert.equal(Object.keys(dshWs.tables.workspaces).length, 1);

  const wbCheck = new DatabaseSync(wbDbPath, { readOnly: true });
  try {
    const rows = wbCheck.prepare("SELECT path FROM workspaces").all();
    assert.equal(rows.length, 1);
  } finally {
    wbCheck.close();
  }

  // 2. Re-register idempotency check
  const reRegistered = await createOrRegisterAgentProject({
    action: "register",
    project: projPath,
    homeDir: home,
    env,
    allowedRoots: [githubRoot],
    defaultCwd: githubRoot,
    registryDir,
    providers: fakeProviders,
  });
  assert.equal(reRegistered.ok, true);
  assert.equal(reRegistered.created, false);

  const codexStateAfter = JSON.parse(await readFile(path.join(home, ".codex", ".codex-global-state.json"), "utf8"));
  assert.equal(Object.keys(codexStateAfter["local-projects"]).length, 1);
  const codexTomlAfter = await readFile(path.join(home, ".codex", "config.toml"), "utf8");
  assert.equal((codexTomlAfter.match(/\[projects\./g) || []).length, 1);

  const dshWsAfter = JSON.parse(await readFile(path.join(home, ".dsh", "storages", "workspace.json"), "utf8"));
  assert.equal(dshWsAfter.global.workspaceIds.length, 1);
  assert.equal(Object.keys(dshWsAfter.tables.workspaces).length, 1);
});

test("agent_project MCP tool, agent_dispatch create_project, /api/ui/projects/create, and mesh.mjs projects create/register work end to end", async (t) => {
  const { createUiRouter } = await import("../../src/ui/api.js");
  const { autoSyncMesh } = await import("../../src/core/mesh.js");

  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const workspaceRaw = path.join(dir, "workspace");
  const outsideDir = path.join(dir, "outside");
  await mkdir(home, { recursive: true });
  await mkdir(workspaceRaw, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  const allowedRoot = await realpath(workspaceRaw);
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(
    path.join(home, ".codex", ".codex-global-state.json"),
    JSON.stringify({ "local-projects": {}, "project-order": [], "electron-saved-workspace-roots": [] }),
    "utf8"
  );
  await writeFile(path.join(home, ".claude.json"), JSON.stringify({ projects: {} }), "utf8");

  const config = createRuntimeConfig({
    cwd: allowedRoot,
    env: {
      SECRET_KEY: "proj-tool-secret-9999",
      CONNECTION_MODE: "local",
      LOCAL_CONTROL_ROOTS: allowedRoot,
      ALLOW_AGENTS: "1",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const dispatched = [];
  const providers = new Map([
    [
      "codex",
      {
        probe: () => ({ engine: "codex", available: true, supportsPush: true, foregroundPush: false, queueSupported: false }),
        async dispatch(opts) {
          dispatched.push(opts);
          return { sessionId: "proj-created-sess-1", status: "working", transport: "codex_exec" };
        },
        async pushMessage() {
          return { delivered: true, transport: "codex_exec" };
        },
      },
    ],
  ]);

  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: allowedRoot,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (candidate, opts = {}) =>
      config.resolveAllowedPath(candidate || config.state.allowedRoots[0] || ".", { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers,
  });

  const registry = createToolRegistry({ config, auth, audit, agentHub: hub });
  const secretChars = JSON.stringify(registry.descriptorsFor({ kind: "secret-key" })).length;
  assert.ok(secretChars < 16000, `Expected slimmed tools/list < 16000 chars with agent_project, got ${secretChars}`);

  // 1. agent_project create -> list -> register
  const createRes = await registry.callTool(
    {
      params: {
        name: "agent_project",
        arguments: { action: "create", project: "mcp-alpha", engines: ["codex", "claude"] },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(createRes.isError, undefined);
  assert.equal(createRes.structuredContent.ok, true);
  assert.equal(createRes.structuredContent.created, true);
  assert.equal(createRes.structuredContent.gitInitialized, true);
  const createdAlphaPath = createRes.structuredContent.project.path;
  assert.equal(existsSync(path.join(createdAlphaPath, ".git")), true);

  const listRes = await registry.callTool(
    {
      params: {
        name: "agent_project",
        arguments: { action: "list", query: "mcp-alpha", engine: "codex" },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(listRes.isError, undefined);
  assert.equal(listRes.structuredContent.count, 1);
  assert.equal(listRes.structuredContent.projects[0].name, "mcp-alpha");

  // 2. Whitelist boundary guard
  const outsideRes = await registry.callTool(
    {
      params: {
        name: "agent_project",
        arguments: { action: "create", project: "evil-app", parent_dir: outsideDir },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(outsideRes.isError, true);

  // 3. agent_dispatch fails when project missing & create_project=false, succeeds when create_project=true
  const missingDispatch = await registry.callTool(
    {
      params: {
        name: "agent_dispatch",
        arguments: { engine: "codex", project: "brand-new-chat-proj", prompt: "init" },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(missingDispatch.isError, true);

  const autoCreateDispatch = await registry.callTool(
    {
      params: {
        name: "agent_dispatch",
        arguments: { engine: "codex", project: "brand-new-chat-proj", create_project: true, prompt: "hello project" },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(autoCreateDispatch.isError, undefined);
  assert.equal(autoCreateDispatch.structuredContent.project, "brand-new-chat-proj");
  assert.equal(existsSync(path.join(autoCreateDispatch.structuredContent.cwd, ".git")), true);
  assert.equal(path.basename(dispatched[0].cwd), "brand-new-chat-proj");

  // 4. /api/ui/projects/create & /api/ui/projects via UI router
  const uiRouter = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home });
  t.after(() => uiRouter.close());
  const uiServer = createHttpServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    void uiRouter.handle(req, res, url);
  });
  await new Promise((r) => uiServer.listen(0, "127.0.0.1", r));
  t.after(() => uiServer.close());
  const uiOrigin = `http://127.0.0.1:${uiServer.address().port}`;

  const uiCreateRes = await fetch(`${uiOrigin}/api/ui/projects/create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: "ui-born-app", git_init: false }),
  });
  assert.equal(uiCreateRes.status, 200);
  const uiCreateJson = await uiCreateRes.json();
  assert.equal(uiCreateJson.ok, true);
  assert.equal(uiCreateJson.gitInitialized, false);
  assert.equal(uiCreateJson.project.name, "ui-born-app");

  const uiListRes = await fetch(`${uiOrigin}/api/ui/projects`);
  assert.equal(uiListRes.status, 200);
  const uiListJson = await uiListRes.json();
  assert.ok(uiListJson.projects.some((p) => p.name === "ui-born-app"));

  // 5. mesh.mjs projects create/register + dispatch --create-project
  autoSyncMesh("", home, new Set(["codex"]), "zh");
  const meshScriptPath = path.join(home, ".agents", "skills", "localmcp-mesh", "mesh.mjs");
  const rpcCalls = [];
  const rpcServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mesh-proj-cli-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } }));
        return;
      }
      rpcCalls.push(body.params);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { ok: true, echoedTool: body.params?.name } } }));
    });
  });
  await new Promise((r) => rpcServer.listen(0, "127.0.0.1", r));
  t.after(() => rpcServer.close());
  const runMesh = async (...args) => {
    const { stdout } = await execFileAsync(process.execPath, [meshScriptPath, ...args], {
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
      env: { ...process.env, LOCALMCP_URL: `http://127.0.0.1:${rpcServer.address().port}/mcp` },
    });
    return JSON.parse(stdout);
  };

  await runMesh("projects", "create", "cli-app", "--parent", allowedRoot, "--engines", "codex,claude", "--no-git");
  assert.equal(rpcCalls.at(-1).name, "agent_project");
  assert.deepEqual(rpcCalls.at(-1).arguments, {
    action: "create",
    project: "cli-app",
    parent_dir: allowedRoot,
    engines: ["codex", "claude"],
    git_init: false,
  });

  await runMesh("projects", "register", createdAlphaPath, "--engines", "dsh");
  assert.equal(rpcCalls.at(-1).name, "agent_project");
  assert.deepEqual(rpcCalls.at(-1).arguments, {
    action: "register",
    project: createdAlphaPath,
    engines: ["dsh"],
  });

  await runMesh("dispatch", "Start work", "--project", "cli-new", "--create-project", "--no-git");
  assert.equal(rpcCalls.at(-1).name, "agent_dispatch");
  assert.equal(rpcCalls.at(-1).arguments.create_project, true);
  assert.equal(rpcCalls.at(-1).arguments.git_init, false);
});

test("Antigravity CreateConversation binds v2 projectId, populates planModel fallback, and blocks bare model-less SendUserCascadeMessage", async (t) => {
  const { createAntigravityAdapter, readAntigravityDefaultPlanModel } = await import("../../src/agents/providers.js");
  const {
    discoverAgentProjects,
    readAntigravityConfigProjects,
    resolveAntigravityProjectId,
    toAntigravityWorkspaceUri,
  } = await import("../../src/agents/projects.js");

  const home = await temporary(t);
  const projGit = await realpath(await temporary(t));
  const projPlain = await realpath(await temporary(t));
  const projUnregistered = await realpath(await temporary(t));

  const projectsDir = path.join(home, ".gemini", "config", "projects");
  await mkdir(projectsDir, { recursive: true });
  const gitProjectId = "11111111-2222-3333-4444-555555555555";
  const plainProjectId = "66666666-7777-8888-9999-aaaaaaaaaaaa";

  await writeFile(
    path.join(projectsDir, `${gitProjectId}.json`),
    JSON.stringify({
      id: gitProjectId,
      name: "git-proj",
      projectResources: {
        resources: [{ gitFolder: { folderUri: toAntigravityWorkspaceUri(projGit), defaultBranch: "main" } }],
      },
    }),
    "utf8"
  );
  await writeFile(
    path.join(projectsDir, `${plainProjectId}.json`),
    JSON.stringify({
      id: plainProjectId,
      name: "plain-proj",
      projectResources: {
        resources: [{ folderUri: toAntigravityWorkspaceUri(projPlain) }],
      },
    }),
    "utf8"
  );
  await writeFile(
    path.join(projectsDir, "sidecar-ignored.json"),
    JSON.stringify({
      id: "99999999-9999-9999-9999-999999999999",
      name: "swarm/swarm_board",
      sidecar: { sidecarId: "swarm/swarm_board" },
      projectResources: { resources: [{ folderUri: toAntigravityWorkspaceUri(projUnregistered) }] },
    }),
    "utf8"
  );
  await writeFile(
    path.join(projectsDir, "default-cli-project.json"),
    JSON.stringify({ id: "default-cli-project", name: "default" }),
    "utf8"
  );

  // 1. Project discovery & resolution support both folderUri and gitFolder.folderUri while skipping sidecar/default entries.
  const cfgProjects = readAntigravityConfigProjects(home);
  assert.equal(cfgProjects.length, 2);
  assert.equal(resolveAntigravityProjectId(projGit, home), gitProjectId);
  assert.equal(resolveAntigravityProjectId(projPlain, home), plainProjectId);
  assert.equal(resolveAntigravityProjectId(projUnregistered, home), "");

  const discovered = discoverAgentProjects({ homeDir: home, allowedRoots: [projGit, projPlain] });
  const gitEntry = discovered.find((p) => p.path === projGit);
  const plainEntry = discovered.find((p) => p.path === projPlain);
  assert.ok(gitEntry?.engines.includes("antigravity"));
  assert.ok(gitEntry?.sources.includes("antigravity_project_config"));
  assert.ok(plainEntry?.engines.includes("antigravity"));

  const rpcCalls = [];
  let failCreateConversation = false;
  const createdConvId = "bbbbbbbb-1111-2222-3333-444444444444";
  const legacyCascadeId = "cccccccc-1111-2222-3333-444444444444";
  const cliConvId = "dddddddd-1111-2222-3333-444444444444";

  const mockServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      rpcCalls.push({
        url: req.url,
        agyCsrf: req.headers["x-antigravity-csrf-token"],
        codeiumCsrf: req.headers["x-codeium-csrf-token"],
        body,
      });
      if (req.url.endsWith("/CreateConversation")) {
        if (failCreateConversation) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "unimplemented" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ conversation: { id: createdConvId, metadata: { projectId: body.projectId } } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url.endsWith("/StartCascade")) {
        res.end(JSON.stringify({ cascadeId: legacyCascadeId }));
      } else {
        res.end(JSON.stringify({}));
      }
    });
  });
  await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
  t.after(() => mockServer.close());
  const port = mockServer.address().port;

  const cliCalls = [];
  const adapter = createAntigravityAdapter({
    findLsExe: () => process.execPath,
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: port, csrfToken: "csrf-v2-test" }),
    homeDir: home,
    execAgentApi: async (_file, args) => {
      cliCalls.push(args);
      return { stdout: `Created conversation ${cliConvId}`, stderr: "" };
    },
  });

  // 2. Registered project uses ConversationService/CreateConversation without hardcoded "pro" fallback and skips StartCascade.
  const v2Res = await adapter.dispatch({ prompt: "Run v2 task", cwd: projGit, title: "V2 Git Task" });
  assert.equal(v2Res.sessionId, createdConvId);
  assert.equal(v2Res.projectId, gitProjectId);
  assert.equal(v2Res.transport, "agentapi_connectrpc");
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].url, "/product.v1.ConversationService/CreateConversation");
  assert.equal(rpcCalls[0].agyCsrf, "csrf-v2-test");
  assert.deepEqual(rpcCalls[0].body, {
    projectId: gitProjectId,
    title: "V2 Git Task",
    prompt: [{ text: "Run v2 task" }],
  });

  // 3. Unregistered project with no antigravity_state.pbtxt still binds workspaceUris via StartCascade (without requestedModel) + agentapi send-message, never bare SendUserCascadeMessage or workspace-less new-conversation.
  rpcCalls.length = 0;
  cliCalls.length = 0;
  assert.equal(readAntigravityDefaultPlanModel(home), "");
  const fallbackCliRes = await adapter.dispatch({ prompt: "No model fallback", cwd: projUnregistered, title: "Fallback CLI" });
  assert.equal(fallbackCliRes.sessionId, legacyCascadeId);
  assert.equal(fallbackCliRes.cwd, projUnregistered);
  assert.equal(fallbackCliRes.workspaceUri, toAntigravityWorkspaceUri(projUnregistered));
  assert.equal(fallbackCliRes.transport, "agentapi_connectrpc");
  const noModelStart = rpcCalls.find((c) => c.url.endsWith("/StartCascade"));
  assert.ok(noModelStart, "StartCascade must bind workspaceUris even without pbtxt");
  assert.deepEqual(noModelStart.body.workspaceUris, [toAntigravityWorkspaceUri(projUnregistered)]);
  assert.equal(noModelStart.body.requestedModel, undefined);
  assert.equal(rpcCalls.some((c) => c.url.endsWith("/SendUserCascadeMessage")), false);
  assert.equal(cliCalls.length, 1);
  assert.equal(cliCalls[0][1], "send-message");
  assert.equal(cliCalls[0].at(-2), legacyCascadeId);

  // 4. CreateConversation 404 + antigravity_state.pbtxt present -> falls back to StartCascade + SendUserCascadeMessage WITH cascadeConfig.plannerConfig.planModel.
  await mkdir(path.join(home, ".gemini", "antigravity"), { recursive: true });
  await writeFile(
    path.join(home, ".gemini", "antigravity", "antigravity_state.pbtxt"),
    "agent_onboarding_completed: AGENT_ONBOARDING_STATE_COMPLETED\nlast_selected_agent_model: MODEL_PLACEHOLDER_M535\n",
    "utf8"
  );
  assert.equal(readAntigravityDefaultPlanModel(home), "MODEL_PLACEHOLDER_M535");
  rpcCalls.length = 0;
  cliCalls.length = 0;
  failCreateConversation = true;
  const legacyRes = await adapter.dispatch({ prompt: "Legacy cascade task", cwd: projPlain, title: "Legacy Task" });
  assert.equal(legacyRes.sessionId, legacyCascadeId);
  assert.equal(legacyRes.transport, "agentapi_connectrpc");
  const startLegacy = rpcCalls.find((c) => c.url.endsWith("/StartCascade"));
  const sendLegacy = rpcCalls.find((c) => c.url.endsWith("/SendUserCascadeMessage"));
  assert.equal(startLegacy?.body?.requestedModel, "MODEL_PLACEHOLDER_M535");
  assert.equal(sendLegacy?.body?.cascadeConfig?.plannerConfig?.planModel, "MODEL_PLACEHOLDER_M535");
  assert.equal(cliCalls.length, 0);

  // 5. Unregistered project with explicit non-enum model alias ("flash") preserves workspace via StartCascade + agentapi send-message instead of dropping cwd via new-conversation.
  rpcCalls.length = 0;
  cliCalls.length = 0;
  const aliasCliRes = await adapter.dispatch({ prompt: "Flash task", cwd: projUnregistered, model: "flash", title: "Flash Alias" });
  assert.equal(aliasCliRes.sessionId, legacyCascadeId);
  assert.equal(aliasCliRes.cwd, projUnregistered);
  assert.equal(aliasCliRes.workspaceUri, toAntigravityWorkspaceUri(projUnregistered));
  assert.equal(aliasCliRes.transport, "agentapi_connectrpc");
  assert.equal(rpcCalls.some((c) => c.url.endsWith("/StartCascade")), true);
  assert.equal(rpcCalls.some((c) => c.url.endsWith("/SendUserCascadeMessage")), false);
  assert.equal(cliCalls.length, 1);
  assert.equal(cliCalls[0][1], "send-message");
  assert.equal(cliCalls[0].at(-2), legacyCascadeId);
});

test("Short session IDs resolve across immediate new_session index, task store, and disk scans while failing fast on 0-hit and ambiguous matches", async (t) => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const brainDir = path.join(homeDir, ".gemini", "antigravity", "brain");
  const baseDir = path.join(dir, "hub");
  const createdUuid = "4312c958-cd87-4148-a48c-911c9b5a3b66";
  const diskOnlyUuid = "778899aa-1111-2222-3333-444455556666";
  const collideUuidA = "aabb1122-0000-0000-0000-000000000001";
  const collideUuidB = "aabb1122-0000-0000-0000-000000000002";

  const apiCalls = [];
  const makeAgAdapter = () =>
    createAntigravityAdapter({
      findLsExe: () => "language_server_mock",
      findAgyCli: () => "",
      findActiveHub: () => ({ pid: process.pid, httpPort: 54399, csrfToken: "csrf-short-id" }),
      brainDir,
      homeDir,
      execAgentApi: async (_file, args) => {
        apiCalls.push(args);
        if (args[1] === "new-conversation") {
          return { stdout: `Created conversation ${createdUuid}`, stderr: "" };
        }
        return { stdout: "ok", stderr: "" };
      },
    });

  const config = createRuntimeConfig({ cwd: dir, env: { SECRET_KEY: randomUUID(), ALLOW_AGENTS: "1" } });
  const makeHubAndRegistry = () => {
    const codexExecCalls = [];
    const dshSpawnCalls = [];
    const codex = createCodexAdapter({
      findBin: () => "codex.exe",
      homeDir,
      env: { OPENAI_API_KEY: "sk-test-codex-short" },
      probeQueue: () => true,
      execCli: async (_bin, args) => {
        codexExecCalls.push(args);
        return { stdout: "queued", stderr: "" };
      },
    });
    const dsh = createDshAdapter({
      findBin: () => "dsh.cmd",
      homeDir,
      env: { DEEPSEEK_API_KEY: "sk-test-dsh-short" },
      spawnCli: (opts) => {
        dshSpawnCalls.push(opts);
        return { pid: process.pid };
      },
    });
    const hub = createAgentHub({
      baseDir,
      defaultCwd: dir,
      homeDir,
      providers: new Map([
        ["antigravity", makeAgAdapter()],
        ["codex", codex],
        ["dsh", dsh],
      ]),
    });
    const registry = createToolRegistry({
      config,
      auth: createAuthService({ config }),
      audit: createAuditLogger({ auditDir: path.join(dir, "audit") }),
      agentHub: hub,
    });
    return { hub, registry, codexExecCalls, dshSpawnCalls };
  };

  let { hub, registry } = makeHubAndRegistry();
  const callTool = async (name, args, reg = registry) => reg.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });

  // 1. new_session returns full UUID; immediate ag:<8-char> and bare 8-char follow-ups resolve before brainDir exists on disk.
  const created = await callTool("agent_dispatch", {
    engine: "antigravity",
    new_session: true,
    prompt: "first turn",
  });
  assert.equal(created.isError, undefined);
  assert.equal(created.structuredContent.task.sessionId, createdUuid);

  // Poison touchAgent with ag:4312c958 as from_agent to ensure implicit custom/inbox never shadows push routing.
  await callTool("agent_list", { from_agent: "ag:4312c958", include_sessions: false });

  await callTool("agent_result", { task_id: created.structuredContent.task.taskId, action: "complete", result_text: "first done" });
  apiCalls.length = 0;
  const followDispatch = await callTool("agent_dispatch", {
    target: "ag:4312c958",
    prompt: "second turn via short id",
  });
  assert.equal(followDispatch.isError, undefined);
  assert.equal(followDispatch.structuredContent.delivery, "push");
  assert.equal(followDispatch.structuredContent.task.sessionId, createdUuid);
  assert.equal(apiCalls.length, 1);
  assert.ok(apiCalls[0].includes(createdUuid));
  assert.ok(!apiCalls[0].includes("4312c958"));

  apiCalls.length = 0;
  const followNotify = await callTool("agent_notify", {
    action: "send",
    to_agent: "ag:4312c958",
    message: "notify via short id",
  });
  assert.equal(followNotify.isError, undefined);
  assert.equal(followNotify.structuredContent.delivery, "push");
  assert.equal(followNotify.structuredContent.sessionId, createdUuid);
  assert.equal(apiCalls.length, 1);
  assert.ok(apiCalls[0].includes(createdUuid));

  await callTool("agent_result", { task_id: followDispatch.structuredContent.task.taskId, action: "complete", result_text: "second done" });
  apiCalls.length = 0;
  const bareFollow = await callTool("agent_dispatch", {
    target: "4312c958",
    prompt: "bare short hex id",
  });
  assert.equal(bareFollow.isError, undefined);
  assert.equal(bareFollow.structuredContent.delivery, "push");
  assert.equal(bareFollow.structuredContent.task.sessionId, createdUuid);
  assert.ok(apiCalls[0].includes(createdUuid));

  await callTool("agent_result", { task_id: bareFollow.structuredContent.task.taskId, action: "complete", result_text: "third done" });
  // 2. Across hub reload (fresh in-memory _sessionIndex, still no disk brainDir), task store preserves short-ID resolution;
  //    poisoned legacy tasks with truncated sessionId are ignored.
  hub.store.createTask({ engine: "antigravity", sessionId: "4312c958", title: "legacy poisoned", prompt: "stale" });
  await hub.close();
  const reloaded = makeHubAndRegistry();
  hub = reloaded.hub;
  registry = reloaded.registry;
  t.after(async () => {
    await hub?.close?.();
  });
  apiCalls.length = 0;
  const postReload = await callTool("agent_dispatch", { target: "ag:4312c958", prompt: "after reload" });
  assert.equal(postReload.isError, undefined);
  assert.equal(postReload.structuredContent.task.sessionId, createdUuid);
  assert.ok(apiCalls[0].includes(createdUuid));
  await callTool("agent_result", { task_id: postReload.structuredContent.task.taskId, action: "complete", result_text: "fourth done" });

  // 3. Disk-only Antigravity folder (without transcript.jsonl), Codex rollout, and DSH session-* dir resolve by short ID.
  await mkdir(path.join(brainDir, diskOnlyUuid), { recursive: true });
  const codexUuid = "019c8888-aaaa-bbbb-cccc-ddddeeeeffff";
  const codexFile = path.join(homeDir, ".codex", "sessions", "2026", "12", "10", `rollout-2026-12-10-${codexUuid}.jsonl`);
  await mkdir(path.dirname(codexFile), { recursive: true });
  await writeFile(codexFile, `${JSON.stringify({ type: "session_meta", payload: { id: codexUuid, cwd: dir } })}\n`, "utf8");

  const dshSid = "session-55667788-aaaa-bbbb-cccc-ddddeeeeffff";
  const dshFile = path.join(homeDir, ".dsh", "sessions", "ws1", dshSid, "session.v4.jsonl.zstd");
  await mkdir(path.dirname(dshFile), { recursive: true });
  await writeFile(dshFile, "stub", "utf8");

  const listedRes = await callTool("agent_list", { include_sessions: true, limit: 20 });
  const dshListed = listedRes.structuredContent.discoveredSessions.find((s) => s.sessionId === dshSid);
  assert.equal(dshListed?.agentId, "dsh:55667788");

  apiCalls.length = 0;
  const agDiskFollow = await callTool("agent_dispatch", { target: "ag:778899aa", prompt: "disk ag" });
  assert.equal(agDiskFollow.isError, undefined);
  assert.equal(agDiskFollow.structuredContent.task.sessionId, diskOnlyUuid);
  assert.ok(apiCalls[0].includes(diskOnlyUuid), JSON.stringify(apiCalls));
  await callTool("agent_result", { task_id: agDiskFollow.structuredContent.task.taskId, action: "complete", result_text: "disk done" });

  const codexShort = await callTool("agent_dispatch", { target: "codex:019c8888", prompt: "short codex" });
  assert.equal(codexShort.isError, undefined);
  assert.equal(codexShort.structuredContent.task.sessionId, codexUuid);
  assert.ok(reloaded.codexExecCalls[0].includes(codexUuid));

  const dshShort = await callTool("agent_dispatch", { target: "dsh:55667788", prompt: "short dsh" });
  assert.equal(dshShort.isError, undefined);
  assert.equal(dshShort.structuredContent.task.sessionId, dshSid);
  assert.ok(reloaded.dshSpawnCalls[0].args.includes(dshSid));

  // 4. 0-hit short IDs fail fast with session_not_found in both dispatch & notify (never push, never fake ok:true).
  apiCalls.length = 0;
  for (const [toolName, args] of [
    ["agent_dispatch", { target: "ag:deadbeef", prompt: "must fail" }],
    ["agent_dispatch", { target: "deadbeef", prompt: "bare short must fail" }],
    ["agent_dispatch", { target: "codex:deadbeef", prompt: "codex short must fail" }],
    ["agent_notify", { action: "send", to_agent: "ag:deadbeef", message: "notify must fail" }],
    ["agent_notify", { action: "send", to_agent: "deadbeef", message: "bare notify must fail" }],
  ]) {
    const errRes = await callTool(toolName, args);
    assert.equal(errRes.isError, true);
    assert.equal(errRes.structuredContent?.ok, false);
    assert.equal(errRes.structuredContent?.issue, "session_not_found");
  }
  assert.equal(apiCalls.length, 0);

  // Direct adapter pushMessage rejects non-UUID targetId instead of silently calling language_server.
  const directAg = makeAgAdapter();
  await assert.rejects(
    () => directAg.pushMessage({ targetId: "4312c958", message: "direct truncated" }),
    (err) => err.issue === "invalid_session_id" && err.engine === "antigravity"
  );
  assert.equal(apiCalls.length, 0);

  let cuaCalls = 0;
  const targetScopedFallback = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54399, csrfToken: "csrf-target-cua" }),
    homeDir,
    env: {},
    cuaClient: {
      async callTool() {
        cuaCalls += 1;
        return { structuredContent: { windows: [{ window_id: 12, pid: 34, app_name: "Antigravity", title: "Antigravity" }] } };
      },
    },
    execAgentApi: async () => {
      throw createMacQuarantineError({ engine: "antigravity", bin: "/Applications/Antigravity.app/Contents/MacOS/Antigravity" });
    },
  });
  await assert.rejects(
    () => targetScopedFallback.pushMessage({ targetId: createdUuid, message: "must stay on this conversation" }),
    /macOS Gatekeeper quarantine/
  );
  assert.equal(cuaCalls, 0, "an existing conversation ID cannot be substituted with an unverified desktop window");

  // 5. Multi-hit prefix collision fails fast with ambiguous_session_id and lists candidates.
  await mkdir(path.join(brainDir, collideUuidA), { recursive: true });
  await mkdir(path.join(brainDir, collideUuidB), { recursive: true });

  for (const [toolName, args] of [
    ["agent_dispatch", { target: "ag:aabb1122", prompt: "ambiguous" }],
    ["agent_notify", { action: "send", to_agent: "ag:aabb1122", message: "ambiguous notify" }],
  ]) {
    const ambRes = await callTool(toolName, args);
    assert.equal(ambRes.isError, true);
    assert.equal(ambRes.structuredContent?.ok, false);
    assert.equal(ambRes.structuredContent?.issue, "ambiguous_session_id");
    assert.deepEqual(
      ambRes.structuredContent?.candidates?.slice().sort(),
      [`antigravity:${collideUuidA}`, `antigravity:${collideUuidB}`]
    );
  }
  assert.equal(apiCalls.length, 0);

  // Full UUID disambiguates cleanly.
  const disambiguated = await callTool("agent_dispatch", {
    target: `ag:${collideUuidB}`,
    prompt: "exact full uuid",
  });
  assert.equal(disambiguated.isError, undefined);
  assert.equal(disambiguated.structuredContent.task.sessionId, collideUuidB);
  assert.ok(apiCalls[0].includes(collideUuidB));
});

test("delayed legacy metadata probe cannot be mistaken for the next session send", async (t) => {
  const dir = await temporary(t);
  const calls = [];
  let releaseProbe;
  let notifyProbe;
  let releaseSend;
  let notifySend;
  const probeReached = new Promise((resolve) => { notifyProbe = resolve; });
  const probeGate = new Promise((resolve) => { releaseProbe = resolve; });
  const sendReached = new Promise((resolve) => { notifySend = resolve; });
  const sendGate = new Promise((resolve) => { releaseSend = resolve; });
  const oldTarget = "4312c958-0000-0000-0000-000000000001";
  const target = "aabb1122-0000-0000-0000-000000000002";
  await mkdir(path.join(dir, "brain", oldTarget), { recursive: true });
  const adapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54399, csrfToken: "fixture" }),
    brainDir: path.join(dir, "brain"),
    homeDir: dir,
    env: {},
    fetchImpl: async () => { throw new Error("network forbidden in fixture"); },
    execAgentApi: async (_file, args) => {
      calls.push({ phase: "start", args: [...args] });
      if (args[1] === "get-conversation-metadata" && args[2] === oldTarget) {
        notifyProbe();
        await probeGate;
      }
      if (args[1] === "send-message") {
        notifySend();
        await sendGate;
      }
      calls.push({ phase: "finish", args: [...args] });
      return { stdout: "ok", stderr: "" };
    },
  });
  const oldInspect = adapter.inspect({ sessionId: oldTarget, status: "working" });
  await probeReached;
  const newSend = adapter.pushMessage({ targetId: target, message: "exact full uuid", asUser: false });
  await sendReached;
  releaseProbe();
  await oldInspect;
  releaseSend();
  const result = await newSend;
  assert.equal(result.delivered, true);
  const oldStart = calls.findIndex((entry) => entry.phase === "start" && entry.args[1] === "get-conversation-metadata" && entry.args[2] === oldTarget);
  const oldFinish = calls.findIndex((entry) => entry.phase === "finish" && entry.args[1] === "get-conversation-metadata" && entry.args[2] === oldTarget);
  const sendStart = calls.findIndex((entry) => entry.phase === "start" && entry.args[1] === "send-message");
  const sendFinish = calls.findIndex((entry) => entry.phase === "finish" && entry.args[1] === "send-message");
  assert.ok(oldStart >= 0 && oldStart < sendStart && sendStart < oldFinish && oldFinish < sendFinish, JSON.stringify(calls));
  const sends = calls.filter((entry) => entry.phase === "start" && entry.args[1] === "send-message").map((entry) => entry.args);
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].slice(-2), [target, "exact full uuid"]);
  assert.ok(!sends[0].includes(oldTarget));
  assert.ok(!sends[0].includes(oldTarget.slice(0, 8)));
  assert.ok(!sends[0].includes(target.slice(0, 8)));
});

test("Antigravity extracts RPC conversationId ignoring prompt UUIDs, avoids RPC JSON output leak, heals misbound tasks, and prunes dead virtual shells", async (t) => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const brainDir = path.join(homeDir, ".gemini", "antigravity", "brain");
  const projDir = path.join(dir, "creatorOS-wt");
  await mkdir(projDir, { recursive: true });

  const promptUuid = "5b24f791-aaaa-bbbb-cccc-111111111111";
  const realConvId = "7df5c1f5-22e8-4544-90c8-66fbf729a62f";
  let fakeNow = Date.now();

  const adapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54998, csrfToken: "csrf-ag" }),
    brainDir,
    homeDir,
    now: () => fakeNow,
    missingTranscriptGraceMs: 90_000,
    execAgentApi: async (_file, args) => {
      if (args[1] === "new-conversation") {
        const rpcEnvelope = {
          prompt: `See https://workbench.local/remote/chat/antigravity/session/${promptUuid}`,
          response: { newConversation: { conversationId: realConvId, title: "Fixed Task" } },
        };
        return { stdout: JSON.stringify(rpcEnvelope), stderr: "" };
      }
      if (args[1] === "get-conversation-metadata") {
        return { stdout: JSON.stringify({ running: false }), stderr: "" };
      }
      return { stdout: "ok", stderr: "" };
    },
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });

  // 1. new-conversation with UUID inside echoed prompt must bind realConvId and NOT leak RPC JSON into task output
  const started = await hub.dispatchTask({
    engine: "antigravity",
    prompt: `Continue session ${promptUuid}`,
    title: "Canvas Weights",
  });
  assert.equal(started.task.sessionId, realConvId);
  const taskOut = hub.store.readTaskOutput(started.task.taskId, { cursor: null, maxChars: 4000 });
  assert.equal(taskOut.text.trim(), "");

  // 2. Missing transcript converges to failed once missingTranscriptGraceMs passes instead of sticking 24h
  fakeNow += 95_000;
  const timedOut = await hub.getOrUpdateResult({ task_id: started.task.taskId });
  assert.equal(timedOut.task.status, "failed");

  // 3. Historical misbound task repair (promptUuid taskId -> realConvId disk session + empty virtual shell SQLite prune)
  const realLogDir = path.join(brainDir, realConvId, ".system_generated", "logs");
  await mkdir(realLogDir, { recursive: true });
  await writeFile(
    path.join(realLogDir, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", content: "Organize canvas weights", timestamp: "2026-12-12T02:50:00Z" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Done.", timestamp: "2026-12-12T02:51:00Z" }),
    ].join("\n") + "\n",
    "utf8"
  );

  const hub2 = createAgentHub({
    baseDir: path.join(dir, "hub-heal"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });
  const misbound = hub2.store.createTask({
    engine: "antigravity",
    sessionId: promptUuid,
    cwd: projDir,
    title: "Canvas Weights Recovery",
    prompt: "fix weights",
    status: "working",
  });
  hub2.store.appendTaskOutput(
    misbound.taskId,
    JSON.stringify({ response: { newConversation: { conversationId: realConvId } } }) + "\n"
  );
  hub2.store.updateTask(misbound.taskId, { status: "cancelled", statusMessage: "User cancelled" });

  const { createSessionController } = await import("../../src/ui/sessions.js");
  const cfg = createRuntimeConfig({ cwd: projDir, env: { SECRET_KEY: randomUUID(), ALLOWED_ROOTS: projDir } });
  const dbPath = path.join(dir, "ui-heal.sqlite");
  const ctl = createSessionController({ config: cfg, agentHub: hub2, homeDir, dbPath });
  t.after(async () => {
    ctl.close();
  });

  const listed = ctl.listSessions({ limit: 50 });
  const fakeEntry = listed.sessions.find((s) => s.sessionId === promptUuid);
  const realEntry = listed.sessions.find((s) => s.sessionId === realConvId);
  assert.equal(fakeEntry, undefined, "Ghost virtual session 5b24f791 must be pruned");
  assert.ok(realEntry, "Real transcript session 7df5c1f5 must be surfaced");
  assert.equal(realEntry.cwd, projDir, "Real session must inherit repaired project cwd");
  assert.equal(hub2.store.getTask(misbound.taskId).sessionId, realConvId);
});

test("Dispatch reliability: Antigravity busy queueing vs interrupt=true, waiting/approval inbox auto-delivery, native queue compat, and headless disk logs", async (t) => {
  const dir = await realpath(await temporary(t));
  const homeDir = path.join(dir, "home");
  const brainDir = path.join(homeDir, ".gemini", "antigravity", "brain");
  const agSid = randomUUID();
  const agLog = path.join(brainDir, agSid, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(agLog), { recursive: true });

  const writeAgTranscript = async (entries, mtimeMs = Date.now()) => {
    await writeFile(agLog, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    const dt = new Date(mtimeMs);
    await utimes(agLog, dt, dt);
  };

  let agEntries = [
    { type: "USER_INPUT", content: "old turn" },
    { type: "PLANNER_RESPONSE", status: "DONE", content: "old reply", tool_calls: [] },
  ];
  await writeAgTranscript(agEntries, Date.now() - 60_000);

  let agMetaRunning = false;
  const agSentPrompts = [];
  const agCancelCalls = [];
  const agAdapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54555, csrfToken: "csrf-rel" }),
    brainDir,
    homeDir,
    execAgentApi: async (_file, args) => {
      if (args[1] === "get-conversation-metadata") {
        return { stdout: JSON.stringify({ running: agMetaRunning }), stderr: "" };
      }
      if (args[1] === "send-message") {
        agSentPrompts.push(args[args.length - 1]);
        return { stdout: "sent ok", stderr: "" };
      }
      return { stdout: "ok", stderr: "" };
    },
    fetchImpl: async (url) => {
      if (url.includes("CancelCascade")) {
        agCancelCalls.push(url);
        return { ok: true, text: async () => "{}" };
      }
      return { ok: true, text: async () => "{}" };
    },
  });

  // Mock headless CLI provider spawning real Node child process (supports live streaming log + mid-run cancel)
  const fakeCliScript = path.join(dir, "fake-claude-cli.cjs");
  await writeFile(
    fakeCliScript,
    [
      "const fs = require('node:fs');",
      "const prompt = process.argv[process.argv.length - 1] || '';",
      "console.log(JSON.stringify({ session_id: 'cl-live-1', type: 'assistant', message: { content: [{ type: 'text', text: 'streamed:' + prompt }] } }));",
      "console.error('diag-stderr secret-key=shhh123');",
      "if (prompt.includes('HOLD_FOR_CANCEL')) {",
      "  setInterval(() => { console.log('tick-line'); }, 40);",
      "} else if (prompt.includes('FAIL_NOW')) {",
      "  console.error('boom failure line');",
      "  process.exit(9);",
      "} else {",
      "  console.log(JSON.stringify({ type: 'result', result: 'cli-done:' + prompt }));",
      "}",
    ].join("\n"),
    "utf8"
  );
  const claudeAdapter = createClaudeAdapter({
    findBin: () => process.execPath,
    homeDir,
    env: {},
    authStatusFn: () => ({ loggedIn: true }),
    inboxRoot: path.join(dir, "claude-inbox-empty"),
  });
  // Wrap claudeAdapter.dispatch to pass fakeCliScript cleanly through real spawnAsyncCli
  const origClaudeDispatch = claudeAdapter.dispatch.bind(claudeAdapter);
  const wrappedClaude = {
    ...claudeAdapter,
    async dispatch(opts) {
      const child = (await import("../../src/agents/providers/cli-runner.js")).spawnAsyncCli({
        bin: process.execPath,
        args: [fakeCliScript, "--prompt", opts.prompt],
        cwd: opts.cwd,
        taskId: opts.taskId,
        store: opts.store,
        parseLine: (await import("../../src/agents/providers/claude.js")).parseClaudeLine,
        parseStderr: true,
      });
      return {
        pid: child.pid || null,
        status: "working",
        statusMessage: "Claude mock headless started",
        remoteStopSupported: true,
        transport: "claude_cli",
        foregroundVisible: false,
      };
    },
    async pushMessage(opts) {
      return await this.dispatch({ ...opts, prompt: opts.message });
    },
  };
  assert.ok(typeof origClaudeDispatch === "function");

  // Mock DSH HTTP RPC server supporting queue + pendingInput approval pause
  const dshHome = path.join(dir, ".dsh");
  await mkdir(dshHome, { recursive: true });
  const secretBytes = Buffer.alloc(32, 0x3a);
  const b64u = (buf) => Buffer.from(buf).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
  await writeFile(
    path.join(dshHome, ".credentials.yaml"),
    `version: 1\nrecords:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n      secret: ${b64u(secretBytes)}\n`,
    "utf8"
  );
  let dshRunning = true;
  let dshPendingInput = [];
  const dshPrompts = [];
  const dshServer = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const envBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const method = req.url.replace(/^\/api\//, "");
    const reply = (value) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "server-response", rpcId: envBody.rpcId, result: { ok: true, value } }));
    };
    if (method === "session/list") return reply({ items: [{ sessionId: "session-cccccccc-1111-2222-3333-444444444444", blank: false }] });
    if (method === "workspace/create") return reply({ workspace: { workspaceId: "ws-dsh-1", path: dir } });
    if (method === "session/create") return reply({ sessionId: "session-cccccccc-1111-2222-3333-444444444444" });
    if (method === "session/prompt") {
      dshPrompts.push(envBody.payload?.args?.request);
      return reply({ accepted: true });
    }
    if (method === "session/state") {
      return reply({ cursor: 1, active: true, running: dshRunning, queue: [], pendingInput: dshPendingInput });
    }
    if (method === "session/events") {
      return reply({
        records: [
          {
            type: "approval/asked",
            data: { id: "dsh-req-42", toolName: "bash", command: "npm run deploy", reason: "Confirm deploy" },
          },
          { type: "assistant/message", message: { role: "assistant", content: [{ type: "text", text: "DSH finished" }] } },
        ],
      });
    }
    if (method === "session/cancel") {
      dshRunning = false;
      dshPendingInput = [];
      return reply({ accepted: true });
    }
    res.writeHead(404);
    res.end("nf");
  });
  await new Promise((r) => dshServer.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => dshServer.close(r)));
  const dshAdapter = createDshAdapter({
    findBin: () => "",
    dshHome,
    homeDir,
    serverUrls: [`http://127.0.0.1:${dshServer.address().port}`],
  });
  await dshAdapter.refreshProbe();

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir,
    providers: new Map([
      ["antigravity", agAdapter],
      ["claude", wrappedClaude],
      ["dsh", dshAdapter],
    ]),
  });
  t.after(() => hub.close());

  // --- 1. Antigravity same-session busy queueing + auto-drain ---
  agMetaRunning = false;
  const agTask1 = await hub.dispatchTask({
    target: `antigravity:${agSid}`,
    prompt: "step 1",
    from_agent: "coordinator",
  });
  assert.equal(agTask1.delivery, "push");
  assert.equal(agTask1.task.status, "working");
  assert.equal(agSentPrompts.length, 1);
  agMetaRunning = true;

  const agTask2 = await hub.dispatchTask({
    target: `ag:${agSid.slice(0, 8)}`,
    prompt: "step 2 should queue",
    from_agent: "coordinator",
  });
  assert.equal(agTask2.delivery, "queue");
  assert.equal(agTask2.queued, true);
  assert.equal(agTask2.queuePosition, 1);
  assert.equal(agTask2.blockingTaskId, agTask1.task.taskId);
  assert.equal(agTask2.task.status, "queued");
  // Critical: Task 1 must NOT be silently cancelled, and prompt 2 must NOT have been pushed yet!
  assert.equal(hub.store.getTask(agTask1.task.taskId).status, "working");
  assert.equal(agSentPrompts.length, 1);

  // Even after reconcileStaleTasks(atStartup: false), Task 1 remains working (no silent cancelled preemption!)
  hub.reconcileStaleTasks({ atStartup: false });
  assert.equal(hub.store.getTask(agTask1.task.taskId).status, "working");
  assert.equal(hub.store.getTask(agTask2.task.taskId).status, "queued");

  // Complete Turn 1 on disk + mark metadata idle -> transitions to unverified input_required; explicit report drains Task 2!
  agMetaRunning = false;
  agEntries.push({ type: "USER_INPUT", content: "step 1" });
  agEntries.push({ type: "PLANNER_RESPONSE", status: "DONE", content: "step 1 reply", tool_calls: [] });
  await writeAgTranscript(agEntries, Date.now() + 100);

  for (let i = 0; i < 40; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: agTask1.task.taskId });
    if (r.task.status === "input_required") break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal(hub.store.getTask(agTask1.task.taskId).status, "input_required");
  assert.equal(agSentPrompts.length, 1, "unverified shared transcript must not auto-drain queued Task 2");
  await hub.getOrUpdateResult({ task_id: agTask1.task.taskId, action: "complete", result_text: "step 1 reply" });
  for (let i = 0; i < 40; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: agTask2.task.taskId });
    if (r.task.status === "working" && agSentPrompts.length === 2) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal(hub.store.getTask(agTask1.task.taskId).status, "completed");
  assert.equal(agSentPrompts.length, 2);
  assert.match(agSentPrompts[1], /step 2 should queue/);
  assert.equal(hub.store.getTask(agTask2.task.taskId).status, "working");

  // --- 2. Explicit interrupt=true cancels active Task 2 and runs Task 3 immediately ---
  const agTask3 = await hub.dispatchTask({
    target: `antigravity:${agSid}`,
    prompt: "urgent interrupt step 3",
    interrupt: true,
    from_agent: "coordinator",
  });
  assert.equal(agTask3.delivery, "push");
  assert.equal(agTask3.interrupted, true);
  assert.deepEqual(agTask3.interruptedTaskIds, [agTask2.task.taskId]);
  assert.equal(hub.store.getTask(agTask2.task.taskId).status, "cancelled");
  assert.ok(agCancelCalls.length >= 1);
  assert.equal(agSentPrompts.length, 3);

  // Clean up Task 3 into ask_question input_required -> verifies inbox auto-delivery & non-idle status!
  agEntries.push({
    type: "CORTEX_STEP_TYPE_ASK_QUESTION",
    id: "ag-ask-77",
    status: "WAITING_FOR_USER",
    content: "Should I apply migration?",
    args: { questions: [{ question: "Should I apply migration?" }] },
  });
  await writeAgTranscript(agEntries, Date.now() + 250_000);
  let agWaitingPoll = null;
  for (let i = 0; i < 20; i += 1) {
    agWaitingPoll = await hub.getOrUpdateResult({ task_id: agTask3.task.taskId, from_agent: "coordinator" });
    if (agWaitingPoll.task.status === "input_required") break;
    await new Promise((res) => setTimeout(res, 25));
  }
  assert.equal(agWaitingPoll.task.status, "input_required");
  assert.equal(agWaitingPoll.task.uiStatus, "waiting");
  assert.ok(agWaitingPoll.inboxPiggyback?.unreadCount >= 1);
  const agListed = await hub.listAgents({ engine: "antigravity", include_sessions: true });
  assert.equal(agListed.discoveredSessions.find((s) => s.sessionId === agSid)?.status, "waiting");

  // --- 3. External busy detection (no active LocalMCP task) & auto-drain ---
  await hub.getOrUpdateResult({ task_id: agTask3.task.taskId, action: "complete", result_text: "done" });
  agMetaRunning = true;
  const extQueued = await hub.dispatchTask({
    target: `antigravity:${agSid}`,
    prompt: "wait for external busy turn",
    wait_seconds: 1,
  });
  assert.equal(extQueued.delivery, "queue");
  assert.equal(extQueued.queued, true);
  agMetaRunning = false;
  await hub.getOrUpdateResult({ task_id: extQueued.task.taskId, action: "cancel" });

  // --- 4. DSH waiting for approval auto-notifies coordinator + armed mesh-inbox & preserves native queue when running ---
  const coordMeshDir = path.join(homeDir, ".local-mcp", "mesh-inbox", "claude", "coord-mesh-1");
  await mkdir(path.join(coordMeshDir, "inbox"), { recursive: true });
  await mkdir(path.join(coordMeshDir, "received"), { recursive: true });
  await writeFile(
    path.join(coordMeshDir, "armed.json"),
    JSON.stringify({ v: 1, engine: "claude", session: "coord-mesh-1", pid: process.pid, heartbeatAt: Date.now() }),
    "utf8"
  );

  const dshT1 = await hub.dispatchTask({
    target: "dsh:session-cccccccc-1111-2222-3333-444444444444",
    prompt: "run dsh task 1",
    from_agent: "coordinator",
    reply_to: "claude:coord-mesh-1",
  });
  assert.equal(dshT1.delivery, "push");
  assert.equal(dshT1.transport, "dsh_http");

  // While running (not input_required), DSH HTTP native queue works without cancelling T1
  const dshNativeQ = await hub.dispatchTask({
    target: "dsh:session-cccccccc-1111-2222-3333-444444444444",
    prompt: "native dsh queued turn",
    from_agent: "coordinator",
  });
  assert.equal(dshNativeQ.delivery, "push");
  assert.equal(dshPrompts.length, 2);
  assert.equal(hub.store.getTask(dshT1.task.taskId).status, "working");

  // Now DSH enters waiting for approval (string fallback + approval/asked from session/events)
  dshPendingInput = ["approval"];
  let dshPoll = null;
  for (let i = 0; i < 20; i += 1) {
    dshPoll = await hub.getOrUpdateResult({ task_id: dshT1.task.taskId, from_agent: "coordinator" });
    if (dshPoll.task.status === "input_required") break;
    await new Promise((res) => setTimeout(res, 25));
  }
  assert.equal(dshPoll.task.status, "input_required");
  assert.equal(dshPoll.task.uiStatus, "waiting_approval");
  assert.equal(dshPoll.task.inputRequests?.dsh_approval?.requestId, "dsh-req-42");

  // While waiting approval, a new dispatch MUST queue behind in Hub rather than firing over approval!
  const dshBlockedQ = await hub.dispatchTask({
    target: "dsh:session-cccccccc-1111-2222-3333-444444444444",
    prompt: "wait behind approval",
    from_agent: "coordinator",
  });
  assert.equal(dshBlockedQ.delivery, "queue");
  assert.equal(dshBlockedQ.queued, true);

  const coordInbox = await hub.notifyOrInbox({ action: "inbox", from_agent: "coordinator", include_read: true });
  const dshAlert = coordInbox.messages.find((m) => m.taskId === dshT1.task.taskId && m.delivery === "approval_wait");
  assert.ok(dshAlert, "DSH approval should auto-deliver structured message to coordinator inbox");
  assert.match(dshAlert.content, /dsh-req-42/);
  assert.match(dshAlert.content, /npm run deploy/);
  assert.match(dshAlert.content, /agent_notify/);
  // Also delivered atomically into armed claude mesh-inbox directory
  const { readdirSync: readDirSyncLocal } = await import("node:fs");
  let meshFiles = [];
  for (let i = 0; i < 30; i += 1) {
    meshFiles = readDirSyncLocal(path.join(coordMeshDir, "inbox")).filter((f) => f.endsWith(".json"));
    if (meshFiles.length > 0) break;
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.equal(meshFiles.length, 1);
  const meshEnv = JSON.parse(await readFile(path.join(coordMeshDir, "inbox", meshFiles[0]), "utf8"));
  assert.match(meshEnv.body, /dsh-req-42/);
  assert.match(meshEnv.body, /npm run deploy/);
  await hub.getOrUpdateResult({ task_id: dshBlockedQ.task.taskId, action: "cancel" });
  dshPendingInput = [];
  dshRunning = false;
  await hub.getOrUpdateResult({ task_id: dshT1.task.taskId, action: "complete", result_text: "ok" });
  await hub.getOrUpdateResult({ task_id: dshNativeQ.task.taskId, action: "complete", result_text: "ok" });

  // --- 5. Headless CLI task streaming log + logPath + logTail on cancel and failure ---
  const cliHold = await hub.dispatchTask({
    engine: "claude",
    prompt: "HOLD_FOR_CANCEL",
    cwd: dir,
    headless: true,
    from_agent: "coordinator",
  });
  assert.ok(cliHold.task.logPath);
  assert.ok(cliHold.task.logPath.endsWith(`${cliHold.task.taskId}.log`));
  for (let i = 0; i < 60; i += 1) {
    const txt = existsSync(cliHold.task.logPath) ? await readFile(cliHold.task.logPath, "utf8") : "";
    if (txt.includes("tick-line") && txt.includes("[stderr]")) break;
    await new Promise((res) => setTimeout(res, 30));
  }
  const cancelledCli = await hub.getOrUpdateResult({
    task_id: cliHold.task.taskId,
    action: "cancel",
    message: "stop mid-run",
  });
  assert.equal(cancelledCli.task.status, "cancelled");
  assert.equal(cancelledCli.logPath, cliHold.task.logPath);
  assert.match(cancelledCli.logTail || "", /tick-line/);
  assert.match(cancelledCli.logTail || "", /\[cancel\] stop mid-run/);
  assert.ok(!(await readFile(cliHold.task.logPath, "utf8")).includes("shhh123"));

  const cliFail = await hub.dispatchTask({
    engine: "claude",
    prompt: "FAIL_NOW",
    cwd: dir,
    headless: true,
    from_agent: "coordinator",
  });
  let failedRes = null;
  for (let i = 0; i < 60; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: cliFail.task.taskId });
    if (r.task.status === "failed") {
      failedRes = r;
      break;
    }
    await new Promise((res) => setTimeout(res, 30));
  }
  assert.ok(failedRes, "Failing CLI task should transition to failed");
  assert.equal(failedRes.logPath, cliFail.task.logPath);
  assert.equal(failedRes.task.logPath, cliFail.task.logPath);
  assert.match(failedRes.logTail || "", /boom failure line/);
  assert.match(failedRes.logTail || "", /\[exit\] code=9/);
});

test("pushTask persists preBaseline and pushing guard before pushMessage resolves so concurrent _refreshTask never grabs stale replies", async (t) => {
  const dir = await temporary(t);

  let inspectCalls = 0;
  let releasePush = null;
  const pushInFlight = new Promise((resolve) => {
    releasePush = resolve;
  });

  const fakeProvider = {
    engine: "antigravity",
    probe: () => ({ engine: "antigravity", available: true, supportsPush: true, foregroundPush: true }),
    captureBaseline: () => ({
      dispatchedAtMs: 1700000000000,
      baselineMtimeMs: 1699999999000,
      baselineSize: 512,
      baselineLineCount: 10,
      baselineSummary: "STALE PREVIOUS TURN SUMMARY",
      baselineTailFingerprint: "fp-old",
      baselinePlannerLineIndex: 9,
      baselinePlannerFingerprint: "pfp-old",
    }),
    pushMessage: async () => {
      await pushInFlight;
      return {
        delivered: true,
        transport: "agentapi",
        foregroundVisible: true,
        baseline: {
          dispatchedAtMs: 1700000000000,
          baselineMtimeMs: 1699999999000,
          baselineSize: 512,
          baselineLineCount: 10,
          baselineSummary: "STALE PREVIOUS TURN SUMMARY",
          baselineTailFingerprint: "fp-old",
          baselinePlannerLineIndex: 9,
          baselinePlannerFingerprint: "pfp-old",
        },
      };
    },
    inspect: async (task) => {
      inspectCalls += 1;
      if (!task.baselineLineCount) {
        return {
          status: "completed",
          statusMessage: "Antigravity turn completed",
          result: { summary: "STALE PREVIOUS TURN SUMMARY", sessionId: task.sessionId },
        };
      }
      return { status: "working", statusMessage: "Waiting for Antigravity session to start new turn" };
    },
  };

  const hub = createAgentHub({
    baseDir: path.join(dir, "tasks"),
    defaultCwd: dir,
    homeDir: dir,
    providers: new Map([["antigravity", fakeProvider]]),
  });

  const task = hub.store.createTask({
    engine: "antigravity",
    targetAgent: "ag:11111111",
    sessionId: "11111111-2222-3333-4444-555555555555",
    title: "Follow-up task",
    prompt: "hello",
    cwd: dir,
  });

  const pushPromise = hub.pushTask(fakeProvider, task, {
    targetId: task.sessionId,
    title: "Follow-up task",
    message: "hello",
  });

  const midTask = hub.store.getTask(task.taskId);
  assert.equal(midTask.pushing, true);
  assert.equal(midTask.baselineLineCount, 10);
  assert.equal(midTask.baselineSummary, "STALE PREVIOUS TURN SUMMARY");

  const duringRefresh = await hub._refreshTask(task.taskId);
  assert.equal(duringRefresh.status, "working");
  assert.equal(inspectCalls, 0);

  releasePush();
  await pushPromise;

  const afterPush = hub.store.getTask(task.taskId);
  assert.equal(afterPush.pushing, false);
  assert.equal(afterPush.status, "working");
  assert.equal(afterPush.baselineLineCount, 10);

  const afterRefresh = await hub._refreshTask(task.taskId);
  assert.equal(afterRefresh.status, "working");
  assert.equal(inspectCalls, 1);
});

test("mesh.mjs auto-detects ANTIGRAVITY_CONVERSATION_ID and populates from_agent, from_session, and reply_to on notify & dispatch", async (t) => {
  const { buildMeshSkillFiles } = await import("../../src/core/mesh.js");
  const { createHttpServer } = { createHttpServer: (await import("node:http")).createServer };
  const dir = await temporary(t);
  const files = buildMeshSkillFiles({ allowWrites: true, allowShell: true, allowGui: false, allowAgents: true, lang: "zh" });
  const meshPath = path.join(dir, "mesh.mjs");
  await writeFile(meshPath, files["mesh.mjs"], "utf8");

  const rpcCalls = [];
  const srv = createHttpServer(async (req, res) => {
    let raw = "";
    for await (const ch of req) raw += ch.toString("utf8");
    const body = JSON.parse(raw || "{}");
    if (body.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: {} } })
      );
      return;
    }
    if (body.method === "tools/call") {
      rpcCalls.push(body.params);
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "{\"ok\":true}" }], structuredContent: { ok: true } } })
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));

  const agSid = "12345678-aaaa-4bbb-8ccc-999999999999";
  await execFileAsync(process.execPath, [meshPath, "notify", "codex:target-1", "hello from ag"], {
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
    env: {
      ...process.env,
      LOCALMCP_URL: `http://127.0.0.1:${srv.address().port}/mcp`,
      ANTIGRAVITY_CONVERSATION_ID: agSid,
      ANTIGRAVITY_SESSION_ID: "",
      CODEX_THREAD_ID: "",
    },
  });
  const call1 = rpcCalls.at(-1);
  assert.equal(call1.name, "agent_notify");
  assert.equal(call1.arguments.from_agent, `antigravity:${agSid}`);
  assert.equal(call1.arguments.from_session, agSid);
  assert.equal(call1.arguments.reply_to, `antigravity:${agSid}`);
});

test("agent_dispatch with project/cwd binds Antigravity workspace across helium-4 alias, unknown-model retry, worktree StartCascade, and keeps omitted-project status quo", async (t) => {
  const { toAntigravityWorkspaceUri } = await import("../../src/agents/projects.js");
  const dir = await realpath(await temporary(t));
  const home = path.join(dir, "home");
  const rootDir = path.join(dir, "workspace-root");
  const registeredProj = path.join(rootDir, "local-mcp");
  const unregisteredWt = path.join(rootDir, "local-mcp-wt-demo");
  await mkdir(path.join(registeredProj, ".git"), { recursive: true });
  await mkdir(path.join(unregisteredWt, ".git"), { recursive: true });

  const projectId = "fa11b534-19c0-4ae1-8111-1a9fbd206381";
  const projectsDir = path.join(home, ".gemini", "config", "projects");
  await mkdir(projectsDir, { recursive: true });
  await writeFile(
    path.join(projectsDir, `${projectId}.json`),
    JSON.stringify({
      id: projectId,
      name: "local-mcp",
      projectResources: { resources: [{ gitFolder: { folderUri: toAntigravityWorkspaceUri(registeredProj) } }] },
    }),
    "utf8"
  );

  const rpcCalls = [];
  const cliCalls = [];
  let rejectUnknownModel = true;
  let forceWorkspaceRpcFailure = false;
  const convId1 = "11111111-2222-3333-4444-555555555551";
  const cascadeId1 = "11111111-2222-3333-4444-555555555552";
  const cliNewConvId = "11111111-2222-3333-4444-555555555553";

  const srv = createHttpServer(async (req, res) => {
    let raw = "";
    for await (const ch of req) raw += ch.toString("utf8");
    const body = JSON.parse(raw || "{}");
    rpcCalls.push({ url: req.url, body });

    if (req.url.endsWith("/GetCascadeModelConfigData")) {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          clientModelConfigs: [
            { label: "Gemini Helium (High)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M556" }, modelId: "gemini-helium-high" },
          ],
          defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_PLACEHOLDER_M556" } },
        })
      );
      return;
    }

    if (forceWorkspaceRpcFailure) {
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ code: "internal", message: "hub failed" }));
      return;
    }

    if (req.url.endsWith("/CreateConversation")) {
      if (rejectUnknownModel && body.model && body.model !== "gemini-helium-high") {
        res.writeHead(400, { "content-type": "application/json" }).end(
          JSON.stringify({ code: "invalid_argument", message: `invalid_argument: unknown model "${body.model}"` })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ conversation: { id: convId1, metadata: { projectId: body.projectId } } })
      );
      return;
    }

    if (req.url.endsWith("/StartCascade")) {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ cascadeId: cascadeId1, workspaceUris: body.workspaceUris })
      );
      return;
    }

    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({}));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));

  const adapter = createAntigravityAdapter({
    findLsExe: () => process.execPath,
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: srv.address().port, csrfToken: "csrf-dispatch-cwd" }),
    homeDir: home,
    execAgentApi: async (_file, args) => {
      if (args[1] === "get-conversation-metadata") {
        return { stdout: JSON.stringify({ running: true }), stderr: "" };
      }
      cliCalls.push(args);
      if (args[1] === "new-conversation") {
        return { stdout: JSON.stringify({ response: { newConversation: { conversationId: cliNewConvId } } }), stderr: "" };
      }
      return { stdout: JSON.stringify({ response: { sendMessage: { recipientId: args.at(-2) } } }), stderr: "" };
    },
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: rootDir,
    getAllowedRoots: () => [rootDir],
    resolveAllowedCwd: async (candidate) => path.resolve(candidate || rootDir),
    homeDir: home,
    providers: new Map([["antigravity", adapter]]),
  });
  t.after(() => hub.close());

  // 1. project="local-mcp" + model="gemini-4-helium-high" normalizes to "gemini-helium-high" and binds projectId via CreateConversation.
  const rHelium = await hub.dispatchTask({
    engine: "antigravity",
    project: "local-mcp",
    model: "gemini-4-helium-high",
    prompt: "Check repo",
    title: "Helium Alias",
  });
  assert.equal(rHelium.transport, "agentapi_connectrpc");
  assert.equal(rHelium.task.sessionId, convId1);
  assert.equal(hub.store.getTask(rHelium.task.taskId).cwd, registeredProj);
  assert.equal(hub._sessionIndex.get(`antigravity:${convId1}`)?.cwd, registeredProj);
  const createHelium = rpcCalls.find((c) => c.url.endsWith("/CreateConversation"));
  assert.equal(createHelium?.body?.projectId, projectId);
  assert.equal(createHelium?.body?.model, "gemini-helium-high");
  assert.equal(cliCalls.length, 0);

  // 2. Unknown model rejected by CreateConversation retries without model and STILL binds projectId instead of dropping to new-conversation.
  rpcCalls.length = 0;
  cliCalls.length = 0;
  const rRetry = await hub.dispatchTask({
    engine: "antigravity",
    project: "local-mcp",
    model: "some-future-unlisted-model",
    prompt: "Retry without model",
  });
  assert.equal(rRetry.transport, "agentapi_connectrpc");
  assert.equal(rRetry.task.sessionId, convId1);
  assert.equal(hub.store.getTask(rRetry.task.taskId).cwd, registeredProj);
  const createCalls = rpcCalls.filter((c) => c.url.endsWith("/CreateConversation"));
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[0].body.model, "some-future-unlisted-model");
  assert.equal(createCalls[1].body.model, undefined);
  assert.equal(createCalls[1].body.projectId, projectId);
  assert.equal(cliCalls.length, 0);

  // 3. Unregistered worktree cwd binds workspaceUris via StartCascade with string enum requestedModel (not { model }).
  rpcCalls.length = 0;
  cliCalls.length = 0;
  const rWorktree = await hub.dispatchTask({
    engine: "antigravity",
    cwd: unregisteredWt,
    model: "gemini-4-helium-high",
    prompt: "Work inside worktree",
  });
  assert.equal(rWorktree.transport, "agentapi_connectrpc");
  assert.equal(rWorktree.task.sessionId, cascadeId1);
  assert.equal(hub.store.getTask(rWorktree.task.taskId).cwd, unregisteredWt);
  assert.equal(hub._sessionIndex.get(`antigravity:${cascadeId1}`)?.cwd, unregisteredWt);
  const wtStart = rpcCalls.find((c) => c.url.endsWith("/StartCascade"));
  assert.ok(wtStart);
  assert.deepEqual(wtStart.body.workspaceUris, [toAntigravityWorkspaceUri(unregisteredWt)]);
  assert.equal(wtStart.body.requestedModel, "MODEL_PLACEHOLDER_M556");
  const wtSend = rpcCalls.find((c) => c.url.endsWith("/SendUserCascadeMessage"));
  assert.equal(wtSend?.body?.cascadeConfig?.plannerConfig?.planModel, "MODEL_PLACEHOLDER_M556");
  assert.equal(cliCalls.length, 0);

  // 4. Explicit project/cwd NEVER silently falls back to workspace-less agentapi new-conversation when RPC fails.
  rpcCalls.length = 0;
  cliCalls.length = 0;
  forceWorkspaceRpcFailure = true;
  await assert.rejects(
    () =>
      hub.dispatchTask({
        engine: "antigravity",
        cwd: unregisteredWt,
        prompt: "Must not drop cwd",
      }),
    /failed to bind requested workspace/
  );
  assert.equal(cliCalls.some((args) => args[1] === "new-conversation"), false);

  // 5. Without project or cwd, status quo is preserved (unregistered defaultCwd stays on agentapi new-conversation).
  forceWorkspaceRpcFailure = false;
  rpcCalls.length = 0;
  cliCalls.length = 0;
  const rNoProject = await hub.dispatchTask({
    engine: "antigravity",
    prompt: "General chat without project",
  });
  assert.equal(rNoProject.transport, "agentapi");
  assert.equal(rNoProject.task.sessionId, cliNewConvId);
  assert.equal(rpcCalls.some((c) => c.url.endsWith("/StartCascade")), false);
  assert.equal(cliCalls.length, 1);
  assert.equal(cliCalls[0][1], "new-conversation");
});

test("Antigravity dispatch falls back to agy CLI when CUA has only another project window", async () => {
  const projectB = path.join(os.tmpdir(), `antigravity-project-b-${randomUUID()}`);
  const cuaCalls = [];
  const cliCalls = [];
  const adapter = createAntigravityAdapter({
    findLsExe: () => "",
    findAgyCli: () => "agy-mock",
    findActiveHub: () => null,
    env: {},
    cuaClient: {
      async callTool(name, args) {
        cuaCalls.push({ name, args });
        return { structuredContent: { windows: [{ window_id: 12, pid: 34, app_name: "Antigravity", title: "Antigravity — project-a" }] } };
      },
    },
    spawnCli: (opts) => {
      cliCalls.push(opts);
      return { pid: 34567 };
    },
    checkQuarantine: () => false,
  });

  const dispatched = await adapter.dispatch({
    prompt: "work in project B",
    cwd: projectB,
    strictProjectWindow: true,
    taskId: "antigravity-project-b",
    store: {},
  });

  assert.equal(dispatched.transport, "agy_cli");
  assert.equal(cliCalls.length, 1);
  assert.equal(cliCalls[0].cwd, projectB);
  assert.ok(cuaCalls.some((call) => call.name === "list_windows"));
});

test("Antigravity official ACP mode does not fall back to a desktop CUA window", async () => {
  let cuaCalls = 0;
  const cliCalls = [];
  const adapter = createAntigravityAdapter({
    findLsExe: () => "",
    findAgyCli: () => "agy-mock",
    findActiveHub: () => null,
    env: { LOCALMCP_AGY_OFFICIAL_ACP_ONLY: "1" },
    cuaClient: {
      async callTool() {
        cuaCalls += 1;
        return { structuredContent: { windows: [{ window_id: 12, pid: 34, app_name: "Antigravity", title: "Antigravity" }] } };
      },
    },
    spawnCli: (opts) => {
      cliCalls.push(opts);
      return { pid: 34568 };
    },
    checkQuarantine: () => false,
  });

  const dispatched = await adapter.dispatch({
    prompt: "official ACP task",
    taskId: "antigravity-official-acp",
    store: {},
  });

  assert.equal(dispatched.transport, "agy_cli");
  assert.equal(cliCalls.length, 1);
  assert.equal(cuaCalls, 0);
});
