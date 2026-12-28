"""Retrieval evaluation (RG04, PRD 5.2 L7): golden questions -> recall@k, MRR.

A question names the document it expects by `expected_source` (preferred, exact match on
documents.source) or `expected_doc_name`. A run searches every question in one configuration
(mode, rerank), records the 1-based rank of the first chunk of an expected document (None when
it is not in the top 10) and writes one eval_runs row per configuration.

Questions carry tags.origin: `synthetic` (tools/rag/seed-eval.py, generated from the tenant's own
corpus) or `curated` (content repo documents/rag-eval.yaml); runs report each origin separately
when asked, and all questions by default.
"""

import hashlib
import json
import math
from collections.abc import Callable
from typing import Any

from psycopg2.extras import RealDictCursor

EVAL_DEPTH = 10


def qkey(
    question: str, expected_source: str | None, expected_doc_name: str | None
) -> str:
    raw = json.dumps([question.strip(), expected_source or "", expected_doc_name or ""])
    return hashlib.sha256(raw.encode()).hexdigest()[:24]


def first_hit_rank(
    results: list[dict], expected_source: str | None, expected_doc_name: str | None
) -> int | None:
    for i, r in enumerate(results, start=1):
        src = (r.get("citation") or {}).get("source")
        if expected_source and src == expected_source:
            return i
        if (
            expected_doc_name
            and not expected_source
            and r.get("document_name") == expected_doc_name
        ):
            return i
    return None


def summarize(ranks: list[int | None]) -> dict[str, Any]:
    n = len(ranks)
    if n == 0:
        return {"n": 0, "recall_at_5": None, "recall_at_10": None, "mrr": None}
    r5 = sum(1 for r in ranks if r is not None and r <= 5) / n
    r10 = sum(1 for r in ranks if r is not None and r <= 10) / n
    mrr = sum((1.0 / r) for r in ranks if r is not None) / n
    return {
        "n": n,
        "recall_at_5": round(r5, 4),
        "recall_at_10": round(r10, 4),
        "mrr": round(mrr, 4),
    }


def p95(values: list[float]) -> float | None:
    if not values:
        return None
    s = sorted(values)
    idx = max(0, math.ceil(0.95 * len(s)) - 1)
    return round(s[idx], 1)


def upsert_questions(
    conn, questions: list[dict], replace_origin: str | None = None
) -> dict:
    cur = conn.cursor()
    removed = 0
    if replace_origin:
        cur.execute(
            "DELETE FROM eval_questions WHERE tags->>'origin' = %s", (replace_origin,)
        )
        removed = cur.rowcount
    added = 0
    for q in questions:
        text = (q.get("question") or "").strip()
        if not text or not (q.get("expected_source") or q.get("expected_doc_name")):
            continue
        tags = dict(q.get("tags") or {})
        tags.setdefault("origin", "curated")
        cur.execute(
            """
            INSERT INTO eval_questions (qkey, question, expected_source, expected_doc_name, tags)
            VALUES (%s, %s, %s, %s, %s)
            ON CONFLICT (qkey) DO UPDATE SET tags = EXCLUDED.tags
            """,
            (
                qkey(text, q.get("expected_source"), q.get("expected_doc_name")),
                text,
                q.get("expected_source"),
                q.get("expected_doc_name"),
                json.dumps(tags),
            ),
        )
        added += 1
    conn.commit()
    cur.close()
    return {"upserted": added, "removed": removed}


def list_questions(conn, origin: str | None = None) -> list[dict]:
    cur = conn.cursor(cursor_factory=RealDictCursor)
    if origin:
        cur.execute(
            "SELECT id, question, expected_source, expected_doc_name, tags FROM eval_questions WHERE tags->>'origin' = %s ORDER BY id",
            (origin,),
        )
    else:
        cur.execute(
            "SELECT id, question, expected_source, expected_doc_name, tags FROM eval_questions ORDER BY id"
        )
    rows = [dict(r) for r in cur.fetchall()]
    cur.close()
    return rows


def live_sources(conn) -> tuple[set, set]:
    """Sources and names of documents that are searchable now (at least one embedded chunk)."""
    cur = conn.cursor()
    cur.execute(
        "SELECT d.source, d.name FROM documents d WHERE EXISTS (SELECT 1 FROM chunks c WHERE c.document_id = d.id AND c.embedding IS NOT NULL)"
    )
    rows = cur.fetchall()
    cur.close()
    return {r[0] for r in rows if r[0]}, {r[1] for r in rows}


def run(
    conn,
    configs: list[dict],
    search_fn: Callable[[dict], dict],
    *,
    origin: str | None = None,
    record: bool = True,
    embed_profile: str = "",
) -> list[dict]:
    """search_fn({query, mode, rerank, top_k, per_document}) -> {"results": [...], "timings": {...}}.

    Document-level metrics: one chunk per document in the results (per_document=1), so recall@5
    means five distinct documents. Questions whose expected document left the corpus (renamed,
    excluded, deleted) are skipped and counted as `stale` rather than scored as misses."""
    sources, names = live_sources(conn)
    all_q = list_questions(conn, origin)
    questions = [
        q
        for q in all_q
        if (q.get("expected_source") in sources)
        or (not q.get("expected_source") and q.get("expected_doc_name") in names)
    ]
    stale = len(all_q) - len(questions)
    out = []
    for cfg in configs:
        mode = cfg.get("mode", "hybrid")
        rerank = bool(cfg.get("rerank", False))
        ranks: list[int | None] = []
        by_kind: dict[str, list[int | None]] = {}
        latencies: list[float] = []
        misses = []
        errors = 0
        for q in questions:
            try:
                res = search_fn(
                    {
                        "query": q["question"],
                        "mode": mode,
                        "rerank": rerank,
                        "top_k": EVAL_DEPTH,
                        "per_document": 1,
                    }
                )
            except Exception as e:  # noqa: BLE001 - one failed question is a miss, not a failed run
                errors += 1
                ranks.append(None)
                misses.append({"id": q["id"], "error": str(e)[:160]})
                continue
            rank = first_hit_rank(
                res["results"], q.get("expected_source"), q.get("expected_doc_name")
            )
            ranks.append(rank)
            by_kind.setdefault(
                (q.get("tags") or {}).get("kind")
                or (q.get("tags") or {}).get("origin")
                or "other",
                [],
            ).append(rank)
            latencies.append(res.get("timings", {}).get("total_ms", 0.0))
            if rank is None or rank > 5:
                misses.append(
                    {
                        "id": q["id"],
                        "rank": rank,
                        "q": q["question"][:160],
                        "top": [r.get("document_name") for r in res["results"][:3]],
                    }
                )
        summary = {
            "mode": mode,
            "rerank": rerank,
            "origin": origin or "all",
            **summarize(ranks),
            "p95_ms": p95(latencies),
            "errors": errors,
            "stale": stale,
            "embed_profile": embed_profile,
            "by_kind": {k: summarize(v) for k, v in sorted(by_kind.items())},
        }
        if record and questions:
            cur = conn.cursor()
            cur.execute(
                """
                INSERT INTO eval_runs (mode, rerank, origin, n, recall_at_5, recall_at_10, mrr, p95_ms, embed_profile, details)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id
                """,
                (
                    mode,
                    rerank,
                    origin or "all",
                    summary["n"],
                    summary["recall_at_5"],
                    summary["recall_at_10"],
                    summary["mrr"],
                    summary["p95_ms"],
                    embed_profile,
                    json.dumps(
                        {
                            "misses": misses[:50],
                            "errors": errors,
                            "by_kind": summary["by_kind"],
                        }
                    ),
                ),
            )
            summary["run_id"] = cur.fetchone()[0]
            conn.commit()
            cur.close()
        out.append(summary)
    return out


SEED_PROMPTS = {}
SEED_PROMPTS["paraphrase"] = (
    "You write evaluation questions for a document search system. Read the passage and write ONE "
    "question that an employee or customer of this organisation might ask and that this passage answers. "
    "Paraphrase: do not copy the passage's rare words, product codes, names or exact phrases, and do not "
    "mention 'the passage' or 'the document'. Reply with the question only, on one line."
)
SEED_PROMPTS["keyword"] = (
    "You write evaluation queries for a document search system. Read the passage and write ONE short search "
    "query (3 to 8 words) that someone would type to find it, built around a distinctive name, product, "
    "identifier, number or term that appears in the passage. Reply with the query only, on one line, ending "
    "with a question mark."
)
SEED_PROMPT = SEED_PROMPTS["paraphrase"]


def seed_candidates(conn, n: int, opt_in_collections: tuple = ()) -> list[dict]:
    """One substantial embedded chunk from each of n documents, sampled deterministically."""
    cur = conn.cursor(cursor_factory=RealDictCursor)
    cur.execute(
        """
        SELECT d.id, d.name, d.source, d.metadata->>'collection' AS collection, c.content, c.chunk_index
        FROM documents d
        JOIN LATERAL (
            SELECT content, chunk_index FROM chunks
            WHERE document_id = d.id AND embedding IS NOT NULL AND length(content) >= 300
            ORDER BY md5(content) LIMIT 1
        ) c ON TRUE
        WHERE coalesce(d.metadata->>'collection', '') <> ALL(%s)
        ORDER BY md5(d.id)
        LIMIT %s
        """,
        (list(opt_in_collections), n),
    )
    rows = [dict(r) for r in cur.fetchall()]
    cur.close()
    return rows


def seed(
    conn,
    n: int,
    chat_fn: Callable[[str, str], str],
    *,
    replace: bool = True,
    opt_in_collections: tuple = (),
    kinds: tuple = ("paraphrase", "keyword"),
) -> dict:
    """Synthetic golden set (tags.origin synthetic): one generated question per sampled document.

    Kinds alternate over the sample: `paraphrase` questions avoid the passage's wording (they
    measure semantic recall), `keyword` queries are built around a distinctive term (they
    measure exact-term recall, where the lexical leg matters)."""
    questions, failed = [], 0
    for i, c in enumerate(seed_candidates(conn, n, opt_in_collections)):
        kind = kinds[i % len(kinds)]
        try:
            q = (
                (chat_fn(SEED_PROMPTS[kind], c["content"][:3000]) or "")
                .strip()
                .splitlines()[0]
                .strip()
                .strip('"')
            )
        except Exception:  # noqa: BLE001 - one failed generation is skipped
            failed += 1
            continue
        if not (10 <= len(q) <= 300) or not q.endswith("?"):
            failed += 1
            continue
        questions.append(
            {
                "question": q,
                "expected_source": c["source"],
                "expected_doc_name": None if c["source"] else c["name"],
                "tags": {
                    "origin": "synthetic",
                    "kind": kind,
                    "chunk_index": c["chunk_index"],
                    "collection": c["collection"],
                },
            }
        )
    res = upsert_questions(conn, questions, "synthetic" if replace else None)
    return {**res, "generated": len(questions), "failed": failed}


def last_runs(conn, limit: int = 6) -> list[dict]:
    cur = conn.cursor(cursor_factory=RealDictCursor)
    cur.execute(
        """
        SELECT DISTINCT ON (mode, rerank, origin) id, ran_at, mode, rerank, origin, n, recall_at_5, recall_at_10, mrr, p95_ms, embed_profile
        FROM eval_runs ORDER BY mode, rerank, origin, ran_at DESC
        """
    )
    rows = []
    for r in cur.fetchall()[:limit]:
        d = dict(r)
        for k in ("recall_at_5", "recall_at_10", "mrr", "p95_ms"):
            if d.get(k) is not None:
                d[k] = float(d[k])
        d["ran_at"] = d["ran_at"].isoformat() if d.get("ran_at") else None
        rows.append(d)
    cur.close()
    return rows
