#!/usr/bin/env bash
# final-delta-export.sh <slug> --project <legacy project> --bucket gs://<bucket> --pg <instance>:<db>[,<db>...]
#                              [--mysql <instance>:<db>[,<db>...]] [--archive <instance>:<db>[,...]]
#
# Cutover-day final delta export of one tenant's module databases from the legacy project, run by the human
# who owns the legacy project (Cloud Shell), inside the window, right after the legacy gateway is paused
# (fleet `docs/migration/cutover-<slug>.md`, "Final delta"). Read-only on the databases: `gcloud sql export sql`
# runs pg_dump / mysqldump inside Cloud SQL, `--offload` on a temporary replica; it writes only new objects
# under <bucket>/sql-exports/<TS>/<slug>/{pg,mysql}/<db>.sql.gz, the layout import-modules.sh reads. Nothing
# is stopped, changed or repointed. Prints `DONE sql-exports/<TS>` last; that line goes to the coordinator.
#
# Why a per-tenant delta and not the fleet-wide export script: the fleet-wide run covers every tenant
# (10-25 min) and lists each instance's databases as inventoried, which for a flagship tenant may not be the
# database its module actually reads (Brightwire 2026-09-21: `mattermost` vs `mattermost_ops`); here the
# caller names exactly the databases the Axle modules restore. `--archive` adds dumps with no Axle module
# (e-sign, filemanager) for the "drop" decisions. Nothing here names a tenant, project or bucket: the
# caller's one line does (the fleet runbook carries it).
#
# The instance service accounts need objectCreator + legacyBucketReader on the bucket; the script grants
# both (idempotent) as the fleet-wide script did.
set -euo pipefail
usage() { sed -n '2,4p' "$0" >&2; exit 2; }
SLUG="${1:-}"; [[ "$SLUG" =~ ^[a-z][a-z0-9-]{1,30}[a-z0-9]$ ]] || usage; shift
PROJECT=""; BUCKET=""; PG=(); MY=(); AR=()
while [ $# -gt 0 ]; do case "$1" in
  --project) PROJECT="$2"; shift 2 ;;
  --bucket)  BUCKET="${2%/}"; shift 2 ;;
  --pg)      PG+=("$2"); shift 2 ;;
  --mysql)   MY+=("$2"); shift 2 ;;
  --archive) AR+=("$2"); shift 2 ;;
  *) echo "unknown flag $1" >&2; usage ;;
esac; done
[ -n "$PROJECT" ] && [[ "$BUCKET" == gs://* ]] && [ ${#PG[@]} -gt 0 ] || usage
TS=$(date -u +%Y%m%dT%H%M%SZ)
gcloud config set project "$PROJECT" >/dev/null

instances() { for spec in "$@"; do echo "${spec%%:*}"; done | sort -u; }
SPECS=("${PG[@]}")
[ ${#MY[@]} -eq 0 ] || SPECS+=("${MY[@]}")
[ ${#AR[@]} -eq 0 ] || SPECS+=("${AR[@]}")
for INST in $(instances "${SPECS[@]}"); do
  SA=$(gcloud sql instances describe "$INST" --format='value(serviceAccountEmailAddress)')
  gcloud storage buckets add-iam-policy-binding "$BUCKET" --member="serviceAccount:$SA" --role=roles/storage.objectCreator >/dev/null
  gcloud storage buckets add-iam-policy-binding "$BUCKET" --member="serviceAccount:$SA" --role=roles/storage.legacyBucketReader >/dev/null
done

export_set() { # export_set <engine-dir> <label> <instance>:<db>[,<db>...] ...
  local dir=$1 label=$2 spec inst db; shift 2
  for spec in "$@"; do
    inst=${spec%%:*}
    IFS=, read -ra dbs <<<"${spec#*:}"
    for db in "${dbs[@]}"; do
      echo ">> $label $inst $SLUG/$db"
      gcloud sql export sql "$inst" "$BUCKET/sql-exports/$TS/$SLUG/$dir/$db.sql.gz" --database="$db" --offload --quiet
    done
  done
}
export_set pg pg "${PG[@]}"
[ ${#MY[@]} -gt 0 ] && export_set mysql mysql "${MY[@]}"
[ ${#AR[@]} -gt 0 ] && export_set pg "pg (archive only)" "${AR[@]}"

echo "DONE sql-exports/$TS   <- tell the coordinator this line"
gcloud storage ls -r "$BUCKET/sql-exports/$TS/"
