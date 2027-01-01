# Control API

The Control API (`services/control-api`) is the hub service that records and applies platform actions. Agents, sidecars, runners, and the hub admin's assistant all meet it. It is private. People reach it through [Axle MCP](axle-mcp.md) or through Pulse, not through a public ingress.

A bearer token is required on `/api` paths. Inbound hooks authenticate with their own shared secret instead: `POST /api/hooks/litellm`, `POST /api/tenants/:slug/hooks/planka`, and `POST /api/hooks/mattermost`. The process exits at startup if `HUB_TOKEN` is unset. Who each token is belongs on [Identity and roles](identity-and-roles.md). This page is the surface those identities call.

The README in `services/control-api/README.md` still describes a separate `operator` role next to `hub-admin`. The server enforces `services/control-api/src/scopes.js`: the only human role there is `hub-admin`. The `operators` group maps to nothing (`services/control-api/src/oidc.js`).

## Route families

`openapi.yaml` is the contract. The families a hub admin actually uses:

| Family | What it is for | Typical routes |
|---|---|---|
| Tenants | The roster the API is serving | `GET /api/tenants`, `GET /api/tenants/:slug` |
| Decommission preview | Read-only spoke retirement dry run, default off | `GET /api/tenants/:slug/decommission-preview` |
| Directives | One in-flight order per tenant, written onto ConfigMap `axle-directives` | `POST /api/tenants/:slug/directives`, result posted by the sidecar |
| Requests | A want from a spoke or a persona, decided on the hub | `POST /api/tenants/:slug/requests`, `POST /api/requests/:id/approve` and the decision routes below |
| Audit | Append-only history | `GET /api/tenants/:slug/audit` |
| Docs and digest | Markdown the assistant reads, and the daily change summary | `GET /api/docs`, `GET /api/docs/list`, `GET /api/digest` |
| Diagnostics | Read-only pods, logs, events, Argo applications | `GET /api/diagnostics/*` |
| LiteLLM | Health, models, keys, allowlist, reconcile | `GET /api/llm-proxy/*`, `POST /api/llm-proxy/reconcile` |
| Releases | Catalog of built images and packs | `GET /api/releases` |
| Runners | A job that opens a pull request | `POST /api/runners` |
| Secrets | Names and metadata. A value write is a separate human route | `GET /api/secrets`, `POST /api/secrets/:name/value` |
| Conversations | The `hub_conversation` brief | `POST /api/conversations` |
| Hub desks | Planka, hub chat (Mattermost or Teams, plan unit A11), and hub-admin runner briefs | `POST /api/hub/planka`, `POST /api/hub/chat`, `POST /api/hub/mattermost`, `POST /api/hub/runners` |
| Mention hook | Hub Mattermost outgoing webhooks. No bearer. The body token is the webhook secret | `POST /api/hooks/mattermost` |
| Break-glass | A record of a time-boxed human window. The API does not grant IAM | `POST /api/tenants/:slug/breakglass` |
| Lessons | A spoke's proposed improvement, redacted before it is stored | `POST /api/tenants/:slug/lessons` |
| Site review | Read model of the tenant website | `GET /api/tenants/:slug/site-review` |

The decommission preview is documented in [spoke decommission preview](../design/spoke-decommission-preview.md). It stays off unless `SPOKE_DECOMMISSION_PREVIEW_ENABLED=true`, inventories the source hub only, and performs no write.

Hub-agent tokens are scoped. A token on the wrong route is 403. Tenant tokens (`axt_<slug>_`) see only their own slug. The hub token bypasses scopes and is break-glass ([ADR-006](../adr/ADR-006-operating-model.md)).

Human hub-admin sessions are limited to `HUMAN_ROUTES` in `services/control-api/src/app.js`, plus a short list of diagnostic and model sign-in directive routes the same file admits by role. A tenant-bound human on a hub-wide route is 403.

## Requests and approvals

A request is how a spoke asks for a change it cannot make alone ([ADR-003](../adr/ADR-003-hub-spoke-contract.md), channel 3). Filing is `POST /api/tenants/:slug/requests`.

```mermaid
sequenceDiagram
  participant Spoke as Spoke persona
  participant API as Control API
  participant Admin as Hub admin
  participant Fleet as Fleet repo
  Spoke->>API: File a request
  API->>Admin: Preview shows hash and policy
  Admin->>API: Approve with that hash
  API->>Fleet: Open a pull request or write a directive
  Fleet-->>API: Merge poller marks applied
```

Decision routes on `POST /api/requests/:id/`:

| Action | Who | What changes |
|---|---|---|
| `approve` | Hub admin, or a hub agent inside `policies/delegation.yaml` | Applies the kind, or moves to `needs-human` when the kind is outside the bounds |
| `reject` | Hub admin | Status `rejected`. Spoke agents read `outcome` as refused |
| `close` | Hub admin, or a hub agent for kind `support` | Status `closed`. Terminal, and not a refusal. A person uses `superseded`, `tracked_elsewhere`, `duplicate`, `no_longer_needed`, `completed_elsewhere`, or `other`. A hub agent uses the same set without `other`, with a required note, and a pull-request URL or request id when the reason is tracked or completed elsewhere. The audit actor names the agent. Every other kind stays human |
| `cancel` | Hub admin by role, or a hub agent with `requests:cancel` | Pending `site-publish` only. Does not publish |
| `applied` | Hub admin, for kinds with no automated apply (`support` today) | Records that the person did the work by hand |
| `needs-human` | Hub token, or a hub agent with `requests:triage` | Parks the request for a person |
| `comments` | Hub admin or any hub agent writes. The owning spoke may read | Append-only markdown note. Does not change status, decision, `payloadHash`, or `updatedAt` |

An Axle MCP decision sends `channel: mcp` and the preview's `payloadHash` and `updatedAt`. The API compare-and-sets both. A changed request is 409. A human audit actor is `hub-admin:<email>`. A hub-agent support close is `hub-agent:<persona>`. A comment is not one of these decisions. `POST /api/requests/:id/comments` does not send a preview hash and does not update the requests row, so a preview taken before the comment still matches. Recipe: [request decisions](../skills/hub-admin/request-decisions/SKILL.md).

What approval does depends on the kind (`services/control-api/README.md`):

- `budget`, `module-optin`, and `policy` open a fleet pull request. A poller (60s) marks the request `applied` when it merges, or `rejected` when it closes unmerged.
- `persona` writes an `apply-overlay-patch` directive. The sidecar merges it into `agents.local.json5`.
- `site-publish` is never delegated to a hub agent. The production path is the tenant publisher through Pulse. See [Modules](modules.md).
- `integration` tool-grant opens a fleet pull request that adds tool names to that spoke's gateway override.
- `pack-pin` and `image-pin` open a pull request that changes only the pin lines. `image-pin` and `secret-rotate` are not delegable in code (`NOT_DELEGABLE_KINDS`). Listing them in `delegation.yaml` changes nothing.
- A hub-agent approval outside `policies/delegation.yaml` becomes `needs-human` and the call answers 409. A human approver record bypasses those bounds. A persona cannot send that record.

`coreApproval` on the hub-admin principal is what lets that person approve a policy request and anything else the server marks needs-human. Source: `services/control-api/src/scopes.js`.

## Card turns and sweep turns

A sweep in `act` mode, and the fast path, create a directive of type `run-turn` when a fresh card finding should wake a persona. The default model on that directive is the sentinel `agent`. The sidecar omits the gateway model override, so the seat's own chain runs. An explicit pin such as `litellm/default` is sent through as the model for that turn. Source: `services/control-api/src/sweep.js` (`TURN_DEFAULTS.model`), `services/control-api/src/directives.js`, `services/sidecar/src/handlers.js`.

```mermaid
flowchart LR
  sweep["Sweep or fast path"] --> note["run-turn on axle-directives"]
  note --> side["Sidecar"]
  side --> gw["Gateway agent call"]
  gw --> chain["Seat model chain"]
```

The same `run-turn` handler serves these issuers. They differ by session and by correlation id.

| Issuer | Session | Correlation id |
|---|---|---|
| Project sweep, fast path, review kickback | `agent:<seat>:card:<cardId>` | `sweep:<slug>:<cardId>:<ms>` |
| Hub conversation (`hub_conversation`, mode `turn`) | `agent:<persona>:conversation:<id>` | `conversation:<id>` |
| Mattermost mention router, persona route | `agent:<persona>:mention:<threadId>` | `conversation:<id>` |

Spend for a sweep turn is read back later by that correlation id. The turn has chat delivery off and the message tool disabled, so it cannot post into a channel. The default timeout in the sweep is 300 seconds, capped by the directive validator. Tools on a sweep turn are the Planka card tools in `TURN_DEFAULTS`.

A sweep does not wake a card that is already a human gate. Cost warnings are comments and labels, not turns. Source: `services/control-api/src/sweep.js`.

Mode `chat` on a spoke Mattermost is a different directive, `chat-turn`. It is visible in the spoke's hub channel. The hub itself uses mode `turn` only. See [Axle MCP](axle-mcp.md).

## Mattermost mention hook

`POST /api/hooks/mattermost` is the Hub Mattermost mention router ([ADR-011](../adr/ADR-011-mattermost-mention-router.md)). Mattermost outgoing webhooks in public channels POST here with no trigger words. The body `token` is compared with Secret Manager `platform--control-api--MATTERMOST_OUTGOING_WEBHOOK_TOKEN`. The token is not logged.

A matching fleet rule (`mentionRouter.rules`) fans out to one or more routes: wake a hub persona with the conversation `run-turn` above (model `agent`), POST an HMAC-signed `axle.mention.v1` body to a harness URL (optional static auth header from Secret Manager), store the mention for a pull harness (`mention_queue_list` / `mention_queue_ack`), or ignore it. A webhook that does not return 2xx leaves the queue row pending. The first ack wins. The reply goes back into the same thread (`root_id`). Bot authors, configured ignore usernames, and this service's own bot are not routed. The chart flag defaults off. Runbook: [mattermost mention router](../runbooks/mattermost-mention-router.md). Harness guide, on the `docs_read` list: [mention events](../guides/mattermost-mention-events.md).

Audit events are `mention.received`, `mention.routed`, and `mention.dispatch_failed`, actor `mattermost`. They store ids and `textBytes`, not the message. A conversation opened from a mention is actor `mention-router`.

## Request log

Each `/api` response writes one JSON line to stdout with `msg` `request`. The line names the method, the path, the status, and the duration. A successful call also names the authenticated principal kind (`human`, `hub-agent`, `tenant`, and the other kinds in [Identity and roles](identity-and-roles.md)).

A 401 or 403 adds two fields, and omits the slug, the persona, and the actor:

| Field | What it is |
|---|---|
| `reason` | The same short code the JSON body returns as `code`. Examples: `missing_token`, `expired`, `wrong_audience`, `not_hub_admin`, `mfa_required`. |
| `principal` | `human`, `agent`, `service`, or `anonymous`. `anonymous` means the server did not establish a principal. |

`agent` covers a hub-agent, an assistant, and a runner. `service` covers the hub token, a tenant token, a module credential, a service account, the gateway-audit credential, and a platform-edge credential.

The line does not include the token, an email address, a subject, or any other personal identifier. The `error` string in the JSON body can be longer than `code`. Operators compare `reason` with `code`.

Source: `services/control-api/src/accesslog.js` and `services/control-api/src/app.js`.

## Audit

Every mutation lands in a per-tenant append-only stream. The object store is `gs://<AUDIT_BUCKET>/audit/yyyy/mm/dd/...jsonl`, written only if the generation matches 0, plus a Postgres mirror. `GET /api/tenants/:slug/audit` returns the newest events first. Filters include `event`, `actor`, `q`, and a time window. Source: `services/control-api/README.md`.

Actors the stream names:

| Actor | When |
|---|---|
| `hub` | The break-glass hub token |
| `hub-agent:<persona>` | A persona token |
| `human:<email> via <client>` | A Keycloak session |
| `sidecar:<slug>` | The spoke sidecar posting a result |
| `Hub agent (<name>) for <person>` | A spoke turn stamped with the hub-agent identity |
| `mattermost` | Mention-router intake (`mention.received`, `mention.routed`, `mention.dispatch_failed`) |
| `mention-router` | The conversation a Mattermost mention opened |

A persona with `requests:create` may append an audit note. Nothing rewrites an event.

## Planned, not built

**Hub tickets.** Scopes `tickets:read`, `tickets:decide`, and `tickets:attest` sit on the hub-admin role so the role is exact when the tickets programme lands. `scopes.js` says the routes arrive with that programme. There is no tickets router in `services/control-api/src`. Axle MCP lists `tickets_read`, `tickets_decide`, and `tickets_attest` as `planned` in `services/control-api/operator-contract.json`. The directive validator already accepts rules `TICKET_RESOLVED` and `TICKET_QUESTION` and a `ticket:<id>:resume` correlation id, for an issuer that is not in this tree.

**`rotate-tokens`.** The sidecar manifest includes the type. The handler rejects it: "rotate-tokens is not implemented in sidecar v1" (`services/sidecar/src/handlers.js`).

**Break-glass IAM.** `POST /api/tenants/:slug/breakglass` records the window (1–60 minutes) and audits `breakglass.granted`, `breakglass.revoked`, and `breakglass.expired`. It does not change IAM. The time-boxed cloud condition is still the Terraform follow-up named in [ADR-006](../adr/ADR-006-operating-model.md) (5).

## Read next

- [Axle MCP](axle-mcp.md) for the assistant's view of these routes
- [Agent runtime](agent-runtime.md) for how the sidecar runs a directive
- [Hub Pulse](../runbooks/hub-pulse.md) for the browser console
- [Glossary](../glossary.md), Control API and sidecar
- [Mattermost mention router](../runbooks/mattermost-mention-router.md) and the [harness guide](../guides/mattermost-mention-events.md)
