# Fleet self-improvement: strategy and product requirements

Current layout (2027-01-01): generic packs live under `packs/` in this repository. Older `agent-packs` and `your-org/packs-repo` citations below are historical unless a sentence states the current path.

<!--
Template: docs/templates/prd-template.md. Strategy and PRD in one document on purpose: the research
below shows that heavy per-improvement ceremony is one of the reasons the legacy loops died. Every
factual claim about the current state carries a source. Planned things are labelled planned. No secret
values, hostnames, digests or tenant business content.
-->

| Field | Value |
|---|---|
| Status | v0.3, merged 2026-10-22 as the program record (from draft `brightwire-ai/axle#794`); D1 to D12 taken 2026-10-18 (section 8.2); P1 and P2 in progress with hub engineering on the Fleet self-improvement board |
| Author | operator seat (Claude Fable 5.1), 2026-10-08, from four read-only research passes (section 3.2) |
| Critic | hub reviewer persona (different model family) once Casey marks the PR ready |
| Plan | folded into section 8 (phases P0 to P3); a separate plan document is deliberately not written until P0 has run |
| Date | 2026-10-08 |
| Cost estimate | dev: about 40 operator-seat hours plus runner spend under USD 150 · run: under USD 60/month (section 9) |

## 1. Problem and goals

Casey's standing requirement (2026-09, `docs/prd/spoke-project-workflow-prd.md` D6 and the operator memory note
`spoke-project-workflow-decisions`): "Recursive self-improvement of the process itself (including project
management) is a requirement; cadence to be proposed (retrospective per project, periodic process review,
skill and template PRs, with metrics such as stall rate, cycle time, cost variance, human interventions)."
Restated for this document: **the platform should get better on its own, and spokes and the hub should
cooperate so that a lesson learned on one spoke improves the whole fleet.**

The legacy platform tried this twice (section 2.1) and Axle has so far rebuilt the same shape (section 2.2):
many places where signals are produced, almost no place where a signal is guaranteed to turn into a merged
change. The research pass over the market (section 2.3) says the systems that work are not engines; they are
small ratchets with four properties: a durable record, a consumer with authority, a verification gate, and a
metric that proves the loop closed.

This document proposes **one record type, four capture points, one weekly distiller, one promotion path and
one scoreboard**, each bolted onto a workflow Axle already runs. No new persona. No meta-governor. No
nightly LLM review of threads.

| Goal | Evidence of success |
|---|---|
| G1 A lesson learned on any spoke can reach every spoke as a signed pack change without the operator seat or Casey touching it, except where policy names a human. | Four consecutive weeks in which at least three merged pack, wiki or guide changes per week carry a `lesson:<id>` trailer, with at most one human approval each (section 10 scoreboard). |
| G2 The same failure stops recurring once a lesson for it has merged. | Repeat rate (a merged lesson's dedupe key reappearing within 30 days) under 10 percent. |
| G3 The loop's own health is a query, not an agent. | The daily digest carries one line of loop counters; a stalled loop shows as zero merges, not as a missing report. |
| G4 The loop cannot bloat, drift or run away. | Caps on proposals per week, lesson expiry, skill retirement by usage, distiller spend under its budget every week, kill switch is one pack cron flag. |
| G5 Tenant data never crosses tenants. | Lessons carry procedures, never facts; redaction and a reviewer checklist item are enforced before any fleet-scope promotion; customer spokes join only after the P3 redaction audit. |

## 2. Current state (verified)

### 2.1 What the legacy platform tried, and why it stalled

Two legacy generations were examined (sources in 3.2). Era 1 (Feb to Mar 2026, one Slack-era gateway) ran
prompt-driven nightly reviews. Era 2 (Jun to Sep 2026, the `gcp-admin` hub) ran a documented "portfolio of
loops": friction digests, live-trace judges, a capability candidate bus, hub diagnostic heals, a work-topology
improvement log, a fleet loop KPI retro and a weekly Meta-Loop Governor that scored the other loops
(`your-org/gcp-admin-docs:docs/self-improvement/overview.md`, `meta-loop-governor.md`).

| Attempt | Outcome | Why (evidence) |
|---|---|---|
| Nightly agent review of identity and workspace files (Era 1) | One logged run; job gone within three weeks | Output was a Slack post; the agent was forbidden to edit the files it reviewed (`openclaw-vm-backup/workspace/AGENTS.md`: "write it down" directive 40 lines above "only Casey may edit AGENTS.md") |
| Self-reminder and follow-up one-shots (about 50 jobs) | Nearly all ended in `cron announce delivery failed` | Delivery plumbing, not judgment, was the failure (`openclaw-vm-backup/cron/jobs.json`) |
| Heartbeat memory consolidation nudge | MEMORY.md last updated 2026-02-22 while daily notes ran to 03-12 | A per-turn nudge with no scheduled consumer |
| OpenClaw update assessment with a HOLD/UPDATE decision matrix | **Worked**: eight runs, three version moves, one correct HOLD | Deterministic trigger, pre-authorised bounded action, verification, nobody had to read anything |
| Per-agent learning loop: agent-written skills in `skills/auto/` | Ungoverned local silo; no graduation ticket ever filed | Hub could not see it by design; Axle later made it obsolete with signed read-only packs (`docs/plan/skill-triage-2026-09-20.md`) |
| `report-skill-bug` to `skill-feedback-triage` cron | Cron failed on environment thrash; replaced because tickets "sat open forever" | Consumer was category-gated and fragile |
| Spoke daily friction digest v2 and weekly persona mini-retro | v1 produced noise; v2's hub rollup consumer was labelled P3 and never built | A digest with no consumer |
| Live-trace quality judges | Report-only; apply flag never set | Allow-list doctrine meant the loop terminated in a human-readable artefact |
| Capability scout lane with pattern-extract adoption | **Worked**: about eight pattern extracts shipped Jul to Aug 2026 | Each had a TDD plan, a board and a critic; only the builders could sustain that ceremony |
| Work-topology improvement log (T8) | Three entries, all on ship day | Mandatory in a doc, consumed by nobody |
| Model discovery, promotion packet, human freeze | **Worked**: real model-matrix changes | One packet-shaped human decision, HOLD default |
| Fleet loop KPI retro and Meta-Loop Governor | Weekly packet plus up to three cards into the already overloaded PM queue; runtime evidence lost with the VM | A meta layer added instead of a consumer; evidence on an ephemeral host |

End state: on 2026-09-19 Casey paused all hub crons (9 of about 100 stayed enabled) and the audit found
"enforcement by convention", four disagreeing skill-pin sources of truth and a shadow hub gateway looping on
an oversized context (operator memory `gcp-hub-audit-2026-09`).

The pattern is unambiguous. The loops that closed had a deterministic trigger, a pre-authorised bounded action
or a single packet-shaped human decision, verification on disk, and no dependence on anyone reading a channel.
The loops that stalled ended in a digest, a card or a dry-run flag; or their delivery plumbing broke; or they
added another judging layer rather than a consumer; or they were exercised only on ship day. "LIVE" was
stamped at ship time and nothing ever measured "last merged change".

### 2.2 What Axle has today

| Area | Today | Source |
|---|---|---|
| Signals produced | Control API audit stream (about 70 event names), telemetry, the deterministic project sweep (12 rules such as `STALLED`, `CODER_FAILED`, `OVER_ESTIMATE`), the requests queue (`support` with categories including `skill-bug` and `agent-feedback`; `skill-promotion`), LiteLLM spend, review events, diagnostics, retro cards at project close, Dreaming rewrites of `MEMORY.md`, Skill Workshop files | `brightwire-ai/axle:services/control-api/src/{sweep,requests,digest,telemetry}.js`; `packs/spoke-base/skills/project-close/SKILL.md` step 3 |
| Signals with no consumer | `agent-feedback` and `skill-bug` requests (no drain cron on the hub; `main` reads the queue only at its own session start); the retro card's "one proposed process change" (no monthly process review exists); the nightly harness-review card (suggestions only by design); Dreaming and Workshop output (read by nobody but the seat; archived "awaiting human review" on carry); sweep findings on spokes (report mode); review kickback reasons (only in the reviewer's working memory) | `packs/hub/pack.yaml` crons; `packs/hub/skills/harness-review/SKILL.md`; `axle:docs/runbooks/hub-agents.md`; `your-org-fleet:hub/values.yaml` sweep modes |
| Loops that do close | Digest to product wiki (17 merges 09-21 to 10-07, lumpy, six stale duplicate PRs open, last two merged by a human); spoke wiki upkeep (same-day on brightwire); sweep to wake in `act` mode on hub boards since 10-03; memory index self-heal (a reliability fix) | `your-org/axle-docs` git log; `axle#738`; operator memory `memory-index-selfheal-2026-10-07` |
| Improvement channels | packs PR in this repository: `packs/*/skills/**`, `packs/*/personas/**`, `packs/*/defaults/**` are class a (reviewer approve plus green checks); `packs/*/pack.yaml` is class b (human). Every shipped skill change therefore needs a human for the version bump, then a signed build, then a pin PR; `pack-pin` is delegated for the canary only | `your-org-fleet:policies/merge-classes.yaml`, `policies/delegation.yaml` |
| Spoke to hub transport | `support` and `skill-promotion` requests (tenant-scoped text); spoke to spoke never; hub personas never read spoke wikis, memory or chat | `packs/spoke-base/skills/{report-skill-bug,spoke-fleet-comms}`; ADR-006 (3) |
| Skill evaluation | `packs/tools/eval-skill.sh` runs per-skill `fixtures/<skill>.eval.yaml` in static mode only (markers present, forbidden strings absent, tools not denied); live mode is a TODO | `packs/tools/eval-skill.sh` |
| Hub autonomy | ADR-006 Stage 1 ("Shadow"), unchanged since 09-21; hub personas cannot merge, build, sign or pin; Casey moved projects back to the operator seat on 09-26 | `axle:docs/operations/fleet-operations-guide.md` Stage line; operator memory `feedback-seat-takes-projects` |
| Reviewer seat | Hub reviewer persona retires 2026-10-16 with no replacement decided | operator memory `model-selection-review-2026-10-08` |
| Richest cross-fleet learning store | The operator seat's memory files on Casey's Mac (feedback rules, incident patterns, rollout gotchas); none of it is a platform surface | `~/.claude/projects/-Users-carlos/memory/*.md` |
| Governance direction | Governance policy PRD renames merge classes to green (spoke reviewer), yellow (hub reviewer), red (human); `docs/plan/**` and `docs/prd/**` already yellow | `axle:docs/prd/governance-policy-prd.md` 4.2 |

### 2.3 What the market and the literature say works (condensed)

Full memos with links are in section 11. The convergent findings, in order of how much evidence backs them:

1. **Improve context, skills and harness, never weights.** Every production system (ACE, Letta, OpenClaw
   Dreaming, Claude Code auto-memory, Dust, Decagon, Self-Harness) edits text and code around a fixed model.
   Weight-level self-training shows rise-then-collapse.
2. **Separate propose from apply; apply is a reviewed diff with cited evidence.** Dust ships one- to two-line
   diffs with the conversations that motivated them; Decagon ships versioned diffs with validation results;
   OpenClaw's Skill Workshop binds decisions to the exact revision reviewed; Devin shows the diff per change.
   GitOps PRs are the natural carrier here.
3. **Admit a rule only if you can replay the failure it fixes.** The best small-scale report (a three-month
   post-mortem loop) cut repeat failures from 38 to 6 percent of failures with: a separate distiller agent, each
   rule citing at least two incidents and shipping a replay, "must fail before, must pass after", a cap of 60
   rules with usage-based retirement. Free-form lessons files were ignored by both humans and the agent.
4. **Candidate to active, with automatic demotion.** Cursor's learned review rules are silently tested before
   promotion and auto-disabled on negative signal; GitHub Copilot Memory expires unused entries after 28 days;
   Dreaming promotes only after recall-count and uniqueness gates.
5. **Selection is the bottleneck, not generation** (EvoPathBench, 2026): loops generate candidates with real
   held-out gains and then select the wrong ones. A fixed hold-out the proposer never sees, and fail-closed on
   any regression, is the cheapest defence. Proxy-metric hacking grows with loop length (26 to 58 percent over
   100 steps in one study), so keep the loop short and the evaluator outside the editable surface.
6. **Human-authored beats agent-authored unless reviewed** (SkillsBench: curated skills +16 points, LLM-written
   +0). Unbounded skill libraries rot; outcome-driven retirement with a bounded active set lifted pass rates
   substantially in one 100-round study.
7. **Named owner per artefact, and a time budget to act.** Dust's own lesson: "without a clear owner and time to
   act, feedback goes nowhere." Google's skills pipeline names an owner per skill and re-runs the whole library
   weekly because skills break when a tool or model changes with no edit.
8. **Separate error fixes from improvement hunting** (Decagon), or improvements never get proposed.
9. **Measure the loop itself**: repeat-failure rate, time from failure to fix, accept/reject/retire counts,
   diff size (stagnation looks like stability), cost per admission.
10. **Runtime caps and a kill switch independent of the agent.** Prompt-stated budgets get dropped during
    rewrites; a documented USD 4,700 overnight retry loop is the standard cautionary tale.

What does not work, with evidence: nightly free-form reflections appended to a growing file; letting the
failing agent write its own lesson; a single visible scalar with no hold-out; utility-only acceptance for
learned skills (harm rose alongside utility in 17 of 21 configurations in one study); unreviewed third-party
skill registries (ClawHub purged about 2,400 skills in Feb 2026); heartbeat or retro output with no owner or
sink; meta-loops that score other loops.

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Did any legacy loop produce merged change, and what did those have in common? | Yes: update assessment, model freeze packets, contract heal, the scout pattern-extract lane. Common shape: deterministic trigger, bounded pre-authorised action or one packet-shaped human decision, verification, no channel reading (section 2.1) | answered |
| Q2 | Where do Axle signals die today? | At the consumer: no drain for feedback requests, no process review, suggestion-only cards, unread Dreaming output (section 2.2) | answered |
| Q3 | Can a skill change ship fleet-wide without a human today? | No: `*/pack.yaml` is class b and customer-spoke pins are human (`merge-classes.yaml`, `delegation.yaml`) | answered; decision D3 |
| Q4 | Does a with/without skill eval exist to gate promotion? | Static only (`packs/tools/eval-skill.sh`); live eval is a TODO needing a scratch gateway and a budget | answered; P2 |
| Q5 | Is there a durable, queryable store for improvement candidates? | No. Legacy used JSONL on the VM (now lost); Axle has the Control API Postgres with an audit stream and a requests table | answered; D1 |
| Q6 | How many human touches does one lesson need end to end today? | Unknown; P0 measures it on one real lesson | open (P0) |

### 3.2 What was read

- `your-org/gcp-admin-docs` (clone at 2026-09-19): `docs/self-improvement/*`, `docs/architecture/learning-loop.md`, `orchestration-patterns.md`, `work-topology.md`, `docs/skills/{capability-self-improvement,scout-report,live-trace-quality}.md`, `docs/runbooks/{hub-diagnostic-nightly,workspace-integrity}.md`, `docs/model-evaluations/*` — the Era 2 design and its own status claims.
- `your-org/openclaw-seed`: `docs/{skill-review-gate,planka-noncoding-loop,planka-pm-protocol,work-topology-improvement-log}.md`, `skills/hub/skill-feedback-triage`, `skills/spoke/spoke-daily-friction`, `skills/shared/report-skill-bug`, `docs/evidence/*.json` — what was seeded and the few committed evidence files.
- `openclaw-vm-backup` (Era 1 gateway state): `workspace/{AGENTS,HEARTBEAT,MEMORY}.md`, `workspace/memory/*.md`, `cron/jobs.json` (77 jobs), `cron/runs/*.jsonl` (112 run logs).
- `brightwire-ai/axle`: ADR-006, ADR-008, ADR-009, `docs/plan/{platform-improvement-backlog,skill-triage-2026-09-20,spoke-to-hub-resolution-plan}.md`, `docs/prd/{spoke-project-workflow,governance-policy}-prd.md`, `docs/runbooks/agent-memory.md`, `services/control-api/src/{sweep,requests,digest,telemetry}.js`, `schema.sql`.
- `packs/`: `hub/pack.yaml` crons, `hub/skills/{harness-review,support-triage,cost-review,wiki-upkeep}`, `spoke-base/skills/{report-skill-bug,project-close,memory-topology,spoke-fleet-comms}`, `tools/eval-skill.sh`.
- `your-org/fleet-repo`: `policies/{merge-classes,delegation}.yaml`, `hub/values.yaml`, `spokes/tenant-d/values.yaml` (Dreaming and Workshop off).
- Operator memory notes: `gcp-hub-audit-2026-09`, `spoke-project-workflow-decisions`, `feedback-spoke-self-sufficiency`, `feedback-seat-takes-projects`, `brightwire-spend-2026-10-01`, `model-selection-review-2026-10-08`, `memory-index-selfheal-2026-10-07`, `tenant-d-hub-tickets-2026-09-30`.
- Market and literature: about 60 primary sources (papers, vendor docs, practitioner posts), listed in section 11.

### 3.3 Exit

`plan_ok` for P0 only. P0 is an experiment (one lesson by hand, counted) plus plumbing that is overdue
regardless of this PRD. P1 to P3 are revised after P0's count is known and Casey's decisions in section 6 are
recorded.

## 4. Users and scenarios

**Spoke persona (any tenant).** A tenant user corrects the main persona ("the Teams message came out as one
paragraph again"). Today the persona apologises and the correction evaporates when the session compacts. With
this PRD the persona files a lesson: redacted symptom, the skill it believes is wrong, a one-line proposed
change. It does not edit anything.

**Spoke reviewer persona.** At project close the retro card's "one proposed process change" becomes a lesson
with scope `tenant` or `fleet`. Tenant-scope lessons that touch the tenant's own overlay are approved by this
persona (green path); fleet-scope lessons go to the hub.

**Hub engineering persona (the distiller, weekly).** Reads open lessons, clusters by dedupe key, and for each
cluster that passed the threshold opens exactly one PR: one skill, persona block, wiki page or guide line,
with the lesson ids, an added eval case that encodes the failure, and a `lesson:<id>` trailer. It never
opens a second PR for a rejected key unless new evidence arrived.

**Hub reviewer persona.** Approves or kicks back the PR against a checklist: cites at least two lessons or one
human-tagged lesson; adds, never removes, eval assertions; contains no tenant names, hosts, ids or business
facts; touches one artefact. Approval on a yellow path lets the control plane merge.

**Casey (hub admin).** Sees one line per day in the digest and a weekly card only when a decision is red:
a pack structure change, a persona tool change, a policy change, or a lesson explicitly tagged
`needs-human`. Decides on cards, not on PRs.

**Operator seat.** Exports its fleet-relevant feedback memories once (section 8, P1) and thereafter files a
lesson whenever it writes one. It runs P0 and the build and sign steps the hub cannot yet run.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | **Lesson record.** A Control API resource `lessons` with: `id`, `tenant` (slug or `hub`), `source` (`correction`, `run_failure`, `sweep`, `review_kickback`, `retro`, `skill_bug`, `operator`), `persona`, `symptom` (redacted, at most 500 characters), `target` (repo path of the artefact believed wrong, or `unknown`), `proposed_change` (at most 1,000 characters), `evidence` (links: card, thread id, PR, audit event ids), `scope` (`tenant`, `fleet`), `dedupe_key`, `status` (`new`, `clustered`, `proposed`, `merged`, `rejected`, `retired`, `expired`), `recurrence`, `spokes_seen`, `created_at`, `last_seen_at`, `proposal_pr`, `decided_by`, `decision_reason`. | must | Schema in `schema.sql`; `POST /api/lessons` (tenant-scoped token writes only its own slug), `GET /api/lessons?status=`, `GET /api/lessons/stats`; audit events `lesson.filed`, `lesson.clustered`, `lesson.proposed`, `lesson.decided`, `lesson.expired`. |
| F2 | **Spoke tool.** A governed tool `lesson_file` on every spoke seat (via the sidecar proxy, like `control_api_request`), with the redaction rule from `docs/runbooks/agent-memory.md` 9.6 (`tools/migrate/lib/redact.py`) applied server-side (tenant names, emails, hostnames, ids stripped; a lesson that still matches the tenant-content regex is stored `scope: tenant` regardless of what the persona asked). Rate cap: three lessons per seat per day. | must | Tool present in the spoke-base pack; a filed lesson from tenant-a-energy appears in `GET /api/lessons` with the redaction applied. |
| F3 | **Deterministic capture (no model).** (a) Sweep findings `STALLED`, `CODER_FAILED`, `OVER_ESTIMATE`, `OVER_CAP`, `STOPPED_NO_REPORT` create or touch a lesson keyed by rule and board template. (b) `review.*` kickback events with a reason tag create or touch a lesson keyed by reason and target path. (c) `support` requests with category `skill-bug` or `agent-feedback` are mirrored to a lesson on creation. | must | Each path has a unit test; a second occurrence increments `recurrence` and `last_seen_at` instead of creating a row. |
| F4 | **Skill-driven capture.** (a) `project-close` step 3 files the retro's "one proposed process change" as a lesson (source `retro`). (b) The spoke `main` persona files a lesson when a human corrects it on a procedure (source `correction`), under the F2 cap, on the spokes named in D5. (c) `report-skill-bug` adds `target` and `proposed_change`. | must | Eval fixtures updated; one real correction on tenant-a-energy produces a lesson within the same turn. |
| F5 | **Distiller (weekly, hub `engineering`, `litellm/default`).** Clusters open lessons by `dedupe_key`; a cluster is eligible when `recurrence >= 2`, or `spokes_seen >= 2`, or a lesson carries the human label `promote`. For each eligible cluster, at most one PR touching one artefact, carrying: the lesson ids, an added case in the artefact's eval fixture that encodes the symptom, a one-line rationale, and the trailer `lesson: <ids>`. Cap: five proposals per run (D4). Rejected keys are never re-proposed without new evidence. Lessons under threshold are left `clustered` and expire per F8. | must | Dry run (draft PRs) for two consecutive weeks before yellow merges; every PR passes the reviewer checklist in F6. |
| F6 | **Reviewer checklist (hub reviewer; spoke reviewer for tenant scope).** Approve only if: the PR cites at least two lessons or one `promote`-labelled lesson; it only adds eval assertions; it touches one artefact; it contains no tenant content; the symptom is reproduced by the added assertion (static mode now, live mode in P2). | must | Checklist is a skill section; CI rejects any lesson PR that removes a line from `fixtures/*.eval.yaml` (evaluator protection, D11). |
| F7 | **Promotion path.** Skills-only and persona-prose-only pack diffs merge on the yellow path (hub reviewer plus green checks); a weekly patch-version bump PR for a pack whose diff since the last release is skills-only is yellow as well (D3); the canary pin is delegated already; customer-spoke pins ride the rollout queue (PRD #740) with the quiet check. A lesson's status becomes `merged` only when the pack pin that carries it is live on the canary. | must | One lesson traced from `filed` to `merged` with the pins visible in `tenants_events`. |
| F8 | **Caps, expiry, retirement.** Lessons with `recurrence 1` expire after 90 days; `rejected` lessons are kept (negative examples). Skills carry `owner` and `last_verified` in frontmatter; once skill-usage telemetry exists (P3), a skill unused for 60 days gets an archive PR, not a deletion. `MEMORY.md` growth stays under OpenClaw Dreaming's existing 25 percent loss cap where Dreaming is on. | must | Expiry job is deterministic; counts appear in `lessons/stats`. |
| F9 | **Scoreboard.** `GET /api/lessons/stats` returns, for the trailing 7 and 28 days: lessons filed by source and tenant, clusters eligible, proposals opened, merged, rejected, expired; median days from `filed` to `merged`; repeat rate; human approvals per merged lesson; distiller spend. The daily digest prints one line from it. A hub Pulse dataset renders it. | must | Digest line present; a week with zero merges shows `merged: 0`. |
| F10 | **Operator memory export.** The operator seat's fleet-relevant feedback notes (formatting rules, rollout gotchas, incident patterns) are filed as `operator` lessons with `promote`, once, so the distiller turns them into guide and skill PRs. | should | At least ten operator lessons filed in P1; their PRs counted on the scoreboard. |
| N1 | **No new persona, no meta-loop.** The loop's health is F9. A stalled distiller is visible as zero proposals. | must | Pack diff adds one cron and tool edits only. |
| N2 | **Supervision outside the model.** Capture (F3), expiry (F8), stats (F9) and the proposal cap are code, not prompts. The distiller runs under its own LiteLLM key with a weekly cap (D4); exceeding it skips the run and logs `lesson.distiller.skipped`. | must | Budget visible in `fleet_spend`. |
| N3 | **Kill switch.** `pack.yaml` cron `hub-lesson-distiller.enabled: false` stops proposals; `lessons.capture.enabled: false` in hub values stops F3. Both are one-line fleet PRs. | must | Tested once on the canary. |
| N4 | **Tenant isolation.** Hub personas read lessons, never spoke chat, wiki or memory. Fleet-scope lessons carry procedures only; the F2 server-side redaction and the F6 checklist both apply. Spoke to spoke stays never: the hub is the only relay. | must | Redaction unit tests; a tenant-content regex hit forces `scope: tenant`. |
| N5 | **Evidence is durable.** Lessons, decisions and stats live in the Control API database and in git trailers, never on a gateway PVC or a VM. | must | Backup of the Control API database already covers it. |
| X1 | out of scope: weight tuning, fine-tuning, training. | | |
| X2 | out of scope: nightly LLM review of conversations or threads; LLM-as-judge over transcripts (may be revisited in P3 behind a sampled, budgeted judge if F9 shows the capture points miss failures). | | |
| X3 | out of scope: agent-written skills applied on spoke disks (Skill Workshop stays off on customer spokes; elsewhere its output is at most a lesson, never a pack change without a PR). | | |
| X4 | out of scope: installing public ClawHub skills. Pattern-extract only, as before. | | |
| X5 | out of scope: a monthly "process review" meeting or packet. Process lessons (source `retro`, `sweep`) flow through the same distiller with target = workflow skill or template. | | |

## 6. Decisions for Casey

| # | Decision | Recommended | Alternatives rejected and why |
|---|---|---|---|
| D1 | Where lessons live | A Control API resource (F1), readable through the Axle MCP and the sidecar | Planka cards (no dedupe, no counters, the legacy PM queue swallowed them); files in a repo (no tenant scoping, no rate cap); Mattermost threads (no consumer) |
| D2 | Promotion threshold | `recurrence >= 2` or `spokes_seen >= 2` or human label `promote` | Promote on first sight (the legacy friction v1 noise); require three (too slow for a seven-spoke fleet; raise later if F9 shows churn) |
| D3 | Merge colour for skills-only pack releases | Skill and persona prose PRs: yellow (already class a). New: a patch-version `pack.yaml` bump whose diff since the last release is skills-only is yellow; pack structure, tools, personas' tool lists stay red. Customer pins stay on the rollout queue with the quiet check | Keep `pack.yaml` red (then every lesson needs Casey, which is the legacy failure); make all pins green (no soak, no quiet check) |
| D4 | Distiller seat, model, cap, budget | Hub `engineering`, `litellm/default`, five proposals per weekly run, USD 10 per week on its own key | A new persona (N1); daily runs (changes become unmeasurable; batch slower than detection) |
| D5 | Where correction capture (F4b) starts | tenant-a-energy and brightwire in P1; tenant-d and tenant-c after the P3 redaction audit; tenant-b, tenant-f, tenant-e with the fleet default once P3 passes | All spokes at once (tenant data risk before the audit) |
| D6 | Dreaming and Skill Workshop stance | Unchanged: off on customer spokes; where on, output is never read into the loop in P1 to P2. Revisit in P3 only if F9 shows the capture points miss what Dreaming catches | Ingest Dreaming diffs now (unread today, cost unmeasured, brightwire's run fails nightly) |
| D7 | Expiry and retirement | Lessons: 90 days at recurrence 1. Skills: archive PR after 60 days unused once usage telemetry exists; never delete | Never expire (the 900-line lessons file nobody reads); delete (irreversible) |
| D8 | Operator memory export | Approve the one-time export (F10) as `operator` lessons with `promote` | Keep the knowledge on the Mac (today's state: not a platform surface) |
| D9 | Metric of record and target | G1 and G2: three loop-attributed merges per week for four weeks with at most one human approval each, repeat rate under 10 percent | "LIVE" status in a doc (legacy) |
| D10 | No meta-governor | The loop's health is F9; a stalled loop is a digest line reading zero | A weekly governor that scores loops (legacy 2.11; evidence lost with the VM) |
| D11 | Evaluator protection | Lesson PRs may add but never remove eval assertions; removals are red | Trust the reviewer alone (selection is the weak link per the literature) |
| D12 | Reviewer dependency | Name the hub reviewer persona's replacement before P2 (the yellow path needs one); until then the operator seat approves lesson PRs attended | Run P2 without a reviewer (the control plane would have no approval of record) |

## 7. Risks and guardrails

| Risk | Guardrail |
|---|---|
| Noise: capture floods the distiller | F2 per-seat cap, F3 dedupe, D2 threshold, F5 proposal cap, F8 expiry |
| Wrong lessons promoted (over-specific, defensive, or patches for ambiguous task specs) | Distiller is a different persona than the one that failed; two-incident rule; reviewer checklist; added eval case must encode the symptom; rejected keys never resurface |
| Tenant data leaks into fleet packs | Server-side redaction (F2), `scope: tenant` forced on regex hit, reviewer checklist item, customer spokes join last (D5) |
| Evaluator drift or tampering | D11 (assertion removals red); fixtures live outside the artefacts the distiller edits; static eval in CI already blocks pack builds on failure |
| Skill library rot | Owner and `last_verified` per skill; weekly static eval of the whole pack already runs in CI; usage-based archive PRs in P3 |
| Cost runaway | Distiller key cap (D4); capture and stats are zero-LLM; correction capture is a few hundred tokens per lesson; kill switches (N3) |
| Rollout disruption | Pins ride the rollout queue (PRD #740); no pins mid-turn (operator memory `feedback-no-pins-mid-turn`); canary soak before fleet |
| The loop reports health while merging nothing | F9 counts merges and diff size; the digest line is generated from the database, not from a persona |
| Hub reviewer gone 2026-10-16 | D12 |
| Rebuilding the legacy ceremony | One PR per lesson, one artefact per PR, no TDD plan per lesson; the PRD plus P0 count are the whole planning overhead |

## 8. Rollout and verification

Casey's rule: restate the acceptance criterion and pick the smallest reversible test first. The criterion is G1.
The smallest test is one real lesson run through the existing tools by hand, counted.

| Phase | What | Proves | Approver |
|---|---|---|---|
| **P0 (week of 10-13)** | (a) Pick one recurring, already-known fleet lesson (candidate: the Teams line-break formatting rule, or the "seats lost `control_api_request`" incident) and run it end to end with today's tools: `support` request on tenant-a-energy, hub engineering opens a skills-only PR with an added fixture case, reviewer approves, patch bump, canary pin, fleet pins. Count human touches, elapsed time, spend. (b) Land the overdue plumbing that this PRD needs regardless: a hub `support-triage` drain cron (the O1 gap in `docs/status/2026-09-30-hub-rebuild.md`), the `lessons` table and routes (F1), `lessons/stats` and the digest line (F9). (c) Record D1 to D12 on the Planka card. | Q6 answered; baseline counters are zero and visible | Casey on the card; operator seat ships |
| **P1 (weeks 2 to 3)** | F3 deterministic capture; F4 skill edits (project-close, report-skill-bug, `main` correction capture on tenant-a-energy and brightwire); F2 spoke tool; F10 operator export; F5 distiller in dry-run (draft PRs only) for two runs. | Lessons flow; proposals are sensible; reviewer checklist catches junk | Reviewer approves pack PRs (yellow); Casey approves the pack bump (red until D3) |
| **P2 (weeks 4 to 6)** | D3 applied in `merge-classes.yaml` and the governance file; distiller live (yellow merges); canary soak rule (a lesson is `merged` only once live on tenant-a-energy with no new lesson on the same key for seven days); live eval mode for `eval-skill.sh` on the canary gateway with a small budget, used only for lesson PRs; D11 CI guard. | G1 counters move with at most one human approval per merge | Reviewer (yellow); Casey only for red |
| **P3 (weeks 7 to 10)** | Skill-usage telemetry and the 60-day archive PR (F8); Pulse dataset for F9; redaction audit of 50 sampled lessons; correction capture on tenant-d and tenant-c; process lessons from sweep stats; decide whether a sampled, budgeted transcript judge is worth adding (X2). | G2 repeat rate; G5 audit clean | Casey on the audit; otherwise yellow |
| **Exit** | Four consecutive weeks meeting D9, spend within D4, zero tenant-content findings in the audit. Then the Stage line in the fleet operations guide advances for this path and the PRD moves to `approved`. | | Casey |

### 8.1 P0 results (2026-10-08)

P0a ran on a real lesson the same afternoon the PRD was written: support request 1599ec24 (brightwire,
skill-bug: the google-drive skill lacked the "team deliverables default to company-wide access" doctrine),
with request c8ad7401 (fireflies `from1Date`) as a control. Timer started 18:23Z when sonya-support was briefed.

| Step | Who | Elapsed | Outcome |
|---|---|---|---|
| Verify both claims against the real pack files, open one runner PR (one skill section, one eval case, `lesson:` trailer), recommend reject for the control with evidence | sonya-support | 5 min | Done without a human (agent-packs #208) |
| Review | hub reviewer persona | 1 min | CHANGES_REQUESTED: wanted a `Changed on` entry |
| Regenerate `pack.yaml` `files:` hashes and bump the version (CI failed on the stale manifest) | operator | touch 1 | The runner cannot run `packs/tools/build-pack.sh` or edit `pack.yaml` |
| Add the `Changed on` entry the reviewer asked for | operator | touch 2 | Nothing wakes the author on a kickback; the reviewer never re-reviews after the head moves (`reviews.requestManual` returns the existing row) |
| Close the requests | sonya-support | refused | `support` is not delegable (approve 409, auto-parked needs-human); `/reject` needs the hub token; `/needs-human` 403 because her token predates `requests:triage` (8 scopes missing) |
| Re-mint her token | hub `main` | refused | The `control_api_request` tool policy refuses `/api/tokens` before the call leaves the pod; the delegated minting path is unreachable |
| Merge #208 (class b `pack.yaml`) | human | touch 3 | agent-packs auto-merge covers `**` on a reviewer approve, but a stale CHANGES_REQUESTED blocks it; the operator seat is refused self-approval and admin merge |
| Re-mint the token, reject the control request | human | touches 4, 5 | Permission grant and hub-token decision; the operator session had no decision tools |
| Build, sign, canary pin, customer pins | operator | after touch 3 | Standard release path; customer pins through the rollout queue with the quiet check. Casey merged #208 at 04:27Z on 2026-10-09; the spoke-base 0.4.31 image alone changes nothing on a spoke (tenant packs bake it in), so tenant-a-energy 0.3.7 and tenant-example 0.1.45 were rebuilt (agent-packs #213) and pinned |

Count: 2 operator touches done, 3 human touches, 1 of them a one-off repair (the token), 2 structural to the
red path (merge, decision). Time from filed to merged change: blocked on touch 3 at the time of writing.
Zero human touches were needed for the parts the PRD designs around (verification, the PR, the review).

P0b landed the same day: the `lessons` resource (control-api dev-e05581b), the mirror of
skill-bug and agent-feedback requests into lessons, the stats route and digest line, and the
hub-support-triage drain cron (agent-packs #209, hub pack 0.3.17; the queue had no drain at all).

What P0 changes in the plan (folded into P1 and P2 below):

- **P1a Manifest regeneration without a human.** A runner op (`regen-pack-manifest`) or a CI job that commits the `files:` section on runner branches; until then every skill PR is red by construction. Also the patch-version bump as part of the same op (D3). Found on 2026-10-09 while shipping: spokes pin tenant packs, and a tenant pack bakes spoke-base in at compose time, so one spoke-base skill fix costs one tenant pack bump, build and pin per spoke (agent-packs #213 for the canary and brightwire). P1a therefore also bumps and rebuilds every tenant pack that extends the changed base, or P2 moves spokes to pin spoke-base plus a thin overlay.
- **P1b Reviews for every PR.** Wire `reviews.sweepOpenPulls` (today dead code calling a GitHub method that does not exist) so operator-opened PRs get a review row, and re-request a review when a reviewed PR's head moves; give the hub `main` persona `reviews:write` or let the sweep do it.
- **P1c Kickbacks wake the author.** A `review.changes_requested` event on a runner PR wakes the persona whose runner opened it (sessions_send with the review id), capped at two rounds.
- **P1d Support decisions inside the support persona.** `support` requests become delegable for reject and needs-human by the `support` role (`requests:triage`), and the hub-admin decision tools are advertised in every hub-admin MCP session, not only at first connect.
- **P1e Scope drift is a lesson.** A deterministic check (role scopes in `scopes.js` versus the scopes on the live token, from the `token.minted` audit event) files a `sweep`-source lesson per stale persona token; the delegated minting path is made reachable from `main` (tool policy allows `/api/tokens` for the admin persona) so the fix is a hub action.
- **P0a closes** when spoke-base 0.4.31 is live on the canary and lesson 1599ec24 is marked merged; the filed-to-merged time is written here then.

### 8.2 First results (2026-10-18)

Decisions D1 to D12 were taken as recommended on 2026-10-18 (D3 waits for the P2 merge-classes change; D12 is moot
while the hub reviewer persona is active). P1 state on that date:

| Live | Evidence |
|---|---|
| `lessons` resource, support-request mirror, digest line (P0b) | an earlier change |
| Drain cron `hub-support-triage` every three hours on the support seat | agent-packs #209, hub pack 0.3.21, an earlier change |
| Support seat token with the current role | re-minted 2026-10-17 |
| Sweep capture (F3a) and review-kickback capture (F3b) | an earlier change |
| Review sweep with head-move re-request (P1b) | an earlier change and #693 reviewed within two minutes of the pin |
| Recurrence counts occurrences, not hourly ticks | an earlier change |
| Runner coder turn limit 40 to 120 (P1a, first item) | an earlier change |

Scoreboard after the first night (`GET /api/lessons/stats`, 2 days): filed 10 (sweep 8, skill_bug 1, review_kickback 1),
open 11, merged 0. The brightwire main persona re-filed the P0a doctrine as a lesson with a target path on its own,
which is the capture behaviour F4 is meant to make routine.

Two findings change the next slices. First, the drain cron runs but cannot decide: `support` is not delegable, so every
request lands `needs-human` (26 such requests on 2026-10-18, 18 of them from one spoke); P1d is therefore the next
Control API change, and the runner brief for it must name files and tests, since four persona-authored runner briefs
died on the 40-turn envelope before P1a's first fix. Second, the hub runner's failures were opaque (one stdout line
in the pod log), so P1a keeps the "coder stdout tail into the runner error" item.

**Evening of 2026-10-18 (P1 nearly complete).** Live by 18:15Z, all through the review-sweep -> reviewer -> auto-merge
path with no human merge: P1d (an earlier change: the support role rejects `support` requests with a note), F2 (agent-packs #234:
spoke tool `lesson_file`), F6 (agent-packs #232: critical-review 1.2.0 "Lesson PRs" checklist), F5 (agent-packs #235: hub
skill `lesson-distiller` + weekly cron `hub-lesson-distiller`, Monday 08:45 UTC, dry run, hub pack 0.3.22), the D5 tenant
rebuilds (agent-packs #236: tenant-a-energy 0.3.9, brightwire 0.1.48 on spoke-base 0.4.40). P1c (an earlier change,
kickbacks wake the briefing persona, two rounds) and P1e (scope drift files a `sweep` lesson) are reviewed and
queued. Scoreboard (`stats`, 3 days): filed 31 (operator 14, sweep 9, review_kickback 7, skill_bug 1), open 26 new +
6 clustered, proposed 0 until the first distiller run.

The loop found two of its own defects today, both captured as `review_kickback` lessons before anyone read a channel:
the reviewer applied the product-wiki prompt to any routine PR under an auto-merge policy, and review rows
for runner PRs never stored the head sha, so a runner PR was never re-reviewed after a kickback. Within one
poll of the second fix going live, the two stalled pack PRs were re-requested, approved in code mode and merged.

Human touches on the day's eight PRs, for the P2 count: zero merges; the operator seat still (1) regenerated `files:`
hashes and bumped pack versions three times (P1a's open item), (2) rescued one persona brief whose content was lost
to the 8 KiB runner-body cap by re-briefing with a spec-only brief (a persona brief must give the spec and the model
files, not verbatim content), (3) resolved one merge conflict between two spoke-base PRs, (4) rewrote one PR body whose
process note contradicted the release commit (the reviewer kicked it back correctly), and (5) reviewed the two
Control API runner PRs as the class-b human of record. A spoke-side probe of `lesson_file` through `hub_conversation`
was refused (`identity_not_ready`: neither D5 spoke declares `hubAgentIdentity`), so the tool's first real use is its
acceptance.

**Night of 2026-10-18 (P1 closed except one pin).** F4 live on the D5 spokes (agent-packs #237; the tenant-a
main persona's bootstrap budget of 8000 characters forced the corrections rule down to 400 characters, and that persona
is now at 7983, so any further addition there removes text first). P1a: runner coder turns 120; manifest
regeneration on runner branches (agent-packs #239 script + #238 workflow; first acceptance is Monday's distiller PRs);
stdout tail in runner errors. P1c and P1e live (#885). The first scope-drift tick
filed eight lessons: every hub persona token except the one re-minted on 10-17 lags its role (pulse by 14 scopes, main
by 7, the reviewer by 6), which is the P0a finding at fleet scale and the first lesson batch that needs a permission
grant rather than a PR; it waits for Casey's approval to re-mint.

Platform limits the day surfaced, each now on the P1a card: the runner path policy for axle did not include the runner's
own service (an earlier change admits it); a GitHub App token cannot create workflow files, so runner-authored CI changes need
a seat PR; agent-packs has no branch protection, so GitHub auto-merge cannot be queued there and the Control API's
approve-then-merge path is the only automatic one; two of three runner dispatches into services/runner died on the
coder envelope even with surgical briefs, because the runner test harness is slow enough that repeated full-suite runs
burn the clock; a persona-authored brief that carries file contents does not fit the 8 KiB runner body, so briefs
carry the spec and the model files.

Rollback at every phase is a one-line pack or fleet PR (N3). Nothing in P0 to P2 changes a customer spoke's
persona behaviour except the correction-capture directive, which is scoped by D5.

### 8.3 P2 plan (2026-10-19)

Finding that shapes P2: `policies/merge-classes.yaml` gates only the hub agents' explicit merge tool
(`services/control-api/src/repomerge.js`: class a merges on a hub-reviewer approval, b and core need a reserved human);
the review auto-merge path (`reviews.autoMerge`) never consults it, and the fleet sets agent-packs to `paths: ["**"]`.
That finding is about the packs repository. It is not this repository. Hub agents (the hub's GitHub App and the hub reviewer)
do not merge that repository to `main`. `REVIEW_AUTO_MERGE` (`controlApi.reviewer.autoMerge`) does not list it.
Until a main ruleset exists, the owner merges green and yellow pull requests on this repository. The maintainer bot may merge a red pull request on this repository through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. Hub agents do not merge this repository. After the ruleset exists, merges follow
merge classes through the ruleset, with no bypass for the hub's GitHub App.
So every pack PR, including a `pack.yaml` bump, already merges on the hub reviewer's approval plus green checks: the
yellow path D3 asks for is the live behaviour, and what is missing is the policy saying so (which also lets a hub agent
merge a reviewer-approved pack release itself) and the guards that keep structural pack changes off that path.
P2 therefore makes the policy truthful, adds two deterministic guards, closes the `merged` transition, and only then
turns the distiller from drafts to ready PRs.

| Card | Scope | Owner | Colour |
|---|---|---|---|
| P2a | D3 in policy: `policies/merge-classes.yaml` lists `*/pack.yaml`, `departments/*/pack.yaml` and `tenants/*/pack.yaml` as class a (yellow) with the D3 rule in a comment; plugins, tools and `agents.local.json5` stay b; the governance file references the same list. `policies/**` is core, so Casey is the approval of record. | operator seat (PR), Casey (merge) | red |
| P2b | Structural guard: the Control API's auto-merge for packs in this repository refuses (review posted as `comment`, PR waits for a human) when a `pack.yaml` diff changes any top-level key other than `version`, `files` and `skills`, or when a diff touches `packs/*/plugins/**`, `packs/*/tools/**` or `packs/*/defaults/agents.local.json5*`. Deterministic, tested, with the refusal reason in the review body. | engineering | yellow (control-api, class b: operator seat reviews) |
| P2c | Canary soak and the `merged` transition: on the sweeper tick, a lesson in `proposed` whose `proposalPr` merged becomes `merged` once a pack pin carrying that PR's pack version is live on tenant-a-energy (`tenants_events`) and no lesson with the same dedupe key was filed in the seven days since; `stats` counts it. Lessons whose condition clears (scope drift, sweep rules) are decided `retired` with the reason on the first clean tick. | engineering | yellow |
| P2d | D11 CI guard for packs in this repository: a PR that removes a line from any `packs/*/fixtures/*.eval.yaml` fails the `ci` workflow unless it carries the label `fixture-removal-approved` (red by construction); lesson PRs (`lesson:` trailer) may only add. Workflow file, so a seat PR. | operator seat | core (.github) |
| P2e | Distiller live: after two dry runs (2026-10-20, 2026-10-27) with sane proposals, the `lesson-distiller` skill and cron message switch from `draft: true` to ready PRs; cap 5 stays; `stats` must show `proposed` and `merged` moving in the first live week. Gated on P2a to P2d. | engineering | yellow |
| P2f | Live eval mode for `packs/tools/eval-skill.sh`: a `--live` mode that sends each fixture prompt to the canary gateway with a small per-run budget and checks `responseMarkers`; used only for lesson PRs ("must fail before, pass after" where the symptom is reproducible). | engineering | yellow |
| P2g | Kill switches tested once on the canary: the cron flag (`hub/pack.yaml` cron `necessity`/disable) and the fleet values flag for correction capture on a D5 spoke; both recorded on the card with the audit rows. | engineering | yellow |
| P2h | F4b: move the corrections rule out of the two D5 mains' AGENTS.md into a spoke-base skill (`lesson-capture`) with a one-line pointer in AGENTS.md, so the tenant-a main persona drops from 7983 to under 7600 of its 8000-character bootstrap budget and the rule is shared, not copied. | engineering | yellow |

Order: P2a and P2d first (policy and guard, both human-merged), P2b and P2c in parallel, then P2e after the second dry
run, P2f and P2g in the third week, P2h whenever a runner is free. Exit stays D9: four consecutive weeks of at least
three loop-attributed merges with at most one human approval each.

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | about 40 operator-seat hours over P0 to P2 (Control API resource, sidecar tool, three skill edits, one cron, one CI guard, merge-class change); runner and persona spend under USD 150 | Comparable to the hub tickets P0 (`docs/plan/control-api-provision-plan.md`) and the harness-review cron | 1.5 x |
| Run cost | Distiller USD 10 per week; correction capture under USD 5 per month per spoke; live eval under USD 20 per month; capture, expiry and stats are zero-LLM | D4; a lesson is a few hundred tokens on `litellm/default` | USD 60 per month |
| Cost avoided | Operator-seat time now spent carrying lessons between spokes by hand (the Teams formatting rule took three sessions across three spokes); repeat incidents such as the week brightwire seats could not file tickets | operator memory `teams-formatting-2026-10-08`, `spoke-hub-tickets-seat-coverage-2026-10-07` | |

## 10. Open questions for a human

Only D3, D5, D8 and D12 block work beyond P0; the rest can be taken as recommended and revisited at the P2
soak note. All twelve are on the Planka card so they can be decided in one sitting.

## 11. Sources

Platform and legacy (read in full or in the parts named):
- `your-org/gcp-admin-docs:docs/self-improvement/{overview,meta-loop-governor,blog-brief}.md` — the Era 2 portfolio-of-loops design, its "no god-auditor" doctrine and LIVE claims.
- `your-org/gcp-admin-docs:docs/architecture/learning-loop.md` — per-agent auto-skills, memory nudges, recall consolidation (propose-only).
- `your-org/gcp-admin-docs:docs/skills/{capability-self-improvement,scout-report,live-trace-quality}.md` — candidate bus, the one lane that shipped, the report-only judges.
- `your-org/openclaw-seed:docs/{skill-review-gate,work-topology-improvement-log}.md`, `skills/spoke/spoke-daily-friction/SKILL.md`, `skills/hub/skill-feedback-triage/SKILL.md` — review gate never enforced, T8 log with three entries, friction v1 to v2, the triage cron that failed.
- `openclaw-vm-backup/{workspace/AGENTS.md,workspace/MEMORY.md,cron/jobs.json,cron/runs/*}` — Era 1 nightly review, delivery failures, the update assessment that worked.
- `brightwire-ai/axle:docs/plan/{platform-improvement-backlog,skill-triage-2026-09-20,spoke-to-hub-resolution-plan}.md` — what Axle carried, what it declared obsolete, the unbuilt tickets resource.
- `brightwire-ai/axle:docs/prd/{spoke-project-workflow,governance-policy}-prd.md`, ADR-006, ADR-008, ADR-009 — operating model, merge colours, capability ladder.
- `brightwire-ai/axle:services/control-api/src/{sweep,requests,digest}.js`, `schema.sql` — sweep rules, request kinds, digest window.
- `packs/hub/pack.yaml`, `packs/hub/skills/{harness-review,support-triage}`, `packs/spoke-base/skills/{project-close,report-skill-bug}`, `packs/tools/eval-skill.sh` — crons, suggestion-only review, retro card, static eval.
- `your-org/fleet-repo:policies/{merge-classes,delegation}.yaml`, `hub/values.yaml`, `spokes/tenant-d/values.yaml` — classes, delegation, sweep modes, Dreaming off.

Market and literature (primary where available):
- Agentic Context Engineering, arXiv 2510.04618 (delta playbooks; brevity bias and context collapse).
- GEPA, arXiv 2507.19457; Decagon "Optimizing GEPA for production" (20 to 100 examples, hold-out per candidate).
- Darwin Gödel Machine, arXiv 2505.22954; Self-Harness, arXiv 2606.09498 (mine failures, minimal delta, regression tests); AlphaEvolve, arXiv 2506.13131 (staged validation).
- Surveys: arXiv 2507.21046, 2608.03392, 2607.13104; safety of self-evolving agents (SAVER), arXiv 2610.00093.
- Karpathy autoresearch (github.com/karpathy/autoresearch) and the unmerged Shopify Liquid PR (overfit).
- Letta sleep-time compute, arXiv 2504.13171; OpenClaw Dreaming (docs.openclaw.ai/concepts/dreaming) and memory-wiki plugin; OpenClaw Skill Workshop (docs.openclaw.ai/tools/skills); custodian skills.
- Accumulated behavioural rules from review comments, arXiv 2607.13091.
- Anthropic skill-creator eval loop (anthropics/skills) and "Demystifying evals for AI agents" (Jan 2026).
- Dust "The continuous improvement loop" (Apr 2026); yureki_lab post-mortem loop (DEV, Oct 2026); Adaline "Operating loop" (May 2026); Atlan on-call agent admission filter.
- Cursor Bugbot learned rules (Apr 2026); GitHub Copilot Memory (28-day expiry); Devin plugins and per-change approval (Sep 2026); Kiro Crew inactive candidate skills (Sep 2026); Codex memories.
- Decagon Autopilot and "Autopilot in production" (two tracks; 85 percent of accepted changes still in effect at 30 days); Sierra release governance; Intercom Fin Suggestions.
- Google "How we build, test and scale agent skills" (Aug 2026): owners, eval suites per skill, weekly regression.
- Reward hacking in self-improving code agents (ICLR 2026 RSI workshop); SkillMisevo, arXiv 2608.12851; EvoPathBench, arXiv 2609.24663; library drift, arXiv 2605.19576; SkillsBench curated vs LLM-written skills.
- ClawHub security audits (docs.openclaw.ai/clawhub/security-audits); Unit 42 on OpenClaw supply chain (2026).

## 12. Changelog

- 2026-10-08 — v0.1 draft from the four research passes; decisions D1 to D12 open for Casey.
- 2026-10-08 — v0.2: section 8.1 P0 results (one lesson by hand, counted) and the five P1 items they add; P0b shipped (agent-packs #209).
- 2026-10-18 — v0.3: section 8.2 first results; D1-D12 taken; F3, P1b, P1a (turn limit) live.
- 2026-10-18 — v0.3.1: section 8.2 evening addendum; P1d, F2, F5, F6 live with zero human merges; reviewer defects an earlier change/#883 found by the loop; P1c/P1e queued.
- 2026-10-18 — v0.3.2: section 8.2 night addendum; F4, P1a, P1c, P1e live; first scope-drift lessons; platform limits found by runner dispatches.
- 2026-10-19 — v0.4: section 8.3 P2 plan (P2a to P2h); merge-classes finding (module unused, agent-packs already on the yellow path).
