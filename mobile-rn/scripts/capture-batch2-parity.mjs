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
  let outDir = path.join(REPO_ROOT, ".tmp-parity-batch2");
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
      await sleep(550);
      return hit;
    }
    await sleep(300);
  }
  console.warn(`[parity-b2] Android node not found: ${label}`);
  return null;
}

function pressBack() {
  adb(["shell", "input", "keyevent", "4"]);
}

function swipeUp(ms = 320, y1 = 1750, y2 = 900) {
  adb(["shell", "input", "swipe", "585", String(y1), "585", String(y2), String(ms)]);
}

function swipeDown(ms = 320, y1 = 900, y2 = 1750) {
  adb(["shell", "input", "swipe", "585", String(y1), "585", String(y2), String(ms)]);
}

function seedBatch2Fixtures(homeDir) {
  const projA = path.join(homeDir, "Projects", "localmcp-mobile");
  fs.mkdirSync(projA, { recursive: true });

  // Seed files for workspace code viewer, CSV, SVG, and real Git diff/commits
  fs.writeFileSync(
    path.join(projA, "README.md"),
    [
      "# localmcp-mobile",
      "",
      "Route B 1:1 parity workspace fixture.",
      "",
      "## Verification",
      "- Syntax-highlighted code viewer",
      "- Git Changes / Commits sub-tabs",
      "- Isolated SVG preview",
      "",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(projA, "app.ts"),
    [
      "export interface ParityConfig {",
      "  readonly theme: 'eclipse' | 'zenith';",
      "  readonly viewportWidth: number;",
      "  readonly viewportHeight: number;",
      "}",
      "",
      "export function buildParityConfig(): ParityConfig {",
      "  return {",
      "    theme: 'eclipse',",
      "    viewportWidth: 390,",
      "    viewportHeight: 844,",
      "  };",
      "}",
      "",
      "export const ready = true;",
      "",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(projA, "data.csv"),
    "module,status,items\nA1-A8,pass,8\nB1-B13,pass,13\nC1-C13,pass,12\nD1-D8,pass,8\nE1-E6,pass,6\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(projA, "logo.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#191815"/><path d="M16 44L32 16l16 28z" fill="#dfb053"/></svg>\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(projA, ".env"),
    "PARITY_DEMO_FLAG=enabled\nPARITY_REGION=local-sandbox\n",
    "utf8"
  );

  try {
    execFileSync("git", ["init", "-q"], { cwd: projA, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "parity@localmcp.test"], { cwd: projA, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Parity Fixture"], { cwd: projA, stdio: "ignore" });
    execFileSync("git", ["add", "README.md", "app.ts", "data.csv", "logo.svg"], { cwd: projA, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: initial parity fixture"], { cwd: projA, stdio: "ignore" });
    fs.appendFileSync(path.join(projA, "README.md"), "\nUpdated by batch 2 fixture commit.\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: projA, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "docs: add batch 2 fixture note"], { cwd: projA, stdio: "ignore" });
    // Leave uncommitted changes in app.ts for Git Diff accordion
    fs.writeFileSync(
      path.join(projA, "app.ts"),
      [
        "export interface ParityConfig {",
        "  readonly theme: 'eclipse' | 'zenith';",
        "  readonly viewportWidth: number;",
        "  readonly viewportHeight: number;",
        "  readonly safeEdgeSwipe: boolean;",
        "}",
        "",
        "export function buildParityConfig(): ParityConfig {",
        "  return {",
        "    theme: 'eclipse',",
        "    viewportWidth: 390,",
        "    viewportHeight: 844,",
        "    safeEdgeSwipe: true,",
        "  };",
        "}",
        "",
        "export const ready = true;",
        "export const batch = 2;",
        "",
      ].join("\n"),
      "utf8"
    );
  } catch (err) {
    console.warn("[parity-b2] git seed warning:", err.message);
  }

  // Seed skills for caret-aware / completion adjacent to CJK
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

  // Seed Codex sessions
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

  const longPrompt = [
    "[SKILL REFERENCES]",
    "- ui-frontend (C:/skills/ui-frontend/SKILL.md): Review borderless layout and contrast",
    "",
    "请完成 Batch 2 聊天流与工作台 1:1 像素对齐核验:",
    "1. 检查右上对齐金色竖轨用户气泡, 确保超长文本支持自动折叠与展开, 技能引用显示为可点击芯片.",
    "2. 检查助手正文完全去除外框线, 并正确渲染 GFM 表格, 告警提示框, 语法高亮代码块和文件行号芯片.",
    "3. 检查左侧 1.5px 金线过程流导轨, 点击单个步骤应从底部滑出完整 Diff 与终端输出抽屉.",
    "4. 检查双排悬浮输入舱的 + 三列宫格, 真实 .env 密钥弹窗, 光标原位 / 与 @ 补全以及双环额度卡.",
    "5. 检查右侧工作台多文件动态 Tab, 语法高亮行号代码阅读器以及 Git 变更/提交/分支与彩色折叠 Diff.",
    "6. 确保亮色 ZENITH 模式下 DeepSeek 鲸鱼图标与主文本对比度清晰可读, 无白块和裁切.",
  ].join("\n");

  const assistantGfm = [
    "## Batch 2 验收结论",
    "",
    "已完成聊天流, 悬浮输入舱与工作台核心能力对齐, 关键文件见 `app.ts:5`.",
    "",
    "| 模块 | 状态 | 备注 |",
    "| :--- | :---: | :--- |",
    "| 过程流导轨 | 通过 | 1.5px 左金线可展开单步详情 |",
    "| GFM 排版 | 通过 | 表格, 告警与代码高亮无外框 |",
    "| 安全隔离 | 通过 | 浏览器预览阻断控制面路径 |",
    "",
    "> [!NOTE]",
    "> SVG 文件预览已切换为隔离 base64 图片渲染, 禁止内联脚本执行.",
    "",
    "> [!WARNING]",
    "> 发版前请在真机再复核一次边缘横滑手势与软键盘顶起动画.",
    "",
    "```ts",
    "export interface ParityResult {",
    "  readonly module: string;",
    "  readonly passed: boolean;",
    "  readonly checks: number;",
    "}",
    "",
    "export const summary: ParityResult = {",
    '  module: "batch2-chat-workbench",',
    "  passed: true,",
    "  checks: 18,",
    "};",
    "```",
    "",
    "- [x] 移除助手正文外框并补齐复制/引用追加页脚",
    "- [x] 补齐光标原位斜杠与 @ 文件补全浮层",
    "- [ ] 等待裁决会话复核 Batch 2 对比图",
  ].join("\n");

  const richLines = [
    { timestamp: iso(12), type: "session_meta", payload: { id: "codex-b2-rich", cwd: projA } },
    { timestamp: iso(11), type: "turn_context", payload: { model: "gpt-5.4-codex", effort: "high" } },
    {
      timestamp: iso(11),
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 64000, output_tokens: 4400, total_tokens: 68400 },
          model_context_window: 200000,
        },
      },
    },
    { timestamp: iso(10), type: "event_msg", payload: { type: "user_message", message: longPrompt } },
    {
      timestamp: iso(10),
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: longPrompt }] },
    },
    {
      timestamp: iso(9),
      type: "response_item",
      payload: {
        type: "reasoning",
        summary: [
          {
            type: "summary_text",
            text: "Analyzed borderless bubble hierarchy, 1.5px gold rail spacing, and sandbox rules for BrowserPreviewView.",
          },
        ],
      },
    },
    {
      timestamp: iso(8),
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        call_id: "call_b2_shell_1",
        arguments: JSON.stringify({ cmd: "node --test scripts/tests/mobile-rn-ui-parity-gate.test.js" }),
      },
    },
    {
      timestamp: iso(7),
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_b2_shell_1",
        output: "PASS Gate 0.1..0.7\n18/18 tests passed in 3.31s\nSyntax & version links OK: 619 files",
      },
    },
    {
      timestamp: iso(6),
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "apply_patch",
        call_id: "call_b2_patch_1",
        input: [
          "*** Begin Patch",
          "*** Update File: app.ts",
          "@@",
          " export interface ParityConfig {",
          "   readonly theme: 'eclipse' | 'zenith';",
          "   readonly viewportWidth: number;",
          "   readonly viewportHeight: number;",
          "+  readonly safeEdgeSwipe: boolean;",
          " }",
          "@@",
          "-export const ready = true;",
          "+export const ready = true;",
          "+export const batch = 2;",
          "*** End Patch",
        ].join("\n"),
      },
    },
    {
      timestamp: iso(5),
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call_b2_patch_1",
        output: "Success. Updated the following files:\nM app.ts",
      },
    },
    {
      timestamp: iso(4),
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: assistantGfm }],
      },
    },
    {
      timestamp: iso(4),
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: "Batch 2 验收结论已生成." },
    },
  ];
  fs.writeFileSync(
    path.join(codexDayDir, "rollout-2026-12-26T10-00-00-codex-b2-rich.jsonl"),
    richLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "utf8"
  );

  // Waiting session for inline multi-select ask_user card
  const askLines = [
    { timestamp: iso(3), type: "session_meta", payload: { id: "codex-ask-02", cwd: projA } },
    { timestamp: iso(3), type: "turn_context", payload: { model: "gpt-5.4-codex", effort: "medium" } },
    { timestamp: iso(2), type: "event_msg", payload: { type: "user_message", message: "请确认发版前的视觉复核项" } },
    {
      timestamp: iso(2),
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "请确认发版前的视觉复核项" }] },
    },
    {
      timestamp: iso(1),
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "ask_call_b2_1",
        arguments: JSON.stringify({
          questions: [
            {
              id: "q_b2_1",
              header: "Parity",
              question: "Which Batch 2 screens require re-check before merge?",
              multiSelect: true,
              options: [
                { label: "GFM table & code block", description: "Borderless reply with syntax colors" },
                { label: "Composer + 3-col grid", description: "Warm gold icon tiles and .env sheet" },
                { label: "Workspace Git diff", description: "Collapsible colored diff accordion" },
              ],
            },
          ],
        }),
      },
    },
  ];
  fs.writeFileSync(
    path.join(codexDayDir, "rollout-2026-12-26T10-05-00-codex-ask-02.jsonl"),
    askLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "utf8"
  );

  return { projA };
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

async function seedBots(origin, secretKey) {
  const login = await httpJson(origin, "/api/ui/login", "POST", { key: secretKey });
  const token = login.data?.token || secretKey;

  const samples = [
    ["DeepSeek Helper", "dsh", "cloud", "#14b3a5"],
    ["Release Pilot", "codex", "rocket", "#7a7a7a"],
    ["UI Reviewer", "claude", "palette", "#a8693f"],
  ];
  for (const [name, engine, shapeId, color] of samples) {
    const definition = getGalleryAvatarById(shapeId);
    await httpJson(
      origin,
      "/api/ui/bots",
      "POST",
      {
        name,
        description: `Batch 2 fixture bot (${engine})`,
        defaultEngine: engine,
        avatar: { kind: "open-bot-avatar", definition, color },
      },
      token
    );
  }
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

async function dismissRnSheet() {
  // Tap dimmed backdrop near top-center so we never accidentally exit the session
  adb(["shell", "input", "tap", "585", "300"]);
  await sleep(450);
}

async function getRnComposerRowButtons() {
  const nodes = dumpUiNodes();
  // Composer row 2 sits strictly between y=2180 and y=2430 (avoids file chips and scroll-to-bottom pill)
  return nodes
    .filter((n) => n.clickable && n.cy > 2180 && n.cy < 2430 && n.h < 160)
    .sort((a, b) => a.cx - b.cx);
}

async function getRnTopbarButtons() {
  const nodes = dumpUiNodes();
  return nodes
    .filter((n) => n.clickable && n.cy > 80 && n.cy < 320 && n.cx > 680 && n.h < 180)
    .sort((a, b) => a.cx - b.cx);
}

async function main() {
  const { outDir, only } = parseArgs(process.argv);
  fs.mkdirSync(outDir, { recursive: true });

  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const secretKey = randomUUID();
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "lmcp-parity-b2-"));
  const { projA } = seedBatch2Fixtures(tempHome);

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
    await seedBots(origin, secretKey);

    adb(["reverse", `tcp:${port}`, `tcp:${port}`]);
    adb(["shell", "wm", "size", "1170x2532"]);
    adb(["shell", "wm", "density", "480"]);
    adb(["shell", "pm", "clear", PKG]);
    await sleep(600);
    adb(["shell", "am", "start", "-n", MAIN_ACTIVITY]);
    await sleep(2800);

    // Pair RN app cleanly (never log secretKey)
    const initialEdits = dumpUiNodes().filter((n) => n.cls === "android.widget.EditText");
    if (initialEdits.length >= 1) {
      adb(["shell", "input", "tap", String(initialEdits[0].cx), String(initialEdits[0].cy)]);
      await sleep(300);
      adb(["shell", "input", "text", origin]);
      await sleep(300);
      adb(["shell", "input", "keyevent", "61"]);
      await sleep(300);
      adb(["shell", "input", "text", secretKey]);
      await sleep(300);
      pressBack();
      await sleep(450);
    }
    await tapNodeMatching((n) => /connect|连接|pair/i.test(n.text || n.desc), "submit connect", 4500);
    let paired = false;
    const deadline = Date.now() + 14000;
    while (Date.now() < deadline) {
      if (dumpUiNodes().some((n) => /消息|Messages|Pinned Bots|置顶/i.test(n.text || n.desc))) {
        paired = true;
        break;
      }
      await sleep(500);
    }
    if (!paired) throw new Error("Android RN failed to pair and reach MessagesScreen");
    await sleep(1000);

    // Open Web /remote/chat in Playwright Chromium 390x844 @ 3x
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

    await page.goto(`${origin}/remote/chat`, { waitUntil: "domcontentloaded" });
    await sleep(600);
    const pwInput = page.locator("input[type='password']").first();
    if (await pwInput.isVisible().catch(() => false)) {
      await pwInput.fill(secretKey);
      const submitBtn = page.locator("button[type='submit']").first();
      if (await submitBtn.isVisible().catch(() => false)) await submitBtn.click();
      else await page.keyboard.press("Enter");
      await page.waitForSelector(".session-item", { timeout: 10000 }).catch(() => {});
    }
    await sleep(1600);

    // Open rich Batch 2 session on both Web and RN
    const openRichSession = async () => {
      await page.locator(".session-item", { hasText: /Batch 2|1:1 像素/i }).first().click({ timeout: 4000 });
      await sleep(1000);
      await tapNodeMatching((n) => /Batch 2|1:1 像素|验收结论/i.test(n.text || n.desc), "open rich session", 4500);
      await sleep(1200);
    };
    await openRichSession();

    const shots = [];
    const capture = async (fileName, label, webAction, rnAction) => {
      if (only && !fileName.includes(only)) return;
      try {
        if (webAction) await webAction();
        await sleep(350);
      } catch (e) {
        console.warn(`[parity-b2] webAction failed for ${fileName}: ${e.message}`);
      }
      try {
        if (rnAction) await rnAction();
        await sleep(500);
      } catch (e) {
        console.warn(`[parity-b2] rnAction failed for ${fileName}: ${e.message}`);
      }
      const leftBuf = await page.screenshot({ fullPage: false });
      const rightBuf = adbScreencap();
      const target = path.join(outDir, fileName);
      await stitchSideBySide(stitchPage, leftBuf, rightBuf, label, target);
      shots.push(target);
      console.log(`[parity-b2] saved ${fileName}`);
    };

    // 01 Dark chat view (scroll to top to show user bubble + skill chip + collapse toggle)
    await capture(
      "b2-01-chat-eclipse-dark.png",
      "B2-01 Chat Dark",
      async () => {
        await page.evaluate(() => {
          const el = document.querySelector(".detail-scroll, .messages-scroll, .chat-messages, main");
          if (el) el.scrollTop = 0;
        });
      },
      async () => {
        swipeDown(260, 700, 1800);
        await sleep(300);
        swipeDown(260, 700, 1800);
      }
    );

    // 02 Light ZENITH chat view (check contrast + borderless reply)
    await capture(
      "b2-02-chat-zenith-light.png",
      "B2-02 Chat Light",
      async () => {
        await page.evaluate(() => {
          document.documentElement.classList.remove("dark");
          document.documentElement.dataset.themeMode = "light";
          document.documentElement.style.colorScheme = "light";
          document.documentElement.style.backgroundColor = "#f5f4f1";
        });
      },
      async () => {
        // Toggle theme via Settings -> ZENITH -> back to Messages -> re-open rich session
        await tapNodeMatching((n) => /返回|Back/i.test(n.desc), "back to list for light", 2500);
        await sleep(400);
        await tapNodeMatching((n) => /^(设置|Settings)$/i.test((n.text || "").trim()), "settings tab", 2500);
        await sleep(300);
        await tapNodeMatching((n) => /极昼|ZENITH|浅色|Light/i.test((n.text || n.desc || "").trim()), "light theme", 2500);
        await sleep(300);
        await tapNodeMatching((n) => /^(消息|Messages)$/i.test((n.text || "").trim()), "messages tab", 2500);
        await sleep(400);
        await tapNodeMatching((n) => /Batch 2|1:1 像素|验收结论/i.test(n.text || n.desc), "re-open rich light", 3500);
        await sleep(600);
      }
    );

    // Restore dark theme cleanly on both sides (skip theme cycling when --only is set)
    if (!only) {
    await page.evaluate(() => {
      document.documentElement.classList.add("dark");
      document.documentElement.dataset.themeMode = "dark";
      document.documentElement.style.colorScheme = "dark";
      document.documentElement.style.backgroundColor = "#111110";
    });
    await tapNodeMatching((n) => /返回|Back/i.test(n.desc), "back to list for dark", 2500);
    await sleep(400);
    await tapNodeMatching((n) => /^(设置|Settings)$/i.test((n.text || "").trim()), "settings tab dark", 2500);
    await sleep(300);
    await tapNodeMatching((n) => /曜黑|ECLIPSE|深色|Dark/i.test((n.text || n.desc || "").trim()), "dark theme", 2500);
    await sleep(300);
    await tapNodeMatching((n) => /^(消息|Messages)$/i.test((n.text || "").trim()), "messages tab dark", 2500);
    await sleep(400);
    await tapNodeMatching((n) => /Batch 2|1:1 像素|验收结论/i.test(n.text || n.desc), "re-open rich dark", 3500);
    await sleep(700);
    }

    // 03 GFM markdown table + alerts + highlighted code block + turn footer
    await capture(
      "b2-03-gfm-markdown-table-code.png",
      "B2-03 GFM Table+Code",
      async () => {
        await page.evaluate(() => {
          const el = document.querySelector(".detail-scroll, .messages-scroll, .chat-messages, main");
          if (el) el.scrollTop = el.scrollHeight;
        });
      },
      async () => {
        swipeUp(320, 1750, 650);
        await sleep(400);
        swipeUp(320, 1750, 650);
      }
    );

    // 04 Process rail expanded (left 1.5px gold rail)
    await capture(
      "b2-04-process-rail-expanded.png",
      "B2-04 Process Rail",
      async () => {
        await page.evaluate(() => {
          const pg = document.querySelector(".process-group");
          if (pg) {
            pg.scrollIntoView({ block: "start" });
            const btn = pg.querySelector("button, .process-summary, summary");
            if (btn) btn.click();
          }
        });
      },
      async () => {
        swipeDown(280, 750, 1800);
        await sleep(350);
        await tapNodeMatching(
          (n) => /^(已完成|正在执行)\s*·/.test((n.text || "").trim()) && n.cy > 260 && n.cy < 1950,
          "expand process rail",
          3500
        );
      }
    );

    // 05 Step detail / diff drawer
    await capture(
      "b2-05-step-detail-drawer.png",
      "B2-05 Step Detail",
      async () => {
        await page.locator(".process-step, .process-steps button, [data-step-key]").first().click({ timeout: 2500 }).catch(() => {});
      },
      async () => {
        await tapNodeMatching(
          (n) => /^(编辑|命令)/.test((n.text || "").trim()) && n.cy > 500 && n.cy < 1900,
          "tap edit step detail",
          3500
        );
        await sleep(700);
      }
    );
    await page.keyboard.press("Escape").catch(() => {});
    await page.locator("[data-action='close-modal'], .modal-close").first().click({ timeout: 1500 }).catch(() => {});
    await dismissRnSheet();

    // 06 Composer [+] 3-col warm-gold grid
    await capture(
      "b2-06-plus-3col-grid.png",
      "B2-06 Plus Grid",
      async () => {
        await page.locator('[data-action="toggle-combo"][data-combo="plus"]').first().click({ timeout: 3000 });
      },
      async () => {
        const row = await getRnComposerRowButtons();
        console.log("[parity-b2] composer row buttons:", row.map((b) => `${b.cx}:${b.text}|${b.desc}`).join(" , "));
        if (row[0]) {
          adb(["shell", "input", "tap", String(row[0].cx), String(row[0].cy)]);
          await sleep(500);
        }
      }
    );

    // 07 Real .env secret sheet
    await capture(
      "b2-07-env-secret-sheet.png",
      "B2-07 Env Secrets",
      async () => {
        await page.locator('[data-action="plus-open-env-secret"]').first().click({ timeout: 3000 });
      },
      async () => {
        await tapNodeMatching((n) => /存入密钥/.test((n.text || "").trim()) && n.cy > 1200, "open env secret sheet", 3000);
      }
    );
    await page.keyboard.press("Escape").catch(() => {});
    await page.locator("[data-action='close-modal'], .modal-close").first().click({ timeout: 1500 }).catch(() => {});
    await dismissRnSheet();

    // 08 Caret-aware / completion adjacent to CJK
    await capture(
      "b2-08-inline-slash-cjk.png",
      "B2-08 Slash CJK",
      async () => {
        const ta = page.locator("#composer-form textarea").first();
        await ta.click({ timeout: 3000 });
        await ta.fill("请帮我检查/");
        await sleep(300);
      },
      async () => {
        const edits = dumpUiNodes().filter((n) => n.cls === "android.widget.EditText" && n.cy > 1700);
        if (edits[0]) {
          adb(["shell", "input", "tap", String(edits[0].cx), String(edits[0].cy)]);
          await sleep(400);
          adb(["shell", "input", "text", "%s/"]);
          await sleep(600);
        }
      }
    );
    if (!only) {
    await page.locator("#composer-form textarea").first().fill("").catch(() => {});
    pressBack(); // hide keyboard
    await sleep(350);
    // Clear typed draft text quickly
    const editsClear = dumpUiNodes().filter((n) => n.cls === "android.widget.EditText" && n.cy > 1700);
    if (editsClear[0]) {
      adb(["shell", "input", "tap", String(editsClear[0].cx), String(editsClear[0].cy)]);
      await sleep(200);
      for (let i = 0; i < 8; i += 1) adb(["shell", "input", "keyevent", "67"]);
      pressBack();
      await sleep(350);
    }
    }

    // 09 Dual-ring quota detail sheet
    await capture(
      "b2-09-dual-ring-quota-sheet.png",
      "B2-09 Quota Sheet",
      async () => {
        const ringBtn = page.locator(".composer-ring-btn").first();
        if (await ringBtn.isVisible().catch(() => false)) {
          await ringBtn.click({ timeout: 2500 });
          await sleep(250);
          await page.locator('[data-action="open-quota"]').first().click({ timeout: 2000 }).catch(() => {});
        } else {
          await page.locator('[data-action="toggle-detail-more-menu"]').first().click({ timeout: 2000 }).catch(() => {});
          await sleep(200);
          await page.locator('[data-action="open-quota"]').first().click({ timeout: 2000 }).catch(() => {});
        }
      },
      async () => {
        const row = (await getRnComposerRowButtons()).filter((b) => !(b.text || "").trim() && !(b.desc || "").trim());
        console.log("[parity-b2] quota icon buttons:", row.map((b) => `${b.cx}:${b.cy}`).join(" , "));
        // Icon-only composer buttons: [+, DualRingGauge, PermShield]
        const ringBtn = row.find((b) => b.cx > 300 && b.cx < 490) || row[1];
        if (ringBtn) {
          adb(["shell", "input", "tap", String(ringBtn.cx), String(ringBtn.cy)]);
          await sleep(750);
        }
      }
    );
    await page.keyboard.press("Escape").catch(() => {});
    await page.locator("[data-action='close-modal'], .modal-close").first().click({ timeout: 1500 }).catch(() => {});
    await dismissRnSheet();

    // 10 Searchable model + effort + untruncated cross-engine handoff sheet
    await capture(
      "b2-10-model-effort-handoff-sheet.png",
      "B2-10 Model+Handoff",
      async () => {
        await page.locator(".composer-model-btn").first().click({ timeout: 3000 });
      },
      async () => {
        const row = await getRnComposerRowButtons();
        const modelBtn = row.find((b) => /gpt|codex|claude|model|默认/i.test(`${b.text} ${b.desc}`)) || row[row.length - 2];
        if (modelBtn) {
          adb(["shell", "input", "tap", String(modelBtn.cx), String(modelBtn.cy)]);
          await sleep(600);
        }
      }
    );
    await page.keyboard.press("Escape").catch(() => {});
    await dismissRnSheet();

    // 11 Chat topbar ... full More BottomSheet
    await capture(
      "b2-11-chat-more-sheet.png",
      "B2-11 Chat More",
      async () => {
        await page.locator('[data-action="toggle-detail-more-menu"]').first().click({ timeout: 2000 }).catch(async () => {
          await page.locator(".detail-header-actions button").last().click({ timeout: 2000 }).catch(() => {});
        });
      },
      async () => {
        const top = await getRnTopbarButtons();
        console.log("[parity-b2] topbar buttons:", top.map((b) => `${b.cx}:${b.text}|${b.desc}`).join(" , "));
        if (top.length > 0) {
          const last = top[top.length - 1];
          adb(["shell", "input", "tap", String(last.cx), String(last.cy)]);
          await sleep(500);
        }
      }
    );
    await page.keyboard.press("Escape").catch(() => {});
    await dismissRnSheet();

    // 12 Workspace Drawer: code viewer with line numbers + syntax highlight (app.ts)
    await capture(
      "b2-12-workspace-code-viewer.png",
      "B2-12 WS Code Viewer",
      async () => {
        await page.locator('.detail-header-actions [data-action="toggle-right-panel"]').first().click({ timeout: 3000 });
        await sleep(600);
        await page.locator("#right-pane-region button", { hasText: /文件管理|Files/i }).first().click({ timeout: 2500 }).catch(() => {});
        await sleep(500);
        await page.locator("#right-pane-region [data-rel='app.ts'], #right-pane-region .file-row, #right-pane-region button", { hasText: "app.ts" }).first().click({ timeout: 2500 }).catch(() => {});
        await sleep(700);
      },
      async () => {
        const top = await getRnTopbarButtons();
        // topbar order on narrow phone: [workspace PanelRight, new-session +, more ...]
        const wsTarget = top[0];
        if (wsTarget) {
          adb(["shell", "input", "tap", String(wsTarget.cx), String(wsTarget.cy)]);
          await sleep(1000);
        }
        await tapNodeMatching((n) => /app\.ts/i.test(n.text || n.desc) && n.cy > 250, "open app.ts in ws", 4000);
        await sleep(800);
      }
    );

    // 13 Workspace Drawer: Git Changes/Commits sub-tabs + collapsible colored diff accordion
    await capture(
      "b2-13-workspace-git-diff.png",
      "B2-13 WS Git Diff",
      async () => {
        const gitTab = page.locator('#right-pane-region .right-tab-btn[data-tab="git"]').first();
        if (await gitTab.isVisible().catch(() => false)) {
          await gitTab.click({ timeout: 2500 });
        } else {
          await page.locator('#right-pane-region [data-action="open-right-launcher"]').first().click({ timeout: 2000 }).catch(() => {});
          await sleep(300);
          await page.locator("#right-pane-region button", { hasText: /Git 变更|Git/i }).first().click({ timeout: 2500 }).catch(() => {});
        }
        await sleep(800);
      },
      async () => {
        await tapNodeMatching((n) => /^(变更|Diff|Git)/i.test((n.text || n.desc || "").trim()) && n.cy < 350, "ws git tab", 3500);
        await sleep(900);
      }
    );

    if (!only) {
    // Close workspace drawer cleanly before opening waiting ask session
    await page.locator('#right-pane-region [data-action="toggle-right-panel"]').first().click({ timeout: 2000 }).catch(() => {});
    await sleep(350);
    pressBack();
    await sleep(450);
    }

    // 14 Waiting session inline multi-select ask_user card
    await capture(
      "b2-14-inline-ask-card.png",
      "B2-14 Inline Ask",
      async () => {
        const backBtn = page.locator('[data-action="back-list"], .mobile-back-btn').first();
        if (await backBtn.isVisible().catch(() => false)) {
          await backBtn.click({ timeout: 2500 });
          await sleep(500);
        }
        await page.locator(".session-item", { hasText: /确认发版前|复核项/i }).first().click({ timeout: 4000 });
        await sleep(800);
      },
      async () => {
        await tapNodeMatching((n) => /返回|Back/i.test(n.desc), "back to list for ask", 2500);
        await sleep(450);
        await tapNodeMatching((n) => /确认发版前|复核项/i.test(n.text || n.desc), "open ask session", 4000);
        await sleep(800);
      }
    );

    console.log(`[parity-b2] DONE (${shots.length} side-by-side PNGs in ${outDir})`);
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
  console.error("[parity-b2] FATAL:", err.message);
  process.exit(1);
});
