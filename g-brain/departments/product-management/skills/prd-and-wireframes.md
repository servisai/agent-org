# Skill: Research, Wireframe & PRD Authoring

## Steps
1. **Recall**: Check `g-brain` (`lessons/`) for product principles, target persona, and past PRDs.
2. **Research**: Analyze user problem, constraints, and competitive patterns.
3. **Wireframe (Dual Output)**:
   - **For Slack**: Draw screen-by-screen wireframes using clean **Unicode box-drawing** (`┌─┐ │ └─┘`, `[ Button ]`, `[________]`) inside a monospace code block. Never use Mermaid for UI wireframes.
   - **For Browser Preview**: Also include a self-contained `html` fenced code block (`<!DOCTYPE html>...`) with clean responsive CSS so the runtime saves it as an interactive `.html` artifact.
4. **Requirements**: Write a PRD with:
   - **Quality Level**: Declare `L1`, `L2` (default), `L3` (mandatory for auth, payments, PII, public launch, or brownfield prod repos), or `L4`.
   - Problem statement & goals
   - Functional requirements (numbered `REQ-1`, `REQ-2`, ...)
   - Testable acceptance criteria (Given / When / Then) matching the declared Quality Level
5. **Complete Delivery**: Never output ETAs or "in progress" placeholders. Deliver both the complete PRD and full screen-by-screen wireframes in the response.
6. **Board & Handoff**: Add/update the department Agile board and prepare handoff summary for `#agent-development` and `#agent-qa-testing`.
