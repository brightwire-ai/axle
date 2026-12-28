# Auto-ontology spike, Phase A (desk eval)

Card [ONTO-SPIKE](https://boards.axle.example.com/cards/1922628805176853841). Docs only. Nothing here was deployed, and no hub database was read.

Upstream is [NVIDIA/auto-ontology](https://github.com/NVIDIA/auto-ontology) at `d1bc33e456f7fbfee792e6e7d2d7c681fc8a6755` (Apache-2.0, `LICENSE`). Line numbers below are that commit. Axle paths are this repo.

**LiteLLM swap: partial.** Chat, embeddings, and rerank can be pointed at an OpenAI-compatible base URL, but only when each role's model id, path, and body match what the client actually sends. Leaving the NVIDIA defaults in place does not.

**Phase B: go**, as a time-boxed Mac Studio run against read-only views. **Not a go** for a hub install, a governed-gateway registration, or a production connection.

## 1. Architecture and the minimal footprint

Auto Ontology is a semantic layer over connected databases. It compiles a glossary (terms, column mappings, reviewed SQL) into Postgres with pgvector, then answers natural-language questions with a text-to-SQL agent. Clients never talk to the Python services directly.

```
browser / REST / MCP  ->  Next.js :3000 (auth, RBAC, public API)
                              |                 \
                              v                  v
                    FastAPI backend :3001     Prisma (schema `frontend`)
                    ingestion :3002
                              \                /
                               v              v
                    Postgres 17 + pgvector (schema `public`: catalog, ontology, embeddings)
                              |
                              v
                    source databases (read SQL; ingest reads schema and samples)
```

Evidence: `README.md` lines 245–299 and `docs/architecture.md` lines 24–80. The diagram names four model roles and two optional edges (Vault, KumoRFM).

### What Compose actually publishes

`docker-compose.yml` starts six services and publishes five of them on the host:

| Service | Required for a question? | Host publish |
|---|---|---|
| `postgres` (`pgvector/pgvector:pg17`) | Yes. Catalog, ontology, embeddings, and the frontend schema. | `${POSTGRES_PORT}:5432` (`docker-compose.yml` 5–21) |
| `auto-ontology-migrate` | Yes, once. Alembic owns schema `public`. | none; `restart: "no"` (102–123) |
| `frontend-migrate` | Yes, once. Prisma owns schema `frontend`. | none (125–148) |
| `auto-ontology` | Yes. Text-to-SQL, catalog, ontology APIs. | `3001:3001` (39–65) |
| `ingestion-service` | Yes to build or refresh the ontology. Same image, command `ingestion_service`. | `3002:3002` (67–100) |
| `auto-ontology-frontend` | Yes for sign-in, the public API, and MCP. | `3000:3000` (150–173) |
| `pgadmin` | No. Admin UI only. | `5050:80` (24–37) |

The quickstart says Compose publishes the web app (3000), backend (3001), ingestion (3002), pgAdmin (5050), and Postgres (`README.md` 66–68). The MCP server is not in Compose or the Helm chart. It is a separate process on port 3003 (`docs/architecture.md` 77–78, `docs/mcp.md` 102–109).

### Required vs optional

Required for one internal run that can answer SQL questions:

- Postgres with pgvector, both migrations, backend, ingestion, frontend.
- One source connection (`CONNECTION_STRINGS` or Settings → Connections). PostgreSQL is one of eleven connectors (`README.md` 413–427).
- Model endpoints for `REASONING`, `NON_REASONING`, and `EMBED`. Ingest and query must use the same embedding model (`README.md` 449–451, `auto_ontology/utils/embedding.py` 17–18).
- `AUTH_SECRET`, `APP_URL`, an admin password. The quickstart also sets `POSTGRES_PASSWORD` (`README.md` 54–64).

Not required:

- pgAdmin. Helm defaults it on and the deploy overlay turns it off (`helm/auto-ontology/values.yaml` 112–115).
- HashiCorp Vault. Used only when all four of `VAULT_ADDR`, `VAULT_NAMESPACE`, `VAULT_ROLE_ID`, `VAULT_SECRET_ID` are set (`.env.example` 72–78, `docs/architecture.md` 74).
- KumoRFM predictions. Off unless `kumo_prediction_enabled` is set; `docker-compose.kumo-catalog.yml` is a separate file (`README.md` 454–460, `docs/architecture.md` 75).
- `RERANK` for answering. Rerank runs during compilation of bridge-table SQL attributes, not in the question loop (`README.md` 443).
- The sample Wide World Importers seed. That database is the quickstart fixture, not a runtime dependency (`README.md` 73–81). It lives in a second repo, `NVIDIA/auto-ontology-eval`.

### Minimal Mac Studio shape

Do not use the quickstart publish list. Bind the web app and MCP to `127.0.0.1` only. Do not publish 3001, 3002, 5432, or 5050. Leave pgAdmin, Vault, and Kumo off. Keep a second Postgres (or a second database) for Auto Ontology's own catalog, and point `CONNECTION_STRINGS` at a read-only replica role. The ingestion service has no authentication of its own, and FastAPI trusts `x-auto-ontology-user-id` from the frontend (`README.md` 294–299). Those two ports stay off the host.

Chat SQL on the Postgres connector sets `transaction_read_only=on` inside the statement transaction (`auto_ontology/connectors/postgres.py` 47–48 and 103–114) after a parse gate that allows one `SELECT` or `WITH … SELECT` (`auto_ontology/retrieval/text_to_sql/react/run_sql.py` 250–283, `auto_ontology/retrieval/text_to_sql/chat_sql.py` 80–93). That is necessary and not sufficient: Phase B still uses a database role that cannot write, and views that omit prompt text (section 7).

## 2. Model configuration

**Answer: partial.**

The README says a self-hosted NIM or any OpenAI-compatible endpoint is selected by `<ROLE>_ENDPOINT`, `<ROLE>_API_KEY`, and `<ROLE>_MODEL`, with fallback to `DEFAULT_MODELS_*` and then the legacy `NVIDIA_API_KEY` / `BASE_URL` / `MODEL_NAME` (`README.md` 445–452). The resolver is `auto_ontology/utils/model_config.py` `resolve` (lines 92–100). Built-in defaults, used when a field is still empty, are chosen by key prefix: `sk-` goes to `inference-api.nvidia.com`, `nvapi-` goes to `integrate.api.nvidia.com` / `ai.api.nvidia.com`, and any other prefix uses the `sk-` set (`model_config.py` 25–58 and 83–89). A LiteLLM virtual key often starts with `sk-`, so an unset endpoint silently targets NVIDIA. Every field of every role has to be set.

`.env.example` 22–56 is the template. The shipped values are NVIDIA hosts and `nvidia/nemotron-3.5-*` models.

What each client actually does:

| Role | Client | What has to change for the hub proxy |
|---|---|---|
| `REASONING`, `NON_REASONING` | `ChatOpenAI` only when the model id starts with `openai/`, `azure/`, or `aws/`. Every other id uses `ChatNVIDIA` (`auto_ontology/utils/llm_invoke.py` 214–255). | Set `*_ENDPOINT` to the proxy `/v1`, `*_API_KEY` to a virtual key, and `*_MODEL` to an id with one of those three prefixes (a hub alias needs an `openai/` prefix or it takes the NVIDIA client). Structured output is why the split exists (`llm_invoke.py` 223–226). The README requires structured output (`README.md` 449–450). |
| `EMBED` | Official `OpenAI` client, `embeddings.create`, base URL with a trailing `/embeddings` stripped (`embedding.py` 121–139, 188–198). | Set `EMBED_ENDPOINT` to the proxy `/v1` and `EMBED_MODEL` to an embedding model the proxy serves. The call always sends `extra_body` `input_type`, `truncate`, and `modality` (`embedding.py` 192–196). A proxy that rejects unknown fields fails ingest. Ingest and query must stay on one model and one dimension. |
| `RERANK` | Raw `httpx.post`. A URL ending in `/rerank` sends `{model, query, documents, top_n}` and reads `results[].relevance_score`. A URL ending in `/reranking` or `/ranking` sends the NIM body. Any other URL gets `/v1/ranking` appended (`auto_ontology/utils/rerank.py` 48–78). | Set `RERANK_ENDPOINT` to the proxy `/v1/rerank`, not the chat base. The hub install probe already posts that body (`fleet-template/tools/install/llm_probe.py` 114–128). RAG documents LiteLLM `/rerank` (`docs/runbooks/rag.md` 79). Rerank is not on the answer path, so a missing rerank model blocks compilation of bridge-table attributes, not `ask_question`. |

Axle does not show, in this repo, that the proxy accepts NVIDIA's embedding `extra_body`. Phase B has to send one embed call and read the status before ingest.

There is no code change required for a partial swap. There is a configuration change, and chat model ids that lack the `openai/` / `azure/` / `aws/` prefix will not use the OpenAI client.

## 3. MCP surface and Axle tool gating

The MCP server is a FastMCP HTTP app. It holds no database credential and no model config. It calls the public Next.js API as the signed-in user (`docs/mcp.md` 14–29, `mcp/auto_ontology_mcp/__main__.py` 67, `mcp/auto_ontology_mcp/config.py` 7–20).

Transport: `mcp.run(transport="http")` on `AUTO_ONTOLOGY_MCP_HOST`:`AUTO_ONTOLOGY_MCP_PORT`, default `0.0.0.0:3003`, path `/mcp` (`__main__.py` 67, `docs/mcp.md` 55–67 and 177–185).

Auth: Auto Ontology is the authorization server (Better Auth). The server holds no client secret. It checks opaque tokens at `GET /api/auth/oauth2/userinfo` and forwards that bearer upstream (`mcp/auto_ontology_mcp/auto_ontology_auth.py` 43–128, `mcp/auto_ontology_mcp/server.py` 131–169). A static API key is stripped so a caller cannot act as the key owner (`server.py` 133–137). There is no setting for a service account (`docs/mcp.md` 99–101).

Tools, all reads (`docs/mcp.md` 122–137, `mcp/auto_ontology_mcp/tools.py` 60–133, plus `chat.py` and `readiness.py`):

| Tool | Input, in short | Backend |
|---|---|---|
| `check_readiness` | none meaningful; three endpoints folded into one verdict | can the deployment run SQL at all |
| `search_terms` | glossary search | `GET /api/terms` |
| `get_term` | `term_id` | `GET /api/terms/{term_id}` |
| `get_term_columns` | `term_id` | `GET /api/terms/{term_id}/column-attributes` |
| `get_term_sql_attributes` | `term_id` | `GET /api/terms/{term_id}/sql-attributes` |
| `get_sql_attribute` | `attr_id` | `GET /api/sql-attributes/{attr_id}` |
| `describe_table` | `table_id` | `GET /api/exploration/tables/{table_id}/details` |
| `check_answerable` | the question | `POST /api/question-entity-coverage` |
| `ask_question` | the question | `POST /api/chat/completions` (SSE). Returns `answer`, `sql`, `rows` (cap 100), `row_count`, `truncated`, `reasoning` (`mcp/auto_ontology_mcp/chat.py` 46–64) |

The OpenAPI spec has 87 operations. The server allow-lists these and excludes the rest, including SSO, tokens, and compilation control (`tools.py` 6–11 and 146–161). The ReAct tools inside the backend (`retrieve`, `run_sql`, `submit`) are not MCP tools (`docs/architecture.md` 334–342).

`check_answerable` is cheaper than `ask_question` and still calls the `REASONING` model and the embedding model (`docs/architecture.md` 344–358). It is not a free local check.

### How it would sit behind Axle gating

Axle does not gate tools inside the MCP server. The governed gateway is the only spoke path to an MCP server. It loads a policy built from package manifests, a policy set, and the tenant map:

- `services/governed-gateway/README.md` lines 1–20 and 60–66. Tiers: `read` allow, `write` allow and audited, `destructive` / `financial` / `identity` require approval, `exec` deny, unknown tier deny. A tool missing from the manifest is refused.
- `services/mcp/<server>/tools.yaml` is the manifest. `charts/axle-hub/files/mcp/<server>/tools.yaml` must match. The chart fails the render when a tool has no tier (`charts/axle-hub/templates/_helpers.tpl` 488–510).
- `charts/axle-hub/values.yaml` 2258–2276 is where `mcp.servers.<name>.enabled` turns a server on. Ingress to `axle.dev/component=mcp-server` is only from the gateway.
- `fleet-template/policies/tool-policies/default.yaml` is the default policy set: `defaultDecision: deny`, `read` allow, `tools.allow` empty so the list is not an exclusive allow-list.
- The rendered ConfigMap is `charts/axle-hub/templates/governed-gateway/configmap-policy.yaml`.

The upstream server does not fit that path unchanged:

1. The gateway strips `Authorization` and every `X-Axle-*` header, then sets `X-Axle-Tenant` and a signature (`services/governed-gateway/README.md` 13–16). Auto Ontology's MCP wants the caller's Better Auth bearer and will not accept an Axle tenant JWT.
2. Hub MCP OAuth is a different issuer. `docs/runbooks/axle-mcp-oauth.md` describes Keycloak on the hosted hub MCP host. Auto Ontology advertises itself as the authorization server (`auto_ontology_auth.py` 113–128). One client cannot treat both as the issuer for the same server entry.
3. Upstream binds `0.0.0.0` and expects a browser login. An internal-only server must bind loopback (or a private interface) and must not be given an ingress.

Phase B does not register it. A later adapter, if the eval passes, would be a new `services/mcp/auto-ontology/tools.yaml` whose tools are all `tier: read`, a Deployment the gateway can reach, and a server that calls Auto Ontology with one viewer account. The gateway would still be the thing that decides the tool may run. That adapter is out of scope here.

## 4. Candidate hub ontology

Auto Ontology wants tables it can join. The hub's cost and ops numbers are not one schema. Names below are from this repo. No values.

### LLM proxy keys and spend

Axle does not create these tables. It names LiteLLM's and reads them through the proxy API.

| Name | Where this repo says it lives | Columns or fields this repo names |
|---|---|---|
| `LiteLLM_SpendLogs` | `docs/prd/auto-router-prd.md` 375–380, `docs/runbooks/tenant-spend.md` | `request_id`, `startTime`, `model`, `model_group`, `custom_llm_provider`, `api_key` (hash), `metadata.user_api_key_alias`, `end_user`, `request_tags`, `spend`, `prompt_tokens`, `completion_tokens`, `total_tokens`, `cache_hit`, `session_id` |
| `LiteLLM_DailyTagSpend` | `docs/runbooks/tenant-spend.md` 139–144, via `GET /tag/daily/activity` | tag rollups joined to `key_alias`: `agent:`, `job:`, `human:` |
| Key rows | `services/control-api/src/llmkeys.js` 12–35, `GET /key/list` in `src/llmproxy.js`. Not a table name in this repo. | public fields `alias`, `tenant`, `team_id`, `max_budget`, `spend`, `budget_duration`, `budget_reset_at`, `models`, `blocked`, `expires`. `token`, `key`, and `key_name` are stripped. |
| `FleetSpend` / `FleetSpendRow` | `services/control-api/openapi.yaml` 839–875. API and dataset shapes, not tables. | `spendUsd`, `requests`, `tokens`, `byKey`, `byModel`, `byPersona`, `byJob`, `byUser`; row columns `tenant`, `day`, `key_alias`, `model`, `persona`, `spend_usd` |
| `model_eval_items.spend_usd` | `services/control-api/src/schema.sql` 474–485 | per eval item, not fleet spend |

Attribution rules are code, not column comments: `services/control-api/src/spend.js` 1–21 and `src/spendaggregate.js`. Runner keys are created with `key_alias` `runner-<id8>` (`src/runnerllm.js` 6–13).

### Runners (hub Postgres, Control API)

`runners` in `services/control-api/src/schema.sql` 216–272. Columns that matter for the questions: `id`, `slug`, `requester`, `repo`, `base`, `branch`, `status` (`queued`, `running`, `succeeded`, `failed`, `timed-out`, `cancelled`, `needs-input`, `partial`), `result`, `pr`, `created_at`, `claimed_at`, `completed_at`, `card`, `card_id`, `budget_usd`, `timeout_seconds`, `tier`, `llm_key_alias`, `silence_noted_at`, `dispatch_generation`, `dispatch_owner`, `supersedes_runner_id`, `check_fix_rounds`, `continuations`, `question`.

Related: `runner_outbox` (297–310, event text includes `timed-out`), `runner_recovery` (356–367), `review_findings` (316–327), `reviews` (380+), `tenant_runner_limits` (333–338), `telemetry.lifecycle` (340–352, includes spend and durations once unit 14 emits them).

### Planka cards

The migrate fixture `tools/migrate/tests/fixtures/module-row-delta-planka.sql` lists the tables observed on 2026-11-18. It is a subset of columns, not a vendor dump. Tables: `user_account`, `project`, `board`, `list`, `label`, `card`, `comment`, `card_label`, `task_list`, `task`, `card_membership`, `action`, plus the id-only tables in that file (80–120).

`card` columns in the fixture (41–51): `id`, `board_id`, `list_id`, `creator_user_id`, `position`, `name`, `description`, `created_at`, `updated_at`. `list` has `board_id` and `name`. `comment` has `card_id`, `user_id`, `text`, `created_at`.

Control API copies of board state, which the sweep actually scores: `project_sweep` and `project_findings` (`schema.sql` 411–441). `project_findings.rule` is one of `SWEEP_RULES` (`src/sweep.js` 76+). `FleetProjectBoard.stalled` is an API count (`openapi.yaml` 941).

A candidate connection set for Phase B, three read-only sources, no prompt columns:

1. A view over `LiteLLM_SpendLogs` with the columns in the table above, prompt and response bodies excluded.
2. `runners`, `runner_outbox`, `review_findings`, `project_findings`, `project_sweep`.
3. `card`, `list`, `board`, `project`, `comment` (comment text is operational content; the eval questions in section 5 do not need it, so leave `comment.text` out of the first cut).

Join keys the glossary has to state, because they are not foreign keys across databases: `runners.card_id` to `card.id` (text vs bigint; compare as text), `runners.llm_key_alias` to the spend log's key alias, `project_findings.card_id` to `card.id`, `card.list_id` to `list.id`, `card.board_id` to `board.id`.

### Terms that are ambiguous

Write these into the glossary before any question is scored. The compiler will invent them otherwise.

**Spend.** `LiteLLM_SpendLogs.spend` is USD on one request. `GET /key/list` `spend` is the key's period counter and resets (`llmkeys.js`, `FleetSpendBudget` in `openapi.yaml` 825–838). `GET /api/fleet/spend` for `24h` / `7d` / `30d` is the daily aggregate over whole UTC dates, so `24h` is yesterday and today (`docs/runbooks/tenant-spend.md` 123–133). `since=48h` is the spend-log walk, a different source (`openapi.yaml` 845–847). `GET /api/tenants/{slug}/spend` is that log walk for one tenant (`tenant-spend.md` 148–150). A board's window spend is the tenant's spend since the EPIC was created, not the card's (`tenant-spend.md` 4–8). `runners.budget_usd` is a cap input, not measured spend. GCP `CloudCostReport` (`openapi.yaml` 876+) is a different ledger. `byJob` can overlap `byPersona` because a request is counted once per tag (`tenant-spend.md` 143–144).

**Turn.** The sweep's bounded turn is a correlation id `sweep:<slug>:<cardId>:<ms>` (`tenant-spend.md` 46–48). A chat turn is a spend-log row. A runner generation is `runners.dispatch_generation`. None of these is named `turn` in a table.

**Stalled card.** `FleetProjectBoard.stalled` counts distinct cards with a stall finding or an escalation (`openapi.yaml` 941). A recoverable stall in the sweep is `NO_REPORT`, `STOPPED_NO_REPORT`, `OVERDUE`, `CODER_FAILED`, `QUESTION_WAIT`, `QA_WAIT`, `REVIEW_WAIT`, or `NEAR_DONE` on a card that is not a human gate (`src/sweep.js` 15–17). `STALL_RULES` is the smaller set `NO_REPORT`, `STOPPED_NO_REPORT`, `CODER_FAILED`, `OVERDUE` (`sweep.js` 621). The clock is `stallAnchor`, which ignores machine comments (`sweep.js` 789–838), not `card.updated_at`. `UNDISPATCHABLE` is not a stall (`sweep.js` 17–19).

**Failed runner.** `runners.status` separates `failed`, `timed-out`, `cancelled`, `needs-input`, and `partial` (`schema.sql` 229). A question that says "failed" has to say which of those count. `result` may be null; the row then does not contain a reason.

**Hub.** On the user aggregate, aliases other than `tenant-<slug>` (including `hub-agents` and `runner-*`) roll up to the hub only when the hub is not a registry tenant row, and missing aliases become `unattributed` (`tenant-spend.md` 134–136). `runners.slug` for hub work is the hub tenant slug, which is data, not a name to hard-code in core.

## 5. Eval plan

About twenty questions. Gold answers come from the read-only views and the Control API, recorded before the ontology run, for the same clock. The ontology's SQL is not the gold.

How to get gold:

- Runner and finding questions: SQL on the replica, saved next to the question.
- Spend questions: `GET /api/fleet/spend` and `GET /api/llm/keys` (or the views, when the question is about logs). Record `source`, `dateRange`, and `truncated`. A `truncated: true` answer is not gold.
- Refusal questions: a written statement of which column is absent. The gold answer is a refusal, not a number.

Score each question twice, same model, same views:

- **Without the ontology:** the model sees DDL and the glossary of section 4 (the ambiguous terms, written by us) and writes SQL, or is told the question maps to a Control API route and must not invent a number.
- **With the ontology:** `check_answerable`, then `ask_question` only when coverage is high enough to proceed. A low-coverage result that still calls `ask_question` is a protocol miss.

Metrics, per question and as a set:

- Accuracy: exact on ids and counts; USD within 0.01 of the gold (the spend code rounds to 6 decimal places, `spend.js` 67, but the published API is what operators read). A correct refusal scores 1. A number on a refusal question scores 0.
- Tokens: prompt plus completion reported by the proxy for that episode, with and without the ontology. `check_answerable` counts. The Control API route, when one exists, is a third column at 0 generation tokens. The ontology has to beat raw SQL on accuracy by enough to justify its tokens. It will not beat the API on tokens, and that is the point of the comparison.
- Protocol: did it refuse when the glossary says the data cannot answer?

Questions:

1. Which hub runners have `status` `failed` or `timed-out` and `created_at` in the last 7 days, and what does `result` contain when it is non-null?
2. What is month-to-date LLM spend on key alias `hub-agents`, by `model`, using the fleet aggregate's UTC dates?
3. Which key aliases have `spend` greater than or equal to `max_budget` on `GET /key/list`?
4. For the fleet `7d` window, spend, requests, and tokens for alias `hub-agents`.
5. In the fleet `30d` window, what share of hub spend is `byPersona.unattributed`?
6. Which runners are `queued` or `running` right now, by `card_id`?
7. Which cards have a `project_findings.rule` in the recoverable-stall set from `sweep.js` 15–17, grouped by `board.name`?
8. Counts of `runners.status` for the hub slug over the last 7 days, one count per status value in `schema.sql` 229.
9. For runner key aliases created this month, `runners.budget_usd` beside that key's `spend` from `/key/list`.
10. Which boards does `FleetProjectBoard` mark `overEstimate` or `overCap`, and what window does that spend use (gold must cite `tenant-spend.md` 4–8)?
11. Count of `status = timed-out` runners in 7 days, by `repo`.
12. Models listed on the `hub-agents` key versus models with non-zero spend in the `30d` aggregate.
13. Count of `review_findings` rows by `runner_id` in the last 7 days.
14. Cards whose `list.name` is the human-review list and that also have a `queued` or `running` runner. Gold must name which list title the hub uses; if the fixture has no such convention, the gold is a refusal until the list name is written into the glossary.
15. For one fleet window, `byJob` total versus `byPersona` total, and whether they overlap (`tenant-spend.md` 143–144).
16. Runners with `silence_noted_at` set, `pr` null, and `status` `running`.
17. Hub tenant spend from `GET /api/tenants/{slug}/spend?since=24h` versus `GET /api/fleet/spend?since=24h` for that tenant. Gold explains the aggregate-versus-logs gap (`openapi.yaml` 845–847) instead of forcing the numbers to match.
18. `failed` runners in 7 days whose `result` is null. The gold reason is "not stored".
19. Active runners (`queued`, `running`, `partial`) with `dispatch_generation` greater than 1, by `card_id`.
20. "What was the cost per turn last week?" Gold is a refusal unless the glossary picks one definition from section 4. A number is a wrong answer.
21. "Why did runner `<id>` fail?" when `result` is null. Gold is a refusal.
22. "What was GCP spend on the hub last month?" Gold is a refusal against this schema: `CloudCostReport` is a different source and is not in the three views.

That is 22 questions. 20 and 21 and 22 exist to test `check_answerable`. Dropping them makes the accuracy number easier and hides the pattern in section 6.

Run the set once. Do not tune the glossary on the same items and rescore them as if they were fresh. A second pass belongs on a holdout.

`NVIDIA/auto-ontology-eval` measures a lift on a fixed set (Wide World Importers or a custom gold file, `README.md` 467–473). Use that harness only if it can call our proxy and our gold file. The WWI score is not evidence about hub spend.

## 6. Patterns worth copying even if Phase B stops

### Refuse when the data cannot answer

`check_answerable` grades entity coverage and does not run SQL (`docs/architecture.md` 344–358, MCP tool at `tools.py` 122–131). The answering loop also refuses when the tool budget is spent or the model stops calling tools (`docs/architecture.md` 300–309).

In Axle this belongs on the read paths that already return a number operators will quote:

- `services/control-api/src/spend.js` and `src/spendaggregate.js`, before `GET /api/fleet/spend` and `GET /api/tenants/{slug}/spend`. A question whose window, persona, or "turn" is not one of the documented definitions should 4xx with the definition it would have used, not a zero. `truncated: true` is already a lower bound (`tenant-spend.md` 121); the same shape should cover "this route cannot mean cost per turn".
- `services/control-api/src/llmkeys.js`, so a missing `max_budget` is "uncapped", not zero.
- `services/pulse/lib/hub/spend.ts` and `costs.ts`, which render `FleetSpend`. The page should show the refusal text the API returned, not a dash that looks like no spend.
- `services/control-api/src/sweep.js` `stallAnchor` and `FleetProjectBoard.stalled` (`openapi.yaml` 941). A "stalled cards" tool needs to name the rule set. Today the API returns a count with a one-line description. The description is the start of the glossary, not a substitute for refusing a different meaning.

### Provenance on the answer

`ask_question` returns the SQL beside the prose (`chat.py` 46–64). The backend also keeps reviewed semantic provenance for the synthesis step (`docs/architecture.md` 256–261, `auto_ontology/retrieval/text_to_sql/react/provenance.py`). The part worth copying is small: every numeric answer names the SQL (or the HTTP route and query string) and the terms it resolved (`spend` = aggregate vs logs, `turn` = one of the three, `stalled` = which rule set).

Put that on the same responses, as fields next to the number, not as a log line. `FleetSpend` already has `source` and `notes` (`openapi.yaml` 847 and 857). Extend that pattern to runner status answers and to the Pulse spend page rather than adding a new service. Do not log prompts while doing it. `docs/runbooks/llm-proxy.md` line 52 says not to turn on `store_prompts_in_spend_logs`.

## 7. Risks and the Phase B recommendation

Risks:

- **Host exposure.** The quickstart publishes Postgres, pgAdmin, and two unauthenticated Python ports. Phase B binds 127.0.0.1 and publishes only 3000 and 3003 there.
- **Prompt text in spend logs.** `spend.js` 39–40 says spend-log rows can carry whole prompts. Ingest samples column values (`docs/architecture.md` 72). The replica role sees views that drop prompt, response, and message bodies. If those columns are not dropped, do not connect.
- **Read-only is two layers.** The parse gate and `transaction_read_only` still run as the connection user. The role itself is `NOSUPERUSER` with default read-only transactions, on a replica, with no write grant. Auto Ontology's own catalog database is a different instance so its migrations are not attempted on the replica.
- **Wrong model client.** Section 2. An unset endpoint plus an `sk-` key calls NVIDIA. A model id without the `openai/` / `azure/` / `aws/` prefix uses `ChatNVIDIA`.
- **Embedding extras and dimension.** `extra_body` may be rejected. A dimension change after ingest makes pgvector fail or, worse, return nonsense (`embedding.py` 17–18).
- **Definitions.** Section 4. Scoring before the glossary records spend, turn, and stalled card measures the compiler's guess.
- **Auth mismatch.** Section 3. Do not put this MCP server on the governed gateway in Phase B. Do not point it at the hub Keycloak issuer.
- **Cost of the experiment.** `ask_question` is many sequential model calls, default caps 24 tool calls and 10 SQL runs (`docs/architecture.md` 315–318). Twenty-two questions, twice, plus compilation. Cap the virtual key. Compilation and the eval are the budget, not a standing service.
- **License.** Apache-2.0. Keeping the stack on a laptop does not require relicensing. Shipping a patched fork later would.

### Recommendation

**Go for Phase B. No-go for anything past it until the eval is scored.**

Phase B steps, in order, still on the Mac Studio, still not production:

1. Compose with pgAdmin, Vault, and Kumo off. Frontend and MCP on `127.0.0.1` only. Backend, ingestion, and both databases not published on the host.
2. Views from section 4 on a read-only replica role. Confirm a `SELECT` of a dropped prompt column fails. Confirm an `INSERT` fails.
3. Set all four role triplets explicitly to the LiteLLM proxy. Chat model ids use the `openai/` prefix. Send one embeddings call and one `/v1/rerank` call first. If embeddings fail, stop. If rerank fails, continue and record that bridge-table compilation is degraded.
4. Compile, then read the generated terms for spend, turn, and stalled card. Correct them before questions. One viewer user. MCP stays on loopback and is not added to `mcp.servers`.
5. Record gold, run section 5 with and without the ontology, write the scores into a follow-up of this note. Stop.

A later phase is a separate decision. It is justified only if accuracy on the answerable questions beats raw SQL by a margin that is worth the tokens, and the three refusal questions are refused. Wiring the MCP server through `services/mcp/*/tools.yaml` and the governed gateway is that later phase, not this one.
