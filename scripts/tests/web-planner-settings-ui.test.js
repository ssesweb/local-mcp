import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getUiCopy, SUPPORTED_UI_LOCALES } from "../../src/ui/copy.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const WEB_PLANNER_COPY_KEYS = [
  "secWebPlanner",
  "wpPairLabel",
  "wpPairHint",
  "wpIssueBtn",
  "wpReissueBtn",
  "wpIssuingBtn",
  "wpCodeLabel",
  "wpRemaining",
  "wpCodeExpired",
  "wpIssueFailedToast",
];

test("web planner settings copy exists in all 9 locales", () => {
  assert.equal(SUPPORTED_UI_LOCALES.length, 9);
  for (const locale of SUPPORTED_UI_LOCALES) {
    const settings = getUiCopy(locale).desktop.settings;
    for (const key of WEB_PLANNER_COPY_KEYS) {
      assert.equal(typeof settings[key], "string", `${locale}.${key}`);
      assert.ok(settings[key].trim().length > 0, `${locale}.${key}`);
    }
    assert.ok(settings.wpRemaining.includes("{time}"), `${locale}.wpRemaining`);
  }
});

test("web planner settings panel shows the six-digit code and countdown", async () => {
  const appSrc = await readFile(path.join(ROOT, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /data-settings-sec="web-planner"/);
  assert.match(appSrc, /data-web-planner-code="true"/);
  assert.match(appSrc, /\/api\/web-planner\/pair\/issue/);
  assert.match(appSrc, /dCopy\.settings\.wpRemaining\.replace\(/);

  const fnMatch = appSrc.match(/function formatWebPlannerCountdown\(ms\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "formatWebPlannerCountdown helper must exist");
  const format = new Function(`${fnMatch[0]}; return formatWebPlannerCountdown;`)();
  assert.equal(format(0), "00:00");
  assert.equal(format(999), "00:01");
  assert.equal(format(299000), "04:59");
  assert.equal(format(300000), "05:00");
  assert.equal(format(-5), "00:00");

  const runtimeSrc = await readFile(path.join(ROOT, "desktop", "runtime-manager.cjs"), "utf8");
  assert.match(runtimeSrc, /"\/api\/web-planner\/pair\/issue"/);
  assert.match(runtimeSrc, /"\/api\/web-planner\/status"/);
});
