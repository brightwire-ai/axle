output "cluster_name" {
  description = "AKS cluster name."
  value       = azurerm_kubernetes_cluster.this.name
}

output "cluster_id" {
  description = "AKS cluster resource id."
  value       = azurerm_kubernetes_cluster.this.id
}

output "resource_group_name" {
  description = "Resource group of the cluster resource."
  value       = azurerm_kubernetes_cluster.this.resource_group_name
}

output "oidc_issuer_url" {
  description = "OIDC issuer URL for workload identity federated credentials."
  value       = azurerm_kubernetes_cluster.this.oidc_issuer_url
}

output "kubelet_identity" {
  description = "Kubelet managed identity (client_id, object_id, id); gets AcrPull in modules/identities."
  value = {
    client_id = one(azurerm_kubernetes_cluster.this.kubelet_identity[*].client_id)
    object_id = one(azurerm_kubernetes_cluster.this.kubelet_identity[*].object_id)
    id        = one(azurerm_kubernetes_cluster.this.kubelet_identity[*].user_assigned_identity_id)
  }
}

output "cluster_identity_id" {
  description = "Resource id of the control-plane identity (a cluster update must be allowed to assign it)."
  value       = azurerm_user_assigned_identity.cluster.id
}

output "cluster_identity_principal_id" {
  description = "Principal id of the control-plane identity."
  value       = azurerm_user_assigned_identity.cluster.principal_id
}

output "node_resource_group" {
  description = "AKS-managed node resource group name."
  value       = azurerm_kubernetes_cluster.this.node_resource_group
}

output "node_resource_group_id" {
  description = "AKS-managed node resource group id."
  value       = azurerm_kubernetes_cluster.this.node_resource_group_id
}

output "get_credentials_command" {
  description = "Fetch an Entra-authenticated kubeconfig (local accounts are disabled; needs kubelogin)."
  value       = "az aks get-credentials --resource-group ${azurerm_kubernetes_cluster.this.resource_group_name} --name ${azurerm_kubernetes_cluster.this.name} && kubelogin convert-kubeconfig -l azurecli"
}

output "api_server_service_ip" {
  description = "In-cluster address of the kubernetes Service (first address of service_cidr): axle-hub keycloak.realmBootstrap.network.apiServerCidrs as <ip>/32 (plan unit A9)."
  value       = cidrhost(var.service_cidr, 1)
}

output "pod_cidr" {
  description = "Azure CNI Overlay pod CIDR: Keycloak's KC_PROXY_TRUSTED_ADDRESSES on the ngf edge (the nginx data plane runs as pods)."
  value       = var.pod_cidr
}
