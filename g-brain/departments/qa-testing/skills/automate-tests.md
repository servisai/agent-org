# Skill: Automated Test Suite from Requirements

## Steps
1. **Recall**: Check `g-brain` (`lessons/`) for known flaky areas and test patterns.
2. **Map Requirements**: Plan one test per numbered acceptance check (`AC-*`) in the task, including empty and invalid input, limits, exact messages, and the effect of one control on another.
3. **Generate Tests**: Write automated test scripts (`node:test` + `fetch` against the running app, Vitest, or Pytest; `openApp(t)` from `qa-browser` for everything a user sees) covering happy paths, edge cases, and failure modes.
4. **Execute & Report**: Run the suite, collect pass/fail counts and failure logs, update the Agile board, and post a clear report to `#agent-qa-testing` (and `#agent-development` if regressions are found).
