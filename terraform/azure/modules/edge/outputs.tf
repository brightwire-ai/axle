output "edge_type" {
  description = "agc or ngf."
  value       = var.edge_type
}

output "public_ip" {
  description = "Edge public IPv4 (ngf only; null for agc, which exposes an FQDN)."
  value       = try(azurerm_public_ip.ngf[0].ip_address, null)
}

output "hostname" {
  description = "Edge FQDN (agc frontend; null for ngf)."
  value       = try(azurerm_application_load_balancer_frontend.this[0].fully_qualified_domain_name, null)
}

output "agc_id" {
  description = "Application Gateway for Containers id (Gateway annotation alb.networking.azure.io/alb-id); null for ngf."
  value       = try(azurerm_application_load_balancer.this[0].id, null)
}

output "agc_frontend_name" {
  description = "AGC frontend name (Gateway spec.addresses alb.networking.azure.io/alb-frontend); null for ngf."
  value       = try(azurerm_application_load_balancer_frontend.this[0].name, null)
}

output "ngf_service_annotations" {
  description = "Annotations for the NGINX Gateway Fabric LoadBalancer Service so it claims the static IP (ngf only)."
  value = var.edge_type == "ngf" ? {
    "service.beta.kubernetes.io/azure-load-balancer-resource-group" = var.resource_group_name
    "service.beta.kubernetes.io/azure-pip-name"                     = azurerm_public_ip.ngf[0].name
  } : {}
}

output "agc_subnet_cidr" {
  description = "AGC delegated subnet CIDR: AGC proxies and health probes come from here (charts edge.healthCheckCidrs, spoke gateway.trustedProxies); null for ngf."
  value       = var.edge_type == "agc" ? var.agc_subnet_cidr : null
}

output "ngf_namespace" {
  description = "NGINX Gateway Fabric control-plane namespace (ngf; null for agc). The data plane runs in the Gateway's namespace."
  value       = var.edge_type == "ngf" ? var.ngf_namespace : null
}
