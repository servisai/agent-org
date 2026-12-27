import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { saveApp, saveSpec } from "./acceptance.js";
import { BrowserUnavailableError, CodingLoopParams, Content, GenerateFn, runCodingLoop, toolsFor, validateWritePath } from "./codingLoop.js";
import { SandboxResult, SandboxSpec } from "./sandbox.js";
import {
  BuildIntegrityError,
  hashTree,
  readVerification,
  WorkspaceNotFoundError,
  workspaceDirFor,
  writeVerification,
} from "./workspaces.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agentorg-loop-"));
process.env.WORKSPACES_DIR = TMP;

let seq = 0;
const id = (p: string) => `${p}-${++seq}`;
const put = (dir: string, rel: string, content: string) => {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
};

type Part = Record<string, unknown>;
const call = (name: string, args: Record<string, unknown> = {}): Part => ({ functionCall: { name, args } });
const say = (text: string): Part => ({ text });

const TAP = (n: number) => `TAP version 13\n${Array.from({ length: n }, (_, i) => `ok ${i + 1} - t${i + 1}`).join("\n")}\n1..${n}\n# tests ${n}\n# pass ${n}\n# fail 0\n`;

interface Seen {
  specs: Array<{ department: string; taskId: string; spec: SandboxSpec }>;
  responses: Array<Record<string, unknown>>;
  tools: string[][];
}

/** A scripted model: each entry is the parts for one turn. Records every tool response it received. */
function scripted(turns: Part[][], seen: Seen): GenerateFn {
  let i = 0;
  return async ({ contents, tools }: { contents: Content[]; tools: { name?: string }[] }) => {
    seen.tools.push(tools.map((t) => String(t.name)));
    const last = contents[contents.length - 1];
    for (const p of last.parts) if ("functionResponse" in p) seen.responses.push((p.functionResponse as { response: Record<string, unknown> }).response);
    const parts = turns[Math.min(i++, turns.length - 1)];
    return { parts, usage: { promptTokenCount: 10, candidatesTokenCount: 5 } };
  };
}

function fakeSandbox(seen: Seen, handler: (p: { spec: SandboxSpec; workspaceDir: string }) => { exitCode: number; out: string }) {
  return async (p: { department: string; taskId: string; spec: SandboxSpec }): Promise<SandboxResult> => {
    seen.specs.push({ department: p.department, taskId: p.taskId, spec: p.spec });
    const workspaceDir = workspaceDirFor(p.department, p.taskId);
    const r = handler({ spec: p.spec, workspaceDir });
    return { workspaceDir, image: p.spec.image ?? "node:22-alpine", exitCode: r.exitCode, stdout: r.out, stderr: "", fullOutput: r.out };
  };
}

const newSeen = (): Seen => ({ specs: [], responses: [], tools: [] });
const lastError = (s: Seen) => String(s.responses[s.responses.length - 1]?.error ?? "");

const baseDev = (taskId: string): Omit<CodingLoopParams, "generate" | "runSandbox"> => ({
  department: "development",
  taskId,
  model: "fake",
  systemPrompt: "SYS",
  userPrompt: "Build a thing",
  maxTurns: 12,
});

/** A Dev workspace that has passed verification, exactly as the runtime would leave it. */
function makeVerifiedBuild(devTaskId: string, files: Record<string, string> = { "server.js": "// app", "app.test.js": "// tests" }) {
  const dir = workspaceDirFor("development", devTaskId);
  for (const [k, v] of Object.entries(files)) put(dir, k, v);
  writeVerification(dir, {
    command: "node --test",
    image: "node:22-alpine",
    workdir: "",
    testsExecuted: 3,
    treeHash: hashTree(dir),
    ranAt: new Date().toISOString(),
    devTaskId,
  });
  return dir;
}

const baseQa = (taskId: string, sourceTaskId: string | null): Omit<CodingLoopParams, "generate" | "runSandbox"> => ({
  department: "qa-testing",
  taskId,
  model: "fake",
  systemPrompt: "SYS",
  userPrompt: "Verify the kanban build",
  sourceTaskId,
  maxTurns: 12,
});

// ------------------------------------------------------------------------------------------------
// Dev
// ------------------------------------------------------------------------------------------------

test("Dev: a run that executes no tests can never finish; a real test run can, and is recorded by the runtime", async () => {
  const seen = newSeen();
  const taskId = id("dev");
  const res = await runCodingLoop({
    ...baseDev(taskId),
    generate: scripted(
      [
        [call("write_file", { path: "server.js", content: "// server" })],
        [call("write_file", { path: "app.test.js", content: "// test" })],
        [call("run_sandbox", { command: "echo ok" })], // exit 0, zero tests
        [call("finish", { summary: "done" })],
        [call("run_sandbox", { command: "true && node --test" })], // recognised runner, but we make it run 0 tests first
        [call("finish", { summary: "done" })],
        [call("run_sandbox", { command: "node --test" })],
        [call("finish", { summary: "Kanban built" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, ({ spec }) =>
      spec.command === "node --test" ? { exitCode: 0, out: TAP(3) } : { exitCode: 0, out: "ok\n" }
    ),
  });

  assert.equal(res.passed, true);
  assert.equal(res.turns, 8);
  // the first finish() (after `echo ok`) was refused for the right reasons
  const refusals = seen.responses.filter((r) => typeof r.error === "string").map((r) => String(r.error));
  assert.match(refusals[0], /not a recognised test runner/);
  assert.match(refusals[0], /executed 0 test/);
  // the runtime wrote the record, with the real hash and test count
  const rec = readVerification(workspaceDirFor("development", taskId));
  assert.equal(rec?.command, "node --test");
  assert.equal(rec?.testsExecuted, 3);
  assert.equal(rec?.treeHash, hashTree(workspaceDirFor("development", taskId)));
  assert.equal(res.verification?.treeHash, rec?.treeHash);
  assert.match(res.summary, /3 tests/);
});

test("Dev: any write after the last run invalidates it", async () => {
  const seen = newSeen();
  const taskId = id("dev");
  const res = await runCodingLoop({
    ...baseDev(taskId),
    generate: scripted(
      [
        [call("write_file", { path: "a.js", content: "1" })],
        [call("run_sandbox", { command: "node --test" })],
        [call("write_file", { path: "a.js", content: "2" })], // dirties the verified run
        [call("finish", { summary: "x" })],
        [call("run_sandbox", { command: "node --test" })],
        [call("finish", { summary: "x" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(2) })),
  });
  assert.equal(res.passed, true);
  const refusal = seen.responses.find((r) => typeof r.error === "string");
  assert.match(String(refusal?.error), /files changed since the last run/);
});

test("Dev: a failing run cannot finish", async () => {
  const seen = newSeen();
  const res = await runCodingLoop({
    ...baseDev(id("dev")),
    maxTurns: 3,
    generate: scripted([[call("run_sandbox", { command: "node --test" })], [call("finish", { summary: "x" })], [call("finish", { summary: "x" })]], seen),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 1, out: "# tests 2\n# pass 1\n# fail 1\n" })),
  });
  assert.equal(res.passed, false);
  assert.equal(res.failureKind, "max_turns");
  assert.match(lastError(seen), /last run exited 1/);
});

test("a declared database reaches every sandbox run: Dev, the baseline replay and QA", async () => {
  const files = {
    "package.json": '{"scripts":{"start":"node server.js"}}',
    "server.js": "connect(process.env.DATABASE_URL)",
    "factory.json": '{"services":["postgres"]}',
  };
  const seen = newSeen();
  const devId = id("dev");
  const dev = await runCodingLoop({
    ...baseDev(devId),
    requireDeployable: true,
    generate: scripted(
      [
        Object.entries(files).map(([path, content]) => call("write_file", { path, content })),
        [call("run_sandbox", { command: "node --test" })],
        [call("finish", { summary: "x" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(1) })),
  });
  assert.equal(dev.passed, true);
  const qa = await runCodingLoop({
    ...baseQa(id("qa"), devId),
    generate: scripted(
      [
        [call("write_file", { path: "tests/a.test.js", content: "// t" })],
        [call("run_sandbox", { command: "node --test" })],
        [call("finish", { verdict: "pass", summary: "x" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(1) })),
  });
  assert.equal(qa.passed, true);
  assert.equal(seen.specs.length, 3);
  for (const s of seen.specs) assert.deepEqual(s.spec.services, ["postgres"]);
});

test("Dev: fixes one line deep in a large file, and the edit invalidates the earlier run", async () => {
  const seen = newSeen();
  const taskId = id("dev");
  const dir = workspaceDirFor("development", taskId);
  const big = Array.from({ length: 3000 }, (_, i) => `const value${i} = ${i}; // filler to make it long`).join("\n");
  put(dir, "big.js", big);
  put(dir, ".factory/secret.json", "value2900");
  const run = call("run_sandbox", { command: "node --test" });
  const res = await runCodingLoop({
    ...baseDev(taskId),
    generate: scripted(
      [
        [run],
        [call("read_file", { path: "big.js" }), call("search_files", { query: "VALUE2900 =" })],
        [call("read_file", { path: "big.js", from_line: 2890 })],
        [call("edit_file", { path: "big.js", old_text: "value2900 = 2900;", new_text: "value2900 = '$&';" })],
        [call("finish", { summary: "x" })],
        [run],
        [call("finish", { summary: "x" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(1) })),
  });
  assert.equal(res.passed, true);
  const [, start, found, end, , refusal] = seen.responses;
  assert.match(String(start.note), /continue with from_line \d+/);
  assert.deepEqual(found.matches, ["big.js:2901: const value2900 = 2900; // filler to make it long"]);
  assert.match(String(end.content), /value2900/);
  assert.equal(end.lines, "2890-3000 of 3000");
  assert.match(String(refusal.error), /files changed since the last run/);
  assert.equal(fs.readFileSync(path.join(dir, "big.js"), "utf-8"), big.replace("= 2900;", () => "= '$&';"));
});

test("QA: edit_file is limited to tests/, like write_file", async () => {
  const seen = newSeen();
  const devId = id("dev");
  makeVerifiedBuild(devId);
  await runCodingLoop({
    ...baseQa(id("qa"), devId),
    maxTurns: 1,
    generate: scripted([[call("edit_file", { path: "app/server.js", old_text: "app", new_text: "x" })]], seen),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(3) })),
  }).then((r) => assert.match(r.trace.join(), /only write test files under tests/));
});

test("Dev: prose answers are nudged twice, then fail as no_finish (no silent pass)", async () => {
  const seen = newSeen();
  const res = await runCodingLoop({
    ...baseDev(id("dev")),
    generate: scripted([[say("Here is my plan, all done!")]], seen),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(1) })),
  });
  assert.equal(res.passed, false);
  assert.equal(res.failureKind, "no_finish");
  assert.equal(res.turns, 3);
  assert.match(res.summary, /Here is my plan/);
});

test("Dev: install_dependencies is a fixed command with network; run_sandbox never has network", async () => {
  const seen = newSeen();
  const taskId = id("dev");
  await runCodingLoop({
    ...baseDev(taskId),
    maxTurns: 5,
    generate: scripted(
      [
        [call("install_dependencies")], // refused: no package.json yet
        [call("write_file", { path: "package.json", content: '{"name":"x"}' })],
        [call("install_dependencies")],
        [call("run_sandbox", { command: "npm test" })],
        [call("finish", { summary: "x" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, ({ spec }) =>
      spec.allowNetwork ? { exitCode: 0, out: "added 1 package" } : { exitCode: 0, out: TAP(1) }
    ),
  });
  assert.match(String(seen.responses[0].error), /No package.json/);
  const install = seen.specs.find((s) => s.spec.allowNetwork === true);
  assert.ok(install);
  assert.equal(install?.spec.command, "npm install --ignore-scripts --no-audit --no-fund");
  const test = seen.specs.find((s) => s.spec.command === "npm test");
  assert.equal(test?.spec.allowNetwork, false);
});

test("Dev: LOOP_ALLOW_INSTALL=false removes the install tool", () => {
  assert.ok(toolsFor("development", true).some((t) => t.name === "install_dependencies"));
  assert.ok(!toolsFor("development", false).some((t) => t.name === "install_dependencies"));
  assert.ok(!toolsFor("qa-testing", true).some((t) => t.name === "install_dependencies"));
});

test("file tools: traversal, reserved dirs and symlinks to host files are refused", async () => {
  const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-secret-"));
  fs.writeFileSync(path.join(secretDir, "creds.txt"), "TOP SECRET");
  const taskId = id("dev");
  const dir = workspaceDirFor("development", taskId);
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(secretDir, "creds.txt"), path.join(dir, "link.txt")); // what a root process in the sandbox could create
  fs.symlinkSync(secretDir, path.join(dir, "dirlink"));

  const seen = newSeen();
  await runCodingLoop({
    ...baseDev(taskId),
    maxTurns: 6,
    generate: scripted(
      [
        [
          call("read_file", { path: "link.txt" }),
          call("read_file", { path: "dirlink/creds.txt" }),
          call("read_file", { path: "../../etc/passwd" }),
          call("read_file", { path: ".factory/verify.json" }),
          call("write_file", { path: "../escape.txt", content: "x" }),
          call("write_file", { path: ".factory/verify.json", content: "{}" }),
          call("write_file", { path: "node_modules/evil/index.js", content: "x" }),
          call("write_file", { path: "dirlink/pwned.txt", content: "x" }),
          call("list_files", { subdir: "dirlink" }),
        ],
        [call("finish", { summary: "x" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: "" })),
  });
  const errors = seen.responses.slice(0, 9).map((r) => String(r.error ?? ""));
  assert.match(errors[0], /Symlinks are not allowed/);
  assert.match(errors[1], /Symlinks are not allowed/);
  assert.match(errors[2], /escapes the workspace/);
  assert.match(errors[3], /reserved/);
  assert.match(errors[4], /Invalid path/);
  assert.match(errors[5], /not allowed/);
  assert.match(errors[6], /not allowed/);
  assert.match(errors[7], /Symlinks are not allowed/);
  assert.match(errors[8], /Symlinks are not allowed/);
  assert.ok(!JSON.stringify(seen.responses).includes("TOP SECRET"));
  assert.ok(!fs.existsSync(path.join(secretDir, "pwned.txt")));
});

test("validateWritePath", () => {
  assert.equal(validateWritePath("src/./a.js", false), "src/a.js");
  assert.equal(validateWritePath("tests/a.test.js", true), "tests/a.test.js");
  assert.throws(() => validateWritePath("server.js", true), /only write test files under tests/);
  assert.throws(() => validateWritePath("app/server.js", true), /only write test files under tests/);
  assert.throws(() => validateWritePath("tests/../server.js", true), /only write test files/);
  assert.throws(() => validateWritePath("", false), /Invalid path/);
  assert.throws(() => validateWritePath("/etc/x", false), /Invalid path/);
});

test("cost accounting and budget checks happen every turn, and a budget error aborts the loop", async () => {
  const seen = newSeen();
  const usage: number[] = [];
  let turns = 0;
  await assert.rejects(
    runCodingLoop({
      ...baseDev(id("dev")),
      generate: scripted([[call("list_files")]], seen),
      runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: "" })),
      onUsage: async (u) => void usage.push((u.promptTokenCount ?? 0) + (u.candidatesTokenCount ?? 0)),
      beforeTurn: async (t) => {
        turns = t;
        if (t === 3) throw new Error("Daily budget reached");
      },
    }),
    /Daily budget reached/
  );
  assert.equal(turns, 3);
  assert.deepEqual(usage, [15, 15]); // two completed turns were recorded before the abort
});

// ------------------------------------------------------------------------------------------------
// QA: the Kanban "workspace missing" failure, and everything around it
// ------------------------------------------------------------------------------------------------

test("QA: a workspace the model invented ('development/8') is ignored; the task graph decides", async () => {
  const devId = id("dev");
  makeVerifiedBuild(devId);
  const qaId = id("qa");
  const seen = newSeen();
  const res = await runCodingLoop({
    ...baseQa(qaId, devId),
    requestedSourceWorkspace: "development/8", // what the model/text said
    generate: scripted(
      [
        [call("list_files", { subdir: "app" })],
        [call("write_file", { path: "tests/api.test.js", content: "// acceptance" })],
        [call("run_sandbox", { command: "node --test tests/" })],
        [call("finish", { verdict: "pass", summary: "all REQs verified" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, ({ spec }) => (spec.command === "node --test tests/" ? { exitCode: 0, out: TAP(4) } : { exitCode: 0, out: TAP(3) })),
  });
  assert.equal(res.passed, true, res.summary);
  assert.ok(res.notes.some((n) => /Ignored workspace "development\/8"/.test(n)));
  assert.deepEqual((seen.responses[0].files as string[]).sort(), ["app/app.test.js", "app/server.js"]);
  // QA's own run: read-only app, no network; baseline: replayed Dev's exact command offline
  const own = seen.specs.find((s) => s.spec.command === "node --test tests/");
  assert.equal(own?.spec.readOnlyApp, true);
  assert.equal(own?.spec.allowNetwork, false);
  const baseline = seen.specs[0];
  assert.equal(baseline.spec.command, "node --test");
  assert.equal(baseline.taskId, `${qaId}-baseline`);
  assert.equal(res.baseline?.tests, 3);
});

test("QA: when Dev's workspace does not exist the task is blocked with an explicit, actionable error", async () => {
  makeVerifiedBuild(id("dev")); // some other workspace exists
  const seen = newSeen();
  await assert.rejects(
    runCodingLoop({
      ...baseQa(id("qa"), "no-such-dev-task"),
      generate: async () => assert.fail("the model must never be called when the build is missing"),
      runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: "" })),
    }),
    (e: unknown) => e instanceof WorkspaceNotFoundError && /development\/no-such-dev-task/.test(e.message) && /Existing workspaces:.*development\//.test(e.message)
  );
  assert.equal(seen.specs.length, 0);
});

test("QA: with no task-graph source and a bogus text hint, it fails loudly instead of testing an empty folder", async () => {
  await assert.rejects(
    runCodingLoop({
      ...baseQa(id("qa"), null),
      requestedSourceWorkspace: "development/kanban-board",
      generate: async () => assert.fail("model must not run"),
      runSandbox: fakeSandbox(newSeen(), () => ({ exitCode: 0, out: "" })),
    }),
    WorkspaceNotFoundError
  );
});

test("QA: a Dev build with no recorded verification is refused", async () => {
  const devId = id("dev");
  put(workspaceDirFor("development", devId), "server.js", "// never verified");
  await assert.rejects(
    runCodingLoop({
      ...baseQa(id("qa"), devId),
      generate: async () => assert.fail("model must not run"),
      runSandbox: fakeSandbox(newSeen(), () => ({ exitCode: 0, out: "" })),
    }),
    (e: unknown) => e instanceof BuildIntegrityError && /no recorded verification/.test(e.message)
  );
});

test("QA: a build that changed after Dev verified it is refused (stale or tampered)", async () => {
  const devId = id("dev");
  const dir = makeVerifiedBuild(devId);
  put(dir, "server.js", "// changed after verification");
  await assert.rejects(
    runCodingLoop({
      ...baseQa(id("qa"), devId),
      generate: async () => assert.fail("model must not run"),
      runSandbox: fakeSandbox(newSeen(), () => ({ exitCode: 0, out: "" })),
    }),
    (e: unknown) => e instanceof BuildIntegrityError && /does not match the build Dev verified/.test(e.message)
  );
});

test("QA: if Dev's own verification does not reproduce on a clean copy, that is a defect (no model turns spent)", async () => {
  const devId = id("dev");
  makeVerifiedBuild(devId);
  const seen = newSeen();
  const res = await runCodingLoop({
    ...baseQa(id("qa"), devId),
    generate: async () => assert.fail("no tokens should be spent when the baseline fails"),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 1, out: "# tests 3\n# pass 2\n# fail 1\n" })),
  });
  assert.equal(res.passed, false);
  assert.equal(res.defect, true);
  assert.equal(res.failureKind, "baseline_failed");
  assert.equal(res.turns, 0);
  assert.match(res.summary, /does not reproduce/);
  assert.equal(res.baseline?.exitCode, 1);
});

test("QA: a baseline that exits 0 but executes no tests is also a defect", async () => {
  const devId = id("dev");
  makeVerifiedBuild(devId);
  const res = await runCodingLoop({
    ...baseQa(id("qa"), devId),
    generate: async () => assert.fail("no model"),
    runSandbox: fakeSandbox(newSeen(), () => ({ exitCode: 0, out: "all good\n" })),
  });
  assert.equal(res.defect, true);
  assert.equal(res.failureKind, "baseline_failed");
});

test("QA can only write under tests/ and cannot touch the build under test", async () => {
  const devId = id("dev");
  makeVerifiedBuild(devId);
  const seen = newSeen();
  const qaId = id("qa");
  await runCodingLoop({
    ...baseQa(qaId, devId),
    maxTurns: 3,
    generate: scripted(
      [
        [
          call("write_file", { path: "app/server.js", content: "// patched so tests pass" }),
          call("write_file", { path: "server.js", content: "// mock server" }),
          call("write_file", { path: "tests/ok.test.js", content: "// fine" }),
        ],
        [call("list_files")],
        [call("finish", { verdict: "pass", summary: "x" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(3) })),
  });
  assert.match(String(seen.responses[0].error), /only write test files under tests/);
  assert.match(String(seen.responses[1].error), /only write test files under tests/);
  assert.equal(seen.responses[2].ok, true);
  assert.equal(fs.readFileSync(path.join(workspaceDirFor("qa-testing", qaId), "app", "server.js"), "utf-8"), "// app");
});

test("QA: cannot pass without writing tests, or with a run that executes none", async () => {
  const devId = id("dev");
  makeVerifiedBuild(devId);
  const seen = newSeen();
  const res = await runCodingLoop({
    ...baseQa(id("qa"), devId),
    maxTurns: 5,
    generate: scripted(
      [
        [call("run_sandbox", { command: "node --test" })], // reruns Dev's tests: passes, but QA wrote none
        [call("finish", { verdict: "pass", summary: "looks good" })],
        [call("write_file", { path: "tests/a.test.js", content: "x" })],
        [call("finish", { verdict: "pass", summary: "looks good" })], // dirty
        [call("run_sandbox", { command: "echo checking" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, ({ spec }) => (spec.command === "node --test" ? { exitCode: 0, out: TAP(3) } : { exitCode: 0, out: "checking\n" })),
  });
  assert.equal(res.passed, false);
  assert.match(String(seen.responses[1].error), /not written any acceptance tests/);
  assert.match(String(seen.responses[3].error), /files changed since the last run/);
});

test("QA: 'fail' needs evidence and a defect list; with both, it is reported as a defect", async () => {
  const devId = id("dev");
  makeVerifiedBuild(devId);
  const seen = newSeen();
  const res = await runCodingLoop({
    ...baseQa(id("qa"), devId),
    generate: scripted(
      [
        [call("finish", { verdict: "fail", summary: "broken", defects: "cards do not persist" })], // no run yet
        [call("write_file", { path: "tests/persist.test.js", content: "x" })],
        [call("run_sandbox", { command: "node --test tests/" })],
        [call("finish", { verdict: "fail", summary: "broken" })], // no defects text
        [call("finish", { verdict: "fail", summary: "broken", defects: "REQ-2: cards do not persist after reload.\nSteps: ..." })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, ({ spec }) =>
      spec.command === "node --test tests/" ? { exitCode: 1, out: "# tests 2\n# pass 1\n# fail 1\n" } : { exitCode: 0, out: TAP(3) }
    ),
  });
  assert.match(String(seen.responses[0].error), /needs evidence/);
  assert.match(String(seen.responses[3].error), /Provide the defects/);
  assert.equal(res.passed, false);
  assert.equal(res.defect, true);
  assert.equal(res.failureKind, "defects_found");
  assert.match(res.summary, /cards do not persist after reload/);
});

test("QA: if the build under test changes during QA, the verdict is void", async () => {
  const devId = id("dev");
  makeVerifiedBuild(devId);
  const qaId = id("qa");
  const seen = newSeen();
  const res = await runCodingLoop({
    ...baseQa(qaId, devId),
    generate: scripted(
      [
        [call("write_file", { path: "tests/a.test.js", content: "x" })],
        [call("run_sandbox", { command: "node --test tests/" })],
        [call("finish", { verdict: "pass", summary: "ok" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, ({ spec, workspaceDir }) => {
      if (spec.command === "node --test tests/") fs.writeFileSync(path.join(workspaceDir, "app", "server.js"), "// modified in the sandbox");
      return { exitCode: 0, out: TAP(4) };
    }),
  });
  assert.equal(res.passed, false);
  assert.equal(res.failureKind, "app_modified");
});

test("QA happy path records evidence for both the Dev baseline and QA's own run", async () => {
  const devId = id("dev");
  makeVerifiedBuild(devId);
  const seen = newSeen();
  const res = await runCodingLoop({
    ...baseQa(id("qa"), devId),
    generate: scripted(
      [
        [call("write_file", { path: "tests/kanban.test.js", content: "x" })],
        [call("run_sandbox", { command: "node --test tests/" })],
        [call("finish", { verdict: "pass", summary: "REQ-1..4 verified" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, ({ spec }) => ({ exitCode: 0, out: TAP(spec.command.includes("tests/") ? 5 : 3) })),
  });
  assert.equal(res.passed, true);
  assert.equal(res.defect, false);
  assert.match(res.summary, /5 tests/);
  assert.match(res.summary, /Dev baseline `node --test` · 3 tests/);
  assert.deepEqual(seen.tools[0], ["list_files", "search_files", "read_file", "write_file", "edit_file", "run_sandbox", "finish"]);
});

// ------------------------------------------------------------------------------------------------
// Recovering from bad model output and bad commands
// ------------------------------------------------------------------------------------------------

/** Like scripted(), but refuses an empty turn in the history the way the Gemini API does. */
function strict(turns: Part[][], seen: Seen): GenerateFn {
  const inner = scripted(turns, seen);
  return async (args) => {
    for (const c of args.contents) assert.ok(c.parts.length > 0, "contents.parts must not be empty");
    const r = await inner(args);
    return r.parts.length ? r : { ...r, finishReason: "MALFORMED_FUNCTION_CALL" };
  };
}

test("an empty model reply is retried and never sent back as an empty turn", async () => {
  const seen = newSeen();
  const res = await runCodingLoop({
    ...baseDev(id("dev")),
    generate: strict(
      [[], [call("write_file", { path: "a.js", content: "1" })], [], [call("run_sandbox", { command: "node --test" })], [call("finish", { summary: "ok" })]],
      seen
    ),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(1) })),
  });
  assert.equal(res.passed, true);
});

test("a model that only returns empty replies ends as empty_response, with the reason", async () => {
  const seen = newSeen();
  const res = await runCodingLoop({ ...baseDev(id("dev")), generate: strict([[]], seen), runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: "" })) });
  assert.equal(res.failureKind, "empty_response");
  assert.match(res.summary, /MALFORMED_FUNCTION_CALL/);
  assert.equal(res.turns, 4);
});

test("QA: a test command that cannot load its target is not evidence of a defect", async () => {
  const seen = newSeen();
  const devId = id("dev");
  makeVerifiedBuild(devId);
  const LOAD_ERROR = "# Error: Cannot find module '/workspace/tests'\n#   code: 'MODULE_NOT_FOUND',\n#   requireStack: []\nnot ok 1 - tests\n# tests 1\n# fail 1\n";
  const res = await runCodingLoop({
    ...baseQa(id("qa"), devId),
    generate: scripted(
      [
        [call("write_file", { path: "tests/a.test.js", content: "// t" })],
        [call("run_sandbox", { command: "node --test tests/" })],
        [call("finish", { verdict: "fail", summary: "broken", defects: "suite fails" })],
        [call("run_sandbox", { command: 'node --test "tests/**/*.test.js"' })],
        [call("finish", { verdict: "pass", summary: "good" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, ({ spec }) => (spec.command.endsWith("tests/") ? { exitCode: 1, out: LOAD_ERROR } : { exitCode: 0, out: TAP(3) })),
  });
  assert.match(String(seen.responses[1].hint), /not a directory/);
  assert.match(String(seen.responses[2].error), /not evidence of a defect/);
  assert.equal(res.passed, true);
});

test("Dev: requireDeployable refuses a build UAT could not start", async () => {
  const seen = newSeen();
  const res = await runCodingLoop({
    ...baseDev(id("dev")),
    requireDeployable: true,
    generate: scripted(
      [
        [call("write_file", { path: "server.js", content: "// app" })],
        [call("run_sandbox", { command: "node --test" })],
        [call("finish", { summary: "done" })],
        [call("write_file", { path: "package.json", content: '{"scripts":{"start":"node server.js"}}' })],
        [call("run_sandbox", { command: "node --test" })],
        [call("finish", { summary: "done" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(1) })),
  });
  assert.match(String(seen.responses[2].error), /package\.json with a `start` script/);
  assert.equal(res.passed, true);
});

// ------------------------------------------------------------------------------------------------
// Turn limit
// ------------------------------------------------------------------------------------------------

test("QA: a passing run on the last turn still leaves room to call finish", async () => {
  const seen = newSeen();
  const dev = id("dev");
  makeVerifiedBuild(dev);
  const res = await runCodingLoop({
    ...baseQa(id("qa"), dev),
    maxTurns: 3,
    generate: scripted(
      [
        [call("read_file", { path: "app/server.js" })],
        [call("write_file", { path: "tests/a.test.js", content: "// SECRET-CONTENT" })],
        [call("run_sandbox", { command: 'node --test "tests/a.test.js"' })],
        [call("finish", { verdict: "pass", summary: "ok" })],
      ],
      seen
    ),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(24) })),
  });
  assert.equal(res.passed, true);
  assert.equal(res.turns, 4);
  const last = seen.responses[seen.responses.length - 1];
  assert.equal(last.turnsLeft, 3);
  assert.match(String(last.turnsLeftNote), /call finish now/);
  assert.deepEqual(res.trace, [
    "1. read_file app/server.js",
    "2. write_file tests/a.test.js",
    '3. run_sandbox node --test "tests/a.test.js" -> exit 0, 24 tests',
    "4. finish pass",
  ]);
});

test("QA: a failing run on the last turn can still be reported as a defect", async () => {
  const seen = newSeen();
  const dev = id("dev");
  makeVerifiedBuild(dev);
  let runs = 0;
  const res = await runCodingLoop({
    ...baseQa(id("qa"), dev),
    maxTurns: 2,
    generate: scripted(
      [
        [call("write_file", { path: "tests/a.test.js", content: "//" })],
        [call("run_sandbox", { command: 'node --test "tests/a.test.js"' })],
        [call("finish", { verdict: "fail", summary: "bad", defects: "1. broken" })],
      ],
      seen
    ),
    // the first run is the runtime's own replay of Dev's verification
    runSandbox: fakeSandbox(seen, () => (runs++ === 0 ? { exitCode: 0, out: TAP(3) } : { exitCode: 1, out: "# tests 2\n# pass 1\n# fail 1\n" })),
  });
  assert.equal(res.defect, true);
  assert.equal(res.failureKind, "defects_found");
});

test("grace turns are bounded and never pass a build by themselves", async () => {
  const seen = newSeen();
  const res = await runCodingLoop({
    ...baseDev(id("dev")),
    maxTurns: 2,
    generate: scripted([[call("run_sandbox", { command: "node --test" })]], seen), // never calls finish
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(2) })),
  });
  assert.equal(res.passed, false);
  assert.equal(res.failureKind, "max_turns");
  assert.equal(res.turns, 5);
});

test("no grace turns without a qualifying run; the model is warned before the limit", async () => {
  const seen = newSeen();
  const res = await runCodingLoop({
    ...baseDev(id("dev")),
    maxTurns: 7,
    generate: scripted([[call("list_files"), call("list_files")]], seen),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: "" })),
  });
  assert.equal(res.failureKind, "max_turns");
  assert.equal(res.turns, 7);
  // turn 1 has 6 left (no warning); turn 2 has 5 left, noted once, on the last result only
  assert.deepEqual(seen.responses.slice(0, 4).map((r) => r.turnsLeft), [undefined, undefined, undefined, 5]);
  assert.match(String(seen.responses[3].turnsLeftNote), /run your tests now/);
});

// ------------------------------------------------------------------------------------------------
// Specification, browser and memory between attempts
// ------------------------------------------------------------------------------------------------

const CHECKS = JSON.stringify({
  checks: [
    { req: "REQ-1", text: "Blank amount shows 'Required'", ui: true },
    { req: "REQ-2", text: "Amounts above 100 are rejected", ui: true },
  ],
  decisions: ["Use 'Required', not 'Missing'."],
});

/**
 * Answers the checklist requests and test reviews (`reviews` in order, then "no gaps"), and plays the
 * script. Keeps the first prompt of the tool loop.
 */
function withChecklist(turns: Part[][], seen: Seen, prompts: string[], reviews: string[] = []): GenerateFn {
  const play = scripted(turns, seen);
  return async (args) => {
    if (args.tools.length === 0) {
      const prompt = String(args.contents[0].parts[0].text);
      if (prompt.startsWith("You review acceptance tests")) return { parts: [say(reviews.shift() ?? '{"gaps":[]}')] };
      return { parts: [say(prompt.startsWith("Below are") ? '{"missing":[]}' : CHECKS)] };
    }
    if (args.contents.length === 1) prompts.push(String(args.contents[0].parts[0].text));
    return play(args);
  };
}

/** Sandbox with a browser: `out(run)` is the output, `opened(run)` the tests that opened the app. */
function browserSandbox(seen: Seen, run: (n: number) => { exitCode: number; out: string; opened?: string[] }) {
  let n = 0;
  return fakeSandbox(seen, ({ spec, workspaceDir }) => {
    if (spec.command.includes("probe.js")) return { exitCode: 0, out: 'QA_PROBE {"started":true,"html":true}\n' };
    if (!spec.command.includes("tests/")) return { exitCode: 0, out: TAP(3) }; // replay of Dev's run
    const r = run(++n);
    put(workspaceDir, ".factory/browser.jsonl", (r.opened ?? []).map((t) => JSON.stringify({ test: t })).join("\n"));
    return r;
  });
}

const RUN = call("run_sandbox", { command: 'node --test "tests/**/*.test.js"' });
const WRITE = call("write_file", { path: "tests/a.test.js", content: "// my acceptance test" });

function specBuild(): string {
  const dev = id("dev");
  makeVerifiedBuild(dev, { "public/index.html": "<html></html>", "app.test.js": "//" });
  saveSpec(dev, "- REQ-1 blank amount shows 'Required'\n- REQ-2 0 to 100 only");
  return dev;
}

test("Dev gets the full specification and the numbered checks", async () => {
  const seen = newSeen();
  const prompts: string[] = [];
  const dev = id("dev");
  saveSpec(dev, "- REQ-1 blank amount shows 'Required'\n- REQ-2 0 to 100 only");
  const res = await runCodingLoop({
    ...baseDev(dev),
    specTaskId: dev,
    generate: withChecklist([[RUN], [call("finish", { summary: "x" })]], seen, prompts),
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(1) })),
  });
  assert.equal(res.passed, true);
  assert.match(prompts[0], /REQ-2 0 to 100 only/);
  assert.match(prompts[0], /- AC-2 \(REQ-2\) \[screen\]: Amounts above 100 are rejected/);
  assert.match(prompts[0], /not 'Missing'/);
});

test("QA cannot pass until every check has a passing test that used the browser", async () => {
  const seen = newSeen();
  const dev = specBuild();
  const pass = call("finish", { verdict: "pass", summary: "ok" });
  const res = await runCodingLoop({
    ...baseQa(id("qa"), dev),
    specTaskId: dev,
    browserImage: async () => "browser-image",
    generate: withChecklist([[WRITE], [RUN], [pass], [RUN], [pass], [RUN], [pass]], seen, []),
    runSandbox: browserSandbox(seen, (n) => {
      if (n === 1) return { exitCode: 0, out: `${TAP(24)}ok 25 - AC-1 blank\n`, opened: ["AC-1 blank"] };
      const out = "ok 1 - AC-1 blank\nok 2 - AC-2 limit\n# tests 2\n";
      return { exitCode: 0, out, opened: n === 2 ? ["AC-1 blank"] : ["AC-1 blank", "AC-2 limit"] };
    }),
  });
  const refusals = seen.responses.filter((r) => typeof r.error === "string").map((r) => String(r.error));
  assert.match(refusals[0], /no passing test named after AC-2/);
  assert.match(refusals[1], /AC-2 must be tested on the running app in the browser/);
  assert.equal(res.passed, true);
  assert.match(res.summary, /2 of 2 passed, 2 of them in a browser/);
  assert.ok(seen.specs.slice(1).every((s) => s.spec.image === "browser-image"));
});

test("QA is asked once for all defects before a 'fail' goes back to Development", async () => {
  const seen = newSeen();
  const dev = specBuild();
  const fail = call("finish", { verdict: "fail", summary: "bad", defects: "AC-1: no message" });
  const res = await runCodingLoop({
    ...baseQa(id("qa"), dev),
    specTaskId: dev,
    browserImage: async () => "browser-image",
    generate: withChecklist([[WRITE], [RUN], [fail], [fail]], seen, []),
    runSandbox: browserSandbox(seen, () => ({ exitCode: 1, out: "not ok 1 - AC-1 blank\n# tests 1\n" })),
  });
  assert.match(lastError(seen), /AC-2 have no test yet/);
  assert.equal(res.defect, true);
});

test("QA: an app with a user interface is blocked, not passed, when the browser is unavailable", async () => {
  const seen = newSeen();
  const dev = specBuild();
  await assert.rejects(
    runCodingLoop({
      ...baseQa(id("qa"), dev),
      browserImage: async () => {
        throw new Error("no docker build");
      },
      generate: scripted([[WRITE]], seen),
      runSandbox: browserSandbox(seen, () => ({ exitCode: 0, out: TAP(1) })),
    }),
    (e: unknown) => e instanceof BrowserUnavailableError && /no docker build/.test(e.message)
  );
});

test("a new attempt starts with what the earlier one did, and forgets it after a result", async () => {
  const seen = newSeen();
  const prompts: string[] = [];
  const dev = specBuild();
  const qa = id("qa");
  const attempt = (turns: Part[][], maxTurns: number, out: string) =>
    runCodingLoop({
      ...baseQa(qa, dev),
      specTaskId: dev,
      browserImage: async () => "browser-image",
      maxTurns,
      generate: withChecklist(turns, seen, prompts),
      runSandbox: browserSandbox(seen, () => ({ exitCode: 0, out, opened: ["AC-1", "AC-2"] })),
    });
  const first = await attempt([[WRITE], [RUN]], 2, "ok 1 - AC-1 blank\n# tests 1\n");
  assert.equal(first.failureKind, "max_turns");
  const second = await attempt([[RUN], [call("finish", { verdict: "pass", summary: "ok" })]], 9, "ok 1 - AC-1\nok 2 - AC-2\n# tests 2\n");
  assert.equal(second.passed, true);
  await attempt([[RUN]], 1, "");

  assert.doesNotMatch(prompts[0], /Earlier attempts/);
  assert.match(prompts[1], /passed AC-1; failed none; without a test AC-2/);
  assert.match(prompts[1], /1\. write_file tests\/a\.test\.js/);
  assert.match(prompts[1], /\/\/ my acceptance test/);
  assert.doesNotMatch(prompts[2], /Earlier attempts/);
});

const GAP = JSON.stringify({ gaps: [{ id: "AC-2", missing: "also enter 101 and expect an error" }] });
const PASS = call("finish", { verdict: "pass", summary: `ok ${"long ".repeat(3000)}` });

function reviewedQa(seen: Seen, turns: Part[][], reviews: string[]) {
  const dev = specBuild();
  return runCodingLoop({
    ...baseQa(id("qa"), dev),
    specTaskId: dev,
    browserImage: async () => "browser-image",
    generate: withChecklist(turns, seen, [], reviews),
    runSandbox: browserSandbox(seen, () => ({ exitCode: 0, out: "ok 1 - AC-1\nok 2 - AC-2\n# tests 2\n", opened: ["AC-1", "AC-2"] })),
  });
}

test("QA: a test that covers only part of its check is sent back before a pass counts", async () => {
  const seen = newSeen();
  const res = await reviewedQa(seen, [[WRITE], [RUN], [PASS], [WRITE], [RUN], [PASS]], [GAP]);
  assert.match(String(seen.responses.find((r) => r.error)?.error), /AC-2: also enter 101/);
  assert.equal(res.passed, true);
  assert.equal(res.turns, 6);
  assert.doesNotMatch(res.summary, /only in part/);
});

test("QA: the test review cannot block forever; what stays open leads the report", async () => {
  const seen = newSeen();
  const res = await reviewedQa(seen, [[WRITE], [RUN], [PASS], [PASS], [PASS]], [GAP, GAP, GAP]);
  assert.equal(res.passed, true);
  assert.equal(res.turns, 5);
  // before the model's own (here very long) text, so a shortened report still shows it
  assert.match(res.summary.slice(0, 400), /^_Acceptance checks:_ 2 of 2 passed[\s\S]*only in part:\*\n- AC-2/);
});

test("QA: an unusable test review is reported, not hidden", async () => {
  const res = await reviewedQa(newSeen(), [[WRITE], [RUN], [PASS]], ["fine by me"]);
  assert.equal(res.passed, true);
  assert.match(res.summary, /tests were not double-checked/);
});

// ------------------------------------------------------------------------------------------------
// Changes to a deployed app
// ------------------------------------------------------------------------------------------------

const DB_APP = {
  "server.js": "// uses process.env.DATABASE_URL",
  "package.json": '{"scripts":{"start":"node server.js"}}',
  "factory.json": '{"services":["postgres"]}',
  "migrations/001_init.sql": "CREATE TABLE a();",
};

test("Dev change: starts from the deployed code, must change something and may not touch released migrations", async () => {
  const seen = newSeen();
  const baseId = id("dev");
  makeVerifiedBuild(baseId, DB_APP);
  const taskId = id("dev");
  saveApp(taskId, { appName: "kanban", baseTaskId: baseId });
  let firstPrompt = "";
  const model = scripted(
    [
      [call("run_sandbox", { command: "npm test" })],
      [call("finish", { summary: "nothing done" })],
      [call("write_file", { path: "migrations/001_init.sql", content: "CREATE TABLE a(b int);" })],
      [call("run_sandbox", { command: "npm test" })],
      [call("finish", { summary: "edited" })],
      [call("write_file", { path: "migrations/001_init.sql", content: DB_APP["migrations/001_init.sql"] })],
      [call("write_file", { path: "migrations/002_b.sql", content: "ALTER TABLE a ADD b int;" })],
      [call("run_sandbox", { command: "npm test" })],
      [call("finish", { summary: "done" })],
    ],
    seen
  );
  const res = await runCodingLoop({
    ...baseDev(taskId),
    specTaskId: taskId,
    requireDeployable: true,
    generate: async (p) => {
      firstPrompt ||= String(p.contents[0].parts[0].text);
      return model(p);
    },
    runSandbox: fakeSandbox(seen, () => ({ exitCode: 0, out: TAP(3) })),
  });
  assert.equal(res.passed, true);
  const refusals = seen.responses.filter((r) => r.error).map((r) => String(r.error));
  assert.equal(refusals.length, 2);
  assert.match(refusals[0], /identical to the deployed version/);
  assert.match(refusals[1], /migrations\/001_init\.sql was already applied/);
  assert.match(firstPrompt, /THIS IS A CHANGE TO A DEPLOYED APP[\s\S]*`kanban`/);
});

test("QA change: gets the old tests and the deployed version; an update that does not start goes back to Dev", async () => {
  const baseId = id("dev");
  makeVerifiedBuild(baseId, DB_APP);
  const devId = id("dev");
  makeVerifiedBuild(devId, { ...DB_APP, "migrations/002_b.sql": "ALTER TABLE a ADD b int;" });
  saveApp(devId, { appName: "kanban", baseTaskId: baseId });
  const previousTestsDir = path.join(TMP, "old-tests");
  put(previousTestsDir, "old.test.js", "// AC-1");

  const run = (probe: string, seen: Seen, qaId: string) =>
    runCodingLoop({
      ...baseQa(qaId, devId),
      specTaskId: devId,
      previousTestsDir,
      browserImage: async () => "browser",
      generate: scripted([[call("run_sandbox", { command: "node --test" })], [call("finish", { verdict: "pass", summary: "ok" })]], seen),
      runSandbox: fakeSandbox(seen, ({ spec }) => ({
        exitCode: 0,
        out: spec.command.includes("--update") ? probe : spec.command.includes("probe.js") ? 'QA_PROBE {"started":true,"html":false}' : TAP(3),
      })),
    });

  const ok = newSeen();
  const qaId = id("qa");
  assert.equal((await run('QA_PROBE {"started":true}', ok, qaId)).passed, true);
  const dir = workspaceDirFor("qa-testing", qaId);
  assert.ok(fs.existsSync(path.join(dir, "tests/old.test.js")));
  assert.ok(fs.existsSync(path.join(dir, "base/migrations/001_init.sql")));

  const broken = newSeen();
  const res = await run('QA_PROBE {"started":false,"previousStarted":true,"error":"column b contains null values"}', broken, id("qa"));
  assert.equal(res.defect, true);
  assert.equal(res.failureKind, "update_failed");
  assert.match(res.summary, /null values/);
  assert.equal(broken.tools.length, 0); // no model turn was needed
});
