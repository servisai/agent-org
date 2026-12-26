import { execFile } from "node:child_process";
import path from "node:path";
import { ROOT_DIR } from "./config.js";

/**
 * Sandbox image with Node, Chromium and the `qa-browser` helper, so QA can open the app like a user.
 * Built from infra/qa-browser on first use. Bump the version whenever that folder changes.
 */
export const QA_BROWSER_IMAGE = "agent-org-qa-browser:1.66.1-1";

const BUILD_TIMEOUT_MS = 20 * 60_000;

function docker(args: string[], timeout: number): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile("docker", args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, output: `${stdout}\n${stderr}${err?.killed ? "\n(timed out)" : ""}`.trim() })
    );
  });
}

let building: Promise<void> | null = null;

/** Returns the image name, building it first when it is missing. Throws when that fails. */
export async function ensureQaBrowserImage(onBuild?: () => Promise<void>): Promise<string> {
  if ((await docker(["image", "inspect", QA_BROWSER_IMAGE], 30_000)).ok) return QA_BROWSER_IMAGE;
  building ??= (async () => {
    await onBuild?.();
    const context = path.join(ROOT_DIR, "infra", "qa-browser");
    const res = await docker(["build", "-t", QA_BROWSER_IMAGE, context], BUILD_TIMEOUT_MS);
    if (!res.ok) throw new Error(`Could not build ${QA_BROWSER_IMAGE}: ${res.output.slice(-800)}`);
  })().finally(() => {
    building = null;
  });
  await building;
  return QA_BROWSER_IMAGE;
}
