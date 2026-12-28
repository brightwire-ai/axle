-- Remaining live Akaunting tables. The eight newly classified shapes live in
-- module-row-delta-books.sql. These complete a 46-table database for the native
-- export/apply test. No row bodies and no credentials belong in this file.
CREATE TABLE ak_accounts (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  name varchar(191) NOT NULL
);
CREATE TABLE ak_categories (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  name varchar(191) NOT NULL
);
CREATE TABLE ak_currencies (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  code varchar(191) NOT NULL
);
CREATE TABLE ak_document_histories (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  document_id int unsigned NOT NULL,
  status varchar(191) NOT NULL
);
CREATE TABLE ak_document_item_taxes (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int unsigned NOT NULL,
  document_id int unsigned NOT NULL,
  name varchar(191) NOT NULL
);
CREATE TABLE ak_document_totals (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int unsigned NOT NULL,
  document_id int unsigned NOT NULL,
  name varchar(191) NOT NULL,
  amount double NOT NULL
);
CREATE TABLE ak_email_templates (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  alias varchar(191) NOT NULL,
  name varchar(191) NOT NULL
);
CREATE TABLE ak_failed_jobs (
  id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  uuid varchar(191) NULL,
  connection text NOT NULL,
  queue text NOT NULL,
  payload longtext NOT NULL,
  exception longtext NOT NULL,
  failed_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE ak_item_taxes (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  item_id int NOT NULL
);
CREATE TABLE ak_items (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  name varchar(191) NOT NULL
);
CREATE TABLE ak_jobs (
  id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  queue varchar(191) NOT NULL,
  payload longtext NOT NULL,
  attempts tinyint unsigned NOT NULL
);
CREATE TABLE ak_migrations (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  migration varchar(191) NOT NULL,
  batch int NOT NULL
);
CREATE TABLE ak_module_histories (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  module_id int NOT NULL,
  version varchar(191) NOT NULL
);
CREATE TABLE ak_modules (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  alias varchar(191) NOT NULL,
  enabled int NOT NULL
);
CREATE TABLE ak_notifications (
  id char(36) NOT NULL PRIMARY KEY,
  type varchar(191) NOT NULL,
  notifiable_type varchar(191) NOT NULL,
  notifiable_id bigint unsigned NOT NULL,
  data text NOT NULL
);
CREATE TABLE ak_password_resets (
  email varchar(191) NOT NULL,
  token varchar(191) NOT NULL,
  created_at timestamp NULL
);
CREATE TABLE ak_personal_access_tokens (
  id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  tokenable_type varchar(191) NOT NULL,
  tokenable_id bigint unsigned NOT NULL,
  name varchar(191) NOT NULL,
  token varchar(64) NOT NULL
);
CREATE TABLE ak_reconciliations (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  account_id int NOT NULL
);
CREATE TABLE ak_recurring (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  frequency varchar(191) NOT NULL
);
CREATE TABLE ak_settings (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  `key` varchar(191) NOT NULL,
  value text NULL
);
CREATE TABLE ak_taxes (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  name varchar(191) NOT NULL,
  rate double NOT NULL
);
CREATE TABLE ak_transaction_taxes (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int unsigned NOT NULL,
  transaction_id int unsigned NOT NULL,
  name varchar(191) NOT NULL
);
CREATE TABLE ak_transfers (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL
);
CREATE TABLE ak_user_roles (
  user_id int unsigned NOT NULL,
  role_id int unsigned NOT NULL,
  CONSTRAINT ak_user_roles_role FOREIGN KEY (role_id) REFERENCES ak_roles(id)
);
CREATE TABLE ak_users (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name varchar(191) NOT NULL,
  email varchar(191) NOT NULL,
  password varchar(191) NOT NULL,
  remember_token varchar(100) NULL,
  enabled tinyint(1) NOT NULL
);
CREATE TABLE ak_widgets (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  dashboard_id int NOT NULL,
  name varchar(191) NOT NULL
);
