# Workspace enrollment v1

`python3 tools/workspace/enroll.py config.json > enrollment.json` generates a deterministic,
non-secret Phase-1 grant plan. It does not provision identities, activate connectors or attest readiness.
This first version supports `documents.read`, `organization.mail.ingest` and
`organization.calendar.ingest`. Future action scopes are intentionally rejected.

```json
{
  "version": 1,
  "spoke": "example-spoke",
  "provider": "google",
  "providerTenantId": "C012345",
  "domains": ["example.test"],
  "capabilities": ["documents.read", "organization.mail.ingest", "organization.calendar.ingest"],
  "roots": [{"kind": "shared-drive", "id": "approved-drive-id"}],
  "employees": {
    "selection": "selected",
    "includedSubjects": ["immutable-test-user-1", "immutable-test-user-2"],
    "excludedSubjects": [],
    "exclusionRationale": "Controlled test accounts only; no business employee mail included.",
    "retentionDays": 30
  }
}
```

For Microsoft use `provider: microsoft`, the immutable Entra tenant GUID and roots with
`kind: sharepoint-site` and canonical site IDs. Domain names do not substitute for tenant IDs.
For documents only, set `employees` to `null`. Empty document roots are never unrestricted access.
Employee IDs are provider directory IDs, resolved by the future credential broker; they are not
free-form impersonation addresses. `all-active-humans` requires an empty inclusion list and an
explicit exclusion rationale. Exclusions must be reviewed before organization-wide activation.

The output includes separate role identities, exact requested scopes/Exchange roles, resource bindings,
a normalized configuration SHA-256 fingerprint and unmet prerequisites. Reordering input sets leaves the
fingerprint unchanged; changing retention, exclusions or roots changes it. `ready` is always false:
no caller-supplied boolean can claim native permission or restricted-memory verification.

Google document access uses Shared Drive root membership with a dedicated reader or its managed group,
without DWD. Employee mail/calendar uses isolated DWD clients and broker-selected subjects. Microsoft
document access uses `Sites.Selected` plus explicit site grants; mail/calendar uses scoped Exchange
Application RBAC without additive unscoped Entra grants. Directory discovery has a separate credential.
Provider limitations, bootstrap steps and reset procedure are in the
[runbook](../../docs/runbooks/workspace-enrollment.md).

Run fixtures: `python3 -m unittest discover -s tools/workspace/tests -v`.

## Microsoft document-reader provisioning

`microsoft_documents.py` applies a **documents-only** Microsoft enrollment using an
isolated Azure CLI admin profile. It creates/reconciles one single-tenant app and
enterprise service principal, `Sites.Selected` consent, one Google federation trust,
and `read` site permissions. It refuses unowned name collisions, changed manifest
fingerprints, additive app grants, stored credentials, and unexpected trust/site roles.
It does not change runtime secrets, revoke legacy grants, or certify retrieval readiness.
The `read` role is this reader. A spoke that saves Excel or Word uses the baseline in
[ADR-013](../../docs/adr/ADR-013-microsoft-spoke-entra-baseline.md): `write` on each enrolled
site, maintained by [the grant script](../../docs/runbooks/microsoft-365-entra-baseline.md).
The site list for that baseline is the secret `int--m365-grant--<slug>--CONFIG`, not
this command's input file. This command refuses a `write` role, so it stays aimed at
the reader application.

1. Create a dedicated GCP service account per spoke/document-reader role, with no keys
   or project roles. Record its email and numeric `uniqueId`. Grant only
   `roles/iam.serviceAccountOpenIdTokenCreator` on this account to the SharePoint runtime GSA.
2. Sign in to the intended Entra tenant using a separate `AZURE_CONFIG_DIR`. The CLI
   session needs application registration and application-role assignment administration.
3. Supply a short-lived Graph bootstrap token on stdin from a separate administrator
   identity with `Sites.FullControl.All` and organization metadata read access. For a
   migration, the inventoried legacy app may already supply these rights; preserve its
   shared consumers. Do not grant bootstrap permissions to the new runtime reader.
4. Run (stdin must be supplied by the operator's in-memory token broker, not a token file):

   ```sh
   python3 tools/workspace/microsoft_documents.py enrollment.json --google-subject NUMERIC_GSA_ID > enrollment-result.json
   ```

The command reads the Azure CLI token internally. Standard output contains only enrollment
identifiers/grants; stderr emits the recoverable app IDs immediately after creation.
A failure may leave a partially provisioned app: inspect the IDs and rerun the same
manifest after fixing the cause. Changed scopes/roots require a reviewed migration,
not silent reconciliation. The tool checks approved-site grants; it does not enumerate
all tenant sites to detect manually added out-of-manifest permissions.

Before cutover, use the runtime GSA to mint an ID token and exchange it for Graph access.
Prove every included site is readable, an excluded site returns 403, and a disposable
folder creation returns 403. Revoke/restore one reader permission before cutover and
measure access loss. Record only verdicts, IDs and timestamps, never document content.

Runtime authentication uses `TENANT_ID`, `CLIENT_ID`, and exactly one of `CLIENT_SECRET`
or `FEDERATED_GSA_EMAIL`. A blank secret counts as absent. Both populated is an error. Federation also requires a
nonempty `SITE_ALLOWLIST`; discovery resolves those roots directly because Microsoft
[site search excludes Sites.Selected](https://learn.microsoft.com/en-us/graph/api/site-search?view=graph-rest-1.0).
Search text filters the configured site names/URLs locally; it never searches the whole tenant.
Deploy the compatible adapter/chart first, then replace credentials under the temporary
read-only gateway policy. Intermediate inconsistent configuration fails closed; allow
for projected-secret propagation. Keep previous secret version IDs for an explicit,
contained rollback. Verify the mounted configuration, gateway probes, and indexing
before retiring any old grant. Never revoke a shared Teams application wholesale.

Sources: [Google-to-Entra federation](https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation-google-cloud),
[selected permissions](https://learn.microsoft.com/en-us/graph/permissions-selected-overview).

## Google document-reader provisioning

`google_documents.py` applies a **documents-only** Google manifest through the
operator's isolated `CLOUDSDK_CONFIG` profile. Sign in with Drive access, then verify
that the active account, Cloud organization domain and immutable Workspace customer
ID match the manifest. The command preflights every Shared Drive and existing reader
binding before creating any permission. It refuses elevated bindings or incomplete
permission inventories and sends no sharing notification.

1. Create a dedicated service account per spoke/document-reader role, with no keys,
   no project roles and no DWD authorization. Record its numeric `uniqueId`.
2. Grant the Drive runtime GSA `roles/iam.serviceAccountTokenCreator` on this exact
   account for `signJwt`. Do not grant project-wide impersonation.
3. Run using the customer admin's isolated CLI profile:

   ```sh
   python3 tools/workspace/google_documents.py enrollment.json --reader READER_GSA_EMAIL > enrollment-result.json
   ```

The command does not create the GSA or certify that it has no other grants. Audit the
new identity separately and retain its ownership record. Reruns reuse the same reader
membership; a partial failure prints completed root/permission IDs for recovery.
The `reader` role is this reader. A spoke whose agents write Drive uses the baseline in
[ADR-014](../../docs/adr/ADR-014-google-workspace-spoke-baseline.md): `writer` on each enrolled
Shared Drive or folder, maintained by [the grant script](../../docs/runbooks/google-workspace-spoke-baseline.md).
The target list for that baseline is the secret `int--workspace-grant--<slug>--CONFIG`, not
this command's input file. This command refuses delegation, so it stays aimed at the reader account.
It does not discover grants outside the specified roots or change customer sharing
policy. If service-account membership is prohibited, stop enrollment and design an
explicit alternative; do not substitute Drive DWD.

Before cutover, prove approved read access, excluded-root denial, write denial with
both a read-only token and a broader token (testing native reader membership), and
membership revocation/restoration from the actual runtime. Use synthetic content for
index/search validation. Deploy the compatible connector/chart, then configure:

- `AUTH_PROFILE=shared-drive-reader` and `DWD_GSA_EMAIL=READER_GSA_EMAIL` (the historical
  credential name is reused, but this profile never uses DWD).
- Empty `DWD_SUBJECT` and absent `SERVICE_ACCOUNT_JSON`.
- `FOLDER_ALLOWLIST` containing only enrolled Shared Drive IDs.

The strict profile rejects keys/impersonation, uses only `drive.readonly`, and isolates
the token cache on profile, scopes, identity and credential rotation. Root membership
provides the native boundary. The temporary gateway policy still denies writes.
Changing the connector's roots also changes the next RAG reconciliation scope: old
out-of-scope indexed copies may be removed, while source documents remain untouched.
Record previous secret versions and verify new scope, search and denials after cutover.
This is document transport enrollment; per-human retrieval authorization remains WS05.
