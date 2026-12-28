# Hub Teams channel administration

`POST /api/hub/chat` accepts `{ "name": "hub_chat_create_channel", "arguments": { "displayName": "Project", "membershipType": "standard" } }`. For private channels use `membershipType: "private"` and `owner: "<existing hub-team member Entra object ID>"`; optional description is at most 1024 characters. The owner is explicit because the application bot is not a human channel owner. Display names are limited to 50 characters. Shared channels are refused.

`hub_chat_add_channel_member` accepts `channel` (name, conversation ID or Teams channel link) and `user` (existing team member Entra object ID). Private channel additions always use member roles `[]`; this tool cannot promote owners. Standard channels already include all team members and return `alreadyMember: true` without a membership write. Existing private-channel membership also returns a no-op. Non-team users are refused; no team enrollment, user creation, deletion or shared channels.

Human hub-admin callers must be bound to hub with an approved Axle MCP client. Only a hub-bound `hub-agent` with persona `main` and role `admin` may also call these two actions through `control_api_request`, method POST, path `/api/hub/chat`. Spokes, reviewer, other personas and platform hub tokens receive 403. The exception does not grant the agent read/post/reply tools. Existing `HUB_CHAT_TOOLS_ENABLED` / `HUB_CHAT_TOOLS_ALLOW_WRITES` and MCP catalog/write flags apply. Team ID and bot credentials come exclusively from existing configuration.

## Customer IT consent prerequisite

Owner: **customer IT**, separately on each Teams hub. Customer IT must arrange Microsoft Graph **application** permissions and grant tenant admin consent on that hub's existing bot app for the roles below. The deployment manifest lists them on the hub bot only when hub channel administration is enabled, beside that bot's existing read roles. Generate the list before consent ([Entra permissions manifest](entra-consent-manifest.md)). Nothing on this page grants consent.

- `Channel.Create`: create standard/private channels.
- `ChannelMember.ReadWrite.All`: read private-channel membership and add members.
- `TeamMember.Read.All`: verify the explicit owner/member already belongs to the configured hub team.

Existing Graph read permissions, including `Channel.ReadBasic.All` for resolving hub channels, remain required. An upstream Graph 403 on a new operation returns a named permission error with the customer-IT admin-consent step. If consent is already granted, customer IT should check Teams policy. The assistant must not grant consent, edit app registrations or credentials, or change Keycloak. No Terraform/IAM change is included.

The Graph docs list narrower resource-specific consent alternatives `Channel.Create.Group`, `ChannelMember.ReadWrite.Group`, and `TeamMember.Read.Group`. These require Teams app resource-specific consent and are not Entra tenant application roles; adopting that model is a separate app-package/consent change. For the existing application-consent architecture the permissions above avoid broader directory/group write permissions.

Audit follows `hub.chat.call`, `hub.chat.denied`, and `hub.chat.error`: actor, tool, provider, channel/user IDs, no message/display text or credentials. Release and pin control-api and mcp-axle together since the edge copies the shared contract.

## Verification

After customer IT consent, on a Teams hub create one standard and one private channel with an explicit existing member owner, then add a second existing team member to the private channel and repeat to check `alreadyMember`. Check both human MCP and main hub-agent paths and audit records. Do not retry channel creation blindly after a timeout or invalid response; check whether creation succeeded first. Brightwire uses Mattermost, so its live regression check does not prove Teams writes; keep the Teams check in QA until a consented Teams hub is available.

Sources: [create channel](https://learn.microsoft.com/en-us/graph/api/channel-post?view=graph-rest-1.0), [add member](https://learn.microsoft.com/en-us/graph/api/channel-post-members?view=graph-rest-1.0), [list team members](https://learn.microsoft.com/en-us/graph/api/team-list-members?view=graph-rest-1.0).
