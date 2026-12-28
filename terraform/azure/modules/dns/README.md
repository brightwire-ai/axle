# modules/dns

Creates the public Azure DNS zone for the delegated platform subdomain (`zone_name`, e.g.
`axle.example.com`) and the edge records.

- `edge_record_type = "A"` (NGINX Gateway Fabric): `@` and `*` A records to `edge_ipv4`.
- `edge_record_type = "CNAME"` (Application Gateway for Containers): `*` CNAME to `edge_cname` (the AGC
  frontend FQDN). AGC has no static IP and a CNAME cannot sit at the apex, so the apex gets no record.
- `none`: zone only.

cert-manager solves DNS-01 in this zone; its identity gets DNS Zone Contributor in `modules/identities`.
No `_acme-challenge` records are managed here: cert-manager writes and removes the TXT records itself, and
Terraform must not own them (it would delete them mid-challenge).

Human step: create NS records for `zone_name` at the parent zone with `name_servers`.

Outputs: `zone_id`, `zone_name`, `name_servers`.
