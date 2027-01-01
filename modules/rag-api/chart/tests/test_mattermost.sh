#!/usr/bin/env bash
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); trap 'rm -f "$out"' EXIT
render > "$out"
assert_not_grep 'name: rag-connector-mattermost' "$out" 'Mattermost is off by default'
! render --set connectors.mattermost.enabled=true >/dev/null 2>&1 || fail 'Mattermost needs full-audience approval'
! render --set connectors.mattermost.enabled=true --set connectors.mattermost.fullAudienceApproved=true >/dev/null 2>&1 || fail 'Mattermost needs exact channel ids'
args=(--set connectors.mattermost.enabled=true --set connectors.mattermost.fullAudienceApproved=true --set 'connectors.mattermost.channels[0]=aaaaaaaaaaaaaaaaaaaaaaaaaa')
render "${args[@]}" > "$out"
python3 - "$out" <<'PY'
import json,sys,yaml
objects=list(yaml.safe_load_all(open(sys.argv[1])))
j=next(o for o in objects if o and o.get('kind')=='CronJob' and o['metadata']['name']=='rag-connector-mattermost')
e={v['name']:v for v in j['spec']['jobTemplate']['spec']['template']['spec']['containers'][0]['env']}
assert e['RAG_SOURCES']['value']=='mattermost'
assert e['MATTERMOST_FULL_AUDIENCE_APPROVED']['value']=='true'
assert json.loads(e['MATTERMOST_CHANNELS_JSON']['value'])==['a'*26]
assert e['MATTERMOST_RECONCILE_DELETED']['value']=='false'
assert e['RAG_RECONCILE_DRY_RUN']['value']=='false'
assert 'BOT_TOKEN' not in e
assert any(o and o.get('kind')=='ExternalSecret' and o['metadata']['name'].endswith('-connectors') for o in objects)
PY
render "${args[@]}" --set connectors.mattermost.reconcileDeleted=true --set connectors.reconcileDryRun=true > "$out"
python3 - "$out" <<'PY'
import sys,yaml
objects=list(yaml.safe_load_all(open(sys.argv[1])))
j=next(o for o in objects if o and o.get('kind')=='CronJob' and o['metadata']['name']=='rag-connector-mattermost')
e={v['name']:v for v in j['spec']['jobTemplate']['spec']['template']['spec']['containers'][0]['env']}
assert e['MATTERMOST_RECONCILE_DELETED']['value']=='true'
assert e['RAG_RECONCILE_DRY_RUN']['value']=='true'
PY
! render "${args[@]}" --set connectors.mattermost.reconcileDeleted=maybe >/dev/null 2>&1 || fail 'non-boolean mattermost.reconcileDeleted must fail schema'
! render "${args[@]}" --set 'connectors.mattermost.channels[0]=*' >/dev/null 2>&1 || fail 'wildcard must fail'
pass
