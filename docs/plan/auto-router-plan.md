# Auto-router plan: LiteLLM Auto Router v2, the evaluation process, shadow to fleet

| Field | Value |
|---|---|
| Status | DRAFT v0.1 for Casey review (planning only; nothing built, nothing applied) |
| Date | 2026-09-23 |
| Author | your-org-agent (Claude Fable 5.1, coordinator seat) |
| Reviewer(s) | Gabriela (reviewer persona, routine `docs/**`); Casey marks ready and merges |
| Brief | Casey 2026-09-23: "let's focus there and refactor bucket 1 ... it seems litellm auto router v2 is the recommended option. proceed with project planning and include the eval and model selection process in the updated PRD." |
| Parent | `docs/prd/auto-router-prd.md` v0.2 (Sections 4, 6, 8); `docs/prd/axle-platform-prd.md` 16 to 18; `docs/adr/ADR-005-repo-layout-and-gitops.md` (fleet knows no code); `docs/adr/ADR-006-operating-model.md`; `docs/plan/platform-improvement-backlog.md` I01 (attribution), O3 (model discovery) |
| Board | `Model routing` on the hub Planka (`boards.axle.example.com`), one card per row in Section 3, `card-state.v1` blocks |
| Cost estimate | dev: about 1,300 USD LLM (including about 150 USD of evaluation model calls) + about 165 runner hours + about 5 Casey hours (cap 1.5x) · run: under 10 USD/month (exporter CronJob, `router_samples` storage) plus about 60 USD per bake-off, quarterly or on a catalog change (Section 5) |

## 0. Summary and recommendation

Build nothing new for classification: enable LiteLLM's Auto Router v2 (`auto_router/complexity_router`,
in the 1.102.0 image the fleet already pins), wrap it with a small Axle hook for tool safety, tenant
posture, holdback and shadow tagging, and put an evaluation process in front of every model change.
The legacy platform had a router nobody used, an evaluation that measured nothing, and tier models
chosen by cost alone; those three failures set the order of work here. Attribution and the evaluation
tooling come before any live routing. Shadow comes before the first bake-off decides the tier map.
The `canary` spoke goes live first with a 10% holdback, then Brightwire, then the fleet by posture.

Four phases, 20 cards (two gated), about six weeks of calendar time if P0 starts the week of 2026-09-28, with
the `reviewer` model moved off `gemini-2.5-pro` inside P1 (retirement 2026-10-16).

## 1. Dependencies and what this plan does not own

| Dependency | State | Owner | Effect if late |
|---|---|---|---|
| Per-persona attribution (`end_user`, `persona`, `project` tags), backlog I01 / C1 | not started | hub engineering seat (existing card) | Savings cannot be shown by persona; shadow still works (tier mix and totals) |
| Control API spend view (`controlApi.spend.enabled`, `LITELLM_SPEND_KEY`) | disabled in fleet `hub/values.yaml` | Casey (mint key), then values PR | Hub board's spend panel reads SpendLogs through the exporter instead; fine for P1, needed for P2 |
| Dataset producer CronJob pattern (workflow card C50) and hub Pulse (hub-pulse plan HP05) | in flight | hub-pulse project | AR12 reuses the pattern; if HP05 is late the exporter writes to the hub bucket and the board waits |
| xAI team credits | exhausted 2026-09-22 (casey-actions item 24) | Casey | `grok-4.5` is disqualified from the `complex` pool until the account serves; the bake-off runs without it |
| Gemini 2.5 retirement 2026-10-16 | fixed date | Model Ops | `reviewer` replacement must merge from AR14 by 2026-10-14 |

Buckets 2 and 3 of the model-eval audit (PM/orchestrator model, coding lanes) are not in this plan.
They will reuse the `model-eval.v1` packet and the `tools/modeleval` runner from AR03.

## 2. Phases and gates

| Phase | Calendar | Scope | Exit gate |
|---|---|---|---|
| P0 Research and prototype | week 1 | Casey decisions; v2 router exercised locally with the 1.102.0 image and the legacy fixtures; hook skeleton loads in the proxy; evaluation tool skeleton; tool-safety replay harness | Findings appended to this plan; key names confirmed against the pinned image; hook unit tests and chart test green; Section 9 decisions recorded on the board |
| P1 Shadow and first bake-off | weeks 2 to 4 | Tier aliases and `auto` registered; hook in `shadow`; `model-routing` exporter and board panel; sampled redacted capture and weekly labelling; first tier bake-off packet; `reviewer` replacement | Would-be tier mix stable 7 days; macro-F1 at least 0.80 on at least 200 labelled turns; tier-map PR merged or HOLD published; `reviewer` off 2.5 Pro by 2026-10-14 |
| P2 Canary live and automation | weeks 4 to 5 | `canary` live with 10% holdback; escalation and alarms; classifier tuning PR if needed; evaluation triggers automated; Brightwire live | 14-day gates in PRD 6.5 met on `canary` and Brightwire; catalog-change trigger opens a card end to end |
| P3 Fleet and decommission | week 6 | Remaining spokes by posture; hub lanes; legacy evaluation stopped and archived; semantic `Auto*` aliases retired; docs and wiki | Per-tenant gates; legacy jobs stopped with dates in `casey-actions.md`; wiki and Fleet Operations Guide updated |

## 3. Cards

Executors: **coder** = unattended runner that writes tests first and outputs a PR; **persona** = hub
persona through its tools (Miguel = model-ops, Gabriela = reviewer); **human** = Casey. Every card
expands to `## GOAL / ACCEPTANCE / OWNS / INPUTS / CONSTRAINTS / BUDGET / TIER / REPORT` with a
`card-state.v1` block. Estimates use the house form `USD, hours; tier; risk`. Risk: R0 no
user-facing change; R1 config-only, reversible through `router.mode` or an Argo revert; R2
user-facing quality or data-handling exposure.

### 3.1 P0 research and prototype

| ID | Card | Executor | OWNS | ACCEPTANCE | Estimate |
|---|---|---|---|---|---|
| AR00 | **Casey: confirm or override the Section 9 recommended defaults** (objective and KPI tile; reviewer scope in AR14; holdback on customer spokes; sampled capture default; lane defaults; hub primary pin; tenant visibility). P0 and P1 proceed on the defaults | human | board card comments | (1) Each of the seven rows is confirmed or overridden on the card (2) Overrides land in the PRD by a docs PR before the affected card starts | USD 0, 0.5 h; risk R0 |
| AR01 | **Auto Router v2 spike on the pinned image, locally.** Run `ghcr.io/berriai/litellm:1.102.0@sha256:32cfd7a4...` in the runner with the Appendix A.1 config (no provider keys: the heuristic classifier and `/auto_router/test_routing` need none); confirm every config key; classify the 101 legacy rows and 30 hand-written multi-turn and tool-bearing fixtures; check `classification_mode: user_turn`, `session_affinity`, `<system-reminder>` stripping, `REASONING` mapping | coder | `tools/modeleval/spike/**` (throwaway), findings section appended to this plan | (1) Key-by-key table: accepted / renamed / rejected by the image (2) Confusion matrix on the legacy rows with the note that they are smoke only (3) A `cause=` log line captured for each cause type (4) Any beta-key drift filed as a risk in Section 5 | USD 60, 8 h; premium; risk R0 |
| AR02 | **Hook module skeleton** `services/llm-proxy-hooks/axle_router.py`: `ROUTER_MODE` off/shadow/live; `async_pre_call_hook` (opt-out, lane override, tool-safety constraint, holdback hash on `session_id`, shadow classification, tags); `async_post_call_success_hook` (counterfactual and baseline price from `model_info`, `x-axle-*` headers, empty-response detection); `async_post_call_failure_hook` (escalation tags); `axle-hub` chart renders ConfigMap `llm-proxy-hooks` from the file | coder | `services/llm-proxy-hooks/**`, `charts/axle-hub/templates/llm-proxy-hooks-configmap.yaml`, `charts/axle-hub/tests/**`, `ci/**` (unit test job) | (1) pytest first: request fixtures for every branch (tool turn to non-tool-safe tier rewritten to `medium`; holdback arm deterministic per session; shadow never rewrites `model`; counterfactual formula A.3 to the cent) (2) The module loads in the AR01 container via `litellm_settings.callbacks` and tags appear on a dry-run request (3) Chart test renders the ConfigMap and its size stays under 200 KiB (4) No prompt text in any log line (negative test) | USD 120, 16 h; premium; risk R1 |
| AR03 | **Evaluation tool skeleton** `tools/modeleval/`: schemas `router-fixture.v1`, `tier-eval.v1`, `model-eval.v1` (PRD A.6, A.7) as JSON Schema under `schemas/`; `router_fixtures.py` runner (in-process heuristic and remote `test_routing` modes); packet writer; `fixtures/legacy/` import of the 101 rows with provenance and `split: smoke` | coder | `tools/modeleval/**`, `schemas/model-eval.v1.json`, `schemas/router-fixture.v1.json`, `schemas/tier-eval.v1.json`, `ci/**` | (1) Tests first: schema validation rejects a packet with prompt text; runner produces an identical confusion matrix in both modes on the smoke set (2) `--split decide` refuses to run on `tune` or `smoke` rows (the contamination rule as code) (3) README with the three commands Miguel's brief will use | USD 90, 12 h; premium; risk R0 |
| AR04 | **Tool-safety replay harness** `tools/modeleval/modeleval/toolsafe.py`: replays captured tool-bearing gateway requests (the 2026-09-21 capture plus at least two more, redacted) through a named proxy alias, 3 repeats each, asserts well-formed tool calls and non-empty bodies, emits a `tool_safety` packet | coder, run by the seat with a port-forward and the canary key | `tools/modeleval/modeleval/toolsafe.py`, `tools/modeleval/fixtures/toolsafe/**` | (1) Tests with recorded responses: MALFORMED_FUNCTION_CALL normalised to empty `stop` is a FAIL (2) Run against `gemini-3-flash` (expected PASS) and `gemini-2.5-flash` (expected FAIL) on the live proxy; packets attached to the card (3) Output is the `bw_tool_safe` evidence line the fleet PR cites | USD 40, 6 h; budget; risk R0 |

P0 exit: findings appended below; AR00 answers on the board; P1 cards cut with any key renames from AR01 applied.

### 3.2 P1 shadow and first bake-off

| ID | Card | Executor | OWNS | ACCEPTANCE | Estimate |
|---|---|---|---|---|---|
| AR10 | **Fleet PR: tier aliases and router in `off` mode.** `simple`, `medium`, `complex` with `bw_tier`, `bw_tool_safe`, `bw_eval_packet: bootstrap`; `auto` entry per Appendix A.1, hidden from tenant allowlists; `Auto*` become `model_group_alias` to `medium`; `-t-` fallbacks removed; hook volume mount, `PYTHONPATH`, `ROUTER_MODE: off`; tier aliases added to `policies/model-allowlist.yaml`; policy test: a tier that can receive tool turns contains only `bw_tool_safe: true` models | coder (fleet PR) + Casey merge (hub path) | fleet `bootstrap/values/llm-proxy.yaml`, `policies/model-allowlist.yaml`, fleet CI policy test | (1) Render and policy tests green; the policy test fails on a deliberately unsafe fixture (2) After Argo sync: `/model/info` lists the three aliases and `auto`; a request to `default` behaves exactly as before (3) `Auto` resolves to `medium` (the semantic router is gone; `text-embedding-3-small` no longer needed for routing) | USD 40, 6 h; budget; risk R1 |
| AR11 | **Gateway plugin tags v2** in `plugins/litellm-end-user`: `purpose` (`chat`, `compaction`, `memory`, `digest`, `title`), `surface`, `capture:sample` on 1 to 2% of human turns for opted-in tenants (`llm.routing.sampleCapture`), `litellm_session_id` from the session key hash. Builds on I01's `end_user`/`persona`/`project` work; does not duplicate it | coder | `plugins/litellm-end-user/**`, `charts/axle-spoke/values.yaml` (`llm.routing.*`), `schemas/**` | (1) Tests first: sampling is deterministic per session hash and off for regulated profile; `purpose` inferred from the OpenClaw event kind with fixtures (2) Tags visible in a canary spend row (3) No content in any tag | USD 60, 8 h; premium; risk R1 |
| AR12 | **Shadow on, exporter, board panel.** Fleet values `ROUTER_MODE: shadow` for hub, `canary`, Brightwire; CronJob `model-routing-export` (dataset producer pattern) writing `model-routing` (PRD 5.3 columns) hourly to the hub datasets bucket and tenant slices; hub Pulse **Model Routing** v2 document with would-be tier mix, would-be savings pair, and an **Evaluations** panel reading `model-eval` | coder + Miguel reviews the document | `services/dataset-producer/**` (query), fleet `hub/pulse-values.yaml` `datasets.producers`, `hub-content/dashboards/model-routing.json`, `docs/templates/datasets/model-routing/manifest.json` | (1) Manifest validates against `pulse.dataset.v1`; the document validates against `pulse.dashboard.v2` and passes the palette validator (2) Rows appear within one hour of enabling shadow; totals reconcile with `/spend/logs` for the same window within 1% (3) Nothing in the dataset identifies a human or contains text | USD 120, 16 h; premium; risk R1 |
| AR13 | **Sampled redacted capture and the labelling loop.** Hook writes `capture:sample` requests through the redaction module to `router_samples` (`axle-pg`, 30-day TTL, migration and TTL job); weekly card "Label 50 turns" generated on the `Model routing` board with the sample ids; Miguel's new skill `router-eval` in `agent-packs` (tier definitions, labelling rubric, double-label 10%, `router-fixture.v1` output); Gabriela spot-check step | coder + persona | `services/llm-proxy-hooks/capture.py`, `services/control-api/migrations/**` (table, TTL), `agent-packs/hub/skills/router-eval/**`, `docs/runbooks/router-eval.md` | (1) Tests first: redaction fixtures (e-mail, key, phone, card number) never reach the table; regulated tenant rows are refused at the hook (2) 50 labelled fixtures exist after the first week with agreement recorded (3) Runbook states retention, who may read the table, and how a tenant opts out | USD 110, 14 h; premium; risk R2 |
| AR14 | **First tier bake-off (E1) and the `reviewer` replacement.** Bootstrap 60 items per tier (Miguel drafts against the PRD 4.2 tier definitions; Gabriela reviews); candidate pool from PRD 4.2 after AR04 replays; run through the proxy on `eval-<run-id>` keys (50 USD cap each); blind pairwise judge with position swap; packet per PRD A.6; fleet PR with the tier map or HOLD; the complex set plus a review rubric decides the `reviewer` alias | Miguel via runner brief; Gabriela review; Casey merge | `tools/modeleval/fixtures/tier-eval/**`, `model_eval_runs` rows, fleet PR on `llm-proxy.yaml` tier and `reviewer` entries | (1) Packet validates, names the judge and its calibration, lists disqualified models with reasons (`grok-4.5` if xAI is still not serving) (2) Tier-shape checks reported (complex vs medium gap; simple cost ratio) (3) `reviewer` PR merged by 2026-10-14 (4) Evaluations panel shows the packet next to the live config | USD 160 (about 60 USD of model calls), 16 h; premium; risk R1 |
| AR15 | **Judge pin and calibration set.** 20 human-labelled pairs per tier from the AR13 sample (Casey or Gabriela label; Miguel prepares); `tools/modeleval/judge_calibrate.py` reports agreement per candidate judge; the judge is chosen for agreement, not for being a tier candidate | coder + persona + human (labelling, about 1 h) | `tools/modeleval/judge_calibrate.py`, `tools/modeleval/fixtures/calibration/**` | (1) Agreement at least 0.8 for the chosen judge on every tier (2) The packet's `judge.calibration` field is filled from this output, never typed by hand | USD 40, 6 h; budget; risk R0 |
| AR16 | **Native shadow eval on `canary`.** Register `auto-hf` beside `auto` (fleet PR); start a forward job on the `canary` key with both arms, 10 to 20% sampled, 7 days, judge pinned per AR15, per-target budget 25 USD; read results by tier and by router into the packet; stop endpoint rehearsed | Miguel via runner brief (seat runs the start call with the admin key); Casey merge for the fleet PR | fleet `llm-proxy.yaml` (`auto-hf` entry), `tools/modeleval/shadow_eval.py` (start, poll, stop, packet import), packet | (1) Job visible on `GET /auto_router/shadow_eval/{job_id}` with `judged_count` growing and spend under budget (2) Packet carries `by_tier`, `by_current_model`, `by_router` slices and the win-rate gate result (PRD 6.5) (3) No shadow response ever reaches a user (by construction; asserted in the runbook) | USD 60 (about 25 USD of shadow and judge calls), 8 h; premium; risk R1 |

P1 exit: gates in Section 2. If the first bake-off returns HOLD on every tier, P2 still proceeds with the bootstrap map; the router's value on `canary` is then measured against the holdback, which is a valid result.

### 3.3 P2 canary live and automation

| ID | Card | Executor | OWNS | ACCEPTANCE | Estimate |
|---|---|---|---|---|---|
| AR20 | **`canary` live with 10% holdback.** Fleet values `ROUTER_MODE: live` for `canary` (`default` aliases `auto`); hook escalation (one retry, one tier up, on empty completion, malformed tool call, provider 4xx/5xx, context overflow); escalation-rate alarm 40% and auto-flip to `medium` at 60% per tenant per day via the Control API webhook and the daily digest; **budget clamp**: ceiling `medium` while the key's spend is at or above 80% of `max_budget` (PRD 4.6), audited once per crossing | coder + Casey merge | `services/llm-proxy-hooks/**`, fleet `spokes/canary/values.yaml`, `services/control-api/src/hooks.js` (alarm event) | (1) Tests first: escalation fires once per request and tags the reason; the 60% flip is idempotent and audited; a key fixture at 80% spend never reaches `complex` and one at 79% does (2) 14-day gate table (PRD 6.5) filled from the `model-routing` dataset and attached to the card (3) Rollback rehearsed once: `ROUTER_MODE: off` sync, no gateway restart | USD 80, 10 h; premium; risk R2 |
| AR21 | **Classifier tuning PR** (only if macro-F1 under 0.85 or under-routing over 10% on the deciding split): `tier_boundaries`, `dimension_weights`, `token_thresholds`, `keyword_tier_rules` proposed from the `tune` split, verified on the `decide` split; before-and-after confusion matrices in the PR description | Miguel via runner brief; Gabriela review; Casey merge | fleet `llm-proxy.yaml` (`complexity_router_config` only) | (1) Runner output on `decide` shows the gain; the PR is refused by review if it cites `tune` numbers as evidence (2) F1 stable within 5 points the following week | USD 40, 6 h; budget; risk R1 |
| AR22 | **Evaluation triggers and drift check.** Fleet CI job on an `llm-proxy.yaml` diff that adds or removes a `model_name` opens a `Model routing` card "E1 run: <tiers>" through the Control API; quarterly cron card; weekly drift check comparing the latest packet's tier map with live `/model/info` and posting to the digest; PR template for tier-map PRs (packet id, judge, verdicts) | coder | fleet `.github/workflows/**` (calls an axle reusable workflow; fleet knows no code), `services/control-api/src/**` (card-opening route reuse), `docs/templates/pr/tier-map.md` | (1) A test PR adding a fake model opens exactly one card with the right tiers (2) Drift check flags a hand-edited alias within a week (fixture) (3) No weekly re-run of any evaluation exists anywhere | USD 70, 10 h; premium; risk R1 |
| AR23 | **Brightwire live**, posture `auto`, 10% holdback; Casey reviews the savings and quality panel at day 14 | Casey merge; Miguel packet | fleet `spokes/example/values.yaml` | (1) Gate table attached (2) Casey's review recorded on the card | USD 20, 3 h; budget; risk R2 |

### 3.4 P3 fleet and decommission

| ID | Card | Executor | OWNS | ACCEPTANCE | Estimate |
|---|---|---|---|---|---|
| AR30 | **Fleet by posture and hub lanes.** Remaining spokes per `spokes/<slug>/values.yaml` `llm.routing`; regulated stays `off`; hub pack `plan` and `review` lanes to `litellm/complex` and, if AR00 agrees, the hub primary pin back to `litellm/default` so the hub is routed | coder (fleet PRs) + Casey merge | fleet `spokes/*/values.yaml`, `hub/agents-values.yaml`, `agent-packs/hub/pack.yaml` `modelMatrix.lanes` | (1) Per-tenant gate tables (2) Hub spend by tier visible on the board within a day | USD 40, 6 h; budget; risk R2 |
| AR31 | **Decommission the legacy evaluation and finish the docs.** Legacy jobs stopped (Casey runbook C3); harness archived; `Auto*` aliases now alias `auto`; Fleet Operations Guide, `wiki/cost-management.md`, product wiki `models` page, runbook `router-eval.md` final | coder / Carlos (wiki) / Casey (legacy crons) | `docs/operations/fleet-operations-guide.md`, `axle-docs` `wiki/**`, fleet `docs/migration/casey-actions.md` | (1) `casey-actions.md` shows the stop dates (2) A grep of the legacy hub for `run_auto_router_eval` in any schedule returns nothing (3) Wiki page describes the Section 6 process in tenant terms | USD 50, 8 h; budget; risk R1 |
| AR32 | **(Gated) LLM-classifier trial or adaptive pools.** Only if PRD 6.3's rule fires (heuristic misroute over 15% for three weeks): `classifier_type: llm` on `canary`, same fixtures plus latency; or `adaptive: true` within a tier pool once two models clear the same tier | Miguel via runner brief | fleet `llm-proxy.yaml`, packet | (1) Adopt only on F1 gain at least 8 points and p50 growth at most 300 ms (2) Otherwise a HOLD packet | USD 80, 10 h; premium; risk R1 |
| AR33 | **(Gated, phase 2) Posture presets.** `auto-economy` and `auto-performance` router entries with their own tier boundaries and default model; key alias rendering for `llm.routing: economy | performance`; hook ceiling/floor at `medium`; each preset gets its own E2 fixture run before any tenant moves. Gate per PRD 4.6: shadow tier mixes differ by tenant class, or a tenant asks with a budget reason | coder (fleet PR) + Miguel packet + Casey merge | fleet `llm-proxy.yaml` (two entries), `charts/axle-spoke/values.yaml` (`llm.routing` enum), key rendering, `services/llm-proxy-hooks/**` | (1) Tests first: `economy` key fixture never reaches `complex`, `performance` never reaches `simple`; `off` and `auto` unchanged (2) Preset confusion matrices on the `decide` split meet 6.3 acceptance (3) Moved tenants re-enter the 14-day gate | USD 90, 12 h; premium; risk R2 |

## 4. Casey runbook

Casey-only steps, kept here and mirrored in `your-org-fleet/docs/migration/casey-actions.md`
("Auto-router" section) as they become due. Everything else in this plan is done by runners and
personas without a human in the loop except the reviewer seat.

**Before merging this PRD and plan**

- **C1. Answer the seven Section 9 questions** as a comment on the PR or on card AR00. One line each
  is enough; the coordinator folds them into the PRD.
- **C2. Mark the PR ready** (the merge-classes sweep closes untouched drafts after 48 hours; add the
  label `hold` if you want longer): `gh pr ready <pr> --repo <owner>/<repo>`

**After merge, in order**

- **C3. Stop the legacy evaluation jobs** (they overwrite the legacy pin file every Monday). The
  schedule is not on this box (`~/.openclaw/cron/jobs.json.migrated` lists only `skill-scout-weekly`);
  on the legacy hub gateway: `openclaw cron list` and disable `model-matrix-review` and any job
  running `weekly-role-eval.sh` or `run_auto_router_eval.py`. Record the date in `casey-actions.md`.
- **C4. Archive the legacy harness** before the workspace goes:
  `cd ~/.openclaw/workspace/gepa-pilot/modeleval && git add -A && git commit -m "archive: legacy modeleval harness 2026-09-23" && git push origin HEAD:archive/legacy-modeleval-2026-09`
  (the remote may need to be set first; any private repo is fine).
- **C5. Mint the spend key** so the Control API spend view can serve the board's spend panel in P2:
  follow `docs/runbooks/tenant-spend.md` (`LITELLM_SPEND_KEY`, then `controlApi.spend.enabled: true`
  in fleet `hub/values.yaml`).
- **C6. xAI credits:** top up or decide to leave `grok-4.5` out of the `complex` pool; the bake-off
  disqualifies it while the account is not serving.
- **C7. Merge the hub-path fleet PRs** as they open (AR10, AR12, AR14 tier map and `reviewer`, AR20,
  AR21, AR23, AR30), each with the packet id in its description: `~/bin/axle-merge your-org-fleet <pr>`
- **C8. Label the calibration pairs** (AR15, about one hour, on the hub) when the card asks.

## 5. Costs and risks

### 5.1 Cost

| Item | Estimate | Basis |
|---|---|---|
| Development LLM spend (20 cards, two gated) | about 1,300 USD (about 1,400 with both gated cards) | Card estimates above; house form; routine cards land at 5 to 25 USD on the hub board and multi-day cards higher, so the cap is 1.5x |
| Evaluation model calls | about 60 USD per bake-off; about 150 USD in this plan | 3 tiers x up to 8 candidates x 60 items x 2 seeds, plus the judge; each `eval-<run-id>` key capped at 50 USD |
| Runner hours | about 165 h | Sum of card hours |
| Casey time | about 5 h | C1 to C8 |
| Run cost | under 10 USD/month | Hourly exporter CronJob, `router_samples` (under 1 GB at 2% sampling with 30-day TTL) |
| Recurring evaluation | about 60 USD per run, quarterly plus catalog changes | Section 6.2 triggers; no weekly re-runs |

### 5.2 Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Auto Router v2 is beta; keys or defaults change between LiteLLM releases | Config rejected or silently ignored after an image bump | Image digest-pinned; AR01 confirms keys against the exact image; any bump re-runs the fixture set (AR22 drift check) |
| Heuristic classifier misroutes agent traffic (tool-bearing turns look "simple") | Quality loss on `simple` | Tool-safety constraint in the hook keeps tool turns on tool-safe tiers regardless of tier; under-routing weighted as the primary error; holdback gate |
| Sampled capture is refused for customer spokes | Labelled set limited to hub, `canary`, Brightwire | Acceptable for P1 and P2; customer spokes route on a classifier validated on similar traffic classes; AR00 decision |
| Provider account failures (xAI) silently reroute a tier through LiteLLM fallbacks | An unevaluated model serves a tier | Disqualification rule; escalation-rate alarm; fallback chains only to evaluated tiers |
| Judge bias toward its own model family | Wrong bake-off winner | Position swap; calibration against human pairs; judge chosen for agreement; deterministic checks override |
| Attribution (I01) slips | Savings by persona unavailable | Shadow and gates use totals and tier mix; persona panel waits |
| Legacy jobs keep running after cutover | Confusion between two "live" pin sources | C3 and AR31 acceptance grep |

## 6. What is not built

- No new router, classifier or embedding service. No trained classifier before AR32's rule fires.
- No `economy` or `performance` posture presets in v1; `off`, `auto` and the budget clamp ship, presets wait for AR33's gate (PRD 4.6).
- No live ConfigMap edits and no UI apply path; every change is a fleet PR.
- No prompt logging beyond the 1 to 2% redacted sample with a 30-day TTL, and none on regulated tenants.
- No weekly evaluation re-runs; evaluations run on triggers.
- No changes to the PM/orchestrator or coding-lane model selection (buckets 2 and 3), beyond sharing the packet schema and runner.
- No chat-footer dist patch; routed model visibility, if wanted, comes from the `x-axle-route` header through the gateway plugin.

## 7. P0 findings

### 7.1 AR01: Auto Router v2 on the pinned image (2026-09-23)

Method: `ghcr.io/berriai/litellm@sha256:32cfd7a4...` (the fleet's 1.102.0 digest) run locally with the
Appendix A.1 config and placeholder tier models, no database, no provider keys. Every key validated
through `POST /auto_router/validate_complexity_router_config` and every fixture classified through
`POST /auto_router/test_routing`, which takes `complexity_router_config`, `messages`, optional `tools`
and `system`, and returns the `routing_decision` record (`tier`, `cause`, `score`, `signals`,
`tier_boundaries`, `conversation_continuing`, `savings_baseline_model`, ...). Artefacts:
`tools/modeleval/spike/` (config, 86 legacy rows, runner, results).

| Finding | Evidence | Consequence |
|---|---|---|
| Every Appendix A.1 key is accepted | `valid: true` from the validation endpoint | No renames needed for the AR10 fleet PR |
| The heuristic scorer reads the newest ask only | `classifier_context_window_size` is documented in the schema as an LLM-classifier setting; the follow-up "ok, and the second one?" after a complex ask routes `simple` | PRD 3.1 and 4.3 corrected; session affinity carries the first ask's tier; follow-up under-routing is an E2 fixture family |
| Default boundaries under-route, never over-escalate | 86 legacy smoke rows: accuracy 43%, over-escalation 0%, under-routing 57%; every gold-`medium` row (drafting, summaries) landed `simple`; 7 rows reached `complex` only through the 2-reasoning-marker override | Under-routing is the primary error to gate (PRD 6.3); the rows are short single sentences and not representative of 20k-token agent turns, so this is a warning, not a tuning target |
| Bundled `heuristic_v2` (UltraFeedback artifact) is worse on these rows | accuracy 34%, under-routing 66% | Not a v1 candidate |
| Shifting boundaries to 0.05 / 0.20 helps `complex` recall but not `medium` | accuracy 51%; `medium` still 0 of 23 | Boundary tuning cannot create a `medium` band for short asks; the `heuristic_first` arm is the answer to test (PRD 6.3) |
| `<system-reminder>` blocks are stripped before scoring | a `simple` ask wrapping complex text in the reminder block routes `simple` | Harness-injected context cannot inflate the tier |
| Tool definitions do not raise the tier | "hello" with three tool definitions routes `simple`; the plan-mode floor fires only on a coding-agent sentinel | The hook's tool-safety constraint stays mandatory |
| `max_tokens_from_tier_model` defaults to true | schema: replaces the caller's `max_tokens` with the tier model's output ceiling | Set false in the fleet values (PRD 4.4) |
| The image ships a native shadow-eval job | `POST /auto_router/shadow_eval/start` (forward and reverse, up to 4 router arms, blind judge default `anthropic/claude-sonnet-5`, per-target budget, results by tier / current model / router); needs the database | Added to PRD 5.4, 6.5 and rollout stage 1; new card AR16 |
| Other keys worth knowing | `classifier_type` in {`heuristic`, `heuristic_v2`, `llm`, `heuristic_first`, `hybrid`, `custom`}; `enable_non_reasoning_tier` (LLM classifier only); `tier_definitions` (LLM only); `stall_escalation_enabled` (mutually exclusive with `user_turn` and session affinity); `escalation_keywords` default `LITELLM ESCALATE`; `route_housekeeping_to_cheapest_tier` default true; `deployment_affinity` default true; `/auto_router/session` rollup with `saved_spend` against a savings baseline | Documented in PRD 4.4; `/auto_router/benchmarks` and the session rollup need the database |

### 7.2 AR02 to AR04: hook, evaluation tooling, replay harness (2026-09-23, axle PR `feat/auto-router-p0`)

**AR10 landed (2026-09-23 13:42 UTC) and rolled out at 14:45 UTC** after two unrelated fleet
defects were cleared: the hub Application had not rendered since an earlier fleet change (`governedGateway.tenants.hub.env`
is not in the chart schema; fixed by #292) and then stalled at sync wave -7 on the `mcp-mail` / `mcp-gmail`
SecretStores whose Terraform identities do not exist (fallback #294 turns those two servers off; the
needs-apply is handed to the hub agents, thread "Hand-off 5/10"). Lesson for the fleet: values that run ahead
of the pinned chart or of Terraform pass fleet CI today; a render check against the pinned chart would have
caught both.

- **AR02 hook** (`charts/axle-hub/files/llm-proxy-hooks/axle_router.py`, 27 unit tests, chart test):
  loads in the pinned image through `litellm_settings.callbacks: [axle_router.instance]` and tags
  every completion request (`router:v1`, `router_mode`, `has_tools`, `posture`). Shadow mode reaches
  the proxy's own classifier: `Router.complexity_routers[alias]` holds `TaggedPreRoutingStrategy`
  wrappers with the `ComplexityRouter` under `.strategy`; a complex ask tagged `route_shadow:medium`
  and "hello" with tool definitions `route_shadow:simple`, live in the image. Still to confirm on the
  canary proxy: that tags added in the success hook (`cf_spend_usd`, `route_empty`) reach
  `LiteLLM_SpendLogs` (AR12 acceptance). **Confirmed 2026-09-23 14:50 UTC on the live proxy** (AR10, fleet
  #291 + #292 + #294): a probe to `default` logged `router:v1`, `router_mode:off`, `has_tools:false`,
  `posture:auto`, `cf_tier:complex`, `cf_spend_usd:0.000020`, `baseline_spend_usd:0.000007` in its spend
  row; `default` still answers from `gemini-3-flash`; `Auto` resolves to `medium`; `/model/info` lists
  `simple`, `medium`, `complex`, `auto`; 14 virtual keys synced to the allowlist with the tier aliases.
- **AR03 tooling** (`tools/modeleval/`, three schemas under `schemas/`): `router_fixtures.py` runs
  the 86 legacy rows through `test_routing` (remote) and through the in-process scorer inside the
  image (`--local`) with identical results (accuracy 0.43, macro-F1 0.33, under-routing 0.57); the
  `decide` split refuses mixed files; `packet.py` rejects prompt text. CI job `python` added.
- **AR04 replay harness** (`tools/modeleval/modeleval/toolsafe.py`): classification of recorded response
  shapes tested (well-formed call, LiteLLM's empty `stop`, python-syntax malformed call, text-only);
  the live replay waits on the captured request, which is not in the repository.
