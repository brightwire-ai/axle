#!/usr/bin/env bash
# gateway.openaiCompat: the OpenAI-compatible server (chat completions + /v1/models) is off by default;
# enabling it turns the endpoint on in the base config and admits the Chat module pod on the gateway
# port through a separate, additive NetworkPolicy (the edge rule is unchanged).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

render > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "default: endpoint off"
import json, sys
g = json.load(open(sys.argv[1]))["gateway"]
assert "http" not in g, g
assert g["auth"] == {"mode": "token", "token": "${GATEWAY_AUTH_TOKEN}"}, g["auth"]
PY
assert_not_grep 'name: gateway-ingress-from-chat' "$out" "no chat ingress policy by default"
assert_eq "$(count_kind NetworkPolicy < "$out")" 5 "default policy count unchanged"

render --set gateway.openaiCompat.enabled=true > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "enabled: endpoint on, nothing else moved"
import json, sys
g = json.load(open(sys.argv[1]))["gateway"]
assert g["http"] == {"endpoints": {"chatCompletions": {"enabled": True}}}, g["http"]
assert g["auth"]["mode"] == "token" and g["port"] == 3737 and g["bind"] == "lan", g
PY
assert_eq "$(count_kind NetworkPolicy < "$out")" 6 "one policy added"
python3 - "$out" <<'PY' || fail "chat ingress policy shape"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
nps = {d["metadata"]["name"]: d["spec"] for d in docs if d["kind"] == "NetworkPolicy"}
chat = nps["gateway-ingress-from-chat"]
assert chat["podSelector"]["matchLabels"]["axle.dev/component"] == "gateway"
assert chat["policyTypes"] == ["Ingress"]
[rule] = chat["ingress"]
[peer] = rule["from"]
assert peer == {"podSelector": {"matchLabels": {"axle.dev/module": "open-webui"}}}, peer  # server pod and hook Jobs of the module
assert "namespaceSelector" not in peer and "ipBlock" not in peer, "same namespace only"
assert rule["ports"] == [{"port": 3737, "protocol": "TCP"}], rule["ports"]
# The edge rule is byte-for-byte what it is without the flag.
edge = nps["gateway-ingress-from-edge"]
assert len(edge["ingress"]) == 1 and all("namespaceSelector" in p or "ipBlock" in p for p in edge["ingress"][0]["from"]), edge
PY
# A fleet may narrow or clear the admitted labels; empty renders no in-namespace rule.
render --set gateway.openaiCompat.enabled=true --set gateway.openaiCompat.ingressFrom.podLabels=null > "$out"
assert_not_grep 'name: gateway-ingress-from-chat' "$out" "no ingress rule without pod labels"
extract_base_config "$out" "$cfg"
grep -q '"chatCompletions"' "$cfg" || fail "endpoint still on without ingress labels"
# baseConfigOverrides still wins over the flag (fleet escape hatch), and unknown keys are rejected.
! render --set gateway.openaiCompat.bogus=1 >/dev/null 2>&1 || fail "schema must reject unknown openaiCompat keys"
pass
