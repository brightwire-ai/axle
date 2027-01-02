"""Visibility labels and opt-in collections stay scoped on list, fetch, and search.

Integration cases need RAG_TEST_DATABASE_URL (see test_integration_pg.py).
"""

import os

import pytest
from app import search

DB = os.environ.get("RAG_TEST_DATABASE_URL")
AUTH = {
    "Authorization": "Bearer "
    + os.environ.get("RAG_API_TOKEN", "test-token-not-a-secret")
}


def test_visibility_sql_normalizes_before_the_restricted_check():
    sql, _ = search.access_clause(False, ())
    assert "lower(btrim(coalesce(d.acl->>'visibility', 'tenant')))" in sql
    assert "= 'tenant'" in sql


pytestmark_pg = pytest.mark.skipif(not DB, reason="RAG_TEST_DATABASE_URL not set")


@pytest.fixture()
def client(monkeypatch):
    from app import main
    from fastapi.testclient import TestClient
    from tests.test_integration_pg import _reset, fake_embed

    _reset()
    monkeypatch.setattr(
        main, "get_embeddings", lambda texts, task=None: [fake_embed(t) for t in texts]
    )
    with TestClient(main.app) as c:
        yield c


def _ingest(c, name, source, chunks, collection="docs", **extra):
    from tests.test_integration_pg import _ingest as ingest

    return ingest(c, name, source, chunks, collection=collection, **extra)


@pytestmark_pg
def test_noncanonical_restricted_visibility_is_hidden(client):
    hidden_ids = []
    for name, visibility in (
        ("board.docx", "Restricted"),
        ("board2.docx", " restricted "),
        ("board3.docx", "restricted"),
        ("notes.docx", "internal"),
    ):
        hidden_ids.append(
            _ingest(
                client,
                name,
                f"sharepoint://D1/{name}",
                [f"{name} zephyr budget restricted memorandum"],
                collection="sharepoint",
                acl={
                    "visibility": visibility,
                    "site_id": "host,HR,2",
                    "site_url": "https://example.sharepoint.com/sites/HR",
                },
            )
        )
    visible = _ingest(
        client,
        "handbook.md",
        "gs://b/documents/handbook.md",
        ["handbook zephyr budget restricted memorandum"],
        acl={"visibility": " Tenant "},
    )

    res = client.post(
        "/search",
        headers=AUTH,
        json={"query": "zephyr budget restricted", "top_k": 10, "mode": "lexical"},
    )
    assert res.status_code == 200, res.text
    names = {row["document_name"] for row in res.json()}
    assert names == {"handbook.md"}

    listed = {d["name"] for d in client.get("/documents", headers=AUTH).json()}
    assert listed == {"handbook.md"}
    for doc_id in hidden_ids:
        assert client.get(f"/documents/{doc_id}", headers=AUTH).status_code == 404
    assert client.get(f"/documents/{visible}", headers=AUTH).status_code == 200

    scoped = client.get(
        "/documents",
        headers=AUTH,
        params={"access_site": "host,HR,2"},
    ).json()
    assert {d["name"] for d in scoped} == {
        "board.docx",
        "board2.docx",
        "board3.docx",
        "notes.docx",
        "handbook.md",
    }


@pytestmark_pg
def test_opt_in_collection_hidden_from_unnamed_list_and_fetch(client):
    thread = _ingest(
        client,
        "thread.md",
        "mm://t/c/1",
        ["Decision: invoices are payable within thirty days."],
        collection="conversations",
    )
    handbook = _ingest(
        client,
        "handbook.md",
        "gs://b/documents/handbook.md",
        ["office handbook memorandum for the harbor team"],
    )

    unnamed = client.get("/documents", headers=AUTH).json()
    assert [d["name"] for d in unnamed] == ["handbook.md"]
    named = client.get(
        "/documents", headers=AUTH, params={"collection": "conversations"}
    ).json()
    assert [d["id"] for d in named] == [thread]

    indexer = client.get(
        "/documents",
        headers=AUTH,
        params={"access_all": "true", "include_unembedded": "true"},
    ).json()
    assert {d["id"] for d in indexer} == {thread, handbook}

    assert client.get(f"/documents/{thread}", headers=AUTH).status_code == 404
    fetched = client.get(
        f"/documents/{thread}",
        headers=AUTH,
        params={"collection": "conversations"},
    )
    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["id"] == thread
    assert client.get(f"/documents/{handbook}", headers=AUTH).status_code == 200
