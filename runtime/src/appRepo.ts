import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ENV, ROOT_DIR } from "./config.js";
import { runRemoteGit } from "./gitRemote.js";
import { redactSecrets } from "./redact.js";
import { GENERATED_MARK } from "./services.js";
import { hashTree, RESERVED_DIR, walkFiles, workspaceDirFor } from "./workspaces.js";

const execFileAsync = promisify(execFile);

/**
 * One private GitHub repository per app, <GIT_ORG>/<app name>, with a commit on the default branch
 * for every version that passes QA. The owner is always the configured one: there is no default.
 *
 * Nothing is stored locally. A version commit is recognised by its trailers, and Factory-Tree must
 * match the commit's real content, so a merge or squash that mixes in human changes does not count.
 * When someone changed the default branch, a version goes to a branch of its own instead of undoing
 * their work.
 */

export interface RepoConfig {
  provider: string;
  owner: string;
  token: string;
  apiUrl: string;
  /** Set when all work goes to one existing repository; apps then get none of their own. */
  targetRepoUrl: string;
}

const envConfig = (): RepoConfig => ({
  provider: ENV.gitProvider,
  owner: ENV.gitOrg,
  token: ENV.gitToken,
  apiUrl: ENV.githubApiUrl,
  targetRepoUrl: ENV.targetRepoUrl,
});

export interface SaveResult {
  status: "saved" | "unchanged" | "branched" | "not_configured" | "failed";
  /** Page of the repository, and of the commit that holds this version. */
  repoUrl?: string;
  commitUrl?: string;
  branch?: string;
  /** Files kept out of the repository. */
  leftOut?: string[];
  /** The deployed version was committed first, because the repository was still empty. */
  importedDeployed?: boolean;
  /** Why nothing was saved, or what to know about it. */
  note?: string;
}

function configProblem(c: RepoConfig): string | undefined {
  if (c.provider !== "github") return `a repository per app needs GIT_PROVIDER=github (it is \`${c.provider}\`)`;
  const missing = [!c.owner && "GIT_ORG (your organization's GitHub account)", !c.token && "GIT_TOKEN"].filter(Boolean);
  if (missing.length) return `set ${missing.join(" and ")} in .env and restart the worker`;
  if (!/^[A-Za-z0-9_-]+$/.test(c.owner)) return "GIT_ORG must be the account name only, for example `acme`";
  return undefined;
}

// --- Secrets -----------------------------------------------------------------------------------

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/],
  ["a GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/],
  ["a Slack token", /\bx(?:ox[abeprs]|app)-[A-Za-z0-9-]{20,}/],
  ["a Google API key", /\bAIza[A-Za-z0-9_-]{35}/],
  ["an AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["an API key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/],
  ["an npm login", /_authToken\s*=\s*[A-Za-z0-9_-]{16,}/],
];

/** Credentials this installation really uses: the factory's own, and those of the deployed app. */
function knownSecrets(appName: string, token: string, deploymentsDir: string): string[] {
  const values = [token];
  for (const [key, value] of Object.entries(process.env)) {
    if (/(TOKEN|SECRET|PASSWORD|API_KEY)$/.test(key) && value && !value.includes("your-")) values.push(value);
  }
  try {
    values.push(decodeURIComponent(new URL(ENV.databaseUrl).password));
  } catch {
    // not a URL with a password in it
  }
  for (const env of ["uat", "prod"]) {
    const file = path.join(deploymentsDir, appName, `${env}.env`);
    if (!fs.existsSync(file)) continue;
    const password = fs.readFileSync(file, "utf-8").match(/^POSTGRES_PASSWORD=(.+)$/m)?.[1];
    if (password) values.push(password);
  }
  return values.filter((v) => v.length >= 12);
}

function findSecret(text: string, known: string[]): string | undefined {
  if (known.some((k) => text.includes(k))) return "a password or token of this installation";
  return SECRET_PATTERNS.find(([, re]) => re.test(text))?.[0];
}

class SecretInBuildError extends Error {}

/** Files that hold credentials by convention. */
export function holdsCredentials(file: string): boolean {
  const base = path.basename(file);
  if (/^\.env(\..+)?$/i.test(base)) return !/\.(example|sample|template)$/i.test(base);
  return (
    /\.(pem|key|p12|pfx|jks|keystore)$/i.test(base) ||
    /^(id_(rsa|dsa|ecdsa|ed25519)|\.netrc|\.pypirc|\.git-credentials)$/i.test(base)
  );
}

/** Copy what belongs in the repository from `src` to `dest`; returns what was left out. */
function copySource(src: string, dest: string, known: string[]): string[] {
  const leftOut: string[] = [];
  for (const rel of walkFiles(src, src)) {
    const text = fs.readFileSync(path.join(src, rel), "latin1");
    if (text.startsWith(GENERATED_MARK)) continue; // written by the deployment, not part of the app
    // A CI job written by an agent would run in the owner's account
    if (holdsCredentials(rel) || rel.split(path.sep).join("/").startsWith(".github/workflows/")) {
      leftOut.push(rel);
      continue;
    }
    const secret = findSecret(text, known);
    if (secret) throw new SecretInBuildError(`\`${rel}\` contains ${secret}`);
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.copyFileSync(path.join(src, rel), path.join(dest, rel));
  }
  return leftOut;
}

// --- GitHub ------------------------------------------------------------------------------------

interface GithubRepo {
  html_url: string;
  clone_url: string;
  default_branch: string;
  private: boolean;
  owner: { login: string };
}

async function github<T>(c: RepoConfig, route: string, body?: unknown): Promise<{ status: number; data: T; error: string }> {
  const resp = await fetch(`${c.apiUrl}${route}`, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${c.token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await resp.json().catch(() => ({}))) as T & { message?: string };
  return { status: resp.status, data, error: resp.ok ? "" : `GitHub answered ${resp.status}${data.message ? ` (${data.message})` : ""}` };
}

async function findOrCreateRepo(c: RepoConfig, appName: string): Promise<GithubRepo> {
  const sameOwner = (login: string) => login.toLowerCase() === c.owner.toLowerCase();
  const found = await github<GithubRepo>(c, `/repos/${c.owner}/${appName}`);
  if (found.status === 200) {
    // GitHub follows renames and transfers
    if (sameOwner(found.data.owner.login)) return found.data;
    throw new Error(`\`${c.owner}/${appName}\` has moved to another account, \`${found.data.owner.login}\``);
  }
  if (found.status !== 404) throw new Error(found.error);

  const account = await github<{ type?: string }>(c, `/users/${c.owner}`);
  if (account.status === 404) throw new Error(`there is no GitHub account \`${c.owner}\` (GIT_ORG)`);
  if (account.error) throw new Error(account.error);
  let route = `/orgs/${c.owner}/repos`;
  if (account.data.type === "User") {
    const me = await github<{ login?: string }>(c, "/user");
    if (me.error) throw new Error(me.error);
    if (!sameOwner(me.data.login ?? "")) {
      throw new Error(`\`${c.owner}\` (GIT_ORG) is a personal account and GIT_TOKEN belongs to a different one`);
    }
    route = "/user/repos";
  }
  const created = await github<GithubRepo>(c, route, {
    name: appName,
    private: true,
    description: "Built by agent-org. Every version that passed QA is a commit.",
  });
  if (created.status === 403 || created.status === 404) {
    throw new Error(`GIT_TOKEN may not create repositories in \`${c.owner}\`: ${created.error}`);
  }
  if (created.status === 422) {
    throw new Error(`could not create \`${c.owner}/${appName}\`; it may exist without GIT_TOKEN having access to it: ${created.error}`);
  }
  if (created.error) throw new Error(created.error);
  if (!created.data.private) throw new Error(`GitHub created \`${c.owner}/${appName}\` as a public repository, so no code was pushed`);
  return created.data;
}

// --- Commits -----------------------------------------------------------------------------------

/** Settings of the person running the worker (hooks, signing, ignores) must not change a version. */
const NEUTRAL = ["core.hooksPath=/dev/null", "core.excludesFile=/dev/null", "core.autocrlf=false", "commit.gpgSign=false"].flatMap(
  (o) => ["-c", o]
);

/**
 * Remote access uses GIT_TOKEN and nothing else: no saved login, and no personal rule that rewrites
 * the address to SSH (git applies the longest matching rule, which is this one).
 */
const remoteOptions = (url: string) =>
  ["credential.helper=", `url.${url}.insteadOf=${url}`, `url.${url}.pushInsteadOf=${url}`].flatMap((o) => ["-c", o]);

interface Version {
  dir: string;
  subject: string;
  devTaskId?: string;
}

/** Commit the content of a version on top of `parent` without touching a branch. */
async function commitVersion(p: {
  gitDir: string;
  tmp: string;
  version: Version;
  appName: string;
  known: string[];
  parent?: string;
}): Promise<{ sha: string; tree: string; leftOut: string[] }> {
  const workTree = fs.mkdtempSync(path.join(p.tmp, "tree-"));
  const leftOut = copySource(p.version.dir, workTree, p.known);
  const env = {
    ...process.env,
    GIT_INDEX_FILE: `${workTree}.index`,
    GIT_AUTHOR_NAME: ENV.gitAuthorName,
    GIT_AUTHOR_EMAIL: ENV.gitAuthorEmail,
    GIT_COMMITTER_NAME: ENV.gitAuthorName,
    GIT_COMMITTER_EMAIL: ENV.gitAuthorEmail,
  };
  const git = async (...args: string[]) =>
    (await execFileAsync("git", [...NEUTRAL, `--git-dir=${p.gitDir}`, `--work-tree=${workTree}`, ...args], { env, cwd: workTree })).stdout.trim();
  await git("add", "-A");
  const tree = await git("write-tree");
  const subject = p.version.subject.replace(/\s+/g, " ").trim().slice(0, 120);
  const message = [
    !subject || findSecret(subject, p.known) ? `New version of ${p.appName}` : subject,
    "",
    ...(p.version.devTaskId ? [`Factory-Task: ${p.version.devTaskId}`] : []),
    `Factory-App: ${p.appName}`,
    `Factory-Tree: ${tree}`,
  ].join("\n");
  const sha = await git("commit-tree", tree, ...(p.parent ? ["-p", p.parent] : []), "-m", message);
  return { sha, tree, leftOut };
}

/** Newest version commit on the default branch, if any. */
async function lastVersion(gitDir: string, appName: string): Promise<{ sha: string; tree: string } | undefined> {
  const { stdout } = await execFileAsync(
    "git",
    [
      `--git-dir=${gitDir}`,
      "log",
      "--format=%H %T %(trailers:key=Factory-App,valueonly,separator=%x2C) %(trailers:key=Factory-Tree,valueonly,separator=%x2C)",
      "HEAD",
    ],
    { maxBuffer: 64 * 1024 * 1024 }
  );
  for (const line of stdout.split("\n")) {
    const [sha, tree, app, recorded] = line.split(" ");
    if (app === appName && recorded === tree) return { sha, tree };
  }
  return undefined;
}

const deployedDir = (deploymentsDir: string, appName: string) =>
  ["uat", "prod"].map((env) => path.join(deploymentsDir, appName, env)).find((dir) => walkFiles(dir, dir, { limit: 1 }).length > 0);

interface SaveParams {
  appName: string;
  /** Left out to save only what is deployed, for an app that has no repository yet. */
  version?: Version;
  config?: RepoConfig;
  deploymentsDir?: string;
}

async function save(p: SaveParams, c: RepoConfig): Promise<SaveResult> {
  const deploymentsDir = p.deploymentsDir ?? path.join(ROOT_DIR, "deployments");
  const known = knownSecrets(p.appName, c.token, deploymentsDir);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-org-repo-"));
  try {
    // Checked before a repository is created, so a refused build leaves nothing behind
    if (p.version) copySource(p.version.dir, path.join(tmp, "check"), known);
    const repo = await findOrCreateRepo(c, p.appName);
    const url = repo.clone_url;
    const gitDir = path.join(tmp, "repo.git");
    await runRemoteGit([...remoteOptions(url), "clone", "--bare", url, gitDir], { repoUrl: url, timeout: 120_000, token: c.token });
    const push = (sha: string, branch: string) =>
      runRemoteGit([...NEUTRAL, ...remoteOptions(url), `--git-dir=${gitDir}`, "push", url, `${sha}:refs/heads/${branch}`], {
        repoUrl: url,
        timeout: 120_000,
        token: c.token,
      });
    const head = await execFileAsync("git", [`--git-dir=${gitDir}`, "rev-parse", "--verify", "--quiet", "HEAD"]).then(
      (r) => r.stdout.trim(),
      () => undefined
    );
    const result = (status: SaveResult["status"], sha: string, extra: Partial<SaveResult> = {}): SaveResult => ({
      status,
      repoUrl: repo.html_url,
      commitUrl: `${repo.html_url}/commit/${sha}`,
      branch: repo.default_branch,
      ...extra,
    });

    let last = head ? await lastVersion(gitDir, p.appName) : undefined;
    if (head && !last) throw new Error(`\`${c.owner}/${p.appName}\` already holds other code, so nothing was changed there`);
    if (!head && !repo.private) throw new Error(`\`${c.owner}/${p.appName}\` is a public repository, so no code was pushed`);

    // First save of an app that was deployed before it had a repository: keep that version too
    let imported: { sha: string; tree: string; leftOut: string[] } | undefined;
    let importNote: string | undefined;
    const deployed = last ? undefined : deployedDir(deploymentsDir, p.appName);
    if (deployed) {
      const version = { dir: deployed, subject: "Version deployed before this repository existed" };
      try {
        imported = await commitVersion({ gitDir, tmp, version, appName: p.appName, known });
        last = imported;
      } catch (err) {
        if (!(err instanceof SecretInBuildError) || !p.version) throw err;
        importNote = `The version deployed earlier was not added, because ${err.message}.`;
      }
    }

    if (!p.version) {
      if (!last) throw new Error(`\`${p.appName}\` has no deployed version`);
      if (!imported) return result("unchanged", last.sha);
      await push(imported.sha, repo.default_branch);
      return result("saved", imported.sha, { leftOut: imported.leftOut, importedDeployed: true });
    }

    const next = await commitVersion({ gitDir, tmp, version: p.version, appName: p.appName, known, parent: last?.sha });
    const extra = { leftOut: next.leftOut, importedDeployed: Boolean(imported), note: importNote };
    if (last?.tree === next.tree) {
      if (!imported) return result("unchanged", last.sha, extra);
      await push(last.sha, repo.default_branch);
      return result("saved", last.sha, extra);
    }
    if (!head || head === last?.sha) {
      await push(next.sha, repo.default_branch);
      return result("saved", next.sha, extra);
    }
    // Someone else committed after the last version
    const branch = `factory/version-${next.tree.slice(0, 12)}`;
    const existing = await execFileAsync("git", [`--git-dir=${gitDir}`, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(
      (r) => r.stdout.trim(),
      () => undefined
    );
    if (!existing) await push(next.sha, branch);
    return result("branched", existing ?? next.sha, { ...extra, branch });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Save a version of an app in its own repository. Returns null when TARGET_REPO_URL is in use.
 * Never throws: a version that could not be saved must not stop a release. Saves run one at a time.
 */
export function saveAppVersion(p: SaveParams): Promise<SaveResult | null> {
  const c = p.config ?? envConfig();
  if (c.targetRepoUrl) return Promise.resolve(null);
  const problem = configProblem(c);
  if (problem) return Promise.resolve({ status: "not_configured", note: problem });
  const run = queue.then(() => save(p, c)).catch((err): SaveResult => {
    const note = redactSecrets(err instanceof Error ? err.message : String(err), [c.token]).slice(0, 600);
    console.warn(`Could not save ${p.appName} to its repository: ${note}`);
    return { status: "failed", note };
  });
  queue = run;
  return run;
}

// --- QA-passed versions --------------------------------------------------------------------------

interface QaPass {
  /** Decides the repository, also when the version is saved later. */
  appName: string;
  /** hashTree() of the build QA tested. */
  treeHash: string;
  subject: string;
}

const qaPassFile = (devTaskId: string) => path.join(workspaceDirFor("development", devTaskId), RESERVED_DIR, "qa-passed.json");

/** Remember which content of a Development workspace passed QA. */
export function recordQaPass(devTaskId: string, pass: QaPass): void {
  const file = qaPassFile(devTaskId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(pass, null, 2), "utf-8");
}

/** Save the version of a Development task that passed QA; null when none did. */
export async function saveQaPassedVersion(
  devTaskId: string,
  opts: Pick<SaveParams, "config" | "deploymentsDir"> = {}
): Promise<SaveResult | null> {
  const file = qaPassFile(devTaskId);
  if (!fs.existsSync(file)) return null;
  const pass = JSON.parse(fs.readFileSync(file, "utf-8")) as QaPass;
  const dir = workspaceDirFor("development", devTaskId);
  if ((opts.config ?? envConfig()).targetRepoUrl) return null;
  if (hashTree(dir) !== pass.treeHash) return { status: "failed", note: "the build has changed since it passed QA" };
  return saveAppVersion({ ...opts, appName: pass.appName, version: { dir, subject: pass.subject, devTaskId } });
}

/** One Slack message part about a save. */
export function describeSave(r: SaveResult): string {
  if (r.status === "not_configured") return `:file_folder: This version is not in a Git repository. To give every app its own private one, ${r.note}.`;
  if (r.status === "failed") return `:warning: This version was not saved to the app's repository: ${r.note}`;
  return [
    r.status === "branched"
      ? `:file_folder: Someone changed the app's repository since the last version, so this one is on the branch \`${r.branch}\` for you to merge: ${r.commitUrl}`
      : `:file_folder: Code of this version: ${r.commitUrl}`,
    r.leftOut?.length ? `Left out: ${r.leftOut.slice(0, 10).map((f) => `\`${f}\``).join(", ")}.` : "",
    r.note ?? "",
  ]
    .filter(Boolean)
    .join(" ");
}
