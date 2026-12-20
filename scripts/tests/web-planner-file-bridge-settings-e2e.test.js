import test from "node:test";
import assert from "node:assert/strict";

import {
  buildSettingsHarness,
  parseCliArgs,
} from "../web-planner-file-bridge-settings-e2e.mjs";

test("web planner file bridge settings e2e: parses its CLI flags", () => {
  const options = parseCliArgs(["--prompt", "总结这个文件", "--timeout-ms=60000", "--keep-profile"]);
  assert.equal(options.prompt, "总结这个文件");
  assert.equal(options.timeoutMs, 60000);
  assert.equal(options.keepProfile, true);
  assert.equal(options.settingsRetry, false);
  assert.equal(options.settingsStop, false);
  assert.equal(options.settingsStopAll, false);
  assert.match(options.extensionDir, /extension$/);
  assert.equal(parseCliArgs(["--settings-retry"]).settingsRetry, true);
  assert.equal(parseCliArgs(["--settings-stop"]).settingsStop, true);
  assert.equal(parseCliArgs(["--settings-stop-all"]).settingsStopAll, true);
  assert.throws(
    () => parseCliArgs(["--settings-retry", "--settings-stop"]),
    /--settings-stop cannot be combined with --settings-retry/
  );
  assert.throws(
    () => parseCliArgs(["--settings-stop-all", "--settings-stop"]),
    /--settings-stop-all cannot be combined with other settings action flags/
  );

  const defaults = parseCliArgs([]);
  assert.equal(defaults.timeoutMs, 300000);
  assert.match(defaults.prompt, /NEEDLE/);

  assert.throws(() => parseCliArgs(["--nope"]), /unknown option/);
  assert.throws(() => parseCliArgs(["--timeout-ms", "1000"]), /at least 30000/);
  assert.throws(() => parseCliArgs(["--prompt", "  "]), /--prompt must not be empty/);
});

test("web planner file bridge settings e2e: harness drives the real settings page workbenchApi path", () => {
  const harness = buildSettingsHarness({
    repoRoot: "F:\\repo",
    paths: {
      userDataDir: "F:\\tmp\\user-data",
      electronUserData: "F:\\tmp\\electron-user-data",
      probeFile: "F:\\tmp\\probe.json",
      handshakeFile: "F:\\tmp\\handshake.json",
      browserReadyFile: "F:\\tmp\\browser-ready.flag",
    },
    inputPath: "F:\\tmp\\in.txt",
    outputPath: "F:\\tmp\\out.md",
    prompt: "总结这个文件",
    timeoutMs: 120000,
  });

  assert.match(harness, /new RuntimeManager\(repoRoot, \{ dataDir: paths\.userDataDir \}\)/);
  assert.match(harness, /async function initialize|await runtime\.initialize\(\)/);
  assert.match(harness, /await runtime\.ensureDesktopWorkbench\(\)/);
  assert.match(harness, /action === "workbenchApi"\) return await runtime\.workbenchApiRequest\(payload \|\| \{\}\)/);
  assert.match(harness, /registerLocalAppProtocolHandler/);
  assert.match(harness, /data-nav-id/);
  assert.match(harness, /data-settings-drill/);
  assert.match(harness, /data-settings-tab/);
  assert.match(harness, /data-settings-sec/);
  assert.match(harness, /data-web-planner-code/);
  assert.match(harness, /data-web-planner-file-input/);
  assert.match(harness, /data-web-planner-file-output/);
  assert.match(harness, /data-web-planner-file-prompt/);
  assert.match(harness, /data-web-planner-file-send/);
  assert.match(harness, /data-web-planner-file-state/);
  assert.match(harness, /data-web-planner-file-retry/);
  assert.match(harness, /const settingsRetry = false;/);
  assert.match(harness, /const settingsStop = false;/);
  assert.match(harness, /const settingsStopAll = false;/);
  assert.match(harness, /handshakeFile/);
  assert.match(harness, /browserReadyFile/);

  const retryHarness = buildSettingsHarness({
    repoRoot: "F:\\repo",
    paths: {
      userDataDir: "F:\\tmp\\user-data",
      electronUserData: "F:\\tmp\\electron-user-data",
      probeFile: "F:\\tmp\\probe.json",
      handshakeFile: "F:\\tmp\\handshake.json",
      browserReadyFile: "F:\\tmp\\browser-ready.flag",
    },
    inputPath: "F:\\tmp\\in.txt",
    outputPath: "F:\\tmp\\out.md",
    prompt: "总结这个文件",
    timeoutMs: 120000,
    settingsRetry: true,
  });
  assert.match(retryHarness, /const settingsRetry = true;/);
  assert.match(retryHarness, /data-web-planner-file-retry/);

  const stopHarness = buildSettingsHarness({
    repoRoot: "F:\\repo",
    paths: {
      userDataDir: "F:\\tmp\\user-data",
      electronUserData: "F:\\tmp\\electron-user-data",
      probeFile: "F:\\tmp\\probe.json",
      handshakeFile: "F:\\tmp\\handshake.json",
      browserReadyFile: "F:\\tmp\\browser-ready.flag",
    },
    inputPath: "F:\\tmp\\in.txt",
    outputPath: "F:\\tmp\\out.md",
    prompt: "总结这个文件",
    timeoutMs: 120000,
    settingsStop: true,
  });
  assert.match(stopHarness, /const settingsStop = true;/);
  assert.match(stopHarness, /data-web-planner-file-stop/);

  const stopAllHarness = buildSettingsHarness({
    repoRoot: "F:\\repo",
    paths: {
      userDataDir: "F:\\tmp\\user-data",
      electronUserData: "F:\\tmp\\electron-user-data",
      probeFile: "F:\\tmp\\probe.json",
      handshakeFile: "F:\\tmp\\handshake.json",
      browserReadyFile: "F:\\tmp\\browser-ready.flag",
    },
    inputPath: "F:\\tmp\\in.txt",
    outputPath: "F:\\tmp\\out.md",
    prompt: "总结这个文件",
    timeoutMs: 120000,
    settingsStopAll: true,
  });
  assert.match(stopAllHarness, /const settingsStopAll = true;/);
  assert.match(stopAllHarness, /data-web-planner-file-stop-all/);
});
