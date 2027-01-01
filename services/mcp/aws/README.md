# mcp-aws (MCP server package)

AWS Route53 DNS (hosted zones, records) and STS identity for spoke agents
through the governed gateway with the tenant's own IAM access key. Package
contract: `tools.yaml` (tools with risk tiers; PRD 14).

- Identity: the gateway sets `X-Axle-Tenant` (signed when the public key is
  mounted); the slug selects the tenant's key pair (`credsFor()`); a tenant
  without one fails closed with an `isError` naming
  `int--aws--<slug>--AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`.
- Credentials: `int--aws--<slug>--{AWS_ACCESS_KEY_ID,AWS_SECRET_ACCESS_KEY}`
  (required), `AWS_SESSION_TOKEN`, `AWS_DEFAULT_REGION` (default `us-east-1`),
  `AWS_ROUTE53_HOSTED_ZONE_ID` (zone pin; other zones are refused), synced by
  the per-server SecretStore (KSA `mcp-aws`, IAM prefix `int--aws--`) into
  `/etc/mcp/tenants/<slug>__<KEY>` as optional projected Secrets, read at
  request time.
- Tiers: reads (`aws_sts_whoami`, `aws_route53_list_zones`, `_list_records`,
  `_get_record`); `aws_route53_upsert_record` write; `aws_route53_delete_record`
  destructive (the gateway requires an approval). Writes are also gated by
  `AWS_WRITES_ENABLED=true` (default off). Route53 safety: never NS/SOA; MX and
  mail-authentication records need force; replacing a multi-value TXT set needs
  `expected_values` from `aws_route53_get_record`; zone pin still applies.
- `aws_status` (read) answers without an upstream call; the canary uses it.

Ported from the legacy hub mcp-aws 0.1.0: bearer/`SPOKE_TOKENS` resolution
replaced by the gateway header, `AWS__<SLUG>__*` env replaced by the mounted
tenant credentials; tools, clients and safety tests unchanged.

```bash
npm ci && npm run build && npm test
```
