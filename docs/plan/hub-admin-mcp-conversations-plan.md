# Hub admin conversations: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0) |
| Author | Cursor, 2026-10-01, against main `538e20b` |
| Reviewer(s) | Governance for `docs/**`. A human marks the PR ready |
| PRD | `docs/prd/hub-admin-mcp-conversations-prd.md` |
| Date | 2026-10-01 |
| Cost estimate | dev: USD 120, cap USD 180 · run: no new monthly line (section 7) |

## 1. Summary

This plan is the conversation slice of the hub-admin MCP build. A hub admin's assistant assigns a hub agent, or a spoke agent, through one typed tool. The Control API delivers a `run-turn` to that persona's gateway and opens a Mattermost thread authored as the hub admin, with the agent's reply in the thread. Production turns that a hub agent starts keep the current `run-turn` path and do not have to open a thread. Teams waits.

The surrounding MCP build, not carded here, stays in this order: hub admin as the only hub sign-in, the Pulse screen that edits the Keycloak group, the confirmation page and decision tools, file and mail grants, spoke user and spoke admin groups, then the other hub-agent acts as typed tools. This slice does not wait on the confirmation page, because a conversation line is the hub admin's own message.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| `run-turn` | Validates persona, message, session key, tool allowlist, model, and correlation id. The session lives on the target gateway | `brightwire-ai/axle:services/control-api/src/directives.js` |
| Human callers | No `directives:*` scope. A hub admin cannot issue `run-turn` today | `brightwire-ai/axle:services/control-api/src/scopes.js` |
| Notifier | `MattermostNotifier` posts as one bot token into one resolved channel | `brightwire-ai/axle:services/control-api/src/chat.js` |
| MCP edge | GET tools and two local identity tools. No conversation tool | `brightwire-ai/axle:services/mcp-axle/src/edge.js` |
| Person's chat | F15: own credential, assistant marker, token not on the MCP edge | `brightwire-ai/axle:docs/prd/it-operator-prd.md` |
| Roles | Hub admin is the only hub person in the product list | `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Where does the cross-gateway message go? | Avoids a new session bus | `run-turn` on the persona's gateway | answered |
| Q2 | Which turns get a thread? | Stops production wakes from flooding chat | Only turns whose caller is a hub-admin MCP session | answered |
| Q3 | How does the post stay the person? | F15 forbids giving the token to the model | Control API stores the credential and posts. The tool result has no token | answered |
| Q4 | Does this wait for Teams or for the confirmation page? | Sequencing | No. Teams is later. A conversation line is not a protected decision | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/prd/hub-admin-mcp-conversations-prd.md` — the requirements this plan implements.
- `brightwire-ai/axle:services/control-api/src/directives.js` — `run-turn` params and session key.
- `brightwire-ai/axle:services/control-api/src/chat.js` — bot notifier.
- `brightwire-ai/axle:services/control-api/src/scopes.js` — directive scopes are not human.
- `brightwire-ai/axle:services/mcp-axle/src/edge.js` — tool catalog.
- `brightwire-ai/axle:docs/prd/it-operator-prd.md` — F15.
- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — hub admin.

### 3.3 Findings that change the plan

- Section 4 uses `run-turn` as the delivery. There is no new cross-gateway session store.
- Section 4 posts as the hub admin from the Control API. The MCP client never carries the Mattermost credential.
- Section 5 leaves the code role `operator`, the confirmation page, and file grants to their own increments.

### 3.4 Exit

`plan_ok`. The five cards below are enough for the acceptance test: one hub admin assigns one hub persona, and the thread shows both sides.

## 4. Target design

```mermaid
sequenceDiagram
  participant H as Hub admin assistant
  participant M as MCP edge
  participant A as Control API
  participant C as Mattermost
  participant G as Persona gateway
  H->>M: conversation brief, persona
  M->>A: typed call as the hub admin
  A->>C: thread, post as the hub admin, assistant marker
  A->>G: run-turn with conversation id
  G-->>A: reply
  A->>C: reply in the thread as the persona bot
  A-->>H: conversation id and thread id
```

The conversation row stores the hub admin, the client, the target persona, the gateway side (hub or spoke), the `run-turn` session key, and the Mattermost thread id. Spoke targets use the same row. The thread is on the hub.

A `run-turn` created by a sweep, a ticket resume, or a hub-agent caller does not create a row and does not create a thread.

The hub admin connects Mattermost once. The Control API stores that credential for the poster. Tool responses, logs, and audit payloads do not include it. The assistant marker is a fixed prefix on the person's post, not a second account.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Estimate |
|---|---|---|---|---|---|
| HC1 | Conversation record and hub-admin call that issues `run-turn` | coder | — | A hub-admin principal can address one known hub persona. The row stores person, client, persona, session key, and correlation id. A hub-agent caller of `run-turn` does not create a row. Tests cover unknown persona and a missing message | USD 25 |
| HC2 | Mattermost thread as the hub admin | coder | HC1 | The brief is a new thread. The author is the hub admin. The text carries the assistant marker. The tool result has no credential. Audit stores the thread id | USD 30 |
| HC3 | Persona reply in the thread | coder | HC2 | The reply post is the persona's existing bot, in the same thread. It is not authored as the hub admin | USD 25 |
| HC4 | Spoke target | coder | HC1, HC2 | A hub admin can name one spoke persona. The spoke gateway receives `run-turn`. The thread stays on the hub | USD 20 |
| HC5 | Acceptance | human | HC2, HC3 | A hub admin's assistant assigns one hub persona a feature or migration brief. The human opens the thread and sees their line and the agent's reply | USD 20 |

Estimates are planning allowances, not measured spend.

## 6. Verification and acceptance

- Unit tests for HC1–HC4, including a sweep `run-turn` that creates no conversation row.
- One live check, HC5: the hub admin reads the Mattermost thread and confirms the first post is their account and the reply is the persona's bot.
- Log and tool-result fixtures contain no chat token.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 120 | Section 5 card allowances | USD 180 |
| Human time | Under 2 hours | HC5, one thread | — |
| Run cost | No new monthly line | Posts ride the existing chat service. The credential store is a row per hub admin, not a new service | — |
| Cost avoided | — | None claimed | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Personal token leaks to the model | low / high | N1 in the PRD. Disable the tool. The token is not in the MCP client |
| Production turns gain threads | medium / medium | HC1 test: non-MCP callers do not create a row. Rollback is to stop creating rows |
| Persona bot cannot post in the thread | medium / medium | HC3 fails closed and records the reply on the conversation row. The thread shows the failure instead of posting as the hub admin |
| Hub admin has not connected chat | medium / low | The tool returns a typed error. No `run-turn` is issued until the thread post succeeds |

Open questions for a human: none.

## 9. Sources

- `brightwire-ai/axle:docs/prd/hub-admin-mcp-conversations-prd.md` — requirements.
- `brightwire-ai/axle:services/control-api/src/directives.js` — `run-turn`.
- `brightwire-ai/axle:services/control-api/src/chat.js` — bot notifier.
- `brightwire-ai/axle:services/control-api/src/scopes.js` — humans lack directive scopes.
- `brightwire-ai/axle:services/mcp-axle/src/edge.js` — current catalog.
- `brightwire-ai/axle:docs/prd/it-operator-prd.md` — F15.
- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — hub admin.
- `brightwire-ai/axle#572` — role ladder.

## Increment 2: spoke Hub Agent chat turns (PRD v0.3, 2026-10-08)

Phase 0 is done (2026-10-08): `hub-agent` bot on Brightwire, `agent-tests` channel, tests A and B, and an earlier fix. The `platform-tester` user is retired and `EnableUserAccessTokens` is back to `false` (an earlier change).

| Card | Work | Who | Depends | Acceptance | Cost |
|---|---|---|---|---|---|
| HA01 | Sidecar `chat-turn` handler: post as Hub Agent (`MATTERMOST_HUB_AGENT_TOKEN`, spoke Mattermost URL from config) in `<team>/hub` or a named channel, `@<persona bot>` + attribution line; collect the persona bot's posts after the prompt (thread replies and new roots in channels the Hub Agent can read) until 60 s idle or `timeoutSeconds`; result `{ promptPostId, channelId, replies:[{postId, channelId, rootId, text}], newRoots:[…], reply }`. Added to `MANIFEST` | coder | — | Unit tests with a fake Mattermost: reply in thread, new root, timeout, missing token fails closed, token never in result or log | USD 30 |
| HA02 | Control API: `chat-turn` in `DIRECTIVE_TYPES` with param validation (persona, message ≤ run-turn cap, channel `<team>/<channel>` optional, timeout cap, attribution); `Conversations.assign` `mode: chat` (spoke with Mattermost only) creates `chat-turn`; `onDirectiveComplete` relays `reply` plus spoke links to the hub thread; audit H5 | coder | HA01 | Tests: mode refused on hub and Teams spoke; relay text; audit fields; no token | USD 30 |
| HA03 | mcp-axle `hub_conversation` `mode` parameter (`turn` default, `chat`) and description | coder | HA02 | Edge contract test; unknown mode refused | USD 10 |
| HA04 | axle-spoke chart: sidecar env `MATTERMOST_HUB_AGENT_TOKEN` from `gateway-tokens` when `gateway.channels.mattermost.hubAgent.enabled`; channel default `hub` | coder | HA01 | Chart test renders the env only when enabled | USD 10 |
| HA05 | Provisioning script + runbook `docs/runbooks/spoke-hub-agent.md`: mmctl local user create → `user convert --bot` → team and `hub` channel → persona bots in `hub` → token straight into Secret Manager `tenant--<slug>--MATTERMOST_HUB_AGENT_TOKEN` (never printed) | coordinator | — | Brightwire provisioned from the script; token readable only by the spoke's ExternalSecret | USD 10 |
| HA06 | Fleet: `secrets.extra` + `hubAgent.enabled` on brightwire, tenant-b, tenant-e, tenant-f; sidecar pin; rollout one spoke first | coordinator | HA01–HA05 | Brightwire acceptance: `hub_conversation(mode: chat)` → spoke `hub` thread with Hub Agent prompt and the agent's reply; hub thread shows the relay with a link | USD 10 |
| HA07 | agent-packs: `mattermost-comms` notes that Hub Agent posts are the hub (treat as the platform, answer in thread); `spoke-fleet-comms` names the `hub` channel | coder | HA06 | Eval fixture case | USD 10 |
| HA08 | Teams note (H7): after a `run-turn` from a hub admin to a Teams spoke, the spoke bot posts a two-line note in the tenant admin channel | coder | HA02 | EC test; no Microsoft 365 user needed | USD 25 |
| HA09 | Platform debt: provisioning as a platform job (module hook or Control API operation) instead of the coordinator script | coder | HA05 | Same result with no mmctl from the Mac | USD 25 |

Decisions D1–D4 (PRD v0.3) are on the Planka card for Casey; the defaults above proceed unless he changes them.

HA08 built (2026-10-12, branch `feat/hub-notice-teams`): hub-only `hub-notice` directive issued by `Conversations.onDirectiveComplete` after the hub-thread relay of a turn-mode spoke conversation when fleet `spokes/<slug>/values.yaml` sets `gateway.channels.msteams.hubNotices { enabled: true, target }`; the sidecar posts through the gateway `message.action` RPC (`{ channel: 'msteams', action: 'send', params: { target, message }, idempotencyKey }`, operator.write); chart values and schemas carry `hubNotices` (not rendered); audit `conversation.hub_notice` / `conversation.hub_notice_failed`; runbook section "Teams spokes: hub notices". Remaining: control-api and sidecar images, then the EC test with the EC values target.

## Implementation status

- 2026-10-01 — plan drafted with the PRD, P0 closed.
