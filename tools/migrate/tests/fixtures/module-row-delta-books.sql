-- MySQL 8 fixture. Prefix ak_ matches modules/akaunting chart database.prefix.
-- id 2 is Azure-only and must not be loaded into a source database.
-- Nullable note and related_document_id cover NULL, the string "null", and a nullable cycle.
CREATE TABLE ak_companies (
  id bigint NOT NULL PRIMARY KEY,
  name varchar(255) NOT NULL,
  email varchar(255) NOT NULL
);
CREATE TABLE ak_contacts (
  id bigint NOT NULL PRIMARY KEY,
  company_id bigint NOT NULL,
  name varchar(255) NOT NULL,
  email varchar(255) NOT NULL,
  note varchar(255) NULL,
  CONSTRAINT ak_contacts_company FOREIGN KEY (company_id) REFERENCES ak_companies(id)
);
CREATE TABLE ak_documents (
  id bigint NOT NULL PRIMARY KEY,
  company_id bigint NOT NULL,
  contact_id bigint NULL,
  related_document_id bigint NULL,
  document_number varchar(255) NOT NULL,
  amount varchar(64) NOT NULL,
  CONSTRAINT ak_documents_company FOREIGN KEY (company_id) REFERENCES ak_companies(id),
  CONSTRAINT ak_documents_related FOREIGN KEY (related_document_id) REFERENCES ak_documents(id)
);
CREATE TABLE ak_transactions (
  id bigint NOT NULL PRIMARY KEY,
  company_id bigint NOT NULL,
  amount varchar(64) NOT NULL
);
CREATE TABLE ak_document_items (
  id bigint NOT NULL PRIMARY KEY,
  document_id bigint NOT NULL,
  name varchar(255) NOT NULL,
  qty decimal(12,2) NULL,
  CONSTRAINT ak_items_document FOREIGN KEY (document_id) REFERENCES ak_documents(id)
);
CREATE TABLE ak_sessions (
  id varchar(255) NOT NULL PRIMARY KEY,
  payload text NOT NULL
);
-- Composite key, no id. Auth membership is an opaque multiset and is not copied.
CREATE TABLE ak_user_companies (
  user_id int unsigned NOT NULL,
  company_id int unsigned NOT NULL,
  PRIMARY KEY (user_id, company_id)
);
CREATE TABLE ak_contact_persons (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int unsigned NOT NULL,
  type varchar(191) NOT NULL,
  contact_id int unsigned NOT NULL,
  name varchar(191) NULL,
  email varchar(191) NULL,
  phone varchar(191) NULL,
  created_from varchar(100) NULL,
  created_by int unsigned NULL,
  created_at timestamp NULL,
  updated_at timestamp NULL,
  deleted_at timestamp NULL
);
CREATE TABLE ak_reports (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  class varchar(191) NOT NULL,
  name varchar(191) NOT NULL,
  description text NOT NULL,
  settings text NULL,
  created_by int unsigned NULL,
  created_from varchar(100) NULL,
  created_at timestamp NULL,
  updated_at timestamp NULL,
  deleted_at timestamp NULL
);
CREATE TABLE ak_dashboards (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int NOT NULL,
  name varchar(191) NOT NULL,
  enabled tinyint(1) NOT NULL,
  created_from varchar(100) NULL,
  created_by int unsigned NULL,
  created_at timestamp NULL,
  updated_at timestamp NULL,
  deleted_at timestamp NULL
);
CREATE TABLE ak_firewall_ips (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ip varchar(191) NOT NULL,
  log_id int NULL,
  blocked tinyint(1) NOT NULL,
  created_at timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp NULL,
  deleted_at timestamp NULL
);
CREATE TABLE ak_firewall_logs (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ip varchar(191) NOT NULL,
  level varchar(191) NOT NULL,
  middleware varchar(191) NOT NULL,
  user_id int NULL,
  url varchar(191) NULL,
  referrer varchar(191) NULL,
  request text NULL,
  created_at timestamp NULL,
  updated_at timestamp NULL,
  deleted_at timestamp NULL
);
CREATE TABLE ak_media (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id int unsigned NOT NULL,
  disk varchar(32) NOT NULL,
  directory varchar(191) NOT NULL,
  filename varchar(191) NOT NULL,
  extension varchar(32) NOT NULL,
  mime_type varchar(128) NOT NULL,
  aggregate_type varchar(32) NOT NULL,
  size int unsigned NOT NULL,
  variant_name varchar(255) NULL,
  original_media_id int unsigned NULL,
  created_from varchar(100) NULL,
  created_by int unsigned NULL,
  created_at timestamp NULL,
  updated_at timestamp NULL,
  deleted_at timestamp NULL,
  CONSTRAINT ak_media_original FOREIGN KEY (original_media_id) REFERENCES ak_media(id)
);
CREATE TABLE ak_mediables (
  media_id int unsigned NOT NULL,
  company_id int unsigned NOT NULL,
  mediable_type varchar(191) NOT NULL,
  mediable_id int unsigned NOT NULL,
  tag varchar(191) NOT NULL,
  `order` int unsigned NOT NULL,
  created_from varchar(100) NULL,
  created_by int unsigned NULL,
  PRIMARY KEY (media_id, mediable_type, mediable_id, tag),
  CONSTRAINT ak_mediables_media FOREIGN KEY (media_id) REFERENCES ak_media(id)
);
CREATE TABLE ak_roles (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name varchar(191) NOT NULL,
  display_name varchar(191) NOT NULL,
  description varchar(191) NULL,
  created_from varchar(100) NULL,
  created_by int unsigned NULL,
  created_at timestamp NULL,
  updated_at timestamp NULL
);
CREATE TABLE ak_permissions (
  id int unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name varchar(191) NOT NULL,
  display_name varchar(191) NOT NULL,
  description varchar(191) NULL,
  created_at timestamp NULL,
  updated_at timestamp NULL
);
CREATE TABLE ak_role_permissions (
  role_id int unsigned NOT NULL,
  permission_id int unsigned NOT NULL,
  PRIMARY KEY (role_id, permission_id),
  CONSTRAINT ak_role_permissions_role FOREIGN KEY (role_id) REFERENCES ak_roles(id),
  CONSTRAINT ak_role_permissions_permission FOREIGN KEY (permission_id) REFERENCES ak_permissions(id)
);
CREATE TABLE ak_user_invitations (
  id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id int unsigned NOT NULL,
  token varchar(191) NOT NULL,
  created_from varchar(100) NULL,
  created_by int unsigned NULL,
  created_at timestamp NULL,
  updated_at timestamp NULL,
  deleted_at timestamp NULL
);
CREATE TABLE ak_user_dashboards (
  user_id int unsigned NOT NULL,
  dashboard_id int unsigned NOT NULL,
  PRIMARY KEY (user_id, dashboard_id)
);
CREATE TABLE ak_user_permissions (
  user_id int unsigned NOT NULL,
  permission_id int unsigned NOT NULL,
  user_type varchar(191) NOT NULL,
  PRIMARY KEY (user_id, permission_id, user_type),
  CONSTRAINT ak_user_permissions_permission FOREIGN KEY (permission_id) REFERENCES ak_permissions(id)
);
-- Equal source/target company and contact/document id 1 are loaded by the native test.
-- Azure-only contact id 2 and document id 2 must be preserved, not replaced.
-- Attachment bytes are not in this schema and are not part of the row-delta proof.
