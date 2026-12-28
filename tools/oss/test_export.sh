#!/usr/bin/env bash
# Snapshot export: one commit, no history, drop and move rows omitted, oss/
# omitted, and the scrub scan plus gitleaks fail closed.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
export_sh=$root/tools/oss/export-snapshot.sh
# A stand-in token. It is not an installation name.
FAKE=fixture-customer-name
# Pieces of a synthetic gitleaks canary. Each piece is too short to be a
# finding; the fixture file joins them at runtime.
leak_word=api_key
leak_sep=' = "'
leak_a=abcd1234
leak_b=efgh5678
leak_c=ijkl9012

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }

[[ -f $export_sh ]] || fail "missing $export_sh"
command -v gitleaks >/dev/null 2>&1 || fail "gitleaks is not on PATH"
command -v python3 >/dev/null 2>&1 || fail "python3 is not on PATH"

if grep -nE 'git[[:space:]]+push|git[[:space:]]+remote[[:space:]]+add|gh[[:space:]]+repo' "$export_sh" "$root/tools/oss/export_plan.py"; then
  fail "export tool contains a remote write"
fi
ok "export tool has no remote write"

git_identity() {
  git -C "$1" config user.email fixture@example.com
  git -C "$1" config user.name fixture
}

commit_all() {
  git -C "$1" add -A
  git -C "$1" commit -q -m "$2"
}

write_makefile() {
  python3 - "$1/Makefile" <<'PY'
import pathlib, sys
pathlib.Path(sys.argv[1]).write_text(
    ".PHONY: test lint-docs\n"
    "test:\n"
    "\tbash tests/unit.sh\n"
    "lint-docs:\n"
    "\tbash tests/doclint.sh\n",
    encoding="utf-8",
)
PY
}

seed() {
  local dir=$1
  local mode=$2
  rm -rf "$dir"
  mkdir -p "$dir/docs/audits" "$dir/private/install" "$dir/oss" "$dir/services" "$dir/tests"
  git -C "$dir" init -q -b main
  git_identity "$dir"
  printf 'ok\n' >"$dir/services/app.txt"
  printf '# Fixture\n' >"$dir/README.md"
  printf '# Guide\n\nSee [README](README.md).\n' >"$dir/docs/guide.md"
  printf 'keep\n' >"$dir/docs/keep.md"
  printf '%s\n' "$FAKE" >"$dir/docs/audits/internal.md"
  printf '%s\n' "$FAKE" >"$dir/private/install/filled.env"
  printf '%s\n' "$FAKE" >"$dir/oss/note.md"
  printf 'ignore\n' >"$dir/.gitleaksignore"
  printf '%s\n' "$FAKE" >"$dir/services/history.txt"
  write_makefile "$dir"
  cat >"$dir/tests/unit.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
test -f services/app.txt
grep -qx ok services/app.txt
test -f docs/keep.md
test -f docs/guide.md
test ! -e docs/audits/internal.md
test ! -e private/install/filled.env
test ! -e oss
test ! -e services/history.txt
test ! -e .gitleaksignore
EOF
  cat >"$dir/tests/doclint.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
test -f docs/guide.md
test -f README.md
grep -q 'README.md' docs/guide.md
EOF
  cat >"$dir/oss/SCRUB.md" <<'EOF'
# Classification

| File | Action |
|---|---|
| `docs/audits/internal.md` | drop |
| `private/install/filled.env` | move |
| `docs/keep.md` | rewrite |
EOF
  commit_all "$dir" first
  rm "$dir/services/history.txt"
  commit_all "$dir" second
  if [[ $mode == hit ]]; then
    printf '%s\n' "$FAKE" >"$dir/docs/keep.md"
    commit_all "$dir" hit
  elif [[ $mode == leak ]]; then
    printf '%s%s%s%s%s"\n' "$leak_word" "$leak_sep" "$leak_a" "$leak_b" "$leak_c" >"$dir/services/leak.txt"
    commit_all "$dir" leak
  fi
}

run_export() {
  local dir=$1
  local out=$2
  local deny=$3
  (
    cd "$dir" || exit 1
    SCRUB_DENYLIST="$deny" bash "$export_sh" HEAD "$out"
  )
}

# Denylist failures happen before any snapshot is written.
set +e
env -u SCRUB_DENYLIST bash "$export_sh" HEAD "$work/unset-out" >"$work/unset.out" 2>"$work/unset.err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "unset denylist exit $rc, wanted 2"
grep -q 'SCRUB_DENYLIST is unset' "$work/unset.err" || fail "unset message: $(cat "$work/unset.err")"
[[ ! -e $work/unset-out ]] || fail "unset denylist left an output directory"
ok "unset denylist exits 2"

set +e
SCRUB_DENYLIST='' bash "$export_sh" HEAD "$work/empty-out" >"$work/empty.out" 2>"$work/empty.err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "empty denylist exit $rc, wanted 2"
grep -q 'SCRUB_DENYLIST has no expression' "$work/empty.err" || fail "empty message: $(cat "$work/empty.err")"
ok "empty denylist exits 2"

set +e
SCRUB_DENYLIST=$'# comment only\n\n' bash "$export_sh" HEAD "$work/comment-out" >"$work/comment.out" 2>"$work/comment.err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "comment-only denylist exit $rc, wanted 2"
ok "comment-only denylist exits 2"

# Clean export: the seeded name is only in history, a drop row, a move row,
# and oss/. The kept tree passes its unit test and doc lint with no denylist.
seed "$work/repo" clean
src=$(git -C "$work/repo" rev-parse HEAD)
parent=$(git -C "$work/repo" rev-parse 'HEAD^')
run_export "$work/repo" "$work/out" "$FAKE"
[[ -d $work/out/.git ]] || fail "snapshot is not a git repository"
[[ $(git -C "$work/out" rev-list --count --all) -eq 1 ]] || fail "snapshot history is not one commit"
if git -C "$work/out" rev-parse --verify 'HEAD^' >/dev/null 2>&1; then
  fail "snapshot commit has a parent"
fi
if git -C "$work/out" cat-file -t "$parent" >/dev/null 2>&1; then
  fail "snapshot contains a source commit"
fi
[[ $(git -C "$work/out" rev-parse HEAD) != "$src" ]] || fail "snapshot reused the source commit"
[[ $(git -C "$work/out" log -1 --format=%s) == "Snapshot of ${src}" ]] || fail "snapshot message"
[[ $(git -C "$work/out" log -1 --format='%an %ae') == 'Axle snapshot snapshot@example.com' ]] || fail "snapshot author"
[[ -z $(git -C "$work/out" remote) ]] || fail "snapshot has a remote"
[[ ! -e $work/out/docs/audits/internal.md ]] || fail "drop row was exported"
[[ ! -e $work/out/private/install/filled.env ]] || fail "move row was exported"
[[ ! -e $work/out/oss ]] || fail "oss was exported"
[[ ! -e $work/out/.gitleaksignore ]] || fail "gitleaksignore was exported"
[[ ! -e $work/out/services/history.txt ]] || fail "deleted history was exported"
[[ -f $work/out/docs/keep.md ]] || fail "rewrite row was omitted"
[[ -f $work/out/services/app.txt ]] || fail "kept file was omitted"
if git -C "$work/out" grep -I -e "$FAKE" HEAD >/dev/null 2>&1; then
  fail "snapshot contains the seeded name"
fi
[[ -f $work/out.manifest.json ]] || fail "manifest was not written"
manifest_mode=$(python3 -c 'import os, stat, sys; print(oct(stat.S_IMODE(os.stat(sys.argv[1]).st_mode))[2:])' "$work/out.manifest.json")
[[ $manifest_mode == 600 ]] || fail "manifest is not private to the owner (mode $manifest_mode)"
if grep -F -q "$FAKE" "$work/out.manifest.json"; then
  fail "manifest contains the seeded name"
fi
python3 - "$work/out.manifest.json" "$src" "$(git -C "$work/out" rev-parse HEAD)" <<'PY'
import json, sys
manifest, source, snapshot = sys.argv[1:]
data = json.load(open(manifest, encoding="utf-8"))
assert data["schema"] == 1
assert data["source"] == source
assert data["snapshot"] == snapshot
assert data["scan"] == "pass"
assert data["gitleaks"] == "pass"
excluded = {item["path"]: item["reason"] for item in data["excluded"]}
assert excluded["docs/audits/internal.md"] == "drop"
assert excluded["private/install/filled.env"] == "move"
assert excluded["oss/note.md"] == "private"
assert excluded["oss/SCRUB.md"] == "private"
assert excluded[".gitleaksignore"] == "private"
assert "docs/keep.md" in data["included"]
assert "services/app.txt" in data["included"]
assert "services/history.txt" not in data["included"]
assert set(data["included"]).isdisjoint(excluded)
assert data["included_count"] == len(data["included"])
assert data["excluded_count"] == len(data["excluded"])
assert data["excluded_by_reason"]["drop"] >= 1
assert data["excluded_by_reason"]["move"] >= 1
assert data["excluded_by_reason"]["private"] >= 1
PY
env -u SCRUB_DENYLIST -u GH_TOKEN -u GITHUB_TOKEN -u GITLEAKS_CONFIG -u GITLEAKS_CONFIG_TOML \
  make -C "$work/out" test >/dev/null
env -u SCRUB_DENYLIST make -C "$work/out" lint-docs >/dev/null
ok "clean export is one commit, scanned, and its tests pass with no denylist"

# A directory prefix is applied before the scan. A file that would otherwise
# be kept under modules/akaunting/ is omitted, and a denylist hit in that
# directory does not fail the export.
grep -qx 'modules/akaunting/' "$root/tools/oss/exclude-prefixes.txt" \
  || fail "prefix list does not name modules/akaunting/"
seed "$work/prefix" clean
mkdir -p "$work/prefix/modules/akaunting" "$work/prefix/modules/keptmod"
printf 'kept-akaunting\n' >"$work/prefix/modules/akaunting/kept.txt"
printf '%s\n' "$FAKE" >"$work/prefix/modules/akaunting/flagged.txt"
printf 'kept-sibling\n' >"$work/prefix/modules/keptmod/kept.txt"
commit_all "$work/prefix" prefix
set +e
(
  cd "$work/prefix" || exit 1
  SCRUB_DENYLIST="$FAKE" bash "$export_sh" HEAD "$work/prefix-out"
) >"$work/prefix.out" 2>"$work/prefix.err"
rc=$?
set -e
[[ $rc -eq 0 ]] || fail "prefix export exit $rc, wanted 0; err=$(cat "$work/prefix.err") out=$(cat "$work/prefix.out")"
[[ -f $work/prefix-out/modules/keptmod/kept.txt ]] || fail "sibling outside the prefix was omitted"
[[ ! -e $work/prefix-out/modules/akaunting ]] || fail "prefix directory was exported"
[[ ! -e $work/prefix-out/modules/akaunting/kept.txt ]] || fail "kept prefix file was exported"
[[ ! -e $work/prefix-out/modules/akaunting/flagged.txt ]] || fail "flagged prefix file was exported"
if grep -F -q "$FAKE" "$work/prefix.out" "$work/prefix.err" "$work/prefix-out.manifest.json"; then
  fail "seeded name was printed"
fi
if git -C "$work/prefix-out" grep -I -e "$FAKE" HEAD >/dev/null 2>&1; then
  fail "snapshot contains the seeded name"
fi
python3 - "$work/prefix-out.manifest.json" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
excluded = {item["path"]: item["reason"] for item in data["excluded"]}
assert excluded["modules/akaunting/kept.txt"] == "excluded"
assert excluded["modules/akaunting/flagged.txt"] == "excluded"
assert "modules/keptmod/kept.txt" in data["included"]
assert "modules/akaunting/kept.txt" not in data["included"]
assert "modules/akaunting/flagged.txt" not in data["included"]
assert data["excluded_by_reason"]["excluded"] >= 2
assert data["scan"] == "pass"
PY
ok "prefix exclusion omits a kept file and a scan hit, and export exits 0"

# An unsafe prefix is refused before a snapshot is written.
printf '../secret\n' >"$work/bad-prefixes.txt"
git -C "$work/prefix" ls-tree -r -z --name-only HEAD >"$work/badprefix.z"
set +e
python3 "$root/tools/oss/export_plan.py" exclusions \
  --scrub "$work/prefix/oss/SCRUB.md" \
  --source "$work/badprefix.z" \
  --prefixes "$work/bad-prefixes.txt" \
  --output "$work/badprefix.tsv" >"$work/badprefix.out" 2>"$work/badprefix.err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "bad prefix exit $rc, wanted 2"
grep -q 'exclude prefix is not a safe relative path' "$work/badprefix.err" \
  || fail "bad prefix message: $(cat "$work/badprefix.err")"
ok "unsafe exclude prefix exits 2"

# The seeded name in a kept file fails the export and leaves nothing behind.
seed "$work/hit" hit
set +e
run_export "$work/hit" "$work/hit-out" "$FAKE" >"$work/hit.out" 2>"$work/hit.err"
rc=$?
set -e
[[ $rc -eq 1 ]] || fail "seeded name exit $rc, wanted 1; err=$(cat "$work/hit.err")"
grep -qx 'docs/keep.md:1:' "$work/hit.out" || fail "seeded hit line: $(cat "$work/hit.out")"
if grep -F -q "$FAKE" "$work/hit.out" "$work/hit.err"; then
  fail "seeded name was printed"
fi
[[ ! -e $work/hit-out ]] || fail "failed export left a snapshot"
[[ ! -e $work/hit-out.manifest.json ]] || fail "failed export left a manifest"
ok "seeded name in a kept file fails closed"

# A synthetic token in a kept file fails gitleaks and prints no token.
seed "$work/leak" leak
set +e
run_export "$work/leak" "$work/leak-out" "$FAKE" >"$work/leak.out" 2>"$work/leak.err"
rc=$?
set -e
[[ $rc -eq 1 ]] || fail "gitleaks exit $rc, wanted 1; err=$(cat "$work/leak.err") out=$(cat "$work/leak.out")"
grep -q 'services/leak.txt:1:generic-api-key' "$work/leak.out" || fail "gitleaks line: $(cat "$work/leak.out")"
if grep -F -q "${leak_a}${leak_b}${leak_c}" "$work/leak.out" "$work/leak.err"; then
  fail "gitleaks token was printed"
fi
[[ ! -e $work/leak-out ]] || fail "gitleaks failure left a snapshot"
ok "gitleaks finding fails closed"

# A bad expression fails closed.
seed "$work/bad" clean
set +e
run_export "$work/bad" "$work/bad-out" '(' >"$work/bad.out" 2>"$work/bad.err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "bad expression exit $rc, wanted 2"
[[ ! -e $work/bad-out ]] || fail "bad expression left a snapshot"
ok "rejected denylist exits 2"

# Missing classification fails closed.
mkdir -p "$work/noscrub"
git -C "$work/noscrub" init -q -b main
git_identity "$work/noscrub"
printf 'ok\n' >"$work/noscrub/README.md"
commit_all "$work/noscrub" only
set +e
run_export "$work/noscrub" "$work/noscrub-out" "$FAKE" >"$work/noscrub.out" 2>"$work/noscrub.err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "missing scrub exit $rc, wanted 2"
grep -q 'oss/SCRUB.md is missing' "$work/noscrub.err" || fail "missing scrub message: $(cat "$work/noscrub.err")"
[[ ! -e $work/noscrub-out ]] || fail "missing scrub left a snapshot"
ok "missing oss/SCRUB.md exits 2"

# An existing output directory is left alone.
mkdir -p "$work/exists"
printf 'keep\n' >"$work/exists/marker"
set +e
run_export "$work/repo" "$work/exists" "$FAKE" >"$work/exists.out" 2>"$work/exists.err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "existing out exit $rc, wanted 2"
grep -qx keep "$work/exists/marker" || fail "existing out directory was modified"
ok "existing out directory is refused"

# The output may not sit inside the source checkout.
set +e
(cd "$work/repo" && SCRUB_DENYLIST="$FAKE" bash "$export_sh" HEAD "$work/repo/nested") >"$work/inside.out" 2>"$work/inside.err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "inside out exit $rc, wanted 2"
[[ ! -e $work/repo/nested ]] || fail "inside out directory was created"
[[ -z $(git -C "$work/repo" status --porcelain) ]] || fail "source checkout was modified"
ok "out directory inside the source is refused"

# Parent segments and a symlink that points out of the tree are refused,
# and a file outside the tree is not removed.
printf 'safe\n' >"$work/canary"
mkdir -p "$work/linked"
printf 'safe\n' >"$work/linked/canary"
seed "$work/escape" clean
ln -s "$work/linked" "$work/escape/via"
cat >"$work/escape/oss/SCRUB.md" <<'EOF'
# Classification

| File | Action |
|---|---|
| `via/canary` | drop |
| `docs/keep.md` | rewrite |
EOF
commit_all "$work/escape" escape
set +e
run_export "$work/escape" "$work/escape-out" "$FAKE" >"$work/escape.out" 2>"$work/escape.err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "symlink escape exit $rc, wanted 2; err=$(cat "$work/escape.err")"
grep -qx safe "$work/linked/canary" || fail "symlink target was removed"
[[ ! -e $work/escape-out ]] || fail "symlink escape left a snapshot"
ok "symlink that leaves the tree is refused"

seed "$work/dotdot" clean
cat >"$work/dotdot/oss/SCRUB.md" <<'EOF'
# Classification

| File | Action |
|---|---|
| `../canary` | drop |
EOF
commit_all "$work/dotdot" dotdot
set +e
run_export "$work/dotdot" "$work/dotdot-out" "$FAKE" >"$work/dotdot.out" 2>"$work/dotdot.err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "parent path exit $rc, wanted 2"
grep -qx safe "$work/canary" || fail "parent path removed a file outside the tree"
ok "parent path in a scrub row is refused"

# Conflicting actions fail closed.
seed "$work/conflict" clean
cat >"$work/conflict/oss/SCRUB.md" <<'EOF'
# Classification

| File | Action |
|---|---|
| `docs/keep.md` | drop |
| `docs/keep.md` | move |
EOF
commit_all "$work/conflict" conflict
set +e
run_export "$work/conflict" "$work/conflict-out" "$FAKE" >"$work/conflict.out" 2>"$work/conflict.err"
rc=$?
set -e
[[ $rc -eq 2 ]] || fail "conflict exit $rc, wanted 2"
grep -q 'different action' "$work/conflict.err" || fail "conflict message: $(cat "$work/conflict.err")"
ok "conflicting scrub actions are refused"

# A final symlink is unlinked and its target outside the tree stays.
seed "$work/link" clean
ln -s "$work/canary" "$work/link/docs/outside-link"
cat >"$work/link/oss/SCRUB.md" <<'EOF'
# Classification

| File | Action |
|---|---|
| `docs/outside-link` | drop |
| `docs/audits/internal.md` | drop |
| `private/install/filled.env` | move |
| `docs/keep.md` | rewrite |
EOF
commit_all "$work/link" link
run_export "$work/link" "$work/link-out" "$FAKE"
[[ ! -e $work/link-out/docs/outside-link ]] || fail "symlink was exported"
grep -qx safe "$work/canary" || fail "unlinking a symlink removed its target"
ok "final symlink is unlinked without following it"

# The export reaches git through PATH and still does not push or add a remote.
seed "$work/wrapped" clean
real_git=$(command -v git)
mkdir -p "$work/bin"
cat >"$work/bin/git" <<'EOF'
#!/bin/bash
set -euo pipefail
args=("$@")
i=0
cmd=""
while [[ $i -lt ${#args[@]} ]]; do
  a=${args[$i]}
  case $a in
    -C|-c|--git-dir|--work-tree)
      i=$((i + 2))
      continue
      ;;
    -*)
      i=$((i + 1))
      continue
      ;;
    *)
      cmd=$a
      break
      ;;
  esac
done
case $cmd in
  push|send-pack)
    echo "blocked git $cmd" >&2
    exit 99
    ;;
esac
if [[ $cmd == remote ]]; then
  next=${args[$((i + 1))]:-}
  if [[ $next == add || $next == set-url ]]; then
    echo "blocked git remote $next" >&2
    exit 99
  fi
fi
exec "$REAL_GIT" "$@"
EOF
cat >"$work/bin/gh" <<'EOF'
#!/bin/bash
echo "blocked gh $*" >&2
exit 99
EOF
chmod +x "$work/bin/git" "$work/bin/gh"
(
  cd "$work/wrapped" || exit 1
  PATH="$work/bin:$PATH" REAL_GIT="$real_git" SCRUB_DENYLIST="$FAKE" \
    bash "$export_sh" HEAD "$work/wrapped-out"
)
[[ -z $(git -C "$work/wrapped-out" remote) ]] || fail "wrapped snapshot has a remote"
ok "export does not push or create a remote"

# A relative --root still prunes directories left empty by a removal.
mkdir -p "$work/rel/tree/modules/akaunting/sub"
printf 'x\n' >"$work/rel/tree/modules/akaunting/sub/a.txt"
printf 'y\n' >"$work/rel/tree/keep.txt"
printf 'excluded\tmodules/akaunting/sub/a.txt\n' >"$work/rel/ex.tsv"
(cd "$work/rel" && python3 "$here/export_plan.py" remove --root tree --exclusions ex.tsv) \
  || fail "relative root removal failed"
[[ ! -e $work/rel/tree/modules ]] || fail "relative root left an empty directory"
[[ -d $work/rel/tree && -f $work/rel/tree/keep.txt ]] || fail "relative root removal touched the root or a kept file"
ok "relative root prunes empty directories"

echo "export tests passed"
