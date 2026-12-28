import os

# Integration tests (tests/test_integration_pg.py) run against a real Postgres with pgvector when
# RAG_TEST_DATABASE_URL is set (docker run pgvector/pgvector:pg16); otherwise they skip.
if os.environ.get("RAG_TEST_DATABASE_URL"):
    os.environ["DATABASE_URL"] = os.environ["RAG_TEST_DATABASE_URL"]
    os.environ.setdefault("RAG_CREATE_EXTENSION", "true")
os.environ.setdefault("DATABASE_URL", "postgresql://test:test@localhost:5432/testdb")
os.environ.setdefault("EMBEDDING_API_KEY", "test-key")
os.environ.setdefault("EMBEDDING_BASE_URL", "http://llm-proxy.test:4000/v1")
os.environ.setdefault("RAG_API_TOKEN", "test-token-not-a-secret")
