import test from "node:test";
import assert from "node:assert/strict";

import { MCP_NEEDLE, parseCliArgs } from "../web-planner-mcp-e2e.mjs";

test("web planner mcp e2e: parses its CLI flags and exposes the needle", () => {
  const options = parseCliArgs(["--timeout-ms=60000", "--keep-profile", "--report", "out.json"]);
  assert.equal(options.timeoutMs, 60000);
  assert.equal(options.keepProfile, true);
  assert.equal(options.reportPath, "out.json");
  assert.match(options.extensionDir, /extension$/);
  assert.match(MCP_NEEDLE, /^MCP-NEEDLE-/);

  assert.equal(parseCliArgs([]).timeoutMs, 300000);
  assert.throws(() => parseCliArgs(["--nope"]), /unknown option/);
  assert.throws(() => parseCliArgs(["--timeout-ms", "1000"]), /at least 30000/);
});
