---
name: hub-delegation-router
description: >-
  Hub admin procedure for routing work to the hub specialists (Support, Reliability,
  Deployment, Model Ops, Reviewer, Engineering) and to coding runners by symptom matrix, with the
  handoff packet shape and the red lines that stay with the accountable seat. Use when
  inbound work matches a specialist charter, when multi-step work should leave the main
  context, or after adding a specialist. Do NOT use for pure questions the hub operator
  expects the hub admin to answer, or one-line checks you must verify yourself.
metadata:
  owner: hub-admin
  version: 1.1.0
  verification: fixtures/hub-delegation-router.eval.yaml
  origin: "seed hub tier; triage KEEP (Planka bus, legacy specialist ids and hostnames removed); 1.1.0 a request you just learned about is a sessions_send in this turn"
---

# Hub delegation router

**Not an agent.** A `main` (Chief of Staff) skill: the thin "when and how to delegate" layer.

**Doctrine:** humans talk to the chief of staff (Path A; `main` holds the hub's only chat account) and `main` routes to specialists,
coding runners and crons. `main` stays **Accountable** for control-plane judgment;
specialists are **Responsible** for execution inside their charter.

## When to use

- Inbound work matches a specialist charter (support, reliability, deployment, model ops, review, engineering)
- Multi-step work that should not burn the main context
- After a new specialist is added to the pack (update the matrix)
- When `main` is doing L1 drain by habit

**Skip:** questions the operator expects from `main` directly; R1/R2 judgment only `main` or a
human can make; one-line checks you must verify yourself.

## Hard rules

1. **Path A:** the operator's default partner is `main`. Do not train humans to address specialists.
2. **Accountable is not Responsible:** delegating execution never delegates approvals outside
   `policies/delegation.yaml`, secrets, spend, or reviews.
3. **The cron is the backstop** for a recurring drain. A request you just learned about is a
   `sessions_send` in this turn. Do not leave it for the next cron.
4. **No memory dumps** to specialists: slim charter, the ticket or request id, evidence refs.
5. **Handoff is a packet**, never "please handle".
6. **Coding is not a specialist:** bulk code and doc edits go to a coding runner via the Control
   API; durable domain ownership goes to a specialist.

## Tiers (spoke-base `delegation-tiers`)

Use the shared skill **`delegation-tiers`** for the four-tier rubric (self / persistent specialist /
harnessed ephemeral / bare worker + leaf model) and its six rules. This skill owns the **hub matrix**
and packet shape; `delegation-tiers` owns the universal tier definitions every persona shares.

## Symptom to owner matrix

| Symptom / work class | Responsible | Accountable | Transport |
|---|---|---|---|
| Tenant request queue (`open`, `needs-human` triage), known-fix, identity-tier SSO reset | `sonya-support` | `main` | `sessions_send` in this turn; cron `support-triage` is the backstop |
| Hub or one spoke: is it healthy (discovery, then that scope) | `mateo-reliability` | `main` | `sessions_send` with `scope: hub` or `scope: <slug>`; skill `hub-diagnostic` |
| Gateway or sidecar unhealthy, incident, restart or diagnostic directive | `mateo-reliability` | `main` | cron + Control API telemetry + `sessions_send` |
| New spoke, pin bump, module commissioning, hibernation PR, drift report | `diego-deployment` | `main` | `sessions_send` + fleet PR via runner |
| Model allowlist, budget, cost review, LiteLLM policy PR | `miguel-model-ops` | `main` | cron + `sessions_send` |
| Review of runner PRs, plans and PRDs; audit findings, policy PRs, posture report, pack layering review | `reviewer` | `main` | Control API wake, cron + `sessions_send` |
| Code and config changes in the platform, packs and hub charts (`lane:coder` card) | `engineering` | `main` | `sessions_send` with the card |
| Bulk code, scaffolding, docs for a briefed card | coding runner | `main` (review to Done) | Control API runner request |
| Secrets, IAM, Terraform, admission policies, spend, specialist hire or kill, `policy` requests | nobody delegated | **human** | break-glass ticket or human-reviewed PR |
| Unclear owner | `main` routes | `main` | decide once; update this matrix if it recurs |

## What `main` must keep

- Path A thread ownership and executive synthesis
- Approvals outside delegated bounds go `needs-human`; never re-delegate them
- Ambiguous cross-domain architecture forks
- Anything whose VERIFY only `main` can sign

## Handoff packet (required shape)

```text
DELEGATE -> <agentId | runner>
WHY: <one line>
GOAL: <outcome>
CONTEXT: <request or ticket ids, telemetry refs, PR links, prior attempts>
CONSTRAINTS: <blast radius, no-go>
VERIFY: <machine-checkable>
EXPECT_BY: <ISO-8601>
RETURN: sessions_send main with QA | Question | Blocker + evidence
```

For runners: the full brief per `multi-agent-orchestration` (WHAT / WHY / WHERE / CONSTRAINTS /
VERIFY) and the three-state completion contract.

## Transport cheat sheet

| Need | Tool |
|---|---|
| Directed specialist | `sessions_send` agentId=... |
| Recurring drain | cron with `agentId` on the specialist |
| Implementation | Control API runner request; result is a PR |
| Work state | Control API request or ticket record (the system of record) |
| Human long artifact | document link, never a workspace path |

## Anti-patterns

- Mentioning specialists in chat as the coordination bus
- A second orchestrator persona
- Copying `MEMORY.md` into a specialist workspace
- Marking Done on proposal-only work
- Two crons for one drain (old on `main`, new on the specialist)
- Widening `agentToAgent` or tool allowlists without a PR

## After adding a specialist

1. Add a row above and to the pack's persona list (PR to the packs repository).
2. Seed pointers only, no memory dump.
3. `sessions_send` ping to confirm it answers.
4. Cron cutover: disable old, verify quiet, enable new with a single `agentId`.
5. One index line in `MEMORY.md`.

## Verification

- [ ] Every unknown work class hits the matrix or an explicit `main` accept
- [ ] Every handoff has VERIFY and EXPECT_BY
- [ ] Humans still only need `main` for normal hub work
- [ ] No specialist holds the full hub memory
