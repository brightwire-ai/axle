# Google Workspace spoke baseline: implementation plan

| Field | Value |
|---|---|
| Status | G-D1 through G-D9 accepted 2026-10-22 by Casey, each as recommended. G-D5 is the Secret Manager split from accepted M365-D11. Nothing applied. No secret created |
| Author | Hub admin seat, for Casey |
| Reviewer(s) | reviewer persona (routine `docs/**`); Casey accepted G-D1 through G-D9 on 2026-10-22 |
| PRD | none: ADR-014 is the decision. Related: `docs/prd/pulse-integrations-page.md`, `docs/prd/axle-platform-prd.md` §15, `docs/adr/ADR-013-microsoft-spoke-entra-baseline.md` |
| Date | 2026-10-22 |
| Cost estimate | dev: this PR is docs. Later Pulse grant-pack ~40 USD, cap 60. run: 0 (section 7) |

## 1. Summary

Spokes that use Google Workspace get one baseline: two keyless service accounts per tenant, Drive as `writer` membership on the spoke's own Shared Drives or folders, and domain-wide delegation only on the Gmail account for the scopes the manifest turns on. `gmail.compose` is the draft default. `gmail.readonly` and `calendar.readonly` are off until the manifest says so. `gmail.send`, mailbox delete scopes, Admin SDK directory scopes, and domain-wide Drive stay off unless an exception names a card. The agent mailbox is a dedicated licensed user. The fleet manifest lives next to the spoke's other config and holds the baseline version, capability flags, and the secret name `int--workspace-grant--<slug>--CONFIG`. The domain, customer id, service-account emails, OAuth client ids, delegation choice, Drive targets, mailbox allowlist, and exceptions are the JSON value of that secret. An idempotent Python script in axle reads a merged manifest: `--check` reports drift, `--apply` fills a missing Drive membership. The script does not call Secret Manager. Its success stream prints counts, not identifiers. Pulse Admin → Integrations → Google Workspace shows the baseline, the flags, the secret name, and the exact scope strings, and downloads the script, a manifest the Control API has already filled, and the runbook. Pulse does not perform the grant and does not render the identifiers. The first use is `--check` on Brightwire and Tenant F. Casey accepted G-D1 through G-D9 on 2026-10-22. This change applies nothing to a tenant and creates no secret.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Drive runtime | Keyless service account `DWD_GSA_EMAIL`, or a key in `SERVICE_ACCOUNT_JSON`. Optional `DWD_SUBJECT`. Required `FOLDER_ALLOWLIST`. Default scope `https://www.googleapis.com/auth/drive`, which the server refuses to replace with a scope outside Drive, Docs, Sheets, and Slides. Without `DWD_SUBJECT` the token is the service account, so the folder must be shared with it. `shared-drive-reader` forces `drive.readonly`, refuses a subject, and refuses a key. Writes include edit and restorable Trash. Nothing purges Trash. | `brightwire-ai/axle:services/mcp/gdrive/README.md`; `services/mcp/gdrive/src/policy.ts`; `services/mcp/gdrive/src/tenants.ts` |
| Gmail runtime | Keyless domain-wide delegation only. `DWD_GSA_EMAIL` plus `MAILBOXES`. Read token `gmail.readonly` or `gmail.metadata`. Draft token `gmail.compose` only, and only when fleet `tenantPolicy.<slug>.mailDrafts` is true. Calendar token `calendar.readonly` or `calendar.events.readonly`. No send call. A mailbox off the list is refused before any Google call. | `brightwire-ai/axle:services/mcp/gmail/README.md`; `services/mcp/gmail/src/policy.ts` |
| Draft ship | an earlier change merged 2026-10-08: `gmail_create_draft` and `gmail_update_draft`, scope `gmail.compose`. The request names agent-packs #207 as the pack side. This session cannot read `your-org/packs-repo`. | an earlier change; the request for this plan |
| Platform rule | Per-tenant service account with domain-wide delegation scoped to the minimum, and an exclusion list the tenant admin can configure. The product split and the Drive role are not specified. | `brightwire-ai/axle:docs/prd/axle-platform-prd.md` §15 |
| Document reader | `google_documents.py` adds the reader service account, or a group that contains it, as a reader on each approved Shared Drive. It refuses domain-wide delegation and elevated bindings. | `brightwire-ai/axle:tools/workspace/google_documents.py`; `tools/workspace/README.md`; `docs/runbooks/workspace-enrollment.md` |
| Identity names | Terraform `delegation_accounts` creates `<server>-<slug>@` with no key and grants `mcp-<server>@` `roles/iam.serviceAccountTokenCreator` on it. The example tfvars lists `gdrive = ["tenant-a", "brightwire"]` and `gmail = ["brightwire"]`. The comment says the real roster is fleet. | `terraform/gcp/modules/identities/variables.tf`; `terraform/gcp/envs/example-cloud/terraform.example.tfvars` |
| Brightwire Drive | 2026-09-27: share the folder with `gdrive-brightwire@example-project-b.iam.gserviceaccount.com`, or set `DWD_SUBJECT`. 2026-10-01: the scheduled Drive run listed 1,516 items (4 indexed, 934 unchanged, 578 skips). Which of the two auth modes served that run is not recorded. The folder id is not recorded. | `docs/status/2026-09-27-rag-platform.md`; `docs/status/2026-10-01-rag-platform.md` |
| Brightwire mail | 2026-09-26: `int--gmail--brightwire--DWD_GSA_EMAIL` and `MAILBOXES` existed. The values are not in git. The agent user `agent@brightwire.ai` exists and was the legacy delegation subject. A separate Twenty CRM Google OAuth client is a user sign-in client, not this delegation account. Whether `mailDrafts`, Gmail read, or Calendar are granted to the `main` persona is not in axle. | `docs/status/2026-09-26-google-workspace.md`; `docs/plan/email-channel-gmail-plan.md`; `docs/status/2026-09-21-overnight-run.md` (Twenty client) |
| Tenant F | The Google pilot for the workspace enrollment. 2026-09-28: `gmail_status` was `configured=false` and the Gmail secrets were empty. 2026-09-29 and 2026-10-01: a Shared Drive reader crawl succeeded (one approved document on 2026-10-01). Domain, customer id, reader email, and Drive id are in fleet `docs/workspace-pilot-enrollment.md`. This session got HTTP 404 for `your-org/fleet-repo`. | `docs/runbooks/workspace-enrollment.md`; `docs/plan/workspace-agent-capabilities-plan.md`; `docs/status/2026-10-01-rag-platform.md` |
| Tenant A | Planned Drive canary in the 2026-09-26 parity plan. 2026-10-01: "Drive remains unconfigured/off". ADR-012: the Tenant A Microsoft tenant moved to Azure on 2026-10-21/22. Not a live Google spoke on the evidence in axle. | `docs/plan/google-workspace-parity-plan.md`; `docs/status/2026-10-01-rag-platform.md`; `docs/adr/ADR-012-generic-canary-tenant.md` |
| tenant-e | Listed beside Tenant F on the 2026-09-26 Gmail server tenant list as "not configured". 2026-10-01 RAG evidence is a bucket run, not Drive. Not treated as a Google Workspace spoke. | `docs/status/2026-09-26-google-workspace.md`; `docs/status/2026-10-01-rag-platform.md` |
| Other spokes | tenant-c and tenant-d are the Microsoft spokes in ADR-013. tenant-b's 2026-10-01 evidence is a bucket run. | ADR-013; `docs/status/2026-10-01-rag-platform.md` |
| Pulse | Admin → Integrations groups `gmail` and `gdrive` under Google Workspace and can write `int--<server>--<slug>--<KEY>`. The form shows secret key names. It does not show scope strings and it does not download a grant script. The Teams tile downloads a zip. | `services/pulse/lib/integrations/credential-catalog.ts`; `services/pulse/components/integrations-panel.tsx` |
| Delegation API | The published way to add a client id and scopes is the Admin console (Security → Access and data control → API controls → Domain-wide delegation). The Reports API `AUTHORIZE_API_CLIENT_ACCESS` event is an audit record and drops events older than 180 days. It is not a current grant list. GAM7's service-account commands authorize GAM's own client; the usual scope list on that page includes `https://www.googleapis.com/auth/drive` and `https://mail.google.com/`. | [Workspace help](https://knowledge.workspace.google.com/admin/apps/control-api-access-with-domain-wide-delegation); [create credentials](https://developers.google.com/workspace/guides/create-credentials); [Reports limit](https://stackoverflow.com/questions/79427071/unable-to-retrieve-api-clients-and-assigned-oauth-scopes-via-google-admin-sdk-in); [GAM authorization](https://github.com/GAM-team/GAM/wiki/Authorization) |
| Where a tenant file lives | Fleet `spokes/<slug>/{values,modules,egress-allowlist,pulse-values}.yaml`. ADR-013 puts the Microsoft baseline version, flags, and a secret name in `spokes/<slug>/microsoft-365.yaml`. This plan uses the same split for `spokes/<slug>/google-workspace.yaml`. | `docs/operations/fleet-operations-guide.md` §3; ADR-013; accepted M365-D11 |

This PR did not call a Google API, did not sign in to a tenant, and did not run `--check` or `--apply`.

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Which spokes use Google Workspace? | The examples and the first `--check` have to name real spokes | Brightwire (Drive listing live 2026-10-01, Gmail secrets present 2026-09-26, agent user recorded). Tenant F (Shared Drive reader live 2026-10-01, Gmail not configured 2026-09-28). Tenant A's Drive was off on 2026-10-01 and its Microsoft tenant has since moved. tenant-e was only an unconfigured Gmail list entry. | answered from axle. Fleet and agent-packs were not readable |
| Q2 | What auth does the running code use? | The baseline has to match the servers | Gmail is always keyless domain-wide delegation. Drive is keyless, and domain-wide delegation is optional: the preferred path in the parity plan is folder share with no subject. The reader path forbids delegation. | answered |
| Q3 | Can a script maintain delegation scopes? | `--apply` must not invent a write API | No public API lists the current clients. The console is the published editor. A paste of that screen is the check input. `--apply` does not authorize a client. | answered |
| Q4 | Where can the manifest live without a client secret and without tenant identifiers in git? | ADR-005, and accepted M365-D11 | Fleet `spokes/<slug>/google-workspace.yaml` holds baseline version, capability flags, and the secret name. The identifiers are one JSON secret `int--workspace-grant--<slug>--CONFIG`. Axle holds the schemas, the script draft, the fleet-shaped examples, and the runbook. | answered; G-D5 accepted 2026-10-22 |
| Q5 | Can Pulse perform the grant? | A hub-side grant would need delegation in the customer tenant | No. The customer's Workspace super admin runs the script. Pulse already downloads the Teams zip without holding the customer's admin session. | answered |
| Q6 | Which ids are recorded? | The fleet examples must not invent them, and must not copy them into git | Section 2 names what axle already records and what it does not. Those recorded values are the out-of-band copy source for the grant JSON. The fleet examples in this repo hold the baseline, the flags, and the secret name. Unrecorded fields stay `TODO` inside the secret, and Brightwire's unconfirmed Gmail-read and Calendar flags stay in that secret's `unknowns`, because `agent-packs` was not readable. This plan does not write the secret. | answered |

### 3.2 What was read

- `docs/adr/ADR-013-microsoft-spoke-entra-baseline.md` and `docs/plan/microsoft-365-entra-baseline-plan.md` — the shape this plan mirrors, including accepted M365-D11 (`int--workspace-grant--<slug>--CONFIG`).
- `docs/adr/ADR-005-repo-layout-and-gitops.md`, `docs/adr/ADR-012-generic-canary-tenant.md` — fleet holds spoke desired state; Tenant A's Microsoft move.
- `docs/prd/axle-platform-prd.md` §15 — the Google sentence.
- `services/mcp/gdrive/README.md`, `services/mcp/gdrive/src/policy.ts`, `services/mcp/gmail/README.md`, `services/mcp/gmail/src/policy.ts` — scopes and auth.
- `docs/runbooks/spoke-documents.md`, `docs/runbooks/workspace-enrollment.md`, `tools/workspace/README.md`, `tools/workspace/google_documents.py` — the reader versus the writer.
- `docs/status/2026-09-26-google-workspace.md`, `docs/status/2026-09-27-rag-platform.md`, `docs/status/2026-10-01-rag-platform.md`, `docs/plan/google-workspace-parity-plan.md`, `docs/plan/workspace-agent-capabilities-plan.md`, `docs/plan/email-channel-gmail-plan.md`.
- `services/pulse/lib/integrations/credential-catalog.ts`, `services/pulse/components/integrations-panel.tsx`.
- `terraform/gcp/envs/example-cloud/terraform.example.tfvars` (`delegation_accounts`).
- Google Workspace help for domain-wide delegation, the credentials guide, the GAM7 authorization page, and the Reports API limitation. Retrieved 2026-10-22.
- The request for this plan — Casey's ask for the Google counterpart of the Microsoft baseline, the 2026-10-16 read/write rule for a spoke's own file storage, and the note that Brightwire `main` later gained Gmail read and Calendar.

### 3.3 Findings that change the plan

- Two live Drive enrollments already differ: Brightwire's `gdrive-<slug>@` account, and Tenant F's read-only shared-drive reader (section 4.5). The reader command stays on the reader account (section 4.1).
- Delegation cannot be applied by the script. `--apply` is limited to Drive membership, and it refuses that too while the pasted scope list is missing or dirty (section 4.3).
- `gmail.compose` is the draft scope the server already uses, and Google lets that scope send. The baseline keeps the scope and does not add `gmail.send` (section 4.1).
- Tenant A is not in the first `--check` pair (section 4.5).

### 3.4 Exit

plan_ok for a docs PR. Casey accepted G-D1 through G-D9 on 2026-10-22. No tenant was contacted and no secret was created. Fleet and agent-packs were not readable, so unrecorded fields stay `TODO` or `unknowns` inside the grant record rather than in git.

## 4. Target design

```mermaid
flowchart TD
  fleet["fleet file: baseline, flags, secret name"]
  secret["int--workspace-grant--slug--CONFIG"]
  pulse["Pulse Admin Integrations Google Workspace"]
  zip["zip: script, merged manifest.json, runbook"]
  admin["Workspace super admin of that tenant"]
  paste["paste of the delegation screen"]
  check["--check counts; report stays local"]
  classify["baseline edit or exception on the grant record"]
  apply["--apply fills a missing Drive role"]
  fleet --> pulse
  secret --> pulse
  pulse --> zip
  zip --> admin
  admin --> paste
  paste --> check
  check --> classify
  classify --> apply
```

### 4.1 Baseline

[ADR-014](../adr/ADR-014-google-workspace-spoke-baseline.md) records the decision. In short:

1. Drive account `gdrive-<slug>@` and Gmail account `gmail-<slug>@`. Keyless. The server account may sign only that one account.
2. Drive access is `writer` on each enrolled Shared Drive or folder. The account's own token uses `https://www.googleapis.com/auth/drive`. That URL is not a domain-wide delegation scope.
3. Gmail delegation authorizes `gmail.compose` when `capabilities.gmailCompose` is true, `gmail.readonly` when `capabilities.gmailRead` is true, and `calendar.readonly` when `capabilities.calendarRead` is true.
4. `gmail.send`, `gmail.modify`, `https://mail.google.com/`, `https://www.googleapis.com/auth/calendar`, `https://www.googleapis.com/auth/calendar.events`, `admin.directory.*`, and a domain-wide Drive scope need a `dwd-scope` exception with a card. `fileOrganizer` and `organizer` need a `drive-role` exception. A `DWD_SUBJECT` on the document token needs a `drive-delegation` exception.
5. The agent user is licensed, not suspended, not an administrator, and has no recovery email or phone. The script does not create or suspend the user.
6. The customer super admin runs the script. Pulse shows the baseline, the flags, the secret name, and the scope strings, and downloads a merged manifest. Neither Pulse nor the Control API calls Google to grant. The Control API reads the grant secret only for that download. The page does not render identifiers.
7. `--check` is read-only. `--apply` only fills a missing Drive grant, and it refuses to do even that while delegation is unconfirmed or an unexpected scope is present.
8. Brightwire and Tenant F are checked first. This plan does not replace either existing account. `google_documents.py` stays on the reader.

Meet transcript scopes stay off the baseline. They are delegation on the Drive client (`meetings.space.readonly` and `drive.meet.readonly` in `docs/runbooks/spoke-documents.md` §2c) and need an exception. The email-channel outline's `gmail.send` and `gmail.modify` are that channel's exception when a spoke turns the channel on.

### 4.2 Fleet manifest and grant secret

Three contracts, each JSON Schema 2020-12 with `additionalProperties: false`.

| File | Instance | Holds |
|---|---|---|
| `docs/templates/google-workspace/manifest.schema.json` | `your-org-fleet` `spokes/<slug>/google-workspace.yaml` | `version` 1, `spoke`, `baseline` 1, `secret` name, boolean `capabilities` |
| `docs/templates/google-workspace/grant.schema.json` | JSON value of `int--workspace-grant--<slug>--CONFIG` | `domain`, `customerId`, `mailbox`, `drive`, `gmail`, `driveTargets[]`, `mailboxes[]`, `exceptions[]`, `unknowns[]` |
| `docs/templates/google-workspace/merged.schema.json` | `manifest.json` inside the zip | The overlay, plus `secretVersion` |

Axle does not gain a copy of a tenant file. The fleet examples under `docs/templates/google-workspace/examples/` are that shape for `brightwire` and `tenant-f`. The placeholder below uses `example-spoke`. A real spoke file uses that spoke's slug in `spoke` and in the secret name, and nothing else.

```yaml
version: 1
spoke: example-spoke
baseline: 1
secret: int--workspace-grant--example-spoke--CONFIG
capabilities:
  driveWrite: true
  gmailCompose: false
  gmailRead: false
  calendarRead: false
```

`capabilities` is booleans only. A string there would be a place to hide a domain or a client id, so unknown keys are rejected. `baseline: 1` means the ADR-014 rule: two keyless accounts, `writer` on each enrolled target, Gmail delegation only for the scopes the flags turn on.

The grant JSON, not this file, holds:

| Field | Rule |
|---|---|
| `domain` | Primary Workspace domain, or `TODO` |
| `customerId` | Customer id (`C` plus the id from Admin console → Account → Account settings), or `TODO` |
| `mailbox` | `{address}` of the agent user, or `null` when Gmail and Calendar are off |
| `drive.serviceAccountEmail` | `gdrive-<slug>@<project>.iam.gserviceaccount.com`, or `TODO` |
| `drive.oauthClientId` | Numeric client id shown in the console, or `TODO` |
| `drive.delegation` | `none`, or `subject` with `drive.subject` and a `drive-delegation` exception |
| `gmail.*` | The Gmail account, its client id, and `delegatedSubject`. All three `null` when Gmail and Calendar are off |
| `driveTargets[]` | `name`, `kind` `shared-drive` or `folder`, `id`, `role` `reader`, `commenter`, or `writer`. A role other than `writer` needs a `drive-role` exception |
| `mailboxes[]` | Allowlist. Includes `delegatedSubject` when mail is on |
| `exceptions[]` | `id`, `card`, `kind` (`dwd-scope`, `drive-role`, `drive-delegation`), `reason`, plus the fields that kind needs. `--check` treats them as silence. `--apply` does not use them to add a scope |
| `unknowns[]` | Dotted names a human has not confirmed. `--check` and `--apply` refuse a non-empty list |

`TODO` is a real value of the grant record. `--validate` on a merged manifest accepts it and prints the paths. `--check` and `--apply` exit 2 while any `TODO` or any `unknowns` entry remains, before any Google call. `--check` on the fleet file alone exits 2 and does not call Google or Secret Manager.

Brightwire's fleet example sets `gmailCompose: true` because draft tools exist on `mcp-gmail`. `gmailRead` and `calendarRead` stay false in the fleet file. That false is not a claim that the tools are off: the grant record lists `capabilities.gmailRead` and `capabilities.calendarRead` in `unknowns` until `agent-packs` is read, and that list blocks `--check`. Tenant F's fleet example leaves Gmail and Calendar false because the last axle evidence says Gmail was not configured. Drive ids for both spokes are `TODO` in the secret, not in the example. The writer role is the baseline; Tenant F's live grant is the reader, which `--check` will classify.

#### Secret name

The name is the `int--<server>--<slug>--<KEY>` family. Server segment `workspace-grant`, key `CONFIG`. One JSON value per spoke. `workspace-grant` is not an MCP server. `mcp-gdrive@` and `mcp-gmail@` already read `int--gdrive--` and `int--gmail--`. A key on either prefix would be readable by that server. The grant record is not a runtime credential. Runtime keys stay on those prefixes.

The container, when a later change creates it, follows the same labels as the Microsoft grant record: `axle-prefix=int`, `axle-tenant=<slug>`, `axle-module=workspace-grant`. This change does not add the name to `secret_names` and does not write a version.

Copy source, by name only, when an enabled version or an Admin console screen exists. Do not print the value. Do not copy a key or a client secret.

| Source | Grant JSON field |
|---|---|
| Admin console → Account → Account settings | `customerId`, `domain` |
| `int--gdrive--<slug>--DWD_GSA_EMAIL` | `drive.serviceAccountEmail` |
| `int--gmail--<slug>--DWD_GSA_EMAIL` | `gmail.serviceAccountEmail` |
| The service account's numeric OAuth client id | `drive.oauthClientId`, `gmail.oauthClientId` |
| `int--gdrive--<slug>--FOLDER_ALLOWLIST` | `driveTargets[]`, when the entries are Drive ids |
| `int--gmail--<slug>--MAILBOXES` | `mailboxes[]` and `gmail.delegatedSubject` |

#### Who can read it

| Layer | Rule |
|---|---|
| GCP IAM | A new `roles/secretmanager.secretAccessor` for `control-api@`, condition `resource.name` starts with `int--workspace-grant--`. Not the whole `int--` prefix. |
| Application allowlist | Extend the Control API payload allowlist with `int--workspace-grant--<slug>--CONFIG` only. The handler builds the name from the route slug. |
| Route | `GET /api/tenants/:slug/google-workspace/grant-pack`. Read the secret only when the principal is a human `hub-admin` with binding `hub`, or `kind: tenant` with `principal.slug === slug`. Refuse a hub service token, a hub-agent token, a runner, and any other slug before the read. |
| Pulse | Download stays `pulse-admin`. Pulse calls with the spoke token and sends `x-axle-on-behalf-of` so the audit names the person. That header does not authorize the read. The meta route does not read the secret. |
| Everyone else | `mcp-gdrive@`, `mcp-gmail@`, External Secrets, and spoke namespaces do not mount this secret. |

This plan does not create that binding.

### 4.3 Script

Draft: `docs/templates/google-workspace/check_google_workspace.py`. Procedure: [the runbook](../runbooks/google-workspace-spoke-baseline.md). The draft is not wired to CI and this PR does not execute it against Google. The implementation card moves it to `tools/google-workspace/` and keeps the tests.

The administrator needs Python 3 and PyYAML (`python3 -m pip install --user -r requirements.txt`). macOS uses the system `python3` or `brew install python`. The script does not call gcloud, Secret Manager, or GAM.

```bash
python3 check_google_workspace.py --validate --manifest ./google-workspace.yaml
python3 check_google_workspace.py --login --client ./admin-client.json
python3 check_google_workspace.py --manifest ./manifest.json --delegation ./delegation.txt --check --report ./check.json
python3 check_google_workspace.py --manifest ./manifest.json --delegation ./delegation.txt --apply --report ./apply.json
```

`--validate` on the fleet YAML prints the spoke, the baseline, and the secret name. `--check` and `--apply` read `manifest.json`, the merged file. The success stream prints the spoke, the secret name, the secret version, and status counts. `--report` writes the full JSON outside the git checkout. That file contains identifiers and is not committed or pasted into a log.

Exactly one of `--validate`, `--check`, `--apply`, and `--login`. `--login` uses a Desktop OAuth client the super admin creates in a Cloud project they control. The client JSON stays on that machine, outside this repo, and is not the spoke service account. The token file defaults to `~/.config/axle/google-workspace-admin-token.json` and the script refuses a path inside the git checkout. The token is an access token of about an hour. The script does not store a refresh token.

The sign-in scopes, consented on that Desktop client and never on the spoke accounts, are the four `ADMIN_SCOPES` in the script: directory customer read, directory user read, licensing, and Drive. Licensing is a manage-capable scope because Google does not publish a read-only one. The script only GETs license assignments. A unit test reads the source and rejects a DELETE call, a user insert, and a delegation URL.

`--delegation` is a text file the admin writes by opening each client id on the Domain-wide delegation page and copying View details:

```text
client <drive oauthClientId>
absent

client <gmail oauthClientId>
https://www.googleapis.com/auth/gmail.compose
```

`absent` means that client id is not on the page. That is the expected reading for the Drive client. A scope on the Drive client is drift, including `https://www.googleapis.com/auth/drive`.

Before any Drive write the script checks the merged manifest (including a ban on secret-like field names and a refusal of the fleet file alone), checks `GET /customers/my_customer` against `customerId` and `domain`, checks the agent user when mail is on, and compares the paste. Exit 0 is a clean report. Exit 1 is drift or a failed read. Exit 2 is a bad manifest, a fleet file passed to `--check`, a `TODO`, or an `--apply` that refused to start.

`--apply` mutates only when the customer matches, the paste is clean, the agent user is in sync and licensed when mail is on, and every Drive read succeeded. It POSTs the manifest role when the service account has no permission on that target (`sendNotificationEmail=false`). It PATCHes `reader` or `commenter` to `writer` when the manifest says `writer`. It leaves `fileOrganizer`, `organizer`, and any other unexpected role untouched. It does not DELETE. A second run with nothing missing changes nothing.

A permission id used in PATCH is restricted to a short safe alphabet. Google error text kept in the report is the API `status` or `reason` when the body has one, never a bearer token, and never a document body.

### 4.4 Pulse page spec

**Where.** Admin → Integrations, a **Google Workspace** section on the existing Integrations panel (`services/pulse/components/integrations-panel.tsx`), beside the Microsoft 365 section from ADR-013 and the Microsoft Teams tile. Same `integrations` flag. Same `pulse-admin` gate for the download. A viewer sees the baseline, the flags, the secret name, and the scope strings, and does not see a download button.

**What it shows.** From `GET /api/tenants/:slug/google-workspace/grant-pack?meta=1`, which does not read the secret:

- baseline version, capability flags, and the secret name `int--workspace-grant--<slug>--CONFIG`
- the fleet commit sha
- four scope groups, each string with a copy control

The page does not render the domain, customer id, service-account emails, client ids, Drive targets, mailbox allowlist, or exceptions.

| Group | Copied string | Where it is consented |
|---|---|---|
| Drive service-account token | `https://www.googleapis.com/auth/drive` | The Drive account's own JWT. Not the Domain-wide delegation page |
| Gmail delegation | the scopes `capabilities` turn on, one URL per line | Domain-wide delegation, on the Gmail client id from the grant record. The page does not show that id |
| Administrator script | `https://www.googleapis.com/auth/admin.directory.customer.readonly` | The Desktop OAuth client used for `--login` |
| Administrator script | `https://www.googleapis.com/auth/admin.directory.user.readonly` | same sign-in |
| Administrator script | `https://www.googleapis.com/auth/apps.licensing` | same sign-in. The script only reads assignments |
| Administrator script | `https://www.googleapis.com/auth/drive` | same sign-in, so the admin can manage membership on drives they already manage |

The page states that the Drive service-account token scope is not typed into Domain-wide delegation. It states that the administrator scopes are not added to either spoke account. It states that a Workspace super admin of the customer runs the script, and that Pulse cannot grant these permissions.

**Download.** `GET /api/tenants/:slug/google-workspace/grant-pack` returns a zip, built on request the way `teamspackage.js` builds the Teams zip: the script, `requirements.txt`, and runbook baked into the Control API image, and `manifest.json` rendered at request time by overlaying the fleet file with one read of `int--workspace-grant--<slug>--CONFIG`. The response reports the fleet commit sha. The zip entries are `check_google_workspace.py`, `requirements.txt`, `manifest.json`, and `RUNBOOK.md`. The filename is `<slug>-google-workspace-grant.zip`. No Google call is made. Audit event `googleworkspace.grantpack.built` records actor, slug, fleet sha, secret name, secret version, and zip sha256. The request log stays method, path, status, and timing. It does not record the secret payload.

Missing fleet file: the meta route returns configured `false`, and the section says Google Workspace has not been set up for this workspace. The copy matches the Teams tile's not-configured voice. The meta route does not read the secret, so it does not say whether the grant record still has `TODO` or `unknowns`. The zip contains the merged manifest. `--check` on that file exits 2 while either remains, and the administrator keeps the report on that machine. The request log does not include the file.

**Install text on the section.**

1. Download this zip and unzip it.
2. Install Python 3. Sign in as a Workspace super admin of this Google Workspace customer. Create a Desktop OAuth client and run `--login` with the runbook.
3. Copy each client id's scopes from Domain-wide delegation into `delegation.txt`. Run `--check` and keep the report.
4. Run `--apply` only after that report has been reviewed. Then run `--check` again. Adding a missing delegation scope is a console edit the runbook describes. The script does not do it.

**Out of scope for the page.** Calling Google. Writing a secret. Changing `FOLDER_ALLOWLIST` or `MAILBOXES`. Showing or accepting a key (the credential form already covers that, write-only). Uploading a delegation client. Reading live grants into the tile (that would need the customer's admin token on a hub identity).

```text
Pulse > Admin > Integrations

  Google Workspace
    Baseline 1
    Drive write on
    Gmail draft on
    Gmail read off
    Calendar read off
    Secret int--workspace-grant--<slug>--CONFIG
    From fleet commit abc1234

    Drive service-account token   https://www.googleapis.com/auth/drive          [Copy]
    Gmail delegation              https://www.googleapis.com/auth/gmail.compose  [Copy]
    Administrator script          admin.directory.customer.readonly              [Copy]
                                  admin.directory.user.readonly                  [Copy]
                                  apps.licensing                                 [Copy]
                                  https://www.googleapis.com/auth/drive          [Copy]

    A Workspace super admin runs the script in your Google Workspace
    customer. Pulse cannot grant these permissions.
    The Drive token scope is not a domain-wide delegation scope.
    The administrator scopes are for the sign-in that runs the script,
    not for the spoke service accounts.
    The download contains the tenant identifiers. This page does not.

    [Download grant pack]

    1. Unzip and install Python 3. Do not print the manifest.
    2. Paste the delegation screen and run --check. Keep the report on this machine.
    3. Run --apply only after the report is reviewed.
```

### 4.5 Rollout

1. Casey accepted G-D1 through G-D9 on 2026-10-22 (section 8). ADR-014 is Accepted. Accepting the decisions does not create the secret and does not commit a fleet file.
2. Fleet PR: `spokes/example/google-workspace.yaml` and `spokes/tenant-f/google-workspace.yaml` in the shape in 4.2. The diff has the baseline, the flags, and the secret name. It has no identifiers. No `--apply`.
3. A separate reviewed write adds the secret version for each spoke, from the source names in 4.2, without printing the value. Brightwire's `unknowns` lists the unconfirmed Gmail-read and Calendar flags until `agent-packs` is read. The container is not created by this docs change.
4. A Brightwire super admin runs `--check` from the zip, or from a hub-admin local merge if the route is not up yet. The report stays on that machine. The card records exit code, status counts, secret name, and secret version. Expected classification work: whether the Drive client is absent from the delegation page, whether the Gmail client's scopes match the flags, and whether the Drive account's role on the recorded target is `writer`.
5. A Tenant F super admin runs `--check` the same way. The live reader grant against a manifest role of `writer` is either an edit to this baseline or a `drive-role` exception on the grant record with the card id. The reader account is not replaced in that step.
6. `--apply` per tenant, only for `would-create` and `would-patch`, only after the delegation paste is clean and the classification is recorded, then `--check` again to exit 0.
7. Pulse grant-pack route and the Google Workspace section, canary first (ADR-012), then the spokes that have a fleet file and a secret version. The page is done when a pulse-admin download unzips to the script, that spoke's merged manifest, and the runbook, the section shows the scope strings above, and the section JSON has no identifier field.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | ADR-014, schema, script draft, examples, runbook, Pulse page spec | hub admin seat | none | This PR. Docs only. No tenant call | none: docs | 4 h |
| 2 | Casey accepts G-D1 to G-D9 | Casey | 1 | Done 2026-10-22, Hub Mattermost, as recommended. G-D5 recorded as the M365-D11 split. ADR-014 status set to Accepted. No secret created | none: decision | 0.5 h |
| 3 | Fleet manifests for `brightwire` and `tenant-f` | engineering; Casey reviews | 2 | Two YAML files match `manifest.schema.json`. Diff contains baseline, flags, and the secret name. No identifier. The secret version is not part of the fleet PR | none: fleet config, no runtime change | 2 h |
| 4 | `--check` Brightwire | that tenant's Workspace super admin | 3 and the grant-record version | Exit code and status counts on the card. The report file stays on the admin machine. No `--apply` | human: Brightwire super admin runs `--check` | 1 h |
| 5 | `--check` Tenant F | that tenant's Workspace super admin | 3 and the grant-record version | Exit code and status counts on the card. Reader-versus-writer classified as a baseline edit or an exception on the grant record | human: Tenant F super admin runs `--check` | 1 h |
| 6 | Classify drift and, where the report says so, `--apply`, then `--check` to exit 0 | the same administrators, after the classification is recorded | 4, 5 | Second `--check` exits 0. Local reports kept off git and off Axle logs. Neither spoke account gains a domain-wide Drive scope from this work | human: the administrator reruns `--check` | 2 h |
| 7 | Control API grant-pack route, Pulse section, audit, tests | engineering | 2 | Meta does not read the secret. The zip route matches section 4.4. Tests cover a missing fleet file, a fleet file that contains an identifier rejected, a log line that has no payload, and a zip with the four entries. Canary download checked | canary, pulse-admin downloads the pack and the section shows the scope strings and the secret name | 6 h |
| 8 | Leave the document reader on `reader` | none in this plan | 1 | `google_documents.py` still refuses delegation. Runbook points operators at ADR-014 | none: no code change required | 0 |

## 6. Verification and acceptance

A reviewer of this PR opens:

- [ADR-014](../adr/ADR-014-google-workspace-spoke-baseline.md)
- this plan, sections 4.2 through 4.5
- `docs/templates/google-workspace/manifest.schema.json`, `grant.schema.json`, `merged.schema.json`, `check_google_workspace.py`, and `examples/`
- [the runbook](../runbooks/google-workspace-spoke-baseline.md)

Acceptance for this PR: those files agree with each other, the three schemas parse, both fleet examples pass `--validate` and `manifest.schema.json`, the unit tests pass, and the diff contains no client secret, no service-account key, and no Google call. The fleet examples and the Pulse mock hold the baseline, the flags, and the secret name. Casey accepted G-D1 through G-D9 on 2026-10-22. Acceptance for the program is still unit 6 (second `--check` exits 0 on each of the two spokes) and unit 7 (the Pulse download). That acceptance creates no secret and applies no grant.

```bash
python3 -c "import json; [json.load(open(p)) for p in ['docs/templates/google-workspace/manifest.schema.json','docs/templates/google-workspace/grant.schema.json','docs/templates/google-workspace/merged.schema.json']]"
python3 -m pip install --user -r docs/templates/google-workspace/requirements.txt 'jsonschema>=4,<5'
python3 -m unittest discover -s docs/templates/google-workspace -p 'test_*.py' -v
```

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | This PR is documentation. Unit 7, the Pulse grant-pack and section, is one Control API read plus one Pulse section, on the order of a Teams-package card: 40 USD LLM and about 6 engineering hours. Units 3–6 are about 7 human hours, mostly the two customer super admins and the `TODO` collection | `docs/plan/pulse-teams-package-plan.md` card sizes; section 5; ADR-013 plan §7 | 1.5 × the 40 USD |
| Run cost | 0 USD/month. A download is one fleet-file read, one secret read, and a small zip. Google calls are the customer super admin's interactive sign-in, not an Axle workload | Teams package plan §6 | |
| Cost avoided | The next Google spoke avoids a hand enrollment whose Drive role or Gmail scopes differ from the last one | the Brightwire / Tenant F split in section 2 | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| The delegation paste is stale or partial | medium / `--check` exits 0 while the console has another scope | The runbook says to paste View details for every client id in the grant record, and to look for client ids that are not in that record. The script only compares the ids it was given. A client id missing from the record is a new secret version, found by that look |
| `--apply` runs against the wrong customer | low / a membership in the wrong Workspace | The script stops unless `customers.get` matches `customerId` and `domain`. The admin token is not written into the repo |
| Someone types the Drive token scope into Domain-wide delegation because the page listed it | medium / domain-wide Drive on the spoke account | The page, the runbook, and the report label that URL as the service-account token. A paste that contains it on the Drive client is `unexpected`, and `--apply` refuses |
| Tenant F's reader grant is what the crawl needs, and raising it to `writer` is wrong for that account | medium / the reader stops being a reader, or a second account is skipped | Unit 5 classifies the diff. The recommendation is a writer account for the agents and the existing reader left in place. `--apply` on the reader account is not the recommendation |
| An administrator authorizes `gmail.compose` and treats that as permission to send | medium / a later change adds a send call under a scope that already allows it | The server test `services/mcp/gmail/src/test/draft-only.test.ts` fails a send call. `gmail.send` stays an exception. The report lists `gmail.compose` as the draft scope |
| Brightwire's live Drive mode is delegation with a subject, and the manifest says `none` | medium / the first `--check` shows scopes on the Drive client | That is the classification in unit 4. Either the scopes come off in a reviewed console edit, or a `drive-delegation` exception records why they stay. `--apply` does not remove them |
| Google's licensing scope can assign licenses | low / a later edit of the script assigns a SKU | This draft only GETs `licenseAssignments`. The unit test locks the absence of a user write and a DELETE. Assigning a license is not a mode of this script |

Decisions, accepted by Casey on 2026-10-22 from Hub Mattermost, each as recommended. G-D5 is recorded in the form accepted M365-D11 already requires:

| # | Decision | Accepted option |
|---|---|---|
| G-D1 | Auth model | Accepted. Two keyless service accounts. Drive is membership with `delegation: none`. Gmail and Calendar are domain-wide delegation on the Gmail account only. Not per-user OAuth. Not one shared account |
| G-D2 | Drive grant | Accepted. `writer` on each enrolled Shared Drive or folder. The account's own token uses `https://www.googleapis.com/auth/drive`, and that scope is not a delegation grant. Domain-wide Drive, `fileOrganizer`, and `organizer` need a card |
| G-D3 | Mail and calendar scopes | Accepted. `gmail.compose` when the spoke drafts. `gmail.readonly` and `calendar.readonly` only when the capability flag is true. `gmail.send`, `gmail.modify`, `https://mail.google.com/`, calendar write, and `admin.directory.*` need a card. Meet scopes need a card |
| G-D4 | Agent mailbox | Accepted. A dedicated licensed user. Do not suspend. Google has no "block sign-in, keep delegation" switch. Recovery email and phone empty. The user is not an administrator. The password is not held by a person |
| G-D5 | Manifest | Accepted. Fleet `spokes/<slug>/google-workspace.yaml` holds baseline version, boolean capabilities, and `int--workspace-grant--<slug>--CONFIG`. Identifiers, exceptions, `TODO`, and `unknowns` are that secret's JSON value. The value is not committed |
| G-D6 | Script | Accepted. Python 3 on the admin's Mac. `--check` then `--apply`. The script reads the merged manifest and does not call Secret Manager. `--apply` creates a missing Drive permission at the manifest role and raises `reader` or `commenter` to `writer`. It does not delete, downgrade, or authorize delegation. Delegation is a pasted console list because there is no public API. The success stream is counts. The `--report` file is not committed |
| G-D7 | Pulse | Accepted. Show the baseline, the capability flags, the secret name, and the scope strings. Download the pack. Do not grant. Do not render identifiers. The Control API fills the merged manifest at download time |
| G-D8 | First tenants | Accepted. `--check` Brightwire and Tenant F before `--apply` and before any other tenant. Differences become baseline edits or exceptions. Tenant A is not in this pair |
| G-D9 | Existing accounts | Accepted. Do not replace Brightwire's Drive service account. Do not replace Tenant F's reader. Do not point `google_documents.py` at the writer account |

Still open: the `TODO` fields inside each grant record, collected by the secret write after unit 3, not guessed here. Whether Brightwire `main` has Gmail read and Calendar stays in that secret's `unknowns` until `agent-packs` is read.

## 9. Sources

- `brightwire-ai/axle:services/mcp/gdrive/README.md` — Drive auth modes, the default `drive` scope, Trash versus purge, Meet's separate scopes.
- `brightwire-ai/axle:services/mcp/gdrive/src/policy.ts` — `ALLOWED_SCOPES` and `DEFAULT_SCOPE`.
- `brightwire-ai/axle:services/mcp/gmail/README.md` — keyless delegation, mailbox allowlist, separate read, draft, and calendar tokens.
- `brightwire-ai/axle:services/mcp/gmail/src/policy.ts` — `gmail.readonly`, `gmail.compose`, `calendar.readonly`.
- `brightwire-ai/axle:services/mcp/gmail/src/test/draft-only.test.ts` — no send call.
- brightwire-ai/axle#797 — draft tools merged 2026-10-08.
- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` §15 — minimum delegation, exclusion list.
- `brightwire-ai/axle:docs/adr/ADR-013-microsoft-spoke-entra-baseline.md` — the Microsoft counterpart this plan mirrors.
- `brightwire-ai/axle:docs/runbooks/workspace-enrollment.md` — Tenant F is the Google pilot; the reader has no domain-wide Drive.
- `brightwire-ai/axle:docs/runbooks/spoke-documents.md` — `gdrive-<slug>@`, `gmail-<slug>@`, folder share versus `DWD_SUBJECT`.
- `brightwire-ai/axle:tools/workspace/google_documents.py` — reader membership, refuses delegation.
- `brightwire-ai/axle:docs/status/2026-10-01-rag-platform.md` — Brightwire Drive listing; Tenant F one document; Tenant A Drive off.
- `brightwire-ai/axle:docs/status/2026-09-27-rag-platform.md` — `gdrive-brightwire@example-project-b.iam.gserviceaccount.com`.
- `brightwire-ai/axle:docs/status/2026-09-26-google-workspace.md` — Brightwire Gmail secrets exist; Tenant F and tenant-e not configured.
- `brightwire-ai/axle:docs/plan/email-channel-gmail-plan.md` — `agent@brightwire.ai`.
- `brightwire-ai/axle:docs/plan/workspace-agent-capabilities-plan.md` — Tenant F reader crawl; Gmail not configured on 2026-09-28.
- `brightwire-ai/axle:docs/adr/ADR-012-generic-canary-tenant.md` — Tenant A's Microsoft tenant moved to Azure.
- `brightwire-ai/axle:terraform/gcp/envs/example-cloud/terraform.example.tfvars` — example `delegation_accounts`.
- `brightwire-ai/axle:services/pulse/lib/integrations/credential-catalog.ts` — Google Workspace group is `gmail` and `gdrive`.
- `brightwire-ai/axle:services/pulse/components/integrations-panel.tsx` — Teams download tile.
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` §3 — spoke file layout.
- The request for this plan, 2026-10-22 — the Google counterpart of a pull request, the 2026-10-16 own-storage read/write rule, and the Brightwire `main` Gmail read and Calendar note. `your-org-fleet` and `agent-packs` returned 404 to this session's GitHub credential. Later the same day, Hub Mattermost: G-D1 through G-D9 accepted as recommended, with G-D5 aligned to accepted M365-D11.
- Google: [domain-wide delegation](https://knowledge.workspace.google.com/admin/apps/control-api-access-with-domain-wide-delegation), [create credentials](https://developers.google.com/workspace/guides/create-credentials), [Drive sharing](https://developers.google.com/workspace/drive/api/guides/manage-sharing), [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes).
- GAM7 authorization, including the broad default service-account scopes: [Authorization](https://github.com/GAM-team/GAM/wiki/Authorization).

## Implementation status

- 2026-10-22 — plan drafted (P0 research in section 3). Docs and specs only. No tenant was checked or changed.
- 2026-10-22 — Casey accepted G-D1 through G-D9 as recommended (Hub Mattermost). G-D5 recorded as the fleet file of baseline, flags, and `int--workspace-grant--<slug>--CONFIG`, with identifiers in that secret. ADR-014 status set to Accepted. No secret created, no Terraform or IAM change, no tenant call.
