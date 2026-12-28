# mcp-fireflies (MCP server package)

Fireflies.ai meeting transcripts (list, get) for spoke agents through the
governed gateway with the tenant's own Fireflies API key. Package contract:
`tools.yaml` (every tool `read`; PRD 14).

- Identity: the gateway sets `X-Axle-Tenant` (signed when the public key is
  mounted); the slug selects the tenant's key (`credsFor()`); a tenant without a
  key fails closed with an `isError` naming `int--fireflies--<slug>--FIREFLIES_API_KEY`.
- Credentials: synced by the per-server SecretStore (KSA `mcp-fireflies`, IAM
  prefix `int--fireflies--`) into `/etc/mcp/tenants/<slug>__FIREFLIES_API_KEY`
  as an optional projected Secret, read at request time. `FIREFLIES_API_URL`
  overrides the GraphQL endpoint.
- `fireflies_status` (read) answers without an upstream call; the canary uses it.

Ported from the legacy hub mcp-fireflies 0.2.0: bearer/`SPOKE_TOKENS` resolution
replaced by the gateway header, `FIREFLIES__<SLUG>__KEY` env replaced by the
mounted tenant credential; tools, client and formatters (and their tests) unchanged.

```bash
npm ci && npm run build && npm test
```
