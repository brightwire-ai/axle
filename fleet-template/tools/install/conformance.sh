#!/usr/bin/env bash
# conformance.sh [<check>...]  The axle-conformance suite of the release (plan unit A15) against this installation:
# report.md plus the run notes of report.json (schemas/conformance-report.v1.json `notes`, printed under the table when
# report.md does not carry them already) becomes the job summary and docs/install/<UTC date>-<run>.md; report.json stays
# in $RUN/conformance. Named checks narrow the install profile (the ephemeral CI install skips Teams, Entra sign-in and
# model checks). The suite runs with no person's credential: AXLE_OPERATOR_TOKEN and AXLE_CONFORMANCE_LOGIN_* are
# removed from its environment, so hub-conversation SKIPs (ADR-010; a hub admin runs the spoke-acceptance skill after
# the install). Exit status is the suite's (0 = no check FAILed).
. "$(dirname "$0")/lib.sh"
CONFORMANCE="${CONFORMANCE:-$AXLE/tools/conformance/run.py}"
[ -f "$CONFORMANCE" ] || die "tools/axle/tools/conformance is not in this release (plan unit A15); re-render the fleet from a release that has it"
args=(--provider azure --fleet "$FLEET" --report "$RUN/conformance" --profile install --azure-prefix "$(meta namePrefix)")
for c in "$@"; do
  [[ "$c" =~ ^[a-z][a-z0-9-]*$ ]] || die "bad check name: $c"
  args+=(--check "$c")
done
rc=0
env -u AXLE_OPERATOR_TOKEN -u AXLE_CONFORMANCE_LOGIN_REALM -u AXLE_CONFORMANCE_LOGIN_CLIENT_ID -u AXLE_CONFORMANCE_LOGIN_USERNAME \
  -u AXLE_CONFORMANCE_LOGIN_PASSWORD -u AXLE_CONFORMANCE_LOGIN_CLIENT_SECRET python3 "$CONFORMANCE" "${args[@]}" >&2 || rc=$?
[ -f "$RUN/conformance/report.md" ] || die "the conformance suite wrote no report (exit $rc)"
[ -f "$RUN/conformance/report.json" ] || die "the conformance suite wrote no report.json (exit $rc)"
python3 - "$RUN/conformance/report.md" "$RUN/conformance/report.json" "$rc" > "$RUN/conformance/summary.md" <<'PY' ||
import json, sys
md_path, json_path, rc = sys.argv[1], sys.argv[2], int(sys.argv[3])
with open(md_path, encoding="utf-8") as f:
    md = f.read()
with open(json_path, encoding="utf-8") as f:
    doc = json.load(f)
if doc.get("schema") != "conformance-report.v1":
    sys.exit(f"report.json is not conformance-report.v1 (schema {doc.get('schema')!r})")
notes = doc.get("notes")
if not isinstance(notes, list) or not all(isinstance(n, str) for n in notes):
    sys.exit("report.json notes must be a list of strings (schemas/conformance-report.v1.json)")
ok = (doc.get("summary") or {}).get("ok")
if not isinstance(ok, bool):
    sys.exit("report.json summary.ok must be true or false")
if ok != (rc == 0):
    print(f"conformance: report.json summary.ok is {ok} but the suite exited {rc}", file=sys.stderr)
sys.stdout.write(md if md.endswith("\n") else md + "\n")
missing = [n for n in notes if n.strip() and n not in md]
if missing:
    sys.stdout.write("\n**Notes**\n\n" + "".join(f"> {n}\n" for n in missing))
PY
  die "report.json is not a conformance-report.v1 report"
summary < "$RUN/conformance/summary.md"
mkdir -p "$FLEET/docs/install"
out="docs/install/$(date -u +%Y-%m-%d)-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}.md"
{
  echo "<!-- install workflow run ${GITHUB_SERVER_URL:-}/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-local}, release $(meta release) -->"
  cat "$RUN/conformance/summary.md"
} > "$FLEET/$out"
echo "$out" > "$RUN/report-path"
log "conformance exit $rc; report $out"
exit "$rc"
