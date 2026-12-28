#!/usr/bin/env bash
# Real-name check for the layering guard.
#
# The placeholder PATTERN in .github/workflows/ci.yml is public and holds no
# real customer names. The real names come only from the SCRUB_DENYLIST
# environment variable (the repository secret of the same name), in the format
# tools/oss/scan.sh documents: newline-separated extended regular expressions,
# with blank lines and # comments ignored.
#
# SCRUB_DENYLIST unset or empty (pull request CI never receives it, so a fork
# pull request cannot reach it; .github/workflows/real-names.yml runs this
# check with the secret on the merge queue, main and a schedule): print a note that the real-name check did not run and exit 0. The
# placeholder check is still the only one that ran; this script never reports
# it as the real-name check.
# SCRUB_DENYLIST set: run tools/oss/scan.sh over every tracked file outside
# oss/. A hit is printed as path:line: only; the matched text and the
# expressions are never printed. Exit 1 on a hit, and also when the value is set
# but has no expression or an invalid one (fail closed on a broken secret).
set -euo pipefail

root=$(git rev-parse --show-toplevel)
cd "$root"

if [[ -z ${SCRUB_DENYLIST:-} ]]; then
  msg="SCRUB_DENYLIST is not set (pull request CI never receives it; .github/workflows/real-names.yml runs this check): the real-name check did not run; only the placeholder pattern was checked"
  if [[ -n ${GITHUB_ACTIONS:-} ]]; then
    printf '::notice title=real-name check skipped::%s\n' "$msg"
  fi
  printf 'note: %s\n' "$msg"
  exit 0
fi

# scan.sh's own messages start with SCRUB_DENYLIST. Other stderr (git grep
# quotes an invalid expression) is dropped so a broken secret is not echoed.
err=$(mktemp)
trap 'rm -f "$err"' EXIT
set +e
bash tools/oss/scan.sh 2>"$err"
rc=$?
set -e
grep '^SCRUB_DENYLIST' "$err" >&2 || true
case $rc in
  0)
    printf 'real-name check ok (SCRUB_DENYLIST)\n'
    ;;
  1)
    if [[ -n ${GITHUB_ACTIONS:-} ]]; then
      printf '::error::a tracked file matches an entry in SCRUB_DENYLIST (paths and lines above; the text is not printed)\n'
    fi
    printf 'real-name check failed: the paths and lines above match SCRUB_DENYLIST\n' >&2
    exit 1
    ;;
  *)
    printf 'SCRUB_DENYLIST is set but has no usable expression (see the scan error above)\n' >&2
    exit 1
    ;;
esac
