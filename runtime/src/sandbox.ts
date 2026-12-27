import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { QA_BROWSER_IMAGE } from "./qaBrowser.js";
import { SANDBOX_DATABASE_URL, ServiceName, startSandboxPostgres } from "./services.js";
import {
  BASE_DIR,
  copyWorkspace,
  resolveInside,
  resolveSourceWorkspace,
  safeId,
  workspaceDirFor,
} from "./workspaces.js";

const ALLOWED_IMAGES = new Set([
  "node:22-alpine",
  "python:3.12-alpine",
  "alpine:3.20",
  "ubuntu:24.04",
  QA_BROWSER_IMAGE,
]);

export interface SandboxSpec {
  image?: string;
  /** "<department>/<taskId>" copied to /workspace/app. Throws if it does not exist. */
  sourceWorkspace?: string;
  allowNetwork?: boolean; // defaults to false (--network=none); set true when installs/downloads are needed
  files?: Record<string, string>;
  command: string;
  /** Working directory relative to /workspace (e.g. "app"). Defaults to /workspace. */
  workdir?: string;
  /** Mount <workspace>/app read-only so the code under test cannot be modified (QA). */
  readOnlyApp?: boolean;
  /** Services the build declares (services.ts). Each command gets fresh, empty ones. */
  services?: ServiceName[];
}

export interface SandboxResult {
  workspaceDir: string;
  image: string;
  exitCode: number;
  /** Display-sized (head + tail) output. */
  stdout: string;
  stderr: string;
  /** stdout + stderr, up to 256 KB, used for parsing test summaries. */
  fullOutput: string;
}

/** Keeps the head and the tail of a stream so end-of-run summaries are never cut off. */
export class OutputCollector {
  private head = "";
  private tail = "";
  private total = 0;
  private full = "";
  constructor(
    private readonly headMax = 2500,
    private readonly tailMax = 3500,
    private readonly fullMax = 256 * 1024
  ) {}

  push(chunk: string): void {
    this.total += chunk.length;
    if (this.full.length < this.fullMax) this.full += chunk.slice(0, this.fullMax - this.full.length);
    if (this.head.length < this.headMax) {
      const take = chunk.slice(0, this.headMax - this.head.length);
      this.head += take;
      chunk = chunk.slice(take.length);
    }
    if (chunk) this.tail = (this.tail + chunk).slice(-this.tailMax);
  }

  render(): string {
    if (this.total <= this.headMax + this.tailMax) return this.head + this.tail;
    const omitted = this.total - this.head.length - this.tail.length;
    return `${this.head}\n…[${omitted} chars omitted]…\n${this.tail}`;
  }

  get raw(): string {
    return this.full;
  }
}

export function buildDockerArgs(p: {
  containerName: string;
  networkMode: "none" | "bridge";
  /** Container of the sandbox database; its offline network is shared instead of networkMode. */
  databaseContainer?: string;
  workspaceDir: string;
  image: string;
  command: string;
  workdir?: string;
  readOnlyApp?: boolean;
  /** Also mount <workspace>/base, the version that is deployed now. */
  readOnlyBase?: boolean;
}): string[] {
  const workdir = p.workdir ? p.workdir.replace(/^\/+|\/+$/g, "") : "";
  if (workdir && (!/^[a-zA-Z0-9._/-]+$/.test(workdir) || workdir.split("/").includes(".."))) {
    throw new Error(`Invalid sandbox workdir: ${p.workdir}`);
  }
  // Chromium needs more memory and processes than a plain test run
  const browser = p.image === QA_BROWSER_IMAGE;
  const mounts = ["-v", `${p.workspaceDir}:/workspace`];
  if (p.readOnlyApp) mounts.push("-v", `${path.join(p.workspaceDir, "app")}:/workspace/app:ro`);
  if (p.readOnlyBase) mounts.push("-v", `${path.join(p.workspaceDir, BASE_DIR)}:/workspace/${BASE_DIR}:ro`);
  return [
    "run",
    "--rm",
    "--name",
    p.containerName,
    `--network=${p.databaseContainer ? `container:${p.databaseContainer}` : p.networkMode}`,
    ...(p.databaseContainer ? ["-e", `DATABASE_URL=${SANDBOX_DATABASE_URL}`] : []),
    "--security-opt=no-new-privileges",
    "--cap-drop=ALL",
    "--cap-add=CHOWN",
    "--cap-add=DAC_OVERRIDE",
    "--cap-add=FOWNER",
    "--cap-add=SETUID",
    "--cap-add=SETGID",
    `--pids-limit=${browser ? 512 : 128}`,
    `--memory=${browser ? "1g" : "512m"}`,
    "--cpus=1",
    ...mounts,
    "-w",
    workdir ? `/workspace/${workdir}` : "/workspace",
    p.image,
    "sh",
    "-c",
    p.command,
  ];
}

export async function runInDockerSandbox(params: {
  department: string;
  taskId: string;
  spec: SandboxSpec;
  timeoutMs?: number;
}): Promise<SandboxResult> {
  const safeTaskId = safeId(params.taskId);
  const workspaceDir = workspaceDirFor(params.department, params.taskId);
  fs.mkdirSync(workspaceDir, { recursive: true });

  // Stage the upstream workspace into /workspace/app. A missing or empty source is a hard
  // error (WorkspaceNotFoundError, non-retryable) instead of silently testing nothing.
  if (params.spec.sourceWorkspace) {
    const src = resolveSourceWorkspace({ requested: params.spec.sourceWorkspace });
    copyWorkspace(src.dir, path.join(workspaceDir, "app"), { includeNodeModules: true });
  }

  // Stage files inside the isolated workspace (no traversal, no symlinks)
  for (const [relPath, content] of Object.entries(params.spec.files ?? {})) {
    const target = resolveInside(workspaceDir, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf-8");
  }

  const requestedImage = params.spec.image ?? "node:22-alpine";
  const image = ALLOWED_IMAGES.has(requestedImage) ? requestedImage : "node:22-alpine";

  const timeoutMs = params.timeoutMs ?? 60_000;
  const containerName = `agentorg-${params.department}-${safeTaskId}-${Date.now()}`.replace(
    /[^a-zA-Z0-9_.-]/g,
    "-"
  );

  // Require explicit allowNetwork: true in the spec (never trust command-string regex)
  const networkMode = params.spec.allowNetwork === true ? "bridge" : "none";
  const readOnlyApp =
    params.spec.readOnlyApp === true && fs.existsSync(path.join(workspaceDir, "app"));

  // A run with network access only installs packages, so it never gets the database.
  const database =
    networkMode === "none" && params.spec.services?.includes("postgres")
      ? { name: `${containerName}-db`, ...(await startSandboxPostgres(`${containerName}-db`)) }
      : null;

  const args = buildDockerArgs({
    containerName,
    networkMode,
    databaseContainer: database?.name,
    workspaceDir,
    image,
    command: params.spec.command,
    workdir: params.spec.workdir,
    readOnlyApp,
    readOnlyBase: readOnlyApp && fs.existsSync(path.join(workspaceDir, BASE_DIR)),
  });

  const run = new Promise<SandboxResult>((resolve) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });

    const out = new OutputCollector();
    const err = new OutputCollector();
    const combined = new OutputCollector(0, 0, 256 * 1024);

    child.stdout.on("data", (chunk: Buffer) => {
      const s = chunk.toString("utf-8");
      out.push(s);
      combined.push(s);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const s = chunk.toString("utf-8");
      err.push(s);
      combined.push(s);
    });

    const timer = setTimeout(() => {
      execFile("docker", ["kill", containerName], () => {});
      child.kill("SIGKILL");
      err.push(`\n[Sandbox timed out after ${timeoutMs}ms and container ${containerName} was killed]`);
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        workspaceDir,
        image,
        exitCode: code ?? 1,
        stdout: out.render(),
        stderr: err.render(),
        fullOutput: combined.raw,
      });
    });

    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({
        workspaceDir,
        image,
        exitCode: 1,
        stdout: out.render(),
        stderr: `${err.render()}\n${e.message}`.trim(),
        fullOutput: combined.raw,
      });
    });
  });
  return run.finally(() => database?.stop());
}
