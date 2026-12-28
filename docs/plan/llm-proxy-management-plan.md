# LiteLLM (llm-proxy) management by the hub agents

| Field | Value |
|---|---|
| Status | draft (revised after P0; decision D1 recorded 2026-09-24) |
| Author | Claude Code, the coordinator seat, from Casey's direction of 2026-09-24 ("LiteLLM is fully managed by the hub agents; there needs to be a robust process for adding new models, configuring it, troubleshooting") |
| Reviewer(s) | Gabriela — Governance (routine `docs/**`); Casey decides O-LP1–O-LP3 on the Planka EPIC card |
| PRD | `docs/prd/axle-platform-prd.md` 12.1 (`policies`: model allowlists) and 16 (LiteLLM); program plan `docs/plan/hub-agent-capabilities-plan.md` (fix lane, first instance) |
| Date | 2026-09-24 |
| Cost estimate | dev: ~40–80 USD LLM (coordinator seat, P0) + ~30–75 USD runner cards · run: ~0 USD/month (section 7) |

## 1. Summary

Every model call of the hub and the spokes goes through one LiteLLM proxy (`llm-proxy`, PRD 16). Its catalog lives in
`bootstrap/values/llm-proxy.yaml`, the tenant-facing allowlist in `policies/model-allowlist.yaml`, and the per-tenant
virtual keys carry that allowlist plus a budget. Today the last step of adding a model is a human running
`tools/llm-proxy-sync-keys.sh` with the master key, and no persona can see the proxy's health, catalog or keys. This
plan makes the **Control API the owner of LiteLLM management**: it reconciles the allowlist onto the managed keys
(automatically or on a persona's call), exposes health, catalog, keys and allowlist as read routes, and lets a persona
probe a model with a one-token completion. Miguel (Model Ops) owns the process end to end; humans keep provider API
keys, the master key and the catalog file's core merge class (until O-LP2 moves the model list to its own file).
The runbook that personas follow is `docs/runbooks/llm-proxy.md` (this PR).

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Proxy | litellm-helm 1.102.0, Argo Application `llm-proxy` in `platform`, values `$fleet/bootstrap/values/llm-proxy.yaml`; `store_model_in_db: true`; prompts never stored; budget webhooks to the Control API | `your-org/fleet-repo:bootstrap/llm-proxy.yaml`, `bootstrap/values/llm-proxy.yaml` |
| Catalog | `proxy_config.model_list` in the same values file (Vertex keyless; xAI, Anthropic, OpenAI, Fireworks by provider keys in Secret `llm-proxy-providers`); router hook `axle_router` (`ROUTER_MODE: "off"`) | same file; `brightwire-ai/axle:services/llm-proxy-hooks/README.md` |
| Allowlist | `policies/model-allowlist.yaml` `models.default` (tenant tier; the hub-agents key follows it; `tenant_visible: false` models deliberately absent) | `your-org/fleet-repo:policies/model-allowlist.yaml` |
| Keys | Per tenant `tenant-<slug>` (budget = `spokes/<slug>/values.yaml` `budgets.monthlyUsd`, tag `tenant:<slug>`) minted by hand at provisioning into `tenant--<slug>--LLM_PROXY_KEY`; `hub-agents` (500 USD/30 d) into `platform--hub-agents--LLM_PROXY_KEY`; `reviewer` with its own model alias map into `platform--control-api--REVIEWER_LLM_KEY` | `docs/migration/provision-tenant-a-energy.md` 3; `docs/migration/hub-agents.md`; `spokes/tenant-a-energy/values.yaml` |
| Sync | `tools/llm-proxy-sync-keys.sh`: master key from Secret Manager, port-forward, `/key/list` + `/key/update` for `tenant-*` and `hub-agents`; run by Casey or the coordinator seat | `brightwire-ai/axle:tools/llm-proxy-sync-keys.sh` |
| Control API -> proxy | In-cluster URL, egress allow; reviewer key (`REVIEWER_LLM_KEY`), spend read key (`LITELLM_SPEND_KEY`, off), admin key for llm runner tasks (`LITELLM_ADMIN_KEY`, off; secret not seeded) | `brightwire-ai/axle:services/control-api/src/{reviews,spend,runnerllm}.js`; `charts/axle-hub/templates/control-api/{deployment,externalsecrets,networkpolicy}.yaml`; `your-org/fleet-repo:hub/values.yaml` |
| Budget path | LiteLLM `budget_alerts` webhook -> `/api/hooks/litellm` -> `budget.alert` / `budget.exceeded` audit + hub chat; `budget` request kind edits `budgets.monthlyUsd` by fleet PR (delegated up to +25 % / 500 USD) but **nothing applies the new budget to the key** | `services/control-api/src/hooks.js`, `requests.js`; `policies/delegation.yaml` |
| Spend | `GET /api/tenants/{slug}/spend` (503 until `controlApi.spend.enabled`) | `docs/runbooks/tenant-spend.md` |
| Merge classes | `bootstrap/**` and `policies/**` are **core** in the fleet: a model addition is a human merge today | `your-org/fleet-repo:policies/merge-classes.yaml` |
| Persona roles | Miguel (modelops): `cost:read`, `policy:propose`, runners; no LiteLLM read or write route exists | `services/control-api/src/scopes.js` |
| Triggering case | an earlier change added `grok-4.7` to catalog and allowlist; the PR body ends with "a human or coordinator seat must run `tools/llm-proxy-sync-keys.sh`" | `your-org/fleet-repo#326` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Which LiteLLM admin operations does the reconciler need? | Least privilege | `GET /key/list?return_full_object=true`, `POST /key/update {key, models}`, `GET /model/info`, `GET /health/readiness`; a probe is `POST /chat/completions`. All need an admin-level key except readiness | answered |
| Q2 | Can the admin credential be narrower than the master key? | Blast radius | LiteLLM keys bound to an internal user with role `proxy_admin` may call the key routes; minting one (`/user/new` + `/key/generate` with the master key, alias `control-api-admin`) lets it be revoked without rotating the master key. Stopgap: the master key value in `platform--control-api--LITELLM_ADMIN_KEY` | answered; O-LP1 |
| Q3 | Should the sync be automatic? | Drift vs surprise | Auto every 5 min is the reconciliation posture of the platform (PRD 13.2) and undoes hand edits, which is the point; manual first (`syncMode: manual`) for one dry-run/apply cycle on the live keys, then `auto` | answered; D-LP1 |
| Q4 | Who owns the process? | Casey's ask | Miguel (modelops) drafts catalog + allowlist PRs (runner), triggers or watches the reconcile, probes, reads cost; Carlos approves within bounds; Gabriela reviews; humans: provider keys (Secret Manager), master key, core merges | answered |
| Q5 | Why is "add a model" still a human merge? | Robust process | The catalog is under `bootstrap/**` (core). Helm merges maps but replaces lists, so `proxy_config.model_list` can move whole into a second values file (`$fleet/llm/models.yaml` in the Application's `valueFiles`) with its own merge class | answered; O-LP2 |
| Q6 | Does a budget change reach the key? | Correct guardrail | No: `budget` requests edit the fleet value only. A `max_budget` reconcile from `budgets.monthlyUsd` is P1 (LP08) | answered |
| Q7 | Are new tenant keys mintable by the Control API? | Provisioning toil | Yes with the admin key (`/key/generate` with alias, budget, tags, models) written to `tenant--<slug>--LLM_PROXY_KEY` through the existing token/secret-provision pattern; P1 (LP09), gated on the secret-provision policy admitting that name | answered |

### 3.2 What was read

- `brightwire-ai/axle:tools/llm-proxy-sync-keys.sh` — the exact calls the reconciler replaces.
- `brightwire-ai/axle:services/control-api/src/{runnerllm,spend,reviews,hooks,requests,scopes,config}.js` — admin key plumbing, fleet file cache pattern, scopes.
- `your-org/fleet-repo:bootstrap/llm-proxy.yaml`, `bootstrap/values/llm-proxy.yaml`, `policies/model-allowlist.yaml`, `policies/delegation.yaml`, `policies/merge-classes.yaml`, `hub/values.yaml`, `spokes/tenant-a-energy/values.yaml`, `docs/migration/provision-tenant-a-energy.md`, `docs/migration/hub-agents.md`, a pull request.
- `brightwire-ai/axle:docs/runbooks/tenant-spend.md`, `services/llm-proxy-hooks/README.md`, `docs/prd/auto-router-prd.md` (router modes).
- Live (read-only, 2026-09-24): Argo `llm-proxy` Synced/Healthy; Secret Manager has `platform--llm-proxy--MASTER_KEY` and no `platform--control-api--LITELLM_ADMIN_KEY`.

### 3.3 Findings that change the plan

- The admin secret must be seeded before any route answers: card step LP02, human or coordinator seat.
- Budget requests are half-applied today (fleet value yes, key no): LP08 closes it with the same reconciler.
- The catalog's core merge class is the remaining human step in "add a model"; O-LP2 decides the split.

### 3.4 Exit

plan_ok — P0 (routes + reconciler) is built in `services/control-api`; the process below is followable by Miguel on day one with `syncMode: manual`.

## 4. Target design

### 4.1 Routes (P0, `services/control-api/src/llmproxy.js`)

| Route | Purpose | Scope |
|---|---|---|
| `GET /api/llm-proxy/health` | readiness / liveliness of the proxy (never `/health`, which probes providers) | `llmproxy:read` (also `cost:read`, `directives:diagnostic`) |
| `GET /api/llm-proxy/models` | catalog from `/model/info`: name, provider, upstream, costs, limits, `inAllowlist`, `tenantVisible`; credential-shaped fields stripped and redacted | same |
| `GET /api/llm-proxy/keys` | every key by alias: models, budget, spend, expiry, `managed`, `drift {missing, extra, inSync}`; **never** the token | same |
| `GET /api/llm-proxy/allowlist` | the tier list as read from fleet `main` (path, sha, fetchedAt) | same |
| `POST /api/llm-proxy/reconcile {dryRun?, aliases?}` | compare and apply the allowlist to managed keys; refuses an empty list; 409 while another run is in flight | `llmproxy:reconcile` (also the older `policy:propose`; `directives:diagnostic` is a read scope here) |
| `POST /api/llm-proxy/probe {model, maxTokens?}` | one `ping` completion through the admin key, tagged `control-api:probe`, rate-limited per actor | same |

Managed aliases: `LLM_PROXY_MANAGED_ALIASES` (default `tenant-*,hub-agents`) minus `LLM_PROXY_EXCLUDE_ALIASES` (default
`reviewer`; exclusion wins). Sync modes: `off`, `manual` (routes only), `auto` (routes + a loop every
`LLM_PROXY_SYNC_SECONDS`, default 300, that audits only when something changed). Audit: `llmproxy.reconciled`,
`llmproxy.key.updated` (per key: alias, added, removed, tier, sha), `llmproxy.probe`. The admin key is used in-process
and never logged, audited or returned.

### 4.2 The process: adding a model (Miguel, day one)

1. **Propose**: one runner PR to the fleet with the catalog entry (`bootstrap/values/llm-proxy.yaml`, costs and limits from the provider's page, `model_info.tenant_visible` set) and, if tenants may call it, the allowlist line (`policies/model-allowlist.yaml`). A new **provider** first needs `platform--llm-proxy--<PROVIDER>_API_KEY` (human, Secret Manager) and the `llm-proxy-providers` key list (axle-hub `platformSecrets`): file a `support` request on `hub` naming the secret.
2. **Review and merge**: Gabriela reviews; the merge is a human's while the files are core (O-LP2 changes this).
3. **Sync**: Argo syncs `llm-proxy` (`GET /api/diagnostics/argocd/applications?name=llm-proxy` -> `Synced`/`Healthy`; the proxy reloads its config).
4. **Reconcile**: `POST /api/llm-proxy/reconcile {dryRun: true}` shows the model as `missing` on every managed key; `POST ... {dryRun: false}` applies it (in `auto` mode this happens within 5 min; the dry-run is still the check). Quote the `llmproxy.reconciled` audit id.
5. **Probe**: `POST /api/llm-proxy/probe {model: "<name>"}` -> `ok: true`; on failure read `GET /api/llm-proxy/models` (is it in the catalog?), `GET /api/diagnostics/namespaces/platform/pods` and the llm-proxy pod logs (provider auth, quota).
6. **Report**: card comment with the PR, Application state, reconcile id and probe result; the wiki page for the model catalog is `wiki-upkeep`'s next run.

Configuring the proxy (router mode, budgets clamp, timeouts, replicas) is the same loop without steps 4–5: values PR, Argo sync, `GET /api/llm-proxy/health`.

### 4.3 Troubleshooting map

| Symptom | First read | Then |
|---|---|---|
| Tenant reports "model not available" | `GET /api/llm-proxy/keys` (drift on `tenant-<slug>`) | `reconcile {dryRun}` then apply; if the model is not in the allowlist, propose it |
| Completions fail for one model | `probe {model}`; `GET /api/llm-proxy/models` (provider, upstream) | llm-proxy pod logs (`/api/diagnostics/namespaces/platform/pods/<pod>/logs`); provider key present? (`support` request to a human) |
| Proxy down | `GET /api/llm-proxy/health`; `GET /api/diagnostics/namespaces/platform/pods`, `.../events` | Argo Application `llm-proxy` operation state; a `restart` is a human decision for platform pods (no directive exists for the platform namespace) |
| Budget alert | `budget.alert` audit; `GET /api/tenants/{slug}/spend` (when enabled) | `budget` request within delegation; LP08 will apply it to the key |
| Key spend looks wrong | `GET /api/llm-proxy/keys` (spend, budget reset) | spend logs route; escalate if a key has no alias (unmanaged) |

### 4.4 Decisions and options for Casey

- **D-LP1 (taken, 2026-09-24)**: the Control API owns allowlist reconciliation; the script is retired after acceptance; first cycle in `manual`, then `auto`.
- **O-LP1** — admin credential: a dedicated `proxy_admin` key (revocable, recommended) or the master key copied into `platform--control-api--LITELLM_ADMIN_KEY` (fastest).
- **O-LP2** — move `proxy_config.model_list` to `llm/models.yaml` in the fleet (Application `valueFiles` gains one entry; `bootstrap/values/llm-proxy.yaml` keeps everything else) with merge class **B** (one human decision on a Planka card, reviewer depth 2), plus a depth-0 `model-catalog-add` pattern (hunk adds `model_name` entries only, for providers whose key already exists) that makes pure additions class **A**. Provider keys and `general_settings` stay core.
- **O-LP3** — `auto` sync interval 300 s (default) or hourly.

### 4.5 Not in scope

Router mode changes (auto-router plan), provider key rotation (human), the reviewer key's alias map, Open WebUI keys.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Estimate |
|---|---|---|---|---|---|
| LP01 | `llmproxy.js` routes + reconciler + probe, scopes, tests, README, openapi | coordinator seat (axle P0 PR) | — | tests prove: managed-only, `reviewer` never touched, empty allowlist refused, token never in output/audit, dry-run makes no POST | P0, done in the P0 PR |
| LP02 | Seed `platform--control-api--LITELLM_ADMIN_KEY` per O-LP1 | coordinator seat if allowed, else Casey (card) | O-LP1 | secret has a version; `GET /api/llm-proxy/health` stops answering 503 after HC05 | 10 min |
| LP03 | Fleet: `controlApi.llmProxy.enabled: true`, `syncMode: manual` | coordinator seat (with HC05) | image pinned | class B PR merged | with HC05 |
| LP04 | Acceptance cycle on live keys: dry-run shows `grok-4.7` missing where it is, apply, probe `grok-4.7`, audit ids on the card | Miguel (or Carlos) | LP03 | card comment with ids; no unmanaged key touched (`GET /api/llm-proxy/keys` before/after) | 1 card |
| LP05 | Switch to `syncMode: auto` | coordinator seat (fleet PR) | LP04 | loop logs `llm-proxy allowlist sync on`; a deliberate hand edit on the canary key is reverted within 5 min | 15 min |
| LP06 | Delete `tools/llm-proxy-sync-keys.sh`; update the allowlist file header | coordinator seat | LP05 | class A PR merged | 10 min |
| LP07 | Hub skills `model-perf-audit`, `cost-review` and the guide section 10 point at the routes and this runbook | Carlos (runner PRs) | LP03 | reviewer approve, class A | 1–2 cards |
| LP08 | Budget reconcile: `max_budget` on `tenant-<slug>` follows `spokes/<slug>/values.yaml` `budgets.monthlyUsd` (same loop; `budget` requests become fully applied) | coordinator seat | LP05 | test + live check on the canary | P1 |
| LP09 | Key mint at provisioning: hub token or scoped admin persona calls `POST /api/tenants/{slug}/llm-key`, which writes `tenant--<slug>--LLM_PROXY_KEY` without returning the token | coordinator seat | secret-provision policy admits the name | new spokes lose the manual key step; existing keys are not adopted | P1 |
| LP10 | O-LP2 catalog split + merge-class pattern | coordinator seat (fleet core PR) | O-LP2 yes | a model addition merges as class A/B with no core file touched | P1 |

## 6. Verification and acceptance

- Unit: `node --test` (llmproxy suite: parse, drift, dry-run, apply, exclusions, audit, probe rate limit, scopes).
- Live P0 acceptance (LP04): `GET /api/llm-proxy/allowlist` lists 59 `default` models incl. `grok-4.7`; `GET /api/llm-proxy/keys` shows `hub-agents` and the eight `tenant-*` keys `managed: true`, `reviewer` `managed: false`; `POST reconcile {dryRun: true}` names the drifted aliases; apply returns `changed: n` with matching `llmproxy.key.updated` rows; `POST probe {model: "grok-4.7"}` `ok: true`; a second `keys` read shows `inSync: true` everywhere managed.
- Retirement: after LP05 the script is deleted and the runbook is the only procedure.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | P0 ~40–80 USD (coordinator seat); LP04/LP07 ~30–75 USD (cards at 5–25 USD); Casey ~20 min (one merge, O-LP1..3) | measured card costs | 1.5 x |
| Run cost | ~0: key listing every 5 min is metadata; probes are 1-token completions (< 0.01 USD each, <= 30/h per actor) | route design | — |
| Cost avoided | a human hand on every model addition; provisioning step for keys (LP09) | provision-*.md, #326 | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Reconciler applies a bad allowlist (typo removes a model everywhere) | low / medium | the allowlist PR is reviewed; dry-run shows `removed`; rollback = revert PR, next loop restores |
| Admin key leaks | low / high | never logged/returned; dedicated `proxy_admin` key (O-LP1) is revocable; `secrets.js` denies `platform--llm-proxy--` to personas |
| LiteLLM API pagination or field changes on upgrade | low / low | dry-run on the canary after each proxy pin; `keys` tolerates missing fields |
| Probe cost abuse | low / low | 1 token, per-actor hourly cap, audited |

Open questions for a human: O-LP1, O-LP2, O-LP3 (section 4.4), asked once on the EPIC card.

## 9. Sources

- `brightwire-ai/axle:tools/llm-proxy-sync-keys.sh` — interim script (header: Control API to own reconciliation)
- `brightwire-ai/axle:services/control-api/src/runnerllm.js`, `spend.js`, `reviews.js`, `hooks.js`, `requests.js`, `scopes.js`, `config.js` — admin key, fleet file cache, scopes
- `brightwire-ai/axle:charts/axle-hub/templates/control-api/{deployment,externalsecrets,networkpolicy}.yaml` — `LITELLM_ADMIN_KEY`, egress to llm-proxy
- `brightwire-ai/axle:docs/runbooks/tenant-spend.md` — spend route and credential
- `brightwire-ai/axle:services/llm-proxy-hooks/README.md`, `docs/prd/auto-router-prd.md` — router hook and modes
- `your-org/fleet-repo:bootstrap/llm-proxy.yaml` — Application, `valueFiles`
- `your-org/fleet-repo:bootstrap/values/llm-proxy.yaml` — catalog, provider secrets, general settings
- `your-org/fleet-repo:policies/model-allowlist.yaml` — tier `default`
- `your-org/fleet-repo:policies/delegation.yaml`, `policies/merge-classes.yaml` — budget bounds, core paths
- `your-org/fleet-repo:docs/migration/provision-tenant-a-energy.md`, `docs/migration/hub-agents.md`, `spokes/tenant-a-energy/values.yaml` — key minting and budgets today
- `your-org/fleet-repo#326` — feat: add grok-4.7 to model catalog and allowlist
- `docs/plan/hub-agent-capabilities-plan.md` — the program this plan is the first instance of

## Implementation status

- 2026-09-24 — plan drafted; P0 routes and reconciler in the axle P0 PR (with the diagnostics lane); runbook `docs/runbooks/llm-proxy.md` in this PR.
- 2026-09-27 — LP08 is already implemented by `services/control-api/src/llmbudget.js` (an earlier change), but the fleet keeps `LLM_BUDGET_SYNC_MODE=off`. A live read-only plan found 9 team creates and 14 key updates. It would replace canary's current $25 key cap with a $180 team cap, so budget writes need a separate reviewed canary rollout; the dry run made no changes. LP09 adds a hub-only key-mint route for newly provisioned spokes; existing hand-minted secrets are deliberately left alone.
