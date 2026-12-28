---
name: memory-topology
description: "Named memory topologies (MT0–MT9) for routing multi-plane agent memory — MEMORY.md, memorySearch, MemPalace, RAG, recall, Planka shared state. Plan-time stamp + MEMORY_IN/OUT. Fleet-portable."
metadata:
  owner: axle-platform
  version: 1.0.0
  verification: fixtures/memory-topology.eval.yaml
  origin: "seed shared tier; triage KEEP (shipped in spoke-base 0.0.0-dev)"
---

# Memory Topology

**Fleet-portable.** Use at **plan time** and when answering questions that need durable knowledge. Pairs with **work-topology** (work *shape*) — this skill is memory *routing*.

Canonical planes: Hub Docs `architecture/memory-systems`  
Board protocol: skill `board-conventions`  
Research: Google Doc “Agent Memory Topology — Research Memo (2026-09-03)”  
Fusion skill: `recall`  
Deep store: MemPalace MCP · Docs: `rag-search` · Hot notes: `memory_search` / `memory_get`

**Freeze line:** Planes store. Recall retrieves. Topology routes. Manage keeps truth. Planka buses work; memory buses facts.

## When to use

- New multi-card project: stamp `memory_topology:` on EPIC + plan (with work `topology:`)  
- Any non-trivial question where plane choice is unclear  
- Done-gate for cards that change platform truth (invalidation / promotion)  
- Teaching spokes which plane is SoT for which fact class  

**Skip** for pure chit-chat with no durable fact (`MT0_working`).

## Planes (storage — do not invent new ones in P0)

| # | Plane | Tools | SoT for |
|---|-------|-------|---------|
| 1 | MEMORY.md + memory/* | inject, `memory_get`, edits | Hot decisions, pointers, prefs index |
| 2 | memorySearch | `memory_search` | Semantic over workspace markdown |
| 3 | MemPalace | `mempalace_*` | Verbatim episodes, diary, temporal KG |
| 4 | RAG | `rag-search` | External docs (wiki, PDF, Drive ingest) |
| 5 | recall | `recall` skill | Fused cross-plane answer + gap note |
| — | Planka + docs/ + evidence/ | cards, files | **Project/work state** (not long-term facts) |
| — | Skills / AGENTS / SOUL | skill load | **Procedural** how-to |

If `memory_search` errors (index/embed), say so and fall back: `memory_get` paths, MemPalace, or RAG — do not silently invent.

---

## Chooser (plan-time + query-time)

Answer in order; first solid match wins. Composite OK (e.g. `MT6_fused_recall` + `MT8_project_shared`).

1. **No durable fact / pure session?** → `MT0_working`  
2. **Standing decision, pointer, preference already curated?** → `MT1_hot_curated` (MEMORY.md)  
3. **“What did we write in workspace notes?”** → `MT2_workspace_semantic`  
4. **“What happened / who said / ops episode?”** → `MT3_episodic_palace`  
5. **Entity relation / validity / timeline fact?** → `MT4_semantic_kg`  
6. **Policy, wiki, PDF, customer doc?** → `MT5_doc_rag`  
7. **Answer may span notes + docs + KG / unclear?** → `MT6_fused_recall` (if `FEATURE_SPOKE_RECALL=1`; else manual MT2+MT3+MT5 with explicit gap note)  
8. **Whole-corpus themes / architecture overview?** → `MT7_graph_global` (**future**; until live, degrade to MT5/MT6 and label uncertainty)  
9. **In-flight project status, EDGE, card evidence?** → `MT8_project_shared`  
10. **Stale/contradictory memory, post-incident truth change, nightly hygiene?** → `MT9_manage`

**Default for ambiguous user questions on recall-enabled spokes:** `MT6_fused_recall`.  
**Default for carded multi-agent build:** `MT8_project_shared` for work state + `MT1`/`MT4`/`MT5` as required by domain.

---

## EPIC / plan stamp (multi-card)

```markdown
topology: T2_fork_join
memory_topology: MT6_fused_recall + MT8_project_shared
memory_width: planes used this epic (e.g. MEMORY, RAG, Planka)
risk_class: R0|R1|R2
```

Optional labels: `mem:fused-recall`, `mem:kg`, …

---

## Card brief additions

Keep WHAT/WHY/WHERE/CONSTRAINTS/VERIFY/EXIT (+ EDGE_IN/OUT when multi-node). Add when memory matters:

```markdown
## MEMORY_IN
<what must be read before work — plane + query or path; or "none">
## MEMORY_OUT
<what must be written/updated/invalidated on Done — plane + artifact; or "none">
```

**Done-gate for truth-changing cards (R1+):** MEMORY_OUT must include invalidate-or-update for superseded facts (KG `kg_invalidate` + MEMORY.md edit and/or RAG reindex note). Level-0 “I updated memory” without path/evidence is not enough.

`T0` / trivial cards may omit MEMORY_* when neither read nor write is needed.

---

## Catalog

### MT0_working — Session only

| | |
|--|--|
| **When** | Ephemeral Q&A; no fact to keep |
| **When not** | User said “remember”; decision will be reused |
| **Read** | Context window only |
| **Write** | None (or daily note if useful later) |
| **Failure** | Accidental MEMORY.md bloat |

### MT1_hot_curated — MEMORY.md first

| | |
|--|--|
| **When** | Standing decisions, fleet pointers, compressed index facts |
| **When not** | Long verbatim; large dumps (use palace/RAG) |
| **Read** | Injected MEMORY.md → `memory_get` for detail lines |
| **Write** | Short index lines; detail → `memory/*.md` or archive |
| **Cap** | Keep hot MEMORY under memcheck warn (~12k); compress per AGENTS Learning Loop |

### MT2_workspace_semantic — memory_search

| | |
|--|--|
| **When** | Paraphrase search over agent notes |
| **When not** | External corporate docs (RAG); typed entity graph (KG) |
| **Read** | `memory_search` → `memory_get` |
| **Write** | Via editing markdown (index auto) |
| **Failure** | Index down → fall back and report |

### MT3_episodic_palace — MemPalace verbatim / diary

| | |
|--|--|
| **When** | Past sessions, ops narrative, full context |
| **When not** | Need only one curated bullet (MT1) |
| **Read** | `mempalace_search`, diary_read |
| **Write** | drawers / diary_write (verbatim-friendly) |
| **Scope** | Prefer wing/room; avoid dumping scripts into default retrieval rooms |

### MT4_semantic_kg — Knowledge graph

| | |
|--|--|
| **When** | Entity–relation–validity questions |
| **When not** | Unstructured doc chunks only |
| **Read** | `mempalace_kg_query`, `kg_timeline` |
| **Write** | `kg_add` / `kg_invalidate` with dates |
| **Rule** | Facts change → invalidate old, add new (never silent overwrite without invalidate) |

### MT5_doc_rag — External documents

| | |
|--|--|
| **When** | Wiki, PDF, policy, ingested Drive/SharePoint |
| **When not** | Agent’s own MEMORY notes (MT1/MT2) |
| **Read** | `rag-search` |
| **Write** | indexer only (agents don’t hand-write vector store) |

### MT6_fused_recall — Cross-plane fusion

| | |
|--|--|
| **When** | “What do we know about X?” spanning notes+docs+KG |
| **When not** | Single-plane certainty; recall feature off |
| **Read** | `recall` (RRF + gap note) |
| **Write** | n/a (read path); follow MEMORY_OUT separately |
| **Guarantee** | Cite planes; surface stale/contradiction/missing; no fabricate below gate |

### MT7_graph_global — Corpus themes (future)

| | |
|--|--|
| **When** | Holistic themes, global summarization over large doc sets |
| **When not** | Factoid lookup |
| **Status** | **Not shipped.** Degrade to MT5/MT6 + uncertainty. Pilot candidate: LightRAG/community summaries on one corpus |

### MT8_project_shared — Multi-agent work bus

| | |
|--|--|
| **When** | Carded work, EDGE contracts, evidence, blockers |
| **When not** | Long-term tenant knowledge (use MT4/MT5) |
| **Read/Write** | Planka + `docs/` TDD + `docs/evidence/` |
| **Rule** | Coding subagents stay stateless — brief + card are the handoff; parent owns MEMORY_OUT |

### MT9_manage — Consolidate / invalidate / promote

| | |
|--|--|
| **When** | Nightly hygiene, post-incident, contradiction, MEMORY hardcap, palace noise |
| **Actions** | consolidate propose→apply; kg_invalidate; dreaming/promotion; archive MEMORY; mine excludes |
| **Default** | Propose-by-default for destructive merges; apply with evidence |

---

## Multi-agent scope (hybrid)

| Scope | Store | Who |
|-------|-------|-----|
| private | agent diary / private wing | one agent |
| agent | that agent’s procedural prefs | one agentId |
| project | Planka + docs/evidence | workers on board |
| tenant | RAG + tenant palace wings | spoke |
| fleet | hub docs, seed skills, model matrix | hub-published |

Do not put in-flight task state only in MemPalace drawers — use **MT8**.  
Do not put customer PDF bodies only in MEMORY.md — use **MT5**.

---

## Agentic retrieval map (the tenant admin diagram)

| Diagram | Topology |
|---------|----------|
| Local vector | MT2 / MT5 |
| Entity graph local | MT4 (+ MT3 provenance) |
| Global graph | MT7 (future) |
| External SQL/Web | tools / research egress (outside MT catalog) |
| Router | this chooser |
| Synthesis | MT6 recall synth or model with citations + gap note |

---

## Anti-patterns

- Mining entire script trees into default palace rooms  
- Treating chat as multi-agent SoT  
- Writing secrets into MEMORY or palace  
- Skipping invalidate when facts change  
- Calling every question “RAG”  
- GraphRAG fleet reindex before router doctrine (this skill) exists  
- Replacing MemPalace with a SaaS memory product as control plane  

---

## Verification (skill present)

```bash
test -f ~/.openclaw/skills/memory-topology/SKILL.md
grep -q MT6_fused_recall ~/.openclaw/skills/memory-topology/SKILL.md
grep -q MEMORY_IN ~/.openclaw/skills/memory-topology/SKILL.md
```

## Related

- `work-topology` · `recall` · `rag-search` · `implementation-plan` · `docs/memory-topology-tdd-plan.md` · `docs/memory-topology-improvement-log.md`
