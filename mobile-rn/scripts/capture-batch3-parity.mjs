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
  let outDir = path.join(REPO_ROOT, ".tmp-parity-batch3");
  let only = "";
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--out-dir" && argv[i + 1]) {
      outDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--only" && argv[i + 1]) {
      only = String(argv[i + 1]).trim();
      i += 1;
    }
  }
  return { outDir, only };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function findFreePort(min = 42000, max = 48999) {
  return new Promise((resolve) => {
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
    stdio: ["ignore", "pipe", "pipe"],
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
        w: x2 - x1,
        h: y2 - y1,
        cx: Math.round((x1 + x2) / 2),
        cy: Math.round((y1 + y2) / 2),
      });
    }
    return nodes;
  } catch {
    return [];
  }
}

async function tapNodeMatching(predicate, label, timeoutMs = 4500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const nodes = dumpUiNodes();
    const hit = nodes.find(predicate);
    if (hit) {
      adb(["shell", "input", "tap", String(hit.cx), String(hit.cy)]);
      await sleep(600);
      return hit;
    }
    await sleep(300);
  }
  console.warn(`[parity-b3] Android node not found: ${label}`);
  return null;
}

function pressBack() {
  adb(["shell", "input", "keyevent", "4"]);
}

function swipeUp(ms = 320, y1 = 1800, y2 = 750) {
  adb(["shell", "input", "swipe", "585", String(y1), "585", String(y2), String(ms)]);
}

function seedBatch3Fixtures(homeDir) {
  const projA = path.join(homeDir, "Projects", "localmcp-batch3");
  fs.mkdirSync(projA, { recursive: true });
  const sampleFile = path.join(projA, "release-notes.txt");
  fs.writeFileSync(sampleFile, "LocalMCP Batch 3 parity verification report.\n66/66 items.\n", "utf8");
  fs.writeFileSync(path.join(projA, "README.md"), "# localmcp-batch3\n\nParity fixture.\n", "utf8");

  const skillsRoot = path.join(homeDir, ".codex", "skills");
  for (const [name, desc] of [
    ["ui-frontend", "Review borderless layout, spacing, and contrast ratios"],
    ["web-perf", "Audit frame stability, LCP, and scroll performance"],
    ["mobile-qa", "Verify 390x844 mobile viewport parity and gestures"],
  ]) {
    const sdir = path.join(skillsRoot, name);
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(
      path.join(sdir, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n`,
      "utf8"
    );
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

  const a2uiPayload = JSON.stringify([
    {
      createSurface: {
        surfaceId: "deploy-check",
        catalogId: "localmcp.basic.v1",
        dataModel: { env: "staging", notify: true, note: "66/66 ready" },
      },
    },
    {
      updateComponents: {
        surfaceId: "deploy-check",
        components: [
          { id: "root", component: "Card", title: "Release Gate Check", child: "col1" },
          { id: "col1", component: "Column", children: ["txt1", "sel1", "chk1", "btnRow"] },
          { id: "txt1", component: "Text", text: "Confirm target channel before building APK." },
          {
            id: "sel1",
            component: "ChoicePicker",
            label: "Channel",
            options: [
              { label: "Preview", value: "preview" },
              { label: "Stable", value: "stable" },
            ],
            value: { "@path": "/env" },
          },
          { id: "chk1", component: "CheckBox", label: "Notify adjudication session", value: { "@path": "/notify" } },
          { id: "btnRow", component: "Row", children: ["okBtn", "docBtn"] },
          {
            id: "okBtn",
            component: "Button",
            variant: "primary",
            child: "okTxt",
            action: { event: { name: "confirm_release" } },
          },
          { id: "okTxt", component: "Text", text: "Fill Draft" },
          {
            id: "docBtn",
            component: "Button",
            variant: "default",
            child: "docTxt",
            action: { openUrl: "https://github.com/ssesweb/local-mcp" },
          },
          { id: "docTxt", component: "Text", text: "Repo Docs" },
        ],
      },
    },
  ]);

  const a2uiMarkdown = [
    "## Batch 3 A2UI & Carousel",
    "",
    "Interactive A2UI 1.0 surface card below:",
    "",
    "```a2ui",
    a2uiPayload,
    "```",
    "",
    "````carousel",
    "### Slide 1: Contacts",
    "",
    "- 67+ Engines with Launch/Stop",
    "- 16 Avatar shapes & custom upload",
    "- 24 Built-in Bot templates",
    "<!-- slide -->",
    "### Slide 2: Connect & Settings",
    "",
    "- OS-grouped device roster",
    "- This Phone guards & permissions",
    "- 6-row flat Settings root",
    "````",
  ].join("\n");

  const richLines = [
    { timestamp: iso(15), type: "session_meta", payload: { id: "codex-b3-a2ui", cwd: projA } },
    { timestamp: iso(14), type: "turn_context", payload: { model: "gpt-5.4-codex", effort: "high" } },
    {
      timestamp: iso(12),
      type: "event_msg",
      payload: { type: "user_message", message: "请展示 Batch 3 A2UI 卡片与多页轮播验收效果" },
    },
    {
      timestamp: iso(12),
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "请展示 Batch 3 A2UI 卡片与多页轮播验收效果" }] },
    },
    {
      timestamp: iso(10),
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: a2uiMarkdown }] },
    },
    {
      timestamp: iso(10),
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: "A2UI 与轮播渲染完成" },
    },
  ];

  fs.writeFileSync(
    path.join(codexDayDir, "rollout-2026-12-26T12-00-00-codex-b3-a2ui.jsonl"),
    richLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "utf8"
  );

  // Seed peers file in temp HOME so OS grouping shows >= 2 groups
  const dataDir = path.join(homeDir, ".local-mcp");
  fs.mkdirSync(dataDir, { recursive: true });
  return { projA, sampleFile };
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
  try {
    json = JSON.parse(text);
  } catch {}
  return { ok: res.ok, status: res.status, data: json };
}

async function waitForHealth(origin, timeoutMs = 25000) {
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

async function seedServerState(origin, secretKey, sampleFile) {
  const login = await httpJson(origin, "/api/ui/login", "POST", { key: secretKey });
  const token = login.data?.token || secretKey;

  const bots = [
    ["DeepSeek Helper", "dsh", "cloud", "#14b3a5"],
    ["Release Pilot", "codex", "rocket", "#7a7a7a"],
    ["UI Reviewer", "claude", "palette", "#a8693f"],
  ];
  for (const [name, engine, shapeId, color] of bots) {
    const definition = getGalleryAvatarById(shapeId);
    await httpJson(
      origin,
      "/api/ui/bots",
      "POST",
      {
        name,
        description: `Batch 3 fixture bot (${engine})`,
        defaultEngine: engine,
        avatar: { kind: "open-bot-avatar", definition, color },
      },
      token
    );
  }

  // Create one real temporary file share for b3-11
  await httpJson(
    origin,
    "/api/ui/file-shares",
    "POST",
    {
      filePath: sampleFile,
      ttlKey: "6h",
      oneTime: false,
    },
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

async function dismissRnModal() {
  adb(["shell", "input", "tap", "585", "220"]);
  await sleep(450);
}

async function main() {
  const { outDir, only } = parseArgs(process.argv);
  fs.mkdirSync(outDir, { recursive: true });

  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const secretKey = randomUUID();
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-parity-b3-"));
  const { projA, sampleFile } = seedBatch3Fixtures(tempHome);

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
        LOCAL_CONTROL_ROOTS: projA,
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
    if (!healthy) throw new Error(`Isolated server failed to start on ${origin}`);
    await seedServerState(origin, secretKey, sampleFile);

    adb(["reverse", `tcp:${port}`, `tcp:${port}`]);
    adb(["shell", "wm", "size", "1170x2532"]);
    adb(["shell", "wm", "density", "480"]);
    adb(["shell", "pm", "clear", PKG]);
    await sleep(600);
    adb(["shell", "am", "start", "-n", MAIN_ACTIVITY]);
    await sleep(3000);

    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      locale: "zh-CN",
    });
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      try {
        localStorage.setItem("lmcp_ui_lang", "zh");
        localStorage.setItem("lmcp_ui_theme", "dark");
      } catch {}
    });
    const stitchPage = await ctx.newPage();
    await stitchPage.setContent("<html><body></body></html>");

    const shots = [];
    const capture = async (fileName, label, webAction, rnAction) => {
      if (only && !fileName.includes(only)) return;
      try {
        if (webAction) await webAction();
        await sleep(350);
      } catch (e) {
        console.warn(`[parity-b3] webAction failed for ${fileName}: ${e.message}`);
      }
      try {
        if (rnAction) await rnAction();
        await sleep(550);
      } catch (e) {
        console.warn(`[parity-b3] rnAction failed for ${fileName}: ${e.message}`);
      }
      const leftBuf = await page.screenshot({ fullPage: false });
      const rightBuf = adbScreencap();
      const target = path.join(outDir, fileName);
      await stitchSideBySide(stitchPage, leftBuf, rightBuf, label, target);
      shots.push(target);
      console.log(`[parity-b3] saved ${fileName}`);
    };

    // Navigate web to login gate first for b3-06 unpaired shot
    await page.goto(`${origin}/remote/chat`, { waitUntil: "domcontentloaded" });
    await sleep(800);

    await capture(
      "b3-06-connect-gate-unpaired.png",
      "B3-06 Unpaired Gate",
      null,
      null
    );

    // Pair RN app cleanly (handle collapsible single input + key toggle, never log secretKey)
    const manualBtn = dumpUiNodes().find((n) => /手动|地址|连接|Manual|Paste/i.test(`${n.text} ${n.desc}`) && n.clickable && !/扫码|Scan/i.test(`${n.text} ${n.desc}`));
    if (manualBtn) {
      adb(["shell", "input", "tap", String(manualBtn.cx), String(manualBtn.cy)]);
      await sleep(450);
    }
    const pairUri = `${origin}?key=${secretKey}`;
    const gateEdits = dumpUiNodes().filter((n) => n.cls === "android.widget.EditText");
    if (gateEdits.length >= 1) {
      adb(["shell", "input", "tap", String(gateEdits[0].cx), String(gateEdits[0].cy)]);
      await sleep(250);
      adb(["shell", "input", "text", pairUri]);
      await sleep(300);
      pressBack();
      await sleep(400);
    }
    await tapNodeMatching((n) => /^(连接|Connect|立即连接|提交|配对)/i.test((n.text || n.desc || "").trim()), "submit connect gate", 4500);
    let paired = false;
    const deadline = Date.now() + 14000;
    while (Date.now() < deadline) {
      if (dumpUiNodes().some((n) => /消息|Messages|通讯录|Contacts|置顶/i.test(n.text || n.desc))) {
        paired = true;
        break;
      }
      await sleep(500);
    }
    if (!paired) {
      // Fallback: open optional key input if single-paste uri was rejected
      const keyToggle = dumpUiNodes().find((n) => /密钥|Key/i.test(`${n.text} ${n.desc}`));
      if (keyToggle) {
        adb(["shell", "input", "tap", String(keyToggle.cx), String(keyToggle.cy)]);
        await sleep(350);
      }
      const edits2 = dumpUiNodes().filter((n) => n.cls === "android.widget.EditText");
      if (edits2.length >= 2) {
        adb(["shell", "input", "tap", String(edits2[0].cx), String(edits2[0].cy)]);
        await sleep(200);
        adb(["shell", "input", "keyevent", "123"]);
        for (let i = 0; i < 64; i += 1) adb(["shell", "input", "keyevent", "67"]);
        adb(["shell", "input", "text", origin]);
        await sleep(200);
        adb(["shell", "input", "tap", String(edits2[1].cx), String(edits2[1].cy)]);
        await sleep(200);
        adb(["shell", "input", "text", secretKey]);
        await sleep(250);
        pressBack();
        await sleep(350);
        await tapNodeMatching((n) => /^(连接|Connect|立即连接|提交)/i.test((n.text || n.desc || "").trim()), "retry connect", 4000);
        await sleep(2500);
      }
    }
    if (!dumpUiNodes().some((n) => /消息|Messages|通讯录|Contacts|置顶/i.test(n.text || n.desc))) {
      throw new Error("Android RN failed to pair and reach MessagesScreen");
    }

    // Sign in web Playwright
    const pwInput = page.locator("input[type='password']").first();
    if (await pwInput.isVisible().catch(() => false)) {
      await pwInput.fill(secretKey);
      const submitBtn = page.locator("button[type='submit']").first();
      if (await submitBtn.isVisible().catch(() => false)) await submitBtn.click();
      else await page.keyboard.press("Enter");
      await page.waitForSelector(".session-item, .mobile-tab-bar", { timeout: 10000 }).catch(() => {});
    }
    await sleep(1400);

    // 1. b3-13 A2UI 1.0 + Carousel
    await capture(
      "b3-13-chat-a2ui-carousel.png",
      "B3-13 A2UI+Carousel",
      async () => {
        await page.locator(".session-item", { hasText: /Batch 3|A2UI/i }).first().click({ timeout: 4000 });
        await sleep(1000);
        await page.evaluate(() => {
          const el = document.querySelector(".detail-scroll, .messages-scroll, .chat-messages, main");
          if (el) el.scrollTop = el.scrollHeight;
        });
      },
      async () => {
        await tapNodeMatching((n) => /Batch 3|A2UI/i.test(n.text || n.desc), "open a2ui session", 4500);
        await sleep(1200);
        swipeUp(280, 1800, 900);
      }
    );

    // 2. b2-08-recheck-slash-keyboard
    await capture(
      "b2-08-recheck-slash-keyboard.png",
      "B2-08 Slash+KB",
      async () => {
        const ta = page.locator("#composer-form textarea").first();
        await ta.click({ timeout: 3000 });
        await ta.fill("/");
        await sleep(350);
      },
      async () => {
        const edits = dumpUiNodes().filter((n) => n.cls === "android.widget.EditText" && n.cy > 1400);
        if (edits[0]) {
          adb(["shell", "input", "tap", String(edits[0].cx), String(edits[0].cy)]);
          await sleep(550);
          adb(["shell", "input", "text", "/"]);
          await sleep(750);
        }
      }
    );
    await page.locator("#composer-form textarea").first().fill("").catch(() => {});
    pressBack();
    await sleep(350);
    await tapNodeMatching((n) => /返回|Back/i.test(n.desc), "back from chat", 3000);
    await sleep(500);

    const clickVisibleTab = async (tabId) => {
      const btn = page.locator(`button[data-mobile-tab="${tabId}"]:visible`).first();
      await btn.click({ timeout: 3500 });
      await sleep(500);
    };

    // 3. b3-01 Contacts Dark
    await capture(
      "b3-01-contacts-dark.png",
      "B3-01 Contacts Dark",
      async () => {
        const backBtn = page.locator('[data-action="back-list"]:visible, .mobile-back-btn:visible').first();
        if (await backBtn.isVisible().catch(() => false)) {
          await backBtn.click().catch(() => {});
          await sleep(400);
        }
        await clickVisibleTab("contacts");
      },
      async () => {
        await tapNodeMatching((n) => /^(通讯录|Contacts)$/i.test((n.text || n.desc || "").trim()), "contacts tab dark", 3500);
      }
    );

    // 4. b3-03 Create Bot + Avatar Picker
    await capture(
      "b3-03-create-bot-avatar-picker.png",
      "B3-03 Create Bot",
      async () => {
        await page.locator('[data-action="create-bot"]:visible').first().click({ timeout: 3000 }).catch(() => {});
      },
      async () => {
        const btns = dumpUiNodes().filter((n) => n.clickable && n.cy > 80 && n.cy < 320 && n.cx > 850);
        if (btns[btns.length - 1]) {
          adb(["shell", "input", "tap", String(btns[btns.length - 1].cx), String(btns[btns.length - 1].cy)]);
          await sleep(600);
        }
      }
    );
    await page.keyboard.press("Escape").catch(() => {});
    await page.locator('.modal-close:visible, [data-action="close-modal"]:visible').first().click({ timeout: 1000 }).catch(() => {});
    await dismissRnModal();

    // 5. b3-04 24 Templates Sheet
    await capture(
      "b3-04-bot-templates-24-sheet.png",
      "B3-04 24 Templates",
      async () => {
        await page.locator('[data-action="room-open-templates-modal"]:visible').first().click({ timeout: 3000 }).catch(() => {});
      },
      async () => {
        const btns = dumpUiNodes().filter((n) => n.clickable && n.cy > 80 && n.cy < 320 && n.cx > 600);
        if (btns[0]) {
          adb(["shell", "input", "tap", String(btns[0].cx), String(btns[0].cy)]);
          await sleep(650);
        }
      }
    );
    await page.keyboard.press("Escape").catch(() => {});
    await page.locator('.modal-close:visible, [data-action="close-modal"]:visible').first().click({ timeout: 1000 }).catch(() => {});
    await dismissRnModal();

    // 6. b3-05 Bot Profile Edit
    await capture(
      "b3-05-bot-profile-edit.png",
      "B3-05 Bot Profile",
      async () => {
        const mgr = page.locator('[data-action="open-bot-manager"]:visible').first();
        if (await mgr.isVisible().catch(() => false)) {
          await mgr.click({ timeout: 2000 }).catch(() => {});
        } else {
          await page.locator('[data-tab-panel="contacts"] .mobile-contact-row:visible', { hasText: /DeepSeek Helper/i }).first().click({ timeout: 2500 }).catch(() => {});
        }
      },
      async () => {
        await tapNodeMatching((n) => /DeepSeek Helper/i.test(n.text || n.desc), "open bot profile", 3500);
      }
    );
    await page.keyboard.press("Escape").catch(() => {});
    await page.locator('.modal-close:visible, [data-action="close-modal"]:visible').first().click({ timeout: 1000 }).catch(() => {});
    await dismissRnModal();

    // 7. b3-02 Contacts Light
    await capture(
      "b3-02-contacts-light.png",
      "B3-02 Contacts Light",
      async () => {
        await page.evaluate(() => {
          document.documentElement.classList.remove("dark");
          document.documentElement.dataset.themeMode = "light";
          document.documentElement.style.colorScheme = "light";
        });
      },
      async () => {
        await tapNodeMatching((n) => /^(设置|Settings)$/i.test((n.text || n.desc || "").trim()), "settings tab light", 3000);
        await sleep(300);
        await tapNodeMatching((n) => /通用|General/i.test(n.text || n.desc), "open general", 3000);
        await sleep(300);
        await tapNodeMatching((n) => /极昼|ZENITH|浅色|Light/i.test(n.text || n.desc), "pick light", 3000);
        await sleep(300);
        pressBack();
        await sleep(300);
        await tapNodeMatching((n) => /^(通讯录|Contacts)$/i.test((n.text || n.desc || "").trim()), "contacts tab light", 3000);
      }
    );
    // Restore dark theme
    await page.evaluate(() => {
      document.documentElement.classList.add("dark");
      document.documentElement.dataset.themeMode = "dark";
      document.documentElement.style.colorScheme = "dark";
    });
    await tapNodeMatching((n) => /^(设置|Settings)$/i.test((n.text || n.desc || "").trim()), "settings tab dark", 3000);
    await sleep(250);
    await tapNodeMatching((n) => /通用|General/i.test(n.text || n.desc), "open general dark", 3000);
    await sleep(250);
    await tapNodeMatching((n) => /曜黑|ECLIPSE|深色|Dark/i.test(n.text || n.desc), "pick dark", 3000);
    await sleep(250);
    pressBack();
    await sleep(250);

    // 8. b3-07 Connect Devices List
    await capture(
      "b3-07-connect-devices-list.png",
      "B3-07 Connect List",
      async () => {
        await clickVisibleTab("connect");
      },
      async () => {
        await tapNodeMatching((n) => /^(接入|Connect)$/i.test((n.text || n.desc || "").trim()), "connect tab", 3500);
      }
    );

    // 9. b3-08 Connect Device Detail
    await capture(
      "b3-08-connect-device-detail.png",
      "B3-08 Device Detail",
      async () => {
        await page.locator('[data-action="connect-open-device-detail"]:visible').first().click({ timeout: 3000 }).catch(() => {});
      },
      async () => {
        await tapNodeMatching((n) => /Studio-PC/i.test(n.text || n.desc) && n.cy > 600, "open device detail", 3500);
      }
    );
    await page.locator('[data-action="connect-device-detail-back"]:visible').first().click({ timeout: 1500 }).catch(() => {});
    pressBack();
    await sleep(400);

    // 10. b3-09 This Phone Node Permissions
    await capture(
      "b3-09-this-phone-node-permissions.png",
      "B3-09 Node Perms",
      async () => {
        await page.locator('[data-action="node-open-settings"]:visible').first().click({ timeout: 1500 }).catch(() => {});
      },
      async () => {
        await tapNodeMatching((n) => /权限与状态|Permissions & Status/i.test(n.text || n.desc), "open this phone perms", 3500);
      }
    );
    pressBack();
    await sleep(350);

    // 11. b3-10 Settings 6-row Main
    await capture(
      "b3-10-settings-6-rows-main.png",
      "B3-10 Settings 6 Rows",
      async () => {
        await clickVisibleTab("me");
      },
      async () => {
        await tapNodeMatching((n) => /^(设置|Settings)$/i.test((n.text || n.desc || "").trim()), "settings tab root", 3500);
      }
    );

    // 12. b3-11 Settings Temp File Share (expand QR)
    await capture(
      "b3-11-settings-temp-file-share.png",
      "B3-11 Temp File Share",
      async () => {
        await page.locator('[data-me-subview="temp-files"]:visible').first().click({ timeout: 3000 }).catch(() => {});
        await sleep(600);
        await page.locator('[data-action="temp-file-qr"]:visible').first().click({ timeout: 2500 }).catch(() => {});
      },
      async () => {
        await tapNodeMatching((n) => /临时文件|Temporary Files/i.test(n.text || n.desc), "open temp files", 3500);
        await sleep(700);
        await tapNodeMatching((n) => /二维码|QR/i.test(n.text || n.desc), "expand temp file qr", 3000);
      }
    );
    await page.locator('.tg-settings-back:visible').first().click({ timeout: 1500 }).catch(() => {});
    pressBack();
    await sleep(350);

    // 13. b3-12 Settings About & Sanitized Diagnostics
    await capture(
      "b3-12-settings-general-about.png",
      "B3-12 Settings About",
      async () => {
        await page.locator('[data-me-subview="about"]:visible').first().click({ timeout: 3000 }).catch(() => {});
      },
      async () => {
        await tapNodeMatching((n) => /关于 LocalMCP|About LocalMCP/i.test(n.text || n.desc), "open about", 3500);
      }
    );

    console.log(`[parity-b3] DONE (${shots.length} side-by-side PNGs in ${outDir})`);
  } finally {
    try { await browser?.close(); } catch {}
    try { adb(["shell", "wm", "size", "reset"]); } catch {}
    try { adb(["shell", "wm", "density", "reset"]); } catch {}
    try { adb(["reverse", "--remove", `tcp:${port}`]); } catch {}
    try { serverProc?.kill("SIGTERM"); } catch {}
    try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error("[parity-b3] FATAL:", err.message);
  process.exit(1);
});
