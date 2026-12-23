import { Pool } from "pg";
import { ENV } from "./config.js";

export const db = new Pool({
  connectionString: ENV.databaseUrl,
});

export async function upsertTask(params: {
  taskId: string;
  department: string;
  channelId: string;
  status: "queued" | "running" | "waiting_approval" | "done" | "failed";
  summary?: string;
}): Promise<void> {
  await db.query(
    `
    INSERT INTO tasks (task_id, department, channel_id, status, summary)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (task_id) DO UPDATE SET
      status = EXCLUDED.status,
      summary = COALESCE(EXCLUDED.summary, tasks.summary),
      updated_at = NOW()
    `,
    [
      params.taskId,
      params.department,
      params.channelId,
      params.status,
      params.summary ?? null,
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
    | "sandbox_exec";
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

export async function listBoardItems(department?: string): Promise<BoardItem[]> {
  if (department && department !== "all") {
    const res = await db.query<BoardItem>(
      `SELECT * FROM board_items WHERE department = $1 ORDER BY priority ASC, updated_at DESC`,
      [department]
    );
    return res.rows;
  }
  const res = await db.query<BoardItem>(
    `SELECT * FROM board_items ORDER BY priority ASC, updated_at DESC`
  );
  return res.rows;
}

export async function updateBoardItemById(params: {
  id: number;
  status: BoardStatus;
}): Promise<BoardItem | null> {
  const res = await db.query<BoardItem>(
    `
    UPDATE board_items
    SET status = $2, updated_at = NOW()
    WHERE id = $1
    RETURNING *
    `,
    [params.id, params.status]
  );
  return res.rows[0] ?? null;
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
  const where = department
    ? "WHERE department = $1 AND created_at >= CURRENT_DATE"
    : "WHERE created_at >= CURRENT_DATE";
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
    ${where}
    GROUP BY department
    ORDER BY department
    `,
    department ? [department] : []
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
  const res = await db.query<{
    department: string;
    model: string;
    today_tokens: string;
    today_cost_usd: string;
    month_tokens: string;
    month_cost_usd: string;
  }>(`
    SELECT
      department,
      model,
      COALESCE(SUM(CASE WHEN created_at >= CURRENT_DATE THEN input_tokens + output_tokens ELSE 0 END), 0)::text AS today_tokens,
      COALESCE(SUM(CASE WHEN created_at >= CURRENT_DATE THEN estimated_cost_usd ELSE 0 END), 0)::numeric(10,4)::text AS today_cost_usd,
      COALESCE(SUM(CASE WHEN created_at >= DATE_TRUNC('month', CURRENT_DATE) THEN input_tokens + output_tokens ELSE 0 END), 0)::text AS month_tokens,
      COALESCE(SUM(CASE WHEN created_at >= DATE_TRUNC('month', CURRENT_DATE) THEN estimated_cost_usd ELSE 0 END), 0)::numeric(10,4)::text AS month_cost_usd
    FROM token_usage
    GROUP BY department, model
    ORDER BY department, model
  `);
  return res.rows;
}


