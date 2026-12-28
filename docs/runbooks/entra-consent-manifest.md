# Entra permissions manifest

One versioned list of the Entra permissions an Azure hub deployment will use, and a checklist a person can review before anyone consents. The generator is `tools/azure/entra_consent.py`. It reads the same feature flags the Azure template uses: `hub_teams_bot_enabled`, `hub_sharepoint_enabled`, `rag_item_acl_enabled`, `meeting_transcripts_enabled`, and per-spoke `graph`, `teams_bot`, `bot_files_read_all_enabled`, `bot_chat_read_all_enabled`, `realm_broker`, `twenty`, and `mail`. `hub_teams_channel_admin` is still not requested by the entra module.

The sizing profile (`small`, `standard`, or `ci-ephemeral`) is recorded on the manifest and does not add a permission. A flag that is off contributes no row. Each runtime identity keeps its own credential. The tool does not grant admin consent, does not assign an app role, and does not copy a secret, a tenant id, or an application id into the manifest.

## Before consent

Write a selection file. Omitted flags use the template defaults. Do not put a tenant id, application id, or secret in it.

```json
{
  "release": "<release>",
  "profile": "standard",
  "hub_teams_bot_enabled": true,
  "hub_teams_channel_admin": false,
  "hub_sharepoint_enabled": true,
  "hub_sharepoint_sites": [
    {"site": "example.invalid:/sites/hub", "role": "read"}
  ],
  "rag_item_acl_enabled": false,
  "meeting_transcripts_enabled": false,
  "tenants": {
    "spoke-a": {
      "graph": true,
      "teams_bot": false,
      "bot_files_read_all_enabled": false,
      "bot_chat_read_all_enabled": false,
      "realm_broker": true,
      "twenty": false,
      "mail": false,
      "sharepoint_sites": [
        {"site": "example.invalid:/sites/library", "role": "write"}
      ]
    }
  }
}
```

`graph_roles` on a spoke, when set, may only name a subset of that spoke Graph app's template roles. A name outside that set is rejected, so a rerun cannot widen the app.

```bash
python3 tools/azure/entra_consent.py generate \
  --selection selection.json \
  --manifest entra-consent-manifest.json \
  --checklist entra-consent-checklist.md
python3 tools/azure/entra_consent.py preview \
  --manifest entra-consent-manifest.json
```

`preview` prints what would be added on a clean install, grouped by identity. Pass `--grants` when some grants already exist; the report lists only the missing rows and flags grants that are not in the manifest. It does not add or remove them.

The checklist has four sections:

- Runtime Graph permissions: identity, API, permission name and id, application or delegated, purpose, scope, whether admin consent is required, and the feature that needs the row.
- Site-specific grants, separate from Graph application roles. Admin consent of `Sites.Selected` does not grant a site.
- Resource-specific follow-ups. `Mail.Send` on the site-forms mail app, and `Mail.ReadWrite` and `Calendars.ReadWrite` on the spoke Graph app, are declared so Exchange RBAC for Applications can bind them. They are not org-wide Graph grants. A Teams application access policy is listed only when meeting transcripts are enabled.
- Bootstrap directory roles and the operator reads used to check grants afterwards. The tool does not assign them.

Review that file before consent. Consent stays a person step.

`commands` prints `az` lines for the runtime Graph rows a person has already reviewed. It does not run them, does not call Graph, and does not grant consent. The lines are per role. They are not `az ad app permission admin-consent`, and they are not the portal "Grant admin consent" button: that button would consent every declared permission on the spoke Graph app, including `Mail.ReadWrite` and `Calendars.ReadWrite`, for every mailbox.

```bash
python3 tools/azure/entra_consent.py commands \
  --manifest entra-consent-manifest.json
```

Optional `--principals principals.json` fills service principal object ids. The file is the same map `fetch` uses. Do not commit it. Follow-ups are not in the printed lines. Apply those with `tools/azure/m365-post-consent.ps1`.

## RAG per-item verifier

When `rag_item_acl_enabled` is on for a spoke (the deployment default, or that spoke's own flag), the entra module creates `<slug>/rag-item-acl` and the manifest lists only `Files.Read.All` and `GroupMember.Read.All` on that identity. Both are tenant-wide. They are independent of the hub SharePoint reader's `Sites.Selected` role and of that reader's single-site grant. Terraform does not consent the verifier. The credential is `tenant--<slug>--RAG_ITEM_ACL_GRAPH_CLIENT_SECRET` in that spoke's vault only. It is not the SharePoint connector secret and it is not copied to another spoke. A spoke that sets the flag false gets no app and no secret. The hub SharePoint reader is `hub-sharepoint`, created only when `hub_sharepoint_enabled` is true, with `Sites.Selected` and no Terraform consent.

## After provisioning

`fetch` reads effective Graph grants. It sends HTTPS GET to Microsoft Graph and nothing else. The read token is the environment variable `ENTRA_CONSENT_READ_TOKEN`, not an argument, and the command does not print it. The signed-in operator needs delegated `Application.Read.All` and `DelegatedPermissionGrant.Read.All` already; this command does not grant them.

`principals.json` maps each manifest identity key to that app's service principal object id. Use placeholders in examples; do not commit a customer file.

```bash
ENTRA_CONSENT_READ_TOKEN=<read-only token> \
  python3 tools/azure/entra_consent.py fetch \
  --principals principals.json \
  --out effective.json
```

`fetch` does not read SharePoint site grants. Add a `siteGrants` array to `effective.json` from the site-grant record (`identity`, `site`, `role`) before verify. If the manifest lists site grants and that array is missing, verify reports the site grants as not checked and exits non-zero.

```bash
python3 tools/azure/entra_consent.py verify \
  --manifest entra-consent-manifest.json \
  --grants effective.json
```

A delegated grant counts only when it is tenant-wide (`consentType` `AllPrincipals`) on Microsoft Graph. A per-user grant, or a grant on another API, is reported as unexpected and does not satisfy the manifest. An application role with no resource API is unexpected too. Exit 0 means every runtime Graph row is present and no extra grant is on those identities. Exit 1 means drift: a row that would still have to be added, or a grant that is not in the manifest. Unexpected grants are reported and left in place. Exit 2 means the files are wrong. A second run of generate, fetch, or verify does not add a grant.

Follow-ups (Exchange RBAC and the Teams access policy) are not part of the Graph read. Check those with the existing post-consent procedure.

## Spoke bot channel images

`Chat.Read.All` and the spoke bot's `Files.Read.All` exist only for the channel-image fallback. Both are tenant-wide. Resource-specific consent can read a channel message in a team where the app is installed; it does not authorize an arbitrary chat or every file in the tenant, so the template does not replace these two roles with resource-specific consent. Each spoke turns them on with `bot_chat_read_all_enabled` and `bot_files_read_all_enabled`. Both default off. `ChannelMessage.Read.All` and `User.Read.All` stay on the spoke bot. The fleet renderer sets `graphMediaFallback` true only when both flags are on for that spoke (`entra_spoke_bot_read_flags`). The setting does not grant a Graph role. With either flag off, a channel image that arrives with no bytes stays empty. Re-rendering an existing fleet writes false until both flags are on and the Terraform output is regenerated.

## Meeting transcripts

`OnlineMeetings.Read.All` and `OnlineMeetingTranscript.Read.All` are requested only when `meeting_transcripts_enabled` is true. Turning the flag off removes both from the spoke Graph app. The Teams application access policy remains a follow-up, not a second Graph consent.

## Mailbox and calendar write

`Mail.ReadWrite` and `Calendars.ReadWrite` stay declared on the spoke Graph app and are not tenant-wide grants. Exchange RBAC for Applications binds `Application Mail.ReadWrite` and `Application Calendars.ReadWrite` to `graph_mailboxes`, the same pattern as `Mail.Send` on the site-forms mail app. Addresses are not copied into the manifest. `m365-post-consent.ps1` applies the scope. An org-wide app role assignment for either role is wider than this deployment and should be revoked.

## Upgrade: grants removed or narrowed

A deployment that applied while Terraform consent defaulted on will plan removals on the next apply. Revoke any copy of these grants that was made outside Terraform as well.

Setting nothing, so `entra_admin_consent_enabled` stays false, removes every app role assignment and delegated grant Terraform created:

- Hub bot: `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `ChannelMessage.Read.All`
- Hub sign-in delegated: `openid`, `profile`, `email`, `User.Read`
- Spoke bot: `Files.Read.All`, `ChannelMessage.Read.All`, `Chat.Read.All`, `User.Read.All`
- Spoke Graph: `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `Channel.Create`, `ChannelSettings.ReadWrite.All`, `ChannelMember.ReadWrite.All`, `ChannelMessage.Read.All`, `TeamSettings.ReadWrite.All`, `TeamMember.ReadWrite.All`, `TeamsTab.Read.All`, `TeamsTab.Create`, `TeamsTab.ReadWriteForTeam.All`, `TeamsAppInstallation.ReadWriteForTeam.All`, `OnlineMeetings.Read.All`, `OnlineMeetingTranscript.Read.All`, `Group.ReadWrite.All`, `User.Read.All`, `Sites.Selected`, `Sites.Create.All`, `Calendars.ReadWrite`, `Mail.ReadWrite`
- Spoke sign-in delegated: `User.Read`
- Spoke CRM delegated, when that app exists: `openid`, `email`, `profile`, `offline_access`, `User.Read`

Set `entra_admin_consent_enabled = true` before that apply to keep Terraform consent for the roles that are still org-wide. Even then, the apply removes:

- Spoke Graph `Calendars.ReadWrite`
- Spoke Graph `Mail.ReadWrite`
- Spoke Graph `OnlineMeetings.Read.All` and `OnlineMeetingTranscript.Read.All`, unless `meeting_transcripts_enabled` is true
- Spoke bot `Files.Read.All`, unless that spoke sets `bot_files_read_all_enabled`
- Spoke bot `Chat.Read.All`, unless that spoke sets `bot_chat_read_all_enabled`

`Mail.Send` was already not an org-wide grant. After the narrowed apply, list `graph_mailboxes` and re-run `m365-post-consent.ps1` so calendar and mailbox write are scoped. Turning a flag off on a later plan removes that flag's grants and does not add a role.

Re-render each fleet from a new `terraform output -json`. `graphMediaFallback` becomes false on every Teams spoke until both `bot_files_read_all_enabled` and `bot_chat_read_all_enabled` are true for that spoke. Until then, a channel image with no bytes stays empty.

A plan that created one shared `rag-item-acl` app leaves that registration in place. Terraform forgets the address and does not delete it. Each spoke then receives its own `<slug>/rag-item-acl` app and a secret only in that spoke's vault. After the spoke is using that secret, a person revokes `Files.Read.All` and `GroupMember.Read.All` on the shared app and deletes the shared registration. Do that only after the spokes that still call Graph with the old secret have switched.

## Pulse Admin › Integrations (Cloud Shell card)

Both HubPulse (`/admin`) and spoke Pulse (`/admin` → **Integrations**) render a **Microsoft permissions** card backed by `graph_permissions` from Terraform (`terraform/azure/envs/_template/outputs.tf`):

1. `tools/fleet/new-fleet.py` renders `hub/graph-permissions.yaml` (all deployment Entra apps) and `spokes/<slug>/graph-permissions.yaml` (that spoke's apps) from Terraform's `graph_permissions` output without secrets.
2. The Control API route `GET /api/tenants/:slug/integrations/microsoft-permissions` reads that fleet file, performs read-only Microsoft Graph checks (`appRoleAssignments` and `oauth2PermissionGrants`) when the hub identity holds `Application.Read.All`, diffs granted vs missing vs unexpected grants, and builds an idempotent Azure Cloud Shell (Bash) block.
3. The operator clicks **Copy for Cloud Shell** (per app or combined) and pastes into Azure Portal → Cloud Shell (Bash). The script verifies the signed-in tenant, previews additions, flags unexpected grants without removing them, asks for confirmation, applies only missing Graph grants (never Exchange-scoped `Mail.Send`, `Mail.ReadWrite`, `Calendars.ReadWrite`, or SharePoint site grants), and re-verifies effective permissions. Re-running it is a no-op.
4. **Terraform ownership:** With `entra_admin_consent_enabled = false` (default), Terraform owns no consent resources, so pasted grants never collide with a plan. If an existing installation keeps `entra_admin_consent_enabled = true`, import pasted grants with `terraform import` (otherwise the next apply hits HTTP 409 `RoleAssignmentExists`). Before flipping an existing installation from `true` to `false`, remove the grant resources from state with `terraform state rm` first so the plan does not revoke them.

When `rag_item_acl_enabled` is on for a spoke, `graph_permissions` includes `<slug>/rag-item-acl`. The hub file lists every such app. That spoke's file lists its own, with `Files.Read.All` and `GroupMember.Read.All`. Terraform still does not consent that app. The Cloud Shell block can grant those two roles. The retired shared `rag-item-acl` registration is absent from this output.
