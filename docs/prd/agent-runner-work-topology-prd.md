# High-performance agent-to-runner work topology: product requirements

| Field | Value |
|---|---|
| Status | draft v0.2 (P0 research; work-loop amendments accepted by Casey 2026-11-10) |
| Author | Carlos / main, from governed repository and operational evidence |
| Critic | reviewer persona on the premium review lane, different model family |
| Plan | `docs/plan/agent-runner-work-topology-plan.md` (written after this PRD is approved) |
| Card | Hub Planka `1904595090941150505` (PRD), `1905395601567122645` (v0.2 amendments) |
| Date | 2026-11-09, amended 2026-11-10 |
| Cost estimate | dev: USD 650–1,300 model spend, 130–190 engineering hours, 20–32 runner-hours · run: USD 10–50/month incremental plus review-runner spend per review (section 9) |

## 1. Problem and goals

Axle's core coding path currently has three actors: the fronted `main` seat remains accountable, the persistent `engineering` seat owns technical implementation work, and an isolated Control API runner produces the pull request. Planka is intended to be the coordination bus. The design is sound only when each layer adds distinct value. In current operation, a cold-executable card can be sent through both Main and Engineering, two dispatchers can race, comments arrive after admission rather than locking it, and a successful runner can be followed by redundant work on the same branch. Conversely, skipping Engineering for an ambiguous card can send an oversized or malformed brief directly to a one-hour runner. Sources: `brightwire-ai/axle:docs/prd/spoke-project-workflow-prd.md`, `brightwire-ai/axle:services/control-api/src/card-dispatch.js`, `brightwire-ai/axle:services/control-api/src/reporting.js`, and hub cards `1900953321288501118` and `1901220501674526227`.

The product must make the shortest safe path automatic: a dispatch-ready card goes directly from its accountable owner to one runner; a card whose files are not yet known gets a read-only scout run that proposes them; a goal that is really several cards transfers once to Engineering, which splits it and owns those generations. A different reviewer evaluates the result. Planka remains the authoritative coordination record; the Control API keeps only the atomic execution lease and runner ledger needed to prevent races, and mirrors every execution transition back to the card.

One dispatcher and one lease are necessary and not sufficient. Casey's bar (2026-11-10) is that a card handed to the runner turns out as well as the same task handed to Claude Code, Codex or Cursor. Those tools are good because of the loop around the model: the agent explores the checkout before it edits, one session carries through every correction, checks are run and fixed before anyone reviews, the agent asks when the brief is unclear, a person can stop or redirect it, and the review has read the code. v0.1 specified none of that. The two cards that produced this document show the cost: two documents took five runners and about twelve reviewer verdicts, one runner opened a second pull request although the card named the existing branch, one brief was cut at the card-body limit and the runner guessed the rest, and the reviewer approved a head that did not exist yet and later approved a file it had reported it could not read. Sources: hub cards `1904595090941150505` and `1904603016237942148` (all comments), `brightwire-ai/axle#1384`.

This document owns the loop between a card, its runner, its checks and its review: routing, states, the lease, the correction context and the review contract. The runner-quality PRD (`docs/prd/openclaw-runner-quality-prd.md`, merged as `brightwire-ai/axle#1413` on 2026-11-10; approved v0.2 by Casey on 2026-11-20) owns what happens inside the Job: engine, tools, repo map, compaction, model routing and providers. Both are scored on one benchmark, `tools/runner-eval`.

| Goal | Evidence of success |
|---|---|
| G1 | Zero duplicate active runners for the same card, branch and dispatch generation in admission and concurrency tests, and zero duplicate runner incidents during the evidence-gated short canary (R4). |
| G2 | Every coding card follows exactly one path: direct fast path or Engineering-owned path; no card has both Main and Engineering as dispatchers in one generation. |
| G3 | Planka shows current owner, dispatch generation, active runner, terminal result, review verdict, next action and stale state without requiring session history. |
| G4 | Runner output is never fire-and-forget: 100% of terminal results produce a card report and either a review, a bounded correction, or a named blocker. |
| G5 | Projects do not go stale: terminal runner events are reflected within 60 seconds; review waits are detected within the configured threshold; every wake produces one durable board action or an intentionally-idle record. |
| G6 | Coordination is cheap: deterministic admission, state transitions, duplicate suppression, check-fix loops and stall detection call no model. The headline measure is cost per accepted result (G8); the coordination-model token share (target below 15% of project tokens) is kept as a diagnostic. |
| G7 | Review is independent and valid: the implementer and Engineering never approve their own output; every verdict names an existing head SHA and carries evidence; the reviewer catches at least 80% of seeded defects in the canary; requested premium reviews run on the premium review lane and record model tier and evidence. |
| G8 | Outcome parity, in Casey's order (quality, then cost per accepted result, then latency). On the frozen `tools/runner-eval` tasks run end to end through the board (card, dispatch, runner, checks, review), the accepted-result rate is at least that of the best of Claude Code, Codex and Cursor on the same tasks, and median USD and wall time from Ready to accepted pull request stay within the multiples Casey sets on `brightwire-ai/axle#1413` (OR-Q1). |
| G9 | The loop is short: median one runner session and one review verdict per accepted pull request, zero human touches on a direct card, and first-pass acceptance no lower than the R0 baseline. The baseline case is this PRD's own cards (five runners, about twelve verdicts, two documents). |
| G10 | A runner is never left to guess or to run unattended in the wrong direction: an unclear brief produces one question on the card, and a person or the dispatch owner can cancel or redirect a running card within 60 seconds. |

Non-goals: replacing Planka; making Planka a transactional job queue; allowing runners to dispatch runners; automatic merge of core or human-gated changes; using chat or session history as project state; building a general DAG runtime; changing what runs inside the Job (engine, tools, model routing), which is `brightwire-ai/axle#1413`.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Board doctrine | Planka is the coordination bus; cards carry cold-readable briefs, exclusive OWNS, mandatory reports, independent reviews and deterministic stale detection. | `brightwire-ai/axle:docs/prd/spoke-project-workflow-prd.md` |
| Delegation | Persistent Engineering is for durable domain ownership; code always lands through coding runners; requester remains accountable. | `your-org/packs-repo:spoke-base/skills/delegation-tiers/SKILL.md` |
| Coder ownership | `coder-dispatch` currently says Engineering owns `lane:coder` cards and Main hands the card to Engineering, which dispatches, monitors and handles one retry. | `your-org/packs-repo:spoke-base/skills/coder-dispatch/SKILL.md` |
| Card-first admission | The Control API reads BRIEF, SCOPE, VERIFY and BUDGET from the card, hashes normalized content, builds a runner brief and chooses the card branch. | `brightwire-ai/axle:services/control-api/src/card-dispatch.js` |
| Runner execution | Runner records carry card id, branch, status, budget, timeout, OWNS and result; lifecycle is queued → running → succeeded/failed/timed-out. | `brightwire-ai/axle:services/control-api/src/runners.js` |
| Card reporting | Every runner state is posted as `## REPORT coding-agent`; success can move the card to QA and non-recoverable failure to Blockers. Posting is fire-and-forget relative to runner admission. | `brightwire-ai/axle:services/control-api/src/reporting.js` |
| Event loop | Fast path coalesces new reports/reviews/comments per card, suppresses duplicate in-flight turns and wakes the owner. | `brightwire-ai/axle:services/control-api/src/fastpath.js` |
| Stale loop | The deterministic sweep detects no-report, coder failure, QA wait, overlap and near-done without a model, with one bounded recovery turn. | `brightwire-ai/axle:services/control-api/src/sweep.js` |
| Review | Reviewer opens evidence, never edits, posts one verdict, caps changes at two cycles and requires merged-result verification before Done. | `your-org/packs-repo:spoke-base/skills/critical-review/SKILL.md` |
| Work topology | Four shapes exist; the board is the bus, ownership is exclusive, and coding cards bind to runners while reviewers remain separate. | `your-org/packs-repo:spoke-base/skills/work-topology/SKILL.md` |
| Existing-PR repair | Merged 2026-11-10. SCOPE `pr:` or `branch:` makes the runner check out that head, confirm the pull request is open and the head matches, and push normally without opening a second pull request. Before that merge a card naming an existing branch still minted its own `card/<id>` branch (`brightwire-ai/axle#1384`). | `brightwire-ai/axle#1379`; `brightwire-ai/axle:services/runner/src/runner.mjs` |
| Partial work | Merged 2026-11-10. In-scope work is checkpointed to the branch about every 180 seconds on a draft pull request. A timeout or non-zero exit keeps the branch and reports `failed`; out-of-scope files are dropped and in-scope files kept. The runner row has no `partial` status. | `brightwire-ai/axle#1411`; `brightwire-ai/axle:services/runner/README.md` |
| Correction context | A later run of the same card starts a new process with no transcript. It receives a `## Previous run` block with runner id, status, error class, spend and pull request. Reviewer findings, the diff and failing check output are not passed. | `brightwire-ai/axle:services/control-api/src/card-dispatch.js`; `brightwire-ai/axle:services/runner/src/llm.mjs` (`composeBrief`) |
| Checks | The runner does not execute VERIFY; the lines appear as text in the brief and as unchecked boxes in the pull-request body. Nothing reads CI after the push. Success is exit 0 plus at least one in-scope changed file. A draft adds runner-executed VERIFY that fails closed. | `brightwire-ai/axle:services/runner/src/llm.mjs` (`llmFinish`); `brightwire-ai/axle#1398` (draft) |
| Exploration | The coder gets the card text, the paths and fixed rules. There is no plan step, no repo map and no read-only mode; a card must name its files before dispatch. | `brightwire-ai/axle:docs/plan/runner-harness-parity-plan.md` |
| Mid-run control | The only mid-run signal is the checkpoint progress post. There is no question state, no steer and no cancel route; only the timeout sweep deletes a Job. A draft adds hub cancel. | `brightwire-ai/axle:services/control-api/src/runners.js`; `brightwire-ai/axle#1062` (draft) |
| Card body | The card body is cut to 7,500 bytes when the brief is built. | `brightwire-ai/axle:services/control-api/src/card-dispatch.js` |
| Timeouts | Card default and chart ceiling are 3,600 seconds. The `coder-dispatch` skill still says 600 by default with an 1,800 ceiling. | `brightwire-ai/axle:services/control-api/src/card-dispatch.js`; `brightwire-ai/axle:charts/axle-hub/values.yaml`; `your-org/packs-repo:spoke-base/skills/coder-dispatch/SKILL.md` |
| Review in practice | On this PRD's cards the reviewer approved while the runner was still running, reported twice that the plan file was too large for its repository read tool, then approved the same file, and repeated one approval four times. Nothing refused those verdicts. A review wait is flagged after 24 hours. | Hub cards `1904603016237942148`, `1904595090941150505` |
| Benchmark | `tools/runner-eval` holds frozen replay tasks graded by gold tests, with a gap list against Claude Code, Codex and Cursor. | `brightwire-ai/axle#1412` (merged 2026-11-10) |
| Atomic admission | A draft implements one active runner per tenant, card and branch in the database. It was opened before this PRD was approved, from hub card `1904603710437197202` (ENG-IDEM-01, Human Review on the Hub Operations board), which is not linked from this PRD's cards. | `brightwire-ai/axle#1386` (draft) |

The missing invariant is atomic runner admission. Planka comments are valuable audit events but cannot prevent two actors from reading the same card before either comment is visible. `runners.js` validates card identity and branch binding, but the reviewed source does not establish a partial uniqueness constraint for active rows keyed by card and branch. The card therefore cannot be the lock without a compare-and-set facility. The Control API must own the short-lived execution lease while Planka owns workflow intent and human-visible state.

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Can Planka comments alone prevent duplicate runners? | No. Reports are posted from the runner lifecycle after admission and are deliberately non-fatal; two dispatchers can race. `reporting.js`. | answered |
| Q2 | When does Engineering add value? | When a card is not dispatch-ready: repository discovery, exact-path selection, decomposition, policy/branch preflight, timeout sizing, or correction after review. A cold-executable card does not require another persistent-seat turn. `delegation-tiers`, `coder-dispatch`, `work-topology`. Narrowed in v0.2: discovery and path selection move to the scout run (Q6); Engineering keeps decomposition. | answered |
| Q3 | Who reviews runner output? | A different reviewer/model family. Engineering may perform operational verification but cannot approve its own work. `critical-review`. | answered |
| Q4 | Can Planka remain the source of truth while admission uses a Control API lease? | Yes, confirmed by Casey 2026-11-09: Planka owns workflow intent and human-visible state; the Control API owns only the short-lived atomic execution lease and runner execution facts, and must mirror/reconcile those facts back to Planka. See section 10. | answered |
| Q5 | What performance target matters most: minimum latency, minimum spend, or maximum quality? | Confirmed by Casey 2026-11-09: hard safety and quality gates first; then minimize total cost per accepted result; then latency. Correctness/safety remain hard gates. See section 10. | answered |
| Q6 | Who should find the files a card touches? | The agent with the checkout. Engineering has no repository credentials (X1), so path selection by Engineering is done without the code. Claude Code, Codex and Cursor explore in the checkout before editing. Accepted by Casey 2026-11-10: a read-only scout run does it. `runner-harness-parity-plan.md` §4. | answered |
| Q7 | Can a correction continue the previous run? | The branch, yes, since `#1379` and `#1411`. The transcript, no. The card must therefore carry what the next run needs: the previous report, the reviewer's findings and the failing check output. | answered |
| Q8 | Is a different model family enough to make a review trustworthy? | No. The reviewer on this PRD's cards was independent and still approved a nonexistent head and an unread file. Validity needs deterministic checks on the verdict and a reviewer that can read and run the code. Hub card `1904603016237942148`. | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/prd/spoke-project-workflow-prd.md` — established Planka-bus doctrine, runner and review loops, stale detection and token-free supervision.
- `brightwire-ai/axle:services/control-api/src/card-dispatch.js` — established card parsing, content hash, branch and runner-brief construction.
- `brightwire-ai/axle:services/control-api/src/runners.js` — established runner lifecycle, validation, card fields, branch shape and execution ledger.
- `brightwire-ai/axle:services/control-api/src/reporting.js` — established automatic card reports and their non-blocking/fire-and-forget behavior.
- `brightwire-ai/axle:services/control-api/src/fastpath.js` — established event coalescing, wake suppression and bounded turns.
- `brightwire-ai/axle:services/control-api/src/sweep.js` — established deterministic stall rules and bounded recovery.
- `your-org/packs-repo:spoke-base/skills/coder-dispatch/SKILL.md` — established current Engineering-owned dispatch procedure and correction limit.
- `your-org/packs-repo:spoke-base/skills/delegation-tiers/SKILL.md` — established self-first routing and persistent-specialist criteria.
- `your-org/packs-repo:spoke-base/skills/critical-review/SKILL.md` — established independent review and evidence requirements.
- `your-org/packs-repo:spoke-base/skills/work-topology/SKILL.md` — established topology selection, exclusive ownership and board-as-bus rule.
- `brightwire-ai/axle#1379` — established ongoing work for existing-PR branch reuse.
- Hub cards `1900953321288501118`, `1901220501674526227` — operational evidence of concurrent duplicate dispatch on one card/branch.
- Added for v0.2: `brightwire-ai/axle:services/runner/src/runner.mjs`, `llm.mjs`, `coder-policy.mjs` and `README.md` — what the Job does before, during and after the coder; `brightwire-ai/axle:docs/plan/runner-harness-parity-plan.md` — gap list against the three baselines; `brightwire-ai/axle#1413` — runner-quality PRD and its boundary; `brightwire-ai/axle#1411`, `#1412`, `#1379` (merged), `#1398`, `#1386`, `#1062` (drafts); hub cards `1904595090941150505` and `1904603016237942148` with every comment — the loop as it actually ran.

### 3.3 Exit

`plan_ok`: the architecture already contains the required card parser, runner ledger, reporter, fast path, sweep and reviewer. The plan should change admission invariants and role routing rather than add another orchestration service.

## 4. Users and scenarios

- **Human operator:** asks Main for a project and sees one accurate Planka card per work unit, including owner, live runner, review state, blocker and next action.
- **Main:** remains accountable, makes product/risk decisions, and dispatches a card directly when a deterministic readiness check passes, or as a scout run when the goal is clear and the files are not. Once the card transfers to Engineering, Main cannot dispatch that generation. Main answers a runner's question or passes it to the human.
- **Engineering:** is used when one goal must become several cards, or spans repositories. It splits the work, becomes dispatch owner for those generations and handles what the automatic loops could not. It does not pick file paths without a checkout, and it does not review or merge its own output.
- **Coding runner:** works one card on one branch across every generation of that card. In scout mode it reads the checkout and writes a plan with proposed OWNS and VERIFY to the card, changing nothing. In execute mode it edits, runs the checks, fixes red checks, and may ask one question instead of guessing. It emits structured evidence and cannot create another runner.
- **Reviewer:** runs independently, on the requested review tier and a different model family, in a read-only checkout of the head it reviews. It reads the whole diff, runs the card's checks, and posts approve/changes/escalate with findings that name file and line.
- **Control plane:** atomically admits one active execution generation, mirrors all transitions to Planka, reconciles drift, and wakes owners only on actionable events.

Scenarios:
1. A complete named-file documentation fix passes readiness, so Main dispatches directly. Engineering is not woken. The runner reports, Reviewer decides, and the card closes after merged-result verification.
2. A clear goal lacks exact files and test boundaries. Readiness returns `scout`. A read-only run explores the checkout and posts `## PLAN` with the files it will touch, proposed OWNS and VERIFY, and what it will leave alone. The dispatch owner accepts it on the card and the execute generation starts on that plan. Engineering is not woken. If the plan shows several separate deliverables, the card goes to Engineering to be split.
3. Main and Engineering attempt the same generation concurrently. The first atomic lease wins; the second call returns the existing runner and creates no job, spend, comment duplication or branch race.
4. A runner times out with in-scope work checkpointed. The row is `partial`. The Control API continues the same branch on the same lease, inside the card budget, without waking a seat. A timeout with no progress, or a second one, goes to the dispatch owner, who narrows the card or moves it to Blockers.
5. Reviewer requests changes. The findings are stored as structured items. The next generation continues the same branch and receives the previous report, the findings and the diff. Reviewer re-verdicts on the new head; Engineering never approves.
6. A report cannot be posted to Planka. The execution still terminates; reconciliation retries the mirror, marks `reporting_degraded`, and the sweep wakes the accountable owner instead of pretending the card is current.
7. The pushed head fails a VERIFY command or CI. The log goes back to the runner on the same branch, up to the check-fix cap. Main, Engineering and Reviewer are not woken. The reviewer is woken once, on the first green head.
8. The brief contradicts the code, or was cut short. The runner posts one `## QUESTION`, the row becomes `needs-input`, the lease is released and the checkpoint kept. The owner's answer on the card resumes the same branch.
9. Casey sees a run heading the wrong way. Cancel stops the Job within 60 seconds, keeps the checkpoint and releases the lease. A corrected brief starts the next generation on the same branch.
10. A reviewer posts approve while the runner is still running, or names a SHA that is not the pull-request head. The Control API refuses the verdict and says why. A second verdict on the same head is dropped without a wake.
11. An epic has four cards with disjoint OWNS. Four runners work at once, each on its own branch and lease, up to the tenant's concurrency cap. An integration card depends on all four.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | Add a deterministic `dispatch-readiness` decision returning `direct`, `scout`, `engineering`, or `blocked` with reason codes. Direct requires repository-relative OWNS (exact paths or directory globs inside the repo policy), checkable VERIFY, dependencies Done, supported branch/PR target, allowed policy paths, one merge class, a task class and no active lease. `scout` is returned when the goal and repository are clear and OWNS or VERIFY are missing or too wide. `engineering` is returned only for multi-card or cross-repository work. | must | Unit fixtures cover every reason; same card text always yields the same decision. |
| F2 | Record one dispatch owner per generation: `main` or `engineering`. A transfer is a Planka state transition with author, reason and timestamp. The non-owner is refused before a Job exists. | must | Concurrent Main/Engineering tests produce one accepted owner and one deterministic refusal/existing-runner response. |
| F3 | Create an atomic active-runner lease keyed by tenant, card id, branch and dispatch generation, enforced by a database uniqueness invariant for queued/running states. | must | 100 concurrent identical POSTs create one runner row and one Job; all others return the same runner identity without added spend. |
| F4 | Bind a dispatch generation to the normalized card content hash, owner and branch. A terminal retry requires either an explicit fix-cycle transition or a changed content hash and records `supersedes_runner_id`. | must | Unchanged re-POST is idempotent; changed brief without generation transition is refused; explicit correction creates exactly one next generation. |
| F5 | Planka is the authoritative coordination record. Card state and structured comments expose dispatch owner, generation, active runner, branch, attempt, terminal result, PR/head, review id/verdict, next action and last transition. | must | A cold reader can determine the whole lifecycle from card + linked PR; no session history is required. |
| F6 | The Control API runner ledger is the execution authority only. Every state change is mirrored through a durable outbox with retry, dedupe key and reconciliation; reporting failure never disappears silently. | must | Fault-injection tests lose/retry Planka calls without duplicate comments and converge the card to the runner row. |
| F7 | Implement the adaptive route: direct for dispatch-ready cards; scout-then-execute for cards whose files are unknown; Engineering only for decomposition and cross-repository work. A card can never have two dispatch owners in one generation. | must | E2E fixtures prove exact cards go direct, a goal-only card goes through scout without an Engineering turn, and a multi-deliverable card requires Engineering ownership before dispatch. |
| F8 | Engineering's contract is bounded: decomposition into cards with disjoint OWNS, cross-repository ordering, budget sizing, and ownership of what the automatic loops escalate. It does not select paths without a checkout (scout does) and may not merely relay Main's brief. | must | Engineering report lists the cards created, their OWNS and dependencies, and the scout plan it worked from; empty relay is rejected. |
| F9 | Terminal runner output must enter a strong loop: green head → reviewer; red check → check-fix (F19); partial → continue (F21); question → owner (F20); terminal policy failure → Blockers; no fire-and-forget terminal state. | must | Every terminal row has a subsequent durable card action within the SLO or a sweep finding. |
| F10 | Reviewer independence is hard-enforced by persona and model-family separation. A user-requested premium review records `model_tier: review` (or the catalog's premium review mapping) and actual model evidence. | must | Self-review is refused; premium-review fixture shows selected tier/model in directive, review and card evidence. |
| F11 | A review changes verdict increments fix cycle and returns ownership to the same dispatch owner. Maximum two correction cycles; the third becomes Human Review. | must | State-machine tests cover approve, two changes and escalation, with no extra runner. |
| F12 | Fast path reacts to runner reports/reviews; hourly deterministic sweep remains the backstop. Quiet boards invoke no model. Wakes coalesce per card and cannot dispatch without the lease. | must | Event storms produce one bounded turn; quiet-board test records zero model calls; stale cards receive one durable action. |
| F13 | Deterministic gates run before any model: readiness, duplicate/lease check, policy paths, OWNS overlap, branch/PR validation, dependency status, merge class, budget and retry count. | must | Invalid work is rejected synchronously without runner or specialist tokens. |
| F14 | Context contract: a first generation receives the card sections, the accepted scout plan if one exists, and cited source pointers. A later generation also receives the previous run report, the reviewer's findings as structured items, the failing check output, and the answer to its question. Never Main's full transcript or all card history. | must | Prompt-size metrics and fixtures show bounded context; a correction fixture fails if the reviewer's finding is absent from the brief; cold execution succeeds from the card. |
| F15 | Add lifecycle telemetry: route chosen, reason, owner, generation, runner/model/tier, coordination tokens, execution tokens, spend, queue/run/review durations, duplicate suppressions, first-pass acceptance and stale recoveries. | should | Dashboard can compute all success metrics without parsing free-form chat. |
| F16 | One branch and one pull request per card across all generations. SCOPE `branch:` or `pr:` outranks the `card/<id>` default, and the lease key uses the resolved branch. Builds on merged `#1379`; must not weaken the lease or review rules. | must | A card naming an existing pull request never opens a second one; existing-head tests reject mismatched/closed/protected/fork heads. |
| F17 | Scout mode: a read-only runner generation that clones, searches and posts `## PLAN` (files to touch, proposed OWNS and VERIFY, what is left alone, size estimate, open questions). No branch, no commit, no pull request. The dispatch owner accepts or edits the plan on the card; acceptance fills OWNS and VERIFY and starts the execute generation. Risk class R0 and R1 cards on routine paths may auto-accept a plan that stays inside the repo policy. | must | A scout run leaves no ref on the remote; the execute brief contains the accepted plan; a goal-only fixture reaches a pull request with no Engineering turn. |
| F18 | Card continuity: generation N+1 checks out the branch generation N left, and F14's correction context is assembled by the Control API from the runner ledger and the stored review findings, not retyped by a seat. | must | A correction run's first commit sits on top of the previous head; no seat turn is needed to pass findings. |
| F19 | Check-fix loop with no seat: after a push the order is runner-executed VERIFY (`#1398`), then CI on the pull request, then the reviewer. A red VERIFY or red CI returns the log to the runner on the same lease, up to two rounds and inside the card budget. The reviewer is woken only on a green head, or on the last red head with the failure attached. | must | A fixture with a failing test reaches green with zero Main, Engineering or Reviewer turns; a third red round stops and reports. |
| F20 | Add runner state `needs-input`: the runner may post one `## QUESTION` (the question, the options it sees, its default), the checkpoint is kept and the lease released. The owner's `## ANSWER` on the card starts the next generation on the same branch. An unanswered question is a sweep finding. | must | A truncated-brief fixture produces a question, not a guessed result; answering resumes the branch. |
| F21 | Add runner state `partial` for a timeout or exit with in-scope work on the branch (the outcome `#1411` already produces). A `partial` row with progress since the last checkpoint continues automatically on the same lease, at most twice, inside the card budget. No progress, or the cap, goes to the dispatch owner. Units are no longer required to fit one runner window. | must | A long fixture finishes across two continuations with no seat turn; a stalled fixture stops after one. |
| F22 | Cancel and redirect: the dispatch owner, the accountable owner or a human can cancel a queued or running generation. The Job stops within 60 seconds, in-scope work is checkpointed, the lease is released and the card records who and why. A changed brief then starts the next generation on the same branch. Builds on `#1062`. | must | Cancel fixture: Job gone within 60 seconds, branch keeps the checkpoint, a new dispatch is admitted. |
| F23 | Verdict validity, enforced by the Control API: a `## REVIEW` is accepted only when the runner generation is terminal and the verdict names the current pull-request head SHA. One verdict per head; a repeat is dropped and wakes nobody. `blocked-tooling` on a head cannot be followed by approve on that head without new evidence. | must | Fixtures: approve during `running` refused; wrong SHA refused; duplicate approve produces no wake; approve after `blocked-tooling` on the same head refused. |
| F24 | The reviewer works in a read-only checkout of the reviewed head (a review runner, no push credential), reads the whole diff regardless of file size, and runs the card's VERIFY commands itself. | must | A 70 KB document and a multi-file change are both reviewed in full; the review records the commands it ran and their exit codes. |
| F25 | Verdict contract: approve states what was read and executed; changes lists findings as file, line, problem and required change, stored as structured items for F18. A verdict with no evidence is refused. | must | Schema test on verdicts; the correction brief shows the stored findings. |
| F26 | Seeded-defect review check: the canary includes cards whose gold diff carries a known defect. The reviewer's catch rate is reported per model. | should | Catch rate at least 80% before promotion (G7). |
| F27 | Card lint at write time, deterministic, with the fix named in the error: escaped newlines in section text, missing SCOPE fields, VERIFY lines that are not checkable, a card body over the dispatch cut (7,500 bytes), and a brief that carries the finished artifact. | must | The two false blockers recorded on card `1904595090941150505` are reproduced as fixtures and return a lint error instead of a blocker report. |
| F28 | A document or file a seat has already written is committed through the deterministic file-write task with no model. A runner brief states the goal and its sources, not the output. | must | A "write exactly the document below" card is refused by lint and accepted as a file-write task. |
| F29 | Parallel work is first-class: an epic fans out to cards with disjoint OWNS, each with its own branch, lease and runner, under a per-tenant concurrency cap; an integration card depends on them. OWNS overlap between active cards is refused at admission. | should | Four disjoint cards run concurrently; an overlapping fifth is refused; the cap queues the rest. |
| F30 | The route carries the task class defined by `brightwire-ai/axle#1413` (F13 there), so readiness selects the model class as well as the path. This PRD does not define the model table. | should | The runner row and the card show the class; a card with no class is not `direct`. |
| F31 | Lessons loop: a `changes` verdict, a refused verdict, a lint error and a `needs-input` question each produce a lesson candidate. Accepted lessons are proposed as a pull request to the repository's `AGENTS.md`, which every runner and review runner reads. | should | A repeated finding class appears once in `AGENTS.md` and its rate drops in the next canary window. |
| F32 | One program EPIC on Planka lists every card and pull request of the runner program (this PRD, `#1413`, `#1411`, `#1412`, `#1398`, `#1386`, `#1062`, `your-org/fleet-repo#1304`) with owner and state. A card's `plan` and `canonical_pr` fields are checked against the repository by the sweep; a pointer to a file that does not exist at that ref is a finding. | must | The sweep reports the stale plan pointer on card `1904603016237942148` as it stands on 2026-11-10. |
| N1 | Admission is fail-closed and transactional; no two active Jobs for the same lease key. | must | Database and API concurrency tests. |
| N2 | p95 dispatch admission under 5 seconds excluding repository fetch; p95 runner transition mirror under 60 seconds; p95 report/review wake under 2 minutes; an agent review wait is flagged after 15 minutes, a human review wait after 24 hours; cancel takes effect within 60 seconds. | should | Canary telemetry across the hub and canary-spoke canary periods (R4). |
| N3 | Cost per accepted result is reported per route and task class; duplicate-runner spend is exactly zero; the coordination-token share stays below 15% as a diagnostic. | should | Cost dashboard by lifecycle stage. |
| N4 | Tenant isolation, repo/path policy, secrets handling, approval and merge classes are unchanged or stricter. Scout and review runners get no push credential. | must | Security regression suite and independent review. |
| X1 | Out of scope: replacing Planka, a general DAG engine, autonomous core merges, giving Engineering repository credentials, and anything inside the Job that `brightwire-ai/axle#1413` owns (engine, tools, repo map, compaction, model table, providers). | must | Diff and plan contain none of these. |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| Routing | Deterministic readiness selects direct, scout-then-execute, or Engineering. Scout does file discovery; Engineering does decomposition. Accepted by Casey 2026-11-10; replaces v0.1's direct-or-Engineering. | Always Engineering adds tokens/latency to complete cards; always direct removes useful decomposition; Engineering choosing paths means the seat without the code does the discovery. |
| Session | One card, one branch, one pull request; each generation continues the last and receives its report, findings and failing output. | A cold runner per correction loses the work context and is what the baselines do not do. Persisting the model transcript is `#1413`'s question, not required here. |
| Checks before review | Runner VERIFY, then CI, then reviewer; red checks loop back to the runner with no seat. | Reviewer on every push spends review tokens on heads that do not build. |
| Asking | A runner may stop with one question. | Guessing produced a completed-from-a-truncated-brief document; timing out burns the budget. |
| Cancel | In scope for v1. Accepted by Casey 2026-11-10; removes a v0.1 non-goal. | With a lease, a wrong brief would hold the card until the timeout. |
| Review validity | Verdicts are checked deterministically, and the reviewer runs in a checkout. Accepted by Casey 2026-11-10, knowing it adds runner spend per review. | Model-family separation alone did not stop an approval of a nonexistent head or of an unread file. |
| Dispatch ownership | Exactly one owner per generation; Main relinquishes dispatch when transferring to Engineering. | Shared ownership caused duplicate dispatch and unclear accountability. |
| Locking | Atomic Control API execution lease mirrored to Planka. | Comment-as-lock is race-prone; Planka is not a transactional queue. |
| Source of truth | Planka for desired workflow and human-visible state; runner ledger only for execution facts/lease, reconciled back to Planka. | Session history is not durable; making the runner table the project manager would demote Planka and fragment human visibility. |
| Review | Independent Reviewer; premium review when requested. | Engineering self-review violates separation; blanket premium implementation wastes spend. |
| Supervision | Event-driven fast path plus deterministic hourly sweep. | Periodic LLM polling is expensive; event-only misses delivery failures. |
| Corrections | Same owner, explicit next generation, at most two review fixes, two check-fix rounds per head and two automatic continuations of partial work, all inside the card budget. | Unbounded retry loops increase spend and hide bad briefs. |
| Long work | Continue from the checkpoint. | Requiring every unit to fit one runner window forces a seat to pre-split work the runner could finish. |

## 7. Risks and guardrails

- **Dual-source drift:** Planka and runner rows can disagree. Guardrail: durable outbox, idempotent comment keys, reconciliation, visible `reporting_degraded`, and no silent card transition.
- **Lease deadlock:** a crashed process may leave an active lease. Guardrail: lease derives from runner terminal state plus expiry; only the Control API transitions it; expiry produces a terminal report before reuse.
- **Bad fast-path classification:** an ambiguous card might skip Engineering. Guardrail: conservative readiness; uncertainty routes to Engineering, never direct.
- **Engineering becomes a token-heavy relay:** guardrail: required value-added report and deterministic reasons; direct cards bypass it.
- **Oversized tasks still time out:** guardrail: the scout plan carries a size estimate; partial work continues from the checkpoint at most twice; a run with no progress stops and goes to the owner, who narrows or splits it.
- **Loops spend without converging:** check-fix, continuation and review-fix each have a cap and share one card budget. Reaching a cap is a report on the card, never a silent stop.
- **Scout plan is wrong or too wide:** the plan is data on the card, accepted by the owner (or auto-accepted only for low-risk routine paths); OWNS from a plan can never exceed the repo policy; the post-run path check still applies.
- **A question stalls the card:** `needs-input` releases the lease, shows on the card as next action, and is a sweep finding after the review-wait threshold.
- **Cancel loses work:** cancel checkpoints in-scope files first; the audit row names who cancelled.
- **Review runner cost and reach:** it has no push credential and no write to the checkout's remote; its spend is reported per review and capped by the card.
- **Correction context leaks:** findings, logs and answers pass through the existing redaction before they enter a brief.
- **Reviewer bottleneck:** guardrail: event wake only on a green head, a 15-minute agent threshold, independent premium lane only when asked/risk requires it, deterministic checks first.
- **State-block tampering or stale card read:** guardrail: card content hash pinned at admission; generation and owner changes require authorized card authors; mismatches refuse.
- **Policy regression:** no change to tenant isolation, merge classes, approval gates, secrets or runner egress without separate reviewed units.
- **Rollback:** disable adaptive direct routing and revert to Engineering-only ownership while keeping the lease/idempotency guard and reporting outbox. The lease is independently safe and should not be rolled back with routing.

## 8. Rollout and verification

R0 — **observe and baseline:** instrument route candidates without changing dispatch. Measure current coordination tokens, stale durations, duplicate attempts, first-pass acceptance and Engineering value-added actions. No spoke effect; Spoke check: none — telemetry-only shadow mode.

R1 — **atomic admission:** ship lease/idempotency and outbox reconciliation first. Canary on the hub with synthetic concurrent dispatches. Spoke check: canary spoke, dispatch the same harmless docs card twice concurrently; expect one runner id, one Job and one queued comment. No production/customer effect.

R2 — **explicit ownership and readiness shadow:** compute direct/engineering/blocked and compare against human decisions; card shows proposed route and reasons but current routing remains. Spoke check: one exact-file card and one ambiguous card; expect direct and engineering classifications respectively.

R3 — **hub direct fast path:** enable direct route for low-risk exact-file hub cards. Engineering retains all ambiguous/codebase-discovery work. Reviewer remains mandatory. Spoke check: none — hub-only first.

R4 — **one canary spoke:** enable adaptive route for one spoke. Evidence-gated short canary: 3 calendar days on the hub followed by 3 calendar days on one canary spoke, extended only if required coverage or promotion thresholds are not met. Required coverage: at least 10 representative coding cards total, including direct, scout and Engineering-routed cards, the frozen cheap suite of `tools/runner-eval` dispatched as cards end to end, one controlled duplicate-admission test, one check-fix exercise, one partial-continuation exercise, one question, one cancel, two seeded-defect reviews and one independent premium review. Promotion thresholds: zero duplicate active runners, zero self-reviews, zero accepted invalid verdicts, zero unreported terminals, <5% stale WIP past threshold, p95 mirror <60s, accepted-result rate on the suite at least the best baseline's (G8), median runners and verdicts per accepted pull request at or below the R0 baseline (G9), seeded-defect catch rate at least 80%, and no regression in first-pass acceptance versus baseline. The baseline side of G8 is the same suite run by Claude Code, Codex and Cursor under `brightwire-ai/axle#1412`; this PRD adds no second task set.

R5 — **fleet rollout:** one spoke at a time; retain kill switch per tenant. Publish topology metrics and lessons; update `coder-dispatch`, `delegation-tiers`, `board-conventions` and fixtures only after observed behavior matches the contract.

Planned implementation units after PRD approval:
1. Schema and atomic lease/idempotency (draft `#1386` on hub card `1904603710437197202` is the starting point).
2. Durable reporting outbox and reconciliation.
3. Card lint, file-write routing and the dispatch-readiness evaluator with reason codes (F1, F27, F28).
4. Planka dispatch-owner/generation state contract, new states `needs-input` and `partial`, and authorized transitions (F20, F21).
5. Branch and pull-request binding per card, and the correction context assembled by the Control API (F14, F16, F18).
6. Scout mode and plan acceptance (F17).
7. Check-fix loop over runner VERIFY and CI (F19, on top of `#1398`).
8. Automatic continuation, cancel and redirect (F21, F22, on top of `#1411` and `#1062`).
9. Verdict validity and structured findings (F23, F25).
10. Review runner in a checkout and seeded-defect cards (F24, F26).
11. Routing: direct, scout, Engineering; Engineering's narrowed report (F7, F8, F30).
12. Fast-path/sweep integration, pointer checks and stale-loop invariants (F12, F32).
13. Parallel fan-out and concurrency cap (F29).
14. Telemetry, cost per accepted result and dashboards (F15, N3).
15. Lessons loop, pack skills (`coder-dispatch` timeouts and routing included) and fixtures (F31).
16. Canary on the frozen suite, retro and closeout.

The plan that was approved against v0.1 (hub card `1904603016237942148`) is superseded and is rewritten from this version on its own branch and pull request. Each unit's implementation plan must define exclusive OWNS, measurable acceptance, rollback, development cost, run cost and a Spoke check, and place reviewer work on a different model family. A unit that cannot finish in one runner window relies on continuation (F21) once unit 8 has landed; before that, units stay small.

## 9. Cost estimate

These are planning estimates, not quotes. Basis: changes span runner admission/schema, reporting, fast path, sweep, board contracts, telemetry and pack skills; existing components are reused rather than replaced.

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 650–1,300 model spend; 130–190 engineering hours; 20–32 runner-hours; 12–18 human review hours | Sixteen planned units (v0.1 had ten), scaled from the v0.1 figures by unit count; `#1379`, `#1411` and `#1412` are already merged and `#1386`, `#1398` and `#1062` exist as drafts, which lowers the new units' size. Re-estimated per unit in the plan. | USD 1,950 model spend; 285 engineering hours; 48 runner-hours; 27 human hours |
| Run cost | USD 10–50/month incremental fleet-wide for coordination, plus one review-runner session per reviewed head and one scout session per scouted card | Uniqueness checks/outbox rows/metrics are small; fast path and sweep already exist. Scout and review-runner spend per session is not known until R0 and the canary measure it; the reviewer already spends tokens per review today, without a checkout. | USD 100/month for coordination before a new approval; scout and review sessions are capped by the card budget |
| Cost avoided | Target USD 200+/month plus runner capacity | Eliminates duplicate runners, Engineering turns on single-card work, repeated verdicts and cold correction runs; actual baseline must be measured in R0. | n/a |

## 10. Decisions confirmed

Casey confirmed the following on 2026-11-09; no questions remain open for a human.

1. **Source-of-truth boundary (Q4, approved):** Planka owns workflow intent and human-visible state. The Control API owns only the short-lived atomic execution lease and runner execution facts, and must mirror/reconcile those facts back to Planka. Planka itself is not required to be the lock; transactional card compare-and-set does not exist in the reviewed path.
2. **Optimization order (Q5, approved):** hard safety and quality gates first; then minimize total cost per accepted result; then latency.
3. **Canary scope (changed):** the 30-day/50-card canary is replaced by an evidence-gated short canary (R4): 3 calendar days on the hub followed by 3 calendar days on one canary spoke, extended only if coverage or thresholds are not met. Required coverage and promotion thresholds are defined in R4.

Casey accepted the following on 2026-11-10 (hub card `1905395601567122645`, all items):

4. **Scout mode (F17):** the runner explores and proposes scope; Engineering is narrowed to decomposition and cross-repository work. This replaces the v0.1 routing decision.
5. **Cancel and redirect (F22):** in scope for v1; the v0.1 non-goal is removed.
6. **Reviewer in a checkout (F24):** accepted, with the added runner spend per review.
7. **The remaining work-loop amendments:** one branch and session per card, check-fix before review, `needs-input` and `partial`, automatic continuation, verdict validity, card lint, file-write routing, parallel fan-out, outcome goals G8–G10, the lessons loop and the program EPIC.

Not decided here, and owned by `brightwire-ai/axle#1413`: the cost and wall-time multiples in G8 (OR-Q1 there). Until Casey sets them, G8 reports the numbers without a pass bar on cost and time.

## 11. Sources

- `brightwire-ai/axle:docs/prd/spoke-project-workflow-prd.md` — Planka coordination bus, runner/review loop and deterministic supervision.
- `brightwire-ai/axle:services/control-api/src/card-dispatch.js` — card parsing, content hash and dispatch construction.
- `brightwire-ai/axle:services/control-api/src/runners.js` — runner lifecycle, policy enforcement and card/branch fields.
- `brightwire-ai/axle:services/control-api/src/reporting.js` — runner-to-card reporting and list mirroring.
- `brightwire-ai/axle:services/control-api/src/fastpath.js` — event coalescing and bounded owner wakes.
- `brightwire-ai/axle:services/control-api/src/sweep.js` — deterministic stale detection and recovery.
- `your-org/packs-repo:spoke-base/skills/coder-dispatch/SKILL.md` — current Engineering dispatch contract.
- `your-org/packs-repo:spoke-base/skills/delegation-tiers/SKILL.md` — self-first and persistent-specialist routing.
- `your-org/packs-repo:spoke-base/skills/critical-review/SKILL.md` — independent evidence-based review.
- `your-org/packs-repo:spoke-base/skills/work-topology/SKILL.md` — work-shape and ownership rules.
- `brightwire-ai/axle#1379` — existing-PR head update, merged 2026-11-10.
- Hub Planka cards `1900953321288501118`, `1901220501674526227` — operational duplicate-dispatch evidence.
- `brightwire-ai/axle:services/runner/src/runner.mjs`, `llm.mjs`, `coder-policy.mjs`, `README.md` — Job behaviour: brief, checkpoints, path settle, success test.
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — runner timeout ceiling.
- `brightwire-ai/axle:docs/plan/runner-harness-parity-plan.md` — gap list against Claude Code, Codex and Cursor.
- `brightwire-ai/axle#1411` — checkpoints and kept partial work, merged 2026-11-10.
- `brightwire-ai/axle#1412` — `tools/runner-eval` benchmark, merged 2026-11-10.
- `brightwire-ai/axle#1413` — runner-quality PRD, merged 2026-11-10, approved v0.2 by Casey on 2026-11-20; boundary with this document.
- `brightwire-ai/axle#1398` — runner-executed VERIFY, draft.
- `brightwire-ai/axle#1386` — atomic admission, draft; hub card `1904603710437197202`.
- `brightwire-ai/axle#1062` — hub cancel, draft.
- `brightwire-ai/axle#1384` — the second pull request opened despite SCOPE naming an existing branch, closed.
- Hub Planka cards `1904595090941150505`, `1904603016237942148` — this PRD's own dispatch, correction and review history.
- Hub Planka card `1905395601567122645` — v0.2 amendments and Casey's acceptance.

## 12. Changelog

- 2026-11-09 — v0.1 draft (P0 research), requested by Casey in Mattermost; no runtime or policy change.
- 2026-11-09 — Casey approved the source-of-truth boundary (Q4) and optimization order (Q5); canary changed from 30 days/50 cards to the evidence-gated short canary in R4. Q4/Q5 marked answered; open questions replaced by Decisions confirmed (section 10).
- 2026-11-10 — v0.2. Work-loop amendments accepted by Casey (hub card `1905395601567122645`): outcome goals G8–G10; scout mode; one branch and session per card; check-fix before review; `needs-input` and `partial`; automatic continuation; cancel and redirect in scope; verdict validity and a reviewer in a checkout; card lint and file-write routing; parallel fan-out; lessons loop; program EPIC. F1, F7–F9, F14, F16 changed; F17–F32 added; current state refreshed after `#1379`, `#1411` and `#1412` merged; boundary with `#1413` stated; implementation units grow from ten to sixteen and the v0.1 plan is superseded. No runtime or policy change.
