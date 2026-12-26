import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const RN_SRC = path.join(REPO_ROOT, "mobile-rn", "src");
const WS_CSS_PATH = path.join(REPO_ROOT, "mobile-rn", "android", "app", "src", "main", "assets", "workspace", "workspace-drawer.css");
const CLIENT_CORE_DIST = path.join(REPO_ROOT, "packages", "client-core", "dist", "index.js");

function walkFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.some((ext) => ent.name.toLowerCase().endsWith(ext)) && !ent.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function readRel(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function extractStyleBlock(src, name) {
  const re = new RegExp(`\\b${name}\\s*:\\s*\\{([\\s\\S]*?)\\n\\s*\\}`, "m");
  const m = src.match(re);
  return m ? m[1] : "";
}

test("Gate 0.1: ChakraPetch font discipline (no Chinese/body binding, BrandMonoText isolated, no bold mixing)", () => {
  const wsCss = fs.readFileSync(WS_CSS_PATH, "utf8");
  const bodyRule = wsCss.match(/html\s*,\s*body\s*\{([\s\S]*?)\}/i);
  assert.ok(bodyRule, "workspace-drawer.css must define html, body rule");
  assert.doesNotMatch(bodyRule[1], /Chakra\s*Petch/i, "workspace-drawer.css body must not bind Chakra Petch");

  const rnFiles = walkFiles(RN_SRC, [".ts", ".tsx"]);
  const allowedFontFile = path.normalize(path.join(RN_SRC, "components", "BrandMonoText.tsx"));
  for (const full of rnFiles) {
    const src = fs.readFileSync(full, "utf8");
    const rel = path.relative(REPO_ROOT, full).replace(/\\/g, "/");
    if (path.normalize(full) === allowedFontFile) {
      assert.doesNotMatch(
        src,
        /fontWeight\s*:\s*["'](?:700|bold|600|800|900)["']/,
        "BrandMonoText must not mix fontWeight with custom ChakraPetch fontFamily"
      );
      continue;
    }
    assert.doesNotMatch(
      src,
      /ChakraPetch/i,
      `ChakraPetch must only be used via BrandMonoText.tsx, found in ${rel}`
    );

    const monoBlocks = [...src.matchAll(/<BrandMonoText\b([\s\S]*?)>([\s\S]*?)<\/BrandMonoText>/g)];
    for (const m of monoBlocks) {
      const attrs = m[1];
      const inner = m[2];
      assert.doesNotMatch(
        attrs,
        /\bfontWeight\b/,
        `BrandMonoText must not receive inline fontWeight in ${rel}`
      );
      for (const badKey of [
        "botProfileSkillsCount",
        "metaExpires",
        "metaNeverExpires",
        "activeBadge",
        "liveBadge",
        "attachmentKindFile",
        "rttModeLabel",
        "rttGood",
      ]) {
        assert.ok(
          !inner.includes(badKey),
          `Localized text key ${badKey} must not render via BrandMonoText in ${rel}`
        );
      }
      const styleRefs = [...attrs.matchAll(/styles\.(\w+)/g)].map((sm) => sm[1]);
      for (const sName of styleRefs) {
        const block = extractStyleBlock(src, sName);
        if (block) {
          assert.doesNotMatch(
            block,
            /\bfontWeight\s*:/,
            `Style ${sName} used by BrandMonoText must not set fontWeight in ${rel}`
          );
        }
      }
    }
  }

  const bottomSheetSrc = readRel("mobile-rn/src/components/BottomSheet.tsx");
  assert.match(bottomSheetSrc, /\[\^\\x00-\\x7F\]/, "BottomSheet kicker must guard BrandMonoText to ASCII-only");
  assert.match(bottomSheetSrc, /behavior\s*=\s*"padding"/, "BottomSheet must enable Android keyboard avoidance");
});

test("Gate 0.2: Anti-wireframe unslop gate (no 1px closed rectangle borders on list rows or assistant bubbles)", () => {
  const messages = readRel("mobile-rn/src/screens/MessagesScreen.tsx");
  const chat = readRel("mobile-rn/src/screens/ChatScreen.tsx");
  const contacts = readRel("mobile-rn/src/screens/ContactsScreen.tsx");
  const connect = readRel("mobile-rn/src/screens/ConnectScreen.tsx");
  const settings = readRel("mobile-rn/src/screens/SettingsScreen.tsx");
  const wsCss = fs.readFileSync(WS_CSS_PATH, "utf8");

  const styleChecks = [
    ["MessagesScreen.sessionRow", messages, "sessionRow"],
    ["MessagesScreen.botRow", messages, "botRow"],
    ["MessagesScreen.folderRow", messages, "folderRow"],
    ["MessagesScreen.projectHeader", messages, "projectHeader"],
    ["MessagesScreen.orcaHeader", messages, "orcaHeader"],
    ["ChatScreen.assistantBubble", chat, "assistantBubble"],
    ["ChatScreen.bubble", chat, "bubble"],
    ["ContactsScreen.card", contacts, "card"],
    ["ConnectScreen.deviceRow", connect, "deviceRow"],
    ["SettingsScreen.panel", settings, "panel"],
  ];
  for (const [label, src, styleName] of styleChecks) {
    const block = extractStyleBlock(src, styleName);
    assert.ok(block, `Missing required style block for anti-wireframe gate: ${label}`);
    assert.doesNotMatch(
      block,
      /\bborderWidth\s*:\s*(?:1|1\.5|2|StyleSheet\.hairlineWidth)\b/,
      `${label} must not use closed borderWidth box`
    );
  }

  const wsRow = wsCss.match(/\.ws-row\s*\{([\s\S]*?)\}/);
  assert.ok(wsRow, "workspace-drawer.css must define .ws-row");
  assert.doesNotMatch(wsRow[1], /border\s*:\s*1px\s+solid/i, ".ws-row must not use closed 1px box border");
});

test("Gate 0.3: BottomSheet / AnchoredPopover replace centered fade Modals and ToastStack is top-centered", () => {
  assert.equal(fs.existsSync(path.join(RN_SRC, "components", "BottomSheet.tsx")), true, "BottomSheet.tsx required");
  assert.equal(fs.existsSync(path.join(RN_SRC, "components", "AnchoredPopover.tsx")), true, "AnchoredPopover.tsx required");
  assert.equal(fs.existsSync(path.join(RN_SRC, "components", "ToastStack.tsx")), true, "ToastStack.tsx required");

  const rnFiles = walkFiles(RN_SRC, [".ts", ".tsx"]);
  const allowedModalHosts = new Set([
    path.normalize(path.join(RN_SRC, "components", "BottomSheet.tsx")),
    path.normalize(path.join(RN_SRC, "components", "AnchoredPopover.tsx")),
    path.normalize(path.join(RN_SRC, "components", "ImageLightbox.tsx")),
  ]);
  for (const full of rnFiles) {
    const src = fs.readFileSync(full, "utf8");
    const rel = path.relative(REPO_ROOT, full).replace(/\\/g, "/");
    if (!allowedModalHosts.has(path.normalize(full))) {
      assert.doesNotMatch(src, /<Modal\b/, `Raw <Modal> forbidden outside BottomSheet/AnchoredPopover/ImageLightbox: ${rel}`);
    }
  }

  const toastSrc = readRel("mobile-rn/src/components/ToastStack.tsx");
  assert.match(toastSrc, /\btop\s*:/, "ToastStack must anchor near top below header");
  assert.doesNotMatch(toastSrc, /\bbottom\s*:\s*\d/, "ToastStack must not anchor at bottom over input/tab bars");
  assert.match(toastSrc, /borderLeftWidth\s*:\s*2\.5/, "ToastStack must use 2.5px semantic left bar");
  assert.match(toastSrc, /slice\([^)]*3\)/, "ToastStack must cap visible toasts to 3");
});

test("Gate 0.4: Generated SVG assets zero drift, valid XML, 67+ engines, 16x6 avatars, and message-collapse helpers", async () => {
  execFileSync(process.execPath, ["packages/client-core/scripts/codegen-ui-assets.mjs", "--check"], {
    cwd: REPO_ROOT,
    stdio: "pipe",
  });
  assert.equal(fs.existsSync(CLIENT_CORE_DIST), true, "client-core dist must be built");
  const core = await import(pathToFileURL(CLIENT_CORE_DIST).href);

  assert.ok(core.ENGINE_ICON_COUNT >= 67, `Expected >= 67 engine icons, got ${core.ENGINE_ICON_COUNT}`);
  for (const [id, asset] of Object.entries(core.ENGINE_ICON_ASSETS)) {
    assert.ok(typeof asset.svg === "string" && asset.svg.trim().startsWith("<svg"), `Invalid SVG for engine ${id}`);
    assert.ok(asset.svg.includes("</svg>"), `Unclosed SVG for engine ${id}`);
  }
  assert.ok(core.LOCALMCP_BRAND_LOGO_SVG.startsWith("<svg"), "Brand logo SVG must start with <svg");

  assert.equal(core.BOT_AVATAR_GALLERY.length, 16, "Expected 16 open-bot-avatar shapes");
  assert.equal(core.BOT_AVATAR_STATES.length, 6, "Expected 6 bot avatar states");
  for (const shape of core.BOT_AVATAR_GALLERY) {
    for (const st of core.BOT_AVATAR_STATES) {
      const svg = core.renderBotAvatarSvg({ shapeId: shape.id, state: st, color: "#dfb053" });
      assert.ok(svg.startsWith("<svg") && svg.includes("</svg>"), `Invalid bot avatar SVG for ${shape.id}/${st}`);
      assert.doesNotMatch(svg, /__BOT_COLOR__/, `Unresolved color token in ${shape.id}/${st}`);
    }
  }

  for (const osKey of ["windows", "macos", "linux", "android", "ios"]) {
    const svg = core.DEVICE_OS_SVGS[osKey];
    assert.ok(typeof svg === "string" && svg.startsWith("<svg") && svg.includes("</svg>"), `Invalid device OS SVG: ${osKey}`);
  }
  for (const kind of ["server", "monitor", "laptop", "smartphone"]) {
    const svg = core.renderDeviceOsIconSvg(kind, { preferOsBrand: false });
    assert.ok(typeof svg === "string" && svg.startsWith("<svg") && svg.includes("</svg>"), `Invalid device fallback SVG: ${kind}`);
  }

  for (const cid of ["muse", "mesh", "bot", "local", "client", "unknown"]) {
    const svg = core.CUSTOM_CALLER_SVGS[cid];
    assert.ok(typeof svg === "string" && svg.startsWith("<svg") && svg.includes("</svg>"), `Invalid caller SVG: ${cid}`);
  }

  // Ensure no letter-block fallback avatars remain in BotAvatarCard
  const avatarCardSrc = readRel("mobile-rn/src/components/BotAvatarCard.tsx");
  assert.doesNotMatch(avatarCardSrc, /charAt\(0\)\.toUpperCase\(\)/, "BotAvatarCard must render real BotAvatar SVG, not letter block");

  // User message collapse + CJK inline slash/at trigger purity checks
  const skillParsed = core.parseUserMessageSkillReferences(
    "[SKILL REFERENCES]\nRead and follow SKILL.md:\n- ui-frontend (C:/skills/ui/SKILL.md): UI rules\n\nPlease fix header"
  );
  assert.equal(skillParsed.cleanText, "Please fix header");
  assert.equal(skillParsed.skills.length, 1);
  assert.equal(skillParsed.skills[0].name, "ui-frontend");

  const cjkSlash = core.matchInlineSlashTrigger("\u7528/ui");
  assert.ok(cjkSlash && cjkSlash.query === "ui", "Inline slash trigger must work adjacent to CJK");
  const cjkAt = core.matchInlineAtTrigger("\u770b@src/a.ts");
  assert.ok(cjkAt && cjkAt.query === "src/a.ts", "Inline @ trigger must work adjacent to CJK");
  const inserted = core.insertInlineSkillToken("\u7528/ui", 4, "ui-frontend");
  assert.equal(inserted.text, "\u7528 /ui-frontend ");

  // P0-1: generated-bot-avatars.ts must be pure LF with zero U+0008 backspace corruption
  const genBotAvatars = readRel("packages/client-core/src/assets/generated-bot-avatars.ts");
  assert.equal(genBotAvatars.includes("\r"), false, "generated-bot-avatars.ts must not contain CR bytes");
  assert.equal(genBotAvatars.includes("\u0008"), false, "generated-bot-avatars.ts must not contain U+0008 backspace bytes");

  // P0-2: resolveDeviceOsKey regex accuracy
  assert.equal(core.resolveDeviceOsKey("win32"), "windows");
  assert.equal(core.resolveDeviceOsKey("My Win PC"), "windows");
  assert.equal(core.resolveDeviceOsKey("darwin"), "macos");
  assert.equal(core.resolveDeviceOsKey("Mac OS X"), "macos");
  assert.equal(core.resolveDeviceOsKey("MacBook Pro"), "macos");
  assert.equal(core.resolveDeviceOsKey("linux"), "linux");
  assert.equal(core.resolveDeviceOsKey("android"), "android");
  assert.equal(core.resolveDeviceOsKey("ios"), "ios");

  // P0-3: strict same-origin comparison (must reject prefix-spoofed hosts)
  assert.equal(core.isSameEndpointOrigin("https://demo.local.evil.com/a.png", "https://demo.local"), false);
  assert.equal(core.isSameEndpointOrigin("https://demo.local/api/avatar/1.png", "https://demo.local"), true);
  assert.equal(core.isSameEndpointOrigin("http://demo.local/a.png", "https://demo.local"), false);
  const botAvatarSrc = readRel("mobile-rn/src/components/BotAvatar.tsx");
  const chatSrc = readRel("mobile-rn/src/screens/ChatScreen.tsx");
  assert.match(botAvatarSrc, /isSameEndpointOrigin\(/, "BotAvatar must use isSameEndpointOrigin");
  assert.doesNotMatch(botAvatarSrc, /absUrl\.startsWith\(origin\)/, "BotAvatar must not prefix-match origin");
  assert.match(chatSrc, /isSameEndpointOrigin\(/, "ChatScreen must use isSameEndpointOrigin");
  assert.doesNotMatch(chatSrc, /cleanUrl\.startsWith\(cleanOrigin\)/, "ChatScreen must not prefix-match origin");
});

test("Gate 0.5: Zero fake showToast stubs for .env secrets, dual-ring quota details, or public share", () => {
  const chat = readRel("mobile-rn/src/screens/ChatScreen.tsx");
  const messages = readRel("mobile-rn/src/screens/MessagesScreen.tsx");
  const appStore = readRel("mobile-rn/src/state/AppStore.tsx");

  assert.doesNotMatch(chat, /else\s+showToast\(label\)/, "ChatScreen plus menu must not fake env-secret with showToast");
  assert.match(chat, /envSecretOpen|EnvSecretSheet|saveWorkspaceEnvSecrets/, "ChatScreen must open real .env secret BottomSheet");
  assert.doesNotMatch(chat, /showToast\(`\$\{copy\.workbench\.ringContextLabel\}/, "DualRingGauge must open real quota BottomSheet");
  assert.match(chat, /quotaOpen|QuotaSheet/, "ChatScreen must open real quota details BottomSheet");
  assert.match(appStore, /\/api\/ui\/workspace\/env-secret/, "AppStore must wire real /api/ui/workspace/env-secret");
  assert.match(appStore, /\/api\/ui\/shares/, "AppStore must wire real /api/ui/shares");
  assert.match(messages, /ShareSessionSheet|shareTarget/, "MessagesScreen must wire real public share BottomSheet");
});

test("Gate 0.6: Backend payload contracts and P1/P2 fixes (P0-4..P0-8, cross-device routing, visual parity)", async () => {
  const appStore = readRel("mobile-rn/src/state/AppStore.tsx");
  const coreSheets = readRel("mobile-rn/src/components/messages/MessagesCoreSheets.tsx");
  const botSheets = readRel("mobile-rn/src/components/messages/BotSheets.tsx");
  const messages = readRel("mobile-rn/src/screens/MessagesScreen.tsx");
  const popover = readRel("mobile-rn/src/components/AnchoredPopover.tsx");

  // P0-4: __draft__: must create real session via /api/ui/sessions/create and short-circuit loadOlderTurns
  const draftMatches = appStore.match(/detail\.id\.startsWith\("__draft__:"\)/g) || [];
  assert.ok(draftMatches.length >= 2, "AppStore must handle __draft__: in both loadOlderTurns and sendMessage");
  assert.match(appStore, /\/api\/ui\/sessions\/create/, "AppStore must call /api/ui/sessions/create for __draft__:");

  // P0-5: tool permission payload must never send decision; must send backend fields
  assert.doesNotMatch(coreSheets, /\bdecision\s*:/, "MessagesCoreSheets must not send deprecated decision field");
  assert.doesNotMatch(appStore, /payload\.decision\b/, "AppStore must not rely on deprecated decision field");
  for (const field of ["taskId", "requestId", "optionId", "cancelled", "allow", "interactionType", "trajectoryId", "stepIndex", "userDenyInstruction", "responses"]) {
    assert.ok(appStore.includes(field), `AppStore respondSessionPermission must forward ${field}`);
  }

  // P0-6: pending questions must send { selectedOptions, freeText }, read title/contextSummary, and render askSessions
  assert.match(appStore, /body:\s*JSON\.stringify\(\{\s*selectedOptions,\s*freeText\s*\}\)/, "answerQuestion must send { selectedOptions, freeText }");
  assert.match(coreSheets, /selectedOptions:\s*chosen,\s*freeText:/, "PendingQuestionsSheet must submit { selectedOptions, freeText }");
  assert.match(coreSheets, /\.title\s*\|\|\s*q\.question/, "PendingQuestionsSheet must render q.title fallback to q.question");
  assert.match(coreSheets, /contextSummary/, "PendingQuestionsSheet must render contextSummary");
  assert.match(coreSheets, /askSessions\.map\(/, "PendingQuestionsSheet must render interactive session-level ask cards");
  assert.match(appStore, /\/api\/ui\/sessions\/verify-result/, "AppStore must handle resultVerification replies");
  assert.match(appStore, /interactionType:\s*"ask_question"/, "AppStore must handle structured ask_question replies");

  // P0-7: Bot profile PATCH must use guardrails.notificationsEnabled (never notifyEnabled) and read localSkillsCount/localSkills
  assert.doesNotMatch(botSheets, /notifyEnabled\s*:/, "BotSheets must never PATCH unsupported notifyEnabled field");
  assert.match(botSheets, /notificationsEnabled:\s*next/, "BotSheets must persist notification toggle in guardrails.notificationsEnabled");
  assert.match(botSheets, /prof\.localSkillsCount/, "BotSheets must read prof.localSkillsCount");
  assert.match(botSheets, /prof\.localSkills/, "BotSheets must read prof.localSkills");
  assert.match(messages, /profileBotId/, "MessagesScreen must track profileBotId and derive live BotRecord from bots");

  // P0-8: Bot import must flatten nested bots arrays and submit { app, folderPath, botName, confirmed: true }
  assert.match(botSheets, /Array\.isArray\(src\.bots\)/, "BotSheets must flatten nested import sources");
  assert.match(botSheets, /folderPath:/, "BotSheets import/apply must send folderPath");
  assert.match(botSheets, /botName:/, "BotSheets import/apply must send botName");
  assert.match(botSheets, /confirmed:\s*true/, "BotSheets import/apply must send confirmed: true");

  // P1: cross-device routing, safe-area popover, export offline HTML, intake quote, and no Modal stacking
  assert.match(appStore, /activeDetailDeviceIdRef/, "AppStore must track activeDetailDeviceIdRef for cross-device routing");
  assert.match(appStore, /refreshSeqRef/, "AppStore refreshAll must guard against out-of-order responses");
  assert.match(popover, /useSafeAreaInsets/, "AnchoredPopover must offset top by safe-area inset");
  assert.match(coreSheets, /\/api\/ui\/shares\/export/, "ShareSessionSheet must wire offline HTML export endpoint");
  assert.match(coreSheets, /styles\.intakeQuote/, "ShareIntakePickerSheet must style text preview as gold quote box");
  assert.match(messages, /consumePendingShareIntake\(\)/, "MessagesScreen must dismiss share intake before opening create sheet");
  assert.match(messages, /batchCopiedToast\.replace\("\{count\}"/, "MessagesScreen must replace {count} in batchCopiedToast");
  assert.match(messages, /batchHiddenToast\.replace\("\{count\}"/, "MessagesScreen must replace {count} in batchHiddenToast");

  // Batch 1 review follow-up invariants (5 fixes before Batch 2)
  assert.match(messages, /!selectedSessionId\s*&&\s*!createOpen\s*\?\s*pendingShareIntake/, "ShareIntakePickerSheet must hide behind CreateSessionSheet without clearing pendingShareIntake");
  assert.match(messages, /onPickSession=\{\(s\)\s*=>\s*\{\s*void openSession/, "onPickSession must retain pendingShareIntake for ChatScreen");
  assert.match(messages, /onPickBot=\{\(b\)\s*=>\s*\{\s*void openBotChat/, "onPickBot must retain pendingShareIntake for ChatScreen");
  assert.match(messages, /getCredentialsForDevice\(shareTarget\.sourceDeviceId\)/, "ShareSessionSheet must receive target device credentials");
  assert.match(appStore, /const targetDeviceId = String\(opts\?\.deviceId \|\| activeDetailDeviceIdRef\.current/, "openSessionInternal must route via opts.deviceId or activeDetailDeviceIdRef");
  assert.match(appStore, /if \(!isRemote\)\s*\{\s*liveRef\.current\?\.updateSubscription/, "openSessionInternal must skip host liveRef for remote sessions");
  assert.match(appStore, /projectKey:\s*`\$\{dev\.deviceId\}::\$\{rawProjKey\}`/, "refreshAll must prefix remote session projectKey");
  assert.match(appStore, /res\.data\.sessionKey/, "createNewSession must read res.data.sessionKey");
  assert.match(appStore, /const pinSession = useCallback\([\s\S]{0,220}activeDetailDeviceIdRef\.current/, "pinSession must fallback to activeDetailDeviceIdRef.current");
  assert.match(botSheets, /\},\s*\[visible,\s*bot\?\.botId,\s*fetchProfile\]\);/, "BotProfileSheet init effect must depend on bot?.botId");
  assert.match(botSheets, /botDeleteExternalConfirmBody/, "BotProfileSheet must use external delete confirm copy");
  assert.match(botSheets, /botDeleteConfirmBody[\s\S]{0,60}\.replace\("\{name\}"/, "BotProfileSheet must replace {name} in delete confirmation");
  const core = await import(pathToFileURL(CLIENT_CORE_DIST).href);
  const dshSvg = core.ENGINE_ICON_ASSETS.dsh?.svg || "";
  assert.ok(dshSvg && !/<filter\b/i.test(dshSvg) && /<path\b/i.test(dshSvg), "dsh SVG must strip <filter> and keep whale <path>");
});

test("Gate 0.7: Batch 2 chat stream, floating composer, GFM, edge-swipe, and workspace upgrades", () => {
  const chat = readRel("mobile-rn/src/screens/ChatScreen.tsx");
  const cards = readRel("mobile-rn/src/components/chat/ChatTimelineCards.tsx");
  const popovers = readRel("mobile-rn/src/components/chat/ComposerPopovers.tsx");
  const sheets = readRel("mobile-rn/src/components/chat/ChatSheets.tsx");
  const md = readRel("mobile-rn/src/components/MarkdownView.tsx");
  const drawer = readRel("mobile-rn/src/components/WorkspaceDrawer.tsx");
  const wsJs = readRel("mobile-rn/android/app/src/main/assets/workspace/workspace-drawer.js");
  const wsHost = readRel("mobile-rn/android/app/src/main/java/net/localmcp/mobile/LmcpWorkspaceHost.kt");
  const browserMgr = readRel("mobile-rn/android/app/src/main/java/net/localmcp/mobile/LmcpBrowserPreviewViewManager.kt");

  // ChatScreen integration & edge swipe A9 & Bot avatar parity
  assert.match(chat, /PanResponder\.create/, "ChatScreen must support edge-swipe PanResponder");
  assert.match(chat, /avatar=\{activeBotAvatar\}/, "ChatScreen BotAvatarCard must pass avatar field matching list");
  assert.match(chat, /ComposerPlusGrid/, "ChatScreen must render 3-col ComposerPlusGrid");
  assert.match(chat, /SecretSniffBanner/, "ChatScreen must render SecretSniffBanner");
  assert.match(chat, /BgTasksLiveBar/, "ChatScreen must render BgTasksLiveBar");
  assert.match(chat, /QueueManageBar/, "ChatScreen must render QueueManageBar");
  assert.match(chat, /InlineCompletionOverlay/, "ChatScreen must render InlineCompletionOverlay");
  assert.match(chat, /showScrollBottom/, "ChatScreen must render floating scroll-to-bottom pill");
  assert.match(chat, /ModelPickerSheet/, "ChatScreen must render ModelPickerSheet");
  assert.doesNotMatch(chat, /engines\.filter\([^)]*\)\.slice\(0,\s*12\)/, "ChatScreen must not truncate handoff engines");

  // Timeline cards & composer popovers & sheets
  assert.match(cards, /parseUserMessageSkillReferences/, "UserMessageBubble must collapse [SKILL REFERENCES]");
  assert.match(cards, /borderLeftWidth:\s*1\.5/, "ProcessGroupCard must use 1.5px gold rail");
  assert.match(cards, /StepDetailSheet/, "ChatTimelineCards must provide StepDetailSheet");
  assert.match(cards, /CollabNodeCard/, "ChatTimelineCards must provide CollabNodeCard");
  assert.match(popovers, /detectPotentialSecret/, "ComposerPopovers must sniff pasted plaintext secrets");
  assert.doesNotMatch(sheets, /allAvailableEngines[\s\S]{0,120}\.slice\(0,\s*12\)/, "ModelPickerSheet must list all available engines");

  // Full GFM MarkdownView
  assert.match(md, /kind:\s*"table"/, "MarkdownView must parse GFM tables");
  assert.match(md, /ALERT_RE/, "MarkdownView must parse GFM alerts");
  assert.match(md, /renderCodeLine/, "MarkdownView must syntax-highlight code blocks");
  assert.match(md, /isStreaming/, "MarkdownView must support streaming breathing cursor");

  // Workspace drawer E1-E6 & isolated BrowserPreview
  assert.match(drawer, /PanResponder\.create/, "WorkspaceDrawer must support left-edge swipe close");
  assert.match(drawer, /BrowserPreviewView/, "WorkspaceDrawer must embed isolated BrowserPreviewView");
  assert.match(wsJs, /openFiles/, "workspace-drawer.js must support multi-file tabs");
  assert.match(wsJs, /renderAnsiHtml/, "workspace-drawer.js must parse ANSI color escape sequences");
  assert.match(wsJs, /renderDiffAccordion/, "workspace-drawer.js must render collapsible per-file Git diffs");
  assert.match(wsJs, /git-tab-commits/, "workspace-drawer.js must render Git changes/commits sub-tabs");
  assert.match(wsHost, /fetchBinaryDataUri/, "LmcpWorkspaceHost must provide authenticated image preview bridge");
  assert.doesNotMatch(wsHost, /html-preview|env-secret/, "LmcpWorkspaceHost must never allow html-preview or env-secret");
  assert.match(wsHost, /isSafeBrowserPreviewUrl/, "LmcpWorkspaceHost must isolate control-plane routes from browser preview");
  assert.match(wsJs, /data:image\/svg\+xml;base64,/, "workspace-drawer.js must isolate SVG previews as base64 images");
  assert.match(browserMgr, /isSafeBrowserPreviewUrl/, "BrowserPreviewView must enforce safe preview URL guard");
  assert.match(browserMgr, /shouldInterceptRequest/, "BrowserPreviewView must intercept unsafe subresource requests");
  assert.match(browserMgr, /domStorageEnabled\s*=\s*false/, "BrowserPreviewView must disable DOM storage");
  assert.match(browserMgr, /allowFileAccess\s*=\s*false/, "BrowserPreviewView must disable file access");
  assert.match(browserMgr, /allowContentAccess\s*=\s*false/, "BrowserPreviewView must disable content access");
  assert.match(browserMgr, /allowUniversalAccessFromFileURLs\s*=\s*false/, "BrowserPreviewView must disable universal file URL access");
  assert.doesNotMatch(browserMgr, /addJavascriptInterface|allow-same-origin|Authorization|x-peer-token/, "BrowserPreviewView must inject zero JS bridges, tokens, or same-origin sandbox flags");
});

test("Gate 0.8: Batch 2 adjudication remediation (P0 security, contracts, and hygiene)", () => {
  const wsHost = readRel("mobile-rn/android/app/src/main/java/net/localmcp/mobile/LmcpWorkspaceHost.kt");
  const browserMgr = readRel("mobile-rn/android/app/src/main/java/net/localmcp/mobile/LmcpBrowserPreviewViewManager.kt");
  const nativeMod = readRel("mobile-rn/android/app/src/main/java/net/localmcp/mobile/LmcpNativeModule.kt");
  const wsJs = readRel("mobile-rn/android/app/src/main/assets/workspace/workspace-drawer.js");
  const sheets = readRel("mobile-rn/src/components/chat/ChatSheets.tsx");
  const cards = readRel("mobile-rn/src/components/chat/ChatTimelineCards.tsx");
  const appStore = readRel("mobile-rn/src/state/AppStore.tsx");
  const chat = readRel("mobile-rn/src/screens/ChatScreen.tsx");

  // P0-1: Loopback alias equivalence, fail-closed empty trustedOrigin, control-plane block, cookies off
  assert.match(wsHost, /isLoopbackHost/, "LmcpWorkspaceHost must treat loopback aliases equivalently");
  assert.match(wsHost, /if \(origin\.isEmpty\(\)\) return false/, "LmcpWorkspaceHost must fail-closed on empty trustedOrigin for private/loopback URLs");
  assert.match(wsHost, /\/__local_admin/, "LmcpWorkspaceHost must block control-plane /__local_admin paths");
  assert.match(wsHost, /ENCODED_UNSAFE_PATH_REGEX/, "LmcpWorkspaceHost must block encoded traversal while allowing benign UTF-8/spaces");
  assert.match(browserMgr, /setAcceptCookie\(false\)/, "BrowserPreviewView must disable first-party cookies");
  assert.match(browserMgr, /removeAllCookies/, "BrowserPreviewView must clear persisted cookies");

  // P0-2: Strict raster MIME whitelist, separate download/raw allowlists, escaped image src
  assert.match(wsHost, /RASTER_IMAGE_MIME_REGEX/, "fetchBinaryDataUri must enforce strict raster image MIME whitelist");
  const wsAllowBlock = wsHost.match(/ALLOWED_WORKSPACE_PATHS[\s\S]*?\)/);
  assert.ok(wsAllowBlock, "ALLOWED_WORKSPACE_PATHS block must exist");
  assert.doesNotMatch(wsAllowBlock[0], /file-raw|download/, "file-raw and download must not live in shared ALLOWED_WORKSPACE_PATHS");
  assert.match(wsJs, /esc\(safeImgUri\)/, "workspace-drawer.js must escape imageDataUri before injecting src");

  // P0-3: BotShareSheet riskAccepted + share.shareToken + status === revoked
  assert.match(sheets, /riskAccepted:\s*true/, "BotShareSheet must send riskAccepted: true");
  assert.match(sheets, /sh\.status === "revoked"/, "BotShareSheet must check sh.status === 'revoked'");
  assert.match(appStore, /shareObj\?\.shareToken/, "createBotShare must read res.data.share.shareToken");

  // P0-4: StepDetailSheet unwraps res.data.step and reads inputPreview/outputPreview/isDiff
  assert.match(appStore, /res\.data\.step && typeof res\.data\.step === "object"/, "fetchSessionStepDetail must unwrap res.data.step");
  assert.match(cards, /merged\.inputPreview/, "StepDetailSheet must read inputPreview");
  assert.match(cards, /merged\.outputPreview/, "StepDetailSheet must read outputPreview");
  assert.match(cards, /merged\.isDiff/, "StepDetailSheet must handle isDiff flag");

  // P0-5: Inline verifyText, persisted questions, and activeTaskId fallback
  assert.match(cards, /InlinePersistedQuestionCard/, "ChatTimelineCards must render persisted /api/ui/questions cards");
  assert.match(cards, /pq\?\.resultVerification/, "InlineAskQuestionCard must support resultVerification");
  assert.match(appStore, /pq\.taskId \|\| \(session as unknown as Record<string, unknown>\)\.activeTaskId/, "replySessionPendingQuestion must fallback to activeTaskId");

  // P0-6: draft-engine pill and updateDraftEngine
  assert.match(appStore, /updateDraftEngine/, "AppStore must expose updateDraftEngine");
  assert.match(chat, /updateDraftEngine\(eng\)/, "ChatScreen must sync draft engine switches");
  assert.doesNotMatch(chat, /case "draft-engine":\s*return null;/, "ChatScreen must render draft-engine pill");

  // P0-7: Cross-device .env routing
  assert.match(chat, /fetchWorkspaceEnvKeys\(cwd,\s*activeDetail\?\.sourceDeviceId/, "ChatScreen must route .env reads to active device");
  assert.match(chat, /saveWorkspaceEnvSecrets\(cwd,\s*items,\s*activeDetail\?\.sourceDeviceId/, "ChatScreen must route .env writes to active device");

  // Hygiene: Branches tab, stopShellPolling on browser, upload progress event, 20MB prompt threshold
  assert.match(wsJs, /git-tab-branches/, "workspace-drawer.js must expose Git branches sub-tab");
  assert.match(wsJs, /function stopShellPolling/, "workspace-drawer.js must stop shell polling on browser tab");
  assert.match(nativeMod, /lmcpUploadProgress/, "LmcpNativeModule must emit chunked upload progress");
  assert.match(chat, /LARGE_FILE_THRESHOLD_BYTES\s*=\s*20\s*\*\s*1024\s*\*\s*1024/, "ChatScreen large file prompt threshold should be 20 MB");

  // Phase 1 remediation regressions (5 P0 + 4 P1 + 2 visual polish)
  const dlAllowBlock = wsHost.match(/ALLOWED_DOWNLOAD_PATHS[\s\S]*?\)/);
  assert.ok(dlAllowBlock, "ALLOWED_DOWNLOAD_PATHS block must exist");
  assert.match(dlAllowBlock[0], /\/api\/ui\/workspace\/file-raw/, "ALLOWED_DOWNLOAD_PATHS must allow /api/ui/workspace/file-raw");
  assert.match(dlAllowBlock[0], /\/api\/ui\/workspace\/download/, "ALLOWED_DOWNLOAD_PATHS must allow /api/ui/workspace/download");
  assert.match(wsHost, /\.trimEnd\('\.'\)/, "normalizeHostValue must strip trailing dots");
  assert.match(wsHost, /0\.0\.0\.0/, "LmcpWorkspaceHost must treat 0.0.0.0 as loopback/private");
  assert.match(wsHost, /::ffff:/, "LmcpWorkspaceHost must block IPv4-mapped IPv6 hosts");
  assert.doesNotMatch(wsHost, /samePort\s*&&\s*\(urlHost\s*==\s*baseHost/, "Same baseHost control-plane block must apply on all ports");
  assert.match(browserMgr, /onDropViewInstance[\s\S]*removeAllCookies[\s\S]*flush\(\)[\s\S]*clearCache\(true\)/, "BrowserPreviewView must clear cookies and cache on destroy");
  assert.match(chat, /const handleFetchEnvKeys = useCallback\(/, "ChatScreen must memoize EnvSecretSheet fetchKeys");
  assert.match(sheets, /const justOpened = !wasVisibleRef\.current;/, "EnvSecretSheet must preserve user-entered rows across rerenders while open");
  assert.match(chat, /status !== "pending"/, "sessionPersistedQuestions must filter status === 'pending'");
  assert.match(chat, /structuredSkills=\{item\.skills\}/, "ChatScreen must pass structuredSkills to UserMessageBubble");
  assert.match(chat, /effectiveDetail\?\.engine \|\| activeEngineId/, "Permission picker must use effectiveDetail?.engine || activeEngineId");
  assert.match(chat, /recomputeAndroidKeyboardPad/, "ChatScreen must compensate Android edge-to-edge keyboard overlap");
  const popovers = readRel("mobile-rn/src/components/chat/ComposerPopovers.tsx");
  assert.match(popovers, /completeCloseBtn/, "InlineCompletionOverlay must render compact header with close button");
  assert.match(sheets, /Math\.max\(1,\s*Math\.min\(720/, "BotShareSheet ttlHours must clamp to 1..720 with 168 fallback");
  assert.match(sheets, /formatQuotaResetLocalized\(/, "QuotaSheet must localize reset countdown");
  assert.match(cards, /step\.diffAdded/, "ProcessGroupCard tool step formatter must read step.diffAdded");
  assert.match(wsJs, /if \(ctx\.activeTab === "browser"\)\s*\{\s*stopShellPolling\(\);/, "__LMCP_APPLY_CONTEXT__ must stop shell polling on browser tab");
});

test("Gate 0.9: Batch 3 Contacts, Connect, Settings, A2UI 1.0, Carousel, and diagnostics scrubbing", () => {
  const contacts = readRel("mobile-rn/src/screens/ContactsScreen.tsx");
  const extSheets = readRel("mobile-rn/src/components/contacts/ExternalBotSheets.tsx");
  const botSheets = readRel("mobile-rn/src/components/messages/BotSheets.tsx");
  const connectGate = readRel("mobile-rn/src/screens/ConnectGateScreen.tsx");
  const connect = readRel("mobile-rn/src/screens/ConnectScreen.tsx");
  const settings = readRel("mobile-rn/src/screens/SettingsScreen.tsx");
  const a2ui = readRel("mobile-rn/src/components/A2uiCardView.tsx");
  const md = readRel("mobile-rn/src/components/MarkdownView.tsx");
  const diag = readRel("mobile-rn/src/utils/diagnostics.ts");
  const appStore = readRel("mobile-rn/src/state/AppStore.tsx");

  // Contacts F1-F5
  assert.match(contacts, /ExternalBotEnrollSheet/, "ContactsScreen must wire ExternalBotEnrollSheet");
  assert.match(contacts, /BotTemplatesSheet/, "ContactsScreen must wire 24 BotTemplatesSheet");
  assert.match(contacts, /stopEngine/, "ContactsScreen must support stopping running engines");
  assert.match(contacts, /launchEngine/, "ContactsScreen must support launching stopped engines");
  assert.match(contacts, /pickAndUploadBotAvatar/, "ContactsScreen must wire custom bot avatar upload");
  assert.match(extSheets, /signal_poll/, "ExternalBotEnrollSheet must default to signal_poll");
  assert.match(botSheets, /onUploadAvatar/, "BotCreateSheet must support custom avatar upload");
  assert.match(botSheets, /onOpenShare/, "BotProfileSheet must expose BotShareSheet entry");
  assert.match(appStore, /ENGINE_ICON_ASSETS/, "AppStore must merge full 67+ engine icon catalog");

  // Connect G1-G6
  assert.match(connectGate, /LocalMcpLogo/, "ConnectGateScreen must render LocalMcpLogo");
  assert.match(connectGate, /manualKeyOpen|addOpen|manualOpen/, "ConnectGateScreen must collapse manual key input");
  assert.match(connect, /groupDevicesByOs/, "ConnectScreen must group devices by OS");
  assert.match(connect, /connectLanDirectBtn/, "ConnectScreen must render LAN direct connect CTA");
  assert.match(connect, /setStandaloneNodeSensitiveGuard/, "ConnectScreen must wire This Phone sensitive guard");
  assert.match(connect, /setStandaloneNodeShowOverlay/, "ConnectScreen must wire This Phone overlay guard");
  assert.match(connect, /setStandaloneNodePasswordGuard/, "ConnectScreen must wire This Phone password guard");
  assert.match(connect, /openSystemSetting\("shizuku"\)/, "ConnectScreen must expose Shizuku entry");
  assert.match(connect, /openSystemSetting\("wireless_adb"\)/, "ConnectScreen must expose Wireless ADB entry");
  assert.match(connect, /"storage"/, "ConnectScreen must expose Android storage permission row");
  assert.match(connect, /rotateStandaloneNodeSecret/, "ConnectScreen must support local node secret rotation");

  // Settings H1-H6 (strict 6-row root, temp-files, diagnostics scrubbing)
  assert.match(settings, /rooms\.mePolicyTag/, "SettingsScreen must render row 1 policy");
  assert.match(settings, /rooms\.meTempFilesRow/, "SettingsScreen must render row 2 temp-files");
  assert.match(settings, /rooms\.mePermsRow/, "SettingsScreen must render row 3 perms");
  assert.match(settings, /rooms\.meGeneralTag/, "SettingsScreen must render row 4 general");
  assert.match(settings, /rooms\.meAboutTag/, "SettingsScreen must render row 5 about");
  assert.match(settings, /copy\.auth\.logout/, "SettingsScreen must render row 6 logout");
  assert.match(settings, /listTempFileShares/, "SettingsScreen must wire temp file listing");
  assert.match(settings, /createTempFileShare/, "SettingsScreen must wire temp file creation");
  assert.match(settings, /fetchTempFileShareQr/, "SettingsScreen must wire temp file QR SVG");
  assert.match(settings, /extendTempFileShare/, "SettingsScreen must wire temp file +1h extend");
  assert.match(settings, /revokeTempFileShare/, "SettingsScreen must wire temp file revoke");
  assert.match(settings, /SvgXml/, "SettingsScreen must render temp file QR via SvgXml");
  assert.match(settings, /buildSanitizedDiagnostics/, "SettingsScreen must copy sanitized diagnostics");
  assert.match(settings, /buildReportIssueUrl/, "SettingsScreen must link to sanitized issue URL");
  assert.match(settings, /pickLocalizedNotes/, "SettingsScreen must localize host release notes");
  assert.match(appStore, /\/api\/ui\/file-shares/, "AppStore must call /api/ui/file-shares endpoints");

  // Diagnostics scrubbing must strip secrets & tokens
  assert.match(diag, /redactSecretsFromText/, "diagnostics must reuse client-core secret redaction");
  assert.match(diag, /lmcp_ui_v/, "diagnostics must scrub lmcp_ui tokens");
  assert.match(diag, /SAFE_PLATFORMS/, "diagnostics must allowlist platform enums");

  // A2UI 1.0 safe renderer & 4-backtick Carousel
  assert.match(a2ui, /__proto__/, "A2uiCardView must block prototype pollution keys");
  assert.match(a2ui, /sanitizeA2uiUrl/, "A2uiCardView must sanitize external URLs");
  assert.match(a2ui, /javascript\|data\|file\|intent\|localmcp/, "A2uiCardView must reject dangerous URL schemes");
  assert.doesNotMatch(a2ui, /WebView/, "A2uiCardView must render natively without WebView");
  assert.match(md, /<!--\\s\*slide\\s\*-->/, "MarkdownView must split carousel slides on <!-- slide -->");
  assert.match(md, /\$\{num\} \/ \$\{total\}/, "MarkdownView carousel must render localized numeric header");
  assert.match(md, /MAX_CAROUSEL_DEPTH/, "MarkdownView carousel must bound nesting depth");
  assert.match(md, /A2uiCardView/, "MarkdownView must render a2ui fences with A2uiCardView");
});

test("Gate 0.10: Batch 3 adjudication remediation (6 P0 + 7 P1 contracts, security, and scrubbing)", async () => {
  const os = await import("node:os");
  const appStore = readRel("mobile-rn/src/state/AppStore.tsx");
  const botSheets = readRel("mobile-rn/src/components/messages/BotSheets.tsx");
  const extSheets = readRel("mobile-rn/src/components/contacts/ExternalBotSheets.tsx");
  const contacts = readRel("mobile-rn/src/screens/ContactsScreen.tsx");
  const settings = readRel("mobile-rn/src/screens/SettingsScreen.tsx");
  const connect = readRel("mobile-rn/src/screens/ConnectScreen.tsx");
  const chat = readRel("mobile-rn/src/screens/ChatScreen.tsx");
  const cards = readRel("mobile-rn/src/components/chat/ChatTimelineCards.tsx");
  const a2ui = readRel("mobile-rn/src/components/A2uiCardView.tsx");
  const md = readRel("mobile-rn/src/components/MarkdownView.tsx");
  const nativeMod = readRel("mobile-rn/android/app/src/main/java/net/localmcp/mobile/LmcpNativeModule.kt");

  // P0-1: SOUL.md saved via PUT /api/ui/bots/:id/documents; external bots omit engine/cwd/soul; errors surface Toast
  assert.match(appStore, /\/documents`[\s\S]{0,120}method:\s*"PUT"/, "AppStore must save bot documents via PUT /documents");
  assert.match(appStore, /const \{ soul, \.\.\.rest \} = patch/, "updateLocalBot must strip soul from PATCH payload");
  assert.match(botSheets, /isExternalBot[\s\S]{0,200}defaultEngine/, "BotProfileSheet must exclude defaultEngine/defaultCwd for external bots");
  assert.match(botSheets, /onSaveDocument\(bot\.botId,\s*"SOUL\.md",\s*soul\)/, "BotProfileSheet must save SOUL.md via onSaveDocument");
  assert.match(botSheets, /showToast\(copy\.workbench\.errorGeneric,\s*"error"\)/, "BotProfileSheet must show error toast on save failure");

  // P0-2: External bot enroll must not strip default lifecycle tools with permissions: { tools: [] }
  assert.doesNotMatch(extSheets, /permissions:\s*\{\s*tools:\s*\[\s*\]\s*\}/, "ExternalBotEnrollSheet must not pass empty tools array");

  // P0-3: External contact join must pass contactType: "contact"
  assert.match(appStore, /bodyPayload\.contactType = opts\.contactType/, "joinPeerInvite must forward contactType");
  assert.match(contacts, /contactType:\s*"contact"/, "ContactsScreen must pass contactType: 'contact' when joining external contact");

  // P0-4: Public share stats must use GET /api/ui/shares (not 404 /api/ui/public-shares)
  assert.doesNotMatch(appStore, /\/api\/ui\/public-shares/, "AppStore must not call removed /api/ui/public-shares");
  assert.match(appStore, /"\/api\/ui\/shares"/, "AppStore fetchPublicShareStats must call /api/ui/shares");

  // P0-5: Host update check must unwrap flat response
  assert.match(appStore, /raw\?\.updateStatus\s*\?\?\s*\(raw\?\.currentVersion\s*\|\|\s*raw\?\.checked\s*\?\s*raw\s*:\s*null\)/, "checkHostUpdate must unwrap flat update/check response");
  assert.match(settings, /hostUpdateCheckFailedToast/, "SettingsScreen must surface host update check errors");

  // P0-6: Real execution test of diagnostics.ts secret scrubbing (Cookie, Set-Cookie, Authorization, JSON/Header secrets)
  const diagSrc = readRel("mobile-rn/src/utils/diagnostics.ts");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-diag-test-"));
  const tmpFile = path.join(tmpDir, "diagnostics.test.ts");
  try {
    const rewritten = diagSrc.replace(
      /"@localmcp\/client-core"/g,
      JSON.stringify(pathToFileURL(CLIENT_CORE_DIST).href)
    );
    fs.writeFileSync(tmpFile, rewritten, "utf8");
    const diagMod = await import(pathToFileURL(tmpFile).href);
    const sample = [
      "Cookie: sid=topsecret_cookie_1; theme=dark",
      "Set-Cookie: lmcp_sess=sess_secret_2; HttpOnly",
      "Authorization: Basic dXNlcjpwYXNz",
      "Authorization: Token tok_secret_3",
      '{"secretKey": "sk_val_4", "peerToken": "pt_val_5", "authorization": "Bearer br_val_6"}',
      "secret-key: raw_key_7",
      "x-peer-token: raw_peer_8",
      "x-localmcp-renewed-token: raw_ren_9",
    ].join("\n");
    const scrubbed = diagMod.scrubSecretsFromText(sample, 2000);
    const issueUrl = diagMod.buildReportIssueUrl(sample);
    for (const secret of [
      "topsecret_cookie_1",
      "sess_secret_2",
      "dXNlcjpwYXNz",
      "tok_secret_3",
      "sk_val_4",
      "pt_val_5",
      "br_val_6",
      "raw_key_7",
      "raw_peer_8",
      "raw_ren_9",
    ]) {
      assert.ok(!scrubbed.includes(secret), `scrubSecretsFromText leaked secret: ${secret}`);
      assert.ok(!issueUrl.includes(secret), `buildReportIssueUrl leaked secret: ${secret}`);
    }
    assert.ok(scrubbed.includes("[REDACTED]"), "scrubSecretsFromText must emit [REDACTED] placeholders");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // P1-1: Bootstrap top-level runtime preferences & globalPolicy
  assert.match(appStore, /payload\.runningSendMode\s*\?\?\s*prefs\.runningSendMode/, "applyBootData must read top-level runningSendMode");
  assert.match(appStore, /payload\.globalPolicy/, "applyBootData must hydrate globalPolicy");

  // P1-2: 24 Bot templates fallback to line/watches/does/reports
  assert.match(botSheets, /tpl\.description\s*\|\|\s*tpl\.line/, "BotTemplatesSheet must fallback description to line");
  assert.match(botSheets, /initialTemplate\.watches[\s\S]{0,60}initialTemplate\.does[\s\S]{0,60}initialTemplate\.reports/, "BotCreateSheet must build soul fallback from template fields");

  // P1-3: Strict URL check without RN URL polyfill, dataModel/context/userMessage in event draft, and StepDetailSheet fallback
  assert.doesNotMatch(a2ui, /\bnew URL\(/, "A2uiCardView must not rely on buggy RN URL polyfill");
  assert.match(a2ui, /export function hasValidA2uiSurface/, "A2uiCardView must export hasValidA2uiSurface");
  assert.match(a2ui, /actionObj\.event\.userMessage/, "A2uiCardView event draft must include userMessage");
  assert.match(cards, /hasValidA2uiSurface\(outputStr\)/, "StepDetailSheet must verify valid surface before hiding raw text");
  assert.match(cards, /onFillDraft=\{onFillDraft\}/, "StepDetailSheet must forward onFillDraft to A2uiCardView");

  // P1-4: Native avatar thread safety, downsampling, Throwable catch, and KeepAlive preservation
  assert.match(nativeMod, /avatarPickLock/, "LmcpNativeModule must synchronize avatar pick state");
  assert.match(nativeMod, /@Volatile[\s\S]{0,80}pendingAvatarPromise/, "pendingAvatarPromise must be @Volatile");
  assert.match(nativeMod, /inJustDecodeBounds\s*=\s*true/, "encodeAndUploadAvatar must pre-measure bounds before decode");
  assert.match(nativeMod, /inSampleSize\s*=\s*sampleSize/, "encodeAndUploadAvatar must downsample large bitmaps");
  assert.match(nativeMod, /catch\s*\(err:\s*Throwable\)/, "encodeAndUploadAvatar must catch Throwable");
  assert.match(nativeMod, /KeepAliveService\.start\(reactContext,\s*statusText,\s*startNode\s*=\s*false\)/, "Disabling This Phone must keep paired desktop KeepAlive alive");

  // P1-5: Protocol-relative URL block, carousel depth cap, localized labels
  assert.match(md, /clean\.startsWith\("\/\/"\)/, "MarkdownView must reject protocol-relative image URLs");
  assert.match(md, /MAX_CAROUSEL_DEPTH/, "MarkdownView must cap nested carousel depth");
  assert.doesNotMatch(settings, /\?\s*"SET"\s*:/, "SettingsScreen must not hardcode SET");
  assert.doesNotMatch(settings, /`Host v\$\{/, "SettingsScreen must not hardcode Host v");

  // P1-6: ChatScreen permIsFullAuto and PermModeSheet use permTargetEngine
  assert.match(chat, /isFullAutoPermMode\(permState\.mode,\s*permTargetEngine\)/, "permIsFullAuto must use permTargetEngine");
  assert.match(chat, /<PermModeSheet[\s\S]{0,120}engine=\{permTargetEngine\}/, "PermModeSheet must use permTargetEngine");

  // P1-7: routePref persistence, pending ask empty status + sheet, and maskHost stripping query/hash
  assert.match(connect, /\.replace\(\/\[\?#\]\.\*\$\/,\s*""\)/, "ConnectScreen maskHost must strip query and hash");
  assert.match(appStore, /lmcp_rn_route_pref_v1/, "AppStore must restore persisted routePref");
  assert.match(appStore, /setRoutePreference\(patch\.routePref\)/, "AppStore must persist routePref changes");
  assert.match(settings, /!q\.status\s*\|\|\s*q\.status === "pending"/, "SettingsScreen must treat empty ask status as pending");
  assert.match(settings, /<PendingQuestionsSheet/, "SettingsScreen automation view must open PendingQuestionsSheet");
});
