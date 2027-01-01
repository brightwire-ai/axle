#!/usr/bin/env bash
# Run the repository lint suite. `make lint` is the entry point.
# Usage: ci/lint.sh [all|layering|packs|docs|python|yaml|shell|node|actions|terraform|--fix]
# Pass one check name to run only that check: doc-lint, hub-admin, pack-guard,
# ruff-check, ruff-format, biome, shellcheck, actionlint, tflint, or yamllint.
# Exit 0 only when every check that ran is clean. The CI lint job fails
# when this script exits non-zero.
set -u

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT" || exit 1

export PATH="$ROOT/.tools/bin:$PATH"
export PYTHONPATH="$ROOT/.tools/py${PYTHONPATH:+:$PYTHONPATH}"
export NO_COLOR=1

OUT="$ROOT/.tools/lint"
mkdir -p "$OUT"

run() {
  local name=$1
  shift
  local log="$OUT/$name.out"
  local err="$OUT/$name.err"
  local rc
  "$@" >"$log" 2>"$err"
  rc=$?
  printf '%s\t%s\n' "$name" "$rc" >>"$OUT/status.tsv"
  if [[ -s $err ]]; then
    printf -- '----- %s stderr -----\n' "$name"
    cat "$err"
  fi
}

lint_layering() {
  local pattern
  pattern=$(python3 -c '
import pathlib, sys
sys.path.insert(0, "ci")
from lint_report import layering_pattern
print(layering_pattern(pathlib.Path(".github/workflows/ci.yml").read_text()), end="")
') || return 2
  local hits
  # Same exclusions as the layering job in .github/workflows/ci.yml.
  hits=$(git grep -nE "$pattern" -- ':!docs/**' ':!.github/workflows/ci.yml' ':!packs/tools/lint-skill.sh' || true)
  if [[ -n $hits ]]; then
    printf '%s\n' "$hits"
    return 1
  fi
  printf 'layering ok\n'
  # Real names from SCRUB_DENYLIST when it is set; a note (not a finding) when it is not.
  bash ci/private_denylist.sh
}

lint_doc() {
  local rc=0
  python3 ci/doc_lint.py || rc=1
  python3 ci/maintainer_policy_lint.py || rc=1
  python3 -m unittest discover -s ci -p 'test_maintainer_policy.py' || rc=1
  return "$rc"
}

lint_hub() {
  local rc=0
  python3 ci/hub_admin_kit_lint.py || rc=1
  return "$rc"
}

lint_yaml() {
  (
    cd fleet-template || exit 1
    python3 -m yamllint -c .yamllint.yaml -f parsable .
  )
}

lint_shell() {
  local files=()
  local f
  while IFS= read -r -d '' f; do
    files+=("$f")
  done < <(git ls-files -z '*.sh')
  printf '%s\n' "${#files[@]}" >"$OUT/shell.scanned"
  if ((${#files[@]} == 0)); then
    printf 'no tracked shell scripts\n'
    return 0
  fi
  shellcheck -x -P SCRIPTDIR -f json "${files[@]}"
}

lint_ruff_check() {
  ruff check --cache-dir "$OUT/ruff-cache" --output-format json .
}

lint_ruff_format() {
  ruff format --check --cache-dir "$OUT/ruff-cache" --output-format concise .
}

lint_biome() {
  biome check --reporter=json --max-diagnostics=none .
}

lint_actions() {
  actionlint -format '{{json .}}'
}

lint_terraform() {
  tflint --recursive --config "$ROOT/terraform/.tflint.hcl" --chdir "$ROOT/terraform" \
    --format json --minimum-failure-severity=warning
}

lint_packs() {
  local rc=0
  local m d
  python3 ci/pack_public_guard.py || rc=1
  python3 -m unittest discover -s ci -p 'test_pack_public_guard.py' || rc=1
  python3 -m unittest discover -s ci -p 'test_private_denylist.py' || rc=1
  python3 -m unittest discover -s ci -p 'test_spoke_base_github_tools.py' || rc=1
  if [[ -d packs ]]; then
    python3 -m unittest discover -s packs/tools -p 'test_public_scrub.py' || rc=1
    for m in packs/spoke-base/pack.yaml packs/hub/pack.yaml packs/hub-customer/pack.yaml packs/departments/*/pack.yaml; do
      [[ -f $m ]] || continue
      d=$(dirname "$m")
      python3 packs/tools/validate-pack.py "$d" >/dev/null || rc=1
      bash packs/tools/lint-skill.sh --pack "$d" >/dev/null || rc=1
      bash packs/tools/build-pack.sh --check "$d" >/dev/null || { echo "pack manifest check failed: $d" >&2; rc=1; }
      EVAL_MODE=static bash packs/tools/eval-skill.sh --pack "$d" >/dev/null || { echo "pack evaluation failed: $d" >&2; rc=1; }
    done
    python3 -m unittest discover -s packs/tools -p 'test_validate_pack.py' || rc=1
  fi
  return "$rc"
}

run_layering() { run layering lint_layering; }
run_packs() { run pack-guard lint_packs; }
run_docs() {
  run doc-lint lint_doc
  run hub-admin lint_hub
}
run_yaml() { run yamllint lint_yaml; }
run_shell() { run shellcheck lint_shell; }
run_python() {
  run ruff-check lint_ruff_check
  run ruff-format lint_ruff_format
}
run_node() { run biome lint_biome; }
run_actions() { run actionlint lint_actions; }
run_terraform() { run tflint lint_terraform; }

run_all() {
  run_layering
  run_packs
  run_docs
  run_yaml
  run_shell
  run_python
  run_node
  run_actions
  run_terraform
}

fix_all() {
  local ruff_rc=0 format_rc=0 biome_rc=0
  mkdir -p "$OUT/ruff-cache"
  ruff check --fix --cache-dir "$OUT/ruff-cache" . || ruff_rc=$?
  ruff format --cache-dir "$OUT/ruff-cache" . || format_rc=$?
  biome check --write . || biome_rc=$?
  printf 'lint-fix: ruff check --fix exited %s, ruff format exited %s, biome check --write exited %s\n' \
    "$ruff_rc" "$format_rc" "$biome_rc"
  printf 'Shellcheck, actionlint, tflint, yamllint, and the doc linters do not autofix.\n'
  printf 'Run make lint to see what remains.\n'
  if ((ruff_rc > 1 || format_rc > 1 || biome_rc > 1)); then
    return 1
  fi
}

report() {
  python3 ci/lint_report.py "$OUT" "$ROOT"
}

cmd=${1:-all}
: >"$OUT/status.tsv"

case $cmd in
  all) run_all ;;
  layering) run_layering ;;
  packs | pack-guard) run_packs ;;
  docs) run_docs ;;
  python) run_python ;;
  yaml) run_yaml ;;
  shell) run_shell ;;
  node) run_node ;;
  actions) run_actions ;;
  terraform) run_terraform ;;
  doc-lint) run doc-lint lint_doc ;;
  hub-admin) run hub-admin lint_hub ;;
  yamllint) run yamllint lint_yaml ;;
  shellcheck) run shellcheck lint_shell ;;
  ruff-check) run ruff-check lint_ruff_check ;;
  ruff-format) run ruff-format lint_ruff_format ;;
  biome) run biome lint_biome ;;
  actionlint) run actionlint lint_actions ;;
  tflint) run tflint lint_terraform ;;
  --fix | fix) fix_all; exit $? ;;
  *)
    echo "unknown lint target: $cmd" >&2
    exit 2
    ;;
esac

report
