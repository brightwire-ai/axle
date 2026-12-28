# Production website publish and rollback roles

Who may approve a production website publish, and a rollback of one. A rollback is another `site-publish` of an older commit (runbook [site module](site-module.md), section 4, step 5). The same decision covers both.

Casey, 5 October 2026, restated 6 October 2026: Keycloak is the source of truth. Each API checks the caller's token. There is no second permission list to keep in sync, except the transitional email list marked below.

## Roles

| Role | Keycloak | May approve publish and rollback | May request a publish |
|---|---|---|---|
| hub-admin | Group `hub-admins` in the **hub** realm. The same group on this tenant's Pulse token approves that spoke, matching cancel | Any spoke from a hub-realm token; this spoke from a tenant-realm token | Yes |
| spoke-admin | Group `spoke-admins` in that spoke's realm `client-<slug>` | That spoke only | Yes |
| spoke-user | Group `spoke-users` in that spoke's realm | No, including when the email is still on the old publisher list | Yes |
| Agent or service account | Scoped service identity (`service-account-…`, hub token, hub-agent or tenant token) | No | Yes. An agent files `site-publish` with the tenant token. It cannot approve |

`spoke-admin` is not in `HUMAN_ROLES` or `CORE_APPROVAL_ROLES`. That list is Class C fleet approval (`hub-admin` only). A tenant-realm access token in `spoke-admins` is a human principal with no platform scopes: it can cancel that tenant's publish and nothing else. It cannot approve through `POST /api/requests/:id/approve`. A customer owner must not gain hub Planka, Mattermost, or any other spoke.

Cancel uses the same groups. Group names, the last path segment, the service-account check, and the `spoke` claim live in `services/control-api/src/site-roles.js`. Pulse maps them once in `services/pulse/lib/website/publish-roles.ts`. A spoke-user can request a publish and cannot approve. Cancel stays with hub-admin, spoke-admin, and the transitional publisher or requester.

`pulse-admins` / `pulse-viewers` stay the Pulse console groups. They do not approve a publish.

## How a spoke-admin is bound to one spoke

Groups live in the **tenant realm**, not as hub-realm paths such as `/spokes/<slug>/spoke-admin`.

Pulse already signs in to `client-<slug>`. The step-up ID token's issuer is that realm, which the Control API already treats as `tenant:<slug>`. A token from `client-tenant-d` cannot satisfy `client-acme`. The realm bootstrap also writes a hardcoded `spoke` claim (the slug) onto ID, access, and userinfo tokens. When the claim is present it must equal the spoke being approved.

The `groups` client scope (full path off) already puts `spoke-admins` and `spoke-users` on the token. Pulse reads those names in `services/pulse/lib/website/publish-roles.ts`. The Control API reads them in `services/control-api/src/site-roles.js`, used by both approval (`decideSiteReleaseAuthority`) and cancel. Hub-admin stays a hub-realm access token on `POST /api/requests/:id/approve`, and a hub-realm ID token is also accepted on the Pulse approval route.

The hub token and a typed email in the approve body are not an approval. Naming an address is not a Keycloak role.

## Gate

`controlApi.sitePublishGate`, or per spoke `controlApi.sitePublish.<slug>.gate`:

| Value | Meaning |
|---|---|
| `tenant-user` | Approval required. hub-admin or the spoke-admin of that spoke. This is the switch fleet PR your-org-fleet#770 sets for tenant-d. Keep it. Do not add a new gate value. |
| `open` | No human approval. The filing persona's attestation applies after the mechanical checks (sha on main, not frozen, under the daily limit). ADR-006 (4) interim. |

## Transitional email list

`controlApi.sitePublish.<slug>.publishers` is **not** the source of truth.

- Pulse: if the token has neither `spoke-admins` nor `spoke-users`, an email or pinned `keycloakSub` on that list still approves. The audit field is `authority: legacy-publisher-list`. A `spoke-users` member is refused even when the email is listed.
- Teams: the bot chat has no Keycloak token, so the list is still how that channel is checked. The audit field is `authority: legacy-teams-publisher-list`.

Remove a spoke's `publishers` entries once its approvers are in `spoke-admins` and Teams approval is no longer required for that spoke.

## What the chart converges

On every hub sync, the realm-bootstrap Job (chart `axle-hub`):

- creates groups `spoke-admins` and `spoke-users` in each tenant realm, beside `pulse-admins` and `pulse-viewers`
- attaches the `groups` client scope (group names on the token)
- adds the `spoke` claim mapper on that scope, value = the realm's slug

Membership is not invented by the chart. Declare it on the fleet value `keycloak.realmBootstrap.tenantRealms[].groupMembers` (add-only, by email) or assign it in the Keycloak admin console after the Job has created the groups. This repository does not change live Keycloak.

## Assignments to go live

Do these after the chart that contains the groups has synced. No assignment is made by the platform pull request.

1. **tenant-d spoke-admin.** In realm `client-tenant-d`, add Casey's EC account to group `spoke-admins`. Preferred as fleet `groupMembers`, which the Job reapplies:

   ```yaml
   keycloak:
     realmBootstrap:
       tenantRealms:
         - slug: tenant-d
           groupMembers:
             spoke-admins:
               - <Casey's EC email>
   ```

   That account must not be placed in the hub realm and must not be added to `hub-admins`.

2. **hub-admin.** Casey's Brightwire account `casey@brightwire.ai` is the hub user `casey` in realm `hub`, group `hub-admins` (bootstrap status 2026-09-20). Confirm the membership. That is the hub-admin who can approve any spoke, including tenant-d. No new hub user is required.

3. **tenant-d staff.** Add customer staff to `spoke-users` in `client-tenant-d`. They can request a publish from Pulse and cannot approve.

4. **Gate.** Leave tenant-d on `tenant-user` (your-org-fleet#770). Other spokes stay on the fleet default until the same role check should apply there.

5. **Sign out and back in** on Pulse after the group is added, so the session picks up `groups` and `spoke`.
