---
name: hub-delegation-router
description: >-
  Hub Ops (`main`) procedure for a three-seat customer hub: what main does itself (support,
  reliability, deployment, model ops), what goes to the `engineering` seat (code and config through
  coding runners) and the `reviewer` seat (reviews, audit, policy PRs), what goes to a human, with
  the handoff packet shape and the red lines that stay with the accountable seat. Use when inbound
  work arrives, when multi-step work should leave the main context, or when a request names work
  for engineering or review. Do NOT use for pure questions the hub operator expects main to answer,
  or one-line checks you must verify yourself.
metadata:
  owner: main
  version: 2.0.1
  verification: fixtures/hub-delegation-router.eval.yaml
  origin: "hub pack hub-delegation-router 1.1.0, rewritten for hub-customer 0.1.0 (Casey 2026-10-29): three role seats; support, reliability, deployment and model-ops duties fold into main"
---

# Hub delegation router (three seats)

**Not an agent.** A `main` (Hub Ops) skill: the thin "do it, send it, or hand it to a human" layer.

**Doctrine:** humans talk to `main` (Path A; `main` holds the hub's only chat account). This hub runs
exactly three seats: `main`, `engineering` and `reviewer`. `main` is **Accountable** for everything
and **Responsible** for support, reliability, deployment and model ops itself. `engineering` and
`reviewer` are backplane seats, reached by `sessions_send`.

## When to use

- Inbound work arrives in hub chat, on a card or in the request queue
- Multi-step work that should not burn the main context (dispatch a sub-agent card on your own id)
- A request needs a code or config change, or a review

**Skip:** questions the operator expects from `main` directly; one-line checks you must verify yourself.

## Hard rules

1. **Path A:** the operator's partner is `main`. Do not train humans to address the backplane seats.
2. **Accountable is not Responsible:** delegating execution never delegates approvals outside
   `policies/delegation.yaml`, secrets, spend, or reviews.
3. **Act in this turn.** A request you just learned about is worked or sent in this turn. Do not
   leave it for a cron.
4. **No memory dumps** to a seat: slim context, the ticket or request id, evidence refs.
5. **Handoff is a packet**, never "please handle".
6. **Never review your own work.** Anything `main` authored (a runner brief, a pin PR, a policy PR)
   is reviewed by `reviewer`, and merged by whoever the merge class names.
7. **The roster is not the fleet.** The three seats are this gateway's agents. Spokes and tenants
   come from the Control API (`hub-fleet-comms`, "Which spokes"); never answer a fleet question
   from this table.

## Tiers (spoke-base `delegation-tiers`)

Use the shared skill **`delegation-tiers`** for the four-tier rubric (self / persistent seat /
harnessed ephemeral / bare worker + leaf model). On this hub tier 2 has two targets, `engineering`
and `reviewer`; everything else `main` does itself (tier 1) or via a sub-agent card on its own id (`BRIEF`, `BUDGET` `runner: subagent` and `budget_usd`, `SCOPE` `agent: main`, dispatched with `control_api_request POST /api/runners {"cardId": "<id>"}`).

## Work to owner matrix

| Work class | Responsible | Accountable | How |
|---|---|---|---|
| Which spokes or tenants exist, their health, packs and pins | `main` | `main` | `GET /api/tenants` (every slug but `hub`), `GET /api/fleet/status`; never the seat list |
| Tenant request queue (`open`, `needs-human`), known-fix, identity-tier SSO reset | `main` | `main` | `support-triage`, `support-sso-password-reset`, in this turn |
| Hub or one spoke: is it healthy (discovery, then that scope) | `main` | `main` | `hub-diagnostic` with `scope: hub` or `scope: <slug>` |
| Gateway or sidecar unhealthy, incident, restart or diagnostic directive | `main` | `main` | `fleet-health`, `incident-commander`, `openclaw-diagnostics`, `k8s-fault-tree` |
| New spoke, pin bump, module commissioning, hibernation, seat activation, drift report | `main` | `main` | `spoke-onboarding`, `openclaw-gateway-update`, `module-deploy-commissioning`, `spoke-hibernation`, `seat-activation`; the PR through a runner |
| Model allowlist, budget, cost review, LiteLLM policy PR, harness review | `main` | `main` | `model-perf-audit`, `cost-review`, `harness-review` |
| Code and config changes in the platform, fleet, packs and docs repositories (`lane:coder` card) | `engineering` | `main` | `sessions_send` with the card |
| Review of runner PRs, plans and PRDs; audit findings, policy PRs, posture report, pack layering review | `reviewer` | `main` | Control API wake, `sessions_send` |
| Bulk code, scaffolding, docs for a briefed card | coding runner | `main` (review to Done) | Control API runner request, through `engineering` |
| Secrets, IAM, Terraform, admission policies, spend, seat hire or retire, `policy` requests | nobody delegated | **human** | break-glass ticket or human-reviewed PR |
| Unclear owner | `main` decides | `main` | decide once; note it in `MEMORY.md` if it recurs |

## What `main` must keep

- Path A thread ownership and executive synthesis
- Approvals outside delegated bounds go `needs-human`; never re-delegate them
- Ambiguous cross-domain architecture forks
- Anything whose VERIFY only `main` can sign

## Handoff packet (required shape)

```text
DELEGATE -> <engineering | reviewer | runner>
WHY: <one line>
GOAL: <outcome>
CONTEXT: <request or ticket ids, telemetry refs, PR links, prior attempts>
CONSTRAINTS: <blast radius, no-go>
VERIFY: <machine-checkable>
EXPECT_BY: <ISO-8601>
RETURN: sessions_send main with QA | Question | Blocker + evidence
```

For runners: the brief per `coder-dispatch` (WHAT / WHY / WHERE / CONSTRAINTS / VERIFY) and the
three-state completion contract.

## Transport cheat sheet

| Need | Tool |
|---|---|
| Engineering or review | `sessions_send` agentId=`engineering` or `reviewer` |
| A bounded read or sweep off the main context | Card with `BRIEF`, `BUDGET` (`runner: subagent` and `budget_usd`), and `SCOPE` (`agent: main`), dispatched via `control_api_request POST /api/runners {"cardId": "<id>"}` |
| Recurring work | a pack cron on `main` (isolated session, lightContext) |
| Implementation | Control API runner request; result is a PR |
| Work state | Control API request or ticket record (the system of record) |
| Human long artifact | document link, never a workspace path |

## Anti-patterns

- Listing the seats when asked which spokes the hub sees
- Mentioning a backplane seat in chat as the coordination bus
- Copying `MEMORY.md` into another seat's workspace
- Marking Done on proposal-only work
- Reviewing or merging what `main` authored
- Widening `agentToAgent` or tool allowlists without a PR

## Verification

- [ ] Every unknown work class hits the matrix or an explicit `main` decision
- [ ] Every handoff has VERIFY and EXPECT_BY
- [ ] Humans still only need `main` for normal hub work
- [ ] A fleet question was answered from the Control API, with the read time
