---
name: agentops
description: >-
  Portable AgentOps checklist for agent reliability, eval loops, and ops hygiene.
  Use when standing up agentops practices, reviewing agent failure modes, or
  adding eval/observability checklists. Do NOT use for model freeze flips or
  LiteLLM proxy config (model-perf-audit, cost-review).
metadata:
  owner: hub-admin
  version: 1.0.1
  verification: fixtures/agentops.eval.yaml
  origin: "seed hub tier; triage KEEP; hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# AgentOps (portable checklist)

**Fleet-portable doctrine.** The hub and every spoke load this checklist so plan-lock and
Done-gate language stays consistent. The hub runs the inventory and eval jobs as
platform CronJobs and coding runners; agents hold the checklist, not the scripts.

**Freeze line:** Harness runs the model. Loop proves the work. Eval gates the change.
Gateway bounds cost and tools. Inventory names the owner. Simplest topology wins
until evidence says otherwise.

## When to use

- New multi-card project: stamp plan/EPIC with AgentOps fields before plan_lock
- Coding Done-gate: evidence ladder (on-disk VERIFY, not prose trust)
- Any residual with `residual.class: next-touch|blocked-human|…`

**Skip** for pure chat with no durable project work.

## Required plan stamps (post-A0)

| Stamp | Meaning |
|---|---|
| `eval_suite` | Golden/eval pointer or `none:+justification` |
| `trace_plan` | Parent to child / tool span correlation plan |
| `cost_budget` | Spend bound + meter id |
| `component_versions` | Pins for skills/prompts/bundles |

Multi-agent topologies also need non-empty `simplest_arch_justification`.

Pre-A0 EPICs: lifetime warn-only (grandfathering). New EPICs: warn-window until
hard-fail flip (`a0_ship_at + 14d`), then hard-fail on missing stamps at plan_lock.

## Done-gate ladder (portable)

1. **On disk / by test** — never trust subagent report prose alone
2. **Three-state card contract** — QA / Question / Blocker exactly one
3. **T7 kill attempts** on verify cards when plan requires (smuggle / missing / invalid)
4. **Residuals** — always `residual.class`; next-touch does not block ship unless named as blocking

## Spoke vs hub

| Concern | Spoke | Hub |
|---|---|---|
| This checklist skill | ✅ load | ✅ load |
| `scripts/agentops/*` runners | ❌ hub-only | ✅ |
| Inventory of this agent | report drift as a Control API `support` request | platform inventory job |
| Eval spend tags | do not create hub tags | LiteLLM policy PR (Model Ops) |

## Pointers

- Related: `project-planning`, `multi-agent-orchestration`, `agent-loop-hardening`, `memory-topology`, `work-topology`

## Verification

- A plan for a multi-card project carries the four stamps or a written `none:` justification.
- A Done claim points at on-disk or by-test evidence, never at a sub-agent's prose.
