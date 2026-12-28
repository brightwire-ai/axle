# Microsoft 365 Entra baseline: implementation plan

| Field | Value |
|---|---|
| Status | M365-D1 through M365-D11 accepted 2026-10-22 by Casey, each as recommended. M365-D7 through M365-D11 (Hub Mattermost, the same day) move tenant identifiers into Secret Manager. Nothing applied. No secret created |
| Author | Hub admin seat, for Casey |
| Reviewer(s) | reviewer persona (routine `docs/**`); Casey accepted M365-D1 through M365-D11 on 2026-10-22 |
| PRD | none: ADR-013 is the decision. Related: `docs/prd/pulse-integrations-page.md`, `docs/prd/axle-platform-prd.md` §15 |
| Date | 2026-10-22 |
| Cost estimate | dev: this PR is docs. Later Pulse grant-pack ~40 USD, cap 60. run: 0 (section 7) |

## 1. Summary

Spokes that save files to SharePoint get one Entra baseline: one application per customer tenant, application permission `Sites.Selected` only, and a `write` grant on each enrolled site. Tenant-wide, mail, and delete-class scopes stay off that application unless an approved card is named in the grant record. The fleet manifest lives next to the spoke's other config and holds the baseline version, capability flags, and the secret name `int--m365-grant--<slug>--CONFIG`. The tenant id, application id, SharePoint host, and site list are the JSON value of that secret. An idempotent PowerShell script in axle reads a merged manifest: `-Check` reports drift, `-Apply` grants a missing site role. The script does not call Secret Manager. Pulse Admin → Integrations → Microsoft 365 shows the baseline, the flags, the secret name, and the exact scope strings, and downloads the script, a manifest the Control API has already filled, and the runbook. Pulse does not perform the grant and does not render the identifiers. The first use is `-Check` on Tenant C and Tenant D. Casey accepted M365-D1 through M365-D11 on 2026-10-22, each as recommended. This change applies nothing to a tenant and creates no secret.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| SharePoint runtime | One Entra app per tenant, selected by the spoke slug. Credentials `int--sharepoint--<slug>--{TENANT_ID,CLIENT_ID,CLIENT_SECRET,FEDERATED_GSA_EMAIL,SITE_ALLOWLIST,ANONYMOUS_LINKS_ENABLED}`. `SITE_ALLOWLIST` entries are site ids or `hostname:/sites/path`. Workbook writes need `Files.ReadWrite.All`, `Sites.ReadWrite.All`, or a `Sites.Selected` write grant on the site. File writes also need `SHAREPOINT_WRITES_ENABLED=true`. | `brightwire-ai/axle:services/mcp/sharepoint/README.md`; `services/pulse/lib/integrations/credential-catalog.ts` |
| Platform rule | One Entra application per capability bundle (mail read, mail send, SharePoint with `Sites.Selected`, Teams), customer admin consent, consent visible to the spoke admin. The site role is not specified. | `brightwire-ai/axle:docs/prd/axle-platform-prd.md` §15 |
| Document reader | `microsoft_documents.py` creates a separate single-tenant app, consents `Sites.Selected`, and grants `read` on each root. It refuses a site permission whose roles are not exactly `read`. The Azure CLI token does app administration; site assignment uses a second token from stdin that has `Sites.FullControl.All`. | `brightwire-ai/axle:tools/workspace/microsoft_documents.py`; `tools/workspace/README.md`; `tools/workspace/tests/test_microsoft_documents.py` |
| Reader runbook | Consent `Sites.Selected` and assign `read`. Consent alone grants no site. Tenant C's existing Graph app is shared with Teams and has had broad mail, calendar, directory, site, and file grants; the runbook says not to reuse it as the reader and not to revoke it wholesale. The organization id is recorded in that runbook. This plan does not repeat it. | `brightwire-ai/axle:docs/runbooks/workspace-enrollment.md` |
| Tenant C write failure | The enrolled sites were granted `read`, so Excel and Word writes returned Graph HTTP 403 `EditModeAccessDenied` / `accessDenied`. On 2026-10-22 a Tenant C admin set those grants to `write` with `Connect-MgGraph -Scopes Sites.FullControl.All`, then GET the app's permission and PATCH `roles` to `write`. The Azure CLI Graph token could not list or patch those permissions. `brew install --cask powershell` no longer installs; the `powershell@preview` cask does. The application id, host, and site names are not restated here. | Casey, 2026-10-22, the request for the original plan. A pull request recorded the values; this amendment removes them from the plan |
| Tenant D | SharePoint is in use, with a Graph setup other than this read-only enrollment, and a separate open Word-save failure. This repo does not record that ticket's id or that tenant's application id. A live inventory cited in the RAG plan saw Secret Manager names under `int--sharepoint--tenant-d`. Key suffixes are the catalog names in section 4.6. This amendment did not read a version. | the same request; `docs/plan/rag-platform-plan.md` sources line; `docs/status/2026-10-01-rag-platform.md` |
| Pulse Integrations | Admin → Integrations is on. The Microsoft Teams tile downloads a zip built by `GET /api/tenants/:slug/teams/package` from the fleet file `spokes/<slug>/teams-app.yaml` plus a template. Download is `pulse-admin` only. "Use your own credentials" writes `int--<server>--<slug>--<KEY>` for outlook, sharepoint, and ms-teams. The form shows secret key names. It does not show Graph scope strings, and it does not download a grant script. | `services/pulse/components/integrations-panel.tsx`; `services/control-api/src/teamspackage.js`; `docs/plan/pulse-teams-package-plan.md`; `docs/prd/pulse-integrations-page.md` (F2, X3) |
| Graph site permissions | List and create allow delegated `Sites.FullControl.All`. Create also requires a SharePoint Administrator (or higher) who is a member of the site. The published PATCH reference allows only application `Sites.FullControl.All`. Roles used on a site permission include `read` and `write`. | [list](https://learn.microsoft.com/en-us/graph/api/site-list-permissions?view=graph-rest-1.0), [create](https://learn.microsoft.com/en-us/graph/api/site-post-permissions?view=graph-rest-1.0), [update](https://learn.microsoft.com/en-us/graph/api/site-update-permission?view=graph-rest-1.0) |
| PowerShell install | Homebrew formula: `brew install powershell` (`pwsh`, 7.6.7 on the formula page). Homebrew disabled the `powershell` cask on 2026-09-01. The `powershell@preview` cask still installs (`brew install --cask powershell@preview`). Microsoft's macOS page still shows the removed cask command; its alternate-install page says to use the formula, which is community-supported. | the 2026-10-22 request; [Homebrew formula](https://formulae.brew.sh/formula/powershell); [preview cask](https://formulae.brew.sh/cask/powershell@preview); [install on macOS](https://learn.microsoft.com/en-us/powershell/scripting/install/installing-powershell-on-macos); [alternate install](https://learn.microsoft.com/en-us/powershell/scripting/install/alternate-install-methods) |
| Where a tenant file lives | Fleet `spokes/<slug>/{values,modules,egress-allowlist,pulse-values}.yaml`. The Teams package added `spokes/<slug>/teams-app.yaml` in fleet and the template in axle. Core holds no tenant manifest. | `docs/operations/fleet-operations-guide.md` §3; `docs/adr/ADR-005-repo-layout-and-gitops.md`; `docs/plan/pulse-teams-package-plan.md` |

This PR did not call Graph, did not sign in to either tenant, and did not run `-Apply` or `-Check`.

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Which grant makes an Excel or Word save succeed under `Sites.Selected`? | The 403 has to map to a role the baseline can require | Workbook writes accept a `Sites.Selected` write grant on the site. The Tenant C grants were `read` and the saves returned 403; the administrator raised those grants to `write`. | answered |
| Q2 | Can the Azure CLI token maintain site permissions? | `microsoft_documents.py` already uses `az` for app administration | No. Site list, create, and update require `Sites.FullControl.All`. The CLI token does not have it. The reader tool therefore takes a second token on stdin. The 2026-10-22 session used Graph PowerShell for the same reason. | answered |
| Q3 | Does delegated PATCH work? | The published update reference says delegated PATCH is not supported | List and create document delegated `Sites.FullControl.All`. The eight Tenant C updates on 2026-10-22 were delegated PATCH from `Connect-MgGraph -Scopes Sites.FullControl.All` and succeeded. The script uses that session and stops if Graph refuses the PATCH. | answered |
| Q4 | Where can the manifest live without a client secret and without a tenant file in axle? | ADR-005, and Casey's follow-up that customer identifiers stay out of git | Fleet `spokes/<slug>/microsoft-365.yaml` holds baseline version, capability flags, and the secret name, same layer as `teams-app.yaml`. The identifiers are one JSON secret `int--m365-grant--<slug>--CONFIG`. Axle holds the schemas, the script draft, and the runbook. | answered; M365-D7 accepted 2026-10-22 |
| Q5 | Can Pulse perform the grant? | A hub-side grant would need `Sites.FullControl.All` in the customer tenant | No. The customer's Global Administrator or SharePoint Administrator consents and runs the script. Pulse already shows Integrations and already downloads a built zip without holding the Teams catalog session. The page follows that shape. | answered |
| Q6 | Are the eight Tenant C paths `/sites/<name>`? | `-Apply` must not guess a path | The request names the eight sites. It does not record the server-relative path. The manifest stores `path`. The first `-Check` confirms each path. A 404 corrects the manifest. The script does not create a site. | answered for the plan; path confirmation is unit 4 |

### 3.2 What was read

- `docs/adr/ADR-005-repo-layout-and-gitops.md`, `docs/adr/ADR-012-generic-canary-tenant.md` — layering, and the ADR voice this decision follows.
- `docs/prd/axle-platform-prd.md` §15 — one application per bundle.
- `docs/prd/pulse-integrations-page.md` — Integrations goals, F2 credential paste, X3 Teams zip amendment.
- `docs/plan/pulse-teams-package-plan.md`, `services/control-api/src/teamspackage.js`, `services/pulse/components/integrations-panel.tsx`, `services/pulse/lib/integrations/credential-catalog.ts` — the download pattern and the credential form.
- `services/mcp/sharepoint/README.md`, `docs/runbooks/spoke-documents.md` §3 — what the running server needs for a write.
- `tools/workspace/microsoft_documents.py`, `tools/workspace/tests/test_microsoft_documents.py`, `tools/workspace/README.md`, `docs/runbooks/workspace-enrollment.md` — the read-only reader and the Tenant C tenant id.
- `docs/templates/plan-template.md`, `docs/operations/fleet-operations-guide.md` §3 — plan shape and spoke file location.
- Microsoft Graph site permission list, create, and update references; Homebrew formula and `powershell@preview` cask pages; Microsoft PowerShell install pages. Retrieved 2026-10-22.
- Casey, 2026-10-22, the request for this plan — the Tenant C app id, host, site list, the 403, the PowerShell session that set `write`, the Azure CLI failure, the cask removal, and the Tenant D split.

### 3.3 Findings that change the plan

- The reader enroll path grants `read` and refuses `write` (section 4.1, unit 8). It cannot be the tool that maintains this baseline, and it must not be aimed at the spoke application.
- PATCH of an existing `read` grant is the operation that fixed Tenant C, and the published reference does not list delegated PATCH. `-Apply` uses it only for that one upgrade and has no fallback that widens the spoke app (section 4.3, section 8).
- A clean `-Check` has to read application role assignments and delegated grants, which needs two read scopes on the administrator's Graph PowerShell sign-in in addition to `Sites.FullControl.All` (section 4.3 and 4.4).
- Tenant D is a `-Check` input, not an assumed instance of the Tenant C bug (section 4.5).

### 3.4 Exit

plan_ok. M365-D1 to M365-D6 accepted 2026-10-22 by Casey. No tenant was contacted.

## 4. Target design

```mermaid
flowchart TD
  fleet["fleet file: baseline, flags, secret name"]
  secret["Secret Manager int--m365-grant--slug--CONFIG"]
  api["Control API grant-pack route"]
  pulse["Pulse Admin Integrations Microsoft 365"]
  zip["zip: script, merged manifest.json, runbook"]
  admin["Global or SharePoint admin of that tenant"]
  check["-Check report, local file"]
  classify["baseline edit or exception on the secret"]
  apply["-Apply fills a missing site role"]
  fleet --> api
  secret --> api
  api --> pulse
  pulse --> zip
  zip --> admin
  admin --> check
  check --> classify
  classify --> apply
```

### 4.1 Baseline

[ADR-013](../adr/ADR-013-microsoft-spoke-entra-baseline.md) records the decision. In short:

1. One SharePoint Graph application per customer tenant. The Teams bot registration stays its own application (`tenant--<slug>--TENANT_MSTEAMS_APP_ID`). Mail stays off the SharePoint application.
2. The only application permission is `Sites.Selected`.
3. Each enrolled site grants that application `write`.
4. A tenant-wide scope, a mail scope, a delete-class scope, a site role of `owner`, or a site kept at `read` is an `exceptions` entry that names the approved card.
5. The customer administrator runs the script. Pulse shows the baseline and downloads a merged manifest. Neither Pulse nor the Control API calls Graph to grant. The Control API reads the grant secret only for that download.
6. `-Check` is read-only. `-Apply` only fills a missing site grant, and it refuses to do even that while an unexcepted application permission is present or unreadable.
7. Tenant C and Tenant D are checked first. This plan does not replace Tenant C's application, because the enrollment runbook records that it is shared with Teams.

Scopes that need an exception when a spoke actually uses them include `Sites.Read.All`, `Sites.ReadWrite.All`, `Sites.Manage.All`, `Sites.FullControl.All`, `Sites.Create.All`, `Files.Read.All`, `Files.ReadWrite.All`, `Mail.*`, `Calendars.*`, and `Group.ReadWrite.All`. Site creation in `mcp-sharepoint` needs `Sites.Create.All` (and `Group.ReadWrite.All` for the group template). Those stay exceptions, with a card, for a spoke that provisions sites. They are not added to the baseline.

### 4.2 Fleet manifest and grant secret

Two contracts, both JSON Schema 2020-12 with `additionalProperties: false`.

| File | Instance | Holds |
|---|---|---|
| `docs/templates/microsoft-365/manifest.schema.json` | `your-org-fleet` `spokes/<slug>/microsoft-365.yaml` | `version` 1, `spoke`, `baseline` 1, `secret` name, `capabilities.sharepoint: true` |
| `docs/templates/microsoft-365/grant.schema.json` | JSON value of `int--m365-grant--<slug>--CONFIG` | `tenantId`, `appId`, optional `appDisplayName`, `sharePointHost`, `sites[]`, `exceptions[]` |
| `docs/templates/microsoft-365/merged.schema.json` | `manifest.json` inside the zip | The overlay, plus `secretVersion` |

Axle does not gain a copy of a tenant file. The fleet example below is the placeholder spoke `contoso`. A real spoke file uses that spoke's slug in `spoke` and in the secret name, and nothing else.

```yaml
version: 1
spoke: contoso
baseline: 1
secret: int--m365-grant--contoso--CONFIG
capabilities:
  sharepoint: true
```

`capabilities` is booleans only. A string there would be a place to hide a host, so unknown keys are rejected. `baseline: 1` means the ADR-013 rule: one SharePoint application, `Sites.Selected` only, `write` on each enrolled site. Exceptions live on the grant record because a `site-role` exception names a site. The script treats them as silence for `-Check`. `-Apply` does not use them to add a scope.

`sharePointHost` plus `path` is the runtime `SITE_ALLOWLIST` string `hostname:/sites/Name`. A later card can compare the two lists. This plan does not. The runtime list stays on `int--sharepoint--<slug>--SITE_ALLOWLIST`. The grant record is a different secret so the comparison is explicit.

#### Secret name, labels, and who manages the container

The name is the existing `int--<server>--<slug>--<KEY>` family (`INT_SECRET_NAME_RE` in `services/control-api/src/secrets.js`, and the secrets-module regex in `terraform/gcp/modules/secrets/variables.tf`). Server segment `m365-grant`, key `CONFIG`. One JSON value per spoke.

`m365-grant` is not an MCP server. `mcp-sharepoint@` has `roles/secretmanager.secretAccessor` on the prefix `int--sharepoint--` (`terraform/gcp/modules/identities/main.tf`, `mcp_secrets`). IAM conditions are additive and have no exclude, so a key on that prefix would be readable by the SharePoint server for every tenant. The grant record is not a runtime credential.

The container, when a later change creates it, is a Terraform secret container: no version in state (`terraform/gcp/modules/secrets/main.tf`). Labels the module already sets: `axle-managed-by=terraform`, `axle-component=secrets`, `axle-prefix=int`, `axle-tenant=<slug>` (the slug is the third `--` segment). Add `axle-module=m365-grant`, which is the label bootstrap uses for module secrets (`docs/runbooks/module-authoring.md`). The secrets module does not set `axle-module` per secret today; the change that adds the name also sets that label. Until then a bootstrap create may use `axle-managed-by=bootstrap,axle-tenant=<slug>,axle-module=m365-grant` on the same name. A value is added with `gcloud secrets versions add --data-file` from a mode `0600` file that is deleted, or later by the write-only secret-entry route once `CONFIG` is a declared key. Neither path prints the value. This amendment does not add the name to `secret_names` and does not write a version.

#### Who can read it

| Layer | Rule |
|---|---|
| GCP IAM | A new `roles/secretmanager.secretAccessor` for `control-api@`, condition `resource.name` starts with `int--m365-grant--`. Not the whole `int--` prefix. `control-api@` today has version-add and metadata on `int--` and no payload access (`control_api_integration_secret_writer` / `_viewer`). |
| Application allowlist | Extend `ACCESSIBLE_SECRET_RE` in `services/control-api/src/gcp.js` with `int--m365-grant--<slug>--CONFIG` only. The handler builds the name from the route slug. It does not accept a caller-supplied name. The Teams bot triple stays the other allowed shape. |
| Route | `GET /api/tenants/:slug/microsoft365/grant-pack`. Read the secret only when the principal is a human `hub-admin` with binding `hub`, or `kind: tenant` with `principal.slug === slug` (the spoke's `tenant--<slug>--CONTROL_API_TOKEN`, which is the token that spoke's Pulse already sends). Refuse `kind: hub`, `kind: hub-agent`, `kind: runner`, and any other slug before the read. `requireTenantOrScope(..., 'requests:read')` is the wrong gate: a hub-agent with that scope would pass for every spoke. |
| Pulse | Download stays `pulse-admin`. Pulse calls with the spoke token and sends `x-axle-on-behalf-of` so the audit names the person. That header does not authorize the read. The meta route does not read the secret. The browser has no Secret Manager client. |
| Everyone else | `mcp-sharepoint@`, External Secrets, and spoke namespaces do not mount this secret. The hub Secrets page keeps showing the name and labels only. |

There is one `control-api@` service account, so the IAM condition cannot name a single spoke. The per-spoke limit is the route. A follow-up that wants a separate GSA per spoke would be a different design; this amendment does not ask for one.

### 4.3 Script

Draft: `docs/templates/microsoft-365/Grant-AxleSiteRoles.ps1`. Procedure: [the runbook](../runbooks/microsoft-365-entra-baseline.md). The draft is not wired to CI and this PR does not execute it. The implementation card moves it to `tools/microsoft365/` and adds a test with a fake Graph response.

The administrator installs PowerShell 7 with `brew install powershell` (`pwsh`). `brew install --cask powershell` is the removed cask. `brew install --cask powershell@preview` is the fallback that still installs. Windows uses `winget install --id Microsoft.PowerShell --source winget`. Modules, current user: `Microsoft.Graph.Authentication` and `powershell-yaml`.

```powershell
pwsh -File ./Grant-AxleSiteRoles.ps1 -Manifest ./manifest.json -Check -Report ./check.json
pwsh -File ./Grant-AxleSiteRoles.ps1 -Manifest ./manifest.json -Apply -Report ./apply.json
```

The script reads the merged file. It does not call Secret Manager. A fleet YAML alone fails validation and tells the operator to use the Pulse pack or a local merge. Exactly one of `-Check` and `-Apply`. The sign-in is `Connect-MgGraph -TenantId <manifest> -Scopes Sites.FullControl.All, Application.Read.All, DelegatedPermissionGrant.Read.All -ContextScope Process`. Those scopes are consented on Microsoft Graph Command Line Tools (`14d82eec-204b-4c2f-b7e8-296a70dab67e`), not on the spoke application.

Before any site call the script checks the manifest (including a ban on secret-like field names, the secret name for this spoke, and `capabilities.sharepoint`), checks the connected tenant id, and checks `GET /organization`. Mismatch errors do not include either id. `-Check` then reads application role assignments, delegated grants, and each site's permissions. Exit 0 is a clean report. Exit 1 is drift or a failed read. Exit 2 is a bad manifest or arguments.

The host stream prints the spoke, the secret name, the secret version, the mode, and status counts. `-Report` writes the full JSON on that machine. The success stream does not. The report file is not committed and is not pasted into a log.

`-Apply` mutates only when the application inventory was readable and every extra scope is excepted. It POSTs the manifest role when the application has no permission on that site. It PATCHes `roles` to `write` when the only role is `read` and the manifest says `write`. It leaves `owner`, ambiguous grants, and unexpected roles untouched. It does not DELETE. A second run with nothing missing changes nothing.

A site URL is `GET /sites/{sharePointHost}:{path}`. The id that comes back has to look like `hostname,collectionGuid,webGuid` before it is used in the next URL. Permission ids used in PATCH are restricted to a short safe alphabet. Graph error text kept in the report is the `error.code` when the body has one, otherwise the fixed string `graph-error`. Never a bearer token, never the request URL, and never a document body.

### 4.4 Pulse page spec

**Where.** Admin → Integrations, a **Microsoft 365** section on the existing Integrations panel (`services/pulse/components/integrations-panel.tsx`), beside the Microsoft Teams tile. Same `integrations` flag. Same `pulse-admin` gate for the download. A viewer sees the baseline, the secret name, and the scope strings, and does not see a download button. Neither role sees the identifiers on the page.

**What it shows.** From `GET /api/tenants/:slug/microsoft365/grant-pack?meta=1`, which does not read the secret:

- baseline version and `capabilities.sharepoint`
- the secret name, and whether a version exists (metadata only)
- fleet commit sha
- two scope groups, each string with a copy control

| Group | Copied string | Consent target |
|---|---|---|
| Spoke application | `Sites.Selected` | The tenant's SharePoint application (the `appId` inside the zip, not on this page) |
| Administrator script | `Sites.FullControl.All` | Microsoft Graph Command Line Tools, delegated, for the person who runs the script |
| Administrator script | `Application.Read.All` | same sign-in |
| Administrator script | `DelegatedPermissionGrant.Read.All` | same sign-in |

The page states that the second group is not added to the spoke application. It states that a Global Administrator or SharePoint Administrator of the customer tenant runs the script, and that Pulse cannot grant these permissions.

**Download.** `GET /api/tenants/:slug/microsoft365/grant-pack` returns a zip, built on request the way `teamspackage.js` builds the Teams zip. The script and runbook are baked into the Control API image. `manifest.json` is the fleet file overlaid with the grant secret at request time: fleet fields (`version`, `spoke`, `baseline`, `secret`, `capabilities`) win; the secret supplies `tenantId`, `appId`, `appDisplayName`, `sharePointHost`, `sites`, and `exceptions`. `secretVersion` is the version id that was read. The secret name in the fleet file must be exactly `int--m365-grant--<route slug>--CONFIG`, and `spoke` must be that slug. A mismatch is 422 and no payload is logged. The response reports the fleet commit sha. The zip entries are `Grant-AxleSiteRoles.ps1`, `manifest.json`, and `RUNBOOK.md`. The filename is `<slug>-microsoft365-grant.zip`. No Graph call is made. Audit event `microsoft365.grantpack.built` with actor, on-behalf-of email when Pulse sent one, slug, fleet sha, secret name, secret version, and zip sha256. The payload is not a field of that event. `log.info('request', ...)` in `server` stays method, path, status, and timing; the handler must not add the body. On a Secret Manager error, log the name and the status, not the body.

Missing fleet file: the meta route returns configured `false`, and the section says Microsoft 365 has not been set up for this workspace. The copy matches the Teams tile's not-configured voice.

**Install text on the section.**

1. Download this zip and unzip it.
2. Install PowerShell 7 (`brew install powershell` on macOS). Sign in as a Global Administrator or SharePoint Administrator of this Microsoft tenant.
3. Run `pwsh -File ./Grant-AxleSiteRoles.ps1 -Check -Report ./check.json` and keep the report.
4. Run `-Apply` only after that report has been reviewed. Then run `-Check` again.

**Out of scope for the page.** Calling Graph. Rendering or accepting the grant JSON (write-only stays the rule for every other secret; this download is the one read, and it is a zip, not a form). Changing `SITE_ALLOWLIST`. Showing or accepting a client secret (the credential form already covers that, write-only). Uploading anything to Entra. Reading back live grants into the tile (that would need `Sites.FullControl.All` on a hub identity). Tenant D's Word-save ticket, other than whatever `-Check` later classifies.

The Teams package plan's X3 note still holds for Teams: the page builds the package and a person uploads it. This section adds the Microsoft 365 grant pack beside it. The Integrations PRD gains a matching sentence when the page is built, not in this PR.

```text
Pulse > Admin > Integrations

  Microsoft 365
    Baseline 1
    SharePoint capability on
    Secret int--m365-grant--<slug>--CONFIG
    From fleet commit abc1234

    Spoke application scope          Sites.Selected                      [Copy]
    Administrator script scopes      Sites.FullControl.All               [Copy]
                                     Application.Read.All                [Copy]
                                     DelegatedPermissionGrant.Read.All   [Copy]

    A Global Administrator or SharePoint Administrator runs the script
    in your Microsoft tenant. Pulse cannot grant these permissions.
    The administrator scopes are for Microsoft Graph PowerShell,
    not for the SharePoint application.
    The download contains the tenant identifiers. This page does not.

    [Download grant pack]

    1. Unzip and install PowerShell 7. Do not print the manifest.
    2. Run -Check and keep the report on this machine.
    3. Run -Apply only after the report is reviewed.
```

### 4.5 Rollout

1. Casey accepted M365-D1 through M365-D11 on 2026-10-22 (section 8). ADR-013, including this amendment, is Accepted. Accepting the decisions does not create the secret and does not commit a fleet file.
2. After that review: fleet PR for `spokes/tenant-c/microsoft-365.yaml` and `spokes/tenant-d/microsoft-365.yaml` in the shape in 4.2. The diff has the baseline, the flag, and the secret name. It has no identifiers. No `-Apply`.
3. A separate reviewed write adds the secret version for each spoke, from the source names in 4.6, without printing the value. The container is not created by this docs change.
4. Tenant C administrator runs `-Check` from the zip, or from a hub-admin local merge if the route is not up yet. The report stays on that machine. The card records exit code, status counts, secret name, and secret version. Correct any path that does not resolve by writing a new secret version. Expected, once paths resolve: the enrolled sites `in-sync` at `write`, because that administrator already set them on 2026-10-22. Application scopes outside `Sites.Selected` are drift to classify, not something `-Apply` removes.
5. Tenant D administrator runs `-Check` the same way. Each difference is either a change to the baseline (ADR-013 amended) or an exception on the grant record with the card id. The open Word-save ticket stays the place that failure is tracked; the report says whether the grant is the baseline.
6. `-Apply` per tenant, only for `would-create` and `would-patch`, only after step 5's classification is recorded, then `-Check` again to exit 0.
7. Pulse grant-pack route and the Microsoft 365 section, canary first (ADR-012), then the spokes that have a fleet file and a secret version. The page is done when a pulse-admin download unzips to the script, that spoke's merged manifest, and the runbook, the section shows the scope strings above, and the section JSON has no identifier field.

### 4.6 Tenant D: where the existing config lives

This amendment did not read Secret Manager and did not open `your-org-fleet` (this session's GitHub token gets 404 for that repo). Terraform `secret_names` in `terraform/gcp/envs/example-cloud/main.tf` is platform secrets plus Planka keys. It does not list `int--sharepoint--*` containers, so those containers are not in this repo's Terraform.

What this repo does record:

- `docs/plan/rag-platform-plan.md` (sources, the live inventory line) names Secret Manager prefixes `int--sharepoint--tenant-d` and `int--sharepoint--tenant-c`. It does not list the key suffixes and it does not quote values.
- The SharePoint credential catalog declares the keys. For a spoke slug the names are `int--sharepoint--<slug>--TENANT_ID`, `CLIENT_ID`, `CLIENT_SECRET`, `FEDERATED_GSA_EMAIL`, `SITE_ALLOWLIST`, and `ANONYMOUS_LINKS_ENABLED` (`services/pulse/lib/integrations/credential-catalog.ts`, `services/mcp/sharepoint/README.md`).

Migration source for Tenant D, by name only, if an enabled version exists:

| Source secret | Grant JSON field |
|---|---|
| `int--sharepoint--tenant-d--TENANT_ID` | `tenantId` |
| `int--sharepoint--tenant-d--CLIENT_ID` | `appId` |
| `int--sharepoint--tenant-d--SITE_ALLOWLIST` | `sharePointHost` and `sites[]`, when an entry is `hostname:/sites/...` or `hostname:/teams/...` |

Do not copy `CLIENT_SECRET` or `FEDERATED_GSA_EMAIL` into the grant record. Leave them on the SharePoint prefix for `mcp-sharepoint@`.

TODO: confirm those three containers have an enabled version before any copy. This change did not. If `SITE_ALLOWLIST` is missing, or its entries are site ids rather than `hostname:/path`, the site list is not in a fleet file and is not in a named secret this repo can point at. Collect it into `int--m365-grant--tenant-d--CONFIG` out of band. Do not commit it. The same three names with slug `tenant-c` are the Tenant C source. Neither copy is part of this change.

### 4.7 Google Workspace (ADR-014)

ADR-014 is being drafted separately. It should copy this split and not the Microsoft field list.

| Piece | Microsoft (this ADR) | Google (ADR-014) |
|---|---|---|
| Fleet file | `spokes/<slug>/microsoft-365.yaml` | `spokes/<slug>/google-workspace.yaml` |
| In the file | `version`, `spoke`, `baseline`, `secret`, boolean `capabilities` | the same shape. ADR-014 chooses the flags |
| Secret | `int--m365-grant--<slug>--CONFIG` | `int--workspace-grant--<slug>--CONFIG` |
| Why that segment | `int--sharepoint--` is already readable by `mcp-sharepoint@` | `int--gdrive--` and `int--gmail--` are already readable by those MCP service accounts |
| Readers | hub-admin human, or that spoke's control-api tenant principal, and only the grant-pack handler | the same rule on the Google route |
| How a script or download gets the value | Control API overlays the secret at download time. The script does not call Secret Manager. Logs carry the name and the version, never the payload | the same |

ADR-014 owns the Google JSON fields (directory customer id, domain, delegated client, folder list). This plan does not.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | ADR-013, schema, script draft, runbook, Pulse page spec | hub admin seat | none | This PR. Docs only. No tenant call | none: docs | 4 h |
| 2 | Casey accepts M365-D1 to M365-D6 | Casey | 1 | Done 2026-10-22. Decision recorded; ADR-013 status set to Accepted | none: decision | 0.5 h |
| 2b | Casey accepts M365-D7 to M365-D11 | Casey | 1 | Done 2026-10-22, Hub Mattermost, as recommended. Recorded on a pull request. No secret created, no Terraform or IAM change | none: decision | 0.5 h |
| 3 | Fleet manifests for `tenant-c` and `tenant-d` | engineering; Casey reviews | 2b | Two YAML files match `manifest.schema.json`. Diff contains baseline, flags, and the secret name. No identifier. The secret version is not part of the fleet PR | none: fleet config, no runtime change | 2 h |
| 4 | `-Check` Tenant C | that tenant's Global or SharePoint admin | 3 and the grant-record version | Exit code and status counts on the card. The report file stays on the admin machine. Paths confirmed or corrected in the secret. No `-Apply` | human: Tenant C admin runs `-Check` | 1 h |
| 5 | `-Check` Tenant D | that tenant's Global or SharePoint admin | 3 and the grant-record version | Exit code and status counts on the card. Differences listed as baseline edits or exceptions. The report file stays local | human: Tenant D admin runs `-Check` | 1 h |
| 6 | Classify drift and, where the report says so, `-Apply`, then `-Check` to exit 0 | the same administrators, after the classification is recorded | 4, 5 | Second `-Check` exits 0. Local reports kept off git and off Axle logs. Spoke app does not gain `Sites.FullControl.All` | human: the administrator reruns `-Check` | 2 h |
| 7 | Control API grant-pack route, Pulse section, audit, tests | engineering | 2b | Meta does not read the secret. The zip route matches section 4.4. Tests cover a missing fleet file, a fleet file that contains an identifier rejected, a log line that has no payload, and a zip with three entries. Canary download checked | canary, pulse-admin downloads the pack and the section shows `Sites.Selected` and the secret name | 6 h |
| 8 | Leave the document reader on `read` | none in this plan | 1 | `microsoft_documents.py` still refuses `write`. Runbook points operators at ADR-013 | none: no code change required | 0 |

## 6. Verification and acceptance

A reviewer of this PR opens:

- [ADR-013](../adr/ADR-013-microsoft-spoke-entra-baseline.md)
- this plan, sections 4.2 through 4.7
- `docs/templates/microsoft-365/manifest.schema.json`, `grant.schema.json`, `merged.schema.json`, and `Grant-AxleSiteRoles.ps1`
- [the runbook](../runbooks/microsoft-365-entra-baseline.md)

Acceptance for this amendment: those files agree with each other, the three schemas parse, the fleet example in section 4.2 fits `manifest.schema.json`, and the diff contains no client secret, no customer tenant id, no application id, no SharePoint host, and no Graph call. Casey accepted M365-D7 through M365-D11 on 2026-10-22. Acceptance for the program is still unit 6 (second `-Check` exits 0 on each of the two spokes) and unit 7 (the Pulse download). That acceptance creates no secret and applies no grant.

```bash
python3 -c "import json; [json.load(open(p)) for p in ['docs/templates/microsoft-365/manifest.schema.json','docs/templates/microsoft-365/grant.schema.json','docs/templates/microsoft-365/merged.schema.json']]"
```

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | This PR is documentation. Unit 7, the Pulse grant-pack and section, is one Control API read plus one Pulse section, on the order of a Teams-package card: 40 USD LLM and about 6 engineering hours. Units 3–6 are about 6 human hours, mostly the two customer administrators | `docs/plan/pulse-teams-package-plan.md` card sizes; section 5 | 1.5 × the 40 USD |
| Run cost | 0 USD/month. A download is one fleet-file read and a small zip. Graph calls are the customer administrator's interactive sign-in, not an Axle workload | Teams package plan §6 | |
| Cost avoided | The next spoke avoids a hand enrollment whose site role is `read` and whose Excel and Word saves fail with 403 | the 2026-10-22 Tenant C session | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Delegated PATCH is refused even though the 2026-10-22 session succeeded | low / a `read` grant stays `read` until a person acts | The report records the Graph error code. The workaround of adding `Sites.FullControl.All` to the spoke app is out of bounds. A separate bootstrap identity, the split `microsoft_documents.py` already uses, would be a follow-up decision if a tenant actually hits the refusal |
| `-Apply` runs against the wrong tenant | low / a grant in the wrong directory | The script stops unless both the Graph PowerShell context and `GET /organization` match `tenantId`. `-ContextScope Process` avoids leaving the token in the user cache |
| Tenant C's shared application loses a Teams or mail grant | medium / Teams or mail breaks if someone "cleans up" extra scopes | `-Apply` does not remove application permissions. Extra scopes are classified in unit 5 and either excepted, with a card, or removed in their own reviewed change. The app is not replaced |
| A path in the grant record is wrong | medium / `-Check` shows `error` for that site | `-Apply` does not create sites. Correct the path with a new secret version and check again. Do not correct it in git |
| An administrator consents `Sites.FullControl.All` on the spoke application because the page listed it | medium / tenant-wide control on the spoke app | The page and the runbook name the consent target as Microsoft Graph Command Line Tools. `-Check` reports `Sites.FullControl.All` on the spoke app as unexpected |
| Tenant D's Word-save failure is a different bug | medium / a grant change does not fix it | Unit 5 classifies the `-Check` diff. The existing ticket stays the tracker for that failure. `-Apply` waits on the classification |

Decisions, accepted by Casey on 2026-10-22 ("proceed with your recommendations"). Each row is the recommended option, accepted as written:

| # | Decision | Accepted option |
|---|---|---|
| M365-D1 | SharePoint baseline | Accepted. One app per tenant, `Sites.Selected` only, `write` on each enrolled site. Other scopes only with a card in `exceptions` |
| M365-D2 | Manifest | Accepted, and accepted M365-D7 amends it. Fleet `spokes/<slug>/microsoft-365.yaml`. Schema in axle. No client secret |
| M365-D3 | Script | Accepted. Graph PowerShell, `-Check` then `-Apply`. `-Apply` fills a missing site role and does not delete or consent application permissions. The script reads a local merged file |
| M365-D4 | Pulse | Accepted, and accepted M365-D8 amends what the page shows. Download the pack. Do not grant |
| M365-D5 | First tenants | Accepted. `-Check` Tenant C and Tenant D before `-Apply` and before any other tenant. EC differences become baseline edits or exceptions |
| M365-D6 | Existing apps | Accepted. Do not replace Tenant C's application. Do not point `microsoft_documents.py` at it |

Accepted the same day from Hub Mattermost, each as recommended:

| # | Decision | Accepted option |
|---|---|---|
| M365-D7 | Where identifiers live | Accepted. Amends M365-D2. Fleet file keeps baseline version, `capabilities.sharepoint`, and the secret name. Identifiers are `int--m365-grant--<slug>--CONFIG`. Not `int--sharepoint--<slug>--*` |
| M365-D8 | How `-Check` and the download get the value | Accepted. Amends M365-D4. Control API fills `manifest.json` at download time. The script does not call Secret Manager. The page does not render identifiers. The local `-Report` file does, and it is not committed |
| M365-D9 | Who can read the secret | Accepted. Hub-admin human (binding `hub`) and the spoke's own control-api tenant principal, only on the grant-pack handler. New `secretAccessor` for `control-api@` on the `int--m365-grant--` prefix only. No hub service token, no hub-agent, no MCP server |
| M365-D10 | Exceptions | Accepted. All exceptions live on the grant record, including application-scope cards that do not name a site, so git cannot gain a site name |
| M365-D11 | Google Workspace | Accepted. ADR-014 uses the same split and the secret `int--workspace-grant--<slug>--CONFIG` |

Still open: the TODO in section 4.6 (whether the three Tenant D source secrets have an enabled version). Paths and the application id are not guessed here.

## 9. Sources

- `brightwire-ai/axle:services/mcp/sharepoint/README.md` — credential names, `SITE_ALLOWLIST`, write grant versus tenant-wide scopes, site-create scopes.
- `brightwire-ai/axle:services/pulse/lib/integrations/credential-catalog.ts` — Integrations groups Microsoft 365 servers and lists secret keys, not Graph scopes.
- `brightwire-ai/axle:services/pulse/components/integrations-panel.tsx` — Teams download tile on Admin → Integrations.
- `brightwire-ai/axle:services/control-api/src/teamspackage.js` — on-demand zip from a fleet YAML file.
- `brightwire-ai/axle:docs/plan/pulse-teams-package-plan.md` — download pattern and the manual-upload limit this page repeats for grants.
- `brightwire-ai/axle:docs/prd/pulse-integrations-page.md` — F2, X3.
- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` §15 — one application per capability bundle.
- `brightwire-ai/axle:docs/runbooks/workspace-enrollment.md` — reader grants `read`; Tenant C tenant id; shared app.
- `brightwire-ai/axle:tools/workspace/microsoft_documents.py` — `read` only; separate `Sites.FullControl.All` token; Azure CLI token is not that token.
- `brightwire-ai/axle:tools/workspace/tests/test_microsoft_documents.py` — a `write` role is refused.
- `brightwire-ai/axle:docs/adr/ADR-005-repo-layout-and-gitops.md` — fleet holds spoke desired state.
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` §3 — spoke file layout.
- `brightwire-ai/axle:docs/templates/plan-template.md` — this plan's headings.
- Casey, 2026-10-22, request for this plan — Tenant C app id, host, eight sites, 403 `EditModeAccessDenied` / `accessDenied`, the Graph PowerShell PATCH to `write`, the Azure CLI failure, the PowerShell cask, Tenant D's separate setup and Word-save ticket. Approval to open this plan PR. The same day: "proceed with your recommendations", accepting M365-D1 through M365-D6 as recommended. Later the same day, Hub Mattermost: M365-D7 through M365-D11 accepted as recommended.
- Microsoft Graph: [list site permissions](https://learn.microsoft.com/en-us/graph/api/site-list-permissions?view=graph-rest-1.0), [create](https://learn.microsoft.com/en-us/graph/api/site-post-permissions?view=graph-rest-1.0), [update](https://learn.microsoft.com/en-us/graph/api/site-update-permission?view=graph-rest-1.0), [selected permissions](https://learn.microsoft.com/en-us/graph/permissions-selected-overview).
- PowerShell install: [Homebrew formula](https://formulae.brew.sh/formula/powershell), [preview cask](https://formulae.brew.sh/cask/powershell@preview), [macOS](https://learn.microsoft.com/en-us/powershell/scripting/install/installing-powershell-on-macos), [alternate methods](https://learn.microsoft.com/en-us/powershell/scripting/install/alternate-install-methods).

## Implementation status

- 2026-10-22 — plan drafted (P0 research in section 3). Docs and specs only. No tenant was checked or changed.
- 2026-10-22 — Casey accepted M365-D1 through M365-D6 as recommended ("proceed with your recommendations"). ADR-013 status set to Accepted. No tenant was checked or changed.
- 2026-10-22 — Amendment drafted (M365-D7 through M365-D11): identifiers move to `int--m365-grant--<slug>--CONFIG`. Docs and schemas only. No secret created, no Terraform change, no tenant call.
- 2026-10-22 — Casey accepted M365-D7 through M365-D11 as recommended (Hub Mattermost). ADR-013 amendment status set to Accepted. No secret created, no Terraform or IAM change, no tenant call.
