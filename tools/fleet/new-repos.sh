#!/usr/bin/env bash
# Create the fleet and content repositories before the identities stage (azure-hub-install.md 4.3).
#
#   tools/fleet/new-repos.sh <org> --fleet <name> [--content <name>...] [--adopt] [--dry-run]
#
# Each repository is created private and empty. An existing repository is refused unless --adopt, which leaves
# its commits and only sets the OIDC subject template and the Actions pull-request permission. The fleet
# repository's OIDC claims are repo, context and job_workflow_ref; a content repository's claim is repo.
# The organization Actions permission is set first (a new org returns 409 on the repository call until then).
# The script then prints github_repository_owner, fleet_repository, content_publisher_repositories and
# github_subject_prefixes for terraform.tfvars. --dry-run prints the gh commands and no tfvars.
# Needs gh, authenticated with repo scope on <org> (admin:org to set the organization permission).
set -euo pipefail
die() { echo "new-repos: $*" >&2; exit 1; }
usage() { sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

[ $# -ge 1 ] || usage
org="$1"; shift
[[ "$org" =~ ^[A-Za-z0-9][A-Za-z0-9-]*$ ]] || die "first argument must be a GitHub organization login, got $org"
fleet="" contents=() adopt=0 dry=0
while [ $# -gt 0 ]; do
  case "$1" in
    --fleet) [ $# -ge 2 ] || die "--fleet needs a value"; fleet="$2"; shift 2 ;;
    --content) [ $# -ge 2 ] || die "--content needs a value"; contents+=("$2"); shift 2 ;;
    --adopt) adopt=1; shift ;;
    --dry-run) dry=1; shift ;;
    -h|--help) usage ;;
    *) die "unknown argument $1" ;;
  esac
done
[ -n "$fleet" ] || die "--fleet is required"
command -v gh > /dev/null || die "gh is required"
name_re='^[A-Za-z0-9._-]+$'
[[ "$fleet" =~ $name_re ]] || die "--fleet is not a repository name: $fleet"
if [ "${#contents[@]}" -gt 0 ]; then
  for c in "${contents[@]}"; do [[ "$c" =~ $name_re ]] || die "--content is not a repository name: $c"; done
fi

org_prs=(api -X PUT "orgs/$org/actions/permissions/workflow" -f default_workflow_permissions=read
         -F can_approve_pull_request_reviews=true)
print_actions() { # full
  echo "new-repos: an owner runs these in order:" >&2
  echo "  gh ${org_prs[*]}" >&2
  echo "  gh api -X PUT repos/$1/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true" >&2
}

oidc_put() { # full kind
  if [ "$2" = fleet ]; then
    gh api -X PUT "repos/$1/actions/oidc/customization/sub" -F use_default=false \
      -f 'include_claim_keys[]=repo' -f 'include_claim_keys[]=context' -f 'include_claim_keys[]=job_workflow_ref' > /dev/null
  else
    gh api -X PUT "repos/$1/actions/oidc/customization/sub" -F use_default=false \
      -f 'include_claim_keys[]=repo' > /dev/null
  fi
}

prefixes=""
one() { # name kind
  local name="$1" kind="$2" full="$org/$1"
  local repo_prs=(api -X PUT "repos/$full/actions/permissions/workflow" -f default_workflow_permissions=read
                  -F can_approve_pull_request_reviews=true)
  if [ "$dry" = 1 ]; then
    echo "gh repo create $full --private"
    if [ "$kind" = fleet ]; then
      echo "gh api -X PUT repos/$full/actions/oidc/customization/sub -F use_default=false -f include_claim_keys[]=repo -f include_claim_keys[]=context -f include_claim_keys[]=job_workflow_ref"
    else
      echo "gh api -X PUT repos/$full/actions/oidc/customization/sub -F use_default=false -f include_claim_keys[]=repo"
    fi
    echo "gh ${repo_prs[*]}"
    return 0
  fi
  if gh repo view "$full" > /dev/null 2>&1; then
    [ "$adopt" = 1 ] || die "$full already exists; pass --adopt to keep its commits and set OIDC and Actions"
  else
    gh repo create "$full" --private
  fi
  oidc_put "$full" "$kind"
  gh "${repo_prs[@]}" > /dev/null || print_actions "$full"
  local allowed prefix
  allowed=$(gh api "repos/$full/actions/permissions/workflow" --jq '.can_approve_pull_request_reviews' 2> /dev/null || true)
  [ "$allowed" = "true" ] || die "$full workflows still cannot open pull requests"
  prefix=$(gh api "repos/$full/actions/oidc/customization/sub" --jq '.sub_claim_prefix // empty' 2> /dev/null || true)
  if [ -n "$prefix" ] && [ "$prefix" != "repo:$full" ]; then
    prefixes="${prefixes}${name} ${prefix}"$'\n'
  fi
}

if [ "$dry" = 1 ]; then
  echo "gh ${org_prs[*]}"
else
  gh "${org_prs[@]}" > /dev/null || print_actions "$org/$fleet"
fi
one "$fleet" fleet
if [ "${#contents[@]}" -gt 0 ]; then
  for c in "${contents[@]}"; do one "$c" content; done
fi
[ "$dry" = 1 ] && exit 0

{
  echo "github_repository_owner = \"$org\""
  echo "fleet_repository        = \"$fleet\""
  if [ "${#contents[@]}" -eq 0 ]; then
    echo "content_publisher_repositories = []"
  else
    echo "content_publisher_repositories = ["
    for c in "${contents[@]}"; do echo "  \"$c\","; done
    echo "]"
  fi
  echo "github_subject_prefixes = {"
  if [ -n "$prefixes" ]; then
    while read -r name prefix; do
      [ -n "$name" ] || continue
      echo "  \"$name\" = \"$prefix\""
    done <<< "$prefixes"
  fi
  echo "}"
}
