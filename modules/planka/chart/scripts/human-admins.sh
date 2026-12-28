#!/usr/bin/env bash
# PostSync human-admins hook for the Planka module (Casey 2026-09-23: "as the human super admin, I
# should be a default manager on all planka boards"). Converges, on every sync:
#   1. every listed human is a Planka admin: through SSO when roles come from the groups claim
#      (config .ssoRoles; Planka then refuses role writes on SSO users and the hook only reports),
#      otherwise by setting the role here; a human who has never signed in is created only with
#      .createMissing (local user, random password never printed; SSO links it by e-mail later)
#   2. every manager persona is a project owner (Planka 2.1 admits only admins and project owners
#      as project managers)
#   3. the local admin's own private projects that are not hidden become shared (.shareAdminProjects),
#      so every admin sees them; hidden ones (the module's template project) stay private
#   4. on every shared project: the local admin, the humans and the manager personas are project
#      managers, and with .boardRole they are board members with that role on every board
#      (Planka 2.1 lets only board members edit cards, managers and admins included)
#   5. with .apiKeys (default off): mint one API key per human who already has a Planka user and
#      store it as int--planka--<slug>--HUMAN_<LOCAL>_<HASH>_API_KEY. The user who owns the tenant
#      key (int--planka--<slug>--API_KEY) is never minted: Planka 2.1 holds one key per user, and
#      replacing that key would break the sweep. Off, this hook does not talk to Secret Manager.
# Private projects owned by someone else are invisible to the local admin and are left alone.
# Private projects of the projects hook (config .privateProjects, projects.items with private: true)
# are never shared, managed or given board members here, whoever owns them and whatever their type:
# Planka already hides them (owned by a persona), and the name list is the explicit guard for a
# lookalike the local admin can see (its own private project or a shared one with that name).
# Idempotent: every step looks before it writes. Exit 1 on a failed login or write. No password or
# token is ever printed: they live in shell variables and go out through stdin.
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/identity-token.sh"
. "$(dirname "${BASH_SOURCE[0]}")/secret-store.sh"
: "${PLANKA_URL:?}" "${PLANKA_ADMIN_EMAIL:?}" "${PLANKA_ADMIN_PASSWORD:?}" "${CONFIG_FILE:?}"
CURL_MAX="${CURL_MAX_TIME:-30}"
log()  { printf '[human-admins] %s\n' "$*"; }
die()  { printf '[human-admins] ERROR %s\n' "$*" >&2; exit 1; }
[ -r "$CONFIG_FILE" ] || die "config file $CONFIG_FILE not readable"
jq -e . "$CONFIG_FILE" >/dev/null 2>&1 || die "config file is not valid JSON"
cfg() { jq -r "$1" "$CONFIG_FILE"; }
SSO_ROLES=$(cfg '.ssoRoles // false')
SSO_GROUPS=$(cfg '.ssoAdminRoles // ""')
CREATE_MISSING=$(cfg '.createMissing // false')
SHARE=$(cfg 'if .shareAdminProjects == false then "false" else "true" end')
BOARD_ROLE=$(cfg '.boardRole // ""')
EMAIL_DOMAIN=$(cfg '.emailDomain // ""')

# ---- Planka session (local admin) ------------------------------------------------------------
TOKEN=""
RESP=$(mktemp); trap 'rm -f "$RESP" ${SMRESP:+"$SMRESP"}' EXIT
pk() { # method path [json-body-on-stdin] -> HTTP code on stdout, body in $RESP
  local m=$1 p=$2
  if [ "$m" = GET ]; then
    curl -sS --max-time "$CURL_MAX" -o "$RESP" -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "$PLANKA_URL/api$p" || echo 000
  else
    curl -sS --max-time "$CURL_MAX" -o "$RESP" -w '%{http_code}' -X "$m" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @- "$PLANKA_URL/api$p" || echo 000
  fi
}
errbody() { jq -c '{code, message}' "$RESP" 2>/dev/null | head -c 200; }
for _ in $(seq 1 30); do
  code=$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "$PLANKA_URL/api/bootstrap" || true)
  [ "$code" = 200 ] && break; sleep 5
done
[ "$code" = 200 ] || die "planka not ready at $PLANKA_URL (GET /api/bootstrap -> $code)"
login=$(jq -cn --arg e "$PLANKA_ADMIN_EMAIL" --arg p "$PLANKA_ADMIN_PASSWORD" '{emailOrUsername:$e,password:$p}' \
  | curl -sS --max-time "$CURL_MAX" -X POST -H 'Content-Type: application/json' --data-binary @- "$PLANKA_URL/api/access-tokens") || die "login request failed"
TOKEN=$(printf '%s' "$login" | jq -r 'if (.item|type)=="string" then .item else empty end' 2>/dev/null)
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

code=$(pk GET /users); [ "$code" = 200 ] || die "GET /api/users -> $code"; users=$(cat "$RESP")
user_by_email() { printf '%s' "$users" | jq -r --arg e "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" '.items[] | select((.email // "" | ascii_downcase) == $e) | .id' | head -n1; }
user_field() { printf '%s' "$users" | jq -r --arg id "$1" --arg f "$2" '.items[] | select(.id == $id) | .[$f] // empty' | head -n1; }
ADMIN_ID=$(user_by_email "$PLANKA_ADMIN_EMAIL")
[ -n "$ADMIN_ID" ] || die "the local admin $PLANKA_ADMIN_EMAIL is not in GET /api/users"

MANAGERS=()   # user ids that become project managers (admins and project owners only)
MEMBERS=()    # user ids that become board members with BOARD_ROLE
promoted=0; created=0

# ---- 1. humans -> admin ------------------------------------------------------------------------
while IFS=$'\t' read -r email username name; do
  [ -n "$email" ] || continue
  uid=$(user_by_email "$email")
  if [ -z "$uid" ]; then
    if [ "$CREATE_MISSING" != true ]; then
      log "$email: no Planka user yet (created at the first SSO sign-in; the next sync converges it); skipped"
      continue
    fi
    pw=$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32)
    code=$(jq -cn --arg e "$email" --arg u "${username:-${email%%@*}}" --arg n "${name:-$email}" --arg p "$pw" \
      '{email:$e, username:($u|ascii_downcase|gsub("[^a-z0-9._]";"_")), name:$n, password:$p, role:"admin"}' | pk POST /users)
    unset pw
    [ "$code" = 200 ] || die "$email: could not create the Planka user (HTTP $code $(errbody))"
    uid=$(jq -r '.item.id' "$RESP"); created=$((created+1)); log "$email: Planka user created as admin"
    code=$(pk GET /users); [ "$code" = 200 ] || die "GET /api/users -> $code"; users=$(cat "$RESP")
  fi
  role=$(user_field "$uid" role); sso=$(user_field "$uid" isSsoUser)
  if [ "$role" != admin ]; then
    if [ "$sso" = true ] && [ "$SSO_ROLES" = true ]; then
      log "$email: role $role comes from SSO; add them to Keycloak group(s) '$SSO_GROUPS' and sign in again"
    else
      code=$(printf '{"role":"admin"}' | pk PATCH "/users/$uid")
      [ "$code" = 200 ] || die "$email: PATCH role admin -> $code $(errbody)"
      role="admin"; promoted=$((promoted+1)); log "$email: promoted to admin"
    fi
  fi
  case "$role" in admin|projectOwner) MANAGERS+=("$uid") ;; esac
  MEMBERS+=("$uid")
done < <(jq -r '.humans[]? | [.email, (.username // ""), (.name // "")] | @tsv' "$CONFIG_FILE")

# ---- 2. manager personas -> project owner ----------------------------------------------------
while read -r persona; do
  [ -n "$persona" ] || continue
  uname=$(printf '%s' "$persona" | tr '-' '_')
  uid=$(printf '%s' "$users" | jq -r --arg u "$uname" --arg e "${uname}@${EMAIL_DOMAIN}" \
    '.items[] | select(.username == $u or ((.email // "" | ascii_downcase) == ($e|ascii_downcase))) | .id' | head -n1)
  if [ -z "$uid" ]; then log "persona $persona: no Planka user (identities hook or chat bot creates it); skipped"; continue; fi
  role=$(user_field "$uid" role)
  if [ "$role" = boardUser ]; then
    code=$(printf '{"role":"projectOwner"}' | pk PATCH "/users/$uid")
    [ "$code" = 200 ] || die "persona $persona: PATCH role projectOwner -> $code $(errbody)"
    promoted=$((promoted+1)); log "persona $persona: promoted to project owner (required to manage projects)"
  fi
  MANAGERS+=("$uid"); MEMBERS+=("$uid")
done < <(jq -r '.managerPersonas[]?' "$CONFIG_FILE")

# ---- 3./4. projects ------------------------------------------------------------------------------
code=$(pk GET /projects); [ "$code" = 200 ] || die "GET /api/projects -> $code"
mapfile -t PIDS < <(jq -r '.items[].id' "$RESP")
shared=0; pm_added=0; bm_added=0; kept_private=0; excluded=0
if [ "${#PIDS[@]}" = 0 ]; then
  log "no project yet: nothing to converge (${promoted} role change(s), ${created} user(s) created)"
else
for pid in "${PIDS[@]}"; do
  code=$(pk GET "/projects/$pid"); [ "$code" = 200 ] || die "GET /api/projects/$pid -> $code"
  project=$(cat "$RESP"); pname=$(printf '%s' "$project" | jq -r '.item.name')
  if jq -e --arg n "$pname" 'any((.privateProjects // [])[]; . == $n)' "$CONFIG_FILE" >/dev/null; then
    excluded=$((excluded+1)); log "project '$pname': a private project of projects.items; never shared or managed here"; continue
  fi
  owner=$(printf '%s' "$project" | jq -r '.item.ownerProjectManagerId // empty')
  if [ -n "$owner" ]; then
    owner_uid=$(printf '%s' "$project" | jq -r --arg o "$owner" '.included.projectManagers[] | select(.id == $o) | .userId')
    hidden=$(printf '%s' "$project" | jq -r '.item.isHidden // false')
    if [ "$SHARE" = true ] && [ "$hidden" != true ] && [ "$owner_uid" = "$ADMIN_ID" ]; then
      code=$(printf '{"ownerProjectManagerId":null}' | pk PATCH "/projects/$pid")
      [ "$code" = 200 ] || die "project '$pname': PATCH shared -> $code $(errbody)"
      shared=$((shared+1)); log "project '$pname': converted from private to shared"
      code=$(pk GET "/projects/$pid"); [ "$code" = 200 ] || die "GET /api/projects/$pid -> $code"; project=$(cat "$RESP")
    else
      kept_private=$((kept_private+1)); continue
    fi
  fi
  for uid in "$ADMIN_ID" "${MANAGERS[@]}"; do
    printf '%s' "$project" | jq -e --arg u "$uid" '.included.projectManagers[] | select(.userId == $u)' >/dev/null && continue
    code=$(jq -cn --arg u "$uid" '{userId:$u}' | pk POST "/projects/$pid/project-managers")
    case "$code" in
      200) pm_added=$((pm_added+1)) ;;
      409) ;;
      *) die "project '$pname': add manager $(user_field "$uid" username) -> $code $(errbody)" ;;
    esac
  done
  [ -n "$BOARD_ROLE" ] || continue
  while read -r bid; do
    [ -n "$bid" ] || continue
    code=$(pk GET "/boards/$bid"); [ "$code" = 200 ] || die "GET /api/boards/$bid -> $code"; board=$(cat "$RESP")
    for uid in "${MEMBERS[@]}"; do
      printf '%s' "$board" | jq -e --arg u "$uid" '.included.boardMemberships[]? | select(.userId == $u)' >/dev/null && continue
      code=$(jq -cn --arg u "$uid" --arg r "$BOARD_ROLE" '{userId:$u, role:$r}' | pk POST "/boards/$bid/board-memberships")
      case "$code" in
        200) bm_added=$((bm_added+1)) ;;
        409) ;;
        *) die "project '$pname' board $bid: add member $(user_field "$uid" username) -> $code $(errbody)" ;;
      esac
    done
  done < <(printf '%s' "$project" | jq -r '.included.boards[]?.id')
done
fi
log "human-admins ok: ${#PIDS[@]} project(s) (${kept_private} private kept, ${excluded} private from projects.items), ${shared} converted to shared, ${pm_added} manager membership(s) added, ${bm_added} board membership(s) added, ${promoted} role change(s), ${created} user(s) created"

# ---- 5. per-human API keys (Axle MCP authorship). Off unless .apiKeys is true. ----------------
# Secret id matches services/control-api/src/hub-planka-contract.js humanPlankaKeyId.
if [ "$(cfg '.apiKeys // false')" = true ]; then
  : "${TENANT_SLUG:?humanAdmins.apiKeys needs TENANT_SLUG}"
  [ "$(ss_provider)" = azure ] || : "${SECRETS_PROJECT_ID:?humanAdmins.apiKeys needs SECRETS_PROJECT_ID}"
  SECRET_PREFIX="${SECRET_PREFIX:-int--planka--${TENANT_SLUG}--}"
  # Tests point METADATA_URL at a fake server; identity-token.sh takes the full token URL.
  [ -z "${METADATA_URL:-}" ] || export AXLE_METADATA_TOKEN_URL="${AXLE_METADATA_TOKEN_URL:-$METADATA_URL/computeMetadata/v1/instance/service-accounts/default/token}"
  TENANT_KEY_SECRET="${SECRET_PREFIX}API_KEY"
  SMRESP=$(mktemp)
  human_key_id() {
    local email localpart safe hash
    email=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
    localpart=${email%%@*}
    safe=$(printf '%s' "$localpart" | sed -E 's/[^a-z0-9]+/_/g; s/^_+//; s/_+$//' | cut -c1-32)
    [ -n "$safe" ] || return 1
    if command -v sha256sum >/dev/null 2>&1; then
      hash=$(printf '%s' "$email" | sha256sum | awk '{print toupper(substr($1,1,8))}')
    else
      hash=$(printf '%s' "$email" | openssl dgst -sha256 | awk '{print toupper(substr($NF,1,8))}')
    fi
    printf 'HUMAN_%s_%s' "$(printf '%s' "$safe" | tr '[:lower:]' '[:upper:]')" "$hash"
  }
  ss_init || die "no access token for the pod identity (humanAdmins.apiKeys)"
  TK_STATE="" TK_UID="" TKEY=""
  resolve_tenant_key_owner() {
    [ -n "$TK_STATE" ] && return 0
    local code me
    code=$(ss_access "$TENANT_KEY_SECRET")
    case "$code" in
      200) TKEY=$(jq -r '.payload.data // empty' "$SMRESP" | base64 -d 2>/dev/null); : > "$SMRESP"
           if [ -z "$TKEY" ]; then TK_STATE=none; log "tenant key $TENANT_KEY_SECRET is empty: no tenant key to protect"; return 0; fi ;;
      404) : > "$SMRESP"; TK_STATE=none; log "tenant key $TENANT_KEY_SECRET absent: no tenant key to protect"; return 0 ;;
      *)   : > "$SMRESP"; TK_STATE=unknown
           log "WARNING tenant key $TENANT_KEY_SECRET: Secret Manager HTTP $code, so its Planka owner cannot be ruled out; NO human key is minted this run"
           return 0 ;;
    esac
    code=$(curl -sS --max-time "$CURL_MAX" -o "$RESP" -w '%{http_code}' -H "X-Api-Key: $TKEY" "$PLANKA_URL/api/users/me" || echo 000)
    me=$(jq -r '.item.id // empty' "$RESP" 2>/dev/null); : > "$RESP"
    if [ "$code" = 200 ] && [ -n "$me" ]; then
      TK_STATE=owner TK_UID=$me
      log "tenant key $TENANT_KEY_SECRET belongs to Planka user id $me: that user is not minted"
    elif [ "$code" = 401 ]; then
      TKEY="" TK_STATE=none
      log "WARNING tenant key $TENANT_KEY_SECRET is not a valid Planka key (GET /api/users/me -> 401): nothing to protect"
    else
      TKEY="" TK_STATE=unknown
      log "WARNING tenant key $TENANT_KEY_SECRET: GET /api/users/me -> HTTP $code; NO human key is minted this run"
    fi
  }
  minted=0 kept_keys=0 skipped_keys=0
  while IFS=$'\t' read -r email; do
    [ -n "$email" ] || continue
    uid=$(user_by_email "$email")
    if [ -z "$uid" ]; then
      skipped_keys=$((skipped_keys+1))
      log "$email: no Planka user yet; API key not minted (created at the first SSO sign-in)"
      continue
    fi
    kid=$(human_key_id "$email") || die "$email: cannot derive a Planka key id"
    secret="${SECRET_PREFIX}${kid}_API_KEY"
    [ "$secret" = "$TENANT_KEY_SECRET" ] && die "$email: derived secret is the tenant key"
    code=$(ss_versions "$secret")
    case "$code" in
      200) ;;
      404) die "secret container $secret does not exist: Terraform hub_planka_human_keys must create it (needs-apply) before humanAdmins.apiKeys" ;;
      403) die "secret $secret: permission denied for the hook identity ($(ss_grant_hint "secretVersionAdder on ${SECRET_PREFIX}, Terraform needs-apply"))" ;;
      *)   die "secret $secret: Secret Manager answered HTTP $code" ;;
    esac
    have=$(jq -r '(.versions // []) | length' "$SMRESP")
    if [ "$have" -gt 0 ] && [ "${HUMAN_KEYS_ROTATE:-false}" != true ]; then
      kept_keys=$((kept_keys+1)); log "$email: key kept ($secret)"; continue
    fi
    resolve_tenant_key_owner
    if [ "$TK_STATE" = unknown ]; then
      skipped_keys=$((skipped_keys+1)); log "WARNING $email: key NOT minted (tenant key owner unknown)"; continue
    fi
    if [ "$TK_STATE" = owner ] && [ "$uid" = "$TK_UID" ]; then
      skipped_keys=$((skipped_keys+1))
      log "WARNING $email: owns $TENANT_KEY_SECRET; not minted (a mint would replace the sweep key). Axle MCP writes for this admin stay fail-closed until they have a separate Planka user."
      continue
    fi
    code=$(printf '{}' | pk POST "/users/${uid}/api-key")
    [ "$code" = 200 ] || die "$email: POST /api/users/$uid/api-key -> $code $(errbody)"
    key=$(jq -r '.included.apiKey // empty' "$RESP"); : > "$RESP"
    [ -n "$key" ] || die "$email: api-key response carried no key"
    code=$(jq -cn --arg k "$key" '{payload:{data:($k|@base64)}}' | ss_add "$secret")
    unset key
    ver=$(jq -r '.name // empty' "$SMRESP")
    [ "$code" = 200 ] && [ -n "$ver" ] || die "secret $secret: addVersion -> HTTP $code (the Planka key was re-minted; sync again after fixing the grant)"
    minted=$((minted+1)); log "key for $email stored as ${ver##*/secrets/}"
  done < <(jq -r '.humans[]?.email' "$CONFIG_FILE")
  unset TKEY SSTOKEN
  rm -f "$SMRESP"
  log "human keys: $minted minted, $kept_keys kept, $skipped_keys skipped"
fi
unset TOKEN
exit 0
