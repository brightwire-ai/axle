#!/usr/bin/env bash
# Azure terraform tests. The env test runs from a temporary copy of azure/envs/_template with every
# *.tfvars / *.auto.tfvars file left behind, so a customer's gitignored terraform.tfvars cannot change
# what the test proves. Module tests run in place; they have no customer tfvars.
#
#   bash tests/test-azure.sh            # from terraform/: isolation check, then terraform test
#   bash tests/test-azure.sh --self-test
set -euo pipefail
cd "$(dirname "$0")/.."
TERRAFORM="${TERRAFORM:-terraform}"

copy_env() { # source-root dest
  mkdir -p "$2/azure/envs"
  ln -s "$1/azure/modules" "$2/azure/modules"
  mkdir -p "$2/azure/envs/_template"
  tar -C "$1/azure/envs/_template" \
    --exclude='*.tfvars' --exclude='*.tfvars.json' \
    --exclude='*.auto.tfvars' --exclude='*.auto.tfvars.json' \
    --exclude='.terraform' \
    -cf - . | tar -C "$2/azure/envs/_template" -xf -
}

self_test() {
  local fix work stub log
  fix=$(mktemp -d)
  work=$(mktemp -d)
  stub=$(mktemp)
  log="$work/terraform.log"
  mkdir -p "$fix/azure/envs/_template" "$fix/azure/modules/placeholder"
  echo '# fixture' > "$fix/azure/envs/_template/main.tf"
  echo 'customer = "do-not-load"' > "$fix/azure/envs/_template/terraform.tfvars"
  echo '{}' > "$fix/azure/envs/_template/extra.auto.tfvars.json"
  cat > "$stub" <<'EOF'
#!/bin/sh
printf '%s\n' "$PWD" >> "$STUB_LOG"
find "$PWD" \( -name '*.tfvars' -o -name '*.tfvars.json' -o -name '*.auto.tfvars' -o -name '*.auto.tfvars.json' \) >> "$STUB_LOG"
exit 0
EOF
  chmod +x "$stub"
  copy_env "$fix" "$work/copy"
  if find "$work/copy/azure/envs/_template" \( -name '*.tfvars' -o -name '*.tfvars.json' -o -name '*.auto.tfvars' -o -name '*.auto.tfvars.json' \) | grep -q .; then
    echo "self-test: a tfvars file was copied" >&2
    exit 1
  fi
  [ -f "$fix/azure/envs/_template/terraform.tfvars" ] || { echo "self-test: the original tfvars was removed" >&2; exit 1; }
  (cd "$work/copy/azure/envs/_template" && STUB_LOG="$log" "$stub" init -backend=false && STUB_LOG="$log" "$stub" test)
  if grep -q 'do-not-load\|extra.auto.tfvars' "$log"; then
    echo "self-test: terraform ran where a tfvars file was visible" >&2
    exit 1
  fi
  grep -q "$work/copy/azure/envs/_template" "$log" || { echo "self-test: terraform did not run in the copy" >&2; exit 1; }
  rm -rf "$fix" "$work" "$stub"
  echo "ok - terraform test copy omits customer tfvars"
}

if [ "${1:-}" = "--self-test" ]; then
  self_test
  exit 0
fi

self_test
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
copy_env "$PWD" "$work"
(cd "$work/azure/envs/_template" && "$TERRAFORM" init -backend=false -input=false >/dev/null && "$TERRAFORM" test)
(cd azure/modules/observability && "$TERRAFORM" init -backend=false -input=false >/dev/null && "$TERRAFORM" test)
(cd azure/modules/foundry && "$TERRAFORM" init -backend=false -input=false >/dev/null && "$TERRAFORM" test)
(cd azure/modules/aks && "$TERRAFORM" init -backend=false -input=false >/dev/null && "$TERRAFORM" test)
(cd azure/modules/identities && "$TERRAFORM" init -backend=false -input=false >/dev/null && "$TERRAFORM" test)
