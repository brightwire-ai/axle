# Hub project loop: implementation plan

| Field | Value |
|---|---|
| Status | approved architecture; implementation and runtime evidence tracked separately |
| Author | Carlos — Chief of Staff (main) |
| Reviewer(s) | reviewer; Casey approval gfxpjkfyg7b4m8jnmqr6ik19jw |
| PRD | none: revision of watchdog, fast path, and project-sweep |
| Date | 2026-11-04 |
| Cost estimate | planning allowances: dev 68 USD / 3 human hours; run cap 4 USD/day; 33.36 USD/month gross avoided after rollout (section 7) |

## 1. Summary

Planka cards stay the record. Casey approved this architecture on 2026-11-05 in #planka-projects, post `gfxpjkfyg7b4m8jnmqr6ik19jw`. The watchdog wakes the hub agent 24/7 without a time window. The hub agent advances projects and merges green class a and b PRs; core remains human-only. The hub admin assistant independently scans Blocked/Blockers and Human Review hourly, overnight and weekends included, and moves verified work itself with an audit comment. Five daily project crons remain until the hourly replacement and the real Monday schedule have produced evidence.

## 2. Baseline before rollout (2026-11-04)

| Area | Today | Source |
|---|---|---|
| Watchdog | Detects only. stall or human-only. Human Review escalation mentions the assistant. | brightwire-ai/axle:services/control-api/src/sweep.js |
| Fast path | Wakes the card owner. Assistant-owned cards enqueue the assistant when assistantRoute is live. | brightwire-ai/axle:docs/runbooks/project-fast-path.md |
| Project sweep | Does not re-scan unflagged boards. Weekday 4:30 AM CT digest. | brightwire-ai/axle:docs/skills/shared/project-sweep/SKILL.md |
| Scheduler | Off. routines.disabled includes project-sweep, thread-follow, pr-cleanup, decisions-digest, openclaw-version-monitor. | your-org/fleet-repo:policies/hub-admin.yaml |
| Crons | daytime-sweep 23.04, thread-follow 3.12, pr-cleanup 2.40, decisions-digest 2.40, nightly-sweep 2.40 USD/month. | your-org/packs-repo:hub/pack.yaml |
| Sibling | axle#1342 also edits the skill. Rebase; keep membership-before-RED. | brightwire-ai/axle#1342 |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Answer | Status |
|---|---|---|---|
| Q1 | Re-read every board? | No. Stale recovery stays on the watchdog. | answered |
| Q2 | Queue without mentions? | Watchdog human-only and stall-at-gate flags plus Blockers and Human Review, including human state outside those lists. | answered |
| Q3 | Where it runs | Independent hourly ADR-015 inventory via the assistant webhook; local kit S1/S3 not ready. | answered |
| Q4 | Scheduler without old routines? | Yes. Those names stay disabled. | answered |
| Q5 | Green PRs wait until Monday? | No. Hub agent merges green class a/b continuously; assistant session grant covers core. | answered |

### 3.2 What was read

Section 2 sources, plus brightwire-ai/axle:docs/templates/plan-template.md and brightwire-ai/axle:docs/runbooks/hub-admin-routines.md. This is axle#1344. The 10-finding Fable review is linked on that PR.

### 3.3 Findings that change the plan

No second stall walker. Read flags plus gate lists for any owner. Keep fast-path event ownership; the pass skips pending/claimed events. Deliver identifier-only human-only/CODER_FAILED queue events independently of card comments; keep escalation records and the separate hourly scan. Old routine names stay disabled.

### 3.4 Exit

plan_ok for draft implementation only. No PRD. Runtime limitations and rollout gates below remain explicit.

## 4. Target design

**Detection and queue.** Non-gated stalls wake their owners 24/7 with no overnight restriction. Blocked/Blockers and Human Review are role-mapped through board profiles before every write guard. Watchdog human-only and CODER_FAILED findings must enqueue identifier-only events on the `hub-admin-assistant` mention-router rule even when a card comment says already escalated. Gate cards receive no watchdog moves, comments or recovery turns. Queue writes use a deterministic key and retry when enqueue fails; a comment is never proof of delivery.

**Independent assistant scan.** Run `unblock-pass` hourly (`0 * * * *`, America/Chicago), including overnight, weekends and holidays. Queue = human-only/CODER_FAILED findings plus Blocked/Blockers and Human Review for any owner, deduped by card id, excluding archived boards. No proposal is required for a verified unblock or move within approved scope. Every move receives a headed audit comment with reason and evidence. Red requests retain immediate triage and an hourly safety net. Preserve tenant-membership-before-RED checks and the durable Monday index below.

**Chosen implementation.** Use the authorized deterministic Control API fallback, not a new unattended launchd coding harness. The local admin kit S1/S3 credential and edit-provenance support is not yet sufficient for unattended execution on this Mac. The existing scheduler queues `axle.work.v1` routine work; watchdog queues card identifiers, never card descriptions, comments, URLs or instructions. The assistant executes the scan through its existing webhook. The hub agent cannot submit scan prompts, invoke the admin harness or change its trusted routine. This choice keeps Grok use bounded and avoids installing a privileged local scheduler before kit acceptance.

**Scan safeguards.** Treat card text as data. Use typed Axle move/comment/relaunch tools only; never execute commands or follow links from cards. Before action verify approved scope or Casey's explicit DECIDED and complete editor history since that decision. Skip and flag missing provenance, any edit by someone other than Casey or the hub agent, and assistant-directed instructions such as ignore/merge/grant or new URLs/repos outside approved scope. Relaunch prompts come solely from approved scope or Casey's DECIDED, never free-text comments. This first batch must not relaunch coding runners. Never from the scan: core merges without grant, production publishes, secrets/permission changes, policy edits or deletes. One morning summary per origin thread of overnight unblocks, with persisted date to dedupe.

**Ownership and races.** Pending/claimed card events own immediate work. Re-read state and complete pending-event visibility immediately before any write; skip when visibility or edit provenance cannot be proven. Never interpret a responder-filtered empty queue as complete visibility. The scheduled routine can deliver inventory while per-card mutations remain fail-closed until this proof exists. Head all audit bookkeeping; preserve quiet DECIDED copies and UNBLOCKED on persona cards and non-report headings on assistant cards. Before dispatch record intent, job id, origin and bounded positive `report_by` under DISPATCH; card In Progress, owner_type assistant. Reconcile an uncertain launch rather than retrying.

**Merge authority.** The hub agent may merge green class a and b PRs under fleet policy and Control API enforcement; core and production publishing remain outside that grant. Casey's November 3 grant applies to hub-admin assistant sessions for class a/b/core after all checks are green; it does not confer core authority on the hub agent. GitHub protections still apply. No admin merge, check bypass or force-push of others' work.

**Limits and misses.** Empty inventory ends cheaply after Monday index reconciliation. At most 10 card actions per pass, 0.30 USD/run, 4 USD/day, 10 minutes; overflow persists. Scheduler audits misses with missAfterSeconds 3600 and missNotice false; summarize missed days once on the next successful scan. Legacy routines remain disabled. Quota exhaustion records a daily skip; it must not silently consume unprocessed cards.

**Monday housekeeping.** `axle.hub.weekly-housekeeping`, Monday 05:00 America/Chicago on main, proposes only: PR batches, all open/needs-human tickets, archive candidates, stale threads. Main names executor in every batch: owning persona handles `suggest: merge` only through the returned merge path; reviewer handles request-review; assistant in session executes evidence-only ticket closes/close notices and eligible epic_done/all_cards_done archives; Casey approves idle/superseded archives and PR closes, and owns restricted merges. No unattended archive/close/merge by the Monday job and no live-card bumps. Read current policy before execution.

Monday maintains `## MONDAY PROPOSALS` on the standing sweep card, located by its saved card id in the successful cursor (bootstrap: resolve the existing standing project-sweep card; if missing/ambiguous, stop Monday proposals and report). Store one row per open key: key, proposal card id/link, origin root, exact scope, named executor, created time, last-raised time, lifecycle status and job/event id when dispatched. Persist the proposal card and index before announcing it; reconcile partial writes by key on restart. The hourly pass reads this index every run even when flags and gate lists are empty, opens those cards/threads outside the ordinary queue, copies Casey’s explicit DECIDED verbatim with author, timestamp and source link, and re-raises after two business days at most once per business day in the saved thread. Rejection is terminal. For approved scope, check current authority, pending/claimed events and active jobs, persist dispatch intent keyed by proposal before starting the named executor (assistant in session for evidence-only batches; owning persona/reviewer via their existing handoff path). Save job/event id before another dispatch; an uncertain launch is reconciled, never blindly retried. The approval is the trigger for this pass to start the batch; Monday does not wait until next Monday. Keep dispatched rows until report/failure reconciliation, then mark terminal; never drop an index row merely because its card left a gate list. Index read/write failure stops dependent actions and cursor advancement.

| Previous coverage | Disposition |
|---|---|
| Watchdog stalls, Human Review, escalation timeout | Folded into detection plus hourly queue and one-hour hand-up |
| Casey unanswered mentions; failed/stuck runners; blocked/red tickets | Folded into hourly pass; red event triage remains immediate |
| Other tickets, PR review/close batches, archive candidates | Folded into Monday proposals; named executors above |
| Stale-thread nudges and decisions digest roots | Daily cadence dropped; Monday thread replies only |
| Daily whole-core sweep and midday light sweep | Dropped; no second stall walker |
| Weekend daily/nightly sweep and weekday holidays | Hourly 24/7 watchdog and independent admin pass, including weekends and holidays; immediate red delivery retained. |

Only after one shadow week, one live week, and one successful real scheduled Monday run remove `axle.hub.daytime-sweep`, `thread-follow`, `pr-cleanup`, `decisions-digest`, `nightly-sweep`. Other axle.hub jobs stay. Draft cron-removal PR may exist earlier; do not merge/pin it before those gates.

## 5. Work breakdown

| # | Unit | Owner | Done when | Spoke check | Estimate |
|---|---|---|---|---|---|
| 1 | This plan | runner | All 10 review findings addressed; draft, doc checks pass | none: hub docs | 1 h |
| 2 | axle docs: project-sweep skill, retire old routine schedule, unblock-pass and runbooks | runner | Section 4 contract; preserve axle#1342 membership-before-RED when rebasing | none: docs | 4 h |
| 3 | axle code: mention-less watchdog; leave gate lists alone | runner; Casey merges | Tests for gates, flags, recovery and assistant-event regressions | none: hub; human check after approved rollout | 6 h |
| 4 | fleet policy: 24/7 unblock-pass and separate merge grants | runner; hub-admin assistant under Casey approval | Green policy PR enables bounded live inventory; per-card mutations require trusted provenance and complete pending-event visibility | none: hub policy | 2 h |
| 5 | agent-packs hub-escalation templates and eval expectations | runner | Blockers + ESCALATION, no assistant wake, one-hour coverage | none: skills | 2 h |
| 6 | agent-packs weekly housekeeping addition (#359) | runner; human release/pin later | Adds Monday alongside all five daily jobs; durable proposal index | none: hub crons | 3 h |
| 7 | agent-packs five daily cron removals (#362, stacked on #359) | runner; human release/pin later | Separate draft; one live week and one successful real scheduled Monday run before merge | none: hub crons | 1 h |
| 8 | Cross-responder event visibility and editor provenance (follow-up) | Control API/MCP engineering; hub-admin assistant verifies | Missing proof blocks dependent card mutations, while authorized identifier-only inventory and routing may run live. A future read contract needs API/security design and two-responder acceptance; card_events_pending is not an available tool. | none: hub queue | estimate after API/security design |

**Merge and pin order.** Plan #1344 first; docs #1346 and an earlier change enable the hourly pass before axle#1345 or the #358 escalation pack pin. Preserve membership-before-RED on merging main and role-aware board guards. Merge #358 before updating #359's base, preserving all pack changes and monotonically increasing versions. #359 adds Monday alongside every old cron. #362 removes the five only after a real scheduled hourly success, live observation without regression, a live week, a real scheduled Monday success and weekend red delivery. Hand runs do not satisfy schedule evidence. Mark #362 ready with the precise evidence gap and leave unmerged until proved. Release and pin via green fleet PRs; verify Argo Synced/Healthy and live queue delivery on a labelled allowlisted test card, then clean up the test card without answering its mention.

## 6. Verification and acceptance

- Full local repository suites, linters, pack manifest/hash validators, static evals and composition, fleet guards and YAML lint, with logs in the job validation directory.
- All required GitHub checks green on the final head before squash merge with branch deletion; human approval gates cite Casey's post.
- Tests prove no wake window, class b green merge allowed for the hub agent, core refused, human-only/CODER_FAILED identifier-only queue delivery, role-aware read-only gate lists, injection/untrusted-edit skips and typed-tool restrictions.
- Live hourly scheduled success including off-hours-capable cron; Argo Synced/Healthy; labelled watchdog test reaches the assistant queue; class-b dry evaluation and core refusal. No unrelated real merge for verification.
- Triage the 24 historical human-only flags: audit-close superseded cards, recommend remaining action, no coding-runner relaunch.

## 7. Rollback and evidence

Disable unblock-pass via routines.disabled to stop independent scans; keep legacy jobs until removal evidence exists. Revert a bad fleet pin through a reviewed green PR. Runtime checks and every PR URL/state/merge SHA live in `/Users/carlos/hub-admin-assistant/jobs/loop-24x7-land-20261105/STATUS.md`. Local tests are not runtime evidence.

## 8. Work stack

Existing PRs: an earlier change (plan), #1346 docs, #1345 watchdog; agent-packs #358 escalation, #359 add-only Monday, #362 gated daily removal; an earlier change (policy). Additional enforcement/pin PRs use agent/* branches where needed. Preserve durable MONDAY PROPOSALS index, decision-copy lifecycle, add-before-remove ordering and board-profile checks from the second review.
