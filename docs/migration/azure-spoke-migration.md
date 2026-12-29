# Moving a spoke to an Azure installation

Provider-neutral runbook for moving one Axle spoke from an Axle hub on GKE (the **source**) to an Axle hub on AKS
in another Azure tenant (the **target**), plan unit A12. Every step is a `tools/migrate/` invocation; `<slug>` is
the tenant slug, the same on both sides. The per-tenant fleet runbooks (decisions, dates, hostnames, who runs what)
point here for the commands and record their timings against the step numbers below. Nothing here names a tenant.

The source spoke is only read, with one exception: the `gateway.replicas` flip on cutover day (step 4.4), which
the rollback reverts.

## 0. Operator seat

The hub-admin's machine runs every step. Data sizes are small (state ~150 MB, buckets a few MB, databases up to
2 GiB), so copies go through the seat.

| Need | Source (GKE) | Target (AKS) |
|---|---|---|
| CLI | `gcloud` + `gke-gcloud-auth-plugin`, `kubectl` | `az` (logged in to the target tenant), `kubelogin`, `azcopy` v10 (signs in through `az`: `AZCOPY_AUTO_LOGIN_TYPE=AZCLI`, the default in `lib/objects.sh`), `kubectl`, `psql`, `mysql` |
| Kubeconfig | the GKE hub's (`SOURCE_KUBECONFIG`) | `terraform output -raw get_credentials_command` in the Azure env (`AXLE_KUBECONFIG`) |
| Rights | `get`/`list`/`exec`/`logs` in `spoke-<slug>` and `platform` (Keycloak); Secret Manager accessor on `int--*--<slug>--*` and `tenant--<slug>--*`; object viewer on the tenant buckets | AKS cluster admin (Entra group `axle-aks-admins`); Key Vault Secrets Officer on the tenant vault, Secrets User on the platform vault; Storage Blob Data Contributor on the `<slug>-*` containers |
| Fleet checkout | the source fleet repository (`SOURCE_FLEET_DIR`) | the target fleet repository (`FLEET_DIR`, or `--fleet-dir`) |
| Other | `python3` with PyYAML, `jq`, `node`, `gh`; on macOS GNU coreutils, sed and grep first on `PATH` | |

Terraform grants the deployer the vault roles but no Blob data role, so the operator adds the container role before
the first object step (`objects: azcopy ... refused (403)` otherwise) and removes it after the import:

```bash
SA=$(az storage account show -n "$(terraform output -raw storage_account_name)" --query id -o tsv)   # in the Azure env
ME=$(az ad signed-in-user show --query id -o tsv)
for c in backups docs dashboards datasets filemanager; do
  az role assignment create --assignee-object-id "$ME" --assignee-principal-type User --role "Storage Blob Data Contributor" \
    --scope "$SA/blobServices/default/containers/<slug>-$c"
done
```

The Flexible Servers have private FQDNs. `mint-tenant-secrets.sh --provider azure` and the hardening Job need a path
to them; either run the seat inside the VNet (VPN, Bastion host) or forward through the cluster:

```bash
kubectl -n platform run pg-forward --image=alpine/socat --restart=Never -- tcp-listen:5432,fork,reuseaddr tcp:<postgres_fqdn>:5432
kubectl -n platform port-forward pod/pg-forward 5432:5432   # then AXLE_PG_HOST=localhost and PGSSLMODE verify-ca, or a hosts entry for the FQDN
```

Delete the forward pod afterwards (`kubectl -n platform delete pod pg-forward`). The same works for MySQL on 3306.

Operator-local settings, in `${MIGRATE_HOME}/legacy.env` (never committed; read by every tool):

```bash
# source: the GKE Axle hub
SOURCE_KUBECONFIG=$HOME/.kube/<gke-hub>
SOURCE_CLOUDSDK_CONFIG=$HOME/.config/gcloud-axle
SOURCE_PROJECT=<source project>
SOURCE_FLEET_DIR=$HOME/<source fleet checkout>
# target: the AKS hub
AXLE_KUBECONFIG=$HOME/.kube/<aks-hub>
AXLE_CLOUD_PROVIDER=azure
AXLE_AZURE_PREFIX=<terraform name_prefix>
FLEET_DIR=$HOME/<target fleet checkout>
AXLE_DOMAIN=<target platform domain>
AXLE_PG_HOST=<postgres_fqdn>
AXLE_MYSQL_HOST=<mysql_fqdn>                 # only with akaunting
AXLE_DB_CA=$HOME/axle-migrate/<slug>/db-ca.pem   # terraform output -raw postgres_ca_bundle
```

Before the first command, prove both logins are live: `CLOUDSDK_CONFIG=$SOURCE_CLOUDSDK_CONFIG gcloud auth print-access-token
>/dev/null` and `az account show` (the target tenant). A source profile with an expired login reads as "bucket not
found" in tools older than an earlier change (the Tenant A rehearsal lost its first state archive that way); since #1053 every
tool stops instead.

`FLEET_DIR` must be the **target** fleet for 2.1 `--copy-latest-backup` and 2.4 `--buckets`. Pointing it at the source
fleet (the target not built yet) makes the target URL the source's own bucket; since an earlier change the tools then skip the
copy with a warning, so nothing reaches the target either. A source-only export before the target exists is section 2.0.

With `AXLE_CLOUD_PROVIDER=azure` set, `--provider azure` below is the default; it is spelled out so the commands
read the same on a seat without the file.

## 1. Provision the spoke on the target (once)

| # | Step | Command |
|---|---|---|
| 1.1 | Terraform outputs of the Azure env (after `<slug>` is in `tenant_slugs` and applied) | `terraform -chdir=<azure env> output -json > ~/axle-migrate/<slug>/tf-outputs.json` |
| 1.2 | Fleet files: values, modules, Pulse, egress, roster, hub entries | `provision-spoke.sh <slug> --provider azure --tf-outputs ~/axle-migrate/<slug>/tf-outputs.json --reference <azure reference spoke> --commit` |
| 1.3 | Databases, roles and every re-minted secret in Key Vault | `mint-tenant-secrets.sh <slug> --provider azure` |
| 1.4 | Database hardening Job (+ extensions) | `gen-sql-prepare.py <slug> <modules> --provider azure --host <postgres_fqdn> --ca-file $AXLE_DB_CA --out ~/axle-migrate/<slug>/sql-prepare.yaml`, then `kubectl -n platform apply -f`, `wait`, `logs`, `delete` |
| 1.5 | Carried-over integration secrets (`int--*--<slug>--*`, `TENANT_MSTEAMS_*`, `TWENTY_MICROSOFT_*`) | `secrets-copy.sh <slug> --provider azure` (plan), then `--execute`. Leave out what the target owns or does not run with `--exclude <ERE>` : `--TENANT_MSTEAMS_` when Terraform creates the target's bot, `^int--mattermost--` / `^int--crm--` for dropped modules; otherwise the copy overwrites the Terraform bot credentials with a new version |
| 1.6 | Realm: the `tenantRealms[]` entry for the target hub | rendered by step 2.4 into `modules/<ts>/realm-values.yaml`; paste it into the target fleet's `hub/values.yaml` with the target's `identityProviders` |

## 2. Data to move

### 2.0 Source-only export (the target is not built yet)

The source side can be exported and verified ahead of the target, as in the Tenant A rehearsal (2026-10-26). Use a
`MIGRATE_HOME` of its own whose `legacy.env` names only the source (`SOURCE_*` and `AXLE_KUBECONFIG` both the GKE hub,
`FLEET_DIR` the source fleet), and:

| Step | Command |
|---|---|
| State | `export-state.sh <slug> --source axle` (the archive goes to `<source backups>/migrate/<ts>/`; no `--copy-latest-backup`: the newest sidecar backup is fetched with `gcloud storage cp` into the bundle and uploaded to the target later) |
| Databases | `export-modules.sh <slug> --source axle --execute --no-upload --only <modules>` (archive copies would only duplicate the source's own module backups) |
| Realm | `export-modules.sh <slug> --source axle --execute --no-upload --realm --only none`, then `lib/realm-to-values.py` with the target's maps (2.4) |
| Buckets | `gcloud storage rsync -r gs://<bucket> <dir>` per purpose, read-only; `--buckets` would write nothing (source = target). A bucket with ~12,000 small objects hung `gcloud storage rsync` (SDK 569, 0 % CPU for 15 minutes); `gcloud storage cp -r 'gs://<bucket>/*' <dir>` completed |
| Verify | restore every dump through `lib/sanitize-dump.py` into a local `pgvector/pgvector:pg16` as a NOSUPERUSER owner with `ON_ERROR_STOP` and compare per-table row counts with the dump's COPY blocks; count live objects with `gcloud storage ls -r` (the tenant buckets are versioned: `objects list` returns every generation) |

The import half then runs 1.5-3.4 from that bundle against the target.

Run in this order; each line is idempotent and writes a timestamped snapshot under `${MIGRATE_HOME}/<slug>/`.

| # | Class | Command | Result |
|---|---|---|---|
| 2.1 | Gateway state (overlay, workspace and personas, memory, MemPalace, tenant skills, user crons) | `export-state.sh <slug> --source axle --copy-latest-backup` | `state/<ts>/tree` + manifest; archive under `<backups URL>/migrate/<ts>/`; the newest source sidecar backup copied beside the target's own |
| 2.2 | Gateway state into the AKS PVC | `import-state.sh <slug> --provider azure --restart` | one-off Job pinned to the gateway node, sha256 verified in the pod, `restart` directive |
| 2.3 | Databases (boards, CRM, books, RAG) | `export-modules.sh <slug> --source axle --execute --only planka,twenty,akaunting,rag` | `modules/<ts>/<module>.sql.gz` (+ `.sha256`), archive copies in Blob. On an Axle source no module pod carries `pg_dump`, so every dump is the module's newest `pre-upgrade-*.sql.gz` backup, as old as its last upgrade (Tenant A 2026-10-26: Planka 3 days, RAG 14 hours, Open WebUI 25 days, Mattermost 35 days). Fresh dumps need `final-delta-export.sh` (4.2), which first grants the Cloud SQL instance service account `objectCreator` + `legacyBucketReader` on the export bucket: an IAM change on the source project the source project owner approves |
| 2.4 | Buckets and realm | `export-modules.sh <slug> --source axle --execute --buckets --realm --domain-map <source domain>=<target domain>`; re-render the realm entry for the target with `lib/realm-to-values.py <modules/<ts>/realm-export.json> --slug <slug> --drop-client <client of a dropped module> --email-map <source e-mail>=<target account> --domain-map <source host>=<target host>` (an earlier change; one `--domain-map` per module host when the target names hosts differently, e.g. `<slug>-boards.<source domain>` to `boards.<target domain>`) | Blob containers synced with `--put-md5`, `buckets/<purpose>/verify.json` all `ok`; `realm-values.yaml` |
| 2.4b | Backups archive (tenant runbook "Backups bucket") | no tool step: `obj_sync` (lib/objects.sh) of the source backups prefixes `legacy/`, `legacy-canary/` and `migrate/` plus the audit bucket into `<target backups URL>/archive/<tag>/`, then `obj_verify`; the newest sidecar backup goes beside the target's own (2.1 `--copy-latest-backup`, or `obj_put` of the bundle copy). A docs delta leaves target builder output in place: `export-modules.sh` sets `OBJECTS_PROTECT_PREFIXES=website/dev/,website/prod/,site/` for the docs container when that variable is unset (#1228). `website/dev/` does not cover `website/source`. Set the variable empty to copy those prefixes. | archive copies in the versioned backups container |
| 2.5 | Module restores | `import-modules.sh <slug> --provider azure --pr --repo <owner>/<target fleet>`; after Argo shows `spoke-<slug>-<module>` Synced/Healthy: `import-modules.sh <slug> --provider azure --unset --pr --repo <owner>/<target fleet>` | sanitized dumps in Blob with `.sha256` (the restore hooks verify them), `restore.fromObject` set then unset. The RAG dump's `chunks.embedding` is declared at the target entry's `embedding.dimensions` : a GKE `vector(768)` table restored on a 1,536 target makes the rag-api schema hook refuse the restoring sync. A restored Twenty dump from an older version (such as `v2.15.0`) under a newer target image hits the staged-upgrade guard in `modules/twenty/migrations/migrate.sh`; pin `values.image` through the digests in `modules/twenty/migrations/staged-upgrade-v2.15-to-v2.73.md` or opt out with `migrate.allowStageSkip: true` (unset afterwards) |
| 2.6 | RAG on the Azure embedding model | `rag-reindex.sh <slug> --pr --repo <owner>/<target fleet>`; right before merging: `rag-reindex.sh <slug> --drop --yes`; after the indexer run (`rag-reindex.sh <slug> --status`): `rag-reindex.sh <slug> --unset --pr --repo <owner>/<target fleet>` | `text-embedding-3-large` at 1,536 dimensions, corpus re-embedded, memorySearch on the same model |
| 2.7 | Crons | `crons-import.sh <slug> --repo <content repository checkout> --dry-run`, then without `--dry-run`. A content repository without `crons.yaml` declares no tenant crons and `crons-import.sh` stops with "no …/crons.yaml": skip it and compare `openclaw cron list --json` job names on the source and target gateways (heartbeats, skill-collection reviews, memory-core and pack jobs come back with the chart and pack) | declared jobs converged; user crons came with step 2.1 (`runtime/cron`) |
| 2.8 | Teams bot path (before the endpoint swap) | `teams-verify.sh <slug> --provider azure` | Key Vault bot credentials, edge probe 401, the endpoint to set |

Not moved: LiteLLM keys and spend history (re-minted in 1.3), Planka and Pulse identities (module hooks), class 4
indexes (rebuilt), the Open WebUI database when the module is dropped (step 2.3 with `--only open-webui` archives
its dump to Blob and nothing restores it).

## 3. Parity checks before the cutover

| # | Check | Command |
|---|---|---|
| 3.1 | Verification suite with data-level parity against the source | `test-spoke.sh <slug> --provider azure --data-counts --parity --fleet-doc` (report `tests/test-<slug>-<ts>.md`, `tests/parity-<ts>.json` with `"equal": true`) |
| 3.2 | Sidecar backup restorable on the target | `import-state.sh <slug> --provider azure --from-backup latest --dry-run` (verifies the archive against its manifest and stages it; no Job) |
| 3.3 | RAG corpus re-embedded | `rag-reindex.sh <slug> --status` (`chunksVector` 1536, `embedded` equal to `chunks`) |
| 3.4 | Teams | `teams-verify.sh <slug> --provider azure` |

The functional checks (Teams round trip, Outlook, SharePoint, CRM, boards, books, website preview, recall on the
spend report) stay human steps in the tenant runbook. After re-indexing, validate and remap the held-out eval with `rag-eval.sh` as below.

## 4. Cutover day

Before opening the switch window, verify these gates against live state. A passed
`teams-verify.sh` only proves webhook wiring and unsigned-request rejection; it is not a Teams round trip.

- **Fresh databases:** inspect the timestamp of each dump. A re-run of `export-modules.sh` may fetch the
  same pre-upgrade backup again. Never label that a final delta. If Cloud SQL export lacks bucket IAM,
  post the exact grant and export commands for the source project owner and keep the source gateway live.
- **Bot identity:** compare the source `TENANT_MSTEAMS_APP_ID`, target app ID, uploaded package's bot ID,
  and the Azure Bot resource's `msaAppId`. A new installation's Terraform-created bot may differ from
  the production bot. Resolve its resource ID and save its current endpoint before changing anything;
  fail closed if the authenticated subscriptions contain no matching bot. Repointing the old bot to a
  gateway authenticated as a different app is not a migration. Keep credential values in pipes or the
  configured secret stores; do not print them.
- **Custom-domain TLS:** test the new edge with `curl --resolve` for every public hostname before DNS
  switches. The current Azure ClusterIssuer uses DNS-01 only for the delegated installation zone and
  HTTP-01 for external names. HTTP-01 cannot issue an external certificate while DNS still points at
  GKE. Until external DNS-01 is supported, keep the website cutover blocked rather than
  moving DNS early. Preserve any existing GCP Certificate Manager `_acme-challenge` authorization for
  rollback and renewal; do not replace it with an untested delegation.
- **Functional parity:** record the operator's DM and routed-channel messages and the matching target
  audit/log evidence after the correct package is uploaded. Keep untested Outlook/SharePoint and corpus
  decisions explicitly pending, rather than interpreting automated webhook checks as acceptance.

If a gate fails, record rows 5 and 6 as **BLOCKED / not executed**, with measured preflight timings and
links to the blocking issues or exact person commands. A healthy legacy service does not prove a rollback;
only a completed switch followed by endpoint, DNS, and source-gateway restoration can pass that drill.
Repeat the final delta within the actual window after the gates are cleared; an earlier preparation
snapshot is not a quiesced final delta.

The source state is read through the source gateway pod's sidecar, so the final state export runs while that pod
still exists, inside the announced window, and the pause follows it at once. Anything written between 4.3 and 4.4
stays on the source PVC (kept for the rollback).

| # | Step | Command |
|---|---|---|
| 4.1 | Day before: parity green | step 3.1 |
| 4.2 | Final database delta (source project owner, Cloud Shell; the window has started) | `final-delta-export.sh <slug> --project <source project> --bucket gs://<export bucket> --pg <instance>:<db>[,<db>] [--mysql <instance>:<db>]`; it prints `DONE sql-exports/<TS>` |
| 4.3 | Final state export (gateway still running, channels quiet) | `export-state.sh <slug> --source axle`. Do this before the pause. If the source gateway is already at 0 replicas, `export-state.sh <slug> --source axle --from-latest-backup` instead: it does not exec into a pod, and copies the newest `state-*.tar.gz` for `import-state.sh --from-backup` (#1264). That backup can be older than the last live minute. |
| 4.4 | Pause the source gateway (stops memory writes and channel answers on GKE): source fleet PR, merged right after 4.3 | `python3 tools/migrate/lib/yaml-set.py "$SOURCE_FLEET_DIR/spokes/<slug>/values.yaml" gateway.replicas 0` (and `mailCrmIngest.enabled false` the same way when the spoke runs it); commit and merge in the source fleet. Import onto a target that has been live since the first import does not replace date-named `memory/` and `dreaming/` notes, or `DREAMS.md`, that the target already has. The incoming bytes are stored beside them as `<name>.source`. |
| 4.5 | Final state into AKS | `import-state.sh <slug> --provider azure --restart` |
| 4.6 | Final module restores | `export-modules.sh <slug> --source axle --execute --from-exports gs://<export bucket>/sql-exports/<TS>`, then step 2.5 (`--pr`, sync, `--unset --pr`) |
| 4.7 | Teams endpoint | `teams-verify.sh <slug> --provider azure` prints the endpoint; set it on the Azure Bot and upload the app package version (human) |
| 4.8 | Hostnames and website DNS | tenant runbook (human; nothing in the tools repoints DNS) |
| 4.9 | Watch | `test-spoke.sh <slug> --provider azure --data-counts --parity` after 60 minutes (parity now compares with the paused source) |
| 4.10 | Crons and ingest back on | `crons-import.sh <slug> --repo <content repository checkout>`; `mailCrmIngest.enabled true` in the target values with `yaml-set.py` |

## 5. Rollback (within the tenant runbook's window)

| Step | Command |
|---|---|
| Source gateway back | `python3 tools/migrate/lib/yaml-set.py "$SOURCE_FLEET_DIR/spokes/<slug>/values.yaml" gateway.replicas 1`, source fleet PR |
| Teams endpoint and DNS back | human (tenant runbook) |
| Second attempt | the AKS spoke stays; steps 4.2-4.6 overwrite its state and module data |

## 6. Rehearsal record

A rehearsal against a copy of a demo spoke runs sections 1-5 unchanged and fills one row per step:

| Step | Commands | Rehearsal note | Time |
|---|---|---|---|
| Export state, databases, buckets, realm from GKE | 2.1, 2.3, 2.4 | | |
| Import state on AKS, module restores from Blob, RAG re-index | 2.2, 2.5, 2.6 | | |
| Crons | 2.7 | | |
| Parity checks | 3.1-3.4 (+ the human checks) | | |
| Rehearsal cutover: final delta, pause, endpoint, DNS, watch | 4.2-4.10 | | |
| Rollback once, then cut over again | 5, then 4.2-4.10 | | |
| Sidecar backup restore on Azure | 3.2 without `--dry-run`, on the rehearsal spoke | | |

Every deviation found in a rehearsal becomes a change to this runbook or to the tools, never a note to remember.

### Held-out RAG parity after re-index (an earlier change / #1239)

Keep the source questions fixed; changing embeddings does not invalidate document-level gold references.
Use the same gs:// → az:// prefixes used for the verified bucket copy (repeat `--map` for each prefix):

```bash
tools/migrate/rag-eval.sh <slug> --provider azure --map gs://<source-bucket>/=az://<account>/<container>/
tools/migrate/rag-eval.sh <slug> --provider azure --map gs://<source-bucket>/=az://<account>/<container>/ --apply --baseline-mrr <source-hybrid-mrr> --mode hybrid
```

Set `AXLE_KUBECONFIG` to the target AKS config in the operator environment. The first command is read-only.
The second refuses an empty set or any gold reference without a live embedded document, before changing any row.
It preserves question IDs/tags, updates source and qkey together, and records the eval. Missing connector references
are listed for an explicit re-ingest/drop decision; never reseed the golden questions to obtain a pass.
Use the same held-out set, search mode and rerank setting on both clusters. Require n>0, stale=0, errors=0 and
Azure MRR ≥ source MRR, plus any customer-specific absolute target unless explicitly waived.

Tenant A U17b uses **hybrid-only** on Azure, consistent with PRD F9. Casey accepted .7973 against GKE hybrid .797
and waived the .90 absolute target on 2026-11-01. This waiver is specific to U17b; EC needs its own acceptance.
Rerank must not be marked enabled in a comparison when the Azure provider is absent.
