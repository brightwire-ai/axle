#!/bin/sh
# Static checks for specialist-verification/SKILL.md.
set -eu
dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
md="$dir/SKILL.md"
fail=0
need() {
  if ! grep -q -F -e "$1" -- "$md"; then
    echo "missing: $1" >&2
    fail=1
  fi
}
need 'name: specialist-verification'
need 'owner: hub-admin'
need 'verification: skills/specialist-verification/check.sh'
need '## 1. Preconditions'
need 'claimedDomains'
need 'delegate_to_specialist'
need 'specialistEnforcement'
# Literal markdown backticks are intentional (do not expand).
# shellcheck disable=SC2016
need '## 2. Single turn to `main`'
need '- specialist:'
need '- objective:'
need '- context:'
need '- expected_output:'
need '## 3. Evidence-only pass rules'
need 'audit: "specialist-router"'
need 'Zero tool calls is a FAIL'
need 'persona_server_denied'
need 'deny:persona-server'
need '## 4. Per-template step lists'
# shellcheck disable=SC2016
need '### `outlook`'
# shellcheck disable=SC2016
need '### `gmail`'
# shellcheck disable=SC2016
need '### `website`'
# shellcheck disable=SC2016
need '### `accounting`'
# shellcheck disable=SC2016
need '### `sales`'
need '## 5. Verification card record format'
need '## SPECIALIST VERIFICATION'
need '## 6. When a step cannot run'
need 'Current runtime limitation.'
need 'dispatchMode: sessions_send'
if [ "$fail" -ne 0 ]; then
  echo "specialist-verification check failed" >&2
  exit 1
fi
echo "specialist-verification check ok"
