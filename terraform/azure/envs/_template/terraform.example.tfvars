# Copy to terraform.tfvars (git-ignored) and fill in. Neutral placeholders only.

subscription_id = "00000000-0000-0000-0000-000000000000"
tenant_id       = "00000000-0000-0000-0000-000000000000"
location        = "eastus2"
name_prefix     = "ax1"
profile         = "small" # or "standard" (plan 7.1 sizing; not the cost standard)
# Central cost standard (docs/runbooks/azure-cost-standard.md).
# Unset or "default" leaves the sizing profile unchanged. "small" is opt-in.
# An existing server also sets profile_overrides.postgres_storage_mb to the live
# allocated size (plan 7.1 requests 131072). 32768 is for a new server only.
# cost_profile = "small"

# Explicit values win over the profile defaults (envs/_template/main.tf locals).
# profile_overrides = {
#   postgres_ha_enabled = true
#   edge_type           = "agc"
#   # First apply from outside the VNet on the standard profile: keep vault/storage
#   # public endpoints on (still default Deny + operator_ip_ranges).
#   public_network_access_enabled = true
# }

# Cost-sensitive Log Analytics. Defaults match today's plan: 1m interval, every Container
# Insights stream, and the profile's daily cap (standard: none, small: 2). Merge these keys
# into profile_overrides. reduced drops Microsoft-Perf and Microsoft-ContainerInventory and
# keeps container logs (ContainerLogV2) and KubeEvents. Perf charts that read the Perf table
# are lost. The 1 GB/day cap stops ingestion for the rest of the day once it is reached.
# container_insights_streams replaces the preset when set. The 5m interval does not thin
# container logs or KubeEvents.
# profile_overrides = {
#   container_insights_interval    = "5m"
#   container_insights_cost_preset = "reduced"
#   log_daily_quota_gb             = 1
# }

zone_name = "axle.example.com"

tenant_slugs = ["example-tenant"]
# Module chart names (modules/<name>): each becomes identity module-<name> (KSA spoke-<slug>/module-<name>), which
# the fleet generator (tools/fleet) looks up for every module a tenant opts into.
tenant_module_names = ["planka", "twenty", "akaunting", "docs", "rag-api"]
mcp_servers         = ["planka", "sharepoint"]
# MCP server -> tenants it serves (hub values mcp.servers.<name>.tenants, without hub); new-fleet.py prints this map.
mcp_server_tenants = {}

admin_group_object_ids          = [] # extra groups; axle-aks-admins (modules/entra) is always added
api_server_authorized_ip_ranges = ["203.0.113.10/32"]
operator_ip_ranges              = ["203.0.113.10"]
# Optional per-service firewall lists. Leave unset to keep operator_ip_ranges on
# every service. Set a list to change that service only. When adopting an
# existing hub, copy each service's live IP rules into the matching list.
# key_vault_ip_ranges = ["203.0.113.10", "203.0.113.20"]
# storage_ip_ranges   = ["203.0.113.10", "203.0.113.20"]
# registry_ip_ranges  = ["203.0.113.10"]
# foundry_ip_ranges   = ["203.0.113.10"]

# --- Entra (modules/entra). The Terraform identity needs Application Administrator, Groups
# Administrator and Privileged Role Administrator (or entra_admin_consent_enabled = false). ---
auth_hostname = "auth.axle.example.com"
hub_hostname  = "hub.axle.example.com"

hub_admin_members = ["00000000-0000-0000-0000-000000000000"] # user or group object ids
aks_admin_members = ["00000000-0000-0000-0000-000000000000"]
# Read-only Kubernetes access (no Secrets, exec or writes) for the operator seat from day 0; remove the entry and
# apply -target=module.identities to revoke (azure-hub-install.md, "Seat access").
# cluster_readers = { "operator-seat" = "00000000-0000-0000-0000-000000000000" } # the Terraform identity's SP object id

# entra_tenants = {
#   "example-tenant" = {
#     hostname       = "example-tenant.axle.example.com"
#     crm_hostname   = "example-tenant-crm.axle.example.com"
#     teams_bot      = true
#     twenty         = true
#     mail           = true
#     mail_mailboxes = ["contact@example.com"]
#     sharepoint_sites = [
#       { site = "example.sharepoint.com:/sites/example-site", role = "write" },
#     ]
#     sign_in_group_object_ids = ["00000000-0000-0000-0000-000000000000"]
#     # graph_roles = [...]   # default: union from the three MCP READMEs (modules/entra/README.md)
#     # bot_files_read_all_enabled = false  # tenant-wide Files.Read.All for channel images
#     # bot_chat_read_all_enabled = false   # tenant-wide Chat.Read.All for channel images
#     # graph_mailboxes = ["agent@example.com"]  # Exchange RBAC scope, not Graph consent
#   }
# }
# entra_admin_consent_enabled = false  # default; true keeps Terraform consent for the roles that are still org-wide
# hub_sharepoint_enabled = false
# rag_item_acl_enabled = false
# meeting_transcripts_enabled = true
# meeting_transcript_members  = ["00000000-0000-0000-0000-000000000000"]
# entra_secret_rotation       = { "example-tenant/graph" = "2027-01" }

github_repository_owner = "example-org"
image_publisher_workflows = [
  { repository = "example-apps", workflow = "build-images.yml" },
]
terraform_runner_workflows = [
  { repository = "example-fleet", workflow = "terraform.yml", environment = "terraform-apply" },
]
# Tenant content repos and the hub content repo (GitHub OIDC -> content-publisher, plan unit A3).
content_publisher_repositories = ["example-tenant-content", "hub-content"]
# Opt-in per-tenant publisher identities (docs/runbooks/content-publisher-identities.md).
# Default "shared" keeps the single content-publisher identity. Apply "dual" first, move
# repositories one at a time, then apply "per_tenant".
# content_publisher_isolation = "shared"
# Repositories created after 2026-07-15 issue immutable OIDC subjects: after new-fleet.sh created the fleet repository,
# list each repository's sub_claim_prefix (gh api repos/<org>/<repo>/actions/oidc/customization/sub) and apply again.
# github_subject_prefixes = {
#   "example-fleet"          = "repo:example-org@123456/example-fleet@456789"
#   "example-tenant-content" = "repo:example-org@123456/example-tenant-content@456790"
# }
# The fleet repository (tools/fleet/new-fleet.sh): identities installer (install.yml) and release-importer (adopt-release.yml).
fleet_repository = "example-fleet"
# terraform_state_container_id = "<bootstrap output state_container_id>"

# HubPulse Cloud Spend (opt-in, read-only): grants the control-api managed identity Cost Management Reader.
# control_api_cost_reader_enabled = true
# control_api_cost_reader_scope   = "/subscriptions/<subscription-id>"   # or .../resourceGroups/<rg>

# Cloud power inventory (opt-in, read-only): list tagged resources and read power state. No stop or start.
# control_api_power_reader_enabled = true
# control_api_power_reader_scope   = "/subscriptions/<subscription-id>"

budget_amount = 900
budget_emails = ["it-admin@example.com"]

# Foundry models (plan unit A10): the profile's catalog is the default (GPT-6 sol, GPT-5.6 terra and luna,
# text-embedding-3-large, gpt-4o-transcribe; Data Zone Standard). Request the quota first (docs/runbooks/
# azure-foundation.md "Models on Azure"). Uncomment to change it:
# foundry_catalog            = "bootstrap"             # default-quota models only, until the profile quota is granted
# foundry_capacity_overrides = { "gpt-6-sol" = 200 }
# foundry_rerank_enabled     = true                    # Cohere rerank v4 fast (Global Standard), A10b decides
# foundry_claude             = { acceptance_reference = "<customer's written acceptance, date>" }  # PRD D5
# foundry_role_overrides     = { planner = "claude-opus-5" }
# foundry_partner_auth       = "key"                   # only if keyless azure_ai/ fails (U02)

# postgres_extra_servers = {
#   sor = { ha_enabled = true }
# }

# Workload pool autoscaler (opt-in). Unset leaves a fixed node_count and does not change an
# install that has no autoscaler. Set both bounds to match a pool whose autoscaler is already on,
# so a full plan does not turn it off. node_count is not sent while the bounds are set.
# workload_min_count = 2
# workload_max_count = 4
# Overflow pool in another VM family. name must match the pool to import. min 0 scales from empty.
# An `as` size has no local disk: set os_disk_type = "Managed" when the workload pool is Ephemeral.
# workload_extra_pool = {
#   name         = "workload2"
#   vm_size      = "Standard_D4as_v6"
#   os_disk_type = "Managed"
#   min_count    = 0
#   max_count    = 1
# }

# Hibernation (opt-in): pause and resume AKS and database servers from a Logic App
# outside the cluster. Unset, or enabled = false, creates nothing.
# See modules/hibernation. time_zone is a Windows time zone id, not an IANA name.
# A weeknight schedule is one pause workflow and one resume workflow: list every stop
# day and every start day, with one stop time, one start time and one time zone.
# hibernation = {
#   enabled = true
#   # keep_paused         = true
#   # resume_wait_minutes    = 15
#   # verify_timeout_minutes = 20
#   # schedule = {
#   #   stop_days  = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
#   #   stop_time  = "22:00"
#   #   start_days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
#   #   start_time = "03:30"
#   #   time_zone  = "Central Standard Time"
#   # }
# }

tags = {
  "axle-environment" = "prod"
}
