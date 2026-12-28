# Spoke self-unblocking: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0) |
| Author | Cursor cloud agent, for Casey (hub admin, 2026-10-26) |
| Reviewer(s) | Gabriela — Reviewer (routine `docs/**`); Casey marks the PR ready and decides section 8 |
| PRD | none: this plan is the decision record. It does not open a PRD. It uses the live `support` request and the resume rule already in `run-turn`. It does not build the tickets service in `docs/plan/spoke-to-hub-resolution-plan.md` |
| Date | 2026-10-26 |
| Cost estimate | dev: about USD 80–140 LLM, about 16–24 engineering hours, about 1 Casey hour · run: a few dollars a month at current ticket volume (section 7) |

## 1. Summary

When a spoke agent hits a blocker it stops, tells the person, and waits for that person to fix it or file a hub ticket. Casey wants the agent to keep going: troubleshoot inside a small budget, ask the spoke's main agent, and if it is still stuck file a hub support request itself. A hub agent picks the request up, fixes what it is allowed to fix, and comments. The result wakes the same spoke session, in the thread where the person asked, without anyone relaying it.

The pieces for that loop are already live, and they are not wired together. A spoke can file `kind: support`. A hub agent can comment and can close a support request. `run-turn` can resume a named session. None of that fires when the request changes, and nothing in the spoke harness tells an agent to do the ladder instead of stopping. The tickets programme (ADR-008, the tickets PRD, the resolution plan) describes a richer record that is not built. This plan does not wait for it.

Phase 1 is the smallest loop on the Brightwire spoke only: a shared playbook, a structured support payload with a callback address, dedup and caps, one hub wake to the support seat, and one resume into the originating session plus a one-line status in the user's thread. Later phases add routing, SLAs, Planka and Mattermost visibility, and the other spokes. This pull request is the plan. It does not merge, and it changes no live system.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| What the person sees | A stuck agent reports the blocker and stops. Filing a hub request is doctrine for some `main` seats and is not a shared playbook with a budget, a callback, or a resume | `agent-packs:tenants/{tenant-b,tenant-e,tenant-f}/defaults/personas/main/AGENTS.md` (`hub-support-doctrine`); `agent-packs:tenants/example/defaults/personas/main/AGENTS.md` |
| How a spoke reaches the hub | One path: `control_api_request` to `POST /api/tenants/<slug>/requests`. `support` is the "I am stuck" kind. The skill tells the agent to read its own requests back and not re-file. It does not store a session or thread, and it does not wake anyone | `agent-packs:spoke-base/skills/spoke-fleet-comms/SKILL.md` 1.2.0; `services/control-api/src/requests.js` `REQUEST_KINDS` |
| Support payload | Free-form JSON, 16 KiB cap. `payload.verify` is required by the skill and is not checked by the API. Create stores the payload and audits it with no secret redaction. Comments are redacted | `requests.js` `validateRequestInput`, `Requests.create`; `redact.js` `redactSecrets`; `normalizeCommentBody` |
| Dedup and rate | No fingerprint on support requests. A second identical filing is a second row. Lessons dedupe `skill-bug` and `agent-feedback` only, and cap lessons at three per persona per UTC day. Support filings have no such cap | `requests.js` `mirrorLesson`; `lessons.js` `MIRRORED_SUPPORT_CATEGORIES`; `services/control-api/README.md` lessons row |
| Hub comment and close | Hub agents and the hub admin comment (`POST /api/requests/:id/comments`). A comment does not change status and wakes nobody. A hub agent may close `kind: support` only, with a note and a reason. Spoke agents can read comments and cannot write them. `support` has no automated apply path, so "done" is `closed`, not `applied` | `requests.js` `addComment`, `closeAsHubAgent`, `hasAutomatedApplication`; `close-reasons.js`; `docs/skills/spoke/request-outcomes/SKILL.md` |
| Hub pickup | `sonya-support` drains open and `needs-human` requests on cron `20 */3 * * *` UTC. Known fixes, in-bounds approvals, and runner PRs are in the skill. Anything with a secret, spend, or production blast goes to `main` and stays `needs-human`. Before closing a support request as fixed, the skill runs `payload.verify` as a spoke conversation turn | `agent-packs:hub/pack.yaml` cron `hub-support-triage`; `agent-packs:hub/skills/support-triage/SKILL.md` 1.1.0 |
| Hub to spoke message | `POST /api/conversations` runs one turn on a named spoke persona when `hubAgentIdentity.state` is `ready` and `killSwitch` is false. That is set on all seven roster spokes, not only Tenant C and Brightwire. The turn runs as the hub-agent identity, session `agent:<persona>:conversation:<id>`, message tool off, `deliver: false`. It is not the user's thread | `services/control-api/src/conversations.js`; `docs/runbooks/hub-spoke-conversation.md`; `your-org-fleet:spokes/*/values.yaml` `hubAgentIdentity` |
| Mattermost Hub Agent | Brightwire turns the bot on (`gateway.channels.mattermost.hubAgent.enabled: true`, team `brightwire`) and posts chat-mode turns in that team's `hub` channel. This pass found no `hubAgent:` block on Tenant C. Identity-ready is not the same as a visible spoke chat | `your-org-fleet:spokes/example/values.yaml`; `your-org-fleet:spokes/tenant-c/values.yaml`; `docs/runbooks/spoke-hub-agent.md` |
| Resume a named session | Live since an earlier change. `run-turn` accepts `params.sessionKey` (`agent:<persona>:…`, persona must match `params.agent`) and rules `TICKET_RESOLVED` and `TICKET_QUESTION`. The sidecar looks the key up and reports `resumed: existing` or falls back to a fresh card session. `deliver: false` and the message tool stays off, so the turn does not post into the user's thread. Nothing in the requests service issues this directive | `services/control-api/src/directives.js` `TICKET_RUN_TURN_RULES`, `validateRunTurnSessionKey`; `services/sidecar/src/handlers.js` run-turn; earlier axle PR |
| Seat-scoped verify turn | An earlier pull request is open. Not on `main`. It would run one turn inside the seat's existing Mattermost or Teams channel session, as that seat, with no new MCP tool. This plan can use it later to prove a fix. Phase 1 does not wait on it | earlier axle PR (open); this checkout has no `verify-turns` route |
| Tickets programme | Accepted design: a hub Fleet Support card, an origin thread on the ticket, a sidecar one-line reply, then `run-turn`. The `Tickets` service, `/api/tenants/:slug/tickets`, and the `hub-ticket` skill are not in this tree. `tickets:read`, `tickets:decide`, and `tickets:attest` are the operator-ticket scopes, not that service | `docs/adr/ADR-008-hub-ticket-escalation.md`; `docs/prd/spoke-hub-tickets-prd.md` v0.3; `docs/plan/spoke-to-hub-resolution-plan.md` (implementation status stops at the 2026-09-25 revision); `services/control-api/src/scopes.js` |
| What a hub agent may fix alone | Approve in-bounds `budget`, `persona`, `module-optin`, `integration` (including a tool grant when the MCP is already connected), and canary-only `pack-pin` and `seat-activation`. `policy` and `site-publish` are never agent-approved. Green and class `a` (yellow) pull requests merge with a reviewer approval and green checks. Class `b` and core (red) stay refused for hub agents | `your-org-fleet:policies/delegation.yaml`; `services/control-api/src/mergeclasses.js` `colourOf`; `services/control-api/src/repomerge.js` |
| What a spoke must not do | No infrastructure rights, no self-grant of tools, no secret in a ticket. Customer credentials enter through Pulse, not through chat or a request | `docs/adr/ADR-002-spoke-permission-model.md`; ADR-008 (4) |
| Inside one spoke | `sessions_send` is the hand-off to another seat on the same gateway, including `main`. It does not cross spokes. Spoke-to-spoke contact does not exist | `docs/prd/reviewer-seat-prd.md` (coordination row); `spoke-fleet-comms` invariant |
| Canary | `tenant-a-energy`. Roster order after that is brightwire, tenant-b, tenant-c, tenant-f, tenant-d, tenant-e | `your-org-fleet:roster.yaml`; ADR-007 |
| Plans | `docs/plan/<topic>-plan.md` from `docs/templates/plan-template.md`. `docs/plan/**` is merge class A (yellow) | `docs/templates/plan-template.md`; `docs/plan/merge-classes-plan.md` |

## 3. P0 preliminary research

Read-only. No spoke was probed, no request was filed, and no pack or fleet file was edited. The questions below are the ones this plan depends on.

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Is the hub ticket already a `support` request? | A second record would duplicate the queue Sonya already drains | Yes. `support` is the live stuck-path. The tickets table is design only. Close, not `applied`, is how a hub agent finishes a support request | answered |
| Q2 | Can a resolve wake the same session? | The whole point is resume without a human relay | The directive can (`sessionKey`, added in an earlier change). The requests service never sends it. The turn cannot post, so the user-visible line is a separate sidecar post | answered |
| Q3 | Do hub agents already message spokes? | Casey named Tenant C and Brightwire | Turn mode is identity-ready on all seven roster spokes. The visible Mattermost Hub Agent path is confirmed on Brightwire. Tenant C has identity ready and no `hubAgent:` block in the values this pass read. Those turns are hub-agent identity, not the user's thread | answered |
| Q4 | Is there a turn that runs as the seat? | Verification of a tool grant has to use the seat's real tools | Not on `main`. An earlier change proposes it and is open. Phase 1 resume uses the existing `sessionKey` override. The seat-scoped verify turn PR is the later proof that the tool is on the channel session | answered |
| Q5 | Which spoke can host a deliberate break? | The first loop should not be a customer tenant | Brightwire: operator spoke, Mattermost Hub Agent on, second in roster. `tenant-a-energy` stays the pack canary for a later pin, not the place to break a tool first | answered |
| Q6 | What may the hub agent fix without Casey? | The loop must stop at real human gates | Delegation bounds and merge colour, listed in section 2. Secrets, sign-in, spend past the cap, production publish, policy, red merges, new MCP, new secrets, and write or destructive tool grants stay human | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/templates/plan-template.md` — required headings and the source rule.
- `brightwire-ai/axle:docs/adr/ADR-002-spoke-permission-model.md`, `ADR-003-hub-spoke-contract.md`, `ADR-007-demo-spoke-is-the-canary.md`, `ADR-008-hub-ticket-escalation.md` — no spoke infra rights, three channels, canary, ticket-and-resume decision.
- `brightwire-ai/axle:docs/prd/spoke-hub-tickets-prd.md` v0.3 and `docs/plan/spoke-to-hub-resolution-plan.md` — the unbuilt tickets service and the origin-thread reply.
- `brightwire-ai/axle:services/control-api/src/requests.js`, `close-reasons.js`, `redact.js`, `lessons.js`, `directives.js`, `conversations.js`, `mergeclasses.js`, `repomerge.js`, `scopes.js` — live request, comment, close, redaction gap, resume rules, conversation identity.
- `brightwire-ai/axle:services/sidecar/src/handlers.js` — `deliver: false`, message tool off.
- `brightwire-ai/axle:docs/runbooks/hub-spoke-conversation.md`, `spoke-hub-agent.md`, `docs/skills/spoke/request-outcomes/SKILL.md`.
- earlier axle PR for `sessionKey` override (merged) and earlier axle PR for seat-scoped verify turn (open).
- `your-org/packs-repo:spoke-base/skills/spoke-fleet-comms/SKILL.md`, `hub/skills/support-triage/SKILL.md`, `hub/pack.yaml` cron, `hub/skills/hub-delegation-router/SKILL.md`, tenant `AGENTS.md` hub-support blocks.
- `your-org/fleet-repo:policies/delegation.yaml`, `roster.yaml`, `spokes/example/values.yaml`, `spokes/tenant-c/values.yaml`, and `hubAgentIdentity` on the other roster spokes.

### 3.3 Findings that change the plan

- Section 4 uses the `support` request as the ticket. Building `Tickets` first would delay the loop the ask is about. The resolution plan stays the later record if the request row proves too thin (phase 4).
- Section 4.5 wakes with the existing `run-turn` and `sessionKey`. It does not add a directive type.
- Section 4.6 puts the one-line user status on the sidecar. A bounded turn cannot post, and turning the message tool on for that turn would let the model talk to the channel.
- Section 5 phase 1 is Brightwire, not the canary. The canary pin stays the gate before any other customer spoke.
- Section 4.3 redacts support text on write. Comments already redact; the create path and its audit do not.
- an earlier change is a dependency for a later proof, not for phase 1.

### 3.4 Exit

`plan_ok`. The loop can be specified on live routes. No question in 3.1 is blocked on a human. Section 8 is preference and rollout, not a missing fact.

## 4. Target design

One ladder, the same on every spoke once the pack is enabled. Phase 1 enables it on Brightwire only.

```mermaid
sequenceDiagram
  participant U as person, origin thread
  participant A as spoke seat
  participant M as spoke main
  participant CA as Control API
  participant S as sonya-support
  participant SC as spoke sidecar
  U->>A: ask
  A->>A: classify, one retry, one status or doc check
  A->>M: sessions_send blocker report
  M->>M: one in-spoke attempt
  M->>CA: POST support, payload.blocker, callback
  A->>U: one line, ticket id, will continue
  CA->>S: one hub run-turn with the request id
  S->>CA: fix inside bounds, comment, close
  CA->>SC: run-turn sessionKey plus one status line
  SC->>U: one line in the origin thread
  SC->>A: resume that session
  A->>U: continues the original ask
```

### 4.1 Blocker playbook (agent-packs, spoke harness)

A new spoke-base skill, `blocker-playbook`, owned by the platform. Tenant packs do not copy it. Fleet enables it per spoke (`blockerLoop.enabled`, default false). On a spoke where it is off, today's behaviour stays: the agent may still file a support request the way `spoke-fleet-comms` already describes.

The skill is binding for every seat that can talk to a person or to `main`. A seat with no `control_api_request` does not file. It sends the report to `main`. `main` files.

Classify first, from the failure, into one class:

| Class | Examples | After the budget |
|---|---|---|
| `tool` | missing tool, 403 from a tool the task needs, empty tool list | escalate |
| `auth` | OAuth expired, sign-in required, hub-agent Teams refusal | escalate, and say a person must sign in |
| `integration` | MCP down, connector error | escalate |
| `data` | the seat cannot read a store it is supposed to read | escalate |
| `skill` | the skill text cannot be followed, or a step throws as written | escalate (`category: skill-bug`) |
| `model` | fallback exhausted, provider cooldown surfaced to the user | one model retry is the budget; then escalate |
| `local` | bad argument, wrong session target, a check the seat can redo | fix and continue; do not file |
| `human` | the next step is a secret, a sign-in, spend, production publish, a destructive or irreversible action, a database edit | tell the person in one line and file so the hub can see it; do not pretend it will self-resolve |

Bounded troubleshoot, then stop. Defaults, all in the same user turn:

1. One retry of the same call.
2. One check: tool status if the server exposes it, otherwise the skill text or one runbook read when the seat has a doc tool.
3. One `sessions_send` to `agent:main:main` with the structured report. Wait for that reply. `main` gets one in-spoke attempt (the right seat, a roster or allow-list fact it already holds).
4. Then file once, or attach to the open request the API returns.

No second retry, no second send, no browsing, no shell, no grant of tools, no edit of policy. If `main` is the seat that hit the blocker, it skips step 3 and files. A cron with no person gets the same ladder and files with `callback.channel: cron`; nobody is told to wait in a thread that does not exist.

### 4.2 Structured blocker report

The report is the body of the `sessions_send` and the body of `payload.blocker`. The API stores it. The model does not invent extra fields.

| Field | Rule |
|---|---|
| `class` | one of the classes in 4.1 |
| `agent` | persona id that hit the blocker |
| `tenant` | slug, must match the token |
| `summary` | the existing request summary, 3–500 characters, the one line a human reads |
| `tried` | up to five short lines |
| `error` | at most 1000 characters, after server redaction |
| `need` | one line, what would unblock |
| `verify` | the check and the expected result, one or two lines (`payload.verify`, already how Sonya confirms a fix) |
| `callback.sessionKey` | `agent:<persona>:…` for the session the person is in |
| `callback.channel` | `mattermost`, `teams`, `webchat`, `email`, `cron`, or `none` |
| `callback.threadId` | channel thread id when the runtime has one; omitted when it does not |
| `callback.conversationId` | channel conversation id when the runtime has one |

Ids only. No transcript, no other tenant, no secret. The persona in `callback.sessionKey` is the persona that resumes. A sub-agent's callback names itself. `main` may file on that seat's behalf; the session key's persona must equal `agent`, and the directive's `params.agent` must equal that persona (the check the `sessionKey` change already enforces).

### 4.3 Spoke-callable create (axle, Control API)

No new MCP tool. The spoke keeps `control_api_request` and `POST /api/tenants/<slug>/requests`. The sidecar proxy already forwards `requests`. Adding a tool would spend the xAI tool cap for no new authority.

When `payload.blocker` is present the API:

- requires `class`, `agent`, `need`, `verify`, and `callback.sessionKey`;
- rejects a session key whose persona is not `agent`;
- runs `redactSecrets` over `summary`, `error`, `tried`, `need`, and `verify` before insert and before the audit event;
- computes a fingerprint: slug + class + agent + a normalised need (lower case, collapsed space, no digits run longer than four). It does not hash the raw error, which changes every retry;
- if an `open` or `needs-human` support request on that slug has the same fingerprint, returns `200` with that row and `attached: true` instead of inserting;
- caps new blocker filings at 3 per persona per UTC day and 8 per tenant per UTC day. Over the cap, if an open row matches, return it; otherwise `429` with the newest open blocker id so the agent stops filing.

A support request without `payload.blocker` stays valid. Old skills keep working. Phase 1's playbook always sends the object.

The callback is tenant data. It stays on the request row. It is not copied into hub memory, a lesson, or a Planka description (ADR-008 (2), agent memory boundary).

### 4.4 Hub intake

Phase 1 wakes `sonya-support` once, immediately, on the hub gateway: one `run-turn` whose message is the request id, the class, the redacted need, and "run support-triage for this id". The three-hour cron stays the backstop. The wake is skipped when the create was an attach.

Sonya classifies with the catalogue she already has:

| Class | Hub action | Human? |
|---|---|---|
| `tool`, MCP already connected, read-only grant | `integration` tool-grant, two labelled PRs, class `a` only when the diff matches the delegation file | no |
| `skill` | one agent-packs PR for that skill, as the skill already says | no, unless the diff is red |
| `integration` or `tool` that needs a new server, a secret, or a write tier | comment the reason, `needs-human` | yes |
| `auth` | comment who must sign in and where (Pulse for a customer credential). Do not ask the spoke to paste a token | yes |
| `model` | model-ops seat if it is a platform fallback; otherwise comment the allow-list and stop | only if the change is policy or spend |
| `data` | diagnostic read, then a runner PR or `needs-human` | if the fix is IAM or a database write |
| `human` | do not attempt the action | yes |

Routing past Sonya (reliability, engineering, model-ops) is phase 2, using the table already in `hub-delegation-router`. Phase 1 Sonya does the hand-off with `sessions_send` the way the cron already does.

SLA timers are phase 2. Until then the success bar for the pilot is the test in section 6, not a clock.

Escalation to a human hub admin is only the human column, plus class `b` or core merges, production publish, budget above the delegation cap, and anything the support skill already sends to `main`. The agent does not page a person for a missing read tool.

### 4.5 Callback and resume (axle)

On each hub comment, and on hub-agent close, if `payload.blocker.callback.sessionKey` is set, the Control API issues one `run-turn` on that spoke:

- `params.rule`: `TICKET_RESOLVED` on close, `TICKET_QUESTION` on a comment that asks the spoke something;
- `params.sessionKey`: the callback key;
- `params.correlationId`: `ticket:<requestId>:resume:<event>` (the pattern `directives.js` already requires);
- message: the comment or the close note, the outcome line from `request-outcomes`, and "continue the original ask if the verify check passes; if it fails, stop and comment, do not file again".

Cap: three resumes per request. Further comments stay on the request and do not wake. One in flight per tenant still applies, so a resume waits behind a restart instead of stacking.

The sidecar posts one short status line into the origin thread before the turn, then runs the turn with `deliver: false` and the message tool off (ADR-008 (2)). The line is fixed text from the event, not model output: "Hub request `<id>`: `<one line>`." Channel `mattermost` uses the spoke's existing post path into `callback.threadId`. Channel `teams` uses the same shape only when that spoke already has a Teams send path; otherwise the line is skipped and the resume still runs. `cron` and `none` get no post. A missing thread does not fail the resume; the next person message in that session finds the agent already resumed.

The resume is idempotent on `(requestId, commentId or close revision)`. A redelivered webhook or a cron overlap does not double-wake.

### 4.6 What the person hears

From the spoke seat, once, in the origin thread, before the turn ends:

- Self-serve class: "I hit `<need>`. I asked the assistant and filed hub request `<id>`. I'll continue here when it's fixed."
- Human class: "This needs `<the sign-in or approval>`. I filed hub request `<id>`. I'll continue here after that."

Not a status essay, not a menu, not "waiting on you" when the hub can fix it. The sidecar line in 4.5 is the second and last automatic post. The resumed agent then does the work and answers normally.

Still a person, and the playbook says so in that one line:

- a secret or a new credential (Pulse, never the ticket);
- an OAuth or SSO sign-in the platform cannot refresh;
- spend above `delegation.budget` (25 percent, USD 500 a month);
- production website publish;
- an irreversible action or a database edit;
- a `policy` change;
- a red merge (class `b` or core);
- a new MCP, a new secret, a deny removal, or a write or destructive tool grant.

### 4.7 Observability

Phase 1 writes audit events the streams already have, plus three names: `blocker.filed`, `blocker.attached`, `blocker.resumed` (with `resumed: existing|fresh` and `posted: true|false`). No new store.

Phase 2 adds a Mattermost line on the hub ops channel for `blocker.filed` and for a resume that failed or posted nothing, and a Planka card on the hub support board only if one exists by then. It does not create the Fleet Support board from the tickets plan.

Phase 3 adds time-to-first-comment and time-to-resume to the daily digest, counted from those audit events. No new dashboard in phase 1.

### 4.8 Safety

- The spoke token stays tenant-scoped. The new fields do not add scopes. A spoke cannot comment, close, approve, or merge.
- No self-grant. A tool change is a hub `integration` tool-grant or a pack PR. The spoke playbook forbids editing allow lists.
- Redaction is server-side on the blocker fields and on the audit copy. The model is also told not to paste secrets; the server is the control.
- Fingerprint attach plus the daily caps stop a loop of tickets. The three-resume cap stops a loop of wakes.
- The hub wake runs as `sonya-support` with that seat's existing token, not as an admin token.
- Callback ids are not lesson text and not hub memory.
- `blockerLoop.enabled` defaults false. A bad playbook unpins by setting the flag off. Revert of the Control API image stops wakes; existing support requests remain readable.

### 4.9 What this plan will not do

- It will not implement the tickets table, the Fleet Support board, or `hub-ticket` from the resolution plan.
- It will not let a hub turn post as the user, and it will not enable the message tool on a bounded turn.
- It will not merge an earlier change. Phase 1's test reads `directive.done` on the resume.
- It will not change delegation bounds or merge colours.
- It will not enable the loop on a customer spoke in phase 1.

## 5. Work breakdown

Owner types: **axle** is a Control API or sidecar change in this repo; **packs** is `your-org/packs-repo`; **fleet** is `your-org/fleet-repo`; **human** is Casey. Merge class follows the path: this plan and the skills are class A (yellow); `requests.js` and `scopes.js` are core (red) if a change touches auth or scopes. Phase 1 avoids `scopes.js`. The requests change is a behaviour change on an existing route and needs Casey's review even when the path is not core.

### Phase 1 — Brightwire loop

The smallest end-to-end. One spoke. Success is section 6.

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | `payload.blocker` validation, server redaction of those fields and the create audit, fingerprint attach, daily caps, tests in `requests.test.js` | axle | — | Unit tests: valid filing, attach on the second fingerprint, 429 over cap, secret pattern stored as `[redacted:…]` and absent from the audit payload, old support body still accepted | none: API unit tests; no spoke until unit 5 | USD 25, 6 h |
| 2 | On comment and close, one idempotent `run-turn` with `sessionKey` and the ticket correlation, three-resume cap, audit `blocker.resumed` | axle | 1 | Tests with a fake directives client: comment wakes once, repeat delivery does not, fourth event does not, session persona must match `agent` | none until unit 5 | USD 20, 5 h |
| 3 | Sidecar posts the fixed one-line status into a Mattermost `threadId` before the resume turn; missing thread does not fail the turn | axle | 2 | Sidecar test: post called with the fixed line, turn still `deliver: false` and message tool off | Brightwire, after unit 5 | USD 15, 4 h |
| 4 | Hub create-hook: one `run-turn` on `sonya-support` with the request id; skip on attach; cron unchanged | axle | 1 | Test: blocker create enqueues one hub turn; attach does not; non-blocker support does not | none: hub gateway, asserted in the unit test | USD 10, 2 h |
| 5 | Skill `blocker-playbook` 1.0.0 plus fixture; `spoke-fleet-comms` points at it when the loop is on; `support-triage` treats `payload.blocker` as the report it already knows how to verify | packs | 1 | Eval fixture: local class does not file; tool class sends `main` then files once; second filing is described as attach; human class tells the person and files; no secret in the body | none: pack eval | USD 15, 4 h |
| 6 | `blockerLoop.enabled: true` on Brightwire only, and the pack pin that carries unit 5. Default false everywhere else | fleet | 5 | Rendered gateway config for Brightwire shows the skill in use; another spoke's values do not set the flag | Brightwire: section 6 | USD 5, 1 h |

### Phase 2 — Hub intake

Not in the phase 1 merge. Specified so the loop does not grow a second queue.

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 7 | Route by class inside `support-triage`: tool-grant, skill PR, reliability, model-ops, human. SLA clocks on the request: first comment target 15 minutes, resolve-or-`needs-human` target 4 hours, from `blocker.filed` | packs + axle | phase 1 | A fixture per class. A request past 4 hours with no comment is one ops-channel post, once | Brightwire: a `skill` fixture files and the hub PR opens without a person | USD 20, 5 h |
| 8 | Mattermost ops line on file and on a failed resume. Planka card only if a hub support board is already there | axle | 7 | One post per filing in the ops channel; no post on attach; no transcript in the post | human: Casey sees the line on the phase 1 drill | USD 10, 2 h |

### Phase 3 — Other spokes

Roster order after Brightwire: tenant-b, tenant-c, tenant-f, tenant-d, tenant-e. `tenant-a-energy` gets the flag when the Brightwire drill has passed, before any customer spoke, because it is the canary for the pack pin. Each spoke is its own fleet change. Teams spokes ship the sidecar line only after that spoke's send path is proven; until then resume still runs and the person's next message sees the agent continue.

### Phase 4 — Record and metrics

Digest columns for time-to-first-comment and time-to-resume. Revisit the tickets service only if support rows cannot hold the callback, the fingerprint, and the resume cap. That revisit is a new plan, not a silent expansion of this one.

## 6. Verification and acceptance

Phase 1 passes when all of these are true on Brightwire, and a person did not copy a status between hub and spoke.

**Drill (recommended).** In a test thread, ask `santiago-sales` to use one read tool on an MCP Brightwire already has connected, which that seat's allow list does not include. Do not revoke a tool the seat uses. Expected, in order:

1. The seat retries once, checks once, and `sessions_send`s `main`.
2. `main` cannot grant the tool. It files one support request with `payload.blocker`. The thread gets one line naming the need and the request id. The turn ends. It does not sit waiting on the person.
3. `sonya-support` is woken without waiting for the three-hour cron, approves an in-bounds tool-grant (or opens the class `a` pack PR and merges it when checks are green), comments, and closes with `completed_elsewhere` and the pull request URL.
4. The sidecar posts one status line in the same thread. The resume directive reports `resumed: existing`. The seat completes the original ask in that thread.
5. A second ask that hits the same block attaches to the same request (`attached: true`) and does not wake Sonya again.
6. A secret-shaped string in the error is stored and audited as `[redacted:…]`.

**Revoke drill.** After the recommended drill passes, and only with Casey's go in the test thread: remove that same allow-list line (it was absent, so this is a no-op unless the grant landed), or remove a different unused read on a non-`main` seat, and repeat. Rollback is putting the line back. This is not the first test.

**Human gate, same day.** Ask the seat for something that needs a sign-in. Expected: one line that names the sign-in, one request of class `auth`, status `needs-human`, no tool-grant, no merge.

**Not a pass:** the agent tells the person to file the ticket; a second request for the same fingerprint; a resume whose `sessionKey` is a new conversation session; a post that contains a secret; a wake of a spoke other than Brightwire.

Reviewer opens: the unit tests for units 1–4, the pack fixture, the Brightwire audit rows `blocker.filed` and `blocker.resumed`, and the test thread.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | about USD 110 LLM and about 22 engineering hours for phase 1 (section 5). Phase 2 adds about USD 30 and 7 hours. One Casey hour to say go on the drill and to review the requests change | Phase 1 units at the same USD 5–25 band the tickets plan used for coder cards | 1.5 × the phase that is in flight |
| Run cost | A few USD a month at today's volume: one hub turn and one spoke resume per blocker, budget lane, plus the existing three-hour cron which does not get more frequent | `support-triage` already runs every three hours; the new cost is the immediate wake and the resume, on the order of the conversation-turn band in the hub-spoke runbook (well under USD 1 a turn) | USD 25 a month until a digest says otherwise |
| Cost avoided | Person-time relaying blocker reports, and multi-hour waits for the cron on faults a tool-grant can close | The gap in section 1 | |

Phase 3 and 4 are not in the cap until they are scheduled.

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| R1 The session key from a channel turn does not match a key `sessions.list` can find, so every resume is `fresh` and loses the thread | medium / high | Phase 1 drill asserts `resumed: existing`. If it is `fresh`, stop the rollout and fix the key shape before another spoke. The request row still holds the comment |
| R2 The sidecar cannot post into an arbitrary Mattermost thread, only into the Hub Agent channel | medium / medium | Ship the resume anyway. The person's next message finds the continued session. The status line waits on the post path. Do not turn the message tool on to compensate |
| R3 A playbook bug files many requests | medium / medium | Fingerprint attach, 3 per persona and 8 per tenant per day, flag default false, Brightwire only |
| R4 Resume and a sweep turn queue behind each other (one directive in flight per tenant) | medium / low | The three-resume cap and the cron backstop. The audit shows the wait |
| R5 Server redaction misses a secret shape the model pasted | low / high | Same rules as comments. The drill includes one canary string. A miss adds a rule; it does not widen what the model may send |
| R6 Hub agent merges a tool-grant that is wider than a read | low / high | Delegation already refuses new servers, new secrets, deny removals, and write or destructive tiers. The drill uses one named read tool |
| Rollback | | `blockerLoop.enabled: false` on Brightwire. Revert the Control API image to stop wakes. Support rows already filed stay. The pack skill being present and unused does not change other spokes |

### Open decisions for Casey

Short list. Each default is what phase 1 will use unless you change it. None of them block drafting this plan.

1. **First spoke.** Brightwire. It is the operator spoke, the Mattermost Hub Agent path is on, and the drill does not land on a customer. `tenant-a-energy` stays the canary for the pack pin after the drill, before any customer spoke.
2. **Record.** The live `support` request, plus `payload.blocker`. Do not build the tickets service for this loop.
3. **How fast the hub wakes.** Immediately, one `run-turn` to `sonya-support`. The three-hour cron stays the backstop.
4. **Who posts the status line.** The spoke sidecar, fixed text, into the origin thread. The resumed turn does not get the message tool.
5. **Caps.** Fingerprint attach while a matching request is `open` or `needs-human`. 3 new filings per persona per UTC day, 8 per tenant. 3 resumes per request.
6. **First drill.** A missing already-connected read tool on `santiago-sales`, not a revoke. The revoke drill waits until that one passes, and waits for a go in the test thread.
7. **an earlier change.** Leave it independent. Phase 1 does not depend on the seat-scoped verify turn. Use it later if you want the proof to be the channel session's own tool list.
8. **Comments that are not the close.** They wake the seat (a question or a progress line), inside the 3-resume cap. Close always wakes if the cap is not spent.

## 9. Sources

- `brightwire-ai/axle:docs/templates/plan-template.md` — document shape
- `brightwire-ai/axle:docs/adr/ADR-002-spoke-permission-model.md` — spokes hold no infrastructure rights
- `brightwire-ai/axle:docs/adr/ADR-003-hub-spoke-contract.md` — requests are the upward channel
- `brightwire-ai/axle:docs/adr/ADR-007-demo-spoke-is-the-canary.md` — canary role
- `brightwire-ai/axle:docs/adr/ADR-008-hub-ticket-escalation.md` — origin thread, sidecar reply, no secrets in tickets
- `brightwire-ai/axle:docs/prd/spoke-hub-tickets-prd.md` — unbuilt tickets design this plan does not implement
- `brightwire-ai/axle:docs/plan/spoke-to-hub-resolution-plan.md` — same, implementation status through 2026-09-25
- `brightwire-ai/axle:docs/plan/merge-classes-plan.md` — class A for this path; green / yellow / red vocabulary
- `brightwire-ai/axle:docs/skills/spoke/request-outcomes/SKILL.md` — closed is not a refusal; spokes read comments and cannot write them
- `brightwire-ai/axle:docs/runbooks/hub-spoke-conversation.md` — conversation turns, hub-agent identity, no message tool
- `brightwire-ai/axle:docs/runbooks/spoke-hub-agent.md` — Mattermost Hub Agent bot
- `brightwire-ai/axle:services/control-api/src/requests.js` — kinds, create, comment, close, no automated apply for support
- `brightwire-ai/axle:services/control-api/src/close-reasons.js` — hub-agent close reasons
- `brightwire-ai/axle:services/control-api/src/redact.js` — secret patterns; comments use them, create does not
- `brightwire-ai/axle:services/control-api/src/lessons.js` — skill-bug and agent-feedback mirror only
- `brightwire-ai/axle:services/control-api/src/directives.js` — `TICKET_RESOLVED`, `TICKET_QUESTION`, `sessionKey`
- `brightwire-ai/axle:services/control-api/src/conversations.js` — hub and hub-agent turns onto a spoke persona
- `brightwire-ai/axle:services/control-api/src/mergeclasses.js`, `repomerge.js` — green and class `a` agent merge; class `b` and core refused
- `brightwire-ai/axle:services/control-api/src/scopes.js` — `tickets:*` are operator scopes
- `brightwire-ai/axle:services/sidecar/src/handlers.js` — resume lookup; `deliver: false`; message tool off
- earlier axle PR — sessionKey override, merged
- earlier axle PR — seat-scoped verify turn, open, not on main
- `your-org/packs-repo:spoke-base/skills/spoke-fleet-comms/SKILL.md` 1.2.0 — file support, poll, `payload.verify`
- `your-org/packs-repo:hub/skills/support-triage/SKILL.md` 1.1.0 — drain, verify, close
- `your-org/packs-repo:hub/pack.yaml` — `hub-support-triage` cron `20 */3 * * *`
- `your-org/packs-repo:hub/skills/hub-delegation-router/SKILL.md` — who Sonya hands work to
- `your-org/packs-repo:tenants/example/defaults/personas/main/AGENTS.md` — Brightwire main files support and does not restart the gateway
- `your-org/fleet-repo:policies/delegation.yaml` — agent-approvable kinds and tool-grant bounds
- `your-org/fleet-repo:roster.yaml` — canary `tenant-a-energy`, Brightwire second
- `your-org/fleet-repo:spokes/example/values.yaml` — identity ready, Mattermost Hub Agent enabled
- `your-org/fleet-repo:spokes/tenant-c/values.yaml` — identity ready, no `hubAgent:` block found
- `your-org/fleet-repo:spokes/{tenant-a-energy,tenant-b,tenant-e,tenant-f,tenant-d}/values.yaml` — `hubAgentIdentity.state: ready`

## Implementation status

- 2026-10-26 — plan drafted (P0 research in the same pass). Draft pull request in this repository; not merged; no live change.
- 2026-10-26 — phase 1 units 1–4 landed in axle, behind `blockerLoop.enabled` (default false). Unit 1 validates, redacts, fingerprints, and caps `payload.blocker`. Unit 2 resumes the stored session on comment and close (3 resumes, idempotent). Unit 3 posts the fixed Mattermost status line before that turn. Unit 4 wakes `sonya-support` once on create, not on attach. Units 5–6 (agent-packs playbook, Brightwire fleet flag) are not in this change. The requests route change needs Casey's review. No spoke runs the loop until unit 6 sets the flag.
