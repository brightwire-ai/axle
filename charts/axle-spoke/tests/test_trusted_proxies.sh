#!/usr/bin/env bash
# gateway.trustedProxies: the GKE Gateway front-end ranges are trusted for client attribution by default
# (otherwise OpenClaw rejects Gateway-authenticated HTTP routes reached through the edge with
# proxy_attribution_required); an empty list omits the key so OpenClaw's loopback default applies; an
# override replaces the list (the chart never widens it to 0.0.0.0/0 on its own).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

render > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "default: edge ranges trusted"
import json, sys
c = json.load(open(sys.argv[1]))
assert c["gateway"]["trustedProxies"] == ["130.211.0.0/22", "35.191.0.0/16"], c["gateway"]
PY

render --set 'gateway.trustedProxies=null' > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "empty list: key omitted"
import json, sys
c = json.load(open(sys.argv[1]))
assert "trustedProxies" not in c["gateway"], c["gateway"]
PY

render --set 'gateway.trustedProxies[0]=10.0.0.0/8' > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "override replaces the list"
import json, sys
c = json.load(open(sys.argv[1]))
assert c["gateway"]["trustedProxies"] == ["10.0.0.0/8"], c["gateway"]
PY

! render --set 'gateway.trustedProxies[0]=not-a-cidr' >/dev/null 2>&1 || fail "schema must reject non-CIDR entries"
pass
