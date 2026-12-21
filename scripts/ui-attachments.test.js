import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import {
  buildCompressedFileName,
  buildPastedSnippet,
  COMPRESS_THRESHOLD_BYTES,
  computeScaledDimensions,
  compressVideoFileForUpload,
  runWithConcurrency,
  shouldCollapsePastedText,
  shouldCompressStaticImage,
  UPLOAD_CONCURRENCY,
} from "../src/ui/public/composer-attachments.js";
import {
  classifyAttachmentKind,
  createAttachmentStore,
  ensureGitExcludeEntry,
  isSafeInlinePreviewMime,
  MAX_ATTACHMENT_BYTES,
  resolveGitExcludePath,
  sanitizeAttachmentFileName,
  sanitizeSessionBucket,
  WORKSPACE_UPLOADS_DIRNAME,
} from "../src/ui/attachments.js";
import { createUiRouter } from "../src/ui/api.js";

test("composer-attachments smart compression and snippet boundaries", () => {
  assert.equal(shouldCompressStaticImage({ size: COMPRESS_THRESHOLD_BYTES, type: "image/png", name: "a.png" }), false);
  assert.equal(shouldCompressStaticImage({ size: COMPRESS_THRESHOLD_BYTES + 1, type: "image/png", name: "a.png" }), true);
  assert.equal(shouldCompressStaticImage({ size: 500_000, type: "image/jpeg", name: "b.jpg" }), true);
  assert.equal(shouldCompressStaticImage({ size: 500_000, type: "", name: "c.JPEG" }), true);

  assert.equal(shouldCompressStaticImage({ size: 500_000, type: "image/gif", name: "anim.gif" }), false);
  assert.equal(shouldCompressStaticImage({ size: 500_000, type: "image/svg+xml", name: "vec.svg" }), false);
  assert.equal(shouldCompressStaticImage({ size: 500_000, type: "image/webp", name: "already.webp" }), false);
  assert.equal(shouldCompressStaticImage({ size: 500_000, type: "application/pdf", name: "doc.pdf" }), false);

  assert.deepEqual(computeScaledDimensions(1600, 900, 1920), { width: 1600, height: 900, scaled: false });
  assert.deepEqual(computeScaledDimensions(3840, 2160, 1920), { width: 1920, height: 1080, scaled: true });
  assert.deepEqual(computeScaledDimensions(1080, 3840, 1920), { width: 540, height: 1920, scaled: true });

  assert.equal(buildCompressedFileName("screen.png", "image/webp"), "screen.webp");
  assert.equal(buildCompressedFileName("photo.JPEG", "image/jpeg"), "photo.jpg");
  assert.equal(buildCompressedFileName("clipboard", "image/webp"), "clipboard.webp");

  assert.equal(shouldCollapsePastedText("a".repeat(3000)), false);
  assert.equal(shouldCollapsePastedText("a".repeat(3001)), true);

  const snip = buildPastedSnippet("first header line\nsecond\nthird", 1);
  assert.equal(snip.charCount, 30);
  assert.equal(snip.lineCount, 3);
  assert.equal(snip.title, "first header line");
  assert.equal(snip.expanded, false);
});

test("video compression runs above 1MB including silent clips and falls back on unsupported, larger and timed-out recordings", async () => {
  const input = new File([new Uint8Array(1 * 1024 * 1024 + 1)], "clip.mp4", { type: "video/mp4" });
  const emptyMimeInput = new File([new Uint8Array(1 * 1024 * 1024 + 1)], "screen.mp4", { type: "" });
  const originalGlobals = { document: globalThis.document, MediaRecorder: globalThis.MediaRecorder, MediaStream: globalThis.MediaStream };
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  let outputBytes = 1024;
  let hasAudio = true;
  let audioOnly = false;
  let missingAudio = false;
  let shortRecording = false;
  let starts = 0;
  let durationSec = 4;
  let finish = true;
  const track = () => ({ stop() {} });
  let video;
  class FakeStream {
    constructor(tracks = []) { this.tracks = tracks; }
    getTracks() { return this.tracks; }
    getVideoTracks() { return this.tracks.slice(0, 1); }
    getAudioTracks() { return hasAudio ? [track()] : []; }
  }
  class FakeRecorder {
    static isTypeSupported() { return true; }
    constructor() { this.state = "inactive"; }
    start() { starts++; this.state = "recording"; }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob([new Uint8Array(outputBytes)]) });
      this.onstop?.();
    }
  }
  try {
    globalThis.MediaStream = FakeStream;
    globalThis.MediaRecorder = FakeRecorder;
    globalThis.document = {
      hidden: false, addEventListener() {}, removeEventListener() {},
      createElement(kind) {
        if (kind === "canvas") return { getContext: () => ({ drawImage() {} }), captureStream: () => new FakeStream([track()]) };
        video = { duration: durationSec, videoWidth: 1280, videoHeight: 720,
          load() {
            if (!this.src) return;
            if (this.onloadeddata) {
              if (audioOnly) this.videoWidth = this.videoHeight = 0;
              if (shortRecording) this.duration = 0.04;
              if (missingAudio) this.captureStream = () => ({ getTracks: () => [], getAudioTracks: () => [] });
              queueMicrotask(() => this.onloadeddata?.());
            } else queueMicrotask(() => this.onloadedmetadata?.());
          },
          captureStream: () => new FakeStream([track()]),
          async play() { if (finish) setTimeout(() => this.onended?.(), 0); },
          pause() {}, removeAttribute() { this.src = ""; } };
        return video;
      },
    };
    URL.createObjectURL = () => "blob:test";
    URL.revokeObjectURL = () => {};
    let result = await compressVideoFileForUpload(input, { timeoutMs: 100 });
    assert.equal(result.compressed, true);
    assert.equal(result.file.size, outputBytes);
    result = await compressVideoFileForUpload(emptyMimeInput, { timeoutMs: 100 });
    assert.equal(result.compressed, true);
    outputBytes = input.size + 1;
    result = await compressVideoFileForUpload(input, { timeoutMs: 100 });
    assert.equal(result.file, input);
    outputBytes = 1024;
    hasAudio = false;
    result = await compressVideoFileForUpload(input, { timeoutMs: 100 });
    assert.equal(result.compressed, true);
    assert.equal(result.file.size, outputBytes);
    durationSec = 180;
    result = await compressVideoFileForUpload(input, { timeoutMs: 100 });
    assert.equal(result.compressed, true);
    durationSec = 4;
    hasAudio = true;
    audioOnly = true;
    starts = 0;
    result = await compressVideoFileForUpload(input);
    assert.equal(starts, 2);
    assert.equal(result.file, input);
    audioOnly = false;
    missingAudio = true;
    result = await compressVideoFileForUpload(input, { timeoutMs: 100 });
    assert.equal(result.file, input);
    missingAudio = false;
    shortRecording = true;
    result = await compressVideoFileForUpload(input, { timeoutMs: 100 });
    assert.equal(result.file, input);
    shortRecording = false;
    finish = false;
    result = await compressVideoFileForUpload(input, { timeoutMs: 10 });
    assert.equal(result.file, input);
    FakeRecorder.isTypeSupported = () => false;
    result = await compressVideoFileForUpload(input, { timeoutMs: 10 });
    assert.equal(result.file, input);
  } finally {
    for (const [key, value] of Object.entries(originalGlobals)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

test("attachmentStore sanitizes traversal filenames, enforces limits, and serves safe preview MIME", async () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-att-test-"));
  try {
    const store = createAttachmentStore({ attachmentsDir: tmpRoot });

    const b1 = sanitizeSessionBucket("../evil/../../session:1");
    assert.ok(!b1.includes("..") && !b1.includes("/") && !b1.includes("\\"));

    assert.equal(sanitizeAttachmentFileName("../../.env", "text/plain"), "attachment.txt");
    assert.equal(sanitizeAttachmentFileName("..\\..\\secret.txt", "text/plain"), "secret.txt");
    assert.equal(sanitizeAttachmentFileName(".env.local", "text/plain"), "attachment.txt");
    assert.equal(classifyAttachmentKind("image/webp", "shot.webp"), "image");
    assert.equal(classifyAttachmentKind("application/pdf", "spec.pdf"), "file");
    assert.equal(isSafeInlinePreviewMime("image/webp"), true);
    assert.equal(isSafeInlinePreviewMime("image/svg+xml"), false);

    const saved = await store.saveAttachment({
      sessionId: "codex:../../escape",
      name: "../../../shot.webp",
      mimeType: "image/webp",
      buffer: Buffer.from("RIFFxxxxWEBP", "utf8"),
    });
    assert.ok(saved.id.startsWith("att_"));
    assert.ok(saved.path.startsWith(tmpRoot));
    assert.ok(existsSync(saved.path));
    assert.equal(readFileSync(saved.path, "utf8"), "RIFFxxxxWEBP");

    const resolved = await store.resolveAttachments([
      { id: saved.id, path: "C:\\Windows\\System32\\drivers\\etc\\hosts" },
      { id: "att_0000000000000000" },
      { id: "../not-valid" },
    ]);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].path, saved.path);

    await assert.rejects(
      () =>
        store.saveAttachment({
          sessionId: "codex:1",
          name: "huge.bin",
          mimeType: "application/octet-stream",
          buffer: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1),
        }),
      (err) => err?.statusCode === 413
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("UI router /api/ui/attachments/upload enforces auth, size limit, and injects verified paths on send", async () => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), "lmcp-ui-att-"));
  const sentPayloads = [];
  let agentsEnabled = true;

  const router = createUiRouter({
    config: {
      state: {
        secretKey: "test-secret-xyz",
        connectionMode: "tunnel",
        serverName: "test-host",
        uiLanguage: "zh",
        allowedRoots: [tmpHome],
        allowAgents: true,
        permissions: { ALLOW_AGENTS: true },
      },
      getCapabilities: () => ({ agents: agentsEnabled, writes: true, shell: false }),
      resolveAllowedPath: async (p) => p,
    },
    auth: {
      isDirectLoopback: () => false,
      hasValidSecretKey: (req, url) =>
        req.headers["x-secret-key"] === "test-secret-xyz" || url.searchParams.get("secret-key") === "test-secret-xyz",
      publicOrigin: () => "http://127.0.0.1:0",
    },
    audit: { record: async () => {} },
    agentHub: {
      probeAvailability: async () => [],
      listSessions: () => [],
      getSession: () => null,
      store: { listTasks: () => [] },
      events: { on: () => {}, off: () => {} },
      dispatchTask: async (payload) => {
        sentPayloads.push(payload);
        return { ok: true, task: { taskId: "t1", engine: "codex", sessionId: "s1" } };
      },
    },
    homeDir: tmpHome,
    dbPath: path.join(tmpHome, "ui.db"),
    attachmentsDir: path.join(tmpHome, "attachments"),
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const handled = await router.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Rejects unauthenticated upload
    const unauthRes = await fetch(`${baseUrl}/api/ui/attachments/upload?name=a.png`, {
      method: "POST",
      body: Buffer.from("png"),
    });
    assert.equal(unauthRes.status, 401);

    // 2. Rejects upload when allowAgents is disabled
    agentsEnabled = false;
    const forbidRes = await fetch(`${baseUrl}/api/ui/attachments/upload?name=a.png`, {
      method: "POST",
      headers: { "x-secret-key": "test-secret-xyz", "Content-Type": "image/png" },
      body: Buffer.from("png"),
    });
    assert.equal(forbidRes.status, 403);
    agentsEnabled = true;

    // 3. Rejects oversized upload (413) via Content-Length check without allocating 2 GiB in memory
    const bigResStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        `${baseUrl}/api/ui/attachments/upload?name=huge.bin`,
        {
          method: "POST",
          headers: {
            "x-secret-key": "test-secret-xyz",
            "Content-Type": "application/octet-stream",
            "Content-Length": String(MAX_ATTACHMENT_BYTES + 1024),
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on("error", reject);
      req.write(Buffer.from("x"));
      req.end();
    });
    assert.equal(bigResStatus, 413);

    // 4. Accepts valid raw binary upload & serves safe preview
    const upRes = await fetch(`${baseUrl}/api/ui/attachments/upload?sessionId=codex:s1&name=shot.webp&mime=image/webp`, {
      method: "POST",
      headers: { "x-secret-key": "test-secret-xyz", "Content-Type": "image/webp" },
      body: Buffer.from("RIFFWEBP"),
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.ok, true);
    assert.equal(upJson.attachment.name, "shot.webp");
    assert.ok(upJson.attachment.path.startsWith(path.join(tmpHome, "attachments")));

    const previewRes = await fetch(`${baseUrl}${upJson.attachment.previewUrl}`, {
      headers: { "x-secret-key": "test-secret-xyz" },
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get("content-type"), "image/webp");
    assert.equal(Buffer.from(await previewRes.arrayBuffer()).toString("utf8"), "RIFFWEBP");

    // 5. Forces Content-Disposition attachment on SVG/active content
    const svgUp = await fetch(`${baseUrl}/api/ui/attachments/upload?sessionId=codex:s1&name=bad.svg&mime=image/svg+xml`, {
      method: "POST",
      headers: { "x-secret-key": "test-secret-xyz", "Content-Type": "image/svg+xml" },
      body: Buffer.from("<svg><script>alert(1)</script></svg>"),
    });
    const svgJson = await svgUp.json();
    const svgPreview = await fetch(`${baseUrl}${svgJson.attachment.previewUrl}`, {
      headers: { "x-secret-key": "test-secret-xyz" },
    });
    assert.equal(svgPreview.headers.get("content-type"), "application/octet-stream");
    assert.match(svgPreview.headers.get("content-disposition") || "", /^attachment;/);

    // 6. Create session ignores forged attachment path and uses verified store path
    const createRes = await fetch(`${baseUrl}/api/ui/sessions/create`, {
      method: "POST",
      headers: { "x-secret-key": "test-secret-xyz", "Content-Type": "application/json" },
      body: JSON.stringify({
        engine: "codex",
        cwd: tmpHome,
        prompt: "",
        attachments: [
          { id: upJson.attachment.id, path: "C:\\Windows\\win.ini" },
          { id: "att_ffffffffffffffff", path: "C:\\Windows\\win.ini" },
        ],
        snippets: [{ title: "Log", content: "x".repeat(3100) }],
      }),
    });
    assert.equal(createRes.status, 200);
    assert.equal(sentPayloads.length, 1);
    const sentPrompt = sentPayloads[0].prompt;
    assert.ok(sentPrompt.includes(upJson.attachment.path));
    assert.ok(!sentPrompt.includes("win.ini"));
    assert.ok(sentPrompt.includes("[PASTED SNIPPET: Log]"));
    assert.ok(!sentPrompt.includes("test-secret-xyz"));
  } finally {
    router.close();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("composer-attachments exposes 250KB fast-path threshold and bounded runWithConcurrency", async () => {
  assert.equal(COMPRESS_THRESHOLD_BYTES, 250 * 1024);
  assert.equal(UPLOAD_CONCURRENCY, 4);
  assert.equal(shouldCompressStaticImage({ size: 240 * 1024, type: "image/png", name: "small.png" }), false);
  assert.equal(shouldCompressStaticImage({ size: 260 * 1024, type: "image/png", name: "big.png" }), true);

  let active = 0;
  let maxActive = 0;
  const results = await runWithConcurrency([10, 20, 30, 40, 50, 60], 3, async (val) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 15));
    active -= 1;
    return val * 2;
  });
  assert.ok(maxActive <= 3 && maxActive >= 2, `Expected concurrency 2..3, got ${maxActive}`);
  assert.deepEqual(
    results.map((r) => r.value),
    [20, 40, 60, 80, 100, 120]
  );
});

test("workspace .local-mcp-uploads landing, git exclude idempotency (repo & worktree), streaming write, and cwd ownership validation", async () => {
  const tmpRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "lmcp-ws-att-")));
  const repoDir = path.join(tmpRoot, "repo");
  const wtDir = path.join(tmpRoot, "wt-feature");
  const outsideDir = path.join(tmpRoot, "outside");
  const fallbackDir = path.join(tmpRoot, "fallback-att");

  mkdirSync(path.join(repoDir, ".git", "worktrees", "wt-feature"), { recursive: true });
  mkdirSync(path.join(repoDir, ".git", "info"), { recursive: true });
  writeFileSync(path.join(repoDir, ".git", "info", "exclude"), "# base\n*.log\n", "utf8");
  mkdirSync(wtDir, { recursive: true });
  writeFileSync(
    path.join(wtDir, ".git"),
    `gitdir: ${path.join(repoDir, ".git", "worktrees", "wt-feature")}\n`,
    "utf8"
  );
  writeFileSync(path.join(repoDir, ".git", "worktrees", "wt-feature", "commondir"), "../..\n", "utf8");
  mkdirSync(outsideDir, { recursive: true });

  // Verify git exclude path resolution for repo & worktree
  assert.equal(await resolveGitExcludePath(repoDir), path.join(repoDir, ".git", "info", "exclude"));
  assert.equal(await resolveGitExcludePath(wtDir), path.join(repoDir, ".git", "info", "exclude"));
  assert.equal(await resolveGitExcludePath(outsideDir), "");

  // Verify idempotent concurrent exclude writes
  await Promise.all([
    ensureGitExcludeEntry(wtDir),
    ensureGitExcludeEntry(wtDir),
    ensureGitExcludeEntry(repoDir),
  ]);
  const excludeContent = readFileSync(path.join(repoDir, ".git", "info", "exclude"), "utf8");
  const matches = excludeContent.match(/\.local-mcp-uploads\//g) || [];
  assert.equal(matches.length, 1, "Exclude entry must be appended idempotently once");

  // Verify streaming write & size enforcement
  const store = createAttachmentStore({ attachmentsDir: fallbackDir, maxBytes: 1024 });
  const streamSaved = await store.saveAttachmentStream({
    sessionId: "codex:ws-1",
    workspaceDir: wtDir,
    name: "diagram.webp",
    mimeType: "image/webp",
    stream: Readable.from([Buffer.from("RIFF"), Buffer.from("WEBP")]),
  });
  assert.ok(streamSaved.path.startsWith(path.join(wtDir, WORKSPACE_UPLOADS_DIRNAME)));
  assert.equal(streamSaved.relativePath.startsWith(`${WORKSPACE_UPLOADS_DIRNAME}/`), true);
  assert.equal(readFileSync(streamSaved.path, "utf8"), "RIFFWEBP");

  await assert.rejects(
    () =>
      store.saveAttachmentStream({
        sessionId: "codex:ws-1",
        workspaceDir: wtDir,
        name: "too-big.bin",
        mimeType: "application/octet-stream",
        stream: Readable.from([Buffer.alloc(600), Buffer.alloc(600)]),
      }),
    (err) => err?.statusCode === 413
  );

  // Router end-to-end: sessionId resolves cwd -> lands in <cwd>/.local-mcp-uploads, forged cwd outside allowedRoots falls back safely
  const homeDir = path.join(tmpRoot, "home");
  mkdirSync(path.join(homeDir, ".codex", "sessions", "2026", "12", "11"), { recursive: true });
  const sid = "019f2222-3333-7444-8555-666666666666";
  writeFileSync(
    path.join(homeDir, ".codex", "sessions", "2026", "12", "11", `rollout-2026-12-11T10-00-00-${sid}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: repoDir } }) +
      "\n" +
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Inspect attachment workspace" } }) +
      "\n",
    "utf8"
  );

  const sentPayloads = [];
  const router = createUiRouter({
    config: {
      state: {
        secretKey: "ws-att-secret",
        connectionMode: "tunnel",
        serverName: "test-host",
        uiLanguage: "zh",
        allowedRoots: [repoDir, wtDir],
        allowAgents: true,
        permissions: { ALLOW_AGENTS: true },
      },
      getCapabilities: () => ({ agents: true, writes: true, shell: false }),
      resolveAllowedPath: async (p) => path.resolve(p),
    },
    auth: {
      isDirectLoopback: () => false,
      hasValidSecretKey: (req) => req.headers["x-secret-key"] === "ws-att-secret",
      publicOrigin: () => "http://127.0.0.1:0",
    },
    audit: { record: async () => {} },
    agentHub: {
      probeEngines: () => [],
      probeAvailability: async () => [],
      listSessions: () => [],
      getSession: () => null,
      store: { listTasks: () => [], listRegistered: () => [], onOutputChunk: () => () => {} },
      events: { on: () => {}, off: () => {} },
      dispatchTask: async (payload) => {
        sentPayloads.push(payload);
        return { ok: true, task: { taskId: "t1", engine: "codex", sessionId: sid } };
      },
    },
    homeDir,
    dbPath: path.join(tmpRoot, "ui.db"),
    attachmentsDir: fallbackDir,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const handled = await router.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Session's own cwd wins over forged client cwd
    const upSession = await fetch(
      `${baseUrl}/api/ui/attachments/upload?sessionId=${encodeURIComponent(`codex:${sid}`)}&cwd=${encodeURIComponent(outsideDir)}&name=shot.webp&mime=image/webp`,
      {
        method: "POST",
        headers: { "x-secret-key": "ws-att-secret", "Content-Type": "image/webp" },
        body: Buffer.from("RIFFWS"),
      }
    );
    assert.equal(upSession.status, 200);
    const upJson = await upSession.json();
    assert.ok(upJson.attachment.path.startsWith(path.join(repoDir, WORKSPACE_UPLOADS_DIRNAME)));
    assert.ok(existsSync(upJson.attachment.path));

    // Preview serves workspace attachment with auth
    const previewUnauth = await fetch(`${baseUrl}${upJson.attachment.previewUrl}`);
    assert.equal(previewUnauth.status, 401);
    const previewAuth = await fetch(`${baseUrl}${upJson.attachment.previewUrl}`, {
      headers: { "x-secret-key": "ws-att-secret" },
    });
    assert.equal(previewAuth.status, 200);
    assert.equal(await previewAuth.text(), "RIFFWS");

    // Outside cwd with unknown session falls back to fallbackDir (never writes to outsideDir)
    const upFallback = await fetch(
      `${baseUrl}/api/ui/attachments/upload?sessionId=codex:unknown&cwd=${encodeURIComponent(outsideDir)}&name=note.txt&mime=text/plain`,
      {
        method: "POST",
        headers: { "x-secret-key": "ws-att-secret", "Content-Type": "text/plain" },
        body: Buffer.from("hello"),
      }
    );
    assert.equal(upFallback.status, 200);
    const fbJson = await upFallback.json();
    assert.ok(fbJson.attachment.path.startsWith(fallbackDir));
    assert.equal(existsSync(path.join(outsideDir, WORKSPACE_UPLOADS_DIRNAME)), false);

    // buildEnhancedPrompt places exact path cleanly without trailing quotes
    const createRes = await fetch(`${baseUrl}/api/ui/sessions/create`, {
      method: "POST",
      headers: { "x-secret-key": "ws-att-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        engine: "codex",
        cwd: repoDir,
        prompt: "Read the screenshot",
        attachments: [{ id: upJson.attachment.id }],
      }),
    });
    assert.equal(createRes.status, 200);
    assert.equal(sentPayloads.length, 1);
    const lines = sentPayloads[0].prompt.split(/\r?\n/).map((l) => l.trim());
    assert.ok(lines.includes(upJson.attachment.path), "Attachment exact path must appear cleanly on its own line");
  } finally {
    router.close();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("uploaded .webp in .local-mcp-uploads serves HTTP 200 image/webp across attachments/file, workspace/file-raw preview+raw, server restart, octet-stream mobile upload, room upload, and peer forwarding", async (t) => {
  const tmpRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "lmcp-webp-e2e-")));
  const parentAllowedRoot = path.join(tmpRoot, "GitHub");
  const repoDir = path.join(parentAllowedRoot, "local-mcp");
  const homeDir = path.join(tmpRoot, "home");
  const fallbackDir = path.join(homeDir, ".local-mcp", "attachments");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  // Valid minimal RIFF/WEBP payload (VP8X header)
  const webpPayload = Buffer.concat([
    Buffer.from("RIFF", "ascii"),
    Buffer.from([0x24, 0x00, 0x00, 0x00]),
    Buffer.from("WEBPVP8X", "ascii"),
    Buffer.from([0x0a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    Buffer.from("VP8L", "ascii"),
    Buffer.from([0x06, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x00, 0x00]),
  ]);

  const makeRouterAndServer = (allowedRoots, extraOpts = {}) => {
    const router = createUiRouter({
      config: {
        state: {
          secretKey: "webp-test-secret",
          connectionMode: "tunnel",
          serverName: "webp-host",
          deviceId: "dev_self_webp",
          uiLanguage: "zh",
          allowedRoots,
          allowAgents: true,
          sensitivePathGuard: true,
          permissions: { ALLOW_AGENTS: true },
        },
        getCapabilities: () => ({ agents: true, writes: true, shell: false }),
        resolveAllowedPath: async (p) => {
          const resolved = path.resolve(p);
          if (!allowedRoots.some((r) => {
            const rel = path.relative(path.resolve(r), resolved);
            return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
          })) {
            throw new Error(`Path "${resolved}" is outside LOCAL_CONTROL_ROOTS.`);
          }
          return resolved;
        },
      },
      auth: {
        isDirectLoopback: () => false,
        hasValidSecretKey: (req) => req.headers["x-secret-key"] === "webp-test-secret",
        publicOrigin: () => "http://127.0.0.1:0",
      },
      audit: { record: async () => {} },
      agentHub: {
        probeEngines: () => [],
        probeAvailability: async () => [],
        listSessions: () => [],
        getSession: () => null,
        store: { listTasks: () => [], listRegistered: () => [], onOutputChunk: () => () => {} },
        events: { on: () => {}, off: () => {} },
      },
      homeDir,
      dbPath: path.join(tmpRoot, "ui.db"),
      attachmentsDir: fallbackDir,
      enableRoomScheduleTimer: false,
      ...extraOpts,
    });
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const handled = await router.handle(req, res, url);
      if (!handled) res.writeHead(404).end("Not Found");
    });
    return { router, server };
  };

  // Start server #1 with parentAllowedRoot (simulating LOCAL_CONTROL_ROOTS=~/Documents/GitHub)
  const inst1 = makeRouterAndServer([parentAllowedRoot]);
  await new Promise((resolve) => inst1.server.listen(0, "127.0.0.1", resolve));
  const baseUrl1 = `http://127.0.0.1:${inst1.server.address().port}`;
  const hdrs = { "x-secret-key": "webp-test-secret" };

  let uploadedWebp = null;
  let uploadedOctetWebp = null;
  let roomUploadedWebp = null;

  try {
    // 1. Standard .webp upload into <repoDir>/.local-mcp-uploads/
    const up1 = await fetch(
      `${baseUrl1}/api/ui/attachments/upload?sessionId=antigravity:s1&cwd=${encodeURIComponent(repoDir)}&name=Screenshot_20261217_232921.webp&mime=image/webp`,
      {
        method: "POST",
        headers: { ...hdrs, "Content-Type": "image/webp" },
        body: webpPayload,
      }
    );
    assert.equal(up1.status, 200);
    uploadedWebp = (await up1.json()).attachment;
    assert.ok(uploadedWebp.path.startsWith(path.join(repoDir, WORKSPACE_UPLOADS_DIRNAME)));
    assert.equal(uploadedWebp.mimeType, "image/webp");

    // 2. Mobile WebView upload where File.type is empty -> application/octet-stream
    const up2 = await fetch(
      `${baseUrl1}/api/ui/attachments/upload?sessionId=antigravity:s1&cwd=${encodeURIComponent(repoDir)}&name=Screenshot_20261217_232929.webp&mime=application/octet-stream`,
      {
        method: "POST",
        headers: { ...hdrs, "Content-Type": "application/octet-stream" },
        body: webpPayload,
      }
    );
    assert.equal(up2.status, 200);
    uploadedOctetWebp = (await up2.json()).attachment;
    assert.equal(uploadedOctetWebp.mimeType, "image/webp", "Extension inference must fix empty/octet-stream MIME for .webp");

    // 3. Group chat upload (sessionId=room:<roomId>, no explicit cwd -> resolves room.cwd)
    const createdRoom = inst1.router.roomService.createRoom({ title: "Media Room", cwd: repoDir });
    const upRoom = await fetch(
      `${baseUrl1}/api/ui/attachments/upload?sessionId=${encodeURIComponent(`room:${createdRoom.room.id}`)}&name=room-shot.webp&mime=image/webp`,
      {
        method: "POST",
        headers: { ...hdrs, "Content-Type": "image/webp" },
        body: webpPayload,
      }
    );
    assert.equal(upRoom.status, 200);
    roomUploadedWebp = (await upRoom.json()).attachment;
    assert.ok(roomUploadedWebp.path.startsWith(path.join(repoDir, WORKSPACE_UPLOADS_DIRNAME)));

    // 4. Verify all three fetch paths on live instance #1
    for (const urlPath of [
      `/api/ui/attachments/file?id=${encodeURIComponent(uploadedWebp.id)}`,
      `/api/ui/attachments/file?id=${encodeURIComponent(uploadedOctetWebp.id)}`,
      `/api/ui/workspace/file-raw?path=${encodeURIComponent(uploadedWebp.path)}&mode=preview&w=1600`,
      `/api/ui/workspace/file-raw?path=${encodeURIComponent(uploadedWebp.path)}&mode=raw`,
    ]) {
      const r = await fetch(`${baseUrl1}${urlPath}`, { headers: hdrs });
      assert.equal(r.status, 200, `Expected HTTP 200 for ${urlPath}, got ${r.status}`);
      assert.equal(r.headers.get("content-type"), "image/webp", `Expected image/webp for ${urlPath}`);
      const bytes = Buffer.from(await r.arrayBuffer());
      assert.deepEqual(bytes, webpPayload, `Bytes mismatch for ${urlPath}`);
    }
  } finally {
    inst1.router.close();
    await new Promise((resolve) => inst1.server.close(resolve));
  }

  // 5. Simulate server restart / reload (fresh in-memory attachmentStore, allowedRoots only has parentAllowedRoot!)
  const { createPeerMcpGateway } = await import("../src/peers/mcp-gateway.js");
  const { createPeerStore } = await import("../src/peers/store.js");
  const peerStore = createPeerStore({
    config: { state: { deviceId: "dev_self_webp", serverName: "webp-host", secretKey: "webp-test-secret" } },
    artifactDir: tmpRoot,
    allowMemoryFallback: true,
  });
  const peerGateway = createPeerMcpGateway({
    config: { state: { deviceId: "dev_self_webp", serverName: "webp-host", secretKey: "webp-test-secret" } },
    peerStore,
  });
  const inst2 = makeRouterAndServer([parentAllowedRoot], { peerGateway, peerStore });
  peerGateway.attach({ uiRouter: inst2.router });
  await new Promise((resolve) => inst2.server.listen(0, "127.0.0.1", resolve));
  const baseUrl2 = `http://127.0.0.1:${inst2.server.address().port}`;
  t.after(async () => {
    peerGateway.close();
    inst2.router.close();
    await new Promise((resolve) => inst2.server.close(resolve));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // Also test cold-restart lookup when index.json is deleted (pre-existing uploads found via 1-level child workspace scan!)
  rmSync(path.join(fallbackDir, "index.json"), { force: true });

  for (const urlPath of [
    `/api/ui/attachments/file?id=${encodeURIComponent(uploadedWebp.id)}`,
    `/api/ui/attachments/file?id=${encodeURIComponent(roomUploadedWebp.id)}`,
    `/api/ui/workspace/file-raw?path=${encodeURIComponent(uploadedWebp.path)}&mode=preview&w=1600`,
    `/api/ui/workspace/file-raw?path=${encodeURIComponent(uploadedWebp.path)}&mode=raw`,
    `/api/peers/dev_self_webp/ui/attachments/file?id=${encodeURIComponent(uploadedWebp.id)}`,
    `/api/peers/dev_self_webp/ui/workspace/file-raw?path=${encodeURIComponent(uploadedWebp.path)}&mode=preview&w=1600`,
  ]) {
    const r = await fetch(`${baseUrl2}${urlPath}`, { headers: hdrs });
    assert.equal(r.status, 200, `Expected HTTP 200 after restart for ${urlPath}, got ${r.status}`);
    assert.equal(r.headers.get("content-type"), "image/webp", `Expected image/webp after restart for ${urlPath}`);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), webpPayload);
  }
});
