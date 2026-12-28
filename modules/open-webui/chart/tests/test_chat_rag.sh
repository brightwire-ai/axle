#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
base="$(mktemp)"; enabled="$(mktemp)"
trap 'rm -f "$base" "$enabled"' EXIT
render > "$base"
render --set rag.enabled=true > "$enabled"
python3 - "$base" "$enabled" <<'CHECK'
import sys,yaml
for path,expected in [(sys.argv[1],0),(sys.argv[2],1)]:
    docs=[d for d in yaml.safe_load_all(open(path)) if d]
    policy=next(d for d in docs if d['kind']=='NetworkPolicy' and d['metadata']['name']=='module-open-webui-egress')
    matches=[]
    for rule in policy['spec']['egress']:
        for p in rule.get('to',[]):
            if p.get('podSelector',{}).get('matchLabels',{}).get('axle.dev/module')=='rag-api':
                assert 'namespaceSelector' not in p and 'ipBlock' not in p
                assert p['podSelector']['matchLabels']['axle.dev/component']=='rag-api'
                assert rule['ports']==[{'port':8100,'protocol':'TCP'}]
                matches.append(p)
    assert len(matches)==expected,(path,matches)
CHECK
pass
