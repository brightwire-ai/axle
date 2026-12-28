# rag-api schema migration

The tenant RAG database holds two tables, `documents` and `chunks`
(`chunks.embedding vector(N)` with an HNSW cosine index), plus `rag_schema`
recording the embedding model and dimension in use. The schema is owned by
`services/rag-api/app/schema.py`; the module's Sync hook
(`chart/templates/hook-migrate.yaml`, wave -1) runs `python -m app.migrate`
with the new image as the module role `rag_<slug>`, and the API re-applies the
same idempotent DDL at start-up as a safety net.

Prerequisite: the `vector` extension exists in `<slug>_rag`. Cloud SQL lets
only the instance admin create it, so the tenant provisioning Job creates it
as `postgres` (docs/runbooks/module-authoring.md 5); the module role never
needs `cloudsqlsuperuser`.

Schema versions (`rag_schema` holds one row per applied version): 1 is
`documents` + `chunks` + HNSW; 2 adds the lexical leg (`chunks.tsv`, a
generated `tsvector` with a GIN index), chunk context, document metadata,
`sync_state`, `eval_questions` and `eval_runs`; 3 collapses documents that share
a `source` (renamed files; the copy with embedded chunks and the latest update
wins) and adds a partial unique index on `source`. On the brightwire corpus
(933 documents, 8 201 chunks) v1 to v3 took 1.6 s and collapsed 174 duplicate
legacy rows (2026-09-27, local restore of the pre-upgrade backup).

Migrations are forward-only (`migrationsReversible: false`). A change of
embedding model or dimension is **not** a migration this hook performs: it
refuses to start when `chunks.embedding` is `vector(M)` and
`EMBEDDING_DIMENSIONS=N` differ. The procedure is: pre-upgrade backup (wave -3,
automatic), `DROP TABLE chunks` as the module role, bump `embedding.model` /
`embedding.dimensions` in the fleet entry, sync, then a forced indexer run
(`indexer.forceReindex=true` for one schedule) to re-embed the corpus.

## Embedding switch (Azure: plan unit A10 decision, A12 tooling)

On Azure the embedding model is `text-embedding-3-large` with `dimensions: 1536` (OpenAI shortening): the native
3,072 dimensions exceed pgvector's 2,000-dimension HNSW limit on `vector`, and 1,536 keeps `vector(1536)` and its
index. `halfvec` support is added only if the A10b eval requires 3,072 (`docs/runbooks/azure-foundation.md`,
"Embeddings on Azure"). The switch is the procedure above, once per spoke, run by
`tools/migrate/rag-reindex.sh <slug> [--model text-embedding-3-large] [--dimensions 1536]`:

1. Render: the fleet entry gets `embedding.model`, `embedding.dimensions`, `embedding.sendDimensions: true` and
   `indexer.forceReindex: true`; the spoke values get `gateway.memory.search.model` (the gateway's memorySearch
   index, class 4, is rebuilt on the same model). One PR (`--pr`, `--repo <owner/name>` opens it).
2. `--drop --yes` right before the merge: `DROP TABLE chunks` as the module role through the running rag-api pod
   (no-op when `chunks.embedding` already has the target dimension). The automatic pre-upgrade backup keeps the
   old corpus. A rag-api pod that restarts before the sync re-creates `vector(<old>)`; run `--drop` again.
3. Merge and sync: this hook creates `chunks` as `vector(1536)` and rewrites every `rag_schema` row to the new
   model and dimensions; the indexer's next run re-embeds every document (`forceReindex`). On a migrated spoke the
   restored dump's vectors were nulled by `tools/migrate/lib/sanitize-dump.py`, so nothing is lost.
4. After that run (`--status` shows `chunks` and `embedded` back at the document count): `--unset --pr` sets
   `indexer.forceReindex: false`.

Versioning: the migration set is the rag-api image digest pinned in
`chart/values.yaml` (`image`), recorded in `module.yaml` `spec.images`.
