# modules/documenso: Sign (Documenso e-signature)

Tenant-scoped e-signature. The tenant's people prepare documents and templates; external
recipients sign through tokenised links (`<webapp URL>/sign/<token>`) that Documenso sends by
e-mail; the last signature seals the PDF with the tenant's own PKCS#12 certificate.
Upstream image `documenso/documenso:v2.22.0`, unmodified, pinned by digest.

| Concern | How the module does it |
|---|---|
| Front door | `module.hostname` (default `sign.<tenant hostname>`) on the shared edge; `/api/health` for the load balancer; a 300 s backend timeout for uploads and sealing |
| Identity | native OIDC against realm `client-<slug>` (client `documenso`, callback `/api/auth/callback/oidc`); e-mail/password sign-in stays for accounts that already have a password (a migrated instance); public e-mail sign-up is off |
| Database | Cloud SQL `documenso_<slug>` as role `documenso_<slug>`, TLS; Prisma migrations at start (`migrations/migrate.md`) |
| Files | `uploads.transport: s3`: bucket `<project>-<slug>-documenso` over the GCS XML API (`https://storage.googleapis.com`, path style, region `auto`) with the HMAC key of the storage-only account `documenso-<slug>@`. PDFs uploaded while the transport was `database` stay in Postgres (`DocumentData` `BYTES_64`) |
| Signing | `NEXT_PRIVATE_SIGNING_TRANSPORT=local`; `tenant--<slug>--DOCUMENSO_SIGNING_P12` mounted read-only at `/opt/documenso/cert.p12` (base64 or raw in Secret Manager), passphrase from `..._SIGNING_PASSPHRASE` |
| Keys | `DOCUMENSO_NEXTAUTH_SECRET` (sessions), `DOCUMENSO_ENCRYPTION_KEY` and `_SECONDARY_KEY` (encrypted columns: they must be the keys the database was written with) |
| Mail | platform relay through the hub hand-off (`mail.enabled`, `mail.relay.cidrs`), from `SMTP_FROM` or `mail.fromKey`, display name `mail.fromName` |
| Network | egress to Cloud SQL (spoke baseline), Private Google Access (bucket), Keycloak through the edge address, the relay, and listed webhook targets only |
| Hooks | Sync wave -3 backup (`pg_dump` to the tenant backups bucket), wave -2 restore (while `restore.fromObject` is set), PostSync verify |

## Prerequisites per tenant

1. **Terraform** (needs-apply, in the operator-supplied GCP environment root): `documenso` in
   `tenant_module_names` (Workload Identity for the hook KSA), `tenant_documenso = { "<slug>" =
   { cors_origins = ["https://<module hostname>"] } }` (bucket, `documenso-<slug>@`, its bucket
   grant), and any pre-Axle hostname in `edge_external_hostnames`.
2. **Database and secrets** (gcloud, `docs/runbooks/documenso.md` section 2): role and database
   `documenso_<slug>`, the hardening Job, and the Secret Manager entries of the data contract.
   The HMAC key is created with `gcloud storage hmac create` for `documenso-<slug>@` and piped
   into `tenant--<slug>--DOCUMENSO_S3_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY`; it never passes
   through Terraform state.
3. **Fleet**: the realm client `documenso` in `hub/values.yaml` `tenantRealms`, the module entry
   in `spokes/<slug>/modules.yaml` (`module.hostname`, `database.host`, `uploads.bucket`,
   `mail`, `network.keycloak.cidrs`, `tools.image`), and the pins.

## Verify hook

`verify/verify.sh` (module-tools image, module KSA) checks `/api/health` (database and signing
certificate `ok`), `/api/certificate-status`, the OIDC authorize URL the server builds from the
realm's discovery document (issuer, `client_id`, `redirect_uri`), and an S3 `ListObjectsV2` on
the uploads bucket with the module HMAC key (curl `--aws-sigv4`, key passed on stdin).

## Legacy hostnames

Signing links embed `NEXT_PUBLIC_WEBAPP_URL`. A tenant moving from another hostname keeps its
sent links working with an axle-spoke `edge.redirects` entry (HTTP 302 at the load balancer,
path and query preserved) plus a certificate for the old name (`edge_external_hostnames`).
Every signing, template direct-link and download URL Documenso sends is a GET, so the redirect
covers it. What a redirect does not carry: API clients that POST to the old hostname
(`ApiToken` rows) and passkeys (WebAuthn binds them to the old hostname's RP id). Check both
before the cutover; with neither in use, the module serves only the new hostname.

## Webhooks

Documenso delivers team webhooks (`DOCUMENT_SIGNED`, `DOCUMENT_COMPLETED`, ...) from the server
pod. The pod has no internet egress: add each target to `webhooks.egress.cidrs` (and to
`documenso.webhookSsrfBypassHosts` when it resolves to a private address). A restored database
keeps its webhook rows; a target that no longer exists fails delivery (logged as a failed
`WebhookCall`, no effect on signing) until the row is edited or disabled in the team settings.

## Tests

`chart/tests/run.sh`: `test_static.sh` (layering, package hygiene, manifest, data contract,
image pins, `values.schema.json`), `test_render.sh` (object set, admission contracts, env
wiring, mail, transports, SSO off, lifecycle states, restore stamp), `test_restore.sh`
(`restore.sh` order and refusals with a stub `psql`). The live replay of a real dump into
Postgres 16 with TLS as a non-superuser role, followed by a Documenso boot on a read-only root
and the verify suite, is `tools/migrate/documenso-dry-run.sh`.
