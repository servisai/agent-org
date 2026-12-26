import crypto from "node:crypto";

/**
 * Job id for a follow-up job. It is derived from the job that creates it, so a retried parent
 * does not enqueue the follow-up twice, while a later run of the same task always gets a new id.
 * (BullMQ silently drops an id that is still in its completed/failed history.)
 */
export function followUpJobId(prefix: string, taskId: string, parentJobId: string): string {
  const parent = crypto.createHash("sha256").update(parentJobId).digest("hex").slice(0, 12);
  return `${prefix}-${taskId}-${parent}`;
}
