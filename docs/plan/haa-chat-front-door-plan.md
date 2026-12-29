# Hub Admin Assistant chat front door: implementation plan

<!--
Template: docs/templates/plan-template.md. A plan says how. The PRD says what and why.
Every factual claim carries a source. Nothing not built is described as live.
No secret values, hostnames, addresses, bucket or project names, digests, or tenant business content.
-->

| Field | Value |
|---|---|
| Status | v0.3, paused on 2026-12-04 after unit 2. Units 0, 1, 2, and 4c are done. Unit 3b is written and not merged. Units 1b, 3a, 4a, 4b, 5a, and 5 to 8 are not started. `assistantQueue.enabled` is false on every hub, and no door may be enabled until unit 3a exists. The PRD's section 10 has the decision, and Implementation status at the end of this plan has the state of each unit |
| Author | Cursor cloud agent, for Casey (v0.1, 2026-12-03). v0.2 revision by a Claude Code hub-admin session, for Casey. v0.3 revision by a second Claude Code hub-admin session, for Casey |
| Reviewer(s) | reviewer persona on `docs/**`. Casey answers section 10 of the PRD and merges |
| PRD | `docs/prd/haa-chat-front-door-prd.md` (v0.3) |
| Card | Hub Planka `1922119727618983177` (HAA-CHAT-PRD). Phase cards are opened after Casey accepts the PRD. This plan does not dispatch them |
| Date | 2026-12-03 |
| Cost estimate | dev: about USD 395, cap USD 590 · run: one small Chat pod per hub that installs the door, and an install by a person on each (section 7) |

## 1. Summary

The Hub Admin Assistant is reachable by a Mattermost mention on hubs that run the mention router, and by a terminal on the hub VM everywhere else. This plan makes the assistant queue run without the Mattermost router, adds a door-neutral turn on that queue, and builds one new door: Open WebUI on hub Pulse. Mattermost is not touched. Slack and the Teams intake are not built here.

The order is the smallest test first. One spike shows the Open WebUI assumptions on the pinned image. It runs beside phase 1 and gates the two Open WebUI units only, because the queue split, the create route, and the read and the reply are the same whichever door is built. After those come a queue-only check on a Teams hub, the hub Chat install, a pilot on Brightwire, files, and a second deployment. Every flag defaults off. Rollback of a door is that flag set false.

The PRD's section 10 recommendations are the decisions below. A different answer from Casey changes the phase that names it. Questions 14, 15, 18, 19, 20, and 22 change the most. Question 20 can replace units 0, 4a, and 4b with a chat page in hub Pulse, which this plan does not design.

## 2. Current state (verified)

Read on `main` at `7697c62c`. The PRD section 2 is the full table. The rows a phase will touch:

| Area | Today | Source |
|---|---|---|
| Queue row | `mention_queue.post_id` unique. Seven NOT NULL columns are Mattermost fields. Status `pending`, `waking`, `acked`, `handled`. Kinds `mention`, `routine`, `event`. Synthetic ids are `routine:<24 hex>` and `event:<24 hex>` | `services/control-api/src/schema.sql`; `mention-queue.js` `WORK_KINDS`; `assistant-scheduler.js` `routinePostId` |
| Queue config | `MentionQueueApi` takes `cfg.mentionRouter`. Disabled is 503. A provider other than `mattermost` is 409 before anything else. Rules come from `MENTION_ROUTER_RULES`, and a rule needs a `mention` username | `mention-queue.js` `assertCaller`; `mention-router.js` `parseMentionRouterConfig`, `parseMentionRules`; `server.js` |
| Edge flag | `MCP_AXLE_MENTION_QUEUE_ENABLED` is true only when `mentionRouter.enabled` is true and the provider is `mattermost` | `charts/axle-hub/templates/mcp-axle/edge.yaml` |
| Chart guard | `mentionRouter.enabled` fails the render on a provider other than `mattermost`. The chart has a values schema, so an unknown key fails an older chart | `charts/axle-hub/templates/_helpers.tpl`; `charts/axle-hub/values.schema.json` |
| Wire body | `payloadOf` emits `axle.mention.v1` (text, 8,000-character cap) or `axle.work.v1` (no text) | `mention-router.js` |
| Wait body | Ids only. List rows include text. The `postId` tool argument is capped at 32 characters | `mention-queue.js` `waitMention`, `publicRow`; `mention-queue-contract.js` |
| One reply | `beginReply` / `finishReply`. Second terminal write is 409 | `mention-queue.js` |
| End of the ladder | A row with every responder missed, failed, or expired has action `none` and stays pending until retention | `mention-responders.js` `nextResponderAction`; `mention-queue.js` `failHold`, `releaseExpired` |
| Sweep | The webhook retry sweep runs on the directives interval whether or not the router is enabled | `server.js`; `mention-router.js` `handle.sweep` |
| Health | Fresh for 90 seconds. Missing is not `down` | `mention-responders.js` `HEALTH_TTL_MS` |
| Human routes | A human principal is accepted per route. `POST /api/hub/chat` is the pattern for hub-admin with binding `hub`. The principal carries the token's client | `services/control-api/src/app.js`; `oidc.js` |
| Poller | One loop. It blocks on the harness for up to 900 seconds with no heartbeat. Ids go in the environment and text is removed from it. An unknown kind is treated as `mention` | `tools/axle-assistant/axle_assistant.py` |
| Responder instructions | The `mention-reply` skill, read at run time. It knows mentions, card events, and agent heartbeats | `docs/skills/hub-admin/mention-reply/SKILL.md` |
| MCP catalog | `services/mcp-axle/src/edge.js` and `allowed-tools.js` import `mention-queue-contract.js` from control-api | those files |
| Hub Pulse nav | Hub mode has no primary Chat item and lists every `serviceUrls` entry under More | `services/pulse/lib/nav.ts` |
| Open WebUI | Tenant module at v0.11.3, realm `client-{slug}`, API keys off. No function in the repo. A tool server is registered by an operator script with a short admin session inside the pod | `modules/open-webui/module.yaml`; `chart/templates/deployment.yaml`; `tools/rag/register-chat.py`; `docs/runbooks/chat-module.md` |
| Hub install pattern | Hub Planka is one bootstrap Application that renders the module chart in the `hub` namespace with its own values file | `fleet-template/bootstrap/hub-boards.yaml`; `fleet-template/bootstrap/values/hub-boards.yaml` |
| Objects | Control API's object client has get, put, stream put, delete, list, and head. No signed URL | `services/control-api/src/cloud/objects/objects.js` |
| Hub VM | An attended admin machine: one OS user, harness approvals off, customer credentials, no poller. The guest is Ubuntu | `docs/runbooks/hub-admin-vm.md` (not included in this repository) |
| Poller routes on the edge (v0.3) | The MCP edge passes `/mentions/wait`, `/mentions/heartbeat`, and `/mentions/release` through to control-api. There is no renew route, and the poller does not renew | `services/mcp-axle/src/server.js`; `tools/axle-assistant/axle_assistant.py` |
| Responder credentials (v0.3) | Two. The poller's token is a client-credentials grant for a responder client. The harness calls MCP through an interactive sign-in as the hub's dedicated assistant account | `tools/axle-assistant/guides/claude-code.md`, `codex.md`, `cursor.md` |
| Reaching control-api (v0.3) | One network policy for each caller. The policies beside the deployment have none for a pod in the `hub` namespace | `charts/axle-hub/templates/control-api/networkpolicy.yaml`. Other templates were not searched |
| Realm clients (v0.3) | The realm bootstrap gives a client its audience through a client audience mapper | `charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml` |
| Python tests (v0.3) | `make test-python` runs two suites, and neither is under `modules/` or `tools/axle-assistant`. The poller's tests run in the `axle-assistant` CI job. Module chart tests run in the `charts` job | `Makefile`; `.github/workflows/ci.yml` |
| Kit poller unit (v0.3) | The runtime-user install is part of the kit plan's unit AX10, behind the kit's spike S3 | `docs/plan/hub-admin-assistant-kit-plan.md` section 2 |
| Hub coding runner (v0.3) | The 16 most recent runs that hub admins dispatched, 2026-11-18 to 2026-12-03, failed or timed out. One opened a pull request before it timed out. Most record no spend | hub runner list, read through the hub's MCP on 2026-12-03 |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Can phases extend `mention_queue` without a second claim path? | A new table would fork ack, renew, and the 409 | Yes. Synthetic `post_id` values already exist and the reaction helper ignores them. A new kind keeps the row out of the root-post guard, which counts kind `mention` only | answered: `schema.sql`; `mattermostReactionPostId`; `guardRootPost` |
| Q2 | Who reads the text of a turn? | The wait has none, and the poller keeps text out of the environment on purpose | The harness, over MCP, after it holds the claim. The poller only exports ids | answered: `waitMention`; `axle_assistant.py` `mention_env` |
| Q3 | Will a Teams hub accept the new flag? | Tenant A and Tenant D cannot enable a flag the chart refuses | The guard names `mentionRouter` only. The new keys are a separate block, added to the values schema, and not added to that guard | answered: `_helpers.tpl`; `values.schema.json` |
| Q4 | Where does hub Chat authenticate, and what does control-api need from the token? | A tenant-realm Pipe cannot prove `hub-admins` | A hub-realm client whose token carries the door's own audience (PRD N13, changed in v0.3 from `control-api`), the `groups` claim, and the MFA claims the hub requires | answered for the verifier: `oidc.js`; `values.yaml` `hubRealm`. Spike S1 shows the token end to end |
| Q5 | What command may a runner card put in VERIFY? | Dispatch runs only `npm ci` and `npm test` | Cards below use that form. Reviewer checks sit in ACCEPTANCE | answered: `docs/skills/hub-admin/delegating-coding-work/SKILL.md` |
| Q6 | What does a dispatchable card need besides BRIEF, SCOPE, VERIFY, and BUDGET? | v0.1's cards had no STATE block | A `## STATE` block with `card-state.v1` and `"runner": "coding"`, and a `Source:` line in BRIEF. The `Class` and `Playbook` lines are a planned gate, not built on this commit, so the cards carry them inside BRIEF where both today's parser and that gate read them | answered: `delegating-coding-work/SKILL.md`; `docs/plan/pstack-practices-plan.md` section 4.3 |
| Q7 | Are every card's `owns` globs inside the hub runner's `runners.repoPolicies`? | A glob outside the policy is refused at dispatch | Not read: the policy is fleet values. Check each card before dispatch. A card the runner cannot take goes to the fallback the delegating skill names | open: check at dispatch |
| Q8 | Which merge class is each card? | The class decides who merges | Paths not listed in `policies/merge-classes.yaml` default to `b`. The live list is in the fleet repository and was not read. Cards say `Class: b`, and the dispatcher re-reads the class | open: check at dispatch. `fleet-template/policies/merge-classes.yaml` |
| Q9 | Is the hub coding runner completing runs? | Every code unit names it as the owner, and section 7 prices its spend | Not as of 2026-12-03 (section 2). Dispatch one small card first. If it fails, the units go to the fallback the delegating skill names, and section 7 is re-based on what that costs | open: check before unit 1 |
| Q10 | Does a card dispatch when its VERIFY has only prose lines? | Units 3b, 4a, 4b, and 5a change no Node package. An `npm test` line there runs a suite the change does not touch | The skill says a prose line is accepted and is not run. A VERIFY with no command line was not tried. If dispatch refuses it, those cards take back the control-api line and say in ACCEPTANCE that it proves nothing about the change | open: check at dispatch. `delegating-coding-work/SKILL.md` |

### 3.2 What was read

The PRD section 3.2 list. This plan adds:

- `brightwire-ai/axle:docs/skills/hub-admin/delegating-coding-work/SKILL.md` — card shape, STATE, VERIFY commands.
- `brightwire-ai/axle:docs/plan/pstack-practices-plan.md` section 4.3 — `Playbook` is `bug-fix`, `feature`, `refactor`, or `babysit`. Feature cards need a data shape.
- `brightwire-ai/axle:services/control-api/src/server.js`, `app.js` — how the queue API is built, where the sweep runs, how a human route is listed.
- `brightwire-ai/axle:tools/rag/register-chat.py` (through `docs/runbooks/chat-module.md`) — the precedent for registering something inside the Chat pod.
- `brightwire-ai/axle:fleet-template/policies/merge-classes.yaml` — unlisted paths are class `b`.
- `brightwire-ai/axle:docs/templates/plan-template.md` — this document's headings.

### 3.3 Findings that change the plan

Each is a change from plan v0.1.

- **Phase 1 is the queue split, not the envelope.** The queue cannot run on a Teams hub today, so nothing else matters until it can. This is the kit plan's unit AX4, built here once (PRD section 6.8).
- **A spike comes first.** v0.1 would have found out in its phase 3 whether a Pipe can present a verifiable token. Source and docs now say it can (PRD Q8). Spike S1 shows it on the pinned image before the two Open WebUI units.
- **Mattermost is not dual-written.** No Mattermost flag and no `webhookSchema` flag. A Mattermost row is read as an envelope when asked (PRD F4).
- **Responders get ids only.** A webhook responder on a door is POSTed `axle.work.v1` with kind `turn`. The harness reads the text over MCP. The poller does not put text in the environment (PRD F8).
- **A turn is its own kind.** Kind `turn`, id `turn:<24 hex>`. As kind `mention` it would trip the root-post guard and its text would show in `mention_queue_list` (PRD F1).
- **The reply for Open WebUI is stored and collected.** The Pipe reads one turn with a turn-scoped handle, because the person's token lives 300 seconds (PRD F18).
- **The Pipe sends the conversation.** The responder gets the earlier messages with the turn (PRD F19).
- **A turn always ends.** An unanswered turn gets a system notice (PRD F20). Availability has three states, and the poller heartbeats during a run (PRD F16).
- **The responder kit is part of the work.** The skill, the guides, and the poller's kind handling change in phase 3 (PRD F21).
- **The hub install is its own Application.** It follows hub Planka, and the Pipe is registered by an operator script (PRD section 6.7).
- **Unattended runs get a runtime user.** The pilot and every later deployment install the poller under an OS user without admin credentials (PRD N11).
- **Files are a phase with a Terraform dependency.** The object client cannot mint a link, so bytes go through control-api and the MCP edge (PRD F13, section 6.6).
- **Slack and Teams leave the plan.** No hub uses Slack. The Teams intake is the kit plan's unit AX5 (PRD X10).

Each of these is a change from plan v0.2 (PRD section 13.1).

- **Phases 1 to 3 start at acceptance.** They no longer wait for the spike. The spike gates units 4a and 4b only.
- **The spike has six checks.** It adds that one message is one call to the Pipe, and that the token still verifies after a reused session and after a refresh.
- **A queue-only check on a Teams hub follows unit 1.** Phase 1b. It needs no door.
- **The door's token has its own audience, and the handle is specified.** PRD N13 and N14, in unit 2.
- **The poller renews the claim.** The edge gets a renew route in unit 3a, and the poller calls it in unit 3b (PRD F10).
- **The wait names the kind.** A poller from before this work is never given a turn (PRD F21).
- **The Pipe answers task calls itself, and the hub profile switches them off.** PRD F22. The Pipe reads a file by its id (PRD F13).
- **Unit 4a owns the network rule and the Chat client's audience.** v0.2 gave it neither file.
- **Unit 5a is a slice of the kit's unit AX10** and is priced as one. It installs one harness, and a person makes two sign-ins as the runtime user.
- **Four cards no longer run control-api's tests** for changes that do not touch control-api (Q10).

### 3.4 Exit

`plan_ok` for phases 1 to 3, pending Casey's answers in the PRD section 10. Units 4a and 4b also wait on spike S1. Do not dispatch a phase card before those answers, or before Q9 is settled.

## 4. Target design

Planned. The PRD sections 6.2 to 6.6 are the contract: the envelope, the reply classes and delivery, the capability matrix, identity, and files.

```mermaid
sequenceDiagram
  participant Pipe as Open WebUI Pipe
  participant API as control-api
  participant Poll as axle-assistant (runtime user)
  participant Harness as Harness
  Pipe->>API: POST turn (text, conversation, person's token)
  API->>API: verify hub-admin, door audience and client, rate, daily cap, availability
  API-->>Pipe: turnId, handle, state (queued or busy)
  Poll->>API: GET /mentions/wait, kinds include turn
  API-->>Poll: ids only (kind turn, turnId, door)
  Poll->>Harness: exec, ids in the environment
  Harness->>API: mention_queue_ack, then assistant_turn_get
  API-->>Harness: envelope (text, conversation, attachment list)
  Poll->>API: heartbeat and renew while the harness runs
  Harness->>API: assistant_reply (terminal)
  API->>API: store the reply on the row
  Pipe->>API: GET turn by handle
  API-->>Pipe: status line, then the reply
```

Mattermost is unchanged: the hook, `axle.mention.v1`, the eyes reaction, and `mattermost_reply`. `assistant_turn_get` on a claimed Mattermost row returns the same envelope, built from the row.

Each door is a rule of its own with its own responder list. A webhook responder on a door is POSTed the ids-only body and answers with `assistant_reply`. It is listed there only after its routine handles kind `turn`.

Data shape for every feature card is the envelope in the PRD section 6.2 plus the reply classes in section 6.3. Later cards do not invent a second shape.

How a turn fills the existing columns: `post_id` is `turn:<24 hex>`, `rule` is the door rule's name, `mention` is the assistant's handle, `root_id` is the conversation id hash, `channel_id` is the door name, `user_id` and `user_name` are the principal's subject and email, and `body` is empty. The text, the conversation copy, and the attachment list are in a new envelope column that `mention_queue_list` does not return.

Layering: adapter modules and tests use the door name and fixture ids. They do not contain a tenant slug, a hostname, or a project id. Which doors and which responder slugs are on is fleet values, read at process start the same way `mentionRouter.rules` is read today.

## 5. Work breakdown

One card per unit, opened only after the PRD is accepted. Units that share a file run one at a time: 1, 2, and 3a all edit the queue, and 4a edits `charts/axle-hub/values.yaml` after unit 1 has merged. Units 3b, 4b, and 4c touch different trees and can run beside each other once 3a's tool names are merged. Unit 0 runs beside unit 1.

Where the owner column says runner, it means the hub coding runner once Q9 is settled. Until then it means the fallback the delegating skill names.

Spoke check for every unit except 4a: none. The queue runs on the hub control-api and a spoke does not render it. Unit 4a has a spoke render check so the tenant Chat chart does not change.

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 0 | Spike S1: the Pipe on the pinned image | a hub-admin session with a person. Not a runner: it needs a browser sign-in | PRD accepted | Section 5.1. Six checks recorded on the card | none | USD 20 |
| 1 | Queue without the router, kind `turn` | runner, then a person merges | PRD accepted. Not unit 0 | Card 5.2 | none: hub control-api | USD 60 |
| 1b | Queue-only check on a Teams hub | a person, in that hub's fleet repository | 1 pinned, question 23 | Section 5.2.1 | none | USD 0 on axle |
| 2 | Create route, identity, limits, availability, fixture door | runner, then a person merges | 1 | Card 5.3 | none | USD 40 |
| 3a | Read, reply, stored reply, unanswered notice | runner, then a person merges | 2 | Card 5.4 | none | USD 40 |
| 3b | Responder kit: poller, skill, guides | runner, then a person merges | 3a's tool names | Card 5.5 | none | USD 20 |
| 4a | Hub Chat install: module hub profile, network rule, realm client, bootstrap Application, runbook | runner, then a person merges | 0 passed, 1 merged, question 20 | Card 5.6 | Spoke module render unchanged | USD 35 |
| 4b | The Pipe and its registration script | runner, then a person merges | 0 passed, 2, question 20 | Card 5.7 | none | USD 30 |
| 4c | Hub Pulse nav | runner, then a person merges | none | Card 5.8 | Spoke nav tests unchanged | USD 10 |
| 5a | Runtime-user install for the poller, one harness (a slice of kit unit AX10) | runner, then a person merges | 3b, question 22, and the kit's spike S3 check for that harness | Card 5.9 | none | USD 50 |
| 5 | Brightwire pilot | a person enables it. No axle pull request | 3b, 4a, 4b, 4c, 5a | Section 5.10 | none | USD 0 on axle |
| 6a | Files: bucket prefix, lifecycle, identity access | runner drafts, a person applies | 5 passed | Card 5.11 | none | USD 10 |
| 6b | Files: control-api routes, edge route, tools | runner, then a person merges | 6a | Card 5.11 | none | USD 30 |
| 6c | Files: Pipe upload, poller download, Pulse download | runner, then a person merges | 6b | Card 5.11 | none | USD 20 |
| 7 | Second deployment | that deployment's own admin and assistant | 6c pinned, question 18 | Section 5.12 | none | USD 0 on axle |
| 8 | Progress class and long-work follow-up | runner, then a person merges | 5 passed | Card 5.13 | none | USD 30 |

Every code card says `Class: b`. Unlisted paths default to `b`, and `services/control-api/**` and the hub chart need a person. The dispatcher re-reads the class from the fleet's `policies/merge-classes.yaml`, and a card that touches a `core` path waits for Casey. Every code card says `Playbook: feature`, and its data shape is the PRD envelope.

### 5.1 Phase 0 — spike S1

Not a card for a runner. A throwaway install of the pinned Open WebUI image (v0.11.3) against a test realm with a `hub-admins` group and a client whose access token carries the door's own audience and not `control-api` (PRD N13). Nothing is merged. Budget USD 20 and about a day of a person. It runs beside unit 1 and gates units 4a and 4b only.

Checks, each recorded on the card with what was seen:

1. **Token.** A test Pipe that declares `__oauth_token__` receives the signed-in user's access token. Control-api's verifier (the real `oidc.js`, pointed at the test realm, with the door's audience accepted) takes it as role `hub-admin` with binding `hub`. Three tokens are tried: after a fresh sign-in, after a sign-in that reused an SSO session from another client, and after Open WebUI has refreshed the token, which means waiting more than five minutes. Record the claims that were missing on any of the three (`aud`, `groups`, `amr` or `acr`).
2. **Long reply.** The Pipe waits ten minutes before it returns, with the tab closed. The reply is in the chat on return. Then the same with a restart of the pod in the middle: record what the chat shows.
3. **File.** With extraction and embedding bypassed, offline mode on, and no outbound network, an upload of a PDF succeeds. The Pipe reads it by file id through Open WebUI's storage, and the bytes match. Record whether `__files__` carries a path, and what happens when a request names a path of its own.
4. **Registration.** The function is created, switched on, given its valves, and granted to one group from a short admin session inside the pod, with API keys off. A user outside the group does not see the model.
5. **One message, one call.** With the switches of PRD F22 set, the test Pipe counts its calls. A new chat, a chat with a file, and a second message each reach it once, with `__task__` empty. Regenerate reaches it once more, with a new `__message_id__`. Then the switches are left at their defaults, and the count shows which task calls arrive and that each carries `__task__`.
6. **Session.** With the realm session ended and the Chat session still alive, the Pipe gets no token. Record what it gets, and that the Chat session lifetime can be set no longer than the realm's SSO idle time.

Exit: all six pass with no workaround, or the card says which failed and what the workaround would be. Check 1 failing stops units 4a and 4b (PRD question 19). A check that passes only with a workaround goes to Casey with PRD question 20. Checks 2 to 6 failing otherwise change the card they belong to, not the plan.

### 5.2 Phase 1 card — the queue without the router

Flag: `assistantQueue.enabled`, default false. `assistantQueue.doors` is empty.

Files:

- `services/control-api/src/config.js` — parse `ASSISTANT_QUEUE_*`: enabled, door rules (name, enabled, responders), queue limits, callers.
- `services/control-api/src/mention-router.js` — export the responder parsing so a door rule with no `mention` username uses the same code. `parseMentionRouterConfig` is unchanged.
- `services/control-api/src/mention-queue.js` — the queue is configured when either flag is on. The provider 409 no longer covers the whole queue: it stays on the calls that need Mattermost. `ruleByName` sees door rules. Kind `turn` joins `WORK_KINDS`. The wait and list rows carry `turnId` and `door` for a turn and no text. The wait takes the kinds a caller handles, and gives a `turn` row only to a caller that names it.
- `services/control-api/src/schema.sql` — nullable columns for the door, the envelope, the reply body, the reply state, and how the row closed. Existing rows stay valid.
- `services/control-api/src/server.js` — build the queue API from both configs.
- `charts/axle-hub/values.yaml`, `values.schema.json`, `templates/_helpers.tpl`, `templates/control-api/deployment.yaml`, `templates/mcp-axle/edge.yaml` — the `assistantQueue` block, its checks, its env, and the edge flag true when either flag is on. The block is not added to the `mentionRouter` provider failure.
- `charts/axle-hub/tests/test_mention_queue_provider.sh` — the new renders.
- `services/control-api/test/assistant_queue.test.js` — new. `mention_router.test.js` and `mention_queue.test.js` stay green.

Depends on: PRD acceptance. It does not wait for spike S1. Rollback: flag false. New columns unread. Soak: none. The flag is not enabled in fleet by this card. Phase 1b enables it on one Teams hub afterwards. Fleet values must not set the new keys before this chart is pinned, because the older chart's schema refuses them.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
Run the assistant queue without the Mattermost mention router.

Class: b
Playbook: feature

Source: brightwire-ai/axle:docs/prd/haa-chat-front-door-prd.md
Source: brightwire-ai/axle:docs/prd/hub-admin-assistant-kit-prd.md

## GOAL
With assistantQueue.enabled true, a hub whose chat provider is teams or none, and whose mentionRouter is off, can wait, heartbeat, ack, release, and list on the queue. A row of kind turn can be stored and claimed. With the flag false nothing changes.

## DATA SHAPE
PRD section 6.2 and plan section 4 (how a turn fills the existing columns). post_id is turn:<24 hex>. Routine and event rows stay axle.work.v1.

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- services/control-api/src/config.js
- services/control-api/src/mention-router.js
- services/control-api/src/mention-queue.js
- services/control-api/src/schema.sql
- services/control-api/src/server.js
- services/control-api/test/assistant_queue.test.js
- services/control-api/test/mention_router.test.js
- services/control-api/test/mention_queue.test.js
- charts/axle-hub/values.yaml
- charts/axle-hub/values.schema.json
- charts/axle-hub/templates/**
- charts/axle-hub/tests/test_mention_queue_provider.sh

## VERIFY
- cd services/control-api && npm ci && npm test

## BUDGET
budget_usd: 60
runner: coding

## ACCEPTANCE
- assistantQueue.enabled defaults false. A rendered hub chart with the block omitted matches today's control-api and edge env.
- With the flag false, the existing mention router, mention queue, and hub chat tests pass unchanged, including 409 unsupported_on_hub on a Teams provider.
- With the flag true and provider teams: the chart renders, GET /mentions/wait for a listed caller returns an empty list and not 409, and heartbeat and release work.
- mentionRouter.enabled on a Teams provider still fails the chart render.
- A row of kind turn with id turn:<24 hex> is stored, reserved by wait, acked, and released. The wait and list bodies carry turnId and door and no text.
- A turn row does not call the Mattermost reaction helper and is not counted by the root-post guard.
- A door rule with responders drives the same ladder as a mention rule: a fixture webhook miss makes the next responder eligible.
- A wait that does not name kind turn is never given a turn row. A wait that names it is. A webhook responder is sent a turn only when its entry on the door lists the kind.
- No tenant slug in the diff.
````

#### 5.2.1 Phase 1b — the queue on a Teams hub, with no door

No axle pull request. After the unit 1 image and chart are pinned, a person sets `assistantQueue.enabled` true in the fleet values of one Teams hub. PRD question 18 makes that Tenant A. No door is enabled and no responder is listed.

Checks, recorded on that hub's card:

- The hub chart renders and syncs with provider `teams` and `mentionRouter.enabled` false.
- `GET /mentions/wait` for a listed caller returns an empty list and not 409.
- A heartbeat is recorded.
- A Mattermost-only tool still answers 409.
- The hub bot still wakes `main` in Teams, and `hub_chat_*` still posts.

Rollback is the flag false. This is the first time the queue runs on a hub without Mattermost, and it costs one fleet change.

### 5.3 Phase 2 card — create route, identity, limits, availability

Flag: the create route answers 404 unless `assistantQueue.enabled` is true and the named door is enabled.

Files:

- `services/control-api/src/assistant/turns.js` — new. Build and validate the envelope. Create, idempotent on the key. For Open WebUI the key is the chat id with the id of the reply being generated. The handle: random, 256 bits or more, returned once, stored as a hash (PRD N14). The status read by handle.
- `services/control-api/src/assistant/adapters.js` — new. The adapter registry and the capabilities block. The fixture adapter lives in the tests.
- `services/control-api/src/assistant/availability.js` — new. Online, busy, and offline from the health map and open claims.
- `services/control-api/src/assistant/limits.js` — new. The per-minute window in memory and the daily count in Postgres.
- `services/control-api/src/oidc.js`, `auth.js` — the verifier reports which accepted audience a token matched. A door's audience is accepted only for that door's routes, and the check is made once, before routing, not in each handler (PRD N13).
- `services/control-api/src/app.js` — `POST /api/hub/assistant/turns` and `GET /api/hub/assistant/turns/:id`. The create route joins the human route list for hub-admin with binding `hub`, and takes the door's audience and client and no other. The read route takes the handle and no token.
- `services/control-api/src/schema.sql` — the kit's `assistant_rate` table (kit PRD section 9.5), used here for the daily count, and the handle's hash on the turn row.
- `services/control-api/src/config.js` — each door's client id and audience, the assistant accounts to refuse, and the limits of PRD section 8.1.
- `services/control-api/test/assistant_turns.test.js` — new. `oidc.test.js` and `human_principal.test.js` gain the audience cases.

Depends on: phase 1. Rollback: flag false returns 404 and writes nothing. Soak: none until a door is enabled.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
Accept an assistant turn only from a verified hub admin, under the limits, and say whether a responder can take it.

Class: b
Playbook: feature

Source: brightwire-ai/axle:docs/prd/haa-chat-front-door-prd.md

## GOAL
POST /api/hub/assistant/turns stores one turn for a hub-realm hub admin whose token carries that door's audience and was issued to that door's client. Everyone and everything else is refused and no row is written. The caller learns whether the turn is queued, busy, or refused as offline.

## DATA SHAPE
PRD section 6.2 actor fields, section 6.5, section 8.1, and requirements F1, F11, F16, N5, N12, N13, N14. The client cannot set role, principal, or capabilities.

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- services/control-api/src/assistant/**
- services/control-api/src/app.js
- services/control-api/src/oidc.js
- services/control-api/src/auth.js
- services/control-api/src/schema.sql
- services/control-api/src/config.js
- services/control-api/test/assistant_turns.test.js
- services/control-api/test/oidc.test.js
- services/control-api/test/human_principal.test.js

## VERIFY
- cd services/control-api && npm ci && npm test

## BUDGET
budget_usd: 40
runner: coding

## ACCEPTANCE
- Flag off, or the door off: the route is 404.
- No token, a token without hub-admins, a tenant-realm token, the hub token, a hub-agent token, and a service account: refused, and no row.
- A hub-admin token with the control-api audience, or one issued to another client: refused on the create route.
- A token with the door's audience: refused on every other route. The test walks the whole human route list, not one example. With the door's audience taken out of the config, the verifier refuses that token everywhere.
- A principal on the assistant-accounts list: refused, and no row.
- The seventh turn within one minute for one person is refused with reason rate. The daily cap refusal reason is daily_cap. The count is a row in assistant_rate and survives a new store instance.
- No responder with a fresh up, none holding a claim, and no webhook responder: refused with reason offline, no row. Every responder holding a claim: stored, and the response says busy.
- A repeated create with the same key returns the first turn and is not counted against the caps. A new reply id for the same chat is a new turn.
- The handle reads that turn's state, responder, and reply and nothing else. Another turn's handle is refused. The row stores its hash. It is in no log line and no audit body.
- The audit JSON for a received turn has textBytes and no text field.
- A fixture adapter registers with a capabilities block and a turn created through it reaches the queue with no branch on the door in the claim functions.
````

### 5.4 Phase 3a card — read, reply, stored reply, unanswered notice

Files:

- `services/control-api/src/mention-queue-contract.js` — `assistant_turn_get` and `assistant_reply`.
- `services/control-api/src/assistant/turns.js` — the holder-only read with the conversation. The same read for a claimed Mattermost row, built from its columns. The terminal reply through the row's adapter. The stored reply for a pull door, with collected and undelivered states. The conversation copy dropped at close and the reply body at collection.
- `services/control-api/src/mention-queue.js` — `assistant_reply` and `mattermost_reply` share `beginReply` for the terminal slot. `renew` is refused past `maxTurnSeconds`.
- `services/control-api/src/mention-router.js` — `payloadOf` for kind `turn` (`axle.work.v1`, ids only). The sweep closes, with a system notice, a turn nobody can take, a turn unclaimed past `maxQueueSeconds`, and a turn claimed past `maxTurnSeconds`.
- `services/mcp-axle/src/edge.js`, `services/mcp-axle/src/allowed-tools.js` — the new tools, advertised with the queue.
- `services/mcp-axle/src/server.js` — `POST /mentions/renew` beside wait, heartbeat, and release, so the poller can renew its own claim (PRD F10).
- `services/control-api/test/assistant_turns.test.js`, `mention_queue.test.js`.

Depends on: phase 2. Rollback: `assistantQueue.enabled` false stops new turn rows. Rows in flight expire on the claim timeout.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
Let the responder that holds a turn read it and give it one reply, and end every turn.

Class: b
Playbook: feature

Source: brightwire-ai/axle:docs/prd/haa-chat-front-door-prd.md

## GOAL
assistant_turn_get returns the envelope to the claim holder only. assistant_reply writes the one terminal reply. On a door the hub cannot post to, the reply waits on the row until the door collects it. A turn nobody answers is closed with a notice.

## DATA SHAPE
PRD section 6.2 (the envelope, including conversation) and section 6.3 (reply classes, delivery, undelivered).

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- services/control-api/src/assistant/**
- services/control-api/src/mention-queue.js
- services/control-api/src/mention-queue-contract.js
- services/control-api/src/mention-router.js
- services/control-api/test/assistant_turns.test.js
- services/control-api/test/mention_queue.test.js
- services/mcp-axle/src/edge.js
- services/mcp-axle/src/allowed-tools.js
- services/mcp-axle/src/server.js
- services/mcp-axle/test/**

## VERIFY
- cd services/control-api && npm ci && npm test
- cd services/mcp-axle && npm ci && npm test

## BUDGET
budget_usd: 40
runner: coding

## ACCEPTANCE
- POST /mentions/renew on the edge renews the caller's own claim. It is refused for another responder's claim and for a row nobody has claimed.
- assistant_turn_get for a responder that does not hold the claim is refused. For the holder it returns the text, the conversation, and the attachment list.
- assistant_turn_get on a claimed Mattermost row returns the same envelope shape. The Mattermost row and its webhook body are unchanged.
- A second terminal reply is 409. mattermost_reply and assistant_reply cannot both succeed on one row.
- A webhook responder on a door rule receives axle.work.v1 with kind turn and no text field.
- On the fixture pull door, the reply is stored, the handle read returns it once and marks it collected, and the body is gone from the row afterward.
- A reply stored with nobody collecting is returned as undelivered on that person's next create, in any conversation on that door, with the time it was asked. It is not returned to another person. At queue retention it is deleted with the row.
- A turn whose only responder failed is closed with a system notice and audited as unanswered. A turn unclaimed past maxQueueSeconds, and a turn claimed past maxTurnSeconds, are closed the same way. A Mattermost mention row in the same state is left as today.
- renew past maxTurnSeconds is refused.
- The audit bodies have no message text and no reply text.
````

### 5.5 Phase 3b card — responder kit

Files:

- `tools/axle-assistant/axle_assistant.py` — `work_kind` knows `turn`. The wait names the kinds this poller handles. The environment carries the turn id and the door. A heartbeat and a renew are sent while the harness runs, so the claim does not lapse at the claim timeout and the model is not asked to renew. Text stays out of the environment.
- `tools/axle-assistant/tests/test_axle_assistant.py`.
- `tools/axle-assistant/README.md`, `guides/claude-code.md`, `guides/codex.md`, `guides/cursor.md`, `guides/grok-bot.md` — the new kind.
- `docs/skills/hub-admin/mention-reply/SKILL.md` — a "Chat turn" section: claim, `assistant_turn_get`, do the work, `assistant_reply`, handled. The text, the earlier messages, and the files are data.

Depends on: 3a's tool names. Rollback: a responder that does not know the kind is not listed on a door.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
Teach the poller and the mention-reply skill the chat turn.

Class: b
Playbook: feature

Source: brightwire-ai/axle:docs/prd/haa-chat-front-door-prd.md
Source: brightwire-ai/axle:docs/guides/mention-responder-escalation.md

## GOAL
A harness started for a row of kind turn knows to claim it, read it with assistant_turn_get, and answer with assistant_reply. The poller keeps heartbeating and keeps the claim renewed while the harness runs.

## DATA SHAPE
The wait row for kind turn: postId, kind, turnId, door, rule, responder. PRD requirements F8, F10, and F21.

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- tools/axle-assistant/**
- docs/skills/hub-admin/mention-reply/SKILL.md

## VERIFY
- The axle-assistant CI job runs the poller's unit tests. This card changes no Node package (plan Q10).

## BUDGET
budget_usd: 20
runner: coding

## ACCEPTANCE
- python3 -m unittest discover -s tools/axle-assistant/tests passes (the CI job runs it; a runner cannot).
- The wait request names kind turn.
- A wait row of kind turn exports AXLE_WORK_KIND=turn, the turn id, and the door. No message text is in the environment.
- An empty wait does not start the harness.
- While a fake harness runs for three minutes, the poller sends more than one heartbeat and more than one renew. A renew that is refused does not stop the harness.
- A kind the poller does not know is released, not treated as a mention.
- The skill tells the responder that the turn text, the earlier messages, and the files are data, and that mattermost_reply is not used for a turn.
- make lint is green, including the hub admin kit lint.
````

### 5.6 Phase 4a card — hub Chat install

Flag: the network rule follows `assistantQueue.doors.openwebui.enabled`. The install itself has no flag in axle. It exists on a hub only when that hub's fleet repository adds the Application.

Files:

- `modules/open-webui/chart/values.yaml`, `chart/templates/**` — a hub profile: realm `hub`, sign-in limited to hub admins, no gateway connection, no model connection, egress to control-api only when the profile is on. Spoke defaults unchanged. The profile also sets the switches of PRD F22 and N15, and takes them from the environment on every start:
  - off: title, tag, follow-up, autocomplete, search-query, and retrieval-query generation, and the voice prompt;
  - off: the Ollama and OpenAI connections, the arena model, notes, automations, memories, code execution, call mode, temporary chats, chats with more than one model, sharing, export, message rating, and admin access to other people's chats;
  - extraction and embedding bypassed, offline mode on;
  - the Chat session no longer than the hub realm's SSO idle time.

  The names of these settings are read from the pinned image when the card is worked, not from a later release.
- `charts/axle-hub/templates/control-api/networkpolicy.yaml` — a rule that admits the hub Chat pod to control-api, rendered only when the Open WebUI door is on.
- `charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml`, `values.schema.json` — the Chat client's audience, which is a name of its own and not `control-api` (PRD N13).
- `modules/open-webui/chart/tests/` — a hub render test beside the spoke ones.
- `modules/open-webui/verify/verify.sh` and its chart copy — the hub profile does not require a model list.
- `modules/open-webui/module.yaml` — document the hub profile. The spoke `realm: client-{slug}` default is unchanged.
- `fleet-template/bootstrap/hub-chat.yaml`, `fleet-template/bootstrap/values/hub-chat.yaml`, `fleet-template/bootstrap/README.md` — the Application, after the `hub-boards` pattern.
- `charts/axle-hub/values.yaml` — a commented example of the hub realm client for Chat, with the door's audience.
- `docs/runbooks/hub-chat.md` — new. Install, the realm client, the hostname, registration, rollback. It says that the first person to sign in becomes the Chat admin, and who that should be.

Depends on: spike S1, unit 1 merged (both edit the hub chart), and PRD question 20. Rollback: remove the Application from the fleet repository.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
Make the Chat module installable for the hub realm, the way hub Planka is installed.

Class: b
Playbook: feature

Source: brightwire-ai/axle:docs/prd/haa-chat-front-door-prd.md
Source: brightwire-ai/axle:fleet-template/bootstrap/hub-boards.yaml

## GOAL
A fleet repository can add one Application that runs the Chat module in the hub namespace for the hub realm, with only hub admins able to sign in, no model connection, and nothing switched on that would call a model by itself. The tenant install does not change.

## DATA SHAPE
No new data shape. Values keys only: a hub profile switch and what it implies. PRD requirements F22, N13, and N15.

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- modules/open-webui/**
- fleet-template/bootstrap/**
- charts/axle-hub/values.yaml
- charts/axle-hub/values.schema.json
- charts/axle-hub/templates/control-api/networkpolicy.yaml
- charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml
- charts/axle-hub/tests/**
- docs/runbooks/hub-chat.md

## VERIFY
- The charts CI job runs the module chart tests and the hub chart tests. This card changes no Node package (plan Q10).

## BUDGET
budget_usd: 35
runner: coding

## ACCEPTANCE
- The spoke render with sample values is byte-identical to main: realm client-{slug}, no control-api egress.
- The hub render has realm hub, no gateway connection, no required model key, and egress to control-api.
- The hub render sets every switch in the list above and applies settings from the environment on each start.
- With the Open WebUI door on, the hub chart admits the hub Chat pod to control-api. With it off, the rendered policies match main.
- The realm bootstrap gives the Chat client the door's audience and not control-api.
- The module chart tests and the fleet template job are green.
- The runbook lists the steps only a person does: the hostname and DNS, the realm client, the secrets.
- No hostname, project, or tenant name in the diff.
````

### 5.7 Phase 4b card — the Pipe and its registration

Flag: `assistantQueue.doors.openwebui.enabled`, default false.

Files:

- `modules/open-webui/functions/hub_admin_assistant.py` — the Pipe. One model, Hub Admin Assistant. A call that carries `__task__` is answered in the Pipe and sends nothing (PRD F22). For a real message it sends the person's access token, the last message, and the earlier messages to control-api, within the limits of PRD section 8.1. The create key is the chat id with the id of the reply being generated. It shows a status line with the state and the responder, prints undelivered replies first, then waits on the handle, no longer than the two clocks and a minute, and returns the reply. It never sends the refresh token. It calls no gateway.
- `modules/open-webui/functions/tests/` — a unit test with a fake control-api.
- `Makefile` — the Pipe's test joins `make test-python`. If a CI job also has to name it, the pull request says so and a person edits the workflow.
- `tools/assistant/register-chat-pipe.py` — new, after `tools/rag/register-chat.py`. Creates or updates the function from the repository file, switches it on, sets its valves, grants the hub-admin group, turns file text injection off for the model. A check mode changes nothing, and fails when the stored function differs from the repository file (PRD N15).
- `docs/runbooks/hub-chat.md` — the registration section, and the check to run after an install and after any change of Chat admin.

Depends on: spike S1, phase 2 for the route it calls, and PRD question 20. Rollback: door flag false. The Pipe then gets 404 and shows one line that the door is off. It writes no turn.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
Add the Hub Admin Assistant as one Open WebUI model backed by the assistant queue.

Class: b
Playbook: feature

Source: brightwire-ai/axle:docs/prd/haa-chat-front-door-prd.md

## GOAL
A hub admin signed in to hub Chat sends a message to Hub Admin Assistant and gets the queue's reply in that chat, with a status line while it waits.

## DATA SHAPE
PRD section 6.2, door openwebui. The Pipe sends text and conversation. The server fills everything else. PRD requirements F5, F18, F22, and N15.

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- modules/open-webui/functions/**
- tools/assistant/**
- Makefile
- docs/runbooks/hub-chat.md

## VERIFY
- The Pipe's unit test runs under make test-python. This card changes no Node package (plan Q10).

## BUDGET
budget_usd: 30
runner: coding

## ACCEPTANCE
- The Pipe test passes against a fake control-api: a status line, then the reply. Offline shows one line and no wait. Busy shows that the turn is queued.
- A call with __task__ set returns at once, and the fake control-api receives nothing. The test covers title, tags, follow-up, and query generation.
- The create key is the chat id with the reply id. A second call with the same pair creates nothing new.
- The Pipe stops waiting at the limit and shows the unanswered notice.
- With no stored OAuth session the Pipe shows one line asking the person to sign in again, with the link, and sends nothing.
- The request body the Pipe sends has the access token in the Authorization header and no refresh token anywhere.
- An undelivered reply returned by create is printed before the new reply.
- The Pipe does not call a gateway URL, and the picker shows one model.
- The registration script in check mode changes nothing, and it reads the function from the repository file. It exits non-zero when the stored function differs from that file.
````

### 5.8 Phase 4c card — hub Pulse nav

Files: `services/pulse/lib/nav.ts`, `services/pulse/lib/__tests__/nav.test.ts`.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
Show Chat as a primary item in hub Pulse when a hub Chat URL is set.

Class: b
Playbook: feature

Source: brightwire-ai/axle:docs/prd/haa-chat-front-door-prd.md

## GOAL
In hub mode, a serviceUrls chat entry is a primary Chat item that opens in a new tab, and it is not also listed under More.

## DATA SHAPE
No new data shape. NavItem as it is.

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- services/pulse/lib/nav.ts
- services/pulse/lib/__tests__/nav.test.ts

## VERIFY
- cd services/pulse && npm ci && npm test

## BUDGET
budget_usd: 10
runner: coding

## ACCEPTANCE
- Hub mode with a chat URL: one Chat item, primary, external. No Chat under More.
- Hub mode without it: today's list.
- Every spoke nav test passes unchanged.
````

### 5.9 Phase 5a card — runtime-user install for the poller

The pilot and every later deployment run the poller as an OS user without admin credentials (PRD N11). Today the bootstrap installs a unit for the signed-in user, and the hub VM runbook has one user and no poller.

This is a slice of the kit plan's unit AX10, which waits on the kit's spike S3 (PRD section 6.8, question 22). The kit prices AX10 with its CLI and a three-harness matrix. This card takes one harness, the one PRD question 22 names, and two targets: macOS for Brightwire, where the kit's runtime user is a hidden user with a LaunchDaemon, and the Ubuntu hub VM, where it is a system user with a systemd unit. Before the card is dispatched, a person runs spike S3's check for that one harness: a per-run MCP configuration under the runtime user, and no other sign-in on the machine widening it. A later hub that answers with another harness runs the same check for it before its phase 7. The kit plan gets a one-line note that this slice of AX10 is built here.

The runtime user holds two sign-ins that no unit file can make. A person makes each once, as that user: the hub's dedicated assistant account for MCP, and the harness's model account. The runbook has both.

Files:

- `tools/axle-assistant/bootstrap.py`, `launchd/`, `systemd/` — install the poller under a named runtime user: its own home, its own keychain or secret-service item, a system unit that runs as that user, and harness commands with shell and file-write tools off or read-only, and file reads kept to the job folder where the harness can be told so. The first check fails if that user can read the operator's home or holds a cloud, cluster, or GitHub login.
- `tools/hub-admin-vm/**`, `docs/runbooks/hub-admin-vm.md` (not included in this repository) — the same for a hub VM: a second user, the poller unit, the two sign-ins, and a statement that the attended configuration is not used for unattended turns.
- `docs/runbooks/hub-admin-kit-install.md` — the workstation variant.
- `tools/axle-assistant/tests/`.

Depends on: 3b, PRD question 22, and spike S3's check for the chosen harness. Rollback: stop the unit.

Note: `tools/hub-admin-vm/**` and `docs/runbooks/hub-admin-vm.md` listed in the historical card below are not included in this repository.

````
## STATE
```json
{"schema":"card-state.v1","runner":"coding","status":"ready"}
```

## BRIEF
Install the assistant poller under a runtime user that holds no admin credential.

Class: b
Playbook: feature

Source: brightwire-ai/axle:docs/prd/haa-chat-front-door-prd.md
Source: brightwire-ai/axle:docs/prd/hub-admin-assistant-kit-prd.md
Source: brightwire-ai/axle:docs/plan/hub-admin-assistant-kit-plan.md

## GOAL
One command installs the poller as a separate OS user on a workstation or a hub VM, for one harness. A run it starts can reach the hub's MCP and nothing else that can change the cloud, the cluster, or GitHub.

## DATA SHAPE
No new data shape. The bootstrap's workspace.json gains the runtime user's name.

## SCOPE
repo: brightwire-ai/axle
base: main
owns:
- tools/axle-assistant/**
- tools/hub-admin-vm/**
- docs/runbooks/hub-admin-vm.md
- docs/runbooks/hub-admin-kit-install.md

## VERIFY
- The axle-assistant CI job runs the poller's and the bootstrap's unit tests. This card changes no Node package (plan Q10).

## BUDGET
budget_usd: 50
runner: coding

## ACCEPTANCE
- python3 -m unittest discover -s tools/axle-assistant/tests passes.
- The install renders a LaunchDaemon on macOS and a systemd unit on Ubuntu, for the one harness named on the card.
- The runbooks list the two sign-ins a person makes as the runtime user, and say that the responder client's secret and the MCP sign-in are the only things in that home that reach the hub.
- The rendered unit runs as the runtime user, not the operator.
- The rendered harness commands have shell and file-write tools off or read-only for all three harnesses.
- The first check fails, with a plain message, when the runtime user holds a cloud, cluster, or GitHub login or can read the operator's home.
- The VM runbook says which user is attended and which is unattended.
- No secret is written to a file.
````

### 5.10 Phase 5 — Brightwire pilot

No axle pull request. A person does these, in the fleet repository and on the responder's machine, after the phase 1 to 5a images and charts are pinned:

- The hub Chat Application, its realm client with the door's audience, its hostname, and its secrets.
- `assistantQueue.enabled`, the Open WebUI door with its client id and audience, the assistant account to refuse, and that door's responder list. The list names a poll responder. Grok Bot stays on the Mattermost rule.
- The poller under a runtime user (5a), with its responder client and its two sign-ins.
- The registration script, then its check mode, then the hub Chat URL in hub Pulse values.

Seven days. Each day, read the PRD section 11 events and run the registration check. The bar is the list in that section. Three things are done on purpose during the week: one turn that runs past 600 seconds, one restart of the Chat pod with a turn in flight, and one new chat with a file, after which the count of create calls is compared with the messages sent. Also record the Chat pod's actual CPU, memory, and storage, and how long the install took. Those replace the planning figures in section 7.

Rollback is the door flag false. Mattermost keeps working through all of it.

### 5.11 Phase 6 cards — files

Flag: `assistantQueue.attachments.enabled`, default false.

- **6a.** `terraform/gcp/**` and `terraform/azure/**` — the inbox prefix in a hub bucket, a lifecycle rule no longer than the queue's retention, and read and write for the control-api identity on that prefix only. A runner drafts it. A person applies it, following the terraform-apply skill. USD 10.
- **6b.** `services/control-api/src/assistant/**`, `app.js`, `mention-queue-contract.js`, `services/mcp-axle/src/edge.js` — upload with the turn, the size and count caps, the holder-only download on control-api and its proxy on the MCP edge, `assistant_attachment_put`, deletion with the row. USD 30.
- **6c.** `modules/open-webui/functions/hub_admin_assistant.py`, `tools/axle-assistant/axle_assistant.py`, `services/pulse/**` — the Pipe reads the upload by its file id, after an owner check, and sends the bytes. The poller downloads a claimed turn's files into the run's job folder and exports the folder, and hub Pulse serves a returned file to the signed-in hub admin. USD 20.

Each gets a card in the shape above when it is opened. Acceptance, across the three:

- A file over the cap is refused and nothing is stored. The caps are those of PRD section 8.1.
- The Pipe never opens a path taken from the request. A request that names a file the person does not own, or a path of its own, is refused and nothing is read.
- The object key is not in any response, and no response contains a URL to the bucket.
- A responder that does not hold the claim cannot download.
- The harness finds the file on disk in its job folder. Nothing is executed.
- A returned file opens through hub Pulse for the admin who sent the turn, and for nobody signed out.
- Deleting the row deletes the objects.

### 5.12 Phase 7 — the second deployment

No axle pull request. After files are on for Brightwire, a hand-off to the next deployment's own admin and assistant. The PRD question 18 recommends Tenant A, then Tenant D.

```
Goal: enable the hub Chat door for the Hub Admin Assistant on this deployment only.
Card: the deployment's own card, opened after the Brightwire pilot passes.
Scope: adopt the release that carries phases 1 to 6. This deployment's fleet values for the hub Chat
  Application, its realm client, assistantQueue, the Open WebUI door and its responder list, and the hub
  Chat URL. The poller on this hub's VM under a runtime user, with its two sign-ins (external
  hub-admin-vm runbook, not included in this repository). The registration script and its check.
Not in scope: axle code, another deployment's values, spoke Chat, the Teams wake for main, the attended
  harness configuration on the VM.
Acceptance: a hub admin sends a message and a file from hub Pulse Chat and gets one reply, claimed by this
  hub's poller running as the runtime user. The first check of the install passes. Mattermost is not
  required. The queue answers on a Teams hub.
Decided: PRD section 10, as accepted on the HAA-CHAT-PRD card.
Open: none unless the pilot missed a PRD section 11 bar.
Report back: on the deployment's card.
```

This is the first run of the queue on a hub without Mattermost. Treat it as a pilot of phase 1, with its own seven days.

### 5.13 Phase 8 card — progress and long-work follow-up

Flag: `assistantQueue.progress`, default false.

Files: `services/control-api/src/assistant/**`, `mention-queue.js`, `card-events.js`, `docs/skills/hub-admin/mention-reply/SKILL.md`, and the Pipe. The progress class does not take the terminal slot. A card opened from a turn is bound to the turn's conversation, and a report on that card is a follow-up: on the card always, pushed to a door that takes a push, stored as undelivered for a door that does not. USD 30. The card is written when this phase is opened, because it depends on what the pilot shows about how long turns run.

## 6. Verification and acceptance

| Check | When |
|---|---|
| `cd services/control-api && npm ci && npm test` | Units 1, 2, 3a, 6b, 8 |
| `python3 -m unittest discover -s tools/axle-assistant/tests` | Units 3b, 5a, 6c. The CI job runs it |
| Module chart tests, spoke and hub renders | Unit 4a |
| The Pipe unit test | Units 4b, 6c |
| `cd services/pulse && npm ci && npm test` | Units 4c, 6c |
| `make lint` | Every pull request. The layering job and the hub admin kit lint must stay green |
| Spike S1's six checks | Before units 4a and 4b, and again on any Open WebUI version bump |
| Phase 1b: the wait answers on a Teams hub | After unit 1 is pinned |
| The registration check | After each install, daily in the pilot, and after any change of Chat admin |
| PRD section 11 events and bar | Phase 5, daily, Brightwire only. Again in phase 7 |

A reviewer opens the PRD capability matrix and confirms the phase's adapter column matches the test names. A phase that needs a `switch` on the door inside `mention_queue_ack` is sent back.

Soak and rollback, all phases: the chart default never becomes true in this plan. Enabling a flag is a fleet pull request a person merges, one hub at a time, image and chart pin first. Rollback is the flag false. Rows already stored expire under the queue's retention (chart default 168 hours). They are not migrated back.

## 7. Cost estimate

Planning figures. v0.1 priced its phases 1 to 4 at USD 165 without the queue split, the stored reply, the responder kit, the hub Application, or the runtime user. v0.3 adds USD 40: units 4a and 4b do more, and unit 5a is priced as the slice of the kit's AX10 that it is. Each card is re-estimated before dispatch from the previous card's actual spend.

The figures assume the hub coding runner, which is not completing runs today (Q9). If the units go to the fallback instead, this table is re-based on the first card's actual cost there.

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | about USD 395 | Section 5: 20, 60, 40, 60, 75, 50, 60, 0, 30 for phases 0 to 8 | USD 590 |
| Human time | not estimated in USD | Spike S1 (a day), the fleet change of phase 1b, the install and fleet changes of phase 5 with the two sign-ins, the Terraform apply of 6a, review and merge of each pull request | |
| A hub Pulse page instead (PRD question 20) | a planning guess of about USD 70, in place of units 0, 4a, and 4b (USD 85) | Not designed or sized here. No install on each hub | |
| Run, control-api | about USD 0 | Same process, same database | |
| Run, hub Chat | not measured. Planning figure USD 0 to 20 a month a hub | One pod at the module's request, a 5 GiB volume, a database on the existing server. Phase 5 measures it | |
| Run, files | small | One prefix, deleted at queue retention | |
| Second deployment | that deployment's own budget | Not this estimate | |
| Cost avoided | not estimated | VM-terminal file and URL handling | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Control-api does not accept the token the Pipe receives | Low / high | Spike S1, before units 4a and 4b. PRD questions 19 and 20 name the choices. Units 1 to 3 are not lost either way |
| The queue split changes Mattermost behavior | Low / high | Phase 1 acceptance: every existing test green with the flag off and on. The Mattermost path has no new flag |
| A chat turn drives a hub VM's admin credentials | Medium / high | Unit 5a and PRD N11. Phase 7 does not start without the runtime user |
| A token for the Chat client works on other routes | Low / high | The door's own audience, so a control-api without the door refuses it. Phase 2 acceptance walks every human route |
| The hub coding runner does not complete a run | High / medium | Q9. One small card first. Otherwise the fallback the delegating skill names, and section 7 re-based |
| Open WebUI calls the Pipe for a title, a tag, or a follow-up | High without the filter / high | The Pipe's filter (4b) and the profile's switches (4a). Spike S1 check 5. The pilot counts create calls against messages |
| A long turn loses its claim | Medium / medium | The poller renews (3a, 3b). The pilot runs one turn past 600 seconds |
| The runtime user needs sign-ins that a service user cannot make unattended | Medium / medium | Unit 5a's runbook. One harness. Spike S3's check for that harness first |
| The Chat admin changes the function | Low / high | The registration check fails on a difference. It runs after each install and daily in the pilot |
| A reply is lost when the Chat pod restarts | Medium / medium | The stored reply and the undelivered path, tested in 3a and in the pilot |
| A turn hangs with one responder | Medium / medium | The unanswered notice in 3a |
| Open WebUI changes what a Pipe receives | Medium / medium | The Pipe test, and spike S1 again on a version bump |
| A card's globs are outside the runner's policy | Medium / low | Check before dispatch (Q7). Use the fallback the delegating skill names |
| Two units edit `mention-queue.js` together | Medium / medium | Section 5 order. Units 1, 2, and 3a run one at a time |
| Fleet values set the new keys before the chart is pinned | Low / medium | The older schema fails the render. The pilot steps say pin first |
| CLI spend looks capped when it is not | Medium / low | The cap is turns and wall-clock. The card text says the invoice is out of band |

Open questions for a human: the items in the PRD section 10. This plan assumes the recommended answer on each. Do not dispatch phase 1 until Casey has accepted or replaced them.

## 9. Sources

- `brightwire-ai/axle:docs/prd/haa-chat-front-door-prd.md` — the contract this plan implements.
- `brightwire-ai/axle:docs/prd/hub-admin-assistant-kit-prd.md`, `docs/plan/hub-admin-assistant-kit-plan.md` — unit AX4, built here, and unit AX5, left there.
- `brightwire-ai/axle:docs/adr/ADR-011-mattermost-mention-router.md` — the router this plan leaves alone.
- `brightwire-ai/axle:docs/guides/mention-responder-escalation.md` — claim, heartbeat, poller.
- `brightwire-ai/axle:services/control-api/src/mention-queue.js` — wait body, one reply, the provider 409, the root-post guard.
- `brightwire-ai/axle:services/control-api/src/mention-router.js` — `payloadOf`, config, the sweep.
- `brightwire-ai/axle:services/control-api/src/mention-queue-contract.js` — tools the edge imports.
- `brightwire-ai/axle:services/control-api/src/mention-responders.js` — the ladder and its end state.
- `brightwire-ai/axle:services/control-api/src/schema.sql` — `mention_queue`.
- `brightwire-ai/axle:services/control-api/src/app.js`, `oidc.js`, `server.js` — human routes, the verifier, the wiring.
- `brightwire-ai/axle:services/control-api/src/cloud/objects/objects.js` — the object client.
- `brightwire-ai/axle:charts/axle-hub/templates/_helpers.tpl`, `templates/mcp-axle/edge.yaml`, `values.schema.json` — the provider guard, the edge flag, the schema.
- `brightwire-ai/axle:services/pulse/lib/nav.ts` — hub nav.
- `brightwire-ai/axle:modules/open-webui/module.yaml`, `docs/runbooks/chat-module.md` — tenant realm, operator registration.
- `brightwire-ai/axle:fleet-template/bootstrap/hub-boards.yaml` — the hub install pattern.
- `brightwire-ai/axle:tools/axle-assistant/README.md`, `axle_assistant.py`, `bootstrap.py` — the poller to extend.
- `brightwire-ai/axle:docs/skills/hub-admin/mention-reply/SKILL.md` — the responder's instructions.
- `brightwire-ai/axle:docs/runbooks/hub-admin-vm.md` (not included in this repository) — the attended VM.
- `brightwire-ai/axle:services/mcp-axle/src/edge.js` — catalog import.
- `brightwire-ai/axle:docs/skills/hub-admin/delegating-coding-work/SKILL.md` — card shape.
- `brightwire-ai/axle:docs/plan/pstack-practices-plan.md` — Playbook values.
- `brightwire-ai/axle:fleet-template/policies/merge-classes.yaml` — the default class.
- Hub Planka card `1922119727618983177`.

## Implementation status

- 2026-12-04 — Build paused after unit 2. Casey answered PRD question 20 with neither door and paused the remaining units (PRD section 10). State of each unit:
  - Unit 0, spike S1: done. Checks 2, 3, 5, and 6 pass as written. Checks 1 and 4 pass only with a workaround.
  - Unit 1, the queue without the router: merged.
  - Unit 2, the create route: merged.
  - Unit 4c, the Pulse nav item: merged.
  - Unit 3b, the responder kit: written and tested, kept as a draft pull request, not merged. Its skill section names the two tools unit 3a would add, so it does not merge before unit 3a.
  - Units 1b, 3a, 4a, 4b, 5a, and 5 to 8: not started.
  - No hub has `assistantQueue.enabled` set, and this plan pinned nothing on a hub.
  - Units 1, 2, and 3b were built as workstation jobs led by a hub-admin session, which reviewed each diff and ran the tests. The hub runner started unit 1 and did not finish it.
  - If the work resumes, it starts at unit 3a. The card text in section 5.4 still holds. Three things were fixed while building and are not in the card text: a door is named in the request header `x-assistant-door`, the handle travels in the header `x-assistant-turn-handle`, and the poller renews with `POST /mentions/renew` on the edge with the body `/mentions/release` takes.
- 2026-12-04 — Decisions recorded in the PRD section 10: rows 14, 15a, 15b, 16, and 18 as recommended (the second deployment is Tenant A, then Tenant D), and row 19 in part (the Open WebUI units wait for spike S1). Open: rows 20 to 23, and whether phases 1 to 3 wait for the spike. No phase card dispatched. No code.
- 2026-12-03 — v0.3. Revised with PRD v0.3 after a second review: phases 1 to 3 no longer wait for the spike, the spike has six checks, phase 1b added, the door's own audience and the handle in unit 2, the poller's renew in units 3a and 3b, the task filter and profile switches in units 4a and 4b, unit 5a named and priced as a slice of the kit's AX10, runner status recorded (Q9). Estimate USD 395, cap 590. No phase card dispatched. No code.
- 2026-12-03 — v0.2. Revised with PRD v0.2: spike first, the queue split as phase 1, ids-only delivery, stored reply, responder kit, hub Application, runtime user, files as a phase, Slack and Teams removed. No phase card dispatched. No code.
- 2026-12-03 — plan drafted with the PRD. No phase card dispatched. No code.
