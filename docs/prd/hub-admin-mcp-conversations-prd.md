# Hub admin conversations: product requirements

| Field | Value |
|---|---|
| Status | draft (P0 research) |
| Author | Cursor, 2026-10-01, against main `538e20b` |
| Critic | Not yet reviewed. Review requires a different model family and session |
| Plan | [Hub admin conversations plan](../plan/hub-admin-mcp-conversations-plan.md) |
| Date | 2026-10-01 |
| Cost estimate | Development USD 120 planning allowance, cap USD 180. Human review under 2 hours. Run cost inside the existing chat notifier (section 9) |
| Parent | [Human role ladder](human-role-ladder-prd.md); [MCP decision surface](operator-mcp-decisions-prd.md); ADR-006; ADR-010 |
| Companions | `services/control-api/src/directives.js`; `services/control-api/src/chat.js` |

## Authorship update (2026-10-06)

The hub thread opened by `hub_conversation` is posted as the Hub Admin Assistant Mattermost account (`HUB_MATTERMOST_ASSISTANT_TOKEN`). It is not posted as the signed-in hub admin. The brief still carries the `[assistant]` marker. The server does not append a footer. Current operator instructions are [Hub Mattermost on Axle MCP](../runbooks/axle-mcp-hub-mattermost.md). Sections below are the 2026-10-01 requirement and still say the brief is authored as the hub admin.

## Reply authorship (2026-10-08)

The persona reply is posted in the same hub thread. A hub persona listed in `hubMattermost.personaAccounts` posts as that persona's own hub Mattermost account, after the account is confirmed as a member of the channel. A spoke persona does not use a hub persona's token, even when the persona id matches. A persona with no hub account is relayed by the Hub Admin Assistant. The first line names the persona (`**<persona>** (hub):` or `**<persona>** (spoke <slug>):`). The platform bot is not the author of that relay. Operator steps are the runbook section Persona replies.

## Spoke Hub Agent chat turns (2026-10-08, v0.3)

Casey 2026-10-08: every spoke Mattermost has a **Hub Agent** account for hub-to-spoke conversation. The hub admin and the Hub Admin Assistant act as that account to talk to a spoke agent where the spoke's people can see it, and to test chat behavior end to end. The Control API `run-turn` stays the primary hub-to-spoke path (G3, F5).

**Why `run-turn` alone is not enough.** A `run-turn` is not a channel turn: the card session has no `message` tool (`disableMessageTool`), no inbound mention, no thread. It cannot show the exchange to the spoke's people and it cannot test threading, mentions or new posts. The 2026-10-08 test from a card session could not post at all.

**Verified on Brightwire (2026-10-08).** A `hub-agent` bot (user created with mmctl local mode, converted with `user convert --bot`) authenticates with `EnableUserAccessTokens=false`, is exempt from the server's MFA enforcement, and its @mention starts a normal turn for `antonio-admin`. Test A (new thread in the same channel): new root `root_id=""` plus a confirmation reply. Test B (Town Square of another team) exposed the `channel:<name>` first-team bug fixed in an earlier change.

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| H1 | Each spoke with the Mattermost channel has one bot `hub-agent` ("Hub Agent"), a member of the spoke's primary team and of a `hub` channel. Its token is a tenant secret (`tenant--<slug>--MATTERMOST_HUB_AGENT_TOKEN`) and never leaves the spoke gateway pod | must | Bot exists; the token is in Secret Manager and the pod's `gateway-tokens`; no tool result, log or audit row contains it |
| H2 | `hub_conversation` takes `mode`: `turn` (default, today's `run-turn`) or `chat` (spoke Mattermost only, on a Mattermost hub). `chat` issues a `chat-turn` directive on the spoke. On a Teams hub (2026-10-23, plan unit A11) turn mode is supported: the thread is the hub bot's root post in the ops channel and the reply is the bot's relay in that thread; chat mode is not | must | `mode: chat` on a Teams-only spoke, on the hub, or on any target from a Teams hub is refused with a clear error (`chat_mode_unavailable`) |
| H3 | The spoke sidecar executes `chat-turn`: posts as Hub Agent in the `hub` channel (or a named `<team>/<channel>`), mentioning the persona's bot, with the line `[hub admin <email>]` or `[assistant]`; then collects the persona's posts for that turn (replies in the thread and any new roots in the spoke's channels) until idle or timeout | must | Result lists every persona post with channel, post id, `root_id`; a timeout returns what arrived |
| H4 | The hub thread gets the reply as today (persona relay), plus links to the spoke posts | must | A hub admin reads the whole exchange in the hub thread and can open the spoke thread |
| H5 | Audit: person, client, persona, spoke, hub thread id, spoke post id | must | One chat turn reconstructs from audit |
| H6 | Provisioning is one platform operation per spoke (create bot, team and `hub` channel membership, persona bots in `hub`, token to Secret Manager) | must | Runbook plus script now; a platform job later (debt) |
| H7 | Teams spokes: no Hub Agent user. A hub-to-spoke `run-turn` that a person should see is followed by a short note from the spoke's own bot in the tenant admin channel (what the hub asked, what was done) | should | Phase 3; needs no Microsoft 365 user |
| H8 | Platform tests use `chat` mode on a dedicated `agent-tests` channel | should | The admin seat runs threading and mention tests without a human |

| Decision | Chosen (default, Casey may change on the Planka card) | Alternatives |
|---|---|---|
| D1 Account type | Bot account | Regular user: blocked by MFA enforcement and needs personal access tokens |
| D2 Where chat turns happen | Public `hub` channel in the spoke's primary team; spoke admins may make it private | Each persona's DM (invisible to other people); Town Square (noise) |
| D3 Who executes | Spoke sidecar (same pod network as the gateway, token stays on the spoke) | Control API calls spoke Mattermost directly (needs cross-namespace egress and the token on the hub) |
| D4 Teams | Spoke bot note after a `run-turn` (H7); a Microsoft 365 test user only where a customer consents. A Teams hub (PRD D9, plan unit A11, 2026-10-23): the hub thread is posted by the one hub bot through the Bot Framework (`controlApi.chat.provider: teams`), turn mode only, every persona reply a `**<persona>** (hub):` relay by that bot | Graph posting as a licensed user in every tenant; one Teams bot per hub persona |

## 1. Problem and goals

A hub admin's assistant will put a hub agent on a feature or a migration. The Control API can already deliver a bounded turn to a persona on another OpenClaw gateway. That delivery is not a place a person can read. Hub agents talking to spoke agents in production can keep using that API. When the caller is a hub admin through the MCP server, the same exchange has to appear in Mattermost.

| Goal | Evidence of success |
|---|---|
| G1 The hub admin can see the assignment | A hub admin's assistant sends a feature or migration brief to one hub agent, and a Mattermost thread shows that brief as the hub admin and the agent's reply in the same thread |
| G2 The post is the person | The hub admin's line is authored as that person, with an assistant marker. It is not a new bot |
| G3 Production agent traffic stays on the API | A hub agent waking a spoke agent through the existing turn path does not have to open a Mattermost thread |
| G4 Teams waits | No Teams post is required for this increment |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Product roles | Spoke user, spoke agent, spoke admin, hub agent, and hub admin. Hub admin is the only hub person. The assistant is that person | `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md`; `brightwire-ai/axle#572` |
| Cross-gateway turn | `run-turn` is a directive. It names a persona, a session key, a message, and a correlation id. It runs on the gateway that owns that persona. It is not a session shared by two gateways | `brightwire-ai/axle:services/control-api/src/directives.js` |
| Who may issue a turn | A hub-agent persona with the matching directive scope, or the hub token. A human principal does not receive `directives:*` | `brightwire-ai/axle:services/control-api/src/scopes.js`; `brightwire-ai/axle:services/control-api/src/app.js` |
| Same-gateway agent talk | The hub gateway can allow `sessions_send` between personas. That does not cross to a spoke gateway | `brightwire-ai/axle:docs/prd/gateway-templates-prd.md` |
| Hub chat posts | The Control API posts as one bot into one channel. Callers see budget, request, and runner notices. The bot is not a person | `brightwire-ai/axle:services/control-api/src/chat.js` |
| Person's own chat | A local helper may use the person's own credential and must show an assistant marker. The personal token is not given to the MCP edge | `brightwire-ai/axle:docs/prd/it-operator-prd.md` F15 |
| MCP edge | Advertises reads. It has no conversation tool and no chat post | `brightwire-ai/axle:services/mcp-axle/src/edge.js` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Can two gateways share one OpenClaw session? | No. A `run-turn` starts or resumes a session on the gateway that owns the persona. A conversation id in the Control API correlates the turns | answered |
| Q2 | Does production hub-agent to spoke-agent traffic need Mattermost? | No. That path stays on the Control API. Mattermost is required when the caller is a hub admin through the MCP server | answered |
| Q3 | Is Teams in this increment? | No. Mattermost first | answered |
| Q4 | Who is the author of the hub admin's line? | The hub admin, with an assistant marker. The model never receives the credential. The Control API posts | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — hub admin inherits hub-agent acts; the assistant is the person.
- `brightwire-ai/axle:services/control-api/src/directives.js` — `run-turn` shape, session key, one gateway.
- `brightwire-ai/axle:services/control-api/src/chat.js` — one bot, one channel.
- `brightwire-ai/axle:services/control-api/src/scopes.js` — humans do not hold directive scopes.
- `brightwire-ai/axle:docs/prd/it-operator-prd.md` — F15, person's credential and assistant marker.
- `brightwire-ai/axle:docs/prd/gateway-templates-prd.md` — `sessions_send` stays inside one gateway.
- `brightwire-ai/axle:services/mcp-axle/src/edge.js` — no conversation tool today.

### 3.3 Exit

`plan_ok`. The visible record for an MCP assignment is a Mattermost thread. The cross-gateway delivery stays `run-turn`. Teams and production agent-to-agent mirrors are out of this increment.

## 4. Users and scenarios

The person is a hub admin. The assistant is signed in as that hub admin. The hub admin asks the assistant to put one hub agent on a feature or a migration. The assistant calls the MCP conversation tool. Mattermost shows a new thread: the brief is authored as the hub admin and marked as sent by the assistant, and the hub agent's reply is in that thread from that agent's existing bot. The hub admin can read it without opening the Control API.

A hub agent later wakes a spoke agent to check a deployment. That wake is a `run-turn`. It does not open a Mattermost thread unless a hub admin's MCP session is the caller.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | A hub admin's MCP session can send a brief to one named hub persona. The tool is typed. It is not a shell and not an arbitrary route | must | The edge advertises one conversation tool. An unknown persona is refused |
| F2 | The call creates a conversation id, delivers a `run-turn` to that persona's gateway, and returns the id | must | The persona session key and the conversation id are correlated. Two gateways do not share a session store |
| F3 | The hub admin's brief is posted to Mattermost as that person, with an assistant marker, in a new thread for that conversation | must | The post's author is the hub admin. A reader can tell the assistant sent it. The model output does not contain the credential |
| F4 | The persona's reply is posted into the same thread by that persona's existing bot | must | The reply is not authored as the hub admin |
| F5 | A `run-turn` whose caller is a hub agent, with no hub-admin MCP session, does not require a Mattermost thread | must | An existing sweep or ticket turn still completes with chat notifications unchanged |
| F6 | Spoke targets use the same tool and the same thread rule when the caller is the hub admin. The spoke gateway receives a `run-turn`. The thread is on the hub | must | A hub admin can address one spoke persona and read the exchange on the hub |
| N1 | The personal credential is stored for the Control API poster and is never returned to the MCP client | must | Tool results and audit rows contain no token |
| N2 | Audit includes the hub admin, the client, the persona, the conversation id, and the Mattermost thread id | must | One assignment can be reconstructed from the audit id |
| X1 | Out of scope: Microsoft Teams | | A later increment (v0.3 H7 adds a spoke-bot note) |
| X2 | Out of scope: a bot that stands in for the hub admin | | F3 |
| X3 | Out of scope: mirroring every production hub-agent to spoke-agent turn | | F5 |
| X4 | Out of scope: deleting the code role `operator`, the confirmation page, and file-grant enforcement | | Those are separate increments |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| Delivery | Existing `run-turn` | A shared OpenClaw session across two gateways. Session stores are per gateway |
| Visibility | Mattermost thread per MCP conversation | Leaving the exchange only in the Control API. The hub admin cannot watch it there |
| Author of the person's line | The hub admin, posted by the Control API, assistant marker on the text | A new bot named for the hub admin. That is a second person. Handing the personal token to the model breaks F15 |
| Production agent traffic | Unchanged `run-turn`, no required thread | Mirroring every agent wake into chat |
| Teams | Later | Blocking Mattermost on a second client |

## 7. Risks and guardrails

| Risk | Guardrail |
|---|---|
| The personal token appears in a tool result or log | N1. The MCP client sends a conversation call, never a token |
| Production turns start opening threads | F5. The mirror runs only when the caller is a hub-admin MCP session |
| The agent's reply is posted as the hub admin | F4. The reply uses the persona bot |
| A spoke with no chat of its own is invisible | F6. The thread is on the hub |

Rollback stops the conversation tool. Existing `run-turn` and the one-bot notifier keep working.

## 8. Rollout and verification

| Step | Proof |
|---|---|
| Hub admin, through a launch client, assigns one hub persona a feature or migration brief | A Mattermost thread exists. The first post is the hub admin with the assistant marker. The reply is the persona's bot |
| A sweep `run-turn` runs with no MCP session | No new thread |
| A hub admin addresses one spoke persona | The spoke receives a `run-turn`. The thread is on the hub |

This document does not authorize a deploy by itself. The plan names the cards.

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 120 | Five cards in the plan, each a planning allowance of about USD 20–30, in the same range as a single decision-tool card in the parent plan | USD 180 |
| Human review | Under 2 hours | One hub admin reads one Mattermost thread from the acceptance test | — |
| Run cost | No new monthly line | One extra thread and two posts per assignment, on the chat service the Control API already uses | — |
| Cost avoided | — | None claimed | — |

## 10. Open questions for a human

None. Teams waits. Production agent traffic stays on the API. MCP assignments are visible in Mattermost as the hub admin.

## 11. Sources

- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — hub admin and the assistant.
- `brightwire-ai/axle#572` — role ladder.
- `brightwire-ai/axle:services/control-api/src/directives.js` — `run-turn`.
- `brightwire-ai/axle:services/control-api/src/chat.js` — one bot, one channel.
- `brightwire-ai/axle:services/control-api/src/scopes.js` — humans lack directive scopes.
- `brightwire-ai/axle:docs/prd/it-operator-prd.md` — F15.
- `brightwire-ai/axle:docs/prd/gateway-templates-prd.md` — same-gateway `sessions_send`.
- `brightwire-ai/axle:services/mcp-axle/src/edge.js` — reads only.
- ADR-006 — cloud commands stay on the person's machine.
- ADR-010 — human principal.

## 12. Changelog

- 2026-10-01 — v0.1 draft. MCP assignments from a hub admin are visible in Mattermost as that person. Production agent-to-agent turns stay on `run-turn`. Teams waits.
- 2026-10-08 — Reply authorship. A hub persona with a configured hub account posts as that account. A persona with no hub account, including every spoke persona, is an attributed assistant relay. A persona does not post as another persona.
- 2026-10-08 — v0.3 Spoke Hub Agent chat turns: one `hub-agent` bot per spoke Mattermost, `hub_conversation` `mode: chat` executed by the spoke sidecar as `chat-turn`, visible in the spoke `hub` channel and relayed to the hub thread; Teams gets a spoke-bot note (H7). `run-turn` stays the primary path.
