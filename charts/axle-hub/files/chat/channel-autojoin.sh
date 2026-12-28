#!/usr/bin/env bash
# Add configured Mattermost users to every non-archived channel of every team.
#
# Auth is mmctl --local inside the Mattermost container (kubectl exec). Local
# mode is the server socket the hub already enables. This does not read a bot
# token or a personal access token, and it does not change anyone's Mattermost
# roles. The Kubernetes ServiceAccount is the only credential.
#
# Idempotent: memberships are only added. Direct messages (D), group messages
# (G), and archived channels are skipped. Already-a-member is not an add, so a
# quiet run does not write and does not cause a join post.
#
# Stdout is one aggregate line. Channel names, headers, posts, and mmctl's own
# errors (which quote channel names) are not logged.
set -euo pipefail

: "${MM_NAMESPACE:?}"
: "${MM_POD_SELECTOR:?}"
: "${MM_CONTAINER:?}"
: "${MM_USERS:?}"
: "${MM_INCLUDE_PRIVATE:?}"
KUBECTL=${KUBECTL:-kubectl}

case "$MM_INCLUDE_PRIVATE" in
  true|false) ;;
  *) echo "channel-autojoin result=error stage=config"; exit 1 ;;
esac

work=$(mktemp -d)
MM_ERR_FILE=$work/err
trap 'rm -rf "$work"' EXIT
: > "$MM_ERR_FILE"

die() { echo "channel-autojoin result=error stage=$1"; exit 1; }

command -v jq >/dev/null 2>&1 || die jq
command -v awk >/dev/null 2>&1 || die awk

users=()
IFS=',' read -r -a raw <<< "$MM_USERS"
for u in "${raw[@]}"; do
  u=${u//[[:space:]]/}
  [ -n "$u" ] || die config
  [[ "$u" =~ ^[a-z0-9][a-z0-9._-]{0,63}$ ]] || die config
  users+=("$u")
done
[ "${#users[@]}" -gt 0 ] || die config

id_ok() { [[ "$1" =~ ^[a-z0-9]{20,32}$ ]]; }

mm() {
  MM_RC=0
  MM_OUT=""
  : > "$MM_ERR_FILE"
  MM_OUT=$("$KUBECTL" exec -n "$MM_NAMESPACE" "$POD" -c "$MM_CONTAINER" -- mmctl --local --json "$@" 2>"$MM_ERR_FILE") || MM_RC=$?
}

# mmctl --json pretty-prints. One call may write an array, several concatenated
# values, and warning lines. A line-oriented fromjson treats every indented
# line as noise, so a live user search looks empty and user_state returns
# "missing". Reassemble each top-level value (a newline outside a string is
# whitespace) and keep objects. This stream is not logged, and jq parse
# failures are not logged: both can quote channel names.
mm_json_objects() {
  LC_ALL=C awk '
    function emit() {
      print buf
      buf = ""
      started = 0
      depth = 0
      in_str = 0
      esc = 0
    }
    BEGIN { started = 0; depth = 0; in_str = 0; esc = 0; buf = "" }
    {
      n = length($0)
      i = 1
      while (i <= n) {
        c = substr($0, i, 1)
        if (started == 0) {
          if (c == " " || c == "\t" || c == "\r") { i++; continue }
          if (c == "{" || c == "[") {
            started = 1
            depth = 1
            in_str = 0
            esc = 0
            buf = c
            i++
            continue
          }
          break
        }
        buf = buf c
        if (in_str == 1) {
          if (esc == 1) esc = 0
          else if (c == "\\") esc = 1
          else if (c == "\"") in_str = 0
        } else if (c == "\"") {
          in_str = 1
        } else if (c == "{" || c == "[") {
          depth++
        } else if (c == "}" || c == "]") {
          depth--
          if (depth == 0) emit()
        }
        i++
      }
      if (started == 1 && in_str == 0) buf = buf " "
    }
  ' | jq -c -R 'fromjson? | if type == "array" then .[] else . end | objects'
}

# JSON objects from the last mmctl stdout, one per line.
objects_to() {
  local dest=$1
  : > "$dest"
  [ -n "$MM_OUT" ] || return 0
  printf '%s\n' "$MM_OUT" | mm_json_objects > "$dest"
}

pods_json=$("$KUBECTL" get pods -n "$MM_NAMESPACE" -l "$MM_POD_SELECTOR" -o json 2>"$MM_ERR_FILE") || die pod-select
POD=$(printf '%s' "$pods_json" | jq -r --arg c "$MM_CONTAINER" '
  [ .items[]?
    | select(.status.phase == "Running")
    | select(any(.status.containerStatuses[]?; .name == $c and .ready == true))
    | .metadata.name
  ] | first // empty
')
[ -n "$POD" ] || die pod-select
[[ "$POD" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || die pod-select

# Exact username or id, and not deactivated. mmctl errors quote the argument; drop them.
user_state() {
  local want=$1
  printf '%s\n' "$MM_OUT" | mm_json_objects | jq -r -s --arg u "$want" '
        [ .[] | select((.username == $u) or (.id == $u)) ]
        | if length == 0 then "missing"
          elif ((.[0].delete_at // 0) != 0) or (.[0].Deactivated == true) then "inactive"
          else "ok" end
      '
}

for u in "${users[@]}"; do
  mm user search "$u"
  [ "$MM_RC" -eq 0 ] || die user-lookup
  [ "$(user_state "$u")" = "ok" ] || die user-lookup
done

mm team list
[ "$MM_RC" -eq 0 ] || die team-list
objects_to "$work/teams"
if [ -n "$MM_OUT" ] && [ ! -s "$work/teams" ]; then die team-list; fi

teams=0
teams_archived=0
considered=0
skipped_archived=0
skipped_direct=0
skipped_private=0
skipped_other=0
present=0
added=0
failed=0
: > "$work/seen"

member_of() {
  local want=$1
  printf '%s\n' "$MM_OUT" | mm_json_objects | jq -e -s --arg w "$want" 'any(.[]; .username == $w or .id == $w)' >/dev/null
}

already_member_err() { grep -qE 'save_member\.exists|already exists' "$MM_ERR_FILE"; }
missing_team_member_err() { grep -q 'app.team.get_member.missing' "$MM_ERR_FILE"; }

add_user() {
  local cid=$1 team=$2 user=$3
  mm channel users list "$cid" --all
  if [ "$MM_RC" -eq 0 ] && member_of "$user"; then
    present=$((present + 1))
    return 0
  fi
  mm channel users add "$cid" "$user"
  if [ "$MM_RC" -eq 0 ]; then
    added=$((added + 1))
    return 0
  fi
  if already_member_err; then
    present=$((present + 1))
    return 0
  fi
  # Channel membership requires team membership. One team add, then one retry.
  # A user who is already on the team never reaches this path.
  if missing_team_member_err; then
    mm team users add "$team" "$user" || true
    mm channel users add "$cid" "$user"
    if [ "$MM_RC" -eq 0 ]; then
      added=$((added + 1))
      return 0
    fi
    if already_member_err; then
      present=$((present + 1))
      return 0
    fi
  fi
  failed=$((failed + 1))
}

while IFS= read -r team; do
  [ -n "$team" ] || continue
  tid=$(jq -r '.id // empty' <<< "$team")
  tdel=$(jq -r '.delete_at // 0' <<< "$team")
  if [ "$tdel" != "0" ]; then
    teams_archived=$((teams_archived + 1))
    continue
  fi
  id_ok "$tid" || die team-list
  teams=$((teams + 1))
  mm channel list "$tid"
  [ "$MM_RC" -eq 0 ] || die channel-list
  objects_to "$work/channels"
  if [ -n "$MM_OUT" ] && [ ! -s "$work/channels" ]; then die channel-list; fi
  while IFS= read -r ch; do
    [ -n "$ch" ] || continue
    cid=$(jq -r '.id // empty' <<< "$ch")
    ctype=$(jq -r '.type // empty' <<< "$ch")
    cdel=$(jq -r '.delete_at // 0' <<< "$ch")
    [ -n "$cid" ] || { failed=$((failed + 1)); continue; }
    if grep -qx "$cid" "$work/seen"; then continue; fi
    printf '%s\n' "$cid" >> "$work/seen"
    case "$ctype" in
      D|G) skipped_direct=$((skipped_direct + 1)); continue ;;
    esac
    if [ "$cdel" != "0" ]; then
      skipped_archived=$((skipped_archived + 1))
      continue
    fi
    case "$ctype" in
      P)
        if [ "$MM_INCLUDE_PRIVATE" != "true" ]; then
          skipped_private=$((skipped_private + 1))
          continue
        fi
        ;;
      O) ;;
      *) skipped_other=$((skipped_other + 1)); continue ;;
    esac
    id_ok "$cid" || { failed=$((failed + 1)); continue; }
    considered=$((considered + 1))
    for u in "${users[@]}"; do
      add_user "$cid" "$tid" "$u"
    done
  done < "$work/channels"
done < "$work/teams"

printf 'channel-autojoin teams=%d teams_skipped_archived=%d channels_considered=%d channels_skipped_archived=%d channels_skipped_direct=%d channels_skipped_private=%d channels_skipped_other=%d users=%d memberships_present=%d memberships_added=%d memberships_failed=%d\n' \
  "$teams" "$teams_archived" "$considered" "$skipped_archived" "$skipped_direct" "$skipped_private" "$skipped_other" \
  "${#users[@]}" "$present" "$added" "$failed"
[ "$failed" -eq 0 ]
