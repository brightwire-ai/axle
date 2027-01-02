"""Hybrid retrieval for rag-api /search v2 (docs/plan/rag-platform-plan.md 2.1, PRD 5.2 L5).

Pipeline: vector top-N (pgvector HNSW, cosine) and lexical top-N (Postgres full text with
IDF-weighted term matches) -> reciprocal-rank fusion (k=60) -> optional rerank of the fused
head through LiteLLM -> min_score rule -> per-document diversity cap -> top_k.

`score` keeps its v1 meaning (cosine similarity) on every row that has a query embedding.
`min_score` filters on it in `vector` mode only; in `hybrid` and `lexical` modes a chunk the
lexical leg found is never dropped by it (an exact-term hit with a weak embedding match must
not be fused and then discarded, PRD v0.2 amendment 2).

The pure parts (tokenizing, fusion, the min_score rule, the diversity cap) are unit-tested
without a database; the SQL legs are exercised by tests/test_integration_pg.py.
"""

import re
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from psycopg2.extras import RealDictCursor

RRF_K = 60
MODES = ("hybrid", "vector", "lexical")
_TERM = re.compile(r"[^\W_]+", re.UNICODE)
MAX_TERMS = 32


@dataclass
class SearchParams:
    query: str
    top_k: int = 5
    min_score: float = 0.0
    mode: str = "hybrid"
    collection: str | None = None
    source_prefix: str | None = None
    modified_after: str | None = None
    rerank: bool = False
    per_document: int = 3
    candidates: int = 50
    opt_in_collections: tuple = ()
    w_lexical: float = 1.0
    pool_vector: int = 20
    pool_lexical: int = 10
    pool_max: int = 40
    # Access scope (2026-10-01): rows whose acl.visibility is not the canonical tenant label
    # (after trim and lower case) are returned only when access_all is set or their
    # acl.site_id / acl.site_url is in access_sites. Default: those rows stay hidden.
    # This is site membership, not an item ACL. RAG_ITEM_ACL=enforce adds that check before rerank
    # (app/item_acl.py). RAG_ITEM_ACL_SOURCE=graph is the opt-in Microsoft Graph checker.
    access_all: bool = False
    access_sites: tuple = ()


@dataclass
class Candidate:
    chunk_id: int
    vector_rank: int | None = None
    lexical_rank: int | None = None
    lexical_score: float | None = None
    fused: float = 0.0
    row: dict = field(default_factory=dict)
    rerank_score: float | None = None


def query_terms(query: str) -> list[str]:
    """Distinct lowercase word tokens (letters/digits), in order, at most MAX_TERMS."""
    seen: list[str] = []
    for t in _TERM.findall(query.lower()):
        if len(t) < 2 or t in seen:
            continue
        seen.append(t)
        if len(seen) >= MAX_TERMS:
            break
    return seen


def fuse(
    vector_ids: list[int],
    lexical: list[tuple[int, float]],
    k: int = RRF_K,
    w_vector: float = 1.0,
    w_lexical: float = 1.0,
) -> list[Candidate]:
    """Weighted reciprocal-rank fusion. Ranks are 1-based; ties keep vector order first.

    Default weights come from config (RAG_RRF_WEIGHT_LEXICAL, 0.5): on the brightwire corpus
    (2026-09-27, 32 synthetic questions, half paraphrase, half keyword) equal weights cost MRR on
    paraphrased questions (0.72 vs 0.74 vector-only) and 0.5 matched vector recall with a slightly
    higher MRR; the unit and integration tests keep exact-term hits on top at either weight."""
    by_id: dict[int, Candidate] = {}
    for rank, cid in enumerate(vector_ids, start=1):
        c = by_id.setdefault(cid, Candidate(chunk_id=cid))
        c.vector_rank = rank
        c.fused += w_vector / (k + rank)
    for rank, (cid, lscore) in enumerate(lexical, start=1):
        c = by_id.setdefault(cid, Candidate(chunk_id=cid))
        c.lexical_rank = rank
        c.lexical_score = lscore
        c.fused += w_lexical / (k + rank)
    return sorted(
        by_id.values(),
        key=lambda c: (-c.fused, c.vector_rank or 10**9, c.lexical_rank or 10**9),
    )


def passes_min_score(c: Candidate, mode: str, min_score: float) -> bool:
    if min_score <= 0:
        return True
    if mode != "vector" and c.lexical_rank is not None:
        return True
    score = c.row.get("score")
    return score is not None and score >= min_score


def cap_per_document(cands: list[Candidate], per_document: int) -> list[Candidate]:
    if per_document <= 0:
        return list(cands)
    counts: dict[str, int] = {}
    out = []
    for c in cands:
        doc = c.row.get("document_id")
        if counts.get(doc, 0) >= per_document:
            continue
        counts[doc] = counts.get(doc, 0) + 1
        out.append(c)
    return out


def _escape_like(s: str) -> str:
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _filters(p: SearchParams) -> tuple[str, list[Any]]:
    """WHERE fragment over chunks c JOIN documents d. Always excludes unembedded chunks."""
    sql = ["c.embedding IS NOT NULL"]
    args: list[Any] = []
    col_sql, col_args = collection_clause(p.collection, p.opt_in_collections)
    if col_sql:
        sql.append(col_sql)
        args += col_args
    if p.source_prefix:
        sql.append("d.source LIKE %s")
        args.append(_escape_like(p.source_prefix) + "%")
    if p.modified_after:
        sql.append(
            "coalesce(d.modified_at, d.updated_at, d.created_at) >= %s::timestamptz"
        )
        args.append(p.modified_after)
    acl_sql, acl_args = access_clause(p.access_all, p.access_sites)
    if acl_sql:
        sql.append(acl_sql)
        args += acl_args
    return " AND ".join(sql), args


def normalize_site(s: str) -> str:
    """Site URL or Graph site id in the form the access clause compares: lower case, no scheme, no trailing slash."""
    s = (s or "").strip().lower()
    if s.startswith("https://"):
        s = s[8:]
    elif s.startswith("http://"):
        s = s[7:]
    return s.rstrip("/")


def collection_clause(
    collection: str | None,
    opt_in_collections: tuple = (),
    *,
    include_opt_in: bool = False,
) -> tuple[str, list[Any]]:
    """WHERE fragment for collection scoping. Unnamed requests hide opt-in collections."""
    if collection:
        return "d.metadata->>'collection' = %s", [collection]
    if include_opt_in or not opt_in_collections:
        return "", []
    # Opt-in collections (e.g. conversations) are listed or searched only when named.
    return "coalesce(d.metadata->>'collection', '') <> ALL(%s)", [
        list(opt_in_collections)
    ]


def access_clause(access_all: bool, sites) -> tuple[str, list[Any]]:
    """SQL over documents d: hide restricted rows outside the caller's sites. Empty string = no restriction.

    visibility is trimmed and lower-cased before the check. After that normalisation only the
    canonical tenant label is unrestricted; any other value is treated as restricted (fail closed).
    """
    if access_all:
        return "", []
    keys = sorted({normalize_site(x) for x in (sites or ()) if normalize_site(x)})
    return (
        "(lower(btrim(coalesce(d.acl->>'visibility', 'tenant'))) = 'tenant'"
        " OR lower(coalesce(d.acl->>'site_id', '')) = ANY(%s)"
        " OR rtrim(regexp_replace(lower(coalesce(d.acl->>'site_url', '')), '^https?://', ''), '/') = ANY(%s))",
        [keys, keys],
    )


def vector_leg(cur, qvec: str, p: SearchParams) -> list[int]:
    where, args = _filters(p)
    cur.execute(
        f"""
        SELECT c.id FROM chunks c JOIN documents d ON d.id = c.document_id
        WHERE {where}
        ORDER BY c.embedding <=> %s::vector
        LIMIT %s
        """,
        (*args, qvec, p.candidates),
    )
    return [r[0] if not isinstance(r, dict) else r["id"] for r in cur.fetchall()]


def lexical_leg(
    cur, terms: list[str], p: SearchParams, ts_config: str = "english"
) -> list[tuple[int, float]]:
    """IDF-weighted term matching over chunks.tsv (BM25-style idf, no tf saturation).

    Each query term becomes its own tsquery so that a rare term ("SICHARGE") outweighs
    common ones; stop words collapse to an empty tsquery and are dropped. ts_rank_cd breaks
    ties inside the same idf sum."""
    if not terms:
        return []
    # MATERIALIZED (2026-09-28): Postgres 12+ inlines single-use CTEs, which turned the per-term document-frequency
    # count into a correlated subplan re-run for every matching chunk (Brightwire: 1,288 rows x 2 subplans, 2.7-4.6 s
    # per search). Materialized, the counts run once per term: 25 ms, identical results.
    where, args = _filters(p)
    cur.execute(
        f"""
        WITH terms AS (
            SELECT t, plainto_tsquery(%s::regconfig, t) AS tq FROM unnest(%s::text[]) AS t
        ), live AS (
            SELECT t, tq FROM terms WHERE numnode(tq) > 0
        ), total AS MATERIALIZED (
            SELECT greatest(count(*), 1) AS n FROM chunks WHERE embedding IS NOT NULL
        ), df AS MATERIALIZED (
            SELECT l.t, l.tq, (SELECT count(*) FROM chunks x WHERE x.embedding IS NOT NULL AND x.tsv @@ l.tq) AS n FROM live l
        ), weighted AS MATERIALIZED (
            SELECT tq, ln(1 + ((SELECT n FROM total) - n + 0.5) / (n + 0.5)) AS idf FROM df WHERE n > 0
        )
        SELECT c.id,
               sum(w.idf) AS idf_sum,
               max(ts_rank_cd(c.tsv, w.tq)) AS tie
        FROM chunks c
        JOIN documents d ON d.id = c.document_id
        JOIN weighted w ON c.tsv @@ w.tq
        WHERE {where}
        GROUP BY c.id
        ORDER BY idf_sum DESC, tie DESC, c.id
        LIMIT %s
        """,
        (ts_config, terms, *args, p.candidates),
    )
    rows = cur.fetchall()
    return [
        ((r["id"], float(r["idf_sum"])) if isinstance(r, dict) else (r[0], float(r[1])))
        for r in rows
    ]


def load_rows(cur, ids: list[int], qvec: str | None) -> dict[int, dict]:
    if not ids:
        return {}
    score_sql = "1 - (c.embedding <=> %s::vector)" if qvec else "NULL::float"
    args: list[Any] = [qvec] if qvec else []
    cur.execute(
        f"""
        SELECT c.id, c.document_id, d.name AS document_name, c.content AS chunk_content, c.chunk_index,
               {score_sql} AS score, c.metadata, c.section_path, c.page,
               d.title, d.url, d.source, d.metadata->>'collection' AS collection,
               d.acl AS document_acl, d.metadata AS document_metadata
        FROM chunks c JOIN documents d ON d.id = c.document_id
        WHERE c.id = ANY(%s)
        """,
        (*args, ids),
    )
    return {r["id"]: dict(r) for r in cur.fetchall()}


def apply_item_gate(
    cands: list[Candidate], item_keep: Callable[[dict], bool] | None
) -> list[Candidate]:
    """Drop rows the item gate denies. A failing gate denies the row. None keeps the site filter only."""
    if item_keep is None:
        return list(cands)
    kept = []
    for c in cands:
        try:
            ok = bool(item_keep(c.row))
        except Exception:  # noqa: BLE001 - fail closed: do not rerank or return the row
            ok = False
        if ok:
            kept.append(c)
    return kept


def run(
    conn,
    p: SearchParams,
    embed_query: Callable[[str], str],
    rerank_fn: Callable | None = None,
    ts_config: str = "english",
    item_keep: Callable[[dict], bool] | None = None,
) -> dict:
    """Returns {"results": [row dicts shaped for SearchResult], "timings": {...}}."""
    t0 = time.monotonic()
    if p.mode not in MODES:
        raise ValueError(f"mode must be one of {', '.join(MODES)}")
    qvec = embed_query(p.query) if p.mode in ("hybrid", "vector") else None
    t_embed = time.monotonic()
    cur = conn.cursor(cursor_factory=RealDictCursor)
    try:
        cur.execute(
            "SET LOCAL hnsw.ef_search = %s", (max(40, min(1000, p.candidates * 2)),)
        )
    except Exception:  # noqa: BLE001 - older pgvector without the GUC: default ef_search
        conn.rollback()
    vector_ids = vector_leg(cur, qvec, p) if qvec else []
    lexical = (
        lexical_leg(cur, query_terms(p.query), p, ts_config)
        if p.mode in ("hybrid", "lexical")
        else []
    )
    cands = fuse(vector_ids, lexical, w_lexical=p.w_lexical)
    rows = load_rows(cur, [c.chunk_id for c in cands], qvec)
    cur.close()
    for c in cands:
        c.row = rows.get(c.chunk_id, {})
    cands = [c for c in cands if c.row and passes_min_score(c, p.mode, p.min_score)]
    # Item decisions run before rerank so a denied title, snippet or chunk is not sent to the ranker.
    cands = apply_item_gate(cands, item_keep)
    t_sql = time.monotonic()
    rerank_error = None
    if p.rerank and rerank_fn is not None and cands:
        head = rerank_pool(cands, p)
        pooled = {id(c) for c in head}
        try:
            scores = rerank_fn(p.query, [_rerank_text(c.row) for c in head])
            for c, s in zip(head, scores, strict=False):
                c.rerank_score = s
            head.sort(
                key=lambda c: -(c.rerank_score if c.rerank_score is not None else -1e9)
            )
            cands = head + [c for c in cands if id(c) not in pooled]
        except Exception as e:  # noqa: BLE001 - rerank is an enhancement; fused order stands
            rerank_error = f"{type(e).__name__}: {str(e)[:200]}"
    t_rerank = time.monotonic()
    cands = cap_per_document(cands, p.per_document)[: p.top_k]
    results = [
        _shape(c, fused_rank, p, rerank_error)
        for fused_rank, c in enumerate(cands, start=1)
    ]
    return {
        "results": results,
        "timings": {
            "embed_ms": round((t_embed - t0) * 1000, 1),
            "sql_ms": round((t_sql - t_embed) * 1000, 1),
            "rerank_ms": round((t_rerank - t_sql) * 1000, 1),
            "total_ms": round((time.monotonic() - t0) * 1000, 1),
        },
    }


def rerank_pool(cands: list[Candidate], p: SearchParams) -> list[Candidate]:
    """What the reranker sees: the union of each leg's head (vector top pool_vector, lexical top
    pool_lexical) plus the fused head, in fused order, at most pool_max.

    Reranking only the fused head lost documents that the vector leg ranked well but lexical noise
    pushed down the fusion (tenant-a-energy canary 2026-09-27: hybrid+rerank recall@5 0.88 vs vector
    0.92); the union lets the reranker pick from what either leg is confident about."""
    fused_head = max(p.top_k, 10)
    out = []
    for i, c in enumerate(cands):
        if (
            i < fused_head
            or (c.vector_rank is not None and c.vector_rank <= p.pool_vector)
            or (c.lexical_rank is not None and c.lexical_rank <= p.pool_lexical)
        ):
            out.append(c)
            if len(out) >= p.pool_max:
                break
    return out


def _rerank_text(row: dict) -> str:
    return (row.get("chunk_content") or "")[:4000]


def _shape(c: Candidate, rank: int, p: SearchParams, rerank_error: str | None) -> dict:
    r = c.row
    retrieval: dict[str, Any] = {
        "mode": p.mode,
        "fused_rank": rank,
        "vector_rank": c.vector_rank,
        "lexical_rank": c.lexical_rank,
        "lexical": c.lexical_rank is not None,
    }
    if c.rerank_score is not None:
        retrieval["rerank_score"] = round(float(c.rerank_score), 6)
    if rerank_error:
        retrieval["rerank_error"] = rerank_error
    return {
        "document_id": r["document_id"],
        "document_name": r["document_name"],
        "chunk_content": r["chunk_content"],
        "chunk_index": r["chunk_index"],
        "score": float(r["score"]) if r.get("score") is not None else 0.0,
        "metadata": r.get("metadata") or {},
        "collection": r.get("collection"),
        "citation": {
            "title": r.get("title") or r["document_name"],
            "url": r.get("url"),
            "source": r.get("source"),
            "section_path": r.get("section_path"),
            "page": r.get("page"),
        },
        "retrieval": retrieval,
    }
