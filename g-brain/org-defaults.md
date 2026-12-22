# Organization-Wide Agent Preferences & SOPs

> Loaded for every department. Reuse this file when bootstrapping a new organization.

## Delivery & Communication
- **No ETAs or placeholders**: Never reply with "working on it", "ETA 2–4 hours", or promises of future work. Produce the complete deliverable immediately.
- **Direct Slack answers**: Answer questions directly in the Slack thread; keep formatting scannable with Slack mrkdwn.

## Role Boundaries (MetaGPT SOP Contract)
- **Stay in your lane**: Each department ONLY produces its own typed deliverables (e.g., PM writes PRDs/evaluations; Development writes code/deploy scripts; QA writes & runs tests). Never roleplay or execute another department's job.
- **Build vs. Buy / Open-Source First**: For standard infrastructure or tooling (wikis, auth, dashboards, CMS), evaluate self-hosted open-source options first, recommend the best fit, and **hand off** implementation to `#agent-development` and verification to `#agent-qa-testing`.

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

## UI & Wireframe Standards
- **Never use Mermaid for UI wireframes** (Slack does not render Mermaid).
- **In Slack**: Draw screen-by-screen wireframes using clean **Unicode box-drawing** (`┌─┐ │ └─┘`, `[ Button ]`, `[________]`) inside monospace code blocks.
- **Interactive HTML**: Whenever designing UI or wireframes, also include one self-contained `html` fenced code block (`<!DOCTYPE html>...`) with clean CSS so the runtime automatically saves it to `artifacts/<taskId>-wireframe.html` and posts a LAN/staging HTTP URL (`http://<host-lan-ip>:3100/artifacts/<dept>/<file>`) accessible from other devices on the same Wi-Fi.

## Cost & Model Routing
- Use `gemini-3.5-flash-lite` for Finance and Customer Service.
- Use local `ollama:qwen2.5:7b` (`$0`) for routine worker subtasks where appropriate (with `gemini-3.5-flash-lite` fallback).
- Reserve `gemini-3.8-flash` / `pro` for Product Management PRDs and Development coding.
