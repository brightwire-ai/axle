-- Fixture shaped from the Planka public tables observed on 2026-11-18.
-- Columns are the subset the delta exercises; every observed table exists so an
-- unclassified-table check can pass. This is not a vendor migration replay.
CREATE TABLE user_account (
  id bigint PRIMARY KEY,
  email text NOT NULL,
  name text NOT NULL,
  password text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE TABLE project (
  id bigint PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE TABLE board (
  id bigint PRIMARY KEY,
  project_id bigint NOT NULL REFERENCES project(id),
  position double precision NOT NULL,
  name text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE TABLE list (
  id bigint PRIMARY KEY,
  board_id bigint NOT NULL REFERENCES board(id),
  position double precision NOT NULL,
  name text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE TABLE label (
  id bigint PRIMARY KEY,
  board_id bigint NOT NULL REFERENCES board(id),
  position double precision NOT NULL,
  name text NOT NULL,
  color text NOT NULL
);
CREATE TABLE card (
  id bigint PRIMARY KEY,
  board_id bigint NOT NULL REFERENCES board(id),
  list_id bigint NOT NULL REFERENCES list(id),
  creator_user_id bigint REFERENCES user_account(id),
  position double precision NOT NULL,
  name text NOT NULL,
  description text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE TABLE comment (
  id bigint PRIMARY KEY,
  card_id bigint NOT NULL REFERENCES card(id),
  user_id bigint REFERENCES user_account(id),
  text text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE TABLE card_label (
  id bigint PRIMARY KEY,
  card_id bigint NOT NULL REFERENCES card(id),
  label_id bigint NOT NULL REFERENCES label(id)
);
CREATE TABLE task_list (
  id bigint PRIMARY KEY,
  card_id bigint NOT NULL REFERENCES card(id),
  position double precision NOT NULL,
  name text NOT NULL
);
CREATE TABLE task (
  id bigint PRIMARY KEY,
  task_list_id bigint NOT NULL REFERENCES task_list(id),
  assignee_user_id bigint REFERENCES user_account(id),
  linked_card_id bigint REFERENCES card(id),
  position double precision NOT NULL,
  name text NOT NULL,
  is_completed boolean NOT NULL
);
CREATE TABLE attachment (id bigint PRIMARY KEY);
CREATE TABLE background_image (id bigint PRIMARY KEY);
CREATE TABLE base_custom_field_group (id bigint PRIMARY KEY);
CREATE TABLE board_membership (id bigint PRIMARY KEY);
CREATE TABLE board_subscription (id bigint PRIMARY KEY);
CREATE TABLE card_membership (id bigint PRIMARY KEY);
CREATE TABLE card_subscription (id bigint PRIMARY KEY);
CREATE TABLE config (id bigint PRIMARY KEY);
CREATE TABLE custom_field (id bigint PRIMARY KEY);
CREATE TABLE custom_field_group (id bigint PRIMARY KEY);
CREATE TABLE custom_field_value (id bigint PRIMARY KEY);
CREATE TABLE identity_provider_user (
  id bigint PRIMARY KEY,
  user_id bigint,
  provider text,
  subject text
);
CREATE TABLE internal_config (id bigint PRIMARY KEY);
CREATE TABLE project_favorite (id bigint PRIMARY KEY);
CREATE TABLE project_manager (id bigint PRIMARY KEY);
CREATE TABLE storage_usage (id bigint PRIMARY KEY);
CREATE TABLE uploaded_file (id bigint PRIMARY KEY);
CREATE TABLE webhook (
  id bigint PRIMARY KEY,
  url text,
  access_token text
);
CREATE TABLE action (id bigint PRIMARY KEY, card_id bigint, type text, data text);
CREATE TABLE notification (id bigint PRIMARY KEY, user_id bigint, data text);
CREATE TABLE notification_service (id bigint PRIMARY KEY, name text);
CREATE TABLE session (id bigint PRIMARY KEY, user_id bigint, access_token text);
CREATE TABLE migration (
  id integer PRIMARY KEY,
  name varchar(255),
  batch integer,
  migration_time timestamptz
);
CREATE TABLE migration_lock (
  "index" integer PRIMARY KEY,
  is_locked integer
);
