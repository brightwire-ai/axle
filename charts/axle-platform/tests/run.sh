#!/usr/bin/env bash
# Run every chart test. Exit non-zero on the first failure; SKIPs do not fail.
set -uo pipefail
cd "$(dirname "$0")" || exit
rc=0
for t in test_*.sh; do
  echo "== $t"; bash "$t" || rc=1
done
exit $rc
