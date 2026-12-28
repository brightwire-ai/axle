# mcp-serpapi (MCP server package)

SerpApi search (web, shopping, maps, scholar, news, local, images) for spoke
agents through the governed gateway, with the tenant's own SerpApi key.
Package contract: `tools.yaml` (tools with risk tiers; PRD 14). Every tool is a
read: SerpApi holds no tenant data and nothing is mutated.

- Identity: the gateway sets `X-Axle-Tenant` (and an Ed25519
  `X-Axle-Tenant-Signature` when `AXLE_TENANT_PUBLIC_KEY_FILE` is mounted). The
  slug selects the tenant's key (`credsFor()`); a tenant without a key fails
  closed with an `isError` result that names the missing Secret Manager entry
  (`int--serpapi--<slug>--SERPAPI_API_KEY`), never another tenant's key.
- Credentials: Secret Manager `int--serpapi--<slug>--SERPAPI_API_KEY`, synced by
  the per-server SecretStore (KSA `mcp-serpapi`, IAM prefix `int--serpapi--`)
  into `/etc/mcp/tenants/<slug>__SERPAPI_API_KEY` (one optional projected
  Secret per tenant credential). Files are read at request time, so a tenant
  whose key lands after the pod started needs no restart.
- `serpapi_status` (read) answers without an upstream call; the canary uses it
  as the smoke tool.

Ported from the legacy hub mcp-serpapi 0.2.0: bearer/`SPOKE_TOKENS` resolution
replaced by the gateway header, the fleet-wide shared key replaced by a
per-tenant key, tool names and result shapes unchanged so migrated personas and
tool filters keep working.

```bash
npm ci && npm run build && npm test
```

## Operator setup

Shared spoke guidance lives in `packs/spoke-base/skills/serpapi/SKILL.md` and
`docs/skills/spoke/serpapi/SKILL.md`. The skill does not grant access; operators opt each
tenant and persona in explicitly:

1. **Enable the server for the tenant:** Configure `mcp.servers.serpapi` in hub chart values
   (digest-pinned image) and list the tenant slug in `governedGateway.tenants.<slug>.servers`.
2. **Provision the tenant key in the approved hub-side secret store:** Store the tenant's own
   key at `int--serpapi--<slug>--SERPAPI_API_KEY`. The server reads synced files at request
   time, so adding a key needs no pod restart. Never place key values in skill files, agent
   context, issues, or logs.
3. **Grant explicit per-agent tool access (least privilege):** Enumerate only the specific
   read-only tools from `tools.yaml` that each intended persona needs in pack/overlay tool
   policy — `serpapi__serpapi_status`, `serpapi__web_search`, `serpapi__shopping_search`,
   `serpapi__maps_search`, `serpapi__scholar_search`, `serpapi__news_search`,
   `serpapi__local_search`, `serpapi__images_search`. Avoid granting a `serpapi__*` wildcard,
   which would automatically expose future tools added under the namespace. Keep unintended
   personas without the grant.
4. **Verify positive and negative paths:**
   - Enabled tenant + granted persona: call `serpapi__serpapi_status` (expect
     `"configured": true`) and run one sample `serpapi__web_search` call.
   - Tenant without a key: confirm `serpapi__serpapi_status` returns `"configured": false`
     and search calls fail closed with an actionable `int--serpapi--<slug>--SERPAPI_API_KEY`
     error without leaking any other tenant's key.
   - Persona without the tool grant: confirm the ungranted `serpapi__<tool>` entries are absent
     and cannot be invoked.
