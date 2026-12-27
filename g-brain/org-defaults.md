# Organization-Wide Agent Preferences & SOPs

> Loaded for every department. Reuse this file when bootstrapping a new organization.

## Delivery & Communication
- **No ETAs or placeholders**: Never reply with "working on it", "ETA 2–4 hours", or promises of future work. Produce the complete deliverable immediately.
- **No unverified pass claims**: Never mark `[x] Passed` or claim a URL/build/test is operational unless a real, test-backed `run_sandbox` run (recognised test runner, exit `0`, tests executed) proved it. The runtime checks this evidence itself.
- **Direct Slack answers**: Answer questions directly in the Slack thread; keep formatting scannable with Slack mrkdwn.

## Role Boundaries (MetaGPT SOP Contract)
- **Stay in your lane**: Each department ONLY produces its own typed deliverables (e.g., PM writes PRDs/evaluations; Development writes code/deploy scripts; QA writes & runs tests). Never roleplay or execute another department's job.
- **QA Workflow Route (`QA_WORKFLOW_MODE`)**:
  - `pre_uat` *(default)*: Dev builds and verifies in a sandbox (tool loop), the runtime auto-dispatches QA **before** `deploy_uat`, and QA tests that exact build (resolved from the task graph, mounted read-only at `/workspace/app`). Defects go back to Dev (max 2 rounds); only after QA passes does PM run the Release Readiness Gate and propose the UAT deployment.
  - `uat_first`: PM proposes `deploy_uat` first, and QA tests the live UAT URL (not yet supported by the Dev/QA tool loop).
- **Build vs. Buy (SaaS vs. Self-Hosted Open-Source)**: For standard tooling or infrastructure (wikis, auth, dashboards, CMS, CRM), always present **both** paths with a brief comparison (cost, setup effort, pros/cons):
  1. **Managed SaaS options** (zero ops, fastest to launch), and
  2. **Self-hosted open-source options** (full control, zero license fee, deployed by `#agent-development`).
  Give a clear recommendation, and include `handoffs` to `#agent-development` / `#agent-qa-testing` for the self-hosted path so the human can either click **Approve** to deploy it or reply to choose a SaaS option.

## Cross-Department Handoff Format
When your output requires downstream work by another department, append a fenced `handoffs` JSON block at the end of your response:
```handoffs
[
  {
    "department": "development",
    "priority": "p1",
    "title": "Short Agile board ticket title",
    "prompt": "Complete, self-contained instructions and acceptance criteria for the receiving department."
  }
]
```

A `development` ticket that changes a deployed app also has `"app": "<app name>"`.

## UI & Wireframe Standards
- **Never use Mermaid for UI wireframes** (Slack does not render Mermaid).
- **In Slack**: Draw screen-by-screen wireframes using clean **Unicode box-drawing** (`┌─┐ │ └─┘`, `[ Button ]`, `[________]`) inside monospace code blocks.
- **Interactive HTML**: Whenever designing UI or wireframes, also include one self-contained `html` fenced code block (`<!DOCTYPE html>...`) with clean CSS so the runtime automatically saves it to `artifacts/<taskId>-wireframe.html` and posts a LAN/staging HTTP URL (`http://<host-lan-ip>:3100/artifacts/<dept>/<file>`) accessible from other devices on the same Wi-Fi.

## Cost & Model Routing
- Use `gemini-3.5-flash-lite` for Finance and Customer Service.
- Use local `ollama:qwen2.5:7b` (`$0`) for routine worker subtasks where appropriate (with `gemini-3.5-flash-lite` fallback).
- Reserve `gemini-3.8-flash` / `pro` for Product Management PRDs and Development coding.

## Configurable Integrations (Per-Org `.env` or Per-Dept `config.yaml`)
- **Ticket / Issue Management (`TICKET_PROVIDER`)**: `postgres` (default local board), `jira`, `linear`, or `github`.
- **Wiki / Knowledge Base (`WIKI_PROVIDER`)**: `gbrain` (default local Markdown), `confluence`, `notion`, or `outline`.

## Product Quality Levels (L1–L4)
- **Default**: `L2` (unless overridden by `DEFAULT_QUALITY_LEVEL=L3` or brownfield/prod repo detection).
- **Auto-escalate to `L3`** whenever a task involves: **authentication/RBAC, payments/billing, PII/customer data, public/external launch, or brownfield production repos**.
  - **L1 (Prototype/PoC)**: Happy-path works, basic smoke test (`exit 0`).
  - **L2 (Internal MVP / UAT)**: Responsive UI (mobile + desktop), loading/empty/error states, input validation, DB persistence, API (`200`/`400`/`404`) + Playwright E2E on live UAT.
  - **L3 (Production / Enterprise)**: L2 + accessibility (labels, focus, contrast), zero console errors, cross-model security review, structured logging, health checks, rollback notes, full `REQ-*` traceability.
  - **L4 (Mission-Critical)**: L3 + WCAG AA audit, SAST/dependency scan, load/stress benchmarks, canary deploy verification.


