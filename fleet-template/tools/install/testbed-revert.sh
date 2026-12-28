#!/usr/bin/env bash
# Auto-revert a failed release adoption commit on a testbed fleet (AXLE_TESTBED=true) (#1908).
# Opens a revert PR, dispatches ci.yml on it, waits for check runs (works on GitHub Free without branch rulesets),
# and merges the revert PR when checks pass. Never touches non-adoption commits.
. "$(dirname "$0")/lib.sh"

[ "${AXLE_TESTBED:-}" = "true" ] || die "testbed-revert requires AXLE_TESTBED=true"
need git gh python3

cd "$FLEET"
head_subject=$(git log -1 --format=%s HEAD)
case "$head_subject" in
  "chore(release): adopt Axle release "*) ;;
  *) die "refusing to auto-revert non-adoption commit: $head_subject" ;;
esac

release=$(meta release)
short_sha=$(git rev-parse --short=8 HEAD)
safe_rel=$(printf '%s' "$release" | tr -c 'A-Za-z0-9._-' '-')
branch="revert/release-${safe_rel}-${short_sha}"

git config user.name "${GIT_COMMITTER_NAME:-axle testbed-verify}"
git config user.email "${GIT_COMMITTER_EMAIL:-axle-testbed@users.noreply.github.com}"
git checkout -q -B "$branch"
git revert --no-edit HEAD > /dev/null || die "git revert HEAD failed"
git push -q --force-with-lease origin "HEAD:refs/heads/$branch" || die "pushing $branch failed"

pr_body="Automated revert of failed testbed adoption commit \`${short_sha}\` (release \`${release}\`)."
if ! gh pr view "$branch" --json number > /dev/null 2>&1; then
  gh pr create --base main --head "$branch" --title "Revert failed testbed adoption of $release" --body "$pr_body" > /dev/null ||
    die "creating revert PR for $branch failed"
fi
pr_json=$(gh pr view "$branch" --json number,headRefOid)
read -r pr_num head_sha < <(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d["number"], d["headRefOid"])' "$pr_json")

# PRs created by GITHUB_TOKEN do not trigger workflows automatically; dispatch ci.yml like adopt.sh.
# shellcheck disable=SC2015  # deliberate fallback notice on dispatch failure
gh workflow run ci.yml --ref "$branch" > /dev/null 2>&1 && log "CI dispatched on $branch" ||
  log "could not dispatch ci.yml on $branch; waiting on existing checks"

timeout_secs="${REVERT_CI_TIMEOUT:-900}"
poll_secs="${REVERT_POLL_SECONDS:-15}"
deadline=$(( $(date +%s) + timeout_secs ))
repo="${GITHUB_REPOSITORY:-}"

while :; do
  if [ -n "$repo" ]; then
    checks_json=$(gh api "repos/${repo}/commits/${head_sha}/check-runs")
  else
    checks_json=$(gh api "commits/${head_sha}/check-runs")
  fi
  status=$(python3 -c '
import json, sys
runs = json.loads(sys.argv[1]).get("check_runs") or []
if not runs:
    print("pending")
elif any(r.get("status") != "completed" for r in runs):
    print("pending")
elif any(r.get("conclusion") not in ("success", "neutral", "skipped") for r in runs):
    print("failed")
else:
    print("passed")
' "$checks_json")
  case "$status" in
    passed) break ;;
    failed) die "revert PR #$pr_num failed CI checks; leaving PR open for hub admin" ;;
  esac
  [ "$(date +%s)" -lt "$deadline" ] || die "timed out waiting for revert PR #$pr_num CI checks"
  [ "$poll_secs" -gt 0 ] && sleep "$poll_secs"
done

gh pr merge "$pr_num" --squash --delete-branch > /dev/null || die "merging revert PR #$pr_num failed"
log "merged revert PR #$pr_num for failed adoption of $release"
