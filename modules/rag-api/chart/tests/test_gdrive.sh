#!/usr/bin/env bash
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); trap 'rm -f "$out"' EXIT
render > "$out"
assert_not_grep 'name: rag-connector-gdrive' "$out" 'Drive is off by default'

# Unset/null: existing tenants keep indexing; the env var is omitted.
render --set connectors.gdrive.enabled=true > "$out"
python3 - "$out" <<'PY'
import sys, yaml
objects = list(yaml.safe_load_all(open(sys.argv[1])))
j = next(o for o in objects if o and o.get('kind') == 'CronJob' and o['metadata']['name'] == 'rag-connector-gdrive')
e = {v['name']: v for v in j['spec']['jobTemplate']['spec']['template']['spec']['containers'][0]['env']}
assert e['RAG_SOURCES']['value'] == 'gdrive'
assert 'GDRIVE_FULL_AUDIENCE_APPROVED' not in e
PY

render --set connectors.gdrive.enabled=true --set connectors.gdrive.fullAudienceApproved=true > "$out"
python3 - "$out" <<'PY'
import sys, yaml
objects = list(yaml.safe_load_all(open(sys.argv[1])))
j = next(o for o in objects if o and o.get('kind') == 'CronJob' and o['metadata']['name'] == 'rag-connector-gdrive')
e = {v['name']: v for v in j['spec']['jobTemplate']['spec']['template']['spec']['containers'][0]['env']}
assert e['GDRIVE_FULL_AUDIENCE_APPROVED']['value'] == 'true'
PY

render --set connectors.gdrive.enabled=true --set connectors.gdrive.fullAudienceApproved=false > "$out"
python3 - "$out" <<'PY'
import sys, yaml
objects = list(yaml.safe_load_all(open(sys.argv[1])))
j = next(o for o in objects if o and o.get('kind') == 'CronJob' and o['metadata']['name'] == 'rag-connector-gdrive')
e = {v['name']: v for v in j['spec']['jobTemplate']['spec']['template']['spec']['containers'][0]['env']}
assert e['GDRIVE_FULL_AUDIENCE_APPROVED']['value'] == 'false'
PY

! render --set connectors.gdrive.enabled=true --set-string connectors.gdrive.fullAudienceApproved=maybe >/dev/null 2>&1 || fail 'Drive fullAudienceApproved must be true, false, or unset'
pass
