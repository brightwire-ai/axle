# Google Workspace grant pack (draft)

Schemas, script draft, examples, and the runbook for [ADR-014](../../adr/ADR-014-google-workspace-spoke-baseline.md).
The plan is [google-workspace-spoke-baseline-plan.md](../../plan/google-workspace-spoke-baseline-plan.md).
Operator steps are [the runbook](../../runbooks/google-workspace-spoke-baseline.md).

| File | What it is |
|---|---|
| `manifest.schema.json` | Contract for `your-org-fleet` `spokes/<slug>/google-workspace.yaml`. Baseline version, capability flags, and the secret name `int--workspace-grant--<slug>--CONFIG`. No identifiers. |
| `grant.schema.json` | Contract for the JSON value of that secret. Domain, customer id, service accounts, client ids, Drive targets, mailboxes, exceptions. Not committed. |
| `merged.schema.json` | Contract for `manifest.json` in the Pulse zip. Fleet fields overlaid with the secret value, plus `secretVersion`. |
| `check_google_workspace.py` | Draft. Reads the merged manifest. Does not call Secret Manager. `--check` reads. `--apply` grants a missing Drive role. It does not authorize domain-wide delegation. Success stream has counts, not identifiers. Not wired to CI. |
| `examples/` | Fleet-shaped files for the Google spokes named from axle. Identifiers are not in these files. |

This directory holds no tenant manifest and no secret value.
This change does not run the script against any tenant and does not create the secret.

When the implementation card lands, the Control API builds a zip the same way it builds the Teams package: the script and runbook baked into the image, and `manifest.json` rendered at request time from the fleet file plus one Secret Manager read of `int--workspace-grant--<slug>--CONFIG`. Pulse Admin → Integrations → Google Workspace serves the zip to a hub admin or to that spoke's own control-api token. The page JSON does not include the secret value. Pulse does not grant.
