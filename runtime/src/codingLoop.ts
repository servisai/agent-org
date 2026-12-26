import { FunctionDeclaration, Type } from "@google/genai";
import fs from "node:fs";
import path from "node:path";
import { GenerateParams, generateWithRetry } from "./llm.js";
import { billedTokens, TokenUsage } from "./pricing.js";
import { runInDockerSandbox, SandboxResult, SandboxSpec } from "./sandbox.js";
import {
  BuildIntegrityError,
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
    config: { tools: [{ functionDeclarations: tools }] },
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
  description: "Read a text file from the workspace (first 12,000 characters).",
  parameters: {
    type: Type.OBJECT,
    properties: { path: { type: Type.STRING, description: "Relative path, e.g. 'server.js' or 'app/server.js'" } },
    required: ["path"],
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
        description: "For 'fail': each defect with reproduction steps, expected vs actual",
      },
    },
    required: ["verdict", "summary"],
  },
};

export function toolsFor(department: "development" | "qa-testing", allowInstall: boolean): FunctionDeclaration[] {
  if (department === "qa-testing") return [listFiles, readFile, writeFile, runSandboxDecl, finishQa];
  return allowInstall
    ? [listFiles, readFile, writeFile, installDeps, runSandboxDecl, finishDev]
    : [listFiles, readFile, writeFile, runSandboxDecl, finishDev];
}

const DEV_PROTOCOL = `## TOOL PROTOCOL (Development)
You work in a private workspace through tools. Never paste source code into chat; create it with write_file.
1. Briefly plan, then write the application AND automated tests. Tests must exercise real behaviour (responses, state changes, validation errors), not just assert true.
2. Only install_dependencies has network access. Prefer dependency-free Node (built-in http, node:test) unless a package is clearly needed. If you need packages, write package.json first, then call install_dependencies.
3. Verify with run_sandbox using a recognised test runner, e.g. \`node --test\` or \`npm test\` (do not pass a directory to \`node --test\`; Node 22 rejects it). Commands that run no tests (echo, true, ls) never count.
4. Call finish only after the latest run exited 0 with tests executed and no file changed since. The runtime records that exact run, and QA replays it on a clean copy of this tree.
5. The build must be deployable. The runtime starts it with \`npm start\` in a container and sets the PORT environment variable. So the workspace root needs a package.json with a \`start\` script, even without dependencies (or a Dockerfile for other stacks), and the app must listen on \`process.env.PORT\` on all interfaces, not only localhost. Do not write docker-compose.yml: the runtime generates it and picks the port.
Your turns are limited: when you need several files, request them all in one turn with parallel read_file calls.
You cannot create or edit .factory/, node_modules/ or .git/.`;

const QA_PROTOCOL = `## TOOL PROTOCOL (QA)
The build under test is mounted READ-ONLY at /workspace/app (also visible as 'app/' via list_files/read_file). Do not try to change it.
The runtime has already replayed Dev's own verification on a clean copy; its result is above.
1. Read the requirements/acceptance criteria and the code. Write independent acceptance tests under tests/ with write_file (you may ONLY write under tests/). Derive them from the requirements, not from the code's current behaviour.
2. Run them with run_sandbox from the workspace root using a recognised test runner, e.g. \`node --test "tests/**/*.test.js"\` (name your files tests/<name>.test.js; do not pass a bare directory, Node 22 rejects it). Your tests can start the app from ../app (if the app writes files, copy it first: \`cp -r /workspace/app /tmp/app\`).
3. finish with verdict 'pass' only after a passing, test-backed run of your tests with no write since. If the app is wrong, run the failing tests, then finish with verdict 'fail' and list each defect with reproduction steps. Do not weaken tests to make them pass.
Your turns are limited: read all the files you need in one turn with parallel read_file calls, and write your tests early.`;

// --- Public types ----------------------------------------------------------------------------

export type FailureKind =
  | "no_finish"
  | "empty_response"
  | "max_turns"
  | "baseline_failed"
  | "defects_found"
  | "app_modified";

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
}

const MAX_EMPTY_RESPONSES = 3;
/** Safety net against endless loops. Spend is bounded separately by the budget check on every turn. */
const DEFAULT_MAX_TURNS = 40;
/** Extra turns when the limit is reached but the tests have already run: only finish() is missing. */
const GRACE_TURNS = 3;
/** From this many turns left on, tool results tell the model to wrap up. */
const LOW_TURNS = 5;
const LOAD_FAILED_HINT =
  "The test runner could not load its target, so no test ran. Pass test files or a quoted glob, e.g. `node --test \"tests/**/*.test.js\"`, not a directory.";
const MAX_WRITE_BYTES = 200_000;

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
  const target = args.path ?? args.command ?? args.verdict ?? args.subdir ?? "";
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

  const workspaceDir = workspaceDirFor(params.department, params.taskId);
  fs.mkdirSync(workspaceDir, { recursive: true });
  const appDir = path.join(workspaceDir, "app");

  // ---- QA preflight: stage the verified build, then replay Dev's own verification ----------
  let devVerification: VerificationRecord | null = null;
  let baseline: CodingLoopResult["baseline"];
  let baselineLine = "";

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
  }

  // ---- Conversation ---------------------------------------------------------------------
  const tools = toolsFor(params.department, allowInstall);
  const contents: Content[] = [
    {
      role: "user",
      parts: [
        {
          text: `${params.systemPrompt}\n\n---\n${isQa ? QA_PROTOCOL : DEV_PROTOCOL}${baselineLine}\n\n---\nTask:\n${params.userPrompt}`,
        },
      ],
    },
  ];

  let totalIn = 0;
  let totalOut = 0;
  let turns = 0;
  let nudges = 0;
  let emptyResponses = 0;
  let dirty = false;
  let lastRun: RunRecord | null = null;

  const finishResult = (over: Partial<CodingLoopResult>): CodingLoopResult =>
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
          return { result: { files: files.slice(0, 200), truncated: files.length > 200 } };
        }
        case "read_file": {
          const rel = assertReadable(String(args.path ?? ""));
          const target = resolveInside(workspaceDir, rel);
          if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
            return { result: { error: `File not found: ${rel}` } };
          }
          return { result: { content: fs.readFileSync(target, "utf-8").slice(0, 12_000) } };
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
          const res = await runSandbox({
            department: params.department,
            taskId: params.taskId,
            spec: {
              command,
              image: args.image ? String(args.image) : undefined,
              workdir: workdir && workdir !== "." ? workdir : undefined,
              allowNetwork: false,
              readOnlyApp: isQa,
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
          };
          dirty = false;
          return {
            result: {
              exitCode: res.exitCode,
              testsExecuted: tests,
              isRecognisedTestRunner: isRunner,
              image: res.image,
              stdout: res.stdout.slice(0, 3000),
              stderr: res.stderr.slice(0, 2000),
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

  function finishTool(args: Record<string, unknown>): ToolOutcome {
    const summary = String(args.summary ?? "").trim() || "(no summary)";

    if (!isQa) {
      const problems = verificationProblems(lastRun, dirty, minTests);
      if (params.requireDeployable) problems.push(...deployabilityProblems(workspaceDir));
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
      return {
        result: { ok: true },
        done: finishResult({
          passed: false,
          defect: true,
          failureKind: "defects_found",
          summary: `${summary}\n\n## Defects\n${defects}`,
        }),
      };
    }

    // verdict === "pass"
    const problems = verificationProblems(lastRun, dirty, minTests);
    const testsDir = path.join(workspaceDir, "tests");
    if (walkFiles(testsDir, testsDir).length === 0) {
      problems.push("you have not written any acceptance tests under tests/");
    }
    if (problems.length > 0) {
      return { result: { error: `Cannot pass yet: ${problems.join("; ")}.` } };
    }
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
        summary: `${summary}\n\n_QA evidence:_ \`${lastRun?.command}\` · ${lastRun?.tests} tests · Dev baseline \`${baseline?.command}\` · ${baseline?.tests} tests`,
      }),
    };
  }

  /** The latest run already supports a verdict, so the only step left is calling finish(). */
  const readyToFinish = (): boolean => {
    if (verificationProblems(lastRun, dirty, minTests).length === 0) return true;
    // QA may also finish on a failing run: that is the evidence for a 'fail' verdict.
    return isQa && !dirty && !!lastRun && lastRun.isRunner && !lastRun.loadFailed && lastRun.tests > 0;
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
