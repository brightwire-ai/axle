#!/usr/bin/env bash
# Default-off and opt-in rendering checks for controlApi.githubDeploymentApp (#1875).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT

render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 \
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com \
  --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite' \
  > "$out"

assert_not_grep 'GITHUB_DEPLOYMENT_APP_ADMIN_ENABLED' "$out" "disabled env omitted by default"
assert_not_grep 'GITHUB_DEPLOYMENT_APP_CONTENT_REPOS' "$out" "content repos env omitted by default"

render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 \
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com \
  --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite' \
  --set controlApi.githubDeploymentApp.enabled=false \
  --set 'controlApi.githubDeploymentApp.contentRepos={acme/content}' \
  > "$out"

assert_not_grep 'GITHUB_DEPLOYMENT_APP_ADMIN_ENABLED' "$out" "disabled flag suppresses enabled env"
assert_not_grep 'GITHUB_DEPLOYMENT_APP_CONTENT_REPOS' "$out" "disabled flag suppresses contentRepos env"

render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 \
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com \
  --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite' \
  --set controlApi.githubDeploymentApp.enabled=true \
  --set 'controlApi.githubDeploymentApp.contentRepos={acme/content,acme/docs}' \
  > "$out"

assert_grep 'name: GITHUB_DEPLOYMENT_APP_ADMIN_ENABLED' "$out" "opt-in enabled env rendered"
assert_grep 'value: "true"' "$out" "opt-in enabled value is true"
assert_grep 'name: GITHUB_DEPLOYMENT_APP_CONTENT_REPOS' "$out" "opt-in contentRepos env rendered"
assert_grep 'value: "acme/content,acme/docs"' "$out" "opt-in contentRepos value comma-joined"

for bad_repo in "acme/." "acme/.."; do
  if render \
    --set controlApi.enabled=true \
    --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
    --set controlApi.db.host=10.0.0.5 \
    --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com \
    --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
    --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite' \
    --set controlApi.githubDeploymentApp.enabled=true \
    --set "controlApi.githubDeploymentApp.contentRepos={${bad_repo}}" \
    >/dev/null 2>&1; then
    echo "FAIL: schema accepted invalid contentRepo ${bad_repo}" >&2
    exit 1
  fi
done

echo "PASS: test_deployment_github_app.sh"
