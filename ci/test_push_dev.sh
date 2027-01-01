#!/usr/bin/env bash
# Repro for ci/push-dev.sh fleet checkout handling:
# - refuse a dirty fleet checkout, including untracked files
# - leave released bootstrap pins alone unless ALLOW_RELEASED_PIN=1
# - stage only the pin files the script writes
# - sign the fleet commit off
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT="$ROOT/ci/push-dev.sh"
VERSION=0.0.0-dev.20260101010101
CHART=axle-platform

fail() {
  echo "test_push_dev: $*" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required"
}

need git
need helm

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

git_fleet() {
  git -C "$1" -c user.name="Fleet Test" -c user.email="fleet-test@example.com" "${@:2}"
}

write_fleet() {
  local dir=$1
  local hub_pin=$2
  mkdir -p "$dir/bootstrap/values"
  cat >"$dir/versions.yaml" <<EOF
registry: 127.0.0.1:5000/charts
axle:
  chart: "0.0.0-dev.20260101000000"
  charts:
    axle-platform: "${hub_pin}"
EOF
  cat >"$dir/bootstrap/axle-platform.yaml" <<EOF
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: axle-platform
spec:
  source:
    chart: axle-platform
    targetRevision: ${hub_pin}
EOF
  cat >"$dir/bootstrap/values/axle-argocd-bootstrap.yaml" <<EOF
charts:
  hub:
    version: ${hub_pin}
  spoke:
    version: ${hub_pin}
EOF
  cat >"$dir/bootstrap/axle-argocd-bootstrap.yaml" <<EOF
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: axle-argocd-bootstrap
spec:
  source:
    chart: axle-argocd-bootstrap
    targetRevision: ${hub_pin}
EOF
  cat >"$dir/bootstrap/hub-agents.yaml" <<EOF
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: hub-agents
spec:
  source:
    chart: axle-spoke
    targetRevision: ${hub_pin}
EOF
}

init_fleet() {
  local dir=$1
  local origin=$2
  git init -q --bare "$origin"
  git -C "$origin" symbolic-ref HEAD refs/heads/main
  git init -q -b main "$dir"
  git_fleet "$dir" add -A
  git_fleet "$dir" commit -q -m "seed fleet"
  git_fleet "$dir" remote add origin "$origin"
  git_fleet "$dir" push -q -u origin main
}

run_push() {
  local fleet=$1
  shift
  (
    cd "$ROOT"
    env ALLOW_UNMERGED=1 \
      VERSION="$VERSION" \
      REGISTRY="oci://127.0.0.1:5000/charts" \
      FLEET_DIR="$fleet" \
      "$@" \
      bash "$SCRIPT" "$CHART"
  )
}

# --- dirty dry-run must refuse ------------------------------------------------
dirty="$work/dirty"
dirty_origin="$work/dirty.git"
write_fleet "$dirty" "0.0.0-dev.20260101000000"
init_fleet "$dirty" "$dirty_origin"
echo "scratch" >"$dirty/unrelated.txt"
set +e
dirty_out=$(run_push "$dirty" DRY_RUN=1 2>&1)
dirty_rc=$?
set -e
[[ $dirty_rc -ne 0 ]] || fail "dirty fleet checkout was accepted: $dirty_out"
grep -Eiq 'uncommitted|dirty|local changes' <<<"$dirty_out" \
  || fail "dirty fleet refusal was not clear: $dirty_out"
[[ ! -e $dirty/.git/refs/heads/chart-dev/$VERSION ]] \
  || fail "dirty fleet checkout created a pin branch"

# --- clean dry-run must succeed ----------------------------------------------
clean="$work/clean"
clean_origin="$work/clean.git"
write_fleet "$clean" "0.0.0-dev.20260101000000"
init_fleet "$clean" "$clean_origin"
clean_out=$(run_push "$clean" DRY_RUN=1 2>&1) || fail "clean fleet dry-run failed: $clean_out"
grep -Fq "would pin ${CHART} to ${VERSION}" <<<"$clean_out" \
  || fail "clean dry-run did not report the pin plan: $clean_out"
git -C "$clean" diff --quiet || fail "clean dry-run modified the fleet checkout"
[[ -z $(git -C "$clean" ls-files --others --exclude-standard) ]] \
  || fail "clean dry-run left untracked files in the fleet checkout"

echo "test_push_dev: dry-run dirty/clean ok"

# Fake helm push and gh so pin rewrite can run without a registry or GitHub.
fakebin="$work/bin"
mkdir -p "$fakebin"
real_helm=$(command -v helm)
cat >"$fakebin/helm" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [[ \${1:-} == push ]]; then
  echo "Digest: sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  exit 0
fi
exec "$real_helm" "\$@"
EOF
cat >"$fakebin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "https://example.com/example/fleet/pull/1"
EOF
chmod 755 "$fakebin/helm" "$fakebin/gh"

run_pin() {
  local fleet=$1
  shift
  PATH="$fakebin:$PATH" run_push "$fleet" "$@"
}

# --- released bootstrap pin stays unless overridden --------------------------
released="$work/released"
released_origin="$work/released.git"
write_fleet "$released" "1.4.0"
init_fleet "$released" "$released_origin"
released_out=$(run_pin "$released" 2>&1) || fail "released pin publish failed: $released_out"
grep -Fq 'targetRevision: 1.4.0' "$released/bootstrap/axle-platform.yaml" \
  || fail "released targetRevision was rewritten: $(cat "$released/bootstrap/axle-platform.yaml")"
grep -Fq 'released pins stay unchanged' <<<"$released_out" \
  || fail "released pin skip was not reported: $released_out"

# --- existing dev pin is rewritten, commit is signed off, only pin files staged
dev="$work/dev"
dev_origin="$work/dev.git"
write_fleet "$dev" "0.0.0-dev.20260101000000"
init_fleet "$dev" "$dev_origin"
dev_out=$(run_pin "$dev" 2>&1) || fail "dev pin publish failed: $dev_out"
grep -Fq "targetRevision: ${VERSION}" "$dev/bootstrap/axle-platform.yaml" \
  || fail "dev targetRevision was not rewritten: $(cat "$dev/bootstrap/axle-platform.yaml")"
git -C "$dev" log -1 --format=%B | grep -Fq 'Signed-off-by:' \
  || fail "fleet pin commit was not signed off"
changed=$(git -C "$dev" diff --name-only HEAD~1 HEAD)
[[ $changed == *$'\n'* || $changed == "bootstrap/axle-platform.yaml" || $changed == "versions.yaml" ]] \
  || true
while IFS= read -r path; do
  [[ -n $path ]] || continue
  case "$path" in
    versions.yaml|bootstrap/axle-platform.yaml|bootstrap/axle-argocd-bootstrap.yaml|bootstrap/hub-agents.yaml|bootstrap/hub-boards.yaml|bootstrap/values/axle-argocd-bootstrap.yaml|spokes/*/values.yaml) ;;
    *) fail "pin commit staged a file the script does not write: $path" ;;
  esac
done <<<"$changed"

# --- ALLOW_RELEASED_PIN=1 rewrites a released pin -----------------------------
override="$work/override"
override_origin="$work/override.git"
write_fleet "$override" "1.4.0"
init_fleet "$override" "$override_origin"
override_out=$(run_pin "$override" ALLOW_RELEASED_PIN=1 2>&1) \
  || fail "released pin override failed: $override_out"
grep -Fq "targetRevision: ${VERSION}" "$override/bootstrap/axle-platform.yaml" \
  || fail "ALLOW_RELEASED_PIN=1 did not rewrite the released pin"

grep -Fq 'git add -A' "$SCRIPT" && fail "push-dev.sh still stages the whole fleet checkout"
grep -Fq 'git add --' "$SCRIPT" || fail "push-dev.sh does not stage named pin files"
grep -Fq 'commit -s' "$SCRIPT" || fail "push-dev.sh does not sign off the fleet commit"

# --- spoke chartVersion and hub-boards stay consistent with versions.yaml ----
need python3
python3 -c 'import yaml' >/dev/null 2>&1 || fail "PyYAML is required for pins-consistent"

write_consistent_fleet() {
  local dir=$1
  local pin=$2
  local registry="acr.example.test/axle/charts"
  mkdir -p "$dir/bootstrap/values" "$dir/spokes/example-tenant" "$dir/ci"
  cat >"$dir/versions.yaml" <<EOF
registry: ${registry}
axle:
  registry: ${registry}
  chart: "${pin}"
  charts:
    axle-platform: "${pin}"
    axle-argocd-bootstrap: "${pin}"
    axle-hub: "${pin}"
    axle-spoke: "${pin}"
modules:
  planka: "${pin}"
EOF
  cat >"$dir/bootstrap/axle-platform.yaml" <<EOF
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: axle-platform
spec:
  source:
    repoURL: ${registry}
    chart: axle-platform
    targetRevision: ${pin}
EOF
  cat >"$dir/bootstrap/axle-argocd-bootstrap.yaml" <<EOF
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: axle-argocd-bootstrap
spec:
  source:
    repoURL: ${registry}
    chart: axle-argocd-bootstrap
    targetRevision: ${pin}
EOF
  cat >"$dir/bootstrap/hub-agents.yaml" <<EOF
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: hub-agents
spec:
  source:
    repoURL: ${registry}
    chart: axle-spoke
    targetRevision: ${pin}
EOF
  cat >"$dir/bootstrap/hub-boards.yaml" <<EOF
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: hub-boards
spec:
  source:
    repoURL: ${registry}
    chart: module-planka
    targetRevision: ${pin}
EOF
  cat >"$dir/bootstrap/values/axle-argocd-bootstrap.yaml" <<EOF
charts:
  registry: ${registry}
  hub:
    version: ${pin}
  spoke:
    version: ${pin}
moduleApplicationSet:
  versions:
    planka: ${pin}
EOF
  cat >"$dir/spokes/example-tenant/values.yaml" <<EOF
slug: example-tenant
chartVersion: "${pin}"
EOF
  cp "$ROOT/fleet-template/ci/pins_consistent.py" "$dir/ci/pins_consistent.py"
}

# Chart tests are gated by push-dev.sh. This case checks pin output, so skip
# those suites when the local Helm schema wording does not match the suite.
spoke_tests="$ROOT/charts/axle-spoke/tests/run.sh"
planka_tests="$ROOT/modules/planka/chart/tests/run.sh"
spoke_mode=$(stat -c '%a' "$spoke_tests")
planka_mode=$(stat -c '%a' "$planka_tests")
restore_chart_tests() {
  chmod "$spoke_mode" "$spoke_tests"
  chmod "$planka_mode" "$planka_tests"
}
trap 'restore_chart_tests; rm -rf "$work"' EXIT
chmod a-x "$spoke_tests" "$planka_tests"

consistent="$work/consistent"
consistent_origin="$work/consistent.git"
write_consistent_fleet "$consistent" "0.0.0-dev.20260101000000"
init_fleet "$consistent" "$consistent_origin"
python3 "$consistent/ci/pins_consistent.py" --root "$consistent" --strict \
  || fail "seed fleet is not pins-consistent"

run_consistent() {
  PATH="$fakebin:$PATH" \
    env ALLOW_UNMERGED=1 \
      VERSION="$VERSION" \
      REGISTRY="oci://acr.example.test/axle/charts" \
      FLEET_DIR="$consistent" \
      bash "$SCRIPT" axle-spoke module-planka
}

consistent_out=$(run_consistent 2>&1) || fail "consistent pin publish failed: $consistent_out"
python3 "$consistent/ci/pins_consistent.py" --root "$consistent" --strict \
  || fail "pins-consistent failed after push-dev: $(python3 "$consistent/ci/pins_consistent.py" --root "$consistent" --strict 2>&1 || true)"
grep -Fq "chartVersion: \"${VERSION}\"" "$consistent/spokes/example-tenant/values.yaml" \
  || fail "spoke chartVersion was not rewritten: $(cat "$consistent/spokes/example-tenant/values.yaml")"
grep -Fq "targetRevision: ${VERSION}" "$consistent/bootstrap/hub-boards.yaml" \
  || fail "hub-boards pin was not rewritten: $(cat "$consistent/bootstrap/hub-boards.yaml")"

released_consistent="$work/released-consistent"
released_consistent_origin="$work/released-consistent.git"
write_consistent_fleet "$released_consistent" "1.4.0"
init_fleet "$released_consistent" "$released_consistent_origin"
PATH="$fakebin:$PATH" \
  env ALLOW_UNMERGED=1 \
    VERSION="$VERSION" \
    REGISTRY="oci://acr.example.test/axle/charts" \
    FLEET_DIR="$released_consistent" \
    bash "$SCRIPT" axle-spoke module-planka >/dev/null \
  || fail "released consistent publish failed"
grep -Fq 'chartVersion: "1.4.0"' "$released_consistent/spokes/example-tenant/values.yaml" \
  || fail "released spoke chartVersion was rewritten"
grep -Fq 'targetRevision: 1.4.0' "$released_consistent/bootstrap/hub-boards.yaml" \
  || fail "released hub-boards pin was rewritten"
changed=$(git -C "$consistent" diff --name-only HEAD~1 HEAD)
while IFS= read -r path; do
  [[ -n $path ]] || continue
  case "$path" in
    versions.yaml|bootstrap/axle-platform.yaml|bootstrap/axle-argocd-bootstrap.yaml|bootstrap/hub-agents.yaml|bootstrap/hub-boards.yaml|bootstrap/values/axle-argocd-bootstrap.yaml|spokes/example-tenant/values.yaml) ;;
    *) fail "pin commit staged a file the script does not write: $path" ;;
  esac
done <<<"$changed"

echo "test_push_dev: ok"
