#!/usr/bin/env bash
# Runs without helm: layering law and template hygiene.
source "$(dirname "$0")/lib.sh"

# 1. Core knows no tenants. Same class of pattern as .github/workflows/ci.yml plus
#    canaries for real names and project numbers.
PATTERN='client-[a-z]+|civil'.'glyph|[a-z0-9-]+\.brightwire\.ai|projects/[0-9]{6,}'
# azure.workload.identity/client-id is Azure's fixed annotation key and client-assertion-type the OAuth
# constant, not tenant realm names.
if grep -rnE --exclude-dir=tests -e "$PATTERN" "${CHART_DIR}" | grep -vE 'azure\.workload\.identity/client-id|client-assertion-type' | grep .; then
  fail "tenant or environment identifiers found in chart"
fi

# 2. Balanced Go template braces and no tabs in templates.
for f in "${CHART_DIR}"/templates/*.yaml "${CHART_DIR}"/templates/_helpers.tpl "${CHART_DIR}"/templates/NOTES.txt; do
  open=$(grep -o '{{' "$f" | wc -l); close=$(grep -o '}}' "$f" | wc -l)
  assert_eq "$open" "$close" "unbalanced {{ }} in $f"
  ! grep -qP '\t' "$f" || fail "tab character in $f"
done

# 3. No tag-only or placeholder images anywhere in values or templates.
! grep -rnE 'image: .*:(latest|REPLACE_TAG)' "${CHART_DIR}/values.yaml" "${CHART_DIR}/templates" || fail ":latest or REPLACE_TAG image"
grep -E '^\s+(gateway|sidecar|pulse|image): .*@sha256:[0-9a-f]{64}$' "${CHART_DIR}/values.yaml" | grep -c '' | grep -qE '^4$' || fail "expected 4 digest-pinned image defaults in values.yaml"

# 4. Module templates directory contains documentation only.
[ -f "${CHART_DIR}/templates/modules/README.md" ] || fail "templates/modules/README.md missing"
[ "$(find "${CHART_DIR}/templates/modules" -type f ! -name README.md | wc -l)" = 0 ] || fail "templates/modules must not render objects"
grep -q 'templates/modules/README.md' "${CHART_DIR}/.helmignore" || fail ".helmignore must exclude templates/modules/README.md"

# 5. values.schema.json is valid JSON and forbids unknown top-level keys.
python3 - "${CHART_DIR}/values.schema.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
assert s["additionalProperties"] is False
assert s["$defs"]["profile"]["enum"] == ["lite", "standard", "regulated"]
PY
pass
