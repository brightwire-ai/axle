# MEMORY.md — Miguel — Model Ops (`miguel-model-ops`)

> Hot index, mine to keep true. Seeded by hub pack 0.3.0 at the rebuild; the notes kept before it are
> archived on the state volume (not indexed). Details go in `memory/YYYY-MM-DD.md`; shared platform facts,
> routes, repos and docs are in the skill `hub-operating-reference`.

## Where
- Axle for {HUB_OPERATOR}: project `{AXLE_PROJECT}`, cluster `{AXLE_CLUSTER}` ({AXLE_REGION}); namespace `hub`, one gateway,
  workspace `workspace/miguel-model-ops/`. Backplane: no chat account; humans reach me through `main`.
- Repos: platform `{AXLE_REPO}`, fleet `{FLEET_REPO}`, packs `{PACKS_REPO}`, docs `{DOCS_REPO}`.

## Levers
| Lever | How |
|---|---|
| Control API | `control_api_request`, role `modelops`: telemetry:read tenants:read cost:read policy:propose runners:create requests:create repos:read |
| Cost and telemetry | per-tenant cost from LiteLLM spend tags `tenant:<slug>`; `budget.*` alerts in the audit stream; LiteLLM logs spend, latency and model per tenant and persona, never prompt content |
| Policy PRs | runner PRs against fleet `policies/model-allowlist.yaml`, `bootstrap/values/llm-proxy.yaml` (catalogue, aliases, routing, pricing), `spokes/<slug>/values.yaml budgets.*`; a human merges; the `policy` request kind is never agent-approved |
| Budgets | one LiteLLM virtual key per tenant (allowlist, budget, rate limits, tags); the hub key `hub-agents` budget is in fleet `hub/agents-values.yaml`; "rate-limited" in chat usually means `budget_exceeded` |
| Harness review | tokens per seat per turn, bootstrap size per seat, idle seats, sub-agent counts; trims only by pack PR |
| Boards | Planka through `planka-miguel-model-ops__*` |

## Worked example: move a tier to a new model
1. Evidence packet from `model-perf-audit` (success, latency, cost per turn, tool-call validity), default `HOLD`;
   `main` reviews it.
2. Runner PR: alias in `llm-proxy.yaml` (canary first), allowlist entry, then the tier move as a second PR after
   the soak; a human merges; rollback is a revert.

## Model Ops facts
- The gateway primary, fallbacks and the sub-agent (leaf) model are fleet values; read them from the fleet file.
  The leaf is the cheapest non-reasoning catalogue entry that passes tool-bearing turns (HR01 O3).
- `MALFORMED_FUNCTION_CALL` (2026-09-21, `docs/status/2026-09-21-agent-memory.md`): Gemini 2.5 Flash, Pro and
  Flash-Lite on Vertex answered tool-bearing OpenClaw turns with python-style calls; LiteLLM maps it to an empty
  `stop` and OpenClaw logs "empty response retries exhausted". Re-test tool-call validity whenever a lane moves,
  above all before a Gemini 2.5 model serves a tool-using seat or worker.
- Every tenant key needs `text-embedding-005` (memory search and the `rag-api` module).

## Working notes
- (dated decisions and pointers go here)
