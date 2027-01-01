#!/usr/bin/env bash
# Hub render service (fleet-rendering PRD phase 1, templates/render): off by default; on, one Deployment in its
# own namespace with render-api and the digest-pinned Gotenberg on loopback, the Control API's public JWT key as a
# ConfigMap, default-deny with no egress allow at all, ingress from the Control API only, and the Control API /
# mcp-axle wiring. Refuses to render without the Control API's tenant JWT key or inside the platform namespace.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
err=$(mktemp)
render > "$out"
assert_not_grep 'axle.dev/component: render' "$out" "nothing rendered when render.enabled=false"
assert_not_grep 'name: RENDER_URL' "$out" "no RENDER_URL when render.enabled=false"

PEM='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAexampleexampleexampleexampleexampleexamplee=
-----END PUBLIC KEY-----'
base=(
  --set controlApi.enabled=true
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.db.host=10.0.0.5
  --set controlApi.tenantJwt.enabled=true
  --set mcpAxle.enabled=true
  --set render.enabled=true
  --set render.image=registry.example.com/axle/render@sha256:2222222222222222222222222222222222222222222222222222222222222222
)
render "${base[@]}" --set-string "render.jwtPublicKey=${PEM}" > "$out"

assert_eq "$(grep -c '^  namespace: render$' "$out")" 6 "SA, ConfigMap, Deployment, Service and two NetworkPolicies in the render namespace"
assert_grep 'image: "registry.example.com/axle/render@sha256:2{64}"' "$out" "render-api image pinned by digest"
assert_grep 'image: "docker.io/gotenberg/gotenberg@sha256:3fb9057a3d7ffb54cfdaa61ae8f8e822fe70feabdb5ae8d85b5df7e463a4dddb"' "$out" "upstream Gotenberg 9 pinned by digest"
# Guard against silent mirror drift (e.g. Dependabot bumping the Dockerfile alone):
# services/render-gotenberg/Dockerfile must pin the exact same digest as charts/axle-hub/values.yaml.
REPO_ROOT="$(cd "${CHART_DIR}/../.." && pwd)"
python3 - "${REPO_ROOT}/services/render-gotenberg/Dockerfile" "${CHART_DIR}/values.yaml" <<'PY' || fail "services/render-gotenberg/Dockerfile digest must match charts/axle-hub/values.yaml render.gotenberg.image"
import re, sys, yaml
dockerfile_path, values_path = sys.argv[1], sys.argv[2]
with open(dockerfile_path, encoding="utf-8") as f:
    from_lines = [line.strip() for line in f if re.match(r"^\s*FROM\s+", line, re.IGNORECASE)]
if len(from_lines) != 1:
    sys.exit(f"expected exactly 1 FROM line in {dockerfile_path}, got {len(from_lines)}: {from_lines}")
m = re.match(r"^FROM\s+(docker\.io/gotenberg/gotenberg@sha256:[0-9a-f]{64})$", from_lines[0])
if not m:
    sys.exit(f"unexpected FROM line in {dockerfile_path}: {from_lines[0]}")
dockerfile_image = m.group(1)
with open(values_path, encoding="utf-8") as f:
    chart_image = yaml.safe_load(f)["render"]["gotenberg"]["image"]
if dockerfile_image != chart_image:
    sys.exit(f"digest drift: Dockerfile has {dockerfile_image}, values.yaml has {chart_image}")
PY
for flag in '--api-bind-ip=127.0.0.1' '--api-disable=download-from,webhook' '--chromium-disable-javascript=true' '--outbound-deny=all' '--log-std-format=json'; do
  assert_grep "- ${flag}" "$out" "gotenberg ${flag}"
done
assert_not_grep '--log-format=json' "$out" "removed Gotenberg 8 --log-format is not passed"
assert_not_grep 'prometheus-disable-collect' "$out" "removed Gotenberg 8 Prometheus flag is not passed"
assert_not_grep 'chromium-allow-list' "$out" "deprecated Chromium allow list is not passed"
assert_not_grep 'chromium-deny-list' "$out" "deprecated Chromium deny list is not passed"
assert_not_grep 'api-disable-download-from' "$out" "deprecated download-from disable flag is not passed"
assert_not_grep 'webhook-disable' "$out" "deprecated webhook disable flag is not passed"
assert_not_grep 'chromium-shared-browser-context' "$out" "fresh browser context per conversion (Gotenberg default)"
assert_grep 'runAsUser: 1001' "$out" "gotenberg runs as its image user"
assert_eq "$(grep -c 'readOnlyRootFilesystem: true' "$out" | tr -d ' ')" "$(grep -c 'readOnlyRootFilesystem' "$out" | tr -d ' ')" "every container read-only root"
assert_grep 'MCowBQYDK2VwAyEAexample' "$out" "public key in the ConfigMap"
assert_grep 'name: RENDER_JWT_PUBLIC_KEYS_FILE' "$out" "render-api reads the key file"
assert_grep 'value: http://127.0.0.1:3000' "$out" "render-api talks to Gotenberg on loopback"
assert_grep 'medium: Memory' "$out" "memory-backed /dev/shm"
assert_grep 'automountServiceAccountToken: false' "$out" "no Kubernetes API token"

# NetworkPolicies: default deny both ways, the only ingress is control-api, and nothing in the render namespace
# allows egress.
assert_grep 'name: axle-render-default-deny' "$out" "render default deny"
assert_grep 'name: axle-render-ingress-control-api' "$out" "render ingress from control-api"
policies=$(python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "NetworkPolicy" and d["metadata"]["namespace"] == "render"]
deny = [d for d in docs if d["spec"]["podSelector"] == {} and set(d["spec"]["policyTypes"]) == {"Ingress", "Egress"} and not d["spec"].get("ingress") and not d["spec"].get("egress")]
egress = [d["metadata"]["name"] for d in docs if d["spec"].get("egress")]
froms = [f for d in docs for rule in d["spec"].get("ingress", []) for f in rule.get("from", [])]
ok_from = all(f.get("podSelector", {}).get("matchLabels") == {"app.kubernetes.io/name": "control-api"} and f.get("namespaceSelector", {}).get("matchLabels") == {"kubernetes.io/metadata.name": "platform"} for f in froms)
print(f"deny={len(deny)} egress={len(egress)} from={len(froms)} ok={ok_from}")
PY
)
assert_eq "$policies" "deny=1 egress=0 from=1 ok=True" "render namespace: one default deny, no egress rule, ingress from platform/control-api only"
assert_grep 'name: axle-egress-control-api-render' "$out" "control-api egress to render-api"
assert_grep 'value: "http://render.render.svc.cluster.local:8080"' "$out" "control-api RENDER_URL"
assert_eq "$(grep -A1 'name: DIAG_PLATFORM_NAMESPACES' "$out" | tail -1 | tr -d ' ')" 'value:"platform,argocd,runners,render"' "hub diagnostics read the render namespace"
assert_eq "$(grep -A1 'name: MCP_AXLE_RENDER_ENABLED' "$out" | tail -1 | tr -d ' ')" 'value:"true"' "mcp-axle advertises the render tools when render.enabled"

# Phase 2 tenant admission (plan unit P2-1, findings C6/C7): render.tenants allowlist and render.dailyCap reach
# the Control API whenever the render client is on; the defaults keep every tenant token 403 and cap at 100/day.
assert_grep 'name: RENDER_TENANTS' "$out" "RENDER_TENANTS env"
assert_eq "$(grep -A1 'name: RENDER_TENANTS' "$out" | tail -1 | tr -d ' ')" 'value:""' "default allowlist is empty (tenant tokens stay 403)"
assert_eq "$(grep -A1 'name: RENDER_DAILY_CAP' "$out" | tail -1 | tr -d ' ')" 'value:"100"' "default daily cap"
render "${base[@]}" --set-string "render.jwtPublicKey=${PEM}" --set 'render.tenants[0]=acme' --set 'render.tenants[1]=globex' --set render.dailyCap=25 > "$out"
assert_eq "$(grep -A1 'name: RENDER_TENANTS' "$out" | tail -1 | tr -d ' ')" 'value:"acme,globex"' "allowlisted slugs reach the Control API"
assert_eq "$(grep -A1 'name: RENDER_DAILY_CAP' "$out" | tail -1 | tr -d ' ')" 'value:"25"' "daily cap reaches the Control API"
if render "${base[@]}" --set-string "render.jwtPublicKey=${PEM}" --set 'render.tenants[0]=hub' > "$out" 2> "$err"; then fail "the hub slug is not a tenant and must fail the schema"; fi
if render "${base[@]}" --set-string "render.jwtPublicKey=${PEM}" --set 'render.tenants[0]=Not-A-Slug' > "$out" 2> "$err"; then fail "a malformed slug on the allowlist must fail the schema"; fi
if render "${base[@]}" --set-string "render.jwtPublicKey=${PEM}" --set render.dailyCap=-1 > "$out" 2> "$err"; then fail "a negative daily cap must fail the schema"; fi

# Mermaid-only and HPA variants.
render "${base[@]}" --set-string "render.jwtPublicKey=${PEM}" --set render.gotenberg.enabled=false --set render.autoscaling.enabled=true > "$out"
assert_not_grep 'gotenberg/gotenberg' "$out" "no Gotenberg container when render.gotenberg.enabled=false"
assert_grep 'name: RENDER_HTML_DISABLED' "$out" "render-api serves Mermaid only"
assert_eq "$(count_kind HorizontalPodAutoscaler < "$out")" 1 "HPA when autoscaling.enabled"

# Refusals.
if render "${base[@]}" > "$out" 2> "$err"; then fail "render without jwtPublicKey must fail"; fi
assert_grep 'render.jwtPublicKey is required' "$err" "missing public key message"
if render "${base[@]}" --set-string "render.jwtPublicKey=${PEM}" --set controlApi.tenantJwt.enabled=false > "$out" 2> "$err"; then fail "render without the tenant JWT key must fail"; fi
assert_grep 'controlApi.tenantJwt.enabled' "$err" "tenant JWT message"
if render "${base[@]}" --set-string "render.jwtPublicKey=${PEM}" --set render.namespace=platform > "$out" 2> "$err"; then fail "render in the platform namespace must fail"; fi
assert_grep 'must not be the platform namespace' "$err" "platform namespace message"
if render "${base[@]}" --set-string "render.jwtPublicKey=${PEM}" --set render.image=registry.example.com/axle/render:latest > "$out" 2> "$err"; then fail "a tag instead of a digest must fail the schema"; fi

# Cloud Run is the supported path: no in-cluster Deployment, ID-token auth, the tools still advertised.
cr=(
  --set controlApi.enabled=true
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.db.host=10.0.0.5
  --set controlApi.tenantJwt.enabled=true
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set mcpAxle.enabled=true
  --set render.cloudRun.enabled=true
  --set render.cloudRun.url=https://fleet-render-abc.a.run.app
)
render "${cr[@]}" > "$out"
assert_not_grep 'namespace: render' "$out" "Cloud Run does not render the in-cluster namespace"
assert_not_grep 'gotenberg/gotenberg' "$out" "Cloud Run does not render the Gotenberg container"
assert_grep 'value: "https://fleet-render-abc.a.run.app"' "$out" "control-api RENDER_URL is the Cloud Run URL"
assert_grep 'value: gcp-identity' "$out" "control-api mints a Cloud Run ID token"
assert_grep 'name: RENDER_COLD_START_RETRIES' "$out" "cold-start retry is configured"
assert_eq "$(grep -A1 'name: MCP_AXLE_RENDER_ENABLED' "$out" | tail -1 | tr -d ' ')" 'value:"true"' "mcp-axle advertises the render tools on Cloud Run"
assert_not_grep 'value:"platform,argocd,runners,render"' "$out" "diagnostics do not gain a render namespace that does not exist"
render "${cr[@]}" --set 'render.tenants[0]=acme' > "$out"
assert_eq "$(grep -A1 'name: RENDER_TENANTS' "$out" | tail -1 | tr -d ' ')" 'value:"acme"' "the allowlist reaches the Control API on Cloud Run too"
if render "${cr[@]}" --set render.enabled=true --set-string "render.jwtPublicKey=${PEM}" --set render.image=registry.example.com/axle/render@sha256:2222222222222222222222222222222222222222222222222222222222222222 > "$out" 2> "$err"; then fail "both render backends must fail"; fi
assert_grep 'mutually exclusive' "$err" "mutual exclusion message"
if render "${cr[@]}" --set render.cloudRun.url=http://render.internal > "$out" 2> "$err"; then fail "a non-https Cloud Run URL must fail"; fi
assert_grep 'render.cloudRun.url' "$err" "url message"
if render "${cr[@]}" --set controlApi.serviceAccount.gsaEmail= > "$out" 2> "$err"; then fail "Cloud Run without the control-api GSA must fail"; fi
assert_grep 'gsaEmail' "$err" "workload identity message"

# Key from the platform store (the Azure hub, #1210): an ExternalSecret in the render namespace reads
# platform--control-api--TENANT_JWT_PUBLIC_KEY, the platform store serves that namespace, render-api mounts the Secret.
render "${base[@]}" --set render.jwtPublicKeyFromStore=true > "$out"
python3 - "$out" <<'PY2'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
es = next(d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "render-jwt-public-key")
assert es["metadata"]["namespace"] == "render"
assert es["spec"]["secretStoreRef"] == {"kind": "ClusterSecretStore", "name": "axle-platform"}
assert es["spec"]["data"] == [{"secretKey": "public.pem", "remoteRef": {"key": "platform--control-api--TENANT_JWT_PUBLIC_KEY"}}], es["spec"]["data"]
assert not [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"].get("namespace") == "render"]
store = next(d for d in docs if d["kind"] == "ClusterSecretStore")
assert "render" in store["spec"]["conditions"][0]["namespaces"], store["spec"]["conditions"]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "render")
vol = next(v for v in dep["spec"]["template"]["spec"]["volumes"] if v["name"] == "jwt-public-key")
assert vol == {"name": "jwt-public-key", "secret": {"secretName": "render-jwt-public-key"}}, vol
print("render key from the platform store")
PY2
render "${base[@]}" --set-string "render.jwtPublicKey=${PEM}" > "$out"
python3 - "$out" <<'PY2'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
store = next(d for d in docs if d["kind"] == "ClusterSecretStore")
assert "render" not in store["spec"]["conditions"][0]["namespaces"], "a key value keeps the store off the render namespace"
PY2
if render "${base[@]}" --set render.jwtPublicKeyFromStore=true --set-string "render.jwtPublicKey=${PEM}" > "$out" 2> "$err"; then
  fail "jwtPublicKey and jwtPublicKeyFromStore together must fail"
fi
assert_grep 'not both' "$err" "both-sources message"

if [ -n "${KUBECONFORM}" ]; then
  render "${base[@]}" --set-string "render.jwtPublicKey=${PEM}" --set render.autoscaling.enabled=true > "$out"
  kubeconform_validate -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$out" || fail "kubeconform"
fi
pass
