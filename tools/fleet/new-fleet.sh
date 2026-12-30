#!/usr/bin/env bash
# Create a customer's fleet repository from the fleet template in one command (plan unit A16, PRD F18).
#
#   tools/fleet/new-fleet.sh <org>/<repo> --inputs fleet-inputs.json --answers install.yaml --release <version>
#                            [--pins <file>] [--template <dir>] [--existing] [--dry-run]
#
# Renders the repository with new-fleet.py into a fresh directory, commits it on main, creates <org>/<repo> as a
# PRIVATE repository with `gh repo create --private --source . --push`, and sets the repository's OIDC subject
# template to repo + context + job_workflow_ref, the claims the installer identity's federated credential matches
# (terraform/azure/modules/identities README). It then lets workflows open pull requests (the adopt-release pins
# PR). A new organization ships with that permission off, and the repository call returns 409 until the
# organization call has run, so the organization call runs first. On a 409 or a missing admin:org scope the
# script prints both calls in that order and, after reading the repository setting back, exits non-zero when
# it is still off. The answers' github.org/fleetRepo must name the same repository.
# Refuses an existing repository: re-render an existing fleet with new-fleet.py on a checkout instead (a diff of the
# generated blocks only). --dry-run renders and commits locally and prints the gh commands without running them.
# Needs python3, git and gh (authenticated with repo scope on <org>).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
die() { echo "new-fleet: $*" >&2; exit 1; }
usage() { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

[ $# -ge 1 ] || usage
repo="$1"; shift
[[ "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+$ ]] || die "first argument must be <org>/<repo>, got $repo"
args=() dry=0 existing=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) dry=1; shift ;;
    --existing) existing=1; shift ;;
    --inputs|--answers|--release|--pins|--template) [ $# -ge 2 ] || die "$1 needs a value"; args+=("$1" "$2"); shift 2 ;;
    -h|--help) usage ;;
    *) die "unknown argument $1" ;;
  esac
done
for t in python3 git; do command -v "$t" > /dev/null || die "$t is required"; done
[ "$dry" = 1 ] || command -v gh > /dev/null || die "gh is required"

answers="" release=""
for ((i = 0; i < ${#args[@]}; i += 2)); do
  case "${args[i]}" in --answers) answers="${args[i + 1]}" ;; --release) release="${args[i + 1]}" ;; esac
done
[ -n "$answers" ] && [ -n "$release" ] || die "--inputs, --answers and --release are required"
named=$(python3 - "$here" "$answers" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
from fleetlib import yamlio
g = (yamlio.load_file(sys.argv[2]) or {}).get("github") or {}
print(f"{g.get('org')}/{g.get('fleetRepo')}")
PY
)
[ "$named" = "$repo" ] || die "the answers name $named, not $repo"

if [ "$dry" = 0 ] && [ "$existing" = 0 ] && gh repo view "$repo" > /dev/null 2>&1; then
  die "$repo already exists; re-render it with tools/fleet/new-fleet.py <checkout> ... (generated blocks only), or pass --existing to push into the empty repository new-repos.sh created"
fi
if [ "$dry" = 0 ] && [ "$existing" = 1 ] && ! gh repo view "$repo" > /dev/null 2>&1; then
  die "$repo does not exist; create it with tools/fleet/new-repos.sh before --existing"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
dir="$work/${repo#*/}"
python3 "$here/new-fleet.py" "$dir" --new-spokes "${args[@]}"
git -C "$dir" init -q -b main
git -C "$dir" add -A
git -C "$dir" -c user.name="${GIT_AUTHOR_NAME:-axle fleet generator}" -c user.email="${GIT_AUTHOR_EMAIL:-noreply@example.invalid}" \
  commit -qm "Fleet repository from the Axle fleet template (release $release)"

org="${repo%%/*}"
oidc=(api -X PUT "repos/$repo/actions/oidc/customization/sub" -F use_default=false
      -f 'include_claim_keys[]=repo' -f 'include_claim_keys[]=context' -f 'include_claim_keys[]=job_workflow_ref')
org_prs=(api -X PUT "orgs/$org/actions/permissions/workflow" -f default_workflow_permissions=read
         -F can_approve_pull_request_reviews=true)
repo_prs=(api -X PUT "repos/$repo/actions/permissions/workflow" -f default_workflow_permissions=read
          -F can_approve_pull_request_reviews=true)
print_actions() {
  echo "new-fleet: an owner runs these in order (the repository call returns 409 until the organization allows it):" >&2
  echo "  gh ${org_prs[*]}" >&2
  echo "  gh ${repo_prs[*]}" >&2
}
if [ "$dry" = 1 ]; then
  echo "dry run: rendered and committed in $dir (kept until this shell exits); would run:"
  if [ "$existing" = 1 ]; then
    echo "  (cd $dir && git remote add origin https://github.com/$repo.git && git push -u origin main)"
  else
    echo "  (cd $dir && gh repo create $repo --private --source . --push)"
  fi
  echo "  gh ${org_prs[*]}"
  echo "  gh ${repo_prs[*]}"
  echo "  gh ${oidc[*]}"
  trap - EXIT
  echo "kept: $dir"
  exit 0
fi
if [ "$existing" = 1 ]; then
  git -C "$dir" remote add origin "https://github.com/$repo.git"
  git -C "$dir" push -u origin main
else
  (cd "$dir" && gh repo create "$repo" --private --source . --push)
fi
gh "${oidc[@]}" > /dev/null
org_ok=0
if gh "${org_prs[@]}" > /dev/null; then org_ok=1; else print_actions; fi
gh "${repo_prs[@]}" > /dev/null || true
allowed=$(gh api "repos/$repo/actions/permissions/workflow" --jq '.can_approve_pull_request_reviews' 2> /dev/null || true)
if [ "$allowed" != "true" ]; then
  if [ "$org_ok" = 1 ]; then print_actions; fi
  die "$repo workflows still cannot open pull requests (can_approve_pull_request_reviews=${allowed:-unread})"
fi
if [ "$existing" = 1 ]; then
  echo "pushed https://github.com/$repo at release $release"
else
  echo "created https://github.com/$repo (private) at release $release"
fi
# Repositories created after 2026-07-15 issue immutable OIDC subjects (repo:<owner>@<id>/<repo>@<id>), which the
# federated credentials match only once Terraform knows the prefix (github_subject_prefixes).
prefix=$(gh api "repos/$repo/actions/oidc/customization/sub" --jq '.sub_claim_prefix // empty' 2> /dev/null || true)
if [ -n "$prefix" ] && [ "$prefix" != "repo:$repo" ]; then
  echo "OIDC: $repo issues immutable subjects; add to terraform.tfvars and apply (azure-hub-install.md 4.3):"
  echo "  github_subject_prefixes = { \"${repo#*/}\" = \"$prefix\" }"
fi
echo "next: set the install workflow's repository variables (tools/install/README.md) and run Actions -> install"
