# axle-conformance

Proves one Axle installation end to end and writes one report (PRD F16, plan unit 25 / A15). It runs after every
install (the `install` workflow, plan unit 26), after every release adoption, in the per-release ephemeral install
test, and weekly on Brightwire's GCP hub. Python 3.9+ standard library only; it shells out to `kubectl`, `helm`,
`az` or `gcloud` only where a check needs them, and a check whose requirement is missing SKIPs with the reason.

```
python3 tools/conformance/run.py --provider gcp|azure --fleet <fleet checkout> --report <dir>
    [--profile install|release|weekly]   # default install
    [--tenant <slug>]...                 # tenant-scoped checks; default: the roster canary
    [--hub-url <url>]                    # default: kubectl port-forward to platform/svc/control-api
    [--hub-token-from kv|sm|env]         # default: env when AXLE_HUB_TOKEN is set, else Key Vault (azure) / Secret Manager (gcp)
    [--drills] [--login] [--timeout <seconds per check, default 300>] [--check <name>]...
    [--azure-prefix <name_prefix>] [--gcp-project <id>] [--platform-namespace platform] [--argocd-namespace argocd]
```

Exit 0 when no check FAILed (PASS and SKIP only), 1 when one did, 2 on a usage or fleet error. The report directory
gets `report.md` (one summary table, then the evidence of every non-PASS check), `report.json`
([schemas/conformance-report.v1.json](../../schemas/conformance-report.v1.json), validated before it is written),
`run.log` (every command and Control API call, redacted) and one `test-spoke-<slug>.md` per selected tenant.

## What it reads

Everything installation-specific comes from the fleet checkout; the tool carries no tenant names, hostnames or
customer values.

| from the fleet | used for |
|---|---|
| `roster.yaml` `order`, `canary`; `spokes/*/` | tenants; the default `--tenant` is the canary |
| `hostname` / `hubHostname` keys in `hub/*.yaml`, `spokes/*/values.yaml`, `pulse-values.yaml`, enabled modules in `modules.yaml`; `edge.externalHostnames` | `edge-certificates` (`legacyHostnames` and disabled modules are left out) |
| `bootstrap/values/axle-platform.yaml` `cloud.provider`, `edge.flavor`, `tenant.*`, `admission.imageDigest.allowedRegistries` | provider cross-check, HealthCheckPolicy kind, scratch namespace labels, registry rules |
| `hub/values.yaml` `keycloak.hostname`, `keycloak.realmBootstrap` (hub realm + `tenantRealms`, `identityProviders`) | realms and expected brokers |
| `hub/values.yaml` `controlApi.operator`, `hubRunners`, `runners.enabled`, `mentionRouter`, and on Teams `controlApi.chat.teams.tools` | `operator-principal` |
| `hub/values.yaml` `controlApi.chat.provider` | the transport `hub-conversation` reads the reply from; `operator-principal` refuses a mention router on Teams |
| `spokes/<slug>/values.yaml` `sidecar.backupBucket`, `hub/agents-values.yaml` `sidecar.backupBucket` | object round-trip prefixes |
| every `<repo>@sha256:` in the fleet values, `bootstrap/values/*.yaml` and `release-pins.yaml` (`tools/release/import-release.sh --pins`) | `release-pins` |

Credentials it reads into memory (never logged, never in argv, never in the report): the hub token
(`platform--control-api--HUB_TOKEN`), the canary's LiteLLM key (`tenant--<slug>--LLM_PROXY_KEY`), from Key Vault with
`az` (vault names as `services/control-api/src/cloud/names.js`; the name prefix from `--azure-prefix`,
`AXLE_AZURE_PREFIX` or the platform ClusterSecretStore `vaultUrl`) or Secret Manager with `gcloud`; and from the
environment `AXLE_OPERATOR_TOKEN` (a hub-admin person's access token from the `mcp-axle` client: `POST /api/conversations`
and `hub_chat_*` accept only a human principal, ADR-010, never the hub token; see "The check a person runs" below), `AXLE_LLM_PROXY_URL` (optional, instead of a
port-forward) and, for `--login`, `AXLE_CONFORMANCE_LOGIN_{REALM,CLIENT_ID,USERNAME,PASSWORD,CLIENT_SECRET}`.

## Checks

| check | proves | needs |
|---|---|---|
| `argo-health` | every Argo CD Application Synced/Healthy, no sync operation Running or Failed (waits while a wave is still running), through `GET /api/diagnostics/argocd/applications` | Control API |
| `admission` | in a scratch tenant namespace (server-side dry run, nothing persisted): a `:latest` Deployment and a digest-pinned image from a foreign registry are rejected, a pinned image from the fleet is admitted; every axle-platform VAP exists. `--drills`: the image-digest VAP is deleted and must come back by Argo self-heal | kubectl |
| `secrets-isolation` | the platform ClusterSecretStore's `conditions` do not admit a tenant namespace, an ExternalSecret on it is refused in a tenant namespace, and a `secrets` token from tenant A's sidecar identity gets 401/403 on tenant B's secret (Key Vault / Secret Manager REST) and on the platform's hub token | kubectl |
| `identity-tokens` | `axle_identity_token objects` and `secrets` (A2 contract) in each selected tenant's sidecar and in control-api; each selected tenant's sidecar and the hub sidecar hold a current tenant MCP JWT (sidecar `/status` `mcpJwt`, no refresh error) and a `tools/list` through its loopback JWT proxy is authenticated by the governed gateway (not 401, not "tenant token not yet available") | kubectl |
| `objects-roundtrip` | put / stat / get / rm / gone through the A3 helper in the tenant sidecar (its `backupBucket`) and the hub sidecar, under `conformance/<run id>.txt`; an existing audit object rewritten with its own bytes is refused (`if-none-match`; on azure also the unconditional write, by the immutability policy) | kubectl |
| `edge-certificates` | for every fleet hostname: verified TLS handshake with SNI, SAN covers the host, more than 14 days left, `http://` redirects to `https://`; every HTTPRoute backend Service has a HealthCheckPolicy of the flavour (`networking.gke.io` on gke, `alb.networking.azure.io` on agc; ngf has none) | network (kubectl for the policies) |
| `keycloak-brokering` | OIDC discovery per realm from outside with the expected issuer; on azure the same from the control-api pod through split-horizon DNS with an equal issuer; the fleet's identity brokers are present and enabled (`kcadm` in the Keycloak pod with the pod's own admin env); `--login` signs in the declared test user | network, kubectl |
| `gateway-signing` | the governed gateway Deployment mounts its signing key (`SIGNING_KEY_FILE`) and started with `"signing":true`; every MCP server Deployment in the platform namespace mounts the public half (`AXLE_TENANT_PUBLIC_KEY_FILE`) and started with `verifyingGatewaySignature:true` (startup lines read from the first 64 KiB of each log; a rotated log falls back to the spec). A server that would trust unsigned `X-Axle-Tenant` / `X-Axle-Persona` / `X-Axle-Actor` FAILs | kubectl |
| `litellm-probe-gate` | `GET /api/llm-proxy/health` ready and live; one short completion (`max_tokens` 32) per allowlisted alias (embedding aliases skipped, at most 12) with the tenant's key, judged by its body (a JSON `choices` list and no `error`; an empty text from a reasoning model is noted); on azure every alias, and every model in the 24 h spend report, is served by an `azure*` provider | Control API, `az`/`gcloud` |
| `operator-principal` | `hub/values.yaml` gives control-api an OIDC issuer (hub realm, backend audience `control-api`, a group mapped to `hub-admin`). On Azure it also checks the Entra group claim, `mfa.required: false`, read-only hub chat and runners, and records whether the runner controller is on. With `AXLE_OPERATOR_TOKEN`, `GET /api/tenants` must be 200. A bare 401 `invalid token` means the issuer is missing; 401 `audience not accepted` names the audience; 403 `human principal is in no hub-admin group` means the account is not in that group (on Entra, `axle-hub-admins`) | the values half always; the live probe needs `AXLE_OPERATOR_TOKEN` and SKIPs without it |
| `hub-conversation` | the spoke-acceptance pattern: `POST /api/conversations` to `main` on the hub and on each selected tenant; the reply (a run-specific marker) read from the audit (`directive.created` → `directive.done`) within the time box, and present on the hub thread through `hub_chat_get_thread` (Mattermost or Teams) | Control API, `AXLE_OPERATOR_TOKEN` |
| `backup-restore` | the planka backup hook run as a Job (pod template from the cluster: the live hook Job, kept 24 h after each module sync; else the chart rendered with `helm` from the Argo Application, its `$fleet/...` valueFiles read from the `--fleet` checkout and, for a private OCI registry, a `helm registry login` with the provider token (gcloud access token, `az acr login --expose-token`) in a throwaway registry config, logged out after; SKIP with the reason when neither works). A module chart released before these hook changes (no `--verify-only`, no `.sha256` sidecar) SKIPs with "module chart predates the conformance release (module-planka@<version>)" after the backup line; the old `restore.sh` is never run, its object and `.sha256` sidecar; then `restore.sh --verify-only` as a Job with no database environment: download, sidecar match, `pg_restore --list` (custom) or gzip + pg_dump header/footer + statement count (plain). `--drills`: a full restore into a scratch database `<db>_conf_<run>` that the Job creates and drops | kubectl (helm, and gcloud or az for a private chart registry, when the hook Job expired) |
| `spend-report` | `GET /api/fleet/spend?since=24h` has the fleet-spend shape (tenants; window groups of tenant x key alias x model x persona; source; unavailable), lists every roster tenant, and names its providers, mapping each model by alias or upstream id through `/api/llm-proxy/models` (Azure only on azure) | Control API |
| `release-pins` | every running container in platform, hub and tenant namespaces whose repository the fleet pins runs a pinned digest; every image is under `allowedRegistries` (required on azure) | kubectl |
| `secrets-synced` | every ClusterSecretStore, SecretStore and ExternalSecret is Ready | kubectl |
| `tenant-acceptance` | `tools/migrate/test-spoke.sh <slug> --skip-recall` for each selected tenant (`--tenant`, else the roster canary, like every tenant-scoped check), its 15 sections folded in (Argo, gateway, sidecar, overlay, roster, skills, policy, governed MCP, modules, Pulse, LiteLLM key, sidecar backup, audit stream, secrets) | a tenant, bash, kubectl, jq, curl, node, PyYAML, `az`/`gcloud` |
| `axle-mcp-reads` | one call per advertised read tool on `https://mcp.<zone>/mcp`, plus whether `hub/values.yaml` has the setting that family needs. A miss is a note. The check stays PASS. It is not an install gate | network, `AXLE_OPERATOR_TOKEN` for the live calls (the values half runs without it) |

The operator procedure for coverage, a point-in-time restore of one database, a last-resort full restore, and the restore drill is [Backup and disaster recovery](../../docs/runbooks/backup-dr.md). The `backup-restore` row above is the verify-only half of that procedure, and the scratch-database half when `--drills` is set.

"Control API" means the hub token is readable and the Control API answers (`--hub-url`, or kubectl for the
port-forward). In-pod probes run on stdin with `kubectl exec -i`: where the container has bash and curl, the shell
helpers `tools/identity/identity-token.sh` and `tools/objects/axle-objects.sh` from this checkout; in the sidecar
and control-api images (node, no curl) the images' own identity and objects modules, which implement the same
contract. They print one JSON line with statuses, lengths and identity claims, never a token or a secret value.
An image built before plan units A2/A3 has neither module: the probe looks for the files first and that part SKIPs
with "image predates the A2/A3 contract (release <image>@<digest>)" while the parts that ran keep their evidence; a
check with such a part and no FAIL is a SKIP, not a PASS.

## Profiles

| profile | checks |
|---|---|
| `install` | all 18 (`operator-principal`'s live probe and `hub-conversation` SKIP in the install workflow: a person runs them afterwards, see below). `axle-mcp-reads` reports tool misses and does not fail the run |
| `release` | argo-health, admission, edge-certificates, axle-mcp, gateway-signing, litellm-probe-gate, operator-principal, hub-conversation, release-pins, secrets-synced |
| `weekly` | `install` minus hub-conversation |

`--drills` adds the mutating steps to whichever of `admission` and `backup-restore` the profile runs; `--check`
narrows a profile to the named checks.

### The checks a person runs

`operator-principal` requires the backend audience `control-api` in fleet values. The browser's `mcp-axle`
audience belongs to the MCP edge, which exchanges that token before forwarding it to Control API. Do not add
the browser audience to backend trust merely to run conformance; existing configurations accepting both remain
compatible. The separate `axle-mcp` check verifies the human edge's discovery/challenge.

`operator-principal` reads the fleet on every run. Its live probe is `GET /api/tenants` with `AXLE_OPERATOR_TOKEN`,
a hub-admin person's access token from the `mcp-axle` client. Without the token that probe SKIPs and the values
half still FAILs when `controlApi.operator` is missing. A 401 `invalid token` (no reason) means control-api has no
OIDC issuer. A 401 that names the audience or the issuer is that mismatch. A 403 `human principal is in no hub-admin
group` means the token was accepted and the account is not in the hub-admin group (on Entra, `axle-hub-admins`).

`hub-conversation` posts a turn as a hub admin: `POST /api/conversations` and `hub_chat_*` accept only a human
principal (ADR-010), so it needs the same token. Without it the check SKIPs with "needs an operator token: run the spoke-acceptance skill from a hub-admin
session or pass AXLE_OPERATOR_TOKEN". The install workflow (plan unit 26) never holds that token: it must not be
stored as a repository or workflow secret, and under GitHub Actions (`GITHUB_ACTIONS=true`) the tool ignores the
variable and SKIPs. Whenever either check is in the run, `report.md` and `report.json` (`notes`) say so. After
the workflow, a hub admin runs `operator-principal` with the token, then closes `hub-conversation` with the
spoke-acceptance skill (`docs/skills/hub-admin/spoke-acceptance`),
or with `run.py --check operator-principal --check hub-conversation` from their own seat.

## Safety

Read-only except: the scratch namespace `<prefix>conformance-<run>` (tenant-labelled so the tenant admission
bindings apply; created once and deleted at the end of the run, also on failure), the two planka Jobs
(`conformance-backup-<run>`, `conformance-verify-<run>`; deleted at the end, 1 h TTL as a backstop), the object
`conformance/<run id>.txt` the round trip writes and deletes, and `--drills`. A verify Job carries no `PG*`
variables, and the deployed `restore.sh` is checked for `--verify-only` first, so an older script cannot restore.
Nothing reads or writes a tenant's data or PVC. Every check runs in a time box (`--timeout`), every external call
has its own timeout, and a check that overruns is a FAIL with "timed out".

## GCP parity and the weekly hub cron

Provider branches exist only where identity and secrets differ: Key Vault vs Secret Manager (hub token, tenant key,
the secret URLs `secrets-isolation` probes), Entra Workload Identity vs the metadata server (inside the pods'
identity modules), plus the azure-only assertions (split-horizon discovery, Azure-only providers, the immutability
rewrite, a non-empty `allowedRegistries`). Everything else is the same code on both providers.

Brightwire's GCP hub runs the `weekly` profile from a hub cron. The cron itself is an agent-pack change (the
reliability persona's pack), not part of this tool; what it runs:

```
python3 tools/conformance/run.py --provider gcp --fleet <fleet checkout> --profile weekly \
  --report /tmp/conformance-$(date -u +%Y%m%d) --hub-url http://control-api.platform.svc:8080 --hub-token-from env
```

from a pod with a kubectl-capable service account (read-only ClusterRole plus create/delete on namespaces named
`spoke-conformance-*` and on Jobs in the canary's namespace), `AXLE_HUB_TOKEN` from its ExternalSecret and the
canary's LiteLLM key readable through Secret Manager (or skip `litellm-probe-gate` with `--check`). The persona
files `report.md` on the reliability board (`hub-fleet-comms`) and opens a card for every FAIL. GCP-specific SKIPs
the report names on Brightwire's hub today: `admission` notes that `allowedRegistries` is empty (the
foreign-registry rule is not rendered on gcp), `keycloak-brokering` has no split-horizon path to compare.

## Tests

```
python3 -m unittest discover -s tools/conformance/tests
```

`tests/fakes.py` is one Scenario: a fake cluster behind kubectl (objects, admission, exec, Jobs, logs), helm, az,
gcloud and test-spoke.sh, and a fake network (Control API routes, LiteLLM, Keycloak, TLS, plain HTTP). Every check
runs green on gcp and azure and then breaks one thing at a time (`test_checks.py`); profiles, SKIP reasons, exit
codes, the report schema, time boxes and secret hygiene are `test_cli.py`. `test_probes.py` runs the in-pod probes
for real (bash with the shell helpers, node with `services/sidecar` and `services/control-api` modules) against
`tools/objects/node/fake-storage.js` and a fake metadata/Entra server; `test_scripts.py` runs the module
`restore.sh --verify-only` and `backup.sh` under bash with stubs; `test_fleet.py` checks the YAML reader against
PyYAML (when installed) on every values file in the repository.
