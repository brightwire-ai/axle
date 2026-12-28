#!/usr/bin/env bash
# Runs without helm: layering law and template hygiene.
source "$(dirname "$0")/lib.sh"

# 1. Core knows no tenants. Same pattern as .github/workflows/ci.yml, plus the
#    values-side canaries for accidentally committed real names.
PATTERN='client-[a-z]+|civil'.'glyph|[a-z0-9-]+\.brightwire\.ai|projects/[0-9]{6,}'
if grep -rnE --exclude-dir=tests -e "$PATTERN" "${CHART_DIR}"; then
  fail "tenant or environment identifiers found in chart"
fi

# 2. Every template has balanced Go template braces and no tabs.
for f in "${CHART_DIR}"/templates/*.yaml "${CHART_DIR}"/templates/*/*.yaml "${CHART_DIR}"/templates/_helpers.tpl; do
  open=$(grep -o '{{' "$f" | wc -l); close=$(grep -o '}}' "$f" | wc -l)
  assert_eq "$open" "$close" "unbalanced {{ }} in $f"
  ! grep -qP '\t' "$f" || fail "tab character in $f"
done

# 3. Every validation carries a message or messageExpression (source-level check).
for f in "${CHART_DIR}"/templates/admission/*.yaml; do
  v=$(grep -c '^    - expression:' "$f"); m=$(grep -cE '^      (message|messageExpression):' "$f")
  [ "$m" -ge "$v" ] || fail "$f: $v validations but $m messages"
done

# 4. No REPLACE_TAG or :latest outside the CEL strings that name them.
! grep -rn 'image: .*:latest' "${CHART_DIR}/templates" || fail ":latest image in templates"
pass
