#!/usr/bin/env bash
# Hub Pulse tenant deep links (HP16.1): pulse.config.tenantLinks reaches Pulse as PULSE_TENANT_LINKS (JSON), never as
# <ID>_URL service link-outs, and the values schema refuses a template that is not https or has no {slug}.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
vals=$(mktemp)
trap 'rm -f "$out" "$vals"' EXIT
cfg() { sed -n '/^kind: ConfigMap/,/^---/p' "$out" | awk '/^  name: pulse-config$/{p=1} p'; }

# Default: nothing rendered.
render --set pulse.enabled=true --set pulse.hostname=pulse.example.com > "$out"
! cfg | grep -q 'PULSE_TENANT_LINKS' || fail "no PULSE_TENANT_LINKS without templates"

cat > "$vals" <<'YAML'
pulse:
  enabled: true
  hostname: pulse.example.com
  config:
    tenantLinks:
      pulse: "https://{slug}-pulse.example.com"
      boards: "https://{slug}-boards.example.com"
      threads: "https://{slug}-threads.example.com"
YAML
render -f "$vals" > "$out"
line=$(cfg | grep 'PULSE_TENANT_LINKS:')
[ -n "$line" ] || fail "PULSE_TENANT_LINKS rendered"
got=$(printf '%s\n' "$line" | python3 -c 'import sys,yaml,json; d=json.loads(yaml.safe_load(sys.stdin.read())["PULSE_TENANT_LINKS"]); print(d["pulse"], d["boards"], d["threads"], len(d))')
assert_eq "$got" "https://{slug}-pulse.example.com https://{slug}-boards.example.com https://{slug}-threads.example.com 3" "PULSE_TENANT_LINKS is the template map as JSON"
! cfg | grep -q 'TENANT_LINKS_URL\|{slug}.*_URL:' || fail "tenant link templates must not become service URLs"
! cfg | grep -E '^  [A-Z_]+_URL:' | grep -q '{slug}' || fail "no <ID>_URL carries a {slug} template"

# The values schema refuses an http template, one without {slug}, and an unknown key.
for bad in 'pulse: "http://{slug}-pulse.example.com"' 'boards: "https://boards.example.com"' 'chat: "https://{slug}-chat.example.com"' 'threads: "https://{slug}-threads.example.com?x=1"'; do
  printf 'pulse:\n  enabled: true\n  config:\n    tenantLinks:\n      %s\n' "$bad" > "$vals"
  ! "${HELM}" template t "$CHART_DIR" -f "$vals" >/dev/null 2>&1 || fail "tenantLinks must reject: $bad"
done
pass
