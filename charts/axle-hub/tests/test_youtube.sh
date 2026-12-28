#!/usr/bin/env bash
# mcp-youtube is wired like the other governed servers and stays off until a fleet
# grant. The manifest has no credential keys, so enabling it must not create a
# SecretStore or a tenant secret.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT
cmp "$CHART_DIR/files/mcp/youtube/tools.yaml" "$CHART_DIR/../../services/mcp/youtube/tools.yaml"

render > "$out"
assert_not_grep 'mcp-youtube|youtube_transcript' "$out" 'default render does not deploy or grant youtube'

IMG=registry.example.com/axle/mcp-youtube@sha256:0000000000000000000000000000000000000000000000000000000000000000
render --set mcp.servers.youtube.enabled=true --set mcp.servers.youtube.image="$IMG" > "$out"
assert_eq "$(count_kind SecretStore < "$out")" 0 'no SecretStore: captions use no tenant key'
assert_not_grep 'key: "int--youtube--' "$out" 'no credential ExternalSecret'
assert_not_grep 'iam.gke.io/gcp-service-account' "$out" 'no workload identity email without a GSA'
assert_grep 'name: mcp-youtube' "$out" 'deployment and service'
assert_grep 'name: axle-ingress-mcp-youtube' "$out" 'ingress from the governed gateway only'
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
deployment = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-youtube")
creds = next(v for v in deployment["spec"]["template"]["spec"]["volumes"] if v["name"] == "tenant-creds")
assert creds == {"name": "tenant-creds", "emptyDir": {}}, creds
policy = next(d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "axle-ingress-mcp-youtube")
assert policy["spec"]["policyTypes"] == ["Ingress"], policy["spec"]["policyTypes"]
PY

render --set governedGateway.enabled=true \
  --set mcp.servers.youtube.enabled=true --set mcp.servers.youtube.image="$IMG" \
  --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image="$IMG" \
  --set 'governedGateway.tenants.example.servers[0]=youtube' \
  --set 'governedGateway.tenants.other.servers[0]=planka' > "$out"
python3 - "$out" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "governed-gateway-policy")
policy = json.loads(cm["data"]["policy.json"])
youtube = policy["servers"]["youtube"]
assert youtube["tools"] == {"youtube_transcript": "read"}, youtube["tools"]
assert youtube["upstream"] == "http://mcp-youtube.platform.svc.cluster.local:8080", youtube["upstream"]
assert "effects" not in youtube
assert policy["tenants"]["example"]["servers"] == ["youtube"]
assert "youtube" not in policy["tenants"]["other"]["servers"]
PY
pass
