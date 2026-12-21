import assert from "node:assert/strict";

export function skipOrFailPlaywright(t, reason) {
  const msg = String(reason || "Python playwright package is unavailable in this environment");
  if (process.env.CI) {
    assert.fail(`[CI Playwright Gate] ${msg}`);
  }
  t.skip(msg);
}
