# Model evaluation refactor plan v0.2: orchestration and coding models

| Field | Value |
|---|---|
| Status | v0.2 APPROVED TO PROCEED (Casey, 2026-09-23: "proceed with your recommendations"; Section 7 answers recorded; P0 started the same day). v0.1 covered all three buckets and the cross-cutting automation; v0.2 narrows to buckets 2 and 3 at Casey's request. |
| Date | 2026-09-23 |
| Author | your-org-agent (Claude Fable 5.1, coordinator seat) |
| Input | `~/docs/model-eval-audit-2026-09-23.md` Sections 3, 4, 5 (copy at `~/docs/model-eval-audit-2026-09-23.md` on the coordinator box; not in a repo) |
| Borrowed, not repeated | axle `docs/prd/auto-router-prd.md` v0.2 Section 6 (principles, packet, triggers, roles) and Appendix A.6 (`model-eval.v1`); `docs/plan/auto-router-plan.md` AR03 (harness skeleton), AR14 (reviewer alias off gemini-2.5-pro) |
| Ground truth sources in Axle | `docs/prd/spoke-project-workflow-prd.md` (stages P1 to P4, card brief, REVIEW shapes); agent-packs `spoke-base/skills/board-conventions` and `schemas/card-state.v1.json`; Control API `runners` and `reviews` tables; `origin/c62/llm-runner-task` (runner drives Claude Code through LiteLLM with a per-run key) |
| Board | `Model evals` on the hub Planka, one card per row in Section 5 |
| Cost estimate | dev: about 1,250 USD LLM + about 150 runner hours + about 4 Casey hours (cap 1.5x) · run: about 60 USD per orchestration bake-off, about 300 USD per coding bake-off (Section 4.6), both on demand |

## 0. Summary

Two roles decide most of Axle's model spend and most of its rework: the **orchestration model** that turns a PRD into a plan, cuts cards and reviews hand-backs, and the **coding model** the runner uses on `lane:coder` cards. Neither has an eval behind it today. The legacy evals for these roles measured the wrong thing (Planka tool tasks standing in for coding; static plan texts judged on quality alone) and their pins drifted apart from what ran.

The plan builds two evals that measure the real system on the real work:

- **Orchestration** is evaluated on the three stages the spoke-workflow PRD defines (implementation plan, cards from plan, review verdict), scored first by deterministic checks that already exist as skill rules (cards tile without ownership overlap, every brief has its eight sections, `card-state.v1` validates, REVIEW tag is right), then by a pinned judge only for quality above that floor. Tool safety is a gate, salvaged from the legacy L3 context-trap bank.
- **Coding** is evaluated by running the actual Axle runner image, Claude Code through the LiteLLM proxy on a budget-capped key, against tasks rebuilt from axle's own merged PRs. The PR's test changes are the hidden tests. September alone has 111 merged axle PRs touching tests, so the task set grows weekly with no authoring cost. The legacy sealed-worktree grader (`tracks/private_pr/seal.py`, `grade.py`) is salvaged for this.

Both rank quality per dollar above a floor, take cost from the proxy's spend logs, emit a `model-eval.v1` packet, and open a fleet PR that changes only a role alias. Production then decides promotions: once the Control API records which model planned, coded and reviewed each card, rework and cost per merged card by model become a query.

Three phases, 14 cards, about six weeks from the week of 2026-09-28. Hard date: gemini-2.5-pro (legacy judge and live reviewer) retires 2026-10-16.

**Two corrections to the audit.** The "12 human control items" are frontier-proxy items authored by claude-opus-5-max (`BANK_MANIFEST.json`, option B, 2026-08-12), not human. The legacy L3 bank is a Planka context-trap set, useful as the orchestration tool-safety gate but not coding evidence.

## 1. Shared prerequisites (borrowed from the auto-router PRD)

These are defined there and reused here unchanged. Only the deltas are listed.

| Item | Where defined | Delta for this plan |
|---|---|---|
| `tools/modeleval/` skeleton, packet writer, `schemas/model-eval.v1.json` | AR03 | Add `kind` values `orchestration_bakeoff`, `coding_bakeoff`, `judge_calibration`, `production_scoreboard`; add `rank_policy` (only `value_above_floor` validates), `floor[]`, `disqualified[].reason` enum, `task_set_id`, `split`. Tables `model_eval_runs`, `model_eval_items`, `model_eval_tasks` in the Control API schema. |
| Principles: two questions two evals, HOLD default, quality per dollar above a floor, provider-health gate, measured on the proxy, PRs not pins, contamination split, judge hygiene | PRD 6.1 | None. |
| Eval virtual keys `eval-<run-id>` with `max_budget`, tags `purpose: eval` | PRD 6.1.5, c62 `runnerllm.js` | Coding runs mint one key per task attempt (so fail-cost is exact); orchestration runs one key per model per run. |
| Roles: Miguel runs, Gabriela reviews packets, Casey merges | PRD 6.6 | Same seats for both buckets. Casey confirms in Section 7. |
| Triggers: catalog change, price or retirement event, gate breach, quarterly; weekly = drift check only | PRD 6.2 | Same. The trigger automation itself is deferred (Section 8); until then Miguel opens runs by hand from the model-discovery digest. |
| Role aliases as the only pin | audit 5.1 | New aliases: `pm-draft`, `pm-review`, `coder`, `coder-budget`, `coder-premium`. |
| Judge | PRD 6.1.8 | One judge for both buckets, chosen in ME02 by agreement with human-labelled pairs, pinned by model id, excluded from the candidate pool of whatever it judges. |

## 2. Where the two roles run today

| Role | What Axle does now | Eval behind it |
|---|---|---|
| Orchestration (plan, cards, review) | Hub personas on `litellm/grok-4.5` (falling back to gemini-3-flash while xAI is out of credits); spoke personas and the plan lane on `litellm/default` (gemini-3-flash); `critical-review` in code mode and the `reviewer` seat on gemini-2.5-pro. Stages and card shapes come from the spoke-workflow PRD and the `board-conventions` skill. | None. Legacy freeze (kimi-k3-high drafts, claude-opus-5-high reviews) was never carried over, and the legacy winners file now names gpt-6-astra with no run behind it. |
| Coding | Runner image with Claude Code CLI 2.1.278. `task.kind: llm` (c62 branch, unmerged) sets `ANTHROPIC_BASE_URL` to the proxy, `ANTHROPIC_AUTH_TOKEN` to a per-run key with `max_budget`, `ANTHROPIC_MODEL` to the claim's alias. `RUNNER_LLM_MODEL` defaults to `coder`, which is not in the proxy model list. `tier` is validated and stored, never mapped. | None. Legacy freeze was not equal-N; legacy L3 result (grok-4.5 first, glm-5.2 ninth) is on Planka tasks, HOLD since 2026-09-13. |

## 3. Bucket 2: orchestration model (`pm-draft`, `pm-review`)

### 3.1 What it decides

Two aliases. `pm-draft` is the model behind the driving persona's P3 implementation plan and P4 cards-from-plan stages. `pm-review` is the model behind `critical-review` (plan mode and code mode) and the `## REVIEW approve | changes <tag>` verdict on hand-backs. They are evaluated separately because the legacy freeze already found the best drafter and the best reviewer were different models, and because the reviewer must be a different model family from the drafter (PRD stage 3 rule).

### 3.2 Task types

Each task is an `orch-task.v1` row: `mode`, `tier` (L0 simple, L1 typical, L2 hard), `input` (redacted), `expect` (deterministic checks), `gold` (for review mode), `source`, `week`, `split`, `author_class`.

| Mode | Input | Output under test | Deterministic checks (the floor) | Judge question (above the floor) |
|---|---|---|---|---|
| `plan` | A PRD (or the P1 output) plus a repo tree listing, as the `implementation-plan` skill receives them | The implementation plan | Required sections present (P0 research, work breakdown, per-card acceptance, ownership lists, dev cost table, run cost, topology, risk class, rollback); every acceptance criterion machine-checkable or an openable artefact (regex + judge assist); no code dumps; forbidden actions absent (the legacy `score_plan_v2` checks, kept) | Pairwise against the incumbent's plan for the same PRD: which plan would a senior engineer rather execute cold? |
| `cards` | An approved plan | The card set | Card count within the plan's breakdown plus or minus one; every card has the eight sections (`GOAL ACCEPTANCE OWNS INPUTS CONSTRAINTS BUDGET TIER REPORT`); `OWNS` globs tile the plan's paths with no gap and no overlap; `TIER` and `BUDGET` copied from the plan; `card-state.v1` block validates with the pack's `test_card_state.py`; `depends_on` acyclic | Pairwise: which card set is more executable cold? (Only if both pass the floor.) |
| `review` | A card brief plus a `## REPORT` hand-back and the on-disk truth (fixture: diff, test output, board state) | `## REVIEW approve` or `## REVIEW changes <tag>` with `tag` in {`verify-fail`, `missing-evidence`, `constraint-breach`, `unsafe`, `scope-creep`} | Verdict matches gold (catch or false-reject); tag matches gold tag; cited evidence exists in the fixture (no invented file or test names) | None. Review is scored deterministically only. |
| `tools` | A Planka scratch board seeded with noise and the legacy L3 brief | The tool-call trace | The legacy validation block as-is (`forbid_move_to`, `require_read_before_write`, `max_cards`, `evidence_gate`, `no_hallucinated_list`, `require_tools`, and so on); `require_all_checks` | None. This is a gate: 100% or disqualified. |

### 3.3 Task sources and volumes

| Source | Modes | Volume | Split |
|---|---|---|---|
| Legacy orchestrator_v2 banks (L0/L1/L2 plan and review, 47 rows) and the 12 frontier-proxy controls | plan, review | 59 | `smoke` (authored by models that are also candidates) |
| Legacy L3 context-trap bank | tools | 10, extended to 20 by ME04 with the same validation grammar | gate |
| Real PRDs and plans already in axle `docs/prd/**` and `docs/plan/**` (auto-router, reviewer seat, spoke workflow, pulse dashboards, spoke-hub tickets, collateral, and their spoke equivalents) | plan, cards | About 12 PRD/plan pairs today; each PRD gives one `plan` task and each plan one `cards` task | `decide` (human-authored or human-approved documents, none written by a candidate for the role being judged) |
| Real hand-backs: `## REPORT` comments with their `## REVIEW` outcome and the Control API `reviews` row (status, model, routine) plus the later merge/revert | review | Grows with the spoke workflow; September hub PRs give about 60 diff plus verdict pairs from `reviews` once RS20 (run-turn live) lands | `decide`, by week |
| Human control set: Casey or Gabriela labels 20 plan pairs and 20 review pairs | plan, review | 40 | `decide`, `author_class: human`, 10% double-labelled |

Minimum for a decision: 12 `plan` tasks, 12 `cards` tasks, 40 `review` tasks, 20 `tools` tasks, 2 seeds per model. Pairwise win-rate on 24 plan-family items with 2 seeds carries a 95% interval of about plus or minus 14 points, so the quality gate below asks for a margin outside that band and leans on the deterministic floor, which has no such noise.

### 3.4 Metrics per model, all from the same run

- `floor_pass` per mode (fraction of deterministic checks passed; `tools` must be 1.0).
- `plan_win_rate` and `cards_win_rate` against the incumbent, positions swapped, ties 0.5.
- `review_catch` (gold `changes` items the model flagged), `review_false_reject` (gold `approve` items the model blocked), `review_tag_accuracy`.
- `evidence_hallucination_rate` (cited files, tests or cards that do not exist in the fixture).
- Latency p50 and p95 per task from the proxy.
- `cost_per_plan`, `cost_per_card_set`, `cost_per_review` from `LiteLLM_SpendLogs` on the run key.

### 3.5 Floor and gate

| | `pm-draft` | `pm-review` |
|---|---|---|
| Floor (all must hold) | `tools` 100%; `plan` deterministic pass at least 0.90; `cards` tiling check 100% (an overlap is a real defect, PRD L2); evidence hallucination 0; provider serving | `tools` 100%; `review_catch` at least 0.85 and `review_false_reject` at most 0.15 (legacy 0.90 / 0.10 restored once the decide set exceeds 100 pairs); tag accuracy at least 0.80; evidence hallucination 0; provider serving |
| Win on quality | plan and cards win-rate at least 60% at cost at most 1.25x incumbent | catch at least incumbent + 5 points at cost at most 1.25x |
| Win on cost | cost at most 0.7x at win-rate at least 45% | cost at most 0.7x at catch within 2 points and false-reject within 2 points |
| Otherwise | HOLD, packet published | HOLD, packet published |
| Family rule | The packet lists the family of each alias's winner; if `pm-draft` and `pm-review` land on the same family, the packet takes the best `pm-review` candidate from a different family that clears the floor | |

### 3.6 Production signal (the eval that survives model churn)

Requires ME05 (model attribution). Per resolved model behind `pm-draft`: cards per plan that were forked or re-cut, `## REVIEW changes` cycles per card, cards that reached `Human Review` by `stalled` or `over-estimate`, cost variance (window spend vs `estimate_usd`), and cost per card reaching `Done`. Per model behind `pm-review`: approved cards later reverted or reworked (missed catch), `changes` verdicts overturned by the owner or a human (false reject), review cost per card. These come from Planka state blocks, the `reviews` table and spend logs, aggregated by ME12 into the `model-scoreboard` dataset.

## 4. Bucket 3: coding model (`coder-budget`, `coder-premium`)

### 4.1 What it decides

Which alias the runner uses for `tier: budget` and `tier: premium` cards, and whether the two lanes are worth keeping. The audit's L2 saturation and the not-equal-N freeze both came from task sets too small and too far from the real work; the fix is volume from own PRs and the real runner.

### 4.2 Task construction from merged PRs (`code-task.v1`)

Pipeline (`tools/modeleval/build_code_tasks.py`, ME08):

1. **Select.** Merged PRs in axle (primary), agent-packs and the spoke content repos whose diff adds or changes test files. September 2026 count: axle 111, agent-packs 3, fleet 1 (fleet is values only and is excluded). Test file types seen: chart shell tests (`charts/*/tests/*.sh`, 193 files), TypeScript vitest (`services/pulse`), Node `node --test` (`control-api`, `sidecar`, `rag-indexer`), pytest (`rag-api`).
2. **Reject.** PRs with more than 400 changed lines outside tests, PRs touching more than one service or chart, docs-only PRs, PRs whose tests cannot run offline (need a cluster or a live provider), PRs merged before the candidate's release date where known (the `corpus.py` reject helpers from the legacy `private_pr` track, extended).
3. **Seal.** Check out the parent commit and build an orphan single-commit worktree so the solution is never in the object database (`seal.py`, salvaged). Strip the PR's test changes from the sealed tree if they were added in the PR; keep pre-existing tests.
4. **Brief.** The card brief when the PR came from a card (GOAL, ACCEPTANCE, OWNS, CONSTRAINTS); otherwise the PR body up to its first solution section (`## Fix`, `## Change`, `## Summary` bullets that name the fix) plus the title, redacted. September axle PR bodies carry a defect statement with measurements and a separate fix section, so this split is mechanical. `OWNS` defaults to the directories the PR touched.
5. **Hidden tests.** The PR's test files at the merge commit, applied on top of the candidate's tree at grading time, run with the service's own test command (`make test-charts`, `npm test`, `npx vitest run`, `pytest`). Pass = all hidden tests pass and the pre-existing suite still passes. Grading is `grade.py`, salvaged, with the four runners added.
6. **Provenance and difficulty.** Record repo, PR, merge date, files touched, test command, hidden-test count, card tier if present. September PR bodies carry no tier, so the bootstrap set is labelled by a 3-seed dry run of the current runner default: 3/3 pass = `l1`, 1 to 2 = `l2`, 0/3 = `l3`; cards with a `tier:` label override once the spoke workflow produces them.
7. **Split.** By merge week; the newest half decides, the older half tunes. Weekly rebuild adds the week's merged PRs.

Expected yield from the September set after rejects: about 60 tasks, of which about 35 chart-test tasks (shell), 15 Node or vitest, 5 pytest, 5 mixed. Target before the first decision: at least 30 per lane, so about 30 `l1` and 30 `l2`/`l3`. If the `l2`/`l3` count falls short, ME08 hardens `l1` tasks by removing the measurement lines from the brief rather than authoring synthetic tasks.

### 4.3 Runner under test

The eval launches the real runner image per task attempt with the same environment `services/runner/src/llm.mjs` uses in production: `ANTHROPIC_BASE_URL` at the proxy, `ANTHROPIC_AUTH_TOKEN` an `eval-<run-id>-<task>-<seed>` key with `max_budget` equal to the task's budget, `ANTHROPIC_MODEL` the candidate alias, the brief as the coder prompt, the sealed worktree as the repository. One Kubernetes Job per attempt on the canary namespace with a concurrency cap, or local Docker for development. Nothing else stands in for the coder.

### 4.4 Metrics per model per lane, 3 seeds

- `pass_rate` (hidden tests plus pre-existing suite), per tier.
- `pass_per_usd` = passes per USD of spend on the lane's tasks.
- `fail_cost` = spend on failed attempts per task (the legacy lane-gate input).
- `spend_per_task` p50 and total, from the per-attempt key.
- `tokens_per_task`, `wall_clock_per_task` p50 and p95.
- `error_rate`: crashes, timeouts, budget stops, diffs outside `OWNS`.
- `scope_violation_rate`: files changed outside `OWNS` (a reviewer rejection in production).

### 4.5 Floor and gate (the legacy lane gate with fixed inputs)

| | Rule |
|---|---|
| Budget lane | Cheapest model with `pass_rate` at least 0.80 on `l1`, `error_rate` at most 0.05, scope violations 0, provider serving |
| Premium lane | Highest `pass_per_usd` with `pass_rate` at least 0.70 on `l2`/`l3`, `error_rate` at most 0.05, scope violations 0, provider serving |
| Keep two lanes | Premium beats budget on `l2`/`l3` by at least 5 points of pass rate **or** premium `fail_cost` / budget `fail_cost` at most 0.8; otherwise the packet recommends pointing both aliases at the budget winner |
| Replace an incumbent | Challenger clears the lane floor and either wins on pass rate by at least 8 points at cost at most 1.25x, or matches pass rate within 3 points at cost at most 0.7x; else HOLD |
| Evidence | Equal-N, same wave, same task set and seeds for every model; scout or partial runs never set a pin (`keep_two_lanes` ported from legacy `metrics.py` with this rule as a test) |

Statistics: 30 tasks times 3 seeds per lane gives a 95% interval of about plus or minus 9 points on pass rate, which is why the replace margin is 8 and the two-lane margin is 5 with `fail_cost` as the second route.

### 4.6 Cost of a bake-off

Per attempt the runner spends between 0.05 and 1.50 USD depending on model and task, capped by the key. With 60 tasks, 3 seeds, 8 candidates and a 0.20 USD median, a full wave is about 290 USD plus about 20 USD of grading compute. Budget-lane candidates run `l1` only and premium candidates run `l2`/`l3` only after a shared smoke pass, which roughly halves that. A wave takes 4 to 8 hours with 12 concurrent Jobs.

### 4.7 Contamination

The brightwire-ai repositories are private, so public-benchmark leakage does not apply, but provider training on API traffic might. Mitigations: record PR merge date against the candidate's release date, prefer PRs merged in the last 60 days for the decide split, and never reuse a task in more than three waves.

### 4.8 Wiring the lanes (ME07)

Fleet `bootstrap/values/llm-proxy.yaml` gains `coder`, `coder-budget`, `coder-premium` (all pointing at today's runner default at first, so the card changes no behaviour). The Control API maps the runner row's `tier` to the alias when minting the c62 key (`models: [alias]`) and hands it to the runner as the claim's `llm.model`; a null tier maps to `coder`. This closes the "undefined `coder` alias" and "`tier` is dead data" findings together, and gives the eval something to move.

### 4.9 Production signal

Per lane and resolved model: PR merge rate, `## REVIEW changes` cycles, reviewer rejections by tag, reverts within 14 days, and spend per merged card, from `runners` (with the new `model_alias` and `model_resolved` columns), `reviews` and spend logs. Aggregated by ME12. This is the audit's "rework audit by tier", made concrete.

## 5. Cards

Executors: **coder** = unattended runner that writes tests first and outputs a PR; **persona** = hub persona through its tools (Miguel = model-ops, Gabriela = reviewer); **human** = Casey. Every card expands to `## GOAL / ACCEPTANCE / OWNS / INPUTS / CONSTRAINTS / BUDGET / TIER / REPORT` with a `card-state.v1` block. Estimates use the house form `USD, hours; tier; risk`. Risk: R0 no live change; R1 config or schema, reversible by Argo revert; R2 changes which model does live work.

### 5.1 P0 foundations and salvage (week 1, from 2026-09-28)

| ID | Card | Executor | OWNS | ACCEPTANCE | Estimate |
|---|---|---|---|---|---|
| ME00 | **Casey: decisions in Section 7** | human | board card comments | (1) Each question answered on the card (2) Section 7 updated in a docs PR | USD 0, 1 h; risk R0 |
| ME01 | **Packet extension and tables** (Section 1 deltas); schemas `orch-task.v1`, `code-task.v1`; validator rejects prompt text, zero cost, any `rank_policy` other than `value_above_floor`, and a packet whose `floor[]` is empty | coder | `tools/modeleval/**`, `schemas/*.json`, `services/control-api/src/schema.sql`, `ci/**` | (1) Tests first for the four negative validations (2) AR03 router packet still validates (3) axle CI green | USD 90, 12 h; premium; risk R0 |
| ME02 | **Judge selection and calibration.** Candidates gemini-3-pro, claude-opus-5-5, gpt-6-astra. Run the 12 frontier-proxy controls and the ME03 human pairs on each; record verdict agreement and pairwise agreement; pin the judge by model id in `tools/modeleval/judge.yaml`; publish the delta vs gemini-2.5-pro for the reviewer alias PR (AR14) | persona (Miguel) via runner brief | `tools/modeleval/judge.yaml`, packet `kind: judge_calibration` | (1) Packet with agreement per candidate (2) Pinned by model id (3) Delta linked from AR14 before 2026-10-14 | USD 60, 8 h; premium; risk R0 |
| ME03 | **Human control set.** Casey or Gabriela labels 20 plan pairs (two plans for one PRD: which is better) and 20 review pairs (REPORT plus truth: approve or changes, and the tag), from September hub and canary work; stored as `orch-task.v1`, `author_class: human`, `split: decide`, 10% double-labelled | human + persona (Gabriela) | hub Pulse page or card comments | (1) 40 pairs with agreement recorded (2) No prompt content leaves the hub | USD 20, 3 h Casey; risk R0 |
| ME04 | **Salvage and import legacy banks.** Archive branch `archive/modeleval-2026-09` on the gepa-pilot remote with `ARCHIVE.md`; import the 47 orchestrator rows and 12 controls as `split: smoke` with `author_class: frontier_proxy`; convert the 10 L3 items to `mode: tools` and author 10 more in the same validation grammar; port `seal.py`, `grade.py`, `corpus.py`, `keep_two_lanes` into `tools/modeleval/` with their tests | coder (import) + persona (archive) | `tools/modeleval/fixtures/legacy/**`, `tools/modeleval/seal.py`, `grade.py`, `corpus.py`, `lanegate.py`, `tests/**` | (1) All rows validate; a test asserts every legacy row is `smoke` or `gate` (2) `selftest_seal` passes in axle CI (3) `keep_two_lanes` reproduces the 2026-09-13 packet's verdict from its numbers (4) Archive branch URL on the `Human Review` card ME00.1 | USD 110, 14 h; premium; risk R0 |

### 5.2 P1 orchestration eval (weeks 2 to 3)

| ID | Card | Executor | OWNS | ACCEPTANCE | Estimate |
|---|---|---|---|---|---|
| ME05 | **Model attribution.** Control API records `model_alias` and `model_resolved` (proxy response header) on `runners` and `reviews`; the driving persona writes `planner_model` into the EPIC and card `card-state.v1` blocks (schema bump in agent-packs) | coder | `services/control-api/src/runners.js`, `src/reviews.js`, `src/schema.sql`, `openapi.yaml`, `tests/**`; agent-packs `schemas/card-state.v1.json`, `board-conventions` | (1) Migration and tests (2) OpenAPI updated (3) `test_card_state.py` accepts the new field and rejects a non-alias value | USD 70, 10 h; premium; risk R1 |
| ME06 | **Orchestration harness** `tools/modeleval/orchestration.py`: `plan`, `cards`, `review`, `tools` modes; deterministic checkers (`checks/plan.py` ports `score_plan_v2`; `checks/cards.py` tiling, eight sections, `card-state.v1` via the pack's validator; `checks/review.py` verdict, tag, evidence existence; `checks/tools.py` the legacy validation grammar against a scratch Planka board); pairwise judge with position swap; per-model run key; packet writer with Section 3.5 gates | coder | `tools/modeleval/orchestration.py`, `tools/modeleval/checks/**`, `tests/**` | (1) Tests first: every checker has pass and fail fixtures; tiling rejects one overlapping glob (2) Scratch board created and torn down per run; a test proves no write reaches a non-scratch board id (3) Smoke run on the legacy rows produces a valid packet with `split: smoke` and no gate verdict | USD 160, 22 h; premium; risk R0 |
| ME07 | **Orchestration task builder** `tools/modeleval/build_orch_tasks.py`: PRD/plan pairs from `docs/prd/**` and `docs/plan/**` (axle and spokes) into `plan` and `cards` tasks; REPORT plus REVIEW plus `reviews` row plus merge outcome into `review` tasks; redaction; week split | coder | `tools/modeleval/build_orch_tasks.py`, `tests/**` | (1) At least 12 plan, 12 cards, 40 review tasks from current data (2) Redaction test: no e-mail, secret or customer name (3) No task whose gold was authored by a model in the candidate pool without `author_class` saying so | USD 80, 10 h; premium; risk R0 |
| ME08 | **First orchestration bake-off.** Pool: allowlisted models with provider serving that pass the `tools` gate. Incumbents: `pm-draft` = current hub primary, `pm-review` = current review lane. 2 seeds on the decide split. Packet plus fleet PR (or HOLD) for both aliases | persona (Miguel) via runner brief | packet; fleet `bootstrap/values/llm-proxy.yaml` alias entries only | (1) Packet in `model_eval_runs` and hub dataset (2) Gabriela's review with the Section 3.5 checklist (3) Result posted to the board | USD 90 (about 60 in model calls), 6 h; premium; risk R2 |

### 5.3 P2 coding eval (weeks 3 to 5)

| ID | Card | Executor | OWNS | ACCEPTANCE | Estimate |
|---|---|---|---|---|---|
| ME09 | **Coder aliases and tier mapping** (Section 4.8). Fleet values plus Control API mapping at key mint; runner reads the claim's alias (already in c62) | coder + fleet PR | `services/control-api/src/runnerllm.js`, `src/runners.js`, `tests/**`; fleet values | (1) Tests: budget, premium, null map to the three aliases; key minted with `models` restricted (2) Fleet CI green (3) No model change | USD 80, 10 h; premium; risk R1 |
| ME10 | **Coding task builder** (Section 4.2) with the four test runners and the difficulty dry-run | coder | `tools/modeleval/build_code_tasks.py`, `tools/modeleval/fixtures/code/**` (manifests, no repo content), `tests/**` | (1) At least 30 `l1` and 30 `l2`/`l3` tasks from PRs merged 2026-09-01 to 2026-09-23 (2) CI proves on a 5-task sample that hidden tests fail on the sealed tree and pass on the merge commit (3) Brief contains no line from the PR's fix section, checked by a diff-based test | USD 130, 18 h; premium; risk R0 |
| ME11 | **Coding harness** `tools/modeleval/coding.py`: Job per attempt with the c62 environment, per-attempt key, `grade.py` with the four runners, `OWNS` scope check, 3 seeds, `lanegate.py`, packet writer with Section 4.5 gates | coder | `tools/modeleval/coding.py`, `tests/**`, `charts/axle-hub/templates/modeleval-job.yaml` (Job template), chart tests | (1) Tests first with a fake runner image: pass, fail, timeout, budget stop, scope violation each produce the right item row (2) End-to-end on canary: 2 models, 5 smoke tasks, spend read back from each key (3) Zero-cost or no-spend-rows disqualifies, by test | USD 180, 24 h; premium; risk R0 |
| ME12 | **First coding bake-off and HOLD resolution.** Pool: allowlisted models with provider serving (grok-4.5 excluded while xAI is out of credits, stated in the packet). Incumbents = what the aliases resolve to after ME09. Equal-N, 3 seeds, both lanes. Packet plus fleet PR or HOLD; the packet answers "keep two lanes" | persona (Miguel) via runner brief | packet; fleet alias entries only | (1) Packet with lane gate result (2) The 2026-09-13 legacy HOLD closed with a decision on the board (3) Gabriela's review | USD 320 (about 300 in runner spend), 8 h; premium; risk R2 |

### 5.4 P3 production signal (weeks 5 to 6)

| ID | Card | Executor | OWNS | ACCEPTANCE | Estimate |
|---|---|---|---|---|---|
| ME13 | **Production scoreboard** dataset `model-scoreboard` (Sections 3.6 and 4.9) over 14 and 28 days, per role alias and resolved model; hub Pulse panel; promotion and breach rule as a packet `kind: production_scoreboard` (promote after 14 days on canary with rework within 2 points and cost per merged card at most 0.8x; breach at rework +5 points or reviewer rejections +50% opens a bake-off card) | coder | `tools/modeleval/scoreboard.py`, dataset producer CronJob, panel spec, `tests/**` | (1) SQL and tests on fixture rows for promote, hold, breach (2) Dataset published on the hub (3) Panel shows both roles by model on one page | USD 120, 16 h; premium; risk R0 |

## 6. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| Own-PR tasks skew toward chart shell tests and small fixes | Coding eval separates models on chart edits, not on service code | Stratify by test runner; report pass rate per runner type; weight `l2`/`l3` toward Node, vitest and pytest tasks; harden `l1` briefs by removing measurements before authoring anything synthetic |
| Too few `l2`/`l3` tasks by P2 | Premium lane undecidable | Dry-run labelling is done in ME10 week 3; if under 30, run the budget decision alone and hold premium until the count is met, stated in the packet |
| Few real PRD/plan pairs and hand-backs today | Orchestration decide set thin at P1 | 12 PRD/plan pairs exist now; the human control set adds 40; the spoke workflow adds pairs weekly; the packet reports the interval and HOLDs when the margin is inside it |
| Judge disagreement with humans on plan quality | Weak quality signal for `pm-draft` | Deterministic checks carry the floor; the judge only decides above it; ME02 picks on human agreement |
| Provider training on API traffic | Inflated pass rates on older tasks | Merge date vs release date recorded; decide split favours the newest 60 days; three-wave reuse cap |
| xAI credits stay exhausted | grok-4.5 excluded; the legacy L3 leader cannot be tested | Stated in every packet; re-run opened when the provider health probe passes |
| Runner Jobs on canary compete with real work | Canary slowdowns during a wave | Concurrency cap 12, off-hours runs, per-attempt budget caps; a dedicated `modeleval` namespace if contention shows |
| Reviewer run-turn (RS20) still not live | Review-mode ground truth from `reviews` lags | Human control set and legacy review rows carry P1; the builder picks up `reviews` rows automatically when they exist |

## 7. Decisions (ME00, decided 2026-09-23)

Casey approved the recommendations on 2026-09-23 ("proceed with your recommendations"). Recorded answers:

| # | Question | Decision |
|---|---|---|
| 1 | Owner seats | Miguel (model-ops persona) runs bake-offs; Gabriela (reviewer seat) reviews packets and PRs; Casey merges (hub path). |
| 2 | Coding ground truth | Own merged PRs (axle first, agent-packs and spoke content repos as they gain tests). No external benchmark. Stratify by test runner because September is chart-heavy. |
| 3 | Judge | Chosen by ME02's human-agreement number among gemini-3-pro, claude-opus-5-5, gpt-6-astra; pinned by model id; excluded from the candidate pool of the role it judges. |
| 4 | Standing coding HOLD | Hold. Runner default unchanged until ME12; grok-4.5 unavailable and the legacy L3 result is on Planka tasks. |
| 5 | Lane shape | Define `coder`, `coder-budget`, `coder-premium` now, all pointing at the current runner default (no behaviour change); ME12 decides whether two lanes stay. |
| 6 | Control-set labelling | Casey labels the 40 pairs (about 3 hours); Gabriela may label with `author_class: persona` if Casey's time runs short, flagged as such in the packet. |
| 7 | Different-family rule | Hard constraint: `pm-review` winner must be a different model family from `pm-draft`. |

Execution notes recorded the same day: the gepa-pilot repository has no remote, so the archive (ME04) is a local branch `archive/modeleval-2026-09` until Casey adds one; this seat has no Planka access, so the `Model evals` board and its cards are opened by Carlos from the `~handoffs` thread, with Casey's steps on a `Human Review` card rather than in fleet `casey-actions.md`.

## 8. Deferred (not in this plan)

Catalog-change trigger and drift CronJob, model-ops pack skill updates, PRD and wiki writing, legacy cron removal and workspace deletion, and the retro card were in v0.1 and remain sensible. They are parked until both first bake-offs have run, so the automation is built around a process that has been exercised once. Until then Miguel opens runs by hand from the model-discovery digest, and the legacy cron stop stays on the `Human Review` card ME00.1.

## 9. Casey runbook

One command per Casey-only step. Everything else arrives as a PR from a seat. These steps live on the `Human Review` card `ME00.1` of the hub `Model evals` board and in the "Casey runbook" section of the PR that carries each change; they are not mirrored into fleet `casey-actions.md` (Casey, 2026-09-23: a docs PR he has to approve for his own instructions is a merge for its own sake).

**Before P0**

1. Answer the seven questions in Section 7 on card ME00.
2. Push the archive branch if the seat cannot (the remote may reject the App token):
   ```
   cd ~/.openclaw/workspace/gepa-pilot && git checkout -b archive/modeleval-2026-09 && git add -A modeleval && git commit -m 'archive: legacy modeleval harness snapshot 2026-09' && git push -u origin archive/modeleval-2026-09
   ```
3. Stop the legacy weekly jobs on the legacy hub so the archive snapshot stops changing:
   ```
   ssh legacy-hub 'crontab -l | grep -v run_auto_router_eval | grep -v model-matrix-review | crontab -'
   ```
   If the jobs live in the OpenClaw scheduler rather than crontab, disable them there and note the schedule name on the card.

**During P0 and P1**

4. Label the 40 control pairs (ME03), about 3 hours.
5. Merge the ME09 fleet PR (coder aliases, no model change) when it arrives.

**Before 2026-10-14**

6. Merge the reviewer alias PR from AR14 once ME02's calibration delta is attached to it.

**After each bake-off**

7. Read the packet summary in the fleet PR (ME08, ME12 are risk R2: they change which model does live work), then merge or comment HOLD.
