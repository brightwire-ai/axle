# tools/migrate: legacy spoke -> Axle tenant migration tooling

Operator tooling for moving one tenant from the legacy platform to an Axle spoke. Every tool takes
the tenant slug as its only positional argument; nothing in this directory names a tenant, a
hostname, or a cloud project. Environment-specific values live in the operator-local
`${MIGRATE_HOME}/legacy.env` (default `~/axle-migrate/legacy.env`, never committed) and in the fleet
repo (`spokes/<slug>/*.yaml`). The private migration plan and the per-tenant inventories live in the
fleet repo under `docs/migration/`. Runbook: `docs/runbooks/tenant-migration.md`.

## Rules the tools enforce

- **Legacy is read-only.** `lib/common.sh` routes every legacy call through `legacy_kubectl`
  (verbs get/describe/logs/exec only) and `legacy_exec` (refuses scripts containing rm, mv, cp,
  chmod, chown, tee, mkdir, touch, ln, sed -i, kill, psql, mysql, redirects). Reads used: `cat`,
  `ls`, `find`, `du`, `tar -c`, a read-only sqlite open, `gcloud ... list/describe`,
  `gcloud storage ls/du/rsync` (source side), `kcadm get`. Nothing is written to the legacy cluster,
  Secret Manager, or buckets.
- **No secret value is printed.** Values move through pipes or shell variables only; every log line
  and document passes through `lib/redact.py`. Overlay files are staged locally with mode 0600.
- **Idempotent, logged.** Every run writes a timestamped snapshot under `${MIGRATE_HOME}/<slug>/`
  plus `logs/<tool>-<ts>.log`; `latest` symlinks point at the newest snapshot.
- **Two identities, never mixed.** `legacy <cmd>` runs with the legacy kubeconfig and default gcloud
  profile; `axle <cmd>` with the Axle kubeconfig and profile. `axle_kubectl` recovers from the stale
  GKE auth-plugin cache (Forbidden as the legacy identity) by moving the cache aside.

## Tools

| Tool | What it does | Side effects |
|---|---|---|
| `inventory.sh <slug> [--out md] [--data-counts] [--no-keycloak]` | Read-only inventory: gateway image/version, personas, channels, MCP servers (names), tenant skills with a first-pass keep/drop (from `docs/plan/skill-triage-*.md`), memory footprint, modules, PVCs, databases, buckets, Keycloak realm clients, Secret Manager names, hostnames. Renders `inventory-<slug>.md` | legacy: reads only (kcadm writes its config to the Keycloak pod's /tmp for the duration of the read); `--data-counts` reads customer integration keys and is operator-run |
| `export-state.sh <slug> [--skip-sessions] [--no-upload] [--source legacy\|axle] [--to <gs://\|az:// prefix>]` | Streams state classes 1-3 (+ workspace extra) out of the legacy gateway pod by `tar -c`, extracts to `state/<ts>/tree`, writes `manifest.sha256`/`manifest.json`; class 5 residue is redacted (`lib/redact.py --tree`) and archived to `<backups URL>/legacy/<ts>/` (`tenant_object_url`, `.sha256` sidecars, `lib/objects.sh`). `--source axle` reads an Axle spoke through its sidecar with the source identity (`SOURCE_KUBECONFIG`): PVC trees overlay, workspace, memory, tenant-skills, mempalace (the `mempalace` subPath, kept verbatim) and `runtime/cron` (user crons); sessions and class 4 indexes stay out; manifest `"source": "axle"`; uploads to `--to` or `<backups URL>/migrate/<ts>/` | source: reads; target: bucket or Blob writes |
| `canonical-state.sh <slug> export\|materialize\|split-plan\|dry-run\|apply\|rollback ...` | **Explicit opt-in** bounded `export-stream`/`receive-stream` (no bulk source `/tmp`), materialize (optional `--schema-only`), `split-plan` for Azure-sized CAS batches, initial|three-way merge. See [Canonical state (opt-in)](#canonical-state-opt-in) | source: read-only iterate stream; host: receive/plan/split; target: bounded CAS apply + journal (Chroma SQL apply blocked) |
| `twenty-workspace-rows.sh export\|plan\|apply ...` | **Explicit opt-in** source-only Twenty workspace business-row merge (allowlisted `company`/`person`/`opportunity`/`task`/`taskTarget`). Default apply is dry-run; pass `--yes` for live apply (operator opt-in). Exact `to_jsonb`/`jsonb_populate_record` payloads; insert-only if PK absent (ROW_COUNT-accurate); matching alive → noop; soft-deleted/different → fail-closed; schema/PK/FK contract re-checked under locks. See [Twenty workspace rows (opt-in)](#twenty-workspace-rows-opt-in) | source/target: SELECT via Twenty app PG URL; apply writes only with explicit `--yes` |
| `module-row-delta.sh export\|plan\|apply\|emit-apply ...` | **Explicit opt-in** Planka + Books logical incremental delta. Read-only snapshot, offline plan, dry-run apply unless `--yes`. Preserves target-only rows, updates a shared row only from a three-way base or an explicit resolution hash, and never picks the newest timestamp. See [Planka and Books delta (opt-in)](#planka-and-books-delta-opt-in) | source: read-only node `pg` or PHP PDO stream, no pod file writes; target apply only with `--yes`; `--local` keeps a host `psql`/`mysql` client |
| `migrate-planka-admin-review.mjs [--dry-run\|--apply] [--include-hub-tickets] [--reattach-mixed-labels] [--projects <a,b>]` | Repeatable, idempotent Planka migration (Axle #84): renames legacy `Human Review` lists -> `Admin Review` and `needs-human` labels -> `needs-admin` in-place via `PATCH /api/lists/:id` and `PATCH /api/labels/:id` (and optionally Hub tickets `Needs Human`/`Human Review` -> `Needs Admin`). Preserves all Planka IDs, card positions, history, attachments, and active claims; holds mixed boards without destructive merges or deletes; skips `[ARCHIVED...]` boards. See [Planka Admin Review & needs-admin migration](#planka-admin-review--needs-admin-migration) | `--dry-run` (default): 0 writes; `--apply`: in-place PATCH renames only (2nd run is a 0-write no-op) |
| `export-modules.sh <slug> [--execute] [--pvc] [--realm] [--buckets] [--only ...] [--source legacy\|axle] [--to <url>] [--domain-map <old>=<new>]` | Plans (default) or runs module data exports: pg_dump/mysqldump over exec from a source pod that has the client and the DSN (legacy: probed, else the `gcloud sql export` and one-off-Job alternatives; `--source axle`: modules from the source fleet's `modules.yaml`, Axle database names, else the newest module PreSync backup object), PVC tar streams, Keycloak realm read (client secrets stripped; group members) plus `realm-values.yaml` (`lib/realm-to-values.py`: the target `tenantRealms[]` entry), bucket copy source -> local -> target (`gcloud storage rsync` or `azcopy sync --put-md5`) with a name/MD5 comparison in `buckets/<purpose>/verify.json`; dumps archived with `.sha256` sidecars | source: reads; target: bucket or Blob writes |
| `convert-overlay.py <slug> [--dm-open]` | Legacy `openclaw.json` + `*.local.json5` -> Axle overlay (`entries` roster, `${ENV}` bot-token placeholders, a `default` account -> `main` route binding, `--dm-open` rewrites `dmPolicy: pairing` to `open`, governed-gateway MCP entries), department pack skeleton (personas with tools allow/deny, identity files redacted), `values-fragment.yaml`, `secrets-map.tsv`, `report.md` | local only |
| `provision-spoke.sh <slug> [--display ..] [--profile ..] [--budget ..] [--commit] [--provider gcp\|azure] [--tf-outputs <json>]` | Renders `spokes/<slug>/{values,modules,pulse-values,egress-allowlist}.yaml` from the reference spoke + inventory + fragment; appends roster, bootstrap tenants, hub `controlApi.tenants`, `tenantRealms`, `governedGateway.tenants`, `mcp.servers.*.tenants`; writes `provision-<slug>.md` (secret names to mint/copy, Terraform step, order of operations). `--provider azure`: `tenant.azure.{clientId,pulseClientId}`, `secrets.azure.*`, module `tenant.azure.clientId` and `az://` backup/Pulse containers from `terraform output -json` (`--tf-outputs`), no `gsaEmail` | fleet checkout only (PR by the operator) |
| `secrets-copy.sh <slug> [--execute] [--from-overlay] [--provider gcp\|azure] [--exclude <ERE>]...` | Copies legacy Secret Manager versions to the mapped Axle names from `secrets-map.tsv`; bot tokens come from the exported overlay. `--provider azure`: source Axle Secret Manager (`SOURCE_CLOUDSDK_CONFIG`) -> the tenant Key Vault (A1 names) for `int--*--<slug>--*`, `TENANT_MSTEAMS_*`, `TWENTY_MICROSOFT_*` only; `--exclude` leaves out names the target owns itself (a Terraform-created Teams bot) or of modules it does not run | Axle Secret Manager or Key Vault writes; values never printed |
| `mint-tenant-secrets.sh <slug> [--modules ..] [--budget ..] [--provider gcp\|azure] [--skip-databases] [--dry-run]` | Mints the tenant's Axle-side secrets idempotently (provision-<slug>.md "create/mint" list): Cloud SQL role + database per opted-in module with the password in `tenant--<slug>--<MODULE>_DB_PASSWORD`, random gateway/MCP/Pulse/module secrets (existing names such as legacy copies are kept), LiteLLM virtual keys (`tenant-<slug>`, `tenant-<slug>-chat`; fleet model allowlist + embedding model, tenant budget), the MCP token hash in `platform--governed-gateway--TENANT_TOKENS`, the Control API tenant record and tenant token. `--provider azure`: no gcloud; roles and databases with `psql`/`mysql` as the Flexible Server administrator (verify-full / VERIFY_IDENTITY against `AXLE_DB_CA`; MySQL `'<user>'@'%' REQUIRE SSL` on a server with `require_secure_transport` ON), every secret in Key Vault under the plan unit A1 names (`AXLE_AZURE_PREFIX`, `AXLE_PG_HOST`, `AXLE_MYSQL_HOST`; header of the script). `--skip-databases` (plan unit A16d; the fleet install's `tools/install/tenants.sh`): no roles or databases (Terraform and `gen-sql-prepare.py --roles` own them), so no `psql` and no database settings. Bearer tokens reach curl as a config file on a pipe, never on its argv | Axle: Cloud SQL or Flexible Server, Secret Manager or Key Vault, LiteLLM and Control API writes; values never printed |
| `gen-sql-prepare.py <slug> <module,...> [--provider gcp\|azure] [--host <host>] [--admin <login>] [--ca-file <pem>] [--out <file>]` | Renders the one-off hardening Job of `docs/runbooks/sql-hardening.md` for the tenant's module databases (REVOKE CONNECT FROM PUBLIC, owner = module role, CREATEROLE/CREATEDB revoked) plus the extensions Twenty and rag-api need, created by the administrator inside a `GRANT <role> TO <admin>` / `REVOKE` bracket (a plain `\connect` after the hardening is denied). gcp: Cloud SQL as `postgres`, cloudsqlsuperuser revoked from the module roles. azure: Flexible Server as the server administrator (`azure_pg_admin` member, no superuser), `PGSSLMODE=verify-full` against the CA bundle (ConfigMap in the output), no cloudsqlsuperuser lines. `--platform --provider azure` (plan unit A9, no slug or modules): the login roles `keycloak`, `litellm`, `control_api` of the Terraform-created platform databases, passwords from the platform vault through an ExternalSecret into psql variables, then the same hardening (docs/runbooks/azure-foundation.md "Platform databases"). `<slug> <modules> --provider azure --roles` (plan unit A16d): the tenant's login roles of the Terraform-created module databases, passwords from Secret `sql-prepare-<slug>-roles` (the caller copies them from the tenant vault, which the platform store cannot read) into psql variables, then the same hardening; akaunting adds a `mysql` container (`--mysql-host`) for `'<role>'@'%' REQUIRE SSL` with ALL on its own database. Apply in the platform namespace, wait, read the logs, delete | renders a file only; the Job is operator-applied |
| `crons-import.sh <slug> [--repo <path>] [--dry-run] [--prune]` | Converges the spoke gateway's standing cron jobs to `crons.yaml` at the root of the tenant content repository (owner persona, schedule, timeout, lane, necessity, message) by `declarationKey`: add / edit / disable undeclared jobs under the tenant prefix (`--prune` removes them); every job isolated, light-context, `--no-deliver` unless a channel target is declared (`lib/crons-plan.py` validates and plans; argv reaches `openclaw cron` without shell interpolation) | Axle: `kubectl exec` into the gateway container (cron store writes) |
| `documenso-dry-run.sh --dump <legacy.sql.gz> [--objects <dir>] [--tools-image <ref>]` | Local Docker dry run of the Documenso module restore: sanitize, `modules/documenso/migrations/restore.sh` into Postgres 16 (TLS) as a NOSUPERUSER owner role, per-table row counts vs the dump, the pinned image on a read-only root, `verify/verify.sh` (mock realm, local S3 gateway over the bucket copy), every envelope PDF through its recipient-token URL (`docs/runbooks/documenso.md` 4) | local only |
| `final-delta-export.sh <slug> --project <id> --bucket gs://<b> --pg <inst>:<db>[,..] [--mysql <inst>:<db>[,..]] [--archive <inst>:<db>[,..]]` | Cutover-day final delta of one tenant's module databases from the legacy project, run by the legacy project owner (Cloud Shell) inside the window: `gcloud sql export sql --offload` per named database into `<bucket>/sql-exports/<TS>/<slug>/{pg,mysql}/`, the layout `import-modules.sh` reads; prints `DONE sql-exports/<TS>`. Names no tenant; the fleet cutover runbook carries the one line with the values | Legacy: writes one object per database in the legacy bucket (human-run) |
| `import-state.sh <slug> [--dry-run] [--restart] [--no-overlay] [--provider gcp\|azure] [--fleet-dir <dir>] [--from-backup <url>\|latest]` | Stages the PVC layout, runs a digest-pinned one-off Job co-located with the gateway pod (pod affinity on GKE, node affinity on AKS; the PVC is RWO; the sidecar's /state is read-only outside overlay/tokens), streams the tar in, verifies with `sha256sum -c` inside the pod, deletes the Job; optional `restart` directive through the Control API (hub token from Secret Manager or Key Vault). An `--source axle` snapshot lands at the same PVC paths (live palace stays live, user crons); `--from-backup` restores a sidecar `state-*.tar.gz` verified against its `.manifest.json` sha256; tools image from the target fleet | Axle: Job in `spoke-<slug>`, PVC writes |
| `relabel-legacy-memory.sh <slug> [--dry-run] [--date YYYY-MM-DD] [--reindex]` | Once per tenant after `import-state.sh` (customer tenants: cutover day): in every persona workspace on the Axle spoke moves the carried `MEMORY.md` -> `legacy/MEMORY-legacy.md` and `memory/` -> `legacy/memory/`, prepends the two-line LEGACY banner to every legacy markdown file, writes a fresh short `MEMORY.md` (first line points at `ENVIRONMENT.md`, links `legacy/`), recreates an empty `memory/`, prepends the Axle preamble to a legacy `AGENTS.md` (and drops the kubectl artefact line). Idempotent (`legacy/.relabelled`); the palace stays `mempalace/palace-legacy`. Pair with the fleet value `gateway.memory.search.extraPaths: [legacy]` (runbook agent-memory 9.2) | Axle: `kubectl exec` into the gateway container (workspace writes); report in `relabel/relabel-<ts>.json` |
| `redact-memory-sweep.sh <slug|hub> [--apply] [--compare-secrets] [--no-reindex]` | Credential sweep of the persona workspaces on the Axle gateway volume: streams `workspace/**/*.md`, `legacy/**`, `legacy-hub/**`, `legacy-*/**` (text only; binaries, sqlite skipped) out by `tar` into a shredded local temp dir, runs gitleaks (the CI container, `lib/gitleaks-sweep.toml`) plus the class-5 regex set (`lib/redact.py`), reports matches by rule/file/line/first 4 characters (never a value). `--apply` rewrites them in place as `[redacted:<rule>]` (files changed since the export are skipped), appends file/line/rule to `workspace/.redaction-log`, re-runs `openclaw memory index --force` per agent. `--compare-secrets` says which Axle Secret Manager secret NAMES hold a matched value (sha256 comparison; rotate those). Run at every import and at cutover (runbook agent-memory 9.6) | Axle: `kubectl exec` into the gateway container (workspace writes with `--apply`); report in `sweep/sweep-<ts>.txt`, log in `sweep/sweep-<ts>.log.tsv` |
| `carry-persona-state.sh <slug> --from <old> --to <new> [--apply] [--break-stale-lock]` / `<slug> --park <id> [--apply]` | Break-glass, ticketed, human-run: the one-time state carry of a persona rename (hub-agents runbook, "Persona rename: governance to reviewer (RS40)"). Needs exactly one Ready gateway pod, reads the live roster (`openclaw agents list --json`) and refuses while it still names `<old>`; then streams `lib/carry_persona_state.py` into the gateway container. Copies, never moves: `workspace/<old>/memory/**` -> `workspace/<new>/memory/**`, `USER.md` when absent, and a verbatim, not-loaded archive under `workspace/<new>/legacy-<old>/` (charter files, workspace skills, the agent's Workshop skills); the owner-bound SQLite agent store, `ENVIRONMENT.md`, dot-entries and symlinks stay behind. Refuses unless `workspace/<new>` carries the pack identity marker and has no `BOOTSTRAP.md`, and while the overlay roster lists `<old>`. Idempotent (sha256 manifest, three-way rule, conflicts archived, never overwritten), atomic writes, O_EXCL lock (`--break-stale-lock`, carry mode only, removes one older than 1 hour left by a killed run; until then carry and park exit 6). `--park` (rollback only) renames a never-registered seeded `workspace/<id>` to `workspace/.parked-<id>-<ts>`. Dry-run by default. Offline tests: `python3 -m unittest -v tools/migrate/tests/test_carry_persona_state.py` | Axle: `kubectl exec` into the gateway container (workspace writes with `--apply`); summary in `carry/<ts>.json` (paths, sizes, sha256 prefixes, counts; never contents) |
| `import-modules.sh <slug> [--modules <ts-dir>] [--only ...] [--pvc] [--pr] [--unset] [--provider gcp\|azure] [--fleet-dir <dir>] [--repo <owner/name>]` | Sanitizes each dump (`lib/sanitize-dump.py`: strips `\restrict`, GRANT/REVOKE, OWNER TO, `\connect`, CREATE DATABASE / `USE`; nulls rag chunk vectors so the corpus is re-embedded on Axle, and declares `chunks.embedding` at the target entry's `embedding.dimensions` so the rag-api schema hook accepts the restored table), uploads it with a `.sha256` sidecar to the target backups URL (`gs://` or `az://`, `lib/objects.sh`) and sets `restore.fromObject` on the module entry (the module chart's own restore hook verifies the sidecar and replays it as the module identity; the pod template carries `axle.dev/restore-object`, so the server rolls onto the restored schema); Akaunting gets `database.prefix` from the dump; PVC tar stream into the module pod; second run `--unset`; `--repo` pushes the branch and opens the PR in that fleet repository | fleet checkout, target bucket or Blob, module pod PVC |
| `mm-openid-map.sh <slug> [--realm-only] [--write]` | Prints the `authLink` block for the tenant's Mattermost entry: restored Mattermost accounts (`mmctl --local user list` through exec; `--realm-only` when exec is not permitted) matched by e-mail to the tenant realm's users (Keycloak admin API, password through a pipe) -> `<e-mail>: <sub>`; `--write` patches `spokes/<slug>/modules.yaml`. The module's auth-link hook does the database change inside the tenant (runbook tenant-migration, "Mattermost OpenID linking at cutover") | Axle: Keycloak admin read, module pod exec (read-only); fleet checkout with `--write` |
| `test-spoke.sh <slug> [--fleet-doc] [--skip-recall] [--data-counts] [--parity] [--provider gcp\|azure] [--fleet-dir <dir>]` | Verification suite (Argo, gateway health, sidecar telemetry, roster, overlay, Mattermost route bindings, sha256 parity, memorySearch index, recall test through chat completions, skill list, exec denied, MCP through the governed gateway, modules SSO/verify/data counts, Pulse, LiteLLM key, backup object, audit stream, secrets) -> `tests/test-<slug>-<ts>.md`; tokens from Secret Manager or Key Vault, objects through `lib/objects.sh`; `--parity`: `lib/data-counts.sh` on the source spoke and on the target -> `tests/parity-<ts>.json` | Axle reads + port-forwards |
| `teams-verify.sh <slug> [--no-cluster] [--fleet-doc] [--fleet-dir <path>] [--provider gcp\|azure]` | Pre-cutover check of the Microsoft Teams bot path (`docs/plan/msteams-bots-plan.md`): fleet values carry the channel, the three `TENANT_MSTEAMS_*` keys and the Bot Framework egress hosts; the Secret Manager or Key Vault entries exist and are GUID-shaped (and whether the bot's Entra app is the Graph MCP server's, by hash); `https://<tenant.hostname>/api/messages` answers the unsigned Bot Framework probe with 401 (503 = LB backend unhealthy, 403 = channel off); HTTPRoute, Service port, HealthCheckPolicy (GKE or AGC by edge flavour; none on NGF), gateway env names, ExternalSecret and the plugin's start line. Prints the exact Azure Bot messaging endpoint to set -> `tests/teams-<slug>-<ts>.md` | Axle reads; no Azure, Secret Manager or Kubernetes writes |
| `rag-reindex.sh <slug> [--model ..] [--dimensions ..] [--pr] [--repo ..]` / `--drop --yes` / `--unset` / `--status` | The once-per-spoke embedding switch of `modules/rag-api/migrations/migrate.md` (Azure: `text-embedding-3-large` at 1,536 dimensions, A10 decision): renders `embedding.*` + `indexer.forceReindex` in the rag-api entry and `gateway.memory.search.model` in the spoke values, drops `chunks` as the module role through the rag-api pod right before the merge, turns the forced re-index off afterwards | fleet checkout; target rag-api database (`--drop`) |
| `rag-eval.sh <slug> --provider azure --map gs://bucket/=az://account/container/ [--apply --baseline-mrr <source>] [--mode hybrid] [--rerank]` | After re-index: validate every gold reference, remap expected sources using the verified bucket-copy prefix map, then record a parity run. Dry-run by default; missing connector documents abort the entire remap. Preserve questions; never reseed to hide stale references. Compare the same set and search/rerank mode; n>0, stale=0, errors=0, target MRR ≥ source MRR. | target rag-api database |

Library: `lib/common.sh` (identities, guards, Secret Manager and Key Vault helpers, the target provider, the
source Axle identity `src`/`src_kubectl`, `tenant_object_url`, `fleet_pr`), `lib/objects.sh` (operator-side `gs://`
and `az://` copies, sync, listing, MD5 verification, `.sha256` sidecars), `lib/realm-to-values.py`,
`lib/yaml-set.py` (comment-preserving scalar edits of fleet values), `lib/redact.py`,
`lib/json5-tool.js` (JSON5 parse/redact/write; needs a `json5` module on `NODE_PATH`, an OpenClaw
install has one), `lib/render-inventory.py`, `lib/data-counts.sh`, `lib/gateway-rpc.mjs` (OpenClaw
RPC client for `agents.list`).

## Order per tenant

```
inventory.sh <slug>                         # read-only; renders inventory-<slug>.md
export-state.sh <slug>                      # classes 1-3 staged, class 5 redacted + archived
export-modules.sh <slug> --pvc --realm --buckets [--execute]   # plan, then the coordinator-approved reads
convert-overlay.py <slug>                   # overlay + department pack skeleton + secrets map
provision-spoke.sh <slug> --commit          # fleet PR (after the Terraform tenant_slugs PR is applied)
mint-tenant-secrets.sh <slug>              # DB roles/databases, random secrets, LiteLLM keys, gateway hash, Control API token
gen-sql-prepare.py <slug> planka,rag-api   # hardening Job (+ extensions) for those databases -> kubectl apply/wait/logs/delete in platform
secrets-copy.sh <slug> --execute --from-overlay
import-state.sh <slug> --restart
relabel-legacy-memory.sh <slug> --dry-run && relabel-legacy-memory.sh <slug>   # internal tenant now; customers on cutover day
redact-memory-sweep.sh <slug> && redact-memory-sweep.sh <slug> --apply --compare-secrets   # report, then redact in place (every import, again at cutover)
import-modules.sh <slug> --pr   ...  import-modules.sh <slug> --unset --pr
test-spoke.sh <slug> --fleet-doc
```

Moving an Axle spoke between installations (GKE to AKS: plan unit A12) is the same chain with `--source axle`
and `--provider azure`; the step-by-step runbook with every invocation is `docs/migration/azure-spoke-migration.md`.

### Canonical state (opt-in)

`export-state.sh --source axle` still excludes `*.sqlite` and `runtime/agents`. Use `canonical-state.sh`
only when closing that gap for a live Axle→Axle move. It never raw-copies live SQLite/WAL, never
checkpoint/VACUUM on source, never prints raw row payloads on stdout, and never exports credentials,
tokens, auth profiles, devices, delivery queues, crons, worker placements, standing intents, FTS/vec
indexes, or embedding caches. Bundle dirs are `0700`, files `0600`.

**Canonical subset (schema-classified, fail-closed on unknown tables/families):**
- `runtime/agents/*/agent/openclaw-agent.sqlite` — sessions/history/origins. Raw
  `transcript_events` / session windows / origins stay canonical.   `session_transcript_active_events`
  is a **v6 archive-only** derived local projection (`archiveSince: 6`; PK `(session_id, active_position)`, FK →
  `transcript_events`; `message_position` / `context_eligible` rebuilt by runtime). Export retains
  provenance under `archive/`; never merge/apply; preserve the native Azure view untouched.
  Historical immutable v5 bundles may still list it under `tables/` (readonly repair accept);
  live merge/materialize remain current `tool_version` only.
  `session_pending_inputs` remains archive-only (inert history; never applied as executable work).
- `runtime/state/openclaw.sqlite` — user profiles/preferences/identities/groups are canonical.
  `session_state_events` / `session_state_heads` / `session_upstream_links` are **archive-only**
  (retained operational signal/routing/scan watermarks — not conversation history; like
  `memory-host.events`/`event-cursors`). Export inert; never live-merge/apply into another instance.
  **Archive export identity vs repair inputs (tool_version 6):** live `export` / `export-stream`
  record `session_state_events` under `archive/` with physical `pk=[sequence]`, `skipColumns=[]`
  (full row hashed) so nullable `dedupe_key` operational rows never collapse. Logical TABLE_SPEC
  remains `pk=[dedupe_key]`, `skipColumns=[sequence]`, `requirePk=true` for legacy cleanup.
  `plan-control-cleanup` accepts **only** that portable repair layout on B0/A1 (its sole purpose
  is undoing the old v4 wrong import); physical-sequence archives fail closed rather than mixing
  indexes. Readonly old portable archives remain readable; upgrades preserve original table
  metadata/hashes. Fully pruned heads (`pruned_max_sequence >= last_sequence`) are durable
  watermarks, not integrity errors. Devices/auth/queues/crons/worker placement stay known-excluded.
- MemPalace `knowledge_graph.sqlite3` + `logstream.sqlite3` — logical rows.
- MemPalace `chroma.sqlite3` — logical parity on `collection_name + embedding_id + metadata/doc`
  (read-only SQLite; no `PersistentClient`). Equal logical content is a proved no-op even when
  physical UUIDs/seq/HNSW differ. **Changed** docs still require the MemPalace/Chroma owning API;
  no SQL writes into backing index tables. Blocker remains typed for real deltas.

**Size note:** marketing `transcript_events` alone is ~566MB *before* JSON encoding; V8 max string
~512MiB. Never write whole-table `rows[]` JSON or `JSON.stringify` a whole plan/ops array.
Use `export-stream` (iterate + sync NDJSON) → `receive-stream` which writes **metadata JSON +
`<table>.rows.jsonl`** (loadBundle accepts JSONL or legacy `rows[]`). Host plans use
**`plan-jsonl-v1`** (`ops.jsonl` + header); `apply` refuses unbounded `ops_file` plans — run
`split-plan` on the host and apply bounded `batch-*.json`. Stream payloads must not reach card logs.

Exact local / Azure-rehearsal invocations (fixture-tested; lead verifies live). Source exports only —
live export stages helper+`canonical-families.json` into a unique `/tmp/canonical-state-export.*`
then streams stdout through kubectl (never bulk source bundle; never shared `/tmp/canonical-bundle`):

```bash
# 1) Export source watermark via bounded stream (local or live GKE read-only)
tools/migrate/canonical-state.sh <slug> export --label source --local-root /path/to/gke-state-clone \
  --out ~/axle-migrate/<slug>/canonical/S0
# live (kubectl stdout → private receive-stream on Mac):
tools/migrate/canonical-state.sh <slug> export --label source
# equivalent Node:
node --experimental-sqlite tools/migrate/lib/canonical-state.mjs export-stream --root <state> --label source \
  > ~/axle-migrate/<slug>/canonical/S0.ndjson
node --experimental-sqlite tools/migrate/lib/canonical-state.mjs receive-stream \
  --out ~/axle-migrate/<slug>/canonical/S0 < ~/axle-migrate/<slug>/canonical/S0.ndjson

# 2a) Schema-only empty Azure clone from verified DDL (does not read row files)
tools/migrate/canonical-state.sh <slug> materialize --schema-only \
  --source ~/axle-migrate/<slug>/canonical/S0 \
  --out ~/axle-migrate/<slug>/canonical/azure-schema-clone
# 2b) Full logical rehearsal clone on host (DDL+rows; never raw SQLite copy)
tools/migrate/canonical-state.sh <slug> materialize \
  --source ~/axle-migrate/<slug>/canonical/S0 \
  --out ~/axle-migrate/<slug>/canonical/azure-rehearsal-clone

# 3) Initial bootstrap dry-run against real Azure clone (or rehearsal). Shared PK conflicts stay queued.
tools/migrate/canonical-state.sh <slug> dry-run --mode initial \
  --source ~/axle-migrate/<slug>/canonical/S0 \
  --local-target /path/to/azure-state-clone

# Optional: after private review, explicit preserve-target resolutions (never blanket ignore-conflicts)
# resolution.json: {tool,tool_version,resolutions:[{store,table,pk,action:"preserve-target",reason,
#   expected_source_hash,expected_target_hash}]} — also for files: store="files", table="file", pk=[relpath].
tools/migrate/canonical-state.sh <slug> dry-run --mode initial \
  --source ~/axle-migrate/<slug>/canonical/S0 \
  --local-target /path/to/azure-state-clone \
  --resolution ~/axle-migrate/<slug>/canonical/resolution.json
tools/migrate/canonical-state.sh <slug> apply --mode initial --yes \
  --source ~/axle-migrate/<slug>/canonical/S0 \
  --local-target /path/to/azure-state-clone \
  --resolution ~/axle-migrate/<slug>/canonical/resolution.json

# 4) After bootstrap green: real B0 snapshots, then three-way passes
tools/migrate/canonical-state.sh <slug> export --label baseline --local-root /path/to/azure-state-clone \
  --out ~/axle-migrate/<slug>/canonical/B0
tools/migrate/canonical-state.sh <slug> export --label source --local-root /path/to/gke-state-clone \
  --out ~/axle-migrate/<slug>/canonical/S1
tools/migrate/canonical-state.sh <slug> dry-run \
  --baseline ~/axle-migrate/<slug>/canonical/B0 \
  --source   ~/axle-migrate/<slug>/canonical/S1 \
  --local-target /path/to/azure-state-clone
# Host planning → split into ≤8MiB CAS plans (FK order preserved; oversized single op fails closed)
node --experimental-sqlite tools/migrate/lib/canonical-state.mjs merge \
  --baseline ~/axle-migrate/<slug>/canonical/B0 \
  --source ~/axle-migrate/<slug>/canonical/S1 \
  --target-root /path/to/azure-state-clone \
  --out ~/axle-migrate/<slug>/canonical/plan.json
tools/migrate/canonical-state.sh <slug> split-plan \
  --plan ~/axle-migrate/<slug>/canonical/plan.json \
  --out ~/axle-migrate/<slug>/canonical/plan-batches \
  --max-bytes $((8*1024*1024))
# Azure: apply each batch-*.json with bounded NODE_OPTIONS heap + per-batch journal;
# reverse-order CAS rollback using split manifest batch order/checksums (lead executes).

tools/migrate/canonical-state.sh <slug> apply --yes \
  --baseline ~/axle-migrate/<slug>/canonical/B0 \
  --source   ~/axle-migrate/<slug>/canonical/S1 \
  --local-target /path/to/azure-state-clone \
  --journal ~/axle-migrate/<slug>/canonical/journal-S1

# CAS rollback of completed stores (refuses if after_hash drifted or later FK children appeared)
tools/migrate/canonical-state.sh <slug> rollback --yes \
  --journal ~/axle-migrate/<slug>/canonical/journal-S1 \
  --local-target /path/to/azure-state-clone

# In-pod Azure (after independent rehearsal + green merge). Stage helper+families beside each other:
CANONICAL_FAMILIES_JSON=/path/to/canonical-families.json \
  node --experimental-sqlite /path/to/canonical-state.mjs merge \
    --mode initial --source /tmp/S0 --target-root /home/node/.openclaw --resolution /tmp/resolution.json
```

**Writer safety:** inserts are `INSERT` only; updates are `UPDATE` of non-PK columns. Never
DELETE+reinsert on normal merge apply. Apply validates plan tool/version, family/table allow-list, schema
fingerprint under the store transaction, `op.pk == row pk`, payload hashes, and path/symlink safety
before writes. CAS-matches `expected_target_hash` (including absent). Dry-run never changes the target.
Default `export-state.sh` / import tools stay unchanged. `entry_valid` remains a derived skip
(never force-valid / bypass triggers).

### Archive policy upgrades (v4/v5 → current) + control cleanup

```bash
# Legacy v4 or v5 → current TOOL_VERSION: verify original row hashes, reclassify
# archive-only tables (control-plane + active projection) into archive/, strip
# session_nodes.entry_valid. Original bundle left immutable. Aliases:
#   upgrade-legacy-v4 | upgrade-legacy-v5 | upgrade-legacy --from 4|5
node --experimental-sqlite tools/migrate/lib/canonical-state.mjs upgrade-legacy-v4 \
  --bundle ~/axle-migrate/<slug>/canonical/S0-v4 \
  --out   ~/axle-migrate/<slug>/canonical/S0-v6
node --experimental-sqlite tools/migrate/lib/canonical-state.mjs upgrade-legacy-v5 \
  --bundle ~/axle-migrate/<slug>/canonical/S0-v5 \
  --out   ~/axle-migrate/<slug>/canonical/S0-v6

# Narrow cleanup plan (host): delete only previously imported control-state rows that are
# present in frozen B0, absent from A1 pre-import, and whose current target afterimage still
# matches the imported source — or heads with audit_reason=native_prune_only_drift
# (only pruned_max_sequence/updated_at monotonic; last_sequence + identity exact).
# Refuse heads whose last_sequence now addresses a non-B0/native event. Pruned source events
# are already_clean (never recreated). Fail-closed on watch_cursor / preserved-head / FK deps.
# Never resets sqlite_sequence; never touches agent history/profiles/dreaming/KG; no notices.
node --experimental-sqlite tools/migrate/lib/canonical-state.mjs plan-control-cleanup \
  --b0 ~/axle-migrate/<slug>/canonical/source-B0-v5 \
  --a1 ~/axle-migrate/<slug>/canonical/A1-preimport \
  --target-root /path/to/azure-logical-clone \
  --out ~/axle-migrate/<slug>/canonical/cleanup-plan.json
# Bound on host, then apply only after PR green/merged + lead review:
node --experimental-sqlite tools/migrate/lib/canonical-state.mjs split-plan \
  --plan ~/axle-migrate/<slug>/canonical/cleanup-plan.json \
  --out ~/axle-migrate/<slug>/canonical/cleanup-batches \
  --max-bytes $((8*1024*1024))
node --experimental-sqlite tools/migrate/lib/canonical-state.mjs apply \
  --plan ~/axle-migrate/<slug>/canonical/cleanup-batches/batch-000.json \
  --target-root /path/to/azure-logical-clone \
  --journal ~/axle-migrate/<slug>/canonical/cleanup-journal
# Idempotent replay (0 deletes) + CAS rollback of a batch journal:
node --experimental-sqlite tools/migrate/lib/canonical-state.mjs apply \
  --plan ~/axle-migrate/<slug>/canonical/cleanup-batches/batch-000.json \
  --target-root /path/to/azure-logical-clone \
  --journal ~/axle-migrate/<slug>/canonical/cleanup-journal-replay
node --experimental-sqlite tools/migrate/lib/canonical-state.mjs rollback \
  --journal ~/axle-migrate/<slug>/canonical/cleanup-journal \
  --target-root /path/to/azure-logical-clone
```

**Cleanup plan fields (exact):** `tool`, `tool_version`, `command="plan-control-cleanup"`,
`mode="cleanup-control-state"`, `ok`, `planned_at`, `store_fingerprints`, `summary`
(`delete`, `skipped`, `dependency_blockers`, `native_prune_only_drift`, `by_table`), `ops[]` with
`action="delete"`, `cleanup_control_state=true`, `family="openclaw-state"`, `store`, `table`,
`pk`, `expected_target_hash` (current physical CAS), `source_payload_hash`, `local_sequence`
(events; metadata only), `schema_fingerprint`, optional `audit_reason="native_prune_only_drift"`;
heads also require `expected_last_sequence_event={sequence,dedupe_key,physical_hash}` (nulls =
absence) for TOCTOU CAS under BEGIN IMMEDIATE; forged heads without it are refused. Same-pair
non-B0 events at `last_sequence` skip the head; foreign-session events at that coordinate do not
block head cleanup (foreign event retained unless independently B0∖A1 eligible). Any native
`session_watch_cursors` row whose `target_session_key` or `watcher_session_key` equals a cleanup
head's `session_key` fail-closes that head (and sets `plan.ok=false` so apply runs none); cursors
are never deleted/updated. Apply receipts count `deletes` separately from `updates` (only after
COMMIT; replay 0). Plus `skipped[]`
(reasons include `already_clean`, `present_in_a1_baseline`, `last_sequence_changed`,
`head_last_sequence_points_to_non_b0_event`, `target_diverged_from_imported_source`,
`dependency_fail_closed`), `dependency_blockers[]`, `conflicts[]`, `note`. Saved plans use
`plan-jsonl-v1` (`ops.jsonl`, optional `skipped.jsonl` / `dependency_blockers.jsonl`).

**Merge rules:** `initial` = insert-only; conflicts remain queued unless an explicit resolution
manifest says `preserve-target` with matching source/target hashes. `three-way` preserves target-only
work; explicit `preserve-target` is allowed **only** for mutable `dual_edit` (immutable history forks,
source deletes, and other three-way conflict reasons refuse even with matching hashes). JSON tuple
PKs; unknown families/tables fail closed. Idempotent second apply inserts zero rows.

**Journal / recovery:** per-store `pending` → `pending_commit` (durable intent before SQLite COMMIT) →
`committed` / `uncertain` / `rolled_back`. Images record `before_hash` + `after_hash`. Rollback
CAS-checks current == `after_hash`, refuses later FK children / concurrent edits, uses deferred FK
checks and reverse dependency order for batch rows only. Files: hex-encoded intents; insert rollback
only if unchanged; update restore only if after hash matches. Failed stores are never counted as
committed. Multi-store atomicity is impossible; `completed_stores` + statuses are authoritative.

**API blocker (Chroma deltas only):** when logical canonical hashes differ, import remains blocked
pending MemPalace/Chroma collection add/upsert. Equal logical content (evidence: 141 docs,
`cbfd03cb…` on GKE/AKS) is a no-op. No claim of automatic startup index rebuild without runtime proof.

Offline tests: `python3 -m unittest -v tools.migrate.tests.test_canonical_state`.

Cutover (DNS repoint of the legacy hostnames, certificates, pausing the legacy gateway) is a
human step described in the fleet plan; none of these tools performs it.

## Dry run against the canary

The canary is the roster's canary spoke (`roster.yaml` `canary`; since ADR-007 the hub's demo tenant, not a
tenant named `canary`). With `<canary>` = that slug, `export-state.sh <canary> --source axle && convert-overlay.py <canary> &&
import-state.sh <canary> && test-spoke.sh <canary> --fleet-doc` exercises the whole pipeline without touching the
legacy cluster (round trip of the spoke's own state; the parity check must report 0 missing / 0 mismatched). The
same run against the former `canary` spoke works until it is decommissioned (`docs/plan/canary-consolidation-plan.md`).

### Operator sizing for canonical migration

Run large-bundle planning and splitting on the operator host, which holds decoded row objects in RAM.
For a multi-gigabyte export, allocate an appropriate host heap, for example
`NODE_OPTIONS=--max-old-space-size=32768`; do not run that planning heap in a gateway container.
Source export streams records with a 256 MiB heap ceiling and no bulk source temporary bundle.
Apply refuses JSONL parent plans and inline merges larger than 64 MiB before loading their payload.
Use `split-plan` on the host, then apply only checksum-verified bounded batches on Azure with a
bounded heap. A 629 MB synthetic row file was streamed under a 64 MiB heap and its 100 batches
applied under a 256 MiB heap, with an idempotent zero-insert/zero-update replay.

Known empty runtime coordination SQLite files matching
`*.sqlite.generation-lock.sqlite`, `*.sqlite.generation-writer.sqlite`, and
`*.sqlite.reindex-lock.sqlite` under agent/state paths are excluded. If any contain
tables, export/preflight stops for schema review. Derived FTS/vector virtual roots are
recognized but never queried or copied as canonical rows.

### `plugin_state_entries` row policy (openclaw-state)

Physical table PK `(plugin_id, namespace, entry_key)`. Classification is recomputed from
payload fields (never trusted from bundle flags):

| class | plugin_id | namespaces |
|-------|-----------|------------|
| **canonical** (merge/apply) | `memory-core` | `dreaming-daily-ingestion`, `dreaming-session-ingestion-files`, `dreaming-session-ingestion-seen`, `short-term-meta`, `short-term-phase-signals`, `short-term-recall` |
| **canonical** | `core:memory-artifact-provenance` | `workspace-files` |
| **archive** (export inert; never apply/replay) | `memory-core` | `memory-host.events`, `memory-host.event-cursors` |
| **archive** | `msteams` | `conversations`, `msteams.sent-messages` |
| **exclude** | `browser` | `browser.session-tabs` (+ all other non-listed plugins) |

Unknown namespaces under `memory-core` or `core:memory-artifact-provenance` **fail closed**.
Canonical and archive slices share the table name but live under `stores/<id>/tables/` vs
`stores/<id>/archive/` (no overwrite). Target-only memory rows and excluded namespaces stay
untouched. Preserve full `value_json` / workspace identities; do not collapse legacy workspace
keys into `main`.

### Preflight (before large export-stream)

```bash
node --experimental-sqlite tools/migrate/lib/canonical-state.mjs preflight --root /path/to/state
# or: tools/migrate/canonical-state.sh <slug> preflight --local-root /path/to/state
```

Checks path/family/table/PK columns and `DISTINCT plugin_id,namespace` counts **without**
loading `value_json` or streaming transcript rows. Still revalidate on each live snapshot.


## Twenty workspace rows (opt-in)

`export-modules.sh` / `import-modules.sh` defaults are unchanged. Use
`twenty-workspace-rows.sh` only to merge a small allowlisted set of **alive**
Twenty workspace business rows (tasks/opportunities + FK closure) that exist on
source and are absent on target.

```bash
# 1) Source export (runs inside deploy/twenty; SELECT-only; private JSONL bundle)
tools/migrate/twenty-workspace-rows.sh export \
  --kubeconfig "$SOURCE_KUBECONFIG" --namespace spoke-<slug> \
  --out ~/axle-migrate/<slug>/crm-rows/S0

# 2) Target plan (fail-closed on soft-deleted PK / divergent alive rows)
tools/migrate/twenty-workspace-rows.sh plan \
  --kubeconfig "$TARGET_KUBECONFIG" --namespace spoke-<slug> \
  --source ~/axle-migrate/<slug>/crm-rows/S0 \
  --out ~/axle-migrate/<slug>/crm-rows/plan.json

# 3) Dry-run apply (default). Pass --yes for live apply after review (operator opt-in).
tools/migrate/twenty-workspace-rows.sh apply \
  --kubeconfig "$TARGET_KUBECONFIG" --namespace spoke-<slug> \
  --source ~/axle-migrate/<slug>/crm-rows/S0 \
  --plan ~/axle-migrate/<slug>/crm-rows/plan.json
```

Allowlist insert order: `company` → `person` → `opportunity` → `task` → `taskTarget`.
Payloads use server `to_jsonb` / `jsonb_populate_record` (generated `searchVector` excluded).
Trusted workspace resolution: single ACTIVE `core.workspace.databaseSchema` (optional `--slug` subdomain).

## Planka and Books delta (opt-in)

`export-modules.sh` / `import-modules.sh` are unchanged. `module-row-delta.sh` merges
durable Planka and Akaunting rows from a source snapshot onto Azure without replacing
target-only work. Apply is a dry-run until `--yes`.

```bash
tools/migrate/module-row-delta.sh export --module planka --role source --local --out /tmp/planka-source
tools/migrate/module-row-delta.sh export --module planka --role target --local --out /tmp/planka-target
tools/migrate/module-row-delta.sh plan --module planka \
  --source /tmp/planka-source --target /tmp/planka-target --out /tmp/planka-plan.json
tools/migrate/module-row-delta.sh apply --module planka --local \
  --source /tmp/planka-source --target /tmp/planka-target --plan /tmp/planka-plan.json
# write only after review:
tools/migrate/module-row-delta.sh apply --module planka --local --yes \
  --source /tmp/planka-source --target /tmp/planka-target --plan /tmp/planka-plan.json
```

Planka database URL is `DATABASE_URL` (override with nothing printed). Books uses
`BOOKS_DATABASE_URL` (`mysql://...`). Ids stay text. Planka canonical rows are
`to_jsonb` text hashed in process; bigint values are never parsed as JavaScript
numbers. Credential-named columns are removed from canonical text and are never
written. That is not enough to treat the rest of an account as business data.
`user_account`, `identity_provider_user`, `webhook`, `config`, and `internal_config`
are reference-only: target rows stay, source rows are refused, and a card or comment
whose author is not already on the target needs `--identity-map` naming an existing
target id. Books `users`, `roles`, `permissions`, and `dashboards` are reference-only.
`contact_persons` and `reports` are durable business rows. Dashboards stay on
the target; a source dashboard is refused and is not installed.
`action`, `notification`, `notification_service`, `session`, migrations, Books
`sessions`, jobs, personal access tokens, firewall IP and log tables,
`role_permissions`, `user_invitations`, `user_companies`, `user_dashboards`,
`user_permissions`, `user_roles`, and `mediables` are excluded. Those rows are
kept as a multiset of full-row digests sorted by the digest itself, so
preservation does not need an id column and duplicate rows stay in the count.
Firewall rows, invitation tokens, and auth pivots are not copied. `mediables`
keeps its composite key and media foreign key; the tool does not invent an id
and does not copy attachment links. A business table whose primary key is not
a single `id` fails closed. Books infers its prefix from the logical
`companies` table only when `contacts`, `documents`, and `transactions` exist
under that prefix and every physical table classifies; `user_companies` is not
a second prefix. Two complete prefixes are rejected. Any other base table
fails the export closed. No partial bundle is written. A timestamp default
(`DEFAULT_GENERATED`) is not a generated column. `VIRTUAL GENERATED` and
`STORED GENERATED` still fail closed.

Initial shared drift is a conflict. A resolution must name `choose` `source` or
`target` and the sha256 of that row. `newest` is rejected. Choosing source for a
reference-only row is rejected. With `--base`, a shared business row is updated
only when the target still equals the base. If both sides moved, the plan conflicts
and apply rolls back. Target-only rows, including Books contact and document id `2`,
are preserved. Source conflict bodies go to `*.conflicts.jsonl` (mode 0600), not to
the plan summary. Reference-only bodies are not archived.

Books apply locks every classified table with `SELECT ... FOR UPDATE` in one
transaction, rechecks columns, primary keys, foreign keys, and triggers, and gates
each check through a temporary InnoDB table whose `CHECK (ok = 1)` fails the client.
There is no `1/0` abort and no `GROUP_CONCAT` digest. Nullable JSON is written only
when `JSON_TYPE` is `NULL` or `STRING`, so a JSON null does not become the text
`null`. Inserted and updated counts come from that transaction, including a second
apply that changes zero rows. `preservation_ok` is set only when the script emits
`MRD_PROOF`. A failed check exits nonzero and the open transaction rolls back.
Binary, generated, and unclassified columns or tables fail closed.

This tool moves durable row images. It does not read or write Planka attachment
bytes on the PVC, and the native tests do not prove those bytes. Digests use
PostgreSQL's built-in `sha256(bytea)` as
`encode(sha256(convert_to(..., 'UTF8')), 'hex')`. A `DO` body is kept
byte for byte. When that body already contains the template delimiter, only
the opening and closing tags change to a delimiter that does not occur in
the body, so a card or comment can contain `$ins_1$` without ending the
statement. The tool does not create
`pgcrypto` and does not fall back to md5. The Books canonical form is MySQL
`JSON_QUOTE` of string column values, not the older PHP `json_encode` parity hash.

`--local` still uses a host `psql` or `mysql` client. The default remote path does
not. A Planka pod has `/usr/local/bin/node` and the installed `pg` driver, not
`psql`. An Akaunting pod has `/usr/local/bin/php`, not `node`, `mysql`, or
`mariadb`. Port-forwarding into the app pod does not reach its private database.
Remote commands do not `kubectl cp`, `mkdir`, `rm`, or `mktemp` on the source, and
they do not copy the helper or a bundle into the pod. Export streams the canonical
SQL over stdin to `node -e` or `php -r` inside one `REPEATABLE READ READ ONLY`
transaction. The host checks the streamed byte digest and the per-table counts
before it writes a bundle. Planka credentials stay in the pod's `DATABASE_URL`.
Books reads `bootstrap/cache/config.php` when that file is already there, and
otherwise the pod's `DB_*` environment, through PDO. It does not bootstrap
Laravel or print the password. `--role source` cannot apply. Target apply, with
or without `--yes`, streams the same native SQL to that interpreter and parses
the transactional proof. `emit-apply` writes that SQL for review without opening
a connection. Attachment bytes remain a separate gate.

Native coverage, including CI, is:

```bash
python3 -m unittest discover -s tools/migrate/tests -p 'test_module_row_delta*.py' -v
```

PostgreSQL 16 is started by the Planka tests. MySQL 8 is the `BOOKS_DATABASE_URL`
service in CI, or a local `mysql:8.0` container.
### Full business scope

`--scope full` is opt-in and does not change the default cohort. It exports every alive
`company`, `person`, `opportunity`, `task`, `taskTarget`, `note`, and `noteTarget` row
(not only the task/opportunity closure) and inserts source-only alive rows in that order.
Shared alive rows that differ, and shared primary keys that are soft-deleted on the target,
fail closed. There is no update, timestamp winner, or undelete. An explicit full-scope
`--resolution` file may keep the target row for a named conflict. The only action is
`preserve-target`, with `table`, `id`, `expected_source_hash`, `expected_target_hash`, and
`reason`. Both hashes are the tool's stable `sha256` of `(to_jsonb - searchVector)::text`.
The plan archives that exact source row under `archive/preserve-target-source.jsonl` (apply
false). Apply rechecks the live target text, `deletedAt`, schema, and triggers in the same
transaction and does not write the source variant. A stale hash or a soft-deleted target
fails closed. Cohort plans and full plans without this file are unchanged.

Soft-deleted business rows, `timelineActivity`, and `workflowRun` are written under
`archive/` with `apply: false`. `workflowRun` is operation state (`status`, enqueue/start/end,
`state`, `stepLogs`). `timelineActivity` is an audit timeline with foreign keys into workflow
and message objects. Neither is inserted. Plan/apply refuse an archive manifest.

Remote full export pipes the helper to `node --input-type=module -` on stdin and streams
NDJSON back to a host-side `receive`. It does not `kubectl cp`, `mktemp`, or write files on
the source pod. `PG_DATABASE_URL` stays in the pod environment. Target plan/apply may still
stage the helper on the Azure pod. Apply remains dry-run unless `--yes`.

```bash
tools/migrate/twenty-workspace-rows.sh export \
  --scope full \
  --kubeconfig "$SOURCE_KUBECONFIG" --namespace spoke-<slug> \
  --out ~/axle-migrate/<slug>/crm-rows-full/S0
```

## Planka Admin Review & needs-admin migration

`migrate-planka-admin-review.mjs` is a repeatable, idempotent CLI to migrate existing Planka boards from legacy `Human Review` / `needs-human` naming to canonical `Admin Review` / `needs-admin` (Axle #84).

### Zero-downtime upgrade order

1. **Deploy runtime dual-name compatibility first** (`control-api`, `mcp-axle`, `mcp-planka`, `pulse`, and `modules/planka` chart). Both `Admin Review` + `Human Review` and `needs-admin` + `needs-human` work side by side with card deduplication by `cardId`.
2. **Dry-run (default — zero writes):**
   ```bash
   PLANKA_URL="https://boards.example.com" \
   PLANKA_API_KEY="<admin-or-tenant-api-key>" \
   node tools/migrate/migrate-planka-admin-review.mjs --dry-run
   ```
3. **Apply in-place renames** (preserves Planka list/label IDs, card positions, comment history, attachments, and active `mention_queue` claims):
   ```bash
   PLANKA_URL="https://boards.example.com" \
   PLANKA_API_KEY="<admin-or-tenant-api-key>" \
   node tools/migrate/migrate-planka-admin-review.mjs --apply
   ```
   Pass `--include-hub-tickets` to also rename legacy `Needs Human` / `Human Review` on `Hub tickets` boards in-place to `Needs Admin`. Pass `--reattach-mixed-labels` to attach canonical `needs-admin` alongside legacy `needs-human` on mixed-label boards without deleting the legacy label.
4. **Verify idempotency:** re-run with `--apply` and confirm `"writesCount": 0`.

### Safety guarantees

- **In-place renames only:** `PATCH /api/lists/:id` and `PATCH /api/labels/:id` never recreate lists/labels or drop card attachments/history.
- **Mixed boards hold safely:** boards with both `Admin Review` and `Human Review` (or duplicate review lists/labels) report `hold-mixed` / `hold-mixed-labels` with card counts and make zero writes. Once an operator drains the legacy list to 0 cards, archive it with `planka_archive_list`.
- **Archived boards are skipped:** boards matching `/^\[ARCHIVED\b/i` are never modified.
- **Tests:** `node --test tools/migrate/tests/test_migrate_planka_admin_review.mjs`.
