# Hub Mattermost on Axle MCP

Hub-admin assistants (Cursor, Claude, Codex, Grok via Cursor) read and write Hub Mattermost through `https://mcp.axle.example.com/mcp`. They do not get a local Mattermost MCP install. Spoke agents keep using the governed gateway and in-cluster mcp-mattermost for RAG reads. This edge cannot name a spoke tenant.

The assistant recipe is the skill [mattermost-desk](../skills/hub-admin/mattermost-desk/SKILL.md) ([hub-admin skills](../skills/hub-admin/README.md)). This runbook is the operator depth: flags, credentials, enable order, and AuthZ. Skills do not replace it.

Board track: [EPIC — Hub Mattermost tools via Axle MCP](https://boards.axle.example.com/cards/9000000000000001043).

## Role ladder

This route is the hub-admin rung of the human role ladder ([human role ladder](../prd/human-role-ladder-prd.md), [MCP decision surface](../prd/operator-mcp-decisions-prd.md)). Hub admin is the only hub person. Membership is the Keycloak group `hub-admins` in the hub realm. The legacy `operators` group was retired on 2026-10-08 and no longer maps to any role.

The assistant is that hub admin for the Keycloak session. Mattermost writes from this edge (`mattermost_post`, `mattermost_reply`, and the hub thread `hub_conversation` opens) authenticate as the Hub Admin Assistant account via `HUB_MATTERMOST_ASSISTANT_TOKEN`. They do not fall back to the caller's personal access token. Reads use that same account when the token is set, and otherwise the caller's PAT from `hub_chat_credentials`. The Control API Mattermost bot (`MATTERMOST_BOT_TOKEN`) stays for sweep / system notices. It is not an author on this edge.

Spoke user and spoke admin are the planned tenant rungs. Their Axle MCP sign-in is the Planka card [Spoke sign-in — Pulse edits the Keycloak group](https://boards.axle.example.com/cards/9000000000000001041) (planned). This design does not build that sign-in.

Channel administration additionally admits the hub agent described below. A spoke principal must not use hub Mattermost writes on this edge. `POST /api/hub/mattermost` admits a human `hub-admin` whose binding is `hub`. A tenant-realm token, a `tenant:<slug>` binding, a spoke user, and a spoke admin receive 403 and no write is sent. Spoke channel work stays on that spoke's governed gateway (or stays out of scope for writes).

## Channel administration (2026-11-03)

`mattermost_create_channel` accepts `channel` (2–64 lowercase letters, digits, underscores or hyphens), `displayName` (1–64 characters), and `visibility` (`public` or `private`). It creates only in the configured hub team. `mattermost_add_channel_member` accepts `channel` and one existing hub-team username `user` without `@`. The acting account must belong to that channel. A user outside the hub team is refused; the route does not enroll users into the team. Existing channel membership returns `alreadyMember: true` without another write.

Both actions require `enabled` and `allowWrites`. Human MCP callers retain `humanWrites` and the assistant credential. These two actions also admit a `hub-agent` token only when its slug equals the configured hub slug, persona is `main`, and role is `admin`. That caller uses the existing `hubMattermost.personaAccounts` main token (`HUB_PERSONA_MM_TOKEN_MAIN`), fails closed if absent, and cannot use this exception for reads, posting or replying. Reviewer, other personas, spoke/tenant tokens, and the platform hub token receive 403. This explicit role/persona grant requires no token reissue, new scope, pack allowlist or secret change; main already has `control-api/*` in its pack.

Agent request: `control_api_request` with method `POST`, path `/api/hub/mattermost`, and body `{ "name": "mattermost_add_channel_member", "arguments": { "channel": "azure-tenant-d-hub", "user": "hub-admin-assistant" } }`. For creation use body `{ "name": "mattermost_create_channel", "arguments": { "channel": "example-project", "displayName": "Example project", "visibility": "private" } }`.

Audit uses the existing `hub.mattermost.call`, `.denied`, and `.error` events, recording channel/user ids and argument field names without display text or credentials. The actor is `hub-agent:main` for the agent and the existing human actor for MCP. Channel/user/team deletion, team/user creation, system-admin settings are outside this contract. Teams channel administration has its own [runbook](axle-mcp-hub-teams.md). Release and pin both control-api and mcp-axle, since the MCP image copies the contract for its catalog.

## Design

Three options were considered:

| Option | What it would do | Why it was not chosen |
|---|---|---|
| A. mcp-axle calls spoke mcp-mattermost | Forward `mattermost_*` with `X-Axle-Tenant: hub` | mcp-mattermost is a **read-only RAG** reader for public spoke channels (`BOT_TOKEN` + channel allowlist). It has no write tools, no private-channel support, and trusts only a gateway signature. Pointing the hub edge at it would not give multi-channel posts as the human, and giving the edge the signing key (or skipping it) would let a bug name any tenant |
| B. Reimplement Mattermost HTTP in mcp-axle only | Edge holds PATs and calls Hub Mattermost `/api/v4` | Duplicates `services/control-api` chat helpers and the `hub_chat_credentials` / conversations store already used for hub-admin persona briefs. Secrets would leave the Control API boundary |
| C. Mint a governed-gateway token for the human | Hand the assistant a tenant JWT aimed at a Mattermost MCP | `tokens:mint` is forbidden for the human role; spoke mcp-mattermost still cannot post; a tenant JWT can be pointed at a spoke |

The chosen path is a typed Control API proxy (same shape as [Hub Planka on Axle MCP](./axle-mcp-hub-planka.md)):

1. Axle MCP advertises `mattermost_*` tools when the catalog flag is on.
2. The edge posts `{ name, arguments }` to `POST /api/hub/mattermost` with the exchanged Control API token. The caller's MCP token is not forwarded.
3. For the existing read/post/reply tools, the Control API accepts only a human `hub-admin` whose binding is `hub`, the same Keycloak user the assistant is signed in as. Only the `hub-admins` group maps to `hub-admin`; the retired `operators` group is refused. Spoke principals, other tenant-bound humans, the hub token, and hub-agent tokens are refused before a write. The OIDC client (`azp`) must be `mcp-axle`, `cursor`, `claude-code`, or `codex`. A self-registered MCP client is not a new `azp`: standard token exchange issues the control-api token with `azp` `mcp-axle`, and the person's groups are unchanged. Do not add dynamic client ids to this list.
4. Reads and writes call Hub Mattermost `/api/v4` with one token. Writes always use `HUB_MATTERMOST_ASSISTANT_TOKEN` (the Hub Admin Assistant account), including the hub thread `hub_conversation` opens. A missing assistant token fails closed with 403 `assistant_credential_missing` and does not post as the caller. Reads use that token when it is set, otherwise the caller's PAT from `hub_chat_credentials` (subject → token + `mattermost_user_id`). Reuse `services/control-api/src/chat.js` (`mattermostCall`) and `loadAssistantIdentity`. Do **not** use `MATTERMOST_BOT_TOKEN` for these tools.
5. Every tool that names a channel must land in a **public or private channel of the configured hub team** where the acting Mattermost account is a member. `mattermost_list_channels` returns that set. A name the account has not joined, a channel on another team, a direct message, and a group message are refused. The account does not gain channels it has not joined, including public ones. A channel the account joins later is included on the next lookup; there is no name list to edit.
6. Audit events `hub.mattermost.call`, `hub.mattermost.denied`, and `hub.mattermost.error` store the OIDC email (`data.email`), the Keycloak subject (`data.oidcSubject`), channel ids/names, post ids, and field names. They do not store message text or secrets. The actor string stays `human:<email> via <client>`.

Example channel uses (product intent, not an access list):

| Channel | Intent |
|---|---|
| `#hub-ops` | Daily rollups and hub operations chatter |
| per-EPIC status | Status posts/threads for an EPIC, in a hub team channel the acting account has joined |
| `#hub-gates` | Casey approvals and gate decisions |

`hubMattermost.channels` / `HUB_MATTERMOST_CHANNELS` is not an access gate. Current control-api ignores that list. The chart still renders it so an older image keeps its previous behavior until the image pin.

## Flags

Both default off. Set them in fleet `hub/values.yaml` under `hubMattermost` (chart `charts/axle-hub/values.yaml`). The chart renders the same switches into control-api and mcp-axle. Implementation ships routes + env wiring with **defaults false**; fleet flags stay off until Casey enables them.

| Values key | Env | Effect |
|---|---|---|
| `hubMattermost.enabled` | `HUB_MATTERMOST_ENABLED`, `MCP_AXLE_MATTERMOST_ENABLED` | Catalog and route. Off: tools are absent from `tools/list` and calls are refused |
| `hubMattermost.allowWrites` | `HUB_MATTERMOST_ALLOW_WRITES`, `MCP_AXLE_MATTERMOST_ALLOW_WRITES` | All write tools, including channel create/add-member. Off: reads still work when `enabled` is true |
| `hubMattermost.channels` | `HUB_MATTERMOST_CHANNELS` | Not an access gate. Rendered for older images. Access is hub-team membership of the acting account |
| `hubMattermost.humanWrites` | `HUB_MATTERMOST_HUMAN_WRITES` | Write gate for `mattermost_post` and `mattermost_reply`. Off: those writes fail closed and do not call Mattermost. Still required when the assistant token is set. It does not select the credential |
| `hubMattermost.assistantTokenSecretName`, `hubMattermost.assistantTokenSecretKey` | `HUB_MATTERMOST_ASSISTANT_TOKEN` | Required for writes. When the name is set, control-api reads that existing secret key and `mattermost_*` writes plus `hub_conversation` authenticate as that Mattermost user. Empty: those writes fail closed. Reads still use per-person PATs. The chart does not create a Secret Manager entry |

Team and base URL reuse hub chat (`controlApi.chat` → `MATTERMOST_TEAM`, `MATTERMOST_URL`). There is no separate `hubMattermost.team` values key. The chart wires the flags into control-api and mcp-axle; defaults stay false.

Public hostname is `hub-threads.axle.example.com` (Mattermost slug-threads; fleet `chat.hostname`). The legacy name `chat.axle.example.com` may remain on `chat.legacyHostnames` only during cutover. Do not confuse with spoke `*-chat` (Open WebUI).

Do not enable any of these in production from the implementation PR. Casey turns them on after the release and a canary.

## Authorship

`mattermost_post`, `mattermost_reply`, and the hub thread opened by `hub_conversation` are the Hub Admin Assistant Mattermost account. The server posts the message as written. It does not append a footer. `hub_conversation` still prefixes the brief with `[assistant]`. The persona reply in that thread follows [Persona replies](#persona-replies). It is not given the assistant account unless the persona has no hub account, and then only as an attributed relay.

| | Credential | Shows up as |
|---|---|---|
| Sweep / system notices / existing bot posts | `platform--control-api--MATTERMOST_BOT_TOKEN` (`MATTERMOST_BOT_TOKEN`) | The bot user (for example `axle-control`). Not a human write on this edge |
| Axle MCP writes (`mattermost_post`, `mattermost_reply`, `hub_conversation` brief) | `HUB_MATTERMOST_ASSISTANT_TOKEN` only. Missing: 403, nothing posted | The Hub Admin Assistant account. `mattermost_status` reports `authorship: assistant` when the token is set |
| `hub_conversation` reply, hub persona with a hub account | `HUB_PERSONA_MM_TOKEN_<PERSONA>` from `hubMattermost.personaAccounts` | That persona's own hub Mattermost account. Not the assistant, not another persona |
| `hub_conversation` reply, no hub account (spoke persona, or a hub seat that is not listed) | `HUB_MATTERMOST_ASSISTANT_TOKEN` | The Hub Admin Assistant account. The first line names the persona. Not the platform bot |
| Axle MCP reads (channels, mentions, thread) | `HUB_MATTERMOST_ASSISTANT_TOKEN` when set, otherwise `hub_chat_credentials.token` for the caller's Keycloak `sub` | That Mattermost user. `mattermost_status` reports `authorship: per-person` only while the assistant token is unset |

How a read-fallback PAT gets into the store (writes do not use this store):

1. The hub admin (or a one-time connect flow) stores a Mattermost personal access token and user id via the existing `Conversations.connectChat(subject, { token, userId })` path (table `hub_chat_credentials`).
2. Keycloak `sub` is the row key. Email alone is not enough to select a credential.
3. A caller cannot pass another person's subject, a bot token, `slug`, or `persona` as the Mattermost credential.

Writes with `HUB_MATTERMOST_ASSISTANT_TOKEN` unset: `POST /api/hub/mattermost` and `POST /api/conversations` return 403. Nothing was modified, including when `hub_chat_credentials` has a row for the caller. The audit row for a mattermost tool is `hub.mattermost.denied`.

A read with the assistant token unset, and no row for the subject: `POST /api/hub/mattermost` returns 403. Nothing was modified.

`humanWrites` still false: 403 on `mattermost_post` and `mattermost_reply`, nothing was modified, and the bot token is not used. Those writes keep that gate when the assistant token is set.

### Point the edge at the assistant account

`mattermost_list_mentions` resolves `GET /api/v4/users/me` and returns posts that @mention that username. To scan the hub-admin assistant's mentions, every `mattermost_*` tool has to authenticate as that Mattermost user.

1. Create the assistant's Mattermost user (a person, with a personal access token). Add the user to each hub team channel it should read or post in, public and private. A channel it has not joined stays invisible to these tools. Direct messages stay out.
2. Store the PAT in a Kubernetes secret the control-api can read. This repo does not add a Secret Manager entry, ExternalSecret, Terraform, DNS, or egress rule. Reuse a secret Casey already syncs, or create the GSM key and the sync outside this change.
3. Set fleet `hubMattermost.assistantTokenSecretName` and `hubMattermost.assistantTokenSecretKey` (default key `HUB_MATTERMOST_ASSISTANT_TOKEN`). Sync hub. The chart mounts that key as `HUB_MATTERMOST_ASSISTANT_TOKEN`.
4. Reconnect Axle MCP. `mattermost_status` reports `authorship: assistant` and `credentialPresent: true`. `mattermost_list_mentions` then returns @mentions of that username.

Leave the secret name empty only when writes must stay off. Reads then keep per-person PATs from `hub_chat_credentials`. Do not put the assistant PAT in `MATTERMOST_BOT_TOKEN`. That token stays the sweep bot.

## Persona replies

`hub_conversation` delivers a `run-turn` on the persona's gateway and posts the model reply back into the hub thread that the brief opened. The failure notice `The persona reply could not be posted in this thread.` is the platform bot (`MATTERMOST_BOT_TOKEN`) telling you that post did not land. The reply text is still on the conversation row. It is not a Mattermost post.

Outbound identity: a persona posts only as its own hub Mattermost account. The Control API does not read `hub_persona_bots` for this post. A row there, including a spoke bot token, is ignored. A spoke persona never uses a hub persona's token, even when the persona id is the same (`main` on the hub is Hub Ops; `main` on a spoke is that spoke's assistant).

| Turn | What is posted |
|---|---|
| Hub persona listed in `hubMattermost.personaAccounts`, token mounted | The reply, as that account, in the originating thread (`root_id` is the brief). The account is added to the channel first when it is not already a member |
| Hub persona not listed, or a spoke persona | A relay by the Hub Admin Assistant. The body starts with `**<persona>** (hub):` or `**<persona>** (spoke <slug>):` and then the reply. The `[assistant]` marker is not added |
| Listed account whose token cannot post, or whose post comes back as the assistant | Nothing from that persona. The failure notice is posted. The reply is not relayed as the assistant, so a broken token is not hidden |

Before the persona post, the Control API calls Mattermost to confirm channel membership and, if missing, `POST /channels/{id}/members` with that account's own token. A bot can join a public channel it is allowed to join. It cannot invite itself into a private channel. `hubMattermost.channelAutoJoin` is that path: when the CronJob is enabled, each `personaAccounts[].username` is added to the user list (duplicates are not repeated). The CronJob uses `mmctl --local` and also adds the user to the team when channel add reports they are not on it. Fleet already runs this CronJob for `hub-admin-assistant`. The mention-router listener uses the same CronJob: `mentionRouter.listener.botUsername` is added to that list so the control-api bot is a member of public and private team channels. See [the mention-router runbook](mattermost-mention-router.md).

Channel auto-join stays opt-in and off by default. When it is enabled, the CronJob Role can run commands in pods across the chat namespace, which also runs other hub services. Kubernetes cannot limit that permission to one pod. The preferred long-term path is a scoped Mattermost bot account that manages membership through the API, without `pods/exec`. The current job keeps a dedicated ServiceAccount, a restricted security context, a digest-pinned image, and egress only to the Kubernetes API server.

Hub seats other than `main` do not have hub Mattermost bots. Specialist bots were deactivated (GT11, 2026-09-30). Their replies are relays. Posting them as the Hub Ops account would be another persona's account. The people-facing handle is `@hub-ops`. The Mattermost username below stays `carlos-admin` until that user is renamed in place. Renaming it, deleting it, or minting a new bot token is not part of the alias window.

A configured account that is missing its token (ExternalSecret not synced, or the pod started before the secret existed) is omitted at startup. Control API logs `persona hub account token missing; those replies relay`. Restart the pod after the secret is Ready so the token is in the environment.

### Fleet values

In `your-org/fleet-repo` `hub/values.yaml`, under `hubMattermost`. Do not put the token in the file. Spoke `values.yaml` does not gain a Mattermost token for this path: a spoke persona with no hub account is the relay.

```yaml
hubMattermost:
  personaAccounts:
    - persona: main
      username: carlos-admin
      secretComponent: hub-agents
      secretKey: MM_BOT_TOKEN_MAIN
  channelAutoJoin:
    enabled: true
    users:
      - hub-admin-assistant
    includePrivate: true
```

`secretComponent` + `secretKey` is the existing Secret Manager name `platform--hub-agents--MM_BOT_TOKEN_MAIN` (the same key the hub gateway mounts as `MM_BOT_TOKEN_MAIN`). The chart renders `ExternalSecret/control-api-mm-main` in the platform namespace and `HUB_PERSONA_MM_TOKEN_MAIN` on control-api. `carlos-admin` is merged into the autojoin user list. That string is the current Mattermost username of persona `main`, not a second user. After the username becomes `hub-ops`, this block follows it and the old username stays a mention-router target.

Pin the control-api image that contains this reply path and the axle-hub chart that renders `personaAccounts`. An older image still looks up `hub_persona_bots`, finds nothing, and posts the failure notice. An older chart does not mount the token, so the new image relays every reply from Hub Ops.

## Ordered enable steps

Mirror Planka. Do not skip ahead.

1. **Design merged** — runbook and chart defaults (`enabled` / `allowWrites` / `humanWrites` all false). No production flag flip. (#627)
2. **Implementation PR** — Control API `POST /api/hub/mattermost` (`hub-mattermost-contract.js` + `hub-mattermost.js`), mcp-axle tool catalog, chart env wiring into control-api and mcp-axle, unit tests, AuthZ negatives. Flags still default false in chart and fleet.
3. **Assistant credential** — `HUB_MATTERMOST_ASSISTANT_TOKEN` is mounted from the existing secret (`hubMattermost.assistantTokenSecretName`). Writes fail closed until that token is present. `hub_chat_credentials` remains the read fallback for when the assistant token is unset.
4. **Fleet pin** — publish images; set fleet `hubMattermost.enabled: true` only (reads). Sync hub. Reconnect Cursor Axle MCP. Call `mattermost_status` (`channelAccess` is `hub-team-membership`) and `mattermost_list_channels`; expect every public and private hub-team channel the acting account has joined.
5. **Writes** — set `hubMattermost.allowWrites: true` and `hubMattermost.humanWrites: true` together after Casey review, with `hubMattermost.assistantTokenSecretName` already pointing at the assistant PAT. Sync. Canary `mattermost_post` into a channel from `mattermost_list_channels`, then `mattermost_get_thread` / `mattermost_reply`. Confirm the Mattermost UI author is the Hub Admin Assistant account, not the signed-in hub admin and not the bot, and the body has no `From the Hub Admin Assistant` footer.
6. **Incident off** — set `hubMattermost.allowWrites: false` (or `enabled: false` to remove the tools) and sync. No workstation config change is required.

Destructive Mattermost actions (channel delete, user deactivate, permanent post delete beyond soft-delete policy) are withheld from this edge unless a later design adds an approval-gated tier. MVP does not forward them.

## Tool matrix (MVP)

"Axle MCP" means advertised on `tools/list` when the flags above allow it. Spoke mcp-mattermost on the governed gateway stays the RAG reader; it is a different server and does not gain these write tools from this work.

| Tool | Tier | Axle MCP (hub-admin, hub chat) | Notes |
|---|---|---|---|
| `mattermost_status` | read | when enabled | Configured, edge flags, `channelAccess: hub-team-membership`. No tokens, no API URL secrets |
| `mattermost_list_channels` | read | when enabled | Public and private channels on the hub team where the acting account is a member |
| `mattermost_list_mentions` | read | when enabled | Posts in those channels that @mention the authenticated user, or `user` (a username, looked up with `GET /users/username/<user>`). Posts by that user and by the acting account are excluded. Each row has `answered`: true when that user or the acting account posted later in the same thread. `unanswered: true` drops answered rows. Optional `since` (ISO-8601 or epoch ms, exclusive), `channel`, `limit` (default 50, max 200). Oldest first. The audit row names `user` |
| `mattermost_get_thread` | read | when enabled | Thread root must be in a member channel of the hub team |
| `mattermost_list_threads` | read | when enabled | Roots created in the last `lookbackDays` (default 14, max 60) in one member `channel`, listed when nothing was posted for `quietHours` (default 48), quietest first. Each row: `rootId`, `permalink`, `author`, `lastActivityAt`, `quietHours`, `replyCount`, `lastAuthor`, `lastByMe`, a redacted 280-character `excerpt`, and the Planka `cardIds` and GitHub `pullUrls` named in the thread. Reads at most 1000 posts of channel history. The audit row has the channel and the count, no text |
| `mattermost_post` | write | when enabled and allowWrites (+ humanWrites) and the assistant token is set | Root post in a member channel. Authorship is the Hub Admin Assistant account. No footer. Refused while a mention is open, except for the [event-bound ops post](#event-bound-ops-post) |
| `mattermost_reply` | write | when enabled and allowWrites (+ humanWrites) and the assistant token is set | Reply in thread; membership checked via the root post's channel. Same account. No footer |

### Event-bound ops post

An originless card event (`card.needs_admin`, `card.report`, `card.comment`, `card.mention`, `card.stall`, `card.no-report`, `card.review-wait`, `card.issue`, `card.followup`) for a card with no origin thread has no thread to reply in. The responder that claimed it delivers its one card link with `mattermost_post` and the event identity:

| Argument | Required | Value |
| --- | --- | --- |
| `channel` | yes | The `channels.ops` name from the hub admin policy |
| `message` | yes | Must contain the card id, for example inside the card link |
| `cardId` | yes | `cardId` of the claimed queue event |
| `eventId` | yes | `eventId` of the claimed queue event, at most 64 characters |
| `responder` | when the caller has no bound responder | The responder that holds the claim |

The server posts only when all of these hold:

- The queue row is an event whose type is an originless card event (`card.needs_admin`, …) and whose card is `cardId`.
- The event has no origin thread.
- The row is claimed (`acked` or `waking`) by the caller's responder.
- The hub admin policy is enabled, valid, and not stale, and `channel` is exactly its `channels.ops`.
- The message contains the card id.

The post skips the root-post mention guard, so another mention claim held by the same caller does not block it. The server reserves the event before it posts, stores the post id on the event, and marks the event handled. The reservation is strict: it holds for a `fanout` row, the mode the Needs Admin coordinator enqueues, as it does for a `responders` row used by the other originless card events. The result has `postId` and `reused: false`.

A retry with the same `cardId` and `eventId` returns the stored `postId` with `reused: true` and posts nothing. The server reads the stored post first and reuses it only when it is a root in the ops channel and the event is still held by the caller's responder. A caller that lost the claim gets 409 and never the post another responder delivered. Two calls at the same time produce one post; the other call gets 409 `delivery in progress` and succeeds as reused on the next try. When the Mattermost post fails, the reservation is released, the claim stays with the responder, and a retry posts. A call that did not take the reservation never releases it. Event-bound posts carry event metadata in Mattermost `props`, so if storing the post id fails after Mattermost accepts the post, a retry by the same responder (even after a restart or on another API instance) finds the accepted post, finalizes the event, and returns `reused: true` without posting a duplicate. The pending reservation stays on that originless ops-post event if the claim expires, is released, or is reassigned, so a later reclaim reconciles against that post instead of posting again. Other event rows still drop a pending reservation when the claim ends. If Mattermost returns a post whose author does not match the assistant credential, the reservation stays pending so a retry does not duplicate it.

Refusals post nothing:

| Case | Status |
| --- | --- |
| Only one of `cardId` and `eventId`, or `responder` without them | 400 |
| The message does not contain the card id | 400 |
| No responder is bound to the caller and none is supplied | 400 |
| `channel` is not `channels.ops` | 403 |
| `responder` is not the caller's bound responder | 403 |
| The event has an origin thread. Use `mattermost_reply` in that thread | 409 |
| The event is not an originless card event (`card.needs_admin`, …), or `cardId` and `eventId` do not match a queue event | 409 |
| The event is unclaimed, claimed by another responder, or already handled without an ops post | 409 |
| The hub admin policy is disabled, unreadable, invalid, stale, or has no `channels.ops` | 409 |
| The mention queue is not configured | 503 |

A `mattermost_post` without `cardId` and `eventId` keeps the mention guard: it is refused while the caller holds an unhandled mention claim. A restricted assistant session still cannot call `mattermost_post`. The audit row of a delivered event-bound post records `cardId`, `eventId`, the channel, the outcome, and `reused` (`false` for the first delivery, `true` for a retry). A post without the event binding has no `reused` field. The audit never records the message.

Out of MVP (later cards): file upload, reactions, DMs and group messages, slash commands, admin user APIs, reading a channel the acting account has not joined.

Teams hubs have no equivalent of `mattermost_list_threads` or `mattermost_list_mentions`. That is an accepted limitation (Casey, 2026-10-28): on a Teams hub the [project-sweep](../skills/shared/project-sweep/SKILL.md) skill nudges on cards and skips the thread and mention steps.

`operator_capabilities` reports this matrix in `mattermost`, including tools that are not advertised. Withheld rows also appear in `withheld`.

## Cursor reconnect

The server URL stays `https://mcp.axle.example.com/mcp`. Do not add a second MCP server for Mattermost.

After the fleet values change and mcp-axle has rolled:

1. In Cursor, reconnect the Axle MCP server (MCP settings, toggle the server off and on, or the MCP reconnect command).
2. `tools/list` then includes the `mattermost_*` tools the flags allow. With `enabled` only, the read tools. With `allowWrites` (and `humanWrites`) as well, post and reply.
3. Call `operator_capabilities` and read `mattermost.enabled`, `mattermost.allowWrites`, and `mattermost.tools`.

A client that cached the old catalog keeps the previous tool list until it reconnects.

## Canary

Do this only after Casey sets `hubMattermost.enabled` / `allowWrites` / `humanWrites` and mounts `HUB_MATTERMOST_ASSISTANT_TOKEN`. This design record does not run the canary.

1. `mattermost_status`. Expect configured true when the assistant token is present; writes flags match fleet. `authorship` is `assistant`. `policyVersion` is `2026-10-06`.
2. `mattermost_list_channels`. Expect every public and private hub-team channel the acting account has joined, including ones added after this edge shipped. A direct message is absent.
3. `mattermost_list_mentions`. Expect only those member channels. With the assistant token set, rows mention that account's username.
4. `mattermost_post` to `hub-ops` with body starting with `CANARY axle-mcp-mattermost <date>`. Expect a post id. The UI author is the Hub Admin Assistant account. The body does not gain a footer.
5. `mattermost_get_thread` on that post id. Expect the root and no foreign-channel bleed.
6. `mattermost_reply` on that thread with a short `## REPORT` line.
7. Leave the canary thread in place (or soft-delete only if product policy allows; MVP has no delete tool).

A refused write should say the edge flag or missing credential is off, and the channel should be unchanged.

## AuthZ negatives

- A hub-agent or a tenant token receives 403. Spoke writes stay on that spoke's gateway (or remain unsupported).
- A spoke user, a spoke admin, or any `tenant:<slug>` binding receives 403 and cannot use this edge for hub Mattermost.
- A write with `HUB_MATTERMOST_ASSISTANT_TOKEN` unset receives 403 and Mattermost is unchanged, even when `hub_chat_credentials` has a row. A read with the assistant token unset and no row for that Keycloak subject receives 403. The shared bot token is not used for that call.
- `arguments` may not include `slug`, `tenant`, `url`, `token`, or `persona` as credential overrides.
- A channel the acting account has not joined, a channel on another team, a direct message, and a group message are refused. The post or thread body is not returned.
- Spoke mcp-mattermost RAG credentials and channel lists are never loaded on this edge.

## Relation to Hub Planka

Planka board tools and Mattermost channel tools are sibling hub-admin Axle MCP surfaces. Same role ladder and the same fail-closed flags. Planka writes show the Keycloak user. Mattermost writes show the Hub Admin Assistant account. See [Hub Planka on Axle MCP](./axle-mcp-hub-planka.md).
