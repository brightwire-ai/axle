# axle-spoke

One Axle tenant namespace. Rendered once per `spokes/<slug>/` directory by the
`spokes` ApplicationSet in `charts/axle-argocd-bootstrap`, which passes
`tenant.slug` and `tenant.profile` as Helm parameters and feeds
`values.yaml`, `modules.yaml`, `pulse-values.yaml` and `egress-allowlist.yaml`
from that directory as value files. The chart knows no tenants: every name,
hostname, digest and bucket comes from the fleet repo.

The namespace itself is created by Argo (`CreateNamespace=true` with
`managedNamespaceMetadata` carrying the T1 labels). `namespace.create=true`
is the opt-in alternative when the tenant AppProject allows the Namespace kind.

## What it renders

| Wave | Object | Purpose | PRD |
|---|---|---|---|
| -10 | `ServiceAccount/gateway` | No token, no cloud identity. Unused unless `sidecar.enabled=false` | 9.1 |
| -10 | `ServiceAccount/sidecar` | Workload Identity to `tenant.gsaEmail`; annotated `axle.dev/needs-k8s-api`; the pod's SA | 10.4 |
| -10 | `ServiceAccount/external-secrets` | Workload Identity to the tenant GSA for the SecretStore | T5 |
| -10 | `Role/sidecar`, `RoleBinding/sidecar` | get/list/watch pods (plus delete only when `sidecar.restart.mode=pod-delete`); get/watch/patch ConfigMap `axle-directives`; create events. Nothing else, no other Roles | ADR-002 |
| -10 | `NetworkPolicy/*` | default-deny; DNS; gateway egress to llm-proxy, governed-gateway, control-api, egress-proxy and Google APIs; ingress from the shared Gateway namespace; sidecar ingress from control-api; sidecar egress to the API server (`network.apiServer.cidrs`, sidecar only); opt-in Cloud SQL for pods labelled `axle.dev/cloudsql-client`; opt-in same-namespace | T2, T3, M3 |
| -8 | `SecretStore/gcp-secret-manager` | GCP Secret Manager, WI auth via `external-secrets` KSA | T5 |
| -6 | `ExternalSecret/gateway-tokens` | `tenant--<slug>--GATEWAY_AUTH_TOKEN`, `--LLM_PROXY_KEY`, `--MCP_TOKEN` | 9.1 |
| -5 | `PersistentVolumeClaim/openclaw-state` | overlay, workspace, memory, sessions, tenant-skills, runtime (size per profile) | 10.2 |
| -3 | `ConfigMap/openclaw-base` | Operator-owned `openclaw.json` plus `axle-tenant.json` metadata for the sidecar | 10.5 |
| -3 | `ConfigMap/gateway-env` | Non-secret env: paths, read-only flag, include roots, proxy vars | |
| -3 | `ConfigMap/axle-policy` | `policy.json` for the policy-engine plugin | 17 |
| -3 | `ConfigMap/axle-directives` | Empty; Control API annotates, sidecar writes results | ADR-003 |
| -3 | `ConfigMap/agent-db-migrate` | Read-only `stamp_verify.py` verifier mounted only by `agent-db-migrate` | |
| 0 | `Deployment/gateway` | init `unpack-pack`, `verify-pack`, `compose-config`, `agent-db-migrate`, `sidecar`; container `gateway` | 10.1 |
| 5 | `Service/gateway`, `HTTPRoute/gateway` | ClusterIP; route for `tenant.hostname` on the shared Gateway | Plan 5.1.4 |
| 8-10 | `pulse.*` (gated) | ServiceAccount (WI to the tenant GSA), ConfigMap `pulse-config` + `pulse-gcp-credential`, ExternalSecret `pulse-secrets`, Deployment, Service, NetworkPolicy, HTTPRoute (`<slug>-pulse.<domain>`) | 22, 22.1 |

Modules are flags only. See `templates/modules/README.md`.

## Configuration composition

`openclaw.json` lives in a ConfigMap mounted at `/axle/base` and the gateway
runs with:

```
OPENCLAW_CONFIG_PATH=/axle/base/openclaw.json
OPENCLAW_CONFIG_READONLY=1
OPENCLAW_STATE_DIR=/home/node/.openclaw/runtime
OPENCLAW_INCLUDE_ROOTS=/home/node/.openclaw/overlay:/axle/policy
```

OpenClaw 2026.9.5 treats the config as immutable under `OPENCLAW_CONFIG_READONLY`
and confines `$include` to the config directory unless `OPENCLAW_INCLUDE_ROOTS`
admits more. The base `$include`s the four tenant overlay files:

| Base key | Overlay file | Owner |
|---|---|---|
| `agents.$include` (+ `agents.defaults` sibling) | `overlay/agents.local.json5` | tenant: `agents.entries` |
| `channels.$include` (+ per-channel `enabled` siblings) | `overlay/accounts.local.json5` | tenant: channel accounts |
| `bindings.$include` | `overlay/bindings.local.json5` | tenant: account to persona routing |
| `mcp.servers.$include` | `overlay/mcp.local.json5` | tenant: governed-gateway client entries |
| `plugins.entries.policy-engine.config.$include` | `/axle/policy/policy.json` | operator |

Sibling keys beside a `$include` override the included file, which is how the
base keeps enable flags, model defaults, session limits and plugin settings
even if an overlay tries to set them. Includes admitted through
`OPENCLAW_INCLUDE_ROOTS` are read-only for OpenClaw-owned writes, so the agent
process cannot write its own overlay; the Control API does, through the
sidecar (PRD 12.3). `compose-config` seeds the overlay files from
`/axle/pack/defaults/` on first boot only and never overwrites an existing file, except when
`pack.refreshPersonaPolicy` is set: then every boot copies `skills`, `tools`, `subagents`, and `model`
(primary and fallbacks) from the pack's `defaults/agents.local.json5` onto each pack seat. A pack entry
that omits `model` leaves the live model. `pack.seatModelOverrides.<id>` replaces the pack chain for that
seat and is the durable form of a Control API model edit; without it, a persona request's `model` lasts
only until the next boot. `sidecar.modelAuthChain.keepAsWritten` (default empty) names planning seats
whose chain the sidecar keeps exactly as written on a gateway signed in to a subscription. The list is
passed to the sidecar only when it is non-empty. Coding seats and runtime specialist tiers are unchanged.
The same init container then pins `engineering` to `gateway.models.coding`
(`litellm/default`) and removes every per-persona `subagents.model`. `models.providers.openai.agentRuntime.id`
stays `openclaw` and `plugins.deny` keeps `codex`. It also seeds each persona's
workspace files (`defaults/personas/<id>/{SOUL,AGENTS,IDENTITY,MEMORY}.md` into
`workspace/<id>/`) with `{KEY}` placeholders filled from `pack.placeholders` (fleet-owned
operator facts such as `HUB_OPERATOR`, `AXLE_PROJECT`, `TENANT_ROSTER`; the pack itself names no
tenant, project or hostname), again only when the file does not exist: the agent's own edits, an
imported state tree and OpenClaw's bootstrap templates are never replaced. When `pack.refreshPersonaFiles`
refreshes `main`'s `AGENTS.md`, `compose-config` preserves any existing sidecar-managed
`<!-- axle:specialist-directory:start -->`...`<!-- axle:specialist-directory:end -->` block.
OpenClaw 2026.10.35 retired `TOOLS.md` from `WORKSPACE_BOOTSTRAP_FILENAMES`, so the sidecar maintains
the live Specialist Directory inside that marker-delimited `## Specialists` section of `AGENTS.md` /
`main/AGENTS.md` (reloaded from disk on every turn), removes stale sidecar-authored `TOOLS.md` files,
and strips any frozen empty-roster or legacy directory block that `openclaw doctor --fix` merged into
`AGENTS.md`.

`tools.agentToAgent` is off and `tools.sessions.visibility` is `self` unless the fleet sets
`gateway.agents.agentToAgent.enabled: true` with the pack roster ids in `allow` and
`gateway.agents.sessionsVisibility: all` (reviewer seat PRD 3.6): then the gateway's own personas may
`sessions_send` to each other and see each other's sessions. The allowlist never names another
gateway (peer sends do not cross gateways) and the receiving persona's `tools.deny` still applies.
The default model catalog carries `default` and `gemini-2.5-pro` (the second family the standard
`reviewer` persona runs on).

`tools.exec` is absent from the base and `tools.deny: [exec, process, openclaw, gateway]`
is set unless `profiles.<profile>.exec.enabled` and `exec.sandboxed` are both true,
in which case an allowlist exec block is rendered and the deny list keeps
`openclaw` and `gateway` (gateway restart and system control belong to the
sidecar's directives, never to a persona). Unsandboxed exec fails the render.

The built-in `cron` tool is not in that deny list. Hub seats that already allow it keep using it for pack-style jobs. A spoke whose people share one fronted seat does not get that tool: `gateway.userCron` (default off) loads `plugins/user-cron` instead. While it is on, the plugin blocks raw `cron` and registers `user_cron`, which creates one-shot (`at`) and recurring (5-field cron, IANA timezone) jobs through `openclaw cron` and limits list, pause, resume, and delete to the signed-in person. Pack-declared jobs stay on the `pack.crons` applier. The pack still has to allow `user_cron` on that seat.

## Agent-DB migration at boot (`gateway.agentDbMigrate`)

When `gateway.agentDbMigrate.enabled` is true (the default), the pod runs an `agent-db-migrate` init container after `compose-config` and before `sidecar` and `gateway`, mounting `ConfigMap/agent-db-migrate` (`stamp_verify.py`) read-only at `/axle/agent-db-migrate`. On every boot both `compose-config` and `agent-db-migrate` sweep orphaned `runtime/tmp/openclaw-*/openclaw-sqlite-readonly-v2-*` directories (strictly contained inside `runtime/tmp` via realpath checks, skipping symlinks, and logging the swept count and reclaimed bytes). Before running any verifier code or touching databases or stamps, `agent-db-migrate` reads the mounted `stamp_verify.py` bytes once (following Kubernetes ConfigMap symlinks), verifies their SHA-256 against `AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256` (computed from the exact bytes serialized into `ConfigMap/agent-db-migrate` via `toJson` and mirrored in `checksum/agent-db-verify`), and executes those verified bytes in-memory without re-reading from disk or writing `.pyc` files; a missing, malformed, or mismatched hash fails closed. On OpenClaw `>= 2026.10.0`:

- It never trusts `runtime/state/.agent-db-migrated-<version>` blindly. On every boot, `stamp_verify.py` re-reads the full `runtime/agents/*/agent/openclaw-agent.sqlite` inventory and validates every database's `PRAGMA user_version` (including committed WAL frames without creating `-shm`) against `gateway.agentDbMigrate.targetSchemaVersion` (default `27`, tied to the chart's pinned OpenClaw release via `axle-spoke.agentDbMigrateSchemaMap` and `axle-spoke.agentDbMigrateRequiredSchema`, which fails rendering if `Chart.yaml` `appVersion` has no entry) as well as stamp consistency (`openclawVersion`, `schemaVersion`, `dbCount`).
- **Verified release-to-schema enforcement (render time and startup):** `axle-spoke.agentDbMigrateSchemaMap` holds the single verified OpenClaw release-to-schema mapping (initially `{"2026.10.35": 27}`; every new OpenClaw release must add a verified entry), and both render-time validation and the `agent-db-migrate` startup check consume it with no downgrade bypass. At render time, rendering fails for any image if `gateway.agentDbMigrate.targetSchemaVersion` is below the mapped schema for `Chart.yaml` `appVersion`, or if `appVersion` has no entry. At startup, right after `openclaw --version` and before any stamp or database handling, `agent-db-migrate` looks up the exact detected version string in the embedded mapping (a suffixed variant counts as unknown) and refuses any target below the mapped schema, or below the highest known schema when the detected version is unknown or unparseable. Equal or higher targets pass this check; pre-`2026.10` runtimes still skip `doctor` for databases at or below `targetSchemaVersion` while refusing databases newer than `targetSchemaVersion`.
- When every discovered database independently verifies at `targetSchemaVersion` and only the stamp is missing or stale (such as the second boot of a fresh install or after adding/removing an agent), it writes an `fsync`-durable verified stamp without running `doctor` or requiring migration-sized free space.
- Downgrades are refused on both `>= 2026.10.0` and pre-`2026.10` runtimes: if any database has `PRAGMA user_version > targetSchemaVersion`, it exits non-zero before reusing or writing any stamp, before the free-space check, and without removing any existing stamp or running `doctor`.
- When no agent databases exist and no stamp claims databases existed, it exits cleanly without calling `doctor` and does **not** write a stamp, so a database restored later is migrated on the next boot. A pre-existing `skipped: no-agent-dbs` stamp is re-checked and replaced once a database appears.
- Intentional fail-closed guards reject malformed, oversized, or symlinked stamps, symlinked paths/directories/databases/sidecars (no-follow `O_NOFOLLOW` traversal), hot rollback journals (`-journal`), pre-2026.10 mixed or `v0` databases, and an empty database inventory paired with a stamp claiming `dbCount > 0`.
- **Recovery for malformed stamps or empty inventory with an existing stamp:** first verify that the `openclaw-state` PVC is mounted properly and the expected agent directories exist (an empty inventory may indicate a missing volume mount or data loss). Only after confirming the state is intentional (for example after an intentional agent reset or a crash-truncated stamp), remove `runtime/state/.agent-db-migrated-<version>` and restart the gateway pod so the next boot re-verifies and regenerates the stamp.
- Stale stamps paired with databases below `targetSchemaVersion` are removed only after the free-space check passes, then `openclaw doctor --fix --non-interactive` runs.
- It checks free disk space on the state volume (`free >= sum(agent DB sizes) + gateway.agentDbMigrate.minFreeHeadroomMiB`, default `1024` MiB) before migrating and exits without touching any database or existing stamp if space is insufficient.
- It runs `openclaw doctor --fix --non-interactive` with a timeout of `gateway.agentDbMigrate.maxMinutes` (default `45` minutes).
- It accepts doctor exit `0` only when every agent database independently verifies at `targetSchemaVersion`. Doctor exit `1` (no service manager in a container) is tolerated only when `stamp_verify.py` independently reports complete verification at `targetSchemaVersion`. Any other exit code, signal, timeout, mixed schema version, or incomplete progress fails closed without writing a stamp.
- Stamp writes use a randomized temp file (cleaning up leftover regular `.tmp` files for the same stamp without following symlinks), `fchmod(0640)`, file `fsync`, atomic `os.replace`, and directory `fsync`, then re-run `stamp_verify.py` read-only to confirm completion before exiting `0`.

Take a snapshot of the `openclaw-state` persistent volume before the first `2026.9.5` -> `2026.10.35` rollout. A large multi-GB state volume can take 30–40 minutes on that first boot while `openclaw doctor --fix` runs integrity checks and writes `.bak` copies beside each database (kept for operator cleanup). On OpenClaw `2026.10.35`, `doctor --fix` also migrates any remaining `TOOLS.md` into `AGENTS.md` under `## Tools` -> `### Local notes (migrated from TOOLS.md)` and removes `TOOLS.md`; the sidecar reconciles `AGENTS.md` / `main/AGENTS.md` afterwards, stripping any legacy sidecar-authored block so no frozen empty-roster text remains.

## Web fetch through the operator proxy

When the tenant proxy is enabled or `platform.egressProxy.url` is configured, the
base enables `tools.web.fetch.useTrustedEnvProxy`. This applies to spokes and the
hub-agent gateway. OpenClaw's guarded fetch needs this explicit opt-in in addition
to `HTTP_PROXY` and `HTTPS_PROXY`; otherwise requests may attempt blocked direct
connections. An operator can explicitly disable it through
`gateway.baseConfigOverrides.tools.web.fetch.useTrustedEnvProxy: false`.

The selected proxy must exist and admit the destination. A tenant proxy uses
`egress.allowlist`; keep preview and production website hosts in that tenant's
fleet allowlist when agents need to verify them. SSRF checks, Squid's private-IP
and port denials, and NetworkPolicy remain enforced. The fetch tool stays subject
to each persona's tool grants. Verify deployment by invoking the actual
`web_fetch` tool against an allowed public destination and checking that private
and unapproved destinations are refused.

## Agent browser (`gateway.browser`)

Image and network path: `services/browser-image/README.md`. When `gateway.browser.enabled`, `egress.proxy.enabled`
and `images.browser` (digest) are all set, the chart renders:

- a `browser` container (headless Chromium, DevTools on `127.0.0.1:<cdpPort>`, no port on the pod IP, memory
  emptyDirs for `/tmp` and `/dev/shm`)
- `browser` in `plugins.allow` + `plugins.entries`, and `browser.profiles.openclaw = {cdpUrl, attachOnly: true}`
  in `openclaw.json` (SSRF policy left strict)
- a Squid `browse` port (`proxyPort`, default 3129) on the tenant egress proxy, and the matching Service port and
  NetworkPolicy ports. `webAccess: allowlist` (the default) admits `egress.allowlist` on that port, plus this
  tenant's Pulse host when `pulse.enabled` and `pulse.hostname` are set, plus exact hostnames in
  `gateway.browser.browseAllowlist` (browse port only; not the gateway proxy port). `webAccess: open` is an
  explicit opt-in: any process in the gateway pod can reach the open web through 3129, because the browser
  container shares the gateway pod's network namespace and the proxy NetworkPolicy admits the whole pod.
  Isolated spokes must not set `open`.

With any of the three missing, `openclaw.json` keeps `browser.enabled: false` and no container renders. Per-persona
`tools.allow` lists in the overlay must name `browser` for that persona to see the tool.

## Memory planes (`gateway.memory`)

Runbook: `docs/runbooks/agent-memory.md`. Everything here is base-owned; the tenant overlay
cannot switch a plane off or point it elsewhere.

| Key | Renders | Default |
|---|---|---|
| `memory.search.*` | `memory.search` (OpenClaw memorySearch): provider `openai` against `platform.llmProxy.url/v1`, `apiKey: "${LLM_PROXY_KEY}"` (the tenant virtual key from the `gateway-tokens` Secret, resolved by OpenClaw at load, never inline), `model` `text-embedding-005`, sources `memory` + `sessions`, `experimental.sessionMemory`, `fallback: none` | enabled |
| `memory.mempalace.*` | `mcp.servers.mempalace`: stdio `mempalace-mcp --palace <state>/mempalace/palace` from the gateway image, `HOME`/`MEMPALACE_CONFIG_DIR` on the PVC tree `mempalace` (mounted; `compose-config` seeds `palace/`, `config/` and links `.cache/chroma` to the model baked in the image); the gateway container also gets an emptyDir at `/home/node/.cache` with the same link plus `MEMPALACE_CONFIG_DIR`/offline flags in `gateway-env`, so the `mempalace` CLI works from the container shell (chromadb's embedder ignores `XDG_CACHE_HOME`); `sidecar.backupInclude` carries `mempalace` | enabled |
| `memory.mempalace.transport` | `stdio` (default): the server above, one child per session. `http` (PRD D14): one `mempalace serve` container `mempalace-hub` in the gateway pod on `127.0.0.1:<httpPort>` (gateway image, same `HOME`/config dir/offline flags and state mounts as the child, own resources, TCP probes) is the single long-lived writer, and `mcp.servers.mempalace` becomes `{url, transport: streamable-http, headers.Authorization: "Bearer ${<tokenKey>}"}`; the key is synced into `gateway-tokens` from `tenant--<slug>--MEMPALACE_HUB_TOKEN`. A file-backed palace allows one writer, so under `stdio` only the first seat that writes can write | `stdio` |
| `memory.mempalace.legacy.*` | with `enabled: true`, a second stdio server `mcp.servers.mempalace-legacy` = `mempalace-mcp --palace <state>/mempalace/<dir> --read-only` over a palace carried from a previous platform (default `dir: palace-legacy`); every hit carries the `mempalace-legacy` tool prefix, so legacy recall stays possible and clearly historical while `palace` starts clean (runbook "Legacy memory") | disabled |
| `memory.rag.*` | `mcp.servers.rag`: stdio `/axle/bin/rag-mcp` with `RAG_URL` (`http://rag-api.<ns>.svc:8100`) and the bearer from `gateway-tokens/<tokenKey>` (synced from `tenant--<slug>--RAG_API_TOKEN`); gateway egress rule to the module pods | disabled; enable with the `rag-api` module |
| `openaiCompat.*` | `gateway.http.endpoints.chatCompletions.enabled`: OpenAI-compatible `POST /v1/chat/completions` and `GET /v1/models` on the gateway port, gateway-token auth, one model `openclaw/<agentId>` per roster agent; `NetworkPolicy/gateway-ingress-from-chat` admits the pods in `ingressFrom.podLabels` (same namespace) on that port | disabled; enable with the `open-webui` module's `agents.enabled` (`docs/runbooks/chat-module.md`) |

The tenant virtual key's allowlist must include the embedding model
(fleet `policies/model-allowlist.yaml`), or indexing fails closed and
`openclaw memory status` reports the provider error.

Channel plugins: `@openclaw/mattermost` and `@openclaw/msteams` are baked into the
gateway image inside OpenClaw's bundled root
(`/opt/openclaw/lib/node_modules/openclaw/dist/extensions/<id>`), so the loader
finds them with origin `bundled` and the chart adds no `plugins.load.paths` entry
for them (a path-loaded copy is origin `config`, which OpenClaw 2026.9.5 refuses
`openChannelIngressQueue`; see `docs/runbooks/channels.md`). The `plugins.allow`
id, the `plugins.entries.<id>.enabled` flag, the `channels.<id>` block (`baseUrl`,
`botToken: "${MATTERMOST_BOT_TOKEN}"`, `requireMention`, `implicitMentions`, private-network
allowance) and the Secret key sync are rendered only while
`gateway.channels.<id>.enabled` is true. Accounts and bindings stay in the overlay.
Mattermost is mention-only: `requireMention` defaults to true and all three
`implicitMentions` (`threadParticipation`, `replyToBot`, `quotedBot`) default to
false, so a bot that was mentioned at the start of a thread does not answer later
posts there unless they mention it again. OpenClaw ships all three as true.
Teams adds the webhook port and HTTPRoute rule (`channels.msteams.webhook.path`
plus `channels.msteams.legacyWebhook` for OpenClaw 2026.10.35); the plugin answers
401 on its own port, so the LB relies on the Service-wide `HealthCheckPolicy`
(`gateway.healthCheckPolicy`, probing `/health` on the gateway port, one policy per
Service) instead of its default `GET /` (`docs/runbooks/channels.md` 5b).

## Pack mount

The pack image is a separate, signed OCI image. `unpack-pack` runs it and
copies `/pack` into an `emptyDir`; `verify-pack` checks the manifest signature
(`pack.sig`, a cosign `sign-blob` over `pack.yaml` made with the KMS signing
key) and then every file's sha256 against `pack.yaml`; the gateway mounts
`skills/`, `plugins/` and
`pack.yaml` from that `emptyDir` read-only. An `image:` volume would avoid the
copy but is beta in Kubernetes 1.31 and not available on Autopilot.

With `pack.verify.signature.enabled=true` and `pack.verify.signature.publicKey`
(the SPKI PEM from `agent-packs/keys/cosign.pub`) the key is rendered into
ConfigMap `pack-signing-key`, mounted at `/axle/keys`, and checked with node's
`crypto.verify` (ECDSA P-256 / SHA-256, DER, base64) inside the gateway image:
no cosign binary and no cloud IAM in the pod. `publicKeyRef` and the keyless
pair remain for images that carry cosign. A pack whose `pack.yaml` was edited
after signing, or that ships no `pack.sig`, fails the init container and the
pod never starts (S3, drill "Pack tamper").

## Identity and network

The pod runs as `ServiceAccount/sidecar` so that the axle-platform admission
policy accepts the projected API token, which only the `sidecar` container
mounts. The gateway container has no token file. Both containers share the pod
network, so the network policy is per pod: there is no rule for the metadata
server, which means the gateway container cannot obtain the tenant Google
identity through GKE Workload Identity. When
`sidecar.identity.workloadIdentityProvider` is set the sidecar authenticates
with a projected token exchanged at STS (Workload Identity Federation), for
which the `googleApis` CIDRs are allowed. The `iam.gke.io/gcp-service-account`
annotation is still rendered for `external-secrets`, whose token exchange is
done by the ESO controller.

The database (Cloud SQL private IP, or the Azure Flexible Server subnet) is reachable only by pods
labelled `axle.dev/cloudsql-client: "true"` (module workloads). The gateway pod never carries that
label. `network.database.{cidrs,ports}` is the provider-neutral name of `network.cloudSql.*`; each
key, when set, wins over the `cloudSql` one, so a GCP fleet that sets only `cloudSql` renders as
before (plan unit A5).

## Hub mode

`hub.enabled: true` deploys the same chart as the hub gateway (PRD 11, plan Section 8): the
`hub` pack (Carlos and the specialists) in the platform-owned `hub` namespace, delivered by a
second hub Application (`bootstrap/hub-agents.yaml` in the fleet) sourcing this chart with
`hub/agents-values.yaml`. Exactly four things differ from a spoke:

| | spoke | hub mode |
|---|---|---|
| namespace | `spoke-<slug>` (ApplicationSet creates and labels it) | `tenant.slug` as-is (`hub`, created by axle-platform; not labelled `axle.dev/tenant`, so tenant admission policies and the spoke ApplicationSet never touch it) |
| pod identity | `ServiceAccount/sidecar` (tenant GSA) | `ServiceAccount/gateway` = KSA `hub/gateway`, WI-bound to the hub gateway GSA (`tenant.gsaEmail`); it carries the sidecar annotations, the projected API token is still mounted only in the sidecar container, and no `sidecar`/`external-secrets` SA is created |
| secrets | per-namespace `SecretStore` through `external-secrets` KSA, names `tenant--<slug>--<KEY>` | no store; `ExternalSecret/gateway-tokens` references the platform `ClusterSecretStore` (`hub.clusterSecretStore`, which admits `hub`), names `<hub.secretPrefix><KEY>` (`platform--hub-agents--LLM_PROXY_KEY`, ...) |
| Kubernetes access | sidecar only | sidecar only. **Phase 6 decision:** the hub gateway gets no Kubernetes token and no kubectl; hub personas read cluster state through the Control API (`telemetry`, `tenants`, `audit`) and change it through PRs (Control API `runners`, GitHub App) |

Everything else (pack verify, overlay seeding, profiles, NetworkPolicies, sidecar directives,
backups to `sidecar.backupBucket`) is the spoke contract unchanged. Per-persona Control API
tokens and Mattermost bot tokens reach the gateway as `secrets.extra` keys plus
`gateway.extraEnv` `secretKeyRef`s. `tests/test_hub_mode.sh` asserts the table above and that
the spoke defaults do not move.

## Mail -> CRM ingest (`mailCrmIngest`)

One nightly job for every spoke, switched on per spoke in the fleet (agent-packs spoke-base skill
`mail-crm-ingest`). With `mailCrmIngest.enabled` the chart:

- adds a platform cron to `ConfigMap/pack-crons` `settings.json` (`platformCrons`, declaration key
  `axle.platform.mail-crm-ingest`); the pack-crons applier converges it next to the pack's crons, and
  `deliver: <channel>:channel:<id>` (+ `account`) announces the report there;
- enforces `mode` through the job's tool allowlist: `dry-run` gets the provider's read tools
  (`gmail__*` or `outlook__*` list/search/get) and CRM read tools only; `apply` adds
  `crm_create_record`, `crm_update_record`, `crm_create_note`; delete is never allowed;
- writes `mail-crm-ingest.settings.json` (provider, mode, lookback, note detail, internal domains,
  ignore lists of domains, emails and companies) into every persona workspace at boot, platform-owned.

`mailCrmIngest.settingsOnly` (default false) seeds the same settings file without registering the
platform scan cron: no inbox scan, CRM writes, jobs, or delivery. With `enabled: false` it requires
`mode: dry-run` (the chart fails the render otherwise) and always writes `mode: dry-run` into the
settings file. `enabled: true` is unchanged and supersedes settingsOnly for cron registration.

Which mailboxes the job reads is the hub's decision, not the spoke's: `gmail_list_mailboxes` (hub
gmail allowlist) or `outlook_list_mailboxes` (hub outlook tenant policy `mailReadMailboxes`, else the
directory). The persona named in `agent` needs `<provider>__*` and `crm__*` in its tool policy.

## Values the fleet repo is expected to set

```yaml
profile: standard
tenant:
  hostname: <slug>.<spoke-domain>
  gsaEmail: spoke-<slug>@<project>.iam.gserviceaccount.com
pack:
  name: spoke-base
  version: 1.2.3
  image: <registry>/packs/spoke-base@sha256:<digest>
budgets: { monthlyUsd: 250, softAlertPercent: 80, hardStop: true }
egress: { allowlistRef: default }
modules: { planka: { enabled: true } }
```

Hub-wide values (images, platform endpoints, `secrets.projectId`,
`secrets.cluster`, `network.database.cidrs` or `network.cloudSql.cidrs`, `edge.*`) come from
`versions.yaml` / hub values and are merged by the ApplicationSet, not written
per spoke. `schemas/spoke-values.schema.json` is the per-spoke contract;
`values.schema.json` here is the superset the chart enforces at render time.

## Argo notes

- `ConfigMap/axle-directives` is runtime state. The Application needs
  `ignoreDifferences` on its `metadata.annotations` and `data`, or selfHeal
  reverts every directive.
- The shared Gateway's HTTPS listener must allow routes from namespaces
  selected by `axle.dev/tenant`.
- `ExternalSecret` targets use `deletionPolicy: Retain`; the PVC is kept when
  the Application is deleted (`preserveResourcesOnDeletion`).
- **Gateway scheduling priority (`gateway.priorityClassName`):** defaults to
  `""` (omitted) so chart upgrades never fail Pod admission before
  `axle-platform` has created `PriorityClass/axle-gateway`. Follow chart-first
  adoption: adopt `axle-platform` first and confirm `axle-gateway` exists on the
  cluster, then set `gateway.priorityClassName: axle-gateway` (or a fleet-defined
  non-system `PriorityClass`) in `hub/agents-values.yaml` and
  `spokes/<slug>/values.yaml`. Reserved `system-*` names are rejected.

## Tests

```
tests/run.sh                 # runs every tests/test_*.sh
HELM=/path/to/helm tests/run.sh
KUBECONFORM=/path/to/kubeconform tests/run.sh   # adds schema validation
```

Tests that need `helm` print `SKIP` when it is not on PATH.
