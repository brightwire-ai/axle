# Runbook: the project fast path (mentions, reports and human comments wake the owner)

The hourly sweep (plan C20, Fleet Operations Guide section 4) catches what is *late*. The fast path
(plan C22, PRD 5.6 (3)) catches what just *happened*: a human answered on a card, a coder posted its
`## REPORT`, a persona was mentioned. Every five minutes, with no model call, the Control API notices
those events and wakes the right persona with one bounded turn (C21), so nobody waits an hour for a
reply that is already on the board. A Planka webhook receiver feeds the same pipeline so the poll can
be turned off once Planka pushes.

| Piece | Lives in | Owner |
|---|---|---|
| Detector, coalescing, wake | `services/control-api/src/fastpath.js`; cursors in table `project_fastpath` | Control API |
| Webhook receiver | `services/control-api/src/hooks/planka.js`, `POST /api/tenants/{slug}/hooks/planka` | Control API |
| Manual trigger | `POST /api/tenants/{slug}/fastpath {mode?}` (hub token or `directives:diagnostic`) | hub personas, coordinator seat |
| Bounds | the `run-turn` caps of C21 (`RUN_TURN_*`), `FASTPATH_COOLDOWN_SECONDS`, `turn.maxPerRun` | Control API |
| Values | hub `controlApi.fastPath.{enabled,intervalSeconds,cooldownSeconds}`, `controlApi.plankaWebhook.{enabled,secretName}`; rendered with `controlApi.sweep.tenants` | fleet `hub/**` (human reviewer) |
| Audit | `fastpath.run` (when events were found, a wake was suppressed, or a read failed: `data.suppressions`, `data.error`, `data.boardErrors`), `hook.planka.received` (every delivery), `directive.created` | tenant audit stream |

## 1. What wakes whom

For every active project board of a tenant in `SWEEP_TENANTS` (mode `report` / `comment` / `act`
as for the sweep), each card has a cursor: the newest comment seen and the last wake. A tick reads
`planka_board_summary` (with the last comment per card), fetches `planka_list_comments` for the
cards whose last comment moved past the cursor, and classifies the comments newer than it:

| Rule | Fires when | Wakes |
|---|---|---|
| `MENTION` | a comment names a persona of the board (`@sophia_marketing` or Planka `@[Name](userId)`; assignees, EPIC `owner`, `reviewer`, `contributors`, `coding-agent`, and alias targets) and the author is not that persona | the mentioned persona (one event per persona named) |
| `REPORT` | a `## REPORT` or `## REVIEW` comment by someone other than the card owner | the card owner (first assignee, else the EPIC owner) |
| `HUMAN_COMMENT` | a comment by anyone the board does not know as a persona (a human; also an unlisted account) that mentions no persona | the card owner |

A Planka username becomes a persona id by lowercasing and turning `_` into `-`
(`sophia_marketing` → `sophia-marketing`). On the hub tenant the chief-of-staff account is the
gateway persona `main`, not a username. The Planka username stays `carlos` because that user's key is the hub tenant key. `carlos`, `carlos-admin`, `Carlos Hub Admin`,
`carlos-hub-admin`, `hub-ops` and `Hub Ops` resolve to `main`. That map is
built into the control-api image for `HUB_TENANT_SLUG` (default `hub`) and is also the chart
default `controlApi.sweep.personaAliases`. `SWEEP_PERSONA_ALIASES` overrides a key or adds a
spoke. Other tenants do not get the hub map. They do get the spoke front-door map: `antonio-admin` and `Antonio Admin` resolve to that spoke's `main`, so an old board mention still wakes the front door. A display name that does not resolve is not a
persona id, so it is not a wake target.

Never a fast-path event: a `## SWEEP` comment, the owner's own comments (its own `## REPORT progress` is not a report *to*
it), a persona mentioning only humans (that is the mail hand-off of C14), anything at or before the
cursor. The first time a card is seen its cursor is set and nothing fires: a fresh Control API
never wakes personas for history.

### Assistant-owned cards (hub tenant)

With `assistantRoute: live`, STATE `owner_type: assistant` routes to the work
queue instead of a persona turn. Fast path classifies REPORT/REVIEW as
`card.report`, an unheaded comment as `card.comment`, and an assistant mention as
`card.mention`. Every other heading, including SWEEP, is quiet. The hourly sweep
routes its findings directly as `card.stall` (P9.6 adds `card.no-report`).

Rows use `kind: event`, `mode: responders`, rule `hub-admin-assistant`.
The responder receives `axle.work.v1` with `event`, `cardId`, `boardId`,
`commentId`, triggering `rule`, `origin` (`{ rootId }` or null), and `deliveryId`.
There is no comment text. Only STATE `origin: "thread:<rootId>"` supplies the
origin; missing origin still wakes the assistant. An unavailable queue leaves
the event available for retry and never falls back to the persona in live mode.

A pending or claimed event row merges new events for that card. After handled,
the next event opens a new row immediately. The persona cooldown and in-flight
turn suppression below do not apply to assistant events. All paths share the
per-run cap. Off preserves the existing persona path; shadow audits proposed
assistant events while retaining that path. Persona-owned cards and spokes
retain their existing routing.

The `## SWEEP` comment on a delivered fast-path wake says
`woke hub-admin-assistant at <t> (mention <postId>)`.

**One wake per card per tick**: events on the same card coalesce; the strongest rule wins
(`MENTION` > `HUMAN_COMMENT` > `REPORT` > `STALE`), the newest time and the number of merged events are kept
and named in the turn message. A wake is **suppressed** (cursor still advances, so the event is
consumed) for exactly one reason, and that reason is on the `fastpath.run` audit row
(`data.suppressions[]`: `reason`, `cardId`, `rule`, `target`, `detail`; the first 20, wake reasons
before unmapped names):

| `reason` | When |
|---|---|
| `in-flight` | a `run-turn` for the card is queued or dispatched |
| `cooldown` | the card was woken less than `FASTPATH_COOLDOWN_SECONDS` (900) ago |
| `invalid-agent` | the target is not a persona id |
| `unknown-agent` | the target is a persona id but not a persona of the board |
| `cap` | the tick already issued `turn.maxPerRun` (5) turns |
| `turn-error` | `directives.create` rejected the turn; `detail` is the error |
| `assistant-enqueue` | the mention-queue enqueue for an assistant-owned report or stall failed; `detail` is the queue status or the error |
| `assistant-unconfigured` | an assistant-owned stall fired and the mention queue is not wired (a report falls back to the persona instead) |
| `unmapped-owner` | a human comment's assignee and EPIC owner are not persona ids |
| `unmapped-persona` | a mention did not resolve to a persona of the board |

The woken persona reads the whole card anyway, so a suppressed event is not lost.

What a wake does, per mode:

| Mode | Detect + cursor + audit | `## SWEEP <rule>` comment | `run-turn` |
|---|---|---|---|
| `report` | yes | no | no |
| `comment` | yes | yes (`... owner <persona> would be woken (mode comment)`) | no |
| `act` | yes | yes (`fast path: <detail> by <who> at <event time>` / `woke <persona> at <wake time> (directive <id>)`) | yes |

The turn is the C21 issuance: `type: run-turn`, `params {agent, cardId, boardId, rule, message,
timeoutSeconds, tools, model, correlationId}` validated against the same caps (`rule` may now also be
`MENTION`, `REPORT`, `HUMAN_COMMENT`); `bw_correlation_id` is `sweep:<slug>:<cardId>:<ms>` so
`GET /api/tenants/{slug}/spend?correlation=sweep:<slug>:<cardId>:` (C23) reads back what the wake
cost. The message names the event and the coalesced count, never the comment text: the persona
reads the card with its own tools.

## 2. Reading it

- `GET /api/tenants/{slug}/audit?event=fastpath.run`: one row per tick that found events, suppressed
  a wake, or failed a read (`counts.events`, `wakes`, `suppressed`, `rules`, `data.suppressions`,
  `trigger` `schedule` / `hook:<event>` / who ran it by hand). A tick with none of those is not
  audited: 288 empty rows a day tell nobody anything.
- `GET /api/tenants/{slug}/directives?status=queued` (or `dispatched`): the turns in flight;
  `reason` starts with `fast path <rule> on <card>`.
- The card itself: the `## SWEEP <rule>` comment carries both timestamps; the acceptance check for
  the canary is "a human comment on a Human Review card wakes the owner within 5 minutes", read from
  `woke <persona> at <t>` minus the comment's own time.
- `POST /api/tenants/{slug}/fastpath` runs a tick now and returns `boards[].wakes` with
  `target`, `directiveId`, `suppressed`.

## 3. Bounds and cost

No model is called by the check itself (`counts.modelCalls` is always 0). A tick costs one
`planka_board_summary` per active board (one Planka request per card for the last comment, the 60
most recently updated cards) plus one `planka_list_comments` per card that changed. The turns it issues are bounded by
C21: timeout, board-tool allowlist, budget lane, two recoveries then Human Review; plus the
fast path's own cooldown and per-tick cap. Estimated ceiling per tenant: `maxPerRun` turns every
`intervalSeconds` in the worst case, in practice one per human reply or coder report.

Tuning (fleet `hub/values.yaml`, human reviewer):

```yaml
controlApi:
  sweep:
    tenants: { canary: { enabled: true, mode: act } }
    # Optional. The image already maps the hub chief-of-staff onto main when this is unset.
    personaAliases: { hub: { carlos: main, "carlos hub admin": main, hub-ops: main, "hub ops": main } }
  fastPath:
    enabled: true         # false: poll off; the webhook still pokes
    intervalSeconds: 300  # >= 60
    cooldownSeconds: 900  # >= 60; one wake per card per window
```

## 4. Planka webhook (v2 stub)

`POST /api/tenants/{slug}/hooks/planka` accepts Planka 2.x webhook deliveries
(`{event, data: {item, included}, prevData, user}`) and pokes the fast path for the card named in the
payload (`commentCreate`, `commentUpdate`, `actionCreate`, `cardCreate`, `cardUpdate`,
`notificationCreate`; anything else is accepted and audited as `ignored`). Only the event name and
the card id are taken from the payload; the card is re-read through the governed gateway, so a forged
or partial body can at most trigger a check that finds nothing.

Verification: the tenant's shared secret as `Authorization: Bearer <secret>` (what Planka sends when
the webhook has an `accessToken`), `X-Axle-Webhook-Secret` or `?secret=`; compared in constant time; a
wrong secret and an unknown slug both answer 401. Secrets: `PLANKA_WEBHOOK_SECRETS` (JSON per slug,
Deployment env) and/or `PLANKA_WEBHOOK_SECRET` (shared; hub values `controlApi.plankaWebhook.enabled`
with Secret Manager `platform--control-api--PLANKA_WEBHOOK_SECRET`). Replay safety: the hash of the
body is remembered for `PLANKA_WEBHOOK_REPLAY_SECONDS` (600); the same delivery answers 202
`duplicate: true` and runs nothing; an item older than the window is `stale`; and the pipeline is
cursor-based, so even a replay that slipped through cannot wake a persona twice. Every delivery is
`hook.planka.received` on the tenant stream (event, kind, card, `duplicate` / `stale` / `ignored` /
`ran`, delivery hash prefix, byte count; never the text).

**Not wired yet** (follow-ups, outside this card):

1. The Planka module does not create a webhook. Planka 2.1 has a `Webhook` model (admin UI
   *Webhooks*: name, URL, access token, events) and the `WEBHOOKS` env of 2.0; the module chart
   (`modules/planka`) would set URL
   `http://control-api.platform.svc.cluster.local:8080/api/tenants/<slug>/hooks/planka`, the
   per-tenant secret as access token, events `commentCreate, cardUpdate`.
2. Network: Planka pods in `spoke-<slug>` egress under the module's NetworkPolicy; an allow to the
   Control API (platform namespace, port 8080) is needed, and the platform ingress allow for
   `control-api` must admit the Planka pods (today it admits tenant sidecars).
3. Until both land the poll is the path; `controlApi.fastPath.enabled: false` is the switch once
   Planka pushes reliably.

## 5. Canary verification (acceptance 3)

1. Canary in `act` mode for the sweep (`controlApi.sweep.tenants.canary.mode: act`) with the tenant
   JWT signing key configured; `GET /api/tenants/canary/projects` answers 200.
2. Take a card in `Human Review` whose last comment is a `## DECISION NEEDED` mentioning Casey.
3. Casey comments on it (no mention needed).
4. Within 5 minutes the card shows `## SWEEP HUMAN_COMMENT` with `fast path: human comment by casey
   at <t0>` and `woke <owner> at <t1> (directive <id>)`; `t1 - t0 < 300 s`;
   `GET /api/tenants/canary/audit?event=fastpath.run` has the tick;
   `GET /api/tenants/canary/directives/<id>` ends `done` with the sidecar's envelope.
5. To force the tick: `POST /api/tenants/canary/fastpath` with the hub token.

## 6. Relationship to the project-sweep skill

The fast path and the hourly sweep detect. They do not decide. The [project-sweep](../skills/shared/project-sweep/SKILL.md) skill (section "Relationship to the Planka watchdog") starts from the flags instead of reading every board again.

| Detector | What it records | Who a comment mentions |
|---|---|---|
| Hourly sweep | `stall` and `human-only` rows on `GET /api/tenants/{slug}/projects?flags=1` (same auth as the projects read). `human-only` covers `HUMAN_NO_MENTION`, `HUMAN_WAIT`, a card already at a human gate, `action: human-review`, and `HUMAN_HANDOFF` | Watchdog comments contain no assistant mention. Blockers and Human Review get flags plus identifier-only admin queue intake, no card writes or recovery turns; the EPIC human remains a human: line |
| Fast path (this runbook) | a new mention, `## REPORT` / `## REVIEW`, a human comment, or a stall `## SWEEP` on an assistant-owned card, since the card's cursor | the owning persona, one bounded turn. An assistant-owned report or stall enqueues `@hub-admin-assistant` (`axle.work.v1`) instead of that turn. It does not mention Casey |

The [unblock-pass](../routines/hub-admin/unblock-pass.md) unions human-only and stall-at-gate flags with Blockers and Human Review. It skips pending/claimed events (requires verified cross-responder visibility), and writes headed non-report bookkeeping to avoid self-wakes. Persona owners may wake once per proposal. Escalations use a covered hour, not the retired 30-minute timeout; thread approvals/rejections are copied onto keyed proposal records before action. Assistant report/stall/no-report events remain the immediate path outside the watchdog's gate-list hold.

`flags=1` is empty until this control-api image has swept the tenant. An older image ignores the query and returns board snapshots, with no `flags` array. The skill does not scan every board to fill that gap.

## 7. Failure modes

| Symptom | Cause | Action |
|---|---|---|
| `503 fast path not configured` | no `SWEEP_TENANTS`, no tenant JWT key, or `FASTPATH_ENABLED=false` | hub values `controlApi.sweep.tenants`, `tenantJwt.enabled`, `fastPath.enabled` |
| events counted, `wakes: 0`, `suppressed: n` | a wake was suppressed | `data.suppressions[].reason` (and `boards[].wakes[].suppressed`): `in-flight`, `cooldown`, `cap`, `invalid-agent`, `unknown-agent`, `turn-error`. Add the persona to the EPIC `contributors` for `unknown-agent` |
| a human comment woke nobody and `suppressions` says `unmapped-owner` | the assignee and the EPIC owner are display names, not persona ids | on the hub, `Carlos Hub Admin` and `Hub Ops` must resolve to `main` (image builtin, or `controlApi.sweep.personaAliases`). On a spoke, `Antonio-Admin` must resolve to `main` |
| `@carlos` woke nobody and `suppressions` says `unmapped-persona` | the mention token is not the persona id `main` | the hub map; a spoke does not inherit the `carlos*` keys. `@carlos` stays the hub Planka username |
| a human comment woke nobody | the author is a persona of the board (its username maps to a listed persona id) | a persona is never a human; use `MENTION` |
| the same event woke twice | should not happen: cursor + in-flight + cooldown; check `fastpath.run` rows for two runs with the same `cardId` and file a `support` request with the audit ids | |
| webhook `401` | wrong secret for the slug, or the tenant is unknown | `PLANKA_WEBHOOK_SECRETS` / shared secret; slug spelled as the tenant row |
| webhook `202` with `ran: false` | duplicate, stale, ignored event, or the fast path is off | body fields say which |


## Assistant card routing staging (P9.3)

`controlApi.fastPath.assistantRoute` / `FASTPATH_ASSISTANT_ROUTE` accepts `off`
(default), `shadow`, or `live`, and controls both fast path and hourly sweep.
Shadow audits `event.shadow` with the STATE origin and keeps the existing persona
wake. Live routes assistant-owned cards through the responders queue, including
boards without an EPIC. Only STATE `origin: "thread:<rootId>"` selects a thread;
prose Origin lines are not a routing source. Missing origin still enqueues work.

Event rows have stable `event:<sha256(cardId|commentId|event)[:24]>` ids and no
comment text. Pending or claimed rows merge new events per card; handled rows
allow the next event immediately. The persona cooldown and in-flight directives
do not suppress these events. The shared per-run cap still applies, and queue
failures or a cap leave the fast-path cursor available for retry.

P9.7 requires a fleet image/chart pin, origin backfill, two working days in
shadow, and operator approval before live. This code change performs no rollout.

### Missed event notice (P9.5 / F29)

The existing responder sweep also checks pending event rows after it releases
expired claims. When every responder is exhausted (at least two minutes old),
or nobody claims within 30 minutes, it marks the row missed and audits
`event.missed`. Active claims are left alone. A control-bot reply goes to the
STATE origin root; without an origin it goes to the configured ops channel,
which must match `policy.channels.ops`, as for routine misses.

Set `controlApi.fastPath.cardBaseUrl` (`FASTPATH_CARD_BASE_URL`) to the hub's
public HTTPS Planka base URL before enabling live. With that value absent,
missed-event notices stay disabled and rows remain available to responders.
The line includes only the configured card link and the REPORT's parsed
`RESULT PASS` or `RESULT FAIL` token. Missing/malformed results say `RESULT UNKNOWN`;
worker prose never enters the notification or audit. No bot line is sent in off
or shadow mode. The missed audit records whether chat delivery succeeded.
Explicit rejected/failed sends release the missed reservation for the next
sweep; concurrent sweepers cannot send while that reservation is held. A crash
before releasing a failed reservation can still lose the notice, and a remote
commit followed by a transport error can duplicate it on retry. This is not
exactly-once delivery.


### Local DISPATCH liveness (P9.6 / F30)

Assistant cards in In Progress use `DISPATCH_NO_REPORT` in live mode instead of
`NO_REPORT`. A `## DISPATCH` comment carries `report_by: <positive integer minutes>`.
Without a valid field, `policy.delegation.report_by_minutes` applies, or 90 when
unset. The supported policy range is 1 to 525600 minutes. A REPORT after the
DISPATCH clears its deadline; PROGRESS, REVIEW and sweep bookkeeping do not.

An expired unanswered DISPATCH yields `card.no-report` with the DISPATCH comment
id as its dedupe key. Repeated sweeps, including after handled, never enqueue it
again. A later DISPATCH has its own deadline. No runner row or workstation
heartbeat is needed, and this finding never becomes a persona run-turn or
server retry. The assistant inspects and relaunches the worker if appropriate.
Persona `NO_REPORT` is unchanged. Off retains the old rules; shadow audits the
new event while preserving the old persona wake. No live value is set here.
