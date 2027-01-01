"""File staged export runs into the palace wing, verify, record.

The hub gateway pod's filer container runs this (MP19.2, PRD decision D14):
the axle-hub chart's CronJob exports closed hub chat threads to the staging
prefix (memory_archive.exporter), and this pass, for every staged run:

  1. skips runs whose manifest is not there yet or was written seconds ago
     (the export may still be uploading) and runs already filed completely;
  2. mines each channel directory into the palace wing `hub-chat` with
     `mempalace mine <dir> --mode convos --wing hub-chat --agent
     hub-chat-archive` — forwarded to the pod's single writer, never direct
     (memory_archive.palace.MineForward);
  3. verifies every manifest row: `mempalace_search` with `wing: hub-chat` and
     the rootId must return a drawer that names the rootId;
  4. writes `filedAt` and `verified: true|false` back into the run's
     manifest.jsonl and appends one record to filed.jsonl at the prefix root
     (the record CA3 reads);
  5. deletes the staged run directory once every row is verified.

`mine` is idempotent ("skipped (already filed)"), so a pass that died between
mining and verification is safe to repeat: it re-mines nothing new and only
re-verifies rows still marked unverified.

The loop wakes on its schedule for the routine pass and, outside it, whenever
a ready run sits staged — the first backfill (several export runs at
--max-threads) files as fast as the runs appear instead of waiting a day each.
"""

import json
import shutil
import sys
import time
from datetime import UTC, datetime
from pathlib import Path

from .palace import hit_names_root
from .storage import manifest_target, resolve_under

DEFAULT_SCHEDULE = "30 5 * * *"
DEFAULT_POLL_SECONDS = 300
DEFAULT_STABLE_SECONDS = 900
MAX_ATTEMPTS = 3


# ---- five-field cron (minute hour dom month dow), UTC, like the sidecar's ----


def _parse_field(field, lo, hi):
    out = set()
    for part in field.split(","):
        part = part.strip()
        step = 1
        if "/" in part:
            part, _, step_s = part.partition("/")
            if not step_s.isdigit() or int(step_s) < 1:
                raise ValueError(f"invalid cron step: {field}")
            step = int(step_s)
        if part == "*":
            start, end = lo, hi
        elif "-" in part:
            first, _, last = part.partition("-")
            start, end = int(first), int(last)
        else:
            start = end = int(part)
            if step > 1:
                end = hi  # "5/10": every 10 from 5 to the field maximum
        if start < lo or end > hi or start > end:
            raise ValueError(f"cron field out of range: {field}")
        out.update(range(start, end + 1, step))
    return out


def parse_cron(expr):
    fields = expr.strip().split()
    if len(fields) != 5:
        raise ValueError(f"cron expression must have 5 fields: {expr}")
    return {
        "minute": _parse_field(fields[0], 0, 59),
        "hour": _parse_field(fields[1], 0, 23),
        "dom": _parse_field(fields[2], 1, 31),
        "month": _parse_field(fields[3], 1, 12),
        "dow": _parse_field(fields[4], 0, 7),
    }


def cron_matches(parsed, moment):
    """True when the UTC minute of `moment` (a datetime) matches."""
    dow = (
        0 if moment.weekday() == 6 else moment.weekday() + 1
    )  # cron: 0 and 7 are Sunday
    return (
        moment.minute in parsed["minute"]
        and moment.hour in parsed["hour"]
        and moment.day in parsed["dom"]
        and moment.month in parsed["month"]
        and (dow in parsed["dow"] or (dow == 0 and 7 in parsed["dow"]))
    )


def minute_key(moment):
    return moment.strftime("%Y-%m-%dT%H:%M")


def _iso(now_ms):
    return (
        datetime.fromtimestamp(now_ms / 1000, tz=UTC).isoformat().replace("+00:00", "Z")
    )


# ---- one filing pass ----


def _run_state(filed_records, runid):
    records = [r for r in filed_records if r.get("run") == runid]
    complete = any(r.get("complete") for r in records)
    last = records[-1] if records else None
    attempts = int(last.get("attempts", 0)) if last else 0
    return complete, attempts


def _ready(out, runid, stable_seconds, now_s, filed_records):
    complete, attempts = _run_state(filed_records, runid)
    if complete or attempts >= MAX_ATTEMPTS:
        return False
    age = out.run_age_seconds(runid, now_s)
    return age is not None and age >= stable_seconds


def file_run(
    out,
    hub,
    mine,
    work_dir,
    runid,
    stable_seconds=DEFAULT_STABLE_SECONDS,
    now_ms=None,
    filed_records=None,
):
    """File one staged run; None when the run is not ready (no manifest yet, or
    not stable, or already complete, or past the attempt bound)."""
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    now_s = now_ms / 1000
    filed_records = out.read_filed() if filed_records is None else filed_records
    complete, attempts = _run_state(filed_records, runid)
    if complete or attempts >= MAX_ATTEMPTS:
        return None
    age = out.run_age_seconds(runid, now_s)
    if age is None or age < stable_seconds:
        return None  # still uploading, or the export failed before the manifest
    rows = out.read_manifest(runid)
    if rows is None or not rows:
        return None

    run_dir = out.materialize(runid, rows, work_dir)
    run_root = Path(run_dir).resolve()

    # One mine per channel directory: the run dir also holds manifest.jsonl,
    # which is not a session file, so mining stops one level above it.
    channel_dirs = set()
    for row in rows:
        target = manifest_target(run_root, runid, row.get("file"))
        relative = target.relative_to(run_root)
        channel = relative.parts[0] if relative.parts else ""
        if not channel:
            raise ValueError("manifest file entry is invalid")
        channel_dirs.add(resolve_under(run_root, channel))
    for channel_dir in sorted(channel_dirs):
        mine.mine(channel_dir)

    unverified = []
    for row in rows:
        if row.get("verified"):
            continue
        hits = hub.search(row["rootId"], mine.wing)
        row["verified"] = any(hit_names_root(hit, row["rootId"]) for hit in hits)
        row["filedAt"] = _iso(now_ms)
        if not row["verified"]:
            unverified.append(row["rootId"])

    out.write_manifest(runid, rows)
    record = {
        "run": runid,
        "filedAt": _iso(now_ms),
        "wing": mine.wing,
        "agent": mine.agent,
        "rows": len(rows),
        "verified": len(rows) - len(unverified),
        "unverified": unverified,
        "complete": not unverified,
        "attempts": attempts + 1,
    }
    out.append_filed(record)
    if record["complete"]:
        out.delete_run(runid)
        # Remove the materialized copy only when it is one we downloaded into
        # the filer's work dir (a local staging prefix owns its files).
        work_path = Path(work_dir)
        if run_dir != work_path and work_path in run_dir.parents:
            shutil.rmtree(run_dir, ignore_errors=True)
    return record


def run_filing(
    out, hub, mine, work_dir, stable_seconds=DEFAULT_STABLE_SECONDS, now_ms=None
):
    """One pass over the staging prefix; returns the records written."""
    records = []
    filed_records = out.read_filed()
    for runid in out.list_runs():
        try:
            record = file_run(
                out,
                hub,
                mine,
                work_dir,
                runid,
                stable_seconds=stable_seconds,
                now_ms=now_ms,
                filed_records=filed_records,
            )
        except Exception as exc:  # a failing run must not stop the others
            record = {
                "run": runid,
                "filedAt": _iso(now_ms or time.time() * 1000),
                "error": str(exc)[:500],
                "complete": False,
                "attempts": _run_state(filed_records, runid)[1] + 1,
            }
            out.append_filed(record)
        if record is not None:
            filed_records.append(record)
            records.append(record)
    return {"runs": records, "filed": sum(1 for r in records if r.get("complete"))}


# ---- the loop the filer container runs ----


def _pass_due(out, schedule, last_minute, now_ms, stable_seconds):
    moment = datetime.fromtimestamp(now_ms / 1000, tz=UTC)
    key = minute_key(moment)
    if cron_matches(schedule, moment) and key != last_minute:
        return True, key
    now_s = now_ms / 1000
    filed_records = out.read_filed()
    if any(
        _ready(out, r, stable_seconds, now_s, filed_records) for r in out.list_runs()
    ):
        return True, key
    return False, key


def run_loop(
    out,
    hub,
    mine,
    work_dir,
    schedule=DEFAULT_SCHEDULE,
    poll_seconds=DEFAULT_POLL_SECONDS,
    stable_seconds=DEFAULT_STABLE_SECONDS,
    clock=time.time,
    sleep=time.sleep,
    log=print,
):
    """Wake on the schedule (routine pass) or when a ready run is staged
    (backfill catch-up); one filing pass per wake."""
    parsed = parse_cron(schedule)
    last_minute = None
    while True:
        now_ms = int(clock() * 1000)
        due, key = _pass_due(out, parsed, last_minute, now_ms, stable_seconds)
        if due:
            last_minute = key
            try:
                summary = run_filing(
                    out,
                    hub,
                    mine,
                    work_dir,
                    stable_seconds=stable_seconds,
                    now_ms=now_ms,
                )
                log(json.dumps(summary, ensure_ascii=False, sort_keys=True))
            except Exception as exc:
                print(f"hub-chat file pass failed: {exc}", file=sys.stderr)
        sleep(poll_seconds)
