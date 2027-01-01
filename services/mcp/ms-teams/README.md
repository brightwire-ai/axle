# mcp-ms-teams (MCP server package)

Microsoft Teams (teams, channels, team and private-channel members, channel
messages, meeting transcripts, tabs) through Microsoft Graph for spoke agents
via the governed gateway, one Entra application per tenant. Package contract:
`tools.yaml` (tools with risk tiers; PRD 14).

- Identity: the gateway sets `X-Axle-Tenant` (and an Ed25519
  `X-Axle-Tenant-Signature` when `AXLE_TENANT_PUBLIC_KEY_FILE` is mounted). The
  slug selects the tenant's Entra app (`credsFor()`); a tenant missing any key
  fails closed with an `isError` result naming the missing Secret Manager entry
  (`int--ms-teams--<slug>--{TENANT_ID,CLIENT_ID,CLIENT_SECRET}`).
- Credentials: synced by the per-server SecretStore (KSA `mcp-ms-teams`, IAM
  prefix `int--ms-teams--`) into `/etc/mcp/tenants/<slug>__<KEY>` as optional
  projected Secrets, read at request time. The legacy hub shared one `MSFT_*`
  app across outlook/sharepoint/teams; on Axle each server has its own prefix,
  so the same values are copied under `int--ms-teams--`.
- Tiers: reads (`teams_whoami`, `teams_list_*`, `teams_get_*`,
  `teams_find_online_meeting`); writes (`teams_create_team`,
  `teams_update_team`, `teams_create_channel`, `teams_update_channel`,
  `teams_add_member`, `teams_add_channel_member`, `teams_install_app`,
  `teams_create_tab`, `teams_update_tab`); destructive (`teams_remove_member`,
  `teams_remove_channel_member`, `teams_delete_tab`; the gateway requires an
  approval). Writes are also gated by `TEAMS_WRITES_ENABLED=true` and the
  `TEAMS_*` policy (daily team/channel create quotas, visibility allowlist,
  owner required on create, message page size and pages-per-call caps,
  transcript byte cap, `TEAMS_PINNED_APP_ID` for `teams_install_app`, which
  must be the org app catalog id, not the manifest id,
  `TEAMS_CHANNEL_OWNER_ADDS_ENABLED` for owner adds by
  `teams_add_channel_member`).
- `teams_status` (read) answers without an upstream call; the canary uses it as
  the smoke tool.
- No chat or DM tools. Nothing here calls Graph chats or `/me`; Teams chats
  stay private. `src/test/no-chats.test.ts` scans the source and calls every
  tool against a recording stub, and fails on any such path or tool name.
- Teams content is untrusted (guests, subcontractors and shared-channel members
  write it). Results of `teams_list_members`, `teams_list_channel_members`,
  `teams_list_messages`, `teams_list_replies`, `teams_get_message`,
  `teams_find_online_meeting` and `teams_get_transcript` start with an
  `[untrusted: ...]` line, their descriptions say so, and user-set fields
  (subjects, sender and member names, emails) are collapsed to one line so they
  cannot forge the server's own lines (`---`, `page_token=`, `• id=`).

## Channel messages

`teams_list_messages` reads root messages of one channel. Graph supports only
`$top` (max 50) and `$expand` on this endpoint and orders roots by the latest
activity in each thread, so:

- `since` (ISO 8601) is applied by the server on `createdDateTime` over the
  pages it reads; nothing is sent as `$filter`.
- `max_pages` pages are read per call (default 1; the whole cap when `since` is
  set), capped by `TEAMS_MAX_MESSAGE_PAGES` (default 5). When more remain the
  result ends with `page_token=...`; pass it back to continue.
- The page token carries only Graph's `$skiptoken`/`$skip`. The host and path
  are always rebuilt from `team_id`/`channel_id`, so a token cannot send the app
  token anywhere else. Tokens are capped at 32768 characters; pages followed
  within one call are not, and a Graph token too long to hand out ends the
  result with "Graph returned a next link this server cannot page" instead.

## Private channel membership

`teams_add_channel_member` / `teams_remove_channel_member` manage channel members
(`POST`/`DELETE /teams/{team}/channels/{channel}/members`,
`aadUserConversationMember` with `user@odata.bind`). Both read the channel type
first and fail closed when it cannot be read.

- Add: private channels only, and the user must already be a team member. A
  standard channel is refused (its members are the team's: `teams_add_member`),
  and so is a shared channel, which would admit in-tenant users outside the team
  and whose owners can share it with other organisations. The user is added as a
  member (roles none); `role=owner` is refused unless
  `TEAMS_CHANNEL_OWNER_ADDS_ENABLED=true` (default off), since a channel owner
  can add anyone in the team; a channel owner can promote a member in Teams. No
  cross-tenant members (the body never carries `tenantId`).
- Remove (destructive tier): private and shared channels. A standard channel is
  refused (`teams_remove_member`; for General the channel membership is the team
  membership). Also refuses the last owner and ids that are not members, and
  fails closed when the member list cannot be read.

## Meeting transcripts

App-only meeting access is per organizer:
`/users/{organizerId}/onlineMeetings/...`. `teams_list_transcripts` and
`teams_get_transcript` require `user_id` (organizer UPN or object id; UPNs are
resolved to the object id). `teams_find_online_meeting` turns a calendar event's
join URL into the meeting id (`$filter=JoinWebUrl eq '<url>'`). The tenant admin
must also create a Teams application access policy for the Graph app and grant
it to the organizers whose meetings the agent should read. Grant it to a group
(or to single organizers), not globally:

```powershell
New-CsApplicationAccessPolicy -Identity axle-meetings -AppIds <graph-app-client-id>
Grant-CsApplicationAccessPolicy -PolicyName axle-meetings -Group <entra-group-object-id>
# or per organizer:
Grant-CsApplicationAccessPolicy -PolicyName axle-meetings -Identity <organizer-upn>
```

`-Global` is possible but is a separate decision for the tenant: with it the app
can read the transcript of every scheduled meeting in the organisation,
private one-to-one meetings included, given only a join URL, and join URLs are
on every calendar event that an org-wide calendar grant (mcp-outlook) can read.

`teams_get_transcript` asks Graph for `text/vtt` (speaker names) with both
`Accept: text/vtt` and `?$format=text/vtt`. The content endpoint rejects
`application/json` (`Invalid format 'application/json' specified`); a missing
`$format` is that format. The body is WebVTT text, not JSON. The tool returns
that text plus a compact `Speaker: text` form. A long transcript sets
`truncated` (raw text, 48000 characters) or `compactTruncated` (speaker lines,
24000 characters). The download still refuses a body over
`TEAMS_MAX_TRANSCRIPT_BYTES`. If the tenant has turned speaker attribution off,
Graph answers 403 with inner error `SpeakerAttributionNotAllowed` and the server
retries that one request with `Accept: application/vnd.microsoft.graph.transcript+text`
(timestamps, no speaker names; Graph does not accept that type as `$format`).
A 403 `GraphAccessToTranscriptsDisabled` means the tenant transcript API
setting is off: Teams admin center → Meetings → Meeting settings → Transcript
API access, or `Set-CsTeamsMeetingConfiguration -EnableGraphTranscriptAccess $true`.
A 403 whose message says no application access policy means the policy above is
missing for that organizer. Other Graph calls still send `Accept: application/json`.
This server does not download recording content. The `[untrusted: ...]` prefix
is unchanged.

## Graph application permissions

Least-privileged org-wide application permissions per tool (admin consent on
the tenant's Graph app). Graph also offers resource-specific `.Group` variants,
but those are granted to the Teams app that is installed in a team, not to this
server's app. Never grant `Chat.*` or `ChatMessage.*`.

| Tool | Graph call(s) | Application permission |
| --- | --- | --- |
| `teams_status`, `teams_whoami` | none | none |
| `teams_list_teams` | `GET /teams` | `Team.ReadBasic.All` |
| `teams_get_team` | `GET /teams/{id}` | `Team.ReadBasic.All` |
| `teams_list_channels` | `GET /teams/{id}/channels` | `Channel.ReadBasic.All` |
| `teams_list_members` | `GET /teams/{id}/members` | `TeamMember.Read.All` |
| `teams_list_channel_members` | `GET /teams/{id}/channels/{id}/members` | `ChannelMember.Read.All` |
| `teams_list_messages`, `teams_list_replies`, `teams_get_message` | `GET .../channels/{id}/messages[/{id}[/replies[/{id}]]]` | `ChannelMessage.Read.All` |
| `teams_list_tabs` | `GET .../tabs?$expand=teamsApp` | `TeamsTab.Read.All` |
| `teams_find_online_meeting` | `GET /users/{id}/onlineMeetings?$filter=JoinWebUrl eq '...'` | `OnlineMeetings.Read.All` + access policy |
| `teams_list_transcripts`, `teams_get_transcript` | `GET /users/{id}/onlineMeetings/{id}/transcripts[/{id}/content]` | `OnlineMeetingTranscript.Read.All` + access policy |
| `teams_create_team` | `POST /groups` (binds up to 10 distinct owners, the Graph limit of 20 relationships at create), `POST /groups/{id}/owners/$ref` (and `members/$ref` past 10), `PUT /groups/{id}/team`, `GET /teams/{id}` | `Group.ReadWrite.All` (+ `Team.ReadBasic.All` for the final read) |
| `teams_update_team` | `PATCH /teams/{id}` | `TeamSettings.ReadWrite.All` |
| `teams_create_channel` | `POST /teams/{id}/channels` | `Channel.Create` |
| `teams_update_channel` | `PATCH /teams/{id}/channels/{id}` | `ChannelSettings.ReadWrite.All` |
| `teams_add_member` | `POST /teams/{id}/members` (Group `$ref` fallback only on a "navigation bind ... missing" answer; a 403 surfaces) | `TeamMember.ReadWrite.All` (`TeamMember.ReadWriteNonOwnerRole.All` if owners are never added); the fallback needs `GroupMember.ReadWrite.All`, `Group.ReadWrite.All` for owners |
| `teams_remove_member` | `GET`/`DELETE /teams/{id}/members[/{id}]` (Group `$ref` fallback) | `TeamMember.ReadWrite.All`; fallback as above |
| `teams_add_channel_member` | `GET /teams/{id}/channels/{id}`, `POST .../members` | `ChannelMember.ReadWrite.All` (+ `Channel.ReadBasic.All` for the channel-type check) |
| `teams_remove_channel_member` | `GET /teams/{id}/channels/{id}`, `GET`/`DELETE .../channels/{id}/members[/{id}]` | `ChannelMember.ReadWrite.All` (+ `Channel.ReadBasic.All` for the channel-type check) |
| `teams_install_app` | `POST /teams/{id}/installedApps` | `TeamsAppInstallation.ReadWriteForTeam.All` (apps that declare RSC permissions need `TeamsAppInstallation.ReadWriteAndConsentForTeam.All`). `channel_id` is refused: Graph has no channel install. Add the app in each private or shared channel in Teams (Manage channel → Apps). The package needs manifest v1.25+ with `supportsChannelFeatures: tier1` |
| `teams_create_tab` | `POST .../channels/{id}/tabs` | `TeamsTab.Create` |
| `teams_update_tab`, `teams_delete_tab` | `PATCH`/`DELETE .../tabs/{id}` | `TeamsTab.ReadWriteForTeam.All` |

Any tool that accepts a UPN for a user (`owners`, `members`, `user`,
`user_id`) also needs `User.Read.All` to resolve it to an object id; object ids
need no lookup.

`teams_get_message` and `teams_read_attachment` take a root message id or a
reply id in `message_id`. For a reply, also pass `root_message_id` (the root id
used with `teams_list_replies`); the reply is then read from
`GET .../messages/{root_id}/replies/{reply_id}` and accepted only when Graph
returns that reply with `replyToId` equal to the given root. A mismatched
parent is refused and no attachment is downloaded. A reply id without
`root_message_id` is still sent as a root id and fails: there is no parent
discovery and no search across roots or channels. Access checks, file type and
size caps and SharePoint resolution are the same for a root and a reply.
`teams_read_attachment` reads only files stored in that channel's files folder
(the same drive, under the folder Graph returns for
`/teams/{team}/channels/{channel}/filesFolder`). The attachment URL host must
match that team site. A file stored elsewhere is refused and is not downloaded.
When actor ACL is on, an admin (`adminObjectIds` or `adminTeamIds`) keeps the
previous reach. With actor ACL off, the channel-folder binding still applies.

## Who may read a team

Off unless `mcp.servers.ms-teams.tenantPolicy.<slug>` sets `actorAcl: true`.
The spoke plugin stamps the Teams sender's Entra object id on loopback MCP calls;
the sidecar forwards that guid; the gateway signs it as `X-Axle-Actor` /
`X-Axle-Actor-Signature` (`a1`). This server trusts the actor only with that
signature when a gateway public key is configured.

With the check on, a person may read a team they belong to (`joinedTeams`) and
a private or shared channel only when they are on its member list. Message
results include attachment name, type and URL. `adminObjectIds` and members of
`adminTeamIds` may read every team. A missing actor, or a policy file that
cannot be parsed, closes team content. Other tenants with no policy file are
unchanged.

## History

Ported from the legacy hub mcp-ms-teams 0.1.0: bearer/`SPOKE_TOKENS` resolution
replaced by the gateway header, `MSFT__<SLUG>__*` env replaced by the mounted
tenant credentials. 0.3.0 restored the Graph `@odata.bind` keys that an
anonymising scrub had replaced with fake email addresses in the port (private
channel create, member add, app install, tab create and team owners all lost
their binds; the "navigation bind missing" errors were this, not a Graph bug),
dropped the unsupported `$filter` on channel messages in favour of paging, moved
transcripts to the documented organizer path, and added the channel-member and
meeting-lookup tools.

Tests run in the Dockerfile's builder stage, so `build.yaml` has
`.github/workflows/build-images.yml` run the whole suite (including
`no-chats.test.ts`) on every PR that touches this service. Locally:

```bash
npm ci && npm run build && npm test
```


### Structured channel reads (0.4.0)

`teams_list_messages` and `teams_list_replies` retain their untrusted text response
and also return `structuredContent` with `messages`, `has_more`, and `page_token`.
Bodies and permalinks are retained for governed thread ingestion. Reply reads return
one bounded page; pass `page_token` to continue. The token contains only paging query
pairs: Graph host and resource scope are reconstructed from the checked team/channel/root
ids. Missing or unsupported cursors must not be treated as complete coverage.
`teams_get_channel` returns one channel’s metadata, including membership type, without
broad channel discovery. All these reads use the same signed-actor check as interactive reads; this release
adds no app-only identity or shared-source authorization exception.


### Approved public-source reads (0.4.1)

An operator may configure `openChannels: [{team_id, channel_id}]` alongside
`actorAcl: true` in the tenant policy, after explicit approval for the whole tenant
audience. At most 40 exact pairs are accepted; wildcards and duplicate entries
are rejected. Each call verifies the live channel is `standard`. Only
`teams_get_channel`, `teams_list_messages`, `teams_list_replies`, and
`teams_get_message` can use this exception. It grants no discovery, membership
lists, writes, meetings, private/shared access, or cross-tenant identity. An
unavailable provider or malformed policy fails closed. The default remains empty;
this release enrolls no tenant.

### Transcript content format (0.4.2)

`teams_get_transcript` requests `text/vtt` and, on one 403
`SpeakerAttributionNotAllowed`, retries with unattributed transcript text.
`GraphAccessToTranscriptsDisabled` and a missing Teams application access policy
are returned as errors that say what to turn on. The transcript byte cap and
the untrusted prefix line are the same.

### Transcript `$format` and compact text (0.4.3)

The content GET also sends `?$format=text/vtt` and reads the body as text.
The tool result adds speaker lines parsed from the WebVTT voice tags, with
`truncated` and `compactTruncated` when that text is capped. Recording content
is not a call on this server. Package version is `package.json`, the lockfile,
and `VERSION` in `src/server.ts` (there is no Helm chart for this server).
