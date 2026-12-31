#!/usr/bin/env bash
# Spoke lifecycle decisions stay off unless the chart flag is set.
# shellcheck source=charts/axle-hub/tests/lib.sh
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT

DIGEST=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
CA_BASE=(
  --set controlApi.enabled=true
  --set "controlApi.image=registry.example.com/axle/control-api@$DIGEST"
  --set controlApi.db.host=10.0.0.1
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set keycloak.hostname=auth.example.test
)

render "${CA_BASE[@]}" > "$out"
python3 - "$out" <<'PY' || fail "spokeLifecycleDecisions default off"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert "SPOKE_LIFECYCLE_DECISIONS_ENABLED" not in ca_env, ca_env
print("spokeLifecycleDecisions default off ok")
PY

render "${CA_BASE[@]}" --set spokeLifecycleDecisions.enabled=true > "$out"
python3 - "$out" <<'PY' || fail "spokeLifecycleDecisions enabled"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert ca_env["SPOKE_LIFECYCLE_DECISIONS_ENABLED"]["value"] == "true", ca_env
print("spokeLifecycleDecisions enabled ok")
PY

pass
