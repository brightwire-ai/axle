# Spoke-to-Hub Tickets PRD: the Fleet Support board and resume-on-resolve

| Field | Value |
|---|---|
| Product | How a spoke agent that is stopped by an MCP, skill or infrastructure problem asks the hub for help, how the hub works the ticket to completion, and how the waiting work resumes when it is done |
| Status | v0.3 for review (reviewer seat; `docs/prd/**` is merge Class A per `docs/plan/merge-classes-plan.md`) |
| Date | 2026-09-22 (v0.1); 2026-09-23 (v0.2); 2026-09-25 (v0.3) |
| Author | your-org-agent (Claude Fable 5.1), coordinator seat, from a read-only pass over the legacy hub (`gcp-admin-docs`, `fleet-api`, `gcp-admin-portal`, the VM skills and memory), the exported Brightwire spoke, and `axle`, `your-org-fleet`, `agent-packs` at `origin/main` |
| Ask (Casey, 2026-09-22) | "When spoke agents encounter an MCP, skill or infrastructure issue that stops them from doing something, they could submit a ticket to the hub agents; if reasonable it gets fixed or approved. Submission was fine, but we didn't make sure tickets were completed or communicate completion back to the spoke agent. Some spokes don't use Mattermost, so that channel can't be the medium. We wanted the spoke agent to resume its session or thread once the issue was resolved. Perhaps a Planka-based ticket system with a watchdog makes sense. Refactor it." |
| Parent | `docs/prd/axle-platform-prd.md` (9.1 requests, 9.2 hub agents, 12.1 delegation, 14.1 governed gateway); ADR-003 (hub-spoke contract), ADR-006 (operating model) |
| Companion | `docs/prd/spoke-project-workflow-prd.md` v0.2 (board conventions 5.3, bus 5.4, sweep 5.6, mentions 7.2) and its plan `docs/plan/spoke-project-workflow-plan.md` (cards C01 `card-state.v1`, C14 mention e-mail, C20 sweep, C21 `run-turn`, C22 fast path, C50 dataset producer, H01 hub boards). Implementation plan for this PRD: `docs/plan/spoke-to-hub-resolution-plan.md` (`brightwire-ai/axle#268`) |
| Operator | Tickets the hub cannot close alone (`waiting-human`, `blocked`) are the IT operator's queue: `docs/prd/it-operator-prd.md`, `ADR-010`. Loop dependencies (sweep directive client, routing by role, turn guardrails, outcome recording) are the workflow skill plan's PF-03, PF-05, PF-06, PF-07, PF-08, PF-10 and land before the ticket rules |
| Pilot | tenant-a-energy (synthetic tickets; the Brightwire-owned demo and canary spoke, `docs/plan/canary-consolidation-plan.md`), then Brightwire (Section 8) |

---

## Executive summary

A ticket is a **Planka card on the hub's `Fleet Support` board**, created by a spoke persona through
one tenant-scoped Control API call, worked by the hub personas (Sonya triages; Diego and Mateo fix
through runner PRs, requests and directives; Casey decides by card mention), and **closed back into
the spoke**: the Control API writes the resolution on the spoke's parked card, then issues one bounded
`run-turn` directive (rule `TICKET_RESOLVED`, the existing C21 type) to the spoke sidecar, which wakes
the owning persona so the parked work continues in the session or thread it was filed from. No
chat channel is in the loop: Planka card mentions with e-mail reach the humans, the Control API
reaches the agents, and Mattermost or Teams are optional mirrors. A deterministic hourly sweep
with no model on the hub board (ticket aging, unassigned, waiting on a human) and on every spoke
board (parked cards whose ticket closed) makes "filed but never finished" and "finished but never
told" impossible by construction rather than by discipline. Every transition, comment, card write and
wake is an event on one ledger (2.7); both boards are projections of it, and the tickets the hub
cannot close alone are the IT operator's queue (`docs/prd/it-operator-prd.md`).

The legacy system got the first half right and lost the second half three times over: the
resolution write (`PATCH /api/support/:id`) called no notifier; the spoke side polled nothing; the
Mattermost close-note was a manual step that was switched off by default and, when on, went to a
thread the hub could not see. This PRD keeps the legacy doctrine that worked (one intake, a
categorised ticket, an operator board, a dual "record plus card" view, an intake watchdog) and
replaces the mechanism.

---

## 1. Legacy design and why completion and communication back failed

### 1.1 The design (2026-07 to 2026-09)

| Step | Mechanism | Artefact |
|---|---|---|
| Submission | Spoke skill `spoke-fleet-comms` ("hub intervention path whenever you need hub admin support, a decision, missing platform capability") posts `POST /api/pods/<slug>/support` to the fleet-api with the slug-scoped `FLEET_CONFIRMATION_TOKEN`; payload `category` (`health, access, deployment, configuration, question, skill-bug, agent-feedback`), `severity`, free-text `summary`, optional `threadId`, `spokeSessionKey` | `~/.openclaw/skills/spoke-fleet-comms/SKILL.md`; `openclaw-seed/skills/spoke/spoke-fleet-comms/scripts/escalate.sh`; `fleet-api/server.js:1672` |
| Other producers | `report-skill-bug` (same endpoint, `category=skill-bug`, "you don't need to follow up"); nightly `spoke-daily-friction` digest (`agent-feedback`); `fleet-residual-ticket.sh` after two unhealthy fleet-health cycles; the portal's research-egress ledger (fire-and-forget, errors swallowed) | `~/.openclaw/skills/report-skill-bug/SKILL.md`; `openclaw-seed/skills/spoke/spoke-daily-friction/`; `~/.openclaw/skills/fleet-health/scripts/fleet-residual-ticket.sh`; `gcp-admin-portal/lib/research-access/fleet-ledger.ts:39-47` |
| Record | Cloud SQL `support_requests` with `status in (open, acknowledged, resolved, rejected)`, `planka_card_id`, `hub_thread_id`, `planka_list`, `resolution`, `resolved_by` | `fleet-api/server.js:53`, `fleet-api/persistence.js:175-214` |
| Operator view | Async best-effort mirror to a card on the hub **Spoke Support** Planka board (`9000000000000001002`), list mapping `open → Backlog, acknowledged → In Progress, needs spoke → Question, needs human → Blocker, resolved/rejected → Done`; failures queued in `support_planka_outbox` | `fleet-api/server.js:344-440`; `gcp-admin-docs/docs/runbooks/hub-spoke-ticket-system.md:41-94` |
| Hub pickup | Cron `support-triage` (hourly) drains `GET /api/support?status=open`; cron `support-intake-watchdog` (every 10 min) flags open tickets not acknowledged after 15 min; the hub-only `loop-watchdog` saw only `[[loop:spawn]]` markers, hence the second cron | `~/.openclaw/skills/support-triage/SKILL.md`; hub `cron_jobs` `f5b44dec`, `b331fb18` |
| Resolution | Hub agent fixes, then `PATCH /api/support/:id {status, resolution, resolvedBy}` (hub token only) and moves the card; **dual-close invariant**: "a ticket is not done until both Fleet status is resolved or rejected and the Planka card is in Done"; `closure-sweep.sh` reconciles drift | `fleet-api/server.js:1944-2022`; runbook lines 145-181 |
| Communication back | Mattermost webhook post at **create** only, and only for `critical` or `notifyAlways`; a manual close-note in Mattermost, default `MM_CLOSE_NOTES=off` since 2026-08-20; the spoke "polls Fleet GET for machine status" | `fleet-api/server.js:455-477, 1731`; support-triage "Notify"; `gcp-admin-docs/docs/fleet-api/spoke-hub-communication.md:103, 166, 222-249` |
| Human UI | None. The admin portal has a read-only registry of ticket *kinds* (`ledger_only: true`, `escalation_path: hub_admin_human`) and no queue, approve or deny | `gcp-admin-portal/app/api/fleet/tickets/route.ts`; `lib/research-access/ticket-kinds.ts` |

The sibling "Plane C" collaboration requests (`collaboration_requests`, `WorkRequest`) had the one
thing the ticket plane lacked, an owner wake (`fleet-api/collab-owner-wake.js`), and even that
degraded to `{mode: 'log'}` when `WORKREQUEST_WAKE_URL` was unset and its SLA sweeper shipped
flag-gated off (`WORKREQUEST_SLA_SWEEPER || '0'`).

### 1.2 What the record shows

- Multi-day acknowledged limbo with no signal to the filer: Gmail access ticket `5ee50f8d…`
  "acknowledged (still needs Gmail enablement)" then "resolved" two entries later in the same
  day-file, days apart (`~/.openclaw/workspace/memory/2026-07-28.md:597, 643`).
- The escalation channel itself was down for a spoke and nobody could tell: "Spoke blocked on
  /support 401: SM secret + k8s fleet-confirmation-token + fleet SPOKE_TOKENS + pilot slugs missing
  from deploy close-out" (`2026-07-28.md:594`).
- The hub's own postmortem: "Real spoke needs … sat `open` for days. Mattermost webhooks gave
  humans a ping but no owner and no drain" (`gcp-admin-docs/docs/architecture/multi-hub-standardization.md:79-81`);
  "Configuration/access/health tickets … sat `open` forever unless a human happened to look"
  (`spoke-hub-communication.md:36`).
- Notification aimed at the wrong place: "Fleet field `threadId` is often the spoke-side MM thread
  … posting there does not notify the human admin on the hub", confirmed on `5ee50f8d` on
  2026-07-29 (support-triage skill); "Hub↔spoke MM is not a bridge … the hub does not see
  `#harnessos-admin` threads" (`archive-2026-08.md:526`). Agents that replied in-thread believed
  they had reported and had not.
- On the Brightwire spoke every channel created for coordination stayed empty
  (`delivery/blockers` 0, `delivery/handoffs` 0 messages; project workflow PRD 2.2), while real
  traffic ran in department channels. A chat channel was never the medium the agents used.
- The legacy hub Mattermost, now imported into the Axle hub chat (team `brightwire`, 40 public
  channels), has no `blockers`, `handoffs` or `tickets` channel: the ticket queue never lived in
  chat. Ticket traffic is in `#support` (371 posts, header "Queue: Fleet /support · Multi-step:
  Planka Support bus"), `#agent-skills` (the fleet-api webhook opened one thread per ticket there)
  and `#planka-projects` (nightly "Blocker Digest"). In `#support`, 55 of 76 root posts have zero
  replies; every relayed spoke ticket (`🚨 critical — <slug> | <category> … Ticket <uuid>`) has
  zero replies; Sonya's `Blocked: <slug> … Human decision needed` roots (12 between 09-19 and
  09-21) repeat every few hours unanswered; Casey asked "is this ticket complete?" or "status of
  hub ticket …?" more than twelve times, so the human had no push either. No spoke bot account
  exists in the hub chat, so a DM to the filer was never possible.
- The hub's own diagnosis, in `#support` on 2026-09-08 (Sonya): "**hub SoT is closed; the spoke
  was never told.** 1. Dual-close only hit hub systems (Fleet PATCH + Planka Done) … does not
  wake the spoke agent. 2. No hub→spoke close push … `fleet-post.sh` step didn't happen. 3.
  Quiet-path MM: `MM_CLOSE_NOTES=off` by default; severity `high` not `critical`, so no hub MM
  close-note either. Spoke's filing thread stayed 'open-looking' with no close reply. 4. Spoke
  agents … don't subscribe to hub Planka Done." (`threadId=null, hubThreadId=null` on the record.)
  Spokes re-opened tickets after observing behaviour ("web_fetch issue is NOT resolved", 09-02;
  "Browser … still failing … after hub ticket <uuid> was closed", 09-08). An earlier fix
  (2026-07-29, mandatory close-note in the `#agent-skills` thread) repaired the hub-human leg and
  left the spoke leg open.
- A relayed ticket body in `#support` (2026-09-02) contained an admin token in clear text; the
  intake had no secret scan.

### 1.3 Failure analysis

1. **No return path existed.** The resolution write returned after updating the row; it called
   no notifier, issued nothing to the spoke, and nothing on the spoke polled `GET /api/pods/<slug>/support`
   (the spoke's only CronJob polled confirmations). Resolution was write-only.
2. **The chat leg was optional, misdirected and then switched off.** Create-time posts fired only
   for `critical` (the docs promised `warning` and `skill-bug` too; `notifyAlways` was unreachable
   because no intake handler set it); close-notes were manual and defaulted off; the only thread
   id on the record pointed at a spoke thread the hub could not see. Spokes without Mattermost had
   no leg at all.
3. **Two ledgers, two writers.** Fleet status and card list were each authoritative for someone,
   so a "dual-close" rule and a reconciler script were needed, the outbox had no timer, and
   `Question` and `Blocker` both projected to `acknowledged`, so "waiting on you" was invisible to
   the spoke.
4. **Completion had no owner and no clock.** Acknowledged tickets had no SLA, no assignee field
   the sweep read, and the escalation to a human was a one-line chat post; the intake watchdog
   covered only the first 15 minutes.
5. **The filer forgot.** Skills told the agent to move on ("you don't need to follow up"); the
   blocked work was not parked anywhere a sweep could find, so even a resolved ticket resumed
   nothing.

### 1.4 What Axle carries forward today (verified 2026-09-23)

Axle replaced the fleet-api with the Control API `requests` queue, and the gap came with it. The
`support` request kind exists (`services/control-api/src/requests.js` `REQUEST_KINDS`) but has no
application path (`Requests.apply()` answers `501 kind support has no automated application path;
apply by hand and POST .../applied`); the outcome reaches the tenant only by polling
`GET /api/tenants/<slug>/requests` (`Requests.poll()` flips states on PR merge, no push); the spoke
skill still says "read your own requests back to learn the state"
(`agent-packs/spoke-base/skills/spoke-fleet-comms/SKILL.md` 1.0.0), and the hub skill still says
"the spoke reads its own requests back … post one in-thread note through `hub-fleet-comms`"
(`agent-packs/hub/skills/support-triage/SKILL.md` 1.0.0).

What the workflow plan has since delivered (all merged, board cards in `Review`):

| Piece | State | Source |
|---|---|---|
| `card-state.v1` (C01) | schema and parser shipped; `board-conventions` knows `Blockers` but not `needs-hub` / `blocked_on` / `## TICKET` | `agent-packs:schemas/card-state.v1.json`, `spoke-base/skills/board-conventions/SKILL.md` |
| Deterministic sweep (C20) | in the Control API, 12 rules over `planka_board_summary`, modes `report / comment / act`; **tenants tenant-a-energy, canary, brightwire in `report`**; the hub's own boards are not swept (`hub` is not a sweep tenant) | `services/control-api/src/sweep.js`; `your-org-fleet:hub/values.yaml` `sweep.tenants` |
| Bounded turn (C21) | `run-turn` directive type on both sides, caps (timeout, tool allowlist, model lane, correlation id). **Not executable on any spoke yet**: the sidecar image ships no `openclaw` CLI and the handler rejects with "the sidecar image does not ship the gateway CLI; run-turn needs it or a gateway RPC path". The handler also fixes the session key to `agent:<persona>:card:<cardId>`; it cannot target the parked session | `services/sidecar/src/handlers.js`; `services/control-api/src/directives.js`; `docs/status/2026-09-21-overnight-run.md` (C21 acceptance 3 blocked) |
| Fast path (C22) | 5-minute `MENTION / REPORT / HUMAN_COMMENT` check and Planka webhook receiver; report mode; webhook off (no secret minted) | `services/control-api/src/fastpath.js`; `hub/values.yaml` `fastPath`, `plankaWebhook` |
| Spend read-back (C23) | route exists; **off** until the LiteLLM spend key is minted, so sweep spend is `null` | `hub/values.yaml` `spend.enabled: false` |
| Mention e-mail (C14) | `mail.enabled` in the Planka module chart; **not enabled on the hub Planka** (`bootstrap/values/hub-boards.yaml` has SSO and `humanAdmins` only) | `modules/planka/chart/values.yaml`; `your-org-fleet:bootstrap/values/hub-boards.yaml` |
| Persona identities (C15) | PostSync hook mints one Planka user and key per listed persona plus `coding-agent`, seeds two template boards; the `identities.personas` list is not yet set on the hub or Brightwire | `modules/planka/chart/values.yaml` `identities`; `spokes/example/modules.yaml` |
| Hub Planka (H01) | **live** at the hub boards host with SSO from realm `hub`, Casey and Carlos as managers; project `Axle platform` with seven boards; **no `Fleet Support` board yet**. `hub` is a governed-gateway tenant with `planka` and a `mcp-planka` tenant, so the Control API can already write hub cards with a self-minted `hub` JWT | `brightwire-ai/axle#253`, `your-org-fleet#297`, `#299`; `hub/values.yaml` `governedGateway.tenants.hub`, `mcp.servers.planka.tenants` |
| Merge path for docs and skills | `docs/plan/**`, `docs/prd/**` and `agent-packs` `*/skills/**` are merge Class A (reviewer approve + green checks, no human) | `docs/plan/merge-classes-plan.md` |

The sidecar can observe sessions (`sessions.list`, `services/sidecar/src/gateway.js`) for the
idle-gated `restart`, but a session is resumed from outside only through `run-turn`, which is why the
execution path of `run-turn` (CLI in the sidecar image, or the gateway RPC the sidecar already holds)
is the first question of the implementation plan (T-O9).

---

## 2. Target design

### 2.1 One sentence

A spoke persona files a ticket through the Control API; the ticket is a card on the hub `Fleet
Support` board and a row in the Control API; the hub works it to `resolved`; the Control API writes
the outcome on the spoke's parked card, issues one bounded `run-turn` (rule `TICKET_RESOLVED`) to
the spoke sidecar, and that turn resumes the waiting persona; hourly sweeps on both sides guarantee nothing waits
unseen.

### 2.2 The board

`Fleet Support` is a **standing workflow board** on the hub Planka (`boards.axle.example.com`,
project `Axle platform`, next to the platform's own project boards, H01) owned by **Sonya**
(department lead for support, D8). Because a ticket has the same states as a work card it uses
the project-board list set from the workflow PRD rather than the content-calendar set, so
`planka_board_summary`, the sweep rules and the `card-state.v1` parser are reused unchanged:

| List | Ticket state | Meaning |
|---|---|---|
| `Backlog` | `new` | Filed, not yet triaged |
| `In Progress` | `triaged`, `in-progress` | Sonya has classified it and named the fixer; work is happening (runner PR, request, directive, diagnosis) |
| `Question` | `waiting-spoke` | The hub needs information or a confirmation from the filing persona |
| `Human Review` | `waiting-human` | Only Casey can decide or act (`@casey` mention on the card, e-mail) |
| `Blockers` | `blocked` | Waiting on something outside the hub agents' hands other than Casey (needs-apply, vendor, upstream fix) |
| `QA` | `resolved` | Fix landed and the spoke has been told; awaiting the spoke's confirmation |
| `Done` | `closed`, `rejected`, `duplicate`, `deferred` | Terminal; the `card-state.v1` block carries the outcome |

Card title `<kind>: <tenant> — <one line>`. Fixed labels from the workflow PRD apply
(`needs-human`, `stalled`, `over-estimate`), plus the ticket labels `kind:mcp-issue | skill-issue |
infra-issue | feature-request | access-request`, `sev:critical | warning | info`, and
`tenant:<slug>`. Every card carries the `card-state.v1` JSON block with a `ticket` object
(Appendix A.3): id, kind, tenant, persona, fingerprint, occurrences, the parked card and session
reference, SLA clock, outcome and resolution pointers.

### 2.3 Filing: one Control API call

`POST /api/tenants/<slug>/tickets` (tenant token or a persona through the sidecar loopback proxy,
which already stamps the persona). Body, all fields plain text and validated for secret patterns
(the redaction rules of the repo tools):

```
kind:            mcp-issue | skill-issue | infra-issue | feature-request | access-request
severity:        critical | warning | info            (default warning)
title:           one line
summary:         what you were doing, what happened, what you tried
evidence:        { tool | skill | module, error (first 500 chars), request_id, occurred_at, steps[] }
desired_outcome: what "fixed" looks like for you, testable
blocked:         { board_id, card_id, card_url, session_key, persona }    the parked work
fingerprint:     optional; server computes sha256(tenant, kind, subject, error_class) if absent
origin:          optional; { channel, conversationId, threadId } of the human's conversation, identifiers only (ADR-008 (2))
```

Every tenant POST accepts an `Idempotency-Key` header (retries from a persona that lost its turn
mid-call are harmless; the fingerprint stops doing double duty as retry protection). Every response
carries a one-line `status_text` the persona can relay to a human without interpreting states.

Response `201 {id, card_url, state: new, fingerprint}` or `200 {id, state, attached: true}` when
the fingerprint matches an open ticket (Section 5.3). The Control API creates the row, creates the
card through the governed gateway with a self-minted `hub` JWT (the same path the sweep uses, C20),
writes the `card-state.v1` block, sets label and title, and emits `ticket.created`. A card that
cannot be created is not a silent outbox: the row exists, the card creation is retried by the
hourly sweep, and the `tickets` dataset shows `card_missing`. The filing, the card write and the response are
events on the ticket (2.7); a card that later drifts from the record is rewritten by the sweep, not
only a card that is missing.

### 2.4 Working the ticket on the hub

| Who | Does | Through |
|---|---|---|
| Sonya (`ticket-triage`) | Within the triage SLA: classify, set severity, name the fixer (herself, Diego, Mateo, Carlos), pick the resolution path, write `## TRIAGE` (diagnosis, plan, ETA); dedupe against open tickets; reject with reason when out of scope | `POST /api/tickets/<id>/triage {assignee, severity, path, note}`; the API moves the card and sets the assignee |
| Diego / Mateo / Sonya (`ticket-resolve`) | Fix through one of four paths: (a) **runner PR** (pack skill fix, module values, fleet pin, docs), (b) **Control API request** (budget, persona, module-optin, integration, channel) linked as a child, (c) **directive** (`run-diagnostic`, `reload-config`, `restart` within scopes), (d) **guidance** when the spoke misuses a tool or skill (resolution is the instruction); write `## REPORT` at every exit | `POST /api/tickets/<id>/resolve {path, ref: {pr | request_id | directive_id}, resolution, evidence[]}`; the API tracks the ref and flips to `resolved` when the PR merges and Argo syncs, the request is `applied`, or the directive is `done` |
| Casey | Decides on `Human Review` cards by commenting on the card; merges PRs; runs needs-apply steps | Planka mention e-mail (C14 on the hub Planka; Casey is an SSO user with an e-mail); the fast path (C22) or the sweep turns the human comment into the next transition |
| Sonya (`ticket-close`) | Verifies the fix landed (opens the PR merge, the request state, the directive result), writes the **resolution note in plain language** the spoke persona can act on, closes | `POST /api/tickets/<id>/close {outcome, resolution}` triggers Section 3 |

Sonya may also `ask-spoke` (`Question`), `needs-human` (`Human Review`, mention), `block`
(`Blockers` with the external dependency named) and `defer` (feature requests become a card on the
platform project board; the ticket closes as `deferred` with the card link, and the spoke is told
so it stops waiting). Every transition is one Control API call; **the Control API is the only
automated writer of both the row and the card**, which removes the legacy dual-close problem. A
human moving a card by hand is an input event: the sweep maps the list to the state, applies it,
and if the move is to `Done` without a resolution note it moves the card back to `In Progress`
with a `## SWEEP` comment asking for the note (the spoke must never receive an empty resolution).

### 2.5 State machine and SLAs

```
new ──triage──▶ in-progress ──resolve(ref)──▶ resolved ──confirm ok / 48 h──▶ closed
 │                 │   ▲                          │
 │                 ├── ask-spoke ──▶ waiting-spoke ┘ (answer resumes in-progress)
 │                 ├── needs-human ▶ waiting-human ┘ (human comment resumes)
 │                 └── block ──────▶ blocked ──────┘ (dependency cleared resumes)
 ├──reject──▶ rejected        ├──defer──▶ deferred (card on the platform board)
 └──attach──▶ duplicate       resolved ──confirm not-ok──▶ in-progress (reopened, evidence)
```

| Clock | Default | Fires |
|---|---|---|
| Triage (`new` → triaged) | 1 h; `critical` 15 min | `TICKET_UNTRIAGED`: bounded turn for Sonya; second miss mentions Carlos; third mentions Casey |
| Resolution target (`in-progress` → `resolved`) | `mcp-issue`, `skill-issue`: 1 business day; `infra-issue`: 4 h `critical`, 1 business day otherwise; `access-request`: 1 business day (request decided); `feature-request`: triage decision in 1 business day, then `deferred` with a card | `TICKET_OVER_SLA`: label `stalled`, mention Casey with the ticket age and what it is blocked on |
| No `## REPORT` while `in-progress` | 8 h | `TICKET_NO_REPORT`: one bounded turn for the assignee; two recoveries then `Human Review` (O2) |
| `waiting-spoke` | 24 h | `TICKET_WAITING_SPOKE`: comment on the spoke's parked card and one bounded turn for the filing persona; 3 business days: mention the spoke's named human on the parked card |
| `waiting-human` | reminder every 2 business days | `TICKET_HUMAN_WAIT`: re-mention on the card; no chat |
| `resolved` unconfirmed | 48 h | auto-`closed`; the spoke can reopen within 7 days by fingerprint |

Thresholds are placeholders tuned after the canary week (D11).

### 2.6 Relationship to `requests`

Requests stay the self-service path for **configuration changes** the tenant wants (budget,
persona, module-optin, policy, channel, integration, skill-promotion), evaluated against
`policies/delegation.yaml`. Tickets are for **something is stopping me**. A ticket may spawn a
request (an `access-request` for the Planka module becomes a `module-optin` request, approved by
Sonya within delegation) and closes when the request is `applied`. The `support` request kind is
deprecated in favour of tickets; `report-skill-bug` and `spoke-daily-friction` fold into
`skill-issue` and `feature-request` (the daily friction digest becomes at most one
`feature-request` ticket per day with the digest as evidence, or nothing).

### 2.7 The record: one event log, two boards as projections

The `tickets` row (Appendix A.1) is the head of an **append-only event log**, and every card is a
projection of it:

- `ticket_events`: `state`, `comment`, `link`, `card_write`, `directive_issued`, `directive_result`,
  `attest`, `verify`, `human_move`, each with the actor principal, the source (`api`, `sweep`,
  `fastpath`, `webhook`, `operator`), a correlation id and the idempotency key. A spoke reads them
  incrementally (`GET …/tickets/<id>/events?since=`, `GET …/tickets?updated_since=`).
- `ticket_parked`: **many rows per ticket** (`tenant, board_id, card_id, card_url, session_key,
  persona, origin`). A fingerprint attach (5.3) adds a row; close-back (3.2) writes and resumes
  every row, so ten spokes that hit one broken tool are all woken by the one ticket.
- `ticket_comments` with `visibility: tenant | internal`. Tenant-visible hub comments mirror to
  every parked card; all comments mirror to the hub card. A spoke may comment in any open state;
  a comment in `waiting-spoke` moves the ticket to `in-progress`, elsewhere it changes nothing.
- `ticket_links`, typed (`pr`, `request`, `directive`, `card`, `ticket`, `build`), each with a
  poll-to-state rule (PR merged and synced, request `applied`, directive `done`, build recorded),
  generalising the single `ref` of `resolve`.
- Card projections carry a content hash. The sweep rule `TICKET_CARD_DRIFT` compares and
  rewrites; every card comment carries the event id (`## TICKET <id> <event>`), so retries are
  idempotent. A human move on either board is ingested as a `human_move` event and then applied by
  the state machine (2.4), never trusted as state.

---

## 3. Communication back without Mattermost, and resume-on-resolve

### 3.1 Parking the blocked work (spoke side, `hub-ticket` skill)

1. The persona is on a card (project or workflow board) and hits a stop it cannot clear: an MCP
   tool errors consistently, a skill's instructions cannot be followed, an integration is
   missing, a module is down. It tries the skill's own recovery once (retry with backoff, an
   alternative tool), then files.
2. It calls `POST /api/tenants/<slug>/tickets` with the evidence template and `blocked` set to
   the card it is on and the session key it is in (`agent:<persona>:<key>` from the runtime).
3. It **parks**: moves the card to `Blockers`, adds label `needs-hub`, writes into the card's
   `card-state.v1` block `blocked_on: {ticket, since, fingerprint, resume: "<what to do first when it clears>"}`,
   posts `## REPORT blocked` with the ticket id and the resume note, and **ends its turn**. It
   does not poll and does not re-file; the fingerprint attach makes a repeat call harmless.
4. If the block is not tied to a card (a chat ask, a cron turn), the skill creates a card on the
   spoke admin persona's workflow board (`Platform` board, created by the spoke-base defaults) so
   that every ticket has exactly one parked card. The waiting persona is always addressable by
   card and by session key.

### 3.2 Pushing completion (hub side, Control API)

On `resolved` (and on `rejected`, `deferred`, `duplicate`, so the spoke never waits on a ticket
that will not be fixed):

1. **Durable first.** The Control API writes `## TICKET <id> <outcome>` on the spoke's parked card
   through the governed gateway with a self-minted tenant JWT, as the tenant's `fleet-support`
   system identity (a Planka user minted by the module hook C15; until C15, the tenant's existing
   key), with the resolution note, the evidence links, and what changed. It clears `blocked_on`
   and moves the card `Blockers` → `In Progress`. Even if everything after this step fails, the
   board shows the outcome and the spoke sweep will act on it.
2. **Then push.** For every parked row (2.7) it issues one `run-turn` directive to the tenant, exactly as the sweep and the
   fast path do (`type: run-turn`, `ticket: <id>`, `params.rule: TICKET_RESOLVED`, Appendix A.2):
   the message carries the ticket id, outcome, resolution, evidence links and the parked card; the
   params carry the persona, the card, the caps (timeout, tools, model lane), the correlation id
   `ticket:<id>:resume` and a **`sessionKey` override** naming the parked session. No new directive
   type: validation, the one-in-flight queue per tenant, timeouts, the fast path's in-flight
   suppression and the sidecar manifest are reused. A sidecar that is down receives it when it returns.
3. **Wake.** The sidecar `run-turn` handler (C21) gains the `sessionKey` override: if the parked
   session key still exists (`sessions.list`) the turn is injected into it; if it is gone, or no key
   was parked, the handler falls back to its own key `agent:<persona>:card:<cardId>` (a fresh
   session with the card as its context, the workflow PRD's L4 rule). It runs **one** turn under the
   caps and posts the directive result (`done` with `{sessionKey, resumed: existing|fresh}` and the
   correlation id, or `failed`). The handler executes the turn through the gateway `agent` RPC over
   localhost (T-O9 decided; `brightwire-ai/axle#300`, proven on the hub 2026-09-24). The directive
   result, including whether the persona wrote to the card (workflow skill plan PF-08), is recorded
   as a `directive_result` event on the ticket, so "woken, never confirmed" is visible per ticket. The brief says: ticket
   `<id>` is `<outcome>`; resolution `<note>`; your card `<url>` is back in `In Progress`; verify
   the fix against your `desired_outcome`, then either continue the card or call
   `POST /api/tenants/<slug>/tickets/<id>/confirm {ok: false, evidence}`.
4. **Confirm.** The persona's turn ends with `confirm {ok: true}` (or the 48 h auto-close) and the
   ticket is `closed`; `ok: false` reopens it `in-progress` with the new evidence and Sonya's
   bounded turn fires. A persona that cannot confirm in one turn simply continues the card; the
   sweep closes the ticket after 48 h.

Why a directive and not a chat post or a poll: the sidecar is the one component that exists on
every spoke regardless of chat channel, already authenticates to the Control API with the tenant
token, already executes typed instructions with results and audit, and is the only place with a
gateway RPC connection, so it is the only place a session can be resumed from outside.

### 3.3 The backstop: the spoke-side sweep

The workflow sweep (C20, Control API, hourly, no model) gains one rule per spoke board:
`TICKET_RESOLVED_PARKED`: a card in `Blockers` whose `blocked_on.ticket` is in a terminal state
and which has no `## TICKET` comment newer than the ticket's `resolved_at`. Action: perform step
3.2 (1) and (2) again. Because the sweep runs inside the Control API it reads the ticket state
directly; no cross-tenant call, no token on the spoke. A second rule, `TICKET_PARKED_AGING`
(parked more than 3 business days while the ticket is still open), mentions the spoke's named
human on the parked card so the tenant knows what it is waiting for, and labels it `stalled`
only at the SLA breach so the hub's escalation and the spoke's visibility stay in step.

### 3.4 Humans

Humans are reached by **Planka card mentions with e-mail** (D13, C14): the registered operator for
the ticket's binding, else Casey, on the hub board for `Human Review` (`docs/prd/it-operator-prd.md`;
the human registry of the reviewer-seat plan, RS31, carries `role: operator` and a binding); the
tenant's named human on the spoke's parked card for long waits. Mention e-mail is live on the hub
board; **a spoke's parked-card mention sends nothing until that spoke has Planka SMTP**, so the spoke
human path is promised per tenant only once `mail` is on (tenant-a-energy first). The spoke can always
read its own ticket (`GET /api/tenants/<slug>/tickets/<id>` returns state, assignee, resolution, ETA,
`status_text` and the tenant-visible comments) and Pulse shows it (Section 7).

**Origin-thread reply.** When a ticket carries `origin` (2.3), the outcome one-liner goes back to the
conversation the human asked in. The `message` tool is disabled in bounded turns, so the persona's
resume turn cannot post it; instead the **spoke sidecar** posts it deterministically, from the
ticket's `origin` through the tenant's own channel plugin (Mattermost or Teams), after the parked
card is written. No model runs, the hub holds no spoke channel credential, and it is still the spoke
speaking to its humans (ADR-008 (2), amended). The per-tenant broadcast mirror (`tickets.mirror.chat`)
stays **off** for every tenant (T-O6, decided): the card and the e-mail are the surfaces.

**Filing from a spoke board.** A spoke human who labels any card `needs-hub` has a ticket filed for
it by the spoke sweep (`TICKET_LABEL_FILED`), in the name of the card's owner persona, with the card
as the parked card and the label as evidence. It is the only human filing path on a spoke without
chat, and lands with the fleet rollout (Section 8, T4).

---

## 4. Watchdog

Both sweeps are the same deterministic engine (C20), scheduled hourly in the Control API, reading
boards through the governed gateway with self-minted JWTs and computing findings from data alone;
the model runs only in the bounded turn a firing rule schedules (PRD 5.6, L6). The hub board gets
the ticket rules of Section 2.5 (`TICKET_UNTRIAGED`, `TICKET_UNASSIGNED`, `TICKET_NO_REPORT`,
`TICKET_WAITING_SPOKE`, `TICKET_HUMAN_NO_MENTION`, `TICKET_HUMAN_WAIT`, `TICKET_BLOCKED_AGING`,
`TICKET_OVER_SLA`, `TICKET_RESOLVED_UNCONFIRMED`, `TICKET_CARD_MISSING`, `TICKET_LIST_DRIFT`,
`TICKET_CARD_DRIFT`);
every spoke board gets `TICKET_RESOLVED_PARKED`, `TICKET_PARKED_AGING` and `TICKET_LABEL_FILED`.
The ticket rules are a rule set of the one sweep engine and land after its directive client, routing
by role, freshness and turn guardrails (workflow skill plan PF-03, PF-05, PF-06, PF-07, PF-08). On the
hub board the Planka webhook (in-cluster, one secret) turns a human comment or move into an event
within seconds; the hourly sweep remains the backstop, and spoke boards stay on the sweep.

Escalation ladder for a ticket that is not moving: assignee (one bounded turn) → Sonya (one
bounded turn, if the assignee is someone else) → Carlos (mention) → **the registered operator for the ticket's binding, else Casey (mention on
the card, e-mail) after N hours**, default N = 24 h for `warning`, 4 h for `critical`, 5 business days for
`info`; the mention states the ticket, its age, the tenant, and what it is waiting on. Two
recoveries per ticket, then `Human Review` with `stalled` (O2). `critical` tickets also use the
fast path (C22): the create event wakes Sonya within minutes instead of the next hourly sweep.

Dead-man's switch: the sweep writes `sweep.run` audit events with counts; the Pulse tile turns
red when the last run is older than 2 h; a `critical` ticket older than its triage SLA with no
sweep run in between is the one case that still posts to the hub's `#fleet-health` channel, as a
platform alarm rather than a ticket notification.

---

## 5. Guardrails

### 5.1 What hub agents may do with a ticket, by stage (ADR-006)

| Resolution path | Stage 1 (now) | Stage 2 | Stage 3 |
|---|---|---|---|
| Diagnose (`run-diagnostic`, telemetry, repo reads, docs) | Sonya, Mateo, Diego | same | same |
| Approve a child request within `policies/delegation.yaml` (`budget` ≤ +25 % and ≤ USD 500, `persona` within the pack limit, `module-optin` for allowlisted modules) | Sonya, Carlos (audited `decidedBy: hub-agent:<persona>`) | same | same |
| `restart` (idle-gated), `reload-config` | Mateo (`directives:restart`); Sonya, Diego (`directives:diagnostic` kinds) | same | same |
| Fleet values change (module values, pins, `spokes/<slug>/modules.yaml`) by runner PR | `Human Review`: diagnosis and proposed diff on the card; Casey or the coordinator seat executes | Diego / Carlos runner PR, reviewer + human merge | same |
| Pack skill fix (`agent-packs`) or chart/service fix by runner PR | `Human Review` with the proposed patch as a comment | same | runner PR, reviewer + human merge; core paths always human |
| Anything touching IAM, secrets, Terraform, admission or network policy, delegation bounds | never; `Human Review` | never | never |

`policies/delegation.yaml` gains a `tickets` section (Appendix A.5): which kinds Sonya may close
without a human (`mcp-issue` and `skill-issue` when the resolution is guidance or a merged PR;
`access-request` when the child request was within delegation), the per-tenant open-ticket cap
and the per-ticket hub spend cap. Everything else is `Human Review`.

### 5.2 Budget

Supervision costs nothing when quiet (no model). Per ticket: bounded turns are capped by timeout,
tool allowlist and the budget model lane (the gateway has no USD cap; spend is read back by
correlation id, C21) and by count (two recoveries); runner spend per ticket is capped by the
runner's `budget_usd`; a per-ticket hub spend cap (default USD 5, delegation) moves the ticket to
`Human Review` with `over-estimate`. Per tenant: at most 10 open tickets and 30 filings per day;
beyond that the API answers 429 and the sweep mentions the tenant's named human on the `Platform`
board. Ticket spend is attributed to the hub (tenant spend is not charged for hub work). Ticket wakes draw
on the same per-turn, per-card and per-tenant budgets as every other bounded turn (workflow skill
plan PF-07) and `hub_spend_usd` is read from the same correlation spend (PF-09); there is no second
meter.

### 5.3 Anti-spam: fingerprint and dedupe

`fingerprint = sha256(tenant, kind, subject, error_class)` where `subject` is the normalised tool
or skill or module name and `error_class` the normalised error (status code and first token of the
message, digits and ids stripped). A filing whose fingerprint matches an **open** ticket attaches
to it (`occurrences += 1`, evidence appended, one `## REPORT attached` comment, no new card, the
filer's parked card is linked so it is resumed too). A match against a ticket **closed within 7
days** reopens it as `regression` rather than creating a new one. `spoke-daily-friction` submits
at most one `feature-request` per spoke per day. Fleet-wide, the same fingerprint from three or
more tenants within 24 h is one ticket labelled `fleet-wide` and triaged `critical`.

### 5.4 Audit and safety

Events `ticket.created | attached | triaged | asked-spoke | needs-human | blocked | resolved |
closed | rejected | deferred | reopened | escalated | directive.issued |
directive.result | comment | card.drift | attest | verify | human.move | confirm` on the tenant
stream and the hub stream, `decidedBy` the persona; `GET /api/tenants/<slug>/audit?event=ticket.*`;
a `tickets` section in the daily digest data. A tenant reads only its own tickets; hub-internal
comments (`internal: true`) are never returned to the spoke. Ticket text is scanned for secret
patterns on write and rejected; card text is untrusted input for every persona (PRD 5.4).

---

## 6. Skills

| Skill | Pack | Content |
|---|---|---|
| `hub-ticket` | spoke-base (replaces the `support` path of `spoke-fleet-comms`, `report-skill-bug`, `spoke-daily-friction`'s submit step) | **When to file**: an MCP tool fails the same way twice with the skill's own recovery tried; a skill cannot be followed as written; a module or integration the card needs is missing or down; access the tenant does not have; a platform capability the plan assumes. **When not to**: project status, questions for the tenant's humans (use the card mention), anything a `request` kind covers directly. **Evidence template** (Section 2.3 fields with examples, no secrets, first 500 chars of an error). **Parking** (Section 3.1) and the resume brief. **On resume**: verify against `desired_outcome`, then `confirm`. Fixture: a card-blocked case, a chat-originated case, a duplicate case |
| `ticket-triage` | hub (successor of `support-triage` for tickets; `support-triage` keeps the request queue) | Read `GET /api/tickets?state=new`; classify by kind and severity; dedupe; pick the path (Section 2.4 (a)-(d)) and the fixer by scope table; `## TRIAGE` with diagnosis, plan, ETA; `ask-spoke` only with a specific question; `needs-human` with options and a recommendation, never bare; Stage table (Section 5.1) decides whether a fix is proposed or executed |
| `ticket-resolve` | hub | Per path: runner PR brief from the ticket (WHAT/WHY/WHERE/VERIFY from `desired_outcome`), child request with the delegation evaluation, directive with reason and ticket id; `## REPORT` at exit; never claim a fix without the ref (PR merged, request applied, directive `done`); reopen handling |
| `ticket-close` | hub | Verify the ref landed; write the **resolution note for the spoke** in plain language (what was wrong, what changed, what to do first, what to expect); `close` with outcome; check the spoke's parked card shows the `## TICKET` comment and moved (the API did it; the skill verifies, and files a `TICKET_CARD_MISSING`-class note if not) |
| `board-conventions` (C01) | spoke-base | Gains the `Blockers` + `needs-hub` + `blocked_on` convention and the `## TICKET` comment shape |
| `hub-fleet-comms` | hub | Loses "post one in-thread note" as the completion path; keeps chat notices for human-facing announcements |

Every skill ships with an owner, a prompt-eval fixture and no hostnames or credentials (triage Q1).

---

## 7. Pulse

A `tickets` dataset (`pulse.dataset.v1`, `publicSafe: false`) produced by the sweep and published
through the dataset-producer CronJob template (C50): one row per ticket with tenant, kind,
severity, state, list, assignee, created, triaged, resolved, closed, age hours, SLA target, SLA
breached, occurrences, fingerprint, path, ref, outcome, parked card and board, escalations,
hub spend (Appendix A.4). Hub dashboard **Fleet Support** (`pulse.dashboard.v1`): KPI tiles
open / aging beyond SLA / resolved this week / median time to triage and to resolve; a table of
open tickets oldest first with tenant and what they wait on; open by tenant and kind; top
fingerprints (what breaks most across the fleet; the input to the monthly process review).
Each spoke's Pulse gets its own slice (rows for its tenant only) as a section on the projects
dashboard: "waiting on the hub".

---

## 8. Rollout and costs

| Step | Scope | Exit |
|---|---|---|
| T-1 Wake path | T-O9 decided: `run-turn` executes through the gateway `agent` RPC (`brightwire-ai/axle#300`, proven on the hub 2026-09-24); remaining: the `sessionKey` override and `TICKET_*` rules in the handler and the Control API, one issuance per parked row | One forced sweep finding on tenant-a-energy produces one completed bounded turn with a correlation id; a second turn resumes a named existing session |
| T0 Board and record | `Fleet Support` board on the hub Planka from the workflow template with the ticket labels; `tickets` table, routes and `tickets:*` scopes; `card-state.v1` `ticket` object and `blocked_on` (extends C01); `hub` added as a sweep tenant with the ticket rule set | A ticket filed by curl on tenant-a-energy appears as a hub card with the state block; `GET` returns it |
| T1 Skills | `hub-ticket`, `ticket-triage`, `ticket-resolve`, `ticket-close` with fixtures; `spoke-fleet-comms` and `support-triage` trimmed; spoke-base and hub packs bumped | Fixtures pass; packs signed |
| T2 Sweeps and resume | Ticket rules in the C20 engine (rule set selected by board kind); resolve/close writes `## TICKET` and issues the `TICKET_RESOLVED` turn; spoke-side `TICKET_RESOLVED_PARKED`; report-only for one week on tenant-a-energy | Ten synthetic tickets filed by the tenant-a-energy admin persona from parked cards: all triaged within SLA, all resumed by directive, none needed the backstop; cost of supervision published |
| T3 Brightwire | `hub-ticket` live for Brightwire personas; `mirror.chat` off; Casey mention e-mail verified on the hub board (C14) | Two weeks: every real ticket closed with a resolution note on the parked card; zero tickets learned about by a human first |
| T4 Fleet | Remaining spokes as they cut over; `support` request kind removed from `REQUEST_KINDS` and from Pulse's copied kind list (`services/pulse/lib/control-api-types.ts`, already drifted); Pulse tiles live | `tickets` dataset on the hub Pulse; open-tickets tile answers "what waits on me" for Casey |

Costs. Development: about USD 300 of agent spend plus about 50 coder-agent hours (the wake path
T-1 is the new item, about 10 h; routes, table and scopes 8 h; `sessionKey` override and issuance
6 h; sweep rule sets 6 h; skills and fixtures 8 h; dataset and dashboard 6 h; board, delegation
section and pack bumps 6 h) and about 2 Casey hours (decisions T-O3, T-O6, T-O9; the values merges
and the one needs-apply step, tracked on the plan's Planka card). The implementation plan carries
the card-level figures. Run: the sweep costs no model; at 50
tickets a month with two bounded turns each in the budget lane plus one runner in a third of the
cases, about USD 10-15 a month fleet-wide; storage negligible. The legacy design's cost was not
money but time: tickets that sat open for days while a persona waited or, worse, moved on.

---

## 9. Open questions for Casey

| ID | Question | Proposed default |
|---|---|---|
| T-O1 | **Resume target.** Inject the resume turn into the original session when it still exists, else a fresh session with the card as context? Or always fresh (cleaner, L4), with the card and the resolution as the whole context? Today's handler can only do fresh (fixed key `agent:<persona>:card:<cardId>`); "original" needs the `sessionKey` override | Original if present, else fresh; measured on tenant-a-energy; the card is always the durable context |
| T-O2 | **Human on the hub board.** Mention Casey directly, or a `hub-admins` Planka group so a second human can be added later? | **Decided 2026-09-25:** neither; the human registry (reviewer-seat RS31) carries `role: operator` and a binding, `waiting-human` routes to the registered operator for the ticket's binding, else Casey (`docs/prd/it-operator-prd.md`) |
| T-O3 | **Pack skill fixes before Stage 3.** May Sonya open runner PRs against `agent-packs/*/skills/**` for `skill-issue` tickets now, and do they keep merge Class A? | **Decided 2026-09-25: yes, Class A.** Skills are prose, the reviewer reads the diff, the pack is canaried on tenant-a-energy first; core paths stay human |
| T-O4 | **Deprecate the `support` request kind** once `hub-ticket` ships fleet-wide, or keep it as the fallback for tenants without a parked card? | Deprecate; the `Platform` board card covers the no-card case |
| T-O5 | **Auto-close after 48 h unconfirmed**, or require an explicit confirm from the spoke? | Auto-close with a 7-day reopen window |
| T-O6 | **Chat mirrors** default off for every tenant, including Brightwire? | **Decided 2026-09-25: off.** The origin-thread reply (3.4) is posted by the sidecar from the ticket's `origin`; no broadcast mirror |
| T-O7 | **OpenClaw version.** CLI flag drift between releases | **Dropped 2026-09-25:** the sidecar uses the gateway RPC, not the CLI (T-O9) |
| T-O8 | **Who owns the board**: Sonya (support lead) as proposed, or Carlos with Sonya as triager? | Sonya |
| T-O9 | **How `run-turn` executes on a spoke.** | **Decided 2026-09-25: (b) the gateway RPC.** The sidecar calls the gateway `agent` RPC over localhost (`brightwire-ai/axle#300`); directive f8feb2ed completed on the hub 2026-09-24. TK01 closed |

---

## 10. Recommendations, ranked

1. **Make the Control API the single writer of the record and the card.** Every legacy failure
   traced to two writers and no owner; one writer removes the dual-close rule, the reconciler and
   the outbox in one move.
2. **Close into the spoke, not into a channel.** Resolution comment on the parked card, then one
   `run-turn` directive (`TICKET_RESOLVED`) that resumes the waiting persona with one bounded turn; the
   hourly spoke sweep as the backstop. Spokes without chat lose nothing.
3. **Park explicitly.** A ticket without a parked card is the legacy "move on and forget"; the
   `hub-ticket` skill refuses to file without one and creates one on the `Platform` board when
   needed.
4. **Deterministic clocks and a named human at the end of the ladder.** Triage and resolution
   SLAs per kind, escalation to Casey by card mention after N hours, no model until a rule fires.
5. **Fingerprint dedupe and fleet-wide detection** so ten spokes hitting the same broken tool
   produce one `critical` ticket rather than ten.
6. **Reuse the workflow machinery rather than building a ticket system.** The board conventions,
   `card-state.v1`, the C20 sweep, C21 `run-turn`, C22 fast path and C50 producer are the whole
   mechanism; tickets add routes, a rule set, a `sessionKey` override and skills, not a directive type.
7. **Fold the four legacy producers into one skill** (`spoke-fleet-comms` support path,
   `report-skill-bug`, `spoke-daily-friction`, `fleet-residual-ticket.sh`) with one evidence
   template.
8. **Show it in Pulse** so "what is waiting on me" and "what breaks most" need no board reading.
9. **Stage the fixes with ADR-006** and open the skill-text path early (T-O3), because
   `skill-issue` is the most common legacy category and the cheapest to fix.
10. **Measure**: time to triage, time to resolve, resumed-by-directive vs by-sweep, reopen rate,
    tickets per tenant per week; feed the monthly process review (workflow PRD 5.9).

---

## Appendix A. Technical

### A.1 Control API routes and scopes

| Route | Scope | Notes |
|---|---|---|
| `POST /api/tenants/:slug/tickets` | tenant token or `tickets:create` | Section 2.3; persona from the sidecar proxy header; 201 or 200 attached; 429 on caps |
| `GET /api/tenants/:slug/tickets?state=` and `GET /api/tenants/:slug/tickets/:id` | tenant token or `tickets:read` | Own tenant only; `internal` comments omitted |
| `POST /api/tenants/:slug/tickets/:id/comment {text, evidence[]}` | tenant token | Allowed in `waiting-spoke` and `in-progress`; moves `waiting-spoke` → `in-progress` |
| `POST /api/tenants/:slug/tickets/:id/confirm {ok, evidence[]}` | tenant token | `resolved` → `closed` or → `in-progress` (reopen) |
| `GET /api/tickets?state=&tenant=&kind=&assignee=` , `GET /api/tickets/:id` | `tickets:read` (Sonya, Carlos, Mateo, Diego, Gabriela) | Hub queue |
| `POST /api/tickets/:id/triage {assignee, severity, path, note}` | `tickets:triage` (Sonya, Carlos) | `new` → `in-progress` |
| `POST /api/tickets/:id/{ask-spoke, needs-human, block, defer, reject} {note, ref?}` | `tickets:triage` | Moves the card; `needs-human` mentions the human on the card |
| `POST /api/tickets/:id/resolve {path, ref, resolution, evidence[]}` | `tickets:resolve` (Sonya, Diego, Mateo, Carlos) | Stores the ref; state flips to `resolved` when the ref lands (poll, as `Requests.poll()`), or immediately for `guidance` |
| `POST /api/tickets/:id/close {outcome, resolution}` | `tickets:resolve` | Triggers Section 3.2; refuses an empty resolution |
| `GET /api/tenants/:slug/tickets/:id/events?since=` ; `GET /api/tenants/:slug/tickets?updated_since=` | tenant token or `tickets:read` | 2.7; incremental status reads; every response carries `status_text` |
| `POST /api/tickets/:id/comment {text, visibility}` | `tickets:triage` or `tickets:resolve` | `tenant` comments mirror to every parked card; `internal` to the hub card only |
| `POST /api/tickets/:id/attest {kind, ref, expectedVersion, expectedResource, evidence[], note}` | `tickets:attest` (`operator`, `human` principal) | Operator PRD v0.2/OP06b: durable verification result; close only on verified desired state or an explicitly authorized manual exception; one resume per resolution generation |
| `GET /api/operator/queue` | `operator` role | `waiting-human` and `blocked` tickets plus `needs-human` requests for the caller's binding; cursor pagination, assignment and state filters (OP06a) |
| `Idempotency-Key` header on every tenant `POST` | — | 2.3; replay returns the first response |
| `Idempotency-Key` and expected version on operator mutations | human policy | Operator plan OP11b: actor/operation/target/payload-bound durable replay; conflicting reuse rejected; concurrent decisions cannot both win |
| Directive `run-turn` with `params.rule: TICKET_RESOLVED` | issued by the tickets service as `control-api` (as the sweep does) | Appendix A.2; no new directive type |

Table `tickets` (Postgres, next to `requests` and `directives`): `id, tenant, persona, kind,
severity, state, title, summary, evidence jsonb, desired_outcome, fingerprint, occurrences,
blocked jsonb {board_id, card_id, card_url, session_key, persona}, card_id (hub), assignee, path,
ref jsonb, resolution, outcome, sla_due_at, created_at, triaged_at, resolved_at, closed_at,
escalations int, hub_spend_usd, internal_notes jsonb`. Audit events as in Section 5.4. Companion tables (2.7): `ticket_events`, `ticket_parked`
(many per ticket; replaces the single `blocked` object), `ticket_comments` (with `visibility`),
`ticket_links` (typed, with a poll-to-state rule each); the hub and parked card hashes live on the
parked rows and the head row.

### A.2 The resume turn (`run-turn`, rule `TICKET_RESOLVED`)

```json
{
  "type": "run-turn",
  "reason": "ticket t_8f3a resolved: mcp-planka move_card by list name",
  "ticket": "t_8f3a",
  "params": {
    "agent": "sophia-marketing",
    "cardId": "<parked card id>",
    "boardId": "<parked board id>",
    "rule": "TICKET_RESOLVED",
    "sessionKey": "agent:sophia-marketing:mattermost:…",
    "timeoutSeconds": 300,
    "tools": ["planka_get_card", "planka_list_comments", "planka_create_comment", "planka_move_card", "planka_update_card"],
    "model": "litellm/default",
    "correlationId": "ticket:t_8f3a:resume",
    "message": "## TICKET t_8f3a resolved\n<resolution>\nEvidence: <links>\nYour card <url> is back in In Progress. Verify against your desired outcome, then continue the card or call POST /api/tenants/<slug>/tickets/t_8f3a/confirm {ok:false, evidence}."
  }
}
```

Changes to the existing C21 pieces: `params.sessionKey` (optional, validated against the gateway's
session-key shape) and `params.rule` values `TICKET_*` accepted by the Control API validation; the
correlation-id pattern admits `ticket:<id>:resume` beside `sweep:…`; the sidecar handler uses
`sessionKey` when present and it still exists (`sessions.list`), else its own key, and reports
`resumed: existing|fresh`. The Control API records `ticket.directive.issued` and, on
`failed`/`timed-out`/`rejected`, leaves the spoke sweep to retry once, then mentions the tenant's
named human on the parked card. `outcome` in the message is one of `resolved | rejected | deferred |
duplicate`. The handler executes the turn through the gateway `agent` RPC over localhost (T-O9 decided,
`brightwire-ai/axle#300`); one directive is issued per parked row.

### A.3 `card-state.v1` extension

Hub ticket card:

```json
{"schema":"card-state.v1","card":"ticket","status":"in-progress",
 "ticket":{"id":"t_8f3a","kind":"mcp-issue","severity":"warning","tenant":"brightwire",
  "persona":"sophia-marketing","fingerprint":"sha256:…","occurrences":2,
  "parked":[{"tenant":"brightwire","board_id":"…","card_id":"…","card_url":"…","session_key":"…","origin":{"channel":"mattermost","threadId":"…"}}],
  "events_cursor":42,"hash":"sha256:…",
  "sla_due_at":"2026-09-23T15:00:00Z","assignee":"diego-deployment","path":"runner-pr",
  "ref":{"pr":"your-org/fleet-repo#231"},"outcome":null}}
```

Spoke parked card: the existing block gains `"blocked_on":{"ticket":"t_8f3a","since":"…","fingerprint":"…","resume":"retry planka_move_card to QA, then continue VERIFY"}`;
cleared by the Control API on resolve. Comment shapes: `## TRIAGE`, `## REPORT` (existing),
`## TICKET <id> <outcome>` (written on the spoke card by the Control API), `## SWEEP <rule>`.

### A.4 `tickets` dataset columns (`pulse.dataset.v1`, `publicSafe: false`)

`ticket_id, tenant, persona, kind, severity, state, list, assignee, path, outcome, created_at,
triaged_at, resolved_at, closed_at, age_h, time_to_triage_h, time_to_resolve_h, sla_due_at,
sla_breached, occurrences, fingerprint, ref, parked_board_id, parked_card_id, resumed_by
(directive | sweep | none), escalations, hub_spend_usd, card_missing, list_drift`. Produced by the
sweep, published through the C50 template to the hub datasets bucket; tenant slices to each
tenant's bucket with the tenant's rows only.

### A.5 `policies/delegation.yaml` additions

```yaml
tickets:
  agentClosable:            # Sonya may close without a human when the path is one of
    mcp-issue:   [guidance, runner-pr-merged, directive-done]
    skill-issue: [guidance, runner-pr-merged]
    infra-issue: [directive-done, request-applied]
    access-request: [request-applied]     # child request must itself be within delegation
    feature-request: [deferred]           # becomes a card on the platform board
  perTenant: {maxOpen: 10, maxPerDay: 30}
  perTicket: {maxHubSpendUsd: 5, maxRecoveries: 2}
  escalateToHumanAfterHours: {critical: 4, warning: 24, info: 120}
  sla: {triageMinutes: {critical: 15, default: 60}, resolveHours: {infra-issue-critical: 4, default: 24}}
```

### A.6 Sequence

```mermaid
sequenceDiagram
  participant P as spoke persona
  participant SC as spoke sidecar
  participant CA as Control API
  participant HB as hub Planka (Fleet Support)
  participant S as Sonya / Diego / Mateo
  participant C as Casey (e-mail)
  P->>CA: POST /tenants/{slug}/tickets (evidence, blocked card+session)
  CA->>HB: create card + card-state block
  P->>P: park card in Blockers (blocked_on), REPORT blocked, end turn
  CA-->>S: fast path / hourly sweep: TICKET_UNTRIAGED → bounded turn
  S->>CA: triage → resolve(ref: PR | request | directive)
  opt human-only
    CA->>HB: Human Review + @casey mention
    HB->>C: e-mail
    C->>HB: comment on card
  end
  CA->>CA: ref landed (PR merged / request applied / directive done) → resolved
  CA->>P: ## TICKET comment on parked card, Blockers → In Progress
  CA->>SC: directive run-turn TICKET_RESOLVED (resolution, sessionKey, caps)
  SC->>P: one bounded run-turn in the parked session (or fresh, keyed by ticket)
  P->>CA: confirm ok → closed (or ok:false → reopened)
  Note over CA: hourly sweep on both boards is the backstop for every step
```

### A.7 Sources

Legacy: `gcp-admin-docs/docs/runbooks/hub-spoke-ticket-system.md`, `docs/fleet-api/spoke-hub-communication.md`,
`docs/architecture/hub-mediated-agent-comms.md`, `docs/architecture/multi-hub-standardization.md`,
`docs/fleet-api/endpoints.md`; `fleet-api/server.js`, `persistence.js`, `collab-owner-wake.js`,
`manifests/migrate-support-*.sql`; `gcp-admin-portal/app/api/fleet/tickets/route.ts`,
`lib/research-access/{ticket-kinds,fleet-ledger}.ts`; VM skills `spoke-fleet-comms`,
`report-skill-bug`, `support-triage`, `skill-feedback-triage`, `fleet-health`;
`openclaw-seed/skills/{spoke,hub}/*`; `~/.openclaw/workspace/memory/2026-07-28.md`, `2026-07-29.md`,
`2026-08-28.md`, `archive-2026-08.md`; the imported legacy hub chat in the Axle hub Mattermost
(`#support`, `#agent-skills`, `#planka-projects`, read through the REST API with the bot token,
posts 2026-07-28 to 2026-09-21); `openclaw-seed-fleet-skill-roll/docs/spoke-support-planka-tdd-plan.md`
(the legacy Spoke Support board contract). Axle: `services/control-api/src/{requests,fleet,directives,runners,reviews}.js`,
`services/sidecar/src/{directives,handlers,gateway}.js`, `services/mcp/planka/tools.yaml`,
`policies/delegation.yaml` (fleet), `docs/adr/ADR-006-operating-model.md`,
`docs/operations/fleet-operations-guide.md`, `docs/prd/spoke-project-workflow-prd.md` v0.2,
`docs/plan/spoke-project-workflow-plan.md`, `agent-packs/{spoke-base,hub}/skills/*`,
`openclaw agent --help`, `openclaw cron add --help` on the VM.

## Changelog

- 2026-09-22: v0.1 for review.
- 2026-09-23: v0.2. Section 1.4 rewritten against the merged workflow cards (C01, C13, C14, C15, C20, C21, C22, C23, C50, C63) and the live hub Planka; the `ticket-resolved` directive type replaced by `run-turn` with rule `TICKET_RESOLVED` and a `sessionKey` override (2.1, 3.2, 8, 10, A.1, A.2, A.6); pilot moved from `canary` to tenant-a-energy (canary consolidation); review path updated to the reviewer seat and merge Class A; T-O1, T-O3, T-O7 revised and T-O9 (how `run-turn` executes on a spoke) added; rollout gains step T-1 (wake path) and the cost line updated; companion plan `docs/plan/spoke-to-hub-resolution-plan.md` (`brightwire-ai/axle#268`); this revision `brightwire-ai/axle#267`.
- 2026-09-25: v0.3. T-O9 decided (gateway RPC, `brightwire-ai/axle#300`), T-O7 dropped, T-O2, T-O3 and T-O6 decided; new 2.7 (event log, many parked rows, comments with visibility, typed links, card hashes); 2.3 gains `origin`, `Idempotency-Key` and `status_text`; 3.2 issues one resume per parked row and records the outcome; 3.4 rewritten (operator routing through the RS31 registry, sidecar origin-thread reply, spoke SMTP gate, `needs-hub` filing); 4 gains `TICKET_CARD_DRIFT`, `TICKET_LABEL_FILED`, the hub board webhook and the dependency on the workflow skill plan's loop fixes; 5.2 and 5.4 aligned to PF-07/PF-09 and the new events; A.1, A.2, A.3 updated; operator PRD `docs/prd/it-operator-prd.md` and `ADR-010` referenced. Companion plan revised in the same PR.

- 2026-09-27: Operator v0.2 planning alignment: queue pagination, versioned attestations, durable idempotency and verified closure/resume ownership. No implementation claim.
