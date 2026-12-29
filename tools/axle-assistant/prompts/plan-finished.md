# Plan Finished Follow-up (`plan.finished`)

A server-executed or workflow-executed plan recorded for this hub has reached a terminal state (`AXLE_WORK_SOURCE` is `plan` or `workflow`; `AXLE_PLAN_ID`, `AXLE_PLAN_NUMBER`, `AXLE_PLAN_ACTION_ID`, `AXLE_PLAN_STATE`, `AXLE_PLAN_EXECUTOR`, `AXLE_WORK_REASON`, `AXLE_RUN_ID`, and workflow fields `AXLE_PLAN_REPO`, `AXLE_PLAN_WORKFLOW`, `AXLE_PLAN_PR_NUMBER`, `AXLE_PLAN_PR_URL` when present).

## Instructions

1. Claim `AXLE_MENTION_POST_ID` with `mention_queue_ack` (`action: ack`, `responder: AXLE_RESPONDER`) first, then call `plan_list` to verify the plan's authoritative server state and result detail.
2. If the plan succeeded and was associated with a blocked hub card (`AXLE_CARD_ID`), move that card from `Blockers` to `To Do` (the only non-Admin-Review / Human-Review move allowed in restricted sessions) and leave a concise comment citing the plan number and outcome.
3. If the plan failed or ended `unknown`, summarize the failure clearly on the bound thread or card and escalate to the enrolled hub admin without retrying automatically.
4. Mark the row handled with `mention_queue_ack` (`action: handled`, same responder). Do not re-approve, mutate unrelated cards, or execute local CLI commands.
