#!/usr/bin/env bash
# carry-persona-state.sh <slug> --from ID --to ID [--apply] [--break-stale-lock]
# carry-persona-state.sh <slug> --park ID [--apply]
#
# BREAK-GLASS. A human operator runs this under a ticket, once per persona rename on an Axle gateway
# (docs/runbooks/hub-agents.md, "Persona rename: governance to reviewer (RS40)"). No agent, cron or
# pipeline runs it. Dry-run is the default; --apply writes.
#
# Carry: copies the retired persona's workspace state into the successor seat's workspace on the gateway
# state volume (memory dailies, USER.md when absent, a verbatim archive under legacy-<from>/ of the old
# charter files, workspace skills and Workshop skills). Copies only: nothing under <from> is changed.
# Run it after the old id left the roster and before the new id is added (runbook order).
# A carry holds an O_EXCL lock (legacy-<from>/.carry.lock) while it writes. A run killed with SIGKILL (a
# container stop past SIGTERM, the OOM killer) leaves it behind, and every later carry and park exits 6;
# --break-stale-lock (carry mode only) removes that lock once it is older than one hour, then carries.
# Park (rollback only): renames a never-registered, pack-seeded workspace/<ID> to workspace/.parked-<ID>-<ts>
# so that a later boot re-seeds it from the pack. Never deletes.
#
# Transport (plain `axle kubectl`, never axle_kubectl: that helper merges stderr into stdout and retries a
# call whose stdin is already consumed):
#   1. exactly one Running, Ready pod labelled axle.dev/component=gateway in the namespace (`hub` for slug
#      hub, else spoke-<slug>);
#   2. `kubectl exec <pod> -c gateway -- openclaw agents list --json`: the live roster, parsed locally; the run
#      refuses unless it is a JSON array, and refuses when it still names --from (or the --park id);
#   3. `kubectl exec -i <pod> -c gateway -- python3 - <args> --live-agents <csv> < lib/carry_persona_state.py`:
#      stdout (the JSON summary) and stderr are captured separately; stderr is redacted into the log.
# The wrapper fails unless stdout is the summary for the same mode, ids and --apply. The summary is kept in
# $MIGRATE_HOME/<slug>/carry/<ts>.json. Output is paths, sizes, sha256 prefixes and counts, never contents.
#
# Identity: KUBECONFIG from AXLE_KUBECONFIG (default ~/.kube/axle-config; the legacy kubeconfig is refused);
# gcloud config from AXLE_CLOUDSDK_CONFIG, else the caller's CLOUDSDK_CONFIG, else ~/.config/gcloud.
set -euo pipefail

usage() {
  cat <<'EOF'
usage: carry-persona-state.sh <slug> --from ID --to ID [--apply] [--break-stale-lock]
       carry-persona-state.sh <slug> --park ID [--apply]

Break-glass tool, run by a human under a ticket (docs/runbooks/hub-agents.md, "Persona rename").
Dry-run unless --apply. <slug> `hub` targets namespace hub, any other slug spoke-<slug>.

  --from ID   retired agent id (must no longer be in the live roster)
  --to ID     successor seat (workspace/<to> seeded by the pack, not BOOTSTRAP-ed)
  --park ID   rollback only: rename a never-registered workspace/<ID> aside
  --apply     write (default: print the plan)
  --break-stale-lock
              carry mode only: remove a carry lock older than 1 hour left by a killed run, then carry
              (a younger lock still exits 6)

Environment: AXLE_KUBECONFIG (default ~/.kube/axle-config), AXLE_CLOUDSDK_CONFIG (default: CLOUDSDK_CONFIG,
else ~/.config/gcloud), MIGRATE_HOME (default ~/axle-migrate; the summary lands in <slug>/carry/<ts>.json).
Exit codes: 0 ok, 1 wrapper failure, 2 usage, 3 precondition, 4 unsafe path, 5 I/O failure, 6 lock held.
EOF
}

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
  ""|-*) usage >&2; exit 2 ;;
esac
SLUG_ARG=$1; shift
FROM=""; TO=""; PARK=""; APPLY=0; BREAK_LOCK=0
while [ $# -gt 0 ]; do
  case "$1" in
    --from) [ $# -ge 2 ] || { usage >&2; exit 2; }; FROM=$2; shift 2 ;;
    --to) [ $# -ge 2 ] || { usage >&2; exit 2; }; TO=$2; shift 2 ;;
    --park) [ $# -ge 2 ] || { usage >&2; exit 2; }; PARK=$2; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --break-stale-lock) BREAK_LOCK=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "carry-persona-state: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done
ID_RE='^[a-z][a-z0-9-]{0,30}$'
usage_error() { echo "carry-persona-state: $*" >&2; exit 2; }
if [ -n "$PARK" ]; then
  if [ -n "$FROM" ] || [ -n "$TO" ]; then usage_error "--park cannot be combined with --from/--to"; fi
  if [ "$BREAK_LOCK" = 1 ]; then usage_error "--break-stale-lock is a carry-mode flag (park never removes a lock)"; fi
  [[ "$PARK" =~ $ID_RE ]] || usage_error "--park must match $ID_RE"
  MODE=park
else
  if [ -z "$FROM" ] || [ -z "$TO" ]; then usage >&2; usage_error "need --from and --to, or --park"; fi
  [[ "$FROM" =~ $ID_RE ]] || usage_error "--from must match $ID_RE"
  [[ "$TO" =~ $ID_RE ]] || usage_error "--to must match $ID_RE"
  [ "$FROM" != "$TO" ] || usage_error "--from and --to must differ"
  MODE=carry
fi

# The gcloud profile common.sh would default to (~/.config/gcloud-axle) does not exist on every operator
# machine; default to the caller's own profile and refuse a missing directory before anything runs.
AXLE_CLOUDSDK_CONFIG="${AXLE_CLOUDSDK_CONFIG:-${CLOUDSDK_CONFIG:-$HOME/.config/gcloud}}"
if [ ! -d "$AXLE_CLOUDSDK_CONFIG" ]; then
  echo "carry-persona-state: gcloud config directory $AXLE_CLOUDSDK_CONFIG does not exist (set AXLE_CLOUDSDK_CONFIG)" >&2
  exit 2
fi
export AXLE_CLOUDSDK_CONFIG
AXLE_KUBECONFIG="${AXLE_KUBECONFIG:-$HOME/.kube/axle-config}"
export AXLE_KUBECONFIG

# shellcheck source=lib/common.sh
. "$(dirname "$0")/lib/common.sh"
require_slug "$SLUG_ARG"
if [ "$SLUG" = hub ]; then AXLE_NS=hub; fi   # the hub gateway lives in namespace `hub`, not spoke-hub
need kubectl python3
# legacy.env may override the identities; check again after sourcing.
[ -d "$AXLE_CLOUDSDK_CONFIG" ] || die "gcloud config directory $AXLE_CLOUDSDK_CONFIG does not exist"
[ -f "$AXLE_KUBECONFIG" ] || die "Axle kubeconfig $AXLE_KUBECONFIG not found (set AXLE_KUBECONFIG)"
same_file() { python3 -c 'import os, sys; sys.exit(0 if os.path.realpath(sys.argv[1]) == os.path.realpath(sys.argv[2]) else 1)' "$1" "$2"; }
if [ -e "$LEGACY_KUBECONFIG" ] && same_file "$AXLE_KUBECONFIG" "$LEGACY_KUBECONFIG"; then
  die "AXLE_KUBECONFIG is the legacy kubeconfig ($LEGACY_KUBECONFIG); refusing"
fi
CARRY_PY="$LIB_DIR/carry_persona_state.py"
[ -f "$CARRY_PY" ] || die "missing $CARRY_PY"

TMPD=$(mktemp -d "${TMPDIR:-/tmp}/carry-persona-$SLUG-XXXXXX")
trap 'rm -rf "$TMPD"' EXIT
mkdir -p "$WORK/carry"
OUT_JSON="$WORK/carry/$TS.json"
log_file() { # log_file <file>: redacted, line by line, into the run log (stderr)
  [ -s "$1" ] || return 0
  redact <"$1" | while IFS= read -r l; do printf '[%s] remote: %s\n' "$(date -u +%H:%M:%SZ)" "$l"; done | tee -a "$LOG_FILE" >&2
}

if [ "$MODE" = carry ]; then
  step "BREAK-GLASS persona carry $FROM -> $TO in $AXLE_NS (apply=$APPLY, break-stale-lock=$BREAK_LOCK)"
else
  step "BREAK-GLASS park workspace/$PARK in $AXLE_NS (apply=$APPLY)"
fi

# ---- 1. the gateway pod: exactly one Running and Ready ------------------------------------------------------
rc=0
axle kubectl -n "$AXLE_NS" get pod -l axle.dev/component=gateway -o json </dev/null >"$TMPD/pods.json" 2>"$TMPD/pods.err" || rc=$?
log_file "$TMPD/pods.err"
[ "$rc" -eq 0 ] || die "kubectl get pod failed in $AXLE_NS (exit $rc)"
POD=$(python3 - "$TMPD/pods.json" <<'PY'
import json, sys
try:
    doc = json.load(open(sys.argv[1]))
except ValueError:
    sys.stderr.write("kubectl get pod did not return JSON\n"); sys.exit(1)
ready, other = [], 0
for p in doc.get("items", []):
    md, st = p.get("metadata", {}), p.get("status", {})
    if md.get("deletionTimestamp"):
        other += 1
        continue
    conds = {c.get("type"): c.get("status") for c in st.get("conditions", []) or []}
    if st.get("phase") == "Running" and conds.get("Ready") == "True":
        ready.append(md.get("name", ""))
    elif st.get("phase") in ("Pending", "Running", "Unknown"):
        other += 1
if len(ready) != 1 or other:
    sys.stderr.write("need exactly one Running and Ready gateway pod and no other live one; found %d ready, %d other\n"
                     % (len(ready), other))
    sys.exit(1)
print(ready[0])
PY
) || die "gateway pod check failed in $AXLE_NS (a directive or rollout in progress? wait for one Ready pod)"
log "gateway pod $POD"

# ---- 2. the live roster -----------------------------------------------------------------------------------
rc=0
axle kubectl -n "$AXLE_NS" exec "$POD" -c gateway -- openclaw agents list --json </dev/null >"$TMPD/agents.out" 2>"$TMPD/agents.err" || rc=$?
log_file "$TMPD/agents.err"
[ "$rc" -eq 0 ] || die "openclaw agents list failed (exit $rc)"
LIVE_CSV=$(python3 - "$TMPD/agents.out" <<'PY'
import json, re, sys
raw = open(sys.argv[1], encoding="utf-8", errors="replace").read()
try:
    doc = json.loads(raw)
except ValueError:
    # OpenClaw can print "[plugins] ..." log lines on stdout ahead of the JSON (redact-memory-sweep.sh).
    kept = [l for l in raw.splitlines() if not re.match(r"^\[[A-Za-z]", l)]
    try:
        doc = json.loads("\n".join(kept))
    except ValueError:
        sys.stderr.write("openclaw agents list --json did not return JSON\n"); sys.exit(1)
if not isinstance(doc, list):
    sys.stderr.write("openclaw agents list --json is not a JSON array\n"); sys.exit(1)
ids = []
for e in doc:
    i = e.get("id") if isinstance(e, dict) else None
    if not isinstance(i, str) or not re.match(r"^[A-Za-z0-9_.-]{1,64}$", i):
        sys.stderr.write("agents list entry without a usable id\n"); sys.exit(1)
    ids.append(i)
if not ids:
    sys.stderr.write("agents list is empty\n"); sys.exit(1)
print(",".join(sorted(set(ids))))
PY
) || die "could not read the live roster"
log "live agents: $LIVE_CSV"
GUARD_ID=$FROM
if [ "$MODE" = park ]; then GUARD_ID=$PARK; fi
case ",$LIVE_CSV," in
  *",$GUARD_ID,"*)
    log "ERROR: the live roster still names $GUARD_ID; remove it from the roster first (runbook order); nothing was run"
    exit 3 ;;
esac

# ---- 3. the carry (or park) inside the gateway container ----------------------------------------------------
if [ "$MODE" = carry ]; then
  ARGS=(--from "$FROM" --to "$TO" --live-agents "$LIVE_CSV")
else
  ARGS=(--park "$PARK" --live-agents "$LIVE_CSV")
fi
if [ "$APPLY" = 1 ]; then ARGS+=(--apply); fi
if [ "$MODE" = carry ] && [ "$BREAK_LOCK" = 1 ]; then ARGS+=(--break-stale-lock); fi
rc=0
axle kubectl -n "$AXLE_NS" exec -i "$POD" -c gateway -- python3 - "${ARGS[@]}" <"$CARRY_PY" >"$TMPD/carry.out" 2>"$TMPD/carry.err" || rc=$?
log_file "$TMPD/carry.err"
vrc=0
python3 - "$TMPD/carry.out" "$MODE" "$FROM" "$TO" "$PARK" "$APPLY" "$OUT_JSON" >"$TMPD/lines" 2>"$TMPD/validate.err" <<'PY' || vrc=$?
import json, os, sys
path, mode, frm, to, park, apply, out = sys.argv[1:]
raw = open(path, "rb").read()
if not raw.strip():
    sys.stderr.write("the carry script printed nothing on stdout\n"); sys.exit(1)
try:
    s = json.loads(raw.decode("utf-8"))
except ValueError:
    sys.stderr.write("the carry script's stdout is not the JSON summary (%d bytes)\n" % len(raw)); sys.exit(1)
want = {"mode": mode, "apply": apply == "1"}
if mode == "carry":
    want.update({"from": frm, "to": to})
else:
    want.update({"park": park})
if not isinstance(s, dict):
    sys.stderr.write("summary is not an object\n"); sys.exit(1)
bad = [k for k, v in want.items() if s.get(k) != v]
if bad or not isinstance(s.get("actions"), list) or not isinstance(s.get("counts"), dict):
    sys.stderr.write("summary does not match this run (fields: %s)\n" % (", ".join(bad) or "actions/counts")); sys.exit(1)
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(s, f, indent=2)
    f.write("\n")
for a in s["actions"]:
    parts = [str(a.get("op")), str(a.get("src") or "-"), "->", str(a.get("dst") or "-")]
    if a.get("bytes") is not None:
        parts.append("%sB" % a["bytes"])
    if a.get("sha8"):
        parts.append(a["sha8"])
    if a.get("reason"):
        parts.append("(%s)" % a["reason"])
    print(" ".join(parts))
print("status %s; counts %s" % (s.get("status"), json.dumps(s["counts"], sort_keys=True)))
if s.get("error"):
    print("error: %s" % s["error"])
PY
while IFS= read -r l; do log "$l"; done <"$TMPD/lines"
while IFS= read -r l; do log "ERROR: $l"; done <"$TMPD/validate.err"
if [ "$vrc" -ne 0 ]; then
  log "ERROR: the carry summary failed validation (see above); treat the run as unverified"
  if [ "$rc" -ne 0 ]; then exit "$rc"; fi
  exit 1
fi
log "summary: $OUT_JSON"
if [ "$rc" -ne 0 ]; then
  log "ERROR: the carry script exited $rc (3 precondition, 4 unsafe path, 5 I/O failure, 6 lock held)"
  if [ "$rc" -eq 6 ] && [ "$MODE" = carry ]; then
    log "if no other carry is running, the lock was left by a killed run: once it is older than 1 hour," \
        "re-run with --apply --break-stale-lock (it removes the lock and completes the carry)"
  elif [ "$rc" -eq 6 ]; then
    log "a carry lock under workspace/$PARK/legacy-*/ blocks the park. If no carry is running, clear it with the" \
        "carry itself once it is older than 1 hour (--from <old> --to $PARK --apply --break-stale-lock), then park"
  fi
  exit "$rc"
fi
if [ "$APPLY" = 1 ]; then
  log "applied. Re-run without --apply: every carried file must now show keep or adopt."
else
  log "dry-run only. Review the plan above, then re-run with --apply."
fi
