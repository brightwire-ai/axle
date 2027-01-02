#!/usr/bin/env bash
# Local harness for drill helpers: module-only rollback, curl header files, and
# unpredictable PR-number paths. Does not talk to a cluster or a fleet remote.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }

tmp=$(mktemp -d)
export SLUG=example
export MODULE=alpha
export FLEET_DIR="$tmp/fleet"
mkdir -p "$FLEET_DIR/spokes/$SLUG"
# shellcheck source=lib.sh
source "$HERE/lib.sh"
cleanup() { drill_cleanup; rm -rf "$tmp"; }
trap cleanup EXIT

# --- curl must not take an API key on argv ---
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
grep -n -- '-H "x-api-key: $KEY"' "$HERE/module-upgrade-rollback.sh" "$HERE/module-disable-retain.sh" "$HERE/lib.sh" \
  && fail "drill scripts still pass an API key to curl on argv" || true
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
grep -n -- '-H "${CHECK_HEADER' "$HERE/module-disable-retain.sh" \
  && fail "disable drill still passes CHECK_HEADER to curl on argv" || true
grep -n '/tmp/drill-pr-' "$HERE/module-upgrade-rollback.sh" "$HERE/module-disable-retain.sh" "$HERE/lib.sh" \
  && fail "predictable /tmp/drill-pr-\$MODULE path is still used" || true

# Header helper writes a 0600 file and curl reads it with -H @file or --config.
[ -n "${DRILL_HEADER_FILE:-}" ] || fail "lib.sh did not create DRILL_HEADER_FILE"
[ -f "$DRILL_HEADER_FILE" ] || fail "DRILL_HEADER_FILE is missing"
mode=$(stat -c '%a' "$DRILL_HEADER_FILE" 2>/dev/null || stat -f '%OLp' "$DRILL_HEADER_FILE")
[ "$mode" = 600 ] || fail "header file mode is $mode, want 600"
drill_write_header "x-api-key: drill-test-key"
grep -q 'x-api-key: drill-test-key' "$DRILL_HEADER_FILE" || fail "header file missing the key line"

# Fake curl records argv so the test can prove the key is not there.
mkdir -p "$tmp/bin"
cat > "$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" > "${CURL_ARGV_LOG:?}"
# If a header file was passed, record its contents separately.
prev=""
for a in "$@"; do
  if [ "$prev" = "-H" ] && [[ "$a" == @* ]]; then
    cat "${a#@}" > "${CURL_HEADER_LOG:?}"
  fi
  prev=$a
done
printf 'ok\n'
EOF
chmod +x "$tmp/bin/curl"
export CURL_ARGV_LOG="$tmp/curl.argv" CURL_HEADER_LOG="$tmp/curl.header"
PATH="$tmp/bin:$PATH" drill_curl -fsS "https://example.invalid/api"
grep -q 'drill-test-key' "$CURL_ARGV_LOG" && fail "API key appeared on curl argv"
grep -q 'drill-test-key' "$CURL_HEADER_LOG" || fail "API key missing from curl header file"
grep -q -- '-H' "$CURL_ARGV_LOG" || fail "curl was not given a header-file argument"

# PR number file must be an mktemp path, not /tmp/drill-pr-$MODULE
[ -n "${DRILL_PR_FILE:-}" ] || fail "lib.sh did not create DRILL_PR_FILE"
case "$DRILL_PR_FILE" in
  /tmp/drill-pr-*) fail "DRILL_PR_FILE is still the predictable path: $DRILL_PR_FILE" ;;
esac
[ -f "$DRILL_PR_FILE" ] || fail "DRILL_PR_FILE was not created"

# --- rollback restores only the upgraded module ---
git_init() {
  git -C "$FLEET_DIR" init -q
  git -C "$FLEET_DIR" config user.email "drill@example.invalid"
  git -C "$FLEET_DIR" config user.name "drill"
  git -C "$FLEET_DIR" checkout -q -b main
}
write_modules() {
  cat > "$FLEET_DIR/spokes/$SLUG/modules.yaml"
}
commit_modules() {
  git -C "$FLEET_DIR" add "spokes/$SLUG/modules.yaml"
  git -C "$FLEET_DIR" commit -q -m "$1"
}

git_init
write_modules <<'YAML'
modules:
  - name: alpha
    enabled: true
    version: 1.0.0
    values:
      replicas: 1
  - name: beta
    enabled: true
    version: 2.0.0
    values:
      replicas: 1
YAML
commit_modules "baseline"
PRE_ENTRY=$(drill_module_entry "$FLEET_DIR/spokes/$SLUG/modules.yaml" alpha)
PRE_FILE=$(cat "$FLEET_DIR/spokes/$SLUG/modules.yaml")

write_modules <<'YAML'
modules:
  - name: alpha
    enabled: true
    version: 1.1.0                 # drill: N+1 build (plan 7.3 module upgrade)
    values:
      verify:
        forceFail: true          # drill: PostSync verify must fail
      replicas: 1
  - name: beta
    enabled: true
    version: 2.0.0
    values:
      replicas: 1
YAML
commit_modules "upgrade alpha"
POST_ENTRY=$(drill_module_entry "$FLEET_DIR/spokes/$SLUG/modules.yaml" alpha)
UPGRADE_SHA=$(git -C "$FLEET_DIR" rev-parse HEAD)

# Unrelated commit lands after the upgrade.
write_modules <<'YAML'
modules:
  - name: alpha
    enabled: true
    version: 1.1.0                 # drill: N+1 build (plan 7.3 module upgrade)
    values:
      verify:
        forceFail: true          # drill: PostSync verify must fail
      replicas: 1
  - name: beta
    enabled: true
    version: 2.1.0
    values:
      replicas: 2
YAML
commit_modules "unrelated beta bump"
git -C "$FLEET_DIR" update-ref refs/remotes/origin/main HEAD

# Old behaviour restored the whole file from origin/main~1, which would drop the beta bump.
drill_prepare_module_rollback \
  "$FLEET_DIR/spokes/$SLUG/modules.yaml" alpha "$PRE_ENTRY" "$POST_ENTRY" "$UPGRADE_SHA" \
  || fail "rollback helper aborted on an unrelated later commit"

got=$(cat "$FLEET_DIR/spokes/$SLUG/modules.yaml")
echo "$got" | grep -q 'version: 1.0.0' || fail "alpha was not restored to the pre-upgrade version"
echo "$got" | grep -q 'forceFail' && fail "upgrade verify.forceFail is still present"
echo "$got" | grep -q 'version: 2.1.0' || fail "unrelated beta bump was reverted"
echo "$got" | grep -q 'replicas: 2' || fail "unrelated beta replica change was reverted"
echo "$got" | grep -q 'version: 1.1.0' && fail "alpha upgrade pin is still present"

# Conflicting later change to the same module must abort and leave the file alone.
write_modules <<'YAML'
modules:
  - name: alpha
    enabled: true
    version: 1.2.0
    values:
      replicas: 1
  - name: beta
    enabled: true
    version: 2.1.0
    values:
      replicas: 2
YAML
commit_modules "conflict on alpha"
git -C "$FLEET_DIR" update-ref refs/remotes/origin/main HEAD
before=$(cat "$FLEET_DIR/spokes/$SLUG/modules.yaml")
if drill_prepare_module_rollback \
  "$FLEET_DIR/spokes/$SLUG/modules.yaml" alpha "$PRE_ENTRY" "$POST_ENTRY" "$UPGRADE_SHA"; then
  fail "rollback helper succeeded after a conflicting module change"
fi
after=$(cat "$FLEET_DIR/spokes/$SLUG/modules.yaml")
[ "$before" = "$after" ] || fail "conflicting rollback mutated modules.yaml"

# Whole-file restore from origin/main~1 is the bug this helper replaces.
echo "$PRE_FILE" >/dev/null

echo "tests/drills/test.sh: ok"
