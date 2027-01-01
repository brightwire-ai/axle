# Axle MCP

Axle MCP (`services/mcp-axle`) is the public edge a hub admin's assistant uses. Cursor, Claude, and Codex sign in as the person. The edge exposes tools that map to Control API routes. It holds no standing admin token, and it never forwards the caller's token to the Control API.

Spoke agents do not use this edge. They call the governed MCP gateway with a short-lived tenant JWT minted by their sidecar (`POST /api/tenants/:slug/mcp-token`). That gateway is a different process, in the `platform` namespace, with its own tool policy.

```mermaid
sequenceDiagram
  participant Client as Assistant
  participant Edge as Axle MCP
  participant IdP as Keycloak
  participant API as Control API
  Client->>IdP: Sign in as hub admin
  IdP-->>Client: Access token audience mcp-axle
  Client->>Edge: Tool call with that token
  Edge->>IdP: Token exchange audience control-api
  IdP-->>Edge: A different token
  Edge->>API: Call with the exchanged token
```

## Sign-in

The edge publishes protected-resource metadata at `/.well-known/oauth-protected-resource`. The hub realm's dynamic client registration is what lets Claude, Codex, and Cursor register a public client (authorization code, PKCE, no client secret). New clients get the `axle-mcp` scope, which adds audience `mcp-axle`. Tenant realms are not opened for this. Source: `charts/axle-hub/README.md`, "Realm bootstrap"; `docs/runbooks/axle-mcp-oauth.md`.

`services/mcp-axle/src/exchange.js` performs an RFC 8693 token exchange. The confidential client is `mcp-axle`. The audience is `control-api`. The edge refuses the call if the exchanged token is the same string as the caller's token. The Control API then verifies the exchanged token offline against the hub realm's keys (`services/control-api/src/oidc.js`): exact issuer, audience, expiry, email, group, and MFA when `controlApi.operator.mfa.required` is on.

Group `hub-admins` maps to role `hub-admin`, binding `hub`. The retired `operators` group maps to nothing. A spoke user or spoke admin token is a tenant binding and is refused on hub routes.

Accepted clients for the desks and for `hub_conversation` are `claude-code`, `codex`, `cursor`, and `mcp-axle`. Dynamic registration remints the authorized party to `mcp-axle`. A client is not a role. The person is the role.

## Tool families

Tool names are the contract id with dots turned into underscores (`requests.preview` becomes `requests_preview`). The catalog is `services/control-api/operator-contract.json` plus the typed tools in `services/mcp-axle/src/edge.js`. `operator_capabilities` returns the live snapshot, including what is withheld.

| Family | Examples | Who |
|---|---|---|
| Reads | `tenants_list`, `tenants_audit`, `docs_read`, `docs_list`, `diagnostics_*`, `llmproxy_*`, `repos_pull`, `fleet_spend` | Hub-admin session |
| Request decisions | `requests_preview`, `requests_approve`, `requests_reject`, `requests_close`, `requests_applied`, `requests_cancel` | Approve, reject, applied, and cancel are a hub-admin session. A hub agent sees preview and close, and close is support tickets only. A spoke agent sees none of them |
| Request comments | `requests_comment`, `requests_comments` | Append-only notes. A hub-admin session and every hub agent, including roles without `requests:read`. Not a decision: no preview hash, and `payloadHash` and `updatedAt` do not change. Spoke agents are not offered the tools. The owning spoke reads comments on the Control API |
| Hub conversation | `hub_conversation` | Hub-admin session on this edge. A hub-agent token can call `POST /api/conversations` directly for a spoke, with `onBehalfOf` |
| Planka | `planka_*` reads and writes | Hub-admin session, and only when the flags below are on |
| Mattermost | `mattermost_status`, `mattermost_list_channels`, `mattermost_post`, `mattermost_reply` | Same |
| Runners | `runners_create`, `runners_get`, `runners_list` | Hub-admin session, through `POST /api/hub/runners`, not the generic runner scope |
| Repo writes | `repos_pull_open`, `repos_comment`, `repos_pull_merge` | Hub agents and a hub-admin human session. Spoke admin, spoke user, and tenant get an empty catalog. Merge recomputes the class from the current head. Green and class `a` (yellow) need a hub-reviewer or reserved-human approval and green checks. Class `b` and `core`, including `.github/**`, are the hub-admin human principal only |
| Announcements | `tenants_announce` | Hub-admin session. One post by the spoke's own bot in its Axle Teams channel |
| Spoke Firecrawl | `web_scrape`, `web_map`, `web_crawl`, `web_extract`, `web_crawl_status`, `web_crawl_schedule`, `web_usage` | Spoke principal, and only when `MCP_AXLE_FIRECRAWL_ENABLED` is true. The Control API proxies to a self-hosted Firecrawl. Runbook: [Hub Firecrawl](../runbooks/hub-firecrawl.md) |

`docs_list` and `docs_read` are how an assistant loads the hub-admin skills. There is no `skills_*` tool. See the [skills index](../skills/hub-admin/README.md).

The edge does not proxy an arbitrary Control API path. Secret values are not a tool: `secrets_list` is metadata, and `POST /api/secrets/:name/value` is Pulse only. Destructive Planka tools (`planka_delete_card`, `planka_delete_board`, and the other delete and archive tools in `services/control-api/src/hub-planka-contract.js`) are never advertised.

`POST /mcp` checks the bearer and authorizes the caller before it reads the body. The body is capped at 1 MiB by default (`MCP_AXLE_MAX_BODY_BYTES`). A body over the cap is HTTP 413. The same cap applies to `POST /mentions/*` proxy bodies. Spoke list tools, GitHub extension list tools, `plan_list`, and `maintainer_handoff_list` reject `page`, `perPage`, and `limit` outside the advertised schema bounds with an `invalid_params` tool error. The edge does not clamp those values.

## Planka and Mattermost gates

Two layers of flags. The edge decides what to advertise. The Control API decides what to run. Both default off in the chart tests (`charts/axle-hub`).

| Concern | Edge | Control API |
|---|---|---|
| Planka on | `MCP_AXLE_PLANKA_ENABLED` | `HUB_PLANKA_ENABLED` |
| Planka writes | `MCP_AXLE_PLANKA_ALLOW_WRITES` | `HUB_PLANKA_ALLOW_WRITES` and `HUB_PLANKA_HUMAN_WRITES` |
| Mattermost on | `MCP_AXLE_MATTERMOST_ENABLED` | `HUB_MATTERMOST_ENABLED` |
| Mattermost writes | `MCP_AXLE_MATTERMOST_ALLOW_WRITES` | `HUB_MATTERMOST_ALLOW_WRITES` and `HUB_MATTERMOST_HUMAN_WRITES` |

Planka projects default to `Axle platform` and `Hub operations` (`HUB_PLANKA_PROJECTS`). A board outside that allowlist is 403. Writes use the caller's own Planka key, bound to the Keycloak subject and email (`HUB_PLANKA_HUMAN_BINDINGS`). An unbound caller fails closed. The hub tenant API key is not used for those writes. Source: `services/control-api/README.md`, hub planka; `docs/runbooks/axle-mcp-hub-planka.md`.

Mattermost writes (`mattermost_post`, `mattermost_reply`, and the hub thread `hub_conversation` opens) use `HUB_MATTERMOST_ASSISTANT_TOKEN`, the Hub Admin Assistant account. They do not post as the signed-in person. A missing token is 403 `assistant_credential_missing` and nothing is posted. Channel access is hub-team membership, not a name list. Direct and group channels are refused. Source: `docs/runbooks/axle-mcp-hub-mattermost.md`.

On the hub gateway the chief of staff is the only persona with a Mattermost account (`@carlos-admin` on the default hub). A mention of a backplane seat in chat wakes nobody. Wake that seat with `hub_conversation`, or with an `@` mention on a hub Planka card. The card sweep delivers the turn. Recipe: [mattermost desk](../skills/hub-admin/mattermost-desk/SKILL.md).

## hub_conversation

`hub_conversation` assigns one brief to one persona. The Control API posts the brief in the hub Mattermost town-square thread as the Hub Admin Assistant, prefixed `[assistant]`, then issues a directive on that persona's gateway. Source: `services/control-api/src/conversations.js`.

```mermaid
flowchart LR
  call["hub_conversation"] --> who["Hub admin session"]
  who --> target{"Slug omitted"}
  target -->|yes| hubTurn["run-turn on the hub gateway"]
  target -->|names a spoke| gate["Hub agent identity ready"]
  gate -->|ready| spokeTurn["run-turn on that spoke"]
  gate -->|not ready| refuse["403 identity_not_ready"]
```

| | Hub persona | Spoke persona |
|---|---|---|
| How you name it | `persona` only, or `slug` equal to the hub slug | `slug` plus a persona on that spoke's roster |
| `mode: turn` (default) | One `run-turn`, session `agent:<persona>:conversation:<id>`, reply relayed into the hub thread | Same shape, on the spoke gateway. Refused first if that spoke's hub-agent identity is not ready |
| `mode: chat` | Refused. `chat_mode_unavailable`. The hub uses mode `turn` | A visible `chat-turn` as the spoke's Hub Agent bot. Requires Mattermost and `gateway.channels.mattermost.hubAgent` on that spoke |

A hub-agent token is not an MCP session. It may call `POST /api/conversations` itself only for a spoke, and only with `onBehalfOf` set to the person it acts for. A hub-agent token aimed at a hub persona is 403 `not_hub_admin`. The audit line for a spoke turn is `Hub agent (<name>) for <person>`. That conversation path does not prove a channel tool. A channel-tool check is `POST /api/tenants/{slug}/verify-turns` from the same hub-agent token, which does not post. Recipe: `docs/skills/hub-agent/spoke-verification/SKILL.md`.

### identity_not_ready

Before any Mattermost post and before any directive, a spoke turn checks the fleet record `hubAgentIdentity` for that slug (`services/control-api/src/spoke-broker-identity-contract.js`). The record is config. It is not a Keycloak user and it holds no secret. Microsoft calls on that path use the spoke's existing app-only Entra application.

`preflight` refuses when the record is missing, unreadable, or not commissioned:

| Code | Meaning |
|---|---|
| `identity_not_ready` | No record, state `declared`, or the record cannot be read. A declared identity is not commissioned |
| `identity_disabled` | `state: disabled` |
| `identity_revoked` | `state: revoked` |
| `kill_switch` | The record's `killSwitch` is true, or the global switch is on |

Ready means `state: ready` and `killSwitch: false`. Revoked and disabled refuse even when the kill switch is off. Runbook: `docs/runbooks/hub-agent-identity.md`.

## Spoke Firecrawl

`web_scrape`, `web_map`, `web_crawl`, `web_extract`, `web_crawl_status`, `web_crawl_schedule`, and `web_usage` are the spoke exception on this edge, same as the platform-repo tools. They are absent from `tools/list` until `MCP_AXLE_FIRECRAWL_ENABLED=true`. A hub-admin session does not see them. The edge forwards the exchanged token to `POST /api/tenants/<slug>/web/...` with the slug taken from the principal. The Control API refuses the call until `FIRECRAWL_ENABLED=true` and `FIRECRAWL_URL` are set, meters the spoke, caches public pages only, blocks private addresses, and runs due scheduled crawls into that spoke's reference store. The Firecrawl server is an unmodified upstream image and is not part of this edge. Runbook: [Hub Firecrawl](../runbooks/hub-firecrawl.md).

## Planned, not built

**Operator queue tools.** `operator-contract.json` marks `operator_queue`, `tickets_read`, `tickets_comment`, `tickets_assign`, `tickets_decide`, `tickets_attest`, `pr_decide`, and `operations_status` as `planned`. They show up in `operator_capabilities` under withheld. They are not in `tools/list`.

**Cross-realm brokering.** Signing into the hub realm does not sign you into a tenant realm. [ADR-010](../adr/ADR-010-it-operator-principal.md) describes that brokering. The chart does not create it. See [Identity and roles](identity-and-roles.md).

**Browser confirmation on every MCP mutation.** Request decisions on this edge use the preview hash (`channel: mcp`), not the one-use confirmation id that secret entry uses in Pulse. The ADR-010 amendment's confirmation design is still proposed. It says so in the ADR.

## Read next

- [Identity and roles](identity-and-roles.md)
- [Control API](control-api.md)
- [OAuth runbook](../runbooks/axle-mcp-oauth.md)
- [Hub Planka](../runbooks/axle-mcp-hub-planka.md) and [Hub Mattermost](../runbooks/axle-mcp-hub-mattermost.md)
- [Mattermost mention events](../guides/mattermost-mention-events.md) for a harness that answers `mattermost_reply`
