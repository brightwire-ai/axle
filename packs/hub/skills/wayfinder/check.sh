#!/bin/sh
# Static checks. Banned tokens are assembled so this file does not contain them.
set -eu
fail=0
scan() {
  if grep -RInE --include='*.md' --include='*.yaml' --include='*.yml' -e "$1" .; then
    fail=1
  fi
}
scan "$(printf '%s%s' 'GitHub ' issue)"
scan "$(printf '%s%s' 'github ' issue)"
scan "$(printf '%b %s' '\147\150' issue)"
scan "$(printf '%b' '\114\151\156\145\141\162')"
scan "$(printf '%b' '\156\160\170')"
scan "$(printf '%b' '\143\165\162\154')"
scan "$(printf '%b' '\167\147\145\164')"
scan "$(printf '%s%s' setup-matt '-pocock')"
scan "$(printf '%b' '\134\142\147\150\134\142')"
need() {
  if ! grep -q -F "$1" SKILL.md; then
    echo "missing: $1" >&2
    fail=1
  fi
}
need 'planka_create_card'
need 'planka_move_card'
need 'planka_create_comment'
need 'depends_on'
need 'Blocked by:'
need 'owner: engineering'
if [ "$fail" -ne 0 ]; then
  echo "wayfinder check failed" >&2
  exit 1
fi
echo "wayfinder check ok"
