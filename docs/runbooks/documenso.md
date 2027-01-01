# Runbook: Sign (Documenso e-signature module)

Module `modules/documenso` (README there for the design). This runbook covers provisioning a
tenant, moving a legacy Documenso instance onto it in a cutover window, the local dry run, and
the signing certificate. Placeholders: `<slug>`, `<project>` (the Axle project), `<instance>`
(the shared Cloud SQL instance), `<host>` (the module hostname), `<legacy-host>` (a pre-Axle
hostname whose links must keep working).

## 1. What a tenant needs

| Piece | Where | Who |
|---|---|---|
| WI binding `spoke-<slug>/module-documenso` (hooks) | Terraform `tenant_module_names` += `documenso` | needs-apply PR, human apply |
| Bucket `<project>-<slug>-documenso` (CMEK, versioning, soft delete, CORS for `https://<host>`) and `documenso-<slug>@` with `objectAdmin` on it | Terraform `tenant_documenso = { "<slug>" = { cors_origins = ["https://<host>"] } }` (in the operator-supplied GCP environment root) | needs-apply PR, human apply |
| Certificate for `<legacy-host>` | Terraform `edge_external_hostnames` + the `_acme-challenge` CNAME in the zone that serves it | needs-apply PR, human apply, DNS owner |
| Database and role `documenso_<slug>`, `tenant--<slug>--DOCUMENSO_DB_PASSWORD` | gcloud (section 2) + `sql-hardening.md` Job | operator |
| `tenant--<slug>--DOCUMENSO_{NEXTAUTH_SECRET,ENCRYPTION_KEY,ENCRYPTION_SECONDARY_KEY,SIGNING_P12,SIGNING_PASSPHRASE}` | Secret Manager: generated for a new tenant, copied from legacy for a migrated one | operator |
| `tenant--<slug>--DOCUMENSO_S3_{ACCESS_KEY_ID,SECRET_ACCESS_KEY}` | HMAC key of `documenso-<slug>@` (section 2) | operator |
| Realm client `documenso` (redirect `https://<host>/api/auth/callback/oidc`, web origin `https://<host>`) | fleet `hub/values.yaml` `keycloak.realmBootstrap.tenantRealms` | fleet PR |
| Module entry, pins, `edge.redirects` for `<legacy-host>` | fleet `spokes/<slug>/modules.yaml`, `versions.yaml`, `bootstrap/values/axle-argocd-bootstrap.yaml`, `spokes/<slug>/values.yaml` | fleet PR |

## 2. Provisioning (operator, values never echoed)

```bash
export CLOUDSDK_CORE_PROJECT=<project>
umask 077; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
lbl=axle-managed-by=bootstrap,axle-tenant=<slug>,axle-module=documenso
# database, role, password
openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 40 > "$T/pw"
gcloud sql users create documenso_<slug> --instance <instance> --password="$(cat "$T/pw")"
gcloud sql databases create documenso_<slug> --instance <instance>
gcloud secrets create tenant--<slug>--DOCUMENSO_DB_PASSWORD --replication-policy=automatic --data-file="$T/pw" --labels=$lbl
# session key (a migrated tenant may copy the legacy NEXTAUTH_SECRET instead; a new one only signs users out)
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create tenant--<slug>--DOCUMENSO_NEXTAUTH_SECRET --replication-policy=automatic --data-file=- --labels=$lbl
# HMAC key of the storage-only account (after the Terraform apply); JSON to a 0600 file, one field per secret
gcloud storage hmac create documenso-<slug>@<project>.iam.gserviceaccount.com --format=json > "$T/hmac.json"
jq -j .metadata.accessId "$T/hmac.json" | gcloud secrets create tenant--<slug>--DOCUMENSO_S3_ACCESS_KEY_ID --replication-policy=automatic --data-file=- --labels=$lbl
jq -j .secret "$T/hmac.json" | gcloud secrets create tenant--<slug>--DOCUMENSO_S3_SECRET_ACCESS_KEY --replication-policy=automatic --data-file=- --labels=$lbl
```

A new tenant generates `DOCUMENSO_ENCRYPTION_KEY` and `_SECONDARY_KEY` the same way
(`openssl rand -hex 32`) and a signing certificate (section 6). A migrated tenant copies all
four from the legacy secret (`NEXT_PRIVATE_ENCRYPTION_KEY`, `NEXT_PRIVATE_ENCRYPTION_SECONDARY_KEY`,
`NEXT_PRIVATE_SIGNING_LOCAL_FILE_CONTENTS`, `NEXT_PRIVATE_SIGNING_PASSPHRASE`) with a pipe from
the legacy read straight into `gcloud secrets create ... --data-file=-`: the encryption keys
must be the ones the database was written with.

Then the hardening Job of `docs/runbooks/sql-hardening.md` with `documenso_<slug>` in its lists
(REVOKE CONNECT FROM PUBLIC, owner = `documenso_<slug>`, `REVOKE cloudsqlsuperuser`,
`NOCREATEROLE NOCREATEDB`, `GRANT CONNECT ... TO postgres`, `ALTER SCHEMA public OWNER TO
documenso_<slug>`). No extension step: `pg_trgm` and `pgcrypto` are trusted and the module role
creates them as the database owner (verified in the dry run as a NOSUPERUSER role).

Check before the first sync: every secret has an enabled version
(`gcloud secrets versions list tenant--<slug>--DOCUMENSO_<KEY> --filter=state=enabled`).

## 3. Moving a legacy instance (cutover window)

Preconditions: sections 1 and 2 done, the fleet PR merged, `spoke-<slug>-documenso`
Synced/Healthy on an empty database (verify green except what depends on data), the
certificate for `<legacy-host>` `ACTIVE`.

1. **Pause legacy writes**: legacy `documenso` Deployment at 0 replicas (and the tenant's
   gateway paused, as for the other modules). Nothing signs on either side during the window.
2. **Final dump**, read-only, by the legacy project owner: `tools/migrate/final-delta-export.sh
   <slug> ... --pg <legacy instance>:<documenso db>` (or add the database to the window's
   existing `--pg` list); it prints `DONE sql-exports/<TS>`.
3. **Stage** it where `import-modules.sh` reads: `~/axle-migrate/<slug>/modules/<TS>/documenso.sql.gz`
   (rename `pg/<documenso db>.sql.gz`). Optionally run the dry run on it (section 4): it must end
   `dry run green` and print the same latest Prisma migration as the image supports.
4. **Bucket**: `tools/migrate/export-modules.sh <slug> --only documenso --buckets --execute`
   (legacy bucket -> local stage -> `<project>-<slug>-documenso`, keys unchanged). Compare
   `gcloud storage du -s` of both buckets.
5. **Restore**: `tools/migrate/import-modules.sh <slug> --only documenso --modules
   ~/axle-migrate/<slug>/modules/<TS> --pr` (sanitizes, uploads to the backups bucket, sets
   `restore.fromObject` for one sync) -> merge -> Application runs backup (empty) -> restore
   (logs tables, latest migration, users/envelopes counts) -> rollout (Prisma: "No pending
   migrations" for a same-version dump) -> verify green. Then `--unset --pr` -> merge.
6. **Check**: row counts in the restore hook log equal the dump's; a completed document opens
   from its signing link on `<host>`; `curl -sI https://<legacy-host>/sign/<any>` answers
   `302` to `https://<host>/sign/<any>` once DNS points at the edge (step 7).
7. **DNS**: `<legacy-host>` A record to the edge address (same line as the other legacy names).
8. **Webhooks**: rows restored from legacy point at the legacy receiver; edit or disable them in
   the team settings (README "Webhooks").

Rollback inside the window: DNS back to legacy, legacy `documenso` to 1 replica; the Axle copy
is discarded (`enabled: false`). After the window, legacy stays scaled to zero until the
retirement of the legacy namespace.

## 4. Dry run (operator machine, Docker)

```bash
tools/migrate/documenso-dry-run.sh --dump <legacy.sql.gz> --objects <dir with documenso/ = bucket copy> \
  --tools-image <module-tools image digest>
```

Sanitizes the dump, replays it with the module's `restore.sh` into Postgres 16 (TLS) as a
NOSUPERUSER owner role, compares every table's row count with the dump, boots the pinned image
as uid 1001 on a read-only root, runs `verify/verify.sh` (health, certificate, SSO authorize
URL against a mock realm, S3 list against a local gateway) and fetches every envelope item PDF
through its recipient-token URL. Output carries counts and HTTP codes only.

## 5. Legacy hostname

Signing links embed `NEXT_PUBLIC_WEBAPP_URL` (`https://<host>` on Axle). Links already sent
point at `<legacy-host>`; an axle-spoke `edge.redirects` entry answers them with a 302 at the
load balancer, path and query preserved (`/sign/<token>`, `/d/<token>` direct template links,
download URLs). Serve the module on `<legacy-host>` as a second hostname only if the legacy
instance has API clients POSTing to it or passkeys registered (WebAuthn RP id), which a
redirect cannot carry.

## 6. Signing certificate

`tenant--<slug>--DOCUMENSO_SIGNING_P12` holds the PKCS#12 bundle, base64 or raw (the
ExternalSecret decodes base64). Check it without printing it:

```bash
gcloud secrets versions access latest --secret tenant--<slug>--DOCUMENSO_SIGNING_P12 | base64 -d > "$T/c.p12" 2>/dev/null \
  || gcloud secrets versions access latest --secret tenant--<slug>--DOCUMENSO_SIGNING_P12 > "$T/c.p12"
gcloud secrets versions access latest --secret tenant--<slug>--DOCUMENSO_SIGNING_PASSPHRASE > "$T/pass"
openssl pkcs12 -in "$T/c.p12" -passin file:"$T/pass" -nokeys 2>/dev/null | openssl x509 -noout -subject -enddate
```

A replacement (expired, lost passphrase, or a new tenant): `openssl req -x509 -newkey rsa:2048
-nodes -days 1095 -subj "/CN=<tenant> Sign" -keyout "$T/k" -out "$T/c"`, `openssl pkcs12 -export
-inkey "$T/k" -in "$T/c" -out "$T/c.p12" -passout file:"$T/pass"`, then a new version of both
secrets and a pod restart. Documents sealed earlier keep their old signature; PDF readers show
the new certificate's subject on new ones. A publicly trusted (AATL) certificate is a purchase,
not a module change.

## 7. Troubleshooting

| Symptom | Cause |
|---|---|
| verify `health: ... certificate` not ok, `/api/certificate-status` `isAvailable: false` | wrong passphrase, or the P12 secret neither valid base64 of a P12 nor a raw P12 |
| verify `storage: ... 403 SignatureDoesNotMatch / InvalidAccessKeyId` | HMAC secrets swapped or the key inactive (`gcloud storage hmac list`) |
| verify `storage: ... 403 AccessDenied` | Terraform grant on the bucket missing (apply `tenant_documenso`) |
| verify `sso: ... HTTP 500` and `Requested scopes not supported` in the server log | the realm's discovery document lacks `scopes_supported` (non-Keycloak issuer) |
| uploads fail in the browser with a CORS error | `cors_origins` in `tenant_documenso` does not match `https://<host>` |
| recipients get no e-mail | `mail.enabled` off, or a relay address missing from `mail.relay.cidrs` (platform-mail.md) |
| `[License] Failed to save license file: EROFS` once at start | expected on the read-only root; no license is used |
