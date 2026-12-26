import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { QA_BROWSER_IMAGE } from "./qaBrowser.js";
import { buildDockerArgs, OutputCollector, runInDockerSandbox } from "./sandbox.js";
import { WorkspaceNotFoundError } from "./workspaces.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agentorg-sb-"));
process.env.WORKSPACES_DIR = TMP;

const base = {
  containerName: "c1",
  networkMode: "none" as const,
  workspaceDir: "/w/qa/1",
  image: "node:22-alpine",
  command: "node --test",
};

test("OutputCollector keeps the head AND the tail so test summaries are never cut off", () => {
  const c = new OutputCollector(100, 200);
  c.push("HEAD" + "a".repeat(500));
  c.push("b".repeat(5000));
  c.push("\n# tests 12\n# pass 12\n");
  const out = c.render();
  assert.ok(out.startsWith("HEAD"));
  assert.ok(out.includes("# tests 12"));
  assert.match(out, /chars omitted/);
  assert.ok(c.raw.includes("# tests 12")); // full copy used for parsing
  assert.ok(out.length < 400);
});

test("OutputCollector: small outputs are returned verbatim", () => {
  const c = new OutputCollector();
  c.push("hello ");
  c.push("world");
  assert.equal(c.render(), "hello world");
});

test("buildDockerArgs: offline + hardened by default", () => {
  const a = buildDockerArgs(base);
  assert.ok(a.includes("--network=none"));
  assert.ok(a.includes("--cap-drop=ALL"));
  assert.ok(a.includes("--security-opt=no-new-privileges"));
  assert.ok(a.includes("--pids-limit=128"));
  assert.deepEqual(a.slice(-3), ["sh", "-c", "node --test"]);
  assert.equal(a[a.indexOf("-w") + 1], "/workspace");
  assert.ok(!a.some((x) => x.endsWith(":ro")));
});

test("buildDockerArgs: read-only app mount, workdir, and workdir validation", () => {
  const a = buildDockerArgs({ ...base, readOnlyApp: true, workdir: "app/api" });
  assert.ok(a.includes("/w/qa/1/app:/workspace/app:ro"));
  assert.equal(a[a.indexOf("-w") + 1], "/workspace/app/api");
  assert.throws(() => buildDockerArgs({ ...base, workdir: "../etc" }), /Invalid sandbox workdir/);
  assert.throws(() => buildDockerArgs({ ...base, workdir: "a b" }), /Invalid sandbox workdir/);
  assert.equal(buildDockerArgs({ ...base, networkMode: "bridge" }).includes("--network=bridge"), true);
});

test("runInDockerSandbox: a missing sourceWorkspace throws before Docker is ever started", async () => {
  await assert.rejects(
    runInDockerSandbox({
      department: "qa-testing",
      taskId: "q1",
      spec: { command: "true", sourceWorkspace: "development/8" },
    }),
    (e: unknown) => e instanceof WorkspaceNotFoundError && /development\/8/.test(e.message)
  );
});

test("runInDockerSandbox: staged files cannot escape or follow symlinks", async () => {
  await assert.rejects(
    runInDockerSandbox({
      department: "development",
      taskId: "t-esc",
      spec: { command: "true", files: { "../../evil.txt": "x" } },
    }),
    /escapes/
  );
});

test("the QA browser image gets the memory and processes Chromium needs; the isolation stays", () => {
  const a = buildDockerArgs({ ...base, image: QA_BROWSER_IMAGE, readOnlyApp: true });
  for (const flag of ["--memory=1g", "--pids-limit=512", "--network=none", "--cap-drop=ALL"]) assert.ok(a.includes(flag));
});
