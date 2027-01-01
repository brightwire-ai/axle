# Runbook: LiteLLM (`llm-proxy`) for the hub agents

Owner: Miguel — Model Ops (`modelops`), with Carlos approving within bounds. Design and decisions:
`docs/plan/llm-proxy-management-plan.md`; program: `docs/plan/hub-agent-capabilities-plan.md`. Every call below is
`control_api_request` with your own token; quote record ids (audit, request, runner) in card comments. Nothing here
needs a shell, kubectl or a secret value; if a step seems to, it is a human step (section 6).

## 1. What you can see

| Call | Tells you | Scope |
|---|---|---|
| `GET /api/llm-proxy/health` | proxy ready / live | `llmproxy:read` (or `cost:read`, `directives:diagnostic`) |
| `GET /api/llm-proxy/models` | the catalog the proxy serves: name, provider, upstream model, costs, limits, `inAllowlist`, `tenantVisible` | same |
| `GET /api/llm-proxy/allowlist` | the `default` tier as read from fleet `main` (`policies/model-allowlist.yaml`), with the file sha | same |
| `GET /api/llm-proxy/keys` | every virtual key by alias: models, budget, spend, expiry, whether it is **managed** (`tenant-*`, `hub-agents`) and its **drift** against the allowlist; never the key itself | same |
| `POST /api/llm-proxy/reconcile {"dryRun": true}` / `{}` | what the allowlist would change on the managed keys / apply it | `llmproxy:reconcile` (Model Ops; older `policy:propose`) |
| `POST /api/llm-proxy/probe {"model": "<name>"}` | one-token completion through the proxy; the answer is the verdict | same |
| `POST /api/llm-proxy/preflight {"aliases": ["<name>"]}` / `{"dryRun": true}` | named aliases, or with `{}` only aliases that have a fallback chain: plan and cost, then a fail-closed adoption verdict | same |
| `GET /api/diagnostics/argocd/applications?name=llm-proxy` | Argo CD sync and health of the proxy Application, last operation message | `diagnostics:read` |
| `GET /api/diagnostics/namespaces/platform/pods` and `.../pods/{pod}/logs?tailLines=200` | the proxy pods, restarts, last-state reasons, redacted logs (audited) | `diagnostics:read` |

## 2. Adding a model

1. **Catalog entry**: brief a runner (fleet repo) to add the `model_name` block to `proxy_config.model_list` in
   `llm/models.yaml`: `litellm_params.model` (`<provider>/<upstream id>`), the provider's cost per token
   and token limits under `model_info`, `tenant_visible: false` when tenants must not see it. Copy the shape of a
   neighbouring entry of the same provider. Cite the provider's model page in the PR body.
2. **Allowlist** (only if tenants may call it): add the name to `models.default` in `policies/model-allowlist.yaml`
   in the same PR.
3. **New provider?** Stop: `platform--llm-proxy--<PROVIDER>_API_KEY` must exist first and the `llm-proxy-providers`
   list in the hub chart must name it. File `POST /api/tenants/hub/requests {kind: support, summary: "provider key
   for <provider>", payload: {secret: "platform--llm-proxy--<PROVIDER>_API_KEY", models: [...]}}` and wait for a human.
4. **Merge**: Gabriela reviews. A new model using an existing provider is class B and eligible for the depth-0
   model-catalog-add delegation. New providers, edits and removals require the core review path. Comment the PR link
   on your card.
5. **Sync**: within a few minutes `GET /api/diagnostics/argocd/applications?name=llm-proxy` shows `Synced` /
   `Healthy` and `GET /api/llm-proxy/models` lists the model. If not, section 4.
6. **Reconcile the keys**: `POST /api/llm-proxy/reconcile {"dryRun": true}` lists the managed keys where the model is
   `missing`. The automatic loop applies it within five minutes; if the loop is unhealthy, use
   `POST /api/llm-proxy/reconcile {}` to apply it and quote the `llmproxy.reconciled` audit id.
7. **Preflight**: for a new model, `POST /api/llm-proxy/preflight {"aliases": ["<name>"], "dryRun": true}` to see
   the plan and cost, then the same call without `dryRun`. `{}` checks only aliases that have a fallback chain, so
   a chainless model must be named. Also name any alias whose chain should include the new model. Adopt only on
   `adoptable: true`. `degraded`, `fail` and `unknown` block adoption.
8. **Probe**: `POST /api/llm-proxy/probe {"model": "<name>"}` -> `ok: true, latencyMs`. A failure names the upstream
   status; section 4.
9. **Report**: card comment with PR, Application state, reconcile id, preflight verdict, probe result. The product wiki page follows
   from `wiki-upkeep`.

Removing a model is the same PR in reverse; the reconcile shows it as `extra` on the keys and removes it.

## 3. Configuring the proxy

Router mode (`ROUTER_MODE` off / shadow / live), tiers, budget clamp, timeouts, replicas and the callbacks are values in
`bootstrap/values/llm-proxy.yaml` (`envVars`, `proxy_config.litellm_settings`, `resources`): PR, human merge, Argo
sync, `GET /api/llm-proxy/health`. Router design and modes: `docs/prd/auto-router-prd.md`, `services/llm-proxy-hooks/README.md`.
Never propose `store_prompts_in_spend_logs: true` (PRD 16) or a change to `general_settings.master_key`.

## 4. Troubleshooting

| Symptom | Read | Do |
|---|---|---|
| A tenant's persona gets "model not found" or 401 for a model | `GET /api/llm-proxy/keys` -> `tenant-<slug>` drift | `reconcile {dryRun}` then apply. If the model is not in the allowlist at all, section 2 |
| `probe` fails for one model | `probe` error, `GET /api/llm-proxy/models` (provider, upstream) | provider auth or quota: llm-proxy pod logs; a missing provider key is a human step (section 6). Wrong upstream id: fix the catalog entry by PR |
| Proxy not ready | `GET /api/llm-proxy/health`; `GET /api/diagnostics/namespaces/platform/pods`, `.../events` | Read the pod's `lastState` and the Application's operation message. A platform pod restart is a human step; tell a human with the ids |
| Argo `OutOfSync` or `Degraded` after a values PR | `GET /api/diagnostics/argocd/applications?name=llm-proxy` (`operation.message`, `resources`) | Usually a values typo: propose the fix PR; do not ask for a manual sync |
| `budget.alert` / `budget.exceeded` on a tenant | audit stream; `GET /api/tenants/{slug}/spend` when enabled | a raise is a `budget` request within `policies/delegation.yaml`; the key's `max_budget` follows the fleet value once LP08 ships (until then a human updates the key) |
| A key has no alias or is not managed | `GET /api/llm-proxy/keys` | leave it; report it. The reconciler never touches unmanaged or `reviewer` keys |

## 5. Bounds

The reconciler applies only the `default` tier to `tenant-*` and `hub-agents`; it never touches `reviewer`, never blanks
a key, never changes budgets (until LP08), and audits every change. `probe` is rate-limited per persona and costs one
token. A preflight spends at most 20 one-token completions, charged up front against the per-actor probe hour. It is
never retried and never truncated. Each preflight request disables proxy fallbacks and retries; a 2xx served by a
fallback is a fail. You cannot read or mint keys' values; you cannot restart platform pods; you cannot change provider keys.

## 6. Human steps (file a `support` request on `hub`, or comment the Human Review card)

Provider API keys and the master key (Secret Manager), the Control API admin key (`platform--control-api--LITELLM_ADMIN_KEY`;
a fleet-template install mints it in `tools/install/hub-keys.sh` as LiteLLM user `axle-control-api`, role `proxy_admin`),
core-path merges (`bootstrap/**`, `policies/**` until O-LP2), platform pod restarts, proxy chart pin bumps.
