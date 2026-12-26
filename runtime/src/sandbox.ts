import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT_DIR } from "./config.js";

const ALLOWED_IMAGES = new Set([
  "node:22-alpine",
  "python:3.12-alpine",
  "alpine:3.20",
  "ubuntu:24.04",
]);

export interface SandboxSpec {
  image?: string;
  sourceWorkspace?: string; // e.g. "development/1798040760.537879" -> copied to /workspace/app
  allowNetwork?: boolean;   // defaults to false (--network=none); set true when installs/downloads are needed
  files?: Record<string, string>;
  command: string;
}

export interface SandboxResult {
  workspaceDir: string;
  image: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function runInDockerSandbox(params: {
  department: string;
  taskId: string;
  spec: SandboxSpec;
  timeoutMs?: number;
}): Promise<SandboxResult> {
  const safeTaskId = params.taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const workspaceDir = path.resolve(
    ROOT_DIR,
    "workspaces",
    params.department,
    safeTaskId
  );
  fs.mkdirSync(workspaceDir, { recursive: true });

  // Optionally copy upstream department workspace (e.g. Dev's build) into /workspace/app
  if (params.spec.sourceWorkspace) {
    const workspacesRoot = path.resolve(ROOT_DIR, "workspaces");
    const srcDir = path.resolve(workspacesRoot, params.spec.sourceWorkspace);
    if (!srcDir.startsWith(workspacesRoot + path.sep)) {
      throw new Error(`Invalid sourceWorkspace path: ${params.spec.sourceWorkspace}`);
    }
    if (fs.existsSync(srcDir)) {
      const appDest = path.join(workspaceDir, "app");
      fs.cpSync(srcDir, appDest, {
        recursive: true,
        filter: (src) =>
          !src.includes(`${path.sep}node_modules`) && !src.includes(`${path.sep}.git`),
      });
    }
  }

  // Stage files inside isolated workspace (prevent path traversal)
  for (const [relPath, content] of Object.entries(params.spec.files ?? {})) {
    const target = path.resolve(workspaceDir, relPath);
    if (!target.startsWith(workspaceDir + path.sep)) {
      throw new Error(`Invalid sandbox file path: ${relPath}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf-8");
  }

  const requestedImage = params.spec.image ?? "node:22-alpine";
  const image = ALLOWED_IMAGES.has(requestedImage)
    ? requestedImage
    : "node:22-alpine";

  const timeoutMs = params.timeoutMs ?? 60_000;
  const containerName = `agentorg-${params.department}-${safeTaskId}-${Date.now()}`.replace(
    /[^a-zA-Z0-9_.-]/g,
    "-"
  );

  // Require explicit allowNetwork: true in the spec (never trust command-string regex)
  const networkMode = params.spec.allowNetwork === true ? "bridge" : "none";

  return new Promise((resolve) => {
    const child = spawn(
      "docker",
      [
        "run",
        "--rm",
        "--name",
        containerName,
        `--network=${networkMode}`,
        "--security-opt=no-new-privileges",
        "--cap-drop=ALL",
        "--cap-add=CHOWN",
        "--cap-add=DAC_OVERRIDE",
        "--cap-add=FOWNER",
        "--cap-add=SETUID",
        "--cap-add=SETGID",
        "--pids-limit=128",
        "--memory=512m",
        "--cpus=1",
        "-v",
        `${workspaceDir}:/workspace`,
        "-w",
        "/workspace",
        image,
        "sh",
        "-c",
        params.spec.command,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    let stdout = "";
    let stderr = "";
    const cap = 6000;

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < cap) stdout += chunk.toString("utf-8").slice(0, cap - stdout.length);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < cap) stderr += chunk.toString("utf-8").slice(0, cap - stderr.length);
    });

    const timer = setTimeout(() => {
      execFile("docker", ["kill", containerName], () => {});
      child.kill("SIGKILL");
      stderr += `\n[Sandbox timed out after ${timeoutMs}ms and container ${containerName} was killed]`;
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        workspaceDir,
        image,
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        workspaceDir,
        image,
        exitCode: 1,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
      });
    });
  });
}
