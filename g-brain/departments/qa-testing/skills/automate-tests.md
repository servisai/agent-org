# Skill: Automated Test Suite from Requirements

## Steps
1. **Recall**: Check `g-brain` (`lessons/`) for known flaky areas and test patterns.
2. **Map Requirements**: Parse every `REQ-*` and Given/When/Then acceptance criterion from the PRD.
3. **Generate Tests**: Write automated test scripts (`node:test` + `fetch` against the running app, Vitest, or Pytest; browser/Playwright tests are not available in the offline sandbox) covering happy paths, edge cases, and failure modes.
4. **Execute & Report**: Run the suite, collect pass/fail counts and failure logs, update the Agile board, and post a clear report to `#agent-qa-testing` (and `#agent-development` if regressions are found).
