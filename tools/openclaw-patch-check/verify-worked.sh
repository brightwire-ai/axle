#!/usr/bin/env bash
# Verify the worked name-scoped patches against one OpenClaw build.
#
#   tools/openclaw-patch-check/verify-worked.sh <pristine package root> <scratch dir>
#
# <pristine package root> is the package/ directory laid out by
#   patch_anchor_report.py fetch --version <v> --workdir <dir>
# <scratch dir> must not exist or be empty; a copy of the package is made there,
# patched, tested, and removed again (KEEP=1 keeps it).
#
# Steps, each of which must pass:
#   1. check mode on the copy (content manifest over the whole package copy
#      proves nothing changed, regardless of timestamps);
#   2. apply mode on the copy;
#   3. apply mode again: every module reports "already applied" and a second
#      content manifest over the whole package copy proves nothing changed;
#   4. node --check on every module the patches changed (from the content
#      manifest difference between the pristine package and the patched copy);
#   5. the undeclared-identifier guard, pristine tree against patched tree;
#   6. tests against the patched copy inside a sandbox (fails closed if Linux
#      `unshare --user --net --pid --fork --kill-child` or Node `--permission`
#      is unavailable; see README "Execution boundary" for remaining limits):
#        - the two unchanged channel-plugin tests run under
#          `env -i unshare --user --net --pid --fork --kill-child node --permission`
#          with read-only filesystem access scoped strictly to the patched dist
#          and the test directory (isolated PID namespace, no writes, no
#          network, no env secrets, cwd='/');
#        - the two worked behavior tests run with a stripped environment;
#          browser-screenshot-timeout reads its constant statically via acorn
#          and executes extracted function code only inside sandbox-eval.mjs
#          (isolated user/net/PID namespaces, zero fs flags, no network, empty
#          env, cwd='/', timeout);
#   7. a final content manifest proves no test modified the package copy.
#
# Needs node 24 (with --permission), Linux
# `unshare --user --net --pid --fork --kill-child`, python3, and acorn from
# `npm ci --prefix tools/isolation` (or ACORN_FROM).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
repo="$(cd "$here/../.." && pwd -P)"
pristine="${1:?pristine package root}"
scratch="${2:?scratch dir}"
patches="$repo/services/gateway-image/patches"
worked="${WORKED_DIR:-$here/worked}"
if [ -n "${WORKED_NAMES:-}" ]; then
  read -r -a names <<< "$WORKED_NAMES"
else
  names=(xai-usage-failover browser-screenshot-timeout mattermost-team-channels msteams-channel-reference)
fi

[ -d "$pristine/dist" ] || { echo "no dist under $pristine" >&2; exit 2; }
pristine="$(cd "$pristine" && pwd -P)"
node_bin="$(command -v node || true)"
[ -n "$node_bin" ] && [ -x "$node_bin" ] || { echo "[verify] node not found" >&2; exit 2; }
if [ -n "${SANDBOX_UNSHARE:-}" ]; then
  unshare_bin="$(command -v "$SANDBOX_UNSHARE" || printf '%s' "$SANDBOX_UNSHARE")"
else
  unshare_bin="$(command -v unshare || true)"
fi
if [ -z "$unshare_bin" ] || [ ! -x "$unshare_bin" ]; then
  echo "[verify] sandbox unavailable: unshare not found (required to run untrusted dist tests)" >&2
  exit 2
fi
if ! (cd / && env -i "$unshare_bin" --user --net --pid --fork --kill-child "$node_bin" --permission -e 'process.exit(0)') >/dev/null 2>&1; then
  echo "[verify] sandbox unavailable: Linux unshare --user --net --pid --fork --kill-child with Node --permission is required" >&2
  exit 2
fi
if [ -e "$scratch" ] && [ -n "$(ls -A "$scratch")" ]; then
  echo "scratch dir $scratch is not empty" >&2; exit 2
fi
mkdir -p "$scratch"
scratch="$(cd "$scratch" && pwd -P)"
cleanup() { [ "${KEEP:-0}" = 1 ] || rm -rf "$scratch"; }
trap cleanup EXIT

manifest_tool="$here/tree_manifest.py"
pristine_manifest="$scratch/pristine.manifest.json"
before_check_manifest="$scratch/before-check.manifest.json"
after_check_manifest="$scratch/after-check.manifest.json"
after_apply1_manifest="$scratch/after-apply1.manifest.json"
after_apply2_manifest="$scratch/after-apply2.manifest.json"
after_tests_manifest="$scratch/after-tests.manifest.json"
changed_modules_file="$scratch/changed-modules.nul"
diff_out=""

version="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1]+"/package.json","utf8")).version)' "$pristine")"
echo "[verify] openclaw $version"
python3 "$manifest_tool" snapshot "$pristine" "$pristine_manifest"
cp -a "$pristine" "$scratch/applied"
dist="$scratch/applied/dist"
python3 "$manifest_tool" snapshot "$scratch/applied" "$before_check_manifest"

mode_index=0
for mode in check apply apply; do
  mode_index=$((mode_index + 1))
  for name in "${names[@]}"; do
    echo "[verify] $mode $name"
    node "$worked/$name/patch.mjs" --dist "$dist" --root "$scratch/applied" --mode "$mode"
  done
  if [ "$mode" = check ]; then
    python3 "$manifest_tool" snapshot "$scratch/applied" "$after_check_manifest"
    diff_rc=0
    diff_out="$(python3 "$manifest_tool" diff "$before_check_manifest" "$after_check_manifest")" || diff_rc=$?
    if [ "$diff_rc" -ne 0 ]; then
      echo "[verify] check mode modified package copy:" >&2
      [ -n "$diff_out" ] && printf '%s\n' "$diff_out" >&2
      exit 1
    fi
    echo "[verify] check mode wrote nothing"
  elif [ "$mode_index" -eq 2 ]; then
    python3 "$manifest_tool" snapshot "$scratch/applied" "$after_apply1_manifest"
  else
    python3 "$manifest_tool" snapshot "$scratch/applied" "$after_apply2_manifest"
    diff_rc=0
    diff_out="$(python3 "$manifest_tool" diff "$after_apply1_manifest" "$after_apply2_manifest")" || diff_rc=$?
    if [ "$diff_rc" -ne 0 ]; then
      echo "[verify] second apply modified package copy:" >&2
      [ -n "$diff_out" ] && printf '%s\n' "$diff_out" >&2
      exit 1
    fi
  fi
done

python3 "$manifest_tool" changed-modules --null "$pristine_manifest" "$after_apply2_manifest" > "$changed_modules_file"
count=0
while IFS= read -r -d '' rel; do
  node --check "$scratch/applied/$rel"
  echo "[verify] node --check ok: ${rel#dist/}"
  count=$((count + 1))
done < "$changed_modules_file"
[ "$count" -eq 7 ] || { echo "[verify] expected 7 changed modules, found $count" >&2; exit 1; }

node "$patches/check-undeclared.mjs" "$pristine/dist" "$dist"

run_sandboxed_plugin_test() {
  local test_dir="$1"
  local test_file="$2"
  (
    cd / && env -i OPENCLAW_DIST="$dist" \
      "$unshare_bin" --user --net --pid --fork --kill-child "$node_bin" --permission \
      --allow-fs-read="$dist" \
      --allow-fs-read="$test_dir" \
      "$test_file"
  )
}

run_worked_behavior_test() {
  local test_file="$1"
  local env_args=(
    "PATH=/usr/bin:/bin"
    "OPENCLAW_DIST=$dist"
    "OPENCLAW_DIST_PRISTINE=$pristine/dist"
    "SANDBOX_UNSHARE=$unshare_bin"
  )
  [ -n "${ACORN_FROM:-}" ] && env_args+=("ACORN_FROM=$ACORN_FROM")
  env -i "${env_args[@]}" "$node_bin" --test "$test_file"
}

run_sandboxed_plugin_test "$patches/mattermost-team-channels" "$patches/mattermost-team-channels/team-channels.test.mjs"
run_sandboxed_plugin_test "$patches/msteams-channel-reference" "$patches/msteams-channel-reference/channel-reference.test.mjs"
run_worked_behavior_test "$worked/xai-usage-failover/behavior.test.mjs"
run_worked_behavior_test "$worked/browser-screenshot-timeout/behavior.test.mjs"

python3 "$manifest_tool" snapshot "$scratch/applied" "$after_tests_manifest"
diff_rc=0
diff_out="$(python3 "$manifest_tool" diff "$after_apply2_manifest" "$after_tests_manifest")" || diff_rc=$?
if [ "$diff_rc" -ne 0 ]; then
  echo "[verify] test suite modified package copy:" >&2
  [ -n "$diff_out" ] && printf '%s\n' "$diff_out" >&2
  exit 1
fi
echo "[verify] openclaw $version: all steps passed"
