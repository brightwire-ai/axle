# mcp-crm (MCP server package)

Twenty CRM for a tenant's Twenty module (`modules/twenty`), exposed to spoke
agents through the governed gateway: generic object CRUD over any Twenty object
(including custom objects) plus schema introspection. Package contract:
`tools.yaml` (tools with risk tiers; PRD 14).

- Identity: the gateway sets `X-Axle-Tenant` (and an Ed25519
  `X-Axle-Tenant-Signature` when `AXLE_TENANT_PUBLIC_KEY_FILE` is mounted). The
  slug selects the tenant's Twenty API key and in-cluster URL (`credsFor()`); a
  tenant without a key fails closed with an `isError` result naming the missing
  Secret Manager entry (`int--crm--<slug>--API_KEY`), never another tenant's CRM.
- Credentials: Secret Manager `int--crm--<slug>--API_KEY` (a Twenty workspace
  API key minted in the tenant's own Twenty, Settings -> API & Webhooks; the
  name `modules/twenty/module.yaml` declares) and optional `int--crm--<slug>--URL`,
  synced by the per-server SecretStore (KSA `mcp-crm`, IAM prefix `int--crm--`)
  into `/etc/mcp/tenants/<slug>__<KEY>` as optional projected Secrets, read at
  request time. Upstream URL from `CRM_URL_TEMPLATE`
  (`http://twenty-api.spoke-{slug}.svc.cluster.local:3000`, the module's
  unproxied API Service) unless the tenant's `URL` overrides it.
- Network: platform -> tenant namespace on 3000 through
  `platformNetwork.egress.toTenantNamespaces` (fleet `bootstrap/values/axle-platform.yaml`,
  podSelector `app.kubernetes.io/name: mcp-crm`); module-twenty admits ingress
  from that label.
- Tiers: reads; create/update/note/task write; `crm_delete_record` destructive
  (the gateway requires an approval). On top of the gateway policy,
  `MCP_CRM_WRITE_MODE` none|safe|full (per tenant `MCP_CRM_WRITE_MODE__<SLUG>`)
  is the coarse kill switch, default `none`.
- `crm_status` (read) answers without an upstream call; the canary uses it as
  the smoke tool.
- `crm_query_records` (read) forwards `depth` (`0..2`, default `1`; defaults to
  `0` when `compact: true` and `depth` is omitted), supports cursor pagination
  (`cursor` / `startingAfter` -> `starting_after`, `endingBefore` ->
  `ending_before`), field projection (`fields` and `compact: true` — on
  `opportunities`, projects `id`, `name`, `stage`, `amount`, `closeDate`,
  owner/assignee/point-of-contact, and dated next-step fields without relation
  graphs), and always returns valid JSON `{ records, totalReturned, totalCount,
  hasMore, incomplete, clipped, nextCursor, pageInfo, depth, compact }` instead
  of silently slicing at 12,000 characters.
  - **Filter syntax (server-side, preferred for large collections):** Twenty REST
    `filter` expressions such as `stage[eq]:NEW`, `name[ilike]:"%Acme%"`,
    `closeDate[gte]:"2026-01-01T00:00:00Z"`, comma-separated AND
    (`stage[neq]:LOST,closeDate[lte]:"2026-12-31"`), or `or(...)`.
  - **Free-text `search`:** Twenty REST collection endpoints ignore `?search=`,
    so `mcp-crm` verifies `search` terms case-insensitively across record values
    over paged fetches and returns an empty `records` list on a miss (never an
    unrelated record).

Ported from the legacy hub mcp-crm 0.2.0 (agent-first CRUD): bearer/`SPOKE_TOKENS`
resolution replaced by the gateway header, `TWENTY__<SLUG>__{URL,KEY}` env
replaced by the mounted tenant credentials, tool names, Twenty client, error
reshaping and write-mode policy unchanged.

```bash
npm ci && npm run build && npm test
```
