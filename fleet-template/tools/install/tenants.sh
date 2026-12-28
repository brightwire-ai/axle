#!/usr/bin/env bash
# Each tenant of .axle-fleet.yaml generated.tenants (plan unit A16d), once the hub, Keycloak and LiteLLM run:
#   secrets    tools/migrate/mint-tenant-secrets.sh <slug> --provider azure --skip-databases: the random tenant and
#              module secrets into the tenant vault, the LiteLLM virtual keys (port-forward, master key), the Control
#              API tenant upsert and tenant token (tenant--<slug>--CONTROL_API_TOKEN, stored by the API), the governed
#              gateway's hash of the tenant MCP token; then a check that the secrets the spoke reads exist
#   roles      the gen-sql-prepare.py <slug> <modules> --provider azure --roles Job: login roles of the module databases
#              Terraform created (modules/postgres, modules/mysql), with the passwords Terraform generated into the
#              tenant vault, then the hardening. The platform ClusterSecretStore cannot read a tenant vault (PRD T5),
#              so this step copies those passwords into Secret platform/sql-prepare-<slug>-roles (0600 files, never a
#              value on an argv) for the Job's lifetime and deletes it afterwards
#   sync       a force-sync of the tenant's ExternalSecrets, so the spoke does not wait for the next refresh
# State key tenant-<slug> in ConfigMap argocd/axle-install-state: the tenant's modules and the rendered Job (which
# carries no secret), so a re-run changes nothing and a module added later runs the tenant again; FORCE=1 re-runs
# every tenant (after a password rotation). Needs python3, curl, jq and openssl (the mint).
. "$(dirname "$0")/lib.sh"
need python3 curl jq openssl
MINT="${MINT:-$AXLE/tools/migrate/mint-tenant-secrets.sh}"
GEN_SQL="${GEN_SQL:-$AXLE/tools/migrate/gen-sql-prepare.py}"
prefix=$(meta namePrefix) host=$(meta postgresFqdn) admin=$(meta postgresAdminLogin)
value hub/values.yaml controlApi.db.sslCa > "$RUN/db-ca.pem"
kv_has() { "$AZ" keyvault secret show --vault-name "$1" --name "$2" --query id -o tsv > /dev/null 2>&1; }

# tenant_facts <slug>  -> "<vault> <modules csv> <database modules csv> <mysql host or ->" from the tenant's
# generated files (spokes/<slug>/values.yaml secrets.azure.vaultUrl, modules.yaml).
tenant_facts() {
  python3 - "$FLEET/spokes/$1" "$AXLE/tools/fleet" <<'PY'
import os, re, sys
sys.path.insert(0, sys.argv[2])
from fleetlib import yamlio
d = sys.argv[1]
if not os.path.isdir(d):
    sys.exit(f"{d} is missing (re-render the fleet with tools/fleet/new-fleet.py)")
v = yamlio.load_file(os.path.join(d, "values.yaml")) or {}
url = (((v.get("secrets") or {}).get("azure") or {}).get("vaultUrl")) or ""
m = re.fullmatch(r"https://([a-z0-9-]{3,24})\.vault\.azure\.net/?", url)
if not m:
    sys.exit(f"{d}/values.yaml has no secrets.azure.vaultUrl")
p = os.path.join(d, "modules.yaml")
mods = [x for x in ((yamlio.load_file(p) or {}).get("modules") or []) if x.get("enabled", True)] if os.path.exists(p) else []
names = [x["name"] for x in mods]
db = [n for n in names if n in ("planka", "twenty", "mattermost", "open-webui", "rag-api", "akaunting")]
my = next((((x.get("values") or {}).get("database") or {}).get("host") for x in mods if x["name"] == "akaunting"), None)
print(m[1], ",".join(names) or "-", ",".join(db) or "-", my or "-")
PY
}
# KEY of tenant--<slug>--<KEY>_DB_PASSWORD per database module (Terraform modules/postgres, modules/mysql).
db_key() { case "$1" in open-webui) echo OPENWEBUI ;; rag-api) echo RAG ;; *) tr '[:lower:]' '[:upper:]' <<< "$1" ;; esac; }

# Validate Planka gateway client coverage and emit "<mp_http 0|1> <mp_key>" for a tenant.
tenant_planka_and_mempalace() {
  python3 - "$1" "$FLEET" "$AXLE/tools/fleet" <<'PY'
import os, re, sys
slug, fleet, fleet_tools = sys.argv[1:4]
sys.path.insert(0, fleet_tools)
from fleetlib import yamlio, render

def load_opt(path):
    return (yamlio.load_file(path) or {}) if os.path.exists(path) else {}

vals = load_opt(os.path.join(fleet, "spokes", slug, "values.yaml"))
mods = (load_opt(os.path.join(fleet, "spokes", slug, "modules.yaml")) or {}).get("modules") or []
hub_p = os.path.join(fleet, "hub", "values.yaml")
if os.path.exists(hub_p) and os.path.exists(os.path.join(fleet, "spokes", slug, "values.yaml")):
    errs = render.validate_planka_client_coverage(load_opt(hub_p), {slug: mods}, {slug: vals})
    if errs:
        for e in errs:
            print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(2)

mp = ((vals.get("gateway") or {}).get("memory") or {}).get("mempalace") or {}
mp_http = (mp.get("enabled", True) is not False) and (str(mp.get("transport") or "stdio") == "http")
mp_key = str(mp.get("tokenKey") or "MEMPALACE_HUB_TOKEN")
if mp_http and not re.fullmatch(r"[A-Z][A-Z0-9_]{1,63}", mp_key):
    print(f"ERROR: invalid gateway.memory.mempalace.tokenKey: {mp_key}", file=sys.stderr)
    sys.exit(2)
print(f"{1 if mp_http else 0} {mp_key}")
PY
}

for slug in $(meta tenants); do
  facts=$(tenant_facts "$slug") || die "spokes/$slug: cannot read the tenant's vault and modules"
  read -r vault modules dbmods myhost <<< "$facts"
  mp_info=$(tenant_planka_and_mempalace "$slug") || die "spokes/$slug: Planka client coverage or MemPalace prerequisite check failed"
  read -r mp_http mp_key <<< "$mp_info"
  job="$RUN/sql-prepare-$slug.yaml"; : > "$job"
  if [ "$dbmods" != - ]; then
    args=("$slug" "$dbmods" --provider azure --roles --host "$host" --admin "$admin" --ca-file "$RUN/db-ca.pem" --out "$job")
    [ "$myhost" = - ] || args+=(--mysql-host "$myhost")
    python3 "$GEN_SQL" "${args[@]}" >&2 || die "gen-sql-prepare.py --roles failed for $slug"
  fi
  # The tenant's Pulse OIDC client secret comes from the hub realm bootstrap (Secret
  # platform/tenant--<slug>--keycloak-client-pulse), which can finish after the tenant was provisioned (U17), so it is
  # copied into the tenant vault on every run when it differs.
  if "$KUBECTL" -n platform get secret "tenant--$slug--keycloak-client-pulse" -o 'jsonpath={.data.clientSecret}' > "$RUN/$slug-pulse.b64" 2> /dev/null &&
     [ -s "$RUN/$slug-pulse.b64" ]; then
    base64 -d < "$RUN/$slug-pulse.b64" > "$RUN/$slug-pulse"; rm -f "$RUN/$slug-pulse.b64"
    if ! { kv_to_file "$vault" tenant--PULSE-OIDC-CLIENT-SECRET "$RUN/$slug-pulse-current" &&
         cmp -s <(tr -d '\n' < "$RUN/$slug-pulse") <(tr -d '\n' < "$RUN/$slug-pulse-current"); }; then
      "$AZ" keyvault secret set --vault-name "$vault" --name tenant--PULSE-OIDC-CLIENT-SECRET --file "$RUN/$slug-pulse" --encoding utf-8 \
        --content-type text/plain --tags "axle-name=tenant--$slug--PULSE_OIDC_CLIENT_SECRET" axle-managed-by=axle-install > /dev/null ||
        die "writing tenant--PULSE-OIDC-CLIENT-SECRET to $vault failed"
      "$KUBECTL" -n "spoke-$slug" annotate externalsecrets --all "force-sync=$(date -u +%s)" --overwrite > /dev/null 2>&1 || true
      log "tenant $slug: Pulse OIDC client secret copied from the realm bootstrap"
    fi
    rm -f "$RUN/$slug-pulse" "$RUN/$slug-pulse-current"
  else
    rm -f "$RUN/$slug-pulse.b64"
    log "tenant $slug: platform/tenant--$slug--keycloak-client-pulse not written yet (realm bootstrap); the next run copies it"
  fi
  # The mint script and spoke values are part of the state: a release or spoke toggle (e.g. HTTP MemPalace)
  # re-runs the tenant (the mint keeps every existing secret; U17: SITE_OAUTH2_COOKIE_SECRET was added after provisioning).
  want=$({ echo "$slug $modules $mp_http $mp_key"; cat "$job" "$MINT"; [ ! -f "$FLEET/spokes/$slug/values.yaml" ] || cat "$FLEET/spokes/$slug/values.yaml"; } | sha)
  if [ "$(state_get "tenant-$slug")" = "$want" ] && [ "${FORCE:-0}" != 1 ]; then
    log "tenant $slug already provisioned (modules ${modules//,/ })"
    continue
  fi

  log "tenant $slug: secrets (modules ${modules//,/ })"
  margs=("$slug" --provider azure --skip-databases)
  [ "$modules" = - ] || margs+=(--modules "$modules")
  AXLE_AZURE_PREFIX="$prefix" MIGRATE_HOME="$RUN/migrate" FLEET_DIR="$FLEET" AXLE_KUBECONFIG="$KUBECONFIG" \
    bash "$MINT" "${margs[@]}" > "$RUN/mint-$slug.log" 2>&1 || { tail -30 "$RUN/mint-$slug.log" >&2;
    die "mint-tenant-secrets.sh failed for $slug (log under \$RUN/migrate/$slug/logs)"; }
  cat "$RUN/mint-$slug.log" >&2
  # A key the re-created LiteLLM or Control API no longer knew was minted again (U17 destroy proof): the spoke's pods
  # hold the old value until their Secrets re-sync and they restart.
  restart=0; grep -q "stale   " "$RUN/mint-$slug.log" && restart=1
  for k in GATEWAY-AUTH-TOKEN MCP-TOKEN PULSE-AUTH-SECRET LLM-PROXY-KEY; do
    kv_has "$vault" "tenant--$k" || die "tenant--$slug--${k//-/_} is not in $vault after the mint"
  done
  if [ "$mp_http" = 1 ]; then
    kv_has "$vault" "tenant--${mp_key//_/-}" || die "tenant--$slug--$mp_key is not in $vault after the mint (required for HTTP MemPalace)"
  fi
  kv_has "$vault" tenant--CONTROL-API-TOKEN ||
    die "the Control API stored no tenant--$slug--CONTROL_API_TOKEN in $vault (is $slug in controlApi.tenants of hub/values.yaml, and the Control API identity Secrets Officer on the tenant vault?)"

  if [ "$dbmods" != - ]; then
    log "tenant $slug: database roles (${dbmods//,/ })"
    files=()
    for m in ${dbmods//,/ }; do
      k="$(db_key "$m")_DB_PASSWORD"
      kv_to_file "$vault" "tenant--${k//_/-}" "$RUN/$slug-$k.tsv" ||
        die "$vault has no tenant--$slug--${k} (terraform apply with $slug in tenant_slugs and $m in tenant_module_names)"
      # kv_to_file writes the value exactly; tr stays as a guard: the role password must equal the vault value.
      tr -d '\n' < "$RUN/$slug-$k.tsv" > "$RUN/$slug-$k"
      files+=("--from-file=$k=$RUN/$slug-$k")
    done
    "$KUBECTL" -n platform create secret generic "sql-prepare-$slug-roles" --dry-run=client -o json "${files[@]}" > "$RUN/$slug-roles.json"
    rm -f "$RUN/$slug-"*_DB_PASSWORD "$RUN/$slug-"*_DB_PASSWORD.tsv
    "$KUBECTL" wait --for=condition=Ready clustersecretstore/axle-platform --timeout=15m > /dev/null ||
      die "ClusterSecretStore axle-platform is not Ready (hub Application, external-secrets identity)"
    "$KUBECTL" delete -f "$job" --ignore-not-found --wait=true > /dev/null 2>&1 || true
    "$KUBECTL" apply --server-side --field-manager=axle-install --force-conflicts -f "$RUN/$slug-roles.json" > /dev/null ||
      die "creating Secret platform/sql-prepare-$slug-roles failed"
    rm -f "$RUN/$slug-roles.json"
    ok=0
    "$KUBECTL" apply -f "$job" > /dev/null && "$KUBECTL" -n platform wait --for=condition=complete "job/sql-prepare-$slug" --timeout=10m > /dev/null 2>&1 && ok=1
    "$KUBECTL" -n platform logs "job/sql-prepare-$slug" --all-containers > "$RUN/sql-prepare-$slug.log" 2>&1 || true
    tail -30 "$RUN/sql-prepare-$slug.log" >&2
    "$KUBECTL" delete -f "$job" --ignore-not-found > /dev/null 2>&1 || true
    "$KUBECTL" -n platform delete secret "sql-prepare-$slug-roles" --ignore-not-found > /dev/null 2>&1 || true
    [ "$ok" = 1 ] || die "Job platform/sql-prepare-$slug did not complete (log above)"
  fi

  "$KUBECTL" -n "spoke-$slug" annotate externalsecrets --all "force-sync=$(date -u +%s)" --overwrite > /dev/null 2>&1 ||
    log "spoke-$slug has no ExternalSecrets yet (they sync on their own once the spoke renders)"
  mp_waited=0
  if [ "$mp_http" = 1 ] && "$KUBECTL" -n "spoke-$slug" get secret gateway-tokens > /dev/null 2>&1; then
    mp_synced=0
    mp_sleep="${MEMPALACE_SYNC_SLEEP:-2}"
    mp_timeout="${MEMPALACE_SYNC_TIMEOUT:-${RESYNC_SECONDS:-20}}"
    if [ -n "${MEMPALACE_SYNC_TRIES:-}" ]; then
      mp_tries="$MEMPALACE_SYNC_TRIES"
    elif [ "$mp_sleep" -gt 0 ] 2> /dev/null; then
      mp_tries=$(( (mp_timeout + mp_sleep - 1) / mp_sleep + 1 ))
    else
      mp_tries=3
    fi
    for mp_i in $(seq "$mp_tries"); do
      if "$KUBECTL" -n "spoke-$slug" get secret gateway-tokens -o "jsonpath={.data.$mp_key}" 2> /dev/null | grep -q .; then
        mp_synced=1; break
      fi
      if [ "$mp_i" -lt "$mp_tries" ]; then
        sleep "$mp_sleep"
        mp_waited=$((mp_waited + mp_sleep))
      fi
    done
    [ "$mp_synced" = 1 ] || die "spoke-$slug/gateway-tokens is missing $mp_key after ${mp_waited}s (ExternalSecret sync failed or ExternalSecret does not map $mp_key)"
    log "tenant $slug: HTTP MemPalace bearer $mp_key verified in spoke-$slug/gateway-tokens"
  fi
  if [ "$restart" = 1 ]; then
    rem=$(( ${RESYNC_SECONDS:-20} - mp_waited ))
    [ "$rem" -gt 0 ] && sleep "$rem"  # ESO writes the re-synced Secrets a few seconds after the force-sync
    # shellcheck disable=SC2015  # third command runs when the && chain is false, including a failing middle command
    "$KUBECTL" -n "spoke-$slug" rollout restart deployment > /dev/null 2>&1 &&
      log "tenant $slug: re-minted keys re-synced; spoke-$slug Deployments restarted" ||
      log "tenant $slug: re-minted keys re-synced; no Deployment to restart in spoke-$slug"
  fi
  state_set "tenant-$slug" "$want"
  log "tenant $slug provisioned"
done
