#!/usr/bin/env bash
# teams-verify.sh <slug> [--no-cluster] [--fleet-doc] [--fleet-dir <path>] [--provider gcp|azure]
#
# Pre-cutover check of one spoke's Microsoft Teams bot path on Axle (docs/plan/msteams-bots-plan.md,
# "verification checklist"). Read-only; nothing in Azure, Secret Manager or Kubernetes is changed. Every
# check prints PASS / FAIL / SKIP with a reason, the run is written to
# ${MIGRATE_HOME}/<slug>/tests/teams-<slug>-<ts>.md (and, with --fleet-doc, copied to
# $FLEET_DIR/docs/migration/), and the tool ends by printing the exact messaging endpoint to set on the
# Azure Bot resource plus the curl that proves it. Exit 1 when any check FAILs.
#
# Checks:
#   fleet values   gateway.channels.msteams.enabled; secrets.extra and gateway.extraEnv carry the three
#                  TENANT_MSTEAMS_* keys; tenant.hostname; egress allowlist admits the Bot Framework hosts
#   secrets        (Secret Manager on gcp, Key Vault under the A1 names on azure: --provider, default
#                  $AXLE_CLOUD_PROVIDER)
#                  tenant--<slug>--TENANT_MSTEAMS_{APP_ID,APP_PASSWORD,TENANT_ID} exist; APP_ID and
#                  TENANT_ID are GUID-shaped; whether int--ms-teams--<slug>--CLIENT_ID (the Graph MCP
#                  server's Entra app) is the same application as the bot (sha256 comparison, no values)
#   edge route     https://<tenant.hostname>/api/messages answers the Bot Framework probe with 401
#                  (plugin reached, JWT missing). 503 = LB backend unhealthy (chart not pinned);
#                  403 proxy_attribution_required = the channel is off (fell through to the OpenClaw port)
#   cluster        (unless --no-cluster) HTTPRoute Accepted; Service and container expose the webhook port;
#                  HealthCheckPolicy/gateway present for the edge flavour (gke: networking.gke.io, agc:
#                  alb.networking.azure.io; ngf has none, plan unit A4); gateway env names include TENANT_MSTEAMS_*;
#                  ExternalSecret synced; gateway log shows "[msteams] starting provider"
#
# Secret values move through shell variables only and are unset after the check; names, GUID shape and
# 16-hex-char sha256 prefixes are all that is printed. A 401 from the webhook is necessary, not
# sufficient (legacy incident 2026-09-14: green presence, no replies): the plan's cutover step still ends
# with a real message in Teams answered from the Axle gateway.
# shellcheck disable=SC2015  # `check && res PASS || res FAIL` is the report idiom: res always succeeds
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
require_slug "${1:-}"; shift || true
CLUSTER=1; FLEET_DOC=0
while [ $# -gt 0 ]; do case "$1" in
  --no-cluster) CLUSTER=0; shift ;;
  --fleet-doc) FLEET_DOC=1; shift ;;
  --provider) set_provider "$2"; shift 2 ;;
  --fleet-dir) FLEET_DIR="$2"; shift 2 ;;  # the fleet checkout to read (legacy.env may pin another one)
  *) die "unknown flag $1" ;;
esac; done
need curl python3 sha256sum
if [ "$PROVIDER" = azure ]; then need az; else need gcloud; fi
[ $CLUSTER = 1 ] && need kubectl
mkdir -p "$WORK/tests"; REPORT="$WORK/tests/teams-$SLUG-$TS.md"
if [ "$PROVIDER" = azure ]; then PROJECT="azure (${AXLE_AZURE_PREFIX:-})"; [ -n "${AXLE_AZURE_PREFIX:-}" ] || PROJECT=""; else PROJECT=$(axle_project); fi
HOST=$(tenant_hostname)
[ -n "$HOST" ] && [ "$HOST" != "$SLUG." ] || die "tenant.hostname unknown (fleet spokes/$SLUG/values.yaml or AXLE_DOMAIN)"
WEBHOOK_PATH=$(fleet_values values.yaml "d['gateway']['channels']['msteams']['webhook']['path']"); WEBHOOK_PATH="${WEBHOOK_PATH:-/api/messages}"
WEBHOOK_PORT=$(fleet_values values.yaml "d['gateway']['channels']['msteams']['webhook']['port']"); WEBHOOK_PORT="${WEBHOOK_PORT:-3978}"
ENDPOINT="https://$HOST$WEBHOOK_PATH"
# Edge flavour (plan unit A4): edge.flavor, else gke on gcp and agc on azure (charts/*/templates/_edge.tpl).
FLAVOR=$(fleet_values values.yaml "(d.get('edge') or {}).get('flavor') or ('agc' if ((d.get('cloud') or {}).get('provider') or (d.get('secrets') or {}).get('provider')) == 'azure' else 'gke')"); FLAVOR="${FLAVOR:-gke}"
declare -a ROWS; FAILS=0; PASSES=0; SKIPS=0
res() { # res <PASS|FAIL|SKIP> <check> <detail>
  local st=$1 name=$2 det=$3; det=$(printf '%s' "$det" | redact | tr '\n' ' ' | cut -c1-400)
  ROWS+=("| $name | **$st** | $det |"); case $st in PASS) PASSES=$((PASSES+1));; FAIL) FAILS=$((FAILS+1));; SKIP) SKIPS=$((SKIPS+1));; esac
  log "$st  $name: $det"
}
guid() { [[ "$1" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; }
step "Teams bot path for spoke '$SLUG' ($AXLE_NS, $ENDPOINT) -> $REPORT"

# 1. fleet values ---------------------------------------------------------------------------------------------
if [ -f "$FLEET_DIR/spokes/$SLUG/values.yaml" ]; then
  en=$(fleet_values values.yaml "d['gateway']['channels']['msteams']['enabled']")
  [ "$en" = "True" ] && res PASS "fleet: channel enabled" "gateway.channels.msteams.enabled=true (webhook $WEBHOOK_PORT $WEBHOOK_PATH)" \
    || res FAIL "fleet: channel enabled" "gateway.channels.msteams.enabled=${en:-unset}: the route and the plugin are off"
  extra=$(fleet_values values.yaml "' '.join(sorted(d.get('secrets',{}).get('extra') or []))")
  env_names=$(fleet_values values.yaml "' '.join(sorted(e.get('name','') for e in (d.get('gateway',{}).get('extraEnv') or [])))")
  miss=""; for k in TENANT_MSTEAMS_APP_ID TENANT_MSTEAMS_APP_PASSWORD TENANT_MSTEAMS_TENANT_ID; do
    grep -qw "$k" <<<"$extra" || miss="$miss secrets.extra:$k"; grep -qw "$k" <<<"$env_names" || miss="$miss extraEnv:$k"; done
  [ -z "$miss" ] && res PASS "fleet: TENANT_MSTEAMS_* wiring" "secrets.extra and gateway.extraEnv carry the three keys" \
    || res FAIL "fleet: TENANT_MSTEAMS_* wiring" "missing:$miss (the chart syncs secrets.extra but exposes only platform tokens as env)"
  eg="$FLEET_DIR/spokes/$SLUG/egress-allowlist.yaml"
  if [ -f "$eg" ]; then
    miss=""; for h in .botframework.com .microsoftonline.com smba.trafficmanager.net; do grep -q -- "$h" "$eg" || miss="$miss $h"; done
    [ -z "$miss" ] && res PASS "fleet: egress allowlist" "Bot Framework JWKS, Entra token and connector hosts admitted" \
      || res FAIL "fleet: egress allowlist" "missing hosts:$miss (legacy incident 2026-09-14: JWT validation cannot fetch the JWKS, bot stays silent)"
  else res SKIP "fleet: egress allowlist" "no spokes/$SLUG/egress-allowlist.yaml"; fi
else res SKIP "fleet values" "no $FLEET_DIR/spokes/$SLUG/values.yaml (FLEET_DIR)"; fi

# 2. Secret Manager (names, shape, hashes only) -----------------------------------------------------------------
if [ -n "$PROJECT" ]; then
  present=""; missing=""
  for k in APP_ID APP_PASSWORD TENANT_ID; do n="tenant--$SLUG--TENANT_MSTEAMS_$k"; sec_exists "$n" && present="$present $n" || missing="$missing $n"; done
  [ -z "$missing" ] && res PASS "secrets: bot credentials exist" "$present" || res FAIL "secrets: bot credentials exist" "missing:$missing (secrets-copy.sh <slug> --execute, or a new Azure Bot; see the plan)"
  if [ -z "$missing" ]; then
    APPID=""; TID=""; sec_read_var "tenant--$SLUG--TENANT_MSTEAMS_APP_ID" APPID || true; sec_read_var "tenant--$SLUG--TENANT_MSTEAMS_TENANT_ID" TID || true
    shape="APP_ID guid=$(guid "$APPID" && echo yes || echo no), TENANT_ID guid=$(guid "$TID" && echo yes || echo no)"
    guid "$APPID" && guid "$TID" && res PASS "secrets: GUID shape" "$shape" || res FAIL "secrets: GUID shape" "$shape (Azure: Microsoft App ID and Directory (tenant) ID)"
    if sec_exists "int--ms-teams--$SLUG--CLIENT_ID"; then
      a=$(printf '%s' "$APPID" | sha256sum | cut -c1-16); b=$(sec_read "int--ms-teams--$SLUG--CLIENT_ID" 2>/dev/null | tr -d '\n' | sha256sum | cut -c1-16)
      [ "$a" = "$b" ] && res PASS "secrets: Entra app reuse" "bot app == Graph MCP app (int--ms-teams--$SLUG--CLIENT_ID, hash match): one consent covers both; rotate both secrets together" \
        || res PASS "secrets: Entra app reuse" "bot app != Graph MCP app (separate registrations): two consents, independent rotation"
    else res SKIP "secrets: Entra app reuse" "no int--ms-teams--$SLUG--CLIENT_ID (Graph MCP server not configured for this tenant)"; fi
    unset APPID TID
  fi
else res SKIP "secrets" "target store unknown (AXLE_PROJECT or the axle gcloud profile on gcp, AXLE_AZURE_PREFIX on azure)"; fi

# 3. edge route: the Bot Framework probe -------------------------------------------------------------------------
probe() { # probe <bodyfile> <GET|POST>; a GET with a body is refused by the edge (400), so only POST carries one
  if [ "$2" = POST ]; then
    curl -s -o "$1" -w '%{http_code}' -m 20 -X POST -H 'Content-Type: application/json' --data '{}' "$ENDPOINT" 2>/dev/null || echo 000
  else
    curl -s -o "$1" -w '%{http_code}' -m 20 -X GET "$ENDPOINT" 2>/dev/null || echo 000
  fi
}
body=$(mktemp); code=$(probe "$body" POST); snippet=$(head -c 160 "$body" | tr '\n' ' ')
case "$code" in
  401) res PASS "edge: POST $WEBHOOK_PATH" "HTTP 401 from the @openclaw/msteams webhook (reached; unsigned request refused as expected)" ;;
  503) res FAIL "edge: POST $WEBHOOK_PATH" "HTTP 503 '$snippet': LB backend for port $WEBHOOK_PORT unhealthy (chart with HealthCheckPolicy/gateway, not pinned or not yet synced)" ;;
  403) res FAIL "edge: POST $WEBHOOK_PATH" "HTTP 403 '$snippet': request reached the OpenClaw port, so the webhook rule is absent (channel off or chart without channels.msteams.webhook)" ;;
  000) res FAIL "edge: POST $WEBHOOK_PATH" "no HTTPS answer from $HOST (DNS, certificate or edge)" ;;
  *)   res FAIL "edge: POST $WEBHOOK_PATH" "HTTP $code '$snippet' (expected 401)" ;;
esac
code=$(probe "$body" GET)
[ "$code" = 401 ] && res PASS "edge: GET $WEBHOOK_PATH" "HTTP 401 (same handler; the LB health check must therefore use the gateway port, chart HealthCheckPolicy)" \
  || res FAIL "edge: GET $WEBHOOK_PATH" "HTTP $code (expected 401)"
rm -f "$body"

# 4. cluster (read-only) ------------------------------------------------------------------------------------------
if [ $CLUSTER = 1 ]; then
  rt=$(axle_kubectl -n "$AXLE_NS" get httproute gateway -o jsonpath='{range .status.parents[0].conditions[*]}{.type}={.status} {end}' 2>/dev/null || true)
  grep -q 'Accepted=True' <<<"$rt" && grep -q 'ResolvedRefs=True' <<<"$rt" && res PASS "cluster: HTTPRoute" "$rt" || res FAIL "cluster: HTTPRoute" "${rt:-no HTTPRoute gateway in $AXLE_NS}"
  sp=$(axle_kubectl -n "$AXLE_NS" get svc gateway -o jsonpath='{range .spec.ports[*]}{.name}={.port} {end}' 2>/dev/null || true)
  grep -q "msteams=$WEBHOOK_PORT" <<<"$sp" && res PASS "cluster: Service port" "$sp" || res FAIL "cluster: Service port" "${sp:-no Service gateway} (msteams=$WEBHOOK_PORT expected)"
  case "$FLAVOR" in
    gke) hcpres=healthcheckpolicies.networking.gke.io; hcpath='{.spec.default.config.httpHealthCheck.port}:{.spec.default.config.httpHealthCheck.requestPath}' ;;
    agc) hcpres=healthcheckpolicy.alb.networking.azure.io; hcpath='{.spec.default.port}:{.spec.default.http.path}' ;;
    *) hcpres="" ;;
  esac
  if [ -z "$hcpres" ]; then
    res SKIP "cluster: HealthCheckPolicy/gateway" "edge flavour $FLAVOR: no health-check object (NGINX checks upstreams passively; only Ready endpoints serve)"
  else
    hcp=""; if out=$(axle_kubectl -n "$AXLE_NS" get "$hcpres" gateway -o jsonpath="$hcpath" 2>/dev/null); then hcp=$out; fi
    [ -n "$hcp" ] && res PASS "cluster: HealthCheckPolicy/gateway" "$FLAVOR probes $hcp" || res FAIL "cluster: HealthCheckPolicy/gateway" "absent ($hcpres): the LB probes GET / on $WEBHOOK_PORT and the plugin answers 401 (pin the chart that adds this health check)"
  fi
  envn=$(axle_kubectl -n "$AXLE_NS" get deploy gateway -o jsonpath='{range .spec.template.spec.containers[?(@.name=="gateway")].env[*]}{.name} {end}' 2>/dev/null || true)
  miss=""; for k in TENANT_MSTEAMS_APP_ID TENANT_MSTEAMS_APP_PASSWORD TENANT_MSTEAMS_TENANT_ID; do grep -qw "$k" <<<"$envn" || miss="$miss $k"; done
  [ -z "$miss" ] && res PASS "cluster: gateway env names" "TENANT_MSTEAMS_* present (names only)" || res FAIL "cluster: gateway env names" "missing:$miss"
  es=$(axle_kubectl -n "$AXLE_NS" get externalsecret gateway-tokens -o jsonpath='{.status.conditions[0].reason}' 2>/dev/null || true)
  [ "$es" = SecretSynced ] && res PASS "cluster: gateway-tokens synced" "$es" || res FAIL "cluster: gateway-tokens synced" "${es:-no ExternalSecret gateway-tokens} (a missing tenant--$SLUG--TENANT_MSTEAMS_* blocks the whole Secret)"
  POD=$(axle_gateway_pod || true)
  if [ -n "$POD" ]; then
    ml=$(axle_kubectl -n "$AXLE_NS" logs "$POD" -c gateway --since=72h 2>/dev/null | grep -E '\[msteams\]' | tail -3 | sed -E 's/(appPassword|password|secret|token)[^ ]*/\1=<redacted>/Ig' || true)
    grep -q 'starting provider' <<<"$ml" && res PASS "cluster: plugin started" "$ml" || res FAIL "cluster: plugin started" "${ml:-no [msteams] log line in 72h (plugin not enabled/allowed, or config invalid: accounts.default wrapper exits 78)}"
  else res FAIL "cluster: plugin started" "no running gateway pod"; fi
else res SKIP "cluster" "--no-cluster"; fi

# ---- report and the Azure step ---------------------------------------------------------------------------------
{
  echo "# Teams bot path: \`$SLUG\` ($TS)"; echo
  echo "Run by \`axle/tools/migrate/teams-verify.sh $SLUG\` against \`$AXLE_NS\` (\`$HOST\`). PASS $PASSES, FAIL $FAILS, SKIP $SKIPS. Secret values were read into shell variables only."; echo
  echo "| check | result | detail |"; echo "|---|---|---|"; printf '%s\n' "${ROWS[@]}"; echo
  echo "## Azure step (operator, at cutover)"; echo
  echo "Azure portal -> the tenant's Azure Bot resource -> Configuration -> **Messaging endpoint**:"; echo
  echo '```'; echo "$ENDPOINT"; echo '```'; echo
  echo "Write down the current value first (rollback). Same Microsoft App ID / tenant: \`tenant--$SLUG--TENANT_MSTEAMS_*\`. Then post in a routed Teams channel; the reply must come from the Axle gateway (\`test-spoke.sh $SLUG\` audit stream). Proof from outside, before and after:"; echo
  echo '```'; printf '%s\n' "curl -s -o /dev/null -w '%{http_code}\\n' -X POST $ENDPOINT -H 'Content-Type: application/json' -d '{}'   # 401 = plugin reached"; echo '```'
} > "$REPORT"
chmod 600 "$REPORT"
if [ $FLEET_DOC = 1 ]; then cp "$REPORT" "$FLEET_DIR/docs/migration/teams-$SLUG-$TS.md"; log "copied to $FLEET_DIR/docs/migration/teams-$SLUG-$TS.md"; fi
step "PASS $PASSES, FAIL $FAILS, SKIP $SKIPS -> $REPORT"
echo
echo "Azure Bot messaging endpoint to set for $SLUG (operator; write down the current value first):"
echo "  $ENDPOINT"
echo "Proof (401 = plugin reached; 503 = LB backend unhealthy; 403 = channel off):"
printf '%s\n' "  curl -s -o /dev/null -w '%{http_code}\\n' -X POST $ENDPOINT -H 'Content-Type: application/json' -d '{}'"
[ $FAILS = 0 ]
