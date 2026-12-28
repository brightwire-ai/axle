#!/usr/bin/env bash
# Card dispatch grants (#1709) trust the gateway plugin's in-process x-axle-agent stamp. Exec runs
# commands in the gateway container, which can reach the sidecar's loopback proxy without that stamp,
# so a profile with exec on must render AXLE_CONTROL_PROXY_DISPATCH_GRANTS=false (fail closed).
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
grants() { # <rendered file> -> the env value
  python3 - "$1" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
for c in (spec.get("initContainers") or []) + spec["containers"]:
    for e in c.get("env", []) or []:
        if e["name"] == "AXLE_CONTROL_PROXY_DISPATCH_GRANTS":
            print(e["value"]); sys.exit(0)
print("MISSING")
PY
}
profile=$("${HELM}" show values "${CHART_DIR}" | python3 -c 'import sys,yaml; print(yaml.safe_load(sys.stdin).get("profile") or "standard")')

render --set tenant.hostname=example.test > "$tmp/off.yaml"
assert_eq "$(grants "$tmp/off.yaml")" "true" "exec off keeps dispatch grants on"

render --set tenant.hostname=example.test \
  --set "profiles.${profile}.exec.enabled=true" --set "profiles.${profile}.exec.sandboxed=true" > "$tmp/on.yaml"
assert_eq "$(grants "$tmp/on.yaml")" "false" "exec on turns dispatch grants off"
# baseConfigOverrides is merged after the profile: it can turn exec on too.
render --set tenant.hostname=example.test --set 'gateway.baseConfigOverrides.tools.deny={gateway}' > "$tmp/ovdeny.yaml"
assert_eq "$(grants "$tmp/ovdeny.yaml")" "false" "an override deny list without exec turns grants off"
render --set tenant.hostname=example.test --set 'gateway.baseConfigOverrides.tools.exec.host=gateway' > "$tmp/ovexec.yaml"
assert_eq "$(grants "$tmp/ovexec.yaml")" "false" "an override tools.exec turns grants off"
render --set tenant.hostname=example.test --set 'gateway.baseConfigOverrides.tools.deny={exec,gateway}' > "$tmp/ovkeep.yaml"
assert_eq "$(grants "$tmp/ovkeep.yaml")" "true" "an override deny list that keeps exec leaves grants on"
pass
