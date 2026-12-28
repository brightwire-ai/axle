# Spoke verify turn

Hub agents own spoke verification. A check named on a PR or a card is run by Carlos (`main`) or a board-owner seat, through the Control API, on the seat's real channel tool set. It is not handed to a person and it is not gated on a Mattermost post.

Incident: Hub Mattermost `#your-org-ops` thread `bed6h693hbdftm6k94mrs193fa`, 22–23 Oct 2026, after an earlier change removed the `xai/grok-4.7` tool clamp. The check was that `santiago-sales` calls `sessions_send` to `main` in `#sales` and gets a reply. `hub_conversation` mode `turn` only recorded the Planka tool list. The follow-up was a fresh session. The check stopped at "someone needs to mention Santiago."

## Finding

No existing path runs a spoke seat with its channel tool set without posting.

| Path | What the seat gets | Why it is not this check |
|---|---|---|
| `POST /api/conversations` and `hub_conversation` mode `turn` | `run-turn`, rule `CONVERSATION`. The Control API still sends `RUN_TURN_DEFAULTS.toolsAllow`. On the spoke the sidecar (#975) uses the persona pack allowlist when the pack has one, and still denies destructive tools and `sessions_send` / `sessions_spawn`. `disableMessageTool: true`, `deliver: false`, session `agent:<persona>:conversation:<id>` | The turn is not the channel session, and `sessions_send` is not on the list the turn had. The call also posts a hub chat brief. |
| mode `chat` | `chat-turn` as the spoke Hub Agent bot, `@` mention of the persona | A real channel turn, and a Mattermost post. |
| raw `POST /api/tenants/:slug/directives` type `run-turn` | Not in `DIRECTIVE_SCOPE` for a hub agent | Hub agents cannot mint it. The hub token can. A non-conversation rule stays on the Planka allowlist. A `CONVERSATION` rule is the row above. |

`tools.effective` (OpenClaw 2026.9.5) answers only for an existing session. A synthesized session key is a substitute policy, so the turn uses the live named channel session.

## Design

`POST /api/tenants/:slug/verify-turns`. Hub-agent kind only. No new scope, no new Axle MCP tool (`control_api_request` already exists; the union stays under the xAI 350-tool cap), no admin role. Humans, the hub token, and tenant tokens are 403. `verify-turn` is not in `DIRECTIVE_SCOPE`. `validateDirectiveInput` refuses the type unless the verify route sets `allowVerifyTurn`, so a raw directive is 400 even for the hub token.

Body: `persona`, `surface` (`mattermost` or `msteams`), `channel` (name or id), `message`, `onBehalfOf`, optional `expectTool`, optional `timeoutSeconds` (default 300). Response 202 `{ directiveId, slug, persona, surface, channel, expectTool, status }`. Correlation `verify:<uuid>`. Audit `verify_turn.opened` on the hub stream. No Mattermost post and no conversation row. The stamp is the existing hub-agent stamp (`Hub agent (Main) for Casey` for persona `main`; `Hub agent (Board-Owner) for Casey` for `board-owner`).

The sidecar handler:

1. Lists that persona's sessions and selects the channel session. Match is the channel id or `displayName` / `label` / `groupChannel` / `channel` / `subject` / `origin.label`. The persona id is not a substring match (`santiago-sales` does not match channel `sales`). Root session wins over `:thread:`. DMs are not channel sessions.
2. No named session, or a live run on it: directive `failed`. The error tells the hub agent to file a hub ticket and not to ask a person to post.
3. `tools.effective` on that key. An unreadable policy fails. A missing `expectTool` finishes `passed: false`, `turnRan: false`, and does not start a turn.
4. Otherwise one `agent` RPC on that same key: `deliver: false`, message tool left on, no `tools` allowlist, no model override (the seat chain runs, which is what #1113 unclamped), `extraSystemPrompt` forbidding the message tool and requiring private `sessions_send`. Idempotency key `verify-turn-<directive id>`.
5. Tool calls are taken from gateway `agent` / `tool` events with `stream: tool`. `passed` is true only when `expectTool` is present and called, the message tool was not called, and `toolPolicySource` is `channel-session`. The prompt is not stored. Secret-shaped strings in a tool reply are redacted.

If the loopback client does not emit those tool events, `expectToolCalled` stays false and `passed` stays false. That is fail closed.

## Side effects

The prompt is appended to the live channel session and is not posted. Keep it short and free of customer data. During the stamp window, gateway traffic on that session is attributed to the hub agent; the stamp file is cleared when the turn ends. Private delivery of `sessions_send` is prompt-enforced. A message-tool call by the seat fails the check. An announce by the other seat is not recorded as `channelPostAttempted`.

## Re-run of an earlier change

The hub agent calls `control_api_request`. Not a person, and not `hub_conversation`.

```
POST /api/tenants/example/verify-turns
{
  "persona": "santiago-sales",
  "surface": "mattermost",
  "channel": "sales",
  "onBehalfOf": "Casey",
  "expectTool": "sessions_send",
  "message": "TEST (hub spoke verification, an earlier change). This is a test, not a request. Call sessions_send to agent main. Use private delivery so the reply returns to you and is not announced in the channel. Message to main: Reply with exactly SESSIONS_SEND_OK and nothing else. Do not call the message tool. Do not post, mention, or announce in any channel. Do not file a support request. Report the tool you called and main's reply."
}
```

Then `GET /api/tenants/example/directives/<directiveId>` (`telemetry:read`; Carlos has it). A reviewer without that scope reads `directive.done` on the spoke audit (`audit:read`).

Pass when `passed` is true, `expectToolPresent` is true, `expectToolCalled` is true, `toolPolicySource` is `channel-session`, `channelPostAttempted` is false, and `expectToolReply` contains `SESSIONS_SEND_OK`. A missing reply string is inconclusive, not done.

If `sessions_send` is absent, file `POST /api/tenants/hub/requests` `{ kind: support }` naming the missing capability `sessions_send` on `santiago-sales`, Mattermost channel `sales`. If there is no channel session, the ticket names that missing channel session. Do not ask a person to mention Santiago.

## Repos this token could not change

`your-org/packs-repo` and `your-org/fleet-repo` are not visible to this environment (`gh` and `git ls-remote` both return not found). No fleet change is required: the verify turn does not set a model, so the seat chain runs, and #1113 already removed the clamp. The pack change is required and could not be opened. Land it as a draft PR on agent-packs:

1. Add `hub/skills/spoke-verification/SKILL.md` with the text of `docs/skills/hub-agent/spoke-verification/SKILL.md` in this repo (Carlos and board-owner seats; the pack copy wins once it is installed).
2. Change `hub/skills/spoke-acceptance-test/SKILL.md` so it defers every verification and test step to `spoke-verification`. Remove any instruction to ask a person to mention a seat, to post in Mattermost, or to treat `hub_conversation` / mode `turn` / mode `chat` as proof of a channel tool.

The three follow-up tickets from that thread (Fireflies `fromDate`, CRM `closeDate` / `dueAt` filters, Books overdue cash) are not part of this change.
