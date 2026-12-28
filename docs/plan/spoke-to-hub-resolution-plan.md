# Spoke-to-hub resolution (tickets): implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0, 2026-09-25) |
| Author | Claude Fable 5.1, coordinator seat (Mac), from a read-only pass over `origin/main` of `axle`, `your-org-fleet`, `agent-packs`, the hub Planka board `Spoke project workflow v1` and the merged status notes (2026-09-23) |
| Reviewer(s) | reviewer seat (routine `docs/**`, merge Class A per `docs/plan/merge-classes-plan.md`); Casey decides the open questions in section 8 |
| PRD | `docs/prd/spoke-hub-tickets-prd.md` v0.3 (v0.1 merged in an earlier PR; v0.2 in a follow-up PR; v0.3 in this PR). Operator: `docs/prd/it-operator-prd.md`, `docs/plan/it-operator-plan.md` |
| Date | 2026-09-23; revised 2026-09-25 |
| Cost estimate | dev: about USD 300 of agent spend, about 50 coder-agent hours, about 2 Casey hours · run: about USD 10–15/month fleet-wide (section 7) |
| Board | `Fleet Support` on the hub Planka, project `Axle platform` (card TK11 creates it; until then the cards below live on `Spoke project workflow v1` under an `EPIC: tickets` card) |

## 1. Summary

This plan turns the tickets PRD into 27 cards in six phases. A ticket becomes a card on a hub
`Fleet Support` board plus a `tickets` row in the Control API; the hub works it through the
existing request, runner and directive paths; the Control API writes the outcome on the spoke's
parked card and issues one bounded `run-turn` that resumes the waiting persona; the hourly sweep on
both sides is the backstop. Almost all of the machinery exists since the workflow plan's overnight
run (C01, C13, C14, C15, C20, C21, C22, C23, C50): tickets add routes, scopes, a ticket rule set,
a `sessionKey` override on `run-turn`, four skills and a dataset. The wake path is settled: `run-turn` executes
through the gateway `agent` RPC over localhost (earlier axle PR, proven on the hub 2026-09-24),
so TK01 is closed and TK02 (the `sessionKey` override) is the remaining P0. Revised 2026-09-25 against
PRD v0.3: the record is an event log with many parked rows per ticket, comments with visibility and
typed links (TK10); the sidecar proxy gains a `tickets` resource (TK16); the hub board gets a webhook
(TK26) and the sidecar posts the origin-thread reply (TK27); the ticket rules build on the workflow
skill plan's loop fixes (PF-03, PF-05, PF-06, PF-07, PF-08, PF-10), which land first; tickets the hub
cannot close alone are the IT operator's queue (`docs/plan/it-operator-plan.md`).

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| PRD | v0.1 merged; v0.2 (stale facts, `run-turn` instead of a new directive type, tenant-a-energy pilot, T-O9) on the companion PR | earlier axle PR (v0.1); `docs/prd/spoke-hub-tickets-prd.md` changelog |
| Legacy `support` kind | in `REQUEST_KINDS`; `Requests.apply()` throws `501 … apply by hand`; outcome reached by polling; Pulse holds its own, already drifted, copy of the kind list | `services/control-api/src/requests.js`; `services/pulse/lib/control-api-types.ts` |
| Skills | `spoke-fleet-comms`, `report-skill-bug` (spoke-base 0.3.0) and `support-triage` (hub 0.2.0) all 1.0.0; both sides still say "the spoke reads its own requests back" | `agent-packs:spoke-base/skills/{spoke-fleet-comms,report-skill-bug}/SKILL.md`, `hub/skills/support-triage/SKILL.md`, `*/pack.yaml` |
| `card-state.v1` (C01) | schema shipped and tested; `board-conventions` lists `Blockers` ("cannot proceed for a named cause") but has no `needs-hub`, `blocked_on` or `## TICKET` shape | `agent-packs:schemas/card-state.v1.json`, `spoke-base/skills/board-conventions/SKILL.md` |
| Sweep (C20) | `SWEEP_RULES` (12) evaluated over `planka_board_summary` per tenant board; modes `report / comment / act`; findings persisted in `project_sweep` / `project_findings`; tenants tenant-a-energy, canary, brightwire in `report`; `hub` is not a sweep tenant; one fixed rule set, no dispatch by board kind | `services/control-api/src/sweep.js`, `schema.sql`; `your-org-fleet:hub/values.yaml` `sweep.tenants` |
| `run-turn` (C21) | in `DIRECTIVE_TYPES` and the sidecar `MANIFEST`; Control API validation (`RUN_TURN_DEFAULTS`, correlation pattern `sweep:<slug>:<card>:<n>`); sidecar handler spawns `openclaw agent --agent … --session-key agent:<agent>:card:<cardId> --message-file … --json` and **rejects when the CLI is absent**: "the sidecar image does not ship the gateway CLI; run-turn needs it or a gateway RPC path". Acceptance 3 of C21 blocked on this | `services/control-api/src/directives.js`; `services/sidecar/src/handlers.js`, `directives.js`; `services/sidecar/Dockerfile` (Node runtime only); `docs/status/2026-09-21-overnight-run.md` |
| Fast path (C22) | `MENTION / REPORT / HUMAN_COMMENT`, cooldown, in-flight suppression keyed on `run-turn` directives; report mode; Planka webhook receiver off (secret not minted) | `services/control-api/src/fastpath.js`; `hub/values.yaml` `fastPath`, `plankaWebhook` |
| Spend (C23) | `GET /api/tenants/{slug}/spend` exists; `spend.enabled: false` (LiteLLM spend key not minted): sweep spend is `null`, so no per-ticket spend cap can be enforced yet | `services/control-api/src/spend.js`; `hub/values.yaml` |
| Mail (C14) | Planka module renders `SMTP_*` from platform secrets when `mail.enabled`; the hub Planka values do not enable it | `modules/planka/chart/values.yaml`; `your-org-fleet:bootstrap/values/hub-boards.yaml` |
| Identities (C15) | PostSync hook mints a Planka user + API key per `identities.personas` entry plus `coding-agent`, seeds `Template: project board` and `Template: workflow board`; no `personas` list on the hub or Brightwire yet; the key sink is a Terraform needs-apply | `modules/planka/chart/values.yaml` `identities`; `modules/planka/chart/templates/hook-identities.yaml`; `spokes/example/modules.yaml` |
| Hub Planka (H01) | live, SSO realm `hub`, Casey and Carlos managers via the `human-admins` hook; project `Axle platform` with seven boards; no `Fleet Support` board; `hub` is a governed-gateway tenant with `planka` and in the `mcp-planka` tenant list, so the Control API can write hub cards with a self-minted `hub` JWT today | earlier axle PR; earlier fleet PRs; `hub/values.yaml` `governedGateway.tenants.hub`, `mcp.servers.planka.tenants` |
| Directives | `POST /api/tenants/{slug}/directives {type, reason, ticket, params}`; one in flight per tenant through the `axle-directives` ConfigMap annotation; scopes `directives:restart`, `directives:diagnostic`; the sweep and the fast path create `run-turn` as requester `control-api` without a persona scope | `services/control-api/src/directives.js`, `openapi.yaml`, `scopes.js` |
| Scopes | no `tickets:*`; role map `support / reliability / deployment / modelops / governance / reviewer` in `scopes.js` | `services/control-api/src/scopes.js` |
| Delegation | `policies/delegation.yaml` has `agentApprovable` for requests only; `policies/**` is merge Class C (human row) | `your-org-fleet:policies/delegation.yaml`; `docs/plan/merge-classes-plan.md` |
| Spoke "Platform" board | does not exist: `workflow-board` knows content calendar, website and collateral boards only | `agent-packs:spoke-base/skills/workflow-board/SKILL.md` |
| Pilot tenant | `canary` is being folded into tenant-a-energy (Phase 1 open); tenant-a-energy is the demo and canary spoke | `docs/plan/canary-consolidation-plan.md`; earlier fleet PR |
| Hub Pulse | a `/fleet/support` page and `support-tickets` API family are in the Hub Pulse plan's legacy inventory, to be re-created from Control API data | `docs/plan/hub-pulse-plan.md` |
| Merge classes | `docs/plan/**`, `docs/prd/**`, `agent-packs` `*/skills/**` Class A; `policies/**`, `services/control-api/src/{auth,scopes,tokens}.js` Class C | `docs/plan/merge-classes-plan.md`; `ADR-006` |

## 3. P0 preliminary research

Bounded: one research card (TK01), at most two rounds and USD 25 of agent spend, read-only except
for a forced sweep finding on tenant-a-energy. The plan below is written before TK01 closes and is
revised when it does (status then *draft (revised after P0)*).

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | How does `run-turn` execute on a spoke: (a) the `openclaw` CLI shipped in the sidecar image, or (b) the gateway RPC the sidecar already authenticates to for `sessions.list`? | Every resume in PRD 3.2 and every bounded turn of the workflow plan depends on it | **(b) the gateway `agent` RPC over localhost.** Merged in an earlier axle PR (sidecar image pinned by an earlier fleet PR); directive f8feb2ed completed on the hub 2026-09-24 (transport gateway-rpc, status ok, one `## REPORT wake-test ok`). C21 acceptance 3 (ten forced findings under USD 0.50) still to run | answered (TK01 closed) |
| Q2 | Do `--session-key` and `--message-file` exist on the spoke gateways' CLI? | The handler passed both before the RPC change | Moot: the sidecar no longer spawns the CLI. What TK02 verifies instead is the session-key shape the RPC accepts | answered (dropped) |
| Q3 | Can the C20 engine sweep the hub's own board with a different rule set? | The `Fleet Support` board needs `TICKET_*` rules; spoke boards need two more | Yes, with work: `SWEEP_TENANTS` is configuration and `hub` is already a gateway tenant; the engine has one fixed `SWEEP_RULES` list evaluated per board, so a rule set selected by board kind (`card-state.v1` `card: ticket` on the pinned card, or the board name) is new code in `sweep.js` (TK23) | answered |
| Q4 | Where does a spoke persona park when the block is not tied to a card (chat ask, cron turn)? | PRD 3.1 step 4 assumes a `Platform` board created by spoke-base defaults; it does not exist | Two options: seed a `Platform` standing board per spoke from the module's `Template: workflow board` (C15 `seedTemplates`, one values line per spoke) or park on the spoke admin persona's existing standing board. Proposed: seed it; the `hub-ticket` skill refuses to file without a card either way | proposed (TK33) |
| Q5 | Which tenant pilots? | PRD v0.1 said canary | tenant-a-energy: demo and canary spoke, already a sweep tenant with a Planka module and identities-capable values | answered |
| Q6 | Which identity writes `## TICKET` on the spoke's parked card? | The write crosses into a tenant board as the platform | The C15 identities hook: add `fleet-support` to `identities.personas` per spoke, key `int--planka--<slug>--FLEET_SUPPORT_API_KEY`; until the needs-apply lands, the tenant's existing key (as the sweep's `comment` mode does) | answered |
| Q7 | Does Casey's mention e-mail work on the hub Planka? | PRD 3.4: humans are reached by card mention with e-mail | `mail.enabled` is off in the hub-boards values; the platform relay secrets exist for other modules (`docs/runbooks/platform-mail.md`). One fleet values PR plus one probe (TK14b); the sweep's `HUMAN_NO_MENTION` chat post stays the fallback | answered (values change pending) |

### 3.2 What was read

- `brightwire-ai/axle:docs/prd/spoke-hub-tickets-prd.md` (main, v0.1) — the target design and open questions this plan implements.
- `brightwire-ai/axle:docs/plan/spoke-project-workflow-plan.md` — cards C01, C13–C15, C20–C23, C50, C63, H01 and their acceptance; owner types and card shape reused here.
- `brightwire-ai/axle:services/control-api/src/{sweep,fastpath,directives,requests,scopes,digest,chat,schema.sql}.js` — rules, modes, `run-turn` validation, kinds, scopes, tables.
- `brightwire-ai/axle:services/control-api/openapi.yaml` — route inventory (no tickets routes).
- `brightwire-ai/axle:services/sidecar/src/{handlers,directives,gateway}.js`, `services/sidecar/Dockerfile` — the `run-turn` handler, its CLI dependency and fixed session key; the manifest; `sessions.list`.
- `brightwire-ai/axle:modules/planka/chart/values.yaml`, `templates/hook-identities.yaml` — `mail`, `identities`, template boards.
- `brightwire-ai/axle:docs/status/2026-09-21-overnight-run.md` — C21 acceptance 3 blocked (no CLI in the sidecar image; gateway-RPC alternative proposed); PRD hand-off line.
- `brightwire-ai/axle:docs/plan/merge-classes-plan.md`, `docs/prd/reviewer-seat-prd.md`, `docs/adr/ADR-006-operating-model.md` — merge classes, Planka gate, stage table.
- `brightwire-ai/axle:docs/plan/canary-consolidation-plan.md`, `docs/plan/hub-pulse-plan.md` — pilot tenant; hub dashboards home.
- `your-org/fleet-repo:hub/values.yaml`, `bootstrap/hub-boards.yaml`, `bootstrap/values/hub-boards.yaml`, `spokes/example/modules.yaml`, `policies/delegation.yaml` — sweep tenants and modes, fast path, spend and webhook switches, hub tenant, hub Planka values, delegation shape.
- `your-org/packs-repo:schemas/card-state.v1.json`, `spoke-base/skills/{board-conventions,workflow-board,spoke-fleet-comms,report-skill-bug}/SKILL.md`, `hub/skills/support-triage/SKILL.md`, `hub/pack.yaml`, `spoke-base/pack.yaml` — conventions, legacy skills, tool allowlists, versions.
- Hub Planka board `Spoke project workflow v1` (read through the API) — every referenced card is in `Review`; no ticket card exists.
- `openclaw agent --help` on the Mac (2026.3.24) — `--session-id`, `--message`, `--timeout`, `--json`; no `--session-key`, no `--message-file` (version drift evidence for Q2).

### 3.3 Findings that change the plan

- **The wake path is not live** (Q1, Q2): section 5 gains phase T-1 with TK01 (research and decision) and TK02 (build); every resume card depends on TK02. PRD T-O9 added.
- **No new directive type**: the resume is a `run-turn` with `params.rule: TICKET_RESOLVED` and a `sessionKey` override (TK02, TK21); section 4 and PRD 3.2 and A.2 changed accordingly.
- **Rule dispatch by board kind is new code** (Q3): TK23 is larger than "add rules" and includes `hub` as a sweep tenant.
- **Spend cap unenforceable until the LiteLLM key exists**: the per-ticket USD 5 cap (PRD 5.2) ships behind `spend.enabled`; TKH1 carries the Casey step; the sweep labels `over-estimate` only when spend is non-null.
- **`Platform` board must be created** (Q4): TK33 added.
- **Mail and identities are values changes on fleet plus one needs-apply** (Q6, Q7): TK14b and TK15 added; the Casey steps go on the plan's Planka card, not in this file.
- **Pilot is tenant-a-energy** (Q5): every acceptance below names it.
- **Skill fixes are already Class A**: PRD T-O3 is a confirmation, not a policy change; TK31's `ticket-resolve` documents the runner-PR path as auto-merging on reviewer approve unless Casey carves it out.

- **Revision 2026-09-25 (PRD v0.3, workflow skill plan v0.1, operator PRD):** the record becomes an
  event log with many parked rows, comments with visibility and typed links (TK10 extended, TK13 gains
  a hash and `TICKET_CARD_DRIFT`); the sidecar proxy forwards only runners, reviews, requests and
  spend, so no spoke persona can reach the ticket routes until TK16 adds a `tickets` resource; the
  `message` tool is disabled in bounded turns (skill plan F18), so the origin-thread reply is the
  sidecar's (TK27); the hub board webhook is pulled forward (TK26); `TICKET_RULES` (TK23) depends on
  the sweep's directive client, routing by role, freshness and turn guardrails (PF-03, PF-05, PF-06,
  PF-07, PF-08) and TK25 is one implementation with PF-10; TK15 is one card with PF-35; TK01 closed.

### 3.4 Exit

`plan_ok` (revised after P0): TK02 is the remaining P0 and is fully specified; T0 waits for the
workflow skill plan's Wave 1 loop fixes only where a card says so. Operator cards live in
`docs/plan/it-operator-plan.md`.

## 4. Target design

Unchanged from PRD v0.2 sections 2–5, with these implementation choices:

- **Record and card, one writer.** `tickets` table beside `requests`; `Tickets` service in the
  Control API owns every transition and every card write. Hub card writes use the sweep's gateway
  client with a self-minted `hub` JWT (`mcp-planka` write tools, allowed for tenant `hub`); spoke
  card writes use a self-minted `<slug>` JWT and, once TK15 lands, the `fleet-support` persona header.
- **Wake = `run-turn`.** `Tickets.close()` writes `## TICKET <id> <outcome>` on the parked card,
  moves it `Blockers → In Progress`, clears `blocked_on`, then calls `directives.create(slug,
  {type: 'run-turn', ticket, params: {rule: 'TICKET_RESOLVED', sessionKey, …}})` as requester
  `control-api`, exactly as `sweep.js` and `fastpath.js` do. The fast path's in-flight suppression
  already keys on `run-turn` directives per card, so a resume and a sweep wake never double-fire.
- **Rule sets by board kind.** `sweep.js` selects `SWEEP_RULES` (project boards), `TICKET_RULES`
  (the hub `Fleet Support` board, detected by the pinned card's `card-state.v1` `card: ticket-board`)
  or adds `TICKET_RESOLVED_PARKED` and `TICKET_PARKED_AGING` to project boards; findings persist in
  `project_findings` with the rule name, so Pulse and the digest need no new table.
- **Scopes.** `tickets:create` (tenant token; the sidecar proxy stamps the persona), `tickets:read`,
  `tickets:triage`, `tickets:resolve`; role map: support gets all four, deployment and reliability
  get `read` and `resolve`, governance and reviewer get `read`. `scopes.js` is a Class C path, so
  that PR carries the human row.
- **Delegation.** `tickets:` section in `policies/delegation.yaml` (PRD A.5), Class C, one fleet PR.
- **Skills.** `hub-ticket` (spoke-base), `ticket-triage`, `ticket-resolve`, `ticket-close` (hub);
  `spoke-fleet-comms`, `report-skill-bug`, `support-triage`, `hub-fleet-comms` trimmed;
  `board-conventions` gains `needs-hub`, `blocked_on`, `## TICKET`.
- **Visibility.** `tickets` dataset produced by the sweep, published through the C50 template on the
  hub (Hub Pulse plan's hub profile) and sliced per tenant; `Fleet Support` dashboard
  (`pulse.dashboard.v1`); a `tickets` line in the daily digest.
- **Record (PRD 2.7).** `ticket_events` (append-only, actor, source, correlation, idempotency key),
  `ticket_parked` (many per ticket; one resume per row), `ticket_comments` (`visibility`),
  `ticket_links` (typed, poll-to-state). Both cards carry a content hash; `TICKET_CARD_DRIFT` rewrites.
  Incremental reads: `GET …/tickets/<id>/events?since=`, `?updated_since=`; `status_text` on every response.
- **Reach.** The sidecar loopback proxy gains a `tickets` resource (TK16); the hub `Fleet Support`
  board gets the in-cluster Planka webhook (TK26); the sidecar posts the origin-thread outcome from
  the ticket's `origin` (TK27).
- **Operator.** `waiting-human` and `blocked` tickets are the operator queue; `POST /api/tickets/<id>/attest`
  and `GET /api/operator/queue` are built in `docs/plan/it-operator-plan.md` (v0.2 ownership amendment,
  2026-09-27): OP03b hardens identity/policy, OP06a owns queue, OP06b/c own attestation/verifiers,
  and OP04/OP04b expose MCP reads/decisions. TK10 owns ticket state; TK13/TK27 own closure/projection
  and origin delivery. OP11b supplies atomic decisions and durable retries; closure/resume must be
  idempotent per resolution generation rather than invoked again on each verification poll.

```mermaid
sequenceDiagram
  participant P as spoke persona
  participant SC as spoke sidecar
  participant CA as Control API (Tickets)
  participant HB as hub Planka (Fleet Support)
  participant S as Sonya / Diego / Mateo
  P->>CA: POST /tenants/{slug}/tickets (evidence, blocked card + session)
  CA->>HB: create card + card-state ticket block (hub JWT)
  P->>P: park card in Blockers (blocked_on), REPORT blocked, end turn
  CA-->>S: TICKET_UNTRIAGED (fast path for critical, else hourly) → run-turn
  S->>CA: triage → resolve(ref) → close(resolution)
  CA->>P: ## TICKET comment on parked card, Blockers → In Progress (tenant JWT)
  CA->>SC: run-turn {rule: TICKET_RESOLVED, sessionKey, message}
  SC->>P: one bounded turn in the parked session (or fresh, keyed by card)
  P->>CA: confirm ok → closed (or ok:false → reopened)
  Note over CA: hourly sweep on both boards is the backstop for every step
```

## 5. Work breakdown

Owner types as in the workflow plan: **coder** = an unattended Claude Code coding agent in its own
worktree, output is a PR with tests first; **persona** = a hub or spoke persona through its tools;
**human** = Casey. Every card carries `## GOAL / ACCEPTANCE / OWNS / INPUTS / CONSTRAINTS / BUDGET /
TIER / REPORT` and a `card-state.v1` block. Casey-only steps and their commands live on the TKH1
Planka card, not in this file. Estimates use measured card costs (USD 5–25 per coder card on the
hub so far), not list-rate hours.

### Phase T-1 — the wake path

| # | Unit (tests first) | Owner | Depends on | Definition of done (acceptance, ticked by the reviewer) | Est. |
|---|---|---|---|---|---|
| TK01 | **P0 research: how `run-turn` executes on a spoke** (Q1, Q2) | — | — | **Closed 2026-09-25:** answered by the gateway RPC change and the hub wake test (section 3.1). PRD T-O9 decided, T-O7 dropped | — |
| TK02 | **`run-turn` executes and can resume a named session.** (Revised: the RPC path is live; this card adds the override and the rules.) Per TK01: (a) sidecar image ships the pinned `openclaw` CLI, or (b) handler injects the turn through the gateway RPC. Adds `params.sessionKey` (optional, validated) and `params.rule: TICKET_RESOLVED \| TICKET_QUESTION`, correlation pattern `ticket:<id>:resume:<event>`, result `resumed: existing\|fresh` and whether the persona wrote to the card (PF-08); one issuance per parked row | coder | TK01 | (1) Tests first: handler with a fake CLI or fake RPC asserts the session key used, the fallback, the kill at deadline; Control API validation rejects a malformed `sessionKey` (2) On tenant-a-energy: one forced sweep finding produces one completed turn with a `## SWEEP` comment and a correlation id; a second `run-turn` with `sessionKey` of an existing session reports `resumed: existing` (3) C21 acceptance 3 ticked on the workflow board | USD 25, 8 h; premium; risk R1 |

### Phase T0 — record and board

| # | Unit (tests first) | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| TK10 | **`tickets` table, `Tickets` service and routes** (PRD A.1): **extended per PRD v0.3 2.7**: `ticket_events`, `ticket_parked` (many), `ticket_comments` (`visibility`), `ticket_links` (typed); `Idempotency-Key` on tenant POSTs; `status_text`; `GET …/events?since=` and `?updated_since=`; hub `comment {visibility}`; create, get, list, comment, confirm (tenant); list, get, triage, ask-spoke, needs-human, block, defer, reject, resolve, close (hub); fingerprint dedupe and attach; per-tenant caps (429); secret-pattern rejection with the repo redaction rules; audit events | coder | — | (1) Unit tests per transition (valid, invalid state, wrong tenant → 404, internal comments hidden from the tenant); fingerprint attach and 7-day reopen tests; cap test (2) `openapi.yaml` updated and `npm test` green (3) On tenant-a-energy: `curl` files a ticket; `GET` returns it; a second identical filing answers `200 attached` | USD 25, 8 h; premium |
| TK11 | **`Fleet Support` board on the hub Planka** from `Template: workflow board` with labels `kind:*`, `sev:*`, `tenant:*`, `needs-human`, `stalled`, `over-estimate`; owner Sonya; pinned card with `card-state.v1` `card: ticket-board` | persona (Carlos, `planka_create_board_from_template`) | — | (1) Board exists in project `Axle platform`, lists in the project-board order, all labels present (2) `planka_board_summary` for tenant `hub` returns it (3) Board URL recorded in the hub values comment and on this plan's Implementation status | USD 5, 1 h; budget |
| TK12 | **`card-state.v1` `ticket` object and `blocked_on`** (PRD A.3) in `agent-packs:schemas/card-state.v1.json` and the `board-conventions` skill (`Blockers` + `needs-hub` + `blocked_on` + `## TICKET` shape); `test_card_state.py` cases | coder | — | (1) Schema tests for both shapes, valid and invalid (2) `board-conventions` fixture updated first and passing; `tools/validate-pack.py` green (3) spoke-base 0.4.0 composed and signed | USD 10, 3 h; budget |
| TK13 | **Hub card writer**: content hash on every card projection, `## TICKET <id> <event>` markers, `TICKET_CARD_DRIFT` rewrite; `Tickets` creates and updates the hub card through the governed gateway with a self-minted `hub` JWT (sweep client reuse), writes the state block, title and labels; card-missing retry from the sweep | coder | TK10, TK11 | (1) Integration test with the stubbed gateway: card created with the block, JWT minted for `hub` only (2) Card-missing path test: row without card → sweep creates it, `card_missing` cleared (3) On tenant-a-energy filing, the hub card appears within one request | USD 15, 4 h; premium |
| TK14 | **Scopes and delegation**: `tickets:*` in `scopes.js` with the role map (Class C, human row); `tickets:` section in `policies/delegation.yaml` (PRD A.5; Class C) read by `Tickets` for agent-closable paths, caps and SLAs | coder (two PRs: axle, fleet) | TK10 | (1) Scope tests (role → scopes; a support token can triage, a reviewer token cannot) (2) Delegation parse test with the fixture; a close outside `agentClosable` moves the ticket to `waiting-human` (3) Both PRs merged with Casey's row | USD 15, 4 h; budget; risk R3 |
| TK14b | **Mention e-mail on the hub Planka**: fleet values PR enabling `mail` on `hub-boards` against the platform relay; probe card mentioning Casey | coder (fleet PR) + Casey (probe) | — | (1) Chart test already exists (C14); the values PR renders `SMTP_*` from platform secrets only (2) Casey receives one e-mail from a probe mention and says so on the card (3) `platform-mail.md` row for the hub Planka | USD 5, 1 h; budget |
\g<1>\n| TK16 | **`tickets` resource in the sidecar loopback proxy** (`services/sidecar/src/controlproxy.js`, chart value `sidecar.controlProxy.resources`): forwards `tickets` GET/POST for the tenant with the persona header; without it no spoke persona can reach the routes (skill plan F56, F58) | coder | TK10 | (1) Proxy test: `tickets` allowed, other resources unchanged, persona header forwarded (2) On tenant-a-energy a persona files a ticket through `control_api_request` and reads it back with `?updated_since=` (3) `hub-ticket` fixture uses the proxy path | USD 10, 3 h; budget |

### Phase T2 — closing back and the sweeps

| # | Unit (tests first) | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| TK20 | **Resolve and close write to the spoke**: for **every** parked row (PRD 2.7); on `resolved / rejected / deferred / duplicate` write `## TICKET <id> <outcome>` on the parked card (tenant JWT), move `Blockers → In Progress`, clear `blocked_on`; refuse an empty resolution; `resolve(ref)` polls the ref (PR merged and synced, request `applied`, directive `done`) as `Requests.poll()` does | coder | TK10, TK13 | (1) Tests: each outcome writes once (idempotent on retry); empty resolution → 400; ref poll flips state on the stubbed GitHub / requests / directives (2) Audit `ticket.resolved`, `ticket.closed` on both streams (3) On tenant-a-energy: the parked card shows the comment and the move | USD 20, 6 h; premium |
| TK21 | **Resume issuance**: one per parked row, correlation `ticket:<id>:resume:<event>`; the directive result (incl. wrote-to-card, PF-08) recorded as a `directive_result` event; after TK20's write, `directives.create(slug, run-turn {rule: TICKET_RESOLVED, sessionKey, caps, message})`; `ticket.directive.issued`; on `failed / timed-out / rejected` leave the sweep retry, then mention the tenant's named human on the parked card | coder | TK02, TK20 | (1) Tests: one directive per close; in-flight suppression when a `run-turn` for the card is queued; failure path mentions the human once (2) On tenant-a-energy: a synthetic ticket closed from the hub resumes the parked persona's session (`resumed: existing`) within the directive timeout (3) `confirm {ok:true}` closes; `{ok:false}` reopens `in-progress` with the evidence and fires `TICKET_UNTRIAGED` for Sonya | USD 20, 6 h; premium; risk R1 |
| TK22 | **Ticket-side wake for `waiting-spoke`**: `ask-spoke` comments on the parked card and issues one `run-turn` for the filing persona with the question; the spoke's `POST …/comment` moves the ticket back to `in-progress` | coder | TK21 | (1) Tests: ask → one directive, one comment; answer → state flip and Sonya's turn (2) Tenant A-energy round trip recorded on the card | USD 10, 3 h; budget |
| TK23 | **Ticket rule set in the sweep**: (after PF-03, PF-05, PF-06, PF-08 of the workflow skill plan; adds `TICKET_CARD_DRIFT`, `TICKET_LABEL_FILED`) `TICKET_RULES` (PRD 4: `TICKET_UNTRIAGED, TICKET_UNASSIGNED, TICKET_NO_REPORT, TICKET_WAITING_SPOKE, TICKET_HUMAN_NO_MENTION, TICKET_HUMAN_WAIT, TICKET_BLOCKED_AGING, TICKET_OVER_SLA, TICKET_RESOLVED_UNCONFIRMED, TICKET_CARD_MISSING, TICKET_LIST_DRIFT`), selected by board kind; SLA clocks and escalation ladder from delegation; `hub` as a sweep tenant (fleet values) in `report` then `act`; list drift maps a hand-moved card back to state, and a hand-move to `Done` without a resolution is bounced with a `## SWEEP` comment | coder | TK10, TK13, TK14 | (1) Unit tests per rule, fire and no-fire, on fixture summaries; quiet board → zero writes (2) Integration test: JWT minted for `hub` only; `sweep.run` counts include ticket rules (3) One week `report` on the hub board with the cost of supervision (0 model calls) in a status note; then `act` | USD 25, 8 h; premium; risk R2 |
| TK24 | **Spoke-side backstop rules**: `TICKET_RESOLVED_PARKED` (parked card whose ticket is terminal and has no `## TICKET` newer than `resolved_at` → redo TK20 + TK21) and `TICKET_PARKED_AGING` (3 business days → mention the spoke's named human on the parked card; `stalled` only at SLA breach) added to the project-board rule set | coder | TK23 | (1) Tests: fire and no-fire; the redo is idempotent (2) Tenant A-energy: a ticket closed while the directive path was disabled is resumed by the next sweep and the dataset shows `resumed_by: sweep` | USD 10, 3 h; budget |
\g<1>\n| TK26 | **Hub `Fleet Support` board webhook**: the module creates the webhook and its secret for the hub board (the hub part of the skill plan's PF-28); the Control API receiver turns a human comment or move into a `human_move` / `comment` event and applies the state machine; the hourly sweep stays the backstop | coder (axle + fleet values) | TK13 | (1) Receiver test: signed payload → event; unsigned → 401; a move to `Done` without a resolution bounces (PRD 2.4) (2) On the hub: Casey moves a synthetic card to `Human Review` and the ticket is `waiting-human` within 60 s, audited `source: webhook` | USD 15, 4 h; budget |\n| TK27 | **Origin-thread outcome post by the sidecar**: on `close`, when the ticket carries `origin`, the Control API includes it in the `run-turn` params and the sidecar posts the one-line outcome into `origin.{channel, threadId}` through the tenant's channel plugin, deterministically, before the persona turn; no `message` tool in the turn (skill plan F18); `tickets.mirror.chat` stays off (T-O6) | coder (sidecar + control-api) | TK21 | (1) Sidecar test with a fake channel client: post once, idempotent on retry, skipped when `origin` absent (2) On tenant-a-energy: a chat-filed synthetic ticket's outcome appears in the originating Mattermost thread | USD 15, 4 h; budget |

### Phase T3 — skills

| # | Unit (tests first) | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| TK30 | **`hub-ticket` skill (spoke-base)**: when to file and when not, the evidence template, parking (PRD 3.1) and the resume brief, `confirm`; fixtures for card-blocked, chat-originated and duplicate cases; `tools.allow` adds the tickets routes through `control_api_request` | coder | TK12 | (1) Fixture passes under `tools/eval-skill.sh` (2) No hostnames or credentials (triage Q1 grep) (3) spoke-base bumped and signed; tenant-a-energy pinned first | USD 15, 4 h; budget |
| TK31 | **Hub skills `ticket-triage`, `ticket-resolve`, `ticket-close`** (PRD 6) with fixtures; the scope table of PRD 5.1 as the "propose or execute" rule; `ticket-resolve` names the runner-PR path as Class A for `*/skills/**` unless Casey carves it out (T-O3) | coder | TK10 | (1) Three fixtures pass (2) `hub/pack.yaml` grants the tickets routes to Sonya, Diego, Mateo, Carlos; hub pack 0.3.0 signed (3) On tenant-a-energy: Sonya triages a synthetic ticket from a `sessions_send` and writes `## TRIAGE` with diagnosis, plan, ETA | USD 20, 6 h; premium |
| TK32 | **Trim the legacy skills**: `spoke-fleet-comms` loses the `support` row and "read your own requests back" (points to `hub-ticket`); `report-skill-bug` becomes a thin wrapper filing `skill-issue`; `support-triage` keeps the request queue and hands `support` kind to `ticket-triage` until T4 removes it; `hub-fleet-comms` loses the in-thread completion path | coder | TK30, TK31 | (1) Fixtures updated first and passing (2) Grep test: no skill says "read your own requests back" (3) Changelog lines in each skill | USD 10, 3 h; budget |
| TK33 | **Spoke `Platform` standing board** (Q4): `identities.templates` gains `Template: platform board` (workflow list set, labels `needs-hub`, `stalled`); one values line per spoke seeds it; `hub-ticket` parks there when the block has no card | coder (axle module PR + fleet values) | TK12 | (1) Hook test: template seeded idempotently; board created once per spoke (2) Tenant A-energy: a chat-originated synthetic ticket parks a card on the `Platform` board (3) `board-conventions` names the board | USD 10, 3 h; budget |

### Phase T4 — visibility

| # | Unit (tests first) | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| TK40 | **`tickets` dataset** (`pulse.dataset.v1`, `publicSafe: false`, PRD A.4) produced by the sweep, published through the C50 producer on the hub (Hub Pulse plan hub profile) and sliced per tenant | coder | TK23 | (1) Manifest and column test (duckdb) (2) Producer renders on the hub chart values (3) Rows for the tenant-a-energy soak visible in the hub Pulse `/api/datasets/tickets/query` | USD 15, 4 h; budget |
| TK41 | **`Fleet Support` dashboard** (`pulse.dashboard.v1`): open / aging beyond SLA / resolved this week / median time to triage and resolve; open tickets oldest first with what they wait on; open by tenant and kind; top fingerprints; "waiting on the hub" section on each spoke's projects dashboard | coder | TK40 | (1) Schema validation in the content repo CI (2) Renders in the hub Pulse (3) Casey answers "what waits on me" from the dashboard during the Brightwire soak (recorded on the card) | USD 10, 3 h; budget |
| TK42 | **Digest and audit**: `tickets` line in the daily digest (`digest.js`: open, breached, resolved today); `GET /api/tenants/<slug>/audit?event=ticket.*` documented in the fleet operations guide | coder | TK10 | (1) Digest test with fixture rows (2) Guide section updated; `docs.js` index picks it up | USD 5, 2 h; budget |

### Phase T5 — rollout and retirement

| # | Unit | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| TK50 | **Tenant A-energy soak**: ten synthetic tickets filed by the admin persona from parked cards across the five kinds, `act` mode on both boards | persona (Carlos runs; Sonya works) | TK21, TK23, TK24, TK30, TK31 | (1) All ten triaged within SLA (2) All resumed by directive (`resumed_by: directive` = 10, `sweep` = 0) (3) Cost of supervision and per-ticket spend in a status note `docs/status/<date>-tickets-soak.md` | USD 15; premium |
| TK51 | **Brightwire**: `hub-ticket` live for Brightwire personas; `mirror.chat` per T-O6; two weeks | persona | TK50, TK14b, TK15 | (1) Every real ticket closed with a resolution note on the parked card (2) Zero tickets a human learned about first (3) Reopen rate and time-to-resolve in the dataset | USD 20; premium |
| TK52 | **Fleet and retirement**: remaining spokes as they pin spoke-base; `support` removed from `REQUEST_KINDS` and from `services/pulse/lib/control-api-types.ts` (the copied list already lacks six kinds: import or generate it from one source); `support-triage` loses the `support` rows | coder | TK51 | (1) Tests: `support` → 400; Pulse types match `REQUEST_KINDS` by a test (2) No spoke pack references the `support` kind (grep) (3) PRD 2.6 note and changelog | USD 10, 3 h; budget |
| TKH1 | **Casey card**: (T-O3, T-O6, T-O9 decided 2026-09-25; remaining:) decisions T-O3, T-O6, T-O9 (after TK01); merge the Class C rows (TK14); the mail and identities values PRs (TK14b, TK15); the LiteLLM spend key so per-ticket spend caps enforce; the one needs-apply for `fleet-support` keys. Steps and commands on the Planka card | human | — | (1) Each decision recorded as a comment on the card with the date (2) `spend.enabled: true` on the hub (3) TK14, TK14b, TK15 merged | 2 h |

## 6. Verification and acceptance

| Phase | Done when (a reviewer opens these) |
|---|---|
| T-1 | Q1 answered (gateway RPC change, hub wake test); on tenant-a-energy one forced finding → one completed bounded turn with correlation id; a `sessionKey` resume reports `resumed: existing`; C21 acceptance 3 ticked |
| T0 | `Fleet Support` board exists with labels; a curl-filed ticket appears as a hub card with the state block and `GET` returns it; `GET …/events?since=` returns the filing and card-write events; a persona reaches the routes through the proxy (TK16); a duplicate answers `attached` and adds a parked row; a hub card edited by hand is rewritten by `TICKET_CARD_DRIFT`; a Casey move on the hub board is an event within 60 s (TK26); Casey's probe mention e-mail arrived; a `## TICKET` comment is attributed to `fleet_support` |
| T2 | Hub board swept in `report` for a week with zero model calls; ten forced ticket findings under USD 0.50 total; a closed synthetic ticket with two parked rows resumes both sessions by directive and posts its outcome in the originating thread (TK27); a ticket closed with the directive path disabled is resumed by the sweep; a critical ticket has `## TRIAGE` within 15 minutes |
| T3 | Four new fixtures and four trimmed fixtures pass; spoke-base 0.4.0 and hub 0.3.0 signed and pinned on tenant-a-energy; no skill says "read your own requests back"; a chat-originated block parks on the `Platform` board |
| T4 | `tickets` dataset queryable on the hub Pulse; dashboard validates and renders; digest carries the tickets line |
| T5 | Soak note published with the ten-ticket table; two Brightwire weeks with zero human-first discoveries; `support` kind gone from the API and Pulse |

Whole-plan verification: every card in Done with `## REVIEW approve`; PRD changelog v0.3 line
"as built"; `docs/status/<date>-tickets-soak.md` with time to triage, time to resolve, resumed-by
split, reopen rate and cost of supervision; workflow board card C21 acceptance 3 ticked.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (agent LLM spend) | about USD 350 (section 5 rows; premium tier for the wake path, routes, resume and sweep rules; budget tier for skills, schema, values and visibility) | 27 cards at measured hub card costs of USD 5–25 (`docs/plan/hub-pulse-plan.md` basis), plus two soak cards | 1.5 x = USD 525 (EPIC `cap_usd`) |
| Development (people) | about 50 coder-agent hours; about 2 Casey hours (TKH1) | Sum of the `Est.` hours | |
| Run cost (monthly) | about USD 10–15 fleet-wide: the sweep costs no model; at 50 tickets a month with two bounded turns each in the budget lane (about USD 0.05 a turn) plus a runner in a third of the cases; one more CronJob and a dataset of a few hundred rows | PRD v0.2 section 8 | |
| Cost avoided or removed | Tickets that sat open for days while a persona waited or moved on (PRD 1.2); Casey's dozen "is this ticket complete?" asks; the legacy reconciler script and outbox | PRD 1.2, 1.3 | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| R1 The wake path (TK01/TK02) takes longer than the rest, or neither CLI nor RPC gives a bounded send-and-wait on 2026.9.5 | medium / high | Phases T0, T1, T3, T4 proceed; the sweep backstop and `## TICKET` comments already close the loop for a persona that reads its board; worst case the resume is a comment plus the next cron turn, recorded as `resumed_by: sweep` |
| R2 Ticket rules on the hub board fire on hand-moved cards while the team learns the list set | medium / low | `report` mode for a week; `TICKET_LIST_DRIFT` maps the list to the state rather than fighting it; the only bounce is `Done` without a resolution |
| R3 `scopes.js` and `policies/delegation.yaml` are Class C and wait for Casey | high / low | TK14 opens early; until merged, `Tickets` runs with the hub token only and the delegation defaults compiled in |
| R4 The `fleet-support` key needs a Terraform needs-apply | high / low | Fallback to the tenant identity with `identity: tenant` in the audit, as the sweep's `comment` mode already does |
| R5 Spend cap unenforceable until the LiteLLM key exists | high / low | Turn caps (timeout, tools, lane, two recoveries) still bound the cost; the `over-estimate` label waits for non-null spend |
| R6 A resume `run-turn` queues behind a `restart` or a sweep turn (one in flight per tenant) | medium / low | The queue is short-lived; the 48 h auto-close and the sweep retry absorb the delay; the audit shows the wait |
| R7 Cross-tenant write: the Control API writes on a tenant board as the platform | low / medium | Same path and audit as the sweep's `act` mode; writes limited to the parked card; persona header once TK15 lands |
| Rollback in general | | Every unit is a PR: revert; `sweep.tenants.hub` and the ticket rules switch off in fleet values; `hub-ticket` unpins by pack version; the `support` kind stays until TK52 |

Open questions for a human: none decision-blocking. T-O3, T-O6 and T-O9 were decided on 2026-09-25
(PRD section 9); T-O1 (resume target) and T-O5 (auto-close) keep their proposed defaults until the
tenant-a-energy soak measures them. Sequencing against the workflow skill plan (PF-03, PF-05, PF-06,
PF-07, PF-08, PF-10 first) is recorded on both EPIC cards.

## 9. Sources

- earlier axle PR — docs(prd): spoke-to-hub tickets PRD v0.1
- earlier axle PR / `docs/prd/spoke-hub-tickets-prd.md` — v0.2, sections 2–5, 8–10, A.1–A.6
- earlier axle PR — spoke project workflow plan; cards C01, C13, C14, C15, C20–C23, C50, C63, H01
- earlier axle PRs — C14, C15, C20, C13, C21, C23, C63, C50/C51, C22 as merged
- earlier axle PR; earlier fleet PRs — hub Planka human admins, SSO roles, pin
- earlier fleet PR — canary consolidation Phase 1 (tenant-a-energy is the canary role)
- `brightwire-ai/axle:services/control-api/src/{sweep,fastpath,directives,requests,scopes,digest,chat,spend}.js`, `schema.sql`, `openapi.yaml` — engine, rules, `run-turn` validation, kinds, scopes, tables, routes
- `brightwire-ai/axle:services/sidecar/src/{handlers,directives,gateway}.js`, `services/sidecar/Dockerfile` — `run-turn` handler, CLI dependency, fixed session key, manifest
- `brightwire-ai/axle:services/pulse/lib/control-api-types.ts` — drifted copy of `REQUEST_KINDS`
- `brightwire-ai/axle:modules/planka/chart/values.yaml`, `templates/hook-identities.yaml`, `templates/hook-human-admins.yaml` — mail, identities, templates, admins
- `brightwire-ai/axle:docs/status/2026-09-21-overnight-run.md` — C21 acceptance 3 blocked; PRD hand-off
- `brightwire-ai/axle:docs/plan/{merge-classes-plan,canary-consolidation-plan,hub-pulse-plan}.md`; `docs/prd/reviewer-seat-prd.md`; `ADR-006` — merge classes, pilot tenant, hub Pulse, review gate, stages
- `brightwire-ai/axle:docs/templates/plan-template.md` — this document's shape
- `your-org/fleet-repo:hub/values.yaml`, `bootstrap/hub-boards.yaml`, `bootstrap/values/hub-boards.yaml`, `spokes/example/modules.yaml`, `policies/delegation.yaml` — sweep, fast path, spend, webhook, hub tenant, hub Planka values, delegation
- `your-org/packs-repo:schemas/card-state.v1.json`, `spoke-base/skills/{board-conventions,workflow-board,spoke-fleet-comms,report-skill-bug}/SKILL.md`, `hub/skills/support-triage/SKILL.md`, `hub/pack.yaml`, `spoke-base/pack.yaml`
- Hub Planka board `Spoke project workflow v1` (`Axle platform`) — card states on 2026-09-23
- `openclaw agent --help` (2026.3.24, local) — CLI flag drift evidence (superseded by the RPC path)
- earlier axle PR, earlier fleet PR — sidecar calls the gateway `agent` RPC; image pinned; hub wake test directive f8feb2ed (2026-09-24)
- earlier axle PR, earlier fleet PR — run-turn default model `litellm/default`
- `docs/prd/it-operator-prd.md`, `docs/plan/it-operator-plan.md`, `ADR-010` — the operator queue, attest and verify
- Workflow skill plan v0.1 (2026-09-24, coordinator seat; findings F01-F99, follow-ups PF-01-PF-37) — loop state, F18, F56, F58, F99 ownership

## Implementation status

- 2026-09-23 — plan drafted (P0 research phase: Q1, Q2 open on TK01) in an earlier axle PR; companion PRD v0.2 in a companion axle PR.
- 2026-09-25 — revised after P0: TK01 closed (gateway RPC change); TK10, TK13, TK15, TK20, TK21, TK23, TK25 extended; TK16, TK26, TK27 added; PRD v0.3 in the same PR; operator PRD, plan and ADR-010 alongside.
