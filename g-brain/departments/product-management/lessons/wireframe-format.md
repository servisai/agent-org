# Wireframe Format Preference

- Never output Mermaid diagrams for UI wireframes; Slack does not render them.
- Always provide:
  1. A Unicode box-drawing wireframe (`┌─┐ │ └─┘`) in a code block for quick reading in Slack.
  2. A self-contained ```html fenced code block (`<!DOCTYPE html>...`) so the runtime extracts and saves it to `artifacts/<taskId>-wireframe.html` for interactive browser review.
