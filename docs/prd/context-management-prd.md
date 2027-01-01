# Context management PRD: control and monitor session context

| Field | Value |
|---|---|
| Product | Automatic control of what an Axle gateway sends on each model call, and the telemetry that shows whether that control is saving money. Every hub and every spoke. A person never starts a new thread, runs `/compact`, or trims a tool result. |
| Status | approved v0.1 (Casey 2026-11-20, #hub-ops post nejadzaf9tgwb8cs59bqqda6mh; 40k input-token target and 80k hard cap accepted as written). Amended 2026-12-25 (owner decision on #2758): Tool Search is the standing tool surface (CM-D8) and the rollout order in section 8 changes; the target and the hard cap are unchanged. `docs/prd/**` is merge class A. This pull request is docs only. |
| Author | Hub-admin session, from Casey's 2026-11-20 ask in `#cost-management` (post `5ypmk95453yym8frig5kbbxerr`) and the same-day gateway audit |
| Date | 2026-11-20 |
| Ask | "Create a context management PRD that controls and monitors the session context to save money. We may have done something similar in the legacy GCP project." |
| Parent | [Budget control plane](budget-control-plane.md); [model matrix](model-matrix-prd.md) (`compactor`, `leaf`); an earlier change compaction reliability |
| Companions | [Audit](../design/context-management.md) (file-level current state); [session compaction runbook](../runbooks/session-compaction.md); [tenant spend](../runbooks/tenant-spend.md); legacy [cache bloat](https://github.com/your-org/gcp-admin-docs/blob/main/docs/architecture/cache-bloat-management.md) and [gateway performance](https://github.com/your-org/gcp-admin-docs/blob/main/docs/architecture/gateway-performance.md) |
| Cost estimate | This document: no runtime change. Phase 0 is a log line and a spend field. The run-cost goal is the operator's measured ~170k input tokens per hub-agent call moving to ~30–40k, on the same work. |

The operator report that opened the audit (not re-queried here): the shared `hub-agents` key, Fireworks `glm-5p3`, about $2,064 month-to-date, about 170k tokens per call, about 193M tokens over 1,128 calls in about 47 hours, almost all of it re-sent input.

## Executive summary

A busy hub session sits near **164,000 input tokens** because compaction is 65% of a 252,000-token Auto clamp and runs after the call that crossed the line. The next call resends that plateau. Tool schemas, bootstrap, and old tool results ride along. Heartbeats and `litellm/default` (`glm-5p3`) are not under that clamp at all.

This PRD sets one operating point for every tenant: **40,000 input tokens** is the target a turn should sit under, **80,000** is the hard cap that compacts before the model is called. The model window stays a ceiling. Routine wakes (heartbeat, cron, sweep, stall, unblock) get a fresh session and a short checkpoint. A human thread stays one session and is compacted in place. Monitoring is a per-turn split (system, tools, history, cache hit, dollars) plus an alert when the median drifts, not a weekly script that edits config.

The August 2026 GCP fleet already had this shape: safeguard compaction on a cheap model, cache-aware tool pruning, a probe, and a weekly keep/watch/tune loop. Several of its knobs were deleted when OpenClaw 2026.8.1 rejected them. The current spoke chart `appVersion` is 2026.10.35. Axle keeps the cheap compaction model and the "do not tell the user" rule, and drops the byte sizes, the schema-rejected keys, and the VM runbooks.

## 1. Problem and goals

People pay `turns × resident context`. The resident context on a hub-agent call is large enough that the bill is almost all repeated input. Starting a new thread is the workaround. It is not a product.

| Goal | Evidence of success |
|---|---|
| G1 A person never manages context | No reply contains `/compact` or `/new`. Compaction failures stay on `component: "axle_compaction"`. |
| G2 A turn has an input budget | Median input tokens per `hub-agents` call ≤ 40,000. p95 ≤ 80,000. Same bar on a spoke once that spoke rolls the chart. |
| G3 Routine work does not inherit a long transcript | Heartbeat, cron, sweep, stall, and unblock log `sessionClass: routine` and a new session key. A human Mattermost or Teams thread keeps its key. |
| G4 The stable prefix is cacheable | Token-weighted cache hit rate is reported. After the first compacting turn of an interactive session, the hit rate is at least half of input tokens, or the dashboard says the prefix changed and why. |
| G5 Spend is attributable | Tokens with neither `agent:<seat>` nor `job:` are ≤ 10% of the key. Scheduled work is visible as scheduled, not as "unattributed". |
| G6 The safety net is visible | Compaction count, tokens before and after, timeouts, and emergency truncates are on the same surface as the token median. A drift alert fires before the monthly soft budget. |

## 2. Non-goals

- Changing the model a person talks to. The seat chain stays. Routine turns move to a cheap alias only after a tool-call fixture passes.
- A hard `max_budget` stop in this PRD's first release. [Budget control plane](budget-control-plane.md) owns the key cap. Context control has to hold before a hard stop is safe.
- Per-customer numbers, names, or secrets. Overrides are tenant and persona keys.
- Porting VM scripts (`kubectl` secret edits, `~/.openclaw` paths, a Monday post to `#models`) onto Axle.
- Editing this behaviour in the same pull request as the PRD.

## 3. Current state

The file-level audit is [docs/design/context-management.md](../design/context-management.md). The rows below are the product facts that PRD depends on.

| Area | Today | Gap |
|---|---|---|
| Auto budget | Image clamp 252,000 tokens for `litellm/Auto` and the economy/performance aliases. Compact at 65% (~164k). Under the cap the compact is deferred, so the crossing call still sends the full prompt. `AXLE_COMPACTION_PROACTIVE_SHARE` exists and the chart does not set it. | The plateau is the bill. `litellm/default` (1,040,000-token catalog window on the hub) is not clamped. |
| Catalog | Fleet `hub/agents-values.yaml` replaces the chart catalog. Hub `Auto` is `contextWindow: 500000` with no `contextTokens`. Chart default `contextTokens: 252000` applies only when a tenant does not replace `catalog`. | A values-only cap has to be written into the fleet catalog entry, not only the chart default. |
| Sessions | Human thread: one long session, 1,440-minute idle reset. Card, sweep, stall: `agent:<persona>:card:<cardId>`. Mention: `agent:<persona>:mention:<threadId>`. `hub_conversation`: a new id. Heartbeat: the main session, on `litellm/default`. | Routine wakes append to a long transcript. The gateway channel and the mention router can both run a turn for one post. |
| Tool results | No clip before append. Compaction keeps the last three user turns verbatim. | Spend reports, thread dumps, and board listings stay until those turns age out. |
| Tool schemas | Axle MCP advertises 152 tools to a hub-admin session with writes on. That catalog is not mounted on the gateway. Gateway seats expand MemPalace (45 tools, filter empty), MemPalace legacy, and per-seat Planka globs. Historical warm count on `main`: 388, later capped at 350. A 45-tool turn was ~24k prompt tokens. | Schemas are paid on every call. Phase 0 has to split them from history before a threshold change is declared a success. |
| Prompt order | No Axle control. Fireworks prefix cache is automatic. The proxy can price `cached_tokens` and does not emit a hit rate. | A volatile byte at the front of the prefix wastes the cache. Anthropic `cache_control` does not apply to this model. |
| Wake text | Mention and sweep messages are short (8,000-character cap). The model is then told to read the card and the thread with tools. | The injection budget is "whatever the tool returns", stored on the session. |
| Dedupe | Same Mattermost post id is stored once. A `card.stall` merges only while an earlier event is still unhandled. | A handled stall whose card did not change can wake the model again. |
| Money | Hub `hardStop: false`, `monthlyUsd: 3000`, soft alert at 80%. No per-turn token cap, no per-session ceiling. `agent:heartbeat` and `agent:cron` are not personas, so they fall into `byPersona.unattributed` even with a `job:` tag. | Half the chart can read "unattributed" while the job tag already knows the cause. The soft alert fires at $2,400, after a $2,064 month is already spent. |

## 4. Legacy GCP and OpenClaw

Read on 2026-11-20 from `your-org/gcp-admin-docs` and `your-org/infra-config`. `your-org/openclaw-seed` is not on `REPOS_ALLOWLIST`. The skill files named below are described by the architecture pages and were not opened.

| Lead | What it is | Verdict |
|---|---|---|
| `gcp-admin-docs` `docs/architecture/cache-bloat-management.md` (status live 2026-08-14) | Two caches: provider prefix cache (good when stable) and transcript bloat (the bill). Cost shape `turns × resident context`. Fleet compaction: safeguard, `litellm/gemini-2.5-flash`, 600s, `maxActiveTranscriptBytes` 8mb (2mb on one canary), `maxHistoryShare` 0.5 (0.35 canary), `recentTurnsPreserve` 3 (2 canary), `truncateAfterCompaction`. Context pruning `mode: cache-ttl`, ttl 5m, `keepLastAssistants` 3, `minPrunableToolChars` 12000 (8000 canary), `softTrimRatio` 0.3, `hardClearRatio` 0.5. KPIs: tokens/request mean and p95, token-weighted cache hit, tool-result bytes, cache-read vs cache-write dollars, turns per session, compaction success vs timeout. Probe `fleet-cache-bloat-probe.sh` emits `brain.cache_bloat` with HEALTHY / DEGRADED / UNHEALTHY. Weekly loop: KEEP / WATCH / TUNE / ROLLBACK. August 2026 baselines: hub ~54.7k mean tokens/session (p95 ~202k, cache hit ~0.34); one spoke ~64.7k mean (p95 ~115k, hit ~0.97). MEMORY hot layer ~12k characters. | **Reusable as the monitoring contract and the pruning idea.** The KPI set, the "do not auto-flip thresholds" rule, the "high tokens with a high cache-read share can be cheap; a cache cliff with tokens down and dollars up is a failure" rule, and the 12k MEMORY target all carry forward. **Obsolete as config:** 8mb is larger than the Axle turn budget (an earlier change moved the byte backstop to 768kb because 2mb fired too late). `maxHistoryShare` and `truncateAfterCompaction` are rejected by OpenClaw 2026.9.5 (`charts/axle-spoke/templates/configmaps.yaml`). The probe's shell paths, Planka board, and `#models` cron do not exist on Axle. |
| `gcp-admin-docs` `docs/architecture/gateway-performance.md` | Separates event-loop latency, process RSS, and token bloat. Compaction must not inherit the chat primary (Opus cascades of several minutes). Same compaction and `contextPruning` JSON as the cache-bloat page, with `notifyUser: true`. Session-directory hygiene (trajectory archives), not prompt diet. Lazy MCP catalog was specified and marked not yet rolled; the image patch that exists parallelises connects and still connects every server inside `getCatalog()`. | **Reusable:** cheap compaction model (Axle already does this); do not treat RSS hygiene as context control; do not connect MemPalace on a turn that will not call it. **Obsolete:** `notifyUser: true` (Axle sets false on purpose); VM `du`/`openclaw sessions cleanup` runbooks; the parallel-connect patch is not a schema diet. Axle has no equivalent patch under `services/gateway-image/patches`. |
| `infra-config` `vm/openclaw/openclaw.json.template` | The VM seed: compaction block as above, `contextPruning` `cache-ttl` with the four ratio keys, heartbeat owner `main` every 30m, thread and group idle reset 10,080 minutes, direct reset daily. Primary model on that template is an Anthropic id, which is the old hub, not Axle. | **Reusable:** `contextPruning.mode` and `ttl` as the shape to re-validate. Thread idle of seven days shows why a busy thread never reset itself. **Obsolete:** the Anthropic primary, `notifyUser: true`, 8mb, and the ratio keys. The file contains credentials; this PRD does not copy them. |
| `infra-config` `images/openclaw-gateway/oc-config-scrub-2026.8.1.js` | On OpenClaw 2026.8.1 the scrub **deletes** `compaction.truncateAfterCompaction`, `compaction.maxHistoryShare`, and `contextPruning` keys `keepLastAssistants`, `minPrunableToolChars`, `softTrimRatio`, `hardClearRatio`. It leaves `contextPruning.mode` and `ttl` if those keys are present. | **This is why the August standard cannot be pasted onto Axle.** Those four pruning keys and the two compaction keys were already illegal one minor before the gateway Axle ships (2026.9.5). A phase-0 schema check says whether `mode` and `ttl` alone still validate. |
| `openclaw-seed` `skills/hub/fleet-health` (`fleet-cache-bloat-probe.sh`, `fleet-compaction-heal.sh`, `SKILL.md`) | Not read. `gcp-admin-docs` describes `fleet-cache-bloat-probe.sh` and `cache-bloat-weekly-review.sh`. It does not name `fleet-compaction-heal.sh`. Gateway performance names `gateway-session-hygiene.sh` and `gateway-perf-heal.sh`. | **Reference to check** if `openclaw-seed` is added to the allowlist. Do not treat `fleet-compaction-heal.sh` as a spec until someone opens it. Healing compaction by rewriting a live config is the opposite of this PRD: thresholds change by values PR, and the probe only reports. |
| Axle `docs/runbooks/session-compaction.md` and `services/gateway-image/patches/compaction-reliability/` | Live product: 252k Auto clamp, 65% share, model hop, local truncate, no user-facing `/compact`. Card sessions on xAI or OpenAI use the same 252k cap. | **Keep.** This PRD changes the setpoint (40k / 80k) and adds pruning, session class, and metrics. It does not remove the clamp, the hop, or `notifyUser: false`. |

Legacy rule that still governs rollout: compacting or rewriting the system prefix too often drops the cache hit rate and can cost more than the tokens it removed. Phase 2 moves the plateau once. It does not compact on a timer.

## 5. Users and scenarios

- **A person in a hub or spoke channel.** The thread stays one session for as long as they are talking. They never see a context warning. The gateway compacts between their turns when the session is over the target.
- **A persona woken by a card stall or an hourly unblock.** The turn sees the checkpoint (card id, list, state, last decision) and the new event. It does not see last week's tool dumps. If the card revision is unchanged, no model is called.
- **A heartbeat or a pack cron.** Fresh session, cheap model once the fixture passes, input under the hard cap.
- **A hub admin reading Pulse.** One tile: median and p95 input tokens, cache hit rate, dollars per turn, compaction count, by persona and by session class. An alert at 50% of the monthly budget and when the median crosses 80,000.
- **A pack author.** A persona override raises `inputTargetTokens` for one seat. The tool allow list is the schema budget. The validator fails a routine profile over 40 schemas and an interactive profile over 80.

## 6. Control

Defaults apply to every tenant. A spoke values file overrides the tenant. `gateway.context.personas.<id>` or the pack `tools.allow` overrides one seat. Unset means the default.

### 6.1 Input budget

| Knob | Default | Meaning |
|---|---|---|
| `gateway.context.inputTargetTokens` | 40000 | Compact before the next call once estimated input (system + tool schemas + history) crosses this. |
| `gateway.context.inputHardTokens` | 80000 | Block the call, compact, then send. |
| Catalog `contextTokens` on `Auto` and `default` | 80000 | Preflight budget for a gateway that only reads the catalog. `contextWindow` and `maxTokens` stay the real window so output budgeting does not repeat the 200k `insufficient_output_budget` failure. |
| `AXLE_COMPACTION_PROACTIVE_SHARE` | 0.25 until the target knob ships | Existing image env. 0.25 of the clamped budget, and never above `inputHardTokens`. |
| Auto clamp and card subscription cap | unchanged (252,000) | Ceiling. A 500k or 1,040,000 catalog window cannot widen the budget. `litellm/default` joins this clamp at `inputHardTokens`. |

`recentTurnsPreserve` becomes 2 (legacy canary value). Summary cap stays 4,000 characters.

### 6.2 Sessions

| Class | Session | Contents |
|---|---|---|
| Interactive (human channel, human mention, `hub_conversation`) | Existing key. One thread, one session. | Compacted to the target. The mention router and the gateway channel account must not both run a turn for the same post; the router wins when it is enabled. |
| Routine (heartbeat, cron, sweep, fast path, stall, unblock) | Fresh key per wake. | Wake message plus a checkpoint under 2,000 characters: card id, board, list, `card-state.v1` status, last decision line, correlation id. |
| Card work a person is actively driving | The card key, opt-in | Only when the turn is a human follow-up on that card. A stall of an unchanged card does not use it. |

Stall fingerprint, checked before `directives.create`: `(cardId, rule, list, state revision, latest comment id)`. A match skips the model call. Merging events that are still unhandled stays as it is.

### 6.3 Tool results and thread or card payload

| Knob | Default |
|---|---|
| `gateway.context.toolResultMaxChars` | 8000 characters stored on the transcript. The turn that produced the result may see the full payload. The replayed copy is the clip, with the original size in the stub. |
| `gateway.context.keepToolResults` | 1 per tool name. Older results of that tool become a one-line stub. |
| `gateway.context.threadPosts` | 20 most recent posts when a turn reads a thread for context. |
| `gateway.context.cardComments` | State block plus the 5 most recent comments. |
| `contextPruning` | Re-introduce only `mode: cache-ttl` and `ttl: 5m` if `openclaw config validate` on 2026.9.5 accepts them. Do not render `keepLastAssistants`, `minPrunableToolChars`, `softTrimRatio`, or `hardClearRatio` until a schema test says the key exists. The clip and the keep-last knob above are the Axle behaviour either way. |

### 6.4 Tool schemas

| Knob | Default |
|---|---|
| `gateway.memory.mempalace.toolFilter` | `mempalace_search`, `mempalace_get_drawer`, `mempalace_status`. Writes are a per-seat opt-in. |
| MemPalace legacy | Off on routine sessions. |
| Planka on `main` | The seat's own client plus the 22 everyday card tools. The `planka-*__` cross-seat globs leave the always-on list. A child spawn still receives the overlap it has today. |
| Routine turn | The directive's tool list is the tool list for that call. |
| Interactive seat | ≤ 80 schemas after filters. |
| Routine turn | ≤ 40 schemas. |
| Absolute cap | 350, unchanged (provider limit). |
| Axle MCP | Profile `routine` (~30 tools: identity, docs, card read/write, repo read) for cron and webhook harnesses. Profile `full` (the 152) for an interactive hub-admin session. OpenClaw Tool Search in `mode: "tools"` with `tools.codeMode: false`, both set explicitly, is the standing tool surface (owner decision 2026-12-25, #2758). Schema-token savings are no longer pursued through `toolFilter` cuts. |

### 6.5 Prompt order and cheap loops

Stable bytes first: bootstrap identity, skill list, tool schemas. Volatile bytes last: clock, correlation id, token estimate, the new user message, tool results. A tool-list change applies on the next session, not mid-session, so a prefix that cached stays cached.

| Work | Model |
|---|---|
| Heartbeat, cron, compaction, stall, unblock, sweep | `litellm/leaf` if that alias is on the tenant allowlist and the tool-call fixture passes; otherwise `litellm/gemini-2.5-flash` under the same fixture. Until the fixture passes, these turns stay on `litellm/default` and the input cap is the saving. |
| Human conversation, a human mention, `hub_conversation` | The seat chain, unchanged. |
| Coding seat | `litellm/default`, inside the same input budget. |

Gemini 2.5 Flash has a recorded malformed tool-call failure (`docs/status/2026-09-21-agent-memory.md`). That fixture is a gate, not a hope.

### 6.6 What the gateway must not do

- Tell the poster to run `/compact` or `/new`.
- Rewrite the system prefix on a timer.
- Raise `maxConcurrent` or restart the gateway because a session is large.
- Flip a threshold from a cron. Thresholds move by a values pull request.

## 7. Monitoring

One log line and one spend field. No second database.

### 7.1 Per turn

Gateway log `component: "axle_context"` on every completion:

| Field | Meaning |
|---|---|
| `tenant`, `persona`, `sessionClass` | `interactive`, `card`, `mention`, `conversation`, `heartbeat`, `cron`, `routine`, `subagent` |
| `sessionKey` hash | Class plus a hash. The raw key stays in the gateway log the operator already has; the metric label is the hash. |
| `model`, `servedModel` | Id the gateway sent, and the upstream id when the proxy returns it (`glm-5p3` vs `Auto`). |
| `promptTokens`, `cachedTokens`, `completionTokens` | From the provider usage object. |
| `systemTokens`, `toolSchemaTokens`, `historyTokens`, `toolCount` | The split. They sum to `promptTokens`. |
| `compacted` | Whether this turn waited on a compact, and tokens before and after. |
| `cacheHitRatio` | `cachedTokens / promptTokens`. |

Existing compaction events stay: `axle_compaction_deferred`, `axle_compaction_hop`, `axle_compaction_chunk`, `axle_compaction_emergency_truncate`, `axle_compaction_overflow_recover`. Each gains `tokensBefore` and `tokensAfter`.

### 7.2 Spend and the dashboard

`GET /api/fleet/spend` and `GET /api/tenants/:slug/spend` gain, per model and per persona:

- median and p95 `promptTokens` (from spend-log usage, not from the gateway estimate)
- `cacheHitRatio`
- dollars per turn (`spend / requests`)
- compaction count, joined by correlation id where the gateway stamped one

`byPersona.scheduled` is the sum of rows that have `job:` and no seat tag. An alert fires when tokens with neither `agent:<seat>` nor `job:` exceed 10% of the key.

Pulse, on the existing model-usage page ([subscription model usage](../design/subscription-model-usage.md)): a context section with the median, the p95, the cache hit rate, and dollars per turn, for the hub key and for the spoke's own key. No new page in v0.1. A tenant admin sees their spoke. A hub admin sees the hub and the fleet rollup.

### 7.3 Alerts

| Condition | Action |
|---|---|
| Median input tokens over 80,000 for 6 hours on a key | Audit `context.over-target`. One Mattermost line to the ops channel. No config edit. |
| p95 over `inputHardTokens` | Same, severity higher. Means the hard cap is not in force on that gateway. |
| Cache hit ratio under 0.2 for interactive sessions that have already compacted, sustained 24h | Audit `context.cache-cliff`. The weekly note says whether the prefix changed. |
| Compaction timeout or emergency truncate on more than 5% of turns in an hour | Audit `context.compaction-unhealthy`. |
| Soft budget | Alert at 50% and at 80% of `monthlyUsd`. Today only 80% exists. |
| `hardStop` / LiteLLM `max_budget` | Stays off until a billing window has run with the median at the target. Then `max_budget` equals `monthlyUsd`. |

The legacy KEEP / WATCH / TUNE decision is the human reading of these alerts. It is not an automated config write. Session-directory RSS and trajectory archives stay on the gateway-performance side of the line and are out of this tile.

## 8. Rollout

Each phase stops cleanly. Later phases assume the metric from the earlier one.

Reordered 2026-12-25 (owner decision on #2758). After measurement, the next effort goes to session and history clipping (sections 6.2 and 6.3) and per-seat skills allowlists, which is now phase 1. The values phase is now phase 2. `toolFilter` cuts for schema-token savings leave the order: the MemPalace filter and the schema counts in section 6.4 stay as tool policy, not as a rollout phase. Phase 0, the 40,000 target, and the 80,000 hard cap are unchanged.

| Phase | Change | Acceptance |
|---|---|---|
| 0. Measure | The `axle_context` log line and `cacheHitRatio` on the spend routes. No budget change. | One day of hub traffic shows median and p95 split into system, tools, and history, separately for gateway model `Auto` and `default`. |
| 1. Sessions, history clipping, and skills allowlists | Tool-result clip and stale stub (section 6.3). Routine sessions and the stall fingerprint (section 6.2). A skills allowlist on every seat. Target and hard cap in the compaction patch, including `litellm/default`. One mention path per post. `byPersona.scheduled`. | A fixture with three 100k tool results replays under 80,000. A second identical stall creates no directive. Every seat's skills allowlist fits the catalog budget without cut descriptions. |
| 2. Values | Catalog `contextTokens: 80000` on `Auto` and `default` (hub first, then the chart default). `AXLE_COMPACTION_PROACTIVE_SHARE=0.25`. Soft alert at 50%. Heartbeat model moves only if the phase 0 tool-call fixture passed. | Median interactive `promptTokens` ≤ 80,000 within a day of the restart, or the split shows history under 40,000 and names schemas as the rest. No `insufficient_output_budget`. No poster is told to compact. |
| 3. Tool surface and lock | Tool Search `mode: "tools"` and `tools.codeMode: false` set explicitly (CM-D8). Axle MCP `routine` profile. Prefix-stability test. `hardStop` only after the median holds and the hub admin says so. | Sealed eval below passes. Median on the `hub-agents` key ≤ 40,000. |

If phase 0 shows tool schemas alone above 40,000, phase 1's gate is the 80,000 hard cap and history ≤ 20,000. The 40,000 median waits for phase 3.

Spoke chart values roll with the spoke sync. The image clamp, the clip, and the session class roll with the gateway image pin. A tenant on the previous image keeps today's 65% behaviour. That is the rollback: unpin the image, revert the catalog `contextTokens`.

## 9. Success metrics

On the `hub-agents` key, from spend logs, after phase 2 (phase 3 if schemas dominate):

| Metric | Target |
|---|---|
| Median input tokens per call | ≤ 40,000 (from ~170,000) |
| p95 input tokens | ≤ 80,000 |
| Cache hit ratio on an interactive session after its first compact | ≥ 0.5, or a recorded reason the prefix cannot be stable |
| Sealed task pass rate | Same as a run at today's 164k plateau |
| User-visible context instructions | Zero |
| Tokens with neither seat nor job tag | ≤ 10% |

Quality is the sealed set in section 10, not a second model's opinion.

## 10. Test and eval

**Phase 0.** The log line's parts sum to `promptTokens` on a fixture request. No live model call.

**Phase 1.** `compaction-reliability` tests: target 40,000, hard cap 80,000, `litellm/default` clamped, defer under the target, block at the hard cap. Transcript fixture: three oversized tool results become one full result and two stubs. Sweep test: two stalls with one fingerprint enqueue one directive.

**Phase 2.** Helm render: `contextTokens: 80000` on `Auto` and `default`, `contextWindow` unchanged.

**Phase 3.** Ten sealed transcripts under `services/gateway-image/patches/compaction-reliability/fixtures/`, with no live tenant data: a short human mention, a long thread at the old plateau, a stall with a large comment listing, a duplicate stall, a heartbeat. Each names the expected tool (or no call) and the identifiers that must survive (card id, path, commit). Grade: identifiers present, expected tool called, prompt tokens ≤ 40,000 (≤ 80,000 on the long thread's first compacting turn). A quality failure blocks `hardStop`.

The same fixtures are costed at today's 0.65 × 252,000 setpoint and at the target. The report is median input tokens and the identifier check.

## 11. Decisions

Casey approved this document on 2026-11-20 in Hub Mattermost `#hub-ops` (post `nejadzaf9tgwb8cs59bqqda6mh`: "proceed with your recommendations across all active projects"). CM-D1 through CM-D7 are accepted as written. The 40,000 input-token target and the 80,000 hard cap are CM-D1.

| ID | Decision |
|---|---|
| CM-D1 | The budget is input tokens per turn (40,000 target, 80,000 hard cap). A fraction of the model window is only a backstop. |
| CM-D2 | Routine wakes use a fresh session. A human thread does not. |
| CM-D3 | Tool-result clipping is Axle behaviour. The August 2026 ratio keys are not rendered until a 2026.9.5 schema test accepts them. |
| CM-D4 | `hardStop` stays false until the median holds and the hub admin confirms. |
| CM-D5 | A cheap model for routine turns waits on a tool-call fixture. The input cap does not wait. |
| CM-D6 | The probe reports. It does not edit config. |
| CM-D7 | Axle MCP's 152 tools and the gateway's schema list are separate diets. The `hub-agents` key is the gateway. |
| CM-D8 | Added 2026-12-25 (owner decision on #2758). Tool Search `mode: "tools"` and `tools.codeMode: false` are the chart standard, both set explicitly. An empty `{}` is refused. The gateway reported to use Code Mode (#2621) is checked or exempted first. This records the standard; the chart change is separate work. |

## 12. Open questions

1. Phase 0's split (system vs tools vs history, Auto vs `default`) decides whether phases 1 and 2 are enough or phase 3 ships in the same release.
2. Does OpenClaw 2026.9.5 accept `agents.defaults.contextPruning` with only `mode` and `ttl`? The 2026.8.1 scrub deleted the other keys and left these two. A schema test answers it. Until then they are not rendered.
3. Is `litellm/leaf` on every tenant allowlist? If it is not, the routine alias is `litellm/gemini-2.5-flash`, which the compaction chain already falls off of when the key rejects it.
4. When does `max_budget` turn on? Decided 2026-11-20 as written (same `#hub-ops` post; CM-D4): the billing window after the median is ≤ 40,000, and the hub admin confirms.
5. `openclaw-seed` `skills/hub/fleet-health`, including whether `fleet-compaction-heal.sh` exists and what it changes. Unreadable from this session (`REPOS_ALLOWLIST`).

## 13. Sources

- Axle audit: [docs/design/context-management.md](../design/context-management.md).
- `services/gateway-image/patches/compaction-reliability/`, `docs/runbooks/session-compaction.md`.
- `charts/axle-spoke/values.yaml`, `charts/axle-spoke/templates/configmaps.yaml`.
- `services/sidecar/src/handlers.js`, `services/sidecar/src/modelchain.js`, `services/control-api/src/conversations.js`, `services/control-api/src/sweep.js`, `services/control-api/src/mention-queue.js`, `services/control-api/src/spend.js`, `services/mcp-axle/src/edge.js`.
- `your-org-fleet` `hub/agents-values.yaml`, `llm/models.yaml`. `agent-packs` `hub/defaults/agents.local.json5`.
- `your-org/gcp-admin-docs` `docs/architecture/cache-bloat-management.md`, `docs/architecture/gateway-performance.md` (main, read 2026-11-20).
- `your-org/infra-config` `vm/openclaw/openclaw.json.template`, `images/openclaw-gateway/oc-config-scrub-2026.8.1.js`, `images/openclaw-gateway/patch-mcp-lazy-connect.py` (main, read 2026-11-20).
- Not read: `your-org/openclaw-seed` (not on `REPOS_ALLOWLIST`). Named there by the operator, and only partly described by gcp-admin-docs: `skills/hub/fleet-health/fleet-cache-bloat-probe.sh`, `fleet-compaction-heal.sh`, `SKILL.md`.

## 14. Changelog

- 2026-11-20 — approved v0.1. Casey, `#hub-ops` post `nejadzaf9tgwb8cs59bqqda6mh`: CM-D1 through CM-D7 accepted as written, including the 40,000 input-token target and the 80,000 hard cap. Section 12 item 4 is decided with its written proposal. Items 1, 2, 3 and 5 stay open.
- 2026-12-25 — amended for the owner decision on #2758. Section 6.4: Tool Search `mode: "tools"` with `tools.codeMode: false` is the standing tool surface, and schema-token savings are no longer pursued through `toolFilter` cuts. Section 8: session and history clipping and per-seat skills allowlists become phase 1, the values phase becomes phase 2, and phase 3 sets the tool surface; the phase numbers cited in sections 4, 8, 10 and 12 follow. CM-D8 added. CM-D1 through CM-D7, the 40,000 target, and the 80,000 hard cap are unchanged.
