import test from "node:test";
import assert from "node:assert/strict";

import { parseCliArgs } from "../web-planner-file-bridge-e2e.mjs";

test("web planner file bridge e2e: parses its CLI flags", () => {
  const options = parseCliArgs(["--prompt", "总结这个文件", "--timeout-ms=60000", "--keep-profile"]);
  assert.equal(options.prompt, "总结这个文件");
  assert.equal(options.timeoutMs, 60000);
  assert.equal(options.keepProfile, true);
  assert.match(options.extensionDir, /extension$/);

  const defaults = parseCliArgs([]);
  assert.equal(defaults.timeoutMs, 300000);
  assert.match(defaults.prompt, /NEEDLE/);

  assert.throws(() => parseCliArgs(["--nope"]), /unknown option/);
  assert.throws(() => parseCliArgs(["--timeout-ms", "1000"]), /at least 30000/);
  assert.throws(() => parseCliArgs(["--prompt", "  "]), /--prompt must not be empty/);
});
