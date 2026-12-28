#!/usr/bin/env bash
# Build and optionally publish a redacted [hub-agent] ## Report after testbed verification (#1908).
# Reads meta release + $RUN/conformance/report.json (when present), writes $RUN/testbed-report.md and job summary,
# and comments on $AXLE_TESTBED_REPORT_REPO#$AXLE_TESTBED_REPORT_ISSUE when configured with GH_TOKEN.
. "$(dirname "$0")/lib.sh"

release=$(meta release)
report_repo="${AXLE_TESTBED_REPORT_REPO:-}"
report_issue="${AXLE_TESTBED_REPORT_ISSUE:-}"
wait_outcome="${WAIT_OUTCOME:-unknown}"
conformance_outcome="${CONFORMANCE_OUTCOME:-unknown}"

export RELEASE_VALUE="$release" REPORT_REPO="$report_repo" REPORT_ISSUE="$report_issue"
export WAIT_OUTCOME="$wait_outcome" CONFORMANCE_OUTCOME="$conformance_outcome"
export CONFORMANCE_JSON="$RUN/conformance/report.json"

python3 - <<'PY' > "$RUN/testbed-report.md"
import json
import os
import re
from pathlib import Path

release = os.environ["RELEASE_VALUE"]
repo = os.environ.get("REPORT_REPO", "").strip()
issue = os.environ.get("REPORT_ISSUE", "").strip()
wait_out = os.environ.get("WAIT_OUTCOME", "unknown").strip()
conf_out = os.environ.get("CONFORMANCE_OUTCOME", "unknown").strip()
conf_path = Path(os.environ["CONFORMANCE_JSON"])

checked = []
failed = []
skipped = []
conf_ok = None

if conf_path.is_file():
    doc = json.loads(conf_path.read_text(encoding="utf-8"))
    summary = doc.get("summary") or {}
    if isinstance(summary.get("ok"), bool):
        conf_ok = summary["ok"]
    checks = doc.get("checks") or []
    for c in checks:
        name = re.sub(r"[^A-Za-z0-9_.:/-]+", "-", str(c.get("name") or "check"))
        status = str(c.get("status") or "").strip().upper()
        if status in ("FAIL", "ERROR", "FAILED"):
            failed.append(f"- {name}: fail")
        elif status in ("SKIP", "SKIPPED"):
            skipped.append(f"- {name}: skipped")
        else:
            checked.append(f"- {name}: pass")

passed = wait_out == "success" and conf_out == "success" and (conf_ok is not False)
result = "pass" if passed else "fail"
subject = f"https://github.com/{repo}/issues/{issue}" if repo and issue else "standing testbed issue"

if not checked:
    checked.append(f"- argocd sync and health wait: {wait_out}")
if not passed and not failed:
    failed.append(f"- post-adoption check failed (wait={wait_out}, conformance={conf_out})")
if not failed:
    failed.append("- none")
if not skipped:
    skipped.append("- operator-gated checks skipped per profile (no person credential)")

lines = [
    "[hub-agent]",
    "",
    "## Report",
    "deployment: the testbed deployment",
    f"subject: {subject}",
    f"build: {release}",
    f"result: {result}",
    "",
    "### Checked",
    *checked[:25],
    "",
    "### Failed",
    *failed[:25],
    "",
    "### Not checked",
    *skipped[:25],
]
print("\n".join(lines))
PY

summary < "$RUN/testbed-report.md"

if [ -n "$report_repo" ] && [ -n "$report_issue" ] && [ -n "${GH_TOKEN:-}" ]; then
  gh issue comment "$report_issue" --repo "$report_repo" --body-file "$RUN/testbed-report.md" > /dev/null ||
    die "posting testbed report to ${report_repo}#${report_issue} failed"
  log "posted testbed report to ${report_repo}#${report_issue}"
else
  log "wrote testbed report locally ($RUN/testbed-report.md); remote posting unconfigured"
fi
