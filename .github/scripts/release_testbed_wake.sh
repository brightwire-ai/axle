#!/usr/bin/env bash
# Opt-in event-driven wake for testbed adoption after releases:main is published (#1908).
# No-ops cleanly when AXLE_TESTBED_DISPATCH_REPO or AXLE_TESTBED_DISPATCH_TOKEN is unset,
# or when the testbed is outside its weekday awake window (default Mon 04:30 - Fri 21:00 America/Chicago).
set -euo pipefail

manifest="${1:-${RUNNER_TEMP:-/tmp}/release.json}"
repo="${AXLE_TESTBED_DISPATCH_REPO:-}"
token="${AXLE_TESTBED_DISPATCH_TOKEN:-}"
tz_name="${AXLE_TESTBED_TZ:-America/Chicago}"

if [ -z "$repo" ] || [ -z "$token" ]; then
  echo "testbed wake skipped (AXLE_TESTBED_DISPATCH_REPO or AXLE_TESTBED_DISPATCH_TOKEN unset)"
  exit 0
fi

export MANIFEST_PATH="$manifest" TZ_NAME="$tz_name"
python3 - <<'PY'
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

tz = ZoneInfo(os.environ.get("TZ_NAME") or "America/Chicago")
now_epoch = os.environ.get("AXLE_TESTBED_NOW_EPOCH", "").strip()
if now_epoch:
    now = datetime.fromtimestamp(int(now_epoch), tz=timezone.utc).astimezone(tz)
else:
    now = datetime.now(tz=timezone.utc).astimezone(tz)

weekday = now.weekday()  # Mon=0 .. Sun=6
hhmm = now.hour * 60 + now.minute
awake = (
    (weekday == 0 and hhmm >= 4 * 60 + 30)
    or (1 <= weekday <= 3)
    or (weekday == 4 and hhmm < 21 * 60)
)
if not awake:
    print(f"testbed wake deferred outside awake window ({now.isoformat()}); weekday cron will catch up")
    sys.exit(0)

version = os.environ.get("RELEASE_VERSION", "").strip()
commit = os.environ.get("GITHUB_SHA", "").strip()
manifest_path = Path(os.environ["MANIFEST_PATH"])
if manifest_path.is_file():
    doc = json.loads(manifest_path.read_text(encoding="utf-8"))
    version = version or str(doc.get("version") or "")
    commit = commit or str(doc.get("commit") or "")

repo = os.environ["AXLE_TESTBED_DISPATCH_REPO"].strip()
token = os.environ["AXLE_TESTBED_DISPATCH_TOKEN"].strip()
api_url = os.environ.get("GITHUB_API_URL", "https://api.github.com").rstrip("/")
payload = json.dumps(
    {
        "event_type": "axle-release-main",
        "client_payload": {"version": version, "commit": commit},
    }
).encode("utf-8")

req = urllib.request.Request(
    f"{api_url}/repos/{repo}/dispatches",
    data=payload,
    method="POST",
    headers={
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "axle-testbed-wake",
    },
)
try:
    with urllib.request.urlopen(req, timeout=20) as resp:
        if resp.status not in (200, 201, 204):
            print(f"::warning::testbed wake returned unexpected HTTP {resp.status}", file=sys.stderr)
except urllib.error.HTTPError as exc:
    print(f"::warning::testbed wake HTTP {exc.code} (weekday cron remains active)", file=sys.stderr)
    sys.exit(0)
print(f"dispatched axle-release-main to {repo} for {version or 'main'}")
PY
