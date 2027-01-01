"""
rag-api: the tenant's long-term document memory (Axle module rag-api).

Port of the legacy Brightwire rag-api (FastAPI + pgvector), extended in v0.4.0 with hybrid
retrieval, citations and evaluation (docs/prd/rag-platform-prd.md, docs/plan/rag-platform-plan.md).
Every v1 request and response field is unchanged, so the v1 `rag-search` contract still works
(POST /search {query, top_k, min_score} -> bare JSON array of {document_id, document_name,
chunk_content, chunk_index, score, metadata}); v2 adds fields, never removes one.

Differences from the legacy service:
  * bearer auth is mandatory (RAG_API_TOKEN);
  * database from libpq env (PGHOST/PGUSER/... + PGSSLMODE=require) with a per-tenant role;
  * embeddings (and rerank) through LiteLLM (EMBEDDING_BASE_URL) with the tenant's own key;
  * schema owned by the migration hook (app.schema, app.migrate) with a dimension guard.

Endpoints:
  GET    /health                  no auth: db, pool, embedding model, embed profile, tenant
  POST   /ingest                  {document_id?, document_name, source?, metadata?, title?, url?,
                                   modified_at?, acl?, sync_run_id?, chunks: [str | {text, section_path?, page?, token_count?}]}
  POST   /search                  {query, top_k=5, min_score=0, mode?, filters?, rerank?, per_document?, candidates?}
  GET    /documents               ?collection= &include_unembedded=false &limit= &offset=
                                  omitted limit stays unpaged unless
                                  RAG_DOCUMENTS_PAGE_WHEN_UNLIMITED is on; a sent
                                  limit is capped at RAG_DOCUMENTS_MAX_LIMIT (1000)
  GET    /documents/{id}          ?chunks=a-b   full text by chunk
  DELETE /documents/{id}
  GET    /status                  collections, sources (sync_state), last eval runs, search config
  GET    /sync                    sync_state rows;  POST /sync/{source}  upsert one
  POST   /maintenance/purge-unembedded   {dry_run?, collection?}  documents with zero embedded chunks
  POST   /eval/questions          {questions: [...], replace_origin?}; GET /eval/questions ?origin=
  POST   /eval/seed               {n?, replace?, model?}  synthetic golden set from the corpus
  POST   /eval/run                {configs?: [{mode, rerank}], origin?, record?}
"""

import copy
import hashlib
import hmac
import json
import logging
import re
import time
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime
from typing import Any, Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from openai import OpenAI
from psycopg2 import pool as psycopg2_pool
from psycopg2.extras import RealDictCursor, execute_values
from pydantic import BaseModel, Field

from . import attribution, config, item_acl, schema
from . import eval as rag_eval
from . import rerank as rag_rerank
from . import search as rag_search

VERSION = "0.4.5"
log = logging.getLogger("rag-api")
logging.basicConfig(
    level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s"
)

_client_kwargs: dict[str, Any] = {"api_key": config.EMBEDDING_API_KEY or "unset"}
if config.EMBEDDING_BASE_URL:
    _client_kwargs["base_url"] = config.EMBEDDING_BASE_URL
openai_client = OpenAI(**_client_kwargs)

_db_pool: psycopg2_pool.ThreadedConnectionPool | None = None
_schema_ok = False


def _create_pool():
    global _db_pool
    _db_pool = psycopg2_pool.ThreadedConnectionPool(
        minconn=config.DB_POOL_MIN,
        maxconn=config.DB_POOL_MAX,
        dsn=config.database_dsn(),
    )


def _close_pool():
    global _db_pool
    if _db_pool is not None:
        _db_pool.closeall()
        _db_pool = None


@contextmanager
def _borrow(timeout_sec: float = config.DB_POOL_TIMEOUT_SEC):
    """Borrow a pooled connection with a bounded wait; PoolError after the deadline."""
    if _db_pool is None:
        raise RuntimeError("DB pool not initialised")
    deadline = time.monotonic() + timeout_sec
    while True:
        try:
            conn = _db_pool.getconn()
            break
        except psycopg2_pool.PoolError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.1)
    try:
        yield conn
    finally:
        try:
            conn.rollback()
        except Exception:  # noqa: BLE001
            pass
        _db_pool.putconn(conn)


def get_db():
    try:
        with _borrow() as conn:
            yield conn
    except psycopg2_pool.PoolError as exc:
        raise HTTPException(status_code=503, detail="db pool exhausted") from exc
    except RuntimeError as exc:
        if _db_pool is None:
            raise HTTPException(
                status_code=503, detail="db pool not initialised"
            ) from exc
        raise


def verify_token(authorization: str | None = Header(None)):
    if not config.API_TOKEN:
        if config.ALLOW_NO_AUTH:
            return
        raise HTTPException(status_code=503, detail="auth not configured")
    if not authorization:
        raise HTTPException(status_code=401, detail="Missing Authorization header")
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not hmac.compare_digest(
        token.strip(), config.API_TOKEN
    ):
        raise HTTPException(status_code=403, detail="Invalid token")


def reader_token() -> str:
    """Domain-separated read credential; rotating the API token revokes it too."""
    if not config.API_TOKEN:
        return ""
    return (
        "rag-read-v1."
        + hmac.new(
            config.API_TOKEN.encode(), b"axle/rag/read-only/v1", hashlib.sha256
        ).hexdigest()
    )


def verify_read_token(authorization: str | None = Header(None)):
    if config.API_TOKEN and authorization:
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() == "bearer" and hmac.compare_digest(
            token.strip(), reader_token()
        ):
            return "reader"
    return verify_token(authorization)


def _check_reader_scope(role, access_all=False, access_sites=()):
    """Chat has no trusted person identity; its reader credential cannot assert private scope."""
    if role == "reader" and (access_all or access_sites):
        raise HTTPException(
            status_code=403,
            detail="Read-only clients cannot assert a private access scope",
        )


def _ensure_schema():
    """Safety net behind the migration hook: idempotent DDL, dimension guard."""
    global _schema_ok
    with _borrow(timeout_sec=30.0) as conn:
        result = schema.apply(
            conn,
            config.EMBEDDING_DIMENSIONS,
            config.EMBEDDING_MODEL,
            config.CREATE_EXTENSION,
        )
    _schema_ok = True
    log.info("schema ready: %s", json.dumps(result))


@asynccontextmanager
async def lifespan(_app: FastAPI):
    config.validate_auth_config()
    _create_pool()
    try:
        _ensure_schema()
    except Exception as e:  # noqa: BLE001
        _close_pool()
        raise RuntimeError(f"schema check failed: {e}") from e
    log.info(
        json.dumps(
            {
                "type": "rag.start",
                "version": VERSION,
                "tenant": config.TENANT_SLUG,
                "model": config.EMBEDDING_MODEL,
                "dimensions": config.EMBEDDING_DIMENSIONS,
                "provider": config.EMBEDDING_BASE_URL or "openai",
            }
        )
    )
    yield
    _close_pool()


app = FastAPI(title="RAG API", version=VERSION, lifespan=lifespan)


@app.middleware("http")
async def axle_attribution(request, call_next):
    """Seat and human from the gateway, copied into the thread that runs the sync route."""
    human = (
        request.headers.get("x-axle-human") or request.headers.get("x-axle-actor") or ""
    )
    tokens = attribution.bind(request.headers.get("x-axle-agent") or "", human)
    try:
        return await call_next(request)
    finally:
        attribution.reset(tokens)


# --- Embeddings ---


def _is_retryable_embed_error(err: BaseException) -> bool:
    msg = str(err).lower()
    if any(
        m in msg
        for m in (
            "surrogates not allowed",
            "codec can't encode",
            "codec can't decode",
            "invalid unicode",
        )
    ):
        return False
    if isinstance(err, (UnicodeEncodeError, UnicodeDecodeError, ValueError)):
        return False
    # Auth / model allowlist problems are permanent; do not burn retries.
    if any(
        m in msg
        for m in (
            "401",
            "403",
            "invalid api key",
            "not allowed",
            "key not allowed to access model",
            "budget",
        )
    ):
        return False
    # An over-limit request fails the same way every time; get_embeddings splits it instead.
    if _is_token_limit_error(err):
        return False
    return True


def _is_token_limit_error(err: BaseException) -> bool:
    msg = str(err).lower()
    return "input token count" in msg or (
        "token" in msg
        and ("supports up to" in msg or "exceeds" in msg or "too many" in msg)
    )


class EmbeddingTokenLimit(RuntimeError):
    """The provider refused the request as over its input token limit."""


def _estimate_tokens(text: str) -> int:
    return len(text) // config.EMBEDDING_CHARS_PER_TOKEN + 1


def _token_batches(texts: list[str]) -> list[list[str]]:
    """Consecutive batches of at most EMBEDDING_BATCH texts and about EMBEDDING_BATCH_TOKENS estimated tokens (order kept)."""
    batches: list[list[str]] = []
    cur: list[str] = []
    cur_tokens = 0
    for t in texts:
        n = _estimate_tokens(t)
        if cur and (
            len(cur) >= config.EMBEDDING_BATCH
            or cur_tokens + n > config.EMBEDDING_BATCH_TOKENS
        ):
            batches.append(cur)
            cur, cur_tokens = [], 0
        cur.append(t)
        cur_tokens += n
    if cur:
        batches.append(cur)
    return batches


def _embed_batch(batch: list[str], task: str | None = None):
    kwargs: dict[str, Any] = {"model": config.EMBEDDING_MODEL, "input": batch}
    if config.EMBEDDING_SEND_DIMENSIONS:
        kwargs["dimensions"] = config.EMBEDDING_DIMENSIONS
    # LiteLLM maps input_type to the Vertex task_type (verified on 1.102, 2026-09-27).
    extra = attribution.proxy_extra(attribution.embed_job(task))
    if task and config.EMBEDDING_TASK_TYPES:
        extra["input_type"] = task
    kwargs["extra_body"] = extra
    last_err: BaseException | None = None
    for attempt in range(config.EMBEDDING_MAX_RETRIES):
        try:
            return openai_client.embeddings.create(**kwargs)
        except Exception as e:  # noqa: BLE001
            last_err = e
            if (
                not _is_retryable_embed_error(e)
                or attempt == config.EMBEDDING_MAX_RETRIES - 1
            ):
                break
            time.sleep(min(2**attempt, 30))
    cls = (
        EmbeddingTokenLimit
        if last_err is not None and _is_token_limit_error(last_err)
        else RuntimeError
    )
    raise cls(
        f"embedding call failed: {type(last_err).__name__}: {str(last_err)[:300]}"
    )


def _embed_split(batch: list[str], task: str | None) -> list[list[float]]:
    """Embed one batch; when the provider still says it is over its token limit, halve it and retry each half."""
    try:
        response = _embed_batch(batch, task)
    except EmbeddingTokenLimit:
        if len(batch) == 1:
            raise
        mid = len(batch) // 2
        return _embed_split(batch[:mid], task) + _embed_split(batch[mid:], task)
    vectors = [e.embedding for e in response.data]
    for v in vectors:
        if len(v) != config.EMBEDDING_DIMENSIONS:
            raise RuntimeError(
                f"embedding model returned {len(v)} dimensions, schema expects {config.EMBEDDING_DIMENSIONS}"
            )
    return vectors


def get_embeddings(texts: list[str], task: str | None = None) -> list[list[float]]:
    out: list[list[float]] = []
    for batch in _token_batches(texts):
        out.extend(_embed_split(batch, task))
    return out


def _vec(v: list[float]) -> str:
    return "[" + ",".join(repr(float(x)) for x in v) + "]"


# --- Sanitization (NUL bytes and UTF-16 surrogates break libpq and utf-8 encoding) ---


def _has_nul(value: str) -> bool:
    return "\x00" in value


def _has_surrogate(value: str) -> bool:
    return any(0xD800 <= ord(ch) <= 0xDFFF for ch in value)


def _strip_nul(value: str | None) -> str | None:
    if value is None or not _has_nul(value):
        return value
    return value.replace("\x00", "")


def _strip_surrogates(value: str | None) -> str | None:
    if value is None or not _has_surrogate(value):
        return value
    return value.encode("utf-8", errors="surrogatepass").decode(
        "utf-8", errors="ignore"
    )


def _sanitize_text(value: str | None) -> str | None:
    if value is None:
        return None
    return _strip_surrogates(_strip_nul(value))


def _sanitize_jsonable(obj: Any) -> Any:
    if isinstance(obj, str):
        return _sanitize_text(obj)
    if isinstance(obj, dict):
        return {
            (_sanitize_text(k) if isinstance(k, str) else k): _sanitize_jsonable(v)
            for k, v in obj.items()
        }
    if isinstance(obj, list):
        return [_sanitize_jsonable(v) for v in obj]
    return obj


def _count_dirty_strings(obj: Any, *, kind: str) -> int:
    check = _has_nul if kind == "nul" else _has_surrogate
    if isinstance(obj, str):
        return 1 if check(obj) else 0
    if isinstance(obj, dict):
        return sum(
            _count_dirty_strings(k, kind=kind) + _count_dirty_strings(v, kind=kind)
            for k, v in obj.items()
        )
    if isinstance(obj, list):
        return sum(_count_dirty_strings(v, kind=kind) for v in obj)
    return 0


def _sanitize_ingest_payload(
    document_name: str, source: str | None, metadata: dict, chunks: list[str]
):
    parts = [document_name, source, metadata or {}, *chunks]
    nul_hits = sum(_count_dirty_strings(p, kind="nul") for p in parts)
    surrogate_hits = sum(_count_dirty_strings(p, kind="surrogate") for p in parts)
    return (
        _sanitize_text(document_name) or "",
        _sanitize_text(source),
        _sanitize_jsonable(metadata or {}),
        [(_sanitize_text(c) or "") for c in chunks],
        nul_hits,
        surrogate_hits,
    )


# --- Models (contract shared with the rag-search skill, rag-mcp and rag-indexer) ---


class ChunkIn(BaseModel):
    text: str
    section_path: str | None = None
    page: int | None = None
    token_count: int | None = None


class IngestRequest(BaseModel):
    document_id: str | None = None
    document_name: str
    source: str | None = None
    metadata: dict = Field(default_factory=dict)
    chunks: list[str | ChunkIn]
    title: str | None = None
    url: str | None = None
    modified_at: str | None = None
    acl: dict = Field(default_factory=dict)
    sync_run_id: str | None = None


class SearchFilters(BaseModel):
    collection: str | None = None
    source_prefix: str | None = None
    modified_after: str | None = None


class AccessScope(BaseModel):
    """Who is asking, as the caller (rag-mcp) resolved it: every restricted row, or those of these sites."""

    all: bool = False
    sites: list[str] = Field(default_factory=list, max_length=500)


class SearchRequest(BaseModel):
    access: AccessScope | None = None
    query: str
    top_k: int = Field(default=5, ge=1, le=50)
    min_score: float = Field(default=0.0, ge=0.0, le=1.0)
    mode: Literal["hybrid", "vector", "lexical"] | None = None
    filters: SearchFilters = Field(default_factory=SearchFilters)
    rerank: bool | None = None
    per_document: int | None = Field(default=None, ge=0, le=50)
    candidates: int | None = Field(default=None, ge=5, le=200)


class Citation(BaseModel):
    title: str | None = None
    url: str | None = None
    source: str | None = None
    section_path: str | None = None
    page: int | None = None


class SearchResult(BaseModel):
    document_id: str
    document_name: str
    chunk_content: str
    chunk_index: int
    score: float
    metadata: dict
    collection: str | None = None
    citation: Citation | None = None
    retrieval: dict | None = None


class SyncState(BaseModel):
    cursor: str | None = None
    ok: bool = True
    counts: dict = Field(default_factory=dict)
    error: str | None = None


class PurgeRequest(BaseModel):
    dry_run: bool = False
    collection: str | None = None


class EvalQuestion(BaseModel):
    question: str
    expected_source: str | None = None
    expected_doc_name: str | None = None
    tags: dict = Field(default_factory=dict)


class EvalQuestionsRequest(BaseModel):
    questions: list[EvalQuestion]
    replace_origin: str | None = None


class EvalConfig(BaseModel):
    mode: Literal["hybrid", "vector", "lexical"] = "hybrid"
    rerank: bool = False


class EvalSeedRequest(BaseModel):
    n: int = Field(default=40, ge=1, le=200)
    kinds: list[Literal["paraphrase", "keyword"]] = Field(
        default_factory=lambda: ["paraphrase", "keyword"]
    )
    replace: bool = True
    model: str | None = None


class EvalRunRequest(BaseModel):
    configs: list[EvalConfig] | None = None
    origin: str | None = None
    record: bool = True


# --- Helpers ---


_WEEK_DATE = re.compile(r"^\d{4}-W\d{2}(-\d)?$", re.IGNORECASE)


def parse_timestamptz(value: str | None, field: str) -> str | None:
    """Return a timestamptz string, or raise 400 when the value is not usable."""
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise HTTPException(status_code=400, detail=f"{field} invalid")
    text = value.strip()
    # datetime.fromisoformat accepts ISO week dates; Postgres timestamptz does not.
    if _WEEK_DATE.match(text.split("T", 1)[0].split(" ", 1)[0]):
        raise HTTPException(status_code=400, detail=f"{field} invalid")
    candidate = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        datetime.fromisoformat(candidate)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"{field} invalid") from exc
    return text


def check_ingest_limits(chunks: list[str | ChunkIn]) -> None:
    if len(chunks) > config.INGEST_MAX_CHUNKS:
        raise HTTPException(
            status_code=400,
            detail=f"chunks exceed RAG_INGEST_MAX_CHUNKS={config.INGEST_MAX_CHUNKS}",
        )
    for chunk in chunks:
        text = chunk if isinstance(chunk, str) else chunk.text
        if len(text) > config.INGEST_MAX_CHUNK_CHARS:
            raise HTTPException(
                status_code=400,
                detail=(
                    "chunk exceeds RAG_INGEST_MAX_CHUNK_CHARS="
                    f"{config.INGEST_MAX_CHUNK_CHARS}"
                ),
            )


def check_query_length(query: str) -> None:
    if len(query) > config.QUERY_MAX_CHARS:
        raise HTTPException(
            status_code=400,
            detail=f"query exceeds RAG_QUERY_MAX_CHARS={config.QUERY_MAX_CHARS}",
        )


def public_document(doc: dict) -> dict:
    """Document fields returned to callers; the acl column stays internal."""
    out = dict(doc)
    out.pop("acl", None)
    out.pop("document_acl", None)
    return out


def _chunk_parts(chunks: list[str | ChunkIn]) -> list[dict]:
    out = []
    for c in chunks:
        if isinstance(c, str):
            out.append(
                {"text": c, "section_path": None, "page": None, "token_count": None}
            )
        else:
            out.append(
                {
                    "text": c.text,
                    "section_path": c.section_path,
                    "page": c.page,
                    "token_count": c.token_count,
                }
            )
    return out


def _search_params(req: SearchRequest) -> rag_search.SearchParams:
    rerank = config.RERANK_DEFAULT if req.rerank is None else req.rerank
    return rag_search.SearchParams(
        query=_sanitize_text(req.query) or "",
        top_k=req.top_k,
        min_score=req.min_score,
        mode=req.mode or config.SEARCH_MODE_DEFAULT,
        collection=req.filters.collection,
        source_prefix=req.filters.source_prefix,
        modified_after=req.filters.modified_after,
        rerank=bool(rerank) and rag_rerank.provider() is not None,
        per_document=config.SEARCH_PER_DOCUMENT
        if req.per_document is None
        else req.per_document,
        candidates=req.candidates or config.SEARCH_CANDIDATES,
        opt_in_collections=config.OPT_IN_COLLECTIONS,
        w_lexical=config.RRF_WEIGHT_LEXICAL,
        pool_vector=config.RERANK_POOL_VECTOR,
        pool_lexical=config.RERANK_POOL_LEXICAL,
        pool_max=config.RERANK_POOL_MAX,
        access_all=bool(req.access and req.access.all),
        access_sites=tuple(req.access.sites) if req.access else (),
    )


def _embed_query(q: str) -> str:
    return _vec(get_embeddings([q], task="RETRIEVAL_QUERY")[0])


def _do_search(conn, req: SearchRequest, item_keep=None) -> dict:
    check_query_length(req.query)
    parse_timestamptz(req.filters.modified_after, "modified_after")
    p = _search_params(req)
    if not p.query.strip():
        raise HTTPException(status_code=400, detail="query empty after sanitization")
    try:
        return rag_search.run(
            conn,
            p,
            _embed_query,
            rag_rerank.provider(),
            config.TS_CONFIG,
            item_keep=item_keep,
        )
    except RuntimeError as e:
        raise HTTPException(status_code=502, detail=str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


def _iso(v):
    return v.isoformat() if hasattr(v, "isoformat") else v


# --- Endpoints ---


@app.get("/health")
def health():
    pool_ok = False
    if _db_pool is not None:
        try:
            with _borrow(timeout_sec=2.0) as conn:
                cur = conn.cursor()
                cur.execute("SELECT 1;")
                cur.close()
                pool_ok = True
        except Exception:  # noqa: BLE001
            pass
    return {
        "status": "ok" if (pool_ok and _schema_ok) else "degraded",
        "db": "ok" if pool_ok else "unreachable",
        "schema": "ok" if _schema_ok else "pending",
        "schema_version": schema.SCHEMA_VERSION,
        "pool": {
            "pooled": True,
            "pool_min": config.DB_POOL_MIN,
            "pool_max": config.DB_POOL_MAX,
        },
        "embedding_model": config.EMBEDDING_MODEL,
        "embedding_dimensions": config.EMBEDDING_DIMENSIONS,
        "embed_profile": config.embed_profile(),
        "provider": config.EMBEDDING_BASE_URL or "openai",
        "auth": "bearer" if config.API_TOKEN else "none",
        "tenant": config.TENANT_SLUG,
        "version": VERSION,
    }


@app.post("/ingest")
def ingest(req: IngestRequest, conn=Depends(get_db), _=Depends(verify_token)):
    check_ingest_limits(req.chunks)
    parse_timestamptz(req.modified_at, "modified_at")
    parts = _chunk_parts(req.chunks)
    document_name, source, metadata, texts, nul_hits, surrogate_hits = (
        _sanitize_ingest_payload(
            req.document_name, req.source, req.metadata, [p["text"] for p in parts]
        )
    )
    if not document_name:
        raise HTTPException(
            status_code=400, detail="document_name empty after sanitization"
        )
    kept = [(t, p) for t, p in zip(texts, parts, strict=False) if t.strip()]
    if not kept:
        raise HTTPException(status_code=400, detail="chunks empty")
    title = _sanitize_text(req.title)
    url = _sanitize_text(req.url)
    acl = _sanitize_jsonable(req.acl or {})
    cur = conn.cursor()
    # One document per source (RG06): a renamed file keeps its id, so citations and the
    # indexer's hash map stay stable and the old row is not left behind as a duplicate.
    existing_id = None
    if source:
        cur.execute("SELECT id FROM documents WHERE source = %s", (source,))
        row = cur.fetchone()
        existing_id = row[0] if row else None
    doc_id = (
        req.document_id
        or existing_id
        or hashlib.sha256(
            f"{document_name}:{source or ''}".encode("utf-8", errors="surrogatepass")
        ).hexdigest()[:16]
    )
    if nul_hits or surrogate_hits:
        log.warning(
            "sanitized ingest nul=%s surrogate=%s chunks=%s doc_id=%s",
            nul_hits,
            surrogate_hits,
            len(kept),
            doc_id,
        )
    try:
        embeddings = get_embeddings([t for t, _ in kept], task="RETRIEVAL_DOCUMENT")
    except RuntimeError as e:
        raise HTTPException(status_code=502, detail=str(e)) from e
    if existing_id and existing_id != doc_id:
        cur.execute("DELETE FROM documents WHERE id = %s", (existing_id,))
    cur.execute(
        """
        INSERT INTO documents (id, name, source, metadata, title, url, modified_at, acl, sync_run_id, embed_profile, updated_at)
        VALUES (%s, %s, %s, %s, %s, %s, %s::timestamptz, %s, %s, %s, NOW())
        ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, source = EXCLUDED.source, metadata = EXCLUDED.metadata,
            title = EXCLUDED.title, url = EXCLUDED.url, modified_at = EXCLUDED.modified_at, acl = EXCLUDED.acl,
            sync_run_id = EXCLUDED.sync_run_id, embed_profile = EXCLUDED.embed_profile, updated_at = NOW();
        """,
        (
            doc_id,
            document_name,
            source,
            json.dumps(metadata),
            title,
            url,
            req.modified_at,
            json.dumps(acl),
            req.sync_run_id,
            config.embed_profile(),
        ),
    )
    cur.execute("DELETE FROM chunks WHERE document_id = %s;", (doc_id,))
    values = [
        (
            doc_id,
            t,
            _vec(emb),
            i,
            json.dumps(metadata),
            _sanitize_text(p["section_path"]),
            p["page"],
            p["token_count"],
        )
        for i, ((t, p), emb) in enumerate(zip(kept, embeddings, strict=False))
    ]
    execute_values(
        cur,
        "INSERT INTO chunks (document_id, content, embedding, chunk_index, metadata, section_path, page, token_count) VALUES %s",
        values,
        template="(%s, %s, %s::vector, %s, %s, %s, %s, %s)",
    )
    conn.commit()
    cur.close()
    return {
        "document_id": doc_id,
        "chunks_indexed": len(kept),
        "nul_bytes_stripped_fields": nul_hits,
        "surrogate_codepoints_stripped_fields": surrogate_hits,
        "replaced_document_id": existing_id
        if existing_id and existing_id != doc_id
        else None,
    }


@app.post(
    "/search", response_model=list[SearchResult], response_model_exclude_none=False
)
def search(
    req: SearchRequest,
    request: Request,
    conn=Depends(get_db),
    _=Depends(verify_read_token),
):
    _check_reader_scope(
        _, bool(req.access and req.access.all), req.access.sites if req.access else ()
    )
    # access.all widens the site filter only. The item gate reads the actor header, not this body.
    out = _do_search(conn, req, item_keep=item_acl.keep_for(request.headers))
    log.info(
        json.dumps(
            {
                "type": "rag.search",
                "mode": req.mode or config.SEARCH_MODE_DEFAULT,
                "results": len(out["results"]),
                **out["timings"],
            }
        )
    )
    return out["results"]


@app.get("/documents")
def list_documents(
    request: Request,
    collection: str | None = None,
    include_unembedded: bool = False,
    limit: int | None = Query(
        default=None,
        ge=1,
        le=config.DOCUMENTS_MAX_LIMIT,
    ),
    offset: int = Query(default=0, ge=0),
    access_all: bool = False,
    access_site: list[str] = Query(default=[]),
    conn=Depends(get_db),
    _=Depends(verify_read_token),
):
    if _ == "reader" and include_unembedded:
        raise HTTPException(
            status_code=403,
            detail="Read-only clients cannot access unembedded documents",
        )
    _check_reader_scope(_, access_all, access_site)
    where, args = [], []
    if collection:
        where.append("d.metadata->>'collection' = %s")
        args.append(collection)
    acl_sql, acl_args = rag_search.access_clause(access_all, access_site)
    if acl_sql:
        where.append(acl_sql)
        args += acl_args
    having = "" if include_unembedded else "HAVING COUNT(c.embedding) > 0"
    keep = item_acl.keep_for(request.headers)
    page_limit = limit
    if page_limit is None and config.DOCUMENTS_PAGE_WHEN_UNLIMITED:
        page_limit = config.DOCUMENTS_DEFAULT_LIMIT
    # Item ACL filtering happens after the query. Apply LIMIT only when that
    # filter is off, otherwise a page can come back short and a caller that
    # stops on a short page misses later rows.
    page = ""
    sql_args = list(args)
    if keep is None and page_limit is not None:
        page = "LIMIT %s OFFSET %s"
        sql_args += [page_limit, offset]
    cur = conn.cursor(cursor_factory=RealDictCursor)
    cur.execute(
        f"""
        SELECT d.id, d.name, d.source, d.metadata, d.created_at, d.title, d.url, d.modified_at, d.updated_at,
               d.embed_profile, d.acl, COUNT(c.id) AS chunk_count, COUNT(c.embedding) AS embedded_chunks
        FROM documents d LEFT JOIN chunks c ON c.document_id = d.id
        {"WHERE " + " AND ".join(where) if where else ""}
        GROUP BY d.id {having} ORDER BY d.created_at DESC, d.id {page};
        """,
        sql_args,
    )
    docs = item_acl.filter_listed(cur.fetchall(), keep)
    cur.close()
    if keep is not None and page_limit is not None:
        docs = docs[offset : offset + page_limit]
    elif keep is not None and offset:
        docs = docs[offset:]
    return docs


def _parse_range(spec: str | None) -> tuple[int, int]:
    if not spec:
        return 0, 99
    try:
        a, _, b = spec.partition("-")
        lo = int(a)
        hi = int(b) if b else lo
    except ValueError as exc:
        raise HTTPException(
            status_code=400, detail="chunks must look like 3 or 2-6"
        ) from exc
    if lo < 0 or hi < lo:
        raise HTTPException(status_code=400, detail="chunks range invalid")
    return lo, min(hi, lo + 99)


@app.get("/documents/{doc_id}")
def get_document(
    doc_id: str,
    request: Request,
    chunks: str | None = None,
    access_all: bool = False,
    access_site: list[str] = Query(default=[]),
    conn=Depends(get_db),
    _=Depends(verify_read_token),
):
    _check_reader_scope(_, access_all, access_site)
    lo, hi = _parse_range(chunks)
    acl_sql, acl_args = rag_search.access_clause(access_all, access_site)
    cur = conn.cursor(cursor_factory=RealDictCursor)
    cur.execute(
        f"""
        SELECT d.id, d.name, d.source, d.metadata, d.created_at, d.title, d.url, d.modified_at, d.updated_at, d.acl,
               (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id) AS chunk_count
        FROM documents d WHERE d.id = %s
        {"AND EXISTS (SELECT 1 FROM chunks visible WHERE visible.document_id = d.id AND visible.embedding IS NOT NULL)" if _ == "reader" else ""}
        {"AND " + acl_sql if acl_sql else ""}
        """,
        (doc_id, *acl_args),
    )
    doc = cur.fetchone()
    if not doc:
        cur.close()
        raise HTTPException(status_code=404, detail="Document not found")
    keep = item_acl.keep_for(request.headers)
    if keep is not None and not item_acl.safe_allow(keep, dict(doc)):
        cur.close()
        raise HTTPException(status_code=404, detail="Document not found")
    cur.execute(
        """
        SELECT chunk_index, content, section_path, page, token_count, (embedding IS NOT NULL) AS embedded
        FROM chunks WHERE document_id = %s AND chunk_index BETWEEN %s AND %s ORDER BY chunk_index
        """,
        (doc_id, lo, hi),
    )
    rows = cur.fetchall()
    cur.close()
    return {**public_document(dict(doc)), "chunks": rows, "range": [lo, hi]}


@app.delete("/documents/{doc_id}")
def delete_document(doc_id: str, conn=Depends(get_db), _=Depends(verify_token)):
    cur = conn.cursor()
    cur.execute("DELETE FROM documents WHERE id = %s RETURNING id;", (doc_id,))
    deleted = cur.fetchone()
    conn.commit()
    cur.close()
    if not deleted:
        raise HTTPException(status_code=404, detail="Document not found")
    return {"deleted": doc_id}


def _sync_rows(conn) -> dict:
    cur = conn.cursor(cursor_factory=RealDictCursor)
    cur.execute(
        "SELECT source_name, cursor, last_run_at, last_ok_at, counts, error FROM sync_state ORDER BY source_name"
    )
    rows = {
        r["source_name"]: {k: _iso(v) for k, v in r.items() if k != "source_name"}
        for r in cur.fetchall()
    }
    cur.close()
    return rows


@app.get("/sync")
def get_sync(conn=Depends(get_db), _=Depends(verify_token)):
    return _sync_rows(conn)


@app.post("/sync/{source_name}")
def put_sync(
    source_name: str, body: SyncState, conn=Depends(get_db), _=Depends(verify_token)
):
    if not source_name or len(source_name) > 100:
        raise HTTPException(status_code=400, detail="source name invalid")
    cur = conn.cursor()
    cur.execute(
        """
        INSERT INTO sync_state (source_name, cursor, last_run_at, last_ok_at, counts, error, updated_at)
        VALUES (%s, %s, NOW(), CASE WHEN %s THEN NOW() END, %s, %s, NOW())
        ON CONFLICT (source_name) DO UPDATE SET
            cursor = coalesce(EXCLUDED.cursor, sync_state.cursor),
            last_run_at = NOW(),
            last_ok_at = CASE WHEN %s THEN NOW() ELSE sync_state.last_ok_at END,
            counts = EXCLUDED.counts, error = EXCLUDED.error, updated_at = NOW()
        """,
        (
            source_name,
            body.cursor,
            body.ok,
            json.dumps(_sanitize_jsonable(body.counts)),
            (body.error or "")[:1000] or None,
            body.ok,
        ),
    )
    conn.commit()
    cur.close()
    return {"source": source_name, "ok": body.ok}


@app.get("/status")
def status(conn=Depends(get_db), _=Depends(verify_token)):
    cur = conn.cursor(cursor_factory=RealDictCursor)
    cur.execute(
        """
        SELECT coalesce(d.metadata->>'collection', '') AS collection,
               COUNT(DISTINCT d.id) FILTER (WHERE e.embedded > 0) AS documents,
               COUNT(DISTINCT d.id) FILTER (WHERE coalesce(e.embedded, 0) = 0) AS unembedded_documents,
               coalesce(sum(e.embedded), 0) AS embedded_chunks,
               COUNT(DISTINCT d.id) FILTER (WHERE e.embedded > 0 AND d.embed_profile IS DISTINCT FROM %s) AS stale_profile_documents,
               max(coalesce(d.updated_at, d.created_at)) AS last_updated
        FROM documents d
        LEFT JOIN (SELECT document_id, COUNT(embedding) AS embedded FROM chunks GROUP BY document_id) e ON e.document_id = d.id
        GROUP BY 1 ORDER BY 1
        """,
        (config.embed_profile(),),
    )
    collections = {}
    for r in cur.fetchall():
        collections[r["collection"] or "(none)"] = {
            "documents": int(r["documents"]),
            "unembedded_documents": int(r["unembedded_documents"]),
            "embedded_chunks": int(r["embedded_chunks"]),
            "stale_profile_documents": int(r["stale_profile_documents"]),
            "last_updated": _iso(r["last_updated"]),
        }
    cur.execute("SELECT count(*) AS n FROM eval_questions")
    questions = int(cur.fetchone()["n"])
    cur.close()
    return {
        "version": VERSION,
        "tenant": config.TENANT_SLUG,
        "schema_version": schema.SCHEMA_VERSION,
        "embedding": {
            "model": config.EMBEDDING_MODEL,
            "dimensions": config.EMBEDDING_DIMENSIONS,
            "task_types": config.EMBEDDING_TASK_TYPES,
            "profile": config.embed_profile(),
        },
        "search": {
            "default_mode": config.SEARCH_MODE_DEFAULT,
            "rrf_weight_lexical": config.RRF_WEIGHT_LEXICAL,
            "rerank_provider": config.RERANK_PROVIDER or "none",
            "rerank_model": config.RERANK_MODEL
            if config.RERANK_PROVIDER not in ("", "none")
            else None,
            "rerank_default": config.RERANK_DEFAULT,
            "opt_in_collections": list(config.OPT_IN_COLLECTIONS),
        },
        "collections": collections,
        "totals": {
            "documents": sum(c["documents"] for c in collections.values()),
            "unembedded_documents": sum(
                c["unembedded_documents"] for c in collections.values()
            ),
            "embedded_chunks": sum(c["embedded_chunks"] for c in collections.values()),
        },
        "sources": _sync_rows(conn),
        "eval": {"questions": questions, "last_runs": rag_eval.last_runs(conn)},
    }


@app.post("/maintenance/purge-unembedded")
def purge_unembedded(
    body: PurgeRequest = PurgeRequest(), conn=Depends(get_db), _=Depends(verify_token)
):
    """Delete documents with zero embedded chunks (the legacy rows restored with NULL vectors, R-D7)."""
    cur = conn.cursor()
    where, args = (
        [
            "NOT EXISTS (SELECT 1 FROM chunks c WHERE c.document_id = d.id AND c.embedding IS NOT NULL)"
        ],
        [],
    )
    if body.collection:
        where.append("d.metadata->>'collection' = %s")
        args.append(body.collection)
    cond = " AND ".join(where)
    if body.dry_run:
        cur.execute(f"SELECT count(*) FROM documents d WHERE {cond}", args)
        n = cur.fetchone()[0]
        cur.close()
        return {"dry_run": True, "would_delete": n}
    cur.execute(f"DELETE FROM documents d WHERE {cond}", args)
    n = cur.rowcount
    conn.commit()
    cur.close()
    log.info(
        json.dumps(
            {
                "type": "rag.purge_unembedded",
                "deleted": n,
                "collection": body.collection,
            }
        )
    )
    return {"dry_run": False, "deleted": n}


@app.post("/eval/questions")
def put_eval_questions(
    body: EvalQuestionsRequest, conn=Depends(get_db), _=Depends(verify_token)
):
    return rag_eval.upsert_questions(
        conn, [q.model_dump() for q in body.questions], body.replace_origin
    )


@app.get("/eval/questions")
def get_eval_questions(
    origin: str | None = None, conn=Depends(get_db), _=Depends(verify_token)
):
    return rag_eval.list_questions(conn, origin)


def _chat(system: str, user: str, model: str) -> str:
    resp = openai_client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
        temperature=0.2,
        max_tokens=120,
        extra_body=attribution.proxy_extra("rag-eval"),
    )
    return resp.choices[0].message.content or ""


@app.post("/eval/seed")
def eval_seed(
    body: EvalSeedRequest = EvalSeedRequest(),
    conn=Depends(get_db),
    _=Depends(verify_token),
):
    """Generate the synthetic golden set from this tenant's own corpus (chat model on the tenant key)."""
    model = body.model or config.EVAL_SEED_MODEL
    out = rag_eval.seed(
        conn,
        body.n,
        lambda s, u: _chat(s, u, model),
        replace=body.replace,
        opt_in_collections=config.OPT_IN_COLLECTIONS,
        kinds=tuple(body.kinds) or ("paraphrase",),
    )
    log.info(json.dumps({"type": "rag.eval_seed", "model": model, **out}))
    return {**out, "model": model}


def _default_eval_configs() -> list[dict]:
    cfgs = [{"mode": "vector", "rerank": False}, {"mode": "hybrid", "rerank": False}]
    if rag_rerank.provider() is not None:
        cfgs += [{"mode": "hybrid", "rerank": True}, {"mode": "vector", "rerank": True}]
    return cfgs


@app.post("/eval/run")
def eval_run(
    body: EvalRunRequest = EvalRunRequest(),
    conn=Depends(get_db),
    _=Depends(verify_token),
):
    configs = (
        [c.model_dump() for c in body.configs]
        if body.configs
        else _default_eval_configs()
    )

    def _search(q: dict) -> dict:
        # Maintenance identity: the nightly eval measures the corpus. It does not read an actor,
        # a purpose, or an item grant from the request. User search/list/fetch use keep_for instead.
        return _do_search(
            conn,
            SearchRequest(
                query=q["query"],
                mode=q["mode"],
                rerank=q["rerank"],
                top_k=q["top_k"],
                per_document=q.get("per_document"),
                access=AccessScope(all=True),
            ),
            item_keep=item_acl.maintenance_item_keep(),
        )

    runs = rag_eval.run(
        conn,
        configs,
        _search,
        origin=body.origin,
        record=body.record,
        embed_profile=config.embed_profile(),
    )
    log.info(json.dumps({"type": "rag.eval", "runs": runs}))
    return {"runs": runs}


@app.get("/tools/openapi.json", include_in_schema=False)
def tool_openapi(_=Depends(verify_read_token)):
    """The Chat tool server exposes only retrieval, never maintenance or ingestion."""
    spec = copy.deepcopy(app.openapi())
    allowed = {"/search": "post", "/documents": "get", "/documents/{doc_id}": "get"}
    descriptions = {
        "/search": (
            "rag_search",
            "Search tenant-approved documents. Cite the returned citation URL and title. Conversations require filters.collection=conversations.",
        ),
        "/documents": (
            "rag_list_documents",
            "List searchable tenant documents; use a collection filter and a bounded limit.",
        ),
        "/documents/{doc_id}": (
            "rag_fetch_document",
            "Fetch a document by a search result's document_id before quoting it. Cite its URL and title.",
        ),
    }
    spec["paths"] = {
        p: {method: spec["paths"][p][method]} for p, method in allowed.items()
    }
    spec["components"]["securitySchemes"] = {
        "bearerAuth": {"type": "http", "scheme": "bearer"}
    }
    for path, methods in spec["paths"].items():
        operation = next(iter(methods.values()))
        operation["operationId"], operation["description"] = descriptions[path]
        operation["security"] = [{"bearerAuth": []}]
        # Authentication is supplied by the tool server connection, never a model argument.
        operation["parameters"] = [
            p
            for p in operation.get("parameters", [])
            if p.get("in") != "header"
            and p.get("name") not in {"access_all", "access_site", "include_unembedded"}
        ]
    # Keep only referenced schemas so ingestion/evaluation shapes are absent too.
    schemas = spec["components"].get("schemas", {})
    schemas.get("SearchRequest", {}).get("properties", {}).pop("access", None)
    needed = set()

    def refs(value):
        if isinstance(value, dict):
            ref = value.get("$ref", "")
            if ref.startswith("#/components/schemas/"):
                name = ref.rsplit("/", 1)[-1]
                if name not in needed:
                    needed.add(name)
                    refs(schemas[name])
            for v in value.values():
                refs(v)
        elif isinstance(value, list):
            for v in value:
                refs(v)

    refs(spec["paths"])
    spec["components"]["schemas"] = {k: v for k, v in schemas.items() if k in needed}
    return spec
