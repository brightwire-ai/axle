# Hub Admin Assistant approvals

This note defines the blast-radius tiers, verified approval surfaces, instruction dispatch, and auto-resume loop for Hub Admin Assistant work (issue 70). Support-page KPIs and the Admin Review rename are separate changes.

The tier table lives in `services/control-api/src/approval-tiers.js`. Unknown or malformed actions resolve to `T3_VERIFIED`.

## Tiers

| Tier | Meaning | Instruction or Auto mode | Approval |
|---|---|---|---|
| `T0` | Read and propose | Allowed | Standard read or triage scope |
| `T1` | Routine, reversible work, including `runner.dispatch.draft_pr` | With `ASSISTANT_INSTRUCTION_DISPATCH_ENABLED` off, dispatch matches the previous behaviour. With the flag on, a non-human dispatch of a hub card sitting on the review list is refused, and a verified hub-admin instruction may skip that hop for a T1 draft PR. Auto mode, when enabled elsewhere, unlocks only this tier | Verified hub-admin session when Auto mode is off |
| `T2` | Medium scoped writes | Never proceeds on an instruction or on Auto mode | One-click verified hub-admin approval |
| `T3_VERIFIED` | High-risk, governance, security, or any unknown action | Never proceeds on an instruction or on Auto mode | Verified hub-admin session plus confirmation |
| `T3_ATTENDED` | Out-of-band destructive or root operations | Never proceeds in-hub | Attended operator terminal only |

`runner.dispatch.draft_pr` is `T1` only when the dispatch opens a draft pull request, touches no protected path, is not a topology, roster, or decommission change, and is not a merge or rollout. Protected paths, topology owns, merges, and rollouts keep today's gates, including the Human Review card requirement for hub topology.

## Instruction dispatch

The review-list hop is behind `ASSISTANT_INSTRUCTION_DISPATCH_ENABLED`. With the flag off, dispatch matches the previous behaviour, including non-human dispatch of a hub card on Human Review or Admin Review. With the flag on, a hub-agent, assistant, or other non-human principal cannot dispatch a non-topology hub card that is sitting on the review list, and an unreadable card list fails closed. Topology owns still use the existing review-card gate, including when the card is already on Human Review or Admin Review.

When a verified human hub-admin session (`kind: human`, `role: hub-admin`, `binding: hub`, not an assistant account) instructs a `T1` draft-PR dispatch and the flag is true, `POST /api/runners` and hub MCP `runners_create` pass `instruction` only when the caller sets it, and `Runners.dispatchCard` may skip that hop. The skip opens a draft pull request. A subagent dispatch does not receive that skip. Card labels, label ids, and the Planka card title are part of the T1 check, including a decommission or retired label or title. A label-bearing entry is resolved by id. An attached name is used only when the entry has no id. A label id stays unresolved until the board labels name it. The Control API records `approval.instructed` with approver, surface, scope (card, repo, paths), and tier only after the card is confirmed to be on the review list and the hop is skipped. The skip is refused if that audit record cannot be written. The flag defaults to `false`. A verified human hub-admin dispatch that does not use that instruction skip keeps the existing human dispatch behaviour.

## Verified approval

Approvals are bound to a verified human hub-admin identity. Chat text alone never approves. Mattermost `approve plan N` text is routed as a mention and does not approve. Teams plan commands remain the enrolled-admin plan path and enqueue a resume row after a verified approval. The chat-turn `approve` signal may remain a hint; gated actions require the verified approval record.

HTTP decisions derive `surface` as `pulse-assistant`. Request approve and reject on `/api/hub/approvals*` require a one-use confirmation bound to the request payload hash, for every tier. The first call without a confirmation id returns `403` with a confirmation id; an unknown id is refused. Pulse shows that confirmation and requires a second Confirm click from the same person before it accepts the confirmation.

Human hub-admin routes:

- `GET /api/hub/approvals`
- `GET /api/hub/approvals/:id`
- `POST /api/hub/approvals/:id/approve`
- `POST /api/hub/approvals/:id/reject`

Hub Pulse shows a Pending Approvals panel on `/assistant` and a deep-link page at `/assistant/approvals/[id]`. Both post with the signed-in admin's session.

Every decision and refusal is audited with approver, surface (`pulse-assistant`, `pulse-support`, `planka`, `mattermost`, `teams`), scope, and tier.

A duplicate approval returns `409`. An expired approval returns `410`. Both are audited. Expiry is re-checked before resume. A card review cycle begins when the card enters the review list and stays open while the card remains there. Re-listing reuses that cycle, so a second approve is a duplicate and writes no extra resume row. A later re-entry starts a new cycle. A cycle is closed only after a complete successful review listing shows the card has left review, and only when the card was last seen before that listing started. A missing or partial read never closes a cycle.

## Auto-resume

A verified approval of a plan, request, or gated card step enqueues exactly one textless `approval.resumed` work row keyed by approval id and wakes the outbox immediately. Default mention wait and webhook delivery include `approval.resumed`. An approval does not report success unless that resume row is queued. If the plan, request, or card step is already applied and the resume row is missing, a later decision retries only the resume and does not apply the change again. The legacy `POST /api/requests/:id/approve` path uses that same retry. Teams and Planka plan approvals use the same rule. Listing pending approvals registers hub review-list cards. Planka approval comments are accepted only on the hub slug, and the comment author is re-read from Planka before deciding. Card and ticket approvals resume even when plans are disabled.

## High-risk authorization

Protected, attended, human-only, access-approval, and production controls stay unchanged. `T2` and `T3` actions never proceed on an instruction or on Auto mode.
