output "postgres_instance_name" {
  description = "Postgres instance name."
  value       = google_sql_database_instance.postgres.name
}

output "postgres_connection_name" {
  description = "Postgres connection name (project:region:instance) for the Cloud SQL proxy."
  value       = google_sql_database_instance.postgres.connection_name
}

output "postgres_private_ip" {
  description = "Postgres private IP address."
  value       = google_sql_database_instance.postgres.private_ip_address
}

output "postgres_self_link" {
  description = "Postgres instance self link."
  value       = google_sql_database_instance.postgres.self_link
}

output "postgres_iam_users" {
  description = "IAM database users created."
  value       = [for u in google_sql_user.postgres_iam : u.name]
}

output "mysql_connection_name" {
  description = "MySQL connection name (null when disabled)."
  value       = var.enable_mysql ? google_sql_database_instance.mysql[0].connection_name : null
}

output "mysql_private_ip" {
  description = "MySQL private IP (null when disabled)."
  value       = var.enable_mysql ? google_sql_database_instance.mysql[0].private_ip_address : null
}
