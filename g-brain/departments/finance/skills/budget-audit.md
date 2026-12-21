# Skill: Token Budget Audit & Spend Report

## Steps
1. **Query Telemetry**: Read today's and 7-day `token_usage` rows grouped by `department` and `model`.
2. **Compare Against Budgets**: Check spend against the daily/monthly thresholds in `must-remember.md`.
3. **Detect Anomalies**: Flag runaway worker loops, high-retry tasks, or heavy `pro` model usage where `flash` would suffice.
4. **Report**: Update the Finance Agile board and post a human-readable budget & burn summary in `#agent-finance`.
