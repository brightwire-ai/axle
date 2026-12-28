# Automated context management

Status: audit notes for the [context management PRD](../prd/context-management-prd.md). This file is the file-level current state. The PRD is the product document (controls, monitoring, rollout). Neither changes gateway, chart, or proxy behaviour.

End users never start a new thread, run `/compact`, or trim a tool result to keep a turn affordable. The gateway does that before the model is called. The operating point is a per-turn input budget, shared by every tenant, with a persona override when a seat needs a larger window.

The spend figures below are the operator report that prompted this design (hub `hub-agents` key, Fireworks `glm-5p3`, about $2,064 month-to-date, about 170k tokens per call, about 193M tokens over 1,128 calls in about 47 hours, almost all of it re-sent input). This audit did not re-query LiteLLM. It checked the code and the fleet values those calls run on.

## Recommendation

Treat **40,000 input tokens** as the default budget for a hub-agent turn, and **80,000** as the hard cap that must compact before the call. The model's context window stays the safety ceiling. It stops being the place sessions are allowed to sit.

Today a `litellm/Auto` turn is clamped to 252,000 tokens and compacted at 65% of that (about 164,000). A session that stays busy therefore sits near 164,000 tokens, and every later call resends that plateau. 170,000 tokens per call is that plateau plus the new turn. Lowering the share moves the plateau. It does not, by itself, shrink tool schemas or the bootstrap. Phase 0 measures the split so phase 1 changes the lever that is actually large.

## What the code does today

### 1. Session lifecycle

| Path | Session key | Lifetime |
|---|---|---|
| Mattermost channel (hub `main` only) | OpenClaw channel/thread key, `dm` scope unset in the chart | One session per thread. Standard profile idle reset is 1,440 minutes (`charts/axle-spoke/values.yaml` `profiles.standard.runtime.sessionIdleMinutes`). A busy thread never resets. |
| Mention router | `agent:<persona>:mention:<threadId>` | Same thread id is reused. `services/control-api/src/conversations.js` `wakeMention`. |
| `hub_conversation` | `agent:<persona>:conversation:<uuid>` | New id per brief. |
| Card, sweep, fast path, unblock | `agent:<persona>:card:<cardId>` | Default in `services/sidecar/src/handlers.js`. Every later wake on that card appends. |
| Support ticket | `agent:<persona>:support:<id>` | `services/control-api/src/ticket-wake.js`. |
| Heartbeat | The main session | Chart comment on `gateway.agents.heartbeatModel`: heartbeats run on the main session, every 30 minutes unless a pack overrides them, on `litellm/default`. |
| Cron | Owned by the pack (`agent-packs` `hub/pack.yaml`), not by this chart | The hub pack comment in `your-org-fleet` `hub/agents-values.yaml` says `main` owns the hub crons (nightly sweep, housekeeping, hourly unblock). This audit did not read each cron's `session` field; the chart does not force `isolated`. |

Webhook and routine wakes that become a `run-turn` land in the card session or the mention-thread session. They do not start a fresh transcript. The mention text itself is small (`mentionTurnMessage`, capped by `MAX_RUN_TURN_MESSAGE` of 8,000 characters). The cost is the transcript already stored on that key, plus whatever tools the turn then calls.

Two mention paths can both run: the gateway Mattermost account (`requireMention: true`, bound to `main` in fleet `hub/agents-values.yaml`) and the Control API mention router (`agent:<persona>:mention:<threadId>`). They do not share a session key, so one post can pay for two turns.

### 2. Compaction

| Control | Where | Effective value on the hub |
|---|---|---|
| Auto clamp | `services/gateway-image/patches/compaction-reliability/axle-compaction-reliability.mjs` `AUTO_TURN_BUDGET = 252_000` | `litellm/Auto`, `auto`, `auto-economy`, `auto-performance` only. A declared window above 252,000 is clamped. A smaller declaration is kept. `litellm/default` is not clamped (test: 1,048,576 stays 1,048,576). |
| When | same module, `PROACTIVE_SHARE = 0.65` | About 164,000 tokens for Auto. `AXLE_COMPACTION_PROACTIVE_SHARE` overrides it. The chart does not set that env. |
| Timing | `compactionTiming` | Under the hard budget the compact is deferred until after the turn. The call that crosses the line still sends the full prompt. At or over the budget, preflight blocks. |
| Catalog the hub actually renders | `your-org-fleet` `hub/agents-values.yaml` `gateway.models.catalog` | Replaces the chart catalog. `Auto` is `contextWindow: 500000`, `maxTokens: 32768`, and has no `contextTokens`. `default` is `contextWindow: 1040000`. The chart's `contextTokens: 252000` / `contextWindow: 272000` (`charts/axle-spoke/values.yaml`) applies only when a tenant does not replace `catalog`. |
| Image vs chart | an earlier change, merged | The image clamp still applies to Auto when the fleet file says 500,000. Pods on the pinned hub gateway (`hub/agents-values.yaml` `images.gateway`, the #880 line and later) have the clamp. |
| Card subscription guard | `SUBSCRIPTION_PROMPT_CAP = 252_000`, on unless `AXLE_CARD_SUBSCRIPTION_GUARD=0` | Card sessions on `xai`, `openai`, or `openai-codex` compact at 65% of 252,000 even when the catalog window is larger. A `litellm/*` card turn does not. |
| Summary | `planOldestChunk`, `KEEP_RECENT_USER_TURNS = 3`, `SUMMARY_CHAR_CAP = 4_000`, excerpts of 240 characters | Oldest user turns become a short summary. The newest three user turns stay verbatim, tool results included. |
| Model chain | chart `compactionModel: litellm/gemini-2.5-flash`, then pro, `openai/gpt-5.6-sol`, `litellm/default` | Timeout 120s. Byte backstop `768kb` when the token counter is stale. `notifyUser: false`. |
| `compactionMaxHistoryShare` | `profiles.*.runtime` 0.5 / 0.4 | Not rendered. `charts/axle-spoke/templates/configmaps.yaml` says OpenClaw 2026.9.5 rejects that key. |

`litellm/default` is Fireworks `glm-5p3` (`your-org-fleet` `llm/models.yaml`, model-matrix D1). Heartbeats and the coding seat use that alias (`gateway.agents.heartbeatModel`, `gateway.models.coding`). Their compaction line is 65% of 1,040,000 (about 676,000), not 164,000. A spend row titled `glm-5p3` can still be a gateway `Auto` turn: the proxy logs the served model, and a 2026-10-22 fleet note records `litellm/auto` completions with no spend row under the name `auto`. Those turns are the ones the 252,000 clamp covers. The 170k average matches that Auto plateau. It does not match a 676k `default` plateau, so the bulk of the measured calls are still under the Auto clamp, or they are young `default` sessions that have not reached it yet. Phase 0 separates the two.

### 3. Tool-result size

No chart key clips a tool result before it is appended. No patch prunes stale tool outputs while keeping the surrounding turns. OpenClaw `contextPruning` is named in `docs/prd/gateway-templates-prd.md` and is not rendered.

What does exist:

- Compaction drops whole old user turns. The last three user turns keep their tool results in full.
- The sweep's MCP parser recognises a server-side `[truncated:` marker (`services/control-api/src/sweep.js` `parseToolResult`). That is the sweep's own read, not the model's context.
- `MAX_RUN_TURN_MESSAGE` is 8,000 characters for the directive message only.

A spend report, a thread dump, or a board listing therefore stays in the card or thread session until those turns age out of the last three user turns.

### 4. Tool schema load

Two catalogs. Only one of them is on the `hub-agents` key.

**Axle MCP** (`services/mcp-axle`, `toolCatalog` in `src/edge.js`). With Planka, Mattermost, hub chat, the mention queue, runners, and render enabled, and writes allowed, a hub-admin principal is advertised **152** tools. That matches the "~151 Axle MCP tools" figure. `allowed-tools.js` filters by role scope. A hub-admin session receives the full advertised set. There is no lazy load. This edge is not mounted on the gateway: fleet `hub/agents-values.yaml` `gateway.baseConfigOverrides.mcp.servers` is `planka` and `serpapi`, and the chart adds MemPalace and RAG. A harness that puts this key and this catalog on the same request would pay for 152 schemas; a gateway turn does not.

**Gateway personas** (the `hub-agents` key). `agent-packs` `hub/defaults/agents.local.json5` allows globs: `mempalace__*`, `mempalace-legacy__*`, `planka-<self>__*`, and on `main` also 22 card tools on every other seat's Planka client (`planka-*__planka_<tool>` × six seats) plus `serpapi__*`. MemPalace is 45 tools when the filter is empty (`docs/runbooks/agent-memory.md`; chart `gateway.memory.mempalace.toolFilter` defaults to `[]`, and the hub values leave it empty). The pack comment records that `main` shipped **388** tools before the shared `planka__*` server was removed, and that no seat may ship more than **350** (xAI's hard limit). The sidecar reads `tools.effective` and audits `sidecar.tools.over-cap` above 350 (`services/sidecar/src/modelchain.js`). A cold count can report 23 tools while MCP is still connecting; the warm count is the one that is sent.

A measured gateway request on 2026-09-21, 45 tools and a 47,611-character system prompt, was about **23,600** prompt tokens before the conversation (`docs/status/2026-09-21-agent-memory.md`). Scaling that linearly to a few hundred tools is the right order of magnitude for the schema tax, and it is paid on every call. Phase 0 replaces the linear guess with a measured split.

Bootstrap files are injected up to OpenClaw's defaults, 20,000 characters per file and 60,000 in total. The chart leaves `bootstrapMaxChars` unset. Pack identity files are documented as inside that cap (`docs/prd/gateway-templates-prd.md`).

### 5. Prompt order and prefix cache

Nothing in the chart or the gateway image orders the prompt for a provider cache. Fireworks prefix caching is automatic on an identical byte prefix. The proxy prices `prompt_tokens_details.cached_tokens` inside `charts/axle-hub/files/llm-proxy-hooks/axle_router.py` `price()` (counterfactual tier price). It does not emit a cache-hit metric, and fleet spend does not chart one. Anthropic `cache_control` breakpoints are a different mechanism; injecting them would not move a Fireworks prefix.

The likely cache breakers, to confirm in phase 0 rather than assume:

- A timestamp, token count, or correlation id placed in the system prompt or at the front of the tools array.
- A tool list that changes when MCP finishes connecting (the cold-vs-warm count above).
- History growing in the middle of a prefix the provider would otherwise reuse.

`glm-5.3` / `glm-5p3` is catalogued at about $1.40 per million input tokens and $0.26 per million cached input tokens (`docs/prd/openclaw-runner-quality-prd.md`). A 70% cache hit on a 40k prompt is a different bill from a 0% hit on a 170k prompt. The metric has to exist before that is claimed.

### 6. Thread and card context

The wake message is short on purpose.

- `mentionTurnMessage` is a two-line header plus the mention text, cut at 8,000 characters. It does not attach the thread.
- `renderTurnMessage` in `sweep.js` and `fastpath.js` is the rule, the card id, the list, the allowed tool names, and `bw_correlation_id`. It does not attach comments.
- The model is then told to read the card and the thread. `planka_get_card`, `planka_list_comments`, and `mattermost_get_thread` return the full payload those tools implement. Those payloads are what section 3 leaves in history.

So the injection budget is "whatever the tool returns," stored for the life of the card or thread session.

### 7. No-op wakes, and which model they use

| Wake | Dedupe before a model call | Model |
|---|---|---|
| Mention queue | `ON CONFLICT (post_id) DO NOTHING` (`services/control-api/src/mention-queue.js`). A second delivery of the same post does not enqueue. | `agent`: the seat chain (subscription, then `litellm/default`). |
| Card events (`card.stall`, `card.report`, …) | While one event for that card and root is still unhandled, later events merge into it (`enqueueEvent`). Once it is `handled`, the next sweep inserts a new row and can run another turn. | Same `agent` chain. Sweep default timeout 300s, at most 5 turns per sweep run. |
| Sweep comments | `renderSweepComment` says `no model was called` for the comment itself. The bounded `run-turn` that follows is a model call. | `agent`, unless `RUN_TURN_MODEL` pins one. |
| Heartbeat | No content hash. It runs because the timer fired. | `litellm/default` (`glm-5p3`), on the main session. |
| Compaction | Separate call, `litellm/gemini-2.5-flash` first. | Already the cheap model. |

A stall whose card revision, rule, and latest comment id are unchanged since the last wake still reaches the model. There is no fingerprint gate in front of `directives.create`.

### 8. Budgets, guardrails, attribution

| Control | Hub value | Effect |
|---|---|---|
| `budgets.monthlyUsd` | 3000 in `hub/agents-values.yaml` | Alert math in the Control API. |
| `softAlertPercent` | 80 | One threshold. |
| `hardStop` | false | Comment in that file: LiteLLM gets no `max_budget`, only a soft budget. The key does not stop at $3,000. |
| Per-turn token cap | none | `directives.js`: "The gateway has no USD cap per run." The bounds are timeout, tool allow, and model id. |
| Per-session cost ceiling | none | |
| Tags | `plugins/litellm-end-user` | `agent:<seat>` from the session key, `tenant:<slug>`, and `job:<key>` / `job:heartbeat` / `job:subagent` on scheduled work. |

Attribution gap, in `services/control-api/src/spend.js` and `docs/runbooks/tenant-spend.md`:

- A persona is `agent:<id>` or `persona:<id>`. `agent:unknown`, `agent:cron…`, `agent:heartbeat`, and `agent:subagent…` are **not** personas. They fall through `personaOfRow` and the dollars land in `byPersona.unattributed`.
- The same row can still carry `job:<key>` and show up in `byJob`. A heartbeat-heavy window therefore looks "half unattributed" on the persona chart while the job chart has the split.
- Fleet spend (`GET /api/fleet/spend`) reads daily aggregates. If the tag rollup is empty or fails, `byPersona` is the entire total under `unattributed` (`notes.persona` / `unavailable.tags`). That is a read failure, not proof the plugin is off. The hub pack has carried `litellm-end-user` since pack 0.3.19.

No per-key `max_budget` means a context bug cannot trip a hard stop. The soft alert at 80% of $3,000 fires at $2,400, which is after a $2,064 month has already been spent.

## Controls

Defaults apply to every tenant. A spoke values file overrides the tenant. A pack `tools.allow` or `gateway.context.personas.<id>` overrides one seat. Unset means the default. Nothing here requires a person to type `/compact` or open a new thread.

### Operating point

| Knob | Proposed default | Override |
|---|---|---|
| `gateway.context.inputTargetTokens` | 40000 | tenant, then persona |
| `gateway.context.inputHardTokens` | 80000 | tenant, then persona |
| `gateway.context.proactiveShare` | retired as the operating point. Kept only as a backstop: compact at `min(inputTargetTokens, share × effective window)` with share 0.25 until the target knob ships | env `AXLE_COMPACTION_PROACTIVE_SHARE` already exists |

The target counts system, tool schemas, and history together. Crossing the target schedules compaction before the next call. Crossing the hard cap blocks the call, compacts, then sends. The Auto 252,000 clamp and the card subscription cap stay as ceilings so a catalog window of 500,000 or 1,040,000 cannot widen the budget.

`litellm/default` joins the clamp. A declared window above `inputHardTokens` uses `inputHardTokens` as the preflight budget for every alias the gateway treats as open-weight (`default`, and any alias whose catalog `contextTokens` is set). Fleet `gateway.models.catalog` entries for `Auto` and `default` gain `contextTokens: 80000` so a gateway image that only reads the catalog, and not the new knob, still stops at the hard cap. `contextWindow` stays the real window so output budgeting does not repeat the 200k `insufficient_output_budget` failure documented on the `default` catalog entry.

### History and tool results

| Knob | Proposed default |
|---|---|
| `gateway.context.toolResultMaxChars` | 8000 characters stored on the transcript. The tool result the model sees on the turn that produced it can be longer; the copy that is replayed later is the clipped one, with the original size in the stub. |
| `gateway.context.keepToolResults` | 1 per tool name. Older results of the same tool become a one-line stub (tool name, byte size, "reread if needed"). |
| `gateway.context.recentTurnsPreserve` | 2 user turns verbatim. Today the image keeps 3 and the chart sets `recentTurnsPreserve: 3`. |
| `gateway.context.summaryMaxChars` | 4000 (already `SUMMARY_CHAR_CAP`) |

### Sessions

| Knob | Proposed default |
|---|---|
| `gateway.sessions.routine` | `isolated`. Heartbeat, cron, sweep, fast path, unblock, and `card.stall` run in a fresh session whose prompt is the wake message plus a checkpoint, not the card transcript. |
| Checkpoint | Card id, board, list, `card-state.v1` status, the last decision line, and the correlation id. Under 2,000 characters. |
| `gateway.sessions.interactive` | Unchanged: one Mattermost or Teams thread session, compacted to the input target. People keep one conversation. |
| Mention router | Keep `agent:<persona>:mention:<threadId>` for a human mention. A routine event does not append to it. |
| Double mention | The gateway channel account and the mention router must not both run a turn for the same post id. The router wins when it is enabled; the channel handler drops a post the router has already accepted. |

### Tools

| Knob | Proposed default |
|---|---|
| `gateway.memory.mempalace.toolFilter` | `mempalace_search`, `mempalace_get_drawer`, `mempalace_status`. Writes stay available to a seat that opts in. |
| `mempalace-legacy` | Off on a routine session. On for an interactive seat that sets `gateway.memory.mempalace.legacy.routine: true`. |
| Planka on `main` | The seat's own client, plus the 22 everyday card tools. Drop `planka-*__` across every other seat from the always-on list. A child spawn still receives the overlap it has today. |
| Routine turn tool list | The directive's tool list becomes the session's tool list for that call (the sweep already names about seven Planka tools). Interactive turns keep the seat allow list, after the filter above. |
| Axle MCP profiles | `routine` (about 30 tools: identity, docs, the card read/write set, repo read) and `full` (the 152). Hub-admin interactive sessions stay on `full`. Cron and webhook harnesses that speak Axle MCP use `routine`. Lazy expand is phase 3. |
| Cap | Keep the 350 absolute cap. The target for a routine turn is ≤ 40 schemas. The target for an interactive seat is ≤ 80. |

### Model for cheap loops

| Work | Model |
|---|---|
| Heartbeat, cron, compaction, stall, unblock, sweep turn | `litellm/leaf` where the proxy serves it, else `litellm/gemini-2.5-flash`. Chart `heartbeatModel` changes from `litellm/default` to that alias. |
| Human conversation, `hub_conversation`, a mention from a person | The seat chain, unchanged. |
| Coding seat | `litellm/default` (`glm-5p3`), unchanged, inside the same input budget. |

Gemini 2.5 Flash has a recorded malformed-function-call failure on OpenClaw tool turns (`docs/status/2026-09-21-agent-memory.md`). The leaf alias's first rung has to be a model that emits tool calls on a fixture before it becomes the routine default. Until that fixture passes, routine turns stay on `litellm/default` and the input budget does the saving.

### Prompt order

Stable bytes first: bootstrap identity, skill list, tool schemas. Volatile bytes last: clock, correlation id, token estimate, the new user message, tool results. Phase 2 adds a test that two turns with the same tools and the same bootstrap share an identical prefix of at least the system prompt plus the tools array. The proxy records `cached_tokens / prompt_tokens` as `cache_hit_ratio` on the spend row.

### Budgets and tags

| Knob | Proposed default |
|---|---|
| `budgets.softAlertPercent` | 50 and 80. The 50% alert is new. |
| `budgets.hardStop` | Stays false until phase 1 has run for a billing window and the input target is holding. Then `max_budget` on the tenant key equals `monthlyUsd`, `budget_duration` 30d. |
| `gateway.context.sessionTokenCeiling` | 2,000,000 tokens in a session key, then the next routine wake is refused with an audit line and the interactive session compacts to the target. Not a user-visible error. |
| Persona chart | `byPersona` keeps seats. Add `byPersona.scheduled` as the sum of rows that have `job:` and no seat tag, so that bucket is not labelled unattributed. Alert when tokens with neither `agent:<seat>` nor `job:` exceed 10% of the key. |

## Rollout

Each phase is safe to stop after. Later phases assume the earlier metric exists.

### Phase 0 — measure, no behaviour change

Gateway log line `component: "axle_context"` on every completion: `tenant`, `persona`, `sessionClass` (`interactive`, `card`, `mention`, `conversation`, `heartbeat`, `cron`, `subagent`), `model` (the id the gateway sent), `servedModel` (from the proxy if the response carries it), `promptTokens`, `cachedTokens`, `completionTokens`, `toolCount`, `toolSchemaTokens`, `historyTokens`, `systemTokens`. One counter each for `axle_compaction_deferred` and a completed compact, with tokens before and after.

Spend API adds `cacheHitRatio` per model on `GET /api/fleet/spend` and `GET /api/tenants/:slug/spend`, from `cached_tokens` already present in the usage object the router knows how to read.

Acceptance: one day of hub traffic shows the median and p95 of `promptTokens` split into system, tools, and history, separately for `litellm/Auto` and `litellm/default`. No user-visible change.

### Phase 1 — values and env

Fleet and chart only, plus the existing `AXLE_COMPACTION_PROACTIVE_SHARE` env if the image on the tenant already honours it (the compaction-reliability image does).

1. Catalog `contextTokens: 80000` on `Auto` and `default` for the hub, then the same default in `charts/axle-spoke/values.yaml` so a spoke that does not override the catalog inherits it. `contextWindow` unchanged.
2. `AXLE_COMPACTION_PROACTIVE_SHARE=0.25` on the hub gateway until `inputTargetTokens` exists. 0.25 × 80,000 = 20,000 history tokens of headroom under the new cap; the share applies to the clamped budget, so confirm the log line before leaving it on.
3. `heartbeatModel: litellm/gemini-2.5-flash` only after the phase 0 fixture says that model completes a tool turn. Otherwise leave the model and rely on the cap.
4. `gateway.memory.mempalace.toolFilter` set to the three read tools on the hub.
5. Soft alert at 50%.

Acceptance: median hub-agent `promptTokens` for session class `interactive` is at most 80,000 within a day of the restart, or the log line shows history under 40,000 and names tool schemas as the remainder. No `insufficient_output_budget`. No poster is told to run `/compact` or `/new`.

### Phase 2 — gateway and control API

1. `inputTargetTokens` / `inputHardTokens`, and the `default` clamp, in `axle-compaction-reliability.mjs`.
2. Tool-result clip and stale-result stub in the transcript write path the compaction patch already wraps.
3. Routine turns use an isolated session plus the checkpoint (`handlers.js` card-session default becomes opt-in for interactive card work; sweep and stall pass `sessionClass: routine`).
4. Stall fingerprint in `sweep.js`: skip `directives.create` when `(cardId, rule, list, state revision, latest comment id)` matches the previous wake. The merge-while-unhandled behaviour stays.
5. Single mention path per post id.
6. `cache_hit_ratio` on the spend routes. `byPersona.scheduled` for job-only rows.

Acceptance: a synthetic card session with three 100k tool results replays under `inputHardTokens`. A second identical stall creates no directive. A heartbeat log line shows `sessionClass: heartbeat` and a prompt under the hard cap.

### Phase 3 — schema diet and eval lock

Persona tool filters down to the interactive target (≤ 80) and the routine target (≤ 40). Axle MCP `routine` profile for harnesses. Prefix-stability test. Sealed eval (below) required before `hardStop: true`.

## Success criteria

On the `hub-agents` key, after phase 2, measured on spend logs rather than on the gateway's own estimate:

- Median input tokens per call ≤ 40,000.
- p95 ≤ 80,000.
- Cache hit ratio ≥ 0.5 of input tokens on interactive sessions that have already compacted once. Phase 0's first day is the baseline; this number is not a gate until the baseline exists.
- A sealed task set (section below) passes at the same rate as a run with today's 164k plateau.
- Posters do not see a context-management instruction. Compaction failures stay on `component: "axle_compaction"`.
- Share of tokens with neither `agent:<seat>` nor `job:` ≤ 10%.

40,000 is the product target. If phase 0 shows tool schemas alone above 40,000, phase 3 is required to hit it and phase 2's gate is the hard cap (80,000) plus "history ≤ 20,000".

## Risks

| Risk | What to watch | Reversal |
|---|---|---|
| The input cap hides the instruction the seat needs | Sealed tasks fail after compaction | Raise that persona's `inputTargetTokens`. The checkpoint format is the first thing to widen, not the raw transcript. |
| `contextTokens` is read as the output window | `insufficient_output_budget` in the gateway log, the 2026-10-06 failure mode | Put the cap only in the preflight budget. Leave `contextWindow` and `maxTokens` as they are. Phase 1 rolls the hub first. |
| Flash cannot call tools | Empty completion or malformed tool call on the fixture | Routine model stays `litellm/default`. |
| Isolated stall sessions lose a decision that lived only in the transcript | A card moves backward or repeats work | The checkpoint gains that field. The card's `card-state.v1` remains the source of truth; the transcript does not. |
| A tool filter drops a tool a skill names | The seat reports the tool missing | Add it to that persona's filter. The 350 cap still bounds the result. |
| `hardStop` at $3,000 halts the hub mid-incident | `budget_exceeded` 429 | Phase 3 only, after the median is at the target. `hardStop` stays false until then. |
| Prefix cache stays cold because the tool list still changes mid-session | `cache_hit_ratio` near 0 after phase 2 | Freeze the tool list for the life of the session; a filter change applies on the next session. |

## Test and eval

Smallest test first, per phase.

**Phase 0.** Unit test that the log line's token parts sum to `promptTokens` on a fixture request. No live call.

**Phase 1.** Helm render: a hub-shaped values file emits `contextTokens: 80000` on `Auto` and `default` and does not change `contextWindow`. Existing `compaction-reliability` test: `effectiveTurnBudget` for `litellm/default` at a declared 1,048,576 returns the hard cap once that clamp exists; until the image changes, a chart test only checks the rendered catalog.

**Phase 2.**

- `compaction-reliability.test.mjs`: target 40,000 and hard 80,000; a `default` model is clamped; under the target the turn is deferred; at the hard cap it blocks.
- Transcript fixture: three tool results over 8,000 characters, second turn's stored history contains one full result and two stubs.
- `sweep` test: two stalls with the same fingerprint enqueue one directive.
- Mention test: one post id produces one session key.

**Phase 3 eval.** A sealed set of ten transcripts, checked into `services/gateway-image/patches/compaction-reliability/fixtures/` (no live tenant data): a short human mention, a long thread at the old plateau, a card stall with a large `planka_list_comments` result, a heartbeat, a cron digest. Each fixture records the expected tool call (or "no call" for the duplicate stall) and a list of identifiers that must survive compaction (card id, path, commit sha). Grade: the identifier list is present, the expected tool is the one called, and the prompt token count is ≤ 40,000 (≤ 80,000 for the long-thread fixture's first compacting turn). Run it in CI next to the existing compaction test. A fixture that fails on quality blocks `hardStop`.

Compare cost on the same fixtures with today's share (0.65 of 252,000) and with the target. The report is median input tokens and the identifier check, not a model-quality score from a second model.

## Decisions

| Decision | Why |
|---|---|
| The budget is input tokens per turn, not a fraction of the model window | 65% of a 252k clamp is the current plateau. The window is a ceiling. |
| 40,000 target, 80,000 hard cap | 40,000 is the product goal. 80,000 is the first cap that still leaves room for schemas phase 0 has not measured yet. |
| Routine work is a fresh session; a human thread is not | The product promise is that a person never restarts a thread. Sweeps and heartbeats are not that thread. |
| `hardStop` stays off until the median holds | A hard stop at the current token size turns a cost bug into an outage. |
| Leaf/flash for cheap loops only after a tool-call fixture passes | The 2.5 Flash malformed-call failure is already in the repo. |
| Axle MCP's 152 tools and the gateway's hundreds of schemas are separate diets | They are different processes. The `hub-agents` key is the gateway. |

## Open

1. Phase 0's split (system vs tools vs history) decides whether phase 1's catalog cap is enough or phase 3 has to land in the same release.
2. Whether `litellm/leaf` is served on every tenant key. If it is not, the routine alias is `litellm/gemini-2.5-flash` and the allowlist has to include it (compaction already hops when it does not).
3. When to set `max_budget`. Proposed: the billing window after the median is ≤ 40,000, hub admin confirms.

## Non-goals

- Changing the seat chain for human conversation.
- Per-customer budgets or names in this design. Tenant overrides are the spoke values keys above.
- Merging this document's recommendations in the same pull request as the code. Implementation is a later pull request per phase, each one reversible on its own.
