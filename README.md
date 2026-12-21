# Agent Org

Autonomous agentic departments controlled via Slack, backed by a Git-versioned company brain (`g-brain`), `Postgres + pgvector`, and cloud worker boxes.

## Structure
- `g-brain/` — Git-backed memory repo (`departments/<dept>/must-remember.md`, `logbook/`, `lessons/`, `skills/`, `config.yaml`).
- `infra/` — Local & cloud Postgres (`pgvector`) + Redis stack and SQL schema.
- `runtime/` — *(Next step)* Slack control plane, `g-brain` indexer, and multi-threaded worker pool.

## Quickstart (Infra)
```bash
cd infra && docker compose up -d
```
