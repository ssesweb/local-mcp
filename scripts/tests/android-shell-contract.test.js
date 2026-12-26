import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("/assets/")) {
      return {
        shortCircuit: true,
        url: new URL(`../../src/ui/public/${specifier.slice("/assets/".length)}`, import.meta.url).href,
      };
    }
    return nextResolve(specifier, context);
  },
});
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { platformLabel } from "../../src/core/config.js";
import {
  DEVICE_ID_REGEX,
  deriveDeviceIdFromMachineId,
  getPlatformPrefix,
  isValidDeviceId,
} from "../../src/core/device-id.js";
import { classifyToolPermission } from "../../src/peers/mcp-gateway.js";
import { createUiRouter } from "../../src/ui/api.js";
import { parseMobileConnectInput } from "../../src/ui/public/mobile-connect-helpers.js";
import {
  PINNED_SIDECAR_ASSETS,
  verifySha256OrThrow,
} from "../build-android-node-sidecars.mjs";
import { syncAndroidAssets } from "../sync-android-assets.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ANDROID_ROOT = path.join(REPO_ROOT, "android");

function readRepoFile(relPath) {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

async function startAndroidTestUiServer(t, { secret = "android-preview-secret-2026" } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lmcp-android-shell-"));
  const home = path.join(dir, "home");
  const workspace = path.join(dir, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const config = createRuntimeConfig({
    cwd: workspace,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      MCP_SERVER_NAME: "Android-Preview-Host",
      LOCAL_CONTROL_ROOTS: workspace,
    },
  });
  config.state.deviceId = "dev-android-host-1";
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: workspace,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || workspace, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers: new Map(),
  });
  const uiRouter = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(dir, "ui.db"),
    imgCacheDir: path.join(dir, "img-cache"),
    attachmentsDir: path.join(dir, "attachments"),
  });

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await uiRouter.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  srv.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (!uiRouter.handleUpgrade(req, socket, head, url)) {
      socket.destroy();
    }
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    try {
      uiRouter.close();
    } catch {}
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  const port = srv.address().port;
  return { port, origin: `http://127.0.0.1:${port}`, secret };
}

function rawWsUpgrade(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("WebSocket upgrade timed out"));
    }, 5000);
    sock.on("connect", () => {
      const wsKey = randomBytes(16).toString("base64");
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`${k}: ${v}`);
      }
      sock.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const sep = buf.indexOf("\r\n\r\n");
      if (sep >= 0) {
        clearTimeout(timer);
        const headText = buf.slice(0, sep);
        const m = headText.match(/^HTTP\/1\.1\s+(\d{3})/);
        sock.destroy();
        resolve({ statusCode: m ? Number(m[1]) : 0, headText });
      }
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

test("Android manifest, network security config, and Gradle build satisfy ultra-thin native shell contract", () => {
  const manifest = readRepoFile("android/app/src/main/AndroidManifest.xml");
  assert.match(manifest, /android:scheme="localmcp"/);
  assert.match(manifest, /android\.intent\.category\.BROWSABLE/);
  assert.match(manifest, /android:networkSecurityConfig="@xml\/network_security_config"/);
  assert.match(manifest, /android:windowSoftInputMode="adjustResize"/);
  assert.match(manifest, /android\.permission\.INTERNET/);
  assert.match(manifest, /android\.permission\.CHANGE_WIFI_MULTICAST_STATE/);
  assert.match(manifest, /android\.permission\.CAMERA/);
  assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/);
  assert.match(manifest, /QrScannerActivity/);

  // Android 12+ App Links isolation: autoVerify="true" filter must ONLY carry official domains hosting assetlinks.json
  const autoVerifyFilters = manifest.match(/<intent-filter\s+android:autoVerify="true">[\s\S]*?<\/intent-filter>/g) || [];
  assert.equal(autoVerifyFilters.length, 1, "Expected exactly one autoVerify=true intent-filter");
  const officialFilter = autoVerifyFilters[0];
  assert.match(officialFilter, /android:scheme="https"/);
  assert.match(officialFilter, /android:host="localmcp\.net"/);
  assert.match(officialFilter, /android:host="\*\.localmcp\.net"/);
  assert.match(officialFilter, /android:pathPrefix="\/remote\/chat"/);
  assert.match(officialFilter, /android:pathPrefix="\/connect"/);
  for (const thirdPartyHost of ["trycloudflare.com", "ts.net", "tunnl.gg", "lhr.life", "ngrok", "loca.lt", "pinggy", "bore.pub"]) {
    assert.equal(
      officialFilter.includes(thirdPartyHost),
      false,
      `autoVerify=true intent-filter must not include third-party domain ${thirdPartyHost}`
    );
  }

  // Separate non-autoVerify HTTPS filter presets built-in & common random tunnel domains for one-tap system link opt-in
  const manifestWithoutAutoVerify = manifest.replace(officialFilter, "");
  for (const tunnelHost of [
    "*.trycloudflare.com",
    "*.tunnl.gg",
    "*.lhr.life",
    "*.localhost.run",
    "*.ts.net",
    "*.ngrok-free.app",
    "*.ngrok.app",
    "*.ngrok.io",
    "*.loca.lt",
    "*.pinggy.link",
    "*.a.free.pinggy.link",
    "*.bore.pub",
  ]) {
    assert.equal(
      manifestWithoutAutoVerify.includes(`android:host="${tunnelHost}"`),
      true,
      `Missing preset tunnel host ${tunnelHost} in non-autoVerify intent-filter`
    );
  }

  const netSec = readRepoFile("android/app/src/main/res/xml/network_security_config.xml");
  assert.match(netSec, /appassets\.androidplatform\.net/);
  assert.match(netSec, /cleartextTrafficPermitted="false"/);
  assert.match(netSec, /cleartextTrafficPermitted="true"/);

  const appGradle = readRepoFile("android/app/build.gradle.kts");
  assert.match(appGradle, /androidx\.webkit:webkit/);
  assert.match(appGradle, /isMinifyEnabled\s*=\s*true/);
  assert.match(appGradle, /isShrinkResources\s*=\s*true/);
  assert.doesNotMatch(appGradle, /flutter|react-native|mlkit|compose/i);

  assert.match(appGradle, /useLegacyPackaging\s*=\s*true/);
  assert.match(appGradle, /abiFilters\s*\+=\s*listOf\("arm64-v8a"\)/);
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE_SPECIAL_USE/);
  assert.match(manifest, /PROPERTY_SPECIAL_USE_FGS_SUBTYPE/);

  const workflow = readRepoFile(".github/workflows/android-apk.yml");
  assert.match(workflow, /branches:\s*\[preview\]/);
  assert.match(workflow, /npm run ui:web/);
  assert.match(workflow, /node scripts\/sync-android-assets\.mjs/);
  assert.match(workflow, /node scripts\/build-android-node-sidecars\.mjs/);
  assert.match(workflow, /LocalMCP-android-preview\.apk/);
  assert.match(workflow, /ANDROID_VERSION_CODE/);
  assert.match(workflow, /apksigner/);
  assert.match(workflow, /ANDROID_APP_SHA256_CERT_FINGERPRINTS/);
  assert.match(workflow, /rm -f "\$\{RUNNER_TEMP\}\/localmcp-release\.jks"/);
  assert.match(workflow, /80 \* 1024 \* 1024/);
  assert.match(workflow, /testReleaseUnitTest\s+assembleRelease/);

  const previewReleaseWf = readRepoFile(".github/workflows/preview-release.yml");
  assert.match(previewReleaseWf, /ANDROID_VERSION_CODE/);
  assert.match(previewReleaseWf, /ANDROID_APP_SHA256_CERT_FINGERPRINTS/);
  assert.match(previewReleaseWf, /rm -f "\$\{RUNNER_TEMP\}\/localmcp-release\.jks"/);
  assert.match(previewReleaseWf, /testReleaseUnitTest\s+assembleRelease/);
  assert.match(previewReleaseWf, /sync-android-assets\.mjs --ui unified/);
  assert.match(previewReleaseWf, /npm --prefix packages\/unified-ui run typecheck/);
  assert.match(previewReleaseWf, /assets\/web\/index\.html/);
  assert.match(previewReleaseWf, /assets\/web\/connect\.html/);
  assert.match(previewReleaseWf, /80 \* 1024 \* 1024/);
  assert.match(previewReleaseWf, /liblocalmcp-node\.so/);
});

test("Kotlin native modules satisfy WebViewAssetLoader, Keystore, App Links deep routing, LAN AirDrop, back-stack and notification contracts", () => {
  const mainKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/MainActivity.kt");
  assert.match(mainKt, /WebViewAssetLoader/);
  assert.match(mainKt, /enableEdgeToEdge\(\)/);
  assert.match(mainKt, /WindowInsetsCompat\.Type\.displayCutout\(\)/);
  assert.match(mainKt, /WindowInsetsCompat\.Type\.ime\(\)/);
  assert.match(mainKt, /insets\.isVisible\(WindowInsetsCompat\.Type\.ime\(\)\)/);
  assert.match(mainKt, /view\.setPadding\(sysBars\.left,\s*sysBars\.top,\s*sysBars\.right,\s*bottomPad\)/);
  assert.match(mainKt, /safeBottomDp\s*=\s*if\s*\(imeVisible\)\s*0\s*else\s*ceil\(sysBars\.bottom\s*\/\s*density\)\.toInt\(\)/);
  assert.match(mainKt, /addOnLayoutChangeListener/);
  assert.match(mainKt, /requestApplyInsets\(rootContainer\)/);
  assert.match(mainKt, /WindowInsetsCompat\.CONSUMED/);
  assert.match(mainKt, /is-native-insets/);
  assert.match(mainKt, /nativeImeOpen/);
  assert.match(mainKt, /localmcp:insets-changed/);
  assert.match(mainKt, /--safe-top/);
  assert.match(mainKt, /--safe-bottom/);
  assert.match(mainKt, /onShowFileChooser/);
  assert.match(mainKt, /EXTRA_ALLOW_MULTIPLE/);
  assert.match(mainKt, /setDownloadListener/);
  assert.match(mainKt, /__lmcpExportBlobToNative/);
  assert.match(mainKt, /__lmcpOpenRemoteChatUrl/);
  assert.match(mainKt, /DeepLinkRouter\.parse/);
  assert.match(mainKt, /deviceStore\.findDevice/);
  assert.match(mainKt, /MediaStore\.Downloads/);
  assert.match(mainKt, /DownloadManager/);
  assert.match(mainKt, /ConnectivityManager\.NetworkCallback/);
  assert.match(mainKt, /override fun onLost\(/);
  assert.match(mainKt, /localmcp:network-changed/);
  assert.match(mainKt, /localmcp:app-resume/);
  assert.match(mainKt, /OnBackPressedCallback/);
  assert.match(mainKt, /__lmcpHandleNativeBack/);
  assert.match(mainKt, /SwipeFriendlyWebView/);
  assert.match(mainKt, /requestDisallowInterceptTouchEvent/);
  assert.match(mainKt, /const val JS_BRIDGE_NAME = "mcpMobile"/);
  assert.match(mainKt, /EndpointPolicy\.isAllowedNetworkUrl/);
  assert.match(mainKt, /WebViewMediaPolicy\.classifyNavigationUrl/);
  assert.match(mainKt, /NavigationAction\.DOWNLOAD_IN_APP/);
  assert.match(mainKt, /WebViewMediaPolicy\.selectTrustedAuthOrigin/);
  assert.match(mainKt, /ACTION_DOWNLOAD_COMPLETE/);
  assert.match(mainKt, /override fun onShowCustomView\(/);
  assert.match(mainKt, /override fun onHideCustomView\(/);
  assert.match(mainKt, /currentUrl\.contains\("\/remote\/chat"\)/);

  assert.match(mainKt, /override fun getDiagnosticsJson\(\): String \{\s*if \(!isTrustedLocalWebView\(\)\) return "\{\}"/);
  const mediaPolicyKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/WebViewMediaPolicy.kt");
  assert.match(mediaPolicyKt, /object WebViewMediaPolicy/);
  assert.match(mediaPolicyKt, /RFC5987_FILENAME_RE/);
  assert.match(mediaPolicyKt, /DOWNLOAD_IN_APP/);

  const deepLinkKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/DeepLinkRouter.kt");
  assert.match(deepLinkKt, /object DeepLinkRouter/);
  assert.match(deepLinkKt, /hostAction == "open"/);
  assert.match(deepLinkKt, /hostAction == "session"/);
  assert.match(deepLinkKt, /EndpointPolicy\.normalizeOrigin/);

  const bridgeKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/MobileBridge.kt");
  for (const fn of [
    "getApiBaseUrl",
    "getAuthToken",
    "listDevicesJson",
    "getActiveDeviceJson",
    "saveAndConnectDevice",
    "selectDevice",
    "removeDevice",
    "onTokenRenewed",
    "startQrScan",
    "startLanDiscovery",
    "stopLanDiscovery",
    "consumePendingDeepLink",
    "consumePendingRouteJson",
    "peekPendingRouteJson",
    "setPendingRouteJson",
    "getSafeInsetsJson",
    "saveBase64Download",
    "downloadUrl",
    "syncTheme",
    "hapticTick",
    "notify",
    "getDiagnosticsJson",
  ]) {
    assert.match(bridgeKt, new RegExp(`fun\\s+${fn}\\s*\\(`), `MobileBridge missing ${fn}()`);
  }

  const storeKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/SecureDeviceStore.kt");
  assert.match(storeKt, /AndroidKeyStore/);
  assert.match(storeKt, /AES\/GCM\/NoPadding/);
  assert.match(storeKt, /updateRenewedToken/);
  assert.match(storeKt, /fun findDevice\(/);

  const lanKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/LanDiscoveryManager.kt");
  assert.match(lanKt, /DEFAULT_DISCOVERY_PORT\s*=\s*41237/);
  assert.match(lanKt, /239\.255\.87\.87/);
  assert.match(lanKt, /localmcp-airdrop/);
  assert.match(lanKt, /MulticastLock/);
  assert.match(lanKt, /DISCOVER_PROBE/);
  assert.match(lanKt, /GOODBYE/);

  const notifKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/NotificationHelper.kt");
  assert.match(notifKt, /NotificationChannel/);
  assert.match(notifKt, /localmcp_agent_tasks/);
  assert.match(notifKt, /R\.drawable\.ic_stat_localmcp/);

  const launcherBg = readRepoFile("android/app/src/main/res/drawable/ic_launcher_background.xml");
  assert.match(launcherBg, /#DFB053/i);
  assert.match(launcherBg, /<gradient\b/);
  const launcherFg = readRepoFile("android/app/src/main/res/drawable/ic_launcher_foreground.xml");
  assert.doesNotMatch(launcherFg, /M26,26h56v56h-56z/);
  assert.match(launcherFg, /#16130D/i);
  const launcherMono = readRepoFile("android/app/src/main/res/drawable/ic_launcher_monochrome.xml");
  assert.match(launcherMono, /M36,39L50,53L36,67/);
  const statIcon = readRepoFile("android/app/src/main/res/drawable/ic_stat_localmcp.xml");
  assert.match(statIcon, /#FFFFFF/i);
  const adaptiveXml = readRepoFile("android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml");
  assert.match(adaptiveXml, /ic_launcher_monochrome/);

  const connectHtml = readRepoFile("android/shell-src/connect.html");
  assert.doesNotMatch(connectHtml, /font-size\s*:\s*(?:[0-9]|1[0-2])(?:\.[0-9]+)?px/i);
  assert.match(connectHtml, /#f5f4f1/i);
  assert.match(connectHtml, /#111110/i);
  assert.match(connectHtml, /#dfb053/i);
  assert.match(connectHtml, /window\.mcpMobile/);
  assert.match(connectHtml, /startLanDiscovery/);
  assert.match(connectHtml, /stopLanDiscovery/);
  assert.match(connectHtml, /parseRemoteChatPathname/);
  assert.match(connectHtml, /setPendingRouteJson/);
  assert.match(connectHtml, /hostAction === "open"/);
});

test("sync-android-assets.mjs produces complete offline web shell payload inside android assets", async () => {
  const result = await syncAndroidAssets({ rootDir: REPO_ROOT, autoBuild: true, silent: true });
  const webDir = path.join(ANDROID_ROOT, "app", "src", "main", "assets", "web");
  assert.equal(path.resolve(result.outDir), path.resolve(webDir));

  const requiredFiles = [
    "index.html",
    "connect.html",
    ".android-assets-meta.json",
    "assets/app.js",
    "assets/workspace-kit.js",
    "assets/styles.css",
    "assets/theme-init.js",
    "assets/fonts/chakra-petch-500.woff2",
    "assets/fonts/chakra-petch-600.woff2",
    "assets/fonts/chakra-petch-700.woff2",
    "assets/icon.svg",
    "assets/favicon.png",
    "assets/favicon.ico",
    "assets/manifest.json",
  ];
  for (const rel of requiredFiles) {
    const full = path.join(webDir, rel);
    assert.equal(existsSync(full), true, `Missing synced Android web asset: ${rel}`);
    assert.ok(statSync(full).size > 0, `Empty synced Android web asset: ${rel}`);
  }

  const appJs = readFileSync(path.join(webDir, "assets", "app.js"), "utf8");
  assert.match(appJs, /onTokenRenewed/);
  assert.match(appJs, /__lmcpHandleNativeBack/);
  assert.match(appJs, /__lmcpExportBlobToNative/);
  assert.match(appJs, /localmcp:app-resume/);
  const stylesCss = readFileSync(path.join(webDir, "assets", "styles.css"), "utf8");
  assert.match(stylesCss, /--safe-top/);
  assert.match(stylesCss, /--safe-bottom/);
  const navHelpers = readRepoFile("src/ui/public/mobile-nav-helpers.js");
  assert.match(navHelpers, /ANDROID_EDGE_GUARD_PX\s*=\s*20/);
  // Relaxed from 3 MiB to 10 MiB per user decision on 2026-12-22.
  assert.ok(result.totalBytes < 10 * 1024 * 1024, `Embedded web payload unexpectedly large: ${result.totalBytes} bytes`);
});

test("Server supports Android appassets.androidplatform.net CORS, 30-day sliding Bearer renewal, and WS token auth", async (t) => {
  const { port, origin, secret } = await startAndroidTestUiServer(t);
  const appShellOrigin = "https://appassets.androidplatform.net";

  // 1. CORS preflight with Private Network Access header
  const preflight = await fetch(`${origin}/api/ui/bootstrap`, {
    method: "OPTIONS",
    headers: {
      origin: appShellOrigin,
      "access-control-request-method": "GET",
      "access-control-request-headers": "authorization,content-type",
      "access-control-request-private-network": "true",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), appShellOrigin);
  assert.equal(preflight.headers.get("access-control-allow-private-network"), "true");
  assert.match(preflight.headers.get("access-control-expose-headers") || "", /X-LocalMCP-Renewed-Token/i);

  // 2. Login from Android shell returns 30-day sliding v3 Bearer token
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: {
      origin: appShellOrigin,
      "content-type": "application/json",
    },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  assert.equal(loginBody.ok, true);
  assert.match(String(loginBody.token || ""), /^lmcp_ui_v3\./);
  assert.ok(Number(loginBody.expiresAt || 0) > Date.now() + 25 * 24 * 3600 * 1000);

  // 3. Authenticated API call with Bearer token succeeds from appassets origin
  const checkRes = await fetch(`${origin}/api/ui/session-check`, {
    headers: {
      origin: appShellOrigin,
      authorization: `Bearer ${loginBody.token}`,
    },
  });
  assert.equal(checkRes.status, 200);
  const checkBody = await checkRes.json();
  assert.equal(checkBody.authenticated, true);

  // 4. Sliding renewal triggers when legacy/aging token has < 29 days remaining
  const agingExp = Date.now() + 20 * 24 * 3600 * 1000;
  const agingSig = createHmac("sha256", `lmcp-ui-session-v2:${secret}`).update(String(agingExp)).digest("base64url");
  const agingToken = `${agingExp}.${agingSig}`;
  const renewedRes = await fetch(`${origin}/api/ui/session-check`, {
    headers: {
      origin: appShellOrigin,
      authorization: `Bearer ${agingToken}`,
    },
  });
  assert.equal(renewedRes.status, 200);
  const renewedToken = renewedRes.headers.get("x-localmcp-renewed-token") || "";
  assert.match(renewedToken, /^lmcp_ui_v3\./);
  assert.notEqual(renewedToken, agingToken);
  const renewedExp = Number(renewedRes.headers.get("x-localmcp-token-expires-at") || 0);
  assert.ok(renewedExp > agingExp + 5 * 24 * 3600 * 1000, "Renewed token must slide expiration forward to 30 days");

  // 5. WebSocket upgrade succeeds from appassets origin using secure lmcp-bearer subprotocol
  const wsOk = await rawWsUpgrade(port, "/api/ui/ws", {
    Origin: appShellOrigin,
    "Sec-WebSocket-Protocol": `lmcp-ui-v1, lmcp-bearer.${renewedToken}`,
  });
  assert.equal(wsOk.statusCode, 101);

  // 6. Untrusted cross-origin mutation remains blocked (CSRF protection intact)
  const evilRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: {
      origin: "https://evil.example",
      "content-type": "application/json",
    },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(evilRes.status, 403);

  // 7. Lightweight PWA Service Worker route served with Service-Worker-Allowed header
  const swRes = await fetch(`${origin}/sw.js`);
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get("service-worker-allowed"), "/");
  assert.match(swRes.headers.get("content-type") || "", /javascript/i);
  const swText = await swRes.text();
  assert.match(swText, /lmcp-ui-shell-v1/);
});

test("parseMobileConnectInput parses localmcp://, HTTPS chat URLs, private LAN HTTP, and blocks public HTTP", () => {
  const httpsRes = parseMobileConnectInput("https://pc.example.com/remote/chat/dev1/codex/session/s-1#k=sec-123");
  assert.equal(httpsRes.error, undefined);
  assert.equal(httpsRes.origin, "https://pc.example.com");
  assert.equal(httpsRes.deviceId, "dev1");
  assert.equal(httpsRes.engine, "codex");
  assert.equal(httpsRes.sessionId, "s-1");
  assert.equal(httpsRes.secretKey, "sec-123");

  const lanRes = parseMobileConnectInput("http://192.168.1.42:3456?key=lan-key");
  assert.equal(lanRes.error, undefined);
  assert.equal(lanRes.origin, "http://192.168.1.42:3456");
  assert.equal(lanRes.secretKey, "lan-key");

  const blockedPublic = parseMobileConnectInput("http://public.example.com:3456");
  assert.ok(blockedPublic.error);

  const deepLink = parseMobileConnectInput(
    "localmcp://open?url=" + encodeURIComponent("https://box.localmcp.net/remote/chat/dev2/claude/session/s-9") + "&token=tok-9"
  );
  assert.equal(deepLink.error, undefined);
  assert.equal(deepLink.origin, "https://box.localmcp.net");
  assert.equal(deepLink.deviceId, "dev2");
  assert.equal(deepLink.engine, "claude");
  assert.equal(deepLink.sessionId, "s-9");
  assert.equal(deepLink.token, "tok-9");
});

test("Android embedded SPA 4-tab alignment: in-SPA connect/QR/LAN/node capabilities and 6-level native back stack without reload", async (t) => {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  let pyBin = "";
  for (const bin of candidates) {
    const probe = spawnSync(
      bin,
      bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"],
      { encoding: "utf8", windowsHide: true, timeout: 15000 }
    );
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) {
      pyBin = bin;
      break;
    }
  }
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const { origin, secret } = await startAndroidTestUiServer(t);
  const pyScript = `
import json, sys
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
secret = sys.argv[2]

with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context(viewport={"width": 375, "height": 812}, locale="zh-CN")
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))

    login_res = page.request.post(
        origin + "/api/ui/login",
        data=json.dumps({"key": secret}),
        headers={"content-type": "application/json", "origin": "https://appassets.androidplatform.net"},
    )
    assert login_res.status == 200
    tok = login_res.json()["token"]

    def serve_embedded(route):
        parsed = urlparse(route.request.url)
        req_path = parsed.path or "/"
        if req_path.startswith("/api/ui/events") or req_path.startswith("/api/ui/stream"):
            route.abort()
            return
        suffix = req_path + (("?" + parsed.query) if parsed.query else "")
        headers = dict(route.request.headers)
        headers["origin"] = "https://appassets.androidplatform.net"
        if not headers.get("authorization") and (req_path.startswith("/remote/chat") or req_path.startswith("/api/")):
            headers["authorization"] = "Bearer " + tok
        resp = route.fetch(url=origin + suffix, headers=headers)
        route.fulfill(response=resp)

    ctx.route("https://appassets.androidplatform.net/**", serve_embedded)

    page.add_init_script(f"""
      window.__bridgeCalls = [];
      window.__savedDevices = [
        {{ deviceId: "dev-android-host-1", alias: "Main-PC", origin: "https://appassets.androidplatform.net", publicUrl: "https://appassets.androidplatform.net", lanCandidates: [], token: {json.dumps(tok)}, lastActiveAt: Date.now() }},
        {{ deviceId: "dev-studio-2", alias: "Studio-Mac", origin: "https://appassets.androidplatform.net", publicUrl: "https://appassets.androidplatform.net", lanCandidates: [], token: {json.dumps(tok)}, lastActiveAt: Date.now() - 1000 }}
      ];
      window.__activeId = "dev-android-host-1";
      window.mcpMobile = {{
        getPlatform: () => "android",
        getAppVersion: () => "0.3.0-preview.100",
        getAppVersionCode: () => 30100,
        getApiBaseUrl: () => "https://appassets.androidplatform.net",
        getAuthToken: () => {json.dumps(tok)},
        listDevicesJson: () => JSON.stringify(window.__savedDevices),
        getActiveDeviceJson: () => JSON.stringify(window.__savedDevices.find(d => d.deviceId === window.__activeId) || window.__savedDevices[0]),
        saveAndConnectDevice: (raw) => {{
          const rec = JSON.parse(raw);
          window.__bridgeCalls.push(["saveAndConnectDevice", rec.deviceId]);
          window.__savedDevices = [rec, ...window.__savedDevices.filter(d => d.deviceId !== rec.deviceId)];
          window.__activeId = rec.deviceId;
          return true;
        }},
        selectDevice: (id, orig) => {{
          window.__bridgeCalls.push(["selectDevice", id, orig]);
          window.__activeId = id;
          return true;
        }},
        removeDevice: (id) => {{
          window.__bridgeCalls.push(["removeDevice", id]);
          window.__savedDevices = window.__savedDevices.filter(d => d.deviceId !== id);
          return true;
        }},
        startQrScan: () => {{ window.__bridgeCalls.push(["startQrScan"]); }},
        startLanDiscovery: () => {{ window.__bridgeCalls.push(["startLanDiscovery"]); }},
        stopLanDiscovery: () => {{ window.__bridgeCalls.push(["stopLanDiscovery"]); }},
        getLanPeersJson: () => "[]",
        openConnectScreen: (r) => {{ window.__bridgeCalls.push(["openConnectScreen", r]); }},
        syncTheme: () => {{}},
        hapticTick: () => {{ window.__bridgeCalls.push(["hapticTick"]); }},
        notify: () => {{}},
        consumePendingDeepLink: () => "",
        consumePendingRouteJson: () => "",
        peekPendingRouteJson: () => "",
        setPendingRouteJson: () => {{}},
        getSafeInsetsJson: () => '{{"top":0,"bottom":0,"left":0,"right":0,"imeBottom":0}}'
      }};
    """)

    page.goto("https://appassets.androidplatform.net/remote/chat", wait_until="domcontentloaded")
    page.wait_for_selector("#mobile-bottom-nav", timeout=15000)
    page.evaluate("() => { window.__spaAliveToken = 'intact'; }")

    # 1. Verify 4 aligned tabs: messages / contacts / connect / me(Settings)
    tabs = page.evaluate("() => Array.from(document.querySelectorAll('#mobile-bottom-nav .mobile-bottom-tab')).map(b => b.dataset.mobileTab)")
    assert tabs == ["messages", "contacts", "connect", "me"], f"Unexpected mobile bottom tabs: {tabs}"

    # 2. Tap Connect tab -> auto-starts LAN discovery, opens "+ Add Computer" sheet for LAN & QR pairing
    page.click('#mobile-bottom-nav [data-mobile-tab="connect"]')
    page.wait_for_selector('[data-tab-panel="connect"] .connect-hero-card', timeout=4000)
    assert page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth") <= 1
    assert ["startLanDiscovery"] in page.evaluate("() => window.__bridgeCalls")

    page.click('[data-tab-panel="connect"] [data-action="connect-toggle-add"]')
    page.wait_for_selector('#connect-add-panel [data-action="connect-start-qr"]', timeout=3000)

    # Live LAN peer injection updates in-place without full reload
    page.evaluate("""() => {
      window.__lmcpOnLanPeersUpdated(JSON.stringify([
        { deviceId: "lan-pc-9", serverName: "Office-Rig", origin: "http://192.168.1.99:3456" }
      ]));
    }""")
    page.wait_for_selector('#connect-lan-list [data-action="connect-lan-peer"]', timeout=3000)
    assert "Office-Rig" in page.locator("#connect-lan-list").inner_text()

    # Tap Scan QR -> invokes native startQrScan WITHOUT calling openConnectScreen
    page.click('[data-action="connect-start-qr"]')
    calls_after_qr = page.evaluate("() => window.__bridgeCalls")
    assert ["startQrScan"] in calls_after_qr
    assert not any(c[0] == "openConnectScreen" for c in calls_after_qr)

    # Simulate QR result returning valid URL+key -> pairs & switches IN-PLACE with ZERO page reload!
    page.evaluate("""(sec) => {
      window.__lmcpOnQrScanned("https://appassets.androidplatform.net/remote/chat#k=" + encodeURIComponent(sec));
    }""", secret)
    page.wait_for_function("() => window.__bridgeCalls.some(c => c[0] === 'saveAndConnectDevice')", timeout=8000)
    assert page.evaluate("() => window.__spaAliveToken") == "intact", "In-SPA QR connect must NOT reload WebView"
    assert ["stopLanDiscovery"] in page.evaluate("() => window.__bridgeCalls")

    # 3. Settings clean WeChat-style groups (zero duplicate Connect row) + About feedback card (no fake legacy node card)
    page.click('#mobile-bottom-nav [data-mobile-tab="me"]')
    page.wait_for_selector('[data-tab-panel="me"] .tg-settings-list', timeout=4000)
    groups = page.evaluate("""() => document.querySelectorAll('[data-tab-panel="me"] .tg-settings-list').length""")
    assert 2 <= groups <= 3, f"Expected 2-3 WeChat-style settings groups, got {groups}"
    assert page.locator('[data-tab-panel="me"] [data-action="me-open-connect"]').count() == 0
    page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="about"]')
    page.wait_for_selector('[data-tab-panel="me"] [data-about-feedback-card="1"]', timeout=3000)
    assert page.locator('[data-tab-panel="me"] .connect-node-card').count() == 0, "Legacy fake Device Status card must be removed"
    assert page.evaluate("() => window.__lmcpHandleNativeBack()") is True
    page.wait_for_selector('[data-tab-panel="me"]:not([data-me-subview])', timeout=3000)
    page.click('#mobile-bottom-nav [data-mobile-tab="connect"]')
    page.wait_for_selector('[data-tab-panel="connect"] .connect-hero-card', timeout=3000)
    assert not any(c[0] == "openConnectScreen" for c in page.evaluate("() => window.__bridgeCalls"))

    # 4. 6-level Android hardware Back stack: me/network -> me root -> messages -> false
    page.click('[data-action="connect-open-network"]')
    page.wait_for_selector('[data-tab-panel="me"][data-me-subview="network"] .tg-settings-crumb-parent', timeout=3000)
    assert page.evaluate("() => window.__lmcpHandleNativeBack()") is True
    page.wait_for_selector('[data-tab-panel="me"]:not([data-me-subview])', timeout=3000)
    assert page.evaluate("() => window.__lmcpHandleNativeBack()") is True
    assert page.evaluate("() => document.getElementById('cockpit-shell')?.dataset.mobileTab") == "messages"
    assert page.evaluate("() => window.__lmcpHandleNativeBack()") is False

    assert len(errors) == 0, f"Console page errors: {errors}"
    browser.close()
`;
  const args = pyBin === "py" ? ["-3", "-c", pyScript, origin, secret] : ["-c", pyScript, origin, secret];
  const res = await new Promise((resolve) => {
    const child = spawn(pyBin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill(); } catch {}
    }, 60000);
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
  assert.equal(res.status, 0, `Android 4-tab E2E failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
});

test("Node protocol recognizes Android standalone deviceId prefix, label, and phone_* permission tiers", () => {
  assert.equal(getPlatformPrefix("android"), "and");
  assert.equal(platformLabel("android"), "Android");

  const andId = deriveDeviceIdFromMachineId("android-pixel-9-id", "android");
  assert.match(andId, DEVICE_ID_REGEX);
  assert.equal(isValidDeviceId(andId, "android"), true);
  assert.equal(isValidDeviceId(andId, "win32"), false);

  for (const roTool of [
    "phone_status",
    "phone_get_tree",
    "phone_find",
    "phone_screenshot",
    "phone_list_apps",
    "phone_get_notifications",
    "phone_wait",
  ]) {
    assert.equal(classifyToolPermission(roTool, {}).allowedInReadonly, true, `${roTool} should be allowed readonly`);
  }

  assert.equal(classifyToolPermission("phone_clipboard", { action: "get" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_clipboard", { action: "read" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_clipboard", { action: "set", text: "hi" }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("phone_clipboard", { action: "write", text: "hi" }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("phone_files", { action: "list" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_files", { action: "get", path: "a.txt" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_files", { action: "put", path: "a.txt" }).allowedInReadonly, false);

  // Converged 6-tool granular readonly gating
  assert.equal(classifyToolPermission("phone_inspect", {}).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_inspect", { action: "find", text: "OK" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_inspect", { action: "list_apps" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_inspect", { action: "click" }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("phone_notifications", {}).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_notifications", { action: "list" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_notifications", { action: "reply", reply_key: "k", message: "m" }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("phone_act", { action: "status" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_act", { action: "clipboard", clipboard_action: "read" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_act", { action: "clipboard", clipboard_action: "write", text: "x" }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("phone_act", { action: "files", file_action: "stat", path: "a.txt" }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_act", { action: "files", file_action: "write", path: "a.txt" }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("phone_act", { steps: [{ action: "status" }, { action: "find", text: "OK" }] }).allowedInReadonly, true);
  assert.equal(classifyToolPermission("phone_act", { steps: [{ action: "status" }, { action: "click", x: 1, y: 2 }] }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("phone_act", { steps: [{ action: "status", steps: [] }] }).allowedInReadonly, false);
  assert.equal(classifyToolPermission("phone_act", { steps: [] }).allowedInReadonly, false);

  for (const rwTool of ["phone_click", "phone_type", "phone_scroll", "phone_open_app", "phone_reply_notification"]) {
    assert.equal(classifyToolPermission(rwTool, {}).allowedInReadonly, false, `${rwTool} must be blocked readonly`);
  }
});

test("Android standalone node keeps zero-CGo Go sidecar, ignores prebuilt .so, and satisfies W^X & SPECIAL_USE", () => {
  const goMod = readRepoFile("tools/mobile-node/go.mod");
  assert.match(goMod, /module github\.com\/ssesweb\/local-mcp\/tools\/mobile-node/);
  assert.match(goMod, /golang\.org\/x\/crypto/);
  const reqMatches = goMod.match(/require\s+([^\s]+)/g) || [];
  assert.ok(reqMatches.every((r) => /golang\.org\/x\/(crypto|sys)/.test(r)), `unexpected Go deps in mobile-node: ${reqMatches}`);

  const gitignore = readRepoFile(".gitignore");
  assert.match(gitignore, /android\/app\/src\/main\/jniLibs\//);
  assert.match(gitignore, /dist-android-sidecars\//);

  const buildScript = readRepoFile("scripts/build-android-node-sidecars.mjs");
  assert.match(buildScript, /CGO_ENABLED:\s*"0"/);
  assert.match(buildScript, /GOOS:\s*"android"/);
  assert.match(buildScript, /GOARCH:\s*goarch/);
  assert.match(buildScript, /liblocalmcp-node\.so/);
  assert.match(buildScript, /libtsfunnel\.so/);
  assert.match(buildScript, /libcloudflared\.so/);
  assert.match(buildScript, /libfrpc\.so/);

  assert.match(PINNED_SIDECAR_ASSETS.cloudflared.sha256, /^[0-9a-f]{64}$/);
  assert.match(PINNED_SIDECAR_ASSETS.frpc.sha256, /^[0-9a-f]{64}$/);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-sidecar-sha-"));
  try {
    const sample = path.join(tmpDir, "sample.bin");
    writeFileSync(sample, "localmcp");
    assert.throws(() => verifySha256OrThrow(sample, "0".repeat(64), "sample"));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  const keepAlive = readRepoFile("android/app/src/main/java/net/localmcp/mobile/KeepAliveService.kt");
  assert.match(keepAlive, /FOREGROUND_SERVICE_TYPE_SPECIAL_USE/);
  assert.match(keepAlive, /START_STICKY/);
  assert.match(keepAlive, /PARTIAL_WAKE_LOCK/);
  assert.match(keepAlive, /WIFI_MODE_FULL_LOW_LATENCY/);
  assert.match(keepAlive, /BridgeService\.startStandaloneNode/);
  assert.match(keepAlive, /BridgeService\.stopStandaloneNode/);

  const rpcServer = readRepoFile("android/app/src/main/java/net/localmcp/mobile/phone/PhoneLocalRpcServer.java");
  assert.match(rpcServer, /127\.0\.0\.1/);
  assert.match(rpcServer, /x-bridge-token/);
  assert.match(rpcServer, /MessageDigest\.isEqual/);
  assert.match(rpcServer, /dispatcher\.dispatch\(/);

  const appUpdater = readRepoFile("android/app/src/main/java/net/localmcp/mobile/AppUpdater.kt");
  assert.match(appUpdater, /MAX_APK_BYTES\s*=\s*80L\s*\*\s*1024L\s*\*\s*1024L/);

  const rootNotices = readRepoFile("THIRD_PARTY_NOTICES.md");
  const docsNotices = readRepoFile("docs/THIRD_PARTY_NOTICES.md");
  assert.match(rootNotices, /x500x\/local-mcp-go/);
  assert.match(rootNotices, /Apache License 2\.0/);
  assert.match(docsNotices, /x500x\/local-mcp-go/);
});

test("tools/mobile-node Go unit tests pass when Go toolchain is installed", (t) => {
  const probe = spawnSync("go", ["version"], { encoding: "utf8", windowsHide: true });
  if (probe.status !== 0) {
    t.skip("Go toolchain is not installed in this local environment; verified in CI build-android job.");
    return;
  }
  const run = spawnSync("go", ["test", "./..."], {
    cwd: path.join(REPO_ROOT, "tools", "mobile-node"),
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(run.status, 0, `go test failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
});

test("Android standalone node enforces LAN fail-closed auth, a11y unbound status, secret gating, and device registration", async () => {
  const manager = readRepoFile("android/app/src/main/java/net/localmcp/mobile/phone/MobileNodeManager.java");
  assert.match(manager, /AccessibilityMonitor\.configured\(ctx\)/);
  assert.match(manager, /accessibilityConfigured/);
  assert.match(manager, /p\.waitFor\(1500,\s*TimeUnit\.MILLISECONDS\)/);
  assert.match(manager, /p\.destroyForcibly\(\)/);
  assert.match(manager, /redactTail\(/);
  assert.match(manager, /isLanOnlyMode\(mode\)/);
  assert.match(manager, /"0\.0\.0\.0"/);
  assert.match(manager, /rotateNodeSecret\(/);
  assert.match(manager, /getAccessibilityStatus\(/);
  assert.doesNotMatch(manager, /out\.put\("nodeSecret"/);

  const mainKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/MainActivity.kt");
  assert.match(mainKt, /override fun getAccessibilityStatus\(\): String/);
  assert.match(mainKt, /override fun getStandaloneNodeSecret\(\): String/);
  assert.match(mainKt, /override fun rotateStandaloneNodeSecret\(\): Boolean/);
  assert.match(mainKt, /override fun upsertLocalNodeDevice\(recordJson: String\): Boolean/);
  assert.match(mainKt, /if \(!isTrustedLocalWebView\(\)\) return ""/);
  assert.match(mainKt, /if \(!isTrustedLocalWebView\(\)\) return false/);
  assert.match(mainKt, /EndpointPolicy\.EMBEDDED_ASSET_HOST\.equals\(uri\.host,\s*ignoreCase = true\)/);
  assert.match(mainKt, /allowAutoActivate = false/);

  const bridgeKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/MobileBridge.kt");
  for (const sym of ["getAccessibilityStatus", "getStandaloneNodeSecret", "rotateStandaloneNodeSecret", "upsertLocalNodeDevice"]) {
    assert.match(bridgeKt, new RegExp(`fun ${sym}\\(`));
  }

  const storeKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/SecureDeviceStore.kt");
  assert.match(storeKt, /allowAutoActivate:\s*Boolean\s*=\s*true/);

  const goMain = readRepoFile("tools/mobile-node/main.go");
  assert.match(goMain, /!isLoopbackHost\(bindHost\)\s*&&\s*secretKey\s*==\s*""/);
  const goAuth = readRepoFile("tools/mobile-node/auth.go");
  assert.match(goAuth, /func isLoopbackHost\(/);

  const appJs = readRepoFile("src/ui/public/app.js");
  assert.match(appJs, /wipeStandaloneNodeSecretFromState\(\)/);
  assert.match(appJs, /refreshStandaloneNodeStatus\(\{\s*clearDraft:\s*true/);
  assert.match(appJs, /scheduleStandaloneNodePoll\(\)/);
  assert.match(appJs, /upsertLocalNodeDeviceRecord\(/);

  const { renderMobileConnectTabMarkup } = await import("../../src/ui/public/mobile-tabs-module.js");
  const baseNode = {
    enabled: true,
    running: true,
    deviceId: "and_yu79rzshytqn",
    deviceName: "LocalMCP (V2359A)",
    port: 8790,
    tunnelMode: "none",
    permission: "readwrite",
    lanUrl: "http://192.168.18.55:8790",
    mcpUrl: "",
    accessibility: false,
    accessibilityConfigured: true,
    batteryIgnored: false,
    notificationsEnabled: true,
    lastError: "",
  };
  const cardHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    standaloneNode: baseNode,
    savedDevices: [
      { deviceId: "win_host1", alias: "My PC", origin: "http://192.168.18.10:35039", platform: "windows", online: true },
      { deviceId: "and_yu79rzshytqn", alias: "V2359A", origin: "http://192.168.18.55:8790", platform: "android", online: true },
    ],
    activeDeviceId: "win_host1",
    copy: {
      nodeStateOnline: "已上线",
      nodeCopyUrlBtn: "复制",
      nodeStatusUnbound: "已开未绑定",
      nodeStatusNeedSetup: "去开启",
      nodeSecretShowBtn: "显示",
      nodeSecretRotateBtn: "重置",
    },
  });
  // LAN mode exposes copy button for real LAN URL
  assert.match(cardHtml, /data-action="node-copy-mcp-url" data-url="http:\/\/192\.168\.18\.55:8790"/);
  assert.doesNotMatch(cardHtml, /data-action="node-copy-url"/);
  assert.match(cardHtml, /已上线/);
  // Idempotent device list contains exactly one and_yu79rzshytqn entry
  const idMatches = cardHtml.match(/data-device-id="and_yu79rzshytqn"/g) || [];
  assert.equal(idMatches.length, 1);

  const subViewHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    nodeSubView: true,
    standaloneNode: baseNode,
    nodeSecretVisible: false,
    nodeSecretText: "should-not-leak-when-hidden",
    copy: {
      nodeStatusUnbound: "已开未绑定",
      nodeStatusNeedSetup: "去开启",
      nodeSecretShowBtn: "显示",
      nodeSecretRotateBtn: "重置",
    },
  });
  assert.match(subViewHtml, /已开未绑定/);
  assert.doesNotMatch(subViewHtml, /should-not-leak-when-hidden/);
  // Secrets/URLs/Node ID are consolidated into Device Detail rather than duplicated in Permissions & Status
  assert.doesNotMatch(subViewHtml, /data-action="node-toggle-secret"/);
  assert.doesNotMatch(subViewHtml, /data-action="node-copy-secret"/);
  assert.doesNotMatch(subViewHtml, /data-action="node-rotate-secret"/);

  const localDetailHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    standaloneNode: baseNode,
    savedDevices: [{ deviceId: "win_host1", alias: "My PC", origin: "http://192.168.18.10:35039", platform: "windows", online: true }],
    activeDeviceId: "win_host1",
    detailDeviceId: "and_yu79rzshytqn",
    copy: { nodeSecretRotateBtn: "重置" },
  });
  assert.doesNotMatch(localDetailHtml, /data-action="connect-switch-saved-device"/);
  assert.doesNotMatch(localDetailHtml, /data-action="connect-remove-saved-device"/);
  assert.match(localDetailHtml, /data-action="node-rotate-secret"/);
  assert.match(localDetailHtml, /data-action="node-copy-id"/);

  // Android 11+ netlink fix contract: tsfunnel registers netmon interface getter + androidbin fallback,
  // TunnelEnvHelper/MobileNodeManager pass live interfaces JSON, and UI renders localized login/error hints.
  const tsAndroidNet = readRepoFile("tools/tsfunnel/android_net_linux.go");
  assert.match(tsAndroidNet, /_ "tailscale\.com\/feature\/androidbin"/);
  assert.match(tsAndroidNet, /netmon\.RegisterInterfaceGetter\(/);
  assert.match(tsAndroidNet, /updateAndroidDefaultRoute\(/);
  assert.match(readRepoFile("tools/tsfunnel/android_net_android.go"), /UpdateLastKnownDefaultRouteInterface/);
  assert.match(readRepoFile("tools/tsfunnel/main.go"), /configureAndroidNetmon\(\)/);
  assert.match(readRepoFile("android/app/src/main/java/net/localmcp/mobile/phone/TunnelEnvHelper.java"), /collectAndroidInterfacesJson\(/);
  assert.match(manager, /LOCALMCP_ANDROID_INTERFACES_JSON/);
  assert.match(manager, /formatFriendlyError\(/);
  assert.match(readRepoFile("tools/mobile-node/tunnel.go"), /case "ready":/);

  const authHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    standaloneNode: {
      ...baseNode,
      tunnelMode: "tailscale_funnel",
      mcpUrl: "",
      lanUrl: "",
      authUrl: "https://login.tailscale.com/a/test1234",
      lastError: "",
    },
    copy: {
      nodeLoginRequired: "需要登录授权 Tailscale",
      nodeLoginBtn: "去登录",
    },
  });
  assert.match(authHtml, /需要登录授权 Tailscale/);
  assert.match(authHtml, /href="https:\/\/login\.tailscale\.com\/a\/test1234"/);

  const errHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    standaloneNode: {
      ...baseNode,
      tunnelMode: "tailscale_funnel",
      mcpUrl: "",
      lanUrl: "",
      lastError: "tsnet: route ip+net: netlinkrib: permission denied",
    },
    copy: {
      nodeNetlinkErrorHint: "系统限制了网络接口读取（netlink），请更新到最新版 App 或切换其他隧道模式",
    },
  });
  assert.match(errHtml, /系统限制了网络接口读取（netlink）/);
  assert.doesNotMatch(errHtml, /netlinkrib: permission denied/);
});

test("Android storage permission, phone_files jail, and mobile one-click copy URL contracts", async () => {
  const manifest = readRepoFile("android/app/src/main/AndroidManifest.xml");
  assert.match(manifest, /android\.permission\.MANAGE_EXTERNAL_STORAGE/);
  assert.match(manifest, /android:name="android\.permission\.READ_EXTERNAL_STORAGE"[\s\S]*?android:maxSdkVersion="32"/);
  assert.match(manifest, /android:name="android\.permission\.WRITE_EXTERNAL_STORAGE"[\s\S]*?android:maxSdkVersion="29"/);

  const manager = readRepoFile("android/app/src/main/java/net/localmcp/mobile/phone/MobileNodeManager.java");
  assert.match(manager, /Environment\.isExternalStorageManager\(\)/);
  assert.match(manager, /ContextCompat\.checkSelfPermission\(ctx,\s*Manifest\.permission\.READ_EXTERNAL_STORAGE\)/);
  assert.match(manager, /out\.put\("storageGranted",\s*isStoragePermissionGranted\(ctx\)\)/);

  const mainKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/MainActivity.kt");
  assert.match(mainKt, /if \(key == "storage"\)/);
  assert.match(mainKt, /ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION/);
  assert.match(mainKt, /ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION/);
  assert.match(mainKt, /ACTION_APPLICATION_DETAILS_SETTINGS/);
  assert.match(mainKt, /storagePermLauncher\.launch\(perms\)/);

  const phoneFiles = readRepoFile("android/app/src/main/java/net/localmcp/mobile/phone/PhoneFiles.java");
  assert.match(phoneFiles, /STORAGE_PERMISSION_REQUIRED/);
  assert.match(phoneFiles, /READONLY_MODE/);
  assert.match(phoneFiles, /Environment\.getExternalStorageDirectory\(\)/);
  assert.match(phoneFiles, /FileTransferStore\.shared\(\)/);
  assert.match(phoneFiles, /FileRules\.resolveJailedFile\(/);
  assert.match(phoneFiles, /FileRules\.resolveJailedEntryForDelete\(/);
  assert.match(phoneFiles, /FileRules\.MAX_READ_BYTES/);
  assert.match(phoneFiles, /"truncated"/);

  const rpcDispatcher = readRepoFile("android/app/src/main/java/net/localmcp/mobile/phone/RpcDispatcher.java");
  assert.match(rpcDispatcher, /FileRules\.isReadOnlyOp\(/);

  const goMcp = readRepoFile("tools/mobile-node/mcp_server.go");
  assert.match(goMcp, /op == "list" \|\| op == "get" \|\| op == "read" \|\| op == "stat"/);
  assert.match(goMcp, /"location":/);
  assert.match(goMcp, /"max_bytes":/);

  for (const allowedOp of ["list", "get", "read", "stat"]) {
    assert.equal(classifyToolPermission("phone_files", { action: allowedOp }).allowedInReadonly, true);
  }
  for (const blockedOp of ["write", "put", "mkdir", "delete", "copy"]) {
    assert.equal(classifyToolPermission("phone_files", { action: blockedOp }).allowedInReadonly, false);
  }

  // Test readAndroidNodeCapabilities JSON and legacy string parsing
  const { readAndroidNodeCapabilities, readStandaloneNodeStatus } = await import("../../src/ui/public/mobile-bridge.js");
  const prevWindow = globalThis.window;
  try {
    globalThis.window = {
      mcpMobile: {
        getAccessibilityStatus: () => JSON.stringify({ status: "ready", accessibility: "ready", storageGranted: true }),
        getStandaloneNodeStatusJson: () => JSON.stringify({ running: true, enabled: true, storageGranted: true }),
      },
    };
    assert.equal(readAndroidNodeCapabilities().accessibility, true);
    assert.equal(readAndroidNodeCapabilities().storageGranted, true);
    assert.equal(readStandaloneNodeStatus().storageGranted, true);

    globalThis.window = {
      mcpMobile: {
        getAccessibilityStatus: () => "unbound",
        getStandaloneNodeStatusJson: () => JSON.stringify({ running: true, enabled: true, storageGranted: false }),
      },
    };
    assert.equal(readAndroidNodeCapabilities().accessibility, false);
    assert.equal(readAndroidNodeCapabilities().storageGranted, false);
    assert.equal(readStandaloneNodeStatus().storageGranted, false);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }

  // UI assertions: storage row, attention dot, Android gold copy button, non-Android hero copy button
  const { renderMobileConnectTabMarkup } = await import("../../src/ui/public/mobile-tabs-module.js");
  const okNode = {
    enabled: true,
    running: true,
    deviceId: "and_test123456",
    deviceName: "LocalMCP (Test)",
    port: 8790,
    tunnelMode: "none",
    permission: "readwrite",
    lanUrl: "http://192.168.18.55:8790",
    mcpUrl: "",
    accessibility: true,
    accessibilityConfigured: true,
    batteryIgnored: true,
    notificationsEnabled: true,
    storageGranted: true,
    lastError: "",
  };
  const missingStorageHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    standaloneNode: { ...okNode, storageGranted: false },
    copy: {
      nodeCopyMcpUrlBtn: "复制连接地址",
      nodeCopyUrlBtn: "复制",
      nodeStorageLabel: "所有文件访问",
      nodeStatusOn: "已开启",
      nodeStatusNeedSetup: "去开启",
    },
  });
  assert.match(missingStorageHtml, /data-action="node-copy-mcp-url" data-url="http:\/\/192\.168\.18\.55:8790"/);
  assert.doesNotMatch(missingStorageHtml, /data-action="node-copy-url"/);
  assert.match(missingStorageHtml, /class="connect-node-link-meta">\s*<span class="status-dot tone-gold"/);

  const allOkHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    standaloneNode: okNode,
  });
  assert.doesNotMatch(allOkHtml, /class="connect-node-link-meta">\s*<span class="status-dot tone-gold"/);

  const subViewStorageHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    nodeSubView: true,
    standaloneNode: { ...okNode, storageGranted: false },
    copy: {
      nodeStorageLabel: "所有文件访问",
      nodeStatusOn: "已开启",
      nodeStatusNeedSetup: "去开启",
    },
  });
  assert.match(subViewStorageHtml, /data-setting="storage"/);
  assert.match(subViewStorageHtml, /所有文件访问/);

  const webHeroHtml = renderMobileConnectTabMarkup({
    isAndroid: false,
    activeDeviceId: "win_host_1",
    serverName: "Office PC",
    activeOrigin: "https://office.example",
    copy: {
      nodeCopyMcpUrlBtn: "Copy Connection URL",
      connectAddComputerBtn: "Add Device",
      connectNetworkBtn: "Network",
    },
  });
  assert.match(webHeroHtml, /data-action="connect-copy-active-url" data-device-id="win_host_1"/);
  assert.doesNotMatch(webHeroHtml, /data-action="connect-copy-device-url"/);

  const appJs = readRepoFile("src/ui/public/app.js");
  assert.match(appJs, /if \(action === "node-copy-mcp-url"\)/);
  assert.match(appJs, /encodeURIComponent\(secret\)/);
  assert.match(appJs, /action === "connect-copy-active-url"/);
});

test("FileRules.java enforces canonical-path jail, symlink checks, readonly ops, and size caps", (t) => {
  const probe = spawnSync("javac", ["-version"], { encoding: "utf8", windowsHide: true });
  if (probe.status !== 0) {
    t.skip("javac is not installed in this environment.");
    return;
  }
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-filerules-"));
  try {
    const pkgDir = path.join(tmpDir, "net", "localmcp", "mobile", "phone");
    mkdirSync(pkgDir, { recursive: true });
    const harnessPath = path.join(pkgDir, "FileRulesHarness.java");
    writeFileSync(harnessPath, `package net.localmcp.mobile.phone;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
public class FileRulesHarness {
    private static void mustThrow(Runnable r, String label) {
        try {
            r.run();
            throw new AssertionError("Expected exception for " + label);
        } catch (RuntimeException expected) {}
    }
    private static void assertEq(Object a, Object b, String label) {
        if (!java.util.Objects.equals(a, b)) {
            throw new AssertionError(label + ": expected " + a + " got " + b);
        }
    }
    public static void main(String[] args) throws Exception {
        assertEq("inbox", FileRules.normalizeLocation(""), "empty location");
        assertEq("inbox", FileRules.normalizeLocation("transfer"), "transfer location");
        assertEq("storage", FileRules.normalizeLocation("storage"), "storage location");
        assertEq("storage", FileRules.normalizeLocation("sdcard"), "sdcard location");
        mustThrow(() -> FileRules.normalizeLocation("system"), "bad location");

        assertEq(true, FileRules.isReadOnlyOp("list"), "ro list");
        assertEq(true, FileRules.isReadOnlyOp("get"), "ro get");
        assertEq(true, FileRules.isReadOnlyOp("read"), "ro read");
        assertEq(true, FileRules.isReadOnlyOp("stat"), "ro stat");
        assertEq(false, FileRules.isReadOnlyOp("write"), "rw write");
        assertEq(false, FileRules.isReadOnlyOp("put"), "rw put");
        assertEq(false, FileRules.isReadOnlyOp("mkdir"), "rw mkdir");
        assertEq(false, FileRules.isReadOnlyOp("delete"), "rw delete");
        assertEq(false, FileRules.isReadOnlyOp("copy"), "rw copy");

        assertEq("", FileRules.validateRelativePath(""), "empty rel");
        assertEq("", FileRules.validateRelativePath("/"), "slash root");
        assertEq("Download/a.txt", FileRules.validateRelativePath("Download/./a.txt"), "normalized rel");
        mustThrow(() -> FileRules.validateRelativePath("../secret"), "parent traversal");
        mustThrow(() -> FileRules.validateRelativePath("a/../../b"), "nested traversal");
        mustThrow(() -> FileRules.validateRelativePath("/etc/passwd"), "absolute unix path");
        mustThrow(() -> FileRules.validateRelativePath("a\\\\b"), "backslash path");
        mustThrow(() -> FileRules.validateRelativePath("a\\0b"), "nul byte");
        mustThrow(() -> FileRules.validateRelativePath("C:/Windows"), "drive prefix");

        assertEq(2 * 1024 * 1024, FileRules.clampReadBytes(0), "default read cap");
        assertEq(2 * 1024 * 1024, FileRules.clampReadBytes(10 * 1024 * 1024), "clamped read cap");
        assertEq(1024, FileRules.clampReadBytes(1024), "smaller read cap");

        byte[] utf8 = "hello world".getBytes(StandardCharsets.UTF_8);
        assertEq(false, FileRules.looksBinary(utf8, utf8.length), "utf8 text");
        byte[] nul = new byte[]{65, 0, 66};
        assertEq(true, FileRules.looksBinary(nul, nul.length), "nul binary");
        byte[] cjk = "\u4f60\u597d\u4e16\u754c".getBytes(StandardCharsets.UTF_8);
        assertEq(false, FileRules.looksBinary(cjk, cjk.length - 1), "partial trailing utf8");

        Path base = Files.createTempDirectory("lmcp-jail-");
        Path root = Files.createDirectories(base.resolve("sdcard"));
        Path outside = Files.createDirectories(base.resolve("outside"));
        Files.writeString(outside.resolve("secret.txt"), "nope");
        Files.createDirectories(root.resolve("Download"));
        Files.writeString(root.resolve("Download/ok.txt"), "ok");

        File okFile = FileRules.resolveJailedFile(root.toFile(), "Download/ok.txt");
        assertEq("Download/ok.txt", FileRules.relativize(root.toFile(), okFile), "relativize ok");
        mustThrow(() -> {
            try { FileRules.resolveJailedEntryForDelete(root.toFile(), ""); }
            catch (Exception e) { throw new RuntimeException(e); }
        }, "delete root");

        boolean symlinkTested = false;
        try {
            Path escapeLink = root.resolve("escape");
            Files.createSymbolicLink(escapeLink, outside.resolve("secret.txt"));
            symlinkTested = true;
            mustThrow(() -> {
                try { FileRules.resolveJailedFile(root.toFile(), "escape"); }
                catch (Exception e) { throw new RuntimeException(e); }
            }, "symlink escape");
            Path danglingLink = root.resolve("dangling");
            Files.createSymbolicLink(danglingLink, outside.resolve("missing.txt"));
            mustThrow(() -> {
                try { FileRules.resolveJailedFile(root.toFile(), "dangling"); }
                catch (Exception e) { throw new RuntimeException(e); }
            }, "dangling symlink escape");
        } catch (UnsupportedOperationException | java.nio.file.FileSystemException ignored) {
            // Unprivileged Windows accounts may disallow symlink creation.
        }
        System.out.println("FILERULES_OK symlinkTested=" + symlinkTested);
    }
}
`);
    const fileRulesSrc = path.join(REPO_ROOT, "android/app/src/main/java/net/localmcp/mobile/phone/FileRules.java");
    const compile = spawnSync("javac", ["-encoding", "UTF-8", "-d", tmpDir, fileRulesSrc, harnessPath], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(compile.status, 0, `javac failed:\n${compile.stderr}`);
    const run = spawnSync("java", ["-cp", tmpDir, "net.localmcp.mobile.phone.FileRulesHarness"], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(run.status, 0, `FileRulesHarness failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
    assert.match(run.stdout, /FILERULES_OK/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("android cloudflare auth bridge guards, status redaction, and connect card UI", async () => {
  const mainKt = readFileSync(
    path.join(REPO_ROOT, "android/app/src/main/java/net/localmcp/mobile/MainActivity.kt"),
    "utf8",
  );
  const bridgeKt = readFileSync(
    path.join(REPO_ROOT, "android/app/src/main/java/net/localmcp/mobile/MobileBridge.kt"),
    "utf8",
  );
  const bridgeSvc = readFileSync(
    path.join(REPO_ROOT, "android/app/src/main/java/net/localmcp/mobile/phone/BridgeService.java"),
    "utf8",
  );
  const nodeMgr = readFileSync(
    path.join(REPO_ROOT, "android/app/src/main/java/net/localmcp/mobile/phone/MobileNodeManager.java"),
    "utf8",
  );
  const mobileBridgeJs = readFileSync(
    path.join(REPO_ROOT, "src/ui/public/mobile-bridge.js"),
    "utf8",
  );

  // Bridge contract and WebView origin guards.
  assert.match(bridgeKt, /fun setStandaloneNodeCfConfig\(hostname: String, token: String\): Boolean/);
  assert.match(bridgeKt, /fun resetStandaloneNodeCfAuth\(\): Boolean/);
  assert.match(bridgeSvc, /public static boolean setStandaloneNodeCfConfig\(/);
  assert.match(bridgeSvc, /public static boolean resetStandaloneNodeCfAuth\(/);
  assert.match(
    mainKt,
    /override fun setStandaloneNodeCfConfig\(hostname: String, token: String\): Boolean \{\s*if \(!isTrustedLocalWebView\(\)\) return false/,
  );
  assert.match(
    mainKt,
    /override fun resetStandaloneNodeCfAuth\(\): Boolean \{\s*if \(!isTrustedLocalWebView\(\)\) return false/,
  );

  // getStatusJson exposes safe state flags only and never plaintext cfToken.
  const statusMethodMatch = nodeMgr.match(/JSONObject getStatusJson\([\s\S]*?\n    \}/);
  assert.ok(statusMethodMatch, "MobileNodeManager.getStatusJson must exist");
  const statusMethodBody = statusMethodMatch[0];
  assert.match(statusMethodBody, /put\("cfAuthorized",/);
  assert.match(statusMethodBody, /put\("cfHostname",/);
  assert.match(statusMethodBody, /put\("cfTokenSet",/);
  assert.doesNotMatch(statusMethodBody, /put\("cfToken",/);
  assert.doesNotMatch(statusMethodBody, /getCfToken\(/);

  // JS bridge exports and status parsing.
  assert.match(mobileBridgeJs, /export function setStandaloneNodeCfConfig\(/);
  assert.match(mobileBridgeJs, /export function resetStandaloneNodeCfAuth\(/);
  assert.match(mobileBridgeJs, /cfAuthorized:\s*Boolean\(parsed\.cfAuthorized\)/);
  assert.match(mobileBridgeJs, /cfHostname:\s*String\(parsed\.cfHostname/);
  assert.match(mobileBridgeJs, /cfTokenSet:\s*Boolean\(parsed\.cfTokenSet\)/);

  // UI contract: safe Cloudflare dash auth link, untrusted URL rejection, optional token, reset.
  const { renderMobileConnectTabMarkup } = await import("../../src/ui/public/mobile-tabs-module.js");
  const cfAuthUrl = "https://dash.cloudflare.com/argotunnel?aud=&callback=https%3A%2F%2Flogin.cloudflareaccess.org%2Fabc";
  const authHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    standaloneNode: {
      enabled: true,
      running: true,
      tunnelMode: "cloudflare_auth",
      authUrl: cfAuthUrl,
      cfAuthorized: false,
      cfHostname: "phone.example.com",
      cfTokenSet: false,
    },
    copy: {
      nodeCfLoginRequired: "CF Login Required",
      nodeCfLoginBtn: "Authorize",
      nodeCfHostnamePlaceholder: "Domain",
      nodeCfSaveBtn: "Save",
      nodeCfTokenToggle: "Use Tunnel Token (optional)",
      nodeCfTokenPlaceholder: "Paste token",
      nodeCfTokenSavedTag: "Token saved",
      nodeCfResetBtn: "Clear / Re-authorize",
    },
  });
  assert.match(authHtml, /class="btn btn-sm btn-gold connect-node-copy"[^>]*href="https:\/\/dash\.cloudflare\.com\/argotunnel/);
  assert.match(authHtml, />Authorize</);
  assert.match(authHtml, /data-node-cf-hostname="1"/);
  assert.match(authHtml, /value="phone\.example\.com"/);
  assert.match(authHtml, /data-action="node-cf-save"/);
  assert.match(authHtml, /data-action="node-cf-toggle-token"/);
  assert.doesNotMatch(authHtml, /data-node-cf-token="1"/);
  assert.doesNotMatch(authHtml, /data-action="node-cf-reset"/);

  const evilHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    standaloneNode: {
      enabled: true,
      running: true,
      tunnelMode: "cloudflare_auth",
      authUrl: "https://evil.example/phish",
    },
  });
  assert.doesNotMatch(evilHtml, /evil\.example\/phish/);

  const tokenOpenHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    nodeCfTokenOpen: true,
    standaloneNode: {
      enabled: true,
      running: true,
      tunnelMode: "cloudflare_auth",
      cfAuthorized: true,
      cfHostname: "phone.example.com",
      cfTokenSet: true,
    },
    copy: {
      nodeCfTokenSavedTag: "Token saved",
      nodeCfResetBtn: "Clear / Re-authorize",
    },
  });
  assert.match(tokenOpenHtml, /type="password"[\s\S]*data-node-cf-token="1"/);
  assert.match(tokenOpenHtml, />Token saved</);
  assert.match(tokenOpenHtml, /data-action="node-cf-reset"/);
});

test("android standalone node pause/resume lifecycle, RPC status allowlist, UI controls, and zero DroidPod branding residue", async () => {
  const mainKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/MainActivity.kt");
  const bridgeKt = readRepoFile("android/app/src/main/java/net/localmcp/mobile/MobileBridge.kt");
  const bridgeSvc = readRepoFile("android/app/src/main/java/net/localmcp/mobile/phone/BridgeService.java");
  const nodeMgr = readRepoFile("android/app/src/main/java/net/localmcp/mobile/phone/MobileNodeManager.java");
  const prefsJava = readRepoFile("android/app/src/main/java/net/localmcp/mobile/phone/Prefs.java");
  const rpcJava = readRepoFile("android/app/src/main/java/net/localmcp/mobile/phone/RpcDispatcher.java");
  const mobileBridgeJs = readRepoFile("src/ui/public/mobile-bridge.js");
  const appJs = readRepoFile("src/ui/public/app.js");

  // 1. Single source of truth for paused + default hardware pause off
  assert.match(nodeMgr, /boolean paused = ctx != null \? Prefs\.isPaused\(ctx\) : st\.paused;/);
  assert.match(nodeMgr, /st\.paused = paused;/);
  assert.match(bridgeSvc, /BridgeState\.get\(\)\.paused = Prefs\.isPaused\(ctx\);/);
  assert.match(prefsJava, /prefs\(ctx\)\.getBoolean\(KEY_HARDWARE_PAUSE,\s*false\)/);

  // 2. Native bridge guards for explicit enable/pause/resume
  assert.match(bridgeSvc, /public static boolean setStandaloneNodePaused\(Context ctx,\s*boolean paused\)/);
  assert.match(bridgeKt, /fun setStandaloneNodePaused\(paused: Boolean\): Boolean/);
  assert.match(
    mainKt,
    /override fun setStandaloneNodePaused\(paused: Boolean\): Boolean \{\s*if \(!isTrustedLocalWebView\(\)\) return false/,
  );
  assert.match(
    mainKt,
    /override fun setStandaloneNodeEnabled\(enabled: Boolean,\s*tunnelMode: String\): Boolean \{\s*if \(!isTrustedLocalWebView\(\)\) return false[\s\S]*?BridgeService\.setStandaloneNodePaused\(this,\s*false\)/,
  );
  assert.match(mobileBridgeJs, /export function setStandaloneNodePaused\(/);
  assert.match(appJs, /if \(action === "node-set-paused"\)/);

  // 3. RpcDispatcher allows read-only status while paused and reports paused field
  assert.match(rpcJava, /InputPauseGuard\.blocked\(ctx\)\s*&&\s*!"pairing_code"\.equals\(action\)\s*&&\s*!"status"\.equals\(action\)/);
  assert.match(rpcJava, /out\.put\("paused",\s*Prefs\.isPaused\(ctx\)\);/);

  // 4. Zero user-visible DroidPod residue (MIT header comments excluded)
  const checkFiles = [
    "android/app/src/main/java/net/localmcp/mobile/phone/InputPauseGuard.java",
    "android/app/src/main/java/net/localmcp/mobile/phone/PhoneAccessibilityService.java",
    "android/app/src/main/java/net/localmcp/mobile/phone/RpcDispatcher.java",
  ];
  for (const rel of checkFiles) {
    const src = readRepoFile(rel);
    const badLines = src
      .split(/\r?\n/)
      .filter((line) => /droidpod/i.test(line) && !/HyunSeob\/droidpod/i.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line));
    assert.deepEqual(badLines, [], `${rel} still contains runtime DroidPod references: ${badLines.join(" | ")}`);
  }
  assert.match(rpcJava, /TAG = "LocalMCPPhone"/);
  const stringsFolders = [
    "values",
    "values-zh",
    "values-b+zh+Hant",
    "values-ja",
    "values-ko",
    "values-es",
    "values-fr",
    "values-de",
    "values-pt",
  ];
  for (const folder of stringsFolders) {
    const xml = readRepoFile(`android/app/src/main/res/${folder}/strings.xml`);
    assert.doesNotMatch(xml, /droidpod/i, `${folder}/strings.xml must not mention DroidPod`);
    assert.match(xml, /toast_hardware_paused">[^<]*LocalMCP/, `${folder}/strings.xml toast_hardware_paused must mention LocalMCP`);
  }

  // 5. UI renders paused warning badge and one-tap Resume/Pause controls
  const { renderMobileConnectTabMarkup } = await import("../../src/ui/public/mobile-tabs-module.js");
  const pausedCardHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    standaloneNode: {
      enabled: true,
      running: true,
      paused: true,
      deviceId: "and_23456789abcd",
      tunnelMode: "none",
      lanUrl: "http://192.168.1.50:8790",
    },
    copy: {
      nodeStatePaused: "Paused",
      nodeStateOnline: "Online",
      nodePausedBanner: "Screen control is paused. Remote actions are blocked.",
      nodeResumeBtn: "Resume",
      nodePauseBtn: "Pause",
    },
  });
  assert.match(pausedCardHtml, /connect-node-state is-warn">Paused</);
  assert.doesNotMatch(pausedCardHtml, /connect-node-state[^>]*>Online</);
  assert.match(pausedCardHtml, /data-action="node-set-paused" data-paused="0"/);
  assert.match(pausedCardHtml, />Resume</);

  const subViewPausedHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    nodeSubView: true,
    standaloneNode: {
      enabled: true,
      running: true,
      paused: true,
      deviceId: "and_23456789abcd",
      tunnelMode: "none",
    },
    copy: {
      nodeStatePaused: "Paused",
      nodeResumeBtn: "Resume",
      nodePauseBtn: "Pause",
    },
  });
  assert.match(subViewPausedHtml, /data-action="node-set-paused" data-paused="0"/);

  const subViewActiveHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    nodeSubView: true,
    standaloneNode: {
      enabled: true,
      running: true,
      paused: false,
      deviceId: "and_23456789abcd",
      tunnelMode: "none",
      lanUrl: "http://192.168.1.50:8790",
    },
    copy: {
      nodeControlActive: "Active",
      nodePauseBtn: "Pause",
    },
  });
  assert.match(subViewActiveHtml, /data-action="node-set-paused" data-paused="1"/);
  assert.match(subViewActiveHtml, />Pause</);

  const detailPausedHtml = renderMobileConnectTabMarkup({
    isAndroid: true,
    detailDeviceId: "and_23456789abcd",
    savedDevices: [{ deviceId: "and_23456789abcd", alias: "My Phone", platform: "android", origin: "http://192.168.1.50:8790" }],
    standaloneNode: {
      enabled: true,
      running: true,
      paused: true,
      deviceId: "and_23456789abcd",
      tunnelMode: "none",
      lanUrl: "http://192.168.1.50:8790",
    },
    copy: {
      nodeStatePaused: "Paused",
      nodeResumeBtn: "Resume",
    },
  });
  assert.match(detailPausedHtml, /data-action="node-set-paused" data-paused="0"/);
  assert.match(detailPausedHtml, /Paused/);
});


