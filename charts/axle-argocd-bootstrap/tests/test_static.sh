#!/usr/bin/env bash
source "$(dirname "$0")/lib.sh"
PATTERN='(^|[^a-z-])client-[a-z]+|civil'.'glyph|[a-z0-9-]+\.brightwire\.ai|projects/[0-9]{6,}'
# azure.workload.identity/client-id is Azure's fixed annotation key and client-assertion-type the OAuth constant
# (registry-credential-refresher.yaml), not tenant realm names.
if grep -rnE --exclude-dir=tests -e "$PATTERN" "${CHART_DIR}" | grep -vE 'azure\.workload\.identity/client-id|client-assertion-type' | grep .; then fail "tenant or environment identifiers found"; fi
for f in "${CHART_DIR}"/templates/*.yaml "${CHART_DIR}"/templates/_helpers.tpl; do
  ! grep -qP '\t' "$f" || fail "tab character in $f"
done
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
grep -q 'clientSecret: \$oidc' "${CHART_DIR}/argocd-values.yaml" || fail "argocd-values must reference the secret by key, not value"
python3 - "${CHART_DIR}" <<'PY' || fail "chart version or networkPolicy assertion"
import sys
from pathlib import Path
import yaml

chart_dir = Path(sys.argv[1])
chart = yaml.safe_load((chart_dir / "Chart.yaml").read_text())
version = (chart.get("annotations") or {}).get("axle.dev/argocd-chart-version")
if version != "10.20.14":
    raise SystemExit(f"expected Chart.yaml axle.dev/argocd-chart-version=10.20.14, got {version!r}")

vals = yaml.safe_load((chart_dir / "argocd-values.yaml").read_text())
np_create = ((vals.get("global") or {}).get("networkPolicy") or {}).get("create")
if np_create is not True:
    raise SystemExit(f"expected argocd-values.yaml global.networkPolicy.create is True, got {np_create!r}")

appproj = (chart_dir / "templates/appproject-tenants.yaml").read_text()
if "v3.1.0" in appproj:
    raise SystemExit("templates/appproject-tenants.yaml still references v3.1.0")
PY
! grep -rniE 'password:|token: [A-Za-z0-9]{12,}' "${CHART_DIR}" --exclude-dir=tests || fail "credential-shaped value in chart"
pass
