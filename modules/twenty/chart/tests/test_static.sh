#!/usr/bin/env bash
# Runs without helm: layering law, package hygiene, manifest/contract schemas.
source "$(dirname "$0")/lib.sh"
PATTERN='client-canary|example-project-a|[a-z0-9-]+\.brightwire\.ai|projects/[0-9]{6,}'
if grep -rnE --exclude-dir=tests -e "$PATTERN" "${CHART_DIR}"; then fail "tenant or environment identifiers found in chart"; fi
while IFS= read -r f; do
  ! grep -qP '\t' "$f" || fail "tab character in $f"
  open=$(grep -o '{{' "$f" | wc -l); close=$(grep -o '}}' "$f" | wc -l)
  assert_eq "$open" "$close" "unbalanced {{ }} in $f"
done < <(find "${CHART_DIR}/templates" -type f -name '*.yaml' -o -type f -name '*.tpl')
# Every image default is digest-pinned; no :latest or placeholder tags.
! grep -rnE ':latest|REPLACE_TAG' "${CHART_DIR}/values.yaml" "${CHART_DIR}/templates" || fail ":latest or placeholder image"
grep -E '^\s*image: ' "${CHART_DIR}/values.yaml" | grep -vqE '@sha256:[0-9a-f]{64}$' && fail "image default without digest" || true
# chart/files holds identical copies of the package scripts (Helm cannot read outside the chart).
for f in backup.sh restore.sh restore-once.sh migrate.sh identity-token.sh; do cmp -s "${MODULE_DIR}/migrations/$f" "${CHART_DIR}/files/$f" || fail "chart/files/$f differs from migrations/$f"; done
for f in verify.sh verify-schema.sh; do cmp -s "${MODULE_DIR}/verify/$f" "${CHART_DIR}/files/$f" || fail "chart/files/$f differs from verify/$f"; done
for f in "${MODULE_DIR}"/migrations/*.sh "${MODULE_DIR}"/verify/*.sh; do bash -n "$f" || fail "$f does not parse"; done
# Scripts run by the Twenty image (no bash there) must be POSIX sh and say so.
for f in migrations/migrate.sh verify/verify-schema.sh; do head -1 "${MODULE_DIR}/$f" | grep -q "^#!/bin/sh$" || fail "$f must start with #!/bin/sh (the Twenty image has no bash)"; sh -n "${MODULE_DIR}/$f" || fail "$f does not parse as sh"; done
# module.yaml and data-contract.yaml validate against the framework schemas.
if python3 -c 'import jsonschema, yaml' 2>/dev/null; then
python3 - "${MODULE_DIR}" "${REPO_DIR}" <<'PY'
import sys, json, yaml, jsonschema, re
mod, repo = sys.argv[1], sys.argv[2]
m = yaml.safe_load(open(f"{mod}/module.yaml")); d = yaml.safe_load(open(f"{mod}/data-contract.yaml"))
jsonschema.validate(m, json.load(open(f"{repo}/schemas/module.schema.json")))
jsonschema.validate(d, json.load(open(f"{repo}/schemas/data-contract.schema.json")))
chart = yaml.safe_load(open(f"{mod}/chart/Chart.yaml"))
assert chart["name"] == m["spec"]["chart"]["name"], "chart name drift"
twenty_img = next(img for img in m["spec"]["images"] if img["name"] == "twenty")
assert chart["appVersion"] == twenty_img["version"], f"chart appVersion {chart['appVersion']!r} != module twenty version {twenty_img['version']!r}"
assert d["metadata"]["module"] == m["metadata"]["name"]
vals = yaml.safe_load(open(f"{mod}/chart/values.yaml"))
def dig(o, path):
    for k in path.split("."): o = o[k]
    return o
for img in m["spec"]["images"]:
    if img["name"] == "module-tools": continue
    assert dig(vals, img["valuesKey"]) == img["ref"], f"module.yaml image {img['name']} differs from values {img['valuesKey']}"
print("manifest, data contract and image pins consistent")
PY
else echo "note: python jsonschema not installed; schema validation skipped"; fi
pass
