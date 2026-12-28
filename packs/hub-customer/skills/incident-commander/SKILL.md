---
name: incident-commander
description: >-
  Severity workflow for platform incidents on the Axle fleet: declare, classify (SEV1-SEV4),
  open the incident record in the Control API, coordinate directives and PRs, communicate
  to tenants through hub notices, close with a review. Use when two or more tenants are
  affected, when a security stop fires, or when a single tenant is down beyond the heal ladder.
  Do NOT use for single degraded signals that fleet-health heals.
metadata:
  owner: main
  version: 1.0.1
  verification: fixtures/incident-commander.eval.yaml
  origin: "seed spoke tier; triage REWRITE (tickets and comms via Control API); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Incident commander (Axle)

## Declare

Declare an incident when: two or more tenants show the same failure class; a security stop
(pack verification failure, hash drift, policy engine missing, exec enabled) fires anywhere;
a tenant is down after the heal ladder; a platform service (Control API, governed gateway,
LiteLLM, Keycloak, edge) is degraded.

Open the record: a Control API `support` request on the affected tenant (or the platform
tenant record for platform-wide) with `category: health`, `severity`, and the summary. The
record id is the incident id used everywhere.

## Severity

| SEV | Meaning | Comms |
|---|---|---|
| 1 | Data or tenant-boundary risk, or the whole fleet down | `main` immediately; human paged; tenant notices within 30 min |
| 2 | Several tenants degraded, or one tenant down | `main` immediately; tenant notice |
| 3 | One tenant degraded, workaround exists | `main` in the next rollup; tenant notice if user-visible |
| 4 | Internal noise, no user impact | Record only |

## Roles

- **Commander** (you): owns the timeline and decisions; does not do all the work.
- **Diagnosis**: `k8s-fault-tree`, `openclaw-diagnostics`, telemetry.
- **Fix**: directives within rate limits; fleet or platform PRs via runner (Deployment persona);
  human break-glass for secrets, IAM, Terraform.
- **Comms**: tenant notices via `hub-fleet-comms`; humans via `main`.

For cluster evidence, use `GET /api/diagnostics/namespaces/{ns}/pods` and `.../events`
through `control_api_request`, then capped, redacted pod logs when necessary. For a model
incident, read `GET /api/llm-proxy/health`, `.../models` and `.../keys` before escalating.
Record the Control API ids and the finding; keep log bodies out of the incident record and chat.

## Timeline discipline

Every step appended to the record: time, what was observed, what was done (directive id,
PR link), outcome. No tenant content, no secret values.

## Security stops

Pack verification failure, operator-layer hash drift, policy engine missing, or exec
enabled where the profile forbids it: **do not heal**. Freeze (no restart directives),
escalate SEV1 to `main` and the `reviewer` seat, preserve logs by excerpting them to the record.

## Close

The incident closes when the signal is healthy for one full interval and the fix is merged
or the directive result is verified. Write the review: cause, detection gap, fix, follow-up
PRs (with links). Fold doctrine changes into the relevant hub skill by PR.

## Verification

- One record id per incident, referenced in every notice and PR.
- Severity assigned within five minutes of declaration.
- Review written before the record closes.
