# Models and LiteLLM

Agents call models through two doors. `litellm/...` goes to the hub LiteLLM proxy, with the tenant virtual key. `xai/...` and `openai/...` use the subscription sign-in stored on that gateway. The seat's chain is the order the gateway tries.

The proxy holds the provider API keys (`platform--llm-proxy--*`). A spoke never sees them. The chart catalog is the menu the gateway knows. The virtual key's allowlist is what the proxy will serve. Source: `charts/axle-spoke/values.yaml` `gateway.models`, `docs/runbooks/llm-proxy.md`.

## litellm/default

`litellm/default` is the gateway's name for LiteLLM model alias `default`. The spoke chart sets it as `gateway.models.primary` and as `gateway.models.coding`. The chart does not name the upstream models behind the alias. Those live in the fleet catalog (`llm/models.yaml` in the fleet repo, loaded by `bootstrap/llm-proxy.yaml`). The chart comment records the accepted pin for `default` as glm-5.3, then deepseek-v4-pro, then gemini-3-flash (model-matrix D1). A gateway pointed at an alias the proxy does not serve fails the call, which is why this chart stopped naming aliases the proxy had dropped.

`gateway.models.coding` is the LiteLLM tail. On a signed-in gateway the sidecar leads every ordinary seat, including engineering, with the subscription model selected in Pulse, and writes that same chain on `subagents.model` so a spawned agent inherits it. `agents.defaults.subagents.model` remains the chart tail for a seat that has not been reconciled yet. A runtime specialist keeps its own `subagents.model`: the subscription chain, or the coding alias, matching the tier main set. Heartbeats use `litellm/default` unless the fleet sets `gateway.heartbeatModel`.

## Seat model chains

A pack seat's `model` is the chain for that seat. A string sets the primary. An object `{primary, fallbacks}` sets the primary and the fallback list. Source: `charts/axle-spoke/templates/deployment-gateway.yaml`, `docs/glossary.md`.

Two fleet keys decide what survives a reboot (`charts/axle-spoke/values.yaml` `pack.*`):

| Key | Effect |
|---|---|
| `pack.refreshPersonaPolicy: true` | Every boot copies `skills`, `tools`, `subagents`, and `model` from the pack onto each pack seat. A pack entry that omits `model` leaves the live model. Seats the pack does not declare are left alone |
| `pack.seatModelOverrides.<id>` | Replaces the pack chain for that one seat. The chart accepts the map only while `refreshPersonaPolicy` is true. The map cannot name `engineering` |

This copy is an earlier change (`fix(spoke): copy pack seat models during boot refresh`). A Control API persona edit can still change `model` between boots. The next pod start writes the pack chain back, or the override when that seat is named there. A durable change for a pack seat is a pack release, or `seatModelOverrides` for one tenant.

After that copy, compose-config rewrites an engineering model only when it is still an inherited default (`coder`, `coding`, `litellm/default`, and the same aliases) to `gateway.models.coding`. An explicit engineering pin stays, including a non-LiteLLM pin and a subscription-only chain. A subscription chain with a LiteLLM tail stays on `engineering` and on `subagents.model`. A per-persona `subagents.model` that is not a subscription chain is removed. A specialist's spawn model stays. That pass runs even when persona refresh is off. The sidecar then leads ordinary seats, including engineering, with the signed-in subscription. See `docs/plan/runtime-specialists-plan.md`.

```mermaid
flowchart LR
  pack["Pack model for the seat"] --> boot["Boot copy"]
  override["seatModelOverrides"] --> boot
  boot --> base["Chain stored on the seat"]
  base --> side["Sidecar may lead a planning seat"]
  side --> run["Gateway runs the chain"]
  coding["engineering and spawned agents"] --> pin["Subscription, then the LiteLLM tail"]
```

## Subscription sign-in

On a planning seat the sidecar may lead the chain with a signed-in subscription (`services/sidecar/src/modelchain.js`, env from `sidecar.modelAuthChain`):

1. `xai/grok-4.7` when the xAI sign-in is healthy and the seat is under the tool cap (`xaiToolCap`, default 350).
2. `openai/gpt-5.6-sol` when the ChatGPT sign-in is healthy.
3. The seat's LiteLLM model from the pack or from `seatModelOverrides`.

`sidecar.modelAuthChain.keepAsWritten` (default empty) names seats whose chain stays exactly as written, including engineering. A named seat never gains a subscription rung. The chart passes that list to the sidecar only when it is non-empty. Runtime specialist tiers are unchanged.

Pulse Models can pin `main`, `reviewer`, `engineering`, or `coding` to one subscription ref the signed-in gateway can serve, or leave the role on Inherit. Those pins are stored in `assistant_model_prefs.role_models` for that gateway. A default-model save does not write that column. The sidecar loads the map on each status tick and passes seat pins to the reconciler as `roleModels`. A pin the healthy gateway no longer serves is omitted from that runtime map, and the stored pin stays until an admin clears it. If a pinned seat's family is signed out, the seat keeps its LiteLLM tail and does not take the other healthy subscription. `coding` is the runner, not a seat: a coding job leads with that ref when its family is healthy and the gateway still serves it, and otherwise keeps the inherited subscription chain. Clearing a role restores inheritance. The pin is still there after a restart because the next tick reads the same row.

Hub admins start a sign-in from hub Pulse. A spoke's Pulse admins start one for their own tenant. The Control API writes a `model-auth-login` directive. The sidecar runs that lane beside the normal directive loop. Choices are `xai/xai-oauth` and `openai/openai-device-code`. Source: `services/sidecar/README.md`, "Model sign-ins".

The xAI tool cap counts tools the gateway reports as effective. If discovery is incomplete, those missing tools are not counted. If the count is unknown, the default is to include xAI (`xaiWhenToolCountUnknown: include`).

OpenAI subscription turns use the OpenClaw harness, not the Codex plugin. The chart pins `models.providers.openai.agentRuntime.id` to `openclaw` and lists `codex` in `plugins.deny`.

## When a subscription is down

```mermaid
flowchart LR
  call["Seat call"] --> xai["xai/grok-4.7"]
  xai --> openai["openai/gpt-5.6-sol"]
  openai --> alias["litellm/default"]
```

| What failed | What happens | Where |
|---|---|---|
| Sign-in missing from `models.authStatus` | The sidecar drops that provider after `dropAfterTicks` (default 3, about 15 minutes) | `services/sidecar/src/modelchain.js` |
| `auth` or `auth_permanent` | The sidecar drops that provider on the next pass | same |
| Weekly subscription quota exhausted | The gateway fails over to `litellm/default` | `services/gateway-image/patches/subscription-quota-cooldown` |
| xAI usage window or a 401 | Fail over to the next model in the chain | `services/gateway-image/patches/xai-usage-failover` |
| Expired OAuth refresh | Fail over to `litellm/default` until someone signs in again | `services/gateway-image/patches/oauth-expired-refresh` |
| A session pinned to a primary | Try that model's fallbacks, then `litellm/default` | `services/gateway-image/patches/session-pin-fallback` |

A billing or rate-limit cooldown does not remove the provider from the sidecar chain. The gateway skips the cooling profile. The sidecar leaves the provider in the chain so it returns when the window clears.

Card and sweep turns send model `agent` unless an operator pins one. `agent` means "do not override". The chain above is what runs. The allowlist of models a directive may name is `agent`, `xai/grok-4.7`, `openai/gpt-5.6-sol`, and `litellm/default`. Setting `RUN_TURN_AGENT_CHAIN` to `0`, `false`, `off`, or `no` collapses that list to `litellm/default` only. `max` is not on that list. Source: `services/control-api/src/directives.js`.

## The max tier

`max` is an opt-in tier for a review or a planning session a person asked for. It is not `gateway.models.primary`, not `gateway.models.coding`, not a fallback of `default`, and not a router tier. The router hook stamps `tier:max` and `opt_in:explicit` on an explicit `max` call and refuses a rewrite onto that alias (`charts/axle-hub/files/llm-proxy-hooks/axle_router.py`).

The gateway catalog id is `max` (`charts/axle-spoke/values.yaml`). A session that names the tier calls `litellm/max`. The proxy alias is the chain: `gpt-6-astra-xhigh`, then `claude-fable-5`, then `claude-opus-5-max`. Those deployments and the `max` fallbacks live in the fleet repo (`llm/models.yaml`, `bootstrap/values/llm-proxy.yaml`, `policies/model-allowlist.yaml`). A spoke OpenAI subscription covers Sol, Terra and Luna and does not cover Astra, so the sidecar does not prepend a subscription rung onto a `max` seat (`services/sidecar/src/modelchain.js`).

List price is about $10 per million input tokens and $50 per million output tokens. Spend tags stay the per-agent set (`agent:`, `job:`, `human:`, `tenant:`), and an explicit `max` call adds `tier:max`. A coding harness whose card says `model_tier: max` mints a key allowed to call `max`, `claude-fable-5`, and `claude-opus-5-max`, with tag `tier:max`.

A card names the tier with optional `model_tier` in its `card-state.v1` block (`services/control-api/src/model-tiers.js`, copied into the sidecar image). Absent (no block, no field, null, or blank) keeps the current chain. A value that is not a tier slug, or a slug that is not a known tier, is HTTP 400 naming the known tiers; there is no silent fallback. `plan` on a gateway sub-agent pins `openai/gpt-5.6-sol`. `plan` and `coding` on a coding harness keep the harness default. When the gateway subscription sign-in is healthy, that default is the subscription path (`coding` on the runner). A spoke job posts the turn to that spoke's sidecar and presents the runner bootstrap token; the sidecar admits the token only for its own slug and that running coding job, then calls the local gateway. A hub job posts to the hub gateway with the gateway bearer after the same runner check, and does not use the sidecar route. The harness does not hold the OAuth token. A LiteLLM model id that matches the subscription model still bills the API key, so the runner does not send one. `review` pins `litellm/reviewer`. `max` stays opt-in on LiteLLM. When the subscription is exhausted, disconnected, or not usable by the harness, the job stays on the existing `coder` alias, which can incur API charges. Pulse says so. That fallback does not add models.

### Delegating a card on a tier

Only a card dispatch reads `model_tier`. A spoke persona (main included, on a Teams turn or a hub conversation turn) calls `control_api_request POST /api/tenants/<slug>/runners {"cardId": "<id>"}`; a hub agent holding `runners:create` calls `control_api_request POST /api/runners {"cardId": "<id>"}` (`POST /api/tenants/<slug>/runners` returns 403 for hub-agent tokens). A card whose BUDGET says `runner: subagent` and whose SCOPE names `agent: <seat>` becomes a `run-subagent` directive. The sidecar runs one gateway `agent` turn for that seat with `model` set to the tier's session model (`litellm/max` for `max`). A coding card (`runner: coding`, the default) mints the harness key described above. The proxy then stamps `tier:max` and `opt_in:explicit` next to the key's `agent:<seat>` tag.

`sessions_spawn` and `sessions_send` never read a tier. A hub conversation turn does not even carry them (`PEER_TOOL_RE` in `services/sidecar/src/handlers.js`). The gateway policy plugin refuses a `model_tier` or `modelTier` parameter on either tool, and it refuses `max` or a model in its chain as their `model`. The refusal names the card routes (`plugins/policy-engine/dist/card-spawn.js`).

Evidence for one run:

- the `runners` POST answer carries `modelTier` and `model`;
- the spoke audit `directive.done` row for the `run-subagent` directive carries `result.model` and `result.modelTier` (`agent` and `null` when the card names no tier);
- the card's `## REPORT <seat>` comments name `model_tier` and `model`. The terminal one quotes up to 1,500 characters of the seat's reply. No parent session receives that reply, so the card and `GET /api/tenants/<slug>/directives/<directiveId>` (`result.reply`, up to 4,000 characters) are where the requester reads it;
- `GET /api/fleet/spend?since=24h` shows the tenant's `byTier.max`, beside `byPersona.<seat>` and `byJob.subagent`, all from LiteLLM tag activity (`services/control-api/src/fleetspend.js`).

## Keys, allowlist, budget

Each tenant virtual key is `tenant-<slug>` (the hub agent team uses the hub-agents key). The Control API reads fleet `policies/model-allowlist.yaml` and can PUT that allowlist onto the managed keys (`services/control-api/src/llmproxy.js`). Reconcile never returns the key token. `POST /api/llm-proxy/probe` is a one-token test. Scope `llmproxy:reconcile` is on the `modelops` role.

The embedding model for memory search goes through the same proxy and the same virtual key. If the allowlist omits it, indexing fails closed.

LiteLLM budget alerts hit `POST /api/hooks/litellm` with a shared secret. A crossed budget becomes audit event `budget.exceeded`. Soft and projected alerts become `budget.alert`. The tenant comes from the key alias `tenant-<slug>`.

The router hook can clamp a caller to a cheaper tier when `spend/max_budget` crosses `ROUTER_BUDGET_CLAMP_PCT` (`charts/axle-hub/files/llm-proxy-hooks/axle_router.py`).

## Foundry catalogue

Hub Ops reads the installation's Microsoft Foundry catalogue, regional availability, deployments, and quota through `GET /api/foundry/*` (`foundry:read`). Hub Ops and modelops may also `POST /api/foundry/requests/prepare` to store a dry-run access or quota record when `FOUNDRY_PREPARE_ENABLED=true`. That is separate from the LiteLLM catalogue above. The reads use the control-api managed identity. Prepare does not call Azure with a write. They do not deploy a model or change a proxy alias. The workflow, the read role, and the later human-gated writes are `docs/design/foundry-control.md`.

## Planned, not built

**LP08, writing `max_budget` from fleet budgets.** The reconciler records `llmproxy.budget.reconciled` from the fleet `budgets` blocks. It does not yet change `max_budget` on the virtual key. A person still sets that on the key. Source: `docs/runbooks/llm-proxy.md`.

**A separate `litellm/leaf` model for sub-agents.** The model-matrix plan's MM02 item is not what the chart renders. Sub-agents use `gateway.models.coding`, which is `litellm/default`.

## Read next

- [Agent runtime](agent-runtime.md)
- [Glossary](../glossary.md), seat models and the card-turn diagram
- [LiteLLM runbook](../runbooks/llm-proxy.md)
- [Premium model use](../skills/hub-admin/premium-model-use/SKILL.md), for the assistant's own model, which is not this chain
- [Hub-admin delegation](../skills/hub-admin/delegation/SKILL.md), for the harness and model a hub-admin assistant launches. Routine coding there is Cursor's default model. Gateway aliases on this page are a different choice
