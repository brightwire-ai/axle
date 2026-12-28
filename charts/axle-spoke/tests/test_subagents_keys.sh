#!/usr/bin/env bash
# agents.defaults.subagents must only carry keys the pinned OpenClaw accepts: an unrecognized key
# exits the gateway with 78 (an earlier change shipped `cleanup`, and a later change made it opt-in).
# The model is the matrix coding alias on every profile. Empty still renders that alias.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
# OpenClaw 2026.9.5 agents.defaults.subagents properties (openclaw config schema).
known="delegationMode allowAgents maxConcurrent maxSpawnDepth maxChildrenPerAgent archiveAfterMinutes model thinking runTimeoutSeconds announceTimeoutMs requireAgentId"
for profile in lite standard regulated; do
  render --set tenant.hostname=example.test --set tenant.profile="$profile" > "$tmp/$profile.yaml"
  extract_base_config "$tmp/$profile.yaml" "$tmp/$profile.json"
  python3 - "$tmp/$profile.json" "$known" "$profile" <<'PY'
import json, sys
sub = json.load(open(sys.argv[1]))["agents"]["defaults"]["subagents"]
unknown = sorted(set(sub) - set(sys.argv[2].split()))
assert not unknown, f"{sys.argv[3]}: keys OpenClaw rejects: {unknown}"
assert sub.get("model") == "litellm/default", f"{sys.argv[3]}: subagents.model {sub.get('model')!r}"
PY
done
render --set tenant.hostname=example.test --set tenant.profile=standard \
  --set profiles.standard.runtime.subagentsModel=litellm/glm-5.3 > "$tmp/set.yaml"
extract_base_config "$tmp/set.yaml" "$tmp/set.json"
python3 -c 'import json,sys; m=json.load(open(sys.argv[1]))["agents"]["defaults"]["subagents"].get("model"); assert m=="litellm/glm-5.3", m' "$tmp/set.json" \
  || fail "subagentsModel override not rendered"
render --set tenant.hostname=example.test --set tenant.profile=standard \
  --set gateway.models.coding=litellm/glm-5.3 > "$tmp/coding.yaml"
extract_base_config "$tmp/coding.yaml" "$tmp/coding.json"
python3 -c 'import json,sys; m=json.load(open(sys.argv[1]))["agents"]["defaults"]["subagents"].get("model"); assert m=="litellm/glm-5.3", m' "$tmp/coding.json" \
  || fail "gateway.models.coding did not become subagents.model"
pass
