import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { createAgentHub } from "../src/agents/hub.js";
import { createAuditLogger } from "../src/core/audit.js";
import { createAuthService } from "../src/core/auth.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { createUiRouter } from "../src/ui/api.js";
import { launchRequiredChromium } from "./tests/playwright-test-helpers.mjs";

const require = createRequire(import.meta.url);

function loadPlaywrightNode() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
  candidates.push("playwright");
  try {
    const whichCmd = process.platform === "win32" ? "where" : "which";
    const res = spawnSync(whichCmd, ["playwright-cli"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    const binPath = String(res.stdout || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (binPath && existsSync(binPath)) {
      const resolved = realpathSync(binPath);
      candidates.push(path.resolve(path.dirname(resolved), "node_modules", "playwright"));
    }
  } catch {}
  for (const mod of candidates) {
    try {
      const pw = require(mod);
      if (pw?.chromium) return pw;
    } catch {}
  }
  return null;
}

async function startTestUiServer(t, { allowWrites = true } = {}) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-wb-files-snap-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const outside = path.join(tmpRoot, "outside");
  const runtimeMeta = path.join(tmpRoot, "runtime-meta");
  const agSid = "aaaa1111-2222-4333-8444-bbbbbbbbbbbb";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(runtimeMeta, { recursive: true });
  writeFileSync(path.join(outside, "external.txt"), "keep-me", "utf8");
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Workspace files test" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Ready to manage files." }),
    ].join("\n") + "\n",
    "utf8"
  );

  const secret = "wb-files-snap-secret-12345";
  const config = createRuntimeConfig({
    cwd: runtimeMeta,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: allowWrites ? "1" : "0",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "FilesSnapHost",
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
          probe: () => ({
            engine: "antigravity",
            installed: true,
            available: true,
            running: true,
            supportsPush: true,
            foregroundPush: true,
          }),
        },
      ],
    ]),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  srv.on("upgrade", (req, socket, head) => router.handleUpgrade(req, socket, head));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];
  assert.ok(cookiePair.includes("="));

  const api = async (urlPath, opts = {}) => {
    const res = await fetch(`${origin}${urlPath}`, {
      ...opts,
      headers: {
        cookie: cookiePair,
        ...(opts.body ? { "content-type": "application/json" } : {}),
        ...(opts.headers || {}),
      },
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  const sessionUrl = `${origin}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/${agSid}`;
  return { origin, cookiePair, sessionUrl, repo, outside, api };
}

test("Workspace create & delete APIs enforce validation, safety guards, and batch deletion", async (t) => {
  const { repo, outside, api } = await startTestUiServer(t, { allowWrites: true });

  const list0 = await api(`/api/ui/workspace/files?cwd=${encodeURIComponent(repo)}`);
  assert.equal(list0.status, 200);
  assert.equal(list0.data.writable, true);
  assert.deepEqual(list0.data.entries, []);

  const dirRes = await api("/api/ui/workspace/create", {
    method: "POST",
    body: JSON.stringify({ cwd: repo, kind: "dir", name: "src/components" }),
  });
  assert.equal(dirRes.status, 201);
  assert.equal(dirRes.data.ok, true);
  assert.equal(dirRes.data.entry.kind, "dir");
  assert.equal(dirRes.data.entry.relPath, "src/components");
  assert.equal(existsSync(path.join(repo, "src", "components")), true);

  const fileRes = await api("/api/ui/workspace/create", {
    method: "POST",
    body: JSON.stringify({ cwd: repo, sub: "src", kind: "file", name: "index.js", content: "export const ok = 1;\n" }),
  });
  assert.equal(fileRes.status, 201);
  assert.equal(fileRes.data.entry.relPath, "src/index.js");
  assert.equal(readFileSync(path.join(repo, "src", "index.js"), "utf8"), "export const ok = 1;\n");

  const dupRes = await api("/api/ui/workspace/create", {
    method: "POST",
    body: JSON.stringify({ cwd: repo, sub: "src", kind: "file", name: "index.js", content: "overwritten" }),
  });
  assert.equal(dupRes.status, 409);
  assert.equal(dupRes.data.code, "ALREADY_EXISTS");
  assert.equal(readFileSync(path.join(repo, "src", "index.js"), "utf8"), "export const ok = 1;\n");

  for (const badName of ["", ".", "..", "../escape.txt", "a/../b.txt", ".env", ".env.local", "dir/.env"]) {
    const badRes = await api("/api/ui/workspace/create", {
      method: "POST",
      body: JSON.stringify({ cwd: repo, kind: "file", name: badName }),
    });
    assert.equal(badRes.status, 400, `Expected 400 for bad name '${badName}', got ${badRes.status}`);
  }

  writeFileSync(path.join(repo, ".env"), "SECRET=1\n", "utf8");
  for (const forbidden of [repo, path.join(outside, "external.txt"), path.join(repo, ".env")]) {
    const delBad = await api("/api/ui/workspace/delete", {
      method: "POST",
      body: JSON.stringify({ cwd: repo, paths: [forbidden] }),
    });
    assert.equal(delBad.status, 403, `Expected 403 deleting '${forbidden}', got ${delBad.status}`);
  }
  assert.equal(existsSync(path.join(outside, "external.txt")), true);
  assert.equal(existsSync(path.join(repo, ".env")), true);

  const linkPath = path.join(repo, "ext-link.txt");
  try {
    symlinkSync(path.join(outside, "external.txt"), linkPath);
    const delLink = await api("/api/ui/workspace/delete", {
      method: "POST",
      body: JSON.stringify({ cwd: repo, paths: [linkPath] }),
    });
    assert.equal(delLink.status, 200);
    assert.equal(delLink.data.deletedCount, 1);
    assert.equal(existsSync(linkPath), false);
    assert.equal(existsSync(path.join(outside, "external.txt")), true);
  } catch {
    // Symlinks may require elevated privileges on some Windows setups
  }

  await api("/api/ui/workspace/create", {
    method: "POST",
    body: JSON.stringify({ cwd: repo, kind: "file", name: "README.md" }),
  });
  const batchDel = await api("/api/ui/workspace/delete", {
    method: "POST",
    body: JSON.stringify({
      cwd: repo,
      paths: [
        path.join(repo, "src"),
        path.join(repo, "src", "index.js"),
        path.join(repo, "README.md"),
      ],
    }),
  });
  assert.equal(batchDel.status, 200);
  assert.equal(batchDel.data.ok, true);
  assert.equal(batchDel.data.deletedCount, 2);
  assert.equal(existsSync(path.join(repo, "src")), false);
  assert.equal(existsSync(path.join(repo, "README.md")), false);
});

test("Workspace create & delete APIs are blocked when ALLOW_WRITES=0", async (t) => {
  const { repo, api } = await startTestUiServer(t, { allowWrites: false });
  writeFileSync(path.join(repo, "keep.txt"), "hello", "utf8");

  const list = await api(`/api/ui/workspace/files?cwd=${encodeURIComponent(repo)}`);
  assert.equal(list.status, 200);
  assert.equal(list.data.writable, false);

  const createRes = await api("/api/ui/workspace/create", {
    method: "POST",
    body: JSON.stringify({ cwd: repo, kind: "file", name: "blocked.txt" }),
  });
  assert.equal(createRes.status, 403);

  const deleteRes = await api("/api/ui/workspace/delete", {
    method: "POST",
    body: JSON.stringify({ cwd: repo, paths: [path.join(repo, "keep.txt")] }),
  });
  assert.equal(deleteRes.status, 403);
  assert.equal(existsSync(path.join(repo, "keep.txt")), true);
});

test("isolated DOM exercises real pane snap targets at 552 and 280 pixels", async (t) => {
  const browser = await launchRequiredChromium(t, loadPlaywrightNode());
  if (!browser) return;
  t.after(async () => { await browser.close(); });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent('<div class="topbar-actions"><button class="btn" style="position:fixed;left:888px;top:10px;width:128px;height:32px">A</button><button class="btn" style="position:fixed;left:1160px;top:10px;width:128px;height:32px">B</button></div>');
  const appSource = readFileSync(new URL("../src/ui/public/app.js", import.meta.url), "utf8");
  const start = appSource.indexOf("const PANE_SNAP_BTN_THRESHOLD =");
  const end = appSource.indexOf("function showPaneSnapGuide(", start);
  assert.ok(start >= 0 && end > start, "Expected actual snap functions in the application source");
  const targets = await page.evaluate((source) => {
    const { collectPaneSnapTargets, findPaneSnapHit } = new Function("state", "PANE_RESIZER_W", `${source}; return { collectPaneSnapTargets, findPaneSnapHit };`)({ pcSidebarCollapsed: true }, 8);
    const items = collectPaneSnapTargets({ side: "right", vw: 1440, bounds: { rightMin: 280, rightDefault: 416 }, effLeft: 308, effRight: 416, maxRight: 696 });
    return { a: findPaneSnapHit(560, items), b: findPaneSnapHit(286, items), defaultHit: findPaneSnapHit(424, items) };
  }, appSource.slice(start, end));
  assert.equal(targets.a?.width, 552);
  assert.equal(targets.a?.guideX, 884);
  assert.equal(targets.b?.width, 280);
  assert.equal(targets.b?.guideX, 1156);
  assert.equal(targets.defaultHit?.width, 416);
});

test("Playwright E2E: bilateral resizer magnetic snap, narrow sidebar graceful hiding, 7-viewport gate, and workspace file CRUD", async (t) => {
  const pw = loadPlaywrightNode();
  const browser = await launchRequiredChromium(t, pw);
  if (!browser) return;
  t.after(async () => {
    await browser.close().catch(() => {});
  });

  const { origin, cookiePair, sessionUrl, repo } = await startTestUiServer(t, { allowWrites: true });
  const eqIdx = cookiePair.indexOf("=");
  const ckName = cookiePair.slice(0, eqIdx);
  const ckVal = cookiePair.slice(eqIdx + 1);

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addCookies([{ name: ckName, value: ckVal, url: `${origin}/` }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });

  const inspectCommon = async (label) => {
    const res = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - window.innerWidth;
      const smallFonts = [];
      const badRadii = [];
      const circularClasses = [
        "status-dot",
        "theme-dot",
        "tool-sep",
        "composer-mode-dot",
        "composer-plus-dot",
        "project-running-dot",
        "timeline-running-dot",
        "ask-card-dot",
        "toast-dot",
      ];
      for (const el of document.querySelectorAll("*")) {
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden") continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const hasDirectText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
        if (hasDirectText) {
          const fs = parseFloat(st.fontSize);
          if (fs < 12.9) smallFonts.push([el.tagName, el.className, fs, el.textContent.trim().slice(0, 30)]);
        }
        const isCircleDot =
          circularClasses.some((c) => el.classList.contains(c)) ||
          (el.classList.contains("ask-opt-indicator") && !el.classList.contains("is-multi"));
        if (!isCircleDot && String(st.borderTopLeftRadius || "").endsWith("px")) {
          const rad = parseFloat(st.borderTopLeftRadius || "0");
          if (rad > 3.1) badRadii.push([el.tagName, el.className, rad]);
        }
      }
      return { overflow, smallFonts, badRadii };
    });
    assert.ok(res.overflow <= 1, `${label}: horizontal overflow ${res.overflow}px`);
    assert.equal(res.smallFonts.length, 0, `${label}: sub-13px fonts: ${JSON.stringify(res.smallFonts.slice(0, 5))}`);
    assert.equal(res.badRadii.length, 0, `${label}: >3px border-radius: ${JSON.stringify(res.badRadii.slice(0, 5))}`);
  };

  await page.goto(sessionUrl, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#detail-header-region", { timeout: 10000 });
  await page.evaluate(() => {
    localStorage.setItem("lmcp_ui_lang", "zh");
    localStorage.setItem("lmcp_ui_right_open", "1");
    localStorage.setItem("lmcp_ui_right_tab", "files");
    localStorage.removeItem("lmcp_ui_right_w");
    localStorage.removeItem("lmcp_ui_left_w");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".wb-files-toolbar", { timeout: 10000 });
  await page.waitForTimeout(150);
  await inspectCommon("initial-1440-zh");

  // 1. Single-row files toolbar check
  const tb = await page.evaluate(() => {
    const bar = document.querySelector(".wb-files-toolbar");
    const crumb = bar.querySelector(".wb-path-crumb").getBoundingClientRect();
    const refresh = document.getElementById("wb-files-refresh-btn").getBoundingClientRect();
    return { barH: bar.getBoundingClientRect().height, crumbTop: crumb.top, refreshTop: refresh.top };
  });
  assert.ok(tb.barH <= 46, `Files toolbar should stay single-row, got height=${tb.barH}`);
  assert.ok(Math.abs(tb.crumbTop - tb.refreshTop) <= 12, `Refresh wrapped onto second row: ${JSON.stringify(tb)}`);

  // 2. Right resizer snaps to the 416px default and aligns the real pane controls.
  const rHandle = await page.locator(".pane-resizer-right").boundingBox();
  assert.ok(rHandle);
  const rx = rHandle.x + rHandle.width / 2;
  const ry = rHandle.y + 150;
  await page.mouse.move(rx, ry);
  await page.mouse.down();
  await page.mouse.move(rx - 80, ry, { steps: 5 });
  await page.mouse.move(rx - 12, ry, { steps: 5 });
  assert.equal(await page.locator("#pane-snap-guide").isVisible(), true, "Expected #pane-snap-guide during right snap");
  await page.mouse.up();
  await page.waitForTimeout(80);
  assert.equal(await page.locator("#pane-snap-guide").count(), 0, "Snap guide should clear after drag");
  const aligned1 = await page.evaluate(() => {
    const top = document.querySelector('.topbar-actions [data-action="open-create"]').getBoundingClientRect();
    const pane = document.querySelector('#right-pane-region').getBoundingClientRect();
    const w = document.querySelector('.detail-header-actions [data-action="toggle-right-panel"]').getBoundingClientRect();
    const f = document.querySelector('#right-pane-region [data-tab="files"]').getBoundingClientRect();
    const x = document.querySelector('#right-pane-region [data-action="toggle-right-panel"]').getBoundingClientRect();
    return {
      stored: localStorage.getItem("lmcp_ui_right_w"),
      paneLeft: pane.left,
      paneWidth: pane.width,
      wRight: w.right,
      fLeft: f.left,
      topRight: top.right,
      xRight: x.right,
    };
  });
  assert.equal(aligned1.stored, "416", `Expected right snap to 416, got ${JSON.stringify(aligned1)}`);
  assert.ok(Math.abs(aligned1.paneWidth - 416) <= 1, `Expected pane width 416: ${JSON.stringify(aligned1)}`);
  assert.ok(Math.abs(aligned1.paneLeft - aligned1.wRight - 8) <= 1, `Expected workspace button beside pane resizer: ${JSON.stringify(aligned1)}`);
  assert.ok(Math.abs(aligned1.paneLeft - aligned1.fLeft) <= 1, `Expected Files tab aligned with pane: ${JSON.stringify(aligned1)}`);
  assert.ok(Math.abs(aligned1.topRight - aligned1.xRight) <= 1, `Expected close button aligned with topbar edge: ${JSON.stringify(aligned1)}`);

  // 3. Drag the pane wider and verify its persisted width and geometry.
  const rHandle2 = await page.locator(".pane-resizer-right").boundingBox();
  const rx2 = rHandle2.x + rHandle2.width / 2;
  await page.mouse.move(rx2, ry);
  await page.mouse.down();
  await page.mouse.move(rx2 - 145, ry, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const aligned2 = await page.evaluate(() => {
    const pane = document.querySelector('#right-pane-region').getBoundingClientRect();
    const w = document.querySelector('.detail-header-actions [data-action="toggle-right-panel"]').getBoundingClientRect();
    const f = document.querySelector('#right-pane-region [data-tab="files"]').getBoundingClientRect();
    return {
      stored: Number(localStorage.getItem("lmcp_ui_right_w")),
      paneWidth: pane.width,
      paneLeft: pane.left,
      wRight: w.right,
      fLeft: f.left,
    };
  });
  assert.ok(aligned2.stored > 416 && aligned2.stored <= 696, `Expected wider bounded pane: ${JSON.stringify(aligned2)}`);
  assert.ok(Math.abs(aligned2.paneWidth - aligned2.stored) <= 1, `Expected persisted pane width: ${JSON.stringify(aligned2)}`);
  assert.ok(Math.abs(aligned2.paneLeft - aligned2.wRight - 8) <= 1, `Expected workspace button beside pane: ${JSON.stringify(aligned2)}`);
  assert.ok(Math.abs(aligned2.paneLeft - aligned2.fLeft) <= 1, `Expected Files tab at pane edge: ${JSON.stringify(aligned2)}`);

  // 3b. Drag beyond the narrow limit and verify the 280px bound.
  const rHandle2b = await page.locator(".pane-resizer-right").boundingBox();
  const rx2b = rHandle2b.x + rHandle2b.width / 2;
  await page.mouse.move(rx2b, ry);
  await page.mouse.down();
  await page.mouse.move(rx2b + 500, ry, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const aligned2b = await page.evaluate(() => {
    const pane = document.querySelector('#right-pane-region').getBoundingClientRect();
    const w = document.querySelector('.detail-header-actions [data-action="toggle-right-panel"]').getBoundingClientRect();
    const f = document.querySelector('#right-pane-region [data-tab="files"]').getBoundingClientRect();
    return {
      stored: localStorage.getItem("lmcp_ui_right_w"),
      paneLeft: pane.left,
      paneWidth: pane.width,
      wRight: w.right,
      fLeft: f.left,
    };
  });
  assert.equal(aligned2b.stored, "280", `Expected right snap to 280, got ${JSON.stringify(aligned2b)}`);
  assert.ok(Math.abs(aligned2b.paneWidth - 280) <= 1, `Expected 280px pane: ${JSON.stringify(aligned2b)}`);
  assert.ok(Math.abs(aligned2b.paneLeft - aligned2b.wRight - 8) <= 1, `Expected workspace button beside pane: ${JSON.stringify(aligned2b)}`);
  assert.ok(Math.abs(aligned2b.paneLeft - aligned2b.fLeft) <= 1, `Expected Files tab at pane edge: ${JSON.stringify(aligned2b)}`);

  // Reset right resizer via double-click (back to 416)
  const rHandle3 = await page.locator(".pane-resizer-right").boundingBox();
  await page.mouse.dblclick(rHandle3.x + rHandle3.width / 2, ry);
  await page.waitForTimeout(80);

  // 4. Left resizer magnetic snap (near 416px symmetric / brand-code landmark) & narrow hiding (220px)
  const lHandle = await page.locator(".pane-resizer-left").boundingBox();
  const lx = lHandle.x + lHandle.width / 2;
  const leftWidth = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".cockpit-body")).getPropertyValue("--left-w")));
  await page.mouse.move(lx, ry);
  await page.mouse.down();
  await page.mouse.move(lx + 416 - leftWidth, ry, { steps: 6 });
  assert.equal(await page.locator("#pane-snap-guide").isVisible(), true, "Expected #pane-snap-guide during left snap");
  await page.mouse.up();
  await page.waitForTimeout(80);
  const leftCheck = await page.evaluate(() => {
    const stored = Number(localStorage.getItem("lmcp_ui_left_w"));
    const brandCode = document.querySelector(".topbar .brand-code")?.getBoundingClientRect();
    const resizer = document.querySelector(".pane-resizer-left")?.getBoundingClientRect();
    const resizerCenter = resizer ? resizer.left + resizer.width / 2 : stored + 4;
    return {
      stored,
      resizerCenter,
      brandCodeRight: brandCode ? brandCode.right : null,
    };
  });
  const alignedToBrand = leftCheck.brandCodeRight !== null && Math.abs(leftCheck.resizerCenter - (leftCheck.brandCodeRight + 4.5)) <= 2;
  const alignedSymmetric = Math.abs(leftCheck.stored - 416) <= 1;
  assert.ok(alignedToBrand || alignedSymmetric, `Expected left resizer aligned to topbar landmark or symmetric 416: ${JSON.stringify(leftCheck)}`);

  // Drag left sidebar down to 220px and assert graceful progressive hiding with zero wrap/clipping
  const lHandle2 = await page.locator(".pane-resizer-left").boundingBox();
  const lx2 = lHandle2.x + lHandle2.width / 2;
  await page.mouse.move(lx2, ry);
  await page.mouse.down();
  await page.mouse.move(lx2 - 220, ry, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const narrowCheck = await page.evaluate(() => {
    const pane = document.querySelector(".session-pane").getBoundingClientRect();
    const scopes = [...document.querySelectorAll('.session-pane [data-action="room-set-scope"]')];
    const controls = [...scopes, document.querySelector('[data-action="toggle-mobile-filters"]'), document.querySelector('[data-action="toggle-session-pane-menu"]')];
    return { paneLeft: pane.left, paneRight: pane.right, scopes: scopes.length, controls: controls.map(el => {
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, height: rect.height, clipped: el.scrollWidth > el.clientWidth + 1, label: el.getAttribute('aria-label') || el.textContent.trim() };
    }) };
  });
  assert.equal(narrowCheck.scopes, 4, `Expected all four scope controls: ${JSON.stringify(narrowCheck)}`);
  for (const control of narrowCheck.controls) {
    assert.ok(control && control.label, `Expected a labeled narrow-pane control: ${JSON.stringify(narrowCheck)}`);
    assert.ok(control.height <= 32 && control.left >= narrowCheck.paneLeft - 1 && control.right <= narrowCheck.paneRight + 1 && !control.clipped, `Narrow-pane control wrapped or clipped: ${JSON.stringify(control)}`);
  }
  assert.ok(narrowCheck.controls.slice(0, 4).every(control => Math.abs(control.top - narrowCheck.controls[0].top) <= 1), `Scope controls must remain in one row: ${JSON.stringify(narrowCheck)}`);

  // 5. Workspace file manager E2E: create folder, create file (opens in edit), multi-select & batch delete, single delete
  await page.click('[data-action="files-start-create-dir"]');
  await page.waitForSelector("#wb-create-input", { timeout: 5000 });
  await page.fill("#wb-create-input", "alpha-dir");
  await page.press("#wb-create-input", "Enter");
  await page.waitForSelector('.wb-file-row[data-name="alpha-dir"]', { timeout: 5000 });
  assert.equal(existsSync(path.join(repo, "alpha-dir")), true);

  await page.click('[data-action="files-start-create-file"]');
  await page.waitForSelector("#wb-create-input", { timeout: 5000 });
  await page.fill("#wb-create-input", "notes.txt");
  await page.press("#wb-create-input", "Enter");
  await page.waitForSelector("#file-editor-input", { timeout: 5000 });
  await page.fill("#file-editor-input", "hello workbench");
  await page.click('[data-action="file-save"]');
  await page.waitForTimeout(150);
  await page.click('[data-action="files-back-list"]');
  await page.waitForSelector('.wb-file-row[data-name="notes.txt"]', { timeout: 5000 });

  await page.click('[data-action="files-toggle-select-mode"]');
  await page.waitForSelector("#wb-files-batch-bar", { timeout: 5000 });
  await page.click('[data-action="files-select-all"]');
  await page.click('[data-action="files-delete-selected"]');
  await page.waitForSelector('[data-action="files-confirm-delete"]', { timeout: 5000 });
  await inspectCommon("delete-modal-1440");
  await page.click('[data-action="files-confirm-delete"]');
  await page.waitForSelector(".wb-empty-actions", { timeout: 5000 });
  assert.equal(existsSync(path.join(repo, "alpha-dir")), false);
  assert.equal(existsSync(path.join(repo, "notes.txt")), false);

  await page.click('.wb-empty-actions [data-action="files-start-create-file"]');
  await page.waitForSelector("#wb-create-input", { timeout: 5000 });
  await page.fill("#wb-create-input", "temp.md");
  await page.press("#wb-create-input", "Enter");
  await page.waitForSelector("#file-editor-input", { timeout: 5000 });
  await page.click('[data-action="files-back-list"]');
  await page.waitForSelector('.wb-file-del-btn[data-name="temp.md"]', { timeout: 5000 });
  await page.click('.wb-file-del-btn[data-name="temp.md"]', { force: true });
  await page.waitForSelector('[data-action="files-confirm-delete"]', { timeout: 5000 });
  await page.click('[data-action="files-confirm-delete"]');
  await page.waitForSelector(".wb-empty-actions", { timeout: 5000 });
  assert.equal(existsSync(path.join(repo, "temp.md")), false);

  // 6. Full 7-viewport x 3-locale layout gate with files panel open
  const viewports = [
    [375, 812],
    [768, 1024],
    [1024, 768],
    [1180, 820],
    [1440, 900],
    [2560, 1080],
    [812, 375],
  ];
  for (const lang of ["zh", "en", "ja"]) {
    await page.evaluate((l) => {
      localStorage.setItem("lmcp_ui_lang", l);
      localStorage.removeItem("lmcp_ui_left_w");
      localStorage.removeItem("lmcp_ui_right_w");
    }, lang);
    for (const [vw, vh] of viewports) {
      await page.setViewportSize({ width: vw, height: vh });
      await page.evaluate((openRight) => {
        localStorage.setItem("lmcp_ui_right_open", openRight ? "1" : "0");
      }, vw >= 1280);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector("#detail-header-region", { timeout: 10000 });
      await page.waitForTimeout(120);
      await inspectCommon(`viewport-${lang}-${vw}x${vh}`);
      if (vw >= 1280) {
        const bi = await page.evaluate(() => {
          const top = document.querySelector('.topbar-actions [data-action="open-create"]').getBoundingClientRect();
          const pane = document.querySelector('#right-pane-region').getBoundingClientRect();
          const w = document.querySelector('.detail-header-actions [data-action="toggle-right-panel"]').getBoundingClientRect();
          const f = document.querySelector('#right-pane-region [data-tab="files"]').getBoundingClientRect();
          const x = document.querySelector('#right-pane-region [data-action="toggle-right-panel"]').getBoundingClientRect();
          return { paneLeft: pane.left, wRight: w.right, fLeft: f.left, topRight: top.right, xRight: x.right };
        });
        assert.ok(Math.abs(bi.paneLeft - bi.wRight - 8) <= 1, `${lang}-${vw}x${vh} workspace vs pane: ${JSON.stringify(bi)}`);
        assert.ok(Math.abs(bi.paneLeft - bi.fLeft) <= 1, `${lang}-${vw}x${vh} files vs pane: ${JSON.stringify(bi)}`);
        assert.ok(Math.abs(bi.topRight - bi.xRight) <= 1, `${lang}-${vw}x${vh} close vs topbar edge: ${JSON.stringify(bi)}`);
      }
    }
  }

  assert.equal(errors.length, 0, `Browser console/page errors: ${JSON.stringify(errors)}`);
  await ctx.close();
});

test("Back-to-Tree reloads active session cwd instead of showing stale root entries", async (t) => {
  const pw = loadPlaywrightNode();
  const browser = await launchRequiredChromium(t, pw);
  if (!browser) return;
  t.after(async () => { await browser.close(); });

  const tmpRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "lmcp-wb-back-tree-")));
  const home = path.join(tmpRoot, "home");
  const fakeRoot = path.join(tmpRoot, "fake-c-drive");
  const projectRepo = path.join(tmpRoot, "creatorOS");
  const runtimeMeta = path.join(tmpRoot, "runtime-meta");
  const sidRoot = "11111111-2222-4333-8444-aaaaaaaaaaaa";
  const sidProj = "22222222-3333-4444-8555-bbbbbbbbbbbb";

  mkdirSync(path.join(fakeRoot, "Windows"), { recursive: true });
  mkdirSync(path.join(fakeRoot, "Program Files"), { recursive: true });
  mkdirSync(path.join(projectRepo, "src"), { recursive: true });
  mkdirSync(runtimeMeta, { recursive: true });
  const targetFile = path.join(projectRepo, "src", "public-index.css");
  writeFileSync(targetFile, "body { color: #dfb053; }\n", "utf8");
  writeFileSync(path.join(projectRepo, "README.md"), "# creatorOS\n", "utf8");

  const makeSession = (sid, cwd, text) => {
    const logs = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(
      path.join(logs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: text, cwd }),
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: `Working in ${cwd}` }),
      ].join("\n") + "\n",
      "utf8"
    );
  };
  makeSession(sidRoot, fakeRoot, "Root session");
  makeSession(sidProj, projectRepo, "CreatorOS session");
  const { DatabaseSync } = require("node:sqlite");
  const summaryDb = new DatabaseSync(path.join(home, ".gemini", "antigravity", "conversation_summaries.db"));
  summaryDb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT, last_modified_time TEXT)");
  const insertSummary = summaryDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)");
  for (const [sid, cwd] of [[sidRoot, fakeRoot], [sidProj, projectRepo]]) {
    insertSummary.run(sid, JSON.stringify([pathToFileURL(cwd).href]), new Date().toISOString());
  }
  summaryDb.close();

  const secret = "wb-back-tree-secret-12345";
  const config = createRuntimeConfig({
    cwd: runtimeMeta,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: `${fakeRoot}${path.delimiter}${projectRepo}`,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "BackTreeHost",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: fakeRoot,
    getAllowedRoots: () => [fakeRoot, projectRepo],
    resolveAllowedCwd: async (p) => p || fakeRoot,
    audit: async () => {},
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({
            engine: "antigravity",
            installed: true,
            available: true,
            running: true,
            supportsPush: true,
            foregroundPush: true,
          }),
        },
      ],
    ]),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  srv.on("upgrade", (req, socket, head) => router.handleUpgrade(req, socket, head));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const eq = cookiePair.indexOf("=");
  await ctx.addCookies([
    {
      name: cookiePair.slice(0, eq),
      value: cookiePair.slice(eq + 1),
      domain: "127.0.0.1",
      path: "/",
    },
  ]);

  const page = await ctx.newPage();
  const rootUrl = `${origin}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/${sidRoot}`;
  const projUrl = `${origin}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/${sidProj}`;
  await page.addInitScript(({ projCwd, openPath }) => {
    let key = projCwd.replace(/\\/g, "/").replace(/\/+$/, "");
    if (key.startsWith("//?/")) key = key.slice(4);
    if (/^[a-z]:/i.test(key)) key = key.toLowerCase();
    const context = { cwd: projCwd, filesSub: "", openFilePath: openPath, openFileRelPath: "src/public-index.css", fileViewMode: "source", updatedAt: Date.now() };
    localStorage.setItem("lmcp_ui_workspace_ctx", JSON.stringify([[`cwd:${key}`, context], [`proj:${key}`, context]]));
  }, { projCwd: projectRepo, openPath: targetFile });

  // 1. Open root session first so fakeRoot entries ("Windows", "Program Files") are loaded in filesEntries
  await page.goto(rootUrl, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    localStorage.setItem("lmcp_ui_right_open", "1");
    localStorage.setItem("lmcp_ui_right_tab", "files");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('.wb-file-row[data-name="Windows"]', { timeout: 10000 });

  // 2. Restore the seeded project file when switching sessions.
  // Navigate in-app by clicking the creatorOS session item (preserves in-memory state.filesEntries!)
  const projSessionItem = page.locator(`.session-item[data-id="antigravity:${sidProj}"]`);
  if ((await projSessionItem.count()) > 0) {
    await projSessionItem.first().click();
  } else {
    await page.goto(projUrl, { waitUntil: "domcontentloaded" });
  }
  await page.waitForSelector('[data-action="files-back-list"]', { timeout: 10000 });

  // 3. Click Back (<) from opened file -> MUST list creatorOS entries ("src", "README.md"), NEVER fakeRoot ("Windows")!
  await page.click('[data-action="files-back-list"]');
  await page.waitForSelector('.wb-file-row[data-name="README.md"]', { timeout: 10000 });
  const visibleNames = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".wb-file-row")).map((el) => el.getAttribute("data-name"))
  );
  assert.ok(visibleNames.includes("README.md"), `Expected README.md in creatorOS tree, got ${JSON.stringify(visibleNames)}`);
  assert.ok(visibleNames.includes("src"), `Expected src in creatorOS tree, got ${JSON.stringify(visibleNames)}`);
  assert.ok(!visibleNames.includes("Windows"), `Stale root entry leaked into tree: ${JSON.stringify(visibleNames)}`);
  assert.ok(!visibleNames.includes("Program Files"), `Stale root entry leaked into tree: ${JSON.stringify(visibleNames)}`);

  await ctx.close();
});
