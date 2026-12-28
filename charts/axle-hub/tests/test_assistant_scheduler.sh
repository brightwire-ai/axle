#!/usr/bin/env bash
# Hub admin routine scheduler env (axle PRD hub-admin-kit 6.3, ADR-015): off by default; on, shadow unless mode live.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
base=(
  --set controlApi.enabled=true
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.db.host=10.0.0.5
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test
)
render "${base[@]}" > "$out"
assert_not_grep 'ASSISTANT_SCHEDULER_ENABLED' "$out" "scheduler off by default"

render "${base[@]}" --set controlApi.assistantScheduler.enabled=true > "$out"
assert_grep 'name: ASSISTANT_SCHEDULER_ENABLED' "$out" "scheduler on"
assert_grep 'name: ASSISTANT_SCHEDULER_MODE' "$out" "mode env"
grep -A1 'name: ASSISTANT_SCHEDULER_MODE' "$out" | grep -q '"shadow"' || fail "default mode is shadow"
grep -A1 'name: ASSISTANT_SCHEDULER_MISS_NOTICE' "$out" | grep -q '"true"' || fail "miss notice on by default"
assert_not_grep 'ASSISTANT_SCHEDULER_ROUTINES_REPO' "$out" "repo defaults to the first digest repo"

render "${base[@]}" --set controlApi.assistantScheduler.enabled=true --set controlApi.assistantScheduler.mode=live \
  --set controlApi.assistantScheduler.missNotice=false > "$out"
grep -A1 'name: ASSISTANT_SCHEDULER_MODE' "$out" | grep -q '"live"' || fail "live mode rendered"
grep -A1 'name: ASSISTANT_SCHEDULER_MISS_NOTICE' "$out" | grep -q '"false"' || fail "miss notice off rendered"

if render "${base[@]}" --set controlApi.assistantScheduler.mode=loud > /dev/null 2>&1; then
  fail "unknown mode accepted"
fi
pass
