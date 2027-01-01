# modules/entra

Customer-side Entra automation (plan unit A14, PRD D20/F17): every app registration, service principal,
client secret, admin consent, group, Azure Bot and Teams channel an installation needs, with the credentials
written straight into Key Vault. Providers: `azuread` (Entra) and `azurerm` (Bot Service, Key Vault).

## Objects

| Key | Application (display name) | Audience | Graph permissions | Assignment required | Key Vault secrets (logical names) |
|---|---|---|---|---|---|
| `hub-bot` | `Axle hub bot` + Azure Bot `bot-<prefix>-<suffix>-hub` (SingleTenant, `https://<hub_hostname>/api/messages`) + Teams channel | single tenant | application `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `ChannelMessage.Read.All` (hub_chat_* reads on a Teams hub, plan unit A11; posts use the Bot Framework) | no | `platform--hub-msteams--{APP_ID,APP_PASSWORD,TENANT_ID}` |
| `hub-broker` | `Axle sign-in (hub)`, redirect `https://<auth_hostname>/realms/<hub_realm>/broker/microsoft/endpoint`; `groups` (security groups) and the optional ID-token claims `given_name`, `family_name` (plan unit A9) | single tenant | delegated `openid profile email User.Read` | yes, assigned to `axle-hub-admins` only (each `hub_admin_members` principal instead when `group_assignment_enabled = false`) | `platform--keycloak--MICROSOFT_IDP_{CLIENT_ID,CLIENT_SECRET}` |
| `<slug>/bot` | `Axle Teams bot (<slug>)` + Azure Bot `bot-<prefix>-<suffix>-t-<slug>` (SingleTenant, `https://<hostname>/api/messages`) + Teams channel | single tenant | application `ChannelMessage.Read.All`, `User.Read.All`; `Files.Read.All` only when `bot_files_read_all_enabled`; `Chat.Read.All` only when `bot_chat_read_all_enabled` (both default off; channel-image fallback, #1234) | no | `tenant--<slug>--TENANT_MSTEAMS_{APP_ID,APP_PASSWORD,TENANT_ID}` |
| `<slug>/graph` | `Axle Graph agent (<slug>)` + AKS federated credentials for `<mcp_namespace>/mcp-{ms-teams,sharepoint,outlook}` | single tenant | application `graph_roles` (default below). `Calendars.ReadWrite` and `Mail.ReadWrite` are declared and not consented | no | `int--{ms-teams,sharepoint,outlook}--<slug>--{TENANT_ID,CLIENT_ID,CLIENT_SECRET}` |
| `hub-sharepoint` | `Axle hub SharePoint reader` (only when `hub_sharepoint_enabled`) | single tenant | application `Sites.Selected`, never consented by Terraform | no | `int--sharepoint--hub--{TENANT_ID,CLIENT_ID,CLIENT_SECRET}` in the platform vault |
| `<slug>/rag-item-acl` | `Axle RAG verifier (<slug>)` when `rag_item_acl_enabled` is on for that spoke | single tenant | application `Files.Read.All`, `GroupMember.Read.All`, never consented by Terraform | no | `tenant--<slug>--RAG_ITEM_ACL_GRAPH_CLIENT_SECRET` in that spoke's vault only |
| `<slug>/broker` | `Axle sign-in (<slug>)`, redirect `https://<auth_hostname>/realms/client-<slug>/broker/microsoft/endpoint` (chart `dedicatedApp: true`); `groups` (security groups) | single tenant | delegated `User.Read` | yes, `sign_in_group_object_ids` | `platform--keycloak--<slug>--MICROSOFT_IDP_{CLIENT_ID,CLIENT_SECRET}` |
| `<slug>/twenty` | `Axle CRM (<slug>)`, redirects `https://<crm_hostname>/auth/microsoft/redirect` and `/auth/microsoft-apis/get-access-token` | multi-tenant (Twenty uses `common`) | delegated `openid email profile offline_access User.Read` | yes, `sign_in_group_object_ids` | `tenant--<slug>--TWENTY_MICROSOFT_{CLIENT_ID,CLIENT_SECRET}` |
| `<slug>/mail` | `Axle site forms mail (<slug>)` | single tenant | application `Mail.Send`, declared only (Exchange Application RBAC) | no | `int--mail--<slug>--{TENANT_ID,CLIENT_ID,CLIENT_SECRET}` |

Groups: `axle-hub-admins` (`hub_admin_members`), `axle-aks-admins` (`aks_admin_members`; output
`aks_admin_group_object_id` feeds the aks module), optional `axle-meeting-transcripts`
(`meeting_transcripts_enabled`, `meeting_transcript_members`; the Teams application access policy target).
Names are `group_names`; `prevent_duplicate_names` makes an existing group of that name fail the apply
instead of creating a twin (import it).

Default `graph_roles` (union of the least-privileged permissions in `services/mcp/{ms-teams,sharepoint,outlook}/README.md`;
an entry already covered by a broader one is left out): Team.ReadBasic.All, Channel.ReadBasic.All, Channel.Create,
ChannelSettings.ReadWrite.All, ChannelMember.ReadWrite.All, ChannelMessage.Read.All, TeamSettings.ReadWrite.All,
TeamMember.ReadWrite.All, TeamsTab.Read.All, TeamsTab.Create, TeamsTab.ReadWriteForTeam.All,
TeamsAppInstallation.ReadWriteForTeam.All, Group.ReadWrite.All, User.Read.All, Sites.Selected, Sites.Create.All.
`OnlineMeetings.Read.All` and `OnlineMeetingTranscript.Read.All` are added only when `meeting_transcripts_enabled`
is true. `Calendars.ReadWrite` and `Mail.ReadWrite` are declared on the app and are not admin-consented;
Exchange RBAC for Applications scopes them to `graph_mailboxes`.
Not included: `Mail.Send` (the tenant-mail PRD forbids it on the shared read app; the mail app sends),
`Sites.ReadWrite.All` / `Files.ReadWrite.All` (SharePoint reaches only the sites granted under `Sites.Selected`),
`Chat.*`. Set `graph_roles` per tenant to narrow the consented set. It cannot add the meeting roles while
`meeting_transcripts_enabled` is false.

## Tenants without Entra ID P1

Group-based assignment to an application needs Microsoft Entra ID P1 or P2
([Manage users and groups assignment](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/assign-user-or-group-access-portal),
read 2026-10-26). Microsoft 365 Business Basic and Business Standard do not include it. On such a tenant set
`group_assignment_enabled = false` (env `entra_group_assignment_enabled`): the hub broker is assigned to each
`hub_admin_members` user, and each tenant's `sign_in_group_object_ids` must list users. The groups are still
created and still reach Keycloak in the `groups` claim, which needs no P1. Output `hub_broker_assignees` shows
which way it went.

A tenant that already holds Axle apps of another installation (a managed-service spoke's `Axle CRM (<slug>)`,
for example) sets `display_name_prefix` (env `entra_display_name_prefix`, for example `Axle Azure`) so the two
sets of registrations are told apart. Display names do not have to be unique, so nothing fails without it.

## Secrets in Key Vault

Each credential is an `azurerm_key_vault_secret` named as `services/control-api/src/cloud/names.js`
`keyVaultSecretName()` would name it, tagged `axle-name = <logical name>`: `tenant--<slug>--KEY` is
`tenant--KEY-DASHED` in the tenant vault, `int--<server>--<slug>--KEY` is `int--<server>--KEY-DASHED` in the
tenant vault, `platform--<group>--KEY` is `platform--<group>--KEY-DASHED` in the platform vault (so the
dedicated realm apps are `platform--keycloak--<slug>--MICROSOFT-IDP-CLIENT-ID`). Output `key_vault_secrets`
lists every name. The hub bot names `platform--hub-msteams--{APP_ID,APP_PASSWORD,TENANT_ID}` are defined by
this module; names.js had none and plan unit A11 consumes these.

The Terraform identity gets Key Vault Secrets Officer on each tenant vault that receives a secret (the
keyvault module grants it Key Vault Administrator on the platform vault). A 403 on the first write after the
grant is RBAC propagation; re-run.

Client secrets: one per app. `secret_rotation = { "<key>" = "<token>" }` replaces that app's secret when the
token changes (new secret first, vault secrets rewritten, old secret deleted); `secret_end_date` sets expiry
(default: two years). The Graph apps also trust the AKS issuer (`federated_credentials_enabled`,
`aks_oidc_issuer`) for keyless use once the MCP servers use the projected token (A2); the secret stays until then.

## Entra roles of the Terraform identity

The identity that applies this module needs, besides Owner on the subscription:

| Entra role | Why |
|---|---|
| Application Administrator | create app registrations, service principals, secrets, federated credentials |
| Groups Administrator | create the groups and manage members |
| Privileged Role Administrator | only for the legacy Terraform consent path (`admin_consent_enabled = true`): grant admin consent with `azuread_app_role_assignment` on Microsoft Graph application permissions and `azuread_service_principal_delegated_permission_grant` |

These sit inside human step 1 (subscription + Owner). The default identity needs the first two roles.
`admin_consent_enabled` defaults to false: Terraform
creates the registrations and does not consent them. A person reviews the Entra permissions checklist and
the printed `az` commands (`tools/azure/entra_consent.py commands`). Those commands are not run by Terraform.
Delegated sign-in still has the `admin_consent_urls` output. Set `admin_consent_enabled = true` to keep the
previous Terraform consent path; that still does not consent mailbox write, the hub SharePoint reader, or
the RAG verifier. Do not use the portal "Grant admin consent" button on the spoke Graph app: it would
consent `Mail.ReadWrite` and `Calendars.ReadWrite` for every mailbox.

## Not in Terraform

`tools/azure/m365-post-consent.ps1`, run once by a Global Administrator with the `m365_post_consent_inputs`
output: Exchange Application RBAC for the mail apps (send as the listed mailboxes only) and for the Graph
apps (`Application Mail.ReadWrite` and `Application Calendars.ReadWrite` on `graph_mailboxes`), `Sites.Selected`
grants per site including the hub SharePoint reader, the Teams application access policy for the Graph apps
on the meeting-transcript group, and the tenant transcript API setting. Teams app packages are uploaded in
the Teams admin center (no API); the
`teams_manifest_inputs` output (botId, validDomains per tenant) fills `services/control-api/templates/teams-app/manifest.json`.

Existing customer apps are imported into the customer's env with `import` blocks
(`to = module.entra.azuread_application.app["<key>"]`, `id = "/applications/<object id>"`, and the matching
service principal), never recreated.

## Outputs

`application_client_ids`, `application_object_ids`, `service_principal_object_ids`, `bots`,
`group_object_ids`, `aks_admin_group_object_id`, `teams_manifest_inputs`, `hub_teams_manifest_inputs`,
`key_vault_secrets`, `admin_consent_urls`, `m365_post_consent_inputs`, `graph_permissions`.

## Hub realm on Entra (plan unit A9)

The hub realm brokers `hub-broker` as OpenID Connect (axle-hub `hubRealm.identityProviders[]` with `providerId:
microsoft`, `dedicatedApp: true`, `groupClaim`), so the ID token's `groups` claim reaches Keycloak; Keycloak's
Graph-profile Microsoft provider (the tenant realms) never sees token claims. `group_membership_claims =
["SecurityGroup"]` on both broker kinds puts the object ids of the user's security groups in the tokens, and the
chart maps `group_object_ids["hub_admins"]` (env output `entra_hub_admins_group_object_id`) to `/hub-admins` on
every sign-in. Entra caps the claim at 200 groups in a JWT: a member of more groups gets an overage marker
instead, the mapper does not match and the user signs in without `hub-admins`. Keep hub admins below that, or
switch the hub broker to `ApplicationGroup` (only groups assigned to the app; `axle-hub-admins` is assigned).
The hub broker's delegated grant now covers `openid profile email` beside `User.Read`, so no user consent
prompt appears where user consent is off.
