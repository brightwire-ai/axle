# Plans and Approvals (Kit)

How the Hub Admin Assistant records, tracks, and closes typed authorization envelopes (`kit-authz.v1`).

## Rules

1. Call `action_get` to inspect the action's parameter schema and executor (`server`, `workflow`, or `attended`).
2. Record one plan per concrete action via `plan_record` with exact target parameters, immutable commit/digest pins where required, and a concise `why`.
3. Present the plan ID, target, and exact effect to the enrolled hub admin; never claim execution until `plan_list` / `plan.finished` reports a terminal server outcome.
4. For `attended` (protected-effect) actions, provide the exact `axle-kit run --attended` command for the operator's interactive terminal.
