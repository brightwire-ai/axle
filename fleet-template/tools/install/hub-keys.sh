#!/usr/bin/env bash
# The hub agents' credentials that need a running platform (mint-platform-secrets.sh lists them as pending), each
# written to the platform vault only when absent, values through 0600 files only:
#   platform--hub-agents--LLM-PROXY-KEY             LiteLLM virtual key (alias hub-agents, the fleet model allowlist),
#                                                   POST /key/generate with the master key, through a port-forward
#   platform--hub-agents--CONTROL-API-TOKEN         Control API tenant token of slug hub, POST /api/tenants/hub/tokens
#                                                   with the hub token ({return: true}), through a port-forward
#   platform--hub-agents--CONTROL-API-TOKEN-<SEAT> one Control API hub-agent token per hub seat (.axle-fleet.yaml
#                                                   generated.install.hubSeats, <seat>:<role>), POST /api/tokens with the
#                                                   hub token ({kind: hub-agent, persona, role, return: true})
#   platform--hub-agents--PULSE-OIDC-CLIENT-SECRET  copied from Secret platform/keycloak-client-pulse (realm bootstrap)
#   platform--hub-agents--MEMPALACE-HUB-TOKEN       32-byte URL-safe base64 bearer when hub/agents-values.yaml enables
#                                                   gateway.memory.mempalace.transport: http (create-if-absent; never rotated)
#   platform--governed-gateway--TENANT-TOKENS       gains {"hub": {"sha256": <sha256 of the hub agents' MCP token>}}
# Needs curl and python3. LLM_PORT / CAPI_PORT pick the local ports (default 14000 / 18080).
. "$(dirname "$0")/lib.sh"
need curl python3
vault=$(meta platformVault)
mp_lock="axle-hub-mempalace-mint-lock"
mp_lock_held=0
mp_lock_rv=""
mp_key=""
mp_lock_release() {
  if [ "${mp_lock_held:-0}" = 1 ] && [ -n "${mp_lock_rv:-}" ]; then
    python3 - "$mp_lock" "$mp_lock_rv" "$mp_key" "$RUN/mp-lock-rel.json" <<'PY'
import json, sys
name, rv, key, out = sys.argv[1:5]
doc = {
    "apiVersion": "v1",
    "kind": "ConfigMap",
    "metadata": {"name": name, "namespace": "argocd", "resourceVersion": rv},
    "data": {"key": key, "owner": "", "expiresAt": "0"},
}
with open(out, "w") as f:
    json.dump(doc, f)
PY
    "$KUBECTL" -n argocd replace -f "$RUN/mp-lock-rel.json" > /dev/null 2>&1 || true
    rm -f "$RUN/mp-lock-rel.json"
    mp_lock_held=0
    mp_lock_rv=""
  fi
}
cleanup() {
  mp_lock_release
  rm -f "$RUN/mp-tok" "$RUN/mp-want" "$RUN/mp-got.b64" "$RUN/mp-got" "$RUN/mp-lock.json" "$RUN/mp-lock-out.json" "$RUN/mp-lock-rel.json"
  stop
}
trap cleanup EXIT
restale=""

if kv platform--hub-agents--LLM-PROXY-KEY && llm_key_live platform--hub-agents--LLM-PROXY-KEY; then
  log "hub agents' LiteLLM key present and accepted by LiteLLM"
else
  kv platform--hub-agents--LLM-PROXY-KEY && { log "hub agents' LiteLLM key in the vault is unknown to LiteLLM (a re-created proxy); minting a new one"; restale=1; }
  python3 - "$FLEET/policies/model-allowlist.yaml" "$AXLE/tools/fleet" > "$RUN/key-req.json" <<'PY'
import json, sys
sys.path.insert(0, sys.argv[2])
from fleetlib import yamlio
models = ((yamlio.load_file(sys.argv[1]) or {}).get("models") or {}).get("default") or ["default"]
print(json.dumps({"key_alias": "hub-agents", "models": models, "metadata": {"tenant": "hub", "managed-by": "axle-install"}}))
PY
  llm_mint /key/generate "$RUN/key-req.json" "$RUN/k"
  put platform--hub-agents--LLM-PROXY-KEY "$RUN/k" platform--hub-agents--LLM_PROXY_KEY
  log "hub agents' LiteLLM key minted"
fi

if kv platform--hub-agents--CONTROL-API-TOKEN && capi_token_live platform--hub-agents--CONTROL-API-TOKEN hub; then
  log "hub agents' Control API token present and accepted by the Control API"
else
  kv platform--hub-agents--CONTROL-API-TOKEN && { log "hub agents' Control API token in the vault is unknown to the Control API (a re-created database); minting a new one"; restale=1; }
  kv_to_file "$vault" platform--control-api--HUB-TOKEN "$RUN/ht" || die "platform--control-api--HUB-TOKEN is missing (secrets.sh)"
  port="${CAPI_PORT:-18080}"; forward control-api "$port" 8080
  { printf 'header = "authorization: Bearer '; tr -d '\n' < "$RUN/ht"; printf '"\n'; } | write_private "$RUN/ht.curl"; rm -f "$RUN/ht"
  code=$(curl -s -m 30 -K "$RUN/ht.curl" -H 'content-type: application/json' \
    --data '{"label":"hub-agents gateway","return":true,"storeInSecretManager":false}' \
    -o "$RUN/tok.json" -w '%{http_code}' "http://127.0.0.1:$port/api/tenants/hub/tokens" || true)
  stop; rm -f "$RUN/ht.curl"
  [ "$code" = 201 ] || die "Control API POST /api/tenants/hub/tokens answered HTTP $code (is tenant hub in controlApi.tenants?)"
  python3 -c 'import json,sys; sys.stdout.write(json.load(open(sys.argv[1]))["token"])' "$RUN/tok.json" | write_private "$RUN/t"; rm -f "$RUN/tok.json"
  put platform--hub-agents--CONTROL-API-TOKEN "$RUN/t" platform--hub-agents--CONTROL_API_TOKEN
  log "hub agents' Control API token minted"
fi

# Hub seats (the hub-customer pack's main, engineering and reviewer). hub/agents-values.yaml syncs each
# token into gateway-tokens and the pack's control-api plugin reads it as AXLE_CONTROL_API_TOKEN_<SEAT>; the Control API
# wakes and hands work to the seats these tokens name. A fleet on the `hub` pack, or rendered before hubSeats, lists none.
seats=$(meta hubSeats 2> /dev/null || true)
minted=""
for entry in $seats; do
  seat=${entry%%:*} role=${entry#*:}
  [[ "$seat" =~ ^[a-z][a-z0-9-]{0,40}$ && "$role" =~ ^[a-z]+$ ]] || die "generated.install.hubSeats entry $entry is not <seat>:<role>"
  key="CONTROL_API_TOKEN_$(printf '%s' "$seat" | tr 'a-z-' 'A-Z_')"
  name="platform--hub-agents--$(printf '%s' "$key" | tr '_' '-')"
  if kv "$name" && capi_agent_live "$name"; then
    log "hub seat $seat: Control API token present and accepted by the Control API"; continue
  fi
  kv "$name" && { log "hub seat $seat: Control API token in the vault is unknown to the Control API (a re-created database); minting a new one"; restale=1; }
  kv_to_file "$vault" platform--control-api--HUB-TOKEN "$RUN/ht" || die "platform--control-api--HUB-TOKEN is missing (secrets.sh)"
  port="${CAPI_PORT:-18080}"; forward control-api "$port" 8080
  { printf 'header = "authorization: Bearer '; tr -d '\n' < "$RUN/ht"; printf '"\n'; } | write_private "$RUN/ht.curl"; rm -f "$RUN/ht"
  printf '{"kind":"hub-agent","persona":"%s","role":"%s","label":"hub seat %s","return":true,"storeInSecretManager":false}' \
    "$seat" "$role" "$seat" > "$RUN/seat-req.json"
  code=$(curl -s -m 30 -K "$RUN/ht.curl" -H 'content-type: application/json' --data-binary @"$RUN/seat-req.json" \
    -o "$RUN/tok.json" -w '%{http_code}' "http://127.0.0.1:$port/api/tokens" || true)
  stop; rm -f "$RUN/ht.curl" "$RUN/seat-req.json"
  [ "$code" = 201 ] || { rm -f "$RUN/tok.json"; die "Control API POST /api/tokens for hub seat $seat ($role) answered HTTP $code (is tenant hub in controlApi.tenants?)"; }
  python3 -c 'import json,sys; sys.stdout.write(json.load(open(sys.argv[1]))["token"])' "$RUN/tok.json" | write_private "$RUN/t"; rm -f "$RUN/tok.json"
  put "$name" "$RUN/t" "platform--hub-agents--$key"
  log "hub seat $seat: Control API token minted (role $role)"
  minted=1
done
# A running hub (gateway-tokens already synced) reads the new seat tokens only after a re-sync and a restart: the
# container's env is fixed when it starts. A first install has no gateway-tokens yet and needs neither.
if [ -n "$minted" ] && "$KUBECTL" -n hub get secret gateway-tokens > /dev/null 2>&1; then restale=1; fi

# Hub Pulse read token (#1188): persona pulse, a read-only subset of the reliability role.
# Viewers and the service fallback use it. Writes stay on the signed-in hub admin.
# Vault name uses dashes (Key Vault); the logical name keeps the underscores the chart asks for.
pulse_name=platform--hub-agents--CONTROL-API-TOKEN-PULSE
if kv "$pulse_name" && capi_agent_live "$pulse_name"; then
  log "hub Pulse Control API token present and accepted by the Control API"
else
  kv "$pulse_name" && { log "hub Pulse Control API token in the vault is unknown to the Control API (a re-created database); minting a new one"; restale=1; }
  kv_to_file "$vault" platform--control-api--HUB-TOKEN "$RUN/ht" || die "platform--control-api--HUB-TOKEN is missing (secrets.sh)"
  port="${CAPI_PORT:-18080}"; forward control-api "$port" 8080
  { printf 'header = "authorization: Bearer '; tr -d '\n' < "$RUN/ht"; printf '"\n'; } | write_private "$RUN/ht.curl"; rm -f "$RUN/ht"
  printf '%s\n' '{"kind":"hub-agent","persona":"pulse","role":"reliability","scopes":["telemetry:read","tenants:read","requests:read","runners:read","fleet:read","audit:read","releases:read","diagnostics:read","llmproxy:read"],"label":"hub pulse","return":true,"storeInSecretManager":false}' > "$RUN/pulse-req.json"
  code=$(curl -s -m 30 -K "$RUN/ht.curl" -H 'content-type: application/json' --data-binary @"$RUN/pulse-req.json" \
    -o "$RUN/tok.json" -w '%{http_code}' "http://127.0.0.1:$port/api/tokens" || true)
  stop; rm -f "$RUN/ht.curl" "$RUN/pulse-req.json"
  [ "$code" = 201 ] || { rm -f "$RUN/tok.json"; die "Control API POST /api/tokens for hub Pulse answered HTTP $code"; }
  python3 -c 'import json,sys; sys.stdout.write(json.load(open(sys.argv[1]))["token"])' "$RUN/tok.json" | write_private "$RUN/t"; rm -f "$RUN/tok.json"
  put "$pulse_name" "$RUN/t" platform--hub-agents--CONTROL_API_TOKEN_PULSE
  log "hub Pulse Control API token minted (read-only)"
  if "$KUBECTL" -n hub get secret pulse-secrets > /dev/null 2>&1; then
    "$KUBECTL" -n hub rollout restart deploy/pulse > /dev/null 2>&1 && log "hub Pulse restarted so it reads the new token" || true
  fi
fi

"$KUBECTL" -n platform get secret keycloak-client-pulse -o 'jsonpath={.data.clientSecret}' > "$RUN/pulse.b64" 2> /dev/null || : > "$RUN/pulse.b64"
if [ -s "$RUN/pulse.b64" ]; then
  python3 -c 'import base64,sys; sys.stdout.write(base64.b64decode(open(sys.argv[1]).read()).decode())' "$RUN/pulse.b64" > "$RUN/pulse"
  if kv_to_file "$vault" platform--hub-agents--PULSE-OIDC-CLIENT-SECRET "$RUN/pulse-current" && cmp -s <(tr -d '\n' < "$RUN/pulse") <(tr -d '\n' < "$RUN/pulse-current"); then
    log "hub Pulse client secret present"; rm -f "$RUN/pulse"
  else
    put platform--hub-agents--PULSE-OIDC-CLIENT-SECRET "$RUN/pulse" platform--hub-agents--PULSE_OIDC_CLIENT_SECRET
    log "hub Pulse client secret copied from platform/keycloak-client-pulse"
  fi
  rm -f "$RUN/pulse-current"
else
  log "platform/keycloak-client-pulse not written yet (realm bootstrap); the next run copies it"
fi
rm -f "$RUN/pulse.b64"

kv_to_file "$vault" platform--hub-agents--MCP-TOKEN "$RUN/mcp" || die "platform--hub-agents--MCP-TOKEN is missing (secrets.sh)"
kv_to_file "$vault" platform--governed-gateway--TENANT-TOKENS "$RUN/tt.json" || die "platform--governed-gateway--TENANT-TOKENS is missing"
state=$(python3 - "$RUN/tt.json" "$RUN/mcp" <<'PY'
import hashlib, json, sys
with open(sys.argv[1]) as f:
    tt = json.load(f)
with open(sys.argv[2], "rb") as f:
    h = hashlib.sha256(f.read().strip()).hexdigest()
cur = (tt.get("hub") or {}).get("sha256")
if cur == h or (isinstance(cur, list) and h in cur):
    print("present")
else:
    tt["hub"] = {"sha256": h}
    with open(sys.argv[1], "w") as f:
        json.dump(tt, f, sort_keys=True)
    print("added")
PY
)
rm -f "$RUN/mcp"
if [ "$state" = added ]; then
  put platform--governed-gateway--TENANT-TOKENS "$RUN/tt.json" platform--governed-gateway--TENANT_TOKENS
  log "governed gateway admits the hub agents' MCP token"
else
  rm -f "$RUN/tt.json"; log "governed gateway already admits the hub agents' MCP token"
fi

# Hub Planka tenant key (int--planka--hub--API_KEY). Axle MCP reads and the sweep use it with no persona.
# The identities hook mints the main persona key and does not mint this one. Planka 2.1 holds one key
# per user, so the tenant key is a copy of the main persona key: same value, two vault names. The value
# is never printed. A 401 means the stored key is stale; this script does not rotate it (a mint would
# replace the user's only key). Re-run after hub-boards is Synced if the main key is not there yet.
planka_tenant=int--planka--hub--API-KEY
planka_main=int--planka--hub--MAIN-API-KEY
planka_http() { # $1 key file. Prints the HTTP code from GET /api/users/me. 000 when Planka is not reachable.
  local port="${PLANKA_PORT:-11337}" pf="" code
  printf 'header = "X-Api-Key: ' > "$RUN/planka.curl"
  tr -d '\n' < "$1" >> "$RUN/planka.curl"
  printf '"\n' >> "$RUN/planka.curl"
  "$KUBECTL" -n hub port-forward svc/planka "$port:1337" > /dev/null 2>&1 & pf=$!
  sleep 0.2
  code=$(curl -s -m 3 -K "$RUN/planka.curl" -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/api/users/me" || true)
  kill "$pf" > /dev/null 2>&1 || true
  wait "$pf" > /dev/null 2>&1 || true
  rm -f "$RUN/planka.curl"
  printf '%s' "${code:-000}"
}
if kv "$planka_tenant"; then
  kv_to_file "$vault" "$planka_tenant" "$RUN/planka-tenant" || die "hub Planka tenant key could not be read"
  code=$(planka_http "$RUN/planka-tenant")
  rm -f "$RUN/planka-tenant"
  case "$code" in
    200) log "hub Planka tenant key is accepted by Planka" ;;
    401) log "hub Planka tenant key is rejected (HTTP 401). It is stale. Rotation is the runbook, not this script: identities.rotate mints a new main key, then re-run hub-keys.sh to copy it. The value was not printed." ;;
    000) log "hub Planka tenant key is in the vault; Planka was not reachable to check it" ;;
    *) log "hub Planka tenant key check answered HTTP $code (the value was not printed)" ;;
  esac
elif kv "$planka_main"; then
  kv_to_file "$vault" "$planka_main" "$RUN/planka-main" || die "hub Planka main persona key could not be read"
  put "$planka_tenant" "$RUN/planka-main" int--planka--hub--API_KEY
  log "hub Planka tenant key copied from the main persona key (same value, not printed)"
else
  log "hub Planka tenant key not minted yet (the identities hook has not written the main persona key); re-run hub-keys.sh after hub-boards is Synced"
fi

# Hub HTTP MemPalace bearer (#1487). Create-if-absent only: never rotate a live bearer.
# Mirrors tenants.sh: inspect hub/agents-values.yaml for gateway.memory.mempalace.transport == http.
mp_info=$(python3 - "$FLEET/hub/agents-values.yaml" "$AXLE/tools/fleet" <<'PY'
import os, re, sys
path, fleet_tools = sys.argv[1:3]
sys.path.insert(0, fleet_tools)
from fleetlib import yamlio

vals = (yamlio.load_file(path) or {}) if os.path.exists(path) else {}
mp = ((vals.get("gateway") or {}).get("memory") or {}).get("mempalace") or {}
mp_http = (mp.get("enabled", True) is not False) and (str(mp.get("transport") or "stdio") == "http")
mp_key = str(mp.get("tokenKey") or "MEMPALACE_HUB_TOKEN")
if mp_http and not re.fullmatch(r"[A-Z][A-Z0-9_]{1,63}", mp_key):
    print(f"ERROR: invalid gateway.memory.mempalace.tokenKey: {mp_key}", file=sys.stderr)
    sys.exit(2)
print(f"{1 if mp_http else 0} {mp_key}")
PY
) || die "hub/agents-values.yaml: MemPalace prerequisite check failed"
read -r mp_http mp_key <<< "$mp_info"
mp_kv="platform--hub-agents--$(printf '%s' "$mp_key" | tr '_' '-')"
mp_logical="platform--hub-agents--$mp_key"
mp_hub_secret=0
if [ "$mp_http" = 1 ]; then
  if kv "$mp_kv"; then
    log "hub HTTP MemPalace bearer $mp_key present (kept unchanged)"
  else
    # Serialize concurrent mints with an owner/TTL ConfigMap lock using resourceVersion CAS
    # for stale-lock recovery, then re-check the vault before writing so a concurrent invocation
    # never overwrites a live bearer.
    mp_owner=$(python3 -c 'import os, secrets, socket; print(f"{socket.gethostname()}-{os.getpid()}-{secrets.token_hex(6)}")')
    mp_lock_tries="${MEMPALACE_LOCK_TRIES:-15}"
    mp_lock_sleep="${MEMPALACE_LOCK_SLEEP:-2}"
    mp_lock_ttl="${MEMPALACE_LOCK_TTL:-300}"
    for mp_li in $(seq "$mp_lock_tries"); do
      mp_exp=$(( $(date -u +%s) + mp_lock_ttl ))
      if "$KUBECTL" -n argocd create configmap "$mp_lock" \
        --from-literal="key=$mp_key" \
        --from-literal="owner=$mp_owner" \
        --from-literal="expiresAt=$mp_exp" \
        -o json > "$RUN/mp-lock-out.json" 2> /dev/null; then
        mp_lock_rv=$(python3 -c 'import json, sys; print((json.load(open(sys.argv[1])).get("metadata") or {}).get("resourceVersion") or "")' "$RUN/mp-lock-out.json")
        rm -f "$RUN/mp-lock-out.json"
        mp_lock_held=1
        break
      fi
      if "$KUBECTL" -n argocd get configmap "$mp_lock" -o json > "$RUN/mp-lock-out.json" 2> /dev/null; then
        if python3 - "$RUN/mp-lock-out.json" "$RUN/mp-lock.json" "$mp_key" "$mp_owner" "$mp_exp" <<'PY'
import json, sys, time
src, dst, key, owner_new, exp_new = sys.argv[1:6]
doc = json.load(open(src))
meta = doc.get("metadata") or {}
rv = str(meta.get("resourceVersion") or "")
data = doc.get("data") or {}
owner = str(data.get("owner") or "")
exp_raw = str(data.get("expiresAt") or "")
reclaimable = (owner == "" and exp_raw in ("", "0")) or (exp_raw.isdigit() and int(exp_raw) <= int(time.time()))
if not (reclaimable and rv):
    sys.exit(1)
out = {
    "apiVersion": "v1",
    "kind": "ConfigMap",
    "metadata": {
        "name": meta.get("name") or "axle-hub-mempalace-mint-lock",
        "namespace": meta.get("namespace") or "argocd",
        "resourceVersion": rv,
    },
    "data": {"key": key, "owner": owner_new, "expiresAt": exp_new},
}
with open(dst, "w") as f:
    json.dump(out, f)
PY
        then
          if "$KUBECTL" -n argocd replace -f "$RUN/mp-lock.json" -o json > "$RUN/mp-lock-out.json" 2> /dev/null; then
            mp_lock_rv=$(python3 -c 'import json, sys; print((json.load(open(sys.argv[1])).get("metadata") or {}).get("resourceVersion") or "")' "$RUN/mp-lock-out.json")
            rm -f "$RUN/mp-lock.json" "$RUN/mp-lock-out.json"
            mp_lock_held=1
            log "hub HTTP MemPalace mint lock reclaimed (previous lock released or expired)"
            break
          fi
        fi
        rm -f "$RUN/mp-lock.json" "$RUN/mp-lock-out.json"
      fi
      if [ "$mp_li" -lt "$mp_lock_tries" ]; then
        sleep "$mp_lock_sleep"
      fi
    done
    [ "$mp_lock_held" = 1 ] || die "could not acquire lock ConfigMap argocd/$mp_lock after ${mp_lock_tries} tries (concurrent hub-keys run or stale lock)"
    if kv "$mp_kv"; then
      log "hub HTTP MemPalace bearer $mp_key created concurrently (kept unchanged)"
    else
      (
        umask 077
        python3 -c 'import base64, secrets, sys; sys.stdout.write(base64.urlsafe_b64encode(secrets.token_bytes(32)).decode())' > "$RUN/mp-tok"
      )
      put "$mp_kv" "$RUN/mp-tok" "$mp_logical"
      rm -f "$RUN/mp-tok"
      log "hub HTTP MemPalace bearer $mp_key minted (value not printed)"
      if "$KUBECTL" -n hub get secret gateway-tokens > /dev/null 2>&1; then restale=1; fi
    fi
    mp_lock_release
  fi
  if "$KUBECTL" -n hub get secret gateway-tokens > /dev/null 2>&1; then mp_hub_secret=1; fi
fi

# Keys minted again over stale ones (U17 destroy proof), or seat tokens / MemPalace bearer new to a running hub:
# the hub agents hold the old values until their Secrets re-sync and the pods restart.
mp_waited=0
if [ -n "$restale" ] || [ "$mp_hub_secret" = 1 ]; then
  "$KUBECTL" -n hub annotate externalsecrets --all "force-sync=$(date -u +%s)" --overwrite > /dev/null 2>&1 || true
fi
if [ "$mp_hub_secret" = 1 ]; then
  kv_to_file "$vault" "$mp_kv" "$RUN/mp-want" || die "hub HTTP MemPalace bearer $mp_kv could not be read from $vault"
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
    (
      umask 077
      "$KUBECTL" -n hub get secret gateway-tokens -o "jsonpath={.data.$mp_key}" > "$RUN/mp-got.b64" 2> /dev/null || : > "$RUN/mp-got.b64"
    )
    # Kubernetes Secret.data.<key> wraps the raw UTF-8 URL-safe bearer bytes in standard RFC 4648 base64 (+/),
    # so standard b64decode(validate=True) decodes the outer Secret envelope back to the token (including - and _).
    if [ -s "$RUN/mp-got.b64" ] && \
      (umask 077; python3 -c 'import base64,sys; sys.stdout.buffer.write(base64.b64decode(open(sys.argv[1],"rb").read().strip(), validate=True))' "$RUN/mp-got.b64" > "$RUN/mp-got" 2> /dev/null) && \
      cmp -s <(tr -d '\n' < "$RUN/mp-want") <(tr -d '\n' < "$RUN/mp-got"); then
      mp_synced=1
      rm -f "$RUN/mp-got.b64" "$RUN/mp-got"
      break
    fi
    rm -f "$RUN/mp-got.b64" "$RUN/mp-got"
    if [ "$mp_i" -lt "$mp_tries" ]; then
      sleep "$mp_sleep"
      mp_waited=$((mp_waited + mp_sleep))
    fi
  done
  rm -f "$RUN/mp-want"
  [ "$mp_synced" = 1 ] || die "hub/gateway-tokens $mp_key did not match $vault/$mp_kv after ${mp_waited}s (ExternalSecret sync pending, stale, or unmapped)"
  log "hub HTTP MemPalace bearer $mp_key verified in hub/gateway-tokens"
fi
if [ -n "$restale" ]; then
  rem=$(( ${RESYNC_SECONDS:-20} - mp_waited ))
  [ "$rem" -gt 0 ] && sleep "$rem"
  # shellcheck disable=SC2015  # third command runs when the && chain is false, including a failing middle command
  "$KUBECTL" -n hub rollout restart deployment > /dev/null 2>&1 && log "hub agents restarted with their new keys" ||
    log "no hub Deployment to restart yet"
fi
