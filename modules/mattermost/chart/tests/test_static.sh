#!/usr/bin/env bash
# Runs without helm: layering law, package hygiene, manifest/contract schemas.
source "$(dirname "$0")/lib.sh"
PATTERN='client-canary|civil'.'glyph|[a-z0-9-]+\.brightwire\.ai|projects/[0-9]{6,}'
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
for f in backup.sh restore.sh restore-once.sh authlink.sh identity-token.sh; do cmp -s "${MODULE_DIR}/migrations/$f" "${CHART_DIR}/files/$f" || fail "chart/files/$f differs from migrations/$f"; done
cmp -s "${MODULE_DIR}/verify/verify.sh" "${CHART_DIR}/files/verify.sh" || fail "chart/files/verify.sh differs from verify/verify.sh"
for f in "${MODULE_DIR}"/migrations/*.sh "${MODULE_DIR}"/verify/*.sh; do bash -n "$f" || fail "$f does not parse"; done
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
assert d["metadata"]["module"] == m["metadata"]["name"]
vals = yaml.safe_load(open(f"{mod}/chart/values.yaml"))
def dig(o, path):
    for k in path.split("."): o = o[k]
    return o
for img in m["spec"]["images"]:
    if img["name"] == "module-tools": continue
    assert dig(vals, img["valuesKey"]) == img["ref"], f"module.yaml image {img['name']} differs from values {img['valuesKey']}"
    if img["name"] == "mattermost":
        assert chart["appVersion"] == img["version"], f"Chart.yaml appVersion {chart['appVersion']!r} != module.yaml {img['version']!r}"
        assert chart["appVersion"] == "11.11.6", f"expected Mattermost 11.11.6, got {chart['appVersion']!r}"
print("manifest, data contract and image pins consistent")
PY
else
  echo "note: python jsonschema not installed; checking appVersion and image pin consistency"
  if python3 -c 'import yaml' 2>/dev/null; then
python3 - "${MODULE_DIR}" <<'PY'
import sys, yaml
mod = sys.argv[1]
m = yaml.safe_load(open(f"{mod}/module.yaml"))
chart = yaml.safe_load(open(f"{mod}/chart/Chart.yaml"))
vals = yaml.safe_load(open(f"{mod}/chart/values.yaml"))
mm_img = next(img for img in m["spec"]["images"] if img["name"] == "mattermost")
assert vals["image"] == mm_img["ref"], f"values image {vals['image']} != module.yaml {mm_img['ref']}"
assert chart["appVersion"] == mm_img["version"], f"Chart.yaml appVersion {chart['appVersion']!r} != module.yaml {mm_img['version']!r}"
assert chart["appVersion"] == "11.11.6", f"expected Mattermost 11.11.6, got {chart['appVersion']!r}"
print("image pins and appVersion consistent")
PY
  else
    grep -qE '^appVersion: "11\.11\.6"$' "${CHART_DIR}/Chart.yaml" || fail "Chart.yaml appVersion must be 11.11.6"
    grep -qE '^\s*version: "11\.11\.6"$' "${MODULE_DIR}/module.yaml" || fail "module.yaml mattermost version must be 11.11.6"
  fi
fi
pass
