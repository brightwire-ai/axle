#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
/**
 * Opt-in logical incremental delta for Planka (PostgreSQL) and Books/Akaunting
 * (MySQL). Source export is a read-only consistent snapshot. Planning is offline
 * from source, target baseline, and optional three-way base bundles. Apply is
 * dry-run unless --yes, then one transaction: baseline re-check, compare-and-swap
 * writes, full-row preservation proof. No deletes, no bulk restore, no session
 * or notification copy.
 *
 * Planka row identity is PostgreSQL to_jsonb text. Bigint values stay inside that
 * text and are also selected with id::text. This process never JSON.parses the
 * row body, so snowflake ids are not rounded.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TOOL = 'module-row-delta';
export const TOOL_VERSION = 1;

/** Columns never selected into canonical row text and never written. */
export const CREDENTIAL_COLUMNS = Object.freeze([
  'password',
  'passwd',
  'access_token',
  'http_only_token',
  'token',
  'secret',
  'api_key',
  'client_secret',
  'remember_token',
  'api_token',
  'two_factor_secret',
  'smtp_password',
]);

const SETTINGS_SECRET_KEY = '(password|secret|token|smtp|app_key|api_key)';

/**
 * Tables observed on both EC Planka databases (2026-11-18 parity inventory).
 * Unknown base tables fail closed. Operational notification/action/auth session
 * tables are hashed for preservation and never copied.
 */
export const PLANKA = Object.freeze({
  engine: 'postgres',
  schema: 'public',
  required: Object.freeze([
    'attachment',
    'background_image',
    'base_custom_field_group',
    'board',
    'board_membership',
    'board_subscription',
    'card',
    'card_label',
    'card_membership',
    'card_subscription',
    'comment',
    'config',
    'custom_field',
    'custom_field_group',
    'custom_field_value',
    'identity_provider_user',
    'internal_config',
    'label',
    'list',
    'project',
    'project_favorite',
    'project_manager',
    'storage_usage',
    'task',
    'task_list',
    'uploaded_file',
    'user_account',
    'webhook',
  ]),
  excluded: Object.freeze([
    'action',
    'notification',
    'notification_service',
    'session',
    'migration',
    'migration_lock',
  ]),
});

/**
 * Akaunting logical names. The four parity tables are required. Other durable
 * names are included when present. Any physical table that is not classified
 * fails the export closed (no partial bundle).
 */
export const BOOKS = Object.freeze({
  engine: 'mysql',
  required: Object.freeze(['companies', 'contacts', 'documents', 'transactions']),
  durable: Object.freeze([
    'accounts',
    'categories',
    'companies',
    'contact_persons',
    'contacts',
    'currencies',
    'dashboards',
    'document_histories',
    'document_item_taxes',
    'document_items',
    'document_totals',
    'documents',
    'email_templates',
    'item_taxes',
    'items',
    'media',
    'model_has_permissions',
    'model_has_roles',
    'module_histories',
    'modules',
    'permissions',
    'reconciliations',
    'recurring',
    'reports',
    'role_has_permissions',
    'roles',
    'settings',
    'taxes',
    'transaction_taxes',
    'transactions',
    'transfers',
    'users',
    'widgets',
  ]),
  excluded: Object.freeze([
    'cache',
    'cache_locks',
    'failed_jobs',
    'firewall_ips',
    'firewall_logs',
    'job_batches',
    'jobs',
    'mediables',
    'migrations',
    'notifications',
    'password_reset_tokens',
    'password_resets',
    'personal_access_tokens',
    'role_permissions',
    'sessions',
    'user_companies',
    'user_dashboards',
    'user_invitations',
    'user_permissions',
    'user_roles',
  ]),
});

const MODULES = Object.freeze({ planka: PLANKA, books: BOOKS });

/**
 * Authentication, provider, webhook, and privilege tables are reference-only.
 * Their rows are never inserted or updated. Target rows stay as they are.
 * A business foreign key may cite one only when that id already exists on the
 * target, or when an explicit identity map names an existing target id.
 * Stripping a password column is not enough to treat the rest of the row as
 * business data.
 */
export const REFERENCE_ONLY = Object.freeze({
  planka: Object.freeze([
    'user_account',
    'identity_provider_user',
    'webhook',
    'config',
    'internal_config',
  ]),
  books: Object.freeze([
    'users',
    'roles',
    'permissions',
    'role_has_permissions',
    'model_has_permissions',
    'model_has_roles',
    'dashboards',
  ]),
});

/** Why an excluded Books table is hashed and never copied. */
export const BOOKS_OPAQUE_REASON = Object.freeze({
  firewall_ips: 'security_runtime_not_copied',
  firewall_logs: 'security_runtime_not_copied',
  role_permissions: 'auth_state_preserved',
  user_invitations: 'auth_state_preserved',
  user_companies: 'auth_state_preserved',
  user_permissions: 'auth_state_preserved',
  user_roles: 'auth_state_preserved',
  password_resets: 'auth_state_preserved',
  password_reset_tokens: 'auth_state_preserved',
  personal_access_tokens: 'auth_state_preserved',
  user_dashboards: 'ui_state_preserved',
  mediables: 'attachment_refs_not_copied',
});

/** Composite primary keys that are preserved opaquely. A different key fails closed. */
export const BOOKS_OPAQUE_PK = Object.freeze({
  mediables: Object.freeze(['media_id', 'mediable_type', 'mediable_id', 'tag']),
  role_permissions: Object.freeze(['role_id', 'permission_id']),
  user_companies: Object.freeze(['user_id', 'company_id']),
  user_dashboards: Object.freeze(['user_id', 'dashboard_id']),
  user_permissions: Object.freeze(['user_id', 'permission_id', 'user_type']),
});

export const BOOKS_OPAQUE_FK = Object.freeze({
  mediables: Object.freeze([{ column: 'media_id', ref: 'media', refColumn: 'id' }]),
  role_permissions: Object.freeze([
    { column: 'role_id', ref: 'roles', refColumn: 'id' },
    { column: 'permission_id', ref: 'permissions', refColumn: 'id' },
  ]),
  user_permissions: Object.freeze([
    { column: 'permission_id', ref: 'permissions', refColumn: 'id' },
  ]),
});

const MYSQL_TYPE_OK =
  /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|char|varchar|tinytext|text|mediumtext|longtext|date|datetime|timestamp|time|year|json|enum|set|bool|boolean)$/i;

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_TOKEN = /^[A-Za-z0-9_.:|,+-]*$/;

export function sha256(s) {
  return createHash('sha256').update(s).digest('hex');
}

function qi(name) {
  if (!IDENT.test(name)) throw new Error('unsafe_identifier');
  return `"${name}"`;
}

function bt(name) {
  if (!IDENT.test(name)) throw new Error('unsafe_identifier');
  return `\`${name}\``;
}

function lit(s) {
  return `'${String(s).replaceAll("'", "''")}'`;
}

export function safeToken(s) {
  const t = String(s ?? '');
  return SAFE_TOKEN.test(t) && t.length <= 800 ? t : '';
}

export class DeltaError extends Error {
  constructor(code, detail = '') {
    const d = safeToken(detail);
    super(d ? `${code}:${d}` : code);
    this.code = code;
  }
}

function die(msg, code = 1) {
  const text = msg instanceof Error ? msg.message : String(msg);
  process.stderr.write(`${JSON.stringify({ tool: TOOL, error: safeToken(text) || 'failed' })}\n`);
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

export function moduleSpec(name) {
  const spec = MODULES[name];
  if (!spec) throw new DeltaError('unknown_module', name);
  return spec;
}

export function isReferenceOnly(moduleName, table) {
  return (REFERENCE_ONLY[moduleName] || []).includes(table);
}

export function redactReferenceRow(moduleName, engine, row) {
  if (!isReferenceOnly(moduleName, row.table)) return row;
  if (!/^[0-9]+$/.test(String(row.id))) throw new DeltaError('remap_id_not_digits', row.table);
  const row_text =
    engine === 'postgres' ? `{"id":${row.id}}` : `{"id":${JSON.stringify(String(row.id))}}`;
  return { ...row, row_text, row_sha256: sha256(row_text), redacted: true, fks: [] };
}

export function credentialSet() {
  return new Set(CREDENTIAL_COLUMNS);
}

/** Read one JSON value token at index j. Numbers stay exact digit strings. */
export function readJsonValue(text, j) {
  while (j < text.length && /\s/.test(text[j])) j++;
  if (text.startsWith('null', j)) return { kind: 'null', raw: 'null', value: null, end: j + 4 };
  if (text.startsWith('true', j)) return { kind: 'bool', raw: 'true', value: 'true', end: j + 4 };
  if (text.startsWith('false', j))
    return { kind: 'bool', raw: 'false', value: 'false', end: j + 5 };
  if (text[j] === '"') {
    let k = j + 1;
    let out = '';
    while (k < text.length) {
      const ch = text[k];
      if (ch === '\\') {
        const n = text[k + 1];
        if (n === 'u') {
          const hex = text.slice(k + 2, k + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new DeltaError('bad_json_escape');
          out += JSON.parse(`"\\u${hex}"`);
          k += 6;
          continue;
        }
        const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };
        if (!(n in map)) throw new DeltaError('bad_json_escape');
        out += map[n];
        k += 2;
        continue;
      }
      if (ch === '"') return { kind: 'string', raw: text.slice(j, k + 1), value: out, end: k + 1 };
      out += ch;
      k++;
    }
    throw new DeltaError('truncated_json_string');
  }
  const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(j));
  if (!m) throw new DeltaError('unreadable_json_value');
  if (/[eE]/.test(m[0])) throw new DeltaError('scientific_notation_refused');
  return { kind: 'number', raw: m[0], value: m[0], end: j + m[0].length };
}

/** Top-level object field. Does not parse the surrounding document with JSON.parse. */
export function extractJsonField(text, field) {
  if (!IDENT.test(field)) throw new DeltaError('unsafe_identifier');
  const key = `"${field}"`;
  let i = 0;
  while (i < text.length) {
    const at = text.indexOf(key, i);
    if (at < 0) return undefined;
    let j = at + key.length;
    while (j < text.length && /\s/.test(text[j])) j++;
    if (text[j] !== ':') {
      i = at + 1;
      continue;
    }
    const before = text[at - 1];
    if (before && before !== '{' && before !== ',' && !/\s/.test(before)) {
      i = at + 1;
      continue;
    }
    return readJsonValue(text, j + 1);
  }
  return undefined;
}

export function replaceJsonField(text, field, rawToken) {
  if (!IDENT.test(field)) throw new DeltaError('unsafe_identifier');
  if (!/^(null|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*")$/.test(rawToken)) {
    throw new DeltaError('unsafe_json_token');
  }
  const key = `"${field}"`;
  const at = text.indexOf(key);
  if (at < 0) throw new DeltaError('remap_token_missing', field);
  if (text.indexOf(key, at + key.length) !== -1)
    throw new DeltaError('remap_token_ambiguous', field);
  let j = at + key.length;
  while (j < text.length && /\s/.test(text[j])) j++;
  if (text[j] !== ':') throw new DeltaError('remap_token_missing', field);
  const value = readJsonValue(text, j + 1);
  return text.slice(0, value.end - value.raw.length) + rawToken + text.slice(value.end);
}

export function rawTokenFor(engine, value) {
  if (value == null) return 'null';
  const s = String(value);
  if (engine === 'postgres') {
    if (!/^\d+$/.test(s)) throw new DeltaError('remap_id_not_digits');
    return s;
  }
  return JSON.stringify(s);
}

function rowKey(table, id) {
  return `${table}\0${id}`;
}

function indexRows(rows) {
  const map = new Map();
  for (const row of rows || []) map.set(rowKey(row.table, row.id), row);
  return map;
}

function columnNullable(columns, table, name) {
  const cols = columns?.[table] || [];
  const col = cols.find((c) => c.name === name);
  if (!col) return false;
  return !col.not_null;
}

function fkEdges(row, columns) {
  const edges = [];
  for (const fk of row.fks || []) {
    if (fk.ref_id == null || fk.ref_id === '') continue;
    edges.push({
      column: fk.column,
      ref_table: fk.ref_table,
      ref_id: String(fk.ref_id),
      nullable: columnNullable(columns, row.table, fk.column),
    });
  }
  return edges;
}

function indexIdentityMap(moduleName, entries, target) {
  const map = new Map();
  for (const entry of entries || []) {
    const table = entry?.table || '';
    const sourceId = String(entry?.source_id ?? '');
    const targetId = String(entry?.target_id ?? '');
    if (!isReferenceOnly(moduleName, table))
      throw new DeltaError('identity_table_refused', safeToken(table));
    if (!SAFE_TOKEN.test(sourceId) || !SAFE_TOKEN.test(targetId) || sourceId === targetId) {
      throw new DeltaError('bad_identity_map');
    }
    if (!target.has(rowKey(table, targetId)))
      throw new DeltaError('identity_target_missing', table);
    const key = rowKey(table, sourceId);
    if (map.has(key)) throw new DeltaError('duplicate_identity_map', table);
    map.set(key, targetId);
  }
  return map;
}

/**
 * Initial merge (no base): shared hash drift is a conflict until an explicit
 * resolution names the chosen row hash. Three-way: update only when the target
 * still equals the base and the source does not. If both moved, conflict.
 * Target-only rows are always preserve. Nothing is chosen by timestamp.
 * Reference-only auth and webhook rows are never written.
 */
export function planMerge({
  moduleName,
  engine,
  sourceRows,
  targetRows,
  baseRows = null,
  resolutions = [],
  identityMap = [],
  columns = {},
  excludedDigests = null,
}) {
  moduleSpec(moduleName);
  const source = indexRows(sourceRows);
  const target = indexRows(targetRows);
  const base = baseRows ? indexRows(baseRows) : null;
  const mode = base ? 'three-way' : 'initial';
  const identityBySource = indexIdentityMap(moduleName, identityMap, target);
  const byRes = new Map();
  for (const res of resolutions || []) {
    if (!res || !IDENT.test(res.table || '') || !SAFE_TOKEN.test(String(res.id ?? ''))) {
      throw new DeltaError('bad_resolution');
    }
    const choose = res.choose;
    if (choose === 'newest' || choose === 'updated_at' || choose === 'latest') {
      throw new DeltaError('timestamp_choice_refused', choose);
    }
    if (choose !== 'source' && choose !== 'target')
      throw new DeltaError('bad_resolution_choose', String(choose || ''));
    if (!/^[0-9a-f]{64}$/.test(res.row_sha256 || '')) throw new DeltaError('bad_resolution_hash');
    const key = rowKey(res.table, String(res.id));
    if (byRes.has(key)) throw new DeltaError('duplicate_resolution', res.table);
    byRes.set(key, { ...res, id: String(res.id) });
  }

  const keys = new Set([...source.keys(), ...target.keys(), ...(base ? base.keys() : [])]);
  const preliminary = [];
  const conflicts = [];
  const archive = [];

  function addConflict(row, reason, extra = {}) {
    const c = {
      op: 'conflict',
      table: row.table,
      id: row.id,
      reason,
      source_row_sha256: extra.source_row_sha256 || row.row_sha256 || null,
      target_row_sha256: extra.target_row_sha256 || null,
      base_row_sha256: extra.base_row_sha256 || null,
      ...extra,
    };
    delete c.row_text;
    preliminary.push(c);
    conflicts.push(c);
  }

  for (const key of [...keys].sort()) {
    const s = source.get(key);
    const t = target.get(key);
    const b = base ? base.get(key) : undefined;
    const table = (s || t || b).table;
    const id = (s || t || b).id;
    const res = byRes.get(key);

    if (isReferenceOnly(moduleName, table)) {
      const preserveReason = table === 'dashboards' ? 'ui_state_preserved' : 'auth_state_preserved';
      const refuseReason =
        table === 'dashboards' ? 'refusing_ui_state_copy' : 'refusing_auth_state_copy';
      if (res?.choose === 'source') {
        addConflict(s || t, refuseReason, {
          source_row_sha256: s?.row_sha256 || null,
          target_row_sha256: t?.row_sha256 || null,
        });
        continue;
      }
      if (t) {
        preliminary.push({
          op: 'preserve',
          table,
          id,
          reason: preserveReason,
          target_row_sha256: t.row_sha256,
          full_digest: t.full_digest,
          source_row_sha256: s?.row_sha256 || null,
        });
        continue;
      }
      preliminary.push({
        op: 'refused',
        table,
        id,
        reason: refuseReason,
        source_row_sha256: s.row_sha256,
      });
      continue;
    }

    if (t && !s) {
      preliminary.push({
        op: 'preserve',
        table,
        id,
        reason: 'target_only',
        target_row_sha256: t.row_sha256,
        full_digest: t.full_digest,
      });
      if (res)
        addConflict(t, 'resolution_not_applicable', {
          source_row_sha256: null,
          target_row_sha256: t.row_sha256,
        });
      continue;
    }
    if (s && !t) {
      if (base && b) {
        if (res?.choose === 'source') {
          if (res.row_sha256 !== s.row_sha256 || res.remap) {
            addConflict(s, 'invalid_resolution_hash', {
              target_row_sha256: null,
              base_row_sha256: b.row_sha256,
            });
          } else {
            preliminary.push({
              op: 'insert',
              table,
              id,
              reason: 'explicit_resurrect',
              source_row_sha256: s.row_sha256,
              full_digest: s.full_digest,
              row_text: s.row_text,
              fks: s.fks || [],
            });
          }
        } else {
          addConflict(s, 'target_deleted', {
            target_row_sha256: null,
            base_row_sha256: b.row_sha256,
          });
          archive.push({
            table,
            id,
            reason: 'target_deleted',
            row_sha256: s.row_sha256,
            row_text: s.row_text,
          });
        }
        continue;
      }
      preliminary.push({
        op: 'insert',
        table,
        id,
        reason: 'source_only',
        source_row_sha256: s.row_sha256,
        full_digest: s.full_digest,
        row_text: s.row_text,
        fks: s.fks || [],
      });
      continue;
    }
    if (s && t && s.row_sha256 === t.row_sha256) {
      preliminary.push({
        op: 'noop',
        table,
        id,
        reason: 'exact_match',
        source_row_sha256: s.row_sha256,
        target_row_sha256: t.row_sha256,
        full_digest: t.full_digest,
      });
      continue;
    }
    if (s && t) {
      let desired = null;
      let reason = mode === 'initial' ? 'initial_shared_divergence' : null;
      if (mode === 'three-way') {
        if (!b) reason = 'concurrent_divergence';
        else if (t.row_sha256 === b.row_sha256 && s.row_sha256 !== b.row_sha256) {
          desired = 'update';
          reason = 'three_way_source';
        } else if (s.row_sha256 === b.row_sha256 && t.row_sha256 !== b.row_sha256) {
          desired = 'preserve';
          reason = 'target_moved';
        } else reason = 'concurrent_divergence';
      }
      if (reason === 'target_moved' && !res) {
        preliminary.push({
          op: 'preserve',
          table,
          id,
          reason,
          target_row_sha256: t.row_sha256,
          full_digest: t.full_digest,
          source_row_sha256: s.row_sha256,
        });
        archive.push({ table, id, reason, row_sha256: s.row_sha256, row_text: s.row_text });
        continue;
      }
      if (desired === 'update' && !res) {
        preliminary.push({
          op: 'update',
          table,
          id,
          reason,
          source_row_sha256: s.row_sha256,
          baseline_row_sha256: t.row_sha256,
          full_digest: s.full_digest,
          baseline_full_digest: t.full_digest,
          row_text: s.row_text,
          fks: s.fks || [],
        });
        continue;
      }
      if (!res) {
        addConflict(s, reason, {
          source_row_sha256: s.row_sha256,
          target_row_sha256: t.row_sha256,
          base_row_sha256: b?.row_sha256 || null,
        });
        archive.push({ table, id, reason, row_sha256: s.row_sha256, row_text: s.row_text });
        continue;
      }
      if (res.choose === 'target') {
        if (res.row_sha256 !== t.row_sha256 || res.remap) {
          addConflict(s, 'invalid_resolution_hash', {
            source_row_sha256: s.row_sha256,
            target_row_sha256: t.row_sha256,
          });
        } else {
          preliminary.push({
            op: 'preserve',
            table,
            id,
            reason: 'explicit_keep_target',
            target_row_sha256: t.row_sha256,
            full_digest: t.full_digest,
            source_row_sha256: s.row_sha256,
          });
          archive.push({
            table,
            id,
            reason: 'explicit_keep_target',
            row_sha256: s.row_sha256,
            row_text: s.row_text,
          });
        }
        continue;
      }
      let text = s.row_text;
      let fks = (s.fks || []).map((fk) => ({ ...fk }));
      if (res.remap) {
        for (const [col, val] of Object.entries(res.remap)) {
          text = replaceJsonField(text, col, rawTokenFor(engine, val));
          fks = fks.map((fk) => (fk.column === col ? { ...fk, ref_id: String(val) } : fk));
        }
      }
      const hashed = sha256(text);
      if (hashed !== res.row_sha256) {
        addConflict(s, 'invalid_resolution_hash', {
          source_row_sha256: s.row_sha256,
          target_row_sha256: t.row_sha256,
        });
        continue;
      }
      preliminary.push({
        op: 'update',
        table,
        id,
        reason: 'explicit_resolution',
        source_row_sha256: hashed,
        baseline_row_sha256: t.row_sha256,
        full_digest: null,
        baseline_full_digest: t.full_digest,
        row_text: text,
        fks,
      });
    }
  }

  for (const [key, res] of byRes) {
    if (!keys.has(key)) {
      addConflict(
        { table: res.table, id: res.id, row_sha256: res.row_sha256 },
        'resolution_unknown_row',
        {
          source_row_sha256: res.row_sha256,
        },
      );
    }
  }

  for (const op of preliminary) {
    if (op.op !== 'insert' && op.op !== 'update') continue;
    const src = source.get(rowKey(op.table, op.id));
    const cols = columns?.[op.table] || [];
    const blocked =
      op.op === 'insert' && cols.some((c) => c.not_null && credentialSet().has(c.name));
    if (blocked || src?.sensitive) {
      op.op = 'conflict';
      op.reason = src?.sensitive
        ? 'refusing_secret_setting_copy'
        : 'refusing_credential_column_copy';
      delete op.row_text;
      conflicts.push(op);
      if (src)
        archive.push({
          table: op.table,
          id: op.id,
          reason: op.reason,
          row_sha256: src.row_sha256,
          row_text: src.row_text,
        });
    }
  }

  for (const op of preliminary) {
    if (op.op !== 'insert' && op.op !== 'update') continue;
    for (const edge of fkEdges(op, columns)) {
      if (!isReferenceOnly(moduleName, edge.ref_table)) continue;
      if (target.has(rowKey(edge.ref_table, edge.ref_id))) continue;
      const mapped = identityBySource.get(rowKey(edge.ref_table, edge.ref_id));
      if (!mapped || !target.has(rowKey(edge.ref_table, mapped))) {
        op.op = 'conflict';
        op.reason = 'unknown_author';
        op.dependency = { column: edge.column, ref_table: edge.ref_table, ref_id: edge.ref_id };
        delete op.row_text;
        conflicts.push(op);
        const src = source.get(rowKey(op.table, op.id));
        if (src) {
          archive.push({
            table: op.table,
            id: op.id,
            reason: 'unknown_author',
            row_sha256: src.row_sha256,
            row_text: src.row_text,
          });
        }
        break;
      }
      op.row_text = replaceJsonField(op.row_text, edge.column, rawTokenFor(engine, mapped));
      op.fks = (op.fks || []).map((fk) =>
        fk.column === edge.column ? { ...fk, ref_id: mapped } : fk,
      );
      op.source_row_sha256 = sha256(op.row_text);
      if (
        op.reason === 'source_only' ||
        op.reason === 'three_way_source' ||
        op.reason === 'explicit_resolution'
      ) {
        op.reason = `${op.reason}_identity_map`;
      }
    }
  }

  const insertable = new Set(
    preliminary.filter((op) => op.op === 'insert').map((op) => rowKey(op.table, op.id)),
  );
  const present = new Set([...target.keys(), ...insertable]);
  let demoted = true;
  while (demoted) {
    demoted = false;
    for (const op of preliminary) {
      if (op.op !== 'insert' && op.op !== 'update') continue;
      for (const edge of fkEdges(op, columns)) {
        const parent = rowKey(edge.ref_table, edge.ref_id);
        const parentExcluded =
          moduleName === 'planka'
            ? PLANKA.excluded.includes(edge.ref_table)
            : BOOKS.excluded.includes(edge.ref_table);
        const ok = parentExcluded
          ? target.has(parent)
          : target.has(parent) || insertable.has(parent);
        if (!ok) {
          op.op = 'conflict';
          op.reason = 'missing_dependency';
          op.dependency = { column: edge.column, ref_table: edge.ref_table, ref_id: edge.ref_id };
          delete op.row_text;
          conflicts.push(op);
          insertable.delete(rowKey(op.table, op.id));
          present.delete(rowKey(op.table, op.id));
          demoted = true;
          const src = source.get(rowKey(op.table, op.id));
          if (src) {
            archive.push({
              table: op.table,
              id: op.id,
              reason: 'missing_dependency',
              row_sha256: src.row_sha256,
              row_text: src.row_text,
            });
          }
          break;
        }
      }
    }
  }

  const inserts = preliminary.filter((op) => op.op === 'insert');
  const orderedInserts = topoInserts(inserts, columns);
  if (orderedInserts.conflict) {
    for (const item of orderedInserts.conflict) {
      const op = preliminary.find(
        (x) => x.op === 'insert' && x.table === item.table && x.id === item.id,
      );
      if (!op) continue;
      op.op = 'conflict';
      op.reason = 'cyclic_dependency';
      delete op.row_text;
      conflicts.push(op);
    }
  }

  const deferred = orderedInserts.deferred || [];
  const insertOrder = (orderedInserts.order || []).map((op) => ({ table: op.table, id: op.id }));
  const writes = [];
  const seen = new Set();
  for (const op of orderedInserts.order || []) {
    seen.add(rowKey(op.table, op.id));
    const { row_text, fks, ...pub } = op;
    writes.push(pub);
  }
  for (const op of preliminary) {
    if (op.op === 'update') {
      const { row_text, fks, ...pub } = op;
      writes.push(pub);
    }
  }
  for (const op of deferred) {
    const { row_text, fks, ...pub } = op;
    writes.push({ ...pub, op: 'defer_update' });
  }
  const frozen = [];
  for (const op of preliminary) {
    if (op.op === 'preserve' || op.op === 'noop' || op.op === 'conflict' || op.op === 'refused') {
      const { row_text, fks, ...pub } = op;
      frozen.push(pub);
    }
  }

  const ops = [...writes, ...frozen].map((op) => {
    const copy = { ...op };
    delete copy.row_text;
    delete copy.fks;
    return copy;
  });
  const counts = {
    insert: ops.filter((o) => o.op === 'insert').length,
    update: ops.filter((o) => o.op === 'update' || o.op === 'defer_update').length,
    noop: ops.filter((o) => o.op === 'noop').length,
    preserve: ops.filter((o) => o.op === 'preserve').length,
    refused: ops.filter((o) => o.op === 'refused').length,
    conflict: conflicts.length,
  };
  const plan = {
    tool: TOOL,
    tool_version: TOOL_VERSION,
    kind: 'plan',
    module: moduleName,
    engine,
    mode,
    ok: conflicts.length === 0,
    counts,
    insert_order: insertOrder,
    excluded_digests: excludedDigests,
    ops,
    conflicts: conflicts.map((c) => {
      const { row_text, fks, ...rest } = c;
      return rest;
    }),
  };
  plan.plan_sha256 = sha256(stablePlanJson(plan));
  return {
    plan,
    archive,
    desired: new Map(
      [...preliminary, ...deferred]
        .filter(
          (op) =>
            op.row_text && (op.op === 'insert' || op.op === 'update' || op.op === 'defer_update'),
        )
        .map((op) => [
          rowKey(op.table, op.id) + (op.op === 'defer_update' ? '\0defer' : ''),
          op.row_text,
        ]),
    ),
    preliminary,
    deferred,
    orderedInserts,
  };
}

function stablePlanJson(plan) {
  const { plan_sha256, ...rest } = plan;
  return JSON.stringify(rest);
}

export function topoInserts(inserts, columns) {
  const nodes = inserts.map((op) => ({ ...op }));
  const byKey = new Map(nodes.map((op) => [rowKey(op.table, op.id), op]));
  const deferred = [];
  let guard = 0;
  while (guard++ < nodes.length + 5) {
    const indeg = new Map(nodes.map((op) => [rowKey(op.table, op.id), 0]));
    const children = new Map(nodes.map((op) => [rowKey(op.table, op.id), []]));
    const edges = [];
    for (const op of nodes) {
      for (const edge of fkEdges(op, columns)) {
        const parent = rowKey(edge.ref_table, edge.ref_id);
        if (!byKey.has(parent) || parent === rowKey(op.table, op.id)) continue;
        edges.push({ op, edge, parent });
        indeg.set(rowKey(op.table, op.id), indeg.get(rowKey(op.table, op.id)) + 1);
        children.get(parent).push(rowKey(op.table, op.id));
      }
    }
    const queue = [...indeg.entries()]
      .filter(([, n]) => n === 0)
      .map(([k]) => k)
      .sort();
    const order = [];
    while (queue.length) {
      const key = queue.shift();
      order.push(byKey.get(key));
      for (const child of children.get(key) || []) {
        indeg.set(child, indeg.get(child) - 1);
        if (indeg.get(child) === 0) {
          queue.push(child);
          queue.sort();
        }
      }
    }
    if (order.length === nodes.length) return { order, deferred, conflict: null };
    const stuck = nodes.filter((op) => !order.includes(op));
    const nullable = [];
    for (const op of stuck) {
      for (const edge of fkEdges(op, columns)) {
        const parent = rowKey(edge.ref_table, edge.ref_id);
        if (byKey.has(parent) && edge.nullable) nullable.push({ op, edge });
      }
    }
    if (!nullable.length)
      return { order: [], deferred, conflict: stuck.map((op) => ({ table: op.table, id: op.id })) };
    const pick = nullable[0];
    const nulled = replaceJsonField(pick.op.row_text, pick.edge.column, 'null');
    deferred.push({
      ...pick.op,
      op: 'defer_update',
      reason: 'nullable_fk_deferred',
      row_text: pick.op.row_text,
      baseline_row_sha256: sha256(nulled),
      source_row_sha256: sha256(pick.op.row_text),
    });
    pick.op.row_text = nulled;
    pick.op.fks = (pick.op.fks || []).map((fk) =>
      fk.column === pick.edge.column ? { ...fk, ref_id: null } : fk,
    );
    pick.op.source_row_sha256 = sha256(nulled);
  }
  return { order: [], deferred, conflict: nodes.map((op) => ({ table: op.table, id: op.id })) };
}

export function attachFks(rowText, constraints, table) {
  const fks = [];
  for (const con of constraints || []) {
    if (con.table !== table || con.contype !== 'f') continue;
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!con.cols || con.cols.length !== 1 || !con.ref_table) {
      if ((con.cols || []).length > 1)
        fks.push({
          column: con.cols.join(','),
          ref_table: con.ref_table,
          ref_id: null,
          composite: true,
        });
      continue;
    }
    const field = extractJsonField(rowText, con.cols[0]);
    if (field === undefined) continue;
    fks.push({
      column: con.cols[0],
      ref_table: con.ref_table,
      ref_id: field.value == null ? null : String(field.value),
    });
  }
  return fks;
}

function chmodPrivate(path, dir = false) {
  chmodSync(path, dir ? 0o700 : 0o600);
}

export function writeBundle(dir, bundle) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodPrivate(dir, true);
  const manifest = {
    tool: TOOL,
    tool_version: TOOL_VERSION,
    kind: 'snapshot',
    module: bundle.module,
    engine: bundle.engine,
    role: bundle.role,
    captured_at: bundle.captured_at,
    digest_alg: bundle.digest_alg,
    schema: bundle.schema || null,
    table_prefix: bundle.table_prefix || '',
    counts: {},
    ids_sha256: {},
    excluded_digests: bundle.excluded_digests || {},
    columns: bundle.columns || {},
    constraints: bundle.constraints || [],
    type_hashes: bundle.type_hashes || {},
    triggers_ok: bundle.triggers_ok === true,
    physical_tables: bundle.physical_tables || {},
  };
  const tables = Object.keys(bundle.rows || {}).sort();
  for (const table of tables) {
    const rows = bundle.rows[table];
    manifest.counts[table] = rows.length;
    manifest.ids_sha256[table] = sha256(
      rows
        .map((r) => r.id)
        .sort()
        .join('\n'),
    );
    const path = join(dir, `${table}.jsonl`);
    const body = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
    writeFileSync(path, body, { mode: 0o600 });
    chmodPrivate(path);
  }
  const manPath = join(dir, 'manifest.json');
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  writeFileSync(manPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  chmodPrivate(manPath);
  return manifest;
}

export function loadBundle(dir) {
  const root = resolve(dir);
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  if (manifest.tool !== TOOL) throw new DeltaError('bundle_tool_mismatch');
  if (manifest.tool_version !== TOOL_VERSION) throw new DeltaError('bundle_version_mismatch');
  const rows = [];
  for (const table of Object.keys(manifest.counts || {}).sort()) {
    const path = join(root, `${table}.jsonl`);
    if (!existsSync(path)) throw new DeltaError('bundle_missing_table', table);
    const text = readFileSync(path, 'utf8');
    const lines = text.split('\n').filter((l) => l.length);
    const parsed = lines.map((line) => JSON.parse(line));
    if (parsed.length !== manifest.counts[table])
      throw new DeltaError('bundle_count_mismatch', table);
    for (const row of parsed) {
      if (row.table !== table) throw new DeltaError('bundle_table_mismatch', table);
      if (typeof row.id !== 'string') throw new DeltaError('id_not_text', table);
      if (sha256(row.row_text) !== row.row_sha256) throw new DeltaError('row_hash_mismatch', table);
      if (
        row.row_text &&
        CREDENTIAL_COLUMNS.some((c) => extractJsonField(row.row_text, c)?.value)
      ) {
        const field = CREDENTIAL_COLUMNS.find((c) => {
          const got = extractJsonField(row.row_text, c);
          return got && got.kind !== 'null' && got.value;
        });
        if (field) throw new DeltaError('credential_in_bundle', field);
      }
      rows.push(row);
    }
    const idsHash = sha256(
      parsed
        .map((r) => r.id)
        .sort()
        .join('\n'),
    );
    if (idsHash !== manifest.ids_sha256[table]) throw new DeltaError('ids_hash_mismatch', table);
  }
  return { manifest, rows, root };
}

export function typeHash(cols) {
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

export function assertBundlesCompatible(sourceMan, targetMan, baseMan = null) {
  if (sourceMan.module !== targetMan.module) throw new DeltaError('module_mismatch');
  if (sourceMan.engine !== targetMan.engine) throw new DeltaError('engine_mismatch');
  if (sourceMan.digest_alg !== targetMan.digest_alg) throw new DeltaError('digest_alg_mismatch');
  if ((sourceMan.table_prefix || '') !== (targetMan.table_prefix || ''))
    throw new DeltaError('prefix_mismatch');
  const tables = new Set([
    ...Object.keys(sourceMan.type_hashes || {}),
    ...Object.keys(targetMan.type_hashes || {}),
  ]);
  for (const table of tables) {
    if (sourceMan.type_hashes?.[table] !== targetMan.type_hashes?.[table]) {
      throw new DeltaError('schema_mismatch', table);
    }
  }
  if (JSON.stringify(sourceMan.constraints || []) !== JSON.stringify(targetMan.constraints || [])) {
    throw new DeltaError('constraint_mismatch');
  }
  if (baseMan) {
    if (baseMan.module !== sourceMan.module || baseMan.digest_alg !== sourceMan.digest_alg) {
      throw new DeltaError('base_mismatch');
    }
  }
}

function dollarQuote(body) {
  let tag = `mrd_${randomBytes(8).toString('hex')}`;
  while (body.includes(`$${tag}$`)) tag = `mrd_${randomBytes(8).toString('hex')}`;
  return { tag, sql: `$${tag}$${body}$${tag}$` };
}

function outerDollar(stmt) {
  const open = /^\s*DO\s+(\$[A-Za-z0-9_]*\$)/.exec(stmt);
  if (!open) return null;
  const tag = open[1];
  const openTagStart = open.index + open[0].length - tag.length;
  const closeTagStart = stmt.lastIndexOf(tag);
  if (closeTagStart <= openTagStart) return null;
  const after = stmt.slice(closeTagStart + tag.length);
  if (!/^\s*;?\s*$/.test(after)) return null;
  return { tag, openTagStart, closeTagStart, after };
}

/**
 * The outer DO delimiter is not protected by an inner dollar quote: PostgreSQL
 * ends the outer string at the first copy of that same tag. Keep the body
 * bytes and move only the opening and closing tags when the body already
 * contains the template tag.
 */
export function sealOuterDollar(stmt) {
  const found = outerDollar(stmt);
  if (!found) return stmt;
  const { tag, openTagStart, closeTagStart, after } = found;
  const body = stmt.slice(openTagStart + tag.length, closeTagStart);
  if (!body.includes(tag)) return stmt;
  let name = `mrd_${randomBytes(8).toString('hex')}`;
  while (body.includes(`$${name}$`)) name = `mrd_${randomBytes(8).toString('hex')}`;
  const fresh = `$${name}$`;
  return stmt.slice(0, openTagStart) + fresh + body + fresh + after;
}

function stripSqlLiterals(sql) {
  let out = '';
  let i = 0;
  let dollar = null;
  let inStr = false;
  while (i < sql.length) {
    if (!inStr && !dollar && sql[i] === '$') {
      const m = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (m) {
        dollar = m[0];
        out += ' ';
        i += m[0].length;
        continue;
      }
    }
    if (dollar) {
      if (sql.startsWith(dollar, i)) {
        out += ' ';
        i += dollar.length;
        dollar = null;
        continue;
      }
      i += 1;
      continue;
    }
    if (!inStr && sql[i] === "'") {
      inStr = true;
      out += ' ';
      i += 1;
      continue;
    }
    if (inStr) {
      if (sql[i] === "'" && sql[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (sql[i] === "'") inStr = false;
      i += 1;
      continue;
    }
    out += sql[i];
    i += 1;
  }
  return out;
}

function visibleSql(stmt) {
  const found = outerDollar(stmt);
  if (!found) return stripSqlLiterals(stmt);
  const { tag, openTagStart, closeTagStart } = found;
  const body = stmt.slice(openTagStart + tag.length, closeTagStart);
  return stmt.slice(0, openTagStart) + stripSqlLiterals(body) + stmt.slice(closeTagStart);
}

function credArraySql() {
  return `ARRAY[${CREDENTIAL_COLUMNS.map((c) => lit(c)).join(',')}]::text[]`;
}

export function pgDigestExpr(textExpr, alg = 'sha256') {
  if (alg !== 'sha256') throw new DeltaError('bad_digest_alg');
  return `encode(sha256(convert_to((${textExpr}), 'UTF8')), 'hex')`;
}

function pgStripped(alias) {
  return `(to_jsonb(${alias}) - ${credArraySql()})`;
}

export function probeDigestAlg(psql) {
  const raw = psql.qscalar(
    "SELECT CASE WHEN to_regprocedure('sha256(bytea)') IS NULL THEN 'missing' ELSE 'sha256' END;",
  );
  if (raw !== 'sha256') throw new DeltaError('sha256_unavailable');
  return raw;
}

const WRITE_SQL =
  /\b(insert|update|delete|drop|alter|create|grant|revoke|truncate|copy|lock|call|load|replace|handler|rename|analyze|optimize|flush|outfile|dumpfile)\b/i;

export function splitSqlScript(sql) {
  const out = [];
  let cur = '';
  let i = 0;
  let dollar = null;
  let inStr = false;
  while (i < sql.length) {
    if (!inStr && !dollar && sql[i] === '$') {
      const m = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (m) {
        dollar = m[0];
        cur += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (dollar) {
      if (sql.startsWith(dollar, i)) {
        cur += dollar;
        i += dollar.length;
        dollar = null;
        continue;
      }
      cur += sql[i++];
      continue;
    }
    if (!inStr && sql[i] === "'") {
      inStr = true;
      cur += sql[i++];
      continue;
    }
    if (inStr) {
      if (sql[i] === "'" && sql[i + 1] === "'") {
        cur += "''";
        i += 2;
        continue;
      }
      if (sql[i] === "'") inStr = false;
      cur += sql[i++];
      continue;
    }
    if (sql[i] === ';') {
      const stmt = cur.trim();
      if (stmt) out.push(stmt);
      cur = '';
      i++;
      continue;
    }
    cur += sql[i++];
  }
  const tail = cur.trim();
  if (tail) out.push(tail);
  return out;
}

function pgExcludedStats(table, alg) {
  const rowDigest = pgDigestExpr('to_jsonb(t)::text', alg);
  const multiset = `coalesce((SELECT string_agg(row_digest, E'\\n' ORDER BY row_digest) FROM (SELECT ${rowDigest} AS row_digest FROM public.${qi(table)} t) s), '')`;
  return {
    countSql: `(SELECT count(*)::int FROM public.${qi(table)})`,
    digestSql: pgDigestExpr(multiset, alg),
  };
}

function pgMetaSql(alg) {
  const durable = PLANKA.required;
  const excluded = PLANKA.excluded;
  const all = [...durable, ...excluded];
  const rowUnion = durable
    .map(
      (table) => `
    SELECT ${lit(table)} AS table_name,
           t.id::text AS row_id,
           ${pgStripped('t')}::text AS row_text,
           ${pgDigestExpr('to_jsonb(t)::text', alg)} AS full_digest
    FROM public.${qi(table)} t`,
    )
    .join('\nUNION ALL\n');
  const excludedUnion = excluded
    .map((table) => {
      const stats = pgExcludedStats(table, alg);
      return `
    SELECT ${lit(table)} AS table_name,
           ${stats.countSql} AS n,
           ${stats.digestSql} AS digest`;
    })
    .join('\nUNION ALL\n');
  return `
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL timezone TO 'UTC';
SET LOCAL statement_timeout TO '120s';
DO $mrd_chk$
DECLARE
  extra text;
  missing text;
  badpk text;
  trigs text;
BEGIN
  SELECT string_agg(c.relname, ',' ORDER BY c.relname) INTO extra
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'r'
    AND c.relname <> ALL (${`ARRAY[${all.map(lit).join(',')}]::text[]`});
  IF extra IS NOT NULL THEN
    RAISE EXCEPTION 'unclassified_tables:%', extra USING ERRCODE = 'P0001';
  END IF;
  SELECT string_agg(x, ',' ORDER BY x) INTO missing
  FROM unnest(${`ARRAY[${all.map(lit).join(',')}]::text[]`}) AS x
  WHERE to_regclass('public.' || x) IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'missing_relation:%', missing USING ERRCODE = 'P0001';
  END IF;
  SELECT string_agg(c.relname, ',' ORDER BY c.relname) INTO badpk
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
  WHERE n.nspname = 'public' AND c.relkind = 'r'
    AND c.relname = ANY (${`ARRAY[${durable.map(lit).join(',')}]::text[]`})
    AND (i.indnkeyatts <> 1 OR a.attname <> 'id');
  IF badpk IS NOT NULL THEN
    RAISE EXCEPTION 'unsupported_pk:%', badpk USING ERRCODE = 'P0001';
  END IF;
  SELECT string_agg(c.relname || ':' || t.tgname, ',' ORDER BY c.relname, t.tgname) INTO trigs
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = ANY (${`ARRAY[${durable.map(lit).join(',')}]::text[]`})
    AND NOT t.tgisinternal;
  IF trigs IS NOT NULL THEN
    RAISE EXCEPTION 'trigger_fail_closed:%', trigs USING ERRCODE = 'P0001';
  END IF;
END
$mrd_chk$;
SELECT json_build_object(
  'digest_alg', ${lit(alg)},
  'columns', (
    SELECT coalesce(json_object_agg(table_name, cols), '{}'::json)
    FROM (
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
        WHERE n.nspname = 'public'
          AND c.relname = ANY (${`ARRAY[${durable.map(lit).join(',')}]::text[]`})
          AND a.attnum > 0 AND NOT a.attisdropped
      ) s GROUP BY table_name
    ) z
  ),
  'constraints', (
    SELECT coalesce(json_agg(x ORDER BY x->>'table', x->>'contype', x->>'cols'), '[]'::json)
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
        ) ELSE NULL END
      ) AS x
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_class ref ON ref.oid = con.confrelid
      WHERE n.nspname = 'public'
        AND c.relname = ANY (${`ARRAY[${durable.map(lit).join(',')}]::text[]`})
        AND con.contype IN ('p', 'f')
    ) s
  ),
  'excluded', (SELECT coalesce(json_agg(json_build_object('table', table_name, 'count', n, 'digest', digest) ORDER BY table_name), '[]'::json) FROM (${excludedUnion}) e),
  'rows', (SELECT coalesce(json_agg(json_build_object('table', table_name, 'id', row_id, 'row_text', row_text, 'full_digest', full_digest) ORDER BY table_name, row_id), '[]'::json) FROM (${rowUnion}) r)
);
COMMIT;
`;
}

export function parsePgUrl(urlString) {
  let u;
  try {
    u = new URL(urlString);
  } catch {
    throw new DeltaError('invalid_database_url');
  }
  if (!/^postgres(ql)?:$/i.test(u.protocol)) throw new DeltaError('invalid_database_url');
  const database = decodeURIComponent((u.pathname || '').replace(/^\//, ''));
  if (!IDENT.test(database) && !/^[A-Za-z0-9_-]+$/.test(database))
    throw new DeltaError('invalid_database_url');
  const env = {
    PGHOST: u.searchParams.get('host') || u.hostname || 'localhost',
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username || ''),
    PGDATABASE: database,
    PGCLIENTENCODING: 'UTF8',
  };
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  if (u.searchParams.get('sslmode')) env.PGSSLMODE = u.searchParams.get('sslmode');
  return env;
}

export function parseMysqlUrl(urlString) {
  let u;
  try {
    u = new URL(urlString);
  } catch {
    throw new DeltaError('invalid_database_url');
  }
  if (u.protocol !== 'mysql:') throw new DeltaError('invalid_database_url');
  const database = decodeURIComponent((u.pathname || '').replace(/^\//, ''));
  if (!database) throw new DeltaError('invalid_database_url');
  return {
    host: u.hostname || '127.0.0.1',
    port: u.port || '3306',
    user: decodeURIComponent(u.username || ''),
    password: decodeURIComponent(u.password || ''),
    database,
  };
}

function extractSqlstate(stderr) {
  const text = String(stderr || '');
  const named = text.match(
    /\b(unclassified_tables|missing_relation|unsupported_pk|unsupported_column_type|binary_column_unsupported|generated_column_unsupported|trigger_fail_closed|baseline_drift|preservation_failed|preservation_unproven|cas_conflict|afterimage_mismatch|afterimage_missing|schema_drift|evidence_truncated):([A-Za-z0-9_:,.-]+)/,
  );
  if (named) return `${named[1]}:${named[2]}`;
  const plain = text.match(
    /\b(unclassified_tables|missing_relation|unsupported_pk|unsupported_column_type|binary_column_unsupported|generated_column_unsupported|trigger_fail_closed|baseline_drift|preservation_failed|preservation_unproven|cas_conflict|afterimage_mismatch|afterimage_missing|schema_drift|evidence_truncated|full_row_digest_unavailable)\b/,
  );
  if (plain) return plain[1];
  const states = [...text.matchAll(/\b([0-9A-Z]{5})\b/g)]
    .map((match) => match[1])
    .filter((code) => /\d/.test(code));
  return states[0] || 'XXXXX';
}

export function makePsql(url, { readOnly = true } = {}) {
  const pgEnv = parsePgUrl(url);
  const baseEnv = {
    ...process.env,
    ...pgEnv,
    PGAPPNAME: TOOL,
    COLUMNS: '1048576',
    PGOPTIONS: [
      readOnly ? '-c default_transaction_read_only=on' : null,
      '-c TimeZone=UTC',
      '-c statement_timeout=120000',
    ]
      .filter(Boolean)
      .join(' '),
  };
  delete baseEnv.DATABASE_URL;
  delete baseEnv.PG_DATABASE_URL;
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  function runScript(sql, { phase = 'query' } = {}) {
    const r = spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-P', 'pager=off', '-tA'], {
      env: baseEnv,
      input: sql,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
    if (r.error && r.error.code === 'ENOENT')
      throw new DeltaError('database_client_unavailable', 'psql');
    if (r.status !== 0) {
      const code = extractSqlstate(`${r.stderr || ''}\n${r.stdout || ''}`);
      throw new DeltaError(
        code.startsWith('unclassified') || code.includes('_') ? code : 'sql_failed',
        code,
      );
    }
    return (r.stdout || '').trim();
  }
  function qscalar(sql) {
    const raw = runScript(sql.endsWith(';') ? sql : `${sql};`);
    const lines = raw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.length ? lines[lines.length - 1] : '';
  }
  return {
    runScript,
    qscalar,
    readOnly: !!readOnly,
    env: { PGHOST: pgEnv.PGHOST, PGPORT: pgEnv.PGPORT, PGDATABASE: pgEnv.PGDATABASE },
  };
}

function extractJsonText(raw) {
  const s = String(raw || '').trim();
  const start = s.search(/[{[]/);
  if (start < 0) return '';
  const open = s[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return '';
}

export function rowsFromPgPayload(payload) {
  const rowsByTable = {};
  for (const table of PLANKA.required) rowsByTable[table] = [];
  for (const row of payload.rows || []) {
    if (typeof row.id !== 'string') throw new DeltaError('id_not_text', row.table);
    if (/[eE]/.test(row.id)) throw new DeltaError('scientific_notation_refused');
    const record = redactReferenceRow('planka', 'postgres', {
      table: row.table,
      id: row.id,
      row_text: row.row_text,
      row_sha256: sha256(row.row_text),
      full_digest: row.full_digest,
      fks: attachFks(row.row_text, payload.constraints, row.table),
    });
    if (record.fks.some((fk) => fk.composite))
      throw new DeltaError('composite_fk_unsupported', row.table);
    rowsByTable[row.table].push(record);
  }
  for (const table of Object.keys(rowsByTable)) {
    rowsByTable[table].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  return rowsByTable;
}

export function bundleFromPgRaw(raw, { role, alg }) {
  const payload = JSON.parse(extractJsonText(raw) || 'null');
  if (!payload) throw new DeltaError('export_empty');
  const columns = payload.columns || {};
  const type_hashes = {};
  for (const table of PLANKA.required) type_hashes[table] = typeHash(columns[table] || []);
  const excluded_digests = {};
  for (const row of payload.excluded || []) {
    excluded_digests[row.table] = { alg, count: row.count, digest: row.digest };
  }
  return {
    module: 'planka',
    engine: 'postgres',
    role,
    captured_at: new Date().toISOString(),
    digest_alg: alg,
    schema: 'public',
    table_prefix: '',
    columns,
    constraints: payload.constraints || [],
    type_hashes,
    triggers_ok: true,
    excluded_digests,
    rows: rowsFromPgPayload(payload),
    physical_tables: Object.fromEntries(PLANKA.required.map((t) => [t, t])),
  };
}

export function exportPostgres(url, { role }) {
  const probe = makePsql(url, { readOnly: true });
  const alg = probeDigestAlg(probe);
  const psql = makePsql(url, { readOnly: true });
  const raw = psql.runScript(pgMetaSql(alg), { phase: 'export_snapshot' });
  return bundleFromPgRaw(raw, { role, alg });
}

function mysqlBin() {
  for (const bin of ['mysql', 'mariadb']) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (!r.error && r.status === 0) return bin;
  }
  return null;
}

export function makeMysql(url) {
  const cfg = parseMysqlUrl(url);
  const bin = mysqlBin();
  if (!bin) throw new DeltaError('database_client_unavailable', 'mysql');
  function runScript(sql) {
    const env = { ...process.env, MYSQL_PWD: cfg.password };
    delete env.DATABASE_URL;
    const r = spawnSync(
      bin,
      [
        '--protocol=TCP',
        '--batch',
        '--raw',
        '--skip-column-names',
        '--default-character-set=utf8mb4',
        '-h',
        cfg.host,
        '-P',
        String(cfg.port),
        '-u',
        cfg.user,
        cfg.database,
      ],
      { env, input: sql, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
    );
    if (r.status !== 0) {
      const text = `${r.stderr || ''}\n${r.stdout || ''}`;
      const constraint = text.match(/Check constraint '([A-Za-z0-9_]+)'/);
      if (constraint) throw new DeltaError(constraint[1]);
      const state = extractSqlstate(text);
      if (/^[0-9A-Z]{5}$/.test(state) && /\d/.test(state))
        throw new DeltaError('sql_failed', state);
      throw new DeltaError(state === 'ERROR' || state === 'XXXXX' ? 'sql_failed' : state);
    }
    return (r.stdout || '').trim();
  }
  return { runScript, database: cfg.database };
}

export function columnSignature(cols) {
  return cols.map((c) => `${c.name}:${c.type}:${c.ordinal}:${c.not_null ? 1 : 0}`).join(',');
}

export function mysqlCanonicalExpr(columns) {
  const parts = columns.map((c) => {
    const name = c.name;
    if (!IDENT.test(name)) throw new DeltaError('unsafe_identifier');
    const key = `JSON_QUOTE(${lit(name)})`;
    if (credentialSet().has(name)) return `CONCAT(${key}, ':null')`;
    if (c.logical_table === 'settings' && name === 'value') {
      return `IF(${bt('key')} REGEXP ${lit(SETTINGS_SECRET_KEY)}, CONCAT(${key}, ':null'), CONCAT(${key}, ':', IF(${bt(name)} IS NULL, 'null', JSON_QUOTE(CAST(${bt(name)} AS CHAR)))))`;
    }
    return `CONCAT(${key}, ':', IF(${bt(name)} IS NULL, 'null', JSON_QUOTE(CAST(${bt(name)} AS CHAR))))`;
  });
  return `CONCAT('{', ${parts.join(", ',', ")}, '}')`;
}

export function mysqlFullDigestExpr(columns) {
  const parts = columns.map((c) => {
    if (!IDENT.test(c.name)) throw new DeltaError('unsafe_identifier');
    return `IF(${bt(c.name)} IS NULL, '<NULL>', CONCAT('v', CAST(${bt(c.name)} AS CHAR)))`;
  });
  return `SHA2(CONCAT_WS(CHAR(31), ${parts.join(', ')}), 256)`;
}

function booksLogicalSuffix(physical, known) {
  let best = '';
  for (const logical of known) {
    if ((physical === logical || physical.endsWith(logical)) && logical.length > best.length)
      best = logical;
  }
  return best;
}

export function classifyBooksTables(physicalNames) {
  const names = [...new Set(physicalNames)].sort();
  const known = [...BOOKS.durable, ...BOOKS.excluded];
  const companyTables = names.filter((name) => booksLogicalSuffix(name, known) === 'companies');
  if (companyTables.length !== 1)
    throw new DeltaError('ambiguous_prefix', String(companyTables.length));
  const physicalCompanies = companyTables[0];
  const prefix = physicalCompanies.slice(0, physicalCompanies.length - 'companies'.length);
  if (prefix && !/^[A-Za-z0-9_]+$/.test(prefix)) throw new DeltaError('unsafe_identifier');
  const knownSet = new Set(known);
  const unclassified = [];
  const present = {};
  for (const physical of names) {
    if (!physical.startsWith(prefix)) {
      unclassified.push(physical);
      continue;
    }
    const logical = physical.slice(prefix.length);
    if (!knownSet.has(logical)) unclassified.push(physical);
    else present[logical] = physical;
  }
  if (unclassified.length)
    throw new DeltaError('unclassified_tables', unclassified.sort().join(','));
  for (const req of BOOKS.required) {
    if (!present[req]) throw new DeltaError('missing_relation', req);
  }
  return { prefix, present };
}

export function booksCatalogSelects() {
  return [
    "SELECT CONCAT('TABLE\\t', table_name) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name;",
    "SELECT CONCAT_WS('\\t', 'COLUMN', table_name, column_name, data_type, ordinal_position, IF(is_nullable='NO','1','0'), IFNULL(extra,''), column_type) FROM information_schema.columns WHERE table_schema = DATABASE() ORDER BY table_name, ordinal_position;",
    "SELECT CONCAT('PK\\t', table_name, '\\t', column_name, '\\t', seq_in_index) FROM information_schema.statistics WHERE table_schema = DATABASE() AND index_name = 'PRIMARY' ORDER BY table_name, seq_in_index;",
    "SELECT CONCAT('FK\\t', k.table_name, '\\t', k.column_name, '\\t', k.referenced_table_name, '\\t', k.referenced_column_name, '\\t', k.ordinal_position) FROM information_schema.key_column_usage k WHERE k.table_schema = DATABASE() AND k.referenced_table_name IS NOT NULL ORDER BY k.table_name, k.constraint_name, k.ordinal_position;",
    "SELECT CONCAT('TRIGGER\\t', event_object_table, '\\t', trigger_name) FROM information_schema.triggers WHERE trigger_schema = DATABASE() ORDER BY 1;",
    "SELECT CONCAT('WARN\\t', @@warning_count);",
  ];
}

function booksCatalogSql() {
  return `SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
START TRANSACTION READ ONLY;
${booksCatalogSelects().join('\n')}
COMMIT;
`;
}

function parseBooksCatalog(raw) {
  const tables = [];
  const columns = {};
  const pks = {};
  const fks = [];
  const triggers = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const p = line.split('\t');
    if (p[0] === 'TABLE') tables.push(p[1]);
    else if (p[0] === 'COLUMN') {
      const rec = {
        name: p[2],
        type: p[3],
        ordinal: Number(p[4]),
        not_null: p[5] === '1',
        generated: mysqlColumnGenerated(p[6] || ''),
        column_type: p[7] || p[3],
      };
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      (columns[p[1]] ||= []).push(rec);
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    } else if (p[0] === 'PK') (pks[p[1]] ||= []).push(p[2]);
    else if (p[0] === 'FK')
      fks.push({ table: p[1], column: p[2], ref_table: p[3], ref_column: p[4], ord: Number(p[5]) });
    else if (p[0] === 'TRIGGER') triggers.push({ table: p[1], name: p[2] });
  }
  return { tables, columns, pks, fks, triggers };
}

export function mysqlColumnGenerated(extra) {
  return /virtual generated|stored generated/i.test(String(extra || '')) ? 's' : '';
}

export function assertBooksPrimaryKey(logical, pk) {
  const cols = pk || [];
  if (BOOKS.excluded.includes(logical)) {
    const expected = BOOKS_OPAQUE_PK[logical];
    if (expected && cols.join(',') !== expected.join(','))
      throw new DeltaError('unsupported_pk', logical);
    return;
  }
  if (cols.length !== 1 || cols[0] !== 'id') throw new DeltaError('unsupported_pk', logical);
}

function assertOpaqueForeignKeys(logical, physical, fks, present) {
  for (const fk of BOOKS_OPAQUE_FK[logical] || []) {
    const refPhysical = present[fk.ref];
    if (!refPhysical) throw new DeltaError('missing_relation', fk.ref);
    const found = fks.some(
      (row) =>
        row.table === physical &&
        row.column === fk.column &&
        row.ref_table === refPhysical &&
        row.ref_column === fk.refColumn,
    );
    if (!found) throw new DeltaError('schema_drift', logical);
  }
}

export function assertBooksColumn(logical, col) {
  if (!col || !IDENT.test(col.name || '')) throw new DeltaError('unsafe_identifier', logical);
  if (col.generated) throw new DeltaError('generated_column_unsupported', logical);
  const type = String(col.type || '');
  const full = String(col.column_type || type);
  if (/blob|binary|bit|geometry|point/i.test(type) || /blob|binary/i.test(full)) {
    throw new DeltaError('binary_column_unsupported', logical);
  }
  if (!MYSQL_TYPE_OK.test(type)) throw new DeltaError('unsupported_column_type', logical);
}

export function mysqlJsonValue(column) {
  if (!IDENT.test(column)) throw new DeltaError('unsafe_identifier');
  const path = `JSON_EXTRACT(@row, CONCAT('$.', ${lit(column)}))`;
  return `CASE JSON_TYPE(${path}) WHEN 'NULL' THEN NULL WHEN 'STRING' THEN JSON_UNQUOTE(${path}) ELSE NULL END`;
}

export function mysqlJsonGuard(column, notNull) {
  if (!IDENT.test(column)) throw new DeltaError('unsafe_identifier');
  const path = `JSON_EXTRACT(@row, CONCAT('$.', ${lit(column)}))`;
  if (notNull) return `JSON_TYPE(${path}) = 'STRING'`;
  return `(${path} IS NULL OR JSON_TYPE(${path}) IN ('NULL','STRING'))`;
}

export function booksExportSelects(classification, catalog) {
  const statements = [];
  for (const [logical, physical] of Object.entries(classification.present)) {
    const cols = catalog.columns[physical] || [];
    if (!cols.length) throw new DeltaError('missing_relation', logical);
    for (const col of cols) assertBooksColumn(logical, col);
    const pk = catalog.pks[physical] || [];
    assertBooksPrimaryKey(logical, pk);
    assertOpaqueForeignKeys(logical, physical, catalog.fks, classification.present);
    statements.push(`SELECT 'COUNT', ${lit(logical)}, COUNT(*) FROM ${bt(physical)};`);
    statements.push("SELECT 'WARN', @@warning_count;");
    if (BOOKS.excluded.includes(logical)) {
      const digest = mysqlFullDigestExpr(cols);
      statements.push(`SELECT 'EXCL', ${lit(logical)}, ${digest} FROM ${bt(physical)};`);
      statements.push("SELECT 'WARN', @@warning_count;");
      continue;
    }
    statements.push(
      `SELECT 'SIG', ${lit(logical)}, column_name, data_type, ordinal_position, IF(is_nullable='NO','1','0'), IFNULL(extra,'') FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ${lit(physical)} ORDER BY ordinal_position;`,
    );
    const canon = mysqlCanonicalExpr(cols.map((c) => ({ ...c, logical_table: logical })));
    const digest = mysqlFullDigestExpr(cols);
    const sensitive =
      logical === 'settings' ? `IF(${bt('key')} REGEXP ${lit(SETTINGS_SECRET_KEY)}, 1, 0)` : '0';
    statements.push(
      `SELECT 'ROW', ${lit(logical)}, CAST(${bt('id')} AS CHAR), ${canon}, ${digest}, ${sensitive} FROM ${bt(physical)};`,
    );
    statements.push("SELECT 'WARN', @@warning_count;");
  }
  if (!statements.length) statements.push("SELECT 'NONE', '', '', '', '', 0;");
  statements.push("SELECT 'WARN', @@warning_count;");
  return statements;
}

export function booksExportSql(classification, catalog) {
  return `SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
START TRANSACTION READ ONLY;
${booksExportSelects(classification, catalog).join('\n')}
COMMIT;
`;
}

// biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
function writableMysqlColumns(cols) {
  return cols.filter((c) => !credentialSet().has(c.name) && !c.primary);
}

export function assertSqlSafe(statements) {
  const forbidden =
    /^(delete|drop|truncate|alter|grant|revoke|copy|call|load|into\s+outfile|create\s+(database|table|user)|replace)\b/i;
  for (const stmt of statements) {
    const visible = visibleSql(stmt).trim().replace(/^\(*/, '');
    if (forbidden.test(visible)) throw new DeltaError('unsafe_sql');
    if (
      /\b(delete|truncate|drop\s+table|outfile|dumpfile)\b/i.test(visible) &&
      !/not exists/i.test(visible)
    ) {
      throw new DeltaError('unsafe_sql');
    }
  }
}

function pgApplyStatements({ alg, plan, sourceByKey, targetByKey, columns }) {
  const durable = PLANKA.required;
  const excluded = PLANKA.excluded;
  const all = [...durable, ...excluded];
  const stmts = [];
  stmts.push('BEGIN;');
  stmts.push("SET LOCAL timezone TO 'UTC';");
  stmts.push("SET LOCAL lock_timeout TO '15s';");
  stmts.push("SET LOCAL statement_timeout TO '120s';");
  if (!plan.dry_run) {
    stmts.push(
      `LOCK TABLE ${all.map((t) => `public.${qi(t)}`).join(', ')} IN SHARE ROW EXCLUSIVE MODE;`,
    );
  }
  stmts.push(`
DO $guard$
DECLARE trigs text;
BEGIN
  SELECT string_agg(c.relname || ':' || t.tgname, ',' ORDER BY c.relname, t.tgname) INTO trigs
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = ANY (ARRAY[${durable.map(lit).join(',')}]::text[])
    AND NOT t.tgisinternal;
  IF trigs IS NOT NULL THEN
    RAISE EXCEPTION 'trigger_fail_closed:%', trigs USING ERRCODE = 'P0001';
  END IF;
END
$guard$;`);

  const expected = [];
  for (const [, row] of targetByKey)
    expected.push({ table: row.table, id: row.id, digest: row.full_digest });
  const values = expected.length
    ? expected.map((e) => `(${lit(e.table)}, ${lit(e.id)}, ${lit(e.digest)})`).join(',')
    : "('__none__','','')";
  const writeIds = (plan.ops || [])
    .filter((op) => op.op === 'insert' || op.op === 'update' || op.op === 'defer_update')
    .map((op) => `(${lit(op.table)}, ${lit(op.id)})`);
  const writeValues = writeIds.length ? writeIds.join(',') : "('__none__','')";
  const nowUnion = durable
    .map(
      (table) => `
    SELECT ${lit(table)} AS table_name, t.id::text AS row_id, ${pgDigestExpr('to_jsonb(t)::text', alg)} AS full_digest
    FROM public.${qi(table)} t`,
    )
    .join('\nUNION ALL\n');
  stmts.push(`
DO $base$
DECLARE drift int;
BEGIN
  CREATE TEMP TABLE mrd_expect (table_name text, row_id text, full_digest text) ON COMMIT DROP;
  INSERT INTO mrd_expect VALUES ${values};
  CREATE TEMP TABLE mrd_write (table_name text, row_id text) ON COMMIT DROP;
  INSERT INTO mrd_write VALUES ${writeValues};
  CREATE TEMP TABLE mrd_now ON COMMIT DROP AS ${nowUnion};
  -- Planned inserts/updates may already match the desired image on replay.
  -- Every other durable row must still match the baseline full digest.
  SELECT count(*) INTO drift FROM mrd_now n
  WHERE NOT EXISTS (
    SELECT 1 FROM mrd_expect e
    WHERE e.table_name = n.table_name AND e.row_id = n.row_id AND e.full_digest = n.full_digest
  )
  AND NOT EXISTS (
    SELECT 1 FROM mrd_write w WHERE w.table_name = n.table_name AND w.row_id = n.row_id
  );
  IF drift <> 0 THEN RAISE EXCEPTION 'baseline_drift' USING ERRCODE = 'P0001'; END IF;
  SELECT count(*) INTO drift FROM mrd_expect e
  WHERE e.table_name <> '__none__'
  AND NOT EXISTS (
    SELECT 1 FROM mrd_now n
    WHERE n.table_name = e.table_name AND n.row_id = e.row_id AND n.full_digest = e.full_digest
  )
  AND NOT EXISTS (
    SELECT 1 FROM mrd_write w WHERE w.table_name = e.table_name AND w.row_id = e.row_id
  );
  IF drift <> 0 THEN RAISE EXCEPTION 'baseline_drift' USING ERRCODE = 'P0001'; END IF;
END
$base$;`);

  for (const [table, info] of Object.entries(plan.excluded_digests || {})) {
    const stats = pgExcludedStats(table, alg);
    stmts.push(`
DO $ex_${table}$
DECLARE got text; n int;
BEGIN
  SELECT ${stats.countSql}, ${stats.digestSql} INTO n, got;
  IF n IS DISTINCT FROM ${Number(info.count)} OR got IS DISTINCT FROM ${lit(info.digest)} THEN
    RAISE EXCEPTION 'baseline_drift' USING ERRCODE = 'P0001';
  END IF;
END
$ex_${table}$;`);
  }

  stmts.push(
    'CREATE TEMP TABLE mrd_status (ord int, table_name text, row_id text, status text) ON COMMIT DROP;',
  );
  if (plan.dry_run) {
    let ord = 0;
    for (const op of plan.ops) {
      if (!['insert', 'update', 'defer_update', 'noop', 'preserve'].includes(op.op)) continue;
      ord += 1;
      if (op.op === 'preserve' || op.op === 'noop' || op.op === 'defer_update') {
        const status = op.op === 'defer_update' ? 'would_update' : op.op;
        stmts.push(
          `INSERT INTO mrd_status VALUES (${ord}, ${lit(op.table)}, ${lit(op.id)}, ${lit(status)});`,
        );
        continue;
      }
      const text = sourceByKey.get(rowKey(op.table, op.id));
      if (text == null) throw new DeltaError('missing_desired_row', op.table);
      const base = targetByKey.get(rowKey(op.table, op.id));
      const q = dollarQuote(text);
      const baseSql = base ? `${dollarQuote(base.row_text).sql}::jsonb` : 'NULL::jsonb';
      const want = op.op === 'insert' ? 'would_insert' : 'would_update';
      const absentOk = op.op === 'insert' ? 'dst IS NULL' : 'FALSE';
      stmts.push(`
DO $dry_${ord}$
DECLARE dst jsonb; src jsonb := ${q.sql}::jsonb; base jsonb := ${baseSql};
BEGIN
  SELECT ${pgStripped('t')} INTO dst FROM public.${qi(op.table)} t WHERE t.id::text = ${lit(op.id)};
  IF dst IS NOT DISTINCT FROM src THEN
    INSERT INTO mrd_status VALUES (${ord}, ${lit(op.table)}, ${lit(op.id)}, 'replay_noop');
  ELSIF ${absentOk} OR dst IS NOT DISTINCT FROM base THEN
    INSERT INTO mrd_status VALUES (${ord}, ${lit(op.table)}, ${lit(op.id)}, ${lit(want)});
  ELSE
    RAISE EXCEPTION 'cas_conflict' USING ERRCODE = 'P0001';
  END IF;
END
$dry_${ord}$;`);
    }
    stmts.push(
      "SELECT coalesce(json_agg(json_build_object('ord', ord, 'table', table_name, 'id', row_id, 'status', status) ORDER BY ord), '[]'::json) FROM mrd_status;",
    );
    stmts.push('COMMIT;');
    return stmts;
  }

  let ord = 0;
  const writeOps = plan.ops.filter(
    (op) => op.op === 'insert' || op.op === 'update' || op.op === 'defer_update',
  );
  for (const op of writeOps) {
    ord += 1;
    const key = rowKey(op.table, op.id) + (op.op === 'defer_update' ? '\0defer' : '');
    const text = sourceByKey.get(key);
    if (text == null) throw new DeltaError('missing_desired_row', op.table);
    const cols = (columns[op.table] || []).filter(
      (c) =>
        !c.generated && !credentialSet().has(c.name) && (op.op === 'insert' || c.name !== 'id'),
    );
    if (!cols.length) throw new DeltaError('no_writable_columns', op.table);
    const q = dollarQuote(text);
    const colList = cols.map((c) => qi(c.name)).join(', ');
    const selectList = cols.map((c) => `r.${qi(c.name)}`).join(', ');
    if (op.op === 'insert') {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      const finalText = sourceByKey.get(rowKey(op.table, op.id) + '\0defer');
      const finalSql = finalText ? `${dollarQuote(finalText).sql}::jsonb` : 'NULL::jsonb';
      stmts.push(`
DO $ins_${ord}$
DECLARE
  src jsonb := ${q.sql}::jsonb;
  final jsonb := ${finalSql};
  dst jsonb;
  n int := 0;
BEGIN
  SELECT ${pgStripped('t')} INTO dst FROM public.${qi(op.table)} t WHERE t.id::text = ${lit(op.id)};
  IF dst IS NULL THEN
    INSERT INTO public.${qi(op.table)} (${colList})
    SELECT ${selectList}
    FROM jsonb_populate_record(NULL::public.${qi(op.table)}, src) AS r
    WHERE NOT EXISTS (SELECT 1 FROM public.${qi(op.table)} e WHERE e.id::text = ${lit(op.id)});
    GET DIAGNOSTICS n = ROW_COUNT;
    SELECT ${pgStripped('t')} INTO dst FROM public.${qi(op.table)} t WHERE t.id::text = ${lit(op.id)};
    IF dst IS NULL THEN RAISE EXCEPTION 'afterimage_missing' USING ERRCODE = 'P0001'; END IF;
    IF dst IS DISTINCT FROM src THEN RAISE EXCEPTION 'afterimage_mismatch' USING ERRCODE = 'P0001'; END IF;
    INSERT INTO mrd_status VALUES (${ord}, ${lit(op.table)}, ${lit(op.id)}, 'inserted');
  ELSIF dst IS NOT DISTINCT FROM src OR (final IS NOT NULL AND dst IS NOT DISTINCT FROM final) THEN
    INSERT INTO mrd_status VALUES (${ord}, ${lit(op.table)}, ${lit(op.id)}, 'replay_noop');
  ELSE
    RAISE EXCEPTION 'afterimage_mismatch' USING ERRCODE = 'P0001';
  END IF;
END
$ins_${ord}$;`);
    } else {
      const baseText =
        op.op === 'defer_update'
          ? sourceByKey.get(rowKey(op.table, op.id))
          : targetByKey.get(rowKey(op.table, op.id))?.row_text;
      if (baseText == null) throw new DeltaError('missing_baseline', op.table);
      const baseQuote = dollarQuote(baseText);
      stmts.push(`
DO $upd_${ord}$
DECLARE
  src jsonb := ${q.sql}::jsonb;
  base jsonb := ${baseQuote.sql}::jsonb;
  dst jsonb;
  n int;
BEGIN
  SELECT ${pgStripped('t')} INTO dst FROM public.${qi(op.table)} t WHERE t.id::text = ${lit(op.id)};
  IF dst IS NULL THEN RAISE EXCEPTION 'afterimage_missing' USING ERRCODE = 'P0001'; END IF;
  IF dst IS NOT DISTINCT FROM src THEN
    INSERT INTO mrd_status VALUES (${ord}, ${lit(op.table)}, ${lit(op.id)}, 'replay_noop');
  ELSE
    UPDATE public.${qi(op.table)} AS t
       SET ${cols.map((c) => `${qi(c.name)} = r.${qi(c.name)}`).join(', ')}
      FROM jsonb_populate_record(NULL::public.${qi(op.table)}, src) AS r
     WHERE t.id::text = ${lit(op.id)}
       AND ${pgStripped('t')} IS NOT DISTINCT FROM base;
    GET DIAGNOSTICS n = ROW_COUNT;
    SELECT ${pgStripped('t')} INTO dst FROM public.${qi(op.table)} t WHERE t.id::text = ${lit(op.id)};
    IF n <> 1 OR dst IS DISTINCT FROM src THEN
      RAISE EXCEPTION 'cas_conflict' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO mrd_status VALUES (${ord}, ${lit(op.table)}, ${lit(op.id)}, 'updated');
  END IF;
END
$upd_${ord}$;`);
    }
  }

  stmts.push(`
DO $preserve$
DECLARE drift int;
BEGIN
  CREATE TEMP TABLE mrd_after ON COMMIT DROP AS ${nowUnion};
  SELECT count(*) INTO drift FROM (
    SELECT table_name, row_id, full_digest FROM mrd_now
    EXCEPT
    SELECT table_name, row_id, full_digest FROM mrd_after
  ) d
  WHERE (table_name, row_id) NOT IN (SELECT table_name, row_id FROM mrd_status WHERE status IN ('inserted', 'updated'));
  IF drift <> 0 THEN RAISE EXCEPTION 'preservation_failed' USING ERRCODE = 'P0001'; END IF;
  SELECT count(*) INTO drift FROM (
    SELECT table_name, row_id, full_digest FROM mrd_after
    EXCEPT
    SELECT table_name, row_id, full_digest FROM mrd_now
  ) d
  WHERE (table_name, row_id) NOT IN (SELECT table_name, row_id FROM mrd_status WHERE status IN ('inserted', 'updated'));
  IF drift <> 0 THEN RAISE EXCEPTION 'preservation_failed' USING ERRCODE = 'P0001'; END IF;
END
$preserve$;`);
  for (const [table, info] of Object.entries(plan.excluded_digests || {})) {
    const stats = pgExcludedStats(table, alg);
    stmts.push(`
DO $ex2_${table}$
DECLARE got text; n int;
BEGIN
  SELECT ${stats.countSql}, ${stats.digestSql} INTO n, got;
  IF n IS DISTINCT FROM ${Number(info.count)} OR got IS DISTINCT FROM ${lit(info.digest)} THEN
    RAISE EXCEPTION 'preservation_failed' USING ERRCODE = 'P0001';
  END IF;
END
$ex2_${table}$;`);
  }
  stmts.push(
    "SELECT coalesce(json_agg(json_build_object('ord', ord, 'table', table_name, 'id', row_id, 'status', status) ORDER BY ord), '[]'::json) FROM mrd_status;",
  );
  stmts.push('COMMIT;');
  return stmts;
}

export function buildPgApplyScript(args) {
  const stmts = pgApplyStatements(args).map(sealOuterDollar);
  assertSqlSafe(stmts);
  return stmts.join('\n');
}

export function replayDesired({
  moduleName,
  engine,
  sourceRows,
  targetRows,
  baseRows,
  resolutions,
  identityMap,
  columns,
  plan,
}) {
  const again = planMerge({
    moduleName,
    engine,
    sourceRows,
    targetRows,
    baseRows,
    resolutions,
    identityMap,
    columns,
    excludedDigests: plan.excluded_digests,
  });
  if (again.plan.plan_sha256 !== plan.plan_sha256) throw new DeltaError('plan_replay_mismatch');
  const map = new Map();
  for (const op of again.orderedInserts?.order || []) {
    if (op.row_text) map.set(rowKey(op.table, op.id), op.row_text);
  }
  for (const op of again.preliminary) {
    if (op.op === 'update' && op.row_text) map.set(rowKey(op.table, op.id), op.row_text);
  }
  for (const op of again.deferred || []) {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    if (op.row_text) map.set(rowKey(op.table, op.id) + '\0defer', op.row_text);
  }
  return map;
}

function receiptFromStatuses(plan, statuses, { dryRun, preservationOk = false }) {
  const counts = {
    inserted: statuses.filter((s) => s.status === 'inserted').length,
    updated: statuses.filter((s) => s.status === 'updated').length,
    would_insert: statuses.filter((s) => s.status === 'would_insert').length,
    would_update: statuses.filter((s) => s.status === 'would_update').length,
    replay_noop: statuses.filter((s) => s.status === 'replay_noop').length,
    preserve: plan.counts.preserve,
    noop: plan.counts.noop,
  };
  return {
    tool: TOOL,
    tool_version: TOOL_VERSION,
    kind: dryRun ? 'apply-dry-run' : 'apply',
    module: plan.module,
    ok: true,
    dry_run: dryRun,
    preservation_ok: preservationOk === true,
    zero_insert_replay:
      preservationOk === true && !dryRun && counts.inserted === 0 && counts.updated === 0,
    counts,
    results: statuses,
  };
}

function writeReceipt(path, receipt) {
  if (!path) return;
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  writeFileSync(path, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  chmodPrivate(path);
}

function summary(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function loadResolutions(path) {
  if (!path) return [];
  const body = JSON.parse(readFileSync(path, 'utf8'));
  if (body.tool && body.tool !== TOOL) throw new DeltaError('resolution_tool_mismatch');
  return body.resolutions || body;
}

function loadIdentityMap(path) {
  if (!path) return [];
  const body = JSON.parse(readFileSync(path, 'utf8'));
  if (body.tool && body.tool !== TOOL) throw new DeltaError('identity_tool_mismatch');
  const mappings = body.mappings || body;
  if (!Array.isArray(mappings)) throw new DeltaError('bad_identity_map');
  return mappings;
}

function cmdExport(args) {
  const moduleName = args.module || die(new DeltaError('module_required'));
  const role = args.role || 'source';
  if (role !== 'source' && role !== 'target' && role !== 'base') die(new DeltaError('bad_role'));
  const out = resolve(args.out || '');
  if (!args.out) die(new DeltaError('out_required'));
  const spec = moduleSpec(moduleName);
  let bundle;
  if (spec.engine === 'postgres') {
    const url = process.env[args['pg-url-env'] || 'DATABASE_URL'] || process.env.PG_DATABASE_URL;
    if (!url) die(new DeltaError('missing_database_url'));
    bundle = exportPostgres(url, { role });
  } else {
    bundle = exportBooks(args, role);
  }
  const manifest = writeBundle(out, bundle);
  summary({
    tool: TOOL,
    kind: 'snapshot',
    module: moduleName,
    role,
    out,
    digest_alg: bundle.digest_alg,
    counts: manifest.counts,
    excluded: manifest.excluded_digests,
    triggers_ok: true,
  });
}

function assertNoWarnings(raw, detail) {
  if (
    String(raw || '')
      .split('\n')
      .some((line) => line.startsWith('WARN\t') && line !== 'WARN\t0')
  ) {
    throw new DeltaError('evidence_truncated', detail);
  }
}

function prepareBooksExport(catalogRaw) {
  assertNoWarnings(catalogRaw, 'catalog_warning');
  const catalog = parseBooksCatalog(catalogRaw);
  const classification = classifyBooksTables(catalog.tables);
  const presentPhysical = new Set(Object.values(classification.present));
  const badTrig = catalog.triggers.filter((t) => presentPhysical.has(t.table));
  if (badTrig.length)
    throw new DeltaError(
      'trigger_fail_closed',
      badTrig.map((t) => `${t.table}:${t.name}`).join(','),
    );
  const logicalColumns = {};
  const signatures = {};
  const type_hashes = {};
  const physical_tables = {};
  for (const [logical, physical] of Object.entries(classification.present)) {
    const cols = catalog.columns[physical] || [];
    for (const col of cols) assertBooksColumn(logical, col);
    logicalColumns[logical] = cols;
    signatures[logical] = columnSignature(cols);
    type_hashes[logical] = typeHash(
      cols.map((c) => ({
        name: c.name,
        type: c.type,
        generated: c.generated || '',
        not_null: c.not_null,
      })),
    );
    physical_tables[logical] = physical;
    const pk = catalog.pks[physical] || [];
    assertBooksPrimaryKey(logical, pk);
    assertOpaqueForeignKeys(logical, physical, catalog.fks, classification.present);
  }
  return { catalog, classification, logicalColumns, signatures, type_hashes, physical_tables };
}

function finishBooksExport(prepared, raw, role) {
  const { catalog, classification, logicalColumns, signatures, type_hashes, physical_tables } =
    prepared;
  const sigs = {};
  const excl = {};
  const counts = {};
  const rowLines = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const p = line.split('\t');
    if (p[0] === 'WARN') {
      if (Number(p[1]) !== 0) throw new DeltaError('evidence_truncated', 'warning_count');
    } else if (p[0] === 'COUNT') counts[p[1]] = Number(p[2]);
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    else if (p[0] === 'SIG') (sigs[p[1]] ||= []).push(p.slice(2));
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    else if (p[0] === 'EXCL') (excl[p[1]] ||= []).push(p[2]);
    else if (p[0] === 'ROW') rowLines.push(p);
    else if (p[0] === 'NONE') continue;
    else throw new DeltaError('export_unreadable');
  }
  for (const [logical, n] of Object.entries(counts)) {
    const seen = BOOKS.excluded.includes(logical)
      ? (excl[logical] || []).length
      : rowLines.filter((p) => p[1] === logical).length;
    if (seen !== n) throw new DeltaError('evidence_truncated', logical);
    if (!BOOKS.excluded.includes(logical)) {
      const got = (sigs[logical] || []).map((c) => `${c[0]}:${c[1]}:${c[2]}:${c[3]}`).join(',');
      if (got !== signatures[logical]) throw new DeltaError('schema_drift', logical);
    }
  }
  const excluded_digests = {};
  for (const logical of Object.keys(counts)) {
    if (!BOOKS.excluded.includes(logical)) continue;
    const row_hashes = [...(excl[logical] || [])].sort();
    const pk = catalog.pks[classification.present[logical]] || [];
    const singleId = pk.length === 1 && pk[0] === 'id';
    excluded_digests[logical] = {
      alg: 'sha256',
      count: row_hashes.length,
      digest: sha256(row_hashes.join('\n')),
      row_hashes,
      preservation: 'opaque_multiset',
      reason: BOOKS_OPAQUE_REASON[logical] || 'runtime_not_copied',
      copies_rows: false,
      limitation: singleId ? 'rows_not_copied' : 'full_row_multiset_no_row_identity',
    };
  }
  const durableRows = {};
  for (const logical of Object.keys(logicalColumns)) {
    if (!BOOKS.excluded.includes(logical)) durableRows[logical] = [];
  }
  const constraints = [];
  for (const fk of catalog.fks) {
    const logical = Object.entries(classification.present).find(
      ([, physical]) => physical === fk.table,
    )?.[0];
    const ref =
      Object.entries(classification.present).find(
        ([, physical]) => physical === fk.ref_table,
      )?.[0] || fk.ref_table;
    if (!logical || BOOKS.excluded.includes(logical)) continue;
    constraints.push({
      table: logical,
      contype: 'f',
      cols: [fk.column],
      ref_table: ref,
      ref_cols: [fk.ref_column],
    });
  }
  for (const p of rowLines) {
    const [, logical, id, rowText, fullDigest, sensitive] = p;
    if (!durableRows[logical]) throw new DeltaError('export_unreadable', logical);
    const record = {
      table: logical,
      id,
      row_text: rowText,
      row_sha256: sha256(rowText),
      full_digest: fullDigest,
      fks: sensitive === '1' ? [] : attachFks(rowText, constraints, logical),
      ...(sensitive === '1' ? { sensitive: true } : {}),
    };
    durableRows[logical].push(redactReferenceRow('books', 'mysql', record));
  }
  return {
    module: 'books',
    engine: 'mysql',
    role,
    captured_at: new Date().toISOString(),
    digest_alg: 'sha256',
    schema: null,
    table_prefix: classification.prefix,
    columns: Object.fromEntries(
      Object.entries(logicalColumns).map(([k, cols]) => [
        k,
        cols.map((c) => ({
          name: c.name,
          type: c.type,
          ordinal: c.ordinal,
          generated: c.generated || '',
          not_null: c.not_null,
          column_type: c.column_type || c.type,
        })),
      ]),
    ),
    constraints,
    type_hashes,
    triggers_ok: true,
    excluded_digests,
    rows: durableRows,
    physical_tables,
  };
}

function exportBooks(args, role) {
  const url =
    process.env[args['mysql-url-env'] || 'BOOKS_DATABASE_URL'] ||
    process.env.MODULE_DELTA_MYSQL_URL;
  if (!url) throw new DeltaError('missing_database_url');
  const db = makeMysql(url);
  const prepared = prepareBooksExport(db.runScript(booksCatalogSql()));
  const raw = db.runScript(booksExportSql(prepared.classification, prepared.catalog));
  return finishBooksExport(prepared, raw, role);
}

function cmdPlan(args) {
  const moduleName = args.module;
  if (!moduleName) die(new DeltaError('module_required'));
  if (!args.source || !args.target || !args.out) die(new DeltaError('plan_args_required'));
  const spec = moduleSpec(moduleName);
  const source = loadBundle(args.source);
  const target = loadBundle(args.target);
  const base = args.base ? loadBundle(args.base) : null;
  assertBundlesCompatible(source.manifest, target.manifest, base?.manifest || null);
  if (!source.manifest.triggers_ok || !target.manifest.triggers_ok)
    throw new DeltaError('trigger_fail_closed');
  const resolutions = loadResolutions(args.resolutions);
  const identityMap = loadIdentityMap(args['identity-map']);
  const merged = planMerge({
    moduleName,
    engine: spec.engine,
    sourceRows: source.rows,
    targetRows: target.rows,
    baseRows: base ? base.rows : null,
    resolutions,
    identityMap,
    columns: source.manifest.columns,
    excludedDigests: target.manifest.excluded_digests,
  });
  const out = resolve(args.out);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  writeFileSync(out, JSON.stringify(merged.plan, null, 2) + '\n', { mode: 0o600 });
  chmodPrivate(out);
  let archivePath = null;
  if (merged.archive.length) {
    archivePath = args.archive
      ? resolve(args.archive)
      : // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        out.replace(/\.json$/i, '') + '.conflicts.jsonl';
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    const lines = merged.archive.map((a) => JSON.stringify(a)).join('\n') + '\n';
    writeFileSync(archivePath, lines, { mode: 0o600 });
    chmodPrivate(archivePath);
  }
  summary({
    tool: TOOL,
    kind: 'plan',
    module: moduleName,
    mode: merged.plan.mode,
    ok: merged.plan.ok,
    counts: merged.plan.counts,
    out,
    archive: archivePath,
    plan_sha256: merged.plan.plan_sha256,
  });
}

function applyContext(args) {
  if (args.role === 'source') throw new DeltaError('source_write_refused');
  const moduleName = args.module;
  if (!moduleName || !args.source || !args.target || !args.plan)
    throw new DeltaError('apply_args_required');
  const spec = moduleSpec(moduleName);
  const dryRun = args.yes !== true && args.yes !== 'true';
  const source = loadBundle(args.source);
  const target = loadBundle(args.target);
  const plan = JSON.parse(readFileSync(args.plan, 'utf8'));
  if (plan.tool !== TOOL || plan.module !== moduleName) throw new DeltaError('plan_mismatch');
  if (sha256(stablePlanJson(plan)) !== plan.plan_sha256) throw new DeltaError('plan_hash_mismatch');
  if (!plan.ok) throw new DeltaError('plan_has_conflicts');
  assertBundlesCompatible(source.manifest, target.manifest);
  const resolutions = loadResolutions(args.resolutions);
  const identityMap = loadIdentityMap(args['identity-map']);
  const base = args.base ? loadBundle(args.base) : null;
  const desired = replayDesired({
    moduleName,
    engine: spec.engine,
    sourceRows: source.rows,
    targetRows: target.rows,
    baseRows: base ? base.rows : null,
    resolutions,
    identityMap,
    columns: source.manifest.columns,
    plan,
  });
  return { moduleName, spec, dryRun, source, target, plan, desired };
}

function mysqlApplyArgs(ctx) {
  return {
    plan: { ...ctx.plan, dry_run: ctx.dryRun },
    classification: {
      prefix: ctx.target.manifest.table_prefix,
      present: ctx.target.manifest.physical_tables,
    },
    columns: ctx.target.manifest.columns,
    constraints: ctx.target.manifest.constraints || [],
    excludedDigests: ctx.target.manifest.excluded_digests || {},
    desired: ctx.desired,
    targetRows: ctx.target.rows,
  };
}

function cmdApply(args) {
  const ctx = applyContext(args);
  const { moduleName, spec, dryRun, source, target, plan, desired } = ctx;
  if (spec.engine === 'mysql') {
    const url =
      process.env[args['mysql-url-env'] || 'BOOKS_DATABASE_URL'] ||
      process.env.MODULE_DELTA_MYSQL_URL;
    if (!url) throw new DeltaError('missing_database_url');
    const script = buildBooksApplyScript(mysqlApplyArgs(ctx));
    const db = makeMysql(url);
    const raw = db.runScript(script);
    const parsed = parseBooksApplyOutput(raw);
    if (!parsed.preservation_ok) throw new DeltaError('preservation_unproven');
    const receipt = receiptFromStatuses(plan, parsed.statuses, {
      dryRun,
      preservationOk: parsed.preservation_ok,
    });
    writeReceipt(args.receipt, receipt);
    summary({
      tool: TOOL,
      kind: receipt.kind,
      module: moduleName,
      ok: true,
      dry_run: dryRun,
      counts: receipt.counts,
      preservation_ok: receipt.preservation_ok,
      zero_insert_replay: receipt.zero_insert_replay,
      receipt: args.receipt || null,
    });
    return;
  }
  const url = process.env[args['pg-url-env'] || 'DATABASE_URL'] || process.env.PG_DATABASE_URL;
  if (!url) throw new DeltaError('missing_database_url');
  const liveAlg = probeDigestAlg(makePsql(url, { readOnly: true }));
  if (liveAlg !== target.manifest.digest_alg) throw new DeltaError('digest_alg_mismatch');
  const targetByKey = indexRows(target.rows);
  const script = buildPgApplyScript({
    alg: liveAlg,
    plan: { ...plan, dry_run: dryRun },
    sourceByKey: desired,
    targetByKey,
    columns: source.manifest.columns,
  });
  const psql = makePsql(url, { readOnly: false });
  // Read-only GUC would reject LOCK and INSERT. Apply uses an explicit transaction
  // that is READ WRITE only after --yes; dry-run still uses a transaction that
  // only SELECTs and INSERTs into a temp status table. Temp writes require a
  // read-write transaction, which is rolled back by using ON COMMIT DROP and
  // no durable DML in dry-run. default_transaction_read_only must be off.
  const raw = psql.runScript(script, { phase: dryRun ? 'apply_dry_run' : 'apply' });
  const statuses = JSON.parse(extractJsonText(raw) || '[]');
  const receipt = receiptFromStatuses(plan, statuses, {
    dryRun,
    preservationOk: Array.isArray(statuses),
  });
  writeReceipt(args.receipt, receipt);
  summary({
    tool: TOOL,
    kind: receipt.kind,
    module: moduleName,
    ok: true,
    dry_run: dryRun,
    counts: receipt.counts,
    preservation_ok: receipt.preservation_ok,
    zero_insert_replay: receipt.zero_insert_replay,
    receipt: args.receipt || null,
  });
}

const BOOKS_FAIL_REASONS = Object.freeze([
  'baseline_drift',
  'cas_conflict',
  'afterimage_mismatch',
  'preservation_failed',
  'trigger_fail_closed',
  'schema_drift',
  'unsupported_pk',
  'binary_column_unsupported',
  'generated_column_unsupported',
  'evidence_truncated',
  'missing_relation',
]);

function failTable(reason) {
  if (!BOOKS_FAIL_REASONS.includes(reason)) throw new DeltaError('unsafe_identifier');
  return `mrd_fail_${reason}`;
}

function guardInsert(reason, boolExpr) {
  return `INSERT INTO ${bt(failTable(reason))} (\`ok\`) SELECT IF(${boolExpr}, 1, 0);`;
}

export function parseBooksApplyOutput(raw) {
  const statuses = [];
  let proof = false;
  for (const line of String(raw || '').split('\n')) {
    if (!line) continue;
    const p = line.split('\t');
    if (p[0] === 'MRD_STATUS') {
      if (!p[4]) throw new DeltaError('preservation_unproven');
      statuses.push({ ord: Number(p[1]), table: p[2], id: p[3], status: p[4] });
    } else if (p[0] === 'MRD_PROOF' && p[1] === 'preservation_ok' && p[2] === '1') proof = true;
    else throw new DeltaError('preservation_unproven');
  }
  if (!proof) throw new DeltaError('preservation_unproven');
  return { statuses, preservation_ok: true };
}

export function booksApplyStatements({
  plan,
  classification,
  columns,
  constraints,
  excludedDigests,
  desired,
  targetRows,
}) {
  const present = classification.present || {};
  const logicals = Object.keys(present).sort();
  if (!logicals.length) throw new DeltaError('missing_relation');
  const durable = logicals.filter((logical) => !BOOKS.excluded.includes(logical));
  const reference = new Set(REFERENCE_ONLY.books);
  const stmts = [];
  stmts.push(
    "SET SESSION sql_mode = 'STRICT_ALL_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';",
  );
  stmts.push('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;');
  stmts.push('SET SESSION innodb_lock_wait_timeout = 15;');
  stmts.push('SET autocommit=0;');
  for (const reason of BOOKS_FAIL_REASONS) {
    stmts.push(`CREATE TEMPORARY TABLE ${bt(failTable(reason))} (
      ok TINYINT NOT NULL,
      CONSTRAINT ${bt(reason)} CHECK (ok = 1)
    ) ENGINE=InnoDB;`);
  }
  stmts.push(`CREATE TEMPORARY TABLE mrd_expect (
    table_name VARCHAR(64) NOT NULL,
    row_id VARCHAR(64) NOT NULL,
    canon MEDIUMTEXT NOT NULL,
    full_digest CHAR(64) NOT NULL,
    reference_only TINYINT NOT NULL,
    PRIMARY KEY (table_name, row_id)
  ) ENGINE=InnoDB;`);
  stmts.push(`CREATE TEMPORARY TABLE mrd_now (
    table_name VARCHAR(64) NOT NULL,
    row_id VARCHAR(64) NOT NULL,
    canon MEDIUMTEXT NOT NULL,
    full_digest CHAR(64) NOT NULL,
    PRIMARY KEY (table_name, row_id)
  ) ENGINE=InnoDB;`);
  stmts.push('CREATE TEMPORARY TABLE mrd_after LIKE mrd_now;');
  stmts.push(`CREATE TEMPORARY TABLE mrd_write (
    table_name VARCHAR(64) NOT NULL,
    row_id VARCHAR(64) NOT NULL,
    PRIMARY KEY (table_name, row_id)
  ) ENGINE=InnoDB;`);
  stmts.push(`CREATE TEMPORARY TABLE mrd_status (
    ord INT NOT NULL,
    table_name VARCHAR(64) NOT NULL,
    row_id VARCHAR(64) NOT NULL,
    status VARCHAR(32) NOT NULL,
    PRIMARY KEY (ord)
  ) ENGINE=InnoDB;`);
  stmts.push(`CREATE TEMPORARY TABLE mrd_excl_expect (
    logical_table VARCHAR(64) NOT NULL,
    opaque CHAR(64) NOT NULL,
    n INT NOT NULL,
    PRIMARY KEY (logical_table, opaque)
  ) ENGINE=InnoDB;`);
  stmts.push('CREATE TEMPORARY TABLE mrd_excl_live LIKE mrd_excl_expect;');
  stmts.push('CREATE TEMPORARY TABLE mrd_excl_after LIKE mrd_excl_expect;');
  stmts.push('CREATE TEMPORARY TABLE mrd_lock_sink (n INT) ENGINE=InnoDB;');
  const exclAggregate = (into, logical) => {
    const digest = mysqlFullDigestExpr(columns[logical] || []);
    return `INSERT INTO ${into} (logical_table, opaque, n) SELECT ${lit(logical)}, d, COUNT(*) FROM (SELECT ${digest} AS d FROM ${bt(present[logical])}) mrd_rows GROUP BY d;`;
  };
  stmts.push('START TRANSACTION;');
  for (const logical of logicals) {
    stmts.push(`INSERT INTO mrd_lock_sink (n) SELECT 1 FROM ${bt(present[logical])} FOR UPDATE;`);
  }
  const physicalList = logicals.map((logical) => lit(present[logical])).join(', ');
  stmts.push(
    guardInsert(
      'trigger_fail_closed',
      `(SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND event_object_table IN (${physicalList})) = 0`,
    ),
  );
  stmts.push(
    guardInsert(
      'binary_column_unsupported',
      `(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name IN (${physicalList}) AND data_type IN ('blob','tinyblob','mediumblob','longblob','binary','varbinary','bit','geometry')) = 0`,
    ),
  );
  stmts.push(
    guardInsert(
      'generated_column_unsupported',
      `(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name IN (${physicalList}) AND (extra LIKE '%VIRTUAL GENERATED%' OR extra LIKE '%STORED GENERATED%')) = 0`,
    ),
  );
  for (const logical of logicals) {
    const physical = present[logical];
    const cols = columns[logical] || [];
    if (!cols.length) throw new DeltaError('missing_relation', logical);
    for (const col of cols) assertBooksColumn(logical, col);
    if (!BOOKS.excluded.includes(logical)) {
      stmts.push(
        guardInsert(
          'unsupported_pk',
          `(SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ${lit(physical)} AND index_name = 'PRIMARY') = 1 AND (SELECT column_name FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ${lit(physical)} AND index_name = 'PRIMARY' AND seq_in_index = 1) = 'id'`,
        ),
      );
    } else if (BOOKS_OPAQUE_PK[logical]) {
      const expected = BOOKS_OPAQUE_PK[logical];
      stmts.push(
        guardInsert(
          'unsupported_pk',
          `(SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ${lit(physical)} AND index_name = 'PRIMARY') = ${expected.length}`,
        ),
      );
      expected.forEach((col, index) => {
        stmts.push(
          guardInsert(
            'unsupported_pk',
            `(SELECT column_name FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ${lit(physical)} AND index_name = 'PRIMARY' AND seq_in_index = ${index + 1}) = ${lit(col)}`,
          ),
        );
      });
    }
    for (const fk of BOOKS_OPAQUE_FK[logical] || []) {
      const refPhysical = present[fk.ref];
      if (!refPhysical) throw new DeltaError('missing_relation', fk.ref);
      stmts.push(
        guardInsert(
          'schema_drift',
          `(SELECT COUNT(*) FROM information_schema.key_column_usage WHERE table_schema = DATABASE() AND table_name = ${lit(physical)} AND column_name = ${lit(fk.column)} AND referenced_table_name = ${lit(refPhysical)} AND referenced_column_name = ${lit(fk.refColumn)}) = 1`,
        ),
      );
    }
    stmts.push(
      guardInsert(
        'schema_drift',
        `(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ${lit(physical)}) = ${cols.length}`,
      ),
    );
    for (const col of cols) {
      stmts.push(
        guardInsert(
          'schema_drift',
          `(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ${lit(physical)} AND column_name = ${lit(col.name)} AND ordinal_position = ${Number(col.ordinal)} AND data_type = ${lit(col.type)} AND is_nullable = ${lit(col.not_null ? 'NO' : 'YES')}) = 1`,
        ),
      );
    }
    if (!BOOKS.excluded.includes(logical)) {
      const canon = mysqlCanonicalExpr(cols.map((c) => ({ ...c, logical_table: logical })));
      const digest = mysqlFullDigestExpr(cols);
      stmts.push(`INSERT INTO mrd_now (table_name, row_id, canon, full_digest)
        SELECT ${lit(logical)}, CAST(${bt('id')} AS CHAR), ${canon}, ${digest} FROM ${bt(physical)};`);
    } else {
      stmts.push(exclAggregate('mrd_excl_live', logical));
    }
  }
  const durablePhysical = durable.map((logical) => lit(present[logical]));
  const fkConstraints = constraints || [];
  if (durablePhysical.length) {
    stmts.push(
      guardInsert(
        'schema_drift',
        `(SELECT COUNT(*) FROM information_schema.key_column_usage WHERE table_schema = DATABASE() AND referenced_table_name IS NOT NULL AND table_name IN (${durablePhysical.join(', ')})) = ${fkConstraints.length}`,
      ),
    );
  }
  for (const fk of fkConstraints) {
    const physical = present[fk.table];
    const ref = present[fk.ref_table] || fk.ref_table;
    const col = (fk.cols || [])[0];
    const refCol = (fk.ref_cols || [])[0];
    if (!physical || !col || !refCol) throw new DeltaError('schema_drift', fk.table || '');
    stmts.push(
      guardInsert(
        'schema_drift',
        `(SELECT COUNT(*) FROM information_schema.key_column_usage WHERE table_schema = DATABASE() AND table_name = ${lit(physical)} AND column_name = ${lit(col)} AND referenced_table_name = ${lit(ref)} AND referenced_column_name = ${lit(refCol)}) = 1`,
      ),
    );
  }
  for (const row of targetRows) {
    if (!present[row.table] || BOOKS.excluded.includes(row.table))
      throw new DeltaError('schema_drift', row.table);
    const hex = Buffer.from(String(row.row_text), 'utf8').toString('hex');
    stmts.push(
      `INSERT INTO mrd_expect (table_name, row_id, canon, full_digest, reference_only) VALUES (${lit(row.table)}, ${lit(row.id)}, CONVERT(UNHEX(${lit(hex)}) USING utf8mb4), ${lit(row.full_digest)}, ${reference.has(row.table) ? 1 : 0});`,
    );
  }
  for (const [logical, info] of Object.entries(excludedDigests || {})) {
    const hashes = info.row_hashes || [];
    if (hashes.length !== Number(info.count)) throw new DeltaError('evidence_truncated', logical);
    const grouped = new Map();
    for (const opaque of hashes) {
      if (!/^[0-9a-f]{64}$/.test(opaque)) throw new DeltaError('evidence_truncated', logical);
      grouped.set(opaque, (grouped.get(opaque) || 0) + 1);
    }
    for (const [opaque, n] of [...grouped.entries()].sort((a, b) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
    )) {
      stmts.push(
        `INSERT INTO mrd_excl_expect (logical_table, opaque, n) VALUES (${lit(logical)}, ${lit(opaque)}, ${Number(n)});`,
      );
    }
    stmts.push(
      guardInsert(
        'evidence_truncated',
        `(SELECT COALESCE(SUM(n), 0) FROM mrd_excl_live WHERE logical_table = ${lit(logical)}) = ${Number(info.count)}`,
      ),
    );
  }
  const writes = [];
  for (const item of plan.insert_order || []) {
    const op = (plan.ops || []).find(
      (candidate) =>
        candidate.op === 'insert' && candidate.table === item.table && candidate.id === item.id,
    );
    if (!op) throw new DeltaError('missing_desired_row', item.table || '');
    writes.push(op);
  }
  for (const op of plan.ops || []) {
    if (op.op === 'update' || op.op === 'defer_update') writes.push(op);
  }
  const seenWrite = new Set();
  for (const op of writes) {
    const key = rowKey(op.table, op.id);
    if (seenWrite.has(key)) continue;
    seenWrite.add(key);
    stmts.push(
      `INSERT INTO mrd_write (table_name, row_id) VALUES (${lit(op.table)}, ${lit(op.id)});`,
    );
  }
  stmts.push(
    guardInsert(
      'baseline_drift',
      `(SELECT COUNT(*) FROM mrd_now n WHERE NOT EXISTS (
      SELECT 1 FROM mrd_expect e WHERE e.table_name = n.table_name AND e.row_id = n.row_id AND e.full_digest = n.full_digest
        AND (e.reference_only = 1 OR BINARY e.canon <=> BINARY n.canon)
    ) AND NOT EXISTS (SELECT 1 FROM mrd_write w WHERE w.table_name = n.table_name AND w.row_id = n.row_id)) = 0`,
    ),
  );
  stmts.push(
    guardInsert(
      'baseline_drift',
      `(SELECT COUNT(*) FROM mrd_expect e WHERE e.table_name <> '' AND NOT EXISTS (
      SELECT 1 FROM mrd_now n WHERE n.table_name = e.table_name AND n.row_id = e.row_id AND n.full_digest = e.full_digest
        AND (e.reference_only = 1 OR BINARY e.canon <=> BINARY n.canon)
    ) AND NOT EXISTS (SELECT 1 FROM mrd_write w WHERE w.table_name = e.table_name AND w.row_id = e.row_id)) = 0`,
    ),
  );
  stmts.push(
    guardInsert(
      'baseline_drift',
      `(SELECT COUNT(*) FROM mrd_excl_live l WHERE NOT EXISTS (SELECT 1 FROM mrd_excl_expect e WHERE e.logical_table = l.logical_table AND e.opaque = l.opaque AND e.n = l.n)) = 0`,
    ),
  );
  stmts.push(
    guardInsert(
      'baseline_drift',
      `(SELECT COUNT(*) FROM mrd_excl_expect e WHERE NOT EXISTS (SELECT 1 FROM mrd_excl_live l WHERE l.logical_table = e.logical_table AND l.opaque = e.opaque AND l.n = e.n)) = 0`,
    ),
  );

  let ord = 0;
  for (const op of writes) {
    ord += 1;
    const physical = present[op.table];
    const cols = columns[op.table] || [];
    if (!physical || reference.has(op.table) || BOOKS.excluded.includes(op.table))
      throw new DeltaError('refusing_auth_state_copy', op.table);
    const desiredText =
      op.op === 'defer_update'
        ? // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          desired.get(rowKey(op.table, op.id) + '\0defer')
        : desired.get(rowKey(op.table, op.id));
    if (desiredText == null) throw new DeltaError('missing_desired_row', op.table);
    const baselineText =
      op.op === 'insert'
        ? null
        : op.op === 'defer_update'
          ? desired.get(rowKey(op.table, op.id))
          : targetRows.find((row) => row.table === op.table && row.id === op.id)?.row_text;
    if (op.op !== 'insert' && baselineText == null)
      throw new DeltaError('missing_baseline', op.table);
    const desiredSql = `CONVERT(UNHEX(${lit(Buffer.from(String(desiredText), 'utf8').toString('hex'))}) USING utf8mb4)`;
    const baselineSql =
      baselineText == null
        ? 'NULL'
        : `CONVERT(UNHEX(${lit(Buffer.from(String(baselineText), 'utf8').toString('hex'))}) USING utf8mb4)`;
    const liveCanon = mysqlCanonicalExpr(cols.map((col) => ({ ...col, logical_table: op.table })));
    const canonNow = `(SELECT ${liveCanon} FROM ${bt(physical)} WHERE ${bt('id')} = ${lit(op.id)})`;
    if (plan.dry_run) {
      const choice =
        op.op === 'insert'
          ? `CASE WHEN ${canonNow} IS NULL THEN 'would_insert' WHEN BINARY ${canonNow} <=> BINARY ${desiredSql} THEN 'replay_noop' ELSE 'cas_conflict' END`
          : `CASE WHEN BINARY ${canonNow} <=> BINARY ${desiredSql} THEN 'replay_noop' WHEN BINARY ${canonNow} <=> BINARY ${baselineSql} THEN 'would_update' ELSE 'cas_conflict' END`;
      stmts.push(
        `INSERT INTO mrd_status (ord, table_name, row_id, status) SELECT ${ord}, ${lit(op.table)}, ${lit(op.id)}, ${choice} FROM DUAL;`,
      );
      stmts.push(
        guardInsert(
          'cas_conflict',
          `(SELECT status FROM mrd_status WHERE ord = ${ord}) <> 'cas_conflict'`,
        ),
      );
      continue;
    }
    stmts.push(`SET @row := ${desiredSql};`);
    const guards = cols
      // biome-ignore lint/complexity/noUselessTernary: ternary is existing and left unchanged
      .filter((col) => (col.name !== 'id' ? true : true))
      .map((col) => mysqlJsonGuard(col.name, col.name === 'id' || col.not_null));
    stmts.push(guardInsert('afterimage_mismatch', guards.join(' AND ')));
    const writable = cols.filter((col) => !credentialSet().has(col.name) && !col.generated);
    if (!writable.some((col) => col.name === 'id'))
      throw new DeltaError('unsupported_pk', op.table);
    stmts.push('SET @mrd_replay := 0;');
    stmts.push('SET @mrd_n := 0;');
    if (op.op === 'insert') {
      stmts.push(`INSERT INTO mrd_status (ord, table_name, row_id, status)
        SELECT ${ord}, ${lit(op.table)}, ${lit(op.id)}, 'replay_noop' FROM DUAL
        WHERE BINARY ${canonNow} <=> BINARY ${desiredSql};`);
      stmts.push('SET @mrd_replay := ROW_COUNT();');
      stmts.push(
        guardInsert(
          'cas_conflict',
          `@mrd_replay = 1 OR (SELECT COUNT(*) FROM ${bt(physical)} WHERE ${bt('id')} = ${lit(op.id)}) = 0`,
        ),
      );
      const names = writable.map((col) => bt(col.name)).join(', ');
      const values = writable.map((col) => mysqlJsonValue(col.name)).join(', ');
      stmts.push(`INSERT INTO ${bt(physical)} (${names})
        SELECT ${values} FROM DUAL
        WHERE @mrd_replay = 0
          AND NOT EXISTS (SELECT 1 FROM ${bt(physical)} e WHERE e.${bt('id')} = ${lit(op.id)});`);
      stmts.push('SET @mrd_n := ROW_COUNT();');
      stmts.push(guardInsert('cas_conflict', `@mrd_replay = 1 OR @mrd_n = 1`));
    } else {
      stmts.push(`INSERT INTO mrd_status (ord, table_name, row_id, status)
        SELECT ${ord}, ${lit(op.table)}, ${lit(op.id)}, 'replay_noop' FROM DUAL
        WHERE BINARY ${canonNow} <=> BINARY ${desiredSql};`);
      stmts.push('SET @mrd_replay := ROW_COUNT();');
      stmts.push(
        guardInsert(
          'cas_conflict',
          `@mrd_replay = 1 OR BINARY ${canonNow} <=> BINARY ${baselineSql}`,
        ),
      );
      const assignments = writable
        .filter((col) => col.name !== 'id')
        .map((col) => `${bt(col.name)} = ${mysqlJsonValue(col.name)}`)
        .join(', ');
      if (!assignments) throw new DeltaError('no_writable_columns', op.table);
      stmts.push(`UPDATE ${bt(physical)} SET ${assignments}
        WHERE ${bt('id')} = ${lit(op.id)}
          AND @mrd_replay = 0
          AND BINARY ${liveCanon} <=> BINARY ${baselineSql};`);
      stmts.push('SET @mrd_n := ROW_COUNT();');
      stmts.push(guardInsert('cas_conflict', `@mrd_replay = 1 OR @mrd_n = 1`));
    }
    stmts.push(
      guardInsert(
        'afterimage_mismatch',
        `BINARY (SELECT ${liveCanon} FROM ${bt(physical)} WHERE ${bt('id')} = ${lit(op.id)}) <=> BINARY ${desiredSql}`,
      ),
    );
    stmts.push(`INSERT INTO mrd_status (ord, table_name, row_id, status)
      SELECT ${ord}, ${lit(op.table)}, ${lit(op.id)}, '${op.op === 'insert' ? 'inserted' : 'updated'}' FROM DUAL
      WHERE @mrd_n = 1 AND @mrd_replay = 0;`);
  }
  for (const logical of durable) {
    const cols = columns[logical] || [];
    const canon = mysqlCanonicalExpr(cols.map((col) => ({ ...col, logical_table: logical })));
    const digest = mysqlFullDigestExpr(cols);
    stmts.push(`INSERT INTO mrd_after (table_name, row_id, canon, full_digest)
      SELECT ${lit(logical)}, CAST(${bt('id')} AS CHAR), ${canon}, ${digest} FROM ${bt(present[logical])};`);
  }
  for (const logical of logicals.filter((name) => BOOKS.excluded.includes(name))) {
    stmts.push(exclAggregate('mrd_excl_after', logical));
  }
  const changed = `s.status IN ('inserted', 'updated')`;
  stmts.push(
    guardInsert(
      'preservation_failed',
      `(SELECT COUNT(*) FROM mrd_now n WHERE NOT EXISTS (
      SELECT 1 FROM mrd_after a WHERE a.table_name = n.table_name AND a.row_id = n.row_id AND a.full_digest = n.full_digest)
      AND NOT EXISTS (SELECT 1 FROM mrd_status s WHERE s.table_name = n.table_name AND s.row_id = n.row_id AND ${changed})) = 0`,
    ),
  );
  stmts.push(
    guardInsert(
      'preservation_failed',
      `(SELECT COUNT(*) FROM mrd_after a WHERE NOT EXISTS (
      SELECT 1 FROM mrd_now n WHERE n.table_name = a.table_name AND n.row_id = a.row_id AND n.full_digest = a.full_digest)
      AND NOT EXISTS (SELECT 1 FROM mrd_status s WHERE s.table_name = a.table_name AND s.row_id = a.row_id AND ${changed})) = 0`,
    ),
  );
  stmts.push(
    guardInsert(
      'preservation_failed',
      `(SELECT COUNT(*) FROM mrd_excl_live l WHERE NOT EXISTS (
      SELECT 1 FROM mrd_excl_after a WHERE a.logical_table = l.logical_table AND a.opaque = l.opaque AND a.n = l.n)) = 0`,
    ),
  );
  stmts.push(
    guardInsert(
      'preservation_failed',
      `(SELECT COUNT(*) FROM mrd_excl_after a WHERE NOT EXISTS (
      SELECT 1 FROM mrd_excl_live l WHERE l.logical_table = a.logical_table AND l.opaque = a.opaque AND l.n = a.n)) = 0`,
    ),
  );
  stmts.push(guardInsert('evidence_truncated', '@@warning_count = 0'));
  stmts.push("SELECT 'MRD_STATUS', ord, table_name, row_id, status FROM mrd_status ORDER BY ord;");
  stmts.push("SELECT 'MRD_PROOF', 'preservation_ok', 1;");
  stmts.push('COMMIT;');
  assertSqlSafe(stmts);
  return stmts;
}

export function buildBooksApplyScript(args) {
  return booksApplyStatements(args).join('\n');
}

const HERE = dirname(fileURLToPath(import.meta.url));
const PG_RUNNER = join(HERE, 'module-row-pg-runner.cjs');
const PHP_RUNNER = join(HERE, 'module-row-books-runner.php');

function phpRunnerSource() {
  return readFileSync(PHP_RUNNER, 'utf8').replace(/^<\?php\s*/, '');
}

function transportErrorFrom(text, fallback = 'partial_payload') {
  const match = String(text || '').match(/MRD_ERR\t([A-Za-z0-9_.:|,+-]+)/);
  if (!match) return new DeltaError(fallback);
  const token = match[1];
  const cut = token.indexOf(':');
  if (cut < 0) return new DeltaError(token);
  return new DeltaError(token.slice(0, cut), token.slice(cut + 1));
}

class TransportSession {
  constructor(proc) {
    this.proc = proc;
    this.buf = Buffer.alloc(0);
    this.chunks = [];
    this.stderr = '';
    this.waiters = [];
    this.closed = false;
    this.code = null;
    proc.stdout.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.pump();
    });
    proc.stderr.on('data', (chunk) => {
      this.stderr += chunk.toString('utf8');
    });
    proc.on('error', (err) => {
      this.spawnError = err;
      this.closed = true;
      this.pump();
    });
    proc.stdin.on('error', () => {});
    proc.stdout.on('error', () => {});
    proc.on('close', (code) => {
      this.code = code;
      this.closed = true;
      this.pump();
    });
  }

  pump() {
    while (this.waiters.length) {
      const waiter = this.waiters[0];
      if (!waiter.ready(this)) break;
      this.waiters.shift();
      waiter.resolve();
    }
    if (this.closed) {
      for (const waiter of this.waiters.splice(0)) waiter.reject(transportErrorFrom(this.stderr));
    }
  }

  need(ready) {
    if (ready(this)) return Promise.resolve();
    if (this.closed) return Promise.reject(transportErrorFrom(this.stderr));
    return new Promise((resolve, reject) => {
      this.waiters.push({ ready, resolve, reject });
      this.pump();
    });
  }

  async readLine() {
    await this.need((session) => session.buf.includes(0x0a) || session.closed);
    const at = this.buf.indexOf(0x0a);
    if (at < 0) throw transportErrorFrom(this.stderr);
    const line = this.buf.subarray(0, at).toString('utf8');
    this.buf = this.buf.subarray(at + 1);
    if (line.startsWith('MRD_ERR\t') || line.startsWith('MRD_ERR')) throw transportErrorFrom(line);
    return line;
  }

  async readExact(n) {
    if (n === 0) return Buffer.alloc(0);
    await this.need((session) => session.buf.length >= n || session.closed);
    if (this.buf.length < n) throw transportErrorFrom(this.stderr);
    const out = Buffer.from(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    return out;
  }

  write(data) {
    return new Promise((resolve, reject) => {
      if (!this.proc.stdin || this.proc.stdin.destroyed) {
        reject(transportErrorFrom(this.stderr));
        return;
      }
      this.proc.stdin.write(data, (err) =>
        err ? reject(transportErrorFrom(this.stderr)) : resolve(),
      );
    });
  }

  async open({ role, mode, engine }) {
    if (mode === 'apply' && role !== 'target') throw new DeltaError('source_write_refused');
    if (this.spawnError && this.spawnError.code === 'ENOENT') {
      throw new DeltaError('unsupported_runtime', this.proc.spawnfile || 'runtime');
    }
    await this.write(`MRD1\t${role}\t${mode}\t${engine}\n`);
    const line = await this.readLine();
    if (line !== 'MRD_READY') throw new DeltaError('partial_payload');
  }

  async stmt(sql) {
    const body = Buffer.from(sql, 'utf8');
    await this.write(`STMT\t${body.length}\n`);
    await this.write(body);
    const line = await this.readLine();
    if (!line.startsWith('MRD_ROWS\t')) throw new DeltaError('partial_payload');
    const n = Number(line.slice('MRD_ROWS\t'.length));
    if (!Number.isInteger(n) || n < 0 || n > 256 * 1024 * 1024)
      throw new DeltaError('partial_payload');
    const bytes = await this.readExact(n);
    this.chunks.push(bytes);
    return bytes.toString('utf8');
  }

  async finish() {
    await this.write('FINISH\n');
    this.proc.stdin.end();
    const line = await this.readLine();
    if (!line.startsWith('MRD_SHA\t')) throw new DeltaError('partial_payload');
    const hex = line.slice('MRD_SHA\t'.length).trim();
    const all = Buffer.concat(this.chunks);
    const got = createHash('sha256').update(all).digest('hex');
    if (got !== hex) throw new DeltaError('payload_digest_mismatch');
    await this.need((session) => session.closed);
    if (this.code !== 0) throw transportErrorFrom(this.stderr);
    return all;
  }

  dispose() {
    if (this.closed) return;
    try {
      this.proc.kill('SIGKILL');
    } catch {
      /* the interpreter already exited */
    }
  }
}

function assertRemoteNames(args) {
  if (!args.namespace || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(args.namespace)) {
    throw new DeltaError('invalid_namespace');
  }
  if (!args.deploy || !/^[A-Za-z0-9./_-]+$/.test(args.deploy))
    throw new DeltaError('invalid_deploy');
  if (!args.container || !/^[a-z0-9-]+$/.test(args.container))
    throw new DeltaError('invalid_container');
  if (args.kubeconfig && /[\r\n]/.test(String(args.kubeconfig)))
    throw new DeltaError('invalid_kubeconfig');
}

function startTransport(args, engine) {
  const local = args.runner === 'local' || args.runner === true;
  let cmd;
  let cmdArgs;
  const env = { ...process.env };
  delete env.MYSQL_PWD;
  if (local && process.env.MRD_TRANSPORT_ARGV) {
    const parsed = JSON.parse(process.env.MRD_TRANSPORT_ARGV);
    if (!Array.isArray(parsed) || parsed.length === 0) throw new DeltaError('partial_payload');
    cmd = String(parsed[0]);
    cmdArgs = parsed.slice(1).map(String);
  } else if (local) {
    if (engine === 'postgres') {
      cmd = 'node';
      cmdArgs = ['-e', readFileSync(PG_RUNNER, 'utf8')];
    } else {
      cmd = 'php';
      cmdArgs = ['-r', phpRunnerSource()];
    }
  } else {
    assertRemoteNames(args);
    cmd = args.kubectl || 'kubectl';
    cmdArgs = [];
    if (args.kubeconfig) cmdArgs.push('--kubeconfig', String(args.kubeconfig));
    cmdArgs.push(
      '-n',
      String(args.namespace),
      'exec',
      '-i',
      String(args.deploy),
      '-c',
      String(args.container),
      '--',
    );
    if (engine === 'postgres') cmdArgs.push('node', '-e', readFileSync(PG_RUNNER, 'utf8'));
    else cmdArgs.push('php', '-r', phpRunnerSource());
  }
  const proc = spawn(cmd, cmdArgs, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  return new TransportSession(proc);
}

function snapshotSummary(moduleName, role, out, bundle) {
  const manifest = writeBundle(out, bundle);
  summary({
    tool: TOOL,
    kind: 'snapshot',
    module: moduleName,
    role,
    out,
    digest_alg: bundle.digest_alg,
    counts: manifest.counts,
    excluded: manifest.excluded_digests,
    triggers_ok: true,
    transport: 'runtime',
  });
}

function applySummary(moduleName, receipt, args) {
  summary({
    tool: TOOL,
    kind: receipt.kind,
    module: moduleName,
    ok: true,
    dry_run: receipt.dry_run,
    counts: receipt.counts,
    preservation_ok: receipt.preservation_ok,
    zero_insert_replay: receipt.zero_insert_replay,
    receipt: args.receipt || null,
    transport: 'runtime',
  });
}

async function cmdRemoteExport(args) {
  const moduleName = args.module || die(new DeltaError('module_required'));
  const role = args.role || 'source';
  if (role !== 'source' && role !== 'target' && role !== 'base') throw new DeltaError('bad_role');
  if (!args.out) throw new DeltaError('out_required');
  const spec = moduleSpec(moduleName);
  const session = startTransport(args, spec.engine);
  try {
    await session.open({ role, mode: 'export', engine: spec.engine });
    let bundle;
    if (spec.engine === 'postgres') {
      const algRaw = await session.stmt(
        "SELECT CASE WHEN to_regprocedure('sha256(bytea)') IS NULL THEN 'missing' ELSE 'sha256' END",
      );
      const alg = algRaw.trim();
      if (alg !== 'sha256') throw new DeltaError('sha256_unavailable');
      let raw = '';
      for (const sql of splitSqlScript(pgMetaSql(alg))) raw += await session.stmt(sql);
      bundle = bundleFromPgRaw(raw, { role, alg });
    } else {
      let catalogRaw = '';
      for (const sql of booksCatalogSelects()) catalogRaw += await session.stmt(sql);
      const prepared = prepareBooksExport(catalogRaw);
      let raw = '';
      for (const sql of booksExportSelects(prepared.classification, prepared.catalog))
        raw += await session.stmt(sql);
      bundle = finishBooksExport(prepared, raw, role);
    }
    await session.finish();
    snapshotSummary(moduleName, role, resolve(args.out), bundle);
  } finally {
    session.dispose();
  }
}

async function cmdRemoteApply(args) {
  const ctx = applyContext(args);
  const session = startTransport(args, ctx.spec.engine);
  try {
    await session.open({ role: 'target', mode: 'apply', engine: ctx.spec.engine });
    if (ctx.spec.engine === 'postgres') {
      const alg = (
        await session.stmt(
          "SELECT CASE WHEN to_regprocedure('sha256(bytea)') IS NULL THEN 'missing' ELSE 'sha256' END",
        )
      ).trim();
      if (alg !== 'sha256' || alg !== ctx.target.manifest.digest_alg)
        throw new DeltaError('digest_alg_mismatch');
      const script = buildPgApplyScript({
        alg,
        plan: { ...ctx.plan, dry_run: ctx.dryRun },
        sourceByKey: ctx.desired,
        targetByKey: indexRows(ctx.target.rows),
        columns: ctx.source.manifest.columns,
      });
      let raw = '';
      for (const sql of splitSqlScript(script)) raw += await session.stmt(sql);
      await session.finish();
      const statuses = JSON.parse(extractJsonText(raw) || '[]');
      const receipt = receiptFromStatuses(ctx.plan, statuses, {
        dryRun: ctx.dryRun,
        preservationOk: Array.isArray(statuses),
      });
      writeReceipt(args.receipt, receipt);
      applySummary(ctx.moduleName, receipt, args);
      return;
    }
    let raw = '';
    for (const sql of booksApplyStatements(mysqlApplyArgs(ctx))) raw += await session.stmt(sql);
    await session.finish();
    const parsed = parseBooksApplyOutput(raw);
    if (!parsed.preservation_ok) throw new DeltaError('preservation_unproven');
    const receipt = receiptFromStatuses(ctx.plan, parsed.statuses, {
      dryRun: ctx.dryRun,
      preservationOk: true,
    });
    writeReceipt(args.receipt, receipt);
    applySummary(ctx.moduleName, receipt, args);
  } finally {
    session.dispose();
  }
}

function cmdEmitApply(args) {
  const ctx = applyContext(args);
  if (!args.out) throw new DeltaError('out_required');
  const alg = ctx.target.manifest.digest_alg;
  if (ctx.spec.engine === 'postgres' && alg !== 'sha256') throw new DeltaError('bad_digest_alg');
  const sql =
    ctx.spec.engine === 'mysql'
      ? buildBooksApplyScript(mysqlApplyArgs(ctx))
      : buildPgApplyScript({
          alg,
          plan: { ...ctx.plan, dry_run: ctx.dryRun },
          sourceByKey: ctx.desired,
          targetByKey: indexRows(ctx.target.rows),
          columns: ctx.source.manifest.columns,
        });
  const out = resolve(args.out);
  writeFileSync(out, sql.endsWith('\n') ? sql : `${sql}\n`, { mode: 0o600 });
  chmodPrivate(out);
  summary({
    tool: TOOL,
    kind: 'emit-apply',
    module: ctx.moduleName,
    dry_run: ctx.dryRun,
    out,
    bytes: Buffer.byteLength(sql),
    interpreter: ctx.spec.engine === 'postgres' ? 'node-pg' : 'php-pdo',
  });
}

function usage() {
  return {
    tool: TOOL,
    tool_version: TOOL_VERSION,
    defaults: 'apply is dry-run; pass --yes to write',
    commands: [
      'export --module planka|books --role source|target|base --out <dir>',
      'plan --module planka|books --source <dir> --target <dir> [--base <dir>] [--resolutions <file>] --out <plan.json>',
      'apply --module planka|books --source <dir> --target <dir> --plan <plan.json> [--resolutions <file>] [--base <dir>] [--yes] [--receipt <path>]',
      'remote-export --module planka|books --role source|target|base --out <dir> (--runner local | --kubectl kubectl --namespace <ns> --kubeconfig <path>)',
      'remote-apply --module planka|books --role target --source <dir> --target <dir> --plan <plan.json> [--yes]',
      'emit-apply --module planka|books --role target --source <dir> --target <dir> --plan <plan.json> --out <sql> [--yes]',
    ],
    refuses: [
      'bulk restore',
      'DELETE/TRUNCATE',
      'notification, action, session, migration copy',
      'credential column copy',
      'user_account, identity_provider_user, webhook, and Books privilege-row copy',
      'unknown author without an explicit identity map',
      'silent newest-timestamp choice',
      'shared-row update without a three-way base or an explicit resolution hash',
      'source role apply or any source file write',
      'md5 digests and CREATE EXTENSION',
    ],
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd || args.help) {
    process.stdout.write(`${JSON.stringify(usage())}\n`);
    process.exit(args.help ? 0 : 2);
  }
  try {
    if (cmd === 'export') return cmdExport(args);
    if (cmd === 'plan') return cmdPlan(args);
    if (cmd === 'apply') return cmdApply(args);
    if (cmd === 'remote-export') return await cmdRemoteExport(args);
    if (cmd === 'remote-apply') return await cmdRemoteApply(args);
    if (cmd === 'emit-apply') return cmdEmitApply(args);
    die(new DeltaError('unknown_command'));
  } catch (e) {
    die(e);
  }
}

export const _test = {
  sha256,
  planMerge,
  extractJsonField,
  replaceJsonField,
  attachFks,
  topoInserts,
  classifyBooksTables,
  assertBooksPrimaryKey,
  mysqlColumnGenerated,
  mysqlCanonicalExpr,
  mysqlFullDigestExpr,
  buildPgApplyScript,
  sealOuterDollar,
  assertSqlSafe,
  buildBooksApplyScript,
  parseBooksApplyOutput,
  mysqlJsonValue,
  isReferenceOnly,
  parsePgUrl,
  typeHash,
  columnSignature,
  pgDigestExpr,
  splitSqlScript,
  WRITE_SQL,
  TOOL,
  PLANKA,
  BOOKS,
  CREDENTIAL_COLUMNS,
};

const invokedDirectly =
  process.env.MODULE_DELTA_AS_LIB !== '1' &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main();
}
