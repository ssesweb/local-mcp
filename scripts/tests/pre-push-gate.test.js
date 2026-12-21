import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ALLOW_NON_MASTER_MAIN_ENV,
  MERGE_MASTER_FILE,
  MERGE_QUEUE_FILE,
  PRE_PUSH_STAMP_PREFIX,
  SKIP_MERGE_NOTIFY_ENV,
  checkMergeMasterGuard,
  checkPackageLockConsistency,
  checkPreCommitGate,
  checkPrePushGate,
  ensureGitHooksConfigured,
  getPrePushStampPath,
  parsePrePushStdin,
  prePushTestScope,
  readValidPrePushStamp,
  resolveGitCommonDir,
  resolveGitTreeSha,
  runPostCommitMergeNotify,
  shouldRunBrowserTestsInPrePush,
  writePrePushStamp,
} from "../git-hook.mjs";
import { partitionTestFiles, sortFilesByLpt } from "../run-tests.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function git(cwd, args, { env = process.env, allowFail = false } = {}) {
  const res = spawnSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  if (!allowFail && res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return res;
}

function writePkgAndLock(dir, { version = "1.0.0", deps = { foo: "^1.0.0" }, lockDeps = null, checkCode = "process.exit(0)", testCode = "process.exit(0)" } = {}) {
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: "prepush-fixture",
        version,
        type: "module",
        scripts: {
          check: `node -e "${checkCode}"`,
          test: `node -e "${testCode}"`,
        },
        dependencies: deps,
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  writeFileSync(
    path.join(dir, "package-lock.json"),
    JSON.stringify(
      {
        name: "prepush-fixture",
        version,
        lockfileVersion: 3,
        packages: {
          "": {
            name: "prepush-fixture",
            version,
            dependencies: lockDeps ?? deps,
          },
        },
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
}

function commitAll(dir, msg) {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "--no-verify", "-m", msg]);
}

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        return;
      } catch {
        // Windows git handle release grace retry
      }
    }
  });
  return dir;
}

test("checkPackageLockConsistency and parsePrePushStdin accurately detect lockfile drift and delete-only pushes", (t) => {
  const dir = makeTempDir(t, "lmcp-lock-check-");
  writePkgAndLock(dir, { deps: { alpha: "^1.2.3" } });
  assert.equal(checkPackageLockConsistency(dir).ok, true);

  writePkgAndLock(dir, { deps: { alpha: "^1.2.3", beta: "^2.0.0" }, lockDeps: { alpha: "^1.2.3" } });
  const drifted = checkPackageLockConsistency(dir);
  assert.equal(drifted.ok, false);
  assert.ok(drifted.issues.some((m) => m.includes("dependencies.beta")));

  const parsed = parsePrePushStdin(
    `(delete) ${"0".repeat(40)} refs/heads/old ${"a".repeat(40)}\n`
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].isDelete, true);
});

test("real .githooks/pre-push blocks failing tests, check failures, lockfile/dirty drift, passes on green, and shares tree-SHA stamp across worktrees", (t) => {
  const sandbox = makeTempDir(t, "lmcp-prepush-e2e-");
  const remoteDir = path.join(sandbox, "remote.git");
  const workDir = path.join(sandbox, "work");
  const wtDir = path.join(sandbox, "work-wt");
  const counterFile = path.join(sandbox, "test-runs.log");
  const checkCounterFile = path.join(sandbox, "check-runs.log");

  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  git(remoteDir, ["init", "--bare"]);
  git(workDir, ["init", "-b", "main"]);
  git(workDir, ["config", "user.name", "LocalMCP Test"]);
  git(workDir, ["config", "user.email", "test@localmcp.local"]);
  git(workDir, ["remote", "add", "origin", remoteDir]);

  mkdirSync(path.join(workDir, ".githooks"), { recursive: true });
  mkdirSync(path.join(workDir, "scripts"), { recursive: true });
  mkdirSync(path.join(workDir, "src", "ui", "public"), { recursive: true });
  copyFileSync(path.join(REPO_ROOT, ".githooks", "pre-push"), path.join(workDir, ".githooks", "pre-push"));
  copyFileSync(path.join(REPO_ROOT, "scripts", "git-hook.mjs"), path.join(workDir, "scripts", "git-hook.mjs"));
  writeFileSync(path.join(workDir, "src", "ui", "public", "app.js"), "export const v = 1;\n", "utf8");

  const hookRes = ensureGitHooksConfigured(workDir);
  assert.equal(hookRes.configured, true);
  assert.equal(
    execFileSync("git", ["config", "--get", "core.hooksPath"], { cwd: workDir, encoding: "utf8" }).trim(),
    ".githooks"
  );
  if (process.platform !== "win32") {
    const mode = statSync(path.join(workDir, ".githooks", "pre-push")).mode & 0o111;
    assert.equal(mode, 0o111, "POSIX .githooks/pre-push must be executable");
  }

  const countRuns = () =>
    existsSync(counterFile)
      ? readFileSync(counterFile, "utf8").split(/\r?\n/).filter(Boolean).length
      : 0;
  const counterPathEsc = counterFile.replace(/\\/g, "\\\\");
  const checkPathEsc = checkCounterFile.replace(/\\/g, "\\\\");
  const checkPassCode = `require('fs').appendFileSync('${checkPathEsc}','check\\n');process.exit(0)`;
  const countChecks = () => existsSync(checkCounterFile) ? readFileSync(checkCounterFile, "utf8").split(/\r?\n/).filter(Boolean).length : 0;
  const testFailCode = `require('fs').appendFileSync('${counterPathEsc}','fail\\n');process.exit(1)`;
  const testPassCode = `if(process.env.GIT_DIR||process.env.GIT_COMMON_DIR){process.stderr.write('LEAKED_GIT_ENV');process.exit(2);}require('fs').appendFileSync('${counterPathEsc}','pass:'+process.env.LOCALMCP_TEST_POOL+'\\n');process.exit(0)`;

  const localPushEnv = { ...process.env };
  delete localPushEnv.CI;
  delete localPushEnv.LOCALMCP_PREPUSH_FULL;
  delete localPushEnv.LOCALMCP_PREPUSH_FORCE;
  delete localPushEnv.LOCALMCP_TEST_POOL;

  // 1. Failing npm test MUST hard-block git push and leave remote empty
  writePkgAndLock(workDir, { checkCode: "process.exit(0)", testCode: testFailCode });
  commitAll(workDir, "test: failing suite");
  const pushFail = git(workDir, ["push", "-u", "origin", "main"], { env: localPushEnv, allowFail: true });
  assert.notEqual(pushFail.status, 0, "git push must be blocked when npm test fails");
  assert.match(`${pushFail.stdout}\n${pushFail.stderr}`, /npm test|拦截推送/);
  assert.equal(git(remoteDir, ["branch", "--list"]).stdout.trim(), "", "remote must receive no commits on blocked push");
  assert.equal(countRuns(), 1);

  // 2. Failing npm run check MUST hard-block before npm test runs
  writePkgAndLock(workDir, { checkCode: "process.exit(1)", testCode: testPassCode });
  commitAll(workDir, "test: failing check");
  const pushCheckFail = git(workDir, ["push", "-u", "origin", "main"], { env: localPushEnv, allowFail: true });
  assert.notEqual(pushCheckFail.status, 0, "git push must be blocked when npm run check fails");
  assert.match(`${pushCheckFail.stdout}\n${pushCheckFail.stderr}`, /npm run check|拦截推送/);
  assert.equal(countRuns(), 1, "npm test must not run when npm run check fails");

  // 3. package.json / package-lock.json drift MUST hard-block at Step 1
  writePkgAndLock(workDir, {
    deps: { foo: "^1.0.0", bar: "^2.0.0" },
    lockDeps: { foo: "^1.0.0" },
    checkCode: "process.exit(0)",
    testCode: testPassCode,
  });
  commitAll(workDir, "test: lockfile drift");
  const pushLockFail = git(workDir, ["push", "-u", "origin", "main"], { env: localPushEnv, allowFail: true });
  assert.notEqual(pushLockFail.status, 0, "git push must be blocked on lockfile drift");
  assert.match(`${pushLockFail.stdout}\n${pushLockFail.stderr}`, /package-lock\.json/);
  assert.equal(countRuns(), 1);

  // 4. Clean green state -> passes and writes tree-SHA stamp
  writePkgAndLock(workDir, { checkCode: checkPassCode, testCode: testPassCode });
  commitAll(workDir, "test: green commit");

  // Dirty tracked frontend file MUST block before pushing
  writeFileSync(path.join(workDir, "src", "ui", "public", "app.js"), "export const v = 2;\n", "utf8");
  const pushDirtyFail = git(workDir, ["push", "-u", "origin", "main"], { env: localPushEnv, allowFail: true });
  assert.notEqual(pushDirtyFail.status, 0, "git push must be blocked when tracked frontend source is dirty");
  assert.equal(countRuns(), 1);
  git(workDir, ["checkout", "--", "src/ui/public/app.js"]);

  // Clean push succeeds and writes stamp
  const pushGreen = git(workDir, ["push", "-u", "origin", "main"], { env: localPushEnv });
  assert.equal(pushGreen.status, 0);
  assert.equal(countRuns(), 2);
  assert.equal(countChecks(), 1);
  const gitCommonDir = resolveGitCommonDir(workDir);
  const treeSha1 = resolveGitTreeSha(workDir, "HEAD");
  const stamp1 = getPrePushStampPath(gitCommonDir, treeSha1);
  assert.ok(stamp1.includes(PRE_PUSH_STAMP_PREFIX) && existsSync(stamp1), "tree-SHA verification stamp must be created");

  // 5. Identical tree SHA pushed to second branch hits stamp immediately (no re-run)
  const pushSameTree = git(workDir, ["push", "origin", "HEAD:preview"], { env: localPushEnv });
  assert.equal(pushSameTree.status, 0);
  assert.equal(countRuns(), 2, "identical verified tree SHA should skip duplicate test run via stamp");
  assert.equal(countChecks(), 2, "a cached test result must not skip npm run check");

  // 6. Git worktree shares core.hooksPath & common-dir stamp; 1-byte change invalidates stamp & re-runs tests
  git(workDir, ["worktree", "add", "-b", "wt-branch", wtDir, "HEAD"]);
  const wtSamePush = git(wtDir, ["push", "origin", "HEAD:wt-same"], { env: localPushEnv });
  assert.equal(wtSamePush.status, 0);
  assert.equal(countRuns(), 2, "worktree pushing identical verified tree SHA should hit shared common-dir stamp");
  assert.equal(countChecks(), 3, "shared stamps must not skip npm run check");

  writeFileSync(path.join(wtDir, "src", "ui", "public", "app.js"), "export const v = 3;\n", "utf8");
  commitAll(wtDir, "test: 1-byte change in worktree");
  const treeSha2 = resolveGitTreeSha(wtDir, "HEAD");
  assert.notEqual(treeSha2, treeSha1);

  const wtChangedPush = git(wtDir, ["push", "origin", "HEAD:wt-changed"], { env: localPushEnv });
  assert.equal(wtChangedPush.status, 0);
  assert.equal(countRuns(), 3, "changed tree SHA in worktree must invalidate stamp and re-run full gate");
  assert.ok(existsSync(getPrePushStampPath(gitCommonDir, treeSha2)));

  // 7. Remote ref deletion skips full test gate cleanly
  const delPush = git(wtDir, ["push", "origin", "--delete", "wt-same"], { env: localPushEnv });
  assert.equal(delPush.status, 0);
  assert.equal(countRuns(), 3, "delete-only push should not re-run test suite");

  // A backend-only change creates only a fast stamp; a tag must not reuse it.
  mkdirSync(path.join(wtDir, "src", "core"), { recursive: true });
  writeFileSync(path.join(wtDir, "src", "core", "backend.js"), "export const value = 1;\n");
  commitAll(wtDir, "test: backend-only change");
  const fastPush = git(wtDir, ["push", "origin", "HEAD:wt-changed"], { env: localPushEnv });
  assert.equal(fastPush.status, 0);
  assert.equal(countRuns(), 4);
  assert.match(readFileSync(counterFile, "utf8"), /pass:fast\s*$/);
  const fastTree = resolveGitTreeSha(wtDir, "HEAD");
  assert.ok(existsSync(getPrePushStampPath(gitCommonDir, fastTree, "fast")));
  assert.equal(existsSync(getPrePushStampPath(gitCommonDir, fastTree, "full")), false);
  git(wtDir, ["tag", "v-test"]);
  const tagPush = git(wtDir, ["push", "origin", "refs/tags/v-test"], { env: { ...localPushEnv, LOCALMCP_TEST_POOL: "fast" } });
  assert.equal(tagPush.status, 0);
  assert.equal(countRuns(), 5);
  assert.match(readFileSync(counterFile, "utf8"), /pass:all\s*$/);
  assert.ok(existsSync(getPrePushStampPath(gitCommonDir, fastTree, "full")));
  const forced = git(wtDir, ["push", "origin", "HEAD:forced-full"], { env: { ...localPushEnv, LOCALMCP_PREPUSH_FULL: "1", LOCALMCP_TEST_POOL: "fast" } });
  assert.equal(forced.status, 0);
  assert.equal(countRuns(), 6);
  assert.match(readFileSync(counterFile, "utf8"), /pass:all\s*$/);

  git(workDir, ["worktree", "remove", "--force", wtDir]);
});

test("runPostCommitMergeNotify records shared worktree merge queue only when .merge-master.json exists", (t) => {
  const root = makeTempDir(t, "lmcp-post-commit-");
  const workDir = path.join(root, "repo");
  const wtDir = path.join(root, "repo-wt-feat");
  const dummyScript = path.join(root, "notify.ps1");
  mkdirSync(workDir, { recursive: true });
  writeFileSync(dummyScript, "Write-Output 'ok'\n", "utf8");
  git(workDir, ["init", "-b", "main"]);
  git(workDir, ["config", "user.name", "Test"]);
  git(workDir, ["config", "user.email", "test@example.com"]);
  writeFileSync(path.join(workDir, "README.md"), "# base\n", "utf8");
  commitAll(workDir, "chore: init");

  // Without .merge-master.json -> zero-overhead no-op
  const noCfg = runPostCommitMergeNotify({ rootDir: workDir, env: {} });
  assert.equal(noCfg.queued, false);
  assert.equal(noCfg.skipped, "no_merge_master");

  const commonDir = resolveGitCommonDir(workDir);
  writeFileSync(
    path.join(commonDir, MERGE_MASTER_FILE),
    JSON.stringify({
      conversationId: "master-uuid-1",
      notifyScript: dummyScript,
      ignoreBranches: ["preview"],
    }),
    "utf8"
  );

  // Skip env flag disables notification cleanly
  const skippedEnv = runPostCommitMergeNotify({
    rootDir: workDir,
    env: { [SKIP_MERGE_NOTIFY_ENV]: "1" },
  });
  assert.equal(skippedEnv.skipped, "env");

  // Worktree commit enqueues into shared .git/.merge-queue.json and fires detached notify
  git(workDir, ["worktree", "add", "-b", "feat/demo", wtDir, "HEAD"]);
  writeFileSync(path.join(wtDir, "feature.txt"), "hello\n", "utf8");
  commitAll(wtDir, "feat(demo): add sample");

  const spawned = [];
  let unrefCalled = false;
  const wtRes = runPostCommitMergeNotify({
    rootDir: wtDir,
    env: {},
    spawnFn: (cmd, args, opts) => {
      spawned.push({ cmd, args, opts });
      return { unref: () => { unrefCalled = true; } };
    },
  });
  assert.equal(wtRes.queued, true);
  assert.equal(wtRes.branch, "feat/demo");
  assert.equal(wtRes.notified, true);
  assert.equal(unrefCalled, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].opts.detached, true);
  assert.ok(spawned[0].args.includes("master-uuid-1"));
  const queue = JSON.parse(readFileSync(path.join(commonDir, MERGE_QUEUE_FILE), "utf8"));
  assert.equal(queue.length, 1);
  assert.equal(queue[0].branch, "feat/demo");
  assert.equal(queue[0].worktree, path.resolve(wtDir));

  // Preview branch is ignored
  git(wtDir, ["checkout", "-b", "preview"]);
  const prevRes = runPostCommitMergeNotify({ rootDir: wtDir, env: {} });
  assert.equal(prevRes.queued, false);
  assert.equal(prevRes.skipped, "ignored_branch");

  git(workDir, ["worktree", "remove", "--force", wtDir]);
});

test("checkMergeMasterGuard hard-blocks non-master AI sessions on protected branches while allowing master, humans, feature branches, and config overrides", (t) => {
  const root = makeTempDir(t, "lmcp-master-guard-");
  const workDir = path.join(root, "repo");
  const wtDir = path.join(root, "repo-wt-feat");
  mkdirSync(workDir, { recursive: true });
  git(workDir, ["init", "-b", "main"]);
  git(workDir, ["config", "user.name", "Test"]);
  git(workDir, ["config", "user.email", "test@example.com"]);
  writeFileSync(path.join(workDir, "README.md"), "# base\n", "utf8");
  commitAll(workDir, "chore: init");

  const commonDir = resolveGitCommonDir(workDir);
  const masterPath = path.join(commonDir, MERGE_MASTER_FILE);
  writeFileSync(
    masterPath,
    JSON.stringify({
      conversationId: "d68b01cf-5397-49f2-8874-0dd601f1ac0e",
      agentId: "ag:d68b01cf",
    }),
    "utf8"
  );

  // 1. Non-master AI session blocked on main pre-commit & pre-push
  const nonMasterEnv = { ANTIGRAVITY_CONVERSATION_ID: "cf162a26-bb57-4330-a251-26784ffefb74" };
  const commitBlocked = checkPreCommitGate({ rootDir: workDir, env: nonMasterEnv, stagedFiles: [] });
  assert.equal(commitBlocked.ok, false);
  assert.equal(commitBlocked.step, "merge-master-guard");
  assert.match(commitBlocked.message, /cf162a26-bb57-4330-a251-26784ffefb74/);
  assert.match(commitBlocked.message, /d68b01cf-5397-49f2-8874-0dd601f1ac0e/);

  const pushMainBlocked = checkPrePushGate({
    rootDir: workDir,
    env: nonMasterEnv,
    stdinText: "refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000\n",
  });
  assert.equal(pushMainBlocked.ok, false);
  assert.equal(pushMainBlocked.step, "merge-master-guard");

  const pushPreviewBlocked = checkMergeMasterGuard({
    rootDir: workDir,
    env: { CODEX_THREAD_ID: "01a2881e-27db-7703-9dbc-860a14420590" },
    action: "pre-push",
    targetRefs: [{ localRef: "refs/heads/main", remoteRef: "refs/heads/preview" }],
  });
  assert.equal(pushPreviewBlocked.ok, false);
  assert.equal(pushPreviewBlocked.step, "merge-master-guard");

  // 2. Master session allowed on main
  const masterEnv = { ANTIGRAVITY_CONVERSATION_ID: "d68b01cf-5397-49f2-8874-0dd601f1ac0e" };
  const masterCommitOk = checkPreCommitGate({ rootDir: workDir, env: masterEnv, stagedFiles: [] });
  assert.equal(masterCommitOk.ok, true);

  // 3. Human terminal (no AI session env var) allowed on main
  const humanCommitOk = checkPreCommitGate({ rootDir: workDir, env: {}, stagedFiles: [] });
  assert.equal(humanCommitOk.ok, true);

  // 4. Non-master AI session allowed on isolated feature worktree & feature branch push
  git(workDir, ["worktree", "add", "-b", "feat/demo-guard", wtDir, "HEAD"]);
  const featCommitOk = checkPreCommitGate({ rootDir: wtDir, env: nonMasterEnv, stagedFiles: [] });
  assert.equal(featCommitOk.ok, true);
  const featPushOk = checkMergeMasterGuard({
    rootDir: wtDir,
    env: nonMasterEnv,
    action: "pre-push",
    targetRefs: [{ localRef: "refs/heads/feat/demo-guard", remoteRef: "refs/heads/feat/demo-guard" }],
  });
  assert.equal(featPushOk.ok, true);
  git(workDir, ["worktree", "remove", "--force", wtDir]);

  // 5. Env override & enforceGuard: false cleanly disable guard
  const envBypass = checkPreCommitGate({
    rootDir: workDir,
    env: { ...nonMasterEnv, [ALLOW_NON_MASTER_MAIN_ENV]: "1" },
    stagedFiles: [],
  });
  assert.equal(envBypass.ok, true);

  writeFileSync(
    masterPath,
    JSON.stringify({
      conversationId: "d68b01cf-5397-49f2-8874-0dd601f1ac0e",
      enforceGuard: false,
    }),
    "utf8"
  );
  const cfgDisabled = checkPreCommitGate({ rootDir: workDir, env: nonMasterEnv, stagedFiles: [] });
  assert.equal(cfgDisabled.ok, true);
});

test("shouldRunBrowserTestsInPrePush and partitionTestFiles route UI changes to full suite and backend-only changes to fast pool", () => {
  assert.equal(shouldRunBrowserTestsInPrePush(["src/peers/mcp-gateway.js"], { env: {} }), false);
  assert.equal(shouldRunBrowserTestsInPrePush(["src/server.js", "src/ui/sessions.js"], { env: {} }), false);
  assert.equal(shouldRunBrowserTestsInPrePush(["src/core/auth-page.js"], { env: {} }), true);
  assert.equal(shouldRunBrowserTestsInPrePush(["scripts/git-hook.mjs"], { env: {} }), true);
  assert.equal(shouldRunBrowserTestsInPrePush(["scripts/tests/pre-push-gate.test.js"], { env: {} }), false);
  assert.equal(shouldRunBrowserTestsInPrePush(["src/ui/public/app.js"], { env: {} }), true);
  assert.equal(shouldRunBrowserTestsInPrePush(["desktop/runtime-manager.cjs"], { env: {} }), true);
  assert.equal(shouldRunBrowserTestsInPrePush(["android/app/src/main/res/values/strings.xml"], { env: {} }), true);
  assert.equal(shouldRunBrowserTestsInPrePush(["scripts/ui-layout-gate.test.js"], { env: {} }), true);
  assert.equal(shouldRunBrowserTestsInPrePush(["scripts/git-hook.mjs"], { forceVerify: true, env: {} }), true);
  assert.equal(shouldRunBrowserTestsInPrePush(["scripts/git-hook.mjs"], { env: { CI: "true" } }), true);
  assert.equal(shouldRunBrowserTestsInPrePush(["src/peers/mcp-gateway.js"], { env: { CI: "true" } }), true);
  assert.equal(shouldRunBrowserTestsInPrePush(["src/peers/mcp-gateway.js"], { env: { LOCALMCP_PREPUSH_FULL: "1" } }), true);
  assert.equal(shouldRunBrowserTestsInPrePush([], { env: {} }), true);
  const backend = ["src/peers/mcp-gateway.js"];
  assert.equal(prePushTestScope(backend, [{ localRef: "refs/heads/fix", remoteRef: "refs/heads/preview" }], { env: {} }), "full");
  assert.equal(prePushTestScope(backend, [{ localRef: "refs/tags/v1", remoteRef: "refs/tags/v1" }], { env: {} }), "full");
  assert.equal(prePushTestScope(backend, [{ localRef: "refs/heads/fix", remoteRef: "refs/heads/fix" }], { env: {} }), "fast");

  const split = partitionTestFiles(
    [
      "scripts/tests/pre-push-gate.test.js",
      "scripts/tests/shell-lifecycle.test.js",
      "scripts/ui-layout-gate.test.js",
      "scripts/tests/desktop-boot-circuit.test.js",
      "scripts/tests/desktop-local-protocol.test.js",
    ],
    REPO_ROOT
  );
  assert.deepEqual(split.fastFiles, [
    "scripts/tests/pre-push-gate.test.js",
    "scripts/tests/shell-lifecycle.test.js",
  ]);
  assert.deepEqual(split.browserFiles, [
    "scripts/ui-layout-gate.test.js",
    "scripts/tests/desktop-boot-circuit.test.js",
    "scripts/tests/desktop-local-protocol.test.js",
  ]);

  const ordered = sortFilesByLpt([
    "scripts/tests/device-id.test.js",
    "scripts/tests/tunnel-lease.test.js",
    "scripts/tests/hot-updater.test.js",
  ]);
  assert.equal(ordered[0], "scripts/tests/tunnel-lease.test.js");
  assert.equal(ordered[1], "scripts/tests/hot-updater.test.js");
  assert.equal(ordered[2], "scripts/tests/device-id.test.js");
});

test("test stamps are scope-specific and legacy stamps cannot authorize a release", (t) => {
  const dir = makeTempDir(t, "lmcp-stamp-scope-");
  const treeSha = "a".repeat(40);
  writePrePushStamp({ gitCommonDir: dir, treeSha, scope: "fast" });
  assert.ok(readValidPrePushStamp({ gitCommonDir: dir, treeSha, scope: "fast" }));
  assert.equal(readValidPrePushStamp({ gitCommonDir: dir, treeSha, scope: "full" }), null);
  writeFileSync(path.join(dir, `${PRE_PUSH_STAMP_PREFIX}${treeSha}`), JSON.stringify({ version: 1, treeSha, verifiedAt: new Date().toISOString() }));
  assert.equal(readValidPrePushStamp({ gitCommonDir: dir, treeSha, scope: "full" }), null);
  writePrePushStamp({ gitCommonDir: dir, treeSha, scope: "full" });
  assert.ok(readValidPrePushStamp({ gitCommonDir: dir, treeSha, scope: "full" }));
});
