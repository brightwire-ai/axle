# Model matrix and selection policy: implementation plan

| Field | Value |
|---|---|
| Status | v0.2, 2026-10-08, ACCEPTED with PRD v0.1 (Casey: D1-D12 ratified; configure LiteLLM and roll the defaults out first behind a probe gate, with the scoreboard; write the per-alias evaluation plan separately). P0 and MM10 start now |
| Author | The hub-admin assistant, 2026-10-08 |
| Reviewer(s) | Gabriela (`reviewer`) reviews every PR and every packet; Casey merges the red ones |
| PRD | [Model matrix and selection policy v0.1](../prd/model-matrix-prd.md) (decisions D1-D12) |
| Date | 2026-10-08 |
| Cost estimate | Agent work USD 210, cap USD 320 (section 6). Casey time about 45 min: ratify MM00, merge four red PRs. Run cost about USD 2/month (discovery read); bake-offs USD 25 cap each, only on a trigger |
| Tracking | Planka board "Model matrix" on the Axle platform project; EPIC plus cards MM00-MM32 below. Owner `miguel-model-ops`; coder owner `engineering` (Elena); reviewer `reviewer` (Gabriela); human `casey`. The "Model evals" board EPIC is closed with a pointer when MM32 lands |

## 1. Summary

Casey's order of work (2026-10-08): configure the aliases in LiteLLM, prove every alias and fallback rung answers through the proxy (MM01p), roll the pins out Tenant A first, then the hub, then customer spokes, and measure (MM10-MM12). The evaluation side becomes its own plan (MM20), written once the pins are live, with one section per alias; its cards are cut from that document, not from this one.

Four phases. P0 writes the policy down and moves the pins: ADR-011, the aliases and price classes in the fleet catalog, `Auto*` retired, packs and charts on aliases, the reviewer replaced before 2026-10-16, `default` on glm-5.3 as a 7-day trial. P1 makes it measurable: spend by alias, a Pulse tile, the trial readout, and the hub context diet already tracked on the Hub model reliability board. P2 builds the weekly discovery read that is the only evaluation trigger. P3 builds the bake-off command and the first alias bank when the first trigger fires, and closes the superseded auto-router and model-eval backlogs.

Everything a hub agent builds goes out as a runner PR. Red paths (fleet `llm/**`, `policies/**`, `hub/**`, `bootstrap/**`; axle `policies/**`) are grouped into four pull requests for Casey.

## 2. Current state (verified 2026-10-08, axle main `eb2557a`, fleet main `9bde051`, agent-packs main `4d70d79`)

| Area | Today | Source |
|---|---|---|
| Catalog | `default` → kimi-k3 (effort high, 3 / 15 USD), fallbacks glm-5.3, gemini-3-flash; `Auto`, `Auto-economy`, `Auto-performance` → grok-4.5 (`model_group_alias`, hidden) with fallbacks claude-opus-4-8, `default`; `simple`/`medium` → gemini-3-flash, `complex` → grok-4.5; `grok-4.5` → claude-opus-5-high, claude-opus-4-8; no `coder`, `leaf`, `planner`, `judge`, `compactor`, `oss-max` | fleet `llm/models.yaml`, `bootstrap/values/llm-proxy.yaml` |
| Allowlist | one tier `models.default`, 59 entries incl. `Auto*` and the tier aliases; Control API reconciles it onto `tenant-*` and `hub-agents` keys every 300 s | fleet `policies/model-allowlist.yaml`, `hub/values.yaml` `controlApi.llmProxy` |
| Hub personas | agent-packs `hub/pack.yaml`: `models.default: litellm/default`, `lanes {budget, plan}: litellm/default`, every persona `primary: litellm/default`, crons `litellm/default`; fleet overlay adds the OAuth rungs (#725, #727, #728), out of scope | agent-packs `hub/pack.yaml`; fleet `hub/agents-values.yaml` |
| Spokes | `gateway.models.primary: litellm/Auto`, fallbacks claude-opus-5-high, claude-opus-4-8; spoke catalogs list `default` at 200K context (hub raised to 1M in #792); EC main + elena-chief on claude-opus-5-high | fleet `spokes/*/values.yaml` |
| Sub-agents | hub `profiles.standard.runtime.subagentsModel: litellm/gemini-2.5-flash`; spoke chart `subagentsModel: ""`; delegation-tiers skill names `litellm/leaf` (unserved) | fleet `hub/agents-values.yaml`; axle `charts/axle-spoke/values.yaml`; agent-packs `spoke-base/skills/delegation-tiers` |
| Runners | `config.js` `model: env.RUNNER_LLM_MODEL \|\| 'coder'`; hub sets `runners.llm.model: claude-opus-5-high`; `runners.js` validates `tier` in `['budget','premium']`, never maps it; `runnerllm.js` mints `runner-<id8>` keys with `soft_budget` | axle `services/control-api/src/{config,runners,runnerllm}.js`, `charts/axle-hub/values.yaml` |
| Reviewer | `controlApi.reviewer.model: reviewer`; key alias `reviewer` → gemini-2.5-pro, USD 50 / 30 d | fleet `hub/values.yaml` |
| Spend | `GET /api/fleet/spend` 24 h by key, upstream model, persona; `fleet_spend` operator tool | axle `services/control-api/src/llmproxy.js`, `operator-contract.json` |
| Eval code | `tools/modeleval`: `model-eval.v1` packet, `lanegate`, `toolsafe`, `router_fixtures`, `seal/grade/corpus`, `legacy_import`; fixtures `legacy/` (155 rows), `router/`; no bake-off runner | axle `tools/modeleval/` |
| Router hook | mounted, `ROUTER_MODE: off`, budget clamp at 80 % inert | fleet `bootstrap/values/llm-proxy.yaml`; axle `charts/axle-hub/files/llm-proxy-hooks/axle_router.py` |
| Boards | Model evals (EPIC executing, ME02-ME13 backlog, ME14 blocked, ML01 overdue); Hub model reliability (MR01 catalog limits, MR02 compaction, MR03 ladder check, MR07 provider health) | Planka 1870613673651734265, 1880265001936094774 |

## 3. Phases and cards

Card format on the board: a `card-state.v1` JSON block, then GOAL, ACCEPTANCE, OWNS, INPUTS, CONSTRAINTS, BUDGET, TIER, REPORT. Merge colour per the governance PRD: yellow = Gabriela's approve merges; red = Casey.

### P0 Decide and pin

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| MM00 | board | Casey ratifies D1-D12 (PRD §8) on the card; defaults apply unless changed | each decision acknowledged or changed in a comment | human |
| MM01 | fleet | Aliases and classes (PRD 4.1-4.3, D1, D2, D5, D6, D8): add `oss-max`, `leaf`, `planner`, `coder`, `reviewer`, `judge`, `compactor` entries to `llm/models.yaml` with `bw_role`, `bw_class` and the default pins; move `default` to glm-5.3 → deepseek-v4-pro → gemini-3-flash; rewrite `fallbacks` so no chain climbs a class (drop `Auto` → claude-opus-4-8, `grok-4.5` → claude-opus-5-*, `kimi-k2.6`/`deepseek-*` → grok-4.5 where grok is class A but xAI is not serving); delete the `Auto*` `model_group_alias` block; set `tenant_visible: false` on `auto`, `simple`, `medium`, `complex`; remove `Auto*` and the tier aliases from `policies/model-allowlist.yaml`, add the new aliases; fix the stale header comments ("Vertex AI only", "default resolves to Gemini 3 Flash") | `helm template` of llm-proxy renders; `/model/info` after sync lists the eight aliases and no `Auto`; Control API reconcile reports the new tier on all managed keys; a probe turn on each alias returns a tool call; spend rows carry `model_group` = alias | red (one PR) |
| MM01p | axle, fleet | Alias probe gate (PRD §5 P0; board card 1881446879477105782): extend the Control API `/api/llm-proxy/probe` and the `llmproxy_probe` operator tool so that, for every alias and every rung of its fallback chain, it checks: listed in `/model/info` with the catalog's price and limits; a chat completion answers; a request with a 30-schema tool set returns a well-formed tool call, streamed and unstreamed; a prompt near the advertised context limit is accepted; each managed key (`tenant-*`, `hub-agents`, `reviewer`) can call the aliases its tier allows; the spend row carries `model_group` = alias; a forced failure on the first rung lands on the next catalog rung and never on a class-B model from a class-A or class-L alias. Writes a `probe.v1` report to `docs/evidence/` and the EPIC card | Report green for all eight aliases and every rung on the live proxy after MM01 syncs; a fixture with an unserved alias fails; re-run is one tool call | yellow |
| MM02 | axle | Chart and Control API on aliases (PRD 4.1, 4.6, D4, D5, D8): `charts/axle-spoke/values.yaml` `subagentsModel` default `litellm/leaf`, new `compactionModel: litellm/compactor` rendered into the gateway compaction config (verify the OpenClaw key name against the pinned gateway image's `gateway/configuration-reference.md`, record it on the card), spoke catalog entries for the eight aliases with limits matching MM01; `charts/axle-hub/values.yaml` `runners.llm.model: coder`; `config.js` default stays `coder`; `runners.js` keeps validating `tier` and the API doc says it is a cost class; `runnerllm.js` mints keys for the alias; `directives.js`/`sweep.js` unchanged (`litellm/default`); chart tests for the new values | chart tests green; `services/control-api` tests green; a runner run on tenant-a-energy shows `runner-<id>` key with `models: [coder]` in `/key/info`; a spoke sub-agent spawn on tenant-a-energy serves `leaf` (no 403) | yellow |
| MM03 | agent-packs | Packs on lanes (PRD 4.1, 4.6, D3, D11): `hub/pack.yaml` `lanes {budget: litellm/default, plan: litellm/planner, review: litellm/reviewer}`; main and engineering `primary: litellm/planner`; sonya, mateo, diego, miguel `litellm/default`; reviewer `litellm/reviewer`; `spoke-base/pack.yaml` same lane map, personas on `litellm/default`; delegation-tiers skill tier 4 = `litellm/leaf` (now served); pm-workflow and harness-review skills drop premium/budget model language and describe `## TIER` as a cost class; EC overlay keeps main and elena-chief on `litellm/claude-opus-5-high` with a comment pointing at D11; pins land only after MM01p is green, Tenant A first | pack lint green; `delegation-tiers.eval.yaml` passes; a hub `main` turn after the pin shows `model_group: planner` in SpendLogs; EC turns unchanged | yellow (pack), fleet pin PRs green per spoke, `hub/agents-values.yaml` red |
| MM04 | fleet | Hub and spoke values (PRD 4.1, D5, D7, G6): `hub/agents-values.yaml` `subagentsModel: litellm/leaf`, `gateway.models.primary: litellm/default` with fallbacks `litellm/oss-max`, `litellm/leaf` (the OAuth overlay rungs stay as they are); `hub/values.yaml` `controlApi.reviewer.model` key alias `reviewer` → gpt-5.6-luna-high with fallback gemini-3.8-flash, budget unchanged; every `spokes/*/values.yaml` `gateway.models.primary: litellm/default`, fallbacks `litellm/oss-max`, `litellm/leaf`, catalog `default` limits raised to the glm-5.3 entry (1,040,000 / 262,144); each spoke pin merged into a quiet gateway (`tools/gateway-quiet.sh`) outside business hours; order: tenant-a-energy (canary, 24 h soak), hub, then customer spokes; nothing before MM01p is green | reviewer key `/key/info` shows the new alias before 2026-10-16; a review on a test PR completes on luna; spoke gateways restart once each; no `Auto` 404 in gateway logs for 24 h | red (`hub/**` one PR); spokes green per spoke |
| MM05 | axle docs | ADR-011 "Model selection: role aliases, price classes, discovery-triggered evaluation" with the 4.1 table, the 4.3 classes, the exceptions table (D11) and the supersession list (PRD §9); Fleet Operations Guide and `docs/runbooks/llm-proxy.md` updated (`default`, aliases, how a pin moves); auto-router PRD and model-eval plan headers gain a "superseded by" line | ADR accepted by Casey on the board; docs CI green; no doc on main still says `default` is Gemini 3 Flash or Kimi K3 | yellow |

Gate to leave P0: MM01p green for every alias and rung; MM01 and MM04 live (eight aliases served, `Auto` gone, reviewer on luna), MM03 pack on the hub, ADR merged.

### P1 Measure

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| MM10 | axle | Spend by alias (PRD 4.5): `llmproxy.js` fleet spend gains `window=24h\|7d\|30d` and `byAlias` (SpendLogs `model_group`), tokens per turn p50/p95, fallback rate (`model_group` != served model), empty-response rate and tool-call validity from the router hook tags (`has_tools`, `route_empty`); `operator-contract.json` `fleet_spend` documents the new fields; digest line per alias that breaches a PRD 4.4 T4 bound; fleet CI check from PRD rule 1 (alias-only references, class-safe fallbacks) added to axle `tools/` and called from fleet CI | unit tests on a captured SpendLogs sample; `fleet_spend` through mcp-axle returns the alias table for 7 d; the CI check fails a fixture with `litellm/grok-4.5` in a spoke values file and a fallback from class A to B | yellow (contract file yellow) |
| MM11 | axle | Hub Pulse "Models" tile: per tenant and alias, spend and tokens per turn, fallback rate, validity, trial status; read model from MM10 | tile renders on hub Pulse with live data; screenshot on the card | yellow |
| MM12 | axle docs | GLM trial readout (PRD G3, D1, D3): after 7 days of MM01, `docs/status/2026-10-xx-default-glm-trial.md` compares the 7 days before and after per tenant and alias: spend per turn, tokens per turn, reviewer kickbacks on hub PRs, user re-asks on the hub (count of consecutive user messages in one thread), fallback rate; recommends `planner` (stay on `default`, kimi-k3-high, or gpt-5.6-terra) for Casey on MM00 | table per tenant; Casey's D3 answer recorded on MM00 | yellow |
| MM13 | board | Hub context diet: link MR02 (compaction threshold relative to the ladder minimum) and the hub per-seat tool lists (pack 0.1.27 pattern) from the Hub model reliability board; this board tracks only the before/after tokens per turn on the MM11 tile | hub main p50 tokens per turn below 120K for 7 days | n/a (work on the other board) |

### P2 Evaluation plan

Casey 2026-10-08: the evaluation side is a separate plan. MM20 now means writing it; MM20a, MM21, MM30 and MM31 below are the outline that document expands, and their cards are cut from it, not from here.

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| MM20 | axle docs | `docs/plan/model-evaluation-plan.md` v0.1 by Miguel after the P0 gate: one section per alias (`default`, `oss-max`, `leaf`, `planner`, `coder`, `reviewer`, `judge`, `compactor`) with bank, judge, gates, trigger and cost; the discovery read design (PRD 4.4: providers, price source, snapshot table, T1-T4, digest, card rule); the bake-off command shape (PRD 4.7); a supersession list for AR11-AR33 and ME02-ME13; Gabriela reviews, Casey accepts on the board | plan merged; cards cut from it on this board | yellow |

#### Outline the evaluation plan expands (former P2 and P3 cards)

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| MM20a | axle | Discovery read (PRD 4.4): `services/control-api/src/modeldiscovery.js` lists provider models with the proxy's keys (Fireworks, OpenAI, Anthropic, xAI `GET /v1/models`; Vertex publisher list), reads prices and limits from the pinned LiteLLM image's price table and `/model/info`, diffs against the last snapshot (`model_discovery_snapshots` table) and against fleet `llm/models.yaml` (read through `repos_file`), evaluates T1-T4 (T4 from MM10), writes a digest and, on a trigger, one Planka card on this board via the Control API's Planka client; operator tool `llmproxy_discovery` (read-only lane); hub pack cron for miguel-model-ops weekly Monday 14:00 UTC calls it and posts the digest to `#models` | unit tests with recorded provider responses (new model, price change, retirement); a dry run on the live proxy prints the diff and no card; a fixture price change opens exactly one card | yellow (contract and pack cron yellow) |
| MM21 | axle, fleet | Catalog hygiene (MR01, PRD 4.4 step 2): the discovery read's price and limit disagreements become a fleet CI check over `llm/models.yaml` (generate-and-compare against the pinned image's price table); fix the current disagreements it finds | CI fails a fixture with a wrong `max_output_tokens`; `llm/models.yaml` passes | yellow; fleet `llm/**` red (one PR with the fixes) |

| MM30 | axle | Bake-off command (PRD 4.7): `python -m modeleval.bakeoff --alias <alias> --candidates a,b --bank <path> --packet-out <path>` runs the bank through the proxy on an `eval-<run-id>` key (minted by the Control API with a USD 25 `max_budget`), two seeds, equal-N, pairwise judging with position swap where a judge applies, writes `model-eval.v1` and applies `lanegate` with the PRD gates; bank adapters for `toolsafe` replay, pairwise turn banks, PR catch-rate (reviewer), sealed PR tasks (`seal/grade/corpus`), compaction probe; README with the trigger-to-PR flow | 54+ existing pytest stay green; new tests with a fake proxy; a dry run on `reviewer` with two candidates writes a packet that `lanegate` reads | yellow |
| MM31 | axle, fleet | First triggered bake-off: whichever alias discovery flags first (or, if none fires by 2026-11-01, `reviewer`, because D7 was decided on legacy evidence): build that alias's bank (PRD 4.7), run MM30, attach the packet to the card, open the pin PR citing the packet id (or record HOLD) | packet in `docs/evidence/`; pin PR cites it; Gabriela's review on the packet; Casey merges or HOLDs | fleet `llm/**` red |
| MM32 | board, axle docs | Supersession (PRD §9): close AR11-AR33 and ME02, ME03, ME05-ME13 with a comment pointing at this board; mark ME14 and ML01 satisfied; open one placeholder card "Auto-routing PRD" in Backlog with D9's scope; archive the Model evals board EPIC with a pointer | boards reflect the state; no open card asks for a scheduled bake-off | n/a |

## 4. Order and dependencies

MM00 done → MM01 (catalog) → MM01p (probe, every alias and rung) → MM04 reviewer part (hard date 10-16) → MM02, MM03 in parallel → MM04 spoke and hub pins, Tenant A first with a 24 h soak → MM05. MM10 starts with MM01; MM11 after MM10; MM12 seven days after the hub pin lands. MM20 (the evaluation plan) after the P0 gate; MM20a, MM21, MM30, MM31, MM32 are cut from that plan.

## 5. Casey's part (on card MM00)

D1-D12 ratified 2026-10-08. Merge four red PRs when they turn green: MM01 (fleet `llm/`, `policies/`), MM04 hub values (`hub/**`), MM21 catalog fixes, MM31 pin PR. Each red PR body carries the copy-paste merge command.

## 6. Cost

| Phase | Cards | Agent spend (USD) |
|---|---|---|
| P0 | MM01-MM05 | 70 |
| P1 | MM10-MM13 | 55 |
| P0 probe | MM01p | 15 |
| P2 | MM20 (plan) | 20 |
| P3 | cut from the evaluation plan (outline MM20a, MM21, MM30-MM32) | 70 |
| Total | 11 build cards now, the rest from the evaluation plan | 230, cap 340 |

Run cost: discovery read about USD 2/month in Control API and model-list calls; a bake-off USD 25 cap, only on a trigger. Expected saving from D1 alone, at the hub's current token volume: roughly USD 300-400 per day before the context diet; the MM12 readout replaces this estimate with measured numbers.

## 7. Risks specific to the plan

| Risk | Mitigation |
|---|---|
| A spoke pin restarts a gateway mid-turn | each spoke pin merges into a quiet gateway outside business hours (Fleet Operations Guide §6); the hub pin waits for an idle hub |
| `leaf` and `compactor` keys unknown in the pinned OpenClaw image | MM02 records the verified key name before rendering; if compaction has no model key, `compactor` is defined in the catalog and the card notes the gap for the gateway-templates PRD |
| The reviewer on luna rejects more PRs than gemini-2.5-pro did | MM12 counts kickbacks; a T4 breach on `reviewer` triggers MM31 for that alias |
| Discovery opens noisy cards | one card per trigger per alias per week; T2 threshold 15 %; digest always, card only on a trigger |
