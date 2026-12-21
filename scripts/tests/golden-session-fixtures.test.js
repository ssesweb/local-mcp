import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { handleFaviconRequest } from "../../src/core/favicon.js";
import { createUiRouter } from "../../src/ui/api.js";
import { getUiCopy } from "../../src/ui/copy.js";
import { parseCodexRolloutFile } from "../../src/ui/sessions/codex.js";
import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures");

const REAL_FIXTURES = [
  { id: "00000000-0000-4000-8000-000000000201", file: "real-localmcp-markdown-table.jsonl" },
  { id: "00000000-0000-4000-8000-000000000202", file: "real-localmcp-nested-tools-error.jsonl" },
  { id: "00000000-0000-4000-8000-000000000203", file: "real-localmcp-multimodal-steer.jsonl" },
];

const FORBIDDEN_PII_PATTERNS = [
  { name: "real-email", re: /[a-zA-Z0-9._%+-]+@(?!example\.invalid\b)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/ },
  { name: "openai-sk-key", re: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "aws-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "real-secret-query", re: /secret-key=(?!sec-demo)[A-Za-z0-9._-]{6,}/i },
  { name: "real-user-profile-path", re: /Users[\\/]+(?!dev_user\b|demo\b|sample\b|ci\b)[A-Za-z0-9._-]{3,}/i },
  { name: "unscrubbed-host-handle", re: /\b(?:quietphoenix|jinzita|nadao21835|tongfeng5861)\b/i },
];

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py", "python3"] : ["python3", "python"];
  for (const bin of candidates) {
    const args = bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
    const r = spawnSync(bin, args, { encoding: "utf8", timeout: 8000 });
    if (r.status === 0 && String(r.stdout || "").includes("ok")) return bin;
  }
  return null;
}

test("Sanitized real LocalMCP session fixtures contain zero secrets or PII", () => {
  for (const { file } of REAL_FIXTURES) {
    const filePath = path.join(FIXTURES_DIR, file);
    const raw = readFileSync(filePath, "utf8");
    const lines = raw.trim().split(/\r?\n/).filter(Boolean);
    assert.ok(lines.length >= 10, `${file} should preserve multi-event real rollout structure`);
    for (const line of lines) {
      assert.doesNotThrow(() => JSON.parse(line), `${file} contains invalid JSON line`);
    }
    for (const rule of FORBIDDEN_PII_PATTERNS) {
      assert.equal(rule.re.test(raw), false, `${file} matched forbidden pattern: ${rule.name}`);
    }
  }
});

test("Sanitized real LocalMCP session fixtures parse wide tables, nested tool errors, attachments, and steer turns", () => {
  const loadFixture = (file, sessionId) => {
    const full = path.join(FIXTURES_DIR, file);
    const st = statSync(full);
    return parseCodexRolloutFile({ full, name: file, mtimeMs: st.mtimeMs, size: st.size }, { sessionId, needFull: true });
  };

  const mdParsed = loadFixture("real-localmcp-markdown-table.jsonl", REAL_FIXTURES[0].id);
  assert.ok(mdParsed, "markdown/table fixture should parse");
  const mdDump = JSON.stringify(mdParsed);
  assert.match(mdDump, /handleModernRpc/);
  assert.match(mdDump, /\| 项目 \| 源码现状 \|/);
  assert.match(mdDump, /```powershell/);

  const errParsed = loadFixture("real-localmcp-nested-tools-error.jsonl", REAL_FIXTURES[1].id);
  assert.ok(errParsed, "nested tools & error fixture should parse");
  const errDump = JSON.stringify(errParsed);
  assert.match(errDump, /cloudflared exited with code 1/);
  assert.match(errDump, /tunnel-manager\.cjs:214:19/);

  const mmParsed = loadFixture("real-localmcp-multimodal-steer.jsonl", REAL_FIXTURES[2].id);
  assert.ok(mmParsed, "multimodal & steer fixture should parse");
  const userTurns = (mmParsed.timeline || []).filter((m) => m.kind === "user");
  assert.ok(userTurns.length >= 3, `expected >=3 user/steer turns, got ${userTurns.length}`);
  assert.equal(userTurns[0].text.includes("[ATTACHED FILES]"), false, "attached files metatata block should be cleanly stripped");
  assert.equal(userTurns[0].attachments?.[0]?.name, "Screenshot_20261220_121418.webp");
  assert.equal(userTurns[0].attachments?.[0]?.mimeType, "image/webp");

  for (const loc of ["en", "zh"]) {
    const copy = getUiCopy(loc);
    assert.equal(copy.langCode, loc);
    assert.ok(copy.session && typeof copy.session === "object");
  }
});

test("Playwright replays sanitized real LocalMCP sessions across en/zh and 1280/960/390 viewports without horizontal bleed", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-real-fixtures-pw-"));
  const home = path.join(tmpRoot, "home");
  const workDir = path.join(tmpRoot, "work");
  const codexSessDir = path.join(home, ".codex", "sessions", "2026", "12", "20");
  mkdirSync(codexSessDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  for (const { id, file } of REAL_FIXTURES) {
    copyFileSync(path.join(FIXTURES_DIR, file), path.join(codexSessDir, `rollout-2026-12-20T08-46-13-${id}.jsonl`));
  }

  const secret = "sec-real-fixture-replay-01";
  const config = createRuntimeConfig({
    cwd: workDir,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: workDir,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "0",
      ALLOW_SHELL: "0",
      UI_LANGUAGE: "en",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    resolveAllowedCwd: async (p) => p || workDir,
    audit: async () => {},
    providers: new Map([
      ["codex", { probe: () => ({ engine: "codex", installed: true, available: true, running: true, supportsPush: true }) }],
    ]),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const webSrv = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (handleFaviconRequest(req, res, u, config.state)) return;
    const handled = await router.handle(req, res, u);
    if (!handled && !res.writableEnded) res.writeHead(404).end("Not Found");
  });
  webSrv.on("upgrade", (req, socket, head) => router.handleUpgrade(req, socket, head));
  await new Promise((r) => webSrv.listen(0, "127.0.0.1", r));

  t.after(async () => {
    router.close();
    await hub.close();
    webSrv.closeAllConnections?.();
    await new Promise((r) => webSrv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const webOrigin = `http://127.0.0.1:${webSrv.address().port}`;
  const loginRes = await fetch(`${webOrigin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];
  const devId = encodeURIComponent(config.state.deviceId);

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

web_origin, dev_id, cookie_pair = sys.argv[1:4]
ck_name, ck_val = cookie_pair.split("=", 1)
sids = [
  "00000000-0000-4000-8000-000000000201",
  "00000000-0000-4000-8000-000000000202",
  "00000000-0000-4000-8000-000000000203",
]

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

    page_errors = []
    for loc in ("en", "zh"):
        for vw, vh in ((1280, 800), (960, 700), (390, 844)):
            ctx = browser.new_context(viewport={"width": vw, "height": vh})
            ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": web_origin + "/"}])
            ctx.add_init_script(f"localStorage.setItem('lmcp_ui_lang', '{loc}');")
            page = ctx.new_page()
            page.on("pageerror", lambda e, l=loc, w=vw: page_errors.append(f"{l}-{w}: {e}"))
            for sid in sids:
                page.goto(f"{web_origin}/remote/chat/{dev_id}/codex/session/{sid}", wait_until="load")
                page.wait_for_selector("#detail-header-region", timeout=10000)
                if sid.endswith("201"):
                    page.wait_for_selector(".md-table-wrap table", timeout=10000)
                else:
                    page.wait_for_timeout(220)
                metrics = page.evaluate("""(vw) => {
                    const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
                    const tableWraps = [...document.querySelectorAll('.md-table-wrap')].map(w => {
                        const r = w.getBoundingClientRect();
                        return { right: r.right, left: r.left, overflowX: getComputedStyle(w).overflowX };
                    });
                    const pres = [...document.querySelectorAll('pre')].map(pr => {
                        const r = pr.getBoundingClientRect();
                        return { right: r.right, left: r.left };
                    });
                    return { docOverflow, tableCount: tableWraps.length, tableWraps, preCount: pres.length, pres };
                }""", vw)
                tag = f"{loc}-{vw}x{vh}-{sid[-3:]}"
                assert metrics["docOverflow"] <= 1, f"[{tag}] document horizontal overflow: {metrics['docOverflow']}px"
                if sid.endswith("201"):
                    assert metrics["tableCount"] >= 3, f"[{tag}] expected >=3 rendered tables, got {metrics['tableCount']}"
                    assert metrics["preCount"] >= 2, f"[{tag}] expected >=2 rendered code blocks, got {metrics['preCount']}"
                for tw in metrics["tableWraps"]:
                    assert tw["right"] <= vw + 1.5 and tw["left"] >= -1.5, f"[{tag}] table wrapper bled out of viewport: {tw} vs vw={vw}"
                    assert tw["overflowX"] in ("auto", "scroll"), f"[{tag}] table wrapper missing horizontal scroll container: {tw}"
                for pr in metrics["pres"]:
                    assert pr["right"] <= vw + 2 and pr["left"] >= -2, f"[{tag}] code block bled out of viewport: {pr} vs vw={vw}"
            ctx.close()
    browser.close()
    assert len(page_errors) == 0, f"Page runtime errors during real session replay: {page_errors}"
    print("REAL_SESSION_FIXTURES_REPLAY_OK")
`;

  const pyFile = path.join(tmpRoot, "replay_real_fixtures.py");
  writeFileSync(pyFile, pyScript, "utf8");
  const pyArgs = pyBin === "py" ? ["-3", pyFile, webOrigin, devId, cookiePair] : [pyFile, webOrigin, devId, cookiePair];
  const run = await new Promise((resolve) => {
    const child = spawn(pyBin, pyArgs, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  if (run.stdout.includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "No Chromium/Edge/Chrome browser binary available for Playwright");
    return;
  }
  assert.equal(run.status, 0, `Real session Playwright replay failed (exit=${run.status}):\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
  assert.match(run.stdout, /REAL_SESSION_FIXTURES_REPLAY_OK/);
});
