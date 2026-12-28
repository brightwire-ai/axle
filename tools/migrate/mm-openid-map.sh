#!/usr/bin/env bash
# mm-openid-map.sh <slug> [--realm-only] [--write] [--all-realm-users]
#
# Prints the `authLink` block for the tenant's Mattermost module entry (spokes/<slug>/modules.yaml):
# every restored Mattermost account whose e-mail matches a user of the tenant realm client-<slug>,
# mapped to that user's Keycloak id (the OIDC `sub`). The module chart's auth-link hook
# (modules/mattermost/migrations/authlink.sh) then rewrites users.authservice/authdata inside the
# tenant boundary as the module identity, and the server rolls (tenant-migration runbook,
# "Mattermost OpenID linking at cutover").
#
# Reads:
#   Keycloak admin API of the Axle hub (platform.keycloak.url from the spoke values; admin password
#   from Secret Manager platform--keycloak--ADMIN_PASSWORD through a pipe, never printed or on argv);
#   the restored Mattermost's user list through `mmctl --local user list --json` (kubectl exec into the
#   module pod, read-only). When exec is not permitted for this seat (or --realm-only), the block is
#   built from the realm alone: every realm user with an e-mail, for the hook to match or skip.
# Writes: stdout only (YAML), unless --write patches the fleet entry in place (values.authLink), for
# the operator to commit and open the fleet PR. Subs are UUIDs, e-mails are addresses: no secrets.
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
require_slug "${1:-}"; shift || true
REALM_ONLY=0; WRITE=0; ALL_REALM=0
while [ $# -gt 0 ]; do case "$1" in
  --realm-only) REALM_ONLY=1; shift ;;
  --write) WRITE=1; shift ;;
  --all-realm-users) ALL_REALM=1; shift ;;
  *) die "unknown flag $1" ;;
esac; done
need curl jq python3 gcloud kubectl
REALM="${AXLE_REALM_PREFIX}${SLUG}"
KC_URL=$(fleet_values values.yaml "d['platform']['keycloak']['url']")
[ -n "$KC_URL" ] || KC_URL="https://auth.${AXLE_DOMAIN:?AXLE_DOMAIN or spokes/$SLUG/values.yaml platform.keycloak.url is required}"
KC_URL=${KC_URL%/}
step "Mattermost OpenID map for '$SLUG' (realm $REALM at $KC_URL)"

# ---- Keycloak: admin token (password through stdin), realm users -------------------------------
sm_read_var axle platform--keycloak--ADMIN_PASSWORD KC_PW || die "cannot read Secret Manager platform--keycloak--ADMIN_PASSWORD (Axle profile)"
KC_USER="${KC_ADMIN_USER:-admin}"
urlenc() { jq -rn --arg v "$1" '$v|@uri'; }
TOKEN=$(printf 'grant_type=password&client_id=admin-cli&username=%s&password=%s' "$(urlenc "$KC_USER")" "$(urlenc "$KC_PW")" \
  | curl -fsS -X POST "$KC_URL/realms/master/protocol/openid-connect/token" -H 'Content-Type: application/x-www-form-urlencoded' --data-binary @- \
  | jq -r '.access_token // empty') || true
unset KC_PW
[ -n "$TOKEN" ] || die "Keycloak admin login failed (realm master, client admin-cli, user $KC_USER)"
kc_get() { # kc_get <path>  (token through a curl config on stdin, not argv)
  curl -fsS -K - "$KC_URL/admin$1" <<<"header = \"Authorization: Bearer $TOKEN\""
}
REALM_JSON=$(kc_get "/realms/$REALM/users?max=2000&briefRepresentation=true") || die "cannot list users of realm $REALM"
unset TOKEN
# e-mail (lower) -> id; enabled users with an e-mail; service accounts excluded.
REALM_MAP=$(jq -c '[.[] | select(.enabled == true and (.email // "") != "" and ((.username // "") | startswith("service-account-") | not))
                    | {key: (.email | ascii_downcase), value: .id}] | from_entries' <<<"$REALM_JSON")
log "realm $REALM: $(jq 'length' <<<"$REALM_MAP") enabled users with an e-mail"

# ---- Mattermost: restored accounts (read-only mmctl through exec; fallback: realm alone) ---------
MM_JSON=""
if [ "$REALM_ONLY" != 1 ]; then
  MM_JSON=$(axle kubectl -n "$AXLE_NS" exec deploy/mattermost -c mattermost -- mmctl --local user list --json --per-page 200 --all 2>/dev/null || true)
  if ! jq -e 'type == "array"' <<<"$MM_JSON" >/dev/null 2>&1; then
    MM_JSON=$(axle kubectl -n "$AXLE_NS" exec deploy/mattermost -c mattermost -- mmctl --local user list --json --per-page 200 2>/dev/null || true)
  fi
  if jq -e 'type == "array"' <<<"$MM_JSON" >/dev/null 2>&1; then
    log "mattermost: $(jq '[.[] | select((.is_bot // false) | not)] | length' <<<"$MM_JSON") human accounts ($(jq 'length' <<<"$MM_JSON") users incl. bots)"
  else
    warn "mmctl through kubectl exec not available from this seat; building the block from the realm alone (the hook skips e-mails without an account)"
    MM_JSON=""
  fi
fi

# ---- match ---------------------------------------------------------------------------------------
if [ -n "$MM_JSON" ] && [ "$ALL_REALM" != 1 ]; then
  MAP=$(jq -c --argjson realm "$REALM_MAP" '[.[] | select(((.is_bot // false) | not) and (.email // "") != "")
        | {email: .email, svc: (.auth_service // ""), sub: ($realm[.email | ascii_downcase] // "")} ]
        | {linked: [.[] | select(.sub != "" and .svc != "openid")], already: [.[] | select(.sub != "" and .svc == "openid")], unmatched: [.[] | select(.sub == "")]}' <<<"$MM_JSON")
  for e in $(jq -r '.unmatched[] | .email' <<<"$MAP"); do log "no realm user for Mattermost account $e (not linked)"; done
  for e in $(jq -r '.already[] | .email' <<<"$MAP"); do log "$e already uses openid (kept in the map; the hook is idempotent)"; done
  for e in $(jq -r '.linked[] | "\(.email)(\(.svc | if . == "" then "email" else . end))"' <<<"$MAP"); do log "link $e"; done
  USERS=$(jq -c '[.linked[], .already[]] | map({key: .email, value: .sub}) | from_entries' <<<"$MAP")
else
  USERS="$REALM_MAP"
fi
count=$(jq 'length' <<<"$USERS")
[ "$count" -gt 0 ] || { warn "no e-mail matches between realm $REALM and the restored Mattermost; nothing to link"; exit 0; }

BLOCK=$(jq -r 'to_entries | sort_by(.key) | map("          \(.key): \(.value)") | .[]' <<<"$USERS")
printf '      authLink:\n        enabled: true\n        users:\n%s\n' "$BLOCK"
log "$count mapping(s); paste under the mattermost entry's values: in $FLEET_DIR/spokes/$SLUG/modules.yaml (or --write)"

if [ "$WRITE" = 1 ]; then
  FILE="$FLEET_DIR/spokes/$SLUG/modules.yaml"; [ -f "$FILE" ] || die "no $FILE"
  python3 - "$FILE" "$USERS" <<'PY'
import re, sys, json
path, users = sys.argv[1], json.loads(sys.argv[2])
lines = open(path).read().split('\n')
start = next((i for i, l in enumerate(lines) if re.fullmatch(r'  - name: mattermost\s*', l)), None)
if start is None: sys.exit("no mattermost entry")
end = next((i for i in range(start + 1, len(lines)) if re.match(r'  - name: ', lines[i]) or re.match(r'\S', lines[i])), len(lines))
block = lines[start:end]
v = next((i for i, l in enumerate(block) if re.fullmatch(r'    values:\s*', l)), None)
if v is None:
    e = next((i for i, l in enumerate(block) if re.match(r'    enabled:', l)), 0); block.insert(e + 1, '    values:'); v = e + 1
a = next((i for i, l in enumerate(block) if re.fullmatch(r'      authLink:\s*', l)), None)
new = ['      authLink:', '        enabled: true', '        users:'] + [f'          {k}: {users[k]}' for k in sorted(users)]
if a is not None:
    b = next((i for i in range(a + 1, len(block)) if not block[i].startswith('        ')), len(block))
    block[a:b] = new
else:
    block[v + 1:v + 1] = new
lines[start:end] = block
open(path, 'w').write('\n'.join(lines))
print(f"wrote values.authLink ({len(users)} users) to {path}")
PY
fi
