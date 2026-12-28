"""Rerank through LiteLLM /rerank (Cohere shape); errors raise so the caller keeps the fused order."""

import io
import json
import urllib.error

import pytest
from app import config, rerank


class _Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class _Opener:
    def __init__(self, payload=None, error=None):
        self.payload, self.error, self.requests = payload, error, []

    def open(self, req, timeout=None):
        self.requests.append((req, timeout))
        if self.error:
            raise self.error
        return _Resp(json.dumps(self.payload).encode())


def test_scores_come_back_in_input_order():
    op = _Opener(
        {
            "results": [
                {"index": 1, "relevance_score": 0.9},
                {"index": 0, "relevance_score": 0.2},
            ]
        }
    )
    scores = rerank.litellm_rerank(
        "q",
        ["a", "b", "c"],
        base_url="http://llm/v1/",
        api_key="k",
        model="semantic-ranker",
        timeout=2.0,
        opener=op,
    )
    assert scores == [0.2, 0.9, -1.0]
    req, timeout = op.requests[0]
    assert req.full_url == "http://llm/v1/rerank" and timeout == 2.0
    body = json.loads(req.data)
    assert (
        body["model"] == "semantic-ranker"
        and body["documents"] == ["a", "b", "c"]
        and body["top_n"] == 3
    )
    assert req.get_header("Authorization") == "Bearer k"
    from app import attribution

    attribution.require_agent_attribution(body)
    assert (
        "agent:rag" in body["metadata"]["tags"]
        and "job:rag-rerank" in body["metadata"]["tags"]
    )
    assert (
        attribution.call_has_agent(
            {"model": "semantic-ranker", "query": "q", "documents": ["a"]}
        )
        is False
    )


def test_http_error_raises():
    err = urllib.error.HTTPError(
        "http://llm/v1/rerank", 400, "bad", {}, io.BytesIO(b"model not allowed")
    )
    with pytest.raises(RuntimeError, match="HTTP 400"):
        rerank.litellm_rerank(
            "q",
            ["a"],
            base_url="http://llm/v1",
            api_key="k",
            model="m",
            timeout=1,
            opener=_Opener(error=err),
        )


def test_empty_results_raise():
    with pytest.raises(RuntimeError, match="no scores"):
        rerank.litellm_rerank(
            "q",
            ["a"],
            base_url="http://llm/v1",
            api_key="k",
            model="m",
            timeout=1,
            opener=_Opener({"results": []}),
        )


def test_provider_selection(monkeypatch):
    monkeypatch.setattr(config, "RERANK_PROVIDER", "none")
    assert rerank.provider() is None
    monkeypatch.setattr(config, "RERANK_PROVIDER", "litellm")
    assert callable(rerank.provider())
    monkeypatch.setattr(config, "RERANK_PROVIDER", "vertex")
    with pytest.raises(RuntimeError, match="unknown"):
        rerank.provider()
