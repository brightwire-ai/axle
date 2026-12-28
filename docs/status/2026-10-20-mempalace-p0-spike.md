# MemPalace memory layer: P0 spike note (2026-10-20)

Spike for [the MemPalace memory PRD](../prd/mempalace-memory-prd.md) section 7, run by the hub-admin seat on
2026-10-20 after Casey's "proceed with the recommended enhancements and start the spike". Method: MemPalace 3.10.0
and 3.11.0 installed side by side in a scratch venv on the operator seat; the pinned OpenClaw 2026.9.5 build read by
string; the rendered Tenant D `openclaw.json` read from its ConfigMap. No live palace was opened and no
transcript was read (the auto-mode classifier refuses pod exec and transcript reads; see "left open").

## Results

| Item | Result | PRD effect |
|---|---|---|
| **Pin 3.10.0 vs 3.11.0 (D13)** | 3.11.0 installs cleanly; it opens a palace written by 3.10.0 without refusal because 3.10.0 already records the embedder identity (`palace set-embedder --model minilm` reports "identity unchanged"). The lock only bites on a palace with no recorded identity or a different embedder, so the legacy palaces restored on 2026-10-19 (identity recorded then) and the live palaces are safe. 3.11.0 exposes 47 MCP tools, including `kg_supersede`, `check_duplicate`, `get_drawer`, `get_drawers`, `delete_drawers`, `delete_by_source`; the CLI gains `audit` (read-only organisation score; 50/100 on the test palace, "no knowledge graph file found" when the KG is empty). | D13 decided: pin 3.11.0. The one-time `convos` re-embed applies only to palaces that already hold conversation files (the hub legacy palace); schedule it with the P4 legacy backfill |
| **Export format vs `mine --mode convos`** | The `export-trajectory` bundle is `manifest.json`, `events.jsonl` (flattened runtime and transcript events), `session-branch.json` (`{header, leafId, entries}`: the `type: "session"` header plus the canonical transcript entries), `system-prompt.txt`, `tools.json`, optional `prompts.json`, `metadata.json`, `artifacts.json`, all passed through OpenClaw's redaction. `mine` does not read `events.jsonl`. It reads **Pi agent JSONL** (`_try_pi_jsonl`: a `type: "session"` line with `version`, then `type: "message"` lines with `message.role` and `message.content`), which is the shape of `session-branch.json`'s header and entries. Test: a synthetic Pi JSONL session of four turns plus one `toolResult` entry mined into two drawers (`conversations/architecture`), the tool result was skipped, search returned the fact with the source file, and a second mine reported "skipped (already filed): 1". | R11 step 1 resolved: the W2 converter writes `session-branch.json` as JSONL (header line, then entries) to `<seat>/<session-key>.jsonl`; no transcript parser of our own. `delete_by_source` takes that path for the forget path (R25) |
| **Writer lease (D14, R29)** | Measured with one and two stdio MCP children against one palace. A child starts read-only and promotes itself to writer on its first mutating call; it then **holds the lease until the process exits**. While it holds it: a CLI `mine --direct` fails (`palace … is held by PID …; wait for it to finish or stop the holder`), and a second child's `add_drawer` returns JSON-RPC error `-32001 "Peer MCP writer active; this server is read-only for mutating tools"` while its searches still work. OpenClaw spawns one `mempalace` child per session (the hub's OOM notes count them), so **today, on a multi-seat gateway, only the first seat that writes can write; every other seat's `kg_add` / `add_drawer` is refused** until that child exits. Upstream's answer is the long-lived HTTP hub: `mempalace serve` (or `mempalace-mcp --transport http`) is "the single long-lived writer for a shared palace", binds loopback with a bearer token, registers itself per palace, and a CLI `mine` forwards to it instead of fighting it (`cmd_mine._forward_mine_to_hub`). The opt-in daemon (`mempalace daemon start`) is a job queue for CLI and hook writes, not an MCP endpoint. | D14 decided: **one `mempalace serve` container per gateway pod** (loopback, token from the gateway-tokens Secret, `--palace` the live palace), the chart renders `mcp.servers.mempalace` as `streamable-http` with the bearer header (the rag-mcp http pattern), the legacy server stays a read-only stdio child or a second `serve --read-only`, and W2 runs `mine` in the pod, forwarded to the hub. Side effects: one Python process per palace instead of one per session (the hub's 2026-10-04 and 10-14 OOM kills were MCP children), and every seat can write |
| **`rememberAcrossConversations` (R22)** | `resolveRememberAcrossConversations`: an explicit value wins; otherwise `true` only when `session.dmScope` is unset or `main` and no binding sets a DM scope. Tenant D renders `dmScope: per-channel-peer`, so it resolves `false` there. But `resolveMemorySearchSourcePolicy` keeps `sessions` in the searched sources whenever `experimental.sessionMemory` is `true` (the chart default; EC renders `sources: [memory, sessions]`, `sessionMemory: true`). The flag's own effect is "protected transcript recall" through the Active Memory plugin, which the chart never loads; the doctor's note for that state is "enable the plugin or set the flag to false". | A6 is **not** at risk from this flag: cross-conversation transcript hits come from `sessionMemory` plus session visibility (the 2026-10-19 EC finding). R22 is corrected: render the flag explicitly from the privacy setting (`true` in `open`, `false` in `scoped`) so the doctor is quiet and the behaviour is written down, and treat the Active Memory trial (D16) as the real cross-conversation recall feature to evaluate |
| **W5b cost per 1k events (D3)** | Not measured on live data (transcript reads refused). Sizing from the hub's legacy run: 281 session files produced 7,167 drawers in 13 minutes on 3 CPUs, about 25 drawers per session; a drawer in the test palace is about 60-120 tokens of text. Brightwire's 385 sessions give roughly 10k drawers, about 1M input tokens for the KG pass plus prompt overhead, under USD 3 on `litellm/default` at USD 1 per million; fleet-wide about USD 10-20 with output and retries. | D3: the USD 75 fleet cap and USD 15 per gateway stand with room to spare; measure the real figure on the hub in P3 |
| **Hub history count (R15)** | Not done: pod exec is refused for this seat ("Production Reads"). Hub engineering runs the count (`transcript_events` per agent in each `openclaw-agent.sqlite`, counts only) as the first step of P3; the diagnostic memory block (R30) makes it routine afterwards. | R15 unchanged; owner is the P3 runner |
| **Golden set (A8)** | Format fixed: `docs/evidence/memory-golden/<slug>.yaml`, 20-50 entries of `{q, expect: {kind: drawer|fact|note, match: <substring or entity/predicate>}, source: <session key or note path>, added: <date>}`; scored by the fused `recall` procedure (hit in top 5, MRR), the same shape as the RAG golden set. Seeding needs real history, so it is a P1 task on Tenant A for the spoke's own `main` (it can read its sessions) with a hub-admin spot check, not a spike item. | A8 and D15 stand |

## Decisions taken (Casey 2026-10-20, "proceed with the recommended enhancements")

D13 pin 3.11.0; D14 HTTP hub as the single writer; D15 A8 as the P3 gate; D16 Active Memory trial on Tenant A in P1.
D1-D4, D6, D10-D12 were decided as recommended the same day (Casey: "take the recommendations on D1-D12", PRD v0.5).

## Left open

- Hub history count and the real W5b cost (P3, hub engineering).
- Golden-set seeding on Tenant A (P1).
- The Active Memory plugin's cost and behaviour on 2026.9.5 (P1 trial, D16): the chart's plugin allow list must add
  it for one spoke; its recall sub-agent runs on the seat's model unless given a cheaper one.
- Whether `mempalace serve` registers under the pod's `HOME` so `mine` finds it (the registry lives under
  `~/.mempalace/server/`); the chart already sets `HOME` to the palace tree for the MCP child, so the hub container
  gets the same `HOME`.

## Reproduce

Scratch venvs: `python3 -m venv v311 && v311/bin/pip install mempalace==3.11.0` (same for 3.10.0). Palace:
`mempalace --palace <dir> mine corpus --mode projects --direct`. Lease test: drive `mempalace-mcp --palace <dir>`
over stdio with JSON-RPC (`initialize`, `notifications/initialized`, `tools/call mempalace_add_drawer`), keep it
alive, run `mempalace --palace <dir> mine <convos> --mode convos --direct` and a second child's `add_drawer`.
Pi JSONL sample: one `{"type":"session","version":3,...}` line, then `{"type":"message","message":{"role":"user","content":"..."}}`
lines; `toolResult` entries are skipped by the parser.
