# Budget control plane PRD: cost management across hub and spokes

- **Status:** v1.0, 2026-09-25. The body records that decisions B-D1 through B-D13 were taken the same day.

v1.0, 2026-09-25. Written by the operator seat for Casey; decisions B-D1..B-D13 taken the same day. Source-of-truth copy; the local draft on Casey's Mac is retired.
v0.1 (same day) was the gap list and a two-form proposal; v0.2 added the market research, the layered
architecture, the phase split (hard caps first, degradation second, Cloud third) and decisions B-D5..B-D12; v1.0 adds
the `tenantSelfService.budget.mode` hub setting (B-D13) and records the decisions.
Decision card: Hub Pulse board "Hub Pulse implementation", card BD (https://boards.axle.example.com/cards/9000000000000001034).

## 1. Trigger

On 2026-09-25 the hub agent answered DMs in Mattermost with "⚠️ The model request was rate-limited. Please try again
in a few minutes." It was not rate-limited. The LiteLLM key `hub-agents` had spent its whole budget
(`429 Budget has been exceeded! Key=hub-agents … Current cost: 500.48, Max budget: 500.0`). OpenClaw classifies every
429 as a rate limit (`ERROR_PATTERNS.rateLimit` matches `/rate[_ ]limit|too many requests|429/`). Memory embeddings go
through the same key and failed with it.

- The key was created on 2026-09-21, so it spent 500 USD in about 4 days (roughly 125 USD/day). The cause is not yet
  explained; the likeliest is hub agent work done for spokes (tickets, wiki upkeep, coders) all charged to one key.
- Budgets reset on 2026-10-01 (LiteLLM lines up `30d` with the start of the month).

Actions taken the same day (Casey's decision: hub 2000 USD, 500 USD default per spoke):

| Key | Before | After |
|---|---|---|
| `hub-agents` | 500 | 2000 |
| `tenant-a-energy` + `-chat` | 180 | 500 |
| `tenant-f` | 180 | 500 |
| `tenant-c` | 300 | 500 |
| brightwire, tenant-b, tenant-d, tenant-e (+ `-chat`) | 500 | unchanged |
| `canary` (being folded into tenant-a-energy) | 25 / 180 | unchanged |

The live keys were changed by hand through LiteLLM `/key/update`. The config follows in two PRs:
an earlier change (hub values + three spokes) and an earlier change (the axle-spoke chart default and the
`mint-tenant-secrets.sh` fallback move from 100 to 500).

Casey's framing (2026-09-25): design cost management for the **enterprise** form first (customer IT runs the hub;
budgets set at the hub, visibility at the spoke admin Pulse), then apply it to the **managed service** form
(Brightwire Cloud: each spoke is an isolated small-business customer) without forking code. Prefer gradual reduction of
capability over a sudden cutoff, and consider budgets per user.

## 2. What exists today

| Piece | State | Where |
|---|---|---|
| Enforcement | On the hub only: each spoke's LiteLLM virtual key (`tenant-<slug>`, and `tenant-<slug>-chat` when chat is on) has `max_budget` + `budget_duration: 30d`. Keys have no `team_id`, `tags`, `soft_budget` or `user_id`. | `tools/migrate/mint-tenant-secrets.sh` |
| LiteLLM | `ghcr.io/berriai/litellm:1.102.0` via the berriai `litellm-helm` chart | fleet `bootstrap/values/llm-proxy.yaml` |
| Budget value in config | `budgets.monthlyUsd` (+ `softAlertPercent: 80`, `hardStop: true`) in fleet `spokes/<slug>/values.yaml`; hub in `hub/values.yaml` and `hub/agents-values.yaml`. The two extra fields are only rendered into `axle-tenant.json` and stored in the tenants table; nothing turns them into LiteLLM settings or behaviour. | your-org-fleet; `charts/axle-spoke/templates/configmaps.yaml`; `control-api/src/tenants.js` |
| Change request | Request kind `budget` with `payload.monthlyUsd`. When applied, `fleet.js` edits `spokes/<slug>/values.yaml` through a fleet PR. The Fleet Operations Guide (§ budgets) states "[not yet built]: the Control API applying the new budget to the LiteLLM key; today a human updates the key". | `services/control-api/src/{requests,fleet}.js` |
| Delegated approval | `policies/delegation.yaml`: hub agents may approve `budget` up to +25 % and at most 500 USD; decreases always pass; anything else goes `needs-human` | your-org-fleet; `requests.js` `evaluateDelegation` |
| Alerting | LiteLLM `general_settings.alerting: [webhook]`, `alert_types: [budget_alerts]`, URL from secret `llm-proxy-webhook`. `hooks.js` maps `soft_budget_crossed` → `budget.alert`, `spend_tracked` → `budget.spend`, plus `budget.exceeded`; writes audit + hub chat. No key or team has a `soft_budget`, so `soft_budget_crossed` cannot fire; `threshold_crossed` and `projected_limit_exceeded` are not handled. | fleet hub values ~1004-1013; `control-api/src/hooks.js` |
| Router budget clamp | Built: `budget_pressure(key) = spend / max_budget`; at `ROUTER_BUDGET_CLAMP_PCT` (80) the tenant ceiling drops to `medium` and the request is tagged `budget_clamp:true`. Inert because the fleet sets `ROUTER_MODE: "off"`. The auto-router PRD's P0 found the complexity classifier under-routes by 57 % at default tunables. | `charts/axle-hub/files/llm-proxy-hooks/axle_router.py`; `docs/prd/auto-router-prd.md` |
| Attribution | `end_user` is `agent:unknown` platform-wide. `spend.js` attributes persona tags (`agent:`, `persona:`) and deliberately attributes human tags (`mm:`, `kc:`, `msteams:`) to nobody. Runner keys carry runner/tenant/card/project metadata and a per-run `max_budget`. | `control-api/src/spend.js`, `runnerllm.js` |
| Spend read | `GET /api/tenants/:slug/spend` reads LiteLLM `/spend/logs/ui` live (needs `LITELLM_SPEND_KEY`). Nothing persists per-user spend. Pulse has no spend dataset. | `control-api/src/spend.js` |
| Spoke Pulse admin | `/admin` with Tenant / Audit / Requests tabs; reads need `pulse-viewer`, writes `pulse-admin` (Keycloak realm role or `pulse-admins` / `pulse-viewers` group). The groups are never created in `client-<slug>` realms. | `services/pulse/lib/auth.ts`, `app/admin/admin-panel.tsx` |
| Hub Pulse plan | Module 2 "Spend & budgets" (`/spend`): P1 read-only; P2 `POST /api/llm/keys/{alias}/budget` within delegation bounds, larger changes as a `budget` request | axle `docs/plan/hub-pulse-plan.md` (#224) |
| Deployment forms | PRD: Brightwire Cloud, Axle Enterprise, Open Source. "Same code, charts and operating model; profiles and the fleet repository differ." | axle `docs/prd/axle-platform-prd.md` §2, §4 |
| OpenClaw | Supports `agents.defaults.model: {primary, fallbacks[]}` (chart passes `gateway.models.fallbacks`). No per-user or per-channel spend or budget concept; its per-user limiter counts requests. | openclaw plugin-sdk types; `configmaps.yaml:176` |

## 3. Gaps found

1. **An approved budget change never reaches LiteLLM.** The `budget` request path edits fleet values only; the
   `llmProxy` reconcile handles model allowlists only. Fleet values and live keys are synced by hand.
2. **A budget request from the spoke Pulse fails.** The admin panel posts `{kind, summary}` with no payload; the
   Control API rejects `budget` without `payload.monthlyUsd`.
3. **Spoke admins cannot open the admin page.** `pulse-admins` / `pulse-viewers` are never created in tenant realms.
4. **Chat-enabled spokes have two caps.** Gateway key and `-chat` key each carry the full `monthlyUsd`.
5. **Users see the wrong error.** Exhausted budget shows as "rate-limited, try again in a few minutes".
6. **The 80 % soft alert did not surface.** No `soft_budget` is set anywhere, so the configured webhook has nothing to
   send before `budget_crossed`; the other LiteLLM threshold events are not handled. (Inferred from config, not
   reproduced.)
7. **The hub's spend rate is unexplained** and cannot be explained with one shared key and `agent:unknown`.
8. **Unattended agents have no circuit breaker** other than the shared monthly cap: no per-persona, per-cron or
   per-day limit; only runner keys have a per-run cap.
9. **Hub work for a spoke is charged to the hub.** Tickets, wiki upkeep and coders run under `hub-agents`; in the
   managed service that is customer-attributable cost with no attribution.

## 4. Market research (2026-09-25)

| Product | Scopes | Near the limit | At the limit |
|---|---|---|---|
| LiteLLM 1.102.0 (ours) | proxy → organisation → team → team member → internal user → key → end-user (customer) → tag → per-model, plus multi-window `budget_limits` per key/team. **Key and team budgets are both enforced** (the docs' "team overrides key" rule does not hold in this version; see 4.1). `budget_duration 30d` resets on the 1st, UTC. | `soft_budget`; webhook events `threshold_crossed` (85 %/95 %, keys and users only), `projected_limit_exceeded`, `budget_crossed`, `soft_budget_crossed` | 429 block, or TPM/RPM throttling with `throttle_on_budget_exceeded`. Models priced at 0 stay allowed when a budget is exhausted ("budget fallback") |
| Cloudflare AI Gateway | provider / model / any metadata dimension (user, team), split or filter by value | analytics only | 429, **or** a dynamic route falls to a cheaper model when the primary's spend limit is hit |
| OpenAI API | organisation + project monthly caps | alerts at thresholds, no interruption | hard 429; "enforcement is not instantaneous"; resets monthly or when raised |
| ChatGPT Enterprise | **per-user monthly limit**: workspace default → group default → user override; shared credit pool for premium features | admin alerts | active turn finishes; workspace overage allowance decides what follows |
| Anthropic Console | per-workspace monthly cap | alerts at configurable thresholds | hard stop |
| Azure OpenAI | subscription budgets → Automation runbook disables the resource; APIM token quotas per consumer | budget alerts | disabled; manual re-enable as a review gate |
| FinOps Foundation, FinOps for AI | allocate by team **and** feature tag; showback for 4–6 weeks before chargeback; unit economics (cost per assist / case, not per token); revise budgets more often than cloud; anomaly detection alongside limits | | prefers preventing runaway spend to reactive downgrades |

Conclusions:

- Only Cloudflare ships "degrade instead of block". LiteLLM's built-in budget routing blocks. The degradation ladder is
  ours to build, and the router hook already has the first rung.
- The per-user model enterprises buy is ChatGPT Enterprise's default → group → override, with premium features drawing
  on a shared pool. It maps onto spoke → Keycloak group → user.
- Alerting-before-blocking is universal and is the part we are missing most.
- Showback before chargeback, per feature as well as per team, is the FinOps consensus. For Brightwire Cloud showback
  *is* the invoice.

### 4.1 Verified against LiteLLM v1.102.0 source (2026-09-25)

The docs are written for the current release; these are the facts in the version we run, and the design below is
adjusted to them.

| Claim | In 1.102.0 | Consequence |
|---|---|---|
| A key under a team is governed by the team budget only | **False.** `_virtual_key_max_budget_check` runs for every key and `_team_max_budget_check` runs as well | Spoke keys join the team with **no** `max_budget` of their own; the team carries `monthlyUsd`. Any key that keeps a cap has two |
| Team-member budgets (`max_budget_in_team`) | True; counter `spend:team_member:{user}:{team}` | Usable for per-human budgets inside a spoke team later |
| `soft_budget` on keys and teams emits `soft_budget_crossed` | True for keys. **Team soft budget alerts only fire when `team.metadata.soft_budget_alerting_emails` is set**; otherwise silent | Team alerting cannot be relied on for the webhook |
| 85 % / 95 % `threshold_crossed` alerts | True for keys and users; **teams only alert once already exceeded**. Constants, not configurable; one alert per event per entity per 24 h | Thresholds for the spoke cap must be computed on our side |
| Generic webhook (`alerting: [webhook]`, `WEBHOOK_URL`) | True; payload has `spend`, `max_budget`, `soft_budget`, `token`, `team_id`, `team_alias`, `user_id`, `customer_id`, `key_alias`, `projected_spend`, `projected_exceeded_date`, `event`, `event_group` (key/team/user/end_user/organization/proxy/project) | `hooks.js` should accept every `event` and `event_group`, not only `soft_budget_crossed` |
| End-user budgets from `user` / `x-litellm-end-user-id` | True; row upserted after first spend; `litellm.max_end_user_budget_id` gives a default budget to every known end-user; `validate_end_user_id_in_db` rejects unknown ids | `humanDefaultUsd` maps to a default end-user budget; group overrides to `/customer/update` |
| Tag budgets need the enterprise licence | **No licence check in code** (`_tag_max_budget_check` runs unconditionally) | `tenant:` and `persona:` tag budgets are available if we want them |
| Zero-priced models bypass budgets | True and strict: both costs explicitly `0` in `model_cost`; skips **all** budget checks | Only relevant for a self-hosted lifeline model |
| `30d` resets on the 1st of the month UTC | True (`_handle_day_reset` maps 30 → next month start; `1d` midnight, `7d` Monday) | Reset date shown in Pulse is deterministic |
| Pre-call hook sees key/team spend and budgets | True (`UserAPIKeyAuth.spend`, `max_budget`, `team_spend`, `team_max_budget`, `soft_budget`, `end_user_max_budget`…), but **cached at auth time**; live cross-pod value via `get_current_spend(counter_key=...)` | `axle_router.py` should switch to team values and the live counter |
| Budget exceeded can throttle instead of block | `throttle_on_budget_exceeded` on the key + `budget_throttle_percentage` turns the 429 into TPM/RPM throttling | A native `onExhaustion: throttle` option for phase 2 |
| Multi-window budgets | `budget_limits` on keys/teams (e.g. daily and monthly at once) | Per-cron daily caps are native |

Operational gotchas: spend flushes to the DB every 10 s (`PROXY_BATCH_WRITE_AT`); enforcement reads Redis-first
counters, so **multi-replica enforcement needs the coordination Redis attached** or each pod counts alone;
`fail_closed_budget_enforcement: true` rejects when no authoritative value is readable; budget reservation
(pre-charging estimated cost) is on by default; key/user checks use `>=`, team/end-user/tag use `>`; internal-user
budgets are ignored for team keys unless `apply_user_budget_to_team_keys: true`.

## 5. Architecture

### 5.1 Principle

Enterprise and Brightwire Cloud run the same code. They differ in fleet policy: who may change a budget, how far,
what happens at exhaustion, and whether budgets derive from a plan. Every difference below is a value in the fleet
repo, never a code branch. Budgets are set at the hub; spokes see and request.

### 5.2 Five layers, one direction of flow

**Policy → Enforcement → Adaptation → Visibility**, with **Reconcile** carrying policy into enforcement.

**1. Policy (fleet repo, hub-owned; source of truth).**

```yaml
# spokes/<slug>/values.yaml (or plans.yaml defaults, see 5.4)
budgets:
  monthlyUsd: 500                 # spoke cap = LiteLLM team budget
  pacing: true                    # pressure = spend / (cap × fraction of month elapsed); % floors below still apply
  ladder:                         # phase 2
    - at: 70                      # notify spoke admins + hub chat
    - at: 80                      # router ceiling medium; reasoning effort capped
    - at: 90                      # router ceiling simple; non-essential agent crons paused
    - at: 100                     # onExhaustion
  onExhaustion: block             # block | throttle (LiteLLM throttle_on_budget_exceeded) | lifeline | overage (Cloud, phase 3)
  principals:                     # phase 1 for agents, phase 2 for humans
    agentDefaultUsd: 60           # per persona per month, hard
    perRunUsd: 5                  # unattended runs, hard (exists for runner keys)
    perCronDailyUsd: 10           # per scheduled job per day, hard
    humanDefaultUsd: 40           # per user per month; showback → degrade → opt-in hard
    groups: { pulse-admins: 100 } # Keycloak group overrides
  hubWorkCountsAgainstSpoke: false # true in Cloud: hub agent work tagged tenant:<slug> counts here
```

The hub also decides how much a spoke admin may do (Casey, 2026-09-25: default off, hub-only; other deployments may
enable it). One hub-wide default in `policies/delegation.yaml`, overridable per spoke:

```yaml
tenantSelfService:
  budget:
    mode: view            # view (default) | request | self-serve
    maxMonthlyUsd: 1000   # self-serve band; above it the change falls back to request
    # Decreases always apply in request and self-serve modes.
```

| `mode` | Spoke Budget tab | Submit |
|---|---|---|
| `view` | read-only: spend, cap, reset date, showback; no button ("set by your hub administrator") | none |
| `request` | editable, button "Request change" | `budget` request → hub Pulse queue (`needs-human`) → fleet PR on approval → reconcile → LiteLLM |
| `self-serve` | editable, button "Apply" | same request; within `maxMonthlyUsd` it auto-merges and applies in minutes; above the band it behaves as `request` |

Pulse reads `mode` from the tenant config and renders read-only or editable accordingly; it never talks to LiteLLM. The
Control API evaluates mode and band and files the fleet PR; the reconcile is the only writer. Enterprise ships `view`,
Brightwire Cloud ships `self-serve` with a plan band. This block (what customer **admins** may set) stays separate from
`delegation.budget` (what hub **agents** may approve).

`softAlertPercent` and `hardStop` are replaced by `ladder` and `onExhaustion`. Pacing is the improvement over a fixed
80 %: a spoke at 60 % on day 6 is in worse shape than one at 80 % on day 28. LiteLLM's `projected_limit_exceeded` is
the same idea; computing it in the hook keeps us off the enterprise licence.

**2. Enforcement (LiteLLM).**

- One LiteLLM **team per spoke** carrying `monthlyUsd`. The gateway and `-chat` keys join the team with **no
  `max_budget` of their own** (both checks run in 1.102.0, so a key cap would be a second cap; fixes gap 4). The team is
  also the isolation boundary a spoke admin sees.
- A **hub team** with one key per persona (`hub-<persona>`), each with a cap; runner keys keep their per-run cap. This
  is what makes hub spend attributable (gap 7) and gives agents a circuit breaker (gap 8).
- Thresholds for the spoke cap are **computed by the Control API** from team spend (it already reads LiteLLM spend),
  because team-level 85/95 % and soft-budget alerts do not reach the webhook in 1.102.0 without extra metadata and only
  fire once exceeded. LiteLLM's webhook stays as the backstop: `soft_budget` on persona keys, `soft_budget_alerting_emails`
  on teams, and `hooks.js` accepting every `event` / `event_group` (gap 6).
- Humans as LiteLLM end-users named `<slug>:<keycloak-sub>`: `humanDefaultUsd` via `litellm.max_end_user_budget_id`,
  group/user overrides via `/customer/update`, once attribution is trusted. Per-cron daily caps use `budget_limits`
  (multi-window) on the persona key.
- Every request tagged `tenant:<slug>`; hub work items tagged with the spoke they serve (gap 9).

**3. Adaptation (router hook + gateway).** Phase 2.

- `ROUTER_MODE` on for the budget clamp only (independent of the complexity classifier's tuning). Extend the clamp from
  one rung to the ladder, evaluated per team and per principal, pacing-aware.
- Ladder step 90 also pauses non-essential hub crons for that spoke (wiki upkeep, digests) through a Control API
  policy read; hand-off replies and ticket responses stay on.
- Gateway maps `budget_exceeded` to its own message: "This workspace has used its AI budget for the month. Resets
  <date>. Ask your admin to raise it." As a plugin or message override, not in OpenClaw core (gap 5). Phase 1.

**4. Visibility (Pulse).**

- Hub `/spend` (hub admins): every spoke team and hub persona against cap, pace line, ladder state, projected
  month-end, top principals, anomalies, reset date; sets any budget and the self-service policy.
- Spoke admin Budget tab (`pulse-admins`): the same for their spoke, showback per user and per persona, the request
  form (sends `payload.monthlyUsd`, gap 2). `pulse-viewers` read only.
- One unit-economics figure per spoke early (cost per ticket / card closed): what makes a budget defensible to finance.
- Burn-rate anomaly alert independent of the cap: daily spend > 3× trailing median → hub chat + spoke admins. It would
  have flagged the hub on day 2.

**5. Reconcile (Control API; the only writer to LiteLLM).** Fleet values → teams, key membership (clearing key
`max_budget`), `soft_budget`, `budget_limits`, end-user budgets. Idempotent, runs on fleet merge and on a timer. Removes
the hand sync (gap 1). The `budget` request path stays as is and gains a real effect once this exists. Precondition to
verify in phase 1: the hub `llm-proxy` has its coordination Redis attached, or budget counters are per pod.

### 5.3 Roles (Keycloak only; follows OP-D1..D10)

| Who | Defined in | Budget powers |
|---|---|---|
| Hub admin | `hub-admins`, hub realm (MFA) | All spokes, hub cap, self-service policy, plan mapping |
| Operator (tenant-bound) | `operators`, brokered into `client-<slug>` | Same as the spoke admin for that spoke |
| Spoke admin | `pulse-admins`, `client-<slug>` realm | Budget tab: view, request or self-serve within the band; user overrides within the spoke cap |
| Spoke viewer | `pulse-viewers`, `client-<slug>` realm | View spend |
| Spoke user | `client-<slug>` realm | No budget pages; sees the budget-exhausted message with reset date |

Spoke provisioning creates `pulse-admins` / `pulse-viewers` in every tenant realm (gap 3).

### 5.4 Brightwire Cloud on the same architecture (phase 3)

| Layer | Enterprise fleet | Brightwire Cloud fleet | Code difference |
|---|---|---|---|
| Policy | `monthlyUsd` per spoke, set by customer IT | `plan: growth` per spoke; fleet-wide `plans.yaml` maps plan → `monthlyUsd`, principal defaults, self-serve band, `onExhaustion`; spoke values may override | None: resolution is plan → spoke override; an enterprise fleet has no `plans.yaml` |
| Self-service | `tenantSelfService.budget.mode: view` (spoke tab read-only; customer IT may set `request` or `self-serve` per spoke) | `mode: self-serve` up to the plan max; above that the same `budget` request lands in Brightwire's hub Pulse queue labelled "upgrade plan" | None: same request kind and path; the tab's editability, label and approver come from policy |
| Exhaustion | `block` + top-up request | `block` + top-up request in phase 1; `overage` (continue at a cheaper tier, billed) once billing exists | One more `onExhaustion` value |
| Enforcement | team per spoke | identical; the team is the customer boundary | None |
| Hub work | `hubWorkCountsAgainstSpoke` either way | `true`: the plan's allowance includes hub service | None |
| Visibility | showback to departments | showback is the invoice: spend vs included allowance per user and persona | None; billing export is an optional module reading the same data |
| Alerts | hub chat + spoke admins | same, plus email to the customer admin | Targets already per spoke |

The one place a fork would tempt us is billing (Stripe, prepaid, spend-guard from legacy). It stays a module that reads
spend and files `budget` requests, never a branch in Pulse or the Control API.

## 6. Phases

**Phase 1 — hard caps, correct and legible.** Team per spoke and keys under it; hub team with per-persona keys and caps;
per-cron daily caps; reconcile fleet → LiteLLM; `soft_budget` set and all three LiteLLM webhook events handled;
budget-exhausted message in the gateway; burn-rate anomaly alert; `tenant:` tags on hub work; hub `/spend` read; spoke
Budget tab read + request form; `pulse-admins`/`pulse-viewers` at provisioning; `ladder`/`onExhaustion` schema replaces
`softAlertPercent`/`hardStop` (behaviour: notify at the first rung, block at 100). Precondition: confirm the hub
`llm-proxy` Redis is attached for cross-replica counters.

**Phase 2 — graceful degradation.** Pacing; ladder in the router hook (`ROUTER_MODE` on, clamp only); cron pausing at
90; per-human budgets (showback one cycle → degrade-only → opt-in hard) gated on attribution.

**Phase 3 — managed service.** `plans.yaml`, self-serve band, `overage`, billing module, customer-admin email alerts.

**Cross-cutting, P0 with the operator identity work:** attribution. Every request carries `end_user` = human Keycloak
sub or `agent:<persona>` and `tenant:<slug>`. Phase 1 needs only the persona/tenant half; phase 2 needs the human half.

## 7. Decisions

Casey accepted B-D1..B-D12 as recommended on 2026-09-25 ("go ahead and proceed with your recommendations"), amended
B-D3 to `view` and added B-D13 in the same exchange.

| # | Decision | Decided |
|---|---|---|
| B-D1 | One shared cap per spoke (LiteLLM team) instead of one per key | Yes |
| B-D2 | Brightwire Cloud self-serve ceiling | Start at 1000 USD; later derive from `plans.yaml` (phase 3) |
| B-D3 | Enterprise default for spoke admins | `view` (read-only tab, hub sets budgets); customer IT can set `request` or `self-serve` per spoke |
| B-D4 | The hub's own cap is set only in the hub Pulse, by a human; hub agents cannot approve it | Yes |
| B-D5 | Trigger degradation on pacing (with % floors) rather than fixed thresholds | Yes (phase 2) |
| B-D6 | Ladder steps 80/90: router ceiling only, or also pause non-essential agent crons | Both; cron pause is where hub savings are (phase 2) |
| B-D7 | Enterprise `onExhaustion` default | `block` with a top-up request through the `budget` path; `lifeline` needs a 0-priced self-hosted model we lack; `overage` is Cloud-only |
| B-D8 | Per-principal budgets: agents hard now, humans showback → degrade → opt-in hard | Yes |
| B-D9 | Attribution (real `end_user`, `tenant:` tags) is P0 of this track, shared with the operator identity work | Yes |
| B-D10 | Turn `ROUTER_MODE` on for the budget clamp before complexity routing is tuned | Yes, clamp only, in phase 2 |
| B-D11 | Phase split: hard caps (1) → degradation (2) → managed service (3) | Yes (Casey proposed it 2026-09-25) |
| B-D12 | `hubWorkCountsAgainstSpoke`: hub agent work tagged to the spoke it serves; Cloud counts it against the spoke | Yes; enterprise default `false` |
| B-D13 | One hub setting `tenantSelfService.budget.mode` (`view` / `request` / `self-serve`) decides whether the spoke Budget tab is read-only or editable; same code and request path for both forms | Yes (Casey's proposal, 2026-09-25) |

## 8. Work, as cards (phase 1 first)

1. **Reconcile** fleet → LiteLLM teams/keys/budgets/soft budgets (Control API). Removes the hand sync.
2. **Team per spoke + hub persona keys**: migration of existing keys, mint script and chart updates, per-cron caps.
3. **Alert path**: Control API computes spoke-cap thresholds from team spend (LiteLLM does not alert on teams before
   exhaustion); `hooks.js` accepts every webhook `event` / `event_group` as the backstop; `soft_budget` on persona keys;
   burn-rate anomaly; notify spoke admins + hub chat.
4. **Budget-exceeded message** in the gateway.
5. **Hub `/spend` P1 read** (already on the Hub Pulse plan; add ladder state, pace, principals).
6. **Spoke Budget tab** read + request form sending `monthlyUsd`; `pulse-admins`/`pulse-viewers` at provisioning.
7. **Schema**: `ladder` / `onExhaustion` / `principals` / `hubWorkCountsAgainstSpoke` replace `softAlertPercent` /
   `hardStop`; PRD and Fleet Operations Guide amendments; hub wiki page "How budgets work".
8. **Hub spend breakdown** for `hub-agents` since 2026-09-21 (what we can get from SpendLogs today).

Phase 2: pacing + ladder in `axle_router.py`, cron pause hook, per-human end-user budgets, spoke Budget tab per-user
showback. Phase 3: `plans.yaml`, self-serve evaluation + auto-merge class, `overage`, billing module.

Routing: the decision card on the Hub Pulse board; phase 1 cards under Hub Pulse P2 (Control API / fleet) and a spoke
Pulse card for the Budget tab; building handed to the hub agents (Carlos drives; hand-off thread in ~handoffs,
2026-09-25). LiteLLM claims verified against v1.102.0 source in 4.1.

## 9. Sources

LiteLLM: docs.litellm.ai/docs/proxy/users, /customers, /provider_budget_routing, /tag_budgets, /alerting,
/ui_team_soft_budget_alerts. Cloudflare: developers.cloudflare.com/ai-gateway/features/spend-limits. OpenAI:
developers.openai.com/api/docs/guides/spend-limits; help.openai.com articles 20001001 (Enterprise usage limits) and
11487671 (flexible pricing). Azure: techcommunity.microsoft.com "Automating Azure OpenAI Cost Control Using Budgets,
Action Groups, and Automation Runbooks". FinOps Foundation: finops.org/wg/finops-for-ai-overview. Axle: auto-router
PRD, hub-pulse-plan, fleet-operations-guide, `axle_router.py`, `hooks.js`, `spend.js`, `mint-tenant-secrets.sh`.
