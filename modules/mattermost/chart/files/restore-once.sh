#!/usr/bin/env bash
# Module restore, run-once guard around restore.sh. Every sync of the Application
# while restore.fromObject is set re-creates the restore Job. The database records
# which object it was restored from (public.axle_restore_marker), and a re-run
# with the same object is a no-op unless RESTORE_FORCE=true (chart value
# restore.force). A different object restores again and records itself.
set -euo pipefail
: "${PGHOST:?}" "${PGPORT:?}" "${PGDATABASE:?}" "${PGUSER:?}" "${PGPASSWORD:?}" "${RESTORE_OBJECT:?}"
export PGSSLMODE="${PGSSLMODE:-require}" PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-15}"
log() { printf '[module-restore] %s\n' "$*"; }
KEY=axle.restore.fromObject
sql() { local q=$1; shift; psql -X -v ON_ERROR_STOP=1 -qtA "$@" <<<"$q"; }
marker=$(sql "select value from public.axle_restore_marker where name = :'k'" -v k="$KEY" 2>/dev/null || true)
if [ "$marker" = "$RESTORE_OBJECT" ] && [ "${RESTORE_FORCE:-false}" != true ]; then
  log "database already restored from $RESTORE_OBJECT (axle_restore_marker); nothing to do (set restore.force to restore the same object again)"
  exit 0
fi
[ -z "$marker" ] || log "database was restored from $marker; restoring from $RESTORE_OBJECT"
bash "$(dirname "${BASH_SOURCE[0]}")/restore.sh"
sql "create table if not exists public.axle_restore_marker (name text primary key, value text not null)" >/dev/null
sql "insert into public.axle_restore_marker (name, value) values (:'k', :'v') on conflict (name) do update set value = excluded.value" -v k="$KEY" -v v="$RESTORE_OBJECT" >/dev/null
log "recorded axle_restore_marker = $RESTORE_OBJECT"
