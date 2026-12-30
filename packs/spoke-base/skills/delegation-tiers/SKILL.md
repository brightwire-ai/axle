---
name: delegation-tiers
description: >-
  Four gateway delegation tiers with one rubric for every persona: self, persistent
  specialist, harnessed ephemeral, bare worker (leaf model). Covers the Slim-main
  Specialist Cohort contract: auto-injected AGENTS.md Specialists directory, delegate_to_specialist,
  1-hop parallel fan-out, and never falsely refusing when an active specialist owns the
  domain. Use when routing work, writing delegation or sessions_send packets, spawning
  subagents, or reviewing whether code went to a runner. Do NOT use for board mechanics
  or pure one-line checks the owner must keep.
metadata:
  owner: axle-platform
  version: 1.4.2
  verification: fixtures/delegation-tiers.eval.yaml
  origin: "gateway templates ADR-009 / PRD four tiers (GT03); 1.4.0 (2026-12-11, SC08): Slim-main Specialist Cohort delegation, TOOLS.md directory, delegate_to_specialist, anti-refusal rule, and policy-engine redirect hints; 1.4.2 (2026-12-30): route live Specialist Directory through AGENTS.md (TOOLS.md retired in OpenClaw 2026.10.35)"
---

# Delegation tiers

One rubric for every persona on every gateway (ADR-009). The requester stays **Accountable**;
the worker is **Responsible** for the turn. Results land on cards, not only in chat.

## The four tiers

| Tier | When | Transport | Model / seat |
|---|---|---|---|
| **1 — Self** | You can finish it in this turn with your own tools | Stay in session | Your primary |
| **2 — Persistent specialist** | Durable domain ownership (support, reliability, deployment, model ops, engineering, reviewer, or active runtime specialists) | `delegate_to_specialist` (when enabled) or `sessions_send` / cron with agentId | Named pack persona or runtime specialist |
| **3 — Harnessed ephemeral** | Bounded multi-step work with a pack skill / card brief | Card with `BRIEF`, `BUDGET` (`runner: subagent` and `budget_usd`), and `SCOPE` (`agent: <seat>`), dispatched via `control_api_request POST /api/tenants/<slug>/runners {"cardId": "<id>"}` (spoke) or `POST /api/runners {"cardId": "<id>"}` (hub agent) | Pack-declared harness; not runtime mint |
| **4 — Bare worker** | Parallel fan-out, grading, extract, cheap transform | Card with `BRIEF`, `BUDGET` (`runner: subagent` and `budget_usd`), and `SCOPE` (`agent: <seat>`), dispatched via the Control API (`POST /api/tenants/<slug>/runners {"cardId": "<id>"}` on a spoke, `POST /api/runners {"cardId": "<id>"}` on a hub agent) | `litellm/leaf` (or profile leaf alias) |

**Code always goes to coding runners** (Control API), never to a chat persona as the merge path.

## Six rules

1. **Self first.** If VERIFY is one tool call and OWNS is empty, do not spawn.
2. **Specialist by charter.** Match `## Specialists` in `AGENTS.md` (and `SPECIALISTS.md`) and the pack seats. Do not invent an id the registry does not list. A new runtime seat is `runtime-specialists`, only after the user asks.
3. **Handoff is a packet.** WHY / GOAL / CONTEXT / CONSTRAINTS / VERIFY / EXPECT_BY / RETURN — never "please handle".
4. **Harnesses are pack artifacts.** A pack persona is still a ticket: `subagent-lifecycle` (pack + fleet, then a reviewed restart). No runtime persona mint. A runtime specialist is created with the user through `runtime-specialists`, inside the spoke's entitlement, and extra tools wait for an admin. A Control API persona request may only rename, re-describe, or re-model a seat that already exists (`identity` is an object `{name, emoji}`; `model` is a string or `{primary, fallbacks}`).
5. **Card-first sub-agents and leaf workers.** Depth and concurrency follow profile limits; leaf workers use the leaf model, not the chief-of-staff primary. Never call `sessions_spawn` with a task (the policy plugin refuses it; only `channelPost: true` with no task brief stays allowed). Dispatch any sub-agent job from a card with `BRIEF`, `BUDGET` (`runner: subagent` and `budget_usd`), and `SCOPE` (`agent: <seat>`) via `control_api_request POST /api/tenants/<slug>/runners {"cardId": "<id>"}` (spoke) or `POST /api/runners {"cardId": "<id>"}` (hub agent); seats without `control_api_request` put the job on a card and ask `main` to dispatch it. Dispatch is asynchronous: the worker's output lands as the card's terminal `## REPORT` comment rather than returning synchronously to the parent session.
6. **Accountable is not Responsible.** Delegating execution never delegates secrets, spend, policy approvals, or reviews outside bounds.

## Specialist Cohort routing (Slim `main`, SC08)

When a spoke strips claimed exclusive domain tools from `main` (`sidecar.stripExclusiveTools`),
`main` stays the slim orchestrator and routes claimed work to the owning specialist instead of
holding those tools directly:

- **Never falsely refuse ("I don't have a tool for that").** Before claiming you lack access to
  mail, calendar, CRM, books, or bank tools, check your auto-injected `## Specialists` directory
  in `AGENTS.md` (and `delegate_to_specialist`'s `specialist` enum when enabled). If an active
  specialist owns that domain, delegate immediately — never tell the user you cannot do it.
- **Prefer `delegate_to_specialist` when available.** Pass `{specialist, objective, context, expected_output}`
  (plus `follow_up_key` for an existing thread). If `delegate_to_specialist` is not enabled on
  this spoke, use `sessions_send` to the owning specialist listed in `AGENTS.md` (`## Specialists`) / `SPECIALISTS.md`.
  Read `specialists/<id>.md` on demand when you need the seat's detailed playbook.
- **1-hop parallel fan-out.** For cross-domain requests (for example, checking email + calendar
  availability alongside a CRM deal stage), fan out in parallel directly from `main`
  (`main -> outlook`/`gmail` and `main -> sales`) on the user's turn. Never chain one specialist
  through another (`sales -> gmail`), which breaks 1-hop `actorPassthrough`.
- **Follow policy-engine redirect hints.** If a tool call is intercepted with a redirect naming an
  owning specialist and `delegate_to_specialist`, do not retry the denied tool; immediately
  delegate to the named specialist with the structured packet.

## Model tier on the card

When a person asks for a model tier, write `model_tier` on the card's `card-state.v1` state block, then dispatch that card: on a spoke, `control_api_request` POST /api/tenants/<slug>/runners {"cardId": "<id>"}; on the hub, `runners_create`. `model_tier` is not the cost-class field `tier` (`budget` / `premium`), which stays as written by `cards-from-plan`. model_tier is not the cost-class field. Allowed values: `plan`, `review`, `coding`, `max`. A request that names no tier leaves the field unset; absent means the seat's current chain. Set `max` only when the person asked for `max` — never put `max` on an automatic chain. An unknown value is a visible rejection on the card, not a silent fallback to a cheaper tier.

A review or plan session on a seat is BUDGET `runner: subagent` plus SCOPE `agent: <seat>`. Code is a coding runner card. `sessions_spawn` and `sessions_send` do not read `model_tier`. Never pass `max` (or `litellm/max`) as their model; the gateway refuses it. A 201 answer names `modelTier` and `model`. A value that is not a known tier is a 400 naming the known tiers: report it; do not dispatch again without the tier. The seat's reply comes back as the card's terminal `## REPORT <seat>` comment, quoted under `reply:`. GET /api/tenants/<slug>/directives/<directiveId> returns it as `result.reply`. No parent session receives it.

## Anti-patterns

- Refusing a request as "I don't have a tool for that" when `## Specialists` in `AGENTS.md` lists an active specialist for that domain
- Chaining 2-hop specialist-to-specialist calls instead of 1-hop parallel fan-out from `main`
- Spawning a worker to avoid reading a file you can open
- Two specialists for one drain
- Chat as the system of record between cards
- Widening tools/skills via overlay instead of pack compose

## Related

- Hub: `hub-delegation-router` (matrix + packet shape)
- Spoke: `coder-dispatch`, `card-execute`, `work-topology`

## Changed on

- 2026-09-25 — GT03: initial skill (four tiers + six rules) and eval fixtures; hub-delegation-router cites this skill.
- 2026-10-19 — rule 4 points at `subagent-lifecycle`. A new seat is not a persona request. The two skills agree.
- 2026-10-24 — a runtime specialist is `runtime-specialists`. A pack persona is still a ticket. Extra tools wait for an admin.
- 2026-10-27 — eval marker: bare phrase "model_tier is not the cost-class field" kept alongside the backticked wording so CI skillMarkers match.
- 2026-10-27 — a person's ask for a model tier is written as `model_tier` on the card's `card-state.v1` block before any delegation; `max` only on that ask. Eval cases added.
- 2026-10-28 — `sessions_spawn` and `sessions_send` never read `model_tier`, so the tier reaches the session only through card dispatch — `control_api_request` POST /api/tenants/<slug>/runners on a spoke, `runners_create` on the hub, BUDGET `runner: subagent` plus SCOPE `agent: <seat>`; the seat's reply is the card's `## REPORT` comment. Eval cases added.
- 2026-12-11 — SC08 (Specialist Cohort Architecture): added Slim-`main` cohort routing rules (`TOOLS.md` auto-injected directory, `delegate_to_specialist`, 1-hop parallel fan-out, anti-refusal rule, and `policy-engine` redirect hints). Eval cases added.
- 2026-12-27 — 1.4.1: tiers 3 and 4 and rule 5 name the card route (`BRIEF`, `BUDGET` `runner: subagent` + `budget_usd`, `SCOPE` `agent: <seat>`, dispatched via `control_api_request`, or via `main` for seats without it; async `## REPORT` comment) instead of task `sessions_spawn`, matching the policy plugin's card-first refusal.
- 2026-12-30 — 1.4.2: updated Specialist Cohort directory references from retired `TOOLS.md` to the sidecar-managed `## Specialists` section in `AGENTS.md` (OpenClaw 2026.10.35).
