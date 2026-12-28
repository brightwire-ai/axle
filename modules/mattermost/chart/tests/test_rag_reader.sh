#!/usr/bin/env bash
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); trap 'rm -f "$out"' EXIT
render > "$out"
assert_not_grep 'axle.dev/mcp-server: mattermost' "$out" 'reader ingress is off by default'
render --set agentTools.mcpReaderIngress.enabled=true > "$out"
python3 - "$out" <<'PY'
import sys,yaml
n=next(x for x in yaml.safe_load_all(open(sys.argv[1])) if x and x.get('kind')=='NetworkPolicy' and x['metadata']['name']=='module-mattermost-ingress')
r=next(r for r in n['spec']['ingress'] if any(p.get('podSelector',{}).get('matchLabels',{}).get('axle.dev/mcp-server')=='mattermost' for p in r['from']))
assert r['from']==[{'namespaceSelector':{'matchLabels':{'kubernetes.io/metadata.name':'platform'}},'podSelector':{'matchLabels':{'axle.dev/mcp-server':'mattermost'}}}]
assert r['ports']==[{'port':8065,'protocol':'TCP'}]
PY
pass
