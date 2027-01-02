#!/usr/bin/env bash
# The shared Pulse image renders as a spoke by default and as a hub console
# only when both the hub chart mode and Pulse hub profile are selected.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
trap 'rm -f "$out"' EXIT
render --set tenant.slug=hub --set hub.enabled=true --set pulse.enabled=true \
  --set pulse.profile=hub --set pulse.hostname=pulse.example.test \
  --set pulse.secrets.controlApiRemoteKey=CONTROL_API_TOKEN_PULSE \
  --set pulse.config.realm=hub --set pulse.config.adminGroup=hub-admins \
  --set pulse.config.viewerGroup=hub-viewers --set pulse.identity.gsaEmail=hub-pulse@example-project.iam.gserviceaccount.com > "$out"
python3 - "$out" <<'PY'
import sys,yaml
docs=[d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
def obj(kind,name): return next(d for d in docs if d['kind']==kind and d['metadata']['name']==name)
cfg=obj('ConfigMap','pulse-config')['data']
assert cfg['PULSE_MODE']=='hub',cfg
assert cfg['PULSE_PROFILE']=='hub',cfg
assert cfg['KEYCLOAK_REALM']=='hub',cfg
assert cfg['PULSE_ADMIN_GROUP']=='hub-admins',cfg
assert cfg['PULSE_VIEWER_GROUP']=='hub-viewers',cfg
assert cfg['PULSE_SESSION_IDLE_SECONDS']=='43200',cfg
assert cfg['PULSE_SESSION_MAX_SECONDS']=='86400',cfg
assert obj('ServiceAccount','pulse')['metadata']['annotations']['iam.gke.io/gcp-service-account']=='hub-pulse@example-project.iam.gserviceaccount.com'
assert obj('Deployment','pulse')['metadata']['namespace']=='hub'
secret=obj('ExternalSecret','pulse-secrets')['spec']['data']
assert next(x for x in secret if x['secretKey']=='CONTROL_API_TOKEN')['remoteRef']['key']=='platform--hub-agents--CONTROL_API_TOKEN_PULSE'
PY

render --set tenant.slug=sample --set pulse.enabled=true > "$out"
python3 - "$out" <<'PY'
import sys,yaml
docs=[d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cfg=next(d for d in docs if d['kind']=='ConfigMap' and d['metadata']['name']=='pulse-config')['data']
assert cfg['PULSE_MODE']=='spoke',cfg
assert cfg['PULSE_ADMIN_GROUP']=='pulse-admins',cfg
assert 'PULSE_SESSION_IDLE_SECONDS' not in cfg, cfg
assert 'PULSE_SESSION_MAX_SECONDS' not in cfg, cfg
PY
if render --set tenant.slug=sample --set pulse.enabled=true --set pulse.config.sessionIdleSeconds=3600 > "$out" 2>&1; then
  fail "spoke pulse.config.sessionIdleSeconds must fail render"
fi

# checksum/config hashes the rendered pulse-config data: a hostname change (or anything else envFrom reads) must
# roll the pod, while a re-render with the same values keeps it.
checksum() {
  render "$@" | python3 -c '
import sys,yaml
d=next(d for d in yaml.safe_load_all(sys.stdin) if d and d["kind"]=="Deployment" and d["metadata"]["name"]=="pulse")
print(d["spec"]["template"]["metadata"]["annotations"]["checksum/config"])'
}
hub=(--set tenant.slug=hub --set hub.enabled=true --set pulse.enabled=true --set pulse.profile=hub --set pulse.config.realm=hub)
a=$(checksum "${hub[@]}" --set pulse.hostname=pulse.example.test)
b=$(checksum "${hub[@]}" --set pulse.hostname=pulse.example.test)
c=$(checksum "${hub[@]}" --set pulse.hostname=hub-pulse.example.test)
d=$(checksum "${hub[@]}" --set pulse.hostname=pulse.example.test --set platform.controlApi.url=http://other.example.test)
[ -n "$a" ] || fail "pulse pod template has no checksum/config"
assert_eq "$b" "$a" "checksum/config is stable for the same values"
[ "$c" != "$a" ] || fail "a hostname change did not change checksum/config"
[ "$d" != "$a" ] || fail "a Control API URL change did not change checksum/config"

if render --set tenant.slug=sample --set pulse.enabled=true --set pulse.profile=hub > "$out" 2>&1; then
  fail "hub Pulse profile rendered outside hub mode"
fi
render "${hub[@]}" --set pulse.config.sessionIdleSeconds=3600 --set pulse.config.sessionMaxSeconds=14400 > "$out"
python3 - "$out" <<'PY'
import sys,yaml
docs=[d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cfg=next(d for d in docs if d['kind']=='ConfigMap' and d['metadata']['name']=='pulse-config')['data']
assert cfg['PULSE_SESSION_IDLE_SECONDS']=='3600',cfg
assert cfg['PULSE_SESSION_MAX_SECONDS']=='14400',cfg
PY
if render "${hub[@]}" --set pulse.config.sessionIdleSeconds=7200 --set pulse.config.sessionMaxSeconds=3600 > "$out" 2>&1; then
  fail "pulse sessionMaxSeconds < sessionIdleSeconds must fail render"
fi
if render "${hub[@]}" --set pulse.config.sessionIdleSeconds=60 > "$out" 2>&1; then
  fail "pulse sessionIdleSeconds < 300 must fail render"
fi
pass
