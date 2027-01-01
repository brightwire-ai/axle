"""Environment contract for rag-api (Axle module rag-api).

Everything is read once at import. Nothing here logs or prints a value that
came from a Secret (PGPASSWORD, RAG_API_TOKEN, EMBEDDING_API_KEY).

Database (libpq names, the same the module hooks use):
  PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD   required unless DATABASE_URL is set
  PGSSLMODE                                    default "require" (Cloud SQL is TLS-only)
  DATABASE_URL                                 full DSN override (tests, local runs)
Embeddings (OpenAI-compatible; on Axle this is LiteLLM llm-proxy):
  EMBEDDING_BASE_URL   e.g. http://llm-proxy.platform.svc.cluster.local:4000/v1
  EMBEDDING_API_KEY    the tenant's LiteLLM virtual key (tenant--<slug>--LLM_PROXY_KEY)
  EMBEDDING_MODEL      default text-embedding-005 (Vertex, 768 native dims)
  EMBEDDING_DIMENSIONS default 768; must equal the vector(N) column of an existing schema
  EMBEDDING_SEND_DIMENSIONS  1|0; default 0 (fixed-dimension models reject the argument)
  EMBEDDING_MAX_RETRIES      default 5
  EMBEDDING_TASK_TYPES       1|0; default 0. Sends input_type RETRIEVAL_DOCUMENT on ingest and
                             RETRIEVAL_QUERY on search (LiteLLM maps it to the Vertex task_type).
                             Vertex embeds as RETRIEVAL_QUERY when none is sent, so flipping the
                             flag changes the embed profile and the indexer re-embeds the corpus.
Search (v2, docs/plan/rag-platform-plan.md 2.1):
  RAG_SEARCH_MODE_DEFAULT    hybrid|vector|lexical; default hybrid
  RAG_SEARCH_CANDIDATES      per-leg candidates before fusion; default 50
  RAG_SEARCH_PER_DOCUMENT    default diversity cap (chunks per document); default 3, 0 = none
  RAG_RRF_WEIGHT_LEXICAL     weight of the lexical leg in the fusion (vector leg = 1.0); default 0.5
  RAG_OPT_IN_COLLECTIONS     comma list searched only when named in filters.collection;
                             default conversations
  RAG_TS_CONFIG              text search configuration of the lexical leg; default english
                             (must match the generated chunks.tsv column, app/schema.py)
Rerank (app/rerank.py):
  RAG_RERANK_PROVIDER        none|litellm; default none
  RAG_RERANK_MODEL           LiteLLM model name; default semantic-ranker
  RAG_RERANK_DEFAULT         1|0; rerank when a request does not say; default 1 when a provider is set
  RAG_RERANK_TIMEOUT_S       default 2.0
  RAG_RERANK_POOL_VECTOR / _LEXICAL / _MAX   rerank the union of the vector top 20 and the lexical
                             top 10 plus the fused head, at most 40 records (one ranking query)
Item ACL (app/item_acl.py):
  RAG_ITEM_ACL               off|enforce; default off. off keeps the site-membership filter.
                             enforce requires an authoritative per-item allow and fail-closes
                             restricted rows when that allow is missing.
  RAG_ITEM_ACL_SOURCE        unavailable|graph; default unavailable. unavailable denies every
                             restricted row while enforce is on. graph asks Microsoft Graph with
                             the dedicated credential below (app/item_acl_graph.py). Indexing does
                             not use this credential.
  RAG_ITEM_ACL_TTL_S         cache lifetime for an allow or explicit deny; default 60, capped at 300
  RAG_ITEM_ACL_GRAPH_TENANT_ID / _CLIENT_ID / _CLIENT_SECRET
                             Entra application for the graph source. The secret is never logged.
                             Empty values fail closed. This is not the indexer credential.
  RAG_ITEM_ACL_GRAPH_TIMEOUT_S   per Graph call; default 5, clamped to 0.5..30
  RAG_ITEM_ACL_GRAPH_BASE / _LOGIN_BASE
                             default https://graph.microsoft.com/v1.0 and
                             https://login.microsoftonline.com. Other hosts are refused.
  RAG_ITEM_ACL_GRAPH_PROXY   optional http://egress-proxy.<namespace>.svc:port. Empty calls Graph
                             directly. Any other proxy is refused so the client secret is not sent
                             off the cluster proxy.
Eval (app/eval.py):
  RAG_EVAL_SEED_MODEL        chat model for POST /eval/seed; default gemini-2.5-flash-lite
Limits:
  RAG_INGEST_MAX_CHUNKS      ingest chunk count; default 10000
  RAG_INGEST_MAX_CHUNK_CHARS ingest chunk size in characters; default 100000
  RAG_QUERY_MAX_CHARS        search query length; default 8192
  RAG_DOCUMENTS_DEFAULT_LIMIT  GET /documents page size when limit is omitted and
                             RAG_DOCUMENTS_PAGE_WHEN_UNLIMITED is on; default 100
  RAG_DOCUMENTS_MAX_LIMIT      GET /documents maximum limit; default 1000
  RAG_DOCUMENTS_PAGE_WHEN_UNLIMITED  1|0; default 0. Off keeps GET /documents
                             unpaged when the caller sends no limit, so an older
                             indexer that lists without limit still sees every row.
                             Turn it on only after callers send limit and offset.
Auth:
  RAG_API_TOKEN        bearer expected on every endpoint except /health. Required:
                       an empty token refuses to start (the legacy service was open
                       in-cluster when the variable was unset). RAG_ALLOW_NO_AUTH=true
                       is for unit tests only.
Pool: RAG_DB_POOL_MIN (2) RAG_DB_POOL_MAX (8) RAG_DB_POOL_TIMEOUT (5.0 s)
Identity (informational): RAG_TENANT_SLUG
"""

import os


def _int(name: str, default: int) -> int:
    return int(os.environ.get(name, str(default)))


def _bool(name: str, default: bool) -> bool:
    v = os.environ.get(name, "").strip().lower()
    if v in ("1", "true", "yes"):
        return True
    if v in ("0", "false", "no"):
        return False
    return default


def database_dsn() -> str:
    url = os.environ.get("DATABASE_URL", "").strip()
    if url:
        return url
    missing = [
        k
        for k in ("PGHOST", "PGDATABASE", "PGUSER", "PGPASSWORD")
        if not os.environ.get(k)
    ]
    if missing:
        raise RuntimeError(
            f"database configuration incomplete: set DATABASE_URL or {', '.join(missing)}"
        )
    parts = {
        "host": os.environ["PGHOST"],
        "port": os.environ.get("PGPORT", "5432"),
        "dbname": os.environ["PGDATABASE"],
        "user": os.environ["PGUSER"],
        "password": os.environ["PGPASSWORD"],
        "sslmode": os.environ.get("PGSSLMODE", "require"),
        "connect_timeout": os.environ.get("PGCONNECT_TIMEOUT", "10"),
    }
    # libpq key=value form; values quoted so any password character survives.
    return " ".join(
        f"{k}='{str(v).replace(chr(92), chr(92) * 2).replace(chr(39), chr(92) + chr(39))}'"
        for k, v in parts.items()
    )


TENANT_SLUG = os.environ.get("RAG_TENANT_SLUG", "")
EMBEDDING_BASE_URL = os.environ.get("EMBEDDING_BASE_URL", "").strip()
EMBEDDING_API_KEY = os.environ.get("EMBEDDING_API_KEY", "") or os.environ.get(
    "OPENAI_API_KEY", ""
)
EMBEDDING_MODEL = os.environ.get("EMBEDDING_MODEL", "text-embedding-005")
EMBEDDING_DIMENSIONS = _int("EMBEDDING_DIMENSIONS", 768)
EMBEDDING_SEND_DIMENSIONS = _bool("EMBEDDING_SEND_DIMENSIONS", False)
EMBEDDING_MAX_RETRIES = _int("EMBEDDING_MAX_RETRIES", 5)
EMBEDDING_BATCH = _int("EMBEDDING_BATCH", 100)
# Estimated input tokens per embedding request. Vertex text-embedding-005 refuses a request over 20,000 input tokens
# (seen live 2026-09-28: "input token count is 20924 but the model supports up to 20000"); batches are cut to stay under
# this budget, estimating tokens as characters / EMBEDDING_CHARS_PER_TOKEN (conservative for prose and code).
EMBEDDING_BATCH_TOKENS = _int("EMBEDDING_BATCH_TOKENS", 15000)
EMBEDDING_CHARS_PER_TOKEN = max(1, _int("EMBEDDING_CHARS_PER_TOKEN", 3))
API_TOKEN = os.environ.get("RAG_API_TOKEN", "")
ALLOW_NO_AUTH = _bool("RAG_ALLOW_NO_AUTH", False)
DB_POOL_MIN = _int("RAG_DB_POOL_MIN", 2)
DB_POOL_MAX = _int("RAG_DB_POOL_MAX", 8)
DB_POOL_TIMEOUT_SEC = float(os.environ.get("RAG_DB_POOL_TIMEOUT", "5.0"))
CREATE_EXTENSION = _bool("RAG_CREATE_EXTENSION", False)
EMBEDDING_TASK_TYPES = _bool("EMBEDDING_TASK_TYPES", False)
SEARCH_MODE_DEFAULT = (
    os.environ.get("RAG_SEARCH_MODE_DEFAULT", "hybrid").strip() or "hybrid"
)
SEARCH_CANDIDATES = _int("RAG_SEARCH_CANDIDATES", 50)
SEARCH_PER_DOCUMENT = _int("RAG_SEARCH_PER_DOCUMENT", 3)
RRF_WEIGHT_LEXICAL = float(os.environ.get("RAG_RRF_WEIGHT_LEXICAL", "0.5"))
OPT_IN_COLLECTIONS = tuple(
    c.strip()
    for c in os.environ.get("RAG_OPT_IN_COLLECTIONS", "conversations").split(",")
    if c.strip()
)
TS_CONFIG = os.environ.get("RAG_TS_CONFIG", "english").strip() or "english"
RERANK_PROVIDER = os.environ.get("RAG_RERANK_PROVIDER", "none").strip().lower()
RERANK_MODEL = os.environ.get("RAG_RERANK_MODEL", "semantic-ranker").strip()
RERANK_DEFAULT = _bool("RAG_RERANK_DEFAULT", RERANK_PROVIDER not in ("", "none"))
RERANK_TIMEOUT_S = float(os.environ.get("RAG_RERANK_TIMEOUT_S", "2.0"))
RERANK_POOL_VECTOR = _int("RAG_RERANK_POOL_VECTOR", 20)
RERANK_POOL_LEXICAL = _int("RAG_RERANK_POOL_LEXICAL", 10)
RERANK_POOL_MAX = _int("RAG_RERANK_POOL_MAX", 40)
EVAL_SEED_MODEL = os.environ.get("RAG_EVAL_SEED_MODEL", "gemini-2.5-flash-lite").strip()
INGEST_MAX_CHUNKS = max(1, _int("RAG_INGEST_MAX_CHUNKS", 10000))
INGEST_MAX_CHUNK_CHARS = max(1, _int("RAG_INGEST_MAX_CHUNK_CHARS", 100000))
QUERY_MAX_CHARS = max(1, _int("RAG_QUERY_MAX_CHARS", 8192))
DOCUMENTS_MAX_LIMIT = max(1, _int("RAG_DOCUMENTS_MAX_LIMIT", 1000))
DOCUMENTS_DEFAULT_LIMIT = min(
    DOCUMENTS_MAX_LIMIT, max(1, _int("RAG_DOCUMENTS_DEFAULT_LIMIT", 100))
)
DOCUMENTS_PAGE_WHEN_UNLIMITED = _bool("RAG_DOCUMENTS_PAGE_WHEN_UNLIMITED", False)


def _item_acl_mode() -> str:
    mode = os.environ.get("RAG_ITEM_ACL", "off").strip().lower() or "off"
    if mode not in ("off", "enforce"):
        raise RuntimeError("RAG_ITEM_ACL must be 'off' or 'enforce'")
    return mode


def _item_acl_source() -> str:
    source = (
        os.environ.get("RAG_ITEM_ACL_SOURCE", "unavailable").strip().lower()
        or "unavailable"
    )
    if source not in ("unavailable", "graph"):
        raise RuntimeError("RAG_ITEM_ACL_SOURCE must be 'unavailable' or 'graph'")
    return source


def _item_acl_ttl() -> float:
    try:
        ttl = float(os.environ.get("RAG_ITEM_ACL_TTL_S", "60"))
    except ValueError as e:
        raise RuntimeError("RAG_ITEM_ACL_TTL_S must be a number of seconds") from e
    return min(300.0, max(0.0, ttl))


def _item_acl_graph_timeout() -> float:
    try:
        timeout = float(os.environ.get("RAG_ITEM_ACL_GRAPH_TIMEOUT_S", "5"))
    except ValueError as e:
        raise RuntimeError(
            "RAG_ITEM_ACL_GRAPH_TIMEOUT_S must be a number of seconds"
        ) from e
    return min(30.0, max(0.5, timeout))


ITEM_ACL_MODE = _item_acl_mode()
ITEM_ACL_ENFORCE = ITEM_ACL_MODE == "enforce"
ITEM_ACL_SOURCE = _item_acl_source()
ITEM_ACL_TTL_S = _item_acl_ttl()
ITEM_ACL_GRAPH_TENANT_ID = os.environ.get("RAG_ITEM_ACL_GRAPH_TENANT_ID", "").strip()
ITEM_ACL_GRAPH_CLIENT_ID = os.environ.get("RAG_ITEM_ACL_GRAPH_CLIENT_ID", "").strip()
ITEM_ACL_GRAPH_CLIENT_SECRET = os.environ.get("RAG_ITEM_ACL_GRAPH_CLIENT_SECRET", "")
ITEM_ACL_GRAPH_TIMEOUT_S = _item_acl_graph_timeout()
ITEM_ACL_GRAPH_BASE = os.environ.get(
    "RAG_ITEM_ACL_GRAPH_BASE", "https://graph.microsoft.com/v1.0"
).strip()
ITEM_ACL_GRAPH_LOGIN_BASE = os.environ.get(
    "RAG_ITEM_ACL_GRAPH_LOGIN_BASE", "https://login.microsoftonline.com"
).strip()
ITEM_ACL_GRAPH_PROXY = os.environ.get("RAG_ITEM_ACL_GRAPH_PROXY", "").strip()


def embed_profile() -> str:
    """Identifies how chunks are embedded; a change means the corpus must be re-embedded."""
    return f"{EMBEDDING_MODEL}/{EMBEDDING_DIMENSIONS}/{'doc' if EMBEDDING_TASK_TYPES else 'default'}"


def validate_auth_config() -> None:
    if not API_TOKEN and not ALLOW_NO_AUTH:
        raise RuntimeError(
            "RAG_API_TOKEN is empty; refusing to serve an unauthenticated RAG API (set RAG_ALLOW_NO_AUTH=true for tests only)"
        )
