# Software Factory (SF) module: product requirements

<!--
Template: docs/templates/prd-template.md. A PRD says what and why. The implementation plan is written after this PRD is accepted.
Every factual claim about the current state carries a source. Planned things are labelled planned. No secret values, hostnames,
addresses, bucket or project names, digests, or tenant business content.
-->

| Field | Value |
|---|---|
| Status | v0.5, accepted as the basis to build by Casey on 2026-12-04. Every question of section 10.1 is decided: question 19a on 2026-12-04 (section 10.2), and the others on 2026-12-07, each at its recommended pick (section 10.3). Earlier, v0.2 was approved on 2026-12-03 and merged as brightwire-ai/axle#1618, and v0.3 corrected facts in place and proposed plan changes in sections 8.1 and 10.1, merged as brightwire-ai/axle#1626, and v0.4 recorded the decisions of 2026-12-04, merged as brightwire-ai/axle#1650 |
| Author | Hub-admin assistant, for Casey (2026-12-03: "proceed with prd. how could we include best practices from [Beads] as well?") |
| Critic | Claude Code hub-admin seat, a different session from the author (v0.2 reviewed 2026-12-03; findings in section 2.3). The reviewer persona reviewed v0.3 (brightwire-ai/axle#1626) on 2026-12-03 and posted an approve with no findings on hub Planka card `1922109433505121327`. Its review on the pull request itself, on 2026-12-04, has the state commented: it lists no defect and says the change needs the platform owner's decision. It did not check the fleet values independently |
| Plan | [Software Factory and spoke build lane plan](../plan/software-factory-and-build-lane-plan.md), one joint plan with the companion PRD (decision 25), with its [units file](../plan/software-factory-and-build-lane-units.json) |
| Card | Hub Planka `1922062443727554555` (SF-PRD). Phase cards SF-P1 to SF-P7 in section 8 |
| Parent | [Secure software factory PRD](secure-software-factory-prd.md) (SSF), itself draft v0.4 awaiting acceptance (v0.3). SF builds on its flags and does not change them. (v0.4) SF may start before the SSF PRD is formally accepted and closed (decision 22) |
| Companion | [Spoke build lane PRD](spoke-build-lane-prd.md), which owns software that spoke agents build for end users |
| Date | 2026-12-03 |
| Cost estimate | this document: one docs pull request. Phases 1 to 7: about USD 350 of runner spend, cap USD 525 (planning figure, not measured; section 9). Run cost: about USD 0 to 150 a month, almost all of it the eval gate (section 9). The figures measured for v0.3 are higher (section 9). The estimate counts runner spend only. If seat spend stays about four times runner spend, the total is about USD 1,750 of model spend; that is an inference, and the plan re-bases it. The changes asked for first add about USD 80, and phase R is not estimated |

## 1. Problem and goals

SSF made the coding path safe to run: policy fails closed, a draft is always a draft, a child cannot widen its parent, the brief is data, egress and spend are capped, and every run has an append-only record. SSF answers "can this run hurt us". It does not answer "did this run actually work, and did the change make the factory better or worse".

Casey's workbook (four sheets: a testing lifecycle, the pstack factory guide, a local-versus-CI gate map, and a framework stack) describes that second half. SF is the module that adds it to the hub, in the same style as SSF: opt-in flags, off by default, one control per pull request, rollback by setting the flag false.

Scope (v0.3). This PRD covers the hub's own coding path: runs on platform repositories. The platform owner's wider goal, stated on 2026-12-03, is "a framework so that when spoke agents want to build custom web applications or other software for the end users, they have a common framework that leads to great outcomes at efficient token usage". The [Spoke build lane PRD](spoke-build-lane-prd.md) owns that goal. If questions 14a, 19a and 19b are accepted, this PRD supplies three things to it: the usage read-back (phase R), the run ledger (R1, reshaped as section 8.1 proposes) and the eval harness (R2). (v0.4) Question 19a is decided: yes (decision 23). Questions 14a and 19b are still open.

| Goal | Evidence of success |
|---|---|
| G1 A run's "done" is proved, not claimed | Every coding run on the hub has an evidence record whose VERIFY predicates were checked by the runner or control-api. A ready PR with no evidence is flagged |
| G2 A change to the factory cannot silently make it worse | A change to a pack, skill, rule, or model parameter runs a blind baseline-versus-candidate comparison, and a regression is flagged before merge |
| G3 The agents that review and verify follow written playbooks | The `software-factory` pack ships repro-first, runtime-verify, interrogate, and blast-radius playbooks, and the reviewer rubric names them. (v0.5, decision 42) The coder's playbook text ships in the runner-composed brief and the target repository's instruction file; the pack carries the reviewer rubric only |
| G4 Production tells the factory what broke, without gateways running gates | Opted-in gateways emit exception, release, flag, and golden-signal events. The hub dedupes them and uses them for canary decisions. (v0.5, decision 35) Narrowed: there is no gateway emitter, and the hub uses the signals it already holds: release state, restarts and rollout snags |
| G5 A card says what "done" means before work starts | A card can carry a contract of predicates and invariants. The reviewer checks the diff against it. (v0.5, decision 33) Deferred for hub work: VERIFY lines carry the contract |
| G6 The graph decides what is ready | Dependencies on cards produce a ready list, a dead runner's claim is reclaimed, and hot paths have one writer at a time. (v0.5) Edges stay in `card-state.v1` (decision 31); the frontier, overlap and lease work moves to the work-topology plan (decision 32); one writer rests on up-to-date branch protection, with no merge slot (decision 34); the runner heartbeat ships now (decision 44) |
| G7 Cost does not rise faster than quality | Every model-using gate has its own cap and starts report-only. Deterministic checks come before model checks |

Non-goals:

- Putting test gates or framework orchestration inside every OpenClaw gateway. (v0.3: the reason v0.2 gave, "Most spokes do not write code", was wrong about capability. The spoke template gives a gateway an engineering seat for coding runners, and ADR-008 expects spokes to build for their own users. That work is the companion PRD's subject.)
- Replacing Planka, the control-api runner path, GitHub Actions, or the SSF flags.
- Adopting all seven frameworks in the workbook. This PRD adopts patterns and skips OpenHands and LangGraph, which overlap control-api.
- Adopting Beads itself (section 6).
- Production A/B tests on customers, chaos drills, traffic shaping, and tap-compare. Chaos needs Casey's go each time.
- Changing hub-admin policy or template files, or any branch protection setting. Those stay with a person.

## 2. Current state (verified)

v0.2 took its facts about SSF from the SSF PRD (draft v0.4) without re-reading the code. v0.3 re-read every row at axle `7697c62`, agent-packs `73f079a` and your-org-fleet `8ed22400` on 2026-12-03 and corrected the rows marked (v0.3). "Chart default" is the value a new installation gets. "Live" is the hub deployment's value.

| Area | Today | Source |
|---|---|---|
| Flags (v0.3) | The chart sets every SSF flag false. The SSF PRD (draft v0.4, awaiting acceptance) plans hub enablement by a person's values change and records no enablement and no soak dates. Live, the hub has F10 forced draft, F9, F11, F1, F2, F3, the F4 spend ceiling, the F5 package mirror and F6 audit records on. The F4 egress allowlist was rolled back on 2026-12-03 because runner pull requests failed through the proxy, which leaves the package mirror inert | `brightwire-ai/axle:charts/axle-hub/values.yaml`; `brightwire-ai/axle:docs/prd/secure-software-factory-prd.md`; `your-org/fleet-repo:hub/values.yaml` |
| Run record (v0.3) | With `runners.auditRecord` on (chart default false, on live), each llm coding run on the hub or a tenant card route writes one append-only record before its Job starts. It stores token scopes, image digest and policy digest, and not the token, the model key or the brief. `audit_events` refuses UPDATE and DELETE by trigger. A cardless site preview push gets no record, and the record holds no VERIFY outcome, tokens or requests | `brightwire-ai/axle:services/control-api/src/runners.js`; `brightwire-ai/axle:services/control-api/src/schema.sql` |
| Counters (v0.3) | `GET /api/runners/report` and the tenant report return counts, `successRate`, `timeoutRate` and per-gate refusal counts. They carry no spend, token or duration figure and read the newest 200 runner rows by default (500 at most) with no time window. `succeeded` means a pull request was opened or a preview push completed, so a week of runs cannot be read from them | `brightwire-ai/axle:services/control-api/src/runner-metrics.js`; `brightwire-ai/axle:services/control-api/src/runners.js` |
| Card contract (v0.3) | A card holds `## BRIEF`, `## SCOPE` with `repo:`, `## BUDGET` with `budget_usd:` and an optional `## VERIFY`, and a run is dispatched from the card only (the tenant route also has a cardless site preview push). The runner, not the coder, runs command VERIFY lines after the coder exits: only `npm ci` and `npm test`. Other command lines are refused at dispatch and prose lines are never run. A failure ends the run with no pull request. A pass is recorded only as a ticked box in the pull request body | `brightwire-ai/axle:services/control-api/src/card-dispatch.js`; `brightwire-ai/axle:services/runner/src/verify-commands.mjs`; `brightwire-ai/axle:services/runner/src/llm.mjs` |
| Independent review (v0.3) | The hub reviewer is a separate model that reads a runner pull request's diff through the Control API and posts through its own GitHub App. With F1 on, a hub runner pull request merges only when every check concluded success on the head commit and an approve from the configured reviewer logins covers that commit. The code checks the reviewer's login, not its model family. F1 does not apply to tenant reviews, and the hub reviewer never reads tenant content. (v0.4) By code reading, a skipped check does not count as success, and the merge also needs the approval of record. As read at 19:09 UTC on 2026-12-04, runner pull request heads on `axle` carry skipped checks, the `axle/independent-review` status was not posted on the approved head of `brightwire-ai/axle#1632`, and the runner pull requests merged on `axle` from 2026-12-03 on (`#1625`, `#1631`, `#1635`, `#1639`) were merged under the platform owner's login. That gate is repaired before further SF and lane merges (decision 24) | `brightwire-ai/axle:services/control-api/src/reviews.js`; `brightwire-ai/axle:charts/axle-hub/values.yaml`; `brightwire-ai/axle:services/control-api/src/independent-review.js`; `brightwire-ai/axle#1632`, `#1625`, `#1631`, `#1635` and `#1639`, read 2026-12-04 |
| Branch protection (v0.3) | As read on 2026-12-01 and recorded in the SSF PRD, `axle` `main` requires up-to-date branches and four contexts (gitleaks, layering law, docs present and linked, charts). `ci.yml` now has a dependency review job and the reviewer posts an `axle/independent-review` status. Making those, or a unit-test context, required is a follow-up a person applies. No always-reporting unit-test context exists: a service's unit tests run in `build-images.yml` only when that service changes | `brightwire-ai/axle:docs/prd/secure-software-factory-prd.md`; `brightwire-ai/axle:docs/architecture/secure-software-factory.md`; `brightwire-ai/axle:.github/workflows/build-images.yml` |
| Model routing (v0.3) | Cards carry `tier` (a cost class that selects no model), `model_tier` and `runner`. The chart default alias is `coder`. Live, the alias is `coding`, which the runner does not send to the model proxy: each coding turn goes through the Control API to the hub gateway's subscription chain, a path that reports zero token usage. A card's `model_tier` of `review`, or of the opt-in `max`, sends that run's coder to a metered alias instead | `brightwire-ai/axle:services/runner/src/coding-turn.mjs`; `brightwire-ai/axle:services/control-api/src/model-tiers.js`; `brightwire-ai/axle:docs/prd/openclaw-runner-quality-prd.md`; `your-org/fleet-repo:hub/values.yaml` |
| Runner quality benchmark (v0.3) | A frozen set of real hub tasks exists in `tools/runner-eval`: six tasks, four graded by oracle tests and two by scope, with a scorer that asks no model. No live run result is recorded. `tools/modeleval` adds sealed grading and a result packet; its only recorded run is a fixture spike, and no service reads its tables. The runner-quality PRD names `tools/runner-eval` as the frozen set and says no second suite is to be added | `brightwire-ai/axle:tools/runner-eval/README.md`; `brightwire-ai/axle:tools/modeleval/README.md`; `brightwire-ai/axle:docs/prd/openclaw-runner-quality-prd.md` |
| Context control (v0.3) | A 40,000-token input target and an 80,000-token hard cap per gateway turn are approved policy with none of its phases built. The spoke chart still sets `contextTokens: 252000`. The policy does not cover the coder inside a runner Job | `brightwire-ai/axle:docs/prd/context-management-prd.md`; `brightwire-ai/axle:charts/axle-spoke/values.yaml` |
| Memory | MemPalace holds a dated fact graph and a searchable conversation archive for every gateway | `docs/prd/mempalace-memory-prd.md` |
| Self-improvement (v0.3) | One lessons resource stores redacted lessons with a dedupe key and a recurrence count, fed by sweep findings, review kickbacks, scope drift, support requests and a tenant filing route. The weekly distiller is still a dry run that may open draft pull requests. When the project sweep finds a card whose run failed or timed out, it files or touches a lesson. A cardless run, or a run on a board the sweep does not read, files none | `brightwire-ai/axle:services/control-api/src/lessons.js`; `brightwire-ai/axle:services/control-api/src/sweep.js`; `your-org/packs-repo:hub/pack.yaml` |
| Workflow (v0.3) | Cards carry a `card-state.v1` block that already has `depends_on`, `parent` and `fork_reason`. The project sweep stores every pass in `project_sweep` and each fresh finding in `project_findings`. A finding is commented again unless the card's last comment is the same rule, and until an earlier change the board summary read comments for only the first 60 cards in list order. The SSF-PRD card had 89 comments when v0.2 was written | `your-org/packs-repo:schemas/card-state.v1.json`; `brightwire-ai/axle:services/control-api/src/sweep.js`; `brightwire-ai/axle#1619`; Planka card `1920139157749893002` |
| Rollout shape (v0.3) | Under the SSF PRD each phase is enabled on the hub first by a values change a person merges, and its chart default moves after a week of runs. The roster canary is a paying customer spoke (ADR-016), so "then a canary spoke" would reach a customer next. No internal canary exists. The operator's own tenant is second in the roster order. ADR-016 decision 4 makes it the coverage canary today for three paths the roster canary does not run | `brightwire-ai/axle:docs/prd/secure-software-factory-prd.md`; `ADR-016`; `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` |
| Coding path reliability (v0.3) | Coding turns moved to the hub gateway's subscription path on 2026-11-20. Among runs dispatched from hub-admin sessions, the last success was 2026-11-18. The 15 runs from 2026-11-23 on, as read at 20:00 UTC on 2026-12-03, failed or timed out: gateway 502 errors, connection resets, timeouts, one "fetch failed" under the egress allowlist and one run that produced no changes. With the egress allowlist on from 2026-12-02, no hub run opened a pull request. (v0.4) That read covered only runs a person requested: the hub-admin runner list holds no others. The hub audit stream, read at 18:05 UTC on 2026-12-04, shows 51 hub runs created from 2026-11-30, of which 12 succeeded, 32 failed, 5 timed out and 2 were still running. Hub agents requested 11 of the 12 that succeeded. The first person-requested success since 2026-11-18 came on 2026-12-04 and opened `brightwire-ai/axle#1635` | hub runner list, read 2026-12-03; `your-org/fleet-repo#1370`; `your-org/fleet-repo:hub/values.yaml`; `brightwire-ai/axle:services/control-api/src/hub-runners.js`; hub audit stream (`runner.created`, `runner.succeeded`, `runner.failed`, `runner.timed-out`), read 2026-12-04; `brightwire-ai/axle#1635` |
| Coding path: causes found (v0.4) | Three causes of failed runs were found by 2026-12-04. (a) The runner's loopback proxy answered the coder with a constant message id, so long runs looped until the timeout. Fixed by `brightwire-ai/axle#1631` (merged 2026-12-04) and pinned on the hub by `your-org/fleet-repo#1420`. (b) The runner image sets `NODE_ENV=production` and the VERIFY step inherited it, so `npm ci` left out devDependencies and a test script that needs one failed after the work was done. Fixed by `brightwire-ai/axle#1635` (merged 2026-12-04) and pinned on the hub by `your-org/fleet-repo#1422`. (c) With the egress allowlist on, the runner's Node `fetch` calls ignored the egress proxy. The allowlist was rolled back on 2026-12-03 and is still off. The fix, `brightwire-ai/axle#1627`, is open, is a checkpoint of partial work and is behind `main` | `brightwire-ai/axle#1631`; `brightwire-ai/axle#1635`; `brightwire-ai/axle#1627`, read 2026-12-04; `your-org/fleet-repo#1420`, `#1422` and `#1415`; `your-org/fleet-repo:hub/values.yaml`, read 2026-12-04 |
| Coding path: still open (v0.4) | No global cap on concurrent hub coding runs exists: admission leases per card and branch only. Tokens cannot be read per run. The runner proxy answers the coder with zero usage, the Control API coding-turn route returns no usage, and the runner report in the pull request bodies of `brightwire-ai/axle#1631` and `#1635` prints "Spend: USD 0.00". A run's completed turns can be counted from its `runner.coding-turn` audit events. A call that fails writes no event, so the events do not give the request count. Of the 7 runs created after `your-org/fleet-repo#1420` merged that had finished by 18:05 UTC on 2026-12-04, before the second fix was pinned, 3 succeeded, and none of those 3 had a budget above USD 5 or a 3600-second timeout | `brightwire-ai/axle:services/control-api/src/admission.js`; `brightwire-ai/axle:services/runner/src/coding-turn.mjs`; `brightwire-ai/axle:services/control-api/src/coding-turn.js`; `brightwire-ai/axle:services/control-api/src/runners.js`; `brightwire-ai/axle#1631` and `#1635` (pull request bodies); hub audit stream, read 2026-12-04 |
| CI on runner pull requests (v0.3) | On a draft pull request 25 of 26 `ci.yml` jobs skip and only lint runs; the suite runs when the pull request is marked ready. `build-images.yml` runs a changed service's unit tests on drafts too | `brightwire-ai/axle:.github/workflows/ci.yml`; `brightwire-ai/axle:.github/workflows/build-images.yml` |
| Mutable state (v0.3) | `audit_events` cannot hold a count, a lease or a heartbeat. Mutable homes already exist in the Control API database: the `runners` table with its active-lease index, a gateway heartbeat table and the sweep tables. A timeout reclaim and one retry exist for runs; a runner heartbeat does not | `brightwire-ai/axle:services/control-api/src/schema.sql`; `brightwire-ai/axle:services/control-api/src/runners.js` |
| Work already specified (v0.3) | The work-topology PRD (draft v0.2, amendments accepted 2026-11-10) specifies dispatch readiness, overlap refused at admission, a concurrency cap, a check-fix loop, lifecycle telemetry and cost per accepted result. Only its first plan unit is built | `brightwire-ai/axle:docs/prd/agent-runner-work-topology-prd.md`; `brightwire-ai/axle:docs/plan/agent-runner-work-topology-plan.md` |
| Signals the hub already holds (v0.3) | Fleet status joins sidecar-reported versions with the desired pins and Argo state. Sidecar telemetry, gateway restart alerts, a liveness probe and a rollout snag scan exist. No request-level metrics exist from which rate, error or latency summaries could be made | `brightwire-ai/axle:services/control-api/src/fleetstatus.js`; `brightwire-ai/axle:services/control-api/src/gateway-alerts.js`; `brightwire-ai/axle:services/control-api/src/rollouts.js` |

### 2.1 The workbook

The workbook was read in full on 2026-12-03. Five things in it need a decision before it can be a spec (v0.3: the fifth was added below).

- The testing lifecycle lists 42 practices, but Monitoring appears under both Release and Post-Release. There are 41 distinct practices: 20 pre-production, 6 deploy, 5 release, and 10 more post-release.
- The factory guide counts 5 playbooks. The mapping sheet counts 13 gates under mostly different names. This PRD maps both lists.
- The two sheets disagree on the eval pass bar: more than 80% win rate in the guide, at least 95% of baseline in the gate map. Question 3 asks which. (v0.3: recorded as decision 3; question 14b asks to reopen it.)
- Several exit predicates are aspirations, not checks: "zero context exhaustion", "spec ambiguity score zero", "every task under 5 minutes". Section 4 replaces the third with a budget per card. (v0.3: the first two have no replacement yet, and `budget_usd` was already required on a card.)
- (v0.3) The workbook's picture of pstack does not match its source. Upstream lists 22 playbooks, not 5, and its eval playbook sets neither the 80% bar nor the 95% bar, so the pass bar is this platform's own choice (question 14b). The workbook also disagrees with itself in two places. The pixel-diff threshold is 0.1% on one sheet and 0.05% on another. The gate map's header counts 5 local, 7 hybrid and 1 CI gate where its rows give 4, 8 and 1.

### 2.2 Beads

I read the Beads documentation at 1.3.4 and the project README (section 11). Facts that change the plan:

- Beads (`bd`) is a dependency-aware issue tracker for coding agents. It is not a git-committed markdown or JSONL store. Issues live in a Dolt database (a version-controlled SQL database). Sync is Dolt push and pull, which uses a separate ref (`refs/dolt/data`) on an ordinary git remote. `.beads/issues.jsonl` is "a passive export" and "not the database, not the sync protocol, and not a backup".
- Embedded mode has one file-locked writer. Server mode allows many writers.
- The docs ship recovery pages for a schema migration that crossed versions, an "accidental, untested" release, history bloat, and a `bd compact` that in v1.3.2 and earlier hard-reset `main` and discarded writes that landed during compaction.
- The repository is `gastownhall/beads` under an MIT license and the docs are hosted under a `gascity` domain. I did not verify a relationship to Gas Town or Gas City beyond those names.
- (v0.3) The 1.3.4 release notes still warn against `bd compact` and flatten on clones that pulled a recent migration, so the compaction hazard did not end at v1.3.2. That strengthens the choice in section 6.

### 2.3 Review findings (v0.3)

A review on 2026-12-03 read v0.2 against the code and against the platform owner's wider goal. Its main findings:

- Scope. Every goal covers hub runs on platform repositories. Software that spoke agents build for end users is not covered; the companion PRD now owns it.
- Foundations. Recent coding runs did not complete, and the live model path records no usage (section 2). Nothing in the phase plan addresses either. (v0.4) The review read only runs a person requested. Section 2 now has the hub audit read of 2026-12-04 and the causes found.
- Premises. Several skip reasons rest on "the hub has no end-user UI" and "spokes serve no web client". The hub and every spoke serve Pulse, and site spokes publish websites.
- Evaluation. The pass bar in decision 3 cannot be resolved at 20 tasks, the cost model is below measured prices, and a frozen task set already exists (section 9, question 14).
- Overlap. Phases 4, 6 and 7 rebuild things that exist or are specified elsewhere (section 8.1).
- Cost. G7 has no measure, and tokens per run are not recorded.

### 2.4 SSF flags by route (v0.3)

SSF's guarantees differ by route. This matters to a reader who takes "SSF made the coding path safe to run" as covering spoke work.

| Flag | Hub card run | Tenant card run | Tenant site preview push |
|---|---|---|---|
| F1 independent verification | applies | F1 does not apply when the reviewer's auto-merge merges a tenant review; a hub agent's merge of a runner pull request through the merge route still applies F1 | no pull request |
| F3 brief is data | applies | applies | no card is parsed |
| F4 spend ceiling | applies; on the `coding` alias the run's key records no spend, so it likely does not trigger (inferred) | same | does not apply |
| F5 package mirror and dependency review | the mirror is inert while the egress allowlist is off; dependency review runs on axle pull requests only | the mirror is inert while the egress allowlist is off, as on the hub; dependency review runs only when the target is axle | does not apply |
| F6 audit record | applies | applies | does not apply |
| F9 policy fails closed | applies | applies; a tenant with a repository entry is always bound | exempt |
| F10 forced draft | applies | applies: the pull request opens as a draft, and tenant auto-merge skips a draft | exempt |
| F11 core requires a human | applies | no effect: tenant auto-merge runs the F11 check, but the merge-class policy lists core paths for platform repositories only, so no tenant content path is core | no pull request |

Two card runs open no pull request. One is a tenant card that resolves to a site preview push (a website edit on a content repository with a preview job). The other is a hub card dispatched with `pullRequest: false` to a site preview branch. For both, F6 applies, F9 and F10 are exempt, and F1 and F11 have nothing to act on.

The operator's own tenant may also brief runners on the platform repository (`docs/**`, `README*`, `oss/**`), and some of those paths are core. Those pull requests open as drafts, and tenant auto-merge does not cover them. A person merges one that touches a core path, and a hub agent may merge the rest.

Source: `brightwire-ai/axle:services/control-api/src/runners.js`, `reviews.js`, `repos.js` and `card-dispatch.js`; `brightwire-ai/axle:charts/axle-hub/values.yaml`; `your-org/fleet-repo:hub/values.yaml`.

## 3. Architecture

SF is a hub module with one small piece in the gateway.

| Layer | What it holds | Where it runs |
|---|---|---|
| Hub module (planned) | Evidence writer (extends F6), eval orchestrator, contract and DEPS parsing (extends `parseCardBrief`), ready-list read endpoint, signal intake, report counters | `services/control-api`, `services/runner`, `charts/axle-hub` |
| Agent pack `software-factory` (planned) | Playbooks as skills: runtime-verify, repro-first, interrogate, blast-radius, handoff note. Reviewer rubric additions | agent-packs repository; a spoke opts in by listing the pack |
| CI (planned) | `sf evidence` validator, `sf eval` check. Both report-only until a person adds them to required checks | GitHub Actions in `axle` and the packs repository |
| Gateway hook (planned, thin) | An emitter only: exception fingerprints and counts, release and flag state changes, golden-signal summaries, a trace id. It runs no gate and sends no message content | gateway chart, off per spoke |

Why this split. The controls that hold are the ones the job and control-api enforce after the agent has decided (SSF section 1). SF's gates are the same kind of control, so they belong where SSF put its own. A gateway that runs gates would add weight, cost, and attack surface to every spoke (v0.3: v0.2 said "to spokes that never write code"; see the non-goals), and it would put factory logic next to customer data. The layering law applies: core code names no tenant. Opt-in is per spoke by chart flag, and the hook sends to the hub over the spoke's existing authentication. No new secret goes on a customer VM, and no customer gets Brightwire MCP access.

Flags mirror SSF: one master `softwareFactory.enabled` and one flag per phase, each default false, each with an `SF_*` environment variable. Rollback is the flag false. Records already written stay, because the record is append-only.

v0.3 note. The coder in a runner Job receives only the runner-composed brief and the checkout; no pack skill is loaded (`brightwire-ai/axle:services/runner/src/llm.mjs`). Playbooks in a gateway pack therefore reach the engineering and reviewer seats and not the coder. `AGENTS.md` in axle already carries repro-first, refactor and adversarial-review text. Section 8.1 proposes where playbook text should live. The gateway hook's release signals repeat what fleet status already holds (section 2). No hub read holds a gateway's flag state today.

## 4. Mapping: every workbook item and Beads practice

Status key. **Have**: exists today. **Extend**: exists in part and a phase builds on it. **New**: a phase adds it. **Skip**: not adopted, with the reason. **Partial** (v0.3): exists in part or is specified in another document, and no SF phase builds on it.

### 4.1 Testing lifecycle (41 distinct practices)

| Practice | Status | Reason and source |
|---|---|---|
| Unit, Functional, Component, Regression, Smoke, Acceptance tests | Have | Test suites run in `.github/workflows/ci.yml`; a card's VERIFY lines are the acceptance check. SF-P1 makes the VERIFY result evidence. The unit-test required context is owed under F1. (v0.3) The `ci.yml` suites run once a pull request is marked ready; a changed service's unit tests run in `build-images.yml` on drafts too. The runner, not the coder, runs command VERIFY lines |
| Lint tests, Static analysis | Have | Lint, gitleaks, layering law, doc lint, and F5 dependency review. No further SAST until a finding class justifies one |
| Contract tests | Extend | Chart `values.schema.json` and doc lint exist. SF-P5 adds card contracts and `.sdd`-style files |
| Fuzz tests, Property-based tests | New (could) | Narrow: the brief and policy parsers only, because F3 and F9 depend on them. Not a gate |
| Mutation tests, Coverage tests | Skip | A coverage number is easy to game and a mutation run is costly. Revisit if SF-P1 shows defects that tests missed |
| Formal verification | Skip | No component needs a proof |
| Benchmark tests, Performance tests | Skip | (v0.3) The reason v0.2 gave does not hold: the F7 counters carry no cost, token or duration figure, and the context-management policy is not built. Run cost and elapsed time are proposed for the run ledger (section 8.1). The status is reopened in question 18a |
| Usability tests, UI/UX tests | Skip | (v0.3) Premise corrected: the hub and every spoke serve Pulse, and site spokes publish websites. For software that spoke agents build for end users these checks are in the companion PRD (F6, F7). The status for Pulse itself is reopened in question 18b |
| Penetration tests | Skip | A human or vendor activity outside the module |
| Threat modeling | Have | The SSF PRD is the model for the coding path. Each SF phase PR carries a threat note under section 7 |
| Integration tests (deploy) | Have | Canary spoke, and the Argo sync check the project driver runs after each fleet merge. SF-P4 adds signal checks after sync. (v0.3) The roster canary is a customer spoke; see Canarying |
| Tap compare | Skip | Needs dual-run infrastructure. SF-P2's offline baseline-versus-candidate run covers the use |
| Load tests | Skip | The hub is single-tenant. Revisit if one control-api instance becomes the limit |
| Shadowing | Skip (for now) | It runs a candidate on real cards at double cost. SF-P2 offline evals come first |
| Config tests | Have | Chart schema and chart tests; F13 factory-drift reports drift in required checks and egress |
| Soak tests | Have | SSF's soak per flag. (v0.3) The report has no time window, so a week cannot be read from it today (section 2). The workbook's soak test, a prolonged run to find leaks, is a different practice; question 18c asks whether to adopt it. Question 21d asks to read each soak over a date range |
| Canarying | Have | Hub first, then the canary spoke. SF-P4 adds a signal-based error-budget predicate, report-only. (v0.3) The roster canary is a customer spoke (ADR-016); question 21c proposes the operator's own tenant as the first spoke to switch on an SF opt-in |
| Monitoring (release and post-release, one practice) | Extend | `GET /api/runners/report` for runs. (v0.3) For gateways the hub already has fleet status, sidecar telemetry, restart alerts and a rollout snag scan, and no request-level metrics exist to summarise (section 2). SF-P4 is reopened in question 16 |
| Traffic shaping | Skip | Agent runs have no ingress to shape |
| Feature flagging | Have | SSF's chart flags and `RUNNER_*` variables. SF adopts the rule: default off, rollback is false |
| Exception tracking | Extend | SF-P4: fingerprint, dedupe, count. No payloads |
| Teeing | Skip | No proxy tier to tee |
| Profiling | Skip | Not a failure mode we have seen |
| Logs and events | Extend | SF-P4 events are structured and content-free |
| Chaos testing | Skip | Standing rule: no disruptive drills without Casey's go |
| A/B tests | Extend (offline only) | SF-P2 is a blind A/B on prompts and packs against frozen tasks. No A/B on customers |
| Tracing | Extend | SF-P4 carries the run id (F12) as the trace id. (v0.3) A gateway event is not produced by a coding run, so the link has to go from the deployed commit to the pull request to the run id |
| Dynamic exploration | Skip | Hub admins already have read tools for ad-hoc inspection |
| Real user monitoring | Skip | (v0.3) Premise corrected: spokes serve Pulse and published websites, and no document or code owns monitoring of them. It is deferred with a named question in the companion PRD (question 10 there) |
| Auditing | Have | F6 `audit_events`, append-only |
| Oncall experience | Extend | SF-P6 measures alert and sweep noise. SF-P4 counts duplicate events |

### 4.2 pstack factory guide

| Item | Status | Reason and source |
|---|---|---|
| Foundation: project-local verification skills | Extend | SF-P3 `runtime-verify`. Today VERIFY lines are the only check |
| Foundation: role-based model routing | Have | Card `tier`, `model_tier`, `runner`; a separate reviewer model. (v0.3) `tier` selects no model, and implementation runs on one alias unless the card names a `model_tier`. The code checks the reviewer's login, not its model family |
| Foundation: layered context loading | Partial (v0.3; was Have) | Context-management PRD (40k target, 80k cap); skills load on demand through `docs_read`. (v0.3) The policy is approved and not built, and no SF phase builds on it. Skill bodies load on demand, and every skill description a seat lists is in its prompt |
| Foundation: append-only decision and evidence log | Extend | F6 today. SF-P1 adds decision, rationale, evidence pointer, predicate outcome |
| Principles 1 to 3 (foundational thinking, type discipline, model the domain) | Skip as gates | Judgment, not checkable. Short text in the SF-P3 pack |
| Principle 4 (subtract before you add) | Extend | A reviewer rubric line in SF-P3 |
| Principle 5 (experience first) | Skip | Not checkable on the coding path. (v0.3) It is checkable for software built for end users, through a render and the requester's acceptance; see the companion PRD (F7, F9) |
| Principle 6 (exhaust the design space) | Skip | 2 to 3 parallel prototypes triple the spend. A person asks for it on a card |
| Principle 7 (sequence verifiable units) | Extend | SF-P6 stacked PRs, each green on its own |
| Principle 8 (prove it works) | Extend | SF-P1 and SF-P3 |
| Principle 9 (test behavior, not implementation) | Extend | Reviewer rubric line in SF-P3 |
| Principle 10 (fix root causes) | Extend | SF-P3 repro-first playbook |
| Principle 11 (explain the number) | Extend | SF-P2 sets thresholds and noise floor before it runs |
| Principle 12 (guard the context window) | Partial (v0.3; was Have) | Context-management PRD. (v0.3) Approved, not built, and it does not cover the coder in a runner Job. No SF phase builds on it |
| Principle 13 (separate before serializing shared state) | Extend | (v0.3) OWNS bounds a single run (F9). Overlap between cards is found by the hourly sweep on one board and refused by the cards-from-plan skill; refusal at admission is specified in the work-topology PRD and not built. SF-P6 adds a merge slot for hot paths |
| Principle 14 (never block on the human) | Have | Standing direction. SF-P1 gives each card checkable exit predicates |
| Principle 15 (encode lessons in structure) | Extend | Fleet self-improvement PRD owns the lesson record. SF-P7 proposes the structural check |
| Playbook: repro-first bug fix | Extend | SF-P3 |
| Playbook: blast radius and adversarial review | Extend | F1 reviewer exists. SF-P3 adds the two playbooks to its rubric |
| Playbook: visual parity and hillclimbing | Skip | (v0.3) Premise corrected: the hub serves Pulse. For software built for end users a render check is in the companion PRD (F7). Hillclimb needs a numeric target card; none exists |
| Playbook: skill and prompt evals | Extend (v0.3; was New) | SF-P2. (v0.3) `tools/runner-eval` and `tools/modeleval` already exist (question 14a) |
| Playbook: autonomous multi-PR fleet orchestration | Extend | Drivers and fleet merges do this by hand today. SF-P6 makes the rules explicit |

### 4.3 The 13 gates (local = the runner Job; CI = GitHub Actions and control-api)

| # | Gate | Status | Phase and note |
|---|---|---|---|
| 1 | Project-local runtime verification loop | Extend | SF-P3 |
| 2 | Repro-first bug-fix harness | Extend | SF-P3, with a CI regression check that is advisory |
| 3 | Adversarial diff interrogation | Extend | SF-P3 in the F1 reviewer |
| 4 | Blast radius and caller impact | Extend | SF-P3 rubric plus SF-P5 contracts |
| 5 | Type, lint, static analysis | Have | Existing CI |
| 6 | Behavioral unit, component, contract tests | Have / Extend | Unit and component exist. Contract is SF-P5 |
| 7 | Parallel design exploration | Skip | Cost; see principle 6 |
| 8 | Metric-driven optimization loop | Skip | No numeric target card |
| 9 | Visual parity and UI diff | Skip | (v0.3) Premise corrected; see 4.2. The companion PRD covers software built for end users |
| 10 | Append-only decision and evidence audit | Extend | SF-P1 |
| 11 | Stacked PR and fleet merge orchestration | Extend | SF-P6 |
| 12 | Blind prompt and skill evals | Extend (v0.3; was New) | SF-P2. (v0.3) The harnesses exist (question 14a) |
| 13 | Context compaction and session handoff | Have / Extend | Compaction and the runner checkpoint exist. SF-P3 fixes the handoff note format |

### 4.4 Framework stack and blueprint

| Item | Status | Reason |
|---|---|---|
| GitHub Spec Kit (constitution, specify, plan) | Have | The PRD and plan templates and the project skills already do this. SF adds only the contract in SF-P5 |
| SpecDD (`.sdd` files beside code, narrowing inheritance) | Extend | SF-P5, only for modules a card names, after one soak (question 8; v0.3: recorded as decision 8) |
| Superpowers (strict TDD, worktrees, small tasks) | Extend (pattern) | The failing-test-first order in SF-P3. No tool adopted |
| BMAD (personas, size-based planning) | Extend (pattern) | Hub personas already exist. SF-P5 borrows only the size class: small edits skip the contract |
| pstack | Extend (pattern source) | Playbooks and the evidence log. No tool adopted |
| OpenHands | Skip | Overlaps control-api runners and CI triggers |
| LangGraph and Google ADK | Skip | Overlaps control-api and the Planka-driven loop |
| Stage 1 specification and governance | Extend | SF-P5 |
| Stage 2 planning and decomposition | Extend | SF-P6. "Every task under 5 minutes" is replaced by a `budget_usd` cap per card. (v0.3) `budget_usd` is already required on a card. It is a warning. With the F4 spend ceiling on, as it is live, the run's key also hard-stops at twice that figure, but on the `coding` alias no spend is recorded, so the stop likely does not trigger (section 2.4) |
| Stage 3 implementation and local verification | Extend | SF-P1, SF-P3 |
| Stage 4 delivery, CI, rollout | Have / Extend | SSF F1, flags, soak. SF-P4 adds the canary predicate |
| Stage 5 production ops and learning | Extend (v0.3; was New) | SF-P4 and SF-P7. (v0.3) Lessons, telemetry and alerts already exist for the platform (questions 16 and 17) |

### 4.5 Beads practices

Page names refer to the sources in section 11.

| Practice | Status | Reason |
|---|---|---|
| Dependency graph and `bd ready` frontier (How Beads Works; Issues) | Extend | SF-P6 computes the frontier from Planka cards: open, no open blocker, not held, not claimed |
| Edge types `blocks`, `parent-child`, `discovered-from`, `related` (Dependencies) | Extend | SF-P6 `## DEPS` section. `related` is skipped; a card link does that. (v0.3) `card-state.v1` already has `depends_on`, `parent` and `fork_reason`; question 15a asks to keep edges there. The hourly project sweep already reads `depends_on` and comments on a card whose dependencies are all Done. It moves no card, and no ready list is served |
| Cycle detection, rejected at write time (Dependencies) | New | SF-P6 refuses a cycle when the section is parsed. (v0.3) A skill-level cycle check exists in cards-from-plan; a check in code would be new |
| Atomic claim (Coordination) | Have | Runners are claimed today. (v0.3) The claim is a unique lease on the `runners` table |
| Claim lease, heartbeat, reclaim (Coordination) | Extend | SF-P6. A dead runner's claim returns to the queue. (v0.3) A timeout reclaim and one retry already exist. Only a heartbeat is missing, so a dead run holds its lease until its timeout |
| Merge slot (Coordination) | Extend | SF-P6, one holder for hot paths such as the fleet hub values file. (v0.3) Branch protection requires up-to-date branches on axle `main`. As read on 2026-12-03, it also does on your-org-fleet `main`, where the fleet hub values file lives. Question 15d asks whether a slot is still needed |
| Gates: human, timer, CI run, PR merge (Gates) | Extend | Human Review and F1 exist. SF-P6 types the holds in card state |
| Formulas and molecules (Workflows) | Extend | SF-P6 playbooks as card templates that stamp dependency-ordered phase cards |
| Wisps: ephemeral, no audit value (Wisps) | Extend | SF-P6 moves sweep output off card comments into ledger rows. Waits for Casey's yes (question 13; v0.3: recorded as decision 13). (v0.3) "Ledger rows" means the sweep tables `project_sweep` and `project_findings`, not the run ledger. They already hold every finding. The repeated comments come from a dedupe rule, so a small fix need not wait for phase 6 (question 21a) |
| `discovered-from` provenance (Dependencies) | New | SF-P6. Follow-up work a run finds becomes a linked card, not wider scope. Fits F3 |
| `bd prime` and `bd remember` session priming (README) | Extend | SF-P3 handoff note is capped and loaded at run start. Durable facts stay in MemPalace; `bd remember` is skipped |
| Compaction, "memory decay" of closed tasks (README) | Skip | Context-management PRD and MemPalace cover it. A closed-card digest can come later |
| Hash IDs and hierarchical IDs (Hash IDs) | Skip | Planka ids and run ids are already unique. Phase cards are named SF-P1 to SF-P7 under SF-PRD |
| Metadata for execution hints, read before spawning (Metadata) | Have | Card BUDGET (`tier`, `model_tier`, `runner`) and F2 child scope |
| Dolt storage, git-remote sync, federation, JSONL export (Sync Concepts; Dolt) | Skip | A second source of truth beside Planka. See section 6 |
| Multi-repo routing, contributor and stealth modes (Multi-Agent) | Skip | One hub, one board set, no OSS contributors |
| Graph links `duplicates`, `supersedes`, `replies-to` (Graph Links) | Skip | Low value on a board of this size |
| Sections expected by issue type, checked on demand (`bd lint`) (v0.3) | Have | Dispatch already refuses a card without BRIEF, a SCOPE repo and `budget_usd` |

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| R1 | Each coding run records, per VERIFY predicate, an outcome and an evidence pointer (CI run id, commit sha, or log object). The runner or control-api writes it, never the coder's own claim | must | Section 8, phase 1 |
| R2 | A change to a pack, skill, rule, system prompt, or model parameter is compared blind against the baseline on a frozen task set, and the result is recorded | must | Phase 2 |
| R3 | The `software-factory` pack ships `runtime-verify`, repro-first, `interrogate`, `blast-radius`, and a handoff note. The F1 reviewer rubric names them. (v0.5, decision 42) Changed: the coder playbooks ship in the runner-composed brief and the repository's instruction file, and the pack ships the reviewer rubric only | should | Phase 3 |
| R4 | Opted-in gateways emit content-free production signals to the hub. The hub dedupes them. (v0.5, decision 35) Withdrawn | should | Phase 4 |
| R5 | A card may carry a `## CONTRACT` section. A duplicate heading is refused. A child contract can only narrow its parent's. (v0.5, decision 33) Deferred for hub work | should | Phase 5 |
| R6 | A card may carry a `## DEPS` section. A cycle is refused. A ready list is served read-only. A claim has a lease. Hot paths have a merge slot. (v0.5) The `## DEPS` section is withdrawn and edges stay in `card-state.v1` (decision 31). The ready list, the cycle refusal and the lease move to the work-topology plan (decision 32). No merge slot unless a repository lacks up-to-date branch protection (decision 34) | should | Phase 6 |
| R7 | A repeated production failure opens one draft card and never dispatches a run. (v0.5, decision 36) Changed: a repeated failure files or touches a lesson, not a draft card | could | Phase 7 |
| N1 | Every flag is default off. Rollback is the flag false. A phase that needs a wider token, a ready PR from the job, or a new secret is a new decision, not a side effect | must | SSF N1 tests still pass |
| N2 | The evidence record stores no token, model key, brief body, or message content | must | Test per phase |
| N3 | Deterministic checks run before model checks. Every model-using gate has a per-run cap and a monthly cap, and starts report-only for 14 days. (v0.5, decision 29) For the eval gate the 14 days are a minimum: report-only ends only when an A/A run also shows a false-flag rate of 5% or less | must | Cap tests in phase 2 |
| N4 | No new always-on workload, database, or volume on the hub. New data goes in `audit_events`, Planka, and existing storage. (v0.5, decision 41) Mutable state, such as a count, a lease or a heartbeat, may live in existing Control API tables, and audit events record transitions only | must | Chart diff shows none |
| N5 | One control per implementation PR, in the order in section 8. This PR is docs only | must | This PR's diff is `docs/prd/software-factory-module-prd.md` plus one index link. (v0.3: the v0.3 pull request also adds `docs/prd/spoke-build-lane-prd.md` and one index sentence.) |
| X1 | Out of scope: hub-admin policy and template files, branch protection, the SSF flags' behavior, and gateway-side gates | | |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| Where SF lives | Hub module plus a thin gateway emitter | In every gateway: weight, cost, and attack surface on every spoke (v0.3: v0.2 said "on spokes that never write code"; see the non-goals). As a separate service: a new always-on workload (N4) |
| Beads | Borrow patterns; do not adopt `bd` | Adopt Beads as the tracker: a second source of truth beside Planka, a Dolt store and sync to run, and ephemeral runner pods need server mode for many writers. Its own docs show migration and compaction recovery cases. Adopt it only for agent memory: MemPalace already does that |
| Where the ready queue is computed | A read-only endpoint over Planka | A new queue store: a second source of truth |
| Order | Evidence, then eval gate, then playbooks, then signals, then contracts, then the work graph, then the loop | Contracts first: they need the evidence record to prove they were met. Signals before evals: a pack change should not reach production unmeasured |
| Frameworks | Patterns only | All seven tools: more cost than value, and two overlap control-api |
| Required checks | Report-only first; adding to branch protection is Casey's | Auto-adding: SSF F1 already treats that list as Casey's |

### 6.1 Where Beads fits

Recommendation: **borrow, do not adopt.** What to borrow, in order of value: the ready frontier computed from dependency edges, so sweeps stop scanning every card; the claim lease with heartbeat and reclaim, which fixes the dead-runner case; `discovered-from`, which turns found work into linked cards and keeps the brief from widening; the merge slot; and ephemeral wisps, which would cut the hourly sweep comments off cards. All of it lands in SF-P6 on Planka.

Revisit the decision if any of these happens: Planka cannot serve the ready list inside the governed gateway's per-tenant rate limit even with a short cache; we need an agent task graph that works with no hub connection; or the SF-P6 pattern keeps growing toward a tracker of its own. (v0.3: the limit that binds is the gateway's, not the Control API's.) The reassessment would read the current Beads release notes first, because its storage and compaction have changed across recent versions.

## 7. Risks and guardrails

- **(v0.3) The coding path does not complete.** Recent runs dispatched from hub-admin sessions failed or timed out (section 2). Every phase of this PRD is built by that path, so section 8.1 proposes its repair first. (v0.4) That was a read of person-requested runs on 2026-12-03. By 18:05 UTC on 2026-12-04, 12 of the 51 hub runs created from 2026-11-30 had succeeded. Three causes have been found and two of them are fixed (section 2). The repair is now decided as the first phase (question 19a).
- **(v0.3) Usage is not recorded on the live model path.** The `coding` alias reports zero usage, so the dollar caps in N3 and section 9 cannot be measured there.
- **Self-attestation.** Evidence the coder writes is a claim. SF-P1 pointers must be things the coder cannot author: a CI run id, a commit sha, a log object the runner wrote. (v0.3) Today the only record of a passing VERIFY line is a ticked box in the pull request body, and the `ci.yml` suites have not run on the head commit when a forced-draft run ends (section 2).
- **Eval cost and overfitting.** Evals can cost more than the changes they gate. They use a smoke subset on pull requests, the full set only when a candidate exists, a held-out half that agents never see, and the caps in N3. The task set holds no tenant content.
- **Gate fatigue.** Too many required checks stall agents and cost retries. Every new check is report-only for 14 days, and only Casey adds one to branch protection.
- **Blast of a bad rubric.** A reviewer rubric change is a pack change, so it passes the SF-P2 gate, and a hub admin approves it as a core path (SSF decision 2). (v0.4) SSF decision 2 is not yet in the merge-class policy, where pack skills are class a (section 8).
- **Signal privacy.** The hook sends fingerprints, counts, and ids. The intake drops content-bearing fields and counts the drops. A customer spoke opts in by a person's values change, and Casey decides each one. A customer on its own cloud goes through its own assistant path. A demo tenant gets no hub MCP access. No secret goes on a customer VM. (v0.3) Tenant names in this bullet were replaced by roles. Audit events cannot be edited afterwards, so question 16 proposes an allowlist of fields in place of a drop list.
- **Overlap with SSF.** SF reads F6, F7, and F12 and changes none of their semantics. SF flags never widen a policy, token, or draft rule.
- **Scope creep from 41 practices.** Thirty-two of the 41 are Have or Skip. (v0.3) Two statements in v0.2 were wrong. On-call experience spans two phases. Fuzz and property tests are New but sit in no phase, so no phase delivers them. Phases are not independent after phase 1 either: the "Builds on" column in section 8 governs.
- **Planka load.** The ready endpoint reads Planka. The planning unit measures the rate limit first and caches the result. (v0.3) The limit is the governed gateway's: 120 requests a minute per tenant by default (`brightwire-ai/axle:charts/axle-hub/values.yaml`).

## 8. Rollout and verification

Each phase is one or more PRs after this PRD is accepted. A person merges. Each flag is enabled on the hub first by a values change a person merges, soaks for 7 days read from the counter it added to `GET /api/runners/report`, and then the chart default moves. (v0.4: v0.3 said here that every phase touches control-api, runner, chart, workflow, or pack paths, "which are `core`", so that a hub admin's approval is the approval of record. The classes were wrong; see the note below.)

v0.4 note. The merge-class policy (`your-org/fleet-repo:policies/merge-classes.yaml`, last changed 2026-11-11) does not make all of those paths core. In `axle` the globs `services/runner/**`, `tools/**` and `docs/**` are class a. Inside them `docs/adr/**` is b, and the hub-admin routines, skills and runbooks, the shared project-sweep skill and `tools/axle-assistant/**` are core. `services/control-api/**` and `charts/axle-hub/**` are class b, apart from six named Control API source files (auth, scopes, tokens, assistant-scheduler, mention-router, mention-queue) and the chart's Control API, governed gateway and secrets templates, which are core, as is `.github/**`. In the packs repository skills are class a and pack manifests are class b. In the fleet repository `hub/values.yaml` and `policies/**` are core. So a phase's code pull requests are mostly class a or b, and its enable pull request is core. SSF requirement F11 names runner and Control API policy code as core, and SSF decision 2 does the same for pack skills and manifests. Neither is in the policy file yet. For SF changes on core paths, and for runner path-policy changes, the approval of record is the hub admin's, given through a hub-admin assistant session, on two conditions: that session did not write the change, and the reviewer approved the head commit (decision 24). The governed merge gate is repaired before further SF merges (section 2, Independent review).

| Phase | Card | Flag (default off) | Builds on | Acceptance predicates |
|---|---|---|---|---|
| 0 | SF-PRD `1922062443727554555` (this PR) | none | SSF PRD | The mapping covers all 41 practices, 4 foundations, 15 principles, 5 playbooks, 13 gates, 7 frameworks, 5 stages, and each Beads practice listed in 4.5 |
| 1 | SF-P1 `1922062633352037377` Evidence log and exit predicates | `softwareFactory.evidenceLog` | F6, F7, F12 | A run with 3 VERIFY lines records 3 outcomes with pointers. A PR with no evidence is flagged. No token, key, or brief in the record. UPDATE and DELETE still refused. Flag off changes nothing. Counters `evidenceRecorded`, `evidenceMissing` |
| 2 | SF-P2 `1922062599646611453` Blind eval gate | `softwareFactory.evalGate` | Phase 1 | A degraded skill fixture is flagged and an identical candidate passes. Variant labels are randomized and the grader does not see which is the candidate. A run stops at its cap and records that. Counters `evalRuns`, `evalRegressionFlagged`, `evalBudgetStopped` |
| 3 | SF-P3 `1922062622723672063` Playbooks pack | pack opt-in | Phase 2 | On 5 fixture bug cards the repro-first run writes a failing test first. `runtime-verify` leaves no stray process. The rubric catches a planted caller break. The phase 2 eval shows no pass-rate regression against pack-off |
| 4 | SF-P4 `1922064290613822469` Production-signal hook | `softwareFactory.signals`, `gateway.sfSignals.enabled` | Phase 1 | A fixture exception repeated 10 times is one event with a count. A payload carrying message text is dropped and counted. Emitter off leaves the gateway unchanged. No new secret or MCP access. Counters `signalsAccepted`, `signalsDropped` |
| 5 | SF-P5 `1922064354535015433` Spec and contract layer | `softwareFactory.contracts` | Phases 1, 3 | Two CONTRACT headings are refused and a fenced one is text. A child contract that widens its parent is refused. A small card dispatches with no contract. Counters `contractChecked`, `contractRefused` |
| 6 | SF-P6 `1922062754525479939` Work graph | `softwareFactory.readyQueue` | Phase 5 | The frontier matches a fixture graph and closing a blocker releases its dependents. A cycle is refused. A claim with no heartbeat is reclaimed after its lease. Two agents contending for the merge slot: one waits. Counters `readyServed`, `cycleRefused`, `claimReclaimed` |
| 7 | SF-P7 `1922064509548102667` Close the loop | `softwareFactory.remediation` | Phases 3, 4 | A fixture fingerprint seen 3 times opens one card and a fourth sighting adds a link. A daily cap holds. No run is dispatched. Counter `signalCardsOpened` |

Estimates per phase are on each card. Phase 4 depends only on phase 1, so it can run alongside phases 2 and 3. They touch different paths.

### 8.1 Changes proposed in v0.3

The table above is v0.2 as approved. Nothing below is decided, except what section 10.2 records as decided on 2026-12-04: phase R comes first, on the hub gateway's subscription path (question 19a, decision 23), it is planned with the companion PRD's phase 0 (decision 25), and each flag is enabled with a proof run on a hub route and on a tenant route (decision 27). The list of what remains in the phase R row is the state read on 2026-12-04, not a decision in itself. Each of the other rows is a proposal tied to a question in section 10.1. (v0.5) On 2026-12-07 the platform owner accepted every proposal in this table (decisions 28 to 46, section 10.3). Where a row differs from the v0.2 table above, the row here governs.

| Phase | Proposal | Why | Question |
|---|---|---|---|
| New phase R (path repair) (v0.4) | Before any other SF phase, on the hub gateway's subscription path (decision 23). The work is no longer to find the cause: two causes are fixed and the third has an open fix (section 2). What remains: the egress proxy fix, with the egress allowlist back on; a cap on concurrent hub coding runs; the request count on the run record; spend reported as unknown instead of USD 0.00; a token read-back; a fixed list of failure reasons, so that a run ends with a status of success, blocked or failed and one of those reasons; and proof runs on a hub route and on a tenant route with the allowlist on. The companion PRD's phase 0 proves the tenant route, and the two are planned together (decision 25). Phase R is still not estimated | Every later phase is built by this path. v0.3 gave as the reason that recent runs did not complete. That was a read of person-requested runs on 2026-12-03. By 18:05 UTC on 2026-12-04, 12 of the 51 hub runs created from 2026-11-30 had succeeded, and tokens still cannot be read per run (section 2) | 19a (decided) |
| Flag enablement (v0.4) | Each SF flag is enabled on the hub with a proof run on a hub route and a proof run on a tenant route | A hub flag is hub-wide and outside the canary window, so an SF enable in the fleet's hub values changes every tenant's coding route when it syncs (`brightwire-ai/axle:docs/operations/canary-spoke.md`: hub-only changes are outside the canary rule) | decision 27 |
| 1 Evidence log | Reshape it as the run ledger. The Control API writes it from the runner's structured result: an outcome per VERIFY line (pass, fail or not run), the head commit, tokens (input, cache read, cache write, output), requests, dollars where metered, and elapsed time. Check results are added when the pull request is marked ready. The report gains a date range. Tenant card runs and site preview pushes are covered. The companion PRD adds its own fields on top (its F12). Unavailable usage is recorded as unknown, never as zero | The runner already runs VERIFY; what is missing is the record. The same record gives G7 a measure and gives the companion PRD its cost per accepted build. Work-topology plan unit 14 (lifecycle telemetry and cost per accepted result, not built) overlaps it, so the plan would build the two as one record | 19b |
| 2 Blind eval gate | Extend `tools/runner-eval` instead of curating a new 20-card set. Run paired, with three repeats and a measured A/A noise floor, on a trigger and report-only. Leave report-only on evidence, not after 14 days | The pass bar cannot be resolved at 20 single runs, the harness and a frozen set exist, and the runner-quality PRD rules out a second suite (section 9) | 14a, 14b, 14c |
| 3 Playbooks pack | Ship coder guidance in the runner-composed brief and in the target repository's instruction file. Keep the gateway pack for the reviewer rubric only. Run this phase before phase 2 | The coder does not load pack skills. Guidance is the cheapest change in the plan and does not need the eval gate to exist first | 20 |
| 4 Signal hook | Drop the gateway emitter and use the signals the hub already holds | Release state, restarts and rollout snags are already known to the hub, and no request-level metrics exist to summarise | 16 |
| 5 Contracts | Defer for hub work | VERIFY lines already carry the contract. A second card section adds a format | 15c |
| 6 Work graph | Fold the frontier, overlap and lease work into the work-topology plan, which already specifies dispatch readiness, overlap refused at admission and the runner lease. Keep edges in `card-state.v1`. Drop the per-repository merge slot unless a repository lacks up-to-date branch protection. Do two small things now: fix the sweep comment dedupe, and add a runner heartbeat | One owner for the same mechanics. The comment fix and the heartbeat need no other phase | 15a, 15b, 15d, 21a, 21b |
| 7 Close the loop | Extend the sweep's existing lesson capture for failed runs to the runs it misses (cardless runs, and boards the sweep does not read), and let the existing distiller propose the change. The phase waits for the distiller to leave dry run | The sweep already files or touches a lesson when a carded run fails. A second repeat-detection path would split the counts | 17 |
| N4 | Reword it: mutable state may live in existing Control API tables, and audit events record transitions only | `audit_events` cannot hold a count, a lease or a heartbeat (section 2) | 19c |
| Rollout | The first spoke that switches on an SF opt-in is the operator's own tenant, the next spoke in order after the canary. A release that carries SF code still lands on the customer canary first, switched off. Measure soaks over a date range | The roster canary is a customer spoke, and the report has no time window today | 21c, 21d |

## 9. Cost estimate

Casey's priority is GCP and LLM cost. The module adds no always-on workload, database, or volume (N4). Beads would have added a Dolt store.

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| This document | one docs PR | no code | 1.5 x |
| Development, phases 1 to 7 | about USD 350: 40, 60, 40, 60, 40, 80, 30 | Planning figures from card-size conventions (a docs card is budgeted at USD 4; a control-api change at tens of dollars). They are replaced by the plan's measured figures | USD 525 |
| Proposed in 8.1 and asked for first (v0.3): phase R, the sweep comment dedupe fix, the runner heartbeat | phase R: not estimated. The two small changes: about USD 80 | (v0.4) v0.3 said phase R's size depended on the cause of the failures, then unknown, and on the model path (the companion PRD's question 3). Three causes are now known (section 2) and the model path is decided (decision 23). Phase R is still not estimated, and section 8.1 lists what remains. The two small changes are about three pull requests at about USD 26 each, all model spend included, which is the rate inferred in the companion PRD's section 9 | |
| Run: evidence, contracts, ready list, signals | about USD 0 | Rows in `audit_events`, a parser, a read endpoint, small events. No model calls | |
| Run: eval gate | about USD 0 to 150 a month | A full run is about 20 tasks x 2 arms x USD 0.50 = USD 20. A smoke run is 5 tasks, about USD 5. About 8 candidates a month would be USD 160, so the monthly cap stops the last one. The USD 0.50 per task is an assumption that phase 2 measures before the gate turns on | USD 25 per run, USD 150 a month (question 4; v0.3: recorded as decision 4) |
| Cost avoided | not estimated | Failed runs from unclear briefs (`successRate`), duplicate sweep comments (phase 6), and a prompt change that raises tokens per run without raising the pass rate (phase 2) | |

Measured figures (v0.3). The hub spend report's 30-day window, 2026-11-04 to 2026-12-03, was read on 2026-12-03. It holds 284 runner keys (one key is minted per run). They recorded USD 522 in total, with a median of USD 0.91, a mean of USD 1.84 and a 90th percentile of USD 4.68 per key. The newest key with recorded spend belongs to a run on 2026-11-18, and coding turns left the metered path on 2026-11-20. Hub agents spent USD 1,980 in the same window, almost all of it before 2026-11-26: the 7-day window shows about USD 1. In the 50 most recent runs dispatched from hub-admin sessions, about a third succeeded and about a third timed out. Source: the hub spend report and the hub runner list, read 2026-12-03.

What the measured figures change:

- The eval row assumes USD 0.50 per task. At the measured mean, a full run of 20 tasks and 2 arms costs about USD 74 against a cap of USD 25, before the repeats that a sound comparison needs.
- The development row counts runner dollars only. Seat spend was about four times runner spend, about three runs were needed per pull request opened, and review hours are not counted. If that ratio holds, USD 350 of runner spend means about USD 1,750 of model spend in total. That is an inference, not a measurement, and the plan re-bases it. (v0.4: v0.3 ended this bullet with "Every phase is a core change a person approves". That was wrong. A phase's code pull requests are mostly class a or b, and its enable pull request is core (section 8).)
- On the live model path dollars read zero, so none of these caps can be measured until usage is readable (section 8.1, phase R).
- The soak rules alone put the last phase at mid-January 2027 at the earliest if phases run in parallel as section 8 allows, and at late January if they run in series, before any build or review time.

## 10. Decisions (2026-12-03, Casey)

Each recommended answer is the decision.

1. SF as a hub module separate from SSF, with its own `softwareFactory.*` flags. Decided: yes.
2. Beads: borrow patterns and do not adopt `bd`, with the revisit triggers in 6.1. Decided: yes.
3. Eval pass bar. The guide says more than 80% win rate and the gate map says at least 95% of baseline. Decided: non-inferiority, meaning the candidate's predicate pass rate is at least 95% of baseline with a confidence interval, and tokens and dollars per run no more than 1.15 x baseline. Report-only for 14 days. (v0.5) Changed by decision 29: a regression is flagged only above the measured noise floor, and these bars become reported figures.
4. Eval budget. Decided: USD 25 per run and USD 150 a month, with the smoke subset on pull requests. (v0.5) Decision 30: these caps hold until phase R's measured figures set them again.
5. The frozen eval set: about 20 closed hub cards with checkable VERIFY lines, public-safe, half held out, curated by the reviewer persona. Decided: yes. (v0.5) Replaced by decision 28: the gate extends `tools/runner-eval`, and no new set is curated.
6. Does `sf evidence` join the F1 required contexts you still owe? Decided: add it with that list after one clean soak, as your call alone.
7. Signal hook opt-in. Decided: the hub and the canary spoke first. Each customer spoke needs your yes, and EC goes through the EC VM assistant. (v0.5) Replaced by decision 35: the gateway emitter is dropped.
8. Contract format. Decided: the card `## CONTRACT` section first. `.sdd` files only for control-api and chart modules, after one soak of phase 5. (v0.5) Deferred for hub work by decision 33.
9. Where `## DEPS` lives. Decided: a section in the card description, parsed next to SCOPE, so F3's duplicate-heading refusal covers it. (v0.5) Replaced by decision 31: edges stay in `card-state.v1`.
10. Merge-slot scope. Decided: one slot per repository, with the fleet hub values file as the first user. (v0.5) Replaced by decision 34: no merge slot unless a repository lacks up-to-date branch protection.
11. Confirm the skip list: visual parity, hillclimb, parallel prototypes, tap compare, shadowing, load tests, profiling, teeing, traffic shaping, and mutation and coverage gates. Decided: confirm, and revisit after phase 4 data. (v0.5) Narrowed by decision 37 to the hub's own coding path; checks for software built for end users belong to the companion PRD.
12. Chaos and customer A/B stay out. Decided: confirm; the standing rule is no disruptive drill without your go.
13. Phase 6 moves hourly sweep output from card comments to ledger rows. This is a usage-saving change, so it waits for your yes. Decided: yes, after phase 6 has soaked. (v0.5) Decision 43: the sweep comment dedupe is fixed now, as its own small change, without waiting for phase 6.

### 10.1 Questions reopened or added in v0.3

The thirteen decisions above stand as recorded. v0.3 asks the platform owner to reopen some of them and adds new ones. Numbering continues from 13. (v0.5) Every question below is now decided: 19a on 2026-12-04 (decision 23), and the others on 2026-12-07 at their recommended picks (decisions 28 to 46, section 10.3). Where a later decision changes one of the thirteen above, the later decision governs, and a note at the changed decision says so.

14. Three parts. They reopen decisions 3, 4 and 5 (the eval pass bar, the budget and the task set). At a 70% pass rate, 95% of baseline is a margin of about 3.5 points. Twenty runs per arm resolve a difference of about plus or minus 28 points (95%). Detecting a 3.5-point drop with 80% power, one-sided, would take about 2,100 runs per arm. These are the reviewer's calculations.
    - 14a. Decided: yes (Casey, 2026-12-07; decision 28). Reopens decision 5. Should the eval gate extend `tools/runner-eval` instead of a new set of 20 curated cards? Recommended pick: yes. Run paired, with three repeats and a measured A/A noise floor, on a trigger. If accepted: no new 20-card set is curated, and the companion PRD adds its spoke-build tasks to the same set (its F15).
    - 14b. Decided: yes (Casey, 2026-12-07; decision 29). Reopens decision 3. Should the gate flag a regression only above the measured noise floor, in place of the 95% pass bar? Recommended pick: yes. Stay report-only until an A/A run shows a false-flag rate of 5% or less. If accepted: the gate catches only large regressions, and the 95% and 1.15 x bars of decision 3 become reported figures, not pass bars. For the eval gate, the 14 days of report-only in decision 3 and N3 become a minimum: the gate leaves report-only only when the A/A condition also holds.
    - 14c. Decided: yes (Casey, 2026-12-07; decision 30). Reopens decision 4. Should the caps of USD 25 per run and USD 150 a month be set again from measured figures? Recommended pick: yes, after phase R measures tokens per task, and the price where metered. If accepted: decision 4's caps stay in force until then, and they stop a full run before it ends (section 9).
15. Four parts. They reopen decisions 8, 9 and 10 (the contract format, `## DEPS` and the merge slot) and phase 6.
    - 15a. Decided: yes (Casey, 2026-12-07; decision 31). Reopens decision 9. Should dependency edges stay in `card-state.v1` (`depends_on`, `parent`, `fork_reason`) instead of a new `## DEPS` section? Recommended pick: yes. If accepted: R6's `## DEPS` section is withdrawn. The companion PRD's F4 depends on this part.
    - 15b. Decided: yes (Casey, 2026-12-07; decision 32). Should the frontier, overlap and lease work of phase 6 move to the work-topology plan, which already specifies dispatch readiness, overlap refused at admission and the runner lease? Recommended pick: yes. If accepted: those parts of G6 and R6 are delivered by that plan, of which one unit is built.
    - 15c. Decided: yes (Casey, 2026-12-07; decision 33). Reopens decision 8. Should `## CONTRACT` be deferred for hub work? VERIFY lines already carry the contract. Recommended pick: yes. If accepted: G5, R5 and phase 5 are deferred. Phase 6, which builds on phase 5, then needs a new base unless 15b moves its work to the work-topology plan.
    - 15d. Decided: yes (Casey, 2026-12-07; decision 34). Reopens decision 10. Should the per-repository merge slot be dropped unless a repository lacks up-to-date branch protection? Recommended pick: yes. If accepted: G6's one-writer clause rests on up-to-date branch protection. The work-topology plan specifies no merge slot.
16. Decided: yes, drop it (Casey, 2026-12-07; decision 35). Reopens decision 7 and phase 4 (the signal hook). Should the gateway emitter be dropped, so that phase 4 uses the signals the hub already holds? "The canary spoke" in decision 7 is a customer spoke under ADR-016. Recommended pick: yes, drop it. If it is kept, the first spoke to switch it on is the operator's own tenant (question 21c) and the content rule is an allowlist of fields. If accepted: R4 is withdrawn. G4 narrows to release state, restarts and rollout snags, which the hub already holds. Phase 7 loses the fingerprints it was to read from phase 4, and question 17 proposes lessons in their place.
17. Decided: yes (Casey, 2026-12-07; decision 36). Changes R7 and phase 7. Should a repeated failure file or touch a lesson instead of opening a card, by extending the sweep's existing lesson capture for failed runs? Recommended pick: yes, and the phase waits for the distiller to leave dry run. If accepted: R7 files a lesson, not a draft card, and the phase 7 predicate and its counter `signalCardsOpened` change to match.
18. Three parts. They reopen decision 11 (the skip list). Its premises for usability, UI, visual parity, real user monitoring and performance did not hold (section 4).
    - 18a. Decided: yes (Casey, 2026-12-07; decision 37). Should the skips be confirmed for the hub's own coding path only, with the checks for software built for end users moved to the companion PRD? Recommended pick: yes. If accepted: those rows stay Skip in section 4, the companion PRD's F6 and F7 and its question 10 carry the checks, and run cost and elapsed time go to the run ledger if 19b is accepted.
    - 18b. Decided: no (Casey, 2026-12-07; decision 38). Should this module add usability or visual checks for Pulse's own UI? Recommended pick: no. Leave them to the next Pulse PRD.
    - 18c. Decided: not now (Casey, 2026-12-07; decision 39). Should the workbook's soak test, a prolonged run to find leaks, be adopted? Recommended pick: not now. No finding in this review calls for it, and SSF's soak per flag is unchanged.
19. Three parts, all new.
    - 19a. Decided: yes (Casey, 2026-12-04; decision 23). Should a new phase R come before every other phase, so that the coding path completes and reports usage first? Recommended pick: yes. It depends on the companion PRD's question 3, which picks the model path for coding runs and a fallback for the proof runs. Under its options (c) and (d), tenant runs may use a different path from hub runs. (v0.4) That question is decided too (2026-12-04): option (a), so coding turns stay on the hub gateway's subscription sign-ins on this hub, and option (d) is used for one metered control run. If accepted: no other SF phase starts until one hub run completes and its tokens and requests are read back.
    - 19b. Decided: yes (Casey, 2026-12-07; decision 40). Should phase 1 be reshaped as the run ledger, covering hub and tenant routes? Recommended pick: yes. If accepted: R1 gains usage and tenant routes. The companion PRD's F12 rests on it and adds only its own fields: a build id over its runs and review, the count of coder runs, the target, the track, change rounds and the join to the acceptance.
    - 19c. Decided: yes (Casey, 2026-12-07; decision 41). Should N4 be reworded so that mutable state may live in existing Control API tables, with audit events recording transitions only? Recommended pick: yes. The companion PRD's N4 already lets mutable state use existing Control API tables.
20. Decided: the recommended pick (Casey, 2026-12-07; decision 42). New. Where does playbook text for the coder live, and does phase 3 run before the eval gate? Recommended pick: the text lives in the runner-composed brief and the target repository's instruction file, the gateway pack carries the reviewer rubric only, and phase 3 runs before phase 2. If accepted: R3 and G3 change so that the pack ships the reviewer rubric only, and the coder playbooks ship in the brief and the repository's instruction file. Phase 3 loses its "phase 2 eval shows no regression" predicate, and the first rubric ships unmeasured. Phase 3 then builds on phase 1, not phase 2, and the order in section 6 puts playbooks before the eval gate. (v0.4) Related work that this PRD did not cite: `docs/plan/pstack-practices-plan.md` (`brightwire-ai/axle#1575`, merged 2026-12-01) plans engineering playbooks and a Class and a Playbook line on runner briefs; `your-org/packs-repo#396` (merged 2026-12-04) vendors engineering skills into hub pack 0.3.90, among them `wayfinder`, `to-spec` and `to-tickets`; `your-org/packs-repo#397` (merged 2026-12-04) ships coder-dispatch 1.5.0, which requires a Playbook line on a coding brief; and `brightwire-ai/axle#1604` (an open draft) would have the Control API refuse a pull-request runner brief with no Class line or no valid Playbook line.
21. Four parts.
    - 21a. Decided: yes (Casey, 2026-12-07; decision 43). Reopens decision 13. Should the sweep comment dedupe be fixed now, as its own small change, instead of waiting for phase 6? Recommended pick: yes.
    - 21b. Decided: yes (Casey, 2026-12-07; decision 44). New. Should a runner heartbeat be added now, so that a dead run frees its lease in minutes? Recommended pick: yes. If accepted: the heartbeat and its reclaim predicate leave phase 6.
    - 21c. Decided: yes (Casey, 2026-12-07; decision 45). Reopens the rollout shape. Should the first spoke that switches on an SF opt-in be the operator's own tenant? ADR-016 sends every spoke chart, image and pack candidate to the customer canary first, and it rejected the operator's tenant as the roster canary. Switching on an opt-in is a per-spoke values change, which ADR-016 does not order. Its decision 4 sends a path the roster canary does not run to the first spoke in order that runs it. No spoke runs an SF opt-in yet, so decision 4 names no spoke for it. The operator's tenant is the next spoke in order after the canary. Recommended pick: yes. If accepted: a release that carries SF code still lands on the customer canary first, switched off, in its window. The opt-in is switched on first on the operator's tenant, and ADR-016 is not amended.
    - 21d. Decided: yes (Casey, 2026-12-07; decision 46). New. Should each soak in section 8 be read over a date range from the report, in place of the newest 200 runs? Recommended pick: yes. It needs the date range that question 19b adds. If accepted: a soak can be read only once the reshaped phase 1 ships, so no chart default moves before then.

### 10.2 Decisions (2026-12-04, Casey)

The platform owner was given a first batch of eight decisions, D1 to D8, in the hub-admin Claude Code session on 2026-12-04 and answered "yes to all. proceed". Five of them bind this PRD and are recorded here (D1, D2, D4, D7 and D8), with one rule from the sequence the platform owner approved. Numbering continues from 21. The other three are recorded in the companion PRD's section 10: D3, the first tenant (its question 9); D5, how a tenant routine pull request leaves draft (its question 11); and D6, the lane defaults (its questions 5 and 7). Every question of section 10.1 other than 19a stays open and goes to the platform owner as a second batch before the phase that needs it.

22. Go (D1). Decided: this PRD and the companion PRD are accepted as the basis to build. SF may start before the SSF PRD is formally accepted and closed.
23. Model path (D2: question 19a, and the companion PRD's question 3). Decided: coding turns stay on the hub gateway's subscription sign-ins on this hub (the platform owner's choice of 2026-11-20, hub Planka card `1912132540232107281`), and that path is repaired and measured first, so phase R comes first. The usage record is requests and tokens, with cost recorded as unknown; one metered control run, with its tier named on its card, gives one priced figure; and the runner-quality PRD, whose approved v0.2 says runner calls stay on the API proxy, is amended to match.
24. Merges (D4). Decided: the governed merge gate is repaired before further SF and lane merges. For SF and lane changes on core paths, and for runner path-policy changes, the approval of record is the hub admin's, given through a hub-admin assistant session (the operator seat of ADR-006, which `your-org/fleet-repo:policies/hub-admin.yaml` grants merges of class a, b and core when green), on two conditions: that session did not write the change, and the reviewer approved the head commit.
25. Plan and cards (D7). Decided: one joint implementation plan for SF and the lane, at `docs/plan/software-factory-and-build-lane-plan.md` (not written yet), is written by the hub-admin seat and reviewed on a different model family, and the hub agent cuts the SF phase 1 cards from it with the vendored `to-tickets` skill (`your-org/packs-repo#396`). The plan's first wave is cut by hand from the PRD rows: the path repair and three proof runs (a hub route, the route of the operator's own tenant, and a usage read-back).
26. Scope of "fleet-wide" for this program (D8). Decided: for now it means this hub and the spokes that run a gateway on it, three of the six roster spokes on 2026-12-04 (`your-org/fleet-repo:roster.yaml`; hub fleet status, read 2026-12-04), with paused spokes joining when they are resumed and the two Azure installations as a follow-on track with their own proof, adoption and soak. Still open: which installation is authoritative for the one tenant that runs both on this hub and on its own Azure hub.
27. Proof runs per flag. Decided, as part of the sequence the platform owner approved: each SF flag is enabled on the hub with a proof run on a hub route and on a tenant route. The reason is that a hub flag is hub-wide and reaches every tenant's coding route when it syncs (section 8.1).

### 10.3 Decisions (2026-12-07, Casey)

The platform owner was given the second batch, the open questions of section 10.1 and of the companion PRD's section 10, each with a recommended pick, in the hub-admin Claude Code session, and on 2026-12-07 answered "proceed with your recommendations". Numbering continues from 27. Decisions 28 to 46 are the recommended picks, and each question in section 10.1 states what follows from its answer. Decision 47 answers a question raised on hub card SSF-F1-GATE (`1922821964066457565`) about F1 of the SSF PRD. The companion PRD records its own answers in its section 10.

28. Question 14a. Decided: yes. The eval gate extends `tools/runner-eval`, paired, with three repeats, a measured A/A noise floor and a trigger. No new 20-card set is curated.
29. Question 14b. Decided: yes. A regression is flagged only above the measured noise floor. The gate stays report-only until an A/A run shows a false-flag rate of 5% or less, and for no less than 14 days.
30. Question 14c. Decided: yes. The caps of decision 4 hold until phase R has measured tokens per task, and the price where metered. Then they are set again from those figures.
31. Question 15a. Decided: yes. Dependency edges stay in `card-state.v1` (`depends_on`, `parent`, `fork_reason`). There is no `## DEPS` section.
32. Question 15b. Decided: yes. The frontier, overlap and lease work moves to the work-topology plan.
33. Question 15c. Decided: yes. `## CONTRACT` is deferred for hub work, and with it G5, R5 and phase 5.
34. Question 15d. Decided: yes. There is no per-repository merge slot unless a repository lacks up-to-date branch protection.
35. Question 16. Decided: yes, the gateway emitter is dropped. Phase 4 uses the signals the hub already holds, and R4 is withdrawn.
36. Question 17. Decided: yes. A repeated failure files or touches a lesson, not a card. Phase 7 waits for the distiller to leave dry run.
37. Question 18a. Decided: yes. The skips are confirmed for the hub's own coding path only. Checks for software built for end users belong to the companion PRD.
38. Question 18b. Decided: no. This module adds no usability or visual checks for Pulse's own UI.
39. Question 18c. Decided: not now. The workbook's soak test is not adopted, and SSF's soak per flag is unchanged.
40. Question 19b. Decided: yes. Phase 1 is the run ledger, for hub and tenant routes, with usage and a date range.
41. Question 19c. Decided: yes. Mutable state may live in existing Control API tables, and audit events record transitions only (N4).
42. Question 20. Decided: the recommended pick. The coder's playbook text lives in the runner-composed brief and the target repository's instruction file, the gateway pack carries the reviewer rubric only, and phase 3 runs before phase 2.
43. Question 21a. Decided: yes. The sweep comment dedupe is fixed now, as its own small change.
44. Question 21b. Decided: yes. A runner heartbeat is added now, so that a dead run frees its lease in minutes.
45. Question 21c. Decided: yes. The first spoke to switch on an SF opt-in is the operator's own tenant. A release that carries SF code still lands on the customer canary first, switched off.
46. Question 21d. Decided: yes. Each soak is read over a date range from the report, once the reshaped phase 1 ships.
47. Runner work on a pull request (hub card SSF-F1-GATE). Decided: yes. Before this decision, F1's merge gate counted a hub pull request as runner work only when the fleet App opened it. Now a pull request also counts when any of its commits carries the runner's identity, whoever opened it. The runner's identity is its git author or committer name or email, or the fleet App's GitHub login. A commit that GitHub itself made and verified, such as the merge from the base branch that "Update branch" writes, does not count. When the commit list cannot be read, the pull request counts as runner work. The explicit merge route, `REVIEW_AUTO_MERGE` and the `axle/independent-review` status apply the same test. Wave 0 card R15 builds it.

## 11. Sources

Workbook: Casey's attached spreadsheet, four sheets, read in full on 2026-12-03.

Axle:

- `brightwire-ai/axle:docs/prd/secure-software-factory-prd.md` — SSF flags, current state, rollout shape
- `brightwire-ai/axle:docs/prd/agent-runner-work-topology-prd.md` — the independent reviewer
- `brightwire-ai/axle:docs/prd/openclaw-runner-quality-prd.md` — names `tools/runner-eval` as the frozen task set and rules out a second suite (v0.3: v0.2 read it as "no frozen runner benchmark exists")
- `brightwire-ai/axle:docs/prd/context-management-prd.md` — 40k and 80k context operating point
- `brightwire-ai/axle:docs/prd/mempalace-memory-prd.md` — agent memory
- `brightwire-ai/axle:docs/prd/fleet-self-improvement-prd.md` — lesson record and promotion path
- `brightwire-ai/axle:docs/prd/pm-workflow-mvl-prd.md` — card and driver loop
- `brightwire-ai/axle:.github/workflows/ci.yml` — CI jobs and the draft-skip rule
- `brightwire-ai/axle#1612`, `#1613`, `#1614` — SSF phases 7 to 9. `your-org/fleet-repo#1411`, `#1412`, `#1413` — hub enablement

Added in v0.3 (read at axle `7697c62`, agent-packs `73f079a`, your-org-fleet `8ed22400`):

- `brightwire-ai/axle:docs/prd/spoke-build-lane-prd.md` — the companion PRD
- `brightwire-ai/axle:services/runner/src/verify-commands.mjs`, `llm.mjs` and `coding-turn.mjs` — who runs VERIFY, what the coder receives, the coding turn
- `brightwire-ai/axle:services/control-api/src/card-dispatch.js`, `runners.js`, `reviews.js`, `runner-metrics.js`, `model-tiers.js`, `sweep.js`, `lessons.js`, `schema.sql`, `fleetstatus.js`, `gateway-alerts.js` and `rollouts.js` — the card contract, run record, review, report, model tiers, sweep, lessons, tables, and the signals the hub holds
- `brightwire-ai/axle:tools/runner-eval/README.md` and `brightwire-ai/axle:tools/modeleval/README.md` — the existing eval harnesses
- `brightwire-ai/axle:.github/workflows/build-images.yml` — per-service unit tests on pull requests
- `brightwire-ai/axle:docs/architecture/secure-software-factory.md` — branch protection follow-ups
- `brightwire-ai/axle:charts/axle-hub/values.yaml` and `brightwire-ai/axle:charts/axle-spoke/values.yaml` — chart defaults
- `your-org/fleet-repo:hub/values.yaml` at `8ed22400` — live flag values and the egress rollback note
- `your-org/packs-repo:schemas/card-state.v1.json` and `your-org/packs-repo:hub/pack.yaml` — card state fields, the distiller schedule
- `ADR-016` and `brightwire-ai/axle:docs/operations/canary-spoke.md` — the roster canary is a customer spoke, release candidates land there first, and decision 4 names the coverage canary
- `brightwire-ai/axle:docs/plan/agent-runner-work-topology-plan.md` — the plan units and which are built
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` — roster order
- `brightwire-ai/axle:services/control-api/src/repos.js` — independent verification on the merge route
- The hub spend report and the hub runner list, read 2026-12-03 — run cost and run outcomes
- `brightwire-ai/axle#1619` — the board summary's comment read
- `your-org/fleet-repo#1370` — coding turns moved to the hub gateway subscription path
- <https://github.com/cursor/plugins> (pstack README and eval playbook, read 2026-12-03) — 22 playbooks; no pass-rate bar
- <https://raw.githubusercontent.com/gastownhall/beads/main/CHANGELOG.md> and <https://beads.gascity.com/cli-reference/lint.md> (read 2026-12-03) — compaction notes in 1.3.4; `bd lint`

Beads (all read 2026-12-03, documentation version 1.3.4):

- <https://beads.gascity.com/> — what it is: "Dependency-aware, Dolt-backed issue tracker built for AI coding agents"
- <https://beads.gascity.com/core-concepts/index.md> — How Beads Works: the ready frontier, edge types, hash IDs, formula to molecule, sync
- <https://beads.gascity.com/core-concepts/issues.md> and <https://beads.gascity.com/core-concepts/dependencies.md> — issue model, `blocks`, `discovered-from`, cycle detection
- <https://beads.gascity.com/core-concepts/hash-ids.md> — hash IDs and hierarchical IDs
- <https://beads.gascity.com/core-concepts/sync-concepts.md> — Dolt is the source of truth; JSONL is an export
- <https://beads.gascity.com/core-concepts/metadata.md> — execution hints as advisory metadata, read before spawning
- <https://beads.gascity.com/architecture/dolt.md> — embedded and server modes, `bd compact` behavior in v1.3.2 and earlier
- <https://beads.gascity.com/multi-agent/coordination.md> — atomic claim, lease and heartbeat, merge slots
- <https://beads.gascity.com/workflows/gates.md>, <https://beads.gascity.com/workflows/molecules.md>, <https://beads.gascity.com/workflows/wisps.md> — gates, molecules, wisps
- <https://beads.gascity.com/llms.txt> — page index, including the recovery pages
- <https://github.com/gastownhall/beads> README (raw) — features, `bd prime`, `bd remember`, compaction, MIT license

## 12. Changelog

- 2026-12-03 — v0.1 draft, PR linked from the SF-PRD card
- 2026-12-03 — v0.2 Approved. Casey decided section 10 questions 1 to 13 as recommended.
- 2026-12-03 — v0.3 draft. Corrections after review: current-state rows re-read against the code and the live values, skip-list premises corrected, measured cost figures added, and plan changes proposed in sections 8.1 and 10.1 for the platform owner. The companion Spoke build lane PRD is added in the same pull request. Docs only.
- 2026-12-04 — v0.4. Accepted as the basis to build by Casey. Question 19a decided and decisions 22 to 27 recorded (section 10.2). Facts corrected in place: the runner history and its causes, the merge classes, and the governed merge. Docs only.
- 2026-12-07 — v0.5. Casey decided every open question of section 10.1 at its recommended pick, and decided that a pull request with runner commits counts as runner work for F1 (decisions 28 to 47, section 10.3). Notes in place mark the goals, requirements and earlier decisions that those answers change. Docs only.
