-- Synthetic Twenty-like workspace schema for twenty-workspace-rows tests ONLY.
-- MUST be loaded only into an explicitly fixture-named database (twr_fixture_db).
-- Tests refuse TWENTY_ROWS_PG_URL unless dbname matches and TWENTY_ROWS_FIXTURE_OPT_IN=1.
-- No customer data.

CREATE SCHEMA IF NOT EXISTS core;
CREATE TABLE IF NOT EXISTS core.workspace (
  id uuid PRIMARY KEY,
  subdomain text,
  "databaseSchema" text NOT NULL,
  "activationStatus" text NOT NULL,
  "displayName" text
);

CREATE SCHEMA IF NOT EXISTS workspace_testfixture01;

CREATE TABLE IF NOT EXISTS workspace_testfixture01.company (
  id uuid PRIMARY KEY,
  name text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "deletedAt" timestamptz,
  position double precision DEFAULT 0,
  "accountOwnerId" uuid,
  "searchVector" tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(name, ''))
  ) STORED
);

CREATE TABLE IF NOT EXISTS workspace_testfixture01.person (
  id uuid PRIMARY KEY,
  "nameFirstName" text,
  "nameLastName" text,
  "companyId" uuid REFERENCES workspace_testfixture01.company(id) ON DELETE SET NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "deletedAt" timestamptz,
  position double precision DEFAULT 0,
  "searchVector" tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce("nameFirstName",'') || ' ' || coalesce("nameLastName",''))
  ) STORED
);

CREATE TABLE IF NOT EXISTS workspace_testfixture01."workspaceMember" (
  id uuid PRIMARY KEY,
  "userId" uuid,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "deletedAt" timestamptz
);

CREATE TABLE IF NOT EXISTS workspace_testfixture01.opportunity (
  id uuid PRIMARY KEY,
  name text,
  stage text,
  "companyId" uuid REFERENCES workspace_testfixture01.company(id) ON DELETE SET NULL,
  "pointOfContactId" uuid REFERENCES workspace_testfixture01.person(id) ON DELETE SET NULL,
  "ownerId" uuid REFERENCES workspace_testfixture01."workspaceMember"(id) ON DELETE SET NULL,
  "amountAmountMicros" bigint,
  "closeDate" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "deletedAt" timestamptz,
  position double precision DEFAULT 0,
  "searchVector" tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(name, ''))
  ) STORED
);

CREATE TABLE IF NOT EXISTS workspace_testfixture01.task (
  id uuid PRIMARY KEY,
  title text,
  status text,
  "assigneeId" uuid REFERENCES workspace_testfixture01."workspaceMember"(id) ON DELETE SET NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "deletedAt" timestamptz,
  position double precision DEFAULT 0,
  "searchVector" tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(title, ''))
  ) STORED
);

CREATE TABLE IF NOT EXISTS workspace_testfixture01."taskTarget" (
  id uuid PRIMARY KEY,
  "taskId" uuid NOT NULL REFERENCES workspace_testfixture01.task(id) ON DELETE CASCADE,
  "targetCompanyId" uuid REFERENCES workspace_testfixture01.company(id) ON DELETE CASCADE,
  "targetPersonId" uuid REFERENCES workspace_testfixture01.person(id) ON DELETE CASCADE,
  "targetOpportunityId" uuid REFERENCES workspace_testfixture01.opportunity(id) ON DELETE CASCADE,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "deletedAt" timestamptz,
  position double precision DEFAULT 0,
  "searchVector" tsvector GENERATED ALWAYS AS (to_tsvector('simple', '')) STORED
);

CREATE TABLE IF NOT EXISTS workspace_testfixture01.note (
  id uuid PRIMARY KEY,
  title text,
  "bodyV2Markdown" text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "deletedAt" timestamptz,
  position double precision DEFAULT 0,
  "searchVector" tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(title, ''))
  ) STORED
);

CREATE TABLE IF NOT EXISTS workspace_testfixture01."noteTarget" (
  id uuid PRIMARY KEY,
  "noteId" uuid REFERENCES workspace_testfixture01.note(id) ON DELETE CASCADE,
  "targetCompanyId" uuid REFERENCES workspace_testfixture01.company(id) ON DELETE CASCADE,
  "targetPersonId" uuid REFERENCES workspace_testfixture01.person(id) ON DELETE CASCADE,
  "targetOpportunityId" uuid REFERENCES workspace_testfixture01.opportunity(id) ON DELETE CASCADE,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "deletedAt" timestamptz,
  position double precision DEFAULT 0,
  "searchVector" tsvector GENERATED ALWAYS AS (to_tsvector('simple', '')) STORED
);

CREATE TABLE IF NOT EXISTS workspace_testfixture01."timelineActivity" (
  id uuid PRIMARY KEY,
  name text,
  "happensAt" timestamptz NOT NULL DEFAULT now(),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "deletedAt" timestamptz,
  "targetNoteId" uuid REFERENCES workspace_testfixture01.note(id) ON DELETE SET NULL,
  properties jsonb
);

CREATE TABLE IF NOT EXISTS workspace_testfixture01."workflowRun" (
  id uuid PRIMARY KEY,
  name text,
  status text NOT NULL DEFAULT 'NOT_STARTED',
  state jsonb NOT NULL DEFAULT '{}'::jsonb,
  "enqueuedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "deletedAt" timestamptz
);

INSERT INTO core.workspace (id, subdomain, "databaseSchema", "activationStatus", "displayName")
VALUES (
  '20202020-0000-4000-8000-000000000001',
  'fixture',
  'workspace_testfixture01',
  'ACTIVE',
  'Fixture Workspace'
)
ON CONFLICT (id) DO NOTHING;
