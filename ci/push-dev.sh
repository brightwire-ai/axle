#!/usr/bin/env bash
# Publish charts as a unique dev prerelease and pin the fleet to it by PR.
#
#   VERSION=0.0.0-dev.<UTC ts> REGISTRY=oci://... FLEET_DIR=... [DRY_RUN=1] [ALLOW_RELEASED_PIN=1] ci/push-dev.sh <chart>...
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
#   bootstrap/hub-boards.yaml                  targetRevision (module-planka)
#   spokes/<slug>/values.yaml                  chartVersion (axle-spoke)
#   versions.yaml modules.<name> and bootstrap/values/axle-argocd-bootstrap.yaml
#   moduleApplicationSet.versions.<name>       for module charts (module-<name>, modules/<name>/chart)
# Charts a fleet does not consume are pushed but leave no pin.
#
# Fleet pin rewrite: a pin moves only when it already holds a 0.0.0-dev
# version. A released pin stays unchanged unless ALLOW_RELEASED_PIN=1.
# The fleet checkout must be clean, including untracked files. The pin
# commit stages only the files this script writes and is signed off.
set -euo pipefail

VERSION="${VERSION:?VERSION is required (0.0.0-dev.<UTC timestamp>)}"
REGISTRY="${REGISTRY:-}"
FLEET_DIR="${FLEET_DIR:-}"
DRY_RUN="${DRY_RUN:-0}"
ALLOW_RELEASED_PIN="${ALLOW_RELEASED_PIN:-0}"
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

fleet_checkout_dirty() {
  local dir=$1
  git -C "$dir" diff --quiet || return 0
  git -C "$dir" diff --cached --quiet || return 0
  [ -z "$(git -C "$dir" ls-files --others --exclude-standard)" ] || return 0
  return 1
}

if [ -n "$FLEET_DIR" ]; then
  [ -d "$FLEET_DIR/.git" ] || [ -f "$FLEET_DIR/.git" ] || { echo "FLEET_DIR is not a git checkout: $FLEET_DIR" >&2; exit 2; }
  if fleet_checkout_dirty "$FLEET_DIR"; then
    echo "refusing to continue: fleet checkout has uncommitted or untracked changes this script did not make" >&2
    exit 2
  fi
fi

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

pin_file() { # file, sed expression; only when the file exists
  local rel=$1
  local f="$FLEET_DIR/$rel"
  shift
  [ -f "$f" ] || return 0
  local rendered
  rendered="$work/pin-$(printf '%s' "$rel" | tr '/' '_')" || true
  sed -E "$@" "$f" > "$rendered"
  cat "$rendered" > "$f"
}
has() { local x; for x in "${CHARTS[@]}"; do [ "$x" = "$1" ] && return 0; done; return 1; }

# Pin files this script writes. Staging is limited to this list.
FLEET_PIN_FILES=(
  versions.yaml
  bootstrap/values/axle-argocd-bootstrap.yaml
  bootstrap/hub-agents.yaml
  bootstrap/hub-boards.yaml
  bootstrap/axle-platform.yaml
  bootstrap/axle-argocd-bootstrap.yaml
)

pin_versions_key() { # key
  local key=$1
  if [ "$ALLOW_RELEASED_PIN" = 1 ]; then
    pin_file versions.yaml 's|^([[:space:]]*'"$key"':[[:space:]]*)"?[^"]+"?|\1"'"$VERSION"'"|'
  else
    pin_file versions.yaml 's|^([[:space:]]*'"$key"':[[:space:]]*)"?0\.0\.0-dev[^"[:space:]]*"?|\1"'"$VERSION"'"|'
  fi
}

pin_bootstrap_version() { # file, range start
  local file=$1 range=$2
  if [ "$ALLOW_RELEASED_PIN" = 1 ]; then
    pin_file "$file" "$range"' s|(version:[[:space:]]*).*|\1'"$VERSION"'|'
  else
    pin_file "$file" "$range"' s|(version:[[:space:]]*)"?0\.0\.0-dev[^"[:space:]]*"?|\1'"$VERSION"'|'
  fi
}

pin_target_revision() { # file, chart name
  local file=$1 chart=$2
  if [ "$ALLOW_RELEASED_PIN" = 1 ]; then
    pin_file "$file" '/chart: '"$chart"'/,/targetRevision:/ s|(targetRevision:[[:space:]]*).*|\1'"$VERSION"'|'
  else
    pin_file "$file" '/chart: '"$chart"'/,/targetRevision:/ s|(targetRevision:[[:space:]]*)"?0\.0\.0-dev[^"[:space:]]*"?|\1'"$VERSION"'|'
  fi
}

pin_spoke_chart_versions() {
  local f rel
  for f in "$FLEET_DIR"/spokes/*/values.yaml; do
    [ -f "$f" ] || continue
    rel=${f#"$FLEET_DIR"/}
    if [ "$ALLOW_RELEASED_PIN" = 1 ]; then
      pin_file "$rel" 's|^([[:space:]]*chartVersion:[[:space:]]*).*|\1"'"$VERSION"'"|'
    else
      pin_file "$rel" 's|^([[:space:]]*chartVersion:[[:space:]]*)"?0\.0\.0-dev[^"[:space:]]*"?|\1"'"$VERSION"'"|'
    fi
  done
}

pin_module_bootstrap_version() { # module name
  local m=$1
  if [ "$ALLOW_RELEASED_PIN" = 1 ]; then
    pin_file bootstrap/values/axle-argocd-bootstrap.yaml '/^moduleApplicationSet:/,/^[a-z]/ { /^[[:space:]]*versions:/,/^[[:space:]]*[a-zA-Z]*:[[:space:]]*$/ s|^([[:space:]]*'"$m"':[[:space:]]*).*|\1'"$VERSION"'| }'
  else
    pin_file bootstrap/values/axle-argocd-bootstrap.yaml '/^moduleApplicationSet:/,/^[a-z]/ { /^[[:space:]]*versions:/,/^[[:space:]]*[a-zA-Z]*:[[:space:]]*$/ s|^([[:space:]]*'"$m"':[[:space:]]*)"?0\.0\.0-dev[^"[:space:]]*"?|\1'"$VERSION"'| }'
  fi
}

fleet_branch="chart-dev/$VERSION"
(
  cd "$FLEET_DIR"
  git fetch -q origin main
  if [ "$DRY_RUN" = 1 ]; then echo "+ (dry-run) git checkout -b $fleet_branch origin/main"; else git checkout -q -b "$fleet_branch" origin/main; fi
)
if [ "$DRY_RUN" != 1 ]; then
  # versions.yaml axle.chart is the spoke chart pin: move it only when axle-spoke is published
  # (live finding: a module publish rewrote it to a module chart version).
  has axle-spoke && pin_versions_key chart
  for c in "${CHARTS[@]}"; do pin_versions_key "$c"; done
  has axle-hub   && pin_bootstrap_version bootstrap/values/axle-argocd-bootstrap.yaml '/^[[:space:]]*hub:/,/version:/'
  has axle-spoke && pin_bootstrap_version bootstrap/values/axle-argocd-bootstrap.yaml '/^[[:space:]]*spoke:/,/version:/'
  # The hub agents Application (Phase 6) sources axle-spoke directly.
  has axle-spoke && [ -f "$FLEET_DIR/bootstrap/hub-agents.yaml" ] && pin_target_revision bootstrap/hub-agents.yaml axle-spoke
  has axle-spoke && pin_spoke_chart_versions
  has axle-platform && pin_target_revision bootstrap/axle-platform.yaml axle-platform
  has axle-argocd-bootstrap && pin_target_revision bootstrap/axle-argocd-bootstrap.yaml axle-argocd-bootstrap
  # Module charts: versions.yaml modules.<name> and the bootstrap moduleApplicationSet.versions.<name>.
  for c in "${CHARTS[@]}"; do
    [[ "$c" == module-* ]] || continue; m=${c#module-}
    if [ "$ALLOW_RELEASED_PIN" = 1 ]; then
      pin_file versions.yaml '/^modules:/,/^[a-z]/ s|^([[:space:]]*'"$m"':[[:space:]]*)"?[^"]+"?|\1"'"$VERSION"'"|'
    else
      pin_file versions.yaml '/^modules:/,/^[a-z]/ s|^([[:space:]]*'"$m"':[[:space:]]*)"?0\.0\.0-dev[^"[:space:]]*"?|\1"'"$VERSION"'"|'
    fi
    pin_module_bootstrap_version "$m"
    if [ "$c" = module-planka ] && [ -f "$FLEET_DIR/bootstrap/hub-boards.yaml" ]; then
      pin_target_revision bootstrap/hub-boards.yaml module-planka
    fi
  done
  (
    cd "$FLEET_DIR"
    if git diff --quiet; then
      echo "fleet has no writable pin for ${CHARTS[*]}; nothing to PR"
      if [ "$ALLOW_RELEASED_PIN" != 1 ]; then
        echo "released pins stay unchanged unless ALLOW_RELEASED_PIN=1"
      fi
      exit 0
    fi
    body="Dev chart publish from axle \`$rev\` (branch \`$branch\`).

| Chart | Version | Digest |
|---|---|---|
$(for c in "${CHARTS[@]}"; do echo "| $c | $VERSION | $(get_digest "$c") |"; done)

Argo follows exact versions only; merging moves the pinned Applications to this build. Runbook: axle docs/runbooks/chart-publishing.md."
    staged=()
    pin_files=("${FLEET_PIN_FILES[@]}")
    for f in spokes/*/values.yaml; do
      [ -f "$f" ] && pin_files+=("$f")
    done
    for f in "${pin_files[@]}"; do
      if [ -f "$f" ] && ! git diff --quiet -- "$f"; then
        staged+=("$f")
      fi
    done
    [ ${#staged[@]} -gt 0 ] || { echo "fleet pin files were unchanged after rewrite; nothing to PR"; exit 0; }
    git add -- "${staged[@]}"
    git -c user.name="${GIT_AUTHOR_NAME:-axle-publisher}" -c user.email="${GIT_AUTHOR_EMAIL:-axle-publisher@axle.invalid}" commit -s -q -m "chore(charts): pin ${CHARTS[*]} to $VERSION (axle $rev)" -m "$body"
    git push -q -u origin "$fleet_branch"
    gh pr create --fill --title "chore(charts): pin ${CHARTS[*]} to $VERSION" --body "$body"
  )
else
  echo "+ (dry-run) would pin ${CHARTS[*]} to $VERSION in $FLEET_DIR and open PR from $fleet_branch"
fi
