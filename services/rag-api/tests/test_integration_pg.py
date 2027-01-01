"""End to end against a real Postgres + pgvector (skipped without RAG_TEST_DATABASE_URL).

    docker run -d --name rag-pg -e POSTGRES_PASSWORD=test -e POSTGRES_USER=test -e POSTGRES_DB=testdb \
      -p 55432:5432 pgvector/pgvector:pg16
    RAG_TEST_DATABASE_URL=postgresql://test:test@localhost:55432/testdb python -m pytest tests

Embeddings are faked: a hashed bag of ordinary words. Tokens that look like identifiers
(all capitals, or containing digits) are left out, the way real embedding models blur SKUs
and product codes, so the fixture reproduces "vector search misses an exact term".
"""

import hashlib
import math
import os
import re

import psycopg2
import pytest

DB = os.environ.get("RAG_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not DB, reason="RAG_TEST_DATABASE_URL not set")

DIMS = 768
AUTH = {
    "Authorization": "Bearer "
    + os.environ.get("RAG_API_TOKEN", "test-token-not-a-secret")
}


def fake_embed(text: str) -> list[float]:
    v = [0.0] * DIMS
    v[DIMS - 1] = 0.05
    for tok in re.findall(r"[A-Za-z0-9]+", text):
        if (
            tok.isupper()
            and len(tok) > 1
            or any(ch.isdigit() for ch in tok)
            or len(tok) < 4
        ):
            continue
        h = int(hashlib.md5(tok.lower().encode()).hexdigest(), 16)
        v[h % (DIMS - 1)] += 1.0
    n = math.sqrt(sum(x * x for x in v))
    return [x / n for x in v]


def _reset():
    conn = psycopg2.connect(DB)
    cur = conn.cursor()
    cur.execute(
        "DROP TABLE IF EXISTS chunks, documents, rag_schema, sync_state, eval_questions, eval_runs CASCADE"
    )
    cur.execute("CREATE EXTENSION IF NOT EXISTS vector")
    conn.commit()
    conn.close()


@pytest.fixture()
def client(monkeypatch):
    _reset()
    from app import main
    from fastapi.testclient import TestClient

    monkeypatch.setattr(
        main, "get_embeddings", lambda texts, task=None: [fake_embed(t) for t in texts]
    )
    with TestClient(main.app) as c:
        yield c


def _ingest(c, name, source, chunks, collection="docs", **extra):
    r = c.post(
        "/ingest",
        headers=AUTH,
        json={
            "document_name": name,
            "source": source,
            "metadata": {"collection": collection},
            "chunks": chunks,
            **extra,
        },
    )
    assert r.status_code == 200, r.text
    return r.json()["document_id"]


CORPUS = [
    (
        "chargers.md",
        "gs://b/documents/chargers.md",
        [
            "The SICHARGE D unit is covered for five years. Contact field service for the SICHARGE warranty."
        ],
    ),
    (
        "warranty.md",
        "gs://b/documents/warranty.md",
        [
            "Warranty policy: equipment warranty claims need the invoice, the serial number and photos of the damage."
        ],
    ),
    (
        "invoices.md",
        "gs://b/documents/invoices.md",
        [
            "Invoices are payable within thirty days. Late invoices accrue interest monthly."
        ],
    ),
    (
        "onboarding.md",
        "gs://b/documents/onboarding.md",
        [
            "New employees receive a laptop and complete security training during onboarding week."
        ],
    ),
]


def _seed(c):
    return {name: _ingest(c, name, src, chunks) for name, src, chunks in CORPUS}


def _search(c, **body):
    r = c.post("/search", headers=AUTH, json=body)
    assert r.status_code == 200, r.text
    return r.json()


def test_exact_term_found_by_hybrid_and_lexical_missed_by_vector(client):
    ids = _seed(client)
    q = "SICHARGE"
    vec = _search(client, query=q, mode="vector", top_k=1, min_score=0.2)
    assert all(r["document_id"] != ids["chargers.md"] for r in vec)
    for mode in ("lexical", "hybrid"):
        res = _search(client, query=q, mode=mode, top_k=3)
        assert res[0]["document_id"] == ids["chargers.md"], mode
        assert res[0]["retrieval"]["lexical"] is True
    # min_score keeps its cosine meaning, but never drops a lexical hit in hybrid mode.
    res = _search(client, query="SICHARGE", mode="hybrid", top_k=3, min_score=0.4)
    assert [r["document_id"] for r in res] == [ids["chargers.md"]]


def test_document_in_both_legs_ranks_first(client):
    ids = _seed(client)
    res = _search(client, query="SICHARGE warranty claims", mode="hybrid", top_k=4)
    top = res[0]
    assert top["document_id"] in (ids["chargers.md"], ids["warranty.md"])
    assert (
        top["retrieval"]["vector_rank"] is not None
        and top["retrieval"]["lexical_rank"] is not None
    )


def test_v1_request_and_fields_unchanged(client):
    _seed(client)
    res = _search(client, query="when are invoices payable", top_k=2)
    assert isinstance(res, list) and res
    for key in (
        "document_id",
        "document_name",
        "chunk_content",
        "chunk_index",
        "score",
        "metadata",
    ):
        assert key in res[0]
    assert res[0]["document_name"] == "invoices.md"
    assert 0 < res[0]["score"] <= 1


def test_per_document_cap_and_citations(client):
    doc = _ingest(
        client,
        "big.md",
        "gs://b/documents/big.md",
        [
            {
                "text": f"Big > Part {i}\n\nThe onboarding checklist item {i} for laptop security training.",
                "section_path": f"Part {i}",
                "page": i,
            }
            for i in range(6)
        ],
        title="Big handbook",
        url="https://docs.example/big",
    )
    _seed(client)
    res = _search(
        client, query="onboarding laptop security training", mode="hybrid", top_k=10
    )
    assert sum(1 for r in res if r["document_id"] == doc) == 3
    res = _search(
        client,
        query="onboarding laptop security training",
        mode="hybrid",
        top_k=10,
        per_document=0,
    )
    assert sum(1 for r in res if r["document_id"] == doc) == 6
    cit = next(r for r in res if r["document_id"] == doc)["citation"]
    assert (
        cit["title"] == "Big handbook"
        and cit["url"] == "https://docs.example/big"
        and cit["section_path"].startswith("Part ")
    )


def test_filters_and_opt_in_collections(client):
    _seed(client)
    _ingest(
        client,
        "thread",
        "mm://t/c/1",
        ["Decision: invoices are payable within thirty days."],
        collection="conversations",
    )
    res = _search(client, query="invoices payable thirty days", mode="hybrid", top_k=10)
    assert all(r["collection"] != "conversations" for r in res)
    res = _search(
        client,
        query="invoices payable thirty days",
        mode="hybrid",
        top_k=10,
        filters={"collection": "conversations"},
    )
    assert [r["collection"] for r in res] == ["conversations"]
    res = _search(
        client,
        query="invoices",
        mode="lexical",
        top_k=10,
        filters={"source_prefix": "gs://b/documents/inv"},
    )
    assert [r["document_name"] for r in res] == ["invoices.md"]
    res = _search(
        client,
        query="invoices",
        mode="hybrid",
        top_k=10,
        filters={"modified_after": "2999-01-01T00:00:00Z"},
    )
    assert res == []


def test_rerank_reorders_and_falls_back(client, monkeypatch):
    from app import main, rerank

    _seed(client)
    monkeypatch.setattr(rerank.config, "RERANK_PROVIDER", "litellm")
    monkeypatch.setattr(
        rerank,
        "provider",
        lambda: lambda q, texts: [1.0 if "Invoices" in t else 0.0 for t in texts],
    )
    monkeypatch.setattr(main.rag_rerank, "provider", rerank.provider)
    res = _search(
        client, query="warranty claims invoice", mode="hybrid", top_k=3, rerank=True
    )
    assert (
        res[0]["document_name"] == "invoices.md"
        and res[0]["retrieval"]["rerank_score"] == 1.0
    )

    def boom(q, texts):
        raise RuntimeError("provider down")

    monkeypatch.setattr(main.rag_rerank, "provider", lambda: boom)
    res = _search(
        client, query="warranty claims invoice", mode="hybrid", top_k=3, rerank=True
    )
    assert res and "provider down" in res[0]["retrieval"]["rerank_error"]


def test_rename_keeps_one_document_per_source(client):
    first = _ingest(
        client,
        "old-name.md",
        "gs://b/documents/x.md",
        ["Some content about quarterly planning and budgets."],
    )
    second = _ingest(
        client,
        "new-name.md",
        "gs://b/documents/x.md",
        ["Some content about quarterly planning and budgets, revised."],
    )
    assert first == second
    docs = client.get("/documents", headers=AUTH).json()
    assert [d["name"] for d in docs] == ["new-name.md"]


def _legacy_rows():
    conn = psycopg2.connect(DB)
    cur = conn.cursor()
    cur.execute(
        "INSERT INTO documents (id, name, source, metadata) VALUES ('legacy1', 'drive doc', 'drive://1', '{\"collection\": \"drive\"}'), ('legacy2', 'mail', 'gmail://2', '{}')"
    )
    cur.execute(
        "INSERT INTO chunks (document_id, content, embedding, chunk_index) VALUES ('legacy1', 'old invoices text', NULL, 0), ('legacy2', 'old mail', NULL, 0)"
    )
    conn.commit()
    conn.close()


def test_listing_hides_unembedded_and_purge_removes_exactly_them(client):
    _seed(client)
    _legacy_rows()
    assert len(client.get("/documents", headers=AUTH).json()) == 4
    listed = client.get("/documents?include_unembedded=true", headers=AUTH).json()
    assert len(listed) == 6 and {
        d["embedded_chunks"] for d in listed if d["id"].startswith("legacy")
    } == {0}
    assert len(client.get("/documents?limit=2&offset=1", headers=AUTH).json()) == 2
    assert [
        d["name"]
        for d in client.get(
            "/documents?collection=drive&include_unembedded=true", headers=AUTH
        ).json()
    ] == ["drive doc"]
    # the lexical leg never surfaces an unembedded legacy chunk
    assert all(
        not r["document_id"].startswith("legacy")
        for r in _search(client, query="old invoices", mode="lexical", top_k=10)
    )
    st = client.get("/status", headers=AUTH).json()
    assert st["totals"]["unembedded_documents"] == 2 and st["totals"]["documents"] == 4
    assert client.post(
        "/maintenance/purge-unembedded", headers=AUTH, json={"dry_run": True}
    ).json() == {"dry_run": True, "would_delete": 2}
    assert client.post(
        "/maintenance/purge-unembedded", headers=AUTH, json={}
    ).json() == {"dry_run": False, "deleted": 2}
    assert (
        len(client.get("/documents?include_unembedded=true", headers=AUTH).json()) == 4
    )


def test_status_sync_and_document_fetch(client):
    ids = _seed(client)
    r = client.post(
        "/sync/gcs",
        headers=AUTH,
        json={
            "cursor": None,
            "ok": True,
            "counts": {"indexed": 4, "skipped": {"excluded": 2}},
        },
    )
    assert r.status_code == 200
    client.post(
        "/sync/gcs", headers=AUTH, json={"ok": False, "counts": {}, "error": "boom"}
    )
    st = client.get("/status", headers=AUTH).json()
    assert st["schema_version"] == 3 and st["collections"]["docs"]["documents"] == 4
    assert (
        st["sources"]["gcs"]["error"] == "boom" and st["sources"]["gcs"]["last_ok_at"]
    )
    assert st["collections"]["docs"]["stale_profile_documents"] == 0
    assert st["search"]["default_mode"] == "hybrid"
    doc = client.get(f"/documents/{ids['warranty.md']}?chunks=0-3", headers=AUTH).json()
    assert doc["name"] == "warranty.md" and doc["chunks"][0]["content"].startswith(
        "Warranty policy"
    )
    assert client.get("/documents/nope", headers=AUTH).status_code == 404
    assert (
        client.get(
            f"/documents/{ids['warranty.md']}?chunks=x", headers=AUTH
        ).status_code
        == 400
    )


def test_eval_run_records_recall(client):
    _seed(client)
    qs = [
        {
            "question": "SICHARGE",
            "expected_source": "gs://b/documents/chargers.md",
            "tags": {"origin": "synthetic"},
        },
        {
            "question": "when do invoices have to be paid",
            "expected_source": "gs://b/documents/invoices.md",
            "tags": {"origin": "synthetic"},
        },
        {
            "question": "what do new employees get during onboarding week",
            "expected_doc_name": "onboarding.md",
        },
    ]
    assert client.post(
        "/eval/questions", headers=AUTH, json={"questions": qs}
    ).json() == {"upserted": 3, "removed": 0}
    assert client.post(
        "/eval/questions",
        headers=AUTH,
        json={"questions": qs[:1], "replace_origin": "synthetic"},
    ).json() == {"upserted": 1, "removed": 2}
    client.post("/eval/questions", headers=AUTH, json={"questions": qs[1:2]})
    runs = client.post(
        "/eval/run",
        headers=AUTH,
        json={"configs": [{"mode": "vector"}, {"mode": "hybrid"}]},
    ).json()["runs"]
    by_mode = {r["mode"]: r for r in runs}
    assert by_mode["vector"]["n"] == 3 and by_mode["hybrid"]["n"] == 3
    assert by_mode["hybrid"]["recall_at_5"] == 1.0
    assert by_mode["hybrid"]["recall_at_5"] >= by_mode["vector"]["recall_at_5"]
    last = client.get("/status", headers=AUTH).json()["eval"]
    assert last["questions"] == 3 and {r["mode"] for r in last["last_runs"]} == {
        "vector",
        "hybrid",
    }
    # A question whose expected document left the corpus is stale, not a miss.
    assert (
        client.delete(
            f"/documents/{client.get('/documents', headers=AUTH).json()[0]['id']}",
            headers=AUTH,
        ).status_code
        == 200
    )
    runs = client.post(
        "/eval/run", headers=AUTH, json={"configs": [{"mode": "hybrid"}]}
    ).json()["runs"]
    assert runs[0]["stale"] + runs[0]["n"] == 3


def test_upgrade_from_v1_database_is_idempotent_and_dedupes():
    from app import schema

    _reset()
    conn = psycopg2.connect(DB)
    cur = conn.cursor()
    for stmt in schema.ddl_v1(DIMS):
        cur.execute(stmt)
    cur.execute("INSERT INTO rag_schema VALUES (1, 'text-embedding-005', 768, now())")
    vec = "[" + ",".join(str(x) for x in fake_embed("renamed file content words")) + "]"
    cur.execute(
        "INSERT INTO documents (id, name, source, created_at) VALUES ('a', 'v1 name', 'gs://b/x.md', now() - interval '2 days'), ('b', 'v2 name', 'gs://b/x.md', now()), ('c', 'dead', 'gs://b/x.md', now() + interval '1 day')"
    )
    cur.execute(
        "INSERT INTO chunks (document_id, content, embedding) VALUES ('a', 'renamed file content', %s::vector), ('b', 'renamed file content', %s::vector), ('c', 'dead', NULL)",
        (vec, vec),
    )
    conn.commit()
    out = schema.apply(conn, DIMS, "text-embedding-005")
    assert out["schemaVersion"] == 3 and out["dedupedBySource"] == 2
    cur.execute("SELECT id FROM documents")
    assert [r[0] for r in cur.fetchall()] == ["b"]
    cur.execute("SELECT tsv IS NOT NULL FROM chunks WHERE document_id = 'b'")
    assert cur.fetchone()[0] is True
    cur.execute("SELECT array_agg(version ORDER BY version) FROM rag_schema")
    assert cur.fetchone()[0] == [1, 2, 3]
    again = schema.apply(conn, DIMS, "text-embedding-005")
    assert again["dedupedBySource"] == 0 and again["created"] is False
    with pytest.raises(RuntimeError, match="vector\\(768\\)"):
        schema.apply(conn, 1536, "m")
    conn.close()


def test_eval_seed_generates_synthetic_questions(client, monkeypatch):
    from app import main

    long = " ".join(
        ["Warranty claims for chargers need the invoice, the serial number and photos."]
        * 6
    )
    _ingest(client, "claims.md", "gs://b/documents/claims.md", [long])
    _ingest(
        client,
        "short.md",
        "gs://b/documents/short.md",
        ["too short to sample for a question"],
    )
    _ingest(client, "thread", "mm://t/c/1", [long], collection="conversations")
    prompts = []
    monkeypatch.setattr(
        main,
        "_chat",
        lambda s, u, m: (
            prompts.append((m, u))
            or "What does a warranty claim for a charger require?"
        ),
    )
    out = client.post("/eval/seed", headers=AUTH, json={"n": 10}).json()
    assert (
        out["generated"] == 1
        and out["upserted"] == 1
        and out["model"] == "gemini-2.5-flash-lite"
    )
    qs = client.get("/eval/questions?origin=synthetic", headers=AUTH).json()
    assert (
        qs[0]["expected_source"] == "gs://b/documents/claims.md"
        and qs[0]["tags"]["origin"] == "synthetic"
    )
    assert len(prompts) == 1, "opt-in collections and short chunks are not sampled"
    monkeypatch.setattr(main, "_chat", lambda s, u, m: "not a question")
    assert client.post("/eval/seed", headers=AUTH, json={"n": 10}).json()["failed"] == 1


def test_chat_reader_search_fetch_and_mutation_boundaries(client):
    from app.main import reader_token

    auth = {"Authorization": "Bearer " + reader_token()}
    ids = _seed(client)
    _legacy_rows()
    result = client.post(
        "/search", headers=auth, json={"query": "SICHARGE", "mode": "lexical"}
    ).json()
    assert result[0]["document_id"] == ids["chargers.md"]
    assert len(client.get("/documents", headers=auth).json()) == 4
    assert (
        client.get("/documents/" + ids["chargers.md"], headers=auth).status_code == 200
    )
    assert client.get("/documents/legacy1", headers=auth).status_code == 404
    assert (
        client.get("/documents?include_unembedded=true", headers=auth).status_code
        == 403
    )
    for path, body in [
        ("/ingest", {"document_name": "bad", "chunks": ["bad"]}),
        ("/sync/gcs", {"ok": True, "counts": {}}),
        ("/eval/run", {}),
        ("/maintenance/purge-unembedded", {}),
    ]:
        assert client.post(path, headers=auth, json=body).status_code == 403, path
    assert (
        client.delete("/documents/" + ids["chargers.md"], headers=auth).status_code
        == 403
    )
    assert (
        len(client.get("/documents?include_unembedded=true", headers=AUTH).json()) == 6
    )


def test_restricted_rows_follow_the_access_scope(client):
    """SharePoint rows carry acl.visibility=restricted plus their site; only callers scoped to that site see them."""
    lit = {
        "visibility": "restricted",
        "source": "sharepoint",
        "site_id": "host,LIT,1",
        "site_url": "https://contoso.sharepoint.com/sites/Litigation",
        "drive_id": "D1",
    }
    hr = {
        "visibility": "restricted",
        "source": "sharepoint",
        "site_id": "host,HR,2",
        "site_url": "https://contoso.sharepoint.com/sites/HR",
        "drive_id": "D2",
    }
    _ingest(
        client,
        "Litigation/brief.docx",
        "sharepoint://D1/I1",
        ["settlement strategy memorandum for the harbor matter"],
        collection="sharepoint",
        acl=lit,
    )
    _ingest(
        client,
        "HR/salaries.xlsx",
        "sharepoint://D2/I2",
        ["salary bands memorandum for the harbor office"],
        collection="sharepoint",
        acl=hr,
    )
    _ingest(
        client,
        "handbook.md",
        "gs://b/documents/handbook.md",
        ["office handbook memorandum for the harbor team"],
    )

    def names(body):
        r = client.post(
            "/search",
            headers=AUTH,
            json={"query": "harbor memorandum", "top_k": 10, "mode": "lexical", **body},
        )
        assert r.status_code == 200, r.text
        return sorted({x["document_name"] for x in r.json()})

    assert names({}) == ["handbook.md"], "no scope: restricted rows hidden"
    assert names(
        {"access": {"sites": ["https://Contoso.sharepoint.com/sites/Litigation/"]}}
    ) == ["Litigation/brief.docx", "handbook.md"]
    assert names({"access": {"sites": ["host,hr,2"]}}) == [
        "HR/salaries.xlsx",
        "handbook.md",
    ], "site id match, case-insensitive"
    assert names({"access": {"all": True}}) == [
        "HR/salaries.xlsx",
        "Litigation/brief.docx",
        "handbook.md",
    ]

    listed = client.get("/documents", headers=AUTH).json()
    assert sorted(d["name"] for d in listed) == ["handbook.md"]
    listed = client.get("/documents?access_all=true", headers=AUTH).json()
    assert len(listed) == 3, "the indexer lists every row"
    listed = client.get(
        "/documents",
        headers=AUTH,
        params={"access_site": "https://contoso.sharepoint.com/sites/HR"},
    ).json()
    assert sorted(d["name"] for d in listed) == ["HR/salaries.xlsx", "handbook.md"]

    doc_id = next(
        d["id"]
        for d in client.get("/documents?access_all=true", headers=AUTH).json()
        if d["name"] == "HR/salaries.xlsx"
    )
    assert client.get(f"/documents/{doc_id}", headers=AUTH).status_code == 404, (
        "fetch outside scope looks like not found"
    )
    assert (
        client.get(
            f"/documents/{doc_id}", headers=AUTH, params={"access_site": "host,HR,2"}
        ).status_code
        == 200
    )


def test_chat_reader_cannot_assert_a_private_workspace_scope(client):
    from app.main import reader_token

    reader = {"Authorization": "Bearer " + reader_token()}
    private = _ingest(
        client,
        "private.docx",
        "sharepoint://D/PRIVATE",
        ["restricted harbor salary memorandum"],
        collection="sharepoint",
        acl={
            "visibility": "restricted",
            "site_id": "host,HR,2",
            "site_url": "https://contoso.sharepoint.com/sites/HR",
        },
    )
    public = _ingest(
        client,
        "handbook.md",
        "gs://b/documents/handbook.md",
        ["public harbor handbook memorandum"],
    )
    for scope in ({"all": True}, {"sites": ["host,HR,2"]}):
        response = client.post(
            "/search",
            headers=reader,
            json={"query": "harbor memorandum", "mode": "lexical", "access": scope},
        )
        assert response.status_code == 403
    for params in ({"access_all": "true"}, {"access_site": "host,HR,2"}):
        assert (
            client.get("/documents", headers=reader, params=params).status_code == 403
        )
        assert (
            client.get(
                "/documents/" + private, headers=reader, params=params
            ).status_code
            == 403
        )
    assert [x["id"] for x in client.get("/documents", headers=reader).json()] == [
        public
    ]
    assert client.get("/documents/" + private, headers=reader).status_code == 404
    assert client.get("/documents/" + public, headers=reader).status_code == 200
    # Trusted server callers retain the person scope resolved by rag-mcp.
    assert (
        client.get(
            "/documents/" + private, headers=AUTH, params={"access_site": "host,HR,2"}
        ).status_code
        == 200
    )


def test_invalid_modified_fields_return_400(client):
    bad_ingest = client.post(
        "/ingest",
        headers=AUTH,
        json={
            "document_name": "n.md",
            "source": "gs://b/n.md",
            "chunks": ["hello world about planning"],
            "modified_at": "not-a-timestamp",
        },
    )
    assert bad_ingest.status_code == 400
    bad_search = client.post(
        "/search",
        headers=AUTH,
        json={"query": "planning", "filters": {"modified_after": "not-a-timestamp"}},
    )
    assert bad_search.status_code == 400
    week_ingest = client.post(
        "/ingest",
        headers=AUTH,
        json={
            "document_name": "n.md",
            "source": "gs://b/n.md",
            "chunks": ["hello world about planning"],
            "modified_at": "2026-W39-1",
        },
    )
    assert week_ingest.status_code == 400
    week_search = client.post(
        "/search",
        headers=AUTH,
        json={"query": "planning", "filters": {"modified_after": "2026-W39-1"}},
    )
    assert week_search.status_code == 400


def test_get_document_omits_acl_like_the_list_route(client):
    doc_id = _ingest(
        client,
        "acl.md",
        "gs://b/documents/acl.md",
        ["A document whose listing and fetch responses stay consistent."],
        acl={"visibility": "tenant", "site_id": "s1"},
    )
    fetched = client.get(f"/documents/{doc_id}", headers=AUTH).json()
    listed = client.get("/documents", headers=AUTH).json()
    assert "acl" not in fetched
    assert all("acl" not in row for row in listed)


def test_documents_default_page_and_maximum_limit(client):
    _seed(client)
    default_page = client.get("/documents", headers=AUTH)
    assert default_page.status_code == 200
    assert len(default_page.json()) == 4
    assert len(client.get("/documents?limit=2", headers=AUTH).json()) == 2
    over = client.get("/documents?limit=1001", headers=AUTH)
    assert over.status_code == 422


def test_omitted_limit_returns_the_full_list(client):
    for i in range(120):
        _ingest(
            client,
            f"doc-{i}.md",
            f"gs://b/documents/doc-{i}.md",
            [f"Document number {i} about quarterly planning and budgets."],
        )
    listed = client.get("/documents", headers=AUTH)
    assert listed.status_code == 200
    assert len(listed.json()) == 120
    paged = client.get("/documents?limit=100", headers=AUTH)
    assert len(paged.json()) == 100


def test_item_acl_filter_runs_before_the_page_limit(client, monkeypatch):
    from app import config

    monkeypatch.setattr(config, "ITEM_ACL_ENFORCE", True)
    restricted = {
        "visibility": "restricted",
        "source": "sharepoint",
        "site_id": "host,LIT,1",
        "drive_id": "D1",
    }
    for i in range(125):
        _ingest(
            client,
            f"visible-{i}.md",
            f"gs://b/documents/visible-{i}.md",
            [f"Visible document {i} about quarterly planning and budgets."],
            acl={"visibility": "tenant"},
        )
    for i in range(125):
        _ingest(
            client,
            f"hidden-{i}.md",
            f"sharepoint://D1/H{i}",
            [f"Hidden document {i} about quarterly planning and budgets."],
            acl={**restricted, "item_id": f"H{i}"},
            metadata={"collection": "docs", "item_id": f"H{i}"},
        )
    listed = client.get(
        "/documents?limit=250&access_all=true",
        headers={**AUTH, "X-Axle-Actor": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"},
    )
    assert listed.status_code == 200
    names = [row["name"] for row in listed.json()]
    assert len(names) == 125
    assert all(name.startswith("visible-") for name in names)
    page = client.get(
        "/documents?limit=100&access_all=true",
        headers={**AUTH, "X-Axle-Actor": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"},
    )
    assert len(page.json()) == 100
    assert all(row["name"].startswith("visible-") for row in page.json())
