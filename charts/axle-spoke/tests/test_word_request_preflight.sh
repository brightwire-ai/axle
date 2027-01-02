#!/usr/bin/env bash
# Word request preflight stays off unless an administrator enables it.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT

render > "$out"
python3 - "$out" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "axle-policy")
pol = json.loads(cm["data"]["policy.json"])
assert "wordRequestPreflight" not in pol, pol
print("policy wordRequestPreflight default off")
PY

render --set policy.wordRequestPreflight.enabled=true \
  --set policy.wordRequestPreflight.channelAudienceGuard=true \
  --set 'policy.wordRequestPreflight.requiredSaveFields={workReference,reviewer}' \
  > "$out"
python3 - "$out" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "axle-policy")
pol = json.loads(cm["data"]["policy.json"])
pre = pol["wordRequestPreflight"]
assert pre["enabled"] is True, pre
assert pre["channelAudienceGuard"] is True, pre
assert pre["requiredSaveFields"] == ["workReference", "reviewer"], pre
print("policy wordRequestPreflight enabled")
PY
pass
