variable "project_id" {
  description = "Project that hosts the edge (address, certificates, DNS zone)."
  type        = string
}

variable "name_prefix" {
  description = "Prefix for every resource name created here."
  type        = string
  default     = "axle-edge"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,40}[a-z0-9]$", var.name_prefix))
    error_message = "name_prefix must be a lowercase DNS-style name."
  }
}

variable "dns_zone_name" {
  description = "Cloud DNS managed zone (modules/dns zone_name) that serves dns_zone_domain."
  type        = string
}

variable "dns_zone_domain" {
  description = "Delegated subdomain served by the zone, e.g. axle.example.com (trailing dot optional). The certificate covers it and *.<domain>."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9-]+\\.)+[a-z]{2,}\\.?$", var.dns_zone_domain))
    error_message = "dns_zone_domain must be a DNS name such as axle.example.com."
  }
}

variable "dns_ttl" {
  description = "TTL for records created in the zone."
  type        = number
  default     = 300
}

variable "labels" {
  description = "Labels applied to every labelable resource."
  type        = map(string)
  default     = {}
}

variable "tenant_slugs" {
  description = "Tenant slugs that get their own certificate for <slug>.<dns_zone_domain> and *.<slug>.<dns_zone_domain> (tenants.tf). Mirrors the root tenant_slugs; the shared apex/wildcard certificate is untouched."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for s in var.tenant_slugs : can(regex("^[a-z][a-z0-9-]{1,22}$", s))])
    error_message = "Tenant slugs must be 2-23 chars of lowercase letters, digits and hyphens, starting with a letter."
  }
}

variable "tenant_mail_receiving" {
  description = "Publish MX and SPF (and DKIM when given) for <slug>.<dns_zone_domain> of every tenant slug (mail.tf): the standard spoke email channel agents@<slug>.<dns_zone_domain>."
  type        = bool
  default     = false
}

variable "tenant_mail_mx_rrdatas" {
  description = "MX rrdatas for the tenant receiving domains (provider inbound hosts with priority)."
  type        = list(string)
  default     = ["10 mxa.mailgun.org.", "10 mxb.mailgun.org."]
}

variable "tenant_mail_spf" {
  description = "SPF TXT value for the tenant receiving/sending domains."
  type        = string
  default     = "v=spf1 include:mailgun.org ~all"
}

variable "tenant_mail_dkim" {
  description = "DKIM record per tenant slug as issued by the mail provider for <slug>.<dns_zone_domain>: selector (the label before ._domainkey) and the TXT value (v=DKIM1; k=rsa; p=...). Slugs without an entry get MX and SPF only."
  type = map(object({
    selector = string
    value    = string
  }))
  default = {}

  validation {
    condition     = alltrue([for s, d in var.tenant_mail_dkim : can(regex("^[a-z0-9-]+$", d.selector)) && startswith(d.value, "v=DKIM1")])
    error_message = "tenant_mail_dkim entries need a DNS-label selector and a value starting with v=DKIM1."
  }
}

variable "site_custom_domains" {
  description = "Customer domains of the site module per tenant slug (custom_domains.tf; plan 3.8.1): the exact hostnames the tenant website answers on (apex and www, no wildcards), and the certificate authorization: lb (default; provisions once the hostname resolves to the edge) or dns (one _acme-challenge CNAME on the apex; the certificate is issued for <apex> and *.<apex>, so it is ACTIVE before traffic moves and www needs no second record). Mirrors the fleet's spokes/<slug>/modules.yaml site.prod.domains. Names under dns_zone_domain are refused (the tenant certificates cover them)."
  type = map(object({
    domains       = list(string)
    authorization = optional(string, "lb")
  }))
  default = {}

  validation {
    condition     = alltrue([for s, d in var.site_custom_domains : can(regex("^[a-z][a-z0-9-]{1,22}$", s))])
    error_message = "site_custom_domains keys must be tenant slugs (2-23 chars of lowercase letters, digits and hyphens, starting with a letter)."
  }
  validation {
    condition     = alltrue([for s, d in var.site_custom_domains : length(d.domains) > 0 && alltrue([for h in d.domains : can(regex("^([a-z0-9-]+\\.)+[a-z]{2,}$", h))])])
    error_message = "site_custom_domains[*].domains must be non-empty lists of DNS names such as example.com or www.example.com (no wildcards, no trailing dot)."
  }
  validation {
    condition     = alltrue([for s, d in var.site_custom_domains : alltrue([for h in d.domains : !endswith(h, ".${trimsuffix(var.dns_zone_domain, ".")}") && h != trimsuffix(var.dns_zone_domain, ".")])])
    error_message = "site_custom_domains must not name hosts under dns_zone_domain: the platform and tenant certificates already cover them."
  }
  validation {
    condition     = alltrue([for s, d in var.site_custom_domains : contains(["lb", "dns"], d.authorization)])
    error_message = "site_custom_domains[*].authorization must be lb or dns."
  }
  validation {
    condition = alltrue([
      for s, d in var.site_custom_domains : d.authorization != "dns" || alltrue([
        for h in d.domains : length(split(".", h)) <= length(split(".", [for a in d.domains : a if alltrue([for b in d.domains : b == a || endswith(b, ".${a}")])][0])) + 1
      ])
    ])
    error_message = "site_custom_domains with authorization = dns: every host must be the apex or one label below it (the certificate is <apex> + *.<apex>; deeper hosts need lb authorization or their own entry)."
  }
  validation {
    condition     = alltrue([for s, d in var.site_custom_domains : alltrue([for h in d.domains : length("${var.name_prefix}-site-${s}-${replace(h, ".", "-")}") <= 63])])
    error_message = "site_custom_domains: <name_prefix>-site-<slug>-<host-with-dashes> must fit a 63-character resource name."
  }
  validation {
    condition     = alltrue([for s, d in var.site_custom_domains : length([for a in d.domains : a if alltrue([for b in d.domains : b == a || endswith(b, ".${a}")])]) == 1])
    error_message = "site_custom_domains[*].domains must share one apex (e.g. [example.com, www.example.com]); one entry per apex."
  }
}
variable "external_hostnames" {
  description = "Hostnames outside dns_zone_domain that the shared edge must serve with a valid certificate (a tenant's pre-Axle hostnames at cutover; external.tf). One DNS authorization, certificate and map entry each; the _acme-challenge CNAME (output external_dns_authorization_records) is published by the operator in the zone that serves the hostname. No DNS record is created here."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for h in var.external_hostnames : can(regex("^([a-z0-9-]+\\.)+[a-z]{2,}\\.?$", h)) && trimsuffix(h, ".") != trimsuffix(var.dns_zone_domain, ".") && !endswith(trimsuffix(h, "."), ".${trimsuffix(var.dns_zone_domain, ".")}")])
    error_message = "external_hostnames must be DNS names outside dns_zone_domain (names inside the zone are covered by the shared and tenant certificates)."
  }
}
