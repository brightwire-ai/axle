#!/usr/bin/env bash
# mint-tenant-secrets.sh <slug> [--modules <planka,twenty,mattermost,open-webui,rag-api,docs>] [--budget <usd>]
#                        [--models <csv>] [--display "<Tenant Name>"] [--provider gcp|azure] [--skip-databases] [--dry-run]
#   env MINT_LLM_PORT / MINT_CAPI_PORT: first local port to try for the llm-proxy / control-api port-forwards
#   (defaults 14000 / 18080; a busy port is skipped for the next free one so parallel mints do not collide).
#
# Mints the Axle-side secrets a migrated tenant needs (the "create/mint" list of
# provision-<slug>.md, runbook tenant-migration step 5 and module-authoring section 5), idempotently
# and without ever printing a value:
#
#   databases   Cloud SQL role + database per opted-in module on the Axle instance
#               (<module>_<slug>; open-webui -> openwebui_<slug>; rag-api -> <slug>_rag / rag_<slug>;
#               akaunting -> akaunting_<slug> on the MySQL instance $AXLE_MYSQL_INSTANCE, default axle-mysql),
#               password into Secret Manager tenant--<slug>--<MODULE>_DB_PASSWORD. Hardening (REVOKE
#               CONNECT FROM PUBLIC, owner, extensions for Twenty) stays with runbook sql-hardening.
#   random      tenant--<slug>--{GATEWAY_AUTH_TOKEN, MCP_TOKEN, PULSE_AUTH_SECRET, ADMIN_TEMP_PASSWORD}
#               plus the module secrets of the opted-in modules (PLANKA_ADMIN_PASSWORD, PLANKA_SECRET_KEY,
#               TWENTY_APP_SECRET, TWENTY_OAUTH2_COOKIE_SECRET, MATTERMOST_AT_REST_KEY,
#               MATTERMOST_PUBLIC_LINK_SALT, OPENWEBUI_SECRET_KEY, RAG_API_TOKEN, DOCS_OAUTH2_COOKIE_SECRET,
#               SITE_OAUTH2_COOKIE_SECRET).
#               A name that already exists (for example copied from legacy by secrets-copy.sh) is kept.
#   litellm     virtual keys through a port-forward to llm-proxy with the master key in a shell
#               variable: tenant--<slug>--LLM_PROXY_KEY (alias tenant-<slug>, the fleet model allowlist
#               plus the embedding model, monthly budget) and, when open-webui is opted in,
#               tenant--<slug>--OPENWEBUI_LLM_KEY (alias tenant-<slug>-chat).
#   gateway     sha256 of MCP_TOKEN appended to platform--governed-gateway--TENANT_TOKENS (hash mode;
#               the sidecar's JWT mode needs no entry).
#   control api tenant upsert (POST /api/tenants, hub token) and a tenant token
#               (POST /api/tenants/<slug>/tokens -> tenant--<slug>--CONTROL_API_TOKEN written by the API).
#
# --provider azure (default $AXLE_CLOUD_PROVIDER, else gcp; plan unit A5): no gcloud. Roles and databases are
# created with psql / mysql as the Flexible Server administrator (the admin endpoint; run from a host that
# resolves the private FQDNs: the VNet, a VPN or a debug pod), TLS verified against the Terraform CA bundle;
# every secret goes to Key Vault under the plan unit A1 names (lib/common.sh kv_*). Environment:
#   AXLE_AZURE_PREFIX   Terraform name_prefix (vault names kv-<prefix>-platform, kv-<prefix>-t-<hash>)
#   AXLE_PG_HOST        Terraform output postgres_fqdn       AXLE_PG_ADMIN     postgres_admin_login (axleadmin)
#   AXLE_MYSQL_HOST     Terraform output mysql_fqdn (akaunting only)  AXLE_MYSQL_ADMIN  (axleadmin)
#   AXLE_DB_CA          file with the CA bundle (terraform output -raw postgres_ca_bundle > ca.pem)
# The administrator passwords are read from the platform vault (platform--postgres--ADMIN-PASSWORD,
# platform--mysql--ADMIN-PASSWORD, written by Terraform). MySQL roles are '<user>'@'%' REQUIRE SSL, granted
# on their own database only, and the run stops unless the server has require_secure_transport ON.
#
# --skip-databases (plan unit A16d): leave out sections 1 and 1b. On a fleet install Terraform creates the module
# databases with their passwords in the tenant vault (modules/postgres, modules/mysql) and the install's tenants step
# creates the roles (gen-sql-prepare.py --roles); this script then needs neither psql nor the database settings.
#
# Names, digests (16 hex chars of the sha256) and HTTP codes are logged; values move through 0600 temp
# files and pipes only (the bearer tokens reach curl as a config file on a pipe, never on its argv). Re-running
# is a no-op for everything that already exists.
. "$(dirname "$0")/lib/common.sh"
require_slug "${1:-}"; shift
MODULES=""; BUDGET=""; MODELS=""; DISPLAY=""; DRY=0; SKIP_DB=0; PROVIDER="${AXLE_CLOUD_PROVIDER:-gcp}"
while [ $# -gt 0 ]; do case "$1" in
  --modules) MODULES="$2"; shift 2 ;;
  --budget) BUDGET="$2"; shift 2 ;;
  --models) MODELS="$2"; shift 2 ;;
  --display) DISPLAY="$2"; shift 2 ;;
  --provider) PROVIDER="$2"; shift 2 ;;
  --skip-databases) SKIP_DB=1; shift ;;
  --dry-run) DRY=1; shift ;;
  *) die "unknown flag $1" ;;
esac; done
case "$PROVIDER" in gcp|azure) ;; *) die "--provider must be gcp or azure, got '$PROVIDER'" ;; esac
T=$(mktemp -d); PF=""; trap 'rm -rf "$T"; [ -n "$PF" ] && kill $PF 2>/dev/null || true' EXIT
if [ "$PROVIDER" = azure ] && [ $SKIP_DB = 1 ]; then
  need az kubectl jq openssl curl python3
  kv_locate "tenant--$SLUG--MCP_TOKEN"   # fails early without AXLE_AZURE_PREFIX
elif [ "$PROVIDER" = azure ]; then
  need az psql kubectl jq openssl curl python3
  PG_HOST="${AXLE_PG_HOST:?AXLE_PG_HOST (Terraform output postgres_fqdn) is required on azure}"
  PG_ADMIN="${AXLE_PG_ADMIN:-axleadmin}"
  DB_CA="${AXLE_DB_CA:?AXLE_DB_CA (file with terraform output postgres_ca_bundle) is required on azure}"
  [ -s "$DB_CA" ] || die "AXLE_DB_CA $DB_CA is empty or missing"
  kv_locate "tenant--$SLUG--MCP_TOKEN"   # fails early without AXLE_AZURE_PREFIX
else
  need gcloud kubectl jq openssl curl python3
  PROJECT=$(axle_project); [ -n "$PROJECT" ] || die "no Axle project"
fi
INST="${AXLE_SQL_INSTANCE:-axle-pg}"
# Local ports for the two port-forwards (LiteLLM, Control API). Overridable so several operators or
# agents can mint different tenants at the same time on one seat (a busy port made /key/generate answer
# HTTP 000 on 2026-09-21); a port that is already listening is skipped for the next free one.
free_port() { local p=$1; while ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$p\$"; do p=$((p+1)); done; echo "$p"; }
LLM_PF_PORT=$(free_port "${MINT_LLM_PORT:-14000}"); CAPI_PF_PORT=$(free_port "${MINT_CAPI_PORT:-18080}")
# pf_wait <port> <service>  waits up to 30 s for a port-forward to answer.
pf_wait() { for _ in $(seq 30); do curl -s -m 2 -o /dev/null "http://127.0.0.1:$1/" && return 0; sleep 1; done; die "port-forward to platform/$2 did not come up"; }
# bearer <token>  a curl config line on a pipe (curl -K <(bearer "$X")): printf is a builtin, so the token is on no argv.
bearer() { printf 'header = "authorization: Bearer %s"\n' "$1"; }
[ -n "$MODULES" ] || MODULES=$(fleet_values modules.yaml "','.join(m['name'] for m in d.get('modules', []) if m.get('enabled', True))")
[ -n "$BUDGET" ] || BUDGET=$(fleet_values values.yaml "d['budgets']['monthlyUsd']"); BUDGET="${BUDGET:-500}"
[ -n "$DISPLAY" ] || DISPLAY=$(fleet_values values.yaml "d['tenant']['displayName']"); DISPLAY="${DISPLAY:-$SLUG}"
PROFILE=$(fleet_values values.yaml "d.get('profile','standard')"); PROFILE="${PROFILE:-standard}"
if [ -z "$MODELS" ]; then
  # The fleet's own YAML reader (tools/fleet/fleetlib, next to this script in the fleet's tools/axle): an install
  # runner has no PyYAML, and the silent fallback minted keys for `default` only (U17).
  MODELS=$(python3 - "$FLEET_DIR/policies/model-allowlist.yaml" "$(cd "$(dirname "$0")/../fleet" 2>/dev/null && pwd)" <<'PY' 2>/dev/null || echo "default"
import sys
sys.path.insert(0, sys.argv[2])
try:
    from fleetlib import yamlio
    d = yamlio.load_file(sys.argv[1]) or {}
except ImportError:
    import yaml
    d = yaml.safe_load(open(sys.argv[1])) or {}
print(",".join(d.get("models", {}).get("default", ["default"])))
PY
)
  # Embedding model for memorySearch parity (runbook tenant-migration, parity requirements).
  emb=$(grep -oE 'model_name: *(text-embedding-[a-z0-9-]+|gemini-embedding-[a-z0-9-]+)' "$FLEET_DIR/bootstrap/values/llm-proxy.yaml" 2>/dev/null | head -1 | awk '{print $2}' || true)
  [ -n "$emb" ] && ! grep -qw "$emb" <<<"${MODELS//,/ }" && MODELS="$MODELS,$emb"
fi
step "mint tenant secrets for '$SLUG' on $PROVIDER (modules: ${MODULES:-none}; budget $BUDGET USD; models $MODELS; $([ $DRY = 1 ] && echo DRY-RUN || echo EXECUTE))"

# Secret store by logical name: Secret Manager on gcp, Key Vault (A1 names) on azure. Values never printed.
sm_has() { if [ "$PROVIDER" = azure ]; then kv_exists "$1"; else sm_exists axle "$1"; fi; }
sec_read_var() { # <name> <varname>
  if [ "$PROVIDER" = azure ]; then local v; v=$(kv_read "$1") || return 1; printf -v "$2" '%s' "$v"; else sm_read_var axle "$1" "$2"; fi
}
sec_read() { if [ "$PROVIDER" = azure ]; then kv_read "$1"; else axle gcloud secrets versions access latest --secret "$1"; fi; } # <name> -> stdout
sec_add_version() { if [ "$PROVIDER" = azure ]; then kv_set_file "$1" "$2"; else axle gcloud secrets versions add "$1" --data-file=- < "$2" >/dev/null; fi; } # <name> <file>
sm_create_from_file() { # <name> <file> <labels>
  if sm_has "$1"; then log "exists  $1"; return 0; fi
  [ $DRY = 1 ] && { log "would create $1"; return 0; }
  if [ "$PROVIDER" = azure ]; then kv_set_file "$1" "$2" "$3"
  else axle gcloud secrets create "$1" --replication-policy=automatic --data-file=- --labels="$3" < "$2" >/dev/null; fi
  log "created $1 (sha256 $(sha256sum "$2" | cut -c1-16))"
}
rand_alnum() { openssl rand -base64 96 | tr -dc 'A-Za-z0-9' | head -c "$1"; }
rand_b64url() { openssl rand -base64 32 | tr -- '+/' '-_' | tr -d '\n'; }
has_module() { grep -qw "$1" <<<"${MODULES//,/ }"; }

# ---- 1. databases and roles -----------------------------------------------------------------------------
if [ $SKIP_DB = 1 ]; then step "databases and roles skipped (--skip-databases: Terraform and gen-sql-prepare.py --roles own them)"; fi
PG_SPECS=("planka:planka_${SLUG_US}:planka_${SLUG_US}:PLANKA" "twenty:twenty_${SLUG_US}:twenty_${SLUG_US}:TWENTY"
          "mattermost:mattermost_${SLUG_US}:mattermost_${SLUG_US}:MATTERMOST" "open-webui:openwebui_${SLUG_US}:openwebui_${SLUG_US}:OPENWEBUI"
          "rag-api:${SLUG_US}_rag:rag_${SLUG_US}:RAG")
if [ $SKIP_DB = 1 ]; then :
elif [ "$PROVIDER" = azure ]; then
# Flexible Server: the administrator (azure_pg_admin member, CREATEROLE, no superuser) creates the role and the
# database; ownership, REVOKE CONNECT FROM PUBLIC and extensions stay with gen-sql-prepare.py --provider azure.
pg_admin() { PGHOST="$PG_HOST" PGPORT=5432 PGUSER="$PG_ADMIN" PGDATABASE=postgres PGPASSWORD="$PGPW" PGSSLMODE=verify-full PGSSLROOTCERT="$DB_CA" PGCONNECT_TIMEOUT=10 psql -v ON_ERROR_STOP=1 -qtAX "$@"; }
step "Flexible Server roles and databases on $PG_HOST (as $PG_ADMIN, verify-full)"
sec_read_var platform--postgres--ADMIN_PASSWORD PGPW || die "cannot read platform--postgres--ADMIN-PASSWORD from the platform vault"
dbs=$(pg_admin -c "SELECT datname FROM pg_database")
users=$(pg_admin -c "SELECT rolname FROM pg_roles")
for spec in "${PG_SPECS[@]}"; do
  IFS=: read -r mod db user key <<<"$spec"; has_module "$mod" || continue
  sec="tenant--$SLUG--${key}_DB_PASSWORD"
  if sm_has "$sec"; then
    log "exists  $sec (role $user keeps its password)"
  elif [ $DRY = 1 ]; then log "would create role $user, database $db, secret $sec"
  else
    rand_alnum 40 > "$T/pw"
    # The password goes through stdin (printf is a builtin: never on an argv); names are slug-derived identifiers.
    if grep -qx "$user" <<<"$users"; then printf "ALTER ROLE \"%s\" WITH LOGIN PASSWORD '%s';\n" "$user" "$(cat "$T/pw")" | pg_admin; log "role    $user (password rotated to the new secret)"
    else printf "CREATE ROLE \"%s\" WITH LOGIN PASSWORD '%s';\n" "$user" "$(cat "$T/pw")" | pg_admin; log "role    $user created"; fi
    sm_create_from_file "$sec" "$T/pw" "axle-managed-by=bootstrap,axle-tenant=$SLUG,axle-module=$mod"; rm -f "$T/pw"
  fi
  if grep -qx "$db" <<<"$dbs"; then log "exists  database $db"; elif [ $DRY = 1 ]; then :; else pg_admin -c "CREATE DATABASE \"$db\" ENCODING 'UTF8'"; log "database $db created"; fi
done
unset PGPW
else
step "Cloud SQL roles and databases on $INST"
dbs=$(axle gcloud sql databases list --instance "$INST" --format='value(name)')
users=$(axle gcloud sql users list --instance "$INST" --format='value(name)')
for spec in "${PG_SPECS[@]}"; do
  IFS=: read -r mod db user key <<<"$spec"; has_module "$mod" || continue
  sec="tenant--$SLUG--${key}_DB_PASSWORD"
  if sm_has "$sec"; then
    log "exists  $sec (role $user keeps its password)"
  elif [ $DRY = 1 ]; then log "would create role $user, database $db, secret $sec"
  else
    rand_alnum 40 > "$T/pw"
    if grep -qx "$user" <<<"$users"; then axle gcloud sql users set-password "$user" --instance "$INST" --password="$(cat "$T/pw")" >/dev/null; log "role    $user (password rotated to the new secret)"
    else axle gcloud sql users create "$user" --instance "$INST" --password="$(cat "$T/pw")" >/dev/null; log "role    $user created"; fi
    sm_create_from_file "$sec" "$T/pw" "axle-managed-by=bootstrap,axle-tenant=$SLUG,axle-module=$mod"; rm -f "$T/pw"
  fi
  if grep -qx "$db" <<<"$dbs"; then log "exists  database $db"; elif [ $DRY = 1 ]; then :; else axle gcloud sql databases create "$db" --instance "$INST" >/dev/null; log "database $db created"; fi
done
fi

# ---- 1b. MySQL (Books / akaunting) ----------------------------------------------------------------------
if [ $SKIP_DB = 1 ]; then :
elif has_module akaunting && [ "$PROVIDER" = azure ]; then
  need mysql
  MY_HOST="${AXLE_MYSQL_HOST:?AXLE_MYSQL_HOST (Terraform output mysql_fqdn) is required for akaunting on azure}"
  MY_ADMIN="${AXLE_MYSQL_ADMIN:-axleadmin}"
  # MySQL client syntax (brew mysql-client); the peer name is the FQDN, verified against the bundle.
  my_admin() { MYSQL_PWD="$MYPW" mysql --ssl-mode=VERIFY_IDENTITY --ssl-ca="$DB_CA" --connect-timeout=10 -h "$MY_HOST" -u "$MY_ADMIN" -N -B "$@"; }
  step "Flexible Server MySQL role and database on $MY_HOST (akaunting, as $MY_ADMIN, VERIFY_IDENTITY)"
  sec="tenant--$SLUG--AKAUNTING_DB_PASSWORD"; db="akaunting_${SLUG_US}"; user="akaunting_${SLUG_US}"
  sec_read_var platform--mysql--ADMIN_PASSWORD MYPW || die "cannot read platform--mysql--ADMIN-PASSWORD from the platform vault"
  [ "$(my_admin -e 'SELECT @@require_secure_transport')" = 1 ] || die "require_secure_transport is not ON on $MY_HOST (Terraform modules/mysql sets it)"
  if sm_has "$sec"; then log "exists  $sec (role $user keeps its password)"
  elif [ $DRY = 1 ]; then log "would create MySQL role '$user'@'%' REQUIRE SSL, database $db, secret $sec"
  else
    musers=$(my_admin -e "SELECT user FROM mysql.user WHERE host = '%'")
    rand_alnum 40 > "$T/pw"
    if grep -qx "$user" <<<"$musers"; then printf "ALTER USER '%s'@'%%' IDENTIFIED BY '%s' REQUIRE SSL;\n" "$user" "$(cat "$T/pw")" | my_admin; log "role    $user (password rotated)"
    else printf "CREATE USER '%s'@'%%' IDENTIFIED BY '%s' REQUIRE SSL;\n" "$user" "$(cat "$T/pw")" | my_admin; log "role    $user created"; fi
    sm_create_from_file "$sec" "$T/pw" "axle-managed-by=bootstrap,axle-tenant=$SLUG,axle-module=akaunting"; rm -f "$T/pw"
  fi
  if [ $DRY = 0 ]; then
    my_admin -e "CREATE DATABASE IF NOT EXISTS \`$db\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; GRANT ALL PRIVILEGES ON \`$db\`.* TO '$user'@'%'"
    log "database $db present, $user granted on it only"
  fi
  unset MYPW
elif has_module akaunting; then
  MYINST="${AXLE_MYSQL_INSTANCE:-axle-mysql}"
  step "Cloud SQL MySQL role and database on $MYINST (akaunting)"
  sec="tenant--$SLUG--AKAUNTING_DB_PASSWORD"; db="akaunting_${SLUG_US}"; user="akaunting_${SLUG_US}"
  if sm_has "$sec"; then log "exists  $sec (role $user keeps its password)"
  elif [ $DRY = 1 ]; then log "would create MySQL role $user, database $db, secret $sec"
  else
    mdbs=$(axle gcloud sql databases list --instance "$MYINST" --format='value(name)'); musers=$(axle gcloud sql users list --instance "$MYINST" --format='value(name)')
    rand_alnum 40 > "$T/pw"
    if grep -qx "$user" <<<"$musers"; then axle gcloud sql users set-password "$user" --instance "$MYINST" --host '%' --password="$(cat "$T/pw")" >/dev/null; log "role    $user (password rotated)"
    else axle gcloud sql users create "$user" --instance "$MYINST" --host '%' --password="$(cat "$T/pw")" >/dev/null; log "role    $user created"; fi
    sm_create_from_file "$sec" "$T/pw" "axle-managed-by=bootstrap,axle-tenant=$SLUG,axle-module=akaunting"; rm -f "$T/pw"
    if grep -qx "$db" <<<"$mdbs"; then log "exists  database $db"; else axle gcloud sql databases create "$db" --instance "$MYINST" --charset=utf8mb4 --collation=utf8mb4_unicode_ci >/dev/null; log "database $db created"; fi
  fi
fi

# ---- 2. random secrets -----------------------------------------------------------------------------------
step "random tenant and module secrets"
specs=("GATEWAY_AUTH_TOKEN:alnum:48" "MCP_TOKEN:alnum:48" "PULSE_AUTH_SECRET:b64url:0" "ADMIN_TEMP_PASSWORD:alnum:20")
has_module planka && specs+=("PLANKA_ADMIN_PASSWORD:alnum:24" "PLANKA_SECRET_KEY:alnum:64")
has_module twenty && specs+=("TWENTY_APP_SECRET:alnum:64" "TWENTY_OAUTH2_COOKIE_SECRET:b64url:0")
has_module mattermost && specs+=("MATTERMOST_AT_REST_KEY:alnum:32" "MATTERMOST_PUBLIC_LINK_SALT:alnum:32")
has_module open-webui && specs+=("OPENWEBUI_SECRET_KEY:alnum:40")
has_module rag-api && specs+=("RAG_API_TOKEN:alnum:40")
has_module docs && specs+=("DOCS_OAUTH2_COOKIE_SECRET:b64url:0")
# The site module's ExternalSecret always reads its oauth2-proxy cookie secret, sso on or off (U17).
has_module site && specs+=("SITE_OAUTH2_COOKIE_SECRET:b64url:0")
has_module akaunting && specs+=("AKAUNTING_APP_KEY:laravel:0" "AKAUNTING_ADMIN_PASSWORD:alnum:24" "AKAUNTING_OAUTH2_COOKIE_SECRET:b64url:0")
for spec in "${specs[@]}"; do
  IFS=: read -r key kind n <<<"$spec"; sec="tenant--$SLUG--$key"
  if sm_has "$sec"; then log "exists  $sec"; continue; fi
  case "$kind" in alnum) rand_alnum "$n" > "$T/v" ;; laravel) printf 'base64:%s' "$(openssl rand -base64 32)" > "$T/v" ;; *) rand_b64url > "$T/v" ;; esac
  sm_create_from_file "$sec" "$T/v" "axle-managed-by=bootstrap,axle-tenant=$SLUG"; rm -f "$T/v"
done

# ---- 3. LiteLLM virtual keys -----------------------------------------------------------------------------
llm_key_live() { # <secret name>: LiteLLM accepts the stored key (GET /key/info as that key)
  local K code
  sec_read_var "$1" K || return 1
  axle kubectl -n platform port-forward svc/llm-proxy "$LLM_PF_PORT:4000" >/dev/null 2>&1 & PF=$!; pf_wait "$LLM_PF_PORT" llm-proxy
  code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$LLM_PF_PORT/key/info" -K <(bearer "$K") || true)
  kill $PF 2>/dev/null || true; PF=""; unset K
  [ "$code" = 200 ]
}
mint_llm_key() { # <secret name> <alias> <budget usd>
  local sec=$1 alias=$2 budget=$3 code stale=0
  # A stored key LiteLLM no longer knows (a re-created proxy after a destroy + re-apply, U17) is replaced, not kept.
  if sm_has "$sec"; then
    if [ $DRY = 1 ] || llm_key_live "$sec"; then log "exists  $sec"; return 0; fi
    log "stale   $sec (LiteLLM does not know it); minting a new one"; stale=1
  fi
  [ $DRY = 1 ] && { log "would mint LiteLLM key $alias -> $sec"; return 0; }
  sec_read_var platform--llm-proxy--MASTER_KEY MK || die "cannot read the LiteLLM master key"
  axle kubectl -n platform port-forward svc/llm-proxy "$LLM_PF_PORT:4000" >/dev/null 2>&1 & PF=$!; pf_wait "$LLM_PF_PORT" llm-proxy
  jq -n --arg alias "$alias" --arg slug "$SLUG" --argjson budget "$budget" --arg models "$MODELS" \
    '{key_alias:$alias, models:($models|split(",")), max_budget:$budget, budget_duration:"30d", metadata:{tenant:$slug, "managed-by":"axle-migrate"}}' > "$T/req.json"
  code=$(curl -s -m 30 -o "$T/key.json" -w '%{http_code}' -X POST "http://127.0.0.1:$LLM_PF_PORT/key/generate" -K <(bearer "$MK") -H 'content-type: application/json' --data-binary @"$T/req.json" || true)
  kill $PF 2>/dev/null || true; PF=""; unset MK
  [ "$code" = 200 ] || die "LiteLLM /key/generate answered HTTP $code for $alias"
  jq -r '.key' "$T/key.json" | tr -d '\n' > "$T/k"; rm -f "$T/key.json" "$T/req.json"
  [ -s "$T/k" ] || die "empty key for $alias"
  if [ $stale = 1 ]; then sec_add_version "$sec" "$T/k"; else sm_create_from_file "$sec" "$T/k" "axle-managed-by=bootstrap,axle-tenant=$SLUG"; fi
  rm -f "$T/k"
}
step "LiteLLM virtual keys"
mint_llm_key "tenant--$SLUG--LLM_PROXY_KEY" "tenant-$SLUG" "$BUDGET"
has_module open-webui && mint_llm_key "tenant--$SLUG--OPENWEBUI_LLM_KEY" "tenant-$SLUG-chat" "$BUDGET"

# ---- 3b. HTTP MemPalace bearer & Planka persona containers (#2416) --------------------------------------
inspect_spoke_prereqs() {
  local fleet_tools="${FLEET_TOOLS_DIR:-$(cd "$(dirname "$0")/../fleet" 2>/dev/null && pwd || true)}"
  python3 - "$FLEET_DIR" "$SLUG" "$fleet_tools" <<'PY'
import json, os, re, sys
fleet, slug, fleet_tools = sys.argv[1:4]
if not fleet_tools or not os.path.isdir(fleet_tools):
    sys.exit(f"fleetlib directory not found at '{fleet_tools}' (required for Planka client coverage validation)")
sys.path.insert(0, fleet_tools)
try:
    from fleetlib import yamlio, render as fl_render
except Exception as exc:
    sys.exit(f"failed to import fleetlib from '{fleet_tools}': {exc} (required for Planka client coverage validation)")

def load_yaml(path):
    return (yamlio.load_file(path) or {}) if os.path.exists(path) else {}

spoke_vals = load_yaml(os.path.join(fleet, "spokes", slug, "values.yaml")) or {}
spoke_mods_doc = load_yaml(os.path.join(fleet, "spokes", slug, "modules.yaml")) or {}
spoke_mods = spoke_mods_doc.get("modules") or []
hub_path = os.path.join(fleet, "hub", "values.yaml")
hub_vals = load_yaml(hub_path) if os.path.exists(hub_path) else None

mp = ((spoke_vals.get("gateway") or {}).get("memory") or {}).get("mempalace") or {}
mp_http = (mp.get("enabled", True) is not False) and (str(mp.get("transport") or "stdio") == "http")
mp_key = str(mp.get("tokenKey") or "MEMPALACE_HUB_TOKEN")
if mp_http and not re.fullmatch(r"[A-Z][A-Z0-9_]{1,63}", mp_key):
    sys.exit(f"invalid gateway.memory.mempalace.tokenKey: {mp_key}")

personas = fl_render.planka_expected_personas(spoke_mods)
containers = fl_render.planka_persona_secret_names(slug, personas) if personas else []
cov_errors = []
if personas and hub_vals is not None and os.path.exists(os.path.join(fleet, "spokes", slug, "values.yaml")):
    cov_errors = fl_render.validate_planka_client_coverage(
        hub_vals, {slug: spoke_mods}, {slug: spoke_vals}
    )

print(json.dumps({
    "mempalaceHttp": mp_http,
    "mempalaceKey": mp_key,
    "plankaContainers": containers,
    "coverageErrors": cov_errors,
}))
PY
}

prereq_json=$(inspect_spoke_prereqs) || die "invalid spoke prerequisites in $FLEET_DIR/spokes/$SLUG"
MP_HTTP=$(jq -r '.mempalaceHttp' <<<"$prereq_json")
MP_KEY=$(jq -r '.mempalaceKey' <<<"$prereq_json")
mapfile -t PLANKA_CONTAINERS < <(jq -r '.plankaContainers[]?' <<<"$prereq_json")
mapfile -t COVERAGE_ERRORS < <(jq -r '.coverageErrors[]?' <<<"$prereq_json")

if [ "${#COVERAGE_ERRORS[@]}" -gt 0 ]; then
  for e in "${COVERAGE_ERRORS[@]}"; do warn "client coverage: $e"; done
  [ $DRY = 1 ] || die "Planka gateway client coverage incomplete for $SLUG (${#COVERAGE_ERRORS[@]} error(s))"
fi

if [ "$MP_HTTP" = true ]; then
  step "HTTP MemPalace bearer prerequisite"
  mp_sec="tenant--$SLUG--$MP_KEY"
  if [ "$PROVIDER" = azure ]; then
    kv_locate "$mp_sec"
    show_err=""
    if show_err=$(az keyvault secret show --vault-name "$KV_VAULT" --name "$KV_NAME" --query id -o tsv 2>&1); then
      enabled_attr=$(az keyvault secret show --vault-name "$KV_VAULT" --name "$KV_NAME" --query attributes.enabled -o tsv 2>/dev/null || true)
      if [ "$enabled_attr" = "false" ]; then
        die "MemPalace secret $mp_sec ($KV_VAULT/$KV_NAME) is disabled in Key Vault; re-enable the existing version instead of rotating"
      fi
      log "exists  $mp_sec (keeping existing enabled version)"
    elif grep -qi "disabled" <<<"$show_err"; then
      die "MemPalace secret $mp_sec ($KV_VAULT/$KV_NAME) is disabled in Key Vault; re-enable the existing version instead of rotating"
    elif grep -qiE "forbidden|authorizationfailed|unauthorized" <<<"$show_err"; then
      die "no Key Vault read permission on $KV_VAULT/$KV_NAME (grant Key Vault Secrets User before gateway startup)"
    elif [ $DRY = 1 ]; then
      log "would create 32-byte MemPalace bearer $mp_sec"
    else
      (umask 077; rand_b64url > "$T/mp_tok")
      # Re-check immediately before setting to reduce race windows; concurrent creates never rotate an existing enabled secret.
      if ! kv_exists "$mp_sec"; then
        set_err=""
        if ! set_err=$(kv_set_file "$mp_sec" "$T/mp_tok" "axle-managed-by=bootstrap,axle-tenant=$SLUG,axle-purpose=mempalace" 2>&1); then
          rm -f "$T/mp_tok"
          if grep -qi "disabled" <<<"$set_err"; then
            die "MemPalace secret $mp_sec ($KV_VAULT/$KV_NAME) is disabled in Key Vault"
          fi
          kv_exists "$mp_sec" || die "failed to write $mp_sec to Key Vault: $set_err"
          log "exists  $mp_sec (concurrent write kept existing secret)"
        else
          rm -f "$T/mp_tok"
          log "created $mp_sec (32-byte bearer)"
        fi
      else
        rm -f "$T/mp_tok"
        log "exists  $mp_sec (keeping existing enabled version)"
      fi
    fi
  else
    if axle gcloud secrets describe "$mp_sec" >/dev/null 2>&1; then
      en_v=$(axle gcloud secrets versions list "$mp_sec" --filter='state=ENABLED' --format='value(name)' --limit=1 2>/dev/null || true)
      any_v=$(axle gcloud secrets versions list "$mp_sec" --format='value(name)' --limit=1 2>/dev/null || true)
      if [ -n "$any_v" ] && [ -z "$en_v" ]; then
        die "MemPalace secret $mp_sec has only DISABLED versions in Secret Manager; re-enable a version instead of rotating"
      elif [ -n "$en_v" ]; then
        log "exists  $mp_sec (keeping existing enabled version)"
      elif [ $DRY = 1 ]; then
        log "would add 32-byte MemPalace bearer version to $mp_sec"
      else
        (umask 077; rand_b64url > "$T/mp_tok")
        axle gcloud secrets versions add "$mp_sec" --data-file=- < "$T/mp_tok" >/dev/null
        rm -f "$T/mp_tok"
        log "added initial version to $mp_sec (32-byte bearer)"
      fi
    elif [ $DRY = 1 ]; then
      log "would create 32-byte MemPalace bearer $mp_sec"
    else
      (umask 077; rand_b64url > "$T/mp_tok")
      create_err=""
      if create_err=$(axle gcloud secrets create "$mp_sec" --replication-policy=automatic --data-file=- --labels="axle-managed-by=bootstrap,axle-tenant=$SLUG,axle-purpose=mempalace" < "$T/mp_tok" 2>&1); then
        rm -f "$T/mp_tok"
        log "created $mp_sec (32-byte bearer)"
      elif axle gcloud secrets describe "$mp_sec" >/dev/null 2>&1; then
        en_v=$(axle gcloud secrets versions list "$mp_sec" --filter='state=ENABLED' --format='value(name)' --limit=1 2>/dev/null || true)
        any_v=$(axle gcloud secrets versions list "$mp_sec" --format='value(name)' --limit=1 2>/dev/null || true)
        if [ -n "$any_v" ] && [ -z "$en_v" ]; then
          rm -f "$T/mp_tok"
          die "MemPalace secret $mp_sec has only DISABLED versions in Secret Manager"
        elif [ -n "$en_v" ]; then
          rm -f "$T/mp_tok"
          log "exists  $mp_sec (concurrent create kept existing version)"
        else
          axle gcloud secrets versions add "$mp_sec" --data-file=- < "$T/mp_tok" >/dev/null
          rm -f "$T/mp_tok"
          log "added initial version to $mp_sec (32-byte bearer)"
        fi
      else
        rm -f "$T/mp_tok"
        die "failed to create $mp_sec in Secret Manager: $create_err"
      fi
    fi
    # Verify tenant read access (roles/secretmanager.secretAccessor) before gateway startup. Fail closed if IAM cannot be read.
    proj_pol=""; sec_pol=""; iam_checked=0
    if proj_pol=$(axle gcloud projects get-iam-policy "$PROJECT" --format=json 2>/dev/null) && [ -n "$proj_pol" ]; then
      iam_checked=1
    else
      proj_pol=""
    fi
    if sec_pol=$(axle gcloud secrets get-iam-policy "$mp_sec" --format=json 2>/dev/null) && [ -n "$sec_pol" ]; then
      iam_checked=1
    else
      sec_pol=""
    fi
    if [ "$iam_checked" = 0 ]; then
      if [ $DRY = 1 ]; then
        warn "unable to verify roles/secretmanager.secretAccessor for tenant-$SLUG on $mp_sec (both project and secret get-iam-policy failed)"
      else
        die "cannot verify roles/secretmanager.secretAccessor for tenant-$SLUG@$PROJECT.iam.gserviceaccount.com on $mp_sec (both project and secret get-iam-policy failed); verify IAM read permissions and Terraform tenant_secrets before gateway startup"
      fi
    else
      if ! python3 - "$SLUG" "$PROJECT" "$mp_sec" "$proj_pol" "$sec_pol" <<'PY'
import json, sys
slug, project, sec, proj_raw, sec_raw = sys.argv[1:6]
want_sa = f"serviceAccount:tenant-{slug}@{project}.iam.gserviceaccount.com"
def has_binding(raw, is_secret_policy):
    if not raw.strip():
        return False
    try:
        pol = json.loads(raw)
    except Exception:
        return False
    if not isinstance(pol, dict):
        return False
    for b in pol.get("bindings") or []:
        if b.get("role") != "roles/secretmanager.secretAccessor":
            continue
        members = b.get("members") or []
        if want_sa not in members and not any(m.startswith(f"serviceAccount:tenant-{slug}@") for m in members):
            continue
        expr = ((b.get("condition") or {}).get("expression") or "")
        if is_secret_policy or not expr or f"tenant--{slug}--" in expr or sec in expr:
            return True
    return False

if has_binding(proj_raw, False) or has_binding(sec_raw, True):
    sys.exit(0)
sys.exit(1)
PY
      then
        die "tenant service account tenant-$SLUG@$PROJECT.iam.gserviceaccount.com lacks roles/secretmanager.secretAccessor for $mp_sec; apply Terraform tenant_secrets before gateway startup"
      fi
      log "iam ok  tenant-$SLUG secretAccessor verified for $mp_sec"
    fi
  fi
fi

if [ "${#PLANKA_CONTAINERS[@]}" -gt 0 ]; then
  step "Planka persona key containers (Terraform owns containers; identities hook owns key minting)"
  for psec in "${PLANKA_CONTAINERS[@]}"; do
    if [ "$PROVIDER" = azure ]; then
      kv_locate "$psec"
      show_err=""
      if show_err=$(az keyvault secret show --vault-name "$KV_VAULT" --name "$KV_NAME" --query id -o tsv 2>&1); then
        enabled_attr=$(az keyvault secret show --vault-name "$KV_VAULT" --name "$KV_NAME" --query attributes.enabled -o tsv 2>/dev/null || true)
        [ "$enabled_attr" != "false" ] || die "Planka persona secret $psec ($KV_VAULT/$KV_NAME) is disabled in Key Vault"
        log "exists  $psec ($KV_NAME enabled)"
      elif grep -qi "disabled" <<<"$show_err"; then
        die "Planka persona secret $psec ($KV_VAULT/$KV_NAME) is disabled in Key Vault"
      else
        log "pending $psec ($KV_NAME; identities hook will mint)"
      fi
    else
      if axle gcloud secrets describe "$psec" >/dev/null 2>&1; then
        en_v=$(axle gcloud secrets versions list "$psec" --filter='state=ENABLED' --format='value(name)' --limit=1 2>/dev/null || true)
        any_v=$(axle gcloud secrets versions list "$psec" --format='value(name)' --limit=1 2>/dev/null || true)
        if [ -n "$any_v" ] && [ -z "$en_v" ]; then
          die "Planka persona secret $psec has only DISABLED versions in Secret Manager"
        elif [ -n "$en_v" ]; then
          log "exists  $psec (enabled key present)"
        else
          log "exists  $psec (empty container; identities hook will mint)"
        fi
      elif [ $DRY = 1 ]; then
        warn "missing Planka secret container $psec in Secret Manager (Terraform must provision via tenant_planka_personas before identities hook runs)"
      else
        # Terraform owns int--planka--<slug>--*_API_KEY containers via planka_persona_secret_names.
        # Creating them outside Terraform causes 409 ALREADY_EXISTS on the next terraform apply.
        die "Planka secret container $psec does not exist in Secret Manager; provision it via Terraform (tenant_planka_personas) before running the Planka identities hook"
      fi
    fi
  done
fi

# ---- 4. governed gateway hash ----------------------------------------------------------------------------
step "governed gateway TENANT_TOKENS entry"
if [ $DRY = 1 ]; then log "would add the sha256 of tenant--$SLUG--MCP_TOKEN to platform--governed-gateway--TENANT_TOKENS"; else
  sec_read "tenant--$SLUG--MCP_TOKEN" | tr -d '\n' > "$T/mcp"
  h=$(sha256sum "$T/mcp" | cut -c1-64); rm -f "$T/mcp"
  sec_read platform--governed-gateway--TENANT_TOKENS > "$T/tt.json"
  state=$(python3 - "$T/tt.json" "$SLUG" "$h" <<'PY'
import json, sys
p, slug, h = sys.argv[1:4]; d = json.load(open(p))
cur = d.get(slug, {}).get("sha256")
cur = cur if isinstance(cur, list) else ([cur] if cur else [])
if h in cur: print("present"); sys.exit()
d[slug] = {"sha256": (cur + [h]) if cur else h}
json.dump(d, open(p, "w"), indent=1); print("added")
PY
)
  if [ "$state" = added ]; then sec_add_version platform--governed-gateway--TENANT_TOKENS "$T/tt.json"; log "TENANT_TOKENS: new version carrying $SLUG"; else log "TENANT_TOKENS already carries the $SLUG hash"; fi
  rm -f "$T/tt.json"
fi

# ---- 5. Control API tenant + token -----------------------------------------------------------------------
step "Control API tenant record and tenant token"
if [ $DRY = 1 ]; then log "would upsert tenant $SLUG and mint tenant--$SLUG--CONTROL_API_TOKEN"; else
  sec_read_var platform--control-api--HUB_TOKEN HUB || die "cannot read the hub token"
  axle kubectl -n platform port-forward svc/control-api "$CAPI_PF_PORT:8080" >/dev/null 2>&1 & PF=$!; pf_wait "$CAPI_PF_PORT" control-api
  packName=$(fleet_values values.yaml "d['pack']['name']"); packVersion=$(fleet_values values.yaml "d['pack']['version']")
  code=$(curl -s -m 20 -o "$T/t.json" -w '%{http_code}' -X POST "http://127.0.0.1:$CAPI_PF_PORT/api/tenants" -K <(bearer "$HUB") -H 'content-type: application/json' \
    -d "$(jq -n --arg s "$SLUG" --arg p "$PROFILE" --arg d "$DISPLAY" --arg pn "${packName:-spoke-base}" --arg pv "${packVersion:-0.0.0}" --argjson b "$BUDGET" '{slug:$s, profile:$p, displayName:$d, packName:$pn, packVersion:$pv, budgets:{monthlyUsd:$b}}')" || true)
  log "tenant upsert: HTTP $code"
  live=0
  if sm_has "tenant--$SLUG--CONTROL_API_TOKEN" && sec_read_var "tenant--$SLUG--CONTROL_API_TOKEN" TT; then
    code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$CAPI_PF_PORT/api/tenants/$SLUG/audit?limit=1" -K <(bearer "$TT") || true)
    unset TT
    # shellcheck disable=SC2015  # third command runs when the && chain is false, including a failing middle command
    [ "$code" = 200 ] && live=1 || log "stale   tenant--$SLUG--CONTROL_API_TOKEN (the Control API answers $code); minting a new one"
  fi
  if [ $live = 1 ]; then log "exists  tenant--$SLUG--CONTROL_API_TOKEN"; else
    code=$(curl -s -m 20 -o "$T/tok.json" -w '%{http_code}' -X POST "http://127.0.0.1:$CAPI_PF_PORT/api/tenants/$SLUG/tokens" -K <(bearer "$HUB") -H 'content-type: application/json' -d '{"name":"sidecar"}' || true)
    log "tenant token: HTTP $code $(jq -c 'del(.token) | {id, secretName}' "$T/tok.json" 2>/dev/null || true)"
    rm -f "$T/tok.json"
    # shellcheck disable=SC2015  # third command runs when the && chain is false, including a failing middle command
    sm_has "tenant--$SLUG--CONTROL_API_TOKEN" && log "tenant--$SLUG--CONTROL_API_TOKEN written by the Control API" || warn "tenant--$SLUG--CONTROL_API_TOKEN not present after the mint"
  fi
  kill $PF 2>/dev/null || true; PF=""; unset HUB
fi
log "done"
