# Hub Mattermost mention router

The Control API receives Hub Mattermost outgoing-webhook posts at `POST /api/hooks/mattermost`, checks the webhook token, and routes an `@` mention. A match wakes a hub persona, sends a signed webhook to a harness, stores the mention for a pull harness, or does several of those. The reply belongs in the same thread. Decision: [ADR-011](../adr/ADR-011-mattermost-mention-router.md). How a harness verifies the signature or pulls the queue and answers: [mention events](../guides/mattermost-mention-events.md) (`docs_read` path `docs/guides/mattermost-mention-events.md`). Ordered responders and the claim window: [mention responders](../guides/mention-responder-escalation.md).

`mentionRouter.enabled` is false in the chart. This runbook is the rollout. Do not put the webhook token or the signing secret in git, in a values file, or in a pull request.

## What Mattermost will and will not send

Outgoing webhooks fire only in a **public** channel. A private channel, a direct message, and a group message never call this endpoint. One webhook per public channel, content type `application/json`, trigger words **empty**: every post in that channel is delivered, including a reply whose text is not the first word.

Leave trigger words empty. A trigger word matches the first word of the post only, so `hey @hub-admin-assistant` would never fire. Leaving **Channel** blank does not watch every public channel unless trigger words are set, and those words still match only the first word. Do not create that webhook. It misses a mention in the middle of a sentence, and it still misses every private channel.

## Every team channel, including private

With the router enabled, control-api also opens a Mattermost websocket as the control-api bot (`MATTERMOST_BOT_TOKEN`, axle-control on this hub). `posted` and `post_edited` in a public or private **team** channel are handed to the same `POST /api/hooks/mattermost` handler when the text `@mentions` a username in `mentionRouter.rules`. The socket is not a second HTTP route. Direct messages and group messages are ignored.

On pod start and on every socket reconnect the listener re-reads team-channel posts since the newest post id it has already handed to the router, and never further back than 30 minutes. The same hook dedupes by post id, so a post already routed in this process or already stored on `mention_queue` is not dispatched again.

The bot only sees a channel it has joined. Set `mentionRouter.listener.botUsername` to that bot's username (or add the username to `hubMattermost.channelAutoJoin.users`) and keep `channelAutoJoin.enabled` and `includePrivate: true`. The CronJob uses `mmctl --local`. The bot token cannot invite itself into a private channel, and the chart does not grant `system_admin`. A channel created after the last run stays invisible until the next run (`schedule`, default every 10 minutes). Run the job once if a private channel has to be covered before then.

`MENTION_ROUTER_LISTENER` defaults on. Set `mentionRouter.listener.enabled: false` to keep outgoing webhooks as the only intake.

An existing per-channel webhook, such as the hub-ops webhook owned by axle-control, can stay. The same post delivered by the webhook and the socket is `duplicate` inside the replay window. No Mattermost console change is required to widen coverage. Do not clear the hub-ops webhook's channel, and do not add trigger words.

A rule with `channel` omitted, or `channel: "*"`, matches every channel this intake delivered. A rule that still names `hub-ops` matches only that channel. `authors` is unchanged.

The callback URL is in-cluster. Mattermost runs in the `hub` namespace. The control API Service is `control-api` in the `platform` namespace, port 8080:

`http://control-api.platform.svc.cluster.local:8080/api/hooks/mattermost`

The chart allows that path only when `mentionRouter.enabled` is true: NetworkPolicy `axle-egress-mattermost-mention-router` in the chat namespace. Platform ingress from the `hub` namespace to control-api is already allowed. Enabling the router also requires `controlApi.enabled`, `chat.enabled`, and `chat.network.enabled`. The render fails closed otherwise.

The handler answers 202. The JSON body has no `text` field, so Mattermost does not post it into the channel. A persona turn takes longer than Mattermost's outgoing-integration timeout. The model run is not inside this request. If Mattermost times out and retries, the same `post_id` inside the replay window (default 600 seconds) is `duplicate` and is not routed again. Dedupe and the rate limit are in memory, and `controlApi.replicas` is 1.

## Secrets

Create both values in Secret Manager before setting `mentionRouter.enabled: true`. The chart does not create them. The ExternalSecret `control-api-mention-router` reads:

| Secret Manager name | Kubernetes key | What it is |
|---|---|---|
| `platform--control-api--MATTERMOST_OUTGOING_WEBHOOK_TOKEN` | `MATTERMOST_OUTGOING_WEBHOOK_TOKEN` | The token Mattermost shows when the outgoing webhook is saved. One token, or several separated by newlines or commas (one webhook per channel). Each token at least 16 characters. |
| `platform--control-api--MENTION_ROUTER_SIGNING_SECRET` | `MENTION_ROUTER_SIGNING_SECRET` | HMAC key for outbound harness webhooks. At least 16 characters. Required when any rule has a webhook route. Give it to the harness out of band. |
| `platform--control-api--MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL` | `MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL` | Optional. The https harness URL when the rule uses `urlSecretKey` instead of a literal `url`. The chart adds this key only when a rule names it, or when it is listed in `mentionRouter.retainedSecretKeys`. |
| `platform--control-api--MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION` | `MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION` | Optional. The static auth header value, for example `Bearer ...`, when the webhook route sets `authHeader.secretKey`. Not the header name. The chart adds this key only when a rule names it, or when it is listed in `mentionRouter.retainedSecretKeys`. |
| `platform--control-api--MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL` | `MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL` | Optional. Background `axle.work.v1` URL for the `grok-bot` responder when that responder sets `workUrlSecretKey`. `axle.mention.v1` stays on the primary URL. Omit the key and work events use the primary webhook. |
| `platform--control-api--MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET` | `MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET` | Optional. HMAC secret for that work URL when the responder sets `workSecretKey`. At least 16 characters. When omitted, work posts use `MENTION_ROUTER_SIGNING_SECRET`. |
| `platform--control-api--MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION` | `MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION` | Optional. `Authorization` value for the work webhook (`Bearer ...`) when the responder sets `workAuthHeader.secretKey`. A separate Grok Bot routine has its own Bearer token. When omitted, work posts reuse the primary `authHeader`. A pasted `Authorization: Bearer ...` prefix is stripped. |

To keep retired webhook URL or auth header keys in the ExternalSecret after the routes that named them are gone, list those key names in `mentionRouter.retainedSecretKeys` for the rollback soak. The control API does not mount retained keys. Because `control-api-mention-router` sets `creationPolicy: Owner` (without `Merge`), External Secrets Operator sets an `ownerReference` on the Kubernetes `Secret` and replaces `Secret.data` on each sync: emptying `retainedSecretKeys` while the ExternalSecret remains active (`mentionRouter.enabled: true` or active `assistantQueue` webhook keys) removes those keys from `spec.data`, so ESO prunes the retired keys from the owned `Secret` on the next sync. If `mentionRouter.enabled` is false and `assistantQueue` has no secret keys, emptying `retainedSecretKeys` omits the ExternalSecret itself; deleting that ExternalSecret causes Kubernetes garbage collection (via the `Owner` `ownerReference`) to delete the owned Kubernetes `Secret` as well (`deletionPolicy: Retain` only retains the `Secret` if a remote Secret Manager entry is deleted while the ExternalSecret still exists).

Generate the signing secret on a trusted machine and paste it only into Secret Manager and the harness's secret store. Example shape, not a value to reuse: `openssl rand -base64 32`.

A missing key leaves the ExternalSecret unsynced. Both keys are required `secretKeyRef`s, so the control-api pod does not start until they exist.

The existing bot token `platform--control-api--MATTERMOST_BOT_TOKEN` is still how the router reads `GET /api/v4/posts/{id}` and `GET /users/me`. It is not the webhook token. Persona replies still need `HUB_MATTERMOST_ASSISTANT_TOKEN` or a `hubMattermost.personaAccounts` entry, the same as any other hub thread relay.

## Mattermost admin steps

Do this once per public channel that should be watched (for example `hub-ops`). A system admin enables the feature. A team admin of the hub team creates the webhook.

1. Sign in to Hub Mattermost (`https://hub-threads.<domain>`, fleet `chat.hostname`) as a system admin.
2. Open **System Console → Integrations → Integration Management**.
3. Set **Enable Outgoing Webhooks** to true. Save.
4. Leave **Enable integrations to override usernames** and **Enable integrations to override profile picture icons** as they are. This router does not answer with a webhook `text` body, so those overrides are not how replies are authored.
5. Confirm the channel is public. Channel menu → **Channel Settings** (or **View Info**). A private channel cannot use an outgoing webhook. Change it to public only if that is an explicit decision. Do not make a private channel public just to satisfy this router.
6. Open the product menu → **Integrations → Outgoing Webhooks → Add Outgoing Webhook**.
7. Set **Title** to `Axle mention router — <channel>` and a description that says posts are matched for `@` mentions by the control API.
8. Set **Content Type** to `application/json`.
9. Set **Channel** to that public channel. Do not leave it blank.
10. Leave **Trigger Words** empty. Leave **Trigger When** at its default. Empty trigger words plus a channel is what delivers every post and every thread reply.
11. Set **Callback URLs** to `http://control-api.platform.svc.cluster.local:8080/api/hooks/mattermost`. One URL. No query string. The token travels in the JSON body.
12. Save. Mattermost shows the **Token** on the next page. Copy it then. It is not shown again in full. If you lose it, regenerate the webhook and replace the Secret Manager value.
13. Put the token in `platform--control-api--MATTERMOST_OUTGOING_WEBHOOK_TOKEN`. A second channel is a second outgoing webhook and a second token in the same secret, one token per line. Do not paste the token into fleet values, a pull request, a log, or a Mattermost post.

After the control-api pod is running with the router enabled, post `@<mentioned-username> hello` in that channel as an allowlisted author. `GET /api/tenants/hub/audit?event=mention.received` should show the post id and an outcome (`routed`, `nomatch`, `ignore`, `loop`, or `rate_limited`) and must not show the message text or the token.

## Fleet values

Set these in fleet `hub/values.yaml` (chart `charts/axle-hub`, key `mentionRouter`). Pin a control-api image and an axle-hub chart that contain this router before `enabled: true`. This repository's default stays false.

```yaml
mentionRouter:
  enabled: true
  replayWindowSeconds: 600
  rateLimit:
    perAuthorPerMinute: 6
    perChannelPerMinute: 30
  ignoreUsernames:
    - hub-admin-assistant
    - carlos-admin
  rules:
    - name: hub-admin-assistant
      # Omit channel, or set "*", for every team channel the intake delivered.
      mention: hub-admin-assistant
      authors: [casey, carlos]
      routes:
        - type: queue
        - type: webhook
          urlSecretKey: MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL
          authHeader:
            name: Authorization
            secretKey: MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION
    - name: hub-ops
      mention: hub-ops
      route:
        type: persona
        persona: main
        slug: hub
    - name: drop-noise
      channel: hub-ops
      mention: noisy-bot
      route:
        type: ignore
```

A literal webhook `url` must be `https` and must not contain a username or password. `urlSecretKey` names a key in the same ExternalSecret instead of putting the URL in git. `authHeader.secretKey` is the header value (`Bearer ...`), and `authHeader.name` is the header name (`Authorization`). Do not put the value in the values file. The first matching rule wins. `route` is one route. `routes` fans out, so a webhook harness and a pull harness can both be configured and switching is a values change. `channel` may be omitted, or set to `*`, to match every channel the intake delivered. A named channel still matches only that channel. `authors` may be omitted to allow every non-loop author. Usernames are case-insensitive. `@` is optional.

```yaml
mentionRouter:
  listener:
    enabled: true
    botUsername: axle-control
```

`botUsername` is merged into the channel auto-join user list when that CronJob is enabled. On this hub the control-api bot is `axle-control`. Putting the same name in `channelAutoJoin.users` is the same membership. The listener does not start until the control-api image that contains it is pinned. An older image ignores `MENTION_ROUTER_LISTENER`.

`ignoreUsernames` are never routed, except an account that is also in `assistantUsernames`. Keep the reply accounts there (`hub-admin-assistant`, and the username the hub gateway is posting as). On this hub that username is still `carlos-admin`. `@hub-ops` is a router rule so the new handle wakes persona `main` before the Mattermost user is renamed. Do not also route `carlos-admin` while the gateway answers that username: the two paths post two replies. After the rename (same Mattermost user id, username `hub-ops`), move `hub-ops` into `ignoreUsernames`, delete the `hub-ops` rule, and route `carlos-admin` to persona `main` with authors omitted. The control-api bot is ignored from `GET /users/me` as well. A post with `from_bot`, `from_webhook`, or `is_bot` is ignored, unless its author is an assistant or agent author below.

### Assistant mentions and the loop guard

```yaml
mentionRouter:
  assistantUsernames: [hub-admin-assistant]   # default
  agentAuthors: [carlos-admin]            # chart default; fleet rule authors must list the seat
  loopGuard:
    maxExchanges: 6                           # default, 1-50
```

An author in `assistantUsernames` is routed like a human hub admin. Its `@hub-ops` wakes persona `main` with the same thread and the same session key as Casey's. A rule with `authors` must list the assistant account. A rule with no `authors` already allows it. A mention of the assistant's own handle is `self`. `@carlos-admin` is answered by the hub gateway, not by the router, and the gateway already reads assistant posts.

An author in `agentAuthors` (an agent seat, such as `carlos-admin`) is routed only to a rule whose mention is an assistant account. That is the reverse direction, agent to `@hub-admin-assistant` to the assistant. The rule's `authors` must list the seat. Casey decided on 28 October 2026 that `carlos-admin` is an agent author, so that mention wakes the assistant. The Mac Studio wake runner does not also list `carlos-admin` in `allowed_authors`. If it did, the mention would be answered twice. A seat that mentions another seat is `loop`. A seat that mentions itself is `loop`.

The guard reads the thread on each mention. A machine post is one by an assistant, an agent author, an `ignoreUsernames` account, the control-api bot, a bot user, or a post with `from_bot`, `from_webhook`, or `from_axle`. An exchange is a machine post that mentions a machine handle other than its own author. Machine handles are those accounts and every rule mention. The router counts exchanges back to the last human post, and adds the current post. Over `maxExchanges` is `loop_guard` with reason `cap`. The same author posting the same text twice in that run is `loop_guard` with reason `repeat`. Any human post in the thread resets the count. If the thread cannot be read, the mention is routed and the audit row has `loopGuard: unavailable`.

A guarded mention is not silent. The control-api bot posts one note in the thread, with no `@` in it, and audits `mention.loop_guarded` (`direction: inbound`, reason, count, targets, note post id). One note per run: a later trip in the same run is audited with `alreadyNoted: true` and posts nothing. The note has `props.axle_loop_guard`, so it does not count as a human post.

The assistant's `mattermost_reply` applies the same guard before it posts. When a reply names an agent and the thread is over the cap, the handle is written without `@` (`hub-ops`), an italic note is added to the end of the reply, the tool result has `loopGuard.state: tripped`, and the audit is `mention.loop_guarded` with `direction: outbound`. The gateway does not wake. A `hub_conversation` relay post is checked by the router, not by this reply check.

`responders` is the failover list. An image that understands it dispatches that list and does not also fan `routes` out. Keep `routes` on the same rule until every hub is pinned to that image: an older image ignores `responders` and still fans `routes` out. `after` on a later responder is the claim window (`120s`, `2m`, or a number of seconds). The first responder's `after` is omitted. HTTP 2xx is delivery, not a claim. Claim is `mention_queue_ack`. A missed webhook escalates immediately. Fresh heartbeat `down` or `quota` skips that responder. `GET /api/hub/mentions/wait` (edge path `/mentions/wait`) returns ids only. `GET /me` on the edge returns the caller's role scopes and `allowedTools`. A pull harness passes that list through and does not keep its own. Write and merge names stay on the list; merge class is still enforced on the control API. Decision and the Mac Studio cutover: [mention responders](../guides/mention-responder-escalation.md).

```yaml
responders:
  - name: grok-bot
    route: webhook
    priority: 1
    urlSecretKey: MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL
    authHeader:
      name: Authorization
      secretKey: MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION
    # Optional separate queue for axle.work.v1 (routines and card.stall).
    workUrlSecretKey: MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL
    workSecretKey: MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET
    workAuthHeader:
      name: Authorization
      secretKey: MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION
  - name: claude-code
    route: queue
    priority: 2
    after: 120s
```

A rule may set one work webhook for every webhook route and webhook responder that does not set its own. `axle.work.v1` (routines, `card.stall`, follow-ups) goes there. `axle.mention.v1` stays on the primary URL. Omit the keys and work events keep using the mentions webhook.

```yaml
- name: hub-admin-assistant
  mention: hub-admin-assistant
  workUrlSecretKey: MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL
  workSecretKey: MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET
  workAuthHeader:
    name: Authorization
    secretKey: MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION
  responders:
    - name: grok-bot
      route: webhook
      priority: 1
      urlSecretKey: MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL
```

The values are Secret Manager keys (`platform--control-api--` plus the key). Do not put the URL or the secret in git. Brightwire fleet does not set this yet, so work events still arrive on the mentions webhook until `hub/values.yaml` names the keys and the control-api image that inherits a rule-level work URL is pinned.

`controlApi.threadLoop.enabled` stays false. A hub that wants the closed loop sets it true after this image is pinned. The default digest is 08:00 America/Chicago, weekdays, in `hub-ops`. `followup: post` writes one note in the bound thread as the control-api bot. `followup: wake` enqueues `axle.work.v1` with that thread's root instead. Parked cards stop re-firing `HUMAN_HANDOFF` and show up in the digest. Tenant A and Tenant D opt in the same way, per hub, when they want it.

A `persona` route wakes that hub persona with model `agent` (the seat chain). `slug` must be `hub`. The reply is posted into the thread by the conversation relay, not by the harness. A `webhook` route is the signed POST in the harness guide. A `queue` route stores the mention. `mention_queue_list` and `mention_queue_ack` are the Axle MCP tools. Callers are the hub-admin human (scopes `mentions:read` and `mentions:ack`) and the chart list `mentionRouter.queue.callers` (default includes that role and the `hub-admin-assistant` persona). A mention-responder poller is a third kind: `service-account` with `clientId` (Brightwire: `axle-responder-claude-code`) and scopes `mentions:wait`, `mentions:read`, and `mentions:ack`. That client is `keycloak.realmBootstrap.hubRealm.responderClients`. Its secret is Kubernetes Secret `keycloak-client-<clientId>` in the platform namespace, not a Secret Manager key. Add the caller only after the control-api image that understands `service-account` is pinned. An older process rejects the kind and refuses to start. Fetch and Keychain: `tools/axle-assistant/guides/claude-code.md`. A webhook 2xx marks the queued row handled unless someone already acked it. A webhook miss leaves the row pending. The first ack wins. Rows older than `queue.retentionHours` (default 168) are deleted, and pending rows stop at `queue.maxPending` (default 500). `ignore` matches and does nothing, and it cannot be combined with another route.

Also required, already true on a hub that runs Mattermost and the control API: `controlApi.enabled`, `chat.enabled`, `chat.network.enabled`. The control API reaches Mattermost at `https://hub-threads.<domain>` through the existing internet egress. No new control-api egress rule is required for the post lookup or the reply.

## What to check after enable

- ExternalSecret `control-api-mention-router` is `SecretSynced`.
- The control-api pod has `MENTION_ROUTER_ENABLED=true` and the two keys from the secret. The values are not in the rendered manifest.
- NetworkPolicy `axle-egress-mattermost-mention-router` exists in the `hub` namespace.
- A post that mentions nobody is `nomatch` on a channel webhook. The listener does not deliver that post, so it has no audit row. A post by `hub-admin-assistant` that mentions `@hub-ops` is `routed`, with `loopGuard: ok` on `mention.received`. A post by `carlos-admin` is `loop` unless it is in `agentAuthors`. An allowlisted mention of a persona rule opens a conversation whose session key is `agent:<persona>:mention:<thread id>` and whose model is `agent`.
- Control-api logs `mention listener authenticated` after the socket authenticates. A private-channel mention from an allowlisted author has `intake: listener` on `mention.received`.
- A harness POST carries `X-Axle-Signature` and a body whose `schema` is `axle.mention.v1`. When the route sets an auth header, that header is present and its value is not in the rendered manifest. The harness replies with `mattermost_reply`, and the reply's `root_id` is the thread root.
- A queue route leaves a pending row until the webhook returns 2xx or a caller acks it. `mention_queue_list` shows channel, root id, post id, author, text, and timestamp. A second ack of the same post is 409. The audit for the list and the ack has no message text.
