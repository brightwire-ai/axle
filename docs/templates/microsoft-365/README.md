# Microsoft 365 grant pack (draft)

Schemas, script draft, and the runbook for [ADR-013](../../adr/ADR-013-microsoft-spoke-entra-baseline.md).
The plan is [microsoft-365-entra-baseline-plan.md](../../plan/microsoft-365-entra-baseline-plan.md).
Operator steps are [the runbook](../../runbooks/microsoft-365-entra-baseline.md).

| File | What it is |
|---|---|
| `manifest.schema.json` | Contract for `your-org-fleet` `spokes/<slug>/microsoft-365.yaml`. Baseline version, capability flags, and the secret name `int--m365-grant--<slug>--CONFIG`. No identifiers. |
| `grant.schema.json` | Contract for the JSON value of that secret. Tenant id, application id, SharePoint host, sites, exceptions. Not committed. |
| `merged.schema.json` | Contract for `manifest.json` in the Pulse zip. Fleet fields overlaid with the secret value, plus `secretVersion`. |
| `Grant-AxleSiteRoles.ps1` | Draft. Reads the merged manifest. Does not call Secret Manager. `-Check` reads Graph. `-Apply` grants a missing site role. Host stream has counts, not identifiers. Not wired to CI. |

This directory holds no tenant manifest and no secret value.
This change does not run the script against any tenant and does not create the secret.

When the implementation card lands, the Control API builds a zip the same way it builds the Teams package: the script and runbook baked into the image, and `manifest.json` rendered at request time from the fleet file plus one Secret Manager read of `int--m365-grant--<slug>--CONFIG`. Pulse Admin → Integrations → Microsoft 365 serves the zip to a hub admin or to that spoke's own control-api token. The page JSON does not include the secret value. Pulse does not grant.
