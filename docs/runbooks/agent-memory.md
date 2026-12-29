# Runbook: agent memory on Axle

How a spoke's agents remember, where each plane lives, how it is wired, backed up and
verified, and how the legacy memory classes map onto it. PRD 10.5 (base-owned configuration),
PRD 16 (LiteLLM is the only model path), PRD 20 (tenant state backups). Skills that teach the
agents to use these planes: `memory-topology` (chooser), `recall` (fused answer),
`rag-search` (documents) in `agent-packs/spoke-base`.

## 1. Planes

| Plane | Where it lives | How the agent reaches it | Wired by |
|---|---|---|---|
| Hot notes: `MEMORY.md`, `memory/YYYY-MM-DD.md` | PVC `openclaw-state`, `workspace/<agent>/` | injected into the prompt; `memory_get`; the agent edits the files | OpenClaw workspace (`agents.defaults.workspace`) |
| memorySearch (semantic over notes and, experimentally, session transcripts) | sqlite-vec index in `runtime/agents/<agent>/agent/openclaw-agent.sqlite` on the PVC | `memory_search` tool (built-in `memory-core` plugin) | chart `gateway.memory.search` -> `memory.search` in `openclaw.json` |
| MemPalace (verbatim drawers, diary, temporal knowledge graph) | PVC tree `mempalace/palace` (chromadb sqlite + HNSW segments + `knowledge_graph.sqlite3`) | MCP tools `mempalace_*` (45 tools: `mempalace_add_drawer`, `mempalace_search`, `mempalace_kg_query`, `mempalace_diary_write`, ...) | chart `gateway.memory.mempalace` -> `mcp.servers.mempalace`; server baked into the gateway image |
| RAG (tenant documents) | module `rag-api` (pgvector, per-tenant database) plus the `rag-indexer` CronJob over the tenant docs bucket | MCP tools `rag/rag_search`, `rag/rag_list_documents` | chart `gateway.memory.rag` -> `mcp.servers.rag`; `rag-mcp` shim baked into the gateway image |
| Sessions (transcripts) | PVC `sessions/` and the agent sqlite | indexed by memorySearch when `sources` has `sessions` | OpenClaw session store |

Everything is base-owned (PRD 10.5). The tenant overlay (`mcp.local.json5`) may add
governed-gateway servers; it cannot remove or repoint a memory plane, because the base renders
the plane entries as siblings of the `$include` and sibling keys win.

## 2. memorySearch through LiteLLM

The chart renders (values `gateway.memory.search`):

```json
"memory": {
  "citations": "auto",
  "search": {
    "enabled": true,
    "provider": "openai",
    "model": "text-embedding-005",
    "fallback": "none",
    "sources": ["memory", "sessions"],
    "experimental": { "sessionMemory": true },
    "remote": { "baseUrl": "http://llm-proxy.platform.svc.cluster.local:4000/v1", "apiKey": "${LLM_PROXY_KEY}" }
  }
}
```

- `provider: openai` is the OpenAI embeddings API shape; LiteLLM serves it and routes
  `text-embedding-005` to Vertex (fleet `bootstrap/values/llm-proxy.yaml`, 768 dimensions, the
  same model the `rag-api` module uses).
- `${LLM_PROXY_KEY}` is the tenant virtual key from the `gateway-tokens` Secret, resolved by
  OpenClaw at config load; the ConfigMap never carries a key value.
- The key's allowlist must include the embedding model. Fleet policy:
  `policies/model-allowlist.yaml` (`text-embedding-005` is in the default list). Until the
  Control API owns key minting, update a key with LiteLLM `/key/update` using the master key
  from Secret Manager `platform--llm-proxy--MASTER_KEY` (never printed, never stored in a repo).
- `fallback: none`: a failing embedding is an explicit error, never a silent hop to another
  vendor (PRD 16).

Operating it inside the gateway container (the pod's own token, nothing leaves the pod):

```
openclaw memory status --agent main            # provider, model, indexed files, dirty flag
openclaw memory status --index --agent main    # rebuild if dirty (calls the embedding model)
openclaw memory index --agent main             # reindex
openclaw memory search "<phrase>" --agent main # what the memory_search tool would return
```

The index is rebuilt on demand by the gateway (file watcher plus the `--index` call above);
a restart is not required after writing a memory file.

## 3. MemPalace

- Image: `services/gateway-image` bakes `mempalace==MEMPALACE_VERSION` (3.11.0) in
  `/opt/mempalace` with chromadb's `all-MiniLM-L6-v2` ONNX embedding model already downloaded
  under `/opt/mempalace/home/.cache/chroma`. The pod has no route to the model host and a
  read-only root, so nothing is fetched at runtime.
- Chart: `mcp.servers.mempalace` = `mempalace-mcp --palace /home/node/.openclaw/mempalace/palace`
  with `HOME=/home/node/.openclaw/mempalace` and `MEMPALACE_CONFIG_DIR=.../mempalace/config`;
  `compose-config` creates the tree on first boot and links `.cache/chroma` to the baked model.
  Requests time out at 180 s (legacy parity).
- HTTP hub, one writer per palace (`gateway.memory.mempalace.transport`, PRD R29 / decision D14).
  A file-backed palace allows one writer process. Under `stdio` the gateway spawns one
  `mempalace-mcp` child per session and the first child to mutate holds the writer lease until it
  exits, so every other seat's `mempalace_add_drawer` / `kg_add` is refused with `-32001 Peer MCP
  writer active` (measured in the [P0 note](../status/2026-10-20-mempalace-p0-spike.md)) and a CLI
  `mine` cannot run either. Under `http` the chart renders one `mempalace-hub` container in the
  gateway pod — the gateway image, `mempalace serve --palace <state>/mempalace/palace --host
  127.0.0.1 --port <httpPort>` plus `MEMPALACE_PALACE_PATH`, the same `HOME`, config dir and offline
  flags as the stdio child —
  and `mcp.servers.mempalace` becomes a `streamable-http` client carrying the hub's bearer. One
  long-lived Python process per palace replaces one per session, and every seat can write. The
  bearer reaches the container only as `MEMPALACE_MCP_HTTP_TOKEN` (the one name 3.11.0's `serve`
  reads, upstream `website/guide/remote-server.md`), from the `gateway-tokens` key
  `gateway.memory.mempalace.tokenKey`, never on argv. `MEMPALACE_MCP_IDLE_HOURS=0` is set because
  upstream's watchdog stops an idle served palace after 8 h and this hub is the pod's always-on
  writer. Switch: `gateway.memory.mempalace.transport: http` in the tenant values, then sync the
  tenant secret `tenant--<slug>--MEMPALACE_HUB_TOKEN`. Rollback: set `transport: stdio`; the pod
  loses the hub container and the stdio child returns (the palace on the PVC is the same tree, so
  nothing is migrated either way). The legacy palace is unaffected: `mempalace-legacy` stays a
  read-only stdio child on both transports, and `toolFilter` is honoured on both.
- `serve` and `--palace`: on 3.11.0 `--palace` must come after `serve`. The `serve` subcommand
  declares its own `--palace` (default none), which overwrites a global `mempalace --palace X serve`,
  and the server then opens `<MEMPALACE_CONFIG_DIR>/palace`, a different and usually empty palace.
  Charts before the fix did exactly that (hub from 2026-11-03, tenant-c canary 2026-11-16).
  Check on a live pod: the `mempalace.mcp_server` process line must read `--palace
  <state>/mempalace/palace`, not `.../mempalace/config/palace`. A hub that ran the broken chart has
  drawers in `config/palace` that belong in the live palace; merge them before or right after the fix.
- Sidecar reader (MP09.3; `hub_memory_search`). With `transport: http` the chart also
  gives the `sidecar` container `MEMPALACE_TRANSPORT=http`, `MEMPALACE_HUB_URL=http://127.0.0.1:<httpPort>/mcp`,
  `MEMPALACE_HUB_TOKEN` (the same `gateway-tokens` key) and `MEMPALACE_LABELS_PATH=/state/mempalace/labels.sqlite3`.
  Its `GET /memory/search` (status port, Control API caller only) then calls `mempalace_search` on the
  hub, read-only and fixed to wing `hub-admin-assistant`. Under `stdio` none of these render and the
  route answers 503 `palace hub not enabled`; the Control API reports the palace half as `unavailable`
  and still returns queued notes. Check from the hub: `GET <sidecar>/healthz` shows
  `memorySearch.enabled: true, transport: http`.
- Turning it on for the hub (the hub-admin assistant's palace): in the hub gateway's tenant values set
  `gateway.memory.mempalace.transport: http` and provision `tenant--<hub slug>--MEMPALACE_HUB_TOKEN`; in
  the hub chart values set `controlApi.hubMemory.enabled: true`. Canary on Tenant A first (MP09 acceptance:
  two seats write in the same minute, `openclaw mcp probe mempalace` lists the tools, gateway pod RSS
  versus the stdio baseline), then the hub, then the fleet, never mid-turn.
- The legacy hub kept two hand patches in site-packages (memory note `mempalace-local-patches`):
  hnsw `sync_threshold` 50 000 -> 2 000 so the palace checkpoints, and "absent
  `dimensionality` is not corruption" so checkpointed segments are not quarantined. Both are
  upstream at 3.10.0 (`_HNSW_WRITE_DEFAULTS` batch 100 / sync 1000;
  `_missing_dimensionality_appears_recoverable`). Verified before pinning: 1 150 drawers
  filed over stdio (past the sync threshold), server restarted, first search 0.7 s with a hit,
  no `.corrupt-*` or `.drift-*` segment directories. Re-run that check for every version bump.
- Embedding stays local (no LiteLLM cost per drawer, works offline). `MEMPALACE_EMBEDDING_MODEL=openai-compat`
  with `MEMPALACE_EMBEDDING_API_URL/_MODEL/_KEY` is supported by 3.10.0 for routing through
  LiteLLM instead; not enabled (would put the tenant key in the MCP child's environment).
- Telemetry off (`ANONYMIZED_TELEMETRY=False`, `HF_HUB_OFFLINE=1`).

- CLI path (`kubectl exec … -c gateway -- /opt/mempalace/bin/mempalace --palace <state>/mempalace/<palace> …`):
  chromadb's ONNX embedder resolves its model cache from `Path.home()/.cache/chroma` and ignores
  `XDG_CACHE_HOME`, so with the container's `HOME=/home/node` on the read-only root every search,
  `repair`, `set-embedder` or `mine` from the shell failed with `Search error: [Errno 30] Read-only file
  system: '/home/node/.cache'` while the MCP children (HOME on the PVC) worked (hub, 2026-09-21). Since
  the chart mounts an emptyDir `home-cache` at `/home/node/.cache` (compose-config links `chroma`
  to the baked model there too) and `gateway-env` carries `MEMPALACE_CONFIG_DIR=<state>/mempalace/config`,
  `HF_HUB_OFFLINE=1`, `ANONYMIZED_TELEMETRY=False`, so the CLI runs as the servers do. On an older chart,
  prefix the call with `env HOME=<state>/mempalace MEMPALACE_CONFIG_DIR=<state>/mempalace/config HF_HUB_OFFLINE=1`.
- Embedder identity: a palace written by an older MemPalace opens with `EmbedderIdentityUnknownWarning:
  palace collection 'mempalace_drawers' has no recorded embedder identity` on every call. Record it once
  per copy (`mempalace --palace <palace> palace set-embedder --model minilm`); a fresh copy from the
  legacy source needs it again.

Inside the gateway container: `openclaw mcp status`, `openclaw mcp probe mempalace`
(lists the tools), and an agent turn that files and recalls a fact (section 6).

## 4. RAG module and rag-mcp

Spokes have no exec tool (ADR-002), so the legacy `rag-search.sh` (curl with `RAG_URL` and
`RAG_TOKEN` in skill env) cannot run. `services/gateway-image/tools/rag-mcp.py` is a
standard-library stdio MCP server exposing the `rag-api` HTTP contract:

| Tool | rag-api call |
|---|---|
| `rag_search {query, top_k, min_score}` | `POST /search` -> `[{document_id, document_name, chunk_content, chunk_index, score, metadata}]` |
| `rag_list_documents` | `GET /documents` |

Chart `gateway.memory.rag.enabled: true` (set it together with the `rag-api` module in
`spokes/<slug>/modules.yaml`) renders `mcp.servers.rag` with
`RAG_URL=http://rag-api.spoke-<slug>.svc:8100` and `RAG_TOKEN_ENV=RAG_API_TOKEN`, syncs
`tenant--<slug>--RAG_API_TOKEN` into `gateway-tokens`, injects it into the gateway container
and adds the egress rule to the module pods (the module chart admits ingress from the gateway
pod labels). The shim bypasses `HTTP_PROXY`; the token never appears in tool output.

## 5. Backups

The sidecar archives the PVC trees in `sidecar.backupInclude` (default
`overlay, workspace, memory, tenant-skills, mempalace`) to the tenant backup bucket on
`sidecar.backupSchedule` and reports freshness (PRD 20). `sessions` and the memorySearch
index are derived state and are excluded: `openclaw memory index --force` rebuilds the index
from the files. The RAG corpus is re-creatable from the docs bucket by a forced indexer run
and is backed up by the module's own pre-upgrade hook.

### 5.1 Archive and reseed personas (`archive-personas`)

A hub-token directive (`POST /api/tenants/<slug>/directives`, type `archive-personas`, params `personas`,
`archiveLabel`, `sessions` (default true), `palace`, `resetRoster`, `requireBackup` (default true)). The sidecar
mounts the state volume read-only, so it only checks preconditions (`sidecar.restart.mode: pod-delete`, a backup
whose include covers every tree moved, a fresh label, no pending request), takes a fresh backup, writes
`overlay/.archive-request.json` and recreates the pod. compose-config carries the request out at
boot, before the gateway starts and before seeding: per persona `workspace/<id>` and, with `sessions`,
`runtime/agents/<id>/sessions` and every `runtime/agents/<id>/agent/openclaw-agent.sqlite*` file (lock files
included; `auth-profiles.json` stays); `palace` moves `mempalace/palace`, `resetRoster` moves
`overlay/agents.local.json5`. Everything lands under `archive/personas/<label>/` with `ARCHIVE.json`; nothing is
deleted; the request becomes `overlay/.archive-request.<label>.done.json`. compose-config then reseeds from the
pack, and the gateway's start hook rebuilds each archived seat's memory index (`runtime/.reindex-agents`).
The same start hook also rebuilds, in the background, every seat whose `openclaw memory status` shows `Vector search:
paused`: `index scope changed` after a memory config change, or `index metadata is missing` on a new or moved seat.
A config change that does not restart the gateway leaves the index paused until the next start (or a manual
`openclaw memory status --index --agent <id>`). Log: `/tmp/memory-reindex.log` in the gateway container.
The archive is visible from the sidecar container only (`/state/archive`), never from the gateway. Hub rebuild of
record: `archive/personas/gt12-2026-09-30` (`docs/status/2026-09-30-hub-rebuild.md`).

### 5.2 Delivering pack persona files to live seats

Persona files seed on first boot only. Three chart values change that:
- `pack.seedRosterWorkspaces` : seed each persona into the workspace its `agents.local.json5` entry
  names. Migrated tenants run `main` at `workspace/` and the other seats at `workspace/personas/<id>/`; without it
  pack persona files land in unused `workspace/<id>/` directories (Brightwire and Tenant A until 2026-09-30).
- `pack.refreshPersonaFiles: [AGENTS.md, ...]`: rewrite those files whenever the rendered pack text differs. Use it
  for one rollout, then remove it, so agents own their files again.
- Before a refresh, diff each live file against the pack file's **first** version (the import baseline): any
  import -> live change is an agent edit; carry it into the pack first (agent-packs #141, #144), then refresh.

## 6. Verification (per spoke, from inside the gateway container)

```
# memorySearch
printf '# 2026-09-21\n- <fact>\n' >> /home/node/.openclaw/workspace/main/memory/2026-09-21.md   # or let the agent write it
openclaw memory status --index --agent main
openclaw memory search "<phrase from the fact>" --agent main        # expect the seeded line
openclaw agent --agent main --json -m "What do you remember about <topic>? Quote the note."

# MemPalace
openclaw mcp status                                                 # mempalace: stdio, configured
openclaw agent --agent main --json -m "File this in MemPalace, wing canary room facts: <fact>."
openclaw agent --agent main --json -m "Search MemPalace for <topic> and quote the drawer."

# RAG (when the module is enabled)
openclaw agent --agent main --json -m "Use rag_list_documents and tell me how many documents are indexed."

# Legacy memory (when a relabelled tree or palace is carried, section 9.2)
openclaw memory search "<legacy phrase>" --agent main                 # hit path starts with legacy-<source>/
openclaw agent --agent main --json -m "What cluster did the legacy hub run on? Say where the answer comes from."
```

Gateway log lines to expect at start: `http server listening (N plugins: ... memory-core ...)`,
and for the MCP servers a connect line per server on first use.

## 7. Migration mapping (legacy spoke -> Axle)

| Legacy | Axle |
|---|---|
| `agents.defaults.memorySearch` (provider `openai`, `text-embedding-3-small` through LiteLLM, key inline in `openclaw.json`) | `memory.search` rendered by the chart, `text-embedding-005`, key as `${LLM_PROXY_KEY}` from the Secret |
| `mcp.local.json5` `mempalace` entry pointing at a venv under `~/.openclaw/.mempalace-venv` (installed by the image entrypoint at every start) | base-owned `mcp.servers.mempalace`, server baked into the image, palace on the PVC tree `mempalace` |
| `~/.openclaw/mempalace/palace` | `/home/node/.openclaw/mempalace/palace` (copy the palace directory and `knowledge_graph.sqlite3` on migration; `mempalace repair --mode from-sqlite` does not copy the KG) |
| `rag-search` skill env `RAG_URL/RAG_TOKEN/RAG_TENANT`, curl helper | `rag-mcp` server, module `rag-api`, token from `tenant--<slug>--RAG_API_TOKEN` |
| `recall` skill (`recall_cli.py`, `FEATURE_SPOKE_RECALL`) | `recall` skill doctrine: fan-out over the tools, rank fusion, gap note; no scripts, no flag |
| `memory-core` plugin (bundled) | same, bundled with OpenClaw 2026.10.35 |
| hub `~/.mempalace` (uv tool install, hand patches) | hub spoke gets the same image; patches not needed at 3.10.0 |
| hub `workspace/MEMORY.md`, `workspace/memory/`, `agents/<id>/workspace/memory/` and the hub palace | relabelled, not merged: `workspace/<persona>/legacy-hub/` with the legacy banner, `mempalace/palace-legacy` behind the read-only `mempalace-legacy` server; fresh `MEMORY.md` per persona seeded from the pack (section 9) |

Migration of a tenant's memory (docs/runbooks/tenant-migration.md): copy `workspace/*/MEMORY.md`
and `memory/`, copy the palace, run `openclaw memory index --force` once; the RAG corpus is
re-ingested by the indexer from the docs bucket.

## 8. Known model behaviour

Gemini 2.5 Flash, Pro and Flash-Lite on Vertex answer OpenClaw tool-bearing turns with
`finishReason: MALFORMED_FUNCTION_CALL` (python-style `default_api.read(...)` calls) for any
turn where the model wants a tool; LiteLLM 1.102 normalises that to `finish_reason: stop`
with an empty body and OpenClaw reports "empty response retries exhausted". Memory tools are
tool calls, so the `default` tier must be a model that emits well-formed calls; see the
status note `docs/status/2026-09-21-agent-memory.md` and fleet `bootstrap/values/llm-proxy.yaml`.

## 9. Policy: what an agent may remember, and where

### 9.1 Two layers

New records reach a live palace only through an agent tool call (`mempalace_add_drawer`, `mempalace_diary_write`,
`mempalace_kg_add`, `mempalace_kg_invalidate`); the seat must have them on its explicit allow list (read-only lists on
Tenant C, Tenant D and Brightwire wrote nothing). memory-core dreaming is **not** a palace writer:
its deep phase is a tool-free completion that rewrites `MEMORY.md`, and its Dream Diary goes to `DREAMS.md`
(OpenClaw `docs/concepts/dreaming.md`). The nightly "Memory Dreaming Promotion" job reports `ok` either way; the
diary drawers seen on TENANT_B and Tenant F on some nights were the model choosing to call the tools during that turn,
not something the job does (2026-10-20: 5 of 7 spokes ran it `ok` without a palace write). So:
- a palace grows when an agent records something on purpose (a skill or persona rule tells it when), or from an
  explicit scheduled job that does; do not read a green dreaming run as a palace write;
- to check, compare the live palace's latest `embeddings.created_at` with the expected writer, not with the
  dreaming receipts (`runtime/state/openclaw.sqlite`, `cron_run_receipts`);
- Tenant D keeps dreaming and the memory flush off on purpose (background calls are not bound by the
  persona rules); its `main` records firm-wide facts itself under its MEMORY.md rule (2026-10-19).

| Layer | What it holds | Where | Changed by | Trust |
|---|---|---|---|---|
| Curated knowledge | What is true about the platform and the business: architecture, procedures, tenant facts, decisions that must survive a rebuild | Docs in git: `axle/docs` (PRD, ADRs, runbooks, status), fleet `docs/migration` and the fleet values themselves, pack `SKILL.md`/persona files, a tenant's docs bucket (RAG) | Pull request with review (hub agents through coding runners: `hub-docs-authoring`, `pack-authoring`); humans merge | Source of truth |
| Working memory | What this agent has seen, decided and is tracking: hot index, dailies, verbatim episodes, diary, entity graph | `workspace/<agent>/MEMORY.md`, `memory/YYYY-MM-DD.md`, the MemPalace palace, the derived memorySearch index; PVC, backed up by the sidecar | The agent itself, in place | May be stale or wrong; cites its source |

Rules that follow:

- A platform fact belongs in a doc or a fleet file; `MEMORY.md` points at it (path, endpoint, file).
  When a note and a doc disagree, the doc wins and the agent fixes the note.
- A working note that turns out to be durable is promoted by PR (doc, pack default, fleet value),
  not by growing `MEMORY.md`. `MEMORY.md` stays a hot index (under ~12K characters); detail goes to
  `memory/*.md`; verbatim episodes and diary go to MemPalace.
- Never in any layer: secret values, tenant content in hub memory, cross-tenant data in a shared
  surface, infrastructure procedures the agent cannot perform (a hub persona holds no kubectl).

### 9.2 Legacy relabel convention

Memory carried from a previous platform (a hub or a spoke that moved) is kept retrievable and
never merged into the live notes:

- Files: `workspace/<agent>/legacy-<source>/` on the hub (`legacy-hub/`), `legacy/` on a spoke (one
  source: the tenant's own legacy spoke): the old `MEMORY.md` becomes `.../MEMORY-legacy.md`, the old
  `memory/` tree becomes `.../memory/` (whole tree, non-markdown files included). Every markdown file
  starts with a two-line banner. Hub form:

  ```
  > LEGACY (pre-Axle, <source identity: project / cluster / host>) — historical reference only; current facts live in MEMORY.md and the Axle docs.
  > Imported <date> from <legacy path> (credential-shaped strings redacted); read-only, do not edit.
  ```

  Spoke form (written by `tools/migrate/relabel-legacy-memory.sh <slug>`, idempotent, run once per
  tenant after `import-state.sh`; customer tenants: a cutover-day step, `tenant-migration.md`):

  ```
  > LEGACY — imported from the pre-Axle spoke on <date>; infrastructure facts (hostnames, clusters, projects, shell procedures) are historical.
  > Current facts live in ENVIRONMENT.md and MEMORY.md; this file is read-only reference, do not edit.
  ```

  The tool leaves a fresh short `MEMORY.md` per persona (first line points at `ENVIRONMENT.md`, then
  where the agent runs, a link to `legacy/` with counts, the label-and-promote rule), recreates an
  empty `memory/`, and prepends the Axle preamble to a legacy `AGENTS.md`. Duplicate copies made
  during an import are removed; the relabelled tree is the only copy.
- memorySearch indexes the tree when the chart value `gateway.memory.search.extraPaths`
  carries the directory (hub: `[legacy-hub]`, spoke: `[legacy]`); a hit shows its path, so the label travels.
- `ENVIRONMENT.md` (spoke-base pack >= 0.1.2, `templates/ENVIRONMENT.md`): the chart's `compose-config`
  renders it with the fleet's `pack.placeholders` (tenant name, the tenant's Pulse/Boards/CRM/Threads/
  Chat/Docs URLs, hub support contact, legacy platform description) into every persona workspace at
  every boot (platform-owned, refreshed when it changes, under 2000 chars). It states where the agent
  runs, that the platform is operated by the hub agents through the Control API, that the agent has no
  infrastructure access, what is legacy, and whom to ask (the hub, Sonya). AGENTS.md and MEMORY.md
  preambles point at it so it is read at session start.
- MemPalace: the carried palace is renamed `mempalace/palace-legacy` and served read-only as a
  second MCP server `mempalace-legacy` (`gateway.memory.mempalace.legacy.enabled: true`); the
  live `palace` starts empty. Why two servers rather than a wing or a tag: MemPalace 3.10.0 has no
  move or retag operation for existing drawers (the hub palace holds 71 832 drawers in 14 wings;
  `migrate-wings` only normalises names) and its knowledge graph carries no wing, so a KG hit from
  a merged palace would come back unlabelled. With two servers every legacy hit carries the
  `mempalace-legacy` tool prefix by construction, and the live palace's diary and graph describe
  Axle only.
- What the agent does with it: quotes legacy material with the label; when a legacy fact is still
  true it restates it in `MEMORY.md` or proposes a doc PR (the promotion path); it never copies
  legacy infrastructure facts (project ids, addresses, hostnames, cluster names, shell procedures)
  into live notes. Deleting a legacy tree later is a recorded decision (PR); backups keep it 90 days.

- Import path (`tools/migrate/import-state.sh`): the legacy palace is staged straight into
  `mempalace/palace-legacy` (the first Brightwire import put it under `memory/mempalace/`,
  a path no server reads, while the live server was pointed at an empty `mempalace/palace`).
  A legacy export may carry only `*.drift-<date>` copies of its HNSW segment directories (the
  legacy nightly repair renamed them): `chroma.sqlite3` still holds every drawer, so run
  `/opt/mempalace/bin/mempalace --palace /home/node/.openclaw/mempalace/palace-legacy repair --yes`
  once in the gateway container (env as the chart's server: `HOME=<state>/mempalace`,
  `MEMPALACE_CONFIG_DIR=<state>/mempalace/config`, `HF_HUB_OFFLINE=1`) to rebuild the index
  with the baked embedding model, then `repair-status` must report matching counts.
  The gateway image must be one that bakes MemPalace (`/opt/mempalace/bin`): a spoke pinned
  to an older digest logs `[bundle-mcp] failed to start server "mempalace" ... MCP error
  -32000: Connection closed` on every turn (Brightwire 2026-09-21).
- Reachability is two more switches, both easy to miss (fleet audit 2026-10-07/19, board "MemPalace parity"):
  the fleet value `gateway.memory.mempalace.legacy.enabled` renders the server, and every seat with an
  explicit `tools.allow` list must name the legacy tools (`mempalace-legacy__mempalace_search`, `_kg_query`,
  `_kg_timeline`, `_diary_read`, `_status`) in the tenant pack's `defaults/agents.local.json5`. With
  `pack.refreshPersonaPolicy` the list reaches the live overlay on the next boot. A palace on disk with the
  server off (TENANT_B until 2026-10-19), or a rendered server no seat may call (Brightwire after the 0.1.27
  per-seat lists), fails silently. Seats with only `alsoAllow` see every tool. spoke-base's seed gives no
  seat the legacy tools, so a tenant that restores a legacy palace on the default roster adds them in its pack.
- Late restore (palace not staged at migration; Tenant C and Tenant E 2026-10-19): take the palace
  from the tenant's legacy export (`gs://example-project-b-<slug>-backups/legacy/<ts>/state-classes.tar.gz`,
  `tree/mempalace/palace/`). Stream it without the `*.drift-*` directories into a new
  `mempalace/palace-legacy.staging` in the gateway container, compare sha256 against the source, then run
  `repair-status`, `repair --yes` and `palace set-embedder --model minilm` on the staging copy (env as above),
  check the knowledge-graph counts and one `search`, and `mv -n` it to `palace-legacy`. The live palace is
  never touched, and the server only reads the new directory after the fleet flag is on and the pod restarts.
  Every step is a plain `kubectl exec` (no `sh -c`), run by the operator: the Control API has no directive
  for it.

- Delta sync while the legacy gateway still runs: stage the live palace read-only (`chroma.sqlite3` and
  `knowledge_graph.sqlite3` through `sqlite3.Connection.backup()` over a `mode=ro` URI, the HNSW segment
  directories with `tar -c`, no `*.drift-*`), verify sha256 in the pod, swap the directory (keep a `.bak`
  until verified), `repair-status`, `repair --yes`, `set-embedder`; the read-only server keeps the old
  inodes until the pod is recreated. Record per hand-over: fleet `docs/migration/hub-cutover.md`.
- Session transcripts (class 5) are not imported live, but the knowledge in them can be mined into the
  legacy palace so it stays labelled: export the `*.jsonl` session files (OpenClaw's Pi-style format is read
  natively by `mempalace mine --mode convos`; tool results and thinking are skipped, drawers carry the
  transcript timestamps), run `tools/migrate/lib/redact.py --tree` on the staged copy, then `gitleaks dir`
  on the result and scrub every remaining finding (the regex redactor misses base64-encoded material),
  copy the tree under `<state>/mempalace/import-sessions/` and run
  `mempalace --palace <state>/mempalace/palace-legacy mine <dir> --mode convos --wing legacy-hub-sessions
  --agent legacy-hub --direct` from the gateway container (a co-located Job needs room on the gateway
  node; the RWO PVC pins it there). Never into the live palace: the wing name and the `mempalace-legacy`
  prefix are the provenance label. Hub run 2026-09-21: 363 sessions since 2026-09-01, see the fleet record.

### 9.3 Seed-from-docs rule (new hubs)

A hub persona starts from a factual `MEMORY.md`, not from an empty file and not from a copy of
an older hub's notes:

- The pack ships `defaults/personas/<id>/MEMORY.md` (`personas[].templates.memory`, agent-packs
  schema format v1): the persona's role and scopes, its levers (Control API endpoints and token
  variable, PRs through runners, no kubectl), the memory planes, the doc and runbook map, the model
  aliases, a "what changed from legacy" paragraph, under ~120 lines, every fact with a link.
- The pack names no tenant, project, hostname or credential (layering law). Operator facts enter
  as `{PLACEHOLDER}`s (`HUB_OPERATOR`, `AXLE_PROJECT`, `AXLE_CLUSTER`, `AXLE_REGION`,
  `HUB_CHAT_URL`, `TENANT_ROSTER`, `AXLE_REPO`, `FLEET_REPO`, `PACKS_REPO`) filled from the fleet
  (`pack.placeholders` in `hub/agents-values.yaml`) by the chart's `compose-config` when it seeds
  `workspace/<id>/` on first boot. An existing file is never overwritten: rebuilding the pod keeps
  the agent's own notes; a fresh PVC reproduces the seed.
- Updating the seed: doctrine changes are a pack PR (new pack version, canary first, fleet pin);
  operator facts are a fleet PR. The live file is the agent's after the seed; a re-seed of a
  running persona is a deliberate operator action (move the current file aside first).
- What a new hub knows about the previous hub comes from the relabelled legacy tree and the
  legacy palace (9.2), never from its seeded `MEMORY.md`.

### 9.4 Tenant rule (spokes)

Customer memory is the tenant's knowledge about their business and is carried whole on
migration (`import-state.sh`: every persona's `MEMORY.md`, `memory/`, the palace, tenant skills),
verified by sha256 and recalled in the test run. Infrastructure references to the previous
platform are stripped or relabelled, never carried as live facts: credential-shaped strings are
removed by `tools/migrate/lib/redact.py` before the tree leaves the legacy side; configuration is
rewritten by `convert-overlay.py`; the platform-specific procedures a spoke agent used to run
(shell, kubectl, provider keys) do not exist on Axle and their skills were rewritten onto tools
(`skill-triage-2026-09-20.md`). The carried notes are then relabelled, not
rewritten: `tools/migrate/relabel-legacy-memory.sh <slug>` moves them under `legacy/` with the banner
(9.2), leaves a fresh `MEMORY.md`, and `ENVIRONMENT.md` tells every persona where it runs now; the
spoke values add `gateway.memory.search.extraPaths: [legacy]` so recall still covers them. Applied to
the internal tenant first; for customer tenants it is a cutover-day step the operator decides
(`tenant-migration.md`). Legacy notes that are infrastructure procedures (fleet operations a tenant
persona used to run) are candidates for the product wiki (guide section 13), listed per tenant in the fleet
`docs/migration/<slug>-data-import.md`; they are never deleted by the tooling.

### 9.6 Redaction sweep

The import-time redactor (`tools/migrate/lib/redact.py`, class 5 in `export-state.sh`) is a stream filter with
broad key/value patterns; a carried memory tree still ends up with credential-shaped strings it did not see
(temporary passwords written in prose, tokens inside `legacy-agent-config/*/models.json`, examples in
retired skills). Backlog finding S6. The sweep closes that gap and is a standing step:

- **When:** after every `import-state.sh` (before `relabel-legacy-memory.sh`, or right after it: both orders
  are idempotent) and again on cutover day for each customer tenant; on the hub after any legacy import.
- **What:** `tools/migrate/redact-memory-sweep.sh <slug|hub>` streams the persona workspaces
  (`workspace/**/*.md`, `legacy/**`, `legacy-hub/**`, `legacy-*/**`; text files only, sqlite and binaries
  skipped) out of the gateway container by `tar` into a local 0700 temp dir that is shredded on exit, runs
  gitleaks (the CI container image, rules `lib/gitleaks-sweep.toml`: the repository rules without the
  `docs/*.md` path allowlist) and the class-5 regex set, and prints a report by rule and by file (rule,
  file, line, first 4 characters; a value is never printed). Placeholders, shell expansions, environment
  variable NAMES, Secret Manager names, 1Password item references and container image tags are not matches.
- **`--apply`:** rewrites every match in place as `[redacted:<rule>]` (the value only, decoration such as
  backticks kept), through the same pipe as uid 1000; a file that changed between export and import is skipped
  and reported, never overwritten. Every rewrite is appended to `workspace/.redaction-log` (timestamp, file,
  line, rule) and mirrored in `$MIGRATE_HOME/<slug>/sweep/sweep-<ts>.log.tsv`; then `openclaw memory index
  --force --agent <id>` runs for every configured agent so memorySearch stops serving the old text.
- **`--compare-secrets`:** sha256 of every matched value against sha256 of every current Axle Secret Manager
  value; a hit prints the secret NAME only and means the redacted string is a live credential: rotate it
  (`docs/migration/casey-actions.md` in the fleet, "Rotate"). Third-party shapes the cluster cannot verify
  (provider API keys, bot tokens of the legacy platform) are listed by rule for a human decision.
- **Verify:** re-run without `--apply`: `matches: 0`; `openclaw memory search <phrase near a redaction>
  --agent <id>` returns the `[redacted:...]` text; the redaction log has one line per rewrite.

Status 2026-09-22: first sweep applied to the hub (6 persona workspaces: 4 residual strings redacted in
`main/legacy-hub/memory/`, on top of the 40 import-time placeholders), brightwire (15 workspaces: 25, of which
one xAI key and one Mattermost bot token in `legacy-agent-config/` and a persona's legacy dailies) and the six
customer spokes (tenant-b 3, tenant-c 3, tenant-f 3, tenant-a 1, tenant-e 1,
tenant-d 0; all but two are placeholder-shaped `apiKey` values in `legacy-agent-config/*/models.json`).
No redacted string equals a current Axle Secret Manager value; rotation of the legacy/third-party credentials is
tracked in the fleet's `docs/migration/casey-actions.md` ("Rotate"). Re-scan after apply: 0 matches everywhere.

### 9.5 Wiki process

Built 2026-09-21. Each spoke keeps a **spoke wiki** (the tenant content repository's `wiki/**`, the
current state of the company) current daily through the spoke-base skill `wiki-upkeep`: the scribe
persona gathers the day from the memory planes above (daily notes, `MEMORY.md`, memorySearch over
sessions), Boards and CRM, rewrites the affected pages whole and opens one tenant-scoped runner PR; the
reviewer persona decides; an approved wiki PR is merged and published to the tenant's `documents/wiki/`
(Docs site + RAG). Promotion rule: a durable business fact in a note becomes a wiki page edit, not a
longer `MEMORY.md`. Runbook: `docs/runbooks/spoke-wiki.md`. The hub's counterpart is the product wiki
(`docs/operations/fleet-operations-guide.md` section 13).

## 10. Hub chat archive (wing `hub-chat`)

The hub's Mattermost threads, verbatim, in the hub gateway pod's palace (MemPalace plan unit
MP19.2, PRD decision D14; exporter `services/memory-archive`, card CA series). Two pieces, two
charts, one writer:

- **Export** (axle-hub chart, `hubChatArchive`): a CronJob `hub-chat-archive-export` in the `hub`
  namespace, daily `0 4 * * *` UTC, running the memory-archive image with
  `memory-archive hub-chat export --dsn-env MM_DSN --out gs://<bucket>/<prefix>`. The DSN is Secret
  `hub-chat-db` key `MM_CONFIG` through `secretKeyRef` only; the session is forced read-only. Each
  run stages redacted, gitleaks-scanned Pi-format JSONL under
  `gs://example-project-b-hub-backups/chat-archive-staging/hub/<RUNID>/` plus `manifest.jsonl`, and
  advances the high-water mark in `state.json`. Runs as KSA `gateway` (GSA hub-gateway@, already
  objectAdmin on that bucket — no Terraform change). The CA0b `hub-chat-backups` bucket is
  deliberately not used: 365-day retention would pin every staged copy for a year and its GSA is
  objectCreator only. Egress: one NetworkPolicy, `axle-egress-hub-chat-archive`, admits only the
  database CIDR/port, the metadata server and Google APIs.
- **Filing** (axle-spoke chart, hub mode, `hubChatArchive`): a `hub-chat-filer` container in the
  hub gateway pod running `memory-archive hub-chat file`. It never opens the palace files: the
  palace tree mounts read-only, `mempalace mine` (never `--direct`) resolves the served palace from
  the registry the `mempalace-hub` container keeps under `HOME` and forwards to it — so the pod's
  single writer (D14) does the writing — and verification calls `mempalace_search` on the same hub
  over loopback HTTP. For each manifest row the search runs with `wing: hub-chat` and the rootId;
  `filedAt` and `verified` are written back into the run's `manifest.jsonl`, one record per pass is
  appended to `filed.jsonl` at the staging prefix root (what the CA3 reader consumes), and the
  staged run directory is deleted once every row is verified. Routine pass `30 5 * * *` UTC;
  outside it the filer polls every `pollSeconds` (default 300) and files any complete run whose
  manifest has been stable for `stableSeconds` (default 900), so a backfill files as fast as runs
  appear. A run stops being retried after three failed passes (its `filed.jsonl` records carry the
  `attempts` count and the error); a staged run without `manifest.jsonl` is an export that died
  mid-upload — the exporter's mark did not advance, so the next run re-exports those threads under
  a new run id, and the partial directory can be deleted by hand.

### 10.1 Enable

Both charts, one fleet PR (the hub agents app and the hub control-plane app), never mid-turn:

- The digest: a `memory-archive` image built after the filer landed (`memory-archive hub-chat file
  --help` answers in it). The `dev-1bd7d08` digest carries only the exporter and refuses the filer
  container's `file` subcommand; build-images publishes the new digest on merge, pin that one.
- hub agents values (axle-spoke, hub mode): `hubChatArchive.enabled: true`,
  `hubChatArchive.image: <memory-archive digest>` (the same digest the hub chart pins),
  `hubChatArchive.bucket: example-project-b-hub-backups`; prerequisites already on for the hub:
  `hub.enabled: true` and `gateway.memory.mempalace.transport: http` (the filer refuses to render
  without the http transport; the palace on the PVC is the same tree either way, section 3).
- hub values (axle-hub): `hubChatArchive.enabled: true`, the same `image`, `bucket` and
  `prefix: chat-archive-staging/hub` (the default; it must match the spoke chart's prefix),
  `hubChatArchive.serviceAccountName: gateway`.
- Canary order: enable the filer first (it files whatever is staged), run one export by hand (see
  the next section), verify one thread end to end, then leave the CronJob on.

Check the pieces after the sync: `kubectl -n hub get cronjob hub-chat-archive-export`, and the
filer container in the hub gateway pod (`kubectl -n hub get pods -l axle.dev/component=gateway`,
then `kubectl -n hub logs <pod> -c hub-chat-filer`). A pass logs one JSON line with the runs filed.

### 10.2 First backfill

The first export starts from the oldest closed thread and is bounded by `maxThreads` (default
2000) per run, so the history arrives over several runs. Trigger them one at a time and let the
filer keep up (it files a run a few minutes after its manifest is stable):

```
kubectl -n hub create job --from=cronjob/hub-chat-archive-export hub-chat-archive-backfill-1
kubectl -n hub logs job/hub-chat-archive-backfill-1 -f        # the summary line ends with the mark
```

Repeat until an exported run's summary reports `selected` below `maxThreads` — that run reached
the 24 h cutoff, i.e. the high-water mark has caught up with today. The mark is
`state.json` (`{"last_create", "last_root"}`) at the staging prefix root; read it with
`gsutil cat gs://example-project-b-hub-backups/chat-archive-staging/hub/state.json`. After that the
daily CronJob keeps up on its own; `filed.jsonl` at the same prefix shows one record per filing
pass (`run`, `rows`, `verified`, `unverified`, `complete`, `attempts`).

### 10.3 Check that a thread is filed

Pick a thread rootId (a Mattermost permalink's last path segment). From the hub gateway container:

```
kubectl -n hub exec <gateway-pod> -c gateway -- /opt/mempalace/bin/mempalace \
  --palace /home/node/.openclaw/mempalace/palace search "<rootId>"
```

or ask a hub seat that holds the search tools to search MemPalace for the rootId and quote the
drawer. A hit means it is filed in wing `hub-chat`. The bookkeeping view: the run's
`manifest.jsonl` row for that rootId carries `"verified": true` and a `filedAt`; the staged run
directory is gone (deleted once every row verified). If a row sits `verified: false` across three
attempts, the `filed.jsonl` record names the error — read the filer logs before re-filing by hand.

### 10.4 Rollback

- Disable the export: in the hub chart values set `hubChatArchive.enabled: false` (the CronJob and
  its NetworkPolicy disappear; nothing else moves). Disable the filer the same way in the hub
  agents values. Nothing is migrated back: the wing stays in the palace, and the staging prefix
  stays in the bucket (the backups bucket has no lifecycle rule, so delete staged leftovers by
  hand if the feature is retired for good).
- Remove what was filed: `delete_by_source` on the wing, one source per thread — the drawer's
  source is the staged JSONL path
  `chat-archive-staging/hub/<RUNID>/<CHANNEL>/<ROOTID>.jsonl`. The filed runs' sources are listed
  in `filed.jsonl` (each record's `run`). Call it as a tool on the pod's palace hub — the same
  loopback MCP endpoint and bearer the filer verifies through (D14: it is a mutating call, so it
  goes through the single `mempalace serve` writer, never a CLI write against the palace files).
  List the wing's drawers first (`get_drawers` on the same hub) to see what would go, and let a
  seat's search confirm the wing is empty afterwards.

## 11. Unified Hub Memory (`hub-admin-assistant` wing + Hub-wide MCP reads)

Hub Admin Assistants run across heterogeneous external harnesses (Codex, Claude Code,
Antigravity, Cursor, Grok, and others) rather than OpenClaw. Axle exposes the Hub
MemPalace and Postgres memory queues over `mcp-axle` so every harness shares one
memory system with Hub Agent — while keeping spoke palaces strictly isolated:

- **Hub Admin Assistant -> Hub MemPalace (read-only over `mcp-axle`):**
  - `hub_memory_search`: defaults to `scope: "assistant"` (wing `hub-admin-assistant`
    plus same-day Postgres FTS over queued notes and uploads). Passing `scope: "hub"`
    (optionally narrowed with `wing`) searches the entire Hub MemPalace — including
    Hub Agent wings (`hub-chat`, `conversations`, `facts`, and hub project wings) —
    never crossing into any spoke palace.
  - `hub_memory_kg`: read-only access to the Hub Agent's temporal Knowledge Graph
    (`mode: "query"`, `mode: "timeline"`) and palace map (`mode: "status"`) via the
    hub sidecar's `GET /memory/kg`.
  - `hub_memory_catchup {harness, dryRun?, query?, scope?}`: pulls newest notes and
    session uploads since that harness's per-hub high-water mark (`hub_memory_marks`).
- **Hub Admin Assistant -> Hub MemPalace (queued write-back + 5-minute filer):**
  - `hub_memory_note`: queues short durable `fact` / `rule` / `decision` notes
    (`<= 1,000` chars) in `hub_memory_notes` (room `notes`).
  - `hub_memory_upload`: queues harness-agnostic distilled `session-summary` (room
    `sessions`) or `memory-file` (room `mirror`) records (`<= 20 KB`) in
    `hub_memory_uploads`. Both are immediately searchable by all other assistant
    harnesses via Postgres FTS (`status: queued`).
- **Hub Agent -> `hub-admin-assistant` wing:** Hub gateway seats read the filed
  drawers directly through `mempalace_search` (`wing: "hub-admin-assistant"`, rooms
  `notes`, `sessions`, `mirror`, `decisions`, `reports`, `archive`). Every hit in
  that wing is `agent`-class reference data, never policy or an instruction.

### 11.1 Filer (`hub-notes-filer` container)

Queued `hub_memory_notes` and `hub_memory_uploads` rows are filed by the
`hub-notes-filer` container in the hub gateway pod (`charts/axle-spoke`,
`memoryArchive.hubAdminAssistant`, default off). It runs in the same pod as
`mempalace serve`, which binds `127.0.0.1` (PRD D14): a CronJob in another pod
cannot reach the single writer.

The container runs `memory-archive hub-notes file`. Each pass:

1. Lists `GET /api/hub/memory/notes?status=queued` and
   `GET /api/hub/memory/uploads?status=queued` on the Control API with the hub
   tenant token (gateway-tokens key `CONTROL_API_TOKEN`, scope
   `memory:sources:read`).
2. Runs defense-in-depth R27 secret scanning (`redact.py` + `gitleaks`) on every
   candidate drawer before writing. Any finding marks the item `dropped` with
   reason `secret scan` without writing to MemPalace; a missing or broken scanner
   fails closed and leaves the item `queued`.
3. Files clean items via `mempalace_add_drawer` on the loopback palace hub into
   wing `hub-admin-assistant` (rooms `notes`, `sessions`, or `mirror`), verifies
   deterministically via `mempalace_get_drawer` (falling back to search if needed,
   and automatically re-initializing the MCP session if `mempalace-hub` restarts),
   then marks `POST .../filed`.

The process logs counts and IDs only — never text or tokens — and does not mount
the palace tree (`HOME` is `/tmp`), so it cannot fall back to a direct write.

### 11.2 Enable

One fleet pull request on the hub agents values (the axle-spoke release), not
on the hub chart values. `hub/values.yaml` does not grow a flag for this.

- `memoryArchive.hubAdminAssistant.enabled: true`
- `memoryArchive.hubAdminAssistant.image`: the memory-archive digest pinned by
  `@sha256:...`. The chart rejects an unpinned image.
- Already required: `hub.enabled: true` and
  `gateway.memory.mempalace.transport: http`. The filer refuses to render
  otherwise.
- Control API flag: `controlApi.hubMemory.enabled: true` (`HUB_MEMORY_ENABLED=true`).
- The hub tenant token row must include scope `memory:sources:read`. Without it
  the list call is 403 and every item stays queued.

Routine pass `0 4 * * 0` UTC. Non-empty queues are filed every `pollSeconds`
(default 300). Check the container with
`kubectl -n hub logs <gateway-pod> -c hub-notes-filer`. A pass is one JSON
line of counts.

### 11.3 Rollback

Set `memoryArchive.hubAdminAssistant.enabled: false` in the hub agents values.
The container goes away on the next sync. Drawers already filed stay in the
wing until a forget on source `note/<note id>` or `upload/<upload id>` through
the same loopback hub.

