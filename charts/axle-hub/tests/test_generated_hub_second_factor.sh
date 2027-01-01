#!/usr/bin/env bash
# Generated fleets and the hub second factor (opt-in): a fleet generated from the sample inputs renders
# no postBrokerLogin and hubRealm.mfaRequired false, as before; admin.hubSecondFactor mfa or otp renders
# that postBrokerLogin on the hub identity provider only. Needs helm, python3 and jq.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
ROOT="$(cd "$CHART_DIR/../.." && pwd)"
FIX="$ROOT/tests/fixtures"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

gen() { # <name> [second factor]
  local answers="$FIX/fleet-install.example.yaml"
  if [ -n "${2:-}" ]; then
    answers="$work/answers-$1.yaml"
    python3 - "$FIX/fleet-install.example.yaml" "$answers" "$2" <<'PY'
import sys, yaml
a = yaml.safe_load(open(sys.argv[1]))
a["admin"]["hubSecondFactor"] = sys.argv[3]
yaml.safe_dump(a, open(sys.argv[2], "w"), sort_keys=False)
PY
  fi
  python3 "$ROOT/tools/fleet/new-fleet.py" "$work/fleet-$1" --inputs "$FIX/fleet-inputs.example.json" \
    --answers "$answers" --release v0.0.0-example --pins "$FIX/fleet-pins.example.yaml" --new-spokes >/dev/null \
    || fail "generator ($1)"
}

realms() { # <values file> <out>
  "$HELM" template hub "$CHART_DIR" -f "$1" > "$work/render.yaml" || fail "helm template $1"
  python3 - "$work/render.yaml" "$2" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {}):
        open(sys.argv[2], "w").write(d["data"]["realms.json"])
PY
}

idp_pbl() { jq -r '.hubRealm.identityProviders[0].postBrokerLogin // "none"' "$1"; }

gen default
realms "$work/fleet-default/hub/values.yaml" "$work/default.json"
assert_eq "$(idp_pbl "$work/default.json")" none "default generated fleet: no postBrokerLogin (unchanged)"
assert_eq "$(jq -r '.hubRealm.mfaRequired' "$work/default.json")" false "default generated fleet: hubRealm.mfaRequired unchanged"
assert_eq "$(jq -c '.hubRealm.browserLogin' "$work/default.json")" '{"identityProvider":"microsoft","mode":"sso-only"}' "generated hub stays sso-only"

gen mfa mfa
realms "$work/fleet-mfa/hub/values.yaml" "$work/mfa.json"
assert_eq "$(idp_pbl "$work/mfa.json")" mfa "admin.hubSecondFactor mfa"
assert_eq "$(jq -r '.tenantRealms[0].identityProviders[0].postBrokerLogin // "none"' "$work/mfa.json")" none "tenant realms get no postBrokerLogin"

gen otp otp
realms "$work/fleet-otp/hub/values.yaml" "$work/otp.json"
assert_eq "$(idp_pbl "$work/otp.json")" otp "admin.hubSecondFactor otp"

gen none none
realms "$work/fleet-none/hub/values.yaml" "$work/none.json"
assert_eq "$(idp_pbl "$work/none.json")" none "admin.hubSecondFactor none"

pass
