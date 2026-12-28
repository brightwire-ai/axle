# Auto-Router PRD: complexity-based model routing in LiteLLM

| Field | Value |
|---|---|
| Product | Axle auto-router: route each LLM request to a `simple`, `medium` or `complex` model group from an estimate of the turn's complexity, inside the LiteLLM proxy, with per-request savings accounting that the hub dashboards can show |
| Status | DRAFT v0.2 for Casey review. v0.1 (2026-09-21) was the read-only review; v0.2 adds the multi-provider catalog, the verified Auto Router v2 configuration surface, the evaluation and model selection process (Section 6) and the project plan |
| Date | 2026-09-23 (v0.1 2026-09-21) |
| Decision | Casey, 2026-09-23: **LiteLLM Auto Router v2 (`auto_router/complexity_router`) is the routing engine.** The legacy semantic `Auto*` aliases ported in an earlier change are retired by this work, not tuned. Buckets 2 and 3 of the model-eval audit (PM/orchestrator model, coding lanes) are out of scope here and revisited later |
| Plan | `docs/plan/auto-router-plan.md` (phases, cards in the house form, estimates, Casey runbook) |
| Author | your-org-agent (Claude Fable 5.1) from a read-only review of the legacy auto-router (llm-proxy ConfigMap, fleet notes, Pulse datasets), the Axle LLM plane as deployed today, and 2026 market sources |
| Parent | `docs/prd/axle-platform-prd.md` (PRD 16 LLM plane, 17 budget guardrails, 18 observability); ADR-002 (no writable operator layer) |
| Related | `your-org-fleet/bootstrap/values/llm-proxy.yaml`; `plugins/litellm-end-user`; `services/control-api` (`/api/hooks/litellm`); `services/pulse/lib/datasets` (pulse.dataset.v1); `agent-packs` `modelMatrix.lanes` |
| Pilot | `canary` spoke in shadow mode, then Brightwire (Section 8) |

---

## 1. Understanding, confirmed

Casey's statement of the principle: *agents run on the light default model; route simple messages
to cheaper models by estimating complexity, with simple, medium and complex tiers going to
different models; the savings are not yet quantified or visible in the hub dashboards.*

That matches what was built on the legacy hub and what Axle has today, with one correction that
shapes this PRD: on Axle **every request already goes to the cheapest tool-safe model** (`default`
= Gemini 3 Flash). There is nothing cheaper to route *down* to for the tool-bearing turns that make
up most agent traffic, so a router cannot save money against today's bill on those turns. What it
can do is (a) route the genuinely tool-free traffic (compaction, summaries, cron digests, rewrites)
to Flash-Lite-class models, and (b) let Axle add a stronger `complex` tier for the turns that need
it **without** paying the stronger price everywhere. The savings that can be measured are therefore
*savings against the counterfactual of running the stronger tier for everything* (the "shadow
price"), plus the small direct saving on tool-free turns. Section 5 makes that measurable per
request; Section 9 asks Casey to confirm that this is the objective.

**v0.2 correction (2026-09-23).** Two facts changed after v0.1 and both make the router worth more,
not less. (1) The catalog is multi-provider: an earlier change ported the legacy catalog (56 entries, 51
on the `default` allowlist, across Vertex, xAI, Anthropic, OpenAI and Fireworks), so a tier is no
longer constrained to Vertex models and the "Vertex-only v1" qualifier below is withdrawn. (2) The
hub personas moved to `litellm/grok-4.5` (fleet `hub/agents-values.yaml`, Casey's "Option B"),
falling back to `gemini-3-flash` while the xAI team is out of credits. The hub, the largest cost
centre, is therefore **not** on the cheapest tool-safe tier any more, and for it the router has a
direct saving to find as well as the counterfactual one. An earlier fleet change also carried the legacy semantic
`Auto`, `Auto-economy` and `Auto-performance` aliases over verbatim (medium = complex = `grok-4.5`,
thresholds unchanged) as a bootstrap step; this PRD replaces them with the v2 router and keeps the
names only as aliases of the new `auto` entry (Appendix A.1).

### 1.1 The legacy design (what was actually running)

Source: legacy `platform/llm-proxy-config` ConfigMap (`config.yaml` + `custom_callbacks.py`, read
2026-09-21), `~/auto-router-adoption/*.md`, `gcp-admin-docs` Router Policy and Model Matrix pages,
hub memory notes June to September 2026, and the `shadow-auto-*` / `model-router-config` /
`auto-router-command-snapshot` datasets in `gs://brightwire-hub-datasets`.

| Aspect | Legacy implementation |
|---|---|
| Where routing lived | **In LiteLLM**, as `model_list` entries of type `auto_router/auto_router_semantic` (LiteLLM's built-in wrapper around `semantic-router`). Aliases `Auto`, `Auto-economy`, `Auto-performance`, plus per-tenant clones `Auto-<slug>*` written by fleet-api. The gateway only pinned `agents.defaults.model.primary: litellm/Auto*`. |
| How complexity was estimated | Cosine similarity between an embedding of the **last user message only** (`openai/text-embedding-3-small`, an external call per request) and three lists of 13 to 18 example utterances: greetings/trivia (simple), drafts/summaries (medium), implementation/multi-step reasoning (complex). Best route at or above `score_threshold` wins; otherwise `auto_router_default_model`. |
| The three tiers and their models | Exported 2026-09-14 (`model-router-config`): simple = `deepseek-v4-pro`, medium = `grok-4.5`, **complex = `grok-4.5`** (medium and complex were the same model, so only two effective rungs). Fallback (unclassified): `gemini-2.5-flash-lite` (economy), `gemini-2.5-flash` (balanced, performance). |
| Postures | economy / balanced / performance changed only the threshold (0.35 / 0.20 / 0.05) and the fallback model, never the tier map. |
| Control plane | fleet-api `GET/PUT /api/model-matrix` + Pulse hub Admin "Router policy" (Preview / Apply) patched the ConfigMap and restarted the proxy (3 to 4 min). A spoke "Models" page offered Auto On/Off and posture per tenant. |
| Observability | `custom_callbacks.py` added response headers `x-bw-routed-model`, `x-bw-routed-tier`, `x-bw-router-alias`, `x-bw-effort` and a `bw_tier_event` log line; an hourly CronJob rolled `LiteLLM_SpendLogs` (`model_group ILIKE 'Auto%'`) into hub Postgres `router_tier_usage`; Pulse datasets `shadow-auto-cost-kpis/daily`, `shadow-auto-tier-mix`, `model-router-config`, `auto-router-command-snapshot` fed the "Auto Router Command" board. A gateway dist patch (`auto-router-visibility`) appended `Auto -> model · TIER · ms · tok` to chat replies. |
| Budget interplay (designed, not built) | `budget_policy.decide(slug, spend, caps)` was to lower a tenant's tier ceiling as spend approached its cap; LiteLLM `max_budget` 429 as last resort. Effort (`reasoning_effort`) was decided to be an orthogonal knob, not a routing dimension. |

## 2. What worked and what did not

### 2.1 Worked (keep the ideas)

- **Routing in the proxy, behind an alias.** The gateway change was one line (`litellm/Auto`); no
  gateway code knew about tiers. Tenant virtual keys allowed the alias without allow-list surgery.
- **Response headers + spend-log rollup as the telemetry path.** `x-bw-routed-*` was probe-verified
  and the SpendLogs to `router_tier_usage` to Pulse chain produced tier mix and cost per tier once
  the classifier map was fixed (UNKNOWN 61.5% to 0% on 2026-08-14).
- **Alias-per-tier telemetry (`<model>-t-<tier>`, P.A7)** solved the "which rung did this come
  from" problem when two rungs share a model. It has since been dropped from `model_list` (only the
  `router_settings.fallbacks` still reference the `-t-` names), which is why the September
  snapshot cannot attribute tiers again.
- **Key alias and `end_user` attribution** (`mm:<id>`, `agent:cron`, `agent:main`) made per-tenant
  and per-human spend legible in the ledger.
- **Gateway-level direct fallback** (`xai/grok-4.5` outside the proxy) as the proxy-outage failsafe.

### 2.2 Did not work (evidence)

| Finding | Evidence |
|---|---|
| **Nobody used it.** | 7 days to 2026-08-13: 24,957 calls / $2,652; Auto carried **200 calls (0.8%) and $0.39 (0.015%)**. Cause: `agents.defaults.model.primary` pinned to `litellm/grok-4.5` on hub, brightwire, tenant-c, tenant-f. Four spokes were flipped on 2026-08-13; by 2026-09-19 the shadow KPI dataset shows **3 Auto requests in 14 days ($0.0005) against $4,179 fleet spend** (adoption 0.001%). Hub and Brightwire, 90% of spend, never routed. |
| **Medium and complex were the same model**, so the counterfactual was undefined. | `model-router-config` 2026-09-14: medium = complex = `grok-4.5`. `shadow-auto-cost-kpis`: `counterfactual_available = false`, note "COMPLEX tier has zero requests"; closeout note "B1 medium≡complex blocks savings". |
| **Over-escalation was structural, not a threshold.** | P.A5 (2026-08-07): thresholds 0.20/0.20/0.20 and 0.20/0.22/0.32 gave identical results (11 complex / 4 simple / 0 medium of 15 probes); at 0.50 the router stopped firing and everything fell to the default model at 6x cost. First telemetry: 44% complex, 25% default. Tuning on 48 examples reached 100% in the lab and was recorded as memorisation ("simple_medium = 0.0 degenerate"). |
| **The signal was the wrong one for agent traffic.** | Only the last user message was embedded. Tool definitions, conversation depth, system prompt size and whether the turn is a tool-result continuation were invisible, although those decide whether a cheap model can serve the turn. The Model Ops finding on Axle (Gemini 2.5 family returns `MALFORMED_FUNCTION_CALL` on every tool-bearing OpenClaw turn) is exactly the failure a text-only classifier cannot see. |
| **Savings numbers were lab numbers.** | "50.02% cheaper at 512 tokens" (P.A9 to A11) and "soak savings 69.7%" came from probe prompts on `Auto-tenant-a`, not production traffic, and with medium = complex they compare against a tier nobody ran. |
| **Every classifier call cost an external round-trip.** | Embedding via OpenAI on each request added latency and a second provider dependency to a Vertex-only story. |
| **Three routers, one story.** | `Auto`, `smart-router` and the orchestrator lane rubric had separate mechanisms; the unification (one pure `score()` module) was planned and never landed. |
| **Config drift and restarts.** | Live ConfigMap edits (fleet-api apply, hand patches) diverged from `infra-config`; each posture change restarted the proxy. |
| **Chat footer as a dist patch.** | `auto-router-visibility` died on every pod restart; Axle assessed it as superseded (`services/gateway-image/patches/auto-router-visibility/README.md`). |

### 2.3 Axle today (2026-09-21)

- **One tier for everything.** `bootstrap/values/llm-proxy.yaml`: `default` -> `vertex_ai/gemini-3-flash-preview` (global), plus `gemini-3-flash`, `gemini-2.5-flash`, `gemini-2.5-pro` (used by the hub `reviewer` key) and `text-embedding-005` (rag-api). Tenant keys `tenant-<slug>`: allowlist `default,text-embedding-005,gemini-3-flash`, `max_budget` 500 USD / 30 d, tag `tenant:<slug>`. `charts/axle-spoke` `gateway.models.primary: litellm/default`, catalog of one. Every persona in `agent-packs` (spoke-base, seven department packs, hub) pins `litellm/default`; `modelMatrix.lanes` (`plan`, `review`, `budget`) all resolve to `litellm/default`.
- **The Gemini 2.5 family cannot serve tool-bearing turns** through LiteLLM 1.102 (`MALFORMED_FUNCTION_CALL` mapped to an empty `stop`; BerriAI/litellm #16651, #21744, #19789). Gemini 3 Flash emits well-formed calls (4/4 on the captured request). This is why `default` moved on 2026-09-21 and it constrains which models may sit on any tier that receives tool-bearing turns.
- **Attribution gap.** `end_user` is `agent:unknown` platform-wide (`docs/status/2026-09-21-overnight-run.md`). The `litellm-end-user` plugin loads (`pluginConfig.litellm-end-user.defaultTag: agent:unknown`, `proxyHostSubstr: llm-proxy.platform.svc`) but its identity resolution (Mattermost sender, session key shapes, `agentId` from event/ctx) does not resolve on the Axle gateway, and it never carried a **persona** or **project** tag. Without persona and project, savings cannot be shown by persona or by card; without a working `end_user`, "My Costs by agent" is blank on Axle exactly as it was on the legacy hub before the plugin.
- **Budgets and alerts work.** Budget-stop drill: 429 `budget_exceeded`, webhook to Control API `/api/hooks/litellm`, audit `budget.exceeded`, hub chat post.
- **No Axle spend dataset in Pulse yet.** `gs://example-project-b-brightwire-datasets/datasets/cost-*` are slices of the *legacy* hub rollups (latest 2026-09-19). The LiteLLM SpendLogs on `axle-pg` are not exported, so the cost dashboards do not yet describe Axle traffic.
- Prompt content is never logged by the proxy (`store_prompts_in_spend_logs: false`, PRD 16). Any classifier feature must be computed in the request path and only the *decision* logged.

### 2.4 What the model-eval audit added (2026-09-23)

The legacy platform's chat-router evaluation was audited on 2026-09-23 as bucket 1 of a three-bucket
model-eval review. Findings that shape Section 6:

- **The weekly "Auto router eval" measured nothing.** `gepa-pilot/modeleval/tracks/auto_router.py`
  is two regular expressions classifying 15 utterances; it never called the router or a model and
  reported route accuracy 1.0 every week. Worse, `run_auto_router_eval.py` rewrote
  `results/auto_winners.json` every Monday with a hardcoded 2026-07-29 tier snapshot
  (complex = `claude-opus-4-8`), undoing a live sync made on 2026-09-13. The docs called that file
  the "live fleet snapshot".
- **Tier models were chosen by cost or convenience, never by a head-to-head.** The 2026-08-19
  medium-tier swap (kimi-k3 to grok-4.5) was a cache-aware cost comparison over 34,824 spend rows
  whose own `quality_parity` field says no chat bake-off was run.
- **The classifier was evaluated once, on its own seed phrases.** One 38-prompt sweep (2026-07-15,
  94.7% at threshold 0.2, 71.1% at 0.3); the 48-example tuning set in `pa8-tuning` *is* the semantic
  router's utterance bank, so its 100% was memorisation (the authors flagged overfit HIGH). Nobody
  measured precision, recall or misroutes on real traffic; prompts were never sampled, so nothing
  could be relabelled.
- **Telemetry labelled tiers by upstream model name** (`aggregate_router_tiers.py`), and the labels
  were wrong for the current map (deepseek = DEFAULT, grok = MEDIUM, so complex traffic counted as
  medium). The tier must come from the routing decision, not the model.
- **Salvageable:** 38 labelled prompts (`gepa-pilot/router/prompts.py`, four tiers), the 48-row
  `pa8-tuning` set (contaminated; smoke only) and the 15 utterances, 101 rows in all, usable as
  smoke fixtures with provenance, never as the decision set.
- **Axle has no evaluation of any kind today**; the only quality datapoint behind a model choice is
  a 4-of-4 replay of one captured tool-call request (`llm-proxy.yaml`, `gemini-3-flash` entry).

## 3. Market research (2026 sources; older items marked)

Full notes with URLs are in Appendix B. Findings that changed this PRD are in bold.

### 3.1 Comparison

| Approach | Where it runs | Signal used | Cost / overhead | Quality risk | Observability | Fit with LiteLLM + Vertex-only v1 |
|---|---|---|---|---|---|---|
| **LiteLLM Auto Router v2** (`auto_router/complexity_router`, beta since v1.94, in the 1.102 image Axle pins) | In-proxy | Heuristic classifier (7 lexical/structural signals: token count, code presence, reasoning markers, technical terms, simple indicators, multi-step patterns, question complexity) over the newest human ask only (the 3-prior-turn context window applies to the LLM classifier, P0 finding); optional keyword rules; optional LLM, `heuristic_first`, `hybrid` or custom classifier | ~0 USD, sub-ms (heuristic); `x-litellm-classifier-cost` when an LLM classifier is used | Medium: coarse tiers (public benchmark 74.5% cheaper at 87.3% quality; 40.4% cheaper at 97.1% with a Haiku/Sonnet/Opus ladder) | Per-decision `cause=` log, `x-litellm-model-id` / `model_group` vs `model` in SpendLogs, built-in "Auto-Router Usage" savings tab, `/auto_router/test_routing` dry-run | **Best fit.** Native, has a Gemini preset, session affinity and context-window escalation. Beta: config keys documented as unstable, so pin the image (already done) |
| LiteLLM Auto Router with LLM classifier | In-proxy + one Vertex call | Flash-Lite asked for the tier | +200 to 800 ms, ~0.0001 to 0.0006 USD per request | Lower misroute rate | Same, plus classifier cost | v2 option for low-confidence turns only; latency on every turn is not acceptable for chat |
| Custom `async_pre_call_hook` model rewrite | In-proxy plugin | Anything in the request or key metadata (tenant, persona, tool presence, session pin) | ms | Depends on rules | Rewritten model visible as `model_group` vs `model_id` | **Very good as the wrapper**: tenant posture, tool-safety constraint, tags, holdback arm |
| Tag routing + key default tags | In-proxy | Static tenant / plan tags | 0 | Low | `request_tags` | Good for per-tenant tier caps; not per-request complexity |
| Embedding / semantic router (aurelio semantic-router; LiteLLM v1 auto-router, **deprecated**) | In-proxy | Intent similarity to utterance lists | Embedding call per turn | Medium to high for *difficulty* (intent is not difficulty; this is what the legacy hub ran) | Route name | Marginal; do not port |
| Small trained classifier (NVIDIA DeBERTa task+complexity, ModernBERT, Switchcraft-style DistilBERT) | Sidecar CPU/GPU | Learned task and complexity from own traffic | 5 to 20 ms plus infra | Low once trained on labelled traffic | Custom | v2 candidate once shadow data exists |
| Cascade (cheap first, verify, escalate) (FrugalGPT 2023; Cluster-Route-Escalate 2026) | App or proxy | Output confidence / verifier | +1 full round trip on escalations plus verifier | Low quality risk, high latency variance; **ICLR 2026 result: static routing beats cascading when users re-ask**; adversarially forceable escalation | Fallback counters | Poor for interactive agents; keep escalation for hard failures only |
| Vertex AI Model Optimizer (`model-optimizer-exp-04-09`) | Google-side | Google router | Unknown | Unknown | None visible in LiteLLM | **Not available**: experimental/allowlist in 2025, reference page removed, no 2026 GA note |
| External routers (Not Diamond 0.05 USD/1M + 100 to 150 ms; Martian; OpenRouter `openrouter/auto` 5.5% fee, task-type + community spend since 2026-08; Requesty 5%; Portkey rule-based) | SaaS hop | Learned, cross-provider | Fees plus latency | Medium | Vendor dashboards | Poor: egress, non-Vertex models, data-residency and per-tenant budget complications |
| Azure Foundry Model Router (comparator only) | Azure | Trained LM router, Balanced/Cost/Quality modes, session affinity | Router bills input tokens | Bands of 1 to 6% quality | Chosen model inspectable | Not applicable, but the mode design (quality band per tenant) is the right product shape |

### 3.2 Price ladder (per 1M tokens, list; Vertex mirrors the Gemini API schedule; verify on the Vertex page before publishing)

| Tier candidate | Input | Output | Cache read | Notes |
|---|---|---|---|---|
| Gemini 2.5 Flash-Lite | 0.10 | 0.40 | 0.01 | Cheapest; **not tool-safe** through LiteLLM (Model Ops finding) |
| Gemini 3.5 Flash-Lite | 0.30 | 2.50 | n/a | Tool safety to verify |
| Gemini 2.5 Flash / 2.5 Pro | 0.30 / 1.25 | 2.50 / 10.00 | 0.03 / 0.125 | **Retire 2026-10-16**; not tool-safe through LiteLLM |
| Gemini 3 Flash (preview) | 0.50 | 3.00 | n/a | Today's `default`; tool-safe (verified 2026-09-21) |
| Gemini 3.6 / 3.7 / 3.8 Flash | 0.75 (1.50 from 2027-01-01) | 3.75 (7.50) | 0.075 | Output price doubles in January |
| Gemini 3.1 Pro (preview) | 2.00 (4.00 over 200K) | 12.00 (18.00) | 0.20 | `complex` candidate; already wired on the legacy fleet |
| For comparison: Claude Haiku 4.5 / Sonnet 5 / Opus 5 | 1 / 2 / 5 | 5 / 10 / 25 | 0.10 / 0.20 / 0.50 | Not in v1 (Vertex-only) |
| For comparison: gpt-5.6-luna / terra / sol | 0.20 / 2 / 4 | 1.20 / 12 / 20 | 0.02 / 0.20 / 0.40 | Not in v1 |

**The Gemini ladder is compressed**: about 7x input and 5x output between Flash-Lite and Pro, so
routing savings against an all-Pro counterfactual land in the 30 to 50% range, not the 85% that
RouteLLM reported on MT-Bench (a 2024 single-turn chat result, 45% on MMLU, 35% on GSM8K; the
repo has been dormant since 2024-08).

### 3.3 Published numbers and their caveats

- **LiteLLM production case (2026-08-10):** 272,876 requests, 7.08B tokens, 51.1% (12,249 USD)
  saved versus re-pricing every request at the top tier; **no quality metric reported**; list
  prices, not invoices. LiteLLM's own benchmarks: 40.4% cheaper at 97.1% of frontier pass rate;
  agentic Terminal-Bench subset: same solve rate at 27% lower cost with an LLM classifier, heuristic
  66.7% vs 76.2% solve at 45% lower cost.
- **Multi-turn:** LiteLLM's context study found tier agreement on referential follow-ups of **14%
  when classifying the bare last message**, 47% with one prior turn, 78% with two. The legacy hub
  classified the bare last message.
- **Agentic traffic:** Switchcraft (Microsoft, 2026-05) routed five function-calling benchmarks
  with a DistilBERT router at 84% lower cost and accuracy at or above the best single model, and
  found larger models do not consistently win on tool use; vLLM Session-Aware Agentic Routing
  (2026-06) showed per-turn routing lets "a tool result go to a model that did not make the tool
  call" and eliminated 3,836 unsafe switches with hard locks around tool loops; SWE-Router
  (2026-06) found task text alone hits a Bayes-error floor and partial trajectories route better.
- **Measurement practice (2026):** shadow mode first (1 to 2 weeks, log would-have-routed tier),
  then a 5 to 10% canary, then a 95/5 holdout per task type; report cost per resolved task with
  tool-call failure, re-ask and thumbs-down rates as gates; realized savings run 10 to 20 points
  below the theoretical number once retries, escalations and shadow traffic are counted; never
  quote an all-top-tier baseline when tenants were actually on the mid tier.

### 3.4 What this means for Axle

1. Do not rebuild a router: enable LiteLLM's native complexity router and wrap it.
2. Route per session and tool loop, not per message; enable session affinity and lock during
   pending tool calls.
3. Prefer pre-routing plus escalation on hard failure over cheap-first cascades.
4. Build the tier map on Gemini 3.x (2.5 Pro and Flash retire 2026-10-16; Flash output price
   doubles 2027-01-01) and parameterize prices in the counterfactual.
5. Instrument the counterfactual and the holdout before going live, and show both numbers.

## 4. Target design for Axle

### 4.1 Principles

1. **Routing lives in LiteLLM**, the single control point that already holds per-tenant keys,
   allowlists, budgets and the spend ledger. Gateways and packs keep pointing at aliases.
2. **The router classifies the turn, not the text.** Inputs are the whole request: tool
   definitions present, number of messages, prompt tokens, last-message length and shape,
   whether the last message is a tool result, the persona's lane, and the tenant's posture.
3. **Tool safety is a hard constraint, not a score.** A tier receiving tool-bearing turns may only
   contain models with a verified `bw_tool_safe: true` (Section 7).
4. **Every request carries `tenant`, `persona`, `project` (from the Planka card when there is one)
   and the `route` decision** as LiteLLM tags / `end_user`, or the feature does not ship.
   Savings that cannot be attributed are not savings.
5. **Shadow before live.** The classifier logs what it would do, and the counterfactual price,
   before it changes a single route.
6. **Configuration is a fleet-repo PR**, reviewed by Model Ops, rendered by Argo. No live
   ConfigMap edits, no UI apply path in v1.

### 4.2 Model groups and how a model gets into one

The router routes to **tier aliases**, never to a model name. Which model sits behind an alias is
decided by the evaluation and selection process in Section 6 and changed only by a fleet PR
carrying an evidence packet. v0.1 proposed a Vertex-only ladder; with the multi-provider catalog
live (Section 1), the ladder is a candidate list, not a decision.

| Group | Alias | Bootstrap model (shadow phase, P1) | Candidate pool for the first bake-off (Section 6.2) | Notes |
|---|---|---|---|---|
| `simple` | `simple` | `gemini-3-flash` (same as `medium`: no downgrade until a cheaper model clears the tool-safety replay and the bake-off) | `gemini-2.5-flash-lite` (tool-free turns only, retires 2026-10-16), `gemini-3-flash`, `deepseek-v4-pro`, `gpt-5.6-luna`, `kimi-k2.6`, `gpt-oss-120b`, a 3.x Flash-Lite when it reaches the catalog | The only tier that lowers today's spoke bill directly |
| `medium` | `medium` (and `default`) | `gemini-3-flash` (today's `default`, tool-safe 4/4 on 2026-09-21) | `gemini-3-flash`, `deepseek-v4-pro`, `glm-5.2`, `grok-4.5`, `gpt-5.6-terra`, `kimi-k3-low` | Every pack and chart keeps pointing at `default`, so shipping the router changes no persona config |
| `complex` | `complex` | `grok-4.5` (the hub's current primary; must pass the tool-safety replay before it takes routed tool turns) | `grok-4.5`, `claude-opus-5-med`, `claude-opus-5-high`, `gpt-5.6-sol`, `gpt-6-astra`, `kimi-k3-high`, `claude-fable-5`, a Gemini 3.x Pro when added to the catalog | The tier that justifies the router; `REASONING` from the classifier maps here (no fourth rung in v1) |
| `reviewer` | `reviewer` | `gemini-2.5-pro` | decided by the same process, deadline **2026-10-16** (retirement) | Not routed |
| `text-embedding-005` | unchanged | unchanged | n/a | Not routed |

Hard constraints on membership, checked before any quality comparison: `bw_tool_safe: true` from
the captured-request replay for any tier that receives tool-bearing turns; provider terms and
regions allowed by every tenant profile the tier serves (regulated profile restricts the pool);
`max_input_tokens` at least 200k; a working provider account (a model whose provider is out of
credits, as xAI was on 2026-09-22, is disqualified until the account is fixed, because LiteLLM's
silent fallback would otherwise route the tier to a model nobody evaluated). `gemini-2.5-flash`
and `gemini-2.5-pro` stay in the catalog until retirement flagged `bw_tool_safe: false`. Every
tenant key allowlist gains the three tier aliases in the same fleet PR that enables routing.

### 4.3 Classifier: use LiteLLM's native complexity router, wrapped

| Option | How | Cost / latency | Quality risk | Decision |
|---|---|---|---|---|
| **A. LiteLLM Auto Router v2, heuristic classifier** (`auto_router/complexity_router`; keys verified against the 1.102 docs on 2026-09-23: `classifier_type: heuristic`, `classification_mode: user_turn` (classify on new human turns only; default `every_request`), `classifier_context_window_size: 3`, `session_affinity: true` (default false; `session_affinity_ttl_seconds: 3600`), `enable_context_window_escalation: true` (default), `reminder_markers` (strips `<system-reminder>` blocks before scoring, default on), `keyword_tier_rules`, tunables `tier_boundaries` / `dimension_weights` / `token_thresholds`, required sibling `complexity_router_default_model`) | Native in the 1.102 image; tiers `SIMPLE/MEDIUM/COMPLEX/REASONING` map to the groups above (`REASONING` -> `complex`); `POST /auto_router/test_routing` classifies without dispatching; every decision logs a `cause=` line (`complexity_scorer`, `literal_keyword_match`, `session_affinity_pin`, ...) with `tier=`, `score=`, `signals=[]`; spend rows carry `routing_decision` (`routed_model`, `cause`, `tier`, `classifier_cost`) and the daily rollup has `autorouter_savings_spend` | ~0 USD, sub-ms | Coarse but benchmarked (Section 3.3); seven lexical/structural signals over the newest ask only. **P0 finding (2026-09-23, pinned image):** the heuristic does not read prior turns (`classifier_context_window_size` is an LLM-classifier setting), a bare follow-up such as "ok, and the second one?" lands on `simple`, and with default boundaries the scorer under-routes: on the 86 legacy smoke rows it never over-escalated and under-routed 57% (every gold-`medium` row went to `simple`). Session affinity carries the first ask's tier across follow-ups; the under-routing bias is what the E2 fixtures and the `heuristic_first` arm (Section 6.3) exist to measure. **No dry-run flag on live requests**, so the Axle hook provides shadow tagging (Section 4.4); the image does ship a native **shadow-eval job** (Section 5.4) | **v1 (Casey, 2026-09-23).** Nothing to build for the classifier itself; Model Ops owns the config in `llm-proxy.yaml` and changes it only with fixture results attached (Section 6.3). Beta: config keys may change between LiteLLM releases, so the image stays digest-pinned and an upgrade re-runs the fixture set. |
| **B. Axle wrapper hook** (`async_pre_call_hook` + post-call hooks) | ~200 lines of Python mounted from a ConfigMap: tenant posture and opt-out, persona lane overrides, **tool-safety constraint** (never let a `has_tools` turn reach a tier whose model is not `bw_tool_safe`), holdback arm, tags, counterfactual price | ms | n/a (policy, not prediction) | **v1, mandatory.** This is where Axle's requirements live; the native router does not know about tenants, tool safety or holdbacks. |
| C. LLM classifier (`classifier_type: llm`, Flash-Lite, `classifier_fallback: heuristic`) | One extra Vertex call | +200 to 800 ms, ~0.0001 to 0.0006 USD per turn | Better on intent; latency on every turn | v2, and only for turns the heuristic marks low-confidence, gated on shadow data showing heuristic misroutes above 15% of a labelled sample. |
| D. Embedding / utterance routing (legacy design, LiteLLM v1 auto-router, deprecated upstream) | Embedding per turn | ms plus embedding cost | The legacy failure mode | Not ported. |
| E. Own trained small classifier | Sidecar | Learned from Axle traffic | Low once trained | Re-evaluate after 60 days of shadow and holdout data. |

If the beta router proves unstable in 1.102 (config-key changes are documented as possible), the
wrapper hook already holds every Axle rule and can carry a deterministic fallback classifier
(tool presence, message count, prompt tokens, last-message length, code fences, analysis
keywords) without changing anything outside the proxy.

### 4.4 Where it runs in LiteLLM

- `model_list` gains `simple`, `medium`, `complex` and one router entry `auto`
  (`auto_router/complexity_router` with `complexity_router_config.tiers`). `default` becomes a
  `model_group_alias` of `auto` in **live** mode and of `medium` in **shadow** and **off** modes,
  so the switch is a values change rendered by Argo.
- The Axle hook runs `async_pre_call_hook` before the router: it reads key metadata
  (`tenant`, `posture`, `routing`), request tags from the gateway plugin (`persona`, `project`,
  `purpose`, `surface`), computes `has_tools` / `last_is_tool_result`, applies opt-out and lane
  overrides by rewriting `model`, assigns the holdback arm by hashing `session_id`, and appends
  `route_*` tags. In shadow mode it also runs the classifier through the dry-run path and tags
  the would-be tier without rewriting `model`.
- `async_post_call_success_hook` prices the counterfactual from `usage` and the `complex` and
  `medium` groups' `model_info`, and sets `x-axle-route`, `x-axle-route-model`, `x-axle-cf-spend`
  headers (LiteLLM's own `x-litellm-model-id`, `x-litellm-response-cost` remain).
- Fallbacks: `router_settings.fallbacks` (`simple -> medium`, `complex -> medium`),
  `context_window_fallbacks`, `enable_pre_call_checks: true`. No new service, no external call,
  everything in `bootstrap/values/llm-proxy.yaml` plus one ConfigMap for the hook.
- **Where the hook code lives (ADR-005: fleet knows no code).** The module is `axle`
  `services/llm-proxy-hooks/axle_router.py` with unit tests; the `axle-hub` chart renders it into
  ConfigMap `llm-proxy-hooks` (`.Files.Get`) the same way it already owns the proxy's service
  account and secrets. The fleet values only mount it: litellm-helm 1.102.0 exposes `volumes` and
  `volumeMounts`, plus `envVars.PYTHONPATH=/etc/litellm/hooks` and
  `litellm_settings.callbacks: [axle_router.instance]`. A hook change is therefore an axle PR
  (code, tests, chart test) followed by a fleet pin bump, never a live ConfigMap edit.
- **Shadow tagging is the hook's job**, since the native router has no dry-run flag on a live
  request: in `shadow` the hook classifies in-process with the same heuristic scorer (or calls
  `/auto_router/test_routing`, which accepts `messages`, `tools` and `system` and returns the
  `routing_decision` record) and writes the would-be tier as tags on 100% of traffic at no cost.
  The image's native shadow-eval job (5.4) is the complement: it duplicates a sampled slice through
  the router and judges quality blind, at the cost of the shadow arm and the judge.
- **Defaults the fleet values must set explicitly (P0 finding).** `max_tokens_from_tier_model`
  defaults to true and rewrites the caller's `max_tokens` to the tier model's output ceiling
  (OpenClaw sends 16,384; `gemini-3-flash` declares 65,536): set **false** so pack-owned limits
  stand (PRD 17). `route_housekeeping_to_cheapest_tier` (true) matches coding-agent title
  sentinels only and is harmless; OpenClaw's compaction and title calls are tagged by `purpose`
  instead. `escalation_keywords` defaults to `LITELLM ESCALATE` (a user can force one tier up by
  typing it); keep it and document it. `session_affinity`, `classification_mode: user_turn` and
  `stall_escalation_enabled` are mutually exclusive; v1 uses the first two. `deployment_affinity`
  (true) keeps provider prompt caches warm and stays on.

### 4.5 Escalation, not cascading

- **Route once, per session.** `session_affinity` pins the first-turn tier for the tool loop;
  the hook hard-locks the model while tool calls are pending (a tool result never goes to a model
  that did not make the call) and allows re-routing only at a new human message or after idle.
- **Escalate on hard failure only:** empty completion (`finish_reason=stop`, zero output tokens),
  `MALFORMED_FUNCTION_CALL` or schema-invalid tool call, provider 4xx/5xx, context overflow.
  One retry, one tier up (`simple -> medium -> complex`), tagged `route_escalated:true` with the
  reason. No confidence-based cascade in v1: it doubles latency on the turns users care about and
  the 2026 evidence says static routing wins when users simply re-ask.
- **Escalation-rate alarm** at 40% of requests per tenant per day (routing is misconfigured or a
  tier model is broken); above 60% the hook flips that tenant to `medium` until Model Ops looks.

### 4.6 Per-persona and per-tenant overrides

- **Packs:** `modelMatrix.lanes` already exists in the pack schema. A persona's `model.primary`
  may name a tier alias (`litellm/complex` for a reviewer or planner persona, `litellm/simple`
  for a digest persona) or keep `litellm/default` to be routed. Lanes `plan` and `review` default to
  `litellm/complex` in the department pack template; `budget` to `litellm/medium`.
- **Tenant posture** in `spokes/<slug>/values.yaml` (`llm.routing: off | auto | economy |
  performance`). This is the Axle form of the legacy "budget and performance versions of the
  auto-router". Two facts about LiteLLM v2 shape it: the classifier thresholds
  (`complexity_router_config`) belong to one router entry, so they are fleet-wide per alias and
  cannot vary per virtual key; a key does carry an alias map (requested name to model group, the
  way `reviewer` is wired today) and metadata the hook reads on every request, including `spend`
  and `max_budget`. Posture is therefore built from two levers, never from per-spoke thresholds:

  | Posture | What it does | Lever | Ships |
  |---|---|---|---|
  | `off` | Everything to `medium` (today's behaviour); the per-tenant kill switch | key alias `default -> medium` | v1 (P1) |
  | `auto` | Full routing across the three tiers | key alias `default -> auto` | v1 (P2) |
  | `economy` | Never above `medium`; low-confidence turns fall to `simple` when tool-safe | fleet-wide preset `auto-economy` (own tier boundaries and default model) plus a hook ceiling at `medium` | **Phase 2**, gated (below) |
  | `performance` | Never below `medium`; low-confidence turns go to `complex` | fleet-wide preset `auto-performance` plus a hook floor at `medium` | **Phase 2**, gated (below) |

  **Budget clamp (v1, with `auto`).** Independently of posture, when a tenant key's spend reaches
  the 80% soft alert the hook lowers that tenant's ceiling to `medium` until the budget resets
  (guardrail 5, Section 7). The hook reads spend and cap from the key on the request, so this costs
  no call and no config change. This replaces the legacy `budget_policy.decide` design, which was
  never built, and it is the piece that protects a budget automatically.

  **Why the presets are phase 2.** Each preset is a distinct threshold set, so each needs its own
  E2 confusion matrix (Section 6.3) and enough labelled turns to trust it. Nobody used the legacy
  postures and Auto carried under 1% of traffic, so there is no evidence yet that two more presets
  earn their keep. Gate: shadow data shows tier mixes differing enough between tenant classes to
  want different defaults, or a tenant asks for a posture with a budget reason. Until then a
  tenant that wants cheaper routing gets the clamp; one that wants stronger routing pins `complex`
  on specific lanes through its pack (above). Postures are quality bands, not different tier maps
  (the legacy lesson and the Azure Model Router shape), and a spoke picks from evaluated presets
  rather than tuning thresholds freehand. Visible read-only to the spoke admin in Pulse (PRD 16).
- **Project:** when a turn belongs to a Planka card (the spoke project workflow PRD), the gateway
  plugin tags `project:<card-id>`; the router does not use it, the dashboards do.

## 5. Quantifying savings

### 5.1 Shadow pricing per request

For every routed request record the tier chosen, the actual spend LiteLLM computed, and the
**counterfactual** spend: the same `prompt_tokens`, `completion_tokens` and cached tokens priced at
the `complex` group's `model_info` rates.

`savings = sum(cf_spend_usd - spend)` over any slice (tenant, persona, tier, day). LiteLLM's own
"Auto-Router Usage" tab computes the same all-top-tier counterfactual (including classifier
cost) and is the cross-check; the Pulse dataset exists because tenants, personas, projects and the
`medium` baseline are Axle concepts LiteLLM does not know.

**Expected range** given the compressed Gemini ladder and the 2026 evidence: 30 to 50% theoretical
against all-`complex`, realized 10 to 20 points lower after escalations and holdback; direct
saving against today's all-`medium` bill only from tool-free turns (a few percent) unless a 3.x
Flash-Lite proves tool-safe.

Caveats stated on the dashboard: (1) output length differs by model, so the counterfactual is an
estimate, not a re-run; (2) the counterfactual is against *all-complex*, which is not today's bill;
the second number shown is **spend vs the `medium`-only baseline** (what Axle pays today), which
is negative when the router escalates and positive on tool-free turns; (3) cached-token pricing
follows the provider's cache discount for the counterfactual model.

### 5.2 LiteLLM spend-log fields needed

Already present in `LiteLLM_SpendLogs`: `request_id`, `startTime`, `model`, `model_group`,
`custom_llm_provider`, `api_key` (hash), `metadata.user_api_key_alias` (= `tenant-<slug>`),
`end_user`, `request_tags`, `spend`, `prompt_tokens`, `completion_tokens`, `total_tokens`,
`cache_hit`, `session_id`.

To be populated by the gateway plugin and the router hook (all as `request_tags`, so no schema
change): `tenant:<slug>` (exists), `persona:<id>`, `project:<card>`, `surface:<mm|pulse|cron>`,
`purpose:<chat|compaction|memory|digest>`, `route:<tier>`, `router:<version>`,
`route_conf:<high|low>`, `route_reason:<code>`, `route_escalated:<bool>`, `cf_tier:complex`,
`cf_spend_usd:<float>`. `end_user` returns to the legacy doctrine (`mm:<id>` for human turns,
`agent:cron:<job>` / `agent:heartbeat` for autonomous ones); the persona is a tag, not the
`end_user`, so human-owner budgets and persona attribution both work.

### 5.3 Pulse `model-routing` dataset and hub dashboard

An hourly exporter (same pattern as the legacy `export_costs.py`, running in `platform` against
`axle-pg` read-only) publishes `pulse.dataset.v1` parquet datasets to each tenant's datasets bucket
(tenant slice) and to the hub's:

`model-routing` columns: `date`, `slug`, `persona`, `project`, `surface`, `purpose`, `tier`,
`model`, `router_version`, `requests`, `prompt_tokens`, `completion_tokens`, `cache_read_tokens`,
`spend_usd`, `cf_spend_usd`, `savings_usd`, `baseline_medium_spend_usd`, `escalations`,
`low_confidence`, `empty_responses`, `tool_call_failures`, `reasks`.

Hub dashboard **Model Routing** (section `models`): KPI row (savings vs all-complex, delta vs
medium baseline, share of requests routed, escalation rate); savings by tenant, by persona, by tier
over time; tier mix; quality panel (empty-response rate, tool-call failure rate, re-ask rate per
tier, side by side with the holdback arm); a "routing config" table rendered from the fleet repo so
the board never disagrees with what is live. Tenant Pulse gets the same board filtered to its slug.

### 5.4 Measuring quality impact

- **Shadow phase** (no routing): the hook decides and tags; dashboards show *would-be* tier mix
  and *would-be* savings. Zero user-facing risk. Exit when tier mix is stable for 7 days and
  `complex` share is between 15% and 40%.
- **Native shadow eval** (P0 finding; `POST /auto_router/shadow_eval/start`, needs the proxy
  database, which Axle has): a *forward* job samples a percentage of a target key's traffic that
  the router did not serve, duplicates it through the router, and a blind judge (default
  `anthropic/claude-sonnet-5`; Axle pins the judge per Section 6.1) compares the two responses.
  Results are stratified by tier, by the model that served the real arm and by router; up to four
  router arms can be judged head-to-head on identical traffic, which is how the heuristic and
  `heuristic_first` configurations are compared (6.3). Each target has its own USD budget for the
  shadow and judge calls; shadow responses are never served. A *reverse* job later asks whether a
  key already on the router still gains against a baseline model. This answers "would the router
  have answered as well" before any user sees a routed response; it does not replace the holdback,
  which measures what users do (re-ask, tool failures, latency) once routed.
- **Holdback A/B** (live): per session, hash `session_id` into 90% routed / 10% holdback; the
  holdback arm runs `medium` for everything (today's behaviour) and is tagged `arm:holdback`. Compare
  per arm: re-ask rate (a human message within 10 minutes of the previous reply on the same
  session, proxy for "that answer was not good enough"), empty-response and tool-call-failure rate,
  turns-to-completion for tool loops, latency p50/p95, spend. Human thumbs from Threads/Chat when
  available. A tier is allowed to stay live while its arm's re-ask and failure rates are within 2
  points of the holdback's.
- **Labelled sample:** weekly, Model Ops labels 50 routed turns (decision only; content viewed in
  the tenant's own tools, never exported) to estimate classifier accuracy and feed option C's
  go/no-go (Section 6.3).

## 6. Evaluation and model selection process

The legacy process failed for three reasons that Section 2.4 documents: it conflated "is the tier
assignment right" with "is the right model behind the tier", it ranked on cost or on quality but
never on both, and its results were files nobody owned. This section defines the replacement. It
is the process for bucket 1 (chat routing); the PM/orchestrator and coding-lane buckets get their
own later, on the same packet schema.

### 6.1 Principles

1. **Two questions, two evaluations.** E1 decides which model sits behind each tier alias. E2
   decides whether the classifier assigns the right tier. E3 (production gates) decides whether
   the combination may stay live. A change to one never silently re-decides another.
2. **HOLD is the default.** The incumbent stays unless a challenger clears the gate in 6.2 with an
   evidence packet. This is already Model Ops' rule ("never recommend a cheaper model without a
   task-quality signal", `hub/skills/model-perf-audit`).
3. **Quality per dollar above a floor.** Every ranking uses a hard quality floor first and
   quality-per-dollar second. Cost-only decisions (the 2026-08-19 medium swap) are not allowed.
4. **Gates, not scores, for tool safety and provider health.** A model that fails the tool-call
   replay or whose provider account is not serving (xAI, 2026-09-22) is out of the pool, whatever
   its quality.
5. **Measured on the Axle proxy.** Every evaluation call goes through `llm-proxy` on a dedicated
   virtual key (`eval-<run-id>`, budget-capped), so tokens and spend come from `LiteLLM_SpendLogs`,
   not from a hand-maintained price table (the legacy table priced `gpt-6-astra` at 0.0).
6. **Evaluations write PRs, never pins.** The output of a run is a packet plus a fleet PR; the
   proxy config in `your-org-fleet` is the only source of truth for the tier map.
7. **No contamination.** Labelled turns are split by week: the older half tunes, the newer half
   decides. Seed phrases and the 101 legacy rows are smoke fixtures and never count toward a gate.
8. **Judge hygiene.** The judge model and version are recorded in every packet and calibrated
   against 20 human-labelled pairs; a judge change re-runs the calibration before any comparison.

### 6.2 E1: tier model bake-off (which model behind each alias)

**Candidate pool.** Every allowlisted catalog model that passes the Section 4.2 hard constraints for
the tier (tool safety where the tier takes tool turns, provider terms for every tenant profile the
tier serves, context at least 200k, provider account serving). The pool is listed in the packet.

**Evaluation set per tier** (`tier-eval.v1`, Appendix A.7): items carry the tier, the redacted
messages, `has_tools` and tool definitions when present, optional deterministic checks (format,
JSON shape, tool-call schema) and an optional reference answer. Sources, in order of preference:

| Source | Use | Volume |
|---|---|---|
| Labelled production turns from the sampled, redacted capture (6.4) | The decision set once available | 50 per week, all tiers |
| Tier-representative prompts drafted by Model Ops against the tier definitions and human-reviewed | Bootstrap for the first bake-off | 60 per tier |
| Captured tool-bearing gateway requests (the 2026-09-21 capture and successors) | Tool-safety replay and tool-call validity | at least 3 requests, 3 repeats each |
| Legacy rows (38 `gepa-pilot/router/prompts.py`, 48 `pa8-tuning`, 15 `modeleval` utterances) | Smoke fixtures with provenance only | 101 |

**Minimum for a decision:** 60 items per tier, 2 seeds per model. With pairwise win-rates that is a
95% interval of roughly plus or minus 12 points, which is why the gate below asks for margins
outside that band.

**Metrics per model per tier**, all from the same run:

- *Quality:* blind pairwise judgement against the tier incumbent, positions swapped, ties count
  0.5; deterministic checks override the judge where they exist. Reported as win-rate.
- *Tool-call validity* on `has_tools` items (well-formed calls, correct schema, no empty body).
- *Empty-response rate* (zero completion tokens with `finish_reason=stop`), which the Gemini 2.5
  finding showed can hide as a cheap success.
- *Latency* p50 and p95 from the proxy.
- *Cost per 1,000 items* from `LiteLLM_SpendLogs` for the run's key, with cached tokens.

**Selection gate.** The incumbent is replaced only when a challenger meets the floor and one of
the two winning conditions:

| | Rule |
|---|---|
| Floor (all must hold) | tool-call validity at least 99% where the tier takes tool turns; empty-response rate 0; p95 latency at most 2x the incumbent; win-rate at least 45% (not worse than the incumbent within noise) |
| Win on quality | win-rate at least 60% at cost at most 1.25x the incumbent |
| Win on cost | cost at most 0.7x the incumbent at win-rate at least 45% |
| Otherwise | HOLD, with the packet published |

Two tier-shape checks run in the same packet, making the legacy flaw explicit: the `complex` model
must beat the `medium` model on the complex set by at least 10 points, or the packet recommends
collapsing to two tiers; the `simple` model must cost at most 0.6x `medium` and reach at least 45%
against it on the simple set, or `simple` stays equal to `medium`.

**Output.** An evidence packet (`model-eval.v1`, Appendix A.6) stored in `axle-pg`
(`model_eval_runs`) and published as the hub dataset `model-eval`; a fleet PR changing only the tier
alias entries in `bootstrap/values/llm-proxy.yaml` (and the `reviewer` alias when in scope) with
the packet id in its description; review by the reviewer seat; merge by a human (hub path).

**Triggers.** A run is opened by: a catalog change (fleet CI on an `llm-proxy.yaml` diff that adds
or removes a model opens a card for the tiers whose pool changed); a provider price change or
retirement notice (Model Ops watch; the first is Gemini 2.5 on 2026-10-16); a quarterly cadence; a
production gate breach (6.5). A weekly cron only checks drift between the latest packet and the
live `/model/info`; there are no weekly re-runs and nothing rewrites results.

### 6.3 E2: classifier evaluation and tuning (is the tier assignment right)

**Fixture set** (`router-fixture.v1`, Appendix A.7): redacted messages, `has_tools`, the gold tier,
source and week. Gold labels come from the weekly labelling in 6.4; 10% are double-labelled and
the agreement rate is recorded with the set.

**Runner.** `tools/modeleval/modeleval/router_fixtures.py` (`python -m modeleval.router_fixtures`) sends each fixture to
`POST /auto_router/test_routing` on the target proxy (canary first) and records `tier`, `cause`,
`score` and `signals`. The same runner classifies in-process with the heuristic scorer for CI and
for local work without a cluster.

**Metrics.** Confusion matrix; per-tier precision and recall; macro-F1; over-escalation rate
(predicted above gold: costs money); under-routing rate (predicted below gold: costs quality, and
weighted as the primary error); session-affinity correctness on multi-turn fixtures; a check that
`<system-reminder>` blocks are stripped before scoring.

**Acceptance.** Shadow exit requires macro-F1 at least 0.80 and under-routing of gold-`complex` at
most 10% on the newest four weeks of fixtures. Live requires stability: F1 within 5 points week
over week.

**Tuning.** `tier_boundaries`, `dimension_weights`, `token_thresholds`, `keyword_tier_rules` and
`classifier_context_window_size` change only by fleet PR, and the PR description carries the
before-and-after confusion matrices from the runner on the deciding half. A PR tuned on the
deciding half is rejected; this is the `pa8-tuning` lesson written down.

**Classifier arms compared in P1.** The E2 fixtures and the native shadow eval both run at least
two router configurations side by side: `auto` (heuristic) and `auto-hf` (`classifier_type:
heuristic_first` with `heuristic_first_max_tier: SIMPLE` and a Flash-class `classifier_llm_config`,
so the local scorer may only decide `simple` on evidence and everything else is classified by the
LLM). The P0 spike's under-routing result makes this arm the likely winner for agent traffic; the
fixtures decide, and the packet records added latency and classifier cost per turn.

**LLM classifier go/no-go** (Section 4.3 option C). If the heuristic misroute rate on the labelled
sample exceeds 15% for three consecutive weeks, trial `classifier_type: llm` with a Flash-class
classifier on canary, scored with the same fixtures plus added latency. Adopt only if macro-F1
gains at least 8 points and p50 latency grows by at most 300 ms.

### 6.4 The labelled sample both evaluations depend on

Axle stores no prompt content (PRD 16), and the legacy platform never sampled any, which is why
its classifier could never be measured on real traffic. The fix is a sampled, redacted capture:

- The gateway plugin marks 1 to 2% of human turns on opted-in tenants with a `capture:sample`
  tag. The proxy hook writes those requests' messages through the existing redaction module (PII,
  secrets, e-mail addresses removed; tool results truncated) to `router_samples` in `axle-pg`
  with the tenant slug, `has_tools`, the routing decision and a 30-day TTL. No response body is
  stored.
- Opt-in is a tenant values flag (`llm.routing.sampleCapture: true`), default on for the hub,
  `canary` and Brightwire, default off elsewhere, never on the regulated profile. Casey decides the
  default for customer spokes (Section 9).
- Labelling happens on the hub: a weekly card on the `Model routing` board in P1, a hub Pulse page
  in P2. The label is the decision only; content never leaves the hub.
- Target volume: 50 labelled turns per week; 200 before shadow exit; 600 before the first
  classifier tuning PR.

### 6.5 E3: production gates

Production is the final evaluation. The gates below unify Sections 5.4 and 8 with 6.2 and 6.3:

| Gate | Requirement |
|---|---|
| Shadow exit (per tenant class) | would-be `complex` share between 15% and 40%; macro-F1 at least 0.80 on at least 200 labelled turns; a forward shadow-eval job on the `canary` key (7 days, at least 10% sampled, budget-capped) with overall shadow win rate at least 45% and no tier slice below 40% |
| Live, per tenant, 14 days versus the holdback arm | re-ask rate and tool-call failure rate within 2 points; empty-response rate 0; escalation rate between 15% and 40%; p95 latency at most 20% higher; spend versus the `medium` baseline reported, not gated |
| Posture preset (phase 2, `auto-economy` / `auto-performance`) | the preset's own E2 fixture run (Section 6.3 acceptance) before any tenant is moved to it; the moved tenant re-enters the 14-day live gate |
| Breach | the tenant flips to `medium` (Section 4.5 alarm) and an E1 run is opened for the offending tier |

### 6.6 Roles and cadence

| Step | Owner | Where |
|---|---|---|
| Run bake-offs and fixture sets | Miguel (model-ops persona) through a runner brief on `tools/modeleval` | card on the hub `Model routing` board |
| Label 50 turns a week; 10% spot check | Miguel; Gabriela spot-checks | weekly card (P1), hub Pulse page (P2) |
| Review packet and PR | Gabriela (reviewer seat) | fleet PR |
| Merge | Casey (hub path, ADR-005) | fleet PR |
| Drift check: latest packet versus live `/model/info` | weekly cron | daily digest |
| Judge pin and calibration | recorded in every packet; recalibrated against the 20 human pairs on any judge change | packet |

### 6.7 Decommissioning the legacy process

- Stop the weekly `run_auto_router_eval.py` job and the `model-matrix-review` schedule on the
  legacy hub (Casey; the schedule was not found on this box, see the plan's runbook).
- Archive `~/.openclaw/workspace/gepa-pilot/modeleval` (243 uncommitted files) to a branch before
  the workspace is decommissioned; import the 101 legacy rows into `tools/modeleval/fixtures/legacy`
  with provenance.
- Replace the semantic `Auto`, `Auto-economy` and `Auto-performance` entries with
  `model_group_alias` entries pointing at `medium` in shadow and at `auto` when live (Appendix A.1);
  drop the `-t-` names from `router_settings.fallbacks`; routing no longer needs
  `openai/text-embedding-3-small`.
- Update the Fleet Operations Guide, `wiki/cost-management.md` and the product wiki in the same
  cycle (product-wiki requirement).

## 7. Guardrails

1. **Tool safety.** Each `model_list` entry carries `model_info.bw_tool_safe` set only after the
   captured tool-bearing request replays cleanly through LiteLLM (the 2026-09-21 procedure). The
   router never sends `has_tools` turns to a model without it; a config test in `your-org-fleet`
   CI fails the render if a tier that can receive tool turns contains an unverified model.
2. **Long context.** Turns above 60% of a tier model's `max_input_tokens` skip that tier;
   `context_window_fallbacks` cover the rest. Compaction is never routed to a reasoning model
   (legacy incident 2026-06-29).
3. **Empty-response detector.** Zero output tokens with `finish_reason=stop` is an error for
   routing purposes (escalate and tag), not a success, so the Model Ops finding can never hide as
   a "cheap successful call".
4. **Per-tenant opt-out.** `llm.routing: off` pins `medium`; regulated profile defaults to `off`
   until the tenant opts in; the reviewer and embedding aliases are never routed.
5. **Budget interplay (v1).** Budget pressure (soft alert at 80%, read by the hook from the key's `spend` and `max_budget`) lowers the tenant's tier **ceiling**
   to `medium` (never raises the floor to `simple` for tool turns); the hard stop stays LiteLLM's
   `max_budget` 429 and the Control API webhook. Routing never bypasses the key allowlist: tier
   aliases are added to every tenant key's allowlist by the same fleet PR that enables routing.
6. **Kill switch.** `router.mode: off | shadow | live` in `llm-proxy.yaml`; `off` is a config
   reload, not an image change. Escalation retries are capped at one per request and the
   escalation rate alarms above 40%.
7. **No content leaves the proxy.** The classifier reads the request in memory; only the decision
   codes are logged. No utterance lists, no embeddings of user text stored.

## 8. Rollout

| Stage | Scope | Mode | Exit gate |
|---|---|---|---|
| 0. Attribution | All spokes + hub | Plugin fix: `end_user`, `persona`, `project`, `purpose`, `surface` tags; `model-routing` exporter and board show tier mix of today's 100% `medium` traffic | `agent:unknown` < 5% of spend for 7 days; persona present on > 95% of requests |
| 1. Shadow | `canary`, then all | `router.mode: shadow`; tier aliases registered; `complex` and `simple` models replayed for tool safety; `reviewer` moved off 2.5 Pro before 2026-10-16; native shadow-eval forward job on the `canary` key with the `auto` and `auto-hf` arms | Stable would-be mix 7 days; classifier accuracy on labelled sample >= 80%; shadow-eval win rate gate (6.5) |
| 2. Canary live | `canary` spoke | `live`, 10% holdback | 14 days: re-ask and failure rates within 2 points of holdback; escalation 15 to 40%; no budget alert caused by routing |
| 3. Brightwire | client-zero spoke, posture `auto` | `live`, 10% holdback | Same gates over 14 days; Casey reviews the savings and quality panel |
| 4. Fleet | Remaining spokes with posture `off` or `auto` in `spokes/<slug>/values.yaml`; hub personas (`plan`/`review` lanes to `complex`) | `live` | Per-tenant gates; regulated stays `off` until the tenant asks |
| 5. Posture presets (phase 2, gated per 4.6) | `auto-economy` and `auto-performance` presets; tenants moved by fleet PR | `live` | Preset E2 fixtures pass; the moved tenant's 14-day gate |

Rollback at any stage is `router.mode: off` (Argo sync, no restart of gateways).

## 9. Open questions for Casey

**Resolved since v0.1**

- *Classifier (v0.1 Q8).* LiteLLM Auto Router v2, heuristic classifier, is the engine (Casey,
  2026-09-23). The LLM-classifier trial is gated by the 6.3 rule, not by appetite.
- *Complex tier model (v0.1 Q2).* No longer a single approval: the catalog is multi-provider and the
  model behind `complex` is chosen by the 6.2 bake-off from the candidate pool in 4.2. Anthropic on
  Vertex is not needed for that; Anthropic is already in the catalog through the proxy.
- *Legacy data (v0.1 Q7).* Moot: the legacy shadow datasets are empty and the legacy evaluation is
  decommissioned (6.7). Measurement starts on Axle.
- *Cadence (v0.1 Q9).* Answered by 6.2 triggers: catalog change, price or retirement event,
  quarterly, gate breach. Prices are frozen per request in the counterfactual (A.3).

**Recommended defaults (Casey, 2026-09-23: "proceed with your recommendations").** The
answers below are the working assumptions for the plan's P0 and P1 cards; Casey confirms or
overrides each on card AR00, and a docs PR records the final word.

| # | Question | Assumed answer |
|---|---|---|
| 1 | Objective and KPI tile | Raise quality where it matters at bounded cost. The hub KPI tile leads with **spend versus today's `medium` baseline** (what Axle actually pays, negative when the router escalates) and shows savings versus all-`complex` as the second number, per 5.1 |
| 2 | Reviewer | Decide the `reviewer` replacement in the first bake-off (AR14) on the complex set with a review rubric, before 2026-10-14 |
| 3 | Holdback | 10% always-`medium` holdback on `canary` and Brightwire only in v1; a customer spoke gets a holdback only by tenant consent recorded in its values |
| 4 | Sampled capture | On for the hub, `canary` and Brightwire (1 to 2%, redacted, 30-day TTL, hub only); off for customer spokes with opt-in; never on the regulated profile |
| 5 | Persona lanes | Hub pack `plan` and `review` lanes to `litellm/complex` in P3; department packs stay on `litellm/default` (routed) until a bake-off shows `complex` earns its cost on plan and review turns; revisited with bucket 2 |
| 6 | Hub primary pin | Back to `litellm/default` once `complex` has an evaluated winner (AR30), so the hub is routed and measured like every tenant |
| 7 | Tenant visibility | Read-only routing board in spoke Pulse; no posture toggle in v1 (posture is a fleet PR, 4.6) |

**Still open (the questions the defaults above answer)**

1. **Objective.** Is the goal "spend less than today" or "raise quality where it matters at bounded
   cost"? For spokes today's bill is the cheapest tool-safe tier and the headline is savings
   *versus all-complex*; for the hub (on `grok-4.5`) there is a direct saving too. Which number
   goes on the hub KPI tile?
2. **Reviewer.** The hub `reviewer` runs `gemini-2.5-pro`, retiring 2026-10-16. Proposal: decide
   its replacement in the first bake-off (card AR14) using the complex set with a review rubric, so
   one packet covers both. Approve that scope?
3. **Holdback.** Is a 10% always-`medium` holdback acceptable on customer spokes, or Brightwire and
   `canary` only?
4. **Sampled capture (new).** May the hub, `canary` and Brightwire store 1 to 2% of human turns,
   redacted, for 30 days on the hub for labelling (6.4)? Should customer spokes default to off with
   opt-in, or be excluded entirely? Without this the classifier can never be measured on real
   traffic, and the process degrades to what the legacy platform had.
5. **Persona semantics.** Should `plan` and `review` lanes in packs default to `complex` for every
   department pack, or only for the hub pack?
6. **Hub primary pin.** Once `complex` has an evaluated winner, should the hub personas move from
   the explicit `litellm/grok-4.5` pin back to `litellm/default` and be routed like everyone else
   (recommended: the pin bypasses the router and the evaluation)?
7. **Tenant visibility.** Read-only routing board in spoke Pulse (recommended), or also a posture
   toggle in v1?

## 10. Recommendations, ranked

1. **Fix attribution first** (`litellm-end-user` on the Axle gateway: `end_user`, `persona`,
   `project`, `purpose`, `surface`; backlog card I01) and export Axle's own SpendLogs to a
   `model-routing` dataset. Nothing about routing is measurable until this lands, and it fixes
   "My Costs by agent" too.
2. **Register the three tier aliases in `llm-proxy.yaml`** with `bw_tier` and `bw_tool_safe`
   metadata and the bootstrap models in 4.2; keep `default` as the `medium` alias. Models behind
   the aliases change only through the Section 6 process.
3. **Enable LiteLLM's Auto Router v2 in shadow mode, wrapped by the Axle hook** (tool safety,
   tenant posture, holdback arm, tags, counterfactual price, shadow classification). Hook code in
   `axle`, mounted by the fleet (4.4). No gateway, pack or chart change for tenants.
4. **Stand up the evaluation process before anything goes live:** the fixture runner against
   `/auto_router/test_routing`, the sampled redacted capture, the weekly labelling card, and the
   first tier bake-off with a packet. The first packet also retires `gemini-2.5-pro` from the
   `reviewer` alias before 2026-10-16.
5. **Build the hub Model Routing board** on the new dataset, with the caveated savings pair (versus
   all-complex, versus today), the quality panel, and an Evaluations panel showing the latest
   packet per tier next to the live config.
6. **Go live on `canary` with a 10% holdback**, then Brightwire, then the fleet by posture, with
   `router.mode` as the kill switch and the Section 6.5 gates.
7. **Route the tool-free traffic to the `simple` tier** (compaction, summaries, digests) as the one
   lever that lowers today's spoke bill directly, once a `simple` model clears the 6.2 gate.
8. **Decommission the legacy evaluation** (6.7): stop the weekly job that overwrites pins, archive
   the harness, retire the semantic `Auto*` aliases and the embedding dependency.
9. **Do not port** the legacy utterance router, the regex evaluation, the price table, the winners
   files or the chat-footer dist patch. Defer the LLM classifier and any trained classifier until
   the 6.3 rule triggers them.

---

## Appendix A. Technical notes

### A.1 LiteLLM configuration sketch (`bootstrap/values/llm-proxy.yaml`)

```yaml
proxy_config:
  model_list:
    # Tier aliases. The model behind each is set only by a fleet PR carrying a model-eval.v1 packet
    # (PRD 6.2). Bootstrap values below are the shadow-phase map from PRD 4.2.
    - model_name: simple
      litellm_params: { model: vertex_ai/gemini-3-flash-preview, vertex_project: example-project-b, vertex_location: global }
      model_info: { input_cost_per_token: 5.0e-7, output_cost_per_token: 3.0e-6, bw_tier: simple, bw_tool_safe: true, bw_eval_packet: bootstrap }
    - model_name: medium
      litellm_params: { model: vertex_ai/gemini-3-flash-preview, vertex_project: example-project-b, vertex_location: global }
      model_info: { input_cost_per_token: 5.0e-7, output_cost_per_token: 3.0e-6, bw_tier: medium, bw_tool_safe: true, bw_eval_packet: bootstrap }
    - model_name: complex
      litellm_params: { model: xai/grok-4.5, api_key: os.environ/XAI_API_KEY }
      model_info: { bw_tier: complex, bw_tool_safe: false, bw_eval_packet: bootstrap }   # true only after the replay (card AR04)
    - model_name: auto
      litellm_params:
        model: auto_router/complexity_router
        complexity_router_default_model: medium
        complexity_router_config:
          tiers: { SIMPLE: simple, MEDIUM: medium, COMPLEX: complex, REASONING: complex }
          classifier_type: heuristic
          classification_mode: user_turn
          classifier_context_window_size: 3
          session_affinity: true
          session_affinity_ttl_seconds: 3600
          enable_context_window_escalation: true
          max_tokens_from_tier_model: false   # default true rewrites the caller's max_tokens to the tier ceiling (P0 finding)
          escalation_keywords: ["LITELLM ESCALATE"]   # the default, stated; a user may force one tier up
          keyword_tier_rules: []          # changed only with fixture results attached (PRD 6.3)
          # tier_boundaries / dimension_weights / token_thresholds: defaults until a tuning PR
    # P1 comparison arm (PRD 6.3): same tiers, heuristic_first with a Flash-class LLM classifier for anything the
    # local scorer cannot place as SIMPLE on evidence. Judged head-to-head with `auto` by the native shadow eval.
    - model_name: auto-hf
      litellm_params:
        model: auto_router/complexity_router
        complexity_router_default_model: medium
        complexity_router_config:
          tiers: { SIMPLE: simple, MEDIUM: medium, COMPLEX: complex, REASONING: complex }
          classifier_type: heuristic_first
          heuristic_first_max_tier: SIMPLE
          classifier_llm_config: { model: medium, timeout_ms: 2000 }
          classifier_fallback: heuristic
          classification_mode: user_turn
          session_affinity: true
          max_tokens_from_tier_model: false
  router_settings:
    model_group_alias:
      default: { model: medium, hidden: false }        # live mode: { model: auto }
      Auto: { model: medium, hidden: true }            # legacy names kept for compatibility; live: auto
      Auto-economy: { model: medium, hidden: true }
      Auto-performance: { model: medium, hidden: true }
    fallbacks:
      - simple: [medium]
      - complex: [medium]
    context_window_fallbacks:
      - simple: [medium]
    enable_pre_call_checks: true
  litellm_settings:
    callbacks: [axle_router.instance]      # services/llm-proxy-hooks in axle, mounted below
    store_prompts_in_spend_logs: false
envVars:
  PYTHONPATH: /etc/litellm/hooks
  ROUTER_MODE: shadow                       # off | shadow | live
volumes:
  - name: llm-proxy-hooks
    configMap: { name: llm-proxy-hooks }    # rendered by the axle-hub chart from services/llm-proxy-hooks
volumeMounts:
  - name: llm-proxy-hooks
    mountPath: /etc/litellm/hooks
    readOnly: true
```

The hook module (`axle_router.py`, ~200 lines, unit-tested with request fixtures and the
`/auto_router/test_routing` dry-run) implements `async_pre_call_hook` (opt-out, lane override,
tool-safety constraint, holdback arm, shadow classification, tags), `async_post_call_success_hook`
(counterfactual and baseline price, `x-axle-*` headers, empty-response detection) and
`async_post_call_failure_hook` (escalation tags). `ROUTER_MODE` (`off|shadow|live`) comes from the
chart values so a mode change is a config reload, not an image build.

### A.2 Tags and `end_user` contract (gateway plugin to proxy)

| Field | Set by | Values |
|---|---|---|
| `user` / `litellm_metadata.end_user` | `litellm-end-user` plugin | `mm:<userId>`, `kc:<sub>`, `agent:cron:<job>`, `agent:heartbeat`, `agent:subagent-<id>`; never `agent:unknown` on a human turn |
| `metadata.tags[]` | plugin | `tenant:<slug>` (from key), `persona:<agentId>`, `project:<cardId>` (when the session is bound to a card), `surface:<mattermost|pulse|msteams|cron>`, `purpose:<chat|compaction|memory|digest|title>` |
| `metadata.tags[]` | router hook | `route:<tier>`, `router:v1`, `route_conf:<high|low>`, `route_reason:<code>`, `route_escalated:<true|false>`, `arm:<routed|holdback>`, `cf_tier:complex`, `cf_spend_usd:<float>` |
| Response headers | router hook | `x-axle-route: <tier>`, `x-axle-route-model: <model>`, `x-axle-cf-spend: <usd>` |

### A.3 Counterfactual formula

`cf_spend = prompt_uncached * cf_in + cache_read * cf_cache_read + completion * cf_out`, with
prices from the `complex` group's `model_info` at request time (also tagged `cf_price_version`)
so later price changes do not rewrite history. `baseline_medium_spend` uses the `medium` prices the
same way. Both are tags on the spend row; the exporter sums them.

### A.4 Exporter and dataset

CronJob `model-routing-export` in `platform` (hourly, read-only SQL on `LiteLLM_SpendLogs`
grouped by day, key alias, persona, project, surface, purpose, route tier, model, arm), writing
`datasets/model-routing/<ts>.parquet` + `manifest.json` (`pulse.dataset.v1`) to the hub datasets
bucket and a slug-filtered slice to each tenant bucket. Quality columns: `empty_responses`
(completion_tokens = 0 and status success), `tool_call_failures` (escalation reason
`malformed_function_call`), `reasks` (computed from consecutive human turns on a session within
10 minutes; requires `session_id` on the spend row, which LiteLLM records when the gateway sends
`litellm_session_id`; the plugin will send the OpenClaw session key hash).

### A.5 Legacy artefacts referenced

- `platform/llm-proxy-config` ConfigMap (legacy cluster): `config.yaml` (`Auto*` entries, thresholds, fallbacks), `custom_callbacks.py` (`BwRoutedModelHeaders`).
- `platform/router-tier-usage-script` ConfigMap: `aggregate_router_tiers.py` (SpendLogs to `router_tier_usage`).
- `~/auto-router-adoption/ADOPTION_MATRIX.md`, `TRAFFIC_CROSSCHECK.md` (2026-08-13 adoption audit).
- `gs://brightwire-hub-datasets/datasets/{shadow-auto-cost-kpis,shadow-auto-cost-daily,shadow-auto-tier-mix,model-router-config,auto-router-command-snapshot}` (read 2026-09-21).
- `gcp-admin-docs`: `model-evaluations/router-policy-admin.md`, `model-evaluations/model-matrix.md`, `architecture/llm-proxy.md`.
- `services/gateway-image/patches/auto-router-visibility/README.md` (superseded patch assessment).

### A.6 Evidence packet `model-eval.v1`

One JSON document per run, stored in `axle-pg` (`model_eval_runs`) and published as hub dataset
`model-eval`. Fields: `run_id`, `kind` (`tier_bakeoff` | `classifier_fixtures` | `tool_safety`),
`opened_by` (`catalog_change` | `price_event` | `quarterly` | `gate_breach` | `manual`),
`started_at`, `proxy_image_digest`, `eval_key_alias`, `judge` (`model`, `model_id`, `calibration`:
agreement with the 20 human pairs), `tiers[]` each with `incumbent`, `candidates[]`
(`model`, `n_items`, `seeds`, `win_rate`, `ci95`, `tool_call_validity`, `empty_response_rate`,
`latency_p50_ms`, `latency_p95_ms`, `cost_per_1k_usd`, `spend_usd`, `floor_pass`, `verdict`:
`replace_quality` | `replace_cost` | `hold` | `disqualified` with `reason`), `tier_shape`
(`complex_vs_medium_gap`, `simple_vs_medium_cost_ratio`, `recommendation`), `fixture_set_id`,
`recommendation` (`hold` | `pr`), `pr_url`, `notes`. Nothing in the packet contains prompt text.

### A.7 Fixture and item formats

`router-fixture.v1` (one JSON line): `id`, `messages[]` (redacted), `has_tools`, `gold_tier`
(`simple` | `medium` | `complex`), `labels` (`primary`, `secondary`, `agreement`), `source`
(`sample` | `synthetic` | `legacy:<file>`), `tenant_class` (`hub` | `canary` | `brightwire` |
`customer`), `week`, `split` (`tune` | `decide` | `smoke`).

`tier-eval.v1` (one JSON line): `id`, `tier`, `messages[]` (redacted), `has_tools`, `tools[]`
(definitions when present), `checks[]` (`json_schema` | `tool_call_schema` | `regex` | `contains`),
`reference` (optional), `source`, `split`.

## Appendix B. Market research sources (retrieved 2026-09-21)

- LiteLLM: routing strategies and `routing_groups` https://docs.litellm.ai/docs/routing ; tag routing https://docs.litellm.ai/docs/proxy/tag_routing ; fallbacks https://docs.litellm.ai/docs/proxy/reliability ; `model_group_alias` https://docs.litellm.ai/docs/proxy/configs (open issues #36446, #19217) ; budgets https://docs.litellm.ai/docs/proxy/users and v1.100.0 access-group budgets https://docs.litellm.ai/release_notes/v1.100.0/v1-100-0 ; SpendLogs schema https://raw.githubusercontent.com/BerriAI/litellm/main/schema.prisma ; response headers https://docs.litellm.ai/docs/proxy/response_headers ; hooks https://docs.litellm.ai/docs/proxy/call_hooks ; Auto Router v2 https://docs.litellm.ai/docs/proxy/auto_routing , https://docs.litellm.ai/blog/autorouter-v2 , semantic (deprecated) https://docs.litellm.ai/docs/proxy/auto_routing_semantic ; benchmarks https://docs.litellm.ai/docs/auto_router/benchmarks ; production savings case https://docs.litellm.ai/blog/auto-router-production-savings ; savings visibility https://docs.litellm.ai/blog/auto-router-spend-visibility
- RouteLLM (2024, dormant repo): https://www.lmsys.org/blog/2024-07-01-routellm/ , https://github.com/lm-sys/routellm
- Not Diamond pricing https://www.notdiamond.ai/pricing ; Martian profile https://www.llmreference.com/router/martian ; OpenRouter auto https://openrouter.ai/openrouter/auto , https://aireiter.com/blog/openrouter-auto-router-guide ; Portkey conditional routing https://portkey.ai/docs/product/ai-gateway/conditional-routing ; Requesty comparison https://www.requesty.ai/blog/best-llm-routing-platforms-compared-2026-requesty-portkey-litellm-openrouter ; Azure Foundry Model Router https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-router
- semantic-router https://github.com/aurelio-labs/semantic-router ; vLLM Semantic Router https://arxiv.org/html/2603.12646 ; NVIDIA prompt task/complexity classifier https://huggingface.co/nvidia/prompt-task-and-complexity-classifier ; FrugalGPT (2023) https://arxiv.org/abs/2305.05176 ; Cluster, Route, Escalate https://arxiv.org/abs/2606.27457 ; Routing, Cascades and User Choice (ICLR 2026) https://arxiv.org/abs/2602.09902 ; cascade adversarial escalation https://arxiv.org/pdf/2605.17288
- Vertex Model Optimizer (2025, experimental) https://cloud.google.com/blog/products/ai-machine-learning/gemini-2-5-pro-flash-on-vertex-ai ; Vertex deprecations https://docs.cloud.google.com/vertex-ai/generative-ai/docs/deprecations ; Gemini pricing https://ai.google.dev/gemini-api/docs/pricing ; 2.5 retirement https://benchr.org/deprecations/gemini-2-5-pro
- Anthropic pricing https://platform.claude.com/docs/en/about-claude/pricing ; OpenAI pricing https://developers.openai.com/api/docs/pricing ; GPT-5 router is ChatGPT-only https://openai.com/index/introducing-gpt-5-for-developers/
- Agentic routing: Switchcraft https://arxiv.org/abs/2605.07112 ; TwinRouterBench https://arxiv.org/abs/2605.18859 ; SWE-Router https://arxiv.org/abs/2607.00053 ; vLLM Session-Aware Agentic Routing https://vllm.ai/blog/2026-06-02-session-aware-agentic-routing ; MLflow routing guide https://mlflow.org/articles/llm-routing
- Measurement: https://futureagi.com/blog/evaluating-llm-routing-policies-2026/ ; https://dev.to/rikuq/model-routing-by-task-type-the-savings-math-the-classifier-overhead-and-the-ab-that-proves-it-4amk
