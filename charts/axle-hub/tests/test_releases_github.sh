#!/usr/bin/env bash
# Release ingest (plan unit A7): controlApi.releases.ingest renders the Control API env per mode. pubsub (default)
# renders as before; github renders the intake allowlist, audience and JWKS URL and no Pub/Sub or GCP identity (so an
# azure hub needs no GCP_PROJECT); both renders the two; RELEASES_WORKFLOWS follows controlApi.releases.workflows.
# Misconfigurations fail the render with the value to set.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
capi=(--set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 \
  --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite')
gcp=(--set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com)
azure=(--set-string 'controlApi.db.sslCa=-----BEGIN CERTIFICATE-----' --set cloud.provider=azure \
  --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 \
  --set cloud.azure.keyVaultPrefix=ax1 --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222 \
  --set cloud.azure.controlApiClientId=33333333-3333-3333-3333-333333333333 --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444)
sources=(--set controlApi.releases.sources.image=org/axle --set controlApi.releases.sources.pack=org/agent-packs)
sub=(--set controlApi.releases.subscription=control-api-releases)

# env NAME=VALUE lines of the control-api container, sorted (absent names are simply missing)
envs() {
  python3 - "$1" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api":
        for c in d["spec"]["template"]["spec"]["containers"]:
            if c["name"] == "control-api":
                for e in sorted(c["env"], key=lambda e: e["name"]):
                    if "value" in e:
                        print(f'{e["name"]}={e["value"]}')
PY
}
has() { grep -qxF -- "$1" "$2" || fail "expected $1 in $3"; }
lacks() { ! grep -q -- "^$1=" "$2" || fail "unexpected $1 in $3"; }

# pubsub (default) on GCP: the Pub/Sub env as before, nothing of the intake.
render "${capi[@]}" "${gcp[@]}" "${sources[@]}" "${sub[@]}" > "$tmp/pubsub.yaml"; envs "$tmp/pubsub.yaml" > "$tmp/pubsub.env"
has RELEASES_SUBSCRIPTION=control-api-releases "$tmp/pubsub.env" "pubsub"
has GCP_PROJECT=example-project "$tmp/pubsub.env" "pubsub"
for n in RELEASES_INGEST RELEASES_GITHUB_WORKFLOWS RELEASES_GITHUB_AUDIENCE RELEASES_GITHUB_JWKS_URL RELEASES_WORKFLOWS; do lacks "$n" "$tmp/pubsub.env" "pubsub"; done

# github on azure: the intake env, no Pub/Sub, no GCP identity (a stray subscription is not rendered).
render "${capi[@]}" "${azure[@]}" "${sources[@]}" "${sub[@]}" --set controlApi.releases.ingest=github > "$tmp/github.yaml"; envs "$tmp/github.yaml" > "$tmp/github.env"
has RELEASES_INGEST=github "$tmp/github.env" "github"
has RELEASES_GITHUB_WORKFLOWS=org/axle/.github/workflows/build-images.yml,org/axle/.github/workflows/publish-charts.yml "$tmp/github.env" "github"
has RELEASES_GITHUB_AUDIENCE=axle-releases "$tmp/github.env" "github"
has RELEASES_GITHUB_JWKS_URL=https://token.actions.githubusercontent.com/.well-known/jwks "$tmp/github.env" "github"
has 'RELEASES_SOURCES={"image":"org/axle","pack":"org/agent-packs"}' "$tmp/github.env" "github"
for n in GCP_PROJECT RELEASES_SUBSCRIPTION RELEASES_POLL_SECONDS RELEASES_BUILD_SERVICE_ACCOUNT RELEASES_WORKFLOWS; do lacks "$n" "$tmp/github.env" "github"; done

# github with an explicit repository, audience, JWKS URL and workflow list.
render "${capi[@]}" "${azure[@]}" "${sources[@]}" --set controlApi.releases.ingest=github --set controlApi.releases.github.repository=org/agent-packs \
  --set 'controlApi.releases.github.workflows={publish-packs.yml}' --set controlApi.releases.github.audience=hub.example.test \
  --set controlApi.releases.github.jwksUrl=https://jwks.example.test/keys > "$tmp/custom.yaml"; envs "$tmp/custom.yaml" > "$tmp/custom.env"
has RELEASES_GITHUB_WORKFLOWS=org/agent-packs/.github/workflows/publish-packs.yml "$tmp/custom.env" "custom"
has RELEASES_GITHUB_AUDIENCE=hub.example.test "$tmp/custom.env" "custom"
has RELEASES_GITHUB_JWKS_URL=https://jwks.example.test/keys "$tmp/custom.env" "custom"

# both on GCP: the two paths, plus the build workflows.
render "${capi[@]}" "${gcp[@]}" "${sources[@]}" "${sub[@]}" --set controlApi.releases.ingest=both \
  --set 'controlApi.releases.workflows.image={build-images.yml}' > "$tmp/both.yaml"; envs "$tmp/both.yaml" > "$tmp/both.env"
has RELEASES_INGEST=both "$tmp/both.env" "both"
has RELEASES_SUBSCRIPTION=control-api-releases "$tmp/both.env" "both"
has RELEASES_GITHUB_AUDIENCE=axle-releases "$tmp/both.env" "both"
has 'RELEASES_WORKFLOWS={"image":["build-images.yml"]}' "$tmp/both.env" "both"

# Misconfigurations fail the render and name the value.
expect_fail() { # pattern args...
  local pattern="$1"; shift
  if render "$@" > /dev/null 2> "$tmp/err"; then fail "render succeeded, expected /$pattern/"; fi
  grep -qE -- "$pattern" "$tmp/err" || { cat "$tmp/err" >&2; fail "expected /$pattern/ in the render error"; }
}
expect_fail 'github.repository or sources.image' "${capi[@]}" "${azure[@]}" --set controlApi.releases.ingest=github
expect_fail 'must be one of controlApi.releases.sources' "${capi[@]}" "${azure[@]}" "${sources[@]}" --set controlApi.releases.ingest=github --set controlApi.releases.github.repository=other/axle
expect_fail 'needs controlApi.releases.github.workflows' "${capi[@]}" "${azure[@]}" "${sources[@]}" --set controlApi.releases.ingest=github --set 'controlApi.releases.github.workflows=null'
expect_fail 'reads a Pub/Sub subscription' "${capi[@]}" "${azure[@]}" "${sources[@]}" "${sub[@]}"
expect_fail 'reads a Pub/Sub subscription' "${capi[@]}" "${azure[@]}" "${sources[@]}" "${sub[@]}" --set controlApi.releases.ingest=both
expect_fail 'ingest' "${capi[@]}" "${gcp[@]}" --set controlApi.releases.ingest=webhook
expect_fail 'workflows' "${capi[@]}" "${gcp[@]}" --set 'controlApi.releases.workflows.image={../x.yml}'
# An azure pubsub hub with a build identity set renders (not a supported topology, but not a GCP_PROJECT requirement).
render "${capi[@]}" "${azure[@]}" "${sources[@]}" "${sub[@]}" --set controlApi.releases.buildServiceAccount=cloud-build@example-project.iam.gserviceaccount.com > /dev/null
pass
