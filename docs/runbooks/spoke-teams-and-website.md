# Spoke Teams and Website Setup

## 1. Microsoft Teams Bot
(Consolidated from docs/plan/msteams-bots-plan.md 4.2)

### Azure/Entra Setup
- Create Azure Bot (Single Tenant).
- Messaging endpoint: `https://<slug>.axle.example.com/api/messages`.
- Mint client secret and Directory (tenant) ID.

### Secret Manager
Mint `tenant--<slug>--TENANT_MSTEAMS_{APP_ID,APP_PASSWORD,TENANT_ID}`.

### Fleet Values
Uncomment STAGED blocks in `spokes/<slug>/values.yaml`.

A brand-new Teams spoke is generated with `dmPolicy` and `groupPolicy` `open` and
`allowFrom` / `groupAllowFrom` `["*"]`. `*` on a SingleTenant bot admits every user
in that bot's Entra directory, not just one spoke's users, so it matches the hub
policy. Re-rendering an existing spoke does not add those defaults, so a
restrictive overlay already on the spoke stays in force. To tighten a spoke that
received the open defaults, set `msteams.accounts.default` in the overlay
`accounts.local.json5` to `allowlist` with the allowed Entra object ids (and the
matching group fields). Flat overlay keys cannot tighten once the generated base
defaults are present.

### App Package
Add `spokes/<slug>/teams-app.yaml` in fleet (version, names, descriptions, accent colour;
see `docs/templates/teams-app/README.md`). The Control API builds the zip from it, the
template in `services/control-api/templates/teams-app/` and the bot app id secret. Download
it from Pulse → Admin → Integrations → Microsoft Teams (or `GET /api/tenants/<slug>/teams/package`)
and upload it in Teams admin center → Manage apps. Never zip it by hand. A manifest change
means raising `version` in the fleet file, uploading the new zip, and removing and re-adding
the app in each team.

The package must use manifest v1.25 or later and set `"supportsChannelFeatures": "tier1"`.
Without it the bot gets no messages from private or shared channels, even when someone
has added the app there: Teams never sends them. The older `supportedChannelTypes` flag
enabled tabs only, and v1.25 packages that still carry it are rejected at upload. A team
install covers standard channels, including new ones, but not private or shared ones.
Someone must add the app in each private channel: ⋯ → Manage channel → Apps → Add.
Graph has no documented channel-level install or list API, and `teams_install_app`
refuses `channel_id` because it only covers the team install.

Spoke onboarding (customer hub pack `hub-customer`, skill `spoke-onboarding`) generates this
package through the Control API (`GET /api/tenants/<slug>/teams/package`) and then records
signed-in delivery separately from the download. Catalog publication (the zip is in the org
catalog) is a different row from installation (the app is in the team and channels). The
delivery rows are a personal DM and an addressed channel mention, each with one reply from
the intended persona in the original conversation. A missing authorized catalog reader, or a
disabled listener (`channelReady: false`), stays open and names the owner. Failed and skipped
rows stay on the one commissioning record
([post-deployment acceptance](../../fleet-template/docs/ACCEPTANCE.md)).

### Channel images

A Teams channel image can be a SharePoint reference with no bytes in the activity. A generated
Teams spoke sets `gateway.baseConfigOverrides.channels.msteams.graphMediaFallback` from
`entra_spoke_bot_read_flags`. The value is true only when that spoke has both
`bot_files_read_all_enabled` and `bot_chat_read_all_enabled`. Otherwise the renderer writes
false. The setting does not grant a Graph role. The spoke bot always has
`ChannelMessage.Read.All` and `User.Read.All`. `Files.Read.All` and `Chat.Read.All` are
tenant-wide (`terraform/azure/modules/entra`). Resource-specific consent covers a channel the
app is installed in; it does not cover an arbitrary chat or every file, so those two roles stay
explicit flags. Consent is the printed command list in the
[Entra permissions manifest](entra-consent-manifest.md), not `entra_admin_consent_urls` (that
output is delegated sign-in only). Acceptance, after both flags are on, a person has consented,
and the fleet was rendered from a fresh `terraform output -json`: post an image in a channel the
bot is in and confirm the agent receives image bytes. With either flag off, the post has no bytes.

Re-rendering an existing fleet turns `graphMediaFallback` off until both flags are on in
Terraform and the output file includes them. Channel images that arrive with no bytes stay
empty on that spoke until then.

RSC permissions:
- ChannelMessage.Read.Group
- ChannelMessage.Send.Group
- ChatMessage.Read.Chat
- Member.Read.Group
- Owner.Read.Group
- ChannelSettings.Read.Group
- TeamMember.Read.Group
- TeamSettings.Read.Group
- ChannelMember.Read.Group

## 2. Website Module
(Consolidated from docs/runbooks/site-module.md 8)

### Custom Domains
In `site-domains.auto.tfvars.json` in the installation's GCP environment root:
```json
"site_custom_domains": {
  "<slug>": {
    "domains": ["<domain>", "www.<domain>"],
    "authorization": "dns"
  }
}
```

### Fleet Module
Add `site` module in `spokes/<slug>/modules.yaml`.

### DNS Cutover
1. Apply Terraform.
2. Add `_acme-challenge` CNAME.
3. Wait for ACTIVE cert.
4. Add `www` CNAME and apex A record.

## 3. Hub on Teams
(Plan unit A11, PRD D9 as amended 2026-10-29: on an Azure hub, the hub agents `main`, `engineering` and `reviewer`, role names only,
live on Teams through one hub bot. There is no hub Mattermost, chat module or Open WebUI. Brightwire's own hub keeps
`controlApi.chat.provider: mattermost`, with no change.)

### Azure/Entra (Terraform)
`terraform/azure/modules/entra` with `hub_teams_bot_enabled` creates:
- the `Axle hub bot` app;
- the Azure Bot `bot-<prefix>-<suffix>-hub` (SingleTenant) with endpoint `https://<hub_hostname>/api/messages`, and its Teams channel;
- the Graph application permissions `Team.ReadBasic.All`, `Channel.ReadBasic.All` and `ChannelMessage.Read.All`, with admin consent. These are used only for the `hub_chat_*` reads; posts go through the Bot Framework;
- the Key Vault secrets `platform--hub-msteams--{APP_ID,APP_PASSWORD,TENANT_ID}`.

Nothing is minted by hand.

### App package and install
1. Add `hub/teams-app.yaml` to the fleet repo. It has the same shape as a spoke's `teams-app.yaml`: version, names, descriptions, accent colour.
2. Download the package from hub Pulse → Admin → Integrations → Microsoft Teams, or with `GET /api/tenants/hub/teams/package`.
   - The Control API builds the package from the bot app id `platform--hub-msteams--APP_ID`.
   - `HUB_HOSTNAME` (`controlApi.chat.teams.hubHostname`) is added to validDomains.
   - These two values are `hub_teams_manifest_inputs` in Terraform.
3. Upload the package in Teams admin center (human step 3 of `docs/runbooks/azure-foundation.md`).
4. Install the app in the ops team: the team that holds the ops channel and the alerts channel.
5. Add the app in each private channel that should reach it, as on spokes.

### Channel links into fleet values
Use Copy link to channel on the ops channel and on the alerts channel. The link
`https://teams.microsoft.com/l/channel/<encoded 19:...@thread.tacv2>/<name>?groupId=<team id>&tenantId=...`
carries both ids.

`hub/values.yaml` (axle-hub):
- `controlApi.chat.provider: teams`
- `controlApi.chat.teams.opsConversationId` / `alertsConversationId`: the decoded `19:...@thread.tacv2` ids.
- `controlApi.chat.teams.teamId`: the `groupId`.
- `controlApi.chat.teams.serviceUrl`: the Bot Framework service URL for the customer's region, e.g. `https://smba.trafficmanager.net/amer/`. It is the `serviceUrl` of any activity the bot receives.
- `controlApi.chat.teams.hubHostname`.
- `controlApi.chat.teams.tools.{enabled,allowWrites}`: the `hub_chat_*` tools.
- `chat.enabled`, `hubMattermost.enabled` and `mentionRouter.enabled` all `false`, and `platformSecrets.extraNamespaces: [hub]`.
- No `mattermost` client under `keycloak.realmBootstrap.hubRealm.clients`.

The chart refuses to render if teams is mixed with the Mattermost features (`tests/test_hub_teams.sh`).

`hub/agents-values.yaml` (axle-spoke in hub mode): start from `docs/templates/fleet/hub/agents-values-teams.yaml`. It sets:
- `tenant.hostname` = the hub hostname (the `/api/messages` route and port 3978);
- `gateway.channels.msteams.enabled`;
- the flat `msteams` account on `${HUB_MSTEAMS_*}` from `secrets.extra` `{key, name}` entries on `platform--hub-msteams--*`;
- `{channel: msteams} → main`;
- the `microsoft-teams` egress class;
- `pack.placeholders.HUB_CHAT_URL` = the ops channel link;
- D9's three seats: `main` (Hub Ops, the fronted seat), `engineering` and `reviewer` (backplane), from the agent
  pack `hub-customer`, which seeds exactly those three
  with role names. A release from before that pack pins `hub`, whose seven named seats are seeded but unused here.

### What runs where
- **Hub conversations.** `hub_conversation` posts the brief as the hub bot, as a new thread in the ops channel. `conversations.thread_id` is the Teams message id. The persona's reply is the bot's reply in that thread, prefixed `**<persona> (hub):`. Mode chat is refused on a Teams hub.
- **Notices.** Request, review, runner, site, budget, digest and hook notices go to the ops channel as the bot. Gateway OOM and restart alerts go to the alerts channel.
- **@mentions.** An @mention of the hub bot in Teams reaches `main` through the hub gateway's msteams channel. The mention router (ADR-011) is Mattermost-only: `mention_queue_*` answer "unsupported on this hub".
- **Hub-admin MCP tools.** Hub admins use `hub_chat_{status,list_channels,get_thread,post,reply}`. `mattermost_*` are withheld on a Teams hub.

### Verify
1. `hub_chat_status` shows `provider: teams`, `configured: true` and `credentialPresent: true`.
2. `hub_chat_list_channels` lists the ops team's channels.
3. A `hub_conversation` to `engineering` puts a root post by the hub bot in the ops channel, and the reply lands in that thread.
4. An @mention of the hub bot in the ops channel wakes `main`.
5. A release-adoption notice appears in the ops channel.
