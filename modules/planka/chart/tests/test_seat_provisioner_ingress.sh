#!/usr/bin/env bash
# Runtime specialist seat identities (runtime-specialists D13): Planka admits the hub Control API's seat
# provisioner only when the fleet names its pod labels; by default the ingress is unchanged.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
render > "$out"
python3 - "$out" <<'PY' || fail "default ingress unchanged"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
np = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-planka-ingress"][0]
peers = [p for rule in np["spec"]["ingress"] for p in rule["from"]]
assert not any((p.get("podSelector") or {}).get("matchLabels", {}).get("app.kubernetes.io/name") == "control-api" for p in peers)
PY
render --set-json 'seatProvisioner.ingressFrom.podLabels={"app.kubernetes.io/name":"control-api"}' > "$out"
python3 - "$out" <<'PY' || fail "seat provisioner ingress"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
np = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-planka-ingress"][0]
rules = [r for r in np["spec"]["ingress"] if any((p.get("podSelector") or {}).get("matchLabels", {}).get("app.kubernetes.io/name") == "control-api" for p in r["from"])]
assert len(rules) == 1, rules
r = rules[0]
assert all("namespaceSelector" in p for p in r["from"]), "pods in the platform namespace only"
assert [p["port"] for p in r["ports"]] == [1337], r["ports"]
PY
pass
