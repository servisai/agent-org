import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { UnrecoverableError } from "bullmq";
import { ROOT_DIR } from "./config.js";
import { readServices, SERVICES_FILE } from "./services.js";

/**
 * Workspace contract shared by the sandbox runner and the Dev/QA coding loop.
 *
 *   <workspacesRoot>/<department>/<safe task id>/
 *     Dev:  the application source (+ node_modules), plus .factory/verify.json written by the
 *           runtime when Dev's verification passes.
 *     QA:   app/    = a fresh copy of Dev's build, mounted read-only into the sandbox
 *           tests/  = the only place QA may write
 *           base/  = for a change to an app with a database: the deployed version, read-only
 *
 * The upstream workspace is always resolved from the task graph (tasks.source_task_id).
 * Text written by a model is never trusted to name a folder.
 */

/** Resolved lazily so tests can point WORKSPACES_DIR at a temp folder. */
export function workspacesRoot(): string {
  return path.resolve(process.env.WORKSPACES_DIR ?? path.join(ROOT_DIR, "workspaces"));
}

export function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

/** App names are used in folder, container and repository names. */
export function safeAppName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

const DEPT_RE = /^[a-z0-9-]+$/;

export function workspaceDirFor(department: string, taskId: string): string {
  if (!DEPT_RE.test(department)) throw new Error(`Invalid department: ${department}`);
  return path.join(workspacesRoot(), department, safeId(taskId));
}

/** Directories never copied, hashed or listed. */
const SKIP_DIRS = new Set(["node_modules", ".git"]);
/** Reserved for the runtime; agents can neither read nor write here. */
export const RESERVED_DIR = ".factory";
/** QA of a change: the version that is deployed now, next to app/. */
export const BASE_DIR = "base";

// --- Errors (all non-retryable: retrying the same job cannot fix them) ---------------------

export class WorkspaceNotFoundError extends UnrecoverableError {
  constructor(
    public readonly requested: string,
    public readonly origin: "db" | "requested",
    public readonly available: string[],
    reason: "missing" | "empty" | "invalid" = "missing"
  ) {
    super(
      `Source workspace \`${requested}\` (${origin === "db" ? "from the task graph" : "from message text"}) is ${reason}. ` +
        `Existing workspaces: ${available.length ? available.slice(0, 12).join(", ") : "(none)"}`
    );
    this.name = "WorkspaceNotFoundError";
  }
}

export class BuildIntegrityError extends UnrecoverableError {
  constructor(message: string) {
    super(message);
    this.name = "BuildIntegrityError";
  }
}

// --- Discovery -----------------------------------------------------------------------------

/** Most recently modified workspaces first, as "department/taskId". */
export function listWorkspaces(limit = 30): string[] {
  const root = workspacesRoot();
  if (!fs.existsSync(root)) return [];
  const found: Array<{ rel: string; mtime: number }> = [];
  for (const dept of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dept.isDirectory() || dept.name === "repos") continue;
    const deptDir = path.join(root, dept.name);
    for (const child of fs.readdirSync(deptDir, { withFileTypes: true })) {
      if (!child.isDirectory()) continue;
      found.push({
        rel: `${dept.name}/${child.name}`,
        mtime: fs.statSync(path.join(deptDir, child.name)).mtimeMs,
      });
    }
  }
  return found
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit)
    .map((f) => f.rel);
}

export interface ResolvedSource {
  relPath: string;
  dir: string;
  origin: "db" | "requested";
  /** A different model/text-supplied value that was ignored in favour of the task graph. */
  ignoredRequest?: string;
}

/**
 * Resolve the upstream workspace to stage.
 * The task graph (sourceTaskId from the DB) is authoritative. A model- or text-supplied
 * `requested` path is only a fallback when the DB has no source, and must look like
 * "<department>/<task id>". Throws WorkspaceNotFoundError if the folder is missing or empty.
 */
export function resolveSourceWorkspace(params: {
  sourceTaskId?: string | null;
  requested?: string | null;
  sourceDepartment?: string;
}): ResolvedSource {
  const dept = params.sourceDepartment ?? "development";
  let relPath: string;
  let origin: "db" | "requested";
  let ignoredRequest: string | undefined;

  if (params.sourceTaskId) {
    relPath = `${dept}/${safeId(params.sourceTaskId)}`;
    origin = "db";
    if (params.requested && params.requested !== relPath) ignoredRequest = params.requested;
  } else if (params.requested) {
    relPath = params.requested.replace(/^\/+/, "");
    origin = "requested";
    if (!/^[a-z0-9-]+\/[a-zA-Z0-9._-]+$/.test(relPath) || relPath.includes("..")) {
      throw new WorkspaceNotFoundError(params.requested, origin, listWorkspaces(), "invalid");
    }
  } else {
    throw new WorkspaceNotFoundError("(none given)", "requested", listWorkspaces(), "missing");
  }

  const root = workspacesRoot();
  const dir = path.resolve(root, relPath);
  if (!dir.startsWith(root + path.sep)) {
    throw new WorkspaceNotFoundError(relPath, origin, listWorkspaces(), "invalid");
  }
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new WorkspaceNotFoundError(relPath, origin, listWorkspaces(), "missing");
  }
  if (walkFiles(dir, dir, { limit: 1 }).length === 0) {
    throw new WorkspaceNotFoundError(relPath, origin, listWorkspaces(), "empty");
  }
  return { relPath, dir, origin, ignoredRequest };
}

// --- Path safety ---------------------------------------------------------------------------

/**
 * Resolve `rel` inside `root`. Rejects traversal and ANY symlink component: a process in the
 * sandbox (running as root) can create a symlink to an arbitrary host path, and following it
 * from the host-side file tools would leak host files to the model.
 */
export function resolveInside(root: string, rel: string): string {
  if (rel.includes("\0")) throw new Error("Invalid path");
  const realRoot = fs.realpathSync(root);
  const lexical = path.resolve(realRoot, rel);
  if (lexical !== realRoot && !lexical.startsWith(realRoot + path.sep)) {
    throw new Error("Path escapes the workspace");
  }
  let cur = realRoot;
  for (const part of path.relative(realRoot, lexical).split(path.sep).filter(Boolean)) {
    const next = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(next);
    } catch {
      cur = next; // does not exist yet; later parts cannot exist either
      continue;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Symlinks are not allowed in the workspace: ${path.relative(realRoot, next)}`);
    }
    cur = next;
  }
  return lexical;
}

// --- Tree operations -----------------------------------------------------------------------

/** Relative file listing. Skips node_modules, .git, symlinks and (by default) .factory. */
export function walkFiles(
  dir: string,
  base: string,
  opts: { limit?: number; includeReserved?: boolean } = {},
  out: string[] = []
): string[] {
  const limit = opts.limit ?? Infinity;
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= limit) return out;
    if (entry.isSymbolicLink()) continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    if (entry.name === RESERVED_DIR && !opts.includeReserved) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, opts, out);
    else if (entry.isFile()) out.push(path.relative(base, full));
  }
  return out;
}

/**
 * Replace `dest` with a fresh copy of `src`. Skips .git and the reserved runtime folder.
 * Symlinks are skipped except inside node_modules (e.g. node_modules/.bin), where they are
 * preserved verbatim.
 */
export function copyWorkspace(
  src: string,
  dest: string,
  opts: { includeNodeModules?: boolean } = {}
): void {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (srcPath) => {
      const parts = path.relative(src, srcPath).split(path.sep).filter(Boolean);
      if (parts.includes(".git") || parts[0] === RESERVED_DIR) return false;
      if (parts.includes("node_modules")) return opts.includeNodeModules === true;
      return !fs.lstatSync(srcPath).isSymbolicLink();
    },
  });
}

/** Start a change with a copy of the deployed build. Does nothing when the workspace has files already. */
export function startFromBuild(baseTaskId: string, workspaceDir: string): void {
  if (walkFiles(workspaceDir, workspaceDir, { limit: 1 }).length > 0) return;
  const base = resolveSourceWorkspace({ sourceTaskId: baseTaskId });
  // Renamed into place, so a crash never leaves half a build that looks like a whole one
  const partial = `${workspaceDir}.partial`;
  copyWorkspace(base.dir, partial, { includeNodeModules: true });
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.renameSync(partial, workspaceDir);
}

const MIGRATION_RE = /(?:^|\/)migrations\/(?:.*\/)?(?:[^/]+\.sql|\d[^/]*)$/i;

/**
 * Migrations of the deployed build that a change edited or removed. The deployed database has already
 * run them, so the edit would never reach it.
 */
export function changedMigrations(baseDir: string, dir: string): string[] {
  return walkFiles(baseDir, baseDir).filter((rel) => {
    if (!MIGRATION_RE.test(rel.split(path.sep).join("/"))) return false;
    const now = path.join(dir, rel);
    return !fs.existsSync(now) || !fs.readFileSync(now).equals(fs.readFileSync(path.join(baseDir, rel)));
  });
}

/** Content hash of a source tree (ignores node_modules, .git, .factory, symlinks). */
export function hashTree(dir: string): string {
  const h = crypto.createHash("sha256");
  for (const rel of walkFiles(dir, dir)) {
    h.update(rel.split(path.sep).join("/"));
    h.update("\0");
    h.update(fs.readFileSync(path.join(dir, rel)));
    h.update("\0");
  }
  return h.digest("hex");
}

/** Plain-text snapshot of source files for an advisory review prompt. */
export function collectSnapshot(dir: string, maxBytes = 24_000): string {
  let used = 0;
  const chunks: string[] = [];
  for (const rel of walkFiles(dir, dir)) {
    if (!/\.(m?[jt]s|jsx|tsx|json|py|html|css|md|sh|ya?ml)$/i.test(rel)) continue;
    const body = fs.readFileSync(path.join(dir, rel), "utf-8");
    const chunk = `--- ${rel} ---\n${body}\n`;
    if (used + chunk.length > maxBytes) {
      chunks.push(`--- ${rel} --- (omitted: size budget reached)\n`);
      continue; // a smaller file may still fit
    }
    chunks.push(chunk);
    used += chunk.length;
  }
  return chunks.join("\n");
}

// --- Verification record (written by the runtime, never by a model) -------------------------

export interface VerificationRecord {
  command: string;
  image: string;
  /** Working directory the command ran in, relative to the workspace root ("" = root). */
  workdir: string;
  testsExecuted: number;
  /** hashTree() of the workspace at the moment verification passed. */
  treeHash: string;
  ranAt: string;
  devTaskId: string;
}

export function writeVerification(workspaceDir: string, rec: VerificationRecord): void {
  const dir = path.join(workspaceDir, RESERVED_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "verify.json"), JSON.stringify(rec, null, 2), "utf-8");
}

export function readVerification(workspaceDir: string): VerificationRecord | null {
  const file = path.join(workspaceDir, RESERVED_DIR, "verify.json");
  if (!fs.existsSync(file)) return null;
  try {
    const rec = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<VerificationRecord>;
    if (
      typeof rec.command === "string" &&
      typeof rec.treeHash === "string" &&
      typeof rec.testsExecuted === "number"
    ) {
      return {
        command: rec.command,
        image: rec.image ?? "node:22-alpine",
        workdir: rec.workdir ?? "",
        testsExecuted: rec.testsExecuted,
        treeHash: rec.treeHash,
        ranAt: rec.ranAt ?? "",
        devTaskId: rec.devTaskId ?? "",
      };
    }
  } catch {
    // fall through
  }
  return null;
}

// --- Test evidence -------------------------------------------------------------------------

/**
 * Number of tests a runner reports having executed (0 when none detected).
 * Understands node:test (TAP and spec), Jest, Vitest, pytest, mocha and unittest output.
 */
export function countTestsExecuted(output: string): number {
  const counts: number[] = [0];
  const grab = (re: RegExp, pick: (m: RegExpMatchArray) => number) => {
    for (const m of output.matchAll(re)) {
      const n = pick(m);
      if (Number.isFinite(n)) counts.push(n);
    }
  };
  grab(/^\s*#\s*tests\s+(\d+)/gim, (m) => Number(m[1])); // node:test (tap)
  grab(/^\s*ℹ\s*tests\s+(\d+)/gim, (m) => Number(m[1])); // node:test (spec)
  grab(/^\s*Tests:.*?(\d+)\s+total/gim, (m) => Number(m[1])); // jest
  grab(/^\s*Tests\s+.*\((\d+)\)/gim, (m) => Number(m[1])); // vitest
  grab(/Ran\s+(\d+)\s+tests?\s+in/gi, (m) => Number(m[1])); // unittest
  grab(/^=+\s.*\bin\s+[\d.]+s.*=+\s*$/gim, (m) => {
    // pytest summary line: "== 1 failed, 4 passed in 0.12s =="
    let n = 0;
    for (const x of m[0].matchAll(/(\d+)\s+(passed|failed)/gi)) n += Number(x[1]);
    return n;
  });
  const passing = [...output.matchAll(/(\d+)\s+passing/gi)].reduce((a, m) => a + Number(m[1]), 0);
  const failing = [...output.matchAll(/(\d+)\s+failing/gi)].reduce((a, m) => a + Number(m[1]), 0);
  counts.push(passing + failing); // mocha
  counts.push([...output.matchAll(/^\s*(?:not )?ok\s+\d+/gm)].length); // bare TAP lines
  return Math.max(...counts);
}

const RUNNER_RE =
  /(\bnode\s+(?:--[\w-]+(?:=\S+)?\s+)*--test\b|\bnpm\s+(?:run\s+)?(?:test|verify)\b|\bpnpm\s+(?:run\s+)?test\b|\byarn\s+test\b|\bnpx\s+(?:vitest|jest|mocha)\b|\b(?:vitest|jest|mocha|pytest)\b|\bpython3?\s+-m\s+(?:unittest|pytest)\b)/i;

/**
 * True when the runner never loaded a test file, e.g. `node --test tests/` on Node 22, which treats
 * the directory as a module. Node reports that as one failed test, but it says nothing about the
 * code. A missing module *inside* a loaded file has a non-empty requireStack and is not matched.
 */
export function runnerFailedToLoad(output: string): boolean {
  return /Cannot find module '[^']+'/.test(output) && /requireStack: \[\]/.test(output);
}

/** The declared services must match the code: the runtime only provides what is declared. */
function serviceProblems(dir: string): string[] {
  let declared: boolean;
  try {
    declared = readServices(dir).includes("postgres");
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }
  const used = walkFiles(dir, dir).some(
    (rel) =>
      /\.(?:[cm]?[jt]sx?|py|rb|go|java|kt|cs|php|sh|ya?ml|toml|prisma)$|(?:^|\/)(?:package\.json|Dockerfile)$/i.test(rel) &&
      fs.readFileSync(path.join(dir, rel), "utf-8").includes("DATABASE_URL")
  );
  if (used && !declared) {
    return [`the code reads DATABASE_URL, but no database is declared: add ${SERVICES_FILE} with {"services": ["postgres"]}`];
  }
  if (declared && !used) return [`${SERVICES_FILE} declares postgres, but no code connects to DATABASE_URL`];
  return [];
}

/** What stops a workspace from being deployed by deploy.ts (empty = deployable). */
export function deployabilityProblems(dir: string): string[] {
  return [...startProblems(dir), ...serviceProblems(dir)];
}

function startProblems(dir: string): string[] {
  if (fs.existsSync(path.join(dir, "Dockerfile"))) return [];
  const pkgFile = path.join(dir, "package.json");
  if (!fs.existsSync(pkgFile)) {
    return ["the build cannot be deployed: add a package.json with a `start` script (or a Dockerfile) in the workspace root"];
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf-8")) as { scripts?: { start?: unknown } };
    if (typeof pkg.scripts?.start === "string" && pkg.scripts.start.trim()) return [];
    return ["the build cannot be deployed: package.json has no `start` script"];
  } catch {
    return ["the build cannot be deployed: package.json is not valid JSON"];
  }
}

/** A command only counts as verification if it invokes a recognisable test runner. */
export function looksLikeTestRunner(command: string): boolean {
  return RUNNER_RE.test(command);
}
