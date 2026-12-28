---
name: spoke-hibernation
description: >-
  Park and wake a spoke as a cost lever by fleet PR: gateway replicas to zero (or the lite
  profile) with modules disabled-but-retained per their data contracts, telemetry expectations
  adjusted, and the reverse on wake; every step a PR with the tenant's consent recorded.
  Use when a tenant is idle for the policy window or asks to pause. Do NOT scale anything
  in place and never delete data.
metadata:
  owner: main
  version: 1.0.1
  verification: fixtures/spoke-hibernation.eval.yaml
  origin: "hub skills/auto; triage REWRITE (park/wake scripts replaced by fleet PRs on replicas and profile); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Spoke hibernation (park and wake)

## When

- Tenant asks to pause (a `support` request), or
- Idle for the policy window (no sessions, no requests, heartbeat only) **and** the tenant
  admin consented in the request record. Never park silently.

## Park (one fleet PR)

In `spokes/<slug>/values.yaml`:

- `gateway.replicas: 0` (the sidecar goes with it; telemetry expectations switch to "parked").
- Optionally `profile: lite` instead, when the tenant wants to keep chat alive at minimum cost.
- Modules: set `enabled: false` in `spokes/<slug>/modules.yaml`; the module's `onDisable`
  contract retains databases, PVCs and buckets.
- PR body: request id, consent, expected monthly saving from the cost view, wake condition.

Verify after Argo syncs: no gateway pod, module workloads gone, PVCs and databases present,
last backup Job Completed before the park.

## Wake (revert PR)

Revert the park PR (or set replicas back). Verify as in `spoke-onboarding` step "Verify":
init logs clean, heartbeat fresh, modules Synced and verify Jobs Completed, SSO login works.
Notify the tenant admin through `hub-fleet-comms`.

## Rules

- Never `uninstall` a module as part of parking; that is a separate human decision.
- Never park the canary while a candidate is soaking.
- Budgets keep accruing for retained storage; say so in the PR.

## Verification

- Park and wake each have a PR link and a verification note in the tenant record.
- Data contract checks (retained resources present) recorded on park.
