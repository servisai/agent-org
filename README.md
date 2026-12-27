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

---

## Dev → QA verification contract
- **Workspaces follow the task graph.** QA's build under test is resolved from `tasks.source_task_id`, never from a folder name written by a model. A missing or empty source blocks the task with an explicit error listing the workspaces that exist (it no longer tests an empty folder).
- **The runtime decides what counts as verification:** a recognised test runner (`node --test`, `npm test`, `pytest`, `vitest`, ...), exit `0`, at least `LOOP_MIN_TESTS` tests executed, and no file written since. Dev's passing run is recorded in `workspaces/development/<task>/.factory/verify.json` (never committed or deployed).
- **QA replays Dev's run first** on a clean copy of the verified tree, mounts the build **read-only**, may only write `tests/`, and the build's hash is re-checked at the end. QA `fail` verdicts need a failing test-backed run and are routed back to Dev (max 2 fix rounds, then a human decides).
- **Dev and QA get the full specification.** The PM's PRD is stored per Development ticket in `workspaces/specs/` and split once into numbered checks (`AC-1`, `AC-2`, ...); a second pass looks for rules the first one missed. Contradictions get one reading, which is posted in the Dev thread. QA passes only when the latest run has a passing test for every check. Before a pass counts, a separate review compares every test with its check and sends partial tests back (at most twice). Checks QA could not test (at most 20%) and partial tests that remain are listed for the approver.
- **QA uses a real browser.** Checks about what a user sees must open the running app in Chromium. The worker builds the sandbox image from `infra/qa-browser` on first use (about 1 GB to download, once). Without it, apps with a user interface are blocked instead of passed.
- **Retries continue.** A failed attempt leaves its steps, check results and last output in `.factory/attempts.json`, and the next attempt starts with them.
- **Large builds:** agents read long files in parts, search the code (`search_files`) and change part of a file (`edit_file`) instead of rewriting it.
- **Network:** `run_sandbox` is always offline; Dev gets one fixed `npm ci|install --ignore-scripts` step via `install_dependencies` (`LOOP_ALLOW_INSTALL=false` disables it).
- **Every fix round reaches QA**, even if Dev changed nothing. An unchanged build that was already tested is reported in the thread, not skipped silently.
- **UAT deploys the build QA passed.** Each app and environment keeps its own port, starting at 4100. A deployment only counts as ready once the app answers; otherwise its log is posted.
- **Change a deployed app in its PM thread.** Reply in the Product Management thread the app was built in; no task number is needed. The PM specifies only the change, and after you approve the ticket a new Development task starts from a copy of the deployed code. QA runs the tests the deployed version passed, tests for the change and, with a database, an update of data created by the deployed version. Approving the deployment updates the same app: same name, address and data.
- **Deployed builds are not edited.** A reply in the Development thread of a deployed build points to the PM thread instead. Two changes started from the same version do not contain each other, so once one is deployed the other is refused; post it again to build it on the new version.
- **The runtime names the app** when its first version passes QA (`resolveAppName`), and every later version keeps that name. The specification, checks and name of each version are in `workspaces/specs/`, so keep the `workspaces/` folder.
- **A failed deployment can be retried.** The failure message has a **Retry deployment** button that repeats the approved deployment, without the PM, Development or QA. It is refused if the build has changed since, or if a newer deployment of the app was approved.
- **Apps can have a PostgreSQL database.** A build declares it in `factory.json` (`{"services": ["postgres"]}`) and reads `DATABASE_URL`. Every sandbox command gets an empty, offline database; in QA every opened app gets its own. In UAT and production each app has its own database container and volume, so data survives redeployments. The credentials are in `deployments/<app>/<env>.env`. Apps never get the factory's own database.
- **Every app can have its own private GitHub repo**, in the account set as `GIT_ORG`, with a commit for every version that passes QA. See [the setup](docs/enterprise-deployment.md#a-private-repository-per-app).
- **The runtime owns the deployment.** Greenfield apps always run with the generated `docker-compose.yml`; Compose files in a build are not used.
- Tests: `cd runtime && npm test` (no Docker, Redis or Slack needed).
