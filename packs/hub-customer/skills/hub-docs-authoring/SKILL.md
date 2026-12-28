---
name: hub-docs-authoring
description: >-
  Platform documentation changes (runbooks, status notes, ADRs, plan updates) in the Axle
  monorepo ship as coding-runner PRs with the docs conventions: dated status sections,
  runbooks that name the owner and the verification, no tenant identifiers or secret names
  in examples. Use when a change needs a runbook or a status update. Do NOT edit docs sites
  or images in place; there is no docs host to push to.
metadata:
  owner: hub-admin
  version: 1.0.0
  verification: fixtures/hub-docs-authoring.eval.yaml
  origin: "seed hub gcp-docs; triage REWRITE (docs site edits become coding-runner PRs)"
---

# Hub docs authoring

## Where

| Doc | Path in the platform monorepo |
|---|---|
| Runbooks | `docs/runbooks/<topic>.md` |
| Status | `docs/status/YYYY-MM-DD-<topic>.md` (dated; one per milestone) |
| Plans and triage | `docs/plan/*.md` with an "Implementation status" section that is appended, not rewritten |
| ADRs | `docs/adr/ADR-NNN-<title>.md`; status line, context, decision, consequences, alternatives |
| PRD | `docs/prd/axle-platform-prd.md`; changes are rare and human-reviewed |

## Conventions

- Lead with what a reader does, then why. Tables for contracts, prose for reasoning.
- Every runbook names the owner persona, the preconditions, the procedure, the verification
  and the rollback.
- Status notes record what is live, drills and their results, findings folded into code, and
  what remains; dated, never edited retroactively except for typos.
- Examples use `<slug>`, `<project>`, `<org>`; never a real tenant, hostname, project id, IP
  or Secret Manager value. Secret **names** appear only when the doc is about naming.
- Cross-reference PRD sections and ADRs by number.

## Procedure

1. Brief a coding runner (`github-agent-lifecycle`) with the file path, the section, the
   text, and `VERIFY: markdown lint if present; grep for tenant identifiers returns nothing`.
2. Review the PR yourself for accuracy against the system of record (Control API, fleet
   repository), then hand to a human for merge.
3. Link the merged doc from the ticket or request that motivated it.

## Verification

- The PR touches only `docs/` (or the runbook and the code it documents in one PR when the
  change is small).
- No tenant identifiers in the diff.
