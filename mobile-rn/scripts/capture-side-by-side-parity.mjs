#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { getGalleryAvatarById } from "../../src/ui/public/bot-avatar-gallery.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
function resolveAdbPath() {
  if (process.env.LMCP_ADB) return process.env.LMCP_ADB;
  const sdkRoot =
    process.env.ANDROID_HOME ||
    process.env.ANDROID_SDK_ROOT ||
    (process.platform === "win32"
      ? path.join(os.homedir(), "AppData", "Local", "Android", "Sdk")
      : path.join(os.homedir(), "Android", "Sdk"));
  const exe = process.platform === "win32" ? "adb.exe" : "adb";
  const candidate = path.join(sdkRoot, "platform-tools", exe);
  return fs.existsSync(candidate) ? candidate : exe;
}
const ADB = resolveAdbPath();
const PKG = "net.localmcp.mobile";
const MAIN_ACTIVITY = `${PKG}/.MainActivity`;

function parseArgs(argv) {
  let outDir = path.join(REPO_ROOT, ".tmp-parity");
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--out-dir" && argv[i + 1]) {
      outDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { outDir };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function findFreePort(min = 42000, max = 48999) {
  return new Promise((resolve, reject) => {
    const port = min + Math.floor(Math.random() * (max - min));
    const srv = net.createServer();
    srv.unref();
    srv.on("error", () => resolve(findFreePort(min, max)));
    srv.listen(port, "127.0.0.1", () => {
      const chosen = srv.address().port;
      srv.close(() => resolve(chosen));
    });
  });
}

function adb(args, opts = {}) {
  return execFileSync(ADB, args, {
    encoding: opts.buffer ? undefined : "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: opts.ignoreError ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
  });
}

function adbScreencap() {
  return adb(["exec-out", "screencap", "-p"], { buffer: true });
}

function dumpUiNodes() {
  try {
    adb(["shell", "uiautomator", "dump", "/sdcard/lmcp_ui.xml"]);
    const xml = adb(["shell", "cat", "/sdcard/lmcp_ui.xml"]);
    const nodes = [];
    for (const m of xml.matchAll(/<node\b([^>]+?)\/?\s*>/g)) {
      const attrs = m[1];
      const get = (name) => {
        const am = attrs.match(new RegExp(`${name}="([^"]*)"`));
        return am ? am[1] : "";
      };
      const b = get("bounds").match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
      if (!b) continue;
      const x1 = Number(b[1]);
      const y1 = Number(b[2]);
      const x2 = Number(b[3]);
      const y2 = Number(b[4]);
      nodes.push({
        text: get("text"),
        desc: get("content-desc"),
        cls: get("class"),
        clickable: get("clickable") === "true",
        bounds: [x1, y1, x2, y2],
        cx: Math.round((x1 + x2) / 2),
        cy: Math.round((y1 + y2) / 2),
      });
    }
    return nodes;
  } catch {
    return [];
  }
}

function findNode(nodes, predicate) {
  return nodes.find(predicate) || null;
}

async function tapNodeMatching(predicate, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const nodes = dumpUiNodes();
    const hit = findNode(nodes, predicate);
    if (hit) {
      adb(["shell", "input", "tap", String(hit.cx), String(hit.cy)]);
      await sleep(550);
      return true;
    }
    await sleep(350);
  }
  console.warn(`[parity] Android node not found: ${label}`);
  return false;
}

function pressBack() {
  adb(["shell", "input", "keyevent", "4"]);
}

function seedSessionsAndProjects(homeDir) {
  const projA = path.join(homeDir, "Projects", "localmcp-mobile");
  const projB = path.join(homeDir, "Projects", "ops-runner");
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.writeFileSync(path.join(projA, "README.md"), "# localmcp-mobile\n", "utf8");
  fs.writeFileSync(path.join(projA, "app.ts"), "export const ready = true;\n", "utf8");
  fs.writeFileSync(path.join(projB, "deploy.ps1"), "Write-Output 'ok'\n", "utf8");
  for (const dir of [projA, projB]) {
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
    } catch {}
  }

  const now = new Date();
  const iso = (minAgo) => new Date(now.getTime() - minAgo * 60000).toISOString();
  const codexDayDir = path.join(
    homeDir,
    ".codex",
    "sessions",
    String(now.getUTCFullYear()),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0")
  );
  fs.mkdirSync(codexDayDir, { recursive: true });

  const writeCodex = (fname, id, cwd, title, preview, minAgo, extra = []) => {
    const lines = [
      { timestamp: iso(minAgo + 5), type: "session_meta", payload: { id, cwd } },
      { timestamp: iso(minAgo + 4), type: "turn_context", payload: { model: "gpt-5.4-codex" } },
      { timestamp: iso(minAgo + 3), type: "event_msg", payload: { type: "user_message", message: title } },
      {
        timestamp: iso(minAgo + 2),
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: title }] },
      },
      ...extra,
      {
        timestamp: iso(minAgo),
        type: "event_msg",
        payload: { type: "task_complete", last_agent_message: preview },
      },
    ];
    fs.writeFileSync(path.join(codexDayDir, fname), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
  };

  writeCodex(
    "rollout-2026-12-26T09-01-00-codex-parity-01.jsonl",
    "codex-parity-01",
    projA,
    "[SKILL REFERENCES]\n- ui-frontend (C:/skills/ui/SKILL.md): UI craft\n\nRoute B 1:1 Home list parity check",
    "Completed borderless row density and true SVG icon parity pass.",
    4,
    [
      {
        timestamp: iso(5),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Verified 18px engine icons and 2px gold rail." }],
        },
      },
    ]
  );

  writeCodex(
    "rollout-2026-12-26T09-02-00-codex-ask-02.jsonl",
    "codex-ask-02",
    projA,
    "Confirm Android release verification checklist",
    "Waiting for your multi-select answer before tagging preview.",
    1,
    [
      {
        timestamp: iso(1),
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "ask_call_parity_1",
          arguments: JSON.stringify({
            questions: [
              {
                id: "q_parity_1",
                header: "Parity",
                question: "Which visual checks should we run before approval?",
                multiSelect: true,
                options: [
                  { label: "Dark ECLIPSE home", description: "Check borderless density and gold accents" },
                  { label: "Light ZENITH home", description: "Check warm paper contrast" },
                  { label: "Bot avatars & sheets", description: "Verify 16x6 open-bot-avatar rendering" },
                ],
              },
            ],
          }),
        },
      },
    ]
  );
  // Keep ask session waiting by rewriting last line as active call (no task_complete)
  const askPath = path.join(codexDayDir, "rollout-2026-12-26T09-02-00-codex-ask-02.jsonl");
  const askLines = fs.readFileSync(askPath, "utf8").trim().split("\n");
  askLines.pop();
  fs.writeFileSync(askPath, askLines.join("\n") + "\n", "utf8");

  writeCodex(
    "rollout-2026-12-26T09-03-00-codex-ops-03.jsonl",
    "codex-ops-03",
    projB,
    "Rotate staging tunnel health probe",
    "Health endpoint returned 200 OK across both regions.",
    18
  );

  // Claude sessions
  const claudeProjDir = path.join(homeDir, ".claude", "projects", "localmcp-mobile");
  fs.mkdirSync(claudeProjDir, { recursive: true });
  const writeClaude = (sid, cwd, title, reply, minAgo) => {
    const lines = [
      { type: "user", sessionId: sid, cwd, timestamp: iso(minAgo + 2), message: { role: "user", content: title } },
      { type: "assistant", sessionId: sid, cwd, timestamp: iso(minAgo), message: { role: "assistant", content: [{ type: "text", text: reply }] } },
    ];
    fs.writeFileSync(path.join(claudeProjDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
  };
  writeClaude("claude-parity-01", projA, "Audit BottomSheet spring timing and safe area", "Spring damping tuned to 26 / stiffness 320 with zero flicker.", 9);
  writeClaude("claude-parity-02", projB, "Review public share /s/ token redaction", "Share snapshot strips Authorization and peer headers cleanly.", 27);

  // Gemini sessions
  const geminiDir = path.join(homeDir, ".gemini", "tmp", "demo", "chats");
  fs.mkdirSync(geminiDir, { recursive: true });
  fs.writeFileSync(
    path.join(geminiDir, "session-2026-12-26T08-00-gem01.json"),
    JSON.stringify({
      sessionId: "gemini-parity-01",
      projectHash: "demo",
      startTime: iso(35),
      lastUpdated: iso(14),
      messages: [
        { id: "m1", timestamp: iso(35), type: "user", content: "Compare ZENITH vs ECLIPSE contrast ratios" },
        { id: "m2", timestamp: iso(14), type: "gemini", content: "All primary text exceeds WCAG 7:1; gold accent adjusted for light mode." },
      ],
    }),
    "utf8"
  );

  return { projA, projB };
}

async function httpJson(origin, urlPath, method = "GET", body = null, token = "") {
  const res = await fetch(`${origin}${urlPath}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { ok: res.ok, status: res.status, data: json };
}

async function waitForHealth(origin, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/health`);
      if (res.ok) return true;
    } catch {}
    await sleep(300);
  }
  return false;
}

async function seedBotsAndShares(origin, secretKey) {
  const login = await httpJson(origin, "/api/ui/login", "POST", { key: secretKey });
  const token = login.data?.token || secretKey;

  const folderA = await httpJson(origin, "/api/ui/bots/folders", "POST", { name: "Release Squad" }, token);
  const folderB = await httpJson(origin, "/api/ui/bots/folders", "POST", { name: "Design & QA" }, token);
  const fidA = folderA.data?.folder?.id || "";
  const fidB = folderB.data?.folder?.id || "";

  const shapes = [
    ["book", "#a8693f"], ["brain", "#ec4899"], ["bull", "#f2384b"], ["bunny", "#ec4899"],
    ["camera", "#7a7a7a"], ["cat", "#f8a01c"], ["cloud", "#14b3a5"], ["egg", "#f4f4f4"],
    ["ghost", "#f4f4f4"], ["magnifier", "#1f7cf2"], ["paint-brush", "#1fbf68"], ["palette", "#a8693f"],
    ["rocket", "#7a7a7a"], ["shield", "#1f7cf2"],
  ];
  const names = [
    "Release Pilot", "Review Owl", "Guard Dog", "UI Fox",
    "Snap Scout", "Tabby Ops", "Cloud Mint", "Hatch Bot",
    "Trace Ghost", "Bug Lens", "Style Brush", "Color Lab",
    "Ship Rocket", "Sec Shield",
  ];
  const engines = ["codex", "claude", "gemini", "opencode", "cursor", "antigravity", "dsh"];
  let botsOk = 0;
  for (let i = 0; i < 14; i += 1) {
    const [shapeId, color] = shapes[i];
    const definition = getGalleryAvatarById(shapeId);
    const created = await httpJson(
      origin,
      "/api/ui/bots",
      "POST",
      {
        name: names[i],
        description: `Parity fixture bot #${i + 1}`,
        defaultEngine: engines[i % engines.length],
        ...(i < 5 && fidA ? { folderId: fidA } : i < 10 && fidB ? { folderId: fidB } : {}),
        avatar: { kind: "open-bot-avatar", definition, color },
      },
      token
    );
    if (created.ok) botsOk += 1;
    else console.warn(`[parity] bot create failed #${i}: HTTP ${created.status} ${JSON.stringify(created.data)}`);
  }
  console.log(`[parity] seeded ${botsOk}/14 bots`);

  // Create one active public share
  await httpJson(
    origin,
    "/api/ui/shares",
    "POST",
    { sessionId: "codex-parity-01", mode: "snapshot", ttlKey: "7d", allowDownload: false },
    token
  );

  return token;
}

async function stitchSideBySide(page, leftBuf, rightBuf, label, outPath) {
  const leftB64 = leftBuf.toString("base64");
  const rightB64 = rightBuf.toString("base64");
  const dataUrl = await page.evaluate(
    async ({ l, r, title }) => {
      const load = (b64) =>
        new Promise((res, rej) => {
          const img = new Image();
          img.onload = () => res(img);
          img.onerror = rej;
          img.src = `data:image/png;base64,${b64}`;
        });
      const [il, ir] = await Promise.all([load(l), load(r)]);
      const colW = 585;
      const colH = Math.round((il.height / il.width) * colW);
      const rH = Math.round((ir.height / ir.width) * colW);
      const bodyH = Math.max(colH, rH);
      const headerH = 44;
      const gap = 8;
      const canvas = document.createElement("canvas");
      canvas.width = colW * 2 + gap;
      canvas.height = headerH + bodyH;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#191815";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#dfb053";
      ctx.fillRect(colW, 0, gap, canvas.height);
      ctx.font = "600 18px system-ui, sans-serif";
      ctx.fillStyle = "#f2efe9";
      ctx.fillText(`WEB /remote/chat 390x844  |  ${title}`, 16, 28);
      ctx.fillText(`RN Android 390x844dp  |  ${title}`, colW + gap + 16, 28);
      ctx.drawImage(il, 0, headerH, colW, colH);
      ctx.drawImage(ir, colW + gap, headerH, colW, rH);
      return canvas.toDataURL("image/png");
    },
    { l: leftB64, r: rightB64, title: label }
  );
  const raw = Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ""), "base64");
  fs.writeFileSync(outPath, raw);
}

async function main() {
  const { outDir } = parseArgs(process.argv);
  fs.mkdirSync(outDir, { recursive: true });

  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const secretKey = randomUUID();
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-parity-"));
  const { projA, projB } = seedSessionsAndProjects(tempHome);

  let serverProc = null;
  let browser = null;
  try {
    serverProc = spawn(process.execPath, [path.join(REPO_ROOT, "src", "server.js")], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        HOME: tempHome,
        USERPROFILE: tempHome,
        APPDATA: path.join(tempHome, "AppData", "Roaming"),
        LOCALAPPDATA: path.join(tempHome, "AppData", "Local"),
        XDG_DATA_HOME: path.join(tempHome, ".local", "share"),
        XDG_CONFIG_HOME: path.join(tempHome, ".config"),
        XDG_STATE_HOME: path.join(tempHome, ".local", "state"),
        CODEX_HOME: path.join(tempHome, ".codex"),
        LOCAL_CONTROL_ROOTS: `${projA}${path.delimiter}${projB}`,
        SECRET_KEY: secretKey,
        ALLOW_AGENTS: "1",
        ALLOW_WRITES: "1",
        ALLOW_SHELL: "1",
        ALLOW_PUBLIC_SHARE: "1",
        MCP_SERVER_NAME: "Studio-PC",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const healthy = await waitForHealth(origin, 25000);
    if (!healthy) throw new Error(`Isolated server failed to become healthy on ${origin}`);
    const token = await seedBotsAndShares(origin, secretKey);

    // Prepare emulator viewport: 1170x2532 @ 480dpi === exact 390x844dp!
    adb(["reverse", `tcp:${port}`, `tcp:${port}`]);
    adb(["shell", "wm", "size", "1170x2532"]);
    adb(["shell", "wm", "density", "480"]);
    adb(["shell", "pm", "clear", PKG]);
    await sleep(600);
    adb(["shell", "am", "start", "-n", MAIN_ACTIVITY]);
    await sleep(2800);

    // Pair RN app cleanly on ConnectGateScreen (secret input stays masked secureTextEntry)
    const initialEdits = dumpUiNodes().filter((n) => n.cls === "android.widget.EditText");
    if (initialEdits.length >= 1) {
      adb(["shell", "input", "tap", String(initialEdits[0].cx), String(initialEdits[0].cy)]);
      await sleep(300);
      adb(["shell", "input", "text", origin]);
      await sleep(300);
      // Use KEYCODE_TAB to move cleanly to the masked secret field regardless of soft keyboard shift
      adb(["shell", "input", "keyevent", "61"]);
      await sleep(350);
      adb(["shell", "input", "text", secretKey]);
      await sleep(350);
      pressBack();
      await sleep(500);
    }
    await tapNodeMatching((n) => /connect|连接|pair/i.test(n.text || n.desc), "submit connect", 4000);
    let paired = false;
    const pairDeadline = Date.now() + 12000;
    while (Date.now() < pairDeadline) {
      const nodes = dumpUiNodes();
      if (nodes.some((n) => /消息|Messages|Pinned Bots|置顶/i.test(n.text || n.desc))) {
        paired = true;
        break;
      }
      await sleep(500);
    }
    if (!paired) {
      const debugNodes = dumpUiNodes().map((n) => `${n.text}|${n.desc}`).filter((s) => s !== "|").slice(0, 15);
      throw new Error(`Android RN failed to pair and enter MessagesScreen. Visible nodes: ${debugNodes.join(", ")}`);
    }
    await sleep(1200);

    // Launch Playwright Chromium (390x844 @ 3x) pre-configured to zh + dark for 1:1 parity
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, locale: "zh-CN" });
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      try {
        localStorage.setItem("lmcp_ui_lang", "zh");
        localStorage.setItem("lmcp_ui_theme", "dark");
      } catch {}
    });
    const stitchPage = await ctx.newPage();
    await stitchPage.setContent("<html><body></body></html>");

    await page.goto(`${origin}/remote/chat`, { waitUntil: "domcontentloaded" });
    await sleep(600);
    const pwInput = page.locator("input[type='password']").first();
    if (await pwInput.isVisible().catch(() => false)) {
      await pwInput.fill(secretKey);
      const submitBtn = page.locator("button[type='submit']").first();
      if (await submitBtn.isVisible().catch(() => false)) {
        await submitBtn.click();
      } else {
        await page.keyboard.press("Enter");
      }
      await page.waitForSelector("[data-action='toggle-mobile-quick-add'], .session-item", { timeout: 10000 }).catch(() => {});
    }
    await sleep(1800);

    const shots = [];
    const capture = async (fileName, label, webAction, rnAction) => {
      try {
        if (webAction) await webAction();
        await sleep(350);
      } catch (e) {
        console.warn(`[parity] webAction failed for ${fileName}: ${e.message}`);
      }
      try {
        if (rnAction) await rnAction();
        await sleep(450);
      } catch (e) {
        console.warn(`[parity] rnAction failed for ${fileName}: ${e.message}`);
      }
      const leftBuf = await page.screenshot({ fullPage: false });
      const rightBuf = adbScreencap();
      const target = path.join(outDir, fileName);
      await stitchSideBySide(stitchPage, leftBuf, rightBuf, label, target);
      shots.push(target);
      console.log(`[parity] saved ${fileName}`);
    };

    // 01 Dark Home
    await capture("01-home-eclipse-dark.png", "01 Home Dark", null, null);

    // 02 Light Home
    await capture(
      "02-home-zenith-light.png",
      "02 Home Light",
      async () => {
        await page.evaluate(() => {
          document.documentElement.classList.remove("dark");
          document.documentElement.dataset.themeMode = "light";
          document.documentElement.style.colorScheme = "light";
          document.documentElement.style.backgroundColor = "#f5f4f1";
        });
      },
      async () => {
        await tapNodeMatching((n) => /^(设置|Settings|Me)$/i.test((n.text || "").trim()), "settings tab", 3000);
        await sleep(300);
        await tapNodeMatching((n) => /极昼|ZENITH|浅色|Light/i.test((n.text || n.desc || "").trim()), "light theme", 3000);
        await sleep(300);
        await tapNodeMatching((n) => /^(消息|Messages)$/i.test((n.text || "").trim()), "messages tab", 3000);
      }
    );

    // Restore dark mode for remaining parity shots
    await page.evaluate(() => {
      document.documentElement.classList.add("dark");
      document.documentElement.dataset.themeMode = "dark";
      document.documentElement.style.colorScheme = "dark";
      document.documentElement.style.backgroundColor = "#111110";
    });
    await tapNodeMatching((n) => /^(设置|Settings|Me)$/i.test((n.text || "").trim()), "settings tab", 2500);
    await tapNodeMatching((n) => /曜黑|ECLIPSE|深色|Dark/i.test((n.text || n.desc || "").trim()), "dark theme", 2500);
    await tapNodeMatching((n) => /^(消息|Messages)$/i.test((n.text || "").trim()), "messages tab", 2500);
    await sleep(400);

    // 03 Topbar + menu
    await capture(
      "03-topbar-plus-menu.png",
      "03 Plus Menu",
      async () => {
        await page.locator('[data-action="toggle-mobile-quick-add"]').first().click({ timeout: 3000 });
      },
      async () => {
        await tapNodeMatching((n) => /快速|新建|quick/i.test(n.desc) && n.cy < 260, "topbar +", 2500);
      }
    );

    // 04 Create session sheet
    await capture(
      "04-create-session-sheet.png",
      "04 Create Chat",
      async () => {
        await page.locator(".mobile-quick-add-popover button").first().click({ timeout: 3000 });
      },
      async () => {
        await tapNodeMatching((n) => /新建单聊|直接对话|直接|Direct/i.test(n.text || n.desc), "new direct chat", 2500);
      }
    );
    await page.keyboard.press("Escape").catch(() => {});
    await page.locator("body").click({ position: { x: 20, y: 20 } }).catch(() => {});
    pressBack();
    await sleep(400);

    // 05 Search overflow ... menu
    await capture(
      "05-search-overflow-menu.png",
      "05 Search More",
      async () => {
        const searchMore = page.locator(".mobile-filter-toggle-btn").locator("xpath=following-sibling::*[1]//button | following-sibling::button[1]").first();
        await searchMore.click({ timeout: 3000 });
      },
      async () => {
        await tapNodeMatching((n) => /更多|More/i.test(n.desc) && n.cy > 200 && n.cy < 450, "search ...", 2500);
      }
    );
    await page.keyboard.press("Escape").catch(() => {});
    await page.locator("body").click({ position: { x: 20, y: 20 } }).catch(() => {});
    pressBack();
    await sleep(400);

    // 06 Funnel filter sheet
    await capture(
      "06-funnel-filter-sheet.png",
      "06 Funnel Filter",
      async () => {
        await page.locator(".mobile-filter-toggle-btn").first().click({ timeout: 3000 });
      },
      async () => {
        await tapNodeMatching((n) => /筛选|Filter/i.test(n.desc), "funnel filter", 2500);
      }
    );
    await page.locator(".mobile-filter-toggle-btn").first().click({ timeout: 2000 }).catch(() => {});
    pressBack();
    await sleep(400);

    // 07 Pending question sheet (keep waiting banner clean; open modal directly)
    await capture(
      "07-pending-question-sheet.png",
      "07 Pending Ask",
      async () => {
        await page.locator(".status-waiting-banner").first().click({ timeout: 3000 });
      },
      async () => {
        await tapNodeMatching((n) => /正在等待|等待输入|Waiting/i.test(n.text || n.desc), "waiting banner", 2500);
        const deadline = Date.now() + 2500;
        let sawAsk = false;
        while (Date.now() < deadline) {
          const nodes = dumpUiNodes();
          if (nodes.some((n) => /Which visual checks/i.test(n.text || n.desc))) {
            sawAsk = true;
            break;
          }
          await sleep(250);
        }
        if (!sawAsk) {
          console.warn("[parity] RN interactive session pendingQuestion text not visible in 07");
        }
      }
    );
    await page.locator(".status-waiting-banner").first().click({ timeout: 2000 }).catch(() => {});
    await sleep(250);
    // Tap dimmed backdrop above BottomSheet to close without risking app exit
    adb(["shell", "input", "tap", "585", "420"]);
    await sleep(450);

    // 08 Pinned Bots Profile sheet (tap avatar directly via accessibility label)
    await capture(
      "08-pinned-bots-profile-sheet.png",
      "08 Bot Profile",
      async () => {
        await page.locator('[data-action="open-bot-profile"]').first().click({ timeout: 3000 }).catch(async () => {
          await page.locator(".pinned-bots-section .session-avatar").first().click({ timeout: 2500 });
        });
      },
      async () => {
        await tapNodeMatching((n) => /资料|简介|Profile/i.test(n.desc), "bot avatar profile", 3000);
      }
    );
    await page.keyboard.press("Escape").catch(() => {});
    await page.locator("[data-action='close-modal'], .modal-close, .bp-back-btn").first().click({ timeout: 1500 }).catch(() => {});
    adb(["shell", "input", "tap", "585", "420"]);
    await sleep(450);

    // Collapse Pinned Bots section on BOTH sides so real sessions sit at top for 09-11
    await page.locator(".pinned-bots-section .section-toggle, .pinned-bots-section [data-action*='pinned'], .pinned-bots-section .sidebar-section-header").first().click({ timeout: 2000 }).catch(() => {});
    await tapNodeMatching((n) => /置顶 Bot|Pinned Bots/i.test(n.text || n.desc), "collapse pinned bots", 2500);
    await sleep(450);

    // 09 Session ... action sheet with Copy submenu expanded
    await capture(
      "09-session-action-copy-submenu.png",
      "09 Session Menu",
      async () => {
        await page.locator('[data-action="toggle-session-menu"]').first().click({ timeout: 3000 });
        await sleep(300);
        await page.locator(".session-action-menu button", { hasText: /复制|Copy/ }).first().click({ timeout: 2000 }).catch(() => {});
      },
      async () => {
        const moreNodes = dumpUiNodes().filter((n) => /更多操作|More/i.test(n.desc) && n.cy > 450);
        const target = moreNodes[0];
        if (target) {
          adb(["shell", "input", "tap", String(target.cx), String(target.cy)]);
          await sleep(550);
          await tapNodeMatching((n) => /^复制$|^Copy$/i.test((n.text || n.desc || "").trim()), "copy submenu", 2500);
        } else {
          console.warn("[parity] RN session ... button not found");
        }
      }
    );

    // 10 Public share /s/... sheet
    await capture(
      "10-public-share-sheet.png",
      "10 Public Share",
      async () => {
        await page.locator(".session-action-menu button", { hasText: /分享|Share/ }).first().click({ timeout: 2500 });
      },
      async () => {
        await tapNodeMatching((n) => /分享|Share/i.test(n.text || n.desc), "share action", 2500);
      }
    );
    await page.keyboard.press("Escape").catch(() => {});
    adb(["shell", "input", "tap", "585", "420"]);
    await sleep(450);

    // 11 Batch bottom bar + live top-centered ToastStack
    await capture(
      "11-batch-bar-and-toast.png",
      "11 Batch Bar",
      async () => {
        await page.locator('[data-action="toggle-mobile-quick-add"]').first().click({ timeout: 3000 });
        await sleep(250);
        await page.locator(".mobile-quick-add-popover button", { hasText: /批量|Batch/ }).first().click({ timeout: 2500 });
        await sleep(250);
        await page.locator('[data-action="batch-select-all"]').first().click({ timeout: 2000 }).catch(() => {});
        await sleep(200);
        await page.locator('[data-action="batch-copy-links"]').first().click({ timeout: 2000 }).catch(() => {});
      },
      async () => {
        await tapNodeMatching((n) => /快速|新建|quick/i.test(n.desc) && n.cy < 260, "topbar + batch", 2500);
        await sleep(300);
        await tapNodeMatching((n) => /批量管理|批量|Batch/i.test(n.text || n.desc), "batch mode", 2500);
        await sleep(350);
        await tapNodeMatching((n) => /全选|Select visible|Select all/i.test(n.text || n.desc), "batch select all", 2500);
        await sleep(250);
        await tapNodeMatching((n) => /复制|Copy/i.test(n.desc || n.text) && n.cy > 1800, "batch copy toast", 2500);
      }
    );
    // Cleanly exit batch mode on BOTH RN and Web LEFT before capturing 12
    await tapNodeMatching((n) => /完成|Done/i.test(n.text || n.desc), "exit batch mode", 2000);
    const webBatchExit = page.locator('[data-action="toggle-batch-mode"]').first();
    if (await webBatchExit.isVisible().catch(() => false)) {
      await webBatchExit.click({ timeout: 2000 }).catch(() => {});
    } else {
      const quickAdd = page.locator('[data-action="toggle-mobile-quick-add"]').first();
      if (await quickAdd.isVisible().catch(() => false)) {
        await quickAdd.click({ timeout: 2000 }).catch(() => {});
        await sleep(200);
        await page.locator(".mobile-quick-add-popover [data-action='toggle-batch-mode']").first().click({ timeout: 2000 }).catch(() => {});
      }
    }
    await sleep(450);

    // 12 ACTION_SEND share intake picker
    await capture(
      "12-share-intake-picker.png",
      "12 Share Intake",
      null,
      async () => {
        adb([
          "shell",
          `am start -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT 'Check route B UI parity screenshot' -n ${MAIN_ACTIVITY}`,
        ]);
        await sleep(1000);
      }
    );

    console.log(`[parity] DONE (${shots.length} side-by-side PNGs in ${outDir})`);
  } finally {
    try { await browser?.close(); } catch {}
    try { adb(["shell", "wm", "size", "reset"], { ignoreError: true }); } catch {}
    try { adb(["shell", "wm", "density", "reset"], { ignoreError: true }); } catch {}
    try { adb(["reverse", "--remove", `tcp:${port}`], { ignoreError: true }); } catch {}
    try { serverProc?.kill("SIGTERM"); } catch {}
    try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error("[parity] FATAL:", err.message);
  process.exit(1);
});
