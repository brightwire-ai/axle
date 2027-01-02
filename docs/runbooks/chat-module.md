# Runbook: the Chat module (Open WebUI) with agents and raw model tiers

`modules/open-webui` is the tenant's **Chat** console. Since 2026-09-21 its model
picker offers two kinds of entries side by side:

| Picker entry | Comes from | What answers |
|---|---|---|
| `default`, `gemini-3-flash`, ... (the LiteLLM tier names) | connection 0: LiteLLM `http://llm-proxy.platform.svc.cluster.local:4000/v1`, tenant chat key `tenant--<slug>--OPENWEBUI_LLM_KEY` | the raw model, no persona, no tools; spend rows under the chat key (alias `tenant-<slug>-chat`) |
| `openclaw/<agentId>` tagged `agent` (plus the default-agent aliases `openclaw`, `openclaw/default`) | connection 1: the spoke gateway `http://gateway.spoke-<slug>.svc:3737/v1`, gateway token `tenant--<slug>--GATEWAY_AUTH_TOKEN` | a full agent turn of that persona inside the tenant's OpenClaw gateway: its prompt, skills, memory planes (memorySearch, MemPalace, rag) and MCP tools; spend rows under the gateway's `LLM_PROXY_KEY` with the tenant end-user tag |

## Chat vs Threads

- **Chat** (`modules/open-webui`, hostname `<slug>-chat`) is a person talking to a
  model or to a persona one-on-one in a browser: history, uploads and RAG live in
  Open WebUI's own database and PVC. Agents cannot post into Chat; a persona only
  answers the request it was sent.
- **Threads** (`modules/mattermost`, hostname `<slug>-threads`) is the team surface:
  the gateway joins as bot `axle-agent` through the OpenClaw Mattermost channel
  plugin and personas take part in channels and threads on mention
  (`docs/runbooks/channels.md`). Same personas, same memory, different door.

## How the agent connection works

1. **axle-spoke** `gateway.openaiCompat.enabled: true` (spoke `values.yaml`) turns on
   OpenClaw's OpenAI-compatible server in the base config
   (`gateway.http.endpoints.chatCompletions.enabled`; off upstream by default) and
   renders `NetworkPolicy/gateway-ingress-from-chat`: pods labelled
   `gateway.openaiCompat.ingressFrom.podLabels` (default `axle.dev/module: open-webui`:
   the Chat server pod and the module's hook Jobs, which list `/v1/models` in the
   verify step) in the same namespace may reach the gateway on `gateway.port`. The
   edge rule is untouched.
   The server lists `GET /v1/models` as `openclaw`, `openclaw/default` and one
   `openclaw/<agentId>` per roster agent (`agents.local.json5` entries; there is no
   per-agent exposure switch in OpenClaw 2026.10.35; `openclaw@2026.10.35` `loadAgentModelIds` lists every roster id) and runs `POST /v1/chat/completions`
   with the same bearer token as every other gateway client (`gateway.auth`, token
   mode). `tools/migrate/test-spoke.sh` uses this endpoint for the recall test.
2. **module-open-webui** `agents.enabled: true` (the module entry's `values` in
   `spokes/<slug>/modules.yaml`) adds the second connection: `OPENAI_API_BASE_URLS`
   becomes the semicolon list `<llm>/v1;<gateway>/v1`, `OPENAI_API_KEYS` is composed
   by Kubernetes `$(VAR)` expansion from two Secret-backed variables (never a
   literal), `OPENAI_API_CONFIGS` tags connection 1 `agent` (optional `agents.modelIds`
   allowlist hides aliases), the module ExternalSecret syncs
   `tenant--<slug>--GATEWAY_AUTH_TOKEN` into `module-open-webui-secrets`, and the
   module's egress policies (server pod and hook Jobs) gain one rule to the gateway
   pod labels on port 3737. Embeddings (`RAG_OPENAI_API_BASE_URL`) stay on LiteLLM.
3. The **verify hook** now checks both lists: LiteLLM `/v1/models` with the chat key
   and the gateway `/v1/models` with the gateway token (at least one `openclaw/`
   model). A spoke whose `openaiCompat` is off fails the hook with a hint.

4. **No client tools to the agents connection.** Open WebUI 0.11 runs every browser chat
   with native function calling and attaches its own builtin tools (`ask_user`, time,
   knowledge, files) as an OpenAI `tools` array. OpenClaw's OpenAI-compatible server
   treats request `tools` as *client tools* and refuses a name that collides with a
   runtime tool: `ask_user` does, so every agent turn from the browser failed with
   `client tool name conflict: ask_user` in the gateway log and `invalid tool
   configuration` in Chat (live finding 2026-09-21; direct `curl` without a
   `session_id` did not reproduce it because builtin tools are session-bound). OpenClaw
   2026.10.35 has no option to ignore client tools (`openclaw@2026.10.35` throws `client tool name conflict` with no config gate) and Open WebUI has no per-connection
   switch, so the module sets the global default model params
   (`openWebui.defaultModelParams` -> `DEFAULT_MODEL_PARAMS`, default
   `{function_calling: legacy}`): no `tools` array leaves Open WebUI for any model, raw
   tiers stay "no tools" by contract, and a tool a user attaches runs through the
   prompt-based handler. An admin can still set `function_calling: native` on a single
   LiteLLM tier in the model editor (per-model rows override the default); never on an
   `openclaw/*` model.

Order of operations on a spoke: publish/pin the charts, enable `gateway.openaiCompat`
(spoke chart) and `agents.enabled` (module entry) in one fleet PR; the module pod
restarts once. Roll back by reverting the PR.

### Verifying from inside the Chat pod

```bash
kubectl -n spoke-<slug> exec deploy/open-webui -- sh -c '
  curl -s -H "Authorization: Bearer $OPENWEBUI_LLM_KEY" "${OPENAI_API_BASE_URLS%%;*}/models" | jq -c "[.data[].id]";
  curl -s -H "Authorization: Bearer $OPENWEBUI_AGENTS_TOKEN" "${OPENAI_API_BASE_URLS##*;}/models" | jq -c "[.data[].id]";
  curl -s -X POST -H "Authorization: Bearer $OPENWEBUI_AGENTS_TOKEN" -H "content-type: application/json" \
    "${OPENAI_API_BASE_URLS##*;}/chat/completions" \
    -d "{\"model\":\"openclaw/main\",\"messages\":[{\"role\":\"user\",\"content\":\"What do you remember about the cafeteria?\"}]}" | jq -r ".choices[0].message.content"'
```

This exercises the gateway directly. To exercise the browser path (session-bound chat,
builtin tools, Open WebUI's own `/api/chat/completions`), mint a short-lived JWT for the
first admin inside the pod (`WEBUI_SECRET_KEY`, `DATABASE_URL`), create a chat with
`POST /api/v1/chats/new`, post the completion with `session_id`, `chat_id` and the
assistant message `id`, and read the reply back from `GET /api/v1/chats/<id>`
(`history.messages[<id>].content` or `.error`). The reply must come from the persona
(it names a tool or memory plane) and the gateway log must show no
`client tool name conflict`.

The variables are read inside the pod and never printed. In the gateway log the
turn appears as `[model-fetch] ... provider=litellm ... /v1/chat/completions`, and in
LiteLLM the spend row carries the gateway key's `metadata.tenant` and the end-user
tag the `litellm-end-user` plugin injects (`user=<slug>`), so agent turns started
from Chat are tenant spend, not chat-key spend.

## Security notes

- OpenClaw token mode has **one shared token**: `GATEWAY_AUTH_TOKEN` is the gateway
  operator credential, not a scoped client key. The module therefore gets it only
  through the tenant SecretStore (same `tenant--<slug>--*` IAM scope the gateway
  uses), and its reach is bounded by network policy: the server pod and the hook
  Jobs may open **gateway:3737 in their own namespace only** (module egress rule) and
  the gateway admits **only those pod labels in the same namespace** (spoke ingress
  rule). The edge, the platform namespace and other tenants see no change. A scoped
  token (`gateway.auth.identityScopes` needs trusted-proxy or Tailscale identities)
  is a follow-up once OpenClaw offers it for token mode.
- The gateway still applies its own policy engine, tool denies and outbound identity
  guard to every turn; Chat adds no tool surface (`agentToolSurface: none`).
- Both values default to **off**. A spoke without the module keeps
  `chatCompletions` disabled and renders no in-namespace ingress rule.
- Never put a token value in git: the fleet flips two booleans; both charts read the
  token from Secret Manager through ExternalSecrets.

## Tenant document tools (RG14)

RAG 0.4.4 adds an authenticated `/tools/openapi.json` containing only `rag_search`,
`rag_list_documents` and `rag_fetch_document`. Use it only for a corpus approved for
all users of that tenant's Chat. This is not per-user Workspace ACL enforcement.
Conversation ingestion remains separately opted in; personal Chat history is never indexed.

Enable `chat.enabled: true` in the tenant's **rag-api** module and `rag.enabled: true`
in its **open-webui** module, after publishing the corresponding charts. Both default off.
The two network policies allow only Chat server pods to reach RAG port 8100 within the
same namespace. Do not put tool connection JSON or credentials in chart values.

Then use the existing operator kubectl identity:

```bash
python3 tools/rag/register-chat.py --kubeconfig <kubeconfig> --tenant tenant-a --query '<known document topic>'
python3 tools/rag/register-chat.py --kubeconfig <kubeconfig> --tenant tenant-a --apply --query '<known document topic>'
```

The first command verifies schema, search and document fetch without modifying Chat.
If it reports `admin_ready: false`, a tenant administrator must first sign in to Chat
through SSO; registration never creates an administrator or changes anyone's role.
The second upserts `axle-rag` through `/api/v1/configs/tool_servers` and reads it back,
preserving other connections. The connection grants read access to signed-in users
of this tenant; configuration remains admin-only. It uses a five-minute admin session inside the Chat pod;
credentials stay in memory and never appear in its output or files. The stored connection
uses an HMAC-derived read-only credential, not the RAG ingestion token. Rotating
`RAG_API_TOKEN` invalidates that credential; rerun registration after rotation.
The read credential cannot ingest, delete, run evaluations, update sync state or purge.

Select **Tenant documents** in Chat's tool picker for a raw model to use it. The
OpenClaw agent connection continues using its own RAG tools; do not change its global
function-calling mode. Verification must include a Chat answer with an actual tool call
and a source citation, not just successful connection registration.

Rollback: remove the `axle-rag` connection in Chat Admin → Tool Servers and revert the
network opt-ins. Disabling network reachability stops calls even if the connection remains.


RAG API 0.4.5 also binds the derived Chat reader token to tenant-approved rows.
It rejects caller-supplied `access.all`, `access.sites`, `access_all`, and
`access_site` scopes for that credential, and omits those arguments from the tool
schema. Chat has no trusted Microsoft person identity. Restricted Workspace
retrieval remains the governed rag-mcp person-scope path using its server credential;
registering Chat must not turn a model-supplied site list into an access grant.

## Hub chat database backup (pg_dump, daily)

The **hub's** chat (Threads) database — not a tenant Chat module — is dumped
every day by `CronJob/mattermost-backup` in the chat namespace
(`charts/axle-hub` `chat.backup`). The dump is a plain-SQL gzipped `pg_dump
--no-owner --no-privileges` taken read-only (`PGOPTIONS=-c
default_transaction_read_only=on`) from the same DSN the Mattermost Deployment
uses (`Secret/hub-chat-db` key `MM_CONFIG`, through `secretKeyRef` only; the
script never echoes it). That is exactly the format `files/chat/restore.sh`
reads, so `chat.restore.fromObject` can replay any dump this Job produced.

Each run writes `gs://<bucket_prefix>-hub-chat-backups/chat/<hubSlug>/<yyyymmddThhmmssZ>.sql.gz`
plus a `.sha256` sidecar and verifies the dump before uploading it: a non-empty
gzip stream that carries the `-- PostgreSQL database dump` header and the
`-- PostgreSQL database dump complete` footer (the same checks `restore.sh
--verify-only` applies). The Job's identity (`hub-chat-backup@`, Workload
Identity on KSA `chat-backup`) holds `roles/storage.objectCreator` on that one
bucket only — it can upload, never read or delete — so verification happens on
the dump, not by downloading the object back.

### Enable (operator steps after the merge)

The Terraform and the fleet values are two separate steps, in this order:

1. `terraform apply` in the installation's GCP environment root (the hub-admin
   skill `docs/skills/hub-admin/terraform-apply/SKILL.md`). This repository
   ships `terraform/gcp/modules/` and does not contain that environment root.
   This creates the `<prefix>-hub-chat-backups` bucket (CMEK, uniform access, public access
   prevention enforced, 365-day retention — `is_locked = false` on purpose:
   locking is irreversible and is Casey's call), its CMEK, the `hub-chat-backup@`
   GSA with objectCreator on that bucket only, and the Workload Identity binding
   for KSA `chat-backup`. Note the new e-mail: `terraform output
   hub_chat_backup_email`.
2. Fleet `hub/values.yaml`: set `chat.backup.enabled: true`,
   `chat.backup.bucket` to the `chat-backups` entry of `terraform output
   hub_bucket_names`, `chat.backup.serviceAccountName: chat-backup` (the name
   the Workload Identity binding expects), and `chat.backup.gsaEmail` to the
   `hub_chat_backup_email` output.

The CronJob runs at 03:30 UTC (`concurrencyPolicy: Forbid`, 30-minute deadline,
one retry). Roll back by reverting the fleet PR; the bucket and the GSA are
harmless when unused.

### Verify

After the first scheduled run (or `kubectl -n <chat.namespace> create job
--from=cronjob/mattermost-backup chat-backup-manual` to trigger one), check the
Job log for `backup complete: gs://...sql.gz (N bytes, sha256 ...)`. Then, from
an identity that can read the bucket (the Terraform apply identity, or the
workstation):

```sh
gcloud storage ls "gs://<prefix>-hub-chat-backups/chat/hub/" | tail
gcloud storage cp "gs://<prefix>-hub-chat-backups/chat/hub/<latest>.sql.gz" - \
  | gunzip -c | tail -n 20     # must end: -- PostgreSQL database dump complete
gcloud storage cat "gs://<prefix>-hub-chat-backups/chat/hub/<latest>.sql.gz.sha256"
```

The downloaded object's `sha256sum` must match the sidecar. A failed run leaves
no object (the checks run before the upload), so a green Job plus a listed
object is a complete backup.

**TODO(hub-admin read):** this environment has no hub-admin group for bucket
IAM, so no human read grant is created here. Until one exists, verification and
restores read the bucket through the Terraform apply identity
(`terraform@` holds `roles/storage.admin`). When a hub-admin group exists, grant
it `roles/storage.objectViewer` on the chat-backups bucket through the existing
pattern instead.

### Restore

Point `chat.restore.fromObject` (fleet `hub/values.yaml`) at the object:
`gs://<prefix>-hub-chat-backups/chat/hub/<timestamp>.sql.gz`. The restore hook
(Sync hook, wave -2) drops and recreates the public schema, replays the dump, and
checks the `.sha256` sidecar — see `docs/runbooks/tenant-migration.md` for the
full cutover, including the OpenID re-linking step and rolling the server
Deployment afterwards. Leave `fromObject` set until the restore has run once,
then unset it.

### Known gap: attachments are not in the dump

Mattermost runs with the local file store (`FileSettings.DriverName=local`,
`/mattermost/data` on the data PVC), and `pg_dump` covers only the database:
post metadata and `FileIds` point at files on the PVC that no backup holds. A
restore therefore brings back threads whose attachments are missing until an
attachment copy (PVC snapshot or a move of the file store to the bucket) exists.
**CA3 must not delete threads with `FileIds` until an attachment backup ships.**

