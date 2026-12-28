#!/usr/bin/env bash
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT
render > "$out"
assert_grep 'app.kubernetes.io/name: mcp-sign' "$out" 'only the Sign MCP pod identity admitted'
python3 - "$out" <<'PYTEST'
import sys, yaml
p = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("metadata", {}).get("name") == "module-documenso-ingress")
peers = [peer for rule in p["spec"]["ingress"] for peer in rule["from"]]
sign = next(peer for peer in peers if peer.get("podSelector", {}).get("matchLabels", {}).get("app.kubernetes.io/name") == "mcp-sign")
assert sign["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"] == "platform"
PYTEST
assert_grep 'port: 3000'  "$out" 'Documenso API port'
render --set agentTools.mcpServer= > "$out"
assert_not_grep 'app.kubernetes.io/name: mcp-sign' "$out" 'empty MCP server disables agent ingress'
pass
render --set agentTools.draftPdf.enabled=true --set agentTools.draftPdf.image=example.test/mcp-sign@sha256:"$(printf 'a%.0s' {1..64})" --set-string agentTools.draftPdf.gatewayPublicKeyPem=test-public-key > "$out"
python3 - "$out" <<'PYTEST'
import sys,yaml
v=[d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
d=next(d for d in v if d['kind']=='Deployment')
c=next(c for c in d['spec']['template']['spec']['containers'] if c['name']=='draft-pdf')
assert c['command']==['node','/app/dist/repair.js']
assert any(e['name']=='PGPASSWORD' and 'valueFrom' in e for e in c['env'])
n=next(d for d in v if d['kind']=='NetworkPolicy' and d['metadata']['name']=='module-documenso-ingress')
r=next(r for r in n['spec']['ingress'] if any(p.get('podSelector',{}).get('matchLabels',{}).get('app.kubernetes.io/name')=='mcp-sign' for p in r['from']))
assert {p['port'] for p in r['ports']}=={3000,8081}
assert all(not any(p['port']==8081 for p in rule['ports']) for rule in n['spec']['ingress'] if rule is not r)
PYTEST
render --set uploads.transport=database --set agentTools.draftPdf.enabled=true --set agentTools.draftPdf.image=example.test/mcp-sign@sha256:"$(printf 'a%.0s' {1..64})" --set-string agentTools.draftPdf.gatewayPublicKeyPem=test-public-key > "$out"
python3 - "$out" <<'PYTEST'
import sys,yaml
d=next(x for x in yaml.safe_load_all(open(sys.argv[1])) if x and x['kind']=='Deployment')
c=next(c for c in d['spec']['template']['spec']['containers'] if c['name']=='draft-pdf')
e={v['name']:v for v in c['env']}
assert e['SIGN_REPAIR_STORAGE']['value']=='database'
assert 'S3_ACCESS_KEY_ID' not in e and 'S3_SECRET_ACCESS_KEY' not in e
PYTEST
