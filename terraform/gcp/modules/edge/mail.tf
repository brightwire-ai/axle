# Per-tenant mail receiving records for the standard spoke email channel
# (docs/prd/spoke-email-channel.md): every tenant gets `agents@<slug>.<apex>`.
# The mailbox is a Mailgun receiving domain `<slug>.<apex>` whose routes forward
# inbound mail to the hub's mail-inbound receiver; Mailgun also sends the
# replies from that domain. This file adds, for every slug in `tenant_slugs`
# while `tenant_mail_receiving` is on:
#
#   - MX  <slug>.<apex>.  -> the receiving MX hosts (Mailgun: mxa/mxb.mailgun.org, priority 10);
#   - TXT <slug>.<apex>.  -> the SPF record authorizing the mail provider to send as the domain;
#   - TXT <selector>._domainkey.<slug>.<apex>. -> the DKIM public key the provider issued for the
#     domain (`tenant_mail_dkim`, one entry per slug, copied from the provider after the domain is
#     created there; a slug without an entry gets MX and SPF only and its replies are unsigned).
#
# MX and TXT at <slug>.<apex> coexist with the A record of tenants.tf (same name, other types).
# The provider domains and routes themselves are provider-side objects (created through its API
# by the operator seat, docs/runbooks/platform-mail.md "Inbound"); this file only publishes the
# records they need. No tenant literals here: slugs arrive through `tenant_slugs` (tfvars).

locals {
  mail_tenants = var.tenant_mail_receiving ? local.tenants : {}
}

resource "google_dns_record_set" "tenant_mail_mx" {
  for_each = local.mail_tenants

  project      = var.project_id
  managed_zone = var.dns_zone_name
  name         = "${each.value.host}."
  type         = "MX"
  ttl          = var.dns_ttl
  rrdatas      = var.tenant_mail_mx_rrdatas
}

resource "google_dns_record_set" "tenant_mail_spf" {
  for_each = local.mail_tenants

  project      = var.project_id
  managed_zone = var.dns_zone_name
  name         = "${each.value.host}."
  type         = "TXT"
  ttl          = var.dns_ttl
  rrdatas      = ["\"${var.tenant_mail_spf}\""]
}

resource "google_dns_record_set" "tenant_mail_dkim" {
  for_each = { for slug, d in var.tenant_mail_dkim : slug => d if contains(keys(local.mail_tenants), slug) }

  project      = var.project_id
  managed_zone = var.dns_zone_name
  name         = "${each.value.selector}._domainkey.${local.tenants[each.key].host}."
  type         = "TXT"
  ttl          = var.dns_ttl
  # Cloud DNS splits TXT strings longer than 255 characters itself when the value is one quoted string.
  rrdatas = ["\"${each.value.value}\""]
}
