"""Token-aware embedding batches (2026-09-28: Vertex refused a 100-chunk request at 20,924 input tokens)."""

from types import SimpleNamespace

import pytest
from app import config, main


def _fake_client(calls, limit_tokens=None):
    def create(**kwargs):
        batch = kwargs["input"]
        calls.append(len(batch))
        if (
            limit_tokens is not None
            and sum(main._estimate_tokens(t) for t in batch) > limit_tokens
        ):
            raise Exception(
                "Error code: 400 - Unable to submit request because the input token count is 20924 but the model supports up to 20000."
            )
        return SimpleNamespace(
            data=[
                SimpleNamespace(embedding=[0.0] * config.EMBEDDING_DIMENSIONS)
                for _ in batch
            ]
        )

    return SimpleNamespace(embeddings=SimpleNamespace(create=create))


def test_batches_respect_count_and_token_budget(monkeypatch):
    monkeypatch.setattr(config, "EMBEDDING_BATCH", 100)
    monkeypatch.setattr(config, "EMBEDDING_BATCH_TOKENS", 1000)
    monkeypatch.setattr(config, "EMBEDDING_CHARS_PER_TOKEN", 3)
    texts = ["x" * 600] * 10  # ~201 tokens each
    batches = main._token_batches(texts)
    assert [len(b) for b in batches] == [4, 4, 2]
    assert sum(len(b) for b in batches) == 10
    assert main._token_batches(["y"] * 250)[0] == ["y"] * 100, (
        "the count cap still applies"
    )
    assert main._token_batches(["z" * 9000]) == [["z" * 9000]], (
        "one oversized text is its own batch"
    )


def test_get_embeddings_keeps_order_and_splits_on_token_limit(monkeypatch):
    calls = []
    monkeypatch.setattr(
        config, "EMBEDDING_BATCH_TOKENS", 10_000_000
    )  # force one batch so the provider limit trips
    monkeypatch.setattr(config, "EMBEDDING_MAX_RETRIES", 3)
    monkeypatch.setattr(main, "openai_client", _fake_client(calls, limit_tokens=2000))
    monkeypatch.setattr(main.time, "sleep", lambda s: None)
    out = main.get_embeddings(["w" * 600] * 16)  # ~3216 est. tokens in one request
    assert len(out) == 16
    assert calls[0] == 16, "first try is the whole batch"
    assert calls.count(16) == 1, "a token-limit error is not retried unchanged"
    assert max(calls[1:]) <= 8


def test_single_oversized_text_raises_token_limit(monkeypatch):
    calls = []
    monkeypatch.setattr(main, "openai_client", _fake_client(calls, limit_tokens=10))
    monkeypatch.setattr(main.time, "sleep", lambda s: None)
    with pytest.raises(main.EmbeddingTokenLimit):
        main.get_embeddings(["v" * 300])
    assert calls == [1]
