#!/usr/bin/env bash
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); trap 'rm -f "$out"' EXIT
render > "$out"
assert_not_grep 'name: rag-connector-teams' "$out" 'Teams is off by default'
! render --set connectors.teams.enabled=true >/dev/null 2>&1 || fail 'Teams requires full-audience approval'
! render --set connectors.teams.enabled=true --set connectors.teams.fullAudienceApproved=true >/dev/null 2>&1 || fail 'Teams requires explicit channel ids'
args=(--set connectors.teams.enabled=true --set connectors.teams.fullAudienceApproved=true --set 'connectors.teams.channels[0].team_id=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' --set 'connectors.teams.channels[0].channel_id=19:public@thread.tacv2')
render "${args[@]}" > "$out"
python3 - "$out" <<'PY'
import json, sys, yaml
objects = list(yaml.safe_load_all(open(sys.argv[1])))
j = next(o for o in objects if o and o.get('kind') == 'CronJob' and o['metadata']['name'] == 'rag-connector-teams')
e = {v['name']: v for v in j['spec']['jobTemplate']['spec']['template']['spec']['containers'][0]['env']}
assert e['RAG_SOURCES']['value'] == 'teams'
assert e['TEAMS_FULL_AUDIENCE_APPROVED']['value'] == 'true'
assert json.loads(e['TEAMS_CHANNELS_JSON']['value']) == [{'team_id': 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'channel_id': '19:public@thread.tacv2'}]
assert e['TEAMS_RECONCILE_DELETED']['value'] == 'false'
assert e['RAG_RECONCILE_DRY_RUN']['value'] == 'false'
assert e['CONTROL_API_TOKEN']['valueFrom']['secretKeyRef']['name'].endswith('-connectors')
assert not any('CLIENT_SECRET' in k or 'ACTOR' in k for k in e)
assert any(o and o.get('kind') == 'ExternalSecret' and o['metadata']['name'].endswith('-connectors') for o in objects)
PY
render "${args[@]}" --set connectors.teams.reconcileDeleted=true --set connectors.reconcileDryRun=true > "$out"
python3 - "$out" <<'PY'
import sys, yaml
objects = list(yaml.safe_load_all(open(sys.argv[1])))
j = next(o for o in objects if o and o.get('kind') == 'CronJob' and o['metadata']['name'] == 'rag-connector-teams')
e = {v['name']: v for v in j['spec']['jobTemplate']['spec']['template']['spec']['containers'][0]['env']}
assert e['TEAMS_RECONCILE_DELETED']['value'] == 'true'
assert e['RAG_RECONCILE_DRY_RUN']['value'] == 'true'
PY
! render "${args[@]}" --set connectors.teams.reconcileDeleted=maybe >/dev/null 2>&1 || fail 'non-boolean teams.reconcileDeleted must fail schema'
! render "${args[@]}" --set 'connectors.teams.channels[0].channel_id=*' >/dev/null 2>&1 || fail 'wildcard channel must fail'
render "${args[@]}" --set module.enabled=false > "$out"
assert_grep 'suspend: true' "$out" 'Teams suspends with the module'
pass
