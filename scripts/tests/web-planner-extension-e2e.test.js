import test from "node:test";
import assert from "node:assert/strict";

import { parseCliArgs } from "../web-planner-extension-e2e.mjs";

test("web planner extension e2e: parses its CLI flags", () => {
  const options = parseCliArgs(["--goal", "整理项目", "--timeout-ms=60000", "--keep-profile"]);
  assert.equal(options.goal, "整理项目");
  assert.equal(options.timeoutMs, 60000);
  assert.equal(options.keepProfile, true);
  assert.match(options.extensionDir, /extension$/);
  assert.throws(() => parseCliArgs(["--nope"]), /unknown option/);
  assert.throws(() => parseCliArgs(["--timeout-ms", "1000"]), /at least 30000/);
});
