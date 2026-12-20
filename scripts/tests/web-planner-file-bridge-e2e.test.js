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

test("web planner file bridge e2e: parses the resilience flags", () => {
  const options = parseCliArgs(["--inject-failures", "1", "--max-reply-chars=16", "--max-attempts", "3"]);
  assert.equal(options.injectFailures, 1);
  assert.equal(options.maxReplyChars, 16);
  assert.equal(options.maxAttempts, 3);
  assert.equal(parseCliArgs([]).injectFailures, 0);
  assert.equal(parseCliArgs([]).maxReplyChars, 0);
  assert.throws(() => parseCliArgs(["--inject-failures", "-1"]), /non-negative integer/);
  assert.throws(() => parseCliArgs(["--max-reply-chars", "abc"]), /non-negative integer/);
});

test("web planner file bridge e2e: popup retry flags require a forced first failure", () => {
  const options = parseCliArgs(["--inject-failures", "1", "--max-attempts", "1", "--popup-retry"]);
  assert.equal(options.popupRetry, true);
  assert.equal(parseCliArgs([]).popupRetry, false);
  assert.throws(() => parseCliArgs(["--popup-retry"]), /--popup-retry requires --inject-failures >= 1/);
  assert.throws(
    () => parseCliArgs(["--popup-retry", "--inject-failures", "1"]),
    /--popup-retry requires --max-attempts 1/
  );
});

test("web planner file bridge e2e: popup stop flag is mutually exclusive with popup retry", () => {
  const options = parseCliArgs(["--popup-stop"]);
  assert.equal(options.popupStop, true);
  assert.equal(parseCliArgs([]).popupStop, false);
  assert.throws(
    () => parseCliArgs(["--popup-retry", "--inject-failures", "1", "--max-attempts", "1", "--popup-stop"]),
    /--popup-stop cannot be combined with --popup-retry/
  );
});

test("web planner file bridge e2e: popup stop-all flag is mutually exclusive with other popup actions", () => {
  const options = parseCliArgs(["--popup-stop-all"]);
  assert.equal(options.popupStopAll, true);
  assert.equal(parseCliArgs([]).popupStopAll, false);
  assert.throws(
    () => parseCliArgs(["--popup-stop-all", "--popup-stop"]),
    /--popup-stop-all cannot be combined with other popup action flags/
  );
});
