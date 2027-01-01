#!/usr/bin/env bash
# Spoke AppProjects are AppProject resources rendered from tenants. Argo CD v3.6.7
# types an ApplicationSet template as an Application, so AppProject-only fields
# in that template are rejected by server-side apply. This checks the rendered
# objects and the ApplicationSet templates against the v3.6.7 CRDs.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v kubeconform >/dev/null 2>&1 || fail "kubeconform is required (Argo CD v3.6.7 CRD check)"
python3 -c 'import yaml' 2>/dev/null || fail "python yaml is required"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
crd_tag="v3.6.7"
crd_dir="${REPO_DIR}/charts/test-fixtures/argocd/${crd_tag}"
for f in applicationset-crd.yaml appproject-crd.yaml application-crd.yaml; do
  [ -s "${crd_dir}/${f}" ] || fail "missing vendored Argo CD ${crd_tag} ${f}"
  cp "${crd_dir}/${f}" "$tmp/$f"
done

vals=$(mktemp)
cat > "$vals" <<'V'
fleet: {repoURL: https://git.example.org/org/fleet.git}
charts: {registry: registry.example.org/axle}
tenantProject:
  allowNamespaceResource: true
  extraSourceRepos:
    - oci://registry.example.org/axle/packs
tenants:
  - slug: alpha
  - slug: beta
    description: Second tenant
V

# generateFromSpokes must not render. A render error is the supported outcome.
# If a future change emits manifests anyway, the schema walk still rejects
# AppProject fields inside an ApplicationSet template.
gen_err="$tmp/gen.err"
if render -f "$vals" --set tenantProject.generateFromSpokes=true >"$tmp/gen.yaml" 2>"$gen_err"; then
  cp "$tmp/gen.yaml" "$tmp/check-gen.yaml"
else
  grep -q 'AppProject' "$gen_err" || fail "generateFromSpokes failed without naming AppProject: $(cat "$gen_err")"
  : > "$tmp/check-gen.yaml"
fi

render > "$tmp/default.yaml"
render -f "$vals" > "$tmp/tenants.yaml"
render -f "$vals" \
  --set cloud.provider=azure \
  --set registryCredentialRefresher.azure.clientId=11111111-1111-1111-1111-111111111111 \
  --set registryCredentialRefresher.azure.tenantId=00000000-0000-0000-0000-000000000000 \
  --set registryCredentialRefresher.azure.registry=example.azurecr.io \
  --set edgeControllers.certManager.clientId=33333333-3333-3333-3333-333333333333 \
  --set edgeControllers.albController.clientId=44444444-4444-4444-4444-444444444444 \
  > "$tmp/azure.yaml"

python3 - "$CHART_DIR" "$tmp" <<'PY' || fail "AppProject schema"
import json, sys
from pathlib import Path
import yaml

chart = Path(sys.argv[1])
tmp = Path(sys.argv[2])

def load_crd(name):
    doc = yaml.safe_load((tmp / name).read_text())
    ver = doc["spec"]["versions"][0]
    return doc["spec"]["names"]["kind"], ver["name"], ver["schema"]["openAPIV3Schema"]

schemas = {}
schema_dir = tmp / "schemas"
schema_dir.mkdir()
for fname in ("application-crd.yaml", "applicationset-crd.yaml", "appproject-crd.yaml"):
    kind, ver, schema = load_crd(fname)
    schemas[kind] = schema
    # kubeconform lowercases ResourceKind in the schema path.
    (schema_dir / f"{kind.lower()}_{ver}.json").write_text(json.dumps(schema))

def props_of(schema):
    found = {}
    if isinstance(schema.get("properties"), dict):
        found.update(schema["properties"])
    for sub in schema.get("allOf") or []:
        if isinstance(sub, dict):
            found.update(props_of(sub))
    return found

app_spec = props_of(props_of(schemas["ApplicationSet"])["spec"])["template"]
app_spec = props_of(props_of(app_spec)["spec"])
project_spec = props_of(props_of(schemas["AppProject"])["spec"])
appproject_only = sorted(set(project_spec) - set(app_spec))
if "clusterResourceWhitelist" not in appproject_only or "roles" not in appproject_only:
    raise SystemExit(f"CRD diff did not yield AppProject-only fields: {appproject_only}")

# Template source: a field hidden behind a false if still fails the check.
for path in sorted((chart / "templates").glob("applicationset-*.yaml")):
    for lineno, line in enumerate(path.read_text().splitlines(), 1):
        stripped = line.split("#", 1)[0]
        for key in appproject_only:
            if f"{key}:" in stripped:
                raise SystemExit(f"{path.name}:{lineno} ApplicationSet template contains AppProject field {key}")

def preserve(schema):
    return bool(schema.get("x-kubernetes-preserve-unknown-fields"))

def check(schema, value, path, errors):
    if not isinstance(schema, dict) or value is None:
        return
    if preserve(schema):
        return
    if schema.get("x-kubernetes-int-or-string"):
        if not isinstance(value, (int, str, float)):
            errors.append(f"{path}: expected int or string")
        return
    options = schema.get("anyOf") or schema.get("oneOf")
    if options and "properties" not in schema:
        best = None
        for opt in options:
            trial = []
            check(opt, value, path, trial)
            if not trial:
                return
            if best is None or len(trial) < len(best):
                best = trial
        errors.extend(best or [f"{path}: matched no composition"])
        return
    for sub in schema.get("allOf") or []:
        check(sub, value, path, errors)
    typ = schema.get("type")
    if isinstance(typ, list):
        typ = next((t for t in typ if t != "null"), None)
    declared = props_of(schema)
    if typ == "object" or declared:
        if not isinstance(value, dict):
            errors.append(f"{path}: expected object, got {type(value).__name__}")
            return
        additional = schema.get("additionalProperties", None)
        # type:object with no properties is free-form (CRD metadata).
        if not declared and not isinstance(additional, dict) and additional is not False:
            return
        for key, child in value.items():
            if key in declared:
                check(declared[key], child, f"{path}.{key}", errors)
            elif additional is True or preserve(schema):
                continue
            elif isinstance(additional, dict):
                check(additional, child, f"{path}.{key}", errors)
            else:
                errors.append(f"{path}.{key}: field not declared in schema")
        return
    if typ == "array" and isinstance(value, list):
        items = schema.get("items") or {}
        for i, child in enumerate(value):
            check(items, child, f"{path}[{i}]", errors)

def argo_docs(path):
    docs = [d for d in yaml.safe_load_all(path.read_text()) if isinstance(d, dict)]
    return [d for d in docs if str(d.get("apiVersion", "")).startswith("argoproj.io/")]

errors = []
for name in ("default.yaml", "tenants.yaml", "azure.yaml", "check-gen.yaml"):
    docs = argo_docs(tmp / name)
    out = []
    for doc in docs:
        kind = doc.get("kind")
        if kind not in schemas:
            errors.append(f"{name}: no v3.6.7 schema for {kind}")
            continue
        meta = doc.get("metadata") or {}
        check(schemas[kind], doc, f"{name}:{kind}/{meta.get('name')}", errors)
        if kind == "ApplicationSet":
            spec = ((doc.get("spec") or {}).get("template") or {}).get("spec") or {}
            bad = sorted(set(spec) & set(appproject_only))
            if bad:
                errors.append(f"{name}: ApplicationSet/{meta.get('name')} template.spec has AppProject fields {bad}")
        out.append(doc)
    if docs:
        yaml.safe_dump_all(out, (tmp / f"argo-{name}").open("w"))

tenants = argo_docs(tmp / "tenants.yaml")
projects = [d for d in tenants if d["kind"] == "AppProject" and d["metadata"]["name"].startswith("spoke-")]
if len(projects) != 2:
    errors.append(f"expected two spoke AppProjects, got {[p['metadata']['name'] for p in projects]}")
sets = [d["metadata"]["name"] for d in tenants if d["kind"] == "ApplicationSet"]
if "tenant-projects" in sets:
    errors.append("tenant-projects ApplicationSet must not render")
by_name = {p["metadata"]["name"]: p for p in projects}
alpha = by_name.get("spoke-alpha")
beta = by_name.get("spoke-beta")
if alpha and beta:
    for forbidden in ("roles", "namespaceResourceWhitelist", "namespaceResourceBlacklist", "syncWindows"):
        if forbidden in alpha["spec"]:
            errors.append(f"spoke-alpha spec must not set {forbidden}")
    if alpha["spec"].get("clusterResourceWhitelist") != [{"group": "", "kind": "Namespace"}]:
        errors.append(f"clusterResourceWhitelist {alpha['spec'].get('clusterResourceWhitelist')}")
    if alpha["spec"].get("sourceRepos") != [
        "https://git.example.org/org/fleet.git",
        "registry.example.org/axle",
        "oci://registry.example.org/axle/packs",
    ]:
        errors.append(f"sourceRepos {alpha['spec'].get('sourceRepos')}")
    if alpha["spec"].get("destinations") != [
        {"namespace": "spoke-alpha", "server": "https://kubernetes.default.svc"}
    ]:
        errors.append(f"destinations {alpha['spec'].get('destinations')}")
    if alpha["spec"].get("orphanedResources") != {"warn": True}:
        errors.append(f"orphanedResources {alpha['spec'].get('orphanedResources')}")
    if alpha["spec"].get("description") != "Axle spoke alpha":
        errors.append(f"default description {alpha['spec'].get('description')!r}")
    if beta["spec"].get("description") != "Second tenant":
        errors.append(f"description passthrough {beta['spec'].get('description')!r}")
    if alpha["metadata"].get("labels", {}).get("axle.dev/tenant") != "alpha":
        errors.append("tenant label")
    if "spoke-beta" in json.dumps(alpha["spec"]):
        errors.append("alpha spec reaches beta")

if errors:
    raise SystemExit("\n".join(errors))
print("schema walk ok", " ".join(appproject_only))
PY

for name in default tenants azure; do
  [ -s "$tmp/argo-${name}.yaml" ] || fail "no Argo documents in ${name}"
  kubeconform_validate -strict -summary -kubernetes-version 1.31.0 \
    -schema-location "$tmp/schemas/{{ .ResourceKind }}_{{ .ResourceAPIVersion }}.json" \
    "$tmp/argo-${name}.yaml" || fail "kubeconform Argo CD ${crd_tag} (${name})"
done
pass
