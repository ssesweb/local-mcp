import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getAcpInstallHint } from "../../src/agents/acp-registry.js";
import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { detectAuthPageLanguage, normalizeSsrLang, renderAuthPageHtml } from "../../src/core/auth-page.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { buildDefaultHints } from "../../src/core/context-discovery.js";
import { handleFaviconRequest } from "../../src/core/favicon.js";
import { renderJoinPageHtml } from "../../src/core/join-page.js";
import { buildMeshSkillFiles } from "../../src/core/mesh.js";
import { renderNotFoundPageHtml } from "../../src/core/not-found-page.js";
import { renderPortalPageHtml } from "../../src/core/portal-page.js";
import { BUILTIN_SKILL_PACKS, listSkillPacks } from "../../src/core/skill-packs.js";
import { helpText as renderCliHelpText, options as parseCliOptions, translate as cliTranslate } from "../../src/cli/options.js";
import { createUiRouter } from "../../src/ui/api.js";
import {
  COMMAND_I18N_CATALOG,
  PERM_I18N_DESCRIPTIONS,
  SUPPORTED_UI_LOCALES,
  TOOL_I18N_CATALOG,
  UI_LOCALES,
  getUiCopy,
  localizeCommandOrSkillMeta,
  localizePermDescription,
  localizeToolMeta,
  normalizeUiLocale,
  pickLocalizedNotes,
  pickLocalizedSummary,
  resolveUiLocale,
} from "../../src/ui/copy.js";
import { renderShareShellHtml, renderShareUnavailableHtml } from "../../src/ui/share-page.js";

const require = createRequire(import.meta.url);
const { extractReleaseDigest } = require("../../src/core/update-state.cjs");
const mainRecovery = require("../../desktop/main.cjs");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const EXPECTED_LOCALES = ["zh", "zh-Hant", "en", "ja", "es", "ko", "fr", "de", "pt"];
const LONG_TEST_LOCALES = ["de", "es", "fr", "pt", "ko", "zh-Hant", "zh", "en", "ja"];

const NATIVE_LANG_NAMES = {
  zh: "简体中文",
  "zh-Hant": "繁體中文",
  en: "English",
  ja: "日本語",
  es: "Español",
  ko: "한국어",
  fr: "Français",
  de: "Deutsch",
  pt: "Português",
};

const FLAG_OR_REGION_RE = /[\uD83C][\uDDE6-\uDDFF][\uD83C][\uDDE6-\uDDFF]|[（(](?:Taiwan|Hong Kong|Macao|China|Brazil|Portugal|Spain|Mexico|France|Germany|Korea|Japan|US|UK|台灣|臺灣|香港|澳門|中國|巴西|葡萄牙|西班牙|法國|德國|韓國|日本|美國|英國)[）)]/i;

function extractPlaceholders(str) {
  const hits = String(str || "").match(/\{[a-zA-Z0-9_]+\}/g) || [];
  return [...new Set(hits)].sort();
}

function walkLeafStrings(node, prefix = "", out = new Map()) {
  if (typeof node === "string") {
    out.set(prefix, node);
    return out;
  }
  if (Array.isArray(node)) {
    out.set(`${prefix}.__length`, String(node.length));
    node.forEach((item, idx) => walkLeafStrings(item, `${prefix}[${idx}]`, out));
    return out;
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      walkLeafStrings(v, prefix ? `${prefix}.${k}` : k, out);
    }
  }
  return out;
}

function assertDictParity(dictsByLocale, label, { skipKeys = new Set() } = {}) {
  for (const loc of EXPECTED_LOCALES) {
    assert.ok(dictsByLocale[loc], `${label} missing locale ${loc}`);
  }
  const refKeys = Object.keys(dictsByLocale.zh).sort();
  for (const loc of EXPECTED_LOCALES) {
    const locKeys = Object.keys(dictsByLocale[loc]).sort();
    assert.deepEqual(locKeys, refKeys, `${label}[${loc}] keys diverge from zh`);
    for (const key of refKeys) {
      if (skipKeys.has(key)) continue;
      const refVal = String(dictsByLocale.zh[key] ?? "");
      const val = String(dictsByLocale[loc][key] ?? "");
      assert.ok(val.trim().length > 0, `${label}[${loc}].${key} must not be empty`);
      assert.deepEqual(
        extractPlaceholders(val),
        extractPlaceholders(refVal),
        `${label}[${loc}].${key} placeholder mismatch vs zh (${refVal} vs ${val})`
      );
    }
  }
}

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs = bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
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
      try { child.kill(); } catch {}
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

test("9-locale copy, catalogs, skill packs, SSR pages, Android resources, and normalization maintain 100% key parity", async () => {
  // 1. Canonical 9-locale contract (BCP 47 zh-Hant, zero zh-TW key, zero flags/region suffixes)
  assert.deepEqual([...SUPPORTED_UI_LOCALES], EXPECTED_LOCALES);
  assert.deepEqual(Object.keys(UI_LOCALES), EXPECTED_LOCALES);
  assert.equal(Object.hasOwn(UI_LOCALES, "zh-TW"), false, "zh-TW must not be a UI_LOCALES primary key");

  // 2. Normalization checks (including zh-TW/zh-HK/zh-MO/zh-Hant -> zh-Hant)
  const normCases = [
    ["zh-Hant", "zh-Hant"],
    ["zh-Hant-TW", "zh-Hant"],
    ["zh-TW", "zh-Hant"],
    ["zh_HK", "zh-Hant"],
    ["zh-MO", "zh-Hant"],
    ["zh-CN", "zh"],
    ["zh-SG", "zh"],
    ["en-GB", "en"],
    ["ja-JP", "ja"],
    ["es-419", "es"],
    ["ko-KR", "ko"],
    ["fr-FR", "fr"],
    ["de-AT", "de"],
    ["pt-BR", "pt"],
  ];
  for (const [input, expected] of normCases) {
    assert.equal(normalizeUiLocale(input), expected, `normalizeUiLocale(${input})`);
    assert.equal(resolveUiLocale("auto", input), expected, `resolveUiLocale(auto, ${input})`);
    assert.equal(normalizeSsrLang(input), expected, `normalizeSsrLang(${input})`);
    assert.equal(detectAuthPageLanguage({ headers: { "accept-language": `${input},en;q=0.7` } }, "", "auto").lang, expected);
    assert.equal(
      extractReleaseDigest({ notesI18n: { [expected]: [`Note-${expected}`] }, uiLanguage: input }).notes[0],
      `Note-${expected}`,
      `extractReleaseDigest(${input})`
    );
  }
  assert.equal(resolveUiLocale("auto", "ru-RU"), "en");

  // 3. UI_LOCALES deep leaf key + placeholder + pure language label parity
  const zhLeaves = walkLeafStrings(UI_LOCALES.zh);
  assert.ok(zhLeaves.size >= 1500, `Expected full UI_LOCALES leaf coverage, got ${zhLeaves.size}`);
  for (const loc of EXPECTED_LOCALES) {
    const locObj = UI_LOCALES[loc];
    assert.equal(locObj.langCode, loc);
    for (const [langId, expectedName] of Object.entries(NATIVE_LANG_NAMES)) {
      const renderedName = locObj.lang?.[langId];
      assert.equal(renderedName, expectedName, `UI_LOCALES.${loc}.lang[${langId}] mismatch`);
      assert.equal(FLAG_OR_REGION_RE.test(renderedName), false, `Forbidden flag/region in ${renderedName}`);
    }
    const leaves = walkLeafStrings(locObj);
    assert.deepEqual([...leaves.keys()].sort(), [...zhLeaves.keys()].sort(), `UI_LOCALES.${loc} key mismatch vs zh`);
    for (const [k, zhVal] of zhLeaves.entries()) {
      const locVal = leaves.get(k);
      assert.equal(typeof locVal, "string", `UI_LOCALES.${loc}.${k} must be string`);
      if (k !== "session.foldedToolsPrefix") {
        assert.ok(locVal.trim().length > 0, `UI_LOCALES.${loc}.${k} must not be empty`);
      }
      if (k === "langCode") continue;
      if (!k.endsWith(".__length")) {
        assert.deepEqual(
          extractPlaceholders(locVal),
          extractPlaceholders(zhVal),
          `Placeholder mismatch at UI_LOCALES.${loc}.${k}: zh=${zhVal} ${loc}=${locVal}`
        );
      }
    }
  }

  // 4. TOOL_I18N_CATALOG, COMMAND_I18N_CATALOG, PERM_I18N_DESCRIPTIONS parity
  for (const [toolId, entry] of Object.entries(TOOL_I18N_CATALOG)) {
    assert.equal(Object.hasOwn(entry, "zh-TW"), false, `Tool ${toolId} must use zh-Hant, not zh-TW`);
    for (const loc of EXPECTED_LOCALES) {
      assert.ok(Array.isArray(entry[loc]) && entry[loc].length === 2, `Tool ${toolId} missing ${loc}`);
      assert.ok(entry[loc][0].trim() && entry[loc][1].trim(), `Tool ${toolId}[${loc}] has empty title/desc`);
      const meta = localizeToolMeta(toolId, loc);
      assert.equal(meta.known, true);
      assert.equal(meta.name, entry[loc][0]);
    }
  }
  for (const [cmdId, entry] of Object.entries(COMMAND_I18N_CATALOG)) {
    assert.equal(Object.hasOwn(entry, "zh-TW"), false, `Command ${cmdId} must use zh-Hant, not zh-TW`);
    for (const loc of EXPECTED_LOCALES) {
      assert.ok(Array.isArray(entry[loc]) && entry[loc].length === 2, `Command ${cmdId} missing ${loc}`);
      assert.ok(entry[loc][0].trim() && entry[loc][1].trim(), `Command ${cmdId}[${loc}] has empty label/desc`);
      const meta = localizeCommandOrSkillMeta(cmdId, "", loc);
      assert.equal(meta.localized, true);
      assert.equal(meta.label, entry[loc][0]);
    }
  }
  for (const [permKey, entry] of Object.entries(PERM_I18N_DESCRIPTIONS)) {
    assert.equal(Object.hasOwn(entry, "zh-TW"), false, `Perm ${permKey} must use zh-Hant, not zh-TW`);
    for (const loc of EXPECTED_LOCALES) {
      assert.ok(String(entry[loc] || "").trim().length > 0, `Perm ${permKey} missing ${loc}`);
      assert.equal(localizePermDescription(permKey, loc), entry[loc]);
    }
  }

  // 5. Skill packs & fallback guarantees
  const calPack = BUILTIN_SKILL_PACKS.find((p) => p.id === "calendar");
  assert.ok(calPack);
  for (const loc of EXPECTED_LOCALES) {
    assert.ok(calPack.i18n[loc]?.title && calPack.i18n[loc]?.summary && calPack.i18n[loc]?.skillMd, `calendar missing ${loc}`);
    assert.match(calPack.i18n[loc].skillMd, /node calendar\.mjs/);
  }
  assert.equal(listSkillPacks({ locale: "de" })[0].title, calPack.i18n.de.title);
  assert.match(buildMeshSkillFiles("fr")["SKILL.md"], /Connecteur MCP local dynamique via LocalMCP/);
  assert.match(buildMeshSkillFiles("fr")["SKILL.md"], /# LocalMCP Universal Local MCP Connector/);
  assert.match(buildMeshSkillFiles("zh-Hant")["SKILL.md"], /內建通用動態本機 MCP 連接器/);
  assert.match(buildMeshSkillFiles("zh-Hant")["SKILL.md"], /多智能体协同/);
  assert.match(buildMeshSkillFiles("ko")["SKILL.md"], /범용 동적 로컬 MCP 커넥터/);
  assert.match(buildMeshSkillFiles("de")["SKILL.md"], /Universeller dynamischer lokaler MCP-Connector/);
  assert.match(buildMeshSkillFiles("es")["SKILL.md"], /Conector MCP local dinámico/);
  assert.match(buildMeshSkillFiles("pt")["SKILL.md"], /Conector MCP local dinâmico/);
  assert.match(getAcpInstallHint("omp", "de"), /^Install /);
  assert.match(getAcpInstallHint("omp", "zh-Hant"), /^請先安裝/);
  assert.match(buildDefaultHints("win32", "es").join(" "), /Prefer edit_file/);
  assert.equal(parseCliOptions(["--lang", "zh-Hant"]).lang, "zh");
  assert.equal(parseCliOptions(["--lang", "es"]).lang, "en");
  assert.equal(parseCliOptions([], { LANG: "de_DE.UTF-8" }).lang, "en");
  assert.throws(() => parseCliOptions(["--lang", "invalid_lang"]));
  assert.match(renderCliHelpText(cliTranslate("en")), /--lang zh\|zh-Hant\|en\|ja\|es\|ko\|fr\|de\|pt/);

  // 6. SSR & Share pages 9-locale embedded dict + HTML rendering
  const ssrChecks = [
    ["auth-ui", renderAuthPageHtml({ mode: "ui", lang: "zh", langPref: "auto" })],
    ["auth-oauth", renderAuthPageHtml({ mode: "oauth", lang: "zh" })],
    ["join", renderJoinPageHtml({ lang: "zh", langPref: "auto" }).html],
    ["not-found", renderNotFoundPageHtml({ lang: "zh", langPref: "auto" })],
    ["portal", renderPortalPageHtml({ lang: "zh", langPref: "auto" })],
  ];
  for (const [name, html] of ssrChecks) {
    const m = html.match(/var I18N = (\{[\s\S]*?\});\s*\r?\n\s*var META =/);
    assert.ok(m, `Could not extract embedded I18N from ${name}`);
    const parsedDict = JSON.parse(m[1].replaceAll("<\\/", "</"));
    assertDictParity(parsedDict, `SSR.${name}`);
    assert.match(html, /id="js-lang-select"/);
    for (const [code, label] of Object.entries(NATIVE_LANG_NAMES)) {
      assert.ok(html.includes(`value="${code}"`) && html.includes(label), `${name} select missing option ${code}`);
    }
    assert.equal(html.includes('value="zh-TW"'), false, `${name} select must not use zh-TW`);
  }
  for (const loc of EXPECTED_LOCALES) {
    const shareShell = renderShareShellHtml({ token: "tok_test", lang: loc });
    const shareDis = renderShareUnavailableHtml({ reason: "disabled", lang: loc });
    const shareNf = renderShareUnavailableHtml({ reason: "not_found", lang: loc });
    assert.ok(shareShell.includes(`lang="${loc === "zh" ? "zh" : loc}"`) || shareShell.includes(`lang="${loc === "zh" ? "zh-CN" : loc}"`));
    assert.ok(shareDis.length > 200 && !shareDis.includes("undefined"));
    assert.ok(shareNf.length > 200 && !shareNf.includes("undefined"));
  }

  // 7. Update digest & Desktop main zero-dep recovery 9-locale coverage
  for (const loc of EXPECTED_LOCALES) {
    const digest = extractReleaseDigest({
      summary: "较 v0.3.0 共 5 项更新（abc1234）",
      notesI18n: { [loc]: [`Fix (${loc})`] },
      uiLanguage: loc,
    });
    assert.ok(digest.summary.length > 5 && digest.summary.includes("5"), `extractReleaseDigest summary failed for ${loc}: ${digest.summary}`);
    assert.equal(digest.notes[0], `Fix (${loc})`);
    const bootHtml = mainRecovery.buildZeroDepBootRecoveryHtml({
      locale: loc,
      version: "0.2.11",
      classified: mainRecovery.classifyBootFatalError(Object.assign(new Error("Cannot find module './x.cjs'"), { code: "MODULE_NOT_FOUND" }), loc),
      detail: "stack",
      platform: "win32",
    });
    assert.ok(!bootHtml.includes("undefined"), `Boot recovery HTML undefined for ${loc}`);
  }
  assert.equal(mainRecovery.detectBootRecoveryLocale(""), mainRecovery.detectBootRecoveryLocale(undefined));

  // 8. DeviceIconPicker.jsx 9-locale COPY parity
  const pickerSrc = readFileSync(path.join(REPO_ROOT, "desktop", "renderer-src", "components", "DeviceIconPicker.jsx"), "utf8");
  const pickerCopyMatch = pickerSrc.match(/const COPY = (\{[\s\S]*?\n\});/);
  assert.ok(pickerCopyMatch, "DeviceIconPicker.jsx COPY block missing");
  const pickerCopy = new Function(`return ${pickerCopyMatch[1]}`)();
  for (const loc of EXPECTED_LOCALES) {
    assert.ok(pickerCopy[loc]?.label && pickerCopy[loc]?.customBtn && pickerCopy[loc]?.presets, `DeviceIconPicker missing ${loc}`);
    assert.deepEqual(Object.keys(pickerCopy[loc].presets).sort(), Object.keys(pickerCopy.zh.presets).sort());
  }

  // 9. Android res strings.xml, build.gradle.kts resourceConfigurations & shell-src/connect.html 9-locale parity
  assert.equal(existsSync(path.join(REPO_ROOT, "android", "app", "src", "main", "res", "values-zh-rTW")), false, "Must use values-b+zh+Hant, not values-zh-rTW");
  const androidGradle = readFileSync(path.join(REPO_ROOT, "android", "app", "build.gradle.kts"), "utf8");
  const resCfgMatch = androidGradle.match(/(?:resourceConfigurations|localeFilters)\s*(?:\+=|\.addAll\()\s*listOf\(([^)]+)\)/);
  assert.ok(resCfgMatch, "android/app/build.gradle.kts missing resourceConfigurations/localeFilters listOf(...)");
  const configuredAndroidLocales = Array.from(resCfgMatch[1].matchAll(/"([^"]+)"/g), (m) => m[1]);
  assert.equal(configuredAndroidLocales.includes("zh-rTW"), false, "android/app/build.gradle.kts must use b+zh+Hant, not zh-rTW");
  assert.deepEqual(
    [...configuredAndroidLocales].sort(),
    ["en", "zh", "b+zh+Hant", "ja", "es", "ko", "fr", "de", "pt"].sort(),
    "android/app/build.gradle.kts resourceConfigurations must include all 9 locales so AAPT2 does not strip them"
  );
  const androidFiles = [
    ["en", "values"],
    ["zh", "values-zh"],
    ["zh-Hant", "values-b+zh+Hant"],
    ["ja", "values-ja"],
    ["es", "values-es"],
    ["ko", "values-ko"],
    ["fr", "values-fr"],
    ["de", "values-de"],
    ["pt", "values-pt"],
  ];
  const parseStringsXml = (xml) => {
    const map = {};
    for (const m of xml.matchAll(/<string\s+name="([^"]+)">([\s\S]*?)<\/string>/g)) {
      map[m[1]] = m[2];
    }
    return map;
  };
  const androidDicts = {};
  for (const [loc, folder] of androidFiles) {
    const full = path.join(REPO_ROOT, "android", "app", "src", "main", "res", folder, "strings.xml");
    assert.equal(existsSync(full), true, `Missing Android strings.xml: ${folder}`);
    androidDicts[loc] = parseStringsXml(readFileSync(full, "utf8"));
  }
  const androidRefKeys = Object.keys(androidDicts.en).sort();
  assert.ok(androidRefKeys.length >= 11);
  for (const [loc] of androidFiles) {
    assert.deepEqual(Object.keys(androidDicts[loc]).sort(), androidRefKeys, `Android strings.xml[${loc}] key mismatch`);
    for (const k of androidRefKeys) {
      assert.ok(androidDicts[loc][k].trim().length > 0, `Android strings.xml[${loc}].${k} empty`);
      const refFmt = (androidDicts.en[k].match(/%\d+\$[sd]/g) || []).sort();
      const locFmt = (androidDicts[loc][k].match(/%\d+\$[sd]/g) || []).sort();
      assert.deepEqual(locFmt, refFmt, `Android strings.xml[${loc}].${k} format arg mismatch`);
    }
  }
  const connectHtml = readFileSync(path.join(REPO_ROOT, "android", "shell-src", "connect.html"), "utf8");
  const connectMapMatch = connectHtml.match(/var T_MAP = (\{[\s\S]*?\n\s*\});/);
  assert.ok(connectMapMatch, "connect.html T_MAP block missing");
  const connectDict = new Function(`return ${connectMapMatch[1]}`)();
  assertDictParity(connectDict, "android/shell-src/connect.html");
});

test("Playwright DOM overflow and font/control clipping audit across all 9 languages on Desktop, Web, Mobile, and SSR", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python Playwright not available");
    return;
  }

  const desktopDistDir = path.join(REPO_ROOT, "desktop", "renderer-dist");
  assert.equal(existsSync(path.join(desktopDistDir, "index.html")), true, "desktop/renderer-dist must be built");

  // 1. Desktop renderer HTTP server
  const desktopMime = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".woff2": "font/woff2",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".png": "image/png",
  };
  const desktopSrv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/favicon.ico") return res.writeHead(204).end();
    const rel = u.pathname === "/" ? "index.html" : u.pathname.replace(/^\/+/, "");
    const full = path.resolve(desktopDistDir, rel);
    if (!full.startsWith(desktopDistDir) || !existsSync(full)) return res.writeHead(404).end("Not Found");
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      "content-type": desktopMime[ext] || "application/octet-stream",
      "cache-control": "public, max-age=3600",
    });
    res.end(readFileSync(full));
  });
  await new Promise((r) => desktopSrv.listen(0, "127.0.0.1", r));

  // 2. Web / SSR Cockpit server
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "localmcp-i18n-pw-"));
  const home = path.join(tmpRoot, "home");
  const workDir = path.join(tmpRoot, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(path.join(workDir, "README.md"), "# i18n layout check\n", "utf8");

  const secret = "sec-i18n-layout-test-0001";
  const config = createRuntimeConfig({
    cwd: workDir,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: workDir,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "0",
      ALLOW_SHELL: "0",
      MCP_SERVER_NAME: "Desktop-i18n",
      UI_LANGUAGE: "zh",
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
      [
        "antigravity",
        {
          probe: () => ({ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }),
        },
      ],
    ]),
  });
  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const webSrv = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (handleFaviconRequest(req, res, u, config.state)) return;
    if (u.pathname === "/connect.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(readFileSync(path.join(REPO_ROOT, "android", "shell-src", "connect.html"), "utf8"));
      return;
    }
    const handled = await router.handle(req, res, u);
    if (!handled && !res.writableEnded) {
      const explicitLang = u.searchParams.get("lang") || "";
      const { lang, hasExplicit } = detectAuthPageLanguage(req, explicitLang, config.state.uiLanguage || "auto");
      res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
      res.end(
        renderNotFoundPageHtml({
          lang,
          langPref: hasExplicit ? lang : config.state.uiLanguage || "auto",
          hasExplicitLang: hasExplicit,
          serverName: config.state.serverName || "LocalMCP",
          requestPath: u.pathname || "/",
          assetVersion: router.getAssetVersion?.() || "",
        })
      );
    }
  });
  webSrv.on("upgrade", (req, socket, head) => router.handleUpgrade(req, socket, head));
  await new Promise((r) => webSrv.listen(0, "127.0.0.1", r));

  t.after(async () => {
    router.close();
    await hub.close();
    desktopSrv.closeAllConnections?.();
    webSrv.closeAllConnections?.();
    await Promise.all([
      new Promise((r) => desktopSrv.close(r)),
      new Promise((r) => webSrv.close(r)),
    ]);
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const desktopOrigin = `http://127.0.0.1:${desktopSrv.address().port}`;
  const webOrigin = `http://127.0.0.1:${webSrv.address().port}`;
  const loginRes = await fetch(`${webOrigin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];
  const sessionUrl = `${webOrigin}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/default`;

  const pyScript = `
import asyncio
import json
import os
import sys
from playwright.async_api import async_playwright

desktop_origin = sys.argv[1]
web_origin = sys.argv[2]
session_url = sys.argv[3]
ck_name, ck_val = sys.argv[4].split("=", 1)
locales = ["de", "es", "fr", "pt", "ko", "zh-Hant", "zh", "en", "ja"]
long_locales = ["de", "es", "fr", "pt"]
MAX_CTX = 2 if os.environ.get("CI") else 4

OVERFLOW_AND_FONT_JS = """() => {
    const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const clipped = [];
    const smallFonts = [];
    const vis = (el) => {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
    };
    for (const el of document.querySelectorAll('button, a, [role="tab"], select, .ctl-btn, .theme-btn, .paste-btn, .cta-btn, .card-cta, .mobile-bottom-tab, .desktop-rail-tab')) {
        if (!vis(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.right > window.innerWidth + 1.5 || r.left < -1.5) {
            clipped.push(['viewport_edge', el.tagName, (el.className || '').toString().slice(0, 60), el.textContent.trim().slice(0, 30), Math.round(r.left), Math.round(r.right), window.innerWidth]);
        }
        if (el.tagName !== 'SELECT' && el.scrollWidth > el.clientWidth + 2) {
            clipped.push(['scroll_clip', el.tagName, (el.className || '').toString().slice(0, 60), el.textContent.trim().slice(0, 30), el.scrollWidth, el.clientWidth]);
        }
    }
    for (const el of document.querySelectorAll('*')) {
        if (!vis(el)) continue;
        const hasText = Array.from(el.childNodes).some(n => n.nodeType === 3 && n.textContent.trim().length > 0);
        if (!hasText) continue;
        const fs = parseFloat(getComputedStyle(el).fontSize);
        if (fs < 12.8) smallFonts.push([el.tagName, (el.className || '').toString().slice(0, 40), fs, el.textContent.trim().slice(0, 25)]);
    }
    return { docOverflow, clipped: clipped.slice(0, 12), smallFonts: smallFonts.slice(0, 12) };
}"""

def build_desktop_init_js(loc):
    return f"""
    (() => {{
        const state = {{
            phase: "connected",
            appVersion: "0.2.11",
            systemLocale: "en-US",
            platform: "win32",
            arch: "x64",
            isPackaged: true,
            onboardingDismissed: true,
            connectorUrl: "https://demo-host.trycloudflare.com/mcp?secret-key=sec-demo",
            localUrl: "http://127.0.0.1:35035/mcp?secret-key=sec-demo",
            workbenchUrl: "https://demo-host.trycloudflare.com/remote/chat/win_demo#k=sec-demo",
            lan: {{ available: true, ip: "192.168.1.25", port: 35035, url: "http://192.168.1.25:35035/mcp?secret-key=sec-demo", reason: "" }},
            permissions: {{ ALLOW_READ: true, ALLOW_WRITES: false, ALLOW_SHELL: false, ALLOW_SCREENSHOT: false, ALLOW_GUI: false, ALLOW_APPLESCRIPT: false, ALLOW_OPEN: true, ALLOW_AGENTS: true }},
            allowedRoots: ["C:/repo/demo-workspace"],
            detectedDrives: ["C:/", "D:/"],
            updateState: "idle",
            updateInfo: {{ hasUpdate: false, latestVersion: "0.2.11", notesI18n: {{}} }},
            settings: {{
                connectionMode: "tunnel",
                tunnelProvider: "cloudflare_quick",
                language: "{loc}",
                theme: "dark",
                deviceName: "Office-Workstation",
                deviceId: "win_demo",
                onboardingDismissed: true,
                allowReads: true,
                allowWrites: false,
                allowShell: false,
                allowGui: false,
                allowAgents: true,
                allowedRoots: ["C:/repo/demo-workspace"],
                skillsDirectories: [],
                skillExposure: {{ enabled: true, mode: "all" }},
            }},
            performance: {{ autoLiteRecommended: false, hardwareAccelerated: true }},
        }};
        const peers = {{
            ok: true,
            self: {{ deviceId: "win_demo", displayName: "Office-Workstation", platform: "win32", isTemporaryTunnel: true, tunnelKind: "temporary" }},
            peers: [
                {{ deviceId: "p1", alias: "Studio-Mac", hostname: "studio-mac", platform: "darwin", permission: "full", online: true, status: "online", transportMode: "direct" }},
            ],
            discovery: {{ active: false, nearby: [], pendingRequests: [] }},
        }};
        const iconPresets = ["default", "windows", "mac", "linux", "server", "cloud"].map(id => ({{
            id,
            previewDataUrl: "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16'></svg>",
        }}));
        const noopOff = () => () => {{}};
        window.mcpDesktop = {{
            platform: "win32",
            arch: "x64",
            cancelUpdateDownload: async () => ({{ ok: true }}),
            getTailscaleFunnelStatus: async () => ({{ installed: true, ready: true, loggedIn: true }}),
            installTailscaleFunnel: async () => ({{ ok: true }}),
            removeTailscaleFunnel: async () => ({{ ok: true }}),
            recheckTailscaleFunnel: async () => ({{ ok: true }}),
            cancelTailscaleFunnelSetup: async () => ({{ ok: true }}),
            onState: noopOff,
            onAuditEvent: noopOff,
            onLogLine: noopOff,
            onUsage: noopOff,
            onWindowActivity: noopOff,
            onToast: noopOff,
            onPeerEvent: noopOff,
            onProtocolUri: noopOff,
            onQuestionEvent: noopOff,
            invoke: async (action, payload = {{}}) => {{
                if (action === "getState") return JSON.parse(JSON.stringify(state));
                if (action === "saveSettings") {{
                    Object.assign(state.settings, payload || {{}});
                    return JSON.parse(JSON.stringify(state));
                }}
                if (action === "getPeersState") return JSON.parse(JSON.stringify(peers));
                if (action === "getDeviceIconState") return {{ activeId: "default", presets: iconPresets }};
                if (action === "getPublicShareStats") return {{ activeCount: 0, totalBlobBytes: 0 }};
                if (action === "getLibrarySnapshot" || action === "getSkillsLibrary") return {{ ok: true, items: [], skills: [], engines: [], counts: {{}} }};
                if (action === "getSkillPacks") return {{ ok: true, packs: [] }};
                if (action === "getGuideState") return {{ ok: true, mode: "auto", content: "", sourceFiles: [] }};
                if (action === "getLogs") return {{ ok: true, items: [] }};
                return {{ ok: true }};
            }},
        }};
    }})();
    """

async def check_overflow_and_fonts(page, tag):
    res = await page.evaluate(OVERFLOW_AND_FONT_JS)
    assert res["docOverflow"] <= 1, f"[{tag}] horizontal page overflow: {res['docOverflow']}px"
    assert len(res["clipped"]) == 0, f"[{tag}] clipped/overflowing controls: {res['clipped']}"
    assert len(res["smallFonts"]) == 0, f"[{tag}] font < 13px detected: {res['smallFonts']}"

async def run_all():
    async with async_playwright() as p:
        browser = None
        for ch in ("msedge", "chrome", None):
            try:
                browser = await (p.chromium.launch(channel=ch, headless=True) if ch else p.chromium.launch(headless=True))
                break
            except Exception:
                continue
        if browser is None:
            print("NO_BROWSER")
            return

        errors = []
        sem = asyncio.Semaphore(MAX_CTX)
        desktop_ctx = await browser.new_context(viewport={"width": 1280, "height": 800})

        async def audit_desktop(vp_w, vp_h, loc):
            async with sem:
                page = await desktop_ctx.new_page()
                try:
                    await page.set_viewport_size({"width": vp_w, "height": vp_h})
                    await page.add_init_script(build_desktop_init_js(loc))
                    page.on("pageerror", lambda e: errors.append(f"desktop-{loc}-{vp_w}: {e}"))
                    await page.goto(desktop_origin + "/", wait_until="load")
                    await page.wait_for_selector(".hg-rail", timeout=10000)
                    await page.wait_for_timeout(60)
                    await check_overflow_and_fonts(page, f"desktop-{loc}-{vp_w}x{vp_h}-connect")

                    acc_btn = page.locator('[data-open-access-config="true"]').first
                    if await acc_btn.count() > 0:
                        await acc_btn.click()
                        await page.wait_for_timeout(60)
                        await check_overflow_and_fonts(page, f"desktop-{loc}-{vp_w}x{vp_h}-access")
                    sys_btn = page.locator('.hg-rail [data-nav-id="system"]').first
                    if await sys_btn.count() > 0:
                        await sys_btn.click()
                        await page.wait_for_timeout(60)
                        pol_tab = page.locator('[data-settings-tab="policy"]').first
                        if await pol_tab.count() > 0:
                            await pol_tab.click()
                            await page.wait_for_timeout(60)
                            await check_overflow_and_fonts(page, f"desktop-{loc}-{vp_w}x{vp_h}-policy")
                        set_tab = page.locator('[data-settings-tab="settings"]').first
                        if await set_tab.count() > 0:
                            await set_tab.click()
                            await page.wait_for_timeout(60)
                            await check_overflow_and_fonts(page, f"desktop-{loc}-{vp_w}x{vp_h}-system")
                    about_tab = page.locator('[data-settings-tab="about"]').first
                    if await about_tab.count() > 0:
                        await about_tab.click()
                        await page.wait_for_timeout(60)
                        await check_overflow_and_fonts(page, f"desktop-{loc}-{vp_w}x{vp_h}-about")
                        await page.locator('[data-download-from="about"]').click()
                        await page.locator('[data-android-download] img').wait_for()
                        sources = await page.locator('[data-apk-source]').all_text_contents()
                        assert len(sources) == (3 if loc == "zh" else 2) and all(sources), (loc, sources)
                        await check_overflow_and_fonts(page, f"desktop-{loc}-{vp_w}x{vp_h}-apk")
                finally:
                    await page.close()

        async def audit_ssr_anon(vp_w, vp_h):
            async with sem:
                ctx_anon = await browser.new_context(viewport={"width": vp_w, "height": vp_h})
                try:
                    page_anon = await ctx_anon.new_page()
                    page_anon.on("pageerror", lambda e: errors.append(f"anon-{vp_w}: {e}"))
                    for route_name, url in (("auth", f"{web_origin}/"), ("join", f"{web_origin}/join"), ("404", f"{web_origin}/missing-route-check")):
                        await page_anon.goto(url, wait_until="load")
                        await page_anon.wait_for_selector("#js-lang-select", timeout=10000)
                        for loc in long_locales + ["en", "ko", "zh-Hant"]:
                            await page_anon.select_option("#js-lang-select", loc)
                            await page_anon.wait_for_timeout(25)
                            await check_overflow_and_fonts(page_anon, f"ssr-{route_name}-{loc}-{vp_w}x{vp_h}")
                finally:
                    await ctx_anon.close()

        async def audit_ssr_portal(vp_w, vp_h):
            async with sem:
                ctx = await browser.new_context(viewport={"width": vp_w, "height": vp_h})
                try:
                    await ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": web_origin + "/"}])
                    page = await ctx.new_page()
                    page.on("pageerror", lambda e: errors.append(f"portal-{vp_w}: {e}"))
                    await page.goto(web_origin + "/", wait_until="load")
                    await page.wait_for_selector("#js-lang-select", timeout=10000)
                    for loc in long_locales + ["en", "ko", "zh-Hant"]:
                        await page.select_option("#js-lang-select", loc)
                        await page.wait_for_timeout(25)
                        await check_overflow_and_fonts(page, f"ssr-portal-{loc}-{vp_w}x{vp_h}")
                finally:
                    await ctx.close()

        async def audit_cockpit_mobile(loc):
            async with sem:
                ctx = await browser.new_context(viewport={"width": 390, "height": 844})
                try:
                    await ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": web_origin + "/"}])
                    await ctx.add_init_script(f"try{{localStorage.setItem('lmcp_ui_lang', '{loc}');}}catch{{}}")
                    page = await ctx.new_page()
                    page.on("pageerror", lambda e: errors.append(f"web-390-{loc}: {e}"))
                    await page.goto(session_url, wait_until="load")
                    await page.wait_for_selector("#detail-header-region", timeout=10000)
                    await page.wait_for_timeout(60)
                    await check_overflow_and_fonts(page, f"cockpit-{loc}-390x844-detail")

                    await page.goto(f"{web_origin}/remote/chat", wait_until="load")
                    await page.wait_for_selector("#mobile-bottom-nav", timeout=10000)
                    await page.wait_for_timeout(60)
                    await check_overflow_and_fonts(page, f"cockpit-{loc}-390x844-main")
                    for mtab in ("connect", "contacts", "me", "messages"):
                        tb = page.locator(f'#mobile-bottom-nav .mobile-bottom-tab[data-mobile-tab="{mtab}"]').first
                        if await tb.count() > 0:
                            await tb.click()
                            await page.wait_for_timeout(50)
                            await check_overflow_and_fonts(page, f"cockpit-{loc}-390x844-tab-{mtab}")
                    me_btn = page.locator('#mobile-bottom-nav .mobile-bottom-tab[data-mobile-tab="me"]').first
                    if await me_btn.count() > 0:
                        await me_btn.click()
                        await page.wait_for_timeout(40)
                    lang_row = page.locator('[data-action="me-open-subview"][data-me-subview="language"]').first
                    if await lang_row.count() > 0:
                        await lang_row.click()
                        await page.wait_for_timeout(40)
                        await check_overflow_and_fonts(page, f"cockpit-{loc}-390x844-me-lang")
                        back_btn = page.locator('[data-action="me-subview-back"]').first
                        if await back_btn.count() > 0:
                            await back_btn.click()
                    perms_btn = page.locator('[data-tab-panel="me"] [data-action="open-perms"]').first
                    if await perms_btn.count() > 0:
                        await perms_btn.click()
                        await page.wait_for_timeout(40)
                        await check_overflow_and_fonts(page, f"cockpit-{loc}-390x844-perms")
                        close_btn = page.locator('.modal-head [data-action="close-modals"]').first
                        if await close_btn.count() > 0:
                            await close_btn.click()
                finally:
                    await ctx.close()

        async def audit_cockpit_desktop(loc):
            async with sem:
                ctx = await browser.new_context(viewport={"width": 1280, "height": 800})
                try:
                    await ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": web_origin + "/"}])
                    await ctx.add_init_script(f"try{{localStorage.setItem('lmcp_ui_lang', '{loc}');}}catch{{}}")
                    page = await ctx.new_page()
                    page.on("pageerror", lambda e: errors.append(f"web-1280-{loc}: {e}"))
                    await page.goto(session_url, wait_until="load")
                    await page.wait_for_selector("#desktop-left-rail", timeout=10000)
                    await page.wait_for_timeout(70)
                    await check_overflow_and_fonts(page, f"cockpit-{loc}-1280x800-main")
                    for mtab in ("connect", "contacts", "me", "messages"):
                        rb = page.locator(f'#desktop-left-rail .desktop-rail-tab[data-mobile-tab="{mtab}"]').first
                        if await rb.count() > 0:
                            await rb.click()
                            await page.wait_for_timeout(50)
                            await check_overflow_and_fonts(page, f"cockpit-{loc}-1280x800-rail-{mtab}")
                    me_rb = page.locator('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="me"]').first
                    if await me_rb.count() > 0:
                        await me_rb.click()
                        await page.wait_for_timeout(35)
                        perms_row = page.locator('[data-action="open-perms"]').first
                        if await perms_row.count() > 0:
                            await perms_row.click()
                            await page.wait_for_timeout(40)
                            await check_overflow_and_fonts(page, f"cockpit-{loc}-1280x800-perms")
                            close_btn = page.locator('.modal-head [data-action="close-modals"]').first
                            if await close_btn.count() > 0:
                                await close_btn.click()
                finally:
                    await ctx.close()

        async def audit_android_download():
            async with sem:
                ctx = await browser.new_context(viewport={"width":375,"height":812})
                try:
                    await ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": web_origin + "/"}])
                    await ctx.add_init_script("localStorage.setItem('lmcp_ui_lang', 'zh')")
                    page = await ctx.new_page()
                    page.on("pageerror", lambda e: errors.append(f"download: {e}"))
                    page.on("console", lambda msg: errors.append(f"{msg.location}: {msg.text[:160]}") if msg.type == "error" else None)
                    await page.goto(web_origin + "/remote/chat?lmcp_app_fallback=1", wait_until="load")
                    modal = page.locator(".app-install-modal")
                    await modal.wait_for(timeout=10000)
                    urls = await modal.locator("[data-action=download-android-apk]").evaluate_all("links => links.map(a => a.href)")
                    assert len(urls) == 3 and urls[0].startswith("https://dl-cn.") and all(u.endswith(".apk") for u in urls), urls
                    for w, h in [(375,812),(768,1024),(1024,768),(1180,820),(1440,900),(2560,1080),(812,375)]:
                        await page.set_viewport_size({"width":w, "height":h})
                        await page.wait_for_timeout(240)
                        box = await modal.bounding_box()
                        assert box and box["x"] >= 0 and box["y"] >= 0 and box["x"]+box["width"] <= w+1 and box["y"]+box["height"] <= h+1, (w,h,box)
                        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
                        assert await modal.evaluate("m => [...m.querySelectorAll('button,a')].every(el => el.scrollWidth <= el.clientWidth + 2)")
                finally:
                    await ctx.close()

        async def audit_android_connect():
            async with sem:
                ctx_mob = await browser.new_context(viewport={"width": 390, "height": 844})
                try:
                    page_mob = await ctx_mob.new_page()
                    for loc in long_locales + ["en", "ko", "zh-Hant"]:
                        await page_mob.add_init_script(f"try{{localStorage.setItem('lmcp_ui_lang', '{loc}');}}catch{{}}")
                        await page_mob.goto(f"{web_origin}/connect.html", wait_until="domcontentloaded")
                        await page_mob.wait_for_timeout(50)
                        await check_overflow_and_fonts(page_mob, f"android-connect-{loc}-390x844")
                finally:
                    await ctx_mob.close()

        async def audit_cockpit_960(loc):
            async with sem:
                ctx_960 = await browser.new_context(viewport={"width": 960, "height": 700})
                try:
                    await ctx_960.add_cookies([{"name": ck_name, "value": ck_val, "url": web_origin + "/"}])
                    await ctx_960.add_init_script(f"try{{localStorage.setItem('lmcp_ui_lang', '{loc}');}}catch{{}}")
                    p960 = await ctx_960.new_page()
                    await p960.goto(session_url, wait_until="load")
                    await p960.wait_for_selector("#detail-header-region", timeout=10000)
                    await p960.wait_for_timeout(60)
                    await check_overflow_and_fonts(p960, f"cockpit-{loc}-960x700")
                finally:
                    await ctx_960.close()

        tasks = []
        for vp_w, vp_h in ((1280, 800), (960, 700)):
            check_list = locales if (vp_w == 1280) else long_locales + ["en"]
            for loc in check_list:
                tasks.append(audit_desktop(vp_w, vp_h, loc))
        for vp_w, vp_h in ((1280, 800), (390, 844)):
            tasks.append(audit_ssr_anon(vp_w, vp_h))
            tasks.append(audit_ssr_portal(vp_w, vp_h))
        for loc in long_locales + ["en", "ko", "zh-Hant"]:
            tasks.append(audit_cockpit_mobile(loc))
            tasks.append(audit_cockpit_desktop(loc))
        tasks.append(audit_android_download())
        tasks.append(audit_android_connect())
        for loc in ("de", "fr", "en"):
            tasks.append(audit_cockpit_960(loc))

        await asyncio.gather(*tasks)
        await desktop_ctx.close()
        assert len(errors) == 0, f"Playwright page errors: {errors}"
        await browser.close()
        print("PLAYWRIGHT_9LANG_OVERFLOW_AUDIT_OK")

asyncio.run(run_all())
`;

  const pyFile = path.join(tmpRoot, "i18n_overflow_audit.py");
  writeFileSync(pyFile, pyScript, "utf8");
  const run = await runPythonAsync(pyBin, [pyFile, desktopOrigin, webOrigin, sessionUrl, cookiePair], 150000);
  if (run.stdout.includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "No Chromium/Edge/Chrome browser binary available for Playwright");
    return;
  }
  assert.equal(run.status, 0, `i18n Playwright audit failed (exit=${run.status}):\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
  assert.match(run.stdout, /PLAYWRIGHT_9LANG_OVERFLOW_AUDIT_OK/);
});
