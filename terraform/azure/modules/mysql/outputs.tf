output "fqdn" {
  description = "Server FQDN (resolves privately inside the VNet)."
  value       = azurerm_mysql_flexible_server.this.fqdn
}

output "name" {
  description = "Server name."
  value       = azurerm_mysql_flexible_server.this.name
}

output "id" {
  description = "Server id."
  value       = azurerm_mysql_flexible_server.this.id
}

output "admin_login" {
  description = "Administrator login."
  value       = var.administrator_login
}

output "admin_password_secret_name" {
  description = "Platform vault secret holding the administrator password."
  value       = azurerm_key_vault_secret.admin_password.name
}

output "subnet_cidr" {
  description = "Delegated subnet CIDR: the egress allow for MySQL clients (chart network.database.cidrs)."
  value       = var.delegated_subnet_cidr
}

output "ca_bundle" {
  description = "PEM bundle that verifies the server certificate (DigiCert Global Root G2, then Microsoft RSA Root Certificate Authority 2017): chart database.sslCa."
  value       = file("${path.module}/files/ca-bundle.pem")
}

output "tenant_databases" {
  description = "Tenant slug -> akaunting database, role, the logical name of its password and the in-vault name in the tenant vault."
  value = {
    for k, d in local.tenant_databases : k => {
      database                   = azurerm_mysql_flexible_database.tenant[k].name
      role                       = d.role
      password_secret            = d.password_secret
      password_secret_vault_name = azurerm_key_vault_secret.tenant[k].name
    }
  }
}
