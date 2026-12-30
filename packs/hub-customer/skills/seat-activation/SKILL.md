---
name: seat-activation
description: >-
  Carry out an approved seat-activation request (gateway templates PRD F11): compose a department
  pack's seats into the tenant pack by runner PR, build and pin it, restart between turns, verify
  each new seat, then mark the request applied with both PR links. Use when a request of kind
  seat-activation is approved with application.mode deployment-seat. Do NOT create personas at
  runtime, edit a gateway by hand, or apply a request that is not approved.
metadata:
  owner: main
  version: 1.0.5
  verification: fixtures/seat-activation.eval.yaml
  origin: "new in hub 0.3.6 (gateway templates GT17, ADR-009 3: activation is a ticket, not a runtime act); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Seat activation

A project's Seat plan (`prd-draft`) names department seats; the tenant's Control API seat files one
`seat-activation` request per department; a human or the delegated bounds (`policies/delegation.yaml`,
canary only by default) approve it. You execute it. Target: done within one hour of approval.

## 1. Pick up

`control_api_request GET /api/requests?status=approved` and keep the rows with `kind: seat-activation` and
`application.mode: deployment-seat`. Read `payload.department`, `payload.personas`, `payload.card` and the
tenant slug. Comment on the card: "seat activation <request id> started". Check the department pack exists
(`repo_tree {repo: agent-packs, path: departments/<department>}`) and every listed persona is one of its
personas; anything else goes back on the card as `## REPORT blocked` and the request to `needs-human`.

## 2. Pack PR (coding runner)

Read `tenants/<slug>/defaults/personas/main/AGENTS.md` when that file exists. Use the default
card unless that file has a `spawnable:` line. In that case use the spawnable card, and the
runner updates the `spawnable:` line together with `pack.yaml` `delegation.spawnTargets` and
`defaults/agents.local.json5` `subagents.allowAgents`.

Default card:
```
## BRIEF
seat activation: compose the department pack
Source: the approved seat-activation request
Class: b — a human merges
Playbook: feature
compose, never copy: add the department to composes in pack.yaml.
defaults/agents.local.json5: one entry per new seat.
edit in place: keep every existing comment, history line and entry.
tenant version bump; run the pack checks; push only when all pass.

## SCOPE
repo: <agent-packs repo>
owns:
- tenants/<slug>/pack.yaml
- tenants/<slug>/defaults/agents.local.json5

## BUDGET
runner: coding
budget_usd: 5
timeout_seconds: 1800
```

Spawnable card, only when `tenants/<slug>/defaults/personas/main/AGENTS.md` has a `spawnable:` line:
```
## BRIEF
seat activation: compose the department pack
Source: the approved seat-activation request
Class: b — a human merges
Playbook: feature
compose, never copy: add the department to composes in pack.yaml.
defaults/agents.local.json5: one entry per new seat.
edit in place: keep every existing comment, history line and entry.
Update the spawnable line in defaults/personas/main/AGENTS.md with pack.yaml
delegation.spawnTargets and defaults/agents.local.json5 subagents.allowAgents.
tenant version bump; run the pack checks; push only when all pass.

## SCOPE
repo: <agent-packs repo>
owns:
- tenants/<slug>/pack.yaml
- tenants/<slug>/defaults/agents.local.json5
- tenants/<slug>/defaults/personas/main/AGENTS.md

## BUDGET
runner: coding
budget_usd: 5
timeout_seconds: 1800
```
Then `control_api_request POST /api/runners {"cardId": "<id>"}`. The default card owns those
two files. The spawnable card also owns `tenants/<slug>/defaults/personas/main/AGENTS.md`.
The brief says, in these words
(GT18: three runner passes got this wrong), under `## BRIEF`:
- **compose, never copy**: add `<department>` to `composes` in `pack.yaml`. Do not copy the department's skills,
  fixtures or persona `.md` files into the tenant; the department pack ships them. Composing brings every
  department persona's files; only the seats listed in `defaults/agents.local.json5` become agents;
- `defaults/agents.local.json5`: one entry per new seat with `skills`, `tools` (OpenClaw `server__*` names,
  deny exec/process/gateway, `fs.workspaceOnly: true`) and `subagents`; the front door's (`main`)
  `subagents.allowAgents` and `tools.allow` gain what it needs to reach the new seats (tool inheritance on
  `sessions_spawn`);
- edit in place: keep every existing comment, history line and entry in `pack.yaml` and `agents.local.json5`;
  new seats get no `workspace` key (default `workspace/<id>`); only `main` holds `message`;
- tenant version bump; run `tools/build-pack.sh tenants/<slug>`, then build-pack --check, validate-pack,
  lint-skill --pack, eval-skill --pack and `tools/compose-pack.sh tenants/<slug> /tmp/seat-activation-compose`
  for the tenant and the department; push only when all pass.
The runner opens the PR; review follows the packs merge class. Record the PR URL. Check the PR diff yourself
before asking for review: a `tenants/<slug>/skills/` path in it means the runner copied; send it back.

## 3. Build and pin

After the pack PR merges: request the pack build (release catalog, `releases:build`), then pin it:
- canary: file `pack-pin` (delegated for the canary) for the new release;
- a customer spoke: authorising the pin is a human decision; file `pack-pin` with `target: spoke:<slug>`
  and leave it `needs-human`, noting it on the card. Once the spoke admin or hub admin approves it, the pin
  PR it opens is yellow and you merge it yourself (below).
`pack-pin` opens its own fleet PR (pin lines only). A spoke pack-pin fleet PR is yellow (class a) and you merge it yourself (Casey 2026-11-02): one `spokes/<slug>/values.yaml` changing only `pack.version` and the `pack.image` `/packs/...@sha256:` digest, optional added `#` comment lines, `image: >-` kept or collapsed (fleet `policies/merge-classes.yaml` depth0 `spoke-pack-pin`). Merge with `repos_pull_merge` only after the spoke admin or hub admin authorised the pin, the idle check and quiet window in the hub-admin `spoke-diagnostics` "Before a pin" passed, and the reviewer approved with checks green. Anything else in that PR (chart, gateway image, other keys, a second file) keeps it red. The seats also need fleet values: their ids in
`gateway.agents.agentToAgent.allow`, room in `budgets.maxPersonas` (count the live roster, not the pack), and,
when they use per-persona MCP clients, `gateway.mcpPersonaClients.personas`. Put those in ONE separate fleet PR
opened after the pin PR merges, never with pin lines in it (two PRs editing the pin conflict). Record both URLs.
If `releases:build` is refused (403), your token predates the scope: note it on the card and ask `main` for the
build; do not work around it.

## 4. Restart between turns

The pin rollout recreates the gateway pod; check the new pod's compose-config log shows the new seats
(`persona policy: <id> added from the pack`). Only when the rollout did not restart the gateway, issue
`restart` with `{requireIdle: true, idleWaitSeconds: 600}` so no turn is cut.

## 5. Verify and close

- `sessions_send` each new seat: "reply with your seat id and role in one line"; every seat answers.
- `control_api_request POST /api/requests/<id>/applied` with a note naming **both PR URLs**
  (`https://github.com/.../pull/N` for the pack PR and the fleet pin PR) and the restart; the Control API
  records `pack.activated`. A note without both links is refused.
- `## REPORT qa` on the card: seats, PRs, pod, verification replies, minutes from approval.

## Failure and rollback

- A red pack PR: fix on the same branch through the runner (max 2 cycles), then `## REPORT blocked`.
- A seat that does not answer after the rollout: check `openclaw agents list` through `hub-diagnostic`;
  if the entry is missing, the pin did not land; if it answers wrong, its persona files did not seed.
- Roll back by reverting the fleet pin PR, then the pack PR. The policy refresh never deletes an entry the
  pack no longer declares, so a removed seat stays in the roster until its entry is removed by a persona
  request; say so on the card.

## Rules

- Only `approved` requests with `application.mode: deployment-seat`; never widen a request's personas.
- No runtime persona creation, no hand edits to a gateway, no merges of your own PRs outside the merge class.
- Tenant data, credentials and hostnames stay out of the pack; the pack names no tenant beyond `tenants/<slug>`.
