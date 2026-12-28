# modules/edge

Shared L7 edge for one Axle hub (plan 4.2, Phase 3 item 4): a global static
IPv4 address, Google-managed certificates, the Certificate Manager map the GKE
Gateway references through `networking.gke.io/certmap`, and the Cloud DNS
records that make both work. The module contains no tenant or hostname
literals; every name is derived from `dns_zone_domain`, `name_prefix` and
`tenant_slugs`.

## What it creates

| Resource | Name | Purpose |
|---|---|---|
| `google_compute_global_address.edge` | `<prefix>-ipv4` | Static address; the Gateway pins it with `spec.addresses` NamedAddress |
| `google_certificate_manager_dns_authorization.apex` | `<prefix>-dns-auth` | Authorizes `<domain>` and `*.<domain>` |
| `google_certificate_manager_certificate.edge` | `<prefix>-cert` | Shared certificate: `<domain>`, `*.<domain>` |
| `google_certificate_manager_certificate_map.edge` | `<prefix>-certmap` | The map the Gateway annotation names |
| `google_certificate_manager_certificate_map_entry.{apex,wildcard}` | `<prefix>-apex`, `<prefix>-wildcard` | Map `<domain>` and `*.<domain>` to the shared certificate |
| `google_dns_record_set.{dns_authorization,apex_a,wildcard_a}` | | `_acme-challenge.<domain>` CNAME, `<domain>` A, `*.<domain>` A |

### Per tenant (`tenants.tf`, one set per slug in `tenant_slugs`)

| Resource | Name | Purpose |
|---|---|---|
| `google_certificate_manager_dns_authorization.tenant[slug]` | `<prefix>-tenant-<slug>-dns-auth` | Authorizes `<slug>.<domain>` and `*.<slug>.<domain>` |
| `google_certificate_manager_certificate.tenant[slug]` | `<prefix>-tenant-<slug>` | Tenant certificate: `<slug>.<domain>`, `*.<slug>.<domain>` |
| `google_certificate_manager_certificate_map_entry.tenant_host[slug]` | `<prefix>-tenant-<slug>` | Exact host `<slug>.<domain>` -> tenant certificate, shared certificate as fallback |
| `google_certificate_manager_certificate_map_entry.tenant_wildcard[slug]` | `<prefix>-tenant-<slug>-wildcard` | `*.<slug>.<domain>` -> tenant certificate |
| `google_dns_record_set.tenant_dns_authorization[slug]` | | `_acme-challenge.<slug>.<domain>` CNAME |
| `google_dns_record_set.tenant_a[slug]` | | `<slug>.<domain>` A -> static address |
| `google_dns_record_set.tenant_wildcard_a[slug]` | | `*.<slug>.<domain>` A -> static address |

### Website custom domains (`custom_domains.tf`, one set per slug in `site_custom_domains`)

| Resource | Name | Purpose |
|---|---|---|
| `google_certificate_manager_dns_authorization.site[slug]` (dns only) | `<prefix>-site-<slug>-dns-auth` | Authorizes `<apex>` and `*.<apex>`; the customer publishes the CNAME from `site_dns_authorization_records` |
| `google_certificate_manager_certificate.site[slug]` | `<prefix>-site-<slug>-<hash>` | Customer certificate: `dns` -> `<apex>`, `*.<apex>` (one authorization; an explicitly listed `www` would need its own); `lb` -> the declared hostnames. `create_before_destroy`, hash of the certificate's domain list in the name |
| `google_certificate_manager_certificate_map_entry.site_host["<slug>/<host>"]` | `<prefix>-site-<slug>-<host-with-dashes>` | Exact hostname -> customer certificate |

No DNS records: the zone is the customer's (docs/runbooks/site-module.md section 8). `lb` authorization
provisions once the hostname resolves to the edge; `dns` provisions before any traffic moves.

### Per external hostname (`external.tf`, one set per name in `external_hostnames`)

A migrating tenant keeps its pre-Axle hostnames (names in a zone this project
does not serve) for a while after cutover. Each gets its own certificate so a
late CNAME never blocks the others; **no DNS record is created here** — the
operator publishes the `_acme-challenge` CNAME from the output in the zone that
serves the name, and points the name's A record at the edge address when the
tenant cuts over. The matching HTTPRoute is the tenant's fleet values
(`charts/axle-spoke` `edge.redirects`, or a module hostname).

| Resource | Name | Purpose |
|---|---|---|
| `google_certificate_manager_dns_authorization.external[host]` | `<prefix>-ext-<host-with-hyphens>-dns-auth` | Authorizes exactly `<host>` (FIXED_RECORD; CNAME published by hand) |
| `google_certificate_manager_certificate.external[host]` | `<prefix>-ext-<host-with-hyphens>` | Certificate for `<host>` |
| `google_certificate_manager_certificate_map_entry.external[host]` | `<prefix>-ext-<host-with-hyphens>` | Exact host -> its certificate |

Outputs: `external_dns_authorization_records` (name, type, data per host: the
CNAMEs to create) and `external_certificates` (state per host; ACTIVE once the
CNAME is visible, typically minutes, up to an hour).

All entries live in the same map, so adding a tenant needs no change to the
Gateway or to `charts/axle-platform` `edge.certMapName`.

## Hostname convention

The shared certificate is a single-level wildcard: `*.<domain>` matches
`x.<domain>` and nothing deeper. Without a tenant certificate, tenant surfaces
must be siblings of the tenant host (`<slug>-boards.<domain>`,
`<slug>-pulse.<domain>`; see `docs/runbooks/module-authoring.md` and
`docs/runbooks/pulse-tenant-content.md`). With the tenant certificate ACTIVE,
hosts under the tenant (`boards.<slug>.<domain>`, `crm.<slug>.<domain>`) are
served with a valid certificate and resolve through the `*.<slug>.<domain>` A
record. Both conventions work at the same time; moving a module hostname is a
fleet values change plus the matching Keycloak redirect URI.

## Why the DNS records look the way they do

- `*.<domain>` does not answer for `x.<slug>.<domain>`: DNS wildcards match
  one label. Hence the explicit `*.<slug>.<domain>` A record.
- `<slug>.<domain>` gets its own A record even though `*.<domain>` exists:
  the `_acme-challenge.<slug>.<domain>` CNAME turns `<slug>.<domain>` into an
  empty non-terminal, and a wildcard never matches a name that exists
  (RFC 4592), so the query would return NODATA.
- The exact-host map entry lists the shared certificate after the tenant
  certificate: Certificate Manager serves the first ACTIVE certificate, so the
  host keeps working while the tenant certificate is PROVISIONING (typically
  minutes after the CNAME is visible, up to an hour).

## Adding a tenant

1. Append the slug to the root `tenant_slugs` (the same list feeds `kms`,
   `storage`, `identities`).
2. `terraform plan -target=module.edge` shows exactly seven additions per new
   slug and no change to `google_certificate_manager_certificate.edge`.
3. After apply, poll `terraform output edge_tenant_certificates` (or
   `gcloud certificate-manager certificates describe <prefix>-tenant-<slug>`)
   until `state = ACTIVE`.
4. Never replace `google_certificate_manager_certificate.edge` in the same
   change: it is live for every hostname today and a replacement drops TLS
   until the new certificate provisions.

## Inputs

| Variable | Default | Notes |
|---|---|---|
| `project_id` | | Project hosting address, certificates, zone |
| `name_prefix` | `axle-edge` | Prefix for every resource name |
| `dns_zone_name` | | `modules/dns` zone name |
| `site_custom_domains` | `{}` | Website custom domains per slug: `{ domains, authorization = lb|dns }` (`custom_domains.tf`) |
| `dns_zone_domain` | | Delegated subdomain, trailing dot optional |
| `dns_ttl` | `300` | TTL for records created here |
| `tenant_slugs` | `[]` | Slugs that get a tenant certificate |
| `labels` | `{}` | Applied to every labelable resource |

## Outputs

`address`, `address_name`, `certificate_map_name`, `certificate_map_id`,
`certificate_id`, `certificate_name`, `dns_authorization_record`, `domains`,
`tenant_certificates` (slug => name, id, domains, state) and
`tenant_dns_authorization_records`.
