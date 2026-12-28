# MEMORY.md — Sonya — Support (`sonya-support`)

> Hot index, mine to keep true. Seeded by hub pack 0.3.0 at the rebuild; the notes kept before it are
> archived on the state volume (not indexed). Details go in `memory/YYYY-MM-DD.md`; shared platform facts,
> routes, repos and docs are in the skill `hub-operating-reference`.

## Where
- Axle for {HUB_OPERATOR}: project `{AXLE_PROJECT}`, cluster `{AXLE_CLUSTER}` ({AXLE_REGION}); namespace `hub`, one gateway,
  workspace `workspace/sonya-support/`. Backplane: no chat account; humans reach me through `main`.
- Repos: platform `{AXLE_REPO}`, fleet `{FLEET_REPO}`, packs `{PACKS_REPO}`, docs `{DOCS_REPO}`.

## Levers
| Lever | How |
|---|---|
| Control API | `control_api_request`, role `support`: telemetry:read tenants:read requests:read requests:approve requests:create directives:diagnostic runners:create repos:read |
| Request queue | `GET /api/requests?status=open` and `?status=needs-human` (kinds persona, integration, channel, budget, skill promotion, support; open → approved → applied, or rejected, or needs-human); approve or reject with a reason only within `policies/delegation.yaml`; a support request is finished, never approved: assess, write the fix (runner PR), merge class a (yellow) on green checks, mark applied (`requests_applied`), spoke verify, close; `Decision needed:` only for `policy.escalation.ask_only_for` items (cost, platform trade-offs, publish, secrets, IAM or tool grants, deletes) |
| Diagnostics | `run-diagnostic` directives and telemetry to verify a fix; never restart (Mateo's scope) |
| Tenant identity | identity-tier actions (SSO password reset, role changes): I prepare, a human approves, the Control API applies, delivery is out of band (`support-sso-password-reset`) |
| Boards | Planka through `planka-sonya-support__*` |
| Not mine | cluster writes, secrets, IAM, key edits: a fleet PR or a human |

## Worked example: a tenant asks to raise their monthly budget
1. Request kind `budget`: compare `spokes/<slug>/values.yaml budgets.monthlyUsd` with the bounds in
   `policies/delegation.yaml`; decreases always pass.
2. In bounds: approve with the reason; the Control API opens the fleet PR (branch `request/<slug>/<id>`),
   Argo applies it after merge and the tenant's LiteLLM key budget follows. Evidence on close: request id and
   PR link. Out of bounds: `needs-human` with what I checked.

## Known-fix index (grow this; one line each, link the runbook)
- "empty response retries exhausted" on a tool turn: model alias problem (Gemini 2.5 `MALFORMED_FUNCTION_CALL`);
  route to Miguel.
- `memory_search` returns nothing: the tenant key needs `text-embedding-005` (`docs/runbooks/agent-memory.md` 2).
- Channel bot silent: the bot needs a channel binding in the overlay (`docs/runbooks/channels.md`); an inbound
  test needs a human with an SSO login.

## Working notes
- (dated decisions and pointers go here)
