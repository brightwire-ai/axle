---
name: cron-job-authoring
description: >-
  Guardrails for OpenClaw cron jobs on a spoke gateway: choose `command` over `agentTurn`
  whenever no judgment is needed, pin a budget model and lightContext on every agent
  turn, estimate monthly cost before creating, tag owner and necessity. Use when creating,
  editing or auditing a gateway cron job. Do NOT use for one-shot reminders (use a single
  scheduled wake) or to change a persona's primary chat model.
metadata:
  owner: axle-platform
  version: 1.1.0
  verification: fixtures/cron-job-authoring.eval.yaml
  origin: "seed shared tier; triage KEEP (hub-only script paths and legacy model names removed)"
---

# Cron job authoring (cost and performance guardrails)

## When to use

- Before any `cron` tool create or edit on this gateway
- Auditing an existing job for cost or chronic errors
- Converting a job that only runs a script or posts a fixed text from `agentTurn` to `command`

**Do not use for:** ad-hoc one-shot wakes that are not standing jobs; changing a persona's primary model (that is the tenant model allowlist, requested through the Control API).

## Cost model

An agent turn costs roughly **turns x resident bootstrap tokens** (tens of thousands of tokens per turn without `lightContext`), not just the output. Every standing cron multiplies that by its cadence.

| Failure mode | Fix |
|---|---|
| Fixed text or `NO_REPLY` wrapped as `agentTurn` | `payload.kind=command` |
| Mechanical agent turn loading full memory | `lightContext: true` |
| Premium model on an ops cadence | budget lane from the tenant model allowlist |
| Hot cadence (15 minutes or faster) with an LLM | throttle, or make it a `command` |
| Agent polling a long-running task turn after turn | one job that reads a finished artifact |
| Duplicate weekly jobs in one family | one source of truth per family |

## Kind default (hard)

| Job shape | kind | Notes |
|---|---|---|
| Post a fixed text, exit 0, announce an artifact that already exists | **`command`** | Zero LLM |
| Judgment, triage, multi-step tool reasoning | `agentTurn` | Must follow the rules below |
| Heartbeat or system event | platform-specific | Prefer non-LLM |

Heuristic: if the message would say "post this summary" or "reply NO_REPLY unless X" with no decision inside, it is a `command`.

Spokes have no shell (ADR-002): a `command` job can only invoke gateway-native actions (send a prepared message, run a tool that needs no reasoning). If the job needs a script, it does not belong on the spoke; ask the tenant admin whether a platform CronJob or an MCP tool covers it.

## Rules for every `agentTurn` cron

1. `lightContext: true` unless the job genuinely needs the persona's full memory.
2. `delivery.mode=none` unless a human must see the output; then `announce` to an explicit `channel:<id>` (never a bare channel name).
3. Explicit `timeoutSeconds` (300 to 900); never unbounded.
4. Pin `model:` to a **budget lane** from the tenant model allowlist. Never inherit the primary chat model for a standing job. Premium models only with a written reason in the description.
5. `sessionTarget: isolated` so the job does not pile onto a live chat session (see `session-concurrency-guardrails`).
6. A meaningful `--name` and a description that starts with the tags below.

## Metadata tags (required in the description)

```text
[[owner:<persona id>]] [[necessity:keep_critical|ops|review|optional]] [[cost_center:<team or project>]]
One human sentence: what this job does and why it exists.
```

The tags feed the tenant's cost attribution (PRD 18) and the weekly prune review.

## Cost estimate (do it before creating)

```text
runs_per_month = from the schedule
if kind == command: monthly_llm = 0
else: monthly_llm ~= runs_per_month x (light ? 8e3 : 45e3) x turns / 1e6 x usd_per_mtok
```

Use the tenant's model price list (visible in the model allowlist the admin sees). Defaults: turns = 3.
Backfilled pack estimates in this repository use 1.00 USD per million tokens on the light formula unless a measured rate is named.

- **Warn** when the estimate exceeds 15 USD/month, the cadence is 15 minutes or faster, or `lightContext` is missing.
- **Needs the spoke admin's explicit OK** when the estimate exceeds 25 USD/month. Ask in chat, and record that OK in the job description (`approvedBy` on a pack cron). Do not create the job on a silent refusal.
- **Refuse** a script-only job written as `agentTurn`, a watchdog or polling job written as `agentTurn`, an `agentTurn` whose `every` is 30 minutes or faster without a written override, or a premium model with no written justification. Say so to the requester and offer the compliant shape.

After the first run, replace the formula with measured tokens per run. Re-estimate after 24 hours. If the actual monthly cost is more than twice the estimate, disable the job and report that to the spoke admin.

Temporary jobs (`necessity` `temporary` or `ops-temporary`) need `[[expires:YYYY-MM-DD]]` and a cleanup owner in the description. Pack crons carry the same facts as `expires`.

Pack-declared `crons:` entries (not only jobs created with the `cron` tool) need `costEstimateUsdMonthly`. Over 25 needs `approvedBy`. An agent turn every 30 minutes or faster needs `cadenceOverride` naming the reason. Platform jobs that are not in the pack (memory-core dreaming is one) still get this estimate before they are enabled.

## Pre-add checklist

- [ ] Durable need? (else a one-shot wake)
- [ ] Script-only or fixed text -> `command`
- [ ] `agentTurn`: budget model pinned, `lightContext`, isolated session, timeout
- [ ] Cadence justified if hourly or faster
- [ ] Estimate under the warn threshold, or the reason is written down; over 25 USD/month has the spoke admin's explicit OK in the description
- [ ] Delivery `none` or `announce` to `channel:<id>`
- [ ] No duplicate of an existing family (`cron list`)
- [ ] Owner, necessity and cost_center tags present

## Audit and convert

1. `cron list --all` and flag: agentTurn with a script-shaped message, missing `lightContext`, premium model, cadence at or under 15 minutes, `consecutiveErrors >= 3`.
2. Convert with `cron edit` (or delete and re-add when the kind cannot be flipped).
3. Chronic errors: fix the job or disable it. Do not pay for zombies.

## Pitfalls

- A channel **name** in `delivery.to` fails routing; use `channel:<id>`.
- Watchdog-style jobs ("is X still running?") must never be agent turns.
- Never put secrets in a job description or command line. The gateway has none to give you anyway.
- One forced override is a smell; two is a process failure. Record the reason on the job.

## Verification

- `cron list` shows the expected kind, model, `lightContext`, delivery and timeout.
- Run the job once; confirm status ok and a sane turn count for agent turns.

## Related

`session-concurrency-guardrails` (isolated sessions), `card-execute` and `coder-dispatch` (when a cron should open or dispatch a card instead of doing the work in the cron turn).
