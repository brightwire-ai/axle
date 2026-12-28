#!/usr/bin/env bash
# Publish charts as a unique dev prerelease and pin the fleet to it by PR.
#
#   VERSION=0.0.0-dev.<UTC ts> REGISTRY=oci://... FLEET_DIR=... [DRY_RUN=1] ci/push-dev.sh <chart>...
#
# Why: several agents pushing `0.0.0-dev` concurrently overwrote each other and
# Argo's repo-server caches a tag for its lifetime (status doc findings 14, 17,
# 21). A timestamped prerelease is immutable in practice, sorts monotonically
# (numeric prerelease identifier), never needs a repo-server restart, and the
# fleet PR is the single place where "which dev build is live" is decided.
#
# The fleet pins it edits (all exact versions, never a range or a floating tag):
#   versions.yaml                              axle.chart, axle.charts.<chart>
#   bootstrap/values/axle-argocd-bootstrap.yaml charts.hub.version, charts.spoke.version
#   bootstrap/axle-platform.yaml               targetRevision (axle-platform)
#   bootstrap/axle-argocd-bootstrap.yaml       targetRevision (axle-argocd-bootstrap)
#   bootstrap/hub-agents.yaml                  targetRevision (axle-spoke, hub agents Application)
#   versions.yaml modules.<name> and bootstrap/values/axle-argocd-bootstrap.yaml
#   moduleApplicationSet.versions.<name>       for module charts (module-<name>, modules/<name>/chart)
# Charts a fleet does not consume are pushed but leave no pin.
set -euo pipefail

VERSION="${VERSION:?VERSION is required (0.0.0-dev.<UTC timestamp>)}"
REGISTRY="${REGISTRY:-}"
FLEET_DIR="${FLEET_DIR:-}"
DRY_RUN="${DRY_RUN:-0}"
CHARTS=("$@")
[ ${#CHARTS[@]} -gt 0 ] || { echo "usage: ci/push-dev.sh <chart>..." >&2; exit 2; }
[[ "$VERSION" =~ ^0\.0\.0-dev\.[0-9]{14}$ ]] || { echo "VERSION must look like 0.0.0-dev.YYYYMMDDhhmmss, got $VERSION" >&2; exit 2; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Chart tests use GNU date/grep features. Homebrew installs those tools as
# keg-only binaries on macOS, so make them visible when present while leaving
# Linux PATHs unchanged.
if [ "$(uname -s)" = Darwin ]; then
  for gnubin in /opt/homebrew/opt/coreutils/libexec/gnubin /usr/local/opt/coreutils/libexec/gnubin /opt/homebrew/opt/grep/libexec/gnubin /usr/local/opt/grep/libexec/gnubin; do
    [ -d "$gnubin" ] && PATH="$gnubin:$PATH"
  done
  export PATH
fi

# Dev charts come from merged main: refuse a dirty tree or a non-main branch unless overridden.
branch=$(git rev-parse --abbrev-ref HEAD)
if [ "${ALLOW_UNMERGED:-0}" != 1 ]; then
  [ "$branch" = main ] || { echo "refusing to publish from branch '$branch' (set ALLOW_UNMERGED=1 to override)" >&2; exit 2; }
  # shellcheck disable=SC2015  # third command runs when the && chain is false, including a failing middle command
  git diff --quiet && git diff --cached --quiet || { echo "refusing to publish from a dirty tree" >&2; exit 2; }
fi
rev=$(git rev-parse --short HEAD)

if [ -z "$REGISTRY" ] && [ -n "$FLEET_DIR" ] && [ -f "$FLEET_DIR/versions.yaml" ]; then
  REGISTRY="oci://$(awk '$1 == "registry:" { print $2; exit }' "$FLEET_DIR/versions.yaml")"
fi
[ -n "$REGISTRY" ] || { echo "REGISTRY (oci://...) is required, or FLEET_DIR with versions.yaml axle.registry" >&2; exit 2; }
[[ "$REGISTRY" == oci://* ]] || { echo "REGISTRY must start with oci://" >&2; exit 2; }
[ "$REGISTRY" != oci:// ] || { echo "versions.yaml contains no registry value" >&2; exit 2; }

run() { if [ "$DRY_RUN" = 1 ]; then echo "+ (dry-run) $*"; else echo "+ $*"; "$@"; fi; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
digest_file() { printf '%s/digest-%s\n' "$work" "$1"; }
set_digest() { printf '%s\n' "$2" > "$(digest_file "$1")"; }
get_digest() { cat "$(digest_file "$1")"; }
# Chart directory: charts/<c>, or modules/<name>/chart for module charts (module-<name>).
chart_dir() { if [ -f "charts/$1/Chart.yaml" ]; then echo "charts/$1"; elif [[ "$1" == module-* ]] && [ -f "modules/${1#module-}/chart/Chart.yaml" ]; then echo "modules/${1#module-}/chart"; fi; }
for c in "${CHARTS[@]}"; do
  dir=$(chart_dir "$c"); [ -n "$dir" ] || { echo "no such chart: $c" >&2; exit 2; }
  helm lint "$dir" >/dev/null
  if [ -x "$dir/tests/run.sh" ]; then (cd "$dir" && bash tests/run.sh >/dev/null) || { echo "chart tests failed: $c" >&2; exit 1; }; fi
  helm package "$dir" --version "$VERSION" --destination "$work" >/dev/null
  tgz="$work/$c-$VERSION.tgz"
  if [ "$DRY_RUN" = 1 ]; then
    echo "+ (dry-run) helm push $tgz $REGISTRY"
    set_digest "$c" "dry-run"
  else
    out=$(helm push "$tgz" "$REGISTRY" 2>&1) || { echo "$out" >&2; exit 1; }
    set_digest "$c" "$(sed -nE 's/^Digest:\s*//p' <<<"$out")"
    echo "pushed $c $VERSION $(get_digest "$c")"
  fi
done

[ -n "$FLEET_DIR" ] || { echo "no FLEET_DIR: charts pushed as $VERSION, no fleet pin changed"; exit 0; }
[ -d "$FLEET_DIR/.git" ] || [ -f "$FLEET_DIR/.git" ] || { echo "FLEET_DIR is not a git checkout: $FLEET_DIR" >&2; exit 2; }

pin_file() { # file, sed expression; only when the file exists
  local f="$FLEET_DIR/$1"; shift
  [ -f "$f" ] || return 0
  local rendered
  rendered="$work/pin-$(basename "$f")" || true
  sed -E "$@" "$f" > "$rendered"
  cat "$rendered" > "$f"
}
has() { local x; for x in "${CHARTS[@]}"; do [ "$x" = "$1" ] && return 0; done; return 1; }

fleet_branch="chart-dev/$VERSION"
(
  cd "$FLEET_DIR"
  git fetch -q origin main
  if [ "$DRY_RUN" = 1 ]; then echo "+ (dry-run) git checkout -b $fleet_branch origin/main"; else git checkout -q -b "$fleet_branch" origin/main; fi
)
if [ "$DRY_RUN" != 1 ]; then
  # versions.yaml axle.chart is the spoke chart pin: move it only when axle-spoke is published
  # (live finding: a module publish rewrote it to a module chart version).
  has axle-spoke && pin_file versions.yaml "s|^(\s*chart:\s*)\"?0\.0\.0-dev[^\"]*\"?|\1\"$VERSION\"|"
  for c in "${CHARTS[@]}"; do pin_file versions.yaml "s|^(\s*$c:\s*)\"?0\.0\.0-dev[^\"]*\"?|\1\"$VERSION\"|"; done
  has axle-hub   && pin_file bootstrap/values/axle-argocd-bootstrap.yaml "/^\s*hub:/,/version:/ s|(version:\s*).*|\1$VERSION|"
  has axle-spoke && pin_file bootstrap/values/axle-argocd-bootstrap.yaml "/^\s*spoke:/,/version:/ s|(version:\s*).*|\1$VERSION|"
  # The hub agents Application (Phase 6) sources axle-spoke directly.
  has axle-spoke && [ -f "$FLEET_DIR/bootstrap/hub-agents.yaml" ] && pin_file bootstrap/hub-agents.yaml "/chart: axle-spoke/,/targetRevision:/ s|(targetRevision:\s*).*|\1$VERSION|"
  has axle-platform && pin_file bootstrap/axle-platform.yaml "/chart: axle-platform/,/targetRevision:/ s|(targetRevision:\s*).*|\1$VERSION|"
  has axle-argocd-bootstrap && pin_file bootstrap/axle-argocd-bootstrap.yaml "/chart: axle-argocd-bootstrap/,/targetRevision:/ s|(targetRevision:\s*).*|\1$VERSION|"
  # Module charts: versions.yaml modules.<name> and the bootstrap moduleApplicationSet.versions.<name>.
  for c in "${CHARTS[@]}"; do
    [[ "$c" == module-* ]] || continue; m=${c#module-}
    pin_file versions.yaml "/^modules:/,/^[a-z]/ s|^(\s*$m:\s*)\"?0\.0\.0-dev[^\"]*\"?|\1\"$VERSION\"|"
    pin_file bootstrap/values/axle-argocd-bootstrap.yaml "/^moduleApplicationSet:/,/^[a-z]/ { /^\s*versions:/,/^\s*[a-zA-Z]*:\s*$/ s|^(\s*$m:\s*).*|\1$VERSION| }"
  done
  (
    cd "$FLEET_DIR"
    if git diff --quiet; then echo "fleet has no pin for ${CHARTS[*]}; nothing to PR"; exit 0; fi
    body="Dev chart publish from axle \`$rev\` (branch \`$branch\`).

| Chart | Version | Digest |
|---|---|---|
$(for c in "${CHARTS[@]}"; do echo "| $c | $VERSION | $(get_digest "$c") |"; done)

Argo follows exact versions only; merging moves the pinned Applications to this build. Runbook: axle docs/runbooks/chart-publishing.md."
    git add -A
    git -c user.name="${GIT_AUTHOR_NAME:-axle-publisher}" -c user.email="${GIT_AUTHOR_EMAIL:-axle-publisher@axle.invalid}" commit -q -m "chore(charts): pin ${CHARTS[*]} to $VERSION (axle $rev)" -m "$body"
    git push -q -u origin "$fleet_branch"
    gh pr create --fill --title "chore(charts): pin ${CHARTS[*]} to $VERSION" --body "$body"
  )
else
  echo "+ (dry-run) would pin ${CHARTS[*]} to $VERSION in $FLEET_DIR and open PR from $fleet_branch"
fi
