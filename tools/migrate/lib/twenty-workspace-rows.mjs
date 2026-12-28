#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
/**
 * Explicit opt-in source-only logical row merge for Twenty workspace business
 * objects (tasks / opportunities + allowlisted FK closure). Default is dry-run.
 *
 * Security / correctness:
 * - PG URL parsed into libpq env (PGHOST/PGUSER/PGPASSWORD/…); never on argv
 * - SQL via stdin only (no -c with private row payloads)
 * - VERBOSITY=sqlstate; errors expose SQLSTATE/phase/table only
 * - Source export is ONE REPEATABLE READ READ ONLY psql script/snapshot
 * - Slug mismatch fails closed (no silent sole-ACTIVE fallback)
 * - Non-internal triggers on allowlisted tables fail closed; never disabled
 * - Generated searchVector excluded; jsonb_populate_record from raw JSON text
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import readline from 'node:readline';

export const TOOL = 'twenty-workspace-rows';
export const TOOL_VERSION = 2;

/** Explicit allowlist + FK insert order. Unknown objects fail closed. */
export const ALLOWLIST = Object.freeze(['company', 'person', 'opportunity', 'task', 'taskTarget']);

/**
 * Opt-in whole-business cohort. Default export/plan/apply stay on ALLOWLIST.
 * Insert order is parent → child, including note before noteTarget.
 */
export const FULL_BUSINESS = Object.freeze([
  'company',
  'person',
  'opportunity',
  'task',
  'taskTarget',
  'note',
  'noteTarget',
]);

/**
 * Private history only. Never planned or inserted.
 * timelineActivity is an audit timeline (links into workflow/message objects).
 * workflowRun stores enqueue/start/end/status/state/stepLogs — operation state.
 */
export const ARCHIVE_TABLES = Object.freeze(['timelineActivity', 'workflowRun']);

export const ARCHIVE_REASONS = Object.freeze({
  timelineActivity: 'audit_timeline_not_inserted',
  workflowRun: 'workflow_operation_state_not_inserted',
  soft_deleted: 'soft_deleted_not_resurrected',
});

/** Generated / non-writable columns excluded from INSERT payloads. */
export const EXCLUDE_COLUMNS = Object.freeze(['searchVector']);

/**
 * Non-internal triggers allowed on allowlisted tables.
 * Empty: any user/enabled trigger fails closed (Twenty CRM tables expected clean).
 */
export const ALLOWED_TRIGGERS = Object.freeze([]);

const FK_CLOSURE = Object.freeze({
  opportunity: ['companyId', 'pointOfContactId', 'ownerId'],
  task: ['assigneeId'],
  taskTarget: ['taskId', 'targetCompanyId', 'targetPersonId', 'targetOpportunityId'],
  person: ['companyId'],
  company: ['accountOwnerId'],
  note: [],
  noteTarget: ['noteId', 'targetCompanyId', 'targetPersonId', 'targetOpportunityId'],
});

const ALLOWED_SSL_PARAMS = Object.freeze([
  'sslmode',
  'sslrootcert',
  'sslcert',
  'sslkey',
  'sslcrl',
  'sslnegotiation',
]);

function sha256(s) {
  return createHash('sha256').update(s).digest('hex');
}

function qi(s) {
  return `"${String(s).replaceAll('"', '""')}"`;
}

function lit(s) {
  return `'${String(s).replaceAll("'", "''")}'`;
}

function assertDollarTag(tag) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tag)) throw new Error('dollar_quote_tag');
}

/**
 * Dollar-quote payload. The tag is checked absent from the payload.
 * Payload bytes are copied unchanged between the delimiters.
 * nextHex is injectable for tests; production draws 16 random bytes.
 */
export function dollarQuote(payload, nextHex = () => randomBytes(16).toString('hex')) {
  const text = String(payload);
  for (let i = 0; i < 64; i++) {
    const tag = `twr_${String(nextHex())}`;
    assertDollarTag(tag);
    const delim = `$${tag}$`;
    if (!text.includes(delim)) return delim + text + delim;
  }
  throw new Error('dollar_quote_tag_exhausted');
}

/**
 * Seal one DO statement. preferredTag is the template delimiter
 * (keep_/noop_/cas_/schema_guard/ws). When `$preferredTag$` occurs in body,
 * only the opening and closing delimiters change, to a tag absent from the
 * entire body. Body bytes stay exact, including any interior copy of the
 * template tag. When the body does not contain the template tag, the
 * statement keeps that tag.
 */
export function wrapOuterDo(preferredTag, body) {
  assertDollarTag(preferredTag);
  const text = String(body);
  const preferredDelim = `$${preferredTag}$`;
  let tag = preferredTag;
  if (text.includes(preferredDelim)) {
    tag = null;
    for (let i = 0; i < 64; i++) {
      const candidate = `twr_outer_${randomBytes(16).toString('hex')}`;
      assertDollarTag(candidate);
      if (!text.includes(`$${candidate}$`)) {
        tag = candidate;
        break;
      }
    }
    if (!tag) throw new Error('dollar_quote_tag_exhausted');
  }
  const delim = `$${tag}$`;
  if (text.includes(delim)) throw new Error('dollar_quote_collision');
  return `DO ${delim}${text}${delim};`;
}

function die(msg, code = 1) {
  console.error(JSON.stringify({ tool: TOOL, error: String(msg) }));
  process.exit(code);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) args[key] = true;
      else {
        args[key] = next;
        i++;
      }
    } else args._.push(a);
  }
  return args;
}

function pgUrlFromEnv(envName = 'PG_DATABASE_URL') {
  const url = process.env[envName] || process.env.DATABASE_URL;
  if (!url) die(`missing database URL in env ${envName} (or DATABASE_URL)`);
  return url;
}

/** Parse postgres URL → libpq env fields. Never returns password in logs. */
export function parsePgUrl(urlString) {
  let u;
  try {
    u = new URL(urlString);
  } catch {
    throw new Error('invalid_database_url');
  }
  if (!/^postgres(ql)?:$/i.test(u.protocol)) throw new Error('invalid_database_url_scheme');
  const database = decodeURIComponent((u.pathname || '').replace(/^\//, ''));
  if (!database) throw new Error('invalid_database_url_dbname');
  const env = {
    PGHOST: u.hostname || 'localhost',
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username || ''),
    PGDATABASE: database,
  };
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  for (const [k, v] of u.searchParams.entries()) {
    const key = k.toLowerCase();
    if (ALLOWED_SSL_PARAMS.includes(key)) {
      env[`PG${key.toUpperCase()}`] = v;
    } else if (key === 'sslmode') {
      env.PGSSLMODE = v;
    }
  }
  // Prefer explicit sslmode from URL query (libpq uses PGSSLMODE)
  if (u.searchParams.has('sslmode')) env.PGSSLMODE = u.searchParams.get('sslmode');
  return env;
}

function extractSqlstate(stderr) {
  const text = String(stderr || '');
  const m =
    text.match(/SQLSTATE\s*[:=]?\s*([0-9A-Z]{5})/i) ||
    text.match(/\bERROR:\s*.*?\b([0-9A-Z]{5})\b/i) ||
    text.match(/\b([0-9A-Z]{5}):\s/);
  return m ? m[1].toUpperCase() : 'XXXXX';
}

const SQLSTATE_REASON = Object.freeze({
  TW001: 'preserve_target_stale',
  TW002: 'preserve_target_missing_or_deleted',
});

function psqlError({ phase, table = null, stderr }) {
  const sqlstate = extractSqlstate(stderr);
  const reason = SQLSTATE_REASON[sqlstate] || null;
  const err = new Error(
    JSON.stringify({
      tool: TOOL,
      phase,
      table,
      sqlstate,
      ...(reason ? { reason } : {}),
    }),
  );
  err.sqlstate = sqlstate;
  err.phase = phase;
  err.table = table;
  return err;
}

function jsonValueEnd(s) {
  const open = s[0];
  if (open !== '{' && open !== '[') return -1;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * Reconstruct JSON from psql stdout. psql may wrap long json_agg output across
 * lines even with -A; never take a single wrapped fragment.
 */
export function extractJsonText(raw) {
  const text = String(raw || '')
    .replace(/\r/g, '')
    .trim();
  if (!text) return '';
  const cleaned = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^(BEGIN|COMMIT|SET|DO|ROLLBACK)\b/i.test(l))
    .join('\n');
  const candidates = [cleaned, cleaned.replace(/\n\s*/g, ' '), text];
  for (const candidate of candidates) {
    const idxArr = candidate.indexOf('[');
    const idxObj = candidate.indexOf('{');
    let idx = -1;
    if (idxArr < 0) idx = idxObj;
    else if (idxObj < 0) idx = idxArr;
    else idx = Math.min(idxArr, idxObj);
    if (idx < 0) continue;
    const slice = candidate.slice(idx);
    try {
      JSON.parse(slice);
      return slice;
    } catch {
      const end = jsonValueEnd(slice);
      if (end > 0) {
        const sub = slice.slice(0, end);
        try {
          JSON.parse(sub);
          return sub;
        } catch {
          /* try next candidate */
        }
      }
    }
  }
  return '';
}

/**
 * psql helper: credentials only in child env; SQL only on stdin; never logs URL/password.
 */
export function makePsql(url, { readOnly = true, statementTimeoutMs = 60000 } = {}) {
  const pgEnv = parsePgUrl(url);
  const baseEnv = {
    ...process.env,
    ...pgEnv,
    PGAPPNAME: TOOL,
    // Prevent psql from wrapping long json_agg lines (breaks JSON.parse).
    COLUMNS: '1048576',
    // Force UTC + sqlstate verbosity via PGOPTIONS; source stays read-only.
    PGOPTIONS: [
      readOnly ? '-c default_transaction_read_only=on' : null,
      '-c TimeZone=UTC',
      `-c statement_timeout=${Number(statementTimeoutMs) || 60000}`,
    ]
      .filter(Boolean)
      .join(' '),
  };
  // Strip any accidental DATABASE_URL/PG* URL leakage into child logs via our code paths only.
  delete baseEnv.DATABASE_URL;
  delete baseEnv.PG_DATABASE_URL;

  function runScript(sql, { phase = 'query', table = null, tuplesOnly = true } = {}) {
    const args = [
      '-X',
      '-q', // suppress BEGIN/SET/COMMIT tags that break JSON parsing
      '-v',
      'ON_ERROR_STOP=1',
      '-P',
      'pager=off',
    ];
    if (tuplesOnly) args.push('-tA');
    // Verbosity=sqlstate is a psql meta-command, not -v assignment.
    const input = `\\set VERBOSITY sqlstate\n${String(sql)}`;
    const r = spawnSync('psql', args, {
      env: baseEnv,
      input,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (r.status !== 0) {
      throw psqlError({ phase, table, stderr: r.stderr || r.stdout || '' });
    }
    return (r.stdout || '').trim();
  }

  function qjson(sql, opts = {}) {
    const raw = runScript(`SELECT coalesce(json_agg(t), '[]'::json) FROM (${sql}) t;`, opts);
    const payload = extractJsonText(raw) || '[]';
    return JSON.parse(payload);
  }

  function qscalar(sql, opts = {}) {
    const raw = runScript(sql.endsWith(';') ? sql : `${sql};`, opts);
    const lines = raw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.length ? lines[lines.length - 1] : '';
  }

  function qoneJson(sql, opts = {}) {
    const raw = runScript(sql.endsWith(';') ? sql : `${sql};`, opts);
    const payload = extractJsonText(raw);
    if (!payload) return null;
    return JSON.parse(payload);
  }

  function streamScript(sql, onLine, { phase = 'query', table = null } = {}) {
    const args = ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-P', 'pager=off', '-tA'];
    const input = `\\set VERBOSITY sqlstate\n${String(sql)}`;
    return new Promise((resolve, reject) => {
      const child = spawn('psql', args, { env: baseEnv });
      let stderr = '';
      let stdoutRest = '';
      let failed = false;
      const fail = (err) => {
        if (failed) return;
        failed = true;
        reject(err);
      };
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        stdoutRest += line;
        // Unaligned psql should not wrap; if it does, concat until JSON parses.
        const candidate = stdoutRest.trim();
        if (!candidate) {
          stdoutRest = '';
          return;
        }
        if (/^(BEGIN|COMMIT|SET|DO|ROLLBACK)\b/i.test(candidate)) {
          stdoutRest = '';
          return;
        }
        try {
          JSON.parse(candidate);
        } catch {
          return;
        }
        stdoutRest = '';
        try {
          onLine(candidate);
        } catch (err) {
          child.kill('SIGTERM');
          fail(err);
        }
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('error', (err) => fail(err));
      child.on('close', (code) => {
        if (failed) return;
        if (code !== 0) {
          fail(psqlError({ phase, table, stderr: stderr || stdoutRest }));
          return;
        }
        if (stdoutRest.trim()) {
          fail(new Error('export_stream_truncated'));
          return;
        }
        resolve();
      });
      child.stdin.write(input);
      child.stdin.end();
    });
  }

  return { runScript, streamScript, qjson, qscalar, qoneJson, readOnly: !!readOnly };
}

/**
 * Workspace lookup.
 * - If slug provided: must match exactly one workspace subdomain (fail closed; no ACTIVE fallback).
 * - If slug omitted: require exactly one ACTIVE workspace.
 */
export function resolveActiveWorkspace(psql, { slug = null } = {}) {
  const workspaces = psql.qjson(
    `SELECT id::text AS id,
            COALESCE(subdomain,'') AS subdomain,
            COALESCE("databaseSchema",'') AS database_schema,
            "activationStatus"::text AS activation_status
     FROM core.workspace
     ORDER BY id`,
    { phase: 'workspace_lookup' },
  );
  let selected;
  if (slug != null && String(slug).length > 0) {
    selected = workspaces.filter((w) => w.subdomain === slug);
    if (selected.length !== 1) {
      throw new Error(`workspace_slug_mismatch slug=${slug} matches=${selected.length}`);
    }
  } else {
    selected = workspaces.filter((w) => w.activation_status === 'ACTIVE');
    if (selected.length !== 1) {
      throw new Error(`workspace_ambiguous active_count=${selected.length}`);
    }
  }
  const ws = selected[0];
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!ws.database_schema || !ws.database_schema.startsWith('workspace_')) {
    throw new Error(`invalid_database_schema`);
  }
  return ws;
}

export function typeHashForColumns(cols) {
  return sha256(
    JSON.stringify(
      cols.map((c) => ({
        name: c.name,
        type: c.type,
        generated: c.generated || '',
        not_null: !!c.not_null,
      })),
    ),
  );
}

export function writableColumns(cols) {
  return cols
    .filter((c) => !c.generated || c.generated === '')
    .map((c) => c.name)
    .filter((n) => !EXCLUDE_COLUMNS.includes(n));
}

/** Cohort or full-business insert order. Anything else fails closed. */
export function canonicalTables(list) {
  if (!list) return ALLOWLIST;
  const encoded = JSON.stringify(list);
  if (encoded === JSON.stringify(ALLOWLIST)) return ALLOWLIST;
  if (encoded === JSON.stringify([...FULL_BUSINESS])) return FULL_BUSINESS;
  throw new Error('allowlist_rejected');
}

export function refTableForColumn(col) {
  if (col === 'companyId' || col === 'targetCompanyId') return 'company';
  if (col === 'pointOfContactId' || col === 'targetPersonId') return 'person';
  if (col === 'targetOpportunityId') return 'opportunity';
  if (col === 'taskId') return 'task';
  if (col === 'noteId') return 'note';
  return null;
}

/** Inventory non-internal triggers; fail closed if any not on ALLOWED_TRIGGERS. */
export function inventoryTriggers(psql, schema, tables = ALLOWLIST) {
  const tableList = tables.map(lit).join(',');
  const rows = psql.qjson(
    `SELECT c.relname AS table_name,
            t.tgname AS trigger_name,
            t.tgenabled AS enabled,
            pg_get_triggerdef(t.oid) AS def
     FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ${lit(schema)}
       AND c.relname IN (${tableList})
       AND NOT t.tgisinternal
     ORDER BY 1, 2`,
    { phase: 'trigger_inventory' },
  );
  const allowed = new Set(ALLOWED_TRIGGERS);
  const unknown = rows.filter((r) => !allowed.has(`${r.table_name}:${r.trigger_name}`));
  return {
    schema,
    triggers: rows.map((r) => ({
      table: r.table_name,
      name: r.trigger_name,
      enabled: r.enabled,
      // def omitted from public summaries; kept for private receipts only when caller asks
      def: r.def,
    })),
    unknown: unknown.map((r) => `${r.table_name}:${r.trigger_name}`),
    ok: unknown.length === 0,
  };
}

export function assertTriggersSafe(inv) {
  if (!inv.ok) {
    throw new Error(`trigger_fail_closed unknown=${inv.unknown.join(',') || 'none'}`);
  }
}

function columnMetaSql(schema, table) {
  return `
    SELECT a.attname AS name,
           pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
           a.attgenerated AS generated,
           a.attnotnull AS not_null
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${lit(schema)}
      AND c.relname = ${lit(table)}
      AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY a.attnum`;
}

/**
 * Single-snapshot source export: one REPEATABLE READ READ ONLY psql script.
 * Returns parsed bundle { workspace, objects, triggers, type_hashes, captured_at }.
 */
export function exportSnapshotExact(psql, { slug = null } = {}) {
  if (!psql.readOnly) throw new Error('export_requires_readonly_psql');

  const slugPred =
    slug != null && String(slug).length > 0
      ? `subdomain = ${lit(slug)}`
      : `"activationStatus" = 'ACTIVE'`;

  // Workspace id/schema resolved in a guarded RO tx, then the cohort export runs in
  // ONE REPEATABLE READ READ ONLY snapshot that re-asserts the same workspace identity.
  let ws;
  try {
    const boot = `
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL timezone TO 'UTC';
${wrapOuterDo(
  'ws',
  `
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM core.workspace WHERE ${slugPred};
  IF n <> 1 THEN
    RAISE EXCEPTION 'workspace_lookup_failed' USING ERRCODE = 'P0001';
  END IF;
END
`,
)}
SELECT row_to_json(w) FROM (
  SELECT id::text AS id,
         COALESCE(subdomain,'') AS subdomain,
         COALESCE("databaseSchema",'') AS database_schema,
         "activationStatus"::text AS activation_status
  FROM core.workspace WHERE ${slugPred} LIMIT 1
) w;
COMMIT;
`;
    ws = psql.qoneJson(boot, { phase: 'export_workspace' });
  } catch (e) {
    const msg = String(e.message || e);
    if (
      e.sqlstate === 'P0001' ||
      msg.includes('workspace_lookup_failed') ||
      msg.includes('P0001')
    ) {
      throw new Error(
        slug ? `workspace_slug_mismatch slug=${slug}` : `workspace_ambiguous_or_missing`,
      );
    }
    throw e;
  }
  if (!ws?.database_schema?.startsWith('workspace_')) {
    throw new Error('invalid_database_schema');
  }
  const schema = ws.database_schema;

  // Single snapshot for cohort + metadata + triggers (workspace UUID/schema re-asserted).
  const cohort = `
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL timezone TO 'UTC';

${wrapOuterDo(
  'ws',
  `
DECLARE
  n int;
  sid uuid;
  sch text;
BEGIN
  SELECT count(*) INTO n FROM core.workspace WHERE ${slugPred};
  IF n <> 1 THEN
    RAISE EXCEPTION 'workspace_lookup_failed' USING ERRCODE = 'P0001';
  END IF;
  SELECT id, "databaseSchema" INTO sid, sch FROM core.workspace WHERE ${slugPred} LIMIT 1;
  IF sid::text <> ${lit(ws.id)} OR sch <> ${lit(schema)} THEN
    RAISE EXCEPTION 'workspace_identity_drift' USING ERRCODE = 'P0001';
  END IF;
END
`,
)}

WITH
alive_tt AS (
  SELECT id, "taskId", "targetCompanyId", "targetPersonId", "targetOpportunityId"
  FROM ${qi(schema)}."taskTarget" WHERE "deletedAt" IS NULL
),
need_person AS (
  SELECT DISTINCT x AS id FROM (
    SELECT "pointOfContactId" AS x FROM ${qi(schema)}.opportunity
      WHERE "deletedAt" IS NULL AND "pointOfContactId" IS NOT NULL
    UNION ALL
    SELECT "targetPersonId" FROM alive_tt WHERE "targetPersonId" IS NOT NULL
  ) s WHERE x IS NOT NULL
),
need_company AS (
  SELECT DISTINCT x AS id FROM (
    SELECT "companyId" AS x FROM ${qi(schema)}.opportunity
      WHERE "deletedAt" IS NULL AND "companyId" IS NOT NULL
    UNION ALL
    SELECT "targetCompanyId" FROM alive_tt WHERE "targetCompanyId" IS NOT NULL
    UNION ALL
    SELECT p."companyId" FROM ${qi(schema)}.person p
      JOIN need_person np ON np.id = p.id
     WHERE p."deletedAt" IS NULL AND p."companyId" IS NOT NULL
  ) s WHERE x IS NOT NULL
),
company_ids AS (
  SELECT c.id FROM ${qi(schema)}.company c
  JOIN need_company n ON n.id = c.id WHERE c."deletedAt" IS NULL
),
person_ids AS (
  SELECT p.id FROM ${qi(schema)}.person p
  JOIN need_person n ON n.id = p.id WHERE p."deletedAt" IS NULL
),
opportunity_ids AS (
  SELECT id FROM ${qi(schema)}.opportunity WHERE "deletedAt" IS NULL
),
task_ids AS (
  SELECT id FROM ${qi(schema)}.task WHERE "deletedAt" IS NULL
),
task_target_ids AS (
  SELECT id FROM ${qi(schema)}."taskTarget" WHERE "deletedAt" IS NULL
),
colmeta AS (
  SELECT table_name, json_agg(json_build_object(
    'name', name, 'type', type, 'generated', generated, 'not_null', not_null
  ) ORDER BY ord) AS cols
  FROM (
    SELECT c.relname AS table_name, a.attname AS name,
           pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
           a.attgenerated AS generated, a.attnotnull AS not_null, a.attnum AS ord
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${lit(schema)}
      AND c.relname IN ('company','person','opportunity','task','taskTarget')
      AND a.attnum > 0 AND NOT a.attisdropped
  ) x GROUP BY table_name
),
trigs AS (
  SELECT coalesce(json_agg(json_build_object(
           'table', c.relname, 'name', t.tgname, 'enabled', t.tgenabled::text
         ) ORDER BY c.relname, t.tgname), '[]'::json) AS triggers
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = ${lit(schema)}
    AND c.relname IN ('company','person','opportunity','task','taskTarget')
    AND NOT t.tgisinternal
),
-- Schema-neutral PK/FK contract (table/cols/ref_table/ref_cols/actions; no schema/OID/name).
constraints AS (
  SELECT coalesce(json_agg(x ORDER BY x->>'table', x->>'contype', x->>'cols'), '[]'::json) AS constraints
  FROM (
    SELECT json_build_object(
      'table', c.relname,
      'contype', con.contype,
      'cols', (
        SELECT json_agg(a.attname ORDER BY k.ord)
        FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
      ),
      'ref_table', CASE WHEN con.contype = 'f' THEN ref.relname ELSE NULL END,
      'ref_cols', CASE WHEN con.contype = 'f' THEN (
        SELECT json_agg(a.attname ORDER BY k.ord)
        FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
      ) ELSE NULL END,
      'on_update', CASE WHEN con.contype = 'f' THEN con.confupdtype::text ELSE NULL END,
      'on_delete', CASE WHEN con.contype = 'f' THEN con.confdeltype::text ELSE NULL END
    ) AS x
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_class ref ON ref.oid = con.confrelid
    WHERE n.nspname = ${lit(schema)}
      AND c.relname IN ('company','person','opportunity','task','taskTarget')
      AND con.contype IN ('p', 'f')
  ) s
),
pack AS (
  SELECT json_build_object(
    'company', (SELECT coalesce(json_agg(to_jsonb(c)::text ORDER BY c.id), '[]'::json)
                FROM ${qi(schema)}.company c JOIN company_ids i ON i.id = c.id),
    'person', (SELECT coalesce(json_agg(to_jsonb(p)::text ORDER BY p.id), '[]'::json)
               FROM ${qi(schema)}.person p JOIN person_ids i ON i.id = p.id),
    'opportunity', (SELECT coalesce(json_agg(to_jsonb(o)::text ORDER BY o.id), '[]'::json)
                    FROM ${qi(schema)}.opportunity o JOIN opportunity_ids i ON i.id = o.id),
    'task', (SELECT coalesce(json_agg(to_jsonb(t)::text ORDER BY t.id), '[]'::json)
             FROM ${qi(schema)}.task t JOIN task_ids i ON i.id = t.id),
    'taskTarget', (SELECT coalesce(json_agg(to_jsonb(tt)::text ORDER BY tt.id), '[]'::json)
                   FROM ${qi(schema)}."taskTarget" tt JOIN task_target_ids i ON i.id = tt.id)
  ) AS objects
)
SELECT json_build_object(
  'workspace', row_to_json((SELECT w FROM (
      SELECT id::text AS id, COALESCE(subdomain,'') AS subdomain,
             COALESCE("databaseSchema",'') AS database_schema,
             "activationStatus"::text AS activation_status
      FROM core.workspace WHERE id = ${lit(ws.id)}::uuid
    ) w)),
  'column_metadata', (SELECT coalesce(json_object_agg(table_name, cols), '{}'::json) FROM colmeta),
  'constraints', (SELECT constraints FROM constraints),
  'triggers', (SELECT triggers FROM trigs),
  'objects', (SELECT objects FROM pack)
);
COMMIT;
`;

  let parsed;
  try {
    const raw = psql.runScript(cohort, { phase: 'export_snapshot', tuplesOnly: true });
    const payload = extractJsonText(raw);
    if (!payload) throw new Error('export_snapshot_empty');
    parsed = JSON.parse(payload);
  } catch (e) {
    if (String(e.message).includes('workspace_lookup') || e.sqlstate === 'P0001') {
      throw new Error(
        slug ? `workspace_slug_mismatch slug=${slug}` : `workspace_ambiguous_or_missing`,
      );
    }
    throw e;
  }
  // Prefer workspace from snapshot
  if (parsed.workspace) ws = parsed.workspace;

  const triggerInv = {
    schema,
    triggers: parsed.triggers || [],
    unknown: (parsed.triggers || [])
      .filter((t) => !ALLOWED_TRIGGERS.includes(`${t.table}:${t.name}`))
      .map((t) => `${t.table}:${t.name}`),
    ok: true,
  };
  triggerInv.ok = triggerInv.unknown.length === 0;
  assertTriggersSafe(triggerInv);

  const objects = {};
  const typeHashes = {};
  for (const table of ALLOWLIST) {
    const cols = parsed.column_metadata?.[table] || [];
    const th = typeHashForColumns(cols);
    typeHashes[table] = th;
    const writable = writableColumns(cols);
    const texts = parsed.objects?.[table] || [];
    objects[table] = texts.map((rowJsonText) => {
      // rowJsonText is a JSON string value (to_jsonb::text) inside json_agg — already unescaped string
      const row_json = typeof rowJsonText === 'string' ? rowJsonText : JSON.stringify(rowJsonText);
      const pk = JSON.parse(row_json).id;
      return {
        schema,
        table,
        pk: { id: pk },
        type_hash: th,
        row_sha256: sha256(row_json),
        row_json,
        columns: cols.map((c) => c.name),
        writable_columns: writable,
      };
    });
  }

  // Normalize column metadata for all allowlisted tables (including empty).
  const column_metadata = {};
  for (const table of ALLOWLIST) {
    column_metadata[table] = parsed.column_metadata?.[table] || [];
    if (!typeHashes[table]) typeHashes[table] = typeHashForColumns(column_metadata[table]);
  }

  return {
    captured_at: new Date().toISOString(),
    workspace: ws,
    triggers: triggerInv,
    type_hashes: typeHashes,
    column_metadata,
    constraints: parsed.constraints || [],
    objects,
  };
}

export { exportSnapshotExact as exportCohort };

function workspaceBootSql(slugPred) {
  return `
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL timezone TO 'UTC';
${wrapOuterDo(
  'ws',
  `
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM core.workspace WHERE ${slugPred};
  IF n <> 1 THEN
    RAISE EXCEPTION 'workspace_lookup_failed' USING ERRCODE = 'P0001';
  END IF;
END
`,
)}
SELECT row_to_json(w) FROM (
  SELECT id::text AS id,
         COALESCE(subdomain,'') AS subdomain,
         COALESCE("databaseSchema",'') AS database_schema,
         "activationStatus"::text AS activation_status
  FROM core.workspace WHERE ${slugPred} LIMIT 1
) w;
COMMIT;
`;
}

function slugPredicate(slug) {
  return slug != null && String(slug).length > 0
    ? `subdomain = ${lit(slug)}`
    : `"activationStatus" = 'ACTIVE'`;
}

function mapWorkspaceLookupError(e, slug) {
  const msg = String(e.message || e);
  if (e.sqlstate === 'P0001' || msg.includes('workspace_lookup_failed') || msg.includes('P0001')) {
    throw new Error(
      slug ? `workspace_slug_mismatch slug=${slug}` : `workspace_ambiguous_or_missing`,
    );
  }
  throw e;
}

/**
 * Full-business snapshot SQL. One REPEATABLE READ READ ONLY script.
 * Active lanes are alive business rows. Archive lanes are soft-deleted
 * business rows plus timelineActivity and workflowRun (never applied).
 * row_json is (to_jsonb - searchVector)::text so bigint digits stay textual.
 */
export function fullSnapshotSql(schema, ws, slug) {
  const slugPred = slugPredicate(slug);
  const business = [...FULL_BUSINESS];
  const archived = [...ARCHIVE_TABLES];
  const metaTables = [...business, ...archived];
  const rowSelects = [];
  for (const table of business) {
    rowSelects.push(`
SELECT json_build_object(
  'rec','row','lane','active','table',${lit(table)},
  'row_json', (to_jsonb(t) - 'searchVector')::text
)::text
FROM ${qi(schema)}.${qi(table)} t
WHERE t."deletedAt" IS NULL
ORDER BY t.id`);
    rowSelects.push(`
SELECT json_build_object(
  'rec','row','lane','archive','table',${lit(table)},
  'reason',${lit(ARCHIVE_REASONS.soft_deleted)},
  'row_json', (to_jsonb(t) - 'searchVector')::text
)::text
FROM ${qi(schema)}.${qi(table)} t
WHERE t."deletedAt" IS NOT NULL
ORDER BY t.id`);
  }
  for (const table of archived) {
    rowSelects.push(`
SELECT json_build_object(
  'rec','row','lane','archive','table',${lit(table)},
  'reason',${lit(ARCHIVE_REASONS[table])},
  'row_json', (to_jsonb(t) - 'searchVector')::text
)::text
FROM ${qi(schema)}.${qi(table)} t
ORDER BY t.id`);
  }
  return `
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL timezone TO 'UTC';
${wrapOuterDo(
  'ws',
  `
DECLARE
  n int;
  sid uuid;
  sch text;
BEGIN
  SELECT count(*) INTO n FROM core.workspace WHERE ${slugPred};
  IF n <> 1 THEN
    RAISE EXCEPTION 'workspace_lookup_failed' USING ERRCODE = 'P0001';
  END IF;
  SELECT id, "databaseSchema" INTO sid, sch FROM core.workspace WHERE ${slugPred} LIMIT 1;
  IF sid::text <> ${lit(ws.id)} OR sch <> ${lit(schema)} THEN
    RAISE EXCEPTION 'workspace_identity_drift' USING ERRCODE = 'P0001';
  END IF;
END
`,
)}
SELECT json_build_object(
  'rec','workspace',
  'workspace', row_to_json(w)
)::text
FROM (
  SELECT id::text AS id, COALESCE(subdomain,'') AS subdomain,
         COALESCE("databaseSchema",'') AS database_schema,
         "activationStatus"::text AS activation_status
  FROM core.workspace WHERE id = ${lit(ws.id)}::uuid
) w;
SELECT json_build_object('rec','columns','table', table_name, 'cols', cols)::text
FROM (
  SELECT c.relname AS table_name,
         json_agg(json_build_object(
           'name', a.attname,
           'type', pg_catalog.format_type(a.atttypid, a.atttypmod),
           'generated', a.attgenerated,
           'not_null', a.attnotnull
         ) ORDER BY a.attnum) AS cols
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = ${lit(schema)}
    AND c.relname IN (${metaTables.map(lit).join(',')})
    AND a.attnum > 0 AND NOT a.attisdropped
  GROUP BY c.relname
) colmeta;
SELECT json_build_object(
  'rec','constraints',
  'constraints', coalesce((
    SELECT json_agg(x ORDER BY x->>'table', x->>'contype', x->>'cols')
    FROM (
  SELECT json_build_object(
    'table', c.relname,
    'contype', con.contype,
    'cols', (
      SELECT json_agg(a.attname ORDER BY k.ord)
      FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
    ),
    'ref_table', CASE WHEN con.contype = 'f' THEN ref.relname ELSE NULL END,
    'ref_cols', CASE WHEN con.contype = 'f' THEN (
      SELECT json_agg(a.attname ORDER BY k.ord)
      FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
    ) ELSE NULL END,
    'on_update', CASE WHEN con.contype = 'f' THEN con.confupdtype::text ELSE NULL END,
    'on_delete', CASE WHEN con.contype = 'f' THEN con.confdeltype::text ELSE NULL END
  ) AS x
  FROM pg_constraint con
  JOIN pg_class c ON c.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_class ref ON ref.oid = con.confrelid
  WHERE n.nspname = ${lit(schema)}
    AND c.relname IN (${business.map(lit).join(',')})
    AND con.contype IN ('p', 'f')
) s), '[]'::json)
)::text;
SELECT json_build_object(
  'rec','triggers',
  'triggers', coalesce((
    SELECT json_agg(json_build_object(
      'table', c.relname, 'name', t.tgname, 'enabled', t.tgenabled::text
    ) ORDER BY c.relname, t.tgname)
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${lit(schema)}
      AND c.relname IN (${business.map(lit).join(',')})
      AND NOT t.tgisinternal
  ), '[]'::json)
)::text;
${rowSelects.join(';\n')};
SELECT json_build_object('rec','end')::text;
COMMIT;
`;
}

function rowRecordFromJson(schema, table, rowJson, cols) {
  const writable = writableColumns(cols);
  const pk = JSON.parse(rowJson).id;
  if (typeof pk !== 'string' || !pk) throw new Error(`missing_id table=${table}`);
  return {
    schema,
    table,
    pk: { id: pk },
    type_hash: typeHashForColumns(cols),
    row_sha256: sha256(rowJson),
    row_json: rowJson,
    columns: cols.map((c) => c.name),
    writable_columns: writable,
  };
}

export function createBundleWriter(outDir) {
  const root = resolve(outDir);
  const archiveDir = join(root, 'archive');
  mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const active = Object.fromEntries(FULL_BUSINESS.map((t) => [t, []]));
  const archive = Object.fromEntries([...FULL_BUSINESS, ...ARCHIVE_TABLES].map((t) => [t, []]));
  const column_metadata = {};
  const archive_column_metadata = {};
  let constraints = [];
  let triggers = [];
  let workspace = null;
  let sawEnd = false;
  const opened = new Set();

  function appendLine(path, line) {
    if (!opened.has(path)) {
      writeFileSync(path, '', { mode: 0o600 });
      opened.add(path);
    }
    appendFileSync(path, line);
  }

  function push(rec) {
    if (sawEnd) throw new Error('export_stream_trailing');
    if (!rec || typeof rec !== 'object') throw new Error('export_stream_record');
    if (rec.rec === 'workspace') {
      workspace = rec.workspace;
      return;
    }
    if (rec.rec === 'columns') {
      if (FULL_BUSINESS.includes(rec.table)) column_metadata[rec.table] = rec.cols || [];
      else if (ARCHIVE_TABLES.includes(rec.table))
        archive_column_metadata[rec.table] = rec.cols || [];
      else throw new Error('export_stream_unknown_table');
      return;
    }
    if (rec.rec === 'constraints') {
      constraints = rec.constraints || [];
      return;
    }
    if (rec.rec === 'triggers') {
      triggers = rec.triggers || [];
      const unknown = triggers
        .filter((t) => !ALLOWED_TRIGGERS.includes(`${t.table}:${t.name}`))
        .map((t) => `${t.table}:${t.name}`);
      if (unknown.length) throw new Error(`trigger_fail_closed unknown=${unknown.join(',')}`);
      return;
    }
    if (rec.rec === 'end') {
      sawEnd = true;
      return;
    }
    if (rec.rec !== 'row') throw new Error('export_stream_record');
    const table = rec.table;
    const lane = rec.lane;
    if (lane === 'active') {
      if (!FULL_BUSINESS.includes(table)) throw new Error('export_stream_unknown_table');
      const cols = column_metadata[table] || [];
      const row = rowRecordFromJson(workspace.database_schema, table, rec.row_json, cols);
      active[table].push(row);
      appendLine(
        join(root, `${table}.jsonl`),
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        JSON.stringify(row) + '\n',
      );
      return;
    }
    if (lane === 'archive') {
      if (![...FULL_BUSINESS, ...ARCHIVE_TABLES].includes(table)) {
        throw new Error('export_stream_unknown_table');
      }
      const cols = column_metadata[table] || archive_column_metadata[table] || [];
      const row = rowRecordFromJson(workspace.database_schema, table, rec.row_json, cols);
      row.lane = 'archive';
      row.apply = false;
      row.reason = rec.reason || 'archive_only';
      archive[table].push(row);
      appendLine(
        join(archiveDir, `${table}.jsonl`),
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        JSON.stringify(row) + '\n',
      );
      return;
    }
    throw new Error('export_stream_lane');
  }

  function finish(capturedAt) {
    if (!sawEnd) throw new Error('export_stream_truncated');
    if (!workspace?.database_schema?.startsWith('workspace_')) {
      throw new Error('invalid_database_schema');
    }
    const typeHashes = {};
    for (const table of FULL_BUSINESS) {
      const cols = column_metadata[table] || [];
      column_metadata[table] = cols;
      typeHashes[table] = typeHashForColumns(cols);
      if (!existsSync(join(root, `${table}.jsonl`))) {
        writeFileSync(join(root, `${table}.jsonl`), '', { mode: 0o600 });
      }
    }
    for (const table of [...FULL_BUSINESS, ...ARCHIVE_TABLES]) {
      if (!existsSync(join(archiveDir, `${table}.jsonl`))) {
        writeFileSync(join(archiveDir, `${table}.jsonl`), '', { mode: 0o600 });
      }
    }
    const triggerInv = {
      ok: true,
      triggers,
      unknown: [],
      count: triggers.length,
    };
    const manifest = {
      tool: TOOL,
      tool_version: TOOL_VERSION,
      kind: 'source-export',
      scope: 'full',
      captured_at: capturedAt,
      workspace,
      allowlist: [...FULL_BUSINESS],
      type_hashes: typeHashes,
      column_metadata,
      constraints,
      trigger_inventory: {
        ok: true,
        count: triggerInv.count,
        unknown: [],
      },
      archive: {
        path: 'archive',
        apply: false,
        resurrect: false,
        tables: [...ARCHIVE_TABLES],
        reasons: ARCHIVE_REASONS,
      },
      counts: {},
      archive_counts: {},
      ids: {},
    };
    for (const table of FULL_BUSINESS) {
      manifest.counts[table] = active[table].length;
      manifest.ids[table] = active[table].map((r) => r.pk.id);
      manifest.archive_counts[table] = archive[table].length;
    }
    for (const table of ARCHIVE_TABLES) {
      manifest.archive_counts[table] = archive[table].length;
    }
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    const archiveManifest = {
      tool: TOOL,
      tool_version: TOOL_VERSION,
      kind: 'archive-export',
      scope: 'full',
      apply: false,
      resurrect: false,
      captured_at: capturedAt,
      workspace,
      reasons: ARCHIVE_REASONS,
      column_metadata: { ...column_metadata, ...archive_column_metadata },
      counts: manifest.archive_counts,
      ids: Object.fromEntries(
        [...FULL_BUSINESS, ...ARCHIVE_TABLES].map((t) => [t, archive[t].map((r) => r.pk.id)]),
      ),
    };
    writeFileSync(join(archiveDir, 'manifest.json'), JSON.stringify(archiveManifest, null, 2), {
      mode: 0o600,
    });
    chmodSync(root, 0o700);
    chmodSync(archiveDir, 0o700);
    return manifest;
  }

  function destroy() {
    rmSync(root, { recursive: true, force: true });
  }

  return {
    push,
    finish,
    destroy,
    get sawEnd() {
      return sawEnd;
    },
  };
}

export async function streamFullExport(psql, { slug = null, onRecord }) {
  if (!psql.readOnly) throw new Error('export_requires_readonly_psql');
  const slugPred = slugPredicate(slug);
  let ws;
  try {
    ws = psql.qoneJson(workspaceBootSql(slugPred), { phase: 'export_workspace' });
  } catch (e) {
    mapWorkspaceLookupError(e, slug);
  }
  if (!ws?.database_schema?.startsWith('workspace_')) throw new Error('invalid_database_schema');
  let triggersOk = false;
  let sawEnd = false;
  try {
    await psql.streamScript(
      fullSnapshotSql(ws.database_schema, ws, slug),
      (line) => {
        const rec = JSON.parse(line);
        if (rec.rec === 'triggers') {
          const unknown = (rec.triggers || [])
            .filter((t) => !ALLOWED_TRIGGERS.includes(`${t.table}:${t.name}`))
            .map((t) => `${t.table}:${t.name}`);
          if (unknown.length) {
            throw new Error(`trigger_fail_closed unknown=${unknown.join(',')}`);
          }
          triggersOk = true;
        }
        if (rec.rec === 'end') sawEnd = true;
        onRecord(rec);
      },
      { phase: 'export_snapshot' },
    );
  } catch (e) {
    mapWorkspaceLookupError(e, slug);
  }
  if (!triggersOk) throw new Error('trigger_fail_closed');
  if (!sawEnd) throw new Error('export_stream_truncated');
}

export function writeExportBundle(outDir, bundle) {
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const manifest = {
    tool: TOOL,
    tool_version: TOOL_VERSION,
    kind: 'source-export',
    captured_at: bundle.captured_at,
    workspace: bundle.workspace,
    allowlist: ALLOWLIST,
    type_hashes: bundle.type_hashes || {},
    column_metadata: bundle.column_metadata || {},
    constraints: bundle.constraints || [],
    trigger_inventory: {
      ok: bundle.triggers?.ok,
      count: bundle.triggers?.triggers?.length || 0,
      unknown: bundle.triggers?.unknown || [],
    },
    counts: {},
    ids: {},
  };
  for (const table of ALLOWLIST) {
    const rows = bundle.objects[table] || [];
    manifest.counts[table] = rows.length;
    manifest.ids[table] = rows.map((r) => r.pk.id);
    if (!manifest.type_hashes[table]) {
      manifest.type_hashes[table] =
        rows[0]?.type_hash || typeHashForColumns(manifest.column_metadata[table] || []);
    }
    const path = join(outDir, `${table}.jsonl`);
    writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), {
      mode: 0o600,
    });
  }
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), {
    mode: 0o600,
  });
  chmodSync(outDir, 0o700);
  return manifest;
}

export function loadExportBundle(dir) {
  const root = resolve(dir);
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  if (manifest.tool !== TOOL) throw new Error('not a twenty-workspace-rows export');
  if (manifest.kind && manifest.kind !== 'source-export') {
    throw new Error('refusing_non_active_export');
  }
  const tables = canonicalTables(
    manifest.scope === 'full'
      ? manifest.allowlist || FULL_BUSINESS
      : manifest.allowlist || ALLOWLIST,
  );
  if (manifest.scope === 'full' && tables !== FULL_BUSINESS) {
    throw new Error('allowlist_rejected');
  }
  const objects = {};
  for (const table of tables) {
    const path = join(root, `${table}.jsonl`);
    if (!existsSync(path)) {
      objects[table] = [];
      continue;
    }
    const text = readFileSync(path, 'utf8').trim();
    objects[table] = text
      ? text
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  }
  return { manifest, objects, root, tables };
}

export function presenceOf(psql, schema, table, id, { strip = false } = {}) {
  const payload = strip ? `(to_jsonb(t) - 'searchVector')::text` : `to_jsonb(t)::text`;
  const rows = psql.qjson(
    `SELECT id::text AS id,
            CASE WHEN "deletedAt" IS NULL THEN 'alive' ELSE 'deleted' END AS state,
            ${payload} AS row_json
     FROM ${qi(schema)}.${qi(table)} t
     WHERE t.id = ${lit(id)}::uuid`,
    { phase: 'presence', table },
  );
  if (!rows.length) return { id, state: 'absent', row_sha256: null, row_json: null };
  const raw = rows[0].row_json;
  return {
    id,
    state: rows[0].state,
    row_sha256: sha256(raw),
    row_json: raw,
  };
}

/** Batch presence in one readonly script for planning. */
export function presenceBatch(psql, schema, objects, { tables = ALLOWLIST, strip = false } = {}) {
  const parts = [];
  const payload = strip ? `(to_jsonb(t) - 'searchVector')::text` : `to_jsonb(t)::text`;
  for (const table of tables) {
    const ids = (objects[table] || []).map((r) => r.pk.id);
    if (!ids.length) continue;
    const idList = ids.map((id) => lit(id)).join(',');
    parts.push(`
      SELECT ${lit(table)} AS table_name, id::text AS id,
             CASE WHEN "deletedAt" IS NULL THEN 'alive' ELSE 'deleted' END AS state,
             ${payload} AS row_json
      FROM ${qi(schema)}.${qi(table)} t
      WHERE t.id IN (${idList})`);
  }
  const out = {};
  for (const table of tables) out[table] = {};
  if (!parts.length) return out;
  const script = `
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL timezone TO 'UTC';
SELECT coalesce(json_agg(x), '[]'::json) FROM (
  ${parts.join('\nUNION ALL\n')}
) x;
COMMIT;
`;
  const raw = psql.runScript(script, { phase: 'presence_batch', tuplesOnly: true });
  const rows = JSON.parse(extractJsonText(raw) || '[]');
  for (const table of tables) {
    for (const r of objects[table] || []) {
      out[table][r.pk.id] = { id: r.pk.id, state: 'absent', row_sha256: null, row_json: null };
    }
  }
  for (const r of rows) {
    out[r.table_name][r.id] = {
      id: r.id,
      state: r.state,
      row_sha256: sha256(r.row_json),
      row_json: r.row_json,
    };
  }
  return out;
}

const RESOLUTION_HASH_RE = /^[0-9a-f]{64}$/;

export function loadResolutionManifest(path) {
  const man = JSON.parse(readFileSync(path, 'utf8'));
  if (man.tool !== TOOL) throw new Error('resolution_tool_mismatch');
  if (man.tool_version !== TOOL_VERSION) throw new Error('resolution_version_mismatch');
  if (man.scope !== 'full') throw new Error('resolution_requires_full_scope');
  if (!Array.isArray(man.resolutions)) throw new Error('resolution_manifest_invalid');
  const seen = new Set();
  for (const r of man.resolutions) {
    if (r.action !== 'preserve-target') throw new Error('resolution_action_rejected');
    if (!FULL_BUSINESS.includes(r.table)) throw new Error('resolution_table_rejected');
    if (typeof r.id !== 'string' || !r.id) throw new Error('resolution_id_required');
    if (
      !RESOLUTION_HASH_RE.test(String(r.expected_source_hash || '')) ||
      !RESOLUTION_HASH_RE.test(String(r.expected_target_hash || ''))
    ) {
      throw new Error('resolution_hash_invalid');
    }
    if (typeof r.reason !== 'string' || !r.reason.trim())
      throw new Error('resolution_reason_required');
    const key = `${r.table}:${r.id}`;
    if (seen.has(key)) throw new Error('resolution_duplicate');
    seen.add(key);
  }
  return man;
}

function resolutionRecords(man) {
  return (man?.resolutions || []).map((r) => ({
    table: r.table,
    id: r.id,
    action: 'preserve-target',
    expected_source_hash: r.expected_source_hash,
    expected_target_hash: r.expected_target_hash,
    reason: r.reason,
  }));
}

function sameResolutionList(a, b) {
  const norm = (rows) =>
    [...rows].sort((x, y) => `${x.table}:${x.id}`.localeCompare(`${y.table}:${y.id}`));
  return JSON.stringify(norm(a || [])) === JSON.stringify(norm(b || []));
}

export function planMerge({
  sourceObjects,
  targetPresence,
  requiredByInsert = null,
  tables = ALLOWLIST,
  deletedMode = 'omit-unless-required',
  resolutions = null,
}) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (resolutions && resolutions.size && canonicalTables(tables) !== FULL_BUSINESS) {
    throw new Error('resolution_requires_full_scope');
  }
  const ops = [];
  const conflicts = [];
  const consumed = new Set();
  const resolutionFor = (table, id) => resolutions?.get(`${table}:${id}`) || null;
  for (const table of tables) {
    for (const row of sourceObjects[table] || []) {
      const id = row.pk.id;
      const presence = targetPresence[table]?.[id] || { state: 'absent' };
      const res = resolutionFor(table, id);
      if (presence.state === 'absent') {
        if (res) {
          consumed.add(`${table}:${id}`);
          const c = {
            op: 'conflict_fail_closed',
            table,
            id,
            reason: 'resolution_not_a_conflict',
            source_row_sha256: row.row_sha256,
          };
          ops.push(c);
          conflicts.push(c);
          continue;
        }
        ops.push({
          op: 'insert',
          table,
          id,
          expected_absent: true,
          source_row_sha256: row.row_sha256,
          type_hash: row.type_hash,
        });
      } else if (presence.state === 'alive') {
        if (presence.row_sha256 === row.row_sha256) {
          if (res) {
            consumed.add(`${table}:${id}`);
            const c = {
              op: 'conflict_fail_closed',
              table,
              id,
              reason: 'resolution_not_a_conflict',
              source_row_sha256: row.row_sha256,
              target_row_sha256: presence.row_sha256,
            };
            ops.push(c);
            conflicts.push(c);
            continue;
          }
          ops.push({
            op: 'noop',
            table,
            id,
            reason: 'exact_afterimage_match',
            source_row_sha256: row.row_sha256,
            target_row_sha256: presence.row_sha256,
          });
        } else if (!res) {
          const c = {
            op: 'conflict_fail_closed',
            table,
            id,
            reason: 'alive_row_differs',
            source_row_sha256: row.row_sha256,
            target_row_sha256: presence.row_sha256,
          };
          ops.push(c);
          conflicts.push(c);
        } else {
          consumed.add(`${table}:${id}`);
          if (res.action !== 'preserve-target') {
            const c = {
              op: 'conflict_fail_closed',
              table,
              id,
              reason: 'resolution_action_rejected',
              source_row_sha256: row.row_sha256,
              target_row_sha256: presence.row_sha256,
            };
            ops.push(c);
            conflicts.push(c);
          } else if (res.expected_source_hash !== row.row_sha256) {
            const c = {
              op: 'conflict_fail_closed',
              table,
              id,
              reason: 'resolution_stale_source_hash',
              source_row_sha256: row.row_sha256,
              target_row_sha256: presence.row_sha256,
            };
            ops.push(c);
            conflicts.push(c);
          } else if (res.expected_target_hash !== presence.row_sha256) {
            const c = {
              op: 'conflict_fail_closed',
              table,
              id,
              reason: 'resolution_stale_target_hash',
              source_row_sha256: row.row_sha256,
              target_row_sha256: presence.row_sha256,
            };
            ops.push(c);
            conflicts.push(c);
          } else {
            ops.push({
              op: 'preserve_target',
              table,
              id,
              action: 'preserve-target',
              reason: res.reason,
              source_row_sha256: row.row_sha256,
              target_row_sha256: presence.row_sha256,
              target_row_json: presence.row_json,
            });
          }
        }
      } else if (presence.state === 'deleted') {
        if (res) {
          consumed.add(`${table}:${id}`);
          const c = {
            op: 'conflict_fail_closed',
            table,
            id,
            reason: 'resolution_refused_soft_deleted_target',
            source_row_sha256: row.row_sha256,
          };
          ops.push(c);
          conflicts.push(c);
          continue;
        }
        const required =
          deletedMode === 'fail'
            ? true
            : requiredByInsert == null
              ? true
              : requiredByInsert.has(`${table}:${id}`);
        if (!required) {
          ops.push({
            op: 'omit',
            table,
            id,
            reason: 'soft_deleted_not_required_by_insert_closure',
          });
        } else {
          const c = {
            op: 'conflict_fail_closed',
            table,
            id,
            reason: 'pk_exists_soft_deleted_no_update_undelete',
            source_row_sha256: row.row_sha256,
          };
          ops.push(c);
          conflicts.push(c);
        }
      } else {
        const c = {
          op: 'conflict_fail_closed',
          table,
          id,
          reason: `unknown_presence_${presence.state}`,
        };
        ops.push(c);
        conflicts.push(c);
      }
    }
  }
  if (resolutions) {
    for (const [key, res] of resolutions) {
      if (consumed.has(key)) continue;
      const c = {
        op: 'conflict_fail_closed',
        table: res.table,
        id: res.id,
        reason: 'resolution_unused',
      };
      ops.push(c);
      conflicts.push(c);
    }
  }
  const counts = {
    insert: ops.filter((o) => o.op === 'insert').length,
    noop: ops.filter((o) => o.op === 'noop').length,
    omit: ops.filter((o) => o.op === 'omit').length,
    conflict_fail_closed: conflicts.length,
  };
  if (canonicalTables(tables) === FULL_BUSINESS) {
    counts.preserve_target = ops.filter((o) => o.op === 'preserve_target').length;
  }
  return {
    tool: TOOL,
    tool_version: TOOL_VERSION,
    kind: 'plan',
    allowlist: tables,
    insert_order: tables,
    deleted_mode: deletedMode,
    counts,
    ok: conflicts.length === 0,
    ops,
    conflicts,
  };
}

export function archivePreservedSources(sourceDir, plan) {
  const root = resolve(sourceDir);
  const archiveDir = join(root, 'archive');
  const jsonlPath = join(archiveDir, 'preserve-target-source.jsonl');
  const provPath = join(archiveDir, 'preserve-target-provenance.json');
  const ops = (plan.ops || []).filter((o) => o.op === 'preserve_target');
  if (!ops.length) {
    if (existsSync(jsonlPath)) rmSync(jsonlPath);
    if (existsSync(provPath)) rmSync(provPath);
    return { archived: 0 };
  }
  mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  const { objects } = loadExportBundle(root);
  const lines = [];
  const records = [];
  for (const op of ops) {
    const row = (objects[op.table] || []).find((r) => r.pk?.id === op.id);
    if (!row) throw new Error('preserve_archive_missing_source');
    if (row.row_sha256 !== op.source_row_sha256) throw new Error('preserve_archive_hash_mismatch');
    lines.push(
      JSON.stringify({
        lane: 'archive',
        apply: false,
        resurrect: false,
        reason: 'preserve_target_source_variant',
        table: op.table,
        id: op.id,
        source_row_sha256: op.source_row_sha256,
        target_row_sha256: op.target_row_sha256,
        resolution_reason: op.reason,
        row_json: row.row_json,
      }),
    );
    records.push({
      table: op.table,
      id: op.id,
      action: 'preserve-target',
      source_row_sha256: op.source_row_sha256,
      target_row_sha256: op.target_row_sha256,
      reason: op.reason,
      apply: false,
      resurrect: false,
    });
  }
  writeFileSync(jsonlPath, `${lines.join('\n')}\n`, { mode: 0o600 });
  writeFileSync(
    provPath,
    JSON.stringify(
      {
        tool: TOOL,
        tool_version: TOOL_VERSION,
        kind: 'preserve-target-provenance',
        apply: false,
        resurrect: false,
        records,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  chmodSync(archiveDir, 0o700);
  return { archived: ops.length };
}

export function requiredKeysForInserts(sourceObjects, insertOps, tables = ALLOWLIST) {
  const insertSet = new Set(insertOps.map((o) => `${o.table}:${o.id}`));
  const required = new Set(insertSet);
  const byTable = Object.fromEntries(
    tables.map((t) => [t, new Map((sourceObjects[t] || []).map((r) => [r.pk.id, r]))]),
  );
  for (const op of insertOps) {
    const rowRec = byTable[op.table]?.get(op.id);
    if (!rowRec) continue;
    const data = JSON.parse(rowRec.row_json);
    for (const col of FK_CLOSURE[op.table] || []) {
      const ref = data[col];
      if (!ref) continue;
      if (col === 'assigneeId' || col === 'ownerId' || col === 'accountOwnerId') continue;
      const refTable = refTableForColumn(col);
      if (refTable) required.add(`${refTable}:${ref}`);
    }
  }
  return required;
}

export function buildInsertSql(schema, table, rowRec) {
  const data = JSON.parse(rowRec.row_json);
  const cols = (
    rowRec.writable_columns ||
    writableColumns(
      (rowRec.columns || []).map((name) => ({
        name,
        generated: name === 'searchVector' ? 's' : '',
      })),
    )
  ).filter((c) => Object.hasOwn(data, c));
  const finalCols = cols.filter((c) => !EXCLUDE_COLUMNS.includes(c));
  const strip = EXCLUDE_COLUMNS.map((c) => ` - ${lit(c)}`).join('');
  const quoted = dollarQuote(rowRec.row_json);
  const colList = finalCols.map(qi).join(', ');
  return (
    `INSERT INTO ${qi(schema)}.${qi(table)} (${colList})\n` +
    `SELECT ${finalCols.map((c) => `r.${qi(c)}`).join(', ')}\n` +
    `FROM jsonb_populate_record(NULL::${qi(schema)}.${qi(table)}, ` +
    `(${quoted}::jsonb${strip})) AS r\n` +
    `WHERE NOT EXISTS (` +
    `SELECT 1 FROM ${qi(schema)}.${qi(table)} e WHERE e.id = ${lit(data.id)}::uuid)`
  );
}

function columnMetaNow(psql, schema, table) {
  return psql.qjson(columnMetaSql(schema, table), { phase: 'schema_guard', table });
}

function assertTypeHash(psql, schema, table, expectedHash) {
  const cols = columnMetaNow(psql, schema, table);
  const th = typeHashForColumns(cols);
  if (expectedHash && th !== expectedHash) {
    throw new Error(`schema_typehash_mismatch table=${table}`);
  }
  return { cols, type_hash: th };
}

/** Catalog column metadata SQL returning one jsonb object keyed by table (allowlist). */
function columnMetadataObjectSql(schema, tables = ALLOWLIST) {
  return `
    SELECT coalesce(jsonb_object_agg(table_name, cols), '{}'::jsonb)
    FROM (
      SELECT table_name, jsonb_agg(jsonb_build_object(
        'name', name, 'type', type, 'generated', generated, 'not_null', not_null
      ) ORDER BY ord) AS cols
      FROM (
        SELECT c.relname AS table_name, a.attname AS name,
               pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
               a.attgenerated AS generated, a.attnotnull AS not_null, a.attnum AS ord
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${lit(schema)}
          AND c.relname IN (${tables.map(lit).join(',')})
          AND a.attnum > 0 AND NOT a.attisdropped
      ) x GROUP BY table_name
    ) y`;
}

/** Schema-neutral PK/FK contract SQL (jsonb array). */
function constraintsArraySql(schema, tables = ALLOWLIST) {
  return `
    SELECT coalesce(jsonb_agg(x ORDER BY x->>'table', x->>'contype', x->>'cols'), '[]'::jsonb)
    FROM (
      SELECT jsonb_build_object(
        'table', c.relname,
        'contype', con.contype,
        'cols', (
          SELECT jsonb_agg(a.attname ORDER BY k.ord)
          FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
        ),
        'ref_table', CASE WHEN con.contype = 'f' THEN ref.relname ELSE NULL END,
        'ref_cols', CASE WHEN con.contype = 'f' THEN (
          SELECT jsonb_agg(a.attname ORDER BY k.ord)
          FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
        ) ELSE NULL END,
        'on_update', CASE WHEN con.contype = 'f' THEN con.confupdtype::text ELSE NULL END,
        'on_delete', CASE WHEN con.contype = 'f' THEN con.confdeltype::text ELSE NULL END
      ) AS x
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_class ref ON ref.oid = con.confrelid
    WHERE n.nspname = ${lit(schema)}
      AND c.relname IN (${tables.map(lit).join(',')})
      AND con.contype IN ('p', 'f')
    ) s`;
}

export function normalizeColumnMetadata(meta, tables = ALLOWLIST) {
  const out = {};
  for (const table of tables) {
    const cols = meta?.[table] || [];
    out[table] = cols.map((c) => ({
      name: c.name,
      type: c.type,
      generated: c.generated || '',
      not_null: !!c.not_null,
    }));
  }
  return out;
}

export function normalizeConstraints(constraints) {
  const rows = Array.isArray(constraints) ? constraints : [];
  return [...rows]
    .map((c) => ({
      table: c.table,
      contype: c.contype,
      cols: c.cols || [],
      ref_table: c.ref_table ?? null,
      ref_cols: c.ref_cols ?? null,
      on_update: c.on_update ?? null,
      on_delete: c.on_delete ?? null,
    }))
    .sort((a, b) =>
      JSON.stringify([a.table, a.contype, a.cols, a.ref_table, a.ref_cols]).localeCompare(
        JSON.stringify([b.table, b.contype, b.cols, b.ref_table, b.ref_cols]),
      ),
    );
}

/**
 * Apply plan. Live execute uses ONE transaction: lock → trigger/schema/constraint
 * guards → inserts/noops with ROW_COUNT + afterimage CAS. Dry-run is read-only.
 */
export function applyPlan(
  psql,
  plan,
  sourceObjects,
  schema,
  {
    dryRun = true,
    receiptPath = null,
    columnMetadata = null,
    constraints = null,
    typeHashes = null,
  } = {},
) {
  if (!plan.ok) throw new Error('plan has conflicts; refuse apply');
  const scopeTables = canonicalTables(plan.allowlist);
  const stripGenerated = scopeTables === FULL_BUSINESS;
  const byTable = Object.fromEntries(
    scopeTables.map((t) => [t, new Map((sourceObjects[t] || []).map((r) => [r.pk.id, r]))]),
  );
  const expectedCols = normalizeColumnMetadata(
    columnMetadata ||
      Object.fromEntries(
        scopeTables.map((t) => {
          const row = (sourceObjects[t] || [])[0];
          return [
            t,
            (row?.columns || []).map((name) => ({
              name,
              type: '',
              generated: name === 'searchVector' ? 's' : '',
              not_null: false,
            })),
          ];
        }),
      ),
    scopeTables,
  );
  const expectedConstraints = normalizeConstraints(constraints || []);
  const expectedTypeHashes = typeHashes || {};

  const receipt = {
    tool: TOOL,
    tool_version: TOOL_VERSION,
    kind: dryRun ? 'apply-dry-run' : 'apply',
    started_at: new Date().toISOString(),
    schema,
    results: [],
  };

  // Pre-check triggers (also re-checked under the write transaction)
  const trig = inventoryTriggers(psql, schema, scopeTables);
  assertTriggersSafe(trig);
  receipt.trigger_inventory = {
    ok: trig.ok,
    count: trig.triggers.length,
    unknown: trig.unknown,
  };

  // Preflight typehash for every allowlisted table (including empty) against source.
  const verifiedCols = {};
  for (const table of scopeTables) {
    const expectedHash = expectedTypeHashes[table] || typeHashForColumns(expectedCols[table] || []);
    const { cols } = assertTypeHash(psql, schema, table, expectedHash);
    verifiedCols[table] = normalizeColumnMetadata({ [table]: cols }, [table])[table];
    // Exact metadata must match exported source (not just hash) before we proceed.
    if (JSON.stringify(verifiedCols[table]) !== JSON.stringify(expectedCols[table])) {
      throw new Error(`schema_metadata_drift table=${table}`);
    }
  }
  // Capture the verified expected metadata blob used under lock (source contract).
  const expectedColsJson = JSON.stringify(expectedCols);
  const expectedConstraintsJson = JSON.stringify(expectedConstraints);

  if (dryRun) {
    for (const table of scopeTables) {
      for (const op of plan.ops.filter((o) => o.table === table)) {
        if (op.op === 'noop' || op.op === 'omit') {
          receipt.results.push({ ...op, status: op.op });
          continue;
        }
        if (op.op === 'preserve_target') {
          const presence = presenceOf(psql, schema, table, op.id, { strip: true });
          if (presence.state !== 'alive') {
            throw new Error(`preserve_target_missing_or_deleted table=${table}`);
          }
          if (
            presence.row_sha256 !== op.target_row_sha256 ||
            presence.row_json !== op.target_row_json
          ) {
            throw new Error(`preserve_target_stale table=${table}`);
          }
          const { target_row_json: _hidden, ...pub } = op;
          receipt.results.push({ ...pub, status: 'would_preserve_target' });
          continue;
        }
        if (op.op !== 'insert') throw new Error(`refusing op ${op.op}`);
        const rowRec = byTable[table].get(op.id);
        if (!rowRec) throw new Error(`missing source row ${table}`);
        const presence = presenceOf(psql, schema, table, op.id, { strip: stripGenerated });
        if (presence.state === 'alive' && presence.row_sha256 === op.source_row_sha256) {
          receipt.results.push({ ...op, status: 'noop_cas_match' });
          continue;
        }
        if (presence.state !== 'absent') {
          throw new Error(`dry_run_cas_conflict table=${table}`);
        }
        const sql = buildInsertSql(schema, table, rowRec);
        receipt.results.push({
          ...op,
          status: 'would_insert',
          sql_sha256: sha256(sql),
        });
      }
    }
  } else {
    const stmts = [];
    stmts.push('BEGIN;');
    stmts.push("SET LOCAL timezone TO 'UTC';");
    stmts.push("SET LOCAL lock_timeout TO '15s';");
    stmts.push(
      `LOCK TABLE ${scopeTables.map((t) => `${qi(schema)}.${qi(t)}`).join(', ')} IN SHARE ROW EXCLUSIVE MODE;`,
    );
    stmts.push(`
CREATE TEMP TABLE twr_op_status (
  ord int PRIMARY KEY,
  table_name text NOT NULL,
  id text NOT NULL,
  status text NOT NULL
) ON COMMIT DROP;`);

    // Trigger + schema metadata + PK/FK contract guards UNDER locks (before writes).
    const colsQuote = dollarQuote(expectedColsJson);
    const consQuote = dollarQuote(expectedConstraintsJson);
    const guardBody = `
DECLARE
  expected_cols jsonb := ${colsQuote}::jsonb;
  expected_cons jsonb := ${consQuote}::jsonb;
  got_cols jsonb;
  got_cons jsonb;
  r record;
  allowed text[] := ${ALLOWED_TRIGGERS.length ? `ARRAY[${ALLOWED_TRIGGERS.map(lit).join(',')}]::text[]` : `ARRAY[]::text[]`};
BEGIN
  FOR r IN
    SELECT c.relname AS table_name, t.tgname AS trigger_name
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${lit(schema)}
      AND c.relname IN (${scopeTables.map(lit).join(',')})
      AND NOT t.tgisinternal
  LOOP
    IF NOT (r.table_name || ':' || r.trigger_name = ANY (allowed)) THEN
      RAISE EXCEPTION 'trigger_fail_closed' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;

  got_cols := (${columnMetadataObjectSql(schema, scopeTables)});
  IF got_cols IS DISTINCT FROM expected_cols THEN
    RAISE EXCEPTION 'schema_metadata_drift' USING ERRCODE = 'P0001';
  END IF;

  got_cons := (${constraintsArraySql(schema, scopeTables)});
  IF got_cons IS DISTINCT FROM expected_cons THEN
    RAISE EXCEPTION 'constraint_drift' USING ERRCODE = 'P0001';
  END IF;
END
`;
    stmts.push(`\n${wrapOuterDo('schema_guard', guardBody)}`);

    let ord = 0;
    for (const table of scopeTables) {
      for (const op of plan.ops.filter((o) => o.table === table)) {
        if (op.op === 'omit') {
          ord += 1;
          stmts.push(
            `INSERT INTO twr_op_status(ord, table_name, id, status) VALUES (${ord}, ${lit(table)}, ${lit(op.id)}, 'omit');`,
          );
          continue;
        }
        if (op.op === 'preserve_target') {
          if (!op.target_row_json || sha256(op.target_row_json) !== op.target_row_sha256) {
            throw new Error(`resolution_stale_target_hash table=${table}`);
          }
          const quoted = dollarQuote(op.target_row_json);
          const block = `keep_${table.replace(/[^a-z]/gi, '')}_${op.id.replace(/-/g, '')}`;
          ord += 1;
          const thisOrd = ord;
          // Body is concatenated, then sealed. A row containing ${} or the
          // template keep_ tag stays byte-exact; only the outer delimiters move.
          const keepBody =
            '\nDECLARE\n' +
            '  dst text;\n' +
            '  del timestamptz;\n' +
            'BEGIN\n' +
            `  SELECT (to_jsonb(t) - 'searchVector')::text, t."deletedAt" INTO dst, del\n` +
            `  FROM ${qi(schema)}.${qi(table)} t WHERE t.id = ${lit(op.id)}::uuid;\n` +
            '  IF dst IS NULL OR del IS NOT NULL THEN\n' +
            "    RAISE EXCEPTION 'preserve_target_missing_or_deleted' USING ERRCODE = 'TW002';\n" +
            '  END IF;\n' +
            `  IF dst IS DISTINCT FROM ${quoted} THEN\n` +
            "    RAISE EXCEPTION 'preserve_target_stale' USING ERRCODE = 'TW001';\n" +
            '  END IF;\n' +
            '  INSERT INTO twr_op_status(ord, table_name, id, status)\n' +
            `  VALUES (${thisOrd}, ${lit(table)}, ${lit(op.id)}, 'preserved_target');\n` +
            'END\n';
          stmts.push(wrapOuterDo(block, keepBody));
          continue;
        }
        if (op.op === 'noop') {
          const rowRec = byTable[table].get(op.id);
          if (!rowRec) throw new Error(`missing source row ${table}`);
          const strip = EXCLUDE_COLUMNS.map((c) => ` - ${lit(c)}`).join('');
          const quoted = dollarQuote(rowRec.row_json);
          const block = `noop_${table.replace(/[^a-z]/gi, '')}_${op.id.replace(/-/g, '')}`;
          ord += 1;
          const thisOrd = ord;
          const noopBody = `
DECLARE
  src jsonb := ${quoted}::jsonb${strip};
  dst jsonb;
  del timestamptz;
BEGIN
  SELECT (to_jsonb(t)${strip}), t."deletedAt" INTO dst, del
  FROM ${qi(schema)}.${qi(table)} t WHERE t.id = ${lit(op.id)}::uuid;
  IF dst IS NULL OR del IS NOT NULL THEN
    RAISE EXCEPTION 'noop_cas_missing' USING ERRCODE = 'P0001';
  END IF;
  IF dst IS DISTINCT FROM src THEN
    RAISE EXCEPTION 'noop_cas_mismatch' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO twr_op_status(ord, table_name, id, status)
  VALUES (${thisOrd}, ${lit(table)}, ${lit(op.id)}, 'noop');
END
`;
          stmts.push(`\n${wrapOuterDo(block, noopBody)}`);
          continue;
        }
        if (op.op !== 'insert') throw new Error(`refusing op ${op.op}`);
        const rowRec = byTable[table].get(op.id);
        if (!rowRec) throw new Error(`missing source row ${table}`);
        const strip = EXCLUDE_COLUMNS.map((c) => ` - ${lit(c)}`).join('');
        const quoted = dollarQuote(rowRec.row_json);
        const block = `cas_${table.replace(/[^a-z]/gi, '')}_${op.id.replace(/-/g, '')}`;
        ord += 1;
        const thisOrd = ord;
        // INSERT … WHERE NOT EXISTS with RETURNING; count drives inserted vs
        // noop_cas_match. Afterimage must still match (differing late insert fails).
        stmts.push(`
WITH ins AS (
${buildInsertSql(schema, table, rowRec)}
  RETURNING id
)
INSERT INTO twr_op_status(ord, table_name, id, status)
SELECT ${thisOrd}, ${lit(table)}, ${lit(op.id)},
  CASE WHEN count(*) = 1 THEN 'inserted' ELSE 'noop_cas_match' END
FROM ins;`);
        const casBody = `
DECLARE
  src jsonb := ${quoted}::jsonb${strip};
  dst jsonb;
BEGIN
  SELECT (to_jsonb(t)${strip}) INTO dst
  FROM ${qi(schema)}.${qi(table)} t WHERE t.id = ${lit(op.id)}::uuid;
  IF dst IS NULL THEN
    RAISE EXCEPTION 'afterimage_missing' USING ERRCODE = 'P0001';
  END IF;
  IF dst IS DISTINCT FROM src THEN
    RAISE EXCEPTION 'afterimage_mismatch' USING ERRCODE = 'P0001';
  END IF;
END
`;
        stmts.push(`\n${wrapOuterDo(block, casBody)}`);
      }
    }
    stmts.push(
      `SELECT coalesce(json_agg(row_to_json(t) ORDER BY ord), '[]'::json) FROM twr_op_status t;`,
    );
    stmts.push('COMMIT;');
    let opStatuses;
    try {
      const raw = psql.runScript(stmts.join('\n'), {
        phase: 'apply_transaction',
        tuplesOnly: true,
      });
      opStatuses = JSON.parse(extractJsonText(raw) || '[]');
    } catch (e) {
      // biome-ignore lint/complexity/noUselessCatch: catch is existing control flow
      throw e;
    }
    for (const s of opStatuses) {
      const op =
        s.status === 'omit'
          ? 'omit'
          : s.status === 'noop'
            ? 'noop'
            : s.status === 'preserved_target'
              ? 'preserve_target'
              : 'insert';
      receipt.results.push({
        op,
        table: s.table_name,
        id: s.id,
        status: s.status,
      });
    }
  }

  receipt.finished_at = new Date().toISOString();
  receipt.counts = {
    would_insert: receipt.results.filter((r) => r.status === 'would_insert').length,
    would_preserve_target: receipt.results.filter((r) => r.status === 'would_preserve_target')
      .length,
    inserted: receipt.results.filter((r) => r.status === 'inserted').length,
    preserved_target: receipt.results.filter((r) => r.status === 'preserved_target').length,
    noop: receipt.results.filter((r) => r.status === 'noop' || r.status === 'noop_cas_match')
      .length,
    omit: receipt.results.filter((r) => r.status === 'omit').length,
  };
  if (receiptPath) {
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600 });
  }
  console.log(
    JSON.stringify({
      tool: TOOL,
      dry_run: dryRun,
      ok: true,
      counts: receipt.counts,
      triggers_ok: receipt.trigger_inventory?.ok ?? null,
      receipt: receiptPath || null,
    }),
  );
  return receipt;
}

function exportSummary(manifest, extra = {}) {
  return {
    tool: TOOL,
    tool_version: TOOL_VERSION,
    kind: 'source-export',
    out: extra.out || null,
    workspace_id: manifest.workspace.id,
    database_schema: manifest.workspace.database_schema,
    counts: manifest.counts,
    type_hashes: manifest.type_hashes,
    triggers_ok: manifest.trigger_inventory?.ok ?? true,
    trigger_count: manifest.trigger_inventory?.count ?? 0,
    ...extra,
  };
}

async function cmdExport(args) {
  const scope = args.scope || 'cohort';
  if (scope !== 'cohort' && scope !== 'full') die('invalid_scope');
  const envName = args['pg-url-env'] || 'PG_DATABASE_URL';
  const slug = args.slug || null;
  if (args.stdout) {
    if (scope !== 'full') die('stdout_requires_full_scope');
    if (args.out) die('stdout_and_out_exclusive');
    const psql = makePsql(pgUrlFromEnv(envName), { readOnly: true, statementTimeoutMs: 300000 });
    await streamFullExport(psql, {
      slug,
      onRecord(rec) {
        process.stdout.write(`${JSON.stringify(rec)}\n`);
      },
    });
    return;
  }
  const outDir = resolve(args.out || die('--out required'));
  if (scope === 'cohort') {
    const psql = makePsql(pgUrlFromEnv(envName), { readOnly: true });
    const bundle = exportSnapshotExact(psql, { slug });
    const manifest = writeExportBundle(outDir, bundle);
    console.log(JSON.stringify(exportSummary(manifest, { out: outDir })));
    return;
  }
  const psql = makePsql(pgUrlFromEnv(envName), { readOnly: true, statementTimeoutMs: 300000 });
  const writer = createBundleWriter(outDir);
  try {
    await streamFullExport(psql, {
      slug,
      onRecord(rec) {
        writer.push(rec);
      },
    });
    const manifest = writer.finish(new Date().toISOString());
    console.log(
      JSON.stringify(
        exportSummary(manifest, {
          out: outDir,
          scope: 'full',
          archive_counts: manifest.archive_counts,
          archive_apply: false,
        }),
      ),
    );
  } catch (e) {
    writer.destroy();
    throw e;
  }
}

async function cmdReceive(args) {
  const outDir = resolve(args.out || die('--out required'));
  const writer = createBundleWriter(outDir);
  const rl = readline.createInterface({ input: process.stdin });
  let buf = '';
  try {
    for await (const line of rl) {
      const trimmed = String(line).trim();
      if (!trimmed) continue;
      buf = buf ? buf + trimmed : trimmed;
      let rec;
      try {
        rec = JSON.parse(buf);
      } catch {
        continue;
      }
      buf = '';
      writer.push(rec);
    }
    if (buf.trim()) throw new Error('export_stream_truncated');
    const manifest = writer.finish(new Date().toISOString());
    console.log(
      JSON.stringify(
        exportSummary(manifest, {
          out: outDir,
          scope: 'full',
          archive_counts: manifest.archive_counts,
          archive_apply: false,
        }),
      ),
    );
  } catch (e) {
    writer.destroy();
    throw e;
  }
}

async function cmdPlan(args) {
  const sourceDir = resolve(args.source || die('--source required'));
  const outPath = resolve(args.out || die('--out required'));
  const envName = args['pg-url-env'] || 'PG_DATABASE_URL';
  const slug = args.slug || null;
  const { manifest, objects, tables } = loadExportBundle(sourceDir);
  const full = manifest.scope === 'full';
  if (args.resolution && !full) die('resolution_requires_full_scope');
  const resolution = args.resolution ? loadResolutionManifest(resolve(args.resolution)) : null;
  const resolutionMap = new Map(
    (resolution?.resolutions || []).map((r) => [`${r.table}:${r.id}`, r]),
  );
  const psql = makePsql(pgUrlFromEnv(envName), {
    readOnly: true,
    statementTimeoutMs: full ? 300000 : 60000,
  });
  const ws = resolveActiveWorkspace(psql, { slug });
  if (ws.id !== manifest.workspace.id) {
    die(`workspace_id_mismatch`);
  }
  if (ws.database_schema !== manifest.workspace.database_schema) {
    die(`database_schema_mismatch`);
  }
  const schema = ws.database_schema;
  const trig = inventoryTriggers(psql, schema, tables);
  assertTriggersSafe(trig);

  // Schema typehash guard vs export for every allowlisted table (including empty).
  for (const table of tables) {
    const expected =
      manifest.type_hashes?.[table] ||
      objects[table]?.[0]?.type_hash ||
      typeHashForColumns(manifest.column_metadata?.[table] || []);
    assertTypeHash(psql, schema, table, expected);
  }
  // Constraint contract preflight (also re-checked under apply locks).
  if (Array.isArray(manifest.constraints)) {
    const raw = psql.runScript(`${constraintsArraySql(schema, tables)};`, {
      phase: 'constraint_guard',
    });
    const expected = normalizeConstraints(manifest.constraints);
    const actual = normalizeConstraints(JSON.parse(extractJsonText(raw) || '[]'));
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      die('constraint_drift');
    }
  }

  const deletedMode = full ? 'fail' : 'omit-unless-required';
  const targetPresence = presenceBatch(psql, schema, objects, { tables, strip: full });
  let plan = planMerge({
    sourceObjects: objects,
    targetPresence,
    requiredByInsert: null,
    tables,
    deletedMode,
    resolutions: resolutionMap,
  });
  const inserts = plan.ops.filter((o) => o.op === 'insert');
  const required = requiredKeysForInserts(objects, inserts, tables);
  plan = planMerge({
    sourceObjects: objects,
    targetPresence,
    requiredByInsert: required,
    tables,
    deletedMode,
    resolutions: resolutionMap,
  });
  plan.scope = manifest.scope || 'cohort';
  if (full) {
    plan.resolutions = resolutionRecords(resolution);
    archivePreservedSources(sourceDir, plan);
  }
  plan.workspace = ws;
  plan.trigger_inventory = {
    ok: trig.ok,
    count: trig.triggers.length,
    unknown: trig.unknown,
  };
  plan.source_manifest_counts = manifest.counts;
  plan.created_at = new Date().toISOString();
  mkdirSync(resolve(outPath, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(outPath, JSON.stringify(plan, null, 2), { mode: 0o600 });
  console.log(
    JSON.stringify({
      tool: TOOL,
      tool_version: TOOL_VERSION,
      kind: 'plan',
      out: outPath,
      ok: plan.ok,
      counts: plan.counts,
      triggers_ok: trig.ok,
      trigger_count: trig.triggers.length,
      conflict_reasons: plan.conflicts.map((c) => c.reason),
    }),
  );
}

async function cmdApply(args) {
  const planPath = resolve(args.plan || die('--plan required'));
  const sourceDir = resolve(args.source || die('--source required'));
  const envName = args['pg-url-env'] || 'PG_DATABASE_URL';
  const yes = !!args.yes;
  const dryRun = !yes;
  const receiptPath = resolve(
    args.receipt || join(sourceDir, dryRun ? 'apply-dry-run.receipt.json' : 'apply.receipt.json'),
  );
  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  const { manifest, objects } = loadExportBundle(sourceDir);
  const resolution = args.resolution ? loadResolutionManifest(resolve(args.resolution)) : null;
  const plannedResolutions = plan.resolutions || [];
  if (resolution || plannedResolutions.length) {
    if ((plan.scope || manifest.scope) !== 'full') die('resolution_requires_full_scope');
    if (!resolution) die('resolution_required');
    if (!sameResolutionList(plannedResolutions, resolutionRecords(resolution))) {
      die('resolution_mismatch');
    }
  }
  for (const op of plan.ops || []) {
    if (op.op !== 'preserve_target') continue;
    const row = (objects[op.table] || []).find((r) => r.pk?.id === op.id);
    if (!row || row.row_sha256 !== op.source_row_sha256) die('resolution_stale_source_hash');
    if (!op.target_row_json || sha256(op.target_row_json) !== op.target_row_sha256) {
      die('resolution_stale_target_hash');
    }
    const bound = (resolution?.resolutions || []).find(
      (r) => r.table === op.table && r.id === op.id,
    );
    if (
      !bound ||
      bound.expected_source_hash !== op.source_row_sha256 ||
      bound.expected_target_hash !== op.target_row_sha256
    ) {
      die('resolution_mismatch');
    }
  }
  const psql = makePsql(pgUrlFromEnv(envName), {
    readOnly: dryRun,
    statementTimeoutMs: manifest.scope === 'full' ? 300000 : 60000,
  });
  const ws = resolveActiveWorkspace(psql, { slug: args.slug || null });
  if (plan.workspace && plan.workspace.id !== ws.id) {
    die(`plan_workspace_mismatch`);
  }
  applyPlan(psql, plan, objects, ws.database_schema, {
    dryRun,
    receiptPath,
    columnMetadata: manifest.column_metadata,
    constraints: manifest.constraints,
    typeHashes: manifest.type_hashes,
  });
}

export const _test = {
  sha256,
  planMerge,
  loadResolutionManifest,
  archivePreservedSources,
  requiredKeysForInserts,
  buildInsertSql,
  dollarQuote,
  wrapOuterDo,
  typeHashForColumns,
  writableColumns,
  parsePgUrl,
  extractSqlstate,
  extractJsonText,
  normalizeColumnMetadata,
  normalizeConstraints,
  ALLOWLIST,
  FULL_BUSINESS,
  ARCHIVE_TABLES,
  canonicalTables,
  EXCLUDE_COLUMNS,
  ALLOWED_TRIGGERS,
  TOOL,
  TOOL_VERSION,
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd || args.help) {
    console.log(
      JSON.stringify({
        tool: TOOL,
        tool_version: TOOL_VERSION,
        usage: [
          'export --out <dir> [--scope cohort|full] [--pg-url-env PG_DATABASE_URL] [--slug <subdomain>]',
          'export --scope full --stdout [--pg-url-env PG_DATABASE_URL] [--slug <subdomain>]',
          'receive --out <dir>',
          'plan --source <export-dir> --out <plan.json> [--resolution <file>] [--pg-url-env PG_DATABASE_URL] [--slug <subdomain>]',
          'apply --source <export-dir> --plan <plan.json> [--resolution <file>] [--pg-url-env PG_DATABASE_URL] [--yes] [--receipt <path>]',
        ],
        defaults: {
          apply: 'dry-run unless --yes',
          scope: 'cohort',
          allowlist: ALLOWLIST,
          full_allowlist: FULL_BUSINESS,
          archive_apply: false,
          resolution: 'full scope only; action preserve-target; omit to fail closed',
        },
      }),
    );
    process.exit(cmd ? 0 : 2);
  }
  try {
    if (cmd === 'export') return await cmdExport(args);
    if (cmd === 'receive') return await cmdReceive(args);
    if (cmd === 'plan') return await cmdPlan(args);
    if (cmd === 'apply') return await cmdApply(args);
    if (cmd === 'archive-preserved-sources') {
      const sourceDir = resolve(args.source || die('--source required'));
      const plan = JSON.parse(readFileSync(resolve(args.plan || die('--plan required')), 'utf8'));
      const archived = archivePreservedSources(sourceDir, plan);
      console.log(JSON.stringify({ tool: TOOL, kind: 'preserve-target-archive', ...archived }));
      return;
    }
    die(`unknown command ${cmd}`);
  } catch (e) {
    // Never print raw psql stderr / URLs — message already sanitized when from psqlError
    die(e.message || String(e));
  }
}

if (process.env.TWENTY_ROWS_AS_LIB !== '1') {
  main().catch((e) => die(e.message || String(e)));
}
