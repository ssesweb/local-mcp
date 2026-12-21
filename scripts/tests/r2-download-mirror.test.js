import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ANDROID_UPDATE_CHANNELS,
  buildAndroidVersionManifest,
  createAndroidUpdateProxy,
  isAllowedGitHubReleaseUrl,
} from "../../src/core/android-update-proxy.js";
import {
  buildEdgeOnePurgePlan,
  computeKeysToDelete,
  createR2Client,
  extractReferencedPreviewKeys,
  purgeEdgeOneCache,
  resolveCacheControlForKey,
  runR2MirrorSync,
  signTencentCloudTc3Request,
  sortUploadEntriesForZeroDowntime,
} from "../sync-r2-mirror.mjs";

const require = createRequire(import.meta.url);
const {
  DEFAULT_RELEASE_MIRROR_ORIGIN,
  buildReleaseDownloadCandidates,
  isTrustedReleaseMirrorUrl,
  rankReleaseDownloadCandidates,
  toGitHubReleaseUrl,
  toMirrorReleaseUrl,
} = require("../../src/core/release-mirror.cjs");
const { RuntimeManager } = require("../../desktop/runtime-manager.cjs");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("release-mirror maps GitHub Releases <-> dl.localmcp.net safely and honors mirror disable env", () => {
  const ghMsi = "https://github.com/ssesweb/local-mcp/releases/download/v0.2.11/LocalMCP-0.2.11-win-x64.msi";
  const mirrorMsi = "https://dl.localmcp.net/releases/download/v0.2.11/LocalMCP-0.2.11-win-x64.msi";
  assert.equal(DEFAULT_RELEASE_MIRROR_ORIGIN, "https://dl.localmcp.net");
  assert.equal(toMirrorReleaseUrl(ghMsi), mirrorMsi);
  assert.equal(toGitHubReleaseUrl(mirrorMsi), ghMsi);
  assert.deepEqual(buildReleaseDownloadCandidates(ghMsi), [mirrorMsi, ghMsi]);
  assert.deepEqual(buildReleaseDownloadCandidates(mirrorMsi), [mirrorMsi, ghMsi]);

  const ghRawVersion = "https://raw.githubusercontent.com/ssesweb/local-mcp/main/version.json";
  assert.equal(toMirrorReleaseUrl(ghRawVersion), "https://dl.localmcp.net/version.json");
  assert.equal(toGitHubReleaseUrl("https://dl.localmcp.net/version.json"), ghRawVersion);

  assert.deepEqual(
    buildReleaseDownloadCandidates(ghMsi, { env: { LOCAL_MCP_RELEASE_MIRROR_ORIGIN: "none" } }),
    [ghMsi]
  );
  assert.deepEqual(
    buildReleaseDownloadCandidates("http://127.0.0.1:18080/releases/download/v0.2.11/a.msi", { allowLoopback: true }),
    ["http://127.0.0.1:18080/releases/download/v0.2.11/a.msi"]
  );

  assert.equal(isTrustedReleaseMirrorUrl(mirrorMsi), true);
  assert.equal(isTrustedReleaseMirrorUrl("https://dl.localmcp.net/version.json"), false);
  assert.equal(isTrustedReleaseMirrorUrl("https://dl.localmcp.net/version.json", { allowRootFiles: true }), true);
  for (const bad of [
    "http://dl.localmcp.net/releases/download/v0.2.11/a.msi",
    "https://dl.localmcp.net/releases/../../secret",
    "https://dl.localmcp.net/releases/%2e%2e/secret",
    "https://user:pass@dl.localmcp.net/releases/download/v0.2.11/a.msi",
    "https://evil.example/releases/download/v0.2.11/a.msi",
  ]) {
    assert.equal(isTrustedReleaseMirrorUrl(bad), false, `Expected mirror block: ${bad}`);
  }
});

test("computeKeysToDelete retains ONLY latest stable + latest preview (preserving partial-target preview refs) without cross-channel deletion", () => {
  const existingKeys = [
    "version.json",
    "scripts/install.ps1",
    "scripts/install.sh",
    "releases/download/v0.2.10/LocalMCP-0.2.10-win-x64.msi",
    "releases/download/v0.2.10/SHA256SUMS.txt",
    "releases/download/v0.2.11/LocalMCP-0.2.11-win-x64.msi",
    "releases/download/v0.2.11/SHA256SUMS.txt",
    "releases/latest/download/LocalMCP-win-x64.msi",
    "releases/latest/download/LocalMCP-obsolete.exe",
    "releases/download/preview/preview-version.json",
    "releases/download/preview/LocalMCP-preview-win-x64.msi",
    "releases/download/v0.3.0-beta.17/LocalMCP-0.3.0-beta.17-win-x64.msi",
    "releases/download/v0.3.0-beta.18/LocalMCP-0.3.0-beta.18-win-x64.msi",
    "releases/download/v0.3.0-beta.18/SHA256SUMS.txt",
    "releases/download/v0.3.0-beta.19/LocalMCP-0.3.0-beta.19-android.apk",
    "releases/download/v0.3.0-beta.19/SHA256SUMS.txt",
  ];

  // 1. Stable sync deletes old stable v0.2.10 and obsolete latest file, NEVER touches preview channel
  const stableDelete = computeKeysToDelete({
    channel: "stable",
    existingKeys,
    desiredStableKeys: new Set([
      "version.json",
      "scripts/install.ps1",
      "scripts/install.sh",
      "releases/download/v0.2.11/LocalMCP-0.2.11-win-x64.msi",
      "releases/download/v0.2.11/SHA256SUMS.txt",
      "releases/latest/download/LocalMCP-win-x64.msi",
    ]),
  });
  assert.deepEqual(stableDelete, [
    "releases/download/v0.2.10/LocalMCP-0.2.10-win-x64.msi",
    "releases/download/v0.2.10/SHA256SUMS.txt",
    "releases/latest/download/LocalMCP-obsolete.exe",
  ]);

  // 2. Preview sync with partial single-platform release (android on beta.19, win still on beta.18)
  // keeps beta.18 win MSI + SHA256SUMS, prunes beta.17, NEVER touches stable channel
  const partialPreviewManifest = {
    archiveTag: "v0.3.0-beta.19",
    downloads: {
      winSetup: "https://github.com/ssesweb/local-mcp/releases/download/v0.3.0-beta.18/LocalMCP-0.3.0-beta.18-win-x64.msi",
      androidApk: "https://github.com/ssesweb/local-mcp/releases/download/v0.3.0-beta.19/LocalMCP-0.3.0-beta.19-android.apk",
    },
  };
  const { referencedTags } = extractReferencedPreviewKeys(partialPreviewManifest);
  assert.deepEqual(Array.from(referencedTags).sort(), ["v0.3.0-beta.18", "v0.3.0-beta.19"]);

  const previewDelete = computeKeysToDelete({
    channel: "preview",
    existingKeys,
    desiredPreviewKeys: new Set([
      "releases/download/preview/preview-version.json",
      "releases/download/preview/LocalMCP-preview-win-x64.msi",
      "releases/download/v0.3.0-beta.19/LocalMCP-0.3.0-beta.19-android.apk",
      "releases/download/v0.3.0-beta.19/SHA256SUMS.txt",
    ]),
    previewManifest: partialPreviewManifest,
  });
  assert.deepEqual(previewDelete, [
    "releases/download/v0.3.0-beta.17/LocalMCP-0.3.0-beta.17-win-x64.msi",
  ]);

  // 3. Zero-downtime upload order places versioned binaries before rolling aliases and manifests
  const ordered = sortUploadEntriesForZeroDowntime([
    { key: "version.json" },
    { key: "releases/download/preview/preview-version.json" },
    { key: "releases/latest/download/LocalMCP-win-x64.msi" },
    { key: "releases/download/v0.2.11/LocalMCP-0.2.11-win-x64.msi" },
    { key: "releases/download/v0.2.11/SHA256SUMS.txt" },
  ]).map((e) => e.key);
  assert.deepEqual(ordered, [
    "releases/download/v0.2.11/LocalMCP-0.2.11-win-x64.msi",
    "releases/latest/download/LocalMCP-win-x64.msi",
    "releases/download/v0.2.11/SHA256SUMS.txt",
    "releases/download/preview/preview-version.json",
    "version.json",
  ]);

  assert.match(resolveCacheControlForKey("releases/download/v0.2.11/LocalMCP-0.2.11-win-x64.msi"), /max-age=86400/);
  assert.match(resolveCacheControlForKey("releases/download/preview/preview-version.json"), /max-age=60/);
  assert.match(resolveCacheControlForKey("version.json"), /max-age=60/);
});

test("runR2MirrorSync performs SigV4 signed uploads, idempotent skip by sha256 metadata, and post-upload pruning against mock S3/R2", async (t) => {
  const bucketName = "localmcp-releases";
  const store = new Map();
  const requests = [];

  // Seed an old stable file and an already-synced unchanged file
  const unchangedBuf = Buffer.from("unchanged-msi-bytes");
  const unchangedSha = createHash("sha256").update(unchangedBuf).digest("hex");
  store.set("releases/download/v0.2.10/LocalMCP-0.2.10-win-x64.msi", {
    body: Buffer.from("old-v0.2.10"),
    sha256: createHash("sha256").update("old-v0.2.10").digest("hex"),
    cacheControl: "public, max-age=86400",
    contentType: "application/x-msi",
  });
  store.set("releases/download/v0.2.11/LocalMCP-0.2.11-win-x64.msi", {
    body: unchangedBuf,
    sha256: unchangedSha,
    cacheControl: "public, max-age=86400",
    contentType: "application/x-msi",
  });
  store.set("releases/download/v0.3.0-beta.19/LocalMCP-0.3.0-beta.19-win-x64.msi", {
    body: Buffer.from("preview-untouched"),
    sha256: createHash("sha256").update("preview-untouched").digest("hex"),
    cacheControl: "public, max-age=86400",
    contentType: "application/x-msi",
  });

  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || "");
    assert.match(auth, /^AWS4-HMAC-SHA256 Credential=test-key\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=/);
    const u = new URL(req.url, "http://127.0.0.1");
    const prefix = `/${bucketName}`;
    assert.ok(u.pathname.startsWith(prefix));
    const key = decodeURIComponent(u.pathname.slice(prefix.length).replace(/^\/+/, ""));
    requests.push({ method: req.method, key });

    if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<ListBucketResult><IsTruncated>false</IsTruncated>",
        ...Array.from(store.entries()).map(
          ([k, v]) => `<Contents><Key>${k}</Key><Size>${v.body.length}</Size><ETag>"mock"</ETag></Contents>`
        ),
        "</ListBucketResult>",
      ].join("");
      res.writeHead(200, { "content-type": "application/xml" });
      return res.end(xml);
    }

    if (req.method === "HEAD") {
      const hit = store.get(key);
      if (!hit) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        "content-length": String(hit.body.length),
        "content-type": hit.contentType,
        "cache-control": hit.cacheControl,
        "x-amz-meta-sha256": hit.sha256,
        etag: '"mock"',
      });
      return res.end();
    }

    if (req.method === "PUT") {
      const copySource = String(req.headers["x-amz-copy-source"] || "");
      if (copySource) {
        const srcKey = decodeURIComponent(copySource.slice(`/${bucketName}/`.length));
        const srcObj = store.get(srcKey);
        if (!srcObj) {
          res.writeHead(404).end("missing copy source");
          return;
        }
        store.set(key, {
          body: Buffer.from(srcObj.body),
          sha256: String(req.headers["x-amz-meta-sha256"] || srcObj.sha256),
          cacheControl: String(req.headers["cache-control"] || ""),
          contentType: String(req.headers["content-type"] || ""),
        });
        res.writeHead(200, { "content-type": "application/xml" }).end("<CopyObjectResult><ETag>\"mock-copy\"</ETag></CopyObjectResult>");
        return;
      }
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        store.set(key, {
          body,
          sha256: String(req.headers["x-amz-meta-sha256"] || ""),
          cacheControl: String(req.headers["cache-control"] || ""),
          contentType: String(req.headers["content-type"] || ""),
        });
        res.writeHead(200, { etag: '"mock-put"' }).end();
      });
      return;
    }

    if (req.method === "DELETE") {
      store.delete(key);
      res.writeHead(204).end();
      return;
    }

    res.writeHead(400).end("unsupported");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const client = createR2Client({
    bucket: bucketName,
    endpoint,
    accessKeyId: "test-key",
    secretAccessKey: "test-secret",
  });

  const verBuf = Buffer.from('{"version":"0.2.11"}\n');
  const summary = await runR2MirrorSync({
    channel: "stable",
    client,
    stableEntries: [
      {
        key: "releases/download/v0.2.11/LocalMCP-0.2.11-win-x64.msi",
        buffer: unchangedBuf,
        size: unchangedBuf.length,
        sha256: unchangedSha,
      },
      {
        key: "releases/latest/download/LocalMCP-win-x64.msi",
        buffer: unchangedBuf,
        size: unchangedBuf.length,
        sha256: unchangedSha,
      },
      {
        key: "version.json",
        buffer: verBuf,
        size: verBuf.length,
        sha256: createHash("sha256").update(verBuf).digest("hex"),
      },
    ],
    log: () => {},
  });

  assert.equal(summary.ok, true);
  assert.deepEqual(summary.skipped, ["releases/download/v0.2.11/LocalMCP-0.2.11-win-x64.msi"]);
  assert.deepEqual(summary.copied, ["releases/latest/download/LocalMCP-win-x64.msi"]);
  assert.deepEqual(summary.uploaded.sort(), ["releases/latest/download/LocalMCP-win-x64.msi", "version.json"]);
  assert.deepEqual(summary.deleted, ["releases/download/v0.2.10/LocalMCP-0.2.10-win-x64.msi"]);
  assert.equal(store.has("releases/download/v0.2.10/LocalMCP-0.2.10-win-x64.msi"), false);
  assert.equal(store.has("releases/download/v0.3.0-beta.19/LocalMCP-0.3.0-beta.19-win-x64.msi"), true);
  assert.equal(store.get("releases/latest/download/LocalMCP-win-x64.msi").cacheControl, "public, max-age=60, must-revalidate");
  assert.equal(store.get("version.json").cacheControl, "public, max-age=60, must-revalidate");
});

test("DesktopRuntimeManager falls back from failed mirror to GitHub with seamless cross-origin Range 206 resume without stale If-Range", async (t) => {
  const payload = Buffer.alloc(64 * 1024);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = (i * 31 + 7) & 0xff;
  }
  const sha = createHash("sha256").update(payload).digest("hex");
  const splitAt = 24 * 1024;
  const seenHeaders = [];

  const assetName =
    process.platform === "darwin"
      ? "LocalMCP-9.9.9-mac-arm64.zip"
      : process.platform === "linux"
      ? "LocalMCP-9.9.9-linux-x64.AppImage"
      : "LocalMCP-9.9.9-win-x64.msi";
  const mirrorServer = http.createServer((req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length), etag: '"r2-etag-1"' });
      return res.end();
    }
    if (req.url === `/releases/download/v9.9.9/${assetName}`) {
      // Stream partial bytes then abruptly sever connection so client must fail over to fallback origin
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(payload.length),
        etag: '"r2-etag-1"',
      });
      res.write(payload.subarray(0, splitAt), () => {
        res.destroy();
      });
      return;
    }
    res.writeHead(404).end();
  });

  const fallbackServer = http.createServer((req, res) => {
    if (req.method === "HEAD") {
      setTimeout(() => {
        res.writeHead(200, { "content-length": String(payload.length), etag: '"gh-etag-99"' });
        res.end();
      }, 150);
      return;
    }
    if (req.url === "/releases/download/v9.9.9/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(`${sha}  ${assetName}\n`);
    }
    if (req.url === `/releases/download/v9.9.9/${assetName}`) {
      seenHeaders.push({ range: req.headers.range || "", ifRange: req.headers["if-range"] || "" });
      const m = /^bytes=(\d+)-$/.exec(String(req.headers.range || ""));
      if (m) {
        const start = Number(m[1]);
        const slice = payload.subarray(start);
        res.writeHead(206, {
          "content-type": "application/octet-stream",
          "content-length": String(slice.length),
          "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
          etag: '"gh-etag-99"',
        });
        return res.end(slice);
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(payload.length),
      });
      return res.end(payload);
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => mirrorServer.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => fallbackServer.listen(0, "127.0.0.1", resolve));
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-r2-fallback-"));
  t.after(async () => {
    mirrorServer.closeAllConnections?.();
    fallbackServer.closeAllConnections?.();
    await new Promise((resolve) => mirrorServer.close(resolve));
    await new Promise((resolve) => fallbackServer.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  });

  const mirrorUrl = `http://127.0.0.1:${mirrorServer.address().port}/releases/download/v9.9.9/${assetName}`;
  const fallbackUrl = `http://127.0.0.1:${fallbackServer.address().port}/releases/download/v9.9.9/${assetName}`;
  const fallbackSumsUrl = `http://127.0.0.1:${fallbackServer.address().port}/releases/download/v9.9.9/SHA256SUMS.txt`;

  const manager = new RuntimeManager(REPO_ROOT, {
    dataDir: tmpDir,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    downloadRetryDelaysMs: [10, 10],
    hotRetryDelaysMs: [10],
    buildDownloadCandidatesFn: (u) => (u === fallbackUrl ? [mirrorUrl, fallbackUrl] : [u]),
  });

  // Trusted regex must accept dl.localmcp.net/releases/
  assert.equal(
    manager.getTrustedReleaseHostRegex().test("https://dl.localmcp.net/releases/download/v0.2.11/LocalMCP-0.2.11-win-x64.msi"),
    true
  );
  assert.equal(
    manager.getTrustedReleaseHostRegex().test("https://evil.example/releases/download/v0.2.11/LocalMCP-0.2.11-win-x64.msi"),
    false
  );

  manager.updateInfo = {
    ...manager.updateInfo,
    latestVersion: "9.9.9",
    hasUpdate: true,
    updateMode: "full",
    downloadUrl: fallbackUrl,
    checksumsUrl: fallbackSumsUrl,
    expectedBytes: payload.length,
  };

  const res = await manager.downloadAndPrepareUpdate({ force: true, forceFull: true });
  assert.equal(res.ok, true);
  assert.equal(res.sha256, sha);
  assert.equal(seenHeaders.length, 1);
  assert.equal(seenHeaders[0].range, `bytes=${splitAt}-`);
  assert.equal(seenHeaders[0].ifRange, "", "Cross-origin fallback resume must not send mirror's ETag as If-Range");
});

test("Android update proxy allows dl.localmcp.net mirror and transparently falls back to GitHub when mirror returns 404", async () => {
  assert.equal(
    isAllowedGitHubReleaseUrl("https://dl.localmcp.net/releases/download/preview/android-version.json", { isInitial: true }),
    true
  );
  assert.equal(
    isAllowedGitHubReleaseUrl("https://dl.localmcp.net/not-releases/android-version.json", { isInitial: true }),
    false
  );
  assert.equal(
    isAllowedGitHubReleaseUrl("http://dl.localmcp.net/releases/download/preview/android-version.json", { isInitial: true }),
    false
  );

  const apkBytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("mirror-apk-payload")]);
  const apkSha = createHash("sha256").update(apkBytes).digest("hex");
  const manifest = buildAndroidVersionManifest({
    channel: "preview",
    versionCode: 30099,
    versionName: "0.3.0-rc.33",
    apkName: "LocalMCP-android-preview.apk",
    downloadUrl: ANDROID_UPDATE_CHANNELS.preview.apkUrl,
    sha256: apkSha,
    sizeBytes: apkBytes.length,
    publishedAt: "2026-12-16T00:00:00.000Z",
  });

  const hitUrls = [];
  const proxy = createAndroidUpdateProxy({
    manifestCacheTtlMs: 0,
    fetchImpl: async (url) => {
      hitUrls.push(url);
      if (url === "https://dl.localmcp.net/releases/download/preview/android-version.json") {
        return new Response(JSON.stringify(manifest), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "https://dl.localmcp.net/releases/download/preview/LocalMCP-android-preview.apk") {
        return new Response("Not Found", { status: 404 });
      }
      if (url === ANDROID_UPDATE_CHANNELS.preview.apkUrl) {
        return new Response(apkBytes, {
          status: 200,
          headers: { "content-type": "application/vnd.android.package-archive" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const apkRes = await proxy.fetchApk("preview");
  assert.equal(apkRes.sha256, apkSha);
  assert.deepEqual(hitUrls, [
    "https://dl.localmcp.net/releases/download/preview/android-version.json",
    "https://dl.localmcp.net/releases/latest/download/android-version.json",
    ANDROID_UPDATE_CHANNELS.stable.manifestUrl,
    "https://dl-cn.localmcp.quietphoenix.top/releases/download/preview/LocalMCP-android-preview.apk",
    "https://dl.localmcp.net/releases/download/preview/LocalMCP-android-preview.apk",
    ANDROID_UPDATE_CHANNELS.preview.apkUrl,
  ]);
});

test("scripts/install.ps1 and scripts/install.sh support dl.localmcp.net mirror with GitHub fallback", async (t) => {
  const ps1Path = path.join(REPO_ROOT, "scripts", "install.ps1");
  const shPath = path.join(REPO_ROOT, "scripts", "install.sh");
  const ps1Text = await readFile(ps1Path, "utf8");
  const shText = await readFile(shPath, "utf8");
  assert.match(ps1Text, /https:\/\/dl\.localmcp\.net/);
  assert.match(shText, /https:\/\/dl\.localmcp\.net/);

  // Verify release workflows wire sync-r2-mirror.mjs cleanly
  const releaseWf = await readFile(path.join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  const previewWf = await readFile(path.join(REPO_ROOT, ".github", "workflows", "preview-release.yml"), "utf8");
  const syncWf = await readFile(path.join(REPO_ROOT, ".github", "workflows", "sync-r2-mirror.yml"), "utf8");
  assert.match(releaseWf, /node scripts\/sync-r2-mirror\.mjs[\s\S]*--channel stable/);
  assert.match(previewWf, /node scripts\/sync-r2-mirror\.mjs[\s\S]*--channel preview/);
  assert.match(syncWf, /node scripts\/sync-r2-mirror\.mjs/);

  if (process.platform !== "win32") return;
  const hasPs = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-Command", "1"], { windowsHide: true }).status === 0;
  if (!hasPs) return;

  const payload = Buffer.from("fallback-win-installer-bytes");
  const expectedSha = createHash("sha256").update(payload).digest("hex");
  const server = http.createServer((req, res) => {
    if (req.url === "/mirror/SHA256SUMS.txt" || req.url === "/mirror/LocalMCP-win-x64.msi") {
      res.writeHead(404).end("mirror miss");
      return;
    }
    if (req.url === "/github/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" }).end(`${expectedSha}  LocalMCP-win-x64.msi\n`);
      return;
    }
    if (req.url === "/github/LocalMCP-win-x64.msi") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(payload.length) }).end(payload);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-ps1-mirror-"));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const psScript = `
    $ErrorActionPreference = 'Stop'
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:__PS1, [ref]$tokens, [ref]$errors)
    if ($errors.Count -gt 0) { throw "AST error" }
    foreach ($fnName in @('ConvertFrom-SumsRaw', 'Get-ExpectedSha256FromText', 'Get-ReleaseSumsText', 'Get-FileSha256Hex', 'Download-WithResume', 'Download-VerifiedArtifact')) {
      $fnAst = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fnName }, $true) | Select-Object -First 1
      Invoke-Expression $fnAst.Extent.Text
    }
    $sums = Get-ReleaseSumsText -Url "$env:__BASE/mirror/SHA256SUMS.txt" -TempRoot $env:__TMP -FallbackUrls @("$env:__BASE/github/SHA256SUMS.txt")
    $sha = Get-ExpectedSha256FromText -SumsText $sums -ArtifactName 'LocalMCP-win-x64.msi'
    $dest = Join-Path $env:__TMP 'LocalMCP-win-x64.msi'
    Download-VerifiedArtifact -Url "$env:__BASE/mirror/LocalMCP-win-x64.msi" -DestPath $dest -ExpectedHash $sha -Label 'LocalMCP-win-x64.msi' -FallbackUrls @("$env:__BASE/github/LocalMCP-win-x64.msi")
    Write-Output "MIRROR_FALLBACK_OK:$sha"
  `;
  const encoded = Buffer.from(psScript, "utf16le").toString("base64");
  const res = await new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      {
        windowsHide: true,
        env: { ...process.env, __PS1: ps1Path, __BASE: base, __TMP: tmpDir },
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal(res.status, 0, `PowerShell fallback test failed: ${res.stderr}`);
  assert.match(res.stdout, new RegExp(`MIRROR_FALLBACK_OK:${expectedSha}`));
});

test("rankReleaseDownloadCandidates and RuntimeManager automatically pick the fastest source via parallel HEAD race", async (t) => {
  const payload = Buffer.from("fastest-source-race-installer-payload".repeat(256));
  const sha = createHash("sha256").update(payload).digest("hex");
  let slowGetHits = 0;
  let fastGetHits = 0;

  const slowServer = http.createServer((req, res) => {
    if (req.method === "HEAD") {
      setTimeout(() => {
        res.writeHead(200, { "content-length": String(payload.length) });
        res.end();
      }, 320);
      return;
    }
    slowGetHits += 1;
    res.writeHead(200, { "content-length": String(payload.length) });
    res.end(payload);
  });

  const assetName =
    process.platform === "darwin"
      ? "LocalMCP-9.9.10-mac-arm64.zip"
      : process.platform === "linux"
      ? "LocalMCP-9.9.10-linux-x64.AppImage"
      : "LocalMCP-9.9.10-win-x64.msi";
  const fastServer = http.createServer((req, res) => {
    if (req.url === "/releases/download/v9.9.10/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(`${sha}  ${assetName}\n`);
    }
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(payload.length) });
      return res.end();
    }
    fastGetHits += 1;
    res.writeHead(200, { "content-length": String(payload.length) });
    res.end(payload);
  });

  await new Promise((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => fastServer.listen(0, "127.0.0.1", resolve));
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-r2-race-"));
  t.after(async () => {
    slowServer.closeAllConnections?.();
    fastServer.closeAllConnections?.();
    await new Promise((resolve) => slowServer.close(resolve));
    await new Promise((resolve) => fastServer.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  });

  const slowUrl = `http://127.0.0.1:${slowServer.address().port}/releases/download/v9.9.10/${assetName}`;
  const fastUrl = `http://127.0.0.1:${fastServer.address().port}/releases/download/v9.9.10/${assetName}`;
  const sumsUrl = `http://127.0.0.1:${fastServer.address().port}/releases/download/v9.9.10/SHA256SUMS.txt`;

  const ranked = await rankReleaseDownloadCandidates([slowUrl, fastUrl], { timeoutMs: 2000, graceMs: 120 });
  assert.deepEqual(ranked.urls, [fastUrl, slowUrl]);

  const manager = new RuntimeManager(REPO_ROOT, {
    dataDir: tmpDir,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    downloadRaceTimeoutMs: 2000,
    downloadRaceGraceMs: 120,
    buildDownloadCandidatesFn: (u) => (u === slowUrl ? [slowUrl, fastUrl] : [u]),
  });
  manager.updateInfo = {
    ...manager.updateInfo,
    latestVersion: "9.9.10",
    hasUpdate: true,
    updateMode: "full",
    downloadUrl: slowUrl,
    checksumsUrl: sumsUrl,
    expectedBytes: payload.length,
  };

  const res = await manager.downloadAndPrepareUpdate({ force: true, forceFull: true });
  assert.equal(res.ok, true);
  assert.equal(res.sha256, sha);
  assert.equal(fastGetHits, 1, "Fastest candidate must serve the download");
  assert.equal(slowGetHits, 0, "Slower candidate should not be fetched when fastest succeeds");
});

test("RuntimeManager fails over from throttled slow-drip source to fast fallback with Range 206 resume", async (t) => {
  const payload = Buffer.alloc(128 * 1024);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = (i * 17 + 3) & 0xff;
  }
  const sha = createHash("sha256").update(payload).digest("hex");
  const dripTimers = new Set();
  let fastRangeSeen = "";

  const throttledServer = http.createServer((req, res) => {
    if (req.method === "HEAD") {
      // Wins initial HEAD race fast, then throttles body stream
      res.writeHead(200, { "content-length": String(payload.length), etag: '"slow-drip-etag"' });
      return res.end();
    }
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(payload.length),
      etag: '"slow-drip-etag"',
    });
    // Drip tiny 512-byte chunks every 120ms (~4 KB/s, far below minSpeedBytesPerSec)
    let pos = 0;
    const iv = setInterval(() => {
      if (res.destroyed || pos >= payload.length) {
        clearInterval(iv);
        dripTimers.delete(iv);
        return;
      }
      const next = Math.min(payload.length, pos + 512);
      res.write(payload.subarray(pos, next));
      pos = next;
    }, 120);
    dripTimers.add(iv);
    res.on("close", () => {
      clearInterval(iv);
      dripTimers.delete(iv);
    });
  });

  const assetName =
    process.platform === "darwin"
      ? "LocalMCP-9.9.11-mac-arm64.zip"
      : process.platform === "linux"
      ? "LocalMCP-9.9.11-linux-x64.AppImage"
      : "LocalMCP-9.9.11-win-x64.msi";
  const fastFallbackServer = http.createServer((req, res) => {
    if (req.method === "HEAD") {
      setTimeout(() => {
        res.writeHead(200, { "content-length": String(payload.length) });
        res.end();
      }, 150);
      return;
    }
    if (req.url === "/releases/download/v9.9.11/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(`${sha}  ${assetName}\n`);
    }
    fastRangeSeen = String(req.headers.range || "");
    const m = /^bytes=(\d+)-$/.exec(fastRangeSeen);
    if (m) {
      const start = Number(m[1]);
      const slice = payload.subarray(start);
      res.writeHead(206, {
        "content-type": "application/octet-stream",
        "content-length": String(slice.length),
        "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
      });
      return res.end(slice);
    }
    res.writeHead(200, { "content-length": String(payload.length) });
    res.end(payload);
  });

  await new Promise((resolve) => throttledServer.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => fastFallbackServer.listen(0, "127.0.0.1", resolve));
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lmcp-r2-lowspeed-"));
  t.after(async () => {
    for (const iv of dripTimers) clearInterval(iv);
    throttledServer.closeAllConnections?.();
    fastFallbackServer.closeAllConnections?.();
    await new Promise((resolve) => throttledServer.close(resolve));
    await new Promise((resolve) => fastFallbackServer.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  });

  const throttledUrl = `http://127.0.0.1:${throttledServer.address().port}/releases/download/v9.9.11/${assetName}`;
  const fastUrl = `http://127.0.0.1:${fastFallbackServer.address().port}/releases/download/v9.9.11/${assetName}`;
  const sumsUrl = `http://127.0.0.1:${fastFallbackServer.address().port}/releases/download/v9.9.11/SHA256SUMS.txt`;

  const manager = new RuntimeManager(REPO_ROOT, {
    dataDir: tmpDir,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    downloadRaceTimeoutMs: 1000,
    downloadRaceGraceMs: 80,
    downloadMinSpeedBytesPerSec: 32 * 1024,
    downloadLowSpeedWarmupMs: 100,
    downloadLowSpeedWindowMs: 250,
    downloadRetryDelaysMs: [10],
    buildDownloadCandidatesFn: (u) => (u === fastUrl ? [throttledUrl, fastUrl] : [u]),
  });
  manager.updateInfo = {
    ...manager.updateInfo,
    latestVersion: "9.9.11",
    hasUpdate: true,
    updateMode: "full",
    downloadUrl: fastUrl,
    checksumsUrl: sumsUrl,
    expectedBytes: payload.length,
  };

  const res = await manager.downloadAndPrepareUpdate({ force: true, forceFull: true });
  assert.equal(res.ok, true);
  assert.equal(res.sha256, sha);
  assert.match(fastRangeSeen, /^bytes=\d+-$/, "Low-speed failover should resume partial bytes via Range 206");
});

test("EdgeOne TC3-HMAC-SHA256 cache purge signs requests cleanly, skips without creds, and never throws on API failure", async () => {
  // 1. Plan generation for preview, stable, and all channels
  const previewPlan = buildEdgeOnePurgePlan({ channel: "preview" });
  assert.deepEqual(previewPlan, [
    {
      type: "purge_prefix",
      targets: ["https://dl-cn.localmcp.quietphoenix.top/releases/download/preview/"],
    },
  ]);

  const stablePlan = buildEdgeOnePurgePlan({ channel: "stable", baseUrl: "https://dl-cn.example.com/" });
  assert.deepEqual(stablePlan, [
    {
      type: "purge_prefix",
      targets: [
        "https://dl-cn.example.com/releases/latest/",
        "https://dl-cn.example.com/scripts/",
      ],
    },
    {
      type: "purge_url",
      targets: ["https://dl-cn.example.com/version.json"],
    },
  ]);

  // 2. TC3-HMAC-SHA256 signature header format
  const fixedNow = new Date("2026-12-18T10:00:00Z");
  const signed = signTencentCloudTc3Request({
    secretId: "AKIDtest123",
    secretKey: "SecretKeyTest456",
    payload: JSON.stringify({ ZoneId: "zone-abc", Type: "purge_prefix", Targets: ["https://dl-cn.localmcp.quietphoenix.top/releases/download/preview/"] }),
    now: fixedNow,
  });
  assert.equal(signed.date, "2026-12-18");
  assert.equal(signed.headers["X-TC-Action"], "CreatePurgeTask");
  assert.equal(signed.headers["X-TC-Version"], "2022-09-01");
  assert.equal(signed.headers["X-TC-Timestamp"], String(Math.floor(fixedNow.getTime() / 1000)));
  assert.match(
    signed.authorization,
    /^TC3-HMAC-SHA256 Credential=AKIDtest123\/2026-12-18\/teo\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/
  );

  // 3. Graceful skip when credentials are absent
  const skipLogs = [];
  const skipRes = await purgeEdgeOneCache({
    zoneId: "zone-abc",
    secretId: "",
    secretKey: "",
    channel: "preview",
    log: (m) => skipLogs.push(m),
  });
  assert.equal(skipRes.ok, true);
  assert.equal(skipRes.skipped, true);
  assert.equal(skipRes.reason, "missing_credentials");
  assert.equal(skipLogs.some((m) => m.includes("skipped")), true);

  // 4. Successful API purge call + payload & headers check
  const seenCalls = [];
  const okRes = await purgeEdgeOneCache({
    zoneId: "zone-3k4xb8b8yi6i",
    secretId: "AKIDtest123",
    secretKey: "SecretKeyTest456",
    channel: "preview",
    now: fixedNow,
    log: () => {},
    fetchImpl: async (url, init) => {
      seenCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ Response: { JobId: "job-12345", RequestId: "req-1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.skipped, false);
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].url, "https://teo.tencentcloudapi.com/");
  assert.equal(seenCalls[0].headers["X-TC-Action"], "CreatePurgeTask");
  assert.deepEqual(seenCalls[0].body, {
    ZoneId: "zone-3k4xb8b8yi6i",
    Type: "purge_prefix",
    Targets: ["https://dl-cn.localmcp.quietphoenix.top/releases/download/preview/"],
  });
  assert.equal(okRes.tasks[0].jobId, "job-12345");

  // 5. Non-blocking warning on EdgeOne API error
  const warnLogs = [];
  const errRes = await purgeEdgeOneCache({
    zoneId: "zone-3k4xb8b8yi6i",
    secretId: "AKIDtest123",
    secretKey: "SecretKeyTest456",
    channel: "preview",
    now: fixedNow,
    log: (m) => warnLogs.push(m),
    fetchImpl: async () =>
      new Response(JSON.stringify({ Response: { Error: { Code: "AuthFailure", Message: "Invalid key" } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.tasks[0].error, "AuthFailure: Invalid key");
  assert.equal(warnLogs.some((m) => m.includes("WARN")), true);

  // 6. All three workflows pass EdgeOne secrets to sync-r2-mirror.mjs
  for (const wfName of ["release.yml", "preview-release.yml", "sync-r2-mirror.yml"]) {
    const text = await readFile(path.join(REPO_ROOT, ".github", "workflows", wfName), "utf8");
    assert.match(text, /EDGEONE_ZONE_ID:\s*\$\{\{\s*secrets\.EDGEONE_ZONE_ID\s*\}\}/, `${wfName} should pass EDGEONE_ZONE_ID`);
    assert.match(text, /TENCENTCLOUD_SECRET_ID:\s*\$\{\{\s*secrets\.TENCENTCLOUD_SECRET_ID\s*\}\}/, `${wfName} should pass TENCENTCLOUD_SECRET_ID`);
    assert.match(text, /TENCENTCLOUD_SECRET_KEY:\s*\$\{\{\s*secrets\.TENCENTCLOUD_SECRET_KEY\s*\}\}/, `${wfName} should pass TENCENTCLOUD_SECRET_KEY`);
  }
});


