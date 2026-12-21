import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import {
  DEFAULT_BUFFERED_LOW_THRESHOLD,
  decodeFileChunkFrame,
  encodeFileChunkFrame,
  streamFileOverDataChannel,
} from "../../src/core/file-share-p2p.js";
import { createFileShareStore, FILE_SHARE_CHUNK_BYTES, parseByteRange } from "../../src/core/file-share-store.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createUiRouter } from "../../src/ui/api.js";
import {
  createSwRangeBridge,
  downloadSharedFile,
  resolveEdgeOffloadUrl,
  sha256Hex,
} from "../../src/ui/public/file-share-transport.js";

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs =
      bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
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

function runPythonAsync(bin, args, timeoutMs = 120000) {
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
      try {
        child.kill();
      } catch {}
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

function sha256Node(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function createHarness({ nowFn = () => Date.now(), secret = "file-share-test-secret-2026" } = {}) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-file-share-"));
  const homeDir = path.join(tmpRoot, "home");
  const rootDir = path.join(tmpRoot, "allowed");
  const outsideDir = path.join(tmpRoot, "outside");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const config = createRuntimeConfig({
    cwd: rootDir,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: rootDir,
      MCP_SERVER_NAME: "FileShareHost",
      ALLOW_OPEN: "1",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir,
    defaultCwd: rootDir,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || rootDir, { mustExist: opts.mustExist !== false }),
    audit: () => {},
    providers: new Map(),
  });
  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir,
    dbPath: path.join(tmpRoot, "ui.db"),
    imgCacheDir: path.join(tmpRoot, "img-cache"),
    attachmentsDir: path.join(tmpRoot, "attachments"),
    sharesDir: path.join(tmpRoot, "shares"),
    webrtc: { enableStun: false },
    now: nowFn,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await router.handle(req, res, url);
    if (!handled && !res.headersSent) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Not found" }));
    }
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (!router.handleUpgrade(req, socket, head, url)) {
      socket.destroy();
    }
  });

  return {
    tmpRoot,
    homeDir,
    rootDir,
    outsideDir,
    secret,
    config,
    auth,
    router,
    server,
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = server.address().port;
      config.state.port = port;
      return { port, origin: `http://127.0.0.1:${port}` };
    },
    async stop() {
      router.close();
      await new Promise((resolve) => server.close(resolve));
      try {
        rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
      } catch {}
    },
  };
}

async function loginOwnerCookie(origin, secret) {
  const res = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie");
  assert.ok(cookie, "Expected owner session cookie");
  return cookie.split(";")[0];
}

test("Scoped File Share Registry: single-file binding, traversal/symlink defense, expiry/revoke preserve source file, and one-time link", async () => {
  let fakeNow = Date.parse("2026-12-19T00:00:00.000Z");
  const h = createHarness({ nowFn: () => fakeNow });
  try {
    const { origin } = await h.start();
    const cookie = await loginOwnerCookie(origin, h.secret);

    const sampleBytes = randomBytes(96 * 1024);
    const samplePath = path.join(h.rootDir, "report-demo.bin");
    writeFileSync(samplePath, sampleBytes);
    const expectedSha = sha256Node(sampleBytes);

    const outsidePath = path.join(h.outsideDir, "secret.txt");
    writeFileSync(outsidePath, "top-secret-outside", "utf8");
    const envPath = path.join(h.rootDir, ".env");
    writeFileSync(envPath, "SECRET_KEY=do-not-share\n", "utf8");

    // 1. Traversal, directory, and private .env must be rejected
    for (const badPath of [
      path.join(h.rootDir, "..", "outside", "secret.txt"),
      outsidePath,
      h.rootDir,
      envPath,
      "foo\0bar.txt",
    ]) {
      const badRes = await fetch(`${origin}/api/ui/file-shares`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ filePath: badPath }),
      });
      assert.equal(badRes.status, 400, `Expected 400 for forbidden path: ${badPath}`);
    }

    // Symlink pointing outside allowedRoots must be rejected (if platform allows symlink creation)
    const symlinkPath = path.join(h.rootDir, "escape-link.txt");
    let symlinkCreated = false;
    try {
      symlinkSync(outsidePath, symlinkPath);
      symlinkCreated = true;
    } catch {}
    if (symlinkCreated) {
      const symRes = await fetch(`${origin}/api/ui/file-shares`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ filePath: symlinkPath }),
      });
      assert.equal(symRes.status, 400, "Symlink escaping allowedRoots must be rejected");
    }

    // 2. Create a valid scoped single-file link with maxDownloads = 1
    const createRes = await fetch(`${origin}/api/ui/file-shares`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ filePath: samplePath, ttlKey: "15m", maxDownloads: 1 }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.ok, true);
    assert.ok(created.share.token);
    assert.equal(created.share.name, "report-demo.bin");
    assert.equal(created.share.size, sampleBytes.length);
    assert.equal(created.share.sha256, expectedSha);
    assert.equal(created.share.maxDownloads, 1);
    assert.ok(String(created.qrSvg || "").includes("<svg"));

    const token = created.share.token;

    // 3. Public landing page & meta must NOT leak source filePath or host directories
    const pageRes = await fetch(`${origin}/f/${encodeURIComponent(token)}`);
    assert.equal(pageRes.status, 200);
    const pageHtml = await pageRes.text();
    assert.ok(pageHtml.includes("report-demo.bin"));
    assert.equal(pageHtml.includes(h.rootDir), false, "Landing HTML must never leak local directory path");

    const metaRes = await fetch(`${origin}/api/file-share/${encodeURIComponent(token)}/meta`);
    assert.equal(metaRes.status, 200);
    const metaJson = await metaRes.json();
    assert.equal(metaJson.ok, true);
    assert.equal(metaJson.meta.name, "report-demo.bin");
    assert.equal(metaJson.meta.size, sampleBytes.length);
    assert.equal(metaJson.meta.sha256, expectedSha);
    assert.equal(metaJson.meta.filePath, undefined, "Public meta must never expose filePath");
    assert.equal(JSON.stringify(metaJson).includes(h.rootDir), false, "Public meta must never leak host path");
    assert.equal(metaJson.meta.extensions?.rangeStream?.supported, true);

    // Subpath / traversal injection on /f/<token> must fail with 404
    const subPathRes = await fetch(`${origin}/f/${encodeURIComponent(token)}/..%2Fsecret.txt`);
    assert.equal(subPathRes.status, 404);

    // 4. Multi-Range download with same dlId completes within maxDownloads = 1
    const dlId = "session-range-1";
    const part1Res = await fetch(`${origin}/api/file-share/${encodeURIComponent(token)}/download?via=tunnel`, {
      headers: { Range: "bytes=0-32767", "X-File-Share-Download-Id": dlId },
    });
    assert.equal(part1Res.status, 206);
    assert.equal(part1Res.headers.get("accept-ranges"), "bytes");
    assert.equal(part1Res.headers.get("content-range"), `bytes 0-32767/${sampleBytes.length}`);
    const part1 = Buffer.from(await part1Res.arrayBuffer());

    const part2Res = await fetch(`${origin}/api/file-share/${encodeURIComponent(token)}/download?via=tunnel`, {
      headers: { Range: "bytes=32768-", "X-File-Share-Download-Id": dlId },
    });
    assert.equal(part2Res.status, 206);
    const part2 = Buffer.from(await part2Res.arrayBuffer());
    assert.equal(Buffer.compare(Buffer.concat([part1, part2]), sampleBytes), 0);

    // 416 Range Not Satisfiable check
    const badRangeRes = await fetch(`${origin}/api/file-share/${encodeURIComponent(token)}/download?via=tunnel`, {
      headers: { Range: `bytes=${sampleBytes.length + 100}-`, "X-File-Share-Download-Id": dlId },
    });
    assert.equal(badRangeRes.status, 416);

    // Second distinct download must be blocked with 410 (one-time link exhausted!)
    const secondDlRes = await fetch(`${origin}/api/file-share/${encodeURIComponent(token)}/download?via=tunnel`, {
      headers: { "X-File-Share-Download-Id": "session-range-2" },
    });
    assert.equal(secondDlRes.status, 410);

    // 5. Extend TTL & Expiry must NEVER delete the source file
    const create2Res = await fetch(`${origin}/api/ui/file-shares`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ filePath: samplePath, ttlMinutes: 10 }),
    });
    const created2 = await create2Res.json();
    const origExp = created2.share.expiresAtMs;

    const extRes = await fetch(`${origin}/api/ui/file-shares/extend`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ shareId: created2.share.shareId, addMinutes: 60 }),
    });
    const extJson = await extRes.json();
    assert.equal(extRes.status, 200);
    assert.equal(extJson.share.expiresAtMs, origExp + 60 * 60_000);

    // Advance clock past extended expiry
    fakeNow = extJson.share.expiresAtMs + 1000;
    const expiredMeta = await fetch(`${origin}/api/file-share/${encodeURIComponent(created2.share.token)}/meta`);
    assert.equal(expiredMeta.status, 404);
    assert.equal(existsSync(samplePath), true, "Expiring a token must NEVER delete source file");
    assert.equal(sha256Node(readFileSync(samplePath)), expectedSha);

    // 6. Revoke must invalidate link AND NEVER delete the source file
    const create3Res = await fetch(`${origin}/api/ui/file-shares`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ filePath: samplePath, ttlKey: "1h" }),
    });
    const created3 = await create3Res.json();

    const revokeRes = await fetch(`${origin}/api/ui/file-shares/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ shareId: created3.share.shareId }),
    });
    assert.equal(revokeRes.status, 200);
    const afterRevokeMeta = await fetch(`${origin}/api/file-share/${encodeURIComponent(created3.share.token)}/meta`);
    assert.equal(afterRevokeMeta.status, 404);
    assert.equal(existsSync(samplePath), true, "Revoking a token must NEVER delete source file");
    assert.equal(sha256Node(readFileSync(samplePath)), expectedSha);
  } finally {
    await h.stop();
  }
});

test("parseByteRange handles standard, open-ended, suffix, and invalid ranges", () => {
  assert.deepEqual(parseByteRange("", 100), { kind: "none" });
  assert.deepEqual(parseByteRange("bytes=0-9", 100), { kind: "range", start: 0, end: 9 });
  assert.deepEqual(parseByteRange("bytes=50-", 100), { kind: "range", start: 50, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-20", 100), { kind: "range", start: 80, end: 99 });
  assert.deepEqual(parseByteRange("bytes=100-", 100), { kind: "unsatisfiable" });
  assert.deepEqual(parseByteRange("bytes=50-10", 100), { kind: "unsatisfiable" });
});

test("WebRTC DataChannel 64KB binary chunking, bufferedAmountLowThreshold backpressure, and offset resume", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-p2p-chunks-"));
  try {
    // 260 KB file -> 5 chunks (4 x 64 KB + 1 x 4 KB)
    const fileBytes = randomBytes(260 * 1024);
    const filePath = path.join(tmpDir, "archive.bin");
    writeFileSync(filePath, fileBytes);
    const expectedSha = sha256Node(fileBytes);

    class MockRtcChannel extends EventEmitter {
      constructor() {
        super();
        this.readyState = "open";
        this.bufferedAmount = 0;
        this.bufferedAmountLowThreshold = DEFAULT_BUFFERED_LOW_THRESHOLD;
        this.controls = [];
        this.frames = [];
      }
      send(data) {
        if (typeof data === "string") {
          this.controls.push(JSON.parse(data));
          return;
        }
        const buf = Buffer.from(data);
        this.frames.push(buf);
        this.bufferedAmount += buf.length;
        // Drain asynchronously once buffer exceeds threshold
        setTimeout(() => {
          this.bufferedAmount = Math.max(0, this.bufferedAmount - buf.length);
          if (this.bufferedAmount <= this.bufferedAmountLowThreshold) {
            this.emit("bufferedamountlow");
          }
        }, 5);
      }
    }

    // 1. Full stream with backpressure triggered (highWater = 128 KB, lowWater = 64 KB)
    const ch1 = new MockRtcChannel();
    const res1 = await streamFileOverDataChannel({
      filePath,
      size: fileBytes.length,
      token: "tok_test_backpressure_01",
      name: "archive.bin",
      mime: "application/octet-stream",
      sha256: expectedSha,
      offset: 0,
      channel: ch1,
      chunkBytes: FILE_SHARE_CHUNK_BYTES,
      highWaterBytes: 128 * 1024,
      lowWaterBytes: 64 * 1024,
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.bytesSent, fileBytes.length);
    assert.equal(res1.chunksSent, 5);
    assert.ok(res1.backpressureWaits >= 1, `Expected backpressure wait >= 1, got ${res1.backpressureWaits}`);
    assert.equal(ch1.controls[0].type, "file_meta");
    assert.equal(ch1.controls.at(-1).type, "file_done");

    const decodedChunks = ch1.frames.map((f) => decodeFileChunkFrame(f));
    assert.equal(decodedChunks[0].offset, 0);
    assert.equal(decodedChunks[0].length, 65536);
    assert.equal(decodedChunks[4].offset, 4 * 65536);
    assert.equal(decodedChunks[4].length, 4096);
    const reassembled = Buffer.concat(decodedChunks.map((d) => d.payload));
    assert.equal(sha256Node(reassembled), expectedSha);

    // 2. Resume from exact mid-file offset (131072 bytes = 2 chunks)
    const ch2 = new MockRtcChannel();
    const resumeOffset = 131072;
    const res2 = await streamFileOverDataChannel({
      filePath,
      size: fileBytes.length,
      token: "tok_test_backpressure_01",
      name: "archive.bin",
      mime: "application/octet-stream",
      sha256: expectedSha,
      offset: resumeOffset,
      channel: ch2,
      chunkBytes: FILE_SHARE_CHUNK_BYTES,
    });
    assert.equal(res2.bytesSent, fileBytes.length - resumeOffset);
    const tailParts = ch2.frames.map((f) => decodeFileChunkFrame(f));
    assert.equal(tailParts[0].offset, resumeOffset);
    const combined = Buffer.concat([
      fileBytes.subarray(0, resumeOffset),
      ...tailParts.map((d) => d.payload),
    ]);
    assert.equal(sha256Node(combined), expectedSha);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Three-layer transport racing: LAN win, P2P win, mid-stream P2P disconnect -> Tunnel HTTP Range resume, SHA-256 verification, and V2/V3 hooks", async () => {
  const h = createHarness();
  try {
    const { origin } = await h.start();
    const cookie = await loginOwnerCookie(origin, h.secret);

    const payloadBytes = randomBytes(192 * 1024); // 3 x 64 KB
    const filePath = path.join(h.rootDir, "video-clip.mp4");
    writeFileSync(filePath, payloadBytes);
    const expectedSha = sha256Node(payloadBytes);

    const createRes = await fetch(`${origin}/api/ui/file-shares`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ filePath, ttlKey: "1h" }),
    });
    const { share } = await createRes.json();
    const metaRes = await fetch(`${origin}/api/file-share/${encodeURIComponent(share.token)}/meta`);
    const { meta } = await metaRes.json();

    // Case A: LAN Direct wins when LAN candidate responds to HEAD + GET Range
    const lanUrl = `${origin}/api/file-share/${encodeURIComponent(share.token)}/download?via=lan`;
    const lanResult = await downloadSharedFile({
      meta,
      token: share.token,
      origin,
      pageProtocol: "http:",
      pageHostname: "public.example.com",
      lanUrls: [lanUrl],
      rtcPeerConnectionCtor: undefined,
    });
    assert.equal(lanResult.transport, "lan");
    assert.equal(lanResult.verified, true);
    assert.equal(lanResult.sha256, expectedSha);
    assert.equal(lanResult.fallbackUsed, false);

    // Case B: LAN fails -> WebRTC DataChannel P2P wins with 64 KB binary frames
    function makeMockPeerCtor({ dropAfterChunks = Infinity } = {}) {
      return class MockRTCPeerConnection {
        constructor() {
          this.localDescription = null;
          this.connectionState = "new";
          this._dc = null;
        }
        createDataChannel(label) {
          const dc = {
            label,
            binaryType: "blob",
            bufferedAmountLowThreshold: 0,
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            send: (raw) => {
              const msg = JSON.parse(raw);
              if (msg.type === "file_pull") {
                const startOff = Number(msg.offset || 0);
                let cur = startOff;
                let sentChunks = 0;
                const pushNext = () => {
                  if (sentChunks >= dropAfterChunks) {
                    dc.onclose?.();
                    return;
                  }
                  if (cur >= payloadBytes.length) {
                    dc.onmessage?.({
                      data: JSON.stringify({ type: "file_done", token: share.token, offset: cur, sha256: expectedSha }),
                    });
                    return;
                  }
                  const slice = payloadBytes.subarray(cur, Math.min(payloadBytes.length, cur + FILE_SHARE_CHUNK_BYTES));
                  const frame = encodeFileChunkFrame(cur, slice);
                  cur += slice.length;
                  sentChunks += 1;
                  const ab = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
                  dc.onmessage?.({ data: ab });
                  setTimeout(pushNext, 2);
                };
                setTimeout(pushNext, 2);
              }
            },
            close() {},
          };
          this._dc = dc;
          return dc;
        }
        async createOffer() {
          return { type: "offer", sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n" };
        }
        async setLocalDescription(desc) {
          this.localDescription = desc;
        }
        async setRemoteDescription() {
          assert.equal(this._dc.binaryType, "arraybuffer", "DataChannel must use binaryType = 'arraybuffer'");
          setTimeout(() => this._dc.onopen?.(), 5);
        }
        async addIceCandidate() {}
        close() {}
      };
    }

    const fakeSignalFetch = async (input, init) => {
      const u = String(input);
      if (u.endsWith("/webrtc/signal")) {
        return new Response(
          JSON.stringify({ ok: true, peerId: "mock-peer-1", sdp: "v=0\r\n", candidates: [] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return fetch(input, init);
    };

    const p2pResult = await downloadSharedFile({
      meta,
      token: share.token,
      origin,
      pageProtocol: "https:",
      pageHostname: "tunnel.example.com",
      lanUrls: [], // Force LAN miss
      fetchImpl: fakeSignalFetch,
      rtcPeerConnectionCtor: makeMockPeerCtor({ dropAfterChunks: Infinity }),
    });
    assert.equal(p2pResult.transport, "p2p");
    assert.equal(p2pResult.verified, true);
    assert.equal(p2pResult.sha256, expectedSha);
    assert.equal(p2pResult.fallbackUsed, false);

    // Case C: LAN fails & P2P drops after 1st 64KB chunk -> Tunnel HTTP Range resumes from offset 65536!
    const observedRangeHeaders = [];
    const trackingFetch = async (input, init) => {
      const u = String(input);
      if (u.endsWith("/webrtc/signal")) {
        return new Response(
          JSON.stringify({ ok: true, peerId: "mock-peer-drop", sdp: "v=0\r\n", candidates: [] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (init?.headers?.Range) observedRangeHeaders.push(init.headers.Range);
      return fetch(input, init);
    };
    const fallbackResult = await downloadSharedFile({
      meta,
      token: share.token,
      origin,
      pageProtocol: "https:",
      pageHostname: "tunnel.example.com",
      lanUrls: [],
      maxP2pReconnects: 0,
      fetchImpl: trackingFetch,
      rtcPeerConnectionCtor: makeMockPeerCtor({ dropAfterChunks: 1 }),
    });
    assert.equal(fallbackResult.transport, "tunnel");
    assert.equal(fallbackResult.fallbackUsed, true);
    assert.equal(fallbackResult.resumedFromOffset, FILE_SHARE_CHUNK_BYTES);
    assert.deepEqual(observedRangeHeaders, [`bytes=${FILE_SHARE_CHUNK_BYTES}-`]);
    assert.equal(fallbackResult.verified, true);
    assert.equal(fallbackResult.sha256, expectedSha);

    // Case D: Pure-JS SHA-256 parity check & mismatch detection
    assert.equal(await sha256Hex(payloadBytes), expectedSha);
    await assert.rejects(
      () =>
        downloadSharedFile({
          meta: { ...meta, sha256: "0".repeat(64) },
          token: share.token,
          origin,
          pageProtocol: "https:",
          pageHostname: "tunnel.example.com",
          lanUrls: [],
          rtcPeerConnectionCtor: undefined,
        }),
      (err) => err?.code === "SHA256_MISMATCH"
    );

    // Case E: V2 Service Worker 206 hook & V3 edge offload hook contracts
    const swBridge = createSwRangeBridge({
      token: share.token,
      meta,
      fetchRange: async ({ start, end }) => payloadBytes.subarray(start, end + 1),
    });
    assert.equal(swBridge.supported, true);
    assert.equal(swBridge.chunkSize, FILE_SHARE_CHUNK_BYTES);
    assert.equal((await swBridge.readRange(0, 15)).byteLength, 16);

    assert.equal(resolveEdgeOffloadUrl(meta), null);
    assert.equal(
      resolveEdgeOffloadUrl({
        extensions: { edgeOffload: { enabled: true, provider: "r2", presignedUrl: "https://r2.example/obj" } },
      }),
      "https://r2.example/obj"
    );
  } finally {
    await h.stop();
  }
});

test("MCP tool surface stays lean: no new share_file tool and expose_port description complies with schema gate", () => {
  const registry = createToolRegistry({
    config: {
      state: {
        platform: process.platform,
        permissions: { ALLOW_READ: true, ALLOW_OPEN: true, ALLOW_WRITES: true, ALLOW_SHELL: true },
        allowedRoots: [],
      },
    },
    agentHub: {},
  });
  const tools = registry.descriptorsFor({ kind: "secret-key" });
  const names = tools.map((t) => t.name);
  assert.equal(names.includes("share_file"), false, "Must NOT add a new top-level share_file MCP tool");
  const exposePort = tools.find((t) => t.name === "expose_port");
  assert.ok(exposePort, "expose_port tool must exist");
  assert.ok(exposePort.description.length <= 140, `expose_port desc too long: ${exposePort.description.length}`);
  assert.ok(exposePort.description.includes("/f/<token>"), "expose_port desc should reference /f/<token>");
});

test("Playwright 7-viewport UI gate: Settings -> Temporary Files subpage (no new top tab, zero overflow, >=13px, <=3px, zero CLS) and /f/<token> landing page", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright unavailable");
    return;
  }

  const h = createHarness();
  const pyScriptPath = path.join(h.tmpRoot, "verify-temp-files-ui.py");
  try {
    const { origin } = await h.start();
    const demoFile = path.join(h.rootDir, "design-spec-very-long-filename-for-mobile-wrap-test.pdf");
    writeFileSync(demoFile, randomBytes(48 * 1024));

    const pyCode = `
import json, sys, urllib.request
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
secret = sys.argv[2]
demo_file = sys.argv[3]

viewports = [
    (375, 812),
    (768, 1024),
    (1024, 768),
    (1180, 820),
    (1440, 900),
    (2560, 1080),
    (812, 375),
]

with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context(viewport={"width": 375, "height": 812})
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)

    page.goto(f"{origin}/remote/chat#k={secret}", wait_until="networkidle")
    page.wait_for_selector("#mobile-bottom-nav", timeout=10000)

    # Assert strictly 4 top-level nav tabs (no new top tab!)
    nav_count = page.evaluate("""() => {
        const mob = document.querySelectorAll('#mobile-bottom-nav button[data-mobile-tab]').length;
        const desk = document.querySelectorAll('#desktop-left-rail button[data-mobile-tab]').length;
        return { mob, desk };
    }""")
    assert nav_count["mob"] == 4, f"Expected 4 mobile bottom tabs, got {nav_count}"
    assert nav_count["desk"] == 4, f"Expected 4 desktop rail tabs, got {nav_count}"

    # Open Settings tab -> Temporary Files subpage
    page.click('#mobile-bottom-nav button[data-mobile-tab="me"]')
    page.wait_for_selector('[data-action="me-open-subview"][data-me-subview="temp-files"]', timeout=5000)

    # Install CLS observer before navigating into temp-files subpage
    page.evaluate("""() => {
        window.__clsScore = 0;
        new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
                if (!entry.hadRecentInput) window.__clsScore += entry.value;
            }
        }).observe({ type: 'layout-shift', buffered: true });
    }""")

    page.click('[data-action="me-open-subview"][data-me-subview="temp-files"]')
    page.wait_for_selector('[data-me-subview="temp-files"] #temp-file-path-input', timeout=5000)

    # Create temporary file share from UI
    page.fill('#temp-file-path-input', demo_file)
    page.click('[data-action="temp-file-create"]')
    page.wait_for_selector('.temp-file-card', timeout=8000)

    # Open inline QR box & Extend TTL
    page.click('[data-action="temp-file-qr"]')
    page.wait_for_selector('.temp-file-qr-frame svg', timeout=5000)
    page.click('[data-action="temp-file-extend"]')
    page.wait_for_timeout(200)

    cls_score = page.evaluate("() => window.__clsScore || 0")
    assert cls_score <= 0.05, f"Unexpected layout shift CLS={cls_score}"

    share_url = page.get_attribute('[data-action="temp-file-copy"]', 'data-url')
    assert share_url and '/f/' in share_url, f"Invalid share URL: {share_url}"

    # Verify all 7 viewports: zero horizontal overflow, >=13px font, <=3px radius
    for vw, vh in viewports:
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(120)
        if page.locator('[data-me-subview="temp-files"]').count() == 0:
            if page.locator('#desktop-left-rail button[data-mobile-tab="me"]').is_visible():
                page.click('#desktop-left-rail button[data-mobile-tab="me"]')
            elif page.locator('#mobile-bottom-nav button[data-mobile-tab="me"]').is_visible():
                page.click('#mobile-bottom-nav button[data-mobile-tab="me"]')
            page.wait_for_selector('[data-action="me-open-subview"][data-me-subview="temp-files"]', timeout=5000)
            page.click('[data-action="me-open-subview"][data-me-subview="temp-files"]')
            page.wait_for_selector('[data-me-subview="temp-files"]', timeout=5000)

        diag = page.evaluate("""() => {
            const overflow = document.documentElement.scrollWidth - window.innerWidth;
            const smallFonts = [];
            const bigRadii = [];
            const nodes = document.querySelectorAll('[data-me-subview="temp-files"] *');
            for (const el of nodes) {
                const st = getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden') continue;
                const rect = el.getBoundingClientRect();
                if (rect.width === 0 || rect.height === 0) continue;
                const fs = parseFloat(st.fontSize || '13');
                if (el.childNodes.length && Array.from(el.childNodes).some(n => n.nodeType === 3 && n.textContent.trim())) {
                    if (fs < 12.9) smallFonts.push({ tag: el.tagName, cls: el.className, fs });
                }
                const br = parseFloat(st.borderTopLeftRadius || '0');
                if (br > 3.1 && br < 99) bigRadii.push({ tag: el.tagName, cls: el.className, br });
            }
            return { overflow, smallFonts, bigRadii };
        }""")
        assert diag["overflow"] <= 1, f"[{vw}x{vh}] horizontal overflow {diag['overflow']}px"
        assert len(diag["smallFonts"]) == 0, f"[{vw}x{vh}] fonts < 13px: {diag['smallFonts']}"
        assert len(diag["bigRadii"]) == 0, f"[{vw}x{vh}] radii > 3px: {diag['bigRadii']}"

    # Open public /f/<token> landing page on mobile & desktop viewports
    pub = browser.new_context(viewport={"width": 375, "height": 812}).new_page()
    pub.on("pageerror", lambda e: errors.append(str(e)))
    pub.goto(share_url, wait_until="networkidle")
    pub.wait_for_selector('#file-share-download-btn', timeout=8000)
    pub_diag = pub.evaluate("""() => ({
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        title: document.querySelector('.file-share-name')?.textContent || '',
        bodyText: document.body.innerText || ''
    })""")
    assert pub_diag["overflow"] <= 1, f"/f/<token> overflow: {pub_diag['overflow']}px"
    assert "design-spec-very-long-filename" in pub_diag["title"]
    assert "allowed" not in pub_diag["bodyText"], "Public page must not leak source folder"

    # Trigger download on landing page and confirm SHA-256 verified completion
    pub.click('#file-share-download-btn')
    pub.wait_for_selector('.file-share-status-line.is-ok', timeout=10000)
    pub.close()

    # Revoke card in Settings -> Temporary Files
    page.set_viewport_size({"width": 375, "height": 812})
    page.click('[data-action="temp-file-revoke"]')
    page.wait_for_selector('.temp-file-empty', timeout=5000)

    assert len(errors) == 0, f"Browser console/page errors: {errors}"
    browser.close()
print("PLAYWRIGHT_OK")
`;
    writeFileSync(pyScriptPath, pyCode, "utf8");
    const runRes = await runPythonAsync(pyBin, [pyScriptPath, origin, h.secret, demoFile], 120000);
    assert.equal(runRes.status, 0, `Playwright UI gate failed:\nSTDOUT:\n${runRes.stdout}\nSTDERR:\n${runRes.stderr}`);
    assert.ok(runRes.stdout.includes("PLAYWRIGHT_OK"));
    assert.equal(existsSync(demoFile), true, "Revoking via UI must NEVER delete source file");
  } finally {
    await h.stop();
  }
});
