#!/usr/bin/env bash
# Opt-in RFC 8628 OAuth 2.0 Device Authorization Grant on hubRealm.clients[] (`deviceFlow: true`):
#   1. Off by default: existing renders and default clients stay unchanged (no deviceFlow key in realms.json).
#   2. Opt-in `deviceFlow: true` renders cleanly in realms.json without creating a Secret for a public client.
#   3. Schema rejects non-boolean `deviceFlow` values.
#   4. Executing `ensure_client` from bootstrap.sh against a stub Keycloak API sets
#      `attributes["oauth2.device.authorization.grant.enabled"] = "true"` only when `deviceFlow: true`,
#      omits it when omitted or `false`, and drops it on update when toggled back off.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

# 1. Default render: no client carries deviceFlow in realms.json.
render --set keycloak.hostname=auth.example.test > "$tmp/default.yaml"
python3 - "$tmp/default.yaml" "$tmp" <<'PY' || fail "default render deviceFlow check"
import json, sys, yaml
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}))
open(f"{sys.argv[2]}/bootstrap.sh", "w").write(cm["data"]["bootstrap.sh"])
realms = json.loads(cm["data"]["realms.json"])
for c in realms["hubRealm"]["clients"]:
    assert "deviceFlow" not in c, f"default client should not set deviceFlow: {c}"
assert "oauth2.device.authorization.grant.enabled" not in cm["data"]["realms.json"]
print("default realms.json unchanged ok")
PY

# 2. Opt-in deviceFlow: true on a public PKCE CLI client alongside an unchanged client.
cat > "$tmp/device-values.yaml" <<'YAML'
keycloak:
  hostname: auth.example.test
  realmBootstrap:
    hubRealm:
      clients:
        - clientId: argocd
          secretName: keycloak-client-argocd
          redirectUris: []
          webOrigins: []
        - clientId: axle-cli
          publicClient: true
          pkceMethod: S256
          deviceFlow: true
          audiences: [mcp-axle]
          redirectUris: [http://127.0.0.1]
        - clientId: codex
          publicClient: true
          pkceMethod: S256
          deviceFlow: false
          audiences: [mcp-axle]
          redirectUris: [http://127.0.0.1]
YAML
render -f "$tmp/device-values.yaml" > "$tmp/device.yaml"
python3 - "$tmp/device.yaml" <<'PY' || fail "deviceFlow realms.json contract"
import json, sys, yaml
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}))
clients = {c["clientId"]: c for c in json.loads(cm["data"]["realms.json"])["hubRealm"]["clients"]}
assert "deviceFlow" not in clients["argocd"], clients["argocd"]
assert clients["axle-cli"]["deviceFlow"] is True, clients["axle-cli"]
assert clients["axle-cli"]["publicClient"] is True
assert clients["axle-cli"]["pkceMethod"] == "S256"
assert clients["codex"]["deviceFlow"] is False, clients["codex"]
print("deviceFlow realms.json opt-in ok")
PY
assert_not_grep 'name: keycloak-client-axle-cli' "$tmp/device.yaml" "public deviceFlow client must not render a Secret"

# 3. Schema rejects non-boolean deviceFlow.
cat > "$tmp/bad-device.yaml" <<'YAML'
keycloak:
  hostname: auth.example.test
  realmBootstrap:
    hubRealm:
      clients:
        - clientId: axle-cli
          publicClient: true
          deviceFlow: "true"
YAML
if render -f "$tmp/bad-device.yaml" >/dev/null 2>"$tmp/bad.err"; then
  fail "string deviceFlow must fail schema validation"
fi
grep -qiE 'deviceFlow|boolean|type' "$tmp/bad.err" || fail "expected schema error for deviceFlow, got: $(cat "$tmp/bad.err")"

# 4. Execute ensure_client from bootstrap.sh against a stub Keycloak API.
bash -n "$tmp/bootstrap.sh" || fail "bootstrap.sh syntax error"
sed -n '/^ensure_client() {$/,/^}$/p' "$tmp/bootstrap.sh" > "$tmp/fns.sh"
grep -q '^ensure_client() {$' "$tmp/fns.sh" || fail "ensure_client missing from bootstrap.sh"

(
  WORK="$tmp/api"; mkdir -p "$WORK" "$tmp/state"
  export TARGET_NAMESPACE=platform
  export KC_PUBLIC_URL=https://auth.example.test
  # shellcheck disable=SC2329
  log() { :; }
  # shellcheck disable=SC2329
  fail() { echo "stub fail: $*" >&2; exit 1; }
  # shellcheck disable=SC2329
  login() { :; }
  # shellcheck disable=SC2329
  expect() { [[ "$1" =~ ^($2)$ ]] || fail "$3: HTTP $1"; }
  # shellcheck disable=SC2329
  kubectl() { echo '{}'; }
  # shellcheck disable=SC2329
  api() {
    local m=$1 p=$2 body=${3:-}
    case "$m $p" in
      "GET /realms/hub/clients?clientId="*)
        if [ -f "$tmp/state/client" ]; then cat "$tmp/state/client" > "$WORK/out"; else echo '[]' > "$WORK/out"; fi
        echo 200 ;;
      "POST /realms/hub/clients")
        printf '%s' "$body" > "$tmp/last-client.json"
        printf '[{"id":"cid-1","clientId":"%s"}]' "$(jq -r .clientId <<<"$body")" > "$tmp/state/client"
        echo 201 ;;
      "PUT /realms/hub/clients/"*"/default-client-scopes/"*) echo 204 ;;
      "PUT /realms/hub/clients/"*)
        printf '%s' "$body" > "$tmp/last-client.json"
        echo 204 ;;
      *) echo "unexpected $m $p" >&2; echo 500 ;;
    esac
  }
  # shellcheck disable=SC1091
  source "$tmp/fns.sh"

  # Case A: public client with deviceFlow: true
  ensure_client hub '{"clientId":"axle-cli","publicClient":true,"pkceMethod":"S256","deviceFlow":true,"audiences":["mcp-axle"],"redirectUris":["http://127.0.0.1"]}' scope-groups
  cp "$tmp/last-client.json" "$tmp/case-on.json"

  # Case B: existing client updated with deviceFlow: false -> attribute dropped
  ensure_client hub '{"clientId":"axle-cli","publicClient":true,"pkceMethod":"S256","deviceFlow":false,"audiences":["mcp-axle"],"redirectUris":["http://127.0.0.1"]}' scope-groups
  cp "$tmp/last-client.json" "$tmp/case-off-update.json"

  # Case C: new client omitting deviceFlow -> attribute absent
  rm -f "$tmp/state/client"
  ensure_client hub '{"clientId":"codex","publicClient":true,"pkceMethod":"S256","audiences":["mcp-axle"],"redirectUris":["http://127.0.0.1"]}' scope-groups
  cp "$tmp/last-client.json" "$tmp/case-omitted.json"
) || fail "ensure_client deviceFlow stub run failed"

python3 - "$tmp/case-on.json" "$tmp/case-off-update.json" "$tmp/case-omitted.json" <<'PY' || fail "ensure_client deviceFlow assertions failed"
import json, sys

on = json.load(open(sys.argv[1]))
assert on["attributes"]["oauth2.device.authorization.grant.enabled"] == "true", on["attributes"]
assert on["attributes"]["pkce.code.challenge.method"] == "S256", on["attributes"]
assert on["attributes"]["post.logout.redirect.uris"] == "+", on["attributes"]
assert on["publicClient"] is True

off_upd = json.load(open(sys.argv[2]))
assert "oauth2.device.authorization.grant.enabled" not in off_upd["attributes"], off_upd["attributes"]
assert off_upd["attributes"]["pkce.code.challenge.method"] == "S256", off_upd["attributes"]

omitted = json.load(open(sys.argv[3]))
assert "oauth2.device.authorization.grant.enabled" not in omitted["attributes"], omitted["attributes"]
assert omitted["attributes"]["pkce.code.challenge.method"] == "S256", omitted["attributes"]

print("ensure_client oauth2.device.authorization.grant.enabled on/off/omitted ok")
PY

pass
