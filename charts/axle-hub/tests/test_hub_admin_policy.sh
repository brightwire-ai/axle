#!/usr/bin/env bash
# Hub admin policy env (axle PRD hub-admin-kit F7): off by default; on, the control-api gets the path, the optional
# repo and the caller list. It sits in the fleet block because the GitHub App reads the file.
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
render "${base[@]}" > "$out"
assert_not_grep 'HUB_ADMIN_POLICY_ENABLED' "$out" "no hub admin policy env by default"

render "${base[@]}" \
  --set controlApi.hubAdminPolicy.enabled=true \
  --set 'controlApi.hubAdminPolicy.callers[0].kind=service-account' \
  --set 'controlApi.hubAdminPolicy.callers[0].clientId=axle-responder-claude-code' \
  > "$out"
assert_grep 'name: HUB_ADMIN_POLICY_ENABLED' "$out" "policy on"
assert_grep 'value: "policies/hub-admin.yaml"' "$out" "default policy path"
assert_not_grep 'HUB_ADMIN_POLICY_REPO' "$out" "repo defaults to the fleet repo"
assert_grep 'axle-responder-claude-code' "$out" "callers rendered as JSON"

if render "${base[@]}" --set controlApi.hubAdminPolicy.surprise=true > /dev/null 2>&1; then
  fail "unknown hubAdminPolicy key accepted"
fi
pass "hub admin policy env"
