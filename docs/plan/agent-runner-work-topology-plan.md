# Agent runner work topology: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0) |
| Author | Carlos / main, from PRD v0.2 and a read of the Control API, runner and benchmark code on `main` (2026-11-10) |
| Reviewer(s) | reviewer persona on the premium review lane, different model family; Casey marks ready and merges |
| PRD | `docs/prd/agent-runner-work-topology-prd.md` v0.2 (work-loop amendments accepted by Casey 2026-11-10, hub card `1905395601567122645`) |
| Date | 2026-11-10, revised 2026-11-11 |
| Cost estimate | dev: USD 1,160 model spend, 194 engineering hours, 32.5 runner-hours, 15 human review hours · run: USD 10–50/month coordination plus one scout and one review-runner session per card (section 7) |
| Card | `1905400118329214189` (this plan) · program EPIC per PRD F32 |
| Supersedes | the v0.1 plan at commit `b7b51e0` (closed `brightwire-ai/axle#1384`) — reference only; its ten-unit structure is not reused |

## 1. Summary

This plan turns PRD v0.2 into sixteen implementation units with exclusive repository OWNS, a critical path of 94 engineering hours, and one evidence-gated canary at the end. The architecture is fixed by the PRD: Planka stays the source of truth for workflow intent and human-visible state; the Control API gains only the atomic execution lease, the runner ledger and a mirrored-outbox reporter; the runner gains scout mode, `needs-input` and `partial` states, a check-fix loop and one-branch-per-card generations; review verdicts become machine-validated against the pull-request head. Coordination stays deterministic and calls no model (G6); outcome quality is scored once, end to end through the board, on the frozen `tools/runner-eval` suite against the Claude Code, Codex and Cursor baselines (G8, `brightwire-ai/axle#1412`).

The sixteen units map one-to-one to PRD section 8. Unit 1 is larger than the rest because it lands the whole idempotent schema plus the inert seams (route stubs, config keys, kind allowlist) that let every later unit ship as new files only — that is how sixteen units hold exclusive OWNS over a codebase whose behavior is concentrated in `runners.js`, `card-dispatch.js`, `app.js` and `server.js`. Draft `brightwire-ai/axle#1386` (atomic admission, hub card `1904603710437197202`, ENG-IDEM-01) is unit 1's starting point. Merged `#1398` and `#1062` are extended by units 7 and 8, not rebased. Merged `#1379`, `#1411`, `#1412` and `#1413` (the boundary for everything inside the Job) are built on, not redone.

## 2. Current state (verified)

Read from this checkout on 2026-11-10, then re-checked against `main` on 2026-11-11 for `#1062` and `#1398` only. The PRD remains the authority for operational history (hub cards); this table records what the code shows.

| Area | Today | Source |
|---|---|---|
| Card-first admission | Parses BRIEF/SCOPE/VERIFY/BUDGET, hashes the card into `card_hash`, cuts the body at 7,500 bytes (581); timeout ceiling falls back to 1,800 s (291) | `brightwire-ai/axle:services/control-api/src/card-dispatch.js` |
| Runner ledger | `runners` carries `card`, `card_id`, `budget_usd`, `timeout_seconds`, `tier`, `owns`, `card_hash`; states `queued, running, succeeded, failed, timed-out, cancelled` (62). No `partial`, no owner/generation column, no uniqueness over active rows by card and branch | `brightwire-ai/axle:services/control-api/src/schema.sql` (205); `runners.js` |
| Recovery today | `runner_recovery`: one automatic retry per (tenant, card, hash), 409 for an unchanged re-create after handoff — retry-level idempotency, not atomic admission; two first dispatches can still race | `brightwire-ai/axle:services/control-api/src/schema.sql` (252) |
| Reporting | One deterministic `## REPORT coding-agent` body per state (156), posted by `fire()` (352) after admission, non-fatal: a lost Planka call disappears silently | `brightwire-ai/axle:services/control-api/src/reporting.js` |
| Event and stale loops | `fastpath.js` coalesces reports/reviews/comments, bounded owner wakes; `sweep.js` detects no-report, coder failure, QA wait, overlap, near-done with no model. Neither gates admission | `brightwire-ai/axle:services/control-api/src/{fastpath,sweep}.js` |
| Reviews | `reviews` records `verdict`, `posted_as`, `merge`, `head_sha`; nothing validates a verdict against the runner's live state or the current PR head — a verdict during `running` is accepted | `brightwire-ai/axle:services/control-api/src/schema.sql` (276); `reviews.js` |
| Correction context | A later run gets only a `## Previous run` block (runner id, status, error class, spend, PR — 631); findings, diff and failing check output are not passed | `card-dispatch.js`; `services/runner/src/llm.mjs` (`composeBrief`, 490) |
| Partial work | Merged `#1411`: in-scope work checkpointed about every 180 s (llm.mjs:113); a later dispatch keeps the checkpoint branch and commits on top (runner.mjs:228); out-of-scope files dropped. The row still ends `failed`/`timed-out` — no `partial`, no continuation | `brightwire-ai/axle#1411`; `services/runner/src/{llm,runner}.mjs` |
| Existing-PR repair | Merged `#1379`: SCOPE `pr:`/`branch:` checks out that head, confirms the PR is open and the head matches, pushes normally — no second pull request | `brightwire-ai/axle#1379`; `services/runner/src/runner.mjs` |
| Checks | `#1398` merged 2026-11-11 (`e6fd3ac6`): `verify-commands.mjs` runs VERIFY lines that are `cd`, `npm ci` and `npm test` after the coder, and fail-closes the pull request on a non-zero exit or an unrunnable command. Prose VERIFY stays prose. Nothing yet loops a red result back to the runner | `brightwire-ai/axle#1398`; `services/runner/src/verify-commands.mjs` on `main` |
| Mid-run control | No question state and no steer. `#1062` merged 2026-11-10: `POST /api/runners/:id/cancel` (app.js:1522) is hub-token only, deletes the Job, sets `cancelled`, and does not checkpoint in-scope work first. A human principal is refused. The timeout sweep still deletes a Job (runners.js:18–19) | `brightwire-ai/axle#1062`; `services/control-api/src/runners.js` (`cancel`) |
| Atomic admission | Draft `#1386`: one active runner per tenant, card and branch in the database; opened before PRD approval from hub card `1904603710437197202` (ENG-IDEM-01, Human Review, Hub Operations board) | `brightwire-ai/axle#1386` (draft) |
| Benchmark | `tools/runner-eval`: six frozen replay tasks (three cheap, cap USD 3.50 / 2,100 s per harness; three extended, opt-in), a card emitter, a gold-test grader, a no-model `prove` | `brightwire-ai/axle#1412`; `tools/runner-eval/README.md` |
| Lessons | `lessons` table and `lessons.js` exist, sources include `review_kickback`; no producer from refused verdicts, lint errors or questions, no `AGENTS.md` proposal path | `services/control-api/src/schema.sql` (486); `lessons.js` |
| Kill-switch precedent | Per-spoke kill switches exist as a refusal pattern in the conversation and spoke-broker-identity contracts; the same shape extends to topology routing | `conversation-contract.js` (18); `spoke-broker-identity-contract.js` |
| Card state | `card-state.v1` blocks parsed by the hub Planka contract; no dispatch-owner, generation, attempt or next-action fields today | `hub-planka-contract.js` (79) |

## 3. P0 preliminary research

The PRD's P0 answered the product questions Q1–Q8; this pass verified the code claims and answered the plan-shaping questions below. One read-only pass, no spend beyond this document.

### 3.1 Questions the plan depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| P1 | Where does the lease live and what is its key? | A partial unique index on `runners` over `(slug, card_id, branch, dispatch_generation)` `WHERE status IN ('queued','running','partial')` — `needs-input` releases the lease (4.3). `#1386`'s tenant/card/branch key is right; the generation column is added so a superseded generation frees the key at its terminal transition. | answered |
| P2 | Can sixteen units hold exclusive OWNS over shared legacy files? | Yes, with one foundation unit: unit 1 owns `schema.sql`, `runners.js`, `app.js` and the hub chart values, and lands every later unit's DDL, config keys and inert route stubs up front (the repo's 503-until-configured pattern, app.js:519–522). Units 2–15 ship as new modules plus at most one legacy file each. | answered |
| P3 | Where does the review runner live? | A read-only mode of the existing runner: `services/runner/src/review.mjs` plus its own Job template omitting the push credential. No new service, no new egress rule. | answered |
| P4 | Does a lessons pipeline exist for F31? | Yes — `lessons` table and `lessons.js`; unit 15 adds producers and the `AGENTS.md` proposal path. Injecting `AGENTS.md` into briefs is `#1413`'s scope, not this plan's. | answered |
| P5 | Can `tools/runner-eval` run end to end as board cards? | Yes — `runner_eval/card.py` emits the card shape and the cheap suite's caps fit the card budget envelope; the canary dispatches those tasks as cards through dispatch → runner → checks → review. | answered |

### 3.2 What was read

- `docs/prd/agent-runner-work-topology-prd.md` v0.2 — every requirement, goal, scenario, rollout stage and cost row this plan tiles onto.
- `services/control-api/src/`: the twelve files cited per row in section 2, plus `app.js` route table, optional-module wiring (411) and 503 stubs (519–522).
- `services/runner/src/`: `runner.mjs`, `llm.mjs`, `README.md` — checkpoints, `llmFinish`, `composeBrief`, branch-keep.
- `tools/runner-eval/` (README, tasks, `runner_eval/*.py`); `charts/axle-hub/values.yaml`; `docs/plan/runner-harness-parity-plan.md`; `ci/doc_lint.py` (lints install docs and chart values only — this file is outside its scope).
- `brightwire-ai/axle#1379`, `#1411`, `#1412`, `#1413` (merged 2026-11-10). `#1062` merged 2026-11-10 and `#1398` merged 2026-11-11 (`e6fd3ac6`); the PRD still calls both drafts. `#1386` remains an open draft. Hub cards `1904595090941150505`, `1904603016237942148`, `1905395601567122645`, `1904603710437197202` — card history via the PRD; pull-request state re-checked 2026-11-11.

### 3.3 Findings that change the plan

- **`runner_recovery` is not admission** (schema.sql:252): it bounds retries after a handoff but does not stop two first dispatches racing. Unit 1 is the lease, not a wrap of `#1386` alone.
- **`cancelled` already exists** (runners.js:62) and merged `#1062` already routes a hub token to it (`runners.cancel`, app.js:1522). That route does not checkpoint, does not record a dispatch-owner reason, and refuses a human principal. Unit 1 extends the function with an authorization and checkpoint seam; unit 8 calls the seam and does not edit `runners.js`.
- **The optional-module and 503-stub patterns in `app.js`** make unit 1's seam strategy idiomatic: later units' modules are constructed in `server.js` (owned by unit 12) and their routes exist from unit 1 as inert stubs.
- **`reviews.head_sha` already exists** (schema.sql:305) and **the lessons table already carries `review_kickback`** (schema.sql:486): units 9 and 15 extend rather than create storage.
- **`#1398` is merged** (`e6fd3ac6`, 2026-11-11) and added `services/runner/src/verify-commands.mjs` plus edits to `runner.mjs`, `llm.mjs` and `card-dispatch.js`. Unit 7 owns `verify-commands.mjs` and `runner.mjs` only, so it does not share `llm.mjs` or `card-dispatch.js` with unit 5.
- **Scout and review runners need their own Job templates** so the push credential is omitted entirely (N4): one template each under `charts/axle-hub/templates/runners/`, not a flag on the existing template.

### 3.4 Exit

`plan_ok`: the PRD's own exit holds — no new orchestration service; the work is admission invariants, state contract, runner loop behavior, verdict validity, routing and measurement, inside existing components plus new modules.

## 4. Target design

### 4.1 Architecture

```mermaid
flowchart LR
  subgraph planka[Planka - source of truth for workflow intent]
    CARD[card: card-state.v1 + structured comments]
  end
  subgraph ca[Control API - execution authority only]
    ADM[admission.js: deterministic gates + atomic lease]
    LED[(runner ledger + generations)]
    OBX[outbox.js / reconcile.js]
    RDY[readiness.js + card-lint.js]
    RTG[routing.js]
    CHK[checkfix.js]
    GEN[generations.js: continue / cancel / redirect]
    VER[verdict-rules.js + findings]
  end
  subgraph jobs[Runner Jobs]
    EXEC[execute: edit, checkpoint, verify]
    SCT[scout: read-only, PLAN]
    REV[review runner: read-only checkout]
  end
  MAIN[Main seat] --> ADM
  ENG[Engineering seat] --> ADM
  ADM --> LED
  ADM --> RTG --> RDY
  ADM --> EXEC
  ADM --> SCT
  LED --> OBX --> CARD
  EXEC --> LED
  CHK -->|red log: next generation| ADM
  CHK -->|green head| REV
  GEN --> EXEC
  REV --> VER
  VER -->|changes: fix cycle| CARD
  SWP[fastpath + sweep: no model] --> CARD
```

Layering: agents act through the Control API and pull requests; the core knows tenants but no personas; Planka is never a lock and never a job queue (PRD non-goals). The runner ledger is the only execution authority; every transition is mirrored to the card through the outbox (F5, F6).

### 4.2 Source-of-truth boundary

Confirmed by Casey 2026-11-09 (PRD section 10): Planka owns workflow intent — owner, lists, labels, briefs, verdicts as human-visible record, next action. The Control API owns exactly two things: the atomic execution lease and the runner ledger (execution facts). Every ledger transition is mirrored through a durable outbox with a dedupe key and reconciliation; when the mirror fails the card shows `reporting_degraded` and the sweep wakes the accountable owner (F6, scenario 6). Nothing reads session or chat history as project state.

### 4.3 Runner state machine and generations

```mermaid
stateDiagram-v2
  [*] --> queued: admission wins lease
  queued --> running: Job claims
  running --> succeeded: exit 0, in-scope diff, VERIFY green
  running --> failed: non-zero exit / policy refusal / empty diff
  running --> timed-out: timeout, no in-scope progress
  running --> partial: timeout or exit with checkpointed in-scope work
  running --> needs-input: one QUESTION posted, lease released
  running --> cancelled: cancel, checkpoint kept
  partial --> queued: automatic continuation (max 2, progress required)
  partial --> [*]: no progress or cap -> dispatch owner
  needs-input --> queued: owner ANSWER on card
  needs-input --> [*]: unanswered -> sweep finding
  cancelled --> queued: redirect (changed brief, next generation)
  succeeded --> review: green head
  failed --> checkfix: red VERIFY/CI log -> next generation (max 2 rounds)
```

Rules:

- **Lease key** `(tenant, card_id, branch, dispatch_generation)`, partial unique index over the active set (`queued`, `running`, `partial`). `needs-input` and `cancelled` release the lease immediately; a question never holds a runner slot.
- **Generations**: every admitted execution increments `dispatch_generation`. A generation binds the normalized `card_hash`, the dispatch owner (`main` or `engineering`) and the resolved branch (F4). A terminal retry requires an explicit fix-cycle transition or a changed hash, and records `supersedes_runner_id`; an unchanged re-POST is idempotent and returns the existing runner.
- **Fix cycles and caps** (all inside one card budget): review `changes` verdicts — maximum two, the third escalates to Human Review (F11); check-fix rounds — two per head (F19); automatic continuations of `partial` — two per card, only with progress since the last checkpoint (F21). Reaching any cap is a report on the card, never a silent stop.
- **Dispatch owner**: exactly one per generation; a transfer to Engineering is a Planka transition with author, reason and timestamp, after which Main cannot dispatch that generation (F2, F7).
- **Terminal strong loop** (F9, G4): green head → reviewer; red check → check-fix; partial → continue; question → owner; terminal policy failure → Blockers. No terminal state without a subsequent durable card action or a sweep finding.

### 4.4 Branch binding and continuity

One branch and one pull request per card across all generations (F16). SCOPE `branch:` or `pr:` outranks the `card/<id>` default — merged `#1379` behavior, kept — and the lease key uses the resolved branch. Generation N+1 checks out the branch generation N left (merged `#1411` checkpoint-keep) and receives, assembled by the Control API from the ledger and stored findings — never retyped by a seat (F14, F18): the card sections and cited sources; the accepted scout plan if one exists; the previous run report; the reviewer's findings as structured items; the failing check output; the answer to its question. Never Main's transcript, never all card history; everything passes the existing redaction before entering the brief.

### 4.5 Review verdict validity and independence

A `## REVIEW` is accepted only when the runner generation is terminal and the verdict names the current pull-request head SHA; one verdict per head; a repeat is dropped without a wake; `blocked-tooling` on a head cannot be followed by approve on that head without new evidence (F23). The reviewer persona and model family are separate from the implementer and Engineering; self-review is refused; a requested premium review runs on the premium review lane and records `model_tier: review` (or the catalog's premium mapping) and actual model evidence (F10). The review runner works in a read-only checkout of the reviewed head, reads the whole diff regardless of size, runs the card's VERIFY commands itself, and records the commands and exit codes (F24). Approve states what was read and executed; changes lists findings as file, line, problem and required change, stored as structured items for the correction context (F25). Seeded-defect catch rate is reported per model, at least 80% before promotion (F26, G7).

### 4.6 Security, tenant isolation, policy and secrets

- **Tenant isolation** (N4): every new table and check is keyed by `slug`; the lease, fan-out cap and telemetry inherit the existing tenant scoping. The security regression suite runs in unit 16's canary and in any unit that touches a Job template.
- **Credentials**: execute runners keep the repo-scoped push token. Scout and review Jobs come from their own templates with **no push credential and no write to the checkout's remote**; the OWNS check still applies to anything a scout proposes.
- **Secrets**: no secret values, tokens, hostnames or customer data in briefs, comments, findings or telemetry; findings, logs and answers pass the existing redaction before entering a brief (PRD section 7).
- **Policy and merge class**: unchanged or stricter. `RUNNER_REPO_POLICIES` path checks, OWNS enforcement, source-citation requirements and merge classes stay; automatic merge stays limited to the routine wiki class; core and human-gated changes merge by a person only (X1).
- **Egress**: no new destinations; scout and review runners use the existing GitHub and registry allowances read-only.

### 4.7 Observability

One structured lifecycle telemetry record per card event (F15) — route, reason, owner, generation, model/tier, coordination and execution tokens, spend, durations, duplicate suppressions, first-pass acceptance, stale recoveries — so dashboards compute every success metric without parsing free-form chat (N2, N3, G6). The coordination-token share below 15% is a diagnostic; the headline measure is cost per accepted result (G8).

Per Software Factory PRD decision 40 (`docs/prd/software-factory-module-prd.md`, section 8.1 and decision 40; `docs/plan/software-factory-and-build-lane-plan.md`, unit S126), unit 14 uses the Software Factory Phase 1 run ledger (`runner.audit-record` and `runner.evidence-recorded` append-only audit events, queried through `GET /api/runners/report?run=<id>` and `from`/`to` date-range parameters, recording elapsed time, token/request usage, and metered USD with unavailable usage recorded as unknown rather than zero) as its backing store so the two plans do not build duplicate stores.

### 4.8 Migration and backward compatibility

All schema changes are idempotent `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS` statements in `schema.sql`, the repo's existing pattern (schema.sql:216–241). Existing `runners` rows backfill as `dispatch_generation = 1`, owner from `requester`, `supersedes_runner_id = NULL`; one startup pass, tested in unit 1. With the routing flag off (4.9) admission behaves exactly as today (Engineering-owned, `#1379`/`#1411` semantics preserved); the lease and idempotency guard are on for everyone from unit 1 because they are independently safe. Draft `#1386` is rebased into unit 1 and trimmed to that unit's OWNS. Merged `#1398` and `#1062` are extended in place: unit 7 owns the VERIFY module, unit 8 calls the cancel seam unit 1 adds to `runners.js`. Neither pull request is reopened.

### 4.9 Feature flags and per-tenant kill switch

- **Adaptive routing flag**, per tenant, default off: readiness is computed in shadow (R2) and shown on the card, but routing stays Engineering-owned until the flag is on (R3 hub, R4 canary spoke, R5 fleet). Routing rollback is the flag (PRD section 7).
- **Lease/idempotency and outbox**: not flag-gated; they are the safety floor and roll back only by revert.
- **Per-tenant kill switch** for topology routing, patterned on the existing `KILL_SWITCH` refusal (conversation-contract.js:18): engaging it returns routing to Engineering-only ownership while keeping the lease, idempotency and outbox. The operator role can engage it; only a human approves re-enabling on a customer spoke.
- **Run-cost cap**: coordination spend capped at USD 100/month fleet-wide (PRD section 9); reaching it alerts — coordination is model-free by design, so the cap guards regressions — and raising it is a human approval (section 8).

### 4.10 Software Factory alignment (decisions 31, 32, 34, 40)

Software Factory PRD v0.5 (`docs/prd/software-factory-module-prd.md`) and the joint implementation plan (`docs/plan/software-factory-and-build-lane-plan.md`, units S126 and S605 in `docs/plan/software-factory-and-build-lane-units.json`) consolidate overlapping telemetry and work-graph mechanics into single owners across the two plans:

| Capability | Owner in this plan | Contract and boundary (SF PRD decision) |
|---|---|---|
| Run telemetry and cost per accepted result | Unit 14 (`lifecycle-telemetry.js`) | Backed by the SF Phase 1 run ledger (`runner.audit-record`, `runner.evidence-recorded`, `GET /api/runners/report?run=<id>` with elapsed time, usage, metered USD, and `from`/`to` date range) rather than a second store (decision 40; SF unit S126). |
| Dependency edges in card state | Unit 4 (`hub-planka-contract.js`, `dispatch-state.js`) | Dependency edges remain in `card-state.v1` (`depends_on`, `parent`, `fork_reason`). There is no `## DEPS` card section (decision 31; SF unit S605). |
| Ready frontier and cycle refusal | Unit 3 (`readiness.js`, `card-lint.js`), reading Unit 4's `card-state.v1` contract | Computes the ready frontier and refuses dependency cycles from `card-state.v1` (`depends_on`, `parent`, `fork_reason`) without adding a separate SF Phase 6 queue service (decisions 31, 32; SF unit S605). |
| OWNS overlap refusal at admission | Unit 13 (`fanout.js`), reading readiness from Unit 3 | Admits disjoint-OWNS cards up to the per-tenant cap and refuses active OWNS overlap at admission (decision 32; SF unit S605). |
| Runner claim lease | Unit 1 (`admission.js`, `runners` partial unique index; already merged) | Enforces the atomic runner claim lease and expiry; SF Phase 6 adds the periodic runner heartbeat and lease reclaim (S602, S603; decisions 32, 44). |
| One-writer protection on hot paths | None — no per-repository merge slot | Dropped per decision 34: the one-writer invariant rests on up-to-date branch protection unless a repository lacks it; this plan specifies no per-repository merge slot (SF unit S605). |

## 5. Work breakdown

Conventions: **OWNS are exclusive** across the sixteen units — unit 1 owns the shared files (`schema.sql`, `runners.js`, `app.js`, `charts/axle-hub/values.yaml`) and lands every later unit's DDL, config keys and inert route stubs up front; units 2–15 ship as new modules plus at most one legacy file each; unit 12 owns `server.js`, the one wiring file. In the table, control-api paths are relative to `services/control-api/` and runner paths to `services/runner/`. Any unit may propose an OWNS change on its card before dispatch; overlap discovered at dispatch is a refusal, not a merge problem. **Coordination calls no model** (G6, F13): every gate in units 1–4, 9, 11–13 is deterministic; the only model spend is inside Jobs (execute, scout, review) and the canary. A **reviewer on a different model family** on the premium review lane reviews every unit's pull request; Casey merges. Each unit is one card on the program EPIC (F32) with this plan as its `plan` field.

| # | Unit (PRD mapping) | OWNS (exclusive; `src/`/`test/` under the service named) | Depends on | Dev cost (USD / eng h / runner h) |
|---|---|---|---|---|
| 1 | Schema, atomic lease (SF claim lease), idempotency, seams (F3, F4, F13, N1; SF decision 32) | control-api `src/{schema.sql,runners.js,app.js}`, `openapi.yaml`, `src/admission.js` (new), `test/admission.test.js`; `charts/axle-hub/values.yaml` | draft `#1386` | 100 / 18 / 3 |
| 2 | Durable reporting outbox and reconciliation (F6) | control-api `src/reporting.js`, `src/{outbox,reconcile}.js` (new), `test/reporting-outbox.test.js` | 1 | 60 / 10 / 1.5 |
| 3 | Card lint, file-write routing, dispatch-readiness & ready frontier (F1, F27, F28; SF decisions 31, 32) | control-api `src/{readiness,card-lint}.js` (new), `test/{readiness,card-lint}.test.js` | 1 | 70 / 12 / 1 |
| 4 | Dispatch-owner/generation & `card-state.v1` edges contract, `needs-input`/`partial`, transitions (F2, F5, F20, F21-state; SF decision 31) | control-api `src/hub-planka-contract.js`, `src/dispatch-state.js` (new), `test/dispatch-state.test.js` | 1 | 60 / 10 / 1 |
| 5 | Branch/PR binding, correction-context assembly (F14, F16, F18, F20-brief) | control-api `src/card-dispatch.js`, `test/card-dispatch-context.test.js`; runner `src/llm.mjs`, `test/llm-brief.test.js` | 1 | 70 / 12 / 1.5 |
| 6 | Scout mode and plan acceptance (F17) | runner `src/scout.mjs` (new), `test/scout.test.js`; control-api `src/scout-plan.js` (new), `test/scout-plan.test.js`; `charts/axle-hub/templates/runners/job-scout.yaml` (new) | 1, 3, 5 | 80 / 14 / 2.5 |
| 7 | Check-fix loop over runner VERIFY and CI (F19) | control-api `src/checkfix.js` (new), `test/checkfix.test.js`; runner `src/runner.mjs`, `src/verify-commands.mjs`, `test/verify-commands.test.mjs` | 1, 5; extends merged `#1398` | 80 / 13 / 2 |
| 8 | Continuation, cancel and redirect (F21-exec, F22) | control-api `src/generations.js` (new), `src/directives.js`, `test/generations.test.js` | 1, 4, 5; extends merged `#1411` and `#1062` | 80 / 13 / 2 |
| 9 | Verdict validity and structured findings (F23, F25, F11) | control-api `src/reviews.js`, `src/verdict-rules.js` (new), `test/verdict-rules.test.js` | 1, 4 | 60 / 10 / 1 |
| 10 | Review runner in a checkout, seeded-defect cards (F10, F24, F26) | runner `src/review.mjs` (new), `test/review.test.js`; `charts/axle-hub/templates/runners/job-review.yaml` (new); `tools/runner-eval/tasks/seeded-*.json` (new) | 1, 7, 9 | 90 / 15 / 3 |
| 11 | Routing, Engineering's narrowed report (F7, F8, F30) | control-api `src/routing.js` (new), `test/routing.test.js`; `agent-packs:spoke-base/skills/work-topology/SKILL.md` | 3, 4, 6 | 70 / 12 / 1.5 |
| 12 | Fast-path/sweep integration, wiring, pointer checks (F9, F12, F32) | control-api `src/{fastpath,sweep,server}.js`, `test/{fastpath,sweep}-topology.test.js` | 2, 4, 8, 9, 11 | 70 / 12 / 1.5 |
| 13 | Parallel fan-out, admission overlap refusal, concurrency cap (F29; SF decisions 32, 34) | control-api `src/fanout.js` (new), `test/fanout.test.js` | 1, 11 | 50 / 8 / 1 |
| 14 | Telemetry, cost per accepted result, dashboards — backed by SF Phase 1 run ledger (F15, N2, N3; SF decision 40) | control-api `src/lifecycle-telemetry.js` (new), `test/lifecycle-telemetry.test.js`; `schemas/pulse-dashboard.v3.json` (new) | 1 (events); dashboards after 12 | 60 / 10 / 1 |
| 15 | Lessons loop, pack skills, fixtures (F31) | control-api `src/lessons.js`, `test/{lessons,lessons_retire,lessons_settle}.test.js`; `agent-packs:spoke-base/skills/{coder-dispatch,delegation-tiers,critical-review,board-conventions}/SKILL.md`; `agent-packs:spoke-base/fixtures/topology/**` (new) | 3, 4, 9, 12 | 50 / 9 / 1 |
| 16 | Canary on the frozen suite, retro, closeout (R4, R5; G1–G10) | `tools/runner-eval/{runner_eval/**,README.md,canary/**}` (canary new); `docs/status/**` (canary note) | 1–15 | 110 / 16 / 8 |

### 5.1 Unit 1 — Schema, atomic lease, idempotency and seams

- **Goal:** one active execution per lease key, idempotent re-dispatch, and the inert seams that keep every later unit's OWNS disjoint. Starting point: draft `#1386` (hub card `1904603710437197202`, ENG-IDEM-01), rebased. Also delivers the **runner claim lease** consolidated from Software Factory Phase 6 (`docs/prd/software-factory-module-prd.md` decision 32; `docs/plan/software-factory-and-build-lane-plan.md` unit S605; periodic runner heartbeat and stale-claim reclaim ship in SF Phase 6 units S602/S603 per decision 44).
- **Steps:** rebase `#1386` onto the PRD key and trim it to this unit's OWNS. Hunks in `README.md`, `test/fakes.js`, `test/runners.test.js`, `test/card_dispatch.test.js`, `test/hub_runners.test.js` or `test/runners_llm.test.js` are re-homed into `admission.js`, `schema.sql`, `runners.js` and `test/admission.test.js`, or dropped. `openapi.yaml` stays here: inert path entries for the later units' routes land beside the `app.js` stubs, and no later unit edits it. Extend the `runners` DDL with `dispatch_generation`, `dispatch_owner`, `supersedes_runner_id`, `check_fix_rounds`, `continuations`, `question` (jsonb) and the partial unique index (P1); land the later units' tables in the same idempotent pass (`runner_outbox`, `review_findings`, `tenant_runner_limits`, telemetry columns); extract the create path into `admission.js` with the pre-model gate order of F13; add `needs-input` and `partial` to the ledger's states; add inert route stubs and config keys (kind allowlist `edit,scout,review`; verify, cap, scout and review template keys) to `app.js` and `charts/axle-hub/values.yaml`. Extend `runners.cancel` (merged `#1062`) with an authorization seam — dispatch owner, accountable owner, or human, plus a reason — and a checkpoint hook that is a no-op until unit 8. Tenant tokens and bootstrap tokens stay refused. Unit 8 calls the seam and does not edit `runners.js`.
- **Measurable acceptance:** 100 concurrent identical POSTs of one card create one runner row and one Job; the other 99 receive the same identity with no added spend (F3); unchanged re-POST idempotent; changed brief without a generation transition refused (F4); a crashed lease expires to a terminal report before reuse; invalid work rejected synchronously with zero runner or specialist tokens; the cancel seam refuses a tenant token and a bootstrap token, accepts an authorized actor and a reason, and invokes the checkpoint hook before the Job is deleted.
- **Tests:** `admission.test.js` — the 100-dispatch concurrency test against the real database; idempotency and supersession; lease expiry; DDL idempotency; backfill; cancel-seam authorization and the no-op hook.
- **Spoke check:** canary spoke — dispatch the same harmless docs card twice concurrently; expect one runner id, one Job, one queued comment (PRD R1's check, verbatim).
- **Dev cost:** USD 100 · 18 h · 3 runner-h. **Run cost:** negligible (one partial index on a small active set).
- **Risk:** the `#1386` rebase drifts from its reviewed intent — rebase only, list deviations on the card. Lease deadlock after a crash — expiry derives from terminal state plus time and reports before reuse.
- **Rollback:** revert; the DDL is additive and inert without `admission.js`.
- **Owner/tier/model class:** Engineering seat dispatches; coding tier, standard edit model class; hub repo only.

### 5.2 Unit 2 — Durable reporting outbox and reconciliation

- **Goal:** no execution transition is ever lost or duplicated on the card (F6).
- **Steps:** `fire()` writes a `runner_outbox` row in the same transaction as the ledger change; `outbox.js` posts to Planka with an idempotency key, bounded retry and backoff; `reconcile.js` compares ledger rows to card comments, converges missing mirrors, sets `reporting_degraded` when Planka is unreachable, never posts a duplicate.
- **Measurable acceptance:** fault injection (lost call, dropped response, double delivery) converges the card to the runner row with zero duplicate comments; `reporting_degraded` appears within one reconcile interval; a dead Planka still lets the execution terminate.
- **Tests:** `reporting-outbox.test.js` with a fake Planka client — lost, retried, duplicated, convergence, degraded flag.
- **Spoke check:** none — hub Control API and hub Planka; verified by fault injection and in the R1 canary.
- **Dev cost:** USD 60 · 10 h · 1.5 runner-h. **Run cost:** outbox rows and one poll loop, well under USD 5/month.
- **Risk:** outbox growth — prune terminal rows after the reconcile window.
- **Rollback:** revert to direct posting; the table is additive.
- **Owner/tier/model class:** Engineering seat; coding tier, standard edit class.

### 5.3 Unit 3 — Card lint, file-write routing, dispatch-readiness

- **Goal:** deterministic `dispatch-readiness` with reason codes; card defects caught at write time with the fix named (F1, F27, F28); delivers the **ready frontier** and dependency-cycle refusal consolidated from Software Factory Phase 6 (`docs/prd/software-factory-module-prd.md` decisions 31 and 32; `docs/plan/software-factory-and-build-lane-plan.md` unit S605).
- **Steps:** `readiness.js` implements F1's rule list exactly (direct requirements, the `scout` and `engineering` conditions) with reason codes, and computes the ready frontier over open cards (unblocked, unheld, unclaimed) by reading dependency edges from `card-state.v1` (`depends_on`, `parent`, `fork_reason`) — there is no `## DEPS` card section (SF decision 31) — while refusing dependency cycles deterministically. `card-lint.js` refuses escaped newlines in section text, missing SCOPE fields, non-checkable VERIFY, bodies over the 7,500-byte cut, dependency cycles in `card-state.v1` `depends_on`, and briefs carrying the finished artifact — naming the fix in each error — and routes an artifact-carrying card to the deterministic file-write task (existing edit ops) with no model. A VERIFY line is checkable only when it matches the merged `#1398` grammar (prose stays prose). The dispatch-time refusal stays in `card-dispatch.js`; this unit does not edit that file.
- **Measurable acceptance:** fixtures cover every reason code; the same card text always yields the same decision (property test); ready-frontier fixtures release dependents only when `card-state.v1` `depends_on` blockers are Done and refuse cycles; the two false blockers recorded on hub card `1904595090941150505` reproduce as fixtures and return a lint error instead of a blocker report (F27); a "write exactly the document below" card is refused by lint and accepted as a file-write task (F28).
- **Tests:** `readiness.test.js`, `card-lint.test.js` — reason-code matrix, determinism, ready-frontier evaluation and cycle refusal over `card-state.v1` `depends_on`, the two false-blocker fixtures, file-write routing.
- **Spoke check:** none — pure library; observed on a spoke during R2 shadow (proposed route and reasons on the card).
- **Dev cost:** USD 70 · 12 h · 1 runner-h. **Run cost:** zero (no model).
- **Risk:** conservative readiness mis-routes a direct card to Engineering — the acceptable direction (PRD: uncertainty routes to Engineering, never direct).
- **Rollback:** flag readiness to advisory; admission ignores the verdict.
- **Owner/tier/model class:** Engineering seat; coding tier, standard edit class.

### 5.4 Unit 4 — Dispatch-owner/generation card contract and authorized transitions

- **Goal:** the card is the cold-readable lifecycle record; exactly one dispatch owner per generation; the two new states visible (F2, F5, F20, F21-state); keeps dependency edges in `card-state.v1` (`depends_on`, `parent`, `fork_reason`) with no `## DEPS` section per SF decisions 31 and 32 (`docs/prd/software-factory-module-prd.md`; `docs/plan/software-factory-and-build-lane-plan.md` unit S605).
- **Steps:** extend `card-state.v1` in `hub-planka-contract.js` with `dispatch_owner`, `dispatch_generation`, `attempt`, `active_runner`, `terminal_result`, `review_verdict`, `next_action`, `last_transition`, preserving and exposing `depends_on`, `parent`, and `fork_reason` as the sole dependency-edge fields consumed by unit 3's ready frontier and unit 13's fan-out (no `## DEPS` card section); `dispatch-state.js` implements the authorized transition matrix (transfer to Engineering as a Planka transition with author, reason, timestamp; the non-owner refused before a Job exists) and exposes `needs-input` and `partial` on the card with their next actions (answer on the card; continue or hand to the owner per F21).
- **Measurable acceptance:** concurrent Main/Engineering attempts on one generation produce one accepted owner and one deterministic refusal or existing-runner response (F2); a cold reader reconstructs the whole lifecycle and dependency graph (`depends_on`, `parent`, `fork_reason`) from the card plus the linked PR with no session history (F5, G3) — fixture-asserted.
- **Tests:** `dispatch-state.test.js` — owner race, transfer audit trail, refusal, unauthorized generation/owner change on hash mismatch, state exposure for the new states, `card-state.v1` dependency-edge round-trip (`depends_on`, `parent`, `fork_reason`).
- **Spoke check:** canary spoke — after one dispatch, the card shows owner, generation and active runner without history.
- **Dev cost:** USD 60 · 10 h · 1 runner-h. **Run cost:** zero.
- **Risk:** state-block tampering or stale card read — card hash pinned at admission; generation/owner changes require authorized card authors; mismatch refuses (PRD section 7).
- **Rollback:** new fields are additive; old readers ignore them.
- **Owner/tier/model class:** Engineering seat; coding tier, standard edit class.

### 5.5 Unit 5 — Branch/PR binding and correction-context assembly

- **Goal:** one branch and one PR per card; the next generation's brief assembled by the Control API from the ledger and stored findings (F14, F16, F18).
- **Steps:** `card-dispatch.js` extends the `## Previous run` block (today only runner id, status, error class, spend, PR — 631) with the findings as structured items (from `review_findings`), the failing check output, the answer to the runner's question, and the accepted scout-plan slot (filled when unit 6 lands); branch resolution keeps merged `#1379` precedence and the lease key uses the resolved branch; `composeBrief` (llm.mjs:490) renders the new fields, including a `needs-input` finish path (`llmFinish` gains the question outcome and the one `## QUESTION` post); all added text passes the existing redaction; prompt-size metrics per generation.
- **Measurable acceptance:** a correction fixture fails if the reviewer's finding is absent from the brief (F14); a correction run's first commit sits on top of the previous head with no seat turn (F18); a card naming an existing PR never opens a second one, and mismatched/closed/protected/fork heads are refused (F16); cold execution succeeds from the card; prompt size bounded across three generations (metric).
- **Tests:** `card-dispatch-context.test.js` (assembly, redaction, bounded size, branch resolution); `llm-brief.test.js` (rendering, question finish).
- **Spoke check:** none — hub path; exercised end to end in the R4 correction exercise.
- **Dev cost:** USD 70 · 12 h · 1.5 runner-h. **Run cost:** zero coordination; larger correction prompts inside the card budget.
- **Risk:** context leak through findings or logs — redaction before the brief; tests assert no secret-shaped strings survive.
- **Rollback:** revert the brief extension; generations still bind (unit 1).
- **Owner/tier/model class:** Engineering seat; coding tier, standard edit class.

### 5.6 Unit 6 — Scout mode and plan acceptance

- **Goal:** a read-only runner generation that proposes scope; acceptance starts the execute generation (F17).
- **Steps:** `scout.mjs` — its own Job entry (`job-scout.yaml`, no push credential, no branch, no commit, no PR): clone, search, post `## PLAN` through the outbox with files to touch, proposed OWNS and VERIFY, what is left alone, a size estimate and open questions; plan OWNS can never exceed repo policy. `scout-plan.js` — the owner accepts or edits the plan on the card; acceptance fills OWNS and VERIFY and starts the execute generation; a several-deliverable plan goes to Engineering to split; R0/R1 routine-path cards may auto-accept a plan inside policy.
- **Measurable acceptance:** a scout run leaves no ref on the remote (asserted against a real bare remote in test); the execute brief contains the accepted plan; a goal-only fixture reaches a pull request with zero Engineering turns (F17, G2).
- **Tests:** `scout.test.js` (no-ref assertion, PLAN shape, policy-bounded OWNS); `scout-plan.test.js` at admission's seam (accept, edit, split-to-Engineering, auto-accept bounds).
- **Spoke check:** canary spoke — a goal-only harmless docs card routes scout; a `## PLAN` lands on the card; the owner accepts; an execute pull request follows, with no Engineering turn.
- **Dev cost:** USD 80 · 14 h · 2.5 runner-h. **Run cost:** one scout session per scouted card, capped by the card budget (measured in R0/canary; PRD section 9).
- **Risk:** a wrong or too-wide plan — owner-accepted card data (auto-accept only for low-risk routine paths); OWNS never exceed policy; the post-run path check still applies.
- **Rollback:** disable the `scout` kind; readiness falls back to `engineering`.
- **Owner/tier/model class:** Engineering seat; coding tier; plan/read model class for the scout session (per `#1413`'s model table, not defined here).

### 5.7 Unit 7 — Check-fix loop over runner VERIFY and CI

- **Goal:** red checks return to the runner with no seat; the reviewer sees only green heads (F19).
- **Steps:** extend merged `#1398` (`e6fd3ac6`). `verify-commands.mjs` already runs `cd`, `npm ci` and `npm test` and fail-closes anything else; this unit does not widen that grammar and does not edit `llm.mjs` or `card-dispatch.js` (unit 5). `runner.mjs` records the VERIFY outcome on the head. `checkfix.js` drives F19's order — after a push: runner VERIFY, then CI on the PR, then the reviewer; a red result starts the next generation on the same lease and branch with the failing log in the brief (unit 5's field), up to two rounds inside the card budget; a third red stops and reports; the reviewer is woken once, on the first green head — or on the last red head with the failure attached.
- **Measurable acceptance:** a fixture with a failing test reaches green with zero Main, Engineering or Reviewer turns (F19); a third red round stops and produces a durable report (G4); exactly one reviewer wake.
- **Tests:** `checkfix.test.js` (red→green, two-round cap, third-red stop, single wake, budget); `verify-commands.test.mjs` (fail-closed grammar, log capture, no second command dialect).
- **Spoke check:** none — hub loop; exercised as the R4 check-fix exercise.
- **Dev cost:** USD 80 · 13 h · 2 runner-h. **Run cost:** runner minutes for re-runs, inside the card budget; zero coordination tokens.
- **Risk:** a loop that spends without converging — two rounds per head, one card budget, a cap reached is a report (PRD section 7).
- **Rollback:** disable `checkfix.js`; heads go straight to review as today.
- **Owner/tier/model class:** Engineering seat; coding tier, standard edit class.

### 5.8 Unit 8 — Automatic continuation, cancel and redirect

- **Goal:** long work finishes across runner windows; a person can stop or redirect a running card (F21-exec, F22).
- **Steps:** `generations.js` — detect the `partial` outcome `#1411` already produces; continue automatically on the same lease and branch, at most twice and only with progress since the last checkpoint, inside the card budget; otherwise the dispatch owner. Cancel calls the unit 1 seam on merged `#1062`'s route (the `cancelled` state already exists, runners.js:62) and does not edit `runners.js`: the dispatch owner, the accountable owner or a human stops the Job within 60 seconds, the seam's checkpoint hook runs first, the lease is released, and `directives.js` records who and why on the card. Redirect: a changed brief starts the next generation on the same branch.
- **Measurable acceptance:** a long fixture finishes across two continuations with no seat turn; a stalled fixture stops after one; cancel fixture: Job gone within 60 s, checkpoint kept, a new dispatch admitted, the audit row names the canceller (F22, G10).
- **Tests:** `generations.test.js` — continuation with/without progress, cap, cancel timing (fake clock, Job double), redirect, audit.
- **Spoke check:** canary spoke — cancel a running harmless card; expect the Job gone within 60 s and the checkpoint on the branch.
- **Dev cost:** USD 80 · 13 h · 2 runner-h. **Run cost:** runner minutes for continuations, inside the card budget.
- **Risk:** cancel loses work — checkpoint in-scope files before the stop; the audit row is always written.
- **Rollback:** disable automatic continuation (partial goes to the owner as today); the cancel route is inert again.
- **Owner/tier/model class:** Engineering seat; coding tier, standard edit class.

### 5.9 Unit 9 — Verdict validity and structured findings

- **Goal:** only valid, evidenced verdicts count; findings are stored for the correction context (F23, F25, F11).
- **Steps:** `verdict-rules.js` enforces F23 exactly (terminal generation, current PR head SHA against the existing `reviews.head_sha` — schema.sql:305; one verdict per head; `blocked-tooling` rule; evidence-less verdict refused) and stores `changes` findings as structured items (file, line, problem, required change) in `review_findings`; a `changes` verdict increments the fix cycle and returns ownership to the same dispatch owner — two cycles maximum, the third to Human Review (F11). `reviews.js` applies the rules at the decision boundary.
- **Measurable acceptance:** the four PRD fixtures pass — approve during `running` refused; wrong SHA refused; duplicate approve no wake; approve after `blocked-tooling` refused; a state-machine test covers approve, two changes and escalation with no extra runner (F11).
- **Tests:** `verdict-rules.test.js` — the four fixtures, evidence schema, fix-cycle escalation; findings round-trip into unit 5's brief (cross-unit fixture).
- **Spoke check:** none — hub review path.
- **Dev cost:** USD 60 · 10 h · 1 runner-h. **Run cost:** zero.
- **Risk:** a valid verdict refused because the head moved between read and post — rules compare the recorded head at decision time; the refusal names both SHAs.
- **Rollback:** rules become advisory logs; verdicts record but nothing refuses.
- **Owner/tier/model class:** Engineering seat; coding tier, standard edit class.

### 5.10 Unit 10 — Review runner in a checkout and seeded-defect cards

- **Goal:** the reviewer reads and runs the code it judges (F24, F26, F10).
- **Steps:** `review.mjs` — a review Job from `job-review.yaml` with **no push credential**: read-only checkout of the reviewed head; whole-diff reads regardless of file size (chunked reads, never a size-limited tool — the hub-card `1904603016237942148` failure mode); runs the card's VERIFY commands by calling `verify-commands.mjs` (unit 7 owns that file; this unit does not edit it) and records commands and exit codes; posts a verdict per the F25 contract on the requested tier (premium lane records `model_tier: review` and actual model evidence — F10). `seeded-*.json` — seeded-defect cards for `tools/runner-eval`: a gold diff carrying a known defect, graded on whether the review catches it, reported per model.
- **Measurable acceptance:** a 70 KB document and a multi-file change are both reviewed in full (fixture asserts every diff hunk appears in the evidence); commands and exit codes recorded; the premium fixture shows tier and model in directive, review and card evidence; catch rate computed per model (the 80% threshold is enforced at promotion — G7).
- **Tests:** `review.test.js` — full-diff evidence, command log, no-push assertion (bare remote in test), premium-tier evidence, verdict schema.
- **Spoke check:** none — the premium review lane; measured by the two seeded-defect reviews in the R4 canary.
- **Dev cost:** USD 90 · 15 h · 3 runner-h. **Run cost:** one review-runner session per reviewed head, capped by the card budget and reported per review (PRD section 9).
- **Risk:** review-runner cost and reach — no push credential; spend capped by the card; woken only on a green head (unit 7).
- **Rollback:** revert to the seat reviewer; seeded cards stay in the benchmark.
- **Owner/tier/model class:** Engineering seat; review runner on the review tier, a different model family from the implementer (the model table is `#1413`'s).

### 5.11 Unit 11 — Routing and Engineering's narrowed report

- **Goal:** the adaptive route is enforced; Engineering's contract is bounded (F7, F8, F30).
- **Steps:** `routing.js` consumes `readiness.js` and enforces one path per generation — direct, scout-then-execute, or Engineering for decomposition and cross-repository work; never two dispatch owners in one generation (with unit 4's refusals); the route carries the task class defined by `#1413` so readiness selects the model class as well as the path — a card with no class is never `direct` (F30). Engineering report contract per F8: cards created, their OWNS and dependencies, the scout plan it worked from; an empty relay of Main's brief is rejected. `work-topology/SKILL.md` updated to the adaptive route.
- **Measurable acceptance:** the three E2E fixtures of F7 — an exact card direct with no Engineering turn; a goal-only card through scout with no Engineering turn; a multi-deliverable card requires Engineering ownership before dispatch; the runner row and card show the task class.
- **Tests:** `routing.test.js` — the three fixtures, owner exclusivity, class propagation, relay rejection.
- **Spoke check:** R2's check — one exact-file card and one ambiguous card on a spoke; expect `direct` and `engineering` classifications with reasons while shadow routing runs.
- **Dev cost:** USD 70 · 12 h · 1.5 runner-h. **Run cost:** zero coordination; fewer Engineering turns on single-card work (the cost-avoided target, PRD section 9).
- **Risk:** an ambiguous card skips Engineering — conservative readiness; uncertainty routes to Engineering, never direct (PRD section 7).
- **Rollback:** the per-tenant routing flag (4.9) — Engineering-only ownership, lease and idempotency retained.
- **Owner/tier/model class:** Engineering seat; coding tier, standard edit class.

### 5.12 Unit 12 — Fast-path/sweep integration, wiring, pointer checks

- **Goal:** the loops react, boards never go stale, quiet boards cost nothing, the new modules are wired (F9, F12, F32).
- **Steps:** `server.js` constructs and mounts the modules units 2–11 and 13–14 export (the one wiring change; routes exist from unit 1's stubs); `fastpath.js` reacts to reports and reviews with the lease gate — a wake cannot dispatch without the lease — and coalesces per card; `sweep.js` adds the stale-loop invariants: unanswered `needs-input` past the review-wait threshold (15 min agent / 24 h human), `partial` with no continuation, cap-reached cards, unreported terminals (with `reporting_degraded`), and the F32 pointer checks — a card's `plan` and `canonical_pr` fields checked against the repository at its ref; the program EPIC lists every card and pull request of the runner program with owner and state.
- **Measurable acceptance:** an event storm produces one bounded turn (F12); a quiet-board test records zero model calls and one intentionally-idle record; stale cards receive exactly one durable action (G5); the sweep reports the stale plan pointer on hub card `1904603016237942148` as it stands on 2026-11-10 (F32's named acceptance); every terminal row has a durable card action or a sweep finding (F9).
- **Tests:** `fastpath-topology.test.js` (storm coalescing, lease-gated dispatch); `sweep-topology.test.js` (quiet board, each new finding rule, the stale-pointer fixture, EPIC listing).
- **Spoke check:** canary spoke — run the sweep on a quiet board; expect zero model calls and one intentionally-idle record.
- **Dev cost:** USD 70 · 12 h · 1.5 runner-h. **Run cost:** the existing sweep and fast path; the new checks are deterministic.
- **Risk:** wiring regression across many modules — a pure integration diff with every module's tests already green; the full suite runs here.
- **Rollback:** revert the wiring; modules stay unwired and inert.
- **Owner/tier/model class:** Engineering seat; coding tier, standard edit class.

### 5.13 Unit 13 — Parallel fan-out and concurrency cap

- **Goal:** disjoint cards run concurrently under a per-tenant cap (F29); delivers **OWNS overlap refusal at admission** consolidated from Software Factory Phase 6 (`docs/prd/software-factory-module-prd.md` decisions 31, 32, and 34; `docs/plan/software-factory-and-build-lane-plan.md` unit S605).
- **Steps:** `fanout.js` — reads the per-tenant cap (`tenant_runner_limits`, DDL from unit 1), admits disjoint-OWNS cards each with its own branch, unit 1 claim lease, and runner up to the cap, queues the rest, and refuses OWNS overlap between active cards at admission; an integration card waits on its fanned-out blockers by reading `card-state.v1` `depends_on` (via unit 3's ready frontier, F1; no `## DEPS` section per SF decision 31). There is **no per-repository merge slot**: per SF decision 34, one-writer protection on hot paths rests on up-to-date branch protection unless a repository lacks it.
- **Measurable acceptance:** four disjoint-OWNS cards run concurrently; an overlapping fifth is refused at admission; the cap queues the rest (F29); a dependent integration card stays unready until every `card-state.v1` `depends_on` card is Done; no per-repository merge-slot lock is added.
- **Tests:** `fanout.test.js` — cap, overlap refusal, queue drain, integration dependency gate reading `card-state.v1` `depends_on`.
- **Spoke check:** none — hub admission; exercised in the canary's parallel exercise.
- **Dev cost:** USD 50 · 8 h · 1 runner-h. **Run cost:** runner capacity only; the cap bounds it.
- **Risk:** fan-out overwhelms runner capacity — the cap is per tenant with its default set at unit 1; raising it is a human approval (section 8), not an operator self-serve change.
- **Rollback:** cap defaults to 1 — behaviorally today's serial admission.
- **Owner/tier/model class:** Engineering seat; coding tier, standard edit class.

### 5.14 Unit 14 — Telemetry, cost per accepted result, dashboards

- **Goal:** every success metric is computable from structured records (F15, N2, N3), backed by the Software Factory Phase 1 run ledger (`docs/prd/software-factory-module-prd.md` section 8.1 and decision 40; `docs/plan/software-factory-and-build-lane-plan.md` units S121, S123, and S126) so work-topology telemetry and the Software Factory run ledger share one backing store rather than building duplicate stores.
- **Steps:** `lifecycle-telemetry.js` — uses the SF Phase 1 run ledger (`runner.audit-record` and `runner.evidence-recorded` append-only audit events, queried via `GET /api/runners/report?run=<id>` with elapsed time, token/request usage, metered USD — recording unavailable usage as unknown rather than zero — and `from`/`to` date-range queries across hub and tenant routes) as its backing store rather than creating a second run-telemetry table; attaches the work-topology lifecycle fields (F15: route, reason, owner, generation, runner/model/tier, coordination and execution tokens, spend, durations, duplicate suppressions, first-pass acceptance, stale recoveries) onto that ledger stream; aggregates cost per accepted result per route and task class (N3) with duplicate-runner spend asserted exactly zero and computes the N2 percentiles over `from`/`to` windows; `pulse-dashboard.v3.json` presents route mix, cost per accepted result, latency and the token-share diagnostic.
- **Measurable acceptance:** the dashboard computes the G1–G9 measures from the SF Phase 1 run ledger (`runner.audit-record` / `runner.evidence-recorded` / `GET /api/runners/report?run=<id>` with `from`/`to` range) without parsing free-form chat or introducing a duplicate store; cost per accepted result reported per route and task class (with unavailable usage preserved as unknown, never zero); duplicate-runner spend reads exactly zero over the canary window.
- **Tests:** `lifecycle-telemetry.test.js` — event emission at each transition into the run ledger (module fakes), `from`/`to` date-range and `?run=<id>` aggregation, unknown-vs-metered USD handling, zero-duplicate assertion.
- **Spoke check:** none — hub telemetry; read on the hub dashboard.
- **Dev cost:** USD 60 · 10 h · 1 runner-h. **Run cost:** small structured rows, within the USD 10–50/month coordination envelope.
- **Risk:** the token-share metric is mistaken for a gate — labeled diagnostic; the headline is cost per accepted result (G6, G8).
- **Rollback:** stop emitting work-topology lifecycle fields; the underlying SF Phase 1 run ledger (`runner.audit-record` / `runner.evidence-recorded`) and runner state ledger remain unchanged.
- **Owner/tier/model class:** Engineering seat; coding tier, standard edit class.

### 5.15 Unit 15 — Lessons loop, pack skills, fixtures

- **Goal:** the loop teaches itself (F31).
- **Steps:** extend `lessons.js` producers — a `changes` verdict, a refused verdict, a lint error and a `needs-input` question each produce a lesson candidate (the source enum grows; storage exists, schema.sql:486); accepted lessons are proposed as a pull request to the repository's `AGENTS.md`, which every runner and review runner reads (injection into briefs is `#1413`'s scope — this unit guarantees the file and the proposal path). Pack skills updated to observed contracts, and published with R5 only after the canary matches them: `coder-dispatch` (the adaptive route and the real timeout numbers — the skill still says 600/1,800 against a 3,600-second ceiling, PRD section 2), `delegation-tiers` (Engineering narrowed to decomposition and cross-repository work), `critical-review` (checkout, whole diff, run VERIFY, evidence contract), `board-conventions` (`needs-input`, `partial`, cancel and redirect, and the program-EPIC pointer rule, PRD R5); fixtures under `agent-packs:spoke-base/fixtures/topology/`.
- **Measurable acceptance:** a repeated finding class appears once in `AGENTS.md` and its rate drops in the next canary window (F31); a lesson candidate exists for each of the four trigger kinds (fixture-asserted).
- **Tests:** `test/lessons.test.js` (owned here; `lessons_retire.test.js` and `lessons_settle.test.js` stay green); fixture evals per the pack's eval tooling.
- **Spoke check:** none — hub repositories and packs; spokes see the skill changes in R5.
- **Dev cost:** USD 50 · 9 h · 1 runner-h. **Run cost:** zero coordination.
- **Risk:** lesson noise — the table's dedupe key and recurrence clustering already exist.
- **Rollback:** disable the producers; the table keeps its existing sources.
- **Owner/tier/model class:** Engineering seat; coding tier, standard edit class.

### 5.16 Unit 16 — Canary on the frozen suite, retro and closeout

- **Goal:** prove the goals on real boards end to end, then roll out (R4, R5; every G).
- **Steps:** extend `tools/runner-eval` with a canary driver that dispatches the frozen suite as cards end to end (card → dispatch → runner → checks → review) and grades by gold tests; run the PRD R4 evidence-gated short canary — 3 calendar days hub + 3 on one canary spoke, extended once only for coverage or thresholds — with the required coverage of 6.2; the G8 baseline side is the same suite run by Claude Code, Codex and Cursor per `#1412`; score against 6.2; publish the scorecard and lessons (`docs/status/**`); R5 fleet rollout one spoke at a time behind the per-tenant flag with the kill switch live; close the program EPIC (F32).
- **Measurable acceptance:** the scorecard (6.2) is complete, every threshold measured from telemetry, not chat; promotion only when all go gates pass; a no-go produces a findings list on the EPIC and one bounded extension.
- **Tests:** the canary itself is the test; `tools/runner-eval`'s no-model `prove` must still pass untouched.
- **Spoke check:** the canary spoke is the check — every coverage item runs there or on the hub per R4.
- **Dev cost:** USD 110 · 16 h · 8 runner-h (canary runs, baselines, extension allowance). **Run cost:** transient canary spend inside the development estimate, plus steady-state review-runner and scout sessions thereafter.
- **Risk:** coverage or thresholds unmet on the first window — one extension only for coverage/thresholds (PRD R4); anything else is a no-go with findings.
- **Rollback:** per-tenant kill switch; routing returns to Engineering-only ownership; the lease, idempotency and outbox stay (PRD section 7).
- **Owner/tier/model class:** Casey owns the go/no-go; the Engineering seat runs the canary driver; review tier on the premium lane for the seeded reviews.

### 5.17 Order, dependency graph and critical path

```mermaid
flowchart TD
  U1[U1 lease+schema+seams] --> U2[U2 outbox]
  U1 --> U3[U3 readiness+lint]
  U1 --> U4[U4 card contract]
  U1 --> U5[U5 binding+context]
  U3 --> U6[U6 scout]
  U5 --> U6
  U5 --> U7[U7 check-fix]
  U4 --> U8[U8 continue+cancel]
  U5 --> U8
  U4 --> U9[U9 verdict validity]
  U7 --> U10[U10 review runner]
  U9 --> U10
  U3 --> U11[U11 routing]
  U4 --> U11
  U6 --> U11
  U2 --> U12[U12 integration+sweep]
  U4 --> U12
  U8 --> U12
  U9 --> U12
  U11 --> U12
  U1 --> U13[U13 fan-out]
  U11 --> U13
  U1 --> U14[U14 telemetry]
  U12 --> U14
  U12 --> U15[U15 lessons+skills]
  U9 --> U15
  U3 --> U15
  U4 --> U15
  U12 --> U16[U16 canary]
  U13 --> U16
  U14 --> U16
  U15 --> U16
  U10 --> U16
```

- **Critical path** (engineering hours, earliest finish on the graph): U1 (18) → U5 (12, in parallel with U3 at 12, and U6 waits for both) → U6 (14) → U11 (12) → U12 (12) → U14 (10; the graph edge waits on U12) → U16 (16) = **94 hours**. U4 does not precede U5. U10 is off this path (U1 → U5 → U7 → U10 → U16 finishes at 74). U5 needs only unit 1's DDL (findings are consumed from `review_findings` with fixture-inserted rows), so U9 runs in parallel with U5 rather than before it.
- **Parallel tracks after U1:** (a) U2 outbox; (b) U3 → U6 → U11 routing; (c) U4 → U8 states-and-control; (d) U5 → U7 → U10 runner loop; U9 after U4, in parallel with U5. U13 starts after U1+U11; U14 after U1 (dashboards after U12); U15 after U12.
- **Suggested waves** (each wave's units share no OWNS and can be dispatched concurrently): wave 1 — U1; wave 2 — U2, U3, U4, U5; wave 3 — U6, U7, U8, U9, U14 (events); wave 4 — U10, U11, U13; wave 5 — U12; wave 6 — U15, U14 (dashboards); wave 7 — U16.
- **R-stage mapping** (PRD section 8): R0 telemetry shadow overlaps U14's event seam; R1 ships with U1+U2; R2 with U3 (shadow readiness); R3 after U11 (hub direct fast path, flag-gated); R4 is U16; R5 follows U16's promotion.

## 6. Verification and acceptance

### 6.1 Test strategy

Declared commands only (`services/control-api` `npm test` / `npm run lint`, `services/runner` `node --test`, each module's own test file). The suite is written with the units and green before each unit's pull request is marked ready.

| # | Test | What it proves (requirement) | Unit |
|---|---|---|---|
| T1 | Concurrency: 100 identical dispatches of one card (parallel POSTs, real database) | one row, one Job, one lease; 99 same-identity responses, no spend (F3, N1, G1) | 1 |
| T2 | Idempotency and supersession: unchanged re-POST; changed brief without a transition; explicit fix-cycle transition | idempotent; refusal; exactly one next generation with `supersedes_runner_id` (F4) | 1 |
| T3 | Owner race: Main and Engineering attempt the same generation concurrently | one owner, one deterministic refusal, no second Job (F2, G2) | 4, 11 |
| T4 | Outbox fault injection and dedupe: Planka call lost, retried, delivered twice; reconcile | no lost transition, no duplicate comment, `reporting_degraded` (F6) | 2 |
| T5 | Stale lease expiry: a crashed process leaves an active lease | terminal report before reuse; no deadlock | 1 |
| T6 | Routing fixtures: exact-file, goal-only, multi-deliverable, blocked; every reason code | deterministic route; same text, same decision (F1, F7) | 3, 11 |
| T7 | Existing-PR correction: existing open PR, plus mismatched/closed/protected/fork heads | never a second PR; bad heads refused (F16, the `#1384` class) | 5 |
| T8 | Check-fix loop: a failing-test fixture; a fixture that stays red | red→green with zero seat turns; third red stops; one reviewer wake (F19, G4) | 7 |
| T9 | Cancel and redirect: cancel a running Job (fake clock, Job double); changed brief after | Job gone in 60 s, checkpoint kept, lease released, audit row; redirect on the same branch (F22, G10) | 8 |
| T10 | Review correction cycles: approve; changes → correction → changes → escalation | two cycles maximum, third to Human Review, no extra runner (F11) | 9 |
| T11 | Verdict validity: approve during `running`; wrong SHA; duplicate; after `blocked-tooling`; evidence-less | each refused or dropped, no wake, reason named (F23, F25) | 9 |
| T12 | Quiet board: sweep and fast path over a board with nothing due | zero model calls, one intentionally-idle record (F12, G6) | 12 |
| T13 | Tenant isolation: cross-tenant lease, telemetry, outbox, fan-out, readiness | every query slug-scoped; cross-tenant refused (N4) | 1, 13, 14 |
| T14 | Seeded-defect review and premium lane: seeded cards on the review tier | catch rate per model; premium evidence in directive, review and card (F10, F26, G7) | 10 |
| T15 | Full-diff review: a 70 KB document and a multi-file change | reviewed in full; commands and exit codes recorded (F24) | 10 |
| T16 | Partial continuation: a long fixture; a stalled fixture | two continuations, no seat turn; a stalled one stops after one (F21) | 8 |
| T17 | Needs-input: a truncated-brief fixture; an answer on the card | a question, not a guess; the answer resumes the branch; unanswered is a sweep finding (F20, G10) | 5, 8, 12 |
| T18 | The two false blockers from hub card `1904595090941150505`, as fixtures | lint error with the fix named (F27) | 3 |
| T19 | File-write routing: a "write exactly the document below" card | refused by lint; accepted as a model-free file-write task (F28) | 3 |
| T20 | Parallel fan-out: four disjoint-OWNS cards, an overlapping fifth, cap overflow | four concurrent; fifth refused; rest queued (F29) | 13 |
| T21 | Frozen suite end to end: `tools/runner-eval` cheap tasks dispatched as cards | rate, cost and wall time against the three baselines (G8, G9) | 16 |

### 6.2 Canary scorecard and go/no-go (PRD R4)

Measured from lifecycle telemetry (unit 14), not chat. The frozen-suite rows are the same tasks dispatched as cards and graded by `tools/runner-eval` (`score` against gold tests; `prove` stays no-model). Casey's order is quality, then cost per accepted result, then latency (G8). Evidence-gated short canary: 3 calendar days hub + 3 on one canary spoke, extended once only for required coverage or thresholds.

**Required coverage before scoring:** at least 10 representative coding cards including direct, scout and Engineering-routed; the frozen cheap suite of `tools/runner-eval` as cards; one controlled duplicate-admission test; one check-fix; one partial-continuation; one question; one cancel; two seeded-defect reviews; one independent premium review.

| Gate | Threshold | Zero tolerance? |
|---|---|---|
| Duplicate active runners (G1) | zero during the canary, including the controlled duplicate test | yes — any duplicate is a no-go |
| Self-reviews (G7) | zero | yes |
| Accepted invalid verdicts (G7, F23) | zero | yes |
| Unreported terminals (G4, F9) | zero | yes |
| Stale WIP past threshold (G5) | < 5% | no |
| p95 mirror latency (N2) | < 60 s | no |
| p95 admission (N2) | < 5 s excluding repository fetch | no |
| p95 report/review wake (N2) | < 2 min | no |
| Cancel effect (N2, G10) | ≤ 60 s | no |
| Accepted-result rate on the frozen suite (G8 quality) | at least the best of Claude Code, Codex and Cursor on the same `tools/runner-eval` tasks (baselines per `#1412`) | no |
| Cost per accepted result (G8, N3) | reported per route and task class from those cards; duplicate-runner spend exactly zero over the canary window. The USD multiple versus the best baseline is `#1413` OR-Q1 — reported, not gated, until Casey sets it | yes for duplicate spend; the multiple is not a gate yet |
| Latency to an accepted pull request (G8) | median wall time from Ready to accepted pull request on the same suite, reported against the `#1413` OR-Q1 multiple and not gated until Casey sets it. The p95 gates are the N2 rows above | no |
| Median runners and verdicts per accepted PR (G9) | at or below the R0 baseline (the PRD's own cards: five runners, about twelve verdicts, two documents) | no |
| First-pass acceptance (G9) | no regression versus the R0 baseline | no |
| Seeded-defect catch rate (G7, F26) | at least 80% | no |
| Coordination-token share (G6) | below 15% of project tokens, diagnostic only | no |

**Go:** coverage complete and every gate met → R5 fleet rollout, one spoke at a time, per-tenant flag, kill switch live, topology metrics and lessons published, pack skills confirmed against observed behavior. **No-go:** any zero-tolerance breach or a missed gate → findings on the EPIC and one bounded extension for coverage/thresholds only; a second miss ends the canary and routing stays off while the findings become cards.

### 6.3 Tiling audit

Every PRD requirement maps to at least one unit; the first unit listed implements, the others enforce or measure.

| Req | Unit(s) | Req | Unit(s) | Req | Unit(s) |
|---|---|---|---|---|---|
| F1 | 3, 11 | F12 | 12 | F23 | 9 |
| F2 | 4, 11 | F13 | 1, 3 | F24 | 10 |
| F3 | 1 | F14 | 5 | F25 | 9 |
| F4 | 1 | F15 | 14 | F26 | 10, 16 |
| F5 | 4, 2 | F16 | 5 | F27 | 3 |
| F6 | 2 | F17 | 6 | F28 | 3 |
| F7 | 11 | F18 | 5 | F29 | 13 |
| F8 | 11 | F19 | 7 | F30 | 11, 3 |
| F9 | 7, 8, 12 | F20 | 4, 5, 12 | F31 | 15 |
| F10 | 10 | F21 | 8, 4 | F32 | 12, 16 |
| F11 | 9, 4 | F22 | 8 | N1 | 1 |
| G1 | 1, 16 | G6 | 3, 12, 14 | N2 | 14, 16 |
| G2 | 4, 11 | G7 | 9, 10, 16 | N3 | 14 |
| G3 | 4, 2 | G8 | 16, 14 | N4 | 1, 6, 10, 16 |
| G4 | 7, 8, 12 | G9 | 16, 14 | X1 | none — the exclusion itself, asserted at review of every unit |
| G5 | 12 | G10 | 5, 8, 16 | | |

## 7. Cost estimate

Planning estimates, not quotes; the loop compares actuals (spend tagged per project) and escalates on overrun. The binding caps are the PRD caps in the table. They are at or under 1.5 × the top of the PRD planning band. 1.5 × this plan's engineering-hour sum would be 291, so the PRD cap of 285 hours is the tighter limit.

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development model spend | USD 1,160, the sum of the section 5 unit costs (PRD range 650–1,300) | sixteen units; `#1379`, `#1411`, `#1412`, `#1062` and `#1398` are merged and `#1386` exists as a draft, which lowers the new units' size | USD 1,950 |
| Engineering hours | 194, the sum of the section 5 unit hours (PRD planning band 130–190; critical path 94) | per-unit estimates; waves 2–4 run four units in parallel. 194 is above the planning band and under the cap | 285 hours |
| Runner-hours | 32.5, the sum of the section 5 unit runner-hours (PRD planning band 20–32) | unit self-tests plus the canary's 8 runner-hours. 32.5 is above the planning band and under the cap | 48 runner-hours |
| Human review hours | 15 (PRD range 12–18) | one premium-lane review per unit plus the go/no-go | 27 hours |
| Run cost, coordination | USD 10–50/month fleet-wide | assumptions: uniqueness checks, outbox rows and telemetry are small; fast path and sweep already exist and call no model; ~10 active tenants, < 5,000 lifecycle events per tenant per month | USD 100/month before a new human approval |
| Run cost, per card | one scout session per scouted card and one review-runner session per reviewed head, capped by the card budget | per-session spend unknown until R0 and the canary measure it (PRD section 9); the reviewer already spends tokens per review today, without a checkout | card budget |
| Cost avoided | target USD 200+/month plus runner capacity | eliminates duplicate runners, Engineering turns on single-card work, repeated verdicts and cold correction runs; baseline measured in R0 | n/a |

## 8. Risks, rollback, human edges

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Dual-source drift (Planka vs ledger) | medium / high | outbox with dedupe, reconciliation, visible `reporting_degraded`, no silent transitions (unit 2) |
| Lease deadlock after a crash | medium / medium | expiry from terminal state plus time; expiry reports before reuse (unit 1, T5) |
| Bad readiness classification sends an ambiguous card direct | low / high | conservative readiness; uncertainty routes to Engineering; shadow comparison in R2 (units 3, 11) |
| Engineering becomes a token-heavy relay | medium / medium | required value-added report; empty relay rejected; direct cards bypass it (unit 11) |
| Loops spend without converging (check-fix, continuation, review-fix) | medium / medium | two rounds / two continuations / two cycles, all inside one card budget; a cap reached is a report (units 7, 8, 9) |
| Review-runner cost and reach | medium / low | no push credential; spend per review capped by the card; woken only on green heads (units 7, 10) |
| Scout plan wrong or too wide | medium / medium | owner-accepted card data; auto-accept only for R0/R1 routine paths; OWNS never exceed policy (unit 6) |
| Context leak through findings, logs or answers | low / high | existing redaction before the brief; tests assert no secret-shaped strings survive (unit 5) |
| Reviewer bottleneck | medium / medium | wake only on a green head; 15-minute agent threshold; premium lane only when requested or risk requires (units 7, 12) |
| Wiring regression across many new modules | low / medium | unit 12 is a pure integration diff; every module's tests land with its unit |
| Rollback of the whole routing change | planned | per-tenant flag / kill switch returns Engineering-only ownership; the lease, idempotency and outbox are independently safe and are **not** rolled back with routing (PRD section 7) |

**Human edges.** People merge: every pull request in this program — units and lessons proposals alike — is merged by a person; no automatic merge of core or human-gated changes (X1). A human (Casey, or the operator role for the switch) approves, before the fact, each of: any cap increase (the development caps in section 7, the USD 100/month coordination cap, per-tenant concurrency caps, card budgets above default); any policy change (repo/path policy, OWNS rules, merge classes, approval gates); any IAM or secrets change (none is planned — the scout and review templates *remove* a credential); any production or customer-facing change (R3 hub enablement, R4 canary-spoke enablement, each R5 spoke, re-enabling a tenant after a kill switch). Everything else stays autonomous inside the caps.

**Open questions for a human:** none blocking. The G8 cost and wall-time multiples are owned by `brightwire-ai/axle#1413` (OR-Q1 there) and are reported, not gated, until Casey sets them.

## 9. Sources

Repository files are read on `main`; line references appear in section 2 where they were verified.

- `brightwire-ai/axle:docs/prd/agent-runner-work-topology-prd.md` — PRD v0.2: G1–G10, F1–F32, N1–N4, X1, decisions, risks, R0–R5, the sixteen units (section 8), cost basis.
- `brightwire-ai/axle:docs/prd/spoke-project-workflow-prd.md` — board doctrine kept: Planka bus, card contracts, deterministic supervision.
- `brightwire-ai/axle:services/control-api/src/` — `card-dispatch.js`, `runners.js`, `schema.sql`, `reporting.js`, `fastpath.js`, `sweep.js`, `reviews.js`, `lessons.js`, `directives.js`, `hub-planka-contract.js`, `conversation-contract.js`, `spoke-broker-identity-contract.js`, `app.js` (as cited in sections 2–3).
- `brightwire-ai/axle:services/runner/src/{runner,llm,verify-commands}.mjs`, `services/runner/README.md` — checkpoints, `llmFinish`, `composeBrief`, branch-keep, the `#1411` outcome, and the merged `#1398` VERIFY grammar on `main`.
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — runner timeout ceiling and configuration this plan extends.
- `brightwire-ai/axle:docs/plan/runner-harness-parity-plan.md` — baseline gap list; the boundary with `#1413`.
- `brightwire-ai/axle:tools/runner-eval/` — frozen suite, caps, card emitter, grader.
- `brightwire-ai/axle#1379` — existing-PR head update, merged 2026-11-10.
- `brightwire-ai/axle#1411` — checkpoints and kept partial work, merged 2026-11-10.
- `brightwire-ai/axle#1412` — `tools/runner-eval` benchmark and baselines, merged 2026-11-10.
- `brightwire-ai/axle#1413` — runner-quality PRD (merged 2026-11-10, approved v0.2 by Casey on 2026-11-20): the Job interior; the G8 multiples (OR-Q1).
- `brightwire-ai/axle#1386` — atomic admission draft, unit 1's starting point, from hub card `1904603710437197202` (ENG-IDEM-01, Human Review, Hub Operations board).
- `brightwire-ai/axle#1398` — runner-executed VERIFY, merged 2026-11-11 (`e6fd3ac6`); unit 7 extends `verify-commands.mjs` and does not reopen the pull request.
- `brightwire-ai/axle#1062` — hub cancel, merged 2026-11-10; unit 1 adds the authorization and checkpoint seam, unit 8 calls it.
- `brightwire-ai/axle:services/control-api/openapi.yaml` — route catalog; unit 1 owns the inert path entries so later units do not share the file.
- `brightwire-ai/axle#1384` — the closed v0.1-plan pull request and the second-PR failure it recorded; commit `b7b51e0` is the superseded v0.1 plan, reference only.
- Hub Planka cards `1904595090941150505`, `1904603016237942148` — the PRD's own five-runner/twelve-verdict history, the invalid-verdict and unread-file evidence, the stale plan pointer F32 names.
- Hub Planka cards `1900953321288501118`, `1901220501674526227` — operational duplicate-dispatch evidence.
- Hub Planka card `1905395601567122645` — v0.2 work-loop amendments accepted by Casey 2026-11-10.
- `your-org/packs-repo:spoke-base/skills/{coder-dispatch,delegation-tiers,critical-review,work-topology,board-conventions}/SKILL.md` — the contracts units 11 and 15 update. `board-conventions` is the R5 card-state skill (PRD section 8).
- `brightwire-ai/axle:docs/prd/software-factory-module-prd.md` — Software Factory PRD v0.5: decisions 31 (`card-state.v1` dependency edges, no `## DEPS`), 32 (ready frontier, overlap refusal, and lease consolidated into this plan), 34 (no per-repository merge slot; one-writer rests on up-to-date branch protection), 40 (Phase 1 run ledger as unit 14's backing store), and 44 (runner heartbeat and reclaim).
- `brightwire-ai/axle:docs/plan/software-factory-and-build-lane-plan.md` and `docs/plan/software-factory-and-build-lane-units.json` — Software Factory and spoke build lane plan: units S121, S123, S126 (Phase 1 run ledger backing unit 14), S602–S603 (heartbeat/reclaim), and S605 (ready frontier, overlap refusal, and lease ownership in units 1, 3, 4, and 13).
- `brightwire-ai/axle:ci/doc_lint.py` — scope check for this document (install docs and chart values only).

## Implementation status

- 2026-11-10 — plan drafted against PRD v0.2 on its own branch; PR to follow. No runtime or policy change in this document.
- 2026-11-11 — cost rollup corrected to the sum of the unit table (USD 1,160, 194 engineering hours, 32.5 runner-hours, critical path 94). Units 7 and 8 retargeted onto merged `#1398` and `#1062`. Cancel authorization stays in unit 1's `runners.js`; `verify-commands.mjs` is unit 7's. Scorecard names cost per accepted result and latency. `board-conventions` added to unit 15. No runtime or policy change.
- 2026-12-10 — aligned with Software Factory PRD v0.5 decisions 31, 32, 34, and 40 (plan units S126 and S605): unit 14 explicitly names the SF Phase 1 run ledger (`runner.audit-record`, `runner.evidence-recorded`, `GET /api/runners/report?run=<id>` with elapsed time, usage, metered USD, and `from`/`to` date range) as its backing store; section 4.10 and units 1, 3, 4, and 13 explicitly record ownership of the runner claim lease (unit 1), `card-state.v1` dependency edges (`depends_on`, `parent`, `fork_reason`) with no `## DEPS` section (unit 4), ready frontier and cycle refusal (unit 3), and OWNS overlap refusal at admission with no per-repository merge slot (unit 13; one-writer rests on up-to-date branch protection). No runtime or policy change.
