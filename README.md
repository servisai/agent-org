# Agent Org

Autonomous agentic departments controlled via Slack, backed by a Git-versioned company brain (`g-brain`), `Postgres + pgvector`, and cloud worker boxes.

## Structure
- `g-brain/` — Git-backed memory repo (`departments/<dept>/must-remember.md`, `logbook/`, `lessons/`, `skills/`, `config.yaml`, `org-defaults.md`).
- `infra/` — Local & cloud Postgres (`pgvector`) + Redis stack and SQL schema.
- `runtime/` — Slack control plane, `g-brain` loader, BullMQ worker pool, Docker sandbox, and UAT/Prod deploy runner.
- `services/embedder/` — Local `fastembed` (`BAAI/bge-small-en-v1.5`) indexing service.
- `docs/` — [Enterprise Deployment & Delivery Guide](docs/enterprise-deployment.md) (Greenfield/Brownfield UAT/Prod, cross-model review, integrations).

## Quickstart (Infra)
```bash
cd infra && docker compose up -d
```
