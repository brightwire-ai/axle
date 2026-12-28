# Status: agent memory parity, channel plugins, Model Ops finding (2026-09-21)

PRD 10.5, 16, 20; runbook `docs/runbooks/agent-memory.md`; triage
`docs/plan/skill-triage-2026-09-20.md` Section 9 (`recall`, `rag-search` rows). Follows
`2026-09-21-phase4-packs.md`, whose functional check handed the "200 stream, zero output
tokens" finding to Model Ops.

## What shipped

| Item | State |
|---|---|
| Gateway image | : `mempalace==3.10.0` venv with the all-MiniLM-L6-v2 ONNX model fetched at build (no runtime download, read-only root), `tools/rag-mcp.py` stdio MCP shim over the `rag-api` module, `@openclaw/mattermost` and `@openclaw/msteams` 2026.9.5 under `/axle/plugins-builtin`; smoke handshakes for both MCP servers. Cloud Build 34be8f43 from `5adbf41`, cosign-signed: `gateway@sha256:511fc0dfe5ec948ff5ab881f05af7b1b3b61e22346ed50f8874d22a0354bdd9a` |
| axle-spoke | #83, #89, #92: `gateway.memory.search` (memory.search: provider `openai`, `text-embedding-005` through `platform.llmProxy.url/v1`, `apiKey: "${LLM_PROXY_KEY}"` from the Secret, sources memory+sessions, `experimental.sessionMemory`, `fallback: none`, the bundled `openai` provider plugin allowed so the embedding provider registers), `gateway.memory.mempalace` (base-owned `mcp.servers.mempalace`, palace on the PVC tree `mempalace`, `compose-config` links the model cache to the image), `gateway.memory.rag` (`mcp.servers.rag`, `RAG_URL`, token `${RAG_API_TOKEN}` on the env map, egress rule to the module pods, Secret key sync), channel plugin entries and `channels.mattermost` (`baseUrl`, `botToken: "${MATTERMOST_BOT_TOKEN}"`, `requireMention`) only while `gateway.channels.<id>.enabled`, `tools.deny` adds `openclaw` and `gateway`, `sidecar.backupInclude` adds `mempalace`. Fleet schema extended. Published `0.0.0-dev.20260921063739` then the follow-up dev version in fleet PR after #92 |
| spoke-base 0.1.1 | agent-packs #7: `recall` (fusion procedure over `memory_search`, `mempalace_*`, `rag/rag_search`; rank fusion, grounding gate, gap note; no scripts, no flag) and `rag-search` (rag MCP tools; no curl, no token env) rewritten; fixtures; 23 skills, 58 files. Cloud Build 30c4ac1d from `51e0478`: `packs/spoke-base@sha256:15b3f24595f0cc8cf91a64eb6daaf2d3e6bedbb5d673bc170589e991f02984aa` |
| Fleet | #75 `gemini-3-flash` alias + `policies/model-allowlist.yaml` (`text-embedding-005`, `gemini-3-flash`); #78 `default` tier -> `vertex_ai/gemini-3-flash-preview` (global); #84 chart pin + canary (`images.gateway` 511fc0df, pack 0.1.1, `gateway.memory.rag.enabled`, `gateway.channels.mattermost.enabled`) |
| Canary key | LiteLLM `/key/update` (master key from Secret Manager, never printed): models `default, text-embedding-005, gemini-3-flash`. Control API is the future owner (PRD 12.1 `policies`) |

## Canary verification

| Check | Result |
|---|---|
| Roll | `gateway-56c6d8895c-n4g8m` 2/2 on `gateway@sha256:511fc0df…`, `verify-pack`: `pack signature ok`, `pack verified: 58 files`; `compose-config`: `linked /home/node/.openclaw/mempalace/.cache/chroma`, overlay files `keep` |
| Plugins | `http server listening (6 plugins: deployment-profile, litellm-end-user, mattermost, memory-core, outbound-identity-guard, policy-engine)`; `[mattermost] connected as @axle-agent` against `http://mattermost.spoke-canary.svc:8065` |
| MCP | `openclaw mcp status`: `mempalace: stdio`, `rag: stdio`; `openclaw mcp probe`: `mempalace: 45 tools`, `rag: 2 tools` |
| MemPalace store | agent turn "file this verbatim in wing canary, room facts" -> tool `mempalace__mempalace_add_drawer`, reply `The drawer ID for that entry is drawer_canary_facts_0310a1eb6d28d3f78c792301` |
| MemPalace recall | fresh session, "find our memory smoke passphrase" -> tool `mempalace__mempalace_search`, reply quotes the drawer exactly: `"The canary spoke's memory smoke passphrase is tangerine-harbor-42, set on 2026-09-21."` |
| memorySearch | seeded `workspace/main/memory/2026-09-21.md` ("the canary cafeteria is called the Heron Room and serves lunch at 12:30"); `openclaw memory status --index --agent main` -> `Provider: openai`, `Model: text-embedding-005`, `Sources: memory, sessions`, `Indexed: 23/23 files · 64 chunks`, `Dirty: no` (LiteLLM log: `aembedding(model=vertex_ai/text-embedding-005) 200 OK`); `openclaw memory search "what is the canary cafeteria called"` -> `0.803 memory/2026-09-21.md:1-5` with the seeded line first, then `0.666 sessions/main/mp-1.jsonl` (session transcripts indexed); recall turn "use memory_search to find what the canary cafeteria is called" -> `status ok`, tool `memory_search`, reply `The canary cafeteria is called the Heron Room and serves lunch at 12:30.` quoting the note line. Caveat: the gateway process itself logs `memory.search.provider="openai" … no loaded plugin registered a memory embedding provider` and serves in-turn recall by FTS until #92 (allows the bundled `openai` plugin) is rolled |
| RAG | `rag_list_documents` -> `bearer token missing: RAG_API_TOKEN is empty`: stdio MCP children do not inherit the gateway env; fixed in #92 (token on the MCP env map as `${RAG_API_TOKEN}`), not yet rolled |
| Mattermost | plugin loaded and `connected as @axle-agent`; bot on team `canary` / `town-square`. Inbound (human mention -> threaded reply) not verified: the tenant Mattermost is SSO-only (password sign-in and personal access tokens off by module policy; `mmctl --local` cannot post or mint tokens), so it needs a human with an SSO login. Outbound via the agent's `message` tool -> `Message blocked`: the persona has no channel account binding in the overlay (`bindings.local.json5` is `[]`, outbound-identity-guard strict), which is tenant onboarding (Control API persona/channel request), not the channel plugin. The base also lacks the legacy `groupPolicy: open` / `dmPolicy: open` / `allowFrom` keys; add them as chart values before the human test |

### Addendum 13:06Z (chart `0.0.0-dev.20260921125919`, gateway `sha256:d08683ff…` from axle b6a3b04)

| Check | Result |
|---|---|
| Plugins | `http server listening (7 plugins: deployment-profile, litellm-end-user, mattermost, memory-core, openai, outbound-identity-guard, policy-engine)`; zero `memory embedding provider` warnings and zero `openChannelIngressQueue` exits in the log; `[mattermost] connected as @axle-agent` |
| memorySearch | `Indexed: 24/24 files · 65 chunks`, `Dirty: no`; `openclaw memory search "canary cafeteria"` -> `0.785 memory/2026-09-21.md` |
| MCP | `mempalace: stdio`, `rag: stdio`; agent turn -> tool `rag__rag_list_documents`, reply `There are 4 documents indexed. One of them is named operations/runbook.md.` (the #92 token-on-env fix works) |

CI resumed at 12:25Z; #92 and #94 merged, #108 fixed `test_channels.sh` for the `openai` allow entry
(#92 and #106 had merged independently). The chart pin and canary image were published by the
hub-agents run; the duplicate chart-pin a pull request was closed.

## Model Ops finding: root cause and fix

Symptom (phase 4 status, reproduced 6/6 in fresh sessions): LiteLLM answers a gateway turn with
HTTP 200, a stream carrying only `finish_reason: stop`, `completion_tokens: 0`,
`reasoning_tokens: 0`; OpenClaw logs `empty response detected … retrying 1/1`, then
`empty response retries exhausted`. Prompts that need a tool call fail ("draw a diagram" reads
the mermaid skill file; "restart the gateway" calls a gateway tool); prompts answerable without
a tool succeed.

Evidence chain:

1. The exact request was captured in the gateway container by pointing an embedded
   `openclaw agent --local` turn at a local logging proxy (`OPENCLAW_CONFIG_PATH` copy with the
   LiteLLM `baseUrl` swapped): 45 tools, 47 611-character system prompt, ~23.6k prompt tokens,
   `stream: true`, `max_completion_tokens: 16384`, `tool_choice: auto`.
2. Replayed to LiteLLM as-is: deterministic empty `stop`. Replayed directly to Vertex
   (`gemini-2.5-flash`, same tools, same messages): `finishReason: MALFORMED_FUNCTION_CALL`,
   `finishMessage: Malformed function call: print(default_api.read(path='/axle/skills/mermaid/SKILL.md'))`
   and, for the restart prompt, `default_api.gateway(action='update.run', …)`. The model emits
   the call in python code-execution syntax; Vertex rejects it and returns no content.
3. LiteLLM 1.102.0 maps `MALFORMED_FUNCTION_CALL` to `stop`
   (`litellm_core_utils/core_helpers.py` `_FINISH_REASON_MAP`), so the proxy returns a clean
   200 with nothing in it (BerriAI/litellm #16651, #21744, #19789, #40477).
4. Not fixed by: thinking budget 1024 or `reasoning_effort: low`, temperature 0.7, removing the
   coding tools, removing 13 meta tools, dropping the Skills or Bootstrap sections of the prompt,
   `functionCallingConfig.mode: VALIDATED`, or `gemini-2.5-pro` / `gemini-2.5-flash-lite` (same
   failure, 2.5-pro 3/4). Only a short system prompt avoided it, and only for the prompt that then
   needed no tool.
5. `gemini-3-flash-preview` and `gemini-3.1-pro-preview` (Vertex `global` location; not served
   in `us-central1`) return well-formed `read`/`openclaw` function calls on the same request, 6/6.
   Through LiteLLM with the canary key (`gemini-3-flash` alias): 4/4 well-formed tool calls.

Fix: adds `gemini-3-flash` (`vertex_ai/gemini-3-flash-preview`, `vertex_location:
global`), #78 moves `default` to it (2.5 Flash entries stay in the catalog for explicit use).
Through the canary gateway on the new default: "Draw the architecture … as a diagram" ->
`status ok`, tool `read`, 935 output tokens, a `flowchart LR` mermaid block; "Restart the
gateway, it feels slow" -> `status ok`, 354 output tokens; "Write a 3-paragraph welcome memo …"
-> `status ok`, 683 output tokens. Cost per turn ~0.03 USD at ~26k prompt tokens.

Second finding from the same run: the restart prompt made the default persona call the
`openclaw` tool and the gateway restarted in-process (`received SIGUSR1; restarting`, the
next turn saw `ECONNREFUSED`). The pack persona denies `gateway`, but the 2026.9.5 tool is
named `openclaw`; adds `openclaw` and `gateway` to the base `tools.deny`
(restarts are the sidecar's directive, PRD 10.4).

## Blockers and open findings

- GitHub Actions for the `brightwire-ai` org stopped starting jobs at about 06:55Z (billing);
  resolved 12:25Z, everything below the addendum line has since rolled.
- The default persona's turn for the outbound Mattermost check called `terminal`, `secrets`,
  `plugins`, `nodes`, `agents_list`, `sessions_search` before being blocked: those tools are
  visible to the persona today (the pack's `tools.allow` is enforced by the policy engine per
  call, not by hiding the tools). A base `tools.allow` for spokes is a policy-engine follow-up
  (PRD 17), same class as the `openclaw` restart finding.

## Findings folded into code

1. `openclaw@2026.9.5` bundles no channel plugins; `@openclaw/mattermost` and `@openclaw/msteams`
   are npm packages at the gateway's version and their `devDependencies` carry `workspace:*`
   specifiers that `npm install` rejects; the image strips them before installing.
2. The `memory.search` embedding provider is registered by a bundled provider plugin (`openai`);
   a base that pins `plugins.allow` must include it or recall silently degrades to FTS.
3. stdio MCP children get only the configured `env` map; secrets reach them through `${VAR}`
   substitution from the Secret-backed gateway env, never inline.
4. The Cloud Build smoke grep must not quote JSON keys: MCP tool results are JSON inside a JSON
   string (escaped quotes).
5. MemPalace 3.10.0 carries both legacy hand patches upstream; verified by the
   checkpoint-and-restart test in the runbook before pinning.
6. `mmctl --local` creates teams, users and bots but cannot post or mint tokens; with SSO-only
   sign-in the inbound chat check needs a human.

## Not done / next

- Mattermost channel policy values (`groupPolicy` / `dmPolicy` / `allowFrom`, legacy parity) and
  the persona's channel binding on the canary before the human inbound test
  (`docs/runbooks/channels.md`).
- Inbound Mattermost mention -> threaded reply, by a human with an SSO login.
- Control API: mint tenant keys from `policies/model-allowlist.yaml` and reconcile allowlists
  (today: hand `/key/update`).
- Gemini 3 Flash pricing in `llm-proxy.yaml` is the preview list price; review at GA and move
  `gemini-2.5-*` out of the default allowlist if they stay unusable for tool turns.
- MemPalace remote embeddings (`openai-compat` through LiteLLM) if the local ONNX model's CPU
  cost shows up in the gateway pod on lite profiles.
- `recall` and `rag-search` live prompt-evals (`EVAL_MODE=live`) once the eval harness exists.
