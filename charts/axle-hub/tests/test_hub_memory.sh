#!/usr/bin/env bash
# Hub memory notes env (axle PRD hub-admin-kit 6.10.2, phase 10g): off by default; on, the control-api gets the flag,
# the per-day cap from memoryArchive.hubAdminAssistant.notesPerDay, and the hubAdminPolicy caller list once.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
base=(
  --set controlApi.enabled=true
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.db.host=10.0.0.5
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test
  --set controlApi.fleet.enabled=true --set controlApi.fleet.repo=example-org/example-fleet
)
callers=(
  --set 'controlApi.hubAdminPolicy.callers[0].kind=service-account'
  --set 'controlApi.hubAdminPolicy.callers[0].clientId=axle-responder-claude-code'
)
render "${base[@]}" > "$out"
assert_not_grep 'HUB_MEMORY_ENABLED' "$out" "no hub memory env by default"
assert_not_grep 'HUB_MEMORY_NOTES_PER_DAY' "$out" "no cap env by default"

render "${base[@]}" "${callers[@]}" --set controlApi.hubMemory.enabled=true > "$out"
assert_grep 'name: HUB_MEMORY_ENABLED' "$out" "hub memory on"
assert_grep 'value: "50"' "$out" "default 50 notes per day"
assert_grep 'axle-responder-claude-code' "$out" "callers rendered without the policy env"
[ "$(grep -c 'name: HUB_ADMIN_POLICY_CALLERS' "$out")" = 1 ] || fail "HUB_ADMIN_POLICY_CALLERS rendered once (policy off)"

render "${base[@]}" "${callers[@]}" --set controlApi.hubMemory.enabled=true --set controlApi.hubAdminPolicy.enabled=true \
  --set memoryArchive.hubAdminAssistant.notesPerDay=7 > "$out"
assert_grep 'value: "7"' "$out" "notesPerDay from memoryArchive"
[ "$(grep -c 'name: HUB_ADMIN_POLICY_CALLERS' "$out")" = 1 ] || fail "HUB_ADMIN_POLICY_CALLERS rendered once (policy on)"

if render "${base[@]}" --set controlApi.hubMemory.surprise=true > /dev/null 2>&1; then
  fail "unknown hubMemory key accepted"
fi
if render "${base[@]}" --set memoryArchive.hubAdminAssistant.notesPerDay=0 > /dev/null 2>&1; then
  fail "notesPerDay 0 accepted"
fi
pass "hub memory env"
