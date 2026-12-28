# modules/registry

Creates the Azure Container Registry `acr<prefix><suffix>`.

- `sku`: `Standard` (small) or `Premium` (standard). Admin user and anonymous pull off.
- Premium only: private endpoint (`private_endpoints_enabled`), network rules (`allowed_ip_ranges`),
  untagged-manifest retention (`untagged_retention_days`), zone redundancy. Standard has no network rules
  at all in Azure, so on the small profile the registry stays public and is protected by Entra RBAC only
  (the plan's "Standard ACR with a firewall" is not available below Premium).
- `cache_rules`: artifact cache rules from the distribution registry. Manual step for a private upstream:
  create a credential set (`az acr credential-set create` with Key Vault secret URIs for the upstream user
  and token), grant its identity Key Vault Secrets User on that vault, then pass `credential_set_id`.

Role assignments (AcrPull for kubelet, runner and the Argo registry refresher; AcrPush for
image-publisher) are in `modules/identities`.

Outputs: `id`, `name`, `login_server`.
