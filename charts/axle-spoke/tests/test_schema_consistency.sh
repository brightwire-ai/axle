#!/usr/bin/env bash
# The fleet schema (schemas/spoke-values.schema.json) is a subset of the chart schema.
source "$(dirname "$0")/lib.sh"
python3 - "${CHART_DIR}/values.schema.json" "${REPO_DIR}/schemas/spoke-values.schema.json" <<'PY'
import json, sys
chart, fleet = (json.load(open(p)) for p in sys.argv[1:3])
cd, fd = chart["$defs"], fleet["$defs"]
assert cd["slug"]["pattern"] == fd["slug"]["pattern"], "slug pattern drift"
assert cd["profile"]["enum"] == fd["profile"]["enum"], "profile enum drift"
assert cd["hostname"]["anyOf"][1]["pattern"] == fd["hostname"]["pattern"], "hostname pattern drift"
assert cd["semverish"]["pattern"] == fd["semverish"]["pattern"], "version pattern drift"
assert cd["digestImage"]["pattern"] == fleet["properties"]["pack"]["properties"]["image"]["pattern"], "digest pattern drift"
assert cd["moduleOptIn"] == fd["moduleOptIn"], "module opt-in drift"
assert cd["egress"]["properties"]["allowlistRef"]["pattern"] == fleet["properties"]["egress"]["properties"]["allowlistRef"]["pattern"]
# Every fleet top-level key exists in the chart schema.
missing = [k for k in fleet["properties"] if k not in chart["properties"]]
assert not missing, f"fleet keys unknown to chart: {missing}"
for k in ("tenant", "pack", "budgets", "gateway", "pulse", "sidecar", "policy", "blockerLoop"):
    cprops = chart["properties"][k]["properties"] if "properties" in chart["properties"][k] else chart["$defs"][chart["properties"][k]["$ref"].split("/")[-1]]["properties"]
    extra = [p for p in fleet["properties"][k]["properties"] if p not in cprops]
    assert not extra, f"{k}: fleet keys unknown to chart: {extra}"
assert chart["properties"]["blockerLoop"]["properties"]["enabled"]["type"] == "boolean"
assert fleet["properties"]["blockerLoop"]["properties"]["enabled"]["type"] == "boolean"
assert chart["properties"]["signedAdoptionRelease"]["pattern"] == fleet["properties"]["signedAdoptionRelease"]["pattern"], "signedAdoptionRelease pattern drift"
# Fleet sidecar is additionalProperties: false, so a chart opt-in that fleet
# values may set must be declared on both schemas with the same contract.
chart_opt = chart["properties"]["sidecar"]["properties"]["githubEventAllowPackPolicyEnforcement"]
fleet_opt = fleet["properties"]["sidecar"]["properties"].get("githubEventAllowPackPolicyEnforcement")
assert fleet_opt is not None, "fleet schema missing sidecar.githubEventAllowPackPolicyEnforcement"
assert fleet_opt.get("type") == chart_opt.get("type") == "boolean", "githubEventAllowPackPolicyEnforcement type drift"
assert fleet_opt.get("description") == chart_opt.get("description"), "githubEventAllowPackPolicyEnforcement description drift"
assert fleet_opt.get("default") == chart_opt.get("default"), "githubEventAllowPackPolicyEnforcement default drift"
print("schema consistency ok")
PY

# A representative fleet file validates against both schemas when jsonschema is available.
if python3 -c 'import jsonschema, yaml' 2>/dev/null; then
python3 - "${CHART_DIR}/values.schema.json" "${REPO_DIR}/schemas/spoke-values.schema.json" <<'PY'
import json, sys, yaml, jsonschema
chart, fleet = (json.load(open(p)) for p in sys.argv[1:3])
sample = yaml.safe_load("""
profile: standard
tenant:
  hostname: canary.spokes.example.com
  gsaEmail: spoke-canary@example-project.iam.gserviceaccount.com
pack:
  name: spoke-base
  version: 1.2.3
  image: registry.example.com/axle/packs/spoke-base@sha256:0000000000000000000000000000000000000000000000000000000000000000
budgets: { monthlyUsd: 250, softAlertPercent: 80, hardStop: true }
egress: { allowlistRef: default }
modules: { planka: { enabled: true, version: 1.0.0 } }
pulse: { enabled: true, hostname: canary-pulse.spokes.example.com, config: { featureFlags: { dashboards: true } } }
blockerLoop: { enabled: true }
""")
jsonschema.validate(sample, fleet)
# The ApplicationSet injects tenant.slug/tenant.profile before the chart sees the file.
merged = json.loads(json.dumps(sample)); merged["tenant"]["slug"] = "canary"; merged["tenant"]["profile"] = sample["profile"]
jsonschema.validate(merged, chart)
# A fleet values file may set the GITHUB_EVENT pack-policy opt-in.
for enabled in (False, True):
    opted = json.loads(json.dumps(sample))
    opted["sidecar"] = {"githubEventAllowPackPolicyEnforcement": enabled}
    jsonschema.validate(opted, fleet)
    opted_chart = json.loads(json.dumps(opted)); opted_chart["tenant"]["slug"] = "canary"; opted_chart["tenant"]["profile"] = sample["profile"]
    jsonschema.validate(opted_chart, chart)
try:
    bad_opt = json.loads(json.dumps(sample)); bad_opt["sidecar"] = {"githubEventAllowPackPolicyEnforcement": "true"}
    jsonschema.validate(bad_opt, fleet); raise SystemExit("fleet schema accepted string githubEventAllowPackPolicyEnforcement")
except jsonschema.ValidationError:
    pass
for bad in ({"profile": "gold"}, {"tenant": {"hostname": "x", "slug": "Bad"}}, {"images": {"gateway": "x@sha256:0"}}, {"blockerLoop": {"enabled": "true"}}, {"blockerLoop": {"unknown": True}}):
    s = dict(sample); s.update(bad)
    try:
        jsonschema.validate(s, fleet); raise SystemExit(f"fleet schema accepted {bad}")
    except jsonschema.ValidationError:
        pass
print("sample fleet values validate; negatives rejected")
PY
else
  echo "note: python jsonschema not installed; sample validation skipped"
fi
if [ -n "${HELM}" ] && "${HELM}" version --short >/dev/null 2>&1; then
  render --set tenant.slug=canary --set blockerLoop.enabled=true >/dev/null
fi
pass
