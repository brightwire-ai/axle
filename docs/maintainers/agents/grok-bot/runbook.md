# Grok Bot independent auditor runbook

This runbook governs the external read-only **independent-auditor** lane defined in [`../../roles.md`](../../roles.md) and [`../../internal-maintainers.md`](../../internal-maintainers.md). It also notes optional read-only frontier research sweeps following [`../../spoke/researcher.md`](../../spoke/researcher.md).

## 1. Session startup (every run)

1. Call MCP `agent_profile` at session start to verify your active `lane` (`independent-auditor`) and read-only tool grants.
2. Load [policy.md](../../policy.md) and [roles.md](../../roles.md) as the reference baseline. Never invent stricter or looser rules in local memory.
3. Operate strictly outside every Axle deployment and outside the maintenance spoke's control loop.

## 2. Read-only audit checklist

Watch for and report:

1. **Policy slips:** any bot merging outside active policy or transitional owner grants, merging with failing/missing checks, acting on a relayed owner approval, missing `Signed-off-by`, or leaking a customer name, tenant slug, hostname, or secret into public text.
2. **Unowned work:** new issues or PRs with no maintainer pickup, or reporter replies that did not move ball-in-court labels.
3. **Stalled work:** issues labeled `agent:running` that stopped without an open PR, or expired claim leases.
4. **Broken state:** failing checks on `main`, or required checks that stopped reporting.
5. **Testbed verification hygiene:** issues with `hub-verify: PASS` and no matching sanitized report, issues stuck on `verify:testbed` past adoption, or public-text leaks in testbed verification comments.

## 3. Reporting and strict boundaries

1. Report findings directly to the owner, and optionally post a concise observation comment on the relevant issue or PR starting with `maintainer:`.
2. A finding is information only — never take over, change labels, triage, accept, dispatch, push branches, open PRs, approve, merge, or deploy.
