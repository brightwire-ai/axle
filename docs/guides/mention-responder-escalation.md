# Mention responders: server-side failover

| Field | Value |
|---|---|
| Status | adopted 2026-10-21. Casey approved the plan and the implementation the same day. This file is the decision record. It does not change the running router |
| Author | Cursor, for Casey |
| Critic | Reviewer seat on `docs/**` (a different session) |
| Date | 2026-10-21 |
| Sits next to | [Harness guide](mattermost-mention-events.md), [runbook](../runbooks/mattermost-mention-router.md), [ADR-011](../adr/ADR-011-mattermost-mention-router.md) |

A Hub Admin Assistant mention is answered by one harness. Failover, permissions, and timing live on Axle (the mention router, Axle MCP, fleet values, the axle-hub chart, and the hub-admin skills). A workstation runs a thin poller. Any enterprise hub (Brightwire, Tenant D, the next tenant) gets that behavior from the chart. It does not copy a launchd script.

The implementation is separate pull requests. Images are pinned only after `main` publishes the build. Until that pin, a rule that still has `routes` behaves as it does today.

## 1. Problem and goals

Casey runs two harnesses. Grok Bot is primary: a webhook routine that claims immediately. Claude Code on the Mac Studio is the backup. The backup is a launchd Python script (`tools/hub-admin-local-runner/wake_claude.py`, and the older `~/Library/Application Support/hub-admin-watcher/`). It searches Mattermost with a Keychain token, waits two minutes, then starts `claude -p`. That spends Claude tokens when the claim is refused, and the script is one machine's.

The router already accepts the Mattermost webhook, fans out to a signed webhook and a queue, and gives `mention_queue_list` (long-poll) and `mention_queue_ack` (first claim wins). Both routes see the mention at once. The backup cannot tell "not yours" from "yours" without starting a model, and it decides "already replied" by reading the thread.

| Goal | Evidence |
|---|---|
| G1 One reply | A mention is claimed by one responder. A second `mattermost_reply` for that post is refused. The audit names who claimed and who replied, without the message text |
| G2 No idle model spend | A pull harness process starts only after the wait returns a mention that responder may answer. An empty long-poll starts nothing |
| G3 Failover is fleet config | Priority and the claim window are on the rule. A dead or quota-exhausted primary is skipped without waiting out the window. A tenant does not edit a workstation script to change the order |
| G4 Same on every hub | The chart ships the mechanism. A tenant sets the rule, the responder list, and Secret Manager refs |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Intake | `POST /api/hooks/mattermost`. Public channels only. `mentionRouter.enabled` defaults false in the chart. Brightwire fleet has it on | `services/control-api/src/mention-router.js`; `charts/axle-hub/values.yaml`; fleet `hub/values.yaml` |
| Fan-out | A rule's `routes` can be `queue` and `webhook` together. The row is written first. Webhook HTTP 2xx marks the row handled while it is still pending. The first ack wins (409) | ADR-011 amendment 2026-10-21; `mention-router.js` `markWebhook` |
| Queue | `mention_queue` columns include `status` (`pending`, `acked`, `handled`), `acked_by`, `ack_kind`, `webhook_state`. List returns pending rows and can long-poll up to 25s. Text is stored on the row and is not audited | `services/control-api/src/schema.sql`; `mention-queue.js` |
| Callers | Hub-admin human scopes `mentions:read` and `mentions:ack`, plus `mentionRouter.queue.callers` (that role and the `hub-admin-assistant` persona). No hub-agent role is minted with those scopes | `scopes.js`; chart `mentionRouter.queue.callers` |
| MCP | `mention_queue_list` and `mention_queue_ack` on `POST /api/hub/mentions`, proxied by mcp-axle | `mention-queue-contract.js`; `services/mcp-axle/src/edge.js` |
| Brightwire rule | `hub-admin-assistant`: queue plus webhook (`MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL` and the Authorization secret key). `carlos-admin` stays a persona route on `hub-ops` | fleet `hub/values.yaml` `mentionRouter.rules` |
| Mac backup | launchd runs `wake_claude.py --poll` every 5 minutes with the assistant Mattermost token from the Keychain. The prompt tells Claude to stay silent if a later post in the thread looks like an answer. `--allowedTools` is a fixed list (Mattermost, and Planka when configured), so a mention run cannot call diagnostics tools the hub-admin role already has | `tools/hub-admin-local-runner/wake_claude.py` |
| Local runner plan | An earlier plan put failover in a workstation package. This decision moves that policy to the server. The package that remains is a poller with no allowlist and no dedupe | `docs/plan/hub-admin-local-runner-plan.md` |

## 3. What was read

- `docs/adr/ADR-011-mattermost-mention-router.md` — intake, fan-out, queue, callers.
- `docs/runbooks/mattermost-mention-router.md` and `docs/guides/mattermost-mention-events.md` — values and the two harness shapes.
- `services/control-api/src/mention-router.js`, `mention-queue.js`, `mention-queue-contract.js`, `schema.sql` — dispatch and the row.
- `charts/axle-hub/templates/_helpers.tpl` — rules JSON. A field the template does not copy never reaches the process. `parseMentionRules` ignores object keys it does not read, so a future `responders` array is safe on an older image only when the chart emits it and the image skips it.
- `tools/hub-admin-local-runner/wake_claude.py` — Keychain poll, the "already answered" prompt, and the hard-coded `--allowedTools` list.
- `services/control-api/src/scopes.js` — hub-admin role scopes, including `diagnostics:read`. `services/mcp-axle/src/edge.js` — the tool catalog the edge already advertises.
- `docs/runbooks/axle-mcp-oauth.md` — the edge exchanges a bearer token. Control API is not a public URL. A workstation long-poll has to land on the MCP host.
- fleet `hub/values.yaml` — the live hub-admin-assistant rule (queue + webhook).

`prd_ok`. The eight decisions below are adopted for the implementation. D1–D7 are the failover decisions. D8 is the tool-permission decision.

## 4. Decisions

### D1. Responders are fleet config

A rule may list `responders` in priority order:

```yaml
responders:
  - name: grok-bot
    route: webhook
    priority: 1
    urlSecretKey: MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL
    authHeader:
      name: Authorization
      secretKey: MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION
  - name: claude-code
    route: queue
    priority: 2
    after: 120s
```

`name` is a short slug. `route` is `webhook` or `queue` (a map with `type` is the same thing). `priority` is a positive integer, unique within the rule. The first responder's `after` is 0. A later `after` (`120s`, `2m`, or a number of seconds) is how long the previous responder has to claim the mention. Webhook URL and auth header stay Secret Manager refs. The chart renders env names, never values.

`route` / `routes` stay valid. An image that does not understand `responders` keeps today's fan-out when `routes` is still present. An image that does understand `responders` uses that list for dispatch and does not also fan the `routes` out. Persona and `ignore` stay on `route`, not on a responder. The chart default remains `enabled: false` and `rules: []`.

Rejected: priority only in the workstation script (that is the Mac Studio script). Rejected: deleting `routes` in the same change as the new image (an old process would fail the rule parse if `routes` disappeared and `responders` was the only key it did not know — it ignores unknown keys, but it still requires `route` or `routes`).

### D2. The server escalates. A responder sees only its own turn

The queue row is the claim record for a responders rule (one row even when the first route is a webhook).

- At eligibility, a webhook responder is POSTed once (`axle.mention.v1`, same HMAC, 8 second cap). HTTP 2xx records delivery. It does not claim and it does not mark the row handled.
- Claim is `mention_queue_ack` with `action: ack` while that responder's window is open. The first claim wins. `action: handled` is the same actor after the reply. `action: renew`, with the same responder and the mention id or post id, refreshes the claim lease. A renewed claim is not webhook-dispatched when the original timeout passes. Another responder's ack or renew is refused. An unrenewed claim still expires: the row returns to pending, that responder is marked expired, and the next responder may be dispatched.
- `mention_queue_admin` (`release` or `reassign`) is the human hub-admin only. Release returns the claim to pending and is audited as `mention.released` with reason `admin`. Reassign moves the hold to a responder still listed on that rule so that responder can ack. A claim whose responder is no longer on the rule returns to pending on the next list, ack, or sweep, with no terminal attempt, so a current responder can take it.
- `mention_queue_list` and the wait endpoint return a row to a queue responder only when it is that responder's turn: every higher responder has missed, been skipped, or let its `after` elapse without a claim. A webhook that is still inside its window is not listed.
- A webhook timeout or non-2xx marks that responder missed. The next responder becomes eligible immediately and does not wait out `after`.
- When the newly eligible responder is itself a webhook, the server POSTs then (not at t=0). That is the optional re-delivery. A queue responder is not POSTed.
- A claim that is never `handled` within `mentionRouter.queue.claimTimeoutSeconds` (default 600) expires. The row returns to pending, that responder is skipped for this mention, and the next one may take it. A late ack from the expired responder is 409.
- The wait endpoint reserves the row (`waking`, 60 seconds) so two pollers do not both launch. The same responder's later wait inside that window reuses the reservation and does not write another `mention.claimed`. Ack confirms it. The 60 second window is not the claim timeout: the holder can still reply after it, until `claimTimeoutSeconds`. When that holder calls wait again after the window without a reply, or `POST /api/hub/mentions/release`, the attempt is marked failed and the row returns to pending so another responder can claim it. A harness error releases the same way.

Rejected: waking every configured harness at t=0 and letting 409 sort it out (that is today's token cost). Rejected: treating webhook 2xx as the claim (Grok returns 2xx before the model runs; the 120s window would never be a claim window).

### D3. A pull harness wakes on a REST long-poll, then a packaged poller

`GET /mentions/wait?responder=claude-code&timeout=25` on the MCP edge proxies to `GET /api/hub/mentions/wait`. The edge is the public host. Control API stays ClusterIP. The body is ids only: `postId`, `rootId`, `channelId`, `channelName`, `rule`, `mention`, `responder`, `receivedAt`. No message text.

The caller is the same principal as `mention_queue_list` (hub-admin human with `mentions:read`, or a chart caller). The new image also accepts scope `mentions:wait` on a caller entry. That scope is not added to the default caller list and not added to the fleet values in the same change as an old image: an old process rejects an unknown scope and refuses to start. A Keycloak client-credentials token whose service account is in `hub-admins`, or an MCP OAuth access token from a local refresh, both present a bearer the edge already exchanges. The poller does not hold a Mattermost token.

`tools/axle-assistant` is the generic poller (one Python script, launchd and systemd user install). Config is the MCP base URL, the responder name, a `tokenCommand` that prints a bearer token, and a harness command. It heartbeats, long-polls, and execs the command only when a mention is returned. The command gets ids in the environment. Claude Code, Codex, and Cursor differ by that command, not by a server route. Publishing to brew, npm, or PyPI can follow. The repo install is the supported path.

Rejected: a poller that speaks MCP (a second client stack on every laptop). Rejected: another per-harness launchd script that searches Mattermost.

### D4. Heartbeat skips a dead primary

`POST /api/hub/mentions/heartbeat` and MCP `mention_responder_heartbeat` record `up`, `down`, or `quota` for a responder name. A report is fresh for 90 seconds. Fresh `down` or `quota` skips that responder for eligibility immediately, including a webhook that would otherwise be POSTed. No report means "use the claim window," not "down." A webhook that has not heartbeated is still tried. The poller sends `up` each loop. Exit code 75 from the harness is reported as `quota`, and a nonzero exit or quota releases the reservation (`POST /mentions/release` on the edge).

Rejected: treating a missing heartbeat as down (a webhook routine that cannot heartbeat would never be tried).

### D5. The server records the claim and the reply

The row stores the responder name, the claim actor, and the Mattermost id of the reply. Audit events `mention.claimed`, `mention.replied`, and `mention.escalated` carry ids and the responder name. They do not carry message text. `mention.received` is unchanged.

On a responders-mode row, `mattermost_reply` requires `responder`. Pass the thread root id or the mention post id. The name must be the one that holds the claim, including a waking hold whose 60 second window has passed. A `pending` reply lock is the in-progress reply and the holder may retry it. A real reply id is 409 `mention already replied`. `mattermost_post` is refused while this caller holds an unhandled claim, while the target channel has an unhandled mention, or when the message references one. A failed reply is an error, not a new channel root. Fan-out rows (no responders) are unchanged, so a current Grok routine keeps working until the image that prefers responders is pinned and the routine is updated to ack and to pass `responder`.

The packaged poller does not tell the model to look for "an answer already in the thread." That heuristic in `wake_claude.py` stays until the Mac job is removed. It is not part of the new path.

Rejected: dedupe by reading the thread from each harness (it spends a turn to discover a reply the server already recorded, and a human reply in the thread looks like the assistant).

### D6. Tenant rollout is the hub chart

The mechanism lives on `charts/axle-hub` `mentionRouter`, not on the spoke chart. A hub is the deployment (Brightwire, Tenant D, the next one). A spoke does not run the mention router.

A tenant sets `mentionRouter.enabled`, the channel and mention, the author allowlist, the responder list, and Secret Manager refs for the webhook URL, the webhook auth header, the signing secret, and the Mattermost outgoing-webhook token. They do not set local allowlists, dedupe windows, or a Mattermost bot token on a laptop.

Setup, written with the poller:

- Grok Bot: webhook responder, priority 1. Verify the HMAC, ack, do the work, reply with `responder`, then `handled`.
- Claude Code: `axle-assistant` with responder `claude-code`, priority 2, `after: 120s`. The harness is `claude -p` with the existing Axle MCP login.
- Codex or Cursor: the same poller, a different command.

Hub-admin skills stay in `docs/skills/hub-admin` and are loaded with `docs_read` after the harness starts. The poller does not copy them.

### D7. Replace the Mac Studio watcher after the image is pinned

Keep the Claude Code MCP login (`claude mcp`, public client `claude-code`). That is how the harness replies.

Remove, on the Mac, after one mention has failed over cleanly and one mention that Grok claimed did not start Claude:

- launchd `ai.brightwire.hub-admin-wake-claude` and `ai.brightwire.hub-admin-watcher`
- `~/Library/Application Support/hub-admin-wake-claude` and `~/Library/Application Support/hub-admin-watcher`
- Keychain item service `axle-hub-admin-mm`, account `hub-admin-assistant` (the Mattermost token)

Leave `tools/hub-admin-local-runner` in the repo until that Mac job is gone, then delete it in a follow-on. Do not delete it in the same change that adds the poller: the rollback is to boot the old job out again.

Rollback: bootout `axle-assistant`, bootstrap the old plist, and leave the image on the build that still fans `routes` out. The fleet rule keeps `routes` so that rollback does not need a values edit.

A rule that moves from a webhook route to a queue route stops naming the webhook URL and auth header keys, and the chart then drops them from the mention-router ExternalSecret. To keep a rollback possible during the soak, list those key names in `mentionRouter.retainedSecretKeys`. The chart keeps them in the ExternalSecret and does not mount them on the control API. Because `control-api-mention-router` sets `creationPolicy: Owner` (and does not use `Merge`), External Secrets Operator sets an `ownerReference` on the Kubernetes `Secret` and replaces `Secret.data` on each sync: emptying `mentionRouter.retainedSecretKeys` while the ExternalSecret remains active (`mentionRouter.enabled: true` or active `assistantQueue` webhook keys) removes those keys from `spec.data`, so ESO prunes the retired keys from the owned `Secret` on the next sync. If `mentionRouter.enabled` is false and `assistantQueue` has no secret keys, emptying `retainedSecretKeys` stops rendering the ExternalSecret altogether; deleting that ExternalSecret causes Kubernetes garbage collection (via the `Owner` `ownerReference`) to delete the owned Kubernetes `Secret` as well (`deletionPolicy: Retain` only retains the `Secret` if a remote Secret Manager entry is deleted while the ExternalSecret still exists).

### D8. Tool permissions come from the server

The Mac watcher passes a fixed Claude `--allowedTools` list (`mattermost_get_thread`, `mattermost_reply`, `mattermost_list_mentions`, plus Planka when the config asks for it). A run started from a mention cannot call the read-only diagnostics tools the Hub Admin Assistant Keycloak role already allows: `diagnostics_*`, `tenants_pods`, `tenants_podLogs`, `tenants_events`, `tenants_diagnostic_run`, and `tenants_diagnostic_get`.

The MCP edge publishes the list. Nothing on the workstation names tools.

- Scopes come from `scopesForHumanRole` and `scopesForRole` in `services/control-api/src/scopes.js`, the same lists the control API stamps on a principal. The edge copies the role's scopes onto the exchanged principal. It does not read the OAuth `scope` claim (`openid`, `axle-mcp`, and the rest).
- A catalog tool is included when those scopes include its contract scope. Diagnostics reads accept `diagnostics:read` or the older `directives:diagnostic`. Mention tools accept `mentions:read` and `mentions:ack`.
- Some tools are granted by the hub-admin role rather than by a scope string. They stay on the list for a hub-admin session: repository writes including `repos_pull_merge`, run-diagnostic, announcements, conversation, cancel, Pulse render, and the flag-gated hub Planka, Mattermost, and runners tools. Putting `repos_pull_merge` on the list does not merge. The control API still applies `policies/merge-classes.yaml` (`assertCanMerge`) when the tool is called. The poller does not drop write or merge names, and it does not keep a second list.
- `GET /me` on the MCP edge returns `{ role, scopes, allowedTools }` after the same bearer exchange as `/mentions/wait`. The body has no email and no token. `operator_identity` and `operator_capabilities` return the same `allowedTools` array when a session asks over MCP.
- `tools/axle-assistant` calls `GET /me` and passes exactly those names to the harness. For Claude Code each name is prefixed `mcp__axle__`. The prefix is how that harness spells a tool. It is not an allow list. Config that contains `allowedTools`, `allowed_tools`, or a harness argument that names an `mcp__` tool is refused. If `GET /me` fails or returns no names, the harness does not start.

Rejected: a checked-in allow list the poller unions with the server (that is the Mac watcher, and it drifts). Rejected: stripping merge tools out of the harness list and re-implementing merge class on the laptop.

## 5. Compatibility and rollout

1. Code and chart merge. The chart emits `responders` when values set them, and still emits `routes` when values set them. Default rules stay empty. `enabled` stays false in the chart.
2. Fleet values gain `responders` and keep the current `routes`. An old chart drops `responders` on render. An old image ignores the key if a new chart emits it and still dispatches `routes`. Behavior does not change.
3. `main` publishes control-api and mcp-axle images. Pin those images in fleet after that publish. That pin is not part of the values pull request.
4. Update the Grok routine: ack before the model, pass `responder: grok-bot` on `mattermost_reply`, heartbeat `quota` when the provider refuses. Then the pinned image's responders path is the live path.
5. Install `axle-assistant` on the Mac. Confirm an empty wait does not start `claude`, and that a real launch passes the `GET /me` tool list and no other names. Then do D7.

Persona route `carlos-admin` is untouched. Private channels and direct messages stay out of scope (ADR-011). Control API stays one replica. Escalation state is on the queue row, so a restart does not forget a claim. The in-memory rate limit is unchanged.

## 6. Out of scope

- Deleting `tools/hub-admin-local-runner` before the Mac job is gone.
- Pinning images in the fleet values change.
- Pinning the client-credentials client in the same pull request as an old control-api image. Route A (below) is that client. An old process rejects an unknown `mentionRouter.queue.callers` kind and refuses to start.
- Spoke-chart copies of the router.

## 6a. Route A: client credentials (approved 2026-10-22)

Casey approved this follow-on on 2026-10-22. It is the client-credentials half of D3. The poller can still use a hub-admin MCP access token. This route is the one that does not depend on a browser refresh.

`keycloak.realmBootstrap.hubRealm.responderClients` is empty in the chart. Fleet lists `axle-responder-claude-code`. The realm bootstrap Job creates that confidential client with the service account in `hub-admins` and an access-token audience of `mcp-axle`, which is what the MCP edge exchanges. Browser login on that client is off. The Job writes Kubernetes Secret `keycloak-client-axle-responder-claude-code` in the platform namespace (`clientId`, `clientSecret`, `issuer`) and does not log the secret. It does not copy the value to Secret Manager. ExternalSecret only reads Secret Manager. Fetch and Keychain steps: `tools/axle-assistant/guides/claude-code.md`.

The exchanged token is kind `service-account`, not a person. It has no email and no human scopes, so it is not an operator. `GET /me`, `GET /mentions/wait`, `POST /mentions/heartbeat`, and `POST /mentions/release` accept it. `mentions:wait`, `mentions:read`, and `mentions:ack` are allowed when `mentionRouter.queue.callers` lists `kind: service-account` and `clientId: axle-responder-claude-code` with those scopes. The chart default caller list does not include it.

Merge the axle change first. Pin the control-api image, the mcp-axle image, and the axle-hub chart. Then merge the fleet values that enable the client and add the caller. Then load the Secret into the Keychain and install `axle-assistant`. Do not merge the fleet values onto an older image or chart.

## 7. Sources

- `brightwire-ai/axle:docs/adr/ADR-011-mattermost-mention-router.md`
- `brightwire-ai/axle:docs/guides/mattermost-mention-events.md`
- `brightwire-ai/axle:docs/runbooks/mattermost-mention-router.md`
- `brightwire-ai/axle:services/control-api/src/mention-router.js`
- `brightwire-ai/axle:services/control-api/src/mention-queue.js`
- `brightwire-ai/axle:charts/axle-hub/values.yaml`
- `brightwire-ai/axle:tools/hub-admin-local-runner/wake_claude.py` — hard-coded `--allowedTools`
- `brightwire-ai/axle:services/control-api/src/scopes.js` — hub-admin role scopes, including `diagnostics:read`
- `your-org/fleet-repo:hub/values.yaml` — live `mentionRouter.rules` for `hub-admin-assistant`

### Card event follow-up replies and root-post age

A claimed card event permits one follow-up reply in its STATE `origin: thread:<rootId>`, even when the original mention at that root has already been answered. Pass the claimed row's `cardId`, `eventId`, and `responder` to `mattermost_reply` (or `hub_chat_reply`) with the origin thread as `postId` (`threadId` for hub chat). The event ID binds retries to that event; a different card or origin is refused. Events coalesce within the same card and origin thread; coalesced event IDs share one reply reservation. Concurrent event replies cannot reuse an in-flight reservation. A failed send releases the reservation for retry; a successful send marks the event handled.

Root posts are guarded only by mention rows created within `MENTION_ROUTER_QUEUE_ROOT_GUARD_MAX_AGE_HOURS` (default 24, range 1–2160 hours). The age uses the original mention timestamp, falling back to receipt time. This does not change queue retention or release claims. Older rows are filtered before the scan limit so they cannot hide fresh mentions.
