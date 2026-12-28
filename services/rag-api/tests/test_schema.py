"""Schema DDL shape and the dimension guard (no database needed)."""

import pytest
from app import schema


class _Cur:
    def __init__(self, rows):
        self.rows = list(rows)
        self.executed = []

    def execute(self, sql, params=None):
        self.executed.append(sql.strip().split()[0].upper())
        self._next = self.rows.pop(0) if self.rows else None

    def fetchone(self):
        return self._next

    def close(self):
        pass


class _Conn:
    def __init__(self, rows):
        self.cur = _Cur(rows)
        self.committed = False

    def cursor(self):
        return self.cur

    def commit(self):
        self.committed = True


def test_ddl_uses_requested_dimension_and_hnsw():
    stmts = schema.ddl(768)
    assert any("vector(768)" in s for s in stmts)
    assert any("hnsw" in s for s in stmts)


def test_apply_refuses_dimension_change():
    conn = _Conn([(1,), (1536,)])  # extension present, existing typmod 1536
    with pytest.raises(RuntimeError, match="vector\\(1536\\)"):
        schema.apply(conn, 768, "text-embedding-005")


def test_apply_requires_extension():
    conn = _Conn([None])
    with pytest.raises(RuntimeError, match="vector"):
        schema.apply(conn, 768, "m")


def test_apply_fresh_database():
    conn = _Conn(
        [(1,), None] + [None] * (len(schema.ddl(768)) + schema.SCHEMA_VERSION) + [(0,)]
    )
    out = schema.apply(conn, 768, "text-embedding-005")
    assert out["created"] is True and out["dimensions"] == 768
    assert out["schemaVersion"] == schema.SCHEMA_VERSION
    assert conn.committed


def test_v2_adds_lexical_leg_and_eval_tables():
    stmts = " ".join(schema.ddl_v2())
    assert "tsv tsvector GENERATED ALWAYS" in stmts and "USING gin (tsv)" in stmts
    for table in ("sync_state", "eval_questions", "eval_runs"):
        assert f"CREATE TABLE IF NOT EXISTS {table}" in stmts
    assert all(
        "IF NOT EXISTS" in s
        for s in schema.ddl_v2()
        if "ADD COLUMN" in s or "CREATE" in s
    )


def test_v3_dedupes_before_the_unique_index():
    v3 = schema.ddl_v3()
    assert v3[0] is schema.DEDUPE_BY_SOURCE
    assert "UNIQUE INDEX IF NOT EXISTS documents_source_uniq" in v3[1]
