---
name: aws-route53
description: >-
  Manage customer DNS via the hub-served mcp-aws MCP (Route 53). List zones/records,
  upsert A/CNAME/TXT, prepare Ghost BYO-domain cutovers. IAM credentials stay on the
  hub MCP server — never use local AWS keys. Prefer MCP tools over shell/aws CLI.
metadata:
  owner: tomas-it
  version: 1.0.0
  verification: fixtures/aws-route53.eval.yaml
  origin: "seed shared tier; triage KEEP"
---

# AWS Route 53 (via hub mcp-aws)

Use this when the customer’s DNS is in AWS Route 53 and you need to inspect or
change records for the spoke’s public site (Ghost BYO domain) or related hosts.

## Auth model (MCP — required)

**Do not** look for cloud credentials on the pod; none are mounted (they live with the MCP server).
**Do not** use local SigV4 helpers or the AWS CLI with spoke-mounted credentials.

All AWS calls go through hub MCP server `aws` (mcp-aws in platform ns):

- MCP server name: `aws`
- Tools: `aws_sts_whoami`, `aws_route53_list_zones`, `aws_route53_list_records`,
  `aws_route53_get_record`, `aws_route53_upsert_record`, `aws_route53_delete_record`
- Spoke only sends `tenant--<slug>--MCP_TOKEN` (already in `mcp.local.json5`)
- IAM keys live **only** on the hub `mcp-aws` Deployment (ESO from SM)

If `openclaw mcp probe aws` fails or tools are missing, ask hub to wire
`mcp.servers.aws` + NetPol egress to `mcp-aws` — do not fall back to local keys.

## Tool cookbook

| Goal | Tool | Notes |
|------|------|-------|
| Confirm AWS principal | `aws_sts_whoami` | account/ARN only; no secrets |
| List hosted zones | `aws_route53_list_zones` | pin shown if configured |
| Inventory records | `aws_route53_list_records` | zone id optional when pin set |
| One record | `aws_route53_get_record` | name + type |
| Create/update | `aws_route53_upsert_record` | A/AAAA/CNAME/TXT; refuse NS/SOA; MX needs force=true |
| Delete | `aws_route53_delete_record` | **exact values + matching TTL** required |

### Examples (agent tool calls)

1. `aws_sts_whoami` — expect tenant slug + account id
2. `aws_route53_list_records` — review apex A / www before cutover
3. Upsert apex A to ingress IP after hub cert ready:
   - name: `<customer-domain>` (or apex)
   - type: `A`, ttl: `60`, values: `["136.69.96.63"]`
4. Before delete: `aws_route53_get_record` then pass **same** values **and ttl** to delete

## Ghost BYO domain cutover (spoke vs hub)

| Step | Owner | Notes |
|------|-------|-------|
| Build site on `{slug}-site.the tenant.ai` | **Spoke** | `ghost-cms` skill |
| ManagedCertificate + ingress host | **Hub** | Cert Active before DNS flip |
| Ghost/Pulse canonical URL → customer domain | **Hub** | |
| Upsert Route 53 A/www → ingress IP | **Spoke** (this skill → MCP) | Only after hub confirms cert/ingress |
| Leave MX/O365/QBO/dev alone | **Spoke** | Never touch mail |

**Do not flip production DNS until hub confirms:**
1. ManagedCertificate includes customer apex (+ www if used) and is **Active**
2. Ingress routes those hosts to Ghost
3. An HTTPS fetch of `https://<domain>/` through the `web_fetch` tool returns 200 with a valid certificate (the fetch tool honours the tenant egress allowlist; ask the spoke admin to allow the domain if it is blocked)

## Safety rules

1. **Default read-only** unless the user explicitly asks to change DNS.
2. **Never NS/SOA.** Server refuses; do not attempt workarounds.
3. **Protect mail:** no MX / SPF / DKIM / DMARC / autodiscover unless explicitly requested.
4. Prefer **TTL 60–300** during cutovers.
5. Keep apex + www consistent after cutover (delete conflicting www CNAME before A).
6. For production-impacting changes: show current vs desired before upsert.

## Verification

```bash
```

## Pitfalls

- **Delete needs exact TTL** — default tool TTL may be 300; if record is ttl=60, pass `ttl: 60`.
- **CNAME at apex invalid** — use A. For www, delete Wix CNAME before creating A.
- **No local IAM fallback** — if MCP is down, escalate to hub; do not re-mount keys on the spoke.
- Hub MCP may see multiple zones on the customer account; prefer the pinned zone for this spoke.
