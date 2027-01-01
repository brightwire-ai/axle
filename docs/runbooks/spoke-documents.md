# Spoke documents: `documents.provider` and the governed Drive / SharePoint servers

How a spoke's project documents (PRDs, implementation plans, retros, status
notes) get a home the personas can write to, and how the personas learn where
it is. Decision D16 of the spoke project workflow PRD
(`docs/prd/spoke-project-workflow-prd.md`): documents live in the **spoke's
own document system** (Google Drive or SharePoint), linked from the EPIC card;
agents write there, humans skim and comment there. Platform documents (this
runbook, PRDs of the platform) stay PRs in `axle` (D12, ADR-006). Plan card:
`docs/plan/spoke-project-workflow-plan.md` C24.

## 1. The pieces

| Piece | Where | What it does |
|---|---|---|
| `documents.provider` (`gdrive` \| `sharepoint` \| `repo` \| `none`) and `documents.location` | fleet `spokes/<slug>/values.yaml` -> `charts/axle-spoke` (`values.schema.json`, `schemas/spoke-values.schema.json`) | Rendered by compose-config into every persona's `ENVIRONMENT.md` as `DOCUMENTS_PROVIDER` / `DOCUMENTS_LOCATION` (spoke-base >= 0.2.1 `templates/ENVIRONMENT.md`), and appended to `gateway.mcpPersonaClients.servers` so each roster persona gets a `<provider>-<persona>` MCP client through the sidecar JWT proxy (plan C13). `none` adds nothing. Tests: `charts/axle-spoke/tests/test_documents.sh`. |
| `mcp-gdrive` | `services/mcp/gdrive`, manifest copy `charts/axle-hub/files/mcp/gdrive/tools.yaml` | Governed MCP server for Google Drive / Docs inside an allowlisted folder, and for Google Meet transcripts of an allowlisted organizer (`meet_list_conferences`, `meet_list_transcripts`, `meet_get_transcript`, section 2c). Drive reads: `gdrive_status`, `gdrive_list_folder`, `gdrive_get_doc`, `gdrive_search`; writes include create, edit, Trash (restorable) and internal-only sharing. README in the package. |
| `mcp-sharepoint` | `services/mcp/sharepoint` (unchanged by C24) | The Microsoft 365 counterpart (sites, drives, files, links; tiers read/write/destructive; `SHAREPOINT_WRITES_ENABLED`). |
| Hub registration | fleet `hub/values.yaml`: `mcp.servers.gdrive`, `governedGateway.tenants.<slug>.servers` | The gateway renders the manifest tiers into its policy; the tenant is allowed to call the server. Tests: `charts/axle-hub/tests/test_mcp.sh` (gdrive block). |

Nothing in the spoke chart grants access: the provider flag only tells the
personas which server and where; the hub's tenant list and the tenant's
`int--<provider>--<slug>--*` secrets do.

## 2. Google Workspace spoke (`gdrive`) — needs-apply checklist

Every step below is a human operator action or a fleet PR; none is done by a
persona. Names use the tenant slug `<slug>` and the hub project `<project>`.

The grant shape for that Drive account, and for the Gmail account in section
2a, is [ADR-014](../adr/ADR-014-google-workspace-spoke-baseline.md): keyless
service accounts, `writer` on each enrolled Shared Drive or folder, and
domain-wide delegation only for the Gmail scopes the capability flags turn on.
The fleet file holds the baseline version, those flags, and the secret name
`int--workspace-grant--<slug>--CONFIG`. Domain, customer id, client ids, and
Drive targets are the value of that secret, not this file and not a field of
`int--gdrive--<slug>--*` or `int--gmail--<slug>--*`. The script, the Pulse page
spec, and the operator steps are in
[the plan](../plan/google-workspace-spoke-baseline-plan.md) and
[google-workspace-spoke-baseline](google-workspace-spoke-baseline.md).

1. **Drive folder.** In the tenant's Google Workspace, create (or pick) the
   folder the agents may work in, e.g. `Projects (Axle)`; copy its id from the
   URL (`…/folders/<FOLDER_ID>`). One folder per tenant is enough; the agents
   create one subfolder per project under it. Keep humans' other folders out:
   the allowlist bounds every read and write.
2. **Identity, one of two modes** (both keep credentials out of spokes):
   - **Keyless (preferred, as `mcp-gmail`)**: a service account in the hub
     project, `gdrive-<slug>@<project>.iam.gserviceaccount.com`, no key, that
     the server identity `mcp-gdrive@<project>.iam.gserviceaccount.com` may sign
     as (`roles/iam.serviceAccountTokenCreator`). Terraform creates both: add
     the slug to `delegation_accounts.gdrive` in the operator-supplied GCP
     environment root (`gdrive` must be in `mcp_servers`); the output
     `delegation_account_emails["gdrive/<slug>"]` is the e-mail. Needs-apply
     PR with a named applier. Then either share the Drive folder
     with the service account's email (Editor) and set no `DWD_SUBJECT`, or
     enable **domain-wide delegation** for its OAuth client id in the Workspace
     Admin console (Security -> API controls -> Domain-wide delegation) with
     scope `https://www.googleapis.com/auth/drive` and set `DWD_SUBJECT` to a
     Workspace user (a dedicated `docs-bot@<tenant domain>` is recommended so
     Drive shows a clear author).
   - **Service-account key**: a JSON key of a service account the tenant
     controls, stored only in Secret Manager as `SERVICE_ACCOUNT_JSON`. The
     folder must be shared with `client_email` (or DWD as above). Use when the
     tenant will not grant the hub project's identity anything.
3. **Secret Manager entries (hub project)**, values never in git or chat:
   ```
   int--gdrive--<slug>--DWD_GSA_EMAIL        gdrive-<slug>@<project>.iam.gserviceaccount.com (keyless)
   int--gdrive--<slug>--SERVICE_ACCOUNT_JSON  <key file>                                        (key mode, instead of the above)
   int--gdrive--<slug>--DWD_SUBJECT           docs-bot@<tenant domain>                          (optional)
   int--gdrive--<slug>--FOLDER_ALLOWLIST      <FOLDER_ID>[,<FOLDER_ID>...]
   int--gdrive--<slug>--DEFAULT_SHARE_DOMAIN  <tenant domain>                                   (optional; must be an internalDomains entry)
   int--gdrive--<slug>--DEFAULT_SHARE_ROLE    reader | commenter | writer                       (optional; default writer)
   ```
   `DEFAULT_SHARE_DOMAIN`, when set, adds a link-only domain permission after
   `gdrive_create_doc`, `gdrive_sheet_create`, `gdrive_slides_create` and
   `gdrive_create_folder`. The domain must be listed in
   `mcp.servers.gdrive.tenantPolicy.<slug>.internalDomains` (or be a subdomain of
   one). A bad value fails that tenant closed. Leave both keys unset for no
   automatic share.
   The `mcp-gdrive` SecretStore reads `int--gdrive--*` only; a missing entry
   leaves that tenant "not configured" (the ExternalSecret is Ready with
   `SecretDeleted`, the mount is optional) without blocking the pod.
4. **Image.** Build and sign from a worktree at `origin/main`
   (`docs/runbooks/mcp-server-porting.md` step 6, `_IMAGE=mcp-gdrive`), keep the
   digest from `IMAGE_DIGEST`.
5. **Fleet `hub/values.yaml`** (one PR): under `mcp.servers` add
   ```yaml
   gdrive:
     enabled: true
     image: <region>-docker.pkg.dev/<project>/axle-images/mcp-gdrive@sha256:<digest>
     gsaEmail: mcp-gdrive@<project>.iam.gserviceaccount.com
     tenants: [canary, <slug>]
     env:
       GDRIVE_WRITES_ENABLED: "true"
   ```
   and add `gdrive` to `governedGateway.tenants.<slug>.servers`. The
   `mcp-gdrive` GSA and its Workload Identity binding
   (`<project>.svc.id.goog[platform/mcp-gdrive]`) come from the identities
   module like every other server (needs-apply).
6. **Fleet `spokes/<slug>/values.yaml`**:
   ```yaml
   documents:
     provider: gdrive
     location: https://drive.google.com/drive/folders/<FOLDER_ID>
   ```
   with `gateway.mcpPersonaClients.enabled: true` and the roster in
   `gateway.mcpPersonaClients.personas` (plan C13). Pin spoke-base >= 0.2.1 so
   `ENVIRONMENT.md` carries the Documents line, and list the skill group with
   the profile's defaults, e.g. `pack.groups: [office, google-workspace]`
   (spoke-base >= 0.3.9: skills `google-drive`, `google-docs`, `google-sheets`;
   a non-empty `pack.groups` replaces the profile default, so keep `office`
   where the profile had it).
7. **Pack permissions (operator, tenant pack PR).** A persona calls its own client
   `gdrive-<persona>/*`; the tenant pack's `personas[].tools.allow` must list it
   (`packs/tools/validate-pack.py` refuses cross-persona entries). Example for
   an owner persona:
   ```yaml
   tools:
     allow: [..., "gdrive-finance/*"]
   ```
   Personas that only read may list the four read tools instead of `/*`.
8. **Canary (acceptance C24 (3)).** From the canary gateway pod
   (`docs/runbooks/mcp-server-porting.md` 4) call `gdrive_status`, then
   `gdrive_create_doc` in the test folder and `gdrive_get_doc` on the returned
   id; the gateway audit shows `decision: allow` for a `write` tool and the
   document appears in Drive for the human. Record the result in the status note.

Verified on: not yet. Code and packs shipped 2026-09-26 (`mcp-gdrive` 0.3.0,
spoke-base 0.3.9); the first live run is recorded in
`docs/status/2026-09-26-google-workspace.md`.

## 2a. Gmail read (`gmail`) — needs-apply checklist

`mcp-gmail` reads Workspace mailboxes read-only (`gmail.readonly`, decision
GW-D4 of the Google Workspace parity plan); nothing sends or labels. Drafts
(create/update only, never sent) are a separate per-tenant opt-in: see 2b.
Unlike Drive it always needs domain-wide delegation, because it reads a
user's mailbox.

1. **Identity.** Add the slug to `delegation_accounts.gmail` in the
   operator-supplied GCP environment root (`gmail` must be in `mcp_servers`);
   the apply creates `gmail-<slug>@<project>.iam.gserviceaccount.com` with
   tokenCreator for `mcp-gmail@`. Needs-apply PR with a named applier.
2. **Workspace admin.** In the tenant's Google Workspace Admin console
   (Security -> API controls -> Domain-wide delegation), authorize the OAuth
   client id of `gmail-<slug>@` for `https://www.googleapis.com/auth/gmail.readonly`.
3. **Secret Manager entries (hub project)**, values never in git or chat:
   ```
   int--gmail--<slug>--DWD_GSA_EMAIL   gmail-<slug>@<project>.iam.gserviceaccount.com
   int--gmail--<slug>--MAILBOXES       <mailbox>[,<mailbox>...]   (the only mailboxes the agents may read)
   ```
4. **Fleet `hub/values.yaml`**: the slug in `mcp.servers.gmail.tenants` and
   `gmail` in `governedGateway.tenants.<slug>.servers`. Enable the server only
   after its GSA exists: an invalid SecretStore holds the whole hub sync.
5. **Pack.** The persona that reads mail allows `gmail/*`; the skill is
   `gmail-client` in `departments/sales` (>= 0.1.4), `gmail-crm-ingest` for the
   nightly CRM job.
6. **Verify** from the tenant gateway: `gmail_status`, `gmail_list_mailboxes`,
   `gmail_search` on an allowlisted mailbox; a mailbox off the list is refused
   before any Google call.

Verified on: not yet (the first tenant is in progress; see
`docs/status/2026-09-26-google-workspace.md`).

## 2b. Gmail drafts (`gmail_create_draft`, `gmail_update_draft`) — opt-in

mcp-gmail >= 0.3.0 can save and revise drafts in an allowlisted mailbox
(`users.drafts.create` / `users.drafts.update`). It has no send code path; a
person opens the draft in Gmail and sends it. Per tenant:

1. **Workspace admin.** Edit the existing domain-wide delegation entry for the
   `gmail-<slug>@` client id (step 2a.2) and add
   `https://www.googleapis.com/auth/gmail.compose`, keeping the scopes already
   there, as one comma-separated list, e.g.
   `https://www.googleapis.com/auth/gmail.readonly,https://www.googleapis.com/auth/calendar.readonly,https://www.googleapis.com/auth/gmail.compose`.
   `gmail.compose` is the narrowest scope that writes drafts; Google lets it
   send too, so draft-only is enforced by the server (no send tool, no send
   call, tests in `services/mcp/gmail/src/test/draft-only.test.ts`) and the
   tenant policy, not by Google. The draft token is separate: read tools keep
   working without this grant.
2. **No secret change.** Drafts use the same `DWD_GSA_EMAIL`; the mailbox must
   already be in `int--gmail--<slug>--MAILBOXES`.
3. **Fleet `hub/values.yaml`**: pin mcp-gmail >= 0.3.0 and add
   `mcp.servers.gmail.tenantPolicy.<slug>: {mailDrafts: true, draftMailboxes: [<mailbox>]}`
   (`draftMailboxes` optional; it narrows `MAILBOXES` for drafts).
4. **Pack.** Grant only the persona that drafts:
   `gmail__gmail_create_draft`, `gmail__gmail_update_draft` (and the two names
   in the `gmail` client `toolFilter.include`). These are tier `write`.
5. **Verify**: `gmail_status` shows `drafts.enabled: true` and `send: false`;
   `gmail_create_draft` returns a `draftId` and the draft appears in the
   mailbox's Drafts folder, unsent. Before step 1, it fails with a delegation
   hint naming `gmail.compose`.

## 2c. Google Meet transcripts

Meet saves the transcript in the **organizer's** My Drive, in a folder named
`Meet Recordings`. That folder is outside `FOLDER_ALLOWLIST`, and the tenant Drive
identity has no user subject, so the document tools cannot see it. `mcp-gdrive`
0.5.3 adds three read-only tools that impersonate an organizer on a separate
allowlist, with a **separate token**. The Drive scope used for documents stays
unchanged and is not used on this path.

Tools (all tier `read`; a follow-up skill should call them by these names):

- `meet_list_conferences` — organizer, time range, optional meeting code
- `meet_list_transcripts` — title (exported Doc name), date, attendee (participant display name), meeting code
- `meet_get_transcript` — transcript entries, and the exported Google Doc text

Transcript entries from the Meet API are kept about 30 days after the conference
ends. Older meetings are read from the exported Doc only (`documentId`).

1. **Workspace admin, in the tenant's Google Admin console.** Open **Security**,
   then **API controls**, then **Domain-wide delegation**. Add or edit the
   **client id** of `gdrive-<slug>@<project>.iam.gserviceaccount.com` (the OAuth
   client id of that service account, the same client already used for Drive).
   Authorize these scopes, **in addition to** the Drive scope the document tools
   already have. Do not remove or replace that Drive scope, and do not add
   `https://www.googleapis.com/auth/drive.readonly` for this path:
   `drive.meet.readonly` is the scope that sees and downloads files Google Meet
   created, including the transcript Doc.

   ```
   https://www.googleapis.com/auth/meetings.space.readonly
   https://www.googleapis.com/auth/drive.meet.readonly
   ```

2. **Secret Manager (hub project).** The value never goes in git or chat. It is a
   CSV of organizer emails. The caller passes `organizer`, and it must match one
   entry exactly (case does not matter). If this secret is missing, empty or
   malformed, or the organizer is not on it, the tool refuses before any Google
   call. Drive keeps working either way. This list is not `DWD_SUBJECT` and it is
   not `FOLDER_ALLOWLIST`.

   ```
   int--gdrive--<slug>--MEET_ORGANIZERS    organizer@<tenant domain>[,another@<tenant domain>]
   ```

3. **Pack.** A persona that should read transcripts allows
   `gdrive-<persona>/meet_list_conferences`, `gdrive-<persona>/meet_list_transcripts`
   and `gdrive-<persona>/meet_get_transcript`, or `gdrive-<persona>/*` if it
   already has the whole server. No fleet change and no live deploy are part of
   shipping the tools: the gateway renders `tools.yaml` when the new image is
   rolled out later.
4. **Verify** (after that rollout, not before): `meet_list_conferences` for an
   allowlisted organizer over a recent window returns records; an organizer off
   the list is an error and the audit shows no Google call. A 403 names the two
   scopes above. `gdrive_list_folder` still uses the document Drive scope.

The same `gdrive-<slug>@` identity is used, keyless (`DWD_GSA_EMAIL` via
`signJwt`) or a service-account key. The Meet access token is cached separately
from the Drive token (scope plus the organizer subject). The shared-drive-reader
profile cannot impersonate a Workspace user, so it cannot use these tools.

## 3. Microsoft 365 spoke (`sharepoint`)

`mcp-sharepoint` already exists with per-tenant Entra applications
(`int--sharepoint--<slug>--{TENANT_ID,CLIENT_ID,CLIENT_SECRET[,SITE_ALLOWLIST]}`,
`SHAREPOINT_WRITES_ENABLED`). C24 changes nothing there; set
`documents.provider: sharepoint` and `documents.location` to the site URL, list
the tenant with `sharepoint` in `governedGateway.tenants.<slug>.servers`, and
allow `sharepoint-<persona>/*` in the pack as in section 2 step 7. Spokes that also
enable `outlook` can transfer Outlook email `file` attachments directly to an
explicitly selected SharePoint site, drive, and folder in the same tenant via
`outlook_save_attachment_to_sharepoint` (see `docs/skills/spoke/outlook/SKILL.md`,
`services/mcp/outlook/README.md`, and `services/mcp/sharepoint/README.md` for
destination selection, conflict/retry behavior, and provider upload-session limits).

The Entra shape for that application is [ADR-013](../adr/ADR-013-microsoft-spoke-entra-baseline.md):
one app, `Sites.Selected`, `write` on each enrolled site. On an Azure deployment those
rows, and the site grants kept separate from them, are in
[Entra permissions manifest](entra-consent-manifest.md). The fleet file holds
the baseline version, capability flags, and the secret name
`int--m365-grant--<slug>--CONFIG`. Tenant id, application id, host, and sites
are the value of that secret, not this file and not a field of
`int--sharepoint--<slug>--*`. The script, the Pulse page spec, and the operator
steps are in [the plan](../plan/microsoft-365-entra-baseline-plan.md) and
[microsoft-365-entra-baseline](microsoft-365-entra-baseline.md).

## 3a. Repository documents (`repo`) — the hub first

`documents.provider: repo` keeps the project documents as markdown files in a
GitHub repository, written through the coding-runner path as pull requests, so
they are versioned and reviewed like the rest of that repository. No MCP server
is involved (the chart adds no `repo-<persona>` client). `documents.location` is
the folder URL, `https://github.com/<owner>/<repo>/tree/<base>/<folder>`; PRDs
go to `<folder>/prd/<project-slug>-prd.md`, plans to
`<folder>/plan/<project-slug>-plan.md`.

The hub uses it for its own project boards: `hub/agents-values.yaml` sets
`documents.location` to the platform repository's `docs` folder, so hub PRDs
and plans land where the platform's have always been (`docs/prd/`,
`docs/plan/`). What runs the loop, and who merges this repository:

| Piece | Where | What it does |
|---|---|---|
| Runner path allowance | fleet `hub/values.yaml` `runners.repoPolicies.<platform repo>.paths` | Hub persona cards may own files under `docs/prd/**` and `docs/plan/**`; `draft: true` opens those PRs as drafts, the working copy while the card review runs. |
| `readyPaths` | the same policy | `POST /api/runners/<id>/ready` (the briefing persona) marks the draft ready when every changed file is under them, and requests a fresh platform review (`services/control-api/README.md`, Runners step 5). |
| Merge | not `reviewer.autoMerge` | `REVIEW_AUTO_MERGE` (`controlApi.reviewer.autoMerge`) does not list this repository. Hub agents (the hub's GitHub App and the hub reviewer) do not merge it to `main`. On the public repository the hub runner commits as the neutral App `axle-runner`, configured with `RUNNER_AUTHOR_NAME` / `RUNNER_AUTHOR_EMAIL` to match [`.github/runner-bot-identity.yml`](../../.github/runner-bot-identity.yml). Until a main ruleset exists, the owner merges green and yellow pull requests. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. After the ruleset exists, merges follow merge classes through the ruleset, with no bypass for the hub's GitHub App. `docs/**` stays merge class `a` in `policies/merge-classes.yaml`; the class does not merge this repository by itself. |

A spoke can use `repo` later with its content repository; the fleet schema
(`schemas/spoke-values.schema.json`) still lists only `gdrive | sharepoint |
none` until that is decided.

## 4. What the personas do with it

`ENVIRONMENT.md` shows `Documents (PRDs, plans; linked from the EPIC card):
<provider> at <location>`. The stage skills (`prd-draft`,
`implementation-plan`, `project-close`) create the document with
`<provider>_create_doc` in a per-project subfolder, put the `webViewLink` on the
EPIC card, append sections with `<provider>_append_doc` and leave review notes
as comments. With `provider: repo`, the stage skills dispatch one card per document. Put the
document text inside a fence in BRIEF (within the 7,500 UTF-8-byte limit), and SCOPE owns the one
document path. A revision edits that card and dispatches it again, landing on the same card branch.
Review is always on. The skills link the PR while the card review runs, mark it ready after the
card's `## REVIEW approve`, and re-link the merged file. With `provider: none` the
skills stop with `## REPORT blocked` on the planning card and file a support
request (the planning documents need a home).

## 5. Guardrails

- The folder allowlist is the security boundary for documents: `mcp-gdrive` walks
  every file's parents to an allowlisted folder before reading content or writing;
  a file outside answers `not inside tenant '<slug>' allowlisted Drive folders`
  and makes no write. Search results outside the subtree are dropped. Meet
  transcripts are a separate boundary: `MEET_ORGANIZERS`, checked before any
  Google call, and a token that cannot read the rest of Drive.
- Delete is Drive Trash (restorable, exact-name confirm, never an allowlisted root).
  Nothing purges Trash or deletes permanently. `GDRIVE_WRITES_ENABLED: "false"`
  in the server env stops write tools.
- Credentials are read at request time from the projected files and are never
  printed: `gdrive_status` reports the identity mode, the service-account
  email, the subject, the folder ids and the Meet organizer allowlist, nothing else.
- Layering law: no tenant slug, folder id or hostname in `axle`; those live in
  the fleet repo and Secret Manager.
