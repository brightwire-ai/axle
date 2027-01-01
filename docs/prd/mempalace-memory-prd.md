# MemPalace memory layer: product requirements

| Field | Value |
|---|---|
| Status | v0.8 2026-10-20 (Casey: "take the recommendations on D17-D23 and proceed with creating the detailed implementation plan"): D17-D23 decided as recommended; the plan is [docs/plan/mempalace-memory-plan.md](../plan/mempalace-memory-plan.md) (unit breakdown, owners, cost USD 735 cap 1 100). v0.7 (Casey: "create a comprehensive upgrade of the memory systems from your research"): section 12 turns every research pattern into requirements R33-R44, phases P6-P8 and decisions D17-D23 (open, recommendations given); section 11's E3, E5, E6, E7 now have requirements. v0.6 (Casey: "proceed with the recommended enhancements and start the spike"): D13-D16 decided, P0 run, results in [the P0 note](../status/2026-10-20-mempalace-p0-spike.md); R11, R22 and R29 carry its findings. v0.5 (Casey: "take the recommendations on D1-D12"): D1-D4, D6, D10-D12 decided as recommended. History: v0.4 review against OpenClaw 2026.9.5 and MemPalace 3.11.0 (current spoke chart `appVersion` is 2026.10.35) (built-in session-backfill, forget, excludeSessions; platform label index; single-writer rule; A8 recall golden sets); v0.3 per-spoke privacy setting, `open` by default; v0.2 identity-scoped retrieval, now `scoped` mode; v0.1 first draft |
| Author | Hub-admin assistant, from Casey's 2026-10-20 direction ("draft a MemPalace PRD following your recommendations… fill in the gap between the OpenClaw memory system and the RAG system… standardized so every spoke and hub agent has access… a process for reviewing archived conversations and filling MemPalace based on all the history from the gateway"), against axle main `392210a`, fleet main `2e43286`, agent-packs main `ce64e80` |
| Date | 2026-10-20 |
| Cost estimate | Development per the plan section 7: about USD 735 of agent spend over P1-P8, cap USD 1 100 (section 9 keeps the original P1-P2 figures). Run cost about USD 1/month per gateway for the nightly curator; the archive job uses no model. One-time backfill review about USD 30-60 fleet-wide, cap USD 75 (D3, measured in P0; the working-set half is a built-in CLI with no model cost) |
| Plan | [mempalace-memory-plan.md](../plan/mempalace-memory-plan.md) v0.1 (2026-10-20): cards MP09-MP24 |
| Parent | [Platform PRD](axle-platform-prd.md) memory plane; [RAG platform PRD](rag-platform-prd.md) (documents); [runbook agent-memory.md](../runbooks/agent-memory.md) (two-layer policy, legacy memory) |
| Origin | Planka board "MemPalace parity" (9000000000000001056): fleet audit 2026-10-07/19 (MP01-MP07) and strategy card MP08 (9000000000000001062) |
| Companions | `charts/axle-spoke/templates/configmaps.yaml` (mempalace + mempalace-legacy servers), `deployment-gateway.yaml` (palace dirs, persona policy refresh); `services/gateway-image` (MemPalace 3.10.0 baked); agent-packs `spoke-base` (seat seeds, recall and memory-topology skills, crons[]), `hub`; `tools/migrate/lib/redact.py`; OpenClaw `openclaw sessions export-trajectory` |

Every agent on every spoke and on the hub gets the same two extra memory capabilities that neither OpenClaw's
memory nor the RAG module provides: a dated knowledge graph of facts, and a long-term searchable archive of past
conversations. Both are kept current by scheduled platform jobs, not by an agent remembering to write. A one-time
backfill files each gateway's whole conversation history, and a review pass turns that history into facts.

## 1. Problem and goals

The platform has three memory planes and a gap between two of them:

- **OpenClaw memory** is working memory: `MEMORY.md` (curated, loaded every turn), daily notes
  (`memory/YYYY-MM-DD.md`), `memory_search` over those notes (and transcripts where allowed),
  `sessions_search`, and memory-core dreaming, which promotes recurring notes into `MEMORY.md`. It is per
  agent, recent, and unstructured. Dreaming reads the daily notes and interactive session transcripts
  (bounded lookback), promotes through rule gates, and rewrites `MEMORY.md` in a tool-free completion that
  keeps a pre-image and rejects a rewrite dropping more than a quarter of prior entries. The working set is
  guarded, but it is per seat, curated down to a hot index, and none of it is a dated fact with provenance.
- **RAG** holds company documents (docs bucket, SharePoint, Drive, Fireflies), indexed by connector jobs.
- **Between them** sits what the business learned in conversation: who holds which role since when, a client's
  status, a decision and its date, why something was done. It is not a document (RAG does not see it), and
  it does not survive in working memory (curated away, or the session is pruned after 30 days), and no seat
  sees what another seat learned. That is the gap: durability past the prune, recall across seats, and a dated
  knowledge graph.

MemPalace (verbatim drawers in wings and rooms, plus a temporal knowledge graph) is baked into every gateway
image and rendered as an MCP server on every gateway, but the 2026-10-07/20 audit found it is not filling the
gap:

| Finding | Evidence |
|---|---|
| No scheduled writer anywhere | memory-core dreaming is a tool-free completion that rewrites `MEMORY.md` and `DREAMS.md` (OpenClaw docs/concepts/dreaming.md). 2026-10-20: dreaming reported `ok` on 7/7 spokes, only 2 wrote a drawer (the model chose to) |
| The knowledge graph is empty or thin | hub live KG 0 entities; Tenant C, Tenant D 0 until 2026-10-19; Tenant A 25, Brightwire 131 |
| The legacy hub's archive job was dropped | legacy weekly `mempalace-sync` (`mempalace mine --mode convos`, Sun 04:00) built the hub's 75k-drawer `your-org-ops` wing; the migration filed it as "other, replaced" (fleet docs/migration/hub-agents.md §5) and nothing replaced it |
| Access is not standard | seat lists drifted: read-only `main` on three spokes, legacy server rendered but uncallable on Brightwire, legacy palace on disk but not served on TENANT_B (fixed 2026-10-19, MP01-MP05). Nothing prevents a repeat |
| History is not kept | dreaming and `openclaw memory session-backfill` distil transcripts into `MEMORY.md` candidates, but about one month of Axle-era transcripts per gateway (Brightwire 22k events / 385 sessions, Tenant D 21k / 278, Tenant C 18k / 877; hub not yet counted), plus legacy redacted exports, is in no palace: not searchable verbatim past the 30-day prune, not visible to other seats, not in the KG |

| Goal | Evidence of success |
|---|---|
| G1 Clear roles | One doctrine (4.1) that every pack's recall skill follows; no plane duplicates another |
| G2 Standard access | Every seat on every spoke and the hub can search both palaces; the curator seat can write. A pack lint or chart test fails when a rendered memory server has no caller (4.2) |
| G3 Facts kept current | The nightly curator (W1) writes at least one drawer per night on every enrolled gateway; durable facts reach the KG within 24 h of the note that states them |
| G4 Conversations kept | The weekly archive job (W2) files every closed, eligible session within 8 days; archive recall works past OpenClaw's session pruning |
| G5 History filled | Each enrolled gateway's full history (Axle era + legacy export) is archived and reviewed once (4.5), with a report per gateway |
| G6 Privacy is a choice | Every spoke runs the mode its admin chose (R21); `open` spokes recall across all their conversations; a `scoped` spoke never shows a person a conversation they could not see (R23); credentials never filed (R27) |
| G7 Visible | The memory health check (MP07) reports writers per gateway and alerts on a green job without a write |

## 2. Non-goals

- No replacement of OpenClaw memory. `MEMORY.md` stays the curated working set; dreaming stays as OpenClaw
  ships it (off on Tenant D).
- No documents in MemPalace. Files, pages and transcripts of meetings stay in RAG (Fireflies, SharePoint).
- No new search UI. Recall is through the agents' MCP tools.
- No cross-tenant palace. One palace per gateway; the hub's palace holds hub conversations only.
- No change to the legacy palaces beyond adding the legacy history backfill (4.5); they stay read-only.

## 3. What exists today

| Piece | Where | State |
|---|---|---|
| MemPalace 3.10.0 + minilm embedder | gateway image `/opt/mempalace` | baked, offline (`HF_HUB_OFFLINE=1`); 3.11.0 released 2026-10-14 (D13) |
| Live palace `mempalace/palace` | tenant PVC; server `mempalace` | rendered on every gateway (chart `gateway.memory.mempalace.enabled`) |
| Legacy palace `mempalace/palace-legacy` | tenant PVC; server `mempalace-legacy` (`--read-only`) | hub 79k, Brightwire 1,119, TENANT_B 184, Tenant F 137, Tenant C 70, Tenant E 4; served where `legacy.enabled` |
| Seat tool lists | tenant pack `defaults/agents.local.json5`, refreshed every boot (`pack.refreshPersonaPolicy`) | per tenant, hand-maintained |
| memory-core dreaming | OpenClaw, `Memory Dreaming Promotion` 03:00 UTC | tool-free; not a palace writer |
| OpenClaw session distillation | `openclaw memory session-backfill` per seat: 92-day default window, message-hash dedup, provenance gates, `--apply` never writes `MEMORY.md` | shipped in 2026.9.5, unused |
| OpenClaw forget and admission policy | `openclaw memory forget --session / --participant / --hook-source` removes derived entries, index chunks and dreaming pre-images (transcripts stay); `plugins.entries.memory-core.config.memoryPolicy.excludeSessions` (hook sources, channels, chat types) keeps sessions out of dreaming and backfill | shipped in 2026.9.5, unused |
| OpenClaw cross-conversation recall | `memory.search.rememberAcrossConversations`: defaults off under any DM isolation (`dmScope: per-channel-peer` on Tenant D); the chart renders no value. P0: transcripts stay in `memory_search` whenever `sessionMemory` is on; the flag only gates the Active Memory plugin's protected recall | render explicitly (R22); evaluate with D16 |
| OpenClaw active-memory plugin | escalation-lane recall sub-agent (`plugins.entries.active-memory`) | never loaded: not in the chart's plugin allow list (D16) |
| Transcripts | `runtime/agents/<id>/agent/openclaw-agent.sqlite` (`transcript_events`, `session_transcript_archives`) | session maintenance `pruneAfter: 30d`, `mode: warn` |
| Redacted export | `openclaw sessions export-trajectory --session-key … --output …` | writes a redacted bundle under `.openclaw/trajectory-exports/`; format to confirm in P0 |
| Legacy redacted transcripts | `gs://example-project-b-<slug>-backups/legacy/20260921*/class5-redacted.tar.gz` | per spoke; hub's already mined (`legacy-hub-sessions`, 7,167 drawers) |
| Redaction + secret scan | `tools/migrate/lib/redact.py --tree`, `gitleaks dir` | used for the legacy imports (runbook "Legacy memory") |

## 4. Requirements

### 4.1 Memory roles (doctrine)

| Plane | Holds | Written by | Ask it for |
|---|---|---|---|
| `MEMORY.md`, `USER.md`, people files | the curated working set | the agent; dreaming promotion | what is true now and needed every turn |
| Daily notes + `memory_search` | recent notes, follow-ups | the agent; memory flush (where on) | what happened lately |
| RAG (`rag_search`) | company documents | connector CronJobs | what a document says |
| **MemPalace KG** (`mempalace_kg_query`, `_kg_timeline`) | dated facts about people, roles, clients, projects, decisions, each with a validity window | W1 curator, W5 review pass, on-demand writes | who, what, since when; what changed |
| **MemPalace archive** (`mempalace_search`, wing `conversations`) | verbatim past conversations, by topic room | W2 archive job | what was said and why, beyond recent notes |
| **Legacy palace** (`mempalace-legacy__*`) | pre-Axle history, labelled | migration + W6 legacy backfill | history before 2026-09-21, quoted with the label |

R1. spoke-base `recall` and `memory-topology` state this table and the recall order: working set →
`memory_search` → KG → archive → RAG → legacy. The hub pack follows the same doctrine.
R2. MemPalace is not a second daily note and not a document store. Wings: `conversations` (W2),
`facts` (diary of the curator), and the existing per-project wings agents create. Workspace files are not mined.

### 4.2 Standard access

R3. Every seat on every gateway (spokes and hub) gets the six read tools on `mempalace` and, when the chart
renders it, on `mempalace-legacy`: `search`, `get_drawer`, `kg_query`, `kg_timeline`, `diary_read`, `status`
(`get_drawer` because search returns a snippet and a citation needs the drawer).
R4. The memory seat (`main` on spokes; `main` on the hub) also gets `add_drawer`, `check_duplicate`, `diary_write`,
`kg_add`, `kg_supersede`, `kg_invalidate`. Other seats write only where a tenant pack says so. The platform jobs
(W2, forget) hold `delete_drawers` and `delete_by_source` (MemPalace 3.11.0); no seat does.
R5. The lists come from one place: spoke-base and hub seat seeds name the tools, and tenant packs that ship
their own `agents.local.json5` inherit them through a shared fragment (or a compose step), not by copy. Lists stay
explicit names (the per-seat token budget, Brightwire 2026-10-01), never `mempalace__*` wildcards.
R6. A pack lint fails when a seat with an explicit allow list lacks R3's tools, or the memory seat lacks R4's;
a chart test fails when `mempalace-legacy` is rendered and no seat may call it (MP06).

### 4.3 W1 nightly fact curator

R7. spoke-base and hub declare one cron: `memory-curator`, 03:30 UTC (after dreaming), `main`, isolated,
`litellm/default`, timeout 600 s, `costEstimateUsdMonthly` about 1.
R8. The run reads the last 24 h of daily notes, the `MEMORY.md` diff since the last run, and `DREAMS.md`'s last
deep-sleep block. For each durable fact (person, role, client, project state, decision, date) it calls
`kg_query` on the subject first (and `check_duplicate` before a drawer); a fact already present is left alone; a
new fact goes in with `kg_add`, `valid_from` and provenance (`source_drawer_id` when it comes from a drawer, else
`source_file` = the daily note path); a changed fact goes through `kg_supersede` with `at` set to the date the
change was stated, never a bare invalidate-then-add. Diary rooms are typed: `facts/people`, `facts/clients`,
`facts/projects`, `facts/decisions`. It always ends with one `diary_write` (what it recorded, or "no new
durable facts"), so the health check can see every run. **Read-only curation probes.** Before it commits a
high-churn entity fact (owners, project status, dates) with `kg_add` / `kg_supersede`, or refreshes an R37 or R38
card, the run may check the candidate against the system of record with read-only verification probes, under all
of these limits: only a fixed allowlist of least-privilege, read-only tools that already exist; a per-run call
cap; a time budget that keeps the run inside its existing 600 s timeout (R7); no mutating tools and no new write
authority. **The probe allowlist is closed.** It is exactly these eight tools: the six read tools of R3 on
`mempalace` (`search`, `get_drawer`, `kg_query`, `kg_timeline`, `diary_read`, `status`), `memory_search`, and
`rag_search`. The list is exhaustive: a tool that is not on it is not permitted as a probe, whatever its name or
server, and the list grows only by a change to this requirement. No mutating tool is ever on it (`kg_add`,
`kg_supersede`, `kg_invalidate`, `add_drawer`, `update_drawer`, `diary_write`, any `delete_*` tool, or any other
tool that writes), and a probe never calls one. An implementation may allow fewer tools, never more. **Probe
maxima.** The per-run call cap is a positive integer no greater than 20 probe calls per run. The probe time budget
is the total wall-clock time one run spends in probe calls; it is positive and no greater than 120 s, which is
strictly less than the 600 s run timeout and leaves the rest of the run its time. A probe call that would exceed
the cap or the remaining budget is not made. The implementation chooses the operational cap and budget at or below
these maxima and records both values. If either value is missing, is not positive, or is above its maximum, the
run makes no probe calls and keeps every candidate fact tagged as unverified. Task-agent tools, the retriever and
write authority are unchanged. **Probes fail closed.** If a probe times out, errors, cannot reach the system of
record, or is not made because the cap or the budget is exhausted, the candidate fact is kept and tagged as
unverified, and it is not promoted as verified. It is never silently dropped and never silently confirmed.
R9. It never records passwords, tokens, financial account details, or anything marked confidential. It does not
write to the legacy palace.
R10. Tenants inherit it through `inherit.crons` (default all), Tenant D included.

### 4.4 W2 weekly conversation archive

R11. A platform job (agents have no shell on `main`) runs weekly per enrolled gateway (Sunday 04:00 UTC, the
legacy hub's slot) on the gateway's node (the state PVC is RWO), with its own CPU and memory limits, holding the
palace writer lease as R29 says, and files every **closed** session (no event for 24 h) not already filed:
1. export through `openclaw sessions export-trajectory` (redacted by OpenClaw) and write the bundle's
   `session-branch.json` (header plus canonical entries) as JSONL to `<seat>/<session-key>.jsonl`: that is the Pi
   agent JSONL `mine --mode convos` reads natively (P0: tested, tool results skipped, re-mine skips the file).
   Unchanged files are left untouched so `mine` skips by mtime and `delete_by_source` can remove the session later;
2. second redaction pass `redact.py --tree`, then `gitleaks dir`; a finding drops that session and records it;
3. `mempalace --palace <live> mine <dir> --mode convos --wing conversations --agent <seat>` (rooms by topic as
   MemPalace assigns them; drawer metadata keeps session key, seat, channel, date) and stamps every drawer with
   its **access label** in the label index (4.6, R24): the conversation's participants (resolved person ids) and,
   for a channel or group conversation, the channel/team id;
4. record the high-water mark (last session filed) in a state file on the PVC.
R12. Eligible: interactive sessions of enrolled seats. Excluded: cron, heartbeat, sub-agent internals, incognito,
any session a person asked to forget (4.6), and every tool result and model thinking block (MemPalace `convos`
mode skips them). One exclusion rule serves three consumers: `memoryPolicy.excludeSessions` (hook sources,
channels, chat types) governs dreaming, `session-backfill` and W2 alike; W2 adds the session kinds above and the
forget list.
R13. The job is idempotent (`mine` skips files already filed), resumable, and bounded per run (D1: max sessions
and minutes per run; sizing: the legacy hub mined 281 session files into 7,167 drawers in 13 minutes on 3 CPUs);
a gateway restart mid-run loses nothing.
R14. It runs with the gateway's own MemPalace binary and palace path, so the server and the job never disagree on
the embedder (`palace set-embedder` minilm, as the legacy restores).
R29. **One writer per palace: the HTTP hub.** A file-backed palace allows one writer process. P0 measured the
stdio child: it promotes itself to writer on its first mutating call and holds the lease until it exits; a second
child's writes are refused (`-32001 Peer MCP writer active`) and a CLI `mine` fails while it lives. OpenClaw spawns
one child per session, so today only the first seat that writes can write. Therefore (D14): the chart runs one
`mempalace serve` container per gateway pod (loopback, bearer token from the gateway-tokens Secret, the live
palace), renders `mcp.servers.mempalace` as `streamable-http` with that bearer header (the rag-mcp http pattern),
keeps `mempalace-legacy` read-only (stdio child or a second `serve --read-only`), and W2 runs `mine` in the pod so
it forwards to the hub. One Python process per palace replaces one per session (the hub's 2026-10-04 and 10-14 OOM
kills were MCP children). R7 and R11 still never overlap in time.

### 4.5 Backfill and review of all gateway history

The one-time process the hub admin runs per gateway, then never again (W2 keeps it current afterwards):

R15. **Inventory.** Count sessions, events and date range per seat, and the legacy export available. Post it on
the gateway's card before anything is filed.
R16. **Archive backfill (W2 with no high-water mark).** File every eligible Axle-era session since the gateway's
first boot. Same pipeline and checks as R11.
R17. **Legacy backfill (W6).** For spokes with a `class5-redacted` legacy export, mine those transcripts into
`palace-legacy` under wing `legacy-sessions` (same pipeline, labelled legacy), as the hub's legacy sessions were
on 2026-09-22. Off-cluster on the operator seat for large exports; streamed in and verified by sha256, the
runbook's late-restore steps.
R18. **Review pass (W5), two halves.** W5a, the working-set half, is OpenClaw's own
`openclaw memory session-backfill --apply` per seat (92-day window, message-hash dedup, provenance gates, excluded
sessions respected): it stages `MEMORY.md` candidates and never writes `MEMORY.md` itself, which is D4's "listed
only" by construction; the memory seat or a person promotes. W5b, the KG half, is a budget-capped batch job on
`litellm/default` that reads the archived drawers week by week (oldest first) and, per batch:
- extracts durable facts into the KG with `source_drawer_id` and `valid_from` (the session date), `kg_query`
  before every add and `kg_supersede` for a change, resolving supersession in date order (an older fact is
  superseded by a newer one, never the reverse);
- lists `MEMORY.md` candidates W5a missed (not applied: the memory seat or a person decides, D4);
- lists contradictions with the current `MEMORY.md` or KG and anything that looks like a secret (dropped);
- writes a batch report to the gateway's card: weeks covered, sessions read, facts added and invalidated, cost.
R19. **Spot check.** After the review pass, a sample (D4: 20 facts per gateway, random) goes to the human gate on
the card with source quotes. Wrong facts are invalidated; a high error rate stops enrolment of the next gateway.
R20. **Order.** Hub first, then Tenant A (canary), Tenant C, Brightwire, Tenant D, TENANT_B, Tenant F, Tenant E. Each
gateway's review pass finishes and passes its spot check before the next starts.

### 4.6 Memory privacy: a per-spoke setting, open by default

Most small businesses on the platform want the best recall, not walls between their own people. So privacy is a
setting, and the default is the high-performance one.

R21. **Setting.** `gateway.memory.privacy: open | scoped` per spoke (and the hub), default `open`. The chart, the
packs and the jobs read it; nothing else differs between spokes. Changing it is a fleet PR the spoke admin asks for.

R22. **`open` (default): every memory plane on, shared across the business.**
- OpenClaw: dreaming on, the pre-compaction memory flush on, `memory_search` over notes **and** session
  transcripts (`sessionMemory: true`; session visibility `all`), `MEMORY.md`/notes keep whatever helps the next
  conversation, client and matter context included.
- MemPalace: W1 curator, W2 archive, W5 review pass, and every seat's reads return every item. No access labels
  are needed for retrieval (they are still written, R24, so a spoke can move to `scoped` later without
  re-filing).
- RAG is unchanged: SharePoint files stay gated per person by `sharepoint_access_scope` in both modes, because
  that gate mirrors Microsoft's own permissions, not a memory choice.
- `memory.search.rememberAcrossConversations` is rendered explicitly by the chart from the privacy setting
  (`true` in `open`, `false` in `scoped`). P0: the flag does not decide whether transcripts are searched (that is
  `sessionMemory` plus session visibility, which is why A6 already held on Tenant D on 2026-10-19); it
  gates the Active Memory plugin's protected recall, so rendering it keeps the doctor quiet and the behaviour
  written down. Cross-conversation recall as a feature is what the D16 trial evaluates.
- Fleet as of 2026-10-20: every spoke and the hub `open`, Tenant D included (Casey: "turn on all of
  Tenant D's memory systems").

R23. **`scoped`: the SharePoint model applied to memory**, for a spoke whose people must not see each other's
private conversations (a firm with ethical walls, a client-facing deployment). It indexes everything and gates
every answer by the person asking:
- a person-aware MCP proxy in front of both palaces (same transport pattern as rag-mcp HTTP: `X-Axle-Actor` from
  the `litellm-end-user` plugin, membership lookups cached, fail closed);
- an item passes if the person took part in that conversation, is a current member of its channel/team, or the
  item is `firm`-scoped; in a channel or group turn the gate uses the whole audience (only `firm` items and items
  from that same channel);
- a sub-agent working for a person carries that person's actor; a turn without one sees only `firm` items;
- OpenClaw's ungated planes are restricted: first by admission policy (`memoryPolicy.excludeSessions.chatTypes:
  [direct]`, so DMs never reach dreaming or backfill while group and channel conversations still consolidate),
  then, where that is not enough, dreaming and the memory flush off; `memory_search` notes only,
  `MEMORY.md`/notes firm-wide facts only (the Tenant D rules of 2026-09-26..10-19, now the `scoped`
  preset). Conversation recall goes through the gated archive.
- Built when the first spoke selects `scoped` (phase P5); until then it is specified, not shipped.

R24. **Labels always, in a label index.** A MemPalace drawer carries no metadata field and search has no metadata
filter, so labels live beside the palace, not in it: in both modes W2 writes `drawer_id -> {session_key, seat,
channel, participants, label}` to a platform-owned SQLite index on the state PVC (`mempalace/labels.sqlite3`)
from the converter's manifest, and W1/W5 put the `firm` / `scoped` label and provenance of every KG fact in
`source_file` / `source_drawer_id`. The `scoped` proxy (R23) filters search results by drawer id against the
index, asking the palace for more candidates than the caller's limit. They cost nothing in `open` and make a
later switch to `scoped` a setting change, not a re-filing.
R25. **Forget (both modes).** A person or the spoke admin can ask for conversations to be removed. One operation,
four steps: `openclaw memory forget --session <key>` on every seat that saw the session (derived notes, index
chunks, dreaming pre-images; OpenClaw keeps the transcript); `delete_by_source` on that session's archive file (its
drawers) plus its label-index rows; `kg_invalidate` of every fact whose only provenance is that session; the
session key on W2's never-file list (`memoryPolicy` is prospective only, so the list is what stops a re-file).
**Deletion covers lineage.** The same operation also covers what was derived from the session, and it finds
that by the stored lineage records (R37, R38, R41), not only by the facts the forget invalidated. The traversal
has five parts. (a) Collect the forgotten sources: the session key, its archive file and that file's drawers, and
every fact the forget invalidated. (b) Read the lineage records and select every R37 entity card and R38 people
card, in its current form and in every stored revision, and every R41 AAAK compressed summary whose lineage names
any of those sources. This includes card text derived from a source that produced no KG fact. (c) Rebuild each
selected card without the forgotten sources, or purge it, including its stored revision history; where the store
cannot hard-purge drawer revision history, the card is removed by delete-and-recreate instead of an in-place
update. Invalidate each selected summary, so it is recomputed without that source and cannot re-introduce the
deleted fact. The lineage records of a rebuilt or purged artifact are replaced or removed with it. (d) Fail
closed on missing lineage: a card, a card revision, or a summary that has no lineage record, or an incomplete
one, is treated as derived from the forgotten session and is rebuilt or purged, or invalidated, in the same way,
so missing lineage cannot hide source-derived text. (e) Write an audit record of the traversal: the sources
collected, the lineage records consulted, each artifact rebuilt, purged or invalidated, and each artifact treated
as unlineaged. The record holds identifiers and counts, not the forgotten content. If the traversal cannot
finish, the forget is reported as incomplete, not as done. It is not a general erasure: the transcript,
paraphrases the agent wrote elsewhere and freeform edits remain, as do correlated but independent retained notes,
and R28 says so.
R26. **Retention.** Archive drawers are kept until deleted (D2); the legacy palace keeps its 90-day backup rule.
R27. **No secrets, ever (both modes).** Two redaction passes (OpenClaw export + `redact.py`) and a secret scan
precede every filing; a credential is dropped, whatever the mode (the 2026-09-28 RAG lesson).
R28. **Told at enrolment.** When a spoke is enrolled (or its mode changes), the spoke admin is told in plain
words what its memory keeps and who can recall it, and how to ask for `scoped` or for something to be forgotten.
The wording also states the limit of forgetting: correlated but independent retained notes can still let a reader
infer a forgotten fact, cascade deletion (R25) cannot remove that inferential residue, and such notes are not
deleted automatically.

### 4.7 Health and observability (MP07)

R30. The tenant diagnostic gains a bounded `memory` block: servers rendered and which seats may call them; live,
legacy and archive drawer and KG counts; palace size and HNSW segment status; recorded embedder identity; writer
lease holder or daemon state; `mempalace audit` score (3.11.0); last write per writer (W1 diary, W2 high-water
mark); last dreaming run. Counts and timestamps only, no content.
R31. Alerts in the daily digest: a writer that ran `ok` without writing (W1 > 26 h, W2 > 8 days); a rendered
server no seat can call; a review pass over budget; a redaction or secret-scan drop.

## 5. User stories

- A Brightwire salesperson asks "when did we last change the Pattern Energy pricing, and why?": the agent finds
  the KG fact with its date and the archived conversation that set it, though the session aged out of
  OpenClaw's index weeks ago.
- The hub's reliability agent asks "what did we decide about Teams private channels?": the KG answers with the
  decision and its date; the archive gives the thread.
- Casey asks Tenant C's assistant about a legacy SSS decision from August: the legacy palace answers,
  labelled as legacy.
- A Tenant E family member asks that their conversations be forgotten: the spoke admin files the request;
  drawers and single-source facts are removed and the session never re-filed.

## 6. Acceptance

| # | Check |
|---|---|
| A1 | Pack lint and chart test (R6) pass on main and fail on a seeded broken seat list |
| A2 | W1 writes a diary drawer every night for 7 nights on every shared gateway; at least one KG fact per night on gateways with notes that night |
| A3 | W2 files a known closed test session within 8 days; re-running files nothing new; the secret-scan drop path is exercised with a planted fake token |
| A4 | Backfill: each gateway's archive drawer count matches the inventory (minus recorded drops); review report posted; spot check ≥ 90 % correct (D4) |
| A5 | Forget (R25) removes a test session's drawers and its single-source facts, and W2 does not re-file it; once cards and compressed summaries exist (P7, P8), the copy-plus-lineage forget-audit (R42) passes for that session |
| A6 | `open`: on a test spoke, a fact said in person A's DM is recalled in person B's chat the next day (memory_search transcript hit, MEMORY.md after dreaming, KG fact after W1); credentials planted in a DM are not filed |
| A6b | `scoped` (P5, first spoke that selects it): A cannot retrieve a drawer or `scoped` fact from B's DM; a channel member can retrieve that channel's items; a DM-only item is withheld in a channel turn; a turn without an actor sees only `firm` items; no transcripts in `memory_search` |
| A7 | Health block (R30) on every gateway; the "ok without write" alert fires on a seeded case |
| A8 | Recall golden set per gateway (20-50 questions drawn from real history with the expected drawer or fact, the shape of the RAG golden set): measured before W1/W2, after P1, after P2 and after each backfill; P3 starts only on a measured lift on Tenant A (D15) |

## 7. Phases

| Phase | Scope | Gate |
|---|---|---|
| P0 | **Done 2026-10-20** ([P0 note](../status/2026-10-20-mempalace-p0-spike.md)): 3.11.0 opens identity-recorded palaces unchanged (D13); the W2 converter is `session-branch.json` to Pi JSONL (R11); the stdio child holds the writer lease for life, so the HTTP hub is the single writer (R29, D14); `rememberAcrossConversations` only gates Active Memory (R22); W5b cost about USD 10-20 fleet-wide by sizing (D3). Left to P1/P3: hub history count, golden-set seeding, the real W5b figure | Casey reads the P0 note |
| P1 | Standard access (R3-R6) + doctrine (R1-R2) + W1 curator (R7-R10) + privacy setting with `open` as default (R21-R22) + health block (R30-R31) + golden sets (A8) + active-memory trial on Tenant A (D16) | A1, A2, A6, A7, A8 baseline |
| P2 | W2 archive job with access labels (R11-R14, R24) + forget (R25) | A3, A5 |
| P3 | Backfill + review, hub then Tenant A (R15-R20) | A4 on both |
| P4 | Backfill + review, remaining spokes in order; legacy backfill (R17) | A4 per gateway |
| P5 | `scoped` mode (R23): person-aware gate, audience rule, actor on sub-agents, ungated-plane preset; built when the first spoke selects it | A6b on that spoke |

## 8. Risks

| Risk | Mitigation |
|---|---|
| The review pass invents or mis-dates facts | provenance on every fact; date-ordered supersession; spot check before the next gateway; invalidate, never delete, so errors are reversible |
| A secret lands in a palace | two redaction passes + secret scan; tool results never filed; dropped in every mode (R27) |
| In `open`, something said privately is recalled in someone else's chat | intended and disclosed (R22, R28); the spoke admin can switch to `scoped` (R23) or ask to forget (R25); SharePoint files stay gated per person regardless |
| A `scoped` spoke leaks | gate at retrieval, fail closed; audience rule; actor on sub-agents; ungated-plane preset; A6b before the spoke is switched |
| The model repeats something within one session to a new participant | DMs are one session per person (`dmScope: per-channel-peer`); group chats use the audience rule; a person added to a group later sees only items the group could see |
| A `scoped` fact mislabelled `firm` | default `scoped` when unsure; the spot check (R19) samples labels too; label errors are fixed by re-labelling, not deletion |
| Palace growth slows search (hub legacy is 589 MB) | archive in its own wing; MemPalace HNSW checkpoint settings (memory: two local patches on the hub seat, upstream reports); size in the health block |
| Model cost of the backfill | per-gateway cap; P0 measures cost per 1k events; batches stop at the cap |
| Concurrency with the gateway (SQLite locks seen on `memory index`) | W2 reads exports, not live stores; one writer at a time per palace; niced; outside business hours |
| A green job hides a failure again | R8 always writes a diary line; R31 alerts on ok-without-write |

## 9. Cost

| Item | Estimate | Cap |
|---|---|---|
| Development (P1-P2: packs, chart CronJob, sidecar health block, lint, tests) | USD 100 | 150 |
| P0 spike | USD 20 | 30 |
| W1 run | about USD 1/month per gateway (30 runs × about 10k tokens × 3 turns at USD 1/M) | warn at 2× |
| W2 run | no model; CPU only (local embedder) | — |
| MemPalace 3.11.0 re-embed (one-time, first `convos` mine per gateway) | CPU only: minutes per spoke palace, under an hour for the hub's 79k-drawer legacy palace | — |
| Backfill review (W5b), fleet | USD 30-60 (W5a is a built-in CLI with no model cost; measured in P0) | USD 75; per gateway USD 15 |

## 10. Decisions

| # | Decision | Status |
|---|---|---|
| S1 | MemPalace roles as in 4.1 (OpenClaw = working memory; RAG = documents; MemPalace = KG + conversation archive) | decided, Casey 2026-10-20 |
| S2 | W1 curator on the hub as well as the spokes | decided, Casey 2026-10-20 |
| S3 | Standard across the fleet: every spoke and the hub, same writers; privacy mode the only per-spoke difference (R21) | decided, Casey 2026-10-20 |
| S4 | Implementation by hub engineering through runners; this seat writes the PRD and plan and reviews | decided, Casey 2026-10-20 |
| S5 | `scoped` mode = privacy by identity at retrieval, the SharePoint model (R23) | decided, Casey 2026-10-20 (v0.2) |
| S6 | Privacy is a per-spoke setting, default `open` (every memory plane on, shared across the business); Tenant D, Tenant C, Brightwire and every other spoke start `open` | decided, Casey 2026-10-20 (v0.3) |
| D1 | W2 per-run bound: rec. 200 sessions or 30 minutes per run, whichever first | decided, Casey 2026-10-20 (recommendation taken) |
| D2 | Archive retention: rec. kept until deleted (forget path) | decided, Casey 2026-10-20 (recommendation taken) |
| D3 | Review-pass model and caps: rec. `litellm/default`, USD 25 per gateway, USD 150 fleet | decided, Casey 2026-10-20 (recommendation taken) |
| D4 | Review output: rec. KG facts applied automatically with provenance; `MEMORY.md` candidates listed only; spot check 20 facts per gateway, stop below 90 % | decided, Casey 2026-10-20 (recommendation taken) |
| D6 | Legacy transcript backfill into `palace-legacy` (R17) for every spoke with a class 5 export: rec. yes, with access labels from the legacy session keys where resolvable, else `firm`-only after review | decided, Casey 2026-10-20 (recommendation taken) |
| D12 | Hub mode: rec. `open` (two hub admins, Casey and Garrett) | decided, Casey 2026-10-20 (recommendation taken) |
| D10 | `scoped` mode identities on the hub, if the hub ever selects it: hub realm (Casey, Garrett) | decided, Casey 2026-10-20 (recommendation taken) |
| D11 | `scoped` mode "see everything" grant: rec. nobody by default; the spoke admin by explicit grant, audited | decided, Casey 2026-10-20 (recommendation taken) |
| D13 | MemPalace pin 3.11.0 (forget tools, `kg_supersede`, `audit`, security fixes); P0: identity-recorded palaces open unchanged, the one-time `convos` re-embed only touches palaces that hold conversation files (hub legacy, with P4) | decided, Casey 2026-10-20 |
| D14 | Writer topology (R29): one `mempalace serve` HTTP hub per gateway pod as the single writer; stdio children replaced by a `streamable-http` client; W2 forwards to the hub. P0 measured the stdio child holding the lease for life | decided, Casey 2026-10-20 |
| D15 | Eval gate: A8 golden sets are the P3 entry criterion (measured lift on Tenant A), not drawer counts | decided, Casey 2026-10-20 |
| D16 | OpenClaw `active-memory` trial on Tenant A in P1 (the chart's plugin allow list gains it for one spoke; a cheaper model for its sub-agent); adopt fleet-wide only on an A8 lift at acceptable cost | decided, Casey 2026-10-20 |

## 11. Enhancements beyond P1-P5 (index)

From the 2026-10-20 review of open-source agent memory systems (Mem0, Zep/Graphiti, Letta, LangMem, Cognee, Honcho,
Hindsight, Mastra, MemOS and others). E0-E2 and E4 are in P1 (cards MP10, MP11, MP14, MP15); E3, E5, E6 and E7 are
specified in section 12 (phases P6-P8), together with the research patterns this table did not list.

| # | Enhancement | Why | When |
|---|---|---|---|
| E0 | Recall eval harness per gateway (A8) | nothing else tells us the layer works; every 2026 leader runs one in-house | P1 |
| E1 | Provenance chain `MEMORY.md` -> KG fact -> drawer -> session (R8, R18) | makes W5 reversible and answers "why do we believe this" | P1, P2 |
| E2 | Temporal recall: `as_of` and `kg_timeline` in the `recall` skill; `kg_supersede` everywhere | the KG is bi-temporal already; nobody asks it temporal questions | P1 (skill change) |
| E3 | Fused recall as one loopback MCP tool (memory_search + palace + RAG, rank fusion, LiteLLM `/rerank`, citations, gap note) | one call instead of five; server-side rerank; the rag-mcp http pattern | after A8 can measure it |
| E4 | OpenClaw `active-memory` trial (D16) | built-in, never loaded; may replace part of the `recall` skill | P1, Tenant A |
| E5 | Flush-time KG extraction (memory flush or a session-stop hook feeding the daemon) | moves facts from nightly to same-day, the write-time pattern of Mem0 and Hindsight | after W1 is stable |
| E6 | Typed rooms and dated, prioritised `MEMORY.md` lines | cheap structure, better promotion | with W1 |
| E7 | Re-evaluate a graph memory with per-user namespaces (Graphiti, Hindsight) | only if A8 shows a gap or a second spoke selects `scoped` | revisit 2027 Q1 |

## 12. Comprehensive memory upgrade (P6-P8)

Casey 2026-10-20: "take this opportunity to create a comprehensive upgrade of the memory systems from your research".
This section turns every pattern the market scan found in the 2026 leaders into a requirement on this stack, keeping
the three planes and MemPalace (section 4.1) and changing how they are fed, searched and kept. Each requirement
names the system that proved the pattern. Nothing here starts before P1 is live on Tenant A and A8 has a baseline, because
every item below is judged by the golden sets (D15), not by opinion.

### 12.1 Where the stack stands against the leaders

| Pattern (who proved it) | Today | After P1-P5 | This section |
|---|---|---|---|
| Write-time extraction with dedup (Mem0, LangMem, Hindsight) | none | nightly W1 with `kg_query` dedup | R33 same-day curation; R34 session-close extraction spike |
| Hybrid + rerank + provenance in one retrieval call (Zep, Hindsight, Honcho, Cognee) | RAG only; `recall` skill fans out 3-5 tool calls | unchanged | R35 fused recall service |
| Graph traversal in recall (Graphiti, HippoRAG, Cognee) | KG one-hop never used | `as_of` queries (MP10) | R36 entity hops and tunnels |
| Typed memory with routing (Hindsight four networks, LangMem, MemoryOS) | untyped notes | typed diary rooms (MP11) | R37 entity and people cards |
| Per-person model of the user (Honcho peer cards, Mem0 `user_id`, Zep user graphs) | one `USER.md` per agent | `scoped` retrieval gate (P5) | R38 people cards keyed by the actor |
| Importance and dated priority on in-context notes (Mastra, OpenClaw importance multiplier) | none | none | R39 note-writing convention |
| Embedding quality (every leader uses a 768+ dim model; MemPalace's recall rests on verbatim storage plus MiniLM) | MiniLM 384 local | unchanged | R40 embedder bake-off |
| Sleep-time consolidation of the archive itself (Letta, A-MEM, MemPalace `compress`/`rooms`/`kg normalize`) | none | none | R41 monthly palace hygiene (W4) |
| Eval harness run continuously (Mastra, Hindsight, Mem0) | none | one-turn scoring (MP14) | R42 nightly scoring |
| Memory poisoning guard (OpenClaw origin classes; hub skill agent-security-hardening CMM-004) | OpenClaw only | W2 interactive-only | R43 trust class on filed memory |
| Prompt-cache-friendly in-context memory (Mastra append-only, Claude Code index) | MEMORY.md rewritten nightly | unchanged | R44 stable working set |
| Graph memory with per-user namespaces (Graphiti, Hindsight) | no | no | D23 revisit trigger |

### 12.2 Requirements

**P6 Retrieval (the biggest measured lever).**

R35. **Fused recall service.** One loopback MCP tool `recall` (container in the gateway pod, the rag-mcp http
pattern, `X-Axle-Actor` stamped by `litellm-end-user`) that takes a question, an optional time window and entity
list, and returns one ranked, cited list plus a gap note. It fans out server-side to: the seat's OpenClaw memory
index (notes and transcripts; P6 spike decides between `openclaw memory search --json` from the gateway image and a
read-only open of the seat's sqlite-vec index with the same embedding model), the MemPalace hub (`search` with
`candidate_strategy: union`, `wing`/`since` filters, plus `kg_query` for each entity, R36), and `rag_search`;
fuses by reciprocal rank (k = 60); reranks the fused top 20 through LiteLLM `/rerank` on the tenant key (the RAG
reranker, no new provider); applies a per-plane diversity cap; returns top k with provenance (note path and line,
drawer id with wing and room, document and chunk, KG fact with validity) and the gap note (stale, contradiction,
degraded plane, missing). The `recall` skill becomes a thin wrapper that calls this tool once; the fan-out procedure
stays as the fallback when the tool is absent. Latency budget 1.5 s p95 with rerank. Cost: one rerank call per
question (the RAG rate), no extra model turn.

R36. **Entity hops.** For questions that name an entity, the service adds the KG's one-hop neighbourhood
(`kg_query` both directions, `as_of` when a date is given) and MemPalace `find_tunnels` / `traverse` results from the
drawer hits' wings, as candidates in the same fusion. The skill text names when a hop is worth it (people, clients,
projects, decisions) and when not (document questions).

R40. **Embedder bake-off.** Measure MemPalace recall on the A8 sets with three embedders: MiniLM 384 (today, local),
EmbeddingGemma 2 768 (3.11.0 opt-in, local, CPU cost measured), and `text-embedding-005` through LiteLLM
(`openai-compat`, the key mounted only into the hub container of R29, never into a stdio child, which is what the
runbook objected to). Switch rule (D18): a change needs a hit@5 lift of at least 5 points on two gateways, a full
re-embed per palace (planned per gateway, off-hours, `repair rebuild-index`), and the health block recording the
identity (R30). Note that OpenClaw's index and RAG already use `text-embedding-005`; one model across the planes
also makes R35's fusion scores more comparable.

R42. **Nightly scoring.** The A8 golden sets are scored every night by a reviewer-seat cron (`memory-eval`, the model
eval harness pattern of Miguel's lane), reporting hit@5 and MRR per plane and fused to the card and the daily
digest; a drop of more than 10 points on any gateway is an alert (R31). The sets grow from misses: a question the
service could not ground becomes a candidate entry the spoke's `main` confirms. The evaluation criteria include a
**copy-plus-lineage forget-audit** case: after a forget (R25), the audit confirms the forgotten content is absent
from archive copies, from R37 and R38 cards and their revision history, and from R41 compressed summaries. The
audit works from the stored lineage records and the traversal audit record of R25: it checks that every artifact
the record lists was rebuilt, purged or invalidated, and that no remaining lineage record names a forgotten
source. The case fails if any card, card revision or summary has no lineage record, or still carries forgotten
content. It covers each artifact class from the phase that introduces it: archive copies from P2, cards and their
revision history from P7, compressed summaries from P8. Inferential residue (R28) is reported as a disclosed
limit, not as an audit failure.

**P7 Freshness and people.**

R33. **Same-day curation.** W1 runs four times a day (03:30, 09:30, 15:30, 21:30 UTC) instead of once, bounded to
the notes and `MEMORY.md` changes since its last run (state in its own diary line), with the same dedup rule (R8).
Cost about USD 4 per gateway per month (warn at 2×). This is the cheap form of the write-time pattern: a fact stated
at 10:00 is in the KG by 15:30 without hooks or new code. Every run stays under R8's read-only probe limits (the closed
eight-tool allowlist, at most 20 probe calls and at most 120 s of probe time per run, no mutating tools), and a
fact whose probe fails or is not made stays tagged as unverified.

R34. **Session-close extraction (spike only, D22).** Measure whether OpenClaw's pre-compaction memory flush and
session end can carry a bounded extraction turn (the flush already writes the daily note; the question is whether a
second step may call `kg_add`/`kg_supersede` on the HTTP hub without a model fallback into the user's turn budget).
Shipped only if R33 leaves a measured gap on the A8 sets.

R37. **Entity cards.** For each hot entity (a client, project or person with 3 or more KG facts or 5 or more drawer
mentions in 30 days) W1 keeps one card drawer in room `facts/entities`: a 10-line summary with the current facts and
their dates, updated with `update_drawer` (revisions kept), never duplicated. The card is what R35 shows first for an
entity question; the KG facts and drawers are the evidence beneath it. A card refresh may use R8's read-only
probes under the same limits (closed allowlist, call and time maxima); a fact left unverified is not shown on the
card as verified. **Durable lineage.** Every card stores per-entry lineage: for each line or statement on the
card, the identifiers of the KG facts and of the source drawers, source files and sessions it was derived from.
Lineage is kept for the current card and for every stored revision. A drawer carries no metadata field (R24), so
the lineage lives beside the palace: a lineage record keyed by card drawer id and revision in the label index of
R24, or an equivalent durable record on the same volume. It is written in the same operation as the card write;
a card write whose lineage record cannot be written is not kept. When a forget (R25) names a source in a card's
lineage, or the card or one of its revisions has no lineage record, the card is rebuilt or purged including its
revision history, by delete-and-recreate where the store cannot hard-purge revisions. (Hindsight's
entity-summary network, Zep's community nodes, in MemPalace terms.)

R38. **People cards keyed by the actor.** In `open` mode, W1 keeps a people card per person who talks to the spoke
(entity `person:<actor-id>` from the Teams or Mattermost identity the platform already stamps; the display name is a
fact, not the key): role, team, matters or accounts they own, stated preferences (format, language, channel), and
open follow-ups, each with provenance. At turn start the AGENTS.md rule has the seat read the card for the current
actor (`kg_query person:<actor-id>`, or the R35 service's `actor` field) so the assistant knows who is asking without
a `USER.md` per person. In `scoped` mode the card holds `firm`-labelled facts only; preferences stated in a DM stay
with that person's own conversations. People cards never hold credentials or personal financial details (R27), and a
person may ask for their card to be removed (R25 applies, and the removal covers the card's stored revision
history). The provenance of each entry is stored as durable per-entry lineage in the same form and place as R37:
the KG facts, source drawers, source files and sessions behind each entry, for the current card and for every
stored revision, written in the same operation as the card write. The R25 traversal reads it, and a people card
or revision without a lineage record is rebuilt or purged like any other. This is Honcho's peer card and Mem0's
`user_id` scope without a second store.

R39. **Note-writing convention.** The `memory-topology` skill and the pack AGENTS.md give the working-set planes
the dated-priority form the leaders converge on: every durable line in a daily note starts with a date and carries
the importance marker OpenClaw's index multiplies by (1-10, set at write time; the exact syntax is confirmed from
the 2026.9.5 build in the P7 spike and written into the skill), decisions carry the deciding person and date,
superseded lines are marked, not deleted. Dreaming's promotion gates (recall count, unique queries, score) then
work with the agent instead of against it.

R43. **Trust class on filed memory.** W2 drawers and W1/W5 KG facts record the origin class of what they came
from, following OpenClaw's own classes: `owner` (a person of the business), `agent`, `untrusted` (content a tool
fetched from outside: web, mail hooks, documents from external senders). Facts whose only source is `untrusted`
content are filed but never promoted to a people or entity card and never offered by R35 without the label; the
exclusion rule of R12 already keeps hook sessions out. (OpenClaw memory provenance; hub skill
agent-security-hardening CMM-004.)

**P8 Hygiene and the working set.**

R41. **Monthly palace hygiene (W4).** A platform job per gateway, first Sunday 05:00 UTC after W2, running MemPalace's
own maintenance in order: `audit --json` (score to the health block, `--fail-under` as an alert), `kg normalize`
(plan, then apply when the plan touches only predicates), `rooms propose` for the `conversations` wing and `tunnels
propose` (both through LiteLLM on the tenant key, `--llm-model` pointed at `litellm/default`, cost capped at USD 2 per
run), `sync --apply` to prune drawers whose source file was removed by the forget path, `compress` for wings older
than one year (AAAK summaries in their own collection, originals kept). Every step is logged to the diary; the job
never deletes a drawer that `sync` did not mark. Every AAAK summary stores durable lineage: the job records, in the
same step in which `compress` writes the summary, every source drawer, source file and session it was derived
from, and every KG fact where one applies, in a lineage record keyed by the summary's id beside the card lineage
of R37. An AAAK summary whose lineage names a source the forget path removed, or that has no lineage record, is
invalidated by that path (R25); `compress` recomputes it without that source, so a summary cannot re-introduce a
deleted fact.

R44. **Stable working set.** Because `MEMORY.md` is injected into every turn, each rewrite changes the prompt prefix
for every seat that reads it. The curator and the note convention keep `MEMORY.md` as an index under the 12k-char
cap (runbook 9.1) with detail in notes and cards; dreaming stays once nightly (no `frequency` increase); the people
and entity cards (R37, R38) are fetched on demand, not injected. The P8 spike measures prompt-cache hit rates before
and after on one spoke (LiteLLM usage logs) and reports the token saving.

### 12.3 Phases and gates

| Phase | Scope | Gate |
|---|---|---|
| P6 Retrieval | R35 fused recall service (spike first: memory-index access path, latency), R36 entity hops, R40 embedder bake-off, R42 nightly scoring | A8 lift on Tenant A and one customer spoke against the P1 baseline; p95 within budget; rerank cost per question recorded |
| P7 Freshness and people | R33 W1 four times daily, R37 entity cards, R38 people cards, R39 note convention, R43 trust class; R34 spike | A8 lift on "who / what changed today" questions; a Teams user on Tenant D or Tenant C is recognised by the card (acceptance test with two people); no card holds a secret (planted test) |
| P8 Hygiene | R41 W4 monthly job, R44 working-set stability measurement | `audit` score rises on two gateways; prompt-cache figures posted; no drawer lost (counts before and after) |

Order: P6 after P1 is live on Tenant A (needs the A8 baseline and the HTTP hub); P7 in parallel with P2 (needs W1 and
the hub); P8 after P3 on the hub (the first palace large enough to need it). Each phase is one EPIC-level card with
its own sub-cards, cut when the gate before it is met.

### 12.4 Cost

| Item | Estimate | Cap |
|---|---|---|
| P6 development (service, skill, bake-off, scoring cron) | USD 150 | 220 |
| P6 run: rerank per recall question | the RAG rerank rate; about USD 2 per gateway per month at 50 questions a day | warn at 2× |
| P6 run: embedder switch, if taken | one re-embed per palace, CPU only for local models; `text-embedding-005` about USD 0.02 per 1k drawers | — |
| P7 development (curator cadence, cards, convention, trust class, spike) | USD 80 | 120 |
| P7 run: W1 four times daily | about USD 4 per gateway per month | warn at 2× |
| P8 development (W4 job, measurement) | USD 60 | 90 |
| P8 run: W4 monthly | under USD 2 per gateway per run (LLM steps capped) | 2 |

### 12.5 Decisions

| # | Decision | Status |
|---|---|---|
| D17 | Build the fused recall service (R35) as a loopback MCP container, replacing the skill's fan-out (yes, after the A8 baseline; spike the memory-index access path first) | decided, Casey 2026-10-20 |
| D18 | Embedder switch rule (R40) (measure all three; switch only on a 5-point hit@5 lift on two gateways; `text-embedding-005` via the hub container is the expected winner but is not assumed) | decided, Casey 2026-10-20 |
| D19 | W1 cadence four times daily (R33) (yes; about USD 4 per gateway per month) | decided, Casey 2026-10-20 |
| D20 | People cards keyed by the actor (R38), including on customer spokes in `open` mode (yes; `scoped` spokes get firm-only cards; every card removable on request) | decided, Casey 2026-10-20 |
| D21 | Monthly W4 hygiene with LLM-backed `rooms` and `tunnels` steps (R41) (yes, capped at USD 2 per run; audit-only until the first P3 backfill makes a palace big enough to matter) | decided, Casey 2026-10-20 |
| D22 | Session-close extraction (R34) (spike only; ship only if R33 leaves a measured gap) | decided, Casey 2026-10-20 |
| D23 | Revisit a graph memory with per-user namespaces (Graphiti or Hindsight) (only if, after P6-P7, the A8 sets still show a gap on multi-hop or per-person questions, or a second spoke selects `scoped`; review date 2027-01-15) | decided, Casey 2026-10-20 |

Sources for v0.4: OpenClaw docs [dreaming](https://docs.openclaw.ai/concepts/dreaming.md),
[memory architecture](https://docs.openclaw.ai/concepts/memory-architecture.md),
[memory provenance and deletion](https://docs.openclaw.ai/concepts/memory-provenance),
[memory configuration reference](https://docs.openclaw.ai/reference/memory-config), [CLI memory](https://docs.openclaw.ai/cli/memory);
MemPalace [3.11.0 release](https://github.com/MemPalace/mempalace/releases/tag/v3.11.0),
[MCP schemas](https://raw.githubusercontent.com/MemPalace/mempalace/develop/mempalace/mcp_server/schemas.py),
[write-routing policy](https://raw.githubusercontent.com/MemPalace/mempalace/develop/docs/write-routing-policy.md);
fleet `docs/migration/hub-cutover.md` (session mining run); the pinned OpenClaw 2026.9.5 build (feature presence).
