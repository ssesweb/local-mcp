import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BOT_TEMPLATE_CATEGORIES,
  BOT_TEMPLATES,
  buildTemplateAutomations,
  getBotTemplate,
  listBotTemplates,
} from "../../src/bots/templates.js";
import { BOT_TEMPLATE_TRANSLATIONS } from "../../src/bots/templates-i18n/index.js";
import { SUPPORTED_UI_LOCALES } from "../../src/ui/copy.js";
import { createBotStore } from "../../src/bots/store.js";
import { createBotsHttpHandler } from "../../src/bots/router.js";

test("Orca 24 Bot templates catalog completeness and disabled-by-default schedules", () => {
  assert.equal(BOT_TEMPLATES.length, 24);
  assert.deepEqual([...BOT_TEMPLATE_CATEGORIES], ["coding", "releases", "support", "planning", "ops", "personal"]);
  const ids = new Set(BOT_TEMPLATES.map((t) => t.id));
  assert.equal(ids.size, 24);
  for (const tpl of BOT_TEMPLATES) {
    assert.ok(tpl.name && tpl.line && tpl.watches && tpl.does && tpl.reports);
    assert.equal(tpl.avatar?.kind, "open-bot-avatar");
    for (const s of tpl.schedules) {
      assert.equal(s.enabled, false, `template ${tpl.id} schedule ${s.id} must default off`);
      assert.ok(s.rrule && s.prompt);
    }
    for (const e of tpl.events) {
      assert.equal(e.enabled, false, `template ${tpl.id} event ${e.id} must default off`);
    }
  }
  assert.equal(listBotTemplates({ category: "coding" }).length, 6);
  assert.equal(listBotTemplates({ category: "releases" }).length, 4);
  assert.equal(listBotTemplates({ category: "support" }).length, 4);
  assert.equal(listBotTemplates({ category: "planning" }).length, 4);
  assert.equal(listBotTemplates({ category: "ops" }).length, 2);
  assert.equal(listBotTemplates({ category: "personal" }).length, 4);
  assert.ok(listBotTemplates({ query: "flaky" }).some((t) => t.id === "ci-failures"));
  const tpl = getBotTemplate("dependency-updates");
  const autos = buildTemplateAutomations(tpl);
  assert.ok(autos.length >= 1);
  assert.ok(autos.every((a) => a.enabled === false));
});

test("Bot home folder structure stores SOUL/MEMORY/CLAUDE/memory/automations cleanly", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "lmcp-orca-b1-"));
  const store = createBotStore({ dataDir: tmp, deviceId: "dev-local" });
  try {
    const bot = store.create({
      botId: "tpl-ci",
      name: "CI Watcher",
      templateId: "ci-failures",
      purpose: "Watch CI checks",
      defaultEngine: "codex",
    });
    const botDir = path.join(tmp, "bots", bot.botId);
    assert.ok(existsSync(path.join(botDir, "bot.json")));
    assert.ok(existsSync(path.join(botDir, "SOUL.md")));
    assert.ok(existsSync(path.join(botDir, "MEMORY.md")));
    assert.ok(existsSync(path.join(botDir, "CLAUDE.md")));
    assert.ok(existsSync(path.join(botDir, "memory")));
    assert.ok(existsSync(path.join(botDir, "automations.json")));
    assert.equal(readFileSync(path.join(botDir, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
    assert.equal(bot.templateId, "ci-failures");
    assert.equal(bot.firstRun, true);
    const autos = store.readAutomations(bot.botId);
    assert.ok(autos.length >= 2);
    assert.ok(autos.every((a) => a.enabled === false));
    assert.ok(store.readDocument(bot.botId, "SOUL.md").includes("CI Watcher"));
    assert.equal(store.writeMemoryTopic(bot.botId, "flaky.md", "# Flaky\n- test-a\n"), true);
    assert.deepEqual(store.listMemoryTopics(bot.botId), ["flaky.md"]);
    assert.ok(store.readMemoryTopic(bot.botId, "flaky.md").includes("test-a"));
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Bot router serves GET /api/ui/bots/templates and automations CRUD", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "lmcp-orca-b1-api-"));
  const store = createBotStore({ dataDir: tmp, deviceId: "dev-local" });
  const handler = createBotsHttpHandler({
    getStore: () => store,
    getOwnerId: () => "owner-1",
    sessionCtl: { getPermissionMode: async () => ({ available: true, mode: "auto", options: [{ id: "auto" }] }) },
    readJsonBody: async (req) => req._body || {},
    sendJson: (res, status, data) => { res.status = status; res.data = data; },
  });
  try {
    const resList = {};
    await handler({ method: "GET" }, resList, new URL("http://127.0.0.1/api/ui/bots/templates"), { isOwner: true });
    assert.equal(resList.status, 200);
    assert.equal(resList.data.total, 24);
    assert.equal(resList.data.templates.length, 24);

    const resCreate = {};
    await handler(
      { method: "POST", _body: { botId: "b1", name: "PR Bot", templateId: "pr-review", defaultEngine: "codex" } },
      resCreate,
      new URL("http://127.0.0.1/api/ui/bots"),
      { isOwner: true }
    );
    assert.equal(resCreate.status, 201);
    assert.equal(resCreate.data.bot.templateId, "pr-review");
    assert.ok(resCreate.data.automations.every((a) => a.enabled === false));

    const resPut = {};
    const nextAutos = resCreate.data.automations.map((a) => ({ ...a, enabled: true }));
    await handler(
      { method: "PUT", _body: { automations: nextAutos } },
      resPut,
      new URL("http://127.0.0.1/api/ui/bots/b1/automations"),
      { isOwner: true }
    );
    assert.equal(resPut.status, 200);
    assert.ok(resPut.data.automations.every((a) => a.enabled === true));
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("THIRD_PARTY_NOTICES.md preserves Lovecast Inc. MIT attribution", () => {
  const notices = readFileSync("THIRD_PARTY_NOTICES.md", "utf8");
  assert.ok(notices.includes("Copyright (c) 2026 Lovecast Inc."));
  assert.ok(notices.includes("MIT License"));
  const tplSrc = readFileSync("src/bots/templates.js", "utf8");
  assert.ok(tplSrc.includes("Copyright (c) 2026 Lovecast Inc."));
});

test("Bot templates modal CSS allows .bot-tpl-split to shrink and .bot-tpl-list to scroll all 24 cards", () => {
  const css = readFileSync("src/ui/public/styles.css", "utf8");
  assert.match(
    css,
    /\.modal-body:not\(\.lightbox-modal-body\):not\(\.bot-templates-body\)\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0/,
    "blanket .modal-body > * flex-shrink:0 must exclude .bot-templates-body so .bot-tpl-split can shrink"
  );
  const splitBlock = css.match(/\.bot-tpl-split\s*\{([^}]+)\}/)?.[1] || "";
  assert.match(splitBlock, /grid-template-rows:\s*minmax\(0,\s*1fr\)/, ".bot-tpl-split must bound grid row height");
  assert.match(splitBlock, /flex:\s*1\s+1\s+0/, ".bot-tpl-split must use flex: 1 1 0");
  assert.match(splitBlock, /min-height:\s*0/, ".bot-tpl-split must set min-height: 0");

  const listBlock = css.match(/\.bot-tpl-list\s*\{([^}]+)\}/)?.[1] || "";
  assert.match(listBlock, /overflow-y:\s*auto/, ".bot-tpl-list must allow vertical scroll");
  assert.match(listBlock, /scrollbar-gutter:\s*stable/, ".bot-tpl-list must reserve scrollbar gutter");
  assert.match(listBlock, /overscroll-behavior:\s*contain/, ".bot-tpl-list must contain scroll chaining");

  const cardBlock = css.match(/\.bot-tpl-card\s*\{([^}]+)\}/)?.[1] || "";
  assert.match(cardBlock, /flex:\s*0\s+0\s+auto|flex-shrink:\s*0/, ".bot-tpl-card must not shrink vertically inside flex column");

  const appJs = readFileSync("src/ui/public/app.js", "utf8");
  const selectBlock = appJs.match(/if \(action === "bot-template-select"\) \{([\s\S]*?)\n  \}/)?.[1] || "";
  assert.match(selectBlock, /\.bot-tpl-list.*scrollTop/, "selecting a template must preserve .bot-tpl-list scrollTop");
});

test("All 24 Bot templates have 9-locale localization, ?lang= routing, and English fallback", async () => {
  const nonEnLocales = SUPPORTED_UI_LOCALES.filter((loc) => loc !== "en");
  for (const loc of nonEnLocales) {
    const dict = BOT_TEMPLATE_TRANSLATIONS[loc];
    assert.ok(dict, `missing template translation dictionary for ${loc}`);
    const localized = listBotTemplates({ lang: loc });
    assert.equal(localized.length, 24, `expected 24 templates for ${loc}`);
    for (const base of BOT_TEMPLATES) {
      const ov = dict[base.id];
      assert.ok(ov, `${loc} missing template ${base.id}`);
      const item = localized.find((t) => t.id === base.id);
      assert.equal(item.localizedLang, loc);
      assert.ok(item.name && item.line && item.firstChat && item.watches && item.does && item.reports);
      assert.equal(item.example.length, base.example.length, `${loc}.${base.id} example length mismatch`);
      if (loc === "zh" || loc === "zh-Hant") {
        assert.match(item.name, /[\u4e00-\u9fff]/, `${loc}.${base.id} name must contain Chinese`);
        assert.match(item.line, /[\u4e00-\u9fff]/, `${loc}.${base.id} line must contain Chinese`);
        assert.match(item.watches, /[\u4e00-\u9fff]/, `${loc}.${base.id} watches must contain Chinese`);
        assert.match(item.does, /[\u4e00-\u9fff]/, `${loc}.${base.id} does must contain Chinese`);
        assert.match(item.reports, /[\u4e00-\u9fff]/, `${loc}.${base.id} reports must contain Chinese`);
        if (base.needsSetup) {
          assert.match(item.needsSetup, /[\u4e00-\u9fff]/, `${loc}.${base.id} needsSetup must contain Chinese`);
        }
        for (const s of item.schedules) {
          assert.match(s.when, /[\u4e00-\u9fff]/, `${loc}.${base.id}.schedules.${s.id}.when must contain Chinese`);
        }
        for (const ev of item.events) {
          assert.match(ev.name, /[\u4e00-\u9fff]/, `${loc}.${base.id}.events.${ev.id}.name must contain Chinese`);
        }
      }
      if (loc !== "zh" && loc !== "zh-Hant" && base.id === "pr-review") {
        assert.notEqual(item.line, base.line, `${loc}.pr-review should not stay identical to English`);
      }
    }
  }
  // Search matches both Chinese and English terms when lang=zh
  assert.ok(listBotTemplates({ lang: "zh", query: "代码审查" }).some((t) => t.id === "pr-review"));
  assert.ok(listBotTemplates({ lang: "zh", query: "flaky" }).some((t) => t.id === "ci-failures"));
  // Unknown locale falls back to English
  assert.equal(getBotTemplate("pr-review", "xx-UNKNOWN").name, "Pull request review");
  // zh-TW normalizes to zh-Hant
  assert.equal(getBotTemplate("pr-review", "zh-TW").name, BOT_TEMPLATE_TRANSLATIONS["zh-Hant"]["pr-review"].name);
  // HTTP router honors ?lang=zh even for non-owner read-only sessions (95735ae contract)
  const tmp = mkdtempSync(path.join(os.tmpdir(), "lmcp-orca-i18n-"));
  const store = createBotStore({ dataDir: tmp, deviceId: "dev-local" });
  const handler = createBotsHttpHandler({
    getStore: () => store,
    getOwnerId: () => "owner-1",
    sessionCtl: { getPermissionMode: async () => ({ available: true, mode: "auto", options: [{ id: "auto" }] }) },
    readJsonBody: async (req) => req._body || {},
    sendJson: (res, status, data) => { res.status = status; res.data = data; },
  });
  try {
    const resZh = {};
    await handler({ method: "GET" }, resZh, new URL("http://127.0.0.1/api/ui/bots/templates?lang=zh"), { isOwner: false });
    assert.equal(resZh.status, 200);
    assert.equal(resZh.data.lang, "zh");
    assert.equal(resZh.data.templates.find((t) => t.id === "pr-review").name, "PR 代码审查");
    assert.equal(resZh.data.templates.find((t) => t.id === "pr-review").localizedLang, "zh");
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
