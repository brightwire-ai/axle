# Hub Admin Assistant approvals

This note defines the blast-radius tiers, verified approval surfaces, instruction dispatch, and auto-resume loop for Hub Admin Assistant work (issue 70). Support-page KPIs and the Admin Review rename are separate changes.

The tier table lives in `services/control-api/src/approval-tiers.js`. Unknown or malformed actions resolve to `T3_VERIFIED`.

## Tiers

| Tier | Meaning | Instruction or Auto mode | Approval |
|---|---|---|---|
| `T0` | Read and propose | Allowed | Standard read or triage scope |
| `T1` | Routine, reversible work, including `runner.dispatch.draft_pr` | Instruction dispatch may skip the review-list hop when `ASSISTANT_INSTRUCTION_DISPATCH_ENABLED` is true. Auto mode, when enabled elsewhere, unlocks only this tier | Verified hub-admin session when Auto mode is off |
| `T2` | Medium scoped writes | Never proceeds on an instruction or on Auto mode | One-click verified hub-admin approval |
| `T3_VERIFIED` | High-risk, governance, security, or any unknown action | Never proceeds on an instruction or on Auto mode | Verified hub-admin session plus confirmation |
| `T3_ATTENDED` | Out-of-band destructive or root operations | Never proceeds in-hub | Attended operator terminal only |

`runner.dispatch.draft_pr` is `T1` only when the dispatch opens a draft pull request, touches no protected path, is not a topology, roster, or decommission change, and is not a merge or rollout. Protected paths, topology owns, merges, and rollouts keep today's gates, including the Human Review card requirement for hub topology.

## Instruction dispatch

When a verified human hub-admin session (`kind: human`, `role: hub-admin`, `binding: hub`, not an assistant account) instructs a `T1` draft-PR dispatch and `ASSISTANT_INSTRUCTION_DISPATCH_ENABLED=true`, `Runners.dispatchCard` may proceed without a prior review-list hop. The Control API records `approval.instructed` with approver, surface, scope (card, repo, paths), and tier. The flag defaults to `false`. Assistant principals, service tokens, unverified chat text, and any action above `T1` keep today's gates.

## Verified approval

Approvals are bound to a verified human hub-admin identity. Chat text alone never approves. The chat-turn `approve` signal may remain a hint; gated actions require the verified approval record.

Human hub-admin routes:

- `GET /api/hub/approvals`
- `GET /api/hub/approvals/:id`
- `POST /api/hub/approvals/:id/approve`
- `POST /api/hub/approvals/:id/reject`

Hub Pulse shows a Pending Approvals panel on `/assistant` and a deep-link page at `/assistant/approvals/[id]`. Both post with the signed-in admin's session.

Every decision and refusal is audited with approver, surface (`pulse-assistant`, `pulse-support`, `planka`, `mattermost`, `teams`), scope, and tier.

A duplicate approval returns `409`. An expired approval returns `410`. Both are audited. Expiry is re-checked before resume.

## Auto-resume

A verified approval of a plan, request, or gated card step enqueues exactly one textless `approval.resumed` work row keyed by approval id and wakes the outbox immediately. Planka `## APPROVE PLAN N` comments and enrolled hub-admin card decisions use the same verified path. Card and ticket approvals resume even when plans are disabled.

## High-risk authorization

Protected, attended, human-only, access-approval, and production controls stay unchanged. `T2` and `T3` actions never proceed on an instruction or on Auto mode.
