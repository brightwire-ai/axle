#!/usr/bin/env bash
# PostSync projects hook for the Planka module (Casey 2026-09-23: a Planka project is a standing area
# of ownership, a board is a deliverable or stream). Personas are board users and no MCP tool manages
# projects, so the module provisions the working projects. Converges, on every sync, for every listed
# project (config .projects[] = {name, managers[]}):
#   1. a project with that exact name exists: created as a shared project by the local admin when no
#      project visible to the local admin carries the name; a visible private one owned by the local
#      admin is made shared (Planka 2.1 takes managers on shared projects only)
#   2. every listed manager persona is a project owner (Planka 2.1 admits only admins and project
#      owners as project managers)
#   3. the local admin and the listed managers are project managers of that project, and with
#      .boardRole the managers are members with that role of every board in it (in Planka 2.1 only
#      board members edit cards). coding-agent is always a board editor on those boards and is
#      never a project manager: the identities hook creates that user, and a boardUser cannot
#      manage a project in Planka 2.1. The runner reports as that user, so a missing seat is a 404.
# Private items (config .privateProjects[] = {name, owner, humans[], humanRole}), Planka 2.1.1 rules
# (server/api/controllers/projects/*.js at tag 2.1.1): a private project has exactly one manager, its
# owner; nobody else, admins included, sees it or its boards unless they are a member of a board in
# it; only that manager creates boards and board memberships in it; ownership cannot be handed over
# once private. So the owner persona itself does the work, with its own API key (Secret Manager
# <SECRET_PREFIX><PERSONA>_API_KEY, minted by the identities hook; read access from Terraform
# tenant_planka_private_owners):
#   4. the owner persona is a project owner (Planka: only admins and project owners create projects
#      and add other users to boards)
#   5. the persona has a private project with that exact name that it owns, created when missing
#   6. every listed human with a Planka user is a member (humanRole) of every board in it; a human
#      who has never signed in is skipped and converged by a later sync
# The local admin never becomes a manager or member of a private project and never sees it.
# Legacy names (.projects[].renameFrom): when no visible project carries the item's name and exactly one
# visible, shared, not hidden project carries one of its renameFrom names, that project is renamed to
# the item's name (same id, boards and members) and converged as the item; when both exist, or several
# legacy projects match, nothing is renamed and a WARNING is logged. Private and hidden projects are
# never renamed; a private project owned by someone else is invisible to the local admin (Planka
# 2.1.1) and cannot be found: its owner makes it shared first.
# Never deletes a project, renames only through renameFrom, never touches a project that is not listed. The human admins
# and the manager personas of every shared project come from the human-admins hook, which runs after
# this one (wave 3), so a project created here is shared with them in the same sync.
# Idempotent: every step looks before it writes. Exit 1 on a failed login or write. No password or
# token is ever printed: they live in shell variables and go out through stdin.
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/identity-token.sh"
. "$(dirname "${BASH_SOURCE[0]}")/secret-store.sh"
: "${PLANKA_URL:?}" "${PLANKA_ADMIN_EMAIL:?}" "${PLANKA_ADMIN_PASSWORD:?}" "${CONFIG_FILE:?}"
CURL_MAX="${CURL_MAX_TIME:-30}"
log()  { printf '[projects] %s\n' "$*"; }
die()  { printf '[projects] ERROR %s\n' "$*" >&2; exit 1; }
[ -r "$CONFIG_FILE" ] || die "config file $CONFIG_FILE not readable"
jq -e . "$CONFIG_FILE" >/dev/null 2>&1 || die "config file is not valid JSON"
BOARD_ROLE=$(jq -r '.boardRole // ""' "$CONFIG_FILE")
EMAIL_DOMAIN=$(jq -r '.emailDomain // ""' "$CONFIG_FILE")
NP=$(jq -r '(.projects // []) | length' "$CONFIG_FILE")
NPRIV=$(jq -r '(.privateProjects // []) | length' "$CONFIG_FILE")
NE=$(jq -r '(.expectedBoardRoles // []) | length' "$CONFIG_FILE")
STRICT_EBR=$(jq -r '.strictExpectedBoardRoles // false' "$CONFIG_FILE")
SWEEP_USERNAME=$(jq -r '.sweepUsername // ""' "$CONFIG_FILE")
if [ "$NP" = 0 ] && [ "$NPRIV" = 0 ] && [ "$NE" = 0 ]; then log "no project listed: nothing to converge"; exit 0; fi

# ---- Planka session (local admin) ------------------------------------------------------------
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
user_field() { printf '%s' "$users" | jq -r --arg id "$1" --arg f "$2" '.items[] | select(.id == $id) | .[$f] // empty' | head -n1; }
resolve_persona_uid() { # persona -> Planka user id (empty if missing; coding-agent strictly by username coding_agent)
  local p=$1 uname
  if [ "$p" = "coding-agent" ]; then
    printf '%s' "$users" | jq -r --arg u "coding_agent" '.items[] | select(.username == $u) | .id' | head -n1
    return
  fi
  uname=$(printf '%s' "$p" | tr '-' '_')
  printf '%s' "$users" | jq -r --arg u "$uname" --arg e "${uname}@${EMAIL_DOMAIN}" \
    '.items[] | select(.username == $u or ((.email // "" | ascii_downcase) == ($e|ascii_downcase))) | .id' | head -n1
}
ADMIN_ID=$(printf '%s' "$users" | jq -r --arg e "$(printf '%s' "$PLANKA_ADMIN_EMAIL" | tr '[:upper:]' '[:lower:]')" \
  '.items[] | select((.email // "" | ascii_downcase) == $e) | .id' | head -n1)
[ -n "$ADMIN_ID" ] || die "the local admin $PLANKA_ADMIN_EMAIL is not in GET /api/users"

# ---- 2. manager personas -> project owner (once per persona) ---------------------------------
declare -A PERSONA_UID=()
promoted=0
while read -r persona; do
  [ -n "$persona" ] || continue
  # Listed or not, coding-agent is never a project manager. The seat is a board editor below.
  if [ "$persona" = "coding-agent" ]; then log "persona coding-agent: not a project manager (board editor only)"; continue; fi
  # Dedicated non-human sweep identity (issue #1490) is never promoted or made a project manager.
  if [ -n "$SWEEP_USERNAME" ] && [ "$(printf '%s' "$persona" | tr '-' '_')" = "$SWEEP_USERNAME" ]; then
    log "sweep identity $SWEEP_USERNAME: not a project manager (read-only board viewer only)"; continue
  fi
  uname=$(printf '%s' "$persona" | tr '-' '_')
  uid=$(printf '%s' "$users" | jq -r --arg u "$uname" --arg e "${uname}@${EMAIL_DOMAIN}" \
    '.items[] | select(.username == $u or ((.email // "" | ascii_downcase) == ($e|ascii_downcase))) | .id' | head -n1)
  if [ -z "$uid" ]; then log "persona $persona: no Planka user (identities hook or chat bot creates it); skipped"; continue; fi
  if [ "$(user_field "$uid" role)" = boardUser ]; then
    code=$(printf '{"role":"projectOwner"}' | pk PATCH "/users/$uid")
    [ "$code" = 200 ] || die "persona $persona: PATCH role projectOwner -> $code $(errbody)"
    promoted=$((promoted+1)); log "persona $persona: promoted to project owner (required to manage projects)"
  fi
  PERSONA_UID[$persona]=$uid
done < <(jq -r '[(.projects // [])[].managers[]?] | unique[]' "$CONFIG_FILE")

# coding-agent is seated as a board editor on every board of a converged shared project, the same
# "always include" pattern the identities hook uses for the user. It is not promoted and it is not
# posted to project-managers: Planka 2.1 admits only admins and project owners as managers, and
# this user stays a boardUser. Resolve strictly by username `coding_agent` (not display name
# `coding-agent`). A missing user is skipped; the identities hook creates it.
CODING_AGENT_USERNAME="coding_agent"
CODING_AGENT_UID=$(printf '%s' "$users" | jq -r --arg u "$CODING_AGENT_USERNAME" \
  '.items[] | select(.username == $u) | .id' | head -n1)
if [ -z "$CODING_AGENT_UID" ]; then
  log "coding-agent: no Planka user (identities hook creates it); board editor seat skipped"
fi

# Dedicated non-human sweep identity (issue #1490): seated read-only (`viewer`) on every board of
# a converged shared project, never promoted, never a project manager, never seated if SSO/admin.
SWEEP_UID=""
if [ -n "$SWEEP_USERNAME" ]; then
  sweep_user_json=$(printf '%s' "$users" | jq -c --arg u "$SWEEP_USERNAME" '.items[] | select(.username == $u)' | head -n1)
  if [ -z "$sweep_user_json" ]; then
    log "sweep identity $SWEEP_USERNAME: no Planka user (identities hook creates it); viewer seat skipped"
  elif [ "$(printf '%s' "$sweep_user_json" | jq -r '.isSsoUser // false')" = true ] || [ "$(printf '%s' "$sweep_user_json" | jq -r '.role // "boardUser"')" != "boardUser" ]; then
    log "WARNING sweep identity $SWEEP_USERNAME is SSO or non-boardUser; viewer seat skipped"
  else
    SWEEP_UID=$(printf '%s' "$sweep_user_json" | jq -r '.id // empty')
  fi
fi

# ---- 1./3. projects ----------------------------------------------------------------------------
code=$(pk GET /projects); [ "$code" = 200 ] || die "GET /api/projects -> $code"; projects=$(cat "$RESP")
created=0; renamed=0; shared=0; pm_added=0; bm_added=0; skipped=0
for ((i=0; i<NP; i++)); do
  pname=$(jq -r --argjson i "$i" '.projects[$i].name' "$CONFIG_FILE")
  mapfile -t pids < <(printf '%s' "$projects" | jq -r --arg n "$pname" '.items[] | select(.name == $n) | .id')
  aliases=$(jq -c --argjson i "$i" '.projects[$i].renameFrom // []' "$CONFIG_FILE")
  # Legacy names (renameFrom): only a visible, shared, not hidden project is ever renamed.
  mapfile -t alias_ok < <(printf '%s' "$projects" | jq -r --argjson a "$aliases" \
    '.items[] | select(.name as $n | $a | index([$n])) | select(.ownerProjectManagerId == null and (.isHidden // false) != true) | .id')
  while IFS=$'\t' read -r aid aname why; do
    [ -n "$aid" ] && log "project '$pname': legacy project '$aname' ($aid) is $why; never renamed"
  done < <(printf '%s' "$projects" | jq -r --argjson a "$aliases" \
    '.items[] | select(.name as $n | $a | index([$n])) | select(.ownerProjectManagerId != null or (.isHidden // false) == true)
     | [.id, .name, (if (.isHidden // false) then "hidden" else "private" end)] | @tsv')
  if [ "${#pids[@]}" -gt 0 ] && [ "${#alias_ok[@]}" -gt 0 ]; then
    log "WARNING project '$pname': exists and legacy project(s) $(printf '%s' "$projects" | jq -r --argjson a "$aliases" '[.items[] | select(.name as $n | $a | index([$n])) | "\u0027\(.name)\u0027 (\(.id))"] | join(", ")') exist too; nothing renamed (move their boards or rename one by hand)"
  fi
  if [ "${#pids[@]}" = 0 ] && [ "${#alias_ok[@]}" -gt 1 ]; then
    skipped=$((skipped+1)); log "WARNING project '$pname': ${#alias_ok[@]} legacy projects match renameFrom $aliases; none renamed, none created (keep one alias or rename by hand)"; continue
  fi
  if [ "${#pids[@]}" = 0 ] && [ "${#alias_ok[@]}" = 1 ]; then
    pid=${alias_ok[0]}; old=$(printf '%s' "$projects" | jq -r --arg id "$pid" '.items[] | select(.id == $id) | .name')
    # Planka 2.1.1 (controllers/projects/update.js): only a project manager may change the name.
    code=$(pk GET "/projects/$pid"); [ "$code" = 200 ] || die "GET /api/projects/$pid -> $code"
    if ! jq -e --arg u "$ADMIN_ID" '.included.projectManagers[]? | select(.userId == $u)' "$RESP" >/dev/null; then
      code=$(jq -cn --arg u "$ADMIN_ID" '{userId:$u}' | pk POST "/projects/$pid/project-managers")
      case "$code" in 200) pm_added=$((pm_added+1)) ;; 409) ;; *) die "project '$old': add the local admin as manager -> $code $(errbody)" ;; esac
    fi
    code=$(jq -cn --arg n "$pname" '{name:$n}' | pk PATCH "/projects/$pid")
    [ "$code" = 200 ] || die "project '$old': PATCH name '$pname' -> $code $(errbody)"
    renamed=$((renamed+1)); log "project '$old' ($pid): renamed to '$pname' (boards, members and id kept)"; pids=("$pid")
  fi
  if [ "${#pids[@]}" = 0 ]; then
    code=$(jq -cn --arg n "$pname" '{type:"shared", name:$n, description:"Standing project provisioned by the Planka module (projects.items). Boards are its deliverables and streams."}' | pk POST /projects)
    pid=$(jq -r '.item.id // empty' "$RESP")
    [ "$code" = 200 ] && [ -n "$pid" ] || die "project '$pname': POST /api/projects -> $code $(errbody)"
    created=$((created+1)); log "project '$pname': created (shared)"; pids=("$pid")
  elif [ "${#pids[@]}" -gt 1 ]; then
    log "project '$pname': ${#pids[@]} projects carry this name; converging all of them (rename the extra ones by hand: planka_create_board_from_template by project name refuses an ambiguous name)"
  fi
  for pid in "${pids[@]}"; do
    code=$(pk GET "/projects/$pid"); [ "$code" = 200 ] || die "GET /api/projects/$pid -> $code"; project=$(cat "$RESP")
    owner=$(printf '%s' "$project" | jq -r '.item.ownerProjectManagerId // empty')
    if [ -n "$owner" ]; then
      owner_uid=$(printf '%s' "$project" | jq -r --arg o "$owner" '.included.projectManagers[] | select(.id == $o) | .userId')
      hidden=$(printf '%s' "$project" | jq -r '.item.isHidden // false')
      if [ "$hidden" = true ] || [ "$owner_uid" != "$ADMIN_ID" ]; then
        skipped=$((skipped+1)); log "project '$pname' ($pid): private and $( [ "$hidden" = true ] && echo hidden || echo 'owned by another user'); left alone"; continue
      fi
      code=$(printf '{"ownerProjectManagerId":null}' | pk PATCH "/projects/$pid")
      [ "$code" = 200 ] || die "project '$pname': PATCH shared -> $code $(errbody)"
      shared=$((shared+1)); log "project '$pname': converted from private to shared"
      code=$(pk GET "/projects/$pid"); [ "$code" = 200 ] || die "GET /api/projects/$pid -> $code"; project=$(cat "$RESP")
    fi
    mgrs=("$ADMIN_ID")
    while read -r persona; do
      [ "$persona" = "coding-agent" ] && continue
      [ -n "$SWEEP_USERNAME" ] && [ "$(printf '%s' "$persona" | tr '-' '_')" = "$SWEEP_USERNAME" ] && continue
      [ -n "$persona" ] && [ -n "${PERSONA_UID[$persona]:-}" ] && mgrs+=("${PERSONA_UID[$persona]}")
    done < <(jq -r --argjson i "$i" '.projects[$i].managers[]?' "$CONFIG_FILE")
    for uid in "${mgrs[@]}"; do
      printf '%s' "$project" | jq -e --arg u "$uid" '.included.projectManagers[]? | select(.userId == $u)' >/dev/null && continue
      code=$(jq -cn --arg u "$uid" '{userId:$u}' | pk POST "/projects/$pid/project-managers")
      case "$code" in
        200) pm_added=$((pm_added+1)); [ "$uid" = "$ADMIN_ID" ] || log "project '$pname': $(user_field "$uid" username) added as manager" ;;
        409) ;;
        *) die "project '$pname': add manager $(user_field "$uid" username) -> $code $(errbody)" ;;
      esac
    done
    # Managers take .boardRole only when it is set. coding-agent is an editor even when boardRole
    # is empty, and only on boards of projects this hook converges (not unlisted, hidden, or private).
    # Explicit .boardMembers[] add non-manager board seats only (never promoting or broadening roles).
    mapfile -t bm_specs < <(jq -c --argjson i "$i" '.projects[$i].boardMembers[]?' "$CONFIG_FILE")
    if [ -z "$BOARD_ROLE" ] && [ -z "$CODING_AGENT_UID" ] && [ -z "$SWEEP_UID" ] && [ "${#bm_specs[@]}" = 0 ]; then continue; fi
    while read -r bid; do
      [ -n "$bid" ] || continue
      code=$(pk GET "/boards/$bid"); [ "$code" = 200 ] || die "GET /api/boards/$bid -> $code"; board=$(cat "$RESP")
      if [ -n "$BOARD_ROLE" ]; then
        for uid in "${mgrs[@]:1}"; do
          printf '%s' "$board" | jq -e --arg u "$uid" '.included.boardMemberships[]? | select(.userId == $u)' >/dev/null && continue
          code=$(jq -cn --arg u "$uid" --arg r "$BOARD_ROLE" '{userId:$u, role:$r}' | pk POST "/boards/$bid/board-memberships")
          case "$code" in
            200) bm_added=$((bm_added+1)) ;;
            409) ;;
            *) die "project '$pname' board $bid: add member $(user_field "$uid" username) -> $code $(errbody)" ;;
          esac
        done
      fi
      if [ -n "$CODING_AGENT_UID" ]; then
        if ! printf '%s' "$board" | jq -e --arg u "$CODING_AGENT_UID" '.included.boardMemberships[]? | select(.userId == $u)' >/dev/null; then
          code=$(jq -cn --arg u "$CODING_AGENT_UID" '{userId:$u, role:"editor"}' | pk POST "/boards/$bid/board-memberships")
          case "$code" in
            200) bm_added=$((bm_added+1)); log "project '$pname' board $bid: coding-agent added as editor" ;;
            409) ;;
            *) die "project '$pname' board $bid: add coding-agent as editor -> $code $(errbody)" ;;
          esac
        fi
      fi
      if [ -n "$SWEEP_UID" ]; then
        if ! printf '%s' "$board" | jq -e --arg u "$SWEEP_UID" '.included.boardMemberships[]? | select(.userId == $u)' >/dev/null; then
          code=$(jq -cn --arg u "$SWEEP_UID" '{userId:$u, role:"viewer"}' | pk POST "/boards/$bid/board-memberships")
          case "$code" in
            200) bm_added=$((bm_added+1)); log "project '$pname' board $bid: $SWEEP_USERNAME added as viewer" ;;
            409) ;;
            *) die "project '$pname' board $bid: add $SWEEP_USERNAME as viewer -> $code $(errbody)" ;;
          esac
        fi
      fi
      for bms in "${bm_specs[@]}"; do
        bmp=$(printf '%s' "$bms" | jq -r '.persona')
        bmr=$(printf '%s' "$bms" | jq -r '.role')
        bmuid=$(resolve_persona_uid "$bmp")
        if [ -z "$bmuid" ]; then
          log "project '$pname' board $bid: explicit boardMember $bmp has no Planka user; skipped"
          continue
        fi
        existing_role=$(printf '%s' "$board" | jq -r --arg u "$bmuid" '.included.boardMemberships[]? | select(.userId == $u) | .role // empty' | head -n1)
        if [ -n "$existing_role" ]; then
          if [ "$existing_role" != "$bmr" ]; then
            log "project '$pname' board $bid: explicit boardMember $bmp keeps existing role '$existing_role' (configured '$bmr'; never broadened or changed)"
          fi
          continue
        fi
        code=$(jq -cn --arg u "$bmuid" --arg r "$bmr" '{userId:$u, role:$r}' | pk POST "/boards/$bid/board-memberships")
        case "$code" in
          200) bm_added=$((bm_added+1)); log "project '$pname' board $bid: $bmp added as explicit board member ($bmr)" ;;
          409) ;;
          *) die "project '$pname' board $bid: add explicit board member $bmp -> $code $(errbody)" ;;
        esac
      done
    done < <(printf '%s' "$project" | jq -r '.included.boards[]?.id')
  done
done
log "projects ok: ${NP} listed, ${created} created, ${renamed} renamed, ${shared} converted to shared, ${skipped} left alone, ${pm_added} manager membership(s) added, ${bm_added} board membership(s) added, ${promoted} role change(s)"

# ---- 3b. read-only expectedBoardRoles verification (non-manager specialists) -------------------
if [ "$NE" -gt 0 ]; then
  if [ "$created" -gt 0 ] || [ "$renamed" -gt 0 ] || [ "$shared" -gt 0 ]; then
    code=$(pk GET /projects); [ "$code" = 200 ] || die "GET /api/projects -> $code"; projects=$(cat "$RESP")
  fi
  ebr_ok=0; ebr_missing=0
  for ((e=0; e<NE; e++)); do
    eproj=$(jq -r --argjson e "$e" '.expectedBoardRoles[$e].project' "$CONFIG_FILE")
    epersona=$(jq -r --argjson e "$e" '.expectedBoardRoles[$e].persona' "$CONFIG_FILE")
    erole=$(jq -r --argjson e "$e" '.expectedBoardRoles[$e].role' "$CONFIG_FILE")
    eboard=$(jq -r --argjson e "$e" '.expectedBoardRoles[$e].board // ""' "$CONFIG_FILE")
    euid=$(resolve_persona_uid "$epersona")
    if [ -z "$euid" ]; then
      log "PREREQUISITE project '$eproj' persona '$epersona': missing Planka user (expected board role '$erole'); no role or membership granted"
      ebr_missing=$((ebr_missing+1))
      continue
    fi
    mapfile -t epids < <(printf '%s' "$projects" | jq -r --arg n "$eproj" '.items[] | select(.name == $n and .ownerProjectManagerId == null and (.isHidden // false) != true) | .id')
    if [ "${#epids[@]}" = 0 ]; then
      log "PREREQUISITE project '$eproj' persona '$epersona': visible shared project not found (expected board role '$erole'); no membership granted"
      ebr_missing=$((ebr_missing+1))
      continue
    fi
    for pid in "${epids[@]}"; do
      code=$(pk GET "/projects/$pid"); [ "$code" = 200 ] || die "GET /api/projects/$pid -> $code"; eproject=$(cat "$RESP")
      mapfile -t ebids < <(printf '%s' "$eproject" | jq -r --arg bn "$eboard" '.included.boards[]? | select($bn == "" or .name == $bn) | "\(.id)\t\(.name)"')
      if [ "${#ebids[@]}" = 0 ]; then
        log "PREREQUISITE project '$eproj' persona '$epersona': no matching board (expected board role '$erole'); no membership granted"
        ebr_missing=$((ebr_missing+1))
        continue
      fi
      for brec in "${ebids[@]}"; do
        bid=${brec%%$'\t'*}
        bname=${brec#*$'\t'}
        code=$(pk GET "/boards/$bid"); [ "$code" = 200 ] || die "GET /api/boards/$bid -> $code"; eboard_resp=$(cat "$RESP")
        got_role=$(printf '%s' "$eboard_resp" | jq -r --arg u "$euid" '.included.boardMemberships[]? | select(.userId == $u) | .role // empty' | head -n1)
        if [ -z "$got_role" ]; then
          log "PREREQUISITE project '$eproj' board '$bname' ($bid) persona '$epersona': missing board membership (expected role '$erole'); grant explicitly without broadening roles"
          ebr_missing=$((ebr_missing+1))
        elif [ "$got_role" != "$erole" ]; then
          log "PREREQUISITE project '$eproj' board '$bname' ($bid) persona '$epersona': board role is '$got_role', expected '$erole' (never auto-broadened)"
          ebr_missing=$((ebr_missing+1))
        else
          ebr_ok=$((ebr_ok+1))
        fi
      done
    done
  done
  log "expected board roles checked: ${NE} listed, ${ebr_ok} board assignment(s) verified, ${ebr_missing} prerequisite(s) missing"
  if [ "$STRICT_EBR" = true ] && [ "$ebr_missing" -gt 0 ]; then
    die "${ebr_missing} expected board role prerequisite(s) failed (strictExpectedBoardRoles=true)"
  fi
fi
[ "$NPRIV" -gt 0 ] || { unset TOKEN; exit 0; }

# ---- 4.-6. private projects, as their owner persona ----------------------------------------------
: "${TENANT_SLUG:?private projects need TENANT_SLUG}"
[ "$(ss_provider)" = azure ] || : "${SECRETS_PROJECT_ID:?private projects need SECRETS_PROJECT_ID}"
SECRET_PREFIX="${SECRET_PREFIX:-int--planka--${TENANT_SLUG}--}"
# Tests point METADATA_URL at a fake server; identity-token.sh takes the full token URL.
[ -z "${METADATA_URL:-}" ] || export AXLE_METADATA_TOKEN_URL="${AXLE_METADATA_TOKEN_URL:-$METADATA_URL/computeMetadata/v1/instance/service-accounts/default/token}"
ss_init || die "no access token for the pod identity (private projects need the module KSA's Workload Identity)"
PKEY=""
pp() { # as the persona: method path [json-body-on-stdin] -> HTTP code on stdout, body in $RESP
  local m=$1 p=$2
  if [ "$m" = GET ]; then
    curl -sS --max-time "$CURL_MAX" -o "$RESP" -w '%{http_code}' -H "X-Api-Key: $PKEY" "$PLANKA_URL/api$p" || echo 000
  else
    curl -sS --max-time "$CURL_MAX" -o "$RESP" -w '%{http_code}' -X "$m" -H "X-Api-Key: $PKEY" -H 'Content-Type: application/json' --data-binary @- "$PLANKA_URL/api$p" || echo 000
  fi
}
persona_key() { # persona -> PKEY (the latest enabled version of its key secret)
  local secret code
  secret="${SECRET_PREFIX}$(printf '%s' "${1//-/_}" | tr '[:lower:]' '[:upper:]')_API_KEY"
  code=$(ss_access "$secret")
  case "$code" in
    200) ;;
    403) die "persona $1: no read access to $secret ($(ss_grant_hint "Terraform tenant_planka_private_owners grants the tenant GSA secretAccessor on it; needs-apply" "Key Vault Secrets User"))" ;;
    404) die "persona $1: $secret has no key yet (the identities hook mints it; add the persona to identities.personas and tenant_planka_personas)" ;;
    *)   die "persona $1: Secret Manager answered HTTP $code for $secret" ;;
  esac
  PKEY=$(jq -r '.payload.data // empty' "$SMRESP" | base64 -d 2>/dev/null); : > "$SMRESP"
  [ -n "$PKEY" ] || die "persona $1: $secret carried no key"
}
p_created=0; p_members=0; p_skipped=0
for ((i=0; i<NPRIV; i++)); do
  pname=$(jq -r --argjson i "$i" '.privateProjects[$i].name' "$CONFIG_FILE")
  owner=$(jq -r --argjson i "$i" '.privateProjects[$i].owner' "$CONFIG_FILE")
  hrole=$(jq -r --argjson i "$i" '.privateProjects[$i].humanRole // "editor"' "$CONFIG_FILE")
  uname=${owner//-/_}
  ouid=$(printf '%s' "$users" | jq -r --arg u "$uname" --arg e "${uname}@${EMAIL_DOMAIN}" \
    '.items[] | select(.username == $u or ((.email // "" | ascii_downcase) == ($e|ascii_downcase))) | .id' | head -n1)
  if [ -z "$ouid" ]; then p_skipped=$((p_skipped+1)); log "private project '$pname': owner persona $owner has no Planka user yet (identities hook creates it); skipped"; continue; fi
  if [ "$(user_field "$ouid" role)" = boardUser ]; then
    code=$(printf '{"role":"projectOwner"}' | pk PATCH "/users/$ouid")
    [ "$code" = 200 ] || die "persona $owner: PATCH role projectOwner -> $code $(errbody)"
    promoted=$((promoted+1)); log "persona $owner: promoted to project owner (required to create its private project and add its humans)"
  fi
  HUIDS=()
  while read -r email; do
    [ -n "$email" ] || continue
    huid=$(printf '%s' "$users" | jq -r --arg e "$(printf '%s' "$email" | tr '[:upper:]' '[:lower:]')" '.items[] | select((.email // "" | ascii_downcase) == $e) | .id' | head -n1)
    if [ -z "$huid" ]; then log "private project '$pname': $email has no Planka user yet (created at the first SSO sign-in); skipped until a later sync"; continue; fi
    HUIDS+=("$huid")
  done < <(jq -r --argjson i "$i" '.privateProjects[$i].humans[]?' "$CONFIG_FILE")
  persona_key "$owner"
  code=$(pp GET /projects); [ "$code" = 200 ] || die "persona $owner: GET /api/projects -> $code (a stale key? the identities hook re-mints with identities.rotate)"
  # Its own private project: ownerProjectManagerId is the persona's own project-manager record.
  pid=$(jq -r --arg n "$pname" --arg u "$ouid" '. as $r | .items[] | select(.name == $n and .ownerProjectManagerId != null)
    | select(.ownerProjectManagerId as $o | any($r.included.projectManagers[]?; .id == $o and .userId == $u)) | .id' "$RESP" | head -n1)
  if [ -z "$pid" ]; then
    code=$(jq -cn --arg n "$pname" '{type:"private", name:$n, description:"Private project provisioned by the Planka module (projects.items, private). Visible to its owner persona and the humans on its boards only."}' | pp POST /projects)
    pid=$(jq -r '.item.id // empty' "$RESP")
    [ "$code" = 200 ] && [ -n "$pid" ] || die "private project '$pname': POST /api/projects as $owner -> $code $(errbody)"
    p_created=$((p_created+1)); log "private project '$pname': created by $owner"
  fi
  [ "${#HUIDS[@]}" -gt 0 ] || continue
  code=$(pp GET "/projects/$pid"); [ "$code" = 200 ] || die "persona $owner: GET /api/projects/$pid -> $code"; pproject=$(cat "$RESP")
  while read -r bid; do
    [ -n "$bid" ] || continue
    code=$(pp GET "/boards/$bid"); [ "$code" = 200 ] || die "persona $owner: GET /api/boards/$bid -> $code"; board=$(cat "$RESP")
    for huid in "${HUIDS[@]}"; do
      printf '%s' "$board" | jq -e --arg u "$huid" '.included.boardMemberships[]? | select(.userId == $u)' >/dev/null && continue
      code=$(jq -cn --arg u "$huid" --arg r "$hrole" '{userId:$u, role:$r}' | pp POST "/boards/$bid/board-memberships")
      case "$code" in
        200) p_members=$((p_members+1)); log "private project '$pname' board $bid: $(user_field "$huid" email) added as $hrole" ;;
        409) ;;
        *) die "private project '$pname' board $bid: add member -> $code $(errbody)" ;;
      esac
    done
  done < <(printf '%s' "$pproject" | jq -r '.included.boards[]?.id')
done
unset PKEY SSTOKEN
log "private projects ok: ${NPRIV} listed, ${p_created} created, ${p_skipped} skipped, ${p_members} board membership(s) added"
unset TOKEN
exit 0
