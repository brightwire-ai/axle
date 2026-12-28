#!/usr/bin/env bash
# Website review (docs/plan/pulse-website-review-plan.md 2.4, WR07): the flag reaches Pulse as
# FEATURE_WEBSITE_REVIEW and pulse.config.website.pageGroups as WEBSITE_PAGE_GROUPS (JSON).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
vals=$(mktemp)
cfg() { sed -n '/^kind: ConfigMap/,/^---/p' "$out" | awk '/^  name: pulse-config$/{p=1} p'; }

# Default: no page groups rendered, no website flag.
render --set pulse.enabled=true --set pulse.hostname=pulse.example.com > "$out"
! cfg | grep -q 'WEBSITE_PAGE_GROUPS' || fail "no WEBSITE_PAGE_GROUPS without page groups"
! cfg | grep -q 'FEATURE_WEBSITE_REVIEW' || fail "website review flag is not on by default"

cat > "$vals" <<'YAML'
modules:
  site:
    enabled: true
pulse:
  enabled: true
  hostname: pulse.example.com
  config:
    featureFlags:
      websiteReview: true
    serviceUrls:
      site: https://www.example.com
    website:
      pageGroups:
        - id: learn
          label: Learning Hub
          glob: "site/pages/learn/**"
YAML
render -f "$vals" > "$out"
assert_grep 'FEATURE_WEBSITE_REVIEW: "true"' <(cfg) "websiteReview flag rendered"
assert_grep 'SITE_URL: "https://www.example.com"' <(cfg) "site link-out rendered"
line=$(cfg | grep 'WEBSITE_PAGE_GROUPS:')
[ -n "$line" ] || fail "WEBSITE_PAGE_GROUPS rendered"
json=$(printf '%s\n' "$line" | python3 -c 'import sys,yaml; print(yaml.safe_load(sys.stdin.read())["WEBSITE_PAGE_GROUPS"])')
got=$(printf '%s' "$json" | python3 -c 'import sys,json; g=json.load(sys.stdin); print(g[0]["id"], g[0]["label"], g[0]["glob"], len(g))')
assert_eq "$got" "learn Learning Hub site/pages/learn/** 1" "WEBSITE_PAGE_GROUPS is the page group list as JSON"

# The values schema refuses a malformed group.
printf 'pulse:\n  enabled: true\n  config:\n    website:\n      pageGroups:\n        - id: Learn Hub\n          label: x\n          glob: "site/pages/**"\n' > "$vals"
! "${HELM}" template t "$CHART_DIR" -f "$vals" >/dev/null 2>&1 || fail "invalid page group id must be rejected"
printf 'pulse:\n  enabled: true\n  config:\n    website:\n      pageGroups:\n        - id: learn\n          label: x\n          glob: "/etc/**"\n' > "$vals"
! "${HELM}" template t "$CHART_DIR" -f "$vals" >/dev/null 2>&1 || fail "a glob outside site/ must be rejected"
pass
