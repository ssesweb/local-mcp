import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { ANDROID_UPDATE_CHANNELS, createAndroidUpdateProxy } from "../../src/core/android-update-proxy.js";

const apk = (s) => Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from(s)]);
const body = { preview: apk("preview"), stable: apk("stable") };
const manifest = (channel, versionName, versionCode) => ({
  channel, versionName, versionCode, apkName: ANDROID_UPDATE_CHANNELS[channel].apkName,
  downloadUrl: ANDROID_UPDATE_CHANNELS[channel].apkUrl,
  sha256: createHash("sha256").update(body[channel]).digest("hex"),
  sizeBytes: body[channel].length, publishedAt: "2026-12-20T00:00:00Z",
});
const response = (data, status = 200) => new Response(data, { status });

test("preview selects newer stable or later preview, tolerates either source failing, and binds APK to winner", async () => {
  let versions = { preview: manifest("preview", "0.3.0-beta.45", 601045), stable: manifest("stable", "0.3.0", 603000) };
  let failed = new Set();
  let tamper = false;
  const requested = [];
  const proxy = createAndroidUpdateProxy({ manifestCacheTtlMs: 0, fetchImpl: async (url) => {
    const channel = url.includes("/preview/") ? "preview" : "stable";
    requested.push(url);
    if (failed.has(channel)) return response("failed", 404);
    if (url.endsWith("android-version.json")) return response(JSON.stringify(versions[channel]));
    return response(tamper ? apk("corrupt") : body[channel]);
  }});
  assert.equal((await proxy.fetchManifest("preview")).versionName, "0.3.0");
  let downloaded = await proxy.fetchApk("preview");
  assert.equal(downloaded.channel, "stable");
  assert.deepEqual(downloaded.buffer, body.stable);
  assert.equal(downloaded.sha256, versions.stable.sha256);
  assert.ok(requested.some((url) => url.includes("/latest/") && url.endsWith("LocalMCP-android.apk")));
  versions.preview = manifest("preview", "0.3.1-beta.1", 605001);
  assert.equal((await proxy.fetchManifest("preview")).versionName, "0.3.1-beta.1");
  assert.deepEqual((await proxy.fetchApk("preview")).buffer, body.preview);
  failed = new Set(["preview"]);
  assert.equal((await proxy.fetchManifest("preview")).channel, "stable");
  failed = new Set(["stable"]);
  assert.equal((await proxy.fetchManifest("preview")).channel, "preview");
  failed = new Set(["preview", "stable"]);
  await assert.rejects(proxy.fetchManifest("preview"));
  failed = new Set();
  tamper = true;
  await assert.rejects(proxy.fetchApk("preview"), { code: "APK_SHA256_MISMATCH" });
  versions.preview = manifest("preview", "0.3.0-beta.45", 603000);
  tamper = false;
  assert.equal((await proxy.fetchManifest("preview")).channel, "stable");
  assert.equal((await proxy.fetchManifest("stable")).channel, "stable");
});

test("desktop polling checks dirty installs but stages only clean ones", async () => {
  const source = readFileSync(new URL("../../desktop/main.cjs", import.meta.url), "utf8");
  const start = source.indexOf("    const pollAndStage = async () => {");
  const end = source.indexOf("\n    if (runInitial", start);
  assert.ok(start >= 0 && end > start);
  const expression = source.slice(start, end).replace("    const pollAndStage =", "").trim().replace(/;$/, "");
  const calls = [];
  let dirty = true;
  const runtime = { settings: { updatePolicy: "auto_hot_notify_restart", autoUpdate: true }, isBundled: true, mode: "installed",
    syncSettingsFromDiskIfChanged() {}, hasLocalCodeChanges: () => dirty, isDownloadActive: () => false,
    async checkForUpdates() { calls.push("check"); return { hasUpdate: true }; },
    async prepareFullUpdateIfCompatible() { calls.push("prepare"); },
  };
  const make = vm.runInNewContext(`(function () { return ${expression}; })`, { normalizeUpdatePolicy: (p) => p });
  const poll = make.call({ runtime, quitting: false });
  await poll();
  assert.deepEqual(calls, ["check"]);
  dirty = false;
  await poll();
  assert.deepEqual(calls, ["check", "check", "prepare"]);
});
