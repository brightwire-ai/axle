---
name: spoke-acceptance-test
description: >-
  Prove that a merged fix or feature works on a spoke before its card goes to Done: send ONE test
  brief to one spoke persona through the Control API conversation path (`POST /api/conversations`,
  the hub admin's `hub_conversation`), read pass or fail from the reply and the spoke audit, and
  paste the evidence (directive id, reply, tools, cost) on the card. Canary spoke first, customer
  spokes read-only. Use when a card's "Spoke check" is due, after a change reaches a spoke, or when
  someone asks "does it work on the spoke?". Do NOT use for anything that needs a signed-in person's
  Microsoft identity or a post into a Teams or Mattermost channel (name a human verifier instead),
  for gateway health (`hub-diagnostic`), or to change anything on the spoke.
metadata:
  owner: hub-admin
  version: 1.1.0
  verification: fixtures/spoke-acceptance-test.eval.yaml
  origin: "Casey 2026-10-19 (hub-to-spoke conversation verified on two customer spokes; plan card HA00); 1.1.0 a spoke request's payload.verify is the brief (2026-10-20)"
---

# Spoke acceptance test

A merged PR is not a working feature. The spoke check runs one agent turn on the spoke that
received the change and compares its reply with the result the card expects. Depth:
`{AXLE_REPO}: docs/runbooks/hub-spoke-conversation.md`.

## The path

`POST /api/conversations` creates a `run-turn` directive on the spoke. The spoke sidecar runs ONE
turn on the named persona (session `agent:<persona>:card:<conversationId>`, 600 s limit, the seat's
own model) and the reply is relayed into a hub Mattermost thread as `**<persona>** (spoke <slug>):
<reply>`. Typical turn: 15–30 s, about 0.02–0.40 USD.

On the spoke the turn runs as the **hub agent** (actor `hub-agent`, audit line `Hub agent (<name>)
for <person>`), not as a person. So:

- every Teams tool is refused ("The hub agent cannot use Teams tools");
- SharePoint is read-only site and drive metadata plus the allowlisted runner fetch;
- the turn has no message tool (`messageTool: false`): it cannot post into a Teams or Mattermost
  channel;
- the spoke's hub agent identity must be `ready`, or the call answers 403 `identity_not_ready`.

What needs a signed-in person's Microsoft identity, or a channel post, is **not testable here**.
The card names a human verifier instead (`human: <who> — <why>`); a per-customer test user is
open decision D4 on card HA00.

## The call

```json
control_api_request {"method": "POST", "path": "/api/conversations", "body": {
  "slug": "<slug>", "persona": "main", "onBehalfOf": "<person who asked, email>",
  "message": "<the brief below, at most 8000 chars>"}}
```

The answer is `{conversationId, persona, sessionKey, correlationId, threadId, mode}`. A hub agent
may target a spoke only. Mattermost spokes also take `"mode": "chat"`: the spoke's Hub Agent bot
posts in `<team>/hub`, visible to the spoke's people. Use it only when chat behaviour itself is the
test. The hub admin uses Axle MCP `hub_conversation {slug, persona, message}` for the same call.

## The brief

```
TEST (hub spoke check for card <card id>). This is a test, not a request.
Task: <one concrete action, e.g. "call <tool> with <args> and report the field <x>">.
Tools: use only <tool names> | make no tool calls.
Reply with exactly these lines and nothing else:
<expected line 1>
<expected line 2>
Do not file a support request for failures; report them in your reply.
Do not post anywhere, write anything, or contact anyone.
```

**From a spoke request.** When the card came from a spoke request (support triage), the request's
`payload.verify` is the brief: its check is the Task, its expected result the reply lines. Read it
with `GET /api/tenants/<slug>/requests` and do not invent a different check. A verify that names a
signed-in person goes to `human: <who>`, not to a hub turn.

Without the last two lines an agent that hits a by-design refusal may file a "regression" support
request, and an agent that files one and stops leaves `reply: null`.

## Read the result

1. After about 30 s (or on your next turn), find the directive: `GET /api/tenants/<slug>/audit?event=directive.created&limit=20`,
   the row whose `data.ticket` is the `conversationId`; its `subject` is the directive id.
2. `GET /api/tenants/<slug>/audit?q=<directive id>&limit=20`: expect `directive.created`,
   `sidecar.run-turn.accepted`, then `directive.done`. Its `data.result` holds `reply`, `tools`
   (the tool list the turn had), `status`, `usage.cost`, `durationMs` and `sessionKey`.
3. `GET /api/tenants/<slug>/requests` for any support request the turn filed.

| Result | Verdict |
|---|---|
| `directive.done`, `reply` matches the expected lines, no new request | **pass** |
| `reply` differs, or names a refusal the change was meant to remove | **fail**: back to the card owner with the reply |
| `reply` null, or a support request filed | **inconclusive**: fix the brief, run once more |
| `directive.failed` / `directive.timed-out` (600 s) | **fail to run**: read the error; a 600 s abort means the test was too big |
| 403 `identity_not_ready` or `unknown_persona` | not a test result: report it on the card |

Reading the audit needs `audit:read` (`main`, `reviewer`). A seat without it asks `main` on the card.

## Guardrails

- **Canary first.** Run on the canary spoke (the demo spoke, ADR-007). A customer spoke only after
  the canary passes, and only with a read-only brief.
- **No customer-visible side effects.** No posts, emails, files, CRM or board writes, site changes or
  requests on a customer spoke. `mode: chat` on a customer spoke only with the hub admin's yes. A Teams
  spoke with hub notices on (`gateway.channels.msteams.hubNotices` in its fleet values) shows the brief
  and the reply in a Teams channel the customer reads: test there only with the hub admin's yes.
- **One test per turn, one turn at a time per spoke.** Never two conversations to one spoke at once.
- **Cost cap.** At most three turns per card per spoke (about 1 USD). Over that, stop and ask.
- No secrets, tokens or tenant business content in the brief or on the card.

## Record the evidence

Comment on the card, then move it on:

```
## SPOKE CHECK <pass|fail|inconclusive> — <slug>/<persona>, <date>
directive <id> · conversation <id> · <durationMs> ms · cost <usage.cost> USD
expected: <lines>
reply: <reply, verbatim, max 10 lines>
tools: <data.result.tools, the list the turn had>
requests filed: <none | id>
```

A check marked `human: <who>` gets `## SPOKE CHECK human — <who> verified <what>, <date>` when that
person confirms. No Done without one of the two.

## Related

`plan-document` (each work-breakdown row names its spoke check), `github-agent-lifecycle` (after
merge, verify the effect), `critical-review` (the reviewer checks the evidence), `hub-fleet-comms`
(the other hub-to-spoke planes), `hub-diagnostic` (gateway health, not behaviour).
