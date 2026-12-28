#!/usr/bin/env bash
# gateway.hooks: OpenClaw core inbound webhooks on the gateway port are off by default; enabling them
# renders hooks.enabled/token/path/mappings into the base config, syncs the tenant hooks token into
# gateway-tokens and the gateway env, and admits the hub receiver through a separate, additive
# NetworkPolicy (the edge rule is unchanged). Consumer: the standard spoke email channel
# (docs/prd/spoke-email-channel.md).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

render > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "default: hooks off"
import json, sys
c = json.load(open(sys.argv[1]))
assert c["hooks"] == {"enabled": False}, c["hooks"]
PY
assert_not_grep 'GATEWAY_HOOKS_TOKEN' "$out" "no hooks token by default"
assert_not_grep 'name: gateway-ingress-from-hooks' "$out" "no hooks ingress policy by default"

render --set gateway.hooks.enabled=true > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "enabled: hooks rendered"
import json, sys
c = json.load(open(sys.argv[1]))
h = c["hooks"]
assert h["enabled"] is True and h["token"] == "${GATEWAY_HOOKS_TOKEN}" and h["path"] == "/hooks", h
assert h["allowedAgentIds"] == ["main"], h
# OpenClaw refuses the config without the bare `hook:` prefix when hooks.defaultSessionKey is unset.
assert h["allowedSessionKeyPrefixes"] == ["hook:", "hook:email:"], h
assert "defaultSessionKey" not in h, h
[m] = h["mappings"]
assert m["id"] == "email" and m["match"] == {"path": "email"} and m["action"] == "agent", m
assert m["agentId"] == "main" and m["deliver"] is False and m["wakeMode"] == "now", m
assert m["sessionKey"] == "hook:email:{{id}}" and m["timeoutSeconds"] == 600, m
assert "email-triage" in m["messageTemplate"] and "{{text}}" in m["messageTemplate"], m["messageTemplate"][:80]
# The gateway auth and the rest of the config did not move.
assert c["gateway"]["auth"] == {"mode": "token", "token": "${GATEWAY_AUTH_TOKEN}"}
PY
assert_grep 'secretKey: GATEWAY_HOOKS_TOKEN' "$out" "hooks token synced into gateway-tokens"
assert_grep 'key: "?tenant--example--GATEWAY_HOOKS_TOKEN"?' "$out" "hooks token remoteRef is tenant-prefixed"
python3 - "$out" <<'PY' || fail "hooks ingress policy shape"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
nps = {d["metadata"]["name"]: d["spec"] for d in docs if d["kind"] == "NetworkPolicy"}
p = nps["gateway-ingress-from-hooks"]
assert p["policyTypes"] == ["Ingress"]
[rule] = p["ingress"]
[peer] = rule["from"]
assert peer["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"] == "platform", peer
assert peer["podSelector"]["matchLabels"] == {"app.kubernetes.io/name": "mail-inbound"}, peer
assert rule["ports"] == [{"port": 3737, "protocol": "TCP"}], rule["ports"]
edge = nps["gateway-ingress-from-edge"]
assert len(edge["ingress"]) == 1, "edge rule unchanged"
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway"][0]
gw = [c for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == "gateway"][0]
names = [e["name"] for e in gw["env"]]
assert "GATEWAY_HOOKS_TOKEN" in names, names
PY
# Unknown keys are rejected by the schema.
! render --set gateway.hooks.bogus=1 >/dev/null 2>&1 || fail "schema must reject unknown hooks keys"
pass
