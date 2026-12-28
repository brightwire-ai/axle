---
name: recall
description: >-
  Unified memory recall across the spoke's planes: memory_search (MEMORY.md, memory files,
  session transcripts), MemPalace (verbatim drawers, diary, knowledge graph) and the RAG
  document index. Use for "what do we know about X", "what did we decide about Y", meeting
  prep, or any question whose answer may span notes, past conversations and documents; the
  result is one ranked, cited answer with an explicit gap note. Do NOT use for a fact you can
  see in the current thread, or when one plane is clearly the right one (use it directly).
metadata:
  owner: axle-platform
  version: 1.0.0
  verification: fixtures/recall.eval.yaml
  origin: "seed spoke tier recall (recall_cli.py under the MemPalace venv, FEATURE_SPOKE_RECALL flag, RAG_TOKEN env); triage REWRITE: the fusion is now a tool-call procedure the agent runs itself, no scripts, no flag"
---

# recall (fused memory)

One question, every plane, one answer with provenance. The legacy spoke ran a Python fusion
CLI; on Axle you do the fan-out with tools and fuse by rank yourself. It degrades gracefully:
a plane that is missing or errors is reported in the gap note, the rest still answer.

## Planes and tools

| Plane | Tool | Holds |
|---|---|---|
| Hot notes | `memory_search` then `memory_get` | MEMORY.md, `memory/*.md` daily notes, and session transcripts when the platform indexes them |
| Deep store | `mempalace_search`, `mempalace_kg_query`, `mempalace_kg_timeline`, `mempalace_diary_read` | Verbatim episodes, decisions filed as drawers, entity facts with validity dates |
| Documents | `rag/rag_search` (skill `rag-search`) | Tenant documents indexed by the RAG module |

Absent tool = absent plane. Note it in the gap note ("RAG module not enabled on this spoke")
and continue.

## Procedure

1. **Frame the question** in one sentence; note the entities (people, projects, systems) and the
   time window if any.
2. **Fan out** (call in the same turn):
   - `memory_search` with the question (max results 8).
   - `mempalace_search` with a short keyword form of the question (limit 5); for entity or
     relation questions also `mempalace_kg_query` on each entity.
   - `rag/rag_search` with the full question (`top_k` 5) when documents could hold the answer.
3. **Fuse by rank, not by score.** Plane scores are not comparable. Take each plane's list in
   its own order and interleave: first of each plane, then second of each, and so on; a result
   that several planes return moves up. Drop exact duplicates.
4. **Grounding gate.** If nothing relevant came back from any plane, answer
   "insufficient grounding in memory" and say what you searched. Never fill the gap with a
   plausible guess.
5. **Compose** the answer from the top fused results with a citation per claim: `MEMORY.md`
   path and line, drawer id or wing/room, document name and chunk. Quote verbatim where wording
   matters (decisions, numbers, dates).
6. **Gap note** at the end, always, even when short:
   - stale: a source older than about 30 days on a topic that moves;
   - contradiction: two sources with the same subject and a different value, with both dates;
   - degraded: any plane that was absent or errored;
   - missing: what you expected to find and did not.

## Writing back (MEMORY_OUT)

recall is a read path. When the user confirms a decision or corrects a fact during the
exchange, route the write with `memory-topology`: a one-line index entry in MEMORY.md or a
dated note under `memory/`, the verbatim episode as a MemPalace drawer
(`mempalace_add_drawer`, wing = project, room = aspect), and for a changed fact
`mempalace_kg_invalidate` the old edge before `mempalace_kg_add` the new one. Never silently
overwrite.

## Rules

- Cite every claim; a fused answer without provenance is not a recall answer.
- Prefer the most recent source when two agree in kind but differ in date, and say so.
- Keep chat replies short: the fused summary plus citations; the full evidence list goes to a
  memo when it exceeds a screen (mattermost-comms / msteams-comms).
- `memory_search` failing on embeddings or index is a platform defect class: report it in the
  gap note and continue with the other planes; if it persists, a Control API `support` request.
- No secrets, tokens or credentials ever enter a memory plane, quoted or otherwise.

## Related

- `memory-topology` (chooser; MT6_fused_recall is this skill), `rag-search` (documents),
  MemPalace tools (`mempalace_status` for what the palace holds).
