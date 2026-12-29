#!/usr/bin/env bash
# The AppProject CRD check must use the pinned Argo CD CRDs checked into the
# repo. A live download of those files is what failed the chart suite on HTTP 429.
source "$(dirname "$0")/lib.sh"

crd_tag="v3.6.7"
fixture_dir="$(dirname "$0")/../../test-fixtures/argocd/${crd_tag}"
script="$(dirname "$0")/test_spoke_appprojects.sh"

[ -d "$fixture_dir" ] || fail "missing vendored Argo CD CRD directory ${fixture_dir}"
[ -f "${fixture_dir}/README.md" ] || fail "vendored CRD directory needs a refresh README"

for f in applicationset-crd.yaml appproject-crd.yaml application-crd.yaml; do
  path="${fixture_dir}/${f}"
  [ -s "$path" ] || fail "missing vendored Argo CD ${crd_tag} ${f}"
  grep -q '^kind: CustomResourceDefinition$' "$path" || fail "${f} is not a CustomResourceDefinition"
done

grep -q 'raw.githubusercontent.com/argoproj/argo-cd' "$script" \
  && fail "test_spoke_appprojects.sh still downloads Argo CD CRDs"
grep -q 'test-fixtures/argocd' "$script" \
  || fail "test_spoke_appprojects.sh does not read the vendored Argo CD CRDs"

pass
