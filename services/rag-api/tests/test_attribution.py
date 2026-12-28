"""Every rag-api proxy body carries an agent seat. A bare body fails the checker."""

from app import attribution, main


def test_bare_proxy_body_has_no_agent_and_production_bodies_do(monkeypatch):
    bare = {"model": "text-embedding-005", "input": ["chunk"]}
    assert attribution.call_has_agent(bare) is False
    try:
        attribution.require_agent_attribution(bare)
        raise AssertionError("bare body must fail")
    except AssertionError as exc:
        assert "agent attribution" in str(exc)

    seen = {}

    class _Emb:
        def create(self, **kwargs):
            seen["embed"] = kwargs

            class _Resp:
                data = []

            return _Resp()

    class _Chat:
        def create(self, **kwargs):
            seen["chat"] = kwargs

            class _Msg:
                content = "ok"

            class _Choice:
                message = _Msg()

            class _Resp:
                choices = [_Choice()]

            return _Resp()

    monkeypatch.setattr(
        main,
        "openai_client",
        type(
            "C",
            (),
            {"embeddings": _Emb(), "chat": type("Ch", (), {"completions": _Chat()})()},
        )(),
    )
    monkeypatch.setattr(main.config, "EMBEDDING_TASK_TYPES", True)
    monkeypatch.setattr(main.config, "TENANT_SLUG", "tenant-d")
    tokens = attribution.bind("sophia-marketing", "kc:user-1")
    try:
        main._embed_batch(["hello"], task="RETRIEVAL_QUERY")
        main._chat("system", "user", "gemini")
    finally:
        attribution.reset(tokens)

    embed = seen["embed"]["extra_body"]
    attribution.require_agent_attribution(embed)
    assert "agent:sophia-marketing" in embed["litellm_metadata"]["tags"]
    assert "job:rag-query" in embed["litellm_metadata"]["tags"]
    assert "tenant:tenant-d" in embed["litellm_metadata"]["tags"]
    assert "human:kc:user-1" in embed["litellm_metadata"]["tags"]
    assert embed["input_type"] == "RETRIEVAL_QUERY"

    index = attribution.proxy_extra("rag-index")
    assert "job:rag-index" in index["metadata"]["tags"]
    attribution.require_agent_attribution({"extra_body": index})

    chat = seen["chat"]["extra_body"]
    attribution.require_agent_attribution(chat)
    assert "job:rag-eval" in chat["metadata"]["tags"]

    tokens = attribution.bind("", "550e8400-e29b-41d4-a716-446655440000")
    try:
        rerank_tags = attribution.tags_for("rag-rerank")
        assert "agent:rag" in rerank_tags
        assert "human:msteams:550e8400-e29b-41d4-a716-446655440000" in rerank_tags
    finally:
        attribution.reset(tokens)
