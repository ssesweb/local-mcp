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
  "wpFileLabel",
  "wpFileHint",
  "wpFileInputLabel",
  "wpFileInputPlaceholder",
  "wpFileOutputLabel",
  "wpFileOutputPlaceholder",
  "wpFilePromptLabel",
  "wpFilePromptPlaceholder",
  "wpFileSendBtn",
  "wpFileSendingBtn",
  "wpFileStatusLabel",
  "wpFileStatusEmpty",
  "wpFileStatusAwaiting",
  "wpFileStatusDone",
  "wpFileStatusTruncated",
  "wpFileStatusFailed",
  "wpFileStatusStopped",
  "wpFileSendFailedToast",
  "wpFileFieldsRequiredToast",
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
    assert.ok(settings.wpFileStatusAwaiting.includes("{chunks}"), `${locale}.wpFileStatusAwaiting`);
    assert.ok(settings.wpFileStatusDone.includes("{chars}"), `${locale}.wpFileStatusDone`);
    assert.ok(settings.wpFileStatusTruncated.includes("{chars}"), `${locale}.wpFileStatusTruncated`);
    assert.ok(settings.wpFileStatusTruncated.includes("{raw}"), `${locale}.wpFileStatusTruncated`);
    assert.ok(settings.wpFileStatusFailed.includes("{error}"), `${locale}.wpFileStatusFailed`);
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

test("web planner settings panel exposes the local file bridge entry", async () => {
  const appSrc = await readFile(path.join(ROOT, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /data-web-planner-file-input="true"/);
  assert.match(appSrc, /data-web-planner-file-output="true"/);
  assert.match(appSrc, /data-web-planner-file-prompt="true"/);
  assert.match(appSrc, /data-web-planner-file-send="true"/);
  assert.match(appSrc, /data-web-planner-file-state="true"/);
  assert.match(appSrc, /\/api\/web-planner\/file-runs/);
  assert.match(appSrc, /sendWebPlannerFileRun/);
  assert.match(appSrc, /wpFileStatusAwaiting\.replace\(/);

  const fnMatch = appSrc.match(/function describeWebPlannerFileRun\(state, copy\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "describeWebPlannerFileRun helper must exist");
  const describeRun = new Function(`${fnMatch[0]}; return describeWebPlannerFileRun;`)();
  const copy = getUiCopy("en").desktop.settings;
  assert.equal(describeRun(null, copy), copy.wpFileStatusEmpty);
  assert.equal(
    describeRun({ status: "awaiting_reply", chunkCount: 2 }, copy),
    copy.wpFileStatusAwaiting.replace("{chunks}", "2")
  );
  assert.equal(
    describeRun({ status: "done", replyChars: 19 }, copy),
    copy.wpFileStatusDone.replace("{chars}", "19")
  );
  assert.equal(
    describeRun({ status: "failed", error: "empty_reply" }, copy),
    copy.wpFileStatusFailed.replace("{error}", "empty_reply")
  );
  assert.equal(
    describeRun({ status: "done", replyChars: 10, replyRawChars: 16, truncated: true }, copy),
    copy.wpFileStatusTruncated.replace("{chars}", "10").replace("{raw}", "16")
  );
  assert.equal(describeRun({ status: "stopped" }, copy), copy.wpFileStatusStopped);

  const runtimeSrc = await readFile(path.join(ROOT, "desktop", "runtime-manager.cjs"), "utf8");
  assert.match(runtimeSrc, /"\/api\/web-planner\/file-runs"/);
});
