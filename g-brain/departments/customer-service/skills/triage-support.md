# Skill: Triage Support & Bug Feedback

## Trigger
- New support message posted to `#agent-customer-service`, or scheduled inbox poll.

## Steps
1. **Recall**: Query `g-brain` (`lessons/`) for similar past issues, known workarounds, and tone rules.
2. **Classify**: Categorize as `bug`, `how-to`, `feature-request`, or `billing`.
3. **Check Logbook**: Verify by ticket/email ID whether this was already handled.
4. **Draft Action**:
   - If `bug`: extract repro steps, severity, and draft an issue for Engineering.
   - Draft a clear, empathetic customer reply.
5. **Gate & Report**: Post the classification, proposed reply, and any external action in the Slack thread with **Approve / Reject** buttons. Do not send externally until approved.
6. **Record**: Write the outcome to `logbook/YYYY-MM-DD-<thread_ts>.md`.
