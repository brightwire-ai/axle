#!/usr/bin/env bash
# Hub chat restore, run-once guard around the module restore hook (files/chat/restore.sh, a copy of
# modules/mattermost/chart/files/restore.sh). The hub chat server is not rendered by this chart, so
# nothing stamps its pod template with the restore object and nothing forces a single sync: every
# sync of the hub Application while chat.restore.fromObject is set re-creates this Job. The database
# itself remembers which object it was restored from (Mattermost's key-value table `systems`, an
# axle-namespaced key), and a re-run with the same object is a no-op instead of a second wipe. A
# different object restores again (and records itself). No secrets: the key holds a gs:// path.
# A session-level advisory lock serializes overlapping hooks: the marker is re-read after the lock
# is held, and the lock stays held through restore and the marker write.
set -euo pipefail
: "${PGHOST:?}" "${PGPORT:?}" "${PGDATABASE:?}" "${PGUSER:?}" "${PGPASSWORD:?}" "${RESTORE_OBJECT:?}"
export PGSSLMODE="${PGSSLMODE:-require}" PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-15}"
log() { printf '[hub-chat-restore] %s\n' "$*"; }
KEY=axle.restore.fromObject
LOCK_KEY=872314001
sql() { local q=$1; shift; psql -X -v ON_ERROR_STOP=1 -qtA "$@" <<<"$q"; }

coproc RESTORE_LOCK { psql -X -v ON_ERROR_STOP=1 -qtA; }
unlock_restore() {
  if [ -n "${RESTORE_LOCK[1]:-}" ]; then
    printf 'SELECT pg_advisory_unlock(%s);\n' "$LOCK_KEY" >&"${RESTORE_LOCK[1]}" || true
    eval "exec ${RESTORE_LOCK[1]}>&-" || true
  fi
  if [ -n "${RESTORE_LOCK_PID:-}" ]; then
    wait "$RESTORE_LOCK_PID" 2>/dev/null || true
  fi
}
trap unlock_restore EXIT
printf 'SELECT pg_advisory_lock(%s);\n' "$LOCK_KEY" >&"${RESTORE_LOCK[1]}"
IFS= read -r _ <&"${RESTORE_LOCK[0]}" || { log "ERROR: could not acquire restore advisory lock"; exit 1; }

marker=$(sql "select value from systems where name = :'k'" -v k="$KEY" 2>/dev/null || true)
if [ "$marker" = "$RESTORE_OBJECT" ]; then
  log "database already restored from $RESTORE_OBJECT (systems.$KEY); nothing to do"
  exit 0
fi
[ -z "$marker" ] || log "database was restored from $marker; restoring from $RESTORE_OBJECT"
bash /scripts/restore.sh
if sql "select 1 from information_schema.tables where table_schema='public' and table_name='systems'" | grep -q 1; then
  sql "insert into systems (name, value) values (:'k', :'v') on conflict (name) do update set value = excluded.value" -v k="$KEY" -v v="$RESTORE_OBJECT" >/dev/null
  log "recorded systems.$KEY = $RESTORE_OBJECT"
else
  log "WARN: no systems table in the restored schema; re-runs will restore again until chat.restore.fromObject is unset"
fi
