import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DOC_ACK_ENV_VAR = "LOCALMCP_DOC_ACK";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HEADER_RE = /^(feat|fix|refactor|docs|style|test|chore)\(([a-z0-9][a-z0-9._-]*)\): (.+)$/;
const TOKEN_LINE_RE = /`LOCALMCP_DOC_ACK`\s*(?:包含|includes)\s*`([a-z0-9][a-z0-9_-]+)`/;

export const GOVERNANCE_DOMAINS = Object.freeze([
  {
    id: "A",
    key: "designUi",
    label: "视觉模数与三语界面",
    docPath: "docs/DESIGN.md",
    sectionHeading: "## 5.",
    sectionLabel: "docs/DESIGN.md 第 5 节",
    matches: (f) =>
      /^(src\/ui\/public\/|src\/ui\/copy\.js$|desktop\/renderer-src\/|src\/core\/(portal-page|auth-page)\.js$|docs\/DESIGN\.md$)/.test(
        f
      ),
  },
  {
    id: "B",
    key: "runtimeSync",
    label: "桌面主进程、全量更新与本机安装目录同步",
    docPath: "AGENTS.md",
    sectionHeading: "## 3.",
    sectionLabel: "AGENTS.md 第 3 节",
    matches: (f) =>
      /^(desktop\/[^/]+\.(?:cjs|ps1)$|src\/core\/updat(?:e|er)[^/]*\.(?:c|m)?js$)/.test(f),
  },
  {
    id: "C",
    key: "agentSetup",
    label: "极速安装、CLI 运维与外部 Agent 接入",
    docPath: "docs/AGENT_SETUP.md",
    sectionHeading: null,
    sectionLabel: "docs/AGENT_SETUP.md 末尾",
    matches: (f) =>
      /^(bin\/|scripts\/install[^/]*|docs\/AGENT_SETUP\.md$|src\/core\/(?:auth|context-discovery)\.js$)/.test(f),
  },
  {
    id: "D",
    key: "toolsAgentsDocs",
    label: "MCP 工具、多引擎智能体会话与三语文档同步",
    docPath: "AGENTS.md",
    sectionHeading: "## 5.",
    sectionLabel: "AGENTS.md 第 5 节",
    matches: (f) =>
      /^(src\/tools\/|src\/agents\/|src\/ui\/sessions\/|src\/ui\/ui-db\.js$|src\/core\/(?:mesh|remote-links)\.js$|README(?:\.[a-z0-9_-]+)?\.md$|docs\/(?:CLI|README)[^/]*\.md$|skills\/|AGENTS\.md$)/.test(
        f
      ),
  },
  {
    id: "E",
    key: "releaseGate",
    label: "打包白名单、版本直链与三段式原子发版",
    docPath: "AGENTS.md",
    sectionHeading: "## 6.",
    sectionLabel: "AGENTS.md 第 6 节",
    matches: (f) =>
      /^(desktop\/build\/|package\.json$|version\.json$|docs\/THIRD_PARTY_NOTICES\.md$|scripts\/(?:.*release.*|pack-npm\.js|sync-version\.js)$|\.github\/workflows\/)/.test(
        f
      ),
  },
]);

/**
 * Configure git core.hooksPath to .githooks idempotently when running inside a git checkout.
 */
export function ensureGitHooksConfigured(rootDir = REPO_ROOT) {
  if (!existsSync(path.join(rootDir, ".git")) || !existsSync(path.join(rootDir, ".githooks"))) {
    return { configured: false, reason: "missing_git_or_hooks" };
  }
  try {
    const current = execFileSync("git", ["config", "--get", "core.hooksPath"], {
      cwd: rootDir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (current === ".githooks") {
      return { configured: true, already: true };
    }
  } catch {}
  try {
    execFileSync("git", ["config", "core.hooksPath", ".githooks"], {
      cwd: rootDir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { configured: true, already: false };
  } catch (err) {
    return { configured: false, error: err?.message || String(err) };
  }
}

/**
 * Classify changed repository paths into the 5 governance domains.
 */
export function classifyChangedDomains(files = []) {
  const list = (Array.isArray(files) ? files : [])
    .map((f) => String(f || "").replace(/\\/g, "/").trim())
    .filter(Boolean);
  const matchedDomains = GOVERNANCE_DOMAINS.filter((d) => list.some((f) => d.matches(f)));
  const domains = Object.fromEntries(GOVERNANCE_DOMAINS.map((d) => [d.key, matchedDomains.includes(d)]));
  return { files: list, domains, matchedDomains };
}

function sliceMarkdownSection(markdown, sectionHeading) {
  const text = String(markdown || "");
  if (!sectionHeading) return text;
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let capturing = false;
  const out = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    }
    if (!inFence && /^##\s+/.test(line)) {
      if (!capturing && line.startsWith(sectionHeading)) {
        capturing = true;
      } else if (capturing) {
        break;
      }
    }
    if (capturing) out.push(line);
  }
  return out.join("\n");
}

/**
 * Dynamically extract a governance section's reading confirmation token from the target markdown document.
 */
export function extractDomainDocAckToken(domain, { rootDir = REPO_ROOT, readContent = null } = {}) {
  if (!domain?.docPath) return "";
  let raw = "";
  if (typeof readContent === "function") {
    raw = String(readContent(domain.docPath) || "");
  } else {
    const full = path.join(rootDir, domain.docPath);
    if (!existsSync(full)) return "";
    raw = readFileSync(full, "utf8");
  }
  if (!raw) return "";
  const sectionText = sliceMarkdownSection(raw, domain.sectionHeading);
  const m = sectionText.match(TOKEN_LINE_RE);
  return m ? m[1].trim() : "";
}

export function parseDocAckTokens(raw) {
  return new Set(
    String(raw || "")
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function readRegisteredServerRoutes(rootDir) {
  const serverPath = path.join(rootDir, "src", "server.js");
  if (!existsSync(serverPath)) return new Set();
  const src = readFileSync(serverPath, "utf8");
  const routes = new Set();
  for (const m of src.matchAll(/["'`](\/(?:[a-z0-9_-]+(?:\/[a-z0-9_-]+)*))["'`]/gi)) {
    routes.add(m[1]);
  }
  return routes;
}

/**
 * Produce non-blocking [SOFT-CHECK] advisory hints for all 5 governance domains without forbidding valid evolution terms.
 */
export function collectSoftWarnings({ rootDir = REPO_ROOT, files = [], readContent = null } = {}) {
  const { files: cleanFiles, domains, matchedDomains } = classifyChangedDomains(files);
  const warnings = [];
  const readText =
    typeof readContent === "function"
      ? readContent
      : (rel) => {
          const full = path.join(rootDir, rel);
          return existsSync(full) ? readFileSync(full, "utf8") : "";
        };

  if (domains.designUi) {
    warnings.push(
      "[SOFT-CHECK] [域 A] 检测到桌面界面/工作台/三语文案改动，请核对 docs/DESIGN.md 模数栅格（U=64px、>=13px、<=3px）并运行 `node --test scripts/ui-layout-gate.test.js`。"
    );
  }
  if (domains.runtimeSync) {
    warnings.push(
      "[SOFT-CHECK] [域 B] 检测到 desktop/*.cjs、desktop/*.ps1 或更新模块改动，请按 AGENTS.md 第 3 节同步本机安装版 resources/app 并完成平滑重启或 reload 验证。"
    );
  }
  if (domains.agentSetup) {
    warnings.push(
      "[SOFT-CHECK] [域 C] 检测到安装脚本、CLI 入口或鉴权接入改动，请按 docs/AGENT_SETUP.md 核对原子写入 desktop-settings.json 热同步与密钥脱敏边界。"
    );
  }
  if (domains.toolsAgentsDocs) {
    const hints = [];
    if (cleanFiles.some((f) => /^src\/tools\//.test(f))) {
      hints.push("Schema additionalProperties: false / <=140 字符短句描述 / <15800B 体积上限");
    }
    if (cleanFiles.some((f) => /^(src\/agents\/|src\/ui\/sessions\/|src\/ui\/ui-db\.js$)/.test(f))) {
      hints.push("多引擎会话隔离、历史任务越界防护及 Windows 下 SQLite 句柄释放防 EBUSY");
    }
    if (cleanFiles.some((f) => /^(README|docs\/(?:CLI|README)|skills\/)/.test(f))) {
      hints.push("三语 README / CLI 与服务端当前工具路由一致性");
    }
    warnings.push(
      `[SOFT-CHECK] [域 D] 检测到 MCP 工具/智能体会话/文档改动，请对照 AGENTS.md 第 5 节核对：${hints.join("；") || "规范一致性"}。`
    );

    const routes = readRegisteredServerRoutes(rootDir);
    for (const rel of cleanFiles) {
      if (!/\.(md|mdx)$/i.test(rel)) continue;
      const body = String(readText(rel) || "");
      const masked = body.replace(/src\/ui\b|\/api\/ui\b|ui-[a-z0-9_-]+/g, "LEGIT_REF");
      const docRoutes = Array.from(
        masked.matchAll(/(?<![A-Za-z0-9_.-])(\/(?:ui|remote\/chat|mcp|health))(?![A-Za-z0-9_-])/g),
        (m) => m[1]
      );
      for (const route of new Set(docRoutes)) {
        if (routes.size > 0 && !routes.has(route) && !route.startsWith("/remote/chat")) {
          warnings.push(
            `[SOFT-CHECK] [域 D] ${rel} 提及路由 "${route}"，当前 src/server.js 未见同名注册路由；若是有意说明或新增请确认与服务端对齐。`
          );
        }
      }
      if (/\(M\d+[–-]\s*M\d+\)/.test(body)) {
        warnings.push(
          `[SOFT-CHECK] [域 D] ${rel} 出现硬件代数括号枚举（如 (M1–M4)），建议对照 AGENTS.md 第 5 节核对三语文档精简一致性。`
        );
      }
    }
  }
  if (domains.releaseGate) {
    const pkgHint = cleanFiles.includes("package.json")
      ? "检测到 package.json 改动，请额外核对 docs/THIRD_PARTY_NOTICES.md 与 9 个纯 JS/WASM 运行时依赖精简白名单；"
      : "";
    warnings.push(
      `[SOFT-CHECK] [域 E] ${pkgHint}请按 AGENTS.md 第 6 节核对双端 desktop/*.cjs 打包白名单、version:sync 直链同步与三段式发版门禁。`
    );
  }

  return {
    domains,
    matchedDomains,
    requiredDocs: matchedDomains.map((d) => ({
      id: d.id,
      doc: d.sectionLabel,
      docPath: d.docPath,
      reason: d.label,
    })),
    warnings,
  };
}

function getStagedFiles(rootDir = REPO_ROOT) {
  try {
    const out = execFileSync(
      "git",
      ["-c", "core.quotepath=false", "diff", "--cached", "--name-only", "--diff-filter=ACMR"],
      { cwd: rootDir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );
    return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export function getWorkingTreeChangedFiles(rootDir = REPO_ROOT) {
  try {
    const out = execFileSync(
      "git",
      ["-c", "core.quotepath=false", "status", "--porcelain"],
      { cwd: rootDir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );
    return out
      .split(/\r?\n/)
      .map((line) => {
        if (!line || line.length < 4) return "";
        const raw = line.slice(3).trim();
        const arrow = raw.indexOf(" -> ");
        return arrow >= 0 ? raw.slice(arrow + 4).trim() : raw;
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Evaluate multi-domain pre-commit doc-read canary gate without exposing any expected token in errors or source.
 */
export function checkPreCommitGate({
  rootDir = REPO_ROOT,
  env = process.env,
  stagedFiles = null,
  readContent = null,
} = {}) {
  const files = Array.isArray(stagedFiles) ? stagedFiles : getStagedFiles(rootDir);
  const { domains, matchedDomains, requiredDocs, warnings } = collectSoftWarnings({
    rootDir,
    files,
    readContent,
  });
  if (matchedDomains.length === 0) {
    return { ok: true, domains, matchedDomains, missingDomains: [], requiredDocs, warnings };
  }

  const provided = parseDocAckTokens(env?.[DOC_ACK_ENV_VAR]);
  const missingDomains = [];
  for (const domain of matchedDomains) {
    const expected = extractDomainDocAckToken(domain, { rootDir, readContent });
    if (!expected || !provided.has(expected)) {
      missingDomains.push({
        id: domain.id,
        label: domain.label,
        docPath: domain.docPath,
        sectionLabel: domain.sectionLabel,
        tokenConfigured: Boolean(expected),
      });
    }
  }

  if (missingDomains.length === 0) {
    return { ok: true, acked: true, domains, matchedDomains, missingDomains: [], requiredDocs, warnings };
  }

  const missingLines = missingDomains.map(
    (d) =>
      `  - [域 ${d.id} · ${d.label}] 缺少阅读确认，请前往 ${d.sectionLabel} 末尾阅读规范并获取确认口令`
  );
  return {
    ok: false,
    acked: false,
    domains,
    matchedDomains,
    missingDomains,
    requiredDocs,
    warnings,
    message: [
      "[软校验] 本次提交命中以下治理域，尚缺对应规范章节的阅读确认：",
      ...missingLines,
      "请在完成自检并读取上述章节末尾口令后，通过环境变量 LOCALMCP_DOC_ACK 传入（多域用英文逗号分隔）即可放行提交，不限制具体路由或词汇。",
    ].join("\n"),
  };
}

/**
 * Validate commit message conformance to the Chinese 3-part Commit specification in AGENTS.md Section 5.
 */
export function validateCommitMessageText(rawText) {
  const cleanedLines = String(rawText || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("#"));
  while (cleanedLines.length > 0 && cleanedLines[0].trim() === "") cleanedLines.shift();
  while (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1].trim() === "") cleanedLines.pop();

  if (cleanedLines.length === 0) {
    return { ok: false, reason: "Commit message 不能为空。", hint: "请阅读 AGENTS.md 第 5 节后按中文三段式规范填写。" };
  }
  const header = cleanedLines[0].trim();
  if (/^(Merge |Revert |fixup! |squash! )/.test(header)) {
    return { ok: true, bypassed: true };
  }
  const m = header.match(HEADER_RE);
  if (!m) {
    return {
      ok: false,
      reason: `首行 Header 格式不符: "${header}"。要求 <type>(<scope>): <50字内中文摘要且末尾不加句号>。`,
      hint: "请阅读 AGENTS.md 第 5 节「Git 与中文完备 Commit 规范」。",
    };
  }
  const subject = m[3].trim();
  if (/[.。]$/.test(subject)) {
    return {
      ok: false,
      reason: `首行摘要末尾请保持简洁无句号: "${subject}"`,
      hint: "请阅读 AGENTS.md 第 5 节「Git 与中文完备 Commit 规范」。",
    };
  }
  if (subject.length > 50) {
    return {
      ok: false,
      reason: `首行摘要长度 ${subject.length} 超过 50 字符限制。`,
      hint: "请精简 Header 并在空一行后的 Body 正文展开细节。",
    };
  }
  if (!/[\u4e00-\u9fff]/.test(subject)) {
    return {
      ok: false,
      reason: `首行摘要请使用简洁中文核心变更描述: "${subject}"`,
      hint: "请阅读 AGENTS.md 第 5 节「Git 与中文完备 Commit 规范」。",
    };
  }
  if (cleanedLines.length < 3 || cleanedLines[1].trim() !== "") {
    return {
      ok: false,
      reason: "Header 后请空一行并附带 Body 正文说明背景原因、核心做法与验证结果。",
      hint: "请使用 `git commit -F <utf8-msg-file>` 编写中文三段式提交说明。",
    };
  }
  const hasBodyContent = cleanedLines.slice(2).some((line) => line.trim().length > 0);
  if (!hasBodyContent) {
    return {
      ok: false,
      reason: "Body 正文不能为空。",
      hint: "请阅读 AGENTS.md 第 5 节补齐变更说明与验证结果。",
    };
  }
  return { ok: true };
}

function runCli() {
  const mode = process.argv[2] || "";
  if (mode === "setup") {
    const res = ensureGitHooksConfigured(REPO_ROOT);
    if (!res.configured && res.error) {
      console.error(`[git-hook] setup warning: ${res.error}`);
    }
    return;
  }
  if (mode === "pre-commit") {
    const res = checkPreCommitGate({ rootDir: REPO_ROOT, env: process.env });
    for (const w of res.warnings) {
      console.warn(w);
    }
    if (!res.ok) {
      console.error(`\n${res.message}\n`);
      process.exit(1);
    }
    return;
  }
  if (mode === "commit-msg") {
    const msgFile = process.argv[3];
    if (!msgFile || !existsSync(msgFile)) {
      console.error("[commit-msg] Missing commit message file path.");
      process.exit(1);
    }
    const text = readFileSync(msgFile, "utf8");
    const res = validateCommitMessageText(text);
    if (!res.ok) {
      console.error(`\n[commit-msg] ${res.reason}`);
      console.error(`${res.hint}\n`);
      process.exit(1);
    }
    return;
  }
  console.error("Usage: node scripts/git-hook.mjs <setup|pre-commit|commit-msg>");
  process.exit(1);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  runCli();
}
