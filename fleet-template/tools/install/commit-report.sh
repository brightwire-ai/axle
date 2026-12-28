#!/usr/bin/env bash
# Commit the conformance report (conformance.sh wrote its path to $RUN/report-path) to main; when main refuses the
# push (branch protection), push branch install/<run> and open a pull request instead. Needs git and, for the
# fallback, gh with GH_TOKEN.
. "$(dirname "$0")/lib.sh"
[ -f "$RUN/report-path" ] || { log "no report to commit"; exit 0; }
out=$(cat "$RUN/report-path")
cd "$FLEET"
git config user.name "${GIT_COMMITTER_NAME:-axle install}"
git config user.email "${GIT_COMMITTER_EMAIL:-axle-install@users.noreply.github.com}"
git add "$out"
git diff --cached --quiet && { log "report $out already committed"; exit 0; }
git commit -q -m "docs(install): conformance report of install run ${GITHUB_RUN_ID:-local}"
if git push -q origin HEAD:main 2> "$RUN/push.err"; then
  log "report committed to main: $out"
  exit 0
fi
branch="install/${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
git push -q origin "HEAD:refs/heads/$branch" || die "pushing $branch failed"
gh pr create --base main --head "$branch" --title "docs(install): conformance report of install run ${GITHUB_RUN_ID:-local}" \
  --body "Conformance report of the install workflow run (main refused a direct push: $(head -1 "$RUN/push.err"))." > /dev/null ||
  die "opening the report pull request failed"
log "report pushed to $branch and proposed as a pull request"
