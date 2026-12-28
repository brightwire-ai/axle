# Specialist scaling: implementation plan

| Field | Value |
|---|---|
| Status | draft v0.2 (revised after the critic pass, card SS01, 2026-12-04; findings in section 3.3). Decisions SS-D1 to SS-D4 were made by Casey on 2026-12-04. Phases 1, 2 and 4 may start. Phases 3 and 5 start after their spike cards close. No flag in this plan is enabled by the pull request that adds it |
| Author | Claude Code hub-admin session (Claude Fable 5.2), for Casey, 2026-12-04 |
| Reviewer(s) | reviewer persona on `docs/**` (critic pass, card SS01, a different model family from the author). Casey merges core paths |
| PRD | `docs/prd/gateway-templates-prd.md` section 15 (what and why). Parent: ADR-009 as amended 2026-12-04 |
| Date | 2026-12-04 |
| Cost estimate | dev: about USD 430, cap USD 645, plus USD 40 if SS30 names route B, plus workstation jobs on a subscription · run: no new service. A larger runtime profile costs more gateway memory only where a spoke selects it (section 7) |
| Tracking | Planka board "Specialist scaling" on the Axle platform project. EPIC plus cards SS00 to SS83 below. Owner `main`. Coder owner `engineering`. Reviewer `reviewer`. Human `casey` |

## 1. Summary

A spoke is meant to serve a whole department, or a small business's whole back office, with dozens of people talking to `main`. Today a specialist is one session, so it serves one request at a time and every requester shares its transcript. The Control API also dispatches one directive per spoke at a time. This plan makes a specialist a role that runs one isolated session per request or card, gives agent turns their own parallel dispatch lane, stops dispatched work from going silent, and carries the person's identity on every in-conversation request. It then makes the catalog of specialist templates and the runtime profile able to grow. Every change lands behind a default that keeps today's behaviour until a spoke turns it on.

Order: stop silent dispatch failures (phase 1), parallel agent turns (phase 2), one session per request (phase 3), isolation defaults (phase 4), identity (phase 5), mail reader (phase 6), catalog (phase 7), capacity (phase 8).

## 2. Current state (verified)

Verified on 2026-12-04 at axle `097b678`, agent-packs `fd2f65f`, your-org-fleet `a26741e`, and the pinned OpenClaw 2026.9.5 package. Fleet values were read. No live gateway configuration was read.

| Area | Today | Source |
|---|---|---|
| Reaching a specialist | `sessions_send` with an agent id resolves to that agent's main session. A missing key is allowed only when it is a configured agent main key, so a caller cannot open a second session on another agent | OpenClaw 2026.9.5 `dist/sessions-spawn-tool-*.mjs` (`sessions-send-tool.ts` region, `allowMissingKey`) |
| One turn per session | "Per-session lanes guarantee that only one agent run touches a given session at a time." A send to a specialist runs in lane `nested:<sessionKey>`, outside `agents.defaults.maxConcurrent` | OpenClaw 2026.9.5 `docs/concepts/queue.md`; `dist/lanes-*.mjs` (`resolveNestedAgentLaneForSession`) |
| Doctrine | "Reach the seat with `sessions_send` so it keeps its own memory and its document client." `subagent-lifecycle` says spawn with `agentId`. `delegation-tiers` says `sessions_send`. Packet formats differ | `your-org/packs-repo:spoke-base/skills/runtime-specialists/SKILL.md`; `spoke-base/skills/subagent-lifecycle/SKILL.md`; `spoke-base/skills/delegation-tiers/SKILL.md` |
| Durable async hand-off | A zero-timeout peer send stores a permanent record with the original route, relays the result through a fresh `main` turn, and sends a failure notice at a 30-minute deadline that includes lane wait | `brightwire-ai/axle:services/gateway-image/patches/async-session-reply/README.md`; `patches/enabled.txt` |
| Spawned child | Only `AGENTS.md` is injected. Tools are the overlap with the requester. No message tool. No person identity | OpenClaw 2026.9.5 `docs/tools/subagents/operations.md`; `brightwire-ai/axle:docs/plan/runtime-specialists-plan.md` (OpenClaw entry); `docs/prd/gateway-templates-prd.md` 14.5 |
| Directive dispatch | One dispatched directive per lane per tenant, oldest first. Lanes are `serial` and `model-auth`. Agent turns, restarts, overlay patches and specialist reconciles share `serial` | `brightwire-ai/axle:services/control-api/src/directives.js` (`dispatchNext`); `services/control-api/src/modelauth.js` (`laneOf`) |
| Directive timeout | 900 s by default. The sweep marks the row `timed-out` and writes an audit event. It does not call the completion hook, so no card report and no thread relay follow | `services/control-api/src/directives.js` (`sweep`, `result`); `services/control-api/src/config.js` |
| Sidecar loop | One directive at a time on `axle.dev/directive`. A second loop on its own annotation pair serves model sign-ins | `brightwire-ai/axle:services/sidecar/src/directives.js`; `services/sidecar/src/main.js`; `services/sidecar/src/modelauth.js` |
| Card dispatch to a seat | `runner: subagent` runs the seat in `agent:<agent>:subagent:<runId>`. The result is a `## REPORT` card comment. `startSubagent` has no duplicate guard. `run-turn` uses `agent:<id>:card:<cardId>` | `services/control-api/src/runners.js` (`startSubagent`); `services/control-api/src/card-dispatch.js`; `services/sidecar/src/handlers.js` |
| Inbound email turn | The Control API enqueues `email-turn`. The sidecar manifest has no handler for it | `services/control-api/src/email-turn.js`; `services/sidecar/src/directives.js` (`MANIFEST`) |
| Stall sweep | The hub is in `act` mode. One spoke is in `report` mode. The other spokes are not listed | `your-org/fleet-repo:hub/values.yaml` (`sweep.tenants`) |
| Runtime profile | Every spoke selects `standard`: 4 concurrent agent runs, 4 sub-agent runs, queue cap 50. No fleet override. The chart's sizing comment puts each persona in use at about 0.2 Gi; this plan did not measure it (card SS80 does) | `brightwire-ai/axle:charts/axle-spoke/values.yaml` (`profiles`); `your-org/fleet-repo:spokes/*/values.yaml` |
| DM sessions | The chart renders no `session.dmScope`. Two spokes set `per-channel-peer` in fleet values. The others, and the hub, share one DM session per agent | `charts/axle-spoke/templates/configmaps.yaml`; `your-org/fleet-repo:spokes/*/values.yaml` |
| Session and memory reach | `sessionsVisibility: all` on every spoke. Chart default memory search is `sources: [memory, sessions]` with `sessionMemory: true`. Two isolation patches are built and off. The isolation gate is recorded as not passed | `your-org/fleet-repo:spokes/*/values.yaml`; `charts/axle-spoke/values.yaml`; `brightwire-ai/axle:tools/isolation/README.md` |
| Per-person enforcement | Present in the SharePoint, Teams and RAG servers. Absent in the Outlook, Gmail, Drive, CRM, Books and Planka servers, which know only the persona | `brightwire-ai/axle:services/mcp/sharepoint/src/actor-acl.ts`; `services/mcp/ms-teams/src/actor-acl.ts`; `services/rag-api/app/item_acl.py` |
| Person on a hand-off | Reaches a runtime specialist only on a `sessions_send`, and only when `actorPassthrough` is true for that tenant. Never on a spawned child, a `run-turn` or a cron | `brightwire-ai/axle:services/governed-gateway/src/passthrough.ts`; `docs/prd/gateway-templates-prd.md` 14.5 |
| Templates | Three: website, accounting, sales. All `modelTier: plan`. Catalog limit 12. `SPECIALISTS.md` limit 1,500 characters. Persona limit default 8 | `your-org/packs-repo:spoke-base/skills/runtime-specialists/templates/`; `brightwire-ai/axle:services/sidecar/src/templates.js`; `services/sidecar/src/specialists.js`; `services/control-api/src/specialists.js` |
| OpenClaw | Pinned 2026.9.5 with local patches. Upstream v2026.11.5 added `sessions_create`. Upstream v2026.9.7 removed Tasks and TaskFlow | `brightwire-ai/axle:services/gateway-image/Dockerfile`; `patches/enabled.txt` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Does a hand-off to a specialist share one session? | Decides whether more capacity alone would help | Yes. See section 2, rows 1 and 2 | answered |
| Q2 | Does a delegated turn use the 4-run main lane? | Sizing | No. It runs in `nested:<sessionKey>`. The cap applies to sessions people talk to, and to `run-turn` calls | answered |
| Q3 | Are async hand-offs durable today? | Whether phase 3 needs a new record | Yes on the zero-timeout peer path, through the `async-session-reply` patch | answered |
| Q4 | Can the hub runner edit the paths this plan touches? | Route per card | Control API, sidecar, both charts, gateway patches and four MCP servers are allowed. Outlook, CRM, the governed gateway and the plugins are not (`your-org/fleet-repo:hub/values.yaml`, `runners.repoPolicies`) | answered |
| Q5 | Can the durable hand-off target a fresh session on the specialist, with the seat's full persona, its own tools and the person's grant? | Phase 3 mechanism | Not proven. The pinned build refuses a missing non-main key. Card SS30 | open |
| Q6 | What does the person stamp carry (groups, mailbox identity), and which rule fits each system? | Phase 5 design | Not read. Card SS50 | open |
| Q7 | Does pack composition already merge templates from a department pack into the catalog path the sidecar scans? | Phase 7 | Not read. Card SS70 | open |
| Q8 | What does one gateway hold under load at each profile? | Phase 8 numbers | No measurement exists. Card SS80 | open |

### 3.2 What was read

- `brightwire-ai/axle:docs/adr/ADR-009-gateway-agent-shape.md`: tiers and the one fronted seat.
- `brightwire-ai/axle:docs/plan/runtime-specialists-plan.md`: registry seats, lanes, the OpenClaw entry, spawn inheritance.
- `brightwire-ai/axle:docs/prd/gateway-templates-prd.md` section 14: the request record, the review loop, the reviewed-answer outbox, decisions D1 to D9.
- `brightwire-ai/axle:services/control-api/src/{directives,modelauth,runners,card-dispatch,conversations,server,specialists}.js`: lanes, timeout, completion hook, sub-agent dispatch.
- `brightwire-ai/axle:services/sidecar/src/{directives,main,handlers,modelauth,specialists,templates}.js`: the loop, `run-turn`, limits.
- `brightwire-ai/axle:charts/axle-spoke/{values.yaml,templates/configmaps.yaml}`: profiles and the rendered session block.
- `brightwire-ai/axle:services/gateway-image/patches/{enabled.txt,async-session-reply/README.md}` and `tools/isolation/README.md`.
- `your-org/packs-repo:spoke-base/` skills `delegation-tiers`, `subagent-lifecycle`, `runtime-specialists` and its three templates.
- `your-org/fleet-repo:hub/values.yaml`, `spokes/*/values.yaml`, `roster.yaml`, `policies/hub-admin.yaml`.
- OpenClaw 2026.9.5 package: `docs/concepts/{queue,session,multi-agent,multi-user}.md`, `docs/tools/subagents/*`, `docs/gateway/security/{trust-model,prompt-injection}.md`, and the dist regions named in section 2.
- OpenClaw release notes v2026.9.5 to v2026.12.2 (`docs.openclaw.ai/releases`).

### 3.3 Findings that change the plan

- The async hand-off already has a durable record. Phase 3 extends that path. It does not add a second ledger (section 4.1).
- Delegated turns do not use the main lane. A larger profile helps people's sessions and `run-turn` calls, not specialist throughput. Phase 3 is the throughput change, phase 8 is sizing.
- A timed-out directive is silent. Phase 1 goes first because phase 2 adds more turns in flight.
- The spawned-child route recorded as recommendation D1 in PRD section 14 cannot carry the person and limits a child to `main`'s tools. Casey decided the peer route on 2026-12-04 (SS-D2). PRD section 14 is amended in the same pull request as this plan.

Critic pass (card SS01, reviewer seat, 2026-12-04, verdict: request changes). All six findings are accepted in v0.2:

- `email-turn` was listed as a turn type while the sidecar has no handler for it and the turn loops would reject it. It stays on `serial` until card SS62 adds the handler and moves it (sections 4.3, 5.4, 5.5).
- A turn the Control API has timed out can still be running on the gateway when its slot is freed. The sidecar guarantees that an exclusive directive never starts over it, and SS21 now proves that exact case (sections 4.3, 5.5).
- The fallback route for request sessions had no card. SS31 is now two conditional cards, SS31a and SS31b, and SS30 picks one (section 5).
- SS12's check before create was not atomic. It now requires a database guard and a concurrent-dispatch test (section 5.3).
- SS40 changed an existing behaviour before its decision card. It now adds the value with the old behaviour as default. SS41 is the decision and SS43 flips the default (sections 4.5, 5.6).
- The 0.2 Gi figure is the chart's sizing comment, not a measurement (section 2).

### 3.4 Exit

plan_ok for phases 1, 2 and 4. Phase 3 is gated on SS30. Phase 5 on SS50. Phase 7 on SS70. Phase 8 numbers on SS80.

## 4. Target design

### 4.1 A specialist is a role with many sessions

- An in-conversation hand-off from `main` runs in its own session on the specialist: `agent:<seat>:req:<hand-off id>`. The hand-off id is the id of the durable record the `async-session-reply` path already writes.
- A correction or follow-up for the same request goes to the same session. `main` passes back the key the first send returned.
- A card keeps `agent:<seat>:card:<cardId>` (`run-turn`) or `agent:<seat>:subagent:<runId>` (`runner: subagent`). A cron keeps its isolated session.
- The seat's main session is no longer a target for new work. It stays for operator checks.
- A seat runs at most `maxPerAgent` request sessions at once (default 2). A hand-off above the cap waits in the durable queue. The 30-minute deadline still includes the wait.
- The seat's lasting knowledge is its workspace files, its memory store and its cards. A request session writes notes through the memory tools. It does not edit `MEMORY.md`.
- A settled request session is archived after 7 days.
- SS30 picks one of two routes, and only that route's card is built. Route A (card SS31a) extends the durable peer hand-off in the gateway image. Route B (card SS31b) is the fallback if the pinned build cannot do it: a sidecar loopback tool that starts the seat's turn through the gateway `agent` call with the request key. Route B is not today's `run-turn`. It has to add the per-seat queue and cap, the same key for a correction, the person's grant, delivery through the durable relay, archiving, and restart tests.

### 4.2 Three delivery paths

| Work | Path | Record | Person carried |
|---|---|---|---|
| A person is waiting | `main` hands off to the seat's request session. The result returns through `main` to the same thread | The durable hand-off record | Yes, where the tenant's switch is on |
| Outlives the conversation, or needs approval | A card dispatched to the seat (`runner: subagent`) or to a coding runner | The card and its `## REPORT` | No. The seat acts as itself and proposes consequential actions |
| Recurring | A cron on the owning seat, or an inbound email turn | The system of record, and a card when a person must act | No |

`sessions_spawn` stays for same-agent bounded children, for pack seats a pack names spawnable, and for bare workers.

### 4.3 Dispatch lanes

A third lane class, `turn`, sits beside `serial` and `model-auth`.

- Turn types: `run-turn`, `run-subagent`, `chat-turn`, `verify-turn`. `email-turn` stays on `serial` until the sidecar can run it. Card SS62 adds the handler and moves it to the turn lane in the same change.
- Exclusive types, which change configuration or the process: `restart`, `reload-config`, `apply-overlay-patch`, `rotate-tokens`, `pause`, `resume`, `archive-personas`, `reconcile-specialists`.
- Every other `serial` type is light and runs as today.
- A tenant has N turn slots. N comes from hub values and is 0 when absent. With N at 0 every type stays on `serial`, which is today's behaviour.
- Each slot has its own annotation pair on the directives ConfigMap: `axle.dev/turn-directive-<slot>` and `axle.dev/turn-directive-<slot>-result`.
- The sidecar runs one loop per slot (`AXLE_TURN_SLOTS`, default 0) and reports the number in telemetry as `turnSlots`. The Control API never dispatches to a slot the sidecar has not reported.
- Rules. A turn directive is dispatched to a free slot, oldest first. Two turn directives with the same session key are never in flight together. An exclusive directive is dispatched only when no turn directive is in flight. While an exclusive directive is queued or in flight, no new turn directive is dispatched.
- A turn the Control API has timed out may still be running on the gateway when its slot is freed. The sidecar is what guarantees no overlap: it never starts an exclusive directive while any turn loop is executing, and it waits until that loop has finished or has aborted at its own deadline.
- A `run-turn` still uses the gateway main lane, so N stays at least two below the profile's `maxConcurrent`.

### 4.4 Authority and identity

- A specialist holds its own tools. They are not a subset of `main`'s. `main` keeps routing and person-scoped lookups.
- An in-conversation hand-off carries the person's per-turn grant. The governed servers enforce it. A card, cron or hub-started run has no person and acts as the seat.
- Rule per system, to be confirmed by SS50:

| System | With a person on the turn | Without a person |
|---|---|---|
| Mail and calendar | That person's own mailbox and calendar, plus shared mailboxes the tenant policy lists for their group | The mailboxes the tenant policy lists for that seat |
| Files | What that person can open | Open sites, or the seat's folders |
| CRM and Books | Allowed when the person's group may use that function. Writes follow the seat's tier policy | The seat's tier policy |

- Each server change ships first in report mode: it logs what it would refuse for a week before it refuses.

### 4.5 Isolation between people

- The chart renders `session.dmScope` from a new value. Card SS40 adds the value with today's behaviour as its default. Card SS41 asks Casey whether per-person sessions become the default. Card SS43 flips the default after a yes, with `main` set in fleet values for any gateway that keeps shared direct messages. A fleet value always wins.
- Before a spoke serves many people across functions, the session-tool and memory isolation gate must pass on that spoke. Open memory stays for a single-team spoke (SS-D4). This plan tracks the gate. It does not rebuild it.

### 4.6 Catalog and roster

- A specialist ships as a function bundle: template, skills, scheduled workflows, board template, tests, a lane contract (owns, does not own, hand-off rule, tool posture) and a conformance record per seat (PRD 14.5).
- Templates move into department packs. A spoke's catalog holds the templates of the packs it composes. The limit of 12 per catalog stays.
- A spoke runs `main` plus about eight seats. `SPECIALISTS.md` carries one line per seat. The full text is read on demand.
- Integrations are tools on the seats that own the work. The one exception is a mail-reader seat for mail from outside the tenant: read tools only, no sessions tools, and it returns an extract.
- Each template names the model lane for its conversation work and for each cron.

### 4.7 Capacity

- A load-test harness drives synthetic people and hand-offs at a Brightwire-owned gateway and records queue wait, failures and memory.
- A larger profile is added with the numbers the harness supports.
- The sidecar reports lane and queue numbers. Pulse shows them per spoke.

## 5. Work breakdown

Route says who does the work. "runner" is a hub coding runner on a card in dispatch format. "workstation" is a job on the hub admin's workstation under the hub policy's delegation routes, used where the runner cannot fetch the pinned OpenClaw package or cannot edit the path. Prove one runner before running several: SS10 is the first runner on this board, and no other coding card is dispatched until it has passed review.

| # | Unit | Owner (persona / runner / human) | Depends on | Definition of done (machine-checkable where possible) | Spoke check (spoke, test message, expected result) | Estimate |
|---|---|---|---|---|---|---|
| SS00 | This plan, PRD section 15, the PRD 14 D1 record, the ADR-009 amendment | hub-admin assistant; Casey's policy merges | none | Pull request merged | none: documents | USD 0 |
| SS01 | Critic pass on SS00 by a second model family | `reviewer` (sub-agent card) | SS00 open | `## REVIEW` on the card with findings by section; plan v0.2 if any finding is accepted | none: documents | USD 4 |
| SS10 | A directive the hub times out still completes | runner | SS00 | Card 5.1 | none: hub service. Hub check in 5.1 | USD 8 |
| SS11 | The hub timeout covers the turn's own budget | runner | SS10 merged | Card 5.2 | none: hub service | USD 6 |
| SS12 | A card cannot have two sub-agent runs at once | runner | SS11 merged | Card 5.3 | none: hub service | USD 6 |
| SS13 | Pin the Control API image with SS10 to SS12 on the hub | `diego-deployment`; hub admin merges | SS12 merged | Hub Control API runs the new image. A `run-subagent` directive forced to time out on the hub posts `## REPORT` with state timed-out | Hub only | USD 2 |
| SS20 | Control API turn lanes, default off | runner | SS13 | Card 5.4 | none until SS23 | USD 30 |
| SS21 | Sidecar turn loops, default off | runner | SS10 passed review | Card 5.5 | none until SS23 | USD 15 |
| SS22 | Spoke chart value `sidecar.turnSlots` and hub chart value `controlApi.directives.turnSlots` | runner | SS20, SS21, SS40 merged | Both charts render the values into the env the code reads. Defaults render nothing new. Chart tests cover 0 and 2 | none | USD 10 |
| SS23 | Turn slots 2 on the hub gateway | `diego-deployment`; hub admin merges | SS22 pinned | Two `hub_conversation` turns to two hub personas overlap in the audit log. A `restart` requested during them waits for both, and no new turn starts ahead of it. A `restart` requested after the Control API has timed a running turn out still waits for that turn | Hub only | USD 2 |
| SS24 | Turn slots on spokes, in roster order | `diego-deployment`; hub admin merges | SS23 soaked 48 h | Per spoke: two card turns overlap; a restart waits. Canary window rules of ADR-016 | Canary spoke: two `runner: subagent` cards dispatched together both report | USD 4 |
| SS25 | Glossary and guide text for lanes | runner | SS23 | `docs/glossary.md` and `docs/operations/fleet-operations-guide.md` describe three lanes | none | USD 3 |
| SS30 | Spike: mechanism for request sessions on the pinned build | workstation (hard coding row; the patch needs the pinned package) | SS00 | `docs/status/ss30-request-sessions.md` answers Q5 with a runnable proof for a fresh session key, full persona files, own tools and the person's grant; names route A or route B; lists the tests that route's card must carry | none | subscription |
| SS31a | Route A: request sessions and the per-seat cap in the gateway image, flag off. Built only if SS30 names route A | workstation | SS30 named route A | Patch tests pass against the pinned package: fresh key per hand-off, same key for a correction, cap wait inside the deadline, restart, failure notice, grant on the request session. With the flag off the built image behaves as today | none until SS34 | subscription |
| SS31b | Route B: request turns through a sidecar loopback tool, flag off. Built only if SS30 names route B | runner, with a workstation proof against the pinned package | SS30 named route B | The tool starts the seat's turn in the request key through the gateway `agent` call. It has a per-seat queue and cap, the same key for a correction, the person's grant on the request session, delivery of the result through the durable relay to the original thread, archiving of settled sessions, and an idempotency key that survives a sidecar restart. Each has a test. With the flag off nothing changes | none until SS34 | USD 40 |
| SS32 | Chart values `gateway.requestSessions.enabled` and `maxPerAgent` | runner | SS31a or SS31b merged | Values render the env the patch reads. Default off | none | USD 6 |
| SS33 | One delegation skill; `runtime-specialists` and `SPECIALISTS.md` wording | runner drafts; a person merges (skills) | SS30 | One skill states when `main` answers, hands off, cuts a card or schedules. The packet is the PRD 14.4 packet. The three old texts point at it. Pack validator green | none | USD 12 |
| SS34 | Acceptance on a Brightwire-owned gateway | hub-admin assistant with `diego-deployment` | SS31a or SS31b, SS32 and SS33 pinned | Five simultaneous requests to one seat each finish in about the time of one, each in its own transcript; a sixth waits and is answered; a restart mid-run still ends in an answer or a failure notice | Brightwire spoke: five people's test asks to the website seat | USD 10 |
| SS35 | Roll request sessions to the canary, then the roster | `diego-deployment`; hub admin merges; customer told first | SS34 | Per spoke: the SS34 check with three requests. Seven days without a failure notice caused by the change | Canary spoke, canary window | USD 6 |
| SS40 | Chart value for the DM session scope, default unchanged | runner | SS10 passed review | Card 5.6 | none: the default renders what the chart renders today | USD 8 |
| SS41 | Decision: make per-person DM sessions the chart default | Casey (Human Review) | none | Answer on the card, naming any gateway that keeps shared direct messages | none | USD 0 |
| SS43 | Flip the chart default to per-person DM sessions | runner; hub admin merges | SS40 merged; SS41 answered yes; fleet values carry `gateway.session.dmScope: main` for each gateway SS41 names | The default renders `per-channel-peer`; chart tests updated; the fleet change for the named gateways merged first | That spoke: two people DM `main`; each sees only their own context | USD 6 |
| SS42 | Track the isolation gate to a pass or a written no | owner of the isolation work | none | The gate's open boundaries are closed or accepted in writing; the two flags are on for each spoke that serves many people across functions | That spoke: one person asks `main` for another person's DM content; refused | tracked elsewhere |
| SS50 | Design record: person and group rules per system | runner (docs only) | SS00 | `docs/status/ss50-identity-rules.md` answers Q6 and confirms or corrects the table in 4.4, with the report-mode plan | none | USD 6 |
| SS51 | Runner path grant for the Outlook, CRM, governed-gateway and plugin paths | hub admin (fleet policy) | SS50 | Fleet `runners.repoPolicies` lists the paths; hub synced | none | USD 2 |
| SS52 to SS56 | Per-person enforcement: Outlook, Gmail, Drive, CRM, Books. One card each, report mode first | runner | SS51 | Each server refuses a call outside the rule, logs in report mode for 7 days first, and has tests for person, no person, wrong person | The canary spoke: a person asks for another person's mailbox; refused in plain words | USD 60 |
| SS60 | Email channel decision record: inbound mail goes to the reader seat | runner (docs) | SS00 | `docs/prd/spoke-email-channel.md` names the reader seat as the target of an inbound email turn | none | USD 3 |
| SS61 | `mail-reader` template and skill | runner drafts; a person merges | SS33 | Template with read tools only and a fixed extract shape; validator green | A spoke with mail: "summarize the last message from <sender>"; answer comes from the extract | USD 12 |
| SS62 | Inbound email turn runs the reader first, and `email-turn` joins the turn lane | runner | SS61, SS20, SS21, email channel base | The sidecar has an `email-turn` handler that runs the reader, then `main` receives the extract and never the raw body. In the same change `email-turn` is added to the Control API turn types and to the sidecar turn manifest, with a test on each side | Email channel spoke: forward a message; reply-all arrives | USD 15 |
| SS70 | Catalog: bundle standard, templates in department packs, model lane per role and cron, one-line routing table | runner drafts; a person merges | SS33 | Answers Q7. Validator refuses a template without a lane contract. A composed pack exposes its department templates. `SPECIALISTS.md` holds 12 seats under the limit | A spoke that composes one department pack lists that pack's templates | USD 40 |
| SS80 | Load-test harness and baseline | workstation | SS23 | `docs/status/ss80-load-baseline.md` with queue wait, failures and memory at 10, 20 and 40 synthetic people on `standard` | Brightwire-owned gateway only | subscription |
| SS81 | Larger runtime profile | runner | SS80 | A new profile with numbers from SS80; schema and chart tests | A spoke that selects it holds the SS80 load within the targets SS80 records | USD 8 |
| SS82 | Lane and queue numbers in telemetry and Pulse | runner | SS21 | Telemetry carries lane active and queued counts; Pulse shows them per spoke | Any spoke: the page shows the numbers during a turn | USD 30 |
| SS83 | Model lane guidance for multi-user spokes | `miguel-model-ops` | SS80 | A note that says which lane `main` and each role use when one subscription account cannot carry the load | none | USD 4 |

Cards for phases 3 and later are written from this table at each phase boundary. The bodies below are the cards that can be dispatched now.

### 5.1 Card SS10: a directive the hub times out still completes

Files: `services/control-api/src/directives.js` (the sweep), `services/control-api/src/card-dispatch.js` (`reportSubagentDirective`), `services/control-api/src/conversations.js` only if a timed-out conversation turn posts nothing. Callers of the completion hook: `conversations.onDirectiveComplete`, `reportSubagentDirective` and `specialistDirectiveFollowup`, wired in `services/control-api/src/server.js`. The existing Control API tests prove they still work.

Rollback: revert. No flag, because the change only adds a report where there was silence.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
A directive the hub times out still completes.

Class: b
Playbook: bug-fix

Source: brightwire-ai/axle:docs/plan/specialist-scaling-plan.md
Source: brightwire-ai/axle:services/control-api/src/directives.js

## GOAL
When the Control API sweep marks a serial-lane directive timed-out, the completion hook that runs after a posted result also runs for it. Today the sweep only updates the row and writes an audit event, so a run-subagent card gets no REPORT and a conversation thread gets no line.

The change, and nothing else:
1. In the sweep in services/control-api/src/directives.js, after a serial-lane row is marked timed-out, load the row the way get() returns it and call this.onComplete the way result() does: inside a try, a hook failure is logged and the sweep goes on. Model-auth rows keep their own path and are not passed to the hook.
2. In reportSubagentDirective in services/control-api/src/card-dispatch.js, a directive whose own status is timed-out reports state timed-out. Today only result.status is read.
3. Read conversations.onDirectiveComplete. If a timed-out conversation run-turn or chat-turn already posts a line in the thread, change nothing there. If it posts nothing, post one plain line that the turn did not finish in time.
4. A result that arrives after the timeout is still refused with 409, as today.

The first commit adds the failing test. Edit those files right away. Do not change lanes, timeouts, retries or the sidecar.

REPORT: hub-card-report.v1

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- services/control-api/src/directives.js
- services/control-api/src/card-dispatch.js
- services/control-api/src/conversations.js
- services/control-api/test/**

## VERIFY
- cd services/control-api && npm ci && npm test

## BUDGET
budget_usd: 8
timeout_seconds: 2400
runner: coding
tier: budget

## ACCEPTANCE
- cd services/control-api && npm test fails after the first commit, on a test that sweeps a dispatched run-subagent directive past its timeout and expects the completion hook to be called once with status timed-out. It passes after the fix.
- A timed-out run-subagent directive produces one REPORT with state timed-out.
- A timed-out model-auth directive does not reach the hook.
- A late result on the timed-out row is still 409.
- The diff stays inside the SCOPE files. No tenant slug in the diff.
- One draft pull request against main with green checks.
````

### 5.2 Card SS11: the hub timeout covers the turn's own budget

Files: `services/control-api/src/directives.js`, `services/control-api/src/config.js`. The sidecar gives a turn its `timeoutSeconds` plus a 30-second grace and polls every 10 seconds (`services/sidecar/src/handlers.js`, `services/sidecar/src/config.js`). The hub default is 900 seconds, so a turn that uses a budget above 870 seconds is marked timed-out before its result posts.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
The hub directive timeout covers the turn's own budget.

Class: b
Playbook: bug-fix

Source: brightwire-ai/axle:docs/plan/specialist-scaling-plan.md
Source: brightwire-ai/axle:services/sidecar/src/handlers.js

## GOAL
A dispatched serial-lane directive whose params carry timeoutSeconds is timed out by the sweep at the later of the configured default and timeoutSeconds plus a margin of 120 seconds. Today every serial-lane directive uses the one default, 900 seconds, while the sidecar lets a turn run for its timeoutSeconds plus 30 seconds grace. A turn that needs its whole budget is marked timed-out by the hub just before its result arrives, and the result is then refused with 409.

The change, and nothing else:
1. Add the constant DIRECTIVE_TURN_MARGIN_SECONDS = 120 beside the directive timeout in services/control-api/src/config.js or directives.js, whichever holds the default today.
2. In the sweep, a serial-lane row times out at dispatched_at plus max(default, params.timeoutSeconds + margin) when params.timeoutSeconds is a positive integer, and at the default otherwise. The model-auth lane is unchanged.
3. Tests: a row with timeoutSeconds 900 is not timed out at 905 seconds and is timed out at 1021 seconds. A row with timeoutSeconds 300 still times out at the default. A row with no timeoutSeconds is unchanged.

The first commit adds the failing test. Do not change the sidecar, the lanes or any other limit.

REPORT: hub-card-report.v1

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- services/control-api/src/directives.js
- services/control-api/src/config.js
- services/control-api/test/**

## VERIFY
- cd services/control-api && npm ci && npm test

## BUDGET
budget_usd: 6
timeout_seconds: 1800
runner: coding
tier: budget

## ACCEPTANCE
- cd services/control-api && npm test fails after the first commit, on the 905-second case, and passes after the fix.
- The model-auth timeout is unchanged.
- The diff stays inside the SCOPE files. No tenant slug in the diff.
- One draft pull request against main with green checks.
````

### 5.3 Card SS12: a card cannot have two sub-agent runs at once

Files: `services/control-api/src/runners.js` (`startSubagent`). A coding card has an atomic lease per tenant, card and branch. A sub-agent card has none, so two dispatches of one card start two turns of the same seat.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
A card cannot have two sub-agent runs at once.

Class: b
Playbook: bug-fix

Source: brightwire-ai/axle:docs/plan/specialist-scaling-plan.md
Source: brightwire-ai/axle:services/control-api/src/runners.js

## GOAL
startSubagent refuses a dispatch when a run-subagent directive for the same tenant and card is queued or dispatched. Today it creates a second directive, and the seat runs the same card twice.

The change, and nothing else:
1. Make the check and the insert one atomic step in the database, so two dispatches that arrive together cannot both pass. Use one of: a partial unique index on the directives table over the tenant and the card id in params, for rows of type run-subagent whose status is queued or dispatched; or a transaction that takes an advisory lock on tenant and card before it checks and inserts. Say in the pull request which one you chose and why.
2. When a live run exists, answer 409 with the text "a sub-agent run for this card is already queued or running" and the existing directive id. No directive is created and no REPORT is posted. No model key is left behind: do the cheap check before the key is minted, and if the insert loses the race after a key was minted, revoke the key the way the existing error path does.
3. Tests: a second dispatch while the first is queued is 409. A second dispatch while the first is dispatched is 409. A dispatch after the first is done, failed or timed-out is accepted. A dispatch of a different card is accepted. Two dispatches of one card started at the same time: exactly one is accepted, the other is 409, and one directive row exists.

The first commit adds the failing test. Do not change coding runners, the coding lease, or the card parser.

REPORT: hub-card-report.v1

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- services/control-api/src/runners.js
- services/control-api/src/directives.js
- services/control-api/src/schema.sql
- services/control-api/test/**

## VERIFY
- cd services/control-api && npm ci && npm test

## BUDGET
budget_usd: 6
timeout_seconds: 1800
runner: coding
tier: budget

## ACCEPTANCE
- cd services/control-api && npm test fails after the first commit, on the queued case, and passes after the fix.
- The concurrent case passes: two dispatches of one card at the same time leave one directive row.
- No model key is left behind for a refused dispatch.
- The diff stays inside the SCOPE files. No tenant slug in the diff.
- One draft pull request against main with green checks.
````

### 5.4 Card SS20: Control API turn lanes, default off

Flag: the tenant's turn-slot count, 0 when absent. Files: `services/control-api/src/modelauth.js` (`laneOf` and the lane constants live there today), `directives.js`, `config.js`, `schema.sql`, `telemetry.js`, and tests. Depends on SS13 so the phase 1 changes are in the file first. Rollback: no tenant listed. Soak: none, because nothing is enabled by this card.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
Control API turn lanes for agent turns, default off.

Class: b
Playbook: feature

Source: brightwire-ai/axle:docs/plan/specialist-scaling-plan.md
Source: brightwire-ai/axle:services/control-api/src/directives.js

## GOAL
A tenant that is given turn slots runs its agent-turn directives in parallel, apart from maintenance directives. A tenant with no slots behaves exactly as today.

## DATA SHAPE
- Lanes: serial, model-auth, turn.
- Turn types: run-turn, run-subagent, chat-turn, verify-turn. email-turn is not a turn type in this card and stays on the serial lane.
- Exclusive types: restart, reload-config, apply-overlay-patch, rotate-tokens, pause, resume, archive-personas, reconcile-specialists.
- Table directives: a new nullable integer column slot, set at dispatch for lane turn, 0-based.
- Annotations per slot: axle.dev/turn-directive-N for the directive and axle.dev/turn-directive-N-result for the result, where N is the slot number.
- Config: DIRECTIVE_TURN_SLOTS, a JSON object from tenant to a whole number from 0 to 8. Absent or 0 means no turn lane for that tenant.
- Telemetry: the sidecar reports turnSlots, a whole number. Missing means 0.
- Usable slots for a tenant: the smaller of the configured number and the last reported turnSlots.
- Session key of a turn directive: params.sessionKey when it is a string, else the directive id.

## RULES
1. A turn-type directive of a tenant with usable slots gets lane turn. Every other directive keeps the lane it has today.
2. A turn directive is dispatched to the lowest free slot, oldest first, and its slot is stored.
3. Two turn directives with the same session key are never dispatched together. The later one waits.
4. An exclusive directive is dispatched only when no turn directive of that tenant is dispatched.
5. While an exclusive directive of that tenant is queued or dispatched, no new turn directive is dispatched.
6. Timeout, the completion hook, cancel and the late-result 409 work per slot as they do for the serial lane. Completing or timing out a turn directive frees its slot and dispatches the next eligible directive of every lane.
7. With no usable slots, the rendered behaviour and every existing test are unchanged.
8. The Control API cannot know whether a turn it timed out has stopped on the gateway. It frees the slot as rule 6 says and adds no wait of its own. The sidecar keeps an exclusive directive from starting over a turn that is still running (card SS21).

laneOf and the lane constants live in services/control-api/src/modelauth.js today. Edit the files right away. Do not change the sidecar or any chart in this card.

REPORT: hub-card-report.v1

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- services/control-api/src/modelauth.js
- services/control-api/src/directives.js
- services/control-api/src/config.js
- services/control-api/src/schema.sql
- services/control-api/src/telemetry.js
- services/control-api/test/**

## VERIFY
- cd services/control-api && npm ci && npm test

## BUDGET
budget_usd: 30
runner: coding
tier: budget

## ACCEPTANCE
- With DIRECTIVE_TURN_SLOTS unset, the existing directive tests pass unchanged.
- With 2 slots configured and reported: two run-turn directives with different session keys are dispatched together on slots 0 and 1; a third waits.
- Two run-turn directives with the same session key are dispatched one after the other.
- A restart requested while two turns are dispatched is dispatched only after both complete, and a turn created after the restart waits for it.
- With 2 configured and 0 reported, turn types stay on the serial lane.
- An email-turn directive of a tenant with slots stays on the serial lane.
- A timed-out turn directive frees its slot and reaches the completion hook.
- No tenant slug in the diff. One draft pull request against main with green checks.
````

### 5.5 Card SS21: sidecar turn loops, default off

Flag: `AXLE_TURN_SLOTS`, default 0. Files: `services/sidecar/src/config.js`, `main.js`, `directives.js`, and tests. The model-auth lane is the pattern: a second `DirectiveLoop` over its own annotation pair (`services/sidecar/src/modelauth.js`). Rollback: the env unset.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
Sidecar turn loops for agent-turn directives, default off.

Class: b
Playbook: feature

Source: brightwire-ai/axle:docs/plan/specialist-scaling-plan.md
Source: brightwire-ai/axle:services/sidecar/src/modelauth.js

## GOAL
With AXLE_TURN_SLOTS set to a number from 1 to 8, the sidecar runs that many extra directive loops, one per turn slot, beside the serial loop and the model-auth loop. With it unset or 0 nothing changes.

## DATA SHAPE
- Env AXLE_TURN_SLOTS: a whole number from 0 to 8, default 0. Any other value is a startup error that names the variable.
- Slot N polls annotation axle.dev/turn-directive-N and writes its result to axle.dev/turn-directive-N-result. Its last result is kept under ConfigMap data key last-turn-result-N.
- A turn loop accepts only these types: run-turn, run-subagent, chat-turn, verify-turn. Any other type on a turn annotation is rejected, as an unknown type is today.
- Exclusive types on the serial loop: restart, reload-config, apply-overlay-patch, rotate-tokens, pause, resume, archive-personas, reconcile-specialists.
- Telemetry body: turnSlots, the number of turn loops running.
- The loop's lane name in logs and in /status is turn-N.

## RULES
1. Build the turn loops the way createModelAuthLane builds the model-auth loop: the same DirectiveLoop class, the same handlers object the serial loop uses, a manifest limited to the four turn types.
2. The serial loop keeps its full manifest, so a Control API that does not use turn slots works as today.
3. Each loop keeps its own handled set, current directive and history. /status lists every loop.
4. The serial loop never starts an exclusive directive while any turn loop is executing. This holds even when the Control API has already timed that turn's directive out and freed its slot. The serial loop waits until the turn loop has finished or has aborted at its own deadline, then runs the exclusive directive. The idle gate counts a turn in any loop as activity.

Edit the files right away. Do not change the Control API or any chart in this card.

REPORT: hub-card-report.v1

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- services/sidecar/src/config.js
- services/sidecar/src/main.js
- services/sidecar/src/directives.js
- services/sidecar/src/handlers.js
- services/sidecar/test/**

## VERIFY
- cd services/sidecar && npm ci && npm test

## BUDGET
budget_usd: 15
runner: coding
tier: budget

## ACCEPTANCE
- With AXLE_TURN_SLOTS unset, the existing sidecar tests pass unchanged and no extra annotation is read.
- With AXLE_TURN_SLOTS=2, two run-turn directives on slots 0 and 1 execute at the same time and each writes its own result annotation.
- A restart directive on the serial annotation waits while a turn loop is executing.
- The timeout race: a run-turn is still executing on slot 0 after the Control API has timed its directive out, and a restart arrives on the serial annotation. The restart does not start until the turn loop has finished or aborted at its own deadline. The turn's late result is posted once, and a 409 answer to it is treated as expected.
- A reload-config directive written to a turn annotation is rejected.
- Telemetry carries turnSlots 2.
- No tenant slug in the diff. One draft pull request against main with green checks.
````

### 5.6 Card SS40: a chart value for the DM session scope, default unchanged

Files: `charts/axle-spoke/values.yaml`, `values.schema.json`, `templates/configmaps.yaml`, and a chart test. `gateway.baseConfigOverrides` is merged last and still wins, so the two spokes that set `session.dmScope` there are unchanged. This card changes no behaviour: the value is empty by default and an empty value renders nothing. Card SS41 asks Casey whether per-person sessions become the default, and card SS43 flips the default after a yes. Rollback: revert.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
Spoke chart: a value for the direct-message session scope, default unchanged.

Class: b
Playbook: feature

Source: brightwire-ai/axle:docs/plan/specialist-scaling-plan.md
Source: brightwire-ai/axle:charts/axle-spoke/templates/configmaps.yaml

## GOAL
The spoke chart can render session.dmScope into the OpenClaw configuration from a chart value. The value is empty by default, and an empty value renders nothing, so every existing render stays byte-identical. Today a fleet can set the scope only through gateway.baseConfigOverrides. A later card changes the default after the hub admin's decision.

## DATA SHAPE
- New value gateway.session.dmScope, a string: empty, or one of main, per-peer, per-channel-peer, per-account-channel-peer. Default empty.
- Empty renders no session.dmScope key. Any other value is rendered as session.dmScope beside the existing session.reset and session.maintenance keys.
- gateway.baseConfigOverrides is merged after it, as today, so a fleet override of session.dmScope still wins.

The change, and nothing else:
1. Add the value with a comment that says what each choice does, that empty leaves OpenClaw's own default (one shared direct-message session per agent), and that per-channel-peer gives each person a session of their own.
2. Add it to values.schema.json as an enum that also allows the empty string.
3. Render it in templates/configmaps.yaml in the session block, only when it is not empty.
4. Add a chart test: the default renders no session.dmScope key; per-channel-peer renders per-channel-peer; a baseConfigOverrides session.dmScope wins over the value; an unknown value fails the render.

Edit the files right away. Do not change any profile, any other session key, or the hub chart.

REPORT: hub-card-report.v1

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- charts/axle-spoke/values.yaml
- charts/axle-spoke/values.schema.json
- charts/axle-spoke/templates/configmaps.yaml
- charts/axle-spoke/tests/**
- charts/axle-spoke/README.md

## VERIFY
- The chart test suite passes in CI.

## BUDGET
budget_usd: 8
timeout_seconds: 2400
runner: coding
tier: budget

## ACCEPTANCE
- The new chart test passes and the existing chart tests pass.
- With default values the rendered openclaw.json is byte-identical to today's render.
- No tenant slug in the diff. One draft pull request against main with green checks.
````

## 6. Verification and acceptance

- Phase 1: on the hub, a `run-subagent` directive forced past its timeout posts one `## REPORT` with state timed-out; a second dispatch of a running sub-agent card is 409.
- Phase 2: on the hub, two `hub_conversation` turns to two personas overlap in the audit log; a restart waits for both.
- Phase 3: on a Brightwire-owned gateway, five simultaneous requests to one seat each finish in about the time of one, each in its own transcript; a sixth waits and is answered; a restart mid-run ends in an answer or a failure notice.
- Phase 4: two people direct-message `main` on a spoke whose scope is `per-channel-peer`; neither sees the other's context.
- Phase 5: a person asks for another person's mailbox on the canary spoke and is refused in plain words; the report-mode log for the week before shows what would have been refused.
- Rollout order for anything a spoke runs: the hub gateway where the change applies to it, then the Brightwire spoke, then the roster of ADR-016 with the canary first, in its window, with the customer told first. Azure deployments follow through their own hub admins.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development: runner cards | USD 430, or USD 470 with route B | Sum of the Estimate column, with phases 5 and 7 as listed. SS31b (USD 40) is built only if SS30 names route B | 1.5 x: USD 645, or USD 705 with route B |
| Development: workstation jobs | subscription time, no metered spend | SS30, SS31a if route A, SS80 | none |
| Human time | about 4 hours | Core-path merges, SS41, canary notices | none |
| Run cost | USD 0 per month new | No new service. Turn slots and request sessions raise the peak rate of model spend, not the total per task. A larger profile raises gateway memory where selected | spoke budgets, warn only |
| Cost avoided | not estimated | Fewer repeated asks after silent timeouts; cheaper model lanes per role (SS70, SS83) | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| The request-session patch deepens the fork of OpenClaw | medium / medium | Flag off by default; tests against the pinned package; SS30 records the upstream `sessions_create` route for the next upgrade |
| Parallel sessions raise peak spend and rate-limit pressure | medium / medium | Per-seat cap 2, turn slots 2, budgets warn; SS83 |
| A restart overlaps a turn after the lane split | low / high | Exclusive rule with tests in SS20 and SS21; default 0 slots; hub first |
| Request sessions pile up | medium / low | Archive after 7 days (4.1); SS31 test |
| Two sessions of one seat write memory at once | medium / low | Request sessions write through the memory tools only (4.1); SS33 doctrine |
| Stricter mail access breaks a flow people rely on | medium / medium | Report mode for 7 days per server; tenant policy lists shared mailboxes |
| A gateway moves to per-person DM sessions unnoticed | low / low | SS40 changes no default. The default flips only in SS43, after Casey's answer on SS41 and after fleet values carry `main` for the gateways he names |
| A restart overlaps a turn the Control API already timed out | low / high | The sidecar holds the exclusive directive until the turn loop ends (SS21 rule 4 and its timeout-race test); SS23 repeats the check on the hub |
| Hub runner failures slow the plan | medium / low | Small cards; one resubmit; workstation route under the hub policy |

Open questions for a human:

- SS-Q1: Brightwire runs 12 chat-facing agents. Converge it to one front door, or keep it as the exception? Not decided, and outside this plan.
- SS-Q2 (card SS41): should per-person DM sessions become the chart default, and which gateways keep shared direct messages?
- SS-Q3: who may read whose mailbox on each customer spoke (assistants, shared mailboxes)? Asked per customer when SS52 reaches report mode.
- SS-Q4: when to plan the OpenClaw upgrade. The weekly version routine is disabled in the hub policy.

## 9. Sources

- `ADR-009`: gateway agent shape, amended 2026-12-04.
- `ADR-016`: Tenant C is the canary; canary windows.
- `brightwire-ai/axle:docs/prd/gateway-templates-prd.md`: sections 14 and 15.
- `brightwire-ai/axle:docs/plan/runtime-specialists-plan.md`: registry seats.
- `brightwire-ai/axle:docs/prd/agent-runner-work-topology-prd.md`: per-tenant concurrency cap, runner ledger.
- `brightwire-ai/axle:docs/prd/spoke-email-channel.md`: inbound email turn.
- `brightwire-ai/axle:docs/prd/mempalace-memory-prd.md`: open and scoped memory.
- `brightwire-ai/axle:services/control-api/src/directives.js`, `modelauth.js`, `runners.js`, `card-dispatch.js`, `conversations.js`, `server.js`, `email-turn.js`.
- `brightwire-ai/axle:services/sidecar/src/directives.js`, `main.js`, `handlers.js`, `modelauth.js`, `specialists.js`, `templates.js`.
- `brightwire-ai/axle:charts/axle-spoke/values.yaml`, `templates/configmaps.yaml`.
- `brightwire-ai/axle:services/gateway-image/patches/async-session-reply/README.md`, `patches/enabled.txt`.
- `brightwire-ai/axle:tools/isolation/README.md`.
- `your-org/packs-repo:spoke-base/skills/runtime-specialists/SKILL.md`, `delegation-tiers/SKILL.md`, `subagent-lifecycle/SKILL.md`.
- `your-org/fleet-repo:hub/values.yaml`, `roster.yaml`, `policies/hub-admin.yaml`.
- `brightwire-ai/axle:docs/plan/pstack-practices-plan.md`: card brief rules.

## Implementation status

- 2026-12-04: plan drafted after P0 research. Decisions SS-D1 to SS-D4 by Casey the same day.
- 2026-12-04: v0.1 merged in an earlier axle PR. Board "Specialist scaling" created. SS10 dispatched to the hub runner.
- 2026-12-04: critic pass SS01 (reviewer seat) requested changes. v0.2 accepts all six findings (section 3.3).
- 2026-12-26: SS10 merged on 2026-12-09. Its card block in section 5.1 is kept as it was dispatched and still reads `"status":"ready"`.
- 2026-12-26: the OpenClaw pin moved from 2026.9.5 to 2026.10.35 on 2026-12-10. Section 2 was read against 2026.9.5 and has not been read again against 2026.10.35.
- 2026-12-26: no commit on `main` names SS11, SS12 or SS13 as built.
