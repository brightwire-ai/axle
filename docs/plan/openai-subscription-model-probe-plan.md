# OpenAI subscription model probe: implementation plan

| Field | Value |
|---|---|
| Status | draft (P0 research) |
| Author | The hub runner, 2026-11-02 |
| Reviewer(s) | `reviewer` (routine `docs/**`); Casey (Class B: this plan's PR needs one human decision) |
| PRD | none: hub finding `your-org/fleet-repo#1202`; single-feature plan |
| Date | 2026-11-02 |
| Cost estimate | dev: USD 120, about 6 runner cards · run: under USD 1/month fleet-wide (section 7) |

## 1. Summary

When a spoke is signed into the OpenAI subscription, the sidecar puts `openai/gpt-5.6-sol` at the front of every eligible planning seat's model chain as soon as `models.authStatus` shows the sign-in healthy. Nothing ever proves that the model serves a real turn for that account: the first evidence of a dead or unsupported subscription model is a failed user-visible turn. This plan adds a **model probe** — one bounded, tool-less, no-deliver turn through the gateway's own `agent` RPC, run on the configured subscription model as a run-scoped override — and gates the chain reconciler on its result: the OpenAI rung is admitted only after a fresh `served` probe, and an explicitly failed probe takes it off at once. The probe runs automatically after each OpenAI sign-in, refreshes on a validity window, and is available on demand as a `model-auth-probe` directive from the hub sign-in dialog.

Scope guardrails fixed by the opening card: no fleet values change (the chart defaults are on; no per-spoke opt-in), no model pin (the probe names no model id of its own and writes nothing to the overlay, the pack, or the catalog), and no spoke restart (everything rides existing hot paths: the model-auth lane, the status reporter tick, and the overlay hot reload).

## 2. Current state (verified 2026-11-02, axle main `14e660c`)

| Area | Today | Source |
|---|---|---|
| Chain lead | A signed-in OpenAI subscription puts `openai/gpt-5.6-sol` at the front of each eligible planning seat's chain (`chain(seat) = [xai] + [openai] + base`); the rung comes off on sign-out or an auth disable | `brightwire-ai/axle:services/sidecar/src/modelchain.js` |
| "Signed in" test | `signedInProviders`: an OAuth/token profile with status `ok`/`expiring` not disabled for auth. No turn is ever run against the model; availability is never measured | `brightwire-ai/axle:services/sidecar/src/modelchain.js` |
| OpenAI model config | `sidecar.modelAuthChain.openaiModel: openai/gpt-5.6-sol`; `xaiModel: xai/grok-4.7`; the xAI rung alone is gated (tool count vs `xaiToolCap: 350`, `xaiWhenToolCountUnknown`); the OpenAI rung has no gate | `brightwire-ai/axle:charts/axle-spoke/values.yaml` |
| Env wiring | `AXLE_SUBSCRIPTION_MODEL_OPENAI` (default `openai/gpt-5.6-sol`), reporter every `AXLE_MODEL_AUTH_STATUS_SECONDS` (300 s), lane timeout 900 s | `brightwire-ai/axle:services/sidecar/src/config.js` |
| Removal debounce | A provider missing from status leaves a chain only after 3 answers in a row (`dropAfterTicks`); an auth/auth_permanent disable drops at once (`deadProviders`); changes apply as one overlay merge-patch behind an idle gate, hot reload, never a restart | `brightwire-ai/axle:services/sidecar/src/modelchain.js` |
| Bounded-turn machinery | The `run-turn` handler already drives one bounded turn on the gateway `agent` RPC: a per-run model override, `deliver: false`, timeout + grace with `chat.abort`, the directive id as idempotency key, pack-scoped tool bounds | `brightwire-ai/axle:services/sidecar/src/handlers.js` |
| Directive lane | A second lane (`axle.dev/model-auth-directive`) with exactly four types: login, logout, refresh, clear-cooldown; at most one at a time; the Control API validates types, params and results, and a hub admin may dispatch model-auth directives (MS01) | `brightwire-ai/axle:services/sidecar/src/modelauth.js`, `brightwire-ai/axle:services/control-api/src/modelauth.js` |
| Status surface | The reporter PUTs per-agent provider status (health windows, usage windows, `usageRecord`) every 300 s and after each lane directive, capped at 30 KiB; the Control API serves `GET /api/tenants/:slug/model-auth` and `GET /api/fleet/model-auth` | `brightwire-ai/axle:services/sidecar/src/modelauth.js`, `brightwire-ai/axle:services/control-api/src/app.js` |
| OpenAI failure handling today | `401 invalidated oauth token` and revoked refresh tokens become `auth_permanent` (disabled until re-sign-in); a wham `blockedUntil` caps billing disables; the primary is not probed during a billing window. All of this reacts to a failed turn; none of it prevents the chain from leading with a model the account cannot serve | `brightwire-ai/axle:services/gateway-image/patches/subscription-quota-cooldown/README.md` |
| xAI counterpart | xAI quota text and 401 are classified into failover reasons, and per-profile usage (`tokensByAgent`, `fallbacks`) is recorded — the OpenAI lane has no equivalent positive check | `brightwire-ai/axle:services/gateway-image/patches/xai-usage-failover/README.md`, `brightwire-ai/axle:services/gateway-image/patches/usage-oauth-record/README.md` |
| Turn budget | `gateway.cardSubscriptionGuard: "1"` compacts a card session before an xAI or OpenAI call at 65% of the 252k allowance; the catalog's `Auto` entry carries `contextTokens: 252000` as the budgeting cap | `brightwire-ai/axle:charts/axle-spoke/values.yaml` |
| Gateway image | Manifest `version: 1`, `OPENCLAW_VERSION: "2026.9.5"`; every OpenClaw patch carries a smoke `grep` marker in `smoke:` (e.g. the xai-usage-failover markers), so a gateway-side change is never marker-less | `brightwire-ai/axle:services/gateway-image/build.yaml` |
| Plan tier | `plan` is the Sol subscription chain (`openai/gpt-5.6-sol`, then `litellm/default`), billing `subscription`; a subscription covering Sol does not cover Astra, so tier coverage is model-specific, not account-wide | `brightwire-ai/axle:services/sidecar/src/model-tiers.js` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Does the gateway `agent` RPC result name the model that actually served the turn? | A probe must distinguish "the subscription model served" from "the turn succeeded on a fallback"; otherwise a dead rung passes the probe | **No.** Answered 2026-11-15 (OP04) from the openclaw@2026.9.5 build-context anchor corpus (`services/gateway-image/patches/**`, machine-checked against the pristine package by the image build's `apply.sh --check`): the final `agent` response carries `status`/`summary`/`stopReason`, `result.payloads` and `result.meta` (`durationMs`, `agentMeta` `usage`/`lastCallUsage`) — enumerated by the dist-informed sidecar readers `brightwire-ai/axle:services/sidecar/src/handlers.js` (`replyOf`/`usageOf`), `verifyturn.js`, `run-subagent` — and `agent.wait` (`run-wait-*.mjs` `waitForAgentRunReply`) answers `status`/`replyText`/`endedAt`/`stopReason`/`livenessState` (`patches/async-session-reply/async-session-reply.mjs`); none names the serving model. The served identity exists only inside the run — `agent-runner.runtime-*.mjs`'s final fallback cycle returns `resolved: { provider: fallbackCycleState.attemptedRuntimeProvider, model: fallbackCycleState.attemptedRuntimeModel }` (`patches/compaction-reliability/patch.py` anchor) and the embedded agent's settle path knows `input.provider`/`input.modelId` (`patches/usage-oauth-record/patch.py` anchor) — while `model-fallback-runner-*.mjs`'s `runObs` records only `requestedProvider`/`requestedModel` (`patches/session-pin-fallback/patch.py` anchor). Corroborated: per-profile model usage had to be recorded through the auth store (`usage-oauth-record`), and the legacy `auto-router-visibility` patch existed to append the selected model to the reply because the result never named it. OP04 adds the patch `services/gateway-image/patches/model-probe-serving-attribution/`: the settle path stamps `agentMeta.axleServed = { provider, model }`, which the result's `meta.agentMeta` already serializes (the same source the sidecar surfaces as `usage.cost` on `deliver: false` turns) | answered (OP04 patched) |
| Q2 | Does the wham snapshot in `models.authStatus` (usage windows) already imply the model is served, making a turn unnecessary? | Decides whether a real turn is needed at all, or a cheaper read suffices | The snapshot carries percent-used and reset only; nothing about model availability (`brightwire-ai/axle:services/gateway-image/patches/usage-oauth-record/README.md`, `subscription-quota-cooldown` hunk on wham) — a turn is needed | answered |
| Q3 | What did `your-org-fleet#1202` observe (spokes, symptom, duration)? | Frames the acceptance test and may re-scope the plan | Not readable from this checkout (the runner may not fetch the fleet repo); arrives with the human review of this draft | blocked-human |
| Q4 | Can a probe run while a seat session is live, without waiting on the idle gate? | A probe on a 12-hour window must not queue behind long sessions | Probe turns are their own session (`agent:<id>:model-auth-probe:<directiveId>`-shaped keys, same convention as run-turn) and the gateway runs turns concurrently per seat; only the overlay *write* needs the idle gate (`brightwire-ai/axle:services/sidecar/src/modelchain.js`, `handlers.js`) | answered |
| Q5 | Does a ~10-token probe turn move a wham window or trip a rate limit? | The probe must stay cheaper than the risk it retires | Unknown from the axle side; bounded by `minIntervalSeconds` (default 1 h) and a skip when a window reads exhausted — measure on the canary in OP06 | open |

### 3.2 What was read

- `brightwire-ai/axle:charts/axle-spoke/values.yaml` — `sidecar.modelAuthChain` (models, xai tool gate, no OpenAI gate), `gateway.cardSubscriptionGuard`, the model catalog budget entries.
- `brightwire-ai/axle:services/gateway-image/build.yaml` — image manifest and the smoke-marker convention every OpenClaw patch follows.
- `brightwire-ai/axle:services/sidecar/src/modelchain.js` — chain semantics: eligibility, debounce, dead providers, hot-reload apply, state file.
- `brightwire-ai/axle:services/sidecar/src/modelauth.js` — the lane, the login wizard flow, the reporter PUT and its caps.
- `brightwire-ai/axle:services/sidecar/src/config.js` — model-auth env keys and defaults.
- `brightwire-ai/axle:services/sidecar/src/handlers.js` — run-turn: the bounded-turn machinery the probe reuses.
- `brightwire-ai/axle:services/sidecar/src/model-tiers.js` — the `plan` tier and model-specific subscription coverage.
- `brightwire-ai/axle:services/control-api/src/modelauth.js`, `directives.js`, `app.js` — lane typing, validation, hub-admin dispatch scope.
- `brightwire-ai/axle:services/gateway-image/patches/subscription-quota-cooldown/README.md`, `xai-usage-failover/README.md`, `usage-oauth-record/README.md` — what failure handling exists today and why it is reactive only.

### 3.3 Findings that change the plan

- The OpenAI rung is the only subscription rung with **no admission gate** (xAI has the tool cap); the probe fills exactly that hole and lands in the reconciler next to the xAI gate (section 4).
- The probe needs no new turn machinery: run-turn already provides the per-run model override, no-deliver bound, timeout and idempotency (section 4, OP01).
- If Q1 finds the `agent` result does not name the serving model, the attribution fix is a gateway-image patch and must carry a smoke marker in `build.yaml` like every other patch (OP04).
- The state file already exists (`.axle-model-chain.json`) and is the right home for the probe record: overlay-writable, survives restarts, backed up with the overlay (section 4).

### 3.4 Exit

plan_ok. The design stands either way Q1 resolves (OP04 is conditional). Q3 is decision-blocking only for acceptance wording, not for the build; it is asked once at review.

## 4. Target design

A **probe** is one bounded turn on the gateway `agent` RPC:

- **Model**: the provider's configured subscription model (`sidecar.modelAuthChain.models.openai`), applied as a **run-scoped override** exactly as run-turn applies its budget-lane override. It is never written to the overlay, the pack, the fleet catalog, or any seat — this plan pins no model and changes none of the existing pins.
- **Turn**: fixed literal prompt (~10 tokens, e.g. `Reply with the single word: ready.`), no tools, `deliver: false`, timeout 120 s (default) with abort on expiry, idempotency key = the originating directive id (auto probes use a sidecar-minted id). The probe turn runs under `gateway.cardSubscriptionGuard` like any other OpenAI call; no special casing.
- **Outcome**: `served` (the turn completed on the subscription model), `served-on-fallback` (completed, but a different model served — a soft failure), or `failed:<reason>` (auth, billing, rate_limit, timeout, rpc). Outcomes carry latency; no reply text, account email, or URL ever leaves the sidecar (`scrub` and `localModelAuthResult` conventions).
- **Session**: probe sessions use `agent:<agentId>:model-auth-probe:<segment>` keys; they are ordinary sessions, expire by the profile's session idle policy, and never deliver anywhere.

**Triggers**:

1. **After sign-in**: a successful `model-auth-login` for openai runs one probe before the reporter tick that would otherwise reconcile the rung in.
2. **Validity window**: the reconciler admits the openai rung only while a probe record `outcome: served` is younger than `validityHours` (default 12). The reporter tick (every 300 s) schedules a refresh probe when the record is stale and openai is signed in — bounded by `minIntervalSeconds` (default 3600) between probes and a skip while any usage window reads exhausted.
3. **On demand**: a new lane directive `model-auth-probe` (params: `provider`, optional `agentId`) dispatched from the hub sign-in dialog by a hub admin (same MS01 scope as the other model-auth directives).

**Chain gate** (in `ModelChainReconciler`):

- Admission: `openai` is prepended only when the provider is signed in **and** the probe record is `served` and fresh. A spoke with no record yet (first rollout with an existing sign-in) gets its probe on the first tick, so the rung appears minutes later, not never.
- Failure: `failed:auth` or `failed:billing` removes the rung immediately (the same semantics as `deadProviders` — explicit evidence, no debounce). Transient failures (`timeout`, `rpc`, `served-on-fallback` twice in a row) keep an existing rung but block adding one until a pass; the ordinary `dropAfterTicks` debounce is untouched.
- Records live in the existing state file: one bounded object per provider (`{ outcome, at, latencyMs, reason? }`), overwritten in place.

**Status surface**: the reporter PUT's openai provider entry gains `probe: { at, outcome, latencyMs? }` (inside the existing 30 KiB cap, dropped last by `capBody`'s shrink order); every probe posts one `sidecar.model-auth.probe` audit event and a scrubbed log line. The hub sign-in dialog and the Pulse model-auth view read the same field.

**No-restart guarantee**: a probe is a turn, not a lifecycle action. Chain changes stay overlay hot reloads behind the idle gate; nothing in this plan issues or requires a `restart` directive, and rollout of the sidecar image is the fleet's routine digest bump — no spoke-specific values change, no per-spoke opt-in, no restart.

```mermaid
sequenceDiagram
    participant Hub as Hub sign-in dialog / reporter tick
    participant Lane as Model-auth lane / reporter
    participant Gw as Gateway (agent RPC)
    participant Rec as Chain reconciler
    Hub->>Lane: model-auth-probe (or tick: record stale)
    Lane->>Gw: one turn, model override = configured subscription model
    Gw-->>Lane: served | served-on-fallback | failed:reason
    Lane->>Rec: probe record (state file)
    Rec->>Rec: admit/drop the openai rung (hot reload)
    Lane->>Hub: provider entry gains probe { at, outcome }
```

## 5. Work breakdown

Card ids OP01-OP06 are minted by this plan (Model sign-ins board, hub finding `your-org-fleet#1202`).

| # | Unit | Owner (persona / runner / human) | Depends on | Definition of done (machine-checkable where possible) | Spoke check (spoke, test message, expected result) | Estimate |
|---|---|---|---|---|---|---|
| OP01 | Sidecar probe runner: `modelprobe.js` (turn, outcome classification, scrub), lane registration of the auto path, config keys (`AXLE_MODEL_AUTH_PROBE_*`) | runner (`engineering` seat) | — | `cd services/sidecar && npm test` green with a stubbed gateway RPC covering served / fallback / timeout / abort; no new env var without a chart default | none: code lands dark until OP02 | 1 card |
| OP02 | Reconciler gate: probe admission, immediate drop on auth/billing failure, record in the state file | runner (`engineering`) | OP01 | `npm test` in `services/sidecar`: rung admitted only with a fresh `served`; dropped on `failed:billing`; debounce untouched; state file round-trips | none: unit tests cover the gate; spoke proof is OP06 | 1 card |
| OP03 | Control API: `model-auth-probe` in `MODEL_AUTH_TYPES`, param/result validation and sanitize, hub-admin dispatch (MS01 scope) | runner (`engineering`) | OP01 | `cd services/control-api && npm test` green: unknown provider rejected, result sanitized (no email, no URL), lane routing correct | none: hub-side validation only | 1 card |
| OP04 | Serving attribution: read the openclaw dist (Q1); if the `agent` result does not name the serving model, a gateway-image patch under `patches/` plus a smoke marker line in `build.yaml` | runner (`engineering`) | OP01 | If patched: marker grep present in `build.yaml` `smoke:` and the patch applies clean on 2026.9.5; if not needed: a one-paragraph note in this plan's implementation status | none: image-level | 1 card |
| OP05 | Status surface: reporter PUT `probe` field, audit event, capBody order | runner (`engineering`) | OP01 | `npm test` in `services/sidecar`: field present, dropped last under the byte cap; audit payload carries agent id and model ref only | none: covered by OP06 | 0.5 card |
| OP06 | Canary verification and soak | hub admin (human-triggered probe), runner for the read | OP01-OP05 | Probe from the sign-in dialog on the canary returns `served`; the planning seat's chain shows the subscription rung within one status tick; two validity windows pass with no unexpected probe cost | canary spoke: probe directive from the sign-in dialog; expected `served` with latency, then `GET /api/tenants/<slug>/model-auth` shows `probe.at` advancing each window | 1.5 cards |

## 6. Verification and acceptance

- `cd services/sidecar && npm test` and `cd services/control-api && npm test` green on the OP01-OP05 PRs.
- `node --test services/sidecar/test/model-probe.test.js` and `node --test services/control-api/test/modelauth.test.js` (new files) pass.
- If OP04 patched the gateway image, the `smoke:` block in `brightwire-ai/axle:services/gateway-image/build.yaml` contains the new marker grep, matching the existing xai-usage-failover lines.
- On the canary (OP06): a hub admin's on-demand probe reports `served`; within one status tick the planning seats' chains carry the subscription rung; the reviewer opens `GET /api/tenants/<slug>/model-auth` and sees the `probe` field on the openai provider entry.
- Negative path, canary: a forced failure (sign-out during the probe window) makes the next probe report `failed:auth`, the rung leaves the chain on that tick, and the seats' LiteLLM tails answer turns — with no restart directive in the directive history.
- A reviewer checks this plan's guardrails in the diffs: no file under the fleet repo's spoke values, no new model id written anywhere, no `restart` directive type added or issued.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | USD 120 · about 5 runner cards, one human decision (this plan's PR) plus OP06's probe click | one sidecar feature card, one control-api card, one conditional gateway patch, tests, canary soak | 1.5 x (USD 180) |
| Run cost (monthly: compute, storage, egress, third-party) | under USD 1/month fleet-wide | two probe turns per day per signed-in spoke, ~10 tokens each, billed on the subscription quota, not the proxy | — |
| Cost avoided or removed | one failed turn per seat per dead-rung incident (user-visible, plus the retry and Mattermost noise) | the incident class the probe retires | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Probe turns draw quota or trip rate limits (Q5) | low / low | ~10 tokens, `minIntervalSeconds` floor, skip while a window reads exhausted; measured on the canary before the fleet roll |
| False negative strands seats on the LiteLLM tail while the subscription is fine | medium / low | The tail is the pre-subscription behaviour and answers turns; a pass on the next window restores the rung automatically |
| `served-on-fallback` misread as healthy | medium / high | OP04 makes attribution explicit; two soft failures in a row block the rung |
| A probe collides with a live seat session | low / low | Probe sessions are separate session keys; only the overlay write uses the idle gate, unchanged |
| State file growth | negligible | One bounded record per provider, overwritten in place |
| Rollback | — | Revert the sidecar PRs; the chart default flips off with one spoke-chart key, no fleet values edit; the state file's unknown keys are ignored by the old reconciler |

Open questions for a human:

- Q3: what `your-org-fleet#1202` observed (spokes, symptom, duration) — decides whether acceptance needs a specific reproduction, and whether the xAI rung should adopt the same probe in a follow-up card.
- Whether the 12-hour validity window is right, or the probe should run before every sign-in only and never on a timer.

## 9. Sources

- `brightwire-ai/axle:charts/axle-spoke/values.yaml` — `sidecar.modelAuthChain` (the OpenAI rung has no admission gate today), `gateway.cardSubscriptionGuard`, model catalog turn budgets.
- `brightwire-ai/axle:services/gateway-image/build.yaml` — image manifest, `OPENCLAW_VERSION: "2026.9.5"`, the smoke-marker convention a gateway patch must follow.
- `brightwire-ai/axle:services/sidecar/src/modelchain.js` — chain semantics, debounce, dead providers, hot-reload apply, state file.
- `brightwire-ai/axle:services/sidecar/src/modelauth.js` — the model-auth lane, login flow, reporter PUT and caps.
- `brightwire-ai/axle:services/sidecar/src/config.js` — model-auth env keys and defaults.
- `brightwire-ai/axle:services/sidecar/src/handlers.js` — run-turn bounded-turn machinery the probe reuses.
- `brightwire-ai/axle:services/sidecar/src/model-tiers.js` — the `plan` tier chain and model-specific subscription coverage.
- `brightwire-ai/axle:services/control-api/src/modelauth.js` — `MODEL_AUTH_TYPES`, lane routing, validation.
- `brightwire-ai/axle:services/control-api/src/app.js`, `directives.js` — hub-admin dispatch scope, directive channel.
- `brightwire-ai/axle:services/gateway-image/patches/subscription-quota-cooldown/README.md` — today's reactive OpenAI failure handling.
- `brightwire-ai/axle:services/gateway-image/patches/xai-usage-failover/README.md` — xAI quota classification (the counterpart the OpenAI lane lacks).
- `brightwire-ai/axle:services/gateway-image/patches/usage-oauth-record/README.md` — per-profile usage record and wham windows.
- `your-org/fleet-repo#1202` — the hub finding that opened this plan (detail arrives at human review; see Q3).

## Implementation status

- 2026-11-02 — plan drafted (P0 research phase), PR opened as a draft for the Class B human decision.
- 2026-11-15 — **OP04 resolved: Q1 answered, attribution patched.** Runner sandboxes cannot reach the npm registry (RL02, `docs/status/rl01-openclaw-2026.9.5-admission-anchors.md`), so the openclaw@2026.9.5 evidence is the image build context's own anchor corpus — verbatim dist text in `brightwire-ai/axle:services/gateway-image/patches/**` (each anchor machine-checked against the pristine package by the image build and Cloud Build check-patches), the full verbatim dist module `patches/preflight-compaction-fallback/fixtures/compact-CiEVYdQl.mjs`, and the dist-informed result readers in `brightwire-ai/axle:services/sidecar/src/handlers.js` / `verifyturn.js` / `gateway.js`. Verdict: the final `agent` RPC result does **not** name the model that served — the response surface is `status`/`summary`/`stopReason` + `result.payloads` + `result.meta` (`agentMeta` `usage`/`lastCallUsage`), `agent.wait` answers `status`/`replyText`/`stopReason` only, and the served identity (`fallbackCycleState.attemptedRuntimeProvider/Model` on `agent-runner.runtime-*.mjs`'s final cycle; `input.provider`/`input.modelId` in `embedded-agent-*.mjs`'s settle path) is never serialized to the caller. Fix landed as the narrow build-time patch `brightwire-ai/axle:services/gateway-image/patches/model-probe-serving-attribution/` (stamps `agentMeta.axleServed = { provider, model }` immediately before `markEmbeddedRunAuthProfileSuccess`, re-emitting usage-oauth-record's anchor block byte-identical so apply order m&nbsp;<&nbsp;u is safe; `attribution.test.mjs` verifies anchor equality, the stamped behavior and the smoke marker), with its marker grep added to the `smoke:` block of `brightwire-ai/axle:services/gateway-image/build.yaml`. Consumer contract for OP01: read `result.meta.agentMeta.axleServed` and compare `provider + '/' + model` with the configured subscription model; a missing field (unpatched gateway) must classify as unknown, never `served`. Merge prerequisites outside this card's OWNS, named on the card: one line `model-probe-serving-attribution` in `services/gateway-image/patches/enabled.txt` (the build.yaml smoke grep fails until it lands — the two must merge together; once enabled, cloudbuild.yaml's `check-patches` anchor-checks and order-applies the patch against the pristine package with no pipeline change), the patch's row in `services/gateway-image/patches/README.md`, and the `attribution.test.mjs` line in ci.yml's gateway-image-patches job; which model identity is stamped after a provider/profile rotation is verified on the canary in OP06 (healthy sign-in → `served` with the subscription model; exhausted quota → `served-on-fallback` with the LiteLLM identity).
