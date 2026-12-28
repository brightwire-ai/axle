#!/usr/bin/env bash
# Repro/unit test for tools/hub-agent/provision-spoke-hub-agent.sh (#2206).
# Stubs kubectl and gcloud to verify idempotent Mattermost team creation,
# standard channels (town-square, off-topic, hub), bot memberships, and
# mmctl search handling across exit-1, exit-0 empty, JSON empty/null,
# substring-only matches, and exact JSON matches.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT="$ROOT/provision-spoke-hub-agent.sh"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

cat > "$TMP/kubectl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
# Handle: kubectl -n <ns> get pods ...
if [ "$1" = "-n" ] && [ "$3" = "get" ] && [ "$4" = "pods" ]; then
  echo "pod/mattermost-0123456789-abcde"
  exit 0
fi
# Handle: kubectl -n <ns> exec <pod> -c mattermost -- mmctl --local <args...>
if [ "$1" = "-n" ] && [ "$3" = "exec" ]; then
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done
  shift # --
  shift # mmctl
  shift # --local
  echo "mmctl $*" >> "${MOCK_LOG}"
  case "$1 $2" in
    "bot list")
      exit 1
      ;;
    "user search")
      exit 1
      ;;
    "config get")
      echo '"example.com"'
      exit 0
      ;;
    "team search")
      team_arg="$3"
      case "${MOCK_SEARCH_MODE:-exit1}" in
        exit1)
          exit 1
          ;;
        exit0-empty)
          exit 0
          ;;
        exit0-json-empty)
          echo "[]"
          exit 0
          ;;
        exit0-json-null)
          echo "null"
          exit 0
          ;;
        exit0-substring)
          printf '[{"id":"teamother0000000000000000","name":"%s-other"}]\n' "$team_arg"
          exit 0
          ;;
        exit0-exact)
          printf 'warning: local mode [check]\n[\n  {\n    "id": "teamexact0000000000000000",\n    "name": "%s"\n  }\n]\n' "$team_arg"
          exit 0
          ;;
        *)
          echo "unknown MOCK_SEARCH_MODE: ${MOCK_SEARCH_MODE}" >&2
          exit 2
          ;;
      esac
      ;;
    "channel search")
      ch_arg=""
      shift 2
      while [ $# -gt 0 ]; do
        case "$1" in
          --team) shift 2 ;;
          --json) shift ;;
          *) ch_arg="$1"; shift ;;
        esac
      done
      case "${MOCK_SEARCH_MODE:-exit1}" in
        exit1)
          exit 1
          ;;
        exit0-empty)
          exit 0
          ;;
        exit0-json-empty)
          echo "[]"
          exit 0
          ;;
        exit0-json-null)
          echo "null"
          exit 0
          ;;
        exit0-substring)
          printf '[{"id":"chanother0000000000000000","name":"%s-extra"}]\n' "$ch_arg"
          exit 0
          ;;
        exit0-exact)
          printf '[\n  {\n    "id": "chanexact0000000000000000",\n    "name": "%s"\n  }\n]\n' "$ch_arg"
          exit 0
          ;;
        *)
          echo "unknown MOCK_SEARCH_MODE: ${MOCK_SEARCH_MODE}" >&2
          exit 2
          ;;
      esac
      ;;
    "token generate")
      echo '[{"token":"stub-bot-token"}]'
      exit 0
      ;;
    *)
      exit 0
      ;;
  esac
fi
echo "unexpected kubectl: $*" >&2
exit 1
EOF
chmod +x "$TMP/kubectl"

cat > "$TMP/gcloud" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "gcloud $*" >> "${MOCK_LOG}"
case "$1 $2 ${3:-}" in
  "secrets describe "*)
    exit 1
    ;;
  "secrets versions add")
    cat >/dev/null
    exit 0
    ;;
  "secrets versions list")
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
EOF
chmod +x "$TMP/gcloud"

export PATH="$TMP:$PATH"

assert_creates_and_adds_members() {
  local mode="$1"
  local log="$TMP/calls-$mode.log"
  : > "$log"
  MOCK_LOG="$log" MOCK_SEARCH_MODE="$mode" \
    bash "$SCRIPT" --slug tenant-a --team tenant-a --team-display "Tenant A" --personas "axle-agent,main" >/dev/null

  grep -q "^mmctl team search tenant-a --json$" "$log" || {
    echo "FAIL [$mode]: expected team search with --json; log was:" >&2
    cat "$log" >&2
    exit 1
  }
  grep -q "^mmctl team create --name tenant-a --display-name Tenant A$" "$log" || {
    echo "FAIL [$mode]: expected team create for tenant-a; log was:" >&2
    cat "$log" >&2
    exit 1
  }
  for ch in town-square off-topic hub; do
    grep -q "^mmctl channel search --team tenant-a $ch --json$" "$log" || {
      echo "FAIL [$mode]: expected channel search --json for $ch; log was:" >&2
      cat "$log" >&2
      exit 1
    }
    grep -q "^mmctl channel create --team tenant-a --name $ch " "$log" || {
      echo "FAIL [$mode]: expected channel create for $ch; log was:" >&2
      cat "$log" >&2
      exit 1
    }
  done
  for bot in hub-agent axle-agent main; do
    grep -q "^mmctl team users add tenant-a .*$bot" "$log" || {
      echo "FAIL [$mode]: expected team users add for $bot; log was:" >&2
      cat "$log" >&2
      exit 1
    }
    for ch in town-square off-topic hub; do
      grep -q "^mmctl channel users add tenant-a:$ch .*$bot" "$log" || {
        echo "FAIL [$mode]: expected channel users add for $bot in $ch; log was:" >&2
        cat "$log" >&2
        exit 1
      }
    done
  done
}

# Every no-match shape must trigger creation of the team and all standard channels.
for mode in exit1 exit0-empty exit0-json-empty exit0-json-null exit0-substring; do
  assert_creates_and_adds_members "$mode"
done

# Existing exact matches (including warning prefix + pretty-printed JSON) must skip creation
# while still reconciling memberships.
existing_log="$TMP/calls-exit0-exact.log"
: > "$existing_log"
MOCK_LOG="$existing_log" MOCK_SEARCH_MODE="exit0-exact" \
  bash "$SCRIPT" --slug tenant-a --team tenant-a --team-display "Tenant A" --personas "axle-agent,main" >/dev/null

if grep -q "^mmctl team create " "$existing_log"; then
  echo "FAIL [exit0-exact]: unexpected team create; log was:" >&2
  cat "$existing_log" >&2
  exit 1
fi
if grep -q "^mmctl channel create " "$existing_log"; then
  echo "FAIL [exit0-exact]: unexpected channel create; log was:" >&2
  cat "$existing_log" >&2
  exit 1
fi
for bot in hub-agent axle-agent main; do
  grep -q "^mmctl team users add tenant-a .*$bot" "$existing_log" || {
    echo "FAIL [exit0-exact]: expected team users add for $bot; log was:" >&2
    cat "$existing_log" >&2
    exit 1
  }
  for ch in town-square off-topic hub; do
    grep -q "^mmctl channel users add tenant-a:$ch .*$bot" "$existing_log" || {
      echo "FAIL [exit0-exact]: expected channel users add for $bot in $ch; log was:" >&2
      cat "$existing_log" >&2
      exit 1
    }
  done
done

# Dry-run with exit-0 empty search output must print planned creates without running them.
dry_log="$TMP/calls-dry-run.log"
dry_err="$TMP/dry-run.err"
: > "$dry_log"
MOCK_LOG="$dry_log" MOCK_SEARCH_MODE="exit0-empty" \
  bash "$SCRIPT" --slug tenant-a --team tenant-a --team-display "Tenant A" --personas "axle-agent,main" --dry-run >/dev/null 2>"$dry_err"

if grep -q "^mmctl team create " "$dry_log" || grep -q "^mmctl channel create " "$dry_log"; then
  echo "FAIL [dry-run]: mutated during --dry-run; log was:" >&2
  cat "$dry_log" >&2
  exit 1
fi
grep -q "^\[dry-run\] mm team create --name tenant-a --display-name Tenant A$" "$dry_err" || {
  echo "FAIL [dry-run]: expected dry-run team create line; stderr was:" >&2
  cat "$dry_err" >&2
  exit 1
}
for ch in town-square off-topic hub; do
  grep -q "^\[dry-run\] mm channel create --team tenant-a --name $ch " "$dry_err" || {
    echo "FAIL [dry-run]: expected dry-run channel create for $ch; stderr was:" >&2
    cat "$dry_err" >&2
    exit 1
  }
done

echo "PASS: test_provision_spoke_hub_agent.sh"
