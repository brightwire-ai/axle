# Client and matter workspaces in Microsoft 365: product requirements

| Field | Value |
|---|---|
| Status | v1.0 accepted 2026-10-21 (Casey: "publishing your PRD based on your recommendations, but do not start P0 yet"). D1-D9 decided as recommended (section 10). Implementation on hold: P0 waits for Casey |
| Author | Hub-admin assistant, from Casey's 2026-10-21 direction ("drafting a PRD for setting up SharePoint and MS Teams and enabling the app. We will later figure out how to integrate that into the MatterBook"), against axle main `38e7c38`, fleet main `e359c93`, agent-packs main `cd2c4b9` |
| Date | 2026-10-21 |
| First tenant | Tenant D (law firm; Microsoft 365 tenant `1ab35450-…`; Teams-only spoke) |
| Cost estimate | Development about USD 70 of agent spend, cap USD 110 (section 9). Run cost: one main turn per onboarding (about USD 0.10-0.30) |
| Parent | [Workspace agent capabilities PRD](workspace-agent-capabilities-prd.md) (M365 tools); [spoke email channel](spoke-email-channel.md) (later trigger) |
| Later | MatterBook (matter management application, not yet specified): the system of record for clients and matters, which will drive this provisioning (section 11) |
| Companions | `services/mcp/ms-teams` (`teams_create_team`, `teams_create_channel`, `teams_add_member`, `teams_install_app`, policy `TEAMS_PINNED_APP_ID`); `services/mcp/sharepoint` (upload, folders); fleet `hub/values.yaml` `mcp.servers.ms-teams` (env, tenantPolicy); EC tenant pack (`mcp.local.json5` toolFilter, main AGENTS.md); EC Teams app package (Pulse Admin → Integrations → Microsoft Teams, `teams-app.yaml`) |

When a new client or matter arrives, the firm's assistant sets up its Microsoft 365 workspace end to end: a Teams team for the client (with its SharePoint site), a channel for the matter, the client's files in that channel's folder, the assigned attorney added, and the assistant itself installed so the attorney can start working with it in the channel straight away. No one adds the app by hand, now or for future teams.

## 1. Problem and goals

Tenant D will run one Teams team per client and one channel per matter. Contract attorneys work each matter with the assistant in that channel. Today:

- **The assistant only hears a channel if its Teams app is installed in that team.** Installation is per team, by hand, in the Teams client. A channel in a team without the app never delivers a message, and the assistant cannot post there ("No conversation reference found", support 305f5fd2). Microsoft has no admin switch that installs a bot into every team: app setup policies cover personal scope only.
- **The tools exist but the path is not joined up.** `teams_create_team`, `teams_create_channel` and `teams_add_member` are on EC's tool list; `teams_install_app` exists in the Teams server but is not on EC's list, and its app id (`TEAMS_PINNED_APP_ID`) is one hub-wide "legacy hub value", not EC's own app.
- **Onboarding is manual.** Cynthia does business development; after the engagement letter the client e-mails files or details; someone must create the team, site, channel, move the files, add the attorney and add the app.

| Goal | Evidence of success |
|---|---|
| G1 The app is in every client team | A team the assistant creates has the app installed in the same operation; a backfill installs it in every existing team that lacks it; the health check (R24) shows zero teams without it |
| G2 One-message onboarding | Cynthia forwards the client e-mail and says "new client" or "new matter"; after one confirmation the team, channel, files, attorney and kick-off post exist, with no other action from her |
| G3 Attorney ready on arrival | The assigned attorney can open the files and @mention the assistant in the matter channel within minutes of assignment |
| G4 Safe and repeatable | Every step is idempotent (a retry or a second "new matter" for the same matter changes nothing twice); nothing is deleted; every write is audited with the person who asked |
| G5 Ready for MatterBook | Each workspace records stable ids (team, group, site, drive, channel, folder) so MatterBook can adopt them without re-creating anything |

## 2. Non-goals

- MatterBook itself (records, conflicts checks, billing, matter lifecycle). This PRD provisions the Microsoft 365 workspace; MatterBook will later own the matter record and call the same provisioning (section 11).
- Private and shared channels in v1. Team membership is the client boundary; matters are standard channels (bots have limited private-channel support, and access is already per team). Install drift and the private-channel add are a separate intake, `docs/plan/tenant-d-teams-app-install-intake.md`.
- Closing or archiving matters (later; no deletes in v1).
- Tenants other than Tenant D in v1, though everything is per-tenant configuration (R4), not EC-specific code.
- A different trigger than Teams in v1. E-mail-triggered onboarding waits for the spoke email channel.

## 3. What exists today

| Piece | Where | State |
|---|---|---|
| Team creation | `teams_create_team` (mcp-ms-teams): Unified group → owners → `PUT /groups/{id}/team`; policy `TEAMS_MAX_TEAM_CREATES_PER_DAY=5`, `TEAMS_REQUIRE_OWNER_ON_CREATE=true`, visibility `Private,Public` | on EC's list; does not install the app |
| Channel creation, membership | `teams_create_channel` (20/day), `teams_add_member`, `teams_add_channel_member` | on EC's list |
| App install | `teams_install_app`: `POST /teams/{id}/installedApps`, app id only from server-pinned `TEAMS_PINNED_APP_ID` (caller-supplied ids refused) | exists; not on EC's list; pinned id is hub-wide |
| Team's SharePoint | every team is a Microsoft 365 group with its own site; each standard channel has a folder in the site's Documents library | used by the sharepoint server (`sharepoint_upload_file`, `sharepoint_create_folder`) |
| Mail read | `outlook_search_messages`, `outlook_get_message` (EC main, permitted mailboxes) | live |
| CRM | Twenty via mcp-crm (`crm_create_record`, `crm_create_note`, dedupe per thread) | live |
| Actor | Teams DM turns carry the person's Microsoft id (`X-Axle-Actor`); hub-started turns run as `hub-agent` and cannot use Teams tools (by design) | live |
| App package | EC Teams app (manifest ≥ 1.25), downloadable from Pulse Admin; installed in some EC teams by hand | live |

## 4. Requirements

### 4.1 App enablement (all teams, now and later)

R1. **Per-tenant app id.** The Teams server reads the app id to install per tenant (`tenantPolicy.<slug>.installAppId`: the org-catalog `teamsApp` id from `/appCatalogs/teamsApps`, not the manifest id), falling back to `TEAMS_PINNED_APP_ID`. Callers still cannot choose the app.
R2. **Install on create.** `teams_create_team` installs the tenant's app as the last step of creation (after `PUT /groups/{id}/team` succeeds) when an install id is configured, and reports it. An install failure is reported, not fatal; the team is not deleted.
R3. **Install tool idempotent.** `teams_install_app` first lists the team's `installedApps`; if the app is already there it returns "already installed" (no error, no second install).
R4. **EC tool list.** EC main gets `teams_install_app` (and the read tool `teams_list_installed_apps` if added, R24). The overlay toolFilter is seeded once, so the change ships as a fleet `baseConfigOverrides` entry or an overlay patch (the EC SharePoint precedent).
R5. **Backfill.** A one-time run by main (on Cynthia's or the hub admin's request, from a Teams turn): list all teams, install the app where missing, report which teams were changed. Re-runnable (R3).
R6. **Channels.** Standard channels in an installed team need nothing more: new channels are covered by the team installation.

### 4.2 Workspace model

R7. **One team per client.** Name `<Client name>`; visibility Private; owner Cynthia (and the firm's admin per D2); description names the client and the onboarding date. Its group's SharePoint site holds every file of that client.
R8. **One standard channel per matter.** Name `<Matter short name>` (D4 naming rule; Teams limits: 50 characters, no `# % & * { } / \ : < > ? + |`). The channel's folder in the site's Documents library holds the matter files; subfolders (D5) such as `Client documents`, `Work product`.
R9. **The client-level channel.** The team's General channel carries client-wide notes and the onboarding summary; matters do not use it.
R10. **Stable ids.** For every workspace the assistant records team id, group id, site id, drive id, channel id and folder item id, in the CRM company record (custom fields or a note, D7) and its memory, so later steps and MatterBook find them without searching by name.

### 4.3 Onboarding workflow (EC skill `client-matter-onboarding`)

Trigger in v1: Cynthia (or an admin) messages the assistant in a Teams DM: "new client" or "new matter", pointing at the client's e-mail (forwarded or named by sender/subject).

R11. **Gather.** Find the e-mail with the mail tools; read the client name, contact, matter description and attachments. Look up the client in the CRM and in existing teams.
R12. **Confirm once.** One message to Cynthia: new or existing client, team name, channel name, files to save, CRM record. Nothing is created before she confirms; she can edit names in her reply.
R13. **Create or reuse the team** (R7) with the app (R2). An existing client's team is reused; the app is installed if missing (R3).
R14. **Create the matter channel** (R8), or reuse it if it exists with the same name.
R15. **Save the files** from the e-mail to the channel folder (`sharepoint_upload_file`), with the e-mail's date in the file name only when names clash; never the message body. Oversized or blocked attachments are listed for Cynthia.
R16. **CRM.** Create or link the company and contact; one note "Matter opened: <matter> (<date>) [<thread key>]" with the workspace ids (R10).
R17. **Assign.** Ask Cynthia which attorney takes the matter (from the people list). Add them to the team as a member (`teams_add_member`); they get the site through the team (D1 for external attorneys).
R18. **Kick off.** Post in the matter channel: who the attorney is, what the matter is, where the files are, how to ask the assistant (D8 wording). This post establishes the assistant's conversation in that channel (R21).
R19. **Report.** Reply to Cynthia with links to the team, channel and folder, and anything not done.
R20. **Idempotent and resumable.** Each step checks before it writes (team by id or exact name, channel by name, file by name and size, CRM by key). A failed run can be repeated from the start without duplicates. Rate limits (5 teams, 20 channels per day) are reported, not retried in a loop.

### 4.4 Platform requirements

R21. **Proactive post to a new channel.** The bot must be able to post the kick-off message into a channel nobody has written in yet. P0 verifies the path: (a) the conversation reference Teams sends on team installation and channel creation (`conversationUpdate` / `installationUpdate`) is stored by the gateway's msteams plugin, or (b) the plugin creates a new channel conversation through Bot Framework (`createConversation` with team and channel id) for an installed team. Posting as Cynthia through a delegated Graph call is not an option (the assistant holds no delegated user session). If neither (a) nor (b) works, the fallback is that the attorney's first @mention opens the conversation and R18 becomes the assistant's first reply.
R22. **Runs as the person.** Onboarding runs only on a Teams turn that carries Cynthia's (or an admin's) Microsoft id; a hub-started turn cannot provision (Teams tools refuse `hub-agent`). Audit records the actor on every write.
R23. **Microsoft permissions (EC Entra app, admin consent once).** Least set for this flow: `Group.ReadWrite.All` (create the Unified group), `Team.Create`, `TeamMember.ReadWrite.All`, `Channel.Create`, `TeamsAppInstallation.ReadWriteSelfForTeam.All` (the app installs only itself), the existing `Sites`/`Files` and `Mail.Read` grants, and `User.Invite.All` only if D1 allows guests. P0 lists what is already granted and what is missing.
R24. **Health.** A read-only check (tenant diagnostic, hub admin): teams without the app, onboarding runs started but not finished, rate-limit hits. Adds `teams_list_installed_apps` (read) if the server lacks it.
R25. **No deletes.** v1 never deletes teams, channels, sites or files; a wrong name is fixed by a rename (`teams_update_team`, `teams_update_channel`).

## 5. User stories

- Cynthia forwards Acme's engagement e-mail with three PDFs and writes "New client: Acme, matter: Asset purchase". The assistant confirms names; she replies "yes, Edward". Two minutes later the team "Acme" and channel "Asset purchase" exist, the PDFs are in the channel's folder, Edward is a member and sees a kick-off post, and Cynthia gets the links.
- An existing client sends a new matter: the assistant reuses the client team, adds a channel and files, and asks only who takes it.
- The firm adds the app once by hand to no team at all: the backfill installs it everywhere; every later team gets it at creation.

## 6. Acceptance

| # | Check |
|---|---|
| A1 | `teams_create_team` on EC creates a team with the EC app installed (installedApps lists it); a second install call returns "already installed" |
| A2 | Backfill run: every EC team lists the app; the report names the teams changed |
| A3 | A brand-new matter channel receives the kick-off post without any prior human message (R21 path a or b), or the documented fallback is in place |
| A4 | End-to-end story 1 on a test client (D9): team, channel, files, CRM note with ids, attorney member, kick-off post, report; a repeat run changes nothing |
| A5 | The added attorney opens the files and gets an answer from an @mention in the channel |
| A6 | A hub-started turn asked to onboard refuses cleanly and says it must be run from Teams |

## 7. Phases

| Phase | Scope | Gate |
|---|---|---|
| P0 | Inventory EC Entra grants (R23); the EC app's org-catalog id; R21 spike on a test team | Casey grants missing consent; R21 path chosen |
| P1 | mcp-ms-teams: per-tenant install id (R1), install on create (R2), idempotent install (R3), installed-apps read (R24); hub pin | A1 |
| P2 | EC: tool list (R4), backfill (R5), health check (R24) | A2 |
| P3 | EC skill `client-matter-onboarding` (R11-R20) + kick-off (R18/R21) | A3-A6 on a test client |
| P4 | Live with Cynthia on the next real client; MatterBook hook points noted (section 11) | first real onboarding reviewed |

## 8. Risks

| Risk | Mitigation |
|---|---|
| Group/team creation is eventually consistent (owners missing, team not ready) | the server already polls owners and team readiness; the skill waits for the create result and re-reads before the channel step |
| The app id is wrong (manifest id instead of catalog id) | R1 names the catalog id; the server's error says so; P0 reads it from `/appCatalogs/teamsApps` |
| Too many permissions on the Entra app | least set (R23); self-install only; no delete permissions |
| A file lands in the wrong client's site | confirmation before any write (R12); team chosen by id after confirmation; uploads only into the confirmed channel folder |
| Rate limits on a busy day | 5 teams / 20 channels a day today, reported; raise per D6 |
| External contract attorneys | guest access is a tenant decision (D1); without it they must have firm accounts |

## 9. Cost

| Item | Estimate | Cap |
|---|---|---|
| P0 spike and inventory | USD 10 | 15 |
| P1 Teams server changes + tests + build/pin | USD 25 | 40 |
| P2 EC tool list, backfill, health | USD 10 | 15 |
| P3 onboarding skill + acceptance | USD 25 | 40 |
| Run: one onboarding | about USD 0.10-0.30 (one main turn on the subscription model, a few tool calls) | — |

## 10. Decisions

| # | Decision | Decided (Casey 2026-10-21, recommendation taken) |
|---|---|---|
| D1 | Contract attorneys: firm accounts or guests (B2B) | Firm accounts if the firm licenses them; otherwise guests, which needs `User.Invite.All` and the tenant's external access settings |
| D2 | Team owners | Cynthia plus the firm admin account; the assigned attorney is a member |
| D3 | Who may trigger onboarding | Cynthia and the firm admins (the EC admin object ids) |
| D4 | Naming | Team = client legal name as the firm writes it; channel = short matter name, 50 characters, no Teams-illegal characters |
| D5 | Folders in a matter channel | `Client documents`, `Work product`, `Correspondence` |
| D6 | Rate limits | keep 5 teams / 20 channels per day in v1 |
| D7 | Where ids are kept until MatterBook | a CRM note on the company ("Matter opened …") with the ids; custom CRM fields later |
| D8 | Kick-off post wording | short: attorney, matter, files link, "mention me here to start" |
| D9 | Test client for acceptance | a dummy client "Axle Test Client" team, deleted by hand after acceptance |

## 11. Later: MatterBook

MatterBook becomes the system of record for clients and matters. The intended integration, not built here: a matter created in MatterBook calls the same provisioning (team, channel, folder, app, membership) through the assistant or a platform API, stores the ids from R10, and owns assignment and closing. This PRD keeps every step idempotent and id-based so MatterBook can adopt the workspaces already created without moving files.
