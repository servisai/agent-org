import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  copyWorkspace,
  countTestsExecuted,
  hashTree,
  looksLikeTestRunner,
  readVerification,
  resolveInside,
  resolveSourceWorkspace,
  runnerFailedToLoad,
  WorkspaceNotFoundError,
  workspaceDirFor,
  writeVerification,
} from "./workspaces.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agentorg-ws-"));
process.env.WORKSPACES_DIR = TMP;

function put(dir: string, rel: string, content = "x") {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
}

test("resolveSourceWorkspace: the task graph wins over a name the model invented", () => {
  const dev = workspaceDirFor("development", "1798.001");
  put(dev, "server.js", "// app");
  const r = resolveSourceWorkspace({ sourceTaskId: "1798.001", requested: "development/8" });
  assert.equal(r.relPath, "development/1798.001");
  assert.equal(r.origin, "db");
  assert.equal(r.ignoredRequest, "development/8");
});

test("resolveSourceWorkspace: a missing source is a loud, non-retryable error that lists what exists", () => {
  put(workspaceDirFor("development", "1798.002"), "a.js");
  assert.throws(
    () => resolveSourceWorkspace({ sourceTaskId: "does-not-exist" }),
    (e: unknown) => {
      assert.ok(e instanceof WorkspaceNotFoundError);
      assert.match(e.message, /development\/does-not-exist/);
      assert.match(e.message, /is missing/);
      assert.match(e.message, /development\/1798\.002/); // tells the operator what DOES exist
      assert.equal(e.name, "WorkspaceNotFoundError");
      return true;
    }
  );
});

test("resolveSourceWorkspace: an empty workspace (only node_modules / .factory) is not a build", () => {
  const dir = workspaceDirFor("development", "empty-1");
  put(dir, "node_modules/x/index.js");
  put(dir, ".factory/verify.json", "{}");
  assert.throws(
    () => resolveSourceWorkspace({ sourceTaskId: "empty-1" }),
    (e: unknown) => e instanceof WorkspaceNotFoundError && /is empty/.test(e.message)
  );
});

test("resolveSourceWorkspace: text-supplied fallback must look like <dept>/<id> and cannot traverse", () => {
  assert.throws(() => resolveSourceWorkspace({ requested: "../../etc" }), WorkspaceNotFoundError);
  assert.throws(() => resolveSourceWorkspace({ requested: "development/../../x" }), WorkspaceNotFoundError);
  assert.throws(() => resolveSourceWorkspace({}), WorkspaceNotFoundError);
  const dev = workspaceDirFor("development", "fallback-1");
  put(dev, "index.js");
  assert.equal(resolveSourceWorkspace({ requested: "development/fallback-1" }).origin, "requested");
});

test("resolveInside: blocks traversal and symlinks (including a link to a host file)", () => {
  const root = fs.mkdtempSync(path.join(TMP, "root-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "host secret");
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "leak.txt"));
  fs.symlinkSync(outside, path.join(root, "dirlink"));
  put(root, "ok/file.txt");

  assert.throws(() => resolveInside(root, "../x"), /escapes/);
  assert.throws(() => resolveInside(root, "/etc/passwd"), /escapes/);
  assert.throws(() => resolveInside(root, "leak.txt"), /Symlinks are not allowed/);
  assert.throws(() => resolveInside(root, "dirlink/secret.txt"), /Symlinks are not allowed/);
  assert.throws(() => resolveInside(root, "a\0b"), /Invalid path/);
  assert.equal(resolveInside(root, "ok/file.txt"), path.join(fs.realpathSync(root), "ok/file.txt"));
  assert.ok(resolveInside(root, "new/dir/file.txt").endsWith("new/dir/file.txt")); // not yet existing is fine
});

test("hashTree: stable, content-sensitive, ignores node_modules/.git/.factory", () => {
  const a = fs.mkdtempSync(path.join(TMP, "h-"));
  put(a, "src/app.js", "v1");
  const h1 = hashTree(a);
  put(a, "node_modules/dep/i.js", "junk");
  put(a, ".factory/verify.json", "{}");
  put(a, ".git/HEAD", "ref");
  assert.equal(hashTree(a), h1);
  put(a, "src/app.js", "v2");
  assert.notEqual(hashTree(a), h1);
});

test("copyWorkspace: excludes .git/.factory, optional node_modules, drops stray symlinks, replaces dest", () => {
  const src = fs.mkdtempSync(path.join(TMP, "cs-"));
  const dest = path.join(fs.mkdtempSync(path.join(TMP, "cd-")), "app");
  put(src, "server.js", "s");
  put(src, ".git/config", "g");
  put(src, ".factory/verify.json", "{}");
  put(src, "node_modules/dep/index.js", "d");
  fs.symlinkSync("/etc/hostname", path.join(src, "evil-link"));
  put(dest, "stale.js", "should be removed");

  copyWorkspace(src, dest, { includeNodeModules: false });
  assert.deepEqual(fs.readdirSync(dest).sort(), ["server.js"]);

  copyWorkspace(src, dest, { includeNodeModules: true });
  assert.deepEqual(fs.readdirSync(dest).sort(), ["node_modules", "server.js"]);
  assert.ok(!fs.existsSync(path.join(dest, "evil-link")));
});

test("verification record round-trips and rejects garbage", () => {
  const dir = fs.mkdtempSync(path.join(TMP, "v-"));
  assert.equal(readVerification(dir), null);
  writeVerification(dir, {
    command: "node --test",
    image: "node:22-alpine",
    workdir: "",
    testsExecuted: 3,
    treeHash: "abc",
    ranAt: "now",
    devTaskId: "t1",
  });
  assert.equal(readVerification(dir)?.testsExecuted, 3);
  fs.writeFileSync(path.join(dir, ".factory", "verify.json"), "not json");
  assert.equal(readVerification(dir), null);
});

test("countTestsExecuted: real node:test output (default reporter) and a run with zero tests", () => {
  const dir = fs.mkdtempSync(path.join(TMP, "nt-"));
  put(
    dir,
    "a.test.mjs",
    `import test from 'node:test'; import assert from 'node:assert/strict';
     test('one', () => assert.equal(1, 1)); test('two', () => assert.equal(2, 2));`
  );
  // Inside `node --test`, NODE_TEST_CONTEXT switches a nested runner to a binary protocol;
  // real sandbox containers never have it, so strip it to see what the container would print.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const out = spawnSync(process.execPath, ["--test"], { cwd: dir, encoding: "utf-8", env });
  assert.equal(out.status, 0);
  assert.equal(countTestsExecuted(out.stdout + out.stderr), 2);

  const none = fs.mkdtempSync(path.join(TMP, "nt0-"));
  const out0 = spawnSync(process.execPath, ["--test"], { cwd: none, encoding: "utf-8", env });
  assert.equal(countTestsExecuted(out0.stdout + out0.stderr), 0);
});

test("countTestsExecuted: node spec/tap, jest, vitest, pytest, mocha, unittest; echo counts as zero", () => {
  assert.equal(countTestsExecuted("# tests 5\n# pass 5\n# fail 0"), 5);
  assert.equal(countTestsExecuted("ℹ tests 7\nℹ pass 7"), 7);
  assert.equal(countTestsExecuted("Tests:       1 failed, 11 passed, 12 total\nTime: 1s"), 12);
  assert.equal(countTestsExecuted(" Test Files  1 passed (1)\n      Tests  4 passed (4)"), 4);
  assert.equal(countTestsExecuted("==================== 1 failed, 4 passed in 0.12s ===================="), 5);
  assert.equal(countTestsExecuted("  3 passing (12ms)\n  1 failing"), 4);
  assert.equal(countTestsExecuted("Ran 6 tests in 0.004s\n\nOK"), 6);
  assert.equal(countTestsExecuted("all good\nOK\n=== done ==="), 0);
  assert.equal(countTestsExecuted(""), 0);
});

test("looksLikeTestRunner", () => {
  for (const ok of [
    "node --test",
    "node --test tests/",
    "node --experimental-test-coverage --test",
    "npm test",
    "npm run test",
    "pytest -q",
    "python -m unittest",
    "npx vitest run",
    "pnpm test",
  ]) {
    assert.ok(looksLikeTestRunner(ok), ok);
  }
  for (const bad of ["echo ok", "true", "ls -la", "cat package.json", "node server.js", "exit 0"]) {
    assert.ok(!looksLikeTestRunner(bad), bad);
  }
});

test("sanity: this machine has the node we test with", () => {
  assert.ok(execFileSync(process.execPath, ["--version"]).toString().startsWith("v"));
});

test("runnerFailedToLoad: real node output for a directory target, but not for a missing dependency", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentorg-load-"));
  fs.mkdirSync(path.join(dir, "tests"));
  fs.writeFileSync(path.join(dir, "tests", "dep.test.js"), 'require("not-installed-anywhere");');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = (arg: string) => {
    const r = spawnSync(process.execPath, ["--test", arg], { cwd: dir, encoding: "utf-8", env });
    return `${r.stdout}\n${r.stderr}`;
  };
  assert.equal(runnerFailedToLoad(run("tests/")), true);
  assert.equal(runnerFailedToLoad(run("tests/dep.test.js")), false);
});
