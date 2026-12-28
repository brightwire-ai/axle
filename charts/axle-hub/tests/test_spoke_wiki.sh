#!/usr/bin/env bash
# Spoke wiki (docs/runbooks/spoke-wiki.md): tenant-scoped runner repos and the tenant auto-merge policy
# reach the Control API as RUNNER_TENANT_REPOS / RUNNER_TENANT_PATHS / RUNNER_TENANT_OPS and REVIEW_TENANT_AUTO_MERGE.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
CA_IMG=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
RUNNER_IMG=registry.example.com/axle/runner@sha256:3333333333333333333333333333333333333333333333333333333333333333
base=(--set controlApi.enabled=true --set controlApi.image="$CA_IMG" --set controlApi.db.host=10.0.0.5 --set runners.enabled=true --set runners.image="$RUNNER_IMG" --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com)

render "${base[@]}" \
  --set 'runners.tenantContentRepos.canary=example-org/canary-content' \
  --set 'runners.tenantContentRepos.brightwire=example-org/your-org-content' \
  --set controlApi.reviewer.enabled=true > "$out"
python3 - "$out" <<'PY' || fail "tenant wiki env"
import sys, yaml, json
env = {}
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api":
        for c in d["spec"]["template"]["spec"]["containers"]:
            if c["name"] == "control-api":
                env = {e["name"]: e.get("value") for e in c["env"]}
repos = json.loads(env["RUNNER_TENANT_REPOS"])
assert repos == {"canary": "example-org/canary-content", "brightwire": "example-org/your-org-content"}, repos
assert env["RUNNER_TENANT_PATHS"] == "wiki/**", env["RUNNER_TENANT_PATHS"]
assert env["RUNNER_TENANT_OPS"] == "write", env["RUNNER_TENANT_OPS"]
am = json.loads(env["REVIEW_TENANT_AUTO_MERGE"])
routine = ["wiki/**", "datasets/**", "dashboards/**", "content/**"]
assert am == {"paths": routine, "method": "squash", "waitSeconds": 600}, am
assert env["REVIEW_TENANT_ROUTINE_PATHS"] == ",".join(routine), env["REVIEW_TENANT_ROUTINE_PATHS"]
print("tenant wiki env ok")
PY

# Plan C60: a tenant entry may be a list of {repo, paths, ops}; it reaches the API verbatim next to legacy string entries.
render "${base[@]}" -f - > "$out" <<'YAML'
runners:
  tenantContentRepos:
    canary: example-org/canary-content
    brightwire:
      - repo: example-org/your-org-content
        paths: ["wiki/**", "datasets/**", "dashboards/**", "content/**"]
        ops: [write, replace]
      - repo: example-org/brightwire-site
        paths: ["content/**"]
YAML
python3 - "$out" <<'PY' || fail "tenant runner policy list env"
import sys, yaml, json
env = {}
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api":
        for c in d["spec"]["template"]["spec"]["containers"]:
            if c["name"] == "control-api":
                env = {e["name"]: e.get("value") for e in c["env"]}
repos = json.loads(env["RUNNER_TENANT_REPOS"])
assert repos["canary"] == "example-org/canary-content", repos
assert repos["brightwire"] == [
    {"repo": "example-org/your-org-content", "paths": ["wiki/**", "datasets/**", "dashboards/**", "content/**"], "ops": ["write", "replace"]},
    {"repo": "example-org/brightwire-site", "paths": ["content/**"]},
], repos
print("tenant runner policy list env ok")
PY
if render "${base[@]}" --set 'runners.tenantContentRepos.canary[0].paths={wiki/**}' >/dev/null 2>&1; then fail "a list entry without repo must fail schema validation"; fi

# Lane plan L011 + multi-repo source reads: a tenant entry may set sourcePaths (content repo defaults when
# omitted; secondary/app repo default-deny until set) and the D5 key readyWhenGreen; both reach the API
# verbatim, and any other key is refused.
render "${base[@]}" -f - > "$out" <<'YAML'
runners:
  tenantContentRepos:
    brightwire:
      - repo: example-org/example-content
        paths: ["wiki/**", "dashboards/**"]
        ops: [write]
        sourcePaths: ["site/**", ".github/CODEOWNERS", "dashboards/**"]
        readyWhenGreen: true
      - repo: example-org/brightwire-site
        paths: ["content/**"]
        sourcePaths: ["src/**", "tests/**", "pyproject.toml"]
        readyWhenGreen: false
YAML
python3 - "$out" <<'PY' || fail "tenant sourcePaths and readyWhenGreen env"
import sys, yaml, json
env = {}
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api":
        for c in d["spec"]["template"]["spec"]["containers"]:
            if c["name"] == "control-api":
                env = {e["name"]: e.get("value") for e in c["env"]}
repos = json.loads(env["RUNNER_TENANT_REPOS"])
assert repos["brightwire"][0]["sourcePaths"] == ["site/**", ".github/CODEOWNERS", "dashboards/**"], repos
assert repos["brightwire"][1]["sourcePaths"] == ["src/**", "tests/**", "pyproject.toml"], repos
assert repos["brightwire"][0]["readyWhenGreen"] is True, repos
assert repos["brightwire"][1]["readyWhenGreen"] is False, repos
print("tenant sourcePaths and readyWhenGreen env ok")
PY
entry='runners.tenantContentRepos.brightwire[0]'
if render "${base[@]}" --set "$entry.repo=example-org/fleet-repo" --set "$entry.readyWhenGreen=yes" >/dev/null 2>&1; then fail "readyWhenGreen must be a boolean"; fi
if render "${base[@]}" --set "$entry.repo=example-org/fleet-repo" --set-json "$entry.sourcePaths=[]" >/dev/null 2>&1; then fail "an empty sourcePaths must fail schema validation"; fi
if render "${base[@]}" --set "$entry.repo=example-org/fleet-repo" --set "$entry.unknownKey=true" >/dev/null 2>&1; then fail "an unknown tenant entry key must fail schema validation"; fi

# Lane plan L204 (PL Q13): a tenant entry may set its own autoMerge (path globs, object, or "off");
# invalid shapes (boolean, empty list, empty object) must fail schema validation.
render "${base[@]}" -f - > "$out" <<'YAML'
runners:
  tenantContentRepos:
    canary:
      - repo: example-org/canary-content
        paths: ["wiki/**", "dashboards/**"]
        ops: [write]
        autoMerge: ["wiki/**", "dashboards/**"]
      - repo: example-org/canary-site
        paths: ["content/**"]
        autoMerge: "off"
    acme:
      - repo: example-org/acme-content
        paths: ["wiki/**", "dashboards/**"]
        autoMerge:
          paths: ["wiki/**"]
          method: rebase
          waitSeconds: 300
      - repo: example-org/acme-site
        paths: ["content/**"]
        autoMerge:
          enabled: false
YAML
python3 - "$out" <<'PY' || fail "tenant per-entry autoMerge env"
import sys, yaml, json
env = {}
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api":
        for c in d["spec"]["template"]["spec"]["containers"]:
            if c["name"] == "control-api":
                env = {e["name"]: e.get("value") for e in c["env"]}
repos = json.loads(env["RUNNER_TENANT_REPOS"])
assert repos["canary"][0]["autoMerge"] == ["wiki/**", "dashboards/**"], repos
assert repos["canary"][1]["autoMerge"] == "off", repos
assert repos["acme"][0]["autoMerge"] == {"paths": ["wiki/**"], "method": "rebase", "waitSeconds": 300}, repos
assert repos["acme"][1]["autoMerge"] == {"enabled": False}, repos
print("tenant per-entry autoMerge env ok")
PY
if render "${base[@]}" --set "$entry.repo=example-org/fleet-repo" --set "$entry.autoMerge=true" >/dev/null 2>&1; then fail "boolean autoMerge must fail schema validation"; fi
if render "${base[@]}" --set "$entry.repo=example-org/fleet-repo" --set-json "$entry.autoMerge=[]" >/dev/null 2>&1; then fail "empty autoMerge list must fail schema validation"; fi
if render "${base[@]}" --set "$entry.repo=example-org/fleet-repo" --set-json "$entry.autoMerge={}" >/dev/null 2>&1; then fail "empty autoMerge object must fail schema validation"; fi

# Issue #2419: per-repo wikiReviewer passes through into RUNNER_TENANT_REPOS; invalid persona ids fail schema validation.
render "${base[@]}" -f - > "$out" <<'YAML'
runners:
  tenantContentRepos:
    acme:
      - repo: example-org/acme-content
        paths: ["wiki/**", "dashboards/**"]
        ops: [write]
        wikiReviewer: product-lead
      - repo: example-org/acme-site
        paths: ["content/**"]
YAML
python3 - "$out" <<'PY' || fail "tenant wikiReviewer env"
import sys, yaml, json
env = {}
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api":
        for c in d["spec"]["template"]["spec"]["containers"]:
            if c["name"] == "control-api":
                env = {e["name"]: e.get("value") for e in c["env"]}
repos = json.loads(env["RUNNER_TENANT_REPOS"])
assert repos["acme"][0]["wikiReviewer"] == "product-lead", repos
assert "wikiReviewer" not in repos["acme"][1], repos
print("tenant wikiReviewer env ok")
PY
if render "${base[@]}" --set 'runners.tenantContentRepos.acme[0].repo=example-org/acme-content' --set 'runners.tenantContentRepos.acme[0].wikiReviewer=Bad Persona!' >/dev/null 2>&1; then fail "invalid wikiReviewer must fail schema validation"; fi

render "${base[@]}" --set controlApi.reviewer.enabled=true --set controlApi.reviewer.tenantAutoMerge.enabled=false > "$out"
assert_not_grep 'RUNNER_TENANT_REPOS' "$out" "no tenant repos -> no env"
grep -A1 'REVIEW_TENANT_AUTO_MERGE' "$out" | grep -q 'value: "off"' || fail "tenantAutoMerge.enabled=false renders off"

# Plan C61: a narrower merge list (wiki only) keeps the routine list; both reach the API.
render "${base[@]}" --set controlApi.reviewer.enabled=true --set 'controlApi.reviewer.tenantAutoMerge.paths={wiki/**}' --set 'controlApi.reviewer.tenantRoutinePaths={wiki/**,content/**}' > "$out"
grep -A1 'REVIEW_TENANT_AUTO_MERGE' "$out" | grep -q 'paths.*wiki/\*\*' || fail "explicit tenantAutoMerge.paths rendered"
grep -A1 'REVIEW_TENANT_ROUTINE_PATHS' "$out" | grep -q 'value: "wiki/\*\*,content/\*\*"' || fail "tenantRoutinePaths rendered"
pass
