# Hub-to-spoke conversation

How the hub sends one agent turn to a spoke persona and gets the reply back, what the spoke sees, and how to
use it to verify a change on a spoke. Verified end to end on 2026-10-19 (two customer spokes, 18 s and 24 s,
exact expected two-line reply). Design: `docs/prd/hub-admin-mcp-conversations-prd.md`,
`docs/plan/hub-admin-mcp-conversations-plan.md`. Identity: `docs/runbooks/hub-agent-identity.md`. Chat mode bot:
`docs/runbooks/spoke-hub-agent.md`.

## Path

1. **Caller.** A hub admin's assistant calls Axle MCP `hub_conversation {slug, persona, message}` (`mode`
   where the deployed tool offers it). A hub agent calls `control_api_request POST /api/conversations
   {slug, persona, message, onBehalfOf}`; it may target a spoke only and must name the person it acts for. `message` is 1–8000 characters.
2. **Control API** (`services/control-api/src/conversations.js`). Checks the persona against the spoke roster
   (`unknown_persona`), then the spoke's hub agent identity (`hubAgentIdentity.state: ready`, `killSwitch:
   false`; otherwise 403 `identity_not_ready` before anything is posted). Posts the brief in the hub Mattermost
   channel as the Hub Admin Assistant (`[assistant] <message>`), stores the conversation row, audits
   `conversation.opened` on the hub stream, and creates a directive on the spoke:
   - mode `turn` (default): `run-turn` with rule `CONVERSATION`, ticket = conversation id;
   - mode `chat` (Mattermost spokes with `gateway.channels.mattermost.hubAgent`): `chat-turn`.
3. **Spoke sidecar** (`services/sidecar/src/handlers.js`). Runs ONE agent turn through the gateway `agent` RPC
   on the named persona: session `agent:<persona>:card:<conversationId>`, `timeoutSeconds` 600 plus grace,
   the seat's own model, `deliver: false`, `messageTool: false`. Audits `sidecar.run-turn.accepted`, then
   posts the result. In chat mode the sidecar posts as the spoke's Hub Agent bot in `<team>/hub`, mentions
   the persona bot and collects its posts (visible to the spoke's people).
4. **Relay.** On completion the Control API posts the reply in the same hub thread, as the Hub Admin
   Assistant: `**<persona>** (spoke <slug>):` then the reply (or the directive's error text). An empty reply
   is stored and not posted. On a Teams spoke with `gateway.channels.msteams.hubNotices` set, every
   turn-mode conversation (hub admin or hub agent) is followed by a `hub-notice` directive: one note in that
   Teams channel naming the brief and the outcome, visible to the customer. Chat mode gets none.

## What the spoke sees

The turn runs as the hub agent, not as a person: actor `hub-agent`, identity `hub-agent-<slug>`, audit reason
`Hub agent (<name>) for <person>` (`<name>` is `Assistant` for the hub admin's assistant, else the hub persona).

| Limit | Effect |
|---|---|
| Teams tools | every one refused: "The hub agent cannot use Teams tools" |
| SharePoint | read-only site and drive metadata, plus the allowlisted runner fetch into `site/media/` |
| Message tool | none (`messageTool: false`): the turn cannot post into a Teams or Mattermost channel |
| Time | 600 s; a longer turn is aborted (`directive.failed`, `killed: true`) |
| Concurrency | directives run one at a time per tenant lane; one conversation per spoke at a time |

A conversation turn cannot prove a channel tool. Mode `turn` disables the message tool and uses a
conversation session. On a spoke the tool list is the persona pack allowlist, with `sessions_send` denied.
Mode `chat` posts in Mattermost and is refused on a Teams hub. Channel-tool checks use
[Spoke verification](#spoke-verification) below. A check that no sanctioned tool can run (a signed-in
person's Microsoft identity, delegated mail or files) is a hub `support` request naming that missing
capability. A person does not run the check.

## Audit fields

Hub stream (`GET /api/tenants/hub/audit`): `conversation.opened` (persona, slug, conversationId, threadId,
sessionKey, hubAgentAudit), `conversation.run_turn_failed`, `conversation.hub_notice`.

Spoke stream (Axle MCP `tenants_audit {slug}`, or `GET /api/tenants/<slug>/audit`, scope `audit:read`):

| Event | Subject | Data |
|---|---|---|
| `directive.created` | directive id | `type`, `reason` (the hub agent line), `ticket` = conversation id |
| `sidecar.run-turn.accepted` | directive id | `runId`, `agent`, `sessionKey`, `model`, `timeoutSeconds` |
| `directive.done` / `directive.failed` / `directive.timed-out` | directive id | `result`: `reply`, `tools` (the tool list the turn had), `status`, `usage.cost`, `durationMs`, `sessionKey`, `stopReason` |

Find the directive: `?event=directive.created&limit=20`, row whose `data.ticket` is the conversation id. Then
`?q=<directive id>` lists every event for it. `tenants_requests {slug}` shows any support request the turn filed.

## Verification recipe

1. Canary spoke first (ADR-017). Tenant A is the feature testbed; the roster canary is the spoke ADR-017
   names. Customer spokes after the canary passes, read-only brief, no
   customer-visible side effects. Check the spoke's `gateway.channels.msteams.hubNotices` first: when it is
   on, the brief's first 300 characters and the reply's first 500 appear in that Teams channel.
2. Brief: say it is a test, give the exact expected output, name the tools to use or "no tool calls", and add
   "Do not file a support request for failures; report them in your reply. Do not post anywhere."
3. One test per turn. Read `directive.done`: pass when `reply` matches. A current image relays assistant
   text, and when a successful conversation turn ends on tool calls with no text it relays a short note
   that the turn had no text reply (a tool call is not the reply). `reply: null` on an older image is that
   tool-only ending, or a turn that filed a support request and stopped. A by-design refusal is not a
   regression; without the brief line the agent may file one anyway (it happened on 2026-10-19).
4. Record on the Planka card: directive id, conversation id, reply, tools, `usage.cost`, `durationMs`.
   Expect 0.02–0.40 USD per turn.

The hub agent procedure is `docs/skills/hub-agent/spoke-verification/SKILL.md` (pack skill
`spoke-verification`; `spoke-acceptance-test` defers to it). The hub-admin recipe is
`docs/skills/hub-admin/spoke-acceptance/SKILL.md`. A conversation turn is not the channel-tool check.

## Spoke verification

A hub agent (Carlos `main`, or a board-owner seat) calls `control_api_request`:

`POST /api/tenants/<slug>/verify-turns` with `{ persona, surface, channel, message, onBehalfOf, expectTool? }`.

Hub-agent kind only. Humans, the hub token, a tenant token, and a raw `POST /directives` of type
`verify-turn` are refused. No new scope. The route does not post to Mattermost and does not insert a
conversation row. It returns 202 `{ directiveId, slug, persona, surface, channel, expectTool, status }`.

The spoke sidecar lists that persona's sessions, picks the existing channel session for `surface` and
`channel` (a channel id or a display name; the persona id is not a match), and reads `tools.effective`
on that session. When `expectTool` is absent from that inventory the directive finishes without a turn
(`passed: false`, `turnRan: false`). When it is present, one gateway `agent` turn runs on that same
session: `deliver: false`, no tool allowlist, no model override, message tool left on. A call to the
message tool sets `channelPostAttempted` and `passed` false. Tool calls come from gateway `agent` events
with `stream: tool`. If those events are missing, `passed` stays false.

Read `GET /api/tenants/<slug>/directives/<directiveId>` (`telemetry:read`) or `directive.done` on the spoke
audit (`audit:read`). Report the check done only when `toolPolicySource` is `channel-session`, the
expected tool was present and called, `channelPostAttempted` is false, and `passed` is true. A check that
names a reply string also needs that string in `expectToolReply`.

The message is appended to the live channel session and is not posted. Keep it short and free of customer
data. For the stamp window, gateway traffic on that session is attributed to the hub agent. Private
delivery of `sessions_send` is in the prompt; a later announce by the other seat is not `channelPostAttempted`.

Audit: hub stream `verify_turn.opened` (persona, slug, surface, channel, expectTool, directiveId,
hubAgentAudit). Spoke stream `directive.created` / `directive.done` with `type: verify-turn`, and
`sidecar.verify-turn.finished` (no prompt). Design: `docs/plan/spoke-verify-turn-plan.md`.

## Posting to the spoke Axle Teams channel

Not possible through a conversation turn: the turn has no message tool and Teams tools refuse the hub agent.
Two other paths post there, both as the spoke's own Teams bot in the channel named by
`gateway.channels.msteams.hubNotices.target`:

- the `hub-notice` that follows a turn-mode conversation on a spoke with `hubNotices` enabled
  (`docs/runbooks/spoke-hub-agent.md`);
- an announcement (card HA10): `POST /api/tenants/<slug>/announcements`, Axle MCP `tenants_announce`,
  the text verbatim with a `Brightwire: ` prefix, reusing the `hub-notice` directive; hub-admin, the hub token,
  or a hub agent with `announcements:post`; 10 per spoke per 24 h. Recipe:
  `docs/skills/hub-admin/axle-announcements/SKILL.md`. Live on the hub since 2026-10-19 (Control API and Axle MCP
  dev-631254f or later); verified on tenant-c and tenant-d.

On a Mattermost spoke (no Teams target, `gateway.channels.mattermost.hubAgent.enabled`), the same endpoint issues a
`hub-agent-post` directive instead: the spoke sidecar posts the text as the Hub Agent bot in the Hub Agent channel
(`hubAgent.team` / `hubAgent.channel`, default the bot's first team and `hub`), with `props.axle_directive` set so a
re-dispatch does not post twice. No persona is @mentioned, so no agent turn runs.

An announcement is a one-way post, not a test: replies to it reach the spoke's `main` and do not come back to the
hub.
