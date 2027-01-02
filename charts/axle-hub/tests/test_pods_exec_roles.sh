#!/usr/bin/env bash
# Inventory of rendered Roles and ClusterRoles that grant pods/exec.
# Default render grants none. Enabling channel auto-join adds exactly
# Role/mattermost-channel-autojoin. A new grant fails this list so review
# notices it.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

inventory() {
  python3 - "$1" "$2" <<'PY'
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if isinstance(d, dict)]
expected = [x for x in sys.argv[2].split(",") if x]

def grants_exec(rule):
    resources = rule.get("resources") or []
    verbs = rule.get("verbs") or []
    if not (("pods/exec" in resources) or ("*" in resources)):
        return False
    return ("create" in verbs) or ("*" in verbs)

found = []
for d in docs:
    kind = d.get("kind")
    if kind not in ("Role", "ClusterRole"):
        continue
    name = (d.get("metadata") or {}).get("name", "")
    ns = (d.get("metadata") or {}).get("namespace", "")
    for rule in d.get("rules") or []:
        if grants_exec(rule):
            found.append(f"{kind}/{ns}/{name}" if ns else f"{kind}/{name}")
            break

found = sorted(set(found))
want = sorted(expected)
assert found == want, (found, want)
print("pods/exec inventory:", ",".join(found) if found else "(none)")
PY
}

off="$tmp/off.yaml"
render > "$off"
inventory "$off" "" || fail "default render pods/exec inventory"

on="$tmp/on.yaml"
render \
  --set hubMattermost.channelAutoJoin.enabled=true \
  --set hubMattermost.channelAutoJoin.users[0]=hub-admin-assistant \
  --set 'hubMattermost.channelAutoJoin.network.apiServerCidrs[0]=172.16.0.0/28' \
  > "$on"
inventory "$on" "Role/hub/mattermost-channel-autojoin" \
  || fail "channel auto-join pods/exec inventory"

# A Role that is not on the known list must fail the inventory.
fake="$tmp/fake.yaml"
cat "$on" > "$fake"
cat >> "$fake" <<'YAML'
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: unexpected-exec
  namespace: hub
rules:
  - apiGroups: [""]
    resources: ["pods/exec"]
    verbs: ["create"]
YAML
if inventory "$fake" "Role/hub/mattermost-channel-autojoin" >/dev/null 2>&1; then
  fail "inventory accepted an extra pods/exec Role"
fi

pass
