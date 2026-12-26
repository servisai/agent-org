import { FunctionDeclaration, GoogleGenAI, Type } from "@google/genai";
import fs from "node:fs";
import path from "node:path";
import { ENV, ROOT_DIR } from "./config.js";
import { runInDockerSandbox } from "./sandbox.js";

const genai = new GoogleGenAI({ apiKey: ENV.geminiApiKey });

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "list_files",
    description: "List files in the current workspace (and /app if sourceWorkspace is mounted).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        subdir: { type: Type.STRING, description: "Optional relative subdirectory, e.g. '.' or 'app'" },
      },
    },
  },
  {
    name: "read_file",
    description: "Read a text file from the workspace (e.g. 'package.json' or 'app/server.js').",
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: { type: Type.STRING, description: "Relative path inside the workspace" },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Write or overwrite a file inside the workspace.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: { type: Type.STRING, description: "Relative path inside the workspace" },
        content: { type: Type.STRING, description: "Full file contents" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "run_sandbox",
    description:
      "Execute a shell command inside the isolated Docker sandbox (--network=none). Use this to run builds, unit tests, and smoke checks.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        command: { type: Type.STRING, description: "Shell command to execute" },
        image: { type: Type.STRING, description: "Optional Docker image (default node:22-alpine)" },
      },
      required: ["command"],
    },
  },
  {
    name: "finish",
    description:
      "Complete the engineering/QA task ONLY after run_sandbox has exited 0 on your latest changes.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        summary: { type: Type.STRING, description: "Concise Markdown summary for Slack" },
      },
      required: ["summary"],
    },
  },
];

function walkFiles(dir: string, base: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else out.push(rel);
  }
  return out;
}

export interface CodingLoopResult {
  passed: boolean;
  summary: string;
  lastExitCode: number;
  lastStdout: string;
  lastStderr: string;
  totalInputTokens: number;
  totalOutputTokens: number;
}

export async function runCodingLoop(params: {
  department: "development" | "qa-testing";
  taskId: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  sourceWorkspace?: string;
  maxTurns?: number;
}): Promise<CodingLoopResult> {
  const safeTaskId = params.taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const workspaceDir = path.resolve(ROOT_DIR, "workspaces", params.department, safeTaskId);
  fs.mkdirSync(workspaceDir, { recursive: true });

  // Pre-stage upstream workspace into <workspaceDir>/app if provided
  if (params.sourceWorkspace) {
    const workspacesRoot = path.resolve(ROOT_DIR, "workspaces");
    const srcDir = path.resolve(workspacesRoot, params.sourceWorkspace);
    if (srcDir.startsWith(workspacesRoot + path.sep) && fs.existsSync(srcDir)) {
      fs.cpSync(srcDir, path.join(workspaceDir, "app"), {
        recursive: true,
        filter: (s) => !s.includes(`${path.sep}node_modules`) && !s.includes(`${path.sep}.git`),
      });
    }
  }

  const maxTurns = params.maxTurns ?? 12;
  let passed = false;
  let lastExitCode = 1;
  let lastStdout = "";
  let lastStderr = "";
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let hasWrittenSinceLastRun = false;

  const contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> = [
    {
      role: "user",
      parts: [
        {
          text: `${params.systemPrompt}\n\n---\nTask:\n${params.userPrompt}\n\nUse the provided tools (list_files, read_file, write_file, run_sandbox, finish) to implement and verify in the workspace. Note: run_sandbox runs with --network=none, so write self-contained Node/Python tests or use built-in modules when external packages aren't pre-installed. You MUST achieve run_sandbox exitCode 0 before calling finish.`,
        },
      ],
    },
  ];

  for (let turn = 1; turn <= maxTurns; turn++) {
    const resp = await genai.models.generateContent({
      model: params.model,
      contents,
      config: {
        tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
      },
    });

    totalInputTokens += resp.usageMetadata?.promptTokenCount ?? 0;
    totalOutputTokens += resp.usageMetadata?.candidatesTokenCount ?? 0;

    const candidate = resp.candidates?.[0];
    const parts = (candidate?.content?.parts ?? []) as Array<Record<string, unknown>>;
    contents.push({ role: "model", parts });

    const calls = parts.filter((p) => "functionCall" in p);
    if (calls.length === 0) {
      const text = resp.text ?? "";
      return {
        passed,
        summary: text || "Completed without calling finish().",
        lastExitCode,
        lastStdout,
        lastStderr,
        totalInputTokens,
        totalOutputTokens,
      };
    }

    const toolResponses: Array<Record<string, unknown>> = [];

    for (const part of calls) {
      const fc = part.functionCall as { name: string; args?: Record<string, unknown> };
      const args = fc.args ?? {};
      let resultObj: Record<string, unknown>;

      try {
        if (fc.name === "list_files") {
          const subdir = String(args.subdir ?? ".");
          const targetDir = path.resolve(workspaceDir, subdir);
          if (!targetDir.startsWith(workspaceDir)) throw new Error("Invalid path");
          resultObj = { files: walkFiles(targetDir, workspaceDir).slice(0, 100) };
        } else if (fc.name === "read_file") {
          const rel = String(args.path ?? "");
          const target = path.resolve(workspaceDir, rel);
          if (!target.startsWith(workspaceDir + path.sep)) throw new Error("Invalid path");
          resultObj = fs.existsSync(target)
            ? { content: fs.readFileSync(target, "utf-8").slice(0, 12000) }
            : { error: `File not found: ${rel}` };
        } else if (fc.name === "write_file") {
          const rel = String(args.path ?? "");
          const content = String(args.content ?? "");
          const target = path.resolve(workspaceDir, rel);
          if (!target.startsWith(workspaceDir + path.sep)) throw new Error("Invalid path");
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, content, "utf-8");
          hasWrittenSinceLastRun = true;
          passed = false;
          resultObj = { ok: true, path: rel, bytes: content.length };
        } else if (fc.name === "run_sandbox") {
          const cmd = String(args.command ?? "");
          const image = args.image ? String(args.image) : undefined;
          const runRes = await runInDockerSandbox({
            department: params.department,
            taskId: params.taskId,
            spec: { command: cmd, image, allowNetwork: false },
          });
          lastExitCode = runRes.exitCode;
          lastStdout = runRes.stdout;
          lastStderr = runRes.stderr;
          passed = runRes.exitCode === 0;
          hasWrittenSinceLastRun = false;
          resultObj = {
            exitCode: runRes.exitCode,
            stdout: runRes.stdout.slice(0, 3000),
            stderr: runRes.stderr.slice(0, 2000),
          };
        } else if (fc.name === "finish") {
          if (!passed || hasWrittenSinceLastRun) {
            resultObj = {
              error:
                "Cannot finish yet: run_sandbox must pass with exitCode 0 after your latest write_file.",
            };
          } else {
            return {
              passed: true,
              summary: String(args.summary ?? "Build & tests passed."),
              lastExitCode,
              lastStdout,
              lastStderr,
              totalInputTokens,
              totalOutputTokens,
            };
          }
        } else {
          resultObj = { error: `Unknown tool: ${fc.name}` };
        }
      } catch (err) {
        resultObj = { error: err instanceof Error ? err.message : String(err) };
      }

      toolResponses.push({
        functionResponse: {
          name: fc.name,
          response: resultObj,
        },
      });
    }

    contents.push({ role: "user", parts: toolResponses });
  }

  return {
    passed,
    summary: `Reached max coding turns (${maxTurns}) with exitCode=${lastExitCode}.\n\nLast stderr:\n${lastStderr.slice(0, 1000)}`,
    lastExitCode,
    lastStdout,
    lastStderr,
    totalInputTokens,
    totalOutputTokens,
  };
}
