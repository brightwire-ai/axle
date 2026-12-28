"""File queued hub memory notes and uploads into the hub palace wing.

`memory-archive hub-notes file` lists:
  - `GET /api/hub/memory/notes?status=queued` (oldest first) -> room `notes`
  - `GET /api/hub/memory/uploads?status=queued` (oldest first) -> rooms `sessions`
    (`session-summary`) and `mirror` (`memory-file`)

Each item passes defense-in-depth secret scanning (`redact.py` + `gitleaks`, PRD
6.10.2 / R27) before writing through the pod's single-writer palace hub
(`mempalace_add_drawer`, PRD D14, HK-D11.3), is confirmed deterministically via
`mempalace_get_drawer` (falling back to search when needed), and is then marked
`filed` (or `dropped` with a short fixed reason).

Nothing here prints note/upload text, a drop reason's subject, or a token.
Summaries are counts and ids only.
"""

import json
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import UTC, datetime
from pathlib import Path

from .filer import cron_matches, minute_key, parse_cron
from .palace import PalaceHubError, hit_names_root, hit_room
from .scan import gitleaks_findings, redact_tree

DEFAULT_NOTES_WING = "hub-admin-assistant"
DEFAULT_NOTES_AGENT = "hub-admin-archive"
DEFAULT_NOTES_SCHEDULE = "0 4 * * 0"
DEFAULT_NOTES_POLL_SECONDS = 300
PAGE_LIMIT = 100
MAX_PAGES = 100
NOTE_ID_RE = re.compile(r"^note-[0-9a-f-]{36}$")
UPLOAD_ID_RE = re.compile(r"^upload-[0-9a-f-]{36}$")

# PRD hub-admin-kit 6.10.2: fact, rule and decision notes file in room `notes`.
KIND_ROOMS = {
    "fact": "notes",
    "rule": "notes",
    "decision": "notes",
}

# PRD hub-admin-kit 6.10.3: session summaries -> `sessions`, memory files -> `mirror`.
UPLOAD_KIND_ROOMS = {
    "session-summary": "sessions",
    "memory-file": "mirror",
}


class NotesApiError(RuntimeError):
    """A Control API failure. The message is the status only: the body can
    carry note text and is never kept."""

    def __init__(self, status):
        self.status = int(status)
        super().__init__(f"control api status {self.status}")


class SecretScanError(RuntimeError):
    """Scanner unavailable or failed. Fails closed: item stays queued."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise NotesApiError(code)


def _opener():
    return urllib.request.build_opener(_NoRedirect)


class NotesApi:
    """The filer's Control API client. The bearer is a header, never a log
    line and never a query parameter."""

    def __init__(self, base_url, token, timeout_s=30.0):
        if not base_url or not token:
            raise NotesApiError(0)
        self.base_url = str(base_url).rstrip("/")
        self.token = token
        self.timeout_s = timeout_s

    def _request(self, method, path, body=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        headers = {
            "authorization": f"Bearer {self.token}",
            "accept": "application/json",
        }
        if data is not None:
            headers["content-type"] = "application/json"
        request = urllib.request.Request(
            self.base_url + path, data=data, headers=headers, method=method
        )
        try:
            with _opener().open(request, timeout=self.timeout_s) as reply:
                raw = reply.read().decode("utf-8")
                parsed = json.loads(raw) if raw else {}
                return reply.status, parsed
        except NotesApiError:
            raise
        except urllib.error.HTTPError as exc:
            try:
                exc.read()
            except OSError:
                # The body is discarded. A short read still surfaces as the status.
                pass
            raise NotesApiError(exc.code) from None
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
            raise NotesApiError(0) from None

    def _list_pages(self, base_path, key):
        items = []
        after = None
        seen = set()
        for _ in range(MAX_PAGES):
            qs = f"status=queued&limit={PAGE_LIMIT}"
            if after:
                qs += "&after=" + urllib.parse.quote(after, safe="")
            status, body = self._request("GET", f"{base_path}?{qs}")
            if status != 200 or not isinstance(body, dict):
                raise NotesApiError(status)
            page = body.get(key)
            if not isinstance(page, list):
                raise NotesApiError(status)
            items.extend(page)
            nxt = body.get("next")
            if not nxt:
                return items
            if not isinstance(nxt, str) or nxt in seen:
                raise NotesApiError(0)
            seen.add(nxt)
            after = nxt
        raise NotesApiError(0)

    def list_queued(self):
        """Every queued note, oldest first, following `next`."""
        return self._list_pages("/api/hub/memory/notes", "notes")

    def list_queued_uploads(self):
        """Every queued upload, oldest first. Returns [] on 404/501 when
        running against a Control API that has not rolled out uploads yet."""
        try:
            return self._list_pages("/api/hub/memory/uploads", "uploads")
        except NotesApiError as exc:
            if exc.status in (404, 501):
                return []
            raise

    def mark_filed(self, note_id):
        return self._mark(f"/api/hub/memory/notes/{note_id}/filed", {})

    def mark_dropped(self, note_id, reason):
        return self._mark(
            f"/api/hub/memory/notes/{note_id}/dropped", {"reason": reason}
        )

    def mark_upload_filed(self, upload_id):
        return self._mark(f"/api/hub/memory/uploads/{upload_id}/filed", {})

    def mark_upload_dropped(self, upload_id, reason):
        return self._mark(
            f"/api/hub/memory/uploads/{upload_id}/dropped", {"reason": reason}
        )

    def _mark(self, path, body):
        """'ok', or 'gone' when the item is no longer queued (409)."""
        try:
            status, _parsed = self._request("POST", path, body)
        except NotesApiError as exc:
            if exc.status == 409:
                return "gone"
            raise
        if status != 200:
            raise NotesApiError(status)
        return "ok"


def scan_drawer_content(content, gitleaks_bin=None):
    """Defense-in-depth R27 check: redact.py + gitleaks over candidate drawer text.

    Returns 'clean' or 'secret'. Fails closed (raises SecretScanError) if either
    scanner is missing or errors so an unscanned item is never filed.
    """
    try:
        with tempfile.TemporaryDirectory(prefix="axle-mem-scan-") as tmp:
            candidate = Path(tmp) / "item.md"
            candidate.write_text(content, encoding="utf-8")
            redacted = redact_tree(tmp)
            if isinstance(redacted, dict) and int(redacted.get("redactions") or 0) > 0:
                return "secret"
            findings = gitleaks_findings(tmp, gitleaks_bin=gitleaks_bin)
            if findings:
                return "secret"
            return "clean"
    except Exception as exc:
        raise SecretScanError(f"secret scan failed: {type(exc).__name__}") from None


def room_for_kind(kind):
    return KIND_ROOMS.get(kind)


def room_for_upload_kind(kind):
    return UPLOAD_KIND_ROOMS.get(kind)


def render_note(note, room):
    """Stable drawer text. The note id is in it so a later search can confirm
    the drawer, and so a repeat hashes to the same drawer."""
    day = note.get("note_date")
    if not isinstance(day, str):
        day = ""
    return (
        f"note_id: {note['id']}\n"
        f"kind: {note['kind']}\n"
        f"room: {room}\n"
        f"source: {note['source'].strip()}\n"
        f"date: {day}\n"
        f"\n"
        f"{note['text'].strip()}\n"
    )


def render_upload(upload, room):
    """Stable drawer text for a distilled session summary or memory file."""
    day = upload.get("upload_date")
    if not isinstance(day, str):
        day = ""
    lines = [
        f"upload_id: {upload['id']}",
        f"kind: {upload['kind']}",
        f"room: {room}",
        f"harness: {upload['harness'].strip()}",
    ]
    if isinstance(upload.get("session_id8"), str) and upload["session_id8"].strip():
        lines.append(f"session: {upload['session_id8'].strip()}")
    if isinstance(upload.get("path"), str) and upload["path"].strip():
        lines.append(f"path: {upload['path'].strip()}")
    if isinstance(upload.get("workstation"), str) and upload["workstation"].strip():
        lines.append(f"workstation: {upload['workstation'].strip()}")
    lines.append(f"date: {day}")
    lines.append("")
    lines.append(upload["text"].strip())
    return "\n".join(lines) + "\n"


def classify_note(note):
    """('file', None), ('drop', reason), or ('skip', None).

    'skip' is a note this process cannot mark (no usable id). A drop reason
    is one of a fixed set of short phrases, never the note text.
    """
    if not isinstance(note, dict):
        return "skip", None
    note_id = note.get("id")
    if not isinstance(note_id, str) or not NOTE_ID_RE.fullmatch(note_id):
        return "skip", None
    text = note.get("text")
    source = note.get("source")
    kind = note.get("kind")
    if not isinstance(text, str) or not text.strip():
        return "drop", "empty text"
    if not isinstance(source, str) or not source.strip():
        return "drop", "empty source"
    if "\n" in source or "\r" in source:
        return "drop", "malformed source"
    room = room_for_kind(kind)
    if room is None:
        return "drop", "unknown kind"
    return "file", None


def classify_upload(upload):
    """('file', None), ('drop', reason), or ('skip', None) for queued uploads."""
    if not isinstance(upload, dict):
        return "skip", None
    upload_id = upload.get("id")
    if not isinstance(upload_id, str) or not UPLOAD_ID_RE.fullmatch(upload_id):
        return "skip", None
    text = upload.get("text")
    harness = upload.get("harness")
    kind = upload.get("kind")
    if not isinstance(text, str) or not text.strip():
        return "drop", "empty text"
    if (
        not isinstance(harness, str)
        or not harness.strip()
        or "\n" in harness
        or "\r" in harness
    ):
        return "drop", "malformed harness"
    room = room_for_upload_kind(kind)
    if room is None:
        return "drop", "unknown kind"
    return "file", None


def _confirmed(hits, item_id, room):
    for hit in hits:
        if not hit_names_root(hit, item_id):
            continue
        found = hit_room(hit)
        if found in ("", room):
            return True
    return False


def _confirm_drawer(palace, added, item_id, wing, room):
    """Prefer deterministic get_drawer(drawer_id); fall back to search when
    drawer_id or get_drawer is absent."""
    drawer_id = added.get("drawer_id") if isinstance(added, dict) else None
    if drawer_id and hasattr(palace, "get_drawer"):
        try:
            got = palace.get_drawer(drawer_id)
        except PalaceHubError:
            got = None
        if isinstance(got, dict) and got:
            found_room = hit_room(got)
            if found_room in ("", room):
                return True
    hits = palace.search(item_id, wing)
    return _confirmed(hits, item_id, room)


def _file_one(api, palace, note, wing, agent, scanner):
    """One note. Returns (outcome, reason). outcome is filed, dropped,
    skipped, or error. error leaves the note queued."""
    action, reason = classify_note(note)
    if action == "skip":
        return "skipped", None
    note_id = note["id"]
    if action == "drop":
        try:
            mark = api.mark_dropped(note_id, reason)
        except NotesApiError:
            return "error", None
        if mark == "gone":
            return "skipped", None
        return "dropped", reason
    room = room_for_kind(note["kind"])
    content = render_note(note, room)
    try:
        verdict = scanner(content)
    except SecretScanError:
        return "error", None
    if verdict != "clean":
        try:
            mark = api.mark_dropped(note_id, "secret scan")
        except NotesApiError:
            return "error", None
        if mark == "gone":
            return "skipped", None
        return "dropped", "secret scan"
    try:
        added = palace.add_drawer(
            wing,
            room,
            content,
            f"note/{note_id}",
            agent,
        )
        ok = _confirm_drawer(palace, added, note_id, wing, room)
    except PalaceHubError:
        return "error", None
    if not ok:
        return "error", None
    try:
        mark = api.mark_filed(note_id)
    except NotesApiError:
        return "error", None
    if mark == "gone":
        return "skipped", None
    return "filed", None


def _file_one_upload(api, palace, upload, wing, agent, scanner):
    """One queued upload (session-summary -> sessions, memory-file -> mirror)."""
    action, reason = classify_upload(upload)
    if action == "skip":
        return "skipped", None
    upload_id = upload["id"]
    if action == "drop":
        try:
            mark = api.mark_upload_dropped(upload_id, reason)
        except NotesApiError:
            return "error", None
        if mark == "gone":
            return "skipped", None
        return "dropped", reason
    room = room_for_upload_kind(upload["kind"])
    content = render_upload(upload, room)
    try:
        verdict = scanner(content)
    except SecretScanError:
        return "error", None
    if verdict != "clean":
        try:
            mark = api.mark_upload_dropped(upload_id, "secret scan")
        except NotesApiError:
            return "error", None
        if mark == "gone":
            return "skipped", None
        return "dropped", "secret scan"
    try:
        added = palace.add_drawer(
            wing,
            room,
            content,
            f"upload/{upload_id}",
            agent,
        )
        ok = _confirm_drawer(palace, added, upload_id, wing, room)
    except PalaceHubError:
        return "error", None
    if not ok:
        return "error", None
    try:
        mark = api.mark_upload_filed(upload_id)
    except NotesApiError:
        return "error", None
    if mark == "gone":
        return "skipped", None
    return "filed", None


def _empty_summary():
    return {
        "listed": 0,
        "filed": 0,
        "dropped": 0,
        "skipped": 0,
        "left_queued": 0,
        "errors": 0,
        "filed_ids": [],
        "dropped_ids": [],
        "left_queued_ids": [],
        "drop_reasons": {},
        "uploads_listed": 0,
        "uploads_filed": 0,
        "uploads_dropped": 0,
        "uploads_skipped": 0,
        "uploads_left_queued": 0,
        "uploads_filed_ids": [],
        "uploads_dropped_ids": [],
        "uploads_left_queued_ids": [],
    }


def run_notes_pass(
    api,
    palace,
    wing=DEFAULT_NOTES_WING,
    agent=DEFAULT_NOTES_AGENT,
    gitleaks_bin=None,
    scanner=None,
):
    """One pass over queued notes and (when supported) queued uploads.

    A per-item failure leaves that item queued and does not stop the rest.
    A list failure raises NotesApiError before any mark.
    """
    scan_fn = scanner or (
        lambda text: scan_drawer_content(text, gitleaks_bin=gitleaks_bin)
    )
    notes = api.list_queued()
    summary = _empty_summary()
    summary["listed"] = len(notes)
    reasons = {}
    for note in notes:
        outcome, reason = _file_one(api, palace, note, wing, agent, scan_fn)
        note_id = note.get("id") if isinstance(note, dict) else None
        safe_id = (
            note_id
            if isinstance(note_id, str) and NOTE_ID_RE.fullmatch(note_id)
            else None
        )
        if outcome == "filed" and safe_id:
            summary["filed_ids"].append(safe_id)
        elif outcome == "dropped" and safe_id:
            summary["dropped_ids"].append(safe_id)
            reasons[reason] = reasons.get(reason, 0) + 1
        elif outcome == "error" and safe_id:
            summary["left_queued_ids"].append(safe_id)
            summary["errors"] += 1
        elif outcome == "error":
            summary["errors"] += 1
        else:
            summary["skipped"] += 1
    summary["filed"] = len(summary["filed_ids"])
    summary["dropped"] = len(summary["dropped_ids"])
    summary["left_queued"] = len(summary["left_queued_ids"])

    if hasattr(api, "list_queued_uploads"):
        uploads = api.list_queued_uploads()
        summary["uploads_listed"] = len(uploads)
        for upload in uploads:
            outcome, reason = _file_one_upload(
                api, palace, upload, wing, agent, scan_fn
            )
            upload_id = upload.get("id") if isinstance(upload, dict) else None
            safe_id = (
                upload_id
                if isinstance(upload_id, str) and UPLOAD_ID_RE.fullmatch(upload_id)
                else None
            )
            if outcome == "filed" and safe_id:
                summary["uploads_filed_ids"].append(safe_id)
            elif outcome == "dropped" and safe_id:
                summary["uploads_dropped_ids"].append(safe_id)
                reasons[reason] = reasons.get(reason, 0) + 1
            elif outcome == "error" and safe_id:
                summary["uploads_left_queued_ids"].append(safe_id)
                summary["errors"] += 1
            elif outcome == "error":
                summary["errors"] += 1
            else:
                summary["uploads_skipped"] += 1
        summary["uploads_filed"] = len(summary["uploads_filed_ids"])
        summary["uploads_dropped"] = len(summary["uploads_dropped_ids"])
        summary["uploads_left_queued"] = len(summary["uploads_left_queued_ids"])

    summary["drop_reasons"] = reasons
    return summary


def run_notes_loop(
    api,
    palace,
    wing=DEFAULT_NOTES_WING,
    agent=DEFAULT_NOTES_AGENT,
    schedule=DEFAULT_NOTES_SCHEDULE,
    poll_seconds=DEFAULT_NOTES_POLL_SECONDS,
    gitleaks_bin=None,
    scanner=None,
    clock=time.time,
    sleep=time.sleep,
    log=print,
):
    """Poll the queue. Any queued note or upload is filed on that wake; the
    schedule also logs an empty pass so a quiet Sunday is visible. Content is
    never logged."""
    parsed = parse_cron(schedule)
    last_minute = None
    while True:
        moment = datetime.fromtimestamp(clock(), tz=UTC)
        key = minute_key(moment)
        scheduled = cron_matches(parsed, moment) and key != last_minute
        if scheduled:
            last_minute = key
        try:
            summary = run_notes_pass(
                api,
                palace,
                wing=wing,
                agent=agent,
                gitleaks_bin=gitleaks_bin,
                scanner=scanner,
            )
        except NotesApiError as exc:
            print(f"hub-notes file pass failed: {exc}", file=sys.stderr)
        else:
            if scheduled or summary["listed"] or summary["uploads_listed"]:
                log(json.dumps(summary, ensure_ascii=False, sort_keys=True))
        sleep(poll_seconds)
