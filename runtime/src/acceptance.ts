import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeId, workspacesRoot } from "./workspaces.js";

/**
 * Acceptance contract shared by Development and QA.
 *
 * The full specification is stored per Development ticket, outside every workspace. Before the first
 * Dev turn it is split into numbered checks (AC-1, AC-2, ...), one per rule. Dev builds against that
 * list, and QA can only pass when the runtime sees a passing test for each check in the output.
 */

export interface Check {
  id: string;
  /** Requirement this came from, e.g. "REQ-3" ("" when the specification has no ids). */
  req: string;
  text: string;
  /** Observable by a user in the interface, so it has to be tested in a browser. */
  ui: boolean;
}

export interface Checklist {
  specHash: string;
  checks: Check[];
  /** Contradictions in the specification and the reading Dev and QA both follow. */
  decisions: string[];
  /** The model's split was unusable, so there is one coarse check per requirement. */
  fallback?: boolean;
}

const MAX_CHECKS = 60;
export const MAX_SPEC_CHARS = 40_000;

// --- Specification store ---------------------------------------------------------------------

const specFile = (devTaskId: string, ext: string) => path.join(workspacesRoot(), "specs", `${safeId(devTaskId)}.${ext}`);

export function saveSpec(devTaskId: string, spec: string): void {
  const file = specFile(devTaskId, "md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, spec.trim() + "\n", "utf-8");
}

export function loadSpec(devTaskId: string | null | undefined): string | null {
  if (!devTaskId) return null;
  const file = specFile(devTaskId, "md");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : null;
}

/** Record what a human wrote in the Development thread, so no later run loses it. */
export function addHumanMessage(devTaskId: string, text: string): void {
  const spec = loadSpec(devTaskId);
  if (!spec) return saveSpec(devTaskId, text);
  const message = text.trim();
  if (!message || spec.trimEnd().endsWith(message)) return; // the queue retried the same job
  saveSpec(
    devTaskId,
    `${spec.trimEnd()}\n\n## Later message from the human in the Development thread\nIf this changes a requirement, it overrides the text above.\n\n${message}`
  );
}

/** The product specification without blocks meant for the runtime or for browser previews. */
export function specFromPmOutput(output: string): string {
  return output
    .replace(/```(?:handoffs|deploy-env|sandbox-exec)\s*[\s\S]*?```/gi, "")
    .replace(/```html\s*[\s\S]*?```/gi, "_(HTML prototype left out; the written requirements decide.)_")
    .trim();
}

export function specForPrompt(spec: string): string {
  if (spec.length <= MAX_SPEC_CHARS) return spec;
  return `${spec.slice(0, MAX_SPEC_CHARS)}\n\n[Specification cut off here: ${spec.length - MAX_SPEC_CHARS} more characters]`;
}

// --- Checklist -------------------------------------------------------------------------------

export const specHash = (spec: string) => crypto.createHash("sha256").update(spec).digest("hex");

const reqIds = (text: string) => [
  ...new Set([...text.matchAll(/\bREQ-(\d+)\b/gi)].map((m) => `REQ-${Number(m[1])}`)),
];

export function checklistPrompt(spec: string): string {
  return `Split the specification below into acceptance checks. Developers build against this list and testers must test every item, so a rule you leave out will not be tested.

Rules:
- One check per testable rule. Split sentences, bullets and tables that hold several rules: every limit, default value, error message, empty or invalid input, button, and effect of one control on another is its own check.
- Each check must be understandable alone: state the action and the exact expected result, quoting exact texts and values from the specification.
- Cover everything in the ticket's scope. If the ticket covers only part of the specification, leave out the rest. Do not invent requirements.
- Leave out goals and opinions that no test can decide.
- "ui" is true when a user would observe the result on a screen, also when it is a calculated value.
- When the specification contradicts itself, choose one reading (numbered requirements win over examples, wireframes and scenarios), write the check for that reading only, and add a line to "decisions".
- At most ${MAX_CHECKS} checks.

Reply with only this JSON:
{"checks":[{"req":"REQ-1","text":"...","ui":true}],"decisions":["The specification says both X and Y; use X."]}
Use "" for "req" when the specification has no requirement ids.

---
${specForPrompt(spec)}`;
}

/** Validates a model's split. Requirements in the specification that it skipped are returned. */
export function parseChecklist(reply: string, spec: string): { list: Checklist | null; missing: string[] } {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  let raw: { checks?: unknown; decisions?: unknown };
  try {
    raw = JSON.parse(reply.slice(start, end + 1)) as typeof raw;
  } catch {
    return { list: null, missing: [] };
  }
  const items = (Array.isArray(raw.checks) ? raw.checks : []) as Array<Partial<Check> | null>;
  const checks = items
    .filter((c) => typeof c?.text === "string" && c.text.trim())
    .slice(0, MAX_CHECKS)
    .map((c, i) => ({
      id: `AC-${i + 1}`,
      req: typeof c?.req === "string" ? c.req.trim() : "",
      text: String(c?.text).trim().replace(/\s+/g, " "),
      ui: c?.ui !== false,
    }));
  if (checks.length === 0) return { list: null, missing: [] };
  const covered = new Set(checks.flatMap((c) => reqIds(c.req)));
  const decisions = (Array.isArray(raw.decisions) ? raw.decisions : []).filter((d): d is string => typeof d === "string");
  return {
    list: { specHash: specHash(spec), checks, decisions },
    missing: reqIds(spec).filter((id) => !covered.has(id)),
  };
}

/** One check per requirement id, for when the model's split is unusable. */
export function fallbackChecklist(spec: string): Checklist {
  const checks = reqIds(spec)
    .slice(0, MAX_CHECKS)
    .map((req, i) => ({ id: `AC-${i + 1}`, req, text: `Everything ${req} states in the specification`, ui: true }));
  return { specHash: specHash(spec), checks, decisions: [], fallback: true };
}

/** Load the checklist for this specification, or create it with \`ask\` and store it. */
export async function ensureChecklist(p: {
  devTaskId: string;
  spec: string;
  ask: (prompt: string) => Promise<string>;
}): Promise<Checklist> {
  const file = specFile(p.devTaskId, "checks.json");
  if (fs.existsSync(file)) {
    try {
      const stored = JSON.parse(fs.readFileSync(file, "utf-8")) as Checklist;
      if (stored.specHash === specHash(p.spec) && Array.isArray(stored.checks)) return stored;
    } catch {
      // unreadable: create it again
    }
  }

  const prompt = checklistPrompt(p.spec);
  let best: Checklist | null = null;
  let missing: string[] = [];
  let hint = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = parseChecklist(await p.ask(prompt + hint), p.spec);
    if (res.list) {
      best = res.list;
      missing = res.missing;
      if (missing.length === 0) break;
      hint = `\n\n---\nYour previous list had no check for ${missing.join(", ")}. Reply with the complete list, or cover them now. If the ticket leaves one out of scope, that is fine.`;
    } else {
      hint = "\n\n---\nYour previous reply was not usable JSON. Reply with only the JSON object.";
    }
  }
  const list = best ?? fallbackChecklist(p.spec);
  if (best && missing.length > 0) {
    list.decisions.push(`No check covers ${missing.join(", ")}: treated as outside this ticket.`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list, null, 2), "utf-8");
  return list;
}

export function renderChecklist(list: Checklist): string {
  const lines = list.checks.map((c) => `- ${c.id}${c.req ? ` (${c.req})` : ""}${c.ui ? " [screen]" : ""}: ${c.text}`);
  const decisions = list.decisions.length
    ? `\n\nDecisions where the specification is unclear (Development and QA both follow these):\n${list.decisions.map((d) => `- ${d}`).join("\n")}`
    : "";
  return lines.join("\n") + decisions;
}

// --- Coverage: what the test output proves ---------------------------------------------------

const AC_RE = /(?<![a-z0-9])ac[-_ ]?(\d+)(?!\d)/gi;

export const checkIdsIn = (text: string): string[] => [...text.matchAll(AC_RE)].map((m) => `AC-${Number(m[1])}`);

export interface TestResults {
  passed: Set<string>;
  failed: Set<string>;
}

/**
 * Check ids named in passing and failing tests (node:test, Jest, Vitest, Mocha, pytest -v).
 * Skipped and todo tests count as neither. A check with any failing test counts as failed.
 */
export function readTestResults(output: string): TestResults {
  const passed = new Set<string>();
  const failed = new Set<string>();
  // eslint-disable-next-line no-control-regex
  for (const line of output.replace(/\u001b\[[0-9;]*m/g, "").split("\n")) {
    if (/(?<!\\)#\s*(?:SKIP|TODO)\b/i.test(line)) continue;
    const ids = checkIdsIn(line);
    if (ids.length === 0) continue;
    if (/^\s*(?:not ok\b|[✖✕×✗]|\d+\) )/.test(line) || /\bFAILED\b/.test(line)) ids.forEach((id) => failed.add(id));
    else if (/^\s*(?:ok\b|[✔✓√])/.test(line) || /\bPASSED\b/.test(line)) ids.forEach((id) => passed.add(id));
  }
  for (const id of failed) passed.delete(id);
  return { passed, failed };
}

/** Checks whose test opened the app through the qa-browser helper (it logs each test's name). */
export function readBrowserEvidence(log: string): Set<string> {
  const ids = new Set<string>();
  for (const line of log.split("\n").filter(Boolean)) {
    try {
      checkIdsIn(String((JSON.parse(line) as { test?: unknown }).test ?? "")).forEach((id) => ids.add(id));
    } catch {
      // incomplete line from a killed run
    }
  }
  return ids;
}

export interface Untested {
  id: string;
  reason: string;
}

/** What still stops QA from passing, given the latest run. */
export function coverageProblems(p: {
  checks: Check[];
  results: TestResults;
  browser: Set<string>;
  browserRequired: boolean;
  untested: Untested[];
}): string[] {
  const problems: string[] = [];
  const excused = new Set(p.untested.filter((u) => u.reason.trim()).map((u) => u.id));
  // Honest gaps are allowed and reported to humans, but not as a way around testing.
  const allowed = Math.max(1, Math.floor(p.checks.length * 0.2));
  const used = p.checks.filter((c) => excused.has(c.id)).length;
  if (used > allowed) problems.push(`at most ${allowed} of ${p.checks.length} checks may be left untested, not ${used}`);

  const open = p.checks.filter((c) => !excused.has(c.id));
  const missing = open.filter((c) => !p.results.passed.has(c.id));
  if (missing.length > 0) {
    problems.push(
      `the latest run has no passing test named after ${missing.map((c) => c.id).join(", ")} (put the id in the test name, and run all test files together)`
    );
  }
  const notOpened = p.browserRequired
    ? open.filter((c) => c.ui && p.results.passed.has(c.id) && !p.browser.has(c.id))
    : [];
  if (notOpened.length > 0) {
    problems.push(
      `${notOpened.map((c) => c.id).join(", ")} must be tested on the running app in the browser, with openApp(t) from "qa-browser"`
    );
  }
  return problems;
}
