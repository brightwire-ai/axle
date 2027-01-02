"""Pure parts of /search v2: tokenizing, RRF, the min_score rule, the diversity cap."""

from app import search
from app.search import Candidate


def test_query_terms_are_distinct_lowercase_words():
    assert search.query_terms("What is the SICHARGE-D warranty? warranty!") == [
        "what",
        "is",
        "the",
        "sicharge",
        "warranty",
    ]
    assert search.query_terms("a b") == []
    assert (
        len(search.query_terms(" ".join(f"w{i}" for i in range(100))))
        == search.MAX_TERMS
    )


def test_rrf_ranks_a_chunk_in_both_lists_above_one_in_one_list():
    fused = search.fuse([1, 2, 3], [(3, 5.0), (4, 2.0)])
    assert fused[0].chunk_id == 3
    assert {c.chunk_id for c in fused} == {1, 2, 3, 4}
    c3 = fused[0]
    assert c3.vector_rank == 3 and c3.lexical_rank == 1
    assert abs(c3.fused - (1 / 63 + 1 / 61)) < 1e-12


def test_weighted_rrf():
    fused = search.fuse([1], [(2, 1.0)], w_lexical=0.5)
    assert [c.chunk_id for c in fused] == [1, 2]
    assert abs(fused[1].fused - 0.5 / 61) < 1e-12


def test_rrf_ties_prefer_the_vector_leg():
    fused = search.fuse([10], [(20, 1.0)])
    assert [c.chunk_id for c in fused] == [10, 20]


def test_min_score_applies_to_cosine_in_vector_mode_only():
    lexical_hit = Candidate(chunk_id=1, lexical_rank=1, row={"score": 0.1})
    vector_only = Candidate(chunk_id=2, vector_rank=1, row={"score": 0.3})
    good = Candidate(chunk_id=3, vector_rank=2, row={"score": 0.8})
    assert search.passes_min_score(lexical_hit, "hybrid", 0.4)
    assert search.passes_min_score(lexical_hit, "lexical", 0.4)
    assert not search.passes_min_score(lexical_hit, "vector", 0.4)
    assert not search.passes_min_score(vector_only, "hybrid", 0.4)
    assert search.passes_min_score(good, "hybrid", 0.4)
    assert search.passes_min_score(
        Candidate(chunk_id=4, row={"score": None}), "vector", 0.0
    )


def test_cap_per_document():
    cands = [
        Candidate(chunk_id=i, row={"document_id": d})
        for i, d in enumerate(["a", "a", "a", "b", "a", "b"])
    ]
    assert [c.chunk_id for c in search.cap_per_document(cands, 2)] == [0, 1, 3, 5]
    assert len(search.cap_per_document(cands, 0)) == 6


def test_rerank_pool_is_the_union_of_both_heads():
    cands = [
        Candidate(chunk_id=i, vector_rank=v, lexical_rank=lex)
        for i, (v, lex) in enumerate(
            [(1, 1), (None, 2), (None, 30), (3, None), (25, None), (19, None)]
        )
    ]
    p = search.SearchParams(
        query="q", top_k=2, pool_vector=20, pool_lexical=10, pool_max=40
    )
    p.top_k = 1
    small = [
        Candidate(chunk_id=100 + i, vector_rank=50 + i, lexical_rank=None)
        for i in range(12)
    ]
    pool = [c.chunk_id for c in search.rerank_pool(small + cands, p)]
    assert pool[:10] == [100 + i for i in range(10)], "fused head first"
    assert 0 in pool and 1 in pool and 3 in pool and 5 in pool, (
        "either leg's head is pooled"
    )
    assert 2 not in pool and 4 not in pool, "outside both heads and the fused head"
    p.pool_max = 3
    assert len(search.rerank_pool(small + cands, p)) == 3


def test_like_prefix_is_escaped():
    where, args = search._filters(
        search.SearchParams(query="q", source_prefix="gs://b/100%_x", access_all=True)
    )
    assert "d.source LIKE %s" in where
    assert args == ["gs://b/100\\%\\_x%"]


def test_unnamed_list_hides_opt_in_collections_unless_indexer_listing():
    sql, args = search.collection_clause(None, ("conversations",), include_opt_in=False)
    assert "<> ALL" in sql and args == [["conversations"]]
    sql, args = search.collection_clause(
        "conversations", ("conversations",), include_opt_in=False
    )
    assert sql == "d.metadata->>'collection' = %s" and args == ["conversations"]
    sql, args = search.collection_clause(None, ("conversations",), include_opt_in=True)
    assert sql == "" and args == []


def test_opt_in_collections_excluded_unless_named():
    where, args = search._filters(
        search.SearchParams(
            query="q", opt_in_collections=("conversations",), access_all=True
        )
    )
    assert "<> ALL" in where and args == [["conversations"]]
    where, args = search._filters(
        search.SearchParams(
            query="q",
            collection="conversations",
            opt_in_collections=("conversations",),
            access_all=True,
        )
    )
    assert "<> ALL" not in where and args == ["conversations"]


def test_restricted_rows_hidden_without_scope():
    where, args = search._filters(search.SearchParams(query="q"))
    assert "lower(btrim(coalesce(d.acl->>'visibility', 'tenant')))" in where
    assert "= 'tenant'" in where and args == [[], []], (
        "default scope: no sites, non-tenant rows hidden"
    )
    sql, acl_args = search.access_clause(False, ())
    assert "lower(btrim(coalesce(d.acl->>'visibility', 'tenant')))" in sql
    # After normalisation, only the canonical tenant label is unrestricted.
    assert "= 'tenant'" in sql
    assert acl_args == [[], []]
    where, args = search._filters(
        search.SearchParams(
            query="q", access_sites=("https://X.sharepoint.com/sites/A/", "host,1,2")
        )
    )
    assert args == [["host,1,2", "x.sharepoint.com/sites/a"]] * 2
    where, args = search._filters(search.SearchParams(query="q", access_all=True))
    assert "visibility" not in where and args == []


def test_lexical_ctes_are_materialized():
    """The per-term df counts must run once per term, not once per matching chunk (2026-09-28 regression)."""
    import inspect

    from app import search

    src = inspect.getsource(search.lexical_leg)
    for cte in ("total", "df", "weighted"):
        assert f"{cte} AS MATERIALIZED (" in src, cte
