import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ENV, getHostLanIp, GitProviderName, ROOT_DIR } from "./config.js";
import { upsertEnvironment } from "./db.js";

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
    fs.cpSync(sourceDir, deployDir, { recursive: true });
  }
  if (params.files) {
    stageFiles(deployDir, params.files);
  }

  const composeFile = path.join(deployDir, "docker-compose.yml");
  const dockerfile = path.join(deployDir, "Dockerfile");
  const pkgFile = path.join(deployDir, "package.json");

  if (!fs.existsSync(dockerfile) && fs.existsSync(pkgFile)) {
    fs.writeFileSync(
      dockerfile,
      `FROM node:22-alpine\nWORKDIR /app\nCOPY package*.json ./\nRUN npm install --omit=dev\nCOPY . .\nEXPOSE ${params.port}\nCMD ["npm", "start"]\n`,
      "utf-8"
    );
  }

  if (!fs.existsSync(composeFile)) {
    if (fs.existsSync(dockerfile)) {
      fs.writeFileSync(
        composeFile,
        `services:\n  app:\n    build: .\n    ports:\n      - "${params.port}:${params.port}"\n    environment:\n      - PORT=${params.port}\n      - DATABASE_URL=${ENV.databaseUrl.replace("localhost", "host.docker.internal")}\n    restart: unless-stopped\n`,
        "utf-8"
      );
    } else {
      throw new Error(
        `Missing docker-compose.yml in ${deployDir} for greenfield ${params.env} deploy.`
      );
    }
  }

  const projectName = `${params.env}-${params.appName}`;
  await execFileAsync("docker-compose", ["-p", projectName, "up", "-d", "--build"], {
    cwd: deployDir,
    timeout: 120_000,
  });

  const url = `http://${getHostLanIp()}:${params.port}`;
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
    details: `Started persistent ${params.env.toUpperCase()} stack \`${projectName}\` at ${url}`,
  };
}

function getGitAuthArgs(repoUrl: string): string[] {
  if (!ENV.gitToken || !repoUrl.startsWith("https://")) return [];
  const basic = Buffer.from(`x-access-token:${ENV.gitToken}`).toString("base64");
  return ["-c", `http.extraHeader=Authorization: Basic ${basic}`];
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
    const gitAuthArgs = getGitAuthArgs(repoUrl);
    const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

    if (!fs.existsSync(path.join(repoDir, ".git"))) {
      await execFileAsync("git", [...gitAuthArgs, "clone", repoUrl, repoDir], {
        env: gitEnv,
        timeout: 60_000,
      });
    } else {
      await execFileAsync("git", [...gitAuthArgs, "fetch", "origin"], {
        cwd: repoDir,
        env: gitEnv,
        timeout: 30_000,
      });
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
        filter: (src) => !src.includes(`${path.sep}node_modules`) && !src.includes(`${path.sep}.git`),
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
      await execFileAsync("git", [...gitAuthArgs, "push", "-u", "origin", branch], {
        cwd: repoDir,
        env: gitEnv,
        timeout: 60_000,
      });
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

export async function runDeploy(params: {
  taskId: string;
  spec: DeploySpec;
}): Promise<DeployResult> {
  const appName = safeAppName(params.spec.appName);
  const mode =
    params.spec.mode ?? (process.env.TARGET_REPO_URL ? "brownfield" : "greenfield");
  const ttlHours = params.spec.ttlHours ?? 72;

  const sourceTask = params.spec.sourceTaskId ?? params.taskId;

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

  const requestedPort = params.spec.port ?? 4100;
  const safePort = requestedPort === ENV.artifactsPort ? 4100 : requestedPort;

  return deployGreenfield({
    appName,
    env: params.spec.env,
    taskId: sourceTask,
    port: safePort,
    ttlHours,
    files: params.spec.files,
  });
}
