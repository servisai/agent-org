import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ENV } from "./config.js";
import { redactSecrets } from "./redact.js";

const execFileAsync = promisify(execFile);

/**
 * Environment for git commands that talk to the remote. The token goes in through GIT_CONFIG_*
 * (git 2.31+) and never through arguments: a failed command's arguments end up in its error message.
 */
export function gitRemoteEnv(repoUrl: string, token = ENV.gitToken): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (!token || !repoUrl.startsWith("https://")) return env;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const n = Number(process.env.GIT_CONFIG_COUNT ?? 0) || 0;
  env.GIT_CONFIG_COUNT = String(n + 1);
  env[`GIT_CONFIG_KEY_${n}`] = "http.extraHeader";
  env[`GIT_CONFIG_VALUE_${n}`] = `Authorization: Basic ${basic}`;
  return env;
}

/** Run a git command against the remote; errors are safe to log and to post to Slack. */
export async function runRemoteGit(
  args: string[],
  opts: { repoUrl: string; cwd?: string; timeout: number; token?: string }
): Promise<void> {
  try {
    await execFileAsync("git", args, {
      cwd: opts.cwd,
      env: gitRemoteEnv(opts.repoUrl, opts.token),
      timeout: opts.timeout,
    });
  } catch (err) {
    throw new Error(redactSecrets(err instanceof Error ? err.message : String(err)));
  }
}
