# Hub Chat (Open WebUI) install and operations runbook

Hub Chat runs the `module-open-webui` chart (`modules/open-webui/chart`) in the `hub` namespace with `hub.enabled: true` as the front door to the Hub Admin Assistant queue (`docs/prd/haa-chat-front-door-prd.md`). It follows the same hub-namespace install pattern as `hub-boards` (`fleet-template/bootstrap/hub-boards.yaml`).

## What the hub profile enforces

When `hub.enabled: true` is set on `module-open-webui`:

- **Realm and access control:** OIDC authenticates against the `hub` Keycloak realm (`sso.realm: hub`). Sign-in is restricted to members of `hub-admins` (`OAUTH_ROLES_CLAIM=groups`, `OAUTH_ALLOWED_ROLES=hub-admins`), and `DEFAULT_USER_ROLE=pending` fails closed if a token carries no matching group.
- **Persistent Chat admin role (Spike S1 check 4):** The managed `hub-chat-admins` realm group maps to Open WebUI's `admin` role (`OAUTH_ADMIN_ROLES=hub-chat-admins`) so Chat admin status persists across OIDC sign-ins instead of being reset on re-login.
- **No model provider connections (PRD F14, F22):** `ENABLE_OPENAI_API=false`, `ENABLE_OLLAMA_API=false`, `ENABLE_DIRECT_CONNECTIONS=false`, and `BYPASS_MODEL_ACCESS_CONTROL=false`. `agents.enabled` and `rag.enabled` are rejected at render time, `OPENWEBUI_LLM_KEY` is not synced, and the PostSync verify job skips the LiteLLM model-list check (`CHECK_MODELS=false`).
- **Network isolation:** Egress admits only `control-api` in `platform` (for the Hub Admin Assistant Pipe), Keycloak, and Postgres. No LiteLLM egress and no internet egress are rendered. The matching `control-api` ingress `NetworkPolicy` (`<release>-ingress-control-api-hub-chat`) renders in `charts/axle-hub` only when both `assistantQueue.enabled` and `assistantQueue.doors.openwebui.enabled` are `true`.
- **F22 and N15 hardening on every start:** `ENABLE_PERSISTENT_CONFIG=false` and `ENABLE_OAUTH_PERSISTENT_CONFIG=false` apply every switch from the environment on every container start:
  - Background task model calls off (`ENABLE_TITLE_GENERATION`, `ENABLE_TAGS_GENERATION`, `ENABLE_FOLLOW_UP_GENERATION`, `ENABLE_AUTOCOMPLETE_GENERATION`, `ENABLE_SEARCH_QUERY_GENERATION`, `ENABLE_RETRIEVAL_QUERY_GENERATION`, `ENABLE_VOICE_MODE_PROMPT` all `false`).
  - Auxiliary features, sharing, export, rating, and cross-user admin chat access off (`ENABLE_EVALUATION_ARENA_MODELS`, `ENABLE_NOTES`, `ENABLE_AUTOMATIONS`, `ENABLE_MEMORIES`, `ENABLE_CODE_EXECUTION`, `ENABLE_CODE_INTERPRETER`, `ENABLE_COMMUNITY_SHARING`, `ENABLE_MESSAGE_RATING`, `ENABLE_ADMIN_EXPORT`, `ENABLE_ADMIN_CHAT_ACCESS`, `ENABLE_CHANNELS`, and the corresponding `USER_PERMISSIONS_CHAT_*` / `USER_PERMISSIONS_FEATURES_*` flags all `false`).
  - File extraction and embedding bypassed (`BYPASS_EMBEDDING_AND_RETRIEVAL=true`, `CONTENT_EXTRACTION_ENGINE=""`, `RAG_EMBEDDING_ENGINE=""`, `OFFLINE_MODE=true`, `HF_HUB_OFFLINE=1`).
  - Session lifetime bounded (`JWT_EXPIRES_IN` defaults to `12h` and is rejected if greater than `hub.maxSessionSeconds`, default `43200` seconds = hub realm `ssoSessionIdleTimeout`).
  - SSO auto-redirect and unified logout: `sso.autoRedirect` defaults to `true` in the hub profile (`OAUTH_AUTO_REDIRECT=true`) so launching Hub Chat from Hub Pulse reuses the active Keycloak SSO session without a second sign-in prompt (`#96`). `ENABLE_OAUTH_BACKCHANNEL_LOGOUT=true` ends the Chat session when Keycloak logs the SSO session out. Hub Chat sign-out defaults `WEBUI_AUTH_SIGNOUT_REDIRECT_URL` to `<hub.pulsePublicUrl>/api/auth/federated-logout`, which clears the Pulse Auth.js cookies and then ends the Keycloak session with `id_token_hint`, returning to Pulse `/auth/signin`. `hub.signOutRedirectUrl` remains an explicit override.
- **Frame ancestors:** `CONTENT_SECURITY_POLICY` is set to `frame-ancestors 'self'` plus any `https://` origins listed in `hub.frameAncestors` (for example the hub Pulse origin).

## Operator prerequisites (human steps)

Each hub that adopts Hub Chat performs these steps in its own cloud account and fleet repository:

1. **Hostname, DNS, and TLS:** Choose `<chat-hostname>` under `<hub-domain>`, create the DNS record pointing at the shared hub edge, and ensure the hub Gateway listener/certificate covers `<chat-hostname>`.
2. **Database:** Provision database `openwebui_hub` and role `openwebui_hub` on the hub PostgreSQL server (matching `database.namePrefix: openwebui` and `tenant.slug: hub`).
3. **Platform secrets:** Create the following secrets in the platform secret store (synced into namespace `hub` through `ClusterSecretStore` `axle-platform` with prefix `platform--hub-chat--`):
   - `platform--hub-chat--OPENWEBUI_DB_PASSWORD` (the `openwebui_hub` role password)
   - `platform--hub-chat--OPENWEBUI_SECRET_KEY` (random 32+ byte hex session signing key)

   Do **not** create `OPENWEBUI_LLM_KEY` for Hub Chat; the hub profile does not use LiteLLM.
4. **Workload Identity (if backups are enabled):** Bind the `hub/module-open-webui` ServiceAccount to a cloud identity with object write access to the hub backup bucket/container only, and set `tenant.gsaEmail` (GCP) or `tenant.azure.clientId` (Azure) in `bootstrap/values/hub-chat.yaml`.
5. **Hub Keycloak realm client and admin group (`charts/axle-hub` values):**
   - Add `hub-chat-admins` to `keycloak.realmBootstrap.hubRealm.groups` (also converged automatically when `assistantQueue.enabled` and `assistantQueue.doors.openwebui.enabled` are `true`).
   - Add the confidential `hub-chat` client to `keycloak.realmBootstrap.hubRealm.clients`:

     ```yaml
     keycloak:
       realmBootstrap:
         hubRealm:
           groups:
             - hub-chat-admins
           clients:
             - clientId: hub-chat
               secretName: keycloak-client-hub-chat
               namespace: hub
               customAudiences:
                 - assistant-openwebui
               includeAmr: true
               redirectUris:
                 - https://<chat-hostname>/oauth/oidc/callback
               webOrigins:
                 - https://<chat-hostname>
               backchannelLogoutUrl: http://open-webui.hub.svc.cluster.local:8080/oauth/backchannel-logout
               backchannelLogoutSessionRequired: true
     ```

   - **Back-channel logout:** When `assistantQueue.enabled: true` and `assistantQueue.doors.openwebui.enabled: true`, `charts/axle-hub` automatically defaults `backchannelLogoutUrl` on the `hub-chat` client to `http://open-webui.<chat.namespace>.svc.cluster.local:<port>/oauth/backchannel-logout` (with `backchannelLogoutSessionRequired: true`). `<port>` is `assistantQueue.doors.openwebui.port`, default `8080`. Set `modules/open-webui` `openWebui.port` to the same value; changing only one of those ports leaves Keycloak posting to a port the Chat Service does not serve. The Keycloak egress NetworkPolicy uses the hub door port. An explicit `backchannelLogoutUrl` must equal that default URL; a different host or port fails render because Keycloak could not reach it through the egress policy. Pulse itself ends its Auth.js session on Chat sign-out through `/api/auth/federated-logout`; it does not need a Pulse back-channel logout URL for that flow.
   - **Audience (PRD N13):** `customAudiences` must name the Open WebUI door's own audience (for example `assistant-openwebui`) and **never** `control-api`. The realm bootstrap template fails closed if `control-api` is configured on the Hub Chat client.
   - **MFA claim (`amr`, Spike S1 check 1):** `includeAmr: true` attaches `oidc-amr-mapper` so access tokens include the `amr` claim accepted by MFA-enforcing Control API. The `operator-otp` and `broker-otp` flows configure `default.reference.value` (`otp`) and `default.reference.maxAge` (`86400`) so `amr` survives SSO session reuse and token refreshes.
   - **First sign-in and Chat admin membership (PRD N15, Spike S1 check 4):** Open WebUI promotes the very first user who signs in to `admin`, and on subsequent sign-ins `ENABLE_OAUTH_ROLE_MANAGEMENT=true` enforces role membership from `groups`. Before opening Hub Chat to other hub admins, decide which hub admin(s) manage the Hub Chat Pipe function, add those users to **both** `hub-admins` and `hub-chat-admins` in the `hub` realm, and have one of them complete the first sign-in.
6. **Enable the Open WebUI door on `charts/axle-hub`:**
   - Set `assistantQueue.enabled: true` and `assistantQueue.doors.openwebui` (`enabled: true`, `clientId: hub-chat`, `audience: assistant-openwebui`, `responders: [...]`), and list the hub's dedicated assistant account in `assistantQueue.assistantAccounts` (PRD N12).
   - Sync the `hub` Application so the realm bootstrap Job creates `Secret/keycloak-client-hub-chat` in namespace `hub`, converges `hub-chat-admins`, and applies `NetworkPolicy/<release>-ingress-control-api-hub-chat`.
7. **Deploy the `hub-chat` Application:**
   - Copy `fleet-template/bootstrap/hub-chat.yaml` and `fleet-template/bootstrap/values/hub-chat.yaml` into the fleet repository.
   - Fill in `module.hostname` (`<chat-hostname>`), `hub.pulsePublicUrl` (`https://<pulse-host>`), `hub.frameAncestors` (`["https://<pulse-origin>"]` if embedded in hub Pulse), `platform.keycloak.url`, `database.host` (and `database.sslCa` on Azure), `network.database`, `network.keycloak`, `sidecar.backupBucket`, and `tools.image`. `hub.pulsePublicUrl` is operator-supplied, the same way `module.hostname` is: the chart fails closed in hub mode when it is empty and `hub.signOutRedirectUrl` is unset.
   - Uncomment and pin `spec.sources` in `bootstrap/hub-chat.yaml` to the release's `module-open-webui` chart version.
   - Add `bootstrap/hub-chat.yaml#sources` to `generated.blocks` in `.axle-fleet.yaml` so the block is part of the fleet's generated set. Adopt-release also rewrites a pinned `sources` block in any `bootstrap/*.yaml` that is not listed there; it leaves a commented-out block as it is. The fleet generator copies `bootstrap/hub-chat.yaml` with the sources block commented out, and enabling the Open WebUI door does not add `bootstrap/hub-chat.yaml#sources` to `generated.blocks`.
   - Merge the fleet PR and wait for Argo CD to sync `hub-chat`.

## Verification

1. **PostSync verify hook:** Confirm the `module-open-webui-verify` Job succeeds:
   - `GET /health` -> `200` and `GET /health/db` -> `200`
   - `GET /api/config` advertises only the `oidc` provider, with `enable_signup: false` and `enable_login_form: false`
   - Model-list and spoke-agent checks report skipped (`CHECK_MODELS=false`, `CHECK_AGENTS=false`)
2. **Response headers:** Confirm `GET https://<chat-hostname>/` returns `Content-Security-Policy: frame-ancestors 'self' https://<pulse-origin>` (or `frame-ancestors 'self'` when `hub.frameAncestors` is empty).
3. **Sign-in and role persistence:**
   - Sign in as a user in `hub-admins` and `hub-chat-admins`; confirm admin role persists across a sign-out and second sign-in.
   - Sign in as a user in `hub-admins` only (not `hub-chat-admins`); confirm regular `user` role and no access to other users' chats.
   - Confirm a user without `hub-admins` cannot access chat (HTTP 403 or `pending`).
4. **Pipe registration and drift check:** Complete [Pipe registration and drift check](#pipe-registration-and-drift-check) below and confirm `--check` exits `0` (`"ok": true`) with `"drift": []`.
5. **Model subscriptions, primary model, and live turn:** Complete [Model subscriptions, primary models, and failover](#model-subscriptions-primary-models-and-failover) below so at least one subscription under Hub Pulse `/models#hub-assistant` is `ok`, a primary model and failover order are saved, and a test turn in Hub Chat (or embedded in Hub Pulse `/assistant`) completes cleanly.

## Pipe registration and drift check

The Hub Admin Assistant Pipe lives at `modules/open-webui/functions/hub_admin_assistant.py` and is registered into the Hub Chat pod through `tools/assistant/register-chat-pipe.py` (modeled on `tools/rag/register-chat.py`). The script uses the operator's existing `kubectl` identity to mint a 5-minute Open WebUI admin session inside `deploy/open-webui` (namespace `hub`); no credential files are written and no tokens are printed.

Prerequisites before registering:

- At least one user in both `hub-admins` and `hub-chat-admins` has completed the first OIDC sign-in to Hub Chat so Open WebUI has an `admin` account and has synced the `hub-admins` group (`ENABLE_OAUTH_GROUP_MANAGEMENT=true`).

### Pipe drift after a chart upgrade

A chart upgrade ships a new `hub_admin_assistant.py`, but the Pipe that runs is the copy stored in Open WebUI. That copy changes only when something writes it. A stale copy lacks whatever the new chart added. For example, a Pipe from before checkpointed timeout replies shows only the bare "went unanswered" notice when a turn times out.

**Decision: `hub.pipes.enabled` stays `false` in the chart, and a hub that uses the assistant chat sets it to `true`.** Enabling it writes to Open WebUI on every sync: it overwrites the Pipe source and valves, and with `hub.pipes.hubAgents.enabled: false` it deactivates a `hub_agents` Function that someone registered by hand. A chart default must not start doing that to an existing hub on upgrade. So the write stays opt-in, and the read-only report below is on by default in hub mode.

| `hub.pipes.enabled` | What the PostSync Job `module-open-webui-hub-pipes` does on each `hub-chat` sync |
|---|---|
| `true` (recommended for a hub that uses the assistant chat) | Reconciles the Pipes. The installed Pipe follows the chart. Prints `PIPE_RESULT=`. |
| `false` (chart default) | Report only. Sends `GET` requests, writes nothing, and prints one line: `PIPE_DRIFT={"status": ...}`. |

`PIPE_DRIFT` statuses:

| `status` | Meaning | Action |
|---|---|---|
| `current` | The installed `hub_admin_assistant` source equals the bundled source | None |
| `stale` | The installed source differs from the bundled source | Set `hub.pipes.enabled: true`, or run `register-chat-pipe.py --apply` |
| `not_installed` | Open WebUI has no `hub_admin_assistant` Function. Informational: there is nothing to be stale | Register the Pipe if the hub uses the assistant chat |
| `unknown` | The check could not run. `reason` is one of `admin_missing`, `openwebui_not_ready`, `admin_token_error`, `api_error`, `bundled_pipe_unreadable`, `report_timed_out` | Fix the cause and sync again. `unknown` is never a pass |

The line carries `bundled_sha256` and `installed_sha256` as 12-character prefixes and `function_active`. It never carries source, valve values, or tokens. The report compares source only. Valve and model-access drift are checked by `register-chat-pipe.py --check`.

**A stale Pipe does not fail the sync by default.** `hub.pipes.enabled: false` is a supported setting, and failing the PostSync hook would mark every `hub-chat` sync failed on a hub that chose it. The report is a diagnostic. A hub that wants the sync to fail while the Pipe is stale sets `hub.pipes.driftReport.failOnStale: true`. `hub.pipes.driftReport.enabled: false` removes the report Job.

**The report gives up before the Job deadline.** It waits for Open WebUI for at most 145 seconds and gives each read 15 seconds. The whole check stops after 300 seconds, prints `unknown` with `report_timed_out`, and exits 0. The default `hooks.activeDeadlineSeconds` is 900, so an unreachable Open WebUI does not fail the sync. A `hooks.activeDeadlineSeconds` override below about 360 (the 300 seconds plus the time the pod needs to start) can let Kubernetes stop the Job first. That fails the PostSync hook and the sync, whatever `failOnStale` is. Keep the override above that value, or set `hub.pipes.driftReport.enabled: false`.

Where to read the report, and its limits:

- The Job and its pod stay after the sync (`hook-delete-policy: BeforeHookCreation`), so the line is in the pod log until the next `hub-chat` sync replaces the Job, or until the cluster removes the finished pod (node drain or pod garbage collection). The report is the result of the last sync, not a live value.
- With `kubectl`: `kubectl -n hub logs job/module-open-webui-hub-pipes | grep PIPE_DRIFT=`.
- Without `kubectl`: the Hub Admin Assistant reads the same pod log with `diagnostics_logs` ([hub-diagnostics](../skills/hub-admin/hub-diagnostics/SKILL.md#client-drift-after-an-upgrade)).
- A green sync does not mean the Pipe is current. Read the line after each hub upgrade.
- When the log is gone, sync `hub-chat` again or run `register-chat-pipe.py --check`.

### Install or update the Pipe

```bash
python3 tools/assistant/register-chat-pipe.py \
  --kubeconfig <kubeconfig> \
  --namespace hub \
  --apply
```

What `--apply` enforces:

- Installs or updates function `hub_admin_assistant` (`Hub Admin Assistant`) directly from `modules/open-webui/functions/hub_admin_assistant.py` and enables it (`is_active: true`).
- Sets the Pipe valves (`control_api_url`, `door=openwebui`, `sign_in_url`, queue/turn/buffer clocks, and PRD 8.1 conversation limits). Override `--control-api-url` or `--sign-in-url` only if the hub uses non-default values.
- Restricts model `hub_admin_assistant` access grants strictly to read access for the `hub-admins` group (no wildcard `*` grant).
- Disables file text injection (`meta.capabilities.file_context = false`) on the model.
- Reads back function source, active state, valves, model access grants, and `file_context`, and exits non-zero if any drift remains.

### Daily and post-change drift check (PRD N15)

Because an Open WebUI admin can edit function source in the UI and Open WebUI provides no switch to lock function source, run the read-only drift check after install, daily during the pilot, and after any change of `hub-chat-admins` membership:

```bash
python3 tools/assistant/register-chat-pipe.py \
  --kubeconfig <kubeconfig> \
  --namespace hub \
  --check
```

- `--check` (also the default when neither `--apply` nor `--check` is passed) performs only read (`GET`) requests and makes zero mutations.
- It compares the live function source against `modules/open-webui/functions/hub_admin_assistant.py` (by content and SHA-256), plus active state, valves, `hub-admins`-only access grants, and `file_context: false`.
- Exit code `0` (`"ok": true`, `"drift": []`) confirms no drift. Any difference exits non-zero (`1`) and lists the drifted fields in `drift` (`content_drift`, `function_inactive`, `valves_drift`, `access_grants_drift`, `file_context_enabled`, etc.). Investigate unexpected `content_drift` before re-running `--apply`.

## Model subscriptions, primary models, and failover

Hub Chat itself holds no direct model provider connections (`ENABLE_OPENAI_API=false`, `ENABLE_OLLAMA_API=false`, `ENABLE_DIRECT_CONNECTIONS=false`). Every Hub Chat turn is picked up by `axle-assistant` running as `axle-runtime` on the Hub Admin VM (`docs/runbooks/hub-admin-vm.md`) and executed using that runtime's connected AI model subscriptions.

### Primary workflow: Hub Pulse `/models#hub-assistant` (zero terminal)

Use **Hub Pulse `/models#hub-assistant`** as the primary, zero-terminal surface to connect subscriptions, select primary models, and manage failover order for the Hub Admin Assistant (`hub-assistant`). Hub Pulse `/models` unifies **Hub Admin Assistant (`hub-assistant`)**, **Hub Agents (`hub`)**, and **Spokes** in one page, while Hub Pulse `/assistant` embeds Hub Chat alongside a compact live subscription summary bar (active primary subscription, model, failover order, and any active cooldown) linking directly to `/models#hub-assistant`.

- **Access control:** Only signed-in hub-realm **`hub-admin`** users can start or cancel sign-in directives, submit a one-time confirmation code, save a primary model, save failover order, refresh, clear cooldowns, or sign out. Viewers see read-only status with no account emails and no action buttons.
- **Prerequisites:** `axle-assistant.service` is running on the Hub Admin VM with its responder client-credentials secret loaded (`docs/runbooks/hub-admin-vm.md` §5a), so its `model-auth` pull worker polls Control API over outbound HTTPS via `mcp-axle`.

1. **Connect subscriptions:** Open `https://<pulse-origin>/models#hub-assistant` and click **Sign in** on each harness you want enabled:
   - **Cursor Agent** (`cursor/cursor-browser-link`, `browser-link` flow): Open the clickable `https://cursor.com/...` verification link shown in the dialog and complete sign-in in your browser; `axle-assistant` polls to completion and reports `ok`.
   - **Claude Code** (`claude/claude-code-oauth`, `code-paste` flow — only with an approved customer entitlement): Open the clickable `https://claude.ai/...` verification link, copy the one-time confirmation code displayed on the callback page, and paste it into the Hub Pulse dialog. Control API holds the code only in an ephemeral single-read slot (TTL <= 180 s, never logged or audited); `axle-assistant` consumes it once and completes login.
   - **OpenAI Codex** (`openai/openai-device-code`, `device-code` flow): Open the verification URL (`openai.com` / `chatgpt.com`), enter the displayed user code, and wait for state to transition to `ok`.
   - **Google Antigravity** (`antigravity/antigravity-oauth`, `code-paste` flow — single-admin hubs only): Open the clickable `https://accounts.google.com/...` verification link, copy the confirmation code, and paste it into the Hub Pulse dialog. Do not pool an individual Antigravity subscription across multiple hub admins (Google Antigravity Additional Terms §6(c)); multi-admin hubs must configure `agy` with `{"modelProvider": "gemini"}` + `GEMINI_API_KEY` or an approved Enterprise license.
2. **Choose primary model per subscription:** Once a subscription reaches `ok`, `axle-assistant` reports available models for that CLI (with safe curated fallbacks when a CLI has no list subcommand). Pick the desired model in that row's **Primary model** dropdown and click **Save** (`POST /api/tenants/hub-assistant/model-auth/default-model/save`). `axle-assistant` applies `--model <id>` dynamically on the next turn without editing VM config or restarting the service.
3. **Order and save failover priority:** Use **Up / Down** to order connected subscriptions (for example, `Claude Code` -> `Cursor Agent` -> `Codex` -> `Google Antigravity`) and click **Save failover order** (`PUT /api/tenants/hub-assistant/model-auth/failover`). When `#1` enters a quota/429 cooldown, `axle-assistant` fails over automatically to `#2` on the next turn while `/models#hub-assistant` and `/assistant` display the live cooldown countdown. Use **Refresh**, **Clear cooldown**, or **Sign out** on any row as needed.
4. **Token safety:** OAuth access and refresh tokens remain strictly inside `/home/axle-runtime` on the Hub Admin VM and never enter Control API, PostgreSQL, or Pulse. Verification URLs are restricted to the Control API host allowlist (`cursor.com`, `claude.ai`, `anthropic.com`, `openai.com`, `chatgpt.com`, `accounts.google.com`).

### Hub gateway and spoke gateways

`/models#hub` and `/models#spokes` are different gateways. The primary-model control names the gateway it will change. Saving on **Hub Agents** writes only `hub/agents-values.yaml` for the hub gateway. Saving on a **spoke** writes that spoke's `spokes/<slug>/values.yaml` and adds the OpenAI or xAI subscription hosts to that spoke's egress allowlist when they are missing. Those hosts are the same names the hub already allows (`openai.com`, `chatgpt.com`, `x.ai`). The generated pull request title and body name the gateway. A spoke is never updated by saving the hub, and a hub credential is never copied onto a spoke.

If the chosen gateway has no working sign-in for that provider, Save is refused. The gateway would otherwise stay on the LiteLLM `default` alias. Sign in on that gateway first, then save the model.

### CLI fallback and troubleshooting reference

If Hub Pulse is unreachable, a subscription sign-in directive stalls, or you need to inspect the runtime directly on the Hub Admin VM (`tart exec -it <vm> bash -l`), check the poller service first and fall back to signing in strictly as `axle-runtime`:

```bash
# Check poller health and model-auth pull worker logs (never prints tokens or codes)
sudo systemctl status axle-assistant.service
sudo journalctl -u axle-assistant.service -n 100 --no-pager

# Fallback manual subscription sign-ins as axle-runtime (only when Pulse /models#hub-assistant is unavailable)
sudo -u axle-runtime -H cursor-agent login
sudo -u axle-runtime -H codex login --device-auth
sudo -u axle-runtime -H claude auth login --claudeai   # approved customer entitlement only
sudo -u axle-runtime -H agy acp --login                # single-admin hub only
```

For full VM commissioning, Axle MCP OAuth sign-in as the dedicated assistant account, and the opt-in Keycloak `deviceFlow: true` setting for future CLI MCP clients, see hub-admin-vm.md.

## Optional: chatting with in-cluster Hub Agents

Hub Chat can optionally expose allowlisted in-cluster hub personas (for example `main` / Hub Main) alongside `Hub Admin Assistant` in the Open WebUI model selector. Turns stay strictly Control API–brokered (`Open WebUI hub_agents Pipe -> control-api -> hub sidecar :9090 -> loopback gateway RPC`), preserving every Hub Chat security invariant:

- `ENABLE_OPENAI_API=false`, `agents.enabled=false`, and egress limited to `control-api`, Keycloak, and Postgres. No `GATEWAY_AUTH_TOKEN` enters Hub Chat.
- Every turn verifies the admin's `hub-chat` OIDC access token (`hub` realm, `hub-admins`, `amr` MFA, door `clientId` and `audience`, never `control-api`, `assistantAccounts` refused — PRD N12/N13).
- Sessions are isolated per admin and chat (`agent:<persona>:hubchat:<sha256(sub)>:<sha256(chatId)>`), turns run with `deliver: false` and `disableMessageTool: true` (no Mattermost/Teams/HAA feedback loops), and `audit_events` logs metadata only (no message or reply text — PRD N3).

### Enable Hub Agents in Hub Chat

Both flags default to `false`. Enable them in one fleet PR:

1. In `hub/agents-values.yaml` (`charts/axle-spoke` hub mode), enable the hub sidecar streaming endpoint (fails render on non-hub spokes):

   ```yaml
   sidecar:
     hubChat:
       enabled: true
   ```

2. In `hub/values.yaml` (`charts/axle-hub`), opt into `hubAgents` under `assistantQueue.doors.openwebui` with an explicit persona allowlist (intersected server-side with active `hub-agent` tokens):

   ```yaml
   assistantQueue:
     doors:
       openwebui:
         enabled: true
         clientId: hub-chat
         audience: assistant-openwebui
         responders: [...]
         hubAgents:
           enabled: true
           personas:
             - id: main
               name: Hub Main
               description: Hub coordinator agent
           limits:
             turnsPerMinute: 12
             turnsPerDay: 200
             maxTurnSeconds: 600
   ```

3. **Register & reconcile the Pipes (zero-terminal GitOps, recommended):** In `bootstrap/values/hub-chat.yaml`, enable `hub.pipes` so `module-open-webui` reconciles `hub_admin_assistant` and `hub_agents` automatically on every Argo CD sync via the in-cluster PostSync Job `module-open-webui-hub-pipes` (digest-pinned Open WebUI image, `automountServiceAccountToken: false`, read-only root, zero `kubectl`/VM access):

   ```yaml
   hub:
     pipes:
       enabled: true
       hubAgents:
         enabled: true
         personas:
           - id: main
             name: Hub Main
             description: Hub coordinator agent
   ```

   Sync `hub`, `hub-agents`, and `hub-chat`. Because `module-open-webui-hub-pipes` is backed by a regular synced ConfigMap, editing `hub.pipes.*` or upgrading the chart automatically marks `hub-chat` `OutOfSync` and runs the PostSync Job (`argocd.argoproj.io/sync-wave: "1"`). On a fresh hub before any admin has signed in via Keycloak, the Job logs a deferred notice and exits `0` (set `hub.pipes.requireAdmin: true` to fail instead); re-sync `hub-chat` once after the first admin login.

   **Manual CLI alternative (or out-of-band drift check):** You can also install or drift-check both Pipes directly with `tools/assistant/register-chat-pipe.py`:

   ```bash
   python3 tools/assistant/register-chat-pipe.py \
     --kubeconfig <kubeconfig> \
     --namespace hub \
     --hub-agents-values hub/values.yaml \
     --apply

   python3 tools/assistant/register-chat-pipe.py \
     --kubeconfig <kubeconfig> \
     --namespace hub \
     --hub-agents-values hub/values.yaml \
     --check
   ```

   Both paths share the same reconciler (`modules/open-webui/functions/reconcile_pipes.py`): they register `hub_admin_assistant.py` and `hub_agents.py`, set their valves, tag every allowlisted `hub_agents.<persona>` model `hub-agent`, restrict `access_grants` strictly to `hub-admins`, set `file_context: false`, and deactivate any stale `hub_agents.*` models removed from the allowlist. `--check` verifies both Pipes with zero mutations and flags any shadow-installed `hub_agents` function when disabled.

## Optional: opt-in resumable Codex sessions for saved chats

By default, Hub Chat turns run through `axle-assistant` with `codex exec --ephemeral` and bounded history replay (up to 20 prior messages, 32,000 total characters, 8,000 characters per message). Operators who want long saved Open WebUI chats to preserve Codex context and scratch workspace state past the 20-message carryover window can opt into durable resumable Codex sessions on the Hub Admin VM (`tools/axle-assistant/guides/codex.md#opt-in-resumable-sessions-for-saved-hub-chat-turns`).

This mode is **disabled by default** (`codexResumableSessions.enabled: false`). Claude Code resumable session support is tracked separately after Codex validation.

### Enable on the responder (`axle-assistant`)

In the responder's `config.json` on the Hub Admin VM, add:

```json
"codexResumableSessions": {
  "enabled": true,
  "storeDir": "/var/lib/axle-assistant/codex-sessions",
  "ttlSeconds": 604800,
  "maxSessions": 64
}
```

Then restart `axle-assistant.service`. No Hub Chat chart or Control API database schema changes are required.

### Retention, isolation, and security invariants

- **Verified `(operator, chatId)` binding:** Control API computes opaque SHA-256 session keys (`operatorKey`, `chatKey`, `sessionKey`) from the verified hub-realm OIDC principal and saved Open WebUI `conversationId` — never from prompt text or client display metadata. Another chat or another authorized hub admin cannot resume, retrieve, or overwrite an existing Codex thread.
- **Per-session workspace and `CODEX_HOME` isolation:** Each session thread lives in its own `0700` slot under `storeDir/sessions/<slotId>/` with an isolated `workspace/` (seeded only with `AGENTS.md` and `prompt.md`) and isolated `codex-home/`. Transient `auth.json`, `.credentials.json`, `credentials.json`, and `config.toml` are written with `0600` only during turn execution and deleted immediately when Codex exits so zero provider credentials or MCP tokens remain at rest in the session store.
- **Minimal, secret-free metadata and diagnostics:** `storeDir/index.json` (`0600`) and poller logs record only opaque hashes, IDs, counts, and timestamps — never prompt text, reply text, OAuth tokens, bearer tokens, or email addresses.
- **Transcript retention bounds:** Local Codex thread state expires after `ttlSeconds` (default 7 days / `604800`s, configurable `60..7776000`) and is capped at `maxSessions` (default `64`, configurable `1..1000`) with LRU eviction deleting both index entries and slot directories. Open WebUI continues to manage its own saved chat transcript retention independently.
- **Reauthorization on every turn:** Every resumed turn still verifies the caller's hub-realm OIDC JWT (role, MFA `amr`, door client/audience), mints a fresh per-turn row-scoped Ed25519 JWT (when `restrictedSession` is enabled), re-checks `GET /me`, keeps `--sandbox read-only`, and enforces all tool/policy denials.
- **Concurrency, retries, and fork safety:** Concurrent turns for the same `(operator, chatId)` serialize head-of-line (never running overlapping `codex exec resume` calls on the same thread). Retried turn IDs and input fingerprints are deduplicated so the same input is never executed twice. Chat forks (edited/rewound/branched history or new chat ID) never overwrite or mutate the source thread; they allocate a fresh isolated thread and workspace and surface a `Session notice:` in Hub Chat.
- **Clipping and recovery notices in Hub Chat:** When a pasted user message or carried-over history exceeds the Pipe or Control API envelope limits, or when a prior Codex session cannot be resumed (missing, expired, corrupt, or failed resume -> clean fallback to a fresh thread with bounded replay), Hub Chat surfaces a concise, secret-free user-facing notice in status and in the turn reply. Long-running work that outlasts one browser turn remains in the existing Planka card and coding runner workflow.

### Progress and subagent event visibility

Without changing Codex execution or approval policy and without turning the Open WebUI Pipe (`hub_admin_assistant.py`) into a second agent loop:

- **Can be surfaced via existing `assistant_progress`:** coarse turn lifecycle milestones, high-level plan/todo step labels, sanitized MCP tool names (no arguments/payloads), high-level Codex subagent lifecycle progress (started/completed role or count), and secret-free `Session notice:` updates. Synthesized subagent results are delivered by the main session inside its single terminal `assistant_reply`.
- **Must not be surfaced or relaxed:** raw `reasoning` output, shell command stdout/stderr, file diffs, raw tool arguments/results, or provider/auth diagnostics. Subagents never bypass `--sandbox read-only`, row-scoped JWT write caps, or Control API authorization checks.

## Rollback

- **Disable opt-in resumable Codex sessions (keep Hub Chat running):** Set `"codexResumableSessions": false` (or remove the block) in `axle-assistant` `config.json` and restart `axle-assistant.service`. Turns immediately revert to `codex exec --ephemeral` with bounded replay; optionally delete `<storeDir>` on the Hub Admin VM to purge local thread caches without affecting Open WebUI saved chats.

- **Disable Hub Agents only (keep Hub Admin Assistant running):** Set `assistantQueue.doors.openwebui.hubAgents.enabled: false` in `hub/values.yaml`, `sidecar.hubChat.enabled: false` in `hub/agents-values.yaml`, and (when using `hub.pipes`) `hub.pipes.hubAgents.enabled: false` in `bootstrap/values/hub-chat.yaml`, then sync (`hub.pipes.hubAgents.prune` defaults to `true` so the PostSync Job automatically hides `hub_agents.*`). If managing Pipes manually, run `register-chat-pipe.py --kubeconfig <kubeconfig> --namespace hub --prune-hub-agents --apply`.
- **Stop new turns immediately (keep Hub Chat running):** Set `assistantQueue.doors.openwebui.enabled: false` in the hub values and sync `hub`. Control API removes the ingress `NetworkPolicy` and answers `404` on turn creation.
- **Scale Hub Chat down while retaining data:** Set `module.enabled: false` in `bootstrap/values/hub-chat.yaml` and sync `hub-chat` (scales Deployment to `0` and removes the `HTTPRoute`; PVC, database, and secrets stay).
- **Remove Hub Chat from the hub:** Remove `bootstrap/hub-chat.yaml` from the fleet repository and sync the root Application. Follow the module uninstall flow (`module.state: uninstall` with `module.retainDataUntil`) if data retention tracking is required.
