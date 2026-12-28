#!/usr/bin/env bash
# Idempotent GitHub governance bootstrap for an Axle platform repository.
#
# Configures:
#   1. Organization teams (maintainers + core owners, privacy=closed)
#   2. Protected GitHub Environment for sandbox verification runs
#   3. Default-branch ruleset ("axle-main-governance") with required checks
#      pinned to the app that writes them, DCO on the merge queue,
#      linear history, CODEOWNERS enforcement, Merge Queue, and zero
#      app bypass actors
#   4. Repository label catalog sync from .github/labels.yml (skipping the
#      maintainer:name claim placeholder)
#
# Safe by default: runs in --dry-run mode unless --apply is passed explicitly.
set -euo pipefail

ORG=""
REPO=""
MAINTAINERS_TEAM="org-maintainers"
OWNERS_TEAM="core-owners"
SANDBOX_ENV="sandbox-verify"
SANDBOX_BRANCH_PATTERN="*"
LABELS_FILE=".github/labels.yml"
REQUIRED_APPROVALS=0
ALLOW_ADMIN_BYPASS=1
REQUIRE_INDEPENDENT_REVIEW=0
MODE="dry-run"
RULESET_NAME="axle-main-governance"
PLACEHOLDER_LABEL="maintainer:name"
# GitHub Actions. A required check pinned to this id is satisfied only by a
# status GitHub Actions writes. Another app or user cannot post the same
# context and pass the ruleset.
ACTIONS_INTEGRATION_ID=15368
INDEPENDENT_REVIEW_INTEGRATION_ID=""
RESOLVED_TEAM_ID=""
TMP_FILES=()

cleanup() {
  if [[ "${#TMP_FILES[@]}" -gt 0 ]]; then
    rm -f "${TMP_FILES[@]}"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage: configure-github-governance.sh --org <org> --repo <repo> [options]

Required flags:
  --org <org>                      GitHub organization name (e.g. example-org)
  --repo <repo>                    Repository name without org prefix (e.g. example-repo)

Optional flags:
  --maintainers-team <slug>        Maintainers team slug (default: org-maintainers)
  --owners-team <slug>             Core/security owners team slug (default: core-owners)
  --sandbox-env <name>             Sandbox GitHub Environment name (default: sandbox-verify)
  --sandbox-branch-pattern <glob>  Allowed branch pattern on sandbox env (default: *; non-fork same-repo branches)
  --labels-file <path>             Label catalog YAML path (default: .github/labels.yml)
  --required-approvals <N>         Required approving PR reviews (default: 0; CODEOWNERS still enforced)
  --allow-admin-bypass             Allow Repository Admins to bypass PR ruleset (default, avoids solo-owner deadlock)
  --no-admin-bypass                Set bypass_actors=[] once at least two human owners exist in the owners team
  --require-independent-review     Also require axle/independent-review, pinned to the id below
  --independent-review-integration-id <id>
                                   Reviewer App integration id. Required with
                                   --require-independent-review. This is the App
                                   that posts axle/independent-review, not 15368.
  --dry-run                        Print planned gh api calls without mutating (default)
  --apply                          Execute planned gh api mutations
  -h, --help                       Show this help message
EOF
}

die() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

die_usage() {
  printf 'error: %s\n\n' "$1" >&2
  usage >&2
  exit 2
}

require_value() {
  local flag="$1"
  local remaining="$2"
  if [[ "$remaining" -lt 2 ]]; then
    die_usage "missing value for ${flag}"
  fi
}

url_encode() {
  python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"
}

gh_get() {
  local endpoint="$1"
  local accept="${2:-application/vnd.github+json}"
  gh api \
    -X GET \
    -H "Accept: ${accept}" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "$endpoint"
}

gh_write() {
  local method="$1"
  local endpoint="$2"
  local payload="$3"

  if [[ "$MODE" == "dry-run" ]]; then
    printf '[dry-run] gh api -X %s %s\n%s\n' "$method" "$endpoint" "$payload"
    return 0
  fi

  printf '[apply] gh api -X %s %s\n' "$method" "$endpoint"
  gh api \
    -X "$method" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "$endpoint" \
    --input - <<<"$payload" >/dev/null
}

ensure_team() {
  local slug="$1"
  local description="$2"
  local encoded_slug
  encoded_slug=$(url_encode "$slug")

  RESOLVED_TEAM_ID=""

  local existing_json=""
  if existing_json=$(gh_get "/orgs/${ORG}/teams/${encoded_slug}" 2>/dev/null); then
    local existing_id=""
    existing_id=$(python3 -c 'import json, sys; d = json.load(sys.stdin); print(d.get("id", ""))' <<<"$existing_json")
    if [[ "$existing_id" =~ ^[0-9]+$ ]]; then
      printf '[ok] team %s/%s already exists (id=%s)\n' "$ORG" "$slug" "$existing_id"
      RESOLVED_TEAM_ID="$existing_id"
      return 0
    fi
  fi

  local payload
  payload=$(python3 - "$slug" "$description" <<'PY'
import json
import sys

print(
    json.dumps(
        {
            "name": sys.argv[1],
            "description": sys.argv[2],
            "privacy": "closed",
        },
        indent=2,
    )
)
PY
  )

  local endpoint="/orgs/${ORG}/teams"
  if [[ "$MODE" == "dry-run" ]]; then
    printf '[dry-run] gh api -X POST %s\n%s\n' "$endpoint" "$payload"
    return 0
  fi

  printf '[apply] gh api -X POST %s (%s)\n' "$endpoint" "$slug"
  local created_json
  created_json=$(
    gh api \
      -X POST \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      "$endpoint" \
      --input - <<<"$payload"
  )

  local created_id
  created_id=$(python3 -c 'import json, sys; d = json.load(sys.stdin); print(d.get("id", ""))' <<<"$created_json")
  if [[ ! "$created_id" =~ ^[0-9]+$ ]]; then
    die "failed to resolve numeric team id for ${ORG}/${slug}"
  fi
  printf '[ok] created team %s/%s (id=%s)\n' "$ORG" "$slug" "$created_id"
  RESOLVED_TEAM_ID="$created_id"
}

check_org_admin_scope() {
  local status_out=""
  if ! status_out=$(gh auth status 2>&1); then
    return 0
  fi
  if grep -q "Token scopes:" <<<"$status_out" && ! grep -q "admin:org" <<<"$status_out"; then
    local msg="gh token lacks 'admin:org' scope required to create organization teams; run: gh auth refresh -h github.com -s admin:org"
    if [[ "$MODE" == "apply" ]]; then
      die "$msg"
    fi
    printf '[warn] %s\n' "$msg"
  fi
}

# Repository object, including permissions. The default
# application/vnd.github+json media type makes "check team permissions for a
# repository" answer 204 with an empty body when the team has access.
TEAM_REPO_ACCEPT="application/vnd.github.v3.repository+json"

# Prints yes, no, unknown, or empty. An empty body is a 204, not a JSON error.
classify_team_read() {
  local body_file="$1"
  python3 -c '
import json
import sys

raw = sys.stdin.read()
if not raw.strip():
    print("empty")
    raise SystemExit(0)
try:
    data = json.loads(raw)
except json.JSONDecodeError:
    print("unknown")
    raise SystemExit(0)
perms = data.get("permissions") if isinstance(data, dict) else None
if not isinstance(perms, dict) or "pull" not in perms:
    print("unknown")
elif perms.get("pull"):
    print("yes")
else:
    print("no")
' <"$body_file"
}

# GitHub drops an environment reviewer whose team cannot read the repository
# and leaves the required-reviewers list empty. Grant pull when the team is
# not on the repository. Stop when the team is present without pull, so a
# higher or custom role is not replaced. A 204 with an empty body means the
# team has access. Any other failed read stops the script.
ensure_reviewer_team_read() {
  local slug="$1"
  local encoded_slug
  encoded_slug=$(url_encode "$slug")
  local endpoint="/orgs/${ORG}/teams/${encoded_slug}/repos/${ORG}/${REPO}"
  local body_file err_file
  body_file=$(mktemp)
  err_file=$(mktemp)
  TMP_FILES+=("$body_file" "$err_file")

  local has_read="missing"
  if gh_get "$endpoint" "$TEAM_REPO_ACCEPT" >"$body_file" 2>"$err_file"; then
    has_read=$(classify_team_read "$body_file")
  elif grep -q "Not Found" "$err_file" || grep -q "Not Found" "$body_file"; then
    has_read="missing"
  else
    die "failed to read repository access for team ${ORG}/${slug} on ${ORG}/${REPO}"
  fi

  if [[ "$has_read" == "empty" ]]; then
    printf '[ok] team %s/%s can read %s/%s (GitHub returned an empty permission body)\n' "$ORG" "$slug" "$ORG" "$REPO"
    return 0
  fi
  if [[ "$has_read" == "yes" ]]; then
    printf '[ok] team %s/%s can read %s/%s\n' "$ORG" "$slug" "$ORG" "$REPO"
    return 0
  fi
  if [[ "$has_read" == "no" || "$has_read" == "unknown" ]]; then
    die "team ${ORG}/${slug} is on ${ORG}/${REPO} without read (pull) access; GitHub drops an environment reviewer that cannot read the repository"
  fi

  local payload
  payload=$(python3 -c 'import json; print(json.dumps({"permission": "pull"}, indent=2))')
  printf '[info] granting team %s read access on %s/%s so it can be an environment reviewer\n' "$slug" "$ORG" "$REPO"
  gh_write "PUT" "$endpoint" "$payload"
  if [[ "$MODE" != "apply" ]]; then
    return 0
  fi
  if ! gh_get "$endpoint" "$TEAM_REPO_ACCEPT" >"$body_file" 2>"$err_file"; then
    die "failed to confirm read access for team ${ORG}/${slug} on ${ORG}/${REPO}"
  fi
  has_read=$(classify_team_read "$body_file")
  if [[ "$has_read" == "empty" || "$has_read" == "yes" ]]; then
    printf '[ok] team %s/%s can read %s/%s after the pull grant\n' "$ORG" "$slug" "$ORG" "$REPO"
    return 0
  fi
  die "team ${ORG}/${slug} still lacks read access on ${ORG}/${REPO} after granting pull"
}

configure_sandbox_environment() {
  local team_id="$1"
  if [[ "$MODE" == "apply" && ! "$team_id" =~ ^[0-9]+$ ]]; then
    die "maintainers team numeric id is required to configure environment ${SANDBOX_ENV}"
  fi

  local payload
  payload=$(python3 - "$team_id" <<'PY'
import json
import sys

raw_id = sys.argv[1]
reviewer_id = int(raw_id) if raw_id.isdigit() else "<maintainers-team-id>"
print(
    json.dumps(
        {
            "reviewers": [
                {
                    "type": "Team",
                    "id": reviewer_id,
                }
            ],
            "deployment_branch_policy": {
                "protected_branches": False,
                "custom_branch_policies": True,
            },
        },
        indent=2,
    )
)
PY
  )

  local encoded_env
  encoded_env=$(url_encode "$SANDBOX_ENV")
  gh_write "PUT" "/repos/${ORG}/${REPO}/environments/${encoded_env}" "$payload"

  local policies_endpoint="/repos/${ORG}/${REPO}/environments/${encoded_env}/deployment-branch-policies"
  local existing_policies=""
  local has_pattern="0"
  if existing_policies=$(gh_get "$policies_endpoint" 2>/dev/null); then
    has_pattern=$(python3 -c '
import json
import sys

want = sys.argv[1]
data = json.load(sys.stdin)
items = data.get("branch_policies", []) if isinstance(data, dict) else []
found = any(
    isinstance(item, dict)
    and item.get("name") == want
    and item.get("type", "branch") == "branch"
    for item in items
)
print("1" if found else "0")
' "$SANDBOX_BRANCH_PATTERN" <<<"$existing_policies")
  fi

  if [[ "$has_pattern" == "1" ]]; then
    printf '[ok] sandbox environment %s already allows branch pattern %s\n' "$SANDBOX_ENV" "$SANDBOX_BRANCH_PATTERN"
  else
    local bp_payload
    bp_payload=$(python3 - "$SANDBOX_BRANCH_PATTERN" <<'PY'
import json
import sys

print(json.dumps({"name": sys.argv[1], "type": "branch"}, indent=2))
PY
    )
    gh_write "POST" "$policies_endpoint" "$bp_payload"
  fi
}

configure_main_ruleset() {
  local list_endpoint="/repos/${ORG}/${REPO}/rulesets?per_page=100"
  local rulesets_json=""
  local existing_id=""

  if rulesets_json=$(gh_get "$list_endpoint" 2>/dev/null); then
    existing_id=$(python3 -c '
import json
import sys

target = sys.argv[1]
data = json.load(sys.stdin)
if isinstance(data, list):
    for item in data:
        if isinstance(item, dict) and item.get("name") == target:
            rs_id = item.get("id")
            if rs_id is not None:
                print(rs_id)
                break
' "$RULESET_NAME" <<<"$rulesets_json")
  elif [[ "$MODE" == "apply" ]]; then
    die "failed to list existing rulesets at ${list_endpoint}"
  else
    printf '[dry-run] unable to read existing rulesets from %s; planning POST\n' "$list_endpoint"
  fi

  local payload
  payload=$(python3 - "$RULESET_NAME" "$REQUIRE_INDEPENDENT_REVIEW" "$REQUIRED_APPROVALS" "$ALLOW_ADMIN_BYPASS" "$ACTIONS_INTEGRATION_ID" "$INDEPENDENT_REVIEW_INTEGRATION_ID" <<'PY'
import json
import sys

ruleset_name = sys.argv[1]
require_indep = sys.argv[2] == "1"
required_approvals = int(sys.argv[3])
allow_admin_bypass = sys.argv[4] == "1"
actions_integration_id = int(sys.argv[5])
independent_review_integration_id = sys.argv[6]

# Job names GitHub Actions reports. ci required is the aggregator in ci.yml.
# DCO sign-off is the job in dco.yml, which also runs on merge_group so the
# merge queue sees the check on its temporary commit.
required_checks = [
    {"context": "ci required", "integration_id": actions_integration_id},
    {"context": "DCO sign-off", "integration_id": actions_integration_id},
]
if require_indep:
    required_checks.append(
        {
            "context": "axle/independent-review",
            "integration_id": int(independent_review_integration_id),
        }
    )

# Repository Admin role (actor_id=5) pull_request bypass avoids solo-owner
# self-approval deadlocks while still granting zero bypass to bots/apps.
bypass_actors = (
    [
        {
            "actor_id": 5,
            "actor_type": "RepositoryRole",
            "bypass_mode": "pull_request",
        }
    ]
    if allow_admin_bypass
    else []
)

ruleset = {
    "name": ruleset_name,
    "target": "branch",
    "enforcement": "active",
    "bypass_actors": bypass_actors,
    "conditions": {
        "ref_name": {
            "include": ["~DEFAULT_BRANCH"],
            "exclude": [],
        }
    },
    "rules": [
        {"type": "deletion"},
        {"type": "non_fast_forward"},
        {"type": "required_linear_history"},
        {
            "type": "pull_request",
            "parameters": {
                "required_approving_review_count": required_approvals,
                "dismiss_stale_reviews_on_push": True,
                "require_code_owner_review": True,
                "require_last_push_approval": False,
                "required_review_thread_resolution": False,
            },
        },
        {
            "type": "required_status_checks",
            "parameters": {
                # Kept true beside the merge queue. GitHub's merge queue docs
                # say the queue supplies the up-to-date benefit and does not
                # require the author to update a behind head before queueing.
                # The queue re-tests required checks on a commit that includes
                # the latest base. See github-governance-setup.md.
                "strict_required_status_checks_policy": True,
                "do_not_enforce_on_create": False,
                "required_status_checks": required_checks,
            },
        },
        {
            "type": "merge_queue",
            "parameters": {
                "merge_method": "SQUASH",
                "grouping_strategy": "ALLGREEN",
                "check_response_timeout_minutes": 60,
                "max_entries_to_build": 5,
                "max_entries_to_merge": 5,
                "min_entries_to_merge": 1,
                "min_entries_to_merge_wait_minutes": 5,
            },
        },
    ],
}
print(json.dumps(ruleset, indent=2))
PY
  )

  if [[ -n "$existing_id" ]]; then
    gh_write "PUT" "/repos/${ORG}/${REPO}/rulesets/${existing_id}" "$payload"
  else
    gh_write "POST" "/repos/${ORG}/${REPO}/rulesets" "$payload"
  fi
}

sync_labels() {
  local existing_file
  existing_file=$(mktemp)
  TMP_FILES+=("$existing_file")
  local plan_file
  plan_file=$(mktemp)
  TMP_FILES+=("$plan_file")

  printf '[]\n' >"$existing_file"

  local page=1
  while :; do
    local page_endpoint="/repos/${ORG}/${REPO}/labels?per_page=100&page=${page}"
    local batch_json=""
    if ! batch_json=$(gh_get "$page_endpoint" 2>/dev/null); then
      if [[ "$MODE" == "apply" ]]; then
        die "failed to list existing labels at ${page_endpoint}"
      fi
      printf '[dry-run] unable to read existing labels from %s; planning POST for catalog labels\n' "$page_endpoint"
      break
    fi

    local batch_count
    batch_count=$(python3 -c '
import json
import sys
from pathlib import Path

existing_path = Path(sys.argv[1])
existing = json.loads(existing_path.read_text(encoding="utf-8"))
batch = json.load(sys.stdin)
if not isinstance(batch, list):
    raise SystemExit("unexpected labels response format")
existing.extend(batch)
existing_path.write_text(json.dumps(existing), encoding="utf-8")
print(len(batch))
' "$existing_file" <<<"$batch_json")

    if [[ "$batch_count" -lt 100 ]]; then
      break
    fi
    page=$((page + 1))
  done

  python3 - "$LABELS_FILE" "$existing_file" "$ORG" "$REPO" "$PLACEHOLDER_LABEL" >"$plan_file" <<'PY'
import json
import re
import sys
import urllib.parse
from pathlib import Path

labels_path = Path(sys.argv[1])
existing_path = Path(sys.argv[2])
org = sys.argv[3]
repo = sys.argv[4]
placeholder = sys.argv[5]


def unquote_scalar(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
        return json.loads(value)
    if len(value) >= 2 and value[0] == "'" and value[-1] == "'":
        return value[1:-1].replace("''", "'")
    return value


def parse_labels_yaml(text: str) -> list[dict[str, str]]:
    items: list[dict[str, str]] = []
    current: dict[str, str] | None = None

    for lineno, raw in enumerate(text.splitlines(), 1):
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("- "):
            if current is not None:
                items.append(current)
            current = {}
            rest = stripped[2:].strip()
            if rest:
                if ":" not in rest:
                    raise SystemExit(f"invalid YAML list entry at line {lineno}: {raw}")
                key, val = rest.split(":", 1)
                current[key.strip()] = unquote_scalar(val)
        else:
            if current is None or ":" not in stripped:
                raise SystemExit(f"invalid YAML entry at line {lineno}: {raw}")
            key, val = stripped.split(":", 1)
            current[key.strip()] = unquote_scalar(val)

    if current is not None:
        items.append(current)

    normalized: list[dict[str, str]] = []
    for item in items:
        name = item.get("name", "").strip()
        if not name:
            raise SystemExit(f"label entry missing name: {item}")
        if name == placeholder:
            continue
        color = item.get("color", "").strip().lstrip("#")
        if not re.fullmatch(r"[0-9a-fA-F]{6}", color):
            raise SystemExit(f"invalid hex color for label {name!r}: {color!r}")
        description = item.get("description", "")
        if len(description) > 100:
            raise SystemExit(
                f"description exceeds 100 characters for label {name!r} ({len(description)})"
            )
        normalized.append(
            {
                "name": name,
                "color": color,
                "description": description,
            }
        )
    return normalized


catalog = parse_labels_yaml(labels_path.read_text(encoding="utf-8"))
existing_raw = json.loads(existing_path.read_text(encoding="utf-8"))
existing_by_lower = {
    entry["name"].lower(): entry["name"]
    for entry in existing_raw
    if isinstance(entry, dict) and isinstance(entry.get("name"), str)
}

for label in catalog:
    name = label["name"]
    lower = name.lower()
    if lower in existing_by_lower:
        encoded = urllib.parse.quote(existing_by_lower[lower], safe="")
        method = "PATCH"
        endpoint = f"/repos/{org}/{repo}/labels/{encoded}"
        payload = {
            "new_name": name,
            "color": label["color"],
            "description": label["description"],
        }
    else:
        method = "POST"
        endpoint = f"/repos/{org}/{repo}/labels"
        payload = {
            "name": name,
            "color": label["color"],
            "description": label["description"],
        }
    print(f"{method}\t{endpoint}\t{json.dumps(payload, ensure_ascii=True)}")
PY

  printf '[info] skipping placeholder label %s (catalog template only)\n' "$PLACEHOLDER_LABEL"

  local method endpoint payload
  while IFS=$'\t' read -r method endpoint payload; do
    [[ -z "$method" ]] && continue
    gh_write "$method" "$endpoint" "$payload"
  done <"$plan_file"
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --org)
        require_value "$1" "$#"
        ORG="$2"
        shift 2
        ;;
      --repo)
        require_value "$1" "$#"
        REPO="$2"
        shift 2
        ;;
      --maintainers-team)
        require_value "$1" "$#"
        MAINTAINERS_TEAM="$2"
        shift 2
        ;;
      --owners-team)
        require_value "$1" "$#"
        OWNERS_TEAM="$2"
        shift 2
        ;;
      --sandbox-env)
        require_value "$1" "$#"
        SANDBOX_ENV="$2"
        shift 2
        ;;
      --sandbox-branch-pattern)
        require_value "$1" "$#"
        SANDBOX_BRANCH_PATTERN="$2"
        shift 2
        ;;
      --labels-file)
        require_value "$1" "$#"
        LABELS_FILE="$2"
        shift 2
        ;;
      --required-approvals)
        require_value "$1" "$#"
        REQUIRED_APPROVALS="$2"
        shift 2
        ;;
      --allow-admin-bypass)
        ALLOW_ADMIN_BYPASS=1
        shift
        ;;
      --no-admin-bypass)
        ALLOW_ADMIN_BYPASS=0
        shift
        ;;
      --require-independent-review)
        REQUIRE_INDEPENDENT_REVIEW=1
        shift
        ;;
      --independent-review-integration-id)
        require_value "$1" "$#"
        INDEPENDENT_REVIEW_INTEGRATION_ID="$2"
        shift 2
        ;;
      --apply)
        MODE="apply"
        shift
        ;;
      --dry-run)
        MODE="dry-run"
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die_usage "unknown option: $1"
        ;;
    esac
  done

  [[ -n "$ORG" ]] || die_usage "--org is required"
  [[ -n "$REPO" ]] || die_usage "--repo is required"
  if [[ ! "$ORG" =~ ^[A-Za-z0-9._-]+$ || "$ORG" == "." || "$ORG" == ".." ]]; then
    die_usage "--org must match ^[A-Za-z0-9._-]+$ and not be '.' or '..'"
  fi
  if [[ ! "$REPO" =~ ^[A-Za-z0-9._-]+$ || "$REPO" == "." || "$REPO" == ".." ]]; then
    die_usage "--repo must match ^[A-Za-z0-9._-]+$ (repository name without org prefix)"
  fi
  if [[ ! "$REQUIRED_APPROVALS" =~ ^[0-9]+$ ]]; then
    die_usage "--required-approvals must be a non-negative integer"
  fi
  if [[ ! "$ACTIONS_INTEGRATION_ID" =~ ^[1-9][0-9]*$ ]]; then
    die "ACTIONS_INTEGRATION_ID must be a positive integer"
  fi
  if [[ "$REQUIRE_INDEPENDENT_REVIEW" == "1" ]]; then
    if [[ ! "$INDEPENDENT_REVIEW_INTEGRATION_ID" =~ ^[1-9][0-9]*$ ]]; then
      die_usage "--require-independent-review requires --independent-review-integration-id set to the reviewer App integration id (a positive integer)"
    fi
  elif [[ -n "$INDEPENDENT_REVIEW_INTEGRATION_ID" ]]; then
    die_usage "--independent-review-integration-id requires --require-independent-review"
  fi
  [[ -n "$SANDBOX_BRANCH_PATTERN" ]] || die_usage "--sandbox-branch-pattern must not be empty"
  [[ -f "$LABELS_FILE" ]] || die "labels file not found: ${LABELS_FILE}"

  command -v gh >/dev/null 2>&1 || die "gh CLI is required on PATH"
  command -v python3 >/dev/null 2>&1 || die "python3 is required on PATH"
}

main() {
  parse_args "$@"

  printf '=== GitHub governance bootstrap (%s) for %s/%s ===\n' "$MODE" "$ORG" "$REPO"
  check_org_admin_scope

  printf '\n--- Step 1/4: Organization teams ---\n'
  ensure_team "$MAINTAINERS_TEAM" "Trusted organization maintainers authorized for peer review and sandbox runs"
  local maintainers_team_id="$RESOLVED_TEAM_ID"
  ensure_team "$OWNERS_TEAM" "Core and security owners for Trusted Computing Base CODEOWNERS paths"

  printf '\n--- Step 2/4: Sandbox environment protection (%s) ---\n' "$SANDBOX_ENV"
  ensure_reviewer_team_read "$MAINTAINERS_TEAM"
  configure_sandbox_environment "$maintainers_team_id"

  printf '\n--- Step 3/4: Default-branch ruleset (%s) ---\n' "$RULESET_NAME"
  configure_main_ruleset

  printf '\n--- Step 4/4: Label catalog sync (%s) ---\n' "$LABELS_FILE"
  sync_labels

  printf '\n=== Completed GitHub governance bootstrap (%s) ===\n' "$MODE"
}

main "$@"
