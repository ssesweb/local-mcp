import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const rnRoot = path.join(repoRoot, "mobile-rn");
const clientCoreDist = path.join(repoRoot, "packages", "client-core", "dist", "index.js");

function ensureClientCoreBuilt() {
  if (!fs.existsSync(clientCoreDist)) {
    execFileSync(process.execPath, [path.join(repoRoot, "packages", "client-core", "scripts", "build.mjs")], {
      cwd: repoRoot,
      stdio: "inherit",
    });
  }
}

test("mobile-rn passes check-rn-i18n.mjs across RN source and offline workspace assets", () => {
  ensureClientCoreBuilt();
  const output = execFileSync(process.execPath, [path.join(rnRoot, "scripts", "check-rn-i18n.mjs")], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.match(output, /\[rn-i18n-gate\] PASS/);
});

test("mobile-rn Gradle config preserves OTA identity, arm64 default, fail-closed signing, and unconditional jniLibs", () => {
  const appGradle = fs.readFileSync(path.join(rnRoot, "android", "app", "build.gradle"), "utf8");
  const gradleProps = fs.readFileSync(path.join(rnRoot, "android", "gradle.properties"), "utf8");
  const manifest = fs.readFileSync(path.join(rnRoot, "android", "app", "src", "main", "AndroidManifest.xml"), "utf8");

  assert.match(appGradle, /applicationId\s+"net\.localmcp\.mobile"/);
  assert.match(appGradle, /605034/);
  assert.match(appGradle, /ANDROID_KEYSTORE_PATH/);
  assert.match(appGradle, /verifyReleaseSigningConfig/);
  assert.match(appGradle, /lmcpAllowDebugReleaseSigning/);
  assert.match(appGradle, /syncSharedAndroidNative/);
  assert.match(appGradle, /\.\.\/\.\.\/\.\.\/android\/app\/src\/main\/java/);
  assert.match(appGradle, /useLegacyPackaging\s*=\s*true/);
  assert.doesNotMatch(appGradle, /if\s*\(sharedJniLibsDir\.exists\(\)\)/);
  assert.match(gradleProps, /^newArchEnabled=true$/m);
  assert.match(gradleProps, /^hermesEnabled=true$/m);
  assert.match(gradleProps, /^reactNativeArchitectures=arm64-v8a$/m);
  assert.doesNotMatch(manifest, /io\.flutter\.embedding/);
  assert.match(manifest, /android:name="\.MainApplication"/);
  assert.match(manifest, /REQUEST_IGNORE_BATTERY_OPTIMIZATIONS/);
});

test("mobile-rn enforces real backend protocol and native security invariants (P0-1..P0-8, P1)", () => {
  const javaDir = path.join(rnRoot, "android", "app", "src", "main", "java", "net", "localmcp", "mobile");
  const wsHost = fs.readFileSync(path.join(javaDir, "LmcpWorkspaceHost.kt"), "utf8");
  const nativeMod = fs.readFileSync(path.join(javaDir, "LmcpNativeModule.kt"), "utf8");
  const videoMgr = fs.readFileSync(path.join(javaDir, "LmcpVideoViewManager.kt"), "utf8");
  const wsJs = fs.readFileSync(path.join(rnRoot, "android", "app", "src", "main", "assets", "workspace", "workspace-drawer.js"), "utf8");
  const wsHtml = fs.readFileSync(path.join(rnRoot, "android", "app", "src", "main", "assets", "workspace", "workspace-drawer.html"), "utf8");
  const appStore = fs.readFileSync(path.join(rnRoot, "src", "state", "AppStore.tsx"), "utf8");
  const messages = fs.readFileSync(path.join(rnRoot, "src", "screens", "MessagesScreen.tsx"), "utf8");
  const chat = fs.readFileSync(path.join(rnRoot, "src", "screens", "ChatScreen.tsx"), "utf8");
  const drawer = fs.readFileSync(path.join(rnRoot, "src", "components", "WorkspaceDrawer.tsx"), "utf8");
  const connect = fs.readFileSync(path.join(rnRoot, "src", "screens", "ConnectScreen.tsx"), "utf8");
  const rootApp = fs.readFileSync(path.join(rnRoot, "src", "App.tsx"), "utf8");

  // P0-1: Real client header, prompt field, login key/serverName, bot composite routing
  assert.match(appStore, /clientName:\s*"mobile-rn"/);
  assert.doesNotMatch(appStore, /android-rn/);
  assert.match(appStore, /\bprompt:\s*clean/);
  assert.match(appStore, /body:\s*JSON\.stringify\(\{\s*key:\s*token\s*\}\)/);
  assert.match(appStore, /serverName/);
  assert.match(appStore, /\/api\/ui\/bots\/\$\{encodeURIComponent\(botId\)\}\/session/);
  assert.match(wsHost, /"X-LocalMCP-Client",\s*"mobile-rn"/);
  assert.match(nativeMod, /"X-LocalMCP-Client",\s*"mobile-rn"/);

  // P0-2: Upload sandbox, binary chunk protocol, frontend upload wiring
  assert.match(nativeMod, /canonicalFile/);
  assert.match(nativeMod, /ERR_FORBIDDEN_PATH/);
  assert.match(nativeMod, /put\("mimeType",/);
  assert.match(nativeMod, /put\("totalSize",/);
  assert.match(nativeMod, /application\/octet-stream/);
  assert.match(nativeMod, /x-upload-id/);
  assert.match(nativeMod, /x-chunk-index/);
  assert.match(chat, /uploadFileChunked/);

  // P0-3: Real shell chunks & commit detail envelope
  assert.match(wsJs, /res\.data\.chunks/);
  assert.match(wsJs, /latestSeq/);
  assert.match(wsJs, /res\.data\.commit/);

  // P0-4: ExoPlayer no-redirect data source & lifecycle cleanup
  assert.match(videoMgr, /SameOriginNoRedirectDataSource/);
  assert.match(videoMgr, /instanceFollowRedirects\s*=\s*false/);
  assert.match(videoMgr, /LifecycleEventListener/);
  assert.match(videoMgr, /onDetachedFromWindow/);
  assert.match(videoMgr, /peerToken\.hashCode\(\)/);

  // P0-5: Offline WebView strict asset intercept, exact allowlist, JSONObject.quote
  assert.match(wsHost, /ALLOWED_WORKSPACE_PATHS/);
  assert.doesNotMatch(wsHost, /env-secret/);
  assert.doesNotMatch(wsHost, /html-preview/);
  assert.match(wsHost, /uri\.scheme\.equals\("https"/);
  assert.match(wsHost, /JSONObject\.quote/);
  assert.match(wsHost, /403,\s*"Forbidden"/);
  assert.match(wsHtml, /Content-Security-Policy/);
  assert.match(wsHtml, /connect-src 'none'/);

  // P0-6: Home projects mode, globalPinnedSection, server ?q= search
  assert.match(messages, /model\.mode === "projects"/);
  assert.match(messages, /model\.globalPinnedSection/);
  assert.match(messages, /serverSearchActive/);

  // P0-7: Needs full catchup, clearWorkspaceSession, non-empty deps on event listener effect
  assert.match(appStore, /needsFullCatchup/);
  assert.match(appStore, /clearWorkspaceSession/);
  assert.match(appStore, /coalescer\.dispose\(\)/);

  // P0-8: Tiered hardware BackHandler
  assert.match(drawer, /BackHandler/);
  assert.match(chat, /BackHandler/);
  assert.match(rootApp, /BackHandler/);

  // P1: No plaintext token mirror & no LINK ACTIVE in ConnectScreen
  assert.match(nativeMod, /stripSecretsFromDevicesJson/);
  assert.match(nativeMod, /preserveExistingMeta/);
  assert.doesNotMatch(connect, /copy\.connection\.connected/);
});

test("mobile-rn Round 3 closure invariants (P0-1..P0-2, P1-1..P1-8, P2)", () => {
  const javaDir = path.join(rnRoot, "android", "app", "src", "main", "java", "net", "localmcp", "mobile");
  const wsHost = fs.readFileSync(path.join(javaDir, "LmcpWorkspaceHost.kt"), "utf8");
  const nativeMod = fs.readFileSync(path.join(javaDir, "LmcpNativeModule.kt"), "utf8");
  const videoMgr = fs.readFileSync(path.join(javaDir, "LmcpVideoViewManager.kt"), "utf8");
  const wsJs = fs.readFileSync(path.join(rnRoot, "android", "app", "src", "main", "assets", "workspace", "workspace-drawer.js"), "utf8");
  const wsCss = fs.readFileSync(path.join(rnRoot, "android", "app", "src", "main", "assets", "workspace", "workspace-drawer.css"), "utf8");
  const appStore = fs.readFileSync(path.join(rnRoot, "src", "state", "AppStore.tsx"), "utf8");
  const chat = fs.readFileSync(path.join(rnRoot, "src", "screens", "ChatScreen.tsx"), "utf8");
  const connect = fs.readFileSync(path.join(rnRoot, "src", "screens", "ConnectScreen.tsx"), "utf8");
  const connectGate = fs.readFileSync(path.join(rnRoot, "src", "screens", "ConnectGateScreen.tsx"), "utf8");
  const contacts = fs.readFileSync(path.join(rnRoot, "src", "screens", "ContactsScreen.tsx"), "utf8");
  const messages = fs.readFileSync(path.join(rnRoot, "src", "screens", "MessagesScreen.tsx"), "utf8");
  const rootApp = fs.readFileSync(path.join(rnRoot, "src", "App.tsx"), "utf8");
  const bridge = fs.readFileSync(path.join(rnRoot, "src", "native", "bridge.ts"), "utf8");
  const videoModal = fs.readFileSync(path.join(rnRoot, "src", "components", "VideoPlayerModal.tsx"), "utf8");
  const zhFlutter = JSON.parse(fs.readFileSync(path.join(repoRoot, "mobile", "assets", "i18n", "zh.json"), "utf8"));

  // P0-1: Flutter 9-locale copy mirror stays synchronized
  assert.ok(zhFlutter.workbench && zhFlutter.workbench.filesKindFolder, "zh.json must include filesKindFolder");
  assert.ok(zhFlutter.workbench && zhFlutter.workbench.diffUntracked, "zh.json must include diffUntracked");

  // P0-2: applySessionDeltaPure runs outside setActiveDetail updater & keeps remainingOptimistic
  assert.match(appStore, /activeDetailRef\.current/);
  assert.match(appStore, /applied\.remainingOptimistic/);
  assert.doesNotMatch(appStore, /let needsCatchup = false;/);

  // P1-1: Consistent Uri/URL authority validation & pre-trim control-char check
  assert.match(wsHost, /isSafeHttpUrlWithConsistentAuthority/);
  assert.match(wsHost, /java\.net\.URL/);
  assert.match(wsHost, /rawPathname != decodedPath/);
  assert.match(videoMgr, /isSafeHttpUrlWithConsistentAuthority/);

  // P1-2: No DownloadManager; manual HttpURLConnection with no redirects and x-peer-token
  assert.doesNotMatch(nativeMod, /DownloadManager/);
  assert.match(nativeMod, /instanceFollowRedirects\s*=\s*false/);
  assert.match(nativeMod, /MediaStore\.Downloads/);
  assert.match(nativeMod, /isSafeHttpUrlWithConsistentAuthority/);
  assert.match(bridge, /downloadToDownloads\([^)]*peerToken/);
  assert.match(videoModal, /creds\.peer/);
  assert.match(chat, /LmcpBridge\.downloadToDownloads\([^)]*creds\.peer[^)]*\)\.then\(\(ok\)/);

  // P1-3 & P1-4: Single onNewIntent entry & volatile initialIntentConsumed guard
  assert.doesNotMatch(nativeMod, /override fun onNewIntent[\s\S]{0,200}captureLaunchIntent/);
  assert.match(nativeMod, /@Volatile[\s\S]{0,80}initialIntentConsumed/);

  // P1-5: Real backend permission/models/quota/process_group/botShare fields
  assert.match(appStore, /Boolean\(d\.available \?\? d\.supported\)/);
  assert.match(appStore, /payload\.modelsByEngine/);
  assert.match(appStore, /remainingFraction/);
  assert.match(appStore, /item\.groups/);
  assert.match(appStore, /item\.tiers/);
  assert.match(appStore, /item\.providers/);
  assert.match(appStore, /shareDeliveries/);
  assert.match(chat, /permMode:/);
  assert.match(chat, /handoffCandidates/);
  assert.match(chat, /parseExternalBotShareEnvelope/);
  assert.match(chat, /latestSummary/);

  // P1-6 & final review P1-A/P1-B: Reject non-401 login failures, dynamic SSE token read,
  // no WS/SSE tear-down on token renewal, preserve session subscription, strict bot sessionPending check
  assert.match(appStore, /activeDeviceRef\.current\?\.token/);
  assert.match(appStore, /live\.start\(selectedSessionRef\.current \? \{ sessionId: selectedSessionRef\.current \} : \{\}\)/);
  assert.match(appStore, /const bodyOk = res\.ok && res\.data\?\.ok !== false;/);
  assert.match(appStore, /bodyOk && res\.data\?\.sessionPending === true/);
  const connectEffectMatch = appStore.match(/wireDeviceClient\(activeDevice\);[\s\S]{0,300}\}, \[([\s\S]*?)\]\);/);
  assert.ok(connectEffectMatch, "connect useEffect deps must be present");
  assert.doesNotMatch(connectEffectMatch[1], /activeDevice\?\.token/);
  assert.doesNotMatch(connectEffectMatch[1], /activeDevice\?\.peerToken/);
  assert.match(appStore, /setReconnectEpoch\(\(n\) => n \+ 1\)/);
  assert.match(appStore, /setLastRttMs\(null\)/);

  // P1-7 & final review P1-C: Close active session on authBanner/deepLink, prefill pair/bot-share, auth Image headers
  assert.match(rootApp, /closeActiveSession\(\);\s*setActiveTab\("connect"\)/);
  assert.match(connect, /pendingDeepLinkPair/);
  assert.match(connectGate, /pendingDeepLinkPair/);
  assert.match(connectGate, /consumePendingDeepLinkPair/);
  assert.match(contacts, /pendingDeepLinkBotShare/);
  assert.match(chat, /buildSameOriginImageSource/);
  assert.match(chat, /attachments:/);

  // P1-8: Localized offline badge instead of CLOSED & interpolated workspace toasts
  assert.doesNotMatch(connect, /liveMode\.toUpperCase\(\)/);
  assert.match(connect, /copy\.workbench\.rttOffline/);
  assert.match(bridge, /filesCreatedFileToast/);
  assert.match(bridge, /filesCreatedFolderToast/);
  assert.match(wsJs, /\.replace\("\{name\}",\s*name\)/);
  assert.match(wsJs, /\.replace\("\{count\}",\s*"1"\)/);

  // P2 & final polish: Search race guard, composite linkedBot, visible diff scrollbar,
  // shared pendingIntentLock, and loadFiles before showBanner
  assert.match(messages, /serverSearchQuery === searchQuery\.trim\(\)/);
  assert.match(wsCss, /scrollbar-width:\s*thin/);
  assert.match(nativeMod, /while\s*\(offset < chunkSize\)/);
  assert.match(nativeMod, /private val pendingIntentLock = Any\(\)/);
  assert.match(nativeMod, /fun getInitialIntentPayload[\s\S]{0,120}synchronized\(pendingIntentLock\)/);
  assert.match(nativeMod, /shareExecutor\.execute[\s\S]{0,1200}synchronized\(pendingIntentLock\)/);
  assert.match(wsJs, /await loadFiles\(state\.cwd, state\.sub\);\s*showBanner\(createdMsg, "ok"\);/);
  assert.match(wsJs, /await loadFiles\(state\.cwd, state\.sub\);\s*showBanner\(tr\("deleted"\)\.replace\("\{count\}", "1"\), "ok"\);/);
});

test("root 0.3.0 lock, 9 runtime deps, and Flutter mobile/ remain intact during Phase 2", () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const rootVer = JSON.parse(fs.readFileSync(path.join(repoRoot, "version.json"), "utf8"));
  assert.equal(rootPkg.version, "0.3.0");
  assert.equal(rootVer.version, "0.3.0");
  assert.equal(Object.keys(rootPkg.dependencies || {}).length, 9);
  assert.ok(!rootPkg.workspaces.includes("mobile-rn"), "mobile-rn must stay outside root workspaces");
  assert.ok(fs.existsSync(path.join(repoRoot, "mobile", "pubspec.yaml")), "Flutter mobile/ must stay intact until Phase 4");
});

test("Phase 3 RN CI workflow and preview-release.yml preserve OTA signing, sidecars, and untouched legacy workflows", () => {
  const rnWf = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "mobile-rn-android.yml"), "utf8");
  const previewWf = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "preview-release.yml"), "utf8");
  const releaseWf = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "release.yml"), "utf8");
  const androidWf = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "android-apk.yml"), "utf8");
  const flutterWf = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "flutter-mobile.yml"), "utf8");
  const gradlewBuf = fs.readFileSync(path.join(rnRoot, "android", "gradlew"));

  // Independent PR/Push CI workflow
  assert.match(rnWf, /branches:\s*\[main\]/);
  assert.match(rnWf, /branches:\s*\[main, preview\]/);
  assert.match(rnWf, /"mobile-rn\/\*\*"/);
  assert.match(rnWf, /"packages\/client-core\/\*\*"/);
  assert.match(rnWf, /npm run client-core:build/);
  assert.match(rnWf, /node mobile-rn\/scripts\/check-rn-i18n\.mjs/);
  assert.match(rnWf, /npm --prefix mobile-rn run typecheck/);
  assert.match(rnWf, /scripts\/tests\/client-core\.test\.js scripts\/tests\/mobile-rn-contract\.test\.js/);
  assert.match(rnWf, /node scripts\/build-android-node-sidecars\.mjs/);
  assert.match(rnWf, /:app:verifyReleaseSigningConfig/);
  assert.match(rnWf, /:app:assembleRelease -PreactNativeArchitectures=arm64-v8a/);
  assert.match(rnWf, /100 \* 1024 \* 1024/);
  assert.equal(rnWf.includes('printf \'%s\\n\' "${APK_ENTRIES}" | grep -q'), false);
  assert.match(rnWf, /APK_ENTRIES_FILE="\$\{RUNNER_TEMP\}\/apk-entries\.txt"/);
  assert.match(rnWf, /unzip -l "\$\{OUT_APK\}" > "\$\{APK_ENTRIES_FILE\}"/);
  assert.match(rnWf, /grep -q "lib\/arm64-v8a\/\$\{SO\}\$" "\$\{APK_ENTRIES_FILE\}"/);
  assert.match(rnWf, /liblocalmcp-node\.so libtsfunnel\.so libcloudflared\.so libfrpc\.so/);
  assert.match(rnWf, /assets\/index\.android\.bundle/);
  assert.match(rnWf, /assets\/workspace\/workspace-drawer\.html/);
  assert.match(rnWf, /ANDROID_APP_SHA256_CERT_FINGERPRINTS/);
  assert.match(rnWf, /rm -f "\$\{RUNNER_TEMP\}\/localmcp-rn-release\.jks"/);

  // Preview release channel preserves downstream contract, monotonic versionCode >= 605036 & fail-closed signing
  assert.doesNotMatch(previewWf, /subosito\/flutter-action@v2/);
  assert.match(previewWf, /name:\s*preview-android/);
  assert.match(previewWf, /LocalMCP-android-preview\.apk/);
  assert.match(previewWf, /android-version\.json/);
  assert.match(previewWf, /LOCALMCP_UPDATE_MIRRORS:\s*\$\{\{\s*vars\.LOCALMCP_UPDATE_MIRRORS\s*\}\}/);
  assert.match(previewWf, /"\$\{ANDROID_VER_CODE\}" -lt 605036/);
  assert.match(previewWf, /Missing ANDROID_KEYSTORE_BASE64 secret for non-dry-run preview release/);
  assert.match(previewWf, /"\$\{DRY_RUN\}" = "true"/);

  // Linux CI safety: gradlew has no CRLF
  assert.equal((gradlewBuf.toString("latin1").match(/\r\n/g) || []).length, 0, "gradlew must use LF endings");

  // Legacy workflows stay intact during Phase 3
  assert.match(releaseWf, /ANDROID_UPDATE_CHANNEL=stable/);
  assert.match(androidWf, /sync-android-assets\.mjs/);
  assert.match(flutterWf, /subosito\/flutter-action@v2/);
});
