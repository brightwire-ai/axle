# shellcheck shell=bash
# Secret store of the planka hooks (identities, projects, human-admins; plan unit A1c). Source this file after
# identity-token.sh; do not execute it. The hooks speak Secret Manager's shapes; on azure the same three calls go to
# Key Vault and answer in those shapes, so the hooks' logic does not depend on the provider.
#
#   ss_init                 token for the store (scope secrets), once; returns non-zero without one
#   ss_access <logical>     latest value: HTTP code on stdout; 200 -> $SMRESP {"payload":{"data":<base64>}}
#   ss_versions <logical>   enabled versions: HTTP code; 200 -> $SMRESP {"versions":[...]} ({} when none)
#   ss_add <logical>        new version from {"payload":{"data":<base64>}} on stdin: HTTP code; 200 -> $SMRESP {"name":...}
#   ss_grant_hint <gcp> [r] what a 403 means: <gcp> on gcp, Key Vault role r (default Secrets Officer) on azure
#
# The caller sets CURL_MAX and SMRESP (a response file it removes). gcp: SECRETS_PROJECT_ID, SM_URL. azure:
# AXLE_KEYVAULT_URL (the vault that holds this tenant's int--planka-- names: the tenant vault, or the platform vault
# for the hub) and TENANT_SLUG. In-vault names follow services/control-api/src/cloud/names.js: the tenant slug segment
# is dropped (tenancy is the vault) except in the hub's own int-- names (slug AXLE_HUB_SLUG, default hub), and the KEY
# is written with dashes; every write tags the secret axle-name=<logical name>. Values travel on stdin or in $SMRESP,
# never on a command line.

SM_URL="${SM_URL:-https://secretmanager.googleapis.com}"
KV_API="${KV_API_VERSION:-7.4}"
SSTOKEN=""

ss_provider() { printf '%s' "${AXLE_CLOUD_PROVIDER:-gcp}"; }

ss_init() {
  if [ "$(ss_provider)" = azure ]; then
    [ -n "${AXLE_KEYVAULT_URL:-}" ] || { echo "secret-store: AXLE_KEYVAULT_URL is required on azure" >&2; return 1; }
    AXLE_KEYVAULT_URL="${AXLE_KEYVAULT_URL%/}"
  else
    : "${SECRETS_PROJECT_ID:?secret-store: SECRETS_PROJECT_ID is required on gcp}"
  fi
  SSTOKEN=$(axle_identity_token secrets) || return 1
}

# Key Vault name of one of this tenant's int-- names (names.js keyVaultSecretName).
ss_kv_name() {
  local n=$1 rest server tail
  case "$n" in
    int--*)
      rest=${n#int--}; server=${rest%%--*}; tail=${rest#"$server"--}
      if [ "$TENANT_SLUG" != "${AXLE_HUB_SLUG:-hub}" ] && [ "${tail#"$TENANT_SLUG"--}" != "$tail" ]; then
        n="int--$server--${tail#"$TENANT_SLUG"--}"
      fi ;;
  esac
  printf '%s' "${n//_/-}"
}

ss_sm() { # method path [json-body-on-stdin] -> HTTP code on stdout, body in $SMRESP (Secret Manager v1)
  local m=$1 p=$2
  if [ "$m" = GET ]; then
    curl -sS --max-time "$CURL_MAX" -o "$SMRESP" -w '%{http_code}' -H "Authorization: Bearer $SSTOKEN" "$SM_URL/v1/$p" || echo 000
  else
    curl -sS --max-time "$CURL_MAX" -o "$SMRESP" -w '%{http_code}' -X "$m" -H "Authorization: Bearer $SSTOKEN" -H 'Content-Type: application/json' --data-binary @- "$SM_URL/v1/$p" || echo 000
  fi
}

ss_kv_get() { # in-vault name -> HTTP code; body in $SMRESP
  curl -sS --max-time "$CURL_MAX" -o "$SMRESP" -w '%{http_code}' -H "Authorization: Bearer $SSTOKEN" \
    "$AXLE_KEYVAULT_URL/secrets/$1?api-version=$KV_API" || echo 000
}

ss_access() {
  local code body
  if [ "$(ss_provider)" != azure ]; then ss_sm GET "projects/${SECRETS_PROJECT_ID}/secrets/$1/versions/latest:access"; return; fi
  code=$(ss_kv_get "$(ss_kv_name "$1")")
  if [ "$code" = 200 ]; then
    body=$(jq -c '{payload:{data:(.value // "" | @base64)}}' "$SMRESP") || body='{}'
    printf '%s' "$body" > "$SMRESP"; body=""
  fi
  printf '%s' "$code"
}

ss_versions() {
  local code
  if [ "$(ss_provider)" != azure ]; then ss_sm GET "projects/${SECRETS_PROJECT_ID}/secrets/$1/versions?filter=state:ENABLED&pageSize=1"; return; fi
  # Key Vault has no empty container: a missing secret is a secret without a version, not an error.
  code=$(ss_kv_get "$(ss_kv_name "$1")")
  case "$code" in
    200) printf '{"versions":[{"state":"ENABLED"}]}' > "$SMRESP"; printf 200 ;;
    404) printf '{}' > "$SMRESP"; printf 200 ;;
    *) : > "$SMRESP"; printf '%s' "$code" ;;
  esac
}

ss_add() {
  local kv code
  if [ "$(ss_provider)" != azure ]; then ss_sm POST "projects/${SECRETS_PROJECT_ID}/secrets/$1:addVersion"; return; fi
  kv=$(ss_kv_name "$1")
  code=$(jq -c --arg n "$1" '{value:(.payload.data | @base64d), contentType:"text/plain",
      tags:{"axle-name":$n, "axle-managed-by":"module-planka"}}' \
    | curl -sS --max-time "$CURL_MAX" -o "$SMRESP" -w '%{http_code}' -X PUT -H "Authorization: Bearer $SSTOKEN" \
        -H 'Content-Type: application/json' --data-binary @- "$AXLE_KEYVAULT_URL/secrets/$kv?api-version=$KV_API" || echo 000)
  if [ "$code" = 200 ]; then
    jq -c --arg kv "$kv" '{name:("kv/secrets/" + $kv + "/versions/" + ((.id // "") | split("/") | last))}' "$SMRESP" > "$SMRESP.n" \
      && mv "$SMRESP.n" "$SMRESP"
  fi
  printf '%s' "$code"
}

ss_grant_hint() {
  if [ "$(ss_provider)" = azure ]; then
    printf '%s on %s for the hook identity, Terraform modules/identities, needs-apply' "${2:-Key Vault Secrets Officer}" "${AXLE_KEYVAULT_URL:-the vault}"
  else
    printf '%s' "$1"
  fi
}
