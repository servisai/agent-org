import { spawn } from "node:child_process";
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

  return new Promise((resolve) => {
    const child = spawn(
      "docker",
      [
        "run",
        "--rm",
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
      child.kill("SIGKILL");
      stderr += `\n[Sandbox timed out after ${timeoutMs}ms]`;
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
