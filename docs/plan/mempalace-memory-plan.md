# MemPalace memory layer: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0), v0.1 2026-10-20. Casey: "take the recommendations on D17-D23 and proceed with creating the detailed implementation plan" |
| Author | Hub-admin assistant (operator seat) for Casey |
| Reviewer(s) | hub reviewer seat (routine `docs/**`); Casey marks the PR ready |
| PRD | `docs/prd/mempalace-memory-prd.md` v0.8 (an earlier change): S1-S6 and D1-D23 decided |
| P0 note | `docs/status/2026-10-20-mempalace-p0-spike.md` |
| Board | "MemPalace parity" (Planka 9000000000000001056); EPIC card 9000000000000001057; strategy and decisions card MP08 9000000000000001062 |
| Date | 2026-10-20 |
| Cost estimate | dev about USD 735 of agent spend over P1-P8 (section 7), cap USD 1 100; run about USD 8 per gateway per month at the end of P7 (W1 four times daily, rerank, W4), plus the one-time backfill review |

## 1. Summary

Every gateway gets the same two memory capabilities that neither OpenClaw's working memory nor the RAG module
provides: a dated knowledge graph with provenance, and a verbatim conversation archive that survives the 30-day
session prune and is shared across seats. Scheduled platform jobs keep both current (W1 curator, W2 archive, W4
hygiene), a one-time backfill files each gateway's history, and recall is measured by golden sets before anything
ships further. The upgrade phases (P6-P8) then bring retrieval, freshness and per-person memory to the level of
the 2026 open-source leaders without a second store. Hub engineering builds through runners, one card per turn
(S4); this seat reviews pull requests against the PRD and runs the operator-only steps.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Memory planes and wiring | `memory.search` (sources memory + sessions, `sessionMemory: true`), `mcp.servers.mempalace` as a stdio child per session, `mempalace-legacy` read-only where enabled, `rag` stdio or loopback http | `brightwire-ai/axle:charts/axle-spoke/values.yaml` 537-597, `templates/configmaps.yaml` 165-204 |
| MemPalace | 3.10.0 baked with the MiniLM model; palace on the tenant PVC; 3.11.0 released 2026-10-14 | `services/gateway-image/Dockerfile` 14-109; P0 note |
| Writer lease | a stdio child holds the palace writer lease for life after its first write; a second child's writes are refused (`-32001`); a CLI `mine` fails while it lives | P0 note (measured) |
| Seat tool lists | spoke-base seeds give main, engineering, reviewer `mempalace/*`; tenant packs copy explicit lists; hub seats list `mempalace__*` and `mempalace-legacy__*` | `your-org/packs-repo:spoke-base/pack.yaml` 455-495, `hub/defaults/agents.local.json5` |
| Pack crons | `crons[]` with `declarationKey`, converged at boot by the pack-crons applier; `wiki-upkeep` is the precedent | `agent-packs:spoke-base/pack.yaml` 566-584; `axle:charts/axle-spoke/templates/deployment-gateway.yaml` 703-781; `tests/test_pack_crons.sh` |
| Loopback MCP pattern | `services/rag-mcp` container on 127.0.0.1, `litellm-end-user` stamps `X-Axle-Actor`, chart `gateway.memory.rag.transport: http` | `axle:services/rag-mcp`, `charts/axle-spoke/values.yaml` 578-597 |
| Eval precedent | RAG golden set per tenant, `rag-eval` CronJob, `rag.eval.run` log lines with recall@5 and MRR, results in sidecar telemetry | `axle:docs/runbooks/rag.md` 52-65 |
| Diagnostics and digest | sidecar telemetry and Control API `diagnostics.js`, `digest.js` | `axle:services/control-api/src/diagnostics.js`, `digest.js` |
| OpenClaw built-ins (2026.9.5) | `memory session-backfill`, `memory forget`, `memoryPolicy.excludeSessions`, `rememberAcrossConversations`, `active-memory` plugin (not in the chart's allow list), `export-trajectory` | P0 note; OpenClaw docs (PRD sources) |
| Privacy | every spoke and the hub `open` (Tenant D live since 2026-10-20 15:37Z, an earlier change, pack 0.2.56); the chart has no single setting yet | `your-org-fleet:spokes/tenant-d/values.yaml` 410-418, 581-608 |
| Transcript mining precedent | 281 session files to 7,167 drawers in 13 minutes on 3 CPUs (legacy hub, off-cluster, 3.10.0) | `your-org-fleet:docs/migration/hub-cutover.md` 72-89 |

## 3. P0 preliminary research

Done 2026-10-20 (PRD section 7, P0 note). Summary of the answers the plan depends on:

| # | Question | Answer (source) | Status |
|---|---|---|---|
| Q1 | Pin 3.10.0 or 3.11.0? | 3.11.0 opens identity-recorded palaces unchanged; brings `kg_supersede`, `delete_drawers`, `delete_by_source`, `get_drawer`, `check_duplicate`, `audit` (P0 note; D13) | answered |
| Q2 | What does W2 feed to `mine`? | `export-trajectory`'s `session-branch.json` written as JSONL is the Pi format `mine --mode convos` reads; tested, tool results skipped, idempotent (P0 note; R11) | answered |
| Q3 | Who may write the palace? | one process: `mempalace serve` HTTP hub per gateway pod; stdio children become a streamable-http client (P0 note; R29, D14) | answered |
| Q4 | Does `rememberAcrossConversations` break A6 under DM isolation? | no: `sessionMemory` keeps transcripts searchable; the flag gates Active Memory only (P0 note; R22) | answered |
| Q5 | W5b cost? | about USD 10-20 fleet-wide by sizing; real figure measured on the hub in P3 (D3) | answered (estimate) |
| Q6 | Hub history count | pod exec refused for the operator seat; hub engineering counts in MP13.3 | blocked for this seat, owned by MP13 |
| Q7 | Memory-index access for the fused recall service | CLI `openclaw memory search --json` in-container vs read-only sqlite-vec open; decided in MP16.1 | open (P6 spike) |
| Q8 | OpenClaw importance-marker syntax (R39) | confirmed from the 2026.9.5 build in MP17.4 | open (P7 spike) |

Exit: plan_ok. Nothing in P0 changed the PRD's roles or writers; it changed the writer topology (R29) and the W2
converter (R11), both already in PRD v0.6.

## 4. Target design

```
 seats ──(streamable-http, bearer)──> mempalace serve (hub container, one writer) ──> palace on the PVC
   │                                        ▲                      ▲
   │ memory_search / rag_search             │ mine (forwarded)     │ audit, kg normalize, rooms, tunnels, sync
   │                                   W2 archive job          W4 hygiene job (monthly)
   │                                   (weekly; export → Pi JSONL → redact → gitleaks → mine; label index)
   ▼
 recall service (P6, loopback MCP): OpenClaw index + hub search/KG + rag_search → RRF → LiteLLM rerank → citations + gap note
   ▲
 W1 memory-curator (pack cron, main, 4x daily from P7): notes/MEMORY.md diff → kg_query → kg_add / kg_supersede (provenance) → diary; entity + people cards (P7)
 W5a openclaw memory session-backfill (per seat) · W5b KG review pass (backfill) · forget = memory forget + delete_by_source + kg_invalidate + never-file list
 health block (sidecar diagnostic) + digest alerts · golden sets scored nightly (P6)
```

Layering law: the chart renders the hub container, the client and the privacy setting; packs declare seats,
tools, crons and skills; tenants differ only by `gateway.memory.privacy` and enrolment; no tenant name in core.

## 5. Work breakdown

Owner key: **runner** = hub engineering dispatches a Control API runner that opens a PR (one card per hub turn,
dispatch-only); **reviewer** = hub reviewer seat; **operator** = this seat (reviews, operator-only steps, fleet pins
outside business hours); **spoke main** = the spoke's own assistant on a spoke-acceptance-test turn; **human** =
Casey. Merge classes: docs and pack text routine; chart, image and Control API changes reviewed; fleet pins by the
operator after the Tenant A canary (ADR-007). Estimates are agent spend in USD.

### Phase P1: standard access, curator, privacy setting, health, golden sets (cards MP09-MP15)

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Est. |
|---|---|---|---|---|---|---|
| MP09.1 | Gateway image MemPalace 3.11.0; runbook §3 checkpoint-and-restart test re-run on the image | runner | — | PR merged; test output in the PR; `mempalace --version` 3.11.0 in the image | none: image only | 15 |
| MP09.2 | Chart: `gateway.memory.mempalace.transport: http\|stdio`; `mempalace serve` container (loopback, bearer from gateway-tokens, same env as the child, resources, liveness); `mcp.servers.mempalace` streamable-http client with the bearer header; legacy server unchanged; `toolFilter` honoured; chart tests for both transports | runner | MP09.1 | tests pass; `helm template` shows one hub container and no stdio child when http | none | 25 |
| MP09.3 | Tenant A canary (transport http) then fleet pins | operator | MP09.2 | on Tenant A two seats write in the same minute, both succeed; `openclaw mcp probe mempalace` lists 47 tools; pod RSS before and after recorded on the card | Tenant A, main: "file in MemPalace, wing canary room facts: <fact>", then engineering files another; both drawers present | 5 |
| MP10.1 | spoke-base and hub seeds: six read tools on both servers for every seat, write set on main; shared fragment or compose step for tenant packs; `validate-pack.py` lint (R6) | runner | — | lint fails on a seeded broken list and passes on main; `build-pack.sh --check` green | none | 20 |
| MP10.2 | Tenant packs regenerated (`tools/regen-changed-packs.sh`), pack bumps, fleet pins with `refreshPersonaPolicy` | runner, operator pins | MP10.1 | every seat on every gateway can call `mempalace__mempalace_status`; tool counts under 350 | each spoke, reviewer seat: "call mempalace_status and report the drawer count" | 10 |
| MP10.3 | Chart test: `mempalace-legacy` rendered and no seat can call it fails (MP06 half) | runner | — | test added, fails on the pre-fix Brightwire seed fixture | none | 5 |
| MP10.4 | Skill doctrine: `recall` and `memory-topology` carry the plane table and recall order, `as_of`/`kg_timeline` for dated questions, `kg_supersede` for changes, `get_drawer` for citations | runner | MP10.1 | fixtures updated; eval passes | Tenant A, main: "who owned the Pattern Energy account on 2026-09-01? cite the fact and its validity" | 10 |
| MP11.1 | `memory-curator` skill + fixture (R8 rules, typed rooms, no-secrets rule) and spoke-base `crons[]` entry (03:30 UTC, main, isolated, lightContext, 600 s) | runner | MP09.3, MP10.2 | pack-crons applier converges the job on Tenant A; first run writes a diary drawer | Tenant A, after the first run: main "read your latest diary entry" returns the run line | 20 |
| MP11.2 | Hub pack: same cron and skill on `main` | runner | MP11.1 | hub job converged; first run writes | none: hub | 5 |
| MP11.3 | Seven-night verification on Tenant A and the hub (A2) | reviewer | MP11.1-2 | seven diary drawers, KG facts on nights with notes, posted on MP11 | none: read-only check | 5 |
| MP12.1 | Chart `gateway.memory.privacy: open\|scoped` rendering dreaming, memoryFlush, sources, sessionMemory, rememberAcrossConversations, memoryPolicy (R21-R23); schema; tests for both modes | runner | — | tests pass; rendered EC ConfigMap in `open` equals today's in effect (diff posted) | none | 20 |
| MP12.2 | Fleet: `privacy: open` explicit on every spoke and the hub; remove the per-spoke overrides the setting now owns | runner, operator pins | MP12.1 | no spoke carries a memory override outside the setting; Argo synced | none | 10 |
| MP12.3 | A6 on Tenant A with two people | human (Casey + one tester) | MP12.2, MP11.1 | a fact said in A's DM recalled in B's chat next day via transcript hit, MEMORY.md after dreaming, KG after W1; a planted fake token not filed | Tenant A, Teams, two accounts | 3 |
| MP13.1 | Sidecar diagnostic `memory` block (R30: servers and callers, counts, palace size and HNSW status, embedder identity, hub state, `audit` score, last writes, last dreaming run) | runner | MP09.3 | `tenants.diagnostic_run` returns the block on Tenant A and the hub; counts only | none | 20 |
| MP13.2 | Digest alerts (R31) in Control API `digest.js` | runner | MP13.1 | alert fires on a seeded "ok without write" (W1 write tool removed for one night on Tenant A) | none | 10 |
| MP13.3 | Hub history count (R15): `transcript_events` per seat, date range, legacy export inventory, posted on the EPIC | hub engineering | — | numbers on the card | none | 3 |
| MP14.1 | Golden-set format `docs/evidence/memory-golden/<slug>.yaml` and `recall-eval` skill (one turn: hit@5 and MRR per plane and fused) | runner | MP10.4 | skill fixture passes on a sample set | none | 15 |
| MP14.2 | Tenant A set seeded by the spoke's main (30 questions from the last 30 days with expected answer and source); operator spot-checks 10 | spoke main, operator | MP14.1 | file merged; spot check posted | Tenant A, main: "seed the memory golden set per skill recall-eval" | 5 |
| MP14.3 | Tenant A baseline before W1 lands; re-run after seven nights (D15 reference) | reviewer | MP14.2 | two scores on the card | none | 3 |
| MP15.1 | Chart value to allow a bundled OpenClaw plugin (`active-memory`) with its config block (mode, scope, cheap model alias, toolsAllow); off by default; test | runner | MP12.1 | test passes; value off everywhere | none | 10 |
| MP15.2 | Tenant A seven-day trial: cost per turn, p95 latency, golden score with and without the lane; recommendation on the card | operator pin, reviewer | MP15.1, MP14.3 | numbers and recommendation posted; value back to off unless adopted | Tenant A, main: a recall-intent question before and after | 15 |

P1 total about USD 230. Order: MP09 first (everything writes through it), MP10 and MP12 in parallel, MP11 after both,
MP13 and MP14 beside MP11, MP15 last. Calendar: about two weeks at one card per hub turn.

### Phase P2: weekly archive, label index, forget (cards MP19-MP21, created with this plan)

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Est. |
|---|---|---|---|---|---|---|
| MP19.1 | `services/memory-archive` image (gateway image base so `openclaw` and `mempalace` are present): closed-session selection (no event for 24 h, kinds per R12, `memoryPolicy.excludeSessions` honoured, never-file list), `export-trajectory` per session, `session-branch.json` to Pi JSONL at `<seat>/<session-key>.jsonl`, `redact.py --tree`, `gitleaks dir` (a finding drops the session and records it), `mine --mode convos --wing conversations --agent <seat>` forwarded to the hub, label index rows (R24), high-water mark; bounded per run (D1: 200 sessions or 30 minutes); unit tests on fixtures | runner | MP09.3 | tests pass; dry run on Tenant A files a known closed session once and skips it the second time | none | 40 |
| MP19.2 | Chart CronJob (Sunday 04:00 UTC, gateway node, PVC mount, CPU and memory limits, `enrolled` flag per tenant), health block fields (W2 high-water mark, drops), runbook section | runner | MP19.1, MP13.1 | job converges on Tenant A; health block shows the mark | Tenant A, main: "search MemPalace wing conversations for <phrase from last week's thread>" returns the drawer with session metadata | 15 |
| MP20.1 | Forget path (R25): Control API directive `memory-forget {sessionKey}` run by the sidecar or a one-shot Job: `openclaw memory forget --session` on every seat that saw it, `delete_by_source` on the archive file, label rows removed, `kg_invalidate` of single-provenance facts, never-file list entry; lineage traversal (R25 a-e) over the lineage records that exist: collect the session key, its archive file and drawers and the invalidated facts, select every artifact whose lineage names one of them or that has no lineage record (fail closed), and write the traversal audit record; at P2 no card or compressed summary exists yet, so the traversal covers archive copies, label rows and facts, and the card and summary handlers are added by the units that introduce those artifacts (MP17.2, MP17.3, MP18.1; each depends on this unit); audit event; dry-run mode | runner | MP19.2 | A5 first part on Tenant A: a test session's drawers and single-source facts gone, not re-filed next Sunday; the traversal audit record lists the sources collected and the artifacts removed | Tenant A, main after the directive: "search for <phrase from the forgotten session>" returns nothing from the archive | 30 |
| MP21.1 | P2 acceptance (A3, A5) on Tenant A and the hub; planted fake token exercised through the secret-scan drop; forget verification covers what exists at P2: forgotten content absent from archive copies, label rows removed, single-source facts invalidated, the session on the never-file list, and the traversal audit record present (the copy-plus-lineage forget-audit of R42 over archive copies); inferential residue reported as a disclosed limit, not a failure. The card, revision-history and compressed-summary part of the forget-audit is not a criterion of this unit: it is the deferred acceptance on MP18.1, after MP17.2, MP17.3 and MP18.1's own job exist | reviewer, operator | MP19.2, MP20.1 | results on the card; A3 and the first part of A5 pass | Tenant A | 5 |
| MP21.2 | Enrolment: hub, Tenant A, Tenant C, Brightwire, Tenant D, TENANT_B, Tenant F, Tenant E (all `open`, S6); R28 note to each spoke admin, carrying the inferential-residue disclosure (correlated but independent retained notes can still let a reader infer a forgotten fact; they are not deleted automatically) | operator | MP21.1 | fleet flag per spoke; note posted | none | 5 |

P2 total about USD 95; one week after P1.

### Phase P3 and P4: backfill and review (cards MP22, MP23)

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Est. |
|---|---|---|---|---|---|---|
| MP22.1 | Hub: inventory posted (MP13.3), archive backfill (W2 with no high-water mark, batches), W5a `openclaw memory session-backfill --apply` per seat, W5b KG review pass (batch job on `litellm/default`, `source_drawer_id` and `valid_from` on every fact, `kg_supersede` in date order, cap USD 15, report per batch), spot check of 20 facts by Casey (D4, ≥ 90 %) | runner (job), operator (spot-check prep), human (spot check) | P2 | report on the card; A4 on the hub; real W5b cost recorded (D3) | none: hub | 40 |
| MP22.2 | Tenant A: same, and the golden-set lift measured (D15 gate for the fleet) | runner, reviewer | MP22.1 | A4 and the lift on the card | Tenant A, main: a question answerable only from a session older than 30 days | 20 |
| MP23.1 | Remaining spokes in order (Tenant C, Brightwire, Tenant D, TENANT_B, Tenant F, Tenant E), each gated by the previous spot check | runner, human spot checks | MP22.2 | A4 per gateway | each spoke, one dated question | 40 |
| MP23.2 | Legacy backfill W6 (R17, D6): class-5 exports mined into `palace-legacy` wing `legacy-sessions`, off-cluster for large exports, sha256-verified, operator-run (runbook late-restore steps) | operator | MP23.1 | per-spoke counts on the card | each spoke: a pre-2026-09-21 question answered with the legacy label | 20 |

P3 and P4 total about USD 120 plus the W5b review spend (cap USD 75 fleet). Calendar: three weeks.

### Phase P5: `scoped` mode (card MP24, specified, built when the first spoke selects it)

Person-aware proxy in front of both palaces (R23), audience rule, actor on sub-agents, ungated-plane preset; A6b on
that spoke. Estimated USD 80 when triggered. Not scheduled.

### Phase P6: retrieval (card MP16; sub-cards cut at the gate: P1 live on Tenant A, A8 baseline posted)

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Est. |
|---|---|---|---|---|---|---|
| MP16.1 | Spike (D17): memory-index access path for the service: `openclaw memory search --json --agent <id>` from the gateway image inside the container vs a read-only open of the seat's sqlite-vec index with the same embedding model; latency and concurrency safety measured on Tenant A; decision on the card | runner, operator | MP09.3, MP14.3 | numbers and a decision posted | none | 15 |
| MP16.2 | `services/recall-mcp` (R35): loopback MCP tool `recall {question, since, until, entities, actor}`; fan-out (OpenClaw index per the spike, hub `search` union + `kg_query`/`find_tunnels`/`traverse` hops (R36), `rag_search`), RRF k=60, LiteLLM `/rerank` top 20, diversity cap, citations, gap note; unit tests with fixture planes; p95 1.5 s with rerank | runner | MP16.1 | tests pass; latency report | none | 50 |
| MP16.3 | Chart: `gateway.memory.recall.enabled` container (rag-mcp http pattern) + `mcp.servers.recall`; `recall` skill becomes a thin wrapper with the fan-out as fallback; tenant tool lists gain `recall__recall` (MP10 fragment) | runner, operator pins | MP16.2 | Tenant A canary; one tool call answers a fused question with citations | Tenant A, main: "what do we know about <client>? cite sources" returns one fused, cited answer | 20 |
| MP16.4 | Embedder bake-off (R40, D18): the Tenant A and one customer golden set scored with MiniLM, EmbeddingGemma 2 (3.11.0 opt-in) and `text-embedding-005` via `openai-compat` with the key mounted only into the hub container; CPU and latency recorded; switch only on a 5-point hit@5 lift on both; if switched, re-embed per palace off-hours and record the identity in the health block | runner (harness), operator (re-embed) | MP16.3 | table on the card; decision applied or declined | none | 40 |
| MP16.5 | Nightly `memory-eval` cron on the reviewer seat (R42): scores per plane and fused to the card and the digest; alert on a 10-point drop; misses become candidate golden entries for the spoke's main to confirm; evaluation criteria include the copy-plus-lineage forget-audit case, driven by the lineage records and the R25 traversal audit record: forgotten content absent from archive copies in this unit, and from R37/R38 cards with their revision history and from R41 compressed summaries as each artifact class is delivered (MP17.2, MP17.3, MP18.1; this unit does not wait for them); the case fails on a card, card revision or summary without a lineage record; inferential residue reported as a disclosed limit, not a failure | runner | MP14.1, MP16.3, MP20.1 | seven nightly rows on the card; one seeded regression alerts; the forget-audit case passes over archive copies on a forgotten test session | none | 25 |

P6 total about USD 150; two weeks after P1 is live on Tenant A (can overlap P3 on the hub). MP16.5 also waits for
the P2 forget path (MP20.1), because its forget-audit case needs a forgotten test session.

### Phase P7: freshness and people (card MP17; sub-cards cut when W1 and the hub are live)

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Est. |
|---|---|---|---|---|---|---|
| MP17.1 | W1 four times daily (R33, D19): cron expression, run state in the diary line, bounded to changes since the last run; cost warn at 2×; read-only curation probes (R8) limited to the closed eight-tool allowlist of R8 (the six R3 read tools, `memory_search`, `rag_search`; nothing else), a per-run call cap of at most 20 and a probe time budget of at most 120 s inside the 600 s timeout (operational values at or below these maxima, set and recorded by the implementation; a missing or over-maximum value means no probes run), no mutating tools and no new write authority; probes fail closed: a fact whose probe times out, errors, cannot reach the system of record or is not made is kept tagged as unverified, never silently dropped or confirmed | runner | MP11.3 | four runs a day on Tenant A, each with a diary line; monthly cost within USD 8; a seeded probe failure leaves the fact tagged unverified and the run inside its timeout; a test rejects a tool outside the allowlist and a cap or budget above its maximum | Tenant A, main at 16:00: a fact stated at 10:00 is in the KG | 10 |
| MP17.2 | Entity cards (R37): curator keeps one card drawer per hot entity in `facts/entities` with `update_drawer`; `recall` shows the card first for entity questions; card refresh uses only the R8 read-only probes (closed eight-tool allowlist, at most 20 calls and 120 s per run, no mutating tools), and an unverified fact is not shown as verified; every card write stores the per-entry lineage record (facts, source drawers, source files, sessions) for that revision in the same operation; this unit adds the card handler to the forget traversal of MP20.1: cards selected by lineage, and cards or revisions without a lineage record, are rebuilt or purged with their stored revision history, by delete-and-recreate where revisions cannot be hard-purged | runner | MP17.1, MP20.1 | cards exist for the top entities on Tenant A; revisions kept, each with a lineage record; forgotten content, including text from a source that produced no KG fact, is absent from the card and its revision history; a card with a missing lineage record is rebuilt or purged | Tenant A, main: "give me the current picture of <project>" answers from the card and cites the facts | 20 |
| MP17.3 | People cards keyed by the stamped actor (R38, D20): curator maintains `person:<actor-id>`; AGENTS.md rule reads the card at turn start; `scoped` firm-only; card refresh under the same R8 read-only probe limits (closed allowlist, call and time maxima) and fail-closed unverified tagging; per-entry lineage records written with every card write, as in MP17.2; removal on request through MP20.1's path with the people-card handler added here, covering the card's stored revision history (delete-and-recreate where revisions cannot be hard-purged) and any card or revision without a lineage record | runner | MP17.1, MP12.2, MP20.1 | two-person test on Tenant D or Tenant C: each recognised; a planted secret never reaches a card; every card revision has a lineage record; a removed card leaves no revision behind | the two-person acceptance test on the chosen spoke | 25 |
| MP17.4 | Note convention (R39): confirm the importance-marker syntax from the 2026.9.5 build (spike), then `memory-topology` and the pack AGENTS.md templates carry dated lines, importance, decider and date on decisions, superseded marks | runner | — | fixture passes; one spoke's notes follow the form after a week | Tenant A, main: a decision stated today appears dated and attributed in the daily note | 15 |
| MP17.5 | Trust class (R43): W2 converter and curator record `owner` / `agent` / `untrusted`; untrusted-only facts never reach a card; `recall` labels them | runner | MP19.1 | tests on fixtures; a planted web-fetched fact is labelled | none | 10 |
| MP17.6 | Session-close extraction spike (R34, D22): measure whether the pre-compaction flush or session end can carry a bounded KG step against the hub without eating the user's turn budget; ship only if R33 leaves a measured gap on the golden sets | runner | MP17.1, MP16.5 | numbers and a decision on the card | none | 10 |

P7 total about USD 90; two weeks, in parallel with P2-P3. MP17.2 and MP17.3 start after the P2 forget path
(MP20.1), because each adds its card handler to that path.

### Phase P8: hygiene and the working set (card MP18; after P3 on the hub)

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Est. |
|---|---|---|---|---|---|---|
| MP18.1 | W4 monthly job (R41, D21): chart CronJob first Sunday 05:00 UTC: `audit --json` to the health block with `--fail-under` alert; `kg normalize` plan then apply (predicates only); `rooms propose`/`apply` for `conversations` and `tunnels propose` through LiteLLM (`litellm/default`, USD 2 cap); `sync --apply`; `compress` for wings older than one year, with a lineage record (source drawers, source files, sessions, facts) written in the same step as each compressed summary; this unit adds the summary handler to the forget traversal of MP20.1: a summary whose lineage names a forgotten source, or that has no lineage record, is invalidated (R25) and recomputed without it; diary line per step; audit-only until the first P3 backfill. **Deferred forget-audit acceptance (second part of A5):** on a seeded test session that has fed an entity card, a people card with at least two revisions and a compressed summary, the full copy-plus-lineage forget-audit (R42, MP16.5) passes after a forget | runner | MP22.1, MP20.1, MP21.1, MP16.5, MP17.2, MP17.3 | job runs on the hub; audit score and counts before and after on the card; every compressed summary has a lineage record; the full forget-audit passes: no archive copy, card, card revision or compressed summary carries the forgotten content, none lacks lineage, and the traversal audit record lists what was rebuilt, purged, invalidated or treated as unlineaged | none | 35 |
| MP18.2 | Working-set stability (R44): prompt-cache hit rate before and after the convention and card changes on one spoke from LiteLLM usage logs; MEMORY.md size check in the health block | runner, operator | MP17.4 | figures on the card | none | 15 |
| MP18.3 | D23 review 2027-01-15: golden-set gaps on multi-hop and per-person questions; `scoped` adoption; recommendation on MP08 | operator | MP16.5, MP17.3 | note on MP08 | none | 10 |

P8 total about USD 60; one week after P3. MP18.1 also depends on MP16.5 (P6), MP17.2 and MP17.3 (P7) and on
MP20.1 and MP21.1 (P2), because it carries the deferred card and summary part of the A5 forget-audit.

### Planning board cards

MP09-MP18 exist (created 2026-10-20). MP19-MP24 are created with this plan: MP19 W2 archive job, MP20 forget path,
MP21 P2 acceptance and enrolment, MP22 P3 hub and Tenant A backfill, MP23 P4 remaining spokes and legacy, MP24 P5
`scoped` mode (parked until a spoke selects it). The EPIC card's plan section points at this document.

## 6. Verification and acceptance

- PRD section 6, A1-A8, each tied to a unit above (A1 MP10.1/MP10.3; A2 MP11.3; A3 MP21.1; A4 MP22-MP23;
  A5 in two parts: archive copies, label rows, single-source facts and the never-file list at MP21.1 (P2), then
  cards, their revision history and compressed summaries at MP18.1 (P8, after MP17.2 and MP17.3);
  A6 MP12.3; A7 MP13.2; A8 MP14.3 and MP16.5).
- Reviewer opens: the chart test output and `helm template` diff (MP09.2, MP12.1), the lint failure fixture
  (MP10.1), the seven-night diary table (MP11.3), the diagnostic block JSON (MP13.1), the golden-set score tables
  (MP14.3, MP16.4, MP16.5), the two-person test transcript summary (MP12.3, MP17.3; counts and verdict only, no
  content), the backfill reports (MP22-MP23).
- Operator checks after every fleet pin: `openclaw mcp status` shows `mempalace: http`, `mempalace-legacy`
  where enabled; `tenants.diagnostic_run` memory block present; no "Vector search: paused" seat.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development P1 | USD 230 | unit sum (section 5) | 345 |
| Development P2 | USD 95 | unit sum | 145 |
| Development P3-P4 | USD 120 | unit sum | 180 |
| Backfill review W5b, fleet | USD 10-20 | P0 sizing; measured on the hub | 75 (D3) |
| Development P6 | USD 150 | unit sum | 225 |
| Development P7 | USD 90 | unit sum | 135 |
| Development P8 | USD 60 | unit sum | 90 |
| Development P5 (if triggered) | USD 80 | PRD R23 | 120 |
| **Development total, P1-P8** | **about USD 735** | | **1 100** |
| Run, per gateway per month after P7 | about USD 8 | W1 four times daily about 4; rerank about 2; W4 under 2; W2 CPU only | warn at 2× |
| Run, one-time | re-embed per palace if D18 switches (CPU, or USD 0.02 per 1k drawers for `text-embedding-005`) | PRD 12.4 | — |
| Cost avoided | one MemPalace process per gateway instead of one per session (hub OOM kills 2026-10-04, 10-14); fewer recall tool calls per question after P6 | P0 note; R35 | — |

Human time: Casey about two hours (spot checks, the two-person tests, marking PRs ready); operator seat about one
day across the pins, re-embeds and legacy backfills.

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| The HTTP hub container fails or is slow to start, leaving seats without memory tools | medium / high | `transport: stdio` stays in the chart as the rollback value; liveness probe on the hub; canary on Tenant A for a week before fleet pins |
| `mempalace serve` registry under the pod `HOME` not found by the W2 `mine` forward | low / medium | MP19.1 tests the forward in the pod; fallback is `mine` over the hub's HTTP tool call |
| Review pass invents or mis-dates facts | medium / medium | provenance on every fact, date-ordered supersession, 20-fact spot check per gateway, invalidate not delete |
| A secret reaches a palace | low / high | OpenClaw redaction, `redact.py`, `gitleaks`; the planted-token test in MP21.1; R27 drop in every mode |
| People cards cross a line a customer did not expect | medium / medium | R28 enrolment note names what the card holds; removal path; `scoped` preset; no credentials or financial details |
| The embedder switch degrades a palace mid-re-embed | low / high | re-embed on a staged copy, swap after `repair-status` matches, keep `.bak` until verified (runbook late-restore steps) |
| Golden sets are too easy and show lifts that users do not feel | medium / medium | sets grow from real misses (R42); the two-person tests are qualitative gates |
| Hub engineering throughput (one card per turn) stretches the calendar | high / low | the order above keeps the critical path short (MP09 → MP10/MP12 → MP11); independent cards can be dispatched on consecutive turns |
| A fleet pin lands mid-turn on a customer spoke | low / medium | no-pins-mid-turn rule; pins outside business hours by the operator |

Open questions for a human: none. D1-D23 are decided; the two-person tests (MP12.3, MP17.3) need a second tester
Casey names when they come up.

## 9. Sources

- `brightwire-ai/axle:docs/prd/mempalace-memory-prd.md` v0.8 — requirements, decisions, phases
- `brightwire-ai/axle:docs/status/2026-10-20-mempalace-p0-spike.md` — writer lease, converter, pin, flag findings
- `brightwire-ai/axle:docs/runbooks/agent-memory.md` — planes, MemPalace operations, legacy restore steps
- `brightwire-ai/axle:docs/runbooks/rag.md` 52-65 — eval CronJob and golden-set precedent
- `brightwire-ai/axle:charts/axle-spoke/values.yaml` 537-597, `templates/configmaps.yaml` 165-204, `templates/deployment-gateway.yaml` 703-781 — memory wiring, loopback MCP pattern, pack-crons applier
- `brightwire-ai/axle:services/rag-mcp` — loopback MCP container precedent
- `brightwire-ai/axle:services/control-api/src/diagnostics.js`, `digest.js` — health and digest surfaces
- `your-org/packs-repo:spoke-base/pack.yaml` 455-495, 566-584; `hub/defaults/agents.local.json5` — seat tool lists, cron precedent
- `your-org/fleet-repo:spokes/tenant-d/values.yaml` 410-418, 581-608; `docs/migration/hub-cutover.md` 72-89 — privacy settings live today; mining sizing
- `brightwire-ai/axle#912` — dreaming is not a palace writer; `your-org/packs-repo#256`, `#267` — tool lists, EC privacy open
- `ADR-007` — demo spoke is the canary; `ADR-006` — operating model (runners, cards)
- OpenClaw docs and MemPalace 3.11.0 sources as listed in the PRD

## Implementation status

- 2026-10-20 — plan drafted (P0 done the same day), PR an earlier change with the PRD; cards MP09-MP18 on the board, MP19-MP24 created with this plan; MP09 dispatched to hub engineering.
- 2026-12-26 — docs-only spec update ahead of the P7 and P8 work: bounded read-only curation probes that fail closed (R8), forget covering card lineage, revision history and compressed summaries (R25), inferential-residue disclosure (R28), copy-plus-lineage forget-audit case (R42). No runtime change. Refs #2959.
- 2026-12-27 — review follow-up, docs only: durable lineage records and an audited forget traversal (R25, R37, R38, R41, R42), forget-audit acceptance split so P2 does not wait on P7 or P8 (MP21.1, MP18.1), closed probe allowlist with call and time maxima (R8). No runtime change. Refs #2959.
