CREATE EXTENSION IF NOT EXISTS vector;

-- Searchable index for g-brain Tier 3 (lessons/ only). Rebuildable from Git anytime.
CREATE TABLE IF NOT EXISTS brain_lessons (
    id SERIAL PRIMARY KEY,
    department TEXT NOT NULL,
    file_path TEXT NOT NULL UNIQUE,
    content_hash TEXT NOT NULL,
    title TEXT,
    content TEXT NOT NULL,
    embedding vector(384) NOT NULL, -- matches bge-small-en-v1.5 / all-MiniLM-L6-v2
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_brain_lessons_dept ON brain_lessons (department);
CREATE INDEX IF NOT EXISTS idx_brain_lessons_embedding
    ON brain_lessons USING hnsw (embedding vector_cosine_ops);

-- One Slack thread = one task
CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY, -- Slack thread_ts
    department TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    parent_task_id TEXT,
    root_task_id TEXT,
    root_channel_id TEXT,
    source_task_id TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'queued', -- queued | running | waiting_approval | done | failed | blocked
    summary TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Progressive trust approval gates
CREATE TABLE IF NOT EXISTS approval_gates (
    id SERIAL PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
    action_category TEXT NOT NULL, -- save_lesson | routine_task | lesson_to_rule | publish_external | spend_money
    payload JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected
    decided_by TEXT,
    decided_at TIMESTAMPTZ
);

-- Per-department Agile board
CREATE TABLE IF NOT EXISTS board_items (
    id SERIAL PRIMARY KEY,
    department TEXT NOT NULL,
    task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'backlog', -- backlog | in_progress | review | done | blocked
    priority TEXT NOT NULL DEFAULT 'p1',    -- p0 | p1 | p2
    artifact_path TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_board_items_dept_status ON board_items (department, status);

-- Token & cost telemetry per department/task (monitored by Finance)
CREATE TABLE IF NOT EXISTS token_usage (
    id SERIAL PRIMARY KEY,
    task_id TEXT,
    department TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd NUMERIC(10, 6) NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_token_usage_dept_created ON token_usage (department, created_at);

-- Persistent UAT & Production environment registry
CREATE TABLE IF NOT EXISTS environments (
    id SERIAL PRIMARY KEY,
    app_name TEXT NOT NULL,
    env TEXT NOT NULL, -- uat | prod
    mode TEXT NOT NULL DEFAULT 'greenfield', -- greenfield | brownfield
    url TEXT,
    git_branch TEXT,
    git_sha TEXT,
    pr_url TEXT,
    status TEXT NOT NULL DEFAULT 'active', -- active | expired | failed
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (app_name, env)
);


