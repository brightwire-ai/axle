# Microsoft 365 Entra baseline

Grant and check the SharePoint site roles for one Axle spoke. Decision: [ADR-013](../adr/ADR-013-microsoft-spoke-entra-baseline.md). Design: [the plan](../plan/microsoft-365-entra-baseline-plan.md). Schemas and script draft: `docs/templates/microsoft-365/`.

This runbook does not itself change a tenant. `-Check` is read-only. `-Apply` runs only after a human has read a `-Check` report for that tenant. Pulse does not run either mode. Casey accepted M365-D7 through M365-D11 on 2026-10-22: identifiers live in Secret Manager. Writing these docs still does not create the secret, commit a fleet file, or run `-Check` or `-Apply`.

## What the spoke application is allowed to have

One Entra application per customer tenant. Its only application permission is `Sites.Selected`. Each enrolled site grants that application `write`. Admin consent of `Sites.Selected` does not grant a site.

Anything else (tenant-wide site or file scopes, mail, calendars, a site role of `owner`, a site left at `read`) is drift until `exceptions[]` in the grant record names it and names the approved card.

`Sites.FullControl.All` is a scope of the administrator's sign-in to Microsoft Graph PowerShell. It is never a permission of the spoke application.

## Who runs it

A Global Administrator or SharePoint Administrator of **that customer tenant**.

Consenting `Sites.FullControl.All` for Microsoft Graph PowerShell (the consent screen is "Microsoft Graph Command Line Tools", application id `14d82eec-204b-4c2f-b7e8-296a70dab67e`) needs an administrator who is allowed to consent delegated Graph scopes. In a tenant where user consent is off, that is a Global Administrator.

Creating a missing site permission also requires the signed-in user to be a member of that site. A SharePoint Administrator who is not a member gets HTTP 403 on the create call. Add membership for the grant, or sign in as an administrator who is a member. Do not widen the spoke application to get past that 403.

The Azure CLI Graph token cannot do this job. `az account get-access-token --resource https://graph.microsoft.com` is a token for the Azure CLI application, and that application does not have `Sites.FullControl.All`, so listing and patching `/sites/{id}/permissions` fails.

## Install PowerShell

The script needs PowerShell 7 (`pwsh`), not Windows PowerShell 5.1.

| System | Install |
|---|---|
| macOS | `brew install powershell`, then `pwsh --version`. This is the Homebrew formula. It is the stable install after Homebrew disabled the `powershell` cask on 2026-09-01. |
| macOS, formula not usable | `brew install --cask powershell@preview`. That cask still publishes. The stable cask does not: `brew install --cask powershell` fails. |
| Windows | `winget install --id Microsoft.PowerShell --source winget` |
| Linux | Install PowerShell 7 from Microsoft's package for the distro, then run `pwsh`. |

Microsoft's macOS page still shows `brew install --cask powershell`. That command is stale. The formula is community-supported and builds from source; the preview cask is the Microsoft package that still installs. Either one is enough to run this script.

In `pwsh`, install the two modules for the current user. Confirm the PSGallery trust prompt when it appears.

```powershell
Install-Module Microsoft.Graph.Authentication -Scope CurrentUser
Install-Module powershell-yaml -Scope CurrentUser
```

`Connect-MgGraph -ContextScope Process` keeps the token in the process instead of the user token cache. If the installed module rejects `-ContextScope`, stop and update `Microsoft.Graph.Authentication`. Do not delete that parameter.

A YAML manifest needs `powershell-yaml`. The JSON file inside the Pulse zip does not.

## Where the identifiers live

Fleet file: `spokes/<slug>/microsoft-365.yaml`, validated by `docs/templates/microsoft-365/manifest.schema.json`.

| Field | What it is |
|---|---|
| `version` | `1`. Schema of the file. |
| `spoke` | Fleet slug. |
| `baseline` | `1`. The ADR-013 baseline. |
| `secret` | `int--m365-grant--<slug>--CONFIG`. The name only. |
| `capabilities.sharepoint` | `true`. |

The file has no tenant id, application id, SharePoint host, site list, or client secret. `additionalProperties` is false.

The secret's JSON value matches `grant.schema.json`: `tenantId`, `appId`, optional `appDisplayName`, `sharePointHost`, `sites[]` (`name`, `path`, `role`), `exceptions[]`. It does not contain `clientSecret` or any other runtime credential. Those stay on `int--sharepoint--<slug>--*` for the SharePoint server, which cannot read `int--m365-grant--`.

Labels on the container, when it is created later: `axle-tenant=<slug>`, `axle-module=m365-grant`, `axle-prefix=int`, `axle-component=secrets`, and `axle-managed-by=terraform` (or `bootstrap` if the container is created by hand before the secrets module lists it). Terraform stores no version. This runbook does not create the container.

`path` is the server-relative path, `/sites/Name` or `/teams/Name`. Together with `sharePointHost` it is the same string as a SharePoint `SITE_ALLOWLIST` entry (`hostname:/sites/Name`). `role: read` is valid only with a `site-role` exception whose `card` is set. The baseline role is `write`.

## How the script gets the values

The script reads a merged `manifest.json` on disk. It does not call `gcloud` and it does not call Secret Manager. The host stream prints the spoke slug, the secret name, the secret version, the mode, and site status counts. It does not print the tenant id, the application id, the host, or a site name.

**Pulse download (not implemented yet).** `GET /api/tenants/:slug/microsoft365/grant-pack` is not implemented yet. Before that route exists, a hub admin who already has payload access may materialize the merged file and must not commit it. The planned route would read the fleet file and the secret at request time and put the merged manifest in the zip. The meta route does not read the secret. Audit event `microsoft365.grantpack.built` records actor, slug, fleet sha, secret name, secret version, and zip sha256. It does not record the payload. The Control API request log stays method, path, status, and timing.

Who may cause that read: a hub-admin human (role `hub-admin`, binding `hub`), or the spoke's own control-api tenant principal (the token in that spoke's Pulse, `tenant--<slug>--CONTROL_API_TOKEN`). No other principal. The page download is still `pulse-admin` of that spoke; Pulse calls the route with the spoke token and passes the person's email as `x-axle-on-behalf-of` for the audit actor. That header is not the authorization decision.

**Before that route exists.** A hub admin who already has Secret Manager payload access materializes the file locally and does not commit it:

```bash
umask 077
gcloud secrets versions access latest --secret="int--m365-grant--<slug>--CONFIG" --out-file=grant.json
```

`--out-file` writes the value to a file. Do not omit it. Do not pass the value through a shell variable, `--format`, or a log. Merge `grant.json` with the fleet file's `baseline`, `secret`, and `capabilities` into `manifest.json` (shape: `merged.schema.json`). Delete `grant.json` after the merge. Hand `manifest.json` to the customer administrator outside git. Do not paste it into a pull request, a ticket, or a CI log.

A customer administrator does not get a GCP credential. If no hub admin can read the secret and the route does not exist yet, `-Check` waits.

## Check

From the directory that contains the script and the merged manifest:

```powershell
pwsh -File ./Grant-AxleSiteRoles.ps1 -Manifest ./manifest.json -Check -Report ./check.json
```

The Pulse zip uses `manifest.json` beside the script, so `-Manifest` can be omitted there. Do not `Get-Content` the manifest in a logged session.

The script asks Graph PowerShell to consent these delegated scopes, on Microsoft Graph Command Line Tools, not on the spoke application:

```text
Sites.FullControl.All
Application.Read.All
DelegatedPermissionGrant.Read.All
```

Sign in to the tenant in the manifest. The script stops if the connected tenant id differs from `tenantId`, or if Graph's organization id differs. The error does not print either id. It then reads:

- the spoke service principal's application role assignments, mapped to Graph scope values
- delegated grants on that service principal
- each site (`GET /sites/{host}:{path}`) and that application's permission on it

Exit 0 means every enrolled site is at its manifest role and every application or delegated scope is `Sites.Selected` or listed in `exceptions`. Exit 1 means drift or a read failure. Exit 2 means the manifest or the arguments are wrong. Nothing was written to Graph.

`-Check` does not POST, PATCH, or DELETE.

## How to read the report

`-Report` writes the full JSON on the administrator's machine. That file holds ids, roles, host, and site paths. It does not hold file contents or tokens. Do not commit it, and do not paste it into git, CI, or an Axle log. The success stream is a one-line summary: spoke, secret name, secret version, drift flag, and site count. The card records the exit code, the status counts, the secret name, and the secret version.

| `sites[].status` | Meaning |
|---|---|
| `in-sync` | The application's role on that site matches the manifest, or a `site-role` exception covers the live role exactly. |
| `missing` | No permission for this application. `-Check` sets `action` to `would-create`. |
| `read` | The only role is `read` and the manifest says `write`. `-Check` sets `action` to `would-patch`. |
| `role-drift` | Some other role, including `owner`. `-Apply` will not change it. |
| `ambiguous` | More than one permission for this application. `-Apply` will not change them. |
| `error` | The site path did not resolve, or Graph returned an error. `error` is the Graph `error.code` when the body had one, otherwise `graph-error`. |

`appPermissions.unexpected` lists application scopes outside `Sites.Selected` and `exceptions`. `delegatedGrants.unexpected` does the same for delegated scopes. `unreadable` means the sign-in was missing `Application.Read.All` or `DelegatedPermissionGrant.Read.All`. A report with either unreadable is not a clean check.

## Apply

Run `-Apply` only after the `-Check` report has been read locally and someone has decided what the drift is.

```powershell
pwsh -File ./Grant-AxleSiteRoles.ps1 -Manifest ./manifest.json -Apply -Report ./apply.json
```

`-Apply` refuses to change any site when application permissions are unreadable or include a scope that is not excepted. Record the exception on the grant record (or remove the scope in a separate reviewed change) and run `-Check` again first. Updating the grant record is a new secret version, not a git commit.

When the application inventory is clean, `-Apply`:

- POSTs a permission at the manifest role when the application has none on that site
- PATCHes `roles` to `write` when the only current role is `read` and the manifest says `write`

It does not delete a permission, does not change `owner` or any other unexpected role, does not consent an application permission, and does not grant `Sites.FullControl.All` to the spoke application. A second `-Apply` with nothing missing changes nothing. Run `-Check` again afterwards and keep that report locally. Exit 0 on the second check is the done condition for that tenant.

The published Graph reference marks PATCH of a site permission as application-only (`Sites.FullControl.All`). List and create both allow the same scope as delegated, and create additionally wants the caller to be a SharePoint Administrator (or higher) and a member of the site. The Tenant C change on 2026-10-22 was a delegated `Connect-MgGraph -Scopes Sites.FullControl.All` session that PATCHED `roles` to `write`. This script uses that session. If Graph refuses the PATCH, the report's `error` says so and the script stops changing that site. Do not work around the refusal by adding `Sites.FullControl.All` to the spoke application.

## Order for the first two spokes

1. M365-D7 is accepted. A later fleet change puts `spokes/tenant-c/microsoft-365.yaml` and `spokes/tenant-d/microsoft-365.yaml` in fleet. Each file is the baseline, the flag, and the secret name. No identifiers. Do not run `-Apply` in the same sitting.
2. The grant-record versions are a separate, reviewed write to Secret Manager. Copy from the runtime secret names in the plan (Tenant D section). Do not copy a client secret. Do not print the values. TODO if those source versions are not there: the site list is collected into the new secret out of band, not into git.
3. A Tenant C administrator runs `-Check` from a Pulse zip or from a hub-admin local merge, and keeps `check.json` on that machine. The sites granted `write` on 2026-10-22 should read `in-sync` once each `path` resolves. A path that 404s is corrected in the secret and checked again. It is not created by this script.
4. An Tenant D administrator runs `-Check` the same way. Differences from this baseline become either an edit to ADR-013 or an `exceptions` entry on the grant record with the card id. The open Word-save failure stays that ticket; this check says whether the grant matches the baseline.
5. `-Apply` runs per tenant, by that tenant's administrator, only for rows whose `-Check` action was `would-create` or `would-patch`, and only after unexpected application scopes are excepted or removed.

The isolated document reader (`tools/workspace/microsoft_documents.py`) grants `read` and refuses `write`. Do not point it at the spoke application named in the grant record.

## Evidence

Record the exit code, the status counts, the secret name, the secret version, the UTC time, and who signed in. Do not record the access token, the client secret, the tenant id, the application id, the host, the site list, or the contents of any file the application can read. The local `-Report` file is the administrator's copy and stays off the Axle logs.
