#!/usr/bin/env bash
# Login roles and hardening of the platform databases keycloak, litellm, control_api, planka_hub (plan units A9, A1b):
# the one-off Job of tools/migrate/gen-sql-prepare.py --platform --provider azure, run as the Flexible Server
# administrator with the Terraform CA bundle. Waits for the platform ClusterSecretStore first (the Job reads the
# passwords through it). Runs once per rendered Job (state key platform-sql: server, administrator, CA bundle and the
# database list, so a release that adds a platform database re-runs it); FORCE=1 re-runs it (after a password rotation).
. "$(dirname "$0")/lib.sh"
GEN_SQL="${GEN_SQL:-$AXLE/tools/migrate/gen-sql-prepare.py}"
host=$(meta postgresFqdn) admin=$(meta postgresAdminLogin)
value hub/values.yaml controlApi.db.sslCa > "$RUN/db-ca.pem"
python3 "$GEN_SQL" --platform --provider azure --host "$host" --admin "$admin" --ca-file "$RUN/db-ca.pem" \
  --out "$RUN/sql-prepare-platform.yaml" >&2 || die "gen-sql-prepare.py --platform failed"
# The Job carries no secret (passwords come through its ExternalSecret), so its text keys the state.
want=$(sha < "$RUN/sql-prepare-platform.yaml")
if [ "$(state_get platform-sql)" = "$want" ] && [ "${FORCE:-0}" != 1 ]; then
  log "platform database roles already prepared for $host"
  exit 0
fi
"$KUBECTL" wait --for=condition=Ready clustersecretstore/axle-platform --timeout=15m > /dev/null ||
  die "ClusterSecretStore axle-platform is not Ready (hub Application, external-secrets identity)"
"$KUBECTL" delete -f "$RUN/sql-prepare-platform.yaml" --ignore-not-found --wait=true > /dev/null 2>&1 || true
"$KUBECTL" apply -f "$RUN/sql-prepare-platform.yaml" > /dev/null || die "applying the platform SQL Job failed"
ok=0
"$KUBECTL" -n platform wait --for=condition=complete job/sql-prepare-platform --timeout=10m > /dev/null 2>&1 && ok=1
"$KUBECTL" -n platform logs job/sql-prepare-platform > "$RUN/sql-prepare-platform.log" 2>&1 || true
tail -20 "$RUN/sql-prepare-platform.log" >&2
"$KUBECTL" delete -f "$RUN/sql-prepare-platform.yaml" --ignore-not-found > /dev/null 2>&1 || true
[ "$ok" = 1 ] || die "Job platform/sql-prepare-platform did not complete (log above)"
state_set platform-sql "$want"
log "platform databases keycloak, litellm, control_api, planka_hub handed to their roles"
