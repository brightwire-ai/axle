#!/usr/bin/env bash
# tflint --init must see GITHUB_TOKEN when the caller set it, must not print
# that value, and must still run when the variable is unset. The five-attempt
# retry and the SIGPIPE-safe version probe stay as they are.
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
TOKEN_VALUE=lint-tools-test-token

fail() {
  echo "test_lint_tools_token: $*" >&2
  exit 1
}

assert_sigpipe_safe_version_probe() {
  local script=$1
  # Patterns are literal text from lint-tools.sh, not shell expansions.
  # shellcheck disable=SC2016
  grep -F -q 'out=$("$BIN/tflint" --version 2>&1 || true)' "$script" \
    || fail "tflint version probe is not captured before grep"
  # shellcheck disable=SC2016
  grep -F -q 'grep -F -q "$TFLINT_VERSION" <<<"$out"' "$script" \
    || fail "tflint version probe greps a here-string"
  # shellcheck disable=SC2016
  grep -F -q 'grep -F -q "$TFLINT_RULESET_TERRAFORM_VERSION" <<<"$out"' "$script" \
    || fail "ruleset version probe greps a here-string"
  if grep -E -q 'tflint --version.*\|' "$script"; then
    fail "tflint --version is piped into another command"
  fi
}

assert_makefile_keeps_the_environment() {
  local recipe
  recipe=$(awk '
    /^lint-tools:$/ { found = 1; next }
    found && /^[^ \t]/ { exit }
    found { print }
  ' "$REPO_ROOT/Makefile")
  grep -F -q 'bash ci/lint-tools.sh' <<<"$recipe" \
    || fail "lint-tools recipe does not run ci/lint-tools.sh"
  if grep -E -q 'env -(i|u GITHUB_TOKEN)' <<<"$recipe"; then
    fail "lint-tools recipe strips GITHUB_TOKEN"
  fi
}

# A step whose run line installs tflint plugins must pass github.token through
# as GITHUB_TOKEN. Other steps stay without that variable.
assert_workflow_steps() {
  local file=$1
  local step="" started=0 line
  flush_step() {
    [[ -n $step ]] || return 0
    if grep -E -q '(make lint-tools|tflint --init)' <<<"$step"; then
      # shellcheck disable=SC2016
      grep -F -q 'GITHUB_TOKEN: ${{ github.token }}' <<<"$step" \
        || fail "tflint init step in $file has no GITHUB_TOKEN"
      grep -F -q 'env:' <<<"$step" \
        || fail "tflint init step in $file has no env block"
    fi
  }
  while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line == "      - "* ]]; then
      if [[ $started -eq 1 ]]; then
        flush_step
      fi
      started=1
      step=$line
    elif [[ $started -eq 1 ]]; then
      if [[ $line =~ ^[[:space:]]{0,5}[^[:space:]] ]]; then
        flush_step
        started=0
        step=""
      else
        step+=$'\n'"$line"
      fi
    fi
  done <"$file"
  if [[ $started -eq 1 ]]; then
    flush_step
  fi
}

assert_ci_permissions_stay_read() {
  local perms
  perms=$(awk '
    /^permissions:$/ { found = 1; next }
    found && /^[^ ]/ { exit }
    found { print }
  ' "$REPO_ROOT/.github/workflows/ci.yml")
  [[ $perms == $'  contents: read\n  pull-requests: read' ]] \
    || fail "ci.yml permissions changed"
}

write_stub() {
  local bin=$1
  mkdir -p "$bin"
  cat >"$bin/tflint" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
record=${TFLINT_RECORD:?}
if [[ -n ${GITHUB_TOKEN+x} ]]; then
  token_field=$GITHUB_TOKEN
else
  token_field=UNSET
fi
printf 'call\t%s\t%s\n' "$token_field" "$*" >>"$record"
if [[ ${1:-} != --init ]]; then
  echo "stub: expected --init" >&2
  exit 2
fi
calls=$(wc -l <"$record")
calls=${calls//[[:space:]]/}
if [[ $calls -le ${TFLINT_FAIL_UNTIL:-0} ]]; then
  echo "stub: init failed" >&2
  exit 1
fi
exit 0
EOF
  chmod 755 "$bin/tflint"
}

# Source the installer and call init_tflint. stdout+stderr land in $1.
# The record file of stub calls is $2. Fail-until is $3. Token mode is $4:
# "set" assigns TOKEN_VALUE without exporting it, so the child sees the value
# only when init_tflint passes GITHUB_TOKEN through. "unset" removes it.
run_init() {
  local out_file=$1 record=$2 fail_until=$3 mode=$4
  local bin cfg
  bin=$(mktemp -d)
  cfg=$(mktemp)
  write_stub "$bin"
  (
    unset GITHUB_TOKEN
    export LINT_TOOLS_SOURCE_ONLY=1
    export LINT_TOOLS_INIT_BACKOFF=0
    export TFLINT_RECORD=$record
    export TFLINT_FAIL_UNTIL=$fail_until
    # shellcheck disable=SC1091
    source "$REPO_ROOT/ci/lint-tools.sh"
    export PATH="$bin:$PATH"
    if [[ $mode == set ]]; then
      # Not exported. Inheritance alone must not satisfy this case.
      GITHUB_TOKEN=$TOKEN_VALUE
    fi
    init_tflint "$cfg"
  ) >"$out_file" 2>&1
}

assert_output_hides_token() {
  local out_file=$1
  if grep -F -q -- "$TOKEN_VALUE" "$out_file"; then
    fail "tflint init output contains the token"
  fi
}

assert_record_token() {
  local record=$1 expected=$2
  local field
  field=$(awk -F '\t' 'NR==1 { print $2 }' "$record")
  [[ $field == "$expected" ]] || fail "tflint did not see the expected token state"
  if grep -F -q -- "$TOKEN_VALUE" <<<"$(awk -F '\t' '{ print $3 }' "$record")"; then
    fail "token was passed on the tflint command line"
  fi
}

assert_sigpipe_safe_version_probe "$REPO_ROOT/ci/lint-tools.sh"
assert_makefile_keeps_the_environment
assert_ci_permissions_stay_read

shopt -s nullglob
workflow_files=("$REPO_ROOT"/.github/workflows/*.yml "$REPO_ROOT"/fleet-template/.github/workflows/*.yml)
shopt -u nullglob
((${#workflow_files[@]} > 0)) || fail "no workflow files"
for workflow in "${workflow_files[@]}"; do
  assert_workflow_steps "$workflow"
done

grep -F -q 'for attempt in 1 2 3 4 5' "$REPO_ROOT/ci/lint-tools.sh" \
  || fail "tflint init no longer retries five times"
grep -F -q 'init_tflint()' "$REPO_ROOT/ci/lint-tools.sh" \
  || fail "init_tflint is not defined"
grep -F -q 'LINT_TOOLS_SOURCE_ONLY' "$REPO_ROOT/ci/lint-tools.sh" \
  || fail "lint-tools.sh cannot be sourced for the init contract"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Token set: one successful init, value reaches tflint, nothing prints it.
run_init "$tmp/with-token.out" "$tmp/with-token.rec" 0 set
assert_output_hides_token "$tmp/with-token.out"
assert_record_token "$tmp/with-token.rec" "$TOKEN_VALUE"
[[ $(wc -l <"$tmp/with-token.rec") -eq 1 ]] || fail "expected one init call with a token"

# No token: init still runs, and the child does not see an empty token.
run_init "$tmp/no-token.out" "$tmp/no-token.rec" 0 unset
assert_output_hides_token "$tmp/no-token.out"
assert_record_token "$tmp/no-token.rec" UNSET
grep -F -q 'tflint --init' "$tmp/no-token.out" || fail "init did not run without a token"

# Two failures, then success. The loop stops on success.
run_init "$tmp/retry.out" "$tmp/retry.rec" 2 unset
[[ $(wc -l <"$tmp/retry.rec") -eq 3 ]] || fail "expected two retries then success"
grep -F -q 'attempt 1' "$tmp/retry.out" || fail "missing retry log"
grep -F -q 'attempt 2' "$tmp/retry.out" || fail "missing second retry log"
if grep -F -q 'attempt 3' "$tmp/retry.out"; then
  fail "logged a retry after success"
fi

# Five failures exhaust the loop.
set +e
run_init "$tmp/give-up.out" "$tmp/give-up.rec" 9 unset
give_up_rc=$?
set -e
[[ $give_up_rc -ne 0 ]] || fail "init succeeded after five failures"
[[ $(wc -l <"$tmp/give-up.rec") -eq 5 ]] || fail "expected five init attempts"
grep -F -q 'tflint --init failed' "$tmp/give-up.out" || fail "missing final failure"
grep -F -q 'attempt 5' "$tmp/give-up.out" || fail "missing fifth attempt log"

echo "test_lint_tools_token: ok"
