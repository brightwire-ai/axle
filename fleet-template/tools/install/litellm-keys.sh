#!/usr/bin/env bash
# The Control API's LiteLLM keys, minted once llm-proxy runs and before `wait.sh core`: the hub Application renders their
# ExternalSecrets (controlApi.llmProxy, controlApi.spend), so the hub cannot turn Healthy until both exist (U17). Each
# is written to the platform vault only when absent, values through 0600 files only:
#   platform--control-api--LITELLM-ADMIN-KEY  key of LiteLLM user axle-control-api (role proxy_admin): LiteLLM management,
#                                             the probe gate, daily spend aggregates (POST /user/new)
#   platform--control-api--LITELLM-SPEND-KEY  the same key: the spend-log routes need an admin-level key
#                                             (docs/runbooks/tenant-spend.md)
# After minting, both ExternalSecrets are re-synced and, when the Control API already runs, it is restarted. Needs curl
# and python3. LLM_PORT picks the local port (default 14000); LLM_WAIT (600 s) bounds the wait for llm-proxy (on a
# fresh cluster Argo has not created its Deployment yet when this step starts: sync wave 3, EC C1; LLM_POLL, 10 s, is
# the interval) and its rollout; SECRET_WAIT_TRIES (30, 5 s each) the wait for the re-synced Secrets.
. "$(dirname "$0")/lib.sh"
need curl python3
vault=$(meta platformVault)
trap stop EXIT

deadline=$(($(date +%s) + ${LLM_WAIT:-600}))
until "$KUBECTL" -n platform get deploy/llm-proxy -o name > /dev/null 2>&1; do
  [ "$(date +%s)" -lt "$deadline" ] ||
    die "platform/llm-proxy was not created within ${LLM_WAIT:-600}s (kubectl -n argocd get application llm-proxy)"
  sleep "${LLM_POLL:-10}"
done
left=$((deadline - $(date +%s))); [ "$left" -gt 0 ] || left=1
"$KUBECTL" -n platform rollout status deploy/llm-proxy --timeout="${left}s" > /dev/null ||
  die "platform/llm-proxy did not become ready (kubectl -n argocd get application llm-proxy)"
minted=""
if kv platform--control-api--LITELLM-ADMIN-KEY && llm_key_live platform--control-api--LITELLM-ADMIN-KEY; then
  log "Control API LiteLLM admin key present and accepted by LiteLLM"
else
  kv platform--control-api--LITELLM-ADMIN-KEY && log "Control API LiteLLM admin key in the vault is unknown to LiteLLM (a re-created proxy); minting a new one"
  printf '%s' '{"user_id":"axle-control-api","user_role":"proxy_admin","auto_create_key":true,"key_alias":"control-api-admin","metadata":{"managed-by":"axle-install"}}' > "$RUN/req.json"
  # The user survives a lost key: a second key for it then (LiteLLM refuses /user/new for an existing user).
  if ! ( llm_mint /user/new "$RUN/req.json" "$RUN/k" ) 2> /dev/null; then
    printf '%s' '{"user_id":"axle-control-api","key_alias":"control-api-admin-'"$(date +%s)"'","metadata":{"managed-by":"axle-install"}}' > "$RUN/req.json"
    llm_mint /key/generate "$RUN/req.json" "$RUN/k"
  fi
  put platform--control-api--LITELLM-ADMIN-KEY "$RUN/k" platform--control-api--LITELLM_ADMIN_KEY
  log "Control API LiteLLM admin key minted (user axle-control-api, proxy_admin)"; minted=1
fi
if [ -z "$minted" ] && kv platform--control-api--LITELLM-SPEND-KEY && llm_key_live platform--control-api--LITELLM-SPEND-KEY; then
  log "Control API LiteLLM spend key present and accepted by LiteLLM"
else
  # The spend-log routes need an admin-level key (docs/runbooks/tenant-spend.md), so the admin key serves both (U17: a
  # separate get_spend_routes key answered HTTP 500 on LiteLLM 1.8x). Both stay Control API-only.
  kv_to_file "$vault" platform--control-api--LITELLM-ADMIN-KEY "$RUN/k" || die "platform--control-api--LITELLM-ADMIN-KEY is missing"
  put platform--control-api--LITELLM-SPEND-KEY "$RUN/k" platform--control-api--LITELLM_SPEND_KEY
  log "Control API LiteLLM spend key set (the admin key)"; minted=1
fi
[ -n "$minted" ] || exit 0
for es in control-api-litellm-admin control-api-litellm-spend; do
  "$KUBECTL" -n platform annotate "externalsecret.external-secrets.io/$es" "force-sync=$(date +%s)" --overwrite > /dev/null 2>&1 ||
    log "ExternalSecret platform/$es not rendered yet; the hub sync creates it and reads the key"
done
if "$KUBECTL" -n platform get deploy/control-api > /dev/null 2>&1; then
  for _ in $(seq "${SECRET_WAIT_TRIES:-30}"); do  # ESO writes the Secrets a few seconds after the force-sync
    "$KUBECTL" -n platform get secret control-api-litellm-admin control-api-litellm-spend > /dev/null 2>&1 && break
    sleep 5
  done
  "$KUBECTL" -n platform rollout restart deploy/control-api > /dev/null ||
    die "could not restart platform/control-api with its LiteLLM keys"
  log "Control API restarted to read its LiteLLM keys"
fi
