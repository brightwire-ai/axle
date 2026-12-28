---
name: subagent-lifecycle
description: >-
  Decide whether work needs a pack persona, a runtime specialist, a bare worker, or a
  skill on main. A pack persona is still a ticket (this skill; engineering runs it).
  A runtime specialist is runtime-specialists, with the user, inside the spoke's
  entitlement; extra tools wait for an admin. Do NOT file a Control API persona request
  to mint a seat, and do NOT use this for a one-off task a bare worker can finish.
metadata:
  owner: axle-platform
  version: 1.1.1
  verification: fixtures/subagent-lifecycle.eval.yaml
  origin: "new (2026-10-19): seat activation agrees with delegation-tiers; a string identity took a gateway down (exit 78)"
---

# Subagent lifecycle

A pack persona is still a ticket. Engineering runs this skill: one pack release and one
fleet pull request, then a reviewed restart. A runtime specialist is created with the user
through `runtime-specialists`, inside the spoke's entitlement, and extra tools wait for an
admin. This skill does not create that seat, and it does not file a persona request to mint one.

## 1. Decide before you add a seat

Default: **a skill on main**. When the user asks for a colleague with its own memory and the
documents this spoke already connects, that is `runtime-specialists` on main, inside the
spoke's entitlement, and extra tools wait for an admin. A pack persona is still a ticket,
and only when the charter needs a fleet pull request. Use a sub-agent card (`BRIEF`, `BUDGET`
`runner: subagent` and `budget_usd`, `SCOPE` `agent: <seat>`, dispatched via
`control_api_request POST /api/tenants/<slug>/runners {"cardId": "<id>"}`; see `delegation-tiers`)
for parallel fan-out that keeps nothing.

Write a one-page charter before any roster edit: purpose, in scope, out of scope, tools,
data it may read or write, who it serves, and the monthly cost.

## 2. Pack persona (not a runtime specialist)

One pack release, then one fleet pull request. Restart only from that reviewed fleet change.
Never from a persona request and never from the gateway tool.

- Persona files under `defaults/personas/<id>/`: SOUL, AGENTS, IDENTITY, MEMORY, USER.
- Roster entry in `defaults/agents.local.json5`: skills, `tools.allow`, `fs.workspaceOnly`,
  `subagents.model` chain, `model` as an object `{primary, fallbacks}`, `identity` as an
  object `{name, emoji}`.
- `main`'s `subagents.allowAgents` and `delegation.spawnTargets`.
- Fleet `agents.agentToAgent.allow` when the seat must be reachable.
- `mcpPersonaClients.personas` and the hub governed-gateway personas list if it needs its own Planka.
- `office-documents.allowedAgents` if it writes documents.
- `budgets.maxPersonas` headroom. At the cap, stop and say so. Do not file the request anyway.

`main`'s AGENTS.md delegation table is updated in the same pack change. A seat in the table
is spawnable, and a spawnable seat is in the table. End the section with one line
`spawnable: id, id, id` listing exactly `delegation.spawnTargets`.

## 3. Runtime persona requests (existing seats only)

Rename, description, or model of a seat that already exists. Payload keys are only `id`,
`name`, `model`, `description`, `identity`, `skills`.

```json
{
  "kind": "persona",
  "summary": "Re-model existing persona <id>",
  "payload": {
    "id": "<existing-id>",
    "name": "<Display Name>",
    "model": { "primary": "<allowlisted>", "fallbacks": ["<allowlisted>"] },
    "description": "<one paragraph>",
    "identity": { "name": "<short name>", "emoji": "<one emoji>" },
    "skills": ["<pack skill names>"]
  }
}
```

- `identity` is an object `{name, emoji}`. A string is invalid. A string identity made a
  gateway exit 78 on restart.
- `model` is a string or `{primary, fallbacks}`. Prefer the object. A scalar with no
  fallbacks drops the chain.
- If the request is older than 24 hours, re-validate this shape before approval.
- Never re-file a change a pack release already delivered.

## 4. Model family

The reviewer seat uses a different family from the seat it reviews. Department seats use
the tenant chain unless the charter says otherwise.

## 5. Memory

Seed a fresh MEMORY.md from the charter. Legacy material stays read-only under `legacy/`
or the tenant legacy-archive `extraPaths`. Never import it into MEMORY.md.

## 6. Delegation

`main`'s AGENTS.md carries the table: work type, seat, hand-off (`sessions_send` for persistent
seats, or a card with `BRIEF`, `BUDGET` `runner: subagent` and `budget_usd`, and `SCOPE`
`agent: <seat>` dispatched via `control_api_request POST /api/tenants/<slug>/runners {"cardId": "<id>"}`
for a bounded job), and what main does itself. The packet is WHY / GOAL / CONTEXT / CONSTRAINTS /
VERIFY / RETURN. What main never does itself is in that table too.

## 7. Verification turn

After the restart, one real turn on `main` verifies the new seat with a scoped question so it
reports its id, role, model, and one answer from its own sources: either via `sessions_send`
(record the reply on the card) or by dispatching a sub-agent card (`BRIEF`, `BUDGET`
`runner: subagent` and `budget_usd`, `SCOPE` `agent: <seat>` via `control_api_request`),
which runs asynchronously and posts the seat's reply as a terminal `## REPORT` comment on the
card rather than returning it synchronously to `main`.

## 8. Retirement

A runtime specialist is retired with `runtime-specialists`. The workspace files stay.

In one release for a pack persona: remove the seat from the delegation table, `allowAgents`, and the roster.
Run `archive-personas` only after a backup. Keep the files read-only.

## Related

`delegation-tiers` (the four tiers), `spoke-admin-provision` (the persona-request shape for
an existing seat), `cron-job-authoring` (a seat's standing jobs).
