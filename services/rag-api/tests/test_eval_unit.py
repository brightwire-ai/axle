"""Eval math: first hit rank, recall@k, MRR, p95."""

from app import eval as rag_eval


def _r(source, name="n"):
    return {"document_name": name, "citation": {"source": source}}


def test_first_hit_rank_by_source_then_name():
    res = [_r("s1"), _r("s2", "B"), _r("s3")]
    assert rag_eval.first_hit_rank(res, "s2", None) == 2
    assert rag_eval.first_hit_rank(res, None, "B") == 2
    assert rag_eval.first_hit_rank(res, "missing", "B") is None


def test_summarize():
    s = rag_eval.summarize([1, 2, None, 7])
    assert s == {
        "n": 4,
        "recall_at_5": 0.5,
        "recall_at_10": 0.75,
        "mrr": round((1 + 0.5 + 1 / 7) / 4, 4),
    }
    assert rag_eval.summarize([])["recall_at_5"] is None


def test_p95_and_qkey():
    assert rag_eval.p95([float(i) for i in range(1, 101)]) == 95.0
    assert rag_eval.p95([]) is None
    assert rag_eval.qkey("q ", "s", None) == rag_eval.qkey("q", "s", None)
    assert rag_eval.qkey("q", "s", None) != rag_eval.qkey("q", "t", None)
