"""Schema for the tenant RAG database (documents + chunks with pgvector).

Owned by the module migration hook (`python -m app.migrate`, Sync wave -1) and
re-applied idempotently by the API at start-up as a safety net. The `vector`
extension is created by the tenant provisioning Job as the Cloud SQL `postgres`
user (docs/runbooks/module-authoring.md 5); the module role must not need it.

Versions (one `rag_schema` row each, docs/plan/rag-platform-plan.md 2.1):
  1  documents, chunks (vector(N), HNSW cosine), rag_schema
  2  lexical leg (chunks.tsv generated tsvector + GIN), chunk context (section_path, page,
     token_count), document metadata (title, url, modified_at, updated_at, acl, sync_run_id,
     embed_profile), sync_state, eval_questions, eval_runs
  3  one document per source: duplicates left by renames are collapsed (the copy with
     embedded chunks and the latest update wins) and a partial unique index on source
     keeps it that way (RG06)
Every step is idempotent (IF NOT EXISTS) so a v1, v2 or fresh database converges.
"""

SCHEMA_VERSION = 3

# Text search configuration of the generated tsvector. Fixed at creation: changing it
# means dropping chunks.tsv (the next apply re-creates it).
TS_CONFIG = "english"


def ddl_v1(dimensions: int) -> list[str]:
    return [
        """
        CREATE TABLE IF NOT EXISTS documents (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            source TEXT,
            metadata JSONB DEFAULT '{}',
            created_at TIMESTAMPTZ DEFAULT NOW()
        );
        """,
        f"""
        CREATE TABLE IF NOT EXISTS chunks (
            id SERIAL PRIMARY KEY,
            document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
            content TEXT NOT NULL,
            embedding vector({int(dimensions)}),
            chunk_index INTEGER DEFAULT 0,
            metadata JSONB DEFAULT '{{}}'
        );
        """,
        "CREATE INDEX IF NOT EXISTS chunks_document_idx ON chunks (document_id);",
        "CREATE INDEX IF NOT EXISTS documents_source_idx ON documents (source);",
        "CREATE INDEX IF NOT EXISTS chunks_embedding_idx ON chunks USING hnsw (embedding vector_cosine_ops);",
        """
        CREATE TABLE IF NOT EXISTS rag_schema (
            version INTEGER PRIMARY KEY,
            embedding_model TEXT NOT NULL,
            embedding_dimensions INTEGER NOT NULL,
            applied_at TIMESTAMPTZ DEFAULT NOW()
        );
        """,
    ]


def ddl_v2() -> list[str]:
    return [
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS title TEXT;",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS url TEXT;",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS modified_at TIMESTAMPTZ;",
        # No default on ADD: a default would stamp every existing row with the same time and the
        # v3 dedupe could no longer tell the newer copy of a renamed document (created_at decides).
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;",
        "ALTER TABLE documents ALTER COLUMN updated_at SET DEFAULT NOW();",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS acl JSONB DEFAULT '{}';",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS sync_run_id TEXT;",
        # model/dimensions/task-type profile the document's chunks were embedded with; the
        # indexer re-embeds a document whose profile differs from the API's (flag flips,
        # model swaps) without a forced full run.
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS embed_profile TEXT;",
        "CREATE INDEX IF NOT EXISTS documents_collection_idx ON documents ((metadata->>'collection'));",
        "ALTER TABLE chunks ADD COLUMN IF NOT EXISTS section_path TEXT;",
        "ALTER TABLE chunks ADD COLUMN IF NOT EXISTS page INTEGER;",
        "ALTER TABLE chunks ADD COLUMN IF NOT EXISTS token_count INTEGER;",
        f"ALTER TABLE chunks ADD COLUMN IF NOT EXISTS tsv tsvector GENERATED ALWAYS AS (to_tsvector('{TS_CONFIG}', coalesce(section_path, '') || ' ' || content)) STORED;",
        "CREATE INDEX IF NOT EXISTS chunks_tsv_idx ON chunks USING gin (tsv);",
        """
        CREATE TABLE IF NOT EXISTS sync_state (
            source_name TEXT PRIMARY KEY,
            cursor TEXT,
            last_run_at TIMESTAMPTZ,
            last_ok_at TIMESTAMPTZ,
            counts JSONB DEFAULT '{}',
            error TEXT,
            updated_at TIMESTAMPTZ DEFAULT NOW()
        );
        """,
        """
        CREATE TABLE IF NOT EXISTS eval_questions (
            id SERIAL PRIMARY KEY,
            qkey TEXT UNIQUE NOT NULL,
            question TEXT NOT NULL,
            expected_source TEXT,
            expected_doc_name TEXT,
            tags JSONB DEFAULT '{}',
            created_at TIMESTAMPTZ DEFAULT NOW()
        );
        """,
        """
        CREATE TABLE IF NOT EXISTS eval_runs (
            id SERIAL PRIMARY KEY,
            ran_at TIMESTAMPTZ DEFAULT NOW(),
            mode TEXT NOT NULL,
            rerank BOOLEAN NOT NULL DEFAULT FALSE,
            origin TEXT,
            n INTEGER NOT NULL,
            recall_at_5 NUMERIC,
            recall_at_10 NUMERIC,
            mrr NUMERIC,
            p95_ms NUMERIC,
            embed_profile TEXT,
            details JSONB DEFAULT '{}'
        );
        """,
        "CREATE INDEX IF NOT EXISTS eval_runs_ran_at_idx ON eval_runs (ran_at DESC);",
    ]


# Collapse documents that share a source (a renamed file got a new name-derived id and the
# old row was never reconciled). Keeper: most embedded chunks, then latest update, then id.
DEDUPE_BY_SOURCE = """
WITH ranked AS (
    SELECT d.id,
           row_number() OVER (
               PARTITION BY d.source
               ORDER BY (SELECT count(c.embedding) FROM chunks c WHERE c.document_id = d.id) DESC,
                        coalesce(d.updated_at, d.created_at) DESC NULLS LAST,
                        d.id
           ) AS rn
    FROM documents d
    WHERE d.source IS NOT NULL
      AND d.source IN (SELECT source FROM documents WHERE source IS NOT NULL GROUP BY source HAVING count(*) > 1)
)
DELETE FROM documents WHERE id IN (SELECT id FROM ranked WHERE rn > 1)
"""


def ddl_v3() -> list[str]:
    return [
        DEDUPE_BY_SOURCE,
        "CREATE UNIQUE INDEX IF NOT EXISTS documents_source_uniq ON documents (source) WHERE source IS NOT NULL;",
    ]


def ddl(dimensions: int) -> list[str]:
    return ddl_v1(dimensions) + ddl_v2() + ddl_v3()


def existing_dimensions(cur) -> int | None:
    """vector(N) typmod of chunks.embedding, or None when the table does not exist."""
    cur.execute(
        "SELECT atttypmod FROM pg_attribute WHERE attrelid = to_regclass('public.chunks') AND attname = 'embedding'"
    )
    row = cur.fetchone()
    if not row or row[0] is None or row[0] < 0:
        return None
    return int(row[0])


def apply(conn, dimensions: int, model: str, create_extension: bool = False) -> dict:
    """Idempotent DDL. Refuses a dimension change (needs drop + full re-index)."""
    cur = conn.cursor()
    cur.execute("SELECT 1 FROM pg_extension WHERE extname = 'vector'")
    if not cur.fetchone():
        if create_extension:
            cur.execute("CREATE EXTENSION IF NOT EXISTS vector;")
        else:
            raise RuntimeError(
                "extension 'vector' is not installed in this database; create it as the instance admin (tenant provisioning Job)"
            )
    current = existing_dimensions(cur)
    if current is not None and current != dimensions:
        raise RuntimeError(
            f"chunks.embedding is vector({current}) but EMBEDDING_DIMENSIONS={dimensions}; "
            "a dimension change needs DROP TABLE chunks and a full re-index (migrations/migrate.md)"
        )
    deduped = 0
    for stmt in ddl(dimensions):
        cur.execute(stmt)
        if stmt is DEDUPE_BY_SOURCE:
            deduped = max(getattr(cur, "rowcount", 0) or 0, 0)
    for version in range(1, SCHEMA_VERSION + 1):
        cur.execute(
            "INSERT INTO rag_schema (version, embedding_model, embedding_dimensions) VALUES (%s, %s, %s) "
            "ON CONFLICT (version) DO UPDATE SET embedding_model = EXCLUDED.embedding_model, embedding_dimensions = EXCLUDED.embedding_dimensions",
            (version, model, dimensions),
        )
    conn.commit()
    cur.execute("SELECT count(*) FROM documents")
    docs = cur.fetchone()[0]
    cur.close()
    return {
        "schemaVersion": SCHEMA_VERSION,
        "dimensions": dimensions,
        "created": current is None,
        "documents": docs,
        "dedupedBySource": deduped,
    }
