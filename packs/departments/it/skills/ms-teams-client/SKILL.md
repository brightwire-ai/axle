---
name: ms-teams-client
description: Administer/read customer Microsoft Teams via hub-served mcp-ms-teams (Graph). Use for teams, channels, members, channel history/threads, meeting transcripts, SharePoint Files channel tabs, gated structure writes. Requires MCP server "ms-teams"; no Graph secrets on the spoke.
metadata:
  owner: tomas-it
  version: 1.0.1
  verification: fixtures/ms-teams-client.eval.yaml
  origin: "seed spoke tier; triage KEEP"
---

# MS Teams Client (hub MCP)

On-demand **Microsoft Teams** access through hub multi-tenant MCP `mcp-ms-teams`.
Graph credentials live **only on the hub**. This skill is usage policy for spoke
agents — it does not hold secrets or call Graph directly.

**Not this skill:** SharePoint files (`sharepoint-client`), Outlook mail/calendar
(`outlook-client` mail read / `outlook-mcp-client` calendar), live bot ambient (`msteams-comms`).

## Prerequisites

- Spoke `mcp.local.json5` includes server `ms-teams` →
  the governed gateway entry for `ms-teams` that the sidecar writes (loopback proxy, tenant JWT rotated hourly); you never see a token
  `tenant--<slug>--MCP_TOKEN` (same token family as sharepoint/aws)
- Spoke NetworkPolicy allows egress to platform `app=mcp-ms-teams`
- Hub `platform/mcp-ms-teams` has that tenant’s `MSFT_*` creds + consent

Tenant C pilot (2026-07-28): wired + read smoke verified; standard channel
create verified. Writes require hub `TEAMS_WRITES_ENABLED=true`.

## When to use

- “What was said in #channel / this thread?” → history tools (not only live bot)
- List teams / channels / members
- Create **standard** channel; update team/channel metadata
- Add/remove team members (hub may use Group API fallback)
- Create a new team (hub may use group + teamify path)
- Pull a Teams meeting transcript when you already have the online meeting id and the organizer
- Find a transcript by date, meeting subject or attendee: load `teams-meeting-transcripts` (spoke-base). There is no meeting-discovery tool. That skill walks the calendar event, its `onlineMeeting.joinUrl` and organizer, `teams_find_online_meeting`, then `teams_list_transcripts` and `teams_get_transcript`. This skill does not discover meetings.
- Explicitly install the pinned HarnessOS bot into a team (`teams_install_app`)
- Pin / list / update / remove SharePoint folder **Files** tabs on a channel (`teams_*_tab`)

## When NOT to use

- SharePoint files / site create — `sharepoint-client` / sharepoint MCP
- Calendar or mail — Outlook MCP/skill (Exchange paths, different allowlists)
- Cross-tenant Teams — impossible; token → one slug → one tenant
- Silent bot install — always use `teams_install_app` with user intent
- Dumping entire channel histories into context — page + summarize

## Tools (MCP)

### Read

| Tool | Notes |
|---|---|
| `teams_whoami` | Slug, write flag, quotas, pinned app id (not secret) |
| `teams_list_teams` / `teams_get_team` | Team ids + visibility |
| `teams_list_channels` | Standard + private **visible to the app** |
| `teams_list_members` | Roles + user ids |
| `teams_list_messages` | Channel history; respect page caps / time windows |
| `teams_list_replies` | Thread under a root message id |
| `teams_get_message` | One message |
| `teams_find_online_meeting` | Organizer `user_id` plus the calendar event's raw `onlineMeeting.joinUrl` → online meeting id. Graph `GET /users/{organizerId}/onlineMeetings?$filter=JoinWebUrl eq ...`. Owned by `teams-meeting-transcripts` |
| `teams_list_transcripts` / `teams_get_transcript` | Need a real online meeting id and the organizer `user_id`; byte-capped. `teams_get_transcript` starts with an `[untrusted: ...]` line |
| `teams_list_tabs` | Channel tabs incl. SharePoint Files pins (`contentUrl`, app) |

### Write (hub flag)

| Tool | Notes |
|---|---|
| `teams_create_channel` | `membership_type` standard \| private; private needs members[] |
| `teams_update_channel` / `teams_update_team` | Metadata; no hard-delete in P0 tools |
| `teams_create_team` | owners[] required by default; daily quota |
| `teams_add_member` / `teams_remove_member` | Prefer UPN or object id; last-owner protected |
| `teams_install_app` | **Server-pinned** app id only — cannot pass arbitrary apps |
| `teams_create_tab` | Pin SP folder: `displayName`, `siteUrl`, optional `folderPath` (built-in Files app) |
| `teams_update_tab` | Rename / retarget SP Files tab (`tab_id` + displayName and/or siteUrl/folderPath) |
| `teams_delete_tab` | Unpin tab by id — does **not** delete SharePoint content |

## Operating rules

1. Start with `teams_whoami`. If writesEnabled=false, do not promise creates.
2. Resolve team/channel ids via list tools before message/history calls.
3. Prefer small `top` + optional `since` on messages; summarize for the user.
4. Private channels: only if the app can see them; create may fail if Graph
   app-only private-channel member bind is broken — report honestly, don’t invent.
5. Never ask the user for Graph client secrets. Fail-closed → escalate to hub.
6. Bot install is explicit and user-directed only.
7. Do not use this MCP to send channel messages (read-focused + structure writes).
8. SharePoint Files tabs: obtain `siteUrl` from `sharepoint-client` / known site;
   `teams_list_tabs` before create to avoid duplicate pins; `folderPath` is under
   the site library (defaults to Shared Documents root). Tab delete ≠ file delete.

## Known gaps (pilot 2026-07-28)

- **Live on CI:** team create (group+teamify), member add/remove (Group fallback),
  standard channels, full read path.
- Graph app-only still rejects some Teams `@odata.bind` payloads
  ("navigation bind … missing"). **Private channel create** and **app install**
  return clear errors (no silent downgrade).
- Transcripts need a real meeting id (not a Teams channel id).

## Verification

```bash
# from hub or in-cluster
(Health is the hub's job: if the tool is missing from your tool list, file a Control API `support` request.)
# spoke: agent turn → teams_whoami + list_teams
```

## Related

- Plan: hub `docs/mcp-ms-teams-tdd-plan.md`
- Server: `infra-config/services/mcp-ms-teams`
- Product surface: `docs/m365-mcp-product-surface.md`
- Sibling: `sharepoint-client`, `outlook-client`, `msteams-comms` (bot channel)

## Transcript 403: GraphAccessToTranscriptsDisabled / no app access policy

App-only Graph can hold `OnlineMeetingTranscript.Read.All` + `OnlineMeetings.Read.All`
and still return:

- `GraphAccessToTranscriptsDisabled`
- `No application access policy found for this app` on `onlineMeetings`

**Cause:** Teams requires a **CsApplicationAccessPolicy** (Teams PowerShell) that
grants the Entra app access to online meetings/transcripts for the target users
(or global). Admin consent alone is not enough.

**Hub/ops fix (tenant admin — the tenant app `<app-id>`):**

```powershell
# Teams PowerShell module, tenant admin
Connect-MicrosoftTeams
New-CsApplicationAccessPolicy -Identity "the tenant-mcp-ms-teams-transcripts" `
  -AppIds "00000000-0000-0000-0000-000000000000" `
  -Description "Hub mcp-ms-teams meeting transcripts"
# Grant to specific users (preferred) OR -Global (broader):
Grant-CsApplicationAccessPolicy -PolicyName "the tenant-mcp-ms-teams-transcripts" -Identity "<user-object-id>"
# Grant-CsApplicationAccessPolicy -PolicyName "the tenant-mcp-ms-teams-transcripts" -Global
```

Propagate can take minutes. Re-probe:

`GET /users/{id}/onlineMeetings/{meetingId}/transcripts`

Spoke cannot complete this from Graph MCP alone — needs Teams admin PowerShell /
tenant admin. Open hub support if policy missing on a tenant.

What you tell the person is the same as `teams-meeting-transcripts`: the Teams application
access policy doesn't cover that organizer (403), or the tenant hasn't consented to
`OnlineMeetingTranscript.Read.All`. Do not claim a transcript exists without a tool result.
