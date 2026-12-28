# mcp-mercury (MCP server package)

Mercury banking (accounts, transactions, recipients, cards, statements) for
spoke agents through the governed gateway, read-only, with the tenant's own
Mercury API token. Package contract: `tools.yaml` (every tool `read`; PRD 14).

- Identity: the gateway sets `X-Axle-Tenant` (signed when the public key is
  mounted); the slug selects the tenant's token (`credsFor()`); a tenant without
  a token fails closed with an `isError` naming
  `int--mercury--<slug>--MERCURY_BANK_TOKEN` (`MERCURY_API_TOKEN` is accepted as
  an alias), never another tenant's account.
- Credentials: synced by the per-server SecretStore (KSA `mcp-mercury`, IAM
  prefix `int--mercury--`) into `/etc/mcp/tenants/<slug>__<KEY>` as optional
  projected Secrets, read at request time.
- `mercury_status` (read) answers without an upstream call; the canary uses it.

Ported from the legacy hub mcp-mercury 0.2.0: bearer/`SPOKE_TOKENS` resolution
replaced by the gateway header, `MERCURY__<SLUG>__TOKEN` env replaced by the
mounted tenant credential; tools and client unchanged.

```bash
npm ci && npm run build && npm test
```
