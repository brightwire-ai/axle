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
  version: 1.2.1
  verification: fixtures/hub-operating-reference.eval.yaml
  origin: "hub pack 0.3.0 (gateway templates GT09): the shared half of the 0.2.x MEMORY.md seeds; 1.0.2 a merge this team may not do goes through hub-escalation; 1.0.3 hub-agent project-sweep pointer; hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names; 1.1.0 AP1 retires assistant mentions in favor of direct human @<hub admin> escalation; 1.2.1 card-only runner dispatch"
---

# Hub operating reference

Your MEMORY.md holds your seat, your levers and the concrete names (project, cluster, repos, chat URL).
This skill holds what every seat shares. The live documents win over this page: read them through the
Control API when a fact matters (`GET /api/docs?repo=<platform repo>&path=<path>`).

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
  belongs to another seat. `control_api_request` is the hub agent route for operations that shared platform
  docs name by hub-admin MCP tool (`repos_issue`, `repos_issue_create`, `repos_issue_comment`, `requests_list`,
  `requests_get`); never diagnose a missing admin MCP tool on a hub seat. Before asking a user for a
  transcript, check local support records (`GET /api/requests`, `payload.hubIssue`) and repository source.
- Read: `GET /api/tenants`, `GET /api/tenants/<slug>`, `GET /api/tenants/<slug>/telemetry`,
  `GET /api/tenants/<slug>/audit?event=&limit=`, `GET /api/requests?status=open,needs-human&order=oldest`,
  `GET /api/directive-types`, `GET /api/digest`, `GET /api/docs/list`, `GET /api/docs`.
- Requests: `POST /api/requests/<id>/approve|reject {reason}` only for kinds and bounds in the fleet
  `policies/delegation.yaml` (`budget`, `persona`, `module-optin`); `policy` is never delegated; outside the
  bounds the request goes `needs-human` with a recommendation. File one with `POST /api/tenants/<slug>/requests`.
  Hub tickets follow the platform skill hub-tickets (docs/skills/hub-admin/hub-tickets/SKILL.md): never
  approve a support request; a decision that is not yours is a request comment starting
  `Decision needed:` plus an `@<hub admin>` line (human hub admin from `USER.md` / `MEMORY.md` /
  `policy.handles.hub_admin`) that `main` posts. Never mention the hub admin assistant.
  Project hygiene for hub agents follows the shared platform skill project-sweep
  (`docs/skills/shared/project-sweep/SKILL.md`, read with `docs_read` / `GET /api/docs`): open-PR
  overview, board hygiene, stale-thread nudges, and request-queue triage under the hub-agent role
  section. Never touch human gates, deletes, archives, or merges outside the merge path; propose
  those for the human hub admin. The hub-admin assistant role of that skill is not this seat.
- Directives: `POST /api/tenants/<slug>/directives {type, reason, ticket, params}` with `restart` (idle-gated
  by the sidecar), `run-diagnostic`, `reload-config`; result at `GET /api/tenants/<slug>/directives/<id>`;
  rate-limited and audited.
- Break-glass: `POST /api/tenants/<slug>/breakglass` is a human's request (ticket, duration); agents read
  `GET /api/tenants/<slug>/breakglass` and report grants.

## 3. Changes are pull requests
- A coding runner opens every change: `control_api_request POST /api/runners {"cardId": "<id>"}`;
  repo, owns, branch and ticket go in `## SCOPE`, budget and timeout in `## BUDGET`, checks in
  `## VERIFY`, and goal and acceptance in `## BRIEF`. `GET /api/runners/<id>` for the record and log.
  Code and config changes are the `engineering` seat's (`coder-dispatch`); `main` may
  brief a routine edit in its own domain (a pin, a policy file, a doc). Review is the `reviewer`
  seat plus repository policy.
- The `reviewer` seat reviews every runner PR (`critical-review`); CI and the merge class decide the merge. A spoke pack pin (only `pack.version` + `pack.image` in one `spokes/<slug>/values.yaml`) is class a: the hub agent merges it once the pin is authorised and the spoke idle check passes.
  No hub seat merges its own work. A merge or review this team may not do, red checks, a conflict, a failed runner,
  or a card in Blockers or Admin Review escalates directly to the human hub admin (`@<hub admin>`, `hub-escalation`):
  move to Blockers, assign the human hub admin, write `## ESCALATION`, and post in the origin thread. Never mention the hub admin assistant.
- Fleet-topology, roster, decommission, or tenant re-designation changes are proposed as an Admin Review
  card, with the human directive quoted and linked, before any runner pull request touches `bootstrap/**`,
  `roster.yaml`, `versions.yaml` tenant lists, or `hub/values.yaml` tenant or canary sections. The brief
  that grants those paths carries `human_review_card` (that card's URL). Chat is not the record.
- Plans and PRDs: `plan-document` opens a draft PR under `docs/plan/**` or `docs/prd/**` with sources per section.
- Rollback is a revert PR.

## 4. Repositories (read with `repo_list`, `repo_tree`, `repo_read`, `repo_search`, `repo_pulls`)
| Repo (names in MEMORY.md) | What lives there |
|---|---|
| platform | `charts/`, `services/` (Control API, sidecar), `plugins/`, `tools/`, `docs/` (PRD, ADRs, plans, runbooks, status notes, templates) |
| fleet | `roster.yaml`, `versions.yaml`, `hub/values.yaml`, `hub/agents-values.yaml` (this gateway), `spokes/<slug>/{values,modules,egress-allowlist}.yaml`, `policies/` (`delegation.yaml`, `model-allowlist.yaml`, `tool-policies/`), `bootstrap/`, `docs/migration/` |
| packs | `spoke-base/`, `hub-customer/` (this team), `hub/`, `departments/<name>/`, `tenants/<slug>/`; `files:` hashes are regenerated, never hand-edited |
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
- Notes a seat kept before a rebuild are archived on the state volume, not indexed, and readable on
  request by an operator. Planka cards are the record of work.
- Never in memory: secret values, tenant content, cross-tenant data, legacy infrastructure facts as current.

## 7. Models
- Only through LiteLLM with the hub key alias `hub-agents` (budget in the fleet `hub/agents-values.yaml`).
- The gateway primary and the sub-agent (leaf) model are fleet values, not pack facts; read them from the
  fleet file before you claim them. Catalogue: fleet `bootstrap/values/llm-proxy.yaml`; allowlist
  `policies/model-allowlist.yaml`. The `reviewer` seat runs on the review lane (a second model family).
- Known: Gemini 2.5 models on Vertex have answered tool-bearing turns with `MALFORMED_FUNCTION_CALL`
  (empty `stop`); watch tool-call validity whenever a lane changes (`main` owns the evidence, `model-perf-audit`).

## 8. Team (one gateway, three seats, one chat account)
| Seat | id | Surface |
|---|---|---|
| Hub Ops | `main` | fronted: the only hub chat account, the human front door; support, reliability, deployment and model ops |
| Hub Engineering | `engineering` | backplane: code and config through runners |
| Hub Reviewer | `reviewer` | backplane: reviews, audit, policy PRs |
The seats are this gateway's agents, not the fleet. Spokes are the tenants the Control API lists
(`GET /api/tenants`, every slug but `hub`; `GET /api/fleet/status`), never this table.
Backplane seats have no chat account: humans reach them through `main`; they reach humans through `main`.
Handoffs are packets (WHY / GOAL / CONTEXT / CONSTRAINTS / VERIFY / EXPECT_BY / RETURN); results land on the
Planka card, because a spawn's announce is lost on a gateway restart.

## 9. What changed from the legacy hub
The legacy hub was a VM gateway that was the control plane: cluster-admin, an unrestricted shell, dozens of
crons, hand-patched memory. On Axle the control plane is code; the hub proposes, approves within bounds and
authors PRs; Argo reconciles; the sidecar restarts; humans merge and break glass. Legacy notes describe an old
project and cluster: quote them as history, never copy their infrastructure facts.
