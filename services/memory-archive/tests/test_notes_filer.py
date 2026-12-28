"""hub-notes file: list queued notes, file each through the palace hub, mark.

The palace double is the single writer the filer calls (mempalace_add_drawer).
A repeat of the same content does not add a drawer. Note text and tokens never
appear in a summary or an error string.
"""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote

from memory_archive.notes import (
    DEFAULT_NOTES_AGENT,
    DEFAULT_NOTES_WING,
    NotesApi,
    NotesApiError,
    SecretScanError,
    run_notes_loop,
    run_notes_pass,
)
from memory_archive.palace import PalaceHub

NOTE_A = "note-11111111-1111-1111-1111-111111111111"
NOTE_B = "note-22222222-2222-2222-2222-222222222222"
UPLOAD_A = "upload-33333333-3333-3333-3333-333333333333"
UPLOAD_B = "upload-44444444-4444-4444-4444-444444444444"
PHRASE = "distinctive-note-phrase"
TOKEN = "distinctive-token-value"


def note(note_id=NOTE_A, **kw):
    base = {
        "id": note_id,
        "kind": "fact",
        "text": PHRASE,
        "source": "card 123",
        "note_date": "2026-12-11",
        "created_at": "2026-12-11T00:00:00.000Z",
    }
    base.update(kw)
    return base


class FakePalace:
    """add_drawer is idempotent on (wing, room, content), the real hub's rule."""

    def __init__(self, find=True):
        self.drawers = []
        self.find = find
        self.writes = 0

    def add_drawer(self, wing, room, content, source_file, added_by):
        self.writes += 1
        for drawer in self.drawers:
            if (
                drawer["wing"] == wing
                and drawer["room"] == room
                and drawer["content"] == content
            ):
                return {
                    "success": True,
                    "reason": "already_exists",
                    "drawer_id": drawer["id"],
                }
        drawer = {
            "id": f"d{len(self.drawers) + 1}",
            "wing": wing,
            "room": room,
            "content": content,
            "source_file": source_file,
            "added_by": added_by,
        }
        self.drawers.append(drawer)
        return {
            "success": True,
            "drawer_id": drawer["id"],
            "wing": wing,
            "room": room,
        }

    def search(self, query, wing, limit=10):
        if not self.find:
            return []
        hits = []
        for drawer in self.drawers:
            if drawer["wing"] == wing and query in drawer["content"]:
                hits.append(
                    {
                        "drawer_id": drawer["id"],
                        "room": drawer["room"],
                        "text": drawer["content"],
                        "wing": wing,
                    }
                )
        return hits[:limit]


class FakeApi:
    def __init__(self, notes, fail_list=False, fail_mark=False):
        self.notes = list(notes)
        self.fail_list = fail_list
        self.fail_mark = fail_mark
        self.status = {}
        self.drops = []
        for item in self.notes:
            if isinstance(item, dict) and isinstance(item.get("id"), str):
                self.status[item["id"]] = "queued"

    def list_queued(self):
        if self.fail_list:
            raise NotesApiError(503)
        queued = []
        for item in self.notes:
            if not isinstance(item, dict):
                continue
            if self.status.get(item.get("id")) == "queued":
                queued.append(item)
        return queued

    def mark_filed(self, note_id):
        if self.fail_mark:
            raise NotesApiError(503)
        if self.status.get(note_id) != "queued":
            raise NotesApiError(409)
        self.status[note_id] = "filed"
        return "ok"

    def mark_dropped(self, note_id, reason):
        if self.fail_mark:
            raise NotesApiError(503)
        if self.status.get(note_id) != "queued":
            raise NotesApiError(409)
        self.status[note_id] = "dropped"
        self.drops.append((note_id, reason))
        return "ok"


def _blob(summary):
    return json.dumps(summary, sort_keys=True)


def test_list_file_mark_filed_into_the_notes_room():
    api = FakeApi([note(), note(NOTE_B, kind="decision", text="shipped the filer")])
    palace = FakePalace()
    summary = run_notes_pass(api, palace)
    assert summary["listed"] == 2
    assert summary["filed"] == 2
    assert summary["filed_ids"] == [NOTE_A, NOTE_B]
    assert summary["errors"] == 0
    assert api.status[NOTE_A] == "filed"
    assert api.status[NOTE_B] == "filed"
    assert len(palace.drawers) == 2
    assert {d["room"] for d in palace.drawers} == {"notes"}
    assert {d["wing"] for d in palace.drawers} == {DEFAULT_NOTES_WING}
    assert {d["added_by"] for d in palace.drawers} == {DEFAULT_NOTES_AGENT}
    assert [d["source_file"] for d in palace.drawers] == [
        f"note/{NOTE_A}",
        f"note/{NOTE_B}",
    ]
    assert PHRASE in palace.drawers[0]["content"]
    assert PHRASE not in _blob(summary)
    assert TOKEN not in _blob(summary)


def test_repeat_while_still_queued_does_not_duplicate_the_drawer():
    api = FakeApi([note()], fail_mark=True)
    palace = FakePalace()
    first = run_notes_pass(api, palace)
    assert first["filed"] == 0
    assert first["left_queued"] == 1
    assert first["left_queued_ids"] == [NOTE_A]
    assert api.status[NOTE_A] == "queued"
    assert len(palace.drawers) == 1
    api.fail_mark = False
    second = run_notes_pass(api, palace)
    assert second["filed"] == 1
    assert second["filed_ids"] == [NOTE_A]
    assert len(palace.drawers) == 1
    assert palace.writes == 2
    assert palace.drawers[0]["id"] == "d1"
    third = run_notes_pass(api, palace)
    assert third["listed"] == 0
    assert len(palace.drawers) == 1
    assert PHRASE not in _blob(first) + _blob(second) + _blob(third)


def test_empty_and_unknown_notes_are_dropped_and_not_filed():
    empty = note(text="  ")
    unknown = note(NOTE_B, kind="session")
    bad_id = note(note_id="not-a-note", text="")
    api = FakeApi([empty, unknown, bad_id])
    palace = FakePalace()
    summary = run_notes_pass(api, palace)
    assert summary["filed"] == 0
    assert palace.drawers == []
    assert summary["dropped_ids"] == [NOTE_A, NOTE_B]
    assert api.drops == [(NOTE_A, "empty text"), (NOTE_B, "unknown kind")]
    assert api.status[NOTE_A] == "dropped"
    assert api.status[NOTE_B] == "dropped"
    assert api.status["not-a-note"] == "queued"
    assert summary["skipped"] == 1
    assert summary["drop_reasons"] == {"empty text": 1, "unknown kind": 1}
    assert PHRASE not in _blob(summary)
    assert "not-a-note" not in _blob(summary)


def test_rule_notes_file_in_room_notes():
    api = FakeApi([note(kind="rule", text="a standing rule stays a pull request")])
    palace = FakePalace()
    summary = run_notes_pass(api, palace)
    assert summary["filed_ids"] == [NOTE_A]
    assert palace.drawers[0]["room"] == "notes"


def test_api_error_on_mark_leaves_the_note_queued():
    api = FakeApi([note()], fail_mark=True)
    palace = FakePalace()
    summary = run_notes_pass(api, palace)
    assert summary["filed"] == 0
    assert summary["errors"] == 1
    assert summary["left_queued_ids"] == [NOTE_A]
    assert api.status[NOTE_A] == "queued"
    assert len(palace.drawers) == 1


def test_api_error_on_list_marks_nothing():
    api = FakeApi([note()], fail_list=True)
    palace = FakePalace()
    try:
        run_notes_pass(api, palace)
    except NotesApiError as exc:
        assert exc.status == 503
        assert PHRASE not in str(exc)
    else:
        raise AssertionError("list failure must raise")
    assert api.status[NOTE_A] == "queued"
    assert palace.drawers == []


def test_search_miss_leaves_the_note_queued():
    api = FakeApi([note()])
    palace = FakePalace(find=False)
    summary = run_notes_pass(api, palace)
    assert summary["filed"] == 0
    assert summary["left_queued_ids"] == [NOTE_A]
    assert api.status[NOTE_A] == "queued"
    assert len(palace.drawers) == 1


def test_loop_logs_counts_not_text():
    api = FakeApi([note()])
    palace = FakePalace()
    logged = []

    def stop(_seconds):
        raise RuntimeError("stop")

    try:
        run_notes_loop(api, palace, sleep=stop, log=logged.append, clock=lambda: 0)
    except RuntimeError as exc:
        assert str(exc) == "stop"
    else:
        raise AssertionError("the loop must sleep")
    assert len(logged) == 1
    assert PHRASE not in logged[0]
    assert TOKEN not in logged[0]
    body = json.loads(logged[0])
    assert body["filed_ids"] == [NOTE_A]


class _Handler(BaseHTTPRequestHandler):
    pages = {}
    seen = {}

    def do_GET(self):
        _Handler.seen["auth"] = self.headers.get("authorization")
        _Handler.seen["path"] = self.path
        query = self.path.split("?", 1)[-1]
        after = None
        for part in query.split("&"):
            if part.startswith("after="):
                after = unquote(part[6:])
        body = _Handler.pages.get(after)
        if body is None:
            self._send(400, {"error": PHRASE})
            return
        self._send(200, body)

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length)
        _Handler.seen["post_path"] = self.path
        _Handler.seen["post_body"] = raw
        self._send(503, {"error": PHRASE, "token": TOKEN})

    def _send(self, status, body):
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        return


def test_client_pages_and_hides_bodies():
    _Handler.pages = {
        None: {"notes": [note()], "next": NOTE_A},
        NOTE_A: {"notes": [note(NOTE_B, kind="rule")], "next": None},
    }
    _Handler.seen = {}
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        api = NotesApi(f"http://127.0.0.1:{port}", TOKEN)
        listed = api.list_queued()
        assert [item["id"] for item in listed] == [NOTE_A, NOTE_B]
        assert _Handler.seen["auth"] == f"Bearer {TOKEN}"
        try:
            api.mark_filed(NOTE_A)
        except NotesApiError as exc:
            assert exc.status == 503
            assert PHRASE not in str(exc)
            assert TOKEN not in str(exc)
        else:
            raise AssertionError("503 must raise")
        assert _Handler.seen["post_path"] == f"/api/hub/memory/notes/{NOTE_A}/filed"
    finally:
        server.shutdown()
        server.server_close()


def test_secret_scan_drops_leaked_note_and_fails_closed_on_scanner_error():
    leaked = note(
        NOTE_A,
        text="accidentally pasted ghp_123456789012345678901234567890 here",
    )
    api = FakeApi([leaked])
    palace = FakePalace()
    summary = run_notes_pass(api, palace)
    assert summary["filed"] == 0
    assert summary["dropped_ids"] == [NOTE_A]
    assert summary["drop_reasons"] == {"secret scan": 1}
    assert palace.writes == 0
    assert api.drops == [(NOTE_A, "secret scan")]

    # Fail closed if scanner raises SecretScanError: item stays queued, nothing written
    api2 = FakeApi([note(NOTE_B)])
    palace2 = FakePalace()

    def broken(_content):
        raise SecretScanError("missing scanner")

    summary2 = run_notes_pass(api2, palace2, scanner=broken)
    assert summary2["filed"] == 0
    assert summary2["left_queued_ids"] == [NOTE_B]
    assert palace2.writes == 0
    assert api2.status[NOTE_B] == "queued"


def test_deterministic_get_drawer_confirmation_when_search_returns_empty():
    class GetDrawerPalace(FakePalace):
        def get_drawer(self, drawer_id):
            for d in self.drawers:
                if d["id"] == drawer_id:
                    return {"drawer_id": d["id"], "room": d["room"], "wing": d["wing"]}
            return {}

    api = FakeApi([note(NOTE_A)])
    palace = GetDrawerPalace(find=False)  # search returns [], get_drawer confirms
    summary = run_notes_pass(api, palace)
    assert summary["filed_ids"] == [NOTE_A]
    assert api.status[NOTE_A] == "filed"


def test_uploads_filed_into_sessions_and_mirror_rooms():
    class UploadFakeApi(FakeApi):
        def __init__(self, notes, uploads):
            super().__init__(notes)
            self.uploads = list(uploads)
            self.upload_status = {u["id"]: "queued" for u in uploads}
            self.upload_drops = []

        def list_queued_uploads(self):
            return [
                u for u in self.uploads if self.upload_status.get(u["id"]) == "queued"
            ]

        def mark_upload_filed(self, upload_id):
            self.upload_status[upload_id] = "filed"
            return "ok"

        def mark_upload_dropped(self, upload_id, reason):
            self.upload_status[upload_id] = "dropped"
            self.upload_drops.append((upload_id, reason))
            return "ok"

    uploads = [
        {
            "id": UPLOAD_A,
            "kind": "session-summary",
            "harness": "codex",
            "session_id8": "codex-01",
            "upload_date": "2026-12-11",
            "text": "Decisions: expose hub_memory_kg over MCP.",
        },
        {
            "id": UPLOAD_B,
            "kind": "memory-file",
            "harness": "claude-code",
            "path": "memory/ops.md",
            "workstation": "mac-studio",
            "upload_date": "2026-12-11",
            "text": "Rule: always pin digests.",
        },
    ]
    api = UploadFakeApi([], uploads)
    palace = FakePalace()
    summary = run_notes_pass(api, palace)
    assert summary["uploads_listed"] == 2
    assert summary["uploads_filed_ids"] == [UPLOAD_A, UPLOAD_B]
    assert api.upload_status == {UPLOAD_A: "filed", UPLOAD_B: "filed"}
    by_source = {d["source_file"]: d for d in palace.drawers}
    assert by_source[f"upload/{UPLOAD_A}"]["room"] == "sessions"
    assert by_source[f"upload/{UPLOAD_A}"]["wing"] == DEFAULT_NOTES_WING
    assert by_source[f"upload/{UPLOAD_A}"]["added_by"] == DEFAULT_NOTES_AGENT
    assert by_source[f"upload/{UPLOAD_B}"]["room"] == "mirror"


def test_palace_hub_recovers_after_server_restart():
    state = {"epoch": 1, "inits": 0, "calls": 0}

    class RestartingHubHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("content-length") or 0)
            req = json.loads(self.rfile.read(length).decode("utf-8"))
            method = req.get("method")
            if method == "initialize":
                state["inits"] += 1
                sid = f"sess-epoch-{state['epoch']}"
                self._send(200, {"jsonrpc": "2.0", "id": req["id"], "result": {}}, sid)
                return
            if method == "notifications/initialized":
                self._send(202, {}, None)
                return
            if method == "tools/call":
                state["calls"] += 1
                sid = self.headers.get("mcp-session-id")
                if sid != f"sess-epoch-{state['epoch']}":
                    self._send(
                        400,
                        {
                            "jsonrpc": "2.0",
                            "id": req["id"],
                            "error": {"message": "stale session"},
                        },
                        None,
                    )
                    return
                self._send(
                    200,
                    {
                        "jsonrpc": "2.0",
                        "id": req["id"],
                        "result": {
                            "content": [
                                {
                                    "type": "text",
                                    "text": json.dumps(
                                        {"drawer_id": "d1", "room": "notes"}
                                    ),
                                }
                            ]
                        },
                    },
                    sid,
                )

        def _send(self, status, body, sid):
            raw = json.dumps(body).encode("utf-8") if body else b""
            self.send_response(status)
            self.send_header("content-type", "application/json")
            if sid:
                self.send_header("mcp-session-id", sid)
            self.send_header("content-length", str(len(raw)))
            self.end_headers()
            if raw:
                self.wfile.write(raw)

        def log_message(self, fmt, *args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), RestartingHubHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        hub = PalaceHub(f"http://127.0.0.1:{port}/mcp", "bearer-tok")
        assert hub.get_drawer("d1")["drawer_id"] == "d1"
        assert state["inits"] == 1
        # Simulate mempalace-hub restart invalidating the cached session id
        state["epoch"] = 2
        assert hub.get_drawer("d1")["drawer_id"] == "d1"
        assert state["inits"] == 2
    finally:
        server.shutdown()
        server.server_close()
