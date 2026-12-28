---
name: rag-search
description: >-
  Search over the documents loaded into the business's document index (wiki pages, published
  documents, PDFs and office files the indexer ingested, and connector collections such as
  Drive or SharePoint only where the business has them). Hybrid search: works for full questions
  and for exact names, product codes, numbers and clause references. Use when a question is
  about documented knowledge ("is there a doc on this?", policies, procedures, customer
  material) or before answering from memory alone. Do NOT use for your own notes
  (memory_search), for past agent conversations, for files that were never loaded into the
  index, or for anything on the public web (web search).
metadata:
  owner: axle-platform
  version: 2.0.0
  verification: fixtures/rag-search.eval.yaml
  origin: "seed shared tier rag-search (curl helper script, RAG_URL/RAG_TOKEN env); triage REWRITE onto the rag MCP tool: spokes have no exec and no credentials in skill env. 2.0.0: rag-api 0.4.0 hybrid search, citations, collections, rag_fetch_document (axle docs/plan/rag-platform-plan.md RG06)"
---

# RAG search (tenant document memory)

The spoke's RAG module (`rag-api`) keeps the tenant's documents chunked, embedded and
keyword-indexed. You reach it through three MCP tools the gateway starts for you; nothing else
in this skill runs a command.

| Tool | Use |
|---|---|
| `rag/rag_search` | `query`; optional `top_k` (default 5, max 50), `collection`, `modified_after` (ISO date), `mode` (`hybrid` default, `vector`, `lexical`), `rerank`, `per_document`, `min_score` |
| `rag/rag_fetch_document` | `document_id` from a search hit, optional `chunk_range` ("3-6"): read the surrounding text before quoting |
| `rag/rag_list_documents` | What is indexed right now; optional `collection`, `limit`, `offset` |

The `rag_search` description lists the collections that exist for this tenant and when each was
last updated. `docs` is the tenant docs bucket (wiki and published documents). A connector
collection (`drive`, `sharepoint`, `meetings`) exists
only when the tenant has that source configured: never claim a Drive or SharePoint file is
searchable unless its collection is listed.
`conversations` (curated chat threads) is opt-in: it is searched only when you pass
`collection: conversations`.

The token and the service address are wired by the platform; you never see or set them. If the
tools are absent from your tool list, the module is not enabled for this spoke: say so and use
the other planes (memory-topology MT5 is unavailable), do not invent a document.

## When to use

- The user asks about documentation, a process, a policy, a customer or project document.
- You are about to state a fact that a document would settle. Search first, then answer.
- Meeting prep or "what do we know about X" when documents may exist (pair with `recall`).

## Procedure

1. Write the query as a full question ("what is the escalation path for a Sev-2 incident?").
   When the user names something exact (a product code, a person, a clause number, an invoice
   id), keep that exact term in the query: the hybrid search matches it literally.
2. Call `rag/rag_search` with `top_k` 5. Narrow with `collection` or `modified_after` when the
   user says where or how recent ("in the SharePoint site", "this quarter"). Each hit carries
   `document_name`, `chunk_index`, `score`, `content`, a `citation` (title, url, source,
   section_path, page) and `retrieval` (how it was found).
3. Judge relevance by reading the content, not by `score` alone: a hit found by keyword
   (`retrieval.lexical: true`) can have a low `score` and still be the right passage. Weak or
   empty results: rephrase once from a different angle, or raise `top_k` to 10. Two misses
   means the corpus does not cover it; report that plainly.
4. Before quoting numbers, dates or policy wording, call `rag/rag_fetch_document` with the hit's
   `document_id` and a `chunk_range` around its `chunk_index` so you read the whole passage.
5. Answer from what you read and cite it: `citation.title` with `citation.section_path` or
   `page`, and `citation.url` when present (link it). Quote short passages verbatim when the
   wording matters. Never present text you did not read as fact.
6. Several documents disagree: say which says what and when each was modified; do not merge
   them into one confident sentence.

## Rules

- Read-only. Indexing is the module's job (the rag-indexer follows the tenant docs bucket and,
  where configured, the tenant's connectors); ask the tenant admin, through a Control API
  `support` request, to add or refresh a source.
- Results are tenant-scoped by construction; never claim to search another tenant.
- Do not paste whole chunks into a chat thread when a two-line summary with a citation does.
  Long answers go to a memo (mattermost-comms / msteams-comms).
- Tool errors (`rag-api unreachable`, `HTTP 401/403`, `HTTP 5xx`) are platform defects: state
  the error class in one line, answer from the other planes with a gap note, and file a
  Control API `support` request if it persists across a retry.

## Related

- `memory-topology` (plane chooser: MT5_doc_rag is this skill), `recall` (fused cross-plane
  answer), `memory_search` (your own MEMORY.md and memory files), MemPalace tools
  (`mempalace_search`, `mempalace_kg_query`).
