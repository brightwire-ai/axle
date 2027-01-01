# Runbook: porting a legacy MCP server to the Axle governed gateway

A customer-built MCP server that a spoke registers for a runtime specialist is a different path: [tenant MCP server onboarding](tenant-mcp-server-onboarding.md).

How a legacy hub MCP server (`infra-config/services/mcp-<name>`) becomes an Axle
MCP server package (`services/mcp/<name>`) that spokes reach only through the
governed gateway (PRD 14, 15; ADR-003). Worked examples: `services/mcp/planka`,
`outlook`, `akaunting`, `serpapi`, `cloudflare`, `crm`.

## 1. The pattern (what changes, what stays)

| Legacy hub server | Axle package |
|---|---|
| `Authorization: Bearer <spoke token>` -> `SPOKE_TOKENS` token map -> slug | The gateway authenticates the tenant and sets `X-Axle-Tenant` (Ed25519 `X-Axle-Tenant-Signature` verified when `AXLE_TENANT_PUBLIC_KEY_FILE` is mounted). `src/tenant-header.ts`, copied verbatim. Nothing else in the request may name a tenant. |
| Per-tenant secrets as env (`CF__<SLUG>__API_TOKEN`, one ESO Secret for all tenants) | Secret Manager `int--<name>--<slug>--<KEY>` (PRD 15 server-first prefix), one `ExternalSecret` per (tenant, key) rendered by `charts/axle-hub/templates/mcp/servers.yaml`, mounted as optional projected Secrets at `/etc/mcp/tenants/<slug>__<KEY>` and read **at request time** (`src/tenants.ts`, `credsFor()`). A missing secret is a per-tenant `isError` naming the entry ("`<Integration>` is not configured for tenant '<slug>': Secret Manager entry `int--...` is missing"), never a crash, never another tenant's credential. |
| Shared fleet-wide key (legacy serpapi `admin--SERPAPI_KEY`) | Per-tenant key; the shared key is copied once per tenant that keeps the tool. |
| Writes gated by an env kill switch | Kept (`MCP_<NAME>_ALLOW_WRITES`, `CF_WRITES_ENABLED`, `MCP_CRM_WRITE_MODE`) **and** every tool carries a risk tier in `tools.yaml`; the gateway allows `read`, audits `write`, and answers 403 `approval_required` for `destructive` (Control API approvals are a follow-up). Delete-class tools are `destructive`. |
| `MCP_ALLOW_NO_AUTH` | Removed. There is no anonymous mode. |
| Tool names | Kept (migrated personas and `toolFilter`s reference them). Add `<name>_status` (read, no upstream call) as the canary smoke tool. |
| Provider client, safety rules, formatters | Ported unchanged where possible; `strict` + `noUncheckedIndexedAccess` usually need a few `!`. |
| `console.log("[slug] ...")` | One JSON line per mutation (`type: mcp.mutation`, tenant, tool, ids and field **keys**, never values); errors scrubbed of tokens/keys. |

Network: ingress to `mcp-<name>` is the gateway only (`axle-ingress-mcp-<name>`
plus the namespace-wide `axle-ingress-mcp-servers`). Egress to SaaS APIs uses
the platform `internet:443` baseline (record the hosts in `tools.yaml`
`spec.egress`). A server that calls INTO a tenant module (planka, crm) needs a
`platformNetwork.egress.toTenantNamespaces` entry in the fleet's
`bootstrap/values/axle-platform.yaml` (podSelector `app.kubernetes.io/name:
mcp-<name>`, the module port) and the module chart must admit that label.

## 2. Package layout

```
services/mcp/<name>/
  tools.yaml            McpServerManifest: credentials.keys, egress hosts, tools -> tier (the contract)
  package.json          @axle/mcp-<name>, deps pinned exactly as planka, scripts build/start/test
  tsconfig.json         strict, NodeNext, noUncheckedIndexedAccess (copy from planka)
  Dockerfile            multi-stage node:22-bookworm-slim (digest-pinned), tests run in the builder, non-root, read-only root
  cloudbuild.yaml       build -> smoke -> push -> resolve digest -> cosign sign (KMS); only _IMAGE/_CONTEXT differ
  README.md             identity, credentials, tiers, what changed from legacy
  src/server.ts         createApp()/buildMcpServer(slug, resolver, ...); /healthz, POST /mcp stateless Streamable HTTP
  src/tenants.ts        DirCredSource (request-time files) | EnvCredSource (tests), TenantResolver.credsFor/hasCreds, NotConfiguredError
  src/tenant-header.ts  copied from planka
  src/<provider>.ts     client bound to one TenantCreds; never logs the credential
  src/test/manifest.test.ts   tools.yaml == registered tools, tiers valid; 401 without header; tools/list 200; unconfigured tenant -> isError naming the secret; writes denied by kill switch
  src/test/tenants.test.ts    resolved-slug-only, fail closed, request-time dir reads, header signature checks
  src/test/<provider>.test.ts client/formatters with mocked fetch (no network)
charts/axle-hub/files/mcp/<name>/tools.yaml   identical copy (tests/test_static.sh)
```

## 3. Checklist

1. Read the legacy server (`infra-config/services/mcp-<name>`, `k8s/platform/mcp-<name>.yaml`
   for env/secret names) and the tenants' converted overlays (`mcp.pending.json`, report).
2. Confirm identity exists: `gcloud iam service-accounts get-iam-policy mcp-<name>@<project>.iam.gserviceaccount.com`
   shows `roles/iam.workloadIdentityUser` for `<project>.svc.id.goog[platform/mcp-<name>]`
   (created by the identities module; no IAM changes from here).
3. Scaffold from planka; write `tools.yaml` first (every tool tiered; reads `read`,
   creates/updates `write`, deletes `destructive`). Credential key names follow
   `tools/migrate/convert-overlay.py` (`INT_KEY_SERVER`, `axle_name_for`) so the tenant
   agents' copied secrets match.
4. `npm install --package-lock-only && npm ci && npm run build && npm test`.
5. Copy `tools.yaml` into `charts/axle-hub/files/mcp/<name>/`; `bash charts/axle-hub/tests/run.sh`.
6. Build and sign from the repo root (Cloud Build SA, KMS cosign key):
   ```bash
   gcloud builds submit --project <project> --config services/mcp/<name>/cloudbuild.yaml \
     --service-account projects/<project>/serviceAccounts/cloud-build@<project>.iam.gserviceaccount.com \
     --substitutions=_TAG=dev-$(git rev-parse --short HEAD),_REVISION=$(git rev-parse HEAD),_KMS_KEY=gcpkms://projects/<project>/locations/<region>/keyRings/axle/cryptoKeys/cosign .
   gcloud builds log <id> | grep -E 'IMAGE_DIGEST|"sign": signed'
   ```
7. Axle PR (services + chart + docs); CI green; squash merge.
8. Publish the chart from a worktree detached at `origin/main`:
   `ALLOW_UNMERGED=1 make push-dev CHARTS=axle-hub FLEET_DIR=<your fleet worktree>`; merge the pin PR.
9. Fleet `hub/values.yaml`: `mcp.servers.<name>` (`enabled`, digest `image`, `gsaEmail`,
   `tenants: [canary, ...]`, `env`) and `governedGateway.tenants.<slug>.servers` for each
   tenant that may call it. Tenants whose `int--<name>--<slug>--*` are not yet in Secret
   Manager can be listed: their credential ExternalSecrets are Ready=True with reason
   `SecretDeleted` (target `deletionPolicy: Delete`: no Kubernetes Secret exists until the
   entry does; the projected mount is optional) and their calls answer "not configured"
   until the secret lands (ESO retries at `mcp.refreshInterval`).
10. Canary: from the canary spoke gateway pod (it holds `MCP_TOKEN`; only `node` is
    installed), `tools/list` then the `<name>_status` tool against
    `http://governed-gateway.platform.svc.cluster.local:8080/mcp/<name>`; expect 200 and
    the gateway audit line `decision: allow`. A destructive tool answers 403 `approval_required`.
11. `tools/migrate/convert-overlay.py` `PORTED` += `<name>` so converted overlays render
    the server live; status note under "### MCP servers".

## 4. Verifying from the canary (no curl in the image)

The canary is the roster's canary spoke, the spoke ADR-017 names (Tenant A is the feature testbed, not the
roster canary). It is not in every server's `tenants` list:
add it, with real or placeholder `int--<server>--<canary>--*` entries, when porting the server (step 9 above).

```bash
kubectl -n spoke-<canary> exec deploy/gateway -c gateway -- node -e '
const body = JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"<name>_status",arguments:{}}});
fetch("http://governed-gateway.platform.svc.cluster.local:8080/mcp/<name>",{method:"POST",
  headers:{"content-type":"application/json",accept:"application/json, text/event-stream",authorization:"Bearer "+process.env.MCP_TOKEN},body})
 .then(async r=>{console.log(r.status); console.log((await r.text()).slice(0,600));});'
```

## 5. Pitfalls seen

- A single all-tenants `ExternalSecret` fails wholesale when one remote key is
  missing and the pod never starts; that is why credentials are one ExternalSecret
  per (tenant, key) and optional projected sources.
- `tsc` type errors do not stop emit, but they fail `npm run build` inside the
  Docker builder: run `npm run build` locally before submitting the Cloud Build.
- Cloud Build logs are `CLOUD_LOGGING_ONLY`: the digest is in `gcloud builds log <id>`
  (`IMAGE_DIGEST ...`), not on the submit console.
- Layering law (CI): no tenant slugs or tenant hostnames in `services/`, `charts/`
  or tests; use `alpha`/`beta`/`example.test`.
