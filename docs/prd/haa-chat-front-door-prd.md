# Hub Admin Assistant chat front door: product requirements

> **Amended 2026-12-16 (proposed):** [HAA front door standard](../guides/haa-front-door-standard.md) records the decision that Open WebUI is the HAA front door for every existing and future hub, and that Mattermost and Teams are optional notification adapters. Section 7 of that standard lists what it changes here. The pause recorded below is history.

<!--
Template: docs/templates/prd-template.md. A PRD says what and why. The implementation plan says how.
Every factual claim about the current state carries a source. Planned things are labelled planned.
No secret values, hostnames, addresses, bucket or project names, digests, or tenant business content.
-->

| Field | Value |
|---|---|
| Status | v0.3, accepted on 2026-12-04 and paused the same day. Casey merged this document and told the build to proceed, which took the open rows of the decision sheet as recommended. Spike S1 then reported that two of its six checks pass only with a workaround. Casey answered question 20 with neither door and paused the build after phase 2. Phases 1, 2, and 4c are merged and switched off. Phases 3a to 8 are not built, so no door may be enabled. Section 10 has the record |
| Author | Cursor cloud agent, for Casey (v0.1, 2026-12-03). v0.2 revision by a Claude Code hub-admin session, for Casey. v0.3 revision by a second Claude Code hub-admin session, for Casey |
| Critic | v0.1 was reviewed on 2026-12-03 by a Claude Code hub-admin session (Fable 5.2), a different session and harness from the author (the author's model is not recorded). Section 13 lists each finding and what v0.2 did with it. v0.2 was reviewed the same day by a second Claude Code session that did not write it. It runs the same model as the v0.2 author, so it is a second read and not an independent one. Section 13.1 lists its findings (R20 to R36) and what v0.3 did with each. v0.3 has not had its own review. The hub reviewer persona commented on governance only |
| Plan | `docs/plan/haa-chat-front-door-plan.md` |
| Card | Hub Planka `9000000000000001164` (HAA-CHAT-PRD). Phase cards are created after Casey accepts this PRD |
| Parent | [ADR-011](../adr/ADR-011-mattermost-mention-router.md), [mention responders](../guides/mention-responder-escalation.md) D1 to D8, and the [Hub admin assistant kit](hub-admin-assistant-kit-prd.md). This PRD builds the kit's provider-neutral queue (its section 9.3, plan unit AX4) and adds the Open WebUI door. Section 6.8 maps the overlap. It does not implement the kit's restricted tier |
| Date | 2026-12-03 |
| Cost estimate | this document: one docs pull request. Phases 0 to 8: about USD 395 of runner spend, cap USD 590 (planning figure, not measured; section 9). Run cost: one small Chat pod on each hub that installs the door, and an install by a person on each (section 9) |

## 1. Problem and goals

A hub admin talks to the Hub Admin Assistant (HAA) by mentioning `@hub-admin-assistant` in hub Mattermost. The control-api mention router queues that mention, one responder claims it, and the reply goes back to the Mattermost thread. That path is real on a Mattermost hub. It does not exist on a hub whose chat provider is Teams or off: the chart refuses the router, and the queue answers `unsupported_on_hub`.

Casey wants the same assistant from the Chat section of the hub's Pulse app (Open WebUI), especially where Mattermost is absent. On those hubs the door today is a terminal on the per-customer hub VM, which is a poor place to hand the assistant a file or a URL. The door also has to be the same product on every deployment. A hub whose people live in Mattermost, Slack, Microsoft Teams, or Open WebUI must reach one inbox. Adding a later door (email, Google Chat) must be a new adapter, not a new router.

Two limits frame the rest:

- **The Chat door reaches the assistant's MCP tools, not the hub VM's credentials.** A turn started from chat runs with what the hub's MCP allows. The cloud, cluster, and GitHub credentials that sit on a hub VM stay with a person at that terminal. The kit PRD already decided this (AK-D1, AK-D2). Question 15 asks Casey to confirm it for this door.
- **The queue split is already specified.** The kit PRD describes a provider-neutral queue, a Teams admin intake, and who may wake the assistant. This PRD builds the queue piece once, under the kit's names, and does not specify a second one (section 6.8).

| Goal | Evidence of success |
|---|---|
| G1 One inbox for every door | A Mattermost mention and an Open WebUI turn are rows on one queue. One tool reads either as the same envelope. One claim, one terminal reply, one audit trail |
| G2 Open WebUI on hub Pulse | A hub admin signed in to hub Pulse opens Chat, picks Hub Admin Assistant, sends text, a URL, or a file, and gets the reply there. A deployment with no Mattermost can do this |
| G3 A new door is an adapter | The inbox and the responder loop have no `switch` on the door for delivery rules. A fixture adapter with a capabilities block delivers a turn without an edit to the claim path |
| G4 No new authority | A door adds a way to reach the assistant. It adds no tool, scope, or credential. Who may start a turn is narrower than on Mattermost today: a verified hub-realm hub admin, never an agent, a bot, or a username |
| G5 Fail closed, flag off | Every flag defaults false. With the flags false, today's Mattermost mention tests pass unchanged. A new door refuses a caller it cannot prove is a hub admin |
| G6 The responder stays outbound, and its only authority is the hub's MCP | The poller long-polls the MCP edge. Nothing on the responder's machine accepts a connection. An unattended run holds no person's own sign-in and no cloud, cluster, or GitHub login. What it can change, it changes through the MCP tools the assistant's account is allowed (N11, section 7) |
| G7 Every turn ends where the person can see it | Each accepted turn gets one reply, or one plain notice that nobody answered. No turn waits in silence |

Non-goals are X1 to X11 in section 5.

## 2. Current state (verified)

Read on `main` at `7697c62c` (2026-12-03). The v0.2 review re-read every row against that commit. Rows marked (v0.2) were added or corrected by it. Rows marked (v0.3) were added by the second review. `main` moved to `1e627cca` the same day. The files this table cites for the queue, the verifier, the poller, the hub chart values, the Chat module, and hub nav did not change between the two commits. The Open WebUI rows were read from its source at the pinned tag and were not exercised.

| Area | Today | Source |
|---|---|---|
| Intake | `POST /api/hooks/mattermost` plus a bot WebSocket for channels the bot has joined. `mentionRouter.enabled` defaults false. The chart refuses to render the router unless `controlApi.chat.provider` is `mattermost` | `services/control-api/src/mention-router.js`; `charts/axle-hub/values.yaml` `mentionRouter`; `charts/axle-hub/templates/_helpers.tpl` |
| Queue | Table `mention_queue`, comment "One row per Mattermost post". `post_id` is unique. `rule`, `mention`, `root_id`, `channel_id`, `user_id`, `user_name`, and `body` are NOT NULL. Status is `pending`, `waking`, `acked`, or `handled`. Kinds are `mention`, `routine`, and `event`. Routine and event rows use a hashed id, `routine:<24 hex>` and `event:<24 hex>`, and carry no text (v0.2: the schema comment still says `routine:<name>:<slot>`; the code hashes) | `services/control-api/src/schema.sql`; `mention-queue.js` `WORK_KINDS`; `assistant-scheduler.js` `routinePostId`; `card-events.js` |
| Queue needs the router (v0.2) | The queue API reads `mentionRouter` config. Disabled is 503. Rules and responder lists are `mentionRouter.rules`, and each rule needs a Mattermost `mention` username. The MCP edge advertises the queue tools only when `mentionRouter.enabled` is true and the provider is `mattermost`. The `postId` argument of the queue tools is capped at 32 characters | `mention-queue.js` `assertCaller`; `_helpers.tpl` rule checks; `charts/axle-hub/templates/mcp-axle/edge.yaml`; `mention-queue-contract.js` |
| Envelope on the wire | Mentions are signed `axle.mention.v1` with text capped at 8,000 characters. Routines and events are `axle.work.v1` and carry ids, not text | `mention-router.js` `MENTION_SCHEMA`, `WORK_SCHEMA`, `MAX_TEXT`, `payloadOf` |
| Claim | `mention_queue_ack` actions `ack`, `renew`, `handled`. First ack wins. A 60-second `waking` reservation stops two pollers launching. Claim timeout defaults to 600 seconds. `mention_queue_admin` (`release`, `reassign`) is the human hub admin | `mention-queue-contract.js`; `mention-responders.js` `DEFAULT_WAKE_SECONDS`; `mention-router.js` `claimTimeoutSeconds` |
| Heartbeat | `mention_responder_heartbeat` records `up`, `down`, or `quota`. A report is fresh for 90 seconds. Fresh `down` or `quota` skips that responder. No report is not down: a webhook responder is still tried | `mention-responders.js` `HEALTH_TTL_MS`; `docs/guides/mention-responder-escalation.md` D4 |
| Unanswered rows (v0.2) | A row whose responders have all missed, failed, or expired has no next action. It stays `pending` until retention deletes it (168 hours by default). Nothing is posted. Only event rows are retried | `mention-responders.js` `nextResponderAction`; `mention-queue.js` `failHold`, `releaseExpired`; `event-missed.js` |
| One reply | `reply_post_id` holds `pending` while a reply is in progress, then the channel post id. A second reply is 409 `mention already replied`. The claimed signal on a real Mattermost post is an eyes reaction. Synthetic rows (routine, event, non-26-character ids) get no reaction. While a caller holds an unhandled `mention` claim, `mattermost_post` refuses a channel root | `mention-queue.js` `beginReply`, `finishReply`, `mattermostReactionPostId`, `addEyesReaction`, `guardRootPost` |
| Wait vs list | `GET /mentions/wait` returns ids only (`postId`, `rootId`, `channelId`, `channelName`, `rule`, `mention`, `responder`, `receivedAt`, plus work fields). `mention_queue_list` returns text for every visible row to any caller with `mentions:read` | `mention-queue.js` `waitMention`, `publicRow`, `list` |
| Who may call | Scopes `mentions:read` and `mentions:ack`. A caller entry may also carry `mentions:wait`. Chart callers are the human `hub-admin` role and the `hub-admin-assistant` persona, plus a responder service account where fleet lists one. No hub-agent role is minted with those scopes. On a non-Mattermost hub every queue call is 409 `unsupported_on_hub` before the caller is checked | `scopes.js` `MENTION_QUEUE_SCOPES`; `mention-router.js` `QUEUE_SCOPES`; `mention-queue.js` `assertCaller`; `charts/axle-hub/values.yaml` `mentionRouter.queue.callers` |
| Human tokens (v0.2) | Control API verifies a Keycloak access token offline. The issuer must be a configured realm, and the hub realm gives binding `hub`. `aud` must include a configured audience. `groups` decides the role (`hub-admins` to `hub-admin`). MFA is checked when the hub requires it. A human is accepted only on routes listed for humans. The hub `pulse` client already carries `control-api` in its audience. The hub realm's access token lives 300 seconds | `services/control-api/src/oidc.js`; `auth.js`; `app.js` human route checks; `charts/axle-hub/values.yaml` `keycloak.realmBootstrap.hubRealm` |
| Rate limit | 6 per author per minute and 30 per channel per minute, in memory. `controlApi` stays one replica. Over the limit the outcome is `rate_limited` and the webhook still returns 202 | ADR-011 decision 6; `mention-router.js` `perAuthorPerMinute` |
| Audit | `mention.received` stores `textBytes`, not text. Claim, reply, escalate, release, and heartbeat events store ids and the responder name | ADR-011 decision 2; `mention-queue.js` `record` |
| Responders | Webhook responders get one signed POST. Pull responders run `tools/axle-assistant`, which long-polls the MCP edge REST wait and execs the harness only when a row is waiting. The poller does not speak MCP for the wait. Tool names come from `GET /me`. Grok Bot is the webhook guide. Claude Code, Codex, and Cursor differ by the harness command | `docs/guides/mention-responder-escalation.md` D2 and D3; `tools/axle-assistant/README.md` |
| Poller loop (v0.2) | One loop: heartbeat `up`, wait, then block on the harness for up to 900 seconds. It does not heartbeat or renew while the harness runs. It puts ids in the harness environment and removes message text from it. A work kind it does not know is treated as `mention`. The responder's instructions are the `mention-reply` skill, read at run time | `tools/axle-assistant/axle_assistant.py` `poll_once`, `mention_env`, `work_kind`, `run_timeout`; `docs/skills/hub-admin/mention-reply/SKILL.md` |
| Hub chat, separate from the HAA | `controlApi.chat.provider` is `mattermost`, `teams`, or `none`. `hub_chat_*` reads and posts on that team surface. On a Teams hub the one hub bot's incoming activities reach the hub gateway's `msteams` channel and wake `main`. Control API uses the same registration to post. Slack is not a hub chat provider | `services/control-api/src/hubchat/index.js`, `hubchat/teams.js`; `config.js` `parseHubChatConfig`; ADR-011 scope note; `services/control-api/test/hubchat_teams.test.js` |
| Pulse | Spoke Pulse primary nav leads with Chat, which is a link to the Open WebUI module when `serviceUrls.chat` is set. Hub Pulse (`mode: hub`) renders Fleet, Models, Spend, Model usage, Queue, Projects, Dashboards, Admin, and Secrets. In hub mode every `serviceUrls` entry is a link-out under More, so a `chat` entry would show there today | `services/pulse/lib/nav.ts` `PRIMARY_SERVICES`, `buildNavItems` |
| Open WebUI | `modules/open-webui` is the tenant Chat console, pinned at v0.11.3. SSO realm is `client-{slug}`. The model picker lists LiteLLM tiers and, when `agents.enabled`, `openclaw/<agentId>` from the spoke gateway. There is no HAA function in the repo. Uploads live in Open WebUI's database and PVC. API keys are off. A tool server is registered by an operator script that opens a short admin session inside the pod, not by a chart value | `modules/open-webui/module.yaml`; `modules/open-webui/chart/templates/deployment.yaml`; `docs/runbooks/chat-module.md` |
| Hub apps (v0.2) | Hub Planka is the module chart every tenant runs, installed in the `hub` namespace with realm `hub`, its own database, and `platform--hub-boards--*` secrets, as one bootstrap Application | `fleet-template/bootstrap/hub-boards.yaml`; `fleet-template/bootstrap/README.md` |
| Files | `tools/objects/axle-objects.sh` puts and gets objects for module hooks. Control API has its own object client: get, put, stream put, delete, list, head. It cannot mint a signed or expiring URL. Control API is not public. No MCP tool returns a chat attachment to a responder | `modules/open-webui/chart/files/axle-objects.sh`; `services/control-api/src/cloud/objects/objects.js`; `charts/axle-hub/values.yaml` `mcpAxle` |
| Follow-up | `card_thread_bindings` ties a Planka card to a Mattermost root. It is not a door-neutral reply route | `services/control-api/src/schema.sql` |
| Deployments | The kit PRD records three hubs: Brightwire on Mattermost with the router, Tenant A and Tenant D on Teams with the router forbidden. This PRD does not re-verify live fleet values | `docs/prd/hub-admin-assistant-kit-prd.md` section 5 |
| Hub VMs (v0.2) | The customer hub VMs are attended admin machines. One OS user holds `az` as a service principal, `kubectl`, and `gh` for that customer. Harness approvals and sandbox are off (Codex `danger-full-access`, Cursor `unrestricted`, Claude Code `auto`). The VM runbook installs no poller | the VM runbook is not in this repository; workstation steps are `docs/runbooks/hub-admin-kit-install.md` |
| Kit PRD (v0.2) | Draft v0.4. Casey decided AK-D1, D2, D4 to D8 on 2026-11-04. AK-D3 (Teams) waits on spike S2a. Section 9.3 specifies a provider-neutral queue (`assistantQueue.enabled`) and a Teams admin intake. Section 9.4 specifies an enrolled-human-only rule and ids-only payloads. Section 9.5 specifies durable rate limits. AK-D2 gives unattended runs an OS user with no human credential. Plan units AX0 to AX13 are docs only. None is built | `docs/prd/hub-admin-assistant-kit-prd.md` sections 5, 9.3 to 9.5, 17; `docs/plan/hub-admin-assistant-kit-plan.md` section 2 |
| Kit poller unit (v0.3) | The runtime-user install is part of the kit plan's unit AX10. AX10 waits on the kit's spike S3, which runs the three CLIs under a runtime user. The kit prices the poller, the kit CLI, the runtime user, and the harness matrix together at USD 300. Its runtime user is a hidden macOS user with a LaunchDaemon. The customer hub VMs are Ubuntu guests | `docs/plan/hub-admin-assistant-kit-plan.md` section 2 (AX10); `docs/prd/hub-admin-assistant-kit-prd.md` sections 5, 10, 16; the VM runbook is not in this repository; workstation steps are `docs/runbooks/hub-admin-kit-install.md` |
| Harness identity (v0.3) | The poller and the harness use different credentials. The poller's token is a client-credentials grant for a responder client. That client's secret is in the Keychain or Secret Service of the OS user that runs the poller. The harness calls the hub's MCP through an interactive MCP sign-in as the hub's dedicated assistant account, a hub-realm account in `hub-admins`, kept in that same user's home. The harness's own model sign-in is there too (the kit's hand-off list names a CLI subscription). The Codex and Cursor examples give the harness a read-only shell | `tools/axle-assistant/guides/claude-code.md`, `codex.md`, `cursor.md`; `charts/axle-hub/values.yaml` `responderClients`; kit PRD section 12.3 |
| Claim lease during a run (v0.3) | A claim lapses at the claim timeout (600 seconds by default) unless its holder renews it. The poller does not renew. The MCP edge passes wait, heartbeat, and release through for the poller, and not renew. The responder's skill asks the model to renew on a long run | `mention-router.js` `claimTimeoutSeconds`; `services/mcp-axle/src/server.js`; `tools/axle-assistant/axle_assistant.py`; `docs/skills/hub-admin/mention-reply/SKILL.md` step 1 |
| Reaching control-api (v0.3) | Control-api admits callers one network policy at a time. The policies beside its deployment admit the model proxy and the governed gateway. A pod in the `hub` namespace has no rule there | `charts/axle-hub/templates/control-api/networkpolicy.yaml`. Other templates were not searched |
| Open WebUI background calls (v0.3) | At the pin, Open WebUI asks a model for a chat title, tags, follow-up suggestions, and retrieval queries. All four are on by default. When no task model exists, those calls go to the chat's own model. A Pipe receives them with `__task__` set, and it is empty for a real message. A new chat starts the title call beside the reply. The module chart sets none of those switches. It does apply its settings from the environment on every start (`persistentConfig` false) | Open WebUI v0.11.3 `utils/task.py`, `constants.py`, `config.py`, `functions.py`, `main.py`; `modules/open-webui/chart/templates/deployment.yaml`, `chart/values.yaml` |
| Open WebUI sessions and admins (v0.3) | Open WebUI's own session lasts four weeks by default. The hub realm's SSO session idles out at 12 hours and ends at 24. When the stored identity-provider session cannot be refreshed, a Pipe receives no token and the person stays signed in to Chat. The first account created is the Chat admin, whatever the default role says. An admin can edit a function's source in the UI, and no setting turns that off | Open WebUI v0.11.3 `config.py` `JWT_EXPIRES_IN`, `utils/oauth.py`, `routers/functions.py`; `charts/axle-hub/values.yaml` `hubRealm`; `modules/open-webui/chart/values.yaml` |
| Open WebUI ids and files (v0.3) | A Pipe's `__message_id__` is the id of the reply being generated. Regenerate makes a new one for the same user message. The user message id is in `__metadata__`. `__files__` is the list the browser sent, so each entry's `path` is the caller's to set. An upload is extracted and embedded when it arrives unless embedding is bypassed, whatever the model's file setting | Open WebUI v0.11.3 `functions.py`, `main.py`, `routers/files.py`, `routers/retrieval.py`, `src/lib/components/chat/Chat.svelte` |

### 2.1 What the starting sketch got right

The inbox should be the mention queue, generalized, and the claim, lease, heartbeat, handled, and failover rules should stay. Adapters should sit in front of that queue. Responders should keep dialing out. Flags should default off. Open WebUI is the first new door.

### 2.2 What the code changes in that sketch

- The queue is Mattermost-shaped. `post_id` is unique and the eyes reaction only fires for a 26-character Mattermost post id. A turn from another door needs a synthetic `post_id` the reaction helper already ignores.
- The queue does not run without the Mattermost router. Config, rules, callers, and the edge flag all hang off `mentionRouter`, and the first hubs that want this door are the ones where the chart forbids it.
- The wait body has no text. A responder needs a read it can make after it holds the claim.
- Grok Bot is a signed inbound webhook. The VM poller is `tools/axle-assistant` on `GET /mentions/wait`, not an MCP `tools/call` loop. A second poller is a second client.
- Heartbeat does not drive an offline banner. A missing heartbeat means "use the claim window". The poller is also silent for the whole of a harness run, so "no fresh `up`" cannot mean offline.
- A row nobody can answer stays pending for a week with no notice. A chat door cannot inherit that.
- Hub Pulse has no primary Chat item. Spoke Chat is a tenant-realm Open WebUI with `openclaw/*` models. Pointing that module at the HAA would be a tenant-realm side door.
- `controlApi.chat.provider` is the hub's team surface. It is not the list of HAA doors. A Teams hub can keep that provider and add an Open WebUI door.
- Open WebUI cannot be posted to. A reply reaches the person only through the request the Pipe holds. Open WebUI keeps that request running on the server after the tab closes, but a restart of the Chat pod ends it, so the reply has to be stored where the Pipe can collect it.
- Open WebUI's history is in its own database, which the responder cannot read. The Pipe has it on every request, so the door has to send the conversation with the turn.
- "One reply" is one `reply_post_id`. Progress posts and a later final answer do not fit that column until the terminal reply and the progress posts are different writes.
- There is no chat attachment MCP tool, and the object client cannot mint a link.
- The hub VM is an attended machine with the customer's credentials. Putting a poller on it as it stands would let a chat turn drive those credentials.

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Is the mention queue already door-neutral? | No. The table, the reaction helper, the chart guard, the rule schema, and `unsupported_on_hub` are Mattermost. Kinds `routine` and `event` are extra row types, not doors | answered: `schema.sql`; `_helpers.tpl`; `mention-queue.js` |
| Q2 | Where do VM responders connect? | Outbound, to the MCP edge. `axle-assistant` long-polls `/mentions/wait` and then execs `codex exec`, `claude`, or `cursor-agent`. Empty waits do not start a model | answered: `tools/axle-assistant/README.md`; mention-responder D3 |
| Q3 | Does Open WebUI already have an assistant model for the hub? | No HAA function ships in `modules/open-webui`. The second connection is the spoke gateway's `openclaw/<agentId>` list | answered: `module.yaml`; `docs/runbooks/chat-module.md` |
| Q4 | Can hub Pulse show Chat without a new app? | Hub nav is a fixed page list plus link-outs. A primary Chat item is a small nav change once a hub-realm Open WebUI URL exists. The chat UI stays Open WebUI | answered: `services/pulse/lib/nav.ts` |
| Q5 | What proves a Mattermost author is a hub admin? | A per-rule username allowlist. The router does not read the Keycloak group. New doors must not copy that gap | answered: ADR-011 decision 3; `matchMentionRule` |
| Q6 | What would break Grok Bot? | A webhook body it does not know, a second poller, or treating a missing heartbeat as down | answered: `payloadOf`; `tools/axle-assistant/guides/grok-bot.md`; D4 |
| Q7 | Does the kit PRD already own part of this? | Yes. Its sections 9.3 to 9.5 and plan units AX0, AX3, AX4, and AX5 cover the queue split, the Teams intake, identity, payload, and limits. None is built | answered: section 6.8; question 14 |
| Q8 | Can a Pipe present the signed-in user's hub-realm access token? | By source and docs, yes. A Pipe that declares `__oauth_token__` receives the signed-in user's stored identity-provider tokens: the access token, and the id and refresh tokens when they were issued. It receives nothing when the user has no stored OAuth session. The argument exists since v0.6.27 and in the pinned v0.11.3, and Open WebUI refreshes the token near expiry. Not yet shown: that control-api's verifier accepts that token from a hub-realm Chat client (audience, `groups`, and MFA claims) | answered from source: Open WebUI `functions.py` and `utils/oauth.py` at v0.11.3, and its reserved-arguments page. Spike S1 proves it end to end (section 8) |
| Q9 | How does a reply reach an Open WebUI chat? | Only through the request the Pipe holds. For a chat in the web UI that request runs as a server-side task. Closing the tab does not cancel it, the reply is saved to the chat, and a Pipe has no execution timeout. A restart of the Chat pod, or Stop, ends it. Open WebUI has no supported way to add a message to a chat later | answered: Open WebUI `main.py` at v0.11.3 and its plugin events page. F18 |
| Q10 | What does an unattended run on a hub VM hold today? | Everything the attended session holds: the customer's cloud, cluster, and GitHub credentials, with approvals and sandbox off | answered: the VM runbook is not in this repository; workstation steps are `docs/runbooks/hub-admin-kit-install.md`; N11 |
| Q11 | Are Slack Socket Mode events signed, and does a Teams bot need an inbound endpoint? | Socket Mode payloads are not signed. The socket is authenticated by an app-level token, and request signatures are for HTTP delivery. A Teams bot's generally available path is an internet-reachable HTTPS endpoint. An outbound socket mode exists in public preview only (Microsoft docs dated 2026-11-06). A second Teams bot is its own app registration and its own app package | answered: Slack Socket Mode and request-verification pages; Microsoft Teams agent connectivity and registration pages. X10 |
| Q12 | Does a plain connection do what the Pipe does? | Partly. On v0.11.3 an OpenAI-compatible connection can forward the signed-in user's token, with no code inside Open WebUI. But Open WebUI sends a connection only a file's extracted text, never its bytes, and a connection cannot show a status line. A Pipe is told where the uploaded file is stored and can read it | answered: Open WebUI `routers/openai.py` at v0.11.3, and its RAG and reserved-arguments pages. Section 6.7 |
| Q13 | What calls the Pipe besides a message the person sent? | Title, tag, follow-up, and retrieval-query generation, all on by default. Also autocomplete, call mode, notes, automations, the arena model, and a chat with two models, where those are on. On an install whose only model is the Pipe, all of them reach the Pipe, marked by `__task__`. A signed-in person can also post to the chat completions route directly with their session | answered from source: section 2. F22. Spike S1 check 5 |
| Q14 | What keeps a claim alive during a long run? | Only the model, if it remembers to call renew. The poller does not renew and has no route for it | answered: section 2. F10 |
| Q15 | What authority does an unattended run hold? | The hub-admin tool catalog, through the harness's MCP sign-in as the hub's assistant account, and the poller's responder client. No cloud, cluster, or GitHub login once N11 is met | answered: `tools/axle-assistant/guides/`. N11, section 7 |
| Q16 | Is the runtime-user install already someone's unit? | Yes. The kit plan's AX10, behind the kit's spike S3 | answered: section 6.8. Question 22 |

### 3.2 What was read

- `brightwire-ai/axle:docs/adr/ADR-011-mattermost-mention-router.md` — intake, fan-out, audit, in-memory limits, Teams scope note.
- `brightwire-ai/axle:docs/guides/mention-responder-escalation.md` — D1 to D8, including the 90-second heartbeat and the REST wait.
- `brightwire-ai/axle:docs/guides/mattermost-mention-events.md` — `axle.mention.v1` fields and HMAC.
- `brightwire-ai/axle:services/control-api/src/mention-router.js`, `mention-queue.js`, `mention-queue-contract.js`, `mention-responders.js`, `schema.sql` — row, payload, claim, reaction, wait body, config, sweep.
- `brightwire-ai/axle:services/control-api/src/assistant-scheduler.js`, `card-events.js`, `event-missed.js` — hashed synthetic ids, and the only retry path.
- `brightwire-ai/axle:services/control-api/src/oidc.js`, `auth.js`, `app.js` — how a human token is verified and where a human is accepted.
- `brightwire-ai/axle:services/control-api/src/hubchat/index.js`, `hubchat/teams.js`, `hub-chat-contract.js`, `config.js` — hub chat providers and the one Teams bot.
- `brightwire-ai/axle:services/control-api/src/cloud/objects/objects.js` — the object client and what it lacks.
- `brightwire-ai/axle:charts/axle-hub/values.yaml`, `charts/axle-hub/templates/_helpers.tpl`, `templates/mcp-axle/edge.yaml` — router defaults, the Teams render failure, the edge flag, realm clients and token lifetime.
- `brightwire-ai/axle:services/mcp-axle/src/edge.js`, `allowed-tools.js` — the queue contract is imported from control-api, not copied.
- `brightwire-ai/axle:tools/axle-assistant/README.md`, `axle_assistant.py`, `bootstrap.py`, `guides/` — one poller, three harness commands, Grok stays on the webhook.
- `brightwire-ai/axle:docs/skills/hub-admin/mention-reply/SKILL.md` — what a responder is told to do.
- `brightwire-ai/axle:services/pulse/lib/nav.ts` — spoke Chat vs hub nav.
- `brightwire-ai/axle:modules/open-webui/module.yaml`, `chart/`, `docs/runbooks/chat-module.md` — tenant realm, two model connections, the pinned version, operator registration.
- `brightwire-ai/axle:fleet-template/bootstrap/hub-boards.yaml` — how a module chart is installed for the hub.
- `brightwire-ai/axle:docs/prd/hub-admin-assistant-kit-prd.md`, `docs/plan/hub-admin-assistant-kit-plan.md` — the queue, intake, identity, and runtime-user decisions this PRD must not fork.
- `brightwire-ai/axle:docs/prd/spoke-user-assistant-prd.md` — spoke users are a different principal.
- The attended VM runbook is not in this repository. Workstation install steps are in `docs/runbooks/hub-admin-kit-install.md`.
- `brightwire-ai/axle:docs/templates/prd-template.md`, `docs/prd/software-factory-module-prd.md` — the PRD shape.
- Open WebUI source at tag v0.11.3 (`backend/open_webui/functions.py`, `utils/oauth.py`, `routers/openai.py`, `routers/functions.py`, `main.py`) and its documentation pages on reserved arguments, plugin events, functions, RAG, and SSO, read 2026-12-03 — what a Pipe receives, how a request outlives the tab, how a function is installed. The documentation tracks the latest release (v0.13.5), not the pin.
- Slack developer documentation on Socket Mode and verifying requests, and Microsoft Teams documentation on agent connectivity, registration, and proactive messages, read 2026-12-03 — proof of origin and what a second bot costs. Links are in section 12.
- Added by the v0.3 review: Open WebUI source at tag v0.11.3 again (`utils/task.py`, `constants.py`, `config.py`, `models/config.py`, `utils/auth.py`, `utils/middleware.py`, `routers/files.py`, `routers/retrieval.py`, `src/lib/components/chat/Chat.svelte`) and the v0.13.5 changelog — what calls a Pipe, the ids it gets, session lifetimes, the first admin, upload handling. Read by a research session, not exercised.
- Added by the v0.3 review: `brightwire-ai/axle:services/mcp-axle/src/server.js`, `tools/axle-assistant/guides/claude-code.md`, `codex.md`, `cursor.md`, `charts/axle-hub/templates/control-api/networkpolicy.yaml`, `charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml`, and the kit plan's AX10 row — the poller's routes, the two credentials of a responder, who reaches control-api, how a realm client gets an audience, and who owns the runtime-user install.

### 3.3 Exit

`plan_ok` for phases 1 to 3, pending Casey's answers in section 10. Those phases are the same whichever door is built, so they start when the PRD is accepted. Spike S1 (section 8) runs beside phase 1 and gates phase 4 only. The plan is written against the recommended answers and changes if Casey picks another option.

## 4. Users and scenarios

| User | What they do |
|---|---|
| Hub admin | Sends a turn from whichever door that deployment enabled. Attaches a file or pastes a URL. Reads the reply in that same place |
| HAA responder | A harness that answers for that deployment: a webhook responder, or the poller running Codex, Claude Code, or Cursor as an unattended run. It claims a turn, reads it, and replies through one tool |
| Hub agents (`main` and the other seats) | Unchanged. They are not HAA doors, they cannot start a turn, and they do not gain `mentions:*` |
| Enterprise admin of a customer hub | Enables the door and its responder list in that hub's fleet values after the image is pinned, and installs the poller under its runtime user |

**Brightwire, in the pilot.** The hub admin opens hub Pulse, chooses Chat, and selects Hub Admin Assistant. The Pipe writes a turn. The poller claims it, the harness reads the turn and the conversation so far, and replies. The Pipe shows a status line that names the responder, then the reply. `@hub-admin-assistant` in Mattermost still works and is untouched.

**A Teams hub with no Mattermost.** The hub admin does the same in that hub's Pulse Chat. Before this works, that hub needs three things it does not have today: the queue running without the Mattermost router (phase 1), a poller installed under a runtime user that holds none of the VM's admin credentials (N11), and that poller's responder client. After that, nobody opens a terminal to paste a URL or hand over a file for work the hub's MCP can do. Work that needs the VM's own cloud or cluster credentials is still a person at that terminal. The hub bot that wakes `main` in Teams is a different path.

**A second question in the same chat.** The admin writes "yes, do that". The responder may be a new process with no memory. It reads the turn and gets the earlier messages of that chat with it, so the answer has its context.

**The tab is closed before the reply.** Open WebUI keeps the request running on the server and saves the reply to the chat, so it is there when the admin comes back. If the Chat pod restarts while a turn is in flight, the reply is kept with the turn. It shows at the admin's next turn in Chat, in whichever conversation that is, marked with when it was asked. It is also on the card when the work moved to one.

**A new chat with a file.** Open WebUI would also ask the model for a title, tags, follow-up suggestions, and a search query for the file. None of those becomes a turn. The Pipe answers them itself, and the hub Chat install has them switched off (F22). One message from the person is one turn.

**Nobody is there to answer.** The poller's machine is off. The admin gets one line that says so, at once, and the turn is not queued. If a responder takes a turn and then fails, the admin gets one line that it went unanswered, with the turn id.

**Slack or Teams, later.** The adapter verifies the platform's own proof of origin, resolves the sender to an enrolled hub admin, and writes the same envelope. The responder does not learn Slack or Bot Framework. Neither adapter is built by this plan (X10).

**A spoke user in spoke Chat.** They keep `openclaw/<agentId>` and the spoke-user assistant. Nothing in this PRD routes that session to the HAA.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | A turn from a door other than Mattermost is one `mention_queue` row of kind `turn`. `post_id` stays the idempotency key and is `turn:<24 hex>`, a hash of the door and the native message id, the form routine and event rows already use. A repeated create with the same key returns the existing turn. For Open WebUI the native id is the chat id with the id of the reply being generated, so Regenerate is a new turn and a repeated call for the same reply is not. Routine and event rows stay `axle.work.v1` | must | Phase 1 |
| F2 | Claim, renew, waking reservation, claim timeout, heartbeat skip, and failover stay as D2 and D4. A second terminal reply is still 409 | must | Existing mention tests plus a second-reply test |
| F3 | Delivery rules live on an adapter capabilities block (section 6.4). The inbox code that claims a row does not branch on the door | must | A fixture adapter delivers signal and terminal without a new branch in the claim function |
| F4 | Mattermost intake, its rows, `axle.mention.v1`, `mattermost_reply`, and the username allowlist are not changed by this work. `assistant_turn_get` reads a claimed Mattermost row as the same envelope, built from the row's columns. Nothing is written twice | must | Existing mention tests pass with every new flag on and off. A projection test |
| F5 | The Open WebUI door is a Pipe registered as one model, Hub Admin Assistant, on a hub-realm Chat install that only hub admins can sign in to. It sends the signed-in user's hub-realm access token to control-api with the turn. It shows a status line, then the terminal text. It does not call a gateway and holds no credential of its own that can create a turn. The Chat session ends no later than the hub realm's SSO session, so a signed-in person has a token to present. A person whose token is missing is told to sign in again and is given the link | must | Phase 4 |
| F6 | Hub Pulse shows Chat as a primary item when the hub Chat URL is configured, and does not also list it under More. Spoke Pulse nav is unchanged | must | `nav.test.ts` |
| F7 | A new door is an adapter module and a flag. This plan proves it with a fixture adapter and builds one real door, Open WebUI. Slack and the Teams admin intake use the same contract when they are built (X10) | must | Phase 2 fixture |
| F8 | A responder sees ids first. A webhook responder on a door is POSTed `axle.work.v1` with kind `turn` and no text. The poller exports the work kind, the turn id, and the door. The claim holder then reads the text, the conversation, and the attachment list with `assistant_turn_get`. Message text does not enter a webhook body or a harness environment. Empty waits still do not start a harness | must | Phase 3 |
| F9 | A claimed signal (eyes, a reaction, a typing indicator, or a status line) does not set `reply_post_id`. Progress posts do not set it. The terminal reply sets it and moves the row to `handled` | must | Phase 3 (signal, terminal). Phase 8 (progress) |
| F10 | A turn has a time budget: the claim lease, renewable up to `maxTurnSeconds`. The poller renews the claim on its heartbeat tick while its harness runs. The model is not relied on to renew. Work that needs longer goes on a Planka card or a runner, and the terminal reply says so with the card link. A result that lands after the terminal reply is a follow-up (section 6.3) | must for the lease and the renew. should for the follow-up | Phase 3 (lease, renew). Phase 8 (follow-up) |
| F11 | The create route accepts only a human principal from the existing verifier: hub realm, an accepted audience, role `hub-admin` from group `hub-admins`, MFA when the hub requires it. The route is on the human route list for hub-admin with binding `hub` only | must | Phase 2 |
| F12 | The responder's tool catalog is the catalog `GET /me` already returns. New read, reply, and attachment tools are additions to that catalog, enforced by the same role and the same claim lock | must | Phase 3 |
| F13 | A person can attach files to a turn, within a size and count cap. The door sends the bytes to control-api with the turn. The Pipe finds an upload by its file id, checks that the signed-in person owns it, and reads it through Open WebUI's storage. It never opens a path taken from the request. Only control-api writes the bytes, under an inbox prefix of a hub bucket, and it deletes them with the row. The poller downloads a claimed turn's files through the MCP edge into that run's job folder. A responder returns a file the same way, and the door shows it. No public or pre-signed object URL exists. Inline turn text stays capped at 8,000 characters | must | Phase 6 |
| F14 | Each deployment's fleet values list the enabled doors and each door's responder list. The hub Chat picker shows one model, Hub Admin Assistant. The status line and the reply name the responder that claimed the turn. `openclaw/*` and raw LiteLLM tiers are not on the hub Chat install by default | must | Phase 4 and the fleet hand-off |
| F15 | Every flag defaults false. Rollback of a door is that door's flag false. `mentionRouter.enabled` stays the Mattermost switch and stays illegal on a Teams hub | must | Chart tests |
| F16 | The inbox knows three states for a door and tells the person which one applies. Online: a poll responder has a fresh `up` or holds an open claim, or a webhook responder is not reported `down` or `quota`. Busy: every responder that could take the turn holds an open claim, so the turn is queued and the person is told. Offline: no responder could take it, so the turn is refused with one line and no row is written. The poller heartbeats while its harness runs | must | Phase 2 (states). Phase 3 (poller) |
| F17 | The queue runs without the Mattermost router. With `assistantQueue.enabled` true, wait, heartbeat, ack, release, list, admin, the sweep, and the MCP edge tools work on a hub whose provider is `teams` or `none` and whose `mentionRouter.enabled` is false. Door rules, responder lists, callers, and limits are `assistantQueue` values. Mattermost-only tools keep their 409 on a non-Mattermost hub | must | Phase 1: a chart render with provider `teams`, and a wait that returns an empty list, not 409 |
| F18 | On a door the hub cannot post to, the terminal reply text is stored on the turn row and the door collects it. If the door's request ended first (a Chat pod restart, a Stop), the reply is undelivered: the door shows it ahead of that person's next reply, in whichever conversation they write next, marked with when it was asked. It is on the card when one exists. A reply is never lost because nobody was waiting. The stored reply body is dropped once the door has collected it, or at queue retention if it never is | must | Phase 3 (store). Phase 4 (Pipe) |
| F19 | The responder gets the conversation so far with the turn. The door supplies it: the Pipe sends the earlier messages of that chat, bounded by count and size, and `assistant_turn_get` returns them as untrusted data. A door with a thread the responder can read (Mattermost) keeps using the thread. The hub does not become a second archive of the chat: the copy is dropped when the turn closes | must | Phase 3 |
| F20 | Every accepted turn ends visibly. A turn that no responder can take, that waits unclaimed past `maxQueueSeconds`, or that runs past `maxTurnSeconds`, gets one system notice as its terminal reply and is closed as unanswered (section 8.1). The Pipe stops waiting a minute after the two limits together and shows the same notice. Mattermost mention rows keep today's behavior | must | Phase 3 |
| F21 | The responder is taught the new kind before it is listed on a door: the `mention-reply` skill, the harness prompts, and the poller handle kind `turn` (claim, read, reply with `assistant_reply`, handled). The server holds that order. The wait gives a `turn` row only to a caller that asks for that kind, and a webhook responder is sent one only when its entry on the door lists the kind. A responder listed too early gets nothing | must | Phase 1 (the wait). Phase 3 (the kit) |
| F22 | Only a message the person sent creates a turn. The Pipe answers Open WebUI's own model calls itself, with no call to control-api: title, tags, follow-up suggestions, search and retrieval queries, autocomplete, and any other call that carries `__task__`. The hub Chat profile switches those features off. It also switches off temporary chats, chats with more than one model, notes, automations, memories, the arena model, call mode, sharing, and file extraction and embedding | must | Phase 4. Spike S1 check 5 |
| N1 | Core code names no tenant, no tenant hostname, and no customer project id. Deployment names live in fleet values and in `docs/` | must | `make lint` layering job |
| N2 | No new database service and no new always-on process on the hub beyond the Chat install a flag turns on. New rows go in `mention_queue` and `audit_events` | must | Chart diff |
| N3 | Message text, reply text, attachment bytes, tokens, and webhook secrets are absent from audit events and logs. Audit stores ids, door, responder, byte counts, and outcome. Turn text and files live only on the row and in the inbox prefix, and are deleted at queue retention. The copy of the earlier conversation is dropped when the turn closes, and a reply body when the door has collected it | must | Phase 2 and phase 3 tests |
| N4 | Turn text, earlier messages, and attachment bytes are untrusted data. The inbox does not write them into a system prompt. The harness prompt keeps today's boundary | must | Phase 3 poller test |
| N5 | A per-user rate limit and a per-user daily turn cap apply to every door before a row is claimable. A per-turn time cap (`maxTurnSeconds`) is enforced by refusing `renew` past it. The daily count is stored in Postgres, in the kit's `assistant_rate` table (its section 9.5), so a restart does not reset it and the kit does not add a second table later. Section 8.1 has the defaults. A LiteLLM cap applies only when the responder uses a hub model key | must | Phase 2 (rate, daily cap). Phase 3 (time cap) |
| N6 | A create call with no verifiable hub-admin token is refused and writes no row. The Open WebUI user's email, by itself, is not that token | must | Phase 2 and phase 4 |
| N7 | In-memory dedupe and per-minute windows stay valid only while control-api is one replica, as ADR-011 already requires | must | Documented in the chart comment. No second replica in this work |
| N8 | Webhook HMAC stays `sha256=` over `timestamp.body`, 300-second skew, signing secret unchanged | must | Existing signature test |
| N9 | With all `assistantQueue.*` flags false, the current mention-router, mention-queue, and hub-chat tests pass with no behavior change | must | Phase 1 |
| N10 | The hub does not execute attachment bytes. Size above the configured cap is refused. The object is readable by the claim holder and by the hub admin who sent it, and not by a public URL | must | Phase 6 |
| N11 | An unattended run reaches the hub's MCP and nothing else that can change the cloud, the cluster, or GitHub. A poller that serves a door, and every harness it starts, runs as an OS user that holds four things and no more: the responder client's secret, the harness's MCP sign-in as the hub's assistant account, the harness's model sign-in, and at most a read-only cloud identity (kit AK-D2). It holds no person's own sign-in and cannot read the operator user's files. The harness's shell and file-write tools are off or read-only. The attended harness configuration on a hub VM is never used for an unattended turn. The MCP sign-in is itself authority over the hub-admin catalog. Section 7 says what that leaves open | must | Phase 5 and phase 7 install check |
| N12 | Only a person starts a turn. The hub token, a hub agent, a tenant token, a service account, a bot, and a webhook are refused on the create route. The hub's assistant account is a hub-realm account in `hub-admins`, so it is refused by name as well: fleet values list it, and a turn whose principal is on that list is refused | must | Phase 2 |
| N13 | The token the Chat client presents is good for the door's routes only, and that holds on a control-api that has never heard of the door. The hub Chat client's access token carries the door's own audience and not `control-api`. Control-api accepts that audience on the door's routes only, and there it also requires that the token was issued to the door's client. An older control-api refuses the token everywhere, because it does not accept the audience | must | Phase 2. Spike S1 check 1 |
| N14 | The handle the create call returns is a secret for one turn. It is random, at least 256 bits, returned once, and stored as a hash. It reads that turn's state, responder, and reply and nothing else. It cannot create, claim, or change anything. It stops working when the reply is collected or the row is deleted. The route that takes it is reachable from the hub Chat pod only, and the handle is never logged | must | Phase 2 |
| N15 | The hub Chat install takes its settings from the chart on every start, not from its own database. The registration check compares the stored function with the repository file and fails on a difference, and the install check runs it. Admin access to other people's chats is off | must | Phase 4 |
| X1 | Out of scope: spoke-user assistant, spoke Chat `openclaw/*`, and any HAA route from a tenant realm | | |
| X2 | Out of scope: replacing `controlApi.chat.provider`, `hub_chat_*`, or the Teams wake for `main` | | |
| X3 | Out of scope: moving the webhook responder (Grok Bot) onto the poller | | |
| X4 | Out of scope: the kit PRD's restricted tier, plan approval, and "investigate then execute" gate (question 15) | | |
| X5 | Out of scope: email and Google Chat adapters. The door enum reserves the names | | |
| X6 | Out of scope: flipping a chart default to true. Enablement is a fleet values change a person merges | | |
| X7 | Out of scope: a second poller, or a poller that uses MCP `tools/call` for the wait | | |
| X8 | Out of scope: a chat transcript UI inside the Pulse application. Pulse links to Chat. It is the fallback if spike S1 fails (question 19) | | |
| X9 | Out of scope: this pull request changing code, flags, or fleet values | | |
| X10 | Out of scope: building the Slack adapter or the Teams admin intake. Slack waits for a deployment that uses it. The Teams intake is the kit's unit AX5 and Casey's AK-D3 | | |
| X11 | Out of scope: changing how Mattermost mentions behave (the allowlist, the payload, unanswered rows). That is the kit's unit AX3 | | |

## 6. Architecture

Planned. Nothing in this section is deployed by this pull request.

```mermaid
flowchart LR
  subgraph doors [Door adapters]
    MM[Mattermost intake, unchanged]
    OW[Open WebUI Pipe]
    FX[Fixture adapter]
  end
  subgraph hub [control-api, one hub deployment]
    POL[Human token, hub-admin, rate, daily cap, availability]
    IN[Assistant queue on mention_queue]
    CL[Claim, lease, heartbeat, one terminal reply]
    ST[Stored turn, reply, files]
  end
  subgraph resp [Responders]
    WH[Webhook harness]
    PO[axle-assistant long-poll, runtime user]
  end
  OW --> POL
  FX --> POL
  POL --> IN
  MM --> IN
  IN --> CL
  CL -->|signed POST, ids only| WH
  CL -->|GET /mentions/wait, ids only| PO
  WH -->|assistant_turn_get, assistant_reply| ST
  PO -->|assistant_turn_get, assistant_reply| ST
  ST -->|push: post to the thread| MM
  ST -->|pull: the Pipe collects| OW
```

The queue is per hub deployment, because each hub runs its own control-api and its own database. There is no cross-hub queue. Spoke gateways do not run it. That matches mention-responder D6.

An adapter does three things: turn a native event into an envelope, declare capabilities, and deliver a signal, a progress post, or the terminal reply. The claim functions take a row id and a responder name. They do not import a door's client. Registering an adapter is a module in `services/control-api/src/assistant/` plus a flag. It is not an edit to `mention_queue_ack`.

`controlApi.chat.provider` stays the team surface. A deployment may set that provider to `teams` or `none` and still enable the Open WebUI door. The chart guard that blocks `mentionRouter.enabled` off Mattermost stays.

### 6.1 Authority

The person's token on a new door is checked by the verifier control-api already runs for human principals (section 6.5). The responder's identity stays what it is today. Tool scope does not grow because the text arrived from a Pipe. `assistant_reply` refuses a responder that does not hold the claim, the same way `mattermost_reply` does.

Each door is its own rule, with its own responder list, in the same shape as `mentionRouter.rules[].responders`. The Mattermost rule is not edited by the Open WebUI rule. A webhook responder named on a door is POSTed the ids-only body with the same HMAC. It claims, reads with `assistant_turn_get`, and answers with `assistant_reply`. A non-2xx is a miss, and the next responder on that rule is eligible immediately, which is D2. Grok Bot's current routine does not know kind `turn`, so it stays on the Mattermost rule until that routine handles it. Until then the Open WebUI rule names a poll responder.

A run started from a door has the MCP catalog of the hub's assistant account, and no cloud, cluster, or GitHub login (N11). That MCP sign-in is the run's authority. The kit PRD's restricted tier, when it is built, sits on this same claim and applies to every door. It must not grow a per-door exception.

### 6.2 Envelope `axle.assistant.turn.v1`

The server writes this object. `assistant_turn_get` returns it to the claim holder. It is not sent to a webhook and is not put in a harness environment. The client does not get to set `hub`, `role`, or `capabilities`. Text the user typed is `untrusted: true`.

| Field | Meaning |
|---|---|
| `schema` | `axle.assistant.turn.v1` |
| `turnId` | Server id. Also the row `id` |
| `postId` | The row's idempotency key. `turn:<24 hex>` for a door other than Mattermost. A Mattermost row keeps its native post id |
| `kind` | `turn`, or `mention` when a Mattermost row is read as an envelope |
| `door` | `mattermost`, `openwebui`, `teams`, `slack`, `email`, or `googlechat`. Only the first two exist after this plan. The row's existing `channel_id` and `channel_name` keep their Mattermost meaning, which is why this field is not called channel |
| `conversationId` | The thread or chat the reply belongs to |
| `messageId` | Native id of the user message |
| `actor.principal` | `human:<email>` from the verified token. Empty on a Mattermost row, which still uses the username allowlist |
| `actor.doorUserId` | Native user id. Not an authority |
| `actor.display` | Display string for the reply. Not an authority |
| `text` | At most 8,000 characters. Longer user content is an attachment |
| `textTruncated` | True when the adapter cut `text` |
| `attachments` | `{id, name, mediaType, bytes}`. The id is good only for the holder's download route. It is not an object key or a URL |
| `conversation` | The earlier messages of this chat as the door supplied them, oldest first: `{role, text}`. Bounded by count and size, oldest dropped first. Empty for a door whose thread the responder reads itself |
| `capabilities` | Snapshot of the adapter block at ingest |
| `untrusted` | Always true for user text, earlier messages, and attachments |
| `createdAt` | ISO time |

The wait body and the webhook body stay ids: today's fields plus `kind`, `turnId`, and `door`. `mention_queue_list` does not return text for a `turn` row. Text is one read, `assistant_turn_get`, and only the responder that holds the claim receives it.

A `turn` row is not a `mention` row. The root-post guard, which refuses `mattermost_post` while the caller holds an unhandled mention, does not count a `turn` row: a turn from Chat may ask for a post in a team channel. Turn rows rank with mentions, ahead of routine and event work.

### 6.3 Reply classes, delivery, and follow-ups

| Class | Sets `reply_post_id` | What the person sees |
|---|---|---|
| Signal | No | Mattermost: the eyes reaction that exists today. Open WebUI: a status line that names the responder |
| Progress | No | A short update where `capabilities.progress` is true. Otherwise the update is only on the Planka card |
| Terminal | Yes, then `handled` | One reply. A second terminal call is 409 |

**Delivery is push or pull.** The hub can post to Mattermost, so `assistant_reply` on such a door ends with a post in the thread. The hub cannot post to Open WebUI. There the terminal reply text is stored on the row, and the Pipe, which holds the person's request, collects it and returns it as the answer. The Pipe reads that one turn with a turn-scoped handle the create call returned. The person's token is checked once, at create, because it lives five minutes and a turn can run longer. N14 says what the handle is and what it cannot do.

**A closed tab is not a lost reply.** Open WebUI runs a web chat's request as a task on the server. It keeps running when the tab closes, and the answer is saved to the chat.

**A reply that finds nobody waiting is kept.** A restart of the Chat pod, or Stop, does end the Pipe's request. The reply is then marked undelivered, and the Pipe prints that person's undelivered replies ahead of their next reply, in whichever conversation they write next, each marked with when it was asked. Nothing in the old chat tells the person to write there again, which is why the reply does not wait for that chat. Stopping the stream in Chat does not cancel the turn in v1.

**Long work.** A turn has two clocks (section 8.1). Unclaimed, it waits at most `maxQueueSeconds`. Claimed, it runs at most `maxTurnSeconds`. Past either, it is closed with the notice (F20). The poller stops a harness at 900 seconds today, and a claim lapses at 600 seconds unless it is renewed, so the poller renews it while the harness runs (F10). Work that needs longer does not stay inside the turn. The assistant puts it on a Planka card or a runner, and the terminal reply carries the card link.

**A follow-up is a new reply slot, not a second terminal reply.** When work that left the turn reports back, the report is always on the card. It also goes to the door when the door takes a push, in the same thread. On a pull door it is stored as undelivered and shown at that person's next turn, because Open WebUI has no supported way to add a message to a chat later.

### 6.4 Adapter capabilities

The first two columns are built: Mattermost exists, Open WebUI is this plan. Teams and Slack are the design the contract has to fit. They are not built here (X10), and each needs its own research before a card.

| | Mattermost | Open WebUI | Teams (kit AX5) | Slack (no deployment yet) |
|---|---|---|---|---|
| Delivery | Push | Pull. The Pipe's request runs on the server and outlives the tab | Push. A later send needs the stored conversation reference and the app installed | Push |
| Follow-up after the terminal reply | In the thread | At the person's next turn | In the thread | In the thread |
| Threads | Yes. `root_id` | A chat, not a team thread | Yes. Reply to the activity | Yes. `thread_ts` |
| Streaming | No. Post when done | Status events, then the final text | No. A stream closes at 10 minutes | No |
| Files in | Yes | Yes. The Pipe takes the upload's file id, checks the owner, reads it through Open WebUI's storage, and sends the bytes to control-api. It does not open a path from the request. Extraction, embedding, and file text injection are off on this install | Yes | Yes |
| Claimed signal | Eyes reaction | Status line | Typing activity | A reaction. A bot has no typing indicator |
| Progress | Thread posts, flag-gated | Status events in the open request | One updated activity | Thread posts or one edited message |
| Conversation for the responder | The thread, through `mattermost_get_thread` | Sent by the Pipe with each turn (F19) | The thread, read by the adapter | The thread, read by the adapter |
| Text cap | 8,000 in the envelope. Longer content is a file | Same | Same. A bot message is about 100 KB | Same. A post is kept to 4,000 characters, and a longer reply is split or sent as a file |
| Busy and offline | One line in the thread | Status line, and one line when a turn is refused | One line | One line |
| Proof of origin | Mattermost webhook token and bot socket | The person's hub-realm token, issued to the Chat client for the door's own audience | A signed token from the bot service whose audience is the bot's app id, plus the tenant id | The app-level token on the socket. Socket Mode payloads are not signed. The signing secret is for HTTP delivery |
| Built by | Exists | Phases 2 to 4 | Kit plan AX5, after AK-D3 | A later plan, when a deployment uses Slack |

Degradation is the adapter's job. The responder calls `assistant_reply` with a class. The adapter drops progress when the capability is false and still accepts the later terminal reply.

### 6.5 Identity

| Door | How the hub principal is established |
|---|---|
| Mattermost | Today's username allowlist. Unchanged by this plan. The kit's unit AX3 replaces it with an enrolled-human rule |
| Open WebUI | The person's hub-realm access token, checked by the existing verifier: issuer is the hub realm, group `hub-admins` gives role `hub-admin`, MFA when the hub requires it. The audience is the door's own and the token was issued to the door's client. Control-api accepts that pair on the door's routes and nowhere else (N13). The hub's assistant account is refused (N12). The Pipe's user record is not enough |
| Teams, Slack (later) | The platform's proof of origin, then the sender resolved through the kit's enrollment (`chat_identities`, written from a verified sign-in). Never a fleet map of user ids, a username, a display name, or an email |

A sender who cannot be resolved gets a refusal and no row. Agents, bots, and `from_webhook` posts keep today's ignore rules on Mattermost, and cannot create a turn on any new door (N12).

The hub Chat install admits hub admins only at sign-in. That is a second check, not the authority: control-api still verifies every turn.

### 6.6 Files and URLs

URLs in the text stay text and stay untrusted. The responder fetches a URL itself or does not.

Bytes travel through control-api. The door sends them with the turn. Control-api writes them under a prefix owned by the inbox, with the object client it already has, and the Chat pod holds no bucket credential. The row stores the name, the media type, and the size. Control-api deletes the objects when it deletes the row.

The object client cannot mint a link, and control-api is not public, so nothing in this design is a pre-signed or public URL:

- The poller downloads a claimed turn's files through the MCP edge into that run's job folder before it starts the harness. The harness reads them as files. That works with a read-only sandbox and keeps bytes out of the model's tool results.
- A webhook responder fetches them through the same holder-only route.
- A responder returns a file through `assistant_attachment_put`. The terminal reply names it. The Chat door shows it as a link through hub Pulse, where the signed-in hub admin's session fetches it from control-api.

The inbox prefix, its lifecycle rule, and the control-api identity's access to it are a Terraform change on each cloud. That is a named dependency of phase 6, applied by a person.

Spoke Open WebUI uploads stay in that module's PVC. The hub Chat Pipe sends bytes to control-api, so a responder never mounts the PVC.

### 6.7 Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| Where turns live | `mention_queue` rows of kind `turn`, with a hashed synthetic `post_id` | A second table: a second claim implementation. A rename of the table in v1: every caller breaks at once. `turn:<door>:<native id>` as the key: longer than the 32 characters the queue tools accept |
| Who owns the queue split | This plan builds it once, under the kit's flag name, as the kit's unit AX4 | A second flag and a second set of names beside the kit PRD: two specifications of one subsystem |
| What travels to a responder | Ids only. Text is a holder-only read | A text-bearing webhook body for turns: the kit PRD lists text in the payload as a gap, and it would send the text to a webhook URL before anyone claims. Text in the harness environment: the poller removes it on purpose today |
| Mattermost path | Untouched. A Mattermost row is read as an envelope when asked | Dual-writing the envelope and a `webhookSchema` flag: two more flags on the only working path, for no change a person can see |
| Who delivers | Adapters, behind one reply tool | Teaching each harness the Slack and Teams APIs: a router change on every responder |
| Poller | Extend `tools/axle-assistant` | A new loop that long-polls with MCP `tools/call`: D3 already rejected a second client stack |
| Open WebUI door | A Pipe on a hub-realm install of the existing module, installed the way hub Planka is | Reusing spoke Chat: the realm is `client-{slug}` and the picker lists gateway personas. An OpenAI-compatible endpoint on control-api, added as a plain connection: it needs no code inside Open WebUI and can forward the person's token, but Open WebUI sends a connection only a file's extracted text, never the bytes, and a connection cannot show a status line. Files are the reason for this door. A chat page inside hub Pulse: Pulse already holds the admin's token and could read the inbox directly, which removes the Pipe, the second install, and pull delivery, but it means building a chat UI. Section 6.9 sets the two side by side, and question 20 asks Casey to choose |
| Picker | One model, Hub Admin Assistant. The reply names the responder | One entry per responder slug: the claim ladder, not the person, decides who answers, so a label could name a responder that did not take the turn |
| Hub chat provider | Leave it as the team surface | Overloading it as the HAA door list: Teams hubs could not add Open WebUI without pretending to be Mattermost |
| Availability | Online, busy, offline, told to the person on their turn. A turn nobody answers ends with a notice | A broadcast post on the heartbeat transition: noise. Treating a missing heartbeat as down: contradicts D4 and marks a working poller offline 90 seconds into every run |
| Long jobs | A time budget per turn. Longer work moves to a card. Follow-ups have their own reply slot | Keeping a single `reply_post_id` for every post: the final answer becomes a 409. Holding a chat request open for an hour |
| Tools | Same `GET /me` catalog, plus read, reply, and attachment tools under the claim lock | A Pipe that calls MCP with a service token and no user check: a side door |
| Slack and Teams | Designed here, not built here | Building Slack now: no deployment uses Slack, so there is nowhere to soak it. A second Teams bot in this plan: the kit PRD already owns it, and Casey's decision on it waits on a hands-on test |
| Confining the Chat client's token | Its own audience, accepted on the door's routes only, and the client check there | `control-api` in the audience and a refusal route by route: a route that forgets the check accepts the token, and so does a control-api rolled back to an image from before the door |
| Keeping a claim alive | The poller renews on its heartbeat tick | Leaving it to the model, as the mention skill does: a long turn loses its claim when the model forgets, the turn is closed as unanswered, and the late reply is refused |
| Calls that are not messages | The Pipe answers them itself, and the install switches them off | A second model to take the task calls: this install has no other model. Letting them through and dropping them at control-api: each one still carries the person's token to the create route |
| Regenerate | A new turn | The first turn's reply again: the stored reply is gone once collected, and a person who presses Regenerate wants another attempt |

### 6.8 Relation to the kit PRD

The [kit PRD](hub-admin-assistant-kit-prd.md) is a draft with decided items. This table says which document owns each piece, so nothing is specified twice.

| Piece | Kit PRD | This PRD |
|---|---|---|
| Queue without the Mattermost router | Section 9.3 and plan unit AX4: `assistantQueue.enabled`, works on Teams | Phase 1 builds it under that flag name. AX4 is then delivered by this plan. The kit plan gets a one-line note when this PRD is accepted |
| Provider-qualified ids and `thread:<provider>:<root>` origins | Section 9.3 | Not needed by the Open WebUI door. They arrive with the first chat-platform door, the Teams intake |
| Teams admin intake | Section 9.3 and unit AX5. AK-D3 waits on spike S2a | Not in this plan (X10). When built, it is one more door on this adapter contract |
| Who may wake the assistant | G4 and section 9.4: an enrolled human hub admin, never a username, an agent, or a bot | Every new door meets it from its first turn (F11, N12). Mattermost stays as it is until AX3 (X11) |
| Payload | Section 9.4: ids only on the wire | Turn deliveries carry ids only (F8) |
| Rate limits | Section 9.5: the Postgres table `assistant_rate`, which survives a restart | The daily count is a row in that table. The per-minute window stays in memory (N5, N7) |
| Unattended runs | AK-D1 and AK-D2, decided: no human or elevated credential in an unattended run, and a runtime OS user | N11. A chat turn never reaches a hub VM's own credentials |
| Restricted tier, plans, approval | G5, sections 6 and 7, units AX2 and AX6 | Out of scope (X4). Question 15 asks whether the Chat door ships before it |
| Poller | Section 9.10: `/work/wait`, heartbeat fields, a LaunchDaemon | This plan changes only what kind `turn` needs (F8, F10, F16, F21) and keeps `/mentions/wait` |
| Runtime-user install | Plan unit AX10, behind spike S3. Priced with the kit CLI and the harness matrix | Phase 5a builds the part a door needs: one harness, on macOS and on the Ubuntu hub VMs, after that harness passes spike S3's check. It is a slice of AX10. The kit plan gets a one-line note when this PRD is accepted. Question 22 |

### 6.9 The Open WebUI door and a chat page in hub Pulse

Casey asked for Open WebUI, and this plan builds it. v0.2 named a chat page inside hub Pulse only as the fallback. Two reviews have now added enough to the Open WebUI door that the choice should be made on purpose. Phases 1 to 3 are the same for both, so nothing waits on the answer.

| | Open WebUI door (this plan) | A chat page in hub Pulse (not designed here) |
|---|---|---|
| New parts on each hub | One more app: a pod, a database, a volume, a hostname and certificate, a realm client, secrets, an Application, and a registered function. A person installs them on each hub | None. Pulse already runs there |
| Code inside another product | A Python function inside Open WebUI. It receives each admin's access and refresh tokens, and the Chat admin can edit it | None |
| Identity | A new realm client, a new audience, a rule that confines its tokens (N13), and a handle (N14) | The session Pulse already holds. No new client, audience, or handle |
| Delivery | Pull. Stored and undelivered replies (F18) | The page reads the turn. A late reply or a follow-up shows when it lands |
| Calls that are not messages | Filtered by the Pipe and switched off in the install (F22) | Cannot happen |
| Upgrades | The Pipe leans on function arguments that change between Open WebUI releases | Ships with Pulse |
| Where the conversation lives | Open WebUI's database, for as long as the person keeps the chat | Turn rows in the hub, for the queue's retention unless that is raised for turns. This changes question 16 |
| What is built | Spike S1 and phases 4a and 4b: about USD 85, and the install on each hub | A page with a conversation list, a thread, a composer, upload and download, and markdown. A planning guess of about USD 70, not sized as cards. No install |
| What the person gets | The Chat they know from a spoke: history, search, a phone layout | A plainer page that does one thing |
| Later use | Hub admins could be given model tiers in the same place (F14 leaves that off) | None |

The Pulse page is the smaller design and has less to secure. Open WebUI is the door Casey asked for, and it is the same Chat people already use on a spoke. Question 20 recommends a rule for choosing.

## 7. Risks and guardrails

- **A turn can steer a run that holds the hub admin's catalog.** Until the kit's restricted tier exists, a run started from a door has the MCP tools of the hub-admin role. That includes repository merges, hub Planka and chat writes, and runners. A file or a page the admin hands over is read by that run, and an instruction hidden in it could cause any action the catalog allows. The controls here: only a verified hub admin starts a turn (F11, N12), text, earlier messages, and files are data (N4), the run holds no cloud, cluster, or GitHub login (N11), merges still pass the merge-class check, and a daily cap applies (N5). The residual risk is real. Question 15.
- **The assistant's own sign-in is on the responder's machine.** The harness reaches the hub's MCP through a sign-in as the hub's assistant account, and the poller holds a responder client's secret. Both sit in the runtime user's home. A read-only shell can still read a file, and a run that was steered could put what it read into a reply or a card. N11 keeps people's logins and the cloud off that machine. It does not keep the assistant's own credential away from the assistant. That needs the kit's per-run token (its unit AX2), which is not built. Until then the harness reads files only in its job folder where the harness can be told so. Question 15 (b) is asked with this in view.
- **Hub VM credentials.** The customer hub VMs hold cloud, cluster, and GitHub credentials with approvals off. A poller installed there as it stands would let a chat turn drive them. N11 forbids it, and phase 7 does not start until the runtime-user install is proven in phase 5.
- **Side door.** A Pipe that trusts the email in its user record, or a spoke-realm token, enqueues hub-admin work. N6 fails closed. The spoke module's render test must stay green with the hub flag off.
- **A token with too much reach.** A token for the Chat client that control-api accepted everywhere would make the Chat pod as powerful as the admin. N13 limits it to the door's routes.
- **Functions are code.** An Open WebUI function is Python inside the Chat pod, and an Open WebUI admin can edit it. A function that asks for the token argument receives the person's refresh token as well as the access token. The hub Chat install admits hub admins only, runs one function, and holds no bucket or control-api service credential. Changing the function needs the Chat admin role. The first person to sign in holds that role, and Open WebUI has no setting that changes that or that locks a function's source. On a hub with more than one hub admin, that person could change the function and act with another admin's token. The registration check fails when the stored function differs from the repository file (N15). N13 limits what any token from that client can do.
- **Calls that are not messages.** Without F22, every new chat would start two runs on the hub-admin catalog, and every message one or two more, each counted against the person's daily cap. The filter is in the Pipe and the switches are in the install, so one can fail and the other still holds. The pilot counts create calls against messages sent (section 11).
- **A Chat session that outlives the sign-in.** Open WebUI keeps a person signed in for four weeks by default. The hub realm's session ends within a day, and past that the Pipe gets no token. F5 shortens the Chat session to match, and the Pipe tells the person to sign in again.
- **A file path from the request.** The file list a Pipe receives comes from the browser. A Pipe that opened the path it was given would read any file in the Chat pod for whoever asked, the pod's own secrets included. F13 has the Pipe look the file up by id and check the owner.
- **The handle.** It is a secret that reads one reply and does nothing else (N14). It stands in for the person's token only during the wait, because that token lives five minutes.
- **Reply lost on a pull door.** Open WebUI keeps the request alive past a closed tab, but not past a restart of the Chat pod. F18 stores the reply and shows it later.
- **One responder.** Most hubs will list one. A failed run would leave the turn pending for a week. F20 ends it with a notice.
- **Two specifications of one queue.** Section 6.8 and question 14. If Casey prefers to keep the documents separate, one of them must say which wins.
- **Two reply tools.** `mattermost_reply` and `assistant_reply` share `beginReply`. A row has one terminal slot.
- **A webhook responder that does not know kind `turn`.** It is listed on a door only after it does. If one is listed early, its window lapses and F20 bounds the damage to one notice.
- **Text at rest.** Turn text and files are stored for the queue's retention. The conversation copy and the reply body are held only as long as they are needed. N3. Planka card text is the card, on an allowlisted board. Audit does not copy it. Question 16.
- **Unmetered CLI spend.** Codex and Claude bill the vendor subscription, which control-api cannot see. N5 caps turns and wall-clock. It does not pretend to cap the invoice.
- **In-memory limits.** A second replica would split the per-minute window. This work does not add a replica. ADR-011 already says so.
- **Open WebUI version drift.** The Pipe leans on function arguments (`__oauth_token__`, `__files__`, status events) and on a model capability default, and these have changed between releases. The module pins v0.11.3 and the latest release is v0.13.5. Between the two, the default for preloading file text changed, the layout of the messages a Pipe receives changed (v0.13.1), and a Pipe with no file attached now gets an empty list where it got nothing (v0.12.1). The Pipe has a test against the pinned image, and a version bump re-runs the checks of spike S1.
- **Layering.** Adapter code takes the door from the row. Tests use fixture slugs. Tenant names stay in fleet values and in this document.

## 8. Rollout and verification

Flags live under `assistantQueue` on `charts/axle-hub`. Every one defaults false. `mentionRouter.enabled` is untouched.

| Flag | Default | What it gates |
|---|---|---|
| `assistantQueue.enabled` | false | The queue without the router, the create route, and the new tools. Off means today's behavior |
| `assistantQueue.doors.openwebui.enabled` | false | The Pipe's create call and the hub Chat model |
| `assistantQueue.doors.openwebui.responders` | empty | That door's responder ladder, in the shape `mentionRouter.rules[].responders` has today |
| `assistantQueue.doors.openwebui.clientId` and `.audience` | empty | The realm client and the audience a turn's token must carry (N13). Empty refuses every turn |
| `assistantQueue.assistantAccounts` | empty | Principals that are refused on the create route (N12) |
| `assistantQueue.limits.*` | section 8.1 | Rate, daily cap, the two clocks, context size, file caps |
| `assistantQueue.attachments.enabled` | false | File upload and download |
| `assistantQueue.progress` | false | The progress class. Off means only the terminal reply |

Order:

0. **Spike S1, beside phase 1 and before phase 4.** Source and docs say the Pipe can do what this design needs (Q8, Q9, Q13). The spike shows it on a throwaway install of the pinned image against a test realm, with no merge. Six checks:
   1. Control-api's verifier accepts the token the Pipe receives as a hub admin, with the door's own audience. Three tokens are tried: after a fresh sign-in, after a sign-in that reused the SSO session, and after Open WebUI has refreshed the token.
   2. A reply that takes ten minutes, with the tab closed, is in the chat on return.
   3. With extraction and embedding off and no outbound network, an upload succeeds and the Pipe reads its bytes by file id.
   4. The function is registered from a short admin session inside the pod, and is visible to a hub-admin group only.
   5. One message is one call. A new chat, a chat with a file, and a second message each reach the Pipe once without `__task__`. Regenerate reaches it once more.
   6. When the realm session has ended, the Pipe gets no token and the person is asked to sign in again.

   About a day. If check 1 fails, phase 4 stops: questions 19 and 20.
1. Phases 1 to 3 merge with the flags off: the queue split, the create route with identity and limits, then the read, the reply, and the responder kit. A fixture door proves a turn end to end in tests. They start when the PRD is accepted and do not wait for the spike, because every door needs them.
   - Phase 1b: once phase 1 is pinned, a person turns `assistantQueue.enabled` on at one Teams hub with no door (Tenant A, by question 18). The wait returns an empty list and not a 409, a heartbeat is recorded, and that hub's Teams chat is unchanged. This is the first proof of the queue split on a real hub, well before a door reaches one. Question 23.
2. Phase 4 merges the hub Chat install, the Pipe, and the Pulse nav item, flags off.
3. Phase 5: a person enables the door on the Brightwire hub only, with a poll responder running under a runtime user (N11). Seven days. The checks are in the plan. Rollback is the flag false.
4. Phase 6: files, flag off, then on for Brightwire.
5. Phase 7: the next deployment, as a hand-off to that hub's own fleet repo and its own admin. It includes the runtime-user poller install on that hub's VM. Question 18 asks which hub is next.
6. Phase 8: progress and the long-work card, behind their flag.
7. The chart default stays false (X6).

A person merges each pull request. Control-api and the hub chart are not class `a`. The plan's card lines say `Class: b`.

### 8.1 Limits

Proposed defaults. Each is a chart value under `assistantQueue.limits`, and a deployment may lower it. Question 21 asks Casey to confirm them.

| Limit | Default | Why this number |
|---|---|---|
| Turns a person may start in a minute | 6 | The number the mention router already uses for one author |
| Turns a person may start in a day | 100 | Room for a working day at the chat. Stored, so a restart does not reset it |
| `maxQueueSeconds`: longest wait unclaimed | 900 | One full turn ahead in the queue. Most hubs list one responder, and it takes one turn at a time |
| `maxTurnSeconds`: longest run once claimed | 900 | The poller stops a harness at 900 seconds today. A renew past it is refused |
| How long the Pipe waits | The two above and 60 seconds more | The server has closed the turn by then. The Pipe shows the notice |
| Earlier messages sent with a turn | The last 20, and 32,000 characters in all | Enough for "yes, do that". Each message is cut at the 8,000 characters a turn's own text may have |
| Files on a turn (phase 6) | 5 files, 25 MB each | Documents and screenshots, not archives |
| A stored reply | Until the door collects it. Otherwise queue retention (168 hours) | F18 |
| The handle | Until the reply is collected or the row is deleted | N14 |

## 9. Cost estimate

Planning figures from the size of the cards. They are not measured. v0.1 priced the comparable scope (its phases 1 to 4) at USD 165. v0.2 is higher because the queue split, the stored reply, the conversation read, the hub install, the responder kit, and the runtime-user install were not in that estimate, and lower by the USD 105 of Slack and Teams work that left the plan. v0.3 adds USD 40: the hub Chat profile and the Pipe do more (F22, N14, N15), and the runtime-user install is priced as the slice of the kit's unit AX10 that it is. Each card is re-estimated before dispatch from the previous card's actual spend.

The figures assume the hub coding runner. The 16 most recent runs that hub admins dispatched, from 2026-11-18 to 2026-12-03, failed or timed out (plan section 3.1, Q9). The first card goes to a runner only after a small card has succeeded there. Otherwise it goes to the fallback the delegating skill names, and the figures are re-based on that.

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| This document | one docs pull request | no code | |
| Spike S1 | about USD 20 and a day of a person | one throwaway install, six checks, no merge | |
| Development, phases 1 to 8 | about USD 375 | Phase cards in the plan: 60, 40, 60, 75, 50, 60, 0, 30. Phase 5's card is the runtime-user install. The pilot itself, phase 1b, and phase 7 are a soak, a fleet change, and a fleet hand-off, not axle runners | USD 590 with the spike |
| Run, queue | about USD 0 | Rows and audit events on the control-api database that already runs. No new replica | |
| Run, hub Chat | not measured. Planning figure USD 0 to 20 a month a hub | One Open WebUI pod at the module's request (about 0.1 to 0.15 vCPU and 0.75 to 1 GiB), a 5 GiB volume, and one database on the existing server. The pilot measures it | |
| Install, each hub | not estimated in USD. A person's time | The hostname and certificate, the realm client, the database, the secrets, the Application, the registration, the runtime user with its two sign-ins, and the responder client. Phase 5 records how long it took | |
| A hub Pulse page instead (section 6.9) | a planning guess of about USD 70, in place of the USD 85 of spike S1 and phases 4a and 4b | Not sized as cards. No install on each hub and no Chat pod | |
| Run, files | small | One prefix in an existing hub bucket, deleted at queue retention | |
| Run, model | unchanged | Webhook and CLI spend stay on the subscriptions that answer mentions today. N5 adds a ceiling of turns, not a new model | |
| Cost avoided | not estimated | Time a hub admin spends moving files and URLs through a VM terminal | |

## 10. Open questions for a human

v0.1 asked thirteen questions. v0.2 kept their numbers, said which ones changed, and added six. v0.3 keeps every number and adds four (20 to 23). Each item has a recommended answer, and the plan is written as if Casey accepts it.

**Decision sheet.** These ten decide the design. Everything else in this section is a confirmation that stands unless Casey objects. "Accept the sheet" is a complete answer. So is the sheet with one row changed.

| # | Decision | Recommended | If Casey says no | Status |
|---|---|---|---|---|
| 14 | Build the kit's queue split here, under the kit's names. The Teams intake stays with the kit | Yes | One of the two documents has to say which wins | Decided 2026-12-04: yes |
| 15a | A chat-started run never reaches a hub VM's cloud, cluster, or GitHub logins | Yes | It reverses AK-D1 and AK-D2 of 2026-11-04. The Chat door could then run `az` and `kubectl`, and so could a file it was handed | Decided 2026-12-04: yes |
| 15b | Ship this door on today's hub-admin MCP catalog, before the kit's restricted tier | Yes, for this door only | The door waits for the kit's units AX2 and AX3 | Decided 2026-12-04: yes, this door only |
| 16 | The hub keeps turn text and files for the queue's retention, the earlier messages only while the turn is open, and the reply until it is collected | Yes | Less stored means a responder with no context, or a reply lost on a restart | Decided 2026-12-04: yes |
| 18 | Text, then files, then the second hub. Tenant A before Tenant D | Yes. The card says Tenant D first, so say which | The order of phases 6 and 7 changes | Decided 2026-12-04: Tenant A before Tenant D |
| 19 | Spike S1 gates phase 4. Phases 1 to 3 do not wait for it | Yes | Phase 4 is built on a token path nobody has seen work | Decided in part 2026-12-04: the spike gates the door. The rest was taken as recommended when the build started: phases 1 to 3 did not wait |
| 20 | Which door: Open WebUI, or a chat page in hub Pulse | Open WebUI, if the spike passes all six checks with no workaround. Otherwise the Pulse page | Section 6.9 | Decided 2026-12-04: neither door. See "Accepted, spike reported, build paused" below |
| 21 | The limits in section 8.1 | Yes | Name the number to change | Taken as recommended when the build started on 2026-12-04. Phase 2 enforces these numbers |
| 22 | Phase 5a is the runtime-user slice of the kit's unit AX10, built here for one harness: the Cursor CLI, which the kit plans for Brightwire | Yes | The door waits for the kit's AX10, or the pilot names another harness | Taken as recommended. Not acted on: the build paused before phase 5a |
| 23 | Turn the queue on at one Teams hub, with no door, as soon as phase 1 is pinned | Yes | The queue split is first proven at phase 7 | Taken as recommended. Not acted on: the build paused before phase 1b, and no hub has the queue switched on |

**Decided on 2026-12-04.** The v0.2 review session had asked Casey: "Do you accept the six design-deciding recommendations (questions 14, 15a, 15b, 16, 18, 19)?" He answered "Accept all six" on 2026-12-04, after v0.3 was pushed. The six were put to him in their v0.2 wording, so:

- 14, 15a, 15b, 16, and 18 are decided as recommended. 18 is Tenant A before Tenant D: the question he accepted said that v0.1 and the tracking card put Tenant D first.
- 19 is decided in part. He accepted "the spike gates the build". v0.3 narrowed that to phase 4 and lets phases 1 to 3 start without waiting. Both wordings hold the Open WebUI door for the spike, and that is decided. Whether phases 1 to 3 wait for the spike is open, and the order in section 8 is provisional on it.
- v0.3 added a sentence to 15b and to 16 after the wording he saw: what a yes to 15b accepts about the assistant's sign-in on the responder's machine, and that a reply nobody collects is deleted at retention. Both rows are recorded as decided. The added sentences stand unless he objects.

Rows 20 to 23 were not part of the question he answered. The PRD is not accepted until they and the open part of 19 are answered.

**Accepted, spike reported, build paused: 2026-12-04.** Times are UTC.

- 16:51. Casey merged this document. At 17:16 he told the build session "proceed with the project until complete". The build took that as acceptance. Rows 19, 21, 22, and 23 were taken as recommended. He did not answer them one by one. Row 20 was left to its rule: decide when the spike reports.
- 18:39. Spike S1 reported. Checks 2, 3, 5, and 6 passed as written. Check 1 passed only after the realm's sign-in steps were changed to put an authentication method reference in the token. Without that change, a hub that requires MFA refuses the door's token. Check 4 passed only with a separate realm group for the Chat admin. Without it, the first Chat admin loses the role at the next sign-in, and registration then fails. By the rule in row 20, a workaround means the Pulse page.
- 19:04. A separate session had gone through with Casey whether this project was needed, and it recommended three things. He answered "go". The three, as he saw them:
  1. "Door question (PRD question 20): choose neither door as written, because both are doors to your own assistant. Build the hub-agent conversation page in Pulse instead, as the built-in option when no channel is connected. I have not sized it; the PRD guessed about USD 70 for a Pulse chat page of similar shape."
  2. "Build in flight: let the unit being written now land switched off, then pause the rest of that project. It only matters if you later want to message your assistant from Teams or a phone."
  3. "Before any new PRD: write the operator journey as one page, with the start-here guide as its first deliverable."

**What that leaves.**

- Row 20 is answered: neither door. Phases 4a and 4b are not built. Both doors in section 6.9 reach the hub admin's own assistant, and the admin already talks to that assistant directly on their own machine. What a new hub lacks is a way to talk to the hub agent before a chat channel is connected. That page has no PRD yet. It is not the Pulse chat page of section 6.9, which was a door to the assistant.
- The build is paused after phase 2. Three phases are merged, and `assistantQueue.enabled` is false on every hub: phase 1 (the queue without the router), phase 2 (the create route, identity, limits, and availability), and phase 4c (the Pulse nav item, which shows only when a hub Chat URL is configured).
- Not built: phase 3a (read, reply, the stored reply, and the unanswered notice) and phases 1b, 4a, 4b, 5a, and 5 to 8. Phase 3b (the poller and the skill) was written and is kept as a draft pull request that is not merged.
- Do not enable a door on what is merged. A turn could be created and claimed, and nothing could answer it or close it.
- The rest is worth building only if a hub admin should be able to message their assistant from somewhere other than their own machine, for example from Teams or a phone. Phases 1 and 2 serve any such door: a door's client and audience are configuration, and the code names no product.

**New in v0.3.**

20. **Which door is built.** Section 6.9 sets the Open WebUI door beside a chat page in hub Pulse. Phases 1 to 3 are the same for both. Recommended: keep Open WebUI, as asked, on one condition. If spike S1 passes all six checks with no workaround, build it. If a check needs a workaround, build the Pulse page instead of carrying the workaround on every hub. Decide when the spike reports. Casey may also choose the Pulse page now, which removes the spike and the install on each hub.
21. **The limits.** Section 8.1 proposes 6 turns a minute and 100 a day for each person, 900 seconds to be claimed and 900 to run, the last 20 messages as context, and 5 files of 25 MB. Recommended: yes. They are chart values and a deployment may lower them.
22. **Phase 5a is part of the kit's unit AX10.** The kit plan already has the runtime-user install, behind its spike S3, as one piece of a larger unit. This plan builds only the piece a door needs: one harness, on macOS for Brightwire and on the Ubuntu hub VMs, after that harness passes spike S3's check. Recommended: yes, and the harness is the Cursor CLI, which the kit plans for Brightwire (its step BF3). The tracking card names Claude Code for Tenant A and Codex for Tenant D. Each of those gets the same check before its own phase 7, and the install differs only in the harness command. The runtime user holds two sign-ins that a person makes once: the hub's assistant account for MCP, and the harness's model account.
23. **A queue-only check on a Teams hub.** After phase 1 is pinned, a person turns `assistantQueue.enabled` on at Tenant A with no door, and checks that the wait answers and Teams chat is unchanged. Recommended: yes. It is one fleet change, and it proves the largest unit early.

**New in v0.2. Answer these first.**

14. **This plan builds the kit PRD's queue split, under the kit's names, and leaves the Teams intake to the kit plan.** The kit's unit AX4 becomes phase 1 here. The Teams admin intake stays the kit's unit AX5 and Casey's AK-D3, and is removed from this plan. Recommended: yes. The other choice is two specifications of one queue, and then one document has to say which wins. Decided 2026-12-04: yes.
15. **Authority of a turn started from chat.** Two parts.
    - (a) A chat-started run never reaches a hub VM's own cloud, cluster, or GitHub credentials. The poller runs as a separate OS user that holds, at most, a read-only identity (N11). This is AK-D1 and AK-D2 applied to the new door. Recommended: yes. It means the Chat door does MCP-level work, and Terraform, `kubectl`, and `az` stay at the terminal. Decided 2026-12-04: yes.
    - (b) The Chat door ships on today's hub-admin MCP catalog, before the kit's restricted tier exists, with the controls in section 7. Recommended: yes, for the Open WebUI door, because only a verified hub admin can start a turn there and no agent can. No further door ships on the full catalog without a new decision. The other choice is to wait for the kit's units AX2 and AX3. v0.3 adds what Casey is accepting with a yes: the harness's MCP sign-in as the assistant's account sits on the responder's machine, and a run that was steered could read it (section 7). The kit's per-run token (AX2) closes that. Decided 2026-12-04: yes, for this door only. Casey saw the question without the v0.3 sentence.
16. **What the hub stores for a turn.** The turn's text and files stay until queue retention (168 hours by default), as mention text does today. The copy of the earlier conversation is kept only while the turn is open. A reply body is kept only until the door has collected it. Open WebUI's own database stays the one home of the chat. Recommended: yes. Storing nothing would mean a responder that sees one message at a time and a reply lost whenever the Chat pod restarts. v0.3: a reply nobody collects is deleted at queue retention, not kept until someone does. Decided 2026-12-04: yes. Casey saw the question without the v0.3 sentence.
17. **Slack is designed here and not built until a deployment uses it.** No hub runs Slack, so there is nowhere to soak an adapter. Recommended: yes.
18. **Order after the pilot: text first, then files, then the second deployment. The second deployment is Tenant A, then Tenant D.** Tenant A is the kit PRD's pilot hub (its G7: Tenant A, then Tenant D). It would be the first time the queue runs without Mattermost. v0.1 put Tenant D first. Recommended: Tenant A first, unless Casey wants Tenant D sooner. Decided 2026-12-04: Tenant A, then Tenant D.
19. **Spike S1 gates phase 4.** Source and docs say a Pipe on the pinned image receives the person's token. If the spike shows control-api cannot verify it, phase 4 stops. The choices then are a fix to the realm client's claims, a plain connection that forwards the token (text only, no files), or a chat page in hub Pulse, which already holds the admin's token (question 20). Trusting the email is not a choice. v0.3: the spike has six checks, and phases 1 to 3 do not wait for it, because every one of those choices needs them. Recommended: yes. Decided in part 2026-12-04: Casey accepted the v0.2 wording, "the spike gates the build". The door waits for the spike. Whether phases 1 to 3 also wait is open.

**Changed in v0.2.**

2. **The Pipe must present a hub-realm access token that control-api verifies.** v0.2 adds: the existing verifier does the check, the token is good on the door's routes only (N13), and the spike runs first (question 19). v0.3: the token carries the door's own audience and not `control-api`, so a control-api that does not know the door refuses it. Recommended: yes.
3. **Mattermost is not touched by this plan.** v0.1 kept the username allowlist "when its channel flag turns on". v0.2 has no Mattermost flag: the path stays exactly as it is, and the kit's unit AX3 changes it later. Recommended: yes.
5. **Long work moves to a Planka card, and a late result is a follow-up with its own reply slot.** v0.1 opened a card at 60 seconds. v0.2 gives a turn a time budget instead, and says where a late result goes on a door that cannot be posted to. Recommended: yes.
6. **Responders get ids only, for every turn. Grok Bot stays the Mattermost webhook responder on `axle.mention.v1`. The VM keeps `axle-assistant`.** v0.1 POSTed a text-bearing `axle.assistant.turn.v1` to webhook responders and had a `webhookSchema` flag. v0.2 sends `axle.work.v1` with kind `turn` and no text, and drops the flag. A webhook responder is listed on a door after its routine handles that kind. Recommended: yes. Do not add a poll loop that uses MCP `tools/call` for the wait.
7. **Online, busy, and offline are told to the person on their turn, and a turn nobody answers ends with a notice.** v0.1 defined offline as "no fresh `up`", which would mark a working poller offline during every run, and left an unanswered turn pending. A webhook responder with no heartbeat stays eligible. Recommended: yes. Do not post a broadcast when the heartbeat lapses.
8. **Slack and Teams are out of this plan.** See questions 14 and 17. v0.1 planned Slack over Socket Mode and a second Teams bot. Two facts for whoever builds them: Socket Mode payloads carry no signature to verify, and a second Teams bot is a second app registration and a second app package in the customer's tenant, reached on a public HTTPS endpoint unless the preview socket mode is used. Recommended: yes.
9. **Caps are turns per user per day and wall-clock per turn. The daily count is stored, not held in memory.** LiteLLM spend caps apply only when the responder uses a hub model key. Recommended: yes. The platform cannot see a Codex or Claude invoice.
12. **The hub Chat picker shows one model, Hub Admin Assistant, and the reply names the responder.** v0.1 listed the responder slugs. Raw LiteLLM tiers on that install stay a fleet choice, default off. Recommended: yes.

**Unchanged from v0.1.**

1. **Hub Chat is a hub-realm Open WebUI, linked from hub Pulse, and spoke Chat is left alone.** It is installed the way hub Planka is. Recommended: yes.
4. **One terminal reply, with progress as a separate class that does not consume it.** The claimed signal stays the eyes reaction on Mattermost. Recommended: yes.
10. **`mention_queue_*` stay, and keep working for Mattermost and for routine and event rows. New tools are `assistant_turn_get`, `assistant_reply`, and the two attachment tools.** Recommended: yes.
11. **Spoke users, spoke Chat, and the kit PRD's restricted tier stay out.** Every door gets the mention path's current tool catalog and no extra one. Recommended: yes. Question 15 is the same subject, asked as a risk.
13. **`email` and `googlechat` are reserved enum values with no adapter in this plan.** Recommended: yes.

## 11. Metrics

Counted from audit events, not from a new metrics service. A phase that adds an event adds it to the list the control-api admin audit read can already filter. No message text in the event body.

| Event | What it is for |
|---|---|
| `assistant.turn.received` | Door, turn id, byte count, attachment count |
| `assistant.turn.refused` | Reason: `auth`, `rate`, `daily_cap`, `offline`, `disabled`, `too_large` |
| `assistant.turn.claimed` | Responder, milliseconds since received |
| `assistant.turn.progress` | Responder, turn id. No body |
| `assistant.turn.replied` | Responder, milliseconds since claim. One per terminal reply |
| `assistant.turn.unanswered` | Why: no responder left, or the time limit |
| `assistant.turn.undelivered` | A reply was stored and the door was not waiting |
| `assistant.turn.expired` | Responder that lost the lease |
| `mention.heartbeat` | Already recorded. Availability is derived from it and from open claims, not from a new probe |

The pilot on Brightwire reads these daily. The bar for moving on:

- Every received turn has exactly one of `replied` or `unanswered`. None is left open.
- `unanswered` is zero for turns sent while a responder was online.
- `refused` with reason `auth` is zero for the known hub admins.
- The status line appears within 10 seconds of sending. A turn is claimed within 60 seconds when a responder is online.
- One reply that arrives while the tab is closed is in the chat on return. One turn in flight across a restart of the Chat pod shows its reply at the next turn.
- A Mattermost `@hub-admin-assistant` in the same week still gets one reply.
- Create calls equal the messages the admins sent. No turn comes from a title, a tag, or a follow-up call.
- One turn that ran longer than the claim timeout kept its claim and got its reply.
- The registration check finds the stored function equal to the repository file on each day of the pilot.

## 12. Sources

- `brightwire-ai/axle:docs/adr/ADR-011-mattermost-mention-router.md` — Mattermost router, Teams exclusion, audit, one replica.
- `brightwire-ai/axle:docs/guides/mention-responder-escalation.md` — claim, heartbeat, poller, tool catalog from the server.
- `brightwire-ai/axle:docs/guides/mattermost-mention-events.md` — `axle.mention.v1`.
- `brightwire-ai/axle:services/control-api/src/mention-router.js` — payload, caps, rate, claim timeout, config, sweep.
- `brightwire-ai/axle:services/control-api/src/mention-queue.js` — row, eyes reaction, wait body, one reply, the root-post guard, the 409.
- `brightwire-ai/axle:services/control-api/src/mention-queue-contract.js` — MCP tools and the 32-character `postId`.
- `brightwire-ai/axle:services/control-api/src/mention-responders.js` — 90-second health, 60-second wake, the ladder's end state.
- `brightwire-ai/axle:services/control-api/src/assistant-scheduler.js`, `card-events.js`, `event-missed.js` — hashed ids, the event-only retry.
- `brightwire-ai/axle:services/control-api/src/schema.sql` — `mention_queue`, `card_thread_bindings`.
- `brightwire-ai/axle:services/control-api/src/oidc.js`, `auth.js`, `app.js` — the human verifier and the human route list.
- `brightwire-ai/axle:services/control-api/src/hubchat/index.js`, `hubchat/teams.js`, `config.js` — hub chat providers, the one Teams bot.
- `brightwire-ai/axle:services/control-api/src/cloud/objects/objects.js` — the object client.
- `brightwire-ai/axle:charts/axle-hub/values.yaml`, `templates/_helpers.tpl`, `templates/mcp-axle/edge.yaml` — router values, the provider guard, the edge flag, realm clients, token lifetime.
- `brightwire-ai/axle:services/pulse/lib/nav.ts` — hub nav has no primary Chat item.
- `brightwire-ai/axle:modules/open-webui/module.yaml`, `chart/templates/deployment.yaml` — tenant realm, pinned version, no HAA model.
- `brightwire-ai/axle:docs/runbooks/chat-module.md` — Chat versus Threads, `openclaw/*`, operator registration inside the pod.
- `brightwire-ai/axle:fleet-template/bootstrap/hub-boards.yaml` — the hub install pattern for a module chart.
- `brightwire-ai/axle:tools/axle-assistant/README.md`, `axle_assistant.py`, `guides/grok-bot.md`, `guides/codex.md` — the poller and the harness commands.
- `brightwire-ai/axle:docs/skills/hub-admin/mention-reply/SKILL.md` — the responder's instructions.
- `brightwire-ai/axle:docs/prd/hub-admin-assistant-kit-prd.md`, `docs/plan/hub-admin-assistant-kit-plan.md` — the queue split, the Teams intake, identity, payload, limits, and the runtime user.
- `brightwire-ai/axle:docs/prd/spoke-user-assistant-prd.md` — spoke users.
- The attended per-customer hub VM runbook is not in this repository. Workstation install steps are in `docs/runbooks/hub-admin-kit-install.md`.
- `brightwire-ai/axle:docs/templates/prd-template.md` and `docs/prd/software-factory-module-prd.md` — document shape.
- https://github.com/open-webui/open-webui/blob/v0.11.3/backend/open_webui/functions.py and `utils/oauth.py` at the same tag — `__oauth_token__` for a Pipe, token storage and refresh.
- https://docs.openwebui.com/features/extensibility/plugin/development/reserved-args — what a Pipe receives, including `__files__`.
- https://docs.openwebui.com/features/extensibility/plugin/development/events — status events, no execution timeout for a Pipe, no supported late append.
- https://github.com/open-webui/open-webui/blob/v0.11.3/backend/open_webui/main.py — a web chat's completion runs as a server-side task.
- https://github.com/open-webui/open-webui/blob/v0.11.3/backend/open_webui/routers/openai.py — connection auth types, including the forwarded user token.
- https://docs.openwebui.com/features/extensibility/plugin/functions and `routers/functions.py` at v0.11.3 — functions live in the database and are created through the admin API.
- https://docs.openwebui.com/features/chat-conversations/rag — a connection receives extracted text, not the file.
- https://github.com/open-webui/open-webui/blob/v0.11.3/backend/open_webui/utils/task.py, with `constants.py` and `config.py` at the same tag — which model gets a task call, the `__task__` values, the defaults, the session lifetime.
- https://github.com/open-webui/open-webui/blob/v0.11.3/backend/open_webui/routers/files.py, with `routers/retrieval.py` and `utils/oauth.py` at the same tag — what happens to an upload, a failed token refresh, the first admin.
- https://github.com/open-webui/open-webui/blob/v0.13.5/CHANGELOG.md — what changed for a Pipe after the pin.
- `brightwire-ai/axle:services/mcp-axle/src/server.js` — the poller's three routes on the edge. No renew.
- `brightwire-ai/axle:tools/axle-assistant/guides/claude-code.md`, `codex.md`, `cursor.md` — the poller's client secret and the harness's MCP sign-in are two credentials.
- `brightwire-ai/axle:charts/axle-hub/templates/control-api/networkpolicy.yaml` — who may reach control-api.
- Hub runner list, read through the hub's MCP on 2026-12-03 — the 16 most recent hub-admin dispatches.
- https://docs.slack.dev/apis/events-api/using-socket-mode and https://docs.slack.dev/authentication/verifying-requests-from-slack — Socket Mode payloads are not signed.
- https://learn.microsoft.com/en-us/microsoftteams/platform/agents-in-teams/agent-connectivity and https://learn.microsoft.com/en-us/microsoftteams/platform/agents-in-teams/registering-agent-teams-platform — the HTTPS endpoint, the preview socket mode, one registration and one app package per bot.
- https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages — what a later send to Teams needs.
- Hub Planka card `9000000000000001164` — tracking card for this draft.

## 13. Review disposition (v0.1 to v0.2)

Reviewed on 2026-12-03 against `main` at `7697c62c`. Section 2 of v0.1 was checked row by row: the claims held, except the three corrections marked below.

| # | Finding in v0.1 | What v0.2 did |
|---|---|---|
| R1 | The kit PRD already specifies the provider-neutral queue, the Teams intake, enrolled-human identity, ids-only payloads, and durable limits. v0.1 specified them again with other names and weaker rules, and cited the kit PRD only for its restricted tier | Section 6.8 says which document owns what. Names follow the kit. Question 14 |
| R2 | The queue cannot run on the hubs this is for: config, rules, callers, and the edge flag all depend on the Mattermost router | F17, and phase 1 is the queue split |
| R3 | The hub VMs are attended machines with customer credentials and no poller. "The VM poller claims the turn" was not true, and making it true as written would let chat drive those credentials, against AK-D1 and AK-D2 | N11, the Teams-hub scenario, question 15 |
| R4 | Open WebUI is a pull door. v0.1 delivered "on the stored reply route" and never said where the reply waits, or what happens when the request that carries it is gone | F18, section 6.3 |
| R5 | Each chat message was an isolated turn. The responder had no way to read the conversation | F19, `conversation` in the envelope, sent by the door |
| R6 | A row nobody answers stays pending for 168 hours with no notice | F20 |
| R7 | Offline was "no fresh `up`". The poller is silent while its harness runs, so every turn would mark it offline | F16 |
| R8 | The riskiest assumption, that a Pipe can present a verifiable hub-realm token, was tested in phase 3 after two phases were built | Spike S1 first. Question 19 |
| R9 | A text-bearing webhook body and text in the harness environment reversed two existing rules | F8, ids only |
| R10 | `turn:<channel>:<native id>` exceeds the 32-character `postId` the queue tools accept. As kind `mention`, a turn would trip the root-post guard and `mention_queue_list` would return its text | F1, kind `turn`, section 6.2 |
| R11 | Files were the stated reason for the door and a "should". The design assumed a minted expiring URL the object client cannot make, and a byte stream to a CLI harness | F13 is a must with its own phase. Section 6.6 |
| R12 | The hub install of Open WebUI was a "values switch". The pattern is hub Planka: its own Application, realm client, database, and secrets. Pipe registration is an operator step | Section 6.7, plan phase 4 |
| R13 | The picker listed responder slugs, while the claim ladder picks the responder | F14, one model |
| R14 | Dual-writing Mattermost rows and a `webhookSchema` flag changed the only working path for no visible gain | F4 |
| R15 | The plan verified "the Slack signature" on Socket Mode payloads, which are not signed. No hub uses Slack, so nothing could soak. The second Teams bot was priced near zero and duplicated the kit's unit AX5 | X10, questions 14 and 17 |
| R16 | The responder was never told about the new kind: the skill, the prompts, and the poller's kind handling were not in the plan | F21 |
| R17 | A token for the Chat client would have been accepted on every human route | N13 |
| R18 | Daily caps in memory reset on every restart. "Wall-clock cap" named no enforcement point | N5 |
| R19 | Corrections to section 2: routine ids are hashed, `mentions:wait` is a caller-entry scope and not in `MENTION_QUEUE_SCOPES`, hub nav also lists Model usage and Secrets | Section 2 |

### 13.1 Second review (v0.2 to v0.3)

Reviewed on 2026-12-03 by a session that did not write v0.2. It checked the parts v0.2 added, which had no review of their own, against the code on `main` and against Open WebUI's source at the pin. The v0.2 design holds. These are the gaps.

| # | Finding in v0.2 | What v0.3 did |
|---|---|---|
| R20 | Open WebUI calls the model for a title, tags, follow-up suggestions, and retrieval queries. On an install whose only model is the Pipe, each call would have been a turn: a run on the hub-admin catalog and a count against the daily cap. A new chat would have started two at once | F22, section 2, spike S1 check 5 |
| R21 | A turn that runs past the claim timeout loses its claim unless the model remembers to renew. With F20, the turn is then closed as unanswered and the real reply is refused | F10: the poller renews. Plan units 3a and 3b |
| R22 | `maxTurnSeconds`, the "bounded time" of F20, the daily cap, the context size, and the file caps had no numbers. The Pipe's wait had no end | Section 8.1, question 21 |
| R23 | N13 failed open. A Chat-client token with `control-api` in its audience is a full human token. The plan refused it route by route and tested one route. A control-api rolled back past phase 2 would have accepted it everywhere | N13: the door's own audience. Section 6.7 |
| R24 | G6 and N11 said an unattended run holds no credential that can change anything. It holds the assistant account's MCP sign-in and the responder client's secret, and the first carries the hub-admin catalog | G6, N11, section 7, question 15 (b) |
| R25 | Phase 5a is a slice of the kit's unit AX10, which waits on the kit's spike S3. v0.2 fixed this kind of overlap for the queue (R1) and made a new one, priced at USD 25. The kit's runtime user is a macOS user, and the hub VMs are Ubuntu | Section 6.8, question 22, plan unit 5a |
| R26 | The plan made phases 1 to 3 wait for the spike in two places, and said in two others that only phase 4 does. Every outcome of the spike needs phases 1 to 3 | Sections 3.3 and 8, question 19, the plan's dependency column |
| R27 | The chat page in hub Pulse was a fallback and never a choice put to Casey, though it is the smaller design | Section 6.9, question 20 |
| R28 | The handle the Pipe waits on is a new kind of credential, on a route that takes no token. Nothing said what it may do | N14 |
| R29 | The Pipe would have opened the file path it was given. That path comes from the browser | F13, section 6.4, section 7 |
| R30 | An undelivered reply showed only at the next turn in the same chat. After a restart of the Chat pod, that chat shows a broken reply and nothing asks the person to write there again | F18: the next turn in any conversation |
| R31 | F21 was a rule for people. A poller from before this work treats kind `turn` as a mention | F21: the wait and the webhook entry name the kind |
| R32 | The queue split is the largest unit, and it was first run on a real Teams hub at phase 7. The Brightwire pilot cannot exercise it | Phase 1b, question 23 |
| R33 | Open WebUI keeps a person signed in for four weeks. The hub realm's session ends within a day, and after that the Pipe gets no token | F5, spike S1 check 6 |
| R34 | The first person to sign in to hub Chat is its admin and can edit the function, which receives every admin's tokens | N15, section 7 |
| R35 | The hub Chat pod has no network rule to reach control-api, and nothing gives the Chat client its audience. Unit 4a owned neither file. The Pipe's tests were in no CI job. Four cards ran control-api's tests for changes that do not touch control-api | Plan units 3b, 4a, 4b, 5a |
| R36 | Every code unit is "runner, then a person merges". The 16 most recent runs that hub admins dispatched, 2026-11-18 to 2026-12-03, failed or timed out | Section 9. Plan section 3.1 (Q9) and section 8 |

Not changed, and why. The order of files and the second hub (question 18) stays: one adoption for each hub is cheaper than two. Regenerate is a new turn and counts against the daily cap. An earlier turn's file is not sent again with a later turn: the person attaches it again, and the reply says so when it matters.

## 14. Changelog

- 2026-12-04 — Accepted, then paused. The build started on Casey's word and took rows 19 and 21 to 23 as recommended. Spike S1 reported two checks that pass only with a workaround. Casey answered question 20 with neither door and paused the build after phase 2. Section 10 records it, with what is merged and what is not. No design change. Docs only.
- 2026-12-04 — v0.3, decisions recorded. Casey decided sheet rows 14, 15a, 15b, 16, and 18 as recommended, and row 19 in the v0.2 wording he was shown (the spike gates the build). Open: rows 20 to 23, and whether phases 1 to 3 wait for the spike. No design change. Docs only.
- 2026-12-03 — v0.3. Second review. Only a real message creates a turn (F22). The poller keeps the claim alive. Limits have numbers (8.1). The Chat client's token has its own audience (N13). The handle is specified (N14). N11 says what a responder holds. Phase 5a is named as a slice of the kit's AX10. Phases 1 to 3 no longer wait for the spike, which has six checks. A queue-only check on a Teams hub is added. Section 6.9 compares the Open WebUI door with a hub Pulse page. Questions 20 to 23 and a decision sheet added. Estimate USD 395, cap 590. Docs only.
- 2026-12-03 — v0.2. Review revision. Aligns with the kit PRD, adds the queue split, pull delivery, conversation context, the unanswered notice, availability states, the runtime user, ids-only delivery, files as a must, and spike S1. Removes Slack and Teams from the plan. Questions 14 to 19 added. Docs only.
- 2026-12-03 — v0.1 draft. Docs only. No flag and no code.
