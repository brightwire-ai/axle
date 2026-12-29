#!/usr/bin/env bash
# PostSync identities hook for the Planka module (card C15, PRD 5.5 / D9).
#   1. one Planka user per pack persona plus coding-agent (roster.json, rendered by the chart); the
#      username is the persona id with '-' -> '_' unless roster `usernames` maps the persona to an
#      existing user (e.g. the hub's main -> carlos), which is then adopted, never duplicated
#   2. one user API key per persona, written as a new version of Secret Manager
#      <SECRET_PREFIX><PERSONA>_API_KEY (int--planka--<slug>--SOPHIA_MARKETING_API_KEY; PERSONA is
#      the persona id, never the mapped username); minted only when the container has no enabled
#      version, or when IDENTITIES_ROTATE=true. Personas in roster `keepKeys` are never minted and
#      their secret is not touched: Planka 2.1 holds one key per user, so minting would replace a key
#      that is in use elsewhere (the hub's carlos key is int--planka--hub--API_KEY). Such a user must
#      already exist.
#      Tenant-key guard: before the first mint of a run the hook reads the tenant integration key
#      (<SECRET_PREFIX>API_KEY, the key mcp-planka uses for tenant calls; a legacy copy on several
#      spokes owned by some Planka user) and asks Planka whose it is (GET /api/users/me with
#      X-Api-Key; Planka 2.1.1 users/show resolves 'me' to the caller). It never mints for that
#      user: the persona that maps to it gets a copy of the tenant key as a new version of its own
#      secret instead (first run, or IDENTITIES_ROTATE), so the persona and the tenant share one key
#      and both keep working. No tenant key (secret or version missing) or a key Planka rejects
#      (401): nothing to protect, minting proceeds. Owner unknown (Secret Manager 403 or any other
#      error, Planka error): no key is minted this run for anyone (each would-be mint is held with a
#      WARNING naming the persona), the rest of the hook runs and the exit stays 0; a later sync
#      mints once the owner can be ruled out. Read access to <SECRET_PREFIX>API_KEY comes from
#      Terraform (tenant_planka_personas / hub_planka_personas, needs-apply).
#   3. the fixed label set and both board templates in a hidden project (seedTemplates)
# Idempotent: every step looks before it creates. Exit 1 when a persona cannot be created, when a
# secret container is missing (Terraform, needs-apply) or when a write fails. No key, password or
# token is ever printed: they live in shell variables and go out through stdin.
# Identity: the hook KSA (hooks.serviceAccountName, default module-planka; Workload Identity to the
# tenant GSA, or hub-gateway@ in the hub) through identity-token.sh; that GSA holds
# secretVersionAdder + viewer on the tenant's int--planka--<slug>-- prefix, and secretAccessor on
# exactly <SECRET_PREFIX>API_KEY (the tenant-key guard).
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/identity-token.sh"
. "$(dirname "${BASH_SOURCE[0]}")/secret-store.sh"
: "${PLANKA_URL:?}" "${PLANKA_ADMIN_EMAIL:?}" "${PLANKA_ADMIN_PASSWORD:?}" "${TENANT_SLUG:?}" "${ROSTER_FILE:?}"
SECRET_PREFIX="${SECRET_PREFIX:-int--planka--${TENANT_SLUG}--}"
# Tests point METADATA_URL at a fake server; identity-token.sh takes the full token URL.
[ -z "${METADATA_URL:-}" ] || export AXLE_METADATA_TOKEN_URL="${AXLE_METADATA_TOKEN_URL:-$METADATA_URL/computeMetadata/v1/instance/service-accounts/default/token}"
IDENTITIES_ROTATE="${IDENTITIES_ROTATE:-false}"
TENANT_KEY_SECRET="${TENANT_KEY_SECRET:-${SECRET_PREFIX}API_KEY}"
CODING_AGENT_USERNAME="coding_agent"
CURL_MAX="${CURL_MAX_TIME:-30}"
log()  { printf '[identities] %s\n' "$*"; }
die()  { printf '[identities] ERROR %s\n' "$*" >&2; exit 1; }
[ -r "$ROSTER_FILE" ] || die "roster file $ROSTER_FILE not readable"
jq -e . "$ROSTER_FILE" >/dev/null 2>&1 || die "roster file is not valid JSON"

# ---- Planka session (local admin) ------------------------------------------------------------
# curl wrappers: the token travels in a header built from a variable; bodies come from stdin so
# nothing secret appears on a command line or in the pod's process list.
TOKEN=""
RESP=$(mktemp); SMRESP=$(mktemp); trap 'rm -f "$RESP" "$SMRESP"' EXIT
pk() { # method path [json-body-on-stdin] -> HTTP code on stdout, body in $RESP
  local m=$1 p=$2
  if [ "$m" = GET ]; then
    curl -sS --max-time "$CURL_MAX" -o "$RESP" -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "$PLANKA_URL/api$p" || echo 000
  else
    curl -sS --max-time "$CURL_MAX" -o "$RESP" -w '%{http_code}' -X "$m" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @- "$PLANKA_URL/api$p" || echo 000
  fi
}
for i in $(seq 1 30); do
  code=$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "$PLANKA_URL/api/bootstrap" || true)
  [ "$code" = 200 ] && break; sleep 5
done
[ "$code" = 200 ] || die "planka not ready at $PLANKA_URL (GET /api/bootstrap -> $code)"
login=$(jq -cn --arg e "$PLANKA_ADMIN_EMAIL" --arg p "$PLANKA_ADMIN_PASSWORD" '{emailOrUsername:$e,password:$p}' \
  | curl -sS --max-time "$CURL_MAX" -X POST -H 'Content-Type: application/json' --data-binary @- "$PLANKA_URL/api/access-tokens") || die "login request failed"
TOKEN=$(printf '%s' "$login" | jq -r 'if (.item|type)=="string" then .item else empty end')
pending=$(printf '%s' "$login" | jq -r '.pendingToken // .item.pendingToken // empty' 2>/dev/null)
if [ -z "$TOKEN" ] && [ -n "$pending" ]; then
  # First login of the local admin: Planka 2.1 holds the token until the terms are accepted.
  sig=$(curl -sS --max-time "$CURL_MAX" "$PLANKA_URL/api/terms" | jq -r '.item.signature // empty')
  [ -n "$sig" ] || die "terms pending but GET /api/terms returned no signature"
  TOKEN=$(jq -cn --arg t "$pending" --arg s "$sig" '{pendingToken:$t,signature:$s}' \
    | curl -sS --max-time "$CURL_MAX" -X POST -H 'Content-Type: application/json' --data-binary @- "$PLANKA_URL/api/access-tokens/accept-terms" \
    | jq -r 'if (.item|type)=="string" then .item else empty end')
  [ -n "$TOKEN" ] && log "admin terms accepted"
fi
unset login pending sig
[ -n "$TOKEN" ] || die "admin login failed for the local admin (check PLANKA_ADMIN_EMAIL / the admin password Secret)"

# ---- token for the secret store (Secret Manager, or Key Vault on azure: secret-store.sh) ---------
ss_init || die "no access token for the pod identity"

# ---- tenant-key guard --------------------------------------------------------------------------
# Resolved once, lazily (only when a key would be minted, so a steady-state sync reads nothing):
#   TK_STATE none    no tenant key to protect (secret/version missing, or Planka rejects it)
#            owner   TK_UID is the Planka user the tenant key authenticates as; TKEY holds the key
#            unknown the owner could not be established; no mint for anyone this run
TK_STATE="" TK_UID="" TKEY=""
resolve_tenant_key_owner() {
  [ -n "$TK_STATE" ] && return 0
  local code me
  code=$(ss_access "$TENANT_KEY_SECRET")
  case "$code" in
    200) TKEY=$(jq -r '.payload.data // empty' "$SMRESP" | base64 -d 2>/dev/null); : > "$SMRESP"
         if [ -z "$TKEY" ]; then TK_STATE=none; log "tenant key $TENANT_KEY_SECRET is empty: no tenant key to protect"; return 0; fi ;;
    404) : > "$SMRESP"; TK_STATE=none; log "tenant key $TENANT_KEY_SECRET absent (no secret or no version): no tenant key to protect"; return 0 ;;
    403) : > "$SMRESP"; TK_STATE=unknown
         log "WARNING tenant key $TENANT_KEY_SECRET: permission denied for the hook identity, so its Planka owner cannot be ruled out; NO key is minted this run ($(ss_grant_hint "Terraform grants secretAccessor on exactly this secret with tenant_planka_personas / hub_planka_personas, needs-apply"))"
         return 0 ;;
    *)   : > "$SMRESP"; TK_STATE=unknown
         log "WARNING tenant key $TENANT_KEY_SECRET: Secret Manager answered HTTP $code, so its Planka owner cannot be ruled out; NO key is minted this run"
         return 0 ;;
  esac
  code=$(curl -sS --max-time "$CURL_MAX" -o "$RESP" -w '%{http_code}' -H "X-Api-Key: $TKEY" "$PLANKA_URL/api/users/me" || echo 000)
  me=$(jq -r '.item.id // empty' "$RESP" 2>/dev/null); : > "$RESP"
  if [ "$code" = 200 ] && [ -n "$me" ]; then
    TK_STATE=owner TK_UID=$me
    log "tenant key $TENANT_KEY_SECRET belongs to Planka user id $me: never minted for (a mint would replace it)"
  elif [ "$code" = 401 ]; then
    TKEY="" TK_STATE=none
    log "WARNING tenant key $TENANT_KEY_SECRET is not a valid Planka key (GET /api/users/me -> 401): nothing to protect, minting proceeds; the tenant key needs fixing separately"
  else
    TKEY="" TK_STATE=unknown
    log "WARNING tenant key $TENANT_KEY_SECRET: GET /api/users/me -> HTTP $code, so its Planka owner cannot be ruled out; NO key is minted this run"
  fi
}

# ---- 1 + 2: users and keys -------------------------------------------------------------------
email_domain=$(jq -r '.emailDomain // empty' "$ROSTER_FILE"); [ -n "$email_domain" ] || die "roster has no emailDomain"
mapfile -t personas < <(jq -r '(.personas // []) + ["coding-agent"] | unique[]' "$ROSTER_FILE")
[ "${#personas[@]}" -gt 0 ] || die "roster lists no persona"
code=$(pk GET /users); [ "$code" = 200 ] || die "GET /api/users -> $code"; users=$(cat "$RESP")
created=0 minted=0 kept=0 shared=0 held=0 CODING_AGENT_UID=""
# keepKeys personas adopt an existing user and must never get a fresh one (it would have no key):
# checked for all of them before anything is created or minted.
while IFS=$'\t' read -r persona username; do
  [ -n "$persona" ] || continue
  printf '%s' "$users" | jq -e --arg u "$username" '.items[] | select(.username==$u)' >/dev/null \
    || die "persona $persona: keepKeys needs the existing Planka user $username, which does not exist (a new user would have no key; drop the persona from identities.keepKeys to create it)"
done < <(jq -r '(.usernames // {}) as $u | (.keepKeys // [])[] | [., ($u[.] // gsub("-"; "_"))] | @tsv' "$ROSTER_FILE")
# Validate optional dedicated non-human sweep identity (issue #1490) before any mutation.
SWEEP_ENABLED=false SWEEP_USER="" SWEEP_NAME="" SWEEP_SECRET_NAME=""
if jq -e '.sweepIdentity // empty' "$ROSTER_FILE" >/dev/null 2>&1; then
  SWEEP_ENABLED=true
  SWEEP_USER=$(jq -r '.sweepIdentity.username // "axle_sweep"' "$ROSTER_FILE")
  SWEEP_NAME=$(jq -r '.sweepIdentity.name // "Axle sweep"' "$ROSTER_FILE")
  SWEEP_SECRET_NAME=$(jq -r '.sweepIdentity.secretName // "SWEEP_API_KEY"' "$ROSTER_FILE")
  [[ "$SWEEP_USER" =~ ^[a-zA-Z0-9]+((_|\.)?[a-zA-Z0-9])*$ ]] || die "sweepIdentity.username $SWEEP_USER is not a valid Planka username"
  [ "$SWEEP_USER" != "main" ] && [ "$SWEEP_USER" != "$CODING_AGENT_USERNAME" ] \
    || die "sweepIdentity.username $SWEEP_USER collides with a reserved persona username"
  while IFS=$'\t' read -r persona username; do
    [ -n "$persona" ] || continue
    [ "$SWEEP_USER" != "$username" ] || die "sweepIdentity.username $SWEEP_USER collides with persona $persona username $username"
  done < <(jq -r '(.usernames // {}) as $u | ((.personas // []) + ["coding-agent"] | unique)[] | [., ($u[.] // gsub("-"; "_"))] | @tsv' "$ROSTER_FILE")
  [[ "$SWEEP_SECRET_NAME" =~ ^(API_KEY|[A-Z][A-Z0-9_]*_API_KEY)$ ]] \
    || die "sweepIdentity.secretName $SWEEP_SECRET_NAME must be API_KEY or <NAME>_API_KEY"
  [[ ! "$SWEEP_SECRET_NAME" =~ ^(HUMAN_|SEAT_) ]] \
    && [ "$SWEEP_SECRET_NAME" != "MAIN_API_KEY" ] && [ "$SWEEP_SECRET_NAME" != "CODING_AGENT_API_KEY" ] \
    || die "sweepIdentity.secretName $SWEEP_SECRET_NAME collides with a reserved human, seat, or persona key slot"
  for persona in "${personas[@]}"; do
    psec="$(printf '%s' "${persona//-/_}" | tr '[:lower:]' '[:upper:]')_API_KEY"
    [ "$SWEEP_SECRET_NAME" != "$psec" ] || die "sweepIdentity.secretName $SWEEP_SECRET_NAME collides with persona $persona key slot $psec"
  done
  existing_sweep=$(printf '%s' "$users" | jq -c --arg u "$SWEEP_USER" '.items[] | select(.username==$u)' | head -n1)
  if [ -n "$existing_sweep" ]; then
    [ "$(printf '%s' "$existing_sweep" | jq -r '.isSsoUser // false')" != true ] \
      || die "sweep identity $SWEEP_USER is an SSO user; refusing to mint or reuse a human account"
    srole=$(printf '%s' "$existing_sweep" | jq -r '.role // "boardUser"')
    [ "$srole" = "boardUser" ] \
      || die "sweep identity $SWEEP_USER has role $srole (expected boardUser); refusing to mint or reuse an elevated account"
  fi
fi
for persona in "${personas[@]}"; do
  [[ "$persona" =~ ^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$ ]] || die "persona id $persona is not a valid id (lowercase letters, digits, '-')"
  # Planka: ^[a-zA-Z0-9]+((_|\.)?[a-zA-Z0-9])*$; roster usernames override the derived name.
  username=$(jq -r --arg p "$persona" '.usernames[$p] // empty' "$ROSTER_FILE"); username=${username:-${persona//-/_}}
  keep=$(jq -r --arg p "$persona" '(.keepKeys // []) | index($p) != null' "$ROSTER_FILE")
  uid=$(printf '%s' "$users" | jq -r --arg u "$username" '.items[] | select(.username==$u) | .id' | head -n1)
  if [ -z "$uid" ]; then
    # Random local password, discarded: the persona signs in with its API key only.
    pw=$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 28)
    [ "${#pw}" -ge 20 ] || die "could not generate a password"
    code=$(jq -cn --arg e "${username}@${email_domain}" --arg p "${pw}Aa1!" --arg n "$persona" --arg u "$username" \
      '{email:$e,password:$p,role:"boardUser",name:$n,username:$u,subscribeToOwnCards:false}' | pk POST /users)
    unset pw
    if [ "$code" = 200 ]; then
      uid=$(jq -r '.item.id // empty' "$RESP")
    elif [ "$code" = 409 ]; then
      # Username or e-mail already in use under another spelling; re-read and match by e-mail.
      pk GET /users >/dev/null; users=$(cat "$RESP")
      uid=$(printf '%s' "$users" | jq -r --arg e "${username}@${email_domain}" '.items[] | select(.email==$e) | .id' | head -n1)
    fi
    [ -n "$uid" ] || die "persona $persona: could not create Planka user $username (HTTP $code $(jq -c 'del(.item)' "$RESP" 2>/dev/null | head -c 200))"
    created=$((created+1)); log "user $username created for persona $persona"
  fi
  [ "$username" = "$CODING_AGENT_USERNAME" ] && CODING_AGENT_UID="$uid"
  if [ "$keep" = true ]; then
    kept=$((kept+1)); log "persona $persona: user $username adopted, key kept (identities.keepKeys)"; continue
  fi
  secret="${SECRET_PREFIX}$(printf '%s' "${persona//-/_}" | tr '[:lower:]' '[:upper:]')_API_KEY"
  code=$(ss_versions "$secret")
  case "$code" in
    200) ;;
    404) die "secret container $secret does not exist: add the persona to tenant_planka_personas in the Terraform env (needs-apply, a human applies) and sync again" ;;
    403) die "secret $secret: permission denied for the module identity ($(ss_grant_hint "secretmanager.viewer + secretVersionAdder on the ${SECRET_PREFIX} prefix, Terraform needs-apply"))" ;;
    *)   die "secret $secret: Secret Manager answered HTTP $code" ;;
  esac
  have=$(jq -r '(.versions // []) | length' "$SMRESP")
  if [ "$have" -gt 0 ] && [ "$IDENTITIES_ROTATE" != true ]; then
    kept=$((kept+1)); continue
  fi
  resolve_tenant_key_owner
  if [ "$TK_STATE" = unknown ]; then
    held=$((held+1)); log "WARNING persona $persona: key NOT minted for user $username (tenant key owner unknown, see above); a later sync mints it"; continue
  fi
  if [ "$TK_STATE" = owner ] && [ "$uid" = "$TK_UID" ]; then
    # Planka 2.1 holds one key per user: the persona shares the tenant key instead of replacing it.
    code=$(jq -cn --arg k "$TKEY" '{payload:{data:($k|@base64)}}' | ss_add "$secret")
    ver=$(jq -r '.name // empty' "$SMRESP")
    [ "$code" = 200 ] && [ -n "$ver" ] || die "secret $secret: addVersion of the shared tenant key -> HTTP $code (nothing was minted)"
    shared=$((shared+1)); log "persona $persona: user $username owns the tenant key $TENANT_KEY_SECRET; not minted, tenant key copied as ${ver##*/secrets/}"
    continue
  fi
  code=$(printf '{}' | pk POST "/users/${uid}/api-key")
  [ "$code" = 200 ] || die "persona $persona: POST /api/users/$uid/api-key -> $code"
  key=$(jq -r '.included.apiKey // empty' "$RESP"); : > "$RESP"
  [ -n "$key" ] || die "persona $persona: api-key response carried no key"
  code=$(jq -cn --arg k "$key" '{payload:{data:($k|@base64)}}' | ss_add "$secret")
  unset key
  ver=$(jq -r '.name // empty' "$SMRESP")
  [ "$code" = 200 ] && [ -n "$ver" ] || die "secret $secret: addVersion -> HTTP $code (the Planka key was re-minted; sync again after fixing the grant)"
  minted=$((minted+1)); log "key for $persona stored as ${ver##*/secrets/}"
done
# ---- 2b: optional dedicated non-human sweep identity (issue #1490) -----------------------------
if [ "$SWEEP_ENABLED" = true ]; then
  sweep_uid=$(printf '%s' "$users" | jq -r --arg u "$SWEEP_USER" '.items[] | select(.username==$u) | .id' | head -n1)
  if [ -z "$sweep_uid" ]; then
    pw=$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 28)
    [ "${#pw}" -ge 20 ] || die "could not generate a password for sweep identity"
    code=$(jq -cn --arg e "${SWEEP_USER}@${email_domain}" --arg p "${pw}Aa1!" --arg n "$SWEEP_NAME" --arg u "$SWEEP_USER" \
      '{email:$e,password:$p,role:"boardUser",name:$n,username:$u,subscribeToOwnCards:false}' | pk POST /users)
    unset pw
    if [ "$code" = 200 ]; then
      sweep_uid=$(jq -r '.item.id // empty' "$RESP")
    elif [ "$code" = 409 ]; then
      pk GET /users >/dev/null; users=$(cat "$RESP")
      existing_sweep=$(printf '%s' "$users" | jq -c --arg e "${SWEEP_USER}@${email_domain}" '.items[] | select(.email==$e)' | head -n1)
      if [ -n "$existing_sweep" ]; then
        [ "$(printf '%s' "$existing_sweep" | jq -r '.isSsoUser // false')" != true ] \
          || die "sweep identity $SWEEP_USER is an SSO user; refusing to mint or reuse a human account"
        srole=$(printf '%s' "$existing_sweep" | jq -r '.role // "boardUser"')
        [ "$srole" = "boardUser" ] \
          || die "sweep identity $SWEEP_USER has role $srole (expected boardUser); refusing to mint or reuse an elevated account"
        sweep_uid=$(printf '%s' "$existing_sweep" | jq -r '.id // empty')
      fi
    fi
    [ -n "$sweep_uid" ] || die "sweep identity $SWEEP_USER: could not create Planka user (HTTP $code $(jq -c 'del(.item)' "$RESP" 2>/dev/null | head -c 200))"
    created=$((created+1)); log "sweep user $SWEEP_USER created (non-human boardUser)"
  fi
  sweep_secret="${SECRET_PREFIX}${SWEEP_SECRET_NAME}"
  code=$(ss_versions "$sweep_secret")
  case "$code" in
    200) ;;
    404) die "secret container $sweep_secret does not exist: add the sweep secret in the Terraform env (needs-apply, a human applies) and sync again" ;;
    403) die "secret $sweep_secret: permission denied for the module identity ($(ss_grant_hint "secretmanager.viewer + secretVersionAdder on the ${SECRET_PREFIX} prefix, Terraform needs-apply"))" ;;
    *)   die "secret $sweep_secret: Secret Manager answered HTTP $code" ;;
  esac
  sweep_have=$(jq -r '(.versions // []) | length' "$SMRESP")
  if [ "$sweep_have" -gt 0 ] && [ "$IDENTITIES_ROTATE" != true ]; then
    kept=$((kept+1))
  else
    resolve_tenant_key_owner
    if [ "$TK_STATE" = unknown ]; then
      held=$((held+1)); log "WARNING sweep identity $SWEEP_USER: key NOT minted (tenant key owner unknown, see above); a later sync mints it"
    elif [ "$SWEEP_SECRET_NAME" = "API_KEY" ] && [ "$TK_STATE" = owner ] && [ "$TK_UID" != "$sweep_uid" ]; then
      held=$((held+1)); log "WARNING sweep identity $SWEEP_USER: existing $sweep_secret belongs to Planka user id $TK_UID (not $SWEEP_USER); never overwritten or rotated"
    elif [ "$TK_STATE" = owner ] && [ "$TK_UID" = "$sweep_uid" ] && [ "$SWEEP_SECRET_NAME" != "API_KEY" ]; then
      if [ "$sweep_have" -eq 0 ]; then
        code=$(jq -cn --arg k "$TKEY" '{payload:{data:($k|@base64)}}' | ss_add "$sweep_secret")
        ver=$(jq -r '.name // empty' "$SMRESP")
        [ "$code" = 200 ] && [ -n "$ver" ] || die "secret $sweep_secret: addVersion of the sweep user's existing tenant key -> HTTP $code"
        shared=$((shared+1)); log "sweep identity $SWEEP_USER already owns $TENANT_KEY_SECRET; not re-minted, copied as ${ver##*/secrets/}"
      else
        kept=$((kept+1)); log "WARNING sweep identity $SWEEP_USER already owns $TENANT_KEY_SECRET; not rotated while $SWEEP_SECRET_NAME is separate"
      fi
    else
      code=$(printf '{}' | pk POST "/users/${sweep_uid}/api-key")
      [ "$code" = 200 ] || die "sweep identity $SWEEP_USER: POST /api/users/$sweep_uid/api-key -> $code"
      key=$(jq -r '.included.apiKey // empty' "$RESP"); : > "$RESP"
      [ -n "$key" ] || die "sweep identity $SWEEP_USER: api-key response carried no key"
      code=$(jq -cn --arg k "$key" '{payload:{data:($k|@base64)}}' | ss_add "$sweep_secret")
      unset key
      ver=$(jq -r '.name // empty' "$SMRESP")
      [ "$code" = 200 ] && [ -n "$ver" ] || die "secret $sweep_secret: addVersion -> HTTP $code (the Planka key was re-minted; sync again after fixing the grant)"
      minted=$((minted+1)); log "sweep identity $SWEEP_USER key stored as ${ver##*/secrets/}"
    fi
  fi
fi
unset TKEY
log "identities ok: ${#personas[@]} persona(s), $created user(s) created, $minted key(s) minted, $shared tenant key(s) shared, $kept key(s) kept, $held mint(s) held"
[ "$held" -eq 0 ] || log "WARNING $held persona key(s) held back: the owner of $TENANT_KEY_SECRET could not be ruled out (see above)"

ca_seated=0
seat_coding_agent_on_board() {
  local bid=$1 label=$2 board_json=$3 code
  [ -n "${CODING_AGENT_UID:-}" ] || return 0
  if printf '%s' "$board_json" | jq -e --arg u "$CODING_AGENT_UID" '.included.boardMemberships[]? | select(.userId == $u)' >/dev/null; then
    return 0
  fi
  code=$(jq -cn --arg u "$CODING_AGENT_UID" '{userId:$u, role:"editor"}' | pk POST "/boards/${bid}/board-memberships")
  case "$code" in
    200) ca_seated=$((ca_seated+1)); log "$label: $CODING_AGENT_USERNAME added as editor" ;;
    409) ;;
    *) die "$label: add $CODING_AGENT_USERNAME as editor -> $code $(jq -c 'del(.item)' "$RESP" 2>/dev/null | head -c 200)" ;;
  esac
}

# ---- 3: template boards ------------------------------------------------------------------------
if [ "$(jq -r '.seedTemplates // false' "$ROSTER_FILE")" = true ]; then
  pname=$(jq -r '.templates.projectName // "Axle templates"' "$ROSTER_FILE")
  code=$(pk GET /projects); [ "$code" = 200 ] || die "GET /api/projects -> $code"; projects=$(cat "$RESP")
  pid=$(printf '%s' "$projects" | jq -r --arg n "$pname" '.items[] | select(.name==$n) | .id' | head -n1)
  if [ -z "$pid" ]; then
    code=$(jq -cn --arg n "$pname" '{type:"private",name:$n,description:"Board templates seeded by the Planka module (board-conventions). Do not edit by hand."}' | pk POST /projects)
    pid=$(jq -r '.item.id // empty' "$RESP")
    [ "$code" = 200 ] && [ -n "$pid" ] || die "template project: POST /api/projects -> $code"
    log "template project '$pname' created"
  fi
  hidden=$(printf '%s' "$projects" | jq -r --arg n "$pname" '.items[] | select(.name==$n) | .isHidden' | head -n1)
  if [ "$hidden" != true ]; then
    code=$(printf '{"isHidden":true}' | pk PATCH "/projects/${pid}"); [ "$code" = 200 ] || die "template project: PATCH isHidden -> $code"
  fi
  code=$(pk GET "/projects/${pid}"); [ "$code" = 200 ] || die "GET /api/projects/$pid -> $code"; pboards=$(cat "$RESP")
  nb=$(jq -r '.templates.boards | length' "$ROSTER_FILE"); seeded=0
  for ((i=0; i<nb; i++)); do
    bname=$(jq -r --argjson i "$i" '.templates.boards[$i].name' "$ROSTER_FILE")
    bid=$(printf '%s' "$pboards" | jq -r --arg n "$bname" '.included.boards[] | select(.name==$n) | .id' | head -n1)
    if [ -z "$bid" ]; then
      # Planka 2.1.1 has no top-level board create route: boards are created under their project, body name + position.
      code=$(jq -cn --arg n "$bname" --argjson pos "$(( (i+1) * 65536 ))" '{name:$n,position:$pos}' | pk POST "/projects/${pid}/boards")
      bid=$(jq -r '.item.id // empty' "$RESP")
      [ "$code" = 200 ] && [ -n "$bid" ] || die "template board '$bname': POST /api/projects/$pid/boards -> $code"
      log "template board '$bname' created"
    fi
    code=$(pk GET "/boards/${bid}"); [ "$code" = 200 ] || die "GET /api/boards/$bid -> $code"; board=$(cat "$RESP")
    seat_coding_agent_on_board "$bid" "template board '$bname'" "$board"
    pos=0
    while IFS= read -r lname; do
      pos=$((pos+65536))
      lname_norm=$(printf '%s' "$lname" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' | tr '[:upper:]' '[:lower:]')
      case "$lname_norm" in
        "needs admin"|"needs human"|"admin review"|"human review")
          printf '%s' "$board" | jq -e '.included.lists[] | select(.type=="active" and (((.name // "") | gsub("^\\s+|\\s+$"; "") | ascii_downcase) as $n | ($n == "needs admin" or $n == "needs human" or $n == "admin review" or $n == "human review")))' >/dev/null && continue
          ;;
        *)
          printf '%s' "$board" | jq -e --arg n "$lname" '.included.lists[] | select(.type=="active" and .name==$n)' >/dev/null && continue
          ;;
      esac
      code=$(jq -cn --arg n "$lname" --argjson pos "$pos" '{type:"active",name:$n,position:$pos}' | pk POST "/boards/${bid}/lists")
      [ "$code" = 200 ] || die "template board '$bname': list '$lname' -> $code"; seeded=$((seeded+1))
    done < <(jq -r --argjson i "$i" '.templates.boards[$i].lists[]' "$ROSTER_FILE")
    pos=0
    while IFS=$'\t' read -r lname color; do
      pos=$((pos+65536))
      lname_norm=$(printf '%s' "$lname" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' | tr '[:upper:]' '[:lower:]')
      case "$lname_norm" in
        "needs-admin"|"needs-human")
          printf '%s' "$board" | jq -e '.included.labels[] | select((((.name // "") | gsub("^\\s+|\\s+$"; "") | ascii_downcase) as $n | ($n == "needs-admin" or $n == "needs-human")))' >/dev/null && continue
          ;;
        *)
          printf '%s' "$board" | jq -e --arg n "$lname" '.included.labels[] | select(.name==$n)' >/dev/null && continue
          ;;
      esac
      code=$(jq -cn --arg n "$lname" --arg c "$color" --argjson pos "$pos" '{name:$n,color:$c,position:$pos}' | pk POST "/boards/${bid}/labels")
      [ "$code" = 200 ] || die "template board '$bname': label '$lname' ($color) -> $code"; seeded=$((seeded+1))
    done < <(jq -r '.templates.labels[] | [.name, .color] | @tsv' "$ROSTER_FILE")
  done
  log "templates ok: $nb board(s) in '$pname' (hidden), $seeded list(s)/label(s) added"
fi

unset TOKEN SSTOKEN TKEY
exit 0
