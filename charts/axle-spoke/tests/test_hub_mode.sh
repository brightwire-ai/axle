#!/usr/bin/env bash
# Hub mode (PRD 11, plan Section 8): the same chart deploys the hub pack into
# the platform-owned `hub` namespace. Asserts the four differences and that
# nothing else moves: namespace = slug, pod runs as ServiceAccount/gateway
# (KSA hub/gateway) with the token still only in the sidecar, no SecretStore
# and platform-prefixed Secret Manager names through the ClusterSecretStore,
# and the gateway container still has no Kubernetes token.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
common=(--set tenant.slug=hub --set hub.enabled=true --set tenant.gsaEmail=hub-gateway@example-project.iam.gserviceaccount.com
        --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project
        --set sidecar.identity.workloadPool=example-project.svc.id.goog --set 'secrets.extra[0]=MM_BOT_TOKEN_MAIN')

render "${common[@]}" > "$out"
assert_grep '^  namespace: hub$' "$out" "resources land in the hub namespace (no spoke- prefix)"
assert_not_grep 'namespace: spoke-hub' "$out" "no spoke-prefixed namespace in hub mode"
assert_grep 'key: platform--hub-agents--LLM_PROXY_KEY' "$out" "platform-prefixed Secret Manager names"
assert_grep 'key: platform--hub-agents--MM_BOT_TOKEN_MAIN' "$out" "secrets.extra keys use the hub prefix"
assert_not_grep 'tenant--hub--' "$out" "no tenant--hub-- names in hub mode"
assert_grep 'kind: ClusterSecretStore' "$out" "ExternalSecret uses the platform ClusterSecretStore"
assert_not_grep '^kind: SecretStore$' "$out" "no per-namespace SecretStore in hub mode"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
sas = {d["metadata"]["name"]: d for d in docs if d["kind"] == "ServiceAccount"}
assert set(sas) == {"gateway"}, f"hub mode must create only the gateway ServiceAccount, got {sorted(sas)}"
ann = sas["gateway"]["metadata"].get("annotations", {})
assert ann.get("axle.dev/needs-k8s-api") == "true", "gateway SA carries the needs-k8s-api annotation (pod identity)"
assert ann.get("iam.gke.io/gcp-service-account", "").startswith("hub-gateway@"), "gateway SA bound to the hub gateway GSA"
assert sas["gateway"].get("automountServiceAccountToken") is False
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
ps = dep["spec"]["template"]["spec"]
assert ps["serviceAccountName"] == "gateway", ps["serviceAccountName"]
assert ps.get("automountServiceAccountToken") is False
cs = {c["name"]: c for c in ps["containers"] + ps.get("initContainers", [])}
gw_mounts = {m["mountPath"] for m in cs["gateway"]["volumeMounts"]}
assert "/var/run/secrets/kubernetes.io/serviceaccount" not in gw_mounts, "gateway container must not mount the API token"
assert "/var/run/secrets/kubernetes.io/serviceaccount" in {m["mountPath"] for m in cs["sidecar"]["volumeMounts"]}
rb = next(d for d in docs if d["kind"] == "RoleBinding" and d["metadata"]["name"] == "sidecar")
assert rb["subjects"] == [{"kind": "ServiceAccount", "name": "gateway", "namespace": "hub"}], rb["subjects"]
es = next(d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "gateway-tokens")
assert es["spec"]["secretStoreRef"] == {"kind": "ClusterSecretStore", "name": "axle-platform"}, es["spec"]["secretStoreRef"]
for d in docs:
    assert d["metadata"].get("namespace", "hub") == "hub", f'{d["kind"]}/{d["metadata"]["name"]} in {d["metadata"].get("namespace")}'
print("hub mode contract ok")
PY

# Spoke default must be untouched: prefix, SecretStore, sidecar SA.
render --set tenant.slug=alpha --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project > "$out"
assert_grep 'namespace: spoke-alpha' "$out" "spoke namespace unchanged"
assert_grep '^kind: SecretStore$' "$out" "spoke still creates its SecretStore"
assert_grep 'serviceAccountName: sidecar' "$out" "spoke pod still runs as sidecar"
assert_grep 'key: tenant--alpha--LLM_PROXY_KEY' "$out" "spoke Secret Manager names unchanged"

# Hub Teams bot (plan unit A11): a {key, name} entry syncs a platform secret under its own name, hub mode only.
render "${common[@]}" --set-json 'secrets.extra[1]={"key":"HUB_MSTEAMS_APP_PASSWORD","name":"platform--hub-msteams--APP_PASSWORD"}' > "$out"
assert_grep 'secretKey: HUB_MSTEAMS_APP_PASSWORD' "$out" "hub Teams bot key in gateway-tokens"
assert_grep 'key: platform--hub-msteams--APP_PASSWORD$' "$out" "platform secret under its own logical name"
assert_grep 'key: platform--hub-agents--MM_BOT_TOKEN_MAIN' "$out" "string entries keep the hub prefix"
if render --set tenant.slug=alpha --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project \
  --set-json 'secrets.extra[0]={"key":"HUB_MSTEAMS_APP_ID","name":"platform--hub-msteams--APP_ID"}' >/dev/null 2>"$out.err"; then
  fail "a spoke must not name a platform secret"
fi
grep -q "hub mode only" "$out.err" || fail "spoke refusal must say hub mode only: $(cat "$out.err")"
pass
