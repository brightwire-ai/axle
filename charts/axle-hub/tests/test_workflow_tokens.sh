#!/usr/bin/env bash
# Scoped GitHub Actions workflow token exchange (#2052): empty grants by default
# render no GITHUB_WORKFLOW_TOKEN_* env vars; valid grants render JSON + distinct
# audience; colliding audience, wildcard repos, and excess permissions fail.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

capi=(--set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 \
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com \
  --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite')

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

# Default: empty grants -> no workflow token env vars rendered.
render "${capi[@]}" > "$tmp/default.yaml"; envs "$tmp/default.yaml" > "$tmp/default.env"
for n in GITHUB_WORKFLOW_TOKEN_GRANTS GITHUB_WORKFLOW_TOKEN_AUDIENCE GITHUB_WORKFLOW_TOKEN_JWKS_URL; do
  lacks "$n" "$tmp/default.env" "default"
done

# Valid grant renders JSON, audience, and JWKS URL.
cat > "$tmp/grant.yaml" <<'YAML'
controlApi:
  workflowTokens:
    audience: axle-workflow-token
    grants:
      - repository: example-org/example-packs
        workflow: .github/workflows/manifest-regen.yml
        event: pull_request
        headRefPatterns: ["card/*", "runner/*", "lesson/*"]
        permissions:
          contents: write
YAML
render "${capi[@]}" -f "$tmp/grant.yaml" > "$tmp/grant.out.yaml"; envs "$tmp/grant.out.yaml" > "$tmp/grant.env"
has GITHUB_WORKFLOW_TOKEN_AUDIENCE=axle-workflow-token "$tmp/grant.env" "grant"
lacks GITHUB_WORKFLOW_TOKEN_JWKS_URL "$tmp/grant.env" "grant without explicit jwksUrl falls back"
grep -q '^GITHUB_WORKFLOW_TOKEN_GRANTS=' "$tmp/grant.env" || fail "expected GITHUB_WORKFLOW_TOKEN_GRANTS"
grep -q 'example-org/example-packs' "$tmp/grant.env" || fail "expected granted repository"

# Explicit jwksUrl is emitted verbatim.
render "${capi[@]}" -f "$tmp/grant.yaml" --set controlApi.workflowTokens.jwksUrl=https://jwks.example.test/keys > "$tmp/jwks.out.yaml"
envs "$tmp/jwks.out.yaml" > "$tmp/jwks.env"
has GITHUB_WORKFLOW_TOKEN_JWKS_URL=https://jwks.example.test/keys "$tmp/jwks.env" "explicit jwksUrl"

# Colliding audience with release intake fails template render.
if render "${capi[@]}" -f "$tmp/grant.yaml" --set controlApi.workflowTokens.audience=axle-releases > /dev/null 2> "$tmp/err"; then
  fail "expected colliding audience to fail"
fi
grep -q 'must differ from controlApi.releases.github.audience' "$tmp/err" || fail "expected audience error"

# Excess permission (workflows: write) fails schema validation.
cat > "$tmp/bad-perm.yaml" <<'YAML'
controlApi:
  workflowTokens:
    grants:
      - repository: example-org/example-packs
        workflow: .github/workflows/manifest-regen.yml
        headRefPatterns: ["card/*"]
        permissions:
          contents: write
          workflows: write
YAML
if render "${capi[@]}" -f "$tmp/bad-perm.yaml" > /dev/null 2> "$tmp/err"; then
  fail "expected excess permission to fail schema"
fi

# Wildcard repository fails schema validation.
cat > "$tmp/bad-repo.yaml" <<'YAML'
controlApi:
  workflowTokens:
    grants:
      - repository: example-org/*
        workflow: .github/workflows/manifest-regen.yml
        headRefPatterns: ["card/*"]
YAML
if render "${capi[@]}" -f "$tmp/bad-repo.yaml" > /dev/null 2> "$tmp/err"; then
  fail "expected wildcard repository to fail schema"
fi

pass
