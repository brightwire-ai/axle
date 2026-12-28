# Model matrix and selection policy: product requirements

| Field | Value |
|---|---|
| Status | v0.1 ACCEPTED 2026-10-08 (Casey: D1-D12 ratified as defaults; configure LiteLLM and roll the aliases out first behind a probe gate, with the scoreboard; the per-alias evaluation plan is a separate document written after the pins land). Implementation plan: [model-matrix-plan.md](../plan/model-matrix-plan.md). Supersedes the model-selection parts of the [auto-router PRD](auto-router-prd.md) §4 and §6 and the [model-eval plan](../plan/model-eval-plan.md) §3-§5 once accepted (section 9) |
| Author | Hub-admin assistant, from Casey's 2026-10-08 direction (review the legacy and Axle model evaluations, choose defaults for every model-matrix position, make evals discovery-driven, one coder model, keep fallback classes consistent, hand the build to a hub agent), against axle main `eb2557a`, fleet main `9bde051`, agent-packs main `4d70d79` |
| Date | 2026-10-08 |
| Cost estimate | Development about USD 210 of agent spend, cap USD 320 (plan section 6; 17 cards). Run cost about USD 2/month (weekly discovery read); evaluations only on a trigger, USD 25 cap each |
| Parent | [Platform PRD](axle-platform-prd.md) PRD 16 (every model call through LiteLLM); [Budget control plane](budget-control-plane.md); [Governance policy](governance-policy-prd.md) |
| Companions | fleet `llm/models.yaml`, `bootstrap/values/llm-proxy.yaml`, `policies/model-allowlist.yaml`, `hub/agents-values.yaml`, `hub/values.yaml`, `spokes/*/values.yaml`; agent-packs `hub/pack.yaml`, `spoke-base/pack.yaml` (`models.default`, `lanes`); axle `charts/axle-spoke/values.yaml` (`heartbeatModel`, `pack.crons.defaultModel`, `subagentsModel`), `charts/axle-hub/files/llm-proxy-hooks/axle_router.py`, `services/control-api/src/{runners,runnerllm,directives,sweep,llmproxy}.js`, `tools/modeleval/`; review of record `~/Documents/claude-code/model-selection-review-2026-10-08.md` (local, Casey's seat) |

Every function in the hub and spoke fleet calls a role alias on the LiteLLM proxy. A single table in the fleet catalog says which model sits behind each alias and what it may fall back to. A weekly discovery read of provider catalogs and prices is the only thing that can trigger an evaluation, and an evaluation is the only thing that can move a pin.

## 1. Problem and goals

The legacy hub chose models with four mechanisms (a semantic Auto router, a PM draft-plus-review pair, coding budget and premium lanes, a weekly model-matrix review) fed by evaluations that measured little (a regex router eval, a planning bank authored by a candidate, non-equal-N coding freezes) and recorded in five sources of truth that drifted apart. Axle re-planned all four as 36 cards; three are done and no bake-off has run. Meanwhile production is decided by hand-edited pins and by fallback chains that climb price classes: spokes on `Auto` (grok-4.5, provider out of credits) fall to Claude Opus; the hub's `default` is Kimi K3 at USD 3 / 15 per million tokens, the most expensive open-weight model on Fireworks; on 2026-10-07 the hub spent USD 697 on it in 24 hours. No ADR records any of this.

| Goal | Evidence of success |
|---|---|
| G1 One policy table | Every gateway, pack, cron, heartbeat, runner, sub-agent and review call names a role alias; model ids appear only in fleet `llm/models.yaml`; a fleet CI check fails on a bare model id anywhere else |
| G2 Fallbacks stay in class | No alias falls back to a model in a higher price class (4.3); a premium model is reached only by an explicit alias on a card or persona |
| G3 Cheaper default, same work | `default` moves to the best-value open-weight model; hub `hub-agents` spend per turn falls by at least a third in the 7-day trial (plan MM12) with no rise in reviewer kickbacks or user re-asks |
| G4 Evals only on new information | No scheduled bake-off exists. The weekly discovery read (4.4) is the only trigger; every pin PR cites a `model-eval.v1` packet or a decision id |
| G5 Visible | A hub Pulse tile and a digest line show spend and tokens per turn, fallback rate and tool-call validity per alias and tenant (4.5) |
| G6 Reviewer continuity | `reviewer` is on a supported model from a different family than `planner` and `coder` before gemini-2.5-pro retires on 2026-10-16 |

## 2. Non-goals

- Per-message complexity routing (`auto`, `simple`/`medium`/`complex`, postures, shadow mode, holdback, LLM classifier). It gets its own PRD later (D9); until then the tier aliases are hidden, the router hook stays mounted with `ROUTER_MODE: off` for the budget clamp, and nothing routes on complexity.
- Subscription OAuth models (xAI, OpenAI sign-ins). Casey 2026-10-08: enterprise deployments are API-based; OAuth belongs to the Brightwire Cloud managed service for small businesses and is tracked on the "Model sign-ins (subscription OAuth)" board. This PRD assumes every production call goes through LiteLLM.
- Self-hosting open-weight models. Fireworks stays the open-weight provider (platform-improvement-backlog O3).
- Choosing models by public leaderboards. Leaderboards and vendor posts are discovery input, never evidence.
- Changing what a hub agent may do: the discovery and scoreboard reads are read-only diagnostics; pins move only by PR.

## 3. What exists today

| Piece | Where | State | Gap |
|---|---|---|---|
| Catalog and aliases | fleet `llm/models.yaml`, `bootstrap/values/llm-proxy.yaml` (fallbacks, `model_group_alias`), `policies/model-allowlist.yaml` | 63 entries; `default` = kimi-k3 (effort high) → glm-5.3 → gemini-3-flash; `Auto*` = grok-4.5 hidden aliases with fallback claude-opus-4-8 then `default`; `simple`/`medium` = gemini-3-flash, `complex` = grok-4.5; no `coder`, `leaf`, `planner`, `judge` | aliases missing; fallbacks cross price classes; three documents describe `default` three ways |
| Hub personas | agent-packs `hub/pack.yaml` (`models.default: litellm/default`, `lanes.plan/budget: litellm/default`), fleet overlay chain xai/grok-4.7 → openai/gpt-5.6-sol → litellm/default (#725, #727, #728) | every persona ends on kimi-k3; main turns average about 380K tokens | planner and ops personas share one alias; OAuth rungs out of scope here |
| Spokes | `spokes/*/values.yaml` `gateway.models.primary: litellm/Auto`, fallbacks claude-opus-5-high, claude-opus-4-8; EC main and elena-chief pinned to claude-opus-5-high (pack 0.1.7) | `Auto` is dead (xAI billing), so turns land on Opus | primary should be `default`; Opus only by explicit alias |
| Crons, heartbeats, run-turn, sweep | `charts/axle-spoke/values.yaml` `heartbeatModel: litellm/default`, `pack.crons.defaultModel` unset = `litellm/default`; `directives.js`, `sweep.js` force `litellm/default` | consistent | inherits whatever `default` is |
| Sub-agents | hub `subagentsModel: litellm/gemini-2.5-flash`; spokes `""`; delegation-tiers skill names `litellm/leaf`, which the proxy does not serve (403 on tenant-b, tenant-e, tenant-f) | broken alias | define `leaf` |
| Runners | `RUNNER_LLM_MODEL` default `coder` (not served); hub `runners.llm.model: claude-opus-5-high`; `tier` budget/premium validated, stored, never mapped | works by override; about USD 3 per run, USD 70/day | define `coder`; retire tier-to-model expectation |
| Reviewer | `controlApi.reviewer.model: reviewer`, key alias → gemini-2.5-pro, USD 50/30 d; about USD 0.02-0.04 per review | retires 2026-10-16 | replacement |
| Compaction | spoke chart `compactionMode: safeguard`, `compactionMaxHistoryShare` 0.4-0.5; no compaction model standard; legacy standard was gemini-2.5-flash, 600 s, identifier-fidelity probe | hub threads reach 200K+ tokens (Hub model reliability MR02) | `compactor` alias and threshold relative to the ladder minimum |
| Evaluation code | axle `tools/modeleval/` (`model-eval.v1` packet, `lanegate`, `toolsafe` replay, `router_fixtures`, `seal/grade/corpus`, 155 legacy fixture rows) | built, tested, unused; no bake-off runner, no judge, no captures | runner per alias bank; trigger source |
| Discovery | none on Axle (legacy nightly `model-discovery.py`, 12-state lifecycle, lost with the legacy workspace) | none | weekly read, diff, digest |
| Spend | Control API `GET /api/fleet/spend` (24 h, by key, upstream model, persona); LiteLLM SpendLogs carry `model_group` | works | alias grouping, 7 d / 30 d windows, Pulse tile |

## 4. Design

### 4.1 The model matrix: role aliases

Model ids live in fleet `llm/models.yaml` and nowhere else (G1). Each alias has a role, a selection rule, a price class (4.3) and a fallback chain inside that class or below it. Defaults below are the starting pins Casey ratifies in section 8; they are the status quo where the status quo is defensible and the cheaper same-class choice where it is not.

| Alias | Role | Used by | Selection rule | Default pin and fallbacks | Class |
|---|---|---|---|---|---|
| `default` | everyday agent turns with tools | spoke mains and department seats, hub ops personas (sonya, mateo, diego, miguel), crons, heartbeats, run-turn, sweep | best quality per dollar among tool-safe open-weight models on Fireworks above a quality floor | glm-5.3 → deepseek-v4-pro → gemini-3-flash | A |
| `oss-max` | most capable open-weight model | top rung for any OSS ladder; `planner` candidate; explicit opt-in on a card | highest-quality open-weight model regardless of price | kimi-k3-high → glm-5.3 | B → A |
| `leaf` | bare workers and sub-agents | gateway `subagentsModel`, delegation tier 4, bulk extract and summarise | cheapest model that passes the tool-safety replay | glm-5.3-flash → gemini-3-flash → deepseek-v4.1-flash | L |
| `planner` | plans, PRDs, card cuts, briefs, plan review | hub main and engineering (`lanes.plan`), spoke main when a pack lane asks for it | best plan quality on real EPIC tasks within a cost ceiling | `default` during the GLM trial (D3); candidates after the trial: kimi-k3-high, gpt-5.6-terra | A (trial) |
| `coder` | runner implementation | every hub and spoke runner (`RUNNER_LLM_MODEL`) | one model; sealed-test pass rate per dollar on own merged PRs | claude-opus-5-high → claude-opus-4-8 | B |
| `reviewer` | PR and plan review, merge gates | reviewer seat key, `lanes.review`, critical-review in packs | different family from `planner` and `coder`; catch rate and false-reject on known PRs | gpt-5.6-luna-high → gemini-3.8-flash (D7) | A |
| `judge` | evaluation grading only | `tools/modeleval` | excluded from any pool that contains its family; calibrated on 20 human pairs | claude-opus-5-med; gpt-6-astra-med when Anthropic is in the pool | B |
| `compactor` | session compaction and summaries | every gateway's compaction setting | fastest model that preserves identifiers within the compaction timeout | gemini-2.5-flash → glm-5.3-flash | L |
| media | embedding, rerank, image, transcribe, tts | as today | unchanged | text-embedding-005, semantic-ranker, gpt-image-2, whisper, tts-1 | n/a |

Retired from tenant visibility: `Auto`, `Auto-economy`, `Auto-performance` (removed), `auto`, `simple`, `medium`, `complex` (kept in the catalog with `tenant_visible: false`, off the allowlist, for the routing PRD). Premium models (claude-opus-5-*, claude-fable-5, gpt-6-astra-*, gpt-5.6-sol-*) stay on the allowlist for explicit use but are never a fallback target of a class-A or class-L alias.

Who calls what, after this PRD:

| Caller | Today | After |
|---|---|---|
| hub main (Carlos), engineering (Elena) | OAuth chain → `litellm/default` | `litellm/planner` (= `default` during the trial) |
| hub sonya, mateo, diego, miguel | same | `litellm/default` |
| hub reviewer (Gabriela), reviewer key | OAuth chain; key → gemini-2.5-pro | `litellm/reviewer` |
| spoke mains and seats | `litellm/Auto` → Opus | `litellm/default`; EC main and elena-chief keep `litellm/claude-opus-5-high` as a documented explicit pin until the trial readout (D11) |
| crons, heartbeats, run-turn, sweep, mail-crm-ingest | `litellm/default` | unchanged |
| sub-agents | `litellm/gemini-2.5-flash` (hub), unset or `litellm/leaf` (spokes) | `litellm/leaf` |
| runners | `claude-opus-5-high` by env override; `tier` ignored | `litellm/coder`; `tier` becomes a cost-estimate class only (4.6) |
| compaction | gateway default | `litellm/compactor` |

### 4.2 Rules

1. Configs reference aliases only. Fleet CI greps `hub/`, `spokes/`, `bootstrap/values/axle-*.yaml` and agent-packs `*/pack.yaml` for `litellm/<id>` where `<id>` is not an alias in `llm/models.yaml`'s alias set, and fails. Media aliases count as aliases.
2. A fallback never climbs a price class (4.3). A ladder ends on a model whose context window is at least the largest earlier rung (Hub model reliability MR03).
3. Premium models are reachable only by an explicit alias on a persona, a card (`## MODEL litellm/<alias>`) or a session pin, never by fallback.
4. A pin moves only by a fleet PR that cites a `model-eval.v1` packet id or a decision id from section 8. The PR body carries the packet summary; the reviewer seat checks the citation.
5. Every alias change is recorded in ADR-011 (plan MM05) with the date and evidence.
6. Spoke operators may override an alias target for their tenant in `spokes/<slug>/values.yaml` only within the same class, and the override is listed in the ADR's exceptions table.

### 4.3 Price classes

Classes are defined on list price per million tokens in `llm/models.yaml` and recomputed by the discovery read.

| Class | Bound (input / output, USD per 1M) | Members today |
|---|---|---|
| L (leaf) | ≤ 0.5 / ≤ 3 | glm-5.3-flash, deepseek-v4.1-flash, gemini-2.5-flash-lite, gemini-2.5-flash, gemini-3-flash, gpt-oss-120b |
| A (value) | ≤ 2 / ≤ 6 | glm-5.3, glm-5.2, deepseek-v4-pro, gemini-3.8-flash, gemini-2.5-pro, grok-4.5, grok-4.3, gpt-5.6-luna-*, kimi-k2.6, grok-build-0.1 |
| B (frontier) | above A | kimi-k3-*, gpt-5.6-terra-*, claude-opus-4-8, claude-opus-5-*, gpt-5.6-sol-*, gpt-6-astra-*, claude-fable-5, grok-4.7, gpt-5.5 |

A fallback may go L → L, A → A or L, B → B, A or L. The fleet CI check (rule 1) also validates every `fallbacks` entry against these bounds.

### 4.4 Discovery is the only evaluation trigger

A weekly read (Control API job behind a read-only operator tool `llmproxy_discovery`; Miguel's weekly cron calls it and posts the digest) does four things:

1. Lists the models each configured provider serves, using the keys the proxy already holds: Fireworks `GET /v1/models`, OpenAI `GET /v1/models`, Anthropic `GET /v1/models`, xAI `GET /v1/models`, Vertex publisher models for the project.
2. Reads prices and limits from LiteLLM's bundled price table (`/model/info` and `model_prices_and_context_window.json` of the pinned image) and flags any catalog entry whose `model_info` disagrees (joins Hub model reliability MR01).
3. Diffs against the previous snapshot (stored in the Control API database, `model_discovery_snapshots`) and against `llm/models.yaml`: new model, removed model, price change, context or output limit change, retirement or deprecation field.
4. Emits a digest (`#models` on hub Mattermost and the daily digest) and, only when a trigger rule fires, opens one Planka card on the Model matrix board naming the alias and the candidate.

Trigger rules (any one):

| Rule | Fires when |
|---|---|
| T1 new candidate | a new chat-capable model appears in a class at or below the incumbent's class for an alias, from a provider already configured |
| T2 price | an incumbent's or a listed candidate's list price moves by 15 % or more |
| T3 retirement | a provider marks an incumbent deprecated or retired, or it disappears from the provider list |
| T4 gate breach | the scoreboard (4.5) shows, for an alias over 7 days, tool-call validity below 99 %, fallback rate above 5 %, empty-response rate above 0.5 %, or cost per turn up 30 % week over week with flat tokens per turn |

Nothing else starts an evaluation. There is no weekly or quarterly bake-off. A fired trigger runs one bake-off for one alias (4.7), USD 25 cap, on an `eval-<run-id>` LiteLLM key.

### 4.5 Production scoreboard

Control API `GET /api/fleet/spend` grows `window=24h|7d|30d` and a `byAlias` grouping on SpendLogs `model_group`, with per-alias tokens per turn (p50, p95), fallback rate (`model_group` != served model), tool-call validity (from the router hook's `has_tools` and `route_empty` tags), and empty-response rate. A hub Pulse tile ("Models") shows the table per tenant; the daily digest carries one line per alias that breaches a T4 bound. Operator tool `fleet_spend` exposes the same fields.

### 4.6 One coder model and the PM workflow

Runners use `litellm/coder`. The card `## TIER premium|budget` field and the runner `tier` are kept as a cost-estimate class (the EPIC's `estimate_usd` arithmetic) and no longer imply a model. `coder-budget` is not created now; if evidence later shows a class-A model passes sealed tests at a useful rate (4.7), a card may opt in with `## MODEL litellm/oss-max`. The pm-workflow skill, delegation-tiers skill and the runner docs drop the premium/budget model language (plan MM03, MM02). Pack `lanes` map to aliases: `budget` → `default`, `plan` → `planner`, `review` → `reviewer`.

### 4.7 Evaluation on trigger

One command per alias in `tools/modeleval` (`python -m modeleval.bakeoff --alias <alias> --candidates ... --packet-out ...`) that runs the alias's bank, writes a `model-eval.v1` packet and applies `lanegate` with the plan's gates (replace at +8 points at ≤ 1.25x cost, or within 3 points at ≤ 0.7x cost; otherwise HOLD; equal-N, two seeds; floors: tool-call validity ≥ 99 %, empty responses 0).

| Alias | Bank | Judge |
|---|---|---|
| `default`, `leaf`, `oss-max` | tool-safety replay (`toolsafe`, 40 captured turns per class, redacted, 30-day TTL) plus 40 real spoke turns judged pairwise with position swap | `judge` |
| `planner` | 20 planning tasks from the last 60 days of real EPICs (PRD, plan, card cut), pairwise blind | `judge` |
| `reviewer` | 20 known-bad and 20 known-good PRs from merge-class history; catch rate and false-reject, no judge | none |
| `coder` | 20 sealed tasks from merged axle PRs (`seal/grade/corpus` exist); pass rate per dollar | none |
| `compactor` | the legacy identifier-fidelity probe on a synthetic 150K-token session, timeout 600 s | none |

The bank for an alias is built the first time its trigger fires, not before (G4). The GLM `default` trial (plan MM12) is a production A/B read from the scoreboard, not a bake-off.

## 5. Phases

| Phase | Outcome |
|---|---|
| P0 Decide and pin | ADR-011; aliases, classes and fallbacks in the catalog; every alias and fallback rung probed through the proxy before any gateway points at it; `Auto*` retired; packs and charts on aliases; Tenant A first, then the hub, then customer spokes; reviewer replaced before 10-16; `default` on glm-5.3 |
| P1 Measure | scoreboard by alias; Pulse tile; 7-day GLM trial readout; hub context diet tracked with Hub model reliability MR02 |
| P2 Evaluation plan | a separate plan document, one section per alias (bank, judge, gates, trigger), plus the discovery read design (4.4); written by Miguel after P0 lands; nothing in it runs before a trigger |
| P3 Evaluate on trigger | cards cut from the evaluation plan; supersede the auto-router and model-eval card backlogs |

## 6. Risks

| Risk | Mitigation |
|---|---|
| glm-5.3 under-performs kimi-k3 on hub planning | trial is reversible by one fleet PR; `planner` is a separate alias so main can move back without moving the fleet |
| OpenAI API rate limits hit `reviewer` (the 2026-10-06 limit was on the OAuth subscription, not the API key) | same-class Google fallback; the scoreboard's fallback rate is a T4 trigger |
| Fireworks prompt caching not reflected in spend | `cache_read_input_cost_per_token` is set for kimi and glm entries; MR01 keeps it in sync |
| Hidden tier aliases referenced somewhere | the rule-1 CI grep runs before the allowlist change |
| Discovery reads provider APIs with production keys | read-only list endpoints; keys never leave the proxy namespace; the job runs in the Control API |

## 7. Not decided here

- The auto-routing PRD (D9): whether a chat surface ever routes per message, and with which classifier.
- Subscription OAuth in Brightwire Cloud (Model sign-ins board).
- Self-hosted inference (O3 on the platform-improvement backlog).

## 8. Decisions (D1-D12 ratified by Casey 2026-10-08; the defaults below are the decisions)

| Id | Decision | Default |
|---|---|---|
| D1 | `default` pin | glm-5.3 → deepseek-v4-pro → gemini-3-flash, fleet-wide including the hub, as the 7-day trial |
| D2 | `oss-max` pin | kimi-k3-high → glm-5.3 |
| D3 | `planner` during the trial | alias exists, pinned to `default`; after the MM12 readout Casey picks kimi-k3-high, gpt-5.6-terra, or stays |
| D4 | `coder` pin | claude-opus-5-high → claude-opus-4-8; no `coder-budget` alias; `tier` is a cost class only |
| D5 | `leaf` pin | glm-5.3-flash → gemini-3-flash → deepseek-v4.1-flash; hub and spoke `subagentsModel` = `litellm/leaf` |
| D6 | price classes and the no-climb rule | as in 4.3; `Auto` → Opus and `grok-4.5` → Opus chains removed |
| D7 | `reviewer` pin by 2026-10-16 | gpt-5.6-luna-high → gemini-3.8-flash (legacy harden-v2 evidence: luna tied Opus on quality at a fifth of the cost; family differs from `coder` and from any OSS `planner`) |
| D8 | `judge` and `compactor` pins | claude-opus-5-med (gpt-6-astra-med when Anthropic is in the pool); gemini-2.5-flash → glm-5.3-flash |
| D9 | complexity routing | retired for gateways now; tier aliases hidden; separate PRD later; AR11-AR33 closed with a pointer |
| D10 | evaluation trigger | discovery read T1-T4 only; no scheduled bake-offs; USD 25 cap per run |
| D11 | tenant exceptions | EC main and elena-chief keep claude-opus-5-high until the trial readout, listed in ADR-011 |
| D12 | ownership | Miguel (miguel-model-ops) owns the board and runs discovery and bake-offs; Elena (engineering) builds; Gabriela (reviewer) reviews packets; Casey merges red PRs and ratifies pins |

### 8.1 Amendment (Casey 2026-10-19)

No per-tenant model config. The spoke chart names one coding alias, `gateway.models.coding` = `litellm/default`, and renders it as `agents.defaults.subagents.model` on every profile. Compose-config drops a per-persona `subagents.model` at boot, and it sets the `engineering` seat's model to that alias. The sidecar does the same between boots and does not put a subscription rung on a coding seat.

`default`'s accepted first model is glm-5.3 (D1: glm-5.3 → deepseek-v4-pro → gemini-3-flash). HC-D10's `coder` alias starts on the same model and ends on gemini-3.8-flash. The chart names `litellm/default`, not `coder` and not `glm-5.3`: an alias the proxy does not serve fails every spawn, and this repository has no catalog proving `coder` is served. D5's `litellm/leaf` sub-agent assignment and D11's engineering exception (elena-chief / EC engineering on claude-opus-5-high) are withdrawn. D11's EC `main` pin is a planning-seat pin; this amendment does not clear it.

Planning seats keep the subscription chain already in the sidecar: `xai/grok-4.7` when that sign-in is up and the seat is under the tool cap, then `openai/gpt-5.6-sol` on the built-in openclaw harness, then the seat's LiteLLM alias. That alias's matrix fallback is D3 (`planner` = `default` during the trial) for the chief of staff and D7 for `reviewer`.

### 8.2 Amendment (Casey 2026-10-20)

Packs set seat models. With `pack.refreshPersonaPolicy`, compose-config copies each pack entry's `model` onto the live overlay at every boot. The value is a string or `{primary, fallbacks}` and both are copied. A pack entry that omits `model` does not clear the live chain.

`pack.seatModelOverrides.<id>` is the explicit override. It wins over the pack for that seat. It is a fleet values change, not an overlay edit. A Control API persona request may still merge `model` between boots; the next boot restores the pack chain, or the override when the seat is named there. A durable model change for a pack seat is a pack release, or that override. Seats the pack does not declare are left alone, so a Control API model on those seats survives the boot.

The coding-model standard still runs after the copy. `engineering` stays on `gateway.models.coding` (`litellm/default`). Every per-persona `subagents.model` is removed. Neither the pack nor `seatModelOverrides` can move those, and the values schema rejects an override that names `engineering`. `models.providers.openai.agentRuntime.id` stays `openclaw` and `plugins.deny` stays `["codex"]`.

The sidecar subscription chain still runs after boot on planning seats. It treats a pack chain of subscription refs followed by LiteLLM refs as a chain it owns: the LiteLLM tail is the base, and a signed-in `xai/grok-4.7` may be prepended. A pack fallback change (EC main, agent-packs #262, `litellm/claude-opus-5-high` to `litellm/default`) therefore lands, and the ChatGPT primary stays while that sign-in is up. D11's EC `main` pin is no longer a chart exception. It is whatever chain the EC pack declares.

## 9. Supersession

On acceptance: auto-router PRD §4.2 (tier pins), §6 (evaluation) and plan cards AR11-AR33 are closed with a pointer to this PRD and the routing PRD placeholder; model-eval plan §3-§5 and cards ME02, ME03, ME05-ME13 are closed, their content folded into 4.7; ME14 (worker lane) is satisfied by `leaf`; ML01 is satisfied by 4.4. `tools/modeleval` code and fixtures are kept.
