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
  /** Taken over from the deployed version and tested again, so a change cannot break it unnoticed. */
  carried?: boolean;
}

export interface Checklist {
  specHash: string;
  checks: Check[];
  /** Contradictions in the specification and the reading Dev and QA both follow. */
  decisions: string[];
  /** The model's split was unusable, so there is one coarse check per requirement. */
  fallback?: boolean;
  /** Checks of the deployed version that this change replaces. */
  retired?: Check[];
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

/** The app a Development task builds, and for a change the build it starts from. */
export interface AppRecord {
  appName: string;
  baseTaskId?: string;
}

export function saveApp(devTaskId: string, app: AppRecord): void {
  const file = specFile(devTaskId, "app.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(app), "utf-8");
}

export function loadApp(devTaskId: string | null | undefined): AppRecord | null {
  if (!devTaskId) return null;
  const file = specFile(devTaskId, "app.json");
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf-8")) as AppRecord) : null;
}

/** The record of a task that changes a deployed app; null for a first version. */
export function loadChange(devTaskId: string | null | undefined): Required<AppRecord> | null {
  const app = loadApp(devTaskId);
  return app?.baseTaskId ? { appName: app.appName, baseTaskId: app.baseTaskId } : null;
}

export function storedAppNames(): string[] {
  const dir = path.join(workspacesRoot(), "specs");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".app.json"))
    .map((f) => (JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8")) as AppRecord).appName);
}

/** This build and the versions it was built on, newest first. */
export function lineage(devTaskId: string): string[] {
  const ids: string[] = [];
  for (let id: string | undefined = devTaskId; id && !ids.includes(id); id = loadChange(id)?.baseTaskId) ids.push(id);
  return ids;
}

/** The specification of a build, including those of the versions it changes, newest first. */
export function loadFullSpec(devTaskId: string | null | undefined): string | null {
  if (!devTaskId) return null;
  const specs = lineage(devTaskId)
    .map((id) => loadSpec(id)?.trim())
    .filter((s): s is string => Boolean(s));
  if (specs.length === 0) return null;
  return `${specs.join(
    "\n\n# Specification of the version before this change\nStill valid, except where a change above says otherwise.\n\n"
  )}\n`;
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

export function specForPrompt(spec: string, max = MAX_SPEC_CHARS): string {
  if (spec.length <= max) return spec;
  return `${spec.slice(0, max)}\n\n[Specification cut off here: ${spec.length - max} more characters]`;
}

// --- Checklist -------------------------------------------------------------------------------

export const specHash = (spec: string) => crypto.createHash("sha256").update(spec).digest("hex");

const reqIds = (text: string) => [
  ...new Set([...text.matchAll(/\bREQ-(\d+)\b/gi)].map((m) => `REQ-${Number(m[1])}`)),
];

const RULES_FOR_CHECKS = `- One check per testable rule. Split sentences, bullets and tables that hold several rules: every limit, default value, error message, empty or invalid input, button, and effect of one control on another is its own check.
- Each check must be understandable alone: state the action and the exact expected result, quoting exact texts and values from the specification.
- Leave out statements that no test can decide, such as opinions.
- Leave out how the app is packaged or hosted (Docker, Docker Compose, volumes, ports, cloud services): the runtime deploys every app its own way. Keep the behaviour behind it, for example "data is still there after a restart".
- "ui" is true when a user would observe the result on a screen, also when it is a calculated value.`;

export function checklistPrompt(spec: string): string {
  return `Split the specification below into acceptance checks. Developers build against this list and testers must test every item, so a rule you leave out will not be tested.

Rules:
${RULES_FOR_CHECKS}
- Read every section, not only the numbered requirements. Goals, success metrics, scenarios, tables and notes often contain testable rules too (a size, a visual cue, a limit), and each of those needs a check.
- Cover everything in the ticket's scope. If the ticket covers only part of the specification, leave out the rest. Do not invent requirements.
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
  const raw = parseJsonObject(reply);
  const checks = toChecks(raw?.checks);
  if (!raw || checks.length === 0) return { list: null, missing: [] };
  const decisions = (Array.isArray(raw.decisions) ? raw.decisions : []).filter((d): d is string => typeof d === "string");
  return {
    list: { specHash: specHash(spec), checks, decisions },
    missing: uncoveredReqs(spec, checks),
  };
}

/** Second look at the list: rules are easily missed outside the numbered requirements. */
export function reviewPrompt(spec: string, list: Checklist, uncovered: string[]): string {
  return `Below are a specification and the acceptance checks someone derived from it. Go through the specification section by section, including goals, success metrics, scenarios and notes, and find testable rules in the ticket's scope that no check covers.
${uncovered.length ? `\nNo check refers to ${uncovered.join(", ")}. Add checks for them unless the ticket leaves them out of scope.\n` : ""}
Rules: one check per missing rule, understandable alone, with the action and the exact expected result. Do not repeat or reword existing checks, do not invent requirements, and respect the decisions listed. "ui" is true when a user would observe the result on a screen.

Reply with only this JSON (an empty list when nothing is missing):
{"missing":[{"req":"REQ-1","text":"...","ui":true}]}

---
## Existing checks
${renderChecklist(list)}

---
${specForPrompt(spec)}`;
}

/** The JSON object in a model's reply, or null. */
function parseJsonObject(reply: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1)) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Number usable checks from AC-<first> on. */
function toChecks(raw: unknown, first = 1, limit = MAX_CHECKS - first + 1): Check[] {
  return ((Array.isArray(raw) ? raw : []) as Array<Partial<Check> | null>)
    .filter((c) => typeof c?.text === "string" && c.text.trim())
    .slice(0, Math.max(0, limit))
    .map((c, i) => ({
      id: `AC-${first + i}`,
      req: typeof c?.req === "string" ? c.req.trim() : "",
      text: String(c?.text).trim().replace(/\s+/g, " "),
      ui: c?.ui !== false,
    }));
}

const uncoveredReqs = (spec: string, checks: Check[]): string[] => {
  const covered = new Set(checks.flatMap((c) => reqIds(c.req)));
  return reqIds(spec).filter((id) => !covered.has(id));
};

/** One check per requirement id, for when the model's split is unusable. */
export function fallbackChecklist(spec: string): Checklist {
  const checks = reqIds(spec)
    .slice(0, MAX_CHECKS)
    .map((req, i) => ({ id: `AC-${i + 1}`, req, text: `Everything ${req} states in the specification`, ui: true }));
  return { specHash: specHash(spec), checks, decisions: [], fallback: true };
}

export function storedChecklist(devTaskId: string): Checklist | null {
  try {
    const list = JSON.parse(fs.readFileSync(specFile(devTaskId, "checks.json"), "utf-8")) as Checklist;
    return Array.isArray(list.checks) ? list : null;
  } catch {
    return null; // missing or unreadable
  }
}

// --- Changes to a deployed app ---------------------------------------------------------------

export const UPGRADE_CHECK =
  "Records saved with the previous version, including some with every field filled in and some with the optional fields empty, are unchanged after the update to this version, are shown, and can be edited and saved";

export function changePrompt(change: string, before: Checklist): string {
  return `An app is in use, and the change request below will be made to it. "Existing checks" is everything testers verify on the version in use. Write the acceptance checks for the change, and say which existing checks it makes wrong. Developers build against the result and testers must test every item.

Rules:
${RULES_FOR_CHECKS}
- Write checks only for what the change request adds or alters. Existing checks that are not retired are tested again as they are, so do not repeat them.
- Retire an existing check when a correct implementation of the change would no longer pass it. When only a part of it changes, retire it and write its complete new version. Never retire a check just because it is related.
- When the change request is unclear, choose the reading that changes the least and add a line to "decisions".
- At most ${MAX_CHECKS} new checks.

Reply with only this JSON:
{"checks":[{"req":"REQ-7","text":"...","ui":true}],"retired":["AC-3"],"decisions":["..."]}

---
## Existing checks
${renderChecklist(before)}

---
## Change request
${specForPrompt(change)}`;
}

export function changeReviewPrompt(change: string, list: Checklist): string {
  return `An app is in use and will be changed. Below are the change request and the acceptance checks for the new version: those marked (existing) come from the version in use, the others were written for the change. Look for two mistakes:
- A testable rule in the change request that no check covers. Write the missing check, understandable alone, with the action and the exact expected result. Do not invent requirements.
- An (existing) check that a correct implementation of the change can no longer pass. List its id under "retired", and add its corrected version to "missing" if part of it still applies.

Reply with only this JSON (empty lists when nothing is wrong):
{"missing":[{"req":"REQ-7","text":"...","ui":true}],"retired":["AC-3"]}

---
## Checks
${renderChecklist(list)}

---
## Change request
${specForPrompt(change)}`;
}

/** The previous version's checks that still hold, with their ids, plus new ones for the change. */
async function changeChecklist(p: {
  change: string;
  before: Checklist;
  hash: string;
  upgrade: boolean;
  ask: (prompt: string) => Promise<string>;
}): Promise<Checklist> {
  const prompt = changePrompt(p.change, p.before);
  let raw = parseJsonObject(await p.ask(prompt));
  if (toChecks(raw?.checks).length === 0) {
    raw = parseJsonObject(
      await p.ask(`${prompt}\n\n---\nYour previous reply was not usable JSON with at least one check. Reply with only the JSON object.`)
    );
  }
  // Ids are never used twice: a leftover test must not count for another check
  let next = 1 + Math.max(0, ...[...p.before.checks, ...(p.before.retired ?? [])].map((c) => Number(c.id.slice(3))));
  const added = toChecks(raw?.checks, next, MAX_CHECKS);
  const fallback = added.length === 0;
  if (fallback) added.push({ id: `AC-${next}`, req: "", text: "Everything the change request states", ui: true });
  next += added.length;

  const retired: Check[] = [];
  let checks: Check[] = [...p.before.checks.map((c) => ({ ...c, carried: true })), ...added];
  const retire = (ids: unknown) => {
    const wrong = new Set((Array.isArray(ids) ? ids : []).flatMap((id) => checkIdsIn(String(id))));
    const gone = (c: Check) => c.carried === true && c.text !== UPGRADE_CHECK && wrong.has(c.id);
    retired.push(...checks.filter(gone));
    checks = checks.filter((c) => !gone(c));
  };
  const decisions = [
    ...p.before.decisions,
    ...(Array.isArray(raw?.decisions) ? raw.decisions : []).filter((d): d is string => typeof d === "string"),
  ];
  if (!fallback) {
    retire(raw?.retired);
    const review = parseJsonObject(
      await p.ask(changeReviewPrompt(p.change, { specHash: p.hash, checks, decisions }))
    );
    retire(review?.retired);
    const missing = toChecks(review?.missing, next, MAX_CHECKS - added.length);
    checks.push(...missing);
    next += missing.length;
  }
  if (p.upgrade && !checks.some((c) => c.text === UPGRADE_CHECK)) {
    checks.push({ id: `AC-${next}`, req: "", text: UPGRADE_CHECK, ui: false });
  }
  return { specHash: p.hash, checks, decisions, retired, ...(fallback ? { fallback } : {}) };
}

/** Load the checklist for this specification, or create it with `ask` and store it. */
export async function ensureChecklist(p: {
  devTaskId: string;
  spec: string;
  /** A change to an app whose stored data has to survive the update. */
  upgrade?: boolean;
  ask: (prompt: string) => Promise<string>;
}): Promise<Checklist> {
  const hash = specHash(p.spec);
  const stored = storedChecklist(p.devTaskId);
  if (stored?.specHash === hash) return stored;

  const change = loadChange(p.devTaskId);
  const before = change ? storedChecklist(change.baseTaskId) : null;
  const list = before?.checks.length
    ? await changeChecklist({
        change: loadSpec(p.devTaskId) ?? p.spec,
        before,
        hash,
        upgrade: p.upgrade === true,
        ask: p.ask,
      })
    : await firstChecklist(p);
  const file = specFile(p.devTaskId, "checks.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list, null, 2), "utf-8");
  return list;
}

async function firstChecklist(p: { spec: string; ask: (prompt: string) => Promise<string> }): Promise<Checklist> {
  const prompt = checklistPrompt(p.spec);
  const first =
    parseChecklist(await p.ask(prompt), p.spec).list ??
    parseChecklist(await p.ask(`${prompt}\n\n---\nYour previous reply was not usable JSON. Reply with only the JSON object.`), p.spec).list;
  const list = first ?? fallbackChecklist(p.spec);
  if (first) {
    const review = parseJsonObject(await p.ask(reviewPrompt(p.spec, list, uncoveredReqs(p.spec, list.checks))));
    list.checks.push(...toChecks(review?.missing, list.checks.length + 1));
    const missing = uncoveredReqs(p.spec, list.checks);
    if (missing.length > 0) list.decisions.push(`No check covers ${missing.join(", ")}: treated as outside this ticket.`);
  }
  return list;
}

export function renderChecklist(list: Checklist): string {
  const lines = list.checks.map((c) => `- ${c.id}${c.req ? ` (${c.req})` : ""}${c.ui ? " [screen]" : ""}${c.carried ? " (existing)" : ""}: ${c.text}`);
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

export function testReviewPrompt(checks: Check[], tests: string): string {
  return `You review acceptance tests before a release. For every check below, compare the test that carries its id with the full text of the check. Report a check when its test could pass although the app breaks part of that check, for example:
- the check names several values, limits, messages or fields and the test covers only some of them;
- the test looks only at whether something is present, while the check states how it behaves;
- the test asserts nothing relevant, or asserts something looser than the exact result in the check.
Do not report style, duplicated code, or anything the check does not state.

Reply with only this JSON (an empty list when every test covers its check):
{"gaps":[{"id":"AC-1","missing":"what the test must additionally do and assert"}]}

## Checks
${checks.map((c) => `- ${c.id}: ${c.text}`).join("\n")}

## Tests
${tests}`;
}

export interface TestGap {
  id: string;
  missing: string;
}

/** Gaps the test review reported for these checks; null when the reply is unusable. */
export function parseTestReview(reply: string, checks: Check[]): TestGap[] | null {
  const raw = parseJsonObject(reply);
  if (!Array.isArray(raw?.gaps)) return null;
  const known = new Set(checks.map((c) => c.id));
  return (raw.gaps as Array<Partial<TestGap> | null>)
    .map((g) => ({ id: checkIdsIn(String(g?.id ?? ""))[0] ?? "", missing: String(g?.missing ?? "").trim() }))
    .filter((g) => known.has(g.id) && g.missing);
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
