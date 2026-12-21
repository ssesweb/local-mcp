import assert from "node:assert/strict";

export async function launchRequiredChromium(t, pw) {
  if (!pw?.chromium) throw new Error("Playwright is required; run npm ci before browser tests");
  const errors = [];
  for (const channel of ["chrome", "msedge", undefined]) {
    try {
      return await pw.chromium.launch(channel ? { channel, headless: true } : { headless: true });
    } catch (error) {
      errors.push(error);
    }
  }
  const missingExecutable = errors.every((error) =>
    /executable.*(?:doesn.t exist|does not exist|not found)|distribution.*not found|browser.*not installed/i.test(String(error?.message || error))
  );
  if (missingExecutable && process.env.CI) {
    assert.fail("[CI Playwright Gate] No Chromium executable is installed in CI");
  }
  throw new AggregateError(errors, "Unable to launch Chromium for the browser test");
}
