#!/usr/bin/env bash
# The fleet schema (schemas/spoke-values.schema.json) is a subset of the chart schema.
source "$(dirname "$0")/lib.sh"
python3 - "${CHART_DIR}/values.schema.json" "${REPO_DIR}/schemas/spoke-values.schema.json" "${REPO_DIR}/schemas/hub-registration.v1.json" <<'PY'
import json, sys
chart, fleet, allow = (json.load(open(p)) for p in sys.argv[1:4])
cd, fd = chart["$defs"], fleet["$defs"]

def strip_desc(obj):
    if isinstance(obj, dict):
        return {k: strip_desc(v) for k, v in obj.items() if k != "description"}
    if isinstance(obj, list):
        return [strip_desc(v) for v in obj]
    return obj

assert cd["slug"]["pattern"] == fd["slug"]["pattern"], "slug pattern drift"
assert cd["profile"]["enum"] == fd["profile"]["enum"], "profile enum drift"
assert cd["hostname"]["anyOf"][1]["pattern"] == fd["hostname"]["pattern"], "hostname pattern drift"
assert cd["semverish"]["pattern"] == fd["semverish"]["pattern"], "version pattern drift"
assert cd["digestImage"]["pattern"] == fleet["properties"]["pack"]["properties"]["image"]["pattern"], "digest pattern drift"
assert cd["moduleOptIn"] == fd["moduleOptIn"], "module opt-in drift"
assert cd["egress"]["properties"]["allowlistRef"]["pattern"] == fleet["properties"]["egress"]["properties"]["allowlistRef"]["pattern"]
for def_name in ("modelRef", "seatModel", "rosterAgent"):
    assert def_name in fd, f"fleet schema missing $defs.{def_name}"
    assert strip_desc(cd[def_name]) == strip_desc(fd[def_name]), f"$defs.{def_name} drift"
# Every fleet top-level key exists in the chart schema.
missing = [k for k in fleet["properties"] if k not in chart["properties"]]
assert not missing, f"fleet keys unknown to chart: {missing}"
for k in ("tenant", "pack", "budgets", "gateway", "pulse", "sidecar", "policy", "blockerLoop", "realm"):
    assert k in fleet["properties"], f"fleet schema missing {k}"
    cprops = chart["properties"][k]["properties"] if "properties" in chart["properties"][k] else chart["$defs"][chart["properties"][k]["$ref"].split("/")[-1]]["properties"]
    extra = [p for p in fleet["properties"][k]["properties"] if p not in cprops]
    assert not extra, f"{k}: fleet keys unknown to chart: {extra}"
# pack.roster must stay nullable with default null and identical item contract in both schemas.
c_roster = chart["properties"]["pack"]["properties"]["roster"]
f_roster = fleet["properties"]["pack"]["properties"]["roster"]
assert strip_desc(c_roster) == strip_desc(f_roster), f"pack.roster schema drift:\nchart={c_roster}\nfleet={f_roster}"
assert {"type": "null"} in f_roster.get("anyOf", []), f"fleet pack.roster must be nullable: {f_roster}"
assert f_roster.get("default") is None and "default" in f_roster, f"fleet pack.roster default must be null: {f_roster}"
# Hub registration passthrough contract (spokes/<slug>/hub-registration.yaml merged before values.yaml).
for rk in allow["rootKeys"]:
    assert rk in chart["properties"], f"chart schema missing registration root key {rk}"
    assert rk in fleet["properties"], f"fleet schema missing registration root key {rk}"
for rk in ("displayName", "agents", "realm", "contentRepos"):
    assert strip_desc(chart["properties"][rk]) == strip_desc(fleet["properties"][rk]), f"registration key {rk} drift between chart and fleet schemas"
for gk in allow["gatewayKeys"]:
    assert gk in chart["properties"]["gateway"]["properties"], f"chart schema missing gateway.{gk}"
    assert gk in fleet["properties"]["gateway"]["properties"], f"fleet schema missing gateway.{gk}"
    assert strip_desc(chart["properties"]["gateway"]["properties"][gk]) == strip_desc(fleet["properties"]["gateway"]["properties"][gk]), f"gateway.{gk} drift between chart and fleet schemas"
for name, schema in (("chart", chart), ("fleet", fleet)):
    gw = schema["properties"]["gateway"]["properties"]
    assert gw["policySet"]["const"] == allow["policySet"], f"{name}: gateway.policySet drift"
    assert gw["servers"]["items"]["enum"] == allow["servers"], f"{name}: gateway.servers enum drift"
    clients_enum = schema["properties"]["realm"]["properties"]["clients"]["items"]["properties"]["clientId"]["enum"]
    assert clients_enum == allow["clients"], f"{name}: realm.clients.clientId enum drift"
    ops_enum = schema["properties"]["contentRepos"]["items"]["properties"]["ops"]["items"]["enum"]
    assert ops_enum == allow["contentOps"], f"{name}: contentRepos.ops enum drift"
assert chart["properties"]["blockerLoop"]["properties"]["enabled"]["type"] == "boolean"
assert fleet["properties"]["blockerLoop"]["properties"]["enabled"]["type"] == "boolean"
assert chart["properties"]["signedAdoptionRelease"]["pattern"] == fleet["properties"]["signedAdoptionRelease"]["pattern"], "signedAdoptionRelease pattern drift"
print("schema consistency ok")
PY

# Representative fleet + registration files validate against both schemas when jsonschema is available.
if python3 -c 'import jsonschema, yaml' 2>/dev/null; then
python3 - "${CHART_DIR}/values.schema.json" "${REPO_DIR}/schemas/spoke-values.schema.json" <<'PY'
import copy, json, sys, yaml, jsonschema
chart, fleet = (json.load(open(p)) for p in sys.argv[1:3])

def validate_both(doc):
    jsonschema.validate(doc, fleet)
    # The ApplicationSet injects tenant.slug/tenant.profile before the chart sees the file.
    merged = copy.deepcopy(doc)
    merged["tenant"]["slug"] = "canary"
    merged["tenant"]["profile"] = doc["profile"]
    jsonschema.validate(merged, chart)

def reject_both(doc, label):
    for name, schema in (("fleet", fleet), ("chart", chart)):
        cand = copy.deepcopy(doc)
        if name == "chart":
            cand["tenant"]["slug"] = "canary"
            cand["tenant"]["profile"] = cand.get("profile", "standard")
        try:
            jsonschema.validate(cand, schema)
            raise SystemExit(f"{name} schema unexpectedly accepted {label}")
        except jsonschema.ValidationError:
            pass

sample = yaml.safe_load("""
profile: standard
tenant:
  hostname: canary.spokes.example.com
  gsaEmail: spoke-canary@example-project.iam.gserviceaccount.com
pack:
  name: spoke-base
  version: 1.2.3
  image: registry.example.com/axle/packs/spoke-base@sha256:0000000000000000000000000000000000000000000000000000000000000000
  roster:
    - id: main
      role: Primary Assistant
      tools: [read, write]
      model: litellm/default
      skills: [docs]
    - id: reviewer
      role: Code Reviewer
      tools: { allow: [read], deny: [exec] }
      model: { primary: litellm/gemini-2.5-pro, fallbacks: [litellm/default] }
budgets: { monthlyUsd: 250, softAlertPercent: 80, hardStop: true }
egress: { allowlistRef: default }
modules: { planka: { enabled: true, version: 1.0.0 } }
pulse: { enabled: true, hostname: canary-pulse.spokes.example.com, config: { featureFlags: { dashboards: true } } }
blockerLoop: { enabled: true }
""")
validate_both(sample)

# Nullable pack.roster (default unset / null) validates in both schemas.
null_roster = copy.deepcopy(sample)
null_roster["pack"]["roster"] = None
validate_both(null_roster)

# ApplicationSet merged registration + spoke values (pack.roster omitted or null, top-level
# agents and registration passthrough keys present) validates in both schemas.
reg_sample = yaml.safe_load("""
slug: canary
displayName: Canary Registration
profile: standard
tenant:
  hostname: canary.spokes.example.com
  displayName: Canary Spoke
  gsaEmail: spoke-canary@example-project.iam.gserviceaccount.com
pack:
  name: spoke-base
  version: 1.2.3
  image: registry.example.com/axle/packs/spoke-base@sha256:0000000000000000000000000000000000000000000000000000000000000000
  roster: null
agents:
  - id: main
    role: Primary Assistant
    tools: [read, write]
    model: litellm/default
    skills: [docs]
  - id: reviewer
    role: Code Reviewer
    tools: { allow: [read], deny: [exec] }
    model: { primary: litellm/gemini-2.5-pro, fallbacks: [litellm/default] }
gateway:
  policySet: default
  servers: [planka, serpapi]
  personas: [main, reviewer]
  rateLimitPerMinute: 120
  replicas: 1
realm:
  displayName: Canary Realm
  clients:
    - clientId: pulse
      audiences: [axle-pulse]
      redirectUris: ["https://canary-pulse.spokes.example.com/*"]
      webOrigins: ["https://canary-pulse.spokes.example.com"]
  identityProviders:
    - alias: google
      providerId: google
      enabled: true
      trustEmail: true
      hostedDomain: example.com
  groupMembers:
    hub-admins: ["admin@example.com"]
contentRepos:
  - repo: example-org/canary-content
    paths: ["wiki/**"]
    ops: [fetch, write]
    wikiReviewer: reviewer
budgets: { monthlyUsd: 250 }
egress: { allowlistRef: default }
""")
validate_both(reg_sample)
reg_omitted_roster = copy.deepcopy(reg_sample)
del reg_omitted_roster["pack"]["roster"]
validate_both(reg_omitted_roster)
reg_null_agents = copy.deepcopy(reg_omitted_roster)
reg_null_agents["agents"] = None
validate_both(reg_null_agents)

# Invalid pack.roster, top-level agents, and registration passthrough values fail both schemas.
negatives = [
    ("invalid pack.roster id", {"pack": {**sample["pack"], "roster": [{"id": "Invalid!", "role": "Assistant"}]}}),
    ("invalid pack.roster model ref", {"pack": {**sample["pack"], "roster": [{"id": "main", "role": "Assistant", "model": "default"}]}}),
    ("empty agents list", {"agents": []}),
    ("invalid agents id", {"agents": [{"id": "Invalid!", "role": "Assistant"}]}),
    ("invalid agents model ref", {"agents": [{"id": "main", "role": "Assistant", "model": "default"}]}),
    ("unknown agents key", {"agents": [{"id": "main", "role": "Assistant", "extra": True}]}),
    ("empty displayName", {"displayName": ""}),
    ("custom gateway.policySet", {"gateway": {"policySet": "custom", "servers": ["planka"]}}),
    ("business gateway.servers", {"gateway": {"policySet": "default", "servers": ["gmail"]}}),
    ("out-of-range gateway.rateLimitPerMinute", {"gateway": {"rateLimitPerMinute": 0}}),
    ("unknown realm key", {"realm": {"unknownKey": True}}),
    ("unknown realm clientId", {"realm": {"clients": [{"clientId": "unknown-client"}]}}),
    ("unknown contentRepos op", {"contentRepos": [{"repo": "example-org/canary-content", "paths": ["wiki/**"], "ops": ["delete"]}]}),
]
for label, patch in negatives:
    bad = copy.deepcopy(reg_omitted_roster)
    bad.update(patch)
    reject_both(bad, label)

for bad in ({"profile": "gold"}, {"tenant": {"hostname": "x", "slug": "Bad"}}, {"images": {"gateway": "x@sha256:0"}}, {"blockerLoop": {"enabled": "true"}}, {"blockerLoop": {"unknown": True}}):
    s = dict(sample); s.update(bad)
    try:
        jsonschema.validate(s, fleet); raise SystemExit(f"fleet schema accepted {bad}")
    except jsonschema.ValidationError:
        pass
print("sample fleet + registration values validate; negatives rejected")
PY
else
  echo "note: python jsonschema not installed; sample validation skipped"
fi
if [ -n "${HELM}" ] && "${HELM}" version --short >/dev/null 2>&1; then
  render --set tenant.slug=canary --set blockerLoop.enabled=true >/dev/null
fi
pass
