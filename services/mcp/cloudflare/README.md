# mcp-cloudflare (MCP server package)

Cloudflare DNS (zones and records) for spoke agents through the governed
gateway, with the tenant's own scoped Cloudflare API token. Package contract:
`tools.yaml` (tools with risk tiers; PRD 14).

- Identity: the gateway sets `X-Axle-Tenant` (and an Ed25519
  `X-Axle-Tenant-Signature` when `AXLE_TENANT_PUBLIC_KEY_FILE` is mounted). The
  slug selects the tenant's token (`credsFor()`); a tenant without a token fails
  closed with an `isError` result naming the missing Secret Manager entry
  (`int--cloudflare--<slug>--CLOUDFLARE_API_TOKEN`), never another tenant's.
- Credentials: Secret Manager `int--cloudflare--<slug>--CLOUDFLARE_API_TOKEN`
  (required), `--CLOUDFLARE_ACCOUNT_ID` (account filter) and
  `--CLOUDFLARE_ZONE_ID` (zone pin: other zone ids are refused), each synced by
  the per-server SecretStore (KSA `mcp-cloudflare`, IAM prefix
  `int--cloudflare--`) into `/etc/mcp/tenants/<slug>__<KEY>` as its own optional
  projected Secret. Files are read at request time (no restart for new tenants).
- Tiers: reads; `cf_upsert_record` write; `cf_delete_record` destructive (the
  gateway requires an approval). Writes are also gated by `CF_WRITES_ENABLED=true`
  (coarse kill switch, default off).
- DNS safety: NS/SOA are never mutated, MX needs `force=true`, default write
  types A/AAAA/CNAME/TXT, default DNS-only. These rules apply to the record
  being changed, including when a caller supplies `record_id`. `zone_id`,
  `record_id`, and a configured zone pin must be 32-character hex ids.
- `cf_status` (read) answers without an upstream call; the canary uses it as
  the smoke tool.

Ported from the legacy hub mcp-cloudflare 0.1.0: bearer/`SPOKE_TOKENS`
resolution replaced by the gateway header, `CF__<SLUG>__*` env replaced by the
mounted tenant credentials, tool names unchanged, `cf_delete_record` moved to
the destructive tier.

```bash
npm ci && npm run build && npm test
```
