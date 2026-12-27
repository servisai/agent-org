import type { types } from "@slack/bolt";
import type { DeploySpec } from "./deploy.js";
import type { ApprovedActionPayload } from "./queue.js";
import { BuildIntegrityError, hashTree, WorkspaceNotFoundError, workspaceDirFor } from "./workspaces.js";

export const RETRY_ACTION = /^deploy_retry:(\d+)$/;

const DEPLOY_CATEGORIES = ["deploy_uat", "promote_prod"] as const;
export type DeployCategory = (typeof DEPLOY_CATEGORIES)[number];

/** What a retry gate stores: the approved deployment, plus what is needed to repeat exactly that. */
export interface RetryGatePayload extends Record<string, unknown> {
  department: string;
  spec: DeploySpec;
  /** The gate whose deployment failed; a deployment approved after it makes this retry outdated. */
  retryOfGateId: number;
  /** Content hash of the Development build that failed to deploy. */
  buildHash: string;
  /** Only counts as deployed once the runtime has recorded that (releases.ts). */
  tracked: true;
}

function buildHashFor(taskId: string, spec: DeploySpec): string {
  return hashTree(workspaceDirFor("development", spec.sourceTaskId ?? taskId));
}

/**
 * The gate to offer after a deployment has failed for good, or null when the job was not a
 * deployment or when repeating it cannot help (the build is gone or has changed).
 */
export function retryGateFor(
  job: ApprovedActionPayload,
  err: Error
): { actionCategory: DeployCategory; payload: RetryGatePayload } | null {
  const actionCategory = DEPLOY_CATEGORIES.find((c) => c === job.actionCategory);
  const spec = job.payload.spec as DeploySpec | undefined;
  if (!actionCategory || !spec?.appName) return null;
  if (err instanceof WorkspaceNotFoundError || err instanceof BuildIntegrityError) return null;
  return {
    actionCategory,
    payload: {
      department: job.department,
      spec,
      retryOfGateId: job.gateId,
      // A second retry keeps the first hash: it is still the build that was approved
      buildHash: (job.payload.buildHash as string | undefined) ?? buildHashFor(job.taskId, spec),
      tracked: true,
    },
  };
}

/** A retry may be pressed days later; by then Development may have changed the same workspace. */
export function assertSameBuild(job: ApprovedActionPayload): void {
  const { buildHash, spec } = job.payload as Partial<RetryGatePayload>;
  if (!buildHash || !spec || buildHashFor(job.taskId, spec) === buildHash) return;
  throw new BuildIntegrityError(
    `The build of \`${spec.appName}\` has changed since this deployment was approved, so it was not retried. ` +
      "The changed build needs to pass QA and get its own approval."
  );
}

export function retryBlocks(gateId: number, text: string): types.KnownBlock[] {
  return [
    { type: "section", text: { type: "mrkdwn", text: text.slice(0, 3000) } },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Retry deployment" },
          style: "primary",
          action_id: `deploy_retry:${gateId}`,
        },
      ],
    },
  ];
}

/** The failure message after a click: the error stays readable, a note replaces the button. */
export function withoutButton(blocks: types.KnownBlock[], note: string): types.KnownBlock[] {
  return [
    ...blocks.filter((b) => b.type !== "actions"),
    { type: "context", elements: [{ type: "mrkdwn", text: note }] },
  ];
}
