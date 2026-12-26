# Agent Org

Autonomous agentic departments controlled via Slack, backed by a Git-versioned company brain (`g-brain`), `Postgres + pgvector`, and cloud/local worker boxes.

## Structure
- `g-brain/` — Git-backed memory repo (`departments/<dept>/must-remember.md`, `logbook/`, `lessons/`, `skills/`, `config.yaml`, `org-defaults.md`).
- `infra/` — Local & cloud Postgres (`pgvector`) + Redis stack and SQL schema.
- `runtime/` — Slack control plane, `g-brain` loader, BullMQ worker pool, Docker sandbox, and UAT/Prod deploy runner.
- `services/embedder/` — Local `fastembed` (`BAAI/bge-small-en-v1.5`) indexing service.
- `docs/` — [Enterprise Deployment & Delivery Guide](docs/enterprise-deployment.md) (Greenfield/Brownfield UAT/Prod, cross-model review, integrations).

---

## Launch Guide (Local)

### 0. One-Time Environment Setup
Ensure `.env` exists at the repo root (copied from `.env.example`) with your `SLACK_BOT_TOKEN` (`xoxb-...`), `SLACK_APP_TOKEN` (`xapp-...`), `SLACK_SIGNING_SECRET`, and `GEMINI_API_KEY`.

### 1. Start Infrastructure (Postgres `pgvector` + Redis)
If using Colima on macOS, start the Docker daemon first:
```bash
colima start
```
Then start Postgres and Redis:
```bash
cd infra
docker-compose up -d   # or: docker compose up -d (Docker Desktop)
```

### 2. Start Ollama (Local `$0` Model for Review & QA)
In Terminal 1 (skip if the Ollama desktop app is already running):
```bash
ollama serve
```
Verify `qwen2.5:7b` is available (pull once if needed):
```bash
ollama list            # if missing: ollama pull qwen2.5:7b
```

### 3. Start the Slack Control Plane & Artifacts Server
In Terminal 2:
```bash
cd runtime
npm run dev:slack
```
This connects to Slack via Socket Mode and starts the HTTP artifact server on port `3100` (defaults to `127.0.0.1`; set `ARTIFACTS_HOST=0.0.0.0` in `.env` for Wi-Fi LAN previews).

### 4. Start the Worker Box
In Terminal 3:
```bash
cd runtime
npm run dev:worker
```
The worker pulls jobs from Redis/BullMQ, runs `g-brain` context loading, Dev ↔ Reviewer iterations, Docker `sandbox-exec`, and UAT/Prod deployments.

### 5. Optional Services
- **Daily Progress & Cost Reports** (Terminal 4):
  ```bash
  cd runtime && npm run dev:scheduler
  ```
- **Semantic `lessons/` Indexer** (Terminal 5):
  ```bash
  cd services/embedder
  source .venv/bin/activate
  uvicorn server:app --port 8100
  ```

---

## Notes
- **Restart after `config.yaml` or `.env` changes**: `tsx watch` auto-reloads `.ts` files, but `config.yaml` and `.env` are read on startup — press `Ctrl+C` and re-run `npm run dev:worker` / `npm run dev:slack` after editing them.
- **Slack Channels**: Ensure your bot is invited (`/invite @YourBotName`) to `#agent-product-management`, `#agent-development`, `#agent-qa-testing`, `#agent-finance`, and `#agent-customer-service`.
