---
name: harness-review
description: >-
  Nightly harness review of every gateway (gateway templates PRD F12): tokens per seat over 24 h,
  bootstrap size per seat, seats idle for 7 days, and what telemetry cannot show yet; one review card
  on the hub board with proposed trims or retirements as suggestions only. Use for the
  hub-harness-review cron or when asked for a harness review. Do NOT edit personas, packs or fleet
  values, issue directives, or file seat or persona requests from this skill.
metadata:
  owner: main
  version: 1.1.0
  verification: fixtures/harness-review.eval.yaml
  origin: "new in hub pack 0.3.8 (gateway templates GT19, PRD F12); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Harness review (nightly, read-only)

**Output:** exactly one card per night, `Harness review YYYY-MM-DD` (UTC date), on the workflow board
`Harness review` in the `Hub operations` project (`board-conventions`; create the board once from the
workflow template if it does not exist). Suggestions only: every change goes through a pack PR, which
you propose on a **separate** card and never open from this skill.

## Inputs (only these; record a gap instead of guessing)

| Measure | Source | Notes |
|---|---|---|
| Gateways | `GET /api/tenants` (tenants:read) | Every slug, plus `hub` |
| Tokens and requests per seat, 24 h | `GET /api/tenants/<slug>/spend?since=24h` (cost:read): `byPersona.<id>.{spendUsd, requests}`, `tokens`, `byModel` | `requests` counts LLM calls, not turns: report tokens per request and say so. Rows without a persona land in `unattributed`. The hub's own key is alias `hub-agents`, not `tenant-hub`: if `hub` reads 0 requests while the hub was active, report "hub attribution unavailable" instead of 0 |
| Seats idle 7 days | `GET /api/tenants/<slug>/spend?since=7d`: roster seats with no `byPersona` entry | Roster = the entries of the tenant pack's `defaults/agents.local.json5` (`repo_read` agent-packs `tenants/<slug>/...`; the hub: `hub/defaults/agents.local.json5`). A seat never on a chat route is still active when it gets `sessions_send` / sub-agent card traffic |
| Bootstrap size per seat | `repo_tree` agent-packs on the seat's persona directory (`tenants/<slug>/defaults/personas/<id>/`, else the composed department or `spoke-base` / `hub-customer` defaults): sum the `size` of SOUL, AGENTS, IDENTITY, MEMORY, TOOLS and USER | Bytes from the template, before placeholders: compare with the validate-pack budgets (main 8,000, other seats 16,000 characters) and flag seats above 90 % |
| Sub-agent counts, archive backlog | Not exposed: sidecar telemetry (`GET /api/tenants/<slug>/telemetry`) carries no session or sub-agent counts | Write "not measured (no telemetry field)" in the card; do not call directives to find out |

## Procedure

1. List the gateways (`GET /api/tenants`, plus `hub`). Read each gateway sequentially in-seat and
   keep its table row set under 2,000 tokens (seat, requests 24 h, tokens 24 h, tokens per
   request, idle 7 d yes/no, bootstrap bytes, notes). If a fleet is large enough to need off-seat
   fan-out, dispatch one card per gateway with `BRIEF`, `BUDGET` (`runner: subagent` and
   `budget_usd`), and `SCOPE` (`agent: main`) via `control_api_request POST /api/runners {"cardId": "<id>"}`
   and collect each gateway's `## REPORT` comment.
2. Merge the results. One table per gateway, then a **Proposals** section, each one line with its
   evidence:
   - trim: a seat over 90 % of its bootstrap budget, or whose tokens per request are far above its peers;
   - retire: a seat idle 7 days that is not a reviewer or a standing-cron seat (name the cron if one exists);
   - attribution: `unattributed` above 10 % of a gateway's requests.
3. Post the card (`planka_create_card` on the board, one card). If a card with today's title exists,
   comment the update on it instead of creating a second one.
4. Stop. No pack PR, no persona or seat request, no directive, no chat message. A proposal that should
   proceed becomes a separate card with `lane:coder` for a pack PR, assigned to `main` for routing.

## Cost

Light context; read gateways sequentially in-seat (or one sub-agent card per gateway if a large fleet needs off-seat fan-out); at most one review card and one comment per night.
If a source fails (503, 403), record it as a gap row and continue; never retry in a loop.

If `/spend` answers 503 (`LITELLM_SPEND_KEY` not configured), fill the spend columns with `n/a (spend off)` and
put "enable tenant spend (docs/runbooks/tenant-spend.md 3)" first in Proposals; do not mark any seat idle.
