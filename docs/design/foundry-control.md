# Governed Microsoft Foundry control

Hub Ops can list the models the shared LiteLLM proxy already serves (`GET /api/llm-proxy/models`). Phase 1 reads the Microsoft Foundry catalogue, regional availability, deployment state, and quota for the installation's Azure subscription. Phase 2 prepares an inspectable dry-run access or quota record. Submission, deployment, and production routing are later phases. A missing LiteLLM alias is therefore distinguishable from a model Azure does not offer, a region mismatch, a preview that still needs access, or a quota of zero.

This document is the platform workflow for that gap. Phase 1, the read-only Control API, is implemented. Phase 2, the dry-run prepare, is implemented. Later phases are specified here and are not built. Nothing in this document grants quota, deploys a model, changes IAM, or routes production traffic.

Refs #1594.

## Authority

The Control API calls Azure Resource Manager with the control-api user-assigned managed identity. The token is the existing Entra workload-identity exchange in `services/control-api/src/cloud/identity.js`, scope `https://management.azure.com/.default` (`management`). The process has no Foundry API key, no client secret, and no connection string. Callers cannot pass a credential. Responses and audit rows drop key, secret, token, and credential fields.

The identity is not granted Contributor, Owner, User Access Administrator, Cognitive Services Contributor, or Quota Request Operator. Those roles can deploy, list keys, change IAM, or submit a quota request. This repository does not add a role assignment. A human grants the read role below before the routes return data. Until that grant exists, a read answers HTTP 200 with `state: "unauthorized"` (an Azure denial). A caller who lacks `foundry:read` still gets HTTP 403.

Read actions for a custom role `Axle Foundry Reader`, no data actions:

| Action | Why |
|---|---|
| `Microsoft.CognitiveServices/locations/models/read` | models in a region (the region catalogue) |
| `Microsoft.CognitiveServices/locations/usages/read` | quota limit and current use |
| `Microsoft.CognitiveServices/accounts/read` | the Foundry account |
| `Microsoft.CognitiveServices/accounts/models/read` | account model view |
| `Microsoft.CognitiveServices/accounts/deployments/read` | deployment state |
| `Microsoft.Quota/quotas/read` | quota records |
| `Microsoft.Quota/quotaRequests/read` | pending quota requests |

`Microsoft.CognitiveServices/locations/read` is not a Cognitive Services provider operation, so the role does not include it. Scope the account and deployment reads to the Foundry resource. Scope the location and quota reads to the subscription, because those APIs are subscription-scoped. Do not grant `Microsoft.CognitiveServices/accounts/listKeys/action` or any `*/write`.

`tools/azure/foundry-quota.py` stays the install preflight. It is an operator CLI over `az`, not a Hub Ops tool.

## Who may call

| Caller | Phase 1 reads | Phase 2 prepare | Later writes |
|---|---|---|---|
| Hub Ops (`main`, role `admin`) and `modelops` | yes, scope `foundry:read` | yes | no, until a later phase |
| Hub-admin human (hub binding) | yes, same scope | no | approve, then the Control API submits |
| Other hub-agent roles, spoke agents, spoke admins, tenant tokens | no | no | no |

`foundry:read` is not implied by `llmproxy:read`. A hub-agent token minted before this scope existed does not gain it until that seat token is re-minted. Spoke agents read only the models the proxy already exposes to them. They ask for access by filing a hub request. They never receive `foundry:read` and they never mutate the shared Foundry account or the proxy allowlist.

## Phase 1 reads (built)

All four routes are hub-bound `GET`s. They require `foundry:read`. They are MCP tools `foundry_models`, `foundry_availability`, `foundry_deployments`, and `foundry_quota` when the configuration below is set. Each successful or Azure-denied read appends audit event `foundry.read` with the actor, the operation, the region, and a count. The audit row has no catalogue payload and no token.

Configuration is `AXLE_CLOUD_PROVIDER=azure`, `AZURE_SUBSCRIPTION_ID`, `FOUNDRY_RESOURCE_GROUP`, `FOUNDRY_ACCOUNT`, and `FOUNDRY_LOCATION`, and optional `FOUNDRY_PROJECT`. On Azure the hub chart passes them from `cloud.provider`, `cloud.azure.subscriptionId`, and `cloud.azure.foundry` to both control-api and mcp-axle when a fleet sets those values. Empty means the handlers return HTTP 503 and the Axle MCP edge omits the four tools from `tools/list`. `operator_capabilities` lists each tool as withheld with the reason `foundry reads are not configured (AXLE_CLOUD_PROVIDER=azure, AZURE_SUBSCRIPTION_ID, FOUNDRY_RESOURCE_GROUP, FOUNDRY_ACCOUNT, FOUNDRY_LOCATION)`. A direct `tools/call` still returns MCP error -32003 with that reason. GCP ignores the routes (503). The project name is echoed so the caller knows which Foundry project the portal will open. Deployments on this platform are account-level; the project does not hold a second catalogue (`docs/runbooks/azure-foundation.md`, "The Foundry portal").

ARM api-version `2024-10-01` is the catalogue, deployment, and usage read (the same version as `foundry-quota.py`). Pending requests use Microsoft.Quota `2023-02-01` on `.../locations/{location}/providers/Microsoft.Quota/quotaRequests`. Pagination follows `nextLink` only when it stays on `https://management.azure.com` and on the configured subscription. The client issues `GET` only.

| Route | Azure read | What the caller gets |
|---|---|---|
| `GET /api/foundry/models` | location models, usages, account deployments | exact `format/name/version` id, publisher, lifecycle, deployment SKUs, capacity bounds, deprecation, derived residency, quota remaining, whether a deployment exists |
| `GET /api/foundry/availability?model=` | the same, for up to 8 regions | one state for the configured region, plus each checked region |
| `GET /api/foundry/deployments` | account deployments | name, model, SKU, capacity, provisioning state, upgrade option, RAI policy name |
| `GET /api/foundry/quota` | location usages and quota requests | limit, used, remaining, and pending requests |

Prices are not in the ARM catalogue. `pricing` is null and `pricingStatus` is `not-exposed`. Residency is derived from the SKU name, which is how the install runbook already chooses Data Zone over Global: `DataZone*` is `data-zone`, `Global*` is `global`, `Standard*` and `Provisioned*` are `regional`. Usage numbers are Azure's raw `limit` and `currentValue`. The install runbook treats one unit on these OpenAI token models as one thousand tokens per minute; this API does not rescale them.

`sources` says whether each Azure read returned `ok`, `unauthorized`, `not-found`, or `unavailable`. A quota-request denial does not become an empty request list.

### States

| State | Meaning |
|---|---|
| `available` | Listed in the region, not blocked on access, and at least one deployment type has remaining quota (or it is already deployed and quota could not be read) |
| `restricted-access` | Lifecycle or a capability says limited, restricted, or approval required, and no deployment exists. A `Preview` lifecycle with no remaining quota and no deployment uses this state, because unapproved limited models show up that way. A preview that already has remaining quota or a deployment stays `available` with `preview: true` |
| `insufficient-quota` | Listed and deployable, and every known usage row has remaining quota at or below zero |
| `quota-unknown` | Listed, and Azure returned no usage row (or usages were not readable). Not reported as available |
| `catalogue-unavailable` | That model id is not in the checked region's catalogue |
| `unsupported-region` | Absent in the configured region and present in another checked region, or the configured region has no Cognitive Services catalogue (HTTP 404) |
| `unauthorized` | Azure returned 401 or 403 for the primary read. This is HTTP 200 so it is not confused with a missing `foundry:read` |

`GET /api/foundry/availability` checks the configured region. `locations` may add other region names, eight names maximum including the configured region. A model omitted from that query is `catalogue-unavailable`, not `unsupported-region`, because no second region was checked.

## Phase 2. Dry-run access or quota request (built)

`POST /api/foundry/requests/prepare` prepares a record: exact catalogue id, region, deployment type, and requested capacity. The handler checks the phase 1 read, refuses an id that is not in the catalogue, and stores the record. Validation uses the phase 1 `GET`s only. The handler does not call Azure with a write. The response is inspectable, `submitted` is false, and there is no Azure side effect. The store is keyed by the authenticated actor and the idempotency key, so a second prepare from the same caller with the same key returns the same record. Records expire after one hour, and expired rows are removed so the store does not stay full. Hub Ops and `modelops` may prepare. Any other caller is HTTP 403 and audited as `foundry.write.denied`. Repeated denied attempts from the same principal within one minute write one audit row. Prepare stays off until `FOUNDRY_PREPARE_ENABLED=true`. Foundry reads can be configured while prepare remains off. Unconfigured Foundry settings still answer HTTP 503. `POST` on the phase 1 read paths remains HTTP 405 and does not call Azure.

## Writes (not built)

An unapproved write is not a route. Submission, deployment, routing, spend, and IAM grants stay owner-gated.

### Phase 3. Submit after human approval

Submission creates spend, accepts publisher or preview terms, or allocates capacity. Only a hub-admin human, after the existing confirmation step, may submit. The Control API calls the Microsoft.Quota request API when that API accepts a programmatic request, stores the Azure request id, and returns it. Retries with the same idempotency key return that id and do not submit again. When Microsoft requires a portal or form, the response is the authoritative URL and the fields, and `submitted` is false. The quota form the install runbook already uses is `https://aka.ms/oai/stuquotarequest`. Marketplace acceptance (Claude and any other partner offer) is human-only. The API must not claim that acceptance was submitted.

### Phase 4. Deployment and a LiteLLM test alias

After access, a second human approval prepares the Foundry deployment and opens a reviewed fleet pull request. The pull request adds a separate test alias, updates `policies/model-allowlist.yaml`, and leaves budget, rate, fallback, and provenance on the existing proxy controls. It does not point `default` or any production alias at the new deployment. Managed keys reconcile through the existing LiteLLM reconciler. Spoke isolation and spend caps stay as they are. The Control API does not mint a raw provider key.

### Phase 5. Probe and evaluation

`POST /api/llm-proxy/probe` remains the one-token check. A later evaluation records quality, latency, errors, fallbacks, and cost against the test alias. That evidence does not change production routing.

### Phase 6. Production routing

A separate human approval moves a production alias. Rollback is reverting that pull request. A probe success is not this approval.

### Phase 7. Spoke-visible state

Spoke agents may read the approved deployments their tenant is allowed to call. They still cannot read the subscription catalogue or submit a Foundry change.

## Human decisions still open

- Grant `Axle Foundry Reader` (the actions above) to the control-api managed identity. This change does not.
- Set `cloud.azure.foundry` in the fleet hub values: resource group, account, location, and the Foundry project name. This change does not edit a fleet repository.
- Re-mint the Hub Ops and modelops seat tokens so they carry `foundry:read`.
- Confirm or replace the preview-with-zero-quota rule if Azure later exposes an explicit "access granted" field. Until then the rule above is the distinction Hub Ops can act on.
