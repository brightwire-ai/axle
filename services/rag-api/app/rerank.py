"""Rerank providers for /search v2 (docs/plan/rag-platform-plan.md 2.1).

RAG_RERANK_PROVIDER:
  none     (default) fused order is final
  litellm  POST {EMBEDDING_BASE_URL}/rerank (Cohere shape) with RAG_RERANK_MODEL on the tenant's
           LiteLLM key. On GCP the catalog maps the model to vertex_ai/semantic-ranker-default@latest
           (Vertex AI Ranking API); other forms map it to a cross-encoder. Every model call stays on
           the tenant key and the budget plane (PRD 16); the spoke pod needs no Google egress.

A provider returns one relevance score per input text, in input order. Errors raise; the
caller keeps the fused order and reports retrieval.rerank_error.
"""

import json
import urllib.error
import urllib.request
from collections.abc import Callable

from . import attribution, config


def _opener():
    # llm-proxy is a ClusterIP Service: never route it through HTTP(S)_PROXY.
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def litellm_rerank(
    query: str,
    texts: list[str],
    *,
    base_url: str,
    api_key: str,
    model: str,
    timeout: float,
    opener=None,
) -> list[float]:
    payload = {
        "model": model,
        "query": query,
        "documents": texts,
        "top_n": len(texts),
        "return_documents": False,
    }
    payload.update(attribution.proxy_extra("rag-rerank"))
    body = json.dumps(payload).encode()
    req = urllib.request.Request(
        base_url.rstrip("/") + "/rerank", data=body, method="POST"
    )
    req.add_header("Authorization", "Bearer " + api_key)
    req.add_header("Content-Type", "application/json")
    try:
        with (opener or _opener()).open(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        raise RuntimeError(
            f"rerank HTTP {e.code}: {e.read()[:200].decode(errors='replace')}"
        ) from None
    except urllib.error.URLError as e:
        raise RuntimeError(f"rerank unreachable: {e.reason}") from None
    scores: list[float | None] = [None] * len(texts)
    for item in payload.get("results") or []:
        idx = item.get("index")
        if isinstance(idx, int) and 0 <= idx < len(texts):
            scores[idx] = float(item.get("relevance_score", 0.0))
    if all(s is None for s in scores):
        raise RuntimeError("rerank returned no scores")
    # A text the provider left out ranks last.
    return [s if s is not None else -1.0 for s in scores]


def provider() -> Callable[[str, list[str]], list[float]] | None:
    name = config.RERANK_PROVIDER
    if name in ("", "none"):
        return None
    if name == "litellm":
        if not config.EMBEDDING_BASE_URL:
            return None

        def _fn(query: str, texts: list[str]) -> list[float]:
            return litellm_rerank(
                query,
                texts,
                base_url=config.EMBEDDING_BASE_URL,
                api_key=config.EMBEDDING_API_KEY,
                model=config.RERANK_MODEL,
                timeout=config.RERANK_TIMEOUT_S,
            )

        return _fn
    raise RuntimeError(f"unknown RAG_RERANK_PROVIDER {name!r} (none|litellm)")
