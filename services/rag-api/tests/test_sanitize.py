"""NUL + surrogate sanitization (carried over from the legacy suite)."""

from app.main import (
    _has_surrogate,
    _is_retryable_embed_error,
    _sanitize_ingest_payload,
    _sanitize_text,
    _strip_nul,
    _strip_surrogates,
    _vec,
)


def test_strip_nul_basic():
    assert _strip_nul("a\x00b") == "ab"
    assert _strip_nul(None) is None


def test_strip_surrogates():
    dirty = "math\ud835X"
    assert _has_surrogate(dirty)
    clean = _strip_surrogates(dirty)
    assert clean == "mathX"
    clean.encode("utf-8")


def test_sanitize_payload_counts():
    name, source, meta, chunks, nul, sur = _sanitize_ingest_payload(
        "n\x00", "s", {"k\x00": "v\udc3b"}, ["c\x00", "ok"]
    )
    assert (name, source) == ("n", "s")
    assert meta == {"k": "v"}
    assert chunks == ["c", "ok"]
    assert nul == 3 and sur == 1


def test_permanent_errors_not_retried():
    assert not _is_retryable_embed_error(ValueError("x"))
    assert not _is_retryable_embed_error(
        RuntimeError("401 key not allowed to access model")
    )
    assert _is_retryable_embed_error(RuntimeError("connection reset"))


def test_vector_literal():
    assert _vec([0.5, 1.0]) == "[0.5,1.0]"
    assert _sanitize_text(None) is None
