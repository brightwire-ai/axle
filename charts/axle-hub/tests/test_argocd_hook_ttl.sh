#!/usr/bin/env bash
# Regression guard for #2368: Argo CD hook Jobs combining BeforeHookCreation
# with spec.ttlSecondsAfterFinished deadlock on argocd.argoproj.io/hook-finalizer
# once Kubernetes' TTL controller marks the completed Job for deletion.
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"

REPO_DIR="$(cd "${CHART_DIR}/../.." && pwd)"

# 1. Static template guard across every hub, platform, spoke, and module chart.
python3 - "${REPO_DIR}" <<'PY' || fail "static Argo CD hook Job TTL guard failed"
import glob
import os
import re
import sys

repo = sys.argv[1]
patterns = [
    os.path.join(repo, "charts", "*", "templates", "**", "*.yaml"),
    os.path.join(repo, "charts", "*", "templates", "**", "*.yml"),
    os.path.join(repo, "modules", "*", "chart", "templates", "**", "*.yaml"),
    os.path.join(repo, "modules", "*", "chart", "templates", "**", "*.yml"),
]

files = sorted({p for pat in patterns for p in glob.glob(pat, recursive=True)})
hook_jobs = 0
violations = []

for path in files:
    rel = os.path.relpath(path, repo)
    text = open(path, encoding="utf-8").read()
    docs = re.split(r"(?m)^---\s*$", text)
    for idx, doc in enumerate(docs, 1):
        if not re.search(r"(?m)^kind:\s*Job\s*$", doc):
            continue
        if not re.search(r"(?m)^\s*argocd\.argoproj\.io/hook\s*:", doc):
            continue
        hook_jobs += 1
        policy_match = re.search(
            r"(?m)^\s*argocd\.argoproj\.io/hook-delete-policy\s*:\s*(.+)$", doc
        )
        policy = policy_match.group(1) if policy_match else ""
        if "BeforeHookCreation" not in policy:
            continue
        if re.search(r"(?m)^\s*ttlSecondsAfterFinished\s*:", doc):
            violations.append(f"{rel} (doc #{idx})")

assert hook_jobs >= 34, f"expected at least 34 Argo CD hook Jobs across charts/ and modules/, scanned {hook_jobs}"
if violations:
    print(
        f"Found {len(violations)} Argo CD BeforeHookCreation hook Job template(s) setting ttlSecondsAfterFinished:",
        file=sys.stderr,
    )
    for v in violations:
        print(f"  - {v}", file=sys.stderr)
    sys.exit(1)

print(f"static check ok ({hook_jobs} Argo CD hook Jobs across charts/ and modules/)")
PY

# 2. Rendered manifest guard (requires helm).
skip_without_helm

tmpdir=$(mktemp -d)
trap 'rm -rf "$tmpdir"' EXIT

hub_out="${tmpdir}/hub.yaml"
render \
  --set chat.enabled=true \
  --set chat.database.host=10.0.0.5 \
  --set 'chat.network.edgeCidrs[0]=203.0.113.0/24' \
  --set 'chat.network.keycloakCidrs[0]=198.51.100.7/32' \
  --set chat.hooks.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set chat.hooks.serviceAccountName=gateway \
  --set chat.hooks.ttlSecondsAfterFinished=86400 \
  --set chat.restore.fromObject=gs://example-bucket/legacy/x/mattermost.sql.gz \
  --set chat.authLink.enabled=true \
  --set 'chat.authLink.users.admin@example\.test=11111111-2222-3333-4444-555555555555' \
  --set keycloak.realmBootstrap.ttlSecondsAfterFinished=86400 \
  > "${hub_out}"

for mod_chart in "${REPO_DIR}"/modules/*/chart; do
  mod_name="$(basename "$(dirname "${mod_chart}")")"
  sample="${mod_chart}/tests/values-sample.yaml"
  [ -f "${sample}" ] || fail "missing sample values for ${mod_name}: ${sample}"
  extra=()
  if [ -f "${mod_chart}/templates/hook-restore.yaml" ]; then
    extra+=(--set "restore.fromObject=gs://example-alpha-backups/alpha/modules/${mod_name}/backup.sql.gz")
  fi
  "${HELM}" template test-release "${mod_chart}" \
    -f "${sample}" \
    --set hooks.ttlSecondsAfterFinished=86400 \
    "${extra[@]}" \
    > "${tmpdir}/module-${mod_name}.yaml"
done

python3 - "${REPO_DIR}" "${tmpdir}" <<'PY' || fail "rendered Argo CD hook Job TTL guard failed"
import glob
import os
import sys

repo, tmpdir = sys.argv[1], sys.argv[2]
tools_py = os.path.join(repo, ".tools", "py")
if os.path.isdir(tools_py) and tools_py not in sys.path:
    sys.path.insert(0, tools_py)

import yaml

rendered_files = sorted(glob.glob(os.path.join(tmpdir, "*.yaml")))
assert rendered_files, "no rendered manifests found"

checked = 0
violations = []
hub_jobs = set()

for path in rendered_files:
    label = os.path.basename(path)
    file_jobs = 0
    for doc in yaml.safe_load_all(open(path, encoding="utf-8")):
        if not doc or doc.get("kind") != "Job":
            continue
        ann = (doc.get("metadata") or {}).get("annotations") or {}
        if "argocd.argoproj.io/hook" not in ann:
            continue
        name = (doc.get("metadata") or {}).get("name", "<unnamed>")
        policy = str(ann.get("argocd.argoproj.io/hook-delete-policy") or "")
        if "BeforeHookCreation" not in [p.strip() for p in policy.split(",")]:
            continue
        checked += 1
        file_jobs += 1
        if label == "hub.yaml":
            hub_jobs.add(name)
        spec = doc.get("spec") or {}
        if "ttlSecondsAfterFinished" in spec:
            violations.append(f"{label}: Job/{name} has spec.ttlSecondsAfterFinished={spec['ttlSecondsAfterFinished']!r}")
    assert file_jobs > 0, f"expected at least one rendered Argo CD hook Job in {label}"

assert len(hub_jobs) == 3, f"expected 3 hub hook Jobs (realm bootstrap, chat restore, chat authlink), got {sorted(hub_jobs)}"
if violations:
    print(
        f"Found {len(violations)} rendered Argo CD BeforeHookCreation hook Job(s) with ttlSecondsAfterFinished:",
        file=sys.stderr,
    )
    for v in violations:
        print(f"  - {v}", file=sys.stderr)
    sys.exit(1)

print(f"rendered check ok ({checked} rendered Argo CD hook Jobs across hub + {len(rendered_files) - 1} module charts)")
PY

pass
