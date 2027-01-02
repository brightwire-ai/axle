#!/usr/bin/env bash
# Opt-in gateway session isolation. Default off: the rendered manifests stay
# free of the isolation env flags. Each flag, when true, sets its env var to 1
# on every container that already receives gateway.extraEnv. extraEnv must not
# set the same names. Schema rejects non-booleans.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
vals=$(mktemp)
err=$(mktemp)
trap 'rm -f "$out" "$vals" "$err"' EXIT

hub_args=(
  --set tenant.slug=hub --set hub.enabled=true
  --set tenant.gsaEmail=hub-gateway@example-project.iam.gserviceaccount.com
  --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1
  --set secrets.cluster.projectId=example-project
  --set sidecar.identity.workloadPool=example-project.svc.id.goog
  --set 'secrets.extra[0]=MM_BOT_TOKEN_MAIN'
)

# Count env entries named $2 in container $3 of the rendered gateway Deployment.
count_env() {
  python3 - "$1" "$2" "$3" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
containers = list(spec.get("initContainers") or []) + list(spec.get("containers") or [])
want = sys.argv[3]
found = [c for c in containers if c.get("name") == want]
if not found:
    raise SystemExit(f"container {want} not found")
n = 0
for env in found[0].get("env") or []:
    if env.get("name") == sys.argv[2]:
        if str(env.get("value")) != "1":
            raise SystemExit(f"{want} {sys.argv[2]} value {env.get('value')!r} is not 1")
        n += 1
print(n)
PY
}

assert_flag_sites() {
  local file=$1 name=$2 expect=$3
  local migrate gateway
  migrate=$(count_env "$file" "$name" agent-db-migrate)
  gateway=$(count_env "$file" "$name" gateway)
  assert_eq "$migrate" "$expect" "$name on agent-db-migrate"
  assert_eq "$gateway" "$expect" "$name on gateway"
}

# Default spoke and hub renders omit both flags.
render > "$out"
assert_not_grep 'AXLE_SESSION_TOOL_ISOLATION' "$out" "default spoke render omits session-tool isolation"
assert_not_grep 'AXLE_MEMORY_SESSION_ISOLATION' "$out" "default spoke render omits memory-session isolation"
cp "$out" "$vals.spoke-default"

render "${hub_args[@]}" > "$out"
assert_not_grep 'AXLE_SESSION_TOOL_ISOLATION' "$out" "default hub render omits session-tool isolation"
assert_not_grep 'AXLE_MEMORY_SESSION_ISOLATION' "$out" "default hub render omits memory-session isolation"
cp "$out" "$vals.hub-default"

# Explicit false matches the default render byte for byte.
render --set gateway.sessionIsolation.sessionTools=false \
  --set gateway.sessionIsolation.memorySessions=false > "$out"
cmp -s "$vals.spoke-default" "$out" || fail "explicit false changed the default spoke render"

render "${hub_args[@]}" --set gateway.sessionIsolation.sessionTools=false \
  --set gateway.sessionIsolation.memorySessions=false > "$out"
cmp -s "$vals.hub-default" "$out" || fail "explicit false changed the default hub render"

# Each flag renders independently on both extraEnv sites.
render --set gateway.sessionIsolation.sessionTools=true > "$out"
assert_flag_sites "$out" AXLE_SESSION_TOOL_ISOLATION 1
assert_flag_sites "$out" AXLE_MEMORY_SESSION_ISOLATION 0

render --set gateway.sessionIsolation.memorySessions=true > "$out"
assert_flag_sites "$out" AXLE_SESSION_TOOL_ISOLATION 0
assert_flag_sites "$out" AXLE_MEMORY_SESSION_ISOLATION 1

render --set gateway.sessionIsolation.sessionTools=true \
  --set gateway.sessionIsolation.memorySessions=true > "$out"
assert_flag_sites "$out" AXLE_SESSION_TOOL_ISOLATION 1
assert_flag_sites "$out" AXLE_MEMORY_SESSION_ISOLATION 1

render "${hub_args[@]}" --set gateway.sessionIsolation.sessionTools=true \
  --set gateway.sessionIsolation.memorySessions=true > "$out"
assert_flag_sites "$out" AXLE_SESSION_TOOL_ISOLATION 1
assert_flag_sites "$out" AXLE_MEMORY_SESSION_ISOLATION 1

# extraEnv must not set the same names.
if render --set 'gateway.extraEnv[0].name=AXLE_SESSION_TOOL_ISOLATION' \
  --set 'gateway.extraEnv[0].value=1' > /dev/null 2>"$err"; then
  fail "extraEnv AXLE_SESSION_TOOL_ISOLATION must fail rendering"
fi
grep -q 'gateway.sessionIsolation' "$err" || fail "session-tool extraEnv refusal must name gateway.sessionIsolation: $(cat "$err")"

if render --set 'gateway.extraEnv[0].name=AXLE_MEMORY_SESSION_ISOLATION' \
  --set 'gateway.extraEnv[0].value=0' > /dev/null 2>"$err"; then
  fail "extraEnv AXLE_MEMORY_SESSION_ISOLATION must fail rendering"
fi
grep -q 'gateway.sessionIsolation' "$err" || fail "memory-session extraEnv refusal must name gateway.sessionIsolation: $(cat "$err")"

# Schema rejects non-booleans.
cat > "$vals" <<'YAML'
gateway:
  sessionIsolation:
    sessionTools: "true"
YAML
if render -f "$vals" > /dev/null 2>"$err"; then
  fail "non-boolean sessionTools accepted"
fi
grep -qiE 'sessionTools|boolean|schema' "$err" || fail "non-boolean sessionTools refusal: $(cat "$err")"

cat > "$vals" <<'YAML'
gateway:
  sessionIsolation:
    memorySessions: 1
YAML
if render -f "$vals" > /dev/null 2>"$err"; then
  fail "non-boolean memorySessions accepted"
fi
grep -qiE 'memorySessions|boolean|schema' "$err" || fail "non-boolean memorySessions refusal: $(cat "$err")"

# Fleet schema, when present, accepts the opt-in booleans and rejects strings.
if python3 -c 'import jsonschema, yaml' 2>/dev/null; then
python3 - "${CHART_DIR}/values.schema.json" "${REPO_DIR}/schemas/spoke-values.schema.json" <<'PY'
import json, sys, jsonschema
chart, fleet = (json.load(open(p)) for p in sys.argv[1:3])
good = {"gateway": {"sessionIsolation": {"sessionTools": True, "memorySessions": False}}}
jsonschema.validate(good, chart)
# Fleet files may set the same keys once the chart schema admits them.
fleet_gateway = fleet.get("properties", {}).get("gateway", {}).get("properties", {})
assert "sessionIsolation" in fleet_gateway, "fleet schema must admit gateway.sessionIsolation"
jsonschema.validate(
    {
        "profile": "standard",
        "tenant": {"hostname": "example.spokes.example.com"},
        "pack": {
            "name": "spoke-base",
            "version": "1.2.3",
            "image": "registry.example.com/axle/packs/spoke-base@sha256:" + ("0" * 64),
        },
        "gateway": {"sessionIsolation": {"sessionTools": False, "memorySessions": True}},
    },
    fleet,
)
for schema, label in ((chart, "chart"), (fleet, "fleet")):
    try:
        jsonschema.validate({"gateway": {"sessionIsolation": {"sessionTools": "true"}}}, schema)
    except jsonschema.ValidationError:
        pass
    else:
        raise SystemExit(f"{label} schema accepted non-boolean sessionTools")
print("sessionIsolation schema ok")
PY
fi

pass
