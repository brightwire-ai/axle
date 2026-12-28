#!/usr/bin/env bash
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT
for mode in absent enabled disabled uninstall legacy; do
  args=()
  expected=false
  if [ "$mode" != absent ] && [ "$mode" != legacy ]; then
    args+=(--set 'modules[0].name=site' --set 'modules[0].enabled=true')
  fi
  case "$mode" in
    enabled) expected=true ;;
    legacy) expected=true; args+=(--set modules.site.enabled=true) ;;
    disabled) args+=(--set 'modules[0].enabled=false') ;;
    uninstall) args+=(--set 'modules[0].state=uninstall') ;;
  esac
  render "${args[@]}" > "$out"
  python3 - "$out" "$expected" <<'PY'
import sys,yaml
objects=list(yaml.safe_load_all(open(sys.argv[1])))
d=next(o for o in objects if o and o.get('kind')=='Deployment' and o['metadata']['name']=='gateway')
spec=d['spec']['template']['spec']
s=next(c for c in spec['containers']+spec.get('initContainers',[]) if c['name']=='sidecar')
e=next(e for e in s['env'] if e['name']=='AXLE_WEBSITE_MODULE_ENABLED')
assert e['value']==sys.argv[2], e
PY
done
pass
