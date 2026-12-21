import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const extensionDir = path.join(REPO_ROOT, "extension");
const manifest = JSON.parse(readFileSync(path.join(extensionDir, "manifest.json"), "utf8"));

test("web planner extension manifest stays MV3 and least-privilege", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.ok(Array.isArray(manifest.permissions));
  assert.ok(manifest.permissions.includes("storage"));
  assert.ok(!manifest.permissions.includes("tabs"));
  assert.ok(!manifest.permissions.includes("scripting"));

  const hosts = manifest.host_permissions || [];
  assert.ok(hosts.includes("https://www.google.com/search*"));
  assert.ok(hosts.includes("https://veil.goog/*"));
  assert.ok(hosts.includes("http://127.0.0.1/*"));
  assert.ok(!hosts.includes("<all_urls>"));
  assert.ok(!hosts.includes("*://*/*"));
});

test("web planner extension content scripts cover the AI Mode iframe", () => {
  const scripts = manifest.content_scripts || [];
  const aiMode = scripts.find(item => (item.matches || []).includes("https://www.google.com/search*"));
  assert.ok(aiMode);
  assert.ok((aiMode.matches || []).includes("https://veil.goog/*"));
  assert.equal(aiMode.all_frames, true);
  assert.ok(aiMode.js.some(file => file.includes("google-ai-mode")));

  const files = [
    manifest.background?.service_worker,
    manifest.action?.default_popup,
    ...aiMode.js,
  ].filter(Boolean);
  for (const rel of files) {
    assert.ok(existsSync(path.join(extensionDir, rel)), `missing extension file: ${rel}`);
  }
});

test("web planner extension skeleton has no eval and targets only the local bridge path", () => {
  const background = readFileSync(path.join(extensionDir, "src/background.js"), "utf8");
  const content = readFileSync(path.join(extensionDir, "src/content/google-ai-mode.js"), "utf8");
  const popup = readFileSync(path.join(extensionDir, "src/popup.js"), "utf8");

  for (const source of [background, content, popup]) {
    assert.doesNotMatch(source, /\beval\s*\(|\bnew\s+Function\s*\(/);
  }
  assert.match(background, /\/api\/web-planner\/ws/);
  assert.match(background, /\/api\/web-planner\/pair\/redeem/);
  assert.match(background, /web-planner:pair/);
  assert.match(background, /web-planner:state/);
  assert.match(content, /__localMcpWebPlanner/);
  assert.match(content, /getState/);
  assert.match(content, /web-planner:state/);
  assert.match(content, /port\.onMessage\.addListener/);
  assert.match(content, /web-planner:file-prompt/);
  assert.match(content, /web-planner:file-reply/);
  assert.match(background, /web-planner:file-reply/);
  assert.match(popup, /web-planner:connect/);
  assert.match(popup, /web-planner:pair/);
  assert.doesNotMatch(popup, /\/api\/web-planner\/pair\/redeem/);
});

test("web planner extension popup exposes the goal entry that starts a run", () => {
  const popupHtml = readFileSync(path.join(extensionDir, "src", "popup.html"), "utf8");
  const popupSource = readFileSync(path.join(extensionDir, "src", "popup.js"), "utf8");
  assert.match(popupHtml, /id="goal"/);
  assert.match(popupHtml, /id="start"/);
  assert.match(popupSource, /web-planner:start-run/);
  assert.match(popupSource, /runStatus/);
});

test("web planner extension popup exposes the local file bridge entry", () => {
  const popupHtml = readFileSync(path.join(extensionDir, "src", "popup.html"), "utf8");
  const popupSource = readFileSync(path.join(extensionDir, "src", "popup.js"), "utf8");
  const background = readFileSync(path.join(extensionDir, "src", "background.js"), "utf8");
  assert.match(popupHtml, /id="fileInputPath"/);
  assert.match(popupHtml, /id="fileOutputPath"/);
  assert.match(popupHtml, /id="filePrompt"/);
  assert.match(popupHtml, /id="startFile"/);
  assert.match(popupHtml, /id="fileStatus"/);
  assert.match(popupHtml, /id="retryFile"/);
  assert.match(popupHtml, /id="stopFile"/);
  assert.match(popupHtml, /id="stopAllFile"/);
  assert.match(popupSource, /web-planner:start-file-run/);
  assert.match(popupSource, /web-planner:retry-file-run/);
  assert.match(popupSource, /web-planner:stop-file-run/);
  assert.match(popupSource, /web-planner:stop-all-file-runs/);
  assert.match(popupSource, /web-planner:file-state/);
  assert.match(popupSource, /web-planner:file-run-ack/);
  assert.match(background, /web-planner:start-file-run/);
  assert.match(background, /web-planner:create-file-run/);
  assert.match(background, /web-planner:retry-file-run/);
  assert.match(background, /web-planner:stop-file-run/);
  assert.match(background, /web-planner:stop-all-file-runs/);
  assert.match(background, /\/api\/web-planner\/file-runs\/\$\{encodeURIComponent\(cleanRunId\)\}\/\$\{action\}/);
  assert.match(background, /\/api\/web-planner\/file-runs\/stop-all/);
});

test("web planner extension popup exposes the Google AI Mode MCP plug-in toggle", () => {
  const popupHtml = readFileSync(path.join(extensionDir, "src", "popup.html"), "utf8");
  const popupSource = readFileSync(path.join(extensionDir, "src", "popup.js"), "utf8");
  const background = readFileSync(path.join(extensionDir, "src", "background.js"), "utf8");
  const content = readFileSync(path.join(extensionDir, "src", "content", "google-ai-mode.js"), "utf8");

  assert.match(popupHtml, /id="mcpEnabled"/);
  assert.match(popupHtml, /id="mcpWrites"/);
  assert.match(popupHtml, /id="mcpStatus"/);
  assert.match(popupHtml, /id="mcpRefresh"/);
  assert.match(popupSource, /webPlannerMcpEnabled/);
  assert.match(popupSource, /webPlannerMcpWrites/);
  assert.match(popupSource, /web-planner:mcp-status/);

  assert.match(background, /\/api\/web-planner\/mcp\/tools/);
  assert.match(background, /\/api\/web-planner\/mcp\/call/);
  assert.match(background, /\/api\/web-planner\/mcp\/status/);
  assert.match(background, /web-planner:mcp-tools/);
  assert.match(background, /web-planner:mcp-call/);

  assert.match(content, /localmcp_call/);
  assert.match(content, /web-planner:mcp-tools/);
  assert.match(content, /web-planner:mcp-call/);
  assert.match(content, /MCP_MAX_TOOL_ROUNDS/);
  assert.match(content, /MCP_MAX_PROMPT_CHARS/);
  assert.match(content, /data-lmcp-mcp-bar/);
});
