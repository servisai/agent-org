import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  addHumanMessage,
  Check,
  coverageProblems,
  ensureChecklist,
  loadSpec,
  parseChecklist,
  parseTestReview,
  readBrowserEvidence,
  readTestResults,
  saveSpec,
  specFromPmOutput,
} from "./acceptance.js";

process.env.WORKSPACES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "agentorg-acc-"));

const reply = (checks: Array<Partial<Check>>, decisions: string[] = []) => JSON.stringify({ checks, decisions });

test("the PM's full requirements survive; runtime blocks and the HTML prototype do not", () => {
  const f = "```";
  const spec = specFromPmOutput(
    `# PRD\n- REQ-1 blank shows "Required"\n${f}text\n[ box ]\n${f}\n${f}html\n<b>proto</b>\n${f}\n${f}handoffs\n[{"department":"development"}]\n${f}`
  );
  assert.match(spec, /REQ-1 blank shows "Required"/);
  assert.match(spec, /\[ box \]/);
  assert.doesNotMatch(spec, /proto<|"department"/);
});

test("human messages are added to the stored specification once, and start one when there is none", () => {
  addHumanMessage("direct-1", "Build a clock");
  assert.equal(loadSpec("direct-1"), "Build a clock\n");
  addHumanMessage("direct-1", "Use 24 hours");
  addHumanMessage("direct-1", "Use 24 hours"); // the queue retried the job
  const spec = loadSpec("direct-1") ?? "";
  assert.match(spec, /^Build a clock/);
  assert.equal(spec.match(/Use 24 hours/g)?.length, 1);
});

test("parseChecklist numbers the checks and reports requirements without one", () => {
  const { list, missing } = parseChecklist(
    "```json\n" + reply([{ req: "REQ-1", text: "a", ui: false }, { req: "REQ-1", text: "b" }, { text: " " }]) + "\n```",
    "REQ-1 and REQ-2"
  );
  assert.deepEqual(list?.checks.map((c) => [c.id, c.ui]), [["AC-1", false], ["AC-2", true]]);
  assert.deepEqual(missing, ["REQ-2"]);
  assert.equal(parseChecklist("sorry", "REQ-1").list, null);
});

test("a second look adds missed rules, and the list is reused until the specification changes", async () => {
  const spec = "## Goals\nShow a hint when cents are rounded.\n## Requirements\nREQ-1 x\nREQ-2 y";
  const prompts: string[] = [];
  const ask = async (p: string) => {
    prompts.push(p);
    return prompts.length % 2 === 1
      ? reply([{ req: "REQ-1", text: "a" }])
      : JSON.stringify({ missing: [{ req: "", text: "A hint appears when cents are rounded" }] });
  };
  const first = await ensureChecklist({ devTaskId: "d1", spec, ask });
  assert.deepEqual(first.checks.map((c) => c.id), ["AC-1", "AC-2"]);
  assert.match(first.checks[1].text, /hint appears/);
  assert.match(prompts[1], /No check refers to REQ-2/);
  assert.match(first.decisions.join(), /No check covers REQ-2/); // still open after the second look, so say so
  assert.deepEqual(await ensureChecklist({ devTaskId: "d1", spec, ask }), first);
  assert.equal(prompts.length, 2);
  await ensureChecklist({ devTaskId: "d1", spec: `${spec} changed`, ask });
  assert.equal(prompts.length, 4);
});

test("an unusable second look keeps the first list", async () => {
  const replies = ["no json", reply([{ req: "REQ-1", text: "a" }]), "nothing"];
  const list = await ensureChecklist({ devTaskId: "d3", spec: "REQ-1 x", ask: async () => String(replies.shift()) });
  assert.equal(list.checks.length, 1);
  assert.equal(list.fallback, undefined);
});

test("parseTestReview keeps gaps for known checks only", () => {
  const checks: Check[] = [{ id: "AC-1", req: "", text: "t", ui: true }];
  const gaps = JSON.stringify({ gaps: [{ id: "ac-1", missing: "try 101" }, { id: "AC-9", missing: "x" }, { id: "AC-1", missing: "" }, null] });
  assert.deepEqual(parseTestReview(gaps, checks), [{ id: "AC-1", missing: "try 101" }]);
  assert.deepEqual(parseTestReview('{"gaps":[]}', checks), []);
  assert.equal(parseTestReview("looks good", checks), null);
});

test("an unusable reply falls back to one check per requirement", async () => {
  const list = await ensureChecklist({ devTaskId: "d2", spec: "REQ-1 x, REQ-3 y", ask: async () => "no" });
  assert.equal(list.fallback, true);
  assert.deepEqual(list.checks.map((c) => c.req), ["REQ-1", "REQ-3"]);
});

test("readTestResults understands TAP, spec, Vitest/Jest and pytest output, and ignores skipped tests", () => {
  const r = readTestResults(
    [
      "# Subtest: AC-9 only announced",
      "    ok 1 - AC-1 nested",
      "not ok 2 - AC-2 broken",
      "ok 3 - AC-3 later # SKIP",
      "ok 4 - AC-12 to\\#do label",
      "✔ AC-4 spec (1.2ms)",
      "✖ AC-5 spec (1.2ms)",
      "  \u001b[32m✓\u001b[39m AC-6 jest",
      "tests/test_a.py::test_ac_7_blank PASSED",
      "tests/test_a.py::test_ac_8 FAILED",
      "ok 5 - AC-2 same check, other test",
      "ok 6 - mac-10 is not a check",
    ].join("\n")
  );
  assert.deepEqual([...r.passed].sort(), ["AC-1", "AC-12", "AC-4", "AC-6", "AC-7"]);
  assert.deepEqual([...r.failed].sort(), ["AC-2", "AC-5", "AC-8"]);
});

test("coverage: every check needs a passing test, screen checks need the browser, gaps are limited", () => {
  const checks: Check[] = Array.from({ length: 5 }, (_, i) => ({ id: `AC-${i + 1}`, req: "", text: "t", ui: i !== 4 }));
  const passed = (...ids: string[]) => ({ passed: new Set(ids), failed: new Set<string>() });
  const all = passed("AC-1", "AC-2", "AC-3", "AC-4", "AC-5");
  const browser = readBrowserEvidence('{"test":"AC-1 a"}\n{"test":"page > AC-2 b"}\n{"test":"AC-3 & AC-4"}\n{"te');
  const base = { checks, browser, browserRequired: true, untested: [] };

  assert.deepEqual(coverageProblems({ ...base, results: all }), []); // AC-5 is not on screen
  assert.match(coverageProblems({ ...base, results: passed("AC-1", "AC-2", "AC-3") })[0], /AC-4, AC-5/);
  assert.match(coverageProblems({ ...base, results: all, browser: new Set(["AC-1"]) })[0], /AC-2, AC-3, AC-4 must be tested/);
  assert.deepEqual(coverageProblems({ ...base, results: all, browser: new Set(), browserRequired: false }), []);
  const gap = (id: string, reason = "needs email") => ({ id, reason });
  const four = passed("AC-1", "AC-2", "AC-3", "AC-4");
  assert.deepEqual(coverageProblems({ ...base, results: four, untested: [gap("AC-5")] }), []);
  assert.match(coverageProblems({ ...base, results: four, untested: [gap("AC-5", " ")] })[0], /AC-5/);
  assert.match(coverageProblems({ ...base, results: four, untested: [gap("AC-5"), gap("AC-4")] })[0], /at most 1 of 5/);
});
