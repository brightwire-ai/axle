"""HTTP contract with a fake converter: headers, caps, error taxonomy (no Docling needed)."""

import pytest
from app import main
from fastapi.testclient import TestClient


class Fake:
    ready = True
    engine = "fake"

    def __init__(self, out=None, err=None):
        self.out, self.err, self.calls = out, err, []

    def convert(self, name, data):
        self.calls.append((name, len(data)))
        if self.err:
            raise self.err
        return self.out


@pytest.fixture()
def client(monkeypatch):
    fake = Fake(
        out={
            "markdown": "# T\n\nbody",
            "pages": [],
            "page_count": 1,
            "tables": 0,
            "status": "ok",
            "method": "layout+ocr",
            "warnings": [],
            "elapsed_ms": 1.0,
        }
    )
    monkeypatch.setattr(main, "converter", fake)
    with TestClient(main.app) as c:
        yield c, fake


def test_health(client):
    c, _ = client
    assert c.get("/healthz").json()["converter"] == "ready"


def test_convert_ok_passes_basename(client):
    c, fake = client
    r = c.post(
        "/convert", content=b"%PDF-1.4 x", headers={"X-File-Name": "dir/sub/report.pdf"}
    )
    assert r.status_code == 200 and r.json()["markdown"].startswith("# T")
    assert fake.calls == [("report.pdf", 10)]


@pytest.mark.parametrize(
    "headers,body,status,reason",
    [
        ({}, b"x", 400, "bad_request"),
        ({"X-File-Name": "a.exe"}, b"x", 415, "unsupported"),
        ({"X-File-Name": "noext"}, b"x", 415, "unsupported"),
        ({"X-File-Name": "a.pdf"}, b"", 422, "empty"),
    ],
)
def test_request_errors(client, headers, body, status, reason):
    c, _ = client
    r = c.post("/convert", content=body, headers=headers)
    assert r.status_code == status and r.json()["reason"] == reason


def test_over_size(client, monkeypatch):
    c, _ = client
    monkeypatch.setattr(main, "MAX_BYTES", 4)
    r = c.post("/convert", content=b"12345", headers={"X-File-Name": "a.pdf"})
    assert r.status_code == 413 and r.json()["reason"] == "over_size"


def test_over_size_content_length_is_refused_before_convert(client, monkeypatch):
    c, fake = client
    monkeypatch.setattr(main, "MAX_BYTES", 4)
    r = c.post(
        "/convert",
        content=b"12345",
        headers={"X-File-Name": "a.pdf", "Content-Length": "5"},
    )
    assert r.status_code == 413 and r.json()["reason"] == "over_size"
    assert fake.calls == []


def test_over_size_stops_while_streaming(client, monkeypatch):
    c, fake = client
    monkeypatch.setattr(main, "MAX_BYTES", 4)
    seen = {"chunks": 0}

    def chunks():
        for part in (b"12", b"34", b"56", b"78"):
            seen["chunks"] += 1
            yield part

    r = c.post("/convert", content=chunks(), headers={"X-File-Name": "a.pdf"})
    assert r.status_code == 413 and r.json()["reason"] == "over_size"
    assert fake.calls == []
    assert seen["chunks"] >= 2


def test_extracted_text_limit_prevents_unbounded_response(client, monkeypatch):
    c, fake = client
    fake.out["markdown"] = "x" * 101
    monkeypatch.setattr(main, "MAX_OUTPUT_CHARS", 100)
    r = c.post("/convert", content=b"small", headers={"X-File-Name": "a.docx"})
    assert r.status_code == 422 and r.json()["reason"] == "extracted_over_size"


@pytest.mark.parametrize(
    "err,status,reason",
    [
        (main.ParseError(504, "timeout"), 504, "timeout"),
        (main.ParseError(422, "empty"), 422, "empty"),
        (RuntimeError("boom"), 500, "convert_failed"),
    ],
)
def test_converter_errors_map_to_the_taxonomy(monkeypatch, err, status, reason):
    monkeypatch.setattr(main, "converter", Fake(err=err))
    with TestClient(main.app) as c:
        r = c.post("/convert", content=b"x", headers={"X-File-Name": "a.docx"})
    assert r.status_code == status and r.json()["reason"] == reason
