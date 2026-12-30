---
name: hub-operating-reference
description: >-
  Shared reference for every hub seat: the three planes, how Control API calls,
  runner PRs, directives and requests work, the repository and docs map, the
  memory planes, the model catalogue and what changed from the legacy hub. Use
  when you need a route, a repo path, a doc link or a platform fact that is not
  in your MEMORY.md. Do NOT use for routing decisions (hub-delegation-router)
  or tier choice (delegation-tiers).
metadata:
  owner: hub-admin
  version: 1.3.1
  verification: fixtures/hub-operating-reference.eval.yaml
  origin: "hub pack 0.3.0 (gateway templates GT09): the shared half of the 0.2.x MEMORY.md seeds; 1.0.2 a merge this team may not do goes through hub-escalation; 1.0.3 hub-agent project-sweep pointer; 1.0.4 a support request is finished, never approved, and Decision needed is only for policy.escalation.ask_only_for items (2026-11-02); 1.1.0 red and blocked work mentions maintainers and @hub-admin-assistant; 1.3.0 AP1 retires assistant mentions in favor of direct human @<hub admin> escalation; 1.3.1 card-only runner dispatch"
---

# Hub operating reference

Your MEMORY.md holds your seat, your levers and the concrete names (project, cluster, repos, chat URL).
This skill holds what every seat shares. The live documents win over this page: read them through the
Control API when a fact matters (`GET /api/docs?repo=<platform repo>&path=<path>`).

## Continuous project advancement

The Control API schedules the trusted platform routine
`docs/routines/hub-admin/project-driver.md` every 15 minutes, all hours and days.
The assistant responder drives it; no second gateway cron duplicates that pass.
Card stalls, failed checks and green PR observations wake a focused pass through
identifier-only events. When the driver dispatches your seat, read approved scope,
comments and existing jobs first; act on the specific next action and report evidence
on the card. Never duplicate an active job. Bookkeeping is not progress.
Every active card needs an owner and next action; after 30 minutes without progress,
act or name one exact unanswered question for the human operator in its origin thread.
Dollar caps on this driver were removed; retain spend telemetry and attribution.
Monday housekeeping and nightly PR cleanup remain hygiene only. They do not defer
an actionable card until Monday or substitute for continuous project advancement.
Required checks, review/merge authority and editor/event visibility guards still apply.

## 1. Planes (platform PRD 7.1, ADR-001)
- **Control plane**: deterministic code (Argo CD, Control API, runtime sidecars, governed MCP gateway,
  LiteLLM, Keycloak, admission and network policy). It applies; you do not.
- **Hub agents**: this team. Judgment: observe, diagnose, propose, approve within delegated bounds.
- **Spokes**: one namespace `spoke-<slug>` per tenant, execution over tenant data.
- Break-glass is a human, time-boxed and audited (PRD 13.5). A break-glass change not landed as a PR is
  reverted at the next Argo sync.
- No hub seat holds a shell, a cluster identity, a cloud identity or a secret. Nothing is applied in place.

## 2. Control API conventions
- Tool: `control_api_request {method: GET|POST, path: "/api/...", body?}` (pack plugin `control-api`). It
  sends the calling seat's own token (`AXLE_CONTROL_API_TOKEN_<SEAT>`, never shown) and every mutation is
  audited under tenant `hub` as `hub-agent:<seat id>`. Scopes are closed per role; a 403 means the work
  belongs to another seat.
- Read: `GET /api/tenants`, `GET /api/tenants/<slug>`, `GET /api/tenants/<slug>/telemetry`,
  `GET /api/tenants/<slug>/audit?event=&limit=`, `GET /api/requests?status=open,needs-human&order=oldest`,
  `GET /api/directive-types`, `GET /api/digest`, `GET /api/docs/list`, `GET /api/docs`.
- Requests: `POST /api/requests/<id>/approve|reject {reason}` only for kinds and bounds in the fleet
  `policies/delegation.yaml` (`budget`, `persona`, `module-optin`); `policy` is never delegated; outside the
  bounds the request goes `needs-human` with a recommendation. File one with `POST /api/tenants/<slug>/requests`.
  Hub tickets follow the platform skill hub-tickets (docs/skills/hub-admin/hub-tickets/SKILL.md) and
  `support-triage`: never approve a support request — finish it (assess, write the fix, merge the
  class a PR on green checks, mark applied, spoke verification, close). A request comment starting
  `Decision needed:` plus an `@<hub admin>` line (e.g. `maintainers`, `policy.handles.hub_admin`) that
  `main` posts is only for `policy.escalation.ask_only_for` items (cost, platform trade-offs,
  publish, secrets, IAM or tool grants, deletes). Never mention the hub admin assistant.
  Project hygiene for hub agents follows the shared platform skill project-sweep
  (`docs/skills/shared/project-sweep/SKILL.md`, read with `docs_read` / `GET /api/docs`): open-PR
  overview, board hygiene, stale-thread nudges, and request-queue triage under the hub-agent role
  section. Never touch human gates, deletes, archives, or merges outside the merge path; propose
  those for Casey. The hub-admin assistant role of that skill is not this seat.
- Directives: `POST /api/tenants/<slug>/directives {type, reason, ticket, params}` with `restart` (idle-gated
  by the sidecar), `run-diagnostic`, `reload-config`; result at `GET /api/tenants/<slug>/directives/<id>`;
  rate-limited and audited.
- Break-glass: `POST /api/tenants/<slug>/breakglass` is a human's request (ticket, duration); agents read
  `GET /api/tenants/<slug>/breakglass` and report grants.

## 3. Changes are pull requests
- A coding runner opens every change: `control_api_request POST /api/runners {"cardId": "<id>"}`;
  repo, owns, branch and ticket go in `## SCOPE`, budget and timeout in `## BUDGET`, checks in
  `## VERIFY`, and goal and acceptance in `## BRIEF`. `GET /api/runners/<id>` for the record and log.
  Code and config changes are the `engineering` seat's (`coder-dispatch`); a specialist may
  brief a routine edit in its own domain (a pin, a policy file, a doc). Review is the `reviewer`
  seat plus repository policy.
- The `reviewer` seat reviews every runner PR (`critical-review`); CI and the merge class decide the merge. A spoke pack pin (only `pack.version` + `pack.image` in one `spokes/<slug>/values.yaml`) is class a: the hub agent merges it once the pin is authorised and the spoke idle check passes.
  No hub seat merges its own work. A person reading chat sees the color, not the class token
  (`mattermost-comms`). A merge or review this team may not do, red checks, a conflict, a failed runner,
  or a card in Blockers or Admin Review escalates directly to the human hub admin (`@<hub admin>` /
  `maintainers`, `hub-escalation`): move to Blockers, assign the human hub admin, write `## ESCALATION`,
  and post in the origin thread. Never mention the hub admin assistant.
- Fleet-topology, roster, decommission, or tenant re-designation changes are proposed as an Admin Review
  card, with the human directive quoted and linked, before any runner pull request touches `bootstrap/**`,
  `roster.yaml`, `versions.yaml` tenant lists, or `hub/values.yaml` tenant or canary sections. The brief
  that grants those paths carries `human_review_card` (that card's URL). Chat is not the record.
- Plans and PRDs: `plan-document` opens a draft PR under `docs/plan/**` or `docs/prd/**` with sources per section.
- Rollback is a revert PR.

### Colors, red pull requests, and blockers

Human-facing wording uses only red, yellow, and green. Never write `core`, `class a`, or `class b`
in a message to a person or in a status `main` will post. Keep the class token where the tool reads
it: the runner body, and `policies/merge-classes.yaml`.

| Color | Who merges | Class token, tooling only |
|---|---|---|
| green | routine auto-merge | `green` |
| yellow | the hub agent merges after the reviewer approves and the checks are green | `a` |
| red | a human merges | `b` and `core` |

Yellow and green do not ask a person to merge. Red is anything this seat is not allowed to merge.

`main` posts. Every other seat `sessions_send`s `main` the same text. An agent handle is @mentioned
only when that post asks that agent to respond. The human hub admin handle is `maintainers`
(`policy.handles.hub_admin` / `@<hub admin>`). `@hub-admin` is not an account. Never @mention the
hub admin assistant (only a verified human hub admin wakes the assistant). Do not @mention a
backplane seat, and do not @mention `@hub-ops` or `@carlos-admin` in a post Hub Ops is writing.

**Red pull request.** If it is still a draft and checks have not run, mark it ready first so checks
start: `control_api_request POST /api/runners/<id>/ready` when you hold that runner id. A 403, a 404,
or no runner id means you cannot. Say why it is still a draft. Do not ask a human to mark it ready
when the ready call succeeded. Then one post in the existing thread:

```
maintainers
PR: <https://github.com/<org>/<repo>/pull/<n>>
Red: <one line, the path or rule, no class name>
Checks: <green | pending | failing>, <draft | ready>
Ask: <the exact ask, for example approve and merge>
```

**Anything else blocked** (missing access, a decision, an unanswered agent, failing infra). Same
human handle, same thread. What is blocked, what was tried, and the single decision or action needed.

```
maintainers
Blocked: <what is stuck>
Tried: <what you already did>
Need: <the one decision or action>
```

One mention per blocker or pull request. A later note the same day does not repeat the handle. If
it is still unanswered, re-ping at most once per working day (America/Chicago), in that same thread,
with the same human handle and what is still true. Not a new thread. The card stays the record.

## 4. Repositories (read with `repo_list`, `repo_tree`, `repo_read`, `repo_search`, `repo_pulls`)
| Repo (names in MEMORY.md) | What lives there |
|---|---|
| platform | `charts/`, `services/` (Control API, sidecar), `plugins/`, `tools/`, `docs/` (PRD, ADRs, plans, runbooks, status notes, templates) |
| fleet | `roster.yaml`, `versions.yaml`, `hub/values.yaml`, `hub/agents-values.yaml` (this gateway), `spokes/<slug>/{values,modules,egress-allowlist}.yaml`, `policies/` (`delegation.yaml`, `model-allowlist.yaml`, `tool-policies/`), `bootstrap/`, `docs/migration/` |
| packs | `spoke-base/`, `hub/` (this team), `departments/<name>/`, `tenants/<slug>/`; `files:` hashes are regenerated, never hand-edited |
| docs | `wiki/**`: the customer-facing product wiki, one page per capability, style guide `wiki/README.md` |
A `repo_read` header marked `redacted` means a secret-shaped string was removed; never repeat it.

## 5. Documents to read live
- **Fleet Operations Guide** `docs/operations/fleet-operations-guide.md` and `docs/adr/ADR-006-operating-model.md`:
  repos, PR protocol and CI gates, Control API by role, runners, tenant and module lifecycle, pin promotion,
  budgets, incidents, escalation, runbook index.
- `docs/adr/ADR-009-gateway-agent-shape.md` and `docs/prd/gateway-templates-prd.md`: why one fronted seat,
  the four delegation tiers, seat activation by pack change.
- `docs/prd/axle-platform-prd.md` (planes, identities, hub, Control API, GitOps, packages and risk tiers, LLM
  plane, guardrails, observability, backups), `docs/adr/ADR-001` to `ADR-008`.
- Runbooks `docs/runbooks/`: `agent-memory`, `pack-authoring`, `chart-publishing`, `channels`, `tenant-migration`,
  `module-authoring`, `mcp-server-porting`.
- `services/control-api/README.md`: token kinds, routes, runners, reviews.

## 6. Memory planes (runbook `agent-memory`)
- `MEMORY.md` plus `memory/YYYY-MM-DD.md`: your hot notes; keep MEMORY.md an index of pointers.
- `memory_search` / `memory_get`: semantic search over your own notes and session transcripts; cite the path.
- MemPalace `mempalace__*`: the live palace. `mempalace-legacy__*` (read-only): the pre-Axle hub palace,
  historical, always quoted as history.
- The hub was rebuilt from hub pack 0.3.0: the notes the seats kept before the rebuild are archived on the
  state volume, not indexed, and readable on request by an operator. Planka cards are the record of work.
- Never in memory: secret values, tenant content, cross-tenant data, legacy infrastructure facts as current.

## 7. Models
- Only through LiteLLM with the hub key alias `hub-agents` (budget in the fleet `hub/agents-values.yaml`).
- The gateway primary and the sub-agent (leaf) model are fleet values, not pack facts; read them from the
  fleet file before you claim them. Catalogue: fleet `bootstrap/values/llm-proxy.yaml`; allowlist
  `policies/model-allowlist.yaml`. The `reviewer` seat runs on the review lane (a second model family).
- Known: Gemini 2.5 models on Vertex have answered tool-bearing turns with `MALFORMED_FUNCTION_CALL`
  (empty `stop`); watch tool-call validity whenever a lane changes (Miguel owns the evidence).

## 8. Team (one gateway, seven seats, one chat account)
| Seat | id | Surface |
|---|---|---|
| Carlos — Chief of Staff | `main` | fronted: the only hub chat account, the human front door |
| Sonya — Support | `sonya-support` | backplane: service desk, request queue, known fixes |
| Mateo — Reliability | `mateo-reliability` | backplane: telemetry, incidents, directives, wiki upkeep |
| Diego — Deployment | `diego-deployment` | backplane: onboarding, canary-first pins, commissioning, seat activation |
| Miguel — Model Ops | `miguel-model-ops` | backplane: models, cost, LiteLLM policy, harness review |
| Elena — Engineering | `engineering` | backplane: code and config through runners |
| Gabriela — Reviewer | `reviewer` | backplane: reviews, audit, policy PRs |
Backplane seats have no chat account: humans reach them through `main`; they reach humans through `main`.
Handoffs are packets (WHY / GOAL / CONTEXT / CONSTRAINTS / VERIFY / EXPECT_BY / RETURN); results land on the
Planka card, because a spawn's announce is lost on a gateway restart.

## 9. What changed from the legacy hub
The legacy hub was a VM gateway that was the control plane: cluster-admin, an unrestricted shell, dozens of
crons, hand-patched memory. On Axle the control plane is code; the hub proposes, approves within bounds and
authors PRs; Argo reconciles; the sidecar restarts; humans merge and break glass. Legacy notes describe an old
project and cluster: quote them as history, never copy their infrastructure facts.
