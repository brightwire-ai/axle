#!/usr/bin/env bash
# The publication scan reads patterns only from SCRUB_DENYLIST and fails when
# a tracked file outside oss/ matches. Hits inside oss/ are ignored, and the
# match text is not printed.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
scan="$root/tools/oss/scan.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }

[ -f "$scan" ] || fail "missing $scan"

setup() {
  local dir=$1
  rm -rf "$dir"
  mkdir -p "$dir/oss" "$dir/docs" "$dir/services"
  git -C "$dir" init -q
  git -C "$dir" config user.email scan-test@example.com
  git -C "$dir" config user.name scan-test
}

commit() {
  local dir=$1
  git -C "$dir" add -A
  git -C "$dir" -c user.email=scan-test@example.com -c user.name=scan-test commit -q -m fixture
}

run_scan() {
  local dir=$1
  local deny=$2
  local out=$3
  local err=$4
  (
    cd "$dir"
    SCRUB_DENYLIST="$deny" bash "$scan"
  ) >"$out" 2>"$err"
}

# A content hit outside oss/ fails. The same token under oss/ does not,
# and the matching line body is not printed.
setup "$work/repo"
printf 'acme\n' >"$work/repo/oss/note.md"
printf 'plain\n' >"$work/repo/services/ok.txt"
printf 'hello acme there\n' >"$work/repo/docs/hit.md"
commit "$work/repo"
set +e
run_scan "$work/repo" $'acme\n# comment\n\n' "$work/out" "$work/err"
rc=$?
set -e
[ "$rc" -eq 1 ] || fail "content hit exit $rc, wanted 1; stderr=$(cat "$work/err")"
grep -q '^docs/hit.md:1:$' "$work/out" || fail "missing content hit line: $(cat "$work/out")"
grep -q 'oss/note.md' "$work/out" && fail "oss hit was reported: $(cat "$work/out")"
grep -q 'services/ok.txt' "$work/out" && fail "clean file was reported: $(cat "$work/out")"
grep -q 'hello acme there' "$work/out" && fail "match text was printed: $(cat "$work/out")"
ok "content hit outside oss fails and redacts the line"

# A path hit whose body is clean still fails.
setup "$work/repo"
printf 'plain\n' >"$work/repo/services/acme-notes.txt"
printf 'plain\n' >"$work/repo/services/ok.txt"
commit "$work/repo"
set +e
run_scan "$work/repo" 'acme' "$work/out" "$work/err"
rc=$?
set -e
[ "$rc" -eq 1 ] || fail "path hit exit $rc, wanted 1"
grep -q '^services/acme-notes.txt:1:$' "$work/out" || fail "missing path hit: $(cat "$work/out")"
grep -q 'services/ok.txt' "$work/out" && fail "clean path was reported"
ok "path hit fails"

# Only oss/ matches: clean.
setup "$work/repo"
printf 'acme\n' >"$work/repo/oss/note.md"
printf 'plain\n' >"$work/repo/docs/clean.md"
commit "$work/repo"
set +e
run_scan "$work/repo" 'acme' "$work/out" "$work/err"
rc=$?
set -e
[ "$rc" -eq 0 ] || fail "oss-only exit $rc, wanted 0; out=$(cat "$work/out")"
[ ! -s "$work/out" ] || fail "oss-only produced output: $(cat "$work/out")"
ok "hits inside oss are ignored"

# Unset, empty, and comment-only denylists fail closed.
setup "$work/repo"
printf 'plain\n' >"$work/repo/docs/clean.md"
commit "$work/repo"
(
  cd "$work/repo"
  unset SCRUB_DENYLIST
  set +e
  bash "$scan" >"$work/out" 2>"$work/err"
  rc=$?
  set -e
  [ "$rc" -eq 2 ] || fail "unset exit $rc, wanted 2"
)
(
  cd "$work/repo"
  set +e
  SCRUB_DENYLIST='' bash "$scan" >"$work/out" 2>"$work/err"
  rc=$?
  set -e
  [ "$rc" -eq 2 ] || fail "empty exit $rc, wanted 2"
)
(
  cd "$work/repo"
  set +e
  SCRUB_DENYLIST=$'# just a comment\n\n' bash "$scan" >"$work/out" 2>"$work/err"
  rc=$?
  set -e
  [ "$rc" -eq 2 ] || fail "comment-only exit $rc, wanted 2"
)
(
  cd "$work/repo"
  set +e
  SCRUB_DENYLIST='(' bash "$scan" >"$work/out" 2>"$work/err"
  rc=$?
  set -e
  [ "$rc" -eq 2 ] || fail "bad regex exit $rc, wanted 2"
)
ok "missing or invalid denylist exits 2"

# A clean tree with a real expression exits 0.
(
  cd "$work/repo"
  set +e
  SCRUB_DENYLIST='acme' bash "$scan" >"$work/out" 2>"$work/err"
  rc=$?
  set -e
  [ "$rc" -eq 0 ] || fail "clean tree exit $rc, wanted 0; out=$(cat "$work/out") err=$(cat "$work/err")"
)
ok "clean tree exits 0"

echo "scan tests passed"
