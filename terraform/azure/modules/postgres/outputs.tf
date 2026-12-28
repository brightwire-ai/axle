output "fqdn" {
  description = "Platform server FQDN (resolves privately inside the VNet)."
  value       = azurerm_postgresql_flexible_server.this["platform"].fqdn
}

output "name" {
  description = "Platform server name."
  value       = azurerm_postgresql_flexible_server.this["platform"].name
}

output "id" {
  description = "Platform server id."
  value       = azurerm_postgresql_flexible_server.this["platform"].id
}

output "admin_login" {
  description = "Administrator login."
  value       = var.administrator_login
}

output "admin_password_secret_name" {
  description = "Platform vault secret holding the platform server administrator password."
  value       = azurerm_key_vault_secret.admin_password["platform"].name
}

output "servers" {
  description = "Every server (platform + extra_servers) by key: name, fqdn, id, admin_password_secret_name."
  value = {
    for k, s in azurerm_postgresql_flexible_server.this : k => {
      name                       = s.name
      fqdn                       = s.fqdn
      id                         = s.id
      admin_password_secret_name = azurerm_key_vault_secret.admin_password[k].name
    }
  }
}

output "subnet_cidr" {
  description = "Delegated subnet CIDR: the egress allow for Postgres clients (chart network.database.cidrs)."
  value       = var.delegated_subnet_cidr
}

output "ca_bundle" {
  description = "PEM bundle that verifies the server certificate (DigiCert Global Root G2, then Microsoft RSA Root Certificate Authority 2017): chart database.sslCa."
  value       = file("${path.module}/files/ca-bundle.pem")
}

output "platform_databases" {
  description = "Platform database -> owner role, the logical name of its password and the in-vault name (input of tools/migrate/gen-sql-prepare.py --platform)."
  value = {
    for k, d in local.platform_databases : k => {
      role                       = d.role
      password_secret            = d.password_secret
      password_secret_vault_name = azurerm_key_vault_secret.platform[d.password_secret].name
    }
  }
}

output "platform_secret_names" {
  description = "Logical name -> in-vault name of every generated platform password (the four role passwords and platform--keycloak--ADMIN_PASSWORD)."
  value       = { for k, s in azurerm_key_vault_secret.platform : k => s.name }
}

output "tenant_databases" {
  description = "<slug>/<module> -> database, role, the logical name of its password and the in-vault name in the tenant vault (input of tools/migrate/gen-sql-prepare.py <slug> <modules> --roles)."
  value = {
    for k, d in local.tenant_databases : k => {
      slug                       = d.slug
      module                     = d.module
      database                   = azurerm_postgresql_flexible_server_database.tenant[k].name
      role                       = d.role
      password_secret            = d.password_secret
      password_secret_vault_name = azurerm_key_vault_secret.tenant[k].name
    }
  }
}
