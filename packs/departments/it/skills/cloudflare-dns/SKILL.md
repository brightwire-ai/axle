---
name: cloudflare-dns
description: >-
  Manage customer DNS via the hub-served mcp-cloudflare MCP. List zones/records,
  upsert A/CNAME/TXT, prepare Ghost BYO-domain cutovers. Cloudflare API tokens
  stay on the hub MCP server — never use local CF tokens. Prefer MCP tools over
  curl to api.cloudflare.com.
metadata:
  owner: tomas-it
  version: 1.0.0
  verification: fixtures/cloudflare-dns.eval.yaml
  origin: "seed shared tier; triage KEEP"
---

# Cloudflare DNS (via hub mcp-cloudflare)

Use when the customer’s DNS is in **Cloudflare** and you need to inspect or
change records for the spoke’s public site (Ghost BYO domain) or related hosts.

## Auth model (MCP — required)

**Do not** look for provider tokens on the pod; none are mounted (they live with the MCP server).
**Do not** curl `api.cloudflare.com` with a spoke-mounted token.

All Cloudflare calls go through hub MCP server `cloudflare` (mcp-cloudflare in platform ns):

- MCP server name: `cloudflare`
- Tools: `cf_verify_token`, `cf_list_zones`, `cf_list_records`, `cf_get_record`,
  `cf_upsert_record`, `cf_delete_record`
- Spoke only sends `tenant--<slug>--MCP_TOKEN` (already in `mcp.local.json5`)
- CF API tokens live **only** on the hub `mcp-cloudflare` Deployment (ESO from SM)

If MCP probe fails or tools are missing, ask hub to wire `mcp.servers.cloudflare`
+ NetPol egress to `mcp-cloudflare` — do not fall back to local keys.

## Tool cookbook

| Goal | Tool | Notes |
|------|------|-------|
| Confirm token/tenant | `cf_verify_token` | status only; never secrets |
| List zones | `cf_list_zones` | pin shown if configured |
| Inventory records | `cf_list_records` | zone id optional when pin set |
| One record | `cf_get_record` | by `record_id` or name+type |
| Create/update | `cf_upsert_record` | A/AAAA/CNAME/TXT; refuse NS/SOA; MX needs force=true |
| Delete | `cf_delete_record` | prefer `record_id`; or name+type[+content] |

### Examples

1. `cf_list_zones` — expect the customer apex (e.g. `<customer-domain>`)
2. `cf_list_records` — review apex A / www before cutover
3. Upsert apex A to ingress IP after hub cert ready (DNS-only; `proxied` default false)
4. Before delete: `cf_get_record` then delete by id

## Ghost BYO domain cutover (spoke vs hub)

| Step | Owner | Notes |
|------|-------|-------|
| Build site on `{slug}-site.the tenant.ai` | **Spoke** | `ghost-cms` skill |
| ManagedCertificate + ingress host | **Hub** | Cert Active before DNS flip |
| Ghost/Pulse canonical URL → customer domain | **Hub** | |
| Upsert Cloudflare A/www → ingress IP | **Spoke** (this skill → MCP) | Only after hub confirms cert/ingress |
| Leave MX/O365/mail alone | **Spoke** | Never touch mail |

**Do not flip production DNS until hub confirms:**
1. ManagedCertificate includes customer apex (+ www if used) and is **Active**
2. Ingress routes those hosts to Ghost
3. An HTTPS fetch of `https://<domain>/` through the `web_fetch` tool returns 200 with a valid certificate (the fetch tool honours the tenant egress allowlist; ask the spoke admin to allow the domain if it is blocked)

Orange-cloud (proxied) is **not** required for GKE ManagedCertificate; prefer DNS-only.

## Safety rules

1. **Default read-only** unless the user explicitly asks to change DNS.
2. **Never NS/SOA.** Server refuses; do not attempt workarounds.
3. **Protect mail:** no MX / SPF / DKIM / DMARC unless explicitly requested (`force=true` for MX only).
4. Prefer **TTL 60–300** during cutovers.
5. Keep apex + www consistent after cutover.
6. For production-impacting changes: show current vs desired before upsert.

## Verification

```bash
(Resolve the record through the Cloudflare MCP read tool; there is no shell for `dig`.)
# From spoke: MCP tools list includes cf_* ; cf_list_zones shows customer zone
# CF API token must NOT appear in spoke gateway env
```

## Related

- Hub server: `infra-config/services/mcp-cloudflare`
- Plan: `docs/mcp-cloudflare-tdd-plan.md`
- Sibling: `aws-route53` (Route 53 via mcp-aws)
