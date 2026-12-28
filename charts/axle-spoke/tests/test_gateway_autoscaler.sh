#!/usr/bin/env bash
# The agent gateway must not be evicted by an Azure cluster-autoscaler scale-down
# in the middle of a turn. GKE Autopilot raises CPU to at least 500m when
# safe-to-evict is "false", so the annotation is azure only. gateway.podAnnotations
# overrides it.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

parse_gw_yaml() {
  python3 - "$1" "${2:-}" <<'PY'
import sys, yaml

class StrictSafeLoader(yaml.SafeLoader):
    pass

def _construct_mapping_no_dupes(loader, node, deep=False):
    loader.flatten_mapping(node)
    mapping = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in mapping:
            raise ValueError(f"duplicate YAML key: {key!r}")
        mapping[key] = loader.construct_object(value_node, deep=deep)
    return mapping

StrictSafeLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG,
    _construct_mapping_no_dupes,
)

with open(sys.argv[1], encoding="utf-8") as fh:
    docs = list(yaml.load_all(fh, Loader=StrictSafeLoader))

if not sys.argv[2]:
    sys.exit(0)

gws = [
    d for d in docs
    if d and d.get("kind") == "Deployment" and d["metadata"]["name"] == "gateway"
]
ann = gws[0]["spec"]["template"]["metadata"].get("annotations") or {}
print(ann.get(sys.argv[2], ""))
PY
}

assert_no_duplicate_keys() { parse_gw_yaml "$1" ""; }
gw_ann() { parse_gw_yaml "$1" "${2:-cluster-autoscaler.kubernetes.io/safe-to-evict}"; }

render --set tenant.hostname=example.test > "$tmp/gcp.yaml"
assert_no_duplicate_keys "$tmp/gcp.yaml"
assert_eq "$(gw_ann "$tmp/gcp.yaml")" "" "gcp gateway has no safe-to-evict annotation"

# cloud.provider wins over the secrets.provider alias, same as the identity chart.
render --set tenant.hostname=example.test --set secrets.provider=azure --set cloud.provider=gcp \
  --set tenant.gsaEmail=acme@example-project.iam.gserviceaccount.com > "$tmp/gcp-alias.yaml"
assert_no_duplicate_keys "$tmp/gcp-alias.yaml"
assert_eq "$(gw_ann "$tmp/gcp-alias.yaml")" "" "cloud.provider=gcp does not set safe-to-evict"

az=(
  --set cloud.provider=azure
  --set secrets.azure.vaultUrl=https://kv-ax1-t-0123abcd.vault.azure.net
  --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000
  --set secrets.azure.clientId=11111111-1111-1111-1111-111111111111
  --set tenant.azure.clientId=22222222-2222-2222-2222-222222222222
)
render --set tenant.hostname=example.test "${az[@]}" > "$tmp/azure.yaml"
assert_no_duplicate_keys "$tmp/azure.yaml"
assert_eq "$(gw_ann "$tmp/azure.yaml")" "false" "azure gateway is not safe to evict"

cat > "$tmp/extra.yaml" <<'YAML'
gateway:
  podAnnotations:
    example.com/extra: "1"
YAML
render --set tenant.hostname=example.test "${az[@]}" -f "$tmp/extra.yaml" > "$tmp/azure-extra.yaml"
assert_no_duplicate_keys "$tmp/azure-extra.yaml"
assert_eq "$(gw_ann "$tmp/azure-extra.yaml")" "false" "unrelated podAnnotations keep the azure safe-to-evict default"
assert_eq "$(gw_ann "$tmp/azure-extra.yaml" "example.com/extra")" "1" "unrelated podAnnotations are rendered on azure"

cat > "$tmp/override.yaml" <<'YAML'
gateway:
  podAnnotations:
    cluster-autoscaler.kubernetes.io/safe-to-evict: "true"
    example.com/extra: "2"
YAML
render --set tenant.hostname=example.test "${az[@]}" -f "$tmp/override.yaml" > "$tmp/overridden.yaml"
assert_no_duplicate_keys "$tmp/overridden.yaml"
assert_eq "$(gw_ann "$tmp/overridden.yaml")" "true" "podAnnotations override the azure annotation without duplicate keys"
assert_eq "$(gw_ann "$tmp/overridden.yaml" "example.com/extra")" "2" "override keeps sibling podAnnotations"
assert_eq "$(grep -c 'cluster-autoscaler.kubernetes.io/safe-to-evict:' "$tmp/overridden.yaml")" "1" \
  "safe-to-evict key is emitted exactly once when overridden"

pass
