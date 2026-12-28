#!/usr/bin/env bash
# Stale-draft sweeper env: off unless controlApi.staleDrafts.enabled; dryRun defaults true;
# explicit repos, exemptLabels, warnDays, closeDays, and intervalSeconds render when set.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT
base=(
  --set controlApi.enabled=true
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.db.host=10.0.0.5
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test
)
render "${base[@]}" > "$out"
assert_not_grep 'STALE_DRAFT_' "$out" "sweeper off by default"

render "${base[@]}" --set controlApi.staleDrafts.enabled=true > "$out"
assert_grep 'name: STALE_DRAFT_ENABLED' "$out" "sweeper on"
grep -A1 'name: STALE_DRAFT_ENABLED' "$out" | grep -q '"true"' || fail "STALE_DRAFT_ENABLED is true"
assert_grep 'name: STALE_DRAFT_DRY_RUN' "$out" "dry-run rendered by default"
grep -A1 'name: STALE_DRAFT_DRY_RUN' "$out" | grep -q '"true"' || fail "STALE_DRAFT_DRY_RUN defaults true"
assert_not_grep 'STALE_DRAFT_(REPOS|WARN_DAYS|CLOSE_DAYS|INTERVAL_SECONDS|EXEMPT_LABELS)' "$out" "optional knobs stay unset when empty"

render "${base[@]}" \
  --set controlApi.staleDrafts.enabled=true \
  --set controlApi.staleDrafts.dryRun=false \
  --set 'controlApi.staleDrafts.repos[0]=example-org/repo-a' \
  --set 'controlApi.staleDrafts.repos[1]=example-org/repo-b' \
  --set 'controlApi.staleDrafts.exemptLabels[0]=human-review' \
  --set 'controlApi.staleDrafts.exemptLabels[1]=custom-hold' \
  --set controlApi.staleDrafts.warnDays=10 \
  --set controlApi.staleDrafts.closeDays=21 \
  --set controlApi.staleDrafts.intervalSeconds=43200 > "$out"
grep -A1 'name: STALE_DRAFT_DRY_RUN' "$out" | grep -q '"false"' || fail "STALE_DRAFT_DRY_RUN=false rendered"
grep -A1 'name: STALE_DRAFT_REPOS' "$out" | grep -q '"example-org/repo-a,example-org/repo-b"' || fail "STALE_DRAFT_REPOS rendered"
grep -A1 'name: STALE_DRAFT_EXEMPT_LABELS' "$out" | grep -q '"human-review,custom-hold"' || fail "STALE_DRAFT_EXEMPT_LABELS rendered"
grep -A1 'name: STALE_DRAFT_WARN_DAYS' "$out" | grep -q '"10"' || fail "STALE_DRAFT_WARN_DAYS rendered"
grep -A1 'name: STALE_DRAFT_CLOSE_DAYS' "$out" | grep -q '"21"' || fail "STALE_DRAFT_CLOSE_DAYS rendered"
grep -A1 'name: STALE_DRAFT_INTERVAL_SECONDS' "$out" | grep -q '"43200"' || fail "STALE_DRAFT_INTERVAL_SECONDS rendered"

if render "${base[@]}" --set controlApi.staleDrafts.enabled=true --set 'controlApi.staleDrafts.repos[0]=not-a-repo' > /dev/null 2>&1; then
  fail "invalid repo slug accepted"
fi
if render "${base[@]}" --set controlApi.staleDrafts.enabled=true --set 'controlApi.staleDrafts.repos[0]=example-org/*' > /dev/null 2>&1; then
  fail "wildcard repo slug accepted"
fi
if render "${base[@]}" --set controlApi.staleDrafts.enabled=true --set 'controlApi.staleDrafts.repos[0]=../etc' > /dev/null 2>&1; then
  fail "dot-dot owner repo slug accepted"
fi
if render "${base[@]}" --set controlApi.staleDrafts.enabled=true --set 'controlApi.staleDrafts.repos[0]=example-org/..' > /dev/null 2>&1; then
  fail "dot-dot name repo slug accepted"
fi
if render "${base[@]}" --set controlApi.staleDrafts.enabled=true --set 'controlApi.staleDrafts.repos[0]=./repo' > /dev/null 2>&1; then
  fail "dot owner repo slug accepted"
fi
if render "${base[@]}" --set controlApi.staleDrafts.enabled=true --set 'controlApi.staleDrafts.repos[0]=example-org/.' > /dev/null 2>&1; then
  fail "dot name repo slug accepted"
fi
if render "${base[@]}" --set controlApi.staleDrafts.enabled=true --set controlApi.staleDrafts.warnDays=14 --set controlApi.staleDrafts.closeDays=14 > /dev/null 2>&1; then
  fail "warnDays >= closeDays accepted"
fi
if render "${base[@]}" --set controlApi.staleDrafts.surprise=true > /dev/null 2>&1; then
  fail "unknown staleDrafts key accepted"
fi
pass
