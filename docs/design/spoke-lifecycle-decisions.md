# Spoke lifecycle decisions

Design note for Hub Pulse review of spoke commissioning and decommissioning. Settles approver authority and the gate list before implementation.

## Problem

Hub admins have no pending-decisions view for creating or retiring spokes. The tenant registry accepts `status` as an unvalidated string, and its upsert writes the row without an approval or audit event. Roster seeding marks missing roster-sourced tenants `decommissioned`. API-sourced spokes are never retired by that path. Hub Pulse has no history of retired spokes.

This note covers the approval step. Decommission execution and cleanup stay a separate workflow. Approval does not commission, retire, or delete anything.

## Approver authority

This decision does not change who may approve destructive actions.

| Action | Who may do it | Who may not |
| --- | --- | --- |
| File a pending commissioning or decommissioning decision | Hub token, or a verified human `hub-admin` bound to `hub` | Spoke admins, operators, hub agents, assistants, observers, service accounts |
| Approve, decline, or request changes | A verified human `hub-admin` bound to `hub`, signed in to Hub Pulse | The same excluded principals, plus the hub token. Chat text is not a decision |
| Record execution state | A verified human `hub-admin` bound to `hub`, as a separate call after approval | Anyone else. The call records state only |
| Destructive cleanup, backup deletion, namespace removal, Terraform apply, IAM change | Unchanged: the existing independent operator gates | A Pulse lifecycle approval |

A requester who is the same verified human may not approve their own decision. Decline and request-changes require a reason.

The hub token can file a decision so fleet or API automation can open a review. It cannot approve. Assistants and hub agents cannot approve. Group-based decider resolution is out of scope; authority stays the current hub-admin human check.

## Gate list

Every pending decision shows hub, spoke name, immutable spoke id, source (`fleet` or `api`), requester, reason, plan revision, plan hash, expected costs, and affected resources.

### Commissioning

1. Access checks are recorded on the plan.
2. Readiness checks are recorded on the plan.
3. Independent operator gates for access and infrastructure stay in place. Approval does not provision the spoke.

### Decommissioning

1. Backup verification is recorded on the plan.
2. Retention choice and expiry are recorded on the plan.
3. Dependencies are recorded on the plan.
4. Irreversible steps are recorded on the plan.
5. Independent operator gates stay in place: Admin Review for a roster or decommission change, fleet pull requests, human Terraform apply, and the rule that backups are never deleted by this approval.

A decommissioning decision may name an API-only spoke that has no roster entry.

## Record model

Each decision is a durable row:

- Identity: decision id, hub slug, spoke slug, immutable spoke id, direction, source.
- Plan: revision, canonical plan hash, expected costs, affected resources, direction-specific checks, evidence links (review, pull request, execution).
- State: `pending`, `approved`, `declined`, `changes-requested`, `executing`, `blocked`, `verified`.
- Decision: who, when, why, and the plan hash that was reviewed.
- Idempotency key for create, decide, and execute.

Approval stores the reviewed plan hash. If the plan later changes, the stored approval is invalid: status returns to `pending`, and a decide call with the old hash is refused.

Duplicate create, decide, or execute with the same idempotency key returns the original result and writes no second audit event. A second decide with a different key after a decision is refused.

## Approval stays separate from execution

`POST` decide records approve, decline, or request-changes. It does not change tenant status, roster membership, discovery, or infrastructure.

`POST` execute is a different route. It requires an approved decision whose stored hash still matches the current plan. In this increment the default executor performs no side effects and records `blocked` with that reason, so a later execution workflow can retry without duplicating work. Tests inject a failing or succeeding executor to cover failed execution after approval and a safe retry.

`POST /api/tenants` and roster seeding keep their current write path. When the feature flag is on, tenant `status` is still validated against `active`, `pending`, and `decommissioned`.

## Permissions, audit, and Pulse

Server-side checks run on every route. The feature is off unless `SPOKE_LIFECYCLE_DECISIONS_ENABLED=true` on the Control API and `FEATURE_SPOKE_LIFECYCLE_DECISIONS=true` on Hub Pulse. Disabled routes and pages answer 404.

Audit events: `spoke.lifecycle.requested`, `spoke.lifecycle.plan_changed`, `spoke.lifecycle.approved`, `spoke.lifecycle.declined`, `spoke.lifecycle.changes_requested`, `spoke.lifecycle.execution_started`, `spoke.lifecycle.execution_blocked`, `spoke.lifecycle.execution_verified`.

Hub Pulse adds a pending-decisions page for hub admins. Pending, approved, executing, blocked, and verified completion are listed separately. History keeps retired spokes. Active Fleet listing continues to hide `decommissioned` tenants.

## Non-goals

- Executing commissioning or decommissioning.
- Changing roster seeding, discovery, or Models filtering beyond keeping retired rows readable in history.
- Reusing or replacing the Hub Admin Assistant tiered approval flow.
- Widening hub-admin authority, owner-only IAM, or production-hub controls.

## VERIFY

- Design note lands before the runtime change.
- Tests cover commission and decommission, unauthorized and stale approvals, duplicate clicks, failed execution after approval, and retry without duplicate work.
- Flag off: routes and page stay hidden, and existing tenant upsert behaviour is unchanged. Status allowlisting applies only when the flag is on.
