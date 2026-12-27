import { Pool } from "pg";
import { ENV } from "./config.js";

export const db = new Pool({
  connectionString: ENV.databaseUrl,
});

export interface TaskRecord {
  task_id: string;
  department: string;
  channel_id: string;
  parent_task_id: string | null;
  root_task_id: string | null;
  root_channel_id: string | null;
  source_task_id: string | null;
  attempt_count: number;
  status: string;
  summary: string | null;
}

export async function getTask(taskId: string): Promise<TaskRecord | null> {
  const res = await db.query<TaskRecord>(`SELECT * FROM tasks WHERE task_id = $1`, [taskId]);
  return res.rows[0] ?? null;
}

/** Every Development task spawned under a root (PM) task, from the task graph, newest first. */
export async function listDevTasksForRoot(rootTaskId: string): Promise<TaskRecord[]> {
  const res = await db.query<TaskRecord>(
    `SELECT * FROM tasks
     WHERE department = 'development' AND (root_task_id = $1 OR parent_task_id = $1)
     ORDER BY updated_at DESC`,
    [rootTaskId]
  );
  return res.rows;
}

export async function incrementTaskAttempt(taskId: string): Promise<number> {
  const res = await db.query<{ attempt_count: number }>(
    `UPDATE tasks SET attempt_count = attempt_count + 1, updated_at = NOW() WHERE task_id = $1 RETURNING attempt_count`,
    [taskId]
  );
  return res.rows[0]?.attempt_count ?? 1;
}

export async function resetTaskAttempt(taskId: string): Promise<void> {
  await db.query(
    `UPDATE tasks SET attempt_count = 0, updated_at = NOW() WHERE task_id = $1`,
    [taskId]
  );
}

export async function upsertTask(params: {
  taskId: string;
  department: string;
  channelId: string;
  status: "queued" | "running" | "waiting_approval" | "done" | "failed" | "blocked";
  summary?: string;
  parentTaskId?: string;
  rootTaskId?: string;
  rootChannelId?: string;
  sourceTaskId?: string;
}): Promise<void> {
  await db.query(
    `
    INSERT INTO tasks (task_id, department, channel_id, status, summary, parent_task_id, root_task_id, root_channel_id, source_task_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    ON CONFLICT (task_id) DO UPDATE SET
      status = EXCLUDED.status,
      summary = COALESCE(EXCLUDED.summary, tasks.summary),
      parent_task_id = COALESCE(EXCLUDED.parent_task_id, tasks.parent_task_id),
      root_task_id = COALESCE(EXCLUDED.root_task_id, tasks.root_task_id),
      root_channel_id = COALESCE(EXCLUDED.root_channel_id, tasks.root_channel_id),
      source_task_id = COALESCE(EXCLUDED.source_task_id, tasks.source_task_id),
      updated_at = NOW()
    `,
    [
      params.taskId,
      params.department,
      params.channelId,
      params.status,
      params.summary ?? null,
      params.parentTaskId ?? null,
      params.rootTaskId ?? null,
      params.rootChannelId ?? null,
      params.sourceTaskId ?? null,
    ]
  );
}

export async function createApprovalGate(params: {
  taskId: string;
  actionCategory:
    | "save_lesson"
    | "routine_task"
    | "lesson_to_rule"
    | "publish_external"
    | "spend_money"
    | "handoff"
    | "sandbox_exec"
    | "deploy_uat"
    | "promote_prod";
  payload: Record<string, unknown>;
}): Promise<number> {
  const res = await db.query<{ id: number }>(
    `
    INSERT INTO approval_gates (task_id, action_category, payload)
    VALUES ($1, $2, $3::jsonb)
    RETURNING id
    `,
    [params.taskId, params.actionCategory, JSON.stringify(params.payload)]
  );
  return res.rows[0].id;
}

export async function resolveApprovalGate(params: {
  gateId: number;
  status: "approved" | "rejected";
  decidedBy: string;
}): Promise<{ task_id: string; action_category: string; payload: Record<string, unknown> } | null> {
  const res = await db.query<{
    task_id: string;
    action_category: string;
    payload: Record<string, unknown>;
  }>(
    `
    UPDATE approval_gates
    SET status = $2, decided_by = $3, decided_at = NOW()
    WHERE id = $1 AND status = 'pending'
    RETURNING task_id, action_category, payload
    `,
    [params.gateId, params.status, params.decidedBy]
  );
  return res.rows[0] ?? null;
}

export interface DeployGateRow {
  id: number;
  task_id: string;
  action_category: string;
  payload: Record<string, unknown>;
  decided_at: Date | null;
  /** The deployment failed and a retry was offered. */
  has_retry: boolean;
}

/** Every approved deployment, for releases.ts to work out what is live. */
export async function listApprovedDeployGates(): Promise<DeployGateRow[]> {
  const res = await db.query<DeployGateRow>(
    `
    SELECT id, task_id, action_category, payload, decided_at,
      EXISTS (SELECT 1 FROM approval_gates r WHERE (r.payload->>'retryOfGateId')::int = g.id) AS has_retry
    FROM approval_gates g
    WHERE status = 'approved' AND action_category IN ('deploy_uat', 'promote_prod')
    `
  );
  return res.rows;
}

export async function markGateDeployed(gateId: number): Promise<void> {
  await db.query(
    `UPDATE approval_gates SET payload = payload || jsonb_build_object('deployedAt', $2::text) WHERE id = $1`,
    [gateId, new Date().toISOString()]
  );
}

export interface HandoffGateRow {
  id: number;
  status: "pending" | "approved" | "rejected";
  payload: Record<string, unknown>;
}

/** Tickets the PM proposed for Development in this thread, newest first. */
export async function listDevHandoffGates(taskId: string): Promise<HandoffGateRow[]> {
  const res = await db.query<HandoffGateRow>(
    `
    SELECT id, status, payload FROM approval_gates
    WHERE task_id = $1 AND action_category = 'handoff'
      AND payload->'handoffs' @> '[{"department": "development"}]'
    ORDER BY id DESC
    `,
    [taskId]
  );
  return res.rows;
}

/** Remember which Development task a ticket became. */
export async function recordDispatch(gateId: number, devTaskId: string): Promise<void> {
  await db.query(
    `UPDATE approval_gates
     SET payload = jsonb_set(payload, '{dispatched}', COALESCE(payload->'dispatched', '[]') || to_jsonb($2::text))
     WHERE id = $1`,
    [gateId, devTaskId]
  );
}

/** The QA task that passed this Development build. */
export async function findPassedQaTask(devTaskId: string): Promise<string | null> {
  const res = await db.query<{ task_id: string }>(
    `SELECT task_id FROM tasks
     WHERE department = 'qa-testing' AND source_task_id = $1 AND status = 'done'
     ORDER BY updated_at DESC LIMIT 1`,
    [devTaskId]
  );
  return res.rows[0]?.task_id ?? null;
}

/**
 * Whether another deployment of the same app and environment was approved after the one this retry
 * gate repeats. Retrying then would put the older build over the newer one.
 */
export async function isRetryOutdated(retryGateId: number): Promise<boolean> {
  const appName = (alias: string) =>
    `regexp_replace(lower(${alias}.payload->'spec'->>'appName'), '[^a-z0-9-]', '-', 'g')`;
  const res = await db.query(
    `
    SELECT 1
    FROM approval_gates retry
    JOIN approval_gates failed ON failed.id = (retry.payload->>'retryOfGateId')::int
    JOIN approval_gates newer ON newer.action_category = retry.action_category
      AND newer.status = 'approved'
      AND newer.id NOT IN (retry.id, failed.id)
      AND newer.decided_at > failed.decided_at
      AND ${appName("newer")} = ${appName("retry")}
    WHERE retry.id = $1
    LIMIT 1
    `,
    [retryGateId]
  );
  return res.rows.length > 0;
}

export type BoardStatus = "backlog" | "in_progress" | "review" | "done" | "blocked";

export interface BoardItem {
  id: number;
  department: string;
  task_id: string | null;
  title: string;
  description: string | null;
  status: BoardStatus;
  priority: string;
  artifact_path: string | null;
  updated_at: Date;
}

export async function createBoardItem(params: {
  department: string;
  taskId?: string;
  title: string;
  description?: string;
  status?: BoardStatus;
  priority?: "p0" | "p1" | "p2";
}): Promise<BoardItem> {
  if (params.taskId) {
    const existing = await db.query<BoardItem>(
      `SELECT * FROM board_items WHERE task_id = $1 LIMIT 1`,
      [params.taskId]
    );
    if (existing.rows[0]) return existing.rows[0];
  }
  const res = await db.query<BoardItem>(
    `
    INSERT INTO board_items (department, task_id, title, description, status, priority)
    VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING *
    `,
    [
      params.department,
      params.taskId ?? null,
      params.title,
      params.description ?? null,
      params.status ?? "in_progress",
      params.priority ?? "p1",
    ]
  );
  return res.rows[0];
}

export async function updateBoardItemStatus(params: {
  taskId: string;
  status: BoardStatus;
  artifactPath?: string;
}): Promise<void> {
  await db.query(
    `
    UPDATE board_items
    SET status = $2,
        artifact_path = COALESCE($3, artifact_path),
        updated_at = NOW()
    WHERE task_id = $1
    `,
    [params.taskId, params.status, params.artifactPath ?? null]
  );
}

export async function listBoardItems(department: string): Promise<BoardItem[]> {
  const res = await db.query<BoardItem>(
    `SELECT * FROM board_items WHERE department = $1 ORDER BY updated_at DESC`,
    [department]
  );
  return res.rows;
}

export async function recordTokenUsage(params: {
  taskId?: string;
  department: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}): Promise<void> {
  await db.query(
    `
    INSERT INTO token_usage (task_id, department, model, input_tokens, output_tokens, estimated_cost_usd)
    VALUES ($1, $2, $3, $4, $5, $6)
    `,
    [
      params.taskId ?? null,
      params.department,
      params.model,
      params.inputTokens,
      params.outputTokens,
      params.estimatedCostUsd,
    ]
  );
}

export async function getDailyTokenSummary(department?: string): Promise<
  Array<{
    department: string;
    input_tokens: string;
    output_tokens: string;
    cost_usd: string;
  }>
> {
  const tz = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const params: string[] = [tz];
  const deptFilter = department ? (params.push(department), `AND department = $2`) : "";
  const res = await db.query<{
    department: string;
    input_tokens: string;
    output_tokens: string;
    cost_usd: string;
  }>(
    `
    SELECT
      department,
      COALESCE(SUM(input_tokens), 0)::text AS input_tokens,
      COALESCE(SUM(output_tokens), 0)::text AS output_tokens,
      COALESCE(SUM(estimated_cost_usd), 0)::numeric(10,4)::text AS cost_usd
    FROM token_usage
    WHERE created_at >= (DATE_TRUNC('day', NOW() AT TIME ZONE $1) AT TIME ZONE $1)
    ${deptFilter}
    GROUP BY department
    ORDER BY department
    `,
    params
  );
  return res.rows;
}

export async function getOrgCostBreakdown(): Promise<
  Array<{
    department: string;
    model: string;
    today_tokens: string;
    today_cost_usd: string;
    month_tokens: string;
    month_cost_usd: string;
  }>
> {
  const tz = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const res = await db.query<{
    department: string;
    model: string;
    today_tokens: string;
    today_cost_usd: string;
    month_tokens: string;
    month_cost_usd: string;
  }>(
    `
    SELECT
      department,
      model,
      COALESCE(SUM(CASE WHEN created_at >= (DATE_TRUNC('day', NOW() AT TIME ZONE $1) AT TIME ZONE $1) THEN input_tokens + output_tokens ELSE 0 END), 0)::text AS today_tokens,
      COALESCE(SUM(CASE WHEN created_at >= (DATE_TRUNC('day', NOW() AT TIME ZONE $1) AT TIME ZONE $1) THEN estimated_cost_usd ELSE 0 END), 0)::numeric(10,4)::text AS today_cost_usd,
      COALESCE(SUM(CASE WHEN created_at >= (DATE_TRUNC('month', NOW() AT TIME ZONE $1) AT TIME ZONE $1) THEN input_tokens + output_tokens ELSE 0 END), 0)::text AS month_tokens,
      COALESCE(SUM(CASE WHEN created_at >= (DATE_TRUNC('month', NOW() AT TIME ZONE $1) AT TIME ZONE $1) THEN estimated_cost_usd ELSE 0 END), 0)::numeric(10,4)::text AS month_cost_usd
    FROM token_usage
    GROUP BY department, model
    ORDER BY department, model
  `,
    [tz]
  );
  return res.rows;
}

export interface EnvironmentRecord {
  id: number;
  app_name: string;
  env: "uat" | "prod";
  mode: "greenfield" | "brownfield";
  url: string | null;
  git_branch: string | null;
  git_sha: string | null;
  pr_url: string | null;
  status: string;
  expires_at: Date | null;
}

export async function upsertEnvironment(params: {
  appName: string;
  env: "uat" | "prod";
  mode: "greenfield" | "brownfield";
  url?: string;
  gitBranch?: string;
  gitSha?: string;
  prUrl?: string;
  status?: "active" | "expired" | "failed";
  ttlHours?: number;
}): Promise<EnvironmentRecord> {
  const expiresAt =
    params.ttlHours && params.env === "uat"
      ? new Date(Date.now() + params.ttlHours * 3600_000)
      : null;

  const res = await db.query<EnvironmentRecord>(
    `
    INSERT INTO environments (app_name, env, mode, url, git_branch, git_sha, pr_url, status, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    ON CONFLICT (app_name, env) DO UPDATE SET
      mode = EXCLUDED.mode,
      url = COALESCE(EXCLUDED.url, environments.url),
      git_branch = COALESCE(EXCLUDED.git_branch, environments.git_branch),
      git_sha = COALESCE(EXCLUDED.git_sha, environments.git_sha),
      pr_url = COALESCE(EXCLUDED.pr_url, environments.pr_url),
      status = EXCLUDED.status,
      expires_at = COALESCE(EXCLUDED.expires_at, environments.expires_at),
      updated_at = NOW()
    RETURNING *
    `,
    [
      params.appName,
      params.env,
      params.mode,
      params.url ?? null,
      params.gitBranch ?? null,
      params.gitSha ?? null,
      params.prUrl ?? null,
      params.status ?? "active",
      expiresAt,
    ]
  );
  return res.rows[0];
}

export async function listEnvironments(): Promise<EnvironmentRecord[]> {
  const res = await db.query<EnvironmentRecord>(
    `SELECT * FROM environments ORDER BY updated_at DESC`
  );
  return res.rows;
}



