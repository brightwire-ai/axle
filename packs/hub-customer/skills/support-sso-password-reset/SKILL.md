---
name: support-sso-password-reset
description: >-
  Runbook for a tenant user's SSO (Keycloak) password reset in Axle: an identity-tier
  action that Support prepares and a human approves; the reset is applied by the Control
  API identity action, the temporary password is delivered out of band, never in chat or
  records. Use when a tenant admin asks for a password reset or a locked-out user.
  Do NOT paste passwords anywhere, and do NOT use for MFA, realm or client-secret changes.
metadata:
  owner: main
  version: 1.0.1
  verification: fixtures/support-sso-password-reset.eval.yaml
  origin: "hub skills/auto; triage REWRITE (cloud CLI + Keycloak scripts on the hub VM replaced by a Control API identity-tier action with human approval); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# SSO password reset (identity tier)

## Classification

A password reset changes a user's credential: **identity tier** (PRD 14.1). It needs an
approval recorded in the Control API before anything happens; Support prepares the request
and verifies the outcome. Nobody, human or agent, sees or types the new password in chat.

## Procedure

1. **Verify the requester.** The request must come from the tenant admin (or the user through
   the tenant admin) on a channel bound to that tenant. Refuse requests that arrive from another
   tenant's channel or from an unverified DM.
2. **Prepare the identity action** on the tenant's request: realm = the tenant's realm
   (`client-<slug>`), user = the email on record, action = `reset-password` with
   `temporary: true` (forces `UPDATE_PASSWORD` at next login), plus `logout-sessions` and
   `clear-brute-force`.
3. **Route for approval.** Identity-tier actions are approved by the tenant admin, and by a hub
   admin when the user is a tenant admin. Set the request `needs-human` with the prepared
   action in the decision note. Do not proceed on your own token.
4. **Delivery is out of band.** When applied, the Control API stores the temporary password in
   Secret Manager under the tenant's prefix and returns the secret **name and version** only.
   Tell the tenant admin the name and version and how they retrieve it; never the value.
5. **Verify** with the audit record: action applied, sessions logged out, required action set.
6. **Close** the request with the audit id. No password, no hash, no hint in the note.

## Still human, not this runbook

Bulk user changes, MFA or realm policy, client secret rotation, permanent passwords without
`UPDATE_PASSWORD`, anything for the hub realm's admins.

## Red lines

- Never put a password or temporary secret value into chat, request notes, cards, or
  `sessions_send` bodies.
- Never bypass the approval because the requester is impatient.
- Never reset a user in a realm other than the requesting tenant's.

## Verification

- The request record shows: prepared action, human approver, audit id, secret name and version.
- The tenant admin confirmed the user logged in and rotated the password.
