#!/usr/bin/env bash
# data-counts.sh <legacy|source|axle> <slug> <hostnames.tsv>  -> JSON on stdout
#
# Record counts through the modules' public APIs, used as the data-level parity baseline (legacy, or the
# source Axle spoke of a cross-cloud move) and check (Axle, the target) by inventory.sh --data-counts and
# test-spoke.sh. Credentials are read into shell variables and never printed: legacy from the legacy Secret
# Manager, source from the source Axle Secret Manager (SOURCE_CLOUDSDK_CONFIG), axle from the target store
# ($AXLE_CLOUD_PROVIDER: Secret Manager on gcp, Key Vault under the A1 names on azure). Operator-run against
# legacy: this reads customer integrations, so it is off by default in inventory.sh.
#
# Hostnames come from the hostnames file (Ingress/HTTPRoute backends) so nothing is hard-coded:
#   planka -> service planka|module planka; twenty -> twenty-crm|twenty-server|twenty-api;
#   mattermost -> mattermost; akaunting -> akaunting.
set -euo pipefail
# shellcheck source-path=SCRIPTDIR source=common.sh
. "$(dirname "$0")/common.sh"
side=$1; SLUG=$2; HOSTS=$3
host_for() { awk -F'\t' -v re="$1" '$3 ~ re {print $1; exit}' "$HOSTS"; }
# read_secret <side> <logical name> <varname>
read_secret() { case "$1" in legacy) sm_read_var legacy "$2" "$3" ;; source) sm_read_var src "$2" "$3" ;; *) sec_read_var "$2" "$3" ;; esac; }
secret_name() { # secret_name <side> <KEY> -> logical name convention per side
  if [ "$side" = legacy ]; then echo "tenant--${SLUG}--$2"; else case "$2" in
    PLANKA_API_KEY) echo "int--planka--${SLUG}--API_KEY" ;;
    TWENTY_API_KEY) echo "int--crm--${SLUG}--API_KEY" ;;
    MM_ADMIN_TOKEN) echo "int--mattermost--${SLUG}--ADMIN_TOKEN" ;;
    *) echo "tenant--${SLUG}--$2" ;; esac; fi
}
out='{}'
add() { out=$(jq -c --arg k "$1" --argjson v "$2" '.[$k]=$v' <<<"$out"); }

# Planka: projects, boards, cards (cards need one call per board).
PH=$(host_for '^(planka|module-planka):' || true)
if [ -n "$PH" ] && read_secret "$side" "$(secret_name "$side" PLANKA_API_KEY)" PK 2>/dev/null; then
  hdr="Authorization: Bearer $PK"; code=$(curl -s -m 30 -o /tmp/dc-planka.$$ -w '%{http_code}' -H "$hdr" "https://$PH/api/projects" || true)
  if [ "$code" != 200 ]; then hdr="x-api-key: $PK"; code=$(curl -s -m 30 -o /tmp/dc-planka.$$ -w '%{http_code}' -H "$hdr" "https://$PH/api/projects" || true); fi
  if [ "$code" = 200 ]; then
    projects=$(jq '.items|length' /tmp/dc-planka.$$); boards=$(jq '.included.boards|length' /tmp/dc-planka.$$)
    cards=0; for b in $(jq -r '.included.boards[].id' /tmp/dc-planka.$$); do
      n=$(curl -s -m 30 -H "$hdr" "https://$PH/api/boards/$b" | jq '.included.cards|length' 2>/dev/null || echo 0); cards=$((cards + n)); done
    add planka "{\"projects\":$projects,\"boards\":$boards,\"cards\":$cards}"
  else add planka "{\"error\":\"http $code\"}"; fi
  unset PK hdr; rm -f /tmp/dc-planka.$$
fi

# Twenty: totalCount per standard object through the REST API.
TH=$(host_for '^(twenty-crm|twenty-server|twenty-api|module-twenty|twenty):' || true)
if [ -n "$TH" ] && read_secret "$side" "$(secret_name "$side" TWENTY_API_KEY)" TK 2>/dev/null; then
  t='{}'
  for r in people companies opportunities notes tasks; do
    n=$(curl -s -m 30 -H "Authorization: Bearer $TK" "https://$TH/rest/$r?limit=1" | jq '.totalCount // -1' 2>/dev/null || echo -1)
    t=$(jq -c --arg r "$r" --argjson n "${n:--1}" '.[$r]=$n' <<<"$t")
  done
  add twenty "$t"; unset TK
fi

# Mattermost: teams, channels (public+private per team), posts (analytics), bots, users.
MH=$(host_for '^mattermost:' || true)
if [ -n "$MH" ] && read_secret "$side" "$(secret_name "$side" MM_ADMIN_TOKEN)" MT 2>/dev/null; then
  A="Authorization: Bearer $MT"
  teams=$(curl -s -m 30 -H "$A" "https://$MH/api/v4/teams" | jq 'length' 2>/dev/null || echo -1)
  posts=$(curl -s -m 30 -H "$A" "https://$MH/api/v4/analytics/old?name=standard" | jq '[.[]|select(.name=="post_count")][0].value // -1' 2>/dev/null || echo -1)
  chans=$(curl -s -m 30 -H "$A" "https://$MH/api/v4/analytics/old?name=standard" | jq '([.[]|select(.name=="channel_open_count")][0].value // 0) + ([.[]|select(.name=="channel_private_count")][0].value // 0)' 2>/dev/null || echo -1)
  bots=$(curl -s -m 30 -H "$A" "https://$MH/api/v4/bots?per_page=200" | jq 'length' 2>/dev/null || echo -1)
  users=$(curl -s -m 30 -H "$A" "https://$MH/api/v4/users/stats" | jq '.total_users_count // -1' 2>/dev/null || echo -1)
  add mattermost "{\"teams\":$teams,\"channels\":$chans,\"posts\":$posts,\"bots\":$bots,\"users\":$users}"; unset MT A
fi

# Akaunting: meta.total per resource (basic auth with the API user).
AH=$(host_for '^akaunting:' || true)
if [ -n "$AH" ] && read_secret "$side" "$(secret_name "$side" AKAUNTING_API_EMAIL)" AE 2>/dev/null && read_secret "$side" "$(secret_name "$side" AKAUNTING_API_PASSWORD)" AP 2>/dev/null; then
  a='{}'
  for r in invoices bills contacts transactions; do
    n=$(curl -s -m 30 -u "$AE:$AP" "https://$AH/api/$r?limit=1&company_id=1" | jq '.meta.total // -1' 2>/dev/null || echo -1)
    a=$(jq -c --arg r "$r" --argjson n "${n:--1}" '.[$r]=$n' <<<"$a")
  done
  add akaunting "$a"; unset AE AP
fi
echo "$out"
