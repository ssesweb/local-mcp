import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import { getUiCopy, UI_LOCALES } from "../../src/ui/copy.js";
import { resolveWorkspaceOrSessionMediaPath } from "../../src/ui/media-preview.js";
import { buildSessionCollaborationContext, hydrateTimelineCollabNodes, mergeCollabStepsInTurn } from "../../src/ui/collab-nodes.js";
import { createSessionController } from "../../src/ui/sessions.js";
import { parseAntigravityEntries } from "../../src/ui/sessions/antigravity.js";
import {
  classifyUserAttachmentKind,
  extractAttachmentsFromContentBlocks,
  extractAttachmentsFromTextMetadata,
  extractQuotesFromTextMetadata,
  foldTimelineItems,
  mergeNormalizedAttachments,
  normalizeUserAttachment,
  stripInjectedXml,
  stripRoomTaskEnvelope,
  summarizeTitle,
  toPreviewText,
} from "../../src/ui/sessions/io-cache.js";
import { normalizeToolStep } from "../../src/ui/tool-normalizer.js";

async function loadTurnTimelineModuleForNodeTest() {
  const mdUrl = pathToFileURL(path.resolve("src/ui/public/markdown.js")).href;
  const src = readFileSync(path.resolve("src/ui/public/turn-timeline.js"), "utf8").replace(
    '"/assets/markdown.js"',
    JSON.stringify(mdUrl)
  );
  return import(`data:text/javascript;base64,${Buffer.from(src, "utf8").toString("base64")}`);
}

test("user attachment normalization covers all file categories and Antigravity USER_INPUT media/metadata", () => {
  assert.equal(classifyUserAttachmentKind("image/png", "shot.png"), "image");
  assert.equal(classifyUserAttachmentKind("application/pdf", "spec.pdf"), "pdf");
  assert.equal(classifyUserAttachmentKind("video/mp4", "demo.mp4"), "video");
  assert.equal(classifyUserAttachmentKind("audio/mpeg", "voice.mp3"), "audio");
  assert.equal(classifyUserAttachmentKind("", "archive.tar.gz"), "archive");
  assert.equal(classifyUserAttachmentKind("", "deck.pptx"), "presentation");
  assert.equal(classifyUserAttachmentKind("", "keynote.key"), "presentation");
  assert.equal(classifyUserAttachmentKind("", "sheet.xlsx"), "spreadsheet");
  assert.equal(classifyUserAttachmentKind("", "export.csv"), "spreadsheet");
  assert.equal(classifyUserAttachmentKind("", "report.docx"), "document");
  assert.equal(classifyUserAttachmentKind("", "server.js"), "code");
  assert.equal(classifyUserAttachmentKind("application/octet-stream", "blob.bin"), "file");

  const winUri = normalizeUserAttachment({ uri: "file:///C:/Users/demo/screen%201.png", mime_type: "image/png" });
  assert.equal(winUri.kind, "image");
  assert.equal(winUri.name, "screen 1.png");
  assert.equal(winUri.path, "C:/Users/demo/screen 1.png");

  const metaTxt = [
    "<ADDITIONAL_METADATA>",
    "The user has uploaded 2 file(s):",
    "- C:/Users/demo/.gemini/antigravity/brain/11111111-1111-4111-8111-111111111111/.user_uploaded/spec.pdf",
    "- C:/Users/demo/.gemini/antigravity/brain/11111111-1111-4111-8111-111111111111/.user_uploaded/shot.jpg",
    "</ADDITIONAL_METADATA>",
    "<USER_SETTINGS_CHANGE>",
    "The user changed setting Model Selection.",
    "</USER_SETTINGS_CHANGE>",
  ].join("\n");

  const metaAtts = extractAttachmentsFromTextMetadata(metaTxt);
  assert.equal(metaAtts.length, 2);
  assert.equal(metaAtts[0].kind, "pdf");
  assert.equal(metaAtts[1].kind, "image");

  const contentBlocksAtts = extractAttachmentsFromContentBlocks([
    { type: "input_image", image_url: "file:///tmp/diagram.webp" },
    { type: "input_file", path: "/tmp/trace.log", mime_type: "text/plain", name: "trace.log" },
  ]);
  assert.equal(contentBlocksAtts.length, 2);
  assert.equal(contentBlocksAtts[0].kind, "image");
  assert.equal(contentBlocksAtts[1].kind, "code");

  const deduped = mergeNormalizedAttachments(
    [{ path: "C:/repo/shot.png", mimeType: "image/png" }],
    [{ path: "C:\\repo\\shot.png", mimeType: "image/png" }]
  );
  assert.equal(deduped.length, 1);

  const lines = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      media: [
        {
          mime_type: "image/png",
          uri: "C:/Users/demo/.gemini/antigravity/brain/11111111-1111-4111-8111-111111111111/.user_uploaded/shot.png",
        },
      ],
      content: metaTxt,
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "Checked the screenshot and PDF.",
    }),
  ];

  const parsed = parseAntigravityEntries((onLine) => lines.forEach(onLine), {
    id: "11111111-1111-4111-8111-111111111111",
    logFile: "/fake/transcript.jsonl",
    mtimeMs: Date.now() - 120_000,
    size: 1024,
    needFull: true,
  });
  assert.ok(Array.isArray(parsed.timeline));
  const userTurn = parsed.timeline.find((t) => t.kind === "user");
  assert.ok(userTurn, "attachment-only user turn must still be preserved when XML wrappers are stripped");
  assert.equal(userTurn.text, "");
  assert.equal(userTurn.attachments?.length, 3);
  assert.deepEqual(
    userTurn.attachments.map((a) => a.kind),
    ["image", "pdf", "image"]
  );

  const rawFolded = foldTimelineItems([
    {
      kind: "user",
      text: "",
      attachments: [{ kind: "video", name: "clip.mp4", path: "/repo/clip.mp4", mimeType: "video/mp4" }],
      time: "2026-12-15T10:00:00.000Z",
    },
  ]);
  assert.equal(rawFolded.length, 1);
  assert.equal(rawFolded[0].attachments?.[0]?.kind, "video");

  // LocalMCP injected [ATTACHED FILES] block must parse back into structured image attachments and strip raw boilerplate
  const injectedImageOnly = [
    "[ATTACHED FILES]",
    "Inspect or read the following attached files/images using read_file at their exact paths:",
    "- mmexport1797418889650.jpg (image/jpeg, 88.9 KB) [.local-mcp-uploads/att_9add5f2f3e4dbd91-mmexport1797418889650.jpg]",
    "  C:\\Users\\demo\\repo\\.local-mcp-uploads\\att_9add5f2f3e4dbd91-mmexport1797418889650.jpg",
    "- Screenshot_2026_1216_230418.webp (image/webp, 29.2 KB) [.local-mcp-uploads/att_804f455cb401f362-Screenshot_2026_1216_230418.webp]",
    "  C:\\Users\\demo\\repo\\.local-mcp-uploads\\att_804f455cb401f362-Screenshot_2026_1216_230418.webp",
  ].join("\n");
  const injectedWithText = `${injectedImageOnly}\n\n手机端上传显示的图也有问题。`;

  const parsedAttached = extractAttachmentsFromTextMetadata(injectedWithText);
  assert.equal(parsedAttached.length, 2);
  assert.equal(parsedAttached[0].kind, "image");
  assert.equal(parsedAttached[0].name, "mmexport1797418889650.jpg");
  assert.equal(parsedAttached[0].url, "/api/ui/attachments/file?id=att_9add5f2f3e4dbd91");
  assert.equal(parsedAttached[1].kind, "image");
  assert.equal(parsedAttached[1].url, "/api/ui/attachments/file?id=att_804f455cb401f362");

  const foldedInjected = foldTimelineItems([
    { kind: "user", text: injectedImageOnly, time: "2026-12-16T15:05:14.000Z" },
    { kind: "assistant", text: "收到图片。", time: "2026-12-16T15:05:20.000Z" },
    { kind: "user", text: injectedWithText, time: "2026-12-16T15:05:37.000Z" },
    { kind: "assistant", text: "好的。", time: "2026-12-16T15:05:40.000Z" },
    { kind: "user", text: "请顺便检查 [ATTACHED FILES] 文本说明不要被误删", time: "2026-12-16T15:06:00.000Z" },
  ]);
  const uTurns = foldedInjected.filter((x) => x.kind === "user");
  assert.equal(uTurns.length, 3);
  assert.equal(uTurns[0].text, "");
  assert.equal(uTurns[0].attachments?.length, 2);
  assert.equal(uTurns[1].text, "手机端上传显示的图也有问题。");
  assert.equal(uTurns[1].attachments?.length, 2);
  assert.equal(uTurns[2].text, "请顺便检查 [ATTACHED FILES] 文本说明不要被误删");
  assert.equal(uTurns[2].attachments, undefined);
});

test("resolveWorkspaceOrSessionMediaPath allows trusted session .user_uploaded only and blocks secrets", async (t) => {
  const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lmcp-att-sec-")));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const homeDir = path.join(tmpRoot, "home");
  const wsDir = path.join(tmpRoot, "workspace");
  const uuid = "22222222-2222-4222-8222-222222222222";
  const uploadedDir = path.join(homeDir, ".gemini", "antigravity", "brain", uuid, ".user_uploaded");
  const sysLogsDir = path.join(homeDir, ".gemini", "antigravity", "brain", uuid, ".system_generated", "logs");
  const sysLogsMediaDir = path.join(sysLogsDir, "media");
  const sshDir = path.join(homeDir, ".ssh");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(uploadedDir, { recursive: true });
  mkdirSync(sysLogsMediaDir, { recursive: true });
  mkdirSync(sshDir, { recursive: true });

  const uploadedImg = path.join(uploadedDir, "preview.png");
  const stepMediaImg = path.join(sysLogsMediaDir, "step_924_media_0.jpg");
  const secretEnv = path.join(uploadedDir, ".env");
  const transcriptFile = path.join(sysLogsDir, "transcript.jsonl");
  const sshKey = path.join(sshDir, "id_rsa");
  writeFileSync(uploadedImg, "png-bytes");
  writeFileSync(stepMediaImg, "jpg-bytes");
  writeFileSync(secretEnv, "SECRET=1");
  writeFileSync(transcriptFile, "{}");
  writeFileSync(sshKey, "PRIVATE KEY");

  const config = createRuntimeConfig({
    cwd: wsDir,
    env: { LOCAL_CONTROL_ROOTS: wsDir },
  });

  const resolved = await resolveWorkspaceOrSessionMediaPath(config, uploadedImg, { homeDir });
  assert.equal(resolved, realpathSync.native(uploadedImg));
  const resolvedStepMedia = await resolveWorkspaceOrSessionMediaPath(config, stepMediaImg, { homeDir });
  assert.equal(resolvedStepMedia, realpathSync.native(stepMediaImg));

  await assert.rejects(() => resolveWorkspaceOrSessionMediaPath(config, secretEnv, { homeDir }));
  await assert.rejects(() => resolveWorkspaceOrSessionMediaPath(config, transcriptFile, { homeDir }));
  await assert.rejects(() => resolveWorkspaceOrSessionMediaPath(config, sshKey, { homeDir }));
});

test("invoke_subagent mixed-JSON conversationId extraction, live status binding, sidebar nesting, and running-only badge", async (t) => {
  const { renderSessionCollabBadge } = await loadTurnTimelineModuleForNodeTest();
  const tmpRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "lmcp-subagent-")));
  let ctl = null;
  t.after(async () => {
    try { await ctl?.close?.(); } catch {}
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  const parentUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const childRunningUuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const childDoneUuid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const now = Date.now();

  const makeAgTranscript = (sid, entries) => {
    const dir = path.join(tmpRoot, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "transcript.jsonl");
    writeFileSync(file, entries.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    return file;
  };

  makeAgTranscript(childRunningUuid, [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T10:00:00Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Inspect live Hyprland logs\n</SYSTEM_MESSAGE>`,
      created_at: new Date(now - 5000).toISOString(),
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "RUNNING",
      content: "Checking container status...",
      tool_calls: [{ id: "tc_run", name: "run_command", args: { CommandLine: "docker ps" }, status: "RUNNING" }],
      created_at: new Date(now - 3000).toISOString(),
    },
  ]);

  const childDonePath = makeAgTranscript(childDoneUuid, [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T09:50:00Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Audit schema constraints\n</SYSTEM_MESSAGE>`,
      created_at: new Date(now - 120_000).toISOString(),
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "TASK_COMPLETE",
      status: "DONE",
      content: "Audit passed.",
      created_at: new Date(now - 100_000).toISOString(),
    },
  ]);
  const oldSec = (now - 150_000) / 1000;
  utimesSync(childDonePath, oldSec, oldSec);

  makeAgTranscript(parentUuid, [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "Main Coordinator Task",
      created_at: new Date(now - 150_000).toISOString(),
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Spawning two subagents.",
      tool_calls: [
        {
          id: "tc_sub_1",
          name: "invoke_subagent",
          args: { Role: "Hyprland Verifier", TypeName: "self", Prompt: "Inspect live Hyprland logs" },
          status: "DONE",
        },
        {
          id: "tc_sub_2",
          name: "invoke_subagent",
          args: { Role: "Schema Auditor", TypeName: "self", Prompt: "Audit schema constraints" },
          status: "DONE",
        },
      ],
      created_at: new Date(now - 6000).toISOString(),
    },
    {
      step_index: 2,
      source: "TOOL",
      type: "TOOL_RESPONSE",
      tool_call_id: "tc_sub_1",
      name: "invoke_subagent",
      content: `Created the following subagent:\n{\n  "conversationId": "${childRunningUuid}"\n}`,
      created_at: new Date(now - 5500).toISOString(),
    },
    {
      step_index: 3,
      source: "TOOL",
      type: "TOOL_RESPONSE",
      tool_call_id: "tc_sub_2",
      name: "invoke_subagent",
      content: `Created the following subagent:\n{\n  "conversationId": "${childDoneUuid}"\n}`,
      created_at: new Date(now - 115_000).toISOString(),
    },
  ]);

  const mixedStep = normalizeToolStep({
    id: "tc_sub_1",
    name: "invoke_subagent",
    arguments: { Role: "Hyprland Verifier", Prompt: "Inspect live Hyprland logs" },
    output: `Created the following subagent:\n{\n  "conversationId": "${childRunningUuid}"\n}`,
    status: "ok",
  });
  assert.equal(mixedStep.collab?.sessionId, childRunningUuid);

  const ctxDirect = buildSessionCollaborationContext({
    sessions: [
      { id: `antigravity:${parentUuid}`, sessionId: parentUuid, engine: "antigravity", title: "Main Coordinator Task", status: "ready" },
      { id: `antigravity:${childRunningUuid}`, sessionId: childRunningUuid, engine: "antigravity", title: "Inspect live Hyprland logs", status: "running" },
      { id: `antigravity:${childDoneUuid}`, sessionId: childDoneUuid, engine: "antigravity", title: "Audit schema constraints", status: "ready" },
    ],
  });
  const mergedSteps = mergeCollabStepsInTurn([{ kind: "tool", ...mixedStep }], ctxDirect, {
    currentSessionId: `antigravity:${parentUuid}`,
  });
  assert.equal(mergedSteps[0].collab.peerId, `antigravity:${childRunningUuid}`);
  assert.equal(mergedSteps[0].collab.canNavigate, true);
  assert.equal(mergedSteps[0].collab.status, "running");

  const config = createRuntimeConfig({ cwd: tmpRoot, env: { ALLOW_AGENTS: "1", LOCAL_CONTROL_ROOTS: tmpRoot } });
  const fakeHub = {
    events: { on() {}, off() {} },
    probeEngines: () => [{ engine: "antigravity", installed: true, available: true }],
    store: { baseDir: path.join(tmpRoot, "hub"), listTasks: () => [], listRegistered: () => [], getTask: () => null },
  };
  ctl = createSessionController({
    config,
    agentHub: fakeHub,
    homeDir: tmpRoot,
    dbPath: path.join(tmpRoot, ".local-mcp", "ui-cache.sqlite"),
  });

  const defaultListing = ctl.listSessions({ force: true });
  const visibleIds = defaultListing.sessions.map((s) => s.id);
  assert.ok(visibleIds.includes(`antigravity:${parentUuid}`), "parent must appear in default sidebar");
  assert.ok(!visibleIds.includes(`antigravity:${childRunningUuid}`), "running child subagent must be nested, not top-level");
  assert.ok(!visibleIds.includes(`antigravity:${childDoneUuid}`), "completed child subagent must be nested, not top-level");

  const searchByIdListing = ctl.listSessions({ q: childDoneUuid.slice(0, 8) });
  assert.ok(
    searchByIdListing.sessions.some((s) => s.id === `antigravity:${childDoneUuid}`),
    "searching by short UUID must still locate child subagent"
  );
  const searchByKeywordListing = ctl.listSessions({ q: "Audit schema" });
  assert.ok(
    searchByKeywordListing.sessions.some((s) => s.id === `antigravity:${childDoneUuid}`),
    "searching by keyword must still locate child subagent"
  );

  const parentSummary = defaultListing.sessions.find((s) => s.id === `antigravity:${parentUuid}`);
  assert.equal(parentSummary.collabSummary?.subagentCount, 2);
  assert.equal(parentSummary.collabSummary?.runningSubagentCount, 1);

  const uiCopyEn = getUiCopy("en");
  const runningBadge = renderSessionCollabBadge(parentSummary, { UI_COPY: uiCopyEn });
  assert.ok(runningBadge.includes("is-running") && runningBadge.includes("1 running"));

  const settledBadge = renderSessionCollabBadge(
    {
      ...parentSummary,
      collabSummary: { ...parentSummary.collabSummary, runningSubagentCount: 0, runningCount: 0 },
    },
    { UI_COPY: uiCopyEn }
  );
  assert.equal(settledBadge, "", "completed subagents must not show any sidebar collab badge");

  const childDetail = ctl.getSessionDetail(`antigravity:${childRunningUuid}`, { limit: 15 });
  assert.equal(childDetail.session?.isSubagent, true);
  assert.equal(childDetail.session?.parentSessionId, `antigravity:${parentUuid}`);
  assert.equal(childDetail.session?.parentTitle, "Main Coordinator Task");
  assert.ok(
    childDetail.session?.timeline?.some((t) => t.kind === "user" && t.text.includes("Inspect live Hyprland logs")),
    "child subagent initial [Message] prompt must appear in timeline"
  );
});

test("trilingual copy and frontend attachment + subagent drawer UI contracts hold", () => {
  for (const lang of ["zh", "en", "ja"]) {
    const wb = getUiCopy(lang).workbench;
    assert.ok(wb.tabSubagents);
    assert.ok(wb.subagentsBtn);
    assert.ok(wb.subagentOpenMain);
    assert.ok(wb.subagentBackParent);
    assert.ok(wb.attachmentKindPdf);
    assert.ok(wb.attachmentKindVideo);
  }
  const appJs = readFileSync(path.resolve("src/ui/public/app.js"), "utf8");
  assert.ok(appJs.includes("renderUserTurnAttachmentsMarkup"));
  assert.ok(appJs.includes("formatTruncatedAttachmentName"));
  assert.ok(appJs.includes("renderUserTurnQuotesMarkup"));
  assert.ok(appJs.includes("openSubagentInDrawer"));
  assert.ok(appJs.includes("detail-hierarchy-bar"));
  assert.ok(appJs.includes("promote-subagent-main"));
  assert.ok(appJs.includes("subagentAbort"));

  assert.ok(appJs.includes('data-action="preview-user-image" data-path="${esc(img.path || "")}"'));
  assert.match(appJs, /if \(!isDrawerRightViewport\(\)(?:\s*&&\s*!state\.activeRoomId)?\s*&&\s*imgPath\)/);

  const css = readFileSync(path.resolve("src/ui/public/styles.css"), "utf8");
  assert.ok(css.includes(".turn-user-att-gallery"));
  assert.ok(css.includes(".turn-user-att-chip"));
  assert.ok(css.includes("object-fit: contain;"));
  assert.ok(css.includes("aspect-ratio: 1 / 1;"));
  assert.ok(css.includes(".turn-user-quote-card"));
  assert.ok(css.includes(".subagent-drawer-wrap"));
  assert.ok(css.includes(".detail-header:has(.detail-hierarchy-bar)"));
  assert.match(css, /\.detail-header:has\(\.detail-hierarchy-bar\)\s*\{[^}]*height:\s*auto;/s);
  assert.ok(css.includes(".modal-card.lightbox-modal-card"));
  assert.ok(css.includes("width: fit-content;"));
});

test("resolveAttachmentUrls extracts valid string URLs from buildMarkdownLocalImageUrl and never produces [object Object]", () => {
  const appJs = readFileSync(path.resolve("src/ui/public/app.js"), "utf8");
  const absMatch = appJs.match(/function isAbsoluteFsPath\(filePath\) \{[\s\S]*?\n\}/);
  const buildMatch = appJs.match(/function buildMarkdownLocalImageUrl\(filePath, baseDir = ""\) \{[\s\S]*?\n\}/);
  const resolveMatch = appJs.match(/function resolveAttachmentUrls\(att, cwd = ""\) \{[\s\S]*?\n\}/);
  assert.ok(absMatch && buildMatch && resolveMatch, "attachment URL helpers must exist in app.js");

  for (const deferMode of [false, true]) {
    const resolveFn = new Function(
      "isMobileContainerEnv",
      "liveP2p",
      "resolveApiUrl",
      `${absMatch[0]}\n${buildMatch[0]}\n${resolveMatch[0]}\nreturn resolveAttachmentUrls;`
    )(
      () => deferMode,
      { isActive: () => deferMode },
      (p) => (p.startsWith("/") ? `https://demo.example${p}` : p)
    );

    const relRes = resolveFn({ path: "shots/demo.png", kind: "image" }, "C:/repo");
    assert.equal(typeof relRes.thumbSrc, "string");
    assert.equal(typeof relRes.rawSrc, "string");
    assert.ok(relRes.thumbSrc.includes("/api/ui/workspace/file-raw?"));
    assert.ok(relRes.thumbSrc.includes("mode=preview"));
    assert.ok(relRes.rawSrc.includes("/api/ui/workspace/file-raw?"));
    assert.ok(relRes.rawSrc.includes("mode=raw"));
    assert.ok(!relRes.thumbSrc.includes("[object Object]"));
    assert.ok(!relRes.rawSrc.includes("[object Object]"));

    const absRes = resolveFn({ path: "C:/Users/demo/.user_uploaded/shot.png", kind: "image" }, "C:/repo");
    assert.equal(typeof absRes.thumbSrc, "string");
    assert.ok(absRes.thumbSrc.includes("/api/ui/workspace/file-raw?"));
    assert.ok(!absRes.thumbSrc.includes("[object Object]"));
  }
});

test("Antigravity @[Quote] in ADDITIONAL_METADATA is extracted cleanly without leaking bare @[Quote]", () => {
  const rawContent = [
    "<USER_REQUEST>",
    "@[Quote] 输入太长时候 自动展开",
    "</USER_REQUEST>",
    "<ADDITIONAL_METADATA>",
    "@[Quote] is a [Text Block]:",
    "输入框当前只有 3 行高度，",
    "粘贴长提示词时看不到完整内容。",
    "</ADDITIONAL_METADATA>",
  ].join("\n");

  const extracted = extractQuotesFromTextMetadata(rawContent);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].token, "@[Quote]");
  assert.equal(extracted[0].text, "输入框当前只有 3 行高度，\n粘贴长提示词时看不到完整内容。");

  const lines = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: rawContent,
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "收到，已优化自动展开高度。",
    }),
  ];

  const parsed = parseAntigravityEntries((onLine) => lines.forEach(onLine), {
    id: "33333333-3333-4333-8333-333333333333",
    logFile: "/fake/quote-transcript.jsonl",
    mtimeMs: Date.now() - 120_000,
    size: 512,
    needFull: true,
  });

  const userTurn = parsed.timeline.find((t) => t.kind === "user");
  assert.ok(userTurn);
  assert.equal(userTurn.text, "输入太长时候 自动展开");
  assert.ok(!userTurn.text.includes("@[Quote]"), "bare @[Quote] must not leak into user bubble text");
  assert.equal(userTurn.quotes?.length, 1);
  assert.equal(userTurn.quotes[0].text, "输入框当前只有 3 行高度，\n粘贴长提示词时看不到完整内容。");
  assert.ok(!String(parsed.title || "").includes("@[Quote]"), "bare @[Quote] must not leak into session title");
});

test("stripRoomTaskEnvelope and stripInjectedXml hide raw room protocol envelopes while preserving attachments and ordinary messages", () => {
  const productionEnvelope = [
    "[Room room_15c9457c6ce7 (测试1) | Anchor room://room_15c9457c6ce7/msg/1 | Master @antigravity | From @User | You @antigravity]",
    "[ROOM ANNOUNCEMENT]",
    "群公告第一行",
    "",
    "群公告第二段（含空行）",
    "[ORCHESTRATOR_ONLY=true] Act strictly as room orchestrator: decompose tasks.",
    "[POLICY.md]",
    "# 安全规范",
    "",
    "- 禁止泄露密钥",
    "[POLICY_ACKED // FULL CAPABILITY] Policy verified; full enabled local capabilities are unlocked unless restrictedSandbox is enabled.",
    "[Room Reply & Tools] Keep room replies concise and human-readable. Your final response is automatically posted to this room; reply directly without calling room_post. Only call agent_notify(action=\"room_post\", room_id=\"room_15c9457c6ce7\", message=\"...\") when needed. Call ask_user asynchronously.",
    "",
    "[ATTACHED FILES]",
    "Inspect or read the following attached files/images using read_file at their exact paths:",
    "- Screenshot_20261217_232921.webp (image/webp, 89.1 KB) [.local-mcp-uploads/att_1e8255e43ae0e6f3-Screenshot_20261217_232921.webp]",
    "  C:\\Users\\quietphoenix\\Documents\\GitHub\\local-mcp\\.local-mcp-uploads\\att_1e8255e43ae0e6f3-Screenshot_20261217_232921.webp",
    "",
    "请帮我排查这几张手机端截图里的布局问题",
  ].join("\n");

  const extracted = extractAttachmentsFromTextMetadata(productionEnvelope);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].kind, "image");
  assert.equal(extracted[0].name, "Screenshot_20261217_232921.webp");
  assert.equal(extracted[0].mimeType, "image/webp");
  assert.equal(
    extracted[0].path,
    "C:\\Users\\quietphoenix\\Documents\\GitHub\\local-mcp\\.local-mcp-uploads\\att_1e8255e43ae0e6f3-Screenshot_20261217_232921.webp"
  );
  assert.equal(extracted[0].url, "/api/ui/attachments/file?id=att_1e8255e43ae0e6f3");

  assert.equal(stripInjectedXml(productionEnvelope), "请帮我排查这几张手机端截图里的布局问题");
  assert.equal(summarizeTitle(productionEnvelope), "请帮我排查这几张手机端截图里的布局问题");
  assert.equal(toPreviewText(productionEnvelope), "请帮我排查这几张手机端截图里的布局问题");

  // Task-wrapped room envelope with attachment-only body must not leak [Task ...] or [Room ...]
  const taskWrappedImageOnly = [
    "[Task tsk_abc123 | from: room:room_15c9457c6ce7:User]",
    "[Room room_15c9457c6ce7 (测试1) | Anchor room://room_15c9457c6ce7/msg/2 | Master @antigravity | From @User | You @antigravity]",
    "[POLICY_ACKED // FULL CAPABILITY] Policy verified.",
    "[Room Reply & Tools] Your final response is automatically posted to this room.",
    "",
    "[ATTACHED FILES]",
    "Inspect or read the following attached files/images using read_file at their exact paths:",
    "- Screenshot_20261217_232921.webp (image/webp, 89.1 KB) [.local-mcp-uploads/att_1e8255e43ae0e6f3-Screenshot_20261217_232921.webp]",
    "  C:\\Users\\quietphoenix\\Documents\\GitHub\\local-mcp\\.local-mcp-uploads\\att_1e8255e43ae0e6f3-Screenshot_20261217_232921.webp",
  ].join("\n");

  assert.equal(extractAttachmentsFromTextMetadata(taskWrappedImageOnly).length, 1);
  assert.equal(stripInjectedXml(taskWrappedImageOnly), "");

  // Folded Antigravity transcript with task-wrapped room envelope shows clean human text + attachment
  const taskWrappedWithText = `${taskWrappedImageOnly}\n\n看下顶部导航`;
  const agLines = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: taskWrappedWithText,
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "已检查导航栏。",
    }),
  ];
  const agParsed = parseAntigravityEntries((onLine) => agLines.forEach(onLine), {
    id: "44444444-4444-4444-8444-444444444444",
    logFile: "/fake/room-member-transcript.jsonl",
    mtimeMs: Date.now() - 120_000,
    size: 512,
    needFull: true,
  });
  const agUserTurn = agParsed.timeline.find((x) => x.kind === "user");
  assert.ok(agUserTurn);
  assert.equal(agUserTurn.text, "看下顶部导航");
  assert.equal(agUserTurn.attachments?.length, 1);
  assert.equal(agUserTurn.attachments[0].url, "/api/ui/attachments/file?id=att_1e8255e43ae0e6f3");
  assert.equal(agParsed.title, "看下顶部导航");

  // Ordinary messages mentioning [Room ...] must remain completely untouched
  const ordinary1 = "[Room 101] Meeting starts at 3pm";
  const ordinary2 = "请解释为什么日志里出现 [Room room_15c9457c6ce7 (测试1) | Anchor room://room_15c9457c6ce7/msg/1]";
  assert.equal(stripRoomTaskEnvelope(ordinary1), ordinary1);
  assert.equal(stripInjectedXml(ordinary1), ordinary1);
  assert.equal(stripRoomTaskEnvelope(ordinary2), ordinary2);
  assert.equal(stripInjectedXml(ordinary2), ordinary2);
});

test("send_message(Recipient=<uuid>) produces navigable subagent card with inferred engine and inherited Role/session title", () => {
  const parentUuid = "367f52dd-28fe-4d2b-b1e4-02ed45f4fdf3";
  const childUuid = "5e0a57c4-7e93-42e3-baf8-3dd34f5fdb65";
  const parentId = `antigravity:${parentUuid}`;
  const childId = `antigravity:${childUuid}`;

  // 1. Standalone send_message with collabCtx=null (background indexer / newly spawned subagent)
  const sendStep = normalizeToolStep(
    {
      id: "tc_send_1",
      name: "send_message",
      arguments: {
        Recipient: childUuid,
        Message: "请一并修复子代理协作卡片跳转问题",
      },
      time: "2026-12-17T15:54:12Z",
    },
    ""
  );
  assert.equal(sendStep.collab?.sessionId, childUuid);
  const mergedWithoutCtx = mergeCollabStepsInTurn([sendStep], null, { currentSessionId: parentId });
  assert.equal(mergedWithoutCtx.length, 1);
  assert.equal(mergedWithoutCtx[0].stepKind, "collab");
  assert.equal(mergedWithoutCtx[0].collab.canNavigate, true);
  assert.equal(mergedWithoutCtx[0].collab.peerId, childId);
  assert.equal(mergedWithoutCtx[0].collab.peerEngine, "antigravity");
  assert.equal(mergedWithoutCtx[0].collab.peerSessionId, childUuid);
  assert.notEqual(mergedWithoutCtx[0].collab.peerTitle, "agent");
  assert.equal(mergedWithoutCtx[0].collab.peerTitle, `antigravity:${childUuid.slice(0, 8)}`);

  // 2. Full Antigravity parent transcript: Turn 1 invoke_subagent(Role) + Turn 2 send_message(Recipient=uuid)
  const parentLines = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: "分配前端任务",
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "正在派发前端子代理。",
      tool_calls: [
        {
          id: "tc_spawn_fe",
          name: "invoke_subagent",
          args: { TypeName: "self", Role: "Frontend UX Engineer", Prompt: "Fix mobile layout" },
          status: "DONE",
        },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      type: "TOOL_RESPONSE",
      source: "TOOL",
      tool_call_id: "tc_spawn_fe",
      name: "invoke_subagent",
      content: JSON.stringify({ conversationId: childUuid, status: "running" }),
    }),
    JSON.stringify({
      step_index: 3,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: "补充一个协作卡片 bug",
    }),
    JSON.stringify({
      step_index: 4,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "已补充通知前端子代理。",
      tool_calls: [
        {
          id: "tc_send_fe",
          name: "send_message",
          args: { Recipient: childUuid, Message: "补充修复详情页" },
          status: "DONE",
        },
      ],
    }),
  ];

  // Parse WITHOUT collabCtx (simulates background turn-indexer-worker)
  const parsedParent = parseAntigravityEntries((onLine) => parentLines.forEach(onLine), {
    id: parentUuid,
    logFile: "/fake/parent-transcript.jsonl",
    mtimeMs: Date.now() - 5000,
    size: 1024,
    needFull: true,
  });
  const hintEntry = parsedParent.outboundCollabHints?.find((h) => h.targetRef === childId);
  assert.ok(hintEntry, "outboundCollabHints must record spawned subagent");
  assert.equal(hintEntry.title, "Frontend UX Engineer");

  // Re-hydrate cached timeline when child session is NOT yet in sessions list (inherits Role from Turn 1 / hintTitleByRef)
  const ctxHintOnly = buildSessionCollaborationContext({
    sessions: [parsedParent],
    tasks: [],
    registered: [],
  });
  const hydratedFromRole = hydrateTimelineCollabNodes(parsedParent.timeline, ctxHintOnly, {
    currentSessionId: parentId,
  });
  const groupsFromRole = hydratedFromRole.filter((x) => x.kind === "process_group");
  assert.equal(groupsFromRole.length, 2);
  const sendCollabFromRole = groupsFromRole[1].steps.find((s) => s.stepKind === "collab");
  assert.ok(sendCollabFromRole);
  assert.equal(sendCollabFromRole.collab.canNavigate, true);
  assert.equal(sendCollabFromRole.collab.peerId, childId);
  assert.equal(sendCollabFromRole.collab.peerTitle, "Frontend UX Engineer");

  // Re-hydrate when live subagent session IS indexed in collabCtx (uses live subagent title)
  const ctxWithChild = buildSessionCollaborationContext({
    sessions: [
      parsedParent,
      {
        id: childId,
        sessionId: childUuid,
        engine: "antigravity",
        title: "移动端群聊与布局重构",
        status: "running",
        isSubagent: true,
        parentSessionId: parentId,
      },
    ],
    tasks: [],
    registered: [],
  });
  const hydratedWithChild = hydrateTimelineCollabNodes(parsedParent.timeline, ctxWithChild, {
    currentSessionId: parentId,
  });
  const sendCollabLive = hydratedWithChild.filter((x) => x.kind === "process_group")[1].steps.find((s) => s.stepKind === "collab");
  assert.equal(sendCollabLive.collab.canNavigate, true);
  assert.equal(sendCollabLive.collab.peerId, childId);
  assert.equal(sendCollabLive.collab.peerTitle, "移动端群聊与布局重构");
});

function resolveSubagentPlaywrightPython() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs = bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
    const probe = spawnSync(bin, probeArgs, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) {
      return bin;
    }
  }
  return "";
}

function runPythonCheck(bin, args, timeoutMs = 90000) {
  return new Promise((resolve) => {
    const finalArgs = bin === "py" ? ["-3", ...args] : args;
    const child = spawn(bin, finalArgs, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill(); } catch {}
    }, timeoutMs);
    child.stdout?.on("data", (d) => out.push(d));
    child.stderr?.on("data", (d) => err.push(d));
    child.once("error", (e) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout: "", stderr: String(e?.message || e) });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        status: killed ? 124 : Number(code ?? 1),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

test("subagents right panel contract enforces vertical list drill-down and 9-locale back copy", () => {
  const appSrc = readFileSync(path.resolve("src/ui/public/app.js"), "utf8");
  const cssSrc = readFileSync(path.resolve("src/ui/public/styles.css"), "utf8");

  assert.equal(appSrc.includes("subagent-switcher-list"), false, "horizontal subagent pill switcher must be removed");
  assert.equal(cssSrc.includes(".subagent-switcher-list"), false, "horizontal subagent pill CSS must be removed");
  assert.match(appSrc, /class="subagent-list-view"/);
  assert.match(appSrc, /data-action="back-subagent-list"/);
  assert.match(appSrc, /data-action="promote-subagent-main"/);
  assert.match(cssSrc, /\.subagent-list-view\s*\{/);
  assert.match(cssSrc, /\.subagent-list-row\s*\{/);

  for (const [locale, data] of Object.entries(UI_LOCALES)) {
    const label = data?.workbench?.subagentBackList;
    assert.equal(typeof label, "string", `missing workbench.subagentBackList for locale ${locale}`);
    assert.ok(label.trim().length > 0, `empty workbench.subagentBackList for locale ${locale}`);
  }
});

test("subagents drawer opens as vertical list without auto-loading, drills into side chat, and opens as main session", async (t) => {
  const pyBin = resolveSubagentPlaywrightPython();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python Playwright not available in this environment");
    return;
  }

  const tmpRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "lmcp-subagent-e2e-")));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });

  const parentUuid = "11111111-1111-4111-8111-111111111111";
  const runningChildUuid = "22222222-2222-4222-8222-222222222222";
  const doneChildUuid = "33333333-3333-4333-8333-333333333333";
  const now = Date.now();

  const makeAgTranscript = (sid, entries, ageMs = 0) => {
    const dir = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "transcript.jsonl");
    writeFileSync(file, entries.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    if (ageMs > 0) {
      const ts = (now - ageMs) / 1000;
      utimesSync(file, ts, ts);
    }
    return file;
  };

  makeAgTranscript(
    doneChildUuid,
    [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T09:50:00Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Audit schema constraints\n</SYSTEM_MESSAGE>`,
        created_at: new Date(now - 120_000).toISOString(),
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Schema audit passed cleanly.",
        created_at: new Date(now - 100_000).toISOString(),
      },
    ],
    100_000
  );

  makeAgTranscript(runningChildUuid, [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T10:00:00Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Verify live worker\n</SYSTEM_MESSAGE>`,
      created_at: new Date(now - 5000).toISOString(),
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "RUNNING",
      content: "Checking live worker progress now.",
      tool_calls: [{ id: "tc_live_1", name: "run_command", args: { CommandLine: "echo ok" }, status: "RUNNING" }],
      created_at: new Date(now - 2000).toISOString(),
    },
  ]);

  makeAgTranscript(parentUuid, [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "Parent Coordinator Session",
      created_at: new Date(now - 150_000).toISOString(),
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Spawned two subagents to verify everything.",
      tool_calls: [
        {
          id: "tc_spawn_done",
          name: "invoke_subagent",
          args: { Role: "Schema Auditor", TypeName: "self", Prompt: "Audit schema constraints" },
          status: "DONE",
        },
        {
          id: "tc_spawn_live",
          name: "invoke_subagent",
          args: { Role: "Live Verifier", TypeName: "self", Prompt: "Verify live worker" },
          status: "DONE",
        },
      ],
      created_at: new Date(now - 140_000).toISOString(),
    },
    {
      step_index: 2,
      source: "TOOL",
      type: "TOOL_RESPONSE",
      tool_call_id: "tc_spawn_done",
      name: "invoke_subagent",
      content: JSON.stringify({ conversationId: doneChildUuid }),
      created_at: new Date(now - 135_000).toISOString(),
    },
    {
      step_index: 3,
      source: "TOOL",
      type: "TOOL_RESPONSE",
      tool_call_id: "tc_spawn_live",
      name: "invoke_subagent",
      content: JSON.stringify({ conversationId: runningChildUuid }),
      created_at: new Date(now - 130_000).toISOString(),
    },
  ]);

  const secret = "subagent-e2e-secret-2026";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "SubagentE2EHost",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }),
        },
      ],
    ]),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const detailRequests = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/api/ui/sessions" && u.searchParams.has("detail")) {
      detailRequests.push(u.searchParams.get("detail") || "");
    }
    void router.handle(req, res, u);
  });
  srv.on("upgrade", (req, socket, head) => {
    router.handleUpgrade(req, socket, head);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const parentUrl = `${origin}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/${parentUuid}`;
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];
  assert.ok(cookiePair.includes("="));

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin, parent_url, cookie_pair, done_id, live_id = sys.argv[1:6]
ck_name, ck_val = cookie_pair.split("=", 1)

with sync_playwright() as p:
    browser = None
    for ch in ("msedge", "chrome", None):
        try:
            browser = p.chromium.launch(channel=ch, headless=True) if ch else p.chromium.launch(headless=True)
            break
        except Exception:
            continue
    if browser is None:
        print("NO_BROWSER")
        sys.exit(0)

    for label, vp, expect_overlay_close in [
        ("desktop", {"width": 1440, "height": 900}, False),
        ("tablet", {"width": 768, "height": 1024}, True),
        ("phone", {"width": 375, "height": 812}, True),
    ]:
        ctx = browser.new_context(viewport=vp, locale="zh-CN")
        ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin}])
        page = ctx.new_page()
        sub_fetches = []
        page.on("request", lambda req: sub_fetches.append(req.url) if "/api/ui/sessions?detail=" in req.url and (done_id in req.url or live_id in req.url) else None)
        page.goto(parent_url, wait_until="domcontentloaded", timeout=30000)
        page.wait_for_selector('[data-action="open-subagents-drawer"]', timeout=15000)

        # 1. Open subagents panel -> vertical list ONLY, zero auto-loading
        page.click('[data-action="open-subagents-drawer"]')
        page.wait_for_selector('.subagent-list-view .subagent-list-row', timeout=10000)
        page.wait_for_timeout(250)
        assert page.locator('.subagent-switcher-list').count() == 0, f"{label}: horizontal switcher must not exist"
        assert page.locator('.subagent-drawer-feed').count() == 0, f"{label}: must not auto-open chat feed on list entry"
        assert len(sub_fetches) == 0, f"{label}: opening list must not auto-fetch subagent detail, got {sub_fetches}"
        rows = page.locator('.subagent-list-row')
        assert rows.count() == 2, f"{label}: expected 2 subagent rows, got {rows.count()}"
        first_row_text = rows.nth(0).inner_text()
        assert "Verify live worker" in first_row_text, f"{label}: running subagent should sort first, got {first_row_text!r}"
        second_row_text = rows.nth(1).inner_text()
        assert "Audit schema constraints" in second_row_text, f"{label}: done subagent should appear second, got {second_row_text!r}"

        # Check zero horizontal overflow in list view
        ov_list = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
        assert ov_list <= 1, f"{label}: list view horizontal overflow {ov_list}px"

        # 2. Click done subagent row -> drills into side chat
        page.locator(f'.subagent-list-row-main[data-session-id="antigravity:{done_id}"]').click()
        page.wait_for_selector('.subagent-drawer-feed', timeout=10000)
        page.wait_for_function("() => (document.querySelector('.subagent-drawer-feed')?.innerText || '').includes('Schema audit passed cleanly.')", timeout=10000)
        assert page.locator('.subagent-drawer-back').count() == 1, f"{label}: back button missing in side chat"
        ov_chat = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
        assert ov_chat <= 1, f"{label}: side chat horizontal overflow {ov_chat}px"

        # 3. Click back button -> returns to vertical list
        page.click('.subagent-drawer-back')
        page.wait_for_selector('.subagent-list-view', timeout=10000)
        assert page.locator('.subagent-drawer-feed').count() == 0, f"{label}: back should leave side chat"

        # 4. Promote directly from vertical list row -> opens as main session + breadcrumb back to parent
        page.locator(f'.subagent-list-open-main[data-session-id="antigravity:{done_id}"]').click()
        page.wait_for_function("() => (document.querySelector('#timeline-region')?.innerText || '').includes('Schema audit passed cleanly.')", timeout=10000)
        page.wait_for_selector('.detail-parent-link', timeout=10000)
        if expect_overlay_close:
            right_open = page.evaluate("() => document.querySelector('.app-shell')?.classList.contains('is-right-open') || false")
            assert not right_open, f"{label}: overlay right drawer must auto-close after promoting to main"

        # 5. Click breadcrumb -> returns to parent session
        page.click('.detail-parent-link')
        page.wait_for_function("() => (document.querySelector('#timeline-region')?.innerText || '').includes('Parent Coordinator Session')", timeout=10000)

        # 6. Drill into live subagent side chat and promote from header button
        page.click('[data-action="open-subagents-drawer"]')
        page.wait_for_selector('.subagent-list-view', timeout=10000)
        page.locator(f'.subagent-list-row-main[data-session-id="antigravity:{live_id}"]').click()
        page.wait_for_function("() => (document.querySelector('.subagent-drawer-feed')?.innerText || '').includes('Checking live worker progress now.')", timeout=10000)
        page.locator('.subagent-drawer-meta [data-action="promote-subagent-main"]').click()
        page.wait_for_function("() => (document.querySelector('#timeline-region')?.innerText || '').includes('Checking live worker progress now.')", timeout=10000)
        page.wait_for_selector('.detail-parent-link', timeout=10000)
        ctx.close()
    browser.close()
print("ALL_SUBAGENT_E2E_OK")
`;

  const pyFile = path.join(tmpRoot, "verify_subagents.py");
  writeFileSync(pyFile, pyScript, "utf8");
  const runRes = await runPythonCheck(pyBin, [pyFile, origin, parentUrl, cookiePair, doneChildUuid, runningChildUuid], 90000);
  if (runRes.stdout.includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "Chromium/Edge browser unavailable for Playwright");
    return;
  }
  assert.equal(
    runRes.status,
    0,
    `Subagents Playwright E2E failed (code=${runRes.status}):\nSTDOUT:\n${runRes.stdout}\nSTDERR:\n${runRes.stderr}`
  );
  assert.match(runRes.stdout, /ALL_SUBAGENT_E2E_OK/);
});

test("Antigravity GENERIC MODEL invoke_subagent response without tool_call_id resolves navigable card and strips double-encoded quotes", async () => {
  const parentUuid = "11111111-2222-3333-4444-555555555555";
  const childUuid = "a4eb0f76-8cf2-4aba-b830-22389a751b79";
  const secondChildUuid = "aae3f127-80c7-4776-9749-a41010d1a393";
  const parentLines = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: "开两个子代理",
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "已发起两个子代理。",
      tool_calls: [
        {
          name: "invoke_subagent",
          args: {
            Model: "\"inherit\"",
            TypeName: "\"self\"",
            Role: "\"Test Suite Speedup Optimizer\"",
            Prompt: "\"任务目标：加速测试套件\n<truncated 1568 bytes>",
          },
        },
        {
          name: "invoke_subagent",
          args: {
            Model: "\"inherit\"",
            TypeName: "\"self\"",
            Role: "\"Background Tasks Live UI\"",
            Prompt: "\"优化后台任务 UI\"",
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      type: "GENERIC",
      source: "MODEL",
      status: "DONE",
      content: `Created At: 2026-12-19T02:32:03+08:00\nCompleted At: 2026-12-19T02:32:04+08:00\nCreated the following subagent:\n{\n  "conversationId": "${childUuid}",\n  "logAbsoluteUri": "file:///tmp/${childUuid}.jsonl"\n}\nThe subagent will send you a message when done.`,
    }),
    JSON.stringify({
      step_index: 3,
      type: "GENERIC",
      source: "MODEL",
      status: "DONE",
      content: `Created the following subagent:\n{\n  "conversationId": "${secondChildUuid}"\n}`,
    }),
  ];

  const parsed = parseAntigravityEntries((onLine) => parentLines.forEach(onLine), {
    id: parentUuid,
    logFile: "/fake/real-ag-parent.jsonl",
    mtimeMs: Date.now() - 2000,
    size: 1024,
    needFull: true,
  });

  const hint1 = parsed.outboundCollabHints?.find((h) => h.targetRef === `antigravity:${childUuid}`);
  const hint2 = parsed.outboundCollabHints?.find((h) => h.targetRef === `antigravity:${secondChildUuid}`);
  assert.ok(hint1, "first GENERIC MODEL response must populate outboundCollabHints");
  assert.equal(hint1.title, "Test Suite Speedup Optimizer");
  assert.ok(hint2, "second GENERIC MODEL response must pair in FIFO order");
  assert.equal(hint2.title, "Background Tasks Live UI");

  const groups = (parsed.timeline || []).filter((x) => x.kind === "process_group");
  assert.equal(groups.length, 1);
  const collabSteps = groups[0].steps.filter((s) => s.stepKind === "collab");
  assert.equal(collabSteps.length, 2);

  const first = collabSteps[0];
  assert.equal(first.collab.canNavigate, true);
  assert.equal(first.collab.peerId, `antigravity:${childUuid}`);
  assert.equal(first.collab.peerSessionId, childUuid);
  assert.equal(first.collab.peerEngine, "antigravity");
  assert.equal(first.collab.peerTitle, "Test Suite Speedup Optimizer");
  assert.equal(first.collab.promptPreview, "任务目标：加速测试套件");

  const second = collabSteps[1];
  assert.equal(second.collab.canNavigate, true);
  assert.equal(second.collab.peerId, `antigravity:${secondChildUuid}`);
  assert.equal(second.collab.peerTitle, "Background Tasks Live UI");
  assert.equal(second.collab.promptPreview, "优化后台任务 UI");

  const turnTimelineSrc = readFileSync(new URL("../../src/ui/public/turn-timeline.js", import.meta.url), "utf8");
  assert.match(
    turnTimelineSrc,
    /const mainAttrs = canNavigate\s*\?\s*`class="collab-node-main is-navigable" data-action="jump-session" data-session-id="\$\{esc\(targetSessionId\)\}"/,
    "collab card main button must jump to subagent session when canNavigate is true"
  );
  assert.match(
    turnTimelineSrc,
    /class="collab-jump-btn" data-action="jump-session"/,
    "collab card must expose explicit jump button when navigable"
  );
});
