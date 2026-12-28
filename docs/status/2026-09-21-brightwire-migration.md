# Status 2026-09-21: Brightwire tenant migration (first real tenant, parallel run)

Plan Section 9 / PRD 23. Fleet plan and per-tenant documents: `your-org-fleet/docs/migration/`
(`README.md`, `inventory-brightwire.md`, `brightwire-data-import.md`, `cutover-brightwire.md`,
`test-brightwire-<ts>.md`). The legacy spoke `client-example` keeps running untouched: no hostname
repointed, nothing paused, cluster read-only except one read-only helper pod for the Mattermost PVC copy
(deleted afterwards).

## Delivered

| Item | Where | State |
|---|---|---|
| Tenant pack `tenant-example` 0.1.0 | agent-packs #6 (+ #8 main workspace fix), Cloud Build `85dde451`, digest `sha256:068e0a9e...` | signed, pushed; extends spoke-base 0.1.0, composes 7 department packs (`compose-pack.sh composes:`), 15 personas with the legacy identity files (sanitized), 40 skills |
| Fleet spoke `spokes/example/` | (import window), test report PR | values (standard, 500 USD, maxPersonas 20, Mattermost channel on, bot-token env), 7 modules empty with schema init, Pulse menu, egress allowlist, roster/bootstrap/`tenantRealms[brightwire]` |
| Tooling | (+ final PR) | `mint-tenant-secrets.sh`; import-state detached-volume fallback and legacy setup-state prune; provision `extraEnv`; test-spoke fixes (format-v1 skill list, `openclaw/main`, in-pod parity, pipefail abort, backup SKIP); convert-overlay main workspace |
| Secrets | Axle Secret Manager | 32-row `secrets-copy.sh` map copied; minted set (gateway, MCP + hash, LiteLLM `tenant-example`/`-chat`, Control API token, Pulse OIDC/auth, module DB passwords and secrets, akaunting) |
| Cloud SQL | `axle-pg`, `axle-mysql` | `planka_brightwire`, `twenty_brightwire`, `mattermost_brightwire`, `openwebui_brightwire`, `brightwire_rag`, `akaunting_brightwire` + roles |
| Spoke | `spoke-example` | gateway 2/2 Running, verify-pack `191 files` + signature ok, roster 15 == legacy 15; state import `sha256sum -c` ok=14059 bad=0 (memory 239 files/54.7 MB, workspace 13.7k files/1.75 GB, tenant-skills `tenant-a-demo`, `website-infra`, MemPalace palace, gmail-ingest) |
| Modules | Argo | planka, twenty, open-webui, mattermost, docs Synced/Healthy (empty, schema init); rag-api Missing (needs `vector` extension: Casey SQL Job); akaunting Degraded (realm client pending the hub sync) |
| Data moved | `gs://example-project-b-brightwire-*` | Pulse buckets (9 dashboards, 11,392 datasets, 1 doc); Mattermost uploads 254 MB + config -> `backups/legacy/20260921T055611Z/mattermost/`; class 5 residue 565 MB -> `backups/legacy/20260921T043732Z/` |
| Keycloak | realm `client-example` | clients pulse/planka/twenty/open-webui/mattermost/docs converged; users `casey`, `garrett` imported (no password, UPDATE_PASSWORD); `antonio-admin`/`gcp-admin` (legacy service identities) not imported |
| Content repo | `your-org/content-repo` | created; brand kit + 4 dashboards published through WIF (`content` workflow green) |

## Pending / Casey steps (details in the fleet docs)

- **GitHub Actions billing** (org `brightwire-ai`): from ~06:55 UTC every job fails to start ("recent account
  payments have failed or your spending limit needs to be increased"). CI-gated merges are blocked:
  agent-packs #8 (main workspace seed), the fleet PR with the test report, and the axle PR with the
  test-spoke/convert-overlay fixes and this note wait for it; the tenant pack 0.1.1 rebuild follows #8.

- Legacy database exports (`gcloud sql export` planka_brightwire, twenty_crm, mattermost, + archives) ->
  `gs://example-project-b-brightwire-backups/legacy/` -> `import-modules.sh brightwire` (`brightwire-data-import.md`).
- SQL hardening Job for the brightwire databases (denied to the agent; also creates `vector` for rag-api).
- Cutover (`cutover-brightwire.md`): certificates for the six legacy hostnames, HTTPRoutes, DNS, `kubectl scale`.

## Open dependencies (other owners)

- Hub `governedGateway.tenants[brightwire]` and `mcp.servers.*.tenants += brightwire` (hub agent): MCP
  `tools/list` answers 403 `policy_denied`; the Planka verify hook fails on it.
- Hub sync failing on `mcp-aws-cred-*` / `mcp-cloudflare-cred-*` ExternalSecrets without Secret Manager
  values (hub agent): blocks the realm-bootstrap PostSync Job, so the `akaunting` client of
  `client-example` is not created yet (`module-akaunting-oidc` SecretSyncedError).
- Gateway image with `@openclaw/mattermost` (memory-parity agent): the channel is enabled but the plugin
  install fails in the current image; bot tokens are wired and become live with the new digest.
- memorySearch index: `agents.defaults.memorySearch` not set in the base yet (memory-parity agent);
  `text-embedding-005` is on the tenant key.
- `agents.defaults.heartbeat.agentId` / `systemAgent.agentId` (spoke base): heartbeats and the memory-core
  dreaming reconciliation stay disabled in the multi-agent roster.

## Test

`test-spoke.sh brightwire --fleet-doc` 2026-09-21T07:06Z (fleet `docs/migration/test-brightwire-20260921T070646Z.md`):
**PASS 17, FAIL 6, SKIP 2**. PASS: Argo spoke app, gateway pod + /healthz, sidecar telemetry, overlay files,
roster 15 == legacy, memorySearch index (embedding log), recall 3/3, skill list, exec denied, modules
twenty/open-webui/mattermost/docs (verify Complete, SSO), Pulse (10 dashboards), LiteLLM key, audit stream.
FAIL: parity 14058/14059 (`overlay/agents.local.json5` edited after the import for the main-workspace fix;
all memory files match), MCP 403 + Planka verify (hub `governedGateway.tenants`), rag-api (`vector`
extension, Casey), akaunting + its OIDC secret (hub sync blocked). SKIP: data counts (Casey), first
sidecar backup not due.

Defects fixed on the way (this PR): test-spoke format-v1 skill list, `openclaw/main` model,
in-pod parity, pipefail abort on a 403 body, backup SKIP before the first schedule; import-state
detached-volume fallback, legacy `.openclaw/workspace-state.json` prune, restart port-forward; provision
`gateway.extraEnv` for `secrets.extra`; convert-overlay explicit main workspace; mint tool (new).
