# Identity and roles

Every actor has one identity, and that identity is the least privilege its job needs ([ADR-001](../adr/ADR-001-planes-and-identities.md)). People are Keycloak users. Agents are tokens the Control API mints, or a tenant token plus a persona header. The hub token is break-glass, not a person and not a persona.

```mermaid
flowchart LR
  person["A person"] --> kc["Keycloak"]
  kc --> hubRealm["Realm hub"]
  kc --> tenantRealm["Realm client-slug"]
  hubRealm --> hubAdmins["Group hub-admins"]
  tenantRealm --> spokeAdmins["Group spoke-admins"]
  tenantRealm --> spokeUsers["Group spoke-users"]
```

## Realms

The realm bootstrap job converges Keycloak on every sync of the hub Application (`charts/axle-hub`, `keycloak.realmBootstrap`).

| Realm | Default name | Who it is for |
|---|---|---|
| Hub | `hub` | Hub admins, Argo CD, Pulse on the hub, Axle MCP |
| One per tenant | `client-<slug>` | That tenant's people and the module sign-in clients (Planka, Twenty, the website, and the others) |

The hub realm has self-registration closed, brute-force protection, and SSO session idle 12 hours, max 24 hours, access tokens 5 minutes, when the fleet leaves the chart defaults in place (`charts/axle-hub/values.yaml`). First login requires OTP when `admin.mfaRequired` is true, which is the chart default. A hub that signs in through Google or Entra adds Keycloak's own second factor after the broker with `postBrokerLogin`: `otp` (authenticator app only) or `mfa` (passkey, authenticator app or recovery code, with enrollment and recovery codes for new admins; `docs/runbooks/hub-admin-mfa.md`). Tenant realms do not inherit those session numbers unless the fleet sets them on that realm.

Dynamic client registration is on for the hub realm only. It exists so assistant clients can register against Axle MCP. Tenant realms stay closed. Source: `charts/axle-hub/README.md`.

**Realms do not trust each other.** [ADR-010](../adr/ADR-010-it-operator-principal.md) (historical decision, item 4) says each tenant realm should trust the hub realm as an identity provider, limited to operators, so one person stops holding a hand-made account per spoke. The bootstrap job's identity-provider support is Google and Microsoft for customer sign-in (`tenantRealms[].identityProviders`). There is no hub-realm-as-IdP path in `charts/axle-hub/templates/keycloak/`. That brokering is not implemented.

Customer Google and Microsoft sign-in is implemented. Microsoft requires a tenant GUID. The chart refuses `common`, `organizations`, and a domain name. A dedicated Entra app per realm is optional (`dedicatedApp: true`). The customer's own assignment rules decide who in that tenant may sign in. Source: `charts/axle-hub/README.md`, "Identity providers".

**Hub realm on Entra (Azure installations, plan unit A9).** The hub realm can sign in only through the installation's Entra tenant: `browserLogin: sso-only` to a `microsoft` broker on the hub-broker app that Terraform `modules/entra` creates, which requires assignment and has only the group `axle-hub-admins` assigned. A first sign-in creates the realm user (`firstBrokerLogin: auto-create`). The broker is OpenID Connect against the tenant's v2.0 endpoints, because only the ID token carries the `groups` claim; an Advanced Claim to Group mapper (`groupClaim`, syncMode FORCE) puts a token with the `axle-hub-admins` object id into `hub-admins` on every sign-in and takes a token without it out. So on Azure the hub-admin list is the Entra group, not `hubRealm.users[]`, and removing someone from the group ends hub-admin at their next sign-in (an access token already issued lives out its 5 minutes, the SSO session its 12 hours idle). MFA is Entra Conditional Access. Source: `charts/axle-hub/README.md`, "Entra hub realm". The workflows that install and update an Azure installation sign in with their own Terraform-made identities, never a person's: `installer` (the fleet's `install` workflow, AKS cluster admin and Key Vault Secrets Officer on the platform and admin vaults) and `release-importer` (`adopt-release`, AcrPush only), each federated to one workflow file on `main` (`fleet-template/README.md`, "Secrets and identities").

**One issuer, inside and outside the cluster (Azure).** Every client validates tokens and discovery against the public issuer `https://auth.<domain>/realms/<realm>`. On Azure, cluster DNS resolves that hostname to the Keycloak Service and Keycloak serves a certificate for it there, so in-cluster callers (Pulse, the modules' OIDC clients, hub chat, Argo CD) reach Keycloak without leaving the cluster and still see the same issuer as a browser. Source: `docs/runbooks/azure-foundation.md`, "Keycloak on AKS".

## People

Group membership is the role. The Control API reads it from the access token (`services/control-api/src/oidc.js`, `services/control-api/src/site-roles.js`).

| Name | Keycloak | What the code lets them do |
|---|---|---|
| Hub admin | Group `hub-admins` on realm `hub` (on Azure: from membership of the Entra group `axle-hub-admins`) | The human principal `hub-admin`, binding `hub`, with `coreApproval`. Axle MCP, request decisions, break-glass records, secret metadata, secret value entry, diagnostics reads. Any spoke's website publish |
| Spoke admin | Group `spoke-admins` on realm `client-<slug>` | That spoke only. Control API scope is `secrets:write-value` for that tenant's integration credentials and `tenant--` placeholders. Approves, rolls back, and cancels that spoke's production website publish (`services/control-api/src/sitepublish.js`). Not a hub admin, and not `coreApproval` |
| Spoke user | Group `spoke-users` on realm `client-<slug>` | May request a production website publish from Pulse. Cannot approve it and cannot cancel it. Not a Control API human principal (`CORE_APPROVAL_ROLES` in `scopes.js` says a customer staff token must not become one) |
| Pulse admin / viewer | Groups `pulse-admins`, `pulse-viewers` on the tenant realm | The Pulse console's own admin and read-only groups. They do not imply spoke admin or hub admin |

The `operators` group is retired. `oidc.js` maps it to nothing. No group maps to the hub-agent role `admin`, and nothing maps to the hub token.

Pulse's website role table still lists a legacy alias `operators` → `hub-admin` (`services/pulse/lib/website/publish-roles.ts`). The Control API does not. A tenant-realm token in `operators` does not become a hub admin.

Service-account tokens (`preferred_username` starting with `service-account-`) are not people, even if a group was attached to the client (`site-roles.js`).

There is no hub-admin persona and no persona token for a human. The assistant acts with the person's Keycloak session. An unattended job is a hub persona with its own token ([ADR-006](../adr/ADR-006-operating-model.md)).

## Service identities

```mermaid
flowchart LR
  hubToken["Hub token"] --> breakGlass["Break-glass"]
  axh["axh_ persona token"] --> hubAgent["One hub persona, one role"]
  axt["axt_ tenant token"] --> spokeAgent["Spoke persona header"]
  axr["axr_ runner token"] --> job["That runner job only"]
  record["hubAgentIdentity record"] --> stamp["Spoke turn stamp"]
```

| Identity | Token shape | Where it is used |
|---|---|---|
| Hub token | `HUB_TOKEN`, secret `platform--control-api--HUB_TOKEN` | Bypasses scopes. Token minting, tenant upsert, and the routes still reserved to it. Not a person. [ADR-006](../adr/ADR-006-operating-model.md) (5) |
| Hub agent | `axh_<persona>_...`, minted by `POST /api/tokens` | One persona, one role, stored scopes. Audit actor `hub-agent:<persona>`. Not slug-bound. Cannot post telemetry, post a directive result, or mint an MCP token |
| Spoke agent | Tenant token `axt_<slug>_...` plus header `x-axle-persona` | The persona is audit only. The token is bound to that slug. Spoke agents never carry scopes. They cannot cancel a publish |
| Runner | `axr_<id>_...` | Only claim, result, and read for its own job, while that job is queued or running |
| Spoke hub-agent identity | No token. Fleet record `hubAgentIdentity` | Name `hub-agent-<slug>`, label `Hub agent`. Gates spoke `hub_conversation` and a short allowlist of SharePoint actions. Microsoft auth on that path is the spoke's app-only Entra application (`MICROSOFT_AUTH = 'app-only'` in `spoke-broker-identity-contract.js`) |

Hub-agent roles in `scopes.js` are `admin`, `reliability`, `deployment`, `modelops`, `support`, `governance`, and `reviewer`. `admin` is every scope except `tokens:mint` and the human-only scopes. No role carries `tokens:mint`. Only the hub token can add it, and the holder cannot mint it onward to itself. Human-only scopes, which no persona role carries, are `tickets:decide`, `tickets:attest`, `breakglass:write`, and `secrets:write-value`.

`requests:cancel` is on every hub-agent role. A human hub admin cancels by role, not by that scope. Re-mint a persona token after a role's scope list changes. Tokens keep the scopes they were minted with.

The spoke "Hub agent" record and a hub-agent token are different things. The token is a hub persona's credential on the Control API. The record is a per-spoke switch that says whether a hub caller may take a direct turn on that spoke. Commissioning it is a fleet edit: `state: ready` and `killSwitch: false`. A missing block is `identity_not_ready`, which is a different fact from revoked. Runbook: `docs/runbooks/hub-agent-identity.md`.

## What each seat is not

- A hub agent is not a hub admin. It sees `requests_preview`, `requests_close` (support only), `requests_comment`, and `requests_comments`. It does not see approve, reject, or applied, and it cannot send `approver: {kind: human}`. A comment does not decide the request. It may repair and squash-merge a pull request whose current head is entirely green or class `a`. Class `b` and `core` stay with the hub-admin human.
- A spoke agent is not a spoke admin. It files requests. The person in `spoke-admins` approves a website publish.
- The hub token is not an operator account. Using it is break-glass and should leave a `breakglass` record.
- Axle ships no operator persona and no shared operator credential ([ADR-006](../adr/ADR-006-operating-model.md), the operator-seat amendment).
- Membership in `hub-admins` is not Keycloak Admin Console access. Because automated mention-responder service accounts also sit in `hub-admins`, that group must never receive `realm-management` client roles. Grant least-privilege `realm-management` roles only to named human operators or a dedicated human-only group; see [Hub Pulse — Keycloak hub console access](../runbooks/hub-pulse.md#keycloak-hub-console-access-identity-admin).

## Planned, not built

**ADR-010 cross-realm brokering** is not implemented. A hub admin who helps a spoke still has the hub-admin binding on the Control API, which is hub-wide for the routes that binding allows. They do not get a brokered login inside the tenant realm's Planka, Pulse, or Mattermost from this chart. Hand-made per-realm accounts, where they still exist, are outside this brokering design because the brokering design is not in the bootstrap job.

**The `operator` role** in the ADR-010 historical text (group `operators`, narrower than hub admin) is not a role in `HUMAN_ROLES`. The code comment in `scopes.js` records the retirement on 2026-10-08. The Control API README has not caught up.

**Ticket decide and attest routes** are scopes on `hub-admin` without routes. See [Control API](control-api.md).

## Read next

- [Axle MCP](axle-mcp.md)
- [Hub and spoke](hub-and-spoke.md)
- [Keycloak SSO session](../runbooks/keycloak-sso-session.md)
- [Azure hub install](../runbooks/azure-hub-install.md), first sign-in through the Entra hub realm (section 5.3)
- [MSP access](../runbooks/msp-access.md), granting and revoking a time-boxed hub-admin seat
- [Site publish roles](../runbooks/site-publish-roles.md)
