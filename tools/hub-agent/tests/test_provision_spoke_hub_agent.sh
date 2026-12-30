#!/usr/bin/env bash
# Repro/unit test for tools/hub-agent/provision-spoke-hub-agent.sh (#2206).
# Stubs kubectl and gcloud to verify idempotent Mattermost team creation,
# standard channels (town-square, off-topic, hub), bot memberships, and
# mmctl search handling across exit-1, exit-0 empty, JSON empty/null,
# substring-only matches, and exact JSON matches.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT="$ROOT/provision-spoke-hub-agent.sh"
export PROJECT="${PROJECT:-example-project}"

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
    "team users")
      member="${5:-}"
      if [ "${MOCK_TEAM_ADD_MODE:-ok}" = "fail" ] && [ "${MOCK_FAIL_MEMBER:-$member}" = "$member" ]; then
        echo "Error: cannot add user to team" >&2
        exit 1
      elif [ "${MOCK_TEAM_ADD_MODE:-ok}" = "already" ]; then
        echo "Error: user is already a member of the team" >&2
        exit 1
      fi
      exit 0
      ;;
    "channel users")
      ch_target="${4:-}"
      member="${5:-}"
      if [ "${MOCK_CHANNEL_ADD_MODE:-ok}" = "fail" ] && [ "${MOCK_FAIL_CHANNEL:-$ch_target}" = "$ch_target" ] && [ "${MOCK_FAIL_MEMBER:-$member}" = "$member" ]; then
        echo "Error: cannot add user to channel" >&2
        exit 1
      elif [ "${MOCK_CHANNEL_ADD_MODE:-ok}" = "already" ]; then
        echo "Error: user is already in the channel" >&2
        exit 1
      fi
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

# Failed team users add must exit non-zero immediately, name the member and team,
# and stop before any later team adds, channel creates/adds, or token storage.
fail_team_log="$TMP/calls-fail-team.log"
fail_team_out="$TMP/fail-team.out"
fail_team_err="$TMP/fail-team.err"
: > "$fail_team_log"
if MOCK_LOG="$fail_team_log" MOCK_SEARCH_MODE="exit0-empty" MOCK_TEAM_ADD_MODE="fail" \
  bash "$SCRIPT" --slug tenant-a --team tenant-a --personas "main,reviewer" >"$fail_team_out" 2>"$fail_team_err"; then
  echo "FAIL [team-add-fail]: expected non-zero exit" >&2
  exit 1
fi
grep -q "ERROR: failed to add hub-agent to team tenant-a" "$fail_team_err" || {
  echo "FAIL [team-add-fail]: missing error on stderr: $(cat "$fail_team_err")" >&2
  exit 1
}
! grep -q "^done\." "$fail_team_out" || {
  echo "FAIL [team-add-fail]: printed done. despite membership failure" >&2
  exit 1
}
! grep -q "^mmctl team users add tenant-a main$" "$fail_team_log" || {
  echo "FAIL [team-add-fail]: attempted later team membership add after failure; log was:" >&2
  cat "$fail_team_log" >&2
  exit 1
}
! grep -q "^mmctl channel " "$fail_team_log" || {
  echo "FAIL [team-add-fail]: mutated/searched channels after team membership failure; log was:" >&2
  cat "$fail_team_log" >&2
  exit 1
}
! grep -q "^mmctl token generate " "$fail_team_log" || {
  echo "FAIL [team-add-fail]: generated token despite membership failure" >&2
  exit 1
}
! grep -q "^gcloud secrets " "$fail_team_log" || {
  echo "FAIL [team-add-fail]: touched Secret Manager despite membership failure" >&2
  exit 1
}

# Failed team users add on a later persona stops before remaining personas and channels.
fail_team2_log="$TMP/calls-fail-team2.log"
fail_team2_out="$TMP/fail-team2.out"
fail_team2_err="$TMP/fail-team2.err"
: > "$fail_team2_log"
if MOCK_LOG="$fail_team2_log" MOCK_SEARCH_MODE="exit0-empty" MOCK_TEAM_ADD_MODE="fail" \
  MOCK_FAIL_MEMBER="main" \
  bash "$SCRIPT" --slug tenant-a --team tenant-a --personas "main,reviewer" >"$fail_team2_out" 2>"$fail_team2_err"; then
  echo "FAIL [team-add-fail-later]: expected non-zero exit" >&2
  exit 1
fi
grep -q "ERROR: failed to add main to team tenant-a" "$fail_team2_err" || {
  echo "FAIL [team-add-fail-later]: missing error on stderr: $(cat "$fail_team2_err")" >&2
  exit 1
}
grep -q "^mmctl team users add tenant-a hub-agent$" "$fail_team2_log" || {
  echo "FAIL [team-add-fail-later]: expected hub-agent add before main failure" >&2
  exit 1
}
! grep -q "^mmctl team users add tenant-a reviewer$" "$fail_team2_log" || {
  echo "FAIL [team-add-fail-later]: attempted reviewer add after main failed; log was:" >&2
  cat "$fail_team2_log" >&2
  exit 1
}
! grep -q "^mmctl channel " "$fail_team2_log" || {
  echo "FAIL [team-add-fail-later]: continued to channels after team membership failure; log was:" >&2
  cat "$fail_team2_log" >&2
  exit 1
}
! grep -q "^gcloud secrets " "$fail_team2_log" || {
  echo "FAIL [team-add-fail-later]: touched Secret Manager despite membership failure" >&2
  exit 1
}

# Failed channel users add on an early standard channel stops immediately before
# remaining members in that channel, later channel creates/adds, and token storage.
fail_early_ch_log="$TMP/calls-fail-early-ch.log"
fail_early_ch_out="$TMP/fail-early-ch.out"
fail_early_ch_err="$TMP/fail-early-ch.err"
: > "$fail_early_ch_log"
if MOCK_LOG="$fail_early_ch_log" MOCK_SEARCH_MODE="exit0-empty" MOCK_CHANNEL_ADD_MODE="fail" \
  MOCK_FAIL_CHANNEL="tenant-a:town-square" MOCK_FAIL_MEMBER="main" \
  bash "$SCRIPT" --slug tenant-a --team tenant-a --personas "main,reviewer" >"$fail_early_ch_out" 2>"$fail_early_ch_err"; then
  echo "FAIL [early-channel-add-fail]: expected non-zero exit" >&2
  exit 1
fi
grep -q "ERROR: failed to add main to channel tenant-a:town-square" "$fail_early_ch_err" || {
  echo "FAIL [early-channel-add-fail]: missing error on stderr: $(cat "$fail_early_ch_err")" >&2
  exit 1
}
! grep -q "^done\." "$fail_early_ch_out" || {
  echo "FAIL [early-channel-add-fail]: printed done. despite membership failure" >&2
  exit 1
}
! grep -q "^mmctl channel users add tenant-a:town-square reviewer$" "$fail_early_ch_log" || {
  echo "FAIL [early-channel-add-fail]: attempted later member in town-square after failure; log was:" >&2
  cat "$fail_early_ch_log" >&2
  exit 1
}
! grep -q "^mmctl channel create --team tenant-a --name off-topic " "$fail_early_ch_log" || {
  echo "FAIL [early-channel-add-fail]: created off-topic after town-square membership failure; log was:" >&2
  cat "$fail_early_ch_log" >&2
  exit 1
}
! grep -q "^mmctl channel create --team tenant-a --name hub " "$fail_early_ch_log" || {
  echo "FAIL [early-channel-add-fail]: created hub after town-square membership failure; log was:" >&2
  cat "$fail_early_ch_log" >&2
  exit 1
}
! grep -q "^mmctl channel users add tenant-a:\(off-topic\|hub\) " "$fail_early_ch_log" || {
  echo "FAIL [early-channel-add-fail]: attempted later channel memberships after failure; log was:" >&2
  cat "$fail_early_ch_log" >&2
  exit 1
}
! grep -q "^mmctl token generate " "$fail_early_ch_log" || {
  echo "FAIL [early-channel-add-fail]: generated token despite membership failure" >&2
  exit 1
}
! grep -q "^gcloud secrets " "$fail_early_ch_log" || {
  echo "FAIL [early-channel-add-fail]: touched Secret Manager despite membership failure" >&2
  exit 1
}

# Failed channel users add must exit non-zero, name the failing bot and channel, and stop before later members and token storage.
fail_ch_log="$TMP/calls-fail-ch.log"
fail_ch_out="$TMP/fail-ch.out"
fail_ch_err="$TMP/fail-ch.err"
: > "$fail_ch_log"
if MOCK_LOG="$fail_ch_log" MOCK_SEARCH_MODE="exit0-exact" MOCK_CHANNEL_ADD_MODE="fail" \
  MOCK_FAIL_CHANNEL="tenant-a:hub" MOCK_FAIL_MEMBER="main" \
  bash "$SCRIPT" --slug tenant-a --team tenant-a --personas "main,reviewer" >"$fail_ch_out" 2>"$fail_ch_err"; then
  echo "FAIL [channel-add-fail]: expected non-zero exit" >&2
  exit 1
fi
grep -q "ERROR: failed to add main to channel tenant-a:hub" "$fail_ch_err" || {
  echo "FAIL [channel-add-fail]: missing error on stderr: $(cat "$fail_ch_err")" >&2
  exit 1
}
! grep -q "^done\." "$fail_ch_out" || {
  echo "FAIL [channel-add-fail]: printed done. despite membership failure" >&2
  exit 1
}
! grep -q "^mmctl channel users add tenant-a:hub reviewer$" "$fail_ch_log" || {
  echo "FAIL [channel-add-fail]: attempted reviewer add in hub after main failed; log was:" >&2
  cat "$fail_ch_log" >&2
  exit 1
}
! grep -q "^mmctl token generate " "$fail_ch_log" || {
  echo "FAIL [channel-add-fail]: generated token despite membership failure" >&2
  exit 1
}
! grep -q "^gcloud secrets " "$fail_ch_log" || {
  echo "FAIL [channel-add-fail]: stored token despite membership failure" >&2
  exit 1
}

# Idempotent already-member responses are treated as success and continue through all channels and token storage.
already_log="$TMP/calls-already.log"
already_out="$TMP/already.out"
: > "$already_log"
MOCK_LOG="$already_log" MOCK_SEARCH_MODE="exit0-exact" MOCK_TEAM_ADD_MODE="already" MOCK_CHANNEL_ADD_MODE="already" \
  bash "$SCRIPT" --slug tenant-a --team tenant-a --personas "main" >"$already_out"
grep -q "^done\." "$already_out" || {
  echo "FAIL [already-member]: expected done. on idempotent already-member responses" >&2
  exit 1
}
for bot in hub-agent main; do
  grep -q "^mmctl team users add tenant-a $bot$" "$already_log" || {
    echo "FAIL [already-member]: expected team users add for $bot" >&2
    exit 1
  }
  for ch in town-square off-topic hub; do
    grep -q "^mmctl channel users add tenant-a:$ch $bot$" "$already_log" || {
      echo "FAIL [already-member]: expected channel users add for $bot in $ch" >&2
      exit 1
    }
  done
done
grep -q "^gcloud secrets versions add " "$already_log" || {
  echo "FAIL [already-member]: expected token storage after already-member responses" >&2
  exit 1
}

# --registration derives slug, displayName, and agents[].id as personas.
reg_file="$TMP/hub-registration.yaml"
cat > "$reg_file" <<'YAML'
slug: tenant-b
displayName: Tenant B
agents:
  - id: main
    role: Primary Assistant
  - id: reviewer
    role: Code Reviewer
YAML
reg_log="$TMP/calls-reg.log"
: > "$reg_log"
MOCK_LOG="$reg_log" MOCK_SEARCH_MODE="exit0-empty" \
  bash "$SCRIPT" --registration "$reg_file" >/dev/null
grep -q "^mmctl team create --name tenant-b --display-name Tenant B$" "$reg_log" || {
  echo "FAIL [registration]: expected team create from registration; log was:" >&2
  cat "$reg_log" >&2
  exit 1
}
for bot in hub-agent main reviewer; do
  grep -q "^mmctl team users add tenant-b $bot$" "$reg_log" || {
    echo "FAIL [registration]: expected team users add for $bot; log was:" >&2
    cat "$reg_log" >&2
    exit 1
  }
  for ch in town-square off-topic hub; do
    grep -q "^mmctl channel users add tenant-b:$ch $bot$" "$reg_log" || {
      echo "FAIL [registration]: expected channel users add for $bot in $ch; log was:" >&2
      cat "$reg_log" >&2
      exit 1
    }
  done
done

# --registration with omitted or empty displayName must NOT shift agents into displayName
# or lose personas (regression for IFS=$'\t' whitespace collapsing).
for variant in omitted empty; do
  reg_nodisp="$TMP/hub-registration-${variant}.yaml"
  if [ "$variant" = "omitted" ]; then
    cat > "$reg_nodisp" <<'YAML'
slug: tenant-c
agents:
  - id: main
    role: Primary Assistant
  - id: reviewer
    role: Code Reviewer
YAML
  else
    cat > "$reg_nodisp" <<'YAML'
slug: tenant-c
displayName: ""
agents:
  - id: main
    role: Primary Assistant
  - id: reviewer
    role: Code Reviewer
YAML
  fi
  nodisp_log="$TMP/calls-nodisp-${variant}.log"
  : > "$nodisp_log"
  MOCK_LOG="$nodisp_log" MOCK_SEARCH_MODE="exit0-empty" \
    bash "$SCRIPT" --registration "$reg_nodisp" >/dev/null
  grep -q "^mmctl team create --name tenant-c --display-name tenant-c$" "$nodisp_log" || {
    echo "FAIL [registration-nodisp-${variant}]: displayName shifted or wrong; log was:" >&2
    cat "$nodisp_log" >&2
    exit 1
  }
  for bot in hub-agent main reviewer; do
    grep -q "^mmctl team users add tenant-c $bot$" "$nodisp_log" || {
      echo "FAIL [registration-nodisp-${variant}]: missing team add for $bot; log was:" >&2
      cat "$nodisp_log" >&2
      exit 1
    }
    for ch in town-square off-topic hub; do
      grep -q "^mmctl channel users add tenant-c:$ch $bot$" "$nodisp_log" || {
        echo "FAIL [registration-nodisp-${variant}]: missing channel add for $bot in $ch; log was:" >&2
        cat "$nodisp_log" >&2
        exit 1
      }
    done
  done
done

# --registration with no agents and no displayName still succeeds with hub-agent only.
reg_noagents="$TMP/hub-registration-noagents.yaml"
cat > "$reg_noagents" <<'YAML'
slug: tenant-d
YAML
noagents_log="$TMP/calls-noagents.log"
: > "$noagents_log"
MOCK_LOG="$noagents_log" MOCK_SEARCH_MODE="exit0-empty" \
  bash "$SCRIPT" --registration "$reg_noagents" >/dev/null
grep -q "^mmctl team create --name tenant-d --display-name tenant-d$" "$noagents_log" || {
  echo "FAIL [registration-noagents]: expected team create for tenant-d" >&2
  exit 1
}
grep -q "^mmctl team users add tenant-d hub-agent$" "$noagents_log" || {
  echo "FAIL [registration-noagents]: expected team add for hub-agent" >&2
  exit 1
}

# Malformed registration agents must be rejected (exit 2) before any mmctl call.
bad_cases=(
  $'slug: tenant-bad\nagents: []\n'
  $'slug: tenant-bad\nagents: main\n'
  $'slug: tenant-bad\nagents:\n  - main\n'
  $'slug: tenant-bad\nagents:\n  - role: Missing ID\n'
  $'slug: tenant-bad\nagents:\n  - id: Bad_ID!\n    role: Invalid ID\n'
  $'slug: tenant-bad\nagents:\n  - id: main\n'
  $'slug: tenant-bad\nagents:\n  - id: main\n    role: First\n  - id: main\n    role: Duplicate\n'
  $'slug: tenant-bad\nagents:\n  - id: main\n    role: Assistant\n    unknownKey: nope\n'
  $'slug: tenant-bad\nagents:\n  - id: main\n    role: Assistant\n    tools: 123\n'
  $'slug: tenant-bad\nagents:\n  - id: main\n    role: Assistant\n    model: {}\n'
  $'slug: tenant-bad\nagents:\n  - id: main\n    role: Assistant\n    skills: "docs"\n'
)
case_idx=0
for yaml_body in "${bad_cases[@]}"; do
  case_idx=$((case_idx + 1))
  bad_file="$TMP/bad-reg-${case_idx}.yaml"
  bad_log="$TMP/bad-reg-${case_idx}.log"
  printf '%s' "$yaml_body" > "$bad_file"
  : > "$bad_log"
  bad_rc=0
  MOCK_LOG="$bad_log" MOCK_SEARCH_MODE="exit0-empty" \
    bash "$SCRIPT" --registration "$bad_file" >/dev/null 2>&1 || bad_rc=$?
  [ "$bad_rc" -eq 2 ] || {
    printf 'FAIL [malformed-agents-%s]: expected exit 2, got %s for:\n%s\n' "$case_idx" "$bad_rc" "$yaml_body" >&2
    exit 1
  }
  [ ! -s "$bad_log" ] || {
    echo "FAIL [malformed-agents-${case_idx}]: mmctl/gcloud called despite invalid registration" >&2
    exit 1
  }
done

# Mismatched --slug and --registration must exit 2.
mismatch_rc=0
MOCK_LOG="$reg_log" MOCK_SEARCH_MODE="exit0-empty" \
  bash "$SCRIPT" --slug other-tenant --registration "$reg_file" >/dev/null 2>&1 || mismatch_rc=$?
[ "$mismatch_rc" -eq 2 ] || {
  echo "FAIL [registration-mismatch]: expected exit 2, got $mismatch_rc" >&2
  exit 1
}


# --registration model values must match the spoke provider/model constraint.
bad_model_file="$TMP/hub-registration-bad-model.yaml"
cat > "$bad_model_file" <<'YAML'
slug: tenant-b
agents:
  - id: main
    role: Primary Assistant
    model: default
YAML
bad_model_log="$TMP/calls-bad-model.log"
: > "$bad_model_log"
bad_model_rc=0
MOCK_LOG="$bad_model_log" MOCK_SEARCH_MODE="exit0-empty" \
  bash "$SCRIPT" --registration "$bad_model_file" >/dev/null 2>&1 || bad_model_rc=$?
[ "$bad_model_rc" -eq 2 ] || {
  echo "FAIL [registration-bad-model]: expected exit 2, got $bad_model_rc" >&2
  exit 1
}
[ ! -s "$bad_model_log" ] || {
  echo "FAIL [registration-bad-model]: mmctl called despite invalid model" >&2
  exit 1
}

# Explicit --personas overrides registration agent ids when bot usernames differ.
override_log="$TMP/calls-personas-override.log"
: > "$override_log"
MOCK_LOG="$override_log" MOCK_SEARCH_MODE="exit0-empty" \
  bash "$SCRIPT" --registration "$reg_file" --personas "main-admin" >/dev/null
grep -q "^mmctl team users add tenant-b main-admin$" "$override_log" || {
  echo "FAIL [registration-personas-override]: expected explicit bot username; log was:" >&2
  cat "$override_log" >&2
  exit 1
}
if grep -q "^mmctl team users add tenant-b main$" "$override_log"; then
  echo "FAIL [registration-personas-override]: registration agent id was still added" >&2
  cat "$override_log" >&2
  exit 1
fi

echo "PASS: test_provision_spoke_hub_agent.sh"
