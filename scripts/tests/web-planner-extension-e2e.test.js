import test from "node:test";
import assert from "node:assert/strict";

import { parseCliArgs } from "../web-planner-extension-e2e.mjs";

test("web planner extension e2e: parses its CLI flags", () => {
  const options = parseCliArgs(["--goal", "整理项目", "--timeout-ms=60000", "--keep-profile"]);
  assert.equal(options.goal, "整理项目");
  assert.equal(options.timeoutMs, 60000);
  assert.equal(options.keepProfile, true);
  assert.match(options.extensionDir, /extension$/);
  assert.equal(options.engine, "claude");
  assert.equal(options.stub, false);

  const defaults = parseCliArgs([]);
  assert.equal(defaults.timeoutMs, 300000);

  const real = parseCliArgs(["--engine", "codex", "--stub"]);
  assert.equal(real.engine, "codex");
  assert.equal(real.stub, true);

  assert.throws(() => parseCliArgs(["--nope"]), /unknown option/);
  assert.throws(() => parseCliArgs(["--timeout-ms", "1000"]), /at least 30000/);
  assert.throws(() => parseCliArgs(["--engine", "  "]), /--engine must not be empty/);
});
