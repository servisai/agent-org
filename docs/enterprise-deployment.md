# Enterprise Deployment & Delivery Guide

`agent-org` separates **two** lifecycles:
1. **The `agent-org` Control Plane** (Slack bot, BullMQ workers, `g-brain`, Postgres/`pgvector`, Redis) — deployed once per organization.
2. **Products built by the departments** — promoted through **Dev Sandbox → Persistent UAT → Production**.

---

## 1. Environment Promotion Flow

```mermaid
flowchart LR
    PM["Product Mgmt\nPRD + Wireframes"] -->|"Approve Handoff"| DEV["Development\nsandbox-exec + Code Review"]
    DEV -->|"Approve UAT"| UAT["Persistent UAT\nQA + Business Users"]
    UAT -->|"QA Pass + Sign-off"| PROD["Production\nGreenfield or Brownfield"]
```

- **Dev Sandbox (`sandbox_exec`)**: Ephemeral Docker container (`--rm`, `--memory=512m`, `--cpus=1`) for staging code, building, and running unit/smoke tests. Non-zero exit codes automatically mark the board card `blocked` and trigger a diagnosis/handoff loop.
- **Persistent UAT (`deploy_uat`)**: Long-lived environment tracked in the Postgres `environments` table (`url`, `git_branch`, `git_sha`, `pr_url`, `expires_at`). Active UAT URLs are automatically injected into `development` and `qa-testing` prompts.
- **Production (`promote_prod`)**: Human-gated promotion after QA and business UAT sign-off.

---

## 2. Greenfield vs. Brownfield

### Greenfield (New Apps)
1. `development` builds the app; the runtime generates `docker-compose.yml`, and a `Dockerfile` for Node apps. If `factory.json` declares `postgres`, the stack includes a PostgreSQL container with its own volume (`docker-compose -p uat-<app> down -v` deletes that data).
2. On **Approve** for `deploy_uat` (`"mode": "greenfield"`), `runtime/src/deploy.ts` copies the workspace to `deployments/<app>/<env>/` and starts a persistent stack (`docker-compose -p uat-<app> up -d --build`).
3. QA and business users test the live LAN/staging URL; once approved, `promote_prod` deploys the same verified artifact to Prod.

#### A private repository per app
Each organization runs its own installation and sets its own GitHub account in `.env` on the worker host. There is no default account; until both values are set, the PM thread says that the version is not in a Git repository.

```env
GIT_PROVIDER=github
GIT_ORG=your-org             # the account name only
GIT_TOKEN=github_pat_...
TARGET_REPO_URL=             # must be empty: with a target repo, all work goes there instead
```

- **Token:** a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with your organization as resource owner, access to **all repositories** (the app repos do not exist yet), and the repository permissions `Administration: Read & write` (to create repos) and `Contents: Read & write`. An organization owner may have to approve it. Restart the worker after changing `.env`.
- **What happens:** when QA passes, the runtime creates `<GIT_ORG>/<app name>` if needed (always private), commits exactly the build QA tested to the default branch and posts the link in the PM thread. If that fails, the release continues and the save is tried again when the version is deployed.
- **Apps that are already deployed:** run `cd runtime && npm run save-apps` once (or `npm run save-apps -- <app name>`). The deployed version becomes the first commit. It also happens by itself the first time a change to such an app passes QA.
- **Your own commits are never overwritten.** If someone changed the default branch, the next version goes to a branch `factory/version-...` for you to merge. The factory does not read changes from the repo, so later builds do not contain them unless you ask for them in Slack as well.
- **Secrets stay out.** `.env` files, key files and CI workflows in a build are left out and listed in the message. If a file contains a known password or token of the installation, or something that looks like one, the version is not saved and the message names the file. Database passwords are only in `deployments/<app>/<env>.env`.

### Brownfield (Existing Enterprise Repos & CI/CD)
`agent-org` integrates with your existing Git repo (`github`, `gitlab`, `bitbucket`, or `generic`) and CI/CD pipeline instead of replacing them.

#### Step-by-Step Repository & Auth Setup (in `.env` on the Worker Host)

1. **Choose your Git provider & target repo** in `/path/to/agent-org/.env`:
   ```env
   GIT_PROVIDER=github          # github | gitlab | bitbucket | generic
   TARGET_REPO_URL=https://github.com/your-org/your-product.git
   GIT_BASE_BRANCH=main
   GIT_AUTHOR_NAME=Agent Org Bot
   GIT_AUTHOR_EMAIL=agent-bot@your-company.com
   ```
2. **Configure Authentication** (pick **one** method):
   - **Option A — HTTPS + Token (Recommended for GitHub / GitLab / Bitbucket)**:
     - **GitHub**: Create a Fine-Grained Personal Access Token (Permissions: `Contents: Read & Write`, `Pull requests: Read & Write`) and set `GIT_TOKEN=github_pat_...`.
     - **GitLab**: Create a Project/Group Access Token (`api`, `write_repository` scopes) and set `GIT_TOKEN=glpat-...`.
     - **Bitbucket**: Create a Repository/Workspace Access Token (`repository:write`, `pullrequest:write`) and set `GIT_TOKEN=...`.
     - `deploy.ts` passes `GIT_TOKEN` to git through environment variables at runtime (needs git 2.31+; never saved into `.git/config`, never on the command line) and uses the provider's REST API to open PRs/MRs automatically.
   - **Option B — SSH Deploy Key (Works for any Git host including self-hosted)**:
     - Generate a deploy key on the worker host: `ssh-keygen -t ed25519 -C "agent-org-deploy" -f ~/.ssh/id_ed25519_agent`
     - Add `~/.ssh/id_ed25519_agent.pub` to your repo's **Deploy Keys** (with write access).
     - Set `TARGET_REPO_URL=git@github.com:your-org/your-product.git` and leave `GIT_TOKEN=` empty.
     - *(For GitHub PRs over SSH, also run `brew install gh && gh auth login` on the worker host.)*
3. **Optional CI/CD Webhooks**:
   ```env
   UAT_DEPLOY_WEBHOOK_URL=https://ci.example.com/hooks/deploy-uat
   PROD_PROMOTE_WEBHOOK_URL=https://ci.example.com/hooks/promote-prod
   ```

#### Execution Flow on **Approve** (`"mode": "brownfield"`)
1. **Clone / Fetch**: Clones `TARGET_REPO_URL` into `workspaces/repos/<appName>` (or fetches `origin`).
2. **Feature Branch**: Checks out `agent/<taskId>` (or `spec.branch`).
3. **Stage, Commit & Push**: Writes `spec.files` into the repo (with path-traversal checks), commits (`feat(<appName>): task <taskId>`), and pushes to `origin`.
4. **Open PR**: Runs `gh pr create --fill --head <branch>` (if `gh` is available).
5. **Trigger CI/CD Webhook**: Sends `POST` with `{ appName, env, branch, gitSha, prUrl }` to `UAT_DEPLOY_WEBHOOK_URL` (or `PROD_PROMOTE_WEBHOOK_URL`) and reads `{ url }` from the response.
6. **Register & Notify**: Upserts the record in Postgres `environments` and posts the commit, PR, and UAT URL to Slack so `qa-testing` can verify the live UAT environment.

*(Note: Currently `deployBrownfield()` commits files provided in `deploy-env.files` rather than copying `workspaces/development/<taskId>/`.)*

---

## 3. Cross-Model Code Review & Failure Loops

- **Cross-Model Review**: Set `model.reviewer` in `g-brain/departments/development/config.yaml` (e.g. `ollama:qwen2.5:7b` for `$0` local review). Whenever `development` outputs code (`sandbox-exec`, `deploy-env`, or >800 chars), an independent review is appended to the Slack thread.
- **No-Fake-Pass Guardrail**: `qa-testing` must label checks `[ ] Pending sandbox execution` until `sandbox-exec` returns `exitCode: 0`.
- **Rejection Loop**: Clicking **Reject** on any gate moves the Agile board card back to `in_progress` and prompts in-thread for corrections.

---

## 4. Configurable Ticket & Wiki Integrations

Configure org-wide in `.env` or per-department under `integrations:` in `config.yaml`:
- **Tickets (`TICKET_PROVIDER`)**: `postgres` (default), `jira`, `linear`, `github`.
- **Wiki (`WIKI_PROVIDER`)**: `gbrain` (default), `confluence`, `notion`, `outline`.
