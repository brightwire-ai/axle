-- Control API v1 schema. Applied idempotently at startup.
CREATE TABLE IF NOT EXISTS tenants (
  slug          text PRIMARY KEY,
  profile       text NOT NULL DEFAULT 'standard',
  display_name  text NOT NULL DEFAULT '',
  pack_name     text NOT NULL DEFAULT '',
  pack_version  text NOT NULL DEFAULT '',
  status        text NOT NULL DEFAULT 'active',
  policy_set    text NOT NULL DEFAULT 'default',
  budgets       jsonb NOT NULL DEFAULT '{}'::jsonb,
  source        text NOT NULL DEFAULT 'roster',
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- WS04 requester registry. A row is a grant candidate, not proof of identity: token
-- exchange must independently verify issuer and stable subject before lookup.
-- No Workspace capability becomes available by creating or activating a row.
CREATE TABLE IF NOT EXISTS workspace_bindings (
  id              text PRIMARY KEY,
  slug            text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  requester_kind  text NOT NULL CHECK (requester_kind IN ('human', 'workload')),
  issuer          text NOT NULL,
  subject         text NOT NULL,
  actor           text NOT NULL,
  actor_kind      text NOT NULL CHECK (actor_kind IN ('persona', 'workload')),
  connection      text NOT NULL,
  purpose         text NOT NULL CHECK (purpose = 'diagnostics'),
  state           text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'active', 'disabled')),
  revision        integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_by      text NOT NULL,
  updated_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (slug, issuer, subject, actor, connection, purpose)
);
CREATE INDEX IF NOT EXISTS workspace_bindings_subject_idx ON workspace_bindings (slug, issuer, subject, state);

CREATE TABLE IF NOT EXISTS tokens (
  id            text PRIMARY KEY,
  slug          text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  token_hash    text NOT NULL UNIQUE,
  label         text NOT NULL DEFAULT '',
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz,
  revoked_at    timestamptz,
  last_used_at  timestamptz
);
CREATE INDEX IF NOT EXISTS tokens_slug_idx ON tokens (slug);

CREATE TABLE IF NOT EXISTS directives (
  id            text PRIMARY KEY,
  slug          text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  type          text NOT NULL,
  reason        text NOT NULL,
  ticket        text NOT NULL DEFAULT '',
  params        jsonb NOT NULL DEFAULT '{}'::jsonb,
  requester     text NOT NULL,
  status        text NOT NULL,          -- queued | dispatched | done | failed | timed-out | rejected
  result        jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz,
  completed_at  timestamptz
);
CREATE INDEX IF NOT EXISTS directives_slug_status_idx ON directives (slug, status, created_at);
-- Model sign-ins (MS01): the model-auth lane runs beside the serial lane (one in flight per lane per tenant);
-- `progress` holds the sidecar's sign-in stage, and the device code / verification link are dropped from it once
-- the directive is terminal or the code expired.
ALTER TABLE directives ADD COLUMN IF NOT EXISTS lane        text NOT NULL DEFAULT 'serial';
ALTER TABLE directives ADD COLUMN IF NOT EXISTS progress    jsonb;
ALTER TABLE directives ADD COLUMN IF NOT EXISTS progress_at timestamptz;
CREATE INDEX IF NOT EXISTS directives_slug_lane_status_idx ON directives (slug, lane, status, created_at);
-- One open run-subagent directive per card lineage. Deduplicate first so a unique
-- index build cannot fail startup when two replicas previously inserted overlapping
-- open directives. Non-terminal statuses, including unknown ones, occupy the slot.
UPDATE directives d
   SET status = 'failed',
       completed_at = COALESCE(d.completed_at, now()),
       result = COALESCE(d.result, '{"status":"failed","error":"duplicate active subagent"}'::jsonb)
 WHERE d.type = 'run-subagent'
   AND d.status NOT IN ('done', 'failed', 'timed-out', 'rejected', 'cancelled')
   AND COALESCE(d.params->>'rootCardId', d.params->>'cardId') IS NOT NULL
   AND EXISTS (
     SELECT 1 FROM directives newer
      WHERE newer.slug = d.slug
        AND newer.type = 'run-subagent'
        AND newer.status NOT IN ('done', 'failed', 'timed-out', 'rejected', 'cancelled')
        AND COALESCE(newer.params->>'rootCardId', newer.params->>'cardId')
            = COALESCE(d.params->>'rootCardId', d.params->>'cardId')
        AND (
          newer.created_at > d.created_at
          OR (newer.created_at = d.created_at AND newer.id > d.id)
        )
   );
CREATE UNIQUE INDEX IF NOT EXISTS directives_active_subagent_card_idx
  ON directives (slug, (COALESCE(params->>'rootCardId', params->>'cardId')))
  WHERE type = 'run-subagent'
    AND COALESCE(params->>'rootCardId', params->>'cardId') IS NOT NULL
    AND status NOT IN ('done', 'failed', 'timed-out', 'rejected', 'cancelled');

-- Model sign-in status per tenant (MS01), PUT by the sidecar: providers per agent, health, usage. One row per tenant.
CREATE TABLE IF NOT EXISTS model_auth_status (
  slug          text PRIMARY KEY REFERENCES tenants(slug) ON DELETE CASCADE,
  reported_at   timestamptz NOT NULL,
  agents        jsonb NOT NULL DEFAULT '[]'::jsonb,
  received_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS telemetry (
  id            bigserial PRIMARY KEY,
  slug          text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  reported_at   timestamptz NOT NULL DEFAULT now(),
  health        text NOT NULL DEFAULT 'unknown',
  drift         boolean,
  hashes        jsonb NOT NULL DEFAULT '{}'::jsonb,
  pack_version  text NOT NULL DEFAULT '',
  openclaw_version text NOT NULL DEFAULT '',
  body          jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS telemetry_slug_time_idx ON telemetry (slug, reported_at DESC);

-- Expected operator-layer hashes per tenant (set by the hub; the sidecar
-- compares and reports drift). One row per tenant.
CREATE TABLE IF NOT EXISTS expected_hashes (
  slug          text PRIMARY KEY REFERENCES tenants(slug) ON DELETE CASCADE,
  hashes        jsonb NOT NULL,
  set_by        text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS requests (
  id            text PRIMARY KEY,
  slug          text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  kind          text NOT NULL,          -- persona | integration | channel | budget | skill-promotion | support
  summary       text NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL,          -- open | approved | applied | rejected | needs-human | cancelled | closed
  requester     text NOT NULL,
  decided_by    text,
  decision_note text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS requests_slug_status_idx ON requests (slug, status, created_at);
-- Approval record (who, human or hub agent within delegated bounds) and the
-- application record (fleet PR or overlay directive) of an approved request.
ALTER TABLE requests ADD COLUMN IF NOT EXISTS approval    jsonb;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS application jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS applied_at  timestamptz;
-- Closed is terminal and is not a refusal. close_reason is required when status is closed
-- (superseded | tracked_elsewhere | duplicate | no_longer_needed | completed_elsewhere | other).
-- tracking_ref is an optional URL or card/PR id. Both stay null for every other status.
ALTER TABLE requests ADD COLUMN IF NOT EXISTS close_reason text;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS tracking_ref text;

-- Append-only notes on a request. A comment does not update the requests row, so
-- status, decision, payload hash (id, kind, slug, status, payload) and updated_at
-- stay put for requests_preview -> approve/reject/close/applied. No edit or delete.
CREATE TABLE IF NOT EXISTS request_comments (
  id           text PRIMARY KEY,
  request_id   text NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  author       text NOT NULL,             -- hub-admin:<email> | hub-agent:<persona> | hub
  body         text NOT NULL,             -- markdown, secrets already redacted
  redactions   jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS request_comments_request_created_idx ON request_comments (request_id, created_at, id);
CREATE OR REPLACE FUNCTION request_comments_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'request_comments is append-only';
END;
$$;
DROP TRIGGER IF EXISTS request_comments_no_update ON request_comments;
CREATE TRIGGER request_comments_no_update
  BEFORE UPDATE OR DELETE ON request_comments
  FOR EACH ROW EXECUTE FUNCTION request_comments_append_only();

-- Postgres mirror of the per-tenant append-only audit stream (object storage
-- is the system of record when configured). Rows are never updated or deleted.
CREATE TABLE IF NOT EXISTS audit_events (
  id            text PRIMARY KEY,
  slug          text NOT NULL,
  ts            timestamptz NOT NULL DEFAULT now(),
  event         text NOT NULL,
  actor         text NOT NULL,
  subject       text NOT NULL DEFAULT '',
  data          jsonb NOT NULL DEFAULT '{}'::jsonb,
  object_uri    text
);
CREATE INDEX IF NOT EXISTS audit_slug_ts_idx ON audit_events (slug, ts DESC);
-- F6. Same append-only rule as request_comments. An UPDATE or DELETE raises.
CREATE OR REPLACE FUNCTION audit_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only';
END;
$$;
DROP TRIGGER IF EXISTS audit_events_no_update ON audit_events;
CREATE TRIGGER audit_events_no_update
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();

-- Break-glass windows (PRD 13.5). The API records and times the window; the IAM
-- elevation itself is a Terraform-managed conditional binding. Rows keep their
-- history (status active -> revoked | expired), never deleted.
CREATE TABLE IF NOT EXISTS breakglass_grants (
  id               text PRIMARY KEY,
  slug             text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  identity         text NOT NULL,          -- requester's personal identity (email)
  ticket           text NOT NULL,
  reason           text NOT NULL,
  scope            text NOT NULL DEFAULT 'namespace',
  status           text NOT NULL,          -- active | revoked | expired
  requester        text NOT NULL,
  duration_seconds integer NOT NULL,
  granted_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  ended_at         timestamptz,
  ended_by         text
);
CREATE INDEX IF NOT EXISTS breakglass_slug_status_idx ON breakglass_grants (slug, status, expires_at);

-- Phase 6: token kinds, roles and scopes (PRD 9.2, 12.2). A token row is one of
--   tenant           per-tenant sidecar token (axt_<slug>_...), slug-bound
--   hub-agent        per-persona hub agent token (axh_<persona>_...), scope-bound;
--                    slug = the hub tenant (HUB_TENANT_SLUG)
--   runner-bootstrap reserved; runner bootstrap tokens live on `runners`
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS kind    text  NOT NULL DEFAULT 'tenant';
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS role    text  NOT NULL DEFAULT '';
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS persona text  NOT NULL DEFAULT '';
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS scopes  jsonb NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX IF NOT EXISTS tokens_kind_idx ON tokens (kind, created_at DESC);

-- Tenant namespace override: empty = <TENANT_NAMESPACE_PREFIX><slug>. The hub
-- tenant lives in `hub`, not `spoke-hub`.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS namespace text NOT NULL DEFAULT '';
-- Spoke-level "Help improve Axle" opt-in (PRD remote-mcp-integrations F8, U2): default off.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS telemetry_opt_in text NOT NULL DEFAULT 'off';
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS telemetry_opt_in_updated_at timestamptz;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS telemetry_opt_in_updated_by text NOT NULL DEFAULT '';
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS pulse_url text NOT NULL DEFAULT '';
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS pulse_enabled boolean;

-- Coding runners (PRD 9.3, 12.1 `runners`): one Kubernetes Job per record in
-- RUNNER_NAMESPACE, bootstrapped with a single-purpose token (sha256 here,
-- plaintext only in the Job's env; invalidated on completion, expires after
-- RUNNER_BOOTSTRAP_TTL_SECONDS). Output is a PR recorded in `pr`.
CREATE TABLE IF NOT EXISTS runners (
  id                   text PRIMARY KEY,
  slug                 text NOT NULL REFERENCES tenants(slug),
  requester            text NOT NULL,          -- hub | hub-agent:<persona> | tenant:<slug>
  repo                 text NOT NULL,          -- owner/repo (RUNNER_ALLOWED_REPOS)
  base                 text NOT NULL,
  branch               text NOT NULL,
  title                text NOT NULL,
  body                 text NOT NULL DEFAULT '',
  task                 jsonb NOT NULL,         -- {kind: edit, ops: [...]}
  reason               text NOT NULL,
  ticket               text NOT NULL DEFAULT '',
  review               boolean NOT NULL DEFAULT true,
  status               text NOT NULL,          -- queued | running | succeeded | failed | timed-out | cancelled | needs-input | partial
  job_name             text NOT NULL DEFAULT '',
  bootstrap_hash       text UNIQUE,
  bootstrap_expires_at timestamptz,
  result               jsonb,
  pr                   jsonb,
  created_at           timestamptz NOT NULL DEFAULT now(),
  claimed_at           timestamptz,
  last_heartbeat_at    timestamptz,
  completed_at         timestamptz
);
CREATE INDEX IF NOT EXISTS runners_slug_status_idx ON runners (slug, status, created_at);
-- Card-briefed runners (spoke project workflow, plan C60): the Planka card the brief came from, its
-- budget and tier, a per-run timeout (<= RUNNER_TIMEOUT_SECONDS) and the card's OWNS globs.
ALTER TABLE runners ADD COLUMN IF NOT EXISTS card            text;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS card_id         text;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS budget_usd      double precision;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS timeout_seconds integer;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS tier            text;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS owns            jsonb NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX IF NOT EXISTS runners_card_idx ON runners (slug, card_id);
-- llm task kind (plan C62): alias of the run's LiteLLM virtual key (never the key), for revoke and spend read-back.
ALTER TABLE runners ADD COLUMN IF NOT EXISTS llm_key_alias   text;
-- Direct dev preview (site-preview/<slug>): false commits and pushes that branch and does not open a pull request.
-- True (the default) is the pull-request path. Production publish is unchanged and still requires the sha on main.
ALTER TABLE runners ADD COLUMN IF NOT EXISTS pull_request    boolean NOT NULL DEFAULT true;
-- One plain card note for a queued or running runner that still has no pull request.
-- Set at the 5-minute check, or at 10 minutes when that check was missed. Null until then.
ALTER TABLE runners ADD COLUMN IF NOT EXISTS silence_noted_at timestamptz;
-- Card-first recovery (runner card recovery plan, section 4.3): hash of the BRIEF/SCOPE/VERIFY/BUDGET
-- the run was built from, so a later create can tell an unchanged card from an edited one.
ALTER TABLE runners ADD COLUMN IF NOT EXISTS card_hash       text;
-- Runner heartbeat (SF unit S602, SF decisions 41 & 44, N4): stamped on claim and on every
-- progress/heartbeat post so stale running leases can be reclaimed when softwareFactory.readyQueue is on.
ALTER TABLE runners ADD COLUMN IF NOT EXISTS last_heartbeat_at timestamptz;

-- Agent runner work topology (docs/plan/agent-runner-work-topology-plan.md unit 1; PRD
-- agent-runner-work-topology F3/F4): the atomic execution lease. dispatch_generation is the admission
-- ordinal of the (tenant, card, branch) lease scope; a generation binds the normalized card hash, the
-- dispatch owner (main | engineering) and the resolved branch. check_fix_rounds (F19), continuations
-- (F21) and question (F20) are the caps and the one `## QUESTION` a later generation answers; unit 1
-- lands the columns and their defaults only.
ALTER TABLE runners ADD COLUMN IF NOT EXISTS dispatch_generation  integer NOT NULL DEFAULT 1;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS dispatch_owner       text;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS supersedes_runner_id text;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS check_fix_rounds     integer NOT NULL DEFAULT 0;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS continuations        integer NOT NULL DEFAULT 0;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS question             jsonb;
-- Spoke build lane run ledger fields (L217, L401; PRD F12, N4): tie child runs and reviews
-- to one build on the existing runners table (no new workload, database, or volume).
ALTER TABLE runners ADD COLUMN IF NOT EXISTS build_id             text;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS parent_run_id        text;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS review_id            text;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS target               text;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS track                text;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS coder_runs           integer;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS change_rounds        integer;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS elapsed_ms           bigint;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS outcome              text;
CREATE INDEX IF NOT EXISTS runners_build_id_idx ON runners (slug, build_id) WHERE build_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS runners_repo_created_idx ON runners (repo, created_at DESC);
CREATE INDEX IF NOT EXISTS runners_repo_branch_created_idx ON runners (repo, branch, created_at DESC);
-- One active execution per (slug, card_id, branch) over queued | running | partial.
-- dispatch_generation is recorded on the row but is not part of the active key: a second
-- generation must not insert while the first is still active (the 2026-11-17 review). The
-- index, not an application preflight, holds that race across processes (23505, and the
-- create path answers with the winner). needs-input and cancelled release the lease by
-- leaving the active set; terminal rows are outside the index so the next generation is
-- not blocked. Cardless briefs (card_id NULL) never match.
CREATE UNIQUE INDEX IF NOT EXISTS runners_active_lease_idx
  ON runners (slug, card_id, branch)
  WHERE card_id IS NOT NULL AND status IN ('queued', 'running', 'partial');
-- Cross-branch card-level active execution lock and dispatch correlation id:
-- root_card_id groups a card and its fix-retry forks under one active slot across replicas,
-- and dispatch_id correlates retries by original dispatch identity.
-- COALESCE(root_card_id, card_id) covers rows written by replicas that omit root_card_id.
-- Deduplicate active lineage rows before the unique index so startup cannot fail on
-- pre-existing cross-branch duplicates, and so a later backfill cannot collide.
ALTER TABLE runners ADD COLUMN IF NOT EXISTS root_card_id text;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS dispatch_id text;
UPDATE runners r
   SET status = 'failed',
       completed_at = COALESCE(r.completed_at, now()),
       outcome = COALESCE(r.outcome, 'failed')
 WHERE r.card_id IS NOT NULL
   AND r.status IN ('queued', 'running', 'partial')
   AND EXISTS (
     SELECT 1 FROM runners newer
      WHERE newer.slug = r.slug
        AND newer.card_id IS NOT NULL
        AND newer.status IN ('queued', 'running', 'partial')
        AND COALESCE(newer.root_card_id, newer.card_id) = COALESCE(r.root_card_id, r.card_id)
        AND (
          newer.created_at > r.created_at
          OR (newer.created_at = r.created_at AND newer.id > r.id)
        )
   );
UPDATE runners SET root_card_id = card_id WHERE root_card_id IS NULL AND card_id IS NOT NULL;
DO $cardidx$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = 'runners_active_card_idx'
       AND n.nspname = current_schema()
       AND pg_get_indexdef(c.oid) NOT LIKE '%COALESCE%'
  ) THEN
    EXECUTE 'DROP INDEX runners_active_card_idx';
  END IF;
END
$cardidx$;
CREATE UNIQUE INDEX IF NOT EXISTS runners_active_card_idx
  ON runners (slug, (COALESCE(root_card_id, card_id)))
  WHERE card_id IS NOT NULL AND status IN ('queued', 'running', 'partial');
CREATE OR REPLACE FUNCTION runners_assign_root_card_id()
RETURNS trigger AS $fn$
BEGIN
  IF NEW.root_card_id IS NULL AND NEW.card_id IS NOT NULL THEN
    NEW.root_card_id := NEW.card_id;
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS runners_assign_root_card_id_trg ON runners;
CREATE TRIGGER runners_assign_root_card_id_trg
  BEFORE INSERT OR UPDATE OF root_card_id, card_id ON runners
  FOR EACH ROW
  EXECUTE FUNCTION runners_assign_root_card_id();
CREATE INDEX IF NOT EXISTS runners_slug_dispatch_id_idx
  ON runners (slug, dispatch_id)
  WHERE dispatch_id IS NOT NULL;
-- Write-time canonical GitHub issue ownership lock (#2408): at most one active runner per
-- (slug, canonical_issue) regardless of card_id or branch, plus pre-card/pre-handoff reservations.
ALTER TABLE runners ADD COLUMN IF NOT EXISTS canonical_issue text;
ALTER TABLE runners ADD COLUMN IF NOT EXISTS issue_ownership_generation integer;
CREATE UNIQUE INDEX IF NOT EXISTS runners_active_issue_idx
  ON runners (slug, canonical_issue)
  WHERE canonical_issue IS NOT NULL AND status IN ('queued', 'running', 'partial');

CREATE TABLE IF NOT EXISTS issue_ownership_reservations (
  slug               text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  canonical_issue    text NOT NULL,
  generation         integer NOT NULL DEFAULT 1,
  status             text NOT NULL CHECK (status IN ('reserved', 'active', 'released', 'archived')),
  owner              text NOT NULL,
  card_id            text,
  handoff_id         text,
  handoff_target     text,
  runner_id          text,
  idempotency_key    text,
  exec_claimed       boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz,
  PRIMARY KEY (slug, canonical_issue, generation)
);
ALTER TABLE issue_ownership_reservations ADD COLUMN IF NOT EXISTS handoff_target text;
ALTER TABLE issue_ownership_reservations ADD COLUMN IF NOT EXISTS exec_claimed boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS issue_ownership_active_idx
  ON issue_ownership_reservations (slug, canonical_issue)
  WHERE status IN ('reserved', 'active');
-- Safely release any older pre-existing cross-slug duplicate active reservations
-- before creating the global canonical-issue uniqueness index so upgrades never fail.
UPDATE issue_ownership_reservations r
   SET status = 'released', updated_at = now()
 WHERE r.status IN ('reserved', 'active')
   AND EXISTS (
     SELECT 1 FROM issue_ownership_reservations newer
      WHERE newer.canonical_issue = r.canonical_issue
        AND newer.status IN ('reserved', 'active')
        AND (
          newer.updated_at > r.updated_at
          OR (newer.updated_at = r.updated_at AND newer.created_at > r.created_at)
          OR (newer.updated_at = r.updated_at AND newer.created_at = r.created_at AND newer.slug > r.slug)
          OR (newer.updated_at = r.updated_at AND newer.created_at = r.created_at AND newer.slug = r.slug AND newer.generation > r.generation)
        )
   );
CREATE UNIQUE INDEX IF NOT EXISTS issue_ownership_global_active_idx
  ON issue_ownership_reservations (canonical_issue)
  WHERE status IN ('reserved', 'active');
-- Backfill, one startup pass (idempotent): every existing row is generation 1 and supersedes nothing;
-- the dispatch owner comes from the requester when it names a seat (an engineering or main persona),
-- else engineering, which is the routing state until the adaptive route ships (plan 4.8).
UPDATE runners SET dispatch_owner = CASE
    WHEN requester LIKE '%:engineering' OR requester LIKE '%/engineering' THEN 'engineering'
    WHEN requester LIKE '%:main' OR requester LIKE '%/main' OR requester = 'hub' THEN 'main'
    ELSE 'engineering'
  END
  WHERE dispatch_owner IS NULL OR dispatch_owner = '';

-- Durable reporting outbox (work-topology plan unit 2, F6; table landed with unit 1's idempotent pass).
-- One row per runner-ledger transition to mirror onto the card: `fire()` writes it in the same breath
-- as the ledger change, the outbox loop posts it to Planka with the dedupe key, and reconciliation
-- converges rows the card never saw. No execution transition is ever lost or duplicated silently.
CREATE TABLE IF NOT EXISTS runner_outbox (
  id          text PRIMARY KEY,
  slug        text NOT NULL,
  runner_id   text,
  card_id     text,
  event       text NOT NULL,             -- queued | running | progress | succeeded | failed | timed-out | cancelled | partial | needs-input
  dedupe_key  text NOT NULL UNIQUE,      -- one mirror per (runner, event, attempt)
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'posted', 'failed')),
  attempts    integer NOT NULL DEFAULT 0,
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  posted_at   timestamptz
);
CREATE INDEX IF NOT EXISTS runner_outbox_status_idx ON runner_outbox (status, created_at);

-- Structured review findings (work-topology plan unit 9, F25; table landed with unit 1's pass). A
-- `changes` verdict stores file, line, problem and required change as items, so the next generation's
-- correction context (unit 5) is assembled from the ledger and these rows, never retyped by a seat.
CREATE TABLE IF NOT EXISTS review_findings (
  id              text PRIMARY KEY,
  slug            text NOT NULL,
  runner_id       text,
  review_id       text,
  head_sha        text NOT NULL DEFAULT '',
  file            text NOT NULL,
  line            text,
  problem         text NOT NULL,
  required_change text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS review_findings_runner_idx ON review_findings (slug, runner_id, created_at DESC);

-- Per-tenant concurrency cap (work-topology plan unit 13, F29; table landed with unit 1's pass). The
-- default row says 1 (today's serial admission); a tenant row raises its own cap, and raising the
-- default is a human approval (plan section 8), not an operator self-serve change.
CREATE TABLE IF NOT EXISTS tenant_runner_limits (
  slug         text PRIMARY KEY REFERENCES tenants(slug) ON DELETE CASCADE,
  max_active   integer NOT NULL DEFAULT 1 CHECK (max_active >= 1),
  updated_by   text NOT NULL DEFAULT '',
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Lifecycle telemetry columns (work-topology plan unit 14, F15; columns landed with unit 1's pass).
-- One lifecycle record per card event: the route chosen and its reason, the dispatch owner and
-- generation, the run's model tier, the coordination/execution token split, and the F15 fields
-- (spend, durations, duplicate suppressions, first-pass acceptance, stale recoveries) in `lifecycle`.
-- Nothing emits these until unit 14; the columns are additive and inert.
ALTER TABLE telemetry ADD COLUMN IF NOT EXISTS route               text;
ALTER TABLE telemetry ADD COLUMN IF NOT EXISTS reason              text;
ALTER TABLE telemetry ADD COLUMN IF NOT EXISTS dispatch_owner      text;
ALTER TABLE telemetry ADD COLUMN IF NOT EXISTS dispatch_generation integer;
ALTER TABLE telemetry ADD COLUMN IF NOT EXISTS model_tier          text;
ALTER TABLE telemetry ADD COLUMN IF NOT EXISTS coordination_tokens double precision;
ALTER TABLE telemetry ADD COLUMN IF NOT EXISTS execution_tokens    double precision;
ALTER TABLE telemetry ADD COLUMN IF NOT EXISTS lifecycle           jsonb NOT NULL DEFAULT '{}'::jsonb;

-- One recovery per (tenant, card, card hash). attempts is 1 after the single automatic retry.
-- handed_off is the owner comment; a further create of this hash is 409 until the card changes.
CREATE TABLE IF NOT EXISTS runner_recovery (
  slug          text NOT NULL,
  card_id       text NOT NULL,
  card_hash     text NOT NULL,
  attempts      integer NOT NULL DEFAULT 0,
  error_class   text,
  runner_id     text,
  handed_off    boolean NOT NULL DEFAULT false,
  handed_off_at timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (slug, card_id, card_hash)
);

-- One server-held card dispatch grant. The persona header does not mint a row.
-- Single use (used_at) and a short expires_at. A mismatch is a different row, so it is not consumed.
CREATE TABLE IF NOT EXISTS dispatch_grants (
  id          text PRIMARY KEY,
  slug        text NOT NULL,
  persona     text NOT NULL,
  operation   text NOT NULL,
  card_id     text NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dispatch_grants_lookup_idx
  ON dispatch_grants (slug, persona, operation, card_id);

-- Report writer authorized at dispatch for one run, board, and card.
-- revoked or a later board mismatch refuses the report. Membership is not changed here.
CREATE TABLE IF NOT EXISTS runner_report_scope (
  run_id      text PRIMARY KEY,
  slug        text NOT NULL,
  board_id    text NOT NULL,
  card_id     text NOT NULL,
  writer      text NOT NULL,
  revoked     boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
-- Requester session captured at grant-backed dispatch (ADR-019). Null when the
-- turn binding did not carry agent:<granted persona>:…. Delivery posts nothing
-- without it. created_at is the dispatch time the 24-hour window is measured from.
ALTER TABLE runner_report_scope ADD COLUMN IF NOT EXISTS requester_session text;
-- One row per run. status is deferred, issued, delivered, or refused.
CREATE TABLE IF NOT EXISTS result_deliveries (
  run_id              text PRIMARY KEY,
  slug                text NOT NULL,
  card_id             text NOT NULL,
  requester_session   text NOT NULL DEFAULT '',
  status              text NOT NULL,
  reason              text NOT NULL DEFAULT '',
  dispatched_at       timestamptz,
  state               text NOT NULL DEFAULT '',
  reply               text NOT NULL DEFAULT '',
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE result_deliveries ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'issued';
ALTER TABLE result_deliveries ADD COLUMN IF NOT EXISTS reason text NOT NULL DEFAULT '';
ALTER TABLE result_deliveries ADD COLUMN IF NOT EXISTS dispatched_at timestamptz;
ALTER TABLE result_deliveries ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT '';
ALTER TABLE result_deliveries ADD COLUMN IF NOT EXISTS reply text NOT NULL DEFAULT '';
ALTER TABLE result_deliveries ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE result_deliveries ALTER COLUMN requester_session SET DEFAULT '';

-- Escalation count resets (section 4.3): findings at or before reset_at no longer count for that card.
CREATE TABLE IF NOT EXISTS project_finding_resets (
  slug       text NOT NULL,
  board_id   text NOT NULL,
  card_id    text NOT NULL,
  reset_at   timestamptz NOT NULL,
  PRIMARY KEY (slug, board_id, card_id)
);

-- Reviews of runner PRs by the hub reviewer persona (plan Section 8). One row
-- per requested review; the GitHub review id is recorded once posted.
CREATE TABLE IF NOT EXISTS reviews (
  id               text PRIMARY KEY,
  runner_id        text REFERENCES runners(id),
  slug             text NOT NULL,
  repo             text NOT NULL,
  pr_number        integer NOT NULL,
  pr_url           text NOT NULL,
  routine          boolean NOT NULL,          -- every changed file matches REVIEW_ROUTINE_PATHS
  status           text NOT NULL,             -- pending | approved | commented | changes-requested | failed
  reviewer         text NOT NULL DEFAULT '',  -- hub-agent:<persona>
  model            text NOT NULL DEFAULT '',
  summary          text NOT NULL DEFAULT '',
  github_review_id bigint,
  created_at       timestamptz NOT NULL DEFAULT now(),
  decided_at       timestamptz
);
CREATE INDEX IF NOT EXISTS reviews_status_idx ON reviews (status, created_at DESC);
-- The true verdict and how it reached GitHub: `review` (APPROVE/COMMENT/REQUEST_CHANGES review) or
-- `comment` (verdict posted as a COMMENT review because the reviewer's GitHub identity authored the PR).
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS verdict   text NOT NULL DEFAULT '';
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS posted_as text NOT NULL DEFAULT '';
-- The one merge the Control API makes (REVIEW_AUTO_MERGE, product wiki): {status: merged|skipped, sha, method, reason, at}.
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS merge jsonb;

-- Deterministic project sweep (plan C20, PRD 5.6): one row per swept board per run (the compact
-- planka_board_summary snapshot, the findings, the counts) and one row per finding (the escalation
-- count per card, O2: the third finding moves the card to Human Review).
-- Head sha the review row was requested for (fleet self-improvement P1b): a decided review whose PR
-- head moved gets a new row from the review sweep. Null on rows older than this column.
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS head_sha text;

CREATE TABLE IF NOT EXISTS project_sweep (
  id          text PRIMARY KEY,
  run_id      text NOT NULL,
  slug        text NOT NULL,
  board_id    text NOT NULL,
  board_name  text NOT NULL DEFAULT '',
  project_id  text NOT NULL DEFAULT '',
  mode        text NOT NULL,
  epic        jsonb,
  snapshot    jsonb NOT NULL,
  findings    jsonb NOT NULL DEFAULT '[]'::jsonb,
  counts      jsonb NOT NULL DEFAULT '{}'::jsonb,
  writes      integer NOT NULL DEFAULT 0,
  swept_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_sweep_slug_board_idx ON project_sweep (slug, board_id, swept_at DESC);

CREATE TABLE IF NOT EXISTS project_findings (
  id          text PRIMARY KEY,
  run_id      text NOT NULL,
  slug        text NOT NULL,
  board_id    text NOT NULL,
  card_id     text NOT NULL,
  rule        text NOT NULL,
  action      text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  escalated   boolean NOT NULL DEFAULT false,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_findings_card_idx ON project_findings (slug, board_id, card_id, created_at DESC);

-- Fast path (plan C22, PRD 5.6 (3)): one cursor per card: the newest comment seen and the last wake,
-- so a new mention, report or human comment is detected once and never twice (replay-safe by design).
CREATE TABLE IF NOT EXISTS project_fastpath (
  slug            text NOT NULL,
  board_id        text NOT NULL,
  card_id         text NOT NULL,
  last_seen_at    timestamptz,
  last_comment_id text,
  last_wake_at    timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (slug, board_id, card_id)
);

-- Model evaluation (docs/plan/model-eval-plan.md Section 1, card ME01): one row per run holding the
-- model-eval.v1 packet (numbers only, never prompt text); per-item scores for a run; and the task
-- registry with provenance. Written by tools/modeleval, read by the hub dataset producer.
CREATE TABLE IF NOT EXISTS model_eval_runs (
  run_id        text PRIMARY KEY,                 -- me-<UTC stamp>-<slug>, also the eval key alias suffix
  kind          text NOT NULL,                    -- orchestration_bakeoff | coding_bakeoff | tier_bakeoff | judge_calibration | ...
  opened_by     text NOT NULL,                    -- catalog_change | price_event | quarterly | gate_breach | manual
  task_set_id   text NOT NULL,
  split         text NOT NULL,                    -- decide | tune | smoke | gate
  recommendation text NOT NULL,                   -- hold | pr
  pr_url        text,
  packet        jsonb NOT NULL,                   -- validated model-eval.v1 document
  started_at    timestamptz NOT NULL,
  finished_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS model_eval_runs_kind_idx ON model_eval_runs (kind, started_at DESC);

CREATE TABLE IF NOT EXISTS model_eval_items (
  run_id        text NOT NULL REFERENCES model_eval_runs(run_id) ON DELETE CASCADE,
  role_alias    text NOT NULL,                    -- pm-draft | pm-review | coder-budget | coder-premium | simple | medium | complex
  model         text NOT NULL,
  task_id       text NOT NULL,
  seed          integer NOT NULL,
  scores        jsonb NOT NULL DEFAULT '{}'::jsonb, -- deterministic checks, judge outcome, pass/fail; no text
  spend_usd     numeric(12,6),
  latency_ms    integer,
  error_class   text,                             -- crash | timeout | budget_stop | scope_violation | provider_error
  PRIMARY KEY (run_id, role_alias, model, task_id, seed)
);

CREATE TABLE IF NOT EXISTS model_eval_tasks (
  task_id       text PRIMARY KEY,
  schema        text NOT NULL,                    -- orch-task.v1 | code-task.v1
  mode          text,                             -- plan | cards | review | tools (orchestration)
  difficulty    text,                             -- L0..L3 or l1..l3
  split         text NOT NULL,
  source        text NOT NULL,                    -- legacy:<file> | docs:<path> | board:<id> | reviews:<id> | human:<id> | <repo>#<pr>
  author_class  text,                             -- human | persona | frontier_proxy | model
  week          text,
  waves_used    integer NOT NULL DEFAULT 0,       -- retire a coding task after three
  manifest      jsonb NOT NULL,                   -- the redacted task row
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS model_eval_tasks_split_idx ON model_eval_tasks (schema, split, week);

-- Release catalog (docs/plan/control-api-provision-plan.md 4.3, P0.6): pack and service-image digests
-- from Cloud Build (Pub/Sub pull on the cloud-builds topic) and hub-token manual records. Rows are
-- never updated except `channel` (candidate -> stable when the versions.yaml promotion merges) and are
-- keyed by build id + digest for idempotent redelivery.
CREATE TABLE IF NOT EXISTS releases (
  id                text PRIMARY KEY,
  kind              text NOT NULL,            -- pack | image | chart
  name              text NOT NULL,            -- pack: path under packs/ (tenants/<slug>, spoke-base); image: repository path (control-api, mcp-serpapi)
  pack              text,                     -- pack: the _PACK substitution (source directory)
  version           text,                     -- _TAG / chart version
  digest            text NOT NULL,            -- sha256:<64 hex> (charts: chart:<version>)
  image             text,                     -- full reference <registry>/<path>@<digest>
  repo              text,                     -- owner/repo of the source (RELEASES_SOURCES)
  git_sha           text,                     -- COMMIT_SHA (trigger), _REVISION (self-reported on manual submits), manifest entry commit
  build_id          text,                     -- Cloud Build id | Actions run id | import:<upstream run id>
  trigger_id        text,                     -- Cloud Build trigger id | owner/repo/.github/workflows/<file>
  provenance        text NOT NULL,            -- trigger-main | manual-submit | workflow-main | workflow-tag | imported | manual-hub
  on_main           boolean,                  -- git_sha reachable from main (null = unknown)
  channel           text NOT NULL DEFAULT 'candidate',
  source            text NOT NULL,            -- cloud-build | github-actions | manual-hub | import:<upstream version>
  recorded_by       text NOT NULL,            -- cloud-build | github-actions:<owner/repo> | hub | hub-agent:<persona>
  ticket            text NOT NULL DEFAULT '',
  build_finished_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS releases_kind_name_idx ON releases (kind, name, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS releases_build_digest_idx ON releases (build_id, digest) WHERE build_id IS NOT NULL;

-- Signed release manifests recorded via POST /api/releases/intake (GitHub Actions workflow intake or
-- customer import-release.sh --intake). Complements per-artifact `releases` rows so Hub Pulse Admin
-- can list concrete adoptable releases (version + manifest digest + chart summary).
CREATE TABLE IF NOT EXISTS release_manifests (
  id                  text PRIMARY KEY,
  version             text NOT NULL,
  manifest_digest     text,
  commit_sha          text NOT NULL,
  registry            text NOT NULL,
  repo                text NOT NULL,
  ref                 text NOT NULL,
  workflow            text NOT NULL DEFAULT '',
  run_id              text NOT NULL,
  run_url             text,
  provenance          text NOT NULL,
  source              text NOT NULL,
  recorded_by         text NOT NULL,
  images_count        integer NOT NULL DEFAULT 0,
  charts_count        integer NOT NULL DEFAULT 0,
  packs_count         integer NOT NULL DEFAULT 0,
  charts_json         jsonb NOT NULL DEFAULT '[]'::jsonb,
  manifest_created_at timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS release_manifests_created_idx ON release_manifests (created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS release_manifests_ver_prov_run_idx ON release_manifests (version, provenance, run_id);

-- Per-deployment opt-in Auto-update policy for HubPulse Admin (/admin/releases, #2435).
-- Default is off (no row or mode='off', auto_merge=false). Only a hub-realm hub-admin with MFA +
-- server-side confirmation may mutate mode/auto_merge; production hubs refuse mode='main'.
CREATE TABLE IF NOT EXISTS release_auto_update_settings (
  hub_slug                text PRIMARY KEY,
  mode                    text NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'tagged', 'main')),
  auto_merge              boolean NOT NULL DEFAULT false,
  updated_by              text NOT NULL DEFAULT '',
  updated_at              timestamptz NOT NULL DEFAULT now(),
  last_checked_at         timestamptz,
  last_check_outcome      text NOT NULL DEFAULT '',
  last_adopted_version    text,
  last_adopted_at         timestamptz,
  last_adopt_run_url      text,
  last_adopt_pr_number    integer,
  last_adopt_pr_url       text,
  last_error              text NOT NULL DEFAULT ''
);

-- Hub-admin MCP conversations (HC1–HC3). One row per assignment. The Mattermost
-- credential is a separate row and is never copied onto this one.
CREATE TABLE IF NOT EXISTS conversations (
  id              text PRIMARY KEY,
  person          text NOT NULL,
  subject         text NOT NULL,
  client          text NOT NULL,
  persona         text NOT NULL,
  gateway         text NOT NULL DEFAULT 'hub',
  session_key     text NOT NULL,
  correlation_id  text NOT NULL,
  thread_id       text,
  channel_id      text,
  person_user_id  text,
  slug            text NOT NULL,
  message         text NOT NULL,
  directive_id    text,
  reply           text,
  reply_post_id   text,
  reply_error     text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversations_directive_idx ON conversations (directive_id);
-- Conversation mode (PRD v0.3 H2, plan HA02): 'turn' = run-turn on the persona's gateway, 'chat' = chat-turn on
-- the spoke Mattermost as the spoke's Hub Agent bot.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'turn';

-- The hub admin's Mattermost credential, used only by the Control API poster.
CREATE TABLE IF NOT EXISTS hub_chat_credentials (
  subject            text PRIMARY KEY,
  token              text NOT NULL,
  mattermost_user_id text NOT NULL,
  connected_at       timestamptz NOT NULL DEFAULT now()
);

-- Unused by the conversation reply path. Replies post as a configured hub
-- Mattermost account (HUB_PERSONA_MM_ACCOUNTS) or as an attributed assistant
-- relay. This table is not a credential for that post.
CREATE TABLE IF NOT EXISTS hub_persona_bots (
  persona            text PRIMARY KEY,
  token              text NOT NULL,
  mattermost_user_id text NOT NULL
);

-- Hub chat targets on a Teams hub (plan unit A11): one row per channel the hub bot has posted to, written on
-- first use from HUB_CHAT_TEAMS_* (name ops / alerts) or by hub_chat_post. Replies in a channel use the
-- service_url stored here. A conversation reference only: no credential. On a Teams hub, conversations.thread_id
-- is the root Teams message id and conversations.channel_id this conversation_id.
CREATE TABLE IF NOT EXISTS hub_chat_targets (
  conversation_id  text PRIMARY KEY,
  name             text,
  provider         text NOT NULL DEFAULT 'teams',
  service_url      text NOT NULL,
  team_id          text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Lessons (docs/prd/fleet-self-improvement-prd.md F1): what a persona, a sweep rule, a review
-- kickback or a human correction taught the fleet, keyed for recurrence. Rows move
-- new -> clustered -> proposed -> merged | rejected | retired, or expire; never deleted.
CREATE TABLE IF NOT EXISTS lessons (
  id              text PRIMARY KEY,
  slug            text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  source          text NOT NULL,          -- correction | run_failure | sweep | review_kickback | retro | skill_bug | agent_feedback | operator
  persona         text,
  symptom         text NOT NULL,          -- redacted server-side
  target          text,                   -- repository path of the artefact believed wrong, or null
  proposed_change text,
  evidence        jsonb NOT NULL DEFAULT '[]'::jsonb,
  scope           text NOT NULL,          -- tenant | fleet (forced to tenant when redaction replaced anything)
  dedupe_key      text NOT NULL,
  status          text NOT NULL,          -- new | clustered | proposed | merged | rejected | retired | expired
  recurrence      integer NOT NULL DEFAULT 1,
  spokes_seen     jsonb NOT NULL DEFAULT '[]'::jsonb,
  labels          jsonb NOT NULL DEFAULT '[]'::jsonb,
  redacted        boolean NOT NULL DEFAULT false,
  proposal_pr     text,
  decided_by      text,
  decision_reason text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lessons_dedupe_idx ON lessons (dedupe_key, status);
CREATE INDEX IF NOT EXISTS lessons_status_idx ON lessons (status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS lessons_slug_idx ON lessons (slug, created_at DESC);

-- Mention queue (ADR-011 amendment 2026-10-21). One row per Mattermost post.
-- Pending rows are what a pull harness claims. Ack or a delivered webhook
-- moves the row off pending. The message text lives here, not in the audit.
CREATE TABLE IF NOT EXISTS mention_queue (
  id              text PRIMARY KEY,
  post_id         text NOT NULL UNIQUE,
  rule            text NOT NULL,
  mention         text NOT NULL,
  root_id         text NOT NULL,
  channel_id      text NOT NULL,
  channel_name    text NOT NULL DEFAULT '',
  team_id         text,
  user_id         text NOT NULL,
  user_name       text NOT NULL,
  body            text NOT NULL,
  text_truncated  boolean NOT NULL DEFAULT false,
  created_at      timestamptz,
  received_at     timestamptz NOT NULL DEFAULT now(),
  root_resolved   boolean NOT NULL DEFAULT false,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'waking', 'acked', 'handled')),
  acked_at        timestamptz,
  acked_by        text,
  ack_kind        text,
  webhook_state   text NOT NULL DEFAULT 'none' CHECK (webhook_state IN ('none', 'delivered', 'missed')),
  mode            text NOT NULL DEFAULT 'fanout',
  responder       text,
  attempts        jsonb NOT NULL DEFAULT '{}'::jsonb,
  waking_until    timestamptz,
  reply_post_id   text,
  escalated_to    text
);
CREATE INDEX IF NOT EXISTS mention_queue_pending_idx ON mention_queue (status, received_at);
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'fanout';
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS responder text;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS attempts jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS waking_until timestamptz;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS reply_post_id text;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS escalated_to text;
ALTER TABLE mention_queue DROP CONSTRAINT IF EXISTS mention_queue_status_check;
ALTER TABLE mention_queue ADD CONSTRAINT mention_queue_status_check CHECK (status IN ('pending', 'waking', 'acked', 'handled'));
-- Hub admin kit phase 3 (PRD hub-admin-kit 6.3): one queue carries mentions and routine runs. A routine row has
-- post_id 'routine:<name>:<slot>' (the UNIQUE post_id dedupes a slot), kind 'routine', and no message text.
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'mention';
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS routine text;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS run_id text;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS slot timestamptz;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS caps jsonb;
-- Door turns keep their content outside the mention body and list response.
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS door text;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS envelope jsonb;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS reply_body text;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS reply_state text;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS closed_reason text;
-- AX4 provider-neutral work queue (PRD hub-admin-assistant-kit 9.3):
-- Provider-qualified ids on mention_queue rows. Existing Mattermost rows default to 'mattermost'.
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'mattermost';
ALTER TABLE mention_queue DROP CONSTRAINT IF EXISTS mention_queue_provider_check;
ALTER TABLE mention_queue ADD CONSTRAINT mention_queue_provider_check CHECK (provider IN ('mattermost', 'teams'));
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS tenant_id text;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS conversation_id text;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS message_id text;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS reply_to_id text;
-- Preserved claim/attempt history across releases and timeouts (issue #2366).
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS claimed_ever boolean NOT NULL DEFAULT false;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS last_claim_owner text;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS last_claimed_at timestamptz;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS last_failure_reason text;
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS last_failure_category text;
CREATE INDEX IF NOT EXISTS mention_queue_kind_routine_slot_idx ON mention_queue (kind, routine, slot);
-- Card-to-thread bindings for the opt-in thread loop. One row per card and Mattermost root.
-- last_signature is the last follow-up that was posted, so the same change is not posted again.
CREATE TABLE IF NOT EXISTS card_thread_bindings (
  card_id           text NOT NULL,
  root_id           text NOT NULL,
  channel_id        text NOT NULL DEFAULT '',
  channel_name      text NOT NULL DEFAULT '',
  rule              text NOT NULL DEFAULT '',
  source            text NOT NULL DEFAULT '',
  bound_at          timestamptz NOT NULL DEFAULT now(),
  last_signature    text NOT NULL DEFAULT '',
  last_followup_at  timestamptz,
  PRIMARY KEY (card_id, root_id)
);
-- One waiting-on-human digest per person per local date.
CREATE TABLE IF NOT EXISTS thread_loop_digest (
  human     text PRIMARY KEY,
  sent_on   text NOT NULL,
  sent_at   timestamptz NOT NULL DEFAULT now()
);
-- Runtime specialists (docs/plan/runtime-specialists-plan.md). One row per spoke seat the
-- main agent created. spec is the live projection when status is active. proposal is a
-- change waiting for the spoke admin. Rows are retired, not deleted, so the audit subject
-- still resolves.
CREATE TABLE IF NOT EXISTS spoke_specialists (
  slug           text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  id             text NOT NULL,
  status         text NOT NULL CHECK (status IN ('active', 'pending', 'retired')),
  spec           jsonb NOT NULL,
  proposal       jsonb,
  spend_cap_usd  numeric NOT NULL,
  created_by     text NOT NULL,
  updated_by     text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  retired_at       timestamptz,
  last_activity_at timestamptz,
  PRIMARY KEY (slug, id)
);
CREATE INDEX IF NOT EXISTS spoke_specialists_slug_status_idx ON spoke_specialists (slug, status);
ALTER TABLE spoke_specialists ADD COLUMN IF NOT EXISTS last_activity_at timestamptz;
-- Optional bound chat channel (runtime-specialists-plan D10, Casey 2026-11-01): what the sidecar last reported
-- for the peer route (bound, unverified, conflict). The binding itself is spec.channel.
ALTER TABLE spoke_specialists ADD COLUMN IF NOT EXISTS channel_state jsonb;
-- Per-seat Planka identity (runtime-specialists D13, website plan U13): identifiers and status only
-- (status, boards, username, plankaUserId, secretSlot, timestamps, redacted error). Never a key.
ALTER TABLE spoke_specialists ADD COLUMN IF NOT EXISTS planka_seat jsonb;

CREATE TABLE IF NOT EXISTS mention_responder_health (
  name         text PRIMARY KEY,
  status       text NOT NULL CHECK (status IN ('up', 'down', 'quota')),
  reported_at  timestamptz NOT NULL DEFAULT now(),
  until        timestamptz
);

-- Hub admin assistant memory notes (PRD hub-admin-kit 6.10.2, HK-D12; phase 10g, queue half). One row per
-- hub_memory_note call that passed the insert-time redaction; refused notes write no row. The MemPalace W2 job
-- files queued notes in room `notes` (filed or dropped); a queued note can be withdrawn. A `kind: rule` note is a
-- memory-port candidate only (ported or dismissed when the digest candidate closes); it changes no policy. Dedupe
-- reads (hub, content_hash) inside 30 days; the per-day cap reads (hub, created_at). Text is never audited.
CREATE TABLE IF NOT EXISTS hub_memory_notes (
  id            text PRIMARY KEY,
  hub           text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('fact', 'rule', 'decision')),
  text          text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 1000),
  source        text NOT NULL CHECK (char_length(source) BETWEEN 1 AND 500),
  note_date     date NOT NULL,
  author        text NOT NULL,
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'filed', 'dropped', 'withdrawn', 'ported', 'dismissed')),
  status_reason text,
  content_hash  text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_memory_notes_dedupe_idx ON hub_memory_notes (hub, content_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS hub_memory_notes_created_idx ON hub_memory_notes (hub, created_at);

-- Hub admin assistant memory uploads (PRD hub-admin-kit 6.10.3, HK-D13; HAK-M6; harness-agnostic MCP
-- session-summary and memory-file write-back). One row per hub_memory_upload call passing insert-time redaction;
-- refused uploads write no row. The hub gateway filer files queued rows into wing `hub-admin-assistant`, rooms
-- `sessions` (session-summary) and `mirror` (memory-file) so both other assistant harnesses and Hub Agent see them.
-- Same-day search reads queued rows via Postgres FTS. Text is never audited.
CREATE TABLE IF NOT EXISTS hub_memory_uploads (
  id            text PRIMARY KEY,
  hub           text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('memory-file', 'session-summary')),
  path          text CHECK (path IS NULL OR char_length(path) BETWEEN 1 AND 260),
  session_id8   text CHECK (session_id8 IS NULL OR char_length(session_id8) BETWEEN 4 AND 64),
  harness       text NOT NULL CHECK (char_length(harness) BETWEEN 1 AND 64),
  workstation   text CHECK (workstation IS NULL OR char_length(workstation) BETWEEN 1 AND 64),
  text          text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 20480),
  upload_date   date NOT NULL,
  author        text NOT NULL,
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'filed', 'dropped', 'withdrawn')),
  status_reason text,
  content_hash  text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_memory_uploads_dedupe_idx ON hub_memory_uploads (hub, content_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS hub_memory_uploads_created_idx ON hub_memory_uploads (hub, created_at);
CREATE INDEX IF NOT EXISTS hub_memory_uploads_status_idx ON hub_memory_uploads (hub, status, created_at ASC);

-- Per-harness high-water marks for hub_memory_catchup (PRD hub-admin-kit 6.11.3, F24; HAK-M6). One row per
-- (hub, harness); advanced on non-dryRun catchup calls.
CREATE TABLE IF NOT EXISTS hub_memory_marks (
  hub          text NOT NULL,
  harness      text NOT NULL,
  last_seen_at timestamptz NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (hub, harness)
);

-- Agent heartbeat ledger (agent-heartbeat.js). One row per tenant. The probe writes
-- last_probe_at on every attempt; the dead-man watch alarms when that timestamp goes stale.
-- No session text and no credentials.
CREATE TABLE IF NOT EXISTS agent_heartbeat (
  slug                   text PRIMARY KEY REFERENCES tenants(slug) ON DELETE CASCADE,
  consecutive_failures   integer NOT NULL DEFAULT 0,
  incident_open          boolean NOT NULL DEFAULT false,
  incident_id            text,
  opened_at              timestamptz,
  last_probe_at          timestamptz,
  last_ok                boolean,
  last_code              text,
  last_error             text,
  last_alert_at          timestamptz,
  root_post_id           text,
  work_posted            boolean NOT NULL DEFAULT false,
  recovery_note          boolean NOT NULL DEFAULT false,
  recovery_posted        boolean NOT NULL DEFAULT false,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

-- Explicit 24/7 driver human-handoff delivery, one outstanding fact per card.
-- Only IDs and a message hash live here; question text remains on the card.
CREATE TABLE IF NOT EXISTS project_driver_questions (
  id text NOT NULL UNIQUE,
  slug text NOT NULL REFERENCES tenants(slug),
  card_id text NOT NULL,
  question_key text NOT NULL,
  comment_id text NOT NULL,
  work_id text NOT NULL,
  origin_root_id text NOT NULL DEFAULT '',
  channel_name text NOT NULL,
  message_hash text NOT NULL,
  list_id text NOT NULL,
  board_id text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','posting','uncertain','delivered','cancelled')),
  post_id text NOT NULL DEFAULT '',
  error_code text NOT NULL DEFAULT '',
  last_attempt_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(slug,card_id)
);
CREATE INDEX IF NOT EXISTS project_driver_questions_work_idx ON project_driver_questions(work_id);

-- Turn handles are disclosed once; only their digest persists.
ALTER TABLE mention_queue ADD COLUMN IF NOT EXISTS turn_handle_hash text;
CREATE TABLE IF NOT EXISTS assistant_rate (
  scope text NOT NULL,
  key text NOT NULL,
  window_start timestamptz NOT NULL,
  count integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (scope, key, window_start)
);

-- Unified model-auth pull target (hub-assistant): virtual target has no tenants row, and persists failover order
-- and per-subscription default models outside fleet git.
ALTER TABLE directives DROP CONSTRAINT IF EXISTS directives_slug_fkey;
ALTER TABLE model_auth_status DROP CONSTRAINT IF EXISTS model_auth_status_slug_fkey;
ALTER TABLE model_auth_status ADD COLUMN IF NOT EXISTS failover_order jsonb;
-- the families the gateway image can serve (with the sidecar's egress probe) and each seat's model
-- policy. NULL means the sidecar has not reported it.
ALTER TABLE model_auth_status ADD COLUMN IF NOT EXISTS capabilities jsonb;
ALTER TABLE model_auth_status ADD COLUMN IF NOT EXISTS seats jsonb;

CREATE TABLE IF NOT EXISTS assistant_model_prefs (
  slug           text PRIMARY KEY,
  failover_order jsonb NOT NULL DEFAULT '["cursor","claude","codex"]'::jsonb,
  default_models jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by     text NOT NULL DEFAULT '',
  updated_at     timestamptz NOT NULL DEFAULT now()
);
-- Per-role subscription overrides (part 2). Absent key means inherit the gateway default.
-- A default-model save does not write this column.
ALTER TABLE assistant_model_prefs ADD COLUMN IF NOT EXISTS role_models jsonb NOT NULL DEFAULT '{}'::jsonb;

-- AX2 row-scoped restricted assistant session tokens (PRD hub-admin-assistant-kit 9.6):
-- each minted JWT jti is recorded here and revoked when its mention_queue row becomes handled/released.
CREATE TABLE IF NOT EXISTS assistant_row_sessions (
  jti           text PRIMARY KEY,
  row_id        text NOT NULL,
  client_id     text NOT NULL,
  tier          text NOT NULL DEFAULT 'restricted' CHECK (tier = 'restricted'),
  thread_id     text,
  card_id       text,
  responder     text,
  writes_used   integer NOT NULL DEFAULT 0 CHECK (writes_used >= 0),
  write_cap     integer NOT NULL DEFAULT 10 CHECK (write_cap > 0),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  revoke_reason text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assistant_row_sessions_row_idx ON assistant_row_sessions (row_id) WHERE revoked_at IS NULL;

-- AX0 verified chat/board identity enrollments (PRD hub-admin-assistant-kit 9.4):
-- maps immutable Mattermost user ids, Teams (tid, oid), and Planka user ids to a hub-realm Keycloak subject.
CREATE TABLE IF NOT EXISTS chat_identities (
  provider         text NOT NULL CHECK (provider IN ('mattermost', 'teams', 'planka')),
  provider_user_id text NOT NULL,
  tenant_id        text NOT NULL DEFAULT '',
  keycloak_realm   text NOT NULL,
  keycloak_subject text NOT NULL,
  verified_by      text NOT NULL,
  verified_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, tenant_id, provider_user_id)
);
CREATE INDEX IF NOT EXISTS chat_identities_subject_idx
  ON chat_identities (provider, tenant_id, keycloak_realm, keycloak_subject);

-- AX6 Hub Admin Assistant plans, authorization envelopes, and transactional outbox
-- (PRD hub-admin-assistant-kit sections 7.2-7.5, 9.8, 9.12, A4-A7, A11, A12):
CREATE TABLE IF NOT EXISTS assistant_plans (
  id                   text PRIMARY KEY,
  hub                  text NOT NULL,
  thread_ref           text,
  card_id              text,
  n                    integer NOT NULL CHECK (n >= 1),
  action_id            text NOT NULL,
  envelope             jsonb NOT NULL,
  plan_hash            text NOT NULL,
  state                text NOT NULL CHECK (state IN ('publishing', 'open', 'approved', 'running', 'done', 'failed', 'unknown', 'closed', 'expired')),
  post_ref             text,
  published_at         timestamptz,
  approval_message_ref text UNIQUE,
  approver_subject     text,
  authorizer           text,
  requester            text NOT NULL,
  row_id               text,
  lease_token          text,
  lease_expires_at     timestamptz,
  execution_key        text UNIQUE,
  consumed_run_id      text,
  result               jsonb,
  expires_at           timestamptz NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE assistant_plans ADD COLUMN IF NOT EXISTS consumed_run_id text;
CREATE INDEX IF NOT EXISTS assistant_plans_thread_state_idx
  ON assistant_plans (thread_ref, state) WHERE thread_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS assistant_plans_card_state_idx
  ON assistant_plans (card_id, state) WHERE card_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS assistant_plans_state_expires_idx
  ON assistant_plans (state, expires_at);

CREATE TABLE IF NOT EXISTS assistant_outbox (
  id               text PRIMARY KEY,
  plan_id          text NOT NULL REFERENCES assistant_plans(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('execute', 'audit', 'notify', 'plan_finished')),
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  state            text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'done', 'failed')),
  lease_token      text,
  lease_expires_at timestamptz,
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assistant_outbox_pending_idx
  ON assistant_outbox (state, kind, created_at);

-- Spoke build lane acceptance records bound to an exact commit SHA (PRD spoke-build-lane F9, Q5c, unit L303).
-- Additive table on existing Control API PostgreSQL (N4); a later commit voids the acceptance until re-accepted.
CREATE TABLE IF NOT EXISTS build_acceptances (
  slug              text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  build_id          text NOT NULL,
  commit_sha        text NOT NULL,
  requester         text NOT NULL,
  accepted_by       text NOT NULL,
  verified_via      text NOT NULL,
  role              text NOT NULL CHECK (role IN ('requester', 'tenant_approver')),
  status            text NOT NULL DEFAULT 'accepted' CHECK (status IN ('accepted', 'voided')),
  voided_by_commit  text,
  target            text NOT NULL DEFAULT '',
  acceptance_lines  jsonb NOT NULL DEFAULT '[]'::jsonb,
  accepted_at       timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (slug, build_id)
);
CREATE INDEX IF NOT EXISTS build_acceptances_slug_accepted_idx
  ON build_acceptances (slug, accepted_at DESC);

-- Opt-out GitHub issue watch table (services/control-api/src/issue-watch.js).
-- Automatically populated when hub agents, hub admin assistants, humans, or spokes file
-- platform issues, and via periodic discovery of open from:<caller>/affects:<caller> issues.
CREATE TABLE IF NOT EXISTS issue_watches (
  id                  text PRIMARY KEY,
  repo                text NOT NULL,
  issue_number        integer NOT NULL CHECK (issue_number > 0),
  caller              text NOT NULL,
  creator_kind        text NOT NULL CHECK (creator_kind IN ('hub-agent', 'human', 'assistant', 'spoke', 'discovered')),
  creator_persona     text NOT NULL DEFAULT '',
  creator_actor       text NOT NULL DEFAULT '',
  request_id          text NOT NULL DEFAULT '',
  state               text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  seen_comment_id     bigint NOT NULL DEFAULT 0,
  seen_labels         jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_own_comment_id bigint NOT NULL DEFAULT 0,
  last_checked_at     timestamptz,
  last_woken_at       timestamptz,
  last_wake_reason    text NOT NULL DEFAULT '',
  wakes_today         integer NOT NULL DEFAULT 0,
  wakes_day           text NOT NULL DEFAULT '',
  muted               boolean NOT NULL DEFAULT false,
  muted_by            text NOT NULL DEFAULT '',
  muted_at            timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repo, issue_number)
);
CREATE INDEX IF NOT EXISTS issue_watches_active_idx
  ON issue_watches (state, muted, last_checked_at);

-- Spoke build lane built-artefact register & model-free scheduled checks (PRD spoke-build-lane F13, Q10, N4).
-- Additive table on existing Control API PostgreSQL; tracks per-tenant artefacts and single open failure card dedup.
CREATE TABLE IF NOT EXISTS built_artefacts (
  id                  text PRIMARY KEY,
  tenant_slug         text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  artefact_key        text NOT NULL,
  owner               text NOT NULL,
  target              text NOT NULL,
  repo                text NOT NULL DEFAULT '',
  path                text NOT NULL DEFAULT '',
  commit_sha          text NOT NULL DEFAULT '',
  url                 text,
  last_check_status   text NOT NULL DEFAULT 'pending' CHECK (last_check_status IN ('pending', 'ok', 'failed')),
  last_check_summary  jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_checked_at     timestamptz,
  open_failure_key    text,
  open_card_id        text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_slug, artefact_key)
);
CREATE INDEX IF NOT EXISTS built_artefacts_tenant_target_idx
  ON built_artefacts (tenant_slug, target, last_check_status);
CREATE INDEX IF NOT EXISTS built_artefacts_tenant_updated_idx
  ON built_artefacts (tenant_slug, updated_at DESC);

-- Spoke build lane counted refused-request log (PRD spoke-build-lane F14, Section 10 Q1, N4).
-- Additive table on existing Control API PostgreSQL; hub summary aggregates by missing_capability for Q1 thresholds.
CREATE TABLE IF NOT EXISTS refused_build_requests (
  id                  text PRIMARY KEY,
  tenant_slug         text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  missing_capability  text NOT NULL,
  target_requested    text NOT NULL DEFAULT '',
  nearest_lane_offer  text NOT NULL DEFAULT '',
  package_request_ref text,
  requester           text NOT NULL DEFAULT '',
  summary             text NOT NULL DEFAULT '',
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refused_build_requests_tenant_created_idx
  ON refused_build_requests (tenant_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS refused_build_requests_cap_created_idx
  ON refused_build_requests (missing_capability, created_at DESC);

-- Hub-mediated cross-spoke async handoff broker (#2266, docs/prd/hub-mediated-spoke-handoff-prd.md).
-- Preserves ADR-003 (zero direct spoke-to-spoke traffic) with Control API as the enforced security
-- broker between explicitly allowlisted directed spoke pairs. Off by default.
CREATE TABLE IF NOT EXISTS spoke_handoffs (
  id              text PRIMARY KEY,
  source_slug     text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  target_slug     text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  target_persona  text NOT NULL DEFAULT 'main',
  kind            text NOT NULL CHECK (kind IN ('verify_build', 'diagnostic_question', 'fleet_action_proposal')),
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'replied', 'needs_human', 'declined', 'closed')),
  result          text CHECK (result IS NULL OR result IN ('pass', 'fail', 'blocked', 'info')),
  summary         text NOT NULL DEFAULT '',
  checks          jsonb NOT NULL DEFAULT '[]'::jsonb,
  upstream_ref    text NOT NULL DEFAULT '',
  build_ref       text NOT NULL DEFAULT '',
  idempotency_key text NOT NULL DEFAULT '',
  exchange_count  integer NOT NULL DEFAULT 1 CHECK (exchange_count >= 1),
  max_exchanges   integer NOT NULL DEFAULT 2 CHECK (max_exchanges BETWEEN 1 AND 3),
  exchanges       jsonb NOT NULL DEFAULT '[]'::jsonb,
  artifacts       jsonb NOT NULL DEFAULT '[]'::jsonb,
  planka_card_id  text NOT NULL DEFAULT '',
  body_purged_at  timestamptz,
  created_by      text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS spoke_handoffs_source_updated_idx
  ON spoke_handoffs (source_slug, updated_at DESC);
CREATE INDEX IF NOT EXISTS spoke_handoffs_target_updated_idx
  ON spoke_handoffs (target_slug, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS spoke_handoffs_source_idempotency_idx
  ON spoke_handoffs (source_slug, idempotency_key)
  WHERE idempotency_key <> '';

-- Cross-hub observer MCP async handoff lane (#2263, docs/prd/observer-mcp-handoff-prd.md).
-- Double opt-in (observerTokens.enabled + observerTokens.handoffEnabled + token scope observer:handoff).
CREATE TABLE IF NOT EXISTS maintainer_handoffs (
  id                text PRIMARY KEY,
  observer_token_id text NOT NULL,
  observer_label    text NOT NULL DEFAULT '',
  kind              text NOT NULL CHECK (kind IN ('verify_build', 'diagnostic_question', 'fleet_action_proposal')),
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'replied', 'needs_human', 'declined', 'closed')),
  result            text CHECK (result IS NULL OR result IN ('pass', 'fail', 'blocked', 'info')),
  summary           text NOT NULL DEFAULT '',
  checks            jsonb NOT NULL DEFAULT '[]'::jsonb,
  upstream_ref      text NOT NULL DEFAULT '',
  build_ref         text NOT NULL DEFAULT '',
  idempotency_key   text NOT NULL DEFAULT '',
  exchange_count    integer NOT NULL DEFAULT 1 CHECK (exchange_count >= 1),
  max_exchanges     integer NOT NULL DEFAULT 2 CHECK (max_exchanges BETWEEN 1 AND 3),
  exchanges         jsonb NOT NULL DEFAULT '[]'::jsonb,
  artifacts         jsonb NOT NULL DEFAULT '[]'::jsonb,
  body_purged_at    timestamptz,
  created_by        text NOT NULL DEFAULT '',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS maintainer_handoffs_token_updated_idx
  ON maintainer_handoffs (observer_token_id, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS maintainer_handoffs_token_idempotency_idx
  ON maintainer_handoffs (observer_token_id, idempotency_key)
  WHERE idempotency_key <> '';

-- Standard Remote MCP Server Integrations (PRD remote-mcp-integrations, U3).
-- Credentials NEVER live in Postgres: secret_name points to tenant--<slug>--REMOTE_MCP_<ID> in Secret Manager.
CREATE TABLE IF NOT EXISTS remote_mcp_connectors (
  id               text PRIMARY KEY,
  slug             text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  name             text NOT NULL,
  url              text NOT NULL,
  host             text NOT NULL,
  auth_type        text NOT NULL CHECK (auth_type IN ('none', 'bearer', 'oauth2', 'axle-observer')),
  secret_name      text NOT NULL DEFAULT '',
  mode             text NOT NULL DEFAULT 'read-only' CHECK (mode IN ('read-only', 'read-write')),
  allowed_tools    jsonb NOT NULL DEFAULT '[]'::jsonb,
  allowed_personas jsonb NOT NULL DEFAULT '["main"]'::jsonb,
  discovered_tools jsonb NOT NULL DEFAULT '[]'::jsonb,
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending_approval', 'needs_reauth', 'disabled', 'error')),
  oauth_metadata   jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  last_verified_at timestamptz,
  UNIQUE (slug, name)
);
CREATE INDEX IF NOT EXISTS remote_mcp_connectors_slug_idx ON remote_mcp_connectors (slug, status);

-- One-time 60-second consent codes for 1-click Axle-to-Axle Observer Consent (U7).
-- Stores ONLY sha256(code) + approved scope metadata; the actual axo_... token is minted at
-- server-to-server exchange time and NEVER touches browser URLs or Postgres.
CREATE TABLE IF NOT EXISTS observer_consent_codes (
  code_hash        text PRIMARY KEY,
  label            text NOT NULL,
  scopes           jsonb NOT NULL DEFAULT '[]'::jsonb,
  expires_in_days  integer NOT NULL DEFAULT 30,
  consumer_origin  text NOT NULL,
  approved_by      text NOT NULL,
  expires_at       timestamptz NOT NULL,
  consumed_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS observer_consent_codes_expires_idx ON observer_consent_codes (expires_at);

-- Short-lived PKCE S256 OAuth 2.1 authorization states for Remote MCP browser connect (U6).
-- Single-use (consumed_at) and short TTL (10 min); access/refresh tokens NEVER live in Postgres.
CREATE TABLE IF NOT EXISTS remote_mcp_oauth_states (
  state            text PRIMARY KEY,
  slug             text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  connector_id     text NOT NULL DEFAULT '',
  connector_name   text NOT NULL,
  url              text NOT NULL,
  host             text NOT NULL,
  mode             text NOT NULL DEFAULT 'read-only' CHECK (mode IN ('read-only', 'read-write')),
  allowed_personas jsonb NOT NULL DEFAULT '["main"]'::jsonb,
  code_verifier    text NOT NULL,
  token_endpoint   text NOT NULL,
  client_id        text NOT NULL,
  client_secret    text NOT NULL DEFAULT '',
  redirect_uri     text NOT NULL,
  return_to        text NOT NULL DEFAULT '/admin',
  actor            text NOT NULL,
  is_hub_admin     boolean NOT NULL DEFAULT false,
  expires_at       timestamptz NOT NULL,
  consumed_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS remote_mcp_oauth_states_expires_idx ON remote_mcp_oauth_states (expires_at);

-- Governed self-service scheduled automations for hub and spoke personas (#2404).
-- Policy-controlled (AUTOMATIONS_SELF_SERVICE_ENABLED, off by default). Rows are strictly
-- scoped by (slug, owner_persona); cross-tenant access and non-owner mutations are refused.
-- Removed jobs stay as status='removed' so audit attribution remains resolvable while
-- active/paused unique indexes prevent duplicate scheduling.
CREATE TABLE IF NOT EXISTS persona_automations (
  id                     text PRIMARY KEY,
  slug                   text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
  owner_kind             text NOT NULL CHECK (owner_kind IN ('hub-agent', 'tenant', 'hub')),
  owner_persona          text NOT NULL,
  owner_actor            text NOT NULL,
  name                   text NOT NULL,
  status                 text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'removed')),
  schedule_kind          text NOT NULL CHECK (schedule_kind IN ('cron', 'every')),
  cron_expr              text,
  every_expr             text,
  tz                     text NOT NULL DEFAULT 'UTC',
  message                text NOT NULL,
  timeout_seconds        integer NOT NULL DEFAULT 300 CHECK (timeout_seconds BETWEEN 30 AND 1800),
  side_effect_class      text NOT NULL DEFAULT 'read' CHECK (side_effect_class IN ('read', 'internal_write', 'send', 'delete')),
  approver               text,
  action_cap             integer CHECK (action_cap IS NULL OR action_cap >= 1),
  expires_at             timestamptz,
  estimated_monthly_usd  double precision NOT NULL DEFAULT 0 CHECK (estimated_monthly_usd >= 0),
  schedule_fingerprint   text NOT NULL,
  idempotency_key        text NOT NULL DEFAULT '',
  description            text NOT NULL DEFAULT '',
  created_by             text NOT NULL,
  updated_by             text NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  paused_at              timestamptz,
  removed_at             timestamptz,
  removed_by             text
);
CREATE INDEX IF NOT EXISTS persona_automations_slug_owner_idx
  ON persona_automations (slug, owner_persona, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS persona_automations_active_name_idx
  ON persona_automations (slug, owner_persona, name)
  WHERE status IN ('active', 'paused');
CREATE UNIQUE INDEX IF NOT EXISTS persona_automations_active_fingerprint_idx
  ON persona_automations (slug, owner_persona, schedule_fingerprint)
  WHERE status IN ('active', 'paused');
CREATE UNIQUE INDEX IF NOT EXISTS persona_automations_active_idempotency_idx
  ON persona_automations (slug, owner_persona, idempotency_key)
  WHERE status IN ('active', 'paused') AND idempotency_key <> '';

-- Scoped post-turn continuity links for delegated work (#2379).
-- Binds an originating assistant conversation + verified principal + hub to a Planka card,
-- coding runner, and GitHub PR so material transitions after the single terminal reply emit
-- separate authenticated follow-up events without ever crossing users or hubs.
CREATE TABLE IF NOT EXISTS delegated_work_links (
  id                  text PRIMARY KEY,
  hub_slug            text NOT NULL DEFAULT 'hub',
  door                text NOT NULL DEFAULT 'openwebui',
  conversation_id     text NOT NULL,
  turn_id             text NOT NULL DEFAULT '',
  principal_subject   text NOT NULL,
  principal_email     text NOT NULL,
  principal_actor     text NOT NULL DEFAULT '',
  card_id             text NOT NULL DEFAULT '',
  runner_id           text NOT NULL DEFAULT '',
  repo                text NOT NULL DEFAULT '',
  pr_number           integer CHECK (pr_number IS NULL OR pr_number > 0),
  pr_url              text NOT NULL DEFAULT '',
  owner_agent         text NOT NULL DEFAULT '',
  state               text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'closed')),
  last_head_sha       text NOT NULL DEFAULT '',
  last_pr_state       text NOT NULL DEFAULT '',
  last_review_state   text NOT NULL DEFAULT '',
  last_reconciled_at  timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delegated_work_links_scope_idx
  ON delegated_work_links (hub_slug, principal_subject, conversation_id, state);
CREATE INDEX IF NOT EXISTS delegated_work_links_card_idx
  ON delegated_work_links (hub_slug, card_id) WHERE card_id <> '';
CREATE INDEX IF NOT EXISTS delegated_work_links_runner_idx
  ON delegated_work_links (hub_slug, runner_id) WHERE runner_id <> '';
CREATE INDEX IF NOT EXISTS delegated_work_links_pr_idx
  ON delegated_work_links (repo, pr_number, state) WHERE pr_number IS NOT NULL;

-- Authenticated post-turn follow-up events & visible inbox fallback (#2379).
-- UNIQUE (link_id, transition_key) guarantees at-most-once delivery across forward/reverse
-- event orderings, duplicate webhooks/reports, and bounded reconciliation sweeps.
CREATE TABLE IF NOT EXISTS delegated_followup_events (
  id                  text PRIMARY KEY,
  link_id             text NOT NULL REFERENCES delegated_work_links(id) ON DELETE CASCADE,
  hub_slug            text NOT NULL,
  door                text NOT NULL,
  conversation_id     text NOT NULL,
  principal_subject   text NOT NULL,
  principal_email     text NOT NULL,
  transition_key      text NOT NULL,
  transition_kind     text NOT NULL CHECK (transition_kind IN (
                        'runner_succeeded', 'runner_failed', 'runner_timed_out', 'runner_cancelled',
                        'review_changes_requested', 'review_approved',
                        'pr_merged', 'pr_closed',
                        'access_escalated', 'blocker_escalated', 'already_shipped'
                      )),
  card_id             text NOT NULL DEFAULT '',
  runner_id           text NOT NULL DEFAULT '',
  repo                text NOT NULL DEFAULT '',
  pr_number           integer,
  head_sha            text NOT NULL DEFAULT '',
  owner_agent         text NOT NULL DEFAULT '',
  blocker             text NOT NULL DEFAULT '',
  next_action         text NOT NULL DEFAULT '',
  summary             text NOT NULL,
  delivery_mode       text NOT NULL DEFAULT 'inbox' CHECK (delivery_mode IN ('push', 'inbox')),
  delivery_state      text NOT NULL DEFAULT 'inbox' CHECK (delivery_state IN ('pending', 'pushed', 'inbox', 'collected', 'acked')),
  delivered_at        timestamptz,
  acked_at            timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (link_id, transition_key)
);
CREATE INDEX IF NOT EXISTS delegated_followup_events_inbox_idx
  ON delegated_followup_events (hub_slug, principal_subject, door, delivery_state, created_at ASC);
CREATE INDEX IF NOT EXISTS delegated_followup_events_conv_idx
  ON delegated_followup_events (hub_slug, principal_subject, conversation_id, created_at DESC);

-- Per-deployment Hub Admin Assistant setup and Needs Admin Auto mode (#2405).
-- Default for unconfigured deployments is needs_admin_auto_mode = false (Auto mode OFF).
-- Keyed by deployment_id so multiple deployments stay isolated and persist across restarts.
CREATE TABLE IF NOT EXISTS hub_assistant_settings (
  deployment_id         text PRIMARY KEY,
  needs_admin_auto_mode boolean NOT NULL DEFAULT false,
  updated_by            text,
  updated_at            timestamptz NOT NULL DEFAULT now()
);

-- Durable terminal notification subscriptions keyed on runner_id (#2309).
-- Automatically populated when a card-dispatched runner is created (or via the
-- governed subscription API) so terminal outcomes deliver exact 1 final status to
-- the originating conversation and wake the dispatch owner within <= 2 minutes
-- even after the initiating agent turn exits or control-api restarts.
CREATE TABLE IF NOT EXISTS runner_terminal_subscriptions (
  runner_id                 text PRIMARY KEY,
  slug                      text NOT NULL,
  card_id                   text NOT NULL DEFAULT '',
  owner_persona             text NOT NULL DEFAULT '',
  origin_channel            text NOT NULL DEFAULT '',
  origin_thread_id          text NOT NULL DEFAULT '',
  origin_conversation_id    text NOT NULL DEFAULT '',
  origin_principal_subject  text NOT NULL DEFAULT '',
  origin_principal_email    text NOT NULL DEFAULT '',
  status                    text NOT NULL DEFAULT 'subscribed'
                              CHECK (status IN ('subscribed', 'delivered', 'failed', 'escalated')),
  terminal_state            text NOT NULL DEFAULT '',
  terminal_error            text NOT NULL DEFAULT '',
  terminal_pr_url           text NOT NULL DEFAULT '',
  terminal_summary          text NOT NULL DEFAULT '',
  attempts                  integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error                text NOT NULL DEFAULT '',
  next_retry_at             timestamptz,
  conversation_delivered_at timestamptz,
  owner_woken_at            timestamptz,
  owner_wake_directive_id   text NOT NULL DEFAULT '',
  blocker_card_comment_id   text NOT NULL DEFAULT '',
  blocker_escalated_at      timestamptz,
  created_at                timestamptz NOT NULL DEFAULT now(),
  terminal_at               timestamptz,
  delivered_at              timestamptz,
  updated_at                timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS runner_terminal_subscriptions_status_idx
  ON runner_terminal_subscriptions (status, next_retry_at, created_at ASC);
CREATE INDEX IF NOT EXISTS runner_terminal_subscriptions_slug_card_idx
  ON runner_terminal_subscriptions (slug, card_id)
  WHERE card_id <> '';

-- Fail-closed testbed verification leases (#2529).
-- Double-gated on hub.deploymentTier=testbed AND observerTokens.enabled=true AND
-- observerTokens.testbedLeaseEnabled=true (default off). Serialized in Postgres via
-- pg_advisory_xact_lock(hashtext('testbed_leases:' || hub_slug)) with stale-row expiry
-- inside the transaction before conflict checks/inserts.
CREATE TABLE IF NOT EXISTS testbed_leases (
  id             text PRIMARY KEY,
  hub_slug       text NOT NULL DEFAULT 'hub',
  mode           text NOT NULL CHECK (mode IN ('shared', 'exclusive')),
  holder_id      text NOT NULL,
  holder_label   text NOT NULL DEFAULT '',
  actor          text NOT NULL,
  reason         text NOT NULL,
  acquired_at    timestamptz NOT NULL DEFAULT now(),
  renewed_at     timestamptz,
  expires_at     timestamptz NOT NULL,
  released_at    timestamptz,
  released_by    text,
  release_reason text
);
CREATE INDEX IF NOT EXISTS testbed_leases_active_idx
  ON testbed_leases (hub_slug, expires_at)
  WHERE released_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS testbed_leases_exclusive_active_idx
  ON testbed_leases (hub_slug)
  WHERE mode = 'exclusive' AND released_at IS NULL;

-- Opt-in GitHub App event routing to scoped maintenance-spoke personas (#2580).
-- Persists ONLY minimal identifiers and outcomes (zero raw issue/PR text, comments,
-- secrets, or advisory details). Provides durable delivery deduplication across restarts,
-- semantic deduplication, entity watermarks, runtime binding revocations, and strict
-- separation between inbox/delivery acknowledgement and verified tool-backed turn proof.
CREATE TABLE IF NOT EXISTS github_spoke_routing_deliveries (
  delivery_id           text PRIMARY KEY,
  binding_id            text NOT NULL DEFAULT '',
  tenant_slug           text NOT NULL DEFAULT '',
  installation_id       bigint,
  repository_id         bigint,
  repo                  text NOT NULL DEFAULT '',
  event                 text NOT NULL,
  action                text NOT NULL DEFAULT '',
  entity_kind           text NOT NULL DEFAULT '',
  entity_number         integer,
  head_sha              text NOT NULL DEFAULT '',
  semantic_key          text NOT NULL DEFAULT '',
  event_timestamp       timestamptz,
  decision              text NOT NULL CHECK (decision IN ('dry_run', 'routed', 'suppressed', 'rejected', 'failed')),
  suppression_reason    text NOT NULL DEFAULT '',
  target_persona        text NOT NULL DEFAULT '',
  coverage_status       text NOT NULL DEFAULT 'not_applicable' CHECK (coverage_status IN ('not_applicable', 'unknown', 'denied', 'verified')),
  dry_run               boolean NOT NULL DEFAULT true,
  enforced_tools        jsonb NOT NULL DEFAULT '[]'::jsonb,
  dispatch_id           text NOT NULL DEFAULT '',
  directive_id          text NOT NULL DEFAULT '',
  inbox_ack_status      text NOT NULL DEFAULT 'none' CHECK (inbox_ack_status IN ('none', 'dry_run', 'queued', 'dispatched', 'acked', 'failed')),
  inbox_acked_at        timestamptz,
  turn_proof_status     text NOT NULL DEFAULT 'unverified' CHECK (turn_proof_status IN ('unverified', 'pending', 'verified_tool_backed', 'completed_no_tool_proof', 'failed', 'timed_out', 'rejected')),
  turn_proof_tool_count integer NOT NULL DEFAULT 0 CHECK (turn_proof_tool_count >= 0),
  turn_proof_tools      jsonb NOT NULL DEFAULT '[]'::jsonb,
  turn_proof_at         timestamptz,
  received_at           timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS github_spoke_routing_deliveries_semantic_active_idx
  ON github_spoke_routing_deliveries (binding_id, semantic_key)
  WHERE semantic_key <> '' AND decision = 'routed';
CREATE INDEX IF NOT EXISTS github_spoke_routing_deliveries_semantic_idx
  ON github_spoke_routing_deliveries (binding_id, semantic_key, decision)
  WHERE semantic_key <> '';
CREATE INDEX IF NOT EXISTS github_spoke_routing_deliveries_entity_idx
  ON github_spoke_routing_deliveries (repository_id, entity_kind, entity_number, received_at DESC)
  WHERE repository_id IS NOT NULL AND entity_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS github_spoke_routing_deliveries_directive_idx
  ON github_spoke_routing_deliveries (directive_id)
  WHERE directive_id <> '';

CREATE TABLE IF NOT EXISTS github_spoke_routing_watermarks (
  repository_id     bigint NOT NULL,
  entity_kind       text NOT NULL,
  entity_number     integer NOT NULL,
  last_head_sha     text NOT NULL DEFAULT '',
  last_comment_id   bigint NOT NULL DEFAULT 0,
  last_event_at     timestamptz,
  last_state        text NOT NULL DEFAULT '',
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, entity_kind, entity_number)
);

CREATE TABLE IF NOT EXISTS github_spoke_routing_revocations (
  binding_id    text PRIMARY KEY,
  revoked_by    text NOT NULL DEFAULT '',
  reason        text NOT NULL DEFAULT '',
  revoked_at    timestamptz NOT NULL DEFAULT now()
);

-- Per-spoke Outlook agent mailbox setup, verification, and activation state (#345).
-- Stores identity metadata, verification summaries, and synthetic round-trip evidence only.
-- Never stores Microsoft credentials, tokens, passwords, message subjects, or bodies.
CREATE TABLE IF NOT EXISTS outlook_agent_mailboxes (
  slug                         text PRIMARY KEY REFERENCES tenants(slug) ON DELETE CASCADE,
  mode                         text NOT NULL DEFAULT 'existing' CHECK (mode IN ('existing', 'new')),
  mailbox_address              text NOT NULL DEFAULT '',
  mailbox_display_name         text NOT NULL DEFAULT '',
  mailbox_object_id            text NOT NULL DEFAULT '',
  tenant_id                    text NOT NULL DEFAULT '',
  app_id                       text NOT NULL DEFAULT '',
  service_principal_object_id  text NOT NULL DEFAULT '',
  canary_denied_mailbox        text NOT NULL DEFAULT '',
  verification_checks          jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_verified_at             timestamptz,
  live_round_trip_status       text NOT NULL DEFAULT 'not_run' CHECK (live_round_trip_status IN ('not_run', 'passed', 'failed')),
  live_round_trip_evidence     jsonb NOT NULL DEFAULT '{}'::jsonb,
  live_round_trip_checked_at   timestamptz,
  activation_state             text NOT NULL DEFAULT 'inactive' CHECK (activation_state IN ('inactive', 'enabled', 'disabled')),
  activated_at                 timestamptz,
  activated_by                 text,
  disabled_at                  timestamptz,
  disabled_by                  text,
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  updated_by                   text NOT NULL DEFAULT '',
  CONSTRAINT outlook_agent_mailboxes_round_trip_evidence_chk CHECK (
    live_round_trip_status <> 'passed' OR (
      (live_round_trip_evidence->>'inboundTurnOnIntendedSpoke') = 'true'
      AND (live_round_trip_evidence->>'specialistUnderForwarderAuthority') = 'true'
      AND (live_round_trip_evidence->>'reviewerApproved') = 'true'
      AND (live_round_trip_evidence->>'singleReplyInOriginalThreadAndSentItems') = 'true'
      AND (live_round_trip_evidence->>'blockedReviewYieldedNoReply') = 'true'
      AND (live_round_trip_evidence->>'duplicateNotificationSuppressed') = 'true'
      AND (live_round_trip_evidence->>'crossSpokeIsolationVerified') = 'true'
    )
  )
);
-- Mailbox address, mailbox object ID, app ID, and service principal ID all stay reserved
-- even when a spoke is disabled, because disabling in Control API does not revoke Exchange RBAC assignments.
CREATE UNIQUE INDEX IF NOT EXISTS outlook_agent_mailboxes_active_address_uidx
  ON outlook_agent_mailboxes (LOWER(mailbox_address))
  WHERE mailbox_address <> '';
CREATE UNIQUE INDEX IF NOT EXISTS outlook_agent_mailboxes_mailbox_object_id_uidx
  ON outlook_agent_mailboxes (LOWER(mailbox_object_id))
  WHERE mailbox_object_id <> '';
CREATE UNIQUE INDEX IF NOT EXISTS outlook_agent_mailboxes_app_id_uidx
  ON outlook_agent_mailboxes (LOWER(app_id))
  WHERE app_id <> '';
CREATE UNIQUE INDEX IF NOT EXISTS outlook_agent_mailboxes_sp_id_uidx
  ON outlook_agent_mailboxes (LOWER(service_principal_object_id))
  WHERE service_principal_object_id <> '';

-- Private deployment-to-issue attribution links for neutral public issue labels (`src:hub`).
-- Maps (repo, issue_number) to non-hub deployment caller ids (`from` / `affects`) so public
-- platform issues carry `src:hub` without exposing deployment names, while preserving closed-issue
-- read authorization, coordination comment authorization, list filters, and issue-watch discovery.
CREATE TABLE IF NOT EXISTS issue_caller_links (
  repo          text NOT NULL,
  issue_number  integer NOT NULL CHECK (issue_number > 0),
  caller        text NOT NULL,
  relation      text NOT NULL CHECK (relation IN ('from', 'affects')),
  source        text NOT NULL DEFAULT 'filed' CHECK (source IN ('filed', 'legacy')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repo, issue_number, caller, relation)
);
CREATE INDEX IF NOT EXISTS issue_caller_links_caller_idx
  ON issue_caller_links (lower(repo), caller, relation, issue_number DESC);
CREATE INDEX IF NOT EXISTS issue_caller_links_issue_idx
  ON issue_caller_links (lower(repo), issue_number);

-- Tracks platform issues that have been migrated off legacy `from:<caller>`/`affects:<caller>`
-- labels onto `src:hub`. Once migrated, legacy deployment labels no longer grant access.
CREATE TABLE IF NOT EXISTS issue_caller_migrations (
  repo          text NOT NULL,
  issue_number  integer NOT NULL CHECK (issue_number > 0),
  migrated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repo, issue_number)
);





