import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { ENV, getHostLanIp, GitProviderName, ROOT_DIR } from "./config.js";
import { RESERVED_DIR, resolveSourceWorkspace, walkFiles } from "./workspaces.js";
import { EnvironmentRecord, listEnvironments, upsertEnvironment } from "./db.js";
import { describeSave, holdsCredentials, saveQaPassedVersion } from "./appRepo.js";
import { runRemoteGit } from "./gitRemote.js";
import { redactSecrets } from "./redact.js";
import { composeFor, ensureDatabaseEnvFile, GENERATED_MARK, readServices } from "./services.js";

const execFileAsync = promisify(execFile);

export interface DeploySpec {
  appName: string;
  env: "uat" | "prod";
  mode?: "greenfield" | "brownfield";
  port?: number;
  ttlHours?: number;
  sourceTaskId?: string;
  repoUrl?: string;
  branch?: string;
  commitMessage?: string;
  files?: Record<string, string>;
}

export interface DeployResult {
  appName: string;
  env: "uat" | "prod";
  mode: "greenfield" | "brownfield";
  url?: string;
  prUrl?: string;
  details: string;
}

function safeAppName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

/**
 * Decide which Development build a deployment ships. The build QA just passed wins; otherwise a
 * requested id counts only if it belongs to this root task. Never guess between several builds.
 */
export function pickDeploySource(p: {
  releaseSourceTaskId?: string;
  requested?: string;
  devTaskIds: string[];
}): { taskId?: string; error?: string } {
  if (p.releaseSourceTaskId) return { taskId: p.releaseSourceTaskId };
  if (p.requested && p.devTaskIds.includes(p.requested)) return { taskId: p.requested };
  if (p.devTaskIds.length > 1) {
    return {
      error: `this request has ${p.devTaskIds.length} Development builds (${p.devTaskIds.join(", ")}); set \`sourceTaskId\` to the one to deploy`,
    };
  }
  return { taskId: p.devTaskIds[0] ?? p.requested };
}

function isGeneratedOrMissing(file: string): boolean {
  return !fs.existsSync(file) || fs.readFileSync(file, "utf-8").startsWith(GENERATED_MARK);
}

const FIRST_PORT = 4100;
const LAST_PORT = 4999;

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "0.0.0.0", () => probe.close(() => resolve(true)));
  });
}

/** An environment keeps its port across deployments; a new one gets the first port nobody uses. */
export async function choosePort(p: {
  appName: string;
  env: "uat" | "prod";
  preferred: number;
  environments: Array<Pick<EnvironmentRecord, "app_name" | "env" | "mode" | "url">>;
  reserved: Map<string, number>;
  isFree?: (port: number) => Promise<boolean>;
}): Promise<number> {
  const isFree = p.isFree ?? isPortFree;
  const key = `${p.env}-${p.appName}`;
  const taken = new Set<number>([ENV.artifactsPort]);
  for (const [k, port] of p.reserved) if (k !== key) taken.add(port);
  for (const e of p.environments) {
    const port = e.mode === "greenfield" && e.url ? Number(new URL(e.url).port) : 0;
    if (!port) continue;
    if (e.app_name === p.appName && e.env === p.env) return port;
    taken.add(port);
  }
  const candidates = [p.preferred];
  for (let port = FIRST_PORT; port <= LAST_PORT; port++) candidates.push(port);
  for (const port of candidates) if (!taken.has(port) && (await isFree(port))) return port;
  throw new Error(`No free port between ${FIRST_PORT} and ${LAST_PORT} for ${key}.`);
}

/** Ports handed out by this process, so deployments running at the same time cannot collide. */
const reservedPorts = new Map<string, number>();
let portQueue: Promise<unknown> = Promise.resolve();

function reservePort(appName: string, env: "uat" | "prod", preferred: number): Promise<number> {
  const next = portQueue.then(async () => {
    const environments = await listEnvironments();
    const port = await choosePort({ appName, env, preferred, environments, reserved: reservedPorts });
    reservedPorts.set(`${env}-${appName}`, port);
    return port;
  });
  portQueue = next.catch(() => {});
  return next;
}

function stageFiles(dir: string, files: Record<string, string>) {
  for (const [relPath, content] of Object.entries(files)) {
    const target = path.resolve(dir, relPath);
    if (!target.startsWith(dir + path.sep)) {
      throw new Error(`Invalid file path: ${relPath}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf-8");
  }
}

const DEPLOY_TIMEOUT_MS = 10 * 60_000;

/**
 * Remove files an earlier deployment shipped that the new build no longer has. A leftover migration,
 * for example, would still run. Files the deployment itself created are not touched.
 */
export function removeStaleFiles(sourceDir: string, deployDir: string, listFile: string): void {
  const shipped = walkFiles(sourceDir, sourceDir);
  if (fs.existsSync(listFile)) {
    const keep = new Set(shipped);
    for (const rel of JSON.parse(fs.readFileSync(listFile, "utf-8")) as string[]) {
      if (!keep.has(rel)) fs.rmSync(path.join(deployDir, rel), { force: true });
    }
  }
  fs.writeFileSync(listFile, JSON.stringify(shipped), "utf-8");
}

const COMPOSE_FILE = "docker-compose.yml";

/** Names the file, because Compose would otherwise prefer or merge compose.yaml and override files of the app. */
const composeArgs = (projectName: string) => ["-p", projectName, "-f", COMPOSE_FILE];

/**
 * The stack is always the runtime's own. A Compose file that came with the build is replaced: its
 * ports clash with other apps and the factory, and it brings its own passwords and database.
 */
export function writeStack(p: { deployDir: string; env: "uat" | "prod"; port: number }): void {
  const services = readServices(p.deployDir);
  // Next to the build folder, so the password is not copied into the app's image
  const envFile = path.resolve(p.deployDir, "..", `${p.env}.env`);
  if (services.includes("postgres")) ensureDatabaseEnvFile(envFile);
  fs.writeFileSync(
    path.join(p.deployDir, COMPOSE_FILE),
    `${GENERATED_MARK}\n${composeFor({ port: p.port, services, envFile: `../${path.basename(envFile)}` })}`,
    "utf-8"
  );
}

/** "Started" is not "working": a failing migration, for example, only shows after the start. */
export async function waitUntilAnswering(p: {
  port: number;
  projectName: string;
  deployDir: string;
  timeoutMs?: number;
}): Promise<void> {
  const deadline = Date.now() + (p.timeoutMs ?? 60_000);
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${p.port}`, { signal: AbortSignal.timeout(3000), redirect: "manual" });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  const logs = await execFileAsync("docker-compose", [...composeArgs(p.projectName), "logs", "--no-color", "--tail", "30", "app"], {
    cwd: p.deployDir,
    timeout: 30_000,
  }).then(
    (r) => r.stdout,
    () => "(no logs)"
  );
  throw new Error(redactSecrets(`\`${p.projectName}\` was started but does not answer on port ${p.port}. App log:\n${logs.slice(-1500)}`));
}

/** Greenfield: run persistent docker compose stack (uat-<app> or prod-<app>). */
async function deployGreenfield(params: {
  appName: string;
  env: "uat" | "prod";
  taskId: string;
  port: number;
  ttlHours: number;
  files?: Record<string, string>;
}): Promise<DeployResult> {
  const safeTaskId = params.taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const sourceDir = path.resolve(ROOT_DIR, "workspaces", "development", safeTaskId);
  const deployDir = path.resolve(ROOT_DIR, "deployments", params.appName, params.env);
  fs.mkdirSync(deployDir, { recursive: true });

  // Copy from dev sandbox workspace if present, then overlay any provided files
  if (fs.existsSync(sourceDir)) {
    removeStaleFiles(sourceDir, deployDir, path.resolve(deployDir, "..", `${params.env}.files.json`));
    // Never ship runtime bookkeeping (.factory/verify.json) or git metadata
    fs.cpSync(sourceDir, deployDir, {
      recursive: true,
      filter: (src) => !src.split(path.sep).some((seg) => seg === RESERVED_DIR || seg === ".git"),
    });
  }
  if (params.files) {
    stageFiles(deployDir, params.files);
  }

  const dockerfile = path.join(deployDir, "Dockerfile");
  const pkgFile = path.join(deployDir, "package.json");

  if (isGeneratedOrMissing(dockerfile) && fs.existsSync(pkgFile)) {
    fs.writeFileSync(
      dockerfile,
      `${GENERATED_MARK}\nFROM node:22-alpine\nWORKDIR /app\nCOPY package*.json ./\nRUN npm install --omit=dev\nCOPY . .\nEXPOSE ${params.port}\nCMD ["npm", "start"]\n`,
      "utf-8"
    );
  }

  if (!fs.existsSync(dockerfile)) {
    throw new Error(
      `Cannot deploy ${params.appName}: the build has no package.json or Dockerfile. Ask Development to add a package.json with a start script.`
    );
  }
  writeStack({ deployDir, env: params.env, port: params.port });

  const projectName = `${params.env}-${params.appName}`;
  await execFileAsync("docker-compose", [...composeArgs(projectName), "up", "-d", "--build", "--remove-orphans"], {
    cwd: deployDir,
    timeout: DEPLOY_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  await waitUntilAnswering({ port: params.port, projectName, deployDir });

  const url = `http://${getHostLanIp()}:${params.port}`;

  // Normally saved when QA passed; this catches up when that save failed
  const save = await saveQaPassedVersion(params.taskId);
  const saveNote = save && save.status !== "not_configured" ? describeSave(save) : "";

  await upsertEnvironment({
    appName: params.appName,
    env: params.env,
    mode: "greenfield",
    url,
    status: "active",
    ttlHours: params.env === "uat" ? params.ttlHours : undefined,
  });

  return {
    appName: params.appName,
    env: params.env,
    mode: "greenfield",
    url,
    details: [
      `Started persistent ${params.env.toUpperCase()} stack \`${projectName}\` at ${url}`,
      saveNote,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

async function createPullRequest(params: {
  provider: GitProviderName;
  repoUrl: string;
  repoDir: string;
  branch: string;
  baseBranch: string;
  title: string;
  body: string;
}): Promise<string | undefined> {
  const token = ENV.gitToken;

  if (params.provider === "github" && token) {
    const m = params.repoUrl.match(/github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/);
    if (m) {
      const resp = await fetch(`https://api.github.com/repos/${m[1]}/${m[2]}/pulls`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: params.title,
          body: params.body,
          head: params.branch,
          base: params.baseBranch,
        }),
      });
      if (resp.ok) {
        const data = (await resp.json()) as { html_url?: string };
        return data.html_url;
      }
    }
  }

  if (params.provider === "gitlab" && token) {
    const m = params.repoUrl.match(/https?:\/\/([^/]+)\/(.+?)(?:\.git)?$/);
    if (m) {
      const projectPath = encodeURIComponent(m[2]);
      const resp = await fetch(
        `https://${m[1]}/api/v4/projects/${projectPath}/merge_requests`,
        {
          method: "POST",
          headers: {
            "PRIVATE-TOKEN": token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            source_branch: params.branch,
            target_branch: params.baseBranch,
            title: params.title,
            description: params.body,
          }),
        }
      );
      if (resp.ok) {
        const data = (await resp.json()) as { web_url?: string };
        return data.web_url;
      }
    }
  }

  if (params.provider === "bitbucket" && token) {
    const m = params.repoUrl.match(/bitbucket\.org[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/);
    if (m) {
      const resp = await fetch(
        `https://api.bitbucket.org/2.0/repositories/${m[1]}/${m[2]}/pullrequests`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            title: params.title,
            description: params.body,
            source: { branch: { name: params.branch } },
            destination: { branch: { name: params.baseBranch } },
          }),
        }
      );
      if (resp.ok) {
        const data = (await resp.json()) as { links?: { html?: { href?: string } } };
        return data.links?.html?.href;
      }
    }
  }

  // Fallback to gh CLI if installed for GitHub
  if (params.provider === "github") {
    try {
      const { stdout: prOut } = await execFileAsync(
        "gh",
        ["pr", "create", "--title", params.title, "--body", params.body, "--head", params.branch],
        { cwd: params.repoDir, timeout: 30_000 }
      );
      return prOut.trim();
    } catch {
      return undefined;
    }
  }

  return undefined;
}

/** Brownfield: branch, commit, push, and open PR (or trigger customer CI/CD webhook). */
async function deployBrownfield(params: {
  appName: string;
  env: "uat" | "prod";
  taskId: string;
  repoUrl?: string;
  branch?: string;
  commitMessage?: string;
  ttlHours: number;
  files?: Record<string, string>;
}): Promise<DeployResult> {
  const webhookUrl =
    params.env === "uat"
      ? process.env.UAT_DEPLOY_WEBHOOK_URL
      : process.env.PROD_PROMOTE_WEBHOOK_URL;

  const repoUrl = params.repoUrl || ENV.targetRepoUrl;
  const branch = params.branch || `agent/${params.taskId.replace(/[^a-zA-Z0-9._-]/g, "-")}`;
  let prUrl: string | undefined;
  let gitSha: string | undefined;

  if (repoUrl) {
    const repoDir = path.resolve(ROOT_DIR, "workspaces", "repos", params.appName);
    fs.mkdirSync(path.dirname(repoDir), { recursive: true });

    if (!fs.existsSync(path.join(repoDir, ".git"))) {
      await runRemoteGit(["clone", repoUrl, repoDir], { repoUrl, timeout: 60_000 });
    } else {
      await runRemoteGit(["fetch", "origin"], { repoUrl, cwd: repoDir, timeout: 30_000 });
    }

    await execFileAsync("git", ["config", "user.name", ENV.gitAuthorName], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", ENV.gitAuthorEmail], { cwd: repoDir });
    await execFileAsync("git", ["checkout", "-B", branch], { cwd: repoDir });

    // Copy verified Dev sandbox workspace files into the target repo (excluding node_modules/.git)
    const safeTaskId = params.taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const devWorkspace = path.resolve(ROOT_DIR, "workspaces", "development", safeTaskId);
    if (fs.existsSync(devWorkspace)) {
      fs.cpSync(devWorkspace, repoDir, {
        recursive: true,
        filter: (src) =>
          !src.includes(`${path.sep}node_modules`) &&
          !holdsCredentials(src) &&
          !src.split(path.sep).some((seg) => seg === ".git" || seg === RESERVED_DIR),
      });
    }

    if (params.files) stageFiles(repoDir, params.files);

    await execFileAsync("git", ["add", "-A"], { cwd: repoDir });
    const { stdout: statusOut } = await execFileAsync("git", ["status", "--porcelain"], {
      cwd: repoDir,
    });
    const commitMsg =
      params.commitMessage ??
      `feat(${params.appName}): ${params.appName} [task:${params.taskId}]`;
    if (statusOut.trim()) {
      await execFileAsync("git", ["commit", "-m", commitMsg], { cwd: repoDir });
      await runRemoteGit(["push", "-u", "origin", branch], { repoUrl, cwd: repoDir, timeout: 60_000 });
    }

    const { stdout: shaOut } = await execFileAsync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoDir,
    });
    gitSha = shaOut.trim();

    prUrl = await createPullRequest({
      provider: ENV.gitProvider,
      repoUrl,
      repoDir,
      branch,
      baseBranch: ENV.gitBaseBranch,
      title: commitMsg,
      body: `Automated PR for \`${params.appName}\`.\n\n- **Task ID**: \`${params.taskId}\`\n- **Branch**: \`${branch}\`\n- **Commit**: \`${gitSha}\``,
    });
  }

  let deployedUrl: string | undefined;
  if (webhookUrl) {
    const resp = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        appName: params.appName,
        env: params.env,
        branch,
        gitSha,
        prUrl,
      }),
    });
    if (resp.ok) {
      const body = (await resp.json().catch(() => ({}))) as { url?: string };
      deployedUrl = body.url;
    }
  }

  await upsertEnvironment({
    appName: params.appName,
    env: params.env,
    mode: "brownfield",
    url: deployedUrl,
    gitBranch: branch,
    gitSha,
    prUrl,
    status: "active",
    ttlHours: params.env === "uat" ? params.ttlHours : undefined,
  });

  return {
    appName: params.appName,
    env: params.env,
    mode: "brownfield",
    url: deployedUrl,
    prUrl,
    details: [
      `Brownfield ${params.env.toUpperCase()} trigger completed for \`${params.appName}\``,
      gitSha ? `Commit: \`${gitSha}\` on \`${branch}\`` : "",
      prUrl ? `PR: ${prUrl}` : "",
      deployedUrl ? `URL: ${deployedUrl}` : "",
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

/** With TARGET_REPO_URL only. Apps with a repo of their own are saved by appRepo.ts once QA passes. */
export async function commitDevSandboxToPr(params: {
  appName: string;
  taskId: string;
  commitMessage?: string;
}): Promise<{ repoUrl?: string; branch?: string; gitSha?: string; prUrl?: string }> {
  const appName = safeAppName(params.appName);
  const repoUrl = ENV.targetRepoUrl;
  if (!repoUrl) return {};

  const res = await deployBrownfield({
    appName,
    env: "uat",
    taskId: params.taskId,
    repoUrl,
    commitMessage: params.commitMessage,
    ttlHours: 72,
  });
  return { repoUrl, prUrl: res.prUrl, branch: `agent/${params.taskId.replace(/[^a-zA-Z0-9._-]/g, "-")}` };
}

export async function runDeploy(params: {
  taskId: string;
  spec: DeploySpec;
}): Promise<DeployResult> {
  const appName = safeAppName(params.spec.appName);
  const mode =
    params.spec.mode ?? (process.env.TARGET_REPO_URL ? "brownfield" : "greenfield");
  const ttlHours = params.spec.ttlHours ?? 72;

  const sourceTask = params.spec.sourceTaskId ?? params.taskId;

  // Deploying "nothing" must be an error, not an empty app. Overlay-only deploys (explicit files) are allowed.
  if (!params.spec.files || Object.keys(params.spec.files).length === 0) {
    resolveSourceWorkspace({ sourceTaskId: sourceTask });
  }

  if (mode === "brownfield") {
    return deployBrownfield({
      appName,
      env: params.spec.env,
      taskId: sourceTask,
      repoUrl: params.spec.repoUrl,
      branch: params.spec.branch,
      commitMessage: params.spec.commitMessage,
      ttlHours,
      files: params.spec.files,
    });
  }

  const port = await reservePort(appName, params.spec.env, params.spec.port ?? FIRST_PORT);

  return deployGreenfield({
    appName,
    env: params.spec.env,
    taskId: sourceTask,
    port,
    ttlHours,
    files: params.spec.files,
  });
}
