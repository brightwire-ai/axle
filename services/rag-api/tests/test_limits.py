"""Ingest, query, timestamp, and document-response limits."""

import pytest
from app import config
from app.main import (
    ChunkIn,
    IngestRequest,
    SearchFilters,
    SearchRequest,
    check_ingest_limits,
    check_query_length,
    ingest,
    parse_timestamptz,
    public_document,
    search,
)
from fastapi import HTTPException


def test_parse_timestamptz_accepts_iso_and_none():
    assert parse_timestamptz(None, "modified_at") is None
    assert parse_timestamptz("2026-09-27T00:00:00Z", "modified_at") == (
        "2026-09-27T00:00:00Z"
    )
    assert parse_timestamptz("2026-09-27", "modified_after") == "2026-09-27"


@pytest.mark.parametrize(
    "value",
    [
        "",
        "   ",
        "yesterday",
        "2026-13-01",
        "not-a-time",
        "2026-W39-1",
        "2026-W39",
        "2026-W39-1T00:00:00Z",
    ],
)
def test_parse_timestamptz_rejects_invalid(value):
    with pytest.raises(HTTPException) as exc:
        parse_timestamptz(value, "modified_at")
    assert exc.value.status_code == 400
    assert "modified_at" in exc.value.detail


def test_ingest_chunk_count_and_size_limits(monkeypatch):
    monkeypatch.setattr(config, "INGEST_MAX_CHUNKS", 2)
    monkeypatch.setattr(config, "INGEST_MAX_CHUNK_CHARS", 4)
    check_ingest_limits(["abcd", ChunkIn(text="xy")])
    with pytest.raises(HTTPException) as count_exc:
        check_ingest_limits(["a", "b", "c"])
    assert count_exc.value.status_code == 400
    with pytest.raises(HTTPException) as size_exc:
        check_ingest_limits(["abcde"])
    assert size_exc.value.status_code == 400


def test_query_length_limit(monkeypatch):
    monkeypatch.setattr(config, "QUERY_MAX_CHARS", 4)
    check_query_length("abcd")
    with pytest.raises(HTTPException) as exc:
        check_query_length("abcde")
    assert exc.value.status_code == 400


def test_ingest_invalid_modified_at_is_400():
    req = IngestRequest(
        document_name="n", chunks=["hello"], modified_at="not-a-timestamp"
    )
    with pytest.raises(HTTPException) as exc:
        ingest(req, conn=None, _=None)
    assert exc.value.status_code == 400


def test_search_invalid_modified_after_is_400():
    req = SearchRequest(
        query="hello", filters=SearchFilters(modified_after="not-a-timestamp")
    )

    class DummyRequest:
        headers = {}

    with pytest.raises(HTTPException) as exc:
        search(req, DummyRequest(), conn=None, _=None)
    assert exc.value.status_code == 400


def test_search_overlong_query_is_400(monkeypatch):
    monkeypatch.setattr(config, "QUERY_MAX_CHARS", 4)
    req = SearchRequest(query="abcde")

    class DummyRequest:
        headers = {}

    with pytest.raises(HTTPException) as exc:
        search(req, DummyRequest(), conn=None, _=None)
    assert exc.value.status_code == 400


def test_public_document_omits_acl():
    row = public_document(
        {"id": "d1", "name": "n", "acl": {"visibility": "restricted"}}
    )
    assert "acl" not in row
    assert row["id"] == "d1"


def test_documents_limit_defaults_are_generous():
    assert config.DOCUMENTS_DEFAULT_LIMIT == 100
    assert config.DOCUMENTS_MAX_LIMIT == 1000
    assert config.DOCUMENTS_PAGE_WHEN_UNLIMITED is False
    assert config.INGEST_MAX_CHUNKS >= 1000
    assert config.INGEST_MAX_CHUNK_CHARS >= 10000
    assert config.QUERY_MAX_CHARS >= 1024
