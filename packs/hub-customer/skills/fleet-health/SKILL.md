---
name: fleet-health
description: >-
  Reliability doctrine for the Axle fleet: read the Control API telemetry (sidecar heartbeats,
  operator-layer hashes, gateway health, request and directive results) and read-only
  Kubernetes state, classify degraded members, heal within directives, and escalate by
  exception with a severity package. Use on the nightly rollup, on a telemetry alert, or when
  asked "is the fleet healthy". Do NOT run scripts, restart pods directly or read secrets.
metadata:
  owner: main
  version: 1.1.0
  verification: fixtures/fleet-health.eval.yaml
  origin: "seed shared+hub tier; triage REWRITE (6.8k lines of cluster and GitOps CLI scripts replaced by Control API telemetry doctrine); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Fleet health (Axle)

## Signals

| Signal | Source | Healthy looks like |
|---|---|---|
| Sidecar heartbeat | `GET /api/tenants/{slug}/telemetry` | Fresh within two intervals |
| Operator-layer hashes | telemetry vs `expected-hashes` | Equal; a difference is drift or tamper |
| Gateway readiness and restarts | `GET /api/tenants/{slug}/pods` | Ready, restart count stable |
| Namespace events and pod logs | `GET /api/tenants/{slug}/events`, then `GET .../pods/{pod}/logs?tailLines=50` | No crash/backoff storm; logs capped, redacted and audited |
| Argo sync | Control API diagnostics Application read (guide §4) | Synced, Healthy |
| Requests and directives | Control API records | No directive stuck `pending` past its timeout |
| Budget | Control API cost view | Under soft alert |

## Before any non-Green class: is this tenant still ours?

Check this before you classify a member RED, issue a directive, or escalate. A tenant that moved to another
installation or was retired is not degraded. It is gone from this hub on purpose.

1. **Roster.** `GET /api/tenants` lists live tenants only. A slug missing there, or returned with status
   `decommissioned`, is not a member: do not classify it, and send no directive (the Control API refuses one
   with 409). Read the fleet `roster.yaml` `retired` record through `GET /api/docs`. It has the status
   (`migrated` or `decommissioned`), the date, the new owner (`ownedBy`, `fleetRepo`) and the GKE state.
2. **Migration records.** If the slug is still listed but a migration or cutover record shows it moving, it is
   not RED here: the fleet `docs/migration/` cutover or rehearsal doc for the slug, a spoke values comment
   such as a deliberate `gateway.replicas: 0`, or a migration card on the hub boards. Package one
   `fleet-topology` exception to `main` ("tenant <slug> is listed but migrated: roster fix needed"), once, not
   every hour.
3. **Cluster state.** Verify read-only before you call it down. Does the namespace exist? Does the spoke
   Application exist, and is it Synced/Healthy? Are the gateway replicas 0 by declaration (fleet values) or by
   failure? Declared 0 with a migration record is step 2. Declared 0 with no record is an exception for `main`,
   not a heal.
4. **Owner.** A migrated tenant is owned by its new hub. Its live health is that hub's job. Do not open
   directives, PRs or incidents for it here, and do not post its status as this fleet's RED.
5. **Record.** When you find a tenant that left without a `retired` record, ask for one (fleet PR: the
   `retired` entry plus removal from `controlApi.tenants`) in the exception package. That is how the next sweep
   knows.

## Classification

| Class | Evidence | Action within your levers |
|---|---|---|
| Green | all signals healthy | Nothing; no post |
| Not a member | slug absent from `GET /api/tenants` or `decommissioned`; roster `retired` record or a migration record | Nothing on this hub; no directive; one exception only if the roster is out of date |
| Stale heartbeat, pod Ready | sidecar down or blocked | `diagnostic` directive; if silent, package to `main` (sidecar image or network) |
| Pod not Ready, init failed | verify-pack or compose-config log | Read the init container log; a pack hash or signature failure is a **stop**: do not retry, escalate as a security event |
| CrashLoop on gateway | gateway log excerpt | Config or plugin error: package to `main` with the excerpt; the fix is a PR |
| Hash drift | telemetry hash differs from expected | Security event; escalate immediately; no restart |
| Wedged sessions, healthy pod | lock signatures in logs | Idle-gated `restart` directive (`session-concurrency-guardrails`) |
| Argo OutOfSync persistently | Application status | Fleet PR (`openclaw-gateway-update`) or chart issue |
| Budget hard stop | cost view | Tenant notice via `hub-fleet-comms`; `budget` request path |

## Heal ladder

0. Membership: run the check above. A migrated or retired tenant leaves the ladder here.
1. Observe with `control_api_request`: telemetry, pod and event summaries, then capped logs if needed. Keep log bodies out of chat and memory.
2. `diagnostic` directive.
3. Idle-gated `restart` directive (rate-limited; never twice while one is pending).
4. Configuration fix by fleet PR (runner brief).
5. Human (secrets, IAM, Terraform, admission changes).

## Nightly rollup

One record per run: members checked, classes found, directives issued with results, PRs
opened, exceptions escalated. Post a human summary to `main` only when a class other than
Green appeared. No tenant content in the record.

## Escalation package

Use the SEV / BLAST / SYMPTOM / SINCE / TRIED / EVIDENCE / NEED shape from your SOUL.

## Verification

- No directive, RED or incident was raised for a tenant that is absent from `GET /api/tenants`, `decommissioned`, or in the roster `retired` record.
- Every non-green class has a directive id or a PR link in the record.
- No pod was restarted outside a directive.
- Hash drift or signature failure was escalated, not "healed".
