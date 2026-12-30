# Runbook: tenant window spend (`GET /api/tenants/{slug}/spend`)

The spoke project workflow compares what a project costs with what its plan estimated (PRD D5,
D7; plan card C23). The unit is deliberately coarse: **the spend of one tenant in one time window**,
optionally narrowed to one persona or to one bounded turn. There is no per-project tagging (Casey's
decision, 2026-09-22): a board's window spend is the tenant's spend since the EPIC card was created,
and the sweep's `OVER_ESTIMATE` / `OVER_CAP` rules compare that number with `estimate_usd` /
`cap_usd` in the EPIC's `## STATE` block.

| Piece | Lives in | Owner |
|---|---|---|
| Route and attribution | `services/control-api/src/spend.js`, route in `src/app.js`, contract `openapi.yaml` `/api/tenants/{slug}/spend` | Control API |
| Source | LiteLLM `GET /spend/logs/ui` (paginated; `/spend/logs` accepted) on `llm-proxy.platform.svc:4000` | platform (`llm-proxy`) |
| Credential | Secret Manager `platform--control-api--LITELLM_SPEND_KEY` -> hub values `controlApi.spend.enabled: true` (ExternalSecret `control-api-litellm-spend`) | Casey mints; fleet `hub/**` PR (human reviewer) |
| Sweep input | `Sweep.spend(slug, epic.createdAt)` -> `SpendClient.spendForSweep` (window clamped to `maxWindowDays`) | Control API |
| Spoke access | sidecar loopback proxy `http://127.0.0.1:9090/control-api/api/tenants/<slug>/spend` (`sidecar.controlProxy.resources` includes `spend`) | chart `axle-spoke` |
| Hub access | `control_api_request` with a persona token holding `cost:read` (Miguel `modelops`, Gabriela `governance`) or the hub token | hub personas |

## 1. What a row is attributed to

Every spend-log row is attributed twice; both rules are exact matches, never free text.

**Tenant** (one of):

- key alias `tenant-<slug>` (the gateway's `LLM_PROXY_KEY`) or `tenant-<slug>-<suffix>` (`tenant-<slug>-chat`, the Open WebUI key);
- request tag `tenant:<slug>` (LiteLLM stamps the key's tags on every row; the budget drill of 2026-09-20 confirmed `tenant:canary`);
- `user` / `end_user` equal to the slug (the `litellm-end-user` plugin's `user=<slug>` injection).

**Persona** (first hit wins; `unattributed` otherwise):

1. request tag `agent:<id>` or `persona:<id>`;
2. `end_user` (or `metadata.user_api_key_end_user_id`) shaped `agent:<id>`;
3. the `openclaw/<agentId>` model alias of the gateway's OpenAI-compatible server (`docs/runbooks/chat-module.md`).

`agent:unknown`, `agent:cron…`, `agent:heartbeat`, `agent:subagent…` and human tags (`mm:`, `kc:`,
`msteams:`) attribute to nobody. `agent:main` is the chief-of-staff seat and lands in `byPersona.main`.
A `job:<key>` tag (pack cron declaration key, `job:heartbeat`, or `job:subagent`) lands in `byJob` and
is not a persona. `bw_cron_job` is the same key when the row has no `job:` tag. Agent ids are
normalised to persona ids (`sophia_marketing` -> `sophia-marketing`). The `litellm-end-user` plugin
stamps `end_user` `agent:<seat id>` from the session's agent id, including `main`, and adds the `job:`
tag on cron, heartbeat and subagent turns. `agent:unknown` remains only when the session has no agent
id. Human turns keep `mm:` / `kc:` / `msteams:` as `end_user`; an `agent:<seat>` tag on the same row
still names the seat (the tag wins). The tenant total is unaffected.

**Correlation**: `metadata.spend_logs_metadata.bw_correlation_id`, `metadata.bw_correlation_id`,
`litellm_metadata.bw_correlation_id` or a `bw_correlation_id:<id>` tag. Bounded turns (C21) stamp
`sweep:<slug>:<cardId>:<ms>` in the turn message; `?correlation=sweep:<slug>:<cardId>:` is the
read-back of every turn on that card.

## 2. Calling it

```
GET /api/tenants/<slug>/spend                       last 24 h, every persona
GET /api/tenants/<slug>/spend?since=7d              last 7 days
GET /api/tenants/<slug>/spend?since=2026-09-15T00:00:00Z&until=2026-09-22T00:00:00Z
GET /api/tenants/<slug>/spend?since=48h&persona=sophia-marketing
GET /api/tenants/<slug>/spend?since=24h&correlation=sweep:<slug>:<cardId>:
```

`since` / `until` accept an ISO date-time or a duration (`30m`, `24h`, `7d`). The window may not
exceed `LITELLM_SPEND_MAX_WINDOW_DAYS` (31); `until` defaults to now, `since` to
`LITELLM_SPEND_DEFAULT_WINDOW_HOURS` (24) before it. The answer carries `windowSpendUsd`, `requests`,
`tokens`, `byPersona`, `byCorrelation`, `byModel`, `byKey`, `rows`, `truncated` and `source`
(`pages`, `rowsInWindow`). `truncated: true` means the page walk hit `LITELLM_SPEND_MAX_PAGES`
(50 x 100 rows) and the total is a lower bound: narrow the window.

From a spoke persona (the `control-api` plugin or a plain HTTP call inside the gateway pod):

```
GET http://127.0.0.1:9090/control-api/api/tenants/<slug>/spend?since=24h
x-axle-persona: <persona id>
```

The proxy accepts the tenant's own slug only; the tenant token stays in the sidecar. Every read is
audited as `spend.read` on the tenant stream (`actor` `tenant:<slug>/<persona>` or
`hub-agent:<persona>`, `data` with the window, filters and the total; never a key).

## 3. Enabling it (once per hub)

A hub installed from the fleet template (`tools/install/litellm-keys.sh`, U17) mints the admin key, stores it as the spend
key too, and renders
`controlApi.spend.enabled` and `controlApi.llmProxy.enabled`: nothing to do there. The steps below are for a hub
without that install step.


1. Casey mints a read key on the proxy (port-forward `platform/llm-proxy:4000`, master key in a shell
   variable): `litellm key generate` with no models and `"permissions": {"get_spend_routes": true}`
   (a key without models cannot complete; the master key works as a stopgap and is read-only in
   this code path). Store it as Secret Manager `platform--control-api--LITELLM_SPEND_KEY`.
2. Fleet PR (`hub/values.yaml`, human reviewer): `controlApi.spend.enabled: true`. The chart renders
   the ExternalSecret and the `LITELLM_SPEND_*` env; egress control-api -> llm-proxy is the
   reviewer's allow, already rendered.
3. Verify: `GET /api/tenants/canary/spend?since=24h` with the hub token answers 200 and
   `source.rowsInWindow > 0`; the next sweep writes `window_spend_usd` into the canary EPIC's
   `## STATE` block (`comment` / `act` mode) or shows `windowSpendUsd` in
   `GET /api/tenants/canary/projects`.

Unset, the route answers 503 and the sweep's spend value is `null`: `OVER_ESTIMATE` and `OVER_CAP`
never fire.

## 4. What the sweep does with it

`Sweep.sweepBoard` asks for the tenant's spend since `epic.createdAt` (clamped to the maximum
window) once per board per run; one LiteLLM fetch per window is cached for
`LITELLM_SPEND_CACHE_SECONDS` (60) and serves every tenant and board of that run. The number lands
in the board snapshot (`windowSpendUsd`), in the EPIC `## STATE` block (`window_spend_usd`, comment
and act modes) and in the two spend rules. Because the window is tenant-wide, a tenant running two
projects at once sees both projects' spend on each EPIC: the estimate and cap in a plan should be
set with that in mind until per-project attribution exists (not planned; Casey 2026-09-22).

## 5. Failure modes

| Symptom | Cause | Action |
|---|---|---|
| `503 tenant spend is not configured` | `LITELLM_SPEND_KEY` unset | section 3 |
| `502 llm proxy answered 401/403` | key lacks `get_spend_routes` (or expired) | re-mint the key, new secret version |
| `502 llm proxy answered 404` | proxy older than the `/spend/logs/ui` route | `controlApi.spend.logsPath: /spend/logs` (plain array; the proxy then returns rows only when a filter is set, so prefer upgrading) |
| `windowSpendUsd: 0` with `source.rowsInWindow > 0` | the tenant's rows carry neither the alias nor the tag | check the key alias on the proxy (`tenant-<slug>`) and the key's `tags` |
| `byPersona` all `unattributed` on `GET /api/fleet/spend?since=24h` | tag daily activity was empty or `unavailable.tags` is set, or the calls had no `agent:` tag | confirm `notes.persona`. After the control-api deploy, a tenant that chatted in the window should show a seat within about an hour. `unavailable.tags` means `/tag/daily/activity` failed; do not edit the database |
| `byPersona` all `unattributed` on a tenant spend-log read | the rows are still `agent:unknown` (plugin not serving yet) or they are human tags with no `agent:<seat>` tag | confirm a new spend-log row carries `end_user` `agent:<seat>`; the tenant total is right either way |
| `truncated: true` | > 5 000 rows in the window | narrow `since` or raise `LITELLM_SPEND_MAX_PAGES` |

## Fleet spend (`GET /api/fleet/spend`) reads the daily aggregates

The hub Pulse Spend page and the `fleet-spend` dataset do not walk the spend logs: a fleet window holds
thousands of requests a day (about 4,200 on 2026-10-08), so every window hit the 5,000-row cap and took
22-27 s. `src/spendaggregate.js` reads LiteLLM's own per-day rollup instead, `GET /user/daily/activity?
start_date=&end_date=&page=` with the admin key (`LITELLM_ADMIN_KEY`, the key the llm-proxy routes use):
exact spend, requests and tokens per UTC day x key x model in about 100 ms, all pages walked (cap 20,
then `truncated`), cached 60 s, one 20 s deadline per read.

- **Windows are whole UTC dates**: `24h` = yesterday and today (between 24 and 48 hours of spend), `7d` = 7
  dates, `30d` = 30 dates, all ending today. `since` is midnight UTC of the first date; `dateRange` names them.
- **Tenant** comes from the key alias only on the user aggregate (that rollup has no tags): `tenant-<slug>[-suffix]` -> the
  tenant, other aliases (`hub-agents`, `runner-*`, `reviewer`, tenant keys of removed slugs) -> the hub, no
  alias -> `unattributed`.
- **Model** `(all)` holds spend LiteLLM recorded for a key (or the day) without a per-model breakdown, so the
  rows always add up to the day total. Model groups stay `persona: unattributed`; do not add them to `byPersona`.
- **Persona, job, and human** come from a second read, `GET /tag/daily/activity` (LiteLLM `LiteLLM_DailyTagSpend`,
  written from `request_tags` since the gateway plugin started stamping `agent:` and `job:`). The control API
  joins each tag to the key alias and overlays `byPersona` (`agent:<seat>`), `byJob` (`job:<key>`), and `byUser`
  (`human:kc:<sub>`, `human:mm:<id>`, `human:msteams:<uuid>`, `human:email:<email>`). Spend with no `agent:` tag
  is `byPersona.unattributed` (the tenant total minus the seats, never below zero). A request is counted once per
  tag, so `byJob` can overlap `byPersona`. Key and model totals stay on the user aggregate.
- **When the tag read is empty or fails**, `byPersona` is the tenant total under `unattributed` and `notes.persona`
  still says the user aggregate has no `end_user`. A failed read is `unavailable.tags`. That is not an outage of
  the spend totals. Do not edit the LiteLLM database to backfill tags.
- **Fallback**: when the user-aggregate read fails (or `LITELLM_ADMIN_KEY` is unset) the route walks the spend logs
  as before; `source` is then `spend-logs` and `unavailable.aggregate` carries the reason. 503 only when
  neither source answers. `GET /api/tenants/{slug}/spend` is that spend-log read for one tenant, including `byUser`.

### Verify after rollout

`GET /api/fleet/spend?since=24h` (hub token, or a token with `fleet:read` or `cost:read`). Within about an hour
of the **control-api** image that reads tag daily activity:

- `source` is `aggregate`.
- `byPersona` on a tenant that has been chatting is not only `unattributed`. Hub seats look like `main` and
  `engineering`. Spoke seats look like the pack agent id (`sophia-marketing`, `marketing`).
- `byJob` lists cron keys, `heartbeat`, and `subagent` where those calls ran.
- `notes.persona` mentions tag daily activity.

`byUser` and the `rag` / `runner` / `reviewer` / `control-api` seats show up only after the components that
stamp those tags have rolled **and** new calls have landed (the tag table is not rewritten for old rows):

| What shows up | What has to be running |
|---|---|
| `byPersona` / `byJob` for gateway chat, compaction, fallback, subagents, cron | control-api only. Those tags are already on spend logs |
| `byUser` for a human turn (`kc:`, `mm:`, `msteams:`) | gateway image or the agent pack that ships `litellm-end-user` with the `human:` tag |
| `agent:runner` (or the requesting persona) and `job:runner-<id8>` | control-api mint of the run key, then the llm-proxy hook that copies key metadata onto the call |
| `agent:reviewer` / `agent:governance` `job:review`, `agent:control-api` `job:probe`, `job:preflight` | control-api |
| `agent:rag` with `job:rag-query`, `job:rag-index`, `job:rag-rerank`, `job:rag-eval` | rag-api image |

No key rotation and no database edit. If `unavailable.tags` is set, the proxy did not answer `/tag/daily/activity`;
key and model totals are still valid and `byPersona` stays `unattributed` until that route answers.

## Gateway seat table (`GET /api/fleet/spend?since=48h`)

`since=48h` does not use the daily aggregate. It walks spend logs for the exact 48 hours and groups
`agent:<seat>` into `byPersona`, `job:<key>` into `byJob`, and `human:` tags or a historical
`mm:` / `kc:` / `msteams:` end user into `byUser`. `seats` is one row per gateway tenant
and seat, with `spendUsd`, `requests`, `tokens`, and the same numbers per `model`. `jobs` is one row
per gateway tenant, job, and seat. A gateway key is `hub-agents` or exactly `tenant-<slug>` for a
registry slug. Chat keys (`tenant-<slug>-chat`), runner keys, and the `reviewer` key stay in the
tenant totals and out of `seats`.

The same plugin stamps spoke sessions. A spoke seat id is that pack's agent id (for example
`sophia-marketing`). Hub seat ids are `main`, `engineering`, `reviewer`, `sonya-support`,
`mateo-reliability`, `diego-deployment`, `miguel-model-ops`, and `oauth-pilot`. Two tenants can both
have `main`; `seats[].tenant` keeps them apart. A row is `unattributed` when its end user is
`agent:unknown`, a cron/heartbeat/subagent tag with no seat, or a human tag with no `agent:<seat>`
tag. A job-only row is in `byJob` and in `byPersona` as `unattributed`.

```
GET /api/fleet/spend?since=48h
Authorization: Bearer <hub token or a token with fleet:read or cost:read>
```

Or, from a shell that has those two variables:

```
node tools/hub-seat-spend.mjs
```

The script prints two tables: tenant x seat x model (spend, requests, tokens) and tenant x job x seat. `truncated: true`
means the walk stopped at `LITELLM_SPEND_MAX_PAGES` and the table is a lower bound. Rows written
before the gateway plugin and the proxy hook are serving still have no seat. `24h` / `7d` / `30d`
take persona, job, and human from tag daily activity, as the section above describes.
