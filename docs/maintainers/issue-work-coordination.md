# Issue-work coordination strategy

This document defines how platform repository issues move from intake through verified closure, and how the maintenance spoke `main` seat (Chief of Staff), `engineering`, `reviewer`, coding runners, external-subscription harnesses, and human owners coordinate without duplicating ownership.

Standing merge classes and decision rights stay in [policy.md](policy.md) and [`.github/maintainer-policy.yml`](../../.github/maintainer-policy.yml). Wire formats for dispatch, coding-agent comments, testbed verification, and ball-in-court labels stay in [coordination-protocol.md](coordination-protocol.md). Claim and lease mechanics stay in [multi-maintainer.md](multi-maintainer.md).

## 1. Canonical systems: GitHub vs. Planka

- **GitHub is canonical for platform work.** Issue briefs, acceptance criteria, `maintainer:<name>` claims, dependencies, decisions, pull-request links, and closure verification live on the GitHub issue and its linked pull request.
- **Maintenance spoke Planka is bounded execution state.** Use Planka only for multi-issue projects, Software Factory card state (`BRIEF` / `SCOPE` / `VERIFY` / `BUDGET`, `card-state.v1`), and human gates. Never duplicate every GitHub issue into Planka, and never use a deployment hub's Planka board for platform maintenance ([roles.md](roles.md)).

## 2. Deterministic intake & WIP discipline

1. **Pre-dispatch triage and clustering:** Before accepting or dispatching, follow [maintainer-planning.md](maintainer-planning.md) to check open issues, open/draft PRs, existing claims, and active cards so existing work is reused rather than duplicated.
2. **Priority order:**
   1. Production, security, or data-integrity failures (route security disclosures privately per [policy.md#vulnerability-reports](policy.md#vulnerability-reports)).
   2. Unblockers (`ci required`, release-train, or fleet-adoption blockers).
   3. Stale or broken pull-request recovery (failing checks, conflicts, missing evidence).
   4. Ordinary `accepted` bugs and features.
3. **Low WIP:** Pull only a small ready set at once. Finish, merge, or explicitly block active work before claiming new issues so draft PRs do not drift from `main`.

## 3. One owner, expiring claims & write-time checks

1. **Single claim:** Work beyond reading begins only after claiming the issue with `maintainer:<name>` and `## Claim` per [multi-maintainer.md](multi-maintainer.md). Leave any issue with a live (< 4 hours) claim alone.
2. **Write-time ownership verification:** Do not rely on initial reads alone. Recheck canonical issue claims, open/draft PRs, and active Planka cards immediately before card creation, coding dispatch, or retry (`#2408`).
3. **Takeover:** When a 4-hour lease expires, continue from the existing thread, branch, and draft PR via `## Takeover` without discarding prior work or force-pushing.

## 4. Role separation across the loop

| Actor | Role in the issue-work loop | Hard boundary |
|---|---|---|
| **Maintenance spoke `main` (Chief of Staff)** | Intake, priority, dependency sequencing, low-WIP control, reconciliation, and owner escalations (`awaiting:maintainer`). | Does not author code directly or bypass `#2408` ownership checks. |
| **`engineering`** | Owns issue-to-PR execution: inspects the codebase, writes bounded `owns:`/`VERIFY` cards, dispatches coding runners, monitors status, and retries once (`<cardId>.1`). | No shell or git credential; never reviews or merges PRs it dispatched. |
| **Coding runners & external harnesses (`services/runner`, `antigravity`, `claude-code`, Cursor)** | Execute the bounded brief on `card/*` or `agent/<tool>/*` (`cursor/*`) and open signed-off **draft** PRs. | Never approve, mark ready, force-push, or merge. |
| **`reviewer` & SF-P3 independent reviewer (`axle/independent-review`)** | Independently verify acceptance criteria, diff vs. `owns:`, tests, blast radius, and resolved model-family separation; invalidate on head SHA changes. | Never edit code or merge self-authored/self-dispatched work. |
| **Independent auditor** | External read-only watch for policy slips, duplicate claims, stalled `agent:running`, expired leases, and public-text leaks. | Advisory `maintainer:` comments and owner alerts only; no triage, claim, dispatch, or merge. |
| **Humans (Core Owners & Trusted Maintainers)** | Cost-impacting approvals, owner-held Red TCB merges, external fork gates, and signed `v*` releases. | Never bypassed via relayed chat claims. |

## 5. Lifecycle, milestone comments & reconciliation

1. **Issue lifecycle:** `needs-triage` -> triage & criteria (`awaiting:reporter` if evidence is missing) -> `accepted` + priority -> `maintainer:<name>` claim -> `agent:running` (`## Dispatch`) -> draft PR (`## Pull request opened` + `## Stopped`) -> ready for review -> `ci required` + `DCO sign-off` + SF locks -> merge -> `Validation Spec` queued (`verify:testbed`) -> testbed Hub Admin Agent `hub-verify: PASS` or `hub-verify: FAIL` -> verified closure.
2. **Milestone comments only:** Post role-prefixed comments strictly at state transitions (`## Claim`, `## Claim refresh`, `## Takeover`, `## Dispatch`, `## Blocked`, `## Stopped`, `## Cross-review`, `## Watch`, `## Validation Spec`, `## hub-verify`, `## Report`, `## Verification`). Every PR links its issue (`Fixes #N` / `Refs #N`); every active issue states its linked PR and next actor.
3. **Event-driven reconciliation with watcher backstop:**
   - Primary wake signals come from issue, comment, PR, review, and CI check changes (GitHub webhook receiver where configured).
   - The 30-minute [watch-recipes.md](watch-recipes.md) polls remain the deterministic backstop to reconcile:
     - expired 4-hour leases (`expired-lease`),
     - `agent:running` issues with no PR after 2 hours (`no-pull-request`) or no commit after 3 hours (`no-commit`),
     - `## Stopped` / ready / merged / closed PRs still labeled `agent:running` (`finished-still-labeled`, `pull-request-moved`),
     - failing CI, merge conflicts (fresh signed-off branch from the public `brightwire-ai/axle.git` `main` remote per [AGENTS.md](../../AGENTS.md)), and merged PRs whose issue was never closed.
4. **Verified closure:** Close an issue only after the fixing PR is merged **and** acceptance criteria are verified on the merged build/testbed (or explicitly documented as covered by deterministic CI when no live deployment check applies). Residual work becomes a new linked issue rather than reopening scope silently.
5. **Post-merge testbed verification (Hub Admin Agent lane):** GitHub stays canonical for the `verify:testbed` queue, the `Validation Spec`, and the `hub-verify: PASS` or `hub-verify: FAIL` comment. The testbed Hub Admin Agent is the single serialized cluster operator. General maintainers do not adopt releases or hold write Testbed MCP tokens ([testbed hub verification plan](testbed-hub-verification-plan.md), [coordination protocol](coordination-protocol.md#testbed-verification)).

## 6. Tracked automation gaps

Implementation of missing wake/read capabilities stays tracked in dedicated issues rather than improvised locally:
- **Delegated edge wake & session forwarding:** `#1723` (open PR `#1845`).
- **Read-only platform-repo comment and PR metadata reads:** `#2324` (closed).
- **Read-only fleet-repo PR and issue reads:** `#2326` (closed).
- **Write-time ownership verification & duplicate-dispatch prevention:** `#2408` (open).
