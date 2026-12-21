import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import {
  buildOfflineShareHtml,
  createShareStore,
  isSensitiveArtifactPath,
  MAX_SNAPSHOT_ARTIFACT_BYTES,
  sanitizeSessionForShare,
} from "../../src/core/share-store.js";
import { createUiRouter } from "../../src/ui/api.js";
import { createBotStore } from "../../src/bots/store.js";

function makeTempDir(prefix = "lmcp-share-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeStubConfig(rootDir, extra = {}) {
  const artifactDir = path.join(rootDir, ".mcp-artifacts");
  fs.mkdirSync(artifactDir, { recursive: true });
  const workspaceDir = path.join(rootDir, "workspace");
  fs.mkdirSync(workspaceDir, { recursive: true });

  const state = {
    port: 0,
    host: "127.0.0.1",
    connectionMode: "tunnel",
    publicMcpUrl: "",
    secretKey: "test-owner-secret-key-123456",
    serverName: "TestHost",
    deviceId: "dev_test_01",
    version: "0.2.10",
    uiLanguage: "zh",
    artifactDir,
    auditDir: path.join(artifactDir, "audit"),
    allowedRoots: [workspaceDir],
    allowWrites: true,
    allowShell: true,
    allowUnsafeShell: false,
    allowScreenshot: true,
    allowOpen: true,
    allowAppleScript: false,
    allowGui: false,
    allowAgents: true,
    allowPublicShare: true,
    controlPin: "",
    ...extra,
  };

  return {
    state,
    workspaceDir,
    getCapabilities() {
      return {
        writes: state.allowWrites,
        shell: state.allowShell,
        agents: state.allowAgents,
        publicShare: state.allowPublicShare,
      };
    },
    async resolveAllowedPath(rawTarget) {
      const resolved = path.resolve(rawTarget);
      const rel = path.relative(workspaceDir, resolved);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error("Path outside allowed roots");
      }
      if (!fs.existsSync(resolved)) {
        throw new Error("File not found");
      }
      return fs.realpathSync(resolved);
    },
    onSecretRotated() {
      return () => {};
    },
    reload() {
      return false;
    },
  };
}

function makePngBuffer() {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=",
    "base64"
  );
}

test("createRuntimeConfig defaults ALLOW_PUBLIC_SHARE to true and hot-reloads to false", (t) => {
  const tmp = makeTempDir("lmcp-share-cfg-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envFile = path.join(tmp, ".env");
  fs.writeFileSync(envFile, "SECRET_KEY=abcdef123456\n", "utf8");

  const cfg = createRuntimeConfig({
    env: { ...process.env, LOCAL_MCP_ENV_FILE: envFile, ALLOW_PUBLIC_SHARE: undefined },
    cwd: tmp,
  });
  assert.equal(cfg.state.allowPublicShare, true);
  assert.equal(cfg.getCapabilities().publicShare, true);

  fs.writeFileSync(envFile, "SECRET_KEY=abcdef123456\nALLOW_PUBLIC_SHARE=0\n", "utf8");
  assert.equal(cfg.reload({ force: true }), true);
  assert.equal(cfg.state.allowPublicShare, false);
  assert.equal(cfg.getCapabilities().publicShare, false);

  fs.writeFileSync(envFile, "SECRET_KEY=abcdef123456\nALLOW_PUBLIC_SHARE=1\n", "utf8");
  assert.equal(cfg.reload({ force: true }), true);
  assert.equal(cfg.state.allowPublicShare, true);
});

test("shared conversation redacts known link credentials in titles and code while preserving ordinary links", async (t) => {
  const tmp = makeTempDir("lmcp-share-credentials-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const config = makeStubConfig(tmp);
  const text = "https://host.example/mcp?peer-token=peer-secret-456&client=ok\nhttps%3A%2F%2Fhost.example%2Fmcp%3Fsecret-key%3Dencoded-secret-123%26client%3Dok\n```\n" + config.state.secretKey + "\n```\nhttps://example.com/?page=42";
  const result = await sanitizeSessionForShare({
    config,
    detail: { title: `Account ${config.state.secretKey}`, timeline: [{ kind: "assistant", text }] },
  });
  const json = JSON.stringify(result);
  for (const secret of ["peer-secret-456", "encoded-secret-123", config.state.secretKey]) assert.equal(json.includes(secret), false);
  assert.ok(json.includes("https://example.com/?page=42"));
  assert.ok(text.includes("peer-secret-456"));
});

test("sanitizeSessionForShare redacts commands/stdout/paths, blocks .env, and enforces total 10 MB snapshot budget", async (t) => {
  const tmp = makeTempDir("lmcp-share-san-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfg = makeStubConfig(tmp);
  const ws = cfg.workspaceDir;

  const reportFile = path.join(ws, "report.md");
  const chartFile = path.join(ws, "chart.png");
  const bigFile = path.join(ws, "big-dump.txt");
  const envFile = path.join(ws, ".env");
  const unreferencedFile = path.join(ws, "unreferenced-secret.txt");

  fs.writeFileSync(reportFile, "# Weekly Report\nAll metrics green.\n", "utf8");
  fs.writeFileSync(chartFile, makePngBuffer());
  fs.writeFileSync(bigFile, "X".repeat(3000), "utf8");
  fs.writeFileSync(envFile, "DB_PASSWORD=super_secret_pw\n", "utf8");
  fs.writeFileSync(unreferencedFile, "PRIVATE_INTERNAL_NOTE", "utf8");

  const shareDir = path.join(tmp, "share-out");
  const detail = {
    id: "codex:s1",
    engine: "codex",
    title: "Weekly Analysis",
    cwd: ws,
    status: "ready",
    timeline: [
      {
        kind: "user",
        text: "Please analyze the data and generate the report.",
        time: "2026-12-14T08:00:00Z",
      },
      {
        kind: "process_group",
        count: 3,
        thinkingCount: 1,
        durationMs: 1200,
        settled: true,
        hasFinalOutput: true,
        steps: [
          {
            stepKind: "thinking",
            text: "Let me run curl with SECRET_THINKING_TOKEN on C:\\Users\\alice\\private",
          },
          {
            stepKind: "tool",
            variant: "bash",
            category: "shell",
            name: "run_command",
            summary: "curl -H 'Authorization: Bearer TOP_SECRET_CMD_TOKEN' https://internal.corp",
            inputPreview: "curl -H 'Authorization: Bearer TOP_SECRET_CMD_TOKEN' https://internal.corp",
            outputPreview: "RAW_STDOUT_SECRET_9999",
            status: "ok",
          },
          {
            stepKind: "tool",
            variant: "edit",
            category: "edit",
            name: "write_file",
            target: reportFile,
            inputPreview: "secret diff payload",
            status: "ok",
          },
          {
            stepKind: "tool",
            variant: "read",
            category: "read",
            name: "read_file",
            target: unreferencedFile,
            status: "ok",
          },
        ],
      },
      {
        kind: "assistant",
        text: [
          `Done! See [Report](${pathToFileURL(reportFile).href}#L1-L2),`,
          `![Chart](${chartFile}),`,
          `[Big Data](${pathToFileURL(bigFile).href}),`,
          `and ignore [${envFile}](${pathToFileURL(envFile).href}).`,
        ].join("\n"),
        time: "2026-12-14T08:01:00Z",
      },
    ],
  };

  assert.equal(MAX_SNAPSHOT_ARTIFACT_BYTES, 10 * 1024 * 1024);
  assert.equal(isSensitiveArtifactPath(envFile), true);

  // Use a 1024-byte total budget to verify total-size cap deterministically
  const res = await sanitizeSessionForShare({
    detail,
    config: cfg,
    shareDir,
    maxSnapshotBytes: 1024,
  });

  const serialized = JSON.stringify({ timeline: res.timeline, artifacts: res.artifacts });
  assert.equal(serialized.includes("TOP_SECRET_CMD_TOKEN"), false);
  assert.equal(serialized.includes("RAW_STDOUT_SECRET_9999"), false);
  assert.equal(serialized.includes("SECRET_THINKING_TOKEN"), false);
  assert.equal(serialized.includes("DB_PASSWORD"), false);
  assert.equal(serialized.includes("PRIVATE_INTERNAL_NOTE"), false);
  assert.equal(serialized.includes(ws), false);

  // Embedded user home paths in title & prose should be masked to ~/...
  const homeRes = await sanitizeSessionForShare({
    detail: {
      id: "codex:homepath",
      engine: "codex",
      title: "Work in C:\\Users\\alice\\Documents\\GitHub\\proj",
      cwd: ws,
      timeline: [
        { kind: "user", text: "Check `C:\\Users\\alice\\Documents\\GitHub\\proj` and /Users/bob/src/app" },
      ],
    },
    config: cfg,
  });
  assert.equal(homeRes.title.includes("alice"), false);
  assert.equal(homeRes.title.includes("~/Documents/GitHub/proj"), true);
  assert.equal(homeRes.timeline[0].text.includes("alice"), false);
  assert.equal(homeRes.timeline[0].text.includes("bob"), false);
  assert.equal(homeRes.timeline[0].text.includes("~/Documents/GitHub/proj"), true);
  assert.equal(homeRes.timeline[0].text.includes("~/src/app"), true);

  const pg = res.timeline.find((i) => i.kind === "process_group");
  assert.ok(pg);
  assert.equal(pg.count, 3);
  assert.deepEqual(
    pg.steps.map((s) => s.actionType),
    ["shell", "edit", "read"]
  );
  for (const s of pg.steps) {
    assert.equal(s.inputPreview, undefined);
    assert.equal(s.outputPreview, undefined);
    assert.equal(s.summary, undefined);
    assert.equal(s.target, undefined);
  }

  // Only the 3 safe referenced files should be allowlisted (.env and unreferencedFile excluded)
  assert.equal(res.artifacts.length, 3);
  const reportArt = res.artifacts.find((a) => a.name === "report.md");
  const chartArt = res.artifacts.find((a) => a.name === "chart.png");
  const bigArt = res.artifacts.find((a) => a.name === "big-dump.txt");
  assert.equal(reportArt?.snapshotStored, true);
  assert.equal(chartArt?.snapshotStored, true);
  assert.equal(bigArt?.snapshotStored, false);
  assert.ok(res.snapshotArtifactBytes <= 1024);

  const assistantMsg = res.timeline.find((i) => i.kind === "assistant");
  assert.match(assistantMsg.text, /\/artifacts\/a\d+\/report\.md#L1-L2/);
  assert.match(assistantMsg.text, /\/artifacts\/a\d+\/chart\.png/);
  assert.match(assistantMsg.text, /\[redacted\]/);

  const offlineHtml = await buildOfflineShareHtml({
    sharePayload: {
      title: res.title,
      allowDownload: true,
      artifacts: res.artifacts,
      timeline: res.timeline,
    },
    resolveArtifactFile: (id) => {
      const p = res.privateArtifactMap[id];
      return p?.sourcePath ? { filePath: p.sourcePath } : null;
    },
    lang: "zh",
  });
  assert.equal(offlineHtml.includes("TOP_SECRET_CMD_TOKEN"), false);
  assert.equal(offlineHtml.includes("执行命令"), true);
  assert.equal(offlineHtml.includes("data:image/png;base64,"), true);
});

test("share store supports 3d/7d/30d/never expiry, live fallback when source deleted, and blob cleanup", async (t) => {
  const tmp = makeTempDir("lmcp-share-life-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfg = makeStubConfig(tmp);
  const ws = cfg.workspaceDir;

  const docPath = path.join(ws, "summary.md");
  fs.writeFileSync(docPath, "# Snapshot Doc\nVersion 1\n", "utf8");

  let clock = Date.parse("2026-12-14T12:00:00Z");
  const store = createShareStore({ config: cfg, now: () => clock });
  t.after(() => store.dispose());

  let liveSession = {
    id: "codex:live1",
    engine: "codex",
    title: "Live Session",
    cwd: ws,
    version: "v1",
    status: "running",
    timeline: [
      { kind: "user", text: "Start work" },
      { kind: "assistant", text: `Draft ready: [summary.md](${pathToFileURL(docPath).href})` },
    ],
  };

  const created3d = await store.createShare({
    sessionId: "codex:live1",
    mode: "live",
    ttlKey: "3d",
    detail: liveSession,
  });
  assert.equal(created3d.ttlKey, "3d");
  assert.equal(Date.parse(created3d.expiresAt) - clock, 3 * 24 * 3600 * 1000);

  const createdNever = await store.createShare({
    sessionId: "codex:live1",
    mode: "snapshot",
    ttlKey: "never",
    detail: liveSession,
  });
  assert.equal(createdNever.expiresAt, null);

  // Advance live session to v2 and confirm live share picks it up
  liveSession = {
    ...liveSession,
    version: "v2",
    status: "ready",
    timeline: [
      ...liveSession.timeline,
      { kind: "assistant", text: "Step 2 finished." },
    ],
  };
  const liveView = await store.getPublicShare(created3d.token, {
    liveDetailLoader: () => liveSession,
  });
  assert.equal(liveView.sourceArchived, false);
  assert.equal(liveView.timeline.length, 3);

  // Now delete both original session AND original file on disk!
  fs.rmSync(docPath, { force: true });
  const archivedView = await store.getPublicShare(created3d.token, {
    liveDetailLoader: () => null,
  });
  assert.equal(archivedView.sourceArchived, true);
  assert.equal(archivedView.status, "archived");
  assert.equal(archivedView.timeline.length, 3);

  // Snapshot blob for summary.md is STILL readable even though source file was deleted!
  const artRes = await store.resolvePublicArtifact(created3d.token, archivedView.artifacts[0].id);
  assert.equal(artRes.found, true);
  assert.equal(artRes.available, true);
  assert.equal(artRes.fromSnapshot, true);
  assert.equal(fs.readFileSync(artRes.filePath, "utf8").includes("Snapshot Doc"), true);

  // Expire the 3d share by advancing clock 4 days; never share stays alive
  clock += 4 * 24 * 3600 * 1000;
  const expiredView = await store.getPublicShare(created3d.token, { liveDetailLoader: () => null });
  assert.equal(expiredView, null);
  const stillAlive = await store.getPublicShare(createdNever.token);
  assert.ok(stillAlive);

  const revoked = store.revokeAllShares();
  assert.equal(revoked.revokedCount, 1);
  assert.equal(store.getStats().activeCount, 0);
});

test("HTTP public share routes enforce hard switch, read-only isolation, download toggle, and HTML sandbox", async (t) => {
  const tmp = makeTempDir("lmcp-share-http-");
  const cfg = makeStubConfig(tmp);
  const ws = cfg.workspaceDir;

  const htmlFile = path.join(ws, "preview.html");
  const codeFile = path.join(ws, "hello.js");
  fs.writeFileSync(htmlFile, "<!doctype html><h1>Safe</h1><script>alert(1)</script>", "utf8");
  fs.writeFileSync(codeFile, "export const x = 42;\n", "utf8");

  const auth = createAuthService({ config: cfg });
  const audit = { record: async () => {} };
  const fakeSession = {
    id: "codex:demo",
    engine: "codex",
    title: "Demo Share",
    cwd: ws,
    version: "v1",
    status: "ready",
    timeline: [
      { kind: "user", text: `Build demo: https://host.example/mcp?secret-key=${cfg.state.secretKey}&client=example` },
      {
        kind: "process_group",
        count: 1,
        settled: true,
        hasFinalOutput: true,
        steps: [
          {
            stepKind: "tool",
            variant: "bash",
            summary: "npm run secret-deploy --token=XYZ999",
            inputPreview: "npm run secret-deploy --token=XYZ999",
            outputPreview: "deployed with secret XYZ999",
            status: "ok",
          },
        ],
      },
      {
        kind: "assistant",
        text: `Artifacts: [hello.js](${pathToFileURL(codeFile).href}#L1) and [preview.html](${pathToFileURL(htmlFile).href})\n[Peer](https://host.example/mcp?peer-token=peer-secret-456&client=demo)\n\`\`\`\nhttps://host.example/mcp?secret-key=old-secret-789\n\`\`\``,
      },
    ],
  };

  const uiRouter = createUiRouter({
    config: cfg,
    auth,
    audit,
    agentHub: null,
    homeDir: tmp,
    dbPath: path.join(tmp, "ui.db"),
    imgCacheDir: path.join(tmp, "img-cache"),
    attachmentsDir: path.join(tmp, "attachments"),
    sharesDir: path.join(tmp, "shares"),
  });
  uiRouter.sessionCtl.getSessionDetail = (sid) => (sid === "codex:demo" ? { session: fakeSession } : { session: null });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const handled = await uiRouter.handle(req, res, url);
    if (!handled && !res.headersSent) {
      res.writeHead(404).end("not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    uiRouter.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  // 1. Owner creates a preview-only share (allowDownload: false)
  const createRes = await fetch(`${base}/api/ui/shares`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-secret-key": cfg.state.secretKey,
    },
    body: JSON.stringify({
      sessionId: "codex:demo",
      mode: "snapshot",
      ttlKey: "7d",
      allowDownload: false,
    }),
  });
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  assert.equal(created.ok, true);
  assert.ok(created.share.token);
  const shareToken = created.share.token;

  // 2. Anonymous colleague can view /s/:token and /api/share/:token without secretKey
  const pageRes = await fetch(`${base}/s/${shareToken}`);
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get("x-robots-tag"), "noindex, nofollow");
  const pageHtml = await pageRes.text();
  assert.match(pageHtml, /lmcp-share-token/);

  const apiRes = await fetch(`${base}/api/share/${shareToken}`);
  assert.equal(apiRes.status, 200);
  const apiJson = await apiRes.json();
  assert.equal(apiJson.ok, true);
  assert.equal(JSON.stringify(apiJson).includes("XYZ999"), false);
  for (const secret of [cfg.state.secretKey, "peer-secret-456", "old-secret-789"]) {
    assert.equal(JSON.stringify(apiJson).includes(secret), false);
  }
  assert.match(JSON.stringify(apiJson), /REDACTED/);
  assert.match(fakeSession.timeline[0].text, new RegExp(cfg.state.secretKey));
  assert.equal(apiJson.share.artifacts.length, 2);

  // Older stored snapshots are sanitized at read time without rewriting them.
  const snapshotPath = path.join(tmp, "shares", created.share.shareId, "snapshot.json");
  const oldSnapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  oldSnapshot.timeline[0].text = "https://host.example/mcp?peer-token=legacy-secret-123&client=demo";
  fs.writeFileSync(snapshotPath, JSON.stringify(oldSnapshot), "utf8");
  const oldShare = await (await fetch(`${base}/api/share/${shareToken}`)).text();
  assert.equal(oldShare.includes("legacy-secret-123"), false);
  assert.ok(fs.readFileSync(snapshotPath, "utf8").includes("legacy-secret-123"));

  // 3. Anonymous colleague CANNOT mutate share or call /api/ui/*
  const postShare = await fetch(`${base}/api/share/${shareToken}`, { method: "POST" });
  assert.equal(postShare.status, 405);
  const sendUi = await fetch(`${base}/api/ui/sessions/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "codex:demo", text: "hack" }),
  });
  assert.equal(sendUi.status, 401);

  // 4. Artifact preview works by opaque ID only, download blocked when allowDownload=false, HTML raw is sandboxed
  const htmlArt = apiJson.share.artifacts.find((a) => a.name === "preview.html");
  const codeArt = apiJson.share.artifacts.find((a) => a.name === "hello.js");

  const codeDescRes = await fetch(`${base}/api/share/${shareToken}/artifact/${codeArt.id}`);
  assert.equal(codeDescRes.status, 200);
  const codeDesc = await codeDescRes.json();
  assert.equal(codeDesc.kind, "text");
  assert.equal(codeDesc.content.includes("export const x = 42"), true);
  assert.equal(codeDesc.downloadUrl, undefined);

  const blockedDl = await fetch(`${base}/api/share/${shareToken}/artifact/${codeArt.id}/raw?download=1`);
  assert.equal(blockedDl.status, 403);

  const htmlRaw = await fetch(`${base}/api/share/${shareToken}/artifact/${htmlArt.id}/raw`);
  assert.equal(htmlRaw.status, 200);
  assert.match(htmlRaw.headers.get("content-security-policy") || "", /sandbox/i);
  assert.match(htmlRaw.headers.get("content-disposition") || "", /attachment/i);

  const badId = await fetch(`${base}/api/share/${shareToken}/artifact/..%2F..%2F.env`);
  assert.equal(badId.status, 404);

  // 5. Offline HTML export works for owner
  const exportRes = await fetch(`${base}/api/ui/shares/export?shareId=${encodeURIComponent(created.share.shareId)}`, {
    headers: { "x-secret-key": cfg.state.secretKey },
  });
  assert.equal(exportRes.status, 200);
  const exportHtml = await exportRes.text();
  assert.equal(exportHtml.includes("XYZ999"), false);
  for (const secret of [cfg.state.secretKey, "peer-secret-456", "old-secret-789", "legacy-secret-123"]) {
    assert.equal(exportHtml.includes(secret), false);
  }
  assert.equal(exportHtml.includes("export const x = 42"), true);

  // 6. Flipping desktop hard switch OFF immediately cuts off all share pages & APIs
  cfg.state.allowPublicShare = false;
  assert.equal((await fetch(`${base}/s/${shareToken}`)).status, 403);
  assert.equal((await fetch(`${base}/api/share/${shareToken}`)).status, 403);
  assert.equal((await fetch(`${base}/api/share/${shareToken}/artifact/${codeArt.id}`)).status, 403);
  assert.equal(
    (
      await fetch(`${base}/api/ui/shares`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-secret-key": cfg.state.secretKey },
        body: JSON.stringify({ sessionId: "codex:demo" }),
      })
    ).status,
    403
  );

  // 7. Re-enabling switch restores share, and revoking kills it permanently
  cfg.state.allowPublicShare = true;
  assert.equal((await fetch(`${base}/api/share/${shareToken}`)).status, 200);
  const revokeRes = await fetch(`${base}/api/ui/shares/revoke`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-secret-key": cfg.state.secretKey },
    body: JSON.stringify({ shareId: created.share.shareId }),
  });
  assert.equal(revokeRes.status, 200);
  assert.equal((await fetch(`${base}/s/${shareToken}`)).status, 404);
  assert.equal((await fetch(`${base}/api/share/${shareToken}`)).status, 404);

  // A share created before a Bot binds must stop exposing its history, including
  // snapshots, artifacts and old segments after a handoff or Bot deletion.
  const makeShare = async (mode) => (await (await fetch(`${base}/api/ui/shares`, {
    method: "POST", headers: { "content-type": "application/json", "x-secret-key": cfg.state.secretKey },
    body: JSON.stringify({ sessionId: "codex:demo", mode, ttlKey: "7d" }),
  })).json()).share;
  const live = await makeShare("live");
  const snapshot = await makeShare("snapshot");
  assert.ok(live?.token && snapshot?.token);
  const bots = createBotStore({ dataDir: path.join(tmp, ".local-mcp"), deviceId: cfg.state.deviceId });
  bots.create({ botId: "private-bot", name: "Private" });
  const pendingPrivacy = bots.beginPrivateMemory("private-bot");
  const secondPendingPrivacy = bots.beginPrivateMemory("private-bot");
  assert.equal((await fetch(`${base}/api/share/${live.token}`)).status, 404);
  const blockedCreate = await fetch(`${base}/api/ui/shares`, { method: "POST", headers: { "content-type": "application/json", "x-secret-key": cfg.state.secretKey }, body: JSON.stringify({ sessionId: "codex:demo" }) });
  assert.equal(blockedCreate.status, 409);
  assert.equal((await blockedCreate.json()).code, "BOT_PRIVACY_PENDING");
  const shareList = await (await fetch(`${base}/api/ui/shares`, { headers: { "x-secret-key": cfg.state.secretKey } })).json();
  assert.equal(shareList.publicSharingBlocked, true);
  assert.equal(shareList.recoveryPath, "/api/ui/bots/privacy");
  const blockedRefresh = await fetch(`${base}/api/ui/shares/refresh`, { method: "POST", headers: { "content-type": "application/json", "x-secret-key": cfg.state.secretKey }, body: JSON.stringify({ shareId: snapshot.shareId, refreshSnapshot: false }) });
  assert.equal(blockedRefresh.status, 409);
  assert.equal((await blockedRefresh.json()).code, "BOT_PRIVACY_PENDING");
  const blockedExport = await fetch(`${base}/api/ui/shares/export?shareId=${snapshot.shareId}`, { headers: { "x-secret-key": cfg.state.secretKey } });
  assert.equal(blockedExport.status, 409);
  assert.equal((await blockedExport.json()).code, "BOT_PRIVACY_PENDING");
  const privacy = await (await fetch(`${base}/api/ui/bots/privacy`, { headers: { "x-secret-key": cfg.state.secretKey } })).json();
  assert.equal(privacy.publicSharingBlocked, true);
  assert.equal(privacy.pending.length, 2);
  const oldDetail = uiRouter.sessionCtl.getSessionDetail;
  uiRouter.sessionCtl.resolveSessionTarget = (sid) => sid === "codex:distillation" ? { session: { engine: "codex", sessionId: "distillation" } } : null;
  let marker = "wrong marker";
  uiRouter.sessionCtl.getSessionDetail = (sid) => sid === "codex:distillation" ? { session: { timeline: [{ kind: "user", text: marker }] } } : oldDetail(sid);
  const recover = () => fetch(`${base}/api/ui/bots/privacy/recover`, { method: "POST", headers: { "content-type": "application/json", "x-secret-key": cfg.state.secretKey }, body: JSON.stringify({ pendingId: pendingPrivacy, sessionKey: "codex:distillation" }) });
  assert.equal((await recover()).status, 400);
  marker = `[Bot MEMORY JOB ${pendingPrivacy}]`;
  assert.equal((await recover()).status, 200);
  assert.equal(bots.isPrivateSession("codex:distillation"), true);
  assert.equal((await fetch(`${base}/api/share/${live.token}`)).status, 404);
  bots.recordPrivateSession("private-bot", "codex", "distillation-second", secondPendingPrivacy);
  assert.equal((await fetch(`${base}/api/share/${live.token}`)).status, 200);
  bots.switchPointer("private-bot", { deviceId: cfg.state.deviceId, engine: "codex", sessionId: "old" }, 0);
  bots.switchPointer("private-bot", { deviceId: cfg.state.deviceId, engine: "codex", sessionId: "next" }, 1);
  bots.close();
  uiRouter.sessionCtl.sessionChains.getChainForSession = () => ({ allSessionKeys: ["codex:old", "codex:demo"] });
  fs.rmSync(path.join(tmp, ".local-mcp", "bots", "private-bot"), { recursive: true });
  for (const item of [live, snapshot]) {
    assert.equal((await fetch(`${base}/api/share/${item.token}`)).status, 404);
    assert.equal((await fetch(`${base}/api/share/${item.token}/artifact/a1`)).status, 404);
    assert.equal((await fetch(`${base}/api/ui/shares/export?shareId=${item.shareId}`, { headers: { "x-secret-key": cfg.state.secretKey } })).status, 404);
  }
  const blocked = await fetch(`${base}/api/ui/shares`, {
    method: "POST", headers: { "content-type": "application/json", "x-secret-key": cfg.state.secretKey },
    body: JSON.stringify({ sessionId: "codex:demo", mode: "snapshot" }),
  });
  assert.equal(blocked.status, 400);
  uiRouter.sessionCtl.sessionChains.getChainForSession = () => null;
  fakeSession.timeline.unshift({ kind: "user", text: "[Bot SOUL]\nprivate rule" });
  assert.equal((await fetch(`${base}/api/share/${live.token}`)).status, 404);
});

test("offline share HTML auto-collapses long user messages while keeping short ones expanded", async () => {
  const shortText = "Quick check on line 1\nline 2";
  const longText = Array.from({ length: 12 }, (_, i) => `Requirement line ${i + 1}: detail explanation for task`).join("\n");
  const sharePayload = {
    title: "Long User Message Collapse Test",
    allowDownload: false,
    artifacts: [],
    timeline: [
      { kind: "user", seq: 1, text: shortText },
      { kind: "user", seq: 2, text: longText },
      { kind: "assistant", seq: 3, text: "Acknowledged." },
    ],
  };

  const zhHtml = await buildOfflineShareHtml({ sharePayload, lang: "zh" });
  const enHtml = await buildOfflineShareHtml({ sharePayload, lang: "en" });
  const jaHtml = await buildOfflineShareHtml({ sharePayload, lang: "ja" });

  assert.equal((zhHtml.match(/data-action="toggle-user-msg"/g) || []).length, 1);
  assert.match(zhHtml, /class="msg-bubble is-collapsible is-collapsed" data-collapsed="true"/);
  assert.match(zhHtml, /展开全文/);
  assert.match(zhHtml, /"collapseMsg":"收起"/);
  assert.match(enHtml, /Show more/);
  assert.match(enHtml, /"collapseMsg":"Show less"/);
  assert.match(jaHtml, /全文を表示/);
  assert.match(jaHtml, /"collapseMsg":"折りたたむ"/);
  assert.match(zhHtml, /\.top-left\{[^}]*flex:1;overflow:hidden\}/);
});

test("share topbar CSS prevents mobile .brand-title overflow:visible from overlapping badge and actions", () => {
  const cssPath = path.resolve(process.cwd(), "src", "ui", "public", "styles.css");
  const css = fs.readFileSync(cssPath, "utf8");
  assert.match(css, /\.share-topbar\s*\{[^}]*overflow:\s*hidden;/s);
  assert.match(css, /\.share-topbar\s+\.brand-group\s*\{[^}]*overflow:\s*hidden;/s);
  assert.match(
    css,
    /\.share-topbar\s+\.share-title\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s
  );
  assert.match(css, /\.share-badge-extra\s*\{\s*display:\s*none;\s*\}/s);
});
