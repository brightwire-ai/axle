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

<!-- BEGIN_TF_DOCS -->
## Requirements

| Name | Version |
| ---- | ------- |
| terraform | >= 1.6.0, < 2.0.0 |
| google | >= 8.0.0, < 9.0.0 |
| google-beta | >= 8.0.0, < 9.0.0 |

## Providers

| Name | Version |
| ---- | ------- |
| google | >= 8.0.0, < 9.0.0 |

## Resources

| Name | Type |
| ---- | ---- |
| [google_certificate_manager_certificate.edge](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_certificate) | resource |
| [google_certificate_manager_certificate.external](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_certificate) | resource |
| [google_certificate_manager_certificate.site](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_certificate) | resource |
| [google_certificate_manager_certificate.tenant](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_certificate) | resource |
| [google_certificate_manager_certificate_map.edge](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_certificate_map) | resource |
| [google_certificate_manager_certificate_map_entry.apex](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_certificate_map_entry) | resource |
| [google_certificate_manager_certificate_map_entry.external](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_certificate_map_entry) | resource |
| [google_certificate_manager_certificate_map_entry.site_host](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_certificate_map_entry) | resource |
| [google_certificate_manager_certificate_map_entry.tenant_host](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_certificate_map_entry) | resource |
| [google_certificate_manager_certificate_map_entry.tenant_wildcard](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_certificate_map_entry) | resource |
| [google_certificate_manager_certificate_map_entry.wildcard](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_certificate_map_entry) | resource |
| [google_certificate_manager_dns_authorization.apex](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_dns_authorization) | resource |
| [google_certificate_manager_dns_authorization.external](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_dns_authorization) | resource |
| [google_certificate_manager_dns_authorization.site](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_dns_authorization) | resource |
| [google_certificate_manager_dns_authorization.tenant](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/certificate_manager_dns_authorization) | resource |
| [google_compute_global_address.edge](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_global_address) | resource |
| [google_dns_record_set.apex_a](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_dns_record_set.dns_authorization](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_dns_record_set.tenant_a](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_dns_record_set.tenant_dns_authorization](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_dns_record_set.tenant_mail_dkim](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_dns_record_set.tenant_mail_mx](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_dns_record_set.tenant_mail_spf](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_dns_record_set.tenant_wildcard_a](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_dns_record_set.wildcard_a](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| dns\_zone\_domain | Delegated subdomain served by the zone, e.g. axle.example.com (trailing dot optional). The certificate covers it and *.<domain>. | `string` | n/a | yes |
| dns\_zone\_name | Cloud DNS managed zone (modules/dns zone\_name) that serves dns\_zone\_domain. | `string` | n/a | yes |
| project\_id | Project that hosts the edge (address, certificates, DNS zone). | `string` | n/a | yes |
| dns\_ttl | TTL for records created in the zone. | `number` | `300` | no |
| external\_hostnames | Hostnames outside dns\_zone\_domain that the shared edge must serve with a valid certificate (a tenant's pre-Axle hostnames at cutover; external.tf). One DNS authorization, certificate and map entry each; the \_acme-challenge CNAME (output external\_dns\_authorization\_records) is published by the operator in the zone that serves the hostname. No DNS record is created here. | `list(string)` | `[]` | no |
| labels | Labels applied to every labelable resource. | `map(string)` | `{}` | no |
| name\_prefix | Prefix for every resource name created here. | `string` | `"axle-edge"` | no |
| site\_custom\_domains | Customer domains of the site module per tenant slug (custom\_domains.tf; plan 3.8.1): the exact hostnames the tenant website answers on (apex and www, no wildcards), and the certificate authorization: lb (default; provisions once the hostname resolves to the edge) or dns (one \_acme-challenge CNAME on the apex; the certificate is issued for <apex> and *.<apex>, so it is ACTIVE before traffic moves and www needs no second record). Mirrors the fleet's spokes/<slug>/modules.yaml site.prod.domains. Names under dns\_zone\_domain are refused (the tenant certificates cover them). | ```map(object({ domains = list(string) authorization = optional(string, "lb") }))``` | `{}` | no |
| tenant\_mail\_dkim | DKIM record per tenant slug as issued by the mail provider for <slug>.<dns\_zone\_domain>: selector (the label before .\_domainkey) and the TXT value (v=DKIM1; k=rsa; p=...). Slugs without an entry get MX and SPF only. | ```map(object({ selector = string value = string }))``` | `{}` | no |
| tenant\_mail\_mx\_rrdatas | MX rrdatas for the tenant receiving domains (provider inbound hosts with priority). | `list(string)` | ```[ "10 mxa.mailgun.org.", "10 mxb.mailgun.org." ]``` | no |
| tenant\_mail\_receiving | Publish MX and SPF (and DKIM when given) for <slug>.<dns\_zone\_domain> of every tenant slug (mail.tf): the standard spoke email channel agents@<slug>.<dns\_zone\_domain>. | `bool` | `false` | no |
| tenant\_mail\_spf | SPF TXT value for the tenant receiving/sending domains. | `string` | `"v=spf1 include:mailgun.org ~all"` | no |
| tenant\_slugs | Tenant slugs that get their own certificate for <slug>.<dns\_zone\_domain> and *.<slug>.<dns\_zone\_domain> (tenants.tf). Mirrors the root tenant\_slugs; the shared apex/wildcard certificate is untouched. | `list(string)` | `[]` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| address | Static external IPv4 address of the shared edge. |
| address\_name | Name of the global address (Gateway spec.addresses NamedAddress). |
| certificate\_id | Full resource id of the managed certificate. |
| certificate\_map\_id | Full resource id of the certificate map. |
| certificate\_map\_name | Certificate map name for the networking.gke.io/certmap Gateway annotation. |
| certificate\_name | Managed certificate name (poll with gcloud certificate-manager certificates describe). |
| dns\_authorization\_record | CNAME published for the DNS authorization. |
| domains | Domains covered by the certificate. |
| external\_certificates | Per external hostname: certificate name, id and Certificate Manager state (PROVISIONING until the \_acme-challenge CNAME is visible in the foreign zone, then ACTIVE). |
| external\_dns\_authorization\_records | Per external hostname: the CNAME (name, type, data) the operator must create in the zone that serves the hostname. |
| site\_certificate\_map\_entries | Hostname -> map entry name for the website custom domains. |
| site\_certificates | Per-tenant website custom-domain certificate (custom\_domains.tf): name, id, domains on the certificate (dns: apex + wildcard; lb: the declared hosts), authorization and Certificate Manager state (PROVISIONING until authorized: DNS CNAME visible for dns, hostname resolving to the edge for lb; then ACTIVE). |
| site\_dns\_authorization\_records | Per-tenant CNAME the customer publishes in their zone for a dns-authorized website certificate: one record, \_acme-challenge.<apex>, covers the apex and the wildcard (keep permanently: renewals). |
| tenant\_certificates | Per-tenant certificate: name, id, domains and Certificate Manager state (PROVISIONING until the DNS authorization is validated, then ACTIVE). |
| tenant\_dns\_authorization\_records | Per-tenant CNAME published for the DNS authorization. |
<!-- END_TF_DOCS -->
