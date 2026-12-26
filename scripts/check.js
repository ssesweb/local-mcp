import "../src/core/require-node24.js";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { verifyDesktopModuleGraph } from "./desktop-integrity.mjs";
import { validateServerManifest } from "./mcp-registry.mjs";
import { TEST_MANIFEST_REL_PATH, loadRegisteredTestFiles, readTestManifestEntries } from "./run-tests.mjs";
import { SUPPORTED_UI_LOCALES } from "../src/ui/copy.js";

const require = createRequire(import.meta.url);

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.(?:c|m)?js$/.test(file) ? [file] : [];
  });
}

const files = [...sources("bin"), ...sources("src"), ...sources("scripts"), ...sources("desktop")];
let syntaxFailed = false;
let nextSyntaxFile = 0;
async function checkSyntaxWorker() {
  while (nextSyntaxFile < files.length) {
    const file = files[nextSyntaxFile++];
    const ok = await new Promise((resolve) => {
      const child = spawn(process.execPath, ["--check", file], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let output = "";
      child.stdout.on("data", (data) => { output += data; });
      child.stderr.on("data", (data) => { output += data; });
      child.on("error", (error) => { console.error(`[syntax] ${file}: ${error.message}`); resolve(false); });
      child.on("close", (code) => {
        if (code !== 0) console.error(`[syntax] ${file}\n${output}`);
        resolve(code === 0);
      });
    });
    if (!ok) syntaxFailed = true;
  }
}
await Promise.all(Array.from({ length: Math.min(4, files.length) }, () => checkSyntaxWorker()));
if (syntaxFailed) process.exit(1);

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const testScriptText = String(pkg.scripts?.test || "");
if (testScriptText.length > 4000) {
  console.error(
    `Test Registration Gate failed: package.json scripts.test length is ${testScriptText.length} (> 4000 chars; Windows cmd.exe fails above 8,191 chars). Register test files in ${TEST_MANIFEST_REL_PATH} instead of inlining them in package.json scripts.test.`
  );
  process.exit(1);
}
let manifestInfo;
try {
  manifestInfo = readTestManifestEntries(process.cwd());
} catch (err) {
  console.error(`Test Registration Gate failed: invalid ${TEST_MANIFEST_REL_PATH}: ${err.message}`);
  process.exit(1);
}
if (manifestInfo.exists && manifestInfo.invalidEntries.length > 0) {
  console.error(
    `Test Registration Gate failed: ${TEST_MANIFEST_REL_PATH} contains invalid test entry(s):\n  - ${manifestInfo.invalidEntries.map((v) => JSON.stringify(v)).join("\n  - ")}`
  );
  process.exit(1);
}
if (manifestInfo.exists && manifestInfo.duplicates.length > 0) {
  console.error(
    `Test Registration Gate failed: duplicate test entry(s) in ${TEST_MANIFEST_REL_PATH}:\n  - ${[...new Set(manifestInfo.duplicates)].join("\n  - ")}`
  );
  process.exit(1);
}
const discoveredTestFiles = sources("scripts")
  .map((f) => f.replace(/\\/g, "/"))
  .filter((f) => /\.test\.js$/.test(f))
  .sort();
const registeredTestFiles = loadRegisteredTestFiles(process.cwd(), { pkg });
const registeredTestSet = new Set(registeredTestFiles);
const unregisteredTests = discoveredTestFiles.filter((f) => !registeredTestSet.has(f));
if (unregisteredTests.length > 0) {
  console.error(
    `Test Registration Gate failed: unregistered .test.js file(s) missing from ${TEST_MANIFEST_REL_PATH}:\n  - ${unregisteredTests.join("\n  - ")}`
  );
  process.exit(1);
}
const missingRegisteredTests = registeredTestFiles.filter((f) => !existsSync(f));
if (missingRegisteredTests.length > 0) {
  console.error(
    `Test Registration Gate failed: ${TEST_MANIFEST_REL_PATH} / package.json scripts.test references missing file(s):\n  - ${missingRegisteredTests.join("\n  - ")}`
  );
  process.exit(1);
}
const ver = String(pkg.version || "").trim();
const README_DOCS = [
  "README.md",
  "docs/README_ZH.md",
  "docs/README_ZH_HANT.md",
  "docs/README_JA.md",
  "docs/README_ES.md",
  "docs/README_KO.md",
  "docs/README_FR.md",
  "docs/README_DE.md",
  "docs/README_PT.md",
];
for (const doc of README_DOCS) {
  if (!existsSync(doc)) continue;
  const text = readFileSync(doc, "utf8");
  for (const suffix of ["win-x64.msi", "win-x64-portable.zip", "mac-arm64.dmg"]) {
    const permanent = `releases/latest/download/LocalMCP-${suffix}`;
    const versioned = `releases/download/v${ver}/LocalMCP-${ver}-${suffix}`;
    if (!text.includes(permanent) && !text.includes(versioned)) {
      console.error(`Version drift in ${doc}: missing ${permanent} (run: npm run version:sync)`);
      process.exit(1);
    }
  }
}
if (existsSync("docs/badges/version.svg")) {
  const svg = readFileSync("docs/badges/version.svg", "utf8");
  if (!svg.includes(`>v${ver}<`)) {
    console.error(`Version drift in docs/badges/version.svg: expected v${ver} (run: npm run version:sync)`);
    process.exit(1);
  }
}
if (existsSync("version.json")) {
  const vj = JSON.parse(readFileSync("version.json", "utf8"));
  if (String(vj.version || "").trim() !== ver) {
    console.error(`Version drift in version.json: expected ${ver}, got ${vj.version} (run: npm run version:sync)`);
    process.exit(1);
  }
  if (!Array.isArray(vj.notes) || vj.notes.length === 0) {
    console.error("version.json must include a non-empty notes array.");
    process.exit(1);
  }
  for (const locale of SUPPORTED_UI_LOCALES) {
    if (!Array.isArray(vj.notesI18n?.[locale]) || vj.notesI18n[locale].length === 0) {
      console.error(`version.json missing localized release notes: notesI18n.${locale}`);
      process.exit(1);
    }
  }
  for (const [dlKey, dlUrl] of Object.entries(vj.downloads || {})) {
    if (!String(dlUrl || "").includes(`/v${ver}/`)) {
      console.error(`Version drift in version.json downloads.${dlKey}: expected /v${ver}/ in ${dlUrl}`);
      process.exit(1);
    }
  }
}

if (!existsSync("server.json")) {
  console.error("Missing Official MCP Registry manifest: server.json");
  process.exit(1);
}
{
  const serverManifest = JSON.parse(readFileSync("server.json", "utf8"));
  const expectedMcpName = String(pkg.mcpName || "").trim();
  if (!expectedMcpName) {
    console.error("Missing package.json mcpName required for Official MCP Registry ownership consistency.");
    process.exit(1);
  }
  const manifestCheck = validateServerManifest(serverManifest, {
    expectedVersion: ver,
    expectedMcpName,
  });
  if (!manifestCheck.ok) {
    console.error(
      `Official MCP Registry Gate failed (server.json):\n  - ${manifestCheck.issues.join("\n  - ")}`
    );
    process.exit(1);
  }
}

const uiMdParserPath = path.join("src", "ui", "public", "markdown-parser.js");
if (!existsSync(uiMdParserPath)) {
  console.error(`Missing UI markdown parser bundle: ${uiMdParserPath} (run: npm run ui:markdown)`);
  process.exit(1);
}
const uiBotAvatarRuntimePath = path.join("src", "ui", "public", "bot-avatar-runtime.js");
if (!existsSync(uiBotAvatarRuntimePath)) {
  console.error(`Missing UI bot avatar runtime bundle: ${uiBotAvatarRuntimePath} (run: npm run ui:bot-avatar)`);
  process.exit(1);
}
const uiPreviewRoutingPath = path.join("src", "ui", "public", "preview-routing.js");
if (!existsSync(uiPreviewRoutingPath)) {
  console.error(`Missing UI preview routing module: ${uiPreviewRoutingPath}`);
  process.exit(1);
}

const rendererIndex = path.join("desktop", "renderer-dist", "index.html");
if (existsSync(rendererIndex)) {
  const assetsDir = path.join("desktop", "renderer-dist", "assets");
  const assetFiles = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
  const indexJs = assetFiles.filter((f) => /^index-[A-Za-z0-9_-]+\.js$/.test(f));
  if (indexJs.length !== 1) {
    console.error(`Stale or missing renderer bundle in desktop/renderer-dist/assets: found [${indexJs.join(", ")}] (run: npm run desktop:ui)`);
    process.exit(1);
  }
  const html = readFileSync(rendererIndex, "utf8");
  for (const m of html.matchAll(/(?:src|href)="\.\/assets\/([^"?#]+)"/g)) {
    if (!existsSync(path.join(assetsDir, m[1]))) {
      console.error(`desktop/renderer-dist/index.html references missing asset: ${m[1]}`);
      process.exit(1);
    }
  }
}

const webDistDir = path.join("src", "ui", "public-dist");
const webDistMetaPath = path.join(webDistDir, ".build-meta.json");
if (existsSync(webDistDir)) {
  if (!existsSync(webDistMetaPath)) {
    console.error(`Stale or incomplete web bundle in ${webDistDir}: missing .build-meta.json (run: npm run ui:web)`);
    process.exit(1);
  }
  const { computeUiSourceDigest } = await import("../src/ui/static-assets.js");
  const expectedWebDigest = computeUiSourceDigest({
    publicDir: path.resolve("src/ui/public"),
    uiDir: path.resolve("src/ui"),
  });
  const webDistMeta = JSON.parse(readFileSync(webDistMetaPath, "utf8"));
  if (webDistMeta?.sourceDigest !== expectedWebDigest) {
    console.error(`Stale web bundle in ${webDistDir}: sourceDigest=${webDistMeta?.sourceDigest} !== expected=${expectedWebDigest} (run: npm run ui:web)`);
    process.exit(1);
  }
  for (const rel of ["index.html", "styles.css", "theme-init.js", "app.js", "workspace-kit.js"]) {
    if (!existsSync(path.join(webDistDir, rel))) {
      console.error(`Incomplete web bundle in ${webDistDir}: missing ${rel} (run: npm run ui:web)`);
      process.exit(1);
    }
  }
}

if (process.platform === "win32") {
  for (const psFile of ["scripts/install.ps1", "scripts/cli.ps1", "scripts/windows-prelogin-service.ps1", "desktop/win-uninstall-cleanup.ps1"]) {
    if (!existsSync(psFile)) continue;
    const astRes = spawnSync(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "$t=$null;$e=$null;[System.Management.Automation.Language.Parser]::ParseFile($env:__PS_FILE,[ref]$t,[ref]$e)|Out-Null;if($e.Count -gt 0){$e|ForEach-Object{Write-Error $_.Message};exit 1}",
      ],
      { stdio: "inherit", windowsHide: true, env: { ...process.env, __PS_FILE: path.resolve(psFile) } }
    );
    if (astRes.status !== 0) process.exit(astRes.status ?? 1);
  }
}

const { buildMeshSkillFiles, buildCoreSplitSkillFiles } = await import("../src/core/mesh.js");
const { BUILTIN_SKILL_PACKS } = await import("../src/core/skill-packs.js");
const { createToolRegistry } = await import("../src/tools/registry.js");
// Check 9-locale copy/i18n coverage (SUPPORTED_UI_LOCALES imported at top)
const {
  GOVERNANCE_DOMAINS,
  collectSoftWarnings,
  ensureGitHooksConfigured,
  extractDomainDocAckToken,
  getWorkingTreeChangedFiles,
} = await import("./git-hook.mjs");

const ALLOWED_SKILL_KEYS = new Set(["name", "description", "license", "allowed-tools", "metadata"]);

function parseSimpleYamlScalar(raw) {
  const val = String(raw || "").trim();
  if (val.startsWith("\"") && val.endsWith("\"")) {
    return JSON.parse(val);
  }
  if (val.startsWith("'") && val.endsWith("'")) {
    return val.slice(1, -1).replace(/''/g, "'");
  }
  return val;
}

function assertValidSkillMd(skillName, content, label) {
  if (typeof content !== "string" || content.startsWith("\uFEFF") || /\r/.test(content)) {
    throw new Error(`${label}: SKILL.md must use UTF-8 without BOM and pure LF (\\n) line endings`);
  }
  const match = content.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) {
    throw new Error(`${label}: SKILL.md missing valid LF YAML frontmatter`);
  }
  const fm = {};
  for (const line of match[1].split("\n")) {
    if (!line.trim()) continue;
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kv) {
      throw new Error(`${label}: unsupported frontmatter line '${line}'`);
    }
    const key = kv[1];
    if (!ALLOWED_SKILL_KEYS.has(key)) {
      throw new Error(`${label}: unexpected frontmatter key '${key}'`);
    }
    fm[key] = parseSimpleYamlScalar(kv[2]);
  }
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(String(fm.name || "")) || fm.name.length > 64 || fm.name !== skillName) {
    throw new Error(`${label}: invalid SKILL.md name '${fm.name}' (expected '${skillName}')`);
  }
  const desc = String(fm.description || "").trim();
  if (!desc || desc.length > 1024 || desc.includes("<") || desc.includes(">")) {
    throw new Error(`${label}: invalid SKILL.md description (length=${desc.length})`);
  }
}

function assertValidOpenAiYaml(content, label) {
  if (typeof content !== "string" || content.startsWith("\uFEFF") || /\r/.test(content)) {
    throw new Error(`${label}: agents/openai.yaml must use UTF-8 without BOM and pure LF (\\n)`);
  }
  if (
    !content.includes("type: \"mcp\"") ||
    !content.includes("value: \"localmcp\"") ||
    !content.includes("transport: \"streamable_http\"") ||
    !/url:\s*"http:\/\/127\.0\.0\.1:\d+\/mcp"/.test(content) ||
    !content.includes("allow_implicit_invocation: true")
  ) {
    throw new Error(`${label}: agents/openai.yaml missing required MCP or policy declarations`);
  }
}

function walkSchemaArraysAndRequired(node, trail) {
  if (!node || typeof node !== "object") return;
  if (typeof node.description === "string" && node.description.slice(0, -1).includes(".")) {
    throw new Error(`${trail}: schema description must not contain internal '.' (${node.description})`);
  }
  if (node.type === "object" && node.properties && node.additionalProperties !== false) {
    throw new Error(`${trail}: object schema with properties must set additionalProperties: false`);
  }
  if (node.type === "array" && (!node.items || typeof node.items !== "object")) {
    throw new Error(`${trail}: schema node with type='array' missing 'items'`);
  }
  if (Array.isArray(node.required)) {
    const props = node.properties && typeof node.properties === "object" ? node.properties : {};
    for (const reqKey of node.required) {
      if (!(reqKey in props)) {
        throw new Error(`${trail}: required field '${reqKey}' missing from properties`);
      }
    }
  }
  if (node.properties && typeof node.properties === "object") {
    for (const [k, v] of Object.entries(node.properties)) {
      walkSchemaArraysAndRequired(v, `${trail}.properties.${k}`);
    }
  }
  if (node.items && typeof node.items === "object") {
    walkSchemaArraysAndRequired(node.items, `${trail}.items`);
  }
}

for (const locale of SUPPORTED_UI_LOCALES) {
  const fullFiles = buildMeshSkillFiles(locale, {
    skillDir: "/tmp/localmcp-mesh",
    runtimeSummary: { version: ver, localPort: 20549, platform: "win32", permissions: { ALLOW_GUI: true, ALLOW_WRITES: true, ALLOW_SHELL: true } },
  });
  assertValidSkillMd("localmcp-mesh", fullFiles["SKILL.md"], `localmcp-mesh[${locale}]`);
  assertValidOpenAiYaml(fullFiles["agents/openai.yaml"], `localmcp-mesh[${locale}]`);

  const restrictedFiles = buildMeshSkillFiles(locale, {
    skillDir: "/tmp/localmcp-mesh",
    runtimeSummary: { version: ver, localPort: 20549, platform: "linux", permissions: { ALLOW_GUI: false, ALLOW_WRITES: false, ALLOW_SHELL: false } },
  });
  assertValidSkillMd("localmcp-mesh", restrictedFiles["SKILL.md"], `localmcp-mesh[${locale},restricted]`);

  const splitFiles = buildCoreSplitSkillFiles(locale, {
    meshDir: "/tmp/localmcp-mesh",
    runtimeSummary: { version: ver, localPort: 20549, platform: "win32", permissions: { ALLOW_GUI: true, ALLOW_WRITES: true, ALLOW_SHELL: true } },
  });
  for (const [splitName, files] of Object.entries(splitFiles)) {
    assertValidSkillMd(splitName, files["SKILL.md"], `${splitName}[${locale}]`);
  }

  for (const pack of BUILTIN_SKILL_PACKS) {
    const packFiles = pack.buildFiles(locale);
    assertValidSkillMd(pack.skillName, packFiles["SKILL.md"], `${pack.skillName}[${locale}]`);
  }
}

for (const platform of ["win32", "darwin", "linux"]) {
  const registry = createToolRegistry({
    config: {
      state: {
        platform,
        permissions: {
          ALLOW_READ: true,
          ALLOW_WRITES: true,
          ALLOW_WRITE: true,
          ALLOW_SHELL: true,
          ALLOW_EXEC: true,
          ALLOW_GUI: true,
          ALLOW_SCREEN: true,
          ALLOW_SCREENSHOT: true,
          ALLOW_OPEN: true,
          ALLOW_AGENT: true,
          ALLOW_AGENTS: true,
          ALLOW_APPLESCRIPT: true,
          ALLOW_BRIDGE: true,
        },
        allowedRoots: [],
      },
    },
    agentHub: {},
    getExternalBotAdapter: async () => null,
  });
  const platformTools = registry.descriptorsFor({ kind: "secret-key" });
  const serializedPlatformTools = JSON.stringify(platformTools);
  const platformToolBytes = Buffer.byteLength(serializedPlatformTools, "utf8");
  if (platformToolBytes >= 15800) {
    throw new Error(`${platform}: descriptorsFor(secret-key) serialized size ${platformToolBytes}B exceeds 15800B gate`);
  }
  const botTools = registry.descriptorsFor({ kind: "external-bot", scopes: ["bot_inbox_claim", "bot_reply", "bot_heartbeat", "list_directory", "read_file", "search_files"] });
  for (const tool of [...platformTools, ...botTools]) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(String(tool.name || ""))) {
      throw new Error(`${platform}: invalid tool name '${tool.name}'`);
    }
    const desc = String(tool.description || "").trim();
    if (!desc || desc.length > 140 || !desc.endsWith(".") || desc.slice(0, -1).includes(".")) {
      throw new Error(`${platform}.${tool.name}: description must be <= 140 chars, end with '.', and have no internal '.' (got: ${desc})`);
    }
    const schema = tool.inputSchema;
    if (!schema || schema.type !== "object") {
      throw new Error(`${platform}.${tool.name}: inputSchema root must be type='object'`);
    }
    for (const forbidden of ["oneOf", "anyOf", "allOf", "$ref"]) {
      if (forbidden in schema) {
        throw new Error(`${platform}.${tool.name}: top-level inputSchema must not contain '${forbidden}'`);
      }
    }
    walkSchemaArraysAndRequired(schema, `${platform}.${tool.name}.inputSchema`);
  }
}

// Universal Desktop & Web UI Design System Floor: font-size >= 13px and geometric border-radius <= 3px.
{
  const appJsx = readFileSync(path.resolve("desktop/renderer-src/App.jsx"), "utf8");
  const peerModalJsx = readFileSync(path.resolve("desktop/renderer-src/PeerManagerModal.jsx"), "utf8");
  const pickerJsx = readFileSync(path.resolve("desktop/renderer-src/components/DeviceIconPicker.jsx"), "utf8");
  if (/text-\[(?:1[0-2](?:\.\d+)?|[0-9])px\]/.test(appJsx) || /text-\[(?:1[0-2](?:\.\d+)?|[0-9])px\]/.test(peerModalJsx) || /text-\[(?:1[0-2](?:\.\d+)?|[0-9])px\]/.test(pickerJsx)) {
    throw new Error("UI Floor Gate failed: found font size < 13px in desktop renderer; DESIGN.md requires >= 13px");
  }

  const webCss = readFileSync(path.resolve("src/ui/public/styles.css"), "utf8");
  const webApp = readFileSync(path.resolve("src/ui/public/app.js"), "utf8");
  const portalSrc = readFileSync(path.resolve("src/core/portal-page.js"), "utf8");
  const authSrc = readFileSync(path.resolve("src/core/auth-page.js"), "utf8");
  for (const [label, src] of [
    ["src/ui/public/styles.css", webCss],
    ["src/ui/public/app.js", webApp],
    ["src/core/portal-page.js", portalSrc],
    ["src/core/auth-page.js", authSrc],
  ]) {
    if (/font-size\s*:\s*(?:[0-9]|1[0-2])(?:\.[0-9]+)?px/i.test(src)) {
      throw new Error(`Web UI Floor Gate failed: found font-size < 13px in ${label}`);
    }
    if (label !== "src/ui/public/app.js") {
      for (const m of src.matchAll(/border-radius\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*px/gi)) {
        const rad = Number(m[1]);
        if (rad > 3 && rad !== 999 && rad !== 9999) {
          throw new Error(`Web UI Floor Gate failed: found border-radius > 3px (${m[0]}) in ${label}`);
        }
      }
    }
  }

  // React Native Mobile UI Floor Gate: fontSize >= 13 and non-circular borderRadius <= 3 (allow 999/9999).
  const walkRnFiles = (dir, exts, out = []) => {
    if (!existsSync(dir)) return out;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkRnFiles(full, exts, out);
      } else if (exts.some((ext) => ent.name.toLowerCase().endsWith(ext)) && !ent.name.endsWith(".d.ts")) {
        out.push(full);
      }
    }
    return out;
  };
  const rnTsFiles = walkRnFiles(path.resolve("mobile-rn/src"), [".ts", ".tsx"]);
  for (const full of rnTsFiles) {
    const rel = path.relative(process.cwd(), full).replace(/\\/g, "/");
    const src = readFileSync(full, "utf8");
    const badFont = src.match(/\bfontSize\s*:\s*(?:[0-9]|1[0-2])(?:\.[0-9]+)?\b/);
    if (badFont) {
      throw new Error(`RN UI Floor Gate failed: found fontSize < 13 (${badFont[0]}) in ${rel}`);
    }
    for (const m of src.matchAll(/\bborder(?:TopLeft|TopRight|BottomLeft|BottomRight|TopStart|TopEnd|BottomStart|BottomEnd)?Radius\s*:\s*([0-9]+(?:\.[0-9]+)?)\b/g)) {
      const rad = Number(m[1]);
      if (rad > 3 && rad !== 999 && rad !== 9999) {
        throw new Error(`RN UI Floor Gate failed: found borderRadius > 3 (${m[0]}) in ${rel}`);
      }
    }
  }
  const rnWsFiles = walkRnFiles(
    path.resolve("mobile-rn/android/app/src/main/assets/workspace"),
    [".css", ".html", ".js"]
  );
  for (const full of rnWsFiles) {
    const rel = path.relative(process.cwd(), full).replace(/\\/g, "/");
    const src = readFileSync(full, "utf8");
    const badCssFont = src.match(/font-size\s*:\s*(?:[0-9]|1[0-2])(?:\.[0-9]+)?px/i);
    if (badCssFont) {
      throw new Error(`RN Workspace UI Floor Gate failed: found font-size < 13px (${badCssFont[0]}) in ${rel}`);
    }
    for (const m of src.matchAll(/border-radius\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*px/gi)) {
      const rad = Number(m[1]);
      if (rad > 3 && rad !== 999 && rad !== 9999) {
        throw new Error(`RN Workspace UI Floor Gate failed: found border-radius > 3px (${m[0]}) in ${rel}`);
      }
    }
  }
}

// Release Bundle Completeness & Static Desktop Require-Graph Gate:
// 1) desktop/main.cjs must install its boot recovery guard before any local require();
// 2) every desktop/*.cjs module and its full relative dependency graph must exist and be packaged on Windows & macOS;
// 3) renderer-dist assets must match index.html.
{
  verifyDesktopModuleGraph(process.cwd(), {
    checkBootGuard: true,
    checkReleaseBuilders: true,
    checkRendererDist: true,
    throwOnError: true,
    label: "repo-root",
  });
}

// POSIX Shell Compliance & sh -n Gate for all generated macOS #!/bin/sh scripts and scripts/install.sh.
{
  const hotUpdater = require("../desktop/hot-updater.cjs");
  const shScripts = [
    { name: "buildMacSilentUpdateScript", content: hotUpdater.buildMacSilentUpdateScript(), strictSh: true },
    { name: "buildMacMoveFromDmgScript", content: hotUpdater.buildMacMoveFromDmgScript(), strictSh: true },
    { name: "buildMacAppRelaunchScript", content: hotUpdater.buildMacAppRelaunchScript(), strictSh: true },
    { name: "buildMacUninstallScript", content: hotUpdater.buildMacUninstallScript(), strictSh: true },
    { name: "scripts/install.sh", content: readFileSync(path.resolve("scripts/install.sh"), "utf8"), strictSh: false },
    { name: "scripts/cli.sh", content: readFileSync(path.resolve("scripts/cli.sh"), "utf8"), strictSh: true },
  ];

  const resolvePosixSh = () => {
    if (process.platform !== "win32") {
      return existsSync("/bin/sh") ? "/bin/sh" : "";
    }
    const candidates = ["C:\\Program Files\\Git\\bin\\sh.exe", "C:\\Program Files\\Git\\usr\\bin\\sh.exe"];
    try {
      const whereRes = spawnSync("where.exe", ["sh"], { encoding: "utf8", windowsHide: true });
      if (whereRes.status === 0 && whereRes.stdout) {
        for (const line of whereRes.stdout.split(/\r?\n/)) {
          const clean = line.trim();
          if (clean) candidates.unshift(clean);
        }
      }
    } catch {}
    return candidates.find((p) => existsSync(p)) || "";
  };

  const shBin = resolvePosixSh();
  for (const item of shScripts) {
    const src = String(item.content || "");
    if (/(?:^|[^=])(?:<\(|>\()/.test(src)) {
      throw new Error(`POSIX Gate failed: Bash process substitution (<( or >() found in ${item.name}`);
    }
    if (/(?:^|[\s;&|()])\[\[(?:\s|$)/m.test(src)) {
      throw new Error(`POSIX Gate failed: Bash conditional '[[' found in ${item.name}`);
    }
    if (item.strictSh && /(?:^|[\s;&|()])function\s+[A-Za-z_][A-Za-z0-9_]*/m.test(src)) {
      throw new Error(`POSIX Gate failed: Bash 'function' keyword found in #!/bin/sh script ${item.name}`);
    }
    if (shBin) {
      const syn = spawnSync(shBin, ["-n", "-s"], { input: src, encoding: "utf8", windowsHide: true });
      if (syn.status !== 0) {
        throw new Error(`POSIX sh -n syntax error in ${item.name}: ${syn.stderr || syn.stdout || `exit ${syn.status}`}`);
      }
    }
  }
}

// Idempotent Git hooks setup, 5-domain doc-ack marker integrity check, and non-blocking [SOFT-CHECK] notices.
{
  for (const domain of GOVERNANCE_DOMAINS) {
    const token = extractDomainDocAckToken(domain);
    if (!token) {
      throw new Error(`Governance Gate failed: missing doc-ack confirmation marker for domain ${domain.id} in ${domain.sectionLabel}`);
    }
  }
  ensureGitHooksConfigured();
  const changed = getWorkingTreeChangedFiles();
  if (changed.length > 0) {
    const soft = collectSoftWarnings({ files: changed });
    for (const msg of soft.warnings) {
      console.warn(msg);
    }
  }
}

console.log(`Syntax & version links OK: ${files.length} files (v${ver})`);
