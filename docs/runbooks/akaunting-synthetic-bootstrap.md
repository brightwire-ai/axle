# Akaunting synthetic company bootstrap (default-off)

Governed, **default-off** module Job that creates **one** empty synthetic
Akaunting company for U9 isolation testing. It boots Laravel as console and
dispatches upstream `App\Jobs\Common\CreateCompany` (Akaunting 3.1.21). It does
**not** write raw SQL, mutate company id 1, widen permissions, reset passwords,
or edit existing user–company relationships except the attach CreateCompany
already performs for the newly created company.

This runbook does **not** claim live acceptance on any spoke.

## When to use

- Integration API credentials work for reads, but `POST /api/companies` returns
  403, and the local bootstrap admin password is not usable (for example after a
  legacy DB restore).
- Casey has authorized a governed seed/bootstrap Job for synthetic isolation.
- You need an empty company whose name starts with `U9 SYNTHETIC ONLY ` and whose
  email is under `example.com`, without touching the real ledger (company 1).

## Values

Under the module entry (fleet `spokes/<slug>/modules.yaml` / values), set:

| Key | Default | Notes |
|---|---|---|
| `syntheticBootstrap.enabled` | `false` | Renders Job + script ConfigMap only when true; works while the module is **paused** (`module.enabled=false`) |
| `syntheticBootstrap.mode` | `inspect` | `inspect` or `create` |
| `syntheticBootstrap.targetName` | `U9 SYNTHETIC ONLY` | Must start with `U9 SYNTHETIC ONLY ` plus a unique suffix |
| `syntheticBootstrap.targetEmail` | `u9-synthetic@example.com` | Must be `@example.com` |
| `syntheticBootstrap.integrationUserId` | `0` | Existing user with `read-api`; required (`>0`) for `create` |
| `syntheticBootstrap.integrationEmailSha256` | `""` | Required when enabled: `sha256(strtolower(trim(configured EMAIL)))` as 64 lowercase hex. Derive in memory; do not print the email or store it in git/card text |
| `syntheticBootstrap.acknowledgement` | `""` | Must be exactly `SYNTHETIC-ONLY-U9-ISOLATION` when enabled |

Currency is **USD only** (hard-coded in the script). No Terraform or Secret
Manager changes.

## Procedure

1. Derive `integrationEmailSha256 = sha256(strtolower(trim(EMAIL)))` from the
   configured integration credential **in memory** (do not print the email).
2. **Inspect** (paused module is fine): enable with `mode: inspect`, the sha256,
   and the acknowledgement token. Sync. Read the Job log JSON: candidate **user
   ids**, **role names**, `has_read_api`, and `matches_integration_email` (no
   emails/passwords/hashes), company ids, `synthetic_match`, and activity
   **counts** for a matching synthetic company only. Company 1 never contributes
   activity counts. Counts use `allCompanies()->withTrashed()` so a different
   current company cannot hide target documents/contacts.
3. Pick the user id with `matches_integration_email=true` and `has_read_api=true`.
4. **Create**: set `mode: create`, that `integrationUserId`, the same sha256, a
   unique `U9 SYNTHETIC ONLY …` name, `@example.com` email, acknowledgement.
   Sync once. Wrong-user binding fails before mutation.
5. Confirm log `action` is `created` or `idempotent-reuse` with `company_id > 1`.
6. Set `syntheticBootstrap.enabled: false` again after success so the Job stops
   rendering.
7. Point the Akaunting integration / MCP company at the new id through the normal
   credential path (do not print secrets).

## Safeguards and limitations

- **CreateCompany only.** No Eloquent `Company::create` or SQL inserts outside
  that job; no upstream code patches for this path. Config is validated **before**
  Laravel boots.
- **Match:** existing reuse requires **both** `company.name` and `company.email`
  (settings), `enabled`, and `default.currency=USD`. Name-only matches are ignored.
- **Empty means no business activity** on Akaunting 3.1.21 tables `documents`,
  `contacts`, `transactions`, `transfers`, and `reconciliations`. Counts use
  `allCompanies()->withTrashed()->where('company_id', …)` so the Company tenant
  scope cannot hide rows when the current company differs, and soft-deleted rows
  still count. Seeded cash accounts, categories, and currencies are **not**
  treated as activity. Missing expected tables fail closed (`schema_mismatch`).
- **Company 1:** must already exist (so auto-increment cannot choose 1). The Job
  never queries company 1 activity tables; a fingerprint of id/enabled/updated_at
  must stay unchanged across create.
- **Idempotence / post-create:** reuse only if attached + empty + metadata OK.
  After create, the Job requires attach, name/email/currency/enabled match, and
  empty activity. Concurrent creates take a MySQL `GET_LOCK` on a hash of the
  synthetic target (advisory lock only; not a data write).
- **Errors:** known guards emit fixed `error_code` / safe `error` strings.
  Anything else is opaque `runtime_failure` (no PDO/Laravel messages, bindings,
  or stack traces).
- **Mail / debug:** before Laravel boots, the script forces `MAIL_MAILER=array`
  and `APP_DEBUG=false` so CreateCompany events cannot SMTP or log notification
  bodies (even if fleet `mail.enabled=true`). No duplicate `MAIL_MAILER` env key
  in the Job manifest.
- **Rollback:** create runs in an outer DB transaction; on exception the Job
  rolls back and does not delete anything explicitly.
- **Storage:** uses `emptyDir` (not the PVC) so the Job can run while the server
  holds the RWO claim or while replicas are 0. Seed state that matters lives in
  MySQL.
- **Root filesystem:** read-only (bootstrap/cache + storage + `/tmp` emptyDirs).
- **Not covered:** fixing 403 on `POST /companies`, password reset, permission
  grants, bank tokens, or customer ledger data. Plans/limits rely on the image’s
  existing self-hosted Plans overlay.
- **Nested transactions / events:** CreateCompany uses its own transaction and
  fires `CompanyCreated` after it; outer rollback covers DB writes visible to the
  connection, not side effects outside the database.

## Tests

- `modules/akaunting/chart/tests/test_synthetic_bootstrap.php` — fake AppPort
  harness (reject / idempotent / create / rollback), including production adapter
  helpers. The upstream application comparison is review evidence, not a test
  dependency.
- `modules/akaunting/chart/tests/test_synthetic_bootstrap.sh` — default-off
  renders nothing new; enabled inspect/create render Sync wave 5 Job with
  emptyDir storage, read-only root, hook labels, and fail-closed values.
