# VPC, GKE subnet with secondary ranges, Cloud NAT, Private Google Access,
# Private Service Access range for Cloud SQL, and the firewall baseline.
#
# Firewall baseline (plan 4.2, PRD S4):
#   * deny all ingress at the lowest priority
#   * allow IAP TCP forwarding (35.235.240.0/20) to tag `workstation` on 22
#   * allow Google health-check ranges (for the shared edge / NEGs)
#   * optional: allow internal traffic between the VPC's own ranges
#   * NO 0.0.0.0/0 SSH or RDP, ever.

locals {
  labels = merge(var.labels, {
    axle-component  = "network"
    axle-managed-by = "terraform"
  })

  # Google-published ranges. Do not widen.
  iap_forwarding_range      = "35.235.240.0/20"
  google_health_check_cidrs = ["130.211.0.0/22", "35.191.0.0/16"]

  internal_ranges = [var.subnet_cidr, var.pods_cidr, var.services_cidr]
}

resource "google_compute_network" "vpc" {
  project                                   = var.project_id
  name                                      = var.network_name
  auto_create_subnetworks                   = false
  routing_mode                              = "REGIONAL"
  delete_default_routes_on_create           = false
  network_firewall_policy_enforcement_order = "AFTER_CLASSIC_FIREWALL"
  description                               = "Axle hub VPC (managed by Terraform)"
}

resource "google_compute_subnetwork" "gke" {
  project                  = var.project_id
  name                     = var.subnet_name
  region                   = var.region
  network                  = google_compute_network.vpc.id
  ip_cidr_range            = var.subnet_cidr
  private_ip_google_access = true
  purpose                  = "PRIVATE"
  stack_type               = "IPV4_ONLY"

  secondary_ip_range {
    range_name    = var.pods_range_name
    ip_cidr_range = var.pods_cidr
  }

  secondary_ip_range {
    range_name    = var.services_range_name
    ip_cidr_range = var.services_cidr
  }

  log_config {
    aggregation_interval = "INTERVAL_5_MIN"
    flow_sampling        = var.flow_log_sampling
    metadata             = "INCLUDE_ALL_METADATA"
  }
}

# Regional external HTTPS load balancers (Gateway API, gke-l7-regional-external-managed)
# require a proxy-only subnet in the region.
resource "google_compute_subnetwork" "proxy_only" {
  count = var.create_proxy_only_subnet ? 1 : 0

  project       = var.project_id
  name          = "${var.subnet_name}-proxy-only"
  region        = var.region
  network       = google_compute_network.vpc.id
  ip_cidr_range = var.proxy_only_cidr
  purpose       = "REGIONAL_MANAGED_PROXY"
  role          = "ACTIVE"
}

# ---------------------------------------------------------------------------
# Cloud NAT (egress for private nodes and the workstation)
# ---------------------------------------------------------------------------

resource "google_compute_router" "nat" {
  count = var.enable_nat ? 1 : 0

  project = var.project_id
  name    = "${var.network_name}-router"
  region  = var.region
  network = google_compute_network.vpc.id
}

resource "google_compute_router_nat" "nat" {
  count = var.enable_nat ? 1 : 0

  project                             = var.project_id
  name                                = "${var.network_name}-nat"
  router                              = google_compute_router.nat[0].name
  region                              = var.region
  nat_ip_allocate_option              = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat  = "ALL_SUBNETWORKS_ALL_IP_RANGES"
  enable_endpoint_independent_mapping = false
  min_ports_per_vm                    = var.nat_min_ports_per_vm

  log_config {
    enable = true
    filter = var.nat_log_filter
  }
}

# ---------------------------------------------------------------------------
# Private Service Access (Cloud SQL private IP)
# ---------------------------------------------------------------------------

resource "google_compute_global_address" "psa" {
  project       = var.project_id
  name          = "${var.network_name}-psa"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  address       = var.psa_range_address
  prefix_length = var.psa_range_prefix_length
  network       = google_compute_network.vpc.id
  labels        = local.labels
}

resource "google_service_networking_connection" "psa" {
  network                 = google_compute_network.vpc.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.psa.name]
  # Keep the peering when this resource is removed from state; deleting a
  # peering with live Cloud SQL instances fails and blocks destroys.
  deletion_policy = "ABANDON"
}

# ---------------------------------------------------------------------------
# Firewall baseline
# ---------------------------------------------------------------------------

resource "google_compute_firewall" "deny_all_ingress" {
  project     = var.project_id
  name        = "${var.network_name}-deny-all-ingress"
  network     = google_compute_network.vpc.name
  direction   = "INGRESS"
  priority    = 65534
  description = "Baseline: deny all ingress not explicitly allowed by a higher-priority rule."

  source_ranges = ["0.0.0.0/0"]

  deny {
    protocol = "all"
  }

  log_config {
    metadata = "EXCLUDE_ALL_METADATA"
  }
}

resource "google_compute_firewall" "allow_iap_ssh_workstation" {
  project     = var.project_id
  name        = "${var.network_name}-allow-iap-ssh-workstation"
  network     = google_compute_network.vpc.name
  direction   = "INGRESS"
  priority    = 1000
  description = "Allow SSH from the IAP TCP-forwarding range only, only to instances tagged ${var.workstation_tag}."

  source_ranges = [local.iap_forwarding_range]
  target_tags   = [var.workstation_tag]

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }

  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

resource "google_compute_firewall" "allow_google_health_checks" {
  project     = var.project_id
  name        = "${var.network_name}-allow-health-checks"
  network     = google_compute_network.vpc.name
  direction   = "INGRESS"
  priority    = 1000
  description = "Allow Google Cloud load balancer health checks (GKE Gateway / NEG backends)."

  source_ranges = local.google_health_check_cidrs

  allow {
    protocol = "tcp"
  }
}

resource "google_compute_firewall" "allow_internal" {
  count = var.allow_internal ? 1 : 0

  project     = var.project_id
  name        = "${var.network_name}-allow-internal"
  network     = google_compute_network.vpc.name
  direction   = "INGRESS"
  priority    = 1100
  description = "Allow traffic between this VPC's node, pod and service ranges. Tenant isolation is enforced by Kubernetes NetworkPolicy (PRD T2/T3), not by VPC firewall."

  source_ranges = local.internal_ranges

  allow {
    protocol = "tcp"
  }
  allow {
    protocol = "udp"
  }
  allow {
    protocol = "icmp"
  }
}

# ---------------------------------------------------------------------------
# Private Google Access DNS: *.googleapis.com -> restricted.googleapis.com VIP
# ---------------------------------------------------------------------------

resource "google_dns_managed_zone" "googleapis" {
  count = var.enable_googleapis_private_dns ? 1 : 0

  project     = var.project_id
  name        = "${var.network_name}-googleapis"
  dns_name    = "googleapis.com."
  description = "Private Google Access: route Google APIs to the restricted VIP (managed by Terraform)"
  visibility  = "private"
  labels      = local.labels

  private_visibility_config {
    networks {
      network_url = google_compute_network.vpc.id
    }
  }
}

resource "google_dns_record_set" "googleapis_restricted_a" {
  count = var.enable_googleapis_private_dns ? 1 : 0

  project      = var.project_id
  managed_zone = google_dns_managed_zone.googleapis[0].name
  name         = "restricted.googleapis.com."
  type         = "A"
  ttl          = 300
  rrdatas      = ["199.36.153.4", "199.36.153.5", "199.36.153.6", "199.36.153.7"]
}

# Google Workspace APIs are not VPC Service Controls services, so the restricted
# VIP returns HTTP 403 for Drive, Docs, Sheets, Slides, Gmail and Calendar. Exact records
# take precedence over the restricted wildcard and route only those APIs through
# the Private Google Access VIP; cloud control-plane APIs remain restricted.
resource "google_dns_record_set" "googleapis_private_a" {
  count = var.enable_googleapis_private_dns ? 1 : 0

  project      = var.project_id
  managed_zone = google_dns_managed_zone.googleapis[0].name
  name         = "private.googleapis.com."
  type         = "A"
  ttl          = 300
  rrdatas      = ["199.36.153.8", "199.36.153.9", "199.36.153.10", "199.36.153.11"]
}

resource "google_dns_record_set" "googleapis_workspace_private_cname" {
  for_each = var.enable_googleapis_private_dns ? toset([
    "calendar",
    "docs",
    "drive",
    "gmail",
    "sheets",
    "slides",
    "www",
  ]) : toset([])

  project      = var.project_id
  managed_zone = google_dns_managed_zone.googleapis[0].name
  name         = "${each.value}.googleapis.com."
  type         = "CNAME"
  ttl          = 300
  rrdatas      = ["private.googleapis.com."]
}

resource "google_dns_record_set" "googleapis_wildcard_cname" {
  count = var.enable_googleapis_private_dns ? 1 : 0

  project      = var.project_id
  managed_zone = google_dns_managed_zone.googleapis[0].name
  name         = "*.googleapis.com."
  type         = "CNAME"
  ttl          = 300
  rrdatas      = ["restricted.googleapis.com."]
}
