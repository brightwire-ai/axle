#!/usr/bin/env bash
# Provision the Hub Agent bot on one spoke's Mattermost (PRD hub-admin-mcp-conversations v0.3 H1/H6, card HA05).
# Idempotent. Creates the `hub-agent` user, converts it to a bot (mmctl local mode cannot create bots),
# adds it to the primary team and to a public `hub` channel with the named persona bots, and stores a
# bot token in Secret Manager as tenant--<slug>--MATTERMOST_HUB_AGENT_TOKEN. The token goes straight
# from mmctl into `gcloud secrets versions add` and is never printed.
#
#   KUBECONFIG=~/.kube/axle-config tools/hub-agent/provision-spoke-hub-agent.sh \
#     --slug example-tenant --team example-team --personas main-admin [--rotate] [--dry-run]
#   KUBECONFIG=~/.kube/axle-config tools/hub-agent/provision-spoke-hub-agent.sh \
#     --registration spokes/example-tenant/hub-registration.yaml [--rotate] [--dry-run]
#
# --registration uses each agents[].id as the chat bot username. Persona ids and
# Mattermost bot usernames are not always the same. When they differ, pass --personas
# with the actual bot usernames; an explicit --personas wins over the registration ids.
#
# Platform debt (HA09): this runs from the coordinator seat; it becomes a platform job.
set -euo pipefail
# PROJECT: the GCP project that holds the hub secrets (required).

slug="" team="" team_display="" personas="" registration="" rotate=0 dry=0 project="${PROJECT:-}" channel="hub"
standard_channels="town-square,off-topic"
membership_failures=0
while [ $# -gt 0 ]; do
  case "$1" in
    --slug) slug="$2"; shift 2;;
    --team) team="$2"; shift 2;;
    --team-display) team_display="$2"; shift 2;;
    --personas) personas="$2"; shift 2;;
    --registration) registration="$2"; shift 2;;
    --channel) channel="$2"; shift 2;;
    --standard-channels) standard_channels="$2"; shift 2;;
    --rotate) rotate=1; shift;;
    --dry-run) dry=1; shift;;
    *) echo "unknown argument: $1" >&2; exit 2;;
  esac
done
[ -n "$project" ] || { echo "set PROJECT to the GCP project that holds the hub secrets" >&2; exit 2; }
if [ -n "$registration" ]; then
  [ -f "$registration" ] || { echo "registration file not found: $registration" >&2; exit 2; }
  reg_info=$(python3 - "$registration" <<'PY'
import re, sys, yaml

SLUG_RE = re.compile(r"^[a-z][a-z0-9-]{1,30}[a-z0-9]$")
PERSONA_RE = re.compile(r"^[a-z][a-z0-9-]{0,40}$")
MODEL_REF_RE = re.compile(r"^[a-z0-9][a-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._:-]*$")
AGENT_KEYS = {"id", "role", "tools", "model", "skills"}
TOOL_KEYS = {"allow", "deny"}
MODEL_KEYS = {"primary", "fallbacks"}

try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        doc = yaml.safe_load(fh)
except yaml.YAMLError as exc:
    raise SystemExit(f"invalid registration YAML: {exc}")

if not isinstance(doc, dict):
    raise SystemExit("registration must be a mapping")

slug = doc.get("slug")
if not isinstance(slug, str) or not SLUG_RE.fullmatch(slug) or slug == "hub":
    raise SystemExit("registration.slug must be a valid tenant slug")

raw_display = doc.get("displayName")
if raw_display is None:
    display = ""
elif not isinstance(raw_display, str) or "\n" in raw_display or "\r" in raw_display or len(raw_display) > 80:
    raise SystemExit("registration.displayName must be a single-line short string")
else:
    display = raw_display.strip()

ids = []
if "agents" in doc and doc["agents"] is not None:
    agents = doc["agents"]
    if not isinstance(agents, list) or not agents:
        raise SystemExit("registration.agents must be a non-empty list")
    seen = set()
    for item in agents:
        if not isinstance(item, dict):
            raise SystemExit("registration.agents entries must be mappings")
        unknown = sorted(set(item) - AGENT_KEYS)
        if unknown:
            raise SystemExit(f"registration.agents: unknown key(s) {', '.join(unknown)}")
        aid = item.get("id")
        if not isinstance(aid, str) or not PERSONA_RE.fullmatch(aid):
            raise SystemExit(f"registration.agents.id must be a persona id, got {aid!r}")
        if aid in seen:
            raise SystemExit(f"registration.agents: duplicate id {aid}")
        seen.add(aid)
        role = item.get("role")
        if not isinstance(role, str) or not role.strip() or len(role) > 120:
            raise SystemExit(f"registration.agents.{aid}.role must be a short string")
        tools = item.get("tools")
        if tools is not None:
            if isinstance(tools, list):
                if not all(isinstance(t, str) and t for t in tools):
                    raise SystemExit(f"registration.agents.{aid}.tools must be a list of strings")
            elif isinstance(tools, dict):
                bad_t = sorted(set(tools) - TOOL_KEYS)
                if bad_t:
                    raise SystemExit(f"registration.agents.{aid}.tools: unknown key(s) {', '.join(bad_t)}")
                for key in ("allow", "deny"):
                    if key in tools and (
                        not isinstance(tools[key], list)
                        or not all(isinstance(t, str) and t for t in tools[key])
                    ):
                        raise SystemExit(f"registration.agents.{aid}.tools.{key} must be a list of strings")
            else:
                raise SystemExit(f"registration.agents.{aid}.tools must be a list or mapping")
        model = item.get("model")
        if model is not None:
            if isinstance(model, str):
                if not model.strip():
                    raise SystemExit(f"registration.agents.{aid}.model must be non-empty")
                if MODEL_REF_RE.fullmatch(model) is None:
                    raise SystemExit(f"registration.agents.{aid}.model must be a provider/model reference")
            elif isinstance(model, dict):
                bad_m = sorted(set(model) - MODEL_KEYS)
                if bad_m:
                    raise SystemExit(f"registration.agents.{aid}.model: unknown key(s) {', '.join(bad_m)}")
                primary = model.get("primary")
                if not isinstance(primary, str) or not primary.strip():
                    raise SystemExit(f"registration.agents.{aid}.model.primary must be a string")
                if isinstance(primary, str) and primary.strip() and MODEL_REF_RE.fullmatch(primary) is None:
                    raise SystemExit(f"registration.agents.{aid}.model.primary must be a provider/model reference")
                if "fallbacks" in model and (
                    not isinstance(model["fallbacks"], list)
                    or not all(isinstance(f, str) and f for f in model["fallbacks"])
                ):
                    raise SystemExit(f"registration.agents.{aid}.model.fallbacks must be a list of strings")
                if "fallbacks" in model and isinstance(model.get("fallbacks"), list) and any(
                    isinstance(f, str) and f and MODEL_REF_RE.fullmatch(f) is None for f in model["fallbacks"]
                ):
                    raise SystemExit(f"registration.agents.{aid}.model.fallbacks must be provider/model references")
            else:
                raise SystemExit(f"registration.agents.{aid}.model must be a string or mapping")
        skills = item.get("skills")
        if skills is not None and (
            not isinstance(skills, list)
            or not all(isinstance(s, str) and s for s in skills)
        ):
            raise SystemExit(f"registration.agents.{aid}.skills must be a list of strings")
        ids.append(aid)

print(f"={slug}")
print(f"={display}")
print(f"={','.join(ids)}")
PY
  ) || exit 2
  {
    IFS= read -r reg_slug
    IFS= read -r reg_display
    IFS= read -r reg_personas
  } <<<"$reg_info"
  reg_slug="${reg_slug#=}"
  reg_display="${reg_display#=}"
  reg_personas="${reg_personas#=}"
  if [ -n "$slug" ] && [ "$slug" != "$reg_slug" ]; then
    echo "--slug ($slug) does not match registration slug ($reg_slug)" >&2
    exit 2
  fi
  [ -n "$slug" ] || slug="$reg_slug"
  [ -n "$team" ] || team="$slug"
  [ -n "$team_display" ] || [ -z "$reg_display" ] || team_display="$reg_display"
  [ -n "$personas" ] || personas="$reg_personas"
fi
[ -n "$slug" ] && [ -n "$team" ] || { echo "--slug and --team are required (or pass --registration)" >&2; exit 2; }
[ -n "$team_display" ] || team_display="$team"

ns="spoke-$slug"
# Running pods only: completed hook-job pods (mattermost-authlink, mattermost-backup) share the name prefix.
pod=$(kubectl -n "$ns" get pods --field-selector=status.phase=Running -o name | grep -E '^pod/mattermost-[0-9a-f]+-[0-9a-z]+$' | head -1)
[ -n "$pod" ] || { echo "no mattermost pod in $ns" >&2; exit 1; }
mm() { kubectl -n "$ns" exec "$pod" -c mattermost -- mmctl --local "$@"; }
run() { if [ "$dry" = 1 ]; then echo "[dry-run] $*" | sed -E 's/(--password )[^ ]+/\1<redacted>/' >&2; else "$@"; fi; }
secret="tenant--$slug--MATTERMOST_HUB_AGENT_TOKEN"

# 1. Bot account.
if mm bot list --all 2>/dev/null | grep -q ': hub-agent('; then
  echo "hub-agent bot exists"
else
  if ! mm user search hub-agent >/dev/null 2>&1; then
    domain=$(mm config get TeamSettings.RestrictCreationToDomains 2>/dev/null | tail -1 | tr -d '"' | cut -d, -f1)
    [ -n "$domain" ] || domain="hub.invalid"
    pw="$(openssl rand -hex 16)Aa1!"
    run mm user create --username hub-agent --email "hub-agent@$domain" --password "$pw" \
      --firstname Hub --lastname Agent --email-verified >/dev/null
    unset pw
  fi
  run mm user convert hub-agent --bot >/dev/null
  [ "$dry" = 1 ] || echo "hub-agent converted to bot"
fi

# mmctl search commands exit 0 with empty/[]/null on no match (or non-zero when the team does not
# exist yet) and perform substring matching. Require an exact JSON `name` match so no-match and
# prefix-only hits still trigger creation.
mm_json_has_name() {
  local want="$1"
  python3 -c '
import json, sys

want = sys.argv[1]
raw = sys.stdin.read()
dec = json.JSONDecoder()
pos = 0
length = len(raw)
while pos < length:
    start = min((i for i in (raw.find("{", pos), raw.find("[", pos)) if i != -1), default=-1)
    if start == -1:
        break
    try:
        obj, end = dec.raw_decode(raw, start)
    except ValueError:
        pos = start + 1
        continue
    pos = end
    items = obj if isinstance(obj, list) else [obj]
    for item in items:
        if isinstance(item, dict) and item.get("name") == want:
            sys.exit(0)
sys.exit(1)
' "$want"
}

team_exists() {
  local want="$1" out rc=0
  out=$(mm team search "$want" --json 2>/dev/null) || rc=$?
  [ "$rc" -eq 0 ] || return 1
  printf '%s\n' "$out" | mm_json_has_name "$want"
}

channel_exists() {
  local target_team="$1" want="$2" out rc=0
  out=$(mm channel search --team "$target_team" "$want" --json 2>/dev/null) || rc=$?
  [ "$rc" -eq 0 ] || return 1
  printf '%s\n' "$out" | mm_json_has_name "$want"
}

add_membership() {
  local kind="$1" target="$2"
  shift 2
  local member out rc
  for member in "$@"; do
    if [ "$dry" = 1 ]; then
      echo "[dry-run] mm $kind users add $target $member" >&2
      continue
    fi
    rc=0
    out=$(mm "$kind" users add "$target" "$member" 2>&1) || rc=$?
    if [ "$rc" -ne 0 ]; then
      if printf '%s' "$out" | grep -qiE 'already (a member|in the (team|channel)|exists)'; then
        continue
      fi
      echo "ERROR: failed to add $member to $kind $target (exit $rc): ${out:-no output}" >&2
      membership_failures=$((membership_failures + 1))
    fi
  done
}

# 2. Team, standard channels, and bot memberships.
if ! team_exists "$team"; then
  run mm team create --name "$team" --display-name "$team_display" >/dev/null
  [ "$dry" = 1 ] || echo "created team $team"
fi

member_list=("hub-agent")
IFS=',' read -r -a list <<<"$personas"
for p in "${list[@]}"; do [ -n "$p" ] && member_list+=("$p"); done
add_membership team "$team" "${member_list[@]}"

channel_display_name() {
  case "$1" in
    town-square) echo "Town Square" ;;
    off-topic) echo "Off-Topic" ;;
    *) echo "$1" ;;
  esac
}

IFS=',' read -r -a std_list <<<"$standard_channels"
for ch in "${std_list[@]}"; do
  [ -n "$ch" ] || continue
  if ! channel_exists "$team" "$ch"; then
    run mm channel create --team "$team" --name "$ch" --display-name "$(channel_display_name "$ch")" >/dev/null
    [ "$dry" = 1 ] || echo "created $team:$ch"
  fi
  add_membership channel "$team:$ch" "${member_list[@]}"
done

if ! channel_exists "$team" "$channel"; then
  run mm channel create --team "$team" --name "$channel" --display-name "Hub" \
    --header "Conversations between the hub (Axle platform) and this spoke's agents. Posts by Hub Agent come from the hub." >/dev/null
  [ "$dry" = 1 ] || echo "created $team:$channel"
fi
add_membership channel "$team:$channel" "${member_list[@]}"

if [ "$membership_failures" -gt 0 ]; then
  echo "ERROR: $membership_failures chat membership failure(s) for $team; aborting before token storage" >&2
  exit 1
fi
echo "members of $team (standard channels + $channel): ${member_list[*]}"

# 3. Token into Secret Manager.
if ! gcloud secrets describe "$secret" --project "$project" >/dev/null 2>&1; then
  run gcloud secrets create "$secret" --project "$project" --replication-policy automatic \
    --labels "axle-tenant=$slug,axle-managed-by=hub-agent-provision" >/dev/null
fi
has_version=$(gcloud secrets versions list "$secret" --project "$project" --filter='state=ENABLED' --format='value(name)' 2>/dev/null | head -1 || true)
if [ -n "$has_version" ] && [ "$rotate" = 0 ]; then
  echo "$secret already has an enabled version (use --rotate to replace)"
else
  if [ "$dry" = 1 ]; then
    echo "[dry-run] mmctl token generate hub-agent | gcloud secrets versions add $secret"
  else
    mm token generate hub-agent "hub-to-spoke chat turns (sidecar)" --json \
      | python3 -c 'import sys,json; d=json.load(sys.stdin); d=d[0] if isinstance(d,list) else d; sys.stdout.write(d["token"])' \
      | gcloud secrets versions add "$secret" --project "$project" --data-file=- >/dev/null
    echo "stored a new version of $secret"
  fi
fi
echo "done. Next: fleet secrets.extra += MATTERMOST_HUB_AGENT_TOKEN and gateway.channels.mattermost.hubAgent.enabled (runbook spoke-hub-agent)."
