#!/usr/bin/env bash
# Plan unit A16 proof: a fleet generated from the Terraform sample outputs (tests/fixtures, placeholder values) passes
# the template's own CI jobs before any customer value is added, every chart renders with its generated values, and
# a second generator run is a no-op.
#
#   tools/fleet/tests/test_generated_fleet.sh [<out dir>]
#
# Runs the ci.yml steps that need no network (layering and structure verbatim from the workflow file, yamllint, the
# guards' unit tests, pins-consistent, twenty-auth, gitleaks and kubeconform when installed), then `helm template`
# of axle-argocd-bootstrap, axle-platform, axle-hub, axle-spoke (hub agents and each spoke) and every module chart a
# spoke opts into. Needs python3 with PyYAML, helm and git; yamllint, gitleaks, kustomize and kubeconform are used
# when present (CI installs yamllint and kubeconform).
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
out="${1:-$(mktemp -d)/fleet}"
fix="$root/tests/fixtures"
helm="${HELM:-helm}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }

gen() { python3 "$root/tools/fleet/new-fleet.py" "$out" --inputs "$fix/fleet-inputs.example.json" \
  --answers "$fix/fleet-install.example.yaml" --release v0.0.0-example --pins "$fix/fleet-pins.example.yaml" "$@"; }

rm -rf "$out"
gen > /dev/null || fail "generator"
ok "generated $(find "$out" -type f | wc -l | tr -d ' ') files into $out"
for vendored in \
  "$out/tools/axle/tools/release/import-release.sh" \
  "$out/tools/axle/tools/release/public_release_policy.py" \
  "$out/tools/axle/tools/release/public-allowlist.txt" \
  "$out/tools/axle/schemas/release-manifest.v1.json"
do
  [ -f "$vendored" ] || fail "vendored fleet missing $vendored"
done
if grep -q '.github/scripts/release_manifest.py' "$out/tools/axle/tools/release/import-release.sh"; then
  fail "vendored import-release.sh calls release_manifest.py, which is not vendored"
fi
ok "vendored public import has the release schema beside the policy"
cd "$out"
# shellcheck disable=SC2015  # third command runs when the && chain is false, including a failing middle command
git init -q -b main . && git add -A && git -c user.name=t -c user.email=t@example.test commit -qm "generated fleet" \
  || fail "git commit"

# The workflow's own layering and structure scripts, extracted from .github/workflows/ci.yml.
step() { python3 - "$1" "$2" <<'PY'
import sys, yaml
wf = yaml.safe_load(open(".github/workflows/ci.yml"))
for s in wf["jobs"][sys.argv[1]]["steps"]:
    if s.get("name") == sys.argv[2]:
        print(s["run"])
        break
else:
    sys.exit(f"no step {sys.argv[2]!r} in job {sys.argv[1]}")
PY
}
bash -euo pipefail -c "$(step layering 'no code files in the fleet repo')" > /dev/null || fail "ci layering"
ok "ci layering"
bash -euo pipefail -c "$(step structure 'every spoke has values.yaml and is in the roster and the bootstrap tenants, and back')" \
  > /dev/null || fail "ci structure"
ok "ci structure"

if command -v yamllint > /dev/null; then
  yamllint -c .yamllint.yaml . || fail "yamllint"
  ok "ci yamllint"
else
  echo "skip - yamllint not installed"
fi
python3 -m unittest discover -s ci/tests > /dev/null 2>&1 || { python3 -m unittest discover -s ci/tests; fail "ci guard unit tests"; }
ok "ci guard unit tests"
python3 ci/pins_consistent.py --strict > /dev/null || { python3 ci/pins_consistent.py --strict; fail "pins-consistent"; }
ok "ci pins-consistent --strict"
python3 ci/twenty_auth_guard.py > /dev/null || fail "twenty-auth"
ok "ci twenty-auth"
python3 ci/egress_allowlist_guard.py > /dev/null || fail "egress-allowlist"
ok "ci egress-allowlist"
# gitleaks scans the checkout root. .axle-replay is in that tree and is not excluded.
[ -f .axle-replay/inputs.json ] && [ -f .axle-replay/answers.yaml ] || fail ".axle-replay is not in the tree gitleaks scans"
if grep -q 'axle-replay' .gitleaks.toml; then
  fail "gitleaks config special-cases .axle-replay"
fi
if command -v gitleaks > /dev/null; then
  gitleaks detect --source . --config .gitleaks.toml --redact --exit-code 1 --log-opts="--full-history HEAD" > /dev/null 2>&1 \
    || { gitleaks detect --source . --config .gitleaks.toml --redact --verbose --log-opts="--full-history HEAD"; fail "gitleaks"; }
  ok "ci gitleaks"
else
  echo "skip - gitleaks not installed"
fi
if command -v kubeconform > /dev/null; then
  # The CRD schemas come from the network. kubeconform_retry caches them, retries a failed download, and prints
  # kubeconform's output when the step fails. Its work directory is beside the fleet, outside the tree git sees.
  # shellcheck source=tools/fleet/tests/kubeconform_retry.sh
  . "$root/tools/fleet/tests/kubeconform_retry.sh"
  kubeconform_retry "$out.kubeconform" -strict -summary -kubernetes-version 1.31.0 -schema-location default \
    -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
    bootstrap/*.yaml || { rm -rf "$out.kubeconform"; fail "kubeconform"; }
  rm -rf "$out.kubeconform"
  ok "ci kubeconform (bootstrap)"
else
  echo "skip - kubeconform not installed"
fi

# Charts with the generated values.
render() { # name chart namespace values...
  local name=$1 chart=$2 ns=$3; shift 3
  "$helm" template "$name" "$root/$chart" -n "$ns" "$@" > "$out.$name.yaml" 2> "$out.$name.err" \
    || { cat "$out.$name.err" >&2; fail "helm template $chart ($name)"; }
  ok "helm template $chart ($name): $(grep -c '^kind:' "$out.$name.yaml") objects"
}
render bootstrap charts/axle-argocd-bootstrap argocd -f bootstrap/values/axle-argocd-bootstrap.yaml
grep -q "repoURL: \"\{0,1\}https://github.com/example-org/example-fleet.git" "$out.bootstrap.yaml" || fail "root Application repoURL"
render platform charts/axle-platform platform -f bootstrap/values/axle-platform.yaml
render hub charts/axle-hub platform -f hub/values.yaml -f policies/tool-policies/default.yaml
# Tenant JWTs: the Control API signs with the private half and the governed gateway verifies with the public half,
# both synced from platform vault names the install's secrets step mints (EC 2026-10-30: off, every sidecar got 503).
for want in "control-api-tenant-jwt platform--control-api--TENANT-JWT-SIGNING-KEY platform--control-api--TENANT_JWT_SIGNING_KEY" \
            "governed-gateway-tenant-jwt-public-key platform--control-api--TENANT-JWT-PUBLIC-KEY platform--control-api--TENANT_JWT_PUBLIC_KEY"; do
  read -r es remote logical <<< "$want"
  python3 - "$out.hub.yaml" "$es" "$remote" <<'PY' || fail "hub render: no ExternalSecret $es reading $remote"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == sys.argv[2]]
sys.exit(not es or sys.argv[3] not in [x["remoteRef"]["key"] for x in es[0]["spec"]["data"]])
PY
  grep -q "^$logical	random	" "$root/tools/migrate/mint-platform-secrets.sh" || fail "mint-platform-secrets.sh does not mint $logical"
done
ok "hub render: tenant JWT signing and public keys, synced from secrets the install mints"
# Tenant-header signatures (#1210): the governed gateway signs with the private key, every MCP server verifies with
# the public half, both synced from platform vault names the install's secrets step mints (the Azure hubs until
# 2026-10-30: "signing":false and verifyingGatewaySignature:false).
python3 - "$out.hub.yaml" <<'PY' || fail "hub render: gateway signing or MCP server verification is not wired"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
def es(name):
    e = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == name]
    return [x["remoteRef"]["key"] for x in e[0]["spec"]["data"]] if e else []
deps = {d["metadata"]["name"]: d["spec"]["template"]["spec"] for d in docs if d["kind"] == "Deployment"}
env = lambda spec: {e["name"] for c in spec["containers"] for e in c.get("env") or []}
assert "platform--governed-gateway--SIGNING-KEY" in es("governed-gateway-signing-key"), "no signing key ExternalSecret"
assert "SIGNING_KEY_FILE" in env(deps["governed-gateway"]), "the governed gateway does not sign"
assert es("governed-gateway-public-key") == ["platform--governed-gateway--PUBLIC-KEY"], es("governed-gateway-public-key")
servers = [n for n in deps if n.startswith("mcp-") and n != "mcp-axle"]
assert servers, "no MCP server rendered"
unverified = [n for n in servers if "AXLE_TENANT_PUBLIC_KEY_FILE" not in env(deps[n])]
assert not unverified, f"MCP servers that trust unsigned headers: {unverified}"
PY
grep -q "^platform--governed-gateway--PUBLIC_KEY	random	ed25519-public:platform--governed-gateway--SIGNING_KEY$" \
  "$root/tools/migrate/mint-platform-secrets.sh" || fail "mint-platform-secrets.sh does not mint the gateway's public key"
ok "hub render: the governed gateway signs, every MCP server verifies with the public half the install mints"
# The in-cluster render service, once the Control API signs tenant JWTs: its public half from the platform vault.
if python3 -c "import sys, yaml; sys.exit(not (yaml.safe_load(open('hub/values.yaml')).get('render') or {}).get('enabled'))"; then
  python3 - "$out.hub.yaml" <<'PY' || fail "hub render: the render service does not read the tenant JWT public key from the store"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
e = next(d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "render-jwt-public-key")
assert e["metadata"]["namespace"] == "render"
assert [x["remoteRef"]["key"] for x in e["spec"]["data"]] == ["platform--control-api--TENANT-JWT-PUBLIC-KEY"]
store = next(d for d in docs if d["kind"] == "ClusterSecretStore")
assert "render" in store["spec"]["conditions"][0]["namespaces"]
PY
  ok "hub render: render service on, tenant JWT public key from the platform vault"
else
  ok "hub render: render service off (the Control API's tenant JWTs are off)"
fi
render hub-agents charts/axle-spoke hub -f hub/agents-values.yaml -f hub/pulse-values.yaml
python3 - "$out.hub-agents.yaml" <<'PY' || fail "hub-agents render: pulse identity missing/malformed"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
pulse_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "pulse")
pulse_env = {e["name"]: e for e in pulse_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert pulse_env["AXLE_CLOUD_PROVIDER"]["value"] == "azure"
assert pulse_env["PULSE_IDENTITY_MODE"]["value"] == "workload-identity", pulse_env["PULSE_IDENTITY_MODE"]
PY
ok "hub-agents render: pulse identity valid"
render hub-boards modules/planka/chart hub -f bootstrap/values/hub-boards.yaml --set tenant.slug=hub --set module.enabled=true
for d in spokes/*/; do
  [ -f "$d/values.yaml" ] || continue
  slug=$(basename "$d")
  files=(); for f in hub-registration values modules pulse-values egress-allowlist; do [ -f "$d/$f.yaml" ] && files+=(-f "$d/$f.yaml"); done
  render "spoke-$slug" charts/axle-spoke "spoke-$slug" "${files[@]}"
  for m in $(python3 -c "import yaml; print(' '.join(e['name'] for e in yaml.safe_load(open('$d/modules.yaml')).get('modules') or []))"); do
    python3 -c "import yaml; e=[x for x in yaml.safe_load(open('$d/modules.yaml'))['modules'] if x['name']=='$m'][0]; yaml.safe_dump(e.get('values') or {}, open('$out.$slug-$m.values.yaml','w'))"
    render "$slug-$m" "modules/$m/chart" "spoke-$slug" -f "$d/values.yaml" -f "$out.$slug-$m.values.yaml" \
      --set tenant.slug="$slug" --set module.enabled=true
  done
done

# Idempotence: a second run with the same inputs changes nothing.
gen --check > /dev/null || { gen --check; fail "second generator run is not a no-op"; }
gen > /dev/null
[ -z "$(git status --porcelain)" ] || { git status --short; fail "second generator run changed files"; }
ok "second generator run: no diff"
echo "generated fleet proof: all checks passed"
