import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import { parseMobileConnectInput } from "../../src/ui/public/mobile-connect-helpers.js";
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

  const workflow = readRepoFile(".github/workflows/android-apk.yml");
  assert.match(workflow, /branches:\s*\[preview\]/);
  assert.match(workflow, /npm run ui:web/);
  assert.match(workflow, /node scripts\/sync-android-assets\.mjs/);
  assert.match(workflow, /LocalMCP-android-preview\.apk/);
  assert.match(workflow, /ANDROID_VERSION_CODE/);
  assert.match(workflow, /apksigner/);
  assert.match(workflow, /ANDROID_APP_SHA256_CERT_FINGERPRINTS/);
  assert.match(workflow, /rm -f "\$\{RUNNER_TEMP\}\/localmcp-release\.jks"/);
  assert.match(workflow, /8 \* 1024 \* 1024/);

  const previewReleaseWf = readRepoFile(".github/workflows/preview-release.yml");
  assert.match(previewReleaseWf, /ANDROID_VERSION_CODE/);
  assert.match(previewReleaseWf, /ANDROID_APP_SHA256_CERT_FINGERPRINTS/);
  assert.match(previewReleaseWf, /rm -f "\$\{RUNNER_TEMP\}\/localmcp-release\.jks"/);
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
  assert.match(mainKt, /currentUrl\.contains\("\/remote\/chat"\)/);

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
  assert.ok(result.totalBytes < 3 * 1024 * 1024, `Embedded web payload unexpectedly large: ${result.totalBytes} bytes`);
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

    # 3. Settings clean WeChat-style groups (zero duplicate Connect row) + About node diagnostics
    page.click('#mobile-bottom-nav [data-mobile-tab="me"]')
    page.wait_for_selector('[data-tab-panel="me"] .tg-settings-list', timeout=4000)
    groups = page.evaluate("""() => document.querySelectorAll('[data-tab-panel="me"] .tg-settings-list').length""")
    assert 2 <= groups <= 3, f"Expected 2-3 WeChat-style settings groups, got {groups}"
    assert page.locator('[data-tab-panel="me"] [data-action="me-open-connect"]').count() == 0
    page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="about"]')
    page.wait_for_selector('[data-tab-panel="me"] .connect-node-card', timeout=3000)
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
