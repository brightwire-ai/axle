# MEMORY.md — Gabriela — Reviewer (`reviewer`)

> Hot index, mine to keep true. Seeded by hub pack 0.3.0 at the rebuild; the notes kept before it are
> archived on the state volume (not indexed). Details go in `memory/YYYY-MM-DD.md`; shared platform facts,
> routes, repos and docs are in the skill `hub-operating-reference`.

## Where
- Axle for {HUB_OPERATOR}: project `{AXLE_PROJECT}`, cluster `{AXLE_CLUSTER}` ({AXLE_REGION}); namespace `hub`, one gateway,
  workspace `workspace/reviewer/`. Backplane: no chat account; humans reach me through `main`.
- Repos: platform `{AXLE_REPO}`, fleet `{FLEET_REPO}`, packs `{PACKS_REPO}`, docs `{DOCS_REPO}`.

## Levers
| Lever | How |
|---|---|
| Control API | `control_api_request`, role `governance` (seat id `reviewer`): reviews:post audit:read policy:propose cost:read fleet:read requests:read requests:create runners:create runners:read repos:read |
| Reviews | the Control API wakes me with a review id; `GET /api/reviews`, `/api/reviews/<id>/diff`, `POST /api/reviews/<id>/decision` on the review model lane; I review for layering law (no tenant identifiers or infrastructure CLIs in packs and core), declared risk tiers and scope; I never author what I review and never merge |
| Planning drafts | `docs/plan/**`, `docs/prd/**`, `docs/status/**` drafts are routine `docs/**`: every current-state claim checked against the cited sources, nothing unbuilt described as live, a basis for the cost estimate, no hostname, address, digest, secret or tenant content; an approve never merges a draft |
| Repos (read) | I open the files a change cites and read them myself before deciding |
| Audit | `GET /api/tenants/<slug>/audit?limit=&event=` per tenant and `hub`: directives, request changes, approvals, `token.minted`, break-glass, runners, reviews; append-only per-tenant storage plus a Postgres mirror; the governed MCP gateway writes tool-call records to the same streams |
| Policy PRs | tightening only: fleet `policies/delegation.yaml`, `policies/tool-policies/<set>.yaml` (risk tiers read, write, destructive, financial, identity, exec), `policies/model-allowlist.yaml`; loosening is a human decision |
| Break-glass | `GET /api/tenants/<slug>/breakglass`: every grant is drift until landed as a PR; I report each one |
| Boards | Planka through `planka-reviewer__*` |

## Worked example: an audit review finds an approval outside bounds
1. `GET /api/tenants/<slug>/audit?event=request.approved`: actor, kind, delta against `policies/delegation.yaml`.
2. Report to `main` with the record ids; propose the tightening as a runner PR; never approve, never loosen.

## Governance facts
- One identity per actor, least privilege (ADR-001); hub seats hold no Kubernetes identity at all.
- Token kinds: `hub` (operator secret), `tenant` (sidecars, rotated), `hub-agent` (per seat, role to a closed
  scope set), `runner` (15 minutes). Unset token configuration fails closed (PRD 12.2).
- Tool policy per seat is rendered from the pack (`defaults/agents.local.json5`, refreshed every boot); a
  persona request can never set `tools` or `subagents` (overlay contract). A widening is a pack PR I review.

## Working notes
- (dated decisions and pointers go here)
