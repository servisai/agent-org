import { FunctionDeclaration, Type } from "@google/genai";
import { UnrecoverableError } from "bullmq";
import fs from "node:fs";
import path from "node:path";
import {
  Checklist,
  coverageProblems,
  ensureChecklist,
  loadChange,
  loadFullSpec,
  parseTestReview,
  readBrowserEvidence,
  readTestResults,
  renderChecklist,
  specForPrompt,
  TestGap,
  testReviewPrompt,
  TestResults,
  Untested,
} from "./acceptance.js";
import { editText, readPart, searchFiles } from "./fileTools.js";
import { GenerateParams, generateWithRetry } from "./llm.js";
import { billedTokens, TokenUsage } from "./pricing.js";
import { readServices, SERVICES_FILE } from "./services.js";
import { runInDockerSandbox, SandboxResult, SandboxSpec } from "./sandbox.js";
import {
  BASE_DIR,
  BuildIntegrityError,
  changedMigrations,
  collectSnapshot,
  copyWorkspace,
  countTestsExecuted,
  deployabilityProblems,
  hashTree,
  looksLikeTestRunner,
  readVerification,
  RESERVED_DIR,
  runnerFailedToLoad,
  resolveInside,
  resolveSourceWorkspace,
  startFromBuild,
  VerificationRecord,
  walkFiles,
  workspaceDirFor,
  writeVerification,
} from "./workspaces.js";

/**
 * Multi-turn tool loop for the Development and QA departments.
 *
 * Design rule: the model proposes, the runtime decides. A run only counts as verification when
 *   - the command is a recognisable test runner,
 *   - it exited 0,
 *   - it actually executed at least `minTests` tests,
 *   - and nothing was written since it ran.
 * Dev's passing run is recorded by the runtime (.factory/verify.json). QA's runtime replays that
 * exact command on a clean copy of the verified tree before the QA model does anything, mounts the
 * build read-only, lets QA write only under tests/, and re-hashes the build at the end.
 * With a stored specification, Dev and QA work from the same numbered checks (acceptance.ts), and QA
 * passes only when each check has a passing test, in a real browser for whatever a user sees.
 */

type Part = Record<string, unknown>;
export interface Content {
  role: "user" | "model";
  parts: Part[];
}
export interface LoopResponse {
  parts: Part[];
  usage?: TokenUsage;
  /** Why the model stopped; the only diagnostic when `parts` is empty. */
  finishReason?: string;
}
export type GenerateFn = (args: {
  model: string;
  contents: Content[];
  tools: FunctionDeclaration[];
}) => Promise<LoopResponse>;

const defaultGenerate: GenerateFn = async ({ model, contents, tools }) => {
  const resp = await generateWithRetry({
    model,
    contents: contents as unknown as GenerateParams["contents"],
    config: tools.length ? { tools: [{ functionDeclarations: tools }] } : {},
  });
  return {
    parts: (resp.candidates?.[0]?.content?.parts ?? []) as Part[],
    usage: resp.usageMetadata,
    finishReason: resp.candidates?.[0]?.finishReason ?? resp.promptFeedback?.blockReason,
  };
};

// --- Tool declarations -----------------------------------------------------------------------

const listFiles: FunctionDeclaration = {
  name: "list_files",
  description:
    "List files in the workspace (node_modules, .git and runtime folders are hidden). QA: the build under test is under 'app'.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      subdir: { type: Type.STRING, description: "Relative directory, default '.'" },
    },
  },
};
const readFile: FunctionDeclaration = {
  name: "read_file",
  description:
    "Read a text file from the workspace. A long file comes in parts: the answer then says which lines you got and where to continue.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      path: { type: Type.STRING, description: "Relative path, e.g. 'server.js' or 'app/server.js'" },
      from_line: { type: Type.INTEGER, description: "First line to read, default 1" },
    },
    required: ["path"],
  },
};
const searchFilesDecl: FunctionDeclaration = {
  name: "search_files",
  description: "Find where a text occurs in the workspace (plain text, any case). Returns path:line: text.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      query: { type: Type.STRING, description: "Text to look for, e.g. a function name, route or element id" },
      subdir: { type: Type.STRING, description: "Relative directory, default '.'" },
    },
    required: ["query"],
  },
};
const editFile: FunctionDeclaration = {
  name: "edit_file",
  description:
    "Change part of an existing file by replacing exact text. Any edit invalidates earlier test runs: re-run before finishing.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      path: { type: Type.STRING, description: "Relative path inside the workspace" },
      old_text: { type: Type.STRING, description: "Text to replace, copied exactly, with enough context to occur only once" },
      new_text: { type: Type.STRING, description: "Replacement" },
      replace_all: { type: Type.BOOLEAN, description: "Replace every occurrence, default false" },
    },
    required: ["path", "old_text", "new_text"],
  },
};
const writeFile: FunctionDeclaration = {
  name: "write_file",
  description: "Create or overwrite a file. Any write invalidates earlier test runs: re-run before finishing.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      path: { type: Type.STRING, description: "Relative path inside the workspace" },
      content: { type: Type.STRING, description: "Full file contents" },
    },
    required: ["path", "content"],
  },
};
const runSandboxDecl: FunctionDeclaration = {
  name: "run_sandbox",
  description:
    "Run a shell command in the isolated Docker sandbox. NO network. Use a real test runner (e.g. `node --test`, `npm test`, `pytest`) so the runtime can count executed tests.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      command: { type: Type.STRING, description: "Shell command" },
      workdir: { type: Type.STRING, description: "Directory relative to the workspace root (default '.')" },
      image: {
        type: Type.STRING,
        description: "node:22-alpine (default), python:3.12-alpine, alpine:3.20 or ubuntu:24.04",
      },
    },
    required: ["command"],
  },
};
const installDeps: FunctionDeclaration = {
  name: "install_dependencies",
  description:
    "Install npm packages from package.json into the workspace (`npm ci`/`npm install --ignore-scripts`, network enabled for this step only). Takes no arguments; you cannot change the command.",
  parameters: { type: Type.OBJECT, properties: {} },
};
const finishDev: FunctionDeclaration = {
  name: "finish",
  description:
    "Finish ONLY when the latest run_sandbox was a recognised test runner, exited 0, executed tests, and no file changed since. The runtime checks this and records the run for QA.",
  parameters: {
    type: Type.OBJECT,
    properties: { summary: { type: Type.STRING, description: "Concise Markdown summary: architecture, endpoints, how to run" } },
    required: ["summary"],
  },
};
const finishQa: FunctionDeclaration = {
  name: "finish",
  description:
    "Report the verdict. 'pass' needs a passing test-backed run of YOUR tests (under tests/) after your last write. 'fail' needs a failing test-backed run as evidence and a list of defects.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      verdict: { type: Type.STRING, description: "'pass' or 'fail'" },
      summary: { type: Type.STRING, description: "Concise Markdown report mapped to the requirements" },
      defects: {
        type: Type.STRING,
        description: "For 'fail': each defect with its check id, reproduction steps, expected vs actual",
      },
      untested: {
        type: Type.ARRAY,
        description:
          "Acceptance checks you could not test, with the reason. Shown to the humans who approve the release. Only for checks that really cannot be tested here.",
        items: {
          type: Type.OBJECT,
          properties: {
            id: { type: Type.STRING, description: "Check id, e.g. AC-4" },
            reason: { type: Type.STRING, description: "Why it cannot be tested" },
          },
          required: ["id", "reason"],
        },
      },
    },
    required: ["verdict", "summary"],
  },
};

const fileTools = [listFiles, searchFilesDecl, readFile, writeFile, editFile];

export function toolsFor(department: "development" | "qa-testing", allowInstall: boolean): FunctionDeclaration[] {
  if (department === "qa-testing") return [...fileTools, runSandboxDecl, finishQa];
  return allowInstall
    ? [...fileTools, installDeps, runSandboxDecl, finishDev]
    : [...fileTools, runSandboxDecl, finishDev];
}

const DEV_PROTOCOL = `## TOOL PROTOCOL (Development)
You work in a private workspace through tools. Never paste source code into chat; create it with write_file.
1. Briefly plan, then write the application AND automated tests. Tests must exercise real behaviour (responses, state changes, validation errors), not just assert true.
2. Only install_dependencies has network access. Prefer dependency-free Node (built-in http, node:test) unless a package is clearly needed. If you need packages, write package.json first, then call install_dependencies.
3. Verify with run_sandbox using a recognised test runner, e.g. \`node --test\` or \`npm test\` (do not pass a directory to \`node --test\`; Node 22 rejects it). Commands that run no tests (echo, true, ls) never count.
4. Call finish only after the latest run exited 0 with tests executed and no file changed since. The runtime records that exact run, and QA replays it on a clean copy of this tree.
5. The build must be deployable. The runtime starts it with \`npm start\` in a container and sets the PORT environment variable. So the workspace root needs a package.json with a \`start\` script, even without dependencies (or a Dockerfile for other stacks), and the app must listen on \`process.env.PORT\` on all interfaces, not only localhost. Do not write Docker Compose files, even if the ticket asks for one: the runtime always deploys with its own, which provides the port and the database.
Your turns are limited: when you need several files, request them all in one turn with parallel read_file calls.
Keep the code easy to change: split it into modules with one purpose each, preferably under 400 lines, instead of one large file. In an existing build, find the place with search_files and change it with edit_file; use write_file for new files.
6. Data that must outlive the process belongs in a database, never in memory or files: files are lost with every deployment. When the task needs stored data, use PostgreSQL:
   - Declare it with ${SERVICES_FILE} in the workspace root: {"services": ["postgres"]}. The runtime then sets DATABASE_URL (PostgreSQL 16, database owner) in the sandbox, in QA and in the deployment. Do not install or mock a database, and do not hard-code or default the address.
   - Use the \`pg\` package with parameterised queries, transactions for changes that belong together, and constraints (NOT NULL, UNIQUE, CHECK, foreign keys) in the schema. ORMs that download an engine cannot be installed.
   - The database starts empty in each run_sandbox call and keeps its data between deployments. So put the schema in numbered files such as migrations/001_init.sql, and apply the missing ones in \`npm start\`, before listening: each in a transaction, recorded in a table, under an advisory lock. Never edit a migration that has been released, and never drop user data; add a new one.
   - Test against the real database. Test files run in parallel on one database, so give each its own schema or run them with \`node --test --test-concurrency=1\`.
You cannot create or edit .factory/, node_modules/ or .git/.`;

const QA_PROTOCOL = `## TOOL PROTOCOL (QA)
The build under test is mounted READ-ONLY at /workspace/app (also visible as 'app/' via list_files/read_file). Do not try to change it.
The runtime has already replayed Dev's own verification on a clean copy; its result is above.
1. Read the requirements/acceptance criteria and the code. Write independent acceptance tests under tests/ with write_file (you may ONLY write under tests/). Derive them from the requirements, not from the code's current behaviour.
2. Run them with run_sandbox from the workspace root using a recognised test runner, e.g. \`node --test "tests/**/*.test.js"\` (name your files tests/<name>.test.js; do not pass a bare directory, Node 22 rejects it). Your tests can start the app from ../app (if the app writes files, copy it first: \`cp -r /workspace/app /tmp/app\`).
3. finish with verdict 'pass' only after a passing, test-backed run of your tests with no write since. If the app is wrong, run the failing tests, then finish with verdict 'fail' and list each defect with reproduction steps. Do not weaken tests to make them pass.
Your turns are limited: read all the files you need in one turn with parallel read_file calls, find things in a large build with search_files, and write your tests early. Group tests in several files by topic, and change them with edit_file.`;

const QA_CHECKLIST_PROTOCOL = `

## ACCEPTANCE CHECKS
The task ends with numbered checks (AC-1, AC-2, ...) taken from the specification. The runtime reads your test output and decides:
- Every check needs its own test with the id in the test name, e.g. test("AC-3 blank amount shows a warning", ...). Assert the exact result the check states, not what the code happens to do. When a check names several values, limits or fields, test each of them. A reviewer compares every test with its check before a pass counts.
- 'pass' needs a passing test for every check in one run, so run all your test files together.
- 'fail' also needs a run that tests every check, so Development gets all defects at once. A failing test for a real mismatch is the right outcome: keep it.
- run_sandbox reports which checks passed, failed or have no test yet.`;

const QA_BROWSER_PROTOCOL = `

## BROWSER
The sandbox has Chromium. Checks marked [screen] must be tested on the running app, the way a user operates it:
\`\`\`js
const test = require("node:test");
const assert = require("node:assert/strict");
const { openApp } = require("qa-browser");

test("AC-1 total updates while typing", async (t) => {
  const { page, errors } = await openApp(t); // starts the build with npm start, opens it, closes it after the test
  await page.fill("#amount", "10");
  assert.equal(await page.locator("#total").textContent(), "$10.00");
  assert.deepEqual(errors, []); // uncaught exceptions in the page
});
\`\`\`
\`page\` is a normal Playwright page (click, fill, press, locator, setViewportSize, ...) and \`url\` is the app's address. Do not install or launch a browser yourself. Read the HTML for the right selectors, and check what is visible on the page instead of calling the app's functions.`;

const DEV_CHECKLIST_PROTOCOL = `

## ACCEPTANCE CHECKS
The task ends with the full specification and numbered checks (AC-1, AC-2, ...) taken from it. QA tests every check on the running app, in a browser for the ones marked [screen], so build to all of them and look through the list once more before you finish. Do not add features the specification does not ask for.`;

const QA_DATABASE_PROTOCOL = `

## DATABASE
This build uses PostgreSQL. Each run_sandbox call has a real, initially empty server; DATABASE_URL points to it. In tests with \`qa-browser\`, every openApp(t) gets its own empty database, so tests cannot disturb each other:
\`\`\`js
const { page, url, db, restart } = await openApp(t);
await page.click("#save");
const { rows } = await db.query("SELECT title FROM items WHERE title = $1", ["A"]); // what was really stored
await restart();     // stops the app and starts it again on the same database and address
await page.reload(); // the data must still be there
const second = await page.context().browser().newPage(); // a second user of the same app
await second.goto(url);
\`\`\`
Without a user interface use startApp() from "qa-browser" in the same way: it returns { url, db, restart, stop }; call \`await stop()\` at the end.
Check through the app that data survives a restart, that invalid input is rejected and not stored, and that a failed change leaves nothing half done. Use db only to look at what is stored or to prepare data; the table names are in the build's migrations.`;

const devChangeProtocol = (appName: string) => `

## THIS IS A CHANGE TO A DEPLOYED APP
Your workspace already contains the complete source of \`${appName}\`, as it is deployed and in use, with its tests and dependencies.
- Start with list_files, then read the code the change touches. Implement only the change and keep everything else as it is: QA tests the existing behaviour again. Do not restructure or restyle parts the change does not need.
- Checks marked (existing) hold already and must still hold afterwards. Update an existing test only when the change makes it wrong, and never delete one to get a passing run. Add tests for the change.
- The deployed database holds real data and has already run the migrations in the workspace. Never edit, rename or remove one of those. Add a new, numbered migration that also works on filled tables: a new required column needs a default or a backfill, and a stricter constraint must first deal with rows that break it. Never drop or overwrite user data unless the change request says so.
- Test the new migration on existing data: apply the old migrations, insert rows, apply the new one, and check the rows.`;

const qaChangeProtocol = (appName: string, retired: string[], hasTests: boolean) => `

## THIS IS A CHANGE TO A DEPLOYED APP
The build under test is a new version of \`${appName}\`, which is in use. Test the change, and that nothing else broke.
- ${
  hasTests
    ? "tests/ already contains the acceptance tests that the deployed version passed, with the ids of the checks marked (existing). Run them first. Then write tests for the new checks in new files."
    : "No tests of the deployed version are available, so checks marked (existing) need new tests too."
}
- An existing test that fails is a defect, unless it depends on something the change request alters on purpose, such as a new field in a form. Only then adapt that test, and keep what it asserts about its check. A test can also fail only because it looks before the page has updated: run it again on its own, and if it then passes, make it wait for the result instead of weakening it.${
  retired.length ? `\n- The change replaces ${retired.join(", ")}. Remove or rewrite every existing test for ${retired.length > 1 ? "those ids" : "that id"}.` : ""
}
- If an (existing) check contradicts the change request, the change request wins: list that check as untested and give the contradiction as the reason.`;

const QA_UPGRADE_PROTOCOL = `

## UPDATE OF STORED DATA
The deployed version is in base/ (read-only). Its database holds real data, and the new version starts on that same database. Test this with \`upgradeFrom\`:
\`\`\`js
const { page, db } = await openApp(t, {
  // runs against the deployed version; afterwards it is stopped and the new version starts on the same database
  upgradeFrom: async ({ url, db }) => {
    await fetch(url + "/api/items", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Old" }) });
  },
});
// page and db now belong to the new version
\`\`\`
Create records the way users do, through the deployed version's own API, with all fields filled in and with optional fields empty. Then check in the new version that nothing is lost or altered, and that the old records can be shown, edited and saved. startApp({ upgradeFrom }) does the same without a browser.`;

/** QA must see the interface, and the browser for that is not available. */
export class BrowserUnavailableError extends UnrecoverableError {
  constructor(message: string) {
    super(message);
    this.name = "BrowserUnavailableError";
  }
}

// --- Public types ----------------------------------------------------------------------------

export type FailureKind =
  | "no_finish"
  | "empty_response"
  | "max_turns"
  | "baseline_failed"
  | "defects_found"
  | "app_modified"
  | "update_failed";

export interface CodingLoopParams {
  department: "development" | "qa-testing";
  taskId: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  /** QA: upstream task from the DB (authoritative). */
  sourceTaskId?: string | null;
  /** QA: workspace named in message text (untrusted; fallback only). */
  requestedSourceWorkspace?: string | null;
  /** Development ticket whose stored specification applies (its own id for Dev, the source for QA). */
  specTaskId?: string | null;
  /** QA of a change: folder with the acceptance tests the deployed version passed. */
  previousTestsDir?: string | null;
  /** QA: returns the browser sandbox image, building it if needed. Without it nothing runs in a browser. */
  browserImage?: () => Promise<string>;
  maxTurns?: number;
  /** Minimum tests a verifying run must execute (default env LOOP_MIN_TESTS or 1). */
  minTests?: number;
  /** Default: env LOOP_ALLOW_INSTALL !== "false". */
  allowInstall?: boolean;
  /** Dev: refuse to finish a build that deploy.ts could not start. */
  requireDeployable?: boolean;
  /** Called before every model turn (budget check). May throw to abort. */
  beforeTurn?: (turn: number) => Promise<void>;
  /** Called after every model turn with token usage (cost accounting survives crashes). */
  onUsage?: (usage: TokenUsage) => Promise<void>;
  generate?: GenerateFn;
  runSandbox?: (p: {
    department: string;
    taskId: string;
    spec: SandboxSpec;
    timeoutMs?: number;
  }) => Promise<SandboxResult>;
}

export interface CodingLoopResult {
  passed: boolean;
  /** QA found a real defect in the build: route back to Dev instead of retrying QA. */
  defect: boolean;
  failureKind?: FailureKind;
  summary: string;
  lastExitCode: number;
  lastStdout: string;
  lastStderr: string;
  totalInputTokens: number;
  totalOutputTokens: number;
  turns: number;
  /** Dev: the verification the runtime recorded. QA: the Dev verification that was replayed. */
  verification?: VerificationRecord;
  baseline?: { exitCode: number; tests: number; command: string };
  notes: string[];
  /** One line per model turn (tool calls and outcomes), for the logbook. */
  trace: string[];
  /** The numbered checks Dev and QA worked from, when a specification is stored. */
  checklist?: Checklist;
}

interface RunRecord {
  command: string;
  image: string;
  workdir: string;
  exitCode: number;
  tests: number;
  isRunner: boolean;
  /** The runner could not load its target, so the result says nothing about the code. */
  loadFailed: boolean;
  stdout: string;
  stderr: string;
  /** Acceptance checks named in this run's passing and failing tests. */
  results: TestResults;
  /** Acceptance checks whose test opened the app in the browser. */
  browser: Set<string>;
}

const MAX_EMPTY_RESPONSES = 3;
/** Safety net against endless loops. Spend is bounded separately by the budget check on every turn. */
const DEFAULT_MAX_TURNS = 40;
/** Extra turns when the limit is reached but the tests have already run: only finish() is missing. */
const GRACE_TURNS = 3;
/** From this many turns left on, tool results tell the model to wrap up. */
const LOW_TURNS = 5;
/** How often a QA pass may be sent back because tests cover only part of their check. */
const MAX_TEST_REVIEWS = 2;
const LOAD_FAILED_HINT =
  "The test runner could not load its target, so no test ran. Pass test files or a quoted glob, e.g. `node --test \"tests/**/*.test.js\"`, not a directory.";
const MAX_WRITE_BYTES = 200_000;
/** Time for one browser run: all checks run together, and their number grows with every change. */
const browserRunTimeout = (checks: number) => Math.min(600_000, Math.max(180_000, checks * 4_000));
const EVIDENCE_FILE = `${RESERVED_DIR}/browser.jsonl`;
const ATTEMPTS_FILE = `${RESERVED_DIR}/attempts.json`;
const MAX_REMEMBERED_ATTEMPTS = 3;

/** What a failed attempt leaves for the next one, which starts with an empty conversation. */
interface AttemptNote {
  outcome: string;
  steps: string[];
  checks?: string;
  lastOutput: string;
}

function readAttempts(workspaceDir: string): AttemptNote[] {
  try {
    const notes = JSON.parse(fs.readFileSync(resolveInside(workspaceDir, ATTEMPTS_FILE), "utf-8")) as unknown;
    return Array.isArray(notes) ? (notes as AttemptNote[]) : [];
  } catch {
    return [];
  }
}

function writeAttempts(workspaceDir: string, notes: AttemptNote[]): void {
  const file = resolveInside(workspaceDir, ATTEMPTS_FILE);
  if (notes.length === 0) return fs.rmSync(file, { force: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(notes.slice(-MAX_REMEMBERED_ATTEMPTS), null, 2), "utf-8");
}

/** Earlier attempts plus the files they left, so a new attempt continues instead of starting over. */
function describeAttempts(notes: AttemptNote[], ownFilesDir: string): string {
  if (notes.length === 0) return "";
  const attempts = notes.map(
    (n, i) =>
      `### Attempt ${i + 1}\n${n.outcome}\n${n.checks ? `${n.checks}\n` : ""}Steps:\n${n.steps.join("\n")}` +
      // Only the most recent output still describes the files below
      (i === notes.length - 1 && n.lastOutput ? `\n\nOutput of its last run:\n${n.lastOutput}` : "")
  );
  const files = collectSnapshot(ownFilesDir, 30_000);
  return (
    `\n\n---\n## Earlier attempts at this task\nThey did not reach a verified result. Do not start over and do not repeat what failed: work out why it failed, keep what works, and continue from the files below.\n\n` +
    `${attempts.join("\n\n")}\n\n## Files you already wrote\n${files || "(none)"}`
  );
}

export function validateWritePath(rel: string, isQa: boolean): string {
  const norm = path.posix.normalize(String(rel).replace(/\\/g, "/")).replace(/^\.\//, "");
  if (!norm || norm === "." || norm.startsWith("/") || norm === ".." || norm.startsWith("../")) {
    throw new Error("Invalid path");
  }
  const first = norm.split("/")[0];
  if (first === RESERVED_DIR || first === "node_modules" || first === ".git") {
    throw new Error(`Writing to ${first}/ is not allowed`);
  }
  if (isQa && first !== "tests") {
    throw new Error(
      "QA may only write test files under tests/ (app/ is the read-only build under test)"
    );
  }
  return norm;
}

function assertReadable(rel: string): string {
  const norm = path.posix.normalize(String(rel).replace(/\\/g, "/")).replace(/^\.\//, "");
  if (norm === RESERVED_DIR || norm.startsWith(`${RESERVED_DIR}/`)) {
    throw new Error(`${RESERVED_DIR}/ is reserved for the runtime`);
  }
  return norm || ".";
}

function verificationProblems(run: RunRecord | null, dirty: boolean, minTests: number): string[] {
  const problems: string[] = [];
  if (!run) return ["run your tests with run_sandbox first"];
  if (dirty) problems.push("files changed since the last run: run the tests again");
  if (run.exitCode !== 0) problems.push(`the last run exited ${run.exitCode}`);
  if (!run.isRunner) {
    problems.push(
      "the last command is not a recognised test runner (use e.g. `node --test`, `npm test`, `pytest`, `vitest`)"
    );
  }
  if (run.tests < minTests) {
    problems.push(
      `the last run executed ${run.tests} test(s); at least ${minTests} required. A command that runs no tests proves nothing`
    );
  }
  return problems;
}

/** Short, content-free description of a tool call for the trace (never file contents). */
function describeCall(name: string, args: Record<string, unknown>, result: Record<string, unknown>): string {
  const target = args.path ?? args.command ?? args.query ?? args.verdict ?? args.subdir ?? "";
  const outcome = result.error
    ? ` -> error: ${String(result.error).slice(0, 160)}`
    : "exitCode" in result
      ? ` -> exit ${result.exitCode}${"testsExecuted" in result ? `, ${result.testsExecuted} tests` : ""}`
      : "";
  return `${name}${target ? ` ${String(target).slice(0, 160)}` : ""}${outcome}`.replace(/\s+/g, " ");
}

function emptyResult(over: Partial<CodingLoopResult>): CodingLoopResult {
  return {
    passed: false,
    defect: false,
    summary: "",
    lastExitCode: 1,
    lastStdout: "",
    lastStderr: "",
    totalInputTokens: 0,
    totalOutputTokens: 0,
    turns: 0,
    notes: [],
    trace: [],
    ...over,
  };
}

// --- The loop --------------------------------------------------------------------------------

export async function runCodingLoop(params: CodingLoopParams): Promise<CodingLoopResult> {
  const isQa = params.department === "qa-testing";
  const generate = params.generate ?? defaultGenerate;
  const runSandbox = params.runSandbox ?? runInDockerSandbox;
  const minTests = params.minTests ?? Math.max(1, Number(process.env.LOOP_MIN_TESTS ?? 1));
  const allowInstall = !isQa && (params.allowInstall ?? process.env.LOOP_ALLOW_INSTALL !== "false");
  const maxTurns = params.maxTurns ?? DEFAULT_MAX_TURNS;
  const notes: string[] = [];
  const trace: string[] = [];
  let totalIn = 0;
  let totalOut = 0;
  let turns = 0;

  const workspaceDir = workspaceDirFor(params.department, params.taskId);
  fs.mkdirSync(workspaceDir, { recursive: true });
  const appDir = path.join(workspaceDir, "app");

  // ---- QA preflight: stage the verified build, then replay Dev's own verification ----------
  const spec = loadFullSpec(params.specTaskId);
  const change = loadChange(params.specTaskId);
  const baseBuildDir = change ? workspaceDirFor("development", change.baseTaskId) : null;
  let hasPreviousTests = false;
  let checklist: Checklist | null = null;
  let browserImage: string | null = null;
  let browserRequired = false;
  let browserLine = "";
  let devVerification: VerificationRecord | null = null;
  let baseline: CodingLoopResult["baseline"];
  let baselineLine = "";

  if (!isQa && change) startFromBuild(change.baseTaskId, workspaceDir);
  /** The new version will start on a database the deployed version has filled. */
  const updatesDatabase = (newDir: string): boolean =>
    baseBuildDir !== null &&
    fs.existsSync(baseBuildDir) &&
    readServices(baseBuildDir).includes("postgres") &&
    readServices(newDir).includes("postgres");

  if (isQa) {
    // Throws WorkspaceNotFoundError (non-retryable, lists what exists) rather than testing nothing.
    const src = resolveSourceWorkspace({
      sourceTaskId: params.sourceTaskId,
      requested: params.requestedSourceWorkspace,
    });
    if (src.ignoredRequest) {
      notes.push(
        `Ignored workspace "${src.ignoredRequest}" named in message text; used ${src.relPath} from the task graph.`
      );
    }
    devVerification = readVerification(src.dir);
    if (!devVerification) {
      throw new BuildIntegrityError(
        `Dev workspace ${src.relPath} has no recorded verification (.factory/verify.json). ` +
          `Dev must finish a passing, test-backed run first (re-run the Development task).`
      );
    }

    copyWorkspace(src.dir, appDir, { includeNodeModules: true });
    const stagedHash = hashTree(appDir);
    if (stagedHash !== devVerification.treeHash) {
      throw new BuildIntegrityError(
        `Staged copy of ${src.relPath} does not match the build Dev verified ` +
          `(expected ${devVerification.treeHash.slice(0, 12)}, got ${stagedHash.slice(0, 12)}). ` +
          `The workspace changed after verification; re-run the Development task.`
      );
    }

    // Replay Dev's verification in a scratch copy laid out exactly like Dev's workspace.
    const baselineTaskId = `${params.taskId}-baseline`;
    const baselineDir = workspaceDirFor(params.department, baselineTaskId);
    copyWorkspace(src.dir, baselineDir, { includeNodeModules: true });
    const base = await runSandbox({
      department: params.department,
      taskId: baselineTaskId,
      spec: {
        command: devVerification.command,
        image: devVerification.image,
        workdir: devVerification.workdir || undefined,
        allowNetwork: false,
        services: readServices(baselineDir),
      },
    });
    const baseTests = countTestsExecuted(base.fullOutput);
    baseline = { exitCode: base.exitCode, tests: baseTests, command: devVerification.command };
    if (base.exitCode !== 0 || baseTests < minTests) {
      return emptyResult({
        defect: true,
        failureKind: "baseline_failed",
        summary:
          `Dev's own verification does not reproduce on a clean copy of the build.\n` +
          `Command: \`${devVerification.command}\`\nExit code: ${base.exitCode}, tests executed: ${baseTests} ` +
          `(Dev recorded ${devVerification.testsExecuted}).\n\nstdout (tail):\n${base.stdout.slice(-1500)}\n\nstderr (tail):\n${base.stderr.slice(-1500)}`,
        lastExitCode: base.exitCode,
        lastStdout: base.stdout,
        lastStderr: base.stderr,
        verification: devVerification,
        baseline,
        notes,
      });
    }
    baselineLine =
      `\n\n## Runtime baseline (already done)\nThe runtime replayed Dev's verification \`${devVerification.command}\` on a clean copy: ` +
      `exit 0, ${baseTests} tests executed. Your job is independent acceptance testing against the requirements.`;

    if (change && params.previousTestsDir && fs.existsSync(params.previousTestsDir)) {
      const testsDir = path.join(workspaceDir, "tests");
      if (walkFiles(testsDir, testsDir, { limit: 1 }).length === 0) copyWorkspace(params.previousTestsDir, testsDir);
      hasPreviousTests = true;
    }
    if (baseBuildDir && updatesDatabase(appDir)) {
      copyWorkspace(baseBuildDir, path.join(workspaceDir, BASE_DIR), { includeNodeModules: true });
    }

    if (params.browserImage) {
      await prepareBrowser(params.browserImage);
      const updateError = browserImage && updatesDatabase(appDir) ? await tryUpdate(browserImage) : null;
      if (updateError) {
        return emptyResult({
          defect: true,
          failureKind: "update_failed",
          summary:
            `The new version does not start on a database that was created by the deployed version, so it cannot be deployed. ` +
            `The runtime started the deployed build, stopped it, and started the new build on the same database.\n\n${updateError}`,
          verification: devVerification,
          baseline,
          notes,
        });
      }
    }
  }

  /** Why the new build does not start on the deployed version's database; null when it does. */
  async function tryUpdate(image: string): Promise<string | null> {
    const res = await runSandbox({
      department: params.department,
      taskId: params.taskId,
      spec: { command: "node /node_modules/qa-browser/probe.js --update", image, allowNetwork: false, readOnlyApp: true, services: ["postgres"] },
    });
    const line = res.fullOutput.match(/^QA_PROBE (\{.*\})$/m)?.[1];
    const probe = line ? (JSON.parse(line) as { started: boolean; previousStarted?: boolean; error?: string }) : null;
    if (probe?.started) return null;
    if (probe?.previousStarted) return probe.error ?? "(no log)";
    notes.push(`The deployed version could not be started in the sandbox, so the update of its data was not tried: ${probe?.error ?? res.fullOutput.slice(-500)}`);
    return null;
  }

  /** Get the browser image, then see whether the build starts and serves a web page. */
  async function prepareBrowser(getImage: () => Promise<string>): Promise<void> {
    const hasUi =
      walkFiles(appDir, appDir).some((f) => /\.(html?|jsx|tsx|vue|svelte)$/i.test(f)) ||
      /<!doctype html|<html[\s>]/i.test(collectSnapshot(appDir, 400_000));
    try {
      browserImage = await getImage();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (hasUi) {
        throw new BrowserUnavailableError(
          `this app has a user interface, and the browser QA needs to test it is not available. ${reason}`
        );
      }
      notes.push(`No browser for this run: ${reason}`);
      return;
    }
    const res = await runSandbox({
      department: params.department,
      taskId: params.taskId,
      spec: { command: "node /node_modules/qa-browser/probe.js", image: browserImage, allowNetwork: false, readOnlyApp: true, services: readServices(appDir) },
    });
    const line = res.fullOutput.match(/^QA_PROBE (\{.*\})$/m)?.[1];
    const probe = line
      ? (JSON.parse(line) as { started: boolean; html: boolean; error?: string })
      : { started: false, html: false, error: res.fullOutput.slice(-1500) };
    browserRequired = probe.started && (probe.html || hasUi);
    if (browserRequired) browserLine = QA_BROWSER_PROTOCOL;
    if (!probe.started && hasUi) {
      notes.push("The app did not start in the QA sandbox, so its interface was not checked in a browser.");
      browserLine =
        `\n\n## The app does not start\nThe runtime ran \`npm start\` on this build with only PORT (and DATABASE_URL, if it declares a database) set and it did not come up:\n${probe.error ?? ""}\n` +
        `If the build is at fault, that is a defect: show it with a failing test (openApp(t) from "qa-browser" starts the app the same way). If it only needs a service this offline sandbox lacks, list the affected checks as untested.`;
    }
  }

  /** One question outside the tool conversation, within the same budget. */
  async function ask(prompt: string): Promise<string> {
    await params.beforeTurn?.(turns);
    const resp = await generate({ model: params.model, contents: [{ role: "user", parts: [{ text: prompt }] }], tools: [] });
    const billed = billedTokens(resp.usage ?? {});
    totalIn += billed.input;
    totalOut += billed.output;
    await params.onUsage?.(resp.usage ?? {});
    return resp.parts.map((p) => (typeof p.text === "string" && !p.thought ? p.text : "")).join("");
  }

  if (spec) {
    checklist = await ensureChecklist({ devTaskId: String(params.specTaskId), spec, upgrade: updatesDatabase(isQa ? appDir : workspaceDir), ask });
    if (checklist.fallback) {
      notes.push(
        change
          ? "The change request could not be split into checks; one check covers all of it."
          : "The specification could not be split into checks; one check per requirement is used."
      );
    }
    if (checklist.checks.length === 0) checklist = null;
  }

  // ---- Conversation ---------------------------------------------------------------------
  const tools = toolsFor(params.department, allowInstall);
  const protocol = isQa
    ? QA_PROTOCOL + (checklist ? QA_CHECKLIST_PROTOCOL : "") +
      browserLine +
      (browserImage && readServices(appDir).includes("postgres") ? QA_DATABASE_PROTOCOL : "") +
      (change ? qaChangeProtocol(change.appName, (checklist?.retired ?? []).map((c) => c.id), hasPreviousTests) : "") +
      (browserImage && updatesDatabase(appDir) ? QA_UPGRADE_PROTOCOL : "")
    : DEV_PROTOCOL + (checklist ? DEV_CHECKLIST_PROTOCOL : "") + (change ? devChangeProtocol(change.appName) : "");
  const earlierAttempts = readAttempts(workspaceDir);
  const specSection = spec
    ? `\n\n---\n## Full specification\nIt is the source of truth; summaries of it elsewhere may be incomplete.\n\n${specForPrompt(spec)}` +
      (checklist ? `\n\n---\n## Acceptance checks\n${renderChecklist(checklist)}` : "")
    : "";
  const contents: Content[] = [
    {
      role: "user",
      parts: [
        {
          text: `${params.systemPrompt}\n\n---\n${protocol}${baselineLine}\n\n---\nTask:\n${params.userPrompt}${specSection}` +
            describeAttempts(earlierAttempts, isQa ? path.join(workspaceDir, "tests") : workspaceDir),
        },
      ],
    },
  ];

  let nudges = 0;
  let emptyResponses = 0;
  let dirty = false;
  let lastRun: RunRecord | null = null;

  /** Every end of the loop comes through here: remember a failed attempt, forget them after a result. */
  const finishResult = (over: Partial<CodingLoopResult>): CodingLoopResult => {
    const res = buildResult(over);
    const note: AttemptNote = {
      outcome: `${res.failureKind ?? "unknown"}: ${res.summary.slice(0, 900)}`,
      steps: trace.slice(-40),
      checks: lastRun && checklist ? describeCoverage(lastRun) : undefined,
      lastOutput: `${res.lastStdout}\n${res.lastStderr}`.trim().slice(-3000),
    };
    try {
      writeAttempts(workspaceDir, res.passed || res.defect ? [] : [...earlierAttempts, note]);
    } catch (err) {
      notes.push(`Could not store what this attempt learned: ${err instanceof Error ? err.message : String(err)}`);
    }
    return res;
  };

  const describeCoverage = (run: RunRecord): string => {
    const all = (checklist?.checks ?? []).map((c) => c.id);
    const list = (ids: string[]) => ids.join(", ") || "none";
    return (
      `Checks in the last run: passed ${list(all.filter((id) => run.results.passed.has(id)))}; ` +
      `failed ${list(all.filter((id) => run.results.failed.has(id)))}; ` +
      `without a test ${list(all.filter((id) => !run.results.passed.has(id) && !run.results.failed.has(id)))}.`
    );
  };

  const uncovered = (untested: Untested[] = []): string[] =>
    isQa && checklist && lastRun
      ? coverageProblems({
          checks: checklist.checks,
          results: lastRun.results,
          browser: lastRun.browser,
          browserRequired,
          untested,
        })
      : [];

  const buildResult = (over: Partial<CodingLoopResult>): CodingLoopResult =>
    emptyResult({
      lastExitCode: lastRun?.exitCode ?? 1,
      lastStdout: lastRun?.stdout ?? "",
      lastStderr: lastRun?.stderr ?? "",
      totalInputTokens: totalIn,
      totalOutputTokens: totalOut,
      turns,
      baseline,
      verification: devVerification ?? undefined,
      notes,
      trace,
      checklist: checklist ?? undefined,
      ...over,
    });

  type ToolOutcome = { result: Record<string, unknown>; done?: CodingLoopResult };

  async function execTool(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    try {
      switch (name) {
        case "list_files": {
          const sub = assertReadable(String(args.subdir ?? "."));
          const target = resolveInside(workspaceDir, sub);
          const files = walkFiles(target, fs.realpathSync(workspaceDir));
          return { result: { files: files.slice(0, 1000), truncated: files.length > 1000 } };
        }
        case "read_file": {
          const rel = assertReadable(String(args.path ?? ""));
          const target = resolveInside(workspaceDir, rel);
          if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
            return { result: { error: `File not found: ${rel}` } };
          }
          return { result: { ...readPart(fs.readFileSync(target, "utf-8"), Number(args.from_line ?? 1)) } };
        }
        case "search_files": {
          const query = String(args.query ?? "");
          if (!query.trim()) return { result: { error: "query is required" } };
          const target = resolveInside(workspaceDir, assertReadable(String(args.subdir ?? ".")));
          return { result: { ...searchFiles(target, fs.realpathSync(workspaceDir), query) } };
        }
        case "edit_file": {
          const rel = validateWritePath(String(args.path ?? ""), isQa);
          const target = resolveInside(workspaceDir, rel);
          if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
            return { result: { error: `File not found: ${rel}` } };
          }
          const content = editText(
            fs.readFileSync(target, "utf-8"),
            String(args.old_text ?? ""),
            String(args.new_text ?? ""),
            args.replace_all === true
          );
          if (Buffer.byteLength(content) > MAX_WRITE_BYTES) {
            return { result: { error: `File too large (max ${MAX_WRITE_BYTES} bytes)` } };
          }
          fs.writeFileSync(target, content, "utf-8");
          dirty = true;
          return { result: { ok: true, path: rel } };
        }
        case "write_file": {
          const rel = validateWritePath(String(args.path ?? ""), isQa);
          const content = String(args.content ?? "");
          if (Buffer.byteLength(content) > MAX_WRITE_BYTES) {
            return { result: { error: `File too large (max ${MAX_WRITE_BYTES} bytes)` } };
          }
          const target = resolveInside(workspaceDir, rel);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          resolveInside(workspaceDir, rel); // re-check after creating parents
          fs.writeFileSync(target, content, "utf-8");
          dirty = true;
          return { result: { ok: true, path: rel, bytes: Buffer.byteLength(content) } };
        }
        case "install_dependencies": {
          if (!allowInstall) return { result: { error: "install_dependencies is disabled" } };
          if (!fs.existsSync(path.join(workspaceDir, "package.json"))) {
            return { result: { error: "No package.json in the workspace root. Write it first." } };
          }
          const hasLock = fs.existsSync(path.join(workspaceDir, "package-lock.json"));
          const res = await runSandbox({
            department: params.department,
            taskId: params.taskId,
            timeoutMs: 180_000,
            spec: {
              command: `${hasLock ? "npm ci" : "npm install"} --ignore-scripts --no-audit --no-fund`,
              image: "node:22-alpine",
              allowNetwork: true,
            },
          });
          dirty = true; // dependencies changed: tests must be re-run
          return {
            result: {
              exitCode: res.exitCode,
              stdout: res.stdout.slice(-1500),
              stderr: res.stderr.slice(-1500),
              note: "Lifecycle scripts are disabled. Re-run your tests before finishing.",
            },
          };
        }
        case "run_sandbox": {
          const command = String(args.command ?? "").trim();
          if (!command) return { result: { error: "command is required" } };
          const workdir = args.workdir ? String(args.workdir).trim() : "";
          const requestedImage = args.image ? String(args.image) : undefined;
          const useBrowser = browserImage !== null && (!requestedImage || requestedImage.startsWith("node:"));
          clearBrowserEvidence();
          const res = await runSandbox({
            department: params.department,
            taskId: params.taskId,
            ...(useBrowser ? { timeoutMs: browserRunTimeout(checklist?.checks.length ?? 0) } : {}),
            spec: {
              command,
              image: useBrowser ? (browserImage ?? undefined) : requestedImage,
              workdir: workdir && workdir !== "." ? workdir : undefined,
              allowNetwork: false,
              readOnlyApp: isQa,
              services: readServices(isQa ? appDir : workspaceDir),
            },
          });
          const tests = countTestsExecuted(res.fullOutput);
          const isRunner = looksLikeTestRunner(command);
          const loadFailed = res.exitCode !== 0 && runnerFailedToLoad(res.fullOutput);
          lastRun = {
            command,
            image: res.image,
            workdir: workdir && workdir !== "." ? workdir : "",
            exitCode: res.exitCode,
            tests,
            isRunner,
            loadFailed,
            stdout: res.stdout,
            stderr: res.stderr,
            results: readTestResults(res.fullOutput),
            browser: loadBrowserEvidence(),
          };
          dirty = false;
          return {
            result: {
              exitCode: res.exitCode,
              testsExecuted: tests,
              isRecognisedTestRunner: isRunner,
              image: res.image,
              // Head and tail, already limited by the sandbox: a long run ends with its failures
              stdout: res.stdout,
              stderr: res.stderr,
              ...(isQa && checklist && isRunner ? { acceptanceChecks: describeCoverage(lastRun) } : {}),
              ...(loadFailed ? { hint: LOAD_FAILED_HINT } : {}),
            },
          };
        }
        case "finish":
          return finishTool(args);
        default:
          return { result: { error: `Unknown tool: ${name}` } };
      }
    } catch (err) {
      return { result: { error: err instanceof Error ? err.message : String(err) } };
    }
  }

  function clearBrowserEvidence(): void {
    if (!isQa) return;
    try {
      // Created here so the folder belongs to the worker, not to root inside the container
      fs.mkdirSync(resolveInside(workspaceDir, RESERVED_DIR), { recursive: true });
      fs.rmSync(resolveInside(workspaceDir, EVIDENCE_FILE), { force: true });
    } catch (err) {
      notes.push(`Could not reset the browser log: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function loadBrowserEvidence(): Set<string> {
    if (!isQa) return new Set();
    try {
      return readBrowserEvidence(fs.readFileSync(resolveInside(workspaceDir, EVIDENCE_FILE), "utf-8"));
    } catch {
      return new Set(); // no test opened the browser
    }
  }

  let refusedUnchanged = false;
  /** A change starts from a build that already passes, so passing tests alone do not show that it was made. */
  function changeProblems(): string[] {
    if (!baseBuildDir || !fs.existsSync(baseBuildDir)) return [];
    const problems = changedMigrations(baseBuildDir, workspaceDir).map(
      (rel) => `${rel} was already applied to the deployed database: restore it exactly (the original is in the deployed build) and put the change in a new migration`
    );
    if (!refusedUnchanged && hashTree(workspaceDir) === hashTree(baseBuildDir)) {
      refusedUnchanged = true;
      problems.push("the code is still identical to the deployed version, so the change has not been made");
    }
    return problems;
  }

  let refusedPartialFail = false;
  let testReviews = 0;

  /**
   * A passing test named after a check proves nothing about the parts it leaves out, so a fresh look
   * compares each test with its check. Bounded: what is still open after that is shown to the humans.
   */
  async function reviewTests(untested: Untested[]): Promise<{ refusal?: string; open: TestGap[] }> {
    const checks = (checklist?.checks ?? []).filter((c) => !untested.some((u) => u.id === c.id));
    if (checks.length === 0) return { open: [] };
    const gaps = parseTestReview(
      await ask(testReviewPrompt(checks, collectSnapshot(path.join(workspaceDir, "tests"), 150_000))),
      checks
    );
    if (!gaps) {
      notes.push("The review of QA's tests gave no usable answer, so the tests were not double-checked.");
      return { open: [] };
    }
    if (gaps.length === 0 || testReviews >= MAX_TEST_REVIEWS) return { open: gaps };
    testReviews++;
    return {
      open: gaps,
      refusal:
        `Cannot pass yet: a review found tests that cover only part of their check. Extend them, run all tests again, then finish. ` +
        `If a point below is wrong, leave that test as it is. If the app fails an extended test, that is a defect.\n` +
        gaps.map((g) => `- ${g.id}: ${g.missing}`).join("\n"),
    };
  }

  /** For the people and the PM who read the verdict: what was tested, and what was not. */
  function coverageReport(run: RunRecord, untested: Untested[]): string {
    if (!checklist) return "";
    const { checks } = checklist;
    const passed = checks.filter((c) => run.results.passed.has(c.id)).length;
    const inBrowser = checks.filter((c) => run.results.passed.has(c.id) && run.browser.has(c.id)).length;
    const gaps = untested.filter((u) => !run.results.passed.has(u.id));
    return (
      `_Acceptance checks:_ ${passed} of ${checks.length} passed, ${inBrowser} of them in a browser.` +
      (gaps.length
        ? `\n:warning: *Not tested:*\n${gaps
            .map((u) => `- ${u.id} ${checks.find((c) => c.id === u.id)?.text ?? ""} (${u.reason})`)
            .join("\n")}`
        : "")
    );
  }

  async function finishTool(args: Record<string, unknown>): Promise<ToolOutcome> {
    const summary = String(args.summary ?? "").trim() || "(no summary)";

    if (!isQa) {
      const problems = verificationProblems(lastRun, dirty, minTests);
      if (params.requireDeployable) problems.push(...deployabilityProblems(workspaceDir));
      problems.push(...changeProblems());
      if (problems.length > 0 || !lastRun) {
        return { result: { error: `Cannot finish yet: ${problems.join("; ")}.` } };
      }
      const record: VerificationRecord = {
        command: lastRun.command,
        image: lastRun.image,
        workdir: lastRun.workdir,
        testsExecuted: lastRun.tests,
        treeHash: hashTree(workspaceDir),
        ranAt: new Date().toISOString(),
        devTaskId: params.taskId,
      };
      writeVerification(workspaceDir, record);
      return {
        result: { ok: true },
        done: finishResult({
          passed: true,
          summary: `${summary}\n\n_Verification:_ \`${record.command}\` · ${record.testsExecuted} tests · tree \`${record.treeHash.slice(0, 12)}\``,
          verification: record,
        }),
      };
    }

    // QA
    const verdict = String(args.verdict ?? "").toLowerCase();
    const untested: Untested[] = (Array.isArray(args.untested) ? (args.untested as Array<Partial<Untested> | null>) : []).map(
      (u) => ({ id: String(u?.id ?? "").trim().toUpperCase(), reason: String(u?.reason ?? "").trim() })
    );
    if (verdict !== "pass" && verdict !== "fail") {
      return { result: { error: "verdict must be 'pass' or 'fail'" } };
    }

    if (verdict === "fail") {
      const defects = String(args.defects ?? "").trim();
      if (!defects) return { result: { error: "Provide the defects (with reproduction steps) for a 'fail' verdict." } };
      if (!lastRun || dirty || lastRun.tests < 1 || lastRun.exitCode === 0 || !lastRun.isRunner) {
        return {
          result: {
            error:
              "A 'fail' verdict needs evidence: a failing run (non-zero exit, tests executed, recognised test runner) after your last write.",
          },
        };
      }
      if (lastRun.loadFailed) return { result: { error: `This run is not evidence of a defect. ${LOAD_FAILED_HINT}` } };
      // Fix rounds are limited, so ask once for the full picture. Do not insist: a build can be too
      // broken to test everything.
      const run = lastRun;
      const untried = (checklist?.checks ?? []).filter(
        (c) => !run.results.passed.has(c.id) && !run.results.failed.has(c.id) && !untested.some((u) => u.id === c.id)
      );
      if (untried.length > 0 && !refusedPartialFail) {
        refusedPartialFail = true;
        return {
          result: {
            error: `Development should get all defects at once, and ${untried.map((c) => c.id).join(", ")} have no test yet. Test them too, then finish. If the defects make that impossible, call finish again.`,
          },
        };
      }
      return {
        result: { ok: true },
        done: finishResult({
          passed: false,
          defect: true,
          failureKind: "defects_found",
          summary: `${summary}\n\n## Defects\n${defects}\n\n${coverageReport(run, untested)}`.trim(),
        }),
      };
    }

    // verdict === "pass"
    const problems = verificationProblems(lastRun, dirty, minTests);
    const testsDir = path.join(workspaceDir, "tests");
    if (walkFiles(testsDir, testsDir).length === 0) {
      problems.push("you have not written any acceptance tests under tests/");
    }
    problems.push(...uncovered(untested));
    if (problems.length > 0) {
      return { result: { error: `Cannot pass yet: ${problems.join("; ")}.` } };
    }
    const review = await reviewTests(untested);
    if (review.refusal) return { result: { error: review.refusal } };
    if (devVerification && hashTree(appDir) !== devVerification.treeHash) {
      return {
        result: { ok: true },
        done: finishResult({
          passed: false,
          failureKind: "app_modified",
          summary:
            "The build under test changed during QA (its hash no longer matches Dev's verified build). The result is void.",
        }),
      };
    }
    return {
      result: { ok: true },
      done: finishResult({
        passed: true,
        // The runtime's own findings come first: readers may see only the start of a long report
        summary: [
          lastRun ? coverageReport(lastRun, untested) : "",
          review.open.length
            ? `:warning: *Possibly tested only in part:*\n${review.open.map((g) => `- ${g.id}: ${g.missing}`).join("\n")}`
            : "",
          notes.map((n) => `:warning: ${n}`).join("\n"),
          `_QA evidence:_ \`${lastRun?.command}\` · ${lastRun?.tests} tests · Dev baseline \`${baseline?.command}\` · ${baseline?.tests} tests`,
          summary,
        ]
          .filter(Boolean)
          .join("\n\n"),
      }),
    };
  }

  /** The latest run already supports a verdict, so the only step left is calling finish(). */
  const readyToFinish = (): boolean => {
    if (verificationProblems(lastRun, dirty, minTests).length === 0) return uncovered().length === 0;
    // QA may also finish on a failing run: that is the evidence for a 'fail' verdict.
    return isQa && !dirty && !!lastRun && lastRun.isRunner && !lastRun.loadFailed && lastRun.tests > 0 && lastRun.exitCode !== 0;
  };

  let turnLimit = maxTurns;
  for (let turn = 1; turn <= turnLimit; turn++) {
    turns = turn;
    await params.beforeTurn?.(turn);

    const resp = await generate({ model: params.model, contents, tools });
    const billed = billedTokens(resp.usage ?? {});
    totalIn += billed.input;
    totalOut += billed.output;
    await params.onUsage?.(resp.usage ?? {});

    if (resp.parts.length === 0) {
      // Gemini can return no content (e.g. MALFORMED_FUNCTION_CALL) and rejects an empty turn in the
      // history with a 400, so record a placeholder and ask again.
      emptyResponses++;
      const reason = resp.finishReason ?? "no reason given";
      trace.push(`${turn}. (empty reply: ${reason})`);
      if (emptyResponses > MAX_EMPTY_RESPONSES) {
        return finishResult({
          failureKind: "empty_response",
          summary: `The model returned ${emptyResponses} empty replies in a row (${reason}).`,
        });
      }
      contents.push(
        { role: "model", parts: [{ text: "(empty reply)" }] },
        {
          role: "user",
          parts: [
            {
              text: `Your last reply was empty (${reason}) and nothing was executed. Try again with one valid tool call; write large files one at a time.`,
            },
          ],
        }
      );
      continue;
    }
    emptyResponses = 0;

    contents.push({ role: "model", parts: resp.parts });
    const calls = resp.parts.filter((p) => "functionCall" in p);

    if (calls.length === 0) {
      trace.push(`${turn}. (text only, no tool call)`);
      nudges++;
      if (nudges > 2) {
        const text = resp.parts
          .map((p) => (typeof p.text === "string" ? p.text : ""))
          .join("")
          .trim();
        return finishResult({
          failureKind: "no_finish",
          summary: `The agent stopped without calling finish().${text ? `\n\nLast message:\n${text.slice(0, 1200)}` : ""}`,
        });
      }
      contents.push({
        role: "user",
        parts: [
          {
            text: "You must use the tools. Do not answer in prose. Continue: write files, run the tests with run_sandbox, and call finish only when the verification rules are met.",
          },
        ],
      });
      continue;
    }

    const results: Array<{ name: string; response: Record<string, unknown> }> = [];
    const steps: string[] = [];
    for (const part of calls) {
      const fc = part.functionCall as { name: string; args?: Record<string, unknown> };
      const outcome = await execTool(fc.name, fc.args ?? {});
      steps.push(describeCall(fc.name, fc.args ?? {}, outcome.result));
      if (outcome.done) {
        trace.push(`${turn}. ${steps.join("; ")}`);
        return outcome.done;
      }
      results.push({ name: fc.name, response: outcome.result });
    }
    trace.push(`${turn}. ${steps.join("; ")}`);

    if (turn === maxTurns && readyToFinish()) turnLimit = maxTurns + GRACE_TURNS;
    const turnsLeft = turnLimit - turn;
    if (turnsLeft > 0 && turnsLeft <= LOW_TURNS) {
      // Inside the last tool result: Gemini expects only function responses in this message.
      const last = results[results.length - 1];
      last.response = {
        ...last.response,
        turnsLeft,
        turnsLeftNote: readyToFinish()
          ? "Your latest test run is recorded. If it covers the task, call finish now with your honest conclusion."
          : "Few turns left: run your tests now, then call finish.",
      };
    }
    contents.push({ role: "user", parts: results.map((functionResponse) => ({ functionResponse })) });
  }

  return finishResult({
    failureKind: "max_turns",
    summary: `Reached the turn limit (${turnLimit}) without a verified result. Last run: ${
      lastRun ? `\`${(lastRun as RunRecord).command}\` exit ${(lastRun as RunRecord).exitCode}, ${(lastRun as RunRecord).tests} tests` : "none"
    }.`,
  });
}
